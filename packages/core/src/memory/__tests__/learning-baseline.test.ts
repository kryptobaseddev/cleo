/**
 * Memory ranking learns from use, on SQLite alone: the baseline another memory
 * backend is compared with (design: akb-memory-pilot-design, decision 3).
 *
 * Every arm is a fresh synthetic store seeded with the same rows and dates, so
 * the only difference between two arms is the feedback. Emptying the usage log
 * after a recompute would prove nothing: the boosted score is already stored.
 *
 * @task T16118
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BrainCompactHit } from '@cleocode/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Text search only: no embedding model decides an order here.
vi.mock('../brain-similarity.js', async (original) => ({
  ...(await original<typeof import('../brain-similarity.js')>()),
  MEANING_HITS: 5,
  searchesWithProvider: () => true,
  searchSimilarAfterWords: vi.fn(async () => ({ results: [] })),
}));

import { captureProjectScope, worktreeScope } from '../../project-scope.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  getBrainAccessor,
  inGlobalCaptureFrame,
  insertModulatorRow,
  insertWeightHistoryRow,
} from '../../store/memory-accessor.js';
import { getBrainDb, getBrainNativeDb } from '../../store/memory-sqlite.js';
import { createBackup, restoreBackupById } from '../../system/backup.js';
import { searchBrain } from '../brain-search.js';
import {
  applyStdpPlasticity,
  getPlasticityStats,
  pruneStaleHistory,
  shouldRunPlasticity,
} from '../brain-stdp.js';
import { memoryFind } from '../engine-compat.js';
import { type MemoryOutcome, trackMemoryUsage } from '../quality-feedback.js';
import { type DerivedQualityResult, recomputeDerivedQualities } from '../quality-recompute.js';
import { logRetrieval } from '../retrieval/log-retrieval.js';
import { retrieveWithBudget } from '../retrieval/search.js';
import { nodesForRetrievals } from './helpers/retrieval-nodes.js';

/**
 * The fixed time of every recompute. A recompute stamps `updated_at`, and
 * retrieval adds 0.05 to a row updated in the last 7 days. That is more than the
 * learned difference, so this date stays in the past: only quality can decide.
 */
const NOW = Date.parse('2026-06-01T00:00:00Z');
const SEEDED_AT = '2026-05-20 00:00:00';
const QUERY = 'ledger rotation';
const DAY_MS = 24 * 60 * 60 * 1000;

/** A learning; its derived quality is `confidence * 0.7 + 0.03` before feedback. */
interface Seed {
  id: string;
  insight: string;
  confidence: number;
}

/** Derived 0.52 before feedback, 0.57 after one successful use. */
const USED: Seed = {
  id: 'L-used',
  insight: 'ledger rotation needs a lock before the nightly copy starts',
  confidence: 0.7,
};
/** Derived 0.541. Its shorter text also puts it first in the text search. */
const RIVAL: Seed = { id: 'L-rival', insight: 'ledger rotation needs a lock', confidence: 0.73 };

/** One report of use, as an agent or a task completion records it. */
interface Feedback {
  id: string;
  used: boolean;
  outcome: MemoryOutcome;
}

const SUCCESS: Feedback = { id: USED.id, used: true, outcome: 'success' };

let env: TestDbEnv | undefined;

async function closeStore(): Promise<void> {
  await env?.cleanup();
  env = undefined;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeStore();
});

/** Open a fresh project store with its own empty global store; one at a time. */
async function openStore(seeds: readonly Seed[] = []): Promise<string> {
  await closeStore();
  env = await createTestDb();
  const accessor = await getBrainAccessor(env.tempDir);
  for (const seed of seeds) {
    await accessor.addLearning({
      ...seed,
      source: 'synthetic',
      citationCount: 3,
      createdAt: SEEDED_AT,
      updatedAt: SEEDED_AT,
      validAt: SEEDED_AT,
      // Differs from every derived score, so each arm rewrites every row.
      qualityScore: 0.6,
    });
  }
  return env.tempDir;
}

async function brain(root: string): Promise<DatabaseSync> {
  await getBrainDb(root);
  const db = getBrainNativeDb(root);
  if (!db) throw new Error('brain store not opened');
  nodesForRetrievals(db);
  return db;
}

function learnings(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT id, insight, source, confidence, citation_count, created_at, updated_at,
              quality_score, memory_tier, memory_type, verified
       FROM main.brain_learnings ORDER BY id`,
    )
    .all();
}

function quality(db: DatabaseSync, id: string): number {
  const score = learnings(db).find((row) => row.id === id)?.quality_score;
  if (typeof score !== 'number') throw new Error(`no quality score on ${id}`);
  return score;
}

interface Arm {
  root: string;
  db: DatabaseSync;
  before: ReturnType<typeof learnings>;
  first: DerivedQualityResult;
}

/** Seed one copy, report the feedback, recompute once at the fixed time. */
async function runArm(seeds: readonly Seed[], feedback: readonly Feedback[]): Promise<Arm> {
  const root = await openStore(seeds);
  const db = await brain(root);
  const before = learnings(db);
  for (const f of feedback) await trackMemoryUsage(root, f.id, f.used, 'T1', f.outcome);
  return { root, db, before, first: recomputeDerivedQualities(db, NOW) };
}

async function budgetOrder(root: string): Promise<string[]> {
  return (await retrieveWithBudget(root, QUERY, 5000)).entries.map((entry) => entry.id);
}

async function findOrder(root: string): Promise<string[]> {
  const found = await memoryFind({ query: QUERY }, root);
  if (!found.success) throw new Error(JSON.stringify(found.error));
  const { results } = found.data as { results: BrainCompactHit[] };
  return results.map((hit) => hit.id);
}

describe('one successful use against none', () => {
  it('raises the quality by 0.05, and only on the used row', async () => {
    const control = await runArm([RIVAL, USED], []);
    const without = { used: quality(control.db, USED.id), rival: quality(control.db, RIVAL.id) };
    // Both candidates are recalled, and the unused one leads without feedback.
    expect(await budgetOrder(control.root)).toEqual([RIVAL.id, USED.id]);

    const learned = await runArm([RIVAL, USED], [SUCCESS]);
    expect(learned.before).toEqual(control.before);
    expect(learned.first).toEqual({ updated: 2, boosted: 1, penalized: 0 });
    expect(without.used).toBeCloseTo(0.52, 9);
    expect(quality(learned.db, USED.id) - without.used).toBeCloseTo(0.05, 9);
    expect(quality(learned.db, RIVAL.id)).toBe(without.rival);
    expect((await budgetOrder(learned.root)).sort()).toEqual([RIVAL.id, USED.id]);
  });

  it('flips the order in retrieveWithBudget (T16113)', async () => {
    const learned = await runArm([RIVAL, USED], [SUCCESS]);
    expect(await budgetOrder(learned.root)).toEqual([USED.id, RIVAL.id]);
  });

  it('changes nothing on a second recompute', async () => {
    const { db } = await runArm([RIVAL, USED], [SUCCESS]);
    const settled = learnings(db);
    expect(recomputeDerivedQualities(db, NOW)).toEqual({ updated: 0, boosted: 0, penalized: 0 });
    expect(learnings(db)).toEqual(settled);
  });
});

type MemoryTable = 'decisions' | 'learnings' | 'observations' | 'patterns';

/** What a test may set apart from the shared values of {@link addTwin}. */
interface TwinDates {
  created?: string;
  updated?: string;
  sourceConfidence?: 'owner' | 'agent' | 'speculative';
}

/** Add a row whose text and citations are the same for every id of a table. */
async function addTwin(
  root: string,
  table: MemoryTable,
  id: string,
  qualityScore: number | null,
  { created = SEEDED_AT, updated = SEEDED_AT, sourceConfidence = 'agent' }: TwinDates = {},
): Promise<void> {
  const accessor = await getBrainAccessor(root);
  const text = 'ledger rotation needs a lock';
  const shared = {
    id,
    qualityScore,
    citationCount: 3,
    updatedAt: updated,
    validAt: created,
    sourceConfidence,
  };
  if (table === 'decisions') {
    await accessor.addDecision({
      ...shared,
      type: 'technical',
      decision: text,
      rationale: 'synthetic',
      confidence: 'medium',
      createdAt: created,
    });
  } else if (table === 'learnings') {
    await accessor.addLearning({
      ...shared,
      insight: text,
      source: 'synthetic',
      confidence: 0.7,
      createdAt: created,
    });
  } else if (table === 'observations') {
    await accessor.addObservation({
      ...shared,
      type: 'discovery',
      title: text,
      narrative: text,
      createdAt: created,
    });
  } else {
    await accessor.addPattern({
      ...shared,
      type: 'workflow',
      pattern: text,
      context: 'synthetic',
      extractedAt: created,
    });
  }
}

/** Count LIKE searches; for the LIKE strategy, make every full-text query fail. */
function searchBy(strategy: 'FTS' | 'LIKE', db: DatabaseSync): { likeReads: () => number } {
  const prepare = db.prepare.bind(db);
  let likeReads = 0;
  vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    if (strategy === 'LIKE' && sql.includes(' MATCH ?')) throw new Error('FTS unavailable');
    if (sql.includes(' LIKE ? OR ')) likeReads++;
    return prepare(sql);
  });
  return { likeReads: () => likeReads };
}

describe.each(['FTS', 'LIKE'] as const)('stored quality in retrieveWithBudget, %s', (strategy) => {
  describe.each<MemoryTable>([
    'decisions',
    'learnings',
    'observations',
    'patterns',
  ])('%s', (table) => {
    // Twins differ only in id and quality, so each case also runs with the ids
    // swapped: only the stored quality can put a different one first.
    it.each([
      ['X-1', 'X-2'],
      ['X-2', 'X-1'],
    ])('scores by the stored value, null as 0.5, and hides a low one: %s first', async (high, low) => {
      const root = await openStore();
      await addTwin(root, table, 'X-1', high === 'X-1' ? 0.9 : 0.4);
      await addTwin(root, table, 'X-2', high === 'X-2' ? 0.9 : 0.4);
      await addTwin(root, table, 'X-null', null);
      await addTwin(root, table, 'X-hidden', 0.2);
      const { likeReads } = searchBy(strategy, await brain(root));

      const { entries } = await retrieveWithBudget(root, QUERY, 5000);
      expect(entries.map((entry) => entry.id)).toEqual([high, 'X-null', low]);
      // Text match 0.5 * weight 0.5 * quality; a pattern gets 0.1 on top.
      const boost = table === 'patterns' ? 0.1 : 0;
      for (const [i, quality] of [0.9, 0.5, 0.4].entries()) {
        expect(entries[i]?.score).toBeCloseTo(0.25 * quality + boost, 9);
      }
      expect(likeReads() > 0).toBe(strategy === 'LIKE');
    });

    it.each([
      ['X-1', 'X-2'],
      ['X-2', 'X-1'],
    ])('one successful use puts %s before its twin', async (used, other) => {
      const root = await openStore();
      await addTwin(root, table, 'X-1', 0.6);
      await addTwin(root, table, 'X-2', 0.6);
      const db = await brain(root);
      await trackMemoryUsage(root, used, true, 'T1', 'success');
      expect(recomputeDerivedQualities(db, NOW).boosted).toBe(1);
      expect(recomputeDerivedQualities(db, NOW).updated).toBe(0);
      const { likeReads } = searchBy(strategy, db);

      const { entries } = await retrieveWithBudget(root, QUERY, 5000);
      expect(entries.map((entry) => entry.id)).toEqual([used, other]);
      // A quality 0.05 higher, times the text score of 0.25.
      expect((entries[0]?.score ?? 0) - (entries[1]?.score ?? 0)).toBeCloseTo(0.0125, 9);
      expect(likeReads() > 0).toBe(strategy === 'LIKE');
    });
  });
});

describe.each(['FTS', 'LIKE'] as const)('stored quality of searched rows, %s', (strategy) => {
  it.each([
    ['X-1', 'X-2'],
    ['X-2', 'X-1'],
  ])('a budget for one entry keeps the better one: %s', async (high, low) => {
    const root = await openStore();
    await addTwin(root, 'learnings', 'X-1', high === 'X-1' ? 0.9 : 0.4);
    await addTwin(root, 'learnings', 'X-2', high === 'X-2' ? 0.9 : 0.4);
    searchBy(strategy, await brain(root));

    const all = await retrieveWithBudget(root, QUERY, 5000);
    expect(all.entries.map((entry) => entry.id)).toEqual([high, low]);
    const tight = await retrieveWithBudget(root, QUERY, all.entries[0]?.tokensEstimated);
    expect(tight.entries.map((entry) => entry.id)).toEqual([high]);
    expect(tight).toMatchObject({ tokensRemaining: 0, excluded: 1 });
  });

  it('searchBrain returns camelCase names and booleans', async () => {
    const root = await openStore();
    await addTwin(root, 'learnings', 'X-1', 0.9);
    searchBy(strategy, await brain(root));

    const [row] = (await searchBrain(root, QUERY, { tables: ['learnings'] })).learnings;
    expect(row).toMatchObject({
      qualityScore: 0.9,
      citationCount: 3,
      createdAt: SEEDED_AT,
      verified: false,
      actionable: false,
    });
    expect(row).not.toHaveProperty('quality_score');
  });
});

describe.each([
  'FTS',
  'LIKE',
] as const)('stored quality in memory find, %s (T16285)', (strategy) => {
  it.each<MemoryTable>([
    'decisions',
    'learnings',
    'observations',
    'patterns',
  ])('orders equal matches by quality, null as 0.5: %s', async (table) => {
    const root = await openStore();
    await addTwin(root, table, 'X-1', 0.35);
    await addTwin(root, table, 'X-2', 0.665);
    await addTwin(root, table, 'X-3', 0.49);
    await addTwin(root, table, 'X-null', null);
    await addTwin(root, table, 'X-hidden', 0.2);
    const { likeReads } = searchBy(strategy, await brain(root));

    expect(await findOrder(root)).toEqual(['X-2', 'X-null', 'X-3', 'X-1']);
    // The better row is also the one a limit keeps.
    const [kept] = (await searchBrain(root, QUERY, { tables: [table], limit: 1 }))[table];
    expect(kept?.id).toBe('X-2');
    expect(likeReads() > 0).toBe(strategy === 'LIKE');
  });

  it.each([
    ['X-1', 'X-2'],
    ['X-2', 'X-1'],
  ])('one successful use puts %s before its twin', async (used, other) => {
    const root = await openStore();
    await addTwin(root, 'learnings', 'X-1', 0.6);
    await addTwin(root, 'learnings', 'X-2', 0.6);
    const db = await brain(root);
    await trackMemoryUsage(root, used, true, 'T1', 'success');
    expect(recomputeDerivedQualities(db, NOW).boosted).toBe(1);
    searchBy(strategy, db);
    expect(await findOrder(root)).toEqual([used, other]);
  });
});

/** A date in the form SQLite stores, some days before now. */
const daysAgo = (days: number) =>
  new Date(Date.now() - days * DAY_MS).toISOString().replace('T', ' ').slice(0, 19);

describe.each(['FTS', 'LIKE'] as const)('find and context pull on one store, %s', (strategy) => {
  // Budget scores are 0.25 * quality, and 0.05 more after an update in the last 7 days.
  const RECENT: Array<[string, number]> = [
    ['X-best', 0.2375],
    ['X-new', 0.225],
    ['X-old', 0.2],
  ];
  const SETTLED: Array<[string, number]> = [
    ['X-best', 0.2375],
    ['X-old', 0.2],
    ['X-new', 0.175],
  ];

  describe.each<[string, MemoryTable, MemoryTable]>([
    ['one table', 'learnings', 'learnings'],
    ['decisions and learnings', 'decisions', 'learnings'],
    ['learnings and decisions', 'learnings', 'decisions'],
  ])('%s', (_name, table, oldTable) => {
    it.each([
      ['updated today: 0.7 passes 0.8', 0, RECENT],
      ['created today, updated a month ago: 0.8 stays before 0.7', 30, SETTLED],
    ])('%s', async (_case, updatedDaysAgo, expected) => {
      const root = await openStore();
      const old = { created: daysAgo(180), updated: daysAgo(180) };
      // Neither the date of creation nor the source decides between equal matches.
      await addTwin(root, oldTable, 'X-old', 0.8, { ...old, sourceConfidence: 'owner' });
      await addTwin(root, table, 'X-new', 0.7, {
        created: daysAgo(0),
        updated: daysAgo(updatedDaysAgo),
      });
      await addTwin(root, table, 'X-best', 0.95, { ...old, sourceConfidence: 'speculative' });
      searchBy(strategy, await brain(root));

      const { entries } = await retrieveWithBudget(root, QUERY, 5000);
      expect(entries.map((entry) => entry.id)).toEqual(expected.map(([id]) => id));
      for (const [i, [, score]] of expected.entries()) {
        expect(entries[i]?.score).toBeCloseTo(score, 9);
      }
      expect(await findOrder(root)).toEqual(expected.map(([id]) => id));
    });
  });
});

describe('feedback that must not raise the score', () => {
  // As long as USED, so the words match equally and one wrong boost would show in find.
  const EQUAL: Seed = {
    ...RIVAL,
    insight: 'ledger rotation needs a lock before the weekly copy starts',
  };
  const UNCHANGED = [RIVAL.id, USED.id];

  it('control: one success puts the used row first in find', async () => {
    const { root } = await runArm([USED, EQUAL], [SUCCESS]);
    expect(await findOrder(root)).toEqual([USED.id, RIVAL.id]);
  });

  it.each<[string, Feedback, number]>([
    ['failure only', { id: USED.id, used: true, outcome: 'failure' }, 0.47],
    ['unused in a successful task', { id: USED.id, used: false, outcome: 'success' }, 0.52],
    ['used with an unknown outcome', { id: USED.id, used: true, outcome: 'unknown' }, 0.52],
  ])('%s', async (_name, feedback, expected) => {
    const { root, db } = await runArm([USED, EQUAL], [feedback]);
    expect(quality(db, USED.id)).toBeCloseTo(expected, 9);
    expect(quality(db, RIVAL.id)).toBeCloseTo(0.541, 9);
    expect(await findOrder(root)).toEqual(UNCHANGED);
  });

  it('a success for the same id in the global store', async () => {
    const root = await openStore([USED, EQUAL]);
    const recorded = await inGlobalCaptureFrame((db) => {
      db.prepare(
        `INSERT INTO main.brain_usage_log (entry_id, task_id, used, outcome, created_at)
         VALUES (?, 'synthetic-project:T1', 1, 'success', '2026-05-21T00:00:00.000Z')`,
      ).run(USED.id);
      return db.prepare('SELECT COUNT(*) AS n FROM main.brain_usage_log').get()?.n;
    });
    expect(recorded).toBe(1);

    const db = await brain(root);
    expect(recomputeDerivedQualities(db, NOW).boosted).toBe(0);
    expect(quality(db, USED.id)).toBeCloseTo(0.52, 9);
    expect(await findOrder(root)).toEqual(UNCHANGED);
  });

  it('a success for the same id in another project', async () => {
    const root = await openStore([USED, EQUAL]);
    const other = join(root, 'other');
    mkdirSync(join(other, '.cleo'), { recursive: true });
    writeFileSync(join(other, '.cleo', 'project-id'), '5527a086-2b59-4866-b798-2acc3f9121c2\n');
    const recorded = await worktreeScope.run(captureProjectScope(other, undefined), async () => {
      const foreign = await brain(other);
      await trackMemoryUsage(other, USED.id, true, 'T1', 'success');
      return foreign.prepare('SELECT COUNT(*) AS n FROM main.brain_usage_log').get()?.n;
    });
    expect(recorded).toBe(1);

    const db = await brain(root);
    expect(recomputeDerivedQualities(db, NOW).boosted).toBe(0);
    expect(quality(db, USED.id)).toBeCloseTo(0.52, 9);
    expect(await findOrder(root)).toEqual(UNCHANGED);
  });
});

describe('memory find', () => {
  // Equally long texts: the words match equally, so quality orders these two (T16285).
  const BELOW: Seed = { id: 'L-below', insight: 'ledger rotation keeps a copy', confidence: 0.36 };
  const ABOVE: Seed = { id: 'L-above', insight: 'ledger rotation keeps a log', confidence: 0.42 };

  it.each<[string, Feedback[], string[]]>([
    ['no feedback: 0.282 is hidden, 0.324 is found', [], [ABOVE.id]],
    [
      'one success lifts 0.282 to 0.332',
      [{ id: BELOW.id, used: true, outcome: 'success' }],
      [BELOW.id, ABOVE.id],
    ],
    ['one failure drops 0.324 to 0.274', [{ id: ABOVE.id, used: true, outcome: 'failure' }], []],
  ])('%s', async (_name, feedback, expected) => {
    const { root } = await runArm([BELOW, ABOVE], feedback);
    expect(await findOrder(root)).toEqual(expected);
  });

  it('keeps the better word match first, with and without a use of the other', async () => {
    // The budget counts every text match alike, so there the same use flips the order.
    for (const feedback of [[], [SUCCESS]]) {
      const { root } = await runArm([USED, RIVAL], feedback);
      expect(await findOrder(root)).toEqual([RIVAL.id, USED.id]);
    }
  });

  it.each([
    ['better match stored first', ['X-short', 'X-long']],
    ['better match stored last', ['X-long', 'X-short']],
  ])('a much higher quality does not beat a better word match: %s', async (_name, ids) => {
    const root = await openStore();
    const accessor = await getBrainAccessor(root);
    for (const id of ids) {
      const short = id === 'X-short';
      await accessor.addLearning({
        id,
        insight: short ? RIVAL.insight : USED.insight,
        source: 'synthetic',
        confidence: 0.7,
        createdAt: SEEDED_AT,
        validAt: SEEDED_AT,
        qualityScore: short ? 0.35 : 0.95,
      });
    }
    expect(await findOrder(root)).toEqual(['X-short', 'X-long']);
  });

  it('orders equal matches of different tables by quality', async () => {
    for (const [decision, learning] of [
      [0.9, 0.4],
      [0.4, 0.9],
    ] as const) {
      const root = await openStore();
      await addTwin(root, 'decisions', 'X-decision', decision);
      await addTwin(root, 'learnings', 'X-learning', learning);
      expect(await findOrder(root)).toEqual(
        decision > learning ? ['X-decision', 'X-learning'] : ['X-learning', 'X-decision'],
      );
    }
  });

  // The time itself: scripts/bench/memory-find-quality.mjs.
  // A plan names each table and index scanned and each sort. The same plan on
  // the same store reads the same rows; those returned are fixed by LIMIT.
  it('ranking by quality adds no query, scan or sort', async () => {
    const root = await openStore();
    for (let i = 0; i < 12; i++) await addTwin(root, 'learnings', `X-${i}`, 0.3 + i / 20);
    const db = await brain(root);
    const search = () => searchBrain(root, QUERY, { limit: 5 });
    await search(); // The first search of a store also checks its indexes.

    /** Search once, with or without the quality terms, and record what SQLite was asked. */
    const measure = async (ranked: boolean) => {
      const prepare = db.prepare.bind(db);
      const queries: string[] = [];
      const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        const asked = ranked
          ? sql
          : sql.replace(/, \(COALESCE\(\w+\.quality_score.*? END\) DESC/, '');
        queries.push(asked);
        return prepare(asked);
      });
      const { learnings: hits } = await search();
      spy.mockRestore();
      const plans = queries
        .filter((sql) => sql.includes(' MATCH ?'))
        .map((sql) =>
          prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all()
            .map((step) => step.detail),
        );
      return { queries, plans, best: hits[0]?.id };
    };

    const plain = await measure(false);
    const ranked = await measure(true);
    expect(ranked.best).toBe('X-11');
    expect(plain.queries).not.toEqual(ranked.queries);
    expect(ranked.queries).toHaveLength(plain.queries.length);
    expect(ranked.plans).toHaveLength(4);
    expect(ranked.plans).toEqual(plain.plans);
  });
});

describe('the other learning tables', () => {
  const PAIR = ['O-first', 'O-second'];

  /** Two retrievals of the same pair, then one plasticity pass over them. */
  async function learnPair(root: string): Promise<void> {
    await brain(root); // gives each logged entry its node
    await logRetrieval(root, QUERY, PAIR, 'find', 100);
    await logRetrieval(root, QUERY, PAIR, 'find', 100);
    await applyStdpPlasticity(root);
  }

  it('retrieval_log feeds the learned edge and the gate; plasticity_events feed the statistics', async () => {
    const root = await openStore();
    const db = await brain(root);
    const edge = () =>
      db
        .prepare(
          `SELECT weight FROM main.brain_page_edges
           WHERE from_id = 'observation:O-first' AND to_id = 'observation:O-second'
             AND edge_type = 'co_retrieved'`,
        )
        .get()?.weight;

    // Control: with an empty log the same pass learns nothing.
    await applyStdpPlasticity(root);
    expect(edge()).toBeUndefined();
    expect((await getPlasticityStats(root)).totalEvents).toBe(0);

    await learnPair(root);
    expect(edge()).toBeGreaterThan(0);
    expect((await getPlasticityStats(root)).ltpCount).toBeGreaterThan(0);
    // Two retrievals are enough to run, but these two are counted, whatever happens to the events
    // (T16864).
    expect(await shouldRunPlasticity(root)).toBe(false);
    db.exec('DELETE FROM main.brain_plasticity_events');
    expect(await shouldRunPlasticity(root)).toBe(false);
    for (let i = 0; i < 2; i++) await logRetrieval(root, QUERY, PAIR, 'find', 100);
    expect(await shouldRunPlasticity(root)).toBe(true);
  });

  it('retention removes only aged history, and a backup restores all five tables', async () => {
    const root = await openStore([USED]);
    await learnPair(root);
    await trackMemoryUsage(root, USED.id, true, 'T1', 'success');
    // No code reads the rows of weight_history (beyond retention) or modulators.
    await insertWeightHistoryRow(root, {
      edgeFromId: 'observation:O-first',
      edgeToId: 'observation:O-gone',
      edgeType: 'co_retrieved',
      weightBefore: 0.01,
      weightAfter: 0,
      deltaWeight: -0.01,
      eventKind: 'prune',
    });
    await insertModulatorRow(root, { modulatorType: 'task_verified', valence: 1 });

    const live = join(root, '.cleo', 'cleo.db');
    const tables = () => {
      const db = new DatabaseSync(live, { readOnly: true });
      try {
        // A later open may fill the sync identity of a row, so it is left out.
        const all = (table: string) =>
          db
            .prepare(`SELECT * FROM ${table} ORDER BY id`)
            .all()
            .map((row) => ({ ...row, uid: undefined, birth_fp: undefined }));
        return {
          retrievals: all('brain_retrieval_log'),
          usage: all('brain_usage_log'),
          events: all('brain_plasticity_events'),
          weights: all('brain_weight_history'),
          modulators: all('brain_modulators'),
        };
      } finally {
        db.close();
      }
    };
    const saved = tables();
    for (const rows of Object.values(saved)) expect(rows.length).toBeGreaterThan(0);
    const { backupId } = await createBackup(root, { type: 'snapshot' });

    const later = Date.now() + 60 * DAY_MS;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
    await pruneStaleHistory(root, { retentionDays: 30 });
    clock.mockRestore();
    expect(tables()).toEqual({
      ...saved,
      events: [],
      weights: saved.weights.filter((row) => 'event_kind' in row && row.event_kind === 'prune'),
    });

    const db = await brain(root);
    for (const table of ['retrieval_log', 'usage_log', 'weight_history', 'modulators']) {
      db.exec(`DELETE FROM main.brain_${table}`);
    }
    const restored = await restoreBackupById(root, { backupId, cwd: root });
    expect(restored.store?.restored).toBe(true);
    expect(tables()).toEqual(saved);
  });
});
