/**
 * `cleo account-task` (T16053): each verb reaches its core function, prints the
 * task, and turns a refusal into an error envelope with the exit code.
 *
 * @task T16053
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '@cleocode/core/errors.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountTaskCommand } from '../account-task.js';

const { core, output, failure } = vi.hoisted(() => ({
  core: {
    listAccountTasks: vi.fn(),
    showAccountTask: vi.fn(),
    addAccountTask: vi.fn(),
    updateAccountTask: vi.fn(),
    completeAccountTask: vi.fn(),
    cancelAccountTask: vi.fn(),
    reopenAccountTask: vi.fn(),
  },
  output: vi.fn(),
  failure: vi.fn(),
}));

vi.mock('@cleocode/core/tasks/account-tasks.js', () => core);
vi.mock('../../renderers/index.js', () => ({ cliOutput: output, cliError: failure }));

type RunFn = (ctx: { args: Record<string, unknown>; rawArgs: string[] }) => Promise<void>;

function run(name: string, args: Record<string, unknown>): Promise<void> {
  const sub = (accountTaskCommand.subCommands as Record<string, { run?: RunFn }>)[name]?.run;
  if (!sub) throw new Error(`account-task ${name} has no run`);
  return sub({ args, rawArgs: [] });
}

const task = { ref: '00016053', status: 'pending', title: 'Renew the domain' };

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of Object.values(core)) fn.mockResolvedValue(task);
  core.listAccountTasks.mockResolvedValue({ tasks: [task], total: 21 });
});

afterEach(() => {
  process.exitCode = undefined;
});

describe('cleo account-task', () => {
  it.each([
    ['show', { id: 'x' }, 'showAccountTask', ['x']],
    [
      'add',
      { title: 't', note: 'n', priority: 'high' },
      'addAccountTask',
      [{ title: 't', note: 'n', priority: 'high' }],
    ],
    [
      'update',
      { id: 'x', status: 'active', 'if-match': 'v1' },
      'updateAccountTask',
      ['x', { status: 'active', expectedVersion: 'v1' }],
    ],
    [
      'complete',
      { id: 'x', result: 'link' },
      'completeAccountTask',
      ['x', { outcome: 'link', expectedVersion: undefined }],
    ],
    [
      'cancel',
      { id: 'x', reason: 'old', 'if-match': 'v1' },
      'cancelAccountTask',
      ['x', { outcome: 'old', expectedVersion: 'v1' }],
    ],
    [
      'reopen',
      { id: 'x', 'if-match': 'v1' },
      'reopenAccountTask',
      ['x', { expectedVersion: 'v1' }],
    ],
  ] as const)('%s passes its arguments on and prints the task', async (verb, args, fn, passed) => {
    await run(verb, args);
    expect(core[fn]).toHaveBeenCalledWith(...passed);
    expect(output).toHaveBeenCalledWith(
      { task },
      expect.objectContaining({ operation: `account-task.${verb}` }),
    );
  });

  it('lists a page of 20 with the true total, and everything with --all', async () => {
    await run('list', {});
    expect(core.listAccountTasks).toHaveBeenLastCalledWith(
      expect.objectContaining({ all: false, limit: 20, offset: 0 }),
    );
    expect(output.mock.calls[0]?.[1].page).toMatchObject({ total: 21, limit: 20, hasMore: true });
    await run('list', { all: true });
    expect(core.listAccountTasks).toHaveBeenLastCalledWith(
      expect.objectContaining({ all: true, limit: 0 }),
    );
    expect(output.mock.calls[1]?.[1].page).toMatchObject({ total: 21, hasMore: false });
  });

  it('prints a refusal with its fix and sets the exit code', async () => {
    core.updateAccountTask.mockRejectedValue(
      new CleoError(ExitCode.VERSION_CONFLICT, 'changed', { fix: 'read it again' }),
    );
    await run('update', { id: 'x', title: 't' });
    expect(failure).toHaveBeenCalledWith('changed', ExitCode.VERSION_CONFLICT, {
      name: 'E_CONFLICT',
      fix: 'read it again',
    });
    expect(process.exitCode).toBe(ExitCode.VERSION_CONFLICT);
    expect(output).not.toHaveBeenCalled();
  });
});
