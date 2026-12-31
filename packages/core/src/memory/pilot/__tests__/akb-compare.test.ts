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
import { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type {
  MemoryAnswerTallies,
  MemoryComparison,
  MemoryQuestions,
} from '@cleocode/contracts/memory/akb-compare.js';
import type {
  AkbPilotEngine,
  AkbReader,
  AkbSearchHit,
} from '@cleocode/contracts/memory/akb-engine.js';
import type { MemoryAkbEntry, MemoryCarriedRow } from '@cleocode/contracts/memory/akb-export.js';
import type { MemoryStoreScope } from '@cleocode/contracts/memory/backend.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache } from '../../../store/dual-scope-db.js';
import { compareMemoryAkb } from '../akb-compare.js';
import { loadAkbEngine } from '../akb-engine.js';
import { exportMemoryToAkb, writeMemoryEntries } from '../akb-export.js';
import { MEMORY_AKB_SCHEMA, planAkbEntries } from '../akb-plan.js';
import { memoryOrigin } from '../akb-proof.js';
import { exportMemoryTables } from '../export.js';
import { buildSyntheticStores, type SyntheticStores } from './synthetic-store.js';

type Search = AkbReader['search'];
/** What a test puts between the comparison and AKB's search. */
const during = vi.hoisted(() => ({
  search: (ask: Search, ...asked: Parameters<Search>): ReturnType<Search> => ask(...asked),
}));
const { search: untouched } = during;

vi.mock('../akb-engine.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../akb-engine.js')>();
  return {
    ...original,
    loadAkbEngine: (backend: string | undefined): AkbPilotEngine => {
      const engine = original.loadAkbEngine(backend);
      return {
        ...engine,
        openStore: async (path) => {
          const reader = await engine.openStore(path);
          const ask = reader.search.bind(reader);
          reader.search = (...asked) => during.search(ask, ...asked);
          return reader;
        },
      };
    },
  };
});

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

afterEach(() => {
  during.search = untouched;
});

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
    expect(found.find.flatMap(({ disclosed, outdated }) => [...disclosed, ...outdated])).toEqual(
      [],
    );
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
    expect(found.neighbours.replaced.same).toBe(2);
    // Same rows are counted, not named. `current` and `observation-current` reach each
    // other; the last and the second of the chain each reach all three of it, one carried.
    expect([found.trace.carried.same, found.trace.replaced.same]).toEqual([2 * 2 + 2, 2 * 2]);
    // The learned edge is not carried, and the first of the bulk rows is private.
    const [current, seen] = ['current', 'observation-current'].map((name) =>
      idOf(scope, `brain_page_nodes:${name}`),
    );
    expect(found.neighbours.carried.staysInSqlite).toEqual([`${seen} co_retrieved ${current}`]);
    expect(found.trace.private.staysInSqlite.length).toBeGreaterThan(0);
    expect(found.trace.carried.staysInSqlite.length).toBeGreaterThan(0);

    const [decision, observation, hidden] = found.find;
    expect(decision?.overlap[0]).toMatchObject({ name: current, sqlite: 1 });
    expect(observation?.overlap[0]).toMatchObject({ name: seen, sqlite: 1 });
    expect(hidden?.staysInSqlite).toContain(
      `observation:${idOf(scope, 'brain_observations:private')}`,
    );
    expect(found.index).toMatchObject({ hits: found.find.length, refusals: 0, bypassed: 0 });
    // No answer holds the text of a row.
    const words = textOf(scope, 'brain_observations:private', 'narrative');
    expect(JSON.stringify(found)).not.toContain(words);
  }, 120_000);
});

it.each(
  SCOPES,
)('agrees that a row with a successor and no end date is replaced, in the %s store', async (kind) => {
  const storePath = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
  for (const suffix of ['', '-wal']) {
    const from = `${paths[kind]}${suffix}`;
    if (existsSync(from)) copyFileSync(from, `${storePath}${suffix}`);
  }
  // Patterns and learnings have no column that names a successor.
  const db = new DatabaseSync(storePath);
  try {
    const observe = db.prepare(
      `INSERT INTO brain_observations (id, type, title, narrative, created_at, superseded_by)
         VALUES (?, 'discovery', 'Half replaced', ?, ?, ?)`,
    );
    const decide = db.prepare(
      `INSERT INTO brain_decisions
         (id, type, decision, rationale, confidence, created_at, superseded_by)
         VALUES (?, 'process', ?, 'synthetic', 'high', ?, ?)`,
    );
    const [older, newer] = ['2026-03-01 00:00:00', '2026-03-02 00:00:00'];
    observe.run('O-half-new', 'the newer note', newer, null);
    observe.run('O-half-old', 'the older note', older, 'O-half-new');
    observe.run('O-half-lost', 'its successor is gone', older, 'O-half-gone');
    decide.run('D-half-new', 'the newer choice', newer, null);
    decide.run('D-half-old', 'the older choice', older, 'D-half-new');
  } finally {
    db.close();
  }
  const file = join(home, 'akb-pilot', `half-${kind}.akb`);
  const scope = scopeOf(kind);
  await exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device: DEVICE });
  const questions = questionsFor(kind);
  const added = ['O-half-new', 'O-half-old', 'O-half-lost', 'D-half-new', 'D-half-old'];
  const fetch = [...questions.fetch, ...added];
  // Words that the replaced rows share with the newer one.
  const find = [...questions.find, 'half replaced', 'choice'];
  const found = await compareMemoryAkb({
    backend: 'akb',
    storePath,
    scope,
    file,
    questions: { ...questions, fetch, find },
  });
  expect(found).toMatchObject({ ok: true, unproven: [], disclosed: [], proof: { ok: true } });
  expect(found.find.flatMap(({ disclosed, outdated }) => [...disclosed, ...outdated])).toEqual([]);
  expect(found.index.differing).toEqual([]);
  for (const tallies of [found.fetch, found.fetchThroughPlan, found.neighbours, found.trace]) {
    expect(faultsOf(tallies)).toEqual({});
  }
  // The three replaced rows count with those of the store that have an end date.
  expect(found.fetch.replaced.same).toBe(2 * 2 + 3);
  const answers = found.find.slice(-2).map(({ overlap, misses, extras }) => ({
    both: overlap.map(({ name }) => name),
    one: [...misses.map(({ name }) => name), ...extras],
  }));
  expect(answers[0]?.both).toContain('observation:O-half-new');
  expect(answers[1]?.both).toContain('decision:D-half-new');
  const listed = answers.flatMap(({ both, one }) => [...both, ...one]);
  for (const name of ['observation:O-half-old', 'observation:O-half-lost', 'decision:D-half-old']) {
    expect(listed).not.toContain(name);
  }
}, 120_000);

it('counts an index that AKB puts aside', async () => {
  const file = join(home, 'akb-pilot', 'refused.akb');
  copyFileSync(files.project, file);
  const saved = JSON.parse(readFileSync(`${files.project}.index.json`, 'utf8'));
  writeFileSync(`${file}.index.json`, JSON.stringify({ ...saved, digest: 'wrong' }));
  const { ok, index, find } = await compare('project', file);
  const refusals = find.length;
  expect(index).toEqual({ hits: 0, refusals, bypassed: 0, differing: [], rescored: [] });
  expect(ok).toBe(true);
}, 120_000);

it('counts an index that AKB never looks into', async () => {
  // AKB takes no index for so many answers at once.
  during.search = async (ask, actor, query, opts) => {
    if (!opts?.index) return ask(actor, query, opts);
    return (await ask(actor, query, Object.create(opts, { limit: { value: 300 } }))).slice(0, 200);
  };
  const { index, find } = await compare('project');
  const bypassed = find.length;
  expect(index).toEqual({ hits: 0, refusals: 0, bypassed, differing: [], rescored: [] });
}, 120_000);

it('fails when the index answers otherwise, down to the last place', async () => {
  const [first, second] = questionsFor('project').find;
  during.search = async (ask, actor, query, opts) => {
    const hits = await ask(actor, query, opts);
    if (!opts?.index) return hits;
    if (query === first) return [...hits.slice(0, -2), ...hits.slice(-2).reverse()];
    return query === second ? hits.map((hit) => ({ ...hit, score: hit.score + 1 })) : hits;
  };
  const found = await compare('project');
  expect(found.index).toMatchObject({ differing: [0], rescored: [1] });
  expect(found).toMatchObject({ ok: false, unproven: [], disclosed: [], proof: { ok: true } });

  // Other scores alone are no fault.
  during.search = async (ask, actor, query, opts) => {
    const hits = await ask(actor, query, opts);
    return opts?.index ? hits.map((hit) => ({ ...hit, score: hit.score + 1 })) : hits;
  };
  expect(await compare('project')).toMatchObject({ ok: true, index: { differing: [] } });
}, 120_000);

it('fails when a search finds what is closed to its reader, or lies in another space', async () => {
  const rows: MemoryCarriedRow[] = [];
  exportMemoryTables(paths.project, 'project', (row) => rows.push(row));
  const { entries } = planAkbEntries(rows, scopeOf('project'));
  const closed = entries.find(({ kind, audience }) => {
    return kind === 'memory_tie' && audience === 'restricted';
  });
  if (!closed) throw new Error('the plan closes no tie');
  const [first] = questionsFor('project').find;
  const elsewhere: string[] = [];
  during.search = async (ask, actor, query, opts) => {
    const hits = await ask(actor, query, opts);
    const [hit] = hits;
    if (query !== first || !hit) return hits;
    if (opts?.index) return [...hits, { ...hit, key: closed.key }];
    elsewhere.push(`main/${hit.key}`);
    return [...hits, { ...hit, space: 'main' }];
  };
  const result = await compare('project');
  expect(result).toMatchObject({ ok: false, unproven: [], disclosed: [], proof: { ok: true } });
  for (const tallies of [result.fetch, result.neighbours, result.trace]) {
    expect(faultsOf(tallies)).toEqual({});
  }
  expect(elsewhere).toHaveLength(1);
  expect(result.find[0]?.disclosed).toEqual([...elsewhere, closed.key]);
}, 120_000);

it('fails when both searches find what was replaced, or old words under a current key', async () => {
  const rows: MemoryCarriedRow[] = [];
  exportMemoryTables(paths.project, 'project', (row) => rows.push(row));
  const { entries } = planAkbEntries(rows, scopeOf('project'));
  // Open to the same readers as what replaced it, so only its time closes it.
  const replaced = entries.find(({ row, audience, successor }) => {
    return row.table === 'brain_decisions' && audience !== 'restricted' && successor !== undefined;
  });
  const seen = idOf('project', 'brain_observations:current');
  const current = entries.find(({ row, id }) => {
    return row.table === 'brain_observations' && id.join() === seen;
  });
  if (!replaced?.to || !current) throw new Error('the plan lacks a replaced or a current row');
  const words = String(replaced.data.text);
  // Short enough for AKB to show all of it, so its words are not what fails.
  expect(words.length).toBeLessThan(240);

  const [first, second] = questionsFor('project').find;
  // Its own kind, title and words, so that only its time is wrong.
  const { key, kind, title } = replaced;
  during.search = async (ask, actor, query, opts) => {
    const hits = await ask(actor, query, opts);
    const [hit] = hits;
    if (query === first && hit) return [...hits, { ...hit, key, kind, title, snippet: words }];
    if (query !== second) return hits;
    return hits.map((one) => (one.key === current.key ? { ...one, snippet: words } : one));
  };
  const found = await compare('project');
  // Both searches agree, and nothing else is wrong.
  expect(found).toMatchObject({
    ok: false,
    unproven: [],
    disclosed: [],
    index: { differing: [], rescored: [] },
    proof: { ok: true },
  });
  expect(found.find.flatMap(({ disclosed }) => disclosed)).toEqual([]);
  expect(found.find.map(({ outdated }) => outdated)).toEqual([
    [`decision:${replaced.id.join()}`],
    [`observation:${seen}`],
    [],
    [],
  ]);
}, 120_000);

it.each<[what: string, change: (hit: AkbSearchHit) => Partial<AkbSearchHit>]>([
  ['nothing but the sign of a cut', () => ({ snippet: '…' })],
  ['a short text that was cut', ({ snippet }) => ({ snippet: `${snippet[0]}…` })],
  ['another title', () => ({ title: 'Memory of another kind' })],
  ['another kind', () => ({ kind: 'memory_decision' })],
])(
  'fails when both searches show %s',
  async (_what, change) => {
    const [, second] = questionsFor('project').find;
    const seen = `observation:${idOf('project', 'brain_observations:current')}`;
    const words = textOf('project', 'brain_observations:current', 'narrative');
    let changed = 0;
    during.search = async (ask, actor, query, opts) => {
      const hits = await ask(actor, query, opts);
      if (query !== second) return hits;
      return hits.map((hit) => {
        if (hit.kind !== 'memory_observation' || !hit.snippet.endsWith(words)) return hit;
        changed++;
        return { ...hit, ...change(hit) };
      });
    };
    const found = await compare('project');
    // Once in each search, which agree.
    expect(changed).toBe(2);
    expect(found).toMatchObject({ ok: false, index: { differing: [] }, proof: { ok: true } });
    expect(found.find.map(({ outdated }) => outdated)).toEqual([[], [seen], [], []]);
  },
  120_000,
);

it('passes a long text that AKB cuts beside a character of two units', async () => {
  const storePath = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
  for (const suffix of ['', '-wal']) {
    const from = `${paths.project}${suffix}`;
    if (existsSync(from)) copyFileSync(from, `${storePath}${suffix}`);
  }
  const db = new DatabaseSync(storePath);
  try {
    const add = db.prepare(
      `INSERT INTO brain_observations (id, type, title, narrative, created_at)
         VALUES (?, 'discovery', 'Lighthouse', ?, '2026-03-01 00:00:00')`,
    );
    // One unit apart, so the cut halves a character in one of the two.
    add.run('O-border-one', `lighthouse ${'\u{1F600}'.repeat(200)}`);
    add.run('O-border-two', `lighthouse  ${'\u{1F600}'.repeat(200)}`);
  } finally {
    db.close();
  }
  const file = join(home, 'akb-pilot', 'border.akb');
  const scope = scopeOf('project');
  await exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device: DEVICE });
  const snippets = new Map<string, string>();
  during.search = async (ask, ...asked) => {
    const hits = await ask(...asked);
    for (const { key, snippet } of hits) snippets.set(key, snippet);
    return hits;
  };
  const questions = questionsFor('project');
  const found = await compareMemoryAkb({
    backend: 'akb',
    storePath,
    scope,
    file,
    questions: { ...questions, find: [...questions.find, 'lighthouse'] },
  });
  const last = found.find.at(-1);
  const names = [...(last?.overlap.map(({ name }) => name) ?? []), ...(last?.extras ?? [])];
  expect(names.sort()).toEqual(['observation:O-border-one', 'observation:O-border-two']);
  const cut = [...snippets.values()].filter((snippet) => /^lighthouse/i.test(snippet));
  expect(cut.map(({ length }) => length).sort()).toEqual([239, 240]);
  expect(found.find.flatMap(({ outdated }) => outdated)).toEqual([]);
  expect(found.ok).toBe(true);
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

  it('names an older memory link as SQLite alone, and fails when AKB lost its row (T16478)', async () => {
    const decision = id('brain_decisions:current');
    const reached = `${id('brain_page_nodes:current')} ... task:T1`;
    const isLink = ({ row, id: key }: MemoryAkbEntry): boolean =>
      row.table === 'brain_memory_links' && key.includes(decision);
    const storePath = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
    for (const suffix of ['', '-wal']) {
      const from = `${paths.project}${suffix}`;
      if (existsSync(from)) copyFileSync(from, `${storePath}${suffix}`);
    }
    const db = new DatabaseSync(storePath);
    try {
      db.exec(
        `INSERT INTO tasks_tasks (id, title, status, priority, type, created_at, updated_at)
           VALUES ('T1', 'Synthetic task', 'pending', 'medium', 'task', '2026-03-01', '2026-03-01')`,
      );
      db.prepare(
        `INSERT INTO brain_memory_links (memory_type, memory_id, task_id, link_type, created_at)
           VALUES ('decision', ?, 'T1', 'produced_by', '2026-03-01 00:00:00')`,
      ).run(decision);
    } finally {
      db.close();
    }
    const kept = paths.project;
    paths.project = storePath;
    try {
      const file = join(home, 'akb-pilot', 'old-link.akb');
      const scope = scopeOf('project');
      await exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device: DEVICE });
      const whole = await compare('project', file);
      expect(whole).toMatchObject({ ok: true, proof: { ok: true } });
      expect(Object.values(whole.trace).flatMap((tally) => tally.staysInSqlite)).toContain(reached);

      const lost = await compareWith((entries) => {
        expect(entries.some(isLink)).toBe(true);
        return entries.filter((entry) => !isLink(entry));
      });
      expect(lost.proof).toMatchObject({ ok: false });
      expect(JSON.stringify(lost.proof)).toContain('brain_memory_links');
    } finally {
      paths.project = kept;
    }
  }, 120_000);

  it('fails for the edge of a removed link, which AKB would still show (T16478)', async () => {
    const storePath = join(mkdtempSync(join(root, 'copy-')), 'cleo.db');
    for (const suffix of ['', '-wal']) {
      const from = `${paths.project}${suffix}`;
      if (existsSync(from)) copyFileSync(from, `${storePath}${suffix}`);
    }
    const asked = id('brain_page_nodes:current');
    const target = 'task:T-unlinked';
    const db = new DatabaseSync(storePath);
    try {
      db.exec(
        `INSERT INTO brain_page_nodes (id, node_type, label, quality_score, created_at)
           VALUES ('${target}', 'task', 'Unlinked', 0.7, '2026-03-01 00:00:00')`,
      );
      db.prepare(
        `INSERT INTO brain_page_edges (from_id, to_id, edge_type, weight, provenance, created_at)
           VALUES (?, ?, 'applies_to', 1, 'memory-link', '2026-03-01 00:00:00')`,
      ).run(asked, target);
    } finally {
      db.close();
    }
    const kept = paths.project;
    paths.project = storePath;
    try {
      const file = join(home, 'akb-pilot', 'removed-link.akb');
      const scope = scopeOf('project');
      await exportMemoryToAkb({ backend: 'akb', storePath, scope, file, device: DEVICE });
      const found = await compare('project', file);
      expect(found.ok).toBe(false);
      expect(Object.values(found.trace).flatMap(({ extra }) => extra)).toContain(
        `${asked} ... ${target}`,
      );
    } finally {
      paths.project = kept;
    }
  }, 120_000);

  it('fails for a reversed link, which only neighbours can see', async () => {
    const [last, second] = ['last', 'second'].map((name) =>
      id(`brain_page_nodes:observation-superseded-${name}`),
    );
    const turned = new Map([
      ['from', 'to'],
      ['to', 'from'],
      ['from_outside', 'to_outside'],
      ['to_outside', 'from_outside'],
    ]);
    const found = await compareWith((entries) =>
      entries.map((entry): MemoryAkbEntry => {
        if (entry.id.join(' ') !== `${last} ${second} supersedes`) return entry;
        const fields = Object.entries(entry.data);
        const data = Object.fromEntries(
          fields.map(([name, value]) => [turned.get(name) ?? name, value]),
        );
        return { ...entry, data };
      }),
    );
    expect(faultsOf(found.neighbours)).toEqual({
      'replaced missing': [`${last} supersedes ${second}`],
      'carried extra': [`${second} supersedes ${last}`],
    });
    // The product follows edges both ways.
    expect(faultsOf(found.trace)).toEqual({});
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
