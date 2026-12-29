/**
 * Restore the live project `cleo.db` from a named snapshot or a backup id,
 * safely (T13240). The project store holds the tasks AND the brain tables
 * (`tasks.db` and `brain.db` are only labels on older backups), so this one
 * restore covers both.
 *
 * The order is what makes it safe:
 *
 * 1. Resolve the source: a snapshot file under this project's
 *    `.cleo/backups/` (another location only with `allowExternal`), or the
 *    store file of a backup id (`.cleo/backups/sqlite/<id>.meta.json`). A
 *    snapshot with a non-empty `-wal` beside it is refused: its newest
 *    commits are not in the file.
 * 2. Copy it to a private file next to the live store and verify the COPY
 *    (what is placed is exactly what was checked): a SQLite header,
 *    `PRAGMA integrity_check` = ok, and a project store's shape.
 * 3. Refuse while anything else uses the live store: this process's handles
 *    are closed first, then any live writer lease of another process, or any
 *    other connection holding the file open, refuses (re-checked under the
 *    first-open lock that a store's first open also takes). A store too
 *    damaged for SQLite to answer is checked through the operating system alone.
 * 4. Under that lock, keep the replaced store: copy it (with its `-wal`),
 *    fold the WAL into the copy, and list it as a `pre-restore-*` backup, so
 *    `--id` undoes the restore.
 * 5. Remove the live `-wal`/`-shm`/`-journal` (they belong to the replaced
 *    file), rename the verified copy over `cleo.db`, and check the result.
 * 6. For a backup id that captured the docs byte surfaces (T13708): before
 *    step 3's lock, refuse while a docs database is open elsewhere and keep
 *    the live docs bytes under the same `pre-restore-*` backup; after the
 *    swap, place every verified docs byte. Anything that fails verification
 *    makes the result `partial`, with `warnings` (T13709). If a live docs
 *    database cannot be kept, the restore aborts before any swap. A backup
 *    holding only docs bytes (the docs-only undo of a restore onto a project
 *    with no live store) restores them alone.
 *
 * Residual: a process that opens the store between the check under the lock
 * and the rename (milliseconds; a first open waits on the same lock). And
 * a docs write (`cleo docs add`) between the docs keep in step 6 (before the
 * first-open lock) and the docs placement (after it is released) lands in
 * neither the kept nor the restored manifest: stop every cleo process first.
 *
 * @task T13240
 * @module store/restore-store
 */

import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  StoreRestoreKept,
  StoreRestoreResult,
  StoreRestoreSource,
  StoreRestoreVerification,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { getLogger } from '../logger.js';
import { formatBackupTimestamp } from './backup-sidecar.js';
import {
  backupDocsBytes,
  DOCS_BYTES_SIDECAR_LABEL,
  docsBytesMetaWarnings,
  docsDbPaths,
  docsDbsOpenElsewhere,
  hasDocsBytes,
  liveDocsDbLabels,
  readRestoreMetadata,
  restoreDocsBytes,
} from './docs-bytes-backup.js';
import { resolveDualScopeDbPath } from './dual-scope-db.js';
import { withLock } from './lock.js';
import {
  captureStoreRestoreIntent,
  openCleoDbSnapshot,
  prepareStoreRestoreIntent,
  repairFileHash,
} from './open-cleo-db.js';
import { writeRestoreMarker, writeStoreRestoreIntentMarker } from './restore-marker.js';
import {
  assertRestoreTargetConfirmed,
  ownerStoreRewriteRefusal,
} from './worktree-isolation-guard.js';
import { foreignWriterLeases, storeOpenElsewhere } from './writer-lease.js';

/** Options of {@link restoreStoreSnapshot}. Exactly one of `snapshot` and `backupId`. */
export interface StoreRestoreOptions {
  /** The project whose `.cleo/cleo.db` is restored (project scope). */
  readonly projectRoot: string;
  /**
   * `project` (default): the project's `.cleo/cleo.db` (tasks and brain).
   * `global`: `<CLEO_HOME>/cleo.db`, the global store (global brain, nexus,
   * agent registry), with its backups under `<CLEO_HOME>/backups/` (T13245).
   */
  readonly scope?: 'project' | 'global';
  /** A snapshot file (a `VACUUM INTO` copy, e.g. `cleo-identity-refill-*.db` or `tasks-*.db`). */
  readonly snapshot?: string;
  /** A backup id from `cleo backup list`. */
  readonly backupId?: string;
  /** Verify and report, write nothing. */
  readonly dryRun?: boolean;
  /** Accept a snapshot outside this project's `.cleo/backups/` (another store's file). */
  readonly allowExternal?: boolean;
  /** From a git worktree: allow overwriting the owning project's live store. */
  readonly confirmOwnerStore?: boolean;
  /** The invocation directory (the worktree guard; core never falls back to `process.cwd()`). */
  readonly cwd: string;
  /**
   * When neither SQLite (a damaged file) nor the operating system can say
   * whether another process uses the live store: proceed only with this, the
   * operator's statement that every cleo process is stopped (`cleo backup
   * recover --force`). It never overrides a holder that WAS detected.
   */
  readonly assumeStoppedIfUnverifiable?: boolean;
  /** Clock (tests). */
  readonly now?: Date;
  /**
   * Called inside the swap window, after the live sidecars are removed and
   * before the rename, with the marker held (tests: a racing open).
   *
   * @internal
   */
  readonly beforeSwap?: () => void;
}

/** A project store's file sidecars, in the order SQLite reads them. */
const SIDECARS = ['-wal', '-shm', '-journal'] as const;

/** Backup ids are plain names: no separators, no traversal. */
const BACKUP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Store-file labels a backup may carry, newest name first; all hold the same file. */
const STORE_LABELS = ['cleo.db', 'tasks.db', 'brain.db'] as const;

const SQLITE_HEADER = 'SQLite format 3\u0000';

function restoreError(code: ExitCode, id: string, message: string, fix?: string): CleoError {
  // @sync-invariant none:local-only a refused restore of the whole local store file; no synced row is written
  return new CleoError(code, `${id}: ${message}`, fix ? { fix } : undefined);
}

/** Whether `child` is `parent` or inside it (both resolved). */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Resolve the source file: a named snapshot, or the store file of a backup id. */
function resolveSource(opts: StoreRestoreOptions, cleoDir: string): StoreRestoreSource {
  const backups = join(cleoDir, 'backups');
  if ((opts.snapshot === undefined) === (opts.backupId === undefined)) {
    // @sync-invariant none:input-shape exactly one restore source must be named
    throw restoreError(
      ExitCode.INVALID_INPUT,
      'E_RESTORE_SOURCE',
      'name exactly one source: --snapshot <file> or --id <backupId>',
    );
  }
  if (opts.backupId !== undefined) {
    const id = opts.backupId;
    if (!BACKUP_ID.test(id)) {
      // @sync-invariant none:input-shape a backup id is a plain name
      throw restoreError(ExitCode.INVALID_INPUT, 'E_RESTORE_SOURCE', `invalid backup id: ${id}`);
    }
    const dir = join(backups, 'sqlite');
    if (!existsSync(join(dir, `${id}.meta.json`))) {
      // @sync-invariant none:input-shape no such backup
      throw restoreError(
        ExitCode.NOT_FOUND,
        'E_RESTORE_SOURCE',
        `backup not found: ${id}`,
        'list them with `cleo backup list`',
      );
    }
    const file = STORE_LABELS.map((label) => join(dir, `${label}.${id}`)).find((p) =>
      existsSync(p),
    );
    // Keep the metadata as the source of an incomplete backup for a diagnostic dry run.
    const path =
      file ??
      (hasDocsBytes(dir, id)
        ? join(dir, `${DOCS_BYTES_SIDECAR_LABEL}.${id}`)
        : join(dir, `${id}.meta.json`));
    return { kind: 'backup', path, backupId: id };
  }
  const named = resolve(opts.cwd, String(opts.snapshot));
  if (!existsSync(named) || !statSync(named).isFile()) {
    // @sync-invariant none:input-shape the named snapshot does not exist
    throw restoreError(ExitCode.NOT_FOUND, 'E_RESTORE_SOURCE', `no snapshot file at ${named}`);
  }
  const real = realpathSync(named);
  const inBackups = existsSync(backups) && isInside(realpathSync(backups), real);
  if (!inBackups && opts.allowExternal !== true) {
    // @sync-invariant none:input-shape a file outside this project's backups may be another store
    throw restoreError(
      ExitCode.INVALID_INPUT,
      'E_RESTORE_EXTERNAL',
      `${real} is not under ${backups}; it may be another project's store`,
      'pass --allow-external if this file really is a snapshot of this project',
    );
  }
  return { kind: 'snapshot', path: real, backupId: null };
}

/** Refuse a snapshot whose own WAL holds commits the file lacks. */
function assertSelfContained(source: string): void {
  const wal = `${source}-wal`;
  if (existsSync(wal) && statSync(wal).size > 0) {
    // @sync-invariant none:input-shape a snapshot with a live WAL is incomplete
    throw restoreError(
      ExitCode.VALIDATION_ERROR,
      'E_RESTORE_SNAPSHOT_INCOMPLETE',
      `${source} has a non-empty ${basename(wal)}: its newest commits are not in the file`,
      'restore from a VACUUM INTO snapshot (cleo backup add), or checkpoint the copy first',
    );
  }
}

/** Whether `file` starts with the SQLite header. */
function hasSqliteHeader(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(SQLITE_HEADER.length);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return n === buf.length && buf.toString('latin1') === SQLITE_HEADER;
  } finally {
    closeSync(fd);
  }
}

/**
 * Verify a snapshot file read-only: the header, `PRAGMA integrity_check`, and
 * a project store's shape (`tasks_tasks`). Throws on any failure.
 */
function verifySnapshot(
  file: string,
  scope: 'project' | 'global' = 'project',
): StoreRestoreVerification {
  const sizeBytes = statSync(file).size;
  if (sizeBytes === 0 || !hasSqliteHeader(file)) {
    // @sync-invariant none:input-shape not a SQLite database
    throw restoreError(
      ExitCode.VALIDATION_ERROR,
      'E_RESTORE_SNAPSHOT_CORRUPT',
      `${file} is not a SQLite database (${sizeBytes} bytes, no header)`,
    );
  }
  let snap: ReturnType<typeof openCleoDbSnapshot> | undefined;
  try {
    snap = openCleoDbSnapshot(file, { readOnly: true, applyPragmas: false });
    const rows = snap.db.prepare('PRAGMA integrity_check').all() as Array<{
      integrity_check: string;
    }>;
    const integrity = rows.map((r) => r.integrity_check).join('; ');
    if (integrity !== 'ok') {
      // @sync-invariant none:input-shape the snapshot fails its integrity check
      throw restoreError(
        ExitCode.VALIDATION_ERROR,
        'E_RESTORE_SNAPSHOT_CORRUPT',
        `${file} fails integrity_check: ${integrity.slice(0, 500)}`,
      );
    }
    const db = snap.db;
    const has = (table: string) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
      undefined;
    // A project store holds the task tables; the global store holds the
    // nexus registry and no task tables. Neither is ever placed as the other.
    const shaped =
      scope === 'project'
        ? has('tasks_tasks')
        : has('nexus_project_registry') && !has('tasks_tasks');
    if (!shaped) {
      // @sync-invariant none:input-shape not a store of this scope
      throw restoreError(
        ExitCode.VALIDATION_ERROR,
        'E_RESTORE_SNAPSHOT_SHAPE',
        scope === 'project'
          ? `${file} is not a project cleo.db (no tasks_tasks table)`
          : `${file} is not the global cleo.db (no nexus_project_registry table, or it holds task tables)`,
      );
    }
    const tasks = has('tasks_tasks')
      ? (db.prepare('SELECT count(*) AS n FROM tasks_tasks').get() as { n: number }).n
      : 0;
    return { integrity, tasks, sizeBytes };
  } catch (err) {
    if (err instanceof CleoError) throw err;
    // @sync-invariant none:input-shape the snapshot cannot be read as a database
    throw restoreError(
      ExitCode.VALIDATION_ERROR,
      'E_RESTORE_SNAPSHOT_CORRUPT',
      `${file} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    snap?.close();
  }
}

/**
 * Nearly every cleo process opens the global store, so a global restore
 * usually waits for all of them (T13245).
 */
function globalHintOf(scope: 'project' | 'global'): string {
  return scope === 'global'
    ? ' The global store is open in nearly every cleo process: stop ALL of them (agent sessions, daemons, Studio), then retry.'
    : '';
}

/** Close this process's own handles, so that they never count as another user of the store. */
async function closeOwnHandles(): Promise<void> {
  const { closeAllDatabases } = await import('./sqlite.js');
  await closeAllDatabases();
  const { _resetDualScopeDbCache } = await import('./dual-scope-db.js');
  _resetDualScopeDbCache();
}

/**
 * Refuse while the operating system shows `target` open in another process. The
 * file is never opened with SQLite, so this works on a damaged store and writes
 * nothing (T16479).
 */
async function assertClosedByOs(
  target: string,
  assumeStoppedIfUnverifiable: boolean,
  scope: 'project' | 'global',
  holderWaitMs?: number,
): Promise<void> {
  if (!existsSync(target)) return;
  const { assertRepairQuiescent, StoreHolder } = await import('./repair-store-files.js');
  try {
    await assertRepairQuiescent(target, [], holderWaitMs);
  } catch (err) {
    const why = (err instanceof Error ? err.message : String(err)).replace(/^E_STORE_IN_USE: /, '');
    if (err instanceof CleoError && err.cause instanceof StoreHolder) {
      // @sync-invariant none:local-only a proven holder of the local store; nothing is written
      throw restoreError(
        ExitCode.LOCK_TIMEOUT,
        'E_RESTORE_STORE_BUSY',
        `another process uses ${target}: ${why}`,
        `${err.fix ?? 'Stop it.'} Then run it again.${globalHintOf(scope)}`,
      );
    }
    // Nothing could be proven; the operator vouched that every cleo process is stopped.
    if (assumeStoppedIfUnverifiable) return;
    // @sync-invariant none:local-only the liveness of the store cannot be checked; nothing is written
    throw restoreError(
      ExitCode.LOCK_TIMEOUT,
      'E_RESTORE_STORE_BUSY',
      `cannot check whether another process uses ${target}: ${why}`,
      `stop every cleo process (sessions, daemons, agents), then run it again.${
        scope === 'project'
          ? ' If it still cannot be checked, `cleo backup recover tasks --no-delta --from-snapshot <absolute path of the backup file> --force` restores on your word that all of them are stopped.'
          : globalHintOf(scope)
      }`,
    );
  }
}

/**
 * Why the real run would be refused now, for a dry run (T16479). Checks through
 * the operating system alone, so no live file is opened or written.
 */
async function dryRunRefusal(
  opts: StoreRestoreOptions,
  scope: 'project' | 'global',
  files: readonly string[],
): Promise<Pick<StoreRestoreResult, 'blocked'>> {
  try {
    if (scope === 'project') {
      // The rule of assertRestoreTargetConfirmed, without its audit row.
      const refusal = ownerStoreRewriteRefusal('restore', join(opts.projectRoot, '.cleo'), {
        cwd: opts.cwd,
        confirmOwnerStore: opts.confirmOwnerStore,
      });
      if (refusal !== null) throw refusal;
    }
    await closeOwnHandles();
    for (const file of files) {
      await assertClosedByOs(file, opts.assumeStoppedIfUnverifiable === true, scope, 0);
    }
    return {};
  } catch (err) {
    if (!(err instanceof CleoError)) throw err;
    return { blocked: { reason: err.message, ...(err.fix ? { fix: err.fix } : {}) } };
  }
}

/**
 * Refuse while another process uses the live store. This process's own
 * handles are closed first.
 */
async function assertQuiescent(
  target: string,
  assumeStoppedIfUnverifiable = false,
  scope: 'project' | 'global' = 'project',
): Promise<void> {
  const globalHint = globalHintOf(scope);
  await closeOwnHandles();
  if (!existsSync(target)) return;
  let held: ReturnType<typeof foreignWriterLeases>;
  let open: boolean;
  try {
    held = foreignWriterLeases(target);
    open = storeOpenElsewhere(target);
  } catch {
    // SQLite cannot read a damaged live store; the operating system still
    // knows who has the file open (T16479).
    return assertClosedByOs(target, assumeStoppedIfUnverifiable, scope);
  }
  if (held.length > 0) {
    // @sync-invariant none:local-only another process holds a writer lease; nothing is written
    throw restoreError(
      ExitCode.LOCK_TIMEOUT,
      'E_RESTORE_STORE_BUSY',
      `another cleo process is writing to ${target} (${held.map((h) => `${h.lane} lane, pid ${h.holderPid}`).join('; ')}); restoring now would lose its writes`,
      `wait for it to finish (or stop it), then run it again.${globalHint}`,
    );
  }
  if (open) {
    // @sync-invariant none:local-only another connection holds the store open; nothing is written
    throw restoreError(
      ExitCode.LOCK_TIMEOUT,
      'E_RESTORE_STORE_BUSY',
      `another process has ${target} open (a cleo session, daemon or tool); it would keep writing to the replaced store`,
      `close it (end the session, \`cleo daemon stop\`), then run it again.${globalHint}`,
    );
  }
  // SQLite does not see a handle that holds no lock; the operating system does.
  // SQLite did answer here, so an inconclusive check does not refuse (T16479).
  await assertClosedByOs(target, true, scope);
}

/** Copy `from` to `to` and flush it to disk. */
function copyDurable(from: string, to: string): void {
  copyFileSync(from, to);
  const fd = openSync(to, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Keep the live store before it is replaced: copy it with its sidecars, fold
 * the WAL into the copy (a writable private copy, so the live file is never
 * opened), and list it as a backup so `--id` restores it.
 */
function keepLiveStore(
  target: string,
  sqliteDir: string,
  backupId: string,
  now: Date,
): StoreRestoreKept {
  mkdirSync(sqliteDir, { recursive: true });
  const kept = join(sqliteDir, `cleo.db.${backupId}`);
  copyDurable(target, kept);
  for (const s of SIDECARS) {
    if (existsSync(target + s)) copyDurable(target + s, kept + s);
  }
  let checkpointed = false;
  let db: DatabaseSync | undefined;
  try {
    db = openCleoDbSnapshot(kept, { readOnly: false, applyPragmas: false }).db;
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    db = undefined;
    checkpointed = true;
  } catch {
    // A damaged live store: its raw files are kept as they are.
  } finally {
    db?.close();
  }
  // After a clean checkpoint the copy is self-contained; its sidecars go.
  const sidecars: string[] = [];
  for (const s of SIDECARS) {
    const p = kept + s;
    if (!existsSync(p)) continue;
    if (checkpointed) rmSync(p, { force: true });
    else {
      // Named so the backup list treats them as part of this backup.
      const named = join(sqliteDir, `cleo.db${s}.${backupId}`);
      renameSync(p, named);
      sidecars.push(named);
    }
  }
  writePreRestoreMeta(
    sqliteDir,
    backupId,
    now,
    ['cleo.db'],
    `the live cleo.db replaced by a restore (T13240)${checkpointed ? '' : '; its WAL could not be folded in, raw sidecars kept'}`,
  );
  return { backupId, path: kept, checkpointed, sidecars };
}

/** A fresh `pre-restore-<timestamp>[-n]` backup id. */
function preRestoreId(sqliteDir: string, now: Date): string {
  let backupId = `pre-restore-${formatBackupTimestamp(now)}`;
  for (let n = 2; existsSync(join(sqliteDir, `${backupId}.meta.json`)); n++) {
    backupId = `pre-restore-${formatBackupTimestamp(now)}-${n}`;
  }
  return backupId;
}

/** The pinned sidecar of a `pre-restore-*` backup, so `--id` undoes the restore. */
function writePreRestoreMeta(
  sqliteDir: string,
  backupId: string,
  now: Date,
  files: string[],
  note: string,
): void {
  writeFileSync(
    join(sqliteDir, `${backupId}.meta.json`),
    `${JSON.stringify(
      {
        backupId,
        type: 'pre-restore',
        timestamp: now.toISOString(),
        note,
        files,
        pinned: true,
        pinnedReason: 'undo of a store restore',
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * Keep the live docs bytes and databases under the undo backup `keepId`
 * before a restore replaces them. A live docs database the keep did not
 * capture aborts the restore, as a failed store keep does.
 *
 * @returns Whether anything was kept.
 */
function keepLiveDocs(cleoDir: string, sqliteDir: string, keepId: string): boolean {
  const live = liveDocsDbLabels(cleoDir);
  const kept = backupDocsBytes(cleoDir, sqliteDir, keepId);
  const missing = live.filter((label) => !(kept?.dbs ?? []).includes(label));
  if (missing.length > 0) {
    // @sync-invariant none:local-only the safety copy of a local docs database failed; nothing is replaced
    throw restoreError(
      ExitCode.FILE_ERROR,
      'E_RESTORE_KEEP_FAILED',
      `the live ${missing.join(', ')} could not be kept before the restore: ${(kept?.skipped ?? []).join('; ') || 'not captured'}`,
      'check the database with `cleo doctor`, then run the restore again',
    );
  }
  return kept !== null;
}

/** Placeholder verification of a docs-only backup: there is no store file to check. */
const DOCS_ONLY_VERIFICATION: StoreRestoreVerification = {
  integrity: 'not checked: docs-only backup (no store file)',
  tasks: 0,
  sizeBytes: 0,
};

/**
 * Restore a docs-only backup (T13704 LOW c): the docs bytes alone, with the
 * same busy refusal, safety copy and verification as a store restore.
 */
function restoreDocsOnly(
  opts: StoreRestoreOptions,
  source: StoreRestoreSource,
  target: string,
  backupId: string,
  captureWarnings: string[],
): StoreRestoreResult {
  const base = {
    scope: 'project' as const,
    target,
    source,
    verification: DOCS_ONLY_VERIFICATION,
    kept: null,
    removedSidecars: [],
  };
  if (opts.dryRun === true)
    return {
      ...base,
      dryRun: true,
      restored: false,
      undo: null,
      ...(captureWarnings.length > 0 ? { partial: true, warnings: captureWarnings } : {}),
    };
  assertRestoreTargetConfirmed(opts.projectRoot, {
    cwd: opts.cwd,
    confirmOwnerStore: opts.confirmOwnerStore,
  });
  const cleoDir = dirname(target);
  const sqliteDir = join(cleoDir, 'backups', 'sqlite');
  const now = opts.now ?? new Date();
  assertDocsDbsQuiescent(cleoDir);
  const keepId = preRestoreId(sqliteDir, now);
  const docsKept = keepLiveDocs(cleoDir, sqliteDir, keepId);
  if (docsKept) {
    writePreRestoreMeta(
      sqliteDir,
      keepId,
      now,
      [],
      'the live docs bytes replaced by a restore (T13708)',
    );
  }
  const docsBytes = restoreDocsBytes(cleoDir, sqliteDir, backupId);
  const warnings = [
    ...captureWarnings,
    ...(docsBytes?.failed.map((f) => `docs bytes not restored: ${f}`) ?? []),
  ];
  return {
    ...base,
    dryRun: false,
    restored:
      docsBytes !== null && (docsBytes.dbsRestored.length > 0 || docsBytes.filesRestored > 0),
    undo: docsKept ? `cleo restore backup --id ${keepId}` : null,
    ...(docsBytes !== null ? { docsBytes } : {}),
    ...(warnings.length > 0 ? { partial: true, warnings } : {}),
  };
}

/**
 * Refuse while another connection holds a live docs database open: the
 * restore replaces it, and that connection would keep writing to the old one.
 */
function assertDocsDbsQuiescent(cleoDir: string): void {
  const busy = docsDbsOpenElsewhere(cleoDir);
  if (busy.length === 0) return;
  // @sync-invariant none:local-only another connection holds a docs database open; nothing is written
  throw restoreError(
    ExitCode.LOCK_TIMEOUT,
    'E_RESTORE_STORE_BUSY',
    `another process has ${busy.join(', ')} open; it would keep writing to the replaced file`,
    'stop every cleo process (sessions, daemons, Studio), then run it again',
  );
}

/**
 * Restore the live project `cleo.db` from a named snapshot or a backup id
 * (T13240). See the module comment for the order of the steps.
 *
 * @param opts - The source, the project and the guards.
 * @returns What was verified, kept and placed (or would be, on a dry run).
 * @throws {CleoError} `E_RESTORE_SOURCE`, `E_RESTORE_EXTERNAL`,
 *   `E_RESTORE_SNAPSHOT_INCOMPLETE`, `E_RESTORE_SNAPSHOT_CORRUPT`,
 *   `E_RESTORE_SNAPSHOT_SHAPE`, `E_RESTORE_STORE_BUSY`, or the worktree guard's refusal.
 * @task T13240
 */
export async function restoreStoreSnapshot(opts: StoreRestoreOptions): Promise<StoreRestoreResult> {
  const scope = opts.scope ?? 'project';
  const target =
    scope === 'project'
      ? resolveDualScopeDbPath('project', opts.projectRoot)
      : resolveDualScopeDbPath('global');
  const cleoDir = dirname(target);
  const source = resolveSource(opts, cleoDir);
  let captureWarnings: string[] = [];
  if (source.backupId !== null) {
    const id = source.backupId;
    const meta = readRestoreMetadata(dirname(source.path), id);
    if (!meta) {
      // @sync-invariant none:local-only invalid local backup metadata, no files placed
      throw restoreError(
        ExitCode.FILE_ERROR,
        'E_RESTORE_SOURCE',
        `invalid backup metadata for ${id}`,
      );
    }
    const docsOnly = basename(source.path) === `${DOCS_BYTES_SIDECAR_LABEL}.${id}`;
    const undo =
      docsOnly &&
      scope === 'project' &&
      id.startsWith('pre-restore-') &&
      meta.type === 'pre-restore' &&
      meta.files.length === 0;
    const errors = meta.captureErrors ?? [];
    const storeFailed = errors.some((e) => STORE_LABELS.some((label) => label === e.target));
    const storeMissing = !undo && (docsOnly || basename(source.path) === `${id}.meta.json`);
    captureWarnings = errors.map(({ target, error }) => `${target} was not captured: ${error}`);
    if (storeMissing && !storeFailed) captureWarnings.push(`cleo.db is missing from backup ${id}`);
    if (scope === 'project') {
      captureWarnings.push(...docsBytesMetaWarnings(dirname(source.path), id, meta));
    }
    if (storeMissing || storeFailed) {
      return {
        scope,
        target,
        source,
        dryRun: opts.dryRun === true,
        restored: false,
        partial: true,
        warnings: captureWarnings,
        verification: { integrity: 'not checked: incomplete backup', tasks: 0, sizeBytes: 0 },
        kept: null,
        removedSidecars: [],
        undo: null,
      };
    }
    if (undo) {
      const result = restoreDocsOnly(opts, source, target, id, captureWarnings);
      return opts.dryRun === true
        ? { ...result, ...(await dryRunRefusal(opts, scope, docsDbPaths(cleoDir))) }
        : result;
    }
  }
  const live = existsSync(target) ? realpathSync(target) : target;
  if ([live, ...SIDECARS.map((x) => live + x)].includes(source.path)) {
    // @sync-invariant none:input-shape the live store cannot be its own snapshot
    throw restoreError(ExitCode.INVALID_INPUT, 'E_RESTORE_SOURCE', 'the source is the live store');
  }
  assertSelfContained(source.path);
  if (opts.dryRun === true) {
    const verification = verifySnapshot(source.path, scope);
    const docs =
      scope === 'project' &&
      source.backupId !== null &&
      hasDocsBytes(dirname(source.path), source.backupId);
    return {
      dryRun: true,
      scope,
      restored: false,
      target,
      source,
      verification,
      ...(await dryRunRefusal(opts, scope, [target, ...(docs ? docsDbPaths(cleoDir) : [])])),
      ...(captureWarnings.length > 0 ? { partial: true, warnings: captureWarnings } : {}),
      kept: null,
      removedSidecars: [],
      undo: null,
    };
  }
  // A worktree may hold its own project store, never its own global one.
  if (scope === 'project') {
    assertRestoreTargetConfirmed(opts.projectRoot, {
      cwd: opts.cwd,
      confirmOwnerStore: opts.confirmOwnerStore,
    });
  }
  // The private copy is what gets verified and placed.
  mkdirSync(cleoDir, { recursive: true });
  const staged = `${target}.restore-${process.pid}-${Date.now()}`;
  copyDurable(source.path, staged);
  try {
    const verification = verifySnapshot(staged, scope);
    await assertQuiescent(target, opts.assumeStoppedIfUnverifiable === true, scope);
    const now = opts.now ?? new Date();
    const sqliteDir = join(cleoDir, 'backups', 'sqlite');
    const keepId = preRestoreId(sqliteDir, now);
    // T13708: a backup id restores the docs byte surfaces with the store.
    // Busy docs databases refuse before anything changes, and the live bytes
    // and databases are kept under the undo backup first (outside the
    // first-open lock: a full pass over the byte trees blocks for seconds).
    const docsFrom =
      scope === 'project' && source.backupId !== null && hasDocsBytes(sqliteDir, source.backupId)
        ? source.backupId
        : null;
    let docsKept = false;
    if (docsFrom !== null) {
      assertDocsDbsQuiescent(cleoDir);
      docsKept = keepLiveDocs(cleoDir, sqliteDir, keepId);
    }
    const { FIRST_OPEN_LOCK_SUFFIX } = await import('./sqlite.js');
    const placed = await withLock(
      `${target}${FIRST_OPEN_LOCK_SUFFIX}`,
      async (): Promise<{ kept: StoreRestoreKept | null; removed: string[] }> => {
        // T13258: from here until the swap is done, every store open (they
        // never take this lock) waits on, then refuses, this marker.
        const release = writeRestoreMarker(target, 'restore');
        try {
          await assertQuiescent(target, opts.assumeStoppedIfUnverifiable === true, scope);
          const kept = existsSync(target) ? keepLiveStore(target, sqliteDir, keepId, now) : null;
          if (kept === null && docsKept) {
            writePreRestoreMeta(
              sqliteDir,
              keepId,
              now,
              [],
              'the live docs bytes replaced by a restore (T13708)',
            );
          }
          const intent = captureStoreRestoreIntent(target, source.path, now.toISOString());
          const intentMarker = prepareStoreRestoreIntent(target, intent, repairFileHash(staged));
          const removed: string[] = [];
          for (const s of SIDECARS) {
            if (existsSync(target + s)) {
              unlinkSync(target + s);
              removed.push(target + s);
            }
          }
          opts.beforeSwap?.();
          renameSync(staged, target);
          writeStoreRestoreIntentMarker({ ...intentMarker, state: 'committed' });
          assertNoStraySidecars(target, kept);
          return { kept, removed };
        } finally {
          release();
        }
      },
    );
    // The placed file is the verified copy; check it reads in place.
    const after = verifySnapshot(target, scope);
    getLogger('store-restore').warn(
      { target, source: source.path, kept: placed.kept?.path ?? null, tasks: after.tasks },
      `${scope} store restored from a snapshot (T13240)`,
    );
    const docsBytes = docsFrom !== null ? restoreDocsBytes(cleoDir, sqliteDir, docsFrom) : null;
    const warnings = [
      ...captureWarnings,
      ...(docsBytes?.failed.map((f) => `docs bytes not restored: ${f}`) ?? []),
    ];
    if (warnings.length > 0) {
      getLogger('store-restore').warn({ backupId: docsFrom, warnings }, 'partial restore (T13709)');
    }
    return {
      dryRun: false,
      scope,
      restored: true,
      target,
      source,
      verification,
      kept: placed.kept,
      removedSidecars: placed.removed,
      undo: placed.kept
        ? `cleo restore backup${scope === 'global' ? ' --scope global' : ''} --id ${placed.kept.backupId}`
        : docsKept
          ? `cleo restore backup --id ${keepId}`
          : null,
      ...(docsBytes !== null ? { docsBytes } : {}),
      ...(warnings.length > 0 ? { partial: true, warnings } : {}),
    };
  } finally {
    // Verifying a WAL-mode copy can leave its own sidecars beside it.
    for (const p of [staged, ...SIDECARS.map((x) => staged + x)]) rmSync(p, { force: true });
  }
}

/**
 * After the swap, still under the marker: a `-wal`/`-shm`/`-journal` beside
 * the restored file was created by something that opened the OLD file inside
 * the window (the restore removed every sidecar before the rename). Its pages
 * belong to the replaced database, so it is removed before anything reads the
 * restored file, and the restore fails loudly (T13258).
 */
function assertNoStraySidecars(target: string, kept: StoreRestoreKept | null): void {
  const stray = SIDECARS.map((s) => target + s).filter((p) => existsSync(p));
  if (stray.length === 0) return;
  for (const p of stray) rmSync(p, { force: true });
  // @sync-invariant none:local-only a raced local store swap; the stray sidecars of the replaced file are removed, no synced row is written
  throw restoreError(
    ExitCode.CONCURRENT_MODIFICATION,
    'E_RESTORE_RACED',
    `another process opened ${target} during the swap and left ${stray.map((p) => basename(p)).join(', ')} (removed: they belong to the replaced store)`,
    `stop every cleo process, run \`PRAGMA integrity_check\` on the store (cleo doctor), and re-run the restore${kept ? `; the replaced store is kept as backup ${kept.backupId}` : ''}`,
  );
}
