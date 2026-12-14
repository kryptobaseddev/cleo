/**
 * The contradiction penalty (Dream A S4) applies once per pair, is recorded
 * with both ids in a receipt, and rolls back (T13060).
 *
 * Real project store in a temp dir.
 *
 * @task T13060
 */

import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let tempDir: string;

async function openStore(): Promise<DatabaseSync> {
  const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
  await getBrainDb(tempDir);
  const db = getBrainNativeDb(tempDir);
  if (!db) throw new Error('no brain handle');
  return db;
}

async function addVerified(id: string, narrative: string, quality: number): Promise<void> {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(tempDir);
  await accessor.addObservation({
    id,
    type: 'discovery',
    title: id,
    narrative,
    contentHash: `hash-${id}`,
    sourceType: 'agent',
    qualityScore: quality,
    createdAt: '2020-01-01 00:00:00',
  });
  const db = await openStore();
  db.prepare('UPDATE brain_observations SET verified = 1 WHERE id = ?').run(id);
}

/** Quality and updated_at of every observation, plus the contradicts edges. */
function snapshot(db: DatabaseSync): unknown {
  return {
    rows: db
      .prepare('SELECT id, quality_score, updated_at FROM brain_observations ORDER BY id')
      .all(),
    edges: db
      .prepare(
        "SELECT from_id, to_id, provenance, weight FROM brain_page_edges WHERE edge_type = 'contradicts' ORDER BY from_id, to_id",
      )
      .all(),
  };
}

function quality(db: DatabaseSync, id: string): number {
  const row = db.prepare('SELECT quality_score FROM brain_observations WHERE id = ?').get(id) as {
    quality_score: number;
  };
  return row.quality_score;
}

describe('contradiction penalty once per pair (T13060)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-contradiction-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it('penalises a pair once, records both ids in the receipt, and rolls back', async () => {
    const db = await openStore();
    await addVerified('O-yes', 'database migration rollback works with sqlite journal', 0.9);
    await addVerified('O-no', 'database migration rollback never works with sqlite journal', 0.6);
    await addVerified(
      'O-also',
      'database migration rollback is deprecated for sqlite journal',
      0.8,
    );
    const before = snapshot(db);

    const { detectContradictions } = await import('../brain-consolidator.js');
    const first = await detectContradictions(tempDir);
    expect(first.contradictions.length).toBeGreaterThan(0);
    expect(first.penalised.length).toBe(first.contradictions.length);
    expect(first.contradictions.every((c) => c.penalised)).toBe(true);
    const afterFirst = snapshot(db);
    const lowered = quality(db, 'O-no');
    expect(lowered).toBeLessThan(0.6);

    // AC2/AC3: the receipt names both ids, the penalised entry and its quality.
    expect(first.receiptPath).toBeDefined();
    const receipt = JSON.parse(readFileSync(first.receiptPath!, 'utf8'));
    expect(receipt.status).toBe('complete');
    expect(receipt.applied).toHaveLength(first.penalised.length);
    const pair = receipt.applied.find(
      (p: { contradictedId: string; qualityBefore: number }) =>
        p.contradictedId === 'O-no' && p.qualityBefore === 0.6,
    );
    expect(pair).toMatchObject({ table: 'brain_observations', contradictedId: 'O-no' });
    expect([pair.entryAId, pair.entryBId]).toContain('O-no');

    // AC1: re-running on the same pairs applies no further penalty.
    const second = await detectContradictions(tempDir);
    expect(second.contradictions.length).toBe(first.contradictions.length);
    expect(second.penalised).toEqual([]);
    expect(second.receiptPath).toBeUndefined();
    expect(second.contradictions.every((c) => !c.penalised)).toBe(true);
    expect(snapshot(db)).toEqual(afterFirst);

    // AC2: rollback restores the pre-run quality and keeps the pair recorded
    // with its edges marked reversed; a second rollback is a no-op.
    const { rollbackContradictionPenalties } = await import('../contradiction-penalty.js');
    expect(await rollbackContradictionPenalties(tempDir, first.receiptPath!)).toEqual({
      restored: first.penalised.length,
    });
    const rolledBack = snapshot(db) as { rows: unknown[]; edges: Array<Record<string, unknown>> };
    expect(rolledBack.rows).toEqual((before as { rows: unknown[] }).rows);
    expect(rolledBack.edges).toHaveLength(first.penalised.length * 2);
    for (const edge of rolledBack.edges) {
      expect(edge).toMatchObject({ provenance: 'consolidation:contradiction:reversed', weight: 0 });
    }
    expect(await rollbackContradictionPenalties(tempDir, first.receiptPath!)).toEqual({
      restored: 0,
    });
    expect(snapshot(db)).toEqual(rolledBack);

    // A rolled-back pair is never penalised again: the next consolidation
    // pass reports it but leaves quality restored.
    const third = await detectContradictions(tempDir);
    expect(third.contradictions.length).toBe(first.contradictions.length);
    expect(third.penalised).toEqual([]);
    expect(third.receiptPath).toBeUndefined();
    expect(snapshot(db)).toEqual(rolledBack);
    expect(quality(db, 'O-no')).toBe(0.6);
  });

  it('refuses a file that is not a contradiction receipt', async () => {
    const { rollbackContradictionPenalties, ContradictionPenaltyError } = await import(
      '../contradiction-penalty.js'
    );
    const bogus = join(tempDir, 'bogus.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(bogus, '{"version":2}');
    await expect(rollbackContradictionPenalties(tempDir, bogus)).rejects.toBeInstanceOf(
      ContradictionPenaltyError,
    );
  });
});
