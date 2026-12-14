import { beforeEach, describe, expect, it, vi } from 'vitest';

// T14905 review nits: the CLI layer of cleo sync disable. Unregistering the subcommand, or
// dropping --scope on the way to the store, must fail here.
const calls = vi.hoisted(() => ({ disable: [] as unknown[] }));
vi.mock('@cleocode/core/cloud/nexus-sync-switch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cleocode/core/cloud/nexus-sync-switch.js')>();
  return {
    ...actual,
    disableSyncStore: async (opts: unknown) => {
      calls.disable.push(opts);
      return {
        scope: (opts as { scope?: string }).scope ?? 'project',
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

type Sub = { subCommands?: Record<string, unknown> };

describe('cleo sync disable CLI layer (T14905)', () => {
  beforeEach(() => {
    calls.disable.length = 0;
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  it('registers disable as a sync subcommand', () => {
    const subs = (syncCommand as unknown as Sub).subCommands ?? {};
    expect(Object.keys(subs)).toContain('disable');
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
    const subs = (syncCommand as unknown as Sub).subCommands ?? {};
    const disable = subs['disable'] as { run: (ctx: unknown) => Promise<void> };
    await disable.run({ args: { scope: 'global' }, rawArgs: ['--scope', 'global'], cmd: disable });
    expect(calls.disable[0]).toMatchObject({ scope: 'global' });
  });
});
