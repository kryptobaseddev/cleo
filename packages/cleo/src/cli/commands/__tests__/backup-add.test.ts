/**
 * Unit tests for `cleo backup add` (T13724: `--note` exposure).
 *
 * Verifies the `backup add` subcommand run handler in backup.ts:
 *   - `--note <text>` reaches the dispatch params as `note`
 *   - without `--note`, a `--destination` still produces the legacy
 *     `destination:<dir>` note, and the destination itself reaches dispatch
 *     (T13209)
 *   - `--global` keeps passing `includeGlobal: true`
 *
 * dispatchFromCli is mocked — no store or backup is touched. Pattern mirrors
 * backup-export.test.ts.
 *
 * @task T13724
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchFromCli } from '../../../dispatch/adapters/cli.js';
import { backupCommand } from '../backup.js';

vi.mock('../../../dispatch/adapters/cli.js', () => ({
  dispatchFromCli: vi.fn().mockResolvedValue(undefined),
}));

type AddArgs = {
  destination?: string;
  note?: string;
  global?: boolean;
  keep?: string;
};

/**
 * Invoke the citty `backup add` subcommand's run handler with the given args.
 *
 * @param args - Arguments to pass to the add run handler.
 */
async function runAdd(args: AddArgs): Promise<void> {
  const addCmd = backupCommand.subCommands?.['add'];
  if (!addCmd || typeof addCmd !== 'object' || !('run' in addCmd)) {
    throw new Error('backup add subcommand not found');
  }
  const merged = { destination: undefined, note: undefined, global: false, ...args };
  await (addCmd as { run: (ctx: { args: typeof merged }) => Promise<void> }).run({ args: merged });
}

describe('T13724 cleo backup add — --note', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes --note through to the dispatch params', async () => {
    await runAdd({ note: 'before store surgery' });

    expect(dispatchFromCli).toHaveBeenCalledWith(
      'mutate',
      'admin',
      'backup',
      {
        type: 'snapshot',
        note: 'before store surgery',
        includeGlobal: false,
      },
      { command: 'backup' },
    );
  });

  it('keeps the legacy destination note when --note is absent', async () => {
    await runAdd({ destination: '/mnt/backups' });

    expect(dispatchFromCli).toHaveBeenCalledWith(
      'mutate',
      'admin',
      'backup',
      {
        type: 'snapshot',
        note: 'destination:/mnt/backups',
        includeGlobal: false,
        // T13209: the destination now reaches the backup itself.
        destination: '/mnt/backups',
      },
      { command: 'backup' },
    );
  });

  it('lets --note win over --destination and keeps --global', async () => {
    await runAdd({ note: 'nightly', destination: '/mnt/backups', global: true });

    expect(dispatchFromCli).toHaveBeenCalledWith(
      'mutate',
      'admin',
      'backup',
      {
        type: 'snapshot',
        note: 'nightly',
        includeGlobal: true,
        destination: '/mnt/backups',
      },
      { command: 'backup' },
    );
  });
});

describe('T16713 cleo backup keep and release', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    'keep',
    'release',
  ] as const)('%s passes the id, the reason and the scope', async (name) => {
    const command = backupCommand.subCommands?.[name];
    const args = { id: 'snapshot-20260101-000000', reason: 'sync fault', scope: 'global' };
    await (command as { run: (ctx: { args: typeof args }) => Promise<void> }).run({ args });

    expect(dispatchFromCli).toHaveBeenCalledWith(
      'mutate',
      'admin',
      'backup',
      { action: name, backupId: args.id, reason: args.reason, scope: 'global' },
      { command: 'backup' },
    );
  });

  it('add --keep passes the reason, and refuses an empty one', async () => {
    await runAdd({ keep: 'before the repair' });
    expect(dispatchFromCli).toHaveBeenCalledWith(
      'mutate',
      'admin',
      'backup',
      expect.objectContaining({ type: 'snapshot', keep: 'before the repair' }),
      { command: 'backup' },
    );

    vi.clearAllMocks();
    await runAdd({ keep: ' ' });
    expect(dispatchFromCli).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(6);
    process.exitCode = undefined;
  });
});
