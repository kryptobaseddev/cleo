/**
 * Full-store snapshots taken before an in-place repair or migration of a
 * `cleo.db`, the project's or the global one.
 *
 * The repairs that run while a domain binds (the T12346 legacy-lineage
 * rebuild, the T12535 twin collapses) are synchronous and run before any
 * caller sees the handle, so they cannot use the async, debounced snapshot
 * gate (`snapshot-gate.ts`): a `routine` request inside the debounce window
 * would be skipped, and a skipped snapshot is exactly the case a repair must
 * never proceed under. They take one unconditional `VACUUM INTO` instead,
 * the same primitive the gate's snapshots use.
 *
 * {@link writeMigrationSnapshot} additionally registers the snapshot as a
 * `migration` system backup (`.cleo/backups/sqlite/cleo.db.<backupId>` plus a
 * `<backupId>.meta.json` sidecar), so `cleo backup list` shows it and the
 * per-type rotation applies, and checks the free space BEFORE writing: the
 * snapshot costs the whole store.
 *
 * @module
 * @task T12346
 * @task T12535
 * @task T14268
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statfsSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { MigrationMeta } from 'drizzle-orm/migrator';
import { getLogger } from '../logger.js';
import {
  applyBackupByteCap,
  formatBackupTimestamp,
  readBackupContent,
  readBackupSidecar,
  removeDeadTempSnapshots,
  rotateBackupDir,
  writeBackupSidecar,
} from './backup-sidecar.js';
import {
  MIGRATIONS_TABLE,
  MigrationSnapshotRequiredError,
  pendingHasDataDml,
} from './migration-runner.js';
import { COLD_OPEN_TTL_MS, extendColdOpenClaim } from './writer-lease.js';
import { WRITER_LEASES_TABLE, WRITER_QUEUE_TABLE } from './writer-lease-schema.js';

/**
 * Write a `VACUUM INTO` snapshot of the whole database next to it, under
 * `<dir of dbPath>/backups/cleo-pre-<label>-<timestamp>.db`.
 *
 * Throws when the snapshot cannot be written, so the caller never repairs
 * without it. Must run outside a transaction (`VACUUM INTO` requires it).
 *
 * @param nativeDb - Connection on the database to snapshot.
 * @param dbPath - Path of that database file (locates the backup directory).
 * @param label - Short kebab-case tag naming the repair.
 * @returns The snapshot's absolute path.
 * @task T12346
 */
export function writePreRepairSnapshot(
  nativeDb: DatabaseSync,
  dbPath: string,
  label: string,
): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(dirname(dbPath), 'backups');
  mkdirSync(backupDir, { recursive: true });
  const snapshotPath = join(backupDir, `cleo-pre-${label}-${stamp}.db`);
  nativeDb.exec(`VACUUM INTO '${snapshotPath.replace(/'/g, "''")}'`);
  return snapshotPath;
}

/** Headroom kept free beyond the snapshot itself (SQLite temp files, WAL growth). */
const SNAPSHOT_HEADROOM_BYTES = 64 * 1024 * 1024;

/** Slowest copy still waited for, in bytes per ms (10 MB/s); a busy laptop did 60 MB/s. */
const COPY_BYTES_PER_MS = 10_000;

/** Stores from this size on take seconds to copy, so the copy is announced. */
const ANNOUNCE_COPY_BYTES = 100_000_000;

/**
 * What a command says before it copies a store for an update (T16672).
 *
 * @param bytes - Size of the copy.
 * @param scope - Which store is copied.
 * @returns The line for stderr, or `null` for a copy that takes a moment.
 */
export function storeCopyNotice(
  bytes: number,
  scope: 'project' | 'global' = 'project',
): string | null {
  if (bytes < ANNOUNCE_COPY_BYTES) return null;
  return (
    `[cleo] First run after an update: copying the ${scope} store (${(bytes / 1e9).toFixed(1)} GB) before its schema changes. ` +
    'This happens once per update and can take a minute or more; other cleo commands wait for it.\n'
  );
}

/** Where a migration snapshot goes and what it costs. */
export interface MigrationSnapshotPlan {
  /** `.cleo/backups/sqlite/` of the store. */
  readonly backupDir: string;
  /** System-backup id (`migration-YYYYMMDD-HHmmss[-n]`). */
  readonly backupId: string;
  /** Absolute path the snapshot file will have. */
  readonly snapshotPath: string;
  /** Bytes the snapshot needs, plus headroom. */
  readonly requiredBytes: number;
  /** Bytes free on the backup filesystem, or `null` when it cannot be measured. */
  readonly availableBytes: number | null;
}

/** Nearest existing ancestor of a path (`statfs` needs an existing path). */
function existingAncestor(path: string): string {
  let p = path;
  while (!existsSync(p) && dirname(p) !== p) p = dirname(p);
  return p;
}

/**
 * Plan a migration snapshot without writing anything: its path and id, the
 * space it needs (live pages × page size, plus headroom) and the space free.
 *
 * @param nativeDb - Connection on the store.
 * @param dbPath - Path of the store file.
 * @returns The plan.
 * @task T12535
 */
export function planMigrationSnapshot(
  nativeDb: DatabaseSync,
  dbPath: string,
): MigrationSnapshotPlan {
  const backupDir = join(dirname(dbPath), 'backups', 'sqlite');
  const pragma = (name: string): number =>
    Number((nativeDb.prepare(`PRAGMA main.${name}`).get() as Record<string, number>)[name] ?? 0);
  const liveBytes = (pragma('page_count') - pragma('freelist_count')) * pragma('page_size');
  let availableBytes: number | null = null;
  try {
    const fs = statfsSync(existingAncestor(backupDir));
    availableBytes = Number(fs.bavail) * Number(fs.bsize);
  } catch {
    availableBytes = null;
  }
  const base = `migration-${formatBackupTimestamp(new Date())}`;
  let backupId = base;
  const taken = (name: string): boolean => existsSync(join(backupDir, name));
  for (let n = 2; taken(`${backupId}.meta.json`) || taken(`cleo.db.${backupId}`); n++) {
    backupId = `${base}-${n}`;
  }
  return {
    backupDir,
    backupId,
    snapshotPath: join(backupDir, `cleo.db.${backupId}`),
    requiredBytes: liveBytes + SNAPSHOT_HEADROOM_BYTES,
    availableBytes,
  };
}

/** Say so when the backup folder, or the one above it, is a link whose target is gone. */
function assertNoDeadLink(backupDir: string): void {
  for (const dir of [dirname(backupDir), backupDir]) {
    if (existsSync(dir) || lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() !== true)
      continue;
    // @sync-invariant none:local-only the local backup folder is unusable; refused before any copy
    throw new Error(
      `the backup folder ${dir} is a link to ${readlinkSync(dir)}, which does not exist; ` +
        'bring that folder back, or remove the link',
    );
  }
}

/** What a folder on a network or FUSE file system answers when it cannot sync a file. */
const NO_SYNC = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL']);

const errorCode = (err: unknown): string =>
  err instanceof Error && 'code' in err ? String(err.code) : '';

/**
 * Write a finished copy through to the disk. A folder that cannot do that is accepted; any other
 * error means the copy may not be there after a crash.
 *
 * @param path - The copy.
 * @param sync - Replaced in tests.
 */
export function syncCopy(path: string, sync: (fd: number) => void = fsyncSync): void {
  const fd = openSync(path, 'r+');
  try {
    sync(fd);
  } catch (err) {
    if (!NO_SYNC.has(errorCode(err))) throw err;
  } finally {
    closeSync(fd);
  }
}

/**
 * Give a finished copy its name. On Windows a scanner can hold a new file for a moment, so one
 * refusal there is tried once more.
 *
 * @param from - The temp file.
 * @param to - The final name.
 * @param rename - Replaced in tests.
 * @param platform - Replaced in tests.
 */
export function nameCopy(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
  platform: NodeJS.Platform = process.platform,
): void {
  try {
    rename(from, to);
  } catch (err) {
    if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(err))) throw err;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    rename(from, to);
  }
}

/**
 * Apply the rotation of the `migration` type and the byte cap (T14278). The newest copy stays.
 *
 * @param backupDir - The backup folder.
 */
export function rotateMigrationSnapshots(backupDir: string): void {
  rotateBackupDir(backupDir, 10, 'migration');
  applyBackupByteCap(backupDir);
}

/**
 * Tables every open writes, so they say nothing about a change of the store. A migration copy has
 * no rows in them ({@link dropOpenRecords}).
 */
export const OPEN_TABLES: ReadonlySet<string> = new Set([WRITER_LEASES_TABLE, WRITER_QUEUE_TABLE]);

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/**
 * Take the lock entry of this process out of a copy. It was current when the copy was made, so the
 * first command after a restore would wait for it.
 */
function dropOpenRecords(nativeDb: DatabaseSync, copy: string): void {
  nativeDb.exec(`ATTACH DATABASE '${copy.replaceAll("'", "''")}' AS cleo_copy`);
  try {
    const tables = nativeDb
      .prepare("SELECT name FROM cleo_copy.sqlite_schema WHERE type = 'table'")
      .all()
      .map((table) => String(table['name']));
    for (const table of tables)
      if (OPEN_TABLES.has(table)) nativeDb.exec(`DELETE FROM cleo_copy.${quoted(table)}`);
  } finally {
    nativeDb.exec('DETACH DATABASE cleo_copy');
  }
}

/**
 * Take a planned migration snapshot: check the space, create the backup
 * directory, `VACUUM INTO` the snapshot, write its sidecar, rotate the
 * `migration` type.
 *
 * Throws, before writing anything, when the free space is below
 * {@link MigrationSnapshotPlan.requiredBytes} or the backup directory cannot
 * be created. Must run outside a transaction.
 *
 * @param nativeDb - Connection on the store.
 * @param plan - From {@link planMigrationSnapshot}.
 * @param note - Shown by `cleo backup list`.
 * @param options - `pinnedReason`: pin the snapshot (never rotated) and say why. `rotate: false`:
 *   the caller calls {@link rotateMigrationSnapshots} once its work has succeeded.
 * @returns The snapshot's absolute path.
 * @task T12535
 */
export function writeMigrationSnapshot(
  nativeDb: DatabaseSync,
  plan: MigrationSnapshotPlan,
  note: string,
  options: { readonly pinnedReason?: string; readonly rotate?: boolean } = {},
): string {
  assertNoDeadLink(plan.backupDir);
  if (plan.availableBytes !== null && plan.availableBytes < plan.requiredBytes) {
    throw new Error(
      `not enough free space for the snapshot: ${plan.requiredBytes} bytes needed, ` +
        `${plan.availableBytes} free under ${plan.backupDir}`,
    );
  }
  mkdirSync(plan.backupDir, { recursive: true });
  // Under a temp name first: a full disk or a kill must not leave half a copy that counts as a
  // backup. `removeDeadTempSnapshots` sweeps this name after a kill.
  const temp = join(plan.backupDir, `cleo.db.tmp-${process.pid}`);
  try {
    rmSync(temp, { force: true });
    nativeDb.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
    dropOpenRecords(nativeDb, temp);
    syncCopy(temp);
    // The sidecar first: a restore finds a copy by its sidecar, so one without it would be lost.
    writeBackupSidecar(plan.backupDir, {
      backupId: plan.backupId,
      type: 'migration',
      timestamp: new Date().toISOString(),
      note,
      files: ['cleo.db'],
      holds: readBackupContent(temp),
      ...(options.pinnedReason !== undefined
        ? { pinned: true, pinnedReason: options.pinnedReason }
        : {}),
    });
    nameCopy(temp, plan.snapshotPath);
  } catch (err) {
    rmSync(temp, { force: true });
    rmSync(join(plan.backupDir, `${plan.backupId}.meta.json`), { force: true });
    throw err;
  }
  if (options.rotate !== false) rotateMigrationSnapshots(plan.backupDir);
  return plan.snapshotPath;
}

/**
 * Whether a store still has the schema and every row of a copy of it. Each row is looked up in the
 * copy by its key, so nothing is written and no space is needed.
 */
function sameContent(nativeDb: DatabaseSync, copy: string): boolean {
  nativeDb.exec(`ATTACH DATABASE '${copy.replaceAll("'", "''")}' AS cleo_copy`);
  try {
    const schema = (of: string) =>
      nativeDb
        .prepare(`SELECT type, name, tbl_name, sql FROM ${of}.sqlite_schema ORDER BY type, name`)
        .all()
        .filter((o) => !OPEN_TABLES.has(String(o['tbl_name'])) && o['sql'] !== null);
    const objects = schema('main');
    if (JSON.stringify(objects) !== JSON.stringify(schema('cleo_copy'))) return false;
    for (const { type, name, sql } of objects) {
      // The rows of a virtual table are in its own ordinary tables.
      if (type !== 'table' || /^CREATE VIRTUAL/i.test(String(sql))) continue;
      const table = quoted(String(name));
      const columns = nativeDb
        .prepare(`PRAGMA main.table_xinfo(${table})`)
        .all()
        .filter((column) => column['hidden'] !== 1);
      const keys = columns.filter((column) => Number(column['pk']) > 0);
      const names = (of: typeof columns) => of.map((column) => quoted(String(column['name'])));
      const match = [
        ...(keys.length > 0 ? names(keys) : ['rowid']).map((key) => `b.${key} IS a.${key}`),
        // A column that ignores case or spaces would hide such a change.
        ...names(columns).map((column) => `b.${column} IS a.${column} COLLATE BINARY`),
      ].join(' AND ');
      const count = (of: string) =>
        nativeDb.prepare(`SELECT count(*) AS n FROM ${of}.${table}`).get()?.['n'];
      const changed = nativeDb.prepare(
        `SELECT 1 FROM main.${table} a WHERE NOT EXISTS (SELECT 1 FROM cleo_copy.${table} b WHERE ${match}) LIMIT 1`,
      );
      if (count('main') !== count('cleo_copy') || changed.get() !== undefined) return false;
    }
    return true;
  } finally {
    nativeDb.exec('DETACH DATABASE cleo_copy');
  }
}

/**
 * The newest migration copy, when a run that did not finish made it for these migrations and the
 * store has not changed since. A migration that keeps failing then needs no new copy each time.
 */
function copyOfFailedRun(nativeDb: DatabaseSync, backupDir: string, note: string): string | null {
  if (!existsSync(backupDir)) return null;
  const [newest] = readdirSync(backupDir)
    .filter((name) => /^cleo\.db\.migration-\d{8}-\d{6}(?:-\d+)?$/.test(name))
    .flatMap((name) => {
      const sidecar = readBackupSidecar(join(backupDir, name), 'migration');
      return sidecar ? [{ path: join(backupDir, name), sidecar }] : [];
    })
    .sort((a, b) => Date.parse(b.sidecar.timestamp) - Date.parse(a.sidecar.timestamp));
  if (newest?.sidecar.note !== note) return null;
  try {
    return sameContent(nativeDb, newest.path) ? newest.path : null;
  } catch {
    return null; // A copy that cannot be read is no copy: make a new one.
  }
}

/**
 * Name the copy in the error of a migration that failed (T16837).
 *
 * @param err - What the migration threw; an error gets the sentence added to its message.
 * @param copy - What {@link snapshotBeforePendingMigrations} did.
 * @param scope - Which store it is.
 * @returns The same error.
 */
export function withCopyNamed(
  err: unknown,
  copy: PreMigrationSnapshotOutcome | undefined,
  scope: 'project' | 'global',
): unknown {
  if (!(err instanceof Error) || copy?.kind !== 'snapshot') return err;
  const id = basename(copy.path).slice('cleo.db.'.length);
  err.message +=
    `. The ${scope} store from before this update is kept as backup ${id}. To go back to it, run ` +
    `cleo restore backup${scope === 'global' ? ' --scope global' : ''} --id ${id} and then use the CLEO ` +
    'version from before: this one tries the update again.';
  return err;
}

/** What {@link snapshotBeforePendingMigrations} did. */
export type PreMigrationSnapshotOutcome =
  | { readonly kind: 'snapshot'; readonly path: string; readonly reused: boolean }
  | { readonly kind: 'skipped'; readonly reason: string };

/**
 * The pre-migration snapshot of a `cleo.db` (T14268, global T15931): one `migration`
 * system backup (`cleo.db.migration-<stamp>` plus its sidecar) before the
 * first pending migration runs. It runs from the runner's
 * `beforePendingMigrations` hook, inside the cold-open lease, so concurrent
 * opens of a store mid-upgrade take one snapshot: the second process finds
 * the lineage at head and runs no hook.
 *
 * A copy an unfinished run made for the same migrations is used again while the store has not
 * changed. Nothing is rotated here: the caller does that once the migrations have run, so an update
 * that keeps failing never pushes an older backup out.
 *
 * When the snapshot cannot be written, a pending set with data DML
 * ({@link pendingHasDataDml}) is refused with
 * {@link MigrationSnapshotRequiredError}; a schema-only set of a project store proceeds
 * with a warning. The global store holds the registry of every project and the
 * memory across them, so none of its migrations runs without one. An in-memory
 * store, and a new store no migration has run on yet, hold nothing to keep and
 * are skipped.
 *
 * @param nativeDb - Connection on the store, outside any transaction.
 * @param dbPath - Path of the store file.
 * @param pending - The pending migration files.
 * @param scope - Which store it is.
 * @returns What was done.
 * @task T14268
 */
export function snapshotBeforePendingMigrations(
  nativeDb: DatabaseSync,
  dbPath: string,
  pending: readonly MigrationMeta[],
  scope: 'project' | 'global' = 'project',
): PreMigrationSnapshotOutcome {
  if (dbPath === '' || dbPath === ':memory:' || !isAbsolute(dbPath)) {
    return { kind: 'skipped', reason: 'in-memory store' };
  }
  const journaled = nativeDb
    .prepare("SELECT 1 AS found FROM main.sqlite_master WHERE type = 'table' AND name = ?")
    .get(MIGRATIONS_TABLE)
    ? nativeDb.prepare(`SELECT count(*) AS n FROM main."${MIGRATIONS_TABLE}"`).get()
    : undefined;
  if (Number((journaled as { n?: number } | undefined)?.n ?? 0) === 0) {
    return { kind: 'skipped', reason: 'new store: no migration has run, so no data to keep' };
  }
  const names = pending.map((m) => m.name ?? m.hash);
  try {
    const note = `before migrations: ${names.join(', ')}`;
    // Before the space is measured: half a copy a killed process left takes the room of this one.
    removeDeadTempSnapshots(join(dirname(dbPath), 'backups', 'sqlite'));
    const plan = planMigrationSnapshot(nativeDb, dbPath);
    const bytes = plan.requiredBytes - SNAPSHOT_HEADROOM_BYTES;
    extendColdOpenClaim(nativeDb, COLD_OPEN_TTL_MS + (2 * bytes) / COPY_BYTES_PER_MS);
    const earlier = copyOfFailedRun(nativeDb, plan.backupDir, note);
    if (earlier) return { kind: 'snapshot', path: earlier, reused: true };
    const notice = storeCopyNotice(bytes, scope);
    if (notice) process.stderr.write(notice); // json-stream-hygiene-allowed: progress before a long copy; stdout carries the one envelope
    const path = writeMigrationSnapshot(nativeDb, plan, note, { rotate: false });
    return { kind: 'snapshot', path, reused: false };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const required = scope === 'global' || pendingHasDataDml(pending);
    // @sync-invariant none:local-only a schema upgrade is refused locally without its snapshot; nothing is written
    if (required) throw new MigrationSnapshotRequiredError(names, reason);
    getLogger('migration-snapshot').warn(
      { dbPath, migrations: names, reason },
      'pre-migration snapshot failed; schema-only migrations proceed without it (T14268)',
    );
    return { kind: 'skipped', reason };
  }
}
