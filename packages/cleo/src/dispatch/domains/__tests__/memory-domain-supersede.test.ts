/**
 * The memory domain forwards both supersede links and serves lesson replace and
 * retire (T15658): `--superseded-by` used to be dropped here.
 *
 * @task T15658
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => ({
  memoryDecisionStore: vi.fn(),
  memoryLessonReplace: vi.fn(),
  memoryLessonRetire: vi.fn(),
}));

vi.mock('@cleocode/core/memory/engine-compat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/memory/engine-compat')>()),
  ...engine,
}));

import { MemoryHandler } from '../memory.js';

const refusal = { code: 'E_NOT_FOUND', message: 'missing', fix: 'cleo memory lessons' };

beforeEach(() => {
  for (const fn of Object.values(engine)) {
    fn.mockReset().mockResolvedValue({ success: false, error: refusal });
  }
});

describe('memory domain supersede and lesson operations (T15658)', () => {
  it.each(['supersedes', 'supersededBy'])('decision.store forwards %s', async (link) => {
    const params = { decision: 'a', rationale: 'b', [link]: 'D001' };
    const result = await new MemoryHandler().mutate('decision.store', params);
    expect(engine.memoryDecisionStore.mock.calls[0]?.[0]).toMatchObject(params);
    expect(result.error).toMatchObject(refusal);
  });

  it.each([
    ['lesson.replace', engine.memoryLessonReplace, { id: 'O-1', text: 'why', title: 'rule' }],
    ['lesson.retire', engine.memoryLessonRetire, { id: 'O-1' }],
  ])('%s calls the engine and keeps its refusal', async (operation, fn, params) => {
    const handler = new MemoryHandler();
    expect(handler.getSupportedOperations().mutate).toContain(operation);
    const result = await handler.mutate(operation, {
      ...params,
      reason: 'outdated',
      scope: 'global',
    });
    expect(fn.mock.calls[0]?.[0]).toEqual({ ...params, scope: 'global' });
    expect(result.error).toMatchObject(refusal);
  });

  it('lesson.retire requires a reason', async () => {
    const result = await new MemoryHandler().mutate('lesson.retire', { id: 'O-1' });
    expect(result.error?.code).toBe('E_INVALID_INPUT');
    expect(engine.memoryLessonRetire).not.toHaveBeenCalled();
  });
});
