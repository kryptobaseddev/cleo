/**
 * Docs Domain Operations Contract (7 operations)
 *
 * Query operations: 3
 * Mutate operations: 4
 *
 * Docs domain handles attachment management and document generation via `cleo docs`:
 *   - add        — attach a local file or URL to a CLEO owner entity (task, session, observation)
 *   - list       — list attachments for an owner entity
 *   - generate   — generate llms.txt summary for a task/epic, optionally attach as blob
 *   - fetch      — retrieve attachment bytes and metadata by ID or SHA-256
 *   - remove     — take a document from an owner; no stored bytes are deleted
 *   - update     — UPDATE-in-place via slug (T10161)
 *   - supersede  — atomically flip an older doc to `superseded` and link it to its successor (T10162)
 *
 * Owner type is auto-detected from the owner ID prefix:
 *   T###        → 'task'
 *   ses_*       → 'session'
 *   O-*         → 'observation'
 *   D-* (dec_*) → 'decision'
 *   L-* (lrn_*) → 'learning'
 *   P-* (pat_*) → 'pattern'
 *   (default)   → 'task'
 *
 * SYNC: Canonical implementations at packages/core/src/store/attachment*.
 * Wire-format types live here; they are the API contract for CLI + HTTP dispatch.
 *
 * @task T980 — Orchestration Coherence v4 (contract surface completion)
 * @see packages/cleo/src/dispatch/domains/docs.ts
 * @see packages/contracts/src/operations/index.ts
 */

import { z } from 'zod';
import type { AttachmentKind } from '../attachment.js';
import type { TaskPopulation } from '../data-accessor.js';
import type { DocsModernizePlan, DocsModernizeReceipt } from '../docs/modernize.js';
import { BUILTIN_DOC_KIND_VALUES, type BuiltinDocKind } from '../docs-taxonomy.js';
import type {
  BackgroundJobStatus,
  OperationExecutionContext,
  OperationExecutionIdentity,
} from '../jobs.js';
import type { DocAttachmentObservationPayload } from '../memory/observe.js';
import type { DocsLifecycleStatus } from './docs-lifecycle.js';

// ============================================================================
// Shared Attachment Types (API wire format)
// ============================================================================

/**
 * Supported attachment owner type.
 *
 * Inferred from owner ID prefix; controls which table attachment refs are stored in.
 */
export type AttachmentOwnerType =
  | 'task'
  | 'session'
  | 'observation'
  | 'decision'
  | 'learning'
  | 'pattern';

// Re-export the canonical AttachmentKind so consumers of this module do not
// need a separate import from `../attachment.js`.
export type { AttachmentKind } from '../attachment.js';

/**
 * Allowed values for the `--type` taxonomy on `cleo docs add`.
 *
 * As of T9788 this is derived from the canonical {@link BUILTIN_DOC_KIND_VALUES}
 * in `docs-taxonomy.ts` — adding a kind there automatically widens this set
 * without a duplicate edit here.
 *
 * Project-level extensions registered through `.cleo/docs-config.json` are
 * NOT included in this constant (they are runtime-only, since the
 * compile-time union must stay closed). Use {@link DocKindRegistry.list}
 * to enumerate built-ins plus extensions at runtime.
 *
 * @task T9637 (T-DOCS-SLUG-2)
 * @task T9788 (E-DOCS-TAXONOMY-V2 — registry consolidation)
 */
export const DOCS_TYPE_VALUES: ReadonlyArray<BuiltinDocKind> =
  BUILTIN_DOC_KIND_VALUES as ReadonlyArray<BuiltinDocKind>;

/**
 * Closed-set type alias for {@link DOCS_TYPE_VALUES}.
 *
 * As of T9788 this aliases {@link BuiltinDocKind} from the canonical
 * registry — the union widens automatically when a new built-in kind
 * is added to {@link BUILTIN_DOC_KINDS}.
 *
 * @task T9637
 * @task T9788
 */
export type DocsType = BuiltinDocKind;

/**
 * Flattened wire-format attachment row returned by docs query operations.
 *
 * This is the **API response shape** — a denormalised projection of the domain
 * {@link import('../attachment.js').AttachmentMetadata} registry row suitable for
 * CLI/HTTP serialisation.  Key differences from the domain type:
 *
 * - `kind` is lifted from the nested `attachment` object to the top level.
 * - `mime` and `size` are lifted and made optional (not all kinds carry them).
 * - The full `attachment` discriminated-union value is NOT included (too verbose
 *   for list/fetch wire responses).
 *
 * @see {@link import('../attachment.js').AttachmentMetadata} — the full domain
 *   registry row stored in the `attachments` table of the project `cleo.db`.
 */
export interface DocsAttachmentRow {
  /** Attachment identifier (UUID-like string). */
  id: string;
  /**
   * Full SHA-256 hex digest of the content (64 chars). The machine envelope
   * always carries the complete hash so consumers can do exact content-equality
   * checks; human/table rendering may abbreviate it for display. (T11294 —
   * truncating it here previously forced the Manual-Write-Sweep into O(docs)
   * `docs fetch` spawns to recover the real digest.)
   */
  sha256: string;
  /** Attachment kind / storage mode. */
  kind: AttachmentKind;
  /** MIME type (when applicable; omitted for url kind). */
  mime?: string;
  /** Content size in bytes (only for local-file and blob kinds). */
  size?: number;
  /** Optional human-readable description. */
  description?: string;
  /** Optional labels array for categorization. */
  labels?: string[];
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /** Current reference count across all owners. */
  refCount: number;
  /**
   * Optional human-friendly slug for the attachment, unique per project.
   *
   * @task T9636 (T-DOCS-SLUG-1)
   */
  slug?: string;
  /**
   * Optional taxonomy classification.
   *
   * @task T9637 (T-DOCS-SLUG-2)
   */
  type?: DocsType;
  /**
   * Optional DISPLAY number for the doc (e.g. ADR "051"), decoupled from the
   * slug string (T11875 · ADR reconcile T11676).
   *
   * Resolved by the read model via `resolveDisplayNumber`: the stored
   * `attachments.display_alias` wins when set, otherwise the number derived
   * from the slug, otherwise omitted for non-numbered / slug-less docs. Set via
   * `cleo docs set-alias <slug> <number>`. Surfaced so renderers and the
   * Obsidian plugin display a STABLE number even when several docs share a
   * slug-derived number.
   *
   * @task T11875 (Epic T11781 / Saga T11778)
   */
  displayNumber?: number;
  /**
   * When the attachment is project-scoped (no specific entity owner), this
   * row's owner ID / type still reflect how the attachment was registered.
   * The `--project` list view simply unions all owner-types.
   *
   * @task T9638 (T-DOCS-SLUG-3)
   */
  ownerId?: string;
  /** Owner type (populated by `docs list`). */
  ownerType?: AttachmentOwnerType;
  /**
   * Display title: the first heading, else the summary, else the slug or file
   * name (populated by `docs list` and fetch/view envelopes, T13352, T16616).
   */
  title?: string;
  /** Lifecycle state, e.g. `draft` or `superseded` (populated by `docs list`, T16616). */
  status?: string;
  /** Set on an earlier version and on a retired doc: a current doc stands before it (T16616). */
  older?: true;
  /** The slug of the current doc, when this row is an earlier version of it (T16616). */
  revisionOf?: string;
  /** Set when `revisionOf` is a guess from owner, title and date, not read from the history (T16616). */
  revisionGuessed?: true;
  /** Backing blob name, e.g. `spec.md` (only populated by fetch/view envelopes, T13352). */
  blobName?: string;
  /**
   * Conduit head version uid at fetch/view time (T13674) — the version the
   * fetched body was projected from. Pass it back as `baseVersionUid` on
   * `docs.update` so a stale base is detected and merged (or conflicted)
   * instead of silently overwriting a concurrent writer's edit. Only
   * populated for docs adopted into the conduit family; omitted otherwise.
   *
   * @task T13674
   */
  headVersionUid?: string;
}

/**
 * Supported attachment backend.
 *
 * - `legacy` — original file-based byte store (`.cleo/attachments`); retired
 *   as a read/write surface in T13362, bytes migrate to the blob store
 *   (label retained for wire compatibility with older envelopes)
 * - `llmstxt-v2` — llmtxt-backed manifest store (canonical byte store)
 */
export type AttachmentBackend = 'legacy' | 'llmstxt-v2';

/**
 * Detailed attachment record with full metadata and optional byte content.
 *
 * Returned by `docs.fetch` operation.
 */
export interface AttachmentRecord {
  /** Attachment metadata. */
  metadata: DocsAttachmentRow;
  /** File system path where bytes are stored (if applicable). */
  path?: string;
  /** Size in bytes. */
  sizeBytes: number;
  /** Base64-encoded content (only for attachments <= 1 MB). */
  bytesBase64?: string;
  /** True when bytesBase64 is populated. */
  inlined: boolean;
}

// ============================================================================
// Query Operations
// ============================================================================

// --------------------------------------------------------------------------
// docs.list — list attachments for an owner
// --------------------------------------------------------------------------

/**
 * Sort key for `docs.list` results.
 *
 * - `newest` — descending by `createdAt` (default — most recent first).
 * - `sha`    — ascending by `sha256` (stable lexicographic).
 * - `slug`   — ascending by `slug`; entries without a slug sort last.
 *
 * @task T9792
 */
export type DocsListOrderBy = 'newest' | 'sha' | 'slug';

/**
 * Default maximum number of rows returned by `docs.list` when the caller
 * does not pass an explicit `limit`. Mirrored on the CLI flag default so the
 * dispatch and CLI surfaces agree on the browsing window.
 *
 * @task T9792
 */
export const DOCS_LIST_DEFAULT_LIMIT = 50;

/**
 * Parameters for `docs.list`.
 *
 * Scope is auto-promoted to whole-project when no owner-scope flag is set
 * (T9792). Pre-T9792 callers MUST still pass `project: true` explicitly to
 * stay forward-compatible — the auto-promote happens at the CLI layer.
 * `type` is an optional filter applicable to every mode and matches the
 * {@link DocsType} taxonomy exactly.
 *
 * @task T9637 (T-DOCS-SLUG-2 — `type` filter)
 * @task T9638 (T-DOCS-SLUG-3 — `project` scope)
 * @task T9792 (E-DOCS-LIST-UX-FIX — auto-promote project scope + limit + orderBy)
 */
export interface DocsListParams {
  /** Task identifier to list attachments for. */
  task?: string;
  /** Session identifier to list attachments for. */
  session?: string;
  /** Observation identifier to list attachments for. */
  observation?: string;
  /**
   * When true, list ALL attachments in the project (across every owner).
   *
   * @task T9638
   */
  project?: boolean;
  /**
   * Filter results to attachments whose `type` column equals this value.
   *
   * @task T9637
   */
  type?: DocsType;
  /**
   * Maximum number of rows to return. Defaults to
   * {@link DOCS_LIST_DEFAULT_LIMIT} when omitted. Values `<= 0` are treated
   * as "no limit" so agents can opt-in to the full result set explicitly.
   *
   * @task T9792
   */
  limit?: number;
  /**
   * Sort key for the returned rows. Defaults to `newest` when omitted.
   *
   * @task T9792
   */
  orderBy?: DocsListOrderBy;
}

/**
 * Result of `docs.list`.
 *
 * When the caller passed `project: true`, `ownerId` is the empty string and
 * `ownerType` is `"task"` (a stable placeholder so consumers don't have to
 * widen their types); per-row owner information is carried on the
 * {@link DocsAttachmentRow.ownerId} / `ownerType` fields instead.
 */
export interface DocsListResult {
  /** Owner entity ID (empty when `project: true`). */
  ownerId: string;
  /** Inferred owner type (placeholder when `project: true`). */
  ownerType: AttachmentOwnerType;
  /** True when the result represents the whole-project scope (T9638). */
  project?: boolean;
  /** Type taxonomy filter, echoed back from the request when provided. */
  type?: DocsType;
  /** Count of attachments for this owner (after limit + filters). */
  count: number;
  /**
   * Total number of attachments matching the scope + filters BEFORE the
   * `limit` window was applied. Only emitted when `limit` truncated the
   * result set so consumers can distinguish "fewer than limit" from
   * "limit truncated".
   *
   * @task T9792
   */
  totalCount?: number;
  /**
   * How many attachments matched, how many this response returns, whether it
   * left any out, and the window applied (`null`: every match, `--limit 0`).
   * The same shape `cleo list` reports (T14115).
   */
  population: Pick<TaskPopulation, 'matched' | 'returned' | 'truncated' | 'limit'>;
  /**
   * Effective limit applied to this response. Mirrored from the request
   * (or {@link DOCS_LIST_DEFAULT_LIMIT} when the request did not set one)
   * so consumers can paginate without re-deriving the default.
   *
   * @task T9792
   */
  limit?: number;
  /**
   * Effective sort key applied to this response. Mirrored from the request
   * (or `"newest"` when the request did not set one).
   *
   * @task T9792
   */
  orderBy?: DocsListOrderBy;
  /**
   * Optional human-readable hint surfaced when a default behaviour kicked
   * in (e.g. project scope auto-promoted because no scope was passed). The
   * CLI surfaces this through `meta.hint` so JSON consumers can detect that
   * a narrower invocation may have been intended.
   *
   * @task T9792
   */
  hint?: string;
  /** Attachment metadata array. */
  attachments: DocsAttachmentRow[];
  /** Current attachment backend in use. */
  attachmentBackend?: AttachmentBackend;
}

// --------------------------------------------------------------------------
// docs.fetch — retrieve attachment bytes and metadata by ID or SHA-256
// --------------------------------------------------------------------------

/**
 * Parameters for `docs.fetch`.
 */
export interface DocsFetchParams {
  /** Attachment reference: attachment ID or SHA-256 hex string (required). */
  attachmentRef: string;
}

/**
 * Advisory section-lease notice (T13356): the named section is leased by
 * another session, so the caller's edit went through uncoordinated. Leases
 * are advisory — this is the 409 equivalent as data, never a failure.
 */
export interface DocsSectionLeaseNotice {
  /** The leased section the update edited. */
  sectionId: string;
  /** The current holder agent id. */
  holder: string;
  /** The current holder's session id. */
  sessionId: string;
  /** When the blocking lease expires without renew (ISO-8601). */
  expiresAt: string;
}

/**
 * One recorded non-append concurrent section edit on the CRDT write path
 * (T13595, surfaced T13604): the incoming edit landed as its own version
 * row (append-only history preserves both) while the head kept the stored
 * projection. Never invented text — a true merge is not expressible with
 * the append-only llmtxt primitives.
 */
export interface DocsSectionConflict {
  /** The section that could not be merged. */
  sectionId: string;
  /** Version row carrying the incoming (authored) edit — the loser. */
  incomingVersionUid: string;
  /** Projection version row the head kept — the winner. */
  projectionVersionUid: string;
}

/**
 * The most recent recorded head conflict of a conduit doc (T13604), parsed
 * from `conduit_doc_heads.last_conflict_json`.
 */
export interface DocsHeadConflictEntry {
  /** The losing version's uid. */
  versionUid: string;
  /** The losing head's HLC. */
  hlc: string;
  /** ISO-8601 instant the conflict was recorded. */
  recordedAt: string;
  /** The winning head's version uid at recording time, when recorded. */
  winnerVersionUid?: string;
}

/**
 * Head-conflict summary surfaced on `docs.fetch` when a doc's conduit head
 * carries recorded conflicts (T13604). The content returned is the winning
 * (head) projection; the losing edits survive in the append-only version
 * history.
 */
export interface DocsHeadConflictInfo {
  /** Total recorded conflicts (`conduit_doc_heads.conflict_count`). */
  conflictCount: number;
  /** The most recently recorded conflict, when any. */
  lastConflict?: DocsHeadConflictEntry;
}

/**
 * Result of `docs.fetch`.
 */
export interface DocsFetchResult {
  /** Flattened attachment metadata row for this attachment. */
  metadata: DocsAttachmentRow;
  /** File system path where bytes are stored (if applicable). */
  path?: string;
  /** Total size in bytes. */
  sizeBytes: number;
  /**
   * Decoded UTF-8 content, populated by default for text MIME types
   * (<= 1 MB) so consumers read text docs without a base64 round-trip
   * (T13352). Binary docs carry {@link bytesBase64} instead.
   */
  content?: string;
  /**
   * Base64-encoded content — only for NON-text attachments <= 1 MB
   * (T13352; text docs carry {@link content} instead).
   */
  bytesBase64?: string;
  /** True when content or bytesBase64 is populated. */
  inlined: boolean;
  /** Current attachment backend in use. */
  attachmentBackend?: AttachmentBackend;
  /**
   * Present when the doc's conduit head carries recorded CRDT merge
   * conflicts (T13604): the fetched content is the winning projection, and
   * the losing edits survive in the append-only version history.
   */
  headConflict?: DocsHeadConflictInfo;
  /**
   * `D####` brain ledger decisions linked to this ADR doc through
   * `decision_adr_links` (T13359, spec `cleodocs-rearch-design` §4/§10,
   * D11165) — the ADR→decision direction of the two-way trace. Present only
   * for fetched docs that have live (non-revoked) links; the ledger stays
   * the operational authority, so an ADR always names the decisions it
   * ratifies.
   */
  linkedDecisions?: string[];
  /**
   * Where this doc sits in its supersession chain and what it serves
   * (T14110). Present for slugged docs.
   */
  lineage?: DocsLineage;
  /** Says which doc was opened when the ref was no slug, id or hash of its own (T16616). */
  note?: string;
}

/**
 * A doc's supersession chain and the work it serves (T14110). Built from the
 * existing `supersedes`/`superseded_by` pointers, task refs and
 * `related_tasks`; nothing here is stored separately.
 */
export interface DocsLineage {
  /** The doc's lifecycle status (`superseded` when replaced). */
  readonly lifecycleStatus: string;
  /**
   * Slug of the doc this one replaced, when any: the one its `supersedes`
   * pointer names, so the latest when it replaced several. Every doc it
   * replaced is in {@link predecessors}.
   */
  readonly supersedes: string | null;
  /** Slug of the doc that replaced this one, when any. */
  readonly supersededBy: string | null;
  /**
   * Slugs of every doc this one replaced (T14565), sorted: each doc whose
   * `supersededBy` is this doc, and the doc {@link supersedes} names. Empty
   * when it replaced none.
   */
  readonly predecessors: readonly string[];
  /**
   * Slug of the current doc at the end of the `superseded_by` chain: this
   * doc's own slug when it is current. Read this one instead.
   */
  readonly currentSlug: string;
  /**
   * Slug of the removed doc the chain ends in (T16409): {@link currentSlug} was
   * replaced by it and stays `superseded`, so no doc is current. Absent otherwise.
   */
  readonly successorRemoved?: string;
  /**
   * True when {@link currentSlug} is itself `superseded`, so no doc is current
   * (T16409): its successor was removed, or none was ever named. Absent otherwise.
   */
  readonly noCurrentDoc?: true;
  /** Task ids the doc serves: its task owners and the tasks its body names. */
  readonly servesTasks: readonly string[];
  /**
   * Decisions this doc supersedes: the `supersedes` of each decision it links
   * (`docs link-decision`). Absent when it links none that supersede another.
   */
  readonly supersedesDecisions?: readonly string[];
}

// --------------------------------------------------------------------------
// docs.generate — generate llms.txt summary and optionally attach
// --------------------------------------------------------------------------

/**
 * Parameters for `docs.generate`.
 */
export interface DocsGenerateParams {
  /** Task or epic ID to generate llms.txt for (required). */
  for: string;
  /** When true, attach the generated content as a blob (optional). */
  attach?: boolean;
}

/**
 * Result of `docs.generate`.
 */
export interface DocsGenerateResult {
  /** ID of the task/epic that was summarized. */
  forId: string;
  /** Generated llms.txt content. */
  content: string;
  /** Count of attachments that were included in the summary. */
  attachmentCount: number;
  /** True when the llmtxt package was used (false = fallback). */
  usedLlmtxtPackage: boolean;
  /** True when --attach was specified and attachment succeeded. */
  attached: boolean;
  /** Attachment ID if attached (when `attached === true`). */
  attachmentId?: string;
  /** SHA-256 hash of attachment if attached (when `attached === true`). */
  attachmentSha256?: string;
}

// ============================================================================
// Mutate Operations
// ============================================================================

// --------------------------------------------------------------------------
// docs.add — attach a local file or URL to an owner
// --------------------------------------------------------------------------

/**
 * Parameters for `docs.add`.
 *
 * Exactly one of `file`, `url`, or `content` must be provided.
 */
export interface DocsAddParams {
  /** Owner entity ID (task, session, observation, etc.) — required. */
  ownerId: string;
  /** Local file path to attach (mutually exclusive with `url` and `content`). */
  file?: string;
  /** URL to attach as reference (mutually exclusive with `file` and `content`). */
  url?: string;
  /**
   * Inline document body authored directly on the command line or piped via
   * stdin (`--content -`). Mutually exclusive with `file` and `url`. Stored
   * as a `text/markdown` blob exactly as a file-sourced add would be —
   * including the manifest.db mirror, slug reservation, memory observation,
   * and audit trail — so a doc can be created without a pre-existing file.
   *
   * @task T10965
   */
  content?: string;
  /** Optional human-readable description. */
  desc?: string;
  /** Optional comma-separated labels for categorization. */
  labels?: string;
  /** Agent or service that attached this file (default: 'human'). */
  attachedBy?: string;
  /**
   * Optional human-friendly slug, unique per project. Pattern: kebab-case,
   * `[a-z0-9][a-z0-9-]*[a-z0-9]?` (≥1 char, ≤80 chars). Collision returns
   * `E_SLUG_TAKEN` with 3 alternative suggestions.
   *
   * @task T9636 (T-DOCS-SLUG-1)
   */
  slug?: string;
  /**
   * Optional human-readable title — used to derive the kebab-slug tail when
   * auto-allocating an ADR slug. REQUIRED when `type === 'adr'` AND `slug`
   * is omitted; ignored otherwise. The allocator slugifies the title via
   * the shared kebabize helper.
   *
   * @task T10360 (closes T10153)
   */
  title?: string;
  /**
   * Optional taxonomy classification. Must match one of
   * {@link DOCS_TYPE_VALUES}; an invalid value returns `E_INVALID_TYPE`.
   *
   * @task T9637 (T-DOCS-SLUG-2)
   */
  type?: DocsType;
  /**
   * When `true`, body-schema validation against
   * {@link DocKindMetadata.requiredSections} is enforced — a missing
   * required H2 section returns `E_DOC_SCHEMA_MISMATCH` with the
   * missing-sections list in `details.missing`. When omitted or `false`,
   * the validator runs in advisory mode: the write proceeds and any
   * missing sections surface as a warning in the envelope's `meta`.
   *
   * Only meaningful when `file` is set; URL attachments skip body
   * validation (no local bytes to scan).
   *
   * @task T10160 (E12.C3 · absorbs T10154)
   * @epic T10157
   * @saga T9855
   */
  strict?: boolean;
  /**
   * Why this doc is new although it resembles an existing one (T14109). A
   * likely duplicate is refused unless this states the reason (at least 15
   * characters); the reason is recorded in `.cleo/audit/docs-new-because.jsonl`.
   */
  newBecause?: string;
  /**
   * When the slug breaks the doc naming rule, use the rule's suggested slug
   * instead of refusing with `E_DOC_NAME_RULE` (T14929). The swap is reported
   * as a `W_DOC_SLUG_SUGGESTED` warning.
   */
  applySuggested?: boolean;
}

/** Canonical attachment and owner whose optional projections may be prepared. */
export interface DocsProjectionSource {
  /** Canonical attachment identity, never synthesized from a missing record. */
  readonly attachmentId: string;
  /** Expected canonical SHA-256; a changed source refuses preparation. */
  readonly sha256: string;
  /** Exact existing owner reference. */
  readonly ownerId: string;
  /** Kind of the referenced owner. */
  readonly ownerType: AttachmentOwnerType;
  /** Human-readable graph label captured before asynchronous work. */
  readonly label: string;
}

/** Authentic domain inputs stored before any optional document projection executes. */
export interface DocsProjectionProposal {
  /** Version of the supported deterministic proposal shape. */
  readonly version: 1;
  /** Exact domain operation, independent of the caller's foreground operation. */
  readonly operation: 'docs.projection';
  /** Captured project, root and actor provenance. */
  readonly identity: OperationExecutionIdentity;
  /** Verified canonical source and owner. */
  readonly source: DocsProjectionSource;
  /** Sourced observation payload; preparation does not call a model. */
  readonly observation: DocAttachmentObservationPayload;
}

/** Strict persisted input validator for the one supported document projection operation. */
export const DOCS_PROJECTION_PROPOSAL_SCHEMA = z
  .object({
    version: z.literal(1),
    operation: z.literal('docs.projection'),
    identity: z
      .object({
        projectId: z.string().min(1),
        projectRoot: z.string().min(1),
        actor: z.string().min(1),
        operation: z.literal('docs.projection'),
        idempotencyKey: z.string().min(1),
      })
      .strict(),
    source: z
      .object({
        attachmentId: z.string().min(1),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        ownerId: z.string().min(1),
        ownerType: z.enum(['task', 'session', 'observation', 'decision', 'learning', 'pattern']),
        label: z.string().min(1),
      })
      .strict(),
    observation: z
      .object({
        kind: z.literal('doc-attachment'),
        attachmentId: z.string().min(1),
        ownerId: z.string().min(1),
        addedAt: z.string().min(1),
        slug: z.string().optional(),
        type: z.string().optional(),
      })
      .strict(),
  })
  .strict() satisfies z.ZodType<DocsProjectionProposal>;

/** Verifiable result retained in the existing durable job result column. */
export const DOCS_PROJECTION_RECEIPT_SCHEMA = z
  .object({
    version: z.literal(1),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    graph: z.enum(['completed', 'disabled']),
    /** Legacy receipts (before T13985): the "Doc attached" observation the projection wrote. */
    observationId: z.string().min(1).optional(),
    /** T13985 (D11180): the canonical `llmtxt --documents--> owner` edge was written. */
    documents: z.literal(true).optional(),
    verifiedAt: z.string().min(1),
    actor: z.string().min(1),
  })
  .strict()
  .refine((receipt) => receipt.observationId !== undefined || receipt.documents === true, {
    message: 'A projection receipt records its documents edge or, for legacy jobs, its observation',
  });

/** Domain verification record; this is not a cross-database atomic repair receipt. */
export type DocsProjectionReceipt = z.infer<typeof DOCS_PROJECTION_RECEIPT_SCHEMA>;

/** Truthful bounded observation of optional work following an accepted canonical attachment. */
export interface DocsProjectionOutcome {
  /** Captured project identity, or null when canonical identity could not be read. */
  projectId: string | null;
  /** Captured explicit repository root. */
  projectRoot: string;
  /** Completed verification, resumable pending work, or an observed failure. */
  status: 'completed' | 'pending' | 'failed';
  /** Current proof, incomplete proof, missing preparation or an observed diagnostic failure. */
  coverage: 'current' | 'partial' | 'missing' | 'failed';
  /** Durable pending/claimed job when preparation committed. */
  jobId?: string;
  /** Actual verified receipt when available. */
  receipt?: DocsProjectionReceipt;
  /** Explicit failures or unresolved-outcome details. */
  diagnostics: string[];
  /** Original shared deadline. */
  deadlineAt: number;
  /** True when foreground observation crossed the deadline; no preemption is implied. */
  deadlineExceeded: boolean;
}

/** Captured maintenance lifetime or an explicit unavailable identity diagnostic. */
export type DocsProjectionCapture =
  | {
      /** A canonical stable project identity was read successfully. */
      status: 'ready';
      /** Original deadline and cancellation shared by every optional stage. */
      context: OperationExecutionContext;
    }
  | {
      /** No optional work may be admitted under a guessed identity. */
      status: 'unavailable';
      /** Diagnostic returned alongside accepted canonical bytes. */
      outcome: DocsProjectionOutcome;
    };

/** Durable preparation result; does not assert that optional projections completed. */
export interface DocsProjectionPreparation {
  /** Existing durable job identity for explicit inspection and later execution. */
  jobId: string;
  /** Hash of the exact persisted proposal JSON bytes. */
  proposalHash: string;
  /** Owning project identity captured before asynchronous work. */
  projectId: string;
  /** Captured root used for canonical validation and pending storage. */
  projectRoot: string;
  /** Observed persisted lifecycle; preparation never schedules an executor. */
  jobStatus: BackgroundJobStatus;
  /** Absolute caller deadline, shared rather than reset by this stage. */
  deadlineAt: number;
  /** True if synchronous persistence returned after its admission deadline. */
  deadlineExceeded: boolean;
}

/** Successful or policy-disabled optional graph projection of a canonical document. */
export interface DocsGraphProjectionResult {
  /** Explicit policy outcome; failures are not represented as successful completion. */
  status: 'completed' | 'disabled';
  /** Captured project identity owning the graph. */
  projectId: string;
  /** Captured absolute repository root used for all graph writes. */
  projectRoot: string;
}

/**
 * Result of `docs.add`.
 */
export interface DocsAddResult {
  /** Optional projection coverage; canonical attachment acceptance remains independent. */
  projection?: DocsProjectionOutcome;
  /** Newly-created or existing attachment ID. */
  attachmentId: string;
  /** SHA-256 hash of the attached content. */
  sha256: string;
  /** Current reference count for this attachment. */
  refCount: number;
  /** Attachment kind that was stored. */
  kind: AttachmentKind;
  /** Owner entity ID. */
  ownerId: string;
  /** Inferred owner type. */
  ownerType: AttachmentOwnerType;
  /** URL if `kind === 'url'` (otherwise omitted). */
  url?: string;
  /** Current attachment backend in use. */
  attachmentBackend?: AttachmentBackend;
  /** Slug recorded for this attachment, when provided (T9636). */
  slug?: string;
  /** Type classification recorded for this attachment, when provided (T9637). */
  type?: DocsType;
  /**
   * Auto-allocated ADR number, present iff the slug was minted by
   * {@link allocateAdrSlug} (i.e. `--type adr` without `--slug`).
   *
   * @task T10360
   */
  adrNumber?: number;
  /**
   * The doc's head version uid (T14329): recorded by the add itself, so the
   * expected-base fence (`docs update --base-version-uid`) works from the
   * first edit. Absent for a slug-less attachment.
   */
  headVersionUid?: string;
}

// --------------------------------------------------------------------------
// docs.remove — remove an attachment ref
// --------------------------------------------------------------------------

/**
 * Parameters for `docs.remove`.
 */
export interface DocsRemoveParams {
  /** Attachment reference: attachment ID or SHA-256 hex (required). */
  attachmentRef: string;
  /** Owner entity ID to remove the ref from (required). */
  from: string;
}

/** What is left of a removed document's bytes (T16544). */
export interface DocsRemovedBytes {
  /** Content hash of the bytes the document had when it was removed. */
  sha256: string;
  /** True when this store still holds the bytes. */
  kept: boolean;
  /** True when `docs fetch <sha256>` still finds them. */
  fetchableByHash: boolean;
  /** Why. */
  reason: string;
}

/**
 * Result of `docs.remove`.
 */
export interface DocsRemoveResult {
  /** True when no owner is left, so the document is gone from the registry. */
  removed: boolean;
  /** Attachment ID that was dereferenced. */
  attachmentId: string;
  /** Owner entity ID. */
  from: string;
  /** Number of owners left. */
  refCountAfter: number;
  /** Always false: removing a document deletes no stored bytes. See `bytes`. */
  blobPurged: boolean;
  /** Attachment IDs of the document's earlier versions taken from the owner with it; one no
   *  other owner had goes to a remaining owner of the document. */
  versionsRemoved?: string[];
  /** What is left of the bytes. */
  bytes?: DocsRemovedBytes;
  /** Current attachment backend in use. */
  attachmentBackend?: AttachmentBackend;
}

// --------------------------------------------------------------------------
// docs.update — UPDATE-in-place via slug (T10161)
// --------------------------------------------------------------------------

// The lifecycle statuses live in `./docs-lifecycle.js`, a leaf without zod: the
// operation registry reads them on every dispatch (T13126).
export { DOCS_LIFECYCLE_STATUSES, type DocsLifecycleStatus } from './docs-lifecycle.js';

/**
 * Parameters for `docs.update`.
 *
 * Replaces the blob content for an existing slug — the slug is transferred
 * from the old `attachments` row to a new row carrying the new sha256, and
 * the old row remains reachable by attachment-id for history. Unlike
 * {@link DocsSupersedeParams}-style flows, NO supersession edge is created,
 * except by `status: 'superseded'` with `supersededBy` (T14657).
 *
 * At most one of `file` or `content` may be provided. With neither, `status`
 * is required and the update changes only the lifecycle status, keeping the
 * stored bytes (T12654).
 *
 * @task T10161 (Epic T10157 / Saga T9855 — E12.C4)
 */
export interface DocsUpdateParams {
  /** Slug of the existing attachment to update (required). */
  slug: string;
  /** Path to a local file containing the new content. */
  file?: string;
  /**
   * Permit `file` to resolve outside the canonical project root.
   *
   * Mirrors `docs.add` worktree routing for explicitly opted-in callers while
   * preserving path-traversal protection for default `docs.update` usage.
   */
  allowExternal?: boolean;
  /** Inline UTF-8 content (mutually exclusive with `file`). */
  content?: string;
  /**
   * Expected base version — the conduit version uid the edit was authored
   * against: the `metadata.headVersionUid` from the `docs.fetch` envelope the
   * writer read (T13674). Stale-base detection: when the stored head has
   * already moved past this base, every section is merged relative to the
   * base — an append-shaped edit composes onto the stored state (both
   * writers survive, `staleBaseMerged: true`) and a non-mergeable edit is
   * recorded as a named section conflict (`sectionConflicts`); a concurrent
   * writer's edit is never silently dropped. A declared base that does not
   * resolve to this doc's version history is refused with
   * `E_DOC_BASE_UNKNOWN` before any write. When omitted, the current head at
   * invocation time is assumed — the single-writer semantics of the
   * pre-T13674 path, safe only for callers that did not base their edit on
   * an earlier fetch. Inline content and UTF-8 text `file` bodies both
   * project through the section CRDT and honour the base (T13688); a
   * declared base with a non-text `file` is refused with
   * `E_DOC_BASE_UNSUPPORTED` before any write, never ignored. So is a base
   * behind the head when either of the two is not text (T16080).
   *
   * @task T13674
   */
  baseVersionUid?: string;
  /** Optional one-line summary describing the change (recorded in the audit log). */
  message?: string;
  /**
   * Override the new lifecycle status. Defaults to `'draft'` on every update
   * so an explicit `accepted` doc gets back-pressured to draft on edit. Pass
   * `--status accepted` (or any other valid status) to override. Passed alone
   * (no `file`/`content`), it changes only the lifecycle status.
   */
  status?: DocsLifecycleStatus;
  /**
   * Slug (or alias) of the doc that replaces this one (T14657). Requires
   * `status: 'superseded'` with no `file`/`content`: it records the successor
   * link the deprecated `docs.supersede` wrote — this doc's `superseded_by`
   * and the successor's `supersedes` — in one transaction. A doc that is
   * already superseded takes the new successor (latest wins).
   */
  supersededBy?: string;
  /** Validate/preflight only; do not mutate attachment rows, blob storage, or audit logs. */
  dryRun?: boolean;
  /** Fail body-schema diagnostics instead of surfacing advisory warnings. */
  strict?: boolean;
  /** Agent identity that performed the update (default: `'human'`). */
  attachedBy?: string;
}

/**
 * Result of `docs.update`.
 *
 * Identifies the new row (active) and the row it replaced. When the supplied
 * content is byte-identical to the current content the operation is a noop —
 * `previousSha256` will equal `sha256` and `changed` will be `false`.
 *
 * @task T10161
 */
export interface DocsUpdateResult {
  /** Slug that now points at the new content. */
  slug: string;
  /** Type/kind of the row, preserved from the prior version. */
  type?: DocsType;
  /** New attachment ID now bearing the slug. */
  attachmentId: string;
  /** Previous attachment ID; retains its row + bytes for history. */
  previousAttachmentId: string;
  /** SHA-256 hex of the new content. */
  sha256: string;
  /** SHA-256 hex of the prior content (equals `sha256` on a noop). */
  previousSha256: string;
  /** Whether the bytes actually changed (false ⇒ noop). */
  changed: boolean;
  /** Lifecycle status now stored on the new row. */
  lifecycleStatus: DocsLifecycleStatus;
  /** ISO 8601 timestamp the new row was registered. */
  updatedAt: string;
  /**
   * The doc's version count from its version DAG (T14288): every version row
   * of the doc's uid, the new one included. A doc with no version history yet
   * reports its registry row's `docVersion` counter.
   */
  version: number;
  /** CLEO release or owner version associated with the new row. */
  ownerVersion?: string;
  /** Sequential per-slug document version associated with the new row. */
  docVersion?: number;
  /**
   * True when this update was squashed into an existing audit entry within
   * the 5-minute squash window (no new audit line was written).
   */
  squashed: boolean;
  /**
   * Human-readable summary of what happened to the slug.
   * Examples: "slug 'foo' was changed", "slug 'foo' was left untouched (content unchanged)".
   * @task T11055
   */
  summary: string;
  /** Present when this response came from a preview-only update. */
  dryRun?: true;
  /** False for dry-runs because no write was actually performed. */
  wouldWrite?: boolean;
  /** Preview-only indicator that the requested bytes/status differ from the active row. */
  wouldChange?: boolean;
  /**
   * Which backend persisted the updated blob (T11053).
   * `llmtxt` when the V2 mirror write succeeded; `legacy` otherwise.
   */
  attachmentBackend?: AttachmentBackend;
  /**
   * Non-append concurrent section edits recorded during the CRDT projection
   * (T13604): the incoming edit is NOT in the returned conduit head — it
   * landed as its own version row while the head kept the stored projection.
   * Absent when nothing conflicted. A `W_DOC_SECTION_CONFLICT` warning names
   * the same sections.
   */
  sectionConflicts?: DocsSectionConflict[];
  /**
   * Advisory section-lease notices from the CRDT write path (T13356): a
   * section the update edited is leased by ANOTHER live session — the edit
   * PROCEEDED anyway (leases are advisory: "409 is a social signal, not a
   * hard lock", llmtxt T285). A `W_DOC_SECTION_LEASED` warning names the
   * same sections and holders. Absent when no section was leased elsewhere.
   */
  leaseNotices?: DocsSectionLeaseNotice[];
  /**
   * True when the update was authored against a superseded head and the
   * section CRDT merged a concurrent writer's edit into the projection
   * (T13674): the returned head text is the merge, not the submitted bytes.
   * A `W_DOC_STALE_BASE` warning names the same situation and its remedy
   * (re-fetch before the next edit). Absent when the declared base was the
   * current head (or no base was declared).
   *
   * @task T13674
   */
  staleBaseMerged?: boolean;
  /**
   * The conduit head version uid after the update (T13674) — pass it as the
   * next update's `baseVersionUid` to chain edits without a re-fetch. Absent
   * for docs outside the conduit family.
   *
   * @task T13674
   */
  headVersionUid?: string;
}

// --------------------------------------------------------------------------
// docs.llm-output — unified LLM output: task export + attachment bundle generation
// --------------------------------------------------------------------------

/** Output mode for `docs.llm-output`. @task T11137 */
export type LlmOutputMode = 'task-export' | 'attachment-bundle';
export const LLM_OUTPUT_MODES: readonly LlmOutputMode[] = [
  'task-export',
  'attachment-bundle',
] as const;
export interface DocsLlmOutputParams {
  for: string;
  mode?: LlmOutputMode;
  out?: string;
  includeAttachments?: boolean;
  includeMemoryRefs?: boolean;
  attach?: boolean;
}
export interface DocsLlmOutputResult {
  forId: string;
  mode: LlmOutputMode;
  content: string;
  sectionCount: number;
  usedLlmtxtPackage: boolean;
  attached?: boolean;
  attachmentId?: string;
  attachmentSha256?: string;
  writtenPath?: string;
}

// --------------------------------------------------------------------------
// docs.supersede — flip an old doc to `superseded` and point at its successor
// --------------------------------------------------------------------------

/**
 * Parameters for `docs.supersede`.
 *
 * Both `oldSlug` and `newSlug` reference rows on `attachments.slug`. The
 * operation is atomic: either both rows update (and the lifecycle flip lands)
 * or neither does.
 *
 * @task T10162 (Saga T9855 · Epic T10157 · ADR-078)
 */
export interface DocsSupersedeParams {
  /** Slug of the doc being replaced. */
  oldSlug: string;
  /** Slug of the doc that replaces {@link oldSlug}. */
  newSlug: string;
  /**
   * Optional human-readable reason surfaced on the response envelope and
   * preserved by future provenance-graph reads (T10166 `summary` field on
   * the `supersedes` edge). Not persisted to a dedicated column today.
   */
  reason?: string;
}

/**
 * Result of `docs.supersede`.
 *
 * @task T10162 (Saga T9855 · Epic T10157 · ADR-078)
 */
export interface DocsSupersedeResult {
  /** Slug of the doc that was just superseded. */
  oldSlug: string;
  /** Slug of the new doc that supersedes {@link oldSlug}. */
  newSlug: string;
  /** Attachment ID resolved from {@link oldSlug}. */
  oldAttachmentId: string;
  /** Attachment ID resolved from {@link newSlug}. */
  newAttachmentId: string;
  /** ISO-8601 timestamp the supersession was recorded. */
  supersededAt: string;
  /**
   * Stable identifier for the lineage edge minted by this call.
   *
   * The edge itself is not stored in a dedicated table — it is reconstructed
   * at read time from `attachments.supersedes` / `attachments.superseded_by`
   * by `cleo docs provenance` (T10166). The ID is deterministic
   * (`supersedes:<newAttachmentId>->&<oldAttachmentId>`) so concurrent callers
   * that win the transaction race observe a stable value.
   */
  edgeId: string;
  /** Optional reason carried through from the request. */
  reason?: string;
}

// --------------------------------------------------------------------------
// docs.link-decision / docs.unlink-decision — decision_adr_links writers (T13598)
// --------------------------------------------------------------------------

/**
 * Parameters for `docs.link-decision` and `docs.unlink-decision`.
 *
 * @task T13598
 */
export interface DocsDecisionLinkParams {
  /** The ADR doc slug (`adr-NNN-…`). */
  adrSlug: string;
  /** The `D####` brain ledger decision id. */
  decisionId: string;
}

/**
 * Result of `docs.link-decision` and `docs.unlink-decision`.
 *
 * @task T13598
 */
export interface DocsDecisionLinkResult {
  /** The ADR doc slug. */
  adrSlug: string;
  /** The `D####` decision id. */
  decisionId: string;
  /** The link's state after the call. */
  status: 'linked' | 'revoked';
  /** False for an idempotent repeat (already linked, or already revoked). */
  changed: boolean;
}

// --------------------------------------------------------------------------
// docs.doctor — store health diagnostics + safe repairs (T13447)
// --------------------------------------------------------------------------

/**
 * Parameters for `docs.doctor`.
 *
 * Dry-run by default; `apply: true` executes the repairs (the dispatch layer
 * creates a fresh backup first and hands the receipt to core — callers never
 * pass one).
 *
 * @task T13447 (Epic T13340 / Saga T13339)
 */
export interface DocsDoctorParams {
  /** Execute repairs instead of producing a dry-run plan. Default false. */
  apply?: boolean;
  /**
   * Execute ONLY the legacy-blob-coverage backfill (T13653): mirror
   * hash-verified legacy bytes into the blob store so unmigrated docs
   * become readable again. Same backup gate as `apply`.
   */
  repair?: boolean;
  /** Age threshold (days) for the `stale-drafts` diagnostic. Default 30. */
  olderThanDays?: number;
  /**
   * Comma-separated repair classes to scope the run to (T14174), for example
   * `publication-ledger-drift`. Only their repairs are planned and, with
   * `apply`, written. Diagnostics still cover every class.
   */
  only?: string;
  /**
   * The ledger path whose only-held blob {@link archiveInto} names a doc for
   * (T14651), exactly as `cleo docs status` lists it. Given together with
   * `archiveInto`.
   */
  publication?: string;
  /**
   * Archive the only-held blob of the gone row at {@link publication} into this
   * adopted doc (T14651): the route for a merged or deleted mirror, which has no
   * in-sync sibling row to find its doc by. The next run prunes the row.
   */
  archiveInto?: string;
}

/**
 * One `docs.doctor` diagnostic class in the report.
 *
 * @task T13447
 */
export interface DocsDoctorDiagnostic {
  /** Which check produced this entry. */
  kind:
    | 'dangling-pointers'
    | 'doc-version-skew'
    | 'empty-provenance'
    | 'wikilinks-drift'
    | 'legacy-store-present'
    | 'legacy-blob-coverage'
    | 'stale-drafts'
    | 'conduit-history-gaps'
    | 'publication-ledger-drift'
    | 'returned-text'
    | 'old-identity-stuck'
    | 'reverted-section';
  /** `error` should be fixed promptly; `info` is observational. */
  severity: 'info' | 'warn' | 'error';
  /** Total offenders found (may exceed `items.length`). */
  count: number;
  /** Docs this check could not read in full, when there are any (T16725). */
  notFullyRead?: number;
  /** Capped per-item detail. */
  items: ReadonlyArray<Record<string, unknown>>;
  /** True when `count` exceeded the detail cap. */
  truncated: boolean;
}

/**
 * One planned or executed `docs.doctor` repair step.
 *
 * @task T13447
 */
export interface DocsDoctorRepairAction {
  /** Diagnostic class this repair addresses. */
  kind: DocsDoctorDiagnostic['kind'];
  /** Machine-readable action verb (e.g. `set-doc-version`). */
  action: string;
  /** False on a dry run (the action is a plan, not a write). */
  applied: boolean;
  /** Doc slug the action touched, when row-scoped. */
  slug?: string;
  /** Attachment id the action touched, when row-scoped. */
  attachmentId?: string;
  /** Human-readable detail (old→new values, derived counts, …). */
  detail: string;
}

/**
 * Result of `docs.doctor`.
 *
 * @task T13447
 */
export interface DocsDoctorResult {
  /** True when repairs were written (`apply: true`). */
  applied: boolean;
  /** Age threshold used for the `stale-drafts` check. */
  olderThanDays: number;
  /** Backup receipt that authorised this run (null on dry runs). */
  backupReceiptPath: string | null;
  /** Every diagnostic, in declaration order; with `only`, the named ones (T16741). */
  diagnostics: readonly DocsDoctorDiagnostic[];
  /** With `only`: the other classes that have findings, how many, and what lists them (T16741). */
  leftOut?: { classes: DocsDoctorDiagnostic['kind'][]; findings: number; read: string };
  /** Repair plan (dry run) or executed repairs (apply). */
  repairs: readonly DocsDoctorRepairAction[];
  /** Repairs per class: planned entries and those written (T14174). */
  repairCounts: Readonly<
    Partial<
      Record<DocsDoctorDiagnostic['kind'], { readonly planned: number; readonly applied: number }>
    >
  >;
  /** The repair classes this run was scoped to, or null for every class (T14174). */
  only: readonly DocsDoctorDiagnostic['kind'][] | null;
  /** One-line human summary. */
  summary: string;
}

/**
 * Parameters for `docs.stats` — per-project adoption metrics (T13363).
 *
 * Read-only; no filtering yet. Emitted per project so the CleoDocs
 * re-architecture can be judged by behaviour (spec §7/§9).
 *
 * @task T13363 (Epic T13340 / Saga T13339)
 */
export interface DocsStatsParams {
  /** Reserved for future filtering; currently unused. */
  readonly _future?: never;
}

/**
 * Add vs update doc activity, from the docs audit log
 * (`.cleo/audit/docs-audit.jsonl`).
 *
 * @task T13363
 */
export interface DocsAddUpdateMetrics {
  /** `docs.add` entries in the audit log. */
  readonly adds: number;
  /** `docs.update` entries in the audit log. */
  readonly updates: number;
  /** `adds / updates`; `null` when there are no updates (division undefined). */
  readonly ratio: number | null;
}

/**
 * Loose-markdown footprint: markdown files living outside the CleoDocs
 * store, the growth signal for the Council pilot (baseline ~751 axiom-app +
 * 1,265 admin-operations).
 *
 * Counted files are GIT-TRACKED `*.md` outside the store (`git ls-files`),
 * so the scan is gitignore-aware by construction; untracked loose files are
 * intentionally out of scope.
 *
 * @task T13363
 */
export interface LooseMarkdownMetrics {
  /** Number of git-tracked `*.md` files outside the store. */
  readonly count: number;
  /** Top-level directories contributing tracked loose markdown (`'(root)'`
   *  for files at the project root). */
  readonly scannedDirs: readonly string[];
  /** Excluded directory names (dependency trees, VCS internals, the
   *  CleoDocs store). */
  readonly excludedDirs: readonly string[];
}

/**
 * Result of `docs.stats` — per-project adoption metrics.
 *
 * @task T13363
 */
export interface DocsStatsResult {
  /** `docs.add` vs `docs.update` activity and their ratio. */
  readonly addUpdate: DocsAddUpdateMetrics;
  /** Loose-markdown count plus what was scanned/excluded. */
  readonly looseMarkdown: LooseMarkdownMetrics;
  /** Row count of the `docs_wikilinks` edge table (T11826). */
  readonly wikilinksEdges: number;
  /** Live `decision_adr_links` rows (status `linked`, T13359). */
  readonly decisionsLinked: number;
  /** ISO-8601 when the metrics were computed. */
  readonly generatedAt: string;
  /** One-line human summary. */
  readonly summary: string;
}

/**
 * Parameters for `docs.rot` — the docs-rot report (T14111).
 *
 * Read-only and git-only: it reads tracked markdown and git history, never
 * the docs store, so it runs the same in CI and locally.
 *
 * @task T14111 (Epic T14106)
 */
export interface DocsRotParams {
  /**
   * Git revision range `<base>..<head>` of a merged change. When set, the
   * report also lists the docs whose `covers:` globs match a file the range
   * changed (and that the range did not update itself).
   */
  readonly changed?: string;
}

/**
 * A doc whose declared `covers:` code changed without the doc changing.
 *
 * @task T14111
 */
export interface DocsRotCoverageHit {
  /** Repo-relative path of the doc. */
  readonly doc: string;
  /** Covered files that changed (sorted, repo-relative). */
  readonly files: readonly string[];
}

/**
 * A group of docs that duplicate each other: identical bodies, or titles
 * close enough that one is a fork of the other.
 *
 * @task T14111
 */
export interface DocsRotDuplicate {
  /** Why the docs were grouped: `content` (same body) or `title`. */
  readonly reason: 'content' | 'title';
  /** Repo-relative paths of the duplicates (sorted). */
  readonly docs: readonly string[];
}

/**
 * A doc nothing ties to the repo: a `covers:` glob that matches no tracked
 * file, or a `docs/` file no other tracked file references.
 *
 * @task T14111
 */
export interface DocsRotOrphan {
  /** Repo-relative path of the doc. */
  readonly doc: string;
  /** `dead-covers` (globs listed in `globs`) or `unreferenced`. */
  readonly reason: 'dead-covers' | 'unreferenced';
  /** The covers globs that match nothing (only for `dead-covers`). */
  readonly globs?: readonly string[];
}

/**
 * Result of `docs.rot` — stale, duplicate and orphaned docs (T14111).
 *
 * @task T14111
 */
export interface DocsRotResult {
  /** Tracked markdown docs scanned. */
  readonly scanned: number;
  /** Docs that declare `covers:`. */
  readonly covering: number;
  /** Docs whose covered code changed after the doc last changed on main. */
  readonly stale: readonly DocsRotCoverageHit[];
  /** Duplicate doc groups. */
  readonly duplicates: readonly DocsRotDuplicate[];
  /** Orphaned docs. */
  readonly orphans: readonly DocsRotOrphan[];
  /** Docs the `changed` range flags for update (empty without `changed`). */
  readonly flagged: readonly DocsRotCoverageHit[];
  /** Wall time of the scan in milliseconds. */
  readonly durationMs: number;
  /** One-line human summary. */
  readonly summary: string;
}

/**
 * What a citation names (T15039): a task, a task's runbook (a procedure the
 * text says lives in that task), a doc slug, or a repository path.
 *
 * @task T15039
 */
export type DocsCitationKind = 'task' | 'runbook' | 'doc' | 'path';

/**
 * One citation that names something that is not there (T15039).
 *
 * @task T15039
 */
export interface DocsCitationFinding {
  /** 1-based line of the text the citation is on. */
  readonly line: number;
  /** What the citation names. */
  readonly kind: DocsCitationKind;
  /** The cited task id, slug or path. */
  readonly cited: string;
  /** The cited text, as written. */
  readonly text: string;
  /** Why it does not stand. */
  readonly reason: string;
  /** The command that resolves it. */
  readonly fix: string;
}

/**
 * Result of `cleo docs citations` (T15039): every citation in a text that
 * names a task, doc or path that does not exist, or a procedure in a task
 * that carries no runbook.
 *
 * @task T15039
 */
export interface DocsCitationsResult {
  /** What was checked: a file path, `doc:<slug>`, or `inline`. */
  readonly source: string;
  /** Distinct citations checked, by kind. */
  readonly checked: Readonly<Record<DocsCitationKind, number>>;
  /** Citations that do not stand, in text order. */
  readonly findings: readonly DocsCitationFinding[];
  /** One-line human summary. */
  readonly summary: string;
}

// ============================================================================
// Discriminated Union (DocsOps)
// ============================================================================

/**
 * Discriminated union of all docs domain operations.
 *
 * Consumed by `packages/cleo/src/dispatch/domains/docs.ts` via `TypedDomainHandler<DocsOps>`.
 *
 * @remarks
 * Pattern: each variant specifies `op` (operation name), `params` (input),
 * and `result` (output). The dispatch layer uses the `op` discriminator to
 * route to the correct handler method and validate types.
 */
export type DocsOps =
  | { op: 'docs.list'; params: DocsListParams; result: DocsListResult }
  | { op: 'docs.fetch'; params: DocsFetchParams; result: DocsFetchResult }
  | { op: 'docs.generate'; params: DocsGenerateParams; result: DocsGenerateResult }
  | { op: 'docs.llm-output'; params: DocsLlmOutputParams; result: DocsLlmOutputResult }
  | { op: 'docs.add'; params: DocsAddParams; result: DocsAddResult }
  | { op: 'docs.remove'; params: DocsRemoveParams; result: DocsRemoveResult }
  | { op: 'docs.update'; params: DocsUpdateParams; result: DocsUpdateResult }
  | { op: 'docs.supersede'; params: DocsSupersedeParams; result: DocsSupersedeResult }
  | { op: 'docs.link-decision'; params: DocsDecisionLinkParams; result: DocsDecisionLinkResult }
  | { op: 'docs.unlink-decision'; params: DocsDecisionLinkParams; result: DocsDecisionLinkResult }
  | { op: 'docs.doctor'; params: DocsDoctorParams; result: DocsDoctorResult }
  | { op: 'docs.migrate'; params: DocsMigrateParams; result: DocsMigrateResult }
  | { op: 'docs.modernize'; params: DocsModernizeParams; result: DocsModernizeResult }
  | { op: 'docs.stats'; params: DocsStatsParams; result: DocsStatsResult }
  | { op: 'docs.rot'; params: DocsRotParams; result: DocsRotResult };

/**
 * Parameters for `docs.modernize` (T14113) — dry run by default.
 */
export interface DocsModernizeParams {
  /** Folder to modernize, relative to the project root or absolute. Required unless `rollback`. */
  readonly path?: string;
  /** Execute the plan; without it the run is a dry run that writes nothing. */
  readonly apply?: boolean;
  /** Apply this saved plan JSON verbatim instead of re-planning. */
  readonly planFile?: string;
  /** Save the plan JSON here. */
  readonly out?: string;
  /** Roll back the apply run with this id. */
  readonly rollback?: string;
  /** Extra folder names to skip, comma-separated. */
  readonly exclude?: string;
  /** Path of a `DocsModernizeOverrides` JSON file keyed by root-relative path. */
  readonly overrides?: string;
  /** Use this kind for every file instead of classifying. */
  readonly kind?: string;
  /** Ingest every file into the store (task-owned, slugless) and leave the folder untouched. */
  readonly storeOnly?: boolean;
  /** Apply even when the root is not a clean git checkout. */
  readonly allowDirty?: boolean;
  /**
   * Rewrite relative links to planned docs as `[[slug]]` wikilinks (opt-in).
   * By default links stay markdown, re-pointed at the new paths (T14185).
   */
  readonly wikilinks?: boolean;
  /** Modernize the docs already in the store (re-kind, re-slug with aliases, ADR numbers). */
  readonly store?: boolean;
}

/**
 * Result of `docs.modernize`: the plan (dry run, apply) and the receipt
 * (apply, rollback).
 */
export interface DocsModernizeResult {
  /** What ran. */
  readonly mode: 'dry-run' | 'apply' | 'rollback';
  /** The plan, or null for a rollback. */
  readonly plan: DocsModernizePlan | null;
  /** Where the plan was saved, when `out` was given. */
  readonly planPath: string | null;
  /** The receipt, or null for a dry run. */
  readonly receipt: DocsModernizeReceipt | null;
  /** One-line human summary. */
  readonly summary: string;
}

/**
 * Parameters for `docs.migrate` — the T13360 legacy docs migration (spec §5).
 * No params: the migration derives everything from the legacy store state.
 *
 * @task T13360 (Epic T13340 / Saga T13339)
 */
export interface DocsMigrateParams {
  /**
   * At most this many docs per run, oldest first (T14329); default all. Each
   * run is one harness transaction with its own backup; run again to continue.
   */
  readonly limit?: number;
  /** Report the plan's counts and write nothing (T14331). */
  readonly dryRun?: boolean;
}

/**
 * An old-recipe doc `docs migrate` cannot move onto the shared identity
 * (T14336): another doc row already holds the shared uid (for example a doc
 * renamed onto the slug the identity derives from). It stays listed until the
 * owner resolves it; the step writes nothing for it.
 */
export interface DocsMigrateRekeySkip {
  /** The stuck doc's slug. */
  readonly slug: string;
  /** Why it cannot move. */
  readonly reason: 'shared-uid-taken';
  /** The slug of the doc row holding the shared uid. */
  readonly holder: string;
}

/**
 * Result of `docs.migrate` — the honest legacy docs import (T13360). The
 * migration runs inside the T13448 safety harness; `backupId`/`transaction`
 * expose the harness receipt so operators can audit (or undo) the run.
 *
 * @task T13360
 */
export interface DocsMigrateResult {
  /** Harness outcome: completed, or halted/refused (with `failure`). */
  readonly status: 'completed' | 'halted' | 'refused';
  /** Docs whose bytes were content-captured into the re-keyed store. */
  readonly captured: number;
  /** Dangling-pointer docs recorded in the migration ledger (AC3). */
  readonly dangling: number;
  /** Docs already migrated by an earlier run (idempotency, AC4). */
  readonly skipped: number;
  /**
   * Legacy slugs that already exist natively in `conduit_attachments` — the
   * migration never clobbers a native doc; counted explicitly so the
   * operator can reconcile them (T13633).
   */
  readonly nativeConflicts: number;
  /** History rows imported across all captured docs. */
  readonly versionsImported: number;
  /** Docs left for a later run by the `limit` bound (T14329). */
  readonly remaining: number;
  /**
   * Docs moved off the pre-T14332 recipe onto the shared identity, children
   * included (T14336); on a dry run, the docs that would move.
   */
  readonly rekeyed: number;
  /** Old-recipe docs that cannot move, each with its reason (T14336); empty when none. */
  readonly rekeySkipped: readonly DocsMigrateRekeySkip[];
  /** True for a dry run: the counts are the plan, nothing was written (T14331). */
  readonly dryRun: boolean;
  /** First failure when halted/refused. */
  readonly failure: string | null;
  /** The harness pre-step backup id (null only when the backup itself failed). */
  readonly backupId: string | null;
  /** Harness transaction outcome for the step. */
  readonly transaction: 'committed' | 'rolled-back' | 'none';
  /** One-line human summary. */
  readonly summary: string;
}

/**
 * Enumeration of all docs domain operation names.
 *
 * @remarks
 * Useful for dynamic operation dispatch, type narrowing, or documentation.
 * Kept in sync with the `DocsOps` discriminated union above.
 */
export type DocsOp =
  | 'docs.list'
  | 'docs.fetch'
  | 'docs.generate'
  | 'docs.llm-output'
  | 'docs.add'
  | 'docs.remove'
  | 'docs.update'
  | 'docs.supersede'
  | 'docs.link-decision'
  | 'docs.unlink-decision'
  | 'docs.doctor'
  | 'docs.migrate'
  | 'docs.modernize'
  | 'docs.stats'
  | 'docs.rot';
