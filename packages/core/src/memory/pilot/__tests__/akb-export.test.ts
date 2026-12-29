/**
 * The export of both synthetic stores into AKB files, their proof, and the rows
 * taken back from them (T16181). Synthetic stores in temporary folders only.
 *
 * @task T16181
 * @epic T14723
 */

import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type {
  AkbImportRecord,
  AkbPilotEngine,
  AkbReader,
  AkbSearchIndex,
} from '@cleocode/contracts/memory/akb-engine.js';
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
import { mintedRowUid } from '../../../store/row-identity.js';
import { loadAkbEngine } from '../akb-engine.js';
import { exportMemoryToAkb, writeMemoryEntries } from '../akb-export.js';
import { AKB_RULES, MEMORY_AKB_SCHEMA, memorySpace, planAkbEntries } from '../akb-plan.js';
import { memoryOrigin, memoryReader, proveMemoryAkb, takeBackMemoryRows } from '../akb-proof.js';
import { exportMemoryTables } from '../export.js';
import { memoryTablePlan } from '../table-plan.js';
import { alterRows, readAll, type Tables } from './altered-reader.js';
import { bundleChild } from './bundle-child.js';
import {
  buildSyntheticStores,
  SYNTHETIC_EPOCH_MS,
  type SyntheticStores,
} from './synthetic-store.js';

/** What a test does while a file is written, and when it is read back, just before it is put in place. */
const during = vi.hoisted(() => ({
  proof: (): void => {},
  /** The records that the engine really writes for one that it is given. */
  write: (record: AkbImportRecord): AkbImportRecord[] => [record],
}));

/** An engine that may lose or change a record, and says that it wrote them all. */
vi.mock('../akb-engine.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../akb-engine.js')>();
  return {
    ...original,
    loadAkbEngine: (backend: string | undefined): AkbPilotEngine => {
      const engine = original.loadAkbEngine(backend);
      return {
        ...engine,
        importRecords: async (store, actor, batch, records, opts) => {
          const written = records.flatMap((record) => during.write(record));
          const done = await engine.importRecords(store, actor, batch, written, opts);
          const { results } = done;
          const lost = records.slice(written.length).flatMap(() => results?.slice(0, 1) ?? []);
          return { ...done, results: results && [...results, ...lost] };
        },
      };
    },
  };
});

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
const DEVICE = '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607';
const OTHER_DEVICE = '9b8a7c6d-1e2f-4a3b-9c4d-5e6f708192a3';
const scopeOf = (scope: TableScope): MemoryStoreScope =>
  scope === 'global' ? { scope } : { scope, projectId: 'synthetic-one' };

let root: string;
let stores: SyntheticStores;
/** The pilot's folder of this test's own CLEO home. */
let pilot: string;

/** A copy of a synthetic store that a test may change. */
function copyOf(scope: TableScope, sql = '', original = stores.paths[scope]): string {
  const path = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
  for (const suffix of ['', '-wal']) {
    const from = `${original}${suffix}`;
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

const exportTo = (
  file: string,
  scope: TableScope,
  storePath: string,
  device = DEVICE,
): Promise<MemoryAkbReport> =>
  exportMemoryToAkb({ backend: 'akb', storePath, scope: scopeOf(scope), file, device });

interface Source {
  readonly origin?: MemoryAkbReport['origin'];
  readonly report: MemoryExportReport;
  readonly rows: readonly MemoryCarriedRow[];
  readonly plan: MemoryAkbPlan;
}

function sourceOf(store: string, scope: TableScope = 'project'): Source {
  const rows: MemoryCarriedRow[] = [];
  const report = exportMemoryTables(store, scope, (row) => rows.push(row));
  return { report, rows, plan: planAkbEntries(rows, scopeOf(scope)) };
}

/** Compare a file with the supplied snapshot in that snapshot's scope. */
async function proveFile(
  file: string,
  source: Source,
  meddle: (reader: AkbReader) => unknown = () => {},
): Promise<MemoryProofReport> {
  const reader = await loadAkbEngine('akb').openStore(file);
  try {
    await meddle(reader);
    return await proveMemoryAkb(reader, scopeOf(source.report.scope), source);
  } finally {
    await reader.close();
  }
}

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
  during.write = (record) => [record];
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

  it('detects swapped exports of two offline copies without choosing a winner (T16247)', async () => {
    const table = 'brain_decisions';
    const shared = idOf(scope, 'brain_decisions:current');
    const uid = mintedRowUid(scope, table, [shared], SYNTHETIC_EPOCH_MS);
    const base = copyOf(scope, `UPDATE brain_decisions SET uid = '${uid}' WHERE id = '${shared}'`);
    const link = ['decision', shared, 'T1', 'applies_to'];
    const digest = (path: string) => hash('sha256', readFileSync(path));

    // Both edit the same decision and independently allocate D003 after D001 and D002.
    const device = async (name: string, confidence: string, revision: string, sql = '') => {
      const born = mintedRowUid(scope, table, ['D003'], revision);
      const path = copyOf(
        scope,
        `
        UPDATE brain_decisions SET confidence = '${confidence}', updated_at = '${revision}'
          WHERE id = '${shared}' AND uid = '${uid}';
        INSERT INTO brain_decisions (id, uid, type, decision, rationale, confidence, created_at, valid_at)
          VALUES ('D003', '${born}', 'technical', 'synthetic', 'synthetic', 'high', '${revision}', '${revision}');
        ${sql}`,
        base,
      );
      const file = join(pilot, `${name}.akb`);
      const before = digest(path);
      const snapshot = sourceOf(path, scope);
      const origin = memoryOrigin(scopeOf(scope), name, snapshot.report);
      const source = { ...snapshot, origin };
      const report = await exportTo(file, scope, path, name);
      expect(report).toMatchObject({ scope, origin, indexed: true, proof: { ok: true } });
      return { path, source, before, file, exported: digest(file) };
    };
    const a = await device(DEVICE, 'low', '2026-01-02T00:00:00Z');
    const b = await device(
      OTHER_DEVICE,
      'medium',
      '2026-01-03T00:00:00Z',
      `
      DELETE FROM brain_memory_links WHERE memory_type = 'decision' AND memory_id = '${shared}'
        AND task_id = 'T1' AND link_type = 'applies_to';
      UPDATE brain_decisions SET peer_scope = 'team' WHERE id = 'D002';`,
    );

    // Identical cells pass even at a different path. A newer edit makes the old file stale.
    const equal = copyOf(scope, '', a.path);
    expect((await proveFile(a.file, sourceOf(equal, scope))).ok).toBe(true);
    const newer = copyOf(
      scope,
      `UPDATE brain_decisions SET updated_at = '2026-01-04T00:00:00Z'
      WHERE id = '${shared}'`,
      equal,
    );
    expect(await proveFile(a.file, sourceOf(newer, scope))).toMatchObject({
      ok: false,
      changed: [
        {
          table: 'akb_changeset',
          key: [],
          reason: expect.stringContaining('do not name the origin'),
        },
        { table, key: [shared], reason: 'updated_at was changed' },
      ],
    });

    const swapped = await proveFile(b.file, a.source);
    const reverse = await proveFile(a.file, b.source);
    for (const [proof, access] of [
      [swapped, 'cannot be read by internal readers'],
      [reverse, 'can be read by personal readers'],
    ] as const) {
      expect(proof.ok).toBe(false);
      expect(proof.tables[table]?.copyDigest).not.toBe(proof.tables[table]?.sourceDigest);
      expect(proof.changed).toEqual(
        expect.arrayContaining([
          { table, key: [shared], reason: expect.stringContaining('confidence was changed') },
          { table, key: ['D003'], reason: expect.stringContaining('uid was changed') },
          { table, key: ['D002'], reason: expect.stringContaining(access) },
        ]),
      );
    }
    const ties = 'brain_memory_links';
    expect(swapped.missing).toMatchObject([{ table: ties, key: link }]);
    const tie = a.source.plan.entries.find(
      (entry) => entry.row.table === ties && entry.id[1] === shared,
    );
    expect(reverse.extra).toMatchObject([
      { table: ties, key: [`${memorySpace(scopeOf(scope))}/${tie?.key}`] },
    ]);
    for (const { path, before, file, exported, source } of [a, b]) {
      const reopened = sourceOf(path, scope);
      expect(reopened.report).toEqual(source.report);
      expect((await proveFile(file, { ...reopened, origin: source.origin })).ok).toBe(true);
      expect([digest(path), digest(file)]).toEqual([before, exported]);
    }

    // The same B revision may replace B's pair, never A's, even with the same scope.
    const next = copyOf(
      scope,
      `UPDATE brain_decisions SET confidence = 'high' WHERE uid = '${uid}'`,
      b.path,
    );
    const index = `${a.file}.index.json`;
    const saved = digest(index);
    const updated = await exportTo(b.file, scope, next, OTHER_DEVICE);
    expect(updated.origin).toEqual(
      memoryOrigin(
        scopeOf(scope),
        OTHER_DEVICE,
        exportMemoryTables(next, scope),
        b.source.origin.source,
      ),
    );
    expect(updated.origin.source).not.toBe(b.source.origin.source);
    expect(updated.proof.ok).toBe(true);
    await expect(exportTo(a.file, scope, next, OTHER_DEVICE)).rejects.toMatchObject({
      code: 6,
      message: `${a.file} is not replaced: it is from another device`,
    });
    expect([digest(a.file), digest(index)]).toEqual([a.exported, saved]);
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
      // AKB ignores an index that does not fit without a word. It reads the content of one it uses.
      const parse = vi.spyOn(JSON, 'parse');
      const used = () => parse.mock.calls.some(([text]) => text === index.content);
      try {
        const both = ['memory_decision', 'memory_learning'];
        expect(await kinds('personal', { ...index, digest: 'wrong' })).toEqual(both);
        expect(used()).toBe(false);
        expect(await kinds('personal', index)).toEqual(both);
        expect(used()).toBe(true);
      } finally {
        parse.mockRestore();
      }
    } finally {
      await reader.close();
    }
  }, 120_000);
});

describe('the proof', () => {
  /** Write these entries, then prove the file against the true source. */
  async function prove(
    source: Source,
    entries: readonly MemoryAkbEntry[],
    meddle?: (reader: AkbReader) => unknown,
  ): Promise<MemoryProofReport> {
    const engine = loadAkbEngine('akb');
    const file = join(pilot, 'tampered.akb');
    const store = await engine.openForExport(file, { schema: MEMORY_AKB_SCHEMA });
    try {
      const origin = memoryOrigin(scopeOf('project'), DEVICE, source.report);
      await writeMemoryEntries(engine, store, origin, entries);
    } finally {
      await store.close();
    }
    return proveFile(file, source, meddle);
  }

  it('names a changed cell, a dropped tie, a missing row and a row opened to more', async () => {
    const source = sourceOf(copyOf('project'));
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
    const source = sourceOf(copyOf('project'));
    const held = source.plan.held.find(({ reason }) => reason === 'belongs to one peer');
    if (!held) throw new Error('the synthetic store holds no private row');
    const cells = held.row.cells.map((cell) =>
      cell.column === 'peer_id' ? { ...cell, value: Buffer.from('global') } : cell,
    );
    const leaked = planAkbEntries([{ ...held.row, cells }], scopeOf('project')).entries;
    const proof = await prove(source, [...source.plan.entries, ...leaked]);
    expect(proof).toMatchObject({ ok: false, missing: [], changed: [] });
    expect(proof.extra).toMatchObject([{ table: held.table }]);
  }, 120_000);

  /** Prove a true file, of which the proof is shown something else. */
  function proveAltered(source: Source, alter: (tables: Tables) => void) {
    return prove(source, source.plan.entries, (reader) => alterRows(reader, alter));
  }

  it('names a tag, a pin and an override that no export sets', async () => {
    const proof = await proveAltered(sourceOf(copyOf('project')), (tables) => {
      const [tagged, pinned, override] = tables['akb_revision'] ?? [];
      Object.assign(tagged ?? {}, { tags: '["x"]' });
      Object.assign(pinned ?? {}, { pinned: 1 });
      Object.assign(override ?? {}, { layer: 1 });
    });
    expect(proof).toMatchObject({ ok: false, missing: [], extra: [] });
    expect(proof.changed.map(({ reason }) => reason)).toEqual(
      Array(3).fill('has a tag, a pin or an override'),
    );
  }, 120_000);

  it('names an entry that was never published, a change that waits and a report', async () => {
    const proof = await proveAltered(sourceOf(copyOf('project')), (tables) => {
      const [entry, revision, change] = ['akb_entry', 'akb_revision', 'akb_changeset'].map(
        (table) => tables[table]?.[0],
      );
      tables['akb_entry']?.push({ ...entry, id: 'extra', space: 'main', key: 'extra.entry' });
      tables['akb_revision']?.push({ ...revision, id: 'extra', entry_id: 'extra' });
      tables['akb_changeset']?.push({ ...change, id: 'waits', status: 'pending' });
      const ops = JSON.stringify([{ op: 'retire', space: 'main', key: 'gone', base: 1 }]);
      tables['akb_changeset']?.push({ ...change, id: 'retires', ops });
      tables['akb_signal']?.push({ id: 'report' });
    });
    expect(proof).toMatchObject({ ok: false, missing: [], changed: [] });
    expect(proof.extra.map(({ table, key }) => [table, ...key])).toEqual([
      ['akb_entry', 'main/extra.entry'],
      ['akb_changeset', 'waits'],
      ['akb_changeset', 'retires'],
      ['akb_signal'],
    ]);
  }, 120_000);

  it('names an older revision with another text, and a period that was taken back', async () => {
    const source = sourceOf(copyOf('project'));
    const older = source.plan.entries.find(({ successor }) => successor === undefined);
    const moved = source.plan.entries.find(({ successor }) => successor !== undefined);
    if (!older || !moved) throw new Error('the synthetic store has no two such rows');
    const proof = await proveAltered(source, (tables) => {
      const idFor = ({ key }: MemoryAkbEntry) =>
        tables['akb_entry']?.find((entry) => entry['key'] === key)?.['id'];
      const of = (table: string, entry: MemoryAkbEntry) =>
        tables[table]?.find((row) => row['entry_id'] === idFor(entry));
      const data = JSON.stringify({ text: 'another text' });
      tables['akb_revision']?.push({ ...of('akb_revision', older), id: 'older', rev: 0, data });
      tables['akb_publication']?.push({ ...of('akb_publication', moved), id: 'x', retired_seq: 9 });
    });
    expect(proof).toMatchObject({ ok: false, missing: [], extra: [] });
    expect(proof.changed).toHaveLength(2);
    expect(proof.changed).toEqual(
      expect.arrayContaining([
        { table: older.row.table, key: older.id, reason: 'has 2 revisions, not one' },
        { table: moved.row.table, key: moved.id, reason: 'applied at another time before' },
      ]),
    );
  }, 120_000);

  it('names every other part of an entry or a change that is not as it was planned', async () => {
    const source = sourceOf(copyOf('project'));
    const plain = source.plan.entries.filter(
      ({ row, to }) => row.table === 'brain_page_nodes' && to === null,
    );
    const [title, kind, end, twice, heir, text, held, undone, opened, more, gone] = plain;
    if (!title || !kind || !end || !twice || !heir || !text || !held) throw new Error('too few');
    if (!undone || !opened || !more || !gone) throw new Error('too few');
    const proof = await proveAltered(source, (tables) => {
      const idFor = ({ key }: MemoryAkbEntry) =>
        tables['akb_entry']?.find((entry) => entry['key'] === key)?.['id'] ?? null;
      const change = (
        table: string,
        entry: MemoryAkbEntry,
        by: Record<string, string | number>,
      ) => {
        const found = tables[table]?.find((row) => {
          if (table !== 'akb_changeset') return row['entry_id'] === idFor(entry);
          return JSON.parse(String(row['ops']))[0].key === entry.key;
        });
        if (!found) throw new Error(`${table} has no row for ${entry.key}`);
        return Object.assign(found, by);
      };
      const opOf = (entry: MemoryAkbEntry) =>
        JSON.parse(String(change('akb_changeset', entry, {})['ops']))[0];

      change('akb_revision', title, { title: 'another title' });
      const named = tables['akb_entry']?.find(({ key }) => key === kind.key);
      Object.assign(named ?? {}, { kind: 'memory_other' });
      change('akb_publication', end, { valid_to: '2031-01-01T00:00:00.000Z' });
      tables['akb_publication']?.push({ ...change('akb_publication', twice, {}), id: 'second' });
      tables['akb_successor']?.push({
        entry_id: idFor(heir),
        successor_id: idFor(title),
        published_seq: 1,
        retired_seq: null,
      });
      change('akb_revision', text, { data: JSON.stringify({ ...text.data, text: 'other words' }) });
      change('akb_revision', held, { data: JSON.stringify({ ...held.data, origin: 'no row' }) });
      change('akb_changeset', undone, { undone_seq: 9 });
      const ops = JSON.stringify([{ ...opOf(opened), audience: 'public' }]);
      change('akb_changeset', opened, { ops });
      change('akb_changeset', more, { ops: JSON.stringify([opOf(more), opOf(more)]) });
      tables['akb_publication'] = (tables['akb_publication'] ?? []).filter(
        (row) => row['entry_id'] !== idFor(gone),
      );
      tables['akb_unheard_of'] = [{ id: 'x' }, { id: 'y' }];
    });

    const reasons = new Map(proof.changed.map(({ key, reason }) => [key.join(), reason]));
    expect(Object.fromEntries(reasons)).toEqual({
      [title.id.join()]: 'is another kind',
      [kind.id.join()]: 'is another kind',
      [end.id.join()]: 'applies at another time',
      [twice.id.join()]: 'applies at another time',
      [heir.id.join()]: 'leads to another successor',
      [text.id.join()]: "the entry's text was changed",
      [held.id.join()]: 'every column was changed',
    });
    expect(proof.missing).toEqual([
      { table: gone.row.table, key: gone.id, reason: 'is not published' },
    ]);
    // Of the title, the text, the held row and the three changed changes, and of what is gone.
    expect(proof.extra.map(({ table }) => table)).toEqual([
      ...Array(7).fill('akb_changeset'),
      'akb_unheard_of',
    ]);
    expect(proof.extra.at(-1)?.reason).toBe('holds 2 rows that no export writes');
  }, 120_000);

  it('names the one closed row that AKB would show, and a kind that shows its source row', async () => {
    const source = sourceOf(copyOf('project'));
    const { entries } = source.plan;
    // The last one is no first of its class, which more is asked of.
    const closed = entries.filter(({ kind, audience, to }) => {
      return kind === 'memory_tie' && audience === 'restricted' && to === null;
    });
    const leaked = closed.at(-1);
    if (!leaked || closed.length < 2) throw new Error('the plan closes too few ties');
    const one = await prove(source, entries, (reader) => {
      const get = reader.get.bind(reader);
      reader.get = (actor, key, opts) =>
        get(key === leaked.key ? { ...actor, audience: 'restricted' } : actor, key, opts);
    });
    expect(one).toMatchObject({ ok: false, missing: [], extra: [] });
    expect(one.changed).toEqual([
      { table: leaked.row.table, key: leaked.id, reason: 'can be read by personal readers' },
    ]);

    // The same file again, as only the reader was altered.
    const kind = await proveFile(join(pilot, 'tampered.akb'), source, (reader) => {
      const get = reader.get.bind(reader);
      reader.get = async (actor, key, opts) => {
        const entry = await get(actor, key, opts);
        if (entry?.kind !== 'memory_node') return entry;
        return { ...entry, data: { ...entry.data, origin: 'synthetic' } };
      };
    });
    expect(kind).toMatchObject({ ok: false, missing: [], extra: [] });
    for (const { table, reason } of kind.changed) {
      expect(table).toBe('brain_page_nodes');
      expect(reason).toMatch(/^shows its source row to \w+ readers$/);
    }
    expect(kind.changed.length).toBeGreaterThan(0);
  }, 120_000);

  it('names an open entry in the middle of its kind that only AKB tells otherwise', async () => {
    const source = sourceOf(copyOf('project'));
    const { entries } = source.plan;
    const open = entries.filter(({ kind, audience, to }) => {
      return kind === 'memory_node' && audience !== 'restricted' && to === null;
    });
    const [text, state, end, gone] = open.slice(Math.floor(open.length / 2));
    if (open.length < 9 || !text || !state || !end || !gone) throw new Error('too few open nodes');
    const proof = await prove(source, entries, (reader) => {
      const get = reader.get.bind(reader);
      reader.get = async (actor, key, opts) => {
        const entry = await get(actor, key, opts);
        if (!entry || key === gone.key) return null;
        if (key === text.key) return { ...entry, data: { ...entry.data, text: 'other words' } };
        if (key === state.key) return { ...entry, data: { ...entry.data, standing: 'other' } };
        if (key !== end.key) return entry;
        return { ...entry, valid: { ...entry.valid, to: '2031-01-01T00:00:00.000Z' } };
      };
    });
    expect(proof).toMatchObject({ ok: false, missing: [], extra: [] });
    const reasons = proof.changed.map(({ key, reason }) => [key.join(), reason]);
    expect(Object.fromEntries(reasons)).toEqual({
      ...Object.fromEntries(
        [text, state, end].map(({ id, audience }) => [
          id.join(),
          `is told otherwise to ${audience} readers`,
        ]),
      ),
      [gone.id.join()]: `cannot be read by ${gone.audience} readers`,
    });
  }, 120_000);

  it('asks AKB for every entry as of the last change, and never loads the store', async () => {
    const source = sourceOf(copyOf('project'));
    const { entries } = source.plan;
    expect(entries.length).toBeGreaterThan(200);
    const asked: Array<Parameters<AkbReader['get']>> = [];
    let last: number | undefined;
    const all = vi.spyOn(StatementSync.prototype, 'all');
    try {
      const proof = await prove(source, entries, async (reader) => {
        last = (await reader.checkpoint())?.seq;
        // It recomputes the hashes of the whole history at once, which is AKB's own affair.
        vi.spyOn(reader, 'verifyIntegrity').mockResolvedValue([]);
        const get = reader.get.bind(reader);
        reader.get = (actor, key, opts) => {
          asked.push([actor, key, opts]);
          return get(actor, key, opts);
        };
        all.mockClear();
      });
      expect(proof.ok).toBe(true);
      const sizes = all.mock.results.map(({ value }) => (Array.isArray(value) ? value.length : 0));
      expect(Math.max(...sizes)).toBe(200);
    } finally {
      all.mockRestore();
    }
    expect(last).toBeGreaterThan(0);
    expect(asked.every(([, , opts]) => opts?.known === last && opts?.at !== undefined)).toBe(true);
    expect(new Set(asked.map(([, key]) => key))).toEqual(new Set(entries.map(({ key }) => key)));
    // Who is kept out of an open entry is tried with a few only.
    expect(asked.length).toBeLessThan(2 * entries.length);
  }, 120_000);

  it('fails for a history that does not fit its hashes, and for a file written to meanwhile', async () => {
    const source = sourceOf(copyOf('project'));
    const broken = await prove(source, source.plan.entries, (reader) =>
      vi.spyOn(reader, 'verifyIntegrity').mockResolvedValue(['event 1']),
    );
    expect(broken).toMatchObject({ ok: false, missing: [], extra: [] });
    expect(broken.changed).toEqual([
      { table: 'akb_event', key: [], reason: '1 hashes of the AKB history do not fit' },
    ]);

    const file = join(pilot, 'tampered.akb');
    const written = await proveFile(file, source, () => utimesSync(file, 1, 1));
    expect(written).toMatchObject({ ok: false, missing: [], extra: [] });
    expect(written.changed).toEqual([
      {
        table: 'akb_event',
        key: [],
        reason: 'the file was replaced or written to since it was opened',
      },
    ]);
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
    const tables = await readAll(reader);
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

it('finds the new text and not the replaced one, which its own time still has', async () => {
  const file = join(pilot, 'project.akb');
  const [former, latter] = ['wallabyformer', 'quokkamarker'];
  const says = [
    ['decision', 'decision'],
    ['learning', 'insight'],
    ['observation', 'narrative'],
  ] as const;
  const store = copyOf(
    'project',
    says
      .flatMap(([type, column]) =>
        [
          ['superseded-second', former],
          ['superseded-last', latter],
        ].map(([name, word]) => {
          const id = idOf('project', `brain_${type}s:${name}`);
          return `UPDATE brain_${type}s SET ${column} = '${word} ${type}' WHERE id = '${id}';
            UPDATE brain_page_nodes SET label = '${word} ${type}' WHERE id = '${type}:${id}';`;
        }),
      )
      .join('\n'),
  );
  const { proof, tables } = await exportTo(file, 'project', store);
  expect(proof).toMatchObject({ ok: true, missing: [], changed: [], extra: [] });
  for (const { table, rows, carried, stays } of tables) {
    const kept = Object.values(stays).reduce((sum, count) => sum + count, 0);
    expect([table, carried + kept]).toEqual([table, rows]);
  }

  const index: AkbSearchIndex = JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
  const [personal, everything] = (['personal', 'restricted'] as const).map((audience) =>
    memoryReader(scopeOf('project'), audience),
  );
  if (!personal || !everything) throw new Error('two readers were asked for');
  const old = sourceOf(store).plan.entries.filter(({ data }) =>
    String(data['text']).includes(former),
  );
  const [memory, node] = ['memory', 'node'].map((what) =>
    old.filter(({ kind }) => (kind === 'memory_node') === (what === 'node')),
  );
  expect([memory?.length, node?.length]).toEqual([3, 3]);
  const reader = await loadAkbEngine('akb').openStore(file);
  try {
    for (const saved of [null, index]) {
      const found = (word: string) => reader.search(personal, word, { index: saved, limit: 20 });
      // AKB finds a successor by the words of what it replaced too, and shows the successor. A
      // learning names none, so its old words find nothing.
      const led = await found(former);
      expect(led.map(({ key }) => key).sort()).toEqual(
        (memory ?? []).flatMap(({ successor }) => successor ?? []).sort(),
      );
      expect(led).toHaveLength(2);
      for (const { key, snippet } of led) {
        expect(snippet).not.toContain(former);
        expect((await reader.get(personal, key))?.data['text']).toContain(latter);
      }
      const kinds = (await found(latter)).map(({ kind }) => kind);
      expect(kinds.sort()).toEqual([
        'memory_decision',
        'memory_learning',
        'memory_node',
        'memory_node',
        'memory_node',
        'memory_observation',
      ]);
    }
    for (const { key, from, data } of memory ?? []) {
      expect((await reader.get(personal, key, { at: from }))?.data['text']).toBe(data['text']);
    }
    for (const { key, data } of node ?? []) {
      expect(await reader.get(personal, key)).toBeNull();
      expect((await reader.get(everything, key))?.data['text']).toBe(data['text']);
    }
    // Closed is not held back: every carried row still comes back.
    const back = await takeBackMemoryRows(reader);
    expect(back).toHaveLength(tables.reduce((sum, { carried }) => sum + carried, 0));
  } finally {
    await reader.close();
  }
}, 120_000);

describe('the earlier file', () => {
  const DONE = ['project.akb', 'project.akb.index.json'];

  it('stays until the new one is proven, and when the export fails', async () => {
    const file = join(pilot, 'project.akb');
    const store = copyOf('project');
    await exportTo(file, 'project', store);
    const before = readFileSync(file);

    during.proof = () => {
      expect(readdirSync(pilot).some((name) => name.endsWith('.partial'))).toBe(true);
      expect(readFileSync(file).equals(before)).toBe(true);
      throw new Error('stopped before the rename');
    };
    await expect(exportTo(file, 'project', store)).rejects.toThrow('stopped before the rename');
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(pilot).sort()).toEqual(DONE);

    during.proof = () => {};
    writeFileSync(`${file}.index.json`, 'an index of an older engine');
    expect(await exportTo(file, 'project', store)).toMatchObject({ indexed: true });
    expect(readFileSync(file).equals(before)).toBe(false);
    expect(JSON.parse(readFileSync(`${file}.index.json`, 'utf8'))).toHaveProperty('digest');
    expect(readdirSync(pilot).sort()).toEqual(DONE);
  }, 120_000);

  it.each([
    ['stays', 'loses a row'],
    ['stays', 'changes a row'],
    ['was never there', 'loses a row'],
    ['was never there', 'changes a row'],
  ] as const)(
    '%s when the engine %s and the proof fails',
    async (earlier, fault) => {
      const file = join(pilot, 'project.akb');
      const store = copyOf('project');
      if (earlier === 'stays') await exportTo(file, 'project', store);
      const state = () => {
        const names = existsSync(pilot) ? readdirSync(pilot).sort() : [];
        return names.map((name) => ({
          name,
          digest: hash('sha256', readFileSync(join(pilot, name))),
        }));
      };
      const before = state();
      expect(before.map(({ name }) => name)).toEqual(earlier === 'stays' ? DONE : []);

      const table = 'brain_patterns';
      const id = idOf('project', `${table}:crlf`);
      const entry = sourceOf(store).plan.entries.find(({ row, id: key, kind }) => {
        return row.table === table && key.join() === id && kind !== 'memory_tie';
      });
      let met = 0;
      during.write = (record) => {
        if (record.id !== entry?.key) return [record];
        met++;
        if (fault === 'loses a row') return [];
        const data = { ...record.entry.data, text: 'another text' };
        return [{ ...record, entry: { ...record.entry, data } }];
      };
      const reason =
        fault === 'loses a row' ? 'is not in the file' : "the entry's text was changed";
      await expect(exportTo(file, 'project', store)).rejects.toThrow(
        `The new AKB file does not match its source: ${table} ${id} ${reason}`,
      );
      // Once for the preview of its batch and once for the batch.
      expect(met).toBe(2);
      expect(state()).toEqual(before);
    },
    120_000,
  );

  // The other has looked at a name that was free and is not, so its predecessor would be wrong.
  it('is that of the first of two exports at once, and the other is refused', async () => {
    const file = join(pilot, 'project.akb');
    const store = copyOf('project');
    const both = await Promise.allSettled([1, 2].map(() => exportTo(file, 'project', store)));
    const refused = both.flatMap((one) => (one.status === 'rejected' ? [one.reason] : []));
    expect(refused).toEqual([
      expect.objectContaining({
        message: `${file} is not replaced: it has changed since this export began`,
      }),
    ]);
    expect((await proveFile(file, sourceOf(store))).ok).toBe(true);
    expect(readdirSync(pilot).sort()).toEqual(DONE);
  }, 120_000);

  it('is replaced when only the index cannot be put beside it, which is reported', async () => {
    const file = join(pilot, 'project.akb');
    const store = copyOf('project');
    mkdirSync(`${file}.index.json`, { recursive: true });
    const report = await exportTo(file, 'project', store);
    expect(report).toMatchObject({ indexed: false, proof: { ok: true } });
    expect((await proveFile(file, sourceOf(store))).ok).toBe(true);
    expect(readdirSync(pilot).sort()).toEqual(DONE);
  }, 120_000);

  it('has what dead exports left removed, and nothing else', async () => {
    const file = join(pilot, 'project.akb');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    const host = hostname().replace(/[^\w.-]/g, '_');
    const left = `project.akb.${host}.${dead}-0123abcd.partial`;
    const others = [
      `project.akb.${host}.${process.pid}-0123abcd.partial`,
      // The process may still run on the other host.
      `project.akb.not-${host}.${dead}-0123abcd.partial`,
      `project.akb.${dead}-0123abcd.partial`,
      `other.akb.${host}.${dead}-0123abcd.partial`,
      `${left}.txt`,
      'project.akb.partial',
    ];
    mkdirSync(pilot);
    for (const name of [left, `${left}-wal`, `${left}-shm`, `${left}.index`, ...others]) {
      writeFileSync(join(pilot, name), 'left');
    }
    await exportTo(file, 'project', copyOf('project'));
    expect(readdirSync(pilot).sort()).toEqual([...DONE, ...others].sort());
  }, 120_000);

  const NOT_ON_WINDOWS = 'not on Windows, which has no SIGKILL and no file modes';
  describe.skipIf(process.platform === 'win32')(`after a kill (${NOT_ON_WINDOWS})`, () => {
    /**
     * An export that kills its own process just before the nth call of one function. Of the
     * commits only those that write to the new file count: AKB ends its reads with one too.
     */
    const CHILD = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { DatabaseSync } from 'node:sqlite';
      import { exportMemoryToAkb } from '../akb-export.ts';
      const [, , storePath, file, call, nth] = process.argv;
      // The usual one, under which new files can be read by everyone.
      process.umask(0o022);
      let left = Number(nth);
      let writing = false;
      const deadly = (name, real) => function (...args) {
        if (name === 'exec' && String(args[0]).startsWith('BEGIN')) {
          writing = args[0] === 'BEGIN IMMEDIATE' && this.location().endsWith('.partial');
        }
        const counts = name === call && (name !== 'exec' || (writing && args[0] === 'COMMIT'));
        if (counts && --left === 0) process.kill(process.pid, 'SIGKILL');
        return Reflect.apply(real, this, args);
      };
      fs.fsyncSync = deadly('fsyncSync', fs.fsyncSync);
      fs.renameSync = deadly('renameSync', fs.renameSync);
      DatabaseSync.prototype.exec = deadly('exec', DatabaseSync.prototype.exec);
      syncBuiltinESMExports();
      const scope = { scope: 'project', projectId: 'synthetic-one' };
      await exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device: '${DEVICE}' });
    `;
    let child: string;

    /** How many entries a killed export had committed. Reads a copy, as opening the file changes it. */
    function committed(): number | undefined {
      const partial = readdirSync(pilot).find((name) => name.endsWith('.partial'));
      if (partial === undefined) return undefined;
      const copy = join(mkdtempSync(join(root, 'killed-')), 'copy.akb');
      for (const suffix of ['', '-wal']) {
        const from = join(pilot, `${partial}${suffix}`);
        if (existsSync(from)) copyFileSync(from, `${copy}${suffix}`);
      }
      const db = new DatabaseSync(copy);
      try {
        const made = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'akb_entry'").get();
        return made ? Number(db.prepare('SELECT count(*) AS n FROM akb_entry').get()?.['n']) : 0;
      } finally {
        db.close();
      }
    }

    beforeAll(async () => {
      child = join(root, 'child.mjs');
      await bundleChild(CHILD, child);
    }, 60_000);

    it.each([
      ['before its first commit', 'exec', 1, 'none', ['']],
      // The first commit makes the tables, the second holds the first rows.
      ['between two commits of rows', 'exec', 3, 'some', ['', '-wal', '-shm']],
      ['when the file is proven', 'fsyncSync', 1, 'all', ['']],
      ['when the index is written', 'fsyncSync', 2, 'all', ['', '.index']],
      ['before the rename', 'renameSync', 1, 'all', ['', '.index']],
      ['between the file and its index', 'renameSync', 2, 'in place', ['.index']],
    ] as const)(
      '%s, a whole file is in place, only the owner can read what is left, and the next export works',
      async (_when, call, nth, stage, parts) => {
        const file = join(pilot, 'project.akb');
        const secret = 'quokkasecret';
        const store = copyOf(
          'project',
          `UPDATE brain_decisions SET decision = '${secret}'
           WHERE id = '${idOf('project', 'brain_decisions:private')}';`,
        );
        const source = sourceOf(store);
        await exportTo(file, 'project', store);
        const before = readFileSync(file);
        // A folder that was there before the pilot, open to every user of the machine.
        chmodSync(pilot, 0o755);

        const killed = spawnSync(process.execPath, [child, store, file, call, String(nth)], {
          encoding: 'utf8',
          env: process.env,
          timeout: 60_000,
        });
        expect(killed.signal, killed.stderr).toBe('SIGKILL');
        const names = readdirSync(pilot);
        const left = names.flatMap((name) => name.split('.partial').slice(1));
        expect(left).toEqual(expect.arrayContaining([...parts]));
        for (const name of names) {
          expect([name, statSync(join(pilot, name)).mode & 0o777]).toEqual([name, 0o600]);
        }
        const [rows, all] = [committed(), source.plan.entries.length];
        if (stage === 'some') {
          expect(rows).toBeGreaterThan(0);
          expect(rows).toBeLessThan(all);
        } else {
          expect(rows).toBe({ none: 0, all, 'in place': undefined }[stage]);
        }
        expect(readFileSync(file).equals(before)).toBe(stage !== 'in place');
        expect((await proveFile(file, source)).ok).toBe(true);
        for (const name of readdirSync(pilot)) {
          expect([name, readFileSync(join(pilot, name)).includes(secret)]).toEqual([name, false]);
        }

        expect((await exportTo(file, 'project', store)).proof.ok).toBe(true);
        expect(readdirSync(pilot).sort()).toEqual(DONE);
      },
      120_000,
    );
  });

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
    const [storePath, file] = [copyOf('global'), join(pilot, 'global.akb')];
    const scope = scopeOf('global');
    const asked = exportMemoryToAkb({ backend, storePath, scope, file, device: DEVICE });
    await expect(asked).rejects.toThrow(/pilot is off/);
    expect(existsSync(pilot)).toBe(false);
  });

  it('in the default CLEO home, and for a store that lies there', async () => {
    const file = join(pilot, 'global.akb');
    // Only the name is given: it is refused before anything is opened.
    const live = join(getDefaultCleoHome(), 'cleo.db');
    await expect(exportTo(file, 'global', live)).rejects.toThrow(/default CLEO home/);
    vi.stubEnv('CLEO_HOME', undefined);
    await expect(exportTo(file, 'global', copyOf('global'))).rejects.toThrow(/default CLEO home/);
    expect(existsSync(pilot)).toBe(false);
  });

  it('for a store in the default CLEO home in other letter case', async ({ skip }) => {
    const usual = getDefaultCleoHome();
    mkdirSync(usual, { recursive: true });
    const other = join(dirname(usual), basename(usual).toUpperCase());
    skip(!existsSync(other), 'this file system tells upper from lower case');
    // No such file: it is refused by its folder.
    const asked = exportTo(join(pilot, 'global.akb'), 'global', join(other, 'none', 'cleo.db'));
    await expect(asked).rejects.toThrow(/is in the default CLEO home/);
  });

  it.each(['.cleo', '.CLEO'])('for a store in a folder named %s', async (folder) => {
    // No such file: it is refused by its name.
    const path = join(root, 'some-project', folder, 'deeper', 'cleo.db');
    const asked = exportTo(join(pilot, 'project.akb'), 'project', path);
    await expect(asked).rejects.toThrow(/folder named \.cleo, so it may be a real store/);
    expect(existsSync(pilot)).toBe(false);
  });

  it('for a link to such a store', async () => {
    const link = join(mkdtempSync(join(root, 'link-')), 'cleo.db');
    symlinkSync(stores.paths.project, link);
    const asked = exportTo(join(pilot, 'project.akb'), 'project', link);
    await expect(asked).rejects.toThrow(/folder named \.cleo/);
  });
});
