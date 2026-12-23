/** T15606 — reject the entire malformed batch before looking in either brain. */
import { describe, expect, it, vi } from 'vitest';
import { MemoryHandler } from '../memory.js';

const memoryFetch = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/core/memory/engine-compat', () => ({ memoryFetch }));

describe('memory.fetch', () => {
  it.each([
    { ids: undefined },
    { ids: [] },
    { ids: 'O-1' },
    { ids: [null, 'O-1'] },
    { ids: ['O-1', 2] },
    { ids: ['O-1', '   '] },
    { ids: [''] },
    { ids: ['O-1,O-2'] },
  ])('rejects invalid ids $ids before retrieval', async ({ ids }) => {
    memoryFetch.mockClear();
    const result = await new MemoryHandler().query('fetch', { ids });
    expect(memoryFetch).not.toHaveBeenCalled();
    expect(result.error?.code).toBe('E_INVALID_INPUT');
  });

  it('passes through one or more unknown IDs without dropping them', async () => {
    const ids = ['O-missing', 'unknown'];
    const data = { results: [], notFound: ids, tokensEstimated: 0 };
    memoryFetch.mockResolvedValueOnce({ success: true, data });
    const result = await new MemoryHandler().query('fetch', { ids });
    expect(memoryFetch).toHaveBeenCalledWith({ ids }, expect.any(String));
    expect(result).toMatchObject({ success: true, data });
  });
});
