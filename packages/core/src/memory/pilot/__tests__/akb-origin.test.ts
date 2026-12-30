/**
 * Where an AKB export comes from, what it may replace, and what recovery can tell
 * from it (T16246). Synthetic stores in temporary folders only.
 *
 * @task T16246
 * @epic T14723
 */

import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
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
import type { AkbReader } from '@cleocode/contracts/memory/akb-engine.js';
import type {
  MemoryAkbReport,
  MemoryCarriedRow,
  MemoryExportOrigin,
} from '@cleocode/contracts/memory/akb-export.js';
import type { MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { combineDigests } from '../../../store/migration-safety.js';
import { loadAkbEngine } from '../akb-engine.js';
import { exportMemoryToAkb } from '../akb-export.js';
import { MEMORY_AKB_SCHEMA, memorySpace, planAkbEntries } from '../akb-plan.js';
import {
  MEMORY_PLAN_RULES,
  memoryFileState,
  memoryOrigin,
  originRef,
  proveMemoryAkb,
  readMemoryOrigin,
  takeBackMemoryRows,
} from '../akb-proof.js';
import { cellsDigest, exportMemoryTables } from '../export.js';
import { alterRows, readAll } from './altered-reader.js';
import { bundleChild } from './bundle-child.js';
import { buildSyntheticStores, type SyntheticStores } from './synthetic-store.js';

/** What another writer does while the new file is proven, and right before it is linked. */
const during = vi.hoisted(() => ({ proof: (): void => {}, link: (): void => {} }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const patched = {
    ...real,
    linkSync: (...args: Parameters<typeof real.linkSync>): void => {
      during.link();
      real.linkSync(...args);
    },
  };
  return { ...patched, default: patched };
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

const PROJECT: MemoryStoreScope = { scope: 'project', projectId: 'synthetic-one' };
const DEVICE = '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607';
const OTHER_DEVICE = '9b8a7c6d-1e2f-4a3b-9c4d-5e6f708192a3';

let root: string;
let stores: SyntheticStores;
/** A project store, and an export of it that no test changes. */
let store: string;
let first: { readonly file: string; readonly report: MemoryAkbReport };
let pilot: string;
/** The file that a test exports to. */
let file: string;

function copyOf(path: string, sql = ''): string {
  const copy = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
  for (const suffix of ['', '-wal']) {
    if (existsSync(`${path}${suffix}`)) copyFileSync(`${path}${suffix}`, `${copy}${suffix}`);
  }
  const db = new DatabaseSync(copy);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
  return copy;
}

const idOf = (name: string): string => String(stores.named.project.get(name)?.key['id']);

const exportFrom = (
  storePath: string,
  { scope = PROJECT, device = DEVICE } = {},
): Promise<MemoryAkbReport> =>
  exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device });

async function reading<T>(path: string, use: (reader: AkbReader) => Promise<T>): Promise<T> {
  const reader = await loadAkbEngine('akb').openStore(path);
  try {
    return await use(reader);
  } finally {
    await reader.close();
  }
}

function sourceOf(path: string) {
  const rows: MemoryCarriedRow[] = [];
  const report = exportMemoryTables(path, 'project', (row) => rows.push(row));
  return { rows, report, plan: planAkbEntries(rows, PROJECT) };
}

/** A folder's files with their bytes. */
const contents = () =>
  Object.fromEntries(
    readdirSync(pilot).map((name) => [name, readFileSync(join(pilot, name)).toString('base64')]),
  );

/** An AKB file with one change for each ref. */
async function fileWith(refs: readonly string[]): Promise<string> {
  const path = join(pilot, 'made.akb');
  const engine = loadAkbEngine('akb');
  const made = await engine.openForExport(path, { schema: MEMORY_AKB_SCHEMA });
  try {
    const space = memorySpace(PROJECT);
    const writer = {
      id: 'synthetic-writer',
      kind: 'system',
      audience: 'restricted',
      spaces: [space],
    } as const;
    const { entries } = sourceOf(store).plan;
    const records = refs.flatMap((ref, n) => {
      const entry = entries.filter(({ successor, to }) => !successor && !to)[n];
      if (!entry) return [];
      const { key, kind, title, audience, from, data } = entry;
      return {
        id: key,
        date: from,
        entry: { space, key, kind, title, audience, valid: { from }, data },
        sources: [{ type: 'system' as const, ref }],
      };
    });
    if (records.length > 0) {
      const { digest } = await engine.importRecords(made, writer, 'rows', records);
      await engine.importRecords(made, writer, 'rows', records, { apply: digest });
    }
  } finally {
    await made.close();
  }
  return path;
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'akb-origin-')));
  const dir = join(root, 'stores');
  mkdirSync(dir);
  stores = await buildSyntheticStores({ dir, seed: 11, rows: 20 });
  store = copyOf(stores.paths.project);
  const home = mkdtempSync(join(root, 'home-'));
  vi.stubEnv('CLEO_HOME', home);
  file = join(home, 'akb-pilot', 'project.akb');
  first = { file, report: await exportFrom(store) };
}, 300_000);

beforeEach(() => {
  const home = mkdtempSync(join(root, 'home-'));
  vi.stubEnv('CLEO_HOME', home);
  pilot = join(home, 'akb-pilot');
  file = join(pilot, 'project.akb');
});

afterEach(() => {
  during.proof = () => {};
  during.link = () => {};
  vi.unstubAllEnvs();
});

afterAll(() => {
  _resetDualScopeDbCache();
  rmSync(root, { recursive: true, force: true });
});

/** Put the first export in place, with its index. */
function placeFirst(): void {
  mkdirSync(pilot, { mode: 0o700 });
  copyFileSync(first.file, file);
  copyFileSync(`${first.file}.index.json`, `${file}.index.json`);
}

describe('the origin', () => {
  it('marks the rules of the plan, and the mark follows every change of them', () => {
    const folder = new URL('../', import.meta.url);
    const read = (path: string) =>
      readFileSync(new URL(path.replace(/\.js$/, '.ts'), folder), 'utf8').replaceAll('\r\n', '\n');
    // How rows are read, which of them and which parts stay, how dates are read, and what they become.
    const rules = ['./akb-plan.js', './export.js', './table-plan.js'];
    const dates = '../../store/sync/timestamp-canon.js';
    const strip = '../../store/sync/strip-values.js';
    const homes = '../../store/sync/home-paths.js';
    // What else they import raises errors, opens stores, or decides what `source` covers.
    const others = [
      '../../errors.js',
      '../../store/migration-safety.js',
      '../../store/open-cleo-db.js',
      '../../store/table-classification.js',
    ];
    const imported = rules.flatMap((path) =>
      [...read(path).matchAll(/ from '(\.[^']+)'/g)].map(([, from]) => from),
    );
    expect([...rules, dates, strip, ...others]).toEqual(expect.arrayContaining(imported));
    // When this fails, set MEMORY_PLAN_RULES to the value found: older files are then outdated.
    expect(MEMORY_PLAN_RULES).toBe(
      hash('sha256', [...rules, dates, strip, homes].map(read).join('\n')),
    );
  });

  it.each([
    ['nothing', ''],
    ['a name', 'office-laptop'],
    ['a hardware address', '00:1b:44:11:3a:b7'],
    ['a machine id', '0123456789abcdef0123456789abcdef'],
    ['a time-based UUID, which holds a hardware address', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'],
    ['upper case', DEVICE.toUpperCase()],
    ['more after it', `${DEVICE}0`],
    ['a line end after it', `${DEVICE}\n`],
  ])('refuses %s as the device label', async (_what, device) => {
    await expect(exportFrom(store, { device })).rejects.toThrow(
      /device label is not a random UUID/,
    );
    expect(existsSync(pilot)).toBe(false);
  });

  it('is on every change, and a change with another one or none fails the proof', async () => {
    const source = sourceOf(store);
    const origin = memoryOrigin(PROJECT, DEVICE, source.report);
    expect(first.report.origin).toEqual(origin);
    // The loader opens only files of the CLEO home that is set now.
    placeFirst();
    await reading(file, async (reader) => {
      expect(await readMemoryOrigin(reader)).toEqual(origin);
      const reasons = async (asked?: MemoryExportOrigin) => {
        const proof = await proveMemoryAkb(reader, PROJECT, {
          report: source.report,
          plan: source.plan,
          ...(asked ? { origin: asked } : {}),
        });
        return proof.changed.map(({ reason }) => reason);
      };
      const all = (await readAll(reader))['akb_changeset']?.length;
      const strangers = (count: number | undefined) => [
        `${count} changes do not name the origin of this export`,
      ];
      expect(await reasons()).toEqual([]);
      expect(await reasons({ ...origin, device: OTHER_DEVICE })).toEqual(strangers(all));
      expect(await reasons({ ...origin, replaces: origin.source })).toEqual(strangers(all));

      const other = originRef({ ...origin, device: OTHER_DEVICE });
      for (const evidence of [
        '[]',
        JSON.stringify([{ type: 'system', ref: 'cleo:memory-export' }]),
        JSON.stringify([{ type: 'system', ref: other }]),
        JSON.stringify([{ type: 'system', ref: originRef(origin), quote: 'more' }]),
      ]) {
        const restore = await alterRows(reader, (tables) => {
          Object.assign(tables['akb_changeset']?.at(-1) ?? {}, { evidence });
        });
        expect(await reasons(origin)).toEqual(strangers(1));
        expect(await reasons()).toEqual(strangers(1));
        expect(await readMemoryOrigin(reader)).toBeUndefined();
        restore();
      }
      vi.spyOn(reader, 'verifyIntegrity').mockResolvedValue(['a hash does not fit']);
      expect(await readMemoryOrigin(reader)).toBeUndefined();
    });
  }, 120_000);
});

describe('a file that is there', () => {
  it.each([
    ['another device', { device: OTHER_DEVICE }, 'it is from another device'],
    [
      'another project',
      { scope: { scope: 'project', projectId: 'synthetic-two' } },
      'it is from another project or store',
    ],
  ] as const)('is not replaced by an export of %s', async (_whose, who, why) => {
    placeFirst();
    const before = contents();
    await expect(exportFrom(store, who)).rejects.toMatchObject({
      code: 6,
      message: `${file} is not replaced: ${why}`,
    });
    expect(contents()).toEqual(before);
  });

  const ref = (device: string, rules: string | null = MEMORY_PLAN_RULES): string =>
    originRef({
      scope: memorySpace(PROJECT),
      device,
      source: 'a'.repeat(64),
      rules,
      replaces: null,
    });
  it.each([
    ['no change', []],
    ['changes without an origin', ['cleo:memory-export']],
    ['changes of two origins', [ref(DEVICE), ref(OTHER_DEVICE)]],
    ['one change without an origin', [ref(DEVICE), 'cleo:memory-export']],
  ])('is not replaced when it holds %s', async (_what, refs) => {
    file = await fileWith(refs);
    writeFileSync(`${file}.index.json`, 'a saved index');
    const before = contents();
    await expect(exportFrom(store)).rejects.toThrow('its changes do not all name one origin');
    expect(contents()).toEqual(before);
  });

  it('is replaced when all it holds has the same origin', async () => {
    file = await fileWith([ref(DEVICE), ref(DEVICE)]);
    expect((await exportFrom(store)).origin.replaces).toBe('a'.repeat(64));
  }, 120_000);

  it.each([
    ['no mark', null],
    ['another mark', 'c'.repeat(64)],
  ])(
    'is not current with %s of the rules, and is replaced',
    async (_what, rules) => {
      file = await fileWith([ref(DEVICE, rules)]);
      const origin = await reading(file, readMemoryOrigin);
      expect(origin?.rules).toBe(rules);
      // The rows are the same: only the mark tells such a file from one made now.
      const { report } = sourceOf(store);
      const same = memoryOrigin(PROJECT, DEVICE, report);
      expect(memoryFileState(same, PROJECT, report)).toBe('current');
      expect(memoryFileState({ ...same, rules }, PROJECT, report)).toBe('not current');
      expect((await exportFrom(store)).origin).toEqual({ ...same, replaces: 'a'.repeat(64) });
    },
    120_000,
  );

  // One of this device may be newer, and is not the one that the proven file says it replaced.
  it.each([
    ['of this device takes the place of the earlier file', DEVICE, true, 'proof'],
    ['of this device takes the free name', DEVICE, false, 'proof'],
    ['of this device takes the free name at the last moment', DEVICE, false, 'link'],
    ['of another device takes the place of the earlier file', OTHER_DEVICE, true, 'proof'],
    ['of another device takes the free name', OTHER_DEVICE, false, 'proof'],
    ['of another device takes the free name at the last moment', OTHER_DEVICE, false, 'link'],
  ] as const)(
    'is not replaced when one %s while the export runs',
    async (_when, device, earlier, moment) => {
      const other = await fileWith([ref(device)]);
      const [bytes, index] = [readFileSync(other), Buffer.from('its saved index')];
      if (earlier) {
        copyFileSync(first.file, file);
        copyFileSync(`${first.file}.index.json`, `${file}.index.json`);
      }
      let arrived = 0;
      during[moment] = () => {
        arrived++;
        rmSync(file, { force: true });
        writeFileSync(file, bytes, { mode: 0o600 });
        writeFileSync(`${file}.index.json`, index);
      };
      await expect(exportFrom(store)).rejects.toThrow('it has changed since this export began');
      expect(arrived).toBe(1);
      expect(readFileSync(file).equals(bytes)).toBe(true);
      expect(readFileSync(`${file}.index.json`).equals(index)).toBe(true);
      expect(readdirSync(pilot).sort()).toEqual([
        'made.akb',
        'project.akb',
        'project.akb.index.json',
      ]);
    },
    120_000,
  );
});

it('is not made of a store that has nothing to carry, as it could name no origin', async () => {
  const empty = copyOf(store);
  emptyTables(empty);
  await expect(exportFrom(empty)).rejects.toThrow('holds no row to carry');
  expect(readdirSync(pilot)).toEqual([]);
}, 120_000);

/** Delete every row of every table that an export reads. The tables stay as the product made them. */
function emptyTables(path: string): void {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    const triggers = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").all();
    for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
    for (const { table } of sourceOf(path).report.tables) db.exec(`DELETE FROM "${table}"`);
  } finally {
    db.close();
  }
  expect(sourceOf(path).report.tables.filter(({ rows }) => rows > 0)).toEqual([]);
}

/** Insert rows that were taken back from an export. */
function insertRows(path: string, rows: readonly MemoryCarriedRow[]): void {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    db.exec('BEGIN');
    for (const { table, cells } of rows) {
      const names = cells.map(({ column }) => `"${column}"`).join(', ');
      // Bytes go in as hex, so that empty text does not arrive as null.
      const places = cells.map(({ type }) => {
        if (type === 'text') return 'CAST(unhex(?) AS TEXT)';
        return type === 'blob' ? 'unhex(?)' : '?';
      });
      db.prepare(`INSERT INTO "${table}" (${names}) VALUES (${places.join(', ')})`).run(
        ...cells.map(({ value }) =>
          value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value,
        ),
      );
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

it('recovers: a second export holds the newer writes, an older copy is told from it, and its rows fill an empty store', async () => {
  placeFirst();
  const [gone, withdrawn, changed] = [
    idOf('brain_patterns:non-ascii'),
    idOf('brain_learnings:current'),
    idOf('docs_attachments:current'),
  ];
  const newer = copyOf(
    store,
    `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at)
       VALUES ('D-newer', 'technical', 'a newer decision', 'a reason', 'high', '2026-03-01 00:00:00');
     INSERT INTO brain_observations (id, type, title, narrative, created_at)
       VALUES ('O-newer', 'discovery', 'Newer', 'a newer note', '2026-03-01 00:00:00');
     INSERT INTO brain_usage_log (entry_id, task_id, used, outcome, created_at)
       SELECT 'O-newer', task_id, 1, 'success', '2026-03-01 00:00:00' FROM brain_usage_log LIMIT 1;
     INSERT INTO brain_memory_links (memory_type, memory_id, task_id, link_type, created_at)
       SELECT 'decision', 'D-newer', task_id, 'applies_to', '2026-03-01 00:00:00'
       FROM brain_memory_links LIMIT 1;
     UPDATE docs_attachments SET summary = 'a newer summary' WHERE id = '${changed}';
     DELETE FROM brain_page_nodes WHERE id = 'pattern:${gone}';
     DELETE FROM brain_patterns WHERE id = '${gone}';
     UPDATE brain_learnings SET peer_id = 'synthetic-peer' WHERE id = '${withdrawn}';`,
  );
  const now = sourceOf(newer);
  const older = first.report.origin;
  // Before any newer export there is no proof of an order.
  expect(memoryFileState(older, PROJECT, now.report)).toBe('not current');

  const second = await exportFrom(newer);
  expect(second.proof).toMatchObject({ ok: true, missing: [], changed: [], extra: [] });
  expect(second.origin).toEqual(memoryOrigin(PROJECT, DEVICE, now.report, older.source));

  // Every one of the writes is in the file, or has a reason why not.
  const back = await reading(file, takeBackMemoryRows);
  const cell = (table: string, key: string, value: string, wanted: string) => {
    const text = ({ cells }: MemoryCarriedRow, name: string): string => {
      const found = cells.find(({ column }) => column === name)?.value;
      return found instanceof Uint8Array ? Buffer.from(found).toString() : String(found);
    };
    return back
      .filter((row) => row.table === table && text(row, key) === value)
      .map((row) => text(row, wanted));
  };
  expect(cell('brain_decisions', 'id', 'D-newer', 'decision')).toEqual(['a newer decision']);
  expect(cell('brain_observations', 'id', 'O-newer', 'narrative')).toEqual(['a newer note']);
  expect(cell('brain_memory_links', 'memory_id', 'D-newer', 'link_type')).toEqual(['applies_to']);
  expect(cell('docs_attachments', 'id', changed, 'summary')).toEqual(['a newer summary']);
  expect(cell('brain_patterns', 'id', gone, 'id')).toEqual([]);
  expect(cell('brain_learnings', 'id', withdrawn, 'id')).toEqual([]);
  const heldBack = { table: 'brain_learnings', key: [withdrawn], reason: 'belongs to one peer' };
  expect(first.report.held).not.toContainEqual(heldBack);
  expect(second.held).toContainEqual(heldBack);
  const feedback = ({ tables }: MemoryAkbReport) =>
    tables.find(({ table }) => table === 'brain_usage_log');
  const [before, after] = [feedback(first.report), feedback(second)];
  expect(after).toMatchObject({ rows: Number(before?.rows) + 1, carried: 0 });
  expect(Object.values(after?.stays ?? {})).toEqual([after?.rows]);

  // The older copy is put back under the name of the newer one, and looks newer by its date.
  const newest = readFileSync(file);
  copyFileSync(first.file, file);
  expect(statSync(file).mtimeMs).toBeGreaterThanOrEqual(statSync(first.file).mtimeMs);
  const inPlace = await reading(file, readMemoryOrigin);
  if (!inPlace) throw new Error('the older copy names no origin');
  const state = (origin: MemoryExportOrigin, latest?: MemoryExportOrigin) =>
    memoryFileState(origin, PROJECT, now.report, latest);
  expect(state(second.origin)).toBe('current');
  expect(state(inPlace)).toBe('not current');
  expect(state(inPlace, second.origin)).toBe('direct predecessor');
  // Not named by the current export, or named by one that is not current or is from elsewhere.
  const digest = 'b'.repeat(64);
  expect(state(inPlace, { ...second.origin, replaces: digest })).toBe('not current');
  expect(state(inPlace, { ...second.origin, replaces: null })).toBe('not current');
  expect(state(inPlace, { ...second.origin, source: digest })).toBe('not current');
  expect(state(inPlace, { ...second.origin, device: OTHER_DEVICE })).toBe('not current');
  const elsewhere: MemoryStoreScope = { scope: 'project', projectId: 'synthetic-two' };
  expect(memoryFileState(second.origin, elsewhere, now.report)).toBe('not current');

  // SQLite has kept everything, so the next export is as good as the lost one.
  const third = await exportFrom(newer);
  expect(third.origin).toEqual(second.origin);
  writeFileSync(file, newest);

  const empty = copyOf(newer);
  emptyTables(empty);
  insertRows(empty, await reading(file, takeBackMemoryRows));
  const restored = new Map(sourceOf(empty).report.tables.map((table) => [table.table, table]));
  for (const { table, carried } of now.report.tables) {
    const kept = now.rows.filter(
      (row) => row.table === table && !now.plan.held.some((held) => held.row === row),
    );
    const expected = carried && {
      rows: kept.length,
      digest: combineDigests(kept.map(({ cells }) => cellsDigest(cells))),
    };
    expect([table, restored.get(table)?.carried]).toEqual([table, expected]);
  }
}, 120_000);

describe('in a fresh process', () => {
  /** What a file holds and how it stands to a store, alone and by the current export. */
  const CHILD = `
    import { writeFileSync } from 'node:fs';
    import { loadAkbEngine } from '../akb-engine.ts';
    import { memoryFileState, readMemoryOrigin, takeBackMemoryRows } from '../akb-proof.ts';
    import { exportMemoryTables } from '../export.ts';
    const [, , out, file, storePath, ...given] = process.argv;
    const [scope, latest] = given.map((one) => JSON.parse(one));
    const reader = await loadAkbEngine('akb').openStore(file);
    const origin = await readMemoryOrigin(reader);
    const counts = {};
    for (const { table } of await takeBackMemoryRows(reader)) counts[table] = (counts[table] ?? 0) + 1;
    await reader.close();
    const report = exportMemoryTables(storePath, scope.scope);
    const states = [undefined, latest].map((one) => memoryFileState(origin, scope, report, one));
    writeFileSync(out, JSON.stringify({ origin, counts, states }));
  `;
  let child: string;
  beforeAll(async () => {
    child = join(root, 'reopen.mjs');
    await bundleChild(CHILD, child);
  }, 60_000);

  it.each<MemoryStoreScope>([
    PROJECT,
    { scope: 'global' },
  ])('the older of two files of the $scope store is told from the newer, and each gives back its own rows', async (scope) => {
    const before = copyOf(stores.paths[scope.scope]);
    const after = copyOf(
      before,
      `INSERT INTO brain_observations (id, type, title, narrative, created_at)
           VALUES ('O-newer', 'discovery', 'Newer', 'a newer note', '2026-03-01 00:00:00');`,
    );
    const older = await exportFrom(before, { scope });
    const bytes = readFileSync(file);
    const newer = await exportFrom(after, { scope });
    const reopened = (): unknown => {
      const out = join(mkdtempSync(join(root, 'reopened-')), 'found.json');
      const given = [scope, newer.origin].map((one) => JSON.stringify(one));
      const run = spawnSync(process.execPath, [child, out, file, after, ...given], {
        encoding: 'utf8',
        env: process.env,
        timeout: 60_000,
      });
      expect(run.status, run.stderr).toBe(0);
      return JSON.parse(readFileSync(out, 'utf8'));
    };
    const countsOf = ({ tables }: MemoryAkbReport): Record<string, number> =>
      Object.fromEntries(
        tables.flatMap(({ table, carried }) => (carried > 0 ? [[table, carried]] : [])),
      );
    const counts = countsOf(older);
    const observations = Number(counts['brain_observations']);
    expect(observations).toBeGreaterThan(0);
    expect(countsOf(newer)).toEqual({ ...counts, brain_observations: observations + 1 });

    expect(reopened()).toEqual({
      origin: newer.origin,
      counts: countsOf(newer),
      states: ['current', 'current'],
    });
    writeFileSync(file, bytes);
    expect(reopened()).toEqual({
      origin: older.origin,
      counts,
      states: ['not current', 'direct predecessor'],
    });
  }, 120_000);

  it('tells an older file from the store after the setting went to sqlite and back, and with sqlite nobody looks at it', async () => {
    // Every file and database that is named to Node counts, whoever asks for it.
    const SWITCHED = `
      import { createRequire, syncBuiltinESMExports } from 'node:module';
      import { readMemoryBackendSetting } from '../../../config.ts';
      import { loadAkbEngine } from '../akb-engine.ts';
      import { exportMemoryToAkb } from '../akb-export.ts';
      import { memoryFileState, readMemoryOrigin } from '../akb-proof.ts';
      import { openCurrentMemoryExport } from '../akb-read.ts';
      import { exportMemoryTables } from '../export.ts';
      const load = createRequire(import.meta.url);
      const [fs, sqlite] = [load('node:fs'), load('node:sqlite')];
      const { writeFileSync } = fs;
      const [, , out, given] = process.argv;
      const { projectRoot, ...options } = JSON.parse(given);
      const { file, storePath, scope } = options;
      const looked = new Set();
      const note = (args) => {
        for (const arg of args.slice(0, 2)) {
          if (typeof arg !== 'string' && !(arg instanceof URL)) continue;
          if (String(arg).includes('akb-pilot')) looked.add(String(arg).split(/[\\\\/]/).at(-1));
        }
      };
      const watch = {
        apply: (real, self, args) => (note(args), Reflect.apply(real, self, args)),
        construct: (real, args, as) => (note(args), Reflect.construct(real, args, as)),
      };
      for (const from of [fs, fs.promises]) {
        for (const [name, real] of Object.entries(from)) {
          if (typeof real === 'function' && /^[a-z]/.test(name)) from[name] = new Proxy(real, watch);
        }
      }
      sqlite.DatabaseSync = new Proxy(sqlite.DatabaseSync, watch);
      syncBuiltinESMExports();

      const { backend } = await readMemoryBackendSetting(projectRoot);
      const attempt = async (ask) => {
        try {
          return await ask();
        } catch (error) {
          return error.codeName ?? error.message;
        }
      };
      const read = await attempt(async () => {
        const caller = () => ({ audience: 'personal' });
        await (await openCurrentMemoryExport({ ...options, backend, caller })).close();
        return 'answers';
      });
      const state = await attempt(async () => {
        const reader = await loadAkbEngine(backend).openStore(file);
        try {
          const origin = await readMemoryOrigin(reader);
          return memoryFileState(origin, scope, exportMemoryTables(storePath, scope.scope));
        } finally {
          await reader.close();
        }
      });
      // With akb this would replace the older file, which is what the next question is about.
      const written =
        backend === 'akb' || (await attempt(() => exportMemoryToAkb({ ...options, backend })));
      writeFileSync(out, JSON.stringify({ backend, read, state, written, looked: [...looked] }));
    `;
    const script = join(root, 'switched.mjs');
    await bundleChild(SWITCHED, script);

    placeFirst();
    const live = copyOf(store);
    writeFileSync(
      join(live, '..', 'project-info.json'),
      JSON.stringify({ projectId: 'synthetic-one' }),
    );
    const settings = mkdtempSync(join(root, 'settings-'));
    /** Set the provider, and ask in a process that has never seen another one. */
    const askWith = (backend: 'akb' | 'sqlite'): unknown => {
      writeFileSync(join(settings, 'config.json'), JSON.stringify({ brain: { backend } }));
      const out = join(settings, 'found.json');
      const given = {
        projectRoot: settings,
        storePath: live,
        scope: PROJECT,
        file,
        device: DEVICE,
      };
      const run = spawnSync(process.execPath, [script, out, JSON.stringify(given)], {
        encoding: 'utf8',
        env: { ...process.env, CLEO_DIR: settings },
        timeout: 60_000,
      });
      expect(run.status, run.stderr).toBe(0);
      return JSON.parse(readFileSync(out, 'utf8'));
    };
    const looked = expect.arrayContaining(['project.akb']);
    const stamps = () =>
      readdirSync(pilot).map((name) => {
        const { ino, mtimeNs, ctimeNs } = statSync(join(pilot, name), { bigint: true });
        return [name, ino, mtimeNs, ctimeNs];
      });

    expect(askWith('akb')).toEqual({
      backend: 'akb',
      read: 'answers',
      state: 'current',
      written: true,
      looked,
    });

    const before = { files: contents(), stamps: stamps() };
    const off = 'The AKB memory pilot is off: brain.backend is sqlite.';
    const refused = { backend: 'sqlite', read: off, state: off, written: off, looked: [] };
    expect(askWith('sqlite')).toEqual(refused);
    const db = new DatabaseSync(live);
    try {
      db.exec(`INSERT INTO brain_observations (id, type, title, narrative, created_at)
        VALUES ('O-newer', 'discovery', 'Newer', 'a newer note', '2026-03-01 00:00:00')`);
    } finally {
      db.close();
    }
    expect(askWith('sqlite')).toEqual(refused);
    expect({ files: contents(), stamps: stamps() }).toEqual(before);

    expect(askWith('akb')).toEqual({
      backend: 'akb',
      read: 'E_MEMORY_EXPORT_WITHHELD',
      state: 'not current',
      written: true,
      looked,
    });
  }, 180_000);
});

it('tells a copy of a store without its log from the store', async () => {
  const live = copyOf(store);
  const db = new DatabaseSync(live);
  try {
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
      INSERT INTO brain_observations (id, type, title, narrative, created_at)
        VALUES ('O-logged', 'discovery', 'Logged', 'only in the log', '2026-03-01 00:00:00');`);
    expect(statSync(`${live}-wal`).size).toBeGreaterThan(0);
    const without = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
    copyFileSync(live, without);
    const whole = memoryOrigin(PROJECT, DEVICE, sourceOf(live).report);
    const { report } = sourceOf(without);
    expect(memoryFileState(whole, PROJECT, report)).toBe('not current');
    // It is the store as it was before the write.
    expect(memoryFileState(first.report.origin, PROJECT, report)).toBe('current');
  } finally {
    db.close();
  }
});
