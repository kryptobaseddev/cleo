/**
 * Attachment store repair routine — janitor-safe, dry-run capable.
 *
 * Detects and resolves two classes of orphan that can arise from crashes or
 * prior ordering bugs (pre-T11997):
 *
 *   (1) **row-without-file** — an `attachments` row exists but the blob file
 *       on disk is absent.  The row is MARKED (lifecycleStatus → 'archived',
 *       summary updated) rather than deleted — metadata is preserved for
 *       url-kind rows that are re-fetchable.  Amendment 2 (adversarial review).
 *       A superseded row is reported and left as it is: archiving it would make
 *       a replaced doc look current again (T16409).
 *
 *   (2) **file-without-row** — a blob file on disk has no corresponding row in
 *       the `attachments` table AND is not referenced by any of the doc
 *       storage surfaces (tasks.db attachments, blobs manifest.db,
 *       docs-publications.json, and the conduit doc-history family —
 *       `conduit_attachment_versions` / `conduit_attachments`, T13596).
 *       Eligible for deletion only after the grace period elapses.
 *       Amendment 3 (adversarial review).
 *
 *       T13653: the publications-ledger read FAILS CLOSED — an unreadable
 *       ledger deletes nothing (every candidate is treated as potentially
 *       published), never an empty protection set.
 *
 * Amendment 1 (config restore): handled separately in config-repair.ts via
 * `repairConfigFile`.
 *
 * Output contract:
 *   - Silent by default — NO console output; callers read the returned result.
 *   - Writes one JSONL line per action to `.cleo/audit/attachment-repair.jsonl`.
 *   - Returns a structured {@link RepairResult} so the janitor (T11995) can
 *     report counts without parsing the audit log.
 *   - Converges on repeated runs: a fully-healthy store produces zero actions.
 *
 * @task T11997
 * @epic T11992
 */

import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { eq } from 'drizzle-orm';
import { resolveCleoDir } from '../paths.js';
import { collectBlobGarbage, isTombstoned, restoreBlob, unpinBlob } from './blob-keep.js';
import { listConduitHistorySha256Set, mirrorConduitDocMeta } from './conduit-doc-history.js';
import { noteRemovedFiles } from './snapshot-files.js';
import { getDb, getNativeTasksDb } from './sqlite.js';
import { attachments } from './tasks-schema.js';
import { assertTwinCollapseWritable } from './twin-collapse.js';

// ─── Public types ─────────────────────────────────────────────────────────────

/** One action taken (or that would be taken in dry-run) by the repair routine. */
export interface RepairAction {
  /** What happened. */
  readonly kind:
    | 'mark-row-without-file'
    | 'keep-superseded-row-without-file'
    | 'delete-unreferenced-blob'
    | 'skip-grace-period'
    | 'skip-referenced-blob';
  /** SHA-256 of the affected blob (64 hex chars, or '' when n/a). */
  readonly sha256: string;
  /** Attachment row ID, when the row exists. */
  readonly attachmentId?: string;
  /** Absolute path to the on-disk blob file, when applicable. */
  readonly filePath?: string;
  /** Human-readable reason. */
  readonly reason: string;
}

/** Structured result of {@link repairAttachmentStore}. */
export interface RepairResult {
  /**
   * Whether any mutations were (or would be) made.
   * `false` when the store is fully healthy or `dryRun` had nothing to fix.
   */
  readonly mutated: boolean;
  /** `true` when this was a dry-run invocation (no writes performed). */
  readonly dryRun: boolean;
  /** Rows-without-files found (and marked, or would-mark). */
  readonly rowsWithoutFilesCount: number;
  /** Superseded rows without a file: reported, and left superseded (T16409). */
  readonly supersededRowsWithoutFilesCount: number;
  /** Unreferenced blob files deleted (or would-delete). */
  readonly unreferencedBlobsDeletedCount: number;
  /** Blobs skipped because they are still within the grace period. */
  readonly gracePeriodSkipCount: number;
  /** Blobs skipped because they appear in a secondary reference surface. */
  readonly referencedSkipCount: number;
  /** All actions, in order. */
  readonly actions: readonly RepairAction[];
}

// ─── Options ──────────────────────────────────────────────────────────────────

/** Options for {@link repairAttachmentStore}. */
export interface RepairOptions {
  /**
   * When `true`, analyse the store and return what would happen but do NOT
   * write any changes.  Default: `false`.
   */
  readonly dryRun?: boolean;
  /**
   * Minimum age in milliseconds before an unreferenced on-disk blob is
   * eligible for deletion.  Default: 5 minutes (300 000 ms).
   *
   * The grace period exists to avoid racing against an in-flight `put` that
   * has written the file but not yet committed the row.
   */
  readonly gracePeriodMs?: number;
  /**
   * Working directory (project root) for resolving `.cleo/` paths.
   * Defaults to `process.cwd()`.
   */
  readonly cwd?: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/** Default grace period (5 minutes). */
const DEFAULT_GRACE_PERIOD_MS = 5 * 60 * 1_000;

/**
 * Default age of a tombstone (this build's last deref) before its blob may be
 * deleted (T12535). An explicit `gracePeriodMs` applies to tombstones too.
 */
const DEFAULT_TOMBSTONE_GRACE_MS = 24 * 60 * 60 * 1_000;

/** Audit log file, relative to project root. */
const REPAIR_AUDIT_FILE = '.cleo/audit/attachment-repair.jsonl';

/** Marker added to `summary` of rows with missing blobs. */
const MISSING_FILE_SUMMARY_PREFIX = '[repair:missing-blob]';

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Compute the sha256 from a blob on-disk layout entry.
 *
 * On-disk layout: `.cleo/attachments/sha256/<2-char-prefix>/<62-char-rest>.<ext>`
 * The sha256 is the concatenation of the prefix directory name and the filename stem.
 */
function sha256FromBlobPath(prefixDir: string, filename: string): string {
  const stem = filename.includes('.') ? filename.slice(0, filename.lastIndexOf('.')) : filename;
  return `${prefixDir}${stem}`;
}

/**
 * Read the publication ledger and return all blob SHA-256 hashes that appear
 * in it, so we never declare a published blob unreferenced.
 *
 * Reads the `docs_publications` store rows (T13362) — the deprecated
 * `.cleo/docs-publications.json` sidecar is seeded into the table on first
 * access by the publications-store shim, so the store is always at least as
 * complete as the legacy file.
 *
 * FAILS CLOSED: returns `null` when the ledger cannot be read. An unreadable
 * ledger must NOT silently degrade to an empty protection set — the sweep
 * treats `null` as "everything is potentially published" and deletes nothing
 * (T13653 review).
 */
async function readPublicationsSha256Set(cwd: string): Promise<Set<string> | null> {
  const { readDocsPublicationSha256Set } = await import('../docs/publications-store.js');
  try {
    return await readDocsPublicationSha256Set(cwd);
  } catch {
    return null;
  }
}

/**
 * Check whether the blobs manifest.db blob store references the given sha256.
 *
 * The llmtxt BlobFsAdapter stores bytes at `<projectRoot>/.cleo/blobs/blobs/<sha256-hex>`.
 * A file at that path means the manifest store has this blob — checking the path is
 * lighter than opening the SQLite manifest.db and avoids a hard CleoBlobStore dependency.
 */
function isInBlobManifest(sha256: string, cleoDir: string): boolean {
  // BlobFsAdapter convention: bytes at <store .cleo>/blobs/blobs/<full-sha256-hex>.
  // T14134: `cleoDir` is the resolved store (a worktree's parent project).
  const blobFile = join(cleoDir, 'blobs', 'blobs', sha256);
  return existsSync(blobFile);
}

/** Append one JSON line to the repair audit log. */
async function appendAuditLine(projectRoot: string, entry: Record<string, unknown>): Promise<void> {
  const auditPath = join(projectRoot, REPAIR_AUDIT_FILE);
  await mkdir(join(auditPath, '..'), { recursive: true });
  await appendFile(auditPath, `${JSON.stringify(entry)}\n`, 'utf-8');
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Scan the attachment store for orphans and optionally repair them.
 *
 * This function is designed for janitor consumption (T11995).  Call it with
 * `dryRun: true` first to preview what would change, then without `dryRun` to
 * apply.  The function is idempotent: running it repeatedly on a healthy store
 * returns `{ mutated: false, actions: [] }`.
 *
 * @param opts - Repair options (see {@link RepairOptions}).
 * @returns Structured {@link RepairResult} — no console output.
 *
 * @example
 * ```ts
 * import { repairAttachmentStore } from '@cleocode/core/store/attachment-repair';
 *
 * const result = await repairAttachmentStore({ dryRun: true });
 * if (result.rowsWithoutFilesCount > 0) {
 *   console.log(`${result.rowsWithoutFilesCount} rows would be marked`);
 *   await repairAttachmentStore({ dryRun: false }); // apply
 * }
 * ```
 *
 * @task T11997
 */
export async function repairAttachmentStore(opts?: RepairOptions): Promise<RepairResult> {
  const dryRun = opts?.dryRun ?? false;
  const gracePeriodMs = opts?.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
  const cwd = opts?.cwd ?? process.cwd(); // CWD-OK: explicit project-root parameter

  const cleoDir = resolveCleoDir(cwd);
  const db = await getDb(cwd);
  // T12535: fail fast on a store degraded by a failed twin collapse.
  if (!dryRun) assertTwinCollapseWritable(db, 'attachments');
  const now = Date.now();
  const actions: RepairAction[] = [];

  // ── Phase 1: rows-without-files ─────────────────────────────────────────────

  const allRows = await db.select().from(attachments).all();

  for (const row of allRows) {
    // Only blob/local-file kinds store bytes on disk; url + llms-txt + llmtxt-doc
    // are by-reference — their absence on disk is expected.
    let attachment: { kind: string; mime?: string } | null = null;
    try {
      attachment = JSON.parse(row.attachmentJson) as { kind: string; mime?: string };
    } catch {
      // Malformed row — skip
      continue;
    }

    if (attachment.kind !== 'blob' && attachment.kind !== 'local-file') {
      continue;
    }

    // Derive on-disk path using the same sharding logic as attachment-store.ts
    const prefix = row.sha256.slice(0, 2);
    const rest = row.sha256.slice(2);
    const mime = attachment.mime ?? 'application/octet-stream';
    const base = mime.split(';')[0]?.trim() ?? mime;
    const MIME_TO_EXT: Record<string, string> = {
      'text/markdown': '.md',
      'text/plain': '.txt',
      'text/html': '.html',
      'text/css': '.css',
      'text/javascript': '.js',
      'application/json': '.json',
      'application/pdf': '.pdf',
      'application/zip': '.zip',
      'application/octet-stream': '.bin',
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'image/svg+xml': '.svg',
      'audio/mpeg': '.mp3',
      'video/mp4': '.mp4',
    };
    const ext = MIME_TO_EXT[base] ?? '.bin';
    const filePath = join(cleoDir, 'attachments', 'sha256', prefix, `${rest}${ext}`);

    // T12535: an older build may have unlinked the file; the keep-link holds it.
    if (!existsSync(filePath) && !restoreBlob(cleoDir, row.sha256, filePath)) {
      // superseded is absorbing (docs.lifecycle.transitions, T12945), as in `docs doctor`.
      const superseded = row.lifecycleStatus === 'superseded';
      const action: RepairAction = {
        kind: superseded ? 'keep-superseded-row-without-file' : 'mark-row-without-file',
        sha256: row.sha256,
        attachmentId: row.id,
        filePath,
        reason: superseded
          ? 'Blob file absent at expected path; the row stays superseded'
          : 'Blob file absent at expected path; row marked archived to preserve metadata',
      };
      actions.push(action);

      if (!dryRun && superseded) {
        await appendAuditLine(cwd, {
          ts: new Date().toISOString(),
          event: `attachment-repair:${action.kind}`,
          attachmentId: row.id,
          sha256: row.sha256,
          filePath: relative(cwd, filePath),
          summary: 'Row left superseded; blob file absent',
        });
      } else if (!dryRun) {
        // Mark the row: set lifecycleStatus = 'archived', prepend marker to summary
        const existingSummary = row.summary ?? '';
        const newSummary = existingSummary.startsWith(MISSING_FILE_SUMMARY_PREFIX)
          ? existingSummary
          : `${MISSING_FILE_SUMMARY_PREFIX} ${existingSummary}`.trim();

        await db
          .update(attachments)
          .set({
            lifecycleStatus: 'archived',
            summary: newSummary,
          })
          .where(eq(attachments.id, row.id))
          .run();
        await mirrorConduitDocMeta(cwd, { rowId: row.id }); // T14288

        await appendAuditLine(cwd, {
          ts: new Date().toISOString(),
          event: 'attachment-repair:mark-row-without-file',
          attachmentId: row.id,
          sha256: row.sha256,
          filePath: relative(cwd, filePath),
          summary: 'Row marked archived; blob file absent',
        });
      }
    }
  }

  // ── Phase 2: files-without-rows (unreferenced blobs on disk) ────────────────

  const sha256Dir = join(cleoDir, 'attachments', 'sha256');
  const rowSha256Set = new Set(allRows.map((r) => r.sha256));
  // T12535: an older CLEO build still writes the bare `attachments` table; a
  // blob only its rows name (not merged yet) is referenced too.
  try {
    const bareRows = (getNativeTasksDb(cwd)?.prepare('SELECT sha256 FROM attachments').all() ??
      []) as Array<{ sha256: string }>;
    for (const r of bareRows) rowSha256Set.add(r.sha256);
  } catch {
    // no bare table
  }
  const publicationsSha256Set = await readPublicationsSha256Set(cwd);
  // T13596: version/merged-text blobs are referenced by the conduit
  // doc-history family, not by the legacy tables, the publications ledger
  // or the blobs manifest — without this set the sweep below deletes
  // history content as "unreferenced".
  const conduitHistorySha256Set = await listConduitHistorySha256Set(cwd);

  let gracePeriodSkipCount = 0;
  let referencedSkipCount = 0;
  let unreferencedBlobsDeletedCount = 0;

  if (existsSync(sha256Dir)) {
    let prefixDirs: string[] = [];
    try {
      prefixDirs = await readdir(sha256Dir);
    } catch {
      // Directory unreadable — skip phase 2
      prefixDirs = [];
    }

    for (const prefixDir of prefixDirs) {
      const prefixPath = join(sha256Dir, prefixDir);
      let files: string[] = [];
      try {
        files = await readdir(prefixPath);
      } catch {
        continue;
      }

      for (const filename of files) {
        const sha256 = sha256FromBlobPath(prefixDir, filename);

        // Validate it looks like a sha256 (sanity guard)
        if (!/^[0-9a-f]{64}$/.test(sha256)) continue;

        // Already referenced by an attachments row (either table)
        if (rowSha256Set.has(sha256)) continue;

        // T13596: referenced by the conduit doc-history family (a version
        // or merged-text blob) — history content, never swept.
        if (conduitHistorySha256Set.has(sha256)) {
          referencedSkipCount++;
          actions.push({
            kind: 'skip-referenced-blob',
            sha256,
            filePath: join(prefixPath, filename),
            reason: 'Referenced in conduit_attachment_versions / conduit_attachments (doc history)',
          });
          continue;
        }

        // T12535: tombstoned by this build's last deref; phase 3 decides.
        if (isTombstoned(cleoDir, sha256)) continue;

        const filePath = join(prefixPath, filename);

        // Check grace period
        let fileMtimeMs = 0;
        try {
          const s = await stat(filePath);
          fileMtimeMs = s.mtimeMs;
        } catch {
          continue;
        }

        if (now - fileMtimeMs < gracePeriodMs) {
          gracePeriodSkipCount++;
          const action: RepairAction = {
            kind: 'skip-grace-period',
            sha256,
            filePath,
            reason: `File too new (age=${Math.round((now - fileMtimeMs) / 1000)}s, grace=${Math.round(gracePeriodMs / 1000)}s)`,
          };
          actions.push(action);
          continue;
        }

        // T13653: an UNREADABLE publications ledger fails closed — the blob is
        // treated as potentially published and nothing is deleted.
        if (publicationsSha256Set === null || publicationsSha256Set.has(sha256)) {
          referencedSkipCount++;
          const action: RepairAction = {
            kind: 'skip-referenced-blob',
            sha256,
            filePath,
            reason:
              publicationsSha256Set === null
                ? 'Publications ledger unreadable — failing closed (T13653); blob treated as published'
                : 'Referenced in docs-publications.json ledger',
          };
          actions.push(action);
          continue;
        }

        // Check blobs manifest.db (llmtxt)
        const inManifest = isInBlobManifest(sha256, cleoDir);
        if (inManifest) {
          referencedSkipCount++;
          const action: RepairAction = {
            kind: 'skip-referenced-blob',
            sha256,
            filePath,
            reason: 'Referenced in blobs/manifest.db',
          };
          actions.push(action);
          continue;
        }

        // Truly unreferenced — eligible for deletion
        const action: RepairAction = {
          kind: 'delete-unreferenced-blob',
          sha256,
          filePath,
          reason: `Not referenced by attachments table, blobs manifest, docs-publications ledger, or conduit doc history`,
        };
        actions.push(action);

        if (!dryRun) {
          try {
            await unlink(filePath);
            unpinBlob(cleoDir, sha256);
            noteRemovedFiles(cleoDir, [
              filePath,
              join(cleoDir, 'attachments', 'keep', sha256.slice(0, 2), sha256.slice(2)),
            ]);
            unreferencedBlobsDeletedCount++;
          } catch {
            // Best-effort — if the file disappears between scan and delete, that's fine
          }

          await appendAuditLine(cwd, {
            ts: new Date().toISOString(),
            event: 'attachment-repair:delete-unreferenced-blob',
            sha256,
            filePath: relative(cwd, filePath),
            summary: 'Unreferenced blob file deleted after grace period',
          });
        } else {
          unreferencedBlobsDeletedCount++;
        }
      }
    }
  }

  // ── Phase 3: keep-links (T12535) ───────────────────────────────────────────
  // Tombstoned blobs and keep-links whose content neither table names any
  // more are deleted once past the grace period.
  const garbage = collectBlobGarbage(
    cleoDir,
    (sha256) => rowSha256Set.has(sha256) || conduitHistorySha256Set.has(sha256),
    opts?.gracePeriodMs ?? DEFAULT_TOMBSTONE_GRACE_MS,
    now,
    dryRun,
  );
  for (const sha256 of garbage.deleted) {
    unreferencedBlobsDeletedCount++;
    actions.push({
      kind: 'delete-unreferenced-blob',
      sha256,
      filePath: join(cleoDir, 'attachments', 'keep', sha256.slice(0, 2), sha256.slice(2)),
      reason: 'Tombstoned or orphaned keep-link past the grace period; no row in either table',
    });
  }

  const rowsWithoutFilesCount = actions.filter((a) => a.kind === 'mark-row-without-file').length;
  const supersededRowsWithoutFilesCount = actions.filter(
    (a) => a.kind === 'keep-superseded-row-without-file',
  ).length;
  const mutated = !dryRun && (rowsWithoutFilesCount > 0 || unreferencedBlobsDeletedCount > 0);

  return {
    mutated,
    dryRun,
    rowsWithoutFilesCount,
    supersededRowsWithoutFilesCount,
    unreferencedBlobsDeletedCount,
    gracePeriodSkipCount,
    referencedSkipCount,
    actions,
  };
}
