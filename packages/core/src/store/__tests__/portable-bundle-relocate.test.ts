/**
 * Frozen legacy docs are immutable history during staged relocation (T15145).
 * These isolated SQLite fixtures use the production docs collapse and guards;
 * they do not identify the failing phase of any real cloud checkpoint.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType, StatementSync } from 'node:sqlite';
import type { PortableRelocationReport } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relocateDatabase } from '../portable-bundle-relocate.js';
import {
  collapseTwinTables,
  DOCS_FROZEN_BY_KEY,
  docsFrozenMessage,
  frozenDocsTables,
  setFreezeBuildForTests,
} from '../twin-collapse.js';

const require = createRequire(import.meta.url);
const { DatabaseSync, StatementSync: StatementSyncClass } = require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof DatabaseSyncType>) => DatabaseSyncType;
  StatementSync: { prototype: StatementSync };
};

const FROM = '/A/root';
const TO = '/B/here';
const VERSION = '2026.9.24';
const ROWIDS = [-5n, ...Array.from({ length: 160 }, (_, i) => BigInt(i + 1)), 2n ** 62n];
let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-frozen-relocate-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  setFreezeBuildForTests(undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function attachmentJson(root: string, padding = 0): string {
  return JSON.stringify({
    path: `${root}/captured.pdf`,
    nested: [{ filePath: `${root}/evidence.txt`, evidence: 'é\u0000original' }],
    padding: 'x'.repeat(padding),
  });
}

/** Minimal union-shaped docs schema, frozen by the real collapse before closing. */
function docsFixture(
  version: string | null = VERSION,
  rowids: readonly bigint[] = [1n],
  padding = 0,
  freeze = true,
): string {
  const file = path.join(tmp, '.cleo', 'cleo.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE ordinary (id TEXT PRIMARY KEY, file_path TEXT);
      INSERT INTO ordinary VALUES ('work', '${FROM}/work.ts');
      CREATE TABLE tasks_schema_meta (key TEXT PRIMARY KEY, value TEXT);
    `);
    for (const prefix of ['', 'docs_']) {
      db.exec(`
        CREATE TABLE ${prefix}attachments (
          id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, slug TEXT,
          attachment_json TEXT NOT NULL, ref_count INTEGER NOT NULL DEFAULT 0,
          supersedes TEXT, superseded_by TEXT, lifecycle_status TEXT
        );
        CREATE TABLE ${prefix}attachment_refs (
          attachment_id TEXT NOT NULL REFERENCES ${prefix}attachments(id) ON DELETE CASCADE,
          owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, attached_at TEXT NOT NULL,
          PRIMARY KEY (attachment_id, owner_type, owner_id)
        );
      `);
    }
    const doc = db.prepare(
      'INSERT INTO attachments (rowid, id, sha256, attachment_json, ref_count) VALUES (?, ?, ?, ?, 1)',
    );
    const ref = db.prepare(
      "INSERT INTO attachment_refs VALUES (?, 'task', ?, '2026-12-18T00:00:00Z')",
    );
    doc.setReadBigInts(true);
    for (const rid of rowids) {
      doc.run(rid, `doc-${rid}`, `fixture-${rid}`, attachmentJson(FROM, padding));
      ref.run(`doc-${rid}`, `T${rid}`);
    }
    if (freeze) {
      setFreezeBuildForTests({ published: version !== null, version: version ?? VERSION });
      expect(collapseTwinTables(db, file).find((r) => r.table === 'attachments')?.status).toBe(
        'initial',
      );
      expect(frozenDocsTables(db)).toEqual(['attachments', 'attachment_refs']);
    } else {
      db.exec(`
        INSERT INTO docs_attachments SELECT * FROM attachments;
        INSERT INTO docs_attachment_refs SELECT * FROM attachment_refs;
      `);
    }
  } finally {
    db.close();
  }
  // Recognition must honor the snapshot, without upgrading its guard SQL.
  setFreezeBuildForTests({ published: true, version: '2026.12.12' });
  return file;
}

function report(): PortableRelocationReport {
  return {
    fromRoot: FROM,
    toRoot: TO,
    rewritten: [],
    leftUnderOldRoot: [],
    leftOutsideRoot: [],
    rewrittenTargetMissing: [],
  };
}

/** Hash every frozen cell, including the JSON's stored bytes, after a fresh open. */
function frozenState(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = ['attachments', 'attachment_refs'].map((table) => {
      const hash = createHash('sha256');
      const bytes =
        table === 'attachments' ? ', hex(CAST(attachment_json AS BLOB)) AS json_bytes' : '';
      for (const row of db
        .prepare(`SELECT CAST(rowid AS TEXT) AS rid, *${bytes} FROM ${table} ORDER BY rowid`)
        .iterate()) {
        hash.update(JSON.stringify(row));
      }
      return hash.digest('hex');
    });
    return {
      rows,
      guards: db
        .prepare(
          "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 't12535_%' ORDER BY name",
        )
        .all(),
      metadata: db.prepare('SELECT key, value FROM tasks_schema_meta ORDER BY key').all(),
    };
  } finally {
    db.close();
  }
}

describe('frozen docs relocation', () => {
  it('preserves frozen row bytes and guard SQL after reopen while relocating live twins', () => {
    const file = docsFixture();
    const before = frozenState(file);
    expect(before.guards).toHaveLength(12);
    const out = report();
    relocateDatabase(file, 'cleo.db', FROM, TO, out);
    expect(frozenState(file)).toEqual(before);
    expect(out.leftUnderOldRoot).toContainEqual({
      location: 'cleo.db:attachments.attachment_json',
      count: 1,
      example: attachmentJson(FROM).slice(0, 160),
    });
    const reopened = new DatabaseSync(file);
    try {
      reopened.exec('PRAGMA foreign_keys = ON');
      expect(reopened.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
      expect(
        reopened.prepare('SELECT attachment_json FROM docs_attachments').get()?.attachment_json,
      ).toBe(attachmentJson(TO));
      expect(reopened.prepare('SELECT file_path FROM ordinary').get()?.file_path).toBe(
        `${TO}/work.ts`,
      );
      for (const sql of [
        "INSERT INTO attachments (id, sha256, attachment_json) VALUES ('new', 'new', '{}')",
        "UPDATE attachments SET attachment_json = '{}'",
        'DELETE FROM attachments',
        "INSERT INTO attachment_refs VALUES ('doc-1', 'task', 'new', 'now')",
        "UPDATE attachment_refs SET attached_at = 'later'",
        'DELETE FROM attachment_refs',
      ]) {
        expect(() => reopened.exec(sql)).toThrow(docsFrozenMessage(VERSION));
      }
    } finally {
      reopened.close();
    }
    expect(frozenState(file)).toEqual(before);
    expect(out.rewritten).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ location: 'cleo.db:docs_attachments.attachment_json', count: 1 }),
        expect.objectContaining({ location: 'cleo.db:ordinary.file_path', count: 1 }),
      ]),
    );
  });

  it('recognizes canonical unversioned guards without upgrading them for a published receiver', () => {
    const file = docsFixture(null);
    const before = frozenState(file);
    relocateDatabase(file, 'cleo.db', FROM, TO, report());
    expect(frozenState(file)).toEqual(before);
    expect(before.metadata.some((row) => row.key === DOCS_FROZEN_BY_KEY)).toBe(false);
    const freezes = before.guards.filter((row) => String(row.name).startsWith('t12535_freeze_'));
    expect(freezes).toHaveLength(6);
    expect(freezes.every((row) => String(row.sql).includes(docsFrozenMessage(null)))).toBe(true);
  });

  it.each([
    'missing-freeze',
    'freeze-body',
    'tracking-body',
    'version-mismatch',
  ])('refuses %s before any ordinary or frozen relocation writes', (kind) => {
    const file = docsFixture();
    const db = new DatabaseSync(file);
    try {
      if (kind === 'version-mismatch') {
        db.prepare('UPDATE tasks_schema_meta SET value = ? WHERE key = ?').run(
          '2026.12.11',
          DOCS_FROZEN_BY_KEY,
        );
      } else {
        const name =
          kind === 'tracking-body'
            ? 't12535_track_attachments_update'
            : 't12535_freeze_attachments_delete';
        const original = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name)?.sql;
        if (typeof original !== 'string') throw new Error('fixture guard missing');
        db.exec(`DROP TRIGGER ${name}`);
        if (kind === 'freeze-body') db.exec(original.replace(' BEGIN ', ' BEGIN SELECT 1; '));
        if (kind === 'tracking-body')
          db.exec(`CREATE TRIGGER ${name} AFTER UPDATE ON attachments BEGIN SELECT 1; END`);
      }
    } finally {
      db.close();
    }
    const before = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const out = report();
    expect(() => relocateDatabase(file, 'cleo.db', FROM, TO, out)).toThrow(
      'ambiguous frozen docs guards',
    );
    expect(createHash('sha256').update(fs.readFileSync(file)).digest('hex')).toBe(before);
    expect(out).toEqual(report());
  });

  it('relocates genuinely unfrozen bare docs instead of exempting their names', () => {
    const file = docsFixture(VERSION, [1n], 0, false);
    relocateDatabase(file, 'cleo.db', FROM, TO, report());
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      expect(frozenDocsTables(db)).toEqual([]);
      for (const table of ['attachments', 'docs_attachments']) {
        expect(db.prepare(`SELECT attachment_json FROM ${table}`).get()?.attachment_json).toBe(
          attachmentJson(TO),
        );
      }
    } finally {
      db.close();
    }
  });

  it('projects frozen JSON to 160 characters in bounded pages across negative and bigint rowids', () => {
    const file = docsFixture(VERSION, ROWIDS, 64 * 1024);
    const before = frozenState(file);
    const readCounts: number[] = [];
    const readSql: string[] = [];
    let largestRead = 0;
    const originalAll = StatementSyncClass.prototype.all;
    const all = vi.spyOn(StatementSyncClass.prototype, 'all').mockImplementation(function (
      this: StatementSync,
      ...params
    ) {
      // Read sourceSQL while the statement is alive; relocation closes the DB.
      const sql = this.sourceSQL;
      const rows = originalAll.apply(this, params);
      if (sql.includes('FROM "attachments"') && rows.length > 0) {
        readCounts.push(rows.length);
        readSql.push(sql);
        const bytes = rows.reduce(
          (total, row) =>
            total +
            Object.values(row).reduce<number>(
              (n, value) =>
                n +
                (typeof value === 'string'
                  ? Buffer.byteLength(value)
                  : value instanceof Uint8Array
                    ? value.byteLength
                    : 0),
              0,
            ),
          0,
        );
        largestRead = Math.max(largestRead, bytes);
      }
      return rows;
    });
    const out = report();
    try {
      relocateDatabase(file, 'cleo.db', FROM, TO, out);
      expect(readCounts).toEqual([128, ROWIDS.length - 128]);
      expect(largestRead).toBeLessThan(256 * 1024);
      for (const sql of readSql) {
        expect(sql).toContain('substr("attachment_json", 1, 160)');
        expect(sql).toContain('ORDER BY rowid LIMIT 128');
      }
    } finally {
      all.mockRestore();
    }
    expect(frozenState(file)).toEqual(before);
    expect(out.leftUnderOldRoot).toContainEqual({
      location: 'cleo.db:attachments.attachment_json',
      count: ROWIDS.length,
      example: attachmentJson(FROM, 64 * 1024).slice(0, 160),
    });
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        db
          .prepare('SELECT count(*) AS n FROM docs_attachments WHERE attachment_json = ?')
          .get(attachmentJson(TO, 64 * 1024))?.n,
      ).toBe(ROWIDS.length);
    } finally {
      db.close();
    }
  });

  it('propagates unrelated write guards and leaves the aborted row and frozen data intact', () => {
    const file = docsFixture();
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TRIGGER ordinary_guard BEFORE UPDATE ON ordinary BEGIN SELECT RAISE(ABORT, 'fixture write refused'); END",
    );
    db.close();
    const before = frozenState(file);
    expect(() => relocateDatabase(file, 'cleo.db', FROM, TO, report())).toThrow(
      'fixture write refused',
    );
    expect(frozenState(file)).toEqual(before);
    const reopened = new DatabaseSync(file, { readOnly: true });
    try {
      expect(reopened.prepare('SELECT file_path FROM ordinary').get()?.file_path).toBe(
        `${FROM}/work.ts`,
      );
    } finally {
      reopened.close();
    }
  });
});
