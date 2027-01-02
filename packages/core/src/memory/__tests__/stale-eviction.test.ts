/**
 * Eviction of stale low-quality memories is capped, previewed, receipted and reversible, and never
 * touches a decision or a verified row (T15929). Real project store in a temp dir.
 *
 * @task T15929
 */

import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let tempDir: string;
let db: DatabaseSync;
const OLD = '2020-01-01 00:00:00';
const TABLES = ['brain_observations', 'brain_learnings', 'brain_patterns', 'brain_decisions'];

const snapshot = (): unknown =>
  TABLES.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
const ended = (): string[] =>
  TABLES.flatMap((table) =>
    db
      .prepare(`SELECT id FROM ${table} WHERE invalid_at IS NOT NULL ORDER BY id`)
      .all()
      .map((row) => String(row.id)),
  );

/** One low-quality row of a tier in each table, and a verified one in the first three. */
async function seed(tier: 'short' | 'medium'): Promise<void> {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(tempDir);
  for (const id of ['plain', 'verified']) {
    const common = { memoryTier: tier, qualityScore: 0.1 } as const;
    await accessor.addObservation({
      ...common,
      id: `O-${id}`,
      type: 'discovery',
      title: id,
      narrative: `observation ${id}`,
      contentHash: `h-${id}`,
      sourceType: 'agent',
      createdAt: OLD,
    });
    await accessor.addLearning({
      ...common,
      id: `L-${id}`,
      insight: `learning ${id}`,
      source: 'test',
      confidence: 0.1,
      createdAt: OLD,
    });
    await accessor.addPattern({
      ...common,
      id: `P-${id}`,
      type: 'workflow',
      pattern: `pattern ${id}`,
      context: 'test',
      extractedAt: OLD,
    });
  }
  await accessor.addDecision({
    memoryTier: tier,
    qualityScore: 0.1,
    id: 'D-plain',
    type: 'technical',
    decision: 'a decision',
    rationale: 'a reason',
    confidence: 'low',
    createdAt: OLD,
  });
  for (const [table, id] of [
    ['brain_observations', 'O-verified'],
    ['brain_learnings', 'L-verified'],
    ['brain_patterns', 'P-verified'],
  ])
    db.prepare(`UPDATE ${table} SET verified = 1 WHERE id = ?`).run(id);
}

describe('stale memory eviction (T15929)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-evict-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);
    const handle = getBrainNativeDb(tempDir);
    if (!handle) throw new Error('no brain handle');
    db = handle;
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it.each([
    'short',
    'medium',
  ] as const)('previews, evicts and restores the same %s rows, never a decision or a verified one', async (tier) => {
    await seed(tier);
    const before = snapshot();
    const { evictStaleMemories, previewEvictions } = await import('../stale-eviction.js');
    const preview = await previewEvictions(tempDir);
    expect(preview[tier].evicted.map((e) => e.id).sort()).toEqual([
      'L-plain',
      'O-plain',
      'P-plain',
    ]);
    expect(preview[tier].receiptPath).toBeUndefined();
    expect(snapshot()).toEqual(before);

    const run = evictStaleMemories(db, tempDir, tier);
    expect(run.evicted).toEqual(preview[tier].evicted);
    expect(ended()).toEqual(['O-plain', 'L-plain', 'P-plain']);
    expect(JSON.parse(readFileSync(run.receiptPath!, 'utf8'))).toMatchObject({
      kind: 'evict',
      status: 'complete',
    });

    const { rollbackObservationSupersede } = await import('../observation-supersede.js');
    const undo = () => rollbackObservationSupersede(tempDir, run.receiptPath!);
    expect(await undo()).toEqual({ restored: 3, deleted: 0 });
    expect(snapshot()).toEqual(before);
    expect(await undo()).toEqual({ restored: 0, deleted: 0 });
  });

  it('changes at most the cap in one pass, the worst first, and goes on in the next', async () => {
    const { EVICTION_MAX_PER_PASS, evictStaleMemories } = await import('../stale-eviction.js');
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(tempDir);
    const total = EVICTION_MAX_PER_PASS + 3;
    for (let i = 0; i < total; i++)
      await accessor.addObservation({
        id: `O-${String(i).padStart(3, '0')}`,
        type: 'discovery',
        title: `t${i}`,
        narrative: `n${i}`,
        contentHash: `h${i}`,
        sourceType: 'agent',
        memoryTier: 'short',
        qualityScore: 0.4 - i / 1000,
        createdAt: OLD,
      });
    const first = evictStaleMemories(db, tempDir, 'short');
    expect([first.evicted.length, first.qualifying]).toEqual([EVICTION_MAX_PER_PASS, total]);
    expect(first.evicted[0]?.id).toBe(`O-0${total - 1}`);
    expect(ended()).toHaveLength(EVICTION_MAX_PER_PASS);
    expect(evictStaleMemories(db, tempDir, 'short').evicted).toHaveLength(3);
    expect(evictStaleMemories(db, tempDir, 'short')).toEqual({ evicted: [], qualifying: 0 });
  });

  it('the preview works scores and tiers out as a run does, and keeps neither', async () => {
    await seed('short');
    // Cited often enough to move up, so a run does not evict it, whatever its old score says.
    db.prepare("UPDATE brain_observations SET citation_count = 4 WHERE id = 'O-plain'").run();
    const before = snapshot();
    const { previewEvictions } = await import('../stale-eviction.js');
    const preview = await previewEvictions(tempDir);
    expect(snapshot()).toEqual(before);
    expect(db.isTransaction).toBe(false);
    const { recomputeQualityScores, runTierPromotion } = await import('../brain-lifecycle.js');
    await recomputeQualityScores(tempDir);
    const run = await runTierPromotion(tempDir);
    expect(run.evicted.map((e) => e.id)).not.toContain('O-plain');
    expect(preview.short.evicted.map((e) => e.id)).toEqual(run.evicted.map((e) => e.id));
  });

  it('writes the receipt before it changes a row', async () => {
    await seed('short');
    const before = snapshot();
    // A file stands where the receipt folder must be, so no receipt can be written.
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(tempDir, '.cleo', 'backups'), '');
    const { evictStaleMemories } = await import('../stale-eviction.js');
    expect(() => evictStaleMemories(db, tempDir, 'short')).toThrow();
    expect(snapshot()).toEqual(before);
  });
});
