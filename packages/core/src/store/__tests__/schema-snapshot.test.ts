/**
 * T15076: schema questions inside a store open pass are answered from one
 * snapshot, and the snapshot never answers stale after a schema change on the
 * same connection.
 */

import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  schemaObjectExists,
  schemaObjectSql,
  tableColumns,
  withSchemaSnapshot,
} from '../sqlite-native.js';

const open: DatabaseSync[] = [];

/** A fresh in-memory store with one table, counting statements prepared on it. */
function store(): { db: DatabaseSync; prepared: string[] } {
  const db = new DatabaseSync(':memory:');
  open.push(db);
  db.exec('CREATE TABLE a (id TEXT PRIMARY KEY, x TEXT)');
  const prepared: string[] = [];
  const prepare = db.prepare;
  db.prepare = ((sql: string) => {
    prepared.push(sql);
    return prepare.call(db, sql);
  }) as DatabaseSync['prepare'];
  return { db, prepared };
}

afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

describe('withSchemaSnapshot (T15076)', () => {
  it('answers repeated questions from one sqlite_master read and one column read', () => {
    const { db, prepared } = store();
    withSchemaSnapshot(db, () => {
      for (let i = 0; i < 50; i++) {
        expect(schemaObjectExists(db, 'table', 'a')).toBe(true);
        expect(schemaObjectExists(db, 'table', 'missing')).toBe(false);
        expect(tableColumns(db, 'a').map((c) => c.name)).toEqual(['id', 'x']);
        expect(tableColumns(db, 'missing')).toEqual([]);
      }
    });
    expect(prepared).toHaveLength(2);
  });

  it('queries directly outside a scope and restores the handle after it', () => {
    const { db, prepared } = store();
    expect(schemaObjectExists(db, 'table', 'a')).toBe(true);
    expect(schemaObjectExists(db, 'table', 'a')).toBe(true);
    expect(prepared).toHaveLength(2);
    withSchemaSnapshot(db, () => schemaObjectExists(db, 'table', 'a'));
    expect(Object.hasOwn(db, 'exec')).toBe(false);
  });

  it('keeps a wrapper installed on the handle during the scope (T15126)', () => {
    const { db } = store();
    const before = db.prepare;
    const seen: string[] = [];
    let armed: DatabaseSync['prepare'] | undefined;
    withSchemaSnapshot(db, () => {
      // As armRowUidTriggers does when the open pass arms the uid triggers.
      armed = ((sql: string) => {
        seen.push(sql);
        return DatabaseSync.prototype.prepare.call(db, sql);
      }) as DatabaseSync['prepare'];
      db.prepare = armed;
    });
    expect(db.prepare).toBe(armed);
    expect(db.prepare).not.toBe(before);
    db.prepare('SELECT 1').get();
    expect(seen).toEqual(['SELECT 1']);
  });

  it('re-reads after DDL run through exec, but not after TEMP DDL', () => {
    const { db, prepared } = store();
    withSchemaSnapshot(db, () => {
      expect(schemaObjectExists(db, 'index', 'ix_a_x')).toBe(false);
      expect(tableColumns(db, 'a').map((c) => c.name)).toEqual(['id', 'x']);
      db.exec('CREATE INDEX ix_a_x ON a (x); ALTER TABLE a ADD COLUMN y TEXT');
      expect(schemaObjectExists(db, 'index', 'ix_a_x')).toBe(true);
      expect(tableColumns(db, 'a').map((c) => c.name)).toEqual(['id', 'x', 'y']);
      const reads = prepared.length;
      db.exec('CREATE TEMP TRIGGER t_a AFTER INSERT ON main.a BEGIN SELECT 1; END');
      expect(schemaObjectExists(db, 'table', 'a')).toBe(true);
      expect(prepared).toHaveLength(reads);
    });
  });

  it('keeps the snapshot across CREATE … IF NOT EXISTS of an object it holds', () => {
    const { db, prepared } = store();
    db.exec('CREATE INDEX ix_a_x ON a (x)');
    withSchemaSnapshot(db, () => {
      expect(schemaObjectExists(db, 'table', 'a')).toBe(true);
      const reads = prepared.length;
      db.exec(
        'CREATE TABLE IF NOT EXISTS a (id TEXT); CREATE INDEX IF NOT EXISTS "ix_a_x" ON a (x)',
      );
      expect(schemaObjectExists(db, 'index', 'ix_a_x')).toBe(true);
      expect(prepared).toHaveLength(reads);
      db.exec('CREATE TABLE IF NOT EXISTS b (id TEXT)');
      expect(schemaObjectExists(db, 'table', 'b')).toBe(true);
    });
  });

  it('re-reads only trigger names after trigger-only DDL', () => {
    const { db, prepared } = store();
    withSchemaSnapshot(db, () => {
      expect(tableColumns(db, 'a').map((c) => c.name)).toEqual(['id', 'x']);
      expect(schemaObjectExists(db, 'trigger', 't_a')).toBe(false);
      db.exec('CREATE TRIGGER t_a AFTER INSERT ON a BEGIN SELECT 1; END');
      const reads = prepared.length;
      expect(tableColumns(db, 'a').map((c) => c.name)).toEqual(['id', 'x']);
      expect(prepared).toHaveLength(reads);
      expect(schemaObjectExists(db, 'trigger', 't_a')).toBe(true);
      expect(schemaObjectSql(db, 'trigger', 't_a')).toContain('AFTER INSERT ON a');
      db.exec('DROP TRIGGER t_a');
      expect(schemaObjectExists(db, 'trigger', 't_a')).toBe(false);
    });
  });

  it('never keeps a schema change a ROLLBACK undid', () => {
    const { db } = store();
    withSchemaSnapshot(db, () => {
      db.exec('BEGIN');
      db.exec('CREATE TABLE b (id TEXT)');
      expect(schemaObjectExists(db, 'table', 'b')).toBe(true);
      db.exec('ROLLBACK');
      expect(schemaObjectExists(db, 'table', 'b')).toBe(false);
    });
  });

  it('answers directly for the rest of the scope once DDL is prepared', () => {
    const { db } = store();
    withSchemaSnapshot(db, () => {
      expect(schemaObjectExists(db, 'table', 'c')).toBe(false);
      const create = db.prepare('CREATE TABLE c (id TEXT)');
      create.run();
      expect(schemaObjectExists(db, 'table', 'c')).toBe(true);
      expect(tableColumns(db, 'c').map((col) => col.name)).toEqual(['id']);
    });
  });

  it('does not treat a query that mentions DDL words as a schema change', () => {
    const { db, prepared } = store();
    withSchemaSnapshot(db, () => {
      expect(schemaObjectExists(db, 'table', 'a')).toBe(true);
      db.prepare("SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE TABLE%'").all();
      const reads = prepared.length;
      expect(schemaObjectExists(db, 'table', 'a')).toBe(true);
      expect(prepared).toHaveLength(reads);
    });
  });

  it('reads virtual table columns on their own and keeps trigger SQL', () => {
    const { db } = store();
    db.exec('CREATE VIRTUAL TABLE f USING fts5(title, body)');
    db.exec('CREATE TRIGGER t_a AFTER INSERT ON a BEGIN SELECT 1; END');
    withSchemaSnapshot(db, () => {
      expect(tableColumns(db, 'f').map((c) => c.name)).toEqual(['title', 'body']);
      expect(schemaObjectSql(db, 'trigger', 't_a')).toContain('AFTER INSERT ON a');
    });
  });

  it('keeps the scope open until an async pass settles', async () => {
    const { db, prepared } = store();
    await withSchemaSnapshot(db, async () => {
      schemaObjectExists(db, 'table', 'a');
      await Promise.resolve();
      schemaObjectExists(db, 'table', 'a');
    });
    expect(prepared).toHaveLength(1);
    expect(Object.hasOwn(db, 'prepare')).toBe(true); // the test's own counter
    expect(schemaObjectExists(db, 'table', 'a')).toBe(true);
    expect(prepared).toHaveLength(2);
  });
});
