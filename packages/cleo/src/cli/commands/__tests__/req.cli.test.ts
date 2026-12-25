/** Argv-level routing checks for typed requirement commands (T12292). */
import { runCommand } from 'citty';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchFromCli } from '../../../dispatch/adapters/cli.js';
import { reqCommand } from '../req.js';

vi.mock('../../../dispatch/adapters/cli.js', () => ({ dispatchFromCli: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

describe('req argv routing', () => {
  it.each([
    ['migrate', 'T121'],
    ['migrate', 'T121', '--no-apply'],
  ])('keeps migration preview read-only for %j', async (...rawArgs) => {
    await runCommand(reqCommand, { rawArgs });
    expect(dispatchFromCli).toHaveBeenCalledExactlyOnceWith(
      'query',
      'tasks',
      'req.migrate.preview',
      { taskId: 'T121', apply: false },
      { command: 'req migrate' },
    );
  });

  it('requires the explicit apply flag for migration mutation', async () => {
    await runCommand(reqCommand, { rawArgs: ['migrate', 'T121', '--apply'] });
    expect(dispatchFromCli).toHaveBeenCalledExactlyOnceWith(
      'mutate',
      'tasks',
      'req.migrate',
      { taskId: 'T121', apply: true },
      { command: 'req migrate' },
    );
  });

  it('preserves the full gate JSON argument for canonical validation', async () => {
    const gate = JSON.stringify({
      kind: 'test',
      command: 'node',
      args: ['axiom-app/scripts/verify-partner-completion.mjs', '--task', 'T121'],
      expect: 'exit0',
      description: 'Verify partner criteria',
      req: 'PARTNER-121',
      timeoutMs: 1800000,
    });
    await runCommand(reqCommand, { rawArgs: ['add', 'T121', '--gate', gate] });
    expect(dispatchFromCli).toHaveBeenCalledExactlyOnceWith(
      'mutate',
      'tasks',
      'req.add',
      { taskId: 'T121', gate },
      { command: 'req add' },
    );
  });

  it('routes req replace with the REQ-ID, the gate JSON and an optional reason (T12988)', async () => {
    const gate = JSON.stringify({
      kind: 'test',
      command: 'pnpm',
      args: ['--filter', 'app', 'exec', 'vitest', 'run'],
      expect: 'pass',
      description: 'Tests pass',
    });
    await runCommand(reqCommand, {
      rawArgs: ['replace', 'T121', 'PARTNER-121', '--gate', gate, '--reason', 'moved worktree'],
    });
    expect(dispatchFromCli).toHaveBeenCalledExactlyOnceWith(
      'mutate',
      'tasks',
      'req.replace',
      { taskId: 'T121', req: 'PARTNER-121', gate, reason: 'moved worktree' },
      { command: 'req replace' },
    );
  });

  it('routes an AC selector and the new gate name separately (T15785)', async () => {
    const gate = JSON.stringify({
      kind: 'test',
      command: 'node',
      args: ['--test'],
      req: 'HOOK-01',
      description: 'Check recovery',
      expect: 'pass',
    });
    await runCommand(reqCommand, { rawArgs: ['replace', 'T121', 'ac4', '--gate', gate] });
    expect(dispatchFromCli).toHaveBeenCalledExactlyOnceWith(
      'mutate',
      'tasks',
      'req.replace',
      { taskId: 'T121', req: 'ac4', gate },
      { command: 'req replace' },
    );
  });

  it('routes req move with the criterion and the target task (T14200)', async () => {
    await runCommand(reqCommand, { rawArgs: ['move', 'T121', 'AC2', '--to', 'T122'] });
    expect(dispatchFromCli).toHaveBeenCalledExactlyOnceWith(
      'mutate',
      'tasks',
      'req.move',
      { taskId: 'T121', criterion: 'AC2', to: 'T122' },
      { command: 'req move' },
    );
  });

  it('lists requirements through the read route', async () => {
    await runCommand(reqCommand, { rawArgs: ['list', 'T121'] });
    expect(dispatchFromCli).toHaveBeenCalledExactlyOnceWith(
      'query',
      'tasks',
      'req.list',
      { taskId: 'T121' },
      { command: 'req list' },
    );
  });

  it('rejects missing required gate arguments before dispatch', async () => {
    await expect(runCommand(reqCommand, { rawArgs: ['add', 'T121'] })).rejects.toThrow();
    expect(dispatchFromCli).not.toHaveBeenCalled();
  });
});
