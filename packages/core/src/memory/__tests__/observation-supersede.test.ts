/**
 * Consolidation dedup and summary runs become receipted supersede chains
 * (T13061): retired observations keep their content and point at their
 * survivor, citations move once, retrieval hides them unless history is asked
 * for, and the receipt rolls the run back to the exact pre-run rows.
 *
 * Real project store in a temp dir.
 *
 * @task T13061
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let tempDir: string;

/** Every brain_observations row, every column, in id order. */
function snapshot(db: DatabaseSync): unknown[] {
  return db.prepare('SELECT * FROM brain_observations ORDER BY id').all();
}

/** One row's supersede-relevant columns and content. */
function row(db: DatabaseSync, id: string) {
  return db
    .prepare(
      'SELECT title, narrative, content_hash, superseded_by, invalid_at, citation_count FROM brain_observations WHERE id = ?',
    )
    .get(id) as {
    title: string;
    narrative: string | null;
    content_hash: string | null;
    superseded_by: string | null;
    invalid_at: string | null;
    citation_count: number;
  };
}

async function openStore(): Promise<DatabaseSync> {
  const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
  await getBrainDb(tempDir);
  const db = getBrainNativeDb(tempDir);
  if (!db) throw new Error('no brain handle');
  return db;
}

async function addObservation(
  id: string,
  fields: {
    title: string;
    narrative: string;
    contentHash: string;
    citations?: number;
    quality?: number;
  },
): Promise<void> {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(tempDir);
  await accessor.addObservation({
    id,
    type: 'discovery',
    title: fields.title,
    narrative: fields.narrative,
    contentHash: fields.contentHash,
    sourceType: 'agent',
    citationCount: fields.citations ?? 0,
    qualityScore: fields.quality ?? 0.5,
    createdAt: '2020-01-01 00:00:00',
  });
}

describe('observation supersede chains (T13061)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-supersede-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
  });

  afterEach(async () => {
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it('dedup supersedes clones by the survivor, moves citations once, and rolls back exactly', async () => {
    const db = await openStore();
    const same = { title: 'Same fact', narrative: 'identical body', contentHash: 'hash-dup' };
    await addObservation('O-keep', { ...same, citations: 2, quality: 0.9 });
    await addObservation('O-dup-a', { ...same, citations: 3, quality: 0.4 });
    await addObservation('O-dup-b', { ...same, citations: 1, quality: 0.4 });
    await addObservation('O-other', {
      title: 'Other',
      narrative: 'other body',
      contentHash: 'hash-other',
      citations: 5,
    });
    const before = snapshot(db);

    const { deduplicateByEmbedding } = await import('../brain-lifecycle.js');
    expect(await deduplicateByEmbedding(tempDir)).toBe(2);

    // AC1: content unchanged, pointer + receipt.
    for (const id of ['O-dup-a', 'O-dup-b']) {
      const r = row(db, id);
      expect(r).toMatchObject({ ...{ title: 'Same fact', narrative: 'identical body' } });
      expect(r.content_hash).toBe('hash-dup');
      expect(r.superseded_by).toBe('O-keep');
      expect(r.invalid_at).not.toBeNull();
      expect(r.citation_count).toBe(0);
    }
    const receiptDir = join(tempDir, '.cleo', 'backups', 'brain-supersede');
    expect(existsSync(receiptDir)).toBe(true);
    const { readdirSync } = await import('node:fs');
    const [receiptName] = readdirSync(receiptDir).filter((f) => f.endsWith('.json'));
    const receiptPath = join(receiptDir, receiptName!);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    expect(receipt).toMatchObject({ kind: 'dedup', status: 'complete' });
    expect(receipt.applied).toHaveLength(2);

    // AC3: citations moved once; a second run moves nothing.
    expect(row(db, 'O-keep').citation_count).toBe(6);
    expect(await deduplicateByEmbedding(tempDir)).toBe(0);
    expect(row(db, 'O-keep').citation_count).toBe(6);
    expect(row(db, 'O-other').citation_count).toBe(5);

    // AC4: retrieval hides superseded rows by default, includes them on request.
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(tempDir);
    const current = (await accessor.findObservations({})).map((o) => o.id);
    expect(current).toContain('O-keep');
    expect(current).not.toContain('O-dup-a');
    const history = (await accessor.findObservations({ includeHistory: true })).map((o) => o.id);
    expect(history).toEqual(expect.arrayContaining(['O-dup-a', 'O-dup-b', 'O-keep']));

    // AC2: rollback restores the exact pre-run rows; a second rollback is a no-op.
    const { rollbackObservationSupersede } = await import('../observation-supersede.js');
    expect(await rollbackObservationSupersede(tempDir, receiptPath)).toEqual({
      restored: 2,
      deleted: 0,
    });
    expect(snapshot(db)).toEqual(before);
    expect(await rollbackObservationSupersede(tempDir, receiptPath)).toEqual({
      restored: 0,
      deleted: 0,
    });
    expect(snapshot(db)).toEqual(before);
  });

  it('consolidation supersedes originals by the summary without [ARCHIVED] and rolls back exactly', async () => {
    const db = await openStore();
    for (const [i, citations] of [1, 2, 4].entries()) {
      await addObservation(`O-c${i}`, {
        title: `Database migration rollback failure ${i}`,
        narrative: 'database migration rollback failure investigation notes',
        contentHash: `hash-c${i}`,
        citations,
      });
    }
    const before = snapshot(db);

    const { consolidateMemories } = await import('../brain-lifecycle.js');
    const result = await consolidateMemories(tempDir, { olderThanDays: 1, minClusterSize: 3 });
    expect(result).toMatchObject({ grouped: 3, merged: 1, archived: 3 });
    expect(result.receiptPath).toBeDefined();

    const summaryId = row(db, 'O-c0').superseded_by;
    expect(summaryId).toMatch(/^O-/);
    for (const i of [0, 1, 2]) {
      const r = row(db, `O-c${i}`);
      expect(r.narrative).toBe('database migration rollback failure investigation notes');
      expect(r.superseded_by).toBe(summaryId);
      expect(r.invalid_at).not.toBeNull();
    }
    expect(row(db, summaryId!).citation_count).toBe(7);

    // A second run finds nothing left to consolidate.
    expect(await consolidateMemories(tempDir, { olderThanDays: 1, minClusterSize: 3 })).toEqual({
      grouped: 0,
      merged: 0,
      archived: 0,
    });

    const { rollbackObservationSupersede } = await import('../observation-supersede.js');
    expect(await rollbackObservationSupersede(tempDir, result.receiptPath!)).toEqual({
      restored: 3,
      deleted: 1,
    });
    expect(snapshot(db)).toEqual(before);
  });

  it('refuses a file that is not a supersede receipt', async () => {
    const { rollbackObservationSupersede, ObservationSupersedeError } = await import(
      '../observation-supersede.js'
    );
    const bogus = join(tempDir, 'bogus.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(bogus, '{"version":2}');
    await expect(rollbackObservationSupersede(tempDir, bogus)).rejects.toBeInstanceOf(
      ObservationSupersedeError,
    );
  });
});
