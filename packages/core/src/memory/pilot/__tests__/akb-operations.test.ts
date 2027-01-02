/**
 * What find, fetch, timeline, trace, links and paging give in CLEO and in the AKB
 * pilot, one row for each difference with its reason (T16558). And that learning from
 * use stays in SQLite while the pilot is on.
 *
 * CLEO answers with the functions behind its commands, AKB with the checked reader of
 * an export. Each row is asked twice: of both sides, and once more as a negative control
 * that must give another answer. For rights, validity and the status the control is a changed
 * store: one memory in a copy is no longer private, no longer replaced, or says its status in
 * its text, and AKB answers from an export of that copy. In the other rows the control swaps an answer of one side
 * for a wrong one. That shows that the row can tell the two apart, not what another store
 * would give. The exports here are of a project store; both scopes are compared row by row in
 * akb-compare.test.ts.
 *
 * Synthetic stores in temporary folders only.
 *
 * @task T16558
 * @epic T14723
 */

import { hash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  BrainCompactHit,
  FetchBrainEntriesResult,
  TimelineBrainResult,
} from '@cleocode/contracts';
import type { MemoryCarriedRow } from '@cleocode/contracts/memory/akb-export.js';
import type { CurrentMemoryExport } from '@cleocode/contracts/memory/akb-read.js';
import type { MemoryBackendName } from '@cleocode/contracts/memory/backend.js';
import type { MemoryGraphTraceNode } from '@cleocode/contracts/operations/memory.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Text search only: no embedding model decides an answer here.
vi.mock('../../brain-similarity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../brain-similarity.js')>()),
  searchesWithProvider: () => true,
  searchSimilar: vi.fn(async () => []),
  searchSimilarWithStatus: vi.fn(async () => ({ results: [] })),
  searchSimilarAfterWords: vi.fn(async () => ({ results: [] })),
  searchSimilarOnDemand: vi.fn(async () => ({ status: 'no-vectors', results: [] })),
}));

import { readMemoryBackendSetting } from '../../../config.js';
import { createTestDb, type TestDbEnv } from '../../../store/__tests__/test-db-helper.js';
import { awaitBackgroundOps } from '../../../store/background-ops.js';
import { bindConduitDomain } from '../../../store/conduit-sqlite.js';
import { getBrainAccessor } from '../../../store/memory-accessor.js';
import { getBrainDb, getBrainNativeDb } from '../../../store/memory-sqlite.js';
import {
  memoryFetch,
  memoryFind,
  memoryGraphRelated,
  memoryGraphTrace,
  memoryTimeline,
} from '../../engine-compat.js';
import { trackMemoryUsage } from '../../quality-feedback.js';
import { recomputeDerivedQualities } from '../../quality-recompute.js';
import { retrieveWithBudget } from '../../retrieval/search.js';
import { loadAkbEngine } from '../akb-engine.js';
import { exportMemoryToAkb } from '../akb-export.js';
import { graphName, planAkbEntries, textOf } from '../akb-plan.js';
import { takeBackMemoryRows } from '../akb-proof.js';
import { openCurrentMemoryExport } from '../akb-read.js';
import { exportMemoryTables } from '../export.js';

const DEVICE = '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607';
const SCOPE = { scope: 'project', projectId: 'synthetic-one' } as const;

/** The pilot's folder in the CLEO home of a test store. */
const pilotOf = (env: TestDbEnv): string => join(env.tempDir, '.cleo-home', 'akb-pilot');

/** The store as it is now, outside any folder named .cleo, beside the name of its project. */
async function copyOf(env: TestDbEnv, change?: string): Promise<string> {
  // Its search table is made at the first use, and the plan asks for it.
  await bindConduitDomain(env.tempDir);
  const folder = mkdtempSync(join(env.tempDir, 'copy-'));
  for (const name of ['cleo.db', 'cleo.db-wal']) {
    const from = join(env.cleoDir, name);
    if (existsSync(from)) copyFileSync(from, join(folder, name));
  }
  writeFileSync(join(folder, 'project-info.json'), JSON.stringify(SCOPE));
  const store = join(folder, 'cleo.db');
  if (change !== undefined) {
    const db = new DatabaseSync(store);
    // A change that meets no row would be no control.
    expect(db.prepare(change).run().changes).toBe(1);
    db.close();
  }
  return store;
}

const pilot = (env: TestDbEnv, storePath: string, name = 'memory') => ({
  backend: 'akb' as const,
  storePath,
  scope: SCOPE,
  file: join(pilotOf(env), name + '.akb'),
  device: DEVICE,
});
const openPilot = (
  env: TestDbEnv,
  storePath: string,
  name?: string,
): Promise<CurrentMemoryExport> =>
  openCurrentMemoryExport({
    ...pilot(env, storePath, name),
    caller: () => ({ audience: 'personal', history: false }),
  });

/** What a function behind a command gives, once what it left to do is done. */
async function given<T>(asked: Promise<{ success: boolean; data?: unknown }>): Promise<T> {
  const answer = await asked;
  await awaitBackgroundOps();
  if (!answer.success) throw new Error(JSON.stringify(answer));
  return answer.data as T;
}

describe('what each operation gives in CLEO and in AKB', () => {
  /** Names are graph ids, such as decision:D-lock. */
  interface Cleo {
    fetch(ids: string[]): Promise<{ found: string[]; missing: string[]; said: string }>;
    find(words: string, limit?: number): Promise<string[]>;
    /** Each as its direction and the other end. */
    links(name: string): Promise<string[]>;
    trace(name: string, depth?: number): Promise<string[]>;
    timeline(id: string): Promise<string[]>;
  }
  interface Akb {
    fetch(name: string): Promise<{ found: string; said: unknown } | null>;
    find(words: string, limit?: number): Promise<string[]>;
    links(name: string): Promise<string[]>;
    trace(name: string): Promise<string[]>;
    routes: string[];
  }
  interface Sides {
    readonly cleo: Cleo;
    readonly akb: Akb;
  }
  interface Row {
    readonly operation: 'fetch' | 'find' | 'links' | 'trace' | 'timeline' | 'paging';
    readonly what: string;
    readonly verdict: 'equal' | 'different' | 'stays in SQLite';
    readonly reason: string;
    readonly ask: (sides: Sides) => Promise<{ cleo: unknown; akb: unknown }>;
    readonly gives: { readonly cleo: unknown; readonly akb: unknown };
    /** The negative control: the name of a changed store, or an answer swapped for a wrong one. */
    readonly wrong:
      | keyof typeof CHANGED
      | ((sides: Sides) => { cleo?: Partial<Cleo>; akb?: Partial<Akb> });
  }

  const CHANGED = {
    'no longer private': "UPDATE brain_observations SET peer_id = 'global' WHERE id = 'O-peer'",
    'no longer replaced':
      'UPDATE brain_decisions SET superseded_by = NULL, invalid_at = NULL, ' +
      "confirmation_state = 'proposed' WHERE id = 'D-old'",
    'says its status in the text':
      "UPDATE brain_decisions SET rationale = 'Two writers proposed it' WHERE id = 'D-lock'",
  } as const;

  const LOCK = 'decision:D-lock';
  const YEAR = 'decision:D-new';
  const COPY = 'observation:O-copy';
  const RULE = 'learning:L-rule';
  const HABIT = 'pattern:P-habit';
  const FOURTH = 'observation:O-fourth';
  const FIFTH = 'observation:O-fifth';
  const OLD = 'decision:D-old';
  const PEER = 'observation:O-peer';
  const TWICE = 'observation:O-twice';
  const CONFIG = 'observation:O-config';
  const DEPOT = 'observation:O-depot';
  const CONTEXT = 'observation:O-context';
  const SAID = 'Rotate the ledger under a lock\n\nTwo writers met';

  const TABLE: readonly Row[] = [
    {
      operation: 'fetch',
      what: 'one memory in force',
      verdict: 'equal',
      reason: 'Both say the same words.',
      ask: async ({ cleo, akb }) => ({
        cleo: (await cleo.fetch(['D-lock'])).said,
        akb: (await akb.fetch(LOCK))?.said,
      }),
      gives: { cleo: SAID, akb: SAID },
      wrong: ({ akb }) => ({ akb: { fetch: () => akb.fetch(YEAR) } }),
    },
    {
      operation: 'fetch',
      what: 'a memory that was replaced',
      verdict: 'different',
      reason: 'AKB leads to what applies now. The old words stay in SQLite and in the past.',
      ask: async ({ cleo, akb }) => ({
        cleo: (await cleo.fetch(['D-old'])).found,
        akb: (await akb.fetch(OLD))?.found,
      }),
      gives: { cleo: ['D-old'], akb: YEAR },
      wrong: 'no longer replaced',
    },
    {
      operation: 'fetch',
      what: 'two memories, one of a peer and one that does not exist',
      verdict: 'different',
      reason:
        'CLEO takes them in one call, gives what the peer keeps, and names what is missing. ' +
        'The reader takes one key a call, so that each answer has its own check, and what is ' +
        'private looks like what is missing.',
      ask: async ({ cleo, akb }) => {
        const { found, missing } = await cleo.fetch(['D-lock', 'O-copy', 'O-peer', 'D-none']);
        const each: Array<string | undefined> = [];
        for (const name of [LOCK, COPY, PEER, 'decision:D-none']) {
          each.push((await akb.fetch(name))?.found);
        }
        return { cleo: [found, missing], akb: each };
      },
      gives: {
        cleo: [['D-lock', 'O-copy', 'O-peer'], ['D-none']],
        akb: [LOCK, COPY, undefined, undefined],
      },
      wrong: 'no longer private',
    },
    {
      operation: 'find',
      what: 'a word as it stands, in a memory in force and in a replaced one',
      verdict: 'equal',
      reason:
        'Both find it, and leave out what was replaced. Several hits may stand in another order.',
      ask: async ({ cleo, akb }) => ({
        cleo: await cleo.find('archive'),
        akb: await akb.find('archive'),
      }),
      gives: { cleo: [YEAR], akb: [YEAR] },
      wrong: 'no longer replaced',
    },
    {
      operation: 'find',
      what: 'what is tied to a hit and does not hold the word',
      verdict: 'different',
      reason: 'CLEO adds it from the graph. AKB gives hits only, and its links lead on.',
      ask: async ({ cleo, akb }) => ({
        cleo: (await cleo.find('quokka')).sort(),
        akb: await akb.find('quokka'),
      }),
      gives: { cleo: [RULE, COPY, HABIT], akb: [COPY] },
      wrong: ({ akb }) => ({ cleo: { find: (words) => akb.find(words) } }),
    },
    {
      operation: 'find',
      what: 'another form of a word',
      verdict: 'different',
      reason: 'AKB compares the stems of English words, and CLEO the letters. A gain of AKB.',
      ask: async ({ cleo, akb }) => ({
        cleo: await cleo.find('archives'),
        akb: await akb.find('archives'),
      }),
      gives: { cleo: [], akb: [YEAR] },
      wrong: ({ cleo }) => ({ cleo: { find: () => cleo.find('archive') } }),
    },
    {
      operation: 'find',
      what: 'the beginning of a word',
      verdict: 'equal',
      reason:
        'Both find it. AKB does so only from three letters on, and only when nothing else ' +
        'matches. That is new in 0.16.0: 0.14.0 and 0.15.2 found nothing, a loss of AKB.',
      ask: async ({ cleo, akb }) => ({
        cleo: await cleo.find('arc'),
        akb: await akb.find('arc'),
      }),
      gives: { cleo: [YEAR], akb: [YEAR] },
      wrong: 'no longer replaced',
    },
    {
      operation: 'find',
      what: 'two letters that begin a word',
      verdict: 'different',
      reason: 'AKB completes a word from three letters on, and CLEO any. A loss of AKB.',
      ask: async ({ cleo, akb }) => ({ cleo: await cleo.find('ar'), akb: await akb.find('ar') }),
      gives: { cleo: [YEAR], akb: [] },
      wrong: ({ akb }) => ({ akb: { find: () => akb.find('arc') } }),
    },
    {
      operation: 'find',
      what: 'the beginning of a word that ends in s',
      verdict: 'different',
      reason:
        'AKB 0.16.0 takes the last s for a plural and cuts it before it looks for beginnings. ' +
        'Two letters are left here, too few. A loss of AKB, as with ses and obs.',
      ask: async ({ cleo, akb }) => ({ cleo: await cleo.find('bes'), akb: await akb.find('bes') }),
      gives: { cleo: [CONFIG], akb: [] },
      wrong: ({ akb }) => ({ akb: { find: () => akb.find('beside') } }),
    },
    {
      operation: 'find',
      what: 'the status of a memory, as a whole word and by its beginning',
      verdict: 'equal',
      reason:
        'Neither searches it. AKB searches the values of an entry, so the status is a name ' +
        'there. As a value it was found, as a whole word with AKB 0.14.0 already.',
      ask: async ({ cleo, akb }) => ({
        cleo: [await cleo.find('proposed'), await cleo.find('pro')],
        akb: [await akb.find('proposed'), await akb.find('pro')],
      }),
      gives: { cleo: [[], []], akb: [[], []] },
      wrong: 'says its status in the text',
    },
    {
      operation: 'find',
      what: 'a short beginning that several words share',
      verdict: 'different',
      reason:
        'Both find the same four memories and order them differently. CLEO has the one first ' +
        'that says such a word twice, AKB the one with the word that no other memory has.',
      ask: async ({ cleo, akb }) => ({ cleo: await cleo.find('con'), akb: await akb.find('con') }),
      gives: { cleo: [TWICE, CONTEXT, CONFIG, DEPOT], akb: [CONTEXT, TWICE, CONFIG, DEPOT] },
      wrong: ({ cleo }) => ({ akb: { find: (words) => cleo.find(words) } }),
    },
    {
      operation: 'find',
      what: 'a misspelt word',
      verdict: 'different',
      reason: 'AKB allows for a slip in a word, and CLEO does not. A gain of AKB.',
      ask: async ({ cleo, akb }) => ({
        cleo: await cleo.find('quokak'),
        akb: await akb.find('quokak'),
      }),
      gives: { cleo: [], akb: [COPY] },
      wrong: () => ({ akb: { find: async () => [] } }),
    },
    {
      operation: 'find',
      what: 'a memory of one peer',
      verdict: 'stays in SQLite',
      reason: 'It is private, and AKB could not erase it from a project space.',
      ask: async ({ cleo, akb }) => ({
        cleo: await cleo.find('numbatmarker'),
        akb: await akb.find('numbatmarker'),
      }),
      gives: { cleo: [PEER], akb: [] },
      wrong: 'no longer private',
    },
    {
      operation: 'links',
      what: 'the ties of a memory',
      verdict: 'different',
      reason:
        'Both show the ties in both directions. A learned tie stays in SQLite, as learning ' +
        'rewrites its weight in place.',
      ask: async ({ cleo, akb }) => ({ cleo: await cleo.links(COPY), akb: await akb.links(COPY) }),
      gives: {
        cleo: ['in ' + LOCK, 'out ' + RULE, 'out ' + HABIT],
        akb: ['in ' + LOCK, 'out ' + RULE],
      },
      wrong: ({ cleo }) => ({ akb: { links: (name) => cleo.links(name) } }),
    },
    {
      operation: 'trace',
      what: 'three steps from a memory',
      verdict: 'different',
      reason:
        'Same memories at the same distance, but CLEO also names the start and what only a ' +
        'learned tie reaches, which stays in SQLite.',
      ask: async ({ cleo, akb }) => ({ cleo: await cleo.trace(LOCK), akb: await akb.trace(LOCK) }),
      gives: {
        cleo: ['0 ' + LOCK, '1 ' + COPY, '2 ' + RULE, '2 ' + HABIT, '3 ' + FOURTH],
        akb: ['1 ' + COPY, '2 ' + RULE, '3 ' + FOURTH],
      },
      wrong: () => ({ akb: { trace: async () => ['1 ' + COPY] } }),
    },
    {
      operation: 'trace',
      what: 'more than three steps',
      verdict: 'stays in SQLite',
      reason: 'The reader goes as far as CLEO does when no depth is asked for, and no further.',
      ask: async ({ cleo, akb }) => ({
        cleo: (await cleo.trace(LOCK, 4)).includes('4 ' + FIFTH),
        akb: (await akb.trace(LOCK)).includes('4 ' + FIFTH),
      }),
      gives: { cleo: true, akb: false },
      wrong: ({ cleo }) => ({ akb: { trace: (name) => cleo.trace(name, 4) } }),
    },
    {
      operation: 'timeline',
      what: 'what was noted before and after a memory',
      verdict: 'stays in SQLite',
      reason: 'It orders all memories by date, which needs a query and not a key or words.',
      ask: async ({ cleo, akb }) => ({ cleo: await cleo.timeline('O-copy'), akb: akb.routes }),
      gives: { cleo: ['D-lock', '|', 'L-rule'], akb: ['close', 'get', 'links', 'search', 'trace'] },
      wrong: ({ akb }) => ({ akb: { routes: [...akb.routes, 'timeline'] } }),
    },
    {
      operation: 'paging',
      what: 'a further page of a search',
      verdict: 'equal',
      reason: 'Neither has one. A higher limit gives the same start and more after it.',
      ask: async (sides) => {
        const starts = async (find: Cleo['find']): Promise<boolean> => {
          const [one, more] = [await find('ledger', 1), await find('ledger', 10)];
          return one.length === 1 && more.length > 1 && one[0] === more[0];
        };
        return { cleo: await starts(sides.cleo.find), akb: await starts(sides.akb.find) };
      },
      gives: { cleo: true, akb: true },
      wrong: ({ akb }) => ({
        akb: { find: async (words, limit = 10) => (await akb.find(words, 10)).slice(-limit) },
      }),
    },
  ];

  let env: TestDbEnv;
  const readers: CurrentMemoryExport[] = [];
  let sides: Sides;
  const changed = new Map<string, Akb>();

  beforeAll(async () => {
    env = await createTestDb();
    await seedGraph(env.tempDir);

    // The key of a private memory is known from the store in which it is not private.
    const keys = new Map<string, string>();
    const names = new Map<string, string>();
    const nameOf = (key: string): string[] => {
      const name = names.get(key);
      return name === undefined ? [] : [name];
    };
    const keyOf = (name: string): string => keys.get(name) ?? keys.get(LOCK) + '-none';

    /** Exports a copy of the store, with this change made in it, and answers from that. */
    async function akbOf(file: string, change?: string): Promise<Akb> {
      const store = await copyOf(env, change);
      await exportMemoryToAkb(pilot(env, store, file));
      const reader = await openPilot(env, store, file);
      readers.push(reader);
      const rows: MemoryCarriedRow[] = [];
      exportMemoryTables(store, 'project', (row) => rows.push(row));
      for (const { row, key, kind } of planAkbEntries(rows, SCOPE).entries) {
        const name = graphName(row);
        if (name === undefined || kind === 'memory_node') continue;
        keys.set(name, key);
        names.set(key, name);
      }
      return {
        async fetch(name) {
          const entry = await reader.get(keyOf(name));
          return entry && { found: nameOf(entry.key).join(), said: entry.data['text'] };
        },
        find: async (words, limit) =>
          (await reader.search(words, limit)).flatMap(({ key }) => nameOf(key)),
        links: async (name) =>
          (await reader.links(keyOf(name)))
            .flatMap(({ from, to }) =>
              from === keyOf(name)
                ? nameOf(to).map((end) => 'out ' + end)
                : nameOf(from).map((end) => 'in ' + end),
            )
            .sort(),
        trace: async (name) =>
          (await reader.trace(keyOf(name)))
            .flatMap(({ key, depth }) => nameOf(key).map((found) => depth + ' ' + found))
            .sort(),
        routes: Object.keys(reader).sort(),
      };
    }

    const root = env.tempDir;
    const hits = ({ results }: { results: BrainCompactHit[] }) =>
      results.map(({ type, id }) => type + ':' + id);
    sides = {
      cleo: {
        async fetch(ids) {
          const got = await given<FetchBrainEntriesResult>(memoryFetch({ ids }, root));
          const [first] = got.results.map(({ data }) => data as Record<string, unknown>);
          return {
            found: got.results.map(({ id }) => id),
            missing: got.notFound,
            said: [first?.['decision'], first?.['rationale']].join('\n\n'),
          };
        },
        find: async (query, limit) => hits(await given(memoryFind({ query, limit }, root))),
        async links(nodeId) {
          const got = await given<{
            related: Array<{ node: { id: string }; direction: 'in' | 'out' }>;
          }>(memoryGraphRelated({ nodeId }, root));
          return got.related.map(({ node, direction }) => direction + ' ' + node.id).sort();
        },
        async trace(nodeId, maxDepth) {
          const got = await given<{ nodes: MemoryGraphTraceNode[] }>(
            memoryGraphTrace({ nodeId, maxDepth }, root),
          );
          return got.nodes.map(({ depth, id }) => depth + ' ' + id).sort();
        },
        async timeline(anchor) {
          const got = await given<TimelineBrainResult>(
            memoryTimeline({ anchor, depthBefore: 1, depthAfter: 1 }, root),
          );
          return [...got.before.map(({ id }) => id), '|', ...got.after.map(({ id }) => id)];
        },
      },
      akb: await akbOf('memory'),
    };
    for (const [name, change] of Object.entries(CHANGED)) {
      changed.set(name, await akbOf(name.replaceAll(' ', '-'), change));
    }
  }, 300_000);

  afterAll(async () => {
    for (const reader of readers) await reader.close();
    await env?.cleanup();
  });

  it('has a row for every operation, and a reason in every row', () => {
    expect([...new Set(TABLE.map(({ operation }) => operation))].sort()).toEqual([
      'fetch',
      'find',
      'links',
      'paging',
      'timeline',
      'trace',
    ]);
    expect(TABLE.filter(({ reason }) => reason === '')).toEqual([]);
    for (const { verdict, gives } of TABLE) {
      const alike = JSON.stringify(gives.cleo) === JSON.stringify(gives.akb);
      expect(alike).toBe(verdict === 'equal');
    }
  });

  it.each(TABLE)('$operation, $what: $verdict', async ({ ask, gives, wrong }) => {
    expect(await ask(sides)).toEqual(gives);
    const { cleo, akb } =
      typeof wrong === 'string' ? { cleo: {}, akb: changed.get(wrong) } : wrong(sides);
    const broken = { cleo: { ...sides.cleo, ...cleo }, akb: { ...sides.akb, ...akb } };
    expect(await ask(broken)).not.toEqual(gives);
  });

  async function seedGraph(root: string): Promise<void> {
    const accessor = await getBrainAccessor(root);
    const day = (n: number): string => '2026-03-0' + n + ' 00:00:00';
    const at = (n: number) => ({ createdAt: day(n), updatedAt: day(n), validAt: day(n) });
    const decision = { type: 'technical', confidence: 'high', qualityScore: 0.7 } as const;
    await accessor.addDecision({
      ...decision,
      ...at(3),
      id: 'D-lock',
      decision: 'Rotate the ledger under a lock',
      rationale: 'Two writers met',
    });
    await accessor.addDecision({
      ...decision,
      ...at(2),
      id: 'D-new',
      decision: 'Keep the archive for a year',
      rationale: 'The audit asks for it',
    });
    await accessor.addDecision({
      ...decision,
      ...at(1),
      id: 'D-old',
      decision: 'Keep the archive for a month',
      rationale: 'Disks were small',
      supersededBy: 'D-new',
      confirmationState: 'superseded',
      invalidAt: day(2),
    });
    const observation = { type: 'discovery', qualityScore: 0.7 } as const;
    const notes: ReadonlyArray<readonly [id: string, narrative: string, n: number, peer: string]> =
      [
        ['O-copy', 'The nightly quokka copy starts late', 4, 'global'],
        ['O-fourth', 'The mirror is a day behind', 6, 'global'],
        ['O-fifth', 'The mirror has another clock', 7, 'global'],
        ['O-peer', 'A numbatmarker for one peer', 8, 'synthetic-peer'],
        ['O-twice', 'The config names the config that comes next', 8, 'global'],
        ['O-config', 'A config lies beside each depot in the north', 8, 'global'],
        ['O-depot', 'Every depot of the south has a config of its own', 8, 'global'],
        ['O-context', 'The context of a parcel is its route', 8, 'global'],
      ];
    for (const [id, narrative, n, peerId] of notes) {
      await accessor.addObservation({
        ...observation,
        ...at(n),
        id,
        title: narrative,
        narrative,
        peerId,
      });
    }
    await accessor.addLearning({
      ...at(5),
      id: 'L-rule',
      insight: 'A ledger rotation needs an empty queue',
      source: 'synthetic',
      confidence: 0.7,
      qualityScore: 0.7,
    });
    await accessor.addPattern({
      id: 'P-habit',
      type: 'workflow',
      pattern: 'Check the clock before a ledger rotation',
      context: 'synthetic',
      extractedAt: day(9),
      updatedAt: day(9),
      validAt: day(9),
      qualityScore: 0.7,
    });

    for (const id of [LOCK, COPY, RULE, HABIT, FOURTH, FIFTH]) {
      const nodeType = id.slice(0, id.indexOf(':')) as 'decision' | 'learning';
      const dates = { createdAt: day(9), updatedAt: day(9), lastActivityAt: day(9) };
      await accessor.addPageNode({ ...dates, id, nodeType, label: id, qualityScore: 0.7 });
    }
    const tie = { weight: 1, createdAt: day(9) };
    for (const [fromId, toId] of [
      [LOCK, COPY],
      [COPY, RULE],
      [RULE, FOURTH],
      [FOURTH, FIFTH],
    ] as const) {
      await accessor.addPageEdge({ ...tie, fromId, toId, edgeType: 'supports' });
    }
    await accessor.addPageEdge({
      ...tie,
      fromId: COPY,
      toId: HABIT,
      edgeType: 'co_retrieved',
      plasticityClass: 'hebbian',
    });
  }
});

describe('learning from use while the pilot is on', () => {
  /** As in learning-baseline.test.ts: derived 0.52, and 0.57 after one success, against 0.541. */
  const USED = 'L-used';
  const RIVAL = 'L-rival';
  const QUERY = 'ledger rotation';
  const NOW = Date.parse('2026-06-01T00:00:00Z');
  const LOGS = ['brain_retrieval_log', 'brain_usage_log'] as const;

  let env: TestDbEnv | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    await env?.cleanup();
    env = undefined;
  });

  async function open(backend: MemoryBackendName) {
    env = await createTestDb();
    const { tempDir: root, cleoDir } = env;
    vi.stubEnv('CLEO_CONFIG_HOME', join(root, '.cleo-home'));
    if (backend === 'akb') {
      const config = join(cleoDir, 'config.json');
      const before: Record<string, unknown> = JSON.parse(readFileSync(config, 'utf8'));
      writeFileSync(config, JSON.stringify({ ...before, brain: { backend } }));
    }
    expect(await readMemoryBackendSetting(root)).toEqual({ backend });

    const accessor = await getBrainAccessor(root);
    const date = '2026-05-20 00:00:00';
    for (const [id, confidence, insight] of [
      [RIVAL, 0.73, 'ledger rotation needs a lock'],
      [USED, 0.7, 'ledger rotation needs a lock before the nightly copy starts'],
    ] as const) {
      await accessor.addLearning({
        id,
        insight,
        confidence,
        source: 'synthetic',
        citationCount: 3,
        createdAt: date,
        updatedAt: date,
        validAt: date,
        qualityScore: 0.6,
      });
    }
    await getBrainDb(root);
    const db = getBrainNativeDb(root);
    if (!db) throw new Error('brain store not opened');
    recomputeDerivedQualities(db, NOW);
    return { env, root, db };
  }
  type Opened = Awaited<ReturnType<typeof open>>;

  /** Find, fetch and pull as an agent does, report one success, and recompute. */
  async function use({ root, db }: Opened) {
    const count = () =>
      LOGS.map((table) => Number(db.prepare('SELECT COUNT(*) AS n FROM main.' + table).get()?.n));
    const order = async () => {
      const { entries } = await retrieveWithBudget(root, QUERY, 5000);
      await awaitBackgroundOps();
      return entries.map(({ id }) => id);
    };
    const [none, first] = [count(), await order()];
    await given(memoryFind({ query: QUERY }, root));
    await given(memoryFetch({ ids: [USED] }, root));
    await trackMemoryUsage(root, USED, true, 'T1', 'success');
    const counted = count();
    const learned = recomputeDerivedQualities(db, NOW);
    const rows = db
      .prepare('SELECT id, quality_score, citation_count FROM main.brain_learnings ORDER BY id')
      .all();
    return { none, first, counted, learned, rows, last: await order() };
  }

  it('is written to SQLite alone, and orders as it does with the pilot off', async () => {
    const off = await use(await open('sqlite'));
    // Without this the two could be alike because nothing was learned.
    expect(off).toMatchObject({ none: [0, 0], first: [RIVAL, USED], last: [USED, RIVAL] });
    expect(off.counted[0]).toBeGreaterThan(1);
    expect(off.counted[1]).toBe(1);
    expect(existsSync(pilotOf(env as TestDbEnv))).toBe(false);
    await env?.cleanup();

    const on = await open('akb');
    const store = await copyOf(on.env);
    await exportMemoryToAkb(pilot(on.env, store));
    const held = () =>
      readdirSync(pilotOf(on.env)).map((name) => [
        name,
        hash('sha256', readFileSync(join(pilotOf(on.env), name))),
      ]);
    const before = held();
    expect(before.length).toBeGreaterThan(0);
    expect(await use(on)).toEqual(off);
    expect(held()).toEqual(before);
  }, 120_000);

  it('answers after a use, withholds the export once that taught something, and carries it with the next', async () => {
    const on = await open('akb');
    const old = await copyOf(on.env);
    await exportMemoryToAkb(pilot(on.env, old));
    const memory = await openPilot(on.env, old);
    expect(await memory.search(QUERY)).toHaveLength(2);
    await memory.close();

    // Neither a find nor its line in the log of retrieval changes an answer (T16567).
    await given(memoryFind({ query: QUERY }, on.root));
    await trackMemoryUsage(on.root, USED, true, 'T1', 'success');
    const still = await openPilot(on.env, await copyOf(on.env));
    expect(await still.search(QUERY)).toHaveLength(2);
    await still.close();

    // The score that is made from the use does.
    recomputeDerivedQualities(on.db, NOW);
    const outdated = { codeName: 'E_MEMORY_EXPORT_WITHHELD' };
    await expect(openPilot(on.env, await copyOf(on.env))).rejects.toMatchObject(outdated);
    const now = await copyOf(on.env);
    await exportMemoryToAkb(pilot(on.env, now));
    const next = await openPilot(on.env, now);
    expect(await next.search(QUERY)).toHaveLength(2);
    await next.close();

    const reader = await loadAkbEngine('akb').openStore(pilot(on.env, now).file);
    try {
      const rows = await takeBackMemoryRows(reader);
      const scores = rows
        .filter(({ table }) => table === 'brain_learnings')
        .map((row) => [textOf(row, 'id'), Number(textOf(row, 'quality_score')).toFixed(3)]);
      expect(scores.sort()).toEqual([
        [RIVAL, '0.541'],
        [USED, '0.570'],
      ]);
      // The score goes along. Who used what, and when, does not.
      expect(rows.filter(({ table }) => /_log$/.test(table))).toEqual([]);
    } finally {
      await reader.close();
    }
  }, 120_000);
});
