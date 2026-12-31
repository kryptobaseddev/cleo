/**
 * `cleo docs doctor` — store health diagnostics + safe repairs — T13447.
 *
 * Audits the CleoDocs store (`cleo.db` `attachments`/`docs_wikilinks` tables
 * plus the on-disk legacy surfaces and the `docs_publications` ledger) for
 * known drift classes and, when
 * invoked with `apply: true`, performs the repairs that are safe to run
 * in-place:
 *
 *   - `dangling-pointers`   — rows whose recorded local `path` is gone from
 *                             disk or lives inside a worktree/tmp directory.
 *                             Rows already `lifecycle_status = 'archived'`
 *                             are excluded (T13562). Repair for a missing
 *                             `local-file` target archives the row; a
 *                             `blob`-kind payload carrying a stale legacy
 *                             `path` whose content still resolves in the
 *                             content-addressed blob store is re-pointed
 *                             instead — the stale `path` field is cleared
 *                             (`clear-stale-path`, T13562) since the bytes
 *                             are alive. Existing files are left alone
 *                             (content capture is T13360's scope).
 *   - `doc-version-skew`    — slugged rows whose `docVersion` trails the
 *                             revision count in `.cleo/audit/docs-versioning.jsonl`
 *                             (the T13351 bug left historical rows at 1). Repair
 *                             sets `docVersion = revisions + 1`.
 *   - `empty-provenance`    — slugged text docs with NULL/empty `topics` AND
 *                             `related_tasks` whose content is retrievable.
 *                             Repair re-derives both columns via
 *                             {@link deriveDocLinks} (T13357 semantics).
 *   - `wikilinks-drift`     — expected edges (derived from the current
 *                             provenance columns) missing from `docs_wikilinks`.
 *                             Repair is a full {@link rebuildDocsWikilinks}.
 *   - `legacy-store-present`— `.cleo/attachments/index.db`,
 *                             `.cleo/docs-publications.json` and/or
 *                             `.cleo/attachments/sha256/` still on disk.
 *   - `legacy-blob-coverage`— content-bearing rows whose sha256 has NO
 *                             counterpart in the blob store
 *                             (`.cleo/blobs/blobs/`). This is the T13362 AC2
 *                             deletion pre-check: the legacy byte tree may
 *                             only be deleted once this diagnostic is clean
 *                             (severity `error` while any are missing).
 *                             Repair (`backfill-blob-bytes`, T13653): locate
 *                             the bytes in the legacy `.cleo/attachments/`
 *                             tree or a live keep-link, SHA-256-verify them
 *                             against the row's recorded hash, and mirror
 *                             them into the blob store. Hash-verified and
 *                             idempotent — never writes unverified bytes,
 *                             skips shas already in the store. Runs under
 *                             the normal `--apply`, or focused via
 *                             `--repair` (backfill only).
 *   - `stale-drafts`        — slugged docs still `draft` after
 *                             `--older-than-days` (default 30).
 *   - `conduit-history-gaps`— adopted docs whose `conduit_attachment_versions`
 *                             row set is incomplete: updates written before
 *                             the conduit adoption recorded no conduit rows,
 *                             so a doc at docVersion N can hold fewer rows.
 *                             Repair (`backfill-conduit-versions`, T13727)
 *                             reconstructs the missing rows from the honest
 *                             pre-adoption sources (the docs-versioning
 *                             audit log + the surviving registry/blob bytes)
 *                             and inserts them through the canonical
 *                             accessor. Runs under `--apply`; `--repair`
 *                             stays the T13653 blob-backfill-only mode. A
 *                             doc whose remaining positions are
 *                             unrecoverable stays listed at `info` level —
 *                             visibility only, no invented repair (T13843).
 *   - `returned-text`       — a doc that went back to an earlier text while its
 *                             name stayed on the row of the later one (T16705).
 *                             Repair moves name, owners and links to the row of
 *                             the current text; the other stays as a version.
 *   - `publication-ledger-drift` — `docs_publications` rows whose mirror is not
 *                             in sync (T14117): the file is gone (`deleted`;
 *                             outside the project root this is a dead
 *                             worktree) or differs from the store head
 *                             (`modified`). Repair (`prune-publication`) deletes
 *                             a `deleted` row only when the mirror is provably
 *                             gone and its blob is still held by an attachments
 *                             row or by a live ledger row. The ledger syncs
 *                             across devices, so an absolute path or one outside
 *                             both this root and this device's worktrees root is
 *                             `report-only`, and a relative path still tracked by
 *                             HEAD or the default branch (another branch checked
 *                             out) is kept. A path in a removed worktree of this
 *                             device is gone. Each pruned row is appended in
 *                             full to {@link DOCS_DOCTOR_LEDGER_PRUNE_AUDIT_FILE}
 *                             first, so it can be re-inserted. `modified` rows
 *                             and unprotected `deleted` rows get a plan-only
 *                             entry (republish, or ingest the edit) — the
 *                             doctor never picks which side of a drift wins.
 *                             Conduit doc history protects a blob as blob GC
 *                             does. Repair (`archive-publication`, T14632): a
 *                             provably gone row that is the only reference to
 *                             its blob, whose (ownerId, blobName) stream another
 *                             row publishes in sync as the head of exactly one
 *                             ADOPTED doc (two docs with that head are ambiguous
 *                             and refused, T14634), has its hash-verified bytes
 *                             imported as a prior conduit version of that doc
 *                             (origin {@link DOCS_DOCTOR_ARCHIVE_ORIGIN}, created
 *                             at the row's `publishedAt`, head untouched) and
 *                             audited once the import commits; the next run
 *                             then prunes the row. An unadopted doc keeps
 *                             `republish-or-prune` and names `cleo docs migrate`.
 *   - `reverted-section`    — a section of the current version whose text an
 *                             earlier version had replaced (T16725): an update
 *                             after a sync could put an older text back. A
 *                             restore on purpose looks the same, so it is
 *                             `info` and has no repair; both texts are in the
 *                             version history (`cleo docs versions <slug>`).
 *
 * SAFETY: `apply: true` (or `repair: true`) REFUSES to run without a backup receipt
 * ({@link DocsDoctorOptions.backupReceiptPath}) whose mtime is at most
 * {@link DOCS_DOCTOR_BACKUP_MAX_AGE_MS} old. The dispatch layer creates the
 * backup itself (same `createBackup` as `cleo backup add`) and passes the
 * receipt path automatically; a dry run needs no receipt.
 *
 * The module never logs to console — every outcome flows through the
 * returned report.
 *
 * @task T13447 (Epic T13340 / Saga T13339)
 * @see docs-update.ts — audit-log version semantics (version = revisions + 1)
 * @see derive-links.ts — topics/related_tasks derivation (T13357)
 * @see wikilinks.ts — derived edge table + rebuild (T11826)
 */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getCleoWorktreesRoot } from '@cleocode/paths';
import { eq } from 'drizzle-orm';
import { gitDefaultBranchRefs, gitRefHasPath, gitToplevel } from '../git/work-tree.js';
import { pushWarning } from '../output.js';
import { resolveCleoDir } from '../paths.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import {
  backfillBlobStoreBytes,
  blobContentExists,
  readVerifiedBlobBytes,
  resolveLegacyByteSource,
} from '../store/blob-keep.js';
import {
  importMigratedConduitVersion,
  listConduitHistorySha256Set,
  mirrorConduitDocMeta,
  resolveConduitDocUid,
  withConduitDocWriteTransaction,
} from '../store/conduit-doc-history.js';
import { docsWikilinks } from '../store/schema/attachments.js';
import { getDb } from '../store/sqlite.js';
import { docsAttachments } from '../store/tasks-schema.js';
import {
  applyConduitHistoryBackfill,
  type ConduitDocBackfillPlan,
  planConduitHistoryBackfill,
} from './conduit-history-backfill.js';
import {
  type DerivedDocLinks,
  deriveDocLinks,
  isScannableTextMime,
  linksJsonOrNull,
} from './derive-links.js';
import type { DocsDriftItem, DocsPublicationRecord } from './docs-ops.js';
import { DOCS_VERSIONING_AUDIT_FILE } from './docs-update.js';
import { assertCheckoutOfProject } from './modernize/guard.js';
import { deleteDocsPublication, readDocsPublications } from './publications-store.js';
import { findReturnedDocs, type ReturnedDoc, settleReturnedDoc } from './returned-row.js';
import { findRevertedSections } from './reverted-sections.js';
import type { DocRef } from './slug-rename.js';
import { readDerivedDocWikilinks, rebuildDocsWikilinks, type WikilinkEdge } from './wikilinks.js';

/**
 * Maximum age of the backup receipt accepted before an `apply` run.
 *
 * A receipt older than this is treated as stale: the operator (or the
 * dispatch layer) must create a fresh backup before repairs proceed.
 *
 * @task T13447
 */
export const DOCS_DOCTOR_BACKUP_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * Default age threshold for the `stale-drafts` diagnostic (days).
 *
 * @task T13447
 */
export const DOCS_DOCTOR_DEFAULT_OLDER_THAN_DAYS = 30;

/**
 * Per-diagnostic detail cap — the report stays readable on stores with
 * hundreds of offenders; the full count is always reported.
 *
 * @task T13447
 */
export const DOCS_DOCTOR_MAX_DETAIL_ITEMS = 50;

/**
 * Project-relative audit log the ledger prune appends each deleted
 * `docs_publications` row to (one JSON line per row, written before the
 * delete), so a pruned row can be restored with `upsertDocsPublication`.
 *
 * @task T14117
 */
export const DOCS_DOCTOR_LEDGER_PRUNE_AUDIT_FILE = '.cleo/audit/docs-publications-prune.jsonl';

/**
 * `conduit_attachment_versions.origin` of a version the `archive-publication`
 * repair imports from a gone ledger row's blob, so it never poses as a native,
 * migrated or backfilled row.
 *
 * @task T14632
 */
export const DOCS_DOCTOR_ARCHIVE_ORIGIN = 'archived-publication';

/**
 * Project-relative audit log each mutating run (`--apply`/`--repair`)
 * appends one line to, naming its pre-repair backup in `backupReceiptPath`,
 * so the backup byte cap keeps that rollback point (T14278).
 *
 * @task T14278
 */
export const DOCS_DOCTOR_REPAIR_AUDIT_FILE = '.cleo/audit/docs-doctor-repairs.jsonl';

/**
 * The diagnostic classes {@link runDocsDoctor} checks for.
 *
 * @task T13447
 */
export type DocsDoctorDiagnosticKind =
  | 'dangling-pointers'
  | 'doc-version-skew'
  | 'empty-provenance'
  | 'wikilinks-drift'
  | 'legacy-store-present'
  | 'legacy-blob-coverage'
  | 'stale-drafts'
  | 'conduit-history-gaps'
  | 'publication-ledger-drift'
  /** T16705: a doc named by the row of a text it no longer has. */
  | 'returned-text'
  /** T14336: a doc `docs migrate` cannot move off the pre-T14332 identity. */
  | 'old-identity-stuck'
  /** T16725: a section whose current text an earlier version had replaced. */
  | 'reverted-section';

/**
 * One diagnostic class in the report: severity, total offender count, and a
 * capped detail list.
 *
 * @task T13447
 */
export interface DocsDoctorDiagnostic {
  /** Which check produced this entry. */
  readonly kind: DocsDoctorDiagnosticKind;
  /** `error` blocks nothing but should be fixed; `info` is observational. */
  readonly severity: 'info' | 'warn' | 'error';
  /** Total offenders found (may exceed `items.length`). */
  readonly count: number;
  /** Docs this check could not read in full, when there are any (T16725). */
  readonly notFullyRead?: number;
  /** Capped per-item detail (see {@link DOCS_DOCTOR_MAX_DETAIL_ITEMS}). */
  readonly items: ReadonlyArray<Record<string, unknown>>;
  /** True when `count` exceeded the detail cap. */
  readonly truncated: boolean;
}

/**
 * The diagnostic classes that carry a repair, accepted by
 * {@link DocsDoctorOptions.only} to scope a run to some of them (T14174).
 *
 * @task T14174
 */
export const DOCS_DOCTOR_REPAIR_CLASSES = [
  'dangling-pointers',
  'doc-version-skew',
  'empty-provenance',
  'wikilinks-drift',
  'legacy-blob-coverage',
  'conduit-history-gaps',
  'publication-ledger-drift',
  'returned-text',
] as const satisfies readonly DocsDoctorDiagnosticKind[];

/**
 * A diagnostic class that carries a repair.
 *
 * @task T14174
 */
export type DocsDoctorRepairClass = (typeof DOCS_DOCTOR_REPAIR_CLASSES)[number];

/** Whether a diagnostic kind carries a repair (T14174). @internal */
function isRepairClass(kind: DocsDoctorDiagnosticKind): kind is DocsDoctorRepairClass {
  return (DOCS_DOCTOR_REPAIR_CLASSES as readonly string[]).includes(kind);
}

/**
 * One planned or executed repair step.
 *
 * @task T13447
 */
export interface DocsDoctorRepairAction {
  /** Diagnostic class this repair addresses. */
  readonly kind: DocsDoctorDiagnosticKind;
  /** Machine-readable action verb (e.g. `set-doc-version`). */
  readonly action: string;
  /** False on a dry run (the action is a plan, not a write). */
  readonly applied: boolean;
  /** Doc slug the action touched, when row-scoped. */
  readonly slug?: string;
  /** Attachment id the action touched, when row-scoped. */
  readonly attachmentId?: string;
  /** Human-readable detail (old→new values, derived counts, …). */
  readonly detail: string;
}

/**
 * Structured outcome of a {@link runDocsDoctor} run.
 *
 * @task T13447
 */
export interface DocsDoctorReport {
  /** True when repairs were written (`opts.apply === true`). */
  readonly applied: boolean;
  /** Age threshold used for the `stale-drafts` check. */
  readonly olderThanDays: number;
  /** Backup receipt that authorised this run (null on dry runs). */
  readonly backupReceiptPath: string | null;
  /** All diagnostics, in declaration order. */
  readonly diagnostics: readonly DocsDoctorDiagnostic[];
  /** Repair plan (dry run) or executed repairs (apply). */
  readonly repairs: readonly DocsDoctorRepairAction[];
  /**
   * Repairs per class: `planned` lists every repair entry of the class,
   * `applied` the ones written (0 on a dry run) (T14174).
   */
  readonly repairCounts: Readonly<
    Partial<Record<DocsDoctorRepairClass, { readonly planned: number; readonly applied: number }>>
  >;
  /** The classes this run was scoped to, or null for every class (T14174). */
  readonly only: readonly DocsDoctorRepairClass[] | null;
  /** One-line human summary. */
  readonly summary: string;
}

/**
 * Options accepted by {@link runDocsDoctor}.
 *
 * @task T13447
 */
export interface DocsDoctorOptions {
  /**
   * Execute repairs instead of producing a dry-run plan. Requires
   * {@link backupReceiptPath} — see the module docblock for the safety rule.
   */
  readonly apply?: boolean;
  /**
   * Execute ONLY the legacy-blob-coverage backfill (T13653): mirror
   * hash-verified legacy bytes into the blob store so unmigrated docs become
   * readable again. Subject to the same backup-receipt gate as
   * {@link apply}; ignored on dry runs.
   */
  readonly repair?: boolean;
  /** Age threshold (days) for the `stale-drafts` diagnostic. Default 30. */
  readonly olderThanDays?: number;
  /**
   * Scope the run to these repair classes ({@link DOCS_DOCTOR_REPAIR_CLASSES})
   * (T14174): only their repairs are planned and, under {@link apply},
   * written; every other class is left untouched. Diagnostics still report
   * every class; the CLI shows the named ones and what it left out (T16741). An unknown name is refused with `E_DOCS_DOCTOR_UNKNOWN_CLASS`.
   * The wikilinks rebuild also runs for `empty-provenance`, since a provenance
   * backfill changes the derived edges. Cannot be combined with {@link repair}.
   */
  readonly only?: readonly string[];
  /**
   * Path to a backup artifact created within the last
   * {@link DOCS_DOCTOR_BACKUP_MAX_AGE_MS} milliseconds (checked via mtime).
   * Required when {@link apply} is true.
   */
  readonly backupReceiptPath?: string;
  /**
   * Where the published mirrors are read and git is asked (T14188): the
   * invoking checkout, so a run from a CLEO worktree compares the store
   * against that worktree's docs/. The store, ledger and backups stay at the
   * project root. Default: the project root.
   */
  readonly checkoutRoot?: string;
  /**
   * Archive the only-held blob of the gone ledger rows at `publishedPath` into
   * the doc `slug` (T14651). A merged or deleted mirror (`cleo docs modernize`)
   * leaves no in-sync sibling row to find the doc by, so the caller names it.
   * The row must be proven gone, as for every ledger repair; the import is
   * additive and the next run prunes the row. The doc may belong to another
   * owner than the row (a merge folds one doc's mirror into another's), but
   * it gets the automatic target's lifecycle rules: an alias resolves to the
   * doc's live slug, a superseded doc is refused (naming its successor), and
   * a slug that names no doc is refused as such. Needs the
   * `publication-ledger-drift` class in scope; refused with {@link repair}.
   */
  readonly archiveInto?: DocsDoctorArchiveInto;
}

/**
 * A caller-named archive target for one ledger path (T14651).
 */
export interface DocsDoctorArchiveInto {
  /** The `docs_publications.published_path` of the row(s), exactly as stored. */
  readonly publishedPath: string;
  /**
   * The adopted doc the blob becomes a prior version of: its live slug or an
   * alias, of any owner (not necessarily the row's).
   */
  readonly slug: string;
}

/**
 * The `cleo docs doctor` invocation that archives the only-held blob of the
 * ledger row at `publishedPath` into `slug` (T14651). A placeholder `slug`
 * (such as `SLUG`, never one in angle brackets, which a shell reads as a
 * redirect) is printed as given.
 *
 * @param publishedPath - The row's published path, as stored.
 * @param slug - The archive target doc.
 * @returns The command, with the path shell-quoted when it needs it.
 */
export function docsDoctorArchiveCommand(publishedPath: string, slug: string): string {
  const quoted = /^[\w./-]+$/.test(publishedPath)
    ? publishedPath
    : `'${publishedPath.replace(/'/g, "'\\''")}'`;
  return `cleo docs doctor --only publication-ledger-drift --apply --publication ${quoted} --archive-into ${slug}`;
}

/**
 * The `cleo docs update` invocation that marks `slug` superseded by
 * `successor` (T14650, T14657): the non-deprecated route (`cleo docs
 * supersede` warns W_DEPRECATED_COMMAND, T11179) that records the same
 * successor link, so the doc leaves the archive-target tie and a later
 * finding can name its successor. Placeholders (such as `DUPLICATE` or
 * `KEPT`, never in angle brackets) are printed as given.
 *
 * @param slug - The doc to mark superseded.
 * @param successor - The doc that replaces it.
 * @returns The command.
 */
export function docsSupersedeCommand(slug: string, successor: string): string {
  return `cleo docs update ${slug} --status superseded --superseded-by ${successor}`;
}

/**
 * Discriminated outcome of {@link runDocsDoctor}.
 *
 * The failure arm covers the backup-gate refusals
 * (`E_DOCS_DOCTOR_BACKUP_REQUIRED` / `E_DOCS_DOCTOR_BACKUP_STALE`); the
 * dispatch layer maps it onto a LAFS error envelope.
 *
 * @task T13447
 */
export type RunDocsDoctorResult =
  | { readonly ok: true; readonly report: DocsDoctorReport }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

/** Shape of a docs-versioning audit line (mirrors docs-update.ts). */
interface AuditLine {
  readonly op?: string;
  readonly slug?: string;
  readonly revisions?: readonly unknown[];
}

/** Narrow view of an attachments row used by the checks. */
interface DoctorRow {
  readonly id: string;
  readonly sha256: string;
  readonly slug: string | null;
  readonly attachmentJson: string;
  readonly lifecycleStatus: string;
  readonly docVersion: number;
  readonly createdAt: string;
  readonly topics: string | null;
  readonly relatedTasks: string | null;
  readonly supersedes: string | null;
  readonly supersededBy: string | null;
}

/** Parsed `local-file` attachment payload. */
interface LocalFilePayload {
  readonly kind: 'local-file';
  readonly path: string;
  readonly mime?: string;
  readonly labels?: readonly string[];
}

/**
 * Parse a row's `attachment_json` defensively. Malformed JSON yields null —
 * such rows are skipped by kind-scoped checks rather than failing the run.
 *
 * @internal
 */
function parseAttachmentJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** Narrow a parsed payload to the `local-file` shape. @internal */
function asLocalFile(payload: Record<string, unknown>): LocalFilePayload | null {
  if (payload['kind'] !== 'local-file') return null;
  const path = payload['path'];
  if (typeof path !== 'string' || path.length === 0) return null;
  const mime = payload['mime'];
  const labels = payload['labels'];
  return {
    kind: 'local-file',
    path,
    ...(typeof mime === 'string' ? { mime } : {}),
    ...(Array.isArray(labels)
      ? { labels: labels.filter((l): l is string => typeof l === 'string') }
      : {}),
  };
}

/**
 * A `blob`-kind payload carrying a legacy `path` field.
 *
 * Historical write paths recorded the source file on blob payloads; the
 * current {@link BlobAttachment} contract has no `path` (content lives
 * content-addressed under `.cleo/attachments/sha256/`). Rows whose legacy
 * `path` went stale dangle even though the bytes are retrievable by sha256.
 */
interface BlobWithPathPayload {
  readonly kind: 'blob';
  readonly path: string;
}

/**
 * Narrow a parsed payload to the legacy `blob`-with-`path` shape. The current
 * contract never writes `path` on a blob payload, so any hit is legacy data.
 * @internal
 */
function asBlobWithPath(payload: Record<string, unknown>): BlobWithPathPayload | null {
  if (payload['kind'] !== 'blob') return null;
  const path = payload['path'];
  if (typeof path !== 'string' || path.length === 0) return null;
  return { kind: 'blob', path };
}

/**
 * True when the row's content is retrievable from the content-addressed blob
 * store right now (primary file or a live keep-link). Read-only — safe in a
 * dry-run planning pass.
 * @internal
 */
function blobRowContentAlive(
  row: DoctorRow,
  payload: Record<string, unknown>,
  projectRoot: string,
): boolean {
  const mimeRaw = payload['mime'];
  const mime = typeof mimeRaw === 'string' ? mimeRaw : 'application/octet-stream';
  return blobContentExists(resolveCleoDir(projectRoot), row.sha256, mime);
}

/**
 * True when the blob store's file for `sha256` exists AND re-hashes to the
 * recorded sha (T13654). A truncated or corrupted file at the content
 * address — e.g. left by an interrupted write that predated tmp-then-rename —
 * returns false so the coverage check treats the doc as unmigrated and the
 * backfill replaces it from verified source bytes.
 *
 * @internal
 */
async function blobStoreFileVerified(cleoDir: string, sha256: string): Promise<boolean> {
  try {
    const bytes = await readFile(join(cleoDir, 'blobs', 'blobs', sha256));
    return createHash('sha256').update(bytes).digest('hex') === sha256;
  } catch {
    return false;
  }
}

/**
 * True when `absPath` points inside a worktree or temp directory:
 * the canonical CLEO worktrees root, a `.claude/worktrees/` agent spawn, or
 * the OS temp dir. Such paths are ephemeral — a `local-file` pointer into
 * them dangles as soon as the worktree is cleaned up.
 *
 * @internal
 */
function isWorktreeOrTmpPath(absPath: string): 'worktree' | 'tmp' | null {
  const worktreesRoot = getCleoWorktreesRoot();
  if (absPath === worktreesRoot || absPath.startsWith(`${worktreesRoot}${sep}`)) {
    return 'worktree';
  }
  if (absPath.includes(`${sep}.claude${sep}worktrees${sep}`)) return 'worktree';
  const tmp = tmpdir();
  if (absPath.startsWith(`${tmp}${sep}`) || absPath.startsWith(`${sep}tmp${sep}`)) return 'tmp';
  return null;
}

/**
 * Sum the audit-log revisions per slug: the expected `docVersion` for a
 * slug is `1 + total revisions`. (The `version` a docs update reports comes
 * from the version DAG since T14288; this audit-log reading only checks the
 * registry row's counter.)
 *
 * @internal
 */
function readAuditRevisionCounts(projectRoot: string): Map<string, number> {
  const counts = new Map<string, number>();
  let raw: string;
  try {
    raw = readFileSync(join(projectRoot, DOCS_VERSIONING_AUDIT_FILE), 'utf-8');
  } catch {
    return counts;
  }
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let entry: AuditLine;
    try {
      entry = JSON.parse(line) as AuditLine;
    } catch {
      continue;
    }
    if (entry.op !== 'docs.update' || typeof entry.slug !== 'string') continue;
    const revisions = Array.isArray(entry.revisions) ? entry.revisions.length : 0;
    counts.set(entry.slug, (counts.get(entry.slug) ?? 0) + revisions);
  }
  return counts;
}

/** True when a JSON-array TEXT column is NULL, empty, or `'[]'`. @internal */
function isEmptyJsonArray(raw: string | null): boolean {
  if (raw === null || raw.trim().length === 0) return true;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

/**
 * Refuse an apply run without a fresh backup receipt.
 *
 * @internal
 */
function checkBackupReceipt(
  receiptPath: string | undefined,
): { code: string; message: string } | null {
  if (receiptPath === undefined || receiptPath.length === 0) {
    return {
      // @sync-invariant none:input-shape a precondition refusal before any repair write; nothing was written
      code: 'E_DOCS_DOCTOR_BACKUP_REQUIRED',
      message:
        'docs doctor --apply requires a backup receipt created within the last ' +
        `${DOCS_DOCTOR_BACKUP_MAX_AGE_MS / 60000} minutes — run \`cleo backup add\` first ` +
        '(the CLI does this automatically)',
    };
  }
  let mtimeMs: number;
  try {
    mtimeMs = statSync(receiptPath).mtimeMs;
  } catch {
    return {
      // @sync-invariant none:input-shape a precondition refusal before any repair write; nothing was written
      code: 'E_DOCS_DOCTOR_BACKUP_REQUIRED',
      message: `backup receipt not found: ${receiptPath}`,
    };
  }
  if (Date.now() - mtimeMs > DOCS_DOCTOR_BACKUP_MAX_AGE_MS) {
    return {
      // @sync-invariant none:input-shape a precondition refusal before any repair write; nothing was written
      code: 'E_DOCS_DOCTOR_BACKUP_STALE',
      message:
        `backup receipt is older than ${DOCS_DOCTOR_BACKUP_MAX_AGE_MS / 60000} minutes: ` +
        `${receiptPath} — create a fresh backup (\`cleo backup add\`) before applying repairs`,
    };
  }
  return null;
}

/**
 * Fetch a row's decoded UTF-8 content when it is a scannable text doc.
 *
 * Blob rows read through the AttachmentStore; `llms-txt` rows carry inline
 * content. Returns null for binary kinds or unreadable blobs.
 *
 * @internal
 */
async function fetchRowContent(
  row: DoctorRow,
  payload: Record<string, unknown> | null,
  projectRoot: string,
): Promise<string | null> {
  if (!payload) return null;
  const kind = payload['kind'];
  if (kind === 'llms-txt') {
    const content = payload['content'];
    return typeof content === 'string' ? content : null;
  }
  if (kind !== 'blob') return null;
  const mime = payload['mime'];
  if (!isScannableTextMime(typeof mime === 'string' ? mime : undefined)) return null;
  const store = createAttachmentStore();
  try {
    const result = await store.get(row.sha256, projectRoot);
    return result ? result.bytes.toString('utf-8') : null;
  } catch {
    return null;
  }
}

/** One empty-provenance backfill candidate with its derived links. */
interface BackfillCandidate {
  readonly row: DoctorRow;
  readonly content: string;
  readonly labels: readonly string[] | undefined;
  readonly derived: DerivedDocLinks;
}

/**
 * One legacy-blob-coverage backfill candidate (T13653): a content-bearing
 * sha missing from the blob store, with the resolved on-disk source of its
 * legacy bytes (or null when no legacy source exists).
 */
interface BackfillBlobSource {
  readonly sha256: string;
  readonly slug: string | null;
  /** Absolute path of the verified legacy byte source, or null. */
  readonly sourcePath: string | null;
}

/** Inputs for the dangling-pointers repairs. */
interface DanglingScan {
  /** Rows whose missing local-file target gets archived. */
  readonly archivable: ReadonlyArray<{ row: DoctorRow; path: string }>;
  /** Blob rows with a stale legacy `path` whose content is alive in the store. */
  readonly clearable: ReadonlyArray<{
    row: DoctorRow;
    path: string;
    payload: Record<string, unknown>;
  }>;
}

/** Result of one full diagnostic scan over the current store state. */
interface DoctorScan {
  readonly diagnostics: DocsDoctorDiagnostic[];
  readonly dangling: DanglingScan;
  readonly skewed: ReadonlyArray<{ row: DoctorRow; expected: number }>;
  readonly backfillable: readonly BackfillCandidate[];
  /** legacy-blob-coverage backfill candidates with resolved byte sources. */
  readonly blobBackfillable: readonly BackfillBlobSource[];
  /** Edges expected from the CURRENT columns but absent from docs_wikilinks. */
  readonly missingEdges: readonly WikilinkEdge[];
  /**
   * Whether an apply run must rebuild docs_wikilinks: either drift already
   * exists, or a provenance backfill will change the derived edge set (T13561).
   */
  readonly needsWikilinksRebuild: boolean;
  /** T13727 — per-doc conduit-history backfill plans (one per adopted doc). */
  readonly conduitBackfill: readonly ConduitDocBackfillPlan[];
  /** T14117 — ledger rows out of sync with their mirror, with planned repairs. */
  readonly ledger: readonly LedgerFinding[];
  /** Docs named by the row of a text they no longer have (T16705). */
  readonly returned: readonly ReturnedDoc[];
}

/**
 * One `docs_publications` row that is not in sync with its mirror (T14117).
 *
 * `prunable` rows are deleted on `--apply`; every other finding is plan-only.
 */
interface LedgerFinding {
  readonly record: DocsPublicationRecord;
  readonly drift: 'deleted' | 'modified';
  /** True when the published path resolves outside the project root. */
  readonly outsideRoot: boolean;
  /** `prune-publication` / `archive-publication` (applied) or a plan-only verb. */
  readonly action:
    | 'prune-publication'
    | 'archive-publication'
    | 'republish'
    | 'reconcile-edit'
    | 'republish-or-prune'
    | 'report-only';
  readonly prunable: boolean;
  readonly detail: string;
  /** Set on an `archive-publication` finding: the version `--apply` imports (T14632). */
  readonly archive?: LedgerArchive;
}

/**
 * A ledger row's blob, to be imported as a prior conduit version of an
 * adopted doc (T14632): the doc whose stream another row publishes in sync
 * (doctor), or the doc a merged or deleted mirror went into (modernize, T14631).
 */
export interface LedgerArchive {
  /** Conduit identity of the adopted doc. */
  readonly docUid: string;
  /** Slug of that doc. */
  readonly slug: string;
  /** The row's blob. */
  readonly sha256: string;
  /** Byte length of the verified blob. */
  readonly sizeBytes: number;
  /** Whitespace-separated word count of the blob. */
  readonly tokens: number;
}

/**
 * Every blob sha a ledger row's blob may rely on besides the ledger: the
 * `docs_attachments` rows and the conduit doc history (blob GC keeps what it
 * names, T14632). A ledger row whose blob is in neither set, and named by no
 * other surviving ledger row, is the blob's last reference.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param attachmentShas - The `docs_attachments` shas when already loaded.
 * @returns The protecting shas. An unreadable conduit history protects
 *   nothing more (fewer removals, never more).
 */
export async function readBlobHolderShas(
  projectRoot: string,
  attachmentShas?: ReadonlySet<string>,
): Promise<Set<string>> {
  let held = attachmentShas;
  if (held === undefined) {
    const db = await getDb(projectRoot);
    const rows = await db.select({ sha256: docsAttachments.sha256 }).from(docsAttachments).all();
    held = new Set(rows.map((r) => r.sha256));
  }
  const conduitShas = await listConduitHistorySha256Set(projectRoot).catch(() => new Set<string>());
  return new Set([...held, ...conduitShas]);
}

/**
 * Build the archive of a blob into the doc `slug` (T14632): `'unadopted'`
 * when the doc has no conduit history yet, `null` when its bytes do not
 * re-hash to `sha256` from any local source.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param slug - The doc the blob becomes a prior version of.
 * @param sha256 - The blob.
 * @returns The archive, or why there is none.
 */
export async function buildLedgerArchive(
  projectRoot: string,
  slug: string,
  sha256: string,
): Promise<LedgerArchive | 'unadopted' | null> {
  const docUid = await resolveConduitDocUid(projectRoot, slug).catch(() => null);
  if (docUid === null) return 'unadopted';
  const bytes = readVerifiedBlobBytes(resolveCleoDir(projectRoot), sha256);
  if (bytes === null) return null;
  return {
    docUid,
    slug,
    sha256,
    sizeBytes: bytes.length,
    tokens: bytes
      .toString('utf-8')
      .split(/\s+/)
      .filter((w) => w.length > 0).length,
  };
}

/**
 * Import a ledger row's blob as a prior conduit version of its archive doc
 * (origin {@link DOCS_DOCTOR_ARCHIVE_ORIGIN}, created at the row's
 * `publishedAt`, head untouched), so the blob stays reachable once the row
 * goes (T14632). Additive: no row is lost.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param record - The ledger row whose blob is archived.
 * @param archive - From {@link buildLedgerArchive}.
 * @param author - The writer's agent id and the version's change summary.
 */
export async function importLedgerArchive(
  projectRoot: string,
  record: DocsPublicationRecord,
  archive: LedgerArchive,
  author: { readonly agentId: string; readonly changeSummary: string },
): Promise<void> {
  await withConduitDocWriteTransaction(projectRoot, async () => {
    await importMigratedConduitVersion(projectRoot, {
      attachmentUid: archive.docUid,
      parentVersionUid: null,
      authorAgentId: author.agentId,
      storageKey: `sha256:${archive.sha256}`,
      contentHash: archive.sha256,
      sizeBytes: archive.sizeBytes,
      tokens: archive.tokens,
      versionNumber: 0,
      createdAt: record.publishedAt,
      changeSummary: author.changeSummary,
      slug: archive.slug,
      origin: DOCS_DOCTOR_ARCHIVE_ORIGIN,
    });
  });
}

/**
 * Where a gone row's only-held blob could be archived (T14632): an adopted
 * doc, a doc with no conduit history yet, or nowhere provable.
 */
type ArchiveTarget =
  | { readonly kind: 'adopted'; readonly archive: LedgerArchive }
  | { readonly kind: 'unadopted'; readonly slug: string }
  | { readonly kind: 'ambiguous'; readonly slugs: readonly string[] }
  | { readonly kind: 'no-bytes'; readonly slug: string }
  | { readonly kind: 'unknown'; readonly slug: string }
  | { readonly kind: 'superseded'; readonly slug: string; readonly successor: string | null }
  | null;

/**
 * Decide whether a missing mirror is provably gone, not merely absent from
 * this device or this checkout (T14117 review). `docs_publications` syncs
 * across devices, so a prune here deletes the row everywhere:
 *
 * - an absolute path, or one outside both this project root and this
 *   device's CLEO worktrees root, belongs to another device or checkout and
 *   is never proven gone;
 * - a path inside this device's worktrees root whose worktree directory no
 *   longer exists is gone;
 * - otherwise the path must be absent from `HEAD` and from the default
 *   branch (local and `origin/`) of the checkout that holds it, so a file
 *   missing only because another branch is checked out is kept. When git
 *   cannot answer, the row is not proven gone.
 *
 * @internal
 */
function provePublicationGone(
  projectRoot: string,
  publishedPath: string,
  absPath: string,
): { readonly gone: boolean; readonly reason: string } {
  if (isAbsolute(publishedPath)) {
    return {
      gone: false,
      reason: 'its path is absolute (published from another device or checkout)',
    };
  }
  const relToRoot = relative(projectRoot, absPath);
  const insideRoot = !relToRoot.startsWith('..') && !isAbsolute(relToRoot);
  // `base` is the existing directory the path sits under; git paths are taken
  // relative to it through its realpath, since gitToplevel() canonicalises
  // (macOS /var → /private/var would otherwise yield a bogus `../..` path).
  let base = projectRoot;
  if (!insideRoot) {
    const worktreesRoot = getCleoWorktreesRoot();
    const relToWorktrees = relative(worktreesRoot, absPath);
    if (relToWorktrees.startsWith('..') || isAbsolute(relToWorktrees)) {
      return {
        gone: false,
        reason:
          "it is outside this project root and this device's worktrees root (another device's path)",
      };
    }
    const [projectHash, worktreeName] = relToWorktrees.split(sep);
    if (projectHash === undefined || worktreeName === undefined) {
      return { gone: false, reason: 'it does not name a worktree' };
    }
    const worktreeDir = join(worktreesRoot, projectHash, worktreeName);
    if (!existsSync(worktreeDir)) {
      return { gone: true, reason: `its worktree ${worktreeDir} no longer exists` };
    }
    base = worktreeDir;
  }
  const toplevel = gitToplevel(base);
  if (toplevel === null)
    return { gone: false, reason: 'git cannot read the checkout that holds it' };
  const relPath = join(relative(toplevel, realpathSync(base)), relative(base, absPath))
    .split(sep)
    .join('/');
  const defaults = gitDefaultBranchRefs(toplevel);
  for (const ref of ['HEAD', ...defaults]) {
    const has = gitRefHasPath(toplevel, ref, relPath);
    if (has === true) return { gone: false, reason: `${ref} still tracks it` };
    if (has === null && ref === 'HEAD') return { gone: false, reason: 'git cannot read HEAD' };
  }
  return {
    gone: true,
    reason: `absent from ${['HEAD', ...defaults].join(', ')}`,
  };
}

/**
 * Classify every non-in-sync `docs_publications` row and plan its repair
 * (T14117). Reuses {@link statusDocs} for the drift classification so the
 * doctor and `cleo docs status` can never disagree.
 *
 * A `deleted` row is prunable only when its blob stays protected without it:
 * some attachments row holds the sha, the conduit doc history names it (blob
 * GC keeps those, T14632), or another ledger row naming the same sha is not
 * itself `deleted`. A gone row that is the only reference to its blob is
 * planned `archive-publication` when {@link scanPublicationLedger}'s archive
 * target resolves to an adopted doc (T14632).
 *
 * @internal
 */
async function scanPublicationLedger(
  projectRoot: string,
  rows: readonly DoctorRow[],
  checkoutRoot: string,
  named?: DocsDoctorArchiveInto,
): Promise<LedgerFinding[]> {
  const ledger = await readDocsPublications(projectRoot);
  if (ledger.length === 0) return [];
  const { resolvePublishedMirror, statusDocs } = await import('./docs-ops.js');
  const status = await statusDocs({ projectRoot, checkoutRoot });
  const key = (r: Pick<DocsPublicationRecord, 'ownerId' | 'blobName' | 'publishedPath'>): string =>
    `${r.ownerId}\u0000${r.blobName}\u0000${r.publishedPath}`;
  const recordByKey = new Map(ledger.map((r) => [key(r), r]));
  const attachmentShas = new Set(rows.map((r) => r.sha256));
  // T14632: blob GC keeps what the conduit doc history names, so the doctor
  // counts it as protection too.
  const holderShas = await readBlobHolderShas(projectRoot, attachmentShas);
  const recordFor = (item: DocsDriftItem): DocsPublicationRecord | undefined =>
    recordByKey.get(key(item));
  // T14504: a drifted row is superseded only when its doc's CANONICAL head
  // (resolved the way slug-rename resolves it: conduit head, else the registry
  // row) is already published at the same path by a newer in-sync row (of any
  // owner, T14108), or never moved past what this row published. The blob manifest
  // sha `status` reports is best-effort (sync and SDK updates move the head
  // without it), so it is never trusted here; a head that does not resolve
  // keeps the row (fail closed).
  const { resolveDocRef, supersessionSlugs } = await import('./slug-rename.js');
  const headByName = async (blobName: string): Promise<string | null> => {
    for (const name of new Set([blobName, blobName.replace(/\.md$/, '')])) {
      const ref = await resolveDocRef(projectRoot, name, { quiet: true }).catch(() => null);
      if (ref) return ref.sha256;
    }
    return null;
  };
  // T14108: a row recorded under an old file name (`tmp-x-readme.md`,
  // `ADR-054-….md`) names no doc, so its doc is found through the attachment
  // that holds the blob it published. A slugged holder resolves to its doc's
  // head. A slugless holder is an old version row whose doc cannot be proven,
  // so only a newer row of the SAME owner may supersede it.
  const holderBySha = new Map(rows.map((r) => [r.sha256, r]));
  type Resolved = {
    readonly head: string;
    readonly byBlob: boolean;
    readonly sameOwnerOnly: boolean;
  };
  const canonicalHead = async (record: DocsPublicationRecord): Promise<Resolved | null> => {
    const named = await headByName(record.blobName);
    if (named !== null) return { head: named, byBlob: false, sameOwnerOnly: false };
    const holder = holderBySha.get(record.lastBlobSha);
    if (!holder) return null;
    if (holder.slug === null)
      return { head: record.lastBlobSha, byBlob: true, sameOwnerOnly: true };
    const ref = await resolveDocRef(projectRoot, holder.slug, { quiet: true }).catch(() => null);
    return ref ? { head: ref.sha256, byBlob: true, sameOwnerOnly: false } : null;
  };
  const isSuperseded = async (record: DocsPublicationRecord): Promise<boolean> => {
    // A newer in-sync row of any owner at the same path counts (T14108): the
    // mirror's bytes, not the owner, decide what the path publishes.
    const newerRows = status.items
      .filter((other) => other.drift === 'in-sync' && other.publishedPath === record.publishedPath)
      .map(recordFor)
      .filter(
        (newer): newer is DocsPublicationRecord =>
          newer !== undefined && newer !== record && newer.publishedAt >= record.publishedAt,
      );
    if (newerRows.length === 0) return false;
    const resolved = await canonicalHead(record);
    if (resolved === null) return false;
    const { head, byBlob, sameOwnerOnly } = resolved;
    if (!byBlob) {
      return head === record.lastBlobSha || newerRows.some((newer) => newer.lastBlobSha === head);
    }
    // Resolved through its blob: the row's doc must never have moved past that
    // blob, and a newer row must be the live publication of a doc that
    // resolves by name (its head is exactly what it published).
    if (head !== record.lastBlobSha) return false;
    for (const newer of newerRows) {
      if (sameOwnerOnly && newer.ownerId !== record.ownerId) continue;
      if ((await headByName(newer.blobName)) === newer.lastBlobSha) return true;
    }
    return false;
  };
  // T14632: a gone row's blob is archived into the doc whose stream it
  // published: another row of the SAME (ownerId, blobName) — one blob-manifest
  // stream — publishes in sync the exact head of exactly one slugged doc. The
  // doc must already be adopted into conduit history; the bytes must re-hash
  // to the row's blob. Anything less is no target (the row keeps its refusal).
  // T14634: every slugged doc's head is resolved, so two docs with
  // byte-identical heads both match and the target is refused as ambiguous
  // (one attachments row per sha could only ever name one of them). A
  // superseded doc is no target, so marking the duplicate superseded
  // (`docsSupersedeCommand`, T14650) resolves the tie. When the only doc
  // holding the head is superseded, the finding names it (T14650).
  type HeadDocs = { live: Set<string>; superseded: Set<string> };
  let slugsByHead: Promise<ReadonlyMap<string, HeadDocs>> | undefined;
  const docsByHead = (): Promise<ReadonlyMap<string, HeadDocs>> => {
    slugsByHead ??= (async () => {
      const bySha = new Map<string, HeadDocs>();
      const live = new Set(
        rows.flatMap((r) => (r.slug && r.lifecycleStatus !== 'superseded' ? [r.slug] : [])),
      );
      for (const slug of new Set(rows.flatMap((r) => (r.slug ? [r.slug] : [])))) {
        const ref = await resolveDocRef(projectRoot, slug, { quiet: true }).catch(() => null);
        if (!ref) continue;
        const docs = bySha.get(ref.sha256) ?? {
          live: new Set<string>(),
          superseded: new Set<string>(),
        };
        (live.has(slug) ? docs.live : docs.superseded).add(slug);
        bySha.set(ref.sha256, docs);
      }
      return bySha;
    })();
    return slugsByHead;
  };
  /** The slug of the doc that replaced `ref`, or null when it has none or it was removed (T16409). */
  const successorOf = async (ref: DocRef): Promise<string | null> => {
    const { supersededBy } = await supersessionSlugs(projectRoot, ref);
    if (supersededBy === null) return null;
    return (await resolveDocRef(projectRoot, supersededBy, { quiet: true }))?.slug ?? null;
  };
  const archiveTarget = async (record: DocsPublicationRecord): Promise<ArchiveTarget> => {
    const slugs = new Set<string>();
    const supersededSlugs = new Set<string>();
    for (const item of status.items) {
      if (item.drift !== 'in-sync') continue;
      const live = recordFor(item);
      if (!live || live === record) continue;
      if (live.ownerId !== record.ownerId || live.blobName !== record.blobName) continue;
      const docs = (await docsByHead()).get(live.lastBlobSha);
      for (const slug of docs?.live ?? []) slugs.add(slug);
      for (const slug of docs?.superseded ?? []) supersededSlugs.add(slug);
    }
    const [slug, ...others] = [...slugs].sort();
    if (slug === undefined) {
      const [gone] = [...supersededSlugs].sort();
      if (gone === undefined) return null;
      const ref = await resolveDocRef(projectRoot, gone, { quiet: true }).catch(() => null);
      const successor = ref ? await successorOf(ref) : null;
      return { kind: 'superseded', slug: gone, successor };
    }
    if (others.length > 0) return { kind: 'ambiguous', slugs: [slug, ...others] };
    return namedTarget(slug, record);
  };
  // T14651: a caller-named doc (a merged or deleted mirror has no sibling
  // row). It gets the automatic path's lifecycle rules: an alias resolves to
  // the doc's live slug, a superseded doc is no target (T14634), and a slug
  // that names no doc is refused as such.
  const namedTarget = async (
    named: string,
    record: DocsPublicationRecord,
  ): Promise<ArchiveTarget> => {
    const ref = await resolveDocRef(projectRoot, named, { quiet: true }).catch(() => null);
    if (ref === null) return { kind: 'unknown', slug: named };
    const slug = ref.slug;
    const supersededBy = await successorOf(ref);
    const lifecycle = ref.meta.lifecycleStatus ?? ref.ownRow.lifecycleStatus;
    if (lifecycle === 'superseded' || supersededBy !== null) {
      return { kind: 'superseded', slug, successor: supersededBy };
    }
    const archive = await buildLedgerArchive(projectRoot, slug, record.lastBlobSha);
    if (archive === 'unadopted') return { kind: 'unadopted', slug };
    return archive === null ? { kind: 'no-bytes', slug } : { kind: 'adopted', archive };
  };
  type Draft = Omit<LedgerFinding, 'action' | 'prunable' | 'detail'> & {
    /** Set when an unheld candidate can be archived instead (T14632). */
    readonly archive?: LedgerArchive;
    readonly shas: ReadonlySet<string>;
    /** A prune candidate; prunable only if every blob it names stays held by a survivor. */
    readonly candidate: boolean;
    /**
     * Plan for a candidate whose blobs a survivor holds / for anything else;
     * `archivable` when its `archive` will be imported (T14632).
     */
    readonly plan: (held: boolean, archivable: boolean) => Pick<LedgerFinding, 'action' | 'detail'>;
  };
  const drafts: Draft[] = [];
  for (const item of status.items) {
    if (item.drift !== 'deleted' && item.drift !== 'modified') continue;
    const record = recordFor(item);
    if (!record) continue;
    const absPath = resolvePublishedMirror(projectRoot, checkoutRoot, record.publishedPath);
    const rel = relative(checkoutRoot, absPath);
    const outsideRoot = rel.startsWith('..') || isAbsolute(rel);
    // The row's own blob AND the manifest head: a prune or archive stays held
    // until a survivor holds both (T14504; T14633 split them in status).
    const shas = new Set([record.lastBlobSha, item.headBlobSha]);
    const blob = record.lastBlobSha.slice(0, 12);
    if (item.drift === 'modified') {
      if (await isSuperseded(record)) {
        drafts.push({
          record,
          drift: 'modified',
          outsideRoot,
          shas,
          candidate: true,
          plan: (held) =>
            held
              ? {
                  action: 'prune-publication',
                  detail: `mirror ${record.publishedPath} is published in sync by a newer ledger row; this row is superseded → delete the ledger row`,
                }
              : {
                  action: 'republish-or-prune',
                  detail: `mirror ${record.publishedPath} is published in sync by a newer ledger row, but this row is the last reference to blob ${blob}… — archive the doc before pruning`,
                },
        });
        continue;
      }
      const storeMoved = item.fileSha === record.lastBlobSha;
      drafts.push({
        record,
        drift: 'modified',
        outsideRoot,
        shas,
        candidate: false,
        plan: () =>
          storeMoved
            ? {
                action: 'republish',
                detail: `mirror ${record.publishedPath} holds the last published blob; the store head moved on — run \`cleo docs publish\``,
              }
            : {
                action: 'reconcile-edit',
                detail: `mirror ${record.publishedPath} was edited outside the store — ingest it with \`cleo docs update\` or republish to overwrite`,
              },
      });
      continue;
    }
    const proof = provePublicationGone(checkoutRoot, record.publishedPath, absPath);
    const mine = named?.publishedPath === record.publishedPath ? named : undefined;
    const target = !proof.gone
      ? null
      : mine
        ? await namedTarget(mine.slug, record)
        : await archiveTarget(record);
    const rerun = mine
      ? `\`${docsDoctorArchiveCommand(record.publishedPath, mine.slug)}\``
      : '`cleo docs doctor --only publication-ledger-drift --apply`';
    drafts.push({
      record,
      drift: 'deleted',
      outsideRoot,
      shas,
      candidate: proof.gone,
      ...(target?.kind === 'adopted' ? { archive: target.archive } : {}),
      plan: (held, archivable) =>
        proof.gone === false
          ? {
              action: 'report-only',
              detail: `mirror ${record.publishedPath} is missing here but ${proof.reason} — not pruned (the ledger syncs across devices)`,
            }
          : held
            ? {
                action: 'prune-publication',
                detail: `mirror ${record.publishedPath} is gone (${proof.reason}); blob ${blob}… stays referenced elsewhere → delete the ledger row`,
              }
            : archivable && target?.kind === 'adopted'
              ? {
                  action: 'archive-publication',
                  detail: `mirror ${record.publishedPath} is gone (${proof.reason}) and this row is the only reference to blob ${blob}… → import it as a prior version of '${target.archive.slug}'; the next run prunes the row`,
                }
              : target?.kind === 'unadopted'
                ? {
                    action: 'republish-or-prune',
                    detail: `mirror ${record.publishedPath} is gone (${proof.reason}) and this row is the only reference to blob ${blob}…; doc '${target.slug}' has no conduit history yet — adopt it with \`cleo docs migrate\`, then ${rerun} archives the blob into it`,
                  }
                : target?.kind === 'ambiguous'
                  ? {
                      action: 'republish-or-prune',
                      detail: `mirror ${record.publishedPath} is gone (${proof.reason}) and this row is the only reference to blob ${blob}…; the archive target is ambiguous: docs ${target.slugs.map((s) => `'${s}'`).join(', ')} share the head its stream publishes — keep the doc the stream belongs to and mark each other one superseded by it with \`${docsSupersedeCommand('DUPLICATE', 'KEPT')}\`, then \`cleo docs doctor --only publication-ledger-drift --apply\` archives the blob into it`,
                    }
                  : target?.kind === 'unknown'
                    ? {
                        action: 'republish-or-prune',
                        detail: `mirror ${record.publishedPath} is gone (${proof.reason}) and this row is the only reference to blob ${blob}…; no doc named '${target.slug}' — name an existing doc with --archive-into (\`cleo docs list\` lists them)`,
                      }
                    : target?.kind === 'superseded'
                      ? {
                          action: 'republish-or-prune',
                          detail: `mirror ${record.publishedPath} is gone (${proof.reason}) and this row is the only reference to blob ${blob}…; doc '${target.slug}' is superseded, so it takes no archive${target.successor ? ` — archive into its successor: \`${docsDoctorArchiveCommand(record.publishedPath, target.successor)}\`` : ` — record the doc that replaced it with \`${docsSupersedeCommand(target.slug, 'SLUG')}\`, then archive into it: \`${docsDoctorArchiveCommand(record.publishedPath, 'SLUG')}\``}`,
                        }
                      : target?.kind === 'no-bytes'
                        ? {
                            action: 'republish-or-prune',
                            detail: `mirror ${record.publishedPath} is gone (${proof.reason}) and this row is the only reference to blob ${blob}…, whose bytes are not in this device's blob store — run ${rerun} on a device that holds them`,
                          }
                        : {
                            action: 'republish-or-prune',
                            detail: `mirror ${record.publishedPath} is gone (${proof.reason}) and this row is the only reference to blob ${blob}… — republish it, or archive the doc before pruning`,
                          },
    });
  }
  // A blob is protected only by an attachments row or by a ledger row that
  // survives this run: two prune candidates never protect each other (T14504),
  // so the last row naming a blob is never deleted and the blob never exposed to GC.
  const candidateRecords = new Set(drafts.filter((d) => d.candidate).map((d) => d.record));
  const survivorShas = new Set(holderShas);
  for (const item of status.items) {
    if (item.drift === 'deleted') continue;
    const record = recordFor(item);
    if (record && !candidateRecords.has(record)) survivorShas.add(record.lastBlobSha);
  }
  return drafts.map(({ shas, candidate, plan, archive, ...finding }) => {
    const held = candidate && [...shas].every((sha) => survivorShas.has(sha));
    // Archive only what still needs a home: the row's own blob unheld, and
    // every other blob it names held by a survivor.
    const archivable =
      !held &&
      archive !== undefined &&
      [...shas].every((sha) => sha === archive.sha256 || survivorShas.has(sha));
    return {
      ...finding,
      ...plan(held, archivable),
      prunable: held,
      ...(archivable ? { archive } : {}),
    };
  });
}

/**
 * Scan the store and compute diagnostics + repair inputs in one pass.
 *
 * The function is pure with respect to the database — it is called twice on
 * an apply run (before repairs, to build the plan; after repairs, so the
 * report's diagnostics reflect POST-repair state, T13560).
 *
 * @internal
 */
async function scanStore(
  projectRoot: string,
  db: Awaited<ReturnType<typeof getDb>>,
  olderThanDays: number,
  checkoutRoot: string,
  archiveInto?: DocsDoctorArchiveInto,
): Promise<DoctorScan> {
  const rows: readonly DoctorRow[] = await db.select().from(docsAttachments).all();
  const payloadById = new Map<string, Record<string, unknown> | null>();
  for (const row of rows) payloadById.set(row.id, parseAttachmentJson(row.attachmentJson));

  // ── dangling-pointers ──────────────────────────────────────────────────────
  const danglingItems: Record<string, unknown>[] = [];
  let danglingCount = 0;
  const archivable: Array<{ row: DoctorRow; path: string }> = [];
  const clearable: Array<{ row: DoctorRow; path: string; payload: Record<string, unknown> }> = [];
  for (const row of rows) {
    // Archived rows already had their repair — counting them again would make
    // the post-apply count unchanged (T13562a).
    if (row.lifecycleStatus === 'archived') continue;
    const payload = payloadById.get(row.id) ?? null;
    const localFile = payload === null ? null : asLocalFile(payload);
    const blobWithPath = payload === null ? null : asBlobWithPath(payload);
    const pointer = localFile ?? blobWithPath;
    if (!pointer) continue;
    const absPath = isAbsolute(pointer.path) ? pointer.path : resolve(projectRoot, pointer.path);
    const exists = existsSync(absPath);
    const ephemeral = isWorktreeOrTmpPath(absPath);
    if (exists && ephemeral === null) continue;
    danglingCount += 1;
    const reason = !exists ? 'missing' : (ephemeral ?? 'missing');
    if (localFile && !exists) {
      // A superseded doc keeps its status (docs.lifecycle.transitions, T12945):
      // it is reported dangling, never archived out of 'superseded'.
      if (row.lifecycleStatus !== 'superseded') archivable.push({ row, path: absPath });
    } else if (
      blobWithPath &&
      !exists &&
      payload !== null &&
      blobRowContentAlive(row, payload, projectRoot)
    ) {
      // The blob bytes are retrievable by sha256 — re-point the metadata at
      // the content-addressed store by clearing the stale path (T13562b).
      clearable.push({ row, path: absPath, payload });
    }
    if (danglingItems.length < DOCS_DOCTOR_MAX_DETAIL_ITEMS) {
      danglingItems.push({
        attachmentId: row.id,
        slug: row.slug,
        path: absPath,
        exists,
        reason,
        ...(blobWithPath ? { kind: 'blob' } : {}),
      });
    }
  }

  // ── doc-version-skew ───────────────────────────────────────────────────────
  const revisionCounts = readAuditRevisionCounts(projectRoot);
  const skewItems: Record<string, unknown>[] = [];
  let skewCount = 0;
  const skewed: Array<{ row: DoctorRow; expected: number }> = [];
  for (const row of rows) {
    if (row.slug === null) continue;
    const expected = (revisionCounts.get(row.slug) ?? 0) + 1;
    if (row.docVersion >= expected) continue;
    skewCount += 1;
    skewed.push({ row, expected });
    if (skewItems.length < DOCS_DOCTOR_MAX_DETAIL_ITEMS) {
      skewItems.push({
        attachmentId: row.id,
        slug: row.slug,
        docVersion: row.docVersion,
        expected,
      });
    }
  }

  // ── empty-provenance ───────────────────────────────────────────────────────
  const provItems: Record<string, unknown>[] = [];
  let provCount = 0;
  const backfillable: BackfillCandidate[] = [];
  for (const row of rows) {
    if (row.slug === null) continue;
    if (!isEmptyJsonArray(row.topics) || !isEmptyJsonArray(row.relatedTasks)) continue;
    const payload = payloadById.get(row.id) ?? null;
    const content = await fetchRowContent(row, payload, projectRoot);
    if (content === null) continue;
    const labelsRaw = payload?.['labels'];
    const labels = Array.isArray(labelsRaw)
      ? labelsRaw.filter((l): l is string => typeof l === 'string')
      : undefined;
    provCount += 1;
    backfillable.push({ row, content, labels, derived: deriveDocLinks(content, labels) });
    if (provItems.length < DOCS_DOCTOR_MAX_DETAIL_ITEMS) {
      provItems.push({ attachmentId: row.id, slug: row.slug });
    }
  }

  // ── wikilinks-drift ────────────────────────────────────────────────────────
  const expectedEdges = await readDerivedDocWikilinks(projectRoot);
  const existingEdges = await db
    .select({
      fromSlug: docsWikilinks.fromSlug,
      toSlug: docsWikilinks.toSlug,
      relation: docsWikilinks.relation,
    })
    .from(docsWikilinks)
    .all();
  const existingKeys = new Set(existingEdges.map((e) => `${e.fromSlug}|${e.toSlug}|${e.relation}`));
  const missingEdges = expectedEdges.filter(
    (e) => !existingKeys.has(`${e.fromSlug}|${e.toSlug}|${e.relation}`),
  );
  const driftItems = missingEdges
    .slice(0, DOCS_DOCTOR_MAX_DETAIL_ITEMS)
    .map((e) => ({ fromSlug: e.fromSlug, toSlug: e.toSlug, relation: e.relation }));

  // A backfill changes the topics/related_tasks columns, so the derived edge
  // set changes even when the pre-repair drift is zero — the rebuild must be
  // planned whenever a backfill will actually write columns (T13561).
  const backfillChangesLinks = backfillable.some(
    (b) => b.derived.topics.length + b.derived.relatedTasks.length > 0,
  );

  // ── legacy-store-present ───────────────────────────────────────────────────
  const legacyCandidates = [
    {
      path: join(projectRoot, '.cleo', 'attachments', 'index.db'),
      what: 'legacy attachment index',
    },
    {
      path: join(projectRoot, '.cleo', 'docs-publications.json'),
      what: 'publication ledger (deprecated; seeded into docs_publications)',
    },
    {
      path: join(projectRoot, '.cleo', 'attachments', 'sha256'),
      what: 'legacy fs blob store',
    },
  ];
  const legacyItems = legacyCandidates
    .filter((c) => existsSync(c.path))
    .map((c) => ({ path: c.path, what: c.what }));

  // ── legacy-blob-coverage (T13362 AC2) ──────────────────────────────────────
  // Deletion pre-check for the T12535 dropTask: the legacy
  // `.cleo/attachments/sha256/` byte tree may ONLY be deleted once every
  // content-bearing registry row has a migrated counterpart in the blob
  // store (`.cleo/blobs/blobs/<sha>`). This check is report-only — it never
  // deletes bytes.
  const blobStoreShas = new Set<string>();
  try {
    for (const name of readdirSync(join(resolveCleoDir(projectRoot), 'blobs', 'blobs'))) {
      if (name.length === 64 && /^[0-9a-f]{64}$/.test(name)) blobStoreShas.add(name);
    }
  } catch {
    /* blob store dir may not exist yet — every row then counts as missing */
  }
  const coverageMissing: Array<{ sha256: string; slug: string | null }> = [];
  const coverageSeen = new Set<string>();
  const blobBackfillable: BackfillBlobSource[] = [];
  const cleoDir = resolveCleoDir(projectRoot);
  for (const row of rows) {
    const payload = payloadById.get(row.id) ?? null;
    if (payload?.kind !== 'blob' && payload?.kind !== 'local-file') continue;
    if (coverageSeen.has(row.sha256)) continue;
    coverageSeen.add(row.sha256);
    // T13654: existence is not coverage. A truncated/corrupt file at the
    // content address (an interrupted pre-tmp-rename write) makes the doc
    // unreadable via blobReadBySha's integrity check — it counts as missing
    // and becomes a backfill candidate so the repair can replace it.
    if (!blobStoreShas.has(row.sha256) || !(await blobStoreFileVerified(cleoDir, row.sha256))) {
      coverageMissing.push({ sha256: row.sha256, slug: row.slug });
      const mimeRaw = payload?.['mime'];
      const mime = typeof mimeRaw === 'string' ? mimeRaw : 'application/octet-stream';
      blobBackfillable.push({
        sha256: row.sha256,
        slug: row.slug,
        sourcePath: resolveLegacyByteSource(cleoDir, row.sha256, mime),
      });
    }
  }
  const coverageItems = coverageMissing
    .slice(0, DOCS_DOCTOR_MAX_DETAIL_ITEMS)
    .map((m) => ({ sha256: m.sha256, slug: m.slug }));

  // ── stale-drafts ───────────────────────────────────────────────────────────
  const cutoffIso = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
  const staleRows = rows.filter(
    (r) => r.slug !== null && r.lifecycleStatus === 'draft' && r.createdAt < cutoffIso,
  );
  const staleItems = staleRows
    .slice(0, DOCS_DOCTOR_MAX_DETAIL_ITEMS)
    .map((r) => ({ attachmentId: r.id, slug: r.slug, createdAt: r.createdAt }));

  // ── conduit-history-gaps (T13727) ──────────────────────────────────────────
  // Adopted docs whose conduit version row set trails the pre-adoption chain
  // reconstructable from the docs-versioning audit log. Pure planning — the
  // planner reads the audit file, the registry and (hash-verified) bytes,
  // and writes nothing.
  const conduitBackfill = await planConduitHistoryBackfill(projectRoot);
  const ledger = await scanPublicationLedger(projectRoot, rows, checkoutRoot, archiveInto);
  const returned = await findReturnedDocs(projectRoot);
  // T14336: docs left on the pre-T14332 identity because the shared uid is held.
  const { planOldMigrateRekeys } = await import('../store/conduit-doc-history.js');
  const { skipped: stuck } = await planOldMigrateRekeys(projectRoot);
  const { reverted, notFullyRead } = await findRevertedSections(projectRoot);
  const ledgerItems = ledger.slice(0, DOCS_DOCTOR_MAX_DETAIL_ITEMS).map((f) => ({
    ownerId: f.record.ownerId,
    blobName: f.record.blobName,
    publishedPath: f.record.publishedPath,
    drift: f.drift,
    outsideRoot: f.outsideRoot,
    proposed: f.action,
  }));
  // Actionable = anything a doctor run should surface: rows to backfill,
  // unrecoverable gaps (real, unhealed drift — reported even when the doc
  // is otherwise complete), or a refused conflict (review-2253). Severity:
  // `warn` only while a doc still NEEDS action (a backfill or a conflict);
  // a run whose only surfaceable docs are complete-but-gapped is
  // visibility-only and reports at `info` (T13843).
  const conduitActionable = conduitBackfill.filter(
    (p) => !p.complete || p.gaps.length > 0 || p.conflict,
  );
  const conduitNeedsAction = conduitActionable.some((p) => p.conflict || !p.complete);
  const conduitItems = conduitActionable.slice(0, DOCS_DOCTOR_MAX_DETAIL_ITEMS).map((p) => ({
    slug: p.slug,
    expectedVersions: p.expectedVersions,
    existingVersions: p.existingVersions,
    toBackfill: p.toBackfill.length,
    gaps: p.gaps.length,
    /** Missing content addresses — what a future repair could still recover. */
    gapHashes: p.gaps.map((g) => g.sha256),
    conflict: p.conflict,
    auditGapVersions: p.auditGapVersions,
  }));

  const diagnostics: DocsDoctorDiagnostic[] = [
    {
      kind: 'dangling-pointers',
      severity: 'warn',
      count: danglingCount,
      items: danglingItems,
      truncated: danglingCount > danglingItems.length,
    },
    {
      kind: 'doc-version-skew',
      severity: 'warn',
      count: skewCount,
      items: skewItems,
      truncated: skewCount > skewItems.length,
    },
    {
      kind: 'empty-provenance',
      severity: 'info',
      count: provCount,
      items: provItems,
      truncated: provCount > provItems.length,
    },
    {
      kind: 'wikilinks-drift',
      severity: 'warn',
      count: missingEdges.length,
      items: driftItems,
      truncated: missingEdges.length > driftItems.length,
    },
    {
      kind: 'legacy-store-present',
      severity: 'info',
      count: legacyItems.length,
      items: legacyItems,
      truncated: false,
    },
    {
      kind: 'legacy-blob-coverage',
      severity: coverageMissing.length > 0 ? 'error' : 'info',
      count: coverageMissing.length,
      items: coverageItems,
      truncated: coverageMissing.length > coverageItems.length,
    },
    {
      kind: 'stale-drafts',
      severity: 'info',
      count: staleRows.length,
      items: staleItems,
      truncated: staleRows.length > staleItems.length,
    },
    {
      kind: 'conduit-history-gaps',
      severity: conduitNeedsAction ? 'warn' : 'info',
      count: conduitActionable.length,
      items: conduitItems,
      truncated: conduitActionable.length > conduitItems.length,
    },
    {
      kind: 'publication-ledger-drift',
      severity: ledger.length > 0 ? 'warn' : 'info',
      count: ledger.length,
      items: ledgerItems,
      truncated: ledger.length > ledgerItems.length,
    },
    {
      kind: 'returned-text',
      severity: returned.length > 0 ? 'warn' : 'info',
      count: returned.length,
      items: returned.slice(0, DOCS_DOCTOR_MAX_DETAIL_ITEMS).map((d) => ({ ...d })),
      truncated: returned.length > DOCS_DOCTOR_MAX_DETAIL_ITEMS,
    },
    {
      kind: 'old-identity-stuck',
      severity: stuck.length > 0 ? 'warn' : 'info',
      count: stuck.length,
      items: stuck.slice(0, DOCS_DOCTOR_MAX_DETAIL_ITEMS).map((d) => ({ ...d })),
      truncated: stuck.length > DOCS_DOCTOR_MAX_DETAIL_ITEMS,
    },
    {
      kind: 'reverted-section',
      severity: 'info',
      count: reverted.length,
      ...(notFullyRead > 0 ? { notFullyRead } : {}),
      items: reverted.slice(0, DOCS_DOCTOR_MAX_DETAIL_ITEMS).map((r) => ({ ...r })),
      truncated: reverted.length > DOCS_DOCTOR_MAX_DETAIL_ITEMS,
    },
  ];

  return {
    diagnostics,
    dangling: { archivable, clearable },
    skewed,
    backfillable,
    blobBackfillable,
    missingEdges,
    needsWikilinksRebuild: missingEdges.length > 0 || backfillChangesLinks,
    conduitBackfill,
    ledger,
    returned,
  };
}

/**
 * Run the docs store health check.
 *
 * Dry run (default): every diagnostic is reported and every repair is
 * listed as a plan item with `applied: false` — nothing is written.
 * Apply: the backup gate runs first, then repairs execute in dependency
 * order (doc-version-skew, empty-provenance, dangling-pointers, and finally
 * the wikilinks rebuild, which re-derives from the freshly repaired columns).
 * On apply the report's diagnostics are re-scanned AFTER the repairs so the
 * envelope reflects POST-repair state and the summary counts match it
 * (T13560); a dry run reports the pre-repair state unchanged.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param opts - Apply flag, stale-draft threshold, backup receipt.
 * @returns The structured report, or a backup-gate refusal.
 * @task T13447
 */
// @sync-invariant docs.lifecycle.transitions the only lifecycle write is draft→archived for dangling rows, a legal matrix transition
export async function runDocsDoctor(
  projectRoot: string,
  opts: DocsDoctorOptions = {},
): Promise<RunDocsDoctorResult> {
  const apply = opts.apply === true;
  const repair = opts.repair === true;
  const mutate = apply || repair;
  const olderThanDays = opts.olderThanDays ?? DOCS_DOCTOR_DEFAULT_OLDER_THAN_DAYS;

  // T13654: --apply and --repair together are refused, not merged. Planning
  // skips the archive/clear/docVersion/provenance/wikilinks repairs under
  // --repair, so executing them anyway (the old `apply` guard) produced
  // UNREPORTED mutations — repairs the plan never listed. The two modes have
  // disjoint repair sets; run them as separate invocations.
  if (apply && repair) {
    return {
      ok: false,
      error: {
        // @sync-invariant none:input-shape a flag-combination refusal before any repair write; nothing was written
        code: 'E_DOCS_DOCTOR_FLAG_CONFLICT',
        message:
          'docs doctor: --apply and --repair cannot be combined — --repair runs ONLY the ' +
          'legacy-blob backfill. Run `cleo docs doctor --repair` for the backfill, or ' +
          '`cleo docs doctor --apply` for the full repair set, separately.',
      },
    };
  }

  // T14174 — scope to some repair classes.
  let only: readonly DocsDoctorRepairClass[] | null = null;
  if (opts.only !== undefined) {
    const valid = new Set<string>(DOCS_DOCTOR_REPAIR_CLASSES);
    const unknown = opts.only.filter((c) => !valid.has(c));
    if (unknown.length > 0 || opts.only.length === 0) {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape an argument refusal before any repair write; nothing was written
          code: 'E_DOCS_DOCTOR_UNKNOWN_CLASS',
          message:
            `docs doctor: --only ${unknown.length > 0 ? `names unknown class(es) ${unknown.join(', ')}` : 'names no class'}; ` +
            `valid classes: ${DOCS_DOCTOR_REPAIR_CLASSES.join(', ')}`,
        },
      };
    }
    if (repair) {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape a flag-combination refusal before any repair write; nothing was written
          code: 'E_DOCS_DOCTOR_FLAG_CONFLICT',
          message:
            'docs doctor: --only and --repair cannot be combined — --repair is already scoped to ' +
            'the legacy-blob backfill; use `--apply --only legacy-blob-coverage` instead.',
        },
      };
    }
    only = [...new Set(opts.only)].filter((c): c is DocsDoctorRepairClass => valid.has(c));
  }
  const inScope = (kind: DocsDoctorRepairClass): boolean => only === null || only.includes(kind);
  // T14651 — a named archive target is a publication-ledger repair.
  const archiveInto = opts.archiveInto;
  if (archiveInto !== undefined) {
    if (archiveInto.publishedPath.trim() === '' || archiveInto.slug.trim() === '') {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape an argument refusal before any repair write; nothing was written
          code: 'E_DOCS_DOCTOR_ARCHIVE_INTO_INVALID',
          message:
            'docs doctor: --archive-into needs both a ledger path (--publication <path>) and a doc slug',
        },
      };
    }
    if (repair || !inScope('publication-ledger-drift')) {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape a flag-combination refusal before any repair write; nothing was written
          code: 'E_DOCS_DOCTOR_FLAG_CONFLICT',
          message:
            'docs doctor: --archive-into is a publication-ledger-drift repair — it cannot run with ' +
            '--repair or an --only that leaves that class out.',
        },
      };
    }
  }
  const rebuildWikilinks = inScope('wikilinks-drift') || inScope('empty-provenance');

  if (mutate) {
    const refusal = checkBackupReceipt(opts.backupReceiptPath);
    if (refusal) return { ok: false, error: refusal };
  }

  const db = await getDb(projectRoot);
  const checkoutRoot = opts.checkoutRoot ?? projectRoot;
  try {
    assertCheckoutOfProject(projectRoot, checkoutRoot);
  } catch (err) {
    return {
      ok: false,
      error: {
        // @sync-invariant none:input-shape a checkout of another repository is refused before any read or repair write
        code: 'E_DOCS_DOCTOR_FOREIGN_CHECKOUT',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
  const pre = await scanStore(projectRoot, db, olderThanDays, checkoutRoot, opts.archiveInto);
  if (
    archiveInto !== undefined &&
    !pre.ledger.some(
      (f) => f.drift === 'deleted' && f.record.publishedPath === archiveInto.publishedPath,
    )
  ) {
    return {
      ok: false,
      error: {
        // @sync-invariant none:input-shape an argument refusal before any repair write; nothing was written
        code: 'E_DOCS_DOCTOR_ARCHIVE_ROW_NOT_FOUND',
        message:
          `docs doctor: no docs_publications row at ${archiveInto.publishedPath} has a missing mirror; ` +
          'name the path exactly as `cleo docs status` lists it',
      },
    };
  }

  const repairs: DocsDoctorRepairAction[] = [];
  // T13653: in repair mode ONLY the blob backfill runs — apply mode plans it
  // alongside the other repairs.
  if (!repair) {
    for (const { row, path } of inScope('dangling-pointers') ? pre.dangling.archivable : []) {
      repairs.push({
        kind: 'dangling-pointers',
        action: 'archive-dangling',
        applied: apply,
        attachmentId: row.id,
        ...(row.slug !== null ? { slug: row.slug } : {}),
        detail: `marked-dangling: local-file target missing (${path}) → lifecycle_status = 'archived'`,
      });
    }
    for (const { row, path } of inScope('dangling-pointers') ? pre.dangling.clearable : []) {
      repairs.push({
        kind: 'dangling-pointers',
        action: 'clear-stale-path',
        applied: apply,
        attachmentId: row.id,
        ...(row.slug !== null ? { slug: row.slug } : {}),
        detail:
          `cleared stale legacy path (${path}) — content alive in the blob store ` +
          `(sha256 ${row.sha256.slice(0, 12)}…)`,
      });
    }
    for (const { row, expected } of inScope('doc-version-skew') ? pre.skewed : []) {
      repairs.push({
        kind: 'doc-version-skew',
        action: 'set-doc-version',
        applied: apply,
        attachmentId: row.id,
        ...(row.slug !== null ? { slug: row.slug } : {}),
        detail: `audit-note: docVersion ${row.docVersion} → ${expected} (audit log revisions + 1)`,
      });
    }
    for (const { row, derived } of inScope('empty-provenance') ? pre.backfillable : []) {
      const derivedCount = derived.topics.length + derived.relatedTasks.length;
      repairs.push({
        kind: 'empty-provenance',
        action: 'backfill-provenance',
        applied: apply && derivedCount > 0,
        attachmentId: row.id,
        ...(row.slug !== null ? { slug: row.slug } : {}),
        detail:
          derivedCount > 0
            ? `derived topics=[${derived.topics.join(',')}] related_tasks=[${derived.relatedTasks.join(',')}]`
            : 'no derivable topics or task mentions — columns stay NULL',
      });
    }
    if (pre.needsWikilinksRebuild && rebuildWikilinks) {
      repairs.push({
        kind: 'wikilinks-drift',
        action: 'rebuild-wikilinks',
        applied: apply,
        detail:
          pre.missingEdges.length > 0
            ? `${pre.missingEdges.length} expected edge(s) absent from docs_wikilinks → full re-derivation`
            : 'provenance backfill changes derived edges → full re-derivation',
      });
    }
    // T13727 — conduit-history backfill: planned like every other repair in
    // dry-run/apply mode; executed only under --apply (the --repair mode
    // stays the T13653 blob-backfill-only fast path). A complete doc with
    // unrecoverable gaps still gets an entry so the gap stays explained.
    for (const plan of inScope('conduit-history-gaps') ? pre.conduitBackfill : []) {
      if (plan.complete && plan.gaps.length === 0) continue;
      if (plan.conflict) {
        repairs.push({
          kind: 'conduit-history-gaps',
          action: 'backfill-conduit-versions',
          applied: false,
          slug: plan.slug,
          detail:
            `REFUSED — existing conduit rows contradict the audit-derived chain for '${plan.slug}' ` +
            '(content-hash mismatch); left untouched for manual review',
        });
        continue;
      }
      const gapNote =
        plan.gaps.length > 0
          ? `, ${plan.gaps.length} gap(s) unrecoverable (sha256 ${plan.gaps
              .slice(0, 3)
              .map((g) => g.sha256.slice(0, 12))
              .join('…, ')}…)` + (plan.gaps.length > 3 ? ` +${plan.gaps.length - 3} more` : '')
          : '';
      const auditNote =
        plan.auditGapVersions > 0
          ? `, ${plan.auditGapVersions} version(s) the audit log cannot account for`
          : '';
      const backfillNote =
        plan.toBackfill.length > 0
          ? `backfill ${plan.toBackfill.length} pre-adoption version(s)`
          : 'nothing to backfill (every recoverable position present)';
      repairs.push({
        kind: 'conduit-history-gaps',
        action: 'backfill-conduit-versions',
        applied: apply && plan.toBackfill.length > 0,
        slug: plan.slug,
        detail: apply
          ? `${backfillNote} for '${plan.slug}' ` +
            `(chain ${plan.expectedVersions}, present ${plan.presentVersions}${gapNote}${auditNote})`
          : `plan: ${backfillNote} for '${plan.slug}' ` +
            `(chain ${plan.expectedVersions}, present ${plan.presentVersions}${gapNote}${auditNote})`,
      });
    }
    // T14117 — publication-ledger drift: prune protected deleted rows; every
    // other finding is a plan-only proposal.
    for (const { slug, from, to } of inScope('returned-text') ? pre.returned : []) {
      repairs.push({
        kind: 'returned-text',
        action: 'name-current-row',
        applied: apply,
        slug,
        attachmentId: to,
        detail: `the doc returned to an earlier text, but its name is still on ${from}: move it to ${to}; ${from} stays as an earlier version`,
      });
    }
    for (const finding of inScope('publication-ledger-drift') ? pre.ledger : []) {
      repairs.push({
        kind: 'publication-ledger-drift',
        action: finding.action,
        applied: apply && (finding.prunable || finding.archive !== undefined),
        detail: finding.detail,
      });
    }
  }
  const blobBackfillable = inScope('legacy-blob-coverage') ? pre.blobBackfillable : [];
  for (const candidate of blobBackfillable) {
    repairs.push({
      kind: 'legacy-blob-coverage',
      action: 'backfill-blob-bytes',
      applied: mutate && candidate.sourcePath !== null,
      ...(candidate.slug !== null ? { slug: candidate.slug } : {}),
      detail:
        candidate.sourcePath !== null
          ? `mirror hash-verified legacy bytes (${candidate.sourcePath}) → blob store ` +
            `(sha256 ${candidate.sha256.slice(0, 12)}…)`
          : `no legacy bytes found for sha256 ${candidate.sha256.slice(0, 12)}… — ` +
            'cannot backfill; the doc stays unreadable until its bytes are restored',
    });
  }

  // ── Apply repairs (backup gate already passed) ─────────────────────────────
  if (mutate) {
    const cleoDir = resolveCleoDir(projectRoot);
    // Backfill repair entries were appended in pre.blobBackfillable order —
    // zip by index so each outcome annotates its own entry.
    const backfillRepairIdx = repairs
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.kind === 'legacy-blob-coverage' && r.action === 'backfill-blob-bytes')
      .map(({ i }) => i);
    for (const [n, candidate] of blobBackfillable.entries()) {
      if (candidate.sourcePath === null) continue;
      const outcome = await backfillBlobStoreBytes(cleoDir, candidate.sha256, candidate.sourcePath);
      if (outcome === 'written' || outcome === 'present') continue;
      const idx = backfillRepairIdx[n];
      const original = idx === undefined ? undefined : repairs[idx];
      if (original !== undefined && idx !== undefined) {
        repairs[idx] = {
          ...original,
          detail:
            outcome === 'unverified'
              ? `SKIPPED — legacy bytes at ${candidate.sourcePath} fail SHA-256 ` +
                `verification against the recorded hash ${candidate.sha256.slice(0, 12)}…; ` +
                'nothing written (unverified bytes would poison the content-addressed store)'
              : `SKIPPED — could not read legacy bytes at ${candidate.sourcePath}`,
        };
      }
    }
    if (apply) {
      // T13727 — execute the conduit-history backfill AFTER the blob-byte
      // backfill above so the bytes the new rows address are mirrored first;
      // annotate each repair entry with its executed outcome (zip by slug).
      const conduitBySlug = new Map<string, { inserted: number; gaps: number }>();
      for (const plan of inScope('conduit-history-gaps') ? pre.conduitBackfill : []) {
        if (plan.toBackfill.length === 0 || plan.conflict) continue;
        const result = await applyConduitHistoryBackfill(projectRoot, plan);
        conduitBySlug.set(plan.slug, { inserted: result.inserted, gaps: result.gaps });
      }
      for (const [index, repair] of repairs.entries()) {
        if (repair.kind !== 'conduit-history-gaps' || repair.slug === undefined) continue;
        const outcome = conduitBySlug.get(repair.slug);
        if (outcome === undefined) continue;
        repairs[index] = {
          ...repair,
          detail: `${repair.detail} → executed: ${outcome.inserted} row(s) inserted, ${outcome.gaps} gap(s)`,
        };
      }
      for (const doc of inScope('returned-text') ? pre.returned : [])
        await settleReturnedDoc(projectRoot, doc);
      for (const { row, expected } of inScope('doc-version-skew') ? pre.skewed : []) {
        await db
          .update(docsAttachments)
          .set({ docVersion: expected })
          .where(eq(docsAttachments.id, row.id))
          .run();
      }
      for (const { row, derived } of inScope('empty-provenance') ? pre.backfillable : []) {
        if (derived.topics.length + derived.relatedTasks.length === 0) continue;
        await db
          .update(docsAttachments)
          .set({
            topics: linksJsonOrNull(derived.topics),
            relatedTasks: linksJsonOrNull(derived.relatedTasks),
          })
          .where(eq(docsAttachments.id, row.id))
          .run();
        await mirrorConduitDocMeta(projectRoot, { rowId: row.id }); // T14288
      }
      for (const { row } of inScope('dangling-pointers') ? pre.dangling.archivable : []) {
        await db
          .update(docsAttachments)
          .set({ lifecycleStatus: 'archived' })
          .where(eq(docsAttachments.id, row.id))
          .run();
        await mirrorConduitDocMeta(projectRoot, { rowId: row.id }); // T14288
      }
      for (const { row, payload } of inScope('dangling-pointers') ? pre.dangling.clearable : []) {
        const cleaned: Record<string, unknown> = { ...payload };
        delete cleaned['path'];
        await db
          .update(docsAttachments)
          .set({ attachmentJson: JSON.stringify(cleaned) })
          .where(eq(docsAttachments.id, row.id))
          .run();
      }
      if (pre.needsWikilinksRebuild && rebuildWikilinks) {
        await rebuildDocsWikilinks({ projectRoot });
      }
      // T14632: archive a gone row's only-held blob into its adopted doc's
      // history; the next run sees it held and prunes the row. The import is
      // additive (no row is lost), so it is audited only once it has committed:
      // a failed import leaves no record of a write that never happened (T14634).
      const archivable = inScope('publication-ledger-drift')
        ? pre.ledger.filter((f) => f.archive !== undefined)
        : [];
      for (const { record, archive } of archivable) {
        if (archive === undefined) continue;
        await importLedgerArchive(projectRoot, record, archive, {
          agentId: 'cleo:docs-doctor',
          changeSummary: `archived by docs doctor from ledger row ${record.publishedPath} (owner ${record.ownerId}, blob ${record.blobName})`,
        });
        // The import has committed: a failed audit append must not hide it
        // from the report or stop the remaining archives and prunes (T14634).
        try {
          const auditPath = join(projectRoot, DOCS_DOCTOR_LEDGER_PRUNE_AUDIT_FILE);
          mkdirSync(dirname(auditPath), { recursive: true });
          appendFileSync(
            auditPath,
            `${JSON.stringify({ op: 'docs.doctor.archive-publication', archivedAt: new Date().toISOString(), backupReceiptPath: opts.backupReceiptPath ?? null, archive, record })}\n`,
            'utf-8',
          );
        } catch (err) {
          pushWarning({
            // @sync-invariant none:input-shape the warning reports an audit append that failed after a committed import; it rejects nothing and writes nothing
            code: 'W_DOCS_DOCTOR_ARCHIVE_AUDIT_FAILED',
            message: `archived blob ${archive.sha256.slice(0, 12)}… into '${archive.slug}', but its audit line could not be written to ${DOCS_DOCTOR_LEDGER_PRUNE_AUDIT_FILE}: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      const prunable = inScope('publication-ledger-drift')
        ? pre.ledger.filter((f) => f.prunable)
        : [];
      if (prunable.length > 0) {
        const auditPath = join(projectRoot, DOCS_DOCTOR_LEDGER_PRUNE_AUDIT_FILE);
        mkdirSync(dirname(auditPath), { recursive: true });
        const prunedAt = new Date().toISOString();
        for (const finding of prunable) {
          // Audit first: the full row is recoverable even if the delete is interrupted.
          appendFileSync(
            auditPath,
            `${JSON.stringify({ op: 'docs.doctor.prune-publication', prunedAt, drift: finding.drift, outsideRoot: finding.outsideRoot, backupReceiptPath: opts.backupReceiptPath ?? null, record: finding.record })}\n`,
            'utf-8',
          );
          await deleteDocsPublication(projectRoot, finding.record);
        }
      }
    }
  }

  // T13560: on a mutating run, re-scan so the envelope's diagnostics (and the
  // summary computed from them) describe POST-repair state, consistent with
  // a follow-up dry run. Dry runs keep the pre-repair scan.
  const post = mutate
    ? await scanStore(projectRoot, db, olderThanDays, checkoutRoot, opts.archiveInto)
    : pre;
  const isNamed = ({ kind }: DocsDoctorDiagnostic): boolean =>
    only === null || only.some((name) => name === kind);
  const findings = post.diagnostics.reduce((sum, d) => sum + (isNamed(d) ? d.count : 0), 0);
  const others = post.diagnostics.reduce((sum, d) => sum + (isNamed(d) ? 0 : d.count), 0);
  // T16741: with `only` the line counts the named classes, and says the rest apart.
  const othersNote =
    others > 0 ? `; ${others} finding(s) in other classes left out: cleo docs doctor` : '';
  // T13727 — surface the conduit backfill counts in the one-line summary so
  // operators see backfilled/skipped/gap per run without reading the report.
  const conduitActionable = pre.conduitBackfill.filter(
    (p) => !p.complete || p.gaps.length > 0 || p.conflict,
  );
  const conduitGapTotal = conduitActionable.reduce((s, p) => s + p.gaps.length, 0);
  const conduitConflictTotal = conduitActionable.filter((p) => p.conflict).length;
  const conduitBackfillNote =
    repair || !inScope('conduit-history-gaps') || conduitActionable.length === 0
      ? ''
      : apply
        ? `; conduit history: ${conduitActionable.reduce((s, p) => s + p.toBackfill.length, 0)} version(s) backfilled across ${conduitActionable.length} doc(s) (${conduitGapTotal} gap(s) unrecoverable, ${conduitConflictTotal} conflict(s))`
        : `; conduit history: ${conduitActionable.length} doc(s) need attention (${conduitActionable.reduce((s, p) => s + p.toBackfill.length, 0)} version(s) to backfill, ${conduitGapTotal} gap(s) unrecoverable, ${conduitConflictTotal} conflict(s))`;
  const repairCounts: Partial<Record<DocsDoctorRepairClass, { planned: number; applied: number }>> =
    {};
  for (const r of repairs) {
    const kind = r.kind;
    if (!isRepairClass(kind)) continue;
    const entry = repairCounts[kind] ?? { planned: 0, applied: 0 };
    entry.planned += 1;
    if (r.applied) entry.applied += 1;
    repairCounts[kind] = entry;
  }
  if (mutate) {
    const auditPath = join(projectRoot, DOCS_DOCTOR_REPAIR_AUDIT_FILE);
    mkdirSync(dirname(auditPath), { recursive: true });
    appendFileSync(
      auditPath,
      `${JSON.stringify({ op: repair ? 'docs.doctor.repair' : 'docs.doctor.apply', at: new Date().toISOString(), backupReceiptPath: opts.backupReceiptPath ?? null, only, repairCounts })}\n`,
      'utf-8',
    );
  }
  const scopeNote = only === null ? '' : ` (only: ${only.join(', ')})`;
  const summary = repair
    ? `docs doctor repaired ${repairs.filter((r) => r.applied).length} blob backfill(s); ` +
      `${post.diagnostics.find((d) => d.kind === 'legacy-blob-coverage')?.count ?? 0} sha(s) still missing post-repair`
    : apply
      ? `docs doctor applied ${repairs.filter((r) => r.applied).length} repair(s)${scopeNote}; ${findings} finding(s) remain post-repair${conduitBackfillNote}${othersNote}`
      : `docs doctor found ${findings} finding(s); ${repairs.length} repair(s) planned${scopeNote} (dry-run — pass --apply to execute)${conduitBackfillNote}${othersNote}`;

  return {
    ok: true,
    report: {
      applied: mutate,
      olderThanDays,
      backupReceiptPath: mutate ? (opts.backupReceiptPath ?? null) : null,
      diagnostics: post.diagnostics,
      repairs,
      repairCounts,
      only,
      summary,
    },
  };
}
