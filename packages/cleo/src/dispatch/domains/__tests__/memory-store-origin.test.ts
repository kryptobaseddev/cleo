/**
 * The origins a store call names reach core, and a malformed one is refused
 * before core is called (T16179).
 *
 * @task T16179
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { memoryLearningStore, memoryPatternStore } = vi.hoisted(() => ({
  memoryLearningStore: vi.fn(),
  memoryPatternStore: vi.fn(),
}));

// The module the handler loads on its first store call.
vi.mock('../../../../../core/src/memory/engine-compat.js', () => ({
  memoryLearningStore,
  memoryPatternStore,
}));

import { MemoryHandler } from '../memory.js';

const STORES = {
  'pattern.store': {
    params: { pattern: 'Search, then fetch', context: 'Lookup' },
    store: memoryPatternStore,
  },
  'learning.store': {
    params: { insight: 'Search, then fetch', source: 'manual' },
    store: memoryLearningStore,
  },
} as const;

describe('origins named on memory store operations (T16179)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A call that gets through succeeds, so only the check itself can refuse it.
    for (const { store } of Object.values(STORES)) {
      store.mockResolvedValue({ success: true, data: { id: 'E001' } });
    }
  });

  it.each([
    'pattern.store',
    'learning.store',
  ] as const)('%s passes linkedDoc to core', async (op) => {
    const { params, store } = STORES[op];

    const result = await new MemoryHandler().mutate(op, { ...params, linkedDoc: 'origin-design' });

    expect(result.success).toBe(true);
    expect(store).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ linkedDoc: 'origin-design' }),
      expect.any(String),
    );
  });

  it.each([
    ['pattern.store', { linkedDoc: 123 }, 'linkedDoc must be a string'],
    ['learning.store', { linkedDoc: ['origin-design'] }, 'linkedDoc must be a string'],
    ['pattern.store', { examples: 'T1' }, 'examples must be an array of strings'],
    ['learning.store', { applicableTypes: [1] }, 'applicableTypes must be an array of strings'],
  ] as const)('%s refuses %j before core is called', async (op, origin, message) => {
    const { params, store } = STORES[op];

    const result = await new MemoryHandler().mutate(op, { ...params, ...origin });

    expect(result).toMatchObject({ success: false, error: { code: 'E_INVALID_INPUT', message } });
    expect(store).not.toHaveBeenCalled();
  });
});
