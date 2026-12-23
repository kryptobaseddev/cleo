/**
 * A migration's backfill is never emitted, and the row-meta `chash` follows
 * it (journal spec §2.3a rule 3; B, T12775).
 *
 * Every store is a temp project `cleo.db` opened through the chokepoint, and
 * the migration runs through the real bracketed runner with the hooks the
 * canonical open passes.
 *
 * @task T12775
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache, openDualScopeDbAtPath } from '../../dual-scope-db.js';
import { runBracketedMigrations, withDeferredDocumentIndexes } from '../../migration-runner.js';
import {
  captureTableDef,
  finishCaptureFrame,
  openCaptureFrame,
  setCaptureEnabled,
} from '../capture.js';
import { setSyncFlag } from '../flags.js';
import { syncMigrationHooks } from '../migration-hooks.js';
import {
  CHASH_BASELINE_KEY,
  canonicalJson,
  chashBaselineSnapshot,
  rebaselineChash,
  rowChash,
  sealerRowView,
  sealPending,
  syncSetVersion,
} from '../sealer.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../../migrations/sync-journal');
const REPLICA = '01929a3e-7f00-7000-8000-000000000001';
const T0 = 1_790_000_000_000;

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-chash-rebaseline-'));
  mkdirSync(join(dir, 'project', '.cleo'), { recursive: true });
  mkdirSync(join(dir, 'cleo'), { recursive: true });
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  dbPath = join(dir, 'project', '.cleo', 'cleo.db');
});

afterEach(() => {
  _resetDualScopeDbCache();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function store(): Promise<DatabaseSync> {
  const handle = await openDualScopeDbAtPath('project', dbPath);
  const db = handle.db.$client as DatabaseSync;
  setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_SCHEMA });
  setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_SCHEMA, allowUnreleased: true });
  return db;
}

let clock = T0;
const seal = (db: DatabaseSync) =>
  sealPending(db, {
    scope: 'project',
    replica: REPLICA,
    now: () => ++clock,
    env: {},
    allowUnreleased: true,
  });

function addTask(db: DatabaseSync, id: string): void {
  db.exec('BEGIN IMMEDIATE');
  const frame = openCaptureFrame(db, 'write', 'test');
  db.prepare(
    `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp)
     VALUES (?, ?, 'task', 'pending', 'medium', ?, ?)`,
  ).run(id, `title ${id}`, `uid-${id}`, `fp-${id}`);
  finishCaptureFrame(db, frame);
  db.exec('COMMIT');
}

const metaChash = (db: DatabaseSync, uid: string) =>
  (
    db.prepare("SELECT chash FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND uid = ?").get(uid) as
      | { chash: string | null }
      | undefined
  )?.chash;

const liveChash = (db: DatabaseSync, uid: string) => {
  const def = captureTableDef(db, 'project', 'tasks_tasks');
  if (!def) throw new Error('fixture: tasks_tasks is not in the sync set');
  return rowChash(db, 'project', def, uid);
};

function suspended(db: DatabaseSync, sql: string): void {
  db.exec("INSERT INTO cleo_trigger_suspend (scope) VALUES ('capture')");
  db.exec(sql);
  db.exec('DELETE FROM cleo_trigger_suspend');
}

const suspect = (db: DatabaseSync) =>
  (
    db.prepare("SELECT key FROM _sync_meta WHERE key LIKE 'suspect:%'").all() as Array<{
      key: string;
    }>
  ).map((r) => r.key.slice('suspect:'.length));

const n = (db: DatabaseSync, sql: string) => (db.prepare(sql).get() as { n: number }).n;

function migrate(db: DatabaseSync, name: string, sql: string): void {
  const lineage = join(dir, 'extra');
  mkdirSync(join(lineage, name), { recursive: true });
  writeFileSync(join(lineage, name, 'migration.sql'), sql);
  runBracketedMigrations(
    db,
    drizzle({ client: db }),
    [{ folder: lineage }],
    syncMigrationHooks(db, 'project'),
  );
}

describe('migration backfills re-baseline chash and emit nothing (T12775)', () => {
  it('reuses the statement per definition but reads live typed values on every call', async () => {
    const db = await store();
    const base = captureTableDef(db, 'project', 'tasks_tasks');
    if (!base) throw new Error('missing task definition');
    db.exec(`CREATE TABLE zz_projection(uid, txt, i, r, b, blank, absent, hidden);
      INSERT INTO zz_projection VALUES ('u', 'it''s ☕', 9007199254740993, 1.25, X'00FF', '', NULL, 'omit')`);
    const def = {
      ...base,
      table: 'zz_projection',
      columns: ['uid', 'txt', 'i', 'r', 'b', 'blank', 'absent', 'hidden'],
      secret: new Set(['hidden']),
    };
    const view = sealerRowView(db, 'project');
    const expected = (txt: string) =>
      createHash('sha256')
        .update(
          canonicalJson({
            txt,
            i: { $i: '9007199254740993' },
            r: { $r: '1.25' },
            b: { $b: 'AP8=' },
            blank: '',
          }),
        )
        .digest('hex');
    const prepare = vi.spyOn(db, 'prepare');
    expect(view.chash(def, 'u')).toBe(expected("it's ☕"));
    db.exec("UPDATE zz_projection SET txt = 'new'");
    expect(view.chash(def, 'u')).toBe(expected('new'));
    expect(view.chash(def, 'missing')).toBeNull();
    expect(prepare.mock.calls.filter(([sql]) => sql.includes('FROM "zz_projection"'))).toHaveLength(
      1,
    );
    expect(view.chash({ ...def, columns: ['uid', 'hidden'] }, 'u')).toBeNull();
    expect(view.chash({ ...def, columns: ['txt'] }, 'u')).toBe(
      createHash('sha256').update('{"txt":"new"}').digest('hex'),
    );
    prepare.mockRestore();
  });

  it('leaves optional project indexes pending for the next process without disturbing unsent edits', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const hash = metaChash(db, 'uid-T1');
    suspended(db, "UPDATE tasks_tasks SET title = 'unsent' WHERE id = 'T1'");
    addTask(db, 'T2');
    const captures = n(db, "SELECT count(*) AS n FROM _sync_capture WHERE state = 'live'");
    expect(captures).toBeGreaterThan(0);
    const folder = join(dir, 'drizzle-cleo-project');
    const names = ['20991231000021_one', '20991231000022_two'];
    for (const name of names) {
      mkdirSync(join(folder, name), { recursive: true });
      writeFileSync(
        join(folder, name, 'migration.sql'),
        `-- lookup\n-- another comment\nCREATE INDEX IF NOT EXISTS zz_${name}
        ON tasks_tasks (substr(title, -3)) WHERE status = 'pending';`,
      );
    }
    const backup = vi.fn();
    const hooks = syncMigrationHooks(db, 'project');
    const before = vi.fn(hooks.beforeMigrations);
    const run = () =>
      runBracketedMigrations(db, drizzle({ client: db }), [{ folder }], {
        ...hooks,
        beforePendingMigrations: backup,
        beforeMigrations: before,
      });
    const count = () => n(db, 'SELECT count(*) AS n FROM __drizzle_migrations');
    const prior = count();
    for (let i = 0; i < 2; i++) {
      expect(
        await withDeferredDocumentIndexes(async () => {
          await Promise.resolve();
          return run();
        }),
      ).toEqual({ applied: [], rebuilds: [], deferred: names });
      expect(count()).toBe(prior);
      expect(n(db, "SELECT count(*) AS n FROM sqlite_schema WHERE name GLOB 'zz_2099*'")).toBe(0);
      expect(n(db, "SELECT count(*) AS n FROM _sync_capture WHERE state = 'live'")).toBe(captures);
      expect(metaChash(db, 'uid-T1')).toBe(hash);
    }
    expect(backup).not.toHaveBeenCalled();
    expect(before).not.toHaveBeenCalled();
    expect(run().applied).toEqual(names);
    expect(count()).toBe(prior + 2);
    expect(n(db, "SELECT count(*) AS n FROM sqlite_schema WHERE name GLOB 'zz_2099*'")).toBe(2);
    expect(backup).toHaveBeenCalledOnce();
    expect(before).toHaveBeenCalledOnce();
    expect(suspect(db)).toContain('tasks_tasks');
    expect(metaChash(db, 'uid-T1')).toBe(hash);
    expect(seal(db).txns).toBeGreaterThan(0);
    expect(metaChash(db, 'uid-T2')).toBe(liveChash(db, 'uid-T2'));
  });

  it.each([
    ['drizzle-cleo-project', 'CREATE UNIQUE INDEX IF NOT EXISTS zz_b ON tasks_tasks(id)'],
    ['drizzle-cleo-project', 'ALTER TABLE tasks_tasks ADD COLUMN zz_review TEXT'],
    ['drizzle-cleo-project', "UPDATE tasks_tasks SET title = 'backfill'"],
    ['drizzle-cleo-global', 'CREATE INDEX IF NOT EXISTS zz_b ON tasks_tasks(status)'],
  ])('keeps all upgrade hooks for %s with %s', async (lineage, sql) => {
    const db = await store();
    const folder = join(dir, lineage);
    for (const [i, statement] of [
      'CREATE INDEX IF NOT EXISTS zz_a ON tasks_tasks(title)',
      sql,
    ].entries()) {
      const file = join(folder, `2099123100003${i}_extra`);
      mkdirSync(file, { recursive: true });
      writeFileSync(join(file, 'migration.sql'), statement);
    }
    const backup = vi.fn();
    const report = withDeferredDocumentIndexes(() =>
      runBracketedMigrations(db, drizzle({ client: db }), [{ folder }], {
        ...syncMigrationHooks(db, 'project'),
        beforePendingMigrations: backup,
      }),
    );
    expect(report.applied).toHaveLength(2);
    expect(backup).toHaveBeenCalledOnce();
  });

  it('excludes only live, same-table UID matches without a per-row capture probe', async () => {
    const db = await store();
    for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) addTask(db, id);
    seal(db);
    const insert = db.prepare(`INSERT INTO _sync_capture(tbl, op, rk, uid, img, at_ms, state)
      VALUES (?, 'U', 'rk', ?, '{}', 0, ?)`);
    insert.run('tasks_tasks', null, 'live');
    insert.run('tasks_tasks', 'uid-T1', 'inherited');
    insert.run('tasks_tasks', 'uid-T2', 'folded');
    insert.run('tasks_sessions', 'uid-T3', 'live');
    insert.run('tasks_tasks', 'uid-T4', 'live');
    insert.run('tasks_tasks', 'uid-T4', 'live');
    suspended(db, "UPDATE tasks_tasks SET title = 'unsent' WHERE id IN ('T4','T5')");
    const prepare = vi.spyOn(db, 'prepare');
    const snap = chashBaselineSnapshot(db, 'project');
    expect(
      prepare.mock.calls.some(([sql]) =>
        sql.includes("FROM _sync_capture WHERE state = 'live' AND tbl = ? AND uid = ?"),
      ),
    ).toBe(false);
    prepare.mockRestore();
    for (const id of ['T1', 'T2', 'T3'])
      expect(snap.inBaseline.has('tasks_tasks\0uid-' + id)).toBe(true);
    for (const id of ['T4', 'T5'])
      expect(snap.inBaseline.has('tasks_tasks\0uid-' + id)).toBe(false);
    expect(snap.divergent).toContain('tasks_tasks');
  });

  it('reuses a checked backfill for two later indexes', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const hash = metaChash(db, 'uid-T1');
    for (const [index, sql] of [
      "UPDATE tasks_tasks SET title = 'backfilled'",
      'CREATE INDEX zz_first ON tasks_tasks(status)',
    ].entries()) {
      const file = join(dir, 'extra', `2099123100004${index}_first`);
      mkdirSync(file, { recursive: true });
      writeFileSync(join(file, 'migration.sql'), sql);
    }
    const prepare = vi.spyOn(db, 'prepare');
    migrate(db, '20991231000042_second', 'CREATE INDEX zz_second ON tasks_tasks(title)');
    expect(
      prepare.mock.calls.filter(([sql]) =>
        sql.includes('SELECT tbl, uid, chash FROM _sync_row_meta'),
      ),
    ).toHaveLength(2);
    prepare.mockRestore();
    expect(metaChash(db, 'uid-T1')).not.toBe(hash);
    expect(metaChash(db, 'uid-T1')).toBe(liveChash(db, 'uid-T1'));
    expect(seal(db).txns).toBe(0);
  });

  it('scans once for two pure index files and still records the baseline and captures later edits', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const before = metaChash(db, 'uid-T1');
    const first = join(dir, 'extra', '20991231000010_first');
    mkdirSync(first, { recursive: true });
    writeFileSync(
      join(first, 'migration.sql'),
      '-- ordered\nCREATE INDEX IF NOT EXISTS zz_a ON tasks_tasks(title)',
    );
    const prepare = vi.spyOn(db, 'prepare');
    migrate(
      db,
      '20991231000011_second',
      "CREATE INDEX zz_b ON tasks_tasks(substr(title,-3)) WHERE status = 'pending'",
    );
    expect(
      prepare.mock.calls.filter(([sql]) =>
        sql.includes('SELECT tbl, uid, chash FROM _sync_row_meta'),
      ),
    ).toHaveLength(1);
    prepare.mockRestore();
    expect(n(db, "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('zz_a','zz_b')")).toBe(2);
    expect(metaChash(db, 'uid-T1')).toBe(before);
    expect(
      db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(CHASH_BASELINE_KEY),
    ).toEqual({ value: syncSetVersion(db, 'project') });
    addTask(db, 'T2');
    expect(seal(db).txns).toBeGreaterThan(0);
    expect(metaChash(db, 'uid-T2')).toBe(liveChash(db, 'uid-T2'));
  });

  it('keeps an uncaptured divergence visible even on an index-only upgrade', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const before = metaChash(db, 'uid-T1');
    suspended(db, "UPDATE tasks_tasks SET title = 'unsent' WHERE id = 'T1'");
    const first = join(dir, 'extra', '20991231000011_first');
    mkdirSync(first, { recursive: true });
    writeFileSync(join(first, 'migration.sql'), 'CREATE INDEX zz_first ON tasks_tasks(priority)');
    const prepare = vi.spyOn(db, 'prepare');
    migrate(db, '20991231000012_index', 'CREATE INDEX zz_a ON tasks_tasks(title)');
    expect(
      prepare.mock.calls.filter(([sql]) =>
        sql.includes('SELECT tbl, uid, chash FROM _sync_row_meta'),
      ),
    ).toHaveLength(1);
    prepare.mockRestore();
    expect(suspect(db)).toContain('tasks_tasks');
    expect(metaChash(db, 'uid-T1')).toBe(before);
    expect(liveChash(db, 'uid-T1')).not.toBe(before);
  });

  it('treats a temporary metadata trigger as a possible application write', async () => {
    const db = await store();
    addTask(db, 'T1');
    addTask(db, 'T2');
    seal(db);
    const before = metaChash(db, 'uid-T2');
    suspended(db, "UPDATE tasks_tasks SET title = 'unsent' WHERE id = 'T1'");
    db.exec(`CREATE TEMP TRIGGER zz_meta AFTER INSERT ON main._sync_meta
      WHEN NEW.key = 'suspect:tasks_tasks'
      BEGIN UPDATE tasks_tasks SET title = 'trigger write' WHERE id = 'T2'; END`);
    const prepare = vi.spyOn(db, 'prepare');
    migrate(db, '20991231000015_index', 'CREATE INDEX zz_a ON tasks_tasks(title)');
    expect(
      prepare.mock.calls.filter(([sql]) =>
        sql.includes('SELECT tbl, uid, chash FROM _sync_row_meta'),
      ),
    ).toHaveLength(2);
    prepare.mockRestore();
    // Capture is already back on when the marker is written. The pending
    // change belongs to the sealer, even though we ran the full scan.
    expect(
      n(db, "SELECT count(*) AS n FROM _sync_capture WHERE state = 'live' AND uid = 'uid-T2'"),
    ).toBeGreaterThan(0);
    expect(metaChash(db, 'uid-T2')).toBe(before);
    expect(liveChash(db, 'uid-T2')).not.toBe(before);
    expect(suspect(db)).toContain('tasks_tasks');
    seal(db);
    expect(metaChash(db, 'uid-T2')).toBe(liveChash(db, 'uid-T2'));
  });

  it('re-baselines a journal trigger write even when the file only adds an index', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const before = metaChash(db, 'uid-T1');
    db.exec(`CREATE TRIGGER zz_extra AFTER INSERT ON __drizzle_migrations
      BEGIN UPDATE tasks_tasks SET title = 'backfilled' WHERE id = 'T1'; END`);
    migrate(db, '20991231000013_index', 'CREATE INDEX zz_a ON tasks_tasks(title)');
    expect(metaChash(db, 'uid-T1')).not.toBe(before);
    expect(metaChash(db, 'uid-T1')).toBe(liveChash(db, 'uid-T1'));
  });

  it('falls back to the full scan if another connection commits after the snapshot', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const folder = join(dir, 'extra');
    const file = join(folder, '20991231000014_index');
    mkdirSync(file, { recursive: true });
    writeFileSync(join(file, 'migration.sql'), 'CREATE INDEX zz_a ON tasks_tasks(title)');
    const hooks = syncMigrationHooks(db, 'project');
    const prepare = vi.spyOn(db, 'prepare');
    runBracketedMigrations(db, drizzle({ client: db }), [{ folder }], {
      ...hooks,
      beforeMigrations: (d) => {
        hooks.beforeMigrations?.(d);
        const other = new DatabaseSync(dbPath);
        try {
          other.exec('CREATE TABLE zz_elsewhere(id TEXT)');
        } finally {
          other.close();
        }
      },
    });
    expect(
      prepare.mock.calls.filter(([sql]) =>
        sql.includes('SELECT tbl, uid, chash FROM _sync_row_meta'),
      ),
    ).toHaveLength(2);
    prepare.mockRestore();
  });

  it('a data backfill in a migration is not captured, and row meta takes the new hash', async () => {
    const db = await store();
    addTask(db, 'T1');
    addTask(db, 'T2');
    seal(db);
    const before = metaChash(db, 'uid-T1');
    expect(before).toBe(liveChash(db, 'uid-T1'));
    const txns = n(db, 'SELECT count(*) AS n FROM _sync_txn');

    migrate(db, '20991231000000_backfill', 'UPDATE `tasks_tasks` SET `title` = upper(`title`)');

    expect(n(db, "SELECT count(*) AS n FROM _sync_capture WHERE state = 'live'")).toBe(0);
    expect(seal(db).txns).toBe(0);
    expect(n(db, 'SELECT count(*) AS n FROM _sync_txn')).toBe(txns);
    const after = metaChash(db, 'uid-T1');
    expect(after).not.toBe(before);
    expect(after).toBe(liveChash(db, 'uid-T1'));
    expect(metaChash(db, 'uid-T2')).toBe(liveChash(db, 'uid-T2'));
    const version = db
      .prepare('SELECT value FROM _sync_meta WHERE key = ?')
      .get(CHASH_BASELINE_KEY) as {
      value: string;
    };
    expect(version.value).toBe(syncSetVersion(db, 'project'));
  });

  it('a migration that adds a captured column moves the sync-set version', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const v1 = syncSetVersion(db, 'project');
    migrate(db, '20991231000001_col', 'ALTER TABLE `tasks_tasks` ADD COLUMN `t12775_note` TEXT');
    expect(syncSetVersion(db, 'project')).not.toBe(v1);
  });

  it('a tombstone keeps the hash it was deleted with', async () => {
    const db = await store();
    addTask(db, 'T1');
    addTask(db, 'T2');
    seal(db);
    db.exec('BEGIN IMMEDIATE');
    const frame = openCaptureFrame(db, 'write', 'test');
    db.exec("DELETE FROM tasks_tasks WHERE id = 'T2'");
    finishCaptureFrame(db, frame);
    db.exec('COMMIT');
    seal(db);
    const tomb = metaChash(db, 'uid-T2');
    migrate(db, '20991231000002_backfill', 'UPDATE `tasks_tasks` SET `title` = upper(`title`)');
    expect(metaChash(db, 'uid-T2')).toBe(tomb);
    expect(metaChash(db, 'uid-T1')).toBe(liveChash(db, 'uid-T1'));
  });

  it('an uncaptured edit made before an unrelated migration keeps its divergence, and its table goes suspect (review-hotfix HIGH)', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    suspended(db, "UPDATE tasks_tasks SET title = 'unsent local edit' WHERE id = 'T1'");
    const before = metaChash(db, 'uid-T1');
    expect(before).not.toBe(liveChash(db, 'uid-T1'));

    migrate(db, '20991231000003_unrelated', 'CREATE TABLE `zz_t12775_unrelated` (`id` TEXT)');
    expect(metaChash(db, 'uid-T1')).toBe(before);

    migrate(db, '20991231000004_backfill', 'UPDATE `tasks_tasks` SET `priority` = `priority`');
    expect(metaChash(db, 'uid-T1')).toBe(before);
    expect(suspect(db)).toContain('tasks_tasks');
  });

  it('a table already marked suspect, and a row with a live capture, are not re-baselined', async () => {
    const db = await store();
    addTask(db, 'T1');
    addTask(db, 'T2');
    seal(db);
    // T2 has a captured, unsealed edit: the sealer will hash it.
    db.exec('BEGIN IMMEDIATE');
    const frame = openCaptureFrame(db, 'write', 'test');
    db.exec("UPDATE tasks_tasks SET title = 'captured' WHERE id = 'T2'");
    finishCaptureFrame(db, frame);
    db.exec('COMMIT');
    const t2 = metaChash(db, 'uid-T2');
    migrate(db, '20991231000005_backfill', 'UPDATE `tasks_tasks` SET `title` = upper(`title`)');
    expect(metaChash(db, 'uid-T2')).toBe(t2);
    expect(metaChash(db, 'uid-T1')).toBe(liveChash(db, 'uid-T1'));
    expect(suspect(db)).toEqual([]); // a captured edit is not an uncaptured divergence

    // A suspect table (e.g. exodus, #1858) keeps its divergence for the repair diff.
    db.exec(
      "INSERT INTO _sync_meta (key, value, updated_at) VALUES ('suspect:tasks_tasks', 'x', 'x')",
    );
    const t1 = metaChash(db, 'uid-T1');
    migrate(db, '20991231000006_backfill', 'UPDATE `tasks_tasks` SET `title` = lower(`title`)');
    expect(metaChash(db, 'uid-T1')).toBe(t1);
    expect(t1).not.toBe(liveChash(db, 'uid-T1'));
  });

  it('a migration that changes no row and no captured column re-hashes nothing', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const snap = chashBaselineSnapshot(db, 'project');
    db.exec('CREATE TABLE zz_t12775_quiet (id TEXT)');
    expect(rebaselineChash(db, 'project', snap)).toMatchObject({ rows: 0 });
  });

  it('the re-baseline is part of the migration transaction: a throw rolls both back, and the next run redoes both (review-hotfix MED)', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const before = metaChash(db, 'uid-T1');
    const lineage = join(dir, 'extra');
    mkdirSync(join(lineage, '20991231000007_backfill'), { recursive: true });
    writeFileSync(
      join(lineage, '20991231000007_backfill', 'migration.sql'),
      'UPDATE `tasks_tasks` SET `title` = upper(`title`)',
    );
    const hooks = syncMigrationHooks(db, 'project');
    const crashing = {
      ...hooks,
      reinstallCapture: (d: DatabaseSync) => {
        hooks.reinstallCapture?.(d);
        throw new Error('crash after the re-baseline, before COMMIT');
      },
    };
    expect(() =>
      runBracketedMigrations(db, drizzle({ client: db }), [{ folder: lineage }], crashing),
    ).toThrow(/crash after the re-baseline/);
    expect(metaChash(db, 'uid-T1')).toBe(before);
    expect(db.prepare("SELECT title FROM tasks_tasks WHERE id = 'T1'").get()).toEqual({
      title: 'title T1',
    });

    runBracketedMigrations(
      db,
      drizzle({ client: db }),
      [{ folder: lineage }],
      syncMigrationHooks(db, 'project'),
    );
    expect(metaChash(db, 'uid-T1')).toBe(liveChash(db, 'uid-T1'));
    expect(metaChash(db, 'uid-T1')).not.toBe(before);
  });

  it('a crash after the migration commits finds the baseline already redone', async () => {
    const db = await store();
    addTask(db, 'T1');
    seal(db);
    const before = metaChash(db, 'uid-T1');
    const lineage = join(dir, 'extra');
    mkdirSync(join(lineage, '20991231000008_backfill'), { recursive: true });
    writeFileSync(
      join(lineage, '20991231000008_backfill', 'migration.sql'),
      'UPDATE `tasks_tasks` SET `title` = upper(`title`)',
    );
    const crashing = {
      ...syncMigrationHooks(db, 'project'),
      afterMigration: () => {
        throw new Error('crash after COMMIT');
      },
    };
    expect(() =>
      runBracketedMigrations(db, drizzle({ client: db }), [{ folder: lineage }], crashing),
    ).toThrow(/crash after COMMIT/);
    expect(metaChash(db, 'uid-T1')).not.toBe(before);
    expect(metaChash(db, 'uid-T1')).toBe(liveChash(db, 'uid-T1'));
  });

  it('a store that never sealed gets only the capture hooks', async () => {
    const handle = await openDualScopeDbAtPath('project', dbPath);
    const db = handle.db.$client as DatabaseSync;
    expect(syncMigrationHooks(db, 'project').beforeMigrations).toBeUndefined();
  });
});
