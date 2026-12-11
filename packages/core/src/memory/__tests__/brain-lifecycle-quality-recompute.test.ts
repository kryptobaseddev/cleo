/**
 * Derived quality scores are idempotent (T13059).
 *
 * Runs against the real migrated brain schema: scores derive from stored
 * inputs (content, citations, age, verified, usage feedback, recorded
 * contradiction penalties), never from the stored score. A whole dream cycle
 * run twice writes no entry row on the second run, a contradiction penalty
 * survives the recompute, and its rollback restores the exact pre-penalty score.
 *
 * @task T13059
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { typedAll } from '../../store/typed-query.js';
import {
  CONTRADICTION_PENALTY,
  computeLearningQuality,
  computeObservationQuality,
  computeRecomputedQuality,
  USAGE_FEEDBACK_DELTA,
} from '../quality-scoring.js';

vi.setConfig({ testTimeout: 60_000 });

// The sleep step calls a model; the rest of the cycle runs for real.
vi.mock('../sleep-consolidation.js', () => ({
  runSleepConsolidation: vi.fn().mockResolvedValue({
    ran: false,
    mergeDuplicates: { merged: 0, llmDecisions: 0 },
    pruneStale: { pruned: 0, preserved: 0 },
    strengthenPatterns: { synthesized: 0, patternsGenerated: 0 },
    generateInsights: { clustersProcessed: 0, insightsStored: 0 },
  }),
}));

interface ScoreRow {
  id: string;
  quality_score: number | null;
  updated_at: string | null;
  prune_candidate: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

let tempDir: string;

async function openDb(dir: string): Promise<DatabaseSync> {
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

/** Score, updated_at and prune flag of every entry in the four scored tables. */
function snapshot(db: DatabaseSync): ScoreRow[] {
  return typedAll<ScoreRow>(
    db.prepare(
      `SELECT id, quality_score, updated_at, prune_candidate FROM brain_observations
       UNION ALL SELECT id, quality_score, updated_at, prune_candidate FROM brain_learnings
       UNION ALL SELECT id, quality_score, updated_at, prune_candidate FROM brain_decisions
       UNION ALL SELECT id, quality_score, updated_at, prune_candidate FROM brain_patterns
       ORDER BY id`,
    ),
  );
}

function score(db: DatabaseSync, id: string): ScoreRow | undefined {
  return snapshot(db).find((r) => r.id === id);
}

/** SQLite timestamp `days` before now. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString().replace('T', ' ').slice(0, 19);
}

function addObservation(
  db: DatabaseSync,
  id: string,
  opts: { citations: number; quality: number; verified?: boolean; invalid?: boolean },
): void {
  db.prepare(
    `INSERT INTO brain_observations
       (id, type, title, narrative, source_confidence, memory_tier, citation_count,
        created_at, verified, quality_score, invalid_at, provenance_class)
     VALUES (?, 'discovery', ?, ?, 'agent', 'short', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    `Observation ${id}`,
    `observation narrative ${id}`,
    opts.citations,
    daysAgo(3),
    opts.verified ? 1 : 0,
    opts.quality,
    opts.invalid ? daysAgo(0) : null,
    opts.invalid ? 'noise-purged' : 'swept-clean',
  );
}

function addUsage(db: DatabaseSync, entryId: string, outcome: 'success' | 'failure'): void {
  db.prepare(
    `INSERT INTO brain_usage_log (entry_id, task_id, used, outcome, created_at)
     VALUES (?, 'T1', 1, ?, ?)`,
  ).run(entryId, outcome, daysAgo(0));
}

/** Penalise `contradicted` against `other` the way consolidation Step 4 does. */
async function penalise(
  root: string,
  db: DatabaseSync,
  contradicted: string,
  other: string,
): Promise<{ before: ScoreRow; receiptPath: string }> {
  const { defaultContradictionReceiptPath, penaliseContradictionsWithReceipt } = await import(
    '../contradiction-penalty.js'
  );
  const before = score(db, contradicted);
  if (!before || before.quality_score === null) throw new Error('no row to penalise');
  const at = new Date().toISOString().replace('T', ' ').slice(0, 23);
  const receiptPath = defaultContradictionReceiptPath(root, at);
  penaliseContradictionsWithReceipt(db, {
    penalisedAt: at,
    receiptPath,
    planned: [
      {
        table: 'brain_observations',
        entryAId: other,
        entryBId: contradicted,
        contradictedId: contradicted,
        nodeA: `observation:${other}`,
        nodeB: `observation:${contradicted}`,
        qualityBefore: before.quality_score,
        qualityAfter: Math.max(0, before.quality_score - CONTRADICTION_PENALTY),
        updatedAtBefore: before.updated_at,
      },
    ],
  });
  return { before, receiptPath };
}

describe('T13059 — derived quality is idempotent', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-t13059-'));
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it('a whole dream cycle run twice writes no entry row on the second run', async () => {
    const db = await openDb(tempDir);
    // Cited observation an old run ratcheted to 0.95.
    addObservation(db, 'O-cited', { citations: 5, quality: 0.95 });
    // Cited, swept-clean observation that will carry a contradiction penalty.
    addObservation(db, 'O-penalised', { citations: 2, quality: 0.5 });
    addObservation(db, 'O-other', { citations: 1, quality: 0.5 });
    // Cited but purged by the noise sweep: never rescored.
    addObservation(db, 'O-purged', { citations: 4, quality: 0.33, invalid: true });
    // Uncited, with success feedback: scored from its inputs too.
    addObservation(db, 'O-used', { citations: 0, quality: 0.7 });
    addUsage(db, 'O-used', 'success');
    // Cited learning with failure feedback.
    db.prepare(
      `INSERT INTO brain_learnings
         (id, insight, source, confidence, actionable, source_confidence, memory_tier,
          citation_count, created_at, verified, quality_score)
       VALUES ('L-cited', 'insight', 'test', 0.6, 1, 'agent', 'short', 3, ?, 0, 0.99)`,
    ).run(daysAgo(95));
    addUsage(db, 'L-cited', 'failure');
    // Decision and pattern with success feedback (outcome correlation scores them).
    db.prepare(
      `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at, quality_score)
       VALUES ('D-used', 'technical', 'Use SQLite', 'Embedded, no server', 'high', ?, 0.8)`,
    ).run(daysAgo(3));
    addUsage(db, 'D-used', 'success');
    db.prepare(
      `INSERT INTO brain_patterns (id, type, pattern, context, frequency, impact, extracted_at, quality_score)
       VALUES ('P-used', 'workflow', 'Run one test file', 'local checks', 1, 'medium', ?, 0.4)`,
    ).run(daysAgo(3));
    addUsage(db, 'P-used', 'success');

    const { recomputeQualityScores, runConsolidation } = await import('../brain-lifecycle.js');
    await recomputeQualityScores(tempDir);
    await penalise(tempDir, db, 'O-penalised', 'O-other');

    await runConsolidation(tempDir, null, 'manual');
    const first = snapshot(db);
    await runConsolidation(tempDir, null, 'manual');
    expect(snapshot(db)).toEqual(first);

    const byId = new Map(first.map((r) => [r.id, r]));
    /** The stored tier: Step 3 may promote an entry, and the tier is an input. */
    const tierOf = (table: string, id: string): 'short' | 'medium' | 'long' => {
      const row = db.prepare(`SELECT memory_tier FROM ${table} WHERE id = ?`).get(id);
      const tier = row?.['memory_tier'];
      return tier === 'medium' || tier === 'long' ? tier : 'short';
    };
    const obsBase = (id: string): number =>
      computeObservationQuality({
        text: `observation narrative ${id}`,
        title: `Observation ${id}`,
        sourceConfidence: 'agent',
        memoryTier: tierOf('brain_observations', id),
      });
    expect(byId.get('O-cited')?.quality_score).toBeCloseTo(obsBase('O-cited') + 0.05, 4);
    expect(byId.get('O-penalised')?.quality_score).toBeCloseTo(
      obsBase('O-penalised') + 0.02 - CONTRADICTION_PENALTY,
      4,
    );
    expect(byId.get('O-purged')?.quality_score).toBe(0.33);
    expect(byId.get('O-used')?.quality_score).toBeCloseTo(
      obsBase('O-used') + USAGE_FEEDBACK_DELTA,
      4,
    );
    const learnBase = computeLearningQuality({
      confidence: 0.6,
      actionable: true,
      insight: 'insight',
      sourceConfidence: 'agent',
      // Step 3 may promote the tier; the stored tier is an input like any other.
      memoryTier: tierOf('brain_learnings', 'L-cited'),
    });
    // +0.03 citations, -0.03 age (three 30-day steps, unverified), -0.05 failure feedback
    expect(byId.get('L-cited')?.quality_score).toBeCloseTo(learnBase - USAGE_FEEDBACK_DELTA, 4);
  });

  it('a contradiction penalty survives the recompute; rollback restores the exact score', async () => {
    const db = await openDb(tempDir);
    addObservation(db, 'O-a', { citations: 3, quality: 0.9, verified: true });
    addObservation(db, 'O-b', { citations: 1, quality: 0.9, verified: true });
    const { recomputeQualityScores } = await import('../brain-lifecycle.js');
    expect(await recomputeQualityScores(tempDir)).toBe(2);

    const { before, receiptPath } = await penalise(tempDir, db, 'O-a', 'O-b');
    const penalised = score(db, 'O-a');
    expect(penalised?.quality_score).toBeCloseTo((before.quality_score ?? 0) - 0.15, 9);

    // The recompute keeps the penalty and writes nothing.
    expect(await recomputeQualityScores(tempDir)).toBe(0);
    expect(score(db, 'O-a')).toEqual(penalised);

    const { rollbackContradictionPenalties } = await import('../contradiction-penalty.js');
    expect((await rollbackContradictionPenalties(tempDir, receiptPath)).restored).toBe(1);
    expect(score(db, 'O-a')).toEqual(before);

    // Reversed edges carry no penalty: the restored score is the derived one.
    expect(await recomputeQualityScores(tempDir)).toBe(0);
    expect(score(db, 'O-a')).toEqual(before);
  });

  it('derives each term from its input', () => {
    const inputs = {
      baseScore: 0.5,
      citationCount: 0,
      createdAt: '2026-09-07 12:00:00',
      verified: false,
      usedInSuccess: false,
      usedInFailure: false,
      contradictionPenalties: 0,
    };
    const ninetyDays = Date.parse('2026-09-07T12:00:00Z') + 90 * DAY_MS;
    expect(computeRecomputedQuality(inputs, ninetyDays)).toBe(0.47);
    expect(computeRecomputedQuality({ ...inputs, verified: true }, ninetyDays)).toBe(0.5);
    expect(computeRecomputedQuality(inputs, ninetyDays + 3000 * DAY_MS)).toBe(0.4);
    expect(
      computeRecomputedQuality({ ...inputs, citationCount: 40, verified: true }, ninetyDays),
    ).toBe(0.65);
    expect(
      computeRecomputedQuality({ ...inputs, verified: true, usedInSuccess: true }, ninetyDays),
    ).toBe(0.55);
    expect(
      computeRecomputedQuality(
        { ...inputs, verified: true, usedInSuccess: true, usedInFailure: true },
        ninetyDays,
      ),
    ).toBe(0.5);
    expect(
      computeRecomputedQuality(
        { ...inputs, verified: true, contradictionPenalties: 2 },
        ninetyDays,
      ),
    ).toBe(0.2);
  });
});
