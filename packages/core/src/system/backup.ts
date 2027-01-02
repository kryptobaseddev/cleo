/**
 * Backup and restore core module.
 *
 * Produces full-`.cleo/` snapshots containing the consolidated project store
 * (cleo.db), config.json and project-info.json, plus the docs byte surfaces
 * (T13704: `.cleo/blobs/` manifest + bytes and the `.cleo/attachments/` byte
 * tree docs fetch reads), using the safest available method for each file
 * type:
 *
 *   - SQLite databases: `VACUUM INTO` via the live native handle (see
 *     {@link ../store/sqlite-backup.ts}). This is the ONLY safe way to
 *     snapshot a WAL-mode SQLite database while it is open — raw filesystem
 *     copies can capture torn writes or stale WAL frames.
 *
 *   - JSON files: atomic tmp-then-rename via {@link atomicWriteSync} so a
 *     partial write can never corrupt the backup target.
 *
 * Snapshots are recorded under `.cleo/backups/sqlite/` with a JSON sidecar
 * (`{backupId}.meta.json`) enumerating which files were captured and how.
 * Restores read the same sidecars and materialize each file back into the
 * live `.cleo/` directory.
 *
 * This is the backing store for the `cleo backup` and `cleo restore backup`
 * CLI verbs (see packages/cleo/src/cli/commands/backup.ts and restore.ts).
 *
 * ## Canonical backup path (T10315 · ADR-013 §10 · Saga T10281 / Epic T10284)
 *
 * Both this module and {@link ../store/sqlite-backup.ts} (the auto session-end
 * snapshotter) write to the SAME directory: `.cleo/backups/sqlite/`. The two
 * producers use distinguishable filename schemes that coexist:
 *
 *   - `vacuumIntoBackupAll` writes ONE `tasks-YYYYMMDD-HHmmss.db` per run for
 *     the unified project store (no sidecar); older `brain-*` / `conduit-*`
 *     files predate T13891.
 *   - `createBackup` writes `<file>.<backupId>` + `<backupId>.meta.json`,
 *     where `backupId = <type>-YYYYMMDD-HHmmss` (matching the same local-time
 *     timestamp format).
 *
 * The legacy `.cleo/backups/snapshot/` directory is retained as a read-only
 * fallthrough for one deprecation window — `listSystemBackups` enumerates
 * both directories and tags legacy entries via `legacy: true`, and
 * `restoreBackup` searches the legacy directory if no candidate is found in
 * the canonical directory. A one-time `DeprecationWarning` fires when the
 * legacy directory is consulted.
 *
 * @task T4783
 * @task T5158 — extended to use VACUUM INTO for .db files and atomicWrite for JSON
 * @task T10315 — ratified `.cleo/backups/sqlite/` as the single canonical path
 *                (ADR-013 §10). The previous `.cleo/backups/snapshot/` is now
 *                a deprecated read-only fallthrough for one release.
 * @task T13724 — per-target capture failures (e.g. the T12687 worktree-build
 *                VACUUM INTO denial) are recorded in the meta sidecar under
 *                `captureErrors` instead of being silently dropped.
 */

import { randomBytes } from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { StoreRestoreResult } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { shellQuote } from '../lib/shell-quote.js';
import { getLogger } from '../logger.js';
import { resolveStoreCleoDir } from '../paths.js';
import {
  applyBackupByteCap,
  type BackupContent,
  type BackupSidecar,
  backupMadeAt,
  backupStampTime,
  droppedContentNotice,
  formatBackupTimestamp,
  keepBackupSet,
  projectOfBackup,
  readBackupContent,
  readMarkerSnapshots,
  releaseBackupSet,
  rotateBackupDir,
  sessionEndKeptReason,
  whyBackupStays,
} from '../store/backup-sidecar.js';
import {
  backupDocsBytes,
  type DocsBytesMeta,
  sweepDocsBytePool,
} from '../store/docs-bytes-backup.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';
import type { AbandonableLock } from '../store/lock.js';
import { stampStoreSnapshot } from '../store/recover-malformed-db.js';
import type { RestoreCandidate } from '../store/restore-store.js';
import { getNativeDb } from '../store/sqlite.js';
import { listSqliteBackupsAll } from '../store/sqlite-backup.js';
import {
  assertOwnerStoreRewriteConfirmed,
  assertRestoreTargetConfirmed,
} from '../store/worktree-isolation-guard.js';

/** Default max backup snapshots per backup type directory. */
const DEFAULT_MAX_SNAPSHOTS = 10;

/**
 * Canonical backup directory name (relative to `.cleo/`). All new backups
 * write here; reads fall through to the legacy directory below for one
 * deprecation window.
 *
 * @task T10315
 */
const CANONICAL_BACKUP_SUBDIR = 'sqlite';

/**
 * Legacy backup directory name (relative to `.cleo/`). Retained read-only
 * for one release after T10315 (ADR-013 §10 deprecation window).
 *
 * @task T10315
 */
const LEGACY_BACKUP_SUBDIR = 'snapshot';

/**
 * Module-level flag: have we already emitted the legacy-directory
 * DeprecationWarning during this process? Used to ensure the warning fires
 * exactly once per process even when both `listSystemBackups` and
 * `restoreBackup` consult the legacy directory.
 *
 * @task T10315
 */
let _legacyWarningEmitted = false;

/**
 * Emit the legacy-directory deprecation warning exactly once per process.
 *
 * @task T10315
 */
function emitLegacyDeprecationWarning(): void {
  if (_legacyWarningEmitted) return;
  _legacyWarningEmitted = true;
  // Node's emitWarning de-duplicates by (message, code) pair within a single
  // process, so even if a downstream consumer calls this we won't double-warn.
  process.emitWarning(
    'Reading SQLite backups from `.cleo/backups/snapshot/` — this path is ' +
      'deprecated and will be removed in the release after T10315. New ' +
      'backups now write to `.cleo/backups/sqlite/`. See ADR-013 §10.',
    {
      type: 'DeprecationWarning',
      code: 'CLEO_BACKUP_LEGACY_SNAPSHOT_DIR',
    },
  );
}

/** Internal: reset the once-flag (test seam). */
export function _resetLegacyWarningOnce(): void {
  _legacyWarningEmitted = false;
}

/**
 * A `<type>-YYYYMMDD-HHmmss` backup id not yet used in `dir`. Two backups of
 * one type within the same second got the same id, so the second's VACUUM
 * INTO failed and its cleanup deleted the first backup's store copy (T14158).
 * The stamp moves forward a second at a time, keeping the format readers parse.
 */
function freeBackupId(dir: string, type: string, now: Date): string {
  for (let t = now.getTime(); ; t += 1000) {
    const id = `${type}-${formatBackupTimestamp(new Date(t))}`;
    const taken =
      existsSync(join(dir, `${id}.meta.json`)) ||
      existsSync(join(dir, `${PROJECT_STORE_BACKUP_FILE}.${id}`));
    if (!taken) return id;
  }
}

/** How many fresh ids a backup tries when another writer took its id first. */
const BACKUP_ID_ATTEMPTS = 5;

/** `true` for the error a no-clobber publish throws when the target exists. */
function isTargetTaken(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'EEXIST';
}

/**
 * VACUUM INTO a fresh temp file beside `destPath` (WAL flushed first). Only
 * that temp is removed on failure: an existing file at `destPath` is never
 * touched (T14158).
 *
 * @returns The temp path, or `null` without a handle.
 */
function snapshotToTemp(
  db: { exec: (sql: string) => void } | null,
  destPath: string,
  target: string,
): string | null {
  if (!db) return null;
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const temp = `${destPath}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
    stampStoreSnapshot(db, temp, target);
    // Persist the acknowledgement now; a later refused restore must not flush it into live.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (err) {
    // A failed VACUUM INTO can leave a partial (often empty) file (T13245).
    rmSync(temp, { force: true });
    throw err;
  }
  return temp;
}

/**
 * Publish `temp` as `final` only if `final` does not exist (EEXIST otherwise).
 * A hard link is atomic and never replaces; where links are unsupported, an
 * exclusive copy is the fallback. The caller removes `temp` (T14158).
 */
function publishNoClobber(temp: string, final: string): void {
  try {
    linkSync(temp, final);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV') throw err;
    copyFileSync(temp, final, constants.COPYFILE_EXCL);
  }
}

/**
 * Snapshot `db` to `destPath` without ever replacing an existing file there:
 * a taken target throws EEXIST and leaves it intact (T14158).
 */
function safeSqliteSnapshot(
  db: { exec: (sql: string) => void } | null,
  destPath: string,
  target: string,
): boolean {
  const temp = snapshotToTemp(db, destPath, target);
  if (temp === null) return false;
  try {
    publishNoClobber(temp, destPath);
  } finally {
    rmSync(temp, { force: true });
  }
  return true;
}

/**
 * Synchronous atomic write: writes to a sibling `.tmp` file and renames on
 * success. Mirrors the behavior of `write-file-atomic` but in a sync flavor
 * suitable for `createBackup()` which has a sync contract throughout its
 * call chain.
 *
 * On rename failure the tmp file is best-effort cleaned up. Throws on the
 * originating error so callers can decide how to handle the backup partial.
 */
function atomicWriteSync(destPath: string, data: Buffer | string): void {
  mkdirSync(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, destPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
}

/**
 * A backup target that existed but failed to capture (T13724): e.g. the
 * project store whose `VACUUM INTO` the T12687 worktree-build authorizer
 * refuses, or a JSON file that could not be read. Recorded in the meta
 * sidecar under `captureErrors` so a partial backup — especially a
 * store-less one — is never silent. Mirrors how `docsBytes.error` records
 * a failed docs capture.
 */
export interface BackupCaptureError {
  /** The backup target that failed (e.g. `cleo.db`, `config.json`). */
  target: string;
  /** Why the capture failed (the thrown error's message). */
  error: string;
}

/** Result shape returned by {@link createBackup}. */
export interface BackupResult {
  /** Recovery snapshots kept past rotation, with the evidence that pins each one. */
  retainedSnapshots?: Readonly<Record<string, string>>;
  /** Unique backup identifier (timestamped). */
  backupId: string;
  /** Absolute path to the directory containing the snapshot files. */
  path: string;
  /** ISO-8601 timestamp when the backup was created. */
  timestamp: string;
  /** Backup category (`snapshot`, `safety`, `migration`). */
  type: string;
  /** Files that were successfully captured into this backup. */
  files: string[];
  /** Why the copy was discarded instead of published (T13293), when it was. */
  skipped?: string;
  /**
   * Per-target capture failures (T13724), present only when at least one
   * target that existed could not be captured. Also recorded in the meta
   * sidecar; the CLI surfaces these as `W_BACKUP_CAPTURE_FAILED` warnings.
   */
  captureErrors?: BackupCaptureError[];
  /** Said once when it holds none, or far fewer, of the tasks an earlier backup holds (T16817). */
  dropped?: string;
}

/** Result shape returned by {@link restoreBackup}. */
export interface RestoreResult {
  /** Whether any files were actually restored (false if none matched). */
  restored: boolean;
  /** The backup identifier that was restored. */
  backupId: string;
  /** ISO-8601 timestamp of the original backup. */
  timestamp: string;
  /** File names that were successfully restored back into `.cleo/`. */
  filesRestored: string[];
}

/**
 * Create a backup of the canonical CLEO data files.
 *
 * Produces safe copies via VACUUM INTO (for SQLite) and atomicWrite
 * (for JSON) into `.cleo/backups/sqlite/`. Writes a `{backupId}.meta.json`
 * sidecar describing the snapshot.
 *
 * The backup file naming uses the unified `YYYYMMDD-HHmmss` local-time format
 * (matching `sqlite-backup.ts:formatTimestamp`) so all snapshot files in
 * `.cleo/backups/sqlite/` share one timestamp convention. The `type` field
 * (`snapshot` by default) is embedded in the `backupId` to distinguish manual
 * snapshots from auto-snapshots and from `safety`/`migration` backups.
 *
 * Opens both `tasks.db` and `brain.db` through their canonical drizzle
 * accessors before snapshotting so that the native DB handles are live
 * when `safeSqliteSnapshot` asks for them. This makes the function
 * self-contained — callers do not need to pre-open the DBs.
 *
 * Async because opening the database engines requires async migration
 * reconciliation (ADR-012). The CLI dispatch layer awaits this result.
 *
 * @task T10315 — write target moved from `.cleo/backups/snapshot/` to
 *                `.cleo/backups/sqlite/` per ADR-013 §10.
 */
export async function createBackup(
  projectRoot: string,
  opts?: {
    type?: string;
    note?: string;
    /**
     * Maximum number of backup files to keep per type directory.
     * Oldest files are rotated out when this cap is exceeded.
     * Defaults to {@link DEFAULT_MAX_SNAPSHOTS} (10).
     *
     * @task T9194
     */
    maxSnapshots?: number;
    /**
     * Write every file of this backup into this directory instead of
     * `.cleo/backups/sqlite/`. A destination backup sits outside the
     * snapshot window: it never rotates or sweeps that window, and nothing
     * there rotates it.
     *
     * @task T13209
     */
    destination?: string;
    /** Keep it from every rotation until {@link releaseBackup}, and why (T16713). */
    keep?: string;
  },
): Promise<BackupResult> {
  const cleoDir = resolveStoreCleoDir(projectRoot);
  const btype = opts?.type || 'snapshot';
  const now = new Date();
  const timestamp = now.toISOString();
  // Unified `YYYYMMDD-HHmmss` local-time stamp — matches
  // `sqlite-backup.ts:formatTimestamp`. The `type` discriminates manual
  // snapshots from auto-VACUUM-INTO files in the SAME directory.
  const backupDir = opts?.destination
    ? resolve(opts.destination)
    : join(cleoDir, 'backups', CANONICAL_BACKUP_SUBDIR);
  let backupId = freeBackupId(backupDir, btype, now);

  if (!existsSync(backupDir)) {
    mkdirSync(backupDir, { recursive: true });
  }

  // Open the project store so getNativeDb returns its live handle. Best
  // effort: if it fails, the JSON files are still backed up. A dynamic import
  // keeps drizzle out of test suites that mock the store layer.
  let openError: string | undefined;
  try {
    const { getDb } = await import('../store/sqlite.js');
    await getDb(projectRoot);
  } catch (err) {
    openError = err instanceof Error ? err.message : String(err);
  }

  /**
   * Per-file backup strategy. SQLite files go through `safeSqliteSnapshot`
   * (VACUUM INTO), JSON files through `atomicWrite`. Anything not in this
   * table is skipped.
   */
  const sqliteTargets: Array<{
    file: string;
    getDb: () => { exec: (sql: string) => void } | null;
  }> = [
    // T13245: ONE copy of the project store. `.cleo/cleo.db` holds the tasks,
    // brain and conduit tables; the old `tasks.db`/`brain.db` labels were two
    // identical copies of it (still read by every reader).
    { file: PROJECT_STORE_BACKUP_FILE, getDb: () => getNativeDb(projectRoot) },
  ];
  const jsonTargets: string[] = ['config.json', 'project-info.json'];
  const backedUp: string[] = [];
  /**
   * T13724: per-target capture failures. A target that existed but failed to
   * capture lands here (and in the meta sidecar) instead of being dropped,
   * so a store-less backup is visible instead of plausible-looking.
   */
  const captureErrors: BackupCaptureError[] = [];

  // T16589: goals live in files and the store holds their copy: bring it up to date first.
  const { copyGoalsNow } = await import('../goal/copy-stamp.js');
  const goalsMissing = await copyGoalsNow(projectRoot);
  if (goalsMissing) captureErrors.push({ target: 'goals', error: goalsMissing });

  // SQLite via VACUUM INTO.
  for (const target of sqliteTargets) {
    // These are compatibility labels, not source paths. Post-E6 both canonical
    // accessors point at cleo.db; absence of legacy files says nothing about
    // source availability. The project-bound native handle is authoritative.
    // The store may legitimately not exist (a fresh project) — that is a
    // skip, not a failure. Existing-but-uncapturable is the failure.
    const storePath = resolveDualScopeDbPath('project', projectRoot);
    const storePresent = existsSync(storePath);
    try {
      let ok = false;
      for (let attempt = 1; ; attempt++) {
        try {
          const native = openError === undefined ? target.getDb() : null;
          ok = safeSqliteSnapshot(native, join(backupDir, `${target.file}.${backupId}`), storePath);
          break;
        } catch (err) {
          // Another writer published this id first: its backup stays, take the next id.
          if (!isTargetTaken(err) || attempt >= BACKUP_ID_ATTEMPTS) throw err;
          backupId = freeBackupId(backupDir, btype, now);
        }
      }
      if (ok) {
        backedUp.push(target.file);
      } else if (storePresent) {
        captureErrors.push({
          target: target.file,
          error: openError ?? 'no live store handle: the store open failed before the snapshot',
        });
      }
    } catch (err) {
      // T13724: e.g. the T12687 worktree-build guard refuses the VACUUM INTO
      // (the destination ATTACH inherits the refused-store decision). The
      // backup remains partial but the missing store must be recorded, not
      // swallowed — a backup of only config.json is not a store backup.
      captureErrors.push({
        target: target.file,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // JSON via atomic write.
  for (const file of jsonTargets) {
    const src = join(cleoDir, file);
    if (!existsSync(src)) continue;
    const dest = join(backupDir, `${file}.${backupId}`);
    try {
      const content = readFileSync(src);
      atomicWriteSync(dest, content);
      backedUp.push(file);
    } catch (err) {
      captureErrors.push({
        target: file,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (captureErrors.length > 0) {
    getLogger('backup').warn({ backupId, captureErrors }, 'backup targets failed to capture');
  }

  // T13704: the docs byte surfaces live OUTSIDE the store — a backup of
  // cleo.db alone cannot serve `docs fetch` after a restore (the 10.13
  // qualification finding). Their databases are snapshotted beside the store
  // and their bytes go into the shared pool (store/docs-bytes-backup.ts).
  // What failed is recorded in the meta, so a restore reports it (T13709).
  let docsMeta: DocsBytesMeta | null = null;
  try {
    const docsBytes = backupDocsBytes(cleoDir, backupDir, backupId);
    if (docsBytes !== null) {
      docsMeta = {
        dbs: docsBytes.dbs,
        files: docsBytes.files,
        ...(docsBytes.skipped.length > 0 ? { skipped: docsBytes.skipped } : {}),
      };
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    docsMeta = { error };
    getLogger('backup').warn({ backupId, error }, 'docs byte surfaces not captured');
  }

  // Write metadata sidecar.
  const metaPath = join(backupDir, `${backupId}.meta.json`);
  try {
    atomicWriteSync(
      metaPath,
      JSON.stringify(
        {
          backupId,
          type: btype,
          timestamp,
          note: opts?.note,
          ...(opts?.keep ? { pinned: true, pinnedReason: opts.keep } : {}),
          files: backedUp,
          scope: 'project',
          ...(backedUp.includes('cleo.db')
            ? {
                contains: [...PROJECT_STORE_CONTENTS],
                holds: readBackupContent(join(backupDir, `cleo.db.${backupId}`)),
              }
            : {}),
          ...(captureErrors.length > 0 ? { captureErrors } : {}),
          ...(docsMeta !== null ? { docsBytes: docsMeta } : {}),
        },
        null,
        2,
      ),
    );
  } catch (err) {
    // Non-fatal, unless the backup was to be kept: without the sidecar it rotates.
    if (opts?.keep) throw err;
  }

  // T9194: Rotate oldest backups when the cap is exceeded. Scoped to the
  // current `backupType` so vacuum-snapshot files in the same dir are never
  // touched. A destination backup is outside the window (T13209).
  const retainedSnapshots: Record<string, string> = {};
  if (!opts?.destination) {
    const maxSnapshots = opts?.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
    Object.assign(retainedSnapshots, rotateBackupDir(backupDir, maxSnapshots, btype).retained);
    // T14278: the directory-wide byte cap over every snapshot family.
    applyBackupByteCap(backupDir);
    // T13710: pool bytes no surviving backup references go with the rotation.
    try {
      sweepDocsBytePool(backupDir);
    } catch {
      // non-fatal — an unswept pool file only costs space
    }
  }

  const dropped = opts?.destination ? null : await droppedContentNotice(backupDir, backupId);
  return {
    backupId,
    path: backupDir,
    timestamp,
    type: btype,
    files: backedUp,
    ...(dropped !== null ? { dropped } : {}),
    ...(Object.keys(retainedSnapshots).length > 0 ? { retainedSnapshots } : {}),
    ...(captureErrors.length > 0 ? { captureErrors } : {}),
  };
}

/** A single backup entry returned by listSystemBackups. */
export interface BackupEntry {
  /** Unique backup identifier (timestamped). */
  backupId: string;
  /** Backup category (`snapshot`, `safety`, `migration`). */
  type: string;
  /** ISO-8601 timestamp when the backup was created. */
  timestamp: string;
  /** Optional human-readable note attached at creation time. */
  note?: string;
  /** File names captured in this backup. */
  files: string[];
  /**
   * `true` when this entry was discovered under the deprecated legacy
   * `.cleo/backups/snapshot/` directory. Surfaces in the `cleo backup list`
   * envelope so the operator knows the entry is read-only and will become
   * unreachable in the release following T10315.
   *
   * @task T10315
   */
  legacy?: boolean;
  /**
   * `true` when the backup is pinned: rotation never deletes it (T12535, the
   * snapshot a twin collapse took before changing the store; T16713, a backup
   * somebody keeps with `cleo backup keep`).
   */
  pinned?: boolean;
  /** Why it is pinned. */
  pinnedReason?: string;
  /** Which store the backup is of: `project` (`.cleo/cleo.db`) or `global` (`<CLEO_HOME>/cleo.db`). */
  scope?: 'project' | 'global';
  /**
   * What its store file holds (T13245): `tasks`, `brain` and `conduit` for a
   * project backup (one `cleo.db` copy, or the old `tasks.db`/`brain.db`
   * labels, which are identical copies of it), `global` for the global store.
   */
  contains?: string[];
  /**
   * How the run that should have produced it ended (T14150, `session-end`
   * entries): `written`, or `failed` / `skipped` when the session-end worker
   * logged a run that left no snapshot. Absent on sidecar backups.
   */
  outcome?: 'written' | 'failed' | 'skipped';
  /** How much its store copy held when it was made (T16817). */
  holds?: BackupContent;
  /** What the backup should have captured and could not (T13724). */
  captureErrors?: BackupCaptureError[];
  /** Why a `failed` or `skipped` run left no snapshot. */
  error?: string;
  /**
   * The command that restores it, when `--id` cannot (T14150): a session-end
   * snapshot has no sidecar, so it restores by file.
   */
  restore?: string;
}

/**
 * A listed backup, and how a restore names its copy of the project store. `null`
 * only when its record says that there was no store to copy: a copy that failed or
 * is gone keeps its name, and the restore says what is wrong with it.
 */
interface ListedBackup {
  /** When it was made, as every rotation orders it. */
  readonly at: number;
  readonly entry: BackupEntry;
  readonly ref: { readonly backupId: string } | { readonly snapshot: string } | null;
}

/** The command for a store copy that no `--id` finds. */
const restoreBySnapshot = (file: string): string =>
  `cleo restore backup --snapshot ${shellQuote(file)}`;

/** Type of the entries the session-end `VACUUM INTO` snapshots list as (T14150). */
export const SESSION_END_BACKUP_TYPE = 'session-end';

/** Session-end worker log lines read for failed or skipped runs (newest last). */
const SESSION_END_LOG_LINES = 200;

/** `<prefix>-YYYYMMDD-HHmmss.db`: a `vacuumIntoBackupAll` snapshot file. */
const VACUUM_SNAPSHOT_RE = /^(.+)-(\d{8})-(\d{6})\.db$/;

/**
 * The session-end `VACUUM INTO` snapshots of a project (T14150), one entry per
 * run (files sharing a timestamp), plus the runs the session-end worker logged
 * as failed or skipped, which left no file. These have no sidecar, so they are
 * read from the snapshot files (`listSqliteBackupsAll`) and the worker log.
 *
 * @param projectRoot - Project root.
 * @param backupDir - The snapshot directory {@link listSystemBackups} reads
 *   sidecars from: the same directory, resolved once.
 * @returns Entries typed {@link SESSION_END_BACKUP_TYPE}, unsorted.
 */
function readSessionEndSnapshots(projectRoot: string, backupDir: string): ListedBackup[] {
  // Ordered by the stamp in the name: a copied folder has the times of the copy (T16812).
  const runs = new Map<string, { files: string[]; at: Date; store: string | null }>();
  for (const [prefix, snaps] of Object.entries(listSqliteBackupsAll(projectRoot, backupDir))) {
    for (const snap of snaps) {
      const m = VACUUM_SNAPSHOT_RE.exec(snap.name);
      if (!m) continue;
      const [, , date = '', time = ''] = m;
      const stamp = `${date}-${time}`;
      const run = runs.get(stamp) ?? { files: [], at: backupStampTime(stamp), store: null };
      run.files.push(snap.name);
      // The project store's copy (tasks, brain and conduit live in one cleo.db).
      if (prefix === 'tasks') run.store = snap.path;
      runs.set(stamp, run);
    }
  }
  const keptAs = (stamp: string): Pick<BackupEntry, 'pinned' | 'pinnedReason'> => {
    const reason = sessionEndKeptReason(backupDir, stamp);
    return reason === null ? {} : { pinned: true, pinnedReason: reason };
  };
  const entries = [...runs.entries()].map(
    ([stamp, run]): ListedBackup => ({
      at: backupMadeAt(backupDir, `${SESSION_END_BACKUP_TYPE}-${stamp}`, run.files[0] ?? ''),
      entry: {
        backupId: `${SESSION_END_BACKUP_TYPE}-${stamp}`,
        type: SESSION_END_BACKUP_TYPE,
        timestamp: run.at.toISOString(),
        files: run.files.sort(),
        scope: 'project',
        outcome: 'written',
        ...keptAs(stamp),
        ...(run.store !== null
          ? { contains: [...PROJECT_STORE_CONTENTS], restore: restoreBySnapshot(run.store) }
          : {}),
      },
      ref: run.store === null ? null : { snapshot: run.store },
    }),
  );
  const misses = readSessionEndMisses(projectRoot).map((entry) => ({
    at: Date.parse(entry.timestamp),
    entry,
    ref: null,
  }));
  return [...entries, ...misses];
}

/** Runs the session-end worker logged that left no snapshot (failed, or skipped). */
function readSessionEndMisses(projectRoot: string): BackupEntry[] {
  let raw: string;
  try {
    raw = readFileSync(
      join(resolveStoreCleoDir(projectRoot), 'logs', 'session-end-snapshot.log'),
      'utf-8',
    );
  } catch {
    return [];
  }
  const out: BackupEntry[] = [];
  for (const line of raw.split('\n').filter(Boolean).slice(-SESSION_END_LOG_LINES)) {
    let row: {
      event?: unknown;
      at?: unknown;
      result?: {
        snapshotted?: unknown;
        failed?: unknown;
        skipped?: unknown;
        error?: unknown;
      } | null;
    };
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.event !== 'session-end-snapshot' || typeof row.at !== 'string') continue;
    const r = row.result;
    const failed = Array.isArray(r?.failed) ? r.failed.map(String) : [];
    let outcome: 'failed' | 'skipped' | null = null;
    let error = '';
    if (r === null || r === undefined) {
      outcome = 'failed';
      error = 'the snapshot could not be attempted (see the worker log)';
    } else if (typeof r.skipped === 'string') {
      outcome = 'skipped';
      error = typeof r.error === 'string' ? `${r.skipped}: ${r.error}` : r.skipped;
    } else if (failed.length > 0) {
      outcome = 'failed';
      error = `snapshot failed for ${failed.join(', ')}`;
    }
    if (outcome === null) continue;
    out.push({
      backupId: `${SESSION_END_BACKUP_TYPE}-${outcome}-${row.at}`,
      type: SESSION_END_BACKUP_TYPE,
      timestamp: row.at,
      files: [],
      scope: 'project',
      outcome,
      error,
    });
  }
  // The window is bounded: say so on every entry, with its count, so an older
  // failure dropping out of the list is visible rather than silent.
  const note = `found in the last ${SESSION_END_LOG_LINES} session-end log lines (${out.length} failed or skipped in that window)`;
  return out.map((entry) => ({ ...entry, note }));
}

/**
 * Labels a backup's copy of the project store carries. Since the store
 * consolidation they are all `.cleo/cleo.db` (tasks AND brain tables), so
 * restoring one by its label wrote a file nothing reads (T13245).
 */
const STORE_FILE_LABELS: ReadonlySet<string> = new Set(['cleo.db', 'tasks.db', 'brain.db']);

/**
 * The file name {@link createBackup} gives its copy of the project store
 * (`cleo.db.<backupId>`; before T13245 two identical copies labelled
 * `tasks.db` and `brain.db`).
 */
export const PROJECT_STORE_BACKUP_FILE = 'cleo.db';

/** What a project store backup holds: the consolidated `cleo.db` (T13245). */
const PROJECT_STORE_CONTENTS = ['tasks', 'brain', 'conduit'] as const;

/**
 * Read all `.meta.json` sidecars from a single directory, tagging each
 * entry with the supplied `legacy` flag. Skips malformed/unreadable
 * sidecars silently. Used by {@link listSystemBackups} to enumerate
 * canonical + legacy backup dirs without duplicating the scan logic.
 *
 * @task T10315 — extracted from `listSystemBackups` to share between the
 *                canonical `sqlite/` and the legacy `snapshot/` dirs.
 */
function readMetaSidecarsFromDir(
  backupDir: string,
  fallbackType: string,
  legacy: boolean,
): BackupEntry[] {
  if (!existsSync(backupDir)) return [];
  const out: BackupEntry[] = [];
  try {
    const files = readdirSync(backupDir).filter((f) => f.endsWith('.meta.json'));
    for (const metaFile of files) {
      try {
        const raw = readFileSync(join(backupDir, metaFile), 'utf-8');
        const meta = JSON.parse(raw) as Partial<BackupEntry>;
        if (meta.backupId && meta.timestamp) {
          const entry: BackupEntry = {
            backupId: meta.backupId,
            type: meta.type ?? fallbackType,
            timestamp: meta.timestamp,
            files: meta.files ?? [],
          };
          if (meta.note !== undefined) entry.note = meta.note;
          const failed = Array.isArray(meta.captureErrors)
            ? meta.captureErrors.filter((e) => typeof e?.target === 'string')
            : [];
          if (failed.length > 0) entry.captureErrors = failed;
          if (meta.holds !== undefined) entry.holds = meta.holds;
          if (legacy) entry.legacy = true;
          if (meta.scope === 'project' || meta.scope === 'global') entry.scope = meta.scope;
          // An older sidecar names the store by its labels; they are all cleo.db.
          const contains =
            meta.contains ??
            (entry.files.some((f) => STORE_FILE_LABELS.has(f)) ? [...PROJECT_STORE_CONTENTS] : []);
          if (contains.length > 0) entry.contains = contains;
          if (meta.pinned === true) {
            entry.pinned = true;
            if (meta.pinnedReason !== undefined) entry.pinnedReason = meta.pinnedReason;
          }
          out.push(entry);
        }
      } catch {
        // skip malformed meta files
      }
    }
  } catch {
    // skip unreadable backup directories
  }
  return out;
}

/**
 * List all available system backups (`snapshot`, `safety`, `migration`).
 *
 * Reads `.meta.json` sidecar files written by {@link createBackup}. Walks
 * both the canonical `.cleo/backups/sqlite/` directory AND the deprecated
 * `.cleo/backups/snapshot/` directory (ADR-013 §10 read-side deprecation
 * window). Entries discovered under the legacy directory are tagged with
 * `legacy: true` so callers can surface a warning.
 *
 * This is a pure read operation — it does not modify any files. A one-time
 * `DeprecationWarning` is emitted via `process.emitWarning` when the legacy
 * directory yields ≥1 entry.
 *
 * @task T4783
 * @task T10315 — added canonical-dir scan + legacy-dir read fallthrough.
 */
export function listSystemBackups(projectRoot: string): BackupEntry[] {
  return listProjectBackups(projectRoot).map(({ entry }) => entry);
}

/** {@link backupMadeAt} of a backup with a sidecar, which is there when its copies are not. */
const metaTime = (dir: string, id: string): number => backupMadeAt(dir, id, `${id}.meta.json`);

/** {@link listSystemBackups}, each with the reference a restore takes: the one list of a project's backups. */
function listProjectBackups(projectRoot: string): ListedBackup[] {
  const cleoDir = resolveStoreCleoDir(projectRoot);
  const legacyTypes = ['snapshot', 'safety', 'migration'] as const;
  const listed: ListedBackup[] = [];
  /** The store copy of a backup; where it should be, when it is gone or was not captured. */
  const storeOf = (dir: string, entry: BackupEntry): string | undefined => {
    const at = (label: string) => join(dir, `${label}.${entry.backupId}`);
    const there = [...STORE_FILE_LABELS].find((label) => existsSync(at(label)));
    const recorded = [...entry.files, ...(entry.captureErrors ?? []).map((e) => e.target)];
    const label = there ?? recorded.find((name) => STORE_FILE_LABELS.has(name));
    return label === undefined ? undefined : at(label);
  };

  // 1. Canonical directory: `.cleo/backups/sqlite/` — contains entries of
  //    every type (`snapshot`/`safety`/`migration`). Sidecars carry their
  //    own `type` field so we don't need to discriminate by sub-directory.
  const canonicalDir = join(cleoDir, 'backups', CANONICAL_BACKUP_SUBDIR);
  for (const entry of readMetaSidecarsFromDir(canonicalDir, 'snapshot', /* legacy */ false)) {
    const { backupId } = entry;
    const ref = storeOf(canonicalDir, entry) === undefined ? null : { backupId };
    listed.push({ at: metaTime(canonicalDir, backupId), entry, ref });
  }
  // T14150: the session-end VACUUM INTO snapshots (no sidecar), and the runs
  // the session-end worker logged as failed or skipped.
  listed.push(...readSessionEndSnapshots(projectRoot, canonicalDir));

  // 2. Legacy directory: `.cleo/backups/snapshot/` — read-only fallthrough
  //    for one deprecation window (ADR-013 §10). Tag each entry as legacy.
  //
  //    Historically the legacy directory was organized as `snapshot/`,
  //    `safety/`, `migration/` siblings under `.cleo/backups/`. We enumerate
  //    all three so existing installs surface every pre-T10315 entry.
  let legacyFound = false;
  for (const btype of legacyTypes) {
    const legacyDir = join(cleoDir, 'backups', btype);
    const found = readMetaSidecarsFromDir(legacyDir, btype, /* legacy */ true);
    if (found.length > 0) legacyFound = true;
    for (const entry of found) {
      // `--id` looks in the canonical directory only (T16812).
      const snapshot = storeOf(legacyDir, entry);
      if (snapshot !== undefined && existsSync(snapshot))
        entry.restore = restoreBySnapshot(snapshot);
      const ref = snapshot === undefined ? null : { snapshot };
      listed.push({ at: metaTime(legacyDir, entry.backupId), entry, ref });
    }
  }
  if (legacyFound) emitLegacyDeprecationWarning();

  // Sort newest first.
  return listed.sort((a, b) => b.at - a.at);
}

/** What the backups of a project offer a store that lost its tasks (T16812). */
export interface TaskBackupSearch {
  /** Backups that `cleo backup list` shows for the project, without the runs that left none. */
  total: number;
  /** The newest one that holds tasks and that a restore accepts; a complete one goes first. */
  best: {
    backupId: string;
    timestamp: string;
    tasks: number;
    /** The command that restores it. */
    command: string;
    /** What its restore would not bring back. */
    warnings: readonly string[];
    /** Whether the project identity beside it is this project's; `false` when none is recorded. */
    ownIdentity: boolean;
  } | null;
  /** The newest one passed over that may hold tasks, and why no restore of it is named. */
  passedOver: string | null;
  /**
   * Backups that seem to hold tasks and were not checked, because
   * {@link MAX_FAILED_CHECKS} before them failed; and how to check the newest.
   */
  unchecked: { count: number; command: string } | null;
}

/** Full checks that may fail before the search stops: each reads a whole store. */
export const MAX_FAILED_CHECKS = 3;

/**
 * Find the newest backup of a project that brings its tasks back (T16812): of
 * those {@link listSystemBackups} lists, judged as the restore judges them.
 *
 * Backups are asked newest first, by their metadata, then by one row; the full
 * check, which reads the whole file, runs only for one that holds tasks, and
 * ends the search when it passes, or after {@link MAX_FAILED_CHECKS} that fail. An
 * incomplete one waits until no complete one is left. A copy that failed or is gone
 * may have held tasks, so it is passed over with its reason, not taken for an empty one.
 *
 * @param projectRoot - Project root.
 * @returns The backup to name, or why there is none. Writes nothing.
 */
export async function findTaskBackup(projectRoot: string): Promise<TaskBackupSearch> {
  const { holdsNoTask, inspectRestoreCandidate, readRestoreCandidate } = await import(
    '../store/restore-store.js'
  );
  const found = listProjectBackups(projectRoot).filter(
    ({ entry, ref }) => entry.files.length > 0 || ref !== null,
  );
  const passed: { at: number; why: string }[] = [];
  // An integrity check answers in many lines.
  const passOver = ({ at, entry: { backupId } }: ListedBackup, why: string) =>
    passed.push({
      at,
      why: `${backupId}: ${why.replace(/\s+/g, ' ').slice(0, 300)}`,
    });
  const unchecked: string[] = [];
  let failed = 0;
  const result = (best: TaskBackupSearch['best'], bestAt = 0): TaskBackupSearch => ({
    total: found.length,
    best,
    unchecked: unchecked[0] ? { count: unchecked.length, command: unchecked[0] } : null,
    passedOver:
      passed.filter(({ at }) => best === null || at > bestAt).sort((a, b) => b.at - a.at)[0]?.why ??
      null,
  });
  const incomplete: { at: number; inspect: () => Promise<TaskBackupSearch['best']> }[] = [];
  for (const listed of found) {
    const { at, entry, ref } = listed;
    if (ref === null) continue;
    const { backupId, timestamp } = entry;
    const command = entry.restore ?? `cleo restore backup --id ${backupId}`;
    const inspect = async (candidate: RestoreCandidate, ownIdentity: boolean) => {
      const { tasks, warnings } = await inspectRestoreCandidate(candidate).catch((error) => {
        failed++;
        throw error;
      });
      return tasks === 0 ? null : { backupId, timestamp, tasks, command, warnings, ownIdentity };
    };
    try {
      const candidate = readRestoreCandidate(projectRoot, ref);
      if (holdsNoTask(candidate)) continue;
      const whose = projectOfBackup(dirname(candidate.source.path), backupId, projectRoot);
      if (whose === 'another') {
        passOver(listed, 'it is a backup of another project');
        continue;
      }
      if (failed >= MAX_FAILED_CHECKS) {
        unchecked.push(command);
        continue;
      }
      const mine = whose === 'this';
      const best = candidate.warnings.length === 0 ? await inspect(candidate, mine) : null;
      if (best?.warnings.length === 0) return result(best, at);
      if (best === null && candidate.warnings.length === 0) continue;
      const warnings = best?.warnings ?? candidate.warnings;
      passOver(listed, `it is incomplete: ${warnings.join('; ')}`);
      incomplete.push({
        at,
        inspect: async () => {
          if (best !== null) return best;
          if (failed < MAX_FAILED_CHECKS) return inspect(candidate, mine);
          unchecked.push(command);
          return null;
        },
      });
    } catch (error) {
      passOver(listed, error instanceof Error ? error.message : String(error));
    }
  }
  for (const { at, inspect } of incomplete) {
    const best = await inspect().catch(() => null);
    if (best !== null) return result(best, at);
  }
  return result(null);
}

/** The global store's backup directory: `<CLEO_HOME>/backups/sqlite`. */
function globalBackupDir(): string {
  return join(dirname(resolveDualScopeDbPath('global')), 'backups', CANONICAL_BACKUP_SUBDIR);
}

/**
 * List the backups of the global store (`<CLEO_HOME>/cleo.db`, T13245), newest
 * first. Read-only.
 *
 * @returns The global backups, each tagged `scope: 'global'`.
 * @task T13245
 */
export function listGlobalBackups(): BackupEntry[] {
  const dir = globalBackupDir();
  return readMetaSidecarsFromDir(dir, 'snapshot', false)
    .map((e) => ({ ...e, scope: 'global' as const, contains: e.contains ?? ['global'] }))
    .sort((a, b) => metaTime(dir, b.backupId) - metaTime(dir, a.backupId));
}

/** The rotating directory of a scope, and the check of an id that becomes a file name. */
function rotatingDirOf(projectRoot: string, backupId: string, scope?: 'project' | 'global') {
  const dir =
    scope === 'global'
      ? globalBackupDir()
      : join(resolveStoreCleoDir(projectRoot), 'backups', CANONICAL_BACKUP_SUBDIR);
  const known = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(backupId);
  return { dir, known };
}

/**
 * Keep a backup from every rotation until {@link releaseBackup} (T16713).
 *
 * @param projectRoot - Project root.
 * @param params - The id `cleo backup list` shows, why it is kept, and its scope.
 * @returns The id and the reason in force (the first one, when it was kept already).
 * @throws {CleoError} `NOT_FOUND` when the rotating directory has no such backup.
 * @task T16713
 */
export function keepBackup(
  projectRoot: string,
  params: { backupId: string; reason: string; scope?: 'project' | 'global' },
): { backupId: string; kept: true; reason: string } {
  const { dir, known } = rotatingDirOf(projectRoot, params.backupId, params.scope);
  const reason = known ? keepBackupSet(dir, params.backupId, params.reason) : null;
  if (reason === null)
    // @sync-invariant none:input-shape no such local backup; nothing is written
    throw new CleoError(ExitCode.NOT_FOUND, `Backup not found in ${dir}: ${params.backupId}`, {
      fix: 'cleo backup list',
    });
  return { backupId: params.backupId, kept: true, reason };
}

/**
 * Give a kept backup back to the rotation (T16713). Deletes nothing itself.
 *
 * @param projectRoot - Project root.
 * @param params - The id, why it is released, and its scope.
 * @returns The id, whether it had been kept, and why it stays nevertheless, when it does (T16817).
 * @throws {CleoError} `NOT_FOUND` for an unknown id; `VALIDATION_ERROR` for the
 *   copy a twin collapse still names, which `cleo doctor twin-collapse` releases.
 * @task T16713
 */
export function releaseBackup(
  projectRoot: string,
  params: { backupId: string; reason: string; scope?: 'project' | 'global' },
): { backupId: string; kept: false; wasKept: boolean; stays?: string } {
  const { dir, known } = rotatingDirOf(projectRoot, params.backupId, params.scope);
  if ([...readMarkerSnapshots(dir).names].some((name) => name.endsWith(`.${params.backupId}`)))
    // @sync-invariant none:input-shape refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Backup ${params.backupId} is the copy from before a twin collapse, which its marker still names`,
      { fix: 'cleo doctor twin-collapse --help' },
    );
  const outcome = known ? releaseBackupSet(dir, params.backupId, params.reason) : null;
  if (outcome === null)
    // @sync-invariant none:input-shape no such local backup; nothing is written
    throw new CleoError(ExitCode.NOT_FOUND, `Backup not found in ${dir}: ${params.backupId}`, {
      fix: 'cleo backup list',
    });
  const why = whyBackupStays(dir, params.backupId);
  return {
    backupId: params.backupId,
    kept: false,
    wasKept: outcome === 'released',
    ...(why === null
      ? {}
      : {
          stays: `No rotation deletes it all the same: ${why.reason}${why.larger ? '. Release it once more to give that up' : ''}`,
        }),
  };
}

/**
 * Stale threshold of the automatic global backup lock (T13293). `VACUUM INTO`
 * is synchronous: while it runs, the event loop is blocked and
 * proper-lockfile cannot refresh the lock's mtime, so a copy longer than the
 * threshold would let another process take the lock as stale and start a
 * second copy. Measured on an SSD (2026-10-06): 70 MB in 0.29 s, 1 GB in
 * 2.4 s; a slow or FUSE-mounted disk can be 20-50x slower, so 1 GB may take
 * ~2 min. The threshold is 3x that worst case with a 10-minute floor, like
 * `EXODUS_LOCK_STALE_MS`.
 */
export const GLOBAL_BACKUP_LOCK_STALE_MS = 600_000;

/** Minimum age of the newest automatic global backup before another is taken. */
export const AUTO_GLOBAL_BACKUP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The session-end backup of the global store (T13245): an `auto` backup via
 * {@link createGlobalBackup}, at most once per
 * {@link AUTO_GLOBAL_BACKUP_INTERVAL_MS} (the global store is shared by every
 * project, so every session end would otherwise copy it). Single-flight across
 * processes under a lock with the age re-checked inside it, and admitted by the
 * governor as `db-heavy` (T13286). Never throws.
 *
 * @param now - Clock (tests).
 * @param opts - The admission (tests); defaults to a non-blocking `db-heavy` governor admission.
 * @returns The backup id written, or `null` when skipped or failed.
 * @task T13245
 */
export async function autoGlobalBackup(
  now: Date = new Date(),
  opts: {
    admit?: () => Promise<{ release: () => Promise<void> } | null>;
    /** The single-flight lock (tests): takes the compromise callback, returns the held lock. */
    lock?: (onCompromised: (err: Error) => void) => Promise<AbandonableLock>;
  } = {},
): Promise<string | null> {
  const due = (): boolean => {
    const newest = listGlobalBackups().find((b) => b.type === 'auto');
    return (
      !newest || now.getTime() - Date.parse(newest.timestamp) >= AUTO_GLOBAL_BACKUP_INTERVAL_MS
    );
  };
  try {
    if (!due()) return null;
    // T13286: single-flight. Every project's session end lands here; one
    // process copies the shared global store, the rest skip (the lock is
    // taken without waiting) and the age is re-checked under it.
    const dir = globalBackupDir();
    mkdirSync(dir, { recursive: true });
    // A lost lock (its refresh failed past the threshold) is recorded, never
    // thrown; the copy made under it is then discarded, not published (T13293).
    let compromised: string | null = null;
    const onCompromised = (err: Error): void => {
      compromised = err.message;
      getLogger('backup').warn(
        { dir, err: err.message },
        'global backup lock compromised; the copy in flight will be discarded',
      );
    };
    const takeLock =
      opts.lock ??
      (async (cb: (err: Error) => void) => {
        const { acquireAbandonableLock } = await import('../store/lock.js');
        return acquireAbandonableLock(dir, {
          retries: 0,
          stale: GLOBAL_BACKUP_LOCK_STALE_MS,
          onCompromised: cb,
        });
      });
    let held: AbandonableLock;
    try {
      held = await takeLock(onCompromised);
    } catch {
      return null;
    }
    // The stale window runs from when the lock was taken, not from when the
    // copy starts: the admission wait counts against it too (T13299).
    const lockedAt = Date.now();
    // The copy blocks the event loop, so a compromise may only surface after
    // it: a lock held past the stale window is treated as lost.
    const lockLost = (): string | null =>
      compromised !== null
        ? `lock compromised: ${compromised}`
        : Date.now() - lockedAt >= GLOBAL_BACKUP_LOCK_STALE_MS
          ? 'the copy outlasted the lock stale window'
          : null;
    try {
      sweepOrphanedGlobalCopies(dir, Date.now());
      if (!due()) return null;
      // A full VACUUM INTO of the largest shared store is db-heavy work:
      // admitted by the governor, skipped (not queued) under pressure.
      const admission = await (opts.admit ?? admitDbHeavy)();
      if (admission === null) return null;
      try {
        const r = await createGlobalBackup({ type: 'auto', discardIf: lockLost });
        return r.files.length > 0 ? r.backupId : null;
      } finally {
        await admission.release();
      }
    } finally {
      // A lost or outlasted lock may be another process's by now: let go of
      // it without removing its directory (T13299).
      await (lockLost() !== null ? held.abandon() : held.release());
    }
  } catch {
    return null;
  }
}

/**
 * Remove the `cleo.db.<id>.tmp` copies (and their SQLite sidecars) that a
 * global backup killed mid-copy left behind, once older than the lock stale
 * window: a live copy is younger, since `VACUUM INTO` keeps writing it.
 * Called under the global backup lock (T13299).
 *
 * @param dir - The global backup directory.
 * @param now - Clock in ms.
 */
function sweepOrphanedGlobalCopies(dir: string, now: number): void {
  for (const name of readdirSync(dir)) {
    if (!/^cleo\.db\..+\.tmp(-journal|-wal|-shm)?$/.test(name)) continue;
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs >= GLOBAL_BACKUP_LOCK_STALE_MS)
        rmSync(file, { force: true });
    } catch {
      // removed meanwhile
    }
  }
}

/** A non-blocking `db-heavy` admission; `null` when deferred. A governor failure admits (fail open, as the store opens do). */
async function admitDbHeavy(): Promise<{ release: () => Promise<void> } | null> {
  try {
    const { governor } = await import('../resources/governor.js');
    const admit = await governor.acquire('db-heavy', { blocking: false });
    return admit.deferred ? null : { release: admit.release };
  } catch {
    return { release: async () => {} };
  }
}

/**
 * Back up the global store (`<CLEO_HOME>/cleo.db`: the global brain, nexus,
 * agent registry; T13245) as one `VACUUM INTO` copy under
 * `<CLEO_HOME>/backups/sqlite/cleo.db.<backupId>`, with a sidecar, rotated
 * like project backups. `cleo restore backup --scope global --id <backupId>`
 * restores it.
 *
 * @param opts - Backup type, note and rotation cap.
 * @returns What was written (`files` is empty when the store could not be opened).
 *   A failed store capture is reported in `captureErrors` (T13724) — the
 *   sidecar is only written when the store was captured, so a fully failed
 *   global backup is surfaced via the result (and the CLI warning it drives),
 *   not via a sidecar that would suppress the next hourly `auto` backup.
 * @task T13245
 */
export async function createGlobalBackup(opts?: {
  type?: string;
  note?: string;
  maxSnapshots?: number;
  /**
   * Checked after the copy and before it is published: a reason to discard
   * it (the caller's lock was lost during the copy, T13293), or `null`. A
   * discarded copy is deleted; nothing is renamed, listed or rotated.
   */
  discardIf?: () => string | null;
  /**
   * Write the copy and its sidecar into this directory instead of the global
   * backup dir, outside the rotation (T13209).
   */
  destination?: string;
  /** Keep it from every rotation until {@link releaseBackup}, and why (T16713). */
  keep?: string;
}): Promise<BackupResult> {
  const btype = opts?.type || 'snapshot';
  const now = new Date();
  const timestamp = now.toISOString();
  const backupDir = opts?.destination ? resolve(opts.destination) : globalBackupDir();
  let backupId = freeBackupId(backupDir, btype, now);
  mkdirSync(backupDir, { recursive: true });
  const backedUp: string[] = [];
  /** T13724: a failed store capture is reported, never swallowed. */
  const captureErrors: BackupCaptureError[] = [];
  const retainedSnapshots: Record<string, string> = {};
  try {
    const { openDualScopeDb, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
    const db = getDualScopeNativeDb(await openDualScopeDb('global'));
    // The copy lands under a temporary name and is published, never over an
    // existing backup, only if nothing invalidated it meanwhile.
    const staged = snapshotToTemp(
      db,
      join(backupDir, `cleo.db.${backupId}`),
      resolveDualScopeDbPath('global'),
    );
    if (staged !== null) {
      const why = opts?.discardIf?.() ?? null;
      if (why !== null) {
        rmSync(staged, { force: true });
        getLogger('backup').warn({ backupId, why }, 'global backup discarded, not published');
        return { backupId, path: backupDir, timestamp, type: btype, files: [], skipped: why };
      }
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            publishNoClobber(staged, join(backupDir, `cleo.db.${backupId}`));
            break;
          } catch (err) {
            // Another writer published this id first: its backup stays, take the next id.
            if (!isTargetTaken(err) || attempt >= BACKUP_ID_ATTEMPTS) throw err;
            backupId = freeBackupId(backupDir, btype, now);
          }
        }
      } finally {
        rmSync(staged, { force: true });
      }
      backedUp.push('cleo.db');
    }
  } catch (err) {
    // T13724: the global store could not be opened or snapshotted — record
    // it so the caller can surface the failure instead of skipping silently.
    captureErrors.push({
      target: 'cleo.db',
      error: err instanceof Error ? err.message : String(err),
    });
    getLogger('backup').warn({ backupId, captureErrors }, 'global store not captured');
  }
  if (backedUp.length > 0) {
    atomicWriteSync(
      join(backupDir, `${backupId}.meta.json`),
      JSON.stringify(
        {
          backupId,
          type: btype,
          timestamp,
          note: opts?.note,
          ...(opts?.keep ? { pinned: true, pinnedReason: opts.keep } : {}),
          files: backedUp,
          scope: 'global',
          contains: ['global'],
          holds: readBackupContent(join(backupDir, `cleo.db.${backupId}`)),
          ...(captureErrors.length > 0 ? { captureErrors } : {}),
        },
        null,
        2,
      ),
    );
    if (!opts?.destination) {
      Object.assign(
        retainedSnapshots,
        rotateBackupDir(backupDir, opts?.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS, btype).retained,
      );
    }
  }
  const dropped = opts?.destination ? null : await droppedContentNotice(backupDir, backupId);
  return {
    backupId,
    path: backupDir,
    timestamp,
    type: btype,
    files: backedUp,
    ...(dropped !== null ? { dropped } : {}),
    ...(Object.keys(retainedSnapshots).length > 0 ? { retainedSnapshots } : {}),
    ...(captureErrors.length > 0 ? { captureErrors } : {}),
  };
}

/**
 * Restore a backup into the live `.cleo/` directory.
 *
 * This operation overwrites the in-place copies of the files recorded in
 * the backup's sidecar. SQLite files are restored via a plain `copyFileSync`
 * because restore runs BEFORE the next CLEO process opens the database — no
 * WAL is active at that point — so a filesystem copy is safe. Callers must
 * ensure no CLEO process is concurrently writing to the target database.
 *
 * JSON files are restored via `atomicWrite` (tmp-then-rename) so a crash
 * mid-restore cannot produce a truncated config.
 *
 * Search order (T10315 / ADR-013 §10): canonical `.cleo/backups/sqlite/`
 * first, then legacy `.cleo/backups/{snapshot,safety,migration}/` as a
 * read-only fallthrough (emits a one-time DeprecationWarning if used).
 *
 * @task T10315
 */
export function restoreBackup(
  projectRoot: string,
  params: {
    backupId: string;
    force?: boolean;
    confirmOwnerStore?: boolean;
    cwd: string;
    /** Leave the store-file labels to {@link restoreBackupById} (T13245). */
    skipStoreFiles?: boolean;
  },
): RestoreResult {
  if (!params.backupId) {
    throw new CleoError(ExitCode.INVALID_INPUT, 'backupId is required');
  }
  // T12680: from a worktree this overwrites the owning project's live store.
  assertRestoreTargetConfirmed(projectRoot, params);

  const cleoDir = resolveStoreCleoDir(projectRoot);
  // A CLEO_DIR pin can name another store than projectRoot's: guard the one written.
  if (cleoDir !== join(projectRoot, '.cleo')) {
    assertOwnerStoreRewriteConfirmed('restore', cleoDir, params);
  }

  // Search order: canonical first, then legacy siblings.
  const searchOrder: Array<{ dir: string; legacy: boolean }> = [
    { dir: join(cleoDir, 'backups', CANONICAL_BACKUP_SUBDIR), legacy: false },
    { dir: join(cleoDir, 'backups', LEGACY_BACKUP_SUBDIR), legacy: true },
    { dir: join(cleoDir, 'backups', 'safety'), legacy: true },
    { dir: join(cleoDir, 'backups', 'migration'), legacy: true },
  ];

  let metaPath: string | null = null;
  let backupDir: string | null = null;
  let foundInLegacy = false;

  for (const { dir, legacy } of searchOrder) {
    const candidateMeta = join(dir, `${params.backupId}.meta.json`);
    if (existsSync(candidateMeta)) {
      metaPath = candidateMeta;
      backupDir = dir;
      foundInLegacy = legacy;
      break;
    }
  }

  if (!metaPath || !backupDir) {
    throw new CleoError(ExitCode.NOT_FOUND, `Backup not found: ${params.backupId}`);
  }

  if (foundInLegacy) emitLegacyDeprecationWarning();

  let meta: { files: string[]; timestamp: string; captureErrors?: BackupCaptureError[] };
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf-8'));
  } catch {
    throw new CleoError(ExitCode.FILE_ERROR, 'Failed to read backup metadata');
  }

  const restored: string[] = [];
  for (const file of meta.files ?? []) {
    if (meta.captureErrors?.some((failure) => failure.target === file)) continue;
    // T13240: the live store is never plain-copied over: `cleo restore
    // backup --id` (restoreStoreSnapshot) verifies the file, refuses live
    // writers, handles the WAL and keeps the replaced store.
    if (file === 'cleo.db' || (params.skipStoreFiles === true && STORE_FILE_LABELS.has(file)))
      continue;
    const backupFile = join(backupDir, `${file}.${params.backupId}`);
    if (!existsSync(backupFile)) continue;
    const destPath = join(cleoDir, file);
    try {
      if (file.endsWith('.db')) {
        // Atomic filesystem copy — target DB must not be in use (caller's
        // responsibility). Raw copy is safe here because no VACUUM INTO is
        // applicable (we are writing to the final location, not into a
        // snapshot).
        copyFileSync(backupFile, destPath);
      } else {
        // JSON via atomic tmp-then-rename.
        const content = readFileSync(backupFile);
        atomicWriteSync(destPath, content);
      }
      restored.push(file);
    } catch {
      // skip files that fail to restore
    }
  }

  return {
    restored: restored.length > 0,
    backupId: params.backupId,
    timestamp: meta.timestamp ?? new Date().toISOString(),
    filesRestored: restored,
  };
}

/** Result of {@link restoreBackupById}. */
export interface BackupIdRestoreResult extends RestoreResult {
  /** The store restore or refusal, null for legacy file-only backups. */
  store: StoreRestoreResult | null;
}

/**
 * Restore a backup by id: its store file through {@link restoreStoreSnapshot}
 * onto the live `.cleo/cleo.db` (verified, live writers refused, the replaced
 * store kept), then its JSON files as {@link restoreBackup} does (T13245).
 * The store goes first: when it is refused, nothing is restored.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param params - The backup id, the worktree confirmation and the invocation directory.
 * @returns What was restored.
 * @task T13245
 */
export async function restoreBackupById(
  projectRoot: string,
  params: {
    backupId: string;
    force?: boolean;
    confirmOwnerStore?: boolean;
    cwd: string;
    /** `global`: a backup of `<CLEO_HOME>/cleo.db` ({@link createGlobalBackup}). */
    scope?: 'project' | 'global';
  },
): Promise<BackupIdRestoreResult> {
  if (params.scope === 'global') return restoreGlobalBackupById(params);
  const cleoDir = resolveStoreCleoDir(projectRoot);
  const dirs = [
    join(cleoDir, 'backups', CANONICAL_BACKUP_SUBDIR),
    join(cleoDir, 'backups', LEGACY_BACKUP_SUBDIR),
    join(cleoDir, 'backups', 'safety'),
    join(cleoDir, 'backups', 'migration'),
  ];
  const dir = dirs.find((d) => existsSync(join(d, `${params.backupId}.meta.json`)));
  const storeFile = dir
    ? [...STORE_FILE_LABELS]
        .map((label) => join(dir, `${label}.${params.backupId}`))
        .find((p) => existsSync(p))
    : undefined;
  let store: StoreRestoreResult | null = null;
  const canonical = dir !== undefined && dir === dirs[0];
  if (canonical || storeFile) {
    const { restoreStoreSnapshot } = await import('../store/restore-store.js');
    // A canonical backup goes by id, so its docs byte surfaces come back with
    // the store (T13708); a legacy-dir backup predates them.
    store = await restoreStoreSnapshot({
      projectRoot,
      ...(canonical ? { backupId: params.backupId } : { snapshot: storeFile }),
      confirmOwnerStore: params.confirmOwnerStore,
      cwd: params.cwd,
    });
  }
  if (store?.partial && !store.restored && dir) {
    const meta = join(dir, `${params.backupId}.meta.json`);
    const { timestamp } = JSON.parse(readFileSync(meta, 'utf-8')) as BackupSidecar;
    return { backupId: params.backupId, timestamp, restored: false, filesRestored: [], store };
  }
  const files = restoreBackup(projectRoot, { ...params, skipStoreFiles: true });
  return {
    ...files,
    restored: files.restored || store?.restored === true,
    filesRestored:
      storeFile && store?.restored ? ['cleo.db', ...files.filesRestored] : files.filesRestored,
    store,
  };
}

/** {@link restoreBackupById} for the global store: its one store file, no JSON (T13245). */
async function restoreGlobalBackupById(params: {
  backupId: string;
  confirmOwnerStore?: boolean;
  cwd: string;
}): Promise<BackupIdRestoreResult> {
  const dir = globalBackupDir();
  const meta = join(dir, `${params.backupId}.meta.json`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(params.backupId) || !existsSync(meta)) {
    // @sync-invariant none:input-shape no such global backup; nothing is written
    throw new CleoError(ExitCode.NOT_FOUND, `Global backup not found: ${params.backupId}`);
  }
  const { restoreStoreSnapshot } = await import('../store/restore-store.js');
  const store = await restoreStoreSnapshot({
    scope: 'global',
    projectRoot: params.cwd,
    backupId: params.backupId,
    cwd: params.cwd,
  });
  const timestamp = (JSON.parse(readFileSync(meta, 'utf-8')) as { timestamp?: string }).timestamp;
  return {
    restored: store.restored,
    backupId: params.backupId,
    timestamp: timestamp ?? new Date().toISOString(),
    filesRestored: store.restored ? ['cleo.db'] : [],
    store,
  };
}

/** Result of restoring an individual file from backup. */
export interface FileRestoreResult {
  /** Whether the file was actually restored. */
  restored: boolean;
  /** The filename that was restored. */
  file: string;
  /** The backup file path restored from. */
  from: string;
  /** The target path that was written. */
  targetPath: string;
  /** Whether this was a dry-run. */
  dryRun?: boolean;
}

/**
 * Restore an individual file (tasks.db or config.json) from the most recent backup.
 *
 * Moves the backing logic from `backupRestore` in system-engine.ts into core.
 * Uses `getTaskPath` / `getConfigPath` from `../paths.js` (respects CLEO_DIR).
 * Imports `listBackups` and `restoreFromBackup` from the store layer.
 *
 * @param projectRoot - Absolute path to the project root
 * @param fileName - File to restore: 'tasks.db' or 'config.json'
 * @param opts - Restore flags; `cwd` (the invocation directory) is required (T12680)
 * @returns Result of the restore operation
 *
 * @task T5329
 * @task T1571
 */
// SSoT-EXEMPT:engine-migration-T1571
export async function fileRestore(
  projectRoot: string,
  fileName: string,
  opts: { dryRun?: boolean; confirmOwnerStore?: boolean; cwd: string },
): Promise<FileRestoreResult> {
  const { getTaskPath, getConfigPath, getBackupDir } = await import('../paths.js');
  const { listBackups, restoreFromBackup } = await import('../store/backup.js');

  const backupDir = getBackupDir(projectRoot);

  const targetPathMap: Record<string, () => string> = {
    'tasks.db': getTaskPath,
    'config.json': getConfigPath,
  };

  const pathGetter = targetPathMap[fileName];
  if (!pathGetter) {
    throw new Error(`Unknown file: ${fileName}. Valid files: tasks.db, config.json`);
  }

  const targetPath = pathGetter();
  const backups = await listBackups(fileName, backupDir);

  if (backups.length === 0) {
    throw new Error(`No backups found for ${fileName}`);
  }

  if (opts.dryRun) {
    return { restored: false, file: fileName, from: backups[0]!, targetPath, dryRun: true };
  }

  const restoredFrom = await restoreFromBackup(fileName, backupDir, targetPath, opts);

  return { restored: true, file: fileName, from: restoredFrom, targetPath };
}
