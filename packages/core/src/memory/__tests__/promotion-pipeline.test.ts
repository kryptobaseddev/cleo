/**
 * In a dream the lasting lessons are taken out of the best observations, each once (T16912). Real
 * project store in a temp dir; only the model is a stand-in.
 *
 * @task T16912
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** What the lesson writer was shown, and what it answers. */
const model = vi.hoisted(() => ({
  setUp: true,
  seen: [] as string[][],
  answer: (_id: string): string | null | undefined => null,
  raw: null as string | null,
}));
vi.mock('../../llm/role-executor.js', () => ({
  executeForRole: vi.fn(async (_role: string, system: string, user: string) => {
    if (!system.includes('lesson writer') || !model.setUp) return null;
    const ids: string[] = JSON.parse(user.slice(user.indexOf('\n') + 1)).map(
      ({ id }: { id: string }) => id,
    );
    model.seen.push(ids);
    const lessons = ids.map((id) => ({ id, text: model.answer(id) }));
    return { content: model.raw ?? JSON.stringify({ lessons }) };
  }),
}));
vi.mock('../../llm/role-resolver.js', async (original) => ({
  ...(await original<typeof import('../../llm/role-resolver.js')>()),
  resolveLLMForRole: async () =>
    model.setUp
      ? { source: 'cross-provider', credential: {} }
      : { source: 'implicit-fallback', credential: null },
}));
vi.mock('../../llm/credentials-store.js', async (original) => ({
  ...(await original<typeof import('../../llm/credentials-store.js')>()),
  listCredentials: async () => [],
}));

import { PROMOTIONS_PER_RUN, runConsolidation } from '../brain-lifecycle.js';

const RUN = { includeGlobalSteps: false } as const;
const OLD = '2026-12-01 00:00:00';
let tempDir: string;
let db: DatabaseSync;
const count = (sql: string): number =>
  Number(db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get()?.n);
const lasting = (id: string): string => `Lasting lesson of ${id}`;
const waits = (): number =>
  count("brain_promotion_log WHERE json_extract(rationale_json, '$.fulfilled') IS NULL");
const made = (): number => count("brain_learnings WHERE source LIKE 'promotion-log:%'");

async function observe(id: string, over = {}): Promise<void> {
  const { getBrainAccessor } = await import('../../store/memory-accessor.js');
  await (await getBrainAccessor(tempDir)).addObservation({
    id,
    type: 'discovery',
    title: `title ${id}`,
    narrative: `What ${id} found about the build`,
    contentHash: `h-${id}`,
    sourceType: 'agent',
    memoryTier: 'long',
    createdAt: OLD,
    ...over,
  });
}
const GOOD = { qualityScore: 0.9, stabilityScore: 0.9, citationCount: 30, verified: true };
const WEAK = { qualityScore: 0.3, stabilityScore: 0.1, citationCount: 0, memoryTier: 'medium' };

describe('lessons are taken out of observations in a dream (T16912)', () => {
  beforeEach(async () => {
    Object.assign(model, { setUp: true, seen: [], answer: lasting, raw: null });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-promotion-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);
    const handle = getBrainNativeDb(tempDir);
    if (!handle) throw new Error('no brain handle');
    db = handle;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it('finds the good ones in the long tier behind many newer weak ones, each once', async () => {
    await observe('O-lesson', GOOD);
    await observe('O-pattern', { ...GOOD, type: 'feature' });
    await observe('O-report', GOOD);
    for (let i = 0; i < 120; i++)
      await observe(`O-weak${i}`, { ...WEAK, createdAt: '2026-12-30 00:00:00' });
    model.answer = (id) => (id === 'O-report' ? null : lasting(id));

    const first = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(model.seen.map((ids) => ids.sort())).toEqual([['O-lesson', 'O-pattern', 'O-report']]);
    expect(first.autoExtractPromotion).toMatchObject({
      invocations: 3,
      promoted: 2,
      waiting: 0,
      rejected: { no_lesson: 1 },
    });
    const lessons = db.prepare(
      "SELECT insight FROM brain_learnings WHERE source LIKE 'promotion-log:%'",
    );
    expect(lessons.all().map((row) => row.insight)).toEqual([lasting('O-lesson')]);
    expect(count(`brain_patterns WHERE pattern = '${lasting('O-pattern')}'`)).toBe(1);

    const second = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(second.autoExtractPromotion).toMatchObject({ invocations: 0, promoted: 0 });
    expect([model.seen.length, made(), count('brain_promotion_log')]).toEqual([1, 1, 3]);
  });

  it('takes some in a run, the best first, and the rest in the next', async () => {
    for (let i = 0; i < PROMOTIONS_PER_RUN + 4; i++) await observe(`O-${i}`, GOOD);
    await observe('O-best', { ...GOOD, qualityScore: 1, stabilityScore: 1 });
    const first = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(first.autoExtractPromotion?.promoted).toBe(PROMOTIONS_PER_RUN);
    expect(model.seen[0]?.[0]).toBe('O-best');
    await runConsolidation(tempDir, null, 'manual', RUN);
    expect(made()).toBe(PROMOTIONS_PER_RUN + 5);
  });

  it.each([
    ['gives no usable answer', { raw: '{"lessons":[{"id":"O-made-up","text":"x"}]}' }, {}, true],
    ['is not set up', { setUp: false }, {}, false],
    ['may not be called', {}, { callModels: false }, false],
  ])('when the model %s they wait, and no more are picked', async (_what, state, options, named) => {
    for (let i = 0; i < PROMOTIONS_PER_RUN + 4; i++) await observe(`O-${i}`, GOOD);
    Object.assign(model, state);
    for (let run = 0; run < 2; run++) {
      const result = await runConsolidation(tempDir, null, 'manual', { ...RUN, ...options });
      expect(result.autoExtractPromotion).toMatchObject({
        promoted: 0,
        waiting: PROMOTIONS_PER_RUN,
      });
      const steps = (result.failedSteps ?? []).map(({ step }) => step);
      expect(steps.includes('3b')).toBe(named);
    }
    expect([made(), waits()]).toEqual([0, PROMOTIONS_PER_RUN]);

    Object.assign(model, { setUp: true, raw: null });
    await runConsolidation(tempDir, null, 'manual', RUN);
    expect([made(), waits()]).toEqual([PROMOTIONS_PER_RUN, 0]);
  });

  it.each([
    ['brain_promotion_log', 'store is full'],
    ['brain_learnings', '1 not stored; they wait'],
  ])('names a failure to write %s, and the next run makes the lesson', async (table, error) => {
    await observe('O-a', GOOD);
    db.exec(
      `CREATE TRIGGER full_store BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'store is full'); END`,
    );
    const first = await runConsolidation(tempDir, null, 'manual', RUN);
    const named = first.failedSteps?.find(({ step }) => step === '3b');
    expect(named?.error).toContain(error);
    expect(made()).toBe(0);

    db.exec('DROP TRIGGER full_store');
    const second = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(second.failedSteps).toBeUndefined();
    expect([made(), waits()]).toEqual([1, 0]);
  });

  it('a run that was killed in between goes on without making a lesson twice', async () => {
    await observe('O-a', GOOD);
    await runConsolidation(tempDir, null, 'manual', RUN);
    // As if the process had ended after the lesson and before its note.
    db.prepare(
      "UPDATE brain_promotion_log SET rationale_json = json_remove(rationale_json, '$.fulfilled')",
    ).run();
    model.answer = () => 'The same lesson in other words';
    const again = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(again.autoExtractPromotion).toMatchObject({ invocations: 1, promoted: 0 });
    expect([model.seen.length, made(), waits()]).toEqual([1, 1, 0]);
  });
});
