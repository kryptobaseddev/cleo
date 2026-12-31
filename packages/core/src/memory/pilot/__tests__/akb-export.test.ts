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
  MemoryExportRefusalCounts,
} from '@cleocode/contracts/memory/akb-export.js';
import type { MemoryProofReport, MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import type { MemoryExportReport } from '@cleocode/contracts/memory/table-plan.js';
import { getDefaultCleoHome } from '@cleocode/paths';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readVerifiedBlobBytes, writeBlobStoreBytesSync } from '../../../store/blob-keep.js';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { mintedRowUid } from '../../../store/row-identity.js';
import { ensureSyncSchema } from '../../../store/sync/schema.js';
import { loadAkbEngine } from '../akb-engine.js';
import { exportMemoryToAkb, writeMemoryEntries } from '../akb-export.js';
import {
  AKB_RULES,
  MEMORY_AKB_SCHEMA,
  memorySpace,
  planAkbEntries,
  standingOf,
  textOf,
} from '../akb-plan.js';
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
  /** Whether the engine leaves what it wrote waiting for a review. */
  waits: false,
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
          const all = results && [...results, ...lost];
          if (!during.waits) return { ...done, results: all };
          return { ...done, results: all?.map((one) => ({ ...one, status: 'pending' as const })) };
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

/** Change a store that a test owns. */
function change<T>(store: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(store);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

async function reading<T>(file: string, use: (reader: AkbReader) => Promise<T>): Promise<T> {
  const reader = await loadAkbEngine('akb').openStore(file);
  try {
    return await use(reader);
  } finally {
    await reader.close();
  }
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
  during.waits = false;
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
      const statuses: string[] = [];
      const kinds = async (audience: 'internal' | 'personal', saved?: AkbSearchIndex) => {
        const caller = memoryReader(scopeOf(scope), audience);
        const hits = await reader.search(caller, word, { index: saved ?? null }, (status) =>
          statuses.push(status),
        );
        return hits.map(({ kind }) => kind).sort();
      };
      expect(await kinds('internal')).toEqual(['memory_decision']);
      expect(await kinds('personal')).toEqual(['memory_decision', 'memory_learning']);
      const both = ['memory_decision', 'memory_learning'];
      expect(await kinds('personal', { ...index, digest: 'wrong' })).toEqual(both);
      expect(await kinds('personal', index)).toEqual(both);
      expect(statuses).toEqual(['bypassed', 'bypassed', 'rejected', 'used']);
    } finally {
      await reader.close();
    }
  }, 120_000);

  it('finds nothing by the letters of a key or the name of a kind, which no memory says', async () => {
    const file = join(pilot, `${scope}.akb`);
    const store = copyOf(scope);
    await exportTo(file, scope, store);
    const { entries } = sourceOf(store, scope).plan;
    const wordsOf = (text: unknown) =>
      String(text)
        .toLowerCase()
        .match(/[a-z]+/g) ?? [];
    const words = new Map(entries.map(({ key, data }) => [key, wordsOf(data['text'])]));
    const says = (key: string, start: string) =>
      words.get(key)?.some((word) => word.startsWith(start)) ?? false;
    const index: AkbSearchIndex = JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
    await reading(file, async (reader) => {
      const found = async (start: string) => {
        const caller = memoryReader(scopeOf(scope), 'personal');
        const [plain, indexed] = [
          await reader.search(caller, start, { limit: 200 }),
          await reader.search(caller, start, { index, limit: 200 }),
        ];
        expect(indexed).toEqual(plain);
        return plain.map(({ key }) => key);
      };
      // The control: a beginning that the memories do say is completed.
      expect((await found('led')).filter((key) => says(key, 'led')).length).toBeGreaterThan(0);

      // What the hash of an open entry begins with, where no text has such a word.
      const said = entries.flatMap(({ data }) => wordsOf(data['text']));
      const starts = entries
        .filter(({ audience, to }) => audience !== 'restricted' && to === null)
        .map(({ key }) => key.slice(-40, -37))
        .filter((start) => !said.some((word) => word.startsWith(start)));
      expect(starts.length).toBeGreaterThan(20);
      for (const start of starts.slice(0, 20))
        expect([start, await found(start)]).toEqual([start, []]);

      const kinds = ['decision', 'pattern', 'learning', 'observation', 'note', 'document', 'node'];
      for (const kind of ['memory', ...kinds]) {
        for (const start of [kind, kind.slice(0, 3)]) {
          const others = (await found(start)).filter((key) => !says(key, start));
          expect([start, others]).toEqual([start, []]);
        }
      }
    });
  }, 120_000);

  it('tells any status as it is, and finds no memory by it', async () => {
    const statuses = [
      'completed',
      'proposed',
      'v1.2 Final!',
      ' In Review ',
      'принято',
      '完了',
      '{{a.b}} [unavailable]',
      '__proto__',
      '~__proto__',
      'constructor',
      'toString',
    ];
    const file = join(pilot, `${scope}.akb`);
    const store = copyOf(
      scope,
      `INSERT INTO brain_observations (id, type, title, narrative, created_at) VALUES
         ('O-says', 'discovery', 'Says', 'completed, proposed and unverified', '2026-03-01 00:00:00')`,
    );
    change(store, (db) => {
      const add = db.prepare(
        `INSERT INTO brain_decisions
           (id, type, decision, rationale, confidence, created_at, confirmation_state)
           VALUES (?, 'process', ?, 'synthetic', 'high', '2026-03-01 00:00:00', ?)`,
      );
      for (const [nth, status] of statuses.entries()) {
        add.run(`D-status-${nth}`, `wallaby number ${nth}`, status);
      }
    });
    const { proof } = await exportTo(file, scope, store);
    expect(proof).toMatchObject({ ok: true, missing: [], changed: [], extra: [] });
    const { entries } = sourceOf(store, scope).plan;
    const keyOf = (id: string) => entries.find((entry) => entry.id.join() === id)?.key ?? '';
    const index: AkbSearchIndex = JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
    await reading(file, async (reader) => {
      const caller = memoryReader(scopeOf(scope), 'personal');
      const back = await takeBackMemoryRows(reader);
      const texts = new Map(entries.map(({ key, data }) => [key, String(data['text'])]));
      for (const [nth, status] of statuses.entries()) {
        const id = `D-status-${nth}`;
        const told = await reader.get(caller, keyOf(id));
        expect([id, standingOf(told?.data ?? {})]).toEqual([id, status]);
        const row = back.find((one) => textOf(one, 'id') === id);
        expect([id, row && textOf(row, 'confirmation_state')]).toEqual([id, status]);
      }
      // Only the memory whose text says it, as a whole word and by its beginning.
      for (const word of ['completed', 'com', 'proposed', 'pro', 'unverified', 'unv']) {
        for (const saved of [null, index]) {
          const hits = await reader.search(caller, word, { index: saved, limit: 200 });
          const keys = hits.map(({ key }) => key);
          expect([word, keys.includes(keyOf('O-says'))]).toEqual([word, true]);
          const others = keys.filter((key) => !texts.get(key)?.toLowerCase().includes(word));
          expect([word, others]).toEqual([word, []]);
        }
      }
      for (const word of ['принято', 'constructor']) {
        expect([word, await reader.search(caller, word)]).toEqual([word, []]);
      }
    });
  }, 120_000);

  it('gives every table and every row one of four outcomes (T16556)', async () => {
    const store = copyOf(scope);
    change(store, (db) => ensureSyncSchema(db));
    const report = await exportTo(join(pilot, `${scope}.akb`), scope, store);
    const seen = new Set<string>();
    change(store, (db) => {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
      for (const table of tables.map(({ name }) => String(name))) {
        const account = report.tables.find((one) => one.table === table);
        const whole = report.leftOut.filter((one) => one.table === table && !one.column);
        const plan = memoryTablePlan(scope, table);
        if (account) {
          expect([table, plan?.dates === null, whole]).toEqual([table, false, []]);
          const held = report.held.filter((one) => one.table === table).length;
          const kept = Object.values(account.stays).reduce((sum, count) => sum + count, 0);
          const rows = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.['n'];
          expect([table, account.carried + kept]).toEqual([table, rows]);
          expect(Object.keys(account.stays).every(Boolean)).toBe(true);
          if (account.carried > 0) seen.add('carried');
          if (held > 0) seen.add('held');
          if (kept > held) seen.add('stays');
        } else if (whole.length > 0) {
          expect([table, whole.length, whole[0]?.reason]).toEqual([table, 1, expect.any(String)]);
          seen.add('derived');
        } else {
          // Not read at all, so the plan alone says where it is.
          expect([table, plan]).toEqual([
            table,
            { home: 'sqlite', reason: expect.stringMatching(/./), dates: null },
          ]);
        }
      }
    });
    expect([...seen].sort()).toEqual(['carried', 'derived', 'held', 'stays']);
  }, 120_000);

  it('leaves receipts in SQLite with the reason, and names each id without a row (T16556)', async () => {
    const table = 'brain_observations';
    const secret = idOf(scope, `${table}:private`);
    const store = copyOf(
      scope,
      `INSERT INTO brain_usage_log (entry_id, task_id, used, outcome, created_at)
         SELECT 'O-gone', task_id, 1, 'success', '2026-03-01 00:00:00' FROM brain_usage_log LIMIT 1;
       UPDATE brain_retrieval_log SET entry_ids = json_insert(entry_ids, '$[#]', '${secret}');`,
    );
    const receipts = change(store, (db) => [
      ...new Set(
        db
          .prepare(
            `SELECT entry_id AS id FROM brain_usage_log
             UNION ALL SELECT observation_id FROM brain_promotion_log
             UNION ALL SELECT value FROM brain_retrieval_log, json_each(entry_ids)`,
          )
          .all()
          .map(({ id }) => String(id)),
      ),
    ]);
    const file = join(pilot, `${scope}.akb`);
    const report = await exportTo(file, scope, store);
    const back = await reading(file, takeBackMemoryRows);
    const without = (rows: readonly MemoryCarriedRow[]) => {
      const ids = new Set(rows.map((row) => textOf(row, 'id')));
      return receipts.filter((id) => !ids.has(id)).sort();
    };
    expect(without(sourceOf(store, scope).rows)).toEqual(['O-gone']);
    // The other one has its row in SQLite, held back from the file with a reason.
    expect(without(back)).toEqual(['O-gone', secret].sort());
    expect(report.held).toContainEqual({ table, key: [secret], reason: 'belongs to one peer' });
    for (const name of ['brain_usage_log', 'brain_retrieval_log', 'brain_promotion_log']) {
      const plan = memoryTablePlan(scope, name);
      const reason = plan?.home === 'sqlite' ? plan.reason : '';
      const account = report.tables.find((one) => one.table === name);
      expect(account?.rows).toBeGreaterThan(0);
      expect(account).toMatchObject({ carried: 0, stays: { [reason]: account?.rows } });
    }
  }, 120_000);

  it('leaves deletion records to sync, and an older file does not bring the row back (T16556)', async () => {
    const table = 'brain_learnings';
    const store = copyOf(
      scope,
      `INSERT INTO ${table} (id, insight, source, confidence, created_at)
         VALUES ('L-gone', 'soon deleted', 'synthetic', 0.5, '2026-03-01 00:00:00');`,
    );
    change(store, (db) => ensureSyncSchema(db));
    const older = join(pilot, 'older.akb');
    const file = join(pilot, `${scope}.akb`);
    await exportTo(older, scope, store);
    await exportTo(file, scope, store);
    const holds = async (path: string) =>
      (await reading(path, takeBackMemoryRows)).some((row) => textOf(row, 'id') === 'L-gone');
    expect(await holds(file)).toBe(true);

    // Made by hand, as the sync journal would make it: this shows where a record stays, not
    // that a deletion makes one.
    const records = () =>
      change(store, (db) => db.prepare('SELECT * FROM _sync_row_meta WHERE deleted = 1').all());
    change(store, (db) =>
      db.exec(`DELETE FROM ${table} WHERE id = 'L-gone';
        INSERT INTO _sync_row_meta (tbl, uid, hlc, origin, version, deleted, key_json)
          VALUES ('${table}', 'uid-gone', 'synthetic', 'synthetic', 1, 1, '["L-gone"]');`),
    );
    const before = records();
    const report = await exportTo(file, scope, store);
    expect(report.proof.ok).toBe(true);
    expect([await holds(older), await holds(file)]).toEqual([true, false]);
    // The older file is told from the store by the row that it still has.
    const stale = await proveFile(older, sourceOf(store, scope));
    expect(stale).toMatchObject({ ok: false, missing: [], extra: [{ table }] });
    expect([before.length, records()]).toEqual([1, before]);
    expect(memoryTablePlan(scope, '_sync_row_meta')).toEqual({
      home: 'sqlite',
      reason: expect.stringContaining('only a store where sync was set up has them'),
      dates: null,
    });
  }, 120_000);

  it('carries what was replaced without an end date, and never shows it as current (T16365)', async () => {
    const [former, latter] = ['wallabyformer', 'quokkamarker'];
    const store = copyOf(
      scope,
      `INSERT INTO brain_observations (id, type, title, narrative, created_at, superseded_by) VALUES
         ('O-new', 'discovery', 'Newer', '${latter}', '2026-03-02 00:00:00', NULL),
         ('O-old', 'discovery', 'Older', '${former} one', '2026-03-01 00:00:00', 'O-new'),
         ('O-lost', 'discovery', 'Lost', '${former} two', '2026-03-01 00:00:00', 'O-none');`,
    );
    const file = join(pilot, `${scope}.akb`);
    expect((await exportTo(file, scope, store)).proof.ok).toBe(true);
    const { entries } = sourceOf(store, scope).plan;
    const entry = (id: string) => {
      const one = entries.find(
        ({ row, id: [key] }) => row.table === 'brain_observations' && key === id,
      );
      if (!one) throw new Error(`${id} is not carried`);
      return one;
    };
    const [old, lost, heir] = [entry('O-old'), entry('O-lost'), entry('O-new')];
    const index: AkbSearchIndex = JSON.parse(readFileSync(`${file}.index.json`, 'utf8'));
    await reading(file, async (reader) => {
      const back = await takeBackMemoryRows(reader);
      for (const [id, next] of [
        ['O-old', 'O-new'],
        ['O-lost', 'O-none'],
      ]) {
        const row = back.find((one) => textOf(one, 'id') === id);
        // Its end stays unknown: no date is made up for it.
        expect(row?.cells).toContainEqual({ column: 'invalid_at', type: 'null', value: null });
        expect(row && textOf(row, 'superseded_by')).toBe(next);
      }
      const caller = memoryReader(scopeOf(scope), 'personal');
      for (const saved of [null, index]) {
        const led = await reader.search(caller, former, { index: saved });
        // The old words lead to the replacement, and to nothing where it is unknown.
        expect(led.map(({ key }) => key)).toEqual([heir.key]);
        expect(led[0]?.snippet).not.toContain(former);
      }
      expect((await reader.get(caller, old.key))?.key).toBe(heir.key);
      expect(await reader.get(caller, lost.key)).toBeNull();
      const everything = memoryReader(scopeOf(scope), 'restricted');
      expect(standingOf((await reader.get(everything, lost.key))?.data ?? {})).toBe('superseded');
      const then = await reader.get(caller, old.key, { at: old.from });
      expect(then?.data['text']).toBe(old.data['text']);
      expect(standingOf(then?.data ?? {})).toBe('superseded');
    });
  }, 120_000);
});

describe('the documents', () => {
  const scope = 'project';
  /** The column of each document table that names stored bytes. */
  const digests = {
    docs_attachments: 'sha256',
    conduit_attachments: 'content_hash',
    conduit_attachment_versions: 'content_hash',
  };

  it('are in the project store only, so the global one can lose none (T16556)', () => {
    const tables = [...Object.keys(digests), 'conduit_doc_heads', 'conduit_attachment_approvals'];
    const held = (of: TableScope) =>
      change(copyOf(of), (db) =>
        tables.filter((name) => db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name)),
      );
    expect([held('project'), held('global')]).toEqual([tables, []]);
    expect(tables.filter((name) => memoryTablePlan('global', name))).toEqual([]);
  });

  it('are checked by the export, which names each one whose bytes changed or are gone (T16556)', async () => {
    const store = copyOf(scope);
    const written = new Map<string, { table: string; key: string[] }>();
    change(store, (db) => {
      for (const [table, column] of Object.entries(digests)) {
        const [id] = AKB_RULES[table]?.key ?? [];
        for (const { key } of db.prepare(`SELECT ${id} AS key FROM ${table}`).all()) {
          const bytes = Buffer.from(`${table} ${key} \u00e9\0\r\n`);
          const sha = hash('sha256', bytes);
          writeBlobStoreBytesSync(dirname(store), sha, bytes);
          db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${id} = ?`).run(sha, String(key));
          written.set(sha, { table, key: [String(key)] });
        }
      }
    });
    expect(new Set([...written.values()].map(({ table }) => table)).size).toBe(3);
    const file = join(pilot, `${scope}.akb`);
    expect(await exportTo(file, scope, store)).toMatchObject({ damaged: [], proof: { ok: true } });
    // The digests that come back from AKB lead to the very bytes.
    const back = (await reading(file, takeBackMemoryRows)).flatMap((row) => {
      const column = Object.entries(digests).find(([table]) => table === row.table)?.[1];
      return column ? [textOf(row, column)] : [];
    });
    expect(back.sort()).toEqual([...written.keys()].sort());
    for (const sha of back) {
      const { table, key } = written.get(sha) ?? {};
      expect(readVerifiedBlobBytes(dirname(store), sha)?.toString()).toBe(
        `${table} ${key} \u00e9\0\r\n`,
      );
    }

    // One byte of one file, and the whole of another. Both rows are still carried.
    const [changed = '', gone = ''] = ['conduit_attachment_versions', 'docs_attachments'].map(
      (table) => [...written].find(([, one]) => one.table === table)?.[0],
    );
    const blob = (sha: string) => join(dirname(store), 'blobs', 'blobs', sha);
    const bytes = readFileSync(blob(changed));
    bytes[3] = (bytes[3] ?? 0) ^ 1;
    writeFileSync(blob(changed), bytes);
    rmSync(blob(gone));
    const report = await exportTo(file, scope, store);
    expect(report.proof.ok).toBe(true);
    const reason = 'no stored file fits its digest';
    expect(report.damaged).toHaveLength(2);
    expect(report.damaged).toEqual(
      expect.arrayContaining([changed, gone].map((sha) => ({ ...written.get(sha), reason }))),
    );
  }, 120_000);

  /** A store whose first document has three versions, the last one its head. */
  function threeVersions(): { store: string; doc: string } {
    const store = copyOf(scope);
    const doc = change(store, (db) => {
      const uid = String(
        db.prepare('SELECT attachment_uid AS uid FROM conduit_doc_heads').get()?.['uid'],
      );
      const add = db.prepare(
        `INSERT INTO conduit_attachment_versions (id, uid, attachment_uid, parent_version_uid,
           version_number, author_agent_id, storage_key, content_hash, original_size,
           compressed_size, tokens, created_at)
         SELECT ?, ?, attachment_uid, ?, ?, author_agent_id, storage_key, ?, 1, 1, 1, ?
         FROM conduit_attachment_versions WHERE attachment_uid = ? AND version_number = 1`,
      );
      const first = db
        .prepare('SELECT uid FROM conduit_attachment_versions WHERE attachment_uid = ?')
        .all(uid);
      expect(first).toHaveLength(1);
      let parent = String(first[0]?.['uid']);
      // Added out of their order, so that no order of the rows can stand in for the numbers.
      const next = [2, 3].map((number) => {
        const at = `2026-02-0${number}T00:00:00.000Z`;
        const id = `v-${9 - number}`;
        const own = mintedRowUid(scope, 'conduit_attachment_versions', [id], at);
        const values = [id, own, parent, number, hash('sha256', id), at, uid] as const;
        parent = own;
        return values;
      });
      for (const values of next.reverse()) add.run(...values);
      db.prepare('UPDATE conduit_doc_heads SET head_version_uid = ? WHERE attachment_uid = ?').run(
        parent,
        uid,
      );
      return uid;
    });
    return { store, doc };
  }

  it('carries the versions of a document in their order, with its head (T16556)', async () => {
    const { store, doc } = threeVersions();
    const history = (rows: readonly MemoryCarriedRow[]) => {
      const of = (table: string) =>
        rows.filter((row) => row.table === table && textOf(row, 'attachment_uid') === doc);
      const cell = (row: MemoryCarriedRow, name: string) =>
        row.cells.find(({ column }) => column === name)?.value;
      return {
        versions: of('conduit_attachment_versions')
          .map((row) => [
            Number(cell(row, 'version_number')),
            textOf(row, 'uid'),
            textOf(row, 'parent_version_uid'),
            textOf(row, 'content_hash'),
          ])
          .sort(([a], [b]) => Number(a) - Number(b)),
        head: of('conduit_doc_heads').map((row) => textOf(row, 'head_version_uid')),
      };
    };
    const file = join(pilot, `${scope}.akb`);
    expect((await exportTo(file, scope, store)).proof.ok).toBe(true);
    const found = history(await reading(file, takeBackMemoryRows));
    expect(found).toEqual(history(sourceOf(store, scope).rows));
    const [one, two, three] = found.versions;
    expect(found.versions.map(([number]) => number)).toEqual([1, 2, 3]);
    expect([two?.[2], three?.[2], found.head]).toEqual([one?.[1], two?.[1], [three?.[1]]]);
  }, 120_000);

  it('are proven to have the right head, also where the plan itself is wrong (T16556)', async () => {
    const { store, doc } = threeVersions();
    const source = sourceOf(store);
    const version = (number: number) =>
      source.plan.entries.find(
        ({ row }) =>
          row.table === 'conduit_attachment_versions' &&
          textOf(row, 'attachment_uid') === doc &&
          textOf(row, 'version_number') === String(number),
      );
    const other = version(2);
    if (!other) throw new Error('the document has no second version');
    const table = 'conduit_doc_heads';
    // The plan that writes the file and judges it ties the head to an earlier version.
    const entries = source.plan.entries.map((entry) =>
      entry.row.table === table && entry.id[0] === doc
        ? { ...entry, data: { ...entry.data, to: [other.key] } }
        : entry,
    );
    const swapped = { ...source, plan: { ...source.plan, entries } };
    const engine = loadAkbEngine('akb');
    const file = join(pilot, 'swapped.akb');
    const made = await engine.openForExport(file, { schema: MEMORY_AKB_SCHEMA });
    try {
      const origin = memoryOrigin(scopeOf(scope), DEVICE, source.report);
      await writeMemoryEntries(engine, made, origin, entries);
    } finally {
      await made.close();
    }
    expect(await proveFile(file, swapped)).toMatchObject({
      ok: false,
      missing: [],
      changed: [{ table, key: [doc], reason: 'does not lead to the version that is the head' }],
      extra: [],
    });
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
        if (key === state.key)
          return { ...entry, data: { ...entry.data, standing: { other: true } } };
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

describe.each(SCOPES)('the earlier file of the %s store', (scope) => {
  const DONE = ['memory.akb', 'memory.akb.index.json'];

  it('stays until the new one is proven, and when the export fails', async () => {
    const file = join(pilot, 'memory.akb');
    const store = copyOf(scope);
    await exportTo(file, scope, store);
    const before = readFileSync(file);

    during.proof = () => {
      expect(readdirSync(pilot).some((name) => name.endsWith('.partial'))).toBe(true);
      expect(readFileSync(file).equals(before)).toBe(true);
      throw new Error('stopped before the rename');
    };
    await expect(exportTo(file, scope, store)).rejects.toThrow('stopped before the rename');
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(pilot).sort()).toEqual(DONE);

    during.proof = () => {};
    writeFileSync(`${file}.index.json`, 'an index of an older engine');
    expect(await exportTo(file, scope, store)).toMatchObject({ indexed: true });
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
      const file = join(pilot, 'memory.akb');
      const store = copyOf(scope);
      if (earlier === 'stays') await exportTo(file, scope, store);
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
      const id = idOf(scope, `${table}:crlf`);
      const entry = sourceOf(store, scope).plan.entries.find(({ row, id: key, kind }) => {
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
      await expect(exportTo(file, scope, store)).rejects.toThrow(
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
    const file = join(pilot, 'memory.akb');
    const store = copyOf(scope);
    const both = await Promise.allSettled([1, 2].map(() => exportTo(file, scope, store)));
    const refused = both.flatMap((one) => (one.status === 'rejected' ? [one.reason] : []));
    expect(refused).toEqual([
      expect.objectContaining({
        message: `${file} is not replaced: it has changed since this export began`,
      }),
    ]);
    expect((await proveFile(file, sourceOf(store, scope))).ok).toBe(true);
    expect(readdirSync(pilot).sort()).toEqual(DONE);
  }, 120_000);

  it('counts every refusal by its reason, while the file is current all along (T16557)', async () => {
    const file = join(pilot, 'memory.akb');
    const store = copyOf(scope);
    const refusals: MemoryExportRefusalCounts = {};
    const good = {
      backend: 'akb',
      storePath: store,
      scope: scopeOf(scope),
      file,
      device: DEVICE,
      refusals,
    } as const;
    await exportMemoryToAkb(good);
    expect(refusals).toEqual({});
    const before = readFileSync(file);

    const refused = (wrong: Partial<Parameters<typeof exportMemoryToAkb>[0]>, message: RegExp) =>
      expect(exportMemoryToAkb({ ...good, ...wrong })).rejects.toThrow(message);
    await refused({ backend: undefined }, /pilot is off/);
    await refused({ backend: 'sqlite' }, /pilot is off/);
    await refused({ storePath: join(root, '.cleo', 'cleo.db') }, /may be a real store/);
    await refused({ file: join(root, 'outside.akb') }, /outside/);

    await refused({ device: 'my-laptop' }, /not a random UUID/);
    await refused({ device: DEVICE.toUpperCase() }, /not a random UUID/);

    const foreign = join(pilot, 'foreign.akb');
    copyFileSync(store, foreign);
    await refused({ file: foreign }, /not an AKB store/);

    for (let times = 0; times < 3; times++) {
      await refused({ device: OTHER_DEVICE }, /it is from another device/);
    }

    const empty = copyOf(scope);
    const tables = sourceOf(empty, scope).report.tables.map(({ table }) => table);
    change(empty, (db) => {
      db.exec('PRAGMA foreign_keys = OFF');
      const triggers = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").all();
      for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
      for (const table of tables) db.exec(`DELETE FROM "${table}"`);
    });
    await refused({ storePath: empty }, /holds no row to carry/);

    during.waits = true;
    await refused({}, /did not publish every entry/);
    during.waits = false;
    // The engine itself refuses this one, and throws.
    during.write = (record) => [{ ...record, entry: { ...record.entry, kind: 'no_such_kind' } }];
    for (let times = 0; times < 2; times++) await refused({}, /unknown kind no_such_kind/);
    during.write = (record) => [record];

    // A place where the pilot keeps no store, with a file there.
    const outside = join(root, `outside-${scope}.akb`);
    copyFileSync(file, outside);
    await refused({ file: outside }, /outside/);

    const pattern = idOf(scope, 'brain_patterns:crlf');
    const lost = sourceOf(store, scope).plan.entries.find(({ row, id, kind }) => {
      return row.table === 'brain_patterns' && id.join() === pattern && kind !== 'memory_tie';
    });
    during.write = (record) => (record.id === lost?.key ? [] : [record]);
    for (let times = 0; times < 2; times++) await refused({}, /does not match its source/);
    during.write = (record) => [record];

    during.proof = () => {
      throw new Error('stopped before the rename');
    };
    await refused({}, /stopped before the rename/);
    during.proof = () => {};

    const known: MemoryExportRefusalCounts = {
      'not allowed here': 4,
      'device label not opaque': 2,
      'earlier file not opened': 2,
      'earlier file from elsewhere': 3,
      'nothing to carry': 1,
      'entry not published': 3,
      'proof failed': 2,
      'export failed': 1,
    };
    expect(refusals).toEqual(known);
    // Neither the store nor its file has changed: none of these came from one that lags behind.
    expect(readFileSync(file).equals(before)).toBe(true);
    expect((await proveFile(file, sourceOf(store, scope))).ok).toBe(true);

    // Of two at once one is put in place, and only the other counts.
    const both = await Promise.allSettled([1, 2].map(() => exportMemoryToAkb(good)));
    expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(refusals).toEqual({ ...known, 'earlier file changed': 1 });
  }, 240_000);

  it('is replaced when only the index cannot be put beside it, which is reported', async () => {
    const file = join(pilot, 'memory.akb');
    const store = copyOf(scope);
    mkdirSync(`${file}.index.json`, { recursive: true });
    const report = await exportTo(file, scope, store);
    expect(report).toMatchObject({ indexed: false, proof: { ok: true } });
    expect((await proveFile(file, sourceOf(store, scope))).ok).toBe(true);
    expect(readdirSync(pilot).sort()).toEqual(DONE);
  }, 120_000);

  it('has what dead exports left removed, and nothing else', async () => {
    const file = join(pilot, 'memory.akb');
    const dead = spawnSync(process.execPath, ['-e', '0']).pid;
    const host = hostname().replace(/[^\w.-]/g, '_');
    const left = `memory.akb.${host}.${dead}-0123abcd.partial`;
    const others = [
      `memory.akb.${host}.${process.pid}-0123abcd.partial`,
      // The process may still run on the other host.
      `memory.akb.not-${host}.${dead}-0123abcd.partial`,
      `memory.akb.${dead}-0123abcd.partial`,
      `other.akb.${host}.${dead}-0123abcd.partial`,
      `${left}.txt`,
      'memory.akb.partial',
    ];
    mkdirSync(pilot);
    for (const name of [left, `${left}-wal`, `${left}-shm`, `${left}.index`, ...others]) {
      writeFileSync(join(pilot, name), 'left');
    }
    await exportTo(file, scope, copyOf(scope));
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
      const [, , storePath, file, given, call, nth] = process.argv;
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
      const scope = JSON.parse(given);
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
        const file = join(pilot, 'memory.akb');
        const secret = 'quokkasecret';
        const store = copyOf(
          scope,
          `UPDATE brain_decisions SET decision = '${secret}'
           WHERE id = '${idOf(scope, 'brain_decisions:private')}';`,
        );
        const source = sourceOf(store, scope);
        await exportTo(file, scope, store);
        const before = readFileSync(file);
        // A folder that was there before the pilot, open to every user of the machine.
        chmodSync(pilot, 0o755);

        const asked = [child, store, file, JSON.stringify(scopeOf(scope)), call, String(nth)];
        const killed = spawnSync(process.execPath, asked, {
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

        expect((await exportTo(file, scope, store)).proof.ok).toBe(true);
        expect(readdirSync(pilot).sort()).toEqual(DONE);
      },
      120_000,
    );
  });

  it('is not replaced when it is something else', async () => {
    const file = join(pilot, 'memory.akb');
    mkdirSync(pilot);
    copyFileSync(copyOf(scope), file);
    const before = readFileSync(file);
    await expect(exportTo(file, scope, copyOf(scope))).rejects.toThrow(/not an AKB store/);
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
