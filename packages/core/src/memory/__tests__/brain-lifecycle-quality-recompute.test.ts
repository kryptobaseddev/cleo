/**
 * Dream-cycle Step 2 quality recompute is idempotent (T13059).
 *
 * Runs against the real migrated brain schema: scores derive from stored
 * inputs, never from the stored score, and a second run writes no row.
 *
 * @task T13059
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { typedAll } from '../../store/typed-query.js';
import { recomputeQualityScores } from '../brain-lifecycle.js';
import {
  computeLearningQuality,
  computeObservationQuality,
  computeRecomputedQuality,
} from '../quality-scoring.js';

interface ScoreRow {
  id: string;
  quality_score: number | null;
  updated_at: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-06T12:00:00Z');

let tempDir: string;

async function openDb(dir: string) {
  const { closeBrainDb, getBrainDb, getBrainNativeDb } = await import(
    '../../store/memory-sqlite.js'
  );
  closeBrainDb();
  const cleoDir = join(dir, '.cleo');
  await mkdir(cleoDir, { recursive: true });
  process.env['CLEO_DIR'] = cleoDir;
  await getBrainDb(dir);
  const db = getBrainNativeDb(dir);
  if (!db) throw new Error('brain db not opened');
  return db;
}

function snapshot(db: Awaited<ReturnType<typeof openDb>>): ScoreRow[] {
  return typedAll<ScoreRow>(
    db.prepare(
      `SELECT id, quality_score, updated_at FROM brain_observations
       UNION ALL SELECT id, quality_score, updated_at FROM brain_learnings
       ORDER BY id`,
    ),
  );
}

describe('T13059 — Step 2 quality recompute', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-t13059-'));
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true });
  });

  it('derives scores from inputs and leaves every row unchanged on the second run', async () => {
    const db = await openDb(tempDir);
    // Cited observation whose score an earlier run ratcheted up to 0.95.
    db.prepare(
      `INSERT INTO brain_observations
         (id, type, title, narrative, source_confidence, memory_tier, citation_count,
          created_at, verified, quality_score)
       VALUES ('O-cited', 'discovery', 'A meaningful title', 'short narrative',
               'agent', 'short', 5, '2026-12-01 00:00:00', 0, 0.95)`,
    ).run();
    // Uncited observation keeps its insert-time score.
    db.prepare(
      `INSERT INTO brain_observations
         (id, type, title, narrative, citation_count, created_at, quality_score)
       VALUES ('O-uncited', 'discovery', 'Other', 'n', 0, '2026-12-01 00:00:00', 0.42)`,
    ).run();
    // Cited, unverified learning 95 days old: three 30-day age steps.
    db.prepare(
      `INSERT INTO brain_learnings
         (id, insight, source, confidence, actionable, source_confidence, memory_tier,
          citation_count, created_at, verified, quality_score)
       VALUES ('L-cited', 'insight', 'test', 0.6, 1, 'agent', 'short', 3,
               '2026-09-02 12:00:00', 0, 0.99)`,
    ).run();

    expect(await recomputeQualityScores(tempDir, NOW)).toBe(2);

    const first = snapshot(db);
    const byId = new Map(first.map((r) => [r.id, r]));
    const obsBase = computeObservationQuality({
      text: 'short narrative',
      title: 'A meaningful title',
      sourceConfidence: 'agent',
      memoryTier: 'short',
    });
    expect(byId.get('O-cited')?.quality_score).toBe(
      computeRecomputedQuality(
        { baseScore: obsBase, citationCount: 5, createdAt: '2026-12-01 00:00:00', verified: false },
        NOW,
      ),
    );
    const learnBase = computeLearningQuality({
      confidence: 0.6,
      actionable: true,
      insight: 'insight',
      sourceConfidence: 'agent',
      memoryTier: 'short',
    });
    expect(byId.get('L-cited')?.quality_score).toBeCloseTo(learnBase + 0.03 - 0.03, 4);
    expect(byId.get('O-uncited')).toEqual({
      id: 'O-uncited',
      quality_score: 0.42,
      updated_at: null,
    });

    // Second run, minutes later: no write, no updated_at churn.
    expect(await recomputeQualityScores(tempDir, NOW + 5 * 60 * 1000)).toBe(0);
    expect(snapshot(db)).toEqual(first);
  });

  it('decays only unverified entries, per full 30 days, capped', () => {
    const base = { baseScore: 0.5, citationCount: 0, createdAt: '2026-09-07 12:00:00' };
    const ninetyDays = Date.parse('2026-09-07T12:00:00Z') + 90 * DAY_MS;
    expect(computeRecomputedQuality({ ...base, verified: false }, ninetyDays)).toBe(0.47);
    expect(computeRecomputedQuality({ ...base, verified: true }, ninetyDays)).toBe(0.5);
    expect(computeRecomputedQuality({ ...base, verified: false }, ninetyDays + 3000 * DAY_MS)).toBe(
      0.4,
    );
    expect(
      computeRecomputedQuality({ ...base, citationCount: 40, verified: true }, ninetyDays),
    ).toBe(0.65);
  });
});
