/**
 * Tests for the auto-extract promotion fulfillment pipeline (T1903).
 *
 * Verifies that fulfillPromotionLog:
 * 1. Reads pending brain_promotion_log entries.
 * 2. Converts them into actual brain_learnings rows via storeLearning.
 * 3. Returns accurate AutoExtractMetrics (invocations, candidates, promoted, rejected).
 * 4. Skips already-fulfilled entries.
 * 5. Marks fulfilled entries in their rationale to prevent retries.
 * 6. Handles dedup correctly.
 *
 * @task T1903
 * @epic T1892
 */

import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

// ============================================================================
// Hoisted mocks — declared before any imports that use them
// ============================================================================

const { mockGetBrainDb, mockGetBrainNativeDb } = vi.hoisted(() => ({
  mockGetBrainDb: vi.fn().mockResolvedValue({}),
  mockGetBrainNativeDb: vi.fn(),
}));

vi.mock('../../store/memory-sqlite.js', () => ({
  getBrainDb: mockGetBrainDb,
  getBrainNativeDb: mockGetBrainNativeDb,
}));

const mockStoreLearning = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ id: 'L-test-001', stored: true }),
);
const mockStorePattern = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ id: 'P-test-001', stored: true }),
);
const mockCheckHashDedup = vi.hoisted(() => vi.fn().mockResolvedValue({ matched: false }));

vi.mock('../learnings.js', () => ({
  storeLearning: mockStoreLearning,
}));

vi.mock('../patterns.js', () => ({
  storePattern: mockStorePattern,
}));

vi.mock('../extraction-gate.js', () => ({
  checkHashDedup: mockCheckHashDedup,
}));

// ============================================================================
// Imports (after mocks)
// ============================================================================

import { fulfillPromotionLog } from '../brain-lifecycle.js';
import { PROMOTION_TABLES } from './helpers/promotion-tables.js';

// ============================================================================
// Helpers
// ============================================================================

const PROJECT_ROOT = '/fake/project';

interface PromotionLogFixture {
  id: string;
  observation_id: string;
  to_tier: string;
  score: number;
}

interface ObsFixture {
  id: string;
  type: string;
  title: string;
  narrative: string | null;
  created_at: string;
  citation_count: number;
}

/** A store in memory with these rows. */
function buildMockNativeDb(opts: {
  promotionLogRows: PromotionLogFixture[];
  observations: ObsFixture[];
}): DatabaseSync {
  const db = new DatabaseSync(':memory:'); // db-open-allowed: in-memory test fixture
  db.exec(PROMOTION_TABLES);
  for (const { id, observation_id, to_tier, score } of opts.promotionLogRows)
    db.prepare(
      `INSERT INTO brain_promotion_log (id, observation_id, to_tier, score, decided_by, rationale_json)
       VALUES (?, ?, ?, ?, 'composite-scorer', '{"decision":"promote"}')`,
    ).run(id, observation_id, to_tier, score);
  for (const o of opts.observations)
    db.prepare(
      `INSERT INTO brain_observations (id, type, title, narrative, created_at, citation_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(o.id, o.type, o.title, o.narrative, o.created_at, o.citation_count);
  return db;
}

/** A model that takes each text as the lesson. */
const asItIs = async (texts: Array<{ id: string; text: string }>): Promise<Map<string, string>> =>
  new Map(texts.map(({ id, text }) => [id, text]));

/** What each log entry says about its end, by id; `null` while it waits. */
const notes = (db: DatabaseSync): unknown[] =>
  db
    .prepare(
      `SELECT json_extract(rationale_json, '$.fulfilled.note') AS note,
              json_extract(rationale_json, '$.decision') AS decision
       FROM brain_promotion_log ORDER BY id`,
    )
    .all()
    .map(({ note, decision }) => (decision === 'promote' ? note : 'rationale lost'));

afterEach(() => {
  vi.clearAllMocks();
  // Restore default mock implementations after each test
  mockCheckHashDedup.mockResolvedValue({ matched: false });
  mockStoreLearning.mockResolvedValue({ id: 'L-test-001', stored: true });
  mockStorePattern.mockResolvedValue({ id: 'P-test-001', stored: true });
});

// ============================================================================
// Tests
// ============================================================================

describe('fulfillPromotionLog — T1903 auto-extract repair', () => {
  it('returns zero metrics when brain.db is unavailable', async () => {
    mockGetBrainNativeDb.mockReturnValue(null);

    const result = await fulfillPromotionLog(PROJECT_ROOT, asItIs);

    expect(result.invocations).toBe(0);
    expect(result.promoted).toBe(0);
  });

  it('does not hide a store that refuses its query (T16912)', async () => {
    const db = new DatabaseSync(':memory:'); // db-open-allowed: in-memory test fixture
    mockGetBrainNativeDb.mockReturnValue(db);
    await expect(fulfillPromotionLog(PROJECT_ROOT, asItIs)).rejects.toThrow('no such table');
  });

  it('promotes 5+ matching observations to learnings', async () => {
    const observations: ObsFixture[] = Array.from({ length: 6 }, (_, i) => ({
      id: `O-00${i}`,
      type: 'discovery',
      title: `Discovery ${i}`,
      narrative: `Important finding number ${i} about the codebase`,
      created_at: '2026-04-01 00:00:00',
      citation_count: i + 1,
    }));

    const promotionLogRows: PromotionLogFixture[] = observations.map((obs, i) => ({
      id: `promo-${i}`,
      observation_id: obs.id,
      to_tier: 'learning',
      score: 0.75,
    }));

    const db = buildMockNativeDb({ promotionLogRows, observations });
    mockGetBrainNativeDb.mockReturnValue(db);

    const result = await fulfillPromotionLog(PROJECT_ROOT, asItIs);

    expect(result.invocations).toBe(6);
    expect(result.candidates).toBe(6);
    expect(result.promoted).toBe(6);
    expect(result.rejected.dedup_hash).toBe(0);
    expect(result.rejected.store_error).toBe(0);
    expect(mockStoreLearning).toHaveBeenCalledTimes(6);
  });

  it('T15308 marks normalized merges fulfilled without counting them as promotions', async () => {
    const observations = ['one', 'two', 'three'].map((title, i) => ({
      id: `O-${i}`,
      type: 'discovery',
      title,
      narrative: title,
      created_at: '2026-04-01 00:00:00',
      citation_count: 4,
    }));
    const promotionLogRows: PromotionLogFixture[] = observations.map((obs, i) => ({
      id: `promo-${i}`,
      observation_id: obs.id,
      to_tier: i === 1 ? 'pattern' : 'learning',
      score: 0.8,
    }));
    const db = buildMockNativeDb({ promotionLogRows, observations });
    mockGetBrainNativeDb.mockReturnValue(db);
    mockStorePattern.mockResolvedValueOnce({ id: 'P-old', stored: false });
    mockStoreLearning.mockResolvedValueOnce({ id: 'L-old', stored: false });
    expect(await fulfillPromotionLog(PROJECT_ROOT, asItIs)).toMatchObject({
      promoted: 1,
      merged: 2,
      candidates: 3,
    });
    expect(notes(db)).toEqual(['merged', 'merged', 'stored']);
    expect((await fulfillPromotionLog(PROJECT_ROOT, asItIs)).promoted).toBe(0);
  });

  it('skips observations with no narrative or title', async () => {
    const observations: ObsFixture[] = [
      {
        id: 'O-empty',
        type: 'discovery',
        title: '',
        narrative: null,
        created_at: '2026-04-01 00:00:00',
        citation_count: 5,
      },
    ];
    const promotionLogRows: PromotionLogFixture[] = [
      {
        id: 'promo-empty',
        observation_id: 'O-empty',
        to_tier: 'learning',
        score: 0.8,
      },
    ];

    const db = buildMockNativeDb({ promotionLogRows, observations });
    mockGetBrainNativeDb.mockReturnValue(db);

    const result = await fulfillPromotionLog(PROJECT_ROOT, asItIs);

    expect(result.invocations).toBe(1);
    expect(result.promoted).toBe(0);
    expect(result.rejected.no_narrative).toBe(1);
    expect(mockStoreLearning).not.toHaveBeenCalled();
  });

  it('skips entries with hash dedup match', async () => {
    mockCheckHashDedup.mockResolvedValue({ matched: true, id: 'L-existing' });

    const observations: ObsFixture[] = [
      {
        id: 'O-dup',
        type: 'discovery',
        title: 'Dup',
        narrative: 'Already stored',
        created_at: '2026-04-01 00:00:00',
        citation_count: 3,
      },
    ];
    const promotionLogRows: PromotionLogFixture[] = [
      {
        id: 'promo-dup',
        observation_id: 'O-dup',
        to_tier: 'learning',
        score: 0.7,
      },
    ];

    const db = buildMockNativeDb({ promotionLogRows, observations });
    mockGetBrainNativeDb.mockReturnValue(db);

    const result = await fulfillPromotionLog(PROJECT_ROOT, asItIs);

    expect(result.invocations).toBe(1);
    expect(result.candidates).toBe(1);
    expect(result.promoted).toBe(0);
    expect(result.rejected.dedup_hash).toBe(1);
    expect(mockStoreLearning).not.toHaveBeenCalled();
  });

  it('routes pattern-tier observations to storePattern', async () => {
    const observations: ObsFixture[] = [
      {
        id: 'O-pat',
        type: 'feature',
        title: 'Pattern obs',
        narrative: 'Do X to achieve Y',
        created_at: '2026-04-01 00:00:00',
        citation_count: 4,
      },
    ];
    const promotionLogRows: PromotionLogFixture[] = [
      {
        id: 'promo-pat',
        observation_id: 'O-pat',
        to_tier: 'pattern',
        score: 0.72,
      },
    ];

    const db = buildMockNativeDb({ promotionLogRows, observations });
    mockGetBrainNativeDb.mockReturnValue(db);

    await fulfillPromotionLog(PROJECT_ROOT, asItIs);

    expect(mockStorePattern).toHaveBeenCalledTimes(1);
    expect(mockStoreLearning).not.toHaveBeenCalled();
  });

  it('counts store errors in rejected.store_error', async () => {
    mockStoreLearning.mockRejectedValueOnce(new Error('DB write failed'));

    const observations: ObsFixture[] = [
      {
        id: 'O-err',
        type: 'discovery',
        title: 'Err obs',
        narrative: 'Something important',
        created_at: '2026-04-01 00:00:00',
        citation_count: 2,
      },
    ];
    const promotionLogRows: PromotionLogFixture[] = [
      {
        id: 'promo-err',
        observation_id: 'O-err',
        to_tier: 'learning',
        score: 0.65,
      },
    ];

    const db = buildMockNativeDb({ promotionLogRows, observations });
    mockGetBrainNativeDb.mockReturnValue(db);

    const result = await fulfillPromotionLog(PROJECT_ROOT, asItIs);

    expect(result.rejected.store_error).toBe(1);
    expect(result.promoted).toBe(0);
    expect(notes(db)).toEqual([null]); // tried again in the next run
  });

  it('marks rows as fulfilled after successful store', async () => {
    const observations: ObsFixture[] = [
      {
        id: 'O-ok',
        type: 'bugfix',
        title: 'Fix obs',
        narrative: 'Fixed the critical bug',
        created_at: '2026-04-01 00:00:00',
        citation_count: 3,
      },
    ];
    const promotionLogRows: PromotionLogFixture[] = [
      {
        id: 'promo-ok',
        observation_id: 'O-ok',
        to_tier: 'learning',
        score: 0.8,
      },
    ];

    const db = buildMockNativeDb({ promotionLogRows, observations });
    mockGetBrainNativeDb.mockReturnValue(db);

    const result = await fulfillPromotionLog(PROJECT_ROOT, asItIs);

    expect(result.promoted).toBe(1);
    expect(notes(db)).toEqual(['stored']);
  });

  it('skips rows with no matching observation', async () => {
    const promotionLogRows: PromotionLogFixture[] = [
      {
        id: 'promo-missing',
        observation_id: 'O-nonexistent',
        to_tier: 'learning',
        score: 0.75,
      },
    ];

    const db = buildMockNativeDb({ promotionLogRows, observations: [] });
    mockGetBrainNativeDb.mockReturnValue(db);

    const result = await fulfillPromotionLog(PROJECT_ROOT, asItIs);

    expect(result.invocations).toBe(1);
    expect(result.rejected.other).toBe(1);
    expect(result.promoted).toBe(0);
    expect(notes(db)).toEqual(['observation-ended']);
  });
});
