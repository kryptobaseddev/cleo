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
 * 3. Refuse unless nobody else uses the live store: this process's handles
 *    are closed first, then the operating system is asked who has the file
 *    open, which works on a damaged store and leaves it as it was. A holder
 *    that is seen refuses. Only for a store that SQLite cannot probe and that
 *    others may write is the operator's word (`--force`) needed.
 * 4. Under the first-open lock (a store's first open also takes it), keep the
 *    replaced store: copy it with its sidecars, byte for byte, and list it as
 *    a `pre-restore-*` backup, so `--id` undoes the restore (its WAL is folded
 *    in then, in the private copy). A copy that fails replaces nothing.
 * 5. Check once more that nobody opened the store and that no byte changed
 *    since the keep, and probe SQLite's locks on the live store if its copy
 *    can be probed; a refusal here names the kept files. Then move the live
 *    `-wal`/`-shm`/`-journal` aside (they belong to the replaced file; they
 *    go back if the swap fails), rename the verified copy over `cleo.db`, and
 *    check the result. After a kill in between, the next open or restore puts
 *    them back (restore-marker.ts). A later failure says that the store was replaced.
 * 6. For a backup id that captured the docs byte surfaces (T13708): before
 *    step 4's lock, refuse while a docs database is open elsewhere (asked as
 *    in steps 3 and 5) and keep the live docs bytes under the same
 *    `pre-restore-*` backup; after the swap, place every verified docs byte.
 *    Anything that fails verification makes the result `partial`, with
 *    `warnings` (T13709). A damaged docs database is kept as raw files, named
 *    in `damaged` (T16488). If one cannot be kept, the restore aborts before
 *    any swap. So it does when one changed since it was kept, and before each
 *    one is replaced that is asked again. A backup
 *    holding only docs bytes (the docs-only undo of a restore onto a project
 *    with no live store) restores them alone.
 *
 * Residual: a program other than CLEO that opens the store between the last
 * check and the rename is not excluded (CLEO itself waits on the marker). And
 * a docs database written between the store swap and its own placement is not
 * replaced: the restore is then partial and says so.
 *
 * @task T13240
 * @module store/restore-store
 */

import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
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
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  StoreRepairFile,
  StoreRestoreDocsBytes,
  StoreRestoreKept,
  StoreRestoreResult,
  StoreRestoreSource,
  StoreRestoreVerification,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { getLogger } from '../logger.js';
import { PLAIN_NAME } from '../security/input-sanitization.js';
import { forgetReleasedContent, formatBackupTimestamp } from './backup-sidecar.js';
import {
  backupDocsBytes,
  DOCS_BYTES_SIDECAR_LABEL,
  docsBytePoolDir,
  docsBytesMetaWarnings,
  docsDbPaths,
  hasDocsBytes,
  liveDocsDbs,
  readRestoreMetadata,
  restoreDocsBytes,
  unreadableDocsFile,
} from './docs-bytes-backup.js';
import { resolveDualScopeDbPath } from './dual-scope-db.js';
import { withLock } from './lock.js';
import {
  captureStoreRestoreIntent,
  copyingInto,
  copyRepairOriginals,
  copyRepairWalView,
  openCleoDbImmutable,
  openCleoDbSnapshot,
  prepareStoreRestoreIntent,
  repairFileHash,
  repairFsync,
} from './open-cleo-db.js';
import { integrityCheck } from './portable-bundle-scan.js';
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
   * When other users may write the live store, their processes do not show, and
   * the store is too damaged for SQLite's locks: proceed only with this, the
   * operator's statement that no process has it open (`--force`). It overrides
   * neither a holder that WAS seen nor a check that failed.
   */
  readonly assumeStoppedIfUnverifiable?: boolean;
  /** Clock (tests). */
  readonly now?: Date;
  /**
   * Called inside the swap window, after the live sidecars are moved aside and
   * before the rename, with the marker held (tests: a racing open).
   *
   * @internal
   */
  readonly beforeSwap?: () => void;
}

/** A project store's file sidecars, in the order SQLite reads them. */
const SIDECARS = ['-wal', '-shm', '-journal'] as const;

/** Store-file labels a backup may carry, newest name first; all hold the same file. */
const STORE_LABELS = ['cleo.db', 'tasks.db', 'brain.db'] as const;

const SQLITE_HEADER = 'SQLite format 3\u0000';

function restoreError(
  code: ExitCode,
  id: string,
  message: string,
  fix?: string,
  cause?: unknown,
): CleoError {
  // @sync-invariant none:local-only a refused restore of the whole local store file; no synced row is written
  return new CleoError(code, `${id}: ${message}`, { ...(fix ? { fix } : {}), cause });
}

/** SQLite's BUSY, LOCKED, NOMEM, READONLY, IOERR, FULL and CANTOPEN: they say nothing about the bytes. */
const NOT_DAMAGE = new Set([5, 6, 7, 8, 10, 13, 14]);

/** Whether a failed verification found the bytes damaged, not a disk, memory or lock in the way. */
function foundDamage(err: unknown): boolean {
  if (err instanceof CleoError) {
    // An emptied store beside its WAL is refused before SQLite opens it (T15933).
    if (err.codeName === 'E_DB_CORRUPT') return true;
    if (err.cause !== undefined) return foundDamage(err.cause);
    return /^E_RESTORE_SNAPSHOT_(?:CORRUPT|SHAPE):/.test(err.message);
  }
  return (
    err instanceof Error &&
    'errcode' in err &&
    typeof err.errcode === 'number' &&
    !NOT_DAMAGE.has(err.errcode & 0xff)
  );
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
    if (!PLAIN_NAME.test(id)) {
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

/**
 * What the metadata of a restore source records, without opening a database.
 *
 * @returns `warnings`: where the backup falls short, so its restore is partial;
 *   `storeless`: it holds no store; `undo`: it holds the docs bytes of an undo alone.
 */
function readCapture(
  source: StoreRestoreSource,
  scope: 'project' | 'global',
): { warnings: string[]; storeless: boolean; undo: boolean } {
  const id = source.backupId;
  if (id === null) return { warnings: [], storeless: false, undo: false };
  const dir = dirname(source.path);
  const meta = readRestoreMetadata(dir, id);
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
  const failed = errors.some((e) => STORE_LABELS.some((label) => label === e.target));
  const missing = !undo && (docsOnly || basename(source.path) === `${id}.meta.json`);
  const warnings = errors.map(({ target, error }) => `${target} was not captured: ${error}`);
  if (missing && !failed) warnings.push(`cleo.db is missing from backup ${id}`);
  if (scope === 'project') warnings.push(...docsBytesMetaWarnings(dir, id, meta));
  return { warnings, storeless: missing || failed, undo };
}

/** The WAL or rollback journal beside `file` that has content, if any: only the main file is ever placed. */
function pendingSidecar(file: string): string | undefined {
  return [`${file}-wal`, `${file}-journal`].find((p) => existsSync(p) && statSync(p).size > 0);
}

/** Refuse a snapshot whose own WAL or rollback journal holds what the file lacks. */
function assertSelfContained(source: string): void {
  const pending = pendingSidecar(source);
  if (pending !== undefined) {
    // @sync-invariant none:input-shape a snapshot with a live WAL or journal is incomplete
    throw restoreError(
      ExitCode.VALIDATION_ERROR,
      'E_RESTORE_SNAPSHOT_INCOMPLETE',
      `${source} has a non-empty ${basename(pending)}: the file alone is not complete`,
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
 * a project store's shape (`tasks_tasks`). Throws on any failure; the error
 * calls the file `named`.
 */
function verifySnapshot(
  file: string,
  scope: 'project' | 'global' = 'project',
  named = file,
): StoreRestoreVerification {
  const sizeBytes = statSync(file).size;
  if (sizeBytes === 0 || !hasSqliteHeader(file)) {
    // @sync-invariant none:input-shape not a SQLite database
    throw restoreError(
      ExitCode.VALIDATION_ERROR,
      'E_RESTORE_SNAPSHOT_CORRUPT',
      `${named} is not a SQLite database (${sizeBytes} bytes, no header)`,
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
        `${named} fails integrity_check: ${integrity.slice(0, 500)}`,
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
          ? `${named} is not a project cleo.db (no tasks_tasks table)`
          : `${named} is not the global cleo.db (no nexus_project_registry table, or it holds task tables)`,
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
      `${named} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
      undefined,
      err,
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

/** Run `use` on private copies of databases with their WAL and journal; the originals are only read. */
async function onPrivateCopies<T>(
  databases: readonly ((suffix: string) => string)[],
  use: (copies: string[]) => T,
): Promise<T> {
  const { allocateScratch, releaseScratch } = await import('../paths.js');
  const parts = databases.flatMap((fileOf, i) =>
    ['', '-wal', '-journal']
      .filter((s) => existsSync(fileOf(s)))
      .map((s) => ({ from: fileOf(s), to: `copy-${i}.db${s}` })),
  );
  const sources = parts.map((part) => part.from);
  const scratch = copyingInto(sources, () =>
    allocateScratch({ owner: 'store/restore-store', purpose: 'private-copy' }),
  );
  try {
    copyingInto(sources, () => {
      for (const { from, to } of parts) {
        copyFileSync(from, join(scratch, to));
        // A read-only store gives a read-only copy, whose WAL SQLite cannot fold (T16481).
        chmodSync(join(scratch, to), 0o600);
      }
    });
    return use(databases.map((_, i) => join(scratch, `copy-${i}.db`)));
  } finally {
    releaseScratch(scratch);
  }
}

/**
 * Whether SQLite can take its locks on these bytes, tried on a private copy:
 * when it can, a failure to lock the live store means that somebody holds it.
 */
async function lockProbeWorks(fileOf: (suffix: string) => string): Promise<boolean> {
  if (!canWrite(fileOf(''))) return false;
  return onPrivateCopies([fileOf], ([copy]) => copy !== undefined && takesLocks(copy));
}

/** Whether this user may write `file`: on a read-only one SQLite takes no lock, whoever holds it. */
function canWrite(file: string): boolean {
  try {
    accessSync(file, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** {@link lockProbeWorks} on a copy that is there; like every close, it folds the WAL in. */
function takesLocks(copy: string): boolean {
  try {
    foreignWriterLeases(copy);
  } catch {
    return false;
  }
  return !storeOpenElsewhere(copy);
}

/**
 * Refuse when a process is seen using `target`, when the check itself fails, or
 * when others could write to it unseen and it is too damaged for SQLite's locks,
 * which the last check before the swap asks. `liftUnseen` (the operator's word)
 * lifts only that last reason, never the other two. The live files are
 * not opened with SQLite here: closing such a handle would fold the WAL in and
 * delete it, on a store that may then not be restored (T16479).
 */
async function assertQuiescent(
  target: string,
  liftUnseen: boolean,
  scope: 'project' | 'global',
  holderWaitMs?: number,
): Promise<void> {
  if (!existsSync(target)) return;
  const { probeStoreHolders } = await import('./repair-store-files.js');
  const answer = await probeStoreHolders(target, holderWaitMs);
  if (answer.state === 'free') return;
  if (answer.state === 'held') {
    // @sync-invariant none:local-only a proven holder of the local store; nothing is replaced
    throw restoreError(
      ExitCode.LOCK_TIMEOUT,
      'E_RESTORE_STORE_BUSY',
      `another process uses ${target}: ${answer.reason}`,
      `${answer.fix ?? 'Stop it.'} Then run it again (\`cleo daemon stop\` stops the daemon).${globalHintOf(scope)}`,
    );
  }
  if (answer.state === 'unknown') {
    // @sync-invariant none:local-only the check of the local store failed; nothing is replaced
    throw restoreError(
      ExitCode.LOCK_TIMEOUT,
      'E_RESTORE_STORE_BUSY',
      `cannot check whether another process uses ${target}: ${answer.reason}`,
      `${answer.fix ?? 'Stop every process that may use this store.'} Then run it again; --force does not lift this.${globalHintOf(scope)}`,
    );
  }
  // Nobody was seen, but others could be there: the operator vouched that they
  // are not, or SQLite's locks will tell.
  if (liftUnseen || (await lockProbeWorks((s) => target + s))) return;
  // @sync-invariant none:local-only the liveness of the store cannot be proven; nothing is replaced
  throw restoreError(
    ExitCode.LOCK_TIMEOUT,
    'E_RESTORE_STORE_BUSY',
    `cannot tell whether another process uses ${target}: ${answer.reason}`,
    `stop everything that may have this store open, for every user and in every container, then run the same command with --force: \`cleo restore backup${scope === 'global' ? ' --scope global' : ''} --id <backupId> --force\`${scope === 'project' ? ' (or `cleo backup recover tasks --no-delta --force`)' : ''}. With --force you vouch that nothing has it open; a process that is seen is refused all the same.`,
  );
}

/**
 * Why the real run would be refused now, for a dry run (T16479). Checks through
 * the operating system alone, so no live file is opened or written.
 */
async function dryRunRefusal(
  opts: StoreRestoreOptions,
  scope: 'project' | 'global',
  store: string | null,
  docsOf: string | null,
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
    if (store !== null)
      await assertQuiescent(store, opts.assumeStoppedIfUnverifiable === true, scope, 0);
    if (docsOf !== null) {
      for (const file of docsDbPaths(docsOf))
        await assertQuiescent(file, opts.assumeStoppedIfUnverifiable === true, scope, 0);
      const unreadable = unreadableDocsFile(docsOf, join(docsOf, 'backups', 'sqlite'));
      // @sync-invariant none:local-only an unreadable local docs file; a dry run writes nothing
      if (unreadable) throw docsFileUnreadable(unreadable.file, unreadable.error);
    }
    return {};
  } catch (err) {
    if (!(err instanceof CleoError)) throw err;
    return { blocked: { reason: err.message, ...(err.fix ? { fix: err.fix } : {}) } };
  }
}

/** Copy `from` to `to`, writable for its owner, and flush it to disk. */
function copyDurable(from: string, to: string): void {
  copyFileSync(from, to);
  chmodSync(to, statSync(from).mode | 0o600);
  const fd = openSync(to, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Where a kept database has its sidecar `suffix`: named so the backup list reads it as part of that backup. */
function keptSidecar(kept: string, suffix: string): string {
  return join(dirname(kept), basename(kept).replace('.db', `.db${suffix}`));
}

/** Copy `target` and its sidecars to `kept`, byte for byte, checked and flushed. */
function keepRaw(
  target: string,
  kept: string,
): { files: readonly StoreRepairFile[]; sidecars: readonly string[] } {
  const files = copyingInto(
    ['', ...SIDECARS].map((s) => target + s),
    () => copyRepairOriginals(target, kept),
    dirname(kept),
  );
  const sidecars: string[] = [];
  for (const s of SIDECARS) {
    if (!existsSync(kept + s)) continue;
    renameSync(kept + s, keptSidecar(kept, s));
    sidecars.push(keptSidecar(kept, s));
  }
  return { files, sidecars };
}

/** The sidecars of a kept store that hold commits its main file lacks. */
function keptCommits(kept: string): string[] {
  if (!basename(kept).startsWith('cleo.db.')) return [];
  return ['-wal', '-journal'].filter((suffix) => {
    const p = keptSidecar(kept, suffix);
    return existsSync(p) && statSync(p).size > 0;
  });
}

/**
 * Copy a restore source to the private file `to`. The commits that a kept store
 * has in its WAL are folded into this copy, never into the kept files. Refuses
 * when that fails: the swap places the main file only, and the commits left in
 * a WAL beside it would be lost.
 *
 * @returns Whether the WAL holds commits that SQLite cannot read, so the copy lacks them.
 */
function stageSource(source: string, to: string): boolean {
  const commits = keptCommits(source);
  copyingInto(
    [source, ...commits.map((suffix) => keptSidecar(source, suffix))],
    () => {
      copyDurable(source, to);
      for (const suffix of commits) copyDurable(keptSidecar(source, suffix), to + suffix);
    },
    dirname(to),
  );
  if (commits.length === 0) return false;
  let dropped = false;
  let failure: string | undefined;
  let cause: unknown;
  let db: DatabaseSync | undefined;
  try {
    dropped = losesWalCommits(to);
    db = openCleoDbSnapshot(to, { readOnly: false, applyPragmas: false }).db;
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    db = undefined;
  } catch (err) {
    if (err instanceof CleoError && err.codeName === 'E_STORE_COPY_FAILED') throw err;
    failure = err instanceof Error ? err.message : String(err);
    cause = err;
    db?.close();
  }
  // A checkpoint can also stop short without an error.
  const pending = pendingSidecar(to);
  if (failure === undefined && pending === undefined) return dropped;
  // @sync-invariant none:local-only the kept commits did not reach the private copy; nothing is replaced
  throw restoreError(
    ExitCode.FILE_ERROR,
    'E_RESTORE_SNAPSHOT_INCOMPLETE',
    `the commits in ${commits.map((s) => keptSidecar(source, s)).join(', ')} could not be folded into a copy of ${source}: ${failure ?? `${basename(String(pending))} still has content`}`,
    `Nothing was replaced. Check the free disk space of ${dirname(to)} and run the restore again; if the kept store itself is damaged, choose another backup with \`cleo backup list\``,
    cause,
  );
}

/** The warning for a restore source whose WAL SQLite reads only in part. */
function droppedCommits(source: string): string {
  return `the WAL of ${source} is damaged: the commits that SQLite cannot read from it are not restored`;
}

/**
 * Verify a restore source without placing it. A kept store is verified on a
 * private copy: its WAL is folded in there, and SQLite leaves no file beside it.
 * `dropped`: see {@link stageSource}.
 */
async function verifySource(
  source: string,
  scope: 'project' | 'global',
): Promise<{ verification: StoreRestoreVerification; dropped: boolean }> {
  if (keptCommits(source).length === 0 && !basename(source).includes('.pre-restore-'))
    return { verification: verifySnapshot(source, scope), dropped: false };
  const { allocateScratch, releaseScratch } = await import('../paths.js');
  const scratch = copyingInto([source], () =>
    allocateScratch({ owner: 'store/restore-store', purpose: 'verify-copy' }),
  );
  try {
    const copy = join(scratch, 'cleo.db');
    const dropped = stageSource(source, copy);
    return { verification: verifySnapshot(copy, scope, source), dropped };
  } finally {
    releaseScratch(scratch);
  }
}

/** A project backup as a restore would take it, read from its metadata and names alone. */
export interface RestoreCandidate {
  readonly source: StoreRestoreSource;
  /** Where it falls short: its restore brings the store back and reports the rest as missing. */
  readonly warnings: readonly string[];
}

/**
 * Resolve a project backup as `cleo restore backup` would, opening no database
 * (T16812). Throws the refusal the restore would give for its name or metadata.
 *
 * @param projectRoot - The project.
 * @param ref - Its id from `cleo backup list`, or its file.
 * @returns The candidate, for {@link inspectRestoreCandidate}.
 */
export function readRestoreCandidate(
  projectRoot: string,
  ref: { readonly backupId: string } | { readonly snapshot: string },
): RestoreCandidate {
  const cleoDir = dirname(resolveDualScopeDbPath('project', projectRoot));
  const source = resolveSource({ projectRoot, cwd: projectRoot, ...ref }, cleoDir);
  const { warnings, storeless, undo } = readCapture(source, 'project');
  if (storeless || undo) {
    // @sync-invariant none:local-only a backup without a store; nothing is written
    throw restoreError(
      ExitCode.VALIDATION_ERROR,
      'E_RESTORE_SNAPSHOT_INCOMPLETE',
      warnings.join('; ') || 'it holds docs bytes only',
    );
  }
  assertSelfContained(source.path);
  return { source, warnings };
}

/**
 * Whether a candidate holds no task, asked cheaply: no integrity check, no copy,
 * and no file left beside it. `false` also when only the full inspection can tell.
 *
 * @param candidate - From {@link readRestoreCandidate}.
 * @returns `true` only for a store whose task table is empty.
 */
export function holdsNoTask({ source }: RestoreCandidate): boolean {
  if (keptCommits(source.path).length > 0 || !hasSqliteHeader(source.path)) return false;
  let snap: ReturnType<typeof openCleoDbImmutable> | undefined;
  try {
    snap = openCleoDbImmutable(source.path);
    return snap.db.prepare('SELECT 1 FROM tasks_tasks LIMIT 1').get() === undefined;
  } catch {
    return false;
  } finally {
    snap?.close();
  }
}

/**
 * Verify a candidate as the restore would, read-only, and count its tasks.
 * Throws the refusal the restore would give.
 *
 * @param candidate - From {@link readRestoreCandidate}.
 * @returns Its number of tasks, and every warning of a partial restore.
 */
export async function inspectRestoreCandidate({
  source,
  warnings,
}: RestoreCandidate): Promise<{ tasks: number; warnings: readonly string[] }> {
  const { verification, dropped } = await verifySource(source.path, 'project');
  return {
    tasks: verification.tasks,
    warnings: dropped ? [...warnings, droppedCommits(source.path)] : warnings,
  };
}

/** The live files as they were kept. */
interface KeptStore {
  readonly kept: StoreRestoreKept;
  /** Hashes of the live files at that moment. */
  readonly files: readonly StoreRepairFile[];
}

/**
 * Keep the live store before anything opens or replaces it: the store file and
 * its sidecars, byte for byte, checked and flushed, listed as a backup so
 * `--id` restores it. When a copy fails, the partial copies go and the live
 * files stay as they are.
 */
function keepLiveStore(target: string, sqliteDir: string, backupId: string, now: Date): KeptStore {
  const kept = join(sqliteDir, `cleo.db.${backupId}`);
  // Only files that were not there before this run are ever cleaned up.
  const own = [
    ...['', ...SIDECARS].flatMap((s) => [kept + s, keptSidecar(kept, s)]),
    join(sqliteDir, `${backupId}.meta.json`),
  ].filter((file) => !existsSync(file));
  let raw: ReturnType<typeof keepRaw>;
  try {
    mkdirSync(sqliteDir, { recursive: true });
    raw = keepRaw(target, kept);
    writePreRestoreMeta(
      sqliteDir,
      backupId,
      now,
      ['cleo.db'],
      'the live cleo.db replaced by a restore (T13240), with its sidecars, byte for byte',
    );
    if (process.platform !== 'win32') repairFsync(sqliteDir);
  } catch (err) {
    for (const file of own) rmSync(file, { force: true });
    if (err instanceof CleoError) throw err;
    // @sync-invariant none:local-only the safety copy of the local store failed; nothing is replaced
    throw restoreError(
      ExitCode.FILE_ERROR,
      'E_RESTORE_KEEP_FAILED',
      `${target} could not be kept before the restore, so nothing was replaced: ${err instanceof Error ? err.message : String(err)}`,
      `make room for a copy of the store in ${sqliteDir} and stop what may write to it, then run the restore again`,
    );
  }
  return {
    kept: {
      backupId,
      path: kept,
      checkpointed: keptCommits(kept).length === 0,
      sidecars: raw.sidecars,
    },
    files: raw.files,
  };
}

/**
 * The last check before the swap: nobody opened the store, no byte of it
 * changed since it was kept, and, when it can be probed, nobody holds one of
 * SQLite's locks, which are seen across users. A refusal names the kept files.
 */
async function assertUnchangedSinceKept(
  target: string,
  { kept, files }: KeptStore,
  assumeStoppedIfUnverifiable: boolean,
  scope: 'project' | 'global',
): Promise<void> {
  const probeable = await lockProbeWorks((s) => (s === '' ? kept.path : keptSidecar(kept.path, s)));
  const where = `; nothing was replaced, and the store as it was is kept as backup ${kept.backupId} (${[kept.path, ...kept.sidecars].join(', ')})`;
  try {
    await assertQuiescent(target, assumeStoppedIfUnverifiable || probeable, scope);
  } catch (err) {
    if (!(err instanceof CleoError)) throw err;
    // @sync-invariant none:local-only a holder appeared after the keep; nothing is replaced
    throw new CleoError(err.code, `${err.message}${where}`, {
      ...(err.fix ? { fix: err.fix } : {}),
      ...(err.codeName ? { codeName: err.codeName } : {}),
    });
  }
  const { assertRepairOriginals } = await import('./repair-store-files.js');
  try {
    assertRepairOriginals(target, files);
  } catch {
    // @sync-invariant none:local-only the live store changed after the keep; nothing is replaced
    throw restoreError(
      ExitCode.CONCURRENT_MODIFICATION,
      'E_RESTORE_RACED',
      `another process changed ${target} while it was being restored${where}`,
      'stop every process that writes to this store, then run the restore again',
    );
  }
  if (probeable && storeOpenElsewhere(target)) {
    // @sync-invariant none:local-only another connection holds the store open; nothing is replaced
    throw restoreError(
      ExitCode.LOCK_TIMEOUT,
      'E_RESTORE_STORE_BUSY',
      `another process that is not visible to this user holds a lock on ${target}${where}`,
      `stop the program of the other user or container that has this store open, then run it again.${globalHintOf(scope)}`,
    );
  }
}

/**
 * A `pre-restore-<timestamp>-<random>` backup id. The docs bytes are kept under
 * it before the first-open lock is taken, so it must be unique without that
 * lock: two restores in the same second never share one (T16479).
 */
function preRestoreId(now: Date): string {
  return `pre-restore-${formatBackupTimestamp(now)}-${randomUUID().slice(0, 13)}`;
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

/** One live docs database as it was kept. */
interface KeptDocsDb {
  readonly file: string;
  /** Hashes of the live files at that moment. */
  readonly files: readonly StoreRepairFile[];
  /**
   * Its hash once SQLite closed it and folded the WAL in, which the lock probe of
   * the live file does; `null` when SQLite cannot take its locks on these bytes.
   */
  readonly folded: string | null;
}

/** The live docs bytes as they were kept. */
interface KeptDocs {
  /** Whether `--id` of the kept backup brings anything back. */
  readonly undoable: boolean;
  /** The live databases as they were kept: nothing else may be replaced. */
  readonly dbs: readonly KeptDocsDb[];
  /** Raw files of all docs databases, as they were before SQLite opened them. */
  readonly raw: readonly string[];
  /** Those of the damaged databases: they stay, and no `--id` places them. */
  readonly damaged: readonly string[];
}

/**
 * Keep the live docs bytes and databases under the undo backup `keepId`
 * before a restore replaces them. The databases are copied raw, and SQLite opens
 * only private copies of these, so the live files stay as they are, and
 * {@link assertDocsDbAsKept} can tell a later write. {@link dropSoundRaw} removes
 * the raw copies of sound databases at the end. A damaged one may have no verified
 * capture (T16488). When a sound one has none, or a copy fails, the restore
 * aborts, as after a failed store keep.
 *
 * @returns What was kept, or `null` when there is nothing.
 */
async function keepLiveDocs(
  cleoDir: string,
  sqliteDir: string,
  keepId: string,
  vouched: boolean,
): Promise<KeptDocs | null> {
  const live = liveDocsDbs(cleoDir).map((db) => ({
    ...db,
    kept: join(sqliteDir, `${db.label.replace(/\.db$/, '.raw.db')}.${keepId}`),
  }));
  for (const { file } of live) await assertQuiescent(file, vouched, 'project');
  try {
    mkdirSync(sqliteDir, { recursive: true });
    const raw = live.map(({ file, kept }) => keepRaw(file, kept));
    const copies = live.map(({ kept }, i) => [kept, ...(raw[i]?.sidecars ?? [])]);
    if (process.platform !== 'win32') repairFsync(sqliteDir);
    const { captured, states } = await onPrivateCopies(
      live.map(
        ({ kept }) =>
          (s) =>
            keptSidecar(kept, s),
      ),
      (scratch) => {
        const states = scratch.map((copy, i) =>
          inspectDocsCopy(copy, canWrite(live[i]?.file ?? '')),
        );
        const captured = backupDocsBytes(
          cleoDir,
          sqliteDir,
          keepId,
          (file) => scratch[live.findIndex((db) => db.file === file)] ?? file,
        );
        return { captured, states };
      },
    );
    // @sync-invariant none:local-only a live docs file was not kept; nothing is replaced
    if (captured?.unpooled) throw docsFileNotKept(captured.unpooled, docsBytePoolDir(sqliteDir));
    for (const [i, { label }] of live.entries()) {
      // SQLite can still copy some damaged databases, so a capture does not prove a sound one.
      if (states[i]?.damaged || captured?.dbs.includes(label)) continue;
      // @sync-invariant none:local-only caught below; nothing is replaced
      throw new Error(`${label}: ${(captured?.skipped ?? []).join('; ') || 'not captured'}`);
    }
    if (process.platform !== 'win32') repairFsync(sqliteDir);
    if (captured === null) return null;
    return {
      undoable: captured.dbs.length > 0 || captured.files > 0,
      dbs: live.map(({ file }, i) => ({
        file,
        files: raw[i]?.files ?? [],
        folded: states[i]?.folded ?? null,
      })),
      raw: copies.flat(),
      damaged: copies.filter((_, i) => states[i]?.damaged).flat(),
    };
  } catch (err) {
    for (const { label, kept } of live)
      for (const file of [
        join(sqliteDir, `${label}.${keepId}`),
        ...['', ...SIDECARS].flatMap((s) => [kept + s, keptSidecar(kept, s)]),
      ])
        rmSync(file, { force: true });
    rmSync(join(sqliteDir, `${DOCS_BYTES_SIDECAR_LABEL}.${keepId}`), { force: true });
    if (err instanceof CleoError) throw err;
    if (err instanceof Error && 'syscall' in err && err.syscall === 'scandir' && 'path' in err)
      // @sync-invariant none:local-only a live docs folder was not kept; nothing is replaced
      throw docsFileUnreadable(String(err.path), err);
    // @sync-invariant none:local-only the safety copy of a local docs database failed; nothing is replaced
    throw restoreError(
      ExitCode.FILE_ERROR,
      'E_RESTORE_KEEP_FAILED',
      `the live docs could not be kept before the restore, so nothing was replaced: ${err instanceof Error ? err.message : String(err)}`,
      `make sure that they can be read and that ${sqliteDir} has room for a copy, stop what may write to them, then run the restore again`,
      err,
    );
  }
}

/** The refusal for a live docs file that was not kept: the disk took no copy, or it cannot be read. */
function docsFileNotKept(
  { file, error }: { readonly file: string; readonly error: unknown },
  pool: string,
): CleoError {
  let refusal = error;
  try {
    copyingInto(
      [file],
      () => {
        // @sync-invariant none:local-only a live docs file was not kept; nothing is replaced
        throw error;
      },
      pool,
    );
  } catch (err) {
    refusal = err;
  }
  return refusal instanceof CleoError ? refusal : docsFileUnreadable(file, refusal);
}

/** The refusal for a live docs file or folder that cannot be read, with a way that works. */
function docsFileUnreadable(file: string, error: unknown): CleoError {
  return restoreError(
    ExitCode.FILE_ERROR,
    // @sync-invariant none:local-only an unreadable local docs file; nothing is replaced
    'E_RESTORE_KEEP_FAILED',
    `the live docs file ${file} cannot be read, so it cannot be kept and nothing was replaced: ${error instanceof Error ? error.message : String(error)}`,
    `give this user the right to read it, or move it away: \`mv '${file}' <a folder outside .cleo>\`, then run the restore again. The restore puts back what the backup holds of it; any other document text in it is lost to the project until the file is readable and back in its place.`,
    error,
  );
}

/** The same error, saying where the raw copies of the live docs databases stay. */
function namingRaw(err: unknown, raw: readonly string[]): unknown {
  if (err instanceof Error && raw.length > 0)
    err.message += `; the docs databases as they were are kept in ${raw.join(', ')}`;
  return err;
}

/** How far a restore came, for the error when it fails. */
interface RestoreProgress {
  kept: StoreRestoreKept | null;
  /** The live store file is the restored one. */
  replaced: boolean;
  /** It is, and the docs bytes of the backup are not placed yet. */
  docsMissing: boolean;
}

/** The same error, saying what was replaced and where the store as it was is kept. */
function namingReplaced(
  err: unknown,
  target: string,
  source: string,
  { kept, replaced, docsMissing }: RestoreProgress,
): unknown {
  if (!(err instanceof Error)) return err;
  const where =
    kept === null || err.message.includes(`is kept as backup ${kept.backupId}`)
      ? ''
      : `, and the store as it was is kept as backup ${kept.backupId} (${[kept.path, ...kept.sidecars].join(', ')})`;
  if (replaced)
    err.message += `; ${target} was already replaced from ${source}${docsMissing ? ', the docs bytes of the backup were not placed' : ''}${where}`;
  else if (where !== '' || !(err instanceof CleoError))
    err.message += `; nothing was replaced${where}`;
  return err;
}

/**
 * After the docs were placed: remove the raw copies of sound databases, which
 * have a verified capture. When something was not placed, they stay.
 *
 * @returns A warning that names the copies that stay.
 */
function dropSoundRaw(docs: KeptDocs | null, placed: StoreRestoreDocsBytes | null): string[] {
  const sound = docs?.raw.filter((file) => !docs.damaged.includes(file)) ?? [];
  if (sound.length === 0) return [];
  if (placed?.complete !== true)
    return [`the docs databases as they were are kept in ${sound.join(', ')}`];
  for (const file of sound) rmSync(file, { force: true });
  return [];
}

/**
 * Whether SQLite reads less from a private copy than its WAL holds. It skips a WAL
 * whose header or checksums are broken, and deletes one beside an emptied file, all
 * without an error: only the raw copy then still has those commits.
 */
function losesWalCommits(copy: string): boolean {
  const walBytes = statSync(`${copy}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  // A header alone holds nothing.
  if (walBytes <= 32) return false;
  const view = `${copy}.wal-view`;
  try {
    const commits = copyingInto([copy, `${copy}-wal`], () => copyRepairWalView(copy, view));
    // Without a commit there is nothing to lose, unless the header itself is damaged.
    if (commits === 0) return !walHeaderSound(`${copy}-wal`);
    const { db, close } = openCleoDbSnapshot(view, { readOnly: false, applyPragmas: false });
    try {
      return Number(db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()?.['log']) < commits;
    } finally {
      close();
    }
  } finally {
    for (const s of ['', ...SIDECARS]) rmSync(view + s, { force: true });
  }
}

/** Whether a WAL starts with a header whose checksum is right (https://sqlite.org/walformat.html). */
function walHeaderSound(wal: string): boolean {
  const header = Buffer.alloc(32);
  const fd = openSync(wal, 'r');
  try {
    readSync(fd, header, 0, 32, 0);
  } finally {
    closeSync(fd);
  }
  const magic = header.readUInt32BE(0);
  if ((magic & 0xfffffffe) !== 0x377f0682) return false;
  const word = (at: number): number =>
    magic & 1 ? header.readUInt32BE(at) : header.readUInt32LE(at);
  let [a, b] = [0, 0];
  for (let at = 0; at < 24; at += 8) {
    a = (a + word(at) + b) >>> 0;
    b = (b + word(at + 4) + a) >>> 0;
  }
  return a === header.readUInt32BE(24) && b === header.readUInt32BE(28);
}

/**
 * What a private copy of a kept docs database tells: whether it is damaged, and
 * {@link KeptDocsDb.folded} (`writable`: the live file). It is folded afterwards.
 */
function inspectDocsCopy(
  copy: string,
  writable: boolean,
): { damaged: boolean; folded: string | null } {
  const isDamaged = (ask: () => boolean): boolean => {
    try {
      return ask();
    } catch (err) {
      if (!foundDamage(err)) throw err;
      return true;
    }
  };
  // The WAL is asked before the probe folds it in or drops it.
  const loses = isDamaged(() => losesWalCommits(copy));
  const folded = writable && takesLocks(copy) ? repairFileHash(copy) : null;
  return { damaged: loses || isDamaged(() => integrityCheck(copy) !== 'ok'), folded };
}

/** What the answer says about replaced files that no `--id` brings back. */
function damagedNote(
  files: readonly string[],
  why = 'These files were damaged before the restore: a backup id brings back at most what SQLite could still copy.',
  then = '',
): Pick<StoreRestoreResult, 'damaged'> {
  if (files.length === 0) return {};
  const mains = files.filter((file) => !/\.db-(?:wal|shm|journal)\./.test(basename(file)));
  const readable = mains.filter(hasSqliteHeader);
  const lost = mains.filter((file) => !readable.includes(file));
  const steps = [
    `${why} The files are kept byte for byte; work on copies of them in another folder.`,
    ...(readable.length > 0
      ? [
          `To save what is left in ${readable.join(', ')}: copy it as <copy>, and its -wal, if it has one, as <copy>-wal, and run \`sqlite3 <copy> .recover | sqlite3 <new file>\`. That also ends without an error when it saves nothing, and it leaves out what a damaged -wal holds. So count the rows: \`sqlite3 <new file> .tables\`, then \`sqlite3 <new file> "SELECT count(*) FROM <table>"\`.${then}`,
        ]
      : []),
    ...(lost.length > 0
      ? [
          `\`sqlite3 .recover\` does not help for ${lost.join(', ')}: the file is empty or its header is destroyed. It saves nothing and can delete the -wal beside the copy; take another backup.`,
        ]
      : []),
  ];
  return { damaged: { files, next: steps.join(' ') } };
}

/**
 * How the restore can be undone. The kept store is the replaced one, so when
 * that was damaged, `--id` would refuse it: then the answer says where the files
 * are and what can be done with them (T16489). When it could not be verified for
 * another reason, that reason is told, not damage. A store whose WAL SQLite reads
 * only in part comes back without the rest: undo is offered, and that is said.
 */
async function undoOf(
  kept: StoreRestoreKept | null,
  docs: KeptDocs | null,
  keepId: string,
  scope: 'project' | 'global',
): Promise<Pick<StoreRestoreResult, 'undo' | 'undoNote' | 'damaged'>> {
  const scoped = `cleo restore backup${scope === 'global' ? ' --scope global' : ''}`;
  const damagedDocs = docs?.damaged ?? [];
  if (kept !== null) {
    try {
      const { dropped } = await verifySource(kept.path, scope);
      if (dropped)
        return {
          undo: `${scoped} --id ${keepId}`,
          ...damagedNote(
            [kept.path, ...kept.sidecars, ...damagedDocs],
            'The WAL of the replaced store is damaged: the undo brings the store back without the commits that SQLite cannot read from it.',
          ),
        };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const command = `${scoped} --id ${kept.backupId}`;
      if (!foundDamage(err))
        return {
          undo: null,
          undoNote: `The replaced store is kept in ${[kept.path, ...kept.sidecars].join(', ')}, but could not be verified: ${reason}. Once that is solved, \`${command} --dry-run\` verifies it, and the same command without --dry-run undoes the restore.`,
          ...damagedNote(damagedDocs),
        };
      return {
        undo: null,
        ...damagedNote(
          [kept.path, ...kept.sidecars, ...damagedDocs],
          `The replaced store is damaged, so \`${command}\` would refuse it: ${reason}.`,
          ` A store saved like this is placed with \`${scoped} --snapshot <new file> --allow-external\`.`,
        ),
      };
    }
  }
  const undoable = kept !== null || docs?.undoable === true;
  return { undo: undoable ? `${scoped} --id ${keepId}` : null, ...damagedNote(damagedDocs) };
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
async function restoreDocsOnly(
  opts: StoreRestoreOptions,
  source: StoreRestoreSource,
  target: string,
  backupId: string,
  captureWarnings: string[],
): Promise<StoreRestoreResult> {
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
  const vouched = opts.assumeStoppedIfUnverifiable === true;
  const keepId = preRestoreId(now);
  const docsKept = await keepLiveDocs(cleoDir, sqliteDir, keepId, vouched);
  try {
    if (docsKept) {
      writePreRestoreMeta(
        sqliteDir,
        keepId,
        now,
        [],
        'the live docs bytes replaced by a restore (T13708)',
      );
    }
    // All first: a change of the second one leaves the first one alone too.
    for (const file of docsDbPaths(cleoDir)) await assertDocsDbAsKept(file, docsKept, vouched);
    const docsBytes = await restoreDocsBytes(cleoDir, sqliteDir, backupId, (file) =>
      assertDocsDbAsKept(file, docsKept, vouched),
    );
    const warnings = [
      ...captureWarnings,
      ...(docsBytes?.failed.map((f) => `docs bytes not restored: ${f}`) ?? []),
      ...dropSoundRaw(docsKept, docsBytes),
    ];
    return {
      ...base,
      dryRun: false,
      restored:
        docsBytes !== null && (docsBytes.dbsRestored.length > 0 || docsBytes.filesRestored > 0),
      ...(await undoOf(null, docsKept, keepId, 'project')),
      ...(docsBytes !== null ? { docsBytes } : {}),
      ...(warnings.length > 0 ? { partial: true, warnings } : {}),
    };
  } catch (err) {
    // @sync-invariant none:local-only the same error, naming the raw docs copies
    throw namingRaw(err, docsKept?.raw ?? []);
  }
}

/**
 * Refuse to replace the live docs database `file` when it is not as it was kept, or
 * another connection holds it: a later write is in no kept file, and that connection
 * would keep writing to the old one. The same questions as for the store
 * ({@link assertUnchangedSinceKept}): the operating system, the bytes, then SQLite's
 * locks when a copy could take them, so damage is not read as use.
 */
async function assertDocsDbAsKept(
  file: string,
  docs: KeptDocs | null,
  vouched: boolean,
): Promise<void> {
  const db = docs?.dbs.find((kept) => kept.file === file);
  if (db === undefined && !existsSync(file)) return;
  await assertQuiescent(file, vouched || typeof db?.folded === 'string', 'project');
  // A read-only open or a lock probe leaves a -shm and an empty -wal: they hold no row.
  const now = (s: string): string | undefined =>
    (statSync(file + s, { throwIfNoEntry: false })?.size ?? 0) > 0
      ? repairFileHash(file + s)
      : undefined;
  const then = (s: string): string | undefined =>
    db?.files.find((part) => part.name === basename(file + s) && part.bytes > 0)?.sha256;
  const [main, wal, journal] = [now(''), now('-wal'), now('-journal')];
  const asKept = main === then('') && wal === then('-wal') && journal === then('-journal');
  // Closing the database folds its WAL in, as the lock probe of an earlier call does.
  const folded = main !== undefined && main === db?.folded && !wal && !journal;
  if (db === undefined || !(asKept || folded)) {
    // @sync-invariant none:local-only a docs database changed after the keep; it is not replaced
    throw restoreError(
      ExitCode.CONCURRENT_MODIFICATION,
      'E_RESTORE_RACED',
      `another process wrote to ${file} after it was kept, so it was not replaced`,
      'stop every process that writes to this project, then run the restore again',
    );
  }
  if (typeof db?.folded !== 'string' || !storeOpenElsewhere(file)) return;
  // @sync-invariant none:local-only another connection holds a docs database open; it is not replaced
  throw restoreError(
    ExitCode.LOCK_TIMEOUT,
    'E_RESTORE_STORE_BUSY',
    `another process that is not visible to this user holds a lock on ${file}`,
    'stop the program of the other user or container that has it open, then run it again.',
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
  const { warnings: captureWarnings, storeless, undo } = readCapture(source, scope);
  if (source.backupId !== null) {
    const id = source.backupId;
    if (storeless) {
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
      const result = await restoreDocsOnly(opts, source, target, id, captureWarnings);
      return opts.dryRun === true
        ? { ...result, ...(await dryRunRefusal(opts, scope, null, cleoDir)) }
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
    const { verification, dropped } = await verifySource(source.path, scope);
    if (dropped) captureWarnings.push(droppedCommits(source.path));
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
      ...(await dryRunRefusal(opts, scope, target, docs ? cleoDir : null)),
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
  const staged = `${target}.restore-${process.pid}-${randomUUID()}`;
  const vouched = opts.assumeStoppedIfUnverifiable === true;
  let docsKept: KeptDocs | null = null;
  const done: RestoreProgress = { kept: null, replaced: false, docsMissing: false };
  try {
    if (stageSource(source.path, staged)) captureWarnings.push(droppedCommits(source.path));
    const verification = verifySnapshot(staged, scope);
    await closeOwnHandles();
    await assertQuiescent(target, vouched, scope);
    const now = opts.now ?? new Date();
    const sqliteDir = join(cleoDir, 'backups', 'sqlite');
    const keepId = preRestoreId(now);
    // Before the swap: when this cannot be written, nothing was replaced yet.
    forgetReleasedContent(sqliteDir);
    // T13708: a backup id restores the docs byte surfaces with the store.
    // Busy docs databases refuse before anything changes, and the live bytes
    // and databases are kept under the undo backup first (outside the
    // first-open lock: a full pass over the byte trees blocks for seconds).
    const docsFrom =
      scope === 'project' && source.backupId !== null && hasDocsBytes(sqliteDir, source.backupId)
        ? source.backupId
        : null;
    if (docsFrom !== null) docsKept = await keepLiveDocs(cleoDir, sqliteDir, keepId, vouched);
    const { FIRST_OPEN_LOCK_SUFFIX } = await import('./sqlite.js');
    const placed = await withLock(
      `${target}${FIRST_OPEN_LOCK_SUFFIX}`,
      async (): Promise<{ kept: StoreRestoreKept | null; removed: string[] }> => {
        // T13258: from here until the swap is done, every store open (they
        // never take this lock) waits on, then refuses, this marker.
        const release = writeRestoreMarker(target, 'restore');
        try {
          const keep = existsSync(target) ? keepLiveStore(target, sqliteDir, keepId, now) : null;
          const kept = keep?.kept ?? null;
          done.kept = kept;
          if (kept === null && docsKept) {
            writePreRestoreMeta(
              sqliteDir,
              keepId,
              now,
              [],
              'the live docs bytes replaced by a restore (T13708)',
            );
          }
          const intent = {
            ...captureStoreRestoreIntent(target, source.path, now.toISOString()),
            tasks: verification.tasks,
          };
          const intentMarker = prepareStoreRestoreIntent(target, intent, repairFileHash(staged));
          if (docsFrom !== null)
            for (const file of docsDbPaths(cleoDir))
              await assertDocsDbAsKept(file, docsKept, vouched);
          if (keep) await assertUnchangedSinceKept(target, keep, vouched, scope);
          const aside: string[] = [];
          try {
            for (const s of SIDECARS) {
              if (!existsSync(target + s)) continue;
              renameSync(target + s, `${staged}.live${s}`);
              aside.push(s);
            }
            opts.beforeSwap?.();
            renameSync(staged, target);
          } catch (err) {
            // Its WAL may hold commits the live file lacks.
            for (const s of aside) renameSync(`${staged}.live${s}`, target + s);
            throw err;
          }
          done.replaced = true;
          done.docsMissing = docsFrom !== null;
          for (const s of aside) rmSync(`${staged}.live${s}`, { force: true });
          writeStoreRestoreIntentMarker({ ...intentMarker, state: 'committed' });
          assertNoStraySidecars(target, kept);
          return { kept, removed: aside.map((s) => target + s) };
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
    const docsBytes =
      docsFrom !== null
        ? await restoreDocsBytes(cleoDir, sqliteDir, docsFrom, (file) =>
            assertDocsDbAsKept(file, docsKept, vouched),
          )
        : null;
    done.docsMissing = false;
    const warnings = [
      ...captureWarnings,
      ...(docsBytes?.failed.map((f) => `docs bytes not restored: ${f}`) ?? []),
      ...dropSoundRaw(docsKept, docsBytes),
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
      ...(await undoOf(placed.kept, docsKept, keepId, scope)),
      ...(docsBytes !== null ? { docsBytes } : {}),
      ...(warnings.length > 0 ? { partial: true, warnings } : {}),
    };
  } catch (err) {
    // @sync-invariant none:local-only the same error, naming what was replaced and kept
    throw namingRaw(namingReplaced(err, target, source.path, done), docsKept?.raw ?? []);
  } finally {
    // Verifying a WAL-mode copy can leave its own sidecars beside it.
    for (const p of [staged, ...SIDECARS.map((x) => staged + x)]) rmSync(p, { force: true });
  }
}

/**
 * After the swap, still under the marker: a `-wal`/`-shm`/`-journal` beside
 * the restored file was created by something that opened the OLD file inside
 * the window (the restore moved every sidecar aside before the rename). Its pages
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
