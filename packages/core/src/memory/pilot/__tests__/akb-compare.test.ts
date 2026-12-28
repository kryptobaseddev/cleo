/**
 * The comparison of both synthetic stores with their AKB exports, and with
 * exports that were damaged on purpose (T16245). Synthetic stores in temporary
 * folders only.
 *
 * @task T16245
 * @epic T14723
 */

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
import { dirname, join } from 'node:path';
import type { TableScope } from '@cleocode/contracts';
import type {
  MemoryAnswerTallies,
  MemoryComparison,
  MemoryQuestions,
} from '@cleocode/contracts/memory/akb-compare.js';
import type { MemoryAkbEntry, MemoryCarriedRow } from '@cleocode/contracts/memory/akb-export.js';
import type { MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { compareMemoryAkb } from '../akb-compare.js';
import { loadAkbEngine } from '../akb-engine.js';
import { exportMemoryToAkb, writeMemoryEntries } from '../akb-export.js';
import { MEMORY_AKB_SCHEMA, planAkbEntries } from '../akb-plan.js';
import { memoryOrigin } from '../akb-proof.js';
import { exportMemoryTables } from '../export.js';
import { buildSyntheticStores, type SyntheticStores } from './synthetic-store.js';

const SCOPES = ['project', 'global'] as const;
const DEVICE = '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607';
const scopeOf = (scope: TableScope): MemoryStoreScope =>
  scope === 'global' ? { scope } : { scope, projectId: 'synthetic-one' };

let root: string;
let home: string;
let stores: SyntheticStores;
/** Copies outside any folder named `.cleo`, and their exports. */
const paths = { project: '', global: '' };
const files = { project: '', global: '' };

const named = (scope: TableScope, name: string) => {
  const row = stores.named[scope].get(name);
  if (!row) throw new Error(`no synthetic row ${name}`);
  return row;
};
const idOf = (scope: TableScope, name: string): string => String(named(scope, name).key['id']);
const textOf = (scope: TableScope, name: string, column: string): string =>
  String(named(scope, name).inserted[column]);

function questionsFor(scope: TableScope): MemoryQuestions {
  const id = (name: string): string => idOf(scope, name);
  const node = (name: string): string => id(`brain_page_nodes:${name}`);
  const cases = ['current', 'ended', 'deleted', 'private', 'same-id', 'empty-text', 'long-text'];
  cases.push('non-ascii', 'crlf', 'superseded-first', 'superseded-second', 'superseded-last');
  const graph = [
    node('current'),
    node('observation-current'),
    node('observation-superseded-last'),
    node('observation-superseded-second'),
    node('observation-private'),
  ];
  return {
    fetch: ['decisions', 'patterns', 'learnings', 'observations'].flatMap((table) =>
      cases.map((name) => id(`brain_${table}:${name}`)),
    ),
    neighbours: graph,
    trace: graph,
    find: [
      textOf(scope, 'brain_decisions:current', 'decision'),
      textOf(scope, 'brain_observations:current', 'narrative'),
      textOf(scope, 'brain_observations:private', 'narrative'),
      'queue cache',
    ],
  };
}

const compare = (
  scope: TableScope,
  file: string = files[scope],
  questions: MemoryQuestions = questionsFor(scope),
): Promise<MemoryComparison> =>
  compareMemoryAkb({
    backend: 'akb',
    storePath: paths[scope],
    scope: scopeOf(scope),
    file,
    questions,
  });

/** Every finding that fails a comparison, by kind of row and of fault. */
function faultsOf(tallies: MemoryAnswerTallies): Record<string, readonly string[]> {
  return Object.fromEntries(
    Object.entries(tallies).flatMap(([kind, { missing, extra, changed, misplaced }]) =>
      Object.entries({ missing, extra, changed, misplaced })
        .filter(([, found]) => found.length > 0)
        .map(([fault, found]) => [`${kind} ${fault}`, found]),
    ),
  );
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'akb-compare-')));
  const dir = join(root, 'stores');
  mkdirSync(dir);
  stores = await buildSyntheticStores({ dir, seed: 11, rows: 20 });
  home = mkdtempSync(join(root, 'home-'));
  vi.stubEnv('CLEO_HOME', home);
  for (const scope of SCOPES) {
    paths[scope] = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
    for (const suffix of ['', '-wal']) {
      const from = `${stores.paths[scope]}${suffix}`;
      if (existsSync(from)) copyFileSync(from, `${paths[scope]}${suffix}`);
    }
    files[scope] = join(home, 'akb-pilot', `${scope}.akb`);
    await exportMemoryToAkb({
      backend: 'akb',
      storePath: paths[scope],
      scope: scopeOf(scope),
      file: files[scope],
      device: DEVICE,
    });
  }
}, 300_000);

afterAll(() => {
  vi.unstubAllEnvs();
  _resetDualScopeDbCache();
  rmSync(root, { recursive: true, force: true });
});

describe.each(SCOPES)('the finished export of the %s store', (scope) => {
  it('answers fetch, neighbours and trace as SQLite does, and writes nothing', async () => {
    const state = () => ({
      store: hash('sha256', readFileSync(paths[scope])),
      // An empty one holds no write.
      log: statSync(`${paths[scope]}-wal`, { throwIfNoEntry: false })?.size ?? 0,
      file: hash('sha256', readFileSync(files[scope])),
      beside: readdirSync(dirname(paths[scope])).filter(
        (name) => !/^cleo\.db(-wal|-shm)?$/.test(name),
      ),
      home: readdirSync(home, { recursive: true }).sort(),
    });
    const before = state();
    const found = await compare(scope);
    expect(state()).toEqual(before);

    expect(found).toMatchObject({ ok: true, unproven: [], disclosed: [], proof: { ok: true } });
    expect(found.find.flatMap(({ disclosed }) => disclosed)).toEqual([]);
    for (const tallies of [found.fetch, found.fetchThroughPlan, found.neighbours, found.trace]) {
      expect(faultsOf(tallies)).toEqual({});
    }
    // Patterns and learnings that were replaced say only that they have ended.
    const counts = (tallies: MemoryAnswerTallies) =>
      Object.values(tallies).map(({ same, staysInSqlite }) => [same, staysInSqlite.length]);
    /** Decisions and observations; then carried, replaced, ended, deleted and private. */
    const two = [
      [2 * 7, 0],
      [2 * 2, 0],
      [2, 0],
      [2, 0],
      [0, 2],
    ];
    const others = [
      [2 * 7, 0],
      [0, 0],
      [2 + 2 * 2, 0],
      [2, 0],
      [0, 2],
    ];
    const both = [
      [4 * 7, 0],
      [2 * 2, 0],
      [4 + 2 * 2, 0],
      [4, 0],
      [0, 4],
    ];
    const none = others.map(() => [0, 0]);
    // The product fetches no pattern and no learning of the global store.
    expect([counts(found.fetch), counts(found.fetchThroughPlan)]).toEqual(
      scope === 'global' ? [two, others] : [both, none],
    );
    const last = idOf(scope, 'brain_page_nodes:observation-superseded-last');
    expect(found.neighbours.replaced.same).toBe(2);
    expect(found.trace.replaced.same).toBeGreaterThan(2);
    // The learned edge is not carried, and the first of the bulk rows is private.
    const [current, seen] = ['current', 'observation-current'].map((name) =>
      idOf(scope, `brain_page_nodes:${name}`),
    );
    expect(found.neighbours.carried.staysInSqlite).toEqual([`${seen} co_retrieved ${current}`]);
    expect(found.trace.private.staysInSqlite.length).toBeGreaterThan(0);
    expect(found.trace.carried.staysInSqlite.length).toBeGreaterThan(0);
    expect(JSON.stringify(found.trace)).toContain(last);

    const [decision, observation, hidden] = found.find;
    expect(decision?.overlap[0]).toMatchObject({ name: current, sqlite: 1 });
    expect(observation?.overlap[0]).toMatchObject({ name: seen, sqlite: 1 });
    expect(hidden?.staysInSqlite).toContain(
      `observation:${idOf(scope, 'brain_observations:private')}`,
    );
    expect(found.index).toMatchObject({ hits: found.find.length, refusals: 0 });
    // No answer holds the text of a row.
    const words = textOf(scope, 'brain_observations:private', 'narrative');
    expect(
      JSON.stringify({ ...found, find: found.find.map(({ query: _, ...rest }) => rest) }),
    ).not.toContain(words);
  }, 120_000);
});

it('counts an index that AKB puts aside', async () => {
  const file = join(home, 'akb-pilot', 'refused.akb');
  copyFileSync(files.project, file);
  const saved = JSON.parse(readFileSync(`${files.project}.index.json`, 'utf8'));
  writeFileSync(`${file}.index.json`, JSON.stringify({ ...saved, digest: 'wrong' }));
  const { index, find } = await compare('project', file);
  expect(index).toEqual({ hits: 0, refusals: find.length, differing: [] });
}, 120_000);

it('does not pass when nothing is asked or no row is compared', async () => {
  const none = await compare('project', files.project, {
    fetch: [],
    neighbours: [],
    trace: [],
    find: [],
  });
  expect(none.ok).toBe(false);
  expect(none.unproven).toHaveLength(5 + 3);

  const nowhere = ['decision:D-does-not-exist'];
  const { ok, unproven } = await compare('project', files.project, {
    ...questionsFor('project'),
    neighbours: nowhere,
    trace: nowhere,
    find: ['zzzzunknownword'],
  });
  expect(ok).toBe(false);
  expect(unproven).toEqual([
    'neighbours: no row was compared',
    'trace: no row was compared',
    'find: no row was compared',
  ]);
}, 120_000);

it('reads no store in a folder named .cleo', async () => {
  await expect(
    compareMemoryAkb({
      backend: 'akb',
      storePath: stores.paths.project,
      scope: scopeOf('project'),
      file: files.project,
      questions: questionsFor('project'),
    }),
  ).rejects.toThrow('is in a folder named .cleo');
});

describe('a damaged export', () => {
  let count = 0;
  const id = (name: string): string => idOf('project', name);

  /** Compare the store with a file that holds these entries instead of its own. */
  async function compareWith(
    damage: (entries: readonly MemoryAkbEntry[]) => readonly MemoryAkbEntry[],
    source: (row: MemoryCarriedRow) => MemoryCarriedRow = (row) => row,
  ): Promise<MemoryComparison> {
    const rows: MemoryCarriedRow[] = [];
    const report = exportMemoryTables(paths.project, 'project', (row) => rows.push(source(row)));
    const { entries } = planAkbEntries(rows, scopeOf('project'));
    const file = join(home, 'akb-pilot', `damaged-${count++}.akb`);
    const engine = loadAkbEngine('akb');
    const store = await engine.openForExport(file, { schema: MEMORY_AKB_SCHEMA });
    try {
      const origin = memoryOrigin(scopeOf('project'), DEVICE, report);
      await writeMemoryEntries(engine, store, origin, damage(entries));
    } finally {
      await store.close();
    }
    const found = await compare('project', file);
    expect(found.ok).toBe(false);
    return found;
  }

  const isRow = ({ table, cells }: MemoryCarriedRow, wanted: string, key: string): boolean =>
    table === wanted &&
    cells.some(({ column, value }) => {
      return (
        column === 'id' && value instanceof Uint8Array && Buffer.from(value).toString() === key
      );
    });
  const withCell = (row: MemoryCarriedRow, column: string, value: Buffer | number) => ({
    ...row,
    cells: row.cells.map((cell) => (cell.column === column ? { ...cell, value } : cell)),
  });

  it('fails for a dropped entry', async () => {
    const gone = id('brain_decisions:crlf');
    const found = await compareWith((entries) =>
      entries.filter(({ row }) => !isRow(row, 'brain_decisions', gone)),
    );
    expect(faultsOf(found.fetch)).toEqual({ 'carried missing': [`decision:${gone}`] });
  }, 120_000);

  it('fails for a dropped link', async () => {
    const [last, second, first] = ['last', 'second', 'first'].map((name) =>
      id(`brain_page_nodes:observation-superseded-${name}`),
    );
    const found = await compareWith((entries) =>
      entries.filter((entry) => entry.id.join(' ') !== `${last} ${second} supersedes`),
    );
    expect(faultsOf(found.neighbours)).toEqual({
      'replaced missing': [`${last} supersedes ${second}`],
    });
    expect(faultsOf(found.trace)['replaced missing']).toEqual([
      `${last} ... ${second}`,
      `${last} ... ${first}`,
    ]);
    expect(faultsOf(found.fetch)).toEqual({});
  }, 120_000);

  it('fails for a changed text, and for a changed rank', async () => {
    const [text, node] = [id('brain_patterns:current'), id('brain_page_nodes:observation-current')];
    const found = await compareWith(
      (entries) => entries,
      (row) => {
        if (isRow(row, 'brain_patterns', text)) {
          return withCell(row, 'pattern', Buffer.from('synthetic words of another row'));
        }
        return isRow(row, 'brain_page_nodes', node) ? withCell(row, 'quality_score', 0.9) : row;
      },
    );
    expect(faultsOf(found.fetch)).toEqual({ 'carried changed': [`pattern:${text}`] });
    expect(faultsOf(found.trace)['carried misplaced']).toContain(`${node} ... ${node}`);
  }, 120_000);

  it('fails for a replaced entry that is shown as current', async () => {
    const second = id('brain_decisions:superseded-second');
    const found = await compareWith((entries) =>
      entries.map((entry): MemoryAkbEntry => {
        if (!isRow(entry.row, 'brain_decisions', second)) return entry;
        const { successor: _dropped, ...rest } = entry;
        return { ...rest, to: null };
      }),
    );
    // The one before it now leads to it, and not to the last.
    expect(faultsOf(found.fetch)).toEqual({
      'replaced changed': [
        `decision:${id('brain_decisions:superseded-first')}`,
        `decision:${second}`,
      ],
    });
  }, 120_000);

  it('fails for a private row that was let through', async () => {
    const hidden = id('brain_observations:private');
    const found = await compareWith(
      (entries) => entries,
      (row) =>
        isRow(row, 'brain_observations', hidden)
          ? withCell(row, 'peer_id', Buffer.from('global'))
          : row,
    );
    expect(found.disclosed).toEqual([`observation:${hidden}`]);
    expect(faultsOf(found.fetch)).toEqual({ 'private extra': [`observation:${hidden}`] });
    expect(found.find[2]?.disclosed).toEqual([`observation:${hidden}`]);
  }, 120_000);

  it('fails for a changed cell and a changed permission that no question asks for', async () => {
    const [note, opened] = [id('brain_sticky_notes:current'), id('brain_patterns:null-quality')];
    const found = await compareWith(
      (entries) =>
        entries.map((entry): MemoryAkbEntry => {
          if (!isRow(entry.row, 'brain_patterns', opened)) return entry;
          return { ...entry, audience: 'internal' };
        }),
      (row) =>
        isRow(row, 'brain_sticky_notes', note)
          ? withCell(row, 'content', Buffer.from('synthetic words of another note'))
          : row,
    );
    expect(found).toMatchObject({ unproven: [], disclosed: [], proof: { ok: false } });
    for (const tallies of [found.fetch, found.neighbours, found.trace]) {
      expect(faultsOf(tallies)).toEqual({});
    }
    expect(found.proof.changed.map(({ table, key }) => [table, ...key]).sort()).toEqual([
      ['brain_patterns', opened],
      ['brain_sticky_notes', note],
    ]);
  }, 120_000);
});
