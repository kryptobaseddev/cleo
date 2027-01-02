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

import { createHash } from 'node:crypto';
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

  it('consolidation folds only equal observations, never a verified or a merely similar one, and rolls back exactly (T15928)', async () => {
    const db = await openStore();
    for (const [i, citations] of [1, 2, 4].entries()) {
      await addObservation(`O-c${i}`, {
        title: 'Database migration rollback failure',
        narrative: `database migration${' '.repeat(i + 1)}rollback failure investigation notes`,
        contentHash: `hash-c${i}`,
        citations,
      });
      // Nearly the same words, another fact each: one of them verified.
      await addObservation(`O-s${i}`, {
        title: `Database migration rollback failure ${i}`,
        narrative: `database migration rollback failure investigation notes ${i}`,
        contentHash: `hash-s${i}`,
      });
    }
    db.prepare(
      "UPDATE brain_observations SET verified = 1 WHERE id IN ('O-c0', 'O-c1', 'O-s0')",
    ).run();
    const before = snapshot(db);

    const { consolidateMemories } = await import('../brain-lifecycle.js');
    const result = await consolidateMemories(tempDir, { olderThanDays: 1 });
    expect(result).toMatchObject({ grouped: 2, merged: 1, archived: 1 });

    const kept = row(db, 'O-c2').superseded_by;
    expect(['O-c0', 'O-c1']).toContain(kept);
    expect(row(db, 'O-c2').narrative).toContain('investigation notes');
    for (const id of ['O-c0', 'O-c1', 'O-s0', 'O-s1', 'O-s2'])
      expect(row(db, id)).toMatchObject({ superseded_by: null, invalid_at: null });
    expect(snapshot(db)).toHaveLength(before.length);

    expect(await consolidateMemories(tempDir, { olderThanDays: 1 })).toEqual({
      grouped: 0,
      merged: 0,
      archived: 0,
    });
    const { rollbackObservationSupersede } = await import('../observation-supersede.js');
    expect(await rollbackObservationSupersede(tempDir, result.receiptPath!)).toEqual({
      restored: 1,
      deleted: 0,
    });
    expect(snapshot(db)).toEqual(before);
  });

  it('each peer keeps its own copy, in dedup and in the fold (T15928)', async () => {
    const db = await openStore();
    const same = { title: 'Same fact', narrative: 'identical body', contentHash: 'hash-dup' };
    for (const id of ['O-global', 'O-global2', 'O-agent', 'O-scope'])
      await addObservation(id, same);
    db.prepare(
      "UPDATE brain_observations SET peer_id = 'agent-a', quality_score = 0.9 WHERE id = 'O-agent'",
    ).run();
    db.prepare("UPDATE brain_observations SET peer_scope = 'global' WHERE id = 'O-scope'").run();
    const current = () =>
      db.prepare('SELECT id FROM brain_observations WHERE invalid_at IS NULL ORDER BY id').all();
    const kept = [{ id: 'O-agent' }, { id: 'O-global' }, { id: 'O-scope' }];

    const { consolidateMemories, deduplicateByEmbedding } = await import('../brain-lifecycle.js');
    expect(await deduplicateByEmbedding(tempDir)).toBe(1);
    expect(current()).toEqual(kept);
    // The same again for the fold, which does not look at the hash.
    db.prepare(
      'UPDATE brain_observations SET content_hash = id, invalid_at = NULL, superseded_by = NULL',
    ).run();
    expect((await consolidateMemories(tempDir, { olderThanDays: 1 })).archived).toBe(1);
    expect(current()).toEqual(kept);
  });

  it('dedup keeps a verified clone, whatever its quality (T15928)', async () => {
    const db = await openStore();
    const same = { title: 'Same fact', narrative: 'identical body', contentHash: 'hash-dup' };
    await addObservation('O-high', { ...same, quality: 0.9 });
    await addObservation('O-owner', { ...same, quality: 0.2 });
    await addObservation('O-owner2', { ...same, quality: 0.1 });
    db.prepare("UPDATE brain_observations SET verified = 1 WHERE id LIKE 'O-owner%'").run();
    const { deduplicateByEmbedding } = await import('../brain-lifecycle.js');
    expect(await deduplicateByEmbedding(tempDir)).toBe(1);
    expect(row(db, 'O-high').superseded_by).toBe('O-owner');
    for (const id of ['O-owner', 'O-owner2']) expect(row(db, id).invalid_at).toBeNull();
  });

  it('clearing invalid_at alone does not resurface a superseded row (T14732)', async () => {
    const db = await openStore();
    const text = 'the zebra gate opens at nine';
    const contentHash = createHash('sha256').update(text).digest('hex').slice(0, 16);
    await addObservation('O-zebra-old', { title: 'Zebra gate', narrative: text, contentHash });
    await addObservation('O-zebra-new', {
      title: 'Zebra gate',
      narrative: 'the zebra gate opens at ten',
      contentHash: 'hash-zebra-new',
    });
    // Self-link and missing successor: hidden too, as decisions are; doctor lists them.
    for (const id of ['O-zebra-self', 'O-zebra-lost'])
      await addObservation(id, { title: 'Zebra gate', narrative: id, contentHash: `hash-${id}` });
    const retired = '2026-01-01 00:00:00';
    const replace = db.prepare(
      'UPDATE brain_observations SET superseded_by = ?, invalid_at = ? WHERE id = ?',
    );
    replace.run('O-zebra-new', retired, 'O-zebra-old');
    replace.run('O-zebra-self', null, 'O-zebra-self');
    replace.run('O-gone', null, 'O-zebra-lost');

    // The guarded restore refuses the row; a merge that clears the column does not ask.
    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(tempDir);
    const ids = ['O-zebra-old'];
    expect(await accessor.setInvalidAtWhere('observations', ids, null, retired)).toEqual([]);
    replace.run('O-zebra-new', null, 'O-zebra-old');

    const { searchBrainCompact } = await import('../brain-retrieval.js');
    for (const mode of [undefined, 'recency'] as const) {
      const find = async (includeHistory: boolean) => {
        const { results } = await searchBrainCompact(tempDir, {
          query: 'zebra',
          tables: ['observations'],
          includeHistory,
          ...(mode ? { mode } : {}),
        });
        return results.map((hit) => hit.id).sort();
      };
      expect(await find(false)).toEqual(['O-zebra-new']);
      const all = ['O-zebra-lost', 'O-zebra-new', 'O-zebra-old', 'O-zebra-self'];
      expect(await find(true)).toEqual(all);
    }
    expect((await accessor.findObservations({})).map((o) => o.id)).toEqual(['O-zebra-new']);

    db.exec(`INSERT INTO brain_decisions (id, type, decision, rationale, confidence, superseded_by) VALUES
      ('D-old', 'architecture', 'Open at nine', 'why', 'high', 'D-new'),
      ('D-new', 'architecture', 'Open at ten', 'why', 'high', NULL)`);
    const { generateMemoryBridgeContent } = await import('../memory-bridge.js');
    const bridge = await generateMemoryBridgeContent(tempDir);
    expect(bridge).toContain('O-zebra-new');
    expect(bridge).toContain('D-new');
    expect(bridge).not.toContain('D-old');
    expect(bridge).not.toContain('O-zebra-old');

    // A replaced row is neither promoted nor verified.
    const { setEntryTier, verifyMemoryEntry } = await import('../public-api.js');
    await expect(setEntryTier('O-zebra-old', 'long', 'promote')).rejects.toThrow('or replaced');
    expect(await verifyMemoryEntry(tempDir, 'O-zebra-old')).toMatchObject({
      success: false,
      error: { code: 'E_NOT_FOUND' },
    });
    expect(await verifyMemoryEntry(tempDir, 'O-zebra-new')).toMatchObject({ success: true });

    const { isLatest } = await import('../temporal-supersession.js');
    expect(await isLatest(tempDir, 'O-zebra-old')).toBe(false);
    expect(await isLatest(tempDir, 'O-zebra-new')).toBe(true);

    // The hidden row is no duplicate: the same text stored again becomes a new current row.
    const { checkHashDedup } = await import('../extraction-gate.js');
    expect(await checkHashDedup(tempDir, text, 'brain_observations')).toEqual({ matched: false });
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
