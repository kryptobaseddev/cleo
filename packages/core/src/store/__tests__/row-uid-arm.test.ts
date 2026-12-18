/**
 * Lazily created per-connection uid triggers (T15073): a ROLLBACK of the
 * transaction that created them never leaves later inserts without a uid,
 * and every trigger chain that can insert into an identity table arms them.
 *
 * @task T15073
 */

import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { armRowUidTriggers, registerRowUidFunction } from '../row-identity.js';
import { getDbPath } from '../sqlite.js';
import { createTestDb, seedTasks, type TestDbEnv } from './test-db-helper.js';

const INSERT_TASK =
  "INSERT INTO tasks_tasks (id, title, status, priority, type, created_at) VALUES (?, 'x', 'pending', 'medium', 'task', '2026-12-18T00:00:00Z')";

describe('lazily created uid triggers (T15073)', () => {
  let env: TestDbEnv;
  let db: DatabaseSync;

  beforeEach(async () => {
    env = await createTestDb();
    await seedTasks(env.accessor, [{ id: 'T001', title: 'Root', type: 'task' }]);
    // A new connection, as a new CLI process opens: armed, nothing created yet.
    db = new DatabaseSync(getDbPath(env.tempDir));
    registerRowUidFunction(db, 'project');
    armRowUidTriggers(db, 'project');
  });

  afterEach(async () => {
    db.close();
    await env.cleanup();
  });

  const uidTriggers = (): number =>
    (
      db
        .prepare(
          // Built so the statement text never names a uid trigger (that would create them).
          "SELECT count(*) AS n FROM temp.sqlite_master WHERE type = 'trigger' AND substr(name, 1, 12) = 'trg_' || 'row_uid_'",
        )
        .get() as { n: number }
    ).n;
  const uidOf = (id: string): string | null =>
    (db.prepare('SELECT uid FROM tasks_tasks WHERE id = ?').get(id) as { uid: string | null }).uid;

  it('a first identity insert inside a rolled-back transaction leaves later inserts with a uid', () => {
    expect(uidTriggers()).toBe(0);
    // BEGIN (deferred) is not caught up front: the triggers are created inside it.
    db.exec('BEGIN');
    db.prepare(INSERT_TASK).run('T900');
    expect(uidTriggers()).toBeGreaterThan(0);
    db.exec('ROLLBACK');
    expect(uidTriggers()).toBe(0);
    db.prepare(INSERT_TASK).run('T901');
    expect(uidOf('T901')).toBeTruthy();
  });

  it('a rollback inside a later transaction re-creates them on its next insert', () => {
    db.exec('BEGIN');
    db.prepare(INSERT_TASK).run('T900');
    db.exec('ROLLBACK');
    db.exec('BEGIN');
    db.prepare(INSERT_TASK).run('T901');
    db.exec('COMMIT');
    expect(uidOf('T901')).toBeTruthy();
  });

  it('BEGIN IMMEDIATE creates them before the transaction opens, so its ROLLBACK keeps them', () => {
    db.prepare('BEGIN IMMEDIATE').run();
    expect(uidTriggers()).toBeGreaterThan(0);
    db.prepare(INSERT_TASK).run('T900');
    db.exec('ROLLBACK');
    expect(uidTriggers()).toBeGreaterThan(0);
    db.prepare(INSERT_TASK).run('T901');
    expect(uidOf('T901')).toBeTruthy();
  });

  it('an UPDATE whose trigger chain updates a feeder table creates them', () => {
    // A chain of UPDATE, then UPDATE, then INSERT into an identity table.
    db.exec(`CREATE TABLE chain_head (id INTEGER PRIMARY KEY, n INTEGER);
      CREATE TABLE chain_mid (id INTEGER PRIMARY KEY, n INTEGER);
      INSERT INTO chain_head VALUES (1, 0); INSERT INTO chain_mid VALUES (1, 0);
      CREATE TRIGGER chain_mid_up AFTER UPDATE ON chain_mid BEGIN
        INSERT INTO tasks_tasks (id, title, status, priority, type, created_at)
        VALUES ('T950', 'chain', 'pending', 'medium', 'task', '2026-12-18T00:00:00Z');
      END;
      CREATE TRIGGER chain_head_up AFTER UPDATE ON chain_head BEGIN
        UPDATE chain_mid SET n = n + 1;
      END;`);
    const fresh = new DatabaseSync(getDbPath(env.tempDir));
    try {
      registerRowUidFunction(fresh, 'project');
      armRowUidTriggers(fresh, 'project');
      fresh.prepare('UPDATE chain_head SET n = 1').run();
      const row = fresh.prepare("SELECT uid FROM tasks_tasks WHERE id = 'T950'").get() as {
        uid: string | null;
      };
      expect(row.uid).toBeTruthy();
    } finally {
      fresh.close();
    }
  });
});
