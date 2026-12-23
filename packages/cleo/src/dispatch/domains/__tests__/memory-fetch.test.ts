/** T15606 — reject the entire malformed batch before looking in either brain. */
import { runCommand } from 'citty';
import { describe, expect, it, vi } from 'vitest';
import { memoryCommand } from '../../../cli/commands/memory.js';
import { dispatchFromCli } from '../../adapters/cli.js';
import { MemoryHandler } from '../memory.js';

vi.mock('../../adapters/cli.js', () => ({ dispatchFromCli: vi.fn() }));
const memoryFetch = vi.hoisted(() => vi.fn());
vi.mock('@cleocode/core/memory/engine-compat', () => ({ memoryFetch }));

describe('memory.fetch', () => {
  async function fetchFromCli(...args: string[]) {
    const dispatch = vi.mocked(dispatchFromCli).mockClear();
    await runCommand(memoryCommand, { rawArgs: ['fetch', ...args] });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const [gateway, domain, operation, params] = dispatch.mock.calls[0]!;
    expect([gateway, domain, operation]).toEqual(['query', 'memory', 'fetch']);
    return new MemoryHandler().query(operation, params);
  }

  it.each([
    { args: ['O-1', 'unknown'] },
    { args: ['O-1 unknown'] },
    { args: ['O-1,unknown'] },
    { args: ['O-1', '--idempotency-key', 'K', 'unknown'] },
    { args: ['O-1', 'unknown', '--idempotency-key=K'] },
    { args: ['O-1', '--output', 'id', 'unknown', '--field', '/data/results'] },
  ])('preserves each positional ID through CLI dispatch $args', async ({ args }) => {
    const data = { results: [{ id: 'O-1' }], notFound: ['unknown'], tokensEstimated: 1 };
    memoryFetch.mockClear().mockResolvedValueOnce({ success: true, data });
    const result = await fetchFromCli(...args);
    expect(memoryFetch).toHaveBeenCalledWith({ ids: ['O-1', 'unknown'] }, expect.any(String));
    expect(result).toMatchObject({ success: true, data });
  });

  it.each([
    { args: ['O-1', ' '] },
    { args: ['O-1,,O-2'] },
  ])('refuses malformed CLI input $args before any retrieval', async ({ args }) => {
    memoryFetch.mockClear();
    const result = await fetchFromCli(...args);
    expect(memoryFetch).not.toHaveBeenCalled();
    expect(result.error?.code).toBe('E_INVALID_INPUT');
  });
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
