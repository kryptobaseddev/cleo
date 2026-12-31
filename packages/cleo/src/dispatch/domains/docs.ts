/**
 * Docs Domain Handler (Dispatch Layer)
 *
 * Handles attachment management operations exposed via `cleo docs`:
 *   - add    — attach a local file or URL to a CLEO owner entity
 *   - list   — list attachments for an owner entity
 *   - fetch  — retrieve attachment bytes and metadata by ID or SHA-256
 *   - remove — take a document from an owner; no stored bytes are deleted
 *
 * All storage delegates to `AttachmentStore` from `@cleocode/core/internal`.
 * Owner type is auto-detected from the owner ID prefix:
 *   T###        → 'task'
 *   ses_*       → 'session'
 *   O-*         → 'observation'
 *   (default)   → 'task'
 *
 * Type-safe dispatch via `TypedDomainHandler<DocsTypedOps>` per ADR-058.
 * Param extraction uses manually-wired `DocsTypedOps` (not OpsFromCore —
 * docs operations delegate directly to store methods, not Core functions).
 * Zero `as string` / `as any` param casts at call sites.
 *
 * `attachmentBackend` is included in typed result payloads and lifted into
 * `meta` by the envelope-to-response converter for backward compatibility
 * with T947 Wave B observability consumers.
 *
 * @epic T760
 * @task T797
 * @see ADR-058 — Dispatch type inference
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { BlobAttachment } from '@cleocode/contracts';
import { DocKindRegistry } from '@cleocode/contracts/docs-taxonomy.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  DocsAddParams,
  DocsAddResult,
  DocsAttachmentRow,
  DocsDecisionLinkParams,
  DocsDecisionLinkResult,
  DocsDoctorDiagnostic,
  DocsDoctorParams,
  DocsDoctorResult,
  DocsFetchParams,
  DocsFetchResult,
  DocsGenerateParams,
  DocsGenerateResult,
  DocsListOrderBy,
  DocsListParams,
  DocsListResult,
  DocsLlmOutputParams,
  DocsLlmOutputResult,
  DocsMigrateParams,
  DocsMigrateResult,
  DocsModernizeParams,
  DocsModernizeResult,
  DocsRemoveParams,
  DocsRemoveResult,
  DocsSupersedeParams,
  DocsSupersedeResult,
  DocsType,
  DocsUpdateParams,
  DocsUpdateResult,
  LlmOutputMode,
} from '@cleocode/contracts/operations/docs';
import { resolveInvokingCheckout } from '@cleocode/core/core-paths';
import { readAuditLog, verifyAuditTrail, writeAuditEntry } from '@cleocode/core/docs/docs-audit';
import {
  createDocsReadModel,
  type DocsReadModel,
  describeDocRefMiss,
  type ResolvedDoc,
} from '@cleocode/core/docs/docs-read-model';
import { buildDocsFetchResult } from '@cleocode/core/docs/fetch-result';
import { AUTO_TOKEN } from '@cleocode/core/docs/numbering';
import { isOlderDoc } from '@cleocode/core/docs/older-revisions';
import { CleoError } from '@cleocode/core/errors';
import type {
  AttachmentBackend,
  AttachmentRef,
  ExportDocumentOptions,
  LlmsTxtAttachment,
  LocalFileAttachment,
  UrlAttachment,
} from '@cleocode/core/internal';
import { shellQuote } from '@cleocode/core/lib/shell-quote';
import { generateProjectHash } from '@cleocode/core/nexus/hash';
import { pushWarning } from '@cleocode/core/output';
import { worktreeScope } from '@cleocode/core/paths.js';
import { getProjectRoot } from '@cleocode/core/project-scope';
import {
  createAttachmentBlobStore,
  createAttachmentStore,
  SlugCollisionError,
} from '@cleocode/core/store/attachment-store';
import {
  linkDecisionToAdr,
  listDecisionLinksForAdr,
  revokeDecisionAdrLink,
} from '@cleocode/core/store/decision-adr-links.js';
import { defineTypedHandler, lafsError, lafsSuccess, typedDispatch } from '../adapters/typed.js';
import type { DispatchResponse, DomainHandler, GatewaySource } from '../types.js';
import { handleErrorResult, unsupportedOp } from './_base.js';
import { dispatchMeta } from './_meta.js';
import { lazyOperation } from './lazy.js';

// CORE operations load on first call (T13126): a command loads its own
// modules, not every operation's in this domain.

const allocateAdrSlug = lazyOperation(
  async () => (await import('@cleocode/core/docs/adr-allocator')).allocateAdrSlug,
);
const allocateAutoSlugForDispatch = lazyOperation(
  async () => (await import('@cleocode/core/docs/numbering')).allocateAutoSlugForDispatch,
);
const docNameViolation = lazyOperation(
  async () => (await import('@cleocode/core/docs/doc-name-rule')).docNameViolation,
);
const describeDocNameViolation = lazyOperation(
  async () => (await import('@cleocode/core/docs/doc-name-rule')).describeDocNameViolation,
);
const exportDocument = lazyOperation(
  async () => (await import('@cleocode/core/docs/export-document')).exportDocument,
);
const findSimilarDocs = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-ops')).findSimilarDocs,
);
const generateDocsLlmsTxt = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-generator')).generateDocsLlmsTxt,
);
const listDocVersions = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-ops')).listDocVersions,
);
const mergeDocs = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-ops')).mergeDocs,
);
const publishDocs = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-ops')).publishDocs,
);
const publishDocsAsPr = lazyOperation(
  async () => (await import('@cleocode/core/docs/publish-pr')).publishDocsAsPr,
);
const rankDocs = lazyOperation(async () => (await import('@cleocode/core/docs/docs-ops')).rankDocs);
const recordPublication = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-ops')).recordPublication,
);
const reserveSlugForDispatch = lazyOperation(
  async () => (await import('@cleocode/core/docs/slug-allocator')).reserveSlugForDispatch,
);
const resolveAttachmentBackend = lazyOperation(
  async () => (await import('@cleocode/core/store/attachment-store')).resolveAttachmentBackend,
);
const runDocsImport = lazyOperation(
  async () => (await import('@cleocode/core/docs/import/import-orchestrator')).runDocsImport,
);
const runDocsDoctor = lazyOperation(
  async () => (await import('@cleocode/core/docs/doctor')).runDocsDoctor,
);
const createSystemBackup = lazyOperation(
  async () => (await import('@cleocode/core/system/backup')).createBackup,
);
const searchAllProjectDocs = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-ops')).searchAllProjectDocs,
);
const triageDocs = lazyOperation(
  async () => (await import('@cleocode/core/docs/triage')).triageDocs,
);
const computeDocsStats = lazyOperation(
  async () => (await import('@cleocode/core/docs/stats')).computeDocsStats,
);
const runDocsModernize = lazyOperation(
  async () => (await import('@cleocode/core/docs/modernize/index')).runDocsModernize,
);
const scanDocsRot = lazyOperation(
  async () => (await import('@cleocode/core/docs/rot')).scanDocsRot,
);
const runLegacyDocMigration = lazyOperation(
  async () => (await import('@cleocode/core/docs/legacy-doc-migration')).runLegacyDocMigration,
);
/** Memoized sqlite module import (lazyOperation only wraps functions). */
let sqliteModuleForMigration: typeof import('@cleocode/core/store/sqlite.js') | null = null;
async function sqliteForMigration(): Promise<typeof import('@cleocode/core/store/sqlite.js')> {
  sqliteModuleForMigration ??= await import('@cleocode/core/store/sqlite.js');
  return sqliteModuleForMigration;
}
const syncFromGit = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-ops')).syncFromGit,
);
const writeChangesetEntry = lazyOperation(
  async () => (await import('@cleocode/core/changesets/writer')).writeChangesetEntry,
);

/**
 * Local mirror of `DOCS_LIST_DEFAULT_LIMIT` from `@cleocode/contracts`.
 *
 * Inlined to avoid promoting the contracts subpath import to runtime — the
 * cleo package's vitest config aliases only the bare `@cleocode/contracts`
 * specifier (subpath imports rely on the workspace symlink). Keeping every
 * cross-package symbol used inside this file type-only side-steps that
 * resolution path. The value MUST stay in sync with the contracts export
 * (validated by the docs-list-ux tests asserting `data.limit === 50` in
 * the default case).
 *
 * @task T9792
 */
const DOCS_LIST_DEFAULT_LIMIT = 50;

/**
 * T11062 — Slug collision agent-facing guidance (E_SLUG_RESERVED envelope).
 */
const SLUG_COLLISION_GUIDANCE = `slug '{slug}' is already reserved in this project. Three ways to proceed:

  1. Update the existing document:  cleo docs update {slug} [--file <path> | --content <text>]
  2. Use a different slug:          cleo docs add <owner> <file> --slug <alternative>
  3. Supersede with a new slug:      cleo docs supersede {slug} <new-slug>

Recovery command: cleo docs update {slug} --file <your-file>`;

/**
 * Canonical doc-kind registry — single source of truth for the user-facing
 * taxonomy (built-ins + `.cleo/docs-config.json` extensions).
 *
 * Loaded lazily so we pick up extensions on every CLI invocation without
 * paying the cost up-front during module init. Resolution caches the
 * registry per `projectRoot` so repeated calls within one CLI run are free.
 *
 * @task T9788 (E-DOCS-TAXONOMY-V2)
 */
const _registryCache = new Map<string, DocKindRegistry>();

function getDocKindRegistry(): DocKindRegistry {
  const root = getProjectRoot();
  const cached = _registryCache.get(root);
  if (cached) return cached;
  try {
    const registry = DocKindRegistry.load(root);
    _registryCache.set(root, registry);
    return registry;
  } catch {
    // Malformed config falls back to built-ins so a single bad file
    // never breaks `cleo docs *` entirely. The schema CLI surfaces
    // the parse error separately so operators can fix it.
    const fallback = DocKindRegistry.builtinOnly();
    _registryCache.set(root, fallback);
    return fallback;
  }
}

/**
 * Snapshot of registered kind names for runtime validation.
 *
 * Includes both built-ins and project-level extensions. Recomputed once
 * per registry load (cache invalidates with the registry itself).
 *
 * @task T9788
 */
function registeredKindValues(): readonly string[] {
  return getDocKindRegistry()
    .list()
    .map((d) => d.kind);
}

/**
 * Record a just-added doc's identity, first version and head (T14329) and
 * return its head version uid. The doc is already stored, so a failure is a
 * warning, never a failed add: the projection is one transaction, so nothing
 * half-written stays, and `cleo docs migrate` records the head later.
 */
async function recordAddedDocHead(
  projectRoot: string,
  slug: string,
  attachedBy: string,
  bytes: Buffer,
): Promise<string | undefined> {
  try {
    const { recordNewDocIdentity } = await import('@cleocode/core/docs/docs-update');
    return (await recordNewDocIdentity(projectRoot, { slug, authorAgentId: attachedBy, bytes }))
      .headVersionUid;
  } catch (err) {
    pushWarning({
      // @sync-invariant none:input-shape the warning only reports that the head was not recorded; the add already committed and nothing is rejected
      code: 'W_DOC_HEAD_DEFERRED',
      message:
        `doc '${slug}' was added, but its version head could not be recorded ` +
        `(${err instanceof Error ? err.message : String(err)}); run \`cleo docs migrate\` to record it.`,
    });
    return undefined;
  }
}

async function currentAttachmentBackend(): Promise<AttachmentBackend> {
  return resolveAttachmentBackend();
}

function exportTaskDocument(options: ExportDocumentOptions) {
  return exportDocument(options);
}

// ─── DocsTypedOps ─────────────────────────────────────────────────────────────

/**
 * Manually-wired `TypedOpRecord` for the docs domain.
 *
 * Uses contracts types directly (not OpsFromCore — docs operations delegate
 * to store methods rather than Core functions). Each entry is `[Params, Result]`.
 *
 * Result types carry an optional `attachmentBackend` field which the
 * envelope-to-response converter lifts from `data` into `meta` for
 * backward compatibility with T947 Wave B observability consumers.
 *
 * @see packages/contracts/src/operations/docs.ts
 * @task T1529 — ADR-058 typed-dispatch migration
 */
type DocsTypedOps = {
  readonly list: readonly [DocsListParams, DocsListResult];
  readonly fetch: readonly [DocsFetchParams, DocsFetchResult];
  readonly generate: readonly [DocsGenerateParams, DocsGenerateResult];
  readonly 'llm-output': readonly [DocsLlmOutputParams, DocsLlmOutputResult];
  readonly add: readonly [DocsAddParams, DocsAddResult];
  readonly remove: readonly [DocsRemoveParams, DocsRemoveResult];
  readonly update: readonly [DocsUpdateParams, DocsUpdateResult];
  readonly supersede: readonly [DocsSupersedeParams, DocsSupersedeResult];
  readonly 'link-decision': readonly [DocsDecisionLinkParams, DocsDecisionLinkResult];
  readonly 'unlink-decision': readonly [DocsDecisionLinkParams, DocsDecisionLinkResult];
  readonly doctor: readonly [DocsDoctorParams, DocsDoctorResult];
  readonly migrate: readonly [DocsMigrateParams, DocsMigrateResult];
  readonly modernize: readonly [DocsModernizeParams, DocsModernizeResult];
};

// ─── Owner type inference ─────────────────────────────────────────────────────

/**
 * Infer the {@link AttachmentRef.ownerType} from an owner ID string.
 *
 * Heuristics:
 *   `T<digits>`  → 'task'
 *   `D<digits>`  → 'decision' (T13358 — real brain decision IDs are
 *                  bare `D####`; the `D-`/`dec_` prefixes below never
 *                  matched them, so they fell through to 'task')
 *   `ses_`       → 'session'
 *   `O-`         → 'observation'
 *   (fallback)   → 'task'
 *
 * @param ownerId - Raw owner entity ID string
 */
function inferOwnerType(ownerId: string): AttachmentRef['ownerType'] {
  if (/^T\d+$/i.test(ownerId)) return 'task';
  if (/^D\d+$/.test(ownerId)) return 'decision';
  if (ownerId.startsWith('ses_')) return 'session';
  if (ownerId.startsWith('O-')) return 'observation';
  // Broader prefixes for other BRAIN entity types
  if (ownerId.startsWith('D-') || ownerId.startsWith('dec_')) return 'decision';
  if (ownerId.startsWith('L-') || ownerId.startsWith('lrn_')) return 'learning';
  if (ownerId.startsWith('P-') || ownerId.startsWith('pat_')) return 'pattern';
  return 'task';
}

/**
 * Parse a raw labels string (comma-separated) into a string array.
 *
 * @param raw - Comma-separated label string or undefined
 */
function parseLabels(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return raw
    .split(',')
    .map((l) => l.trim())
    .filter(Boolean);
}

// ─── Slug helpers (T9636) ────────────────────────────────────────────────────

/**
 * Slug validation: lowercase, kebab-case, 1–80 chars, no leading/trailing dash.
 *
 * @task T9636
 */
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SLUG_MAX_LEN = 80;

/**
 * Validate a slug string against {@link SLUG_PATTERN}.
 *
 * @returns `{ valid: true }` when the slug matches; `{ valid: false, reason }`
 *   carrying a human-readable error otherwise.
 */
function validateSlug(raw: unknown): { valid: false; reason: string } | { valid: true } {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { valid: false, reason: 'slug must be a non-empty string' };
  }
  if (raw.length > SLUG_MAX_LEN) {
    return { valid: false, reason: `slug exceeds ${SLUG_MAX_LEN} characters` };
  }
  if (!SLUG_PATTERN.test(raw)) {
    return {
      valid: false,
      reason:
        "slug must be lowercase kebab-case (matches /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/) — got '" +
        raw +
        "'",
    };
  }
  return { valid: true };
}

/**
 * Validate a type value against the canonical {@link DocKindRegistry}.
 *
 * As of T9788 accepts every registered kind — built-in OR project-level
 * extension — so a custom kind declared in `.cleo/docs-config.json`
 * (e.g. `incident`) works seamlessly with `cleo docs add --type incident`.
 *
 * The type guard still narrows to {@link DocsType} (the built-in union)
 * because extensions cannot widen a compile-time union; runtime callers
 * that hit an extension kind get the runtime acceptance plus a stored
 * string field that downstream consumers read as a plain string.
 *
 * @task T9637
 * @task T9788
 */
function validateDocsType(raw: unknown): raw is DocsType {
  if (typeof raw !== 'string') return false;
  return getDocKindRegistry().has(raw);
}

/**
 * Build the human-readable list of registered kinds for error messages.
 *
 * @task T9788
 */
function registeredKindList(): string {
  return registeredKindValues().join('|');
}

/**
 * Normalise the orderBy value coming from raw params.
 *
 * Accepts the canonical {@link DocsListOrderBy} keys and falls back to
 * `'newest'` on any other input so an out-of-range value never poisons the
 * envelope. The CLI flag validation rejects out-of-range values up front, so
 * this is a defence-in-depth normaliser.
 *
 * @task T9792
 */
function normaliseOrderBy(raw: unknown): DocsListOrderBy {
  if (raw === 'sha' || raw === 'slug' || raw === 'newest') return raw;
  return 'newest';
}

/**
 * Resolve the effective row limit for `docs.list`.
 *
 * Returns `Number.POSITIVE_INFINITY` when the caller explicitly opted into
 * "no limit" with `limit <= 0`. This sentinel keeps the slice + truncation
 * branches unified without per-call special-cases.
 *
 * @task T9792
 */
function resolveListLimit(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return Number.POSITIVE_INFINITY;
    return Math.floor(raw);
  }
  return DOCS_LIST_DEFAULT_LIMIT;
}

/**
 * Comparator factories for the supported {@link DocsListOrderBy} keys.
 *
 * Each comparator works against the flat wire-format row produced by the
 * docs.list handler — slug-less rows sort AFTER slug-bearing ones so the
 * `slug` ordering produces a stable, agent-friendly listing.
 *
 * @task T9792
 */
function compareByOrderBy(
  orderBy: DocsListOrderBy,
): (a: { sha256: string; slug?: string; createdAt: string }, b: typeof a) => number {
  if (orderBy === 'sha') return (a, b) => a.sha256.localeCompare(b.sha256);
  if (orderBy === 'slug') {
    return (a, b) => {
      const left = a.slug ?? '';
      const right = b.slug ?? '';
      if (!left && right) return 1;
      if (left && !right) return -1;
      return left.localeCompare(right);
    };
  }
  // newest — descending by createdAt (ISO 8601 lexicographic == chronological)
  return (a, b) => b.createdAt.localeCompare(a.createdAt);
}

/**
 * The rows one page shows (T16616): current docs first, earlier versions and
 * retired docs after them, each part in the requested order. `sha` keeps the
 * plain content order.
 */
function windowOf(
  docs: readonly ResolvedDoc[],
  orderBy: DocsListOrderBy,
  limit: number,
): { docs: ResolvedDoc[]; older: number } {
  const compare = compareByOrderBy(orderBy);
  const key = (doc: ResolvedDoc) => ({
    sha256: doc.sha256,
    slug: doc.slug ?? undefined,
    createdAt: doc.createdAt,
  });
  const sorted = [...docs].sort(
    (a, b) =>
      (orderBy === 'sha' ? 0 : Number(isOlderDoc(a)) - Number(isOlderDoc(b))) ||
      compare(key(a), key(b)),
  );
  const page = Number.isFinite(limit) ? sorted.slice(0, limit) : sorted;
  return { docs: page, older: page.filter(isOlderDoc).length };
}

/** Say what the rows marked `older` are. */
function olderHint(count: number): string {
  return `${count} row(s) are marked older: an earlier version (revisionOf names the current doc) or a retired doc.`;
}

/** The `docs.list` rows: what each doc is called, who owns it, its state and content address. */
async function listRows(
  model: DocsReadModel,
  docs: readonly ResolvedDoc[],
): Promise<DocsAttachmentRow[]> {
  const rows: DocsAttachmentRow[] = [];
  // One body at a time: `--limit 0` can list thousands.
  for (const doc of docs) rows.push(listRow(doc, await model.titleOf(doc)));
  return rows;
}

function listRow(doc: ResolvedDoc, title: string): DocsAttachmentRow {
  return {
    id: doc.id,
    // The full digest, never a display form: a consumer compares content by it (T11294).
    sha256: doc.sha256,
    kind: 'blob',
    mime: doc.mimeType ?? '—',
    size: doc.sizeBytes,
    createdAt: doc.createdAt,
    // The stored ref_count (T11572), so `docs list` agrees with `docs add`.
    refCount: doc.refCount,
    title,
    status: doc.lifecycleStatus,
    ...(isOlderDoc(doc) ? { older: true as const } : {}),
    ...(doc.revisionOf !== undefined ? { revisionOf: doc.revisionOf } : {}),
    ...(doc.slug ? { slug: doc.slug } : {}),
    ...(doc.kind ? { type: doc.kind as DocsType } : {}),
    ...(doc.displayNumber !== null ? { displayNumber: doc.displayNumber } : {}),
    ownerId: doc.ownerId,
    ownerType: doc.ownerType as AttachmentRef['ownerType'],
  };
}

// ─── Typed inner handler ──────────────────────────────────────────────────────

/**
 * Run a decision-link write and keep the accessor's refusal code (T13598).
 *
 * @param op - The operation name for the envelope.
 * @param write - The accessor call.
 * @returns The success envelope, or the CleoError's LAFS code (revoked pair, unknown link).
 */
async function decisionLinkResponse(
  op: 'link-decision' | 'unlink-decision',
  write: () => Promise<DocsDecisionLinkResult>,
) {
  try {
    return lafsSuccess<DocsDecisionLinkResult>(await write(), op);
  } catch (err) {
    if (!(err instanceof CleoError)) throw err;
    return lafsError(
      err.toLAFSError().code, // @sync-invariant docs.decision-adr-links.revoke-monotonic the accessor's refusal (re-link of a revoked pair, revoke of an unknown link) is surfaced unchanged
      err.message,
      op,
      err.fix ?? 'cleo docs list --type adr',
    );
  }
}

/**
 * Typed inner handler for the docs domain.
 *
 * All per-op logic lives here with fully-narrowed params (no `as string` casts).
 * The outer {@link DocsHandler} class delegates to this via `typedDispatch` +
 * {@link docsEnvelopeToResponse} so the registry sees the expected
 * `query`/`mutate` interface while every param access is type-safe.
 *
 * @see ADR-058 — typed-dispatch migration
 * @task T1529 — docs typed-dispatch migration (P0)
 */
const _docsTypedHandler = defineTypedHandler<DocsTypedOps>('docs', {
  // ── docs.list ──────────────────────────────────────────────────────────────

  list: async (params) => {
    // SSoT-EXEMPT:dispatch-normalize — docs.list accepts three aliased owner params;
    // normalization to ownerId is a docs-domain concern, not a Core concern.
    const ownerId = params.task ?? params.session ?? params.observation;
    // T9792 — when no owner scope is provided, auto-promote to project scope
    // (was: E_INVALID_INPUT). The CLI layer surfaces a hint when this default
    // kicks in so agents notice that a narrower flag may have been intended.
    const explicitProject = params.project === true;
    const isProjectScope = explicitProject || !ownerId;

    // Validate `--type` filter if provided (T9637).
    let typeFilter: DocsType | undefined;
    if (params.type !== undefined) {
      if (!validateDocsType(params.type)) {
        return lafsError(
          'E_INVALID_TYPE',
          `type must be one of: ${registeredKindList()} — got '${String(params.type)}'`,
          'list',
        );
      }
      typeFilter = params.type;
    }

    // T9792 — resolve browsing window + sort key. Both fields are mirrored
    // into the result envelope so consumers can paginate without re-deriving
    // the default. `Number.POSITIVE_INFINITY` is the "no limit" sentinel.
    const effectiveLimit = resolveListLimit(params.limit);
    const orderBy = normaliseOrderBy(params.orderBy);

    // T9792 — surface a one-line hint when the auto-promote kicked in or
    // when the limit truncated the result set, so the JSON envelope tells
    // agents how to narrow / widen the next call.
    const autoPromoted = isProjectScope && !explicitProject;
    const hintParts: string[] = [];
    if (autoPromoted) {
      hintParts.push(
        'no scope set — defaulted to --project. Pass --task <id>, --session <id>, ' +
          'or --observation <id> for a narrower listing.',
      );
    }

    // T11050 — route list through the canonical DocsReadModel
    const model = createDocsReadModel();
    const backend: AttachmentBackend = await currentAttachmentBackend();

    if (isProjectScope) {
      // Project-scoped: use the read model's listProjectDocs
      // T14115: read every match, then apply the window, so the envelope can
      // say how many matched and whether this page left any out.
      const docs = await model.listProjectDocs({ kind: typeFilter });

      const totalCount = docs.length;
      const window = windowOf(docs, orderBy, effectiveLimit);
      if (window.older > 0) hintParts.push(olderHint(window.older));
      const projected = await listRows(model, window.docs);

      const truncated = totalCount > projected.length;
      if (truncated) {
        hintParts.push(
          `showing ${projected.length} of ${totalCount} — pass --limit <N> to widen or page further.`,
        );
      }

      return lafsSuccess<DocsListResult>(
        {
          ownerId: '',
          ownerType: 'task',
          project: true,
          ...(typeFilter !== undefined ? { type: typeFilter } : {}),
          count: projected.length,
          ...(truncated ? { totalCount } : {}),
          population: {
            matched: totalCount,
            returned: projected.length,
            truncated,
            limit: Number.isFinite(effectiveLimit) ? effectiveLimit : null,
          },
          limit: Number.isFinite(effectiveLimit) ? effectiveLimit : 0,
          orderBy,
          ...(hintParts.length > 0 ? { hint: hintParts.join(' ') } : {}),
          attachments: projected,
          attachmentBackend: backend as DocsListResult['attachmentBackend'],
        },
        'list',
      );
    }

    // Owner-scoped: use the read model's resolveByOwner
    const scopedOwner = ownerId as string;
    const ownerType = inferOwnerType(scopedOwner);

    const ownerDocs = await model.resolveByOwner(scopedOwner, { ownerType, kind: typeFilter });

    const totalCountOwner = ownerDocs.length;
    const windowOwner = windowOf(ownerDocs, orderBy, effectiveLimit);
    if (windowOwner.older > 0) hintParts.push(olderHint(windowOwner.older));
    const slicedOwner = await listRows(
      model,
      windowOwner.docs.map((doc) => ({ ...doc, ownerId: scopedOwner, ownerType })),
    );
    const truncatedOwner = totalCountOwner > slicedOwner.length;
    if (truncatedOwner) {
      hintParts.push(
        `showing ${slicedOwner.length} of ${totalCountOwner} — pass --limit <N> to widen or page further.`,
      );
    }

    return lafsSuccess<DocsListResult>(
      {
        ownerId: scopedOwner,
        ownerType,
        ...(typeFilter !== undefined ? { type: typeFilter } : {}),
        count: slicedOwner.length,
        ...(truncatedOwner ? { totalCount: totalCountOwner } : {}),
        population: {
          matched: totalCountOwner,
          returned: slicedOwner.length,
          truncated: truncatedOwner,
          limit: Number.isFinite(effectiveLimit) ? effectiveLimit : null,
        },
        limit: Number.isFinite(effectiveLimit) ? effectiveLimit : 0,
        orderBy,
        ...(hintParts.length > 0 ? { hint: hintParts.join(' ') } : {}),
        attachments: slicedOwner,
        attachmentBackend: backend as DocsListResult['attachmentBackend'],
      },
      'list',
    );
  },

  // ── docs.generate ──────────────────────────────────────────────────────────

  generate: async (params) => {
    const forId = params.for;
    if (!forId) {
      return lafsError('E_INVALID_INPUT', '--for <taskId|epicId> is required', 'generate');
    }

    const cwd = getProjectRoot();
    const result = await generateDocsLlmsTxt({ ownerId: forId, cwd });

    let attachmentId: string | undefined;
    let attachmentSha256: string | undefined;

    if (params.attach) {
      // Store the generated content back as an llms-txt attachment
      const store = createAttachmentStore();
      const ownerType = inferOwnerType(forId);
      const contentBytes = Buffer.from(result.content, 'utf-8');
      const llmsTxtDescriptor: Omit<LlmsTxtAttachment, 'sha256'> = {
        kind: 'llms-txt',
        source: 'generated',
        content: result.content,
        description: `llms.txt for ${forId} (${result.attachmentCount} docs)`,
        labels: ['llms-txt', 'generated'],
      };
      const meta = await store.put(
        contentBytes,
        llmsTxtDescriptor,
        ownerType,
        forId,
        'cleo-docs-generate',
        cwd,
      );
      attachmentId = meta.id;
      attachmentSha256 = meta.sha256;
    }

    return lafsSuccess<DocsGenerateResult>(
      {
        forId,
        content: result.content,
        attachmentCount: result.attachmentCount,
        usedLlmtxtPackage: result.usedLlmtxtPackage,
        ...(attachmentId !== undefined
          ? {
              attached: true,
              attachmentId,
              attachmentSha256,
            }
          : { attached: false }),
      },
      'generate',
    );
  },

  // ── docs.llm-output (T11137) ──────────────────────────────────────────────
  'llm-output': async (params) => {
    const forId = params.for;
    if (!forId) {
      return lafsError('E_INVALID_INPUT', '--for <entityId> is required', 'llm-output');
    }
    let mode: LlmOutputMode;
    if (params.mode !== undefined) {
      const { LLM_OUTPUT_MODES } = await import('@cleocode/contracts/operations/docs');
      const raw = String(params.mode);
      if (!(LLM_OUTPUT_MODES as readonly string[]).includes(raw)) {
        return lafsError(
          'E_INVALID_INPUT',
          `--mode must be one of: ${LLM_OUTPUT_MODES.join('|')}`,
          'llm-output',
        );
      }
      mode = raw as LlmOutputMode;
    } else {
      mode = /^T\d+$/i.test(forId) ? 'task-export' : 'attachment-bundle';
    }
    const cwd = getProjectRoot();
    if (mode === 'task-export') {
      const result = await exportTaskDocument({
        taskId: forId,
        includeAttachments: params.includeAttachments !== false,
        includeMemoryRefs: params.includeMemoryRefs === true,
        projectRoot: cwd,
      });
      return lafsSuccess<DocsLlmOutputResult>(
        {
          forId,
          mode: 'task-export',
          content: result.markdown,
          sectionCount: result.pages,
          usedLlmtxtPackage: true,
        },
        'llm-output',
      );
    }
    const result = await generateDocsLlmsTxt({ ownerId: forId, cwd });
    let aid: string | undefined, asha: string | undefined;
    if (params.attach) {
      const store = createAttachmentStore();
      const desc: Omit<LlmsTxtAttachment, 'sha256'> = {
        kind: 'llms-txt' as const,
        source: 'generated',
        content: result.content,
        description: `llms.txt for ${forId}`,
        labels: ['llms-txt', 'generated'],
      };
      const meta = await store.put(
        Buffer.from(result.content, 'utf-8'),
        desc,
        inferOwnerType(forId),
        forId,
        'cleo-docs-llm-output',
        cwd,
      );
      aid = meta.id;
      asha = meta.sha256;
    }
    return lafsSuccess<DocsLlmOutputResult>(
      {
        forId,
        mode: 'attachment-bundle',
        content: result.content,
        sectionCount: result.attachmentCount,
        usedLlmtxtPackage: result.usedLlmtxtPackage,
        ...(aid
          ? { attached: true, attachmentId: aid, attachmentSha256: asha }
          : { attached: false }),
      },
      'llm-output',
    );
  },

  // ── docs.fetch ─────────────────────────────────────────────────────────────

  fetch: async (params) => {
    const ref = params.attachmentRef;
    if (!ref) {
      return lafsError(
        'E_INVALID_INPUT',
        'attachmentRef is required (attachment ID or SHA-256 hex)',
        'fetch',
      );
    }

    // T11050 — route fetch through the canonical DocsReadModel
    // T14872 — one resolution for every fetch surface: registry slug, then
    // attachment id / sha, then any slug `docs list` shows (manifest-only
    // blobs included); a miss names the nearest slugs.
    const model = createDocsReadModel();
    const resolved = await model.resolveRef(ref);
    if (!resolved.ok) {
      const miss = describeDocRefMiss(ref, resolved);
      return lafsError('E_NOT_FOUND', miss.message, 'fetch', miss.fix, miss.details);
    }
    const { doc, note } = resolved;

    // Fetch content through the read model
    const content = await model.fetchContent(doc);
    if (content === null) {
      return lafsError(
        'E_NOT_FOUND',
        `Content not retrievable: ${ref} — the doc's bytes are not in the blob store; ` +
          'run `cleo docs doctor --repair` to backfill hash-verified legacy bytes (T13653)',
        'fetch',
      );
    }

    const backend: AttachmentBackend = await currentAttachmentBackend();

    // T13359 — surface the D#### decisions this ADR doc ratifies, the
    // ADR→decision direction of the two-way trace (spec §4, D11165). The
    // ledger stays the operational authority; the field is omitted when the
    // doc has no live (non-revoked) links.
    const linkedDecisions = doc.slug
      ? (await listDecisionLinksForAdr(getProjectRoot(), doc.slug)).map((link) => link.decisionId)
      : undefined;

    // T13352 — the shared builder surfaces decoded text by default, the real
    // refCount, and a storage path resolved against the doc's actual store.
    return lafsSuccess<DocsFetchResult>(
      await buildDocsFetchResult({
        doc,
        content,
        projectRoot: getProjectRoot(),
        attachmentBackend: backend,
        ...(linkedDecisions !== undefined ? { linkedDecisions } : {}),
        ...(note !== undefined ? { note } : {}),
      }),
      'fetch',
    );
  },

  // ── docs.doctor ────────────────────────────────────────────────────────────

  doctor: async (params) => {
    const apply = params.apply === true;
    const repair = params.repair === true;
    const projectRoot = getProjectRoot();
    // T14651: a named archive target is a pair; refuse half of one before the
    // backup below is taken.
    const publication = params.publication?.trim() ?? '';
    const archiveInto = params.archiveInto?.trim() ?? '';
    const named = publication !== '' || archiveInto !== '';
    if (named && (publication === '' || archiveInto === '')) {
      return lafsError(
        'E_DOCS_DOCTOR_ARCHIVE_INTO_INVALID', // @sync-invariant none:input-shape an argument refusal before the backup and any repair write; nothing was written
        'docs doctor: --publication <path> and --archive-into <slug> are given together',
        'doctor',
      );
    }

    // T13447 — an apply/repair run must have a fresh backup. Create it through the
    // same core function `cleo backup add` dispatches to, then hand the
    // resulting store snapshot to core as the receipt (existence + mtime is
    // verified there). When the store file was not captured, refuse to apply.
    let backupReceiptPath: string | undefined;
    if (apply || repair) {
      const backup = await createSystemBackup(projectRoot, {
        type: 'snapshot',
        note: `docs doctor pre-repair (T13447${repair ? '/T13653' : ''})`,
      });
      // PROJECT_STORE_BACKUP_FILE in @cleocode/core/system/backup — the
      // snapshot filename prefix for the project store.
      const STORE_FILE = 'cleo.db';
      if (!backup.files.includes(STORE_FILE)) {
        return lafsError(
          'E_DOCS_DOCTOR_BACKUP_FAILED', // @sync-invariant none:input-shape a precondition refusal before any repair write; nothing was written
          'backup did not capture the project store — refusing to apply repairs',
          'doctor',
        );
      }
      backupReceiptPath = join(backup.path, `${STORE_FILE}.${backup.backupId}`);
    }

    const result = await runDocsDoctor(projectRoot, {
      apply,
      repair,
      ...(params.olderThanDays !== undefined ? { olderThanDays: params.olderThanDays } : {}),
      ...(typeof params.only === 'string'
        ? {
            only: params.only
              .split(',')
              .map((c) => c.trim())
              .filter((c) => c.length > 0),
          }
        : {}),
      ...(backupReceiptPath !== undefined ? { backupReceiptPath } : {}),
      // T14651: a caller-named archive target (the pair is checked above).
      ...(named ? { archiveInto: { publishedPath: publication, slug: archiveInto } } : {}),
      // T14188: mirrors and git come from the invoking checkout.
      checkoutRoot: resolveInvokingCheckout(),
    });
    if (!result.ok) {
      return lafsError(result.error.code, result.error.message, 'doctor');
    }
    const { only, diagnostics } = result.report;
    if (!only) return lafsSuccess<DocsDoctorResult>(result.report, 'doctor');
    // T16741: core checks every class; the answer holds what was asked for, and names the rest.
    const isNamed = ({ kind }: DocsDoctorDiagnostic): boolean => only.some((name) => name === kind);
    const others = diagnostics.filter((d) => !isNamed(d) && d.count > 0);
    const leftOut = {
      classes: others.map(({ kind }) => kind),
      findings: others.reduce((sum, { count }) => sum + count, 0),
      read: 'cleo docs doctor',
    };
    return lafsSuccess<DocsDoctorResult>(
      {
        ...result.report,
        diagnostics: diagnostics.filter(isNamed),
        ...(others.length > 0 && { leftOut }),
      },
      'doctor',
    );
  },

  // ── docs.migrate (T13360 — spec §5 honest legacy docs import) ─────────────

  migrate: async (params) => {
    const projectRoot = getProjectRoot();
    // T14329: every un-migrated doc by default (one run, one backup); --limit batches.
    const limit = params.limit;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      return lafsError(
        'E_INVALID_INPUT', // @sync-invariant none:input-shape a non-positive or fractional --limit is refused before the store is opened
        `--limit must be a positive integer (got ${String(params.limit)})`,
        'migrate',
      );
    }
    // The T13448 harness needs the live native handle; opening through the
    // chokepoint also ensures migrations are reconciled before we read.
    const { getDb, getNativeDb } = await sqliteForMigration();
    await getDb(projectRoot);
    const native = getNativeDb(projectRoot);
    if (native === null) {
      return lafsError(
        'E_DOCS_MIGRATE_NO_STORE', // @sync-invariant none:input-shape the project store could not be opened; nothing was written
        'docs migrate requires an open project store — the migration wrote nothing',
        'migrate',
      );
    }
    const result = await runLegacyDocMigration({
      projectRoot,
      db: native,
      cwd: projectRoot,
      ...(limit !== undefined ? { limit } : {}),
      dryRun: params.dryRun === true,
    });
    const step = result.report.steps[0];
    // T14336: moved docs come from the receipts (a dry run reports the plan).
    const movedCount = params.dryRun === true ? result.counts.toRekey : result.rekeyed.length;
    const moved =
      (movedCount > 0
        ? `; ${params.dryRun ? 'would move' : 'moved'} ${movedCount} doc(s) onto the shared identity`
        : '') +
      (result.rekeySkipped.length > 0
        ? `; ${result.rekeySkipped.length} doc(s) cannot move (${result.rekeySkipped
            .map((d) => `${d.slug}: ${d.reason}, held by ${d.holder}`)
            .join('; ')})`
        : '');
    const left =
      result.counts.remaining > 0
        ? `; ${result.counts.remaining} left (limit ${limit}): run cleo docs migrate again`
        : '';
    const summary = params.dryRun
      ? `legacy docs migration dry run: would capture ${result.counts.toCapture}, mark ` +
        `${result.counts.toMarkDangling} dangling (${result.counts.versions} history rows); ` +
        `${result.counts.toSkip} already migrated, ${result.counts.nativeConflicts} native-conflict skips${moved}${left}; nothing written`
      : result.skippedStep
        ? `legacy docs migration: nothing to migrate (${result.counts.toSkip} already migrated, ` +
          `${result.counts.nativeConflicts} native-conflict skips${moved}); no snapshot written`
        : result.report.status === 'completed'
          ? `legacy docs migration: ${result.counts.toCapture} captured, ` +
            `${result.counts.toMarkDangling} dangling, ${result.counts.toSkip} already migrated, ` +
            `${result.counts.nativeConflicts} native-conflict skips ` +
            `(${result.counts.versions} history rows)${moved}${left}`
          : `legacy docs migration ${result.report.status}: ${result.report.failure ?? 'step failed'}`;
    return lafsSuccess<DocsMigrateResult>(
      {
        status: result.report.status,
        captured: result.counts.toCapture,
        dangling: result.counts.toMarkDangling,
        skipped: result.counts.toSkip,
        nativeConflicts: result.counts.nativeConflicts,
        versionsImported: result.counts.versions,
        remaining: result.counts.remaining,
        rekeyed: movedCount,
        rekeySkipped: result.rekeySkipped,
        dryRun: params.dryRun === true,
        failure: result.report.failure,
        backupId: step?.backup?.backupId ?? null,
        transaction: step?.transaction ?? 'none',
        summary,
      },
      'migrate',
    );
  },

  // ── docs.modernize (T14113 — messy docs folder → linked CleoDocs) ─────────

  modernize: async (params) => {
    let result: Awaited<ReturnType<typeof runDocsModernize>>;
    try {
      result = await runDocsModernize(
        getProjectRoot(),
        {
          ...params,
          exclude: params.exclude
            ?.split(',')
            .map((e) => e.trim())
            .filter(Boolean),
        },
        // T14188: the folder and plan files are the invoking checkout's.
        { checkoutRoot: resolveInvokingCheckout() },
      );
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String(err.code) : '';
      // @sync-invariant none:input-shape modernize refusals (stale plan, missing root, unknown receipt) happen before the step they guard
      if (!code.startsWith('E_MODERNIZE')) throw err;
      return lafsError(
        code, // @sync-invariant none:input-shape a stale plan, missing root or unknown receipt is refused; the receipt holds any earlier step
        err instanceof Error ? err.message : code,
        'modernize',
      );
    }
    const counts = result.plan?.counts;
    const summary =
      result.mode === 'rollback'
        ? `rolled back ${result.receipt?.runId} (${result.receipt?.ops.length ?? 0} steps reversed)`
        : (result.plan?.mode === 'store'
            ? `${result.plan.storeRows?.length ?? 0} stored docs to re-kind or re-slug`
            : `${result.plan?.rows.length ?? 0} files: ${counts?.keep ?? 0} keep, ${counts?.rename ?? 0} rename, ` +
              `${counts?.['merge-into'] ?? 0} merge, ${counts?.delete ?? 0} delete, ` +
              `${result.plan?.linkFixes?.length ?? 0} link-fix`) +
          (result.receipt
            ? `; applied as ${result.receipt.runId} (${result.receipt.ops.length} steps, ${result.receipt.edgeCount} graph edges)`
            : '; dry run, nothing written');
    return lafsSuccess<DocsModernizeResult>({ ...result, summary }, 'modernize');
  },

  // ── docs.add ───────────────────────────────────────────────────────────────

  add: async (params) => {
    const startedAt = Date.now();
    const {
      ownerId,
      file: filePath,
      url,
      content: inlineContent,
      desc: description,
      labels: rawLabels,
      attachedBy: rawAttachedBy,
      slug: rawSlug,
      title: rawTitle,
      type: rawType,
      strict: strictMode,
      newBecause,
      applySuggested,
    } = params;
    if (!ownerId) {
      return lafsError('E_INVALID_INPUT', 'ownerId is required', 'add');
    }

    // T10965 — inline authoring. Exactly one source (file | url | content)
    // must be supplied. `content` is mutually exclusive with file/url because
    // the three write distinct attachment kinds (local-file / url / blob).
    const hasContent = typeof inlineContent === 'string';
    const sourceCount = (filePath ? 1 : 0) + (url ? 1 : 0) + (hasContent ? 1 : 0);
    if (sourceCount === 0) {
      return lafsError(
        'E_INVALID_INPUT',
        'Provide a file path (positional or --file), --url, or --content <text>',
        'add',
      );
    }
    if (sourceCount > 1) {
      return lafsError(
        'E_INVALID_INPUT',
        '--file, --url, and --content are mutually exclusive — provide exactly one source',
        'add',
        'Use `cleo docs add <owner> ./file.md` OR `--url <url>` OR `--content "<text>"` (not more than one).',
      );
    }

    const { captureDocumentProjection, projectDocumentAttachment } = await import(
      '@cleocode/core/docs/projection'
    );
    const { consumeReservedSlug, releaseReservedSlug } = await import(
      '@cleocode/core/docs/slug-allocator'
    );
    const { validateDocBody } = await import('@cleocode/core/docs/validate-body');
    const projectRoot = getProjectRoot();
    return worktreeScope.run(
      {
        ...worktreeScope.getStore(),
        worktreeRoot: projectRoot,
        projectHash: generateProjectHash(projectRoot),
      },
      async () => {
        const projectionCapture = await captureDocumentProjection(
          projectRoot,
          rawAttachedBy ?? 'cleo-docs-add',
          randomUUID(),
          undefined,
          startedAt,
        );
        try {
          // T10159 (Saga T9855 / Epic T10157) — resolve the literal `AUTO` token
          // BEFORE shape validation. The slug `adr-AUTO-saga-fix` carries an
          // uppercase `AUTO` placeholder that would otherwise fail the strict
          // lowercase-kebab regex. `allocateAutoSlug` atomically scans the
          // `attachments` table for the kind's existing numeric portion (e.g.
          // adr-077-...) and substitutes the next available number into the
          // slug. Non-AUTO slugs pass through unchanged.
          let slug: string | undefined;
          if (rawSlug !== undefined) {
            let candidate = rawSlug as string;
            if (typeof candidate === 'string' && candidate.includes(AUTO_TOKEN)) {
              const allocated = await allocateAutoSlugForDispatch(projectRoot, {
                kind: typeof rawType === 'string' ? rawType : '',
                rawSlug: candidate,
              });
              candidate = allocated.resolvedSlug;
            }
            // T14929: --apply-suggested takes the naming rule's suggestion
            // instead of refusing; every check below runs on the new slug.
            if (applySuggested === true) {
              const nameCheck = await docNameViolation(
                candidate,
                typeof rawType === 'string' ? rawType : undefined,
              );
              if (nameCheck !== null) {
                pushWarning({
                  // @sync-invariant none:input-shape the warning reports a slug swap the caller asked for; nothing is rejected
                  code: 'W_DOC_SLUG_SUGGESTED',
                  message: `slug "${candidate}" breaks the doc naming rule; using "${nameCheck.suggestion}" (--apply-suggested)`,
                });
                candidate = nameCheck.suggestion;
              }
            }
            const check = validateSlug(candidate);
            if (!check.valid) {
              return lafsError('E_INVALID_SLUG', check.reason, 'add');
            }
            slug = candidate;
          }

          // T9637 — validate type against the closed taxonomy set.
          let type: DocsType | undefined;
          if (rawType !== undefined) {
            if (!validateDocsType(rawType)) {
              return lafsError(
                'E_INVALID_TYPE',
                `type must be one of: ${registeredKindList()} — got '${String(rawType)}'`,
                'add',
              );
            }
            type = rawType;
          }

          // T10367 (Saga T10288 · Epic T10290 · E2.2) — changeset DocKind delegation.
          //
          // The `changeset` kind is `canonicalHome: 'ssot-first'` in `.cleo/canon.yml`
          // and the WriterRegistry (T10366) names `writeChangesetEntry` as the sole
          // writer. `cleo docs add --type changeset` therefore MUST flow through
          // the dual-write transaction in `packages/core/src/changesets/writer.ts`
          // instead of the generic attachment-store path below — otherwise the
          // bytes land in the SSoT blob store BUT skip the `.changeset/<slug>.md`
          // file mirror that the release-plan aggregator + human reviewers read.
          //
          // Contract:
          //   - File body MUST carry a valid changeset frontmatter (id, tasks,
          //     kind, summary). Missing frontmatter → E_REQUIRES_CHANGESET_VERB
          //     with a fix hint pointing at `cleo changeset add` for guided
          //     authoring (the CLI flag-prompt surface is the friendlier path
          //     when the operator only has free-form prose).
          //   - When --slug is provided alongside --type changeset, it MUST match
          //     the frontmatter `id`. The frontmatter is canonical; --slug is
          //     redundant but accepted for symmetry with the rest of `docs add`.
          //   - On success the LAFS envelope mirrors what `cleo changeset add`
          //     emits — `slug`, `attachmentId`, `sha256`, plus `type: 'changeset'`
          //     and `kind: 'blob'` (the SSoT blob kind).
          //
          // The file branch below is bypassed entirely in this path — there is
          // exactly ONE canonical writer for the `changeset` kind. Optional graph and
          // sourced-observation work is prepared only after its accepted attachment,
          // using the same captured projection service as the other add branches.
          if (type === 'changeset') {
            if (!filePath) {
              return lafsError(
                'E_INVALID_INPUT',
                'changeset writes require a --file path (URL attachments are not supported for changesets)',
                'add',
              );
            }
            const absPath = resolve(filePath);
            let bytes: Buffer;
            try {
              bytes = await readFile(absPath);
            } catch {
              return lafsError('E_FILE_ERROR', `Cannot read file: ${absPath}`, 'add');
            }
            const { parseChangesetFrontmatter } = await import(
              '@cleocode/core/changesets/parse-frontmatter'
            );
            const parsed = parseChangesetFrontmatter(bytes.toString('utf-8'));
            if (!parsed.ok) {
              // Map the discriminated parser failure to a single envelope code.
              // E_REQUIRES_CHANGESET_VERB tells the operator that this kind has
              // a dedicated CLI verb for guided authoring — `cleo changeset add`
              // prompts for every required field. The `details.parserError`
              // field carries the raw failure shape so agents can post-process
              // without re-running the parser.
              let message: string;
              if (parsed.error === 'missing-frontmatter') {
                message =
                  'changeset file is missing the `---`-fenced YAML frontmatter. ' +
                  'Required fields: id, tasks, kind, summary.';
              } else if (parsed.error === 'missing-required') {
                message = `changeset frontmatter is missing required fields: ${parsed.missing.join(', ')}.`;
              } else if (parsed.error === 'yaml-invalid') {
                const lineHint = parsed.line !== undefined ? ` (line ${parsed.line})` : '';
                message = `changeset frontmatter YAML is invalid${lineHint}: ${parsed.parserMessage}`;
              } else {
                // schema-invalid
                message = `changeset frontmatter failed schema validation: ${parsed.issues.join('; ')}`;
              }
              return {
                success: false,
                error: {
                  code: 'E_REQUIRES_CHANGESET_VERB',
                  message,
                  details: {
                    fix: 'Use `cleo changeset add --slug <id> --tasks <T####> --kind <kind> --summary <text>` for guided authoring.',
                    parserError: parsed.error,
                    ...(parsed.error === 'missing-required' ? { missing: parsed.missing } : {}),
                    ...(parsed.error === 'schema-invalid' ? { issues: parsed.issues } : {}),
                  },
                },
              };
            }

            // If --slug was also provided, cross-check against the frontmatter id.
            // The frontmatter wins — but a mismatch is almost always an operator
            // bug (typo in either surface) so we fail loud rather than silently
            // discard the flag.
            if (slug !== undefined && slug !== parsed.entry.id) {
              return {
                success: false,
                error: {
                  code: 'E_SLUG_MISMATCH',
                  message: `--slug '${slug}' does not match changeset frontmatter id '${parsed.entry.id}'. The frontmatter is canonical — drop --slug or align it.`,
                },
              };
            }

            const outcome = await writeChangesetEntry(parsed.entry, {
              projectRoot,
              attachedBy:
                typeof rawAttachedBy === 'string' && rawAttachedBy.length > 0
                  ? rawAttachedBy
                  : 'cleo-docs-add',
            });
            if (!outcome.ok) {
              const err = outcome.error;
              if (err.code === 'E_SLUG_PATTERN_MISMATCH') {
                const hint = err.example ? ` (example: ${err.example})` : '';
                return lafsError('E_SLUG_PATTERN_MISMATCH', `${err.message}${hint}`, 'add');
              }
              if (err.code === 'E_INVALID_ENTRY') {
                return lafsError('E_INVALID_INPUT', err.message, 'add');
              }
              if (err.code === 'E_FILE_WRITE_FAILED') {
                return lafsError('E_FILE_ERROR', err.message, 'add');
              }
              // T10388 — uniform E_SLUG_RESERVED shape across both writers. The
              // changeset writer now reserves slugs through the central allocator
              // BEFORE any filesystem or DB mutation; collisions surface here with
              // 3 suggested alternatives. The legacy E_SSOT_WRITE_FAILED code is
              // retained in `details.aliases` for one release of back-compat so
              // downstream consumers grepping for the old code can still match.
              if (err.code === 'E_SLUG_RESERVED') {
                return {
                  success: false,
                  error: {
                    code: 'E_SLUG_RESERVED',
                    message: err.message,
                    details: {
                      suggestions: err.suggestions,
                      aliases: err.aliases,
                    },
                  },
                };
              }
              // E_SSOT_WRITE_FAILED — bubble up so the operator can see the
              // underlying store error. The writer has already rolled back the
              // `.changeset/<slug>.md` file at this point.
              return lafsError('E_SSOT_WRITE_FAILED', err.message, 'add');
            }

            const projection =
              projectionCapture.status === 'ready'
                ? await projectDocumentAttachment(projectionCapture.context, {
                    attachmentId: outcome.result.attachmentId,
                    sha256: outcome.result.sha256,
                    ownerId: outcome.result.ownerId,
                    ownerType: 'task',
                    label: outcome.result.slug,
                  })
                : projectionCapture.outcome;

            // T11139 — audit trail
            try {
              writeAuditEntry(projectRoot, {
                op: 'docs.add',
                slug: outcome.result.slug,
                type: 'changeset',
                attachmentId: outcome.result.attachmentId,
                sha256: outcome.result.sha256,
                summary: `Added changeset '${outcome.result.slug}'`,
              });
            } catch {
              /* best-effort */
            }

            return lafsSuccess<DocsAddResult>(
              {
                projection,
                attachmentId: outcome.result.attachmentId,
                sha256: outcome.result.sha256,
                // writeChangesetEntry returns a freshly-minted ref so refCount is 1
                // (or more if the same content was already addressed by another
                // owner). The store sets the canonical value; mirroring it here
                // keeps the envelope shape identical to the file/url branches.
                refCount: 1,
                kind: 'blob',
                ownerId: outcome.result.ownerId,
                ownerType: 'task',
                // Cast: core returns 'llmtxt' (Wave C — legacy backend retired for mirror store).
                attachmentBackend:
                  (await currentAttachmentBackend()) as DocsAddResult['attachmentBackend'],
                slug: outcome.result.slug,
                type: 'changeset',
              },
              'add',
            );
          }

          // T10360 — when `--type adr` is set AND `--slug` is omitted, auto-allocate
          // the slug via the ADR chokepoint. The allocator probes the docs SSoT for
          // the highest existing ADR number, increments by 1, and reserves
          // `adr-NNN-<kebab-title>` via the T10392 reserveSlug chokepoint. The
          // returned slug is consumed by the imminent `attachmentStore.put` call
          // (same handshake as explicit `--slug` callers).
          //
          // `--title` is the canonical kebab-source. We validated its presence at
          // the CLI layer; here we re-check defensively for non-CLI callers
          // (HTTP, programmatic) so the error contract stays uniform.
          let adrNumber: number | undefined;
          if (type === 'adr' && slug === undefined) {
            if (typeof rawTitle !== 'string' || rawTitle.trim().length === 0) {
              return lafsError(
                'E_VALIDATION',
                'title is required when type=adr and slug is omitted — the allocator needs ' +
                  'a title to assemble adr-NNN-<kebab-title>',
                'add',
              );
            }
            const allocation = await allocateAdrSlug(projectRoot, { title: rawTitle });
            if (!allocation.ok) {
              return lafsError(allocation.code, allocation.message, 'add');
            }
            slug = allocation.slug;
            adrNumber = allocation.number;
          }

          // T9788 — when the registered kind requires an entityId, enforce the
          // kind's slug pattern on top of the shape check above. We accept a
          // missing slug (the store will assign one) but reject mismatches
          // with `E_SLUG_PATTERN_MISMATCH` + an example so the operator can fix
          // the input on retry.
          if (type !== undefined && slug !== undefined) {
            const patternCheck = getDocKindRegistry().validateSlug(type, slug);
            if (!patternCheck.ok) {
              // Release the auto-allocated reservation so it doesn't leak.
              if (adrNumber !== undefined) releaseReservedSlug(slug);
              const exampleHint = patternCheck.example ? ` (example: ${patternCheck.example})` : '';
              return lafsError(
                'E_SLUG_PATTERN_MISMATCH',
                `${patternCheck.error}${exampleHint}`,
                'add',
              );
            }
          }

          // T14129 (D11210) — a NEW slug names the doc's subject: no task id,
          // session id or date. Legacy docs keep their names; only add refuses.
          if (slug !== undefined) {
            const nameCheck = await docNameViolation(slug, type);
            if (nameCheck !== null) {
              if (adrNumber !== undefined) releaseReservedSlug(slug);
              return lafsError(
                'E_DOC_NAME_RULE', // @sync-invariant none:input-shape a slug that breaks the doc naming rule is refused before anything is written
                await describeDocNameViolation(slug, nameCheck),
                'add',
                // T14929: the same add, runnable, with --apply-suggested (inline
                // content is read back from stdin by `--content -`).
                [
                  'cleo docs add',
                  shellQuote(String(ownerId)),
                  filePath
                    ? shellQuote(String(filePath))
                    : url
                      ? `--url ${shellQuote(String(url))}`
                      : '--content -',
                  ...(type !== undefined ? [`--type ${type}`] : []),
                  `--slug ${shellQuote(slug)}`,
                  '--apply-suggested',
                ].join(' '),
                { suggestion: nameCheck.suggestion, reasons: nameCheck.reasons },
              );
            }
          }

          // T15039 (D11272): a runbook belongs to a task, and a task has one
          // runbook, updated in place: a second one is refused before any write.
          if (type === 'runbook') {
            const { runbookAddRefusal } = await import('@cleocode/core/docs/runbook');
            const refusal = await runbookAddRefusal(projectRoot, String(ownerId));
            if (refusal !== null) {
              return lafsError(
                'E_DOC_DUPLICATE', // @sync-invariant none:input-shape a second runbook for a task is refused before anything is written
                refusal.message,
                'add',
                refusal.fix,
                refusal.existing !== null ? { existing: refusal.existing } : undefined,
              );
            }
          }

          // T14109 (D11210): update before create. A doc that likely
          // duplicates an existing one is refused and routed to
          // `cleo docs update <slug>`, unless --new-because says why it is new.
          {
            const reason = typeof newBecause === 'string' ? newBecause.trim() : undefined;
            const dup = await import('@cleocode/core/docs/duplicate-check');
            if (reason !== undefined && reason.length < dup.NEW_BECAUSE_MIN_LENGTH) {
              if (adrNumber !== undefined && slug !== undefined) releaseReservedSlug(slug);
              return lafsError(
                'E_INVALID_INPUT', // @sync-invariant none:input-shape a too-short --new-because reason is refused before anything is written
                `--new-because needs a reason of at least ${dup.NEW_BECAUSE_MIN_LENGTH} characters saying why this is not an existing doc`,
                'add',
              );
            }
            const bytes =
              typeof inlineContent === 'string'
                ? Buffer.from(inlineContent, 'utf-8')
                : filePath
                  ? await readFile(resolve(String(filePath))).catch(() => null)
                  : null;
            const text = bytes?.toString('utf-8');
            const title =
              (typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle : null) ??
              (text ? dup.markdownTitle(text) : null);
            // Only canonical docs (typed) are compared; an untyped attachment
            // may share a blob with another owner by design.
            const match =
              type === undefined
                ? null
                : dup.findDuplicateDoc(
                    {
                      ...(slug !== undefined ? { slug } : {}),
                      ...(type !== undefined ? { kind: type } : {}),
                      ...(title !== null ? { title } : {}),
                      ...(text !== undefined ? { content: text } : {}),
                      ...(bytes
                        ? { sha256: createHash('sha256').update(bytes).digest('hex') }
                        : {}),
                    },
                    await dup.loadDuplicateCandidates(projectRoot, { kind: type }),
                    await dup.readDuplicateThresholds(projectRoot),
                  );
            if (match && reason === undefined) {
              if (adrNumber !== undefined && slug !== undefined) releaseReservedSlug(slug);
              const { message, fix } = dup.describeDuplicate(match);
              return lafsError(
                'E_DOC_DUPLICATE', // @sync-invariant none:input-shape a likely duplicate doc is refused before anything is written
                message,
                'add',
                fix,
                {
                  existing: { slug: match.slug, kind: match.kind, title: match.title },
                  rule: match.rule,
                  score: match.score,
                },
              );
            }
            if (match && reason !== undefined) {
              await dup.recordNewBecause(projectRoot, {
                slug: slug ?? null,
                kind: type ?? null,
                resembles: match,
                reason,
              });
            }
          }

          // T10386 (Saga T10288 · Epic T10289) — central slug-allocator chokepoint.
          //
          // Every writer that intends to attach a slug MUST call reserveSlug()
          // BEFORE attachmentStore.put. The allocator surfaces a uniform
          // E_SLUG_RESERVED envelope (with 3 derived suggestions) across both
          // writers (cleo docs add + cleo changeset add) so the operator sees the
          // same shape regardless of which CLI verb tripped the collision.
          //
          // The `kind` arg to reserveSlug() does NOT partition the namespace
          // (T10390 / E1.5 decision: global namespace). When --type is omitted we
          // pass the empty string; the value is reserved for future per-kind
          // suggestion derivation but does not affect uniqueness today.
          //
          // The post-write `E_SLUG_TAKEN` mapping in the catch blocks below
          // remains as a back-compat alias for ONE release (E_SLUG_TAKEN was the
          // docs-only error code shipped by T9636/T9637 before the allocator
          // collapsed both writers onto a single error shape). Downstream
          // consumers grepping for the legacy code can match
          // `details.aliases: ['E_SLUG_TAKEN']` until E2 deprecates the alias.
          // T10360 — when adrNumber is set, allocateAdrSlug() already reserved the
          // slug via reserveSlug() internally; skip the second chokepoint call to
          // avoid double-reservation. For all other paths the chokepoint runs.
          if (slug !== undefined && adrNumber === undefined) {
            const reservation = await reserveSlugForDispatch(projectRoot, {
              kind: type ?? '',
              slug,
            });
            if (!reservation.ok) {
              return {
                success: false,
                error: {
                  code: 'E_SLUG_RESERVED',
                  message: SLUG_COLLISION_GUIDANCE.replaceAll('{slug}', slug ?? ''),
                  fix: `cleo docs update ${slug ? shellQuote(slug) : '<slug>'} --file <your-file>`,
                  details: {
                    suggestions: reservation.suggestions,
                    aliases: ['E_SLUG_TAKEN'],
                  },
                },
              };
            }
          }

          const extras: { slug?: string; type?: string } = {};
          if (slug !== undefined) extras.slug = slug;
          if (type !== undefined) extras.type = type;

          const labels = parseLabels(rawLabels);
          const attachedBy = rawAttachedBy ?? 'human';
          const ownerType = inferOwnerType(ownerId);
          const store = createAttachmentStore();

          if (filePath) {
            // Local file attachment
            const absPath = resolve(filePath);
            let bytes: Buffer;
            try {
              bytes = await readFile(absPath);
            } catch {
              return lafsError('E_FILE_ERROR', `Cannot read file: ${absPath}`, 'add');
            }

            // T10160 — body schema validation per DocKind.
            //
            // Runs only when --type is supplied and the kind declares a
            // non-empty `requiredSections` in the canonical doc-kind taxonomy.
            // `strict: true` → missing sections fail the write with
            // `E_DOC_SCHEMA_MISMATCH`. Default (advisory) → a warning surfaces
            // through the AsyncLocalStorage warning collector so the envelope's
            // `meta.warnings` carries it; the write proceeds.
            //
            // URL attachments are skipped — there are no local bytes to scan.
            // Project-level extensions are picked up via `DocKindRegistry.load`
            // so a kind declared in `.cleo/docs-config.json` with
            // `requiredSections` participates in the same validator.
            if (type !== undefined) {
              const bodyText = bytes.toString('utf-8');
              let registry: DocKindRegistry | undefined;
              try {
                registry = DocKindRegistry.load(projectRoot);
              } catch {
                // Malformed extension config — fall back to built-ins-only.
                // `cleo check canon docs` surfaces the underlying diagnostic.
                registry = undefined;
              }
              const check = validateDocBody(type, bodyText, registry);
              if (!check.ok) {
                const missingList = check.missing.join(', ');
                if (strictMode === true) {
                  return lafsError(
                    'E_DOC_SCHEMA_MISMATCH',
                    `body for kind '${type}' is missing required section(s): ${missingList}`,
                    'add',
                    `Add the missing H2 section(s) — '## ${check.missing[0] ?? ''}' — then retry. ` +
                      `Pass --strict=false (default) to surface as an advisory warning instead of an error.`,
                    {
                      kind: type,
                      missing: check.missing,
                      strict: true,
                    },
                  );
                }
                // Advisory mode — push a warning and continue.
                pushWarning({
                  code: 'W_DOC_SCHEMA_MISMATCH',
                  message: `body for kind '${type}' is missing required section(s): ${missingList}. Add '--strict' to fail on schema violations.`,
                });
              }
            }

            const { docsUpdateMimeFromPath } = await import('@cleocode/core/docs/docs-update');
            const mime = docsUpdateMimeFromPath(absPath);
            const attachment: Omit<LocalFileAttachment, 'sha256'> = {
              kind: 'local-file',
              path: absPath,
              mime,
              size: bytes.length,
              ...(description ? { description } : {}),
              ...(labels ? { labels } : {}),
            };

            let meta: Awaited<ReturnType<typeof store.put>>;
            try {
              meta = await store.put(
                bytes,
                attachment,
                ownerType,
                ownerId,
                attachedBy,
                projectRoot,
                extras,
              );
            } catch (err) {
              // Release any reservation held by the allocator (explicit reserveSlug
              // OR auto-allocated ADR slug T10360) so retries do not see a stale
              // claim. Safe on any thrown error path because releaseReservedSlug()
              // is a no-op for un-reserved slugs.
              if (slug !== undefined) releaseReservedSlug(slug);
              if (err instanceof SlugCollisionError) {
                // T10386 — late-bound collision (cross-process race won by another
                // writer between reserveSlug() and put()). Surface the SAME
                // E_SLUG_RESERVED envelope as the early-bound chokepoint path so
                // operators see one uniform shape, with the legacy `E_SLUG_TAKEN`
                // code retained under `details.aliases` for one release of
                // back-compat.
                return {
                  success: false,
                  error: {
                    code: 'E_SLUG_RESERVED',
                    message: SLUG_COLLISION_GUIDANCE.replaceAll('{slug}', err.slug ?? ''),
                    fix: `cleo docs update ${err.slug ? shellQuote(err.slug) : '<slug>'} --file <your-file>`,
                    details: {
                      suggestions: err.suggestions,
                      aliases: ['E_SLUG_TAKEN'],
                    },
                  },
                };
              }
              throw err;
            }

            // T10360 — `attachmentStore.put` only consumes the reservation when
            // `CLEO_STRICT_SLUG_ALLOCATOR=1`. In non-strict mode (current default)
            // the auto-allocated slug would otherwise leak in the in-process
            // reservedSlugs set indefinitely. Consume defensively here.
            if (adrNumber !== undefined && slug !== undefined) consumeReservedSlug(slug);
            const headVersionUid =
              slug !== undefined
                ? await recordAddedDocHead(projectRoot, slug, attachedBy, bytes)
                : undefined;

            // T947 Wave C — llmtxt mirror is now the canonical blob storage path.
            // The legacy store write above remains for slug/refcount/lifecycle
            // support in tasks.db; the mirror keeps manifest.db in sync.
            let backend: AttachmentBackend = 'llmtxt';
            const fileName = absPath.split(/[\\/]/).pop() ?? meta.sha256.slice(0, 12);
            let mirrorName = fileName;
            try {
              const { mirrorNameOf } = await import('@cleocode/core/docs/document-copies');
              mirrorName = await mirrorNameOf(projectRoot, ownerId, meta.id, meta.sha256, fileName);
              const blobMirror = createAttachmentBlobStore(projectRoot);
              const mirrorResult = await blobMirror.put(ownerId, {
                name: mirrorName,
                data: new Uint8Array(bytes),
                contentType: mime,
              });
              backend = mirrorResult.backend;
            } catch {
              // Mirror write is best-effort — never fail docs add on it.
              backend = await currentAttachmentBackend();
            }

            const projection =
              projectionCapture.status === 'ready'
                ? await projectDocumentAttachment(projectionCapture.context, {
                    attachmentId: meta.id,
                    sha256: meta.sha256,
                    ownerId,
                    ownerType,
                    label: fileName,
                  })
                : projectionCapture.outcome;

            // T11139 — audit trail
            try {
              writeAuditEntry(projectRoot, {
                op: 'docs.add',
                slug,
                type,
                attachmentId: meta.id,
                sha256: meta.sha256,
                ownerId,
                summary: `Added doc '${slug ?? meta.sha256.slice(0, 12)}'${type ? ` of type '${type}'` : ''} for owner ${ownerId}`,
              });
            } catch {
              /* best-effort */
            }

            return lafsSuccess<DocsAddResult>(
              {
                projection,
                attachmentId: meta.id,
                sha256: meta.sha256,
                refCount: meta.refCount,
                kind: 'local-file',
                ownerId,
                ownerType,
                ...(mirrorName !== fileName ? { alias: { name: fileName, of: mirrorName } } : {}),
                // Cast: core returns 'llmtxt'|'legacy'; contracts uses 'legacy'|'llmstxt-v2' (T1529)
                attachmentBackend: backend as DocsAddResult['attachmentBackend'],
                ...(slug !== undefined ? { slug } : {}),
                ...(type !== undefined ? { type } : {}),
                ...(adrNumber !== undefined ? { adrNumber } : {}),
                ...(headVersionUid !== undefined ? { headVersionUid } : {}),
              },
              'add',
            );
          }

          // T10965 — inline content attachment. Authored on the CLI or piped via
          // stdin (`--content -`) with no backing file. Stored as a content-
          // addressed `blob` attachment so it flows through the EXACT same write
          // surface as a file-sourced add: tasks.db row (slug/refcount/lifecycle),
          // manifest.db mirror, graph node, memory observation, and audit trail.
          if (hasContent) {
            const bytes = Buffer.from(inlineContent, 'utf-8');

            // T10160 — body schema validation per DocKind (mirrors the file branch;
            // there are real bytes to scan here, unlike URL attachments).
            if (type !== undefined) {
              let registry: DocKindRegistry | undefined;
              try {
                registry = DocKindRegistry.load(projectRoot);
              } catch {
                registry = undefined;
              }
              const check = validateDocBody(type, inlineContent, registry);
              if (!check.ok) {
                const missingList = check.missing.join(', ');
                if (strictMode === true) {
                  // Release any allocator reservation so a rejected write does not
                  // leak the slug claim.
                  if (slug !== undefined) releaseReservedSlug(slug);
                  return lafsError(
                    'E_DOC_SCHEMA_MISMATCH',
                    `body for kind '${type}' is missing required section(s): ${missingList}`,
                    'add',
                    `Add the missing H2 section(s) — '## ${check.missing[0] ?? ''}' — then retry. ` +
                      `Pass --strict=false (default) to surface as an advisory warning instead of an error.`,
                    { kind: type, missing: check.missing, strict: true },
                  );
                }
                pushWarning({
                  code: 'W_DOC_SCHEMA_MISMATCH',
                  message: `body for kind '${type}' is missing required section(s): ${missingList}. Add '--strict' to fail on schema violations.`,
                });
              }
            }

            // The `blob` kind's `sha256`/`storageKey`/`size` are computed at the
            // AttachmentStore chokepoint (T11262/T11280) — pass placeholders.
            const mime = 'text/markdown';
            const attachment: Omit<BlobAttachment, 'sha256' | 'storageKey' | 'size'> = {
              kind: 'blob',
              mime,
              ...(description ? { description } : {}),
              ...(labels ? { labels } : {}),
            };

            let meta: Awaited<ReturnType<typeof store.put>>;
            try {
              meta = await store.put(
                bytes,
                attachment as Omit<BlobAttachment, 'sha256'>,
                ownerType,
                ownerId,
                attachedBy,
                projectRoot,
                extras,
              );
            } catch (err) {
              if (slug !== undefined) releaseReservedSlug(slug);
              if (err instanceof SlugCollisionError) {
                return {
                  success: false,
                  error: {
                    code: 'E_SLUG_RESERVED',
                    message: SLUG_COLLISION_GUIDANCE.replaceAll('{slug}', err.slug ?? ''),
                    fix: `cleo docs update ${err.slug ? shellQuote(err.slug) : '<slug>'} --content "..."`,
                    details: {
                      suggestions: err.suggestions,
                      aliases: ['E_SLUG_TAKEN'],
                    },
                  },
                };
              }
              throw err;
            }

            if (adrNumber !== undefined && slug !== undefined) consumeReservedSlug(slug);
            const headVersionUid =
              slug !== undefined
                ? await recordAddedDocHead(projectRoot, slug, attachedBy, bytes)
                : undefined;

            // T947 Wave C — manifest.db blob mirror. Use the slug (or sha prefix)
            // as the blob name so `blobList`/`publishDocs` see a stable handle.
            const blobName = slug ?? meta.sha256.slice(0, 12);
            let backend: AttachmentBackend = 'llmtxt';
            try {
              const blobMirror = createAttachmentBlobStore(projectRoot);
              const mirrorResult = await blobMirror.put(ownerId, {
                name: blobName,
                data: new Uint8Array(bytes),
                contentType: mime,
              });
              backend = mirrorResult.backend;
            } catch {
              backend = await currentAttachmentBackend();
            }

            const projection =
              projectionCapture.status === 'ready'
                ? await projectDocumentAttachment(projectionCapture.context, {
                    attachmentId: meta.id,
                    sha256: meta.sha256,
                    ownerId,
                    ownerType,
                    label: blobName,
                  })
                : projectionCapture.outcome;

            // T11139 — audit trail.
            try {
              writeAuditEntry(projectRoot, {
                op: 'docs.add',
                slug,
                type,
                attachmentId: meta.id,
                sha256: meta.sha256,
                ownerId,
                summary: `Added inline doc '${slug ?? meta.sha256.slice(0, 12)}'${type ? ` of type '${type}'` : ''} for owner ${ownerId}`,
              });
            } catch {
              /* best-effort */
            }

            return lafsSuccess<DocsAddResult>(
              {
                projection,
                attachmentId: meta.id,
                sha256: meta.sha256,
                refCount: meta.refCount,
                kind: 'blob',
                ownerId,
                ownerType,
                // Cast: core returns 'llmtxt'|'legacy'; contracts uses 'legacy'|'llmstxt-v2' (T1529)
                attachmentBackend: backend as DocsAddResult['attachmentBackend'],
                ...(slug !== undefined ? { slug } : {}),
                ...(type !== undefined ? { type } : {}),
                ...(adrNumber !== undefined ? { adrNumber } : {}),
                ...(headVersionUid !== undefined ? { headVersionUid } : {}),
              },
              'add',
            );
          }

          // URL attachment — store metadata without caching bytes
          if (url) {
            const attachment: Omit<UrlAttachment, never> = {
              kind: 'url',
              url,
              ...(description ? { description } : {}),
              ...(labels ? { labels } : {}),
            };

            // For URL-only attachments, use the URL as content so we have a sha256
            const urlBytes = Buffer.from(url, 'utf-8');
            let meta: Awaited<ReturnType<typeof store.put>>;
            try {
              meta = await store.put(
                urlBytes,
                attachment,
                ownerType,
                ownerId,
                attachedBy,
                projectRoot,
                extras,
              );
            } catch (err) {
              // Release any allocator reservation on the failure path (see file
              // branch above for the rationale).
              if (slug !== undefined) releaseReservedSlug(slug);
              if (err instanceof SlugCollisionError) {
                // T10386 — uniform E_SLUG_RESERVED shape across both writers.
                // Legacy `E_SLUG_TAKEN` is preserved under `details.aliases` for
                // one release of back-compat.
                return {
                  success: false,
                  error: {
                    code: 'E_SLUG_RESERVED',
                    message: SLUG_COLLISION_GUIDANCE.replaceAll('{slug}', err.slug ?? ''),
                    fix: `cleo docs update ${err.slug ? shellQuote(err.slug) : '<slug>'} --file <your-file>`,
                    details: {
                      suggestions: err.suggestions,
                      aliases: ['E_SLUG_TAKEN'],
                    },
                  },
                };
              }
              throw err;
            }

            // T10360 — consume the auto-allocated reservation (see file-path branch).
            if (adrNumber !== undefined && slug !== undefined) consumeReservedSlug(slug);
            const headVersionUid =
              slug !== undefined
                ? await recordAddedDocHead(projectRoot, slug, attachedBy, urlBytes)
                : undefined;

            const backend: AttachmentBackend = await currentAttachmentBackend();
            const projection =
              projectionCapture.status === 'ready'
                ? await projectDocumentAttachment(projectionCapture.context, {
                    attachmentId: meta.id,
                    sha256: meta.sha256,
                    ownerId,
                    ownerType,
                    label: url,
                  })
                : projectionCapture.outcome;

            // T11139 — audit trail
            try {
              writeAuditEntry(projectRoot, {
                op: 'docs.add',
                slug,
                type,
                attachmentId: meta.id,
                sha256: meta.sha256,
                ownerId,
                summary: `Added URL doc '${slug ?? url}'${type ? ` of type '${type}'` : ''} for owner ${ownerId}`,
              });
            } catch {
              /* best-effort */
            }

            return lafsSuccess<DocsAddResult>(
              {
                projection,
                attachmentId: meta.id,
                sha256: meta.sha256,
                refCount: meta.refCount,
                kind: 'url',
                url,
                ownerId,
                ownerType,
                // Cast: core returns 'llmtxt'|'legacy'; contracts uses 'legacy'|'llmstxt-v2' (T1529)
                attachmentBackend: backend as DocsAddResult['attachmentBackend'],
                ...(slug !== undefined ? { slug } : {}),
                ...(type !== undefined ? { type } : {}),
                ...(adrNumber !== undefined ? { adrNumber } : {}),
                ...(headVersionUid !== undefined ? { headVersionUid } : {}),
              },
              'add',
            );
          }

          // Should not reach here
          return lafsError('E_INVALID_INPUT', 'Unreachable: no file or url', 'add');
        } finally {
          if (projectionCapture.status === 'ready') projectionCapture.context.close();
        }
      },
    );
  },

  // ── docs.remove ────────────────────────────────────────────────────────────

  remove: async (params) => {
    const { attachmentRef: ref, from: fromOwner } = params;

    if (!ref) {
      return lafsError(
        'E_INVALID_INPUT',
        'attachmentRef is required (attachment ID or SHA-256 hex)',
        'remove',
      );
    }
    if (!fromOwner) {
      return lafsError('E_INVALID_INPUT', '--from <ownerId> is required', 'remove');
    }

    const store = createAttachmentStore();
    const ownerType = inferOwnerType(fromOwner);

    // Resolve attachment ID if SHA-256 was given
    let attachmentId = ref;
    if (/^[0-9a-f]{64}$/i.test(ref)) {
      // T16080: with no row left, `deref` still clears links an earlier removal of it left.
      attachmentId = (await store.getMetadata(ref))?.id ?? ref;
    }

    const { removeDocument } = await import('@cleocode/core/docs/document-copies');
    const {
      deref: derefResult,
      versionsRemoved,
      bytes,
    } = await removeDocument(getProjectRoot(), attachmentId, ownerType, fromOwner);

    if (derefResult.status === 'not-found' || derefResult.status === 'not-attached') {
      const holders = (await store.listRefs(attachmentId)).map(
        (r) => `${r.ownerType} ${r.ownerId}`,
      );
      return lafsError(
        'E_NOT_FOUND',
        (derefResult.status === 'not-found'
          ? `Attachment ref not found: ${attachmentId} on owner ${fromOwner}`
          : `Nothing removed: ${attachmentId} is not attached to ${ownerType} ${fromOwner}; ` +
            `it is attached to ${holders.join(', ') || 'no owner'}`) +
          (derefResult.linksCleared
            ? `; graph links an earlier removal of it had left to ${fromOwner} are now cleared`
            : ''),
        'remove',
        // The stored file holds the exact bytes, so the add finds this row again and only
        // gives it an owner; two devices that each removed a different last owner leave none.
        derefResult.status === 'not-attached' && holders.length === 0
          ? `cleo docs add ${shellQuote(fromOwner)} "$(cleo docs fetch ${shellQuote(attachmentId)} --field /data/path)" && ` +
              `cleo docs remove ${shellQuote(attachmentId)} --from ${shellQuote(fromOwner)}`
          : undefined,
      );
    }

    const removed = derefResult.status === 'removed';
    const refCountAfter = derefResult.status === 'derefd' ? derefResult.refCountAfter : 0;

    // Wave C — always 'llmtxt' for llmtxt-backed stores.
    const backend: AttachmentBackend = await currentAttachmentBackend();

    // T11139 — audit trail
    try {
      writeAuditEntry(getProjectRoot(), {
        op: 'docs.remove',
        attachmentId,
        ownerId: fromOwner,
        summary: `Removed attachment ${attachmentId} from owner ${fromOwner}`,
      });
    } catch {
      /* best-effort */
    }

    return lafsSuccess<DocsRemoveResult>(
      {
        removed,
        attachmentId,
        from: fromOwner,
        refCountAfter,
        blobPurged: false,
        ...(versionsRemoved.length > 0 ? { versionsRemoved: [...versionsRemoved] } : {}),
        ...(bytes ? { bytes } : {}),
        // Cast: core returns 'llmtxt'|'legacy'; contracts uses 'legacy'|'llmstxt-v2' (T1529)
        attachmentBackend: backend as DocsRemoveResult['attachmentBackend'],
      },
      'remove',
    );
  },

  // ── docs.update (T10161 — E12.C4 / Saga T9855) ─────────────────────────────

  update: async (params) => {
    const {
      DOCS_UPDATE_LIFECYCLE_STATUS_LIST,
      isLifecycleStatus,
      docsUpdateMimeFromPath,
      updateDocBySlug,
    } = await import('@cleocode/core/docs/docs-update');
    const { slug: rawSlug, file: filePath, content: inlineContent, status: rawStatus } = params;

    if (typeof rawSlug !== 'string' || rawSlug.length === 0) {
      return lafsError(
        'E_INVALID_INPUT',
        'slug is required',
        'update',
        'cleo docs update SLUG --file ./new.md',
      );
    }

    // At most one of file or content; with neither, --status alone is a
    // lifecycle-only change that keeps the stored bytes (T12654).
    const hasFile = typeof filePath === 'string' && filePath.length > 0;
    const hasContent = typeof inlineContent === 'string';
    const statusOnly = !hasFile && !hasContent;
    if (hasFile && hasContent) {
      return lafsError(
        'E_INVALID_INPUT',
        '--file and --content are mutually exclusive',
        'update',
        'Use `cleo docs update <slug> --file ./new.md` OR `cleo docs update <slug> --content "..."`.',
      );
    }
    // T13564: an empty or bare '-' body is a missed stdin read, never a doc; storing
    // it would silently replace the canonical content.
    if (hasContent && ['', '-'].includes((inlineContent as string).trim())) {
      return lafsError(
        'E_INVALID_INPUT', // @sync-invariant none:input-shape an empty or bare '-' body is refused before any write
        `--content is ${(inlineContent as string).trim() === '' ? 'empty' : "a bare '-'"}; refusing to replace the document body`,
        'update',
        'Pipe the body with `cat new.md | cleo docs update <slug> --content -`, or use `--file ./new.md`.',
      );
    }
    // T14660: a bare --superseded-by falls through to core, whose refusal
    // names the full supersession command as its fix.
    if (statusOnly && rawStatus === undefined && params.supersededBy === undefined) {
      return lafsError(
        'E_INVALID_INPUT',
        'Provide --file <path>, --content <text>, or --status <status> alone',
        'update',
        'Use `--file ./new.md`, `--content "..."`, or `cleo docs update <slug> --status accepted` to change only the lifecycle status.',
      );
    }

    // Validate --status against the canonical enum before touching the store.
    if (rawStatus !== undefined && !isLifecycleStatus(rawStatus)) {
      return lafsError(
        'E_INVALID_INPUT',
        `status must be one of: ${DOCS_UPDATE_LIFECYCLE_STATUS_LIST} — got '${String(rawStatus)}'`,
        'update',
        `cleo docs update ${shellQuote(rawSlug)} --status draft`,
      );
    }

    // Resolve a relative --file path against the dispatch cwd so the core
    // function receives an absolute path. Mirrors docs.add discipline.
    const projectRoot = getProjectRoot();
    const resolvedParams: typeof params = hasFile
      ? { ...params, file: resolve(filePath as string) }
      : params;

    const outcome = await updateDocBySlug(projectRoot, resolvedParams);

    if (!outcome.ok) {
      return lafsError(
        outcome.error.code,
        outcome.error.message,
        'update',
        outcome.error.fix,
        'details' in outcome.error ? outcome.error.details : undefined,
      );
    }

    // T947 Wave C — mirror the updated blob so blobList /
    // publishDocs see the new version (T11053 / AC1). Best-effort. A
    // lifecycle-only change has no new bytes to mirror.
    let backend: AttachmentBackend = 'llmtxt';
    if (statusOnly) {
      backend = await currentAttachmentBackend();
    } else {
      try {
        const blobMirror = createAttachmentBlobStore(getProjectRoot());
        // T16569: the text the update stored, which a merge can make differ from the
        // submitted one; the mirror must not hold text no version records.
        const { blobReadBySha } = await import('@cleocode/core/store/blob-ops');
        const updatedBytes = await blobReadBySha(outcome.result.sha256, projectRoot);
        // @sync-invariant none:local-only caught just below: without the stored bytes the local mirror is left as it was; nothing is rejected
        if (!updatedBytes) throw new Error('the updated document has no stored bytes');
        const contentType = hasFile
          ? docsUpdateMimeFromPath(resolve(filePath as string))
          : 'text/plain';
        const store = createAttachmentStore();
        const rows = await store.listAllInProject(projectRoot);
        const ownerIds = Array.from(
          new Set(
            rows
              // By slug: the text's own row can be another doc's, whose owners get no entry with
              // this name (T16544). The replaced row keeps its owners, also when it yielded the
              // slug to another device's.
              .filter(
                (row) =>
                  row.slug === outcome.result.slug ||
                  row.metadata.id === outcome.result.previousAttachmentId,
              )
              .map((row) => row.ownerId),
          ),
        );
        const mirrorOwnerIds = ownerIds.length > 0 ? ownerIds : [`slug:${outcome.result.slug}`];
        for (const mirrorOwnerId of mirrorOwnerIds) {
          const mirrorResult = await blobMirror.put(mirrorOwnerId, {
            name: outcome.result.slug,
            data: updatedBytes,
            contentType,
          });
          backend = mirrorResult.backend;
        }
      } catch {
        backend = await currentAttachmentBackend();
      }
    }

    // T11139 — audit trail
    try {
      writeAuditEntry(getProjectRoot(), {
        op: 'docs.update',
        slug: outcome.result.slug,
        type: outcome.result.type ?? undefined,
        attachmentId: outcome.result.attachmentId,
        sha256: outcome.result.sha256,
        previousSha256: outcome.result.previousSha256 ?? undefined,
        // T14660 — a supersession records the successor as `docs supersede` did.
        summary:
          outcome.result.supersededBy !== undefined
            ? `Superseded '${outcome.result.slug}' → '${outcome.result.supersededBy}'`
            : `Updated doc '${outcome.result.slug}'${outcome.result.lifecycleStatus ? ` (status: ${outcome.result.lifecycleStatus})` : ''}`,
      });
    } catch {
      /* best-effort */
    }

    return lafsSuccess<DocsUpdateResult>(
      {
        slug: outcome.result.slug,
        ...(outcome.result.type !== null ? { type: outcome.result.type as DocsType } : {}),
        attachmentId: outcome.result.attachmentId,
        previousAttachmentId: outcome.result.previousAttachmentId,
        sha256: outcome.result.sha256,
        previousSha256: outcome.result.previousSha256,
        changed: outcome.result.changed,
        lifecycleStatus: outcome.result.lifecycleStatus,
        updatedAt: outcome.result.updatedAt,
        version: outcome.result.version,
        /** Version SSoT (T11181) — canonical version identifiers. */
        ownerVersion: outcome.result.ownerVersion,
        /** Sequential doc version counter (T11181). */
        docVersion: outcome.result.docVersion,
        squashed: outcome.result.squashed,
        summary: outcome.result.summary,
        // T13604 — recorded CRDT section conflicts reach the envelope (AC1):
        // the projection names the sections + both version refs.
        ...(outcome.result.sectionConflicts !== undefined
          ? { sectionConflicts: outcome.result.sectionConflicts }
          : {}),
        // T13356 — advisory lease notices reach the envelope too: sections
        // leased by other sessions; the edit proceeded anyway.
        ...(outcome.result.leaseNotices !== undefined
          ? { leaseNotices: outcome.result.leaseNotices }
          : {}),
        // T13674 — a stale declared base was merged, not blindly applied:
        // the head carries a concurrent writer's edit too; the caller must
        // re-fetch before its next edit.
        ...(outcome.result.staleBaseMerged !== undefined
          ? { staleBaseMerged: outcome.result.staleBaseMerged }
          : {}),
        ...(outcome.result.headVersionUid !== undefined
          ? { headVersionUid: outcome.result.headVersionUid }
          : {}),
        // T11053 — surface which backend stored the updated blob so
        // observability consumers can confirm the V2 mirror succeeded.
        attachmentBackend: backend as DocsUpdateResult['attachmentBackend'],
        ...(outcome.result.dryRun === true ? { dryRun: true as const } : {}),
        ...(outcome.result.wouldWrite !== undefined
          ? { wouldWrite: outcome.result.wouldWrite }
          : {}),
        ...(outcome.result.wouldChange !== undefined
          ? { wouldChange: outcome.result.wouldChange }
          : {}),
      },
      'update',
    );
  },

  // ── docs.link-decision / docs.unlink-decision (T13598) ─────────────────────
  // decision_adr_links writers through the canonical accessors; a revoked
  // pair is never re-linked (the accessor's one-way tombstone latch).

  'link-decision': async (params) => {
    const { adrSlug, decisionId } = params;
    if (typeof adrSlug !== 'string' || adrSlug.length === 0 || typeof decisionId !== 'string') {
      return lafsError(
        'E_INVALID_INPUT', // @sync-invariant none:input-shape a missing ADR slug or decision id is refused before any write
        '<adrSlug> and <decisionId> are required',
        'link-decision',
        'cleo docs link-decision <adrSlug> <decisionId>',
      );
    }
    return decisionLinkResponse('link-decision', async () => {
      // The table is append-only: a link to a typo would be permanent, so both
      // ends must exist before the write (T13598 review).
      if ((await createDocsReadModel().resolveLatest(adrSlug)) === null)
        // @sync-invariant none:input-shape a link to an unknown doc slug is refused before any write
        throw new CleoError(ExitCode.NOT_FOUND, `no doc has the slug '${adrSlug}'`, {
          fix: 'cleo docs list --type adr',
        });
      const { recallDecision } = await import('@cleocode/core/memory/decisions');
      if ((await recallDecision(getProjectRoot(), decisionId)) === null)
        // @sync-invariant none:input-shape a link to a decision missing from the ledger is refused before any write
        throw new CleoError(ExitCode.NOT_FOUND, `no stored decision has the id '${decisionId}'`, {
          fix: 'cleo memory decision-find "<words>"',
        });
      const { inserted } = await linkDecisionToAdr(getProjectRoot(), {
        decisionId,
        adrSlug,
        ...(process.env['CLEO_AGENT_ID'] ? { linkedBy: process.env['CLEO_AGENT_ID'] } : {}),
      });
      // A revoked pair throws, so a returned link is live.
      return { adrSlug, decisionId, status: 'linked', changed: inserted };
    });
  },

  'unlink-decision': async (params) => {
    const { adrSlug, decisionId } = params;
    if (typeof adrSlug !== 'string' || adrSlug.length === 0 || typeof decisionId !== 'string') {
      return lafsError(
        'E_INVALID_INPUT', // @sync-invariant none:input-shape a missing ADR slug or decision id is refused before any write
        '<adrSlug> and <decisionId> are required',
        'unlink-decision',
        'cleo docs unlink-decision <adrSlug> <decisionId>',
      );
    }
    return decisionLinkResponse('unlink-decision', async () => {
      const { revoked } = await revokeDecisionAdrLink(getProjectRoot(), {
        decisionId,
        adrSlug,
        ...(process.env['CLEO_AGENT_ID'] ? { revokedBy: process.env['CLEO_AGENT_ID'] } : {}),
      });
      return { adrSlug, decisionId, status: 'revoked', changed: revoked };
    });
  },

  // ── docs.supersede ─────────────────────────────────────────────────────────

  supersede: async (params) => {
    const { oldSlug, newSlug, reason } = params;

    if (typeof oldSlug !== 'string' || oldSlug.length === 0) {
      return lafsError('E_INVALID_INPUT', '<oldSlug> is required', 'supersede');
    }
    if (typeof newSlug !== 'string' || newSlug.length === 0) {
      return lafsError('E_INVALID_INPUT', '<newSlug> is required', 'supersede');
    }

    const { supersedeDoc, SUPERSEDE_NOT_FOUND_CODE, SUPERSEDE_SAME_SLUG_CODE } = await import(
      '@cleocode/core/docs/supersede'
    );
    try {
      const result = await supersedeDoc(getProjectRoot(), {
        oldSlug,
        newSlug,
        ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}),
      });

      const payload: DocsSupersedeResult = {
        oldSlug: result.oldSlug,
        newSlug: result.newSlug,
        oldAttachmentId: result.oldAttachmentId,
        newAttachmentId: result.newAttachmentId,
        supersededAt: result.supersededAt,
        edgeId: result.edgeId,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      };
      // T11139 — audit trail
      try {
        writeAuditEntry(getProjectRoot(), {
          op: 'docs.supersede',
          // T14664: filed under the superseded slug, as `docs update
          // --superseded-by` files it (see WriteAuditEntryParams.slug).
          slug: result.oldSlug,
          attachmentId: result.oldAttachmentId,
          summary: `Superseded '${result.oldSlug}' → '${result.newSlug}'${result.reason ? ` (reason: ${result.reason})` : ''}`,
        });
      } catch {
        /* best-effort */
      }
      return lafsSuccess<DocsSupersedeResult>(payload, 'supersede');
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err && typeof err.code === 'number'
          ? // Map ExitCode (number) → stable LAFS string code expected by callers.
            err.code === 4
            ? SUPERSEDE_NOT_FOUND_CODE
            : err.code === 6
              ? SUPERSEDE_SAME_SLUG_CODE
              : 'E_INTERNAL'
          : 'E_INTERNAL';
      const message = err instanceof Error ? err.message : 'supersede failed';
      return lafsError(code, message, 'supersede');
    }
  },
});

// ─── Envelope-to-response converter ──────────────────────────────────────────

/**
 * Convert a docs LAFS envelope to a {@link DispatchResponse}.
 *
 * Lifts `attachmentBackend` from `data` into `meta` for backward compatibility
 * with T947 Wave B observability consumers that read `response.meta.attachmentBackend`.
 *
 * @param envelope  - LAFS envelope returned by the typed op function.
 * @param gateway   - CQRS gateway ('query' | 'mutate').
 * @param operation - Operation name forwarded to {@link dispatchMeta}.
 * @param startTime - `Date.now()` captured at handler entry.
 *
 * @internal
 */
function docsEnvelopeToResponse(
  envelope: {
    success: boolean;
    data?: unknown;
    error?: {
      code: string | number;
      message: string;
      details?: Record<string, unknown>;
      fix?: string;
    };
  },
  gateway: string,
  operation: string,
  startTime: number,
): DispatchResponse {
  if (!envelope.success) {
    return {
      meta: dispatchMeta(gateway, 'docs', operation, startTime),
      success: false,
      error: {
        code: String(envelope.error?.code ?? 'E_INTERNAL'),
        message: envelope.error?.message ?? 'Unknown error',
        ...(envelope.error?.fix !== undefined ? { fix: envelope.error.fix } : {}),
        // T9636 — preserve structured details (e.g. slug suggestions) so the
        // CLI can render alternative slugs without a separate API call.
        ...(envelope.error?.details !== undefined ? { details: envelope.error.details } : {}),
      },
    };
  }

  // Extract attachmentBackend from data (if present) and lift into meta.
  let attachmentBackend: AttachmentBackend | undefined;
  let dryRun: true | undefined;
  // T9792 — also lift `hint` (added by `docs.list` when defaults kick in)
  // so JSON consumers can read it from `meta.hint` without poking into the
  // result body.
  let hint: string | undefined;
  let responseData = envelope.data;

  if (responseData !== null && responseData !== undefined && typeof responseData === 'object') {
    const dataObj = responseData as Record<string, unknown>;
    let cleanedData: Record<string, unknown> = dataObj;
    let cleaned = false;
    if ('attachmentBackend' in cleanedData && cleanedData['attachmentBackend'] !== undefined) {
      attachmentBackend = cleanedData['attachmentBackend'] as AttachmentBackend;
      const { attachmentBackend: _lifted, ...rest } = cleanedData;
      cleanedData = rest;
      cleaned = true;
    }
    if ('hint' in cleanedData && typeof cleanedData['hint'] === 'string') {
      hint = cleanedData['hint'] as string;
      // Keep `hint` on the data payload too so direct result consumers see
      // it; meta.hint is a parallel surface for `--field meta.hint` queries.
    }
    if (cleanedData['dryRun'] === true) {
      dryRun = true;
    }
    if (cleaned) {
      responseData = cleanedData;
    }
  }

  return {
    meta: {
      ...dispatchMeta(gateway, 'docs', operation, startTime),
      ...(attachmentBackend !== undefined ? { attachmentBackend } : {}),
      ...(dryRun === true ? { dryRun: true } : {}),
      ...(hint !== undefined ? { hint } : {}),
    },
    success: true,
    data: responseData,
  };
}

// ─── DocsHandler ──────────────────────────────────────────────────────────────

const QUERY_OPS = new Set<string>([
  'list',
  'fetch',
  'generate',
  'llm-output',
  'export',
  'search',
  'find',
  'merge',
  'rank',
  'versions',
  'status',
  'audit',
  'doctor',
  'triage',
  'stats',
  'rot',
]);
const syncDocsFts = lazyOperation(
  async () => (await import('@cleocode/core/docs/docs-fts')).syncDocsFts,
);

/**
 * Keep the docs full-text index in step after a docs mutation (T14197).
 * Best-effort: the next search re-syncs whatever this misses.
 */
async function syncDocsIndex(projectRoot: string): Promise<void> {
  await syncDocsFts(projectRoot).catch(() => undefined);
}

const MUTATE_OPS = new Set<string>([
  'add',
  'remove',
  'update',
  'supersede',
  'link-decision',
  'unlink-decision',
  'publish',
  'publish-pr',
  'sync',
  'import',
  'doctor',
  'migrate',
  'modernize',
]);

async function dispatchDocsLegacyQuery(
  operation: string,
  params: Record<string, unknown>,
  source?: GatewaySource,
): Promise<unknown> {
  const projectRoot = getProjectRoot();
  switch (operation) {
    case 'export':
      return exportDocument({
        taskId: String(params['taskId']),
        includeAttachments: params['includeAttachments'] !== false,
        includeMemoryRefs: params['includeMemoryRefs'] === true,
        projectRoot,
      });
    case 'search': {
      const limit = typeof params['limit'] === 'number' ? params['limit'] : 10;
      const project = params['project'];
      const ownerId = params['ownerId'];
      if (
        project !== undefined &&
        (source !== 'cli' || typeof project !== 'string' || !project.trim())
      ) {
        // @sync-invariant none:input-shape a remote caller cannot select a local checkout
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          'A registered project can be selected only in a local CLI query.',
          { fix: 'Use cleo docs query "<text>" --project <name> locally.' },
        );
      }
      if (ownerId !== undefined && (typeof ownerId !== 'string' || !ownerId.trim())) {
        // @sync-invariant none:input-shape never widen an invalid owner scope to all owners
        throw new CleoError(ExitCode.VALIDATION_ERROR, 'Expected a nonempty document owner ID.', {
          fix: 'Pass the owning task or session ID.',
        });
      }
      return searchAllProjectDocs(String(params['query']), {
        project: project?.trim(),
        ownerId: ownerId?.trim(),
        limit,
        type: typeof params['type'] === 'string' ? params['type'] : undefined,
        projectRoot,
      });
    }
    case 'find':
      return findSimilarDocs(String(params['similarSlug']), {
        ...(typeof params['limit'] === 'number' ? { limit: params['limit'] } : {}),
        ...(typeof params['threshold'] === 'number' ? { threshold: params['threshold'] } : {}),
        allKinds: params['allKinds'] === true,
        projectRoot,
      });
    case 'merge':
      return mergeDocs(String(params['attA']), String(params['attB']), {
        strategy:
          params['strategy'] === 'cherry-pick' || params['strategy'] === 'multi-diff'
            ? params['strategy']
            : 'three-way',
        base: typeof params['base'] === 'string' ? params['base'] : undefined,
      });
    case 'rank':
      return rankDocs({
        ownerId: String(params['ownerId']),
        query: typeof params['query'] === 'string' ? params['query'] : undefined,
        projectRoot,
      });
    case 'versions':
      return listDocVersions({
        ownerId: String(params['ownerId']),
        name: typeof params['name'] === 'string' ? params['name'] : undefined,
        projectRoot,
      });
    case 'audit':
      if (params['verify'] === true) return verifyAuditTrail(projectRoot);
      if (typeof params['slug'] !== 'string' || !params['slug']) {
        throw new Error('Document audit requires slug or verify');
      }
      return readAuditLog(projectRoot, params['slug']);
    case 'status': {
      // T14188: the store is project-scoped; the mirrors are the invoking checkout's.
      const model = createDocsReadModel();
      return model.status(projectRoot, resolveInvokingCheckout());
    }
    case 'triage':
      return triageDocs({
        ...(typeof params['status'] === 'string' ? { status: params['status'] } : {}),
        ...(typeof params['limit'] === 'number' ? { limit: params['limit'] } : {}),
        record: params['record'] === true,
        projectRoot,
      });
    case 'stats':
      return computeDocsStats({ projectRoot });
    case 'rot':
      // T14183: rot reads the git work tree, so the invoking checkout's.
      return scanDocsRot({
        projectRoot: resolveInvokingCheckout(),
        ...(typeof params['changed'] === 'string' ? { changed: params['changed'] } : {}),
      });
    default:
      throw new Error(`Unsupported docs query operation: ${operation}`);
  }
}

async function dispatchDocsLegacyMutate(
  operation: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const projectRoot = getProjectRoot();
  switch (operation) {
    case 'publish': {
      if (params['target'] === 'pr') return dispatchDocsLegacyMutate('publish-pr', params);
      if (params['target'] !== undefined && params['target'] !== 'file') {
        throw new Error('Publication target must be file or pr');
      }
      if (!params['ownerId'] || !params['toPath']) {
        throw new Error('File publication requires ownerId and toPath');
      }
      const result = await publishDocs({
        ownerId: String(params['ownerId']),
        toPath: String(params['toPath']),
        attachmentId:
          typeof params['attachmentId'] === 'string' ? params['attachmentId'] : undefined,
        projectRoot,
        // T14135: run from a canonical CLEO worktree, a relative --to lands in it.
        cwd: process.cwd(),
        // T13919: a dry run runs the real checks and writes nothing.
        ...(params['dryRun'] === true ? { dryRun: true } : {}),
      });
      if (result.dryRun === true) return result;
      try {
        await recordPublication({
          ownerId: result.ownerId,
          blobName: result.blobName,
          publishedPath: result.relativePath,
          lastBlobSha: result.blobSha256,
          projectRoot,
        });
      } catch {
        /* Ledger write is best-effort. */
      }
      // T11139 — audit trail
      try {
        writeAuditEntry(projectRoot, {
          op: 'docs.publish',
          slug: result.blobName,
          attachmentId: result.blobSha256,
          summary: `Published doc '${result.blobName}' to ${result.relativePath}`,
        });
      } catch {
        /* best-effort */
      }
      return result;
    }
    case 'publish-pr': {
      if (!params['slugOrId']) throw new Error('PR publication requires slugOrId');
      const prResult = await publishDocsAsPr({
        slugOrId: String(params['slugOrId']),
        ...(typeof params['slug'] === 'string' ? { slug: params['slug'] } : {}),
        ...(typeof params['type'] === 'string' ? { type: params['type'] } : {}),
        ...(typeof params['title'] === 'string' ? { title: params['title'] } : {}),
        ...(typeof params['body'] === 'string' ? { body: params['body'] } : {}),
        ...(typeof params['base'] === 'string' ? { base: params['base'] } : {}),
        ...(typeof params['taskId'] === 'string' ? { taskId: params['taskId'] } : {}),
      });
      // T11139 — audit trail
      if (prResult.success) {
        try {
          writeAuditEntry(projectRoot, {
            op: 'docs.publish-pr',
            slug: prResult.data.slug,
            type: prResult.data.type,
            attachmentId: prResult.data.blobSha,
            summary: `Published PR for doc '${prResult.data.slug}' (${prResult.data.action}) — ${prResult.data.prUrl}`,
          });
        } catch {
          /* best-effort */
        }
      }
      return prResult;
    }
    case 'sync': {
      const syncResult = await syncFromGit({
        ownerId: String(params['ownerId']),
        fromPath: String(params['fromPath']),
        blobName: typeof params['blobName'] === 'string' ? params['blobName'] : undefined,
        contentType: typeof params['contentType'] === 'string' ? params['contentType'] : undefined,
        projectRoot,
      });
      // T11139 — audit trail
      try {
        writeAuditEntry(projectRoot, {
          op: 'docs.sync',
          slug: (typeof params['blobName'] === 'string' && params['blobName']) || undefined,
          ownerId: String(params['ownerId']),
          summary: `Synced doc from '${String(params['fromPath'])}' for owner ${String(params['ownerId'])}`,
        });
      } catch {
        /* best-effort */
      }
      return syncResult;
    }
    case 'import': {
      const { createAttachmentStoreDocsAccessor } = await import(
        '@cleocode/core/docs/import/attachment-store-accessor'
      );
      const { makeClassifierForScanRoot } = await import('@cleocode/core/docs/import/scanner');
      const scanRoot = String(params['scanRoot']);
      const accessor = createAttachmentStoreDocsAccessor(projectRoot);
      try {
        const result = await runDocsImport({
          root: scanRoot,
          accessor,
          dryRun: params['dryRun'] === true,
          force: params['force'] === true,
          manifestPath:
            typeof params['manifestPath'] === 'string' ? params['manifestPath'] : undefined,
          auditDir: projectRoot,
          classify: makeClassifierForScanRoot(scanRoot, projectRoot),
        });
        // T11139 — audit trail
        try {
          writeAuditEntry(projectRoot, {
            op: 'docs.import',
            summary: `Imported ${result.counters.importCount} created, ${result.counters.noopCount} skipped, ${result.counters.errorCount} errors from '${scanRoot}'`,
          });
        } catch {
          /* best-effort */
        }
        return {
          dryRun: result.dryRun,
          counters: result.counters,
          entries: result.entries,
          manifestPath: result.manifestPath ?? null,
        };
      } finally {
        await accessor.close().catch(() => {
          /* never fail on close */
        });
      }
    }
    default:
      throw new Error(`Unsupported docs mutate operation: ${operation}`);
  }
}

/**
 * Domain handler for `cleo docs` attachment operations.
 *
 * Delegates all per-op logic to the typed inner handler `_docsTypedHandler`
 * (a `TypedDomainHandler<DocsTypedOps>`). This satisfies the registry's
 * `DomainHandler` interface while keeping every param access fully type-safe
 * per ADR-058.
 *
 * @see ADR-058 — Dispatch type inference
 * @task T1529 — typed-dispatch migration (P0)
 */
export class DocsHandler implements DomainHandler {
  // -----------------------------------------------------------------------
  // Query
  // -----------------------------------------------------------------------

  /**
   * Execute a read-only docs query operation.
   *
   * @param operation - The docs query op name (e.g. 'list', 'fetch', 'generate').
   * @param params - Raw params from the dispatcher (narrowed internally).
   */
  async query(
    operation: string,
    params?: Record<string, unknown>,
    source?: GatewaySource,
  ): Promise<DispatchResponse> {
    const startTime = Date.now();

    if (!QUERY_OPS.has(operation)) {
      return unsupportedOp('query', 'docs', operation, startTime);
    }

    try {
      const projectRoot = getProjectRoot();
      return await worktreeScope.run(
        {
          ...worktreeScope.getStore(),
          worktreeRoot: projectRoot,
          projectHash: generateProjectHash(projectRoot),
        },
        async () => {
          if (operation in _docsTypedHandler.operations) {
            const envelope = await typedDispatch(
              _docsTypedHandler,
              operation as keyof DocsTypedOps & string,
              params ?? {},
            );
            return docsEnvelopeToResponse(envelope, 'query', operation, startTime);
          }

          return {
            meta: dispatchMeta('query', 'docs', operation, startTime),
            success: true,
            data: await dispatchDocsLegacyQuery(operation, params ?? {}, source),
          };
        },
      );
    } catch (error) {
      return handleErrorResult('query', 'docs', operation, error, startTime);
    }
  }

  // -----------------------------------------------------------------------
  // Mutate
  // -----------------------------------------------------------------------

  /**
   * Execute a state-modifying docs mutation operation.
   *
   * @param operation - The docs mutate op name (e.g. 'add', 'remove').
   * @param params - Raw params from the dispatcher (narrowed internally).
   */
  async mutate(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();

    if (!MUTATE_OPS.has(operation)) {
      return unsupportedOp('mutate', 'docs', operation, startTime);
    }

    try {
      const projectRoot = getProjectRoot();
      return await worktreeScope.run(
        {
          ...worktreeScope.getStore(),
          worktreeRoot: projectRoot,
          projectHash: generateProjectHash(projectRoot),
        },
        async () => {
          if (operation in _docsTypedHandler.operations) {
            const envelope = await typedDispatch(
              _docsTypedHandler,
              operation as keyof DocsTypedOps & string,
              params ?? {},
            );
            const response = docsEnvelopeToResponse(envelope, 'mutate', operation, startTime);
            if (response.success) await syncDocsIndex(projectRoot);
            return response;
          }

          const data = await dispatchDocsLegacyMutate(operation, params ?? {});
          await syncDocsIndex(projectRoot);
          return {
            meta: dispatchMeta('mutate', 'docs', operation, startTime),
            success: true,
            data,
          };
        },
      );
    } catch (error) {
      return handleErrorResult('mutate', 'docs', operation, error, startTime);
    }
  }

  // -----------------------------------------------------------------------
  // Supported operations
  // -----------------------------------------------------------------------

  /** Declared operations for introspection and validation. */
  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return {
      query: [
        'list',
        'fetch',
        'generate',
        'llm-output',
        'export',
        'search',
        'find',
        'merge',
        'rank',
        'versions',
        'status',
        'audit',
        'doctor',
        'triage',
        'stats',
        'rot',
      ],
      mutate: [
        'add',
        'remove',
        'update',
        'supersede',
        'link-decision',
        'unlink-decision',
        'publish',
        'publish-pr',
        'sync',
        'import',
        'doctor',
        'migrate',
        'modernize',
      ],
    };
  }
}
