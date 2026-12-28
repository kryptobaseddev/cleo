/**
 * The export of both synthetic stores into AKB files, their proof, and the rows
 * taken back from them (T16181). Synthetic stores in temporary folders only.
 *
 * @task T16181
 * @epic T14723
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { AkbSearchIndex } from '@cleocode/contracts/memory/akb-engine.js';
import type {
  MemoryAkbEntry,
  MemoryAkbPlan,
  MemoryAkbReport,
  MemoryCarriedRow,
} from '@cleocode/contracts/memory/akb-export.js';
import type { MemoryProofReport, MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import type { MemoryExportReport } from '@cleocode/contracts/memory/table-plan.js';
import { getDefaultCleoHome } from '@cleocode/paths';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { loadAkbEngine } from '../akb-engine.js';
import { exportMemoryToAkb, writeMemoryEntries } from '../akb-export.js';
import { AKB_RULES, MEMORY_AKB_SCHEMA, planAkbEntries } from '../akb-plan.js';
import { memoryReader, proveMemoryAkb, takeBackMemoryRows } from '../akb-proof.js';
import { exportMemoryTables, readRowLine } from '../export.js';
import { memoryTablePlan } from '../table-plan.js';
import { buildSyntheticStores, type SyntheticStores } from './synthetic-store.js';

/** Runs when the new file is written and read back, just before it is put in place. */
const during = vi.hoisted(() => ({ proof: (): void => {} }));

vi.mock('../akb-proof.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../akb-proof.js')>();
  return {
    ...original,
    proveMemoryAkb: async (...args: Parameters<typeof original.proveMemoryAkb>) => {
      during.proof();
      return original.proveMemoryAkb(...args);
    },
  };
});

const SCOPES = ['project', 'global'] as const;
const scopeOf = (scope: TableScope): MemoryStoreScope =>
  scope === 'global' ? { scope } : { scope, projectId: 'synthetic-one' };

let root: string;
let stores: SyntheticStores;
/** The pilot's folder of this test's own CLEO home. */
let pilot: string;

/** A copy of a synthetic store that a test may change. */
function copyOf(scope: TableScope, sql = ''): string {
  const path = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
  for (const suffix of ['', '-wal']) {
    const from = `${stores.paths[scope]}${suffix}`;
    if (existsSync(from)) copyFileSync(from, `${path}${suffix}`);
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
  return path;
}

const idOf = (scope: TableScope, name: string): string =>
  String(stores.named[scope].get(name)?.key['id']);

const exportTo = (file: string, scope: TableScope, storePath: string): Promise<MemoryAkbReport> =>
  exportMemoryToAkb({ backend: 'akb', storePath, scope: scopeOf(scope), file });

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'akb-memory-')));
  const dir = join(root, 'stores');
  mkdirSync(dir);
  stores = await buildSyntheticStores({ dir, seed: 11, rows: 60 });
}, 300_000);

beforeEach(() => {
  const home = mkdtempSync(join(root, 'home-'));
  vi.stubEnv('CLEO_HOME', home);
  pilot = join(home, 'akb-pilot');
});

afterEach(() => {
  during.proof = () => {};
  vi.unstubAllEnvs();
});

afterAll(() => {
  _resetDualScopeDbCache();
  rmSync(root, { recursive: true, force: true });
});

it.each(SCOPES)('the %s plan has a rule for every carried table, with its primary key', (scope) => {
  const db = new DatabaseSync(copyOf(scope));
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    const carried = tables
      .map(({ name }) => String(name))
      .filter((name) => memoryTablePlan(scope, name)?.home === 'carried');
    expect(carried.length).toBeGreaterThan(0);
    for (const table of carried) {
      const key = db
        .prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk')
        .all(table)
        .map(({ name }) => name);
      expect([table, AKB_RULES[table]?.key]).toEqual([table, key]);
    }
  } finally {
    db.close();
  }
});

it('has no rule for a table that the plan does not carry', () => {
  const carried = SCOPES.flatMap((scope) =>
    Object.keys(AKB_RULES).filter((table) => memoryTablePlan(scope, table)?.home === 'carried'),
  );
  expect([...new Set(carried)].sort()).toEqual(Object.keys(AKB_RULES).sort());
});

describe.each(SCOPES)('an export of the %s store', (scope) => {
  /** Cells that a careless copy would change. */
  const awkward = () => `
    UPDATE brain_learnings SET insight = CAST(x'61ff00e280a8' AS TEXT)
      WHERE id = '${idOf(scope, 'brain_learnings:current')}';
    UPDATE brain_learnings SET insight = 'a' || char(8232) || char(0) || '{{{x}} [unavailable'
      WHERE id = '${idOf(scope, 'brain_learnings:same-id')}';
    UPDATE brain_observations SET discovery_tokens = 9007199254740993, stability_score = 0.1
      WHERE id = '${idOf(scope, 'brain_observations:current')}';`;

  it('accounts for every row of every table and proves what it carried', async () => {
    const file = join(pilot, `${scope}.akb`);
    const store = copyOf(scope, awkward());
    const source = exportMemoryTables(store, scope);
    const report = await exportTo(file, scope, store);

    expect(report.proof).toMatchObject({ ok: true, missing: [], changed: [], extra: [] });
    expect(report.leftOut).toEqual(source.leftOut);
    expect(report.tables.map(({ table, rows }) => [table, rows])).toEqual(
      source.tables.map(({ table, rows }) => [table, rows]),
    );
    for (const { table, rows, carried, stays } of report.tables) {
      const kept = Object.values(stays).reduce((sum, count) => sum + count, 0);
      expect([table, carried + kept]).toEqual([table, rows]);
    }
    for (const { table, carried } of source.tables) {
      if (carried) expect(report.proof.tables[table]?.copyDigest).toBe(carried.digest);
    }
    const held: Record<string, number> = {};
    for (const { reason } of report.held) held[reason] = (held[reason] ?? 0) + 1;
    expect(held).toEqual({
      // One named private row of each kind, and one in ten of the sixty more.
      'belongs to one peer': 4 + 6,
      'repeats a row that is held back': 4 + 6,
      // Each of the sixty is tied to the one before it.
      'leads to a row that is held back': 2 * 6,
    });
    expect(readdirSync(pilot).sort()).toEqual([`${scope}.akb`, `${scope}.akb.index.json`]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }, 120_000);

  it('gives back every carried cell, so the tables can be rebuilt', async () => {
    const file = join(pilot, `${scope}.akb`);
    const path = copyOf(scope, awkward());
    const report = await exportTo(file, scope, path);
    const reader = await loadAkbEngine('akb').openStore(file);
    const byTable = new Map<string, MemoryCarriedRow[]>();
    try {
      for (const row of await takeBackMemoryRows(reader)) {
        byTable.set(row.table, [...(byTable.get(row.table) ?? []), row]);
      }
    } finally {
      await reader.close();
    }

    const db = new DatabaseSync(':memory:');
    try {
      db.prepare('ATTACH ? AS source').run(path);
      for (const { table, rows, carried } of report.tables) {
        const back = byTable.get(table) ?? [];
        expect([table, back.length]).toEqual([table, carried]);
        const columns = back[0]?.cells.map(({ column }) => `"${column}"`) ?? [];
        if (columns.length === 0) continue;
        // Without types, SQLite keeps each value as it is given.
        db.exec(`CREATE TABLE main."${table}" (${columns.join(', ')})`);
        for (const { cells } of back) {
          // Bytes go in as hex, so that empty text does not arrive as null.
          const places = cells.map(({ type }) => {
            if (type === 'text') return 'CAST(unhex(?) AS TEXT)';
            return type === 'blob' ? 'unhex(?)' : '?';
          });
          db.prepare(`INSERT INTO main."${table}" VALUES (${places.join(', ')})`).run(
            ...cells.map(({ value }) =>
              value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value,
            ),
          );
        }
        const exact = columns.map((c) => `typeof(${c}), quote(${c}), hex(${c})`).join(', ');
        const count = (sql: string) =>
          db.prepare(`SELECT count(*) AS n FROM (${sql})`).get()?.['n'];
        const [copy, source] = ['main', 'source'].map(
          (from) => `SELECT ${exact} FROM ${from}."${table}"`,
        );
        expect([table, count(`${copy} EXCEPT ${source}`)]).toEqual([table, 0]);
        expect([table, count(`${source} EXCEPT ${copy}`)]).toEqual([table, rows - carried]);
      }
    } finally {
      db.close();
    }
  }, 120_000);

  it('lets each caller find what they may read, with the saved index and without', async () => {
    const file = join(pilot, `${scope}.akb`);
    const word = 'quokkamarker';
    const [open, ours] = ['brain_decisions:current', 'brain_learnings:current'];
    await exportTo(
      file,
      scope,
      copyOf(
        scope,
        `UPDATE brain_decisions SET decision = '${word} one' WHERE id = '${idOf(scope, open)}';
         UPDATE brain_learnings SET insight = '${word} two' WHERE id = '${idOf(scope, ours)}';
         UPDATE brain_decisions SET decision = '${word} three'
           WHERE id = '${idOf(scope, 'brain_decisions:private')}';`,
      ),
    );
    const index: AkbSearchIndex = JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
    const reader = await loadAkbEngine('akb').openStore(file);
    try {
      const kinds = async (audience: 'internal' | 'personal', saved?: AkbSearchIndex) => {
        const caller = memoryReader(scopeOf(scope), audience);
        const hits = await reader.search(caller, word, { index: saved ?? null });
        return hits.map(({ kind }) => kind).sort();
      };
      expect(await kinds('internal')).toEqual(['memory_decision']);
      expect(await kinds('personal')).toEqual(['memory_decision', 'memory_learning']);
      expect(await kinds('personal', index)).toEqual(['memory_decision', 'memory_learning']);
    } finally {
      await reader.close();
    }
  }, 120_000);
});

describe('the proof', () => {
  interface Source {
    readonly report: MemoryExportReport;
    readonly rows: readonly MemoryCarriedRow[];
    readonly plan: MemoryAkbPlan;
  }

  function sourceOf(): Source {
    const rowsPath = join(mkdtempSync(join(root, 'rows-')), 'rows');
    const report = exportMemoryTables(copyOf('project'), 'project', { rowsPath });
    const lines = readFileSync(rowsPath, 'utf8').trimEnd().split('\n');
    const rows = lines.map(readRowLine);
    return { report, rows, plan: planAkbEntries(rows, scopeOf('project')) };
  }

  /** Write these entries, then prove the file against the true source. */
  async function prove(
    source: Source,
    entries: readonly MemoryAkbEntry[],
  ): Promise<MemoryProofReport> {
    const engine = loadAkbEngine('akb');
    const file = join(pilot, 'tampered.akb');
    const store = await engine.openForExport(file, { schema: MEMORY_AKB_SCHEMA });
    try {
      await writeMemoryEntries(engine, store, scopeOf('project'), entries);
    } finally {
      await store.close();
    }
    const reader = await engine.openStore(file);
    try {
      return await proveMemoryAkb(reader, scopeOf('project'), source);
    } finally {
      await reader.close();
    }
  }

  it('names a changed cell, a dropped tie, a missing row and a row opened to more', async () => {
    const source = sourceOf();
    const cell = { table: 'brain_decisions', key: [idOf('project', 'brain_decisions:current')] };
    const gone = { table: 'brain_patterns', key: [idOf('project', 'brain_patterns:crlf')] };
    const opened = { table: 'brain_learnings', key: [idOf('project', 'brain_learnings:crlf')] };
    const tie = source.plan.entries.find(({ row, data }) => {
      return row.table === 'brain_memory_links' && data['from'] !== undefined;
    });
    if (!tie) throw new Error('the synthetic store has no memory link that leads to a memory');

    // One cell of one source row, carried as if the snapshot had said so.
    const altered = planAkbEntries(
      source.rows.map((row) => {
        const id = row.cells.find(({ column }) => column === 'id')?.value;
        const named = id instanceof Uint8Array && Buffer.from(id).toString() === cell.key[0];
        if (row.table !== cell.table || !named) return row;
        const cells = row.cells.map((one) =>
          one.column === 'confidence' ? { ...one, value: Buffer.from('low') } : one,
        );
        return { ...row, cells };
      }),
      scopeOf('project'),
    );
    const is = (entry: MemoryAkbEntry, row: { table: string; key: string[] }): boolean =>
      entry.row.table === row.table && entry.id.join() === row.key.join();
    const entries = altered.entries
      // The nodes and ties of the missing row name it, and are left as they are.
      .filter((entry) => !is(entry, gone))
      .map((entry): MemoryAkbEntry => {
        if (is(entry, opened)) return { ...entry, audience: 'internal' };
        if (entry.key !== tie.key) return entry;
        const { from: _dropped, ...data } = entry.data;
        return { ...entry, data };
      });

    const proof = await prove(source, entries);
    expect(proof.ok).toBe(false);
    expect(proof.missing).toEqual([{ ...gone, reason: 'is not in the file' }]);
    expect(proof.extra).toEqual([]);
    expect(proof.changed).toHaveLength(3);
    expect(proof.changed).toEqual(
      expect.arrayContaining([
        { ...cell, reason: 'confidence was changed' },
        {
          ...opened,
          reason: 'is for internal readers, not personal ones; can be read by internal readers',
        },
        { table: tie.row.table, key: tie.id, reason: "the entry's from was changed" },
      ]),
    );
    const table = proof.tables['brain_decisions'];
    expect(table?.copyDigest).not.toBe(table?.sourceDigest);
  }, 120_000);

  it('names a row that should have been held back', async () => {
    const source = sourceOf();
    const [held] = source.plan.held;
    if (!held) throw new Error('the synthetic store holds no private row');
    const cells = held.row.cells.map((cell) =>
      cell.column === 'peer_id' ? { ...cell, value: Buffer.from('global') } : cell,
    );
    const leaked = planAkbEntries([{ ...held.row, cells }], scopeOf('project')).entries;
    const proof = await prove(source, [...source.plan.entries, ...leaked]);
    expect(proof).toMatchObject({ ok: false, missing: [], changed: [] });
    expect(proof.extra).toMatchObject([{ table: held.table }]);
  }, 120_000);
});

it('carries one row that replaced two hundred', async () => {
  const file = join(pilot, 'project.akb');
  const last = idOf('project', 'brain_observations:current');
  const store = copyOf(
    'project',
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
     INSERT INTO brain_observations (id, type, title, narrative, created_at, invalid_at, superseded_by)
     SELECT 'O-old-' || i, 'discovery', 'Synthetic', 'old note ' || i,
       '2025-12-01 00:00:00', '2026-02-01 00:00:00', '${last}' FROM n;`,
  );
  const report = await exportTo(file, 'project', store);
  expect(report.proof.ok).toBe(true);
  const reader = await loadAkbEngine('akb').openStore(file);
  try {
    const { tables } = await reader.dump();
    const byId = new Map(tables['akb_entry']?.map(({ id, key }) => [id, key]));
    const counts = new Map<unknown, number>();
    for (const { successor_id: id } of tables['akb_successor'] ?? []) {
      counts.set(byId.get(id), (counts.get(byId.get(id)) ?? 0) + 1);
    }
    expect(Math.max(...counts.values())).toBe(200);
  } finally {
    await reader.close();
  }
}, 120_000);

describe('the earlier file', () => {
  it('stays until the new one is proven, and when the export fails or was killed', async () => {
    const file = join(pilot, 'project.akb');
    const store = copyOf('project');
    await exportTo(file, 'project', store);
    const before = readFileSync(file);
    const listed = readdirSync(pilot);

    during.proof = () => {
      // A kill at any moment up to here leaves this.
      expect(existsSync(`${file}.partial`)).toBe(true);
      expect(readFileSync(file).equals(before)).toBe(true);
      throw new Error('stopped before the rename');
    };
    await expect(exportTo(file, 'project', store)).rejects.toThrow('stopped before the rename');
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(pilot)).toEqual(listed);

    during.proof = () => {};
    writeFileSync(`${file}.partial`, 'left by a killed export');
    await expect(exportTo(file, 'project', store)).rejects.toThrow(/partial already exists/);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readFileSync(`${file}.partial`, 'utf8')).toBe('left by a killed export');

    rmSync(`${file}.partial`);
    await exportTo(file, 'project', store);
    expect(readFileSync(file).equals(before)).toBe(false);
    expect(readdirSync(pilot)).toEqual(listed);
  }, 120_000);

  it('is not replaced when it is something else', async () => {
    const file = join(pilot, 'project.akb');
    mkdirSync(pilot);
    copyFileSync(copyOf('global'), file);
    const before = readFileSync(file);
    await expect(exportTo(file, 'project', copyOf('project'))).rejects.toThrow(/not an AKB store/);
    expect(readFileSync(file).equals(before)).toBe(true);
  });
});

describe('the pilot is refused', () => {
  it.each([undefined, 'sqlite'] as const)('when brain.backend is %s', async (backend) => {
    const [storePath, file] = [stores.paths.global, join(pilot, 'global.akb')];
    const asked = exportMemoryToAkb({ backend, storePath, scope: { scope: 'global' }, file });
    await expect(asked).rejects.toThrow(/pilot is off/);
    expect(existsSync(pilot)).toBe(false);
  });

  it('in the default CLEO home, and for a store that lies there', async () => {
    const file = join(pilot, 'global.akb');
    // Only the name is given: it is refused before anything is opened.
    const live = join(getDefaultCleoHome(), 'cleo.db');
    await expect(exportTo(file, 'global', live)).rejects.toThrow(/default CLEO home/);
    vi.stubEnv('CLEO_HOME', undefined);
    await expect(exportTo(file, 'global', stores.paths.global)).rejects.toThrow(
      /default CLEO home/,
    );
    expect(existsSync(pilot)).toBe(false);
  });
});
