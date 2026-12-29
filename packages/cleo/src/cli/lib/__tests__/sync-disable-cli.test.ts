import { beforeEach, describe, expect, it, vi } from 'vitest';

// T14905 review nits: the CLI layer of cleo sync disable. Unregistering the subcommand, or
// dropping --scope on the way to the store, must fail here.
const calls = vi.hoisted(() => ({
  disable: [] as Array<{ scope?: string; flags?: string[]; reason?: string }>,
}));
vi.mock('@cleocode/core/cloud/nexus-sync-switch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cleocode/core/cloud/nexus-sync-switch.js')>();
  return {
    ...actual,
    disableSyncStore: async (opts: { scope?: string; flags?: string[]; reason?: string }) => {
      calls.disable.push(opts);
      return {
        scope: opts.scope ?? 'project',
        dbPath: '/x',
        changed: [],
        flags: {},
        warnings: [],
      };
    },
  };
});

import { syncCommand } from '../../commands/sync.js';
import { runSyncDisable } from '../nexus-vault-cli.js';

type RunFn = (ctx: { args: Record<string, unknown>; rawArgs: string[] }) => Promise<void>;
const subs = (): Record<string, { run?: RunFn }> =>
  syncCommand.subCommands as Record<string, { run?: RunFn }>;

describe('cleo sync disable CLI layer (T14905)', () => {
  beforeEach(() => {
    calls.disable.length = 0;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  it('registers disable as a sync subcommand', () => {
    expect(Object.keys(subs())).toContain('disable');
  });

  it('passes --scope global through to the store', async () => {
    await runSyncDisable({ scope: 'global' });
    expect(calls.disable).toHaveLength(1);
    expect(calls.disable[0]).toMatchObject({ scope: 'global' });
  });

  it('defaults to the project scope and passes the named flag', async () => {
    await runSyncDisable({ flag: 'push' });
    expect(calls.disable[0]).toMatchObject({ scope: 'project', flags: ['sync.push'] });
  });

  it('the registered disable subcommand runs the same path with its --scope', async () => {
    const run = subs()['disable']?.run;
    expect(run).toBeTypeOf('function');
    await run?.({
      args: { scope: 'global', reason: 'large backlog' },
      rawArgs: ['--scope', 'global', '--reason', 'large backlog'],
    });
    expect(calls.disable[0]).toMatchObject({ scope: 'global', reason: 'large backlog' });
  });
});
