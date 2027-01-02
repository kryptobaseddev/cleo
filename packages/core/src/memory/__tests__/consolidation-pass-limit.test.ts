/**
 * All steps of an unattended consolidation together end at most one capped number of memories, each
 * named in a receipt; a run a person starts keeps the limits per step (T16866).
 * Real project store in a temp dir.
 *
 * @task T16866
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RunConsolidationResult, runConsolidation } from '../brain-lifecycle.js';

let tempDir: string;
let db: DatabaseSync;
const OLD = '2020-01-01 00:00:00';
const QUIET = { callModels: false, includeGlobalSteps: false } as const;

/** Every ended memory as `table:id`. */
const ended = (): string[] =>
  ['brain_observations', 'brain_learnings', 'brain_patterns'].flatMap((table) =>
    db
      .prepare(`SELECT id FROM ${table} WHERE invalid_at IS NOT NULL`)
      .all()
      .map((row) => `${table}:${row.id}`),
  );

/** Every memory a receipt file or the result of a run names, as `table:id`. */
function receipted(results: RunConsolidationResult[]): string[] {
  const dir = join(tempDir, '.cleo', 'backups', 'brain-supersede');
  const files = existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) =>
        name.endsWith('.json'),
      )
    : [];
  const fromFiles = files.flatMap((name) => {
    const receipt: {
      rows?: Array<{ table: string; id: string }>;
      applied?: Array<{ id: string }>;
    } = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    return [
      ...(receipt.rows ?? []).map(({ table, id }) => `${table}:${id}`),
      ...(receipt.applied ?? []).map(({ id }) => `brain_observations:${id}`),
    ];
  });
  const fromResults = results.flatMap((result) =>
    [result.patternDedupReceipt, result.pruneSweep?.receipt].flatMap((receipt) =>
      Object.entries(receipt?.ids ?? {}).flatMap(([table, ids]) =>
        ids.map((id) => `${table}:${id}`),
      ),
    ),
  );
  return [...fromFiles, ...fromResults];
}

/** Six steps with work: 12 copies of each kind that Steps 1, 3, 4b, 5, 7 and 9f end. */
async function seed(): Promise<void> {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  const accessor = await getBrainAccessor(tempDir);
  const observe = (id: string, over: Partial<Parameters<typeof accessor.addObservation>[0]>) =>
    accessor.addObservation({
      id,
      type: 'discovery',
      title: id,
      narrative: `text ${id}`,
      contentHash: `h-${id}`,
      sourceType: 'agent',
      memoryTier: 'long',
      qualityScore: 0.6,
      createdAt: OLD,
      ...over,
    });
  for (let i = 0; i < 13; i++) {
    await observe(`O-hash-${i}`, { title: 'same', narrative: 'same', contentHash: 'h-same' });
    await observe(`O-fold-${i}`, { title: 'fold', narrative: `fold${' '.repeat(i + 1)}me` });
    await accessor.addPattern({
      id: `P-dup-${i}`,
      type: 'workflow',
      pattern: 'the same pattern',
      context: 'test',
      memoryTier: 'long',
      qualityScore: 0.6,
      extractedAt: `2020-01-01 00:${String(i * 4).padStart(2, '0')}:00`,
    });
  }
  for (let i = 0; i < 12; i++) {
    await observe(`O-short-${i}`, { memoryTier: 'short', qualityScore: 0.1 });
    await observe(`O-medium-${i}`, { memoryTier: 'medium', qualityScore: 0.1 });
    await observe(`O-prune-${i}`, { qualityScore: 0.1 });
  }
  db.prepare("UPDATE brain_observations SET prune_candidate = 1 WHERE id LIKE 'O-prune-%'").run();
}

describe('one limit for a whole consolidation run (T16866)', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-pass-limit-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);
    const handle = getBrainNativeDb(tempDir);
    if (!handle) throw new Error('no brain handle');
    db = handle;
    await seed();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it('a run without a common limit ends what every step finds', async () => {
    const result = await runConsolidation(tempDir, null, 'manual', QUIET);
    expect(ended()).toHaveLength(72);
    expect([
      result.deduplicated,
      result.tierPromotions.evicted.length,
      result.patternDeduped,
      result.softEvicted,
      result.pruneSweep?.invalidated,
    ]).toEqual([24, 12, 12, 12, 12]);
    expect(receipted([result]).sort()).toEqual(ended().sort());
  });

  it.each([
    5, 17, 30, 50, 65,
  ])('all steps together end at most %i, each in a receipt, and later runs end the rest', async (maxEnded) => {
    const results: RunConsolidationResult[] = [];
    for (let done = 0; done < 72; done = ended().length) {
      results.push(await runConsolidation(tempDir, null, 'maintenance', { ...QUIET, maxEnded }));
      expect(ended()).toHaveLength(Math.min(72, done + maxEnded));
      expect(receipted(results).sort()).toEqual(ended().sort());
    }
    // The same survivors as without the limit, and no count lost.
    expect(
      db
        .prepare('SELECT id, occurrence_count AS n FROM brain_patterns WHERE invalid_at IS NULL')
        .all(),
    ).toEqual([{ id: 'P-dup-0', n: 13 }]);
  });

  it('a step that fails leaves nothing for the steps after it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    db.exec(
      `CREATE TRIGGER no_short BEFORE UPDATE OF invalid_at ON brain_observations
       WHEN NEW.id LIKE 'O-short-%' BEGIN SELECT RAISE(ABORT, 'no'); END`,
    );
    await runConsolidation(tempDir, null, 'maintenance', { ...QUIET, maxEnded: 50 });
    expect(ended()).toHaveLength(12); // Step 1 alone
  });
});
