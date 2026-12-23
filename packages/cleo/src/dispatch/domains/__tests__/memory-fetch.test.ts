/** T15606 — reject the entire malformed batch before looking in either brain. */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { allocateScratch, releaseScratch } from '@cleocode/core/paths.js';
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
    { args: ['O-1', '--session', 'S', '--fields', 'id', '--mvi', 'full', 'unknown'] },
    { args: ['O-1', '--session=S', '--fields=id', '--mvi=full', 'unknown'] },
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

  it('keeps global values out of the compiled CLI fetch batch in both forms', () => {
    const root = allocateScratch({ owner: 'memory.fetch', purpose: 'cli-flags' });
    const home = join(root, 'home');
    try {
      mkdirSync(join(root, '.git'));
      mkdirSync(join(root, '.cleo'));
      mkdirSync(home);
      const cli = resolve(import.meta.dirname, '../../../../dist/cli/index.js');
      for (const flags of [
        ['--session', 'S', '--idempotency-key', 'K', '--output', 'json'],
        ['--session=S', '--idempotency-key=K', '--output=json'],
        ['--field', '/data/notFound'],
        ['--field=/data/notFound'],
      ]) {
        const r = spawnSync(
          process.execPath,
          [cli, 'memory', 'fetch', 'first', ...flags, 'second'],
          {
            cwd: root,
            env: {
              PATH: process.env.PATH,
              HOME: home,
              CLEO_HOME: home,
              CLEO_WARM: '0',
              CLEO_DISABLE_AUTO_SYNC: '1',
              CLEO_STEWARD_UNIT_DISABLE: '1',
              CLEO_AGENTMBX_DISABLE: '1',
              CLEO_DAEMON_DISABLE: '1',
            },
            encoding: 'utf8',
            timeout: 30_000,
          },
        );
        expect(r.status, r.error?.message ?? r.stderr + r.stdout).toBe(0);
        const result = JSON.parse(r.stdout);
        expect(result.data?.notFound ?? result, flags.join(' ')).toEqual(['first', 'second']);
      }
    } finally {
      releaseScratch(root);
    }
  }, 120_000);

  it('passes through one or more unknown IDs without dropping them', async () => {
    const ids = ['O-missing', 'unknown'];
    const data = { results: [], notFound: ids, tokensEstimated: 0 };
    memoryFetch.mockResolvedValueOnce({ success: true, data });
    const result = await new MemoryHandler().query('fetch', { ids });
    expect(memoryFetch).toHaveBeenCalledWith({ ids }, expect.any(String));
    expect(result).toMatchObject({ success: true, data });
  });
});
