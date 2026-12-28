/**
 * The read-only export of the AKB memory pilot, over synthetic stores only (T16117).
 *
 * @task T16117
 * @epic T14723
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspect } from 'node:util';
import type { TableScope } from '@cleocode/contracts';
import type {
  MemoryExportReport,
  MemoryTableDigest,
} from '@cleocode/contracts/memory/table-plan.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { exportMemoryTables } from '../export.js';
import { buildSyntheticStores, type SyntheticStores } from './synthetic-store.js';

/** Runs whenever the export looks at a row of the named table. */
const during = vi.hoisted(() => ({ table: '', run: (): void => {} }));

vi.mock('../table-plan.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../table-plan.js')>();
  const plans = new WeakMap<object, string>();
  return {
    ...original,
    memoryTablePlan: (scope: TableScope, table: string) => {
      const plan = original.memoryTablePlan(scope, table);
      if (plan) plans.set(plan, table);
      return plan;
    },
    memoryRowStays: (...[plan, row]: Parameters<typeof original.memoryRowStays>) => {
      if (plans.get(plan) === during.table) during.run();
      return original.memoryRowStays(plan, row);
    },
  };
});

const SCOPES = ['project', 'global'] as const;

let root: string;
let stores: SyntheticStores;

const emptyDir = (): string => mkdtempSync(join(root, 'case-'));

/** A copy of a synthetic store that a test may change. */
function copyOf(scope: TableScope): string {
  const path = join(emptyDir(), 'cleo.db');
  for (const suffix of ['', '-wal']) {
    const from = `${stores.paths[scope]}${suffix}`;
    if (existsSync(from)) copyFileSync(from, `${path}${suffix}`);
  }
  return path;
}

function change(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function tableOf(report: MemoryExportReport, name: string): MemoryTableDigest {
  const found = report.tables.find(({ table }) => table === name);
  if (!found) throw new Error(`${name} was not exported`);
  return found;
}

/** The tables whose count or digest differ, over all rows or over the carried ones. */
function changed(before: MemoryExportReport, after: MemoryExportReport): string[] {
  expect(after.tables.map(({ table }) => table)).toEqual(before.tables.map(({ table }) => table));
  return before.tables
    .filter((was) => JSON.stringify(tableOf(after, was.table)) !== JSON.stringify(was))
    .map(({ table }) => table);
}

/** The table again with its columns and rows in reverse, and no column types. */
function reversed(path: string, table: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    const names = (
      db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>
    ).map(({ name }) => `"${name}"`);
    const order = (): unknown[] =>
      db.prepare(`SELECT ${names.join(', ')} FROM "${table}"`).all();
    const before = order();
    const columns = [...names].reverse().join(', ');
    db.exec(`
      CREATE TEMP TABLE kept AS SELECT rowid AS n, * FROM "${table}";
      DROP TABLE "${table}";
      CREATE TABLE "${table}" (${columns});
      INSERT INTO "${table}" (${columns}) SELECT ${columns} FROM kept ORDER BY n DESC;
    `);
    // The control: the plain order really is another one.
    expect(order()).not.toEqual(before);
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'akb-export-'));
  const dir = join(root, 'stores');
  mkdirSync(dir);
  stores = await buildSyntheticStores({ dir, seed: 7, rows: 50 });
}, 300_000);

afterEach(() => {
  during.table = '';
  during.run = () => {};
});

afterAll(() => {
  _resetDualScopeDbCache();
  rmSync(root, { recursive: true, force: true });
});

describe('what is exported', () => {
  it.each(SCOPES)('%s: every table with its number of rows', (scope) => {
    const report = exportMemoryTables(stores.paths[scope], scope);
    const db = new DatabaseSync(stores.paths[scope], { readOnly: true });
    try {
      for (const { table, rows, digest } of report.tables) {
        const count = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get();
        expect({ n: rows }, table).toEqual({ ...count });
        expect(digest, table).toMatch(/^[0-9a-f]{64}$/);
      }
    } finally {
      db.close();
    }
    const covered = new Set([...report.tables, ...report.leftOut].map(({ table }) => table));
    const named = [...stores.named[scope].values()].map(({ table }) => table);
    expect(named.filter((table) => !covered.has(table))).toEqual([]);
  });

  it.each(SCOPES)('%s: says what it leaves out, tree_id being the only column', (scope) => {
    const { leftOut } = exportMemoryTables(stores.paths[scope], scope);
    expect(leftOut.filter(({ column }) => column !== undefined)).toEqual([
      {
        table: 'brain_observations',
        column: 'tree_id',
        reason: expect.stringContaining('derived brain_memory_trees'),
      },
    ]);
    expect(leftOut).toContainEqual({
      table: 'brain_memory_trees',
      reason: 'derived: rebuilt by buildSurprisalTree in memory/surprisal-tree',
    });
  });

  it.each(SCOPES)('%s: names a derived table the store does not have', (scope) => {
    const { leftOut } = exportMemoryTables(stores.paths[scope], scope);
    // No global store has the vector table; a project store lacks it without the extension.
    const absent = scope === 'global' ? ['brain_embeddings'] : stores.absent[scope];
    const named = leftOut.filter(({ reason }) => reason.startsWith('not in this store; derived'));
    expect(named.map(({ table }) => table)).toEqual(expect.arrayContaining([...absent]));
    expect(named.some(({ table }) => table === 'brain_embeddings')).toBe(absent.length > 0);
  });

  it('counts the learned edges, but not among the carried ones', () => {
    const path = copyOf('project');
    const before = exportMemoryTables(path, 'project');
    change(path, "UPDATE brain_page_edges SET weight = 0.9 WHERE edge_type = 'co_retrieved'");
    const after = exportMemoryTables(path, 'project');
    expect(changed(before, after)).toEqual(['brain_page_edges']);
    const [was, now] = [before, after].map((report) => tableOf(report, 'brain_page_edges'));
    expect(now?.carried).toEqual(was?.carried);
    expect(now?.digest).not.toBe(was?.digest);
    expect(was?.carried?.rows).toBeLessThan(was?.rows ?? 0);

    // A carried edge moves both digests.
    change(path, "UPDATE brain_page_edges SET weight = 0.123 WHERE edge_type = 'supersedes'");
    const later = tableOf(exportMemoryTables(path, 'project'), 'brain_page_edges');
    expect(later.digest).not.toBe(now?.digest);
    expect(later.carried?.digest).not.toBe(now?.carried?.digest);
    expect(later.carried?.rows).toBe(now?.carried?.rows);
    expect(tableOf(before, 'brain_transcript_events').carried).toBeNull();
  });

  it('names a table without a plan once it holds a row, and a planned one that is missing', () => {
    const path = copyOf('project');
    change(path, 'CREATE TABLE brain_invented (id TEXT)');
    expect(exportMemoryTables(path, 'project').leftOut).toContainEqual({
      table: 'brain_invented',
      reason: 'has no plan, and no rows',
    });
    change(path, "INSERT INTO brain_invented VALUES ('secret'); DROP TABLE brain_sticky_tags");
    let error: unknown;
    try {
      exportMemoryTables(path, 'project');
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toMatch(
      /brain_invented holds rows and has no plan; brain_sticky_tags is planned and missing/,
    );
    // Names only: no text of any row, in the message or beside it.
    expect(inspect(error, { depth: null, showHidden: true })).not.toContain('secret');
  });

  it('names a table without a plan that cannot be read', () => {
    const path = copyOf('project');
    change(path, 'CREATE VIRTUAL TABLE brain_invented USING fts5(x)');
    // The same length, so the file stays whole; no such module exists.
    const file = readFileSync(path, 'latin1');
    expect(file).toContain('brain_invented USING fts5(x)');
    const broken = file.replaceAll('invented USING fts5(x)', 'invented USING nope(x)');
    writeFileSync(path, broken, 'latin1');
    expect(() => exportMemoryTables(path, 'project')).toThrow(
      expect.objectContaining({
        message: expect.stringContaining('brain_invented cannot be read and has no plan'),
        cause: expect.objectContaining({ message: expect.stringContaining('nope') }),
      }),
    );
  });

  it('leaves out the statistics of ANALYZE by name', () => {
    const path = copyOf('project');
    const before = exportMemoryTables(path, 'project');
    change(path, 'ANALYZE brain_decisions');
    const after = exportMemoryTables(path, 'project');
    expect(after.leftOut.map(({ table }) => table)).toContain('sqlite_stat1');
    expect(changed(before, after)).toEqual([]);
  });
});

describe('the digest', () => {
  it('does not depend on the order of rows or columns', () => {
    const path = copyOf('project');
    const before = exportMemoryTables(path, 'project');
    reversed(path, 'brain_memory_links');
    expect(changed(before, exportMemoryTables(path, 'project'))).toEqual([]);
  });

  it('counts duplicate rows, in a table without a primary key', () => {
    const path = copyOf('project');
    reversed(path, 'brain_memory_links');
    const links = (): MemoryTableDigest =>
      tableOf(exportMemoryTables(path, 'project'), 'brain_memory_links');
    const copyOne = 'INSERT INTO brain_memory_links SELECT * FROM brain_memory_links LIMIT 1';
    const seen = [links()];
    for (let i = 0; i < 2; i++) {
      change(path, copyOne);
      seen.push(links());
    }
    const [first] = seen;
    expect(seen.map(({ rows }) => rows - (first?.rows ?? 0))).toEqual([0, 1, 2]);
    expect(new Set(seen.map(({ digest }) => digest)).size).toBe(3);
  });

  it('tells apart values that look alike', () => {
    const path = copyOf('project');
    // Without column types, SQLite keeps each value as it is written.
    reversed(path, 'brain_memory_links');
    const values = [
      'NULL',
      "''",
      "x''",
      '1',
      '1.0',
      "'1'",
      "x'31'",
      "'1.0'",
      '9007199254740992',
      '9007199254740993',
      // Two texts that both decode to the replacement character.
      "CAST(x'ff' AS TEXT)",
      "CAST(x'fe' AS TEXT)",
      "'a' || char(0)",
      "'a' || char(0) || 'b'",
    ];
    const digests = values.map((value) => {
      change(path, `UPDATE brain_memory_links SET task_id = ${value}`);
      return tableOf(exportMemoryTables(path, 'project'), 'brain_memory_links').digest;
    });
    expect(new Set(digests).size).toBe(values.length);
  });

  it.each(SCOPES)('%s: one change shows in its own table only', (scope) => {
    const cases: Array<[sql: string, tables: string[]]> = [
      [
        'UPDATE brain_decisions SET rationale = rationale || char(32) WHERE rowid = (SELECT min(rowid) FROM brain_decisions)',
        ['brain_decisions'],
      ],
      [
        "DELETE FROM brain_page_edges WHERE to_id = 'decision:D-does-not-exist'",
        ['brain_page_edges'],
      ],
      [
        "INSERT INTO brain_observations (id, type, title, narrative, created_at) VALUES ('O-new', 'discovery', 'New', 'new', '2026-01-02 00:00:00')",
        ['brain_observations'],
      ],
      ['PRAGMA foreign_keys = OFF; UPDATE brain_observations SET tree_id = 4242', []],
    ];
    for (const [sql, tables] of cases) {
      const path = copyOf(scope);
      const before = exportMemoryTables(path, scope);
      change(path, sql);
      const after = exportMemoryTables(path, scope);
      expect(changed(before, after), sql).toEqual(tables);
      for (const table of tables) {
        const digests = [before, after].map((report) => tableOf(report, table).carried?.digest);
        expect(new Set(digests).size, sql).toBe(2);
      }
    }
  });
});

describe('the source', () => {
  it('stays byte-identical, with committed rows still in the write-ahead log', () => {
    const path = copyOf('project');
    const before = exportMemoryTables(path, 'project');
    const writer = new DatabaseSync(path);
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec("UPDATE brain_sticky_notes SET content = 'only in the log'");
      const files = [path, `${path}-wal`];
      const bytes = files.map((file) => readFileSync(file));
      expect(bytes[1]?.length).toBeGreaterThan(0);

      const after = exportMemoryTables(path, 'project');
      expect(changed(before, after)).toEqual(['brain_sticky_notes']);
      files.forEach((file, i) => {
        expect(readFileSync(file).equals(bytes[i] ?? Buffer.alloc(0)), file).toBe(true);
      });
    } finally {
      writer.close();
    }
  });

  it('stays byte-identical when the export is its only connection', () => {
    const path = copyOf('project');
    const before = exportMemoryTables(path, 'project');
    const alone = join(emptyDir(), 'cleo.db');
    const files = [alone, `${alone}-wal`];
    const writer = new DatabaseSync(path);
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.exec("UPDATE brain_sticky_notes SET content = 'only in the log'");
      copyFileSync(path, alone);
      copyFileSync(`${path}-wal`, `${alone}-wal`);
    } finally {
      writer.close();
    }
    const bytes = files.map((file) => readFileSync(file));
    // The last connection to close moves the log into the store, unless it is read-only.
    const after = exportMemoryTables(alone, 'project');
    expect(changed(before, after)).toEqual(['brain_sticky_notes']);
    files.forEach((file, i) => {
      expect(readFileSync(file).equals(bytes[i] ?? Buffer.alloc(0)), file).toBe(true);
    });
  });

  it('is read as of one moment while another process commits', () => {
    const path = copyOf('project');
    const before = exportMemoryTables(path, 'project');
    // Both are read after brain_decisions, where the other process steps in.
    const sql =
      "BEGIN IMMEDIATE; UPDATE brain_sticky_notes SET content = 'late'; " +
      "UPDATE docs_manifest_entries SET title = 'late'; COMMIT";
    let commits = 0;
    during.table = 'brain_decisions';
    during.run = () => {
      if (commits > 0) return;
      const script =
        "const { DatabaseSync } = require('node:sqlite');" +
        'const db = new DatabaseSync(process.argv[1]); db.exec(process.argv[2]); db.close();';
      const child = spawnSync(process.execPath, ['-e', script, path, sql], { encoding: 'utf8' });
      expect(child.status, child.stderr).toBe(0);
      commits++;
    };
    const meanwhile = exportMemoryTables(path, 'project');
    expect(commits).toBe(1);
    expect(changed(before, meanwhile)).toEqual([]);
    expect(changed(before, exportMemoryTables(path, 'project'))).toEqual([
      'brain_sticky_notes',
      'docs_manifest_entries',
    ]);
  });
});

describe('the rows file', () => {
  it('holds the carried rows only, for its owner only', () => {
    const rowsPath = join(emptyDir(), 'rows.jsonl');
    const report = exportMemoryTables(stores.paths.project, 'project', { rowsPath });
    expect(readdirSync(dirname(rowsPath))).toEqual(['rows.jsonl']);
    if (process.platform !== 'win32') expect(statSync(rowsPath).mode & 0o777).toBe(0o600);
    const lines = readFileSync(rowsPath, 'utf8').trimEnd().split('\n');
    const rows = lines.map(
      (line) =>
        JSON.parse(line) as { table: string; cells: Record<string, [string, string] | null> },
    );
    for (const { table, carried } of report.tables) {
      expect(rows.filter((row) => row.table === table).length, table).toBe(carried?.rows ?? 0);
    }
    const note = stores.named.project.get('brain_sticky_notes:current')?.inserted;
    expect(rows.map(({ cells }) => cells['content'])).toContainEqual(['text', note?.['content']]);
  });

  it('is refused in a git repository and over another file, and removed on failure', () => {
    const repository = emptyDir();
    mkdirSync(join(repository, '.git'));
    mkdirSync(join(repository, 'inner'));
    const run = (rowsPath: string) => () =>
      exportMemoryTables(stores.paths.project, 'project', { rowsPath });
    expect(run(join(repository, 'inner', 'rows.jsonl'))).toThrow(/git repository/);
    expect(readdirSync(join(repository, 'inner'))).toEqual([]);

    for (const name of ['rows.jsonl', 'rows.jsonl.partial']) {
      const taken = join(emptyDir(), name);
      writeFileSync(taken, 'mine');
      const rowsPath = join(dirname(taken), 'rows.jsonl');
      // The store does not exist either: the file is refused before it is opened.
      const early = () => exportMemoryTables(join(root, 'no-store.db'), 'project', { rowsPath });
      expect(early).toThrow(`${name} already exists. Remove it if no export is running.`);
      expect(readFileSync(taken, 'utf8')).toBe('mine');
      expect(readdirSync(dirname(taken))).toEqual([name]);
    }

    const dir = emptyDir();
    during.table = 'brain_decisions';
    during.run = () => {
      throw new Error('stopped');
    };
    expect(run(join(dir, 'rows.jsonl'))).toThrow('stopped');
    expect(readdirSync(dir)).toEqual([]);
  });
});
