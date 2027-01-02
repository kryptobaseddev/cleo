/**
 * T14210 — binding a project domain on a store already at head takes no write
 * lock. The cold-open writer lease serialises establish's schema WRITES; its
 * claim is a BEGIN IMMEDIATE, so every first bind in a process waited behind
 * any other writer (T14202's CI found it: two 30 s claims). A store each
 * domain reads as at head is now bound without the lease; anything else takes
 * the leased path unchanged.
 *
 * @task T14210
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
  resolveDualScopeDbPath,
} from '../dual-scope-db.js';
import { brainSchemaAtHead, getBrainDb, getBrainNativeDb } from '../memory-sqlite.js';
import { readMigrationFilesCached } from '../migration-files.js';
import { requiredColumnsPresent } from '../migration-manager.js';
import { getNexusRegistryDb } from '../nexus-sqlite.js';
import {
  closeAllDatabases,
  getDb,
  getDbPath,
  getNativeDb,
  resolveMigrationsFolder,
  tasksSchemaAtHead,
} from '../sqlite.js';
import {
  captureTriggerDrift,
  hasCaptureStamp,
  installCaptureTriggers,
  setCaptureEnabled,
} from '../sync/capture.js';
import { loadClock } from '../sync/clock-store.js';
import { setSyncFlag } from '../sync/flags.js';
import { encodeHlc } from '../sync/hlc.js';
import { activeReplica } from '../sync/replica.js';

/** A statement slower than this waited on the held lock. */
const SLOW_STATEMENT_MS = 1_000;

describe('T14210 — cold open of a store at head', () => {
  let projectRoot: string;
  let prevCleoDir: string | undefined;
  let prevCwd: string;
  let prevRoots: string | undefined;

  beforeEach(async () => {
    projectRoot = mkdtempSync(join(tmpdir(), 'cleo-cold-open-at-head-'));
    mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
    mkdirSync(join(projectRoot, '.git'), { recursive: true });
    prevCleoDir = process.env['CLEO_DIR'];
    process.env['CLEO_DIR'] = join(projectRoot, '.cleo');
    // A test process leaves a store outside its isolated roots unbound (T15087).
    prevRoots = process.env['CLEO_TEST_ALLOWED_DB_ROOTS'];
    process.env['CLEO_TEST_ALLOWED_DB_ROOTS'] = [prevRoots, projectRoot]
      .filter(Boolean)
      .join(delimiter);
    prevCwd = process.cwd();
    process.chdir(projectRoot);
    // An earlier process created, migrated and seeded the store.
    await getDb(projectRoot);
    await getBrainDb(projectRoot);
    await closeAllDatabases();
  });

  afterEach(async () => {
    await closeAllDatabases();
    process.chdir(prevCwd);
    if (prevCleoDir === undefined) delete process.env['CLEO_DIR'];
    else process.env['CLEO_DIR'] = prevCleoDir;
    if (prevRoots === undefined) delete process.env['CLEO_TEST_ALLOWED_DB_ROOTS'];
    else process.env['CLEO_TEST_ALLOWED_DB_ROOTS'] = prevRoots;
    rmSync(projectRoot, { recursive: true, force: true });
  });

  /** Statements that took the write lock or waited on it while `fn` ran. */
  async function lockActivity(fn: () => Promise<void>): Promise<string[]> {
    const seen: string[] = [];
    const record = (sql: string, ms: number, error: unknown): void => {
      const locked = error instanceof Error && /database is locked/.test(error.message);
      if (/^\s*BEGIN\s+IMMEDIATE/i.test(sql) || locked || ms > SLOW_STATEMENT_MS)
        seen.push(`${ms.toFixed(0)} ms${locked ? ' (locked)' : ''}: ${sql}\n${new Error().stack}`);
    };
    const wrap = <A extends unknown[], R>(
      sqlOf: (self: { sourceSQL?: string }, args: A) => string,
      original: (...args: A) => R,
    ) =>
      function (this: { sourceSQL?: string }, ...args: A): R {
        const start = performance.now();
        let error: unknown;
        try {
          return original.apply(this, args);
        } catch (err) {
          error = err;
          throw err;
        } finally {
          record(sqlOf(this, args), performance.now() - start, error);
        }
      };
    const exec = DatabaseSync.prototype.exec;
    const stmt = StatementSync.prototype;
    const originals = { run: stmt.run, get: stmt.get, all: stmt.all };
    DatabaseSync.prototype.exec = wrap((_self, [sql]: [string]) => sql, exec);
    for (const name of ['run', 'get', 'all'] as const)
      Object.assign(stmt, { [name]: wrap((self) => self.sourceSQL ?? '?', originals[name]) });
    try {
      await fn();
    } finally {
      DatabaseSync.prototype.exec = exec;
      Object.assign(stmt, originals);
    }
    return seen;
  }

  /** Hold the write lock of each store from another connection while `fn` runs. */
  async function underWriteLock(
    fn: () => Promise<void>,
    paths: readonly string[] = [getDbPath(projectRoot)],
  ): Promise<void> {
    const lockers = paths.map((path) => new DatabaseSync(path));
    for (const locker of lockers) locker.exec('BEGIN IMMEDIATE');
    try {
      await fn();
    } finally {
      for (const locker of lockers) {
        locker.exec('ROLLBACK');
        locker.close();
      }
    }
  }

  /** The newest cold-open lease epoch the store has granted (0 for none). */
  function leaseEpoch(scope: 'project' | 'global' = 'project'): number {
    const reader = new DatabaseSync(storePath(scope));
    try {
      const row = reader
        .prepare(
          "SELECT COALESCE(MAX(epoch), 0) AS epoch FROM _writer_leases WHERE scope = ? AND lane = 'tasks'",
        )
        .get(scope) as { epoch: number };
      return row.epoch;
    } finally {
      reader.close();
    }
  }

  const storePath = (scope: 'project' | 'global'): string =>
    scope === 'project' ? getDbPath(projectRoot) : resolveDualScopeDbPath('global');

  /** End the simulated process: the next open of either store is a cold one. */
  async function endProcess(): Promise<void> {
    await closeAllDatabases();
    _resetDualScopeDbCache();
  }

  /** Open one canonical store as a command does. */
  const openStore = async (scope: 'project' | 'global'): Promise<DatabaseSync> =>
    getDualScopeNativeDb(
      scope === 'project'
        ? await openDualScopeDb('project', projectRoot)
        : await openDualScopeDb('global'),
    );

  /** Turn sync on for both stores, then let one open bind their replicas. */
  async function syncOn(): Promise<void> {
    for (const scope of ['project', 'global'] as const) {
      const native = await openStore(scope);
      setCaptureEnabled(native, scope, true);
      for (const flag of ['sync.seal', 'sync.push', 'sync.pull'] as const)
        setSyncFlag(native, flag, true);
    }
    await endProcess();
    for (const scope of ['project', 'global'] as const)
      expect(activeReplica(await openStore(scope), scope)).toBeDefined();
    await endProcess();
  }

  it('T15633: with sync on, a steady project and global store open under held write locks, with no BEGIN IMMEDIATE', async () => {
    await syncOn();
    const epochs = [leaseEpoch('project'), leaseEpoch('global')];
    let activity: string[] = [];
    await underWriteLock(async () => {
      activity = await lockActivity(async () => {
        await getDb(projectRoot);
        await getBrainDb(projectRoot);
        await getNexusRegistryDb(process.env['CLEO_HOME'] ?? '');
      });
    }, [storePath('project'), storePath('global')]);
    expect(activity, activity.join('\n\n')).toEqual([]);
    expect([leaseEpoch('project'), leaseEpoch('global')]).toEqual(epochs);
    // The unleased pass still arms capture on this connection.
    expect(hasCaptureStamp(await openStore('project'))).toBe(true);
    expect(hasCaptureStamp(await openStore('global'))).toBe(true);
  }, 120_000);

  it('T15633: with sync on, owed work still takes the lease and is done', async () => {
    await syncOn();
    const replica = (db: DatabaseSync): string => activeReplica(db, 'project')?.replicaId ?? '';
    const trigger = (db: DatabaseSync): string =>
      (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'tasks_tasks' AND name LIKE '\\_sync\\_cap%' ESCAPE '\\' LIMIT 1",
          )
          .get() as { name: string }
      ).name;
    const cases: Array<{
      name: string;
      owe: (db: DatabaseSync) => string;
      done: (db: DatabaseSync, before: string) => boolean;
    }> = [
      {
        name: 'a missing capture trigger',
        owe: (db) => {
          const name = trigger(db);
          db.exec(`DROP TRIGGER "${name}"`);
          return name;
        },
        done: (db) => captureTriggerDrift(db, 'project').missing.length === 0,
      },
      {
        name: 'an unrecorded covered table',
        owe: (db) => {
          db.exec("DELETE FROM _sync_meta WHERE key = 'covered:tasks_tasks'");
          return '';
        },
        done: (db) =>
          db.prepare("SELECT 1 FROM _sync_meta WHERE key = 'covered:tasks_tasks'").get() !==
          undefined,
      },
      {
        name: 'a copied store file',
        owe: (db) => {
          const before = replica(db);
          db.exec('UPDATE _sync_replica SET file_ino = file_ino + 1 WHERE retired_at IS NULL');
          return before;
        },
        done: (db, before) => replica(db) !== '' && replica(db) !== before,
      },
      {
        name: 'a clock behind an issued HLC',
        owe: (db) => {
          const id = replica(db);
          const ahead = { phys: Date.now() + 1_000, ctr: 3, replica: id };
          db.prepare(
            "INSERT INTO _sync_row_meta (tbl, uid, hlc, origin, version) VALUES ('tasks_tasks', 'u', ?, ?, 1)",
          ).run(encodeHlc(ahead), id);
          return String(ahead.phys);
        },
        done: (db, before) => String(loadClock(db, replica(db)).phys) === before,
      },
    ];
    for (const c of cases) {
      const before = c.owe(await openStore('project'));
      await endProcess();
      const epoch = leaseEpoch();
      const reopened = await openStore('project');
      expect(leaseEpoch(), c.name).toBeGreaterThan(epoch);
      expect(c.done(reopened, before), c.name).toBe(true);
      await endProcess();
    }
  }, 120_000);

  /**
   * Open the project store while another process commits `change` right after
   * the at-head test, at the first statement of the schema pass.
   */
  async function openWithRace(change: (other: DatabaseSync) => void): Promise<DatabaseSync> {
    const prepare = DatabaseSync.prototype.prepare;
    let raced = false;
    DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args) {
      if (!raced && args[0].includes('count(*) AS n FROM main.cleo_trigger_suspend')) {
        raced = true;
        const other = new DatabaseSync(storePath('project'));
        try {
          change(other);
        } finally {
          other.close();
        }
      }
      return prepare.apply(this, args);
    };
    try {
      return await openStore('project');
    } finally {
      DatabaseSync.prototype.prepare = prepare;
      expect(raced).toBe(true);
    }
  }

  it('T15633: a column migration committed between the at-head test and the pass keeps its capture triggers', async () => {
    await syncOn();
    const epoch = leaseEpoch();
    const db = await openWithRace((other) => {
      other.exec('ALTER TABLE tasks_tasks ADD COLUMN race_col TEXT');
      expect(installCaptureTriggers(other, 'project').replaced.length).toBeGreaterThan(0);
    });
    const triggers = db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'tasks_tasks' AND name LIKE '\\_sync\\_cap%' ESCAPE '\\' AND sql LIKE '%race_col%'",
      )
      .all();
    expect(triggers.length).toBeGreaterThan(0);
    expect(captureTriggerDrift(db, 'project')).toEqual({ missing: [], differing: [], extra: [] });
    expect(leaseEpoch()).toBeGreaterThan(epoch);
    // The published handle writes again.
    expect(db.prepare('PRAGMA query_only').get()).toEqual({ query_only: 0 });
  }, 120_000);

  it('T15633: a row left without a uid between the at-head test and the pass is filled under the lease', async () => {
    await syncOn();
    const epoch = leaseEpoch();
    const db = await openWithRace((other) => {
      other.exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T9001', 'raced', 'task', 'pending', 'medium')",
      );
    });
    const row = db.prepare("SELECT uid FROM tasks_tasks WHERE id = 'T9001'").get();
    expect(row?.['uid']).toEqual(expect.any(String));
    expect(leaseEpoch()).toBeGreaterThan(epoch);
  }, 120_000);

  it('AC1/AC3: a fresh process binds the tasks and brain domains under a held write lock and reads, with no BEGIN IMMEDIATE', async () => {
    const epoch = leaseEpoch();
    let elapsed = 0;
    let activity: string[] = [];
    await underWriteLock(async () => {
      activity = await lockActivity(async () => {
        const start = performance.now();
        await getDb(projectRoot);
        await getBrainDb(projectRoot);
        const meta = getNativeDb(projectRoot)
          ?.prepare('SELECT count(*) AS n FROM tasks_schema_meta')
          .get() as { n: number } | undefined;
        const brain = getBrainNativeDb(projectRoot)
          ?.prepare('SELECT count(*) AS n FROM brain_decisions')
          .get() as { n: number } | undefined;
        expect(meta?.n).toBeGreaterThan(0);
        expect(brain?.n).toBe(0);
        elapsed = performance.now() - start;
      });
    });
    // Every statement the bind ran, establish included, took no write lock.
    expect(activity, activity.join('\n\n')).toEqual([]);
    expect(elapsed).toBeLessThan(2_000);
    expect(leaseEpoch()).toBe(epoch);
  }, 120_000);

  it('the at-head probes read a freshly migrated store as current', async () => {
    await getDb(projectRoot);
    await getBrainDb(projectRoot);
    const native = getNativeDb(projectRoot);
    if (!native) throw new Error('no store');
    expect(tasksSchemaAtHead(native)).toBe(true);
    expect(brainSchemaAtHead(native)).toBe(true);
  });

  it('AC2: a pending migration, a missing seed or a missing column is not at head, and the bind takes the lease', async () => {
    await getDb(projectRoot);
    await getBrainDb(projectRoot);
    const native = getNativeDb(projectRoot);
    if (!native) throw new Error('no store');

    // A drizzle-tasks migration whose journal row is gone is pending.
    const newest = readMigrationFilesCached(resolveMigrationsFolder()).at(-1);
    if (!newest) throw new Error('no drizzle-tasks migrations');
    const journal = native
      .prepare('SELECT id, hash, created_at, name FROM "__drizzle_migrations" WHERE hash = ?')
      .get(newest.hash) as { id: number; hash: string; created_at: number; name: string };
    native.prepare('DELETE FROM "__drizzle_migrations" WHERE id = ?').run(journal.id);
    const pending = tasksSchemaAtHead(native);
    native
      .prepare(
        'INSERT INTO "__drizzle_migrations" (id, hash, created_at, name) VALUES (?, ?, ?, ?)',
      )
      .run(journal.id, journal.hash, journal.created_at, journal.name);
    expect(pending).toBe(false);
    expect(tasksSchemaAtHead(native)).toBe(true);

    // A missing seed.
    native.exec("DELETE FROM brain_schema_meta WHERE key = 'schemaVersion'");
    expect(brainSchemaAtHead(native)).toBe(false);
    native.exec("DELETE FROM tasks_schema_meta WHERE key = 'task_id_sequence'");
    expect(tasksSchemaAtHead(native)).toBe(false);

    // A missing column (the same list ensureColumns repairs).
    expect(requiredColumnsPresent(native, 'tasks', [{ name: 'no_such_column', ddl: 'text' }])).toBe(
      false,
    );
    expect(requiredColumnsPresent(native, 'no_such_table', [{ name: 'x', ddl: 'text' }])).toBe(
      true,
    );

    // A fresh process binding that store takes the lease (its epoch moves) and repairs it.
    await closeAllDatabases();
    const epoch = leaseEpoch();
    await getDb(projectRoot);
    await getBrainDb(projectRoot);
    expect(leaseEpoch()).toBeGreaterThan(epoch);
    const repaired = getNativeDb(projectRoot);
    if (!repaired) throw new Error('no store');
    expect(tasksSchemaAtHead(repaired)).toBe(true);
    expect(brainSchemaAtHead(repaired)).toBe(true);
  });

  it('T15807: cold open of a steady store runs only narrowed column probes and never a full-DB scan', async () => {
    await endProcess();
    const tableInfoSql: string[] = [];
    const origPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (
      this: DatabaseSync,
      sql: string,
    ): ReturnType<DatabaseSync['prepare']> {
      if (/pragma_table_info|PRAGMA\s+table_info/i.test(sql)) {
        tableInfoSql.push(sql);
      }
      return origPrepare.call(this, sql);
    };
    try {
      await getDb(projectRoot);
    } finally {
      DatabaseSync.prototype.prepare = origPrepare;
    }
    const bulkJoins = tableInfoSql.filter((sql) => sql.includes('pragma_table_info(m.name)'));
    const singleTableProbes = tableInfoSql.filter((sql) =>
      sql.includes('SELECT name, type, pk FROM pragma_table_info(?)'),
    );
    expect(bulkJoins.length, tableInfoSql.join('\n---\n')).toBeGreaterThan(0);
    expect(bulkJoins.length, tableInfoSql.join('\n---\n')).toBeLessThanOrEqual(2);
    expect(singleTableProbes, tableInfoSql.join('\n---\n')).toEqual([]);
    for (const sql of bulkJoins) {
      expect(sql).not.toContain("'view'");
      expect(sql).toContain('m.name IN (');
    }
  });

  const PRIVATE_META = "SELECT key FROM _sync_meta WHERE key LIKE '%saved_records%' ORDER BY key";
  const savedTriggers = (db: DatabaseSync): unknown[] =>
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%_sync_capture%' AND sql LIKE '%tasks_saved_records%'",
      )
      .all();
  const save = (id: string): string =>
    `INSERT INTO tasks_saved_records (id, kind, agent, source, revision, digest, text, links_json,
       parts_json, origin_json, visibility, created_at) VALUES
       ('${id}', 'state', 'lead', 'save', 1, 'd', 'PRIVATE-${id}', '{}', '[]', '{}', 'owner',
        '2026-12-29T00:00:00.000Z')`;
  const count = (db: DatabaseSync, table: string, where: string): number =>
    (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;

  it.each([
    ['from before the table existed', false],
    ['v2026.12.32 left it: a waiting capture, its trigger and the covered key', true],
  ])(
    'T16694: tasks_saved_records takes no part in sync after the upgrade, %s',
    async (_n, older) => {
      const { sealPending } = await import('../sync/sealer.js');
      await syncOn();
      let db = await openStore('project');
      db.exec(
        "INSERT OR REPLACE INTO _sync_meta (key, value, updated_at) VALUES ('undo_enabled', '1', '2026')",
      );
      if (older) {
        const like = db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'tasks_tasks' AND name LIKE '\\_sync\\_cap%' ESCAPE '\\' LIMIT 1",
          )
          .get() as { sql: string };
        const name = /TRIGGER\s+(?:IF NOT EXISTS\s+)?"?(\w+)"?/i.exec(like.sql)?.[1] ?? '';
        const own = name.replace('tasks_tasks', 'tasks_saved_records');
        expect(own).toContain('tasks_saved_records');
        db.exec(
          `CREATE TRIGGER "${own}" AFTER INSERT ON tasks_saved_records BEGIN
           INSERT INTO _sync_capture (tbl, op, rk, uid, img, at_ms)
             VALUES ('tasks_saved_records', 'I', json_object('id', NEW.id), 'u-' || NEW.id,
                     json_object('text', quote(NEW.text)), 1); END`,
        );
        db.exec(
          "INSERT INTO _sync_meta (key, value, updated_at) VALUES ('covered:tasks_saved_records', '2026', '2026')",
        );
        db.exec(save('old'));
        expect(count(db, '_sync_capture', "tbl = 'tasks_saved_records'")).toBe(1);
        expect(savedTriggers(db)).toHaveLength(1);
      } else {
        db.exec('DROP TABLE tasks_saved_records');
        const gone = db
          .prepare("DELETE FROM __drizzle_migrations WHERE name LIKE '%t16577-saved-records%'")
          .run();
        expect(Number(gone.changes)).toBe(1);
      }
      await endProcess();

      db = await openStore('project'); // the upgrade
      expect(count(db, '__drizzle_migrations', "name LIKE '%t16577-saved-records%'")).toBe(1);
      expect(db.prepare(PRIVATE_META).all()).toEqual(
        older ? [{ key: 'covered:tasks_saved_records' }] : [],
      );
      expect(savedTriggers(db)).toEqual([]);
      db.exec(save('new'));
      db.exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T9', 't', 'task', 'pending', 'medium')",
      );
      expect(count(db, '_sync_capture', "tbl = 'tasks_saved_records'")).toBe(older ? 1 : 0);
      const sealed = sealPending(db, { scope: 'project', allowUnreleased: true });
      expect(count(db, '_sync_op', "tbl = 'tasks_tasks'"), JSON.stringify(sealed)).toBeGreaterThan(
        0,
      );
      for (const t of ['_sync_capture', '_sync_op', '_sync_row_meta'])
        expect(count(db, t, "tbl = 'tasks_saved_records'"), t).toBe(0);
      expect(count(db, '_sync_op', "body LIKE '%PRIVATE%'")).toBe(0);
      expect(count(db, 'tasks_saved_records', '1')).toBe(older ? 2 : 1);
      await endProcess();
      expect((await openStore('project')).prepare(PRIVATE_META).all()).toEqual(
        older ? [{ key: 'covered:tasks_saved_records' }] : [],
      );
    },
    120_000,
  );
});
