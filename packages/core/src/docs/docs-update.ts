/**
 * `cleo docs update <slug>` — in-place blob replacement that preserves the slug.
 *
 * The slug is the stable, human-addressable handle. On update we keep the
 * slug pinned but rotate the bytes underneath: insert a NEW row for the new
 * sha256 content (without a slug), then atomically transfer the slug from
 * the old row to the new one inside a `BEGIN IMMEDIATE` transaction.
 *
 * The previous row stays reachable by attachment-id (and by raw sha256) for
 * version history — its slug column is cleared so the UNIQUE index does
 * not trip. No supersession edge is written, except by a lifecycle-only
 * `--status superseded --superseded-by <slug>` (T14657).
 *
 * Each successful update appends one line to
 * `.cleo/audit/docs-versioning.jsonl`. When a second update for the same
 * slug arrives within a 5-minute window the audit line is squashed onto
 * the prior entry's `revisions[]` rather than written as a new line.
 *
 * @task T10161 (Epic T10157 / Saga T9855 — E12.C4)
 * @see packages/core/src/store/attachment-store.ts — `put()` write path
 * @see packages/core/src/store/schema/attachments.ts — `lifecycle_status` column
 */

import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  DocsLifecycleStatus,
  DocsSectionConflict,
  DocsSectionLeaseNotice,
  DocsUpdateParams,
} from '@cleocode/contracts';
import { blobAttachmentSchema } from '@cleocode/contracts/attachment-schema.js';
import { DOCS_LIFECYCLE_STATUSES } from '@cleocode/contracts/operations/docs.js';
import { and, eq } from 'drizzle-orm';
import { shellQuote } from '../lib/shell-quote.js';
import { pushWarning } from '../output.js';
import { DOCS_REVISION_LOG, getCleoDirAbsolute, resolveCleoDir } from '../paths.js';
import {
  encodeDocUpload,
  fileBytesMatchSha256,
  MAX_DOC_TEXT_BYTES,
  MAX_DOC_UPLOAD_BYTES,
  readDocUpload,
  readVerifiedBlobBytes,
  utf8TextOf,
} from '../store/blob-keep.js';
import {
  conduitAttachments,
  conduitAttachmentVersions,
} from '../store/schema/cleo-project/conduit.js';
import { resolveBoundSession } from '../store/session-store.js';
import { getDb, getNativeTasksDb } from '../store/sqlite.js';
import { attachmentRefs, docsAttachments } from '../store/tasks-schema.js';
import { assertTwinCollapseWritable } from '../store/twin-collapse.js';
import { writeFileAtomic } from '../tools/fs.js';
import {
  deriveDocLinks,
  extractWikilinkTargets,
  isScannableTextMime,
  linksJsonOrNull,
} from './derive-links.js';
import { textAttachmentMime } from './docs-fts.js';
import type {
  DocUpdatePreview,
  ProjectDocUpdateInput,
  ProjectDocUpdateResult,
} from './section-write-path.js';
import {
  preserveIncomingSupersessionOnReuse,
  rehomeSupersessionEdges,
  supersedeDoc,
} from './supersede.js';
import { validateDocBody } from './validate-body.js';
import { getCanonicalCleoVersion } from './version-ssot.js';

/** Shell quoting for `cleo docs update` fixes, shared with the dispatch handler (T14668). */
export { shellQuote } from '../lib/shell-quote.js';

/**
 * 5-minute squash window for audit-log entries. A second update for the
 * same slug landing within this many milliseconds of the prior audit
 * entry's `firstAt` does NOT write a new line — it appends a revision
 * onto the existing line in place.
 *
 * @task T10161
 */
export const DOCS_UPDATE_SQUASH_WINDOW_MS = 5 * 60 * 1000;

/**
 * Project-root-relative path to the docs-versioning audit log.
 *
 * @task T10161
 */
export const DOCS_VERSIONING_AUDIT_FILE = `.cleo/${DOCS_REVISION_LOG}`;

/** Allowed lifecycle statuses from the docs.update operation contract SSoT. */
const ALLOWED_STATUSES: readonly DocsLifecycleStatus[] = DOCS_LIFECYCLE_STATUSES;

/** Pipe-delimited lifecycle status list for dispatch/CLI validation messages. */
export const DOCS_UPDATE_LIFECYCLE_STATUS_LIST = ALLOWED_STATUSES.join('|');

/**
 * Discriminated error for `updateDocBySlug` failures.
 *
 * Mirrors the LAFS error shape so callers (dispatch + tests) can map
 * directly onto an envelope code without bespoke translation.
 *
 * @task T10161
 */
export type DocsUpdateError = (
  | { code: 'E_NOT_FOUND'; message: string }
  | {
      code: 'E_DOC_CHANGED';
      message: string;
      details: { headVersionUid: string | null; sha256: string | null };
    }
  | { code: 'E_INVALID_INPUT'; message: string }
  | { code: 'E_DOC_SCHEMA_MISMATCH'; message: string; details?: Record<string, unknown> }
  | { code: 'E_INVALID_STATUS'; message: string }
  | { code: 'E_FILE_ERROR'; message: string }
  | { code: 'E_DOC_TOO_LARGE'; message: string; details: { sizeBytes: number; limitBytes: number } }
  | {
      /**
       * A declared `baseVersionUid` does not resolve to this doc's conduit
       * version history (unknown uid, another doc's version, or unresolvable
       * bytes). Refused BEFORE any write (T13674) — the base anchors the
       * stale-base merge, so guessing it could silently drop a concurrent
       * writer's edit, the exact hazard the parameter exists to prevent.
       */
      code: 'E_DOC_BASE_UNKNOWN';
      message: string;
    }
  | {
      /**
       * A declared `baseVersionUid` with a `file` that is not UTF-8 text:
       * the stale-base merge runs on text sections, so the base cannot be
       * honoured and is refused before any write rather than ignored (T13688).
       * Also a base behind the head when either of the two is not text (T16080).
       */
      code: 'E_DOC_BASE_UNSUPPORTED';
      message: string;
    }
) & {
  /**
   * A runnable `cleo …` command that resolves the refusal, forwarded as the
   * LAFS envelope's structured `fix` (T14660). Set on the supersession refusals.
   */
  fix?: string;
};

/**
 * Successful update result returned by {@link updateDocBySlug}.
 *
 * Shape matches `DocsUpdateResult` from `@cleocode/contracts` — the
 * dispatch handler forwards it verbatim. `changed === false` indicates a
 * byte-identical noop (no new row inserted, no audit entry written).
 *
 * @task T10161
 */
export interface DocsUpdateOk {
  slug: string;
  type: string | null;
  attachmentId: string;
  previousAttachmentId: string;
  sha256: string;
  previousSha256: string;
  changed: boolean;
  lifecycleStatus: DocsLifecycleStatus;
  updatedAt: string;
  /** @deprecated Legacy version field (audit-log-based). Use ownerVersion + docVersion instead (T11181). */
  version: number;
  /** CLEO release version that wrote this row (canonical SSoT, T11181). */
  ownerVersion: string;
  /** Sequential doc version counter for this slug (T11181). */
  docVersion: number;
  squashed: boolean;
  /**
   * Human-readable summary of what happened to the slug.
   * Examples: "slug 'foo' was changed", "slug 'foo' was left untouched (content unchanged)".
   * @task T11055
   */
  summary: string;
  /**
   * Non-append concurrent section edits recorded by the CRDT projection
   * (T13604): the incoming edit landed as its own version row while the
   * head kept the stored projection. Absent when nothing conflicted; a
   * `W_DOC_SECTION_CONFLICT` warning names the same sections.
   */
  sectionConflicts?: DocsSectionConflict[];
  /**
   * Advisory section-lease notices (T13356): sections the update edited are
   * leased by other live sessions — the edit PROCEEDED anyway (leases are
   * advisory). Absent when nothing was leased elsewhere; a
   * `W_DOC_SECTION_LEASED` warning names the same sections and holders.
   */
  leaseNotices?: DocsSectionLeaseNotice[];
  /**
   * True when the update was authored against a superseded head and the CRDT
   * projection merged a concurrent writer's edit into the head (T13674):
   * the stored text is the merge, not the submitted bytes. A
   * `W_DOC_STALE_BASE` warning names the same situation and its remedy.
   * Absent when the declared base was the current head (or undeclared).
   *
   * @task T13674
   */
  staleBaseMerged?: boolean;
  /**
   * The conduit head version uid after the update — pass it as the next
   * update's `baseVersionUid` to chain edits without a re-fetch. Absent for
   * docs outside the conduit family.
   *
   * @task T13674
   */
  headVersionUid?: string;
  /**
   * Successor slug when this update superseded the doc (`--status superseded
   * --superseded-by`, T14660), so the dispatch audit names who superseded what.
   */
  supersededBy?: string;
  dryRun?: true;
  wouldWrite?: boolean;
  wouldChange?: boolean;
}

/**
 * Output of {@link updateDocBySlug} — either a success record or a
 * discriminated error envelope.
 *
 * @task T10161
 */
export type UpdateDocBySlugResult =
  | { ok: true; result: DocsUpdateOk }
  | { ok: false; error: DocsUpdateError };

interface AuditRevision {
  /** ISO 8601 timestamp of this revision write. */
  ts: string;
  /** SHA-256 the slug pointed at BEFORE this revision. */
  previousSha256: string;
  /** SHA-256 the slug points at AFTER this revision. */
  sha256: string;
  /** Whether this revision actually changed bytes (false ⇒ noop). */
  changed: boolean;
  /** Operator-supplied summary, when provided. */
  message?: string;
  /** Lifecycle status applied with this revision. */
  lifecycleStatus: DocsLifecycleStatus;
  /** Agent identity that authored this revision. */
  attachedBy: string;
  /** Successor slug named by `--superseded-by` with this revision (T14660). */
  supersededBy?: string;
}

interface AuditLine {
  /** Operation discriminator (always `'docs.update'` for this writer). */
  op: 'docs.update';
  /** Slug being tracked. */
  slug: string;
  /** ISO 8601 timestamp the squash window started (oldest revision). */
  firstAt: string;
  /** ISO 8601 timestamp of the most recent revision. */
  lastAt: string;
  /** Chronological revision history within this squash window. */
  revisions: AuditRevision[];
}

/**
 * Detect a document's MIME type from its file path: the one rule `docs add`
 * and `docs update --file` share (T13918), so an update keeps the type the
 * add recorded and the readback stays `content` for a text document.
 * Falls back to `application/octet-stream`.
 *
 * @param filePath - Absolute or relative path to the file.
 * @returns The MIME type.
 * @task T13918
 */
function mimeFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'text/plain';
  if (lower.endsWith('.js')) return 'text/javascript';
  if (lower.endsWith('.css')) return 'text/css';
  return 'application/octet-stream';
}

/** Map a MIME type to its on-disk file extension. */
function extFromMime(mime: string): string {
  switch (mime) {
    case 'text/markdown':
      return '.md';
    case 'text/plain':
      return '.txt';
    case 'text/html':
      return '.html';
    case 'application/json':
      return '.json';
    case 'application/pdf':
      return '.pdf';
    case 'application/zip':
      return '.zip';
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/gif':
      return '.gif';
    case 'image/svg+xml':
      return '.svg';
    default:
      return '.bin';
  }
}

/** Compute the SHA-256 hex digest of a Buffer. */
function sha256Of(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Resolve the on-disk blob path used by the AttachmentStore. */
function blobPath(sha256: string, mime: string, cwd?: string): string {
  const prefix = sha256.slice(0, 2);
  const rest = sha256.slice(2);
  const ext = extFromMime(mime);
  return join(getCleoDirAbsolute(cwd), 'attachments', 'sha256', prefix, `${rest}${ext}`);
}

/**
 * Read the last line of the docs-versioning audit log if it matches the
 * given slug and is still inside the squash window. Returns `null` when
 * the log is missing, empty, or the latest entry does not qualify.
 *
 * The file is parsed line-by-line (cheap — entries are at most a few KB)
 * and the LAST entry for `slug` is returned. Older squash-window entries
 * for the same slug are deliberately ignored — they have already rolled
 * past the window and become immutable.
 *
 * @internal
 */
function readSquashCandidate(
  auditPath: string,
  slug: string,
  now: Date,
): { line: string; index: number; entry: AuditLine } | null {
  let raw: string;
  try {
    raw = readFileSync(auditPath, 'utf-8');
  } catch {
    return null;
  }
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line || line.length === 0) continue;
    let entry: AuditLine;
    try {
      entry = JSON.parse(line) as AuditLine;
    } catch {
      continue;
    }
    if (entry.op !== 'docs.update' || entry.slug !== slug) continue;
    const lastAtMs = Date.parse(entry.lastAt);
    if (Number.isNaN(lastAtMs)) continue;
    if (now.getTime() - lastAtMs > DOCS_UPDATE_SQUASH_WINDOW_MS) return null;
    return { line, index: i, entry };
  }
  return null;
}

/**
 * Append a new audit line to the docs-versioning log (NO squash).
 *
 * Best-effort: a write failure never blocks the committed update, but it
 * is reported via {@link warnVersioningAppendFailed} (T14664).
 *
 * @internal
 */
function appendNewAuditLine(auditPath: string, entry: AuditLine): void {
  try {
    mkdirSync(join(auditPath, '..'), { recursive: true });
    appendFileSync(auditPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf-8' });
  } catch (cause) {
    warnVersioningAppendFailed(entry.slug, cause);
  }
}

/**
 * Report a docs-versioning revision lost after its update committed: a
 * `W_DOC_VERSIONING_APPEND_FAILED` warning on the envelope, never a silent
 * drop (T14664).
 *
 * @internal
 */
function warnVersioningAppendFailed(slug: string, cause: unknown): void {
  pushWarning({
    // @sync-invariant none:local-only the warning reports a lost local audit line after the write committed; nothing is rejected
    code: 'W_DOC_VERSIONING_APPEND_FAILED',
    message:
      `docs update for '${slug}' committed but its revision was not written to ${DOCS_VERSIONING_AUDIT_FILE}: ` +
      (cause instanceof Error ? cause.message : String(cause)),
  });
}

/**
 * Rewrite an audit line in place with a new revision appended. Reads the
 * full file, swaps line `index` for the updated JSON, and writes atomically.
 *
 * Best-effort: a rewrite failure never blocks the committed update, but it
 * is reported via {@link warnVersioningAppendFailed} (T14664).
 *
 * @internal
 */
function rewriteAuditLine(auditPath: string, index: number, entry: AuditLine): void {
  try {
    const raw = readFileSync(auditPath, 'utf-8');
    const lines = raw.split('\n');
    if (index >= lines.length) {
      // Index drifted (shouldn't happen — we just read this file). Fall
      // back to append to avoid a silent audit-loss.
      appendNewAuditLine(auditPath, entry);
      return;
    }
    lines[index] = JSON.stringify(entry);
    // Preserve the trailing newline if the original file had one.
    const out = lines.join('\n');
    writeFileSync(auditPath, out, { encoding: 'utf-8' });
  } catch (cause) {
    warnVersioningAppendFailed(entry.slug, cause);
  }
}

/**
 * Validate a {@link DocsLifecycleStatus} value at runtime.
 *
 * Used by the dispatch handler before calling {@link updateDocBySlug} so
 * the core function can stay type-narrowed without a redundant check.
 *
 * @task T10161
 */
export function isLifecycleStatus(raw: unknown): raw is DocsLifecycleStatus {
  return typeof raw === 'string' && (ALLOWED_STATUSES as readonly string[]).includes(raw);
}

/**
 * The flags of a `cleo docs update` call, re-emitted for its refusal's fix
 * (every value shell-quoted; `--strict` is appended by the caller). Inline
 * `--content` becomes `--content -`: the corrected body is piped on stdin.
 *
 * @param params - The refused update's parameters.
 * @returns The flags, each with a leading space; empty when none were given.
 * @task T14668
 */
function strictRerunFlags(params: DocsUpdateParams): string {
  const flags: string[] = [];
  if (typeof params.file === 'string' && params.file.length > 0) {
    flags.push('--file', shellQuote(params.file));
  } else if (typeof params.content === 'string') {
    flags.push('--content', '-');
  }
  if (params.allowExternal === true) flags.push('--allow-external');
  if (params.baseVersionUid !== undefined) {
    flags.push('--base-version-uid', shellQuote(params.baseVersionUid));
  }
  if (params.ifMatch !== undefined) flags.push('--if-match', shellQuote(params.ifMatch));
  if (params.status !== undefined) flags.push('--status', shellQuote(String(params.status)));
  if (params.supersededBy !== undefined) {
    flags.push('--superseded-by', shellQuote(params.supersededBy));
  }
  if (typeof params.message === 'string') flags.push('--message', shellQuote(params.message));
  if (typeof params.attachedBy === 'string') {
    flags.push('--attached-by', shellQuote(params.attachedBy));
  }
  if (params.dryRun === true) flags.push('--dry-run');
  return flags.map((f) => ` ${f}`).join('');
}

/** Roll the transaction back before reporting the fresh head to a conditional writer. */
class DocChanged extends Error {}

/**
 * Update the attachment identified by `slug` to carry new bytes.
 *
 * Flow:
 *   1. Look up the existing row by slug → `E_NOT_FOUND` if missing.
 *   2. Hash the new bytes. If the hash matches the existing row's
 *      sha256, the operation is a NOOP (return early with `changed: false`).
 *   3. Inside a `BEGIN IMMEDIATE` transaction:
 *      a. Clear the slug column on the old row.
 *      b. Insert (or upsert) a row for the new sha256 with the slug,
 *         the prior row's type, and the requested lifecycle status.
 *      c. Add an `attachment_refs` binding for each owner the prior row
 *         had, so the slug stays addressable from the same owners.
 *      d. Commit. Write the new blob to disk AFTER the transaction.
 *   4. Append (or squash) an audit-log entry.
 *
 * Signature follows ADR-057 L1: `(projectRoot, params): Promise<Result>`.
 * The dispatch handler is the sole call site; tests drive this via the
 * dispatch surface (or via the CLI E2E suite which spawns the compiled
 * binary against an isolated project root).
 *
 * @param projectRoot - Absolute path to the CLEO project root
 * @param params - {@link DocsUpdateParams} from the dispatch envelope
 * @returns Success record or discriminated error
 *
 * @task T10161
 */
export async function updateDocBySlug(
  projectRoot: string,
  params: DocsUpdateParams,
): Promise<UpdateDocBySlugResult> {
  const requestedSlug = params.slug;
  if (typeof requestedSlug !== 'string' || requestedSlug.length === 0) {
    return {
      ok: false,
      error: {
        code: 'E_INVALID_INPUT',
        message: 'slug is required',
        fix: 'cleo docs update SLUG --file ./new.md',
      },
    };
  }

  // At most one of file or content. With neither, `status` alone is a
  // lifecycle-only transition that keeps the current bytes (T12654) — the
  // only way to accept a doc without re-supplying its content.
  const hasFile = typeof params.file === 'string' && params.file.length > 0;
  const hasContent = typeof params.content === 'string';
  if (hasFile && hasContent) {
    return {
      ok: false,
      error: {
        code: 'E_INVALID_INPUT',
        message: 'file and content are mutually exclusive',
        fix: `cleo docs update ${shellQuote(requestedSlug)} --file ./new.md`,
      },
    };
  }
  const statusOnly = !hasFile && !hasContent;
  if (statusOnly && params.status === undefined) {
    return {
      ok: false,
      error: {
        code: 'E_INVALID_INPUT',
        message: 'Provide file or content, or status alone for a lifecycle-only change',
        // T14660: a bare --superseded-by is missing only its --status.
        fix:
          params.supersededBy !== undefined
            ? `cleo docs update ${shellQuote(requestedSlug)} --status superseded --superseded-by ${shellQuote(params.supersededBy)}`
            : `cleo docs update ${shellQuote(requestedSlug)} --file ./new.md`,
      },
    };
  }

  // Read the file bytes when `file` was supplied; otherwise use the inline
  // UTF-8 content as-is. The dispatch handler resolves relative paths to
  // absolute before invoking this function (worktree-routing discipline).
  // A status-only update reads nothing: the bytes stay as stored.
  let buf: Buffer | number | null = null;
  if (statusOnly) {
    // lifecycle-only: resolved against the stored row below
  } else if (hasFile) {
    try {
      buf = await readDocUpload(params.file as string);
    } catch (cause) {
      return {
        ok: false,
        error: {
          code: 'E_FILE_ERROR',
          message: `Cannot read file: ${params.file} (${cause instanceof Error ? cause.message : String(cause)})`,
          fix: `cleo docs update ${shellQuote(requestedSlug)} --file ./new.md`,
        },
      };
    }
  } else {
    buf = encodeDocUpload(params.content as string);
  }
  if (typeof buf === 'number') {
    return {
      ok: false,
      error: {
        // @sync-invariant none:input-shape reject oversize replacements before opening the writer
        code: 'E_DOC_TOO_LARGE',
        message: `Document is ${buf} bytes. The local upload limit is ${MAX_DOC_UPLOAD_BYTES} bytes.`,
        details: { sizeBytes: buf, limitBytes: MAX_DOC_UPLOAD_BYTES },
        fix: 'Split the input into smaller documents and link them from an index.',
      },
    };
  }
  // The text the base and the section projection work on: inline content, or
  // a file whose bytes are UTF-8 text (T13688 — `--file` must honour the base
  // exactly as `--content` does, never silently drop it).
  const tooLarge = buf !== null && buf.length > MAX_DOC_TEXT_BYTES;
  const text =
    buf === null || tooLarge ? null : hasContent ? (params.content as string) : utf8TextOf(buf);
  if (buf !== null && text === null && params.baseVersionUid !== undefined) {
    return {
      ok: false,
      error: {
        // @sync-invariant none:input-shape a base cannot anchor a section merge of non-text bytes; refused before any write
        code: 'E_DOC_BASE_UNSUPPORTED',
        message: tooLarge
          ? `Document is too large to merge with --base-version-uid (limit ${MAX_DOC_TEXT_BYTES} bytes). Omit the base to replace the bytes whole.`
          : `--base-version-uid needs a UTF-8 text body; '${params.file}' is not text — omit the base to replace the bytes whole`,
        fix: `cleo docs update ${shellQuote(requestedSlug)} ${hasFile ? '--file ' + shellQuote(params.file as string) : '--content -'}`,
      },
    };
  }

  // Validate requested status (defaults to draft).
  const status: DocsLifecycleStatus = params.status ?? 'draft';
  if (!isLifecycleStatus(status)) {
    return {
      ok: false,
      error: {
        code: 'E_INVALID_STATUS',
        message: `status must be one of: ${ALLOWED_STATUSES.join('|')} — got '${String(status)}'`,
        fix: `cleo docs update ${shellQuote(requestedSlug)} --status draft`,
      },
    };
  }
  // T14657: a successor is a lifecycle-only supersession, never a content edit
  // (a content edit would write a superseded row the link does not name).
  const successorRef = params.supersededBy;
  if (successorRef !== undefined && (!statusOnly || status !== 'superseded')) {
    return {
      ok: false,
      error: {
        // @sync-invariant none:input-shape a successor without a lifecycle-only --status superseded is refused before any write
        code: 'E_INVALID_INPUT',
        message: `--superseded-by needs --status superseded and no --file or --content — e.g. \`cleo docs update ${shellQuote(requestedSlug)} --status superseded --superseded-by ${shellQuote(successorRef)}\``,
        fix: `cleo docs update ${shellQuote(requestedSlug)} --status superseded --superseded-by ${shellQuote(successorRef)}`,
      },
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const attachedBy = params.attachedBy ?? 'human';

  const db = await getDb(projectRoot);
  // T12535: fail fast on a store degraded by a failed twin collapse (a dry
  // run only reads, so it is still served).
  if (params.dryRun !== true) assertTwinCollapseWritable(db, 'attachments');

  // T14288: resolve the slug (live or an alias) to the doc's identity and
  // head; a doc with no version history yet resolves through its row (legacy).
  const { resolveDocRef } = await import('./slug-rename.js');
  const ref = await resolveDocRef(projectRoot, requestedSlug);
  if (!ref) {
    return {
      ok: false,
      error: {
        code: 'E_NOT_FOUND',
        message: `no attachment found with slug '${requestedSlug}' — the slug does not exist in the store and cannot be updated`,
        fix: `cleo docs add OWNER_ID FILE --slug ${shellQuote(requestedSlug)}`,
      },
    };
  }
  const slug = ref.slug;
  const guarded = params.ifMatch !== undefined;
  const stale = async (): Promise<UpdateDocBySlugResult> => {
    const current = await resolveDocRef(db, requestedSlug, { quiet: true });
    return {
      ok: false,
      error: {
        // @sync-invariant none:input-shape a stale conditional edit cannot advance the document
        code: 'E_DOC_CHANGED',
        message:
          'Document changed. Your draft was not applied. Fetch the current revision before retrying.',
        details: {
          headVersionUid: current?.headVersionUid ?? null,
          sha256: current?.sha256 ?? null,
        },
        fix: `cleo docs fetch ${shellQuote(requestedSlug)}`,
      },
    };
  };
  if (guarded && statusOnly) {
    return {
      ok: false,
      error: {
        // @sync-invariant none:input-shape a conditional content write requires a body
        code: 'E_INVALID_INPUT',
        message: '--if-match requires a file or content.',
        fix: `cleo docs fetch ${shellQuote(requestedSlug)}`,
      },
    };
  }
  if (
    guarded &&
    (typeof params.ifMatch !== 'string' ||
      (params.ifMatch !== ref.headVersionUid && params.ifMatch !== ref.sha256) ||
      (params.baseVersionUid !== undefined && params.baseVersionUid !== ref.headVersionUid))
  )
    return stale();
  // The row the update re-homes: the live slug's row. Its content is the head's
  // (T13842) unless sync moved the head, when the metadata still lives there.
  const oldRow = ref.ownRow;

  // Compare on the same writer handle under BEGIN IMMEDIATE, including legacy rows without a UID.
  const requireCurrent = async () => {
    const current = await resolveDocRef(db, requestedSlug, { quiet: true });
    if (
      !current ||
      current.slug !== slug ||
      current.docUid !== ref.docUid ||
      current.headVersionUid !== ref.headVersionUid ||
      current.sha256 !== ref.sha256 ||
      current.ownRow.id !== oldRow.id ||
      current.ownRow.docVersion !== oldRow.docVersion ||
      current.meta.lifecycleStatus !== ref.meta.lifecycleStatus
    ) {
      // @sync-invariant none:input-shape changed after the caller read or while staging the draft
      throw new DocChanged();
    }
  };

  // T13674: resolve the declared base BEFORE any write. The base is the
  // conduit version the edit was authored against (the fetch envelope's
  // metadata.headVersionUid). An unresolvable base is refused up front —
  // guessing the head reference here could silently drop a concurrent
  // writer's edit, the exact hazard this parameter exists to prevent.
  let baseSections: string[] | undefined;
  if (text !== null && params.baseVersionUid !== undefined) {
    const { resolveConduitDocUid, getConduitAttachmentVersion } = await import(
      '../store/conduit-doc-history.js'
    );
    const { splitDocIntoSections } = await import('./section-merge.js');
    const docUid = await resolveConduitDocUid(projectRoot, slug);
    const version =
      docUid !== null
        ? await getConduitAttachmentVersion(projectRoot, params.baseVersionUid)
        : null;
    if (docUid === null || version === null || version.attachmentUid !== docUid) {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape a declared base that does not resolve to this doc's version history is refused before any write
          code: 'E_DOC_BASE_UNKNOWN',
          message:
            `base version '${params.baseVersionUid}' does not resolve to slug '${slug}'s version history — ` +
            're-fetch the doc (`cleo docs fetch ' +
            slug +
            '`) and retry with its metadata.headVersionUid' +
            (docUid === null
              ? '; the doc has no version history yet: run `cleo docs migrate` to record its current bytes as the head (T14329)'
              : ''),
          fix: docUid === null ? 'cleo docs migrate' : `cleo docs fetch ${shellQuote(slug)}`,
        },
      };
    }
    // T14329: by content hash (blob store, then the legacy tree), whatever the key layout.
    const baseBytes = readVerifiedBlobBytes(resolveCleoDir(projectRoot), version.contentHash);
    if (baseBytes === null) {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape the declared base's bytes are unreadable; nothing was written
          code: 'E_DOC_BASE_UNKNOWN',
          message:
            `base version '${params.baseVersionUid}' bytes for slug '${slug}' cannot be read ` +
            '(no verified copy in the blob store or the legacy tree) — re-fetch the doc and retry',
          fix: `cleo docs fetch ${shellQuote(slug)}`,
        },
      };
    }
    // T16080: a merge needs text on both sides. A base that is the current head has nothing
    // to merge, so the text replaces it whole; an older one cannot be honoured.
    const head =
      ref.headVersionUid !== null
        ? await getConduitAttachmentVersion(projectRoot, ref.headVersionUid)
        : null;
    const headBytes = head && readVerifiedBlobBytes(resolveCleoDir(projectRoot), head.contentHash);
    const oversized =
      baseBytes.length > MAX_DOC_TEXT_BYTES || (headBytes?.length ?? 0) > MAX_DOC_TEXT_BYTES;
    const baseText = oversized ? null : utf8TextOf(baseBytes);
    if (baseText !== null && (!headBytes || utf8TextOf(headBytes) !== null)) {
      baseSections = splitDocIntoSections(baseText);
    } else if (params.baseVersionUid !== ref.headVersionUid) {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape a stale base cannot be merged when it or the head is not text; refused before any write
          code: 'E_DOC_BASE_UNSUPPORTED',
          message: oversized
            ? 'The base or current version is too large to merge. Fetch the current version before replacing it whole.'
            : `base version '${params.baseVersionUid}' is behind the current version of '${slug}', and the ${baseText === null ? 'base' : 'current version'} is not text, so the edit cannot be merged; nothing was written. ` +
              'Re-fetch the doc, then retry with its metadata.headVersionUid as the base to replace the current version whole',
          fix: `cleo docs fetch ${shellQuote(slug)}`,
        },
      };
    }
  }

  // T12945: superseded is absorbing (docs.lifecycle.transitions). Leaving it —
  // an explicit --status, or a content edit's draft default — would hold here
  // while every synced peer keeps the doc superseded, so it is refused. Any
  // content edit is refused too, even with --status superseded: it would write
  // a new superseded row without its successor link.
  if (oldRow.lifecycleStatus === 'superseded' && (status !== 'superseded' || !statusOnly)) {
    return {
      ok: false,
      error: {
        code: 'E_INVALID_STATUS', // @sync-invariant docs.lifecycle.transitions
        message: `doc '${slug}' is superseded${oldRow.supersededBy ? ` (by ${oldRow.supersededBy})` : ''}; a superseded doc cannot change its status or content — add the new content as a new doc and name it the successor with \`cleo docs update ${shellQuote(slug)} --status superseded --superseded-by NEW_SLUG\``,
        fix: `cleo docs update ${shellQuote(slug)} --status superseded --superseded-by NEW_SLUG`,
      },
    };
  }

  // T14657: resolve the successor (live slug or alias) before any write.
  let successor: { slug: string; rowId: string } | null = null;
  if (successorRef !== undefined) {
    const next = await resolveDocRef(projectRoot, successorRef);
    if (!next) {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape an unknown successor slug is refused before any write
          code: 'E_NOT_FOUND',
          message: `successor '${successorRef}' does not match any doc — add it first (\`cleo docs add\`), then name it with --superseded-by`,
          fix: `cleo docs add OWNER_ID FILE --slug ${shellQuote(successorRef)}`,
        },
      };
    }
    if (next.slug === slug) {
      return {
        ok: false,
        error: {
          // @sync-invariant none:input-shape a doc cannot supersede itself; refused before any write
          code: 'E_INVALID_INPUT',
          message: `doc '${slug}' cannot be its own successor — name the doc that replaces it`,
          fix: `cleo docs update ${shellQuote(slug)} --status superseded --superseded-by NEW_SLUG`,
        },
      };
    }
    successor = { slug: next.slug, rowId: next.ownRow.id };
  }

  const previousAttachmentId = oldRow.id;
  const previousSha256 = guarded ? ref.sha256 : oldRow.sha256;
  const incomingSha256 = buf === null ? previousSha256 : sha256Of(buf);

  // T13842: the row written below is what `docs fetch` reads, so it must hold
  // the HEAD text, not the incoming bytes — after a stale-base merge the head
  // carries a concurrent writer's edit the incoming bytes lack. The merge is
  // PREVIEWED here (the real projection, rolled back), the row is written from
  // its result, and the projection is committed only after the row write
  // succeeded, so a failed blob or row write never leaves the head advanced
  // over an old row. Text bodies only (T13688); binary files stay whole-doc.
  // A failed preview writes the incoming bytes and leaves the head unchanged.
  let projectionInput: ProjectDocUpdateInput | null = null;
  if (guarded && text !== null && incomingSha256 !== previousSha256) {
    // A conditional replacement cannot merge into a different head. Commit the projection once.
    projectionInput = {
      slug,
      authorAgentId: attachedBy,
      content: text,
      ...(params.message !== undefined ? { changeSummary: params.message } : {}),
    };
  } else if (
    text !== null &&
    buf !== null &&
    params.dryRun !== true &&
    incomingSha256 !== previousSha256
  ) {
    try {
      const { previewDocUpdateThroughSections } = await import('./section-write-path.js');
      // T13734: link the pre-update bytes to the doc before the first projection.
      const priorVersionUid = await recordPriorVersionOnAdopt(
        projectRoot,
        slug,
        oldRow,
        attachedBy,
      );
      // T13356 AC4: the real session id drives lease acquire/renew, so a
      // lease dies honestly with its session (TTL bound, holder-only renew).
      // Gate 16: the bound session is resolved via resolveBoundSession —
      // never a bare getActiveSession().
      const boundSession = await resolveBoundSession(projectRoot);
      const input: ProjectDocUpdateInput = {
        slug,
        authorAgentId: attachedBy,
        content: text,
        ...(boundSession !== null ? { sessionId: boundSession.session.id } : {}),
        ...(params.message !== undefined ? { changeSummary: params.message } : {}),
        ...(priorVersionUid !== null ? { parentVersionUid: priorVersionUid } : {}),
        // T13674: the declared base replaces the previous head as the
        // single-writer/concurrent discriminator, so a stale base merges
        // (append) or conflicts (non-append) instead of re-seeding over a
        // concurrent writer's landed edit.
        ...(baseSections !== undefined ? { baseSections } : {}),
      };
      // T13881: the preview ROLLS BACK on the process-wide shared native handle,
      // so a write another in-process writer lands on that handle during its
      // awaits would be rolled back with it. Two guards: (1) every tracked
      // background op (graph nodes, hook dispatches, mirrors) settles first,
      // and the preview is skipped if one is still running; (2) the preview
      // runs on the handle's writer queue (scheduleTaskBackground), so accessor
      // transactions and committed background effects queued meanwhile start
      // only after its rollback.
      const { settleBackgroundOps } = await import('../store/background-ops.js');
      const pending = await settleBackgroundOps(PREVIEW_SETTLE_BUDGET_MS);
      if (pending > 0) {
        // @sync-invariant none:input-shape caught just below: the preview is skipped and the incoming bytes are written; nothing is rejected
        throw new Error(`${pending} background write(s) still running; the preview is skipped`);
      }
      const native = getNativeTasksDb(projectRoot);
      if (!native) {
        // @sync-invariant none:input-shape caught just below: without the store handle the preview is skipped and the incoming bytes are written; nothing is rejected
        throw new Error('tasks database is not initialised');
      }
      const { scheduleTaskBackground } = await import('../store/sqlite-data-accessor.js');
      const queued: { preview?: DocUpdatePreview } = {};
      await scheduleTaskBackground(native, async () => {
        queued.preview = await previewDocUpdateThroughSections(projectRoot, input);
      });
      const preview = queued.preview;
      if (preview === undefined) {
        // @sync-invariant none:input-shape caught just below: an empty preview skips the projection and the incoming bytes are written; nothing is rejected
        throw new Error('the merge preview returned nothing');
      }
      // The head is the merged text when this write would advance it; when it
      // loses the head race (an explicit lower HLC) the head stays where it is.
      const headText = preview.wouldAdvance
        ? preview.mergedText
        : await readCurrentHeadText(projectRoot, slug);
      if (headText === null) {
        // @sync-invariant none:input-shape caught just below: an unreadable head skips the projection and the incoming bytes are written; nothing is rejected
        throw new Error('the current conduit head text is unreadable');
      }
      if (headText !== text) buf = Buffer.from(headText, 'utf-8');
      projectionInput = input;
    } catch (previewErr) {
      pushWarning({
        // @sync-invariant none:input-shape the warning only reports that the section projection was skipped; the incoming bytes are written as before and nothing is rejected
        code: 'W_DOC_PROJECTION_FAILED',
        message:
          `section merge preview failed for slug '${slug}' — the incoming bytes are written and the conduit head is unchanged: ` +
          (previewErr instanceof Error ? previewErr.message : String(previewErr)),
      });
    }
  }
  const newSha256 = buf === null ? previousSha256 : sha256Of(buf);
  const wouldChange =
    newSha256 !== previousSha256 ||
    oldRow.lifecycleStatus !== status ||
    (successor !== null && oldRow.supersededBy !== successor.rowId);

  // The body schema is checked on new bytes; a lifecycle-only change keeps
  // the stored body, which was checked when it was written.
  if (buf !== null && oldRow.type !== null && oldRow.type !== undefined) {
    const check = validateDocBody(oldRow.type, buf);
    if (!check.ok) {
      const missingList = check.missing.join(', ');
      if (params.strict === true) {
        return {
          ok: false,
          error: {
            code: 'E_DOC_SCHEMA_MISMATCH',
            message:
              `body for kind '${oldRow.type}' is missing required section(s): ${missingList} — ` +
              `add a '## <name>' heading for each (${check.missing.map((m) => `## ${m}`).join(', ')}) ` +
              (hasFile
                ? 'to the file, then re-run the fix'
                : 'to the body, then re-run the fix piping the corrected body on stdin') +
              '. Dropping --strict would write the body as-is with a W_DOC_SCHEMA_MISMATCH warning.',
            details: { kind: oldRow.type, missing: check.missing, strict: true },
            // T14668: the same --strict update with every original flag; it
            // succeeds once the body carries the missing sections.
            fix: `cleo docs update ${shellQuote(slug)}${strictRerunFlags(params)} --strict`,
          },
        };
      }
      pushWarning({
        code: 'W_DOC_SCHEMA_MISMATCH',
        message: `body for kind '${oldRow.type}' is missing required section(s): ${missingList}. Add '--strict' to fail on schema violations.`,
      });
    }
  }

  if (params.dryRun === true) {
    const summary = wouldChange
      ? `dry-run: slug '${slug}' would be changed`
      : `dry-run: slug '${slug}' would be left untouched`;
    return {
      ok: true,
      result: {
        slug,
        type: oldRow.type ?? null,
        attachmentId: oldRow.id,
        previousAttachmentId,
        sha256: newSha256,
        previousSha256,
        changed: false,
        lifecycleStatus: status,
        updatedAt: nowIso,
        version: await countDocVersions(projectRoot, slug, oldRow.docVersion),
        squashed: false,
        summary,
        ownerVersion: getCanonicalCleoVersion(projectRoot),
        docVersion: oldRow.docVersion,
        dryRun: true,
        wouldWrite: false,
        wouldChange,
      },
    };
  }

  // NOOP fast-path: identical content. Still surface the lifecycle status
  // update if the caller asked for one, and still write an audit entry so
  // operators can see the noop attempt. A lifecycle-only update (no new
  // bytes, T12654) always takes this path.
  if (buf === null || incomingSha256 === previousSha256) {
    // T14657: a successor writes the same link the deprecated `docs supersede`
    // did (status, superseded_by and the successor's supersedes, one
    // transaction, both identity rows mirrored).
    const supersedes =
      successor !== null &&
      (oldRow.lifecycleStatus !== status || oldRow.supersededBy !== successor.rowId);
    const setLifecycle = async () => {
      if (oldRow.lifecycleStatus === status) return;
      await db
        .update(docsAttachments)
        .set({ lifecycleStatus: status })
        .where(eq(docsAttachments.id, oldRow.id))
        .run();
      const { mirrorConduitDocMeta } = await import('../store/conduit-doc-history.js');
      await mirrorConduitDocMeta(projectRoot, { rowId: oldRow.id });
    };
    if (guarded) {
      const { withConduitDocWriteTransaction } = await import('../store/conduit-doc-history.js');
      const { scheduleTaskBackground } = await import('../store/sqlite-data-accessor.js');
      const handle = getNativeTasksDb(projectRoot);
      if (!handle) return stale();
      try {
        await scheduleTaskBackground(handle, () =>
          withConduitDocWriteTransaction(projectRoot, async () => {
            await requireCurrent();
            await setLifecycle();
          }),
        );
      } catch (err) {
        if (err instanceof DocChanged) return stale();
        // @sync-invariant none:local-only pass on storage failures after rollback
        throw err;
      }
    } else if (successor !== null) {
      if (supersedes) {
        await supersedeDoc(projectRoot, { oldSlug: slug, newSlug: successor.slug });
      }
    } else {
      await setLifecycle();
    }
    // T16080: running the same command again finishes a graph projection that
    // failed. `supersedeDoc` above projects its own link.
    if (!supersedes) {
      const { projectDocumentVersion } = await import('./projection.js');
      await projectDocumentVersion(projectRoot, successor?.slug ?? slug, attachedBy);
    }
    const { readDocHeadVersionUid } = await import('./fetch-result.js');
    const noopHead = guarded
      ? (ref.headVersionUid ?? undefined)
      : await readDocHeadVersionUid(projectRoot, slug);
    const auditPath = join(projectRoot, DOCS_VERSIONING_AUDIT_FILE);
    const squashed = writeOrSquashAudit({
      auditPath,
      slug,
      now,
      revision: {
        ts: nowIso,
        previousSha256,
        sha256: newSha256,
        changed: false,
        ...(params.message !== undefined ? { message: params.message } : {}),
        lifecycleStatus: status,
        attachedBy,
        ...(successor !== null ? { supersededBy: successor.slug } : {}),
      },
    });
    return {
      ok: true,
      result: {
        slug,
        type: oldRow.type ?? null,
        attachmentId: oldRow.id,
        previousAttachmentId,
        sha256: newSha256,
        previousSha256,
        changed: false,
        lifecycleStatus: status,
        updatedAt: nowIso,
        version: await countDocVersions(projectRoot, slug, oldRow.docVersion),
        squashed,
        summary:
          successor !== null
            ? `slug '${slug}' is superseded by '${successor.slug}' (bytes unchanged)`
            : status === oldRow.lifecycleStatus
              ? `slug '${slug}' was left untouched (bytes and lifecycle status unchanged)`
              : `slug '${slug}' bytes unchanged but lifecycle status changed from '${oldRow.lifecycleStatus}' to '${status}'`,
        ownerVersion: getCanonicalCleoVersion(projectRoot),
        docVersion: oldRow.docVersion,
        ...(successor !== null ? { supersededBy: successor.slug } : {}),
        ...(noopHead !== undefined ? { headVersionUid: noopHead } : {}),
      },
    };
  }

  // Write the new blob to disk BEFORE the transaction so failure here
  // never leaves committed DB state pointing at missing bytes (AC3).
  // Orphaned blob files are harmless — they're content-addressed, so a
  // future put of the same content will reuse the file rather than
  // creating a duplicate.
  // T13918: a file keeps the type `docs add` infers from its extension (a
  // `.md` stays text/markdown, read back as `content`), not octet-stream.
  // Inline edits to an HTML page must not turn it into a plain text attachment.
  const mime = hasFile
    ? mimeFromPath(params.file as string)
    : textAttachmentMime(ref.row.attachmentJson)?.split(';')[0] === 'text/html'
      ? 'text/html'
      : 'text/plain';
  // T13357: re-derive mention links from the new body; topics carry over
  // from the old row (labels do not flow through the update path).
  const derivedRelatedTasks =
    buf !== null && hasContent
      ? linksJsonOrNull(deriveDocLinks(buf.toString('utf-8')).relatedTasks)
      : (oldRow.relatedTasks ?? null);
  // Contract-compliant BlobAttachment shape (T11262). Historic rows used
  // {name, blobId} which violated the canonical {sha256, storageKey} shape
  // defined in `@cleocode/contracts/attachment.ts` and broke read paths that
  // call `.split('/')` on `storageKey`. Compute the storage key from the SHA
  // + MIME so reads can derive the on-disk path without re-resolving.
  const newStorageKey = `${newSha256.slice(0, 2)}/${newSha256.slice(2)}${extFromMime(mime)}`;
  const newAttachmentValue = {
    kind: 'blob' as const,
    sha256: newSha256,
    storageKey: newStorageKey,
    mime,
    size: buf.length,
  };
  // Validate against the canonical contract before persisting — any future
  // shape drift fails fast at the writer chokepoint (T11262 Part 3).
  blobAttachmentSchema.parse(newAttachmentValue);
  const newAttachmentJson = JSON.stringify(newAttachmentValue);
  const newBlobPath = blobPath(newSha256, mime, projectRoot);

  try {
    await mkdir(join(newBlobPath, '..'), { recursive: true });
    await writeFile(newBlobPath, buf);
  } catch (cause) {
    return {
      ok: false,
      error: {
        code: 'E_FILE_ERROR',
        message: `failed to write new blob for slug '${slug}': ${cause instanceof Error ? cause.message : String(cause)}`,
        fix: 'cleo docs doctor',
      },
    };
  }

  // Verify the blob was written correctly by reading it back and comparing
  // the SHA-256 digest. Runs BEFORE the DB transaction so a disk failure
  // never leaves committed state pointing at missing bytes (AC3 / T11055).
  {
    const { readFile } = await import('node:fs/promises');
    let writtenBuf: Buffer;
    try {
      writtenBuf = await readFile(newBlobPath);
    } catch (cause) {
      return {
        ok: false,
        error: {
          code: 'E_FILE_ERROR',
          message: `blob was reported as written for slug '${slug}' but cannot be read back: ${cause instanceof Error ? cause.message : String(cause)}`,
          fix: 'cleo docs doctor',
        },
      };
    }
    const writtenSha256 = sha256Of(writtenBuf);
    if (writtenSha256 !== newSha256) {
      return {
        ok: false,
        error: {
          code: 'E_FILE_ERROR',
          message: `blob integrity check failed for slug '${slug}': expected sha256 ${newSha256.slice(0, 12)}... but read-back sha256 is ${writtenSha256.slice(0, 12)}... — storage is internally inconsistent`,
          fix: 'cleo docs doctor',
        },
      };
    }
  }

  // T13362/T13653/T13657: mirror the verified bytes into the content-addressed
  // blob store — the canonical read location since the legacy tree's read
  // paths retired. An existing target is RE-HASHED, never trusted on
  // existence alone: a truncated leftover from an interrupted pre-atomic
  // write is replaced from these verified bytes, a matching one is skipped
  // (content-addressed dedup). The write goes through the shared atomic
  // writer (unique tmp + rename), so a crash never leaves a partial file
  // that later runs would count as present.
  {
    const blobStoreFile = join(resolveCleoDir(projectRoot), 'blobs', 'blobs', newSha256);
    if (!fileBytesMatchSha256(blobStoreFile, newSha256)) {
      try {
        await writeFileAtomic({ path: blobStoreFile, content: buf });
      } catch (cause) {
        return {
          ok: false,
          error: {
            // @sync-invariant none:local-only a failed local blob-mirror write rolls the whole update back; no synced row was written
            code: 'E_FILE_ERROR',
            message: `failed to mirror new blob into the blob store for slug '${slug}': ${cause instanceof Error ? cause.message : String(cause)}`,
            fix: 'cleo docs doctor',
          },
        };
      }
    }
  }

  const nativeDb = getNativeTasksDb(projectRoot);
  if (!nativeDb) {
    return {
      ok: false,
      error: {
        code: 'E_INVALID_INPUT',
        message: 'tasks database is not initialised',
        fix: 'cleo doctor',
      },
    };
  }

  const { withConduitDocWriteTransaction, mirrorConduitDocMeta } = await import(
    '../store/conduit-doc-history.js'
  );
  const recordBinary =
    text === null ? (await import('./section-write-path.js')).recordBinaryDocUpdate : null;
  const draftBytes = buf;
  let newAttachmentId = oldRow.id;
  const writeRows = async () => {
    // Read owners and shared content under the same lock as the slug move.
    const oldRefs = await db
      .select()
      .from(attachmentRefs)
      .where(eq(attachmentRefs.attachmentId, oldRow.id))
      .all();

    // T14288 AC2: the new bytes may already be ANOTHER doc's content (two docs
    // whose heads are identical). Moving this slug onto that row would take it
    // from the other doc. A text doc resolves through its identity and head
    // (the projection below lands the head on these bytes), so it keeps its own
    // registry row and slug, and the shared content row stays the other doc's.
    // Binary revisions also have a head and must not take a different doc's slug.
    const sharedRow = await db
      .select()
      .from(docsAttachments)
      .where(eq(docsAttachments.sha256, newSha256))
      .get();
    // Returning to shared historical bytes keeps the live identity row too:
    // re-slugging those bytes could redirect another doc's stale incoming edges.
    const ownHistory =
      (projectionInput !== null || recordBinary !== null) && sharedRow !== undefined
        ? await db
            .select({ uid: conduitAttachmentVersions.uid })
            .from(conduitAttachmentVersions)
            .innerJoin(
              conduitAttachments,
              eq(conduitAttachments.uid, conduitAttachmentVersions.attachmentUid),
            )
            .where(
              and(
                eq(conduitAttachments.slug, slug),
                eq(conduitAttachmentVersions.contentHash, newSha256),
              ),
            )
            .get()
        : undefined;
    const keepsOwnRow =
      (projectionInput !== null || recordBinary !== null) &&
      sharedRow !== undefined &&
      (ownHistory !== undefined || (sharedRow.slug !== null && sharedRow.slug !== slug));

    if (keepsOwnRow && sharedRow) {
      newAttachmentId = sharedRow.id;
      // The doc's own row keeps its slug and owners and takes the update's
      // metadata; the shared content row is left exactly as it was.
      await db
        .update(docsAttachments)
        .set({
          lifecycleStatus: status,
          docVersion: oldRow.docVersion + 1,
          relatedTasks: derivedRelatedTasks,
          ownerVersion: getCanonicalCleoVersion(projectRoot),
        })
        .where(eq(docsAttachments.id, oldRow.id))
        .run();
      await mirrorConduitDocMeta(projectRoot, { rowId: oldRow.id });
    } else {
      const existingNewRow = sharedRow;
      if (existingNewRow && existingNewRow.slug !== slug) {
        await preserveIncomingSupersessionOnReuse(db, projectRoot, existingNewRow.id, slug);
      }

      // 1. Clear the slug on the old row so the UNIQUE INDEX is free.
      await db
        .update(docsAttachments)
        .set({ slug: null })
        .where(eq(docsAttachments.id, oldRow.id))
        .run();

      // 2. Insert OR update the new-sha256 row. If a row already exists
      //    for this sha256 (rare — same bytes already stored under a
      //    different slug), reuse it and just transfer the slug onto it.
      if (existingNewRow) {
        newAttachmentId = existingNewRow.id;
        await db
          .update(docsAttachments)
          .set({
            slug,
            type: oldRow.type ?? null,
            lifecycleStatus: status,
            docVersion: oldRow.docVersion + 1,
            topics: oldRow.topics ?? null,
            relatedTasks: derivedRelatedTasks,
          })
          .where(eq(docsAttachments.id, existingNewRow.id))
          .run();
      } else {
        newAttachmentId = randomUUID();
        await db
          .insert(docsAttachments)
          .values({
            id: newAttachmentId,
            sha256: newSha256,
            attachmentJson: newAttachmentJson,
            createdAt: nowIso,
            refCount: 0,
            slug,
            ...(oldRow.type ? { type: oldRow.type } : {}),
            lifecycleStatus: status,
            ownerVersion: getCanonicalCleoVersion(projectRoot),
            docVersion: oldRow.docVersion + 1,
            topics: oldRow.topics ?? null,
            relatedTasks: derivedRelatedTasks,
          })
          .run();
      }

      // 3. Carry every existing ref over to the new row so the slug stays
      //    reachable from the same owners. We skip rows that already exist
      //    on the new row (idempotent re-runs).
      let refsAdded = 0;
      for (const ref of oldRefs) {
        const dup = await db
          .select()
          .from(attachmentRefs)
          .where(
            and(
              eq(attachmentRefs.attachmentId, newAttachmentId),
              eq(attachmentRefs.ownerType, ref.ownerType),
              eq(attachmentRefs.ownerId, ref.ownerId),
            ),
          )
          .get();
        if (dup) continue;
        await db
          .insert(attachmentRefs)
          .values({
            attachmentId: newAttachmentId,
            ownerType: ref.ownerType,
            ownerId: ref.ownerId,
            attachedAt: nowIso,
            attachedBy,
          })
          .run();
        refsAdded += 1;
      }
      if (refsAdded > 0) {
        await db
          .update(docsAttachments)
          .set({
            refCount: (existingNewRow?.refCount ?? 0) + refsAdded,
          })
          .where(eq(docsAttachments.id, newAttachmentId))
          .run();
      }

      // T14565: the doc's supersession edges move with its slug. The new row
      // takes the old row's pointers, and every doc that names this one (the
      // docs it superseded, the doc that superseded it) names the new row.
      const repointed = rehomeSupersessionEdges(db, oldRow.id, newAttachmentId);

      // T14288: the doc's identity row carries the new row's metadata, in the
      // same transaction (a first update adopts the doc later, in the
      // projection, with this metadata). T14565: so do the identity rows of
      // the docs whose pointer just moved.
      await mirrorConduitDocMeta(projectRoot, { rowId: newAttachmentId });
      for (const rowId of repointed) await mirrorConduitDocMeta(projectRoot, { rowId });
    }
    if (recordBinary !== null) {
      await recordPriorVersionOnAdopt(projectRoot, slug, oldRow, attachedBy);
      await recordBinary(projectRoot, {
        slug,
        authorAgentId: attachedBy,
        contentHash: newSha256,
        size: draftBytes.length,
        replacedSha256: previousSha256,
        ...(params.message !== undefined ? { changeSummary: params.message } : {}),
      });
    }
  };

  let binaryHead: string | undefined;
  let committed: ProjectDocUpdateResult | undefined;
  if (guarded) {
    const { scheduleTaskBackground } = await import('../store/sqlite-data-accessor.js');
    const { projectDocUpdateThroughSections } = await import('./section-write-path.js');
    try {
      committed = await scheduleTaskBackground(nativeDb, async () => {
        if (projectionInput === null) {
          await withConduitDocWriteTransaction(projectRoot, async () => {
            await requireCurrent();
            await writeRows();
            const saved = await resolveDocRef(db, slug, { quiet: true });
            if (!saved?.headVersionUid || saved.sha256 !== newSha256) {
              // @sync-invariant none:input-shape a conditional binary replacement must advance the expected document
              throw new DocChanged();
            }
            binaryHead = saved.headVersionUid;
          });
          return undefined;
        }
        return projectDocUpdateThroughSections(projectRoot, projectionInput, {
          async beforeProjection() {
            await requireCurrent();
            return recordPriorVersionOnAdopt(projectRoot, slug, oldRow, attachedBy);
          },
          async writeRegistry(projected) {
            if (
              !projected.head.advanced ||
              projected.conflicts.length ||
              projected.version.contentHash !== newSha256
            ) {
              // @sync-invariant none:input-shape conditional replacement cannot silently commit different bytes
              throw new DocChanged();
            }
            await writeRows();
          },
        });
      });
    } catch (err) {
      if (err instanceof DocChanged) return stale();
      // @sync-invariant none:local-only storage failures propagate after transaction rollback
      throw err;
    }
  } else {
    await withConduitDocWriteTransaction(projectRoot, writeRows);
  }

  // Audit log entry (best-effort).
  const auditPath = join(projectRoot, DOCS_VERSIONING_AUDIT_FILE);
  const squashed = writeOrSquashAudit({
    auditPath,
    slug,
    now,
    revision: {
      ts: nowIso,
      previousSha256,
      sha256: newSha256,
      changed: true,
      ...(params.message !== undefined ? { message: params.message } : {}),
      lifecycleStatus: status,
      attachedBy,
    },
  });

  // T13357: refresh the wikilinks edge table after the write. Best-effort —
  // a graph rebuild failure must not fail the completed update.
  try {
    const { rebuildDocsWikilinks, syncDocBodyWikilinks } = await import('./wikilinks.js');
    // T14113: the new body's `[[slug]]` links become `links-to` edges.
    if (buf !== null && (hasContent || isScannableTextMime(mime))) {
      await syncDocBodyWikilinks(slug, extractWikilinkTargets(buf.toString('utf-8')), {
        projectRoot,
      });
    }
    await rebuildDocsWikilinks({ projectRoot });
  } catch (rebuildErr) {
    // T13711: drizzle interpolates the full SQL + params into err.message
    // (~900 KB on axiom-app) — warn with the bounded driver cause, never the
    // parameter dump.
    const { boundedErrorMessage } = await import('../lib/error-message.js');
    process.emitWarning(
      `docs wikilinks rebuild failed after update of slug '${slug}': ${boundedErrorMessage(rebuildErr)}`,
    );
  }

  // T13842: commit the previewed projection now that the row holds its text.
  // T13604: a recorded conflict is threaded into the result envelope and a
  // stderr warning names the sections — the update reports changed:true, so
  // without this the caller would never learn their edit is not in the head.
  let sectionConflicts: DocsSectionConflict[] | undefined;
  let leaseNotices: DocsSectionLeaseNotice[] | undefined;
  let staleBaseMerged = false;
  if (projectionInput !== null) {
    try {
      const { projectDocUpdateThroughSections } = await import('./section-write-path.js');
      const projection =
        committed ?? (await projectDocUpdateThroughSections(projectRoot, projectionInput));
      const committedText = projection.head.advanced
        ? projection.mergedText
        : await readVersionText(projectRoot, projection.head.head.headVersionUid);
      if (committedText !== buf.toString('utf-8')) {
        pushWarning({
          // @sync-invariant none:input-shape the warning only reports that another writer landed between the preview and the commit; both versions are kept and nothing is rejected
          code: 'W_DOC_HEAD_DIVERGED',
          message:
            `slug '${slug}': another writer landed between the merge preview and its commit — the doc row holds the previewed text, ` +
            `the conduit head is ${projection.head.head.headVersionUid}. Re-fetch (\`cleo docs fetch ${slug}\`) and re-apply if needed.`,
        });
      }
      // T13674: the declared base was superseded AND at least one edited
      // section composed into the head — its text is the merge of the
      // caller's edit and a concurrent writer's. A section that only
      // conflicted merged nothing, so it is reported as a conflict alone.
      const conflicted = new Set(projection.conflicts.map((c) => c.sectionId));
      staleBaseMerged =
        params.baseVersionUid !== undefined &&
        projection.previousHeadVersionUid !== null &&
        params.baseVersionUid !== projection.previousHeadVersionUid &&
        projection.sectionsModified.some((id) => !conflicted.has(id));
      if (staleBaseMerged) {
        pushWarning({
          // @sync-invariant none:input-shape the warning only names a merge the CRDT projection already performed (docs.head.max-hlc); it rejects nothing and writes nothing
          code: 'W_DOC_STALE_BASE',
          message:
            `slug '${slug}' was updated against a superseded base — a concurrent writer's edit was merged ` +
            'into the head. Re-fetch (`cleo docs fetch ' +
            slug +
            '`) before your next edit so it is authored against the current head.',
        });
      }
      if (projection.conflicts.length > 0) {
        sectionConflicts = projection.conflicts.map((c) => ({
          sectionId: c.sectionId,
          incomingVersionUid: c.incomingVersionUid,
          projectionVersionUid: c.projectionVersionUid,
        }));
        pushWarning({
          // @sync-invariant none:input-shape the warning only NAMES a conflict the CRDT projection already recorded (docs.head.max-hlc); it rejects nothing and writes nothing
          code: 'W_DOC_SECTION_CONFLICT',
          message:
            `concurrent section edit(s) on slug '${slug}' did not merge into the conduit head: ` +
            projection.conflicts
              .map(
                (c) =>
                  `section '${c.sectionId}' (incoming version ${c.incomingVersionUid} kept in history; head keeps projection version ${c.projectionVersionUid})`,
              )
              .join('; '),
        });
      }
      if (projection.leaseNotices.length > 0) {
        leaseNotices = projection.leaseNotices.map((n) => ({
          sectionId: n.sectionId,
          holder: n.holder,
          sessionId: n.sessionId,
          expiresAt: n.expiresAt,
        }));
        pushWarning({
          // @sync-invariant none:input-shape the warning only NAMES an advisory lease held by another session (T13356); it rejects nothing and writes nothing
          code: 'W_DOC_SECTION_LEASED',
          message:
            `section lease(s) held by another session on slug '${slug}' (advisory — your edit still landed): ` +
            projection.leaseNotices
              .map((n) => `section '${n.sectionId}' held by ${n.holder} until ${n.expiresAt}`)
              .join('; '),
        });
      }
    } catch (projectionErr) {
      const { readDocHeadVersionUid: readHead } = await import('./fetch-result.js');
      const head = await readHead(projectRoot, slug);
      pushWarning({
        // @sync-invariant none:input-shape the warning only reports a failed projection commit after the row write; the row and the version history are intact and nothing is rejected
        code: 'W_DOC_PROJECTION_FAILED',
        message:
          `slug '${slug}': the doc row was written from the previewed merge, but committing the section projection failed ` +
          `(${projectionErr instanceof Error ? projectionErr.message : String(projectionErr)}); the conduit head stays at ${head ?? 'none'} — re-run the update to land it`,
      });
    }
  }

  // T16080: the new version's node, owner links and `supersedes` edge, once the
  // head is committed; it never throws.
  const { projectDocumentVersion } = await import('./projection.js');
  await projectDocumentVersion(projectRoot, slug, attachedBy);

  const { readDocHeadVersionUid } = await import('./fetch-result.js');
  const headVersionUid =
    committed?.head.head.headVersionUid ??
    binaryHead ??
    (await readDocHeadVersionUid(projectRoot, slug));
  return {
    ok: true,
    result: {
      slug,
      type: oldRow.type ?? null,
      attachmentId: newAttachmentId,
      previousAttachmentId,
      sha256: newSha256,
      previousSha256,
      changed: true,
      lifecycleStatus: status,
      updatedAt: nowIso,
      version: await countDocVersions(projectRoot, slug, oldRow.docVersion + 1),
      squashed,
      summary: `slug '${slug}' was changed — content replaced${params.message ? ` ("${params.message}")` : ''}`,
      ownerVersion: getCanonicalCleoVersion(projectRoot),
      docVersion: oldRow.docVersion + 1,
      ...(sectionConflicts !== undefined ? { sectionConflicts } : {}),
      ...(leaseNotices !== undefined ? { leaseNotices } : {}),
      ...(staleBaseMerged ? { staleBaseMerged: true as const } : {}),
      ...(headVersionUid !== undefined ? { headVersionUid } : {}),
    },
  };
}

/**
 * How long a docs update waits for tracked background writes to settle before
 * it previews a merge (T13881). A write still running after this is not
 * rolled back by the preview: the preview is skipped instead.
 */
const PREVIEW_SETTLE_BUDGET_MS = 5_000;

/**
 * A conduit version's text, read from its content-addressed blob (T13842).
 * `null` when the version or its bytes cannot be read; the caller then keeps
 * the incoming bytes.
 */
async function readVersionText(projectRoot: string, versionUid: string): Promise<string | null> {
  const { getConduitAttachmentVersion } = await import('../store/conduit-doc-history.js');
  const version = await getConduitAttachmentVersion(projectRoot, versionUid);
  if (!version) return null;
  return (
    readVerifiedBlobBytes(resolveCleoDir(projectRoot), version.contentHash)?.toString('utf-8') ??
    null
  );
}

/** The current conduit head's text for a slug (T13842), or `null` when it has none or it is unreadable. */
async function readCurrentHeadText(projectRoot: string, slug: string): Promise<string | null> {
  const { getConduitDocHead, resolveConduitDocUid } = await import(
    '../store/conduit-doc-history.js'
  );
  const docUid = await resolveConduitDocUid(projectRoot, slug);
  const head = docUid !== null ? await getConduitDocHead(projectRoot, docUid) : null;
  return head !== null ? readVersionText(projectRoot, head.headVersionUid) : null;
}

/**
 * Give a doc that `docs add` just stored its identity, first version and head
 * (T14329): the conduit uid, a root version holding exactly the stored bytes,
 * and the head projection, so `docs fetch` carries `metadata.headVersionUid`
 * and the expected-base fence works from the first edit. Text bodies are
 * projected through the section CRDT layer (as an update is); binary bodies
 * get a direct root version. Idempotent.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param input - The new doc's slug, author and stored bytes.
 * @returns The doc uid and its head version uid.
 * @task T14329
 */
export async function recordNewDocIdentity(
  projectRoot: string,
  input: { slug: string; authorAgentId: string; bytes: Buffer },
): Promise<{ docUid: string; headVersionUid: string }> {
  const { projectDocCreate } = await import('./section-write-path.js');
  // Oversized HTML and other large text retain a byte-exact head without building a Loro document.
  const text = input.bytes.length <= MAX_DOC_TEXT_BYTES ? utf8TextOf(input.bytes) : null;
  return projectDocCreate(projectRoot, { ...input, text });
}

/**
 * The doc's version count from its version DAG (T14288): every
 * `conduit_attachment_versions` row of the doc's uid. The docs-versioning
 * audit log is audit-only and is never read for it. A doc with no history
 * yet reports `fallback` (its registry row's counter).
 *
 * @internal
 */
async function countDocVersions(
  projectRoot: string,
  slug: string,
  fallback: number,
): Promise<number> {
  const { listConduitAttachmentVersions, resolveConduitDocUid } = await import(
    '../store/conduit-doc-history.js'
  );
  const uid = await resolveConduitDocUid(projectRoot, slug);
  if (uid === null) return fallback;
  const count = (await listConduitAttachmentVersions(projectRoot, uid)).length;
  return count > 0 ? count : fallback;
}

/**
 * Record a doc's pre-update bytes as its root conduit version (T13734).
 *
 * The first text update adopts a doc into the conduit history family, and the
 * projection only records the NEW content — the update also moves the slug to
 * a new `attachments` row, so nothing linked the prior version to the doc and
 * `docs versions` could not list it. When the slug has no conduit doc yet and
 * the prior row's blob bytes are on disk, this adopts the doc and appends a
 * root version carrying the prior hash; the caller passes the returned uid as
 * the projection's parent, giving the history v1 → v2.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param slug - The doc slug being updated.
 * @param oldRow - The pre-update `attachments` row.
 * @param authorAgentId - Agent recorded as the root version's author.
 * The doc is adopted with the prior row's `created_at` as its birth even when
 * the bytes are missing, so its uid matches on every device (T13586).
 *
 * @returns The root version uid, or `null` when the doc already has conduit
 *   history or the prior row has no resolvable blob bytes.
 * @internal
 */
async function recordPriorVersionOnAdopt(
  projectRoot: string,
  slug: string,
  oldRow: typeof docsAttachments.$inferSelect,
  authorAgentId: string,
): Promise<string | null> {
  const { appendConduitAttachmentVersion, ensureConduitDoc, resolveConduitDocUid } = await import(
    '../store/conduit-doc-history.js'
  );
  if ((await resolveConduitDocUid(projectRoot, slug)) !== null) return null;
  // T14329: the prior bytes by content hash (blob store, then the legacy
  // tree); the legacy key layout when the row has one, else the content address.
  let storageKey = `sha256:${oldRow.sha256}`;
  try {
    const prior = blobAttachmentSchema.safeParse(JSON.parse(oldRow.attachmentJson));
    if (prior.success && prior.data.storageKey) storageKey = prior.data.storageKey;
  } catch {
    // an unparseable row keeps the content-address key
  }
  const bytes = readVerifiedBlobBytes(resolveCleoDir(projectRoot), oldRow.sha256) ?? undefined;
  // T13586: adopt with the PRE-update row's birth even without local bytes —
  // the slug already points at this device's new row, so letting the
  // projection adopt would stamp a per-device birth and mint a per-device uid.
  const { uid } = await ensureConduitDoc(projectRoot, {
    slug,
    authorAgentId,
    content: bytes ?? Buffer.alloc(0),
    legacyBirth: oldRow.createdAt,
    legacySha256: oldRow.sha256,
  });
  if (bytes === undefined) return null;
  const tokens = bytes
    .toString('utf-8')
    .split(/\s+/)
    .filter((w) => w.length > 0).length;
  const root = await appendConduitAttachmentVersion(projectRoot, {
    attachmentUid: uid,
    parentVersionUid: null,
    authorAgentId,
    storageKey,
    contentHash: oldRow.sha256,
    originalSize: bytes.length,
    compressedSize: bytes.length,
    tokens,
    changeType: 'create',
    changeSummary: `prior version of '${slug}' recorded on first update (T13734)`,
    tokensAdded: tokens,
  });
  return root.uid ?? null;
}

/**
 * Either append a new audit line OR squash this revision onto the most
 * recent line for the same slug, depending on the 5-minute squash window.
 *
 * Returns `true` when the entry was squashed.
 *
 * @internal
 */
function writeOrSquashAudit(opts: {
  auditPath: string;
  slug: string;
  now: Date;
  revision: AuditRevision;
}): boolean {
  const { auditPath, slug, now, revision } = opts;
  const candidate = readSquashCandidate(auditPath, slug, now);
  if (candidate) {
    const updated: AuditLine = {
      ...candidate.entry,
      lastAt: revision.ts,
      revisions: [...candidate.entry.revisions, revision],
    };
    rewriteAuditLine(auditPath, candidate.index, updated);
    return true;
  }
  appendNewAuditLine(auditPath, {
    op: 'docs.update',
    slug,
    firstAt: revision.ts,
    lastAt: revision.ts,
    revisions: [revision],
  });
  return false;
}

// `mimeFromPath` is exported for the dispatch layer when the new content
// arrives via a file path (the layer derives an attachment.name + mime
// before calling updateDocBySlug). Keeping it in this module avoids a
// duplicate copy elsewhere.
export { mimeFromPath as docsUpdateMimeFromPath };
