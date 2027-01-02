/**
 * The model judges the memories that Step 3 of a dream is about to evict: what it wants to keep
 * stays, also in later runs, and the rest is ended under a receipt (T16870). Real project store in
 * a temp dir; only the model is a stand-in.
 *
 * @task T16870
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** What the curator was shown, and what it answers. */
const model = vi.hoisted(() => ({
  /** What the resolver finds, and what logins are stored. */
  resolved: {} as Record<string, unknown>,
  logins: [] as Array<{ disabled?: boolean }>,
  seen: [] as Array<Array<{ id: string; age_days: number; text: string }>>,
  answer: (_ids: string[]): string | null => null,
}));
vi.mock('../../llm/role-executor.js', () => ({
  executeForRole: vi.fn(async (_role: string, system: string, user: string) => {
    if (!system.includes('memory curator')) return null;
    const shown = JSON.parse(user.slice(user.indexOf('\n') + 1));
    model.seen.push(shown);
    const content = model.answer(shown.map(({ id }: { id: string }) => id));
    return content === null ? null : { content };
  }),
}));

vi.mock('../../llm/role-resolver.js', async (original) => ({
  ...(await original<typeof import('../../llm/role-resolver.js')>()),
  resolveLLMForRole: async () => model.resolved,
}));
vi.mock('../../llm/credentials-store.js', async (original) => ({
  ...(await original<typeof import('../../llm/credentials-store.js')>()),
  listCredentials: async () => model.logins,
}));

const NONE = { source: 'implicit-fallback', credential: null };

import { runConsolidation } from '../brain-lifecycle.js';
import { rollbackObservationSupersede } from '../observation-supersede.js';
import { pruneStaleWithModel } from '../sleep-consolidation.js';

const OLD = '2026-01-01 00:00:00';
const TABLES = ['brain_observations', 'brain_learnings', 'brain_patterns', 'brain_decisions'];
const RUN = { includeGlobalSteps: false } as const;
const keeping =
  (...keep: string[]) =>
  (ids: string[]): string =>
    JSON.stringify({ preserve: ids.filter((id) => keep.includes(id)) });

let tempDir: string;
let db: DatabaseSync;
const where = (condition: string): string[] =>
  TABLES.flatMap((table) =>
    db
      .prepare(`SELECT id FROM ${table} WHERE ${condition} ORDER BY id`)
      .all()
      .map((row) => String(row.id)),
  );
const ended = (): string[] => where('invalid_at IS NOT NULL');
const warned = (): string => vi.mocked(console.warn).mock.calls.flat().join('\n');

describe('the model prune of a dream (T16870)', () => {
  beforeEach(async () => {
    model.seen.length = 0;
    Object.assign(model, { resolved: { source: 'cross-provider', credential: {} }, logins: [] });
    model.answer = () => null;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-model-prune-'));
    await mkdir(join(tempDir, '.cleo'), { recursive: true });
    process.env['CLEO_DIR'] = join(tempDir, '.cleo');
    const { getBrainDb, getBrainNativeDb } = await import('../../store/memory-sqlite.js');
    await getBrainDb(tempDir);
    const handle = getBrainNativeDb(tempDir);
    if (!handle) throw new Error('no brain handle');
    db = handle;

    const { getBrainAccessor } = await import('../../store/memory-accessor.js');
    const accessor = await getBrainAccessor(tempDir);
    const stale = { memoryTier: 'short', qualityScore: 0.2 } as const;
    const observe = (id: string, over = {}) =>
      accessor.addObservation({
        ...stale,
        id,
        type: 'discovery',
        title: `title ${id}`,
        narrative: `text ${id}`,
        contentHash: `h-${id}`,
        sourceType: 'agent',
        createdAt: OLD,
        ...over,
      });
    await observe('O-drop');
    await observe('O-keep', { citationCount: 1 });
    await observe('O-verified');
    await observe('O-good', { qualityScore: 0.6 });
    await observe('O-new', {
      createdAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    });
    await accessor.addLearning({
      ...stale,
      id: 'L-drop',
      insight: 'learning L-drop',
      source: 'test',
      confidence: 0.1,
      createdAt: OLD,
    });
    await accessor.addPattern({
      ...stale,
      id: 'P-keep',
      type: 'workflow',
      pattern: 'pattern P-keep',
      context: 'test',
      extractedAt: OLD,
    });
    await accessor.addDecision({
      ...stale,
      id: 'D-plain',
      type: 'technical',
      decision: 'a decision',
      rationale: 'a reason',
      confidence: 'low',
      createdAt: OLD,
    });
    db.prepare("UPDATE brain_observations SET verified = 1 WHERE id = 'O-verified'").run();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { closeBrainDb } = await import('../../store/memory-sqlite.js');
    closeBrainDb();
    delete process.env['CLEO_DIR'];
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  });

  it('ends what the model lets go, keeps what it wants to keep, and keeps it in later runs without a model', async () => {
    model.answer = keeping('O-keep', 'P-keep');
    const result = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(result.failedSteps).toBeUndefined();
    expect(model.seen).toHaveLength(1);
    expect(model.seen[0]?.map((row) => row.id).sort()).toEqual([
      'L-drop',
      'O-drop',
      'O-keep',
      'P-keep',
    ]);
    expect(model.seen[0]?.find((row) => row.id === 'L-drop')).toMatchObject({
      text: 'learning L-drop',
    });
    expect(model.seen[0]?.every((row) => row.age_days > 300)).toBe(true);
    expect(result.sleepConsolidation).toMatchObject({ pruned: 2, pruneDegraded: false });
    expect(result.tierPromotions.evicted).toEqual([]);
    expect(ended()).toEqual(['O-drop', 'L-drop']);
    expect(
      where("tier_promotion_reason LIKE 'kept by the model%' AND memory_tier = 'medium'"),
    ).toEqual(['O-keep', 'P-keep']);

    await runConsolidation(tempDir, null, 'maintenance', { ...RUN, callModels: false });
    await runConsolidation(tempDir, null, 'manual', RUN);
    expect(model.seen).toHaveLength(1); // nothing left to judge
    expect(ended()).toEqual(['O-drop', 'L-drop']);
  });

  it('writes a receipt before the change that brings every row back', async () => {
    const image = () =>
      TABLES.map((table) =>
        db.prepare(`SELECT id, invalid_at, updated_at FROM ${table} ORDER BY id`).all(),
      );
    const before = image();
    model.answer = keeping();
    const calls = { attempted: 0, answered: 0, allowed: true };
    db.exec(
      `CREATE TRIGGER killed BEFORE UPDATE OF invalid_at ON brain_learnings
       BEGIN SELECT RAISE(ABORT, 'killed'); END`,
    );
    await expect(pruneStaleWithModel(tempDir, calls, 50)).rejects.toThrow('killed');
    expect(image()).toEqual(before);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(join(tempDir, '.cleo', 'backups', 'brain-supersede'))).toHaveLength(1);
    db.exec('DROP TRIGGER killed');

    const pruned = await pruneStaleWithModel(tempDir, calls, 50);
    expect(pruned).toMatchObject({ pruned: 4, preserved: 0 });
    expect(ended()).toHaveLength(4);
    expect(await rollbackObservationSupersede(tempDir, pruned.receiptPath ?? '')).toMatchObject({
      restored: 4,
    });
    expect(image()).toEqual(before);
  });

  it.each([
    ['no answer', null],
    ['an answer of the wrong form', '{"preserve":"O-keep"}'],
    ['no JSON', 'keep them all'],
    ['an unknown id', '{"preserve":["O-keep","O-made-up"]}'],
    ['objects for ids', '{"preserve":[{"id":"O-keep"}]}'],
  ])('with a model that gives %s no stale memory ends, and the next dream asks again', async (_what, answer) => {
    model.answer = () => answer;
    const first = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(ended()).toEqual([]);
    expect(first.sleepConsolidation).toMatchObject({
      pruned: 0,
      pruneDegraded: true,
      pruneDecidedBy: 'nobody',
    });
    expect(first.failedSteps).toEqual([
      {
        step: '3',
        what: 'model prune',
        error: 'no usable model answer; no stale memory was ended',
      },
    ]);
    expect(warned()).toContain('no usable model answer, so no stale memory was ended');

    model.answer = keeping('O-keep');
    const second = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(second.sleepConsolidation).toMatchObject({ pruned: 3, pruneDecidedBy: 'model' });
    expect(ended()).toEqual(['O-drop', 'L-drop', 'P-keep']);
    expect(second.failedSteps).toBeUndefined();
  });

  it.each([
    [
      'a configured model that is stopped or has no login',
      { resolved: { source: 'role', credential: null } },
    ],
    ['a login that has expired', { resolved: NONE, logins: [{}] }],
  ])('with %s no stale memory ends: it is set up and only does not answer', async (_what, state) => {
    Object.assign(model, state);
    const result = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(result.sleepConsolidation).toMatchObject({ pruned: 0, pruneDecidedBy: 'nobody' });
    expect([ended(), result.failedSteps?.map(({ step }) => step)]).toEqual([[], ['3']]);
  });

  it.each([
    ['no model is set up', { resolved: NONE }, {}],
    ['the only login was switched off', { resolved: NONE, logins: [{ disabled: true }] }, {}],
    ['the run may not call one', {}, { callModels: false }],
  ])('when %s the rule decides, and the run says so', async (_what, state, options) => {
    Object.assign(model, state);
    const result = await runConsolidation(tempDir, null, 'manual', { ...RUN, ...options });
    expect(result.sleepConsolidation).toMatchObject({ pruned: 0, pruneDecidedBy: 'rule' });
    expect(result.tierPromotions.evicted).toHaveLength(4);
    expect(result.failedSteps).toBeUndefined();
    expect(warned()).toContain('the rule decided which stale memories end');
    expect(warned()).not.toContain('no stale memory was ended');
  });

  it('spares a memory that was cited or edited while the model thought', async () => {
    model.answer = (ids) => {
      db.prepare("UPDATE brain_observations SET citation_count = 1 WHERE id = 'O-drop'").run();
      db.prepare(
        "UPDATE brain_learnings SET updated_at = '2026-12-31 00:00:00' WHERE id = 'L-drop'",
      ).run();
      return keeping()(ids);
    };
    const result = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(ended()).toEqual(['O-keep', 'P-keep']);
    expect(result.tierPromotions.evicted).toEqual([]);
  });

  it('asks no model when it may not, when the step is switched off, or when nothing is stale', async () => {
    model.answer = keeping();
    await runConsolidation(tempDir, null, 'maintenance', {
      ...RUN,
      callModels: false,
      maxEnded: 0,
    });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      join(tempDir, '.cleo', 'config.json'),
      JSON.stringify({ brain: { sleepConsolidation: { enabled: false } } }),
    );
    const off = await runConsolidation(tempDir, null, 'manual', { ...RUN, maxEnded: 0 });
    expect(off.sleepConsolidation?.ran).toBe(false);
    expect(model.seen).toEqual([]);
  });

  it('stays within the common limit of an unattended run', async () => {
    model.answer = keeping('O-keep');
    const result = await runConsolidation(tempDir, null, 'scheduled', { ...RUN, maxEnded: 2 });
    expect(model.seen[0]).toHaveLength(2);
    expect(ended().length).toBeLessThanOrEqual(2);
    expect((result.sleepConsolidation?.pruned ?? 0) + result.tierPromotions.evicted.length).toBe(
      ended().length,
    );
  });

  it('a prune that fails is named in the result and does not count as nothing to do', async () => {
    model.answer = keeping();
    db.exec(
      `CREATE TRIGGER broken BEFORE UPDATE OF invalid_at ON brain_learnings
       BEGIN SELECT RAISE(ABORT, 'broken store'); END`,
    );
    const result = await runConsolidation(tempDir, null, 'manual', RUN);
    expect(result.failedSteps).toContainEqual({
      step: '3',
      what: 'model prune',
      error: 'broken store',
    });
    expect([ended(), result.tierPromotions.evicted]).toEqual([[], []]); // nor by the rule
  });
});
