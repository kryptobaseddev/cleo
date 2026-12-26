/** Exercise the real session-end argument parser up to its dispatch boundary. @task T14963 */
import { runCommand } from 'citty';
import { afterEach, expect, it, vi } from 'vitest';
import { dispatchFromCli, dispatchRaw } from '../../../dispatch/adapters/cli.js';
import { cliError, cliOutput } from '../../renderers/index.js';
import { sessionCommand } from '../session.js';

const { dispatch, read, emit } = vi.hoisted(() => ({
  dispatch: vi.fn(),
  read: vi.fn(),
  emit: vi.fn(),
}));
vi.mock('../../../dispatch/adapters/cli.js', () => ({
  dispatchFromCli: vi.fn(),
  dispatchRaw: dispatch,
}));
vi.mock('../../renderers/index.js', () => ({ cliOutput: vi.fn(), cliError: vi.fn() }));
vi.mock('@cleocode/core/internal', () => ({
  sessionDebriefShow: read,
  emitHandoffMarkdown: emit,
  getProjectRoot: () => '/project',
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const receipt = { sessionId: 'writer', ended: true };
const handoff = {
  claimedTaskIdsAtEnd: ['T123'],
  continuation: {
    nextActions: ['Read', 'Decide'],
    changedWork: ['Fix'],
    blockers: ['STOP for review'],
    branches: ['task/T123'],
    worktrees: ['/work'],
    prHeads: ['#42@abcdef'],
    refs: ['D123'],
  },
};

it('keeps the first action as the hint and dispatches every continuation list in order', async () => {
  await runCommand(sessionCommand, {
    rawArgs: [
      'end',
      '--session=writer',
      '--note',
      'Waiting',
      '--changed',
      'Added a check',
      '--next-action',
      'Read the review',
      '--blocker=Approval pending',
      '--next-action=Continue the release',
      '--changed=Replayed the queue',
      '--branch=task/T1',
      '--worktree',
      '/work',
      '--pr-head=42@abcdef',
      '--ref',
      'T1',
    ],
  });
  expect(dispatchFromCli).toHaveBeenLastCalledWith(
    'mutate',
    'session',
    'end',
    {
      sessionId: 'writer',
      note: 'Waiting',
      nextAction: 'Read the review',
      continuation: {
        changedWork: ['Added a check', 'Replayed the queue'],
        nextActions: ['Read the review', 'Continue the release'],
        blockers: ['Approval pending'],
        branches: ['task/T1'],
        worktrees: ['/work'],
        prHeads: ['42@abcdef'],
        refs: ['T1'],
      },
    },
    { command: 'session', operation: 'session.end' },
  );
});

it.each([
  [[], undefined, []],
  [['--next-action='], '', ['']],
  [['--next-action', 'One'], 'One', ['One']],
  [
    ['--next-action=', '--next-action= First ', '--next-action=Last'],
    'First',
    ['', ' First ', 'Last'],
  ],
])('selects the first usable stop action for %j', async (args, nextAction, nextActions) => {
  await runCommand(sessionCommand, { rawArgs: ['stop', ...args] });
  expect(dispatchFromCli).toHaveBeenLastCalledWith(
    'mutate',
    'session',
    'end',
    expect.objectContaining({ nextAction, continuation: expect.objectContaining({ nextActions }) }),
    expect.anything(),
  );
});

it('exports the complete writer handoff without reading the latest session', async () => {
  dispatch.mockResolvedValueOnce({ success: true, data: receipt });
  read.mockResolvedValueOnce({ success: true, data: { sessionId: 'writer', handoff } });
  await runCommand(sessionCommand, {
    rawArgs: ['end', '--emit-markdown=out.md', '--next-action=Read', '--next-action=Decide'],
  });
  expect(dispatchRaw).toHaveBeenNthCalledWith(
    1,
    'mutate',
    'session',
    'end',
    expect.objectContaining({
      nextAction: 'Read',
      continuation: expect.objectContaining({ nextActions: ['Read', 'Decide'] }),
    }),
  );
  expect(dispatchRaw).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith('/project', 'writer');
  expect(emit).toHaveBeenCalledWith('out.md', handoff, { sessionId: 'writer' });
  expect(cliOutput).toHaveBeenCalledWith(receipt, expect.anything());
});

it('retains every continuation field and clears stale PR status even without a hint', async () => {
  dispatch.mockResolvedValueOnce({
    success: true,
    data: { sessionId: 'writer', handoff: { ...handoff, actionPrStatus: 'merged' } },
  });
  await runCommand(sessionCommand, { rawArgs: ['handoff'] });
  expect(cliOutput).toHaveBeenCalledWith(
    {
      handoff: expect.objectContaining({
        ...handoff,
        sessionId: 'writer',
        actionPrStatus: 'unknown',
      }),
    },
    expect.anything(),
  );
});

it.each([
  'missing',
  'mismatched',
  'write',
])('reports %s export failure with the end receipt', async (fault) => {
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw Error('exit');
  });
  dispatch.mockResolvedValueOnce({ success: true, data: receipt });
  read.mockResolvedValueOnce({
    success: true,
    data:
      fault === 'missing'
        ? null
        : { sessionId: fault === 'mismatched' ? 'other' : 'writer', handoff },
  });
  if (fault === 'write') emit.mockRejectedValueOnce(new Error('disk full'));
  await expect(
    runCommand(sessionCommand, { rawArgs: ['end', '--emit-markdown=out.md'] }),
  ).rejects.toThrow('exit');
  expect(emit).toHaveBeenCalledTimes(fault === 'write' ? 1 : 0);
  expect(cliError).toHaveBeenCalledWith(
    expect.stringContaining('export failed'),
    1,
    expect.objectContaining({
      name: 'E_EXPORT_FAILED',
      retryable: false,
      fix: expect.stringContaining('session show writer'),
    }),
    { operation: 'session.end' },
    { data: receipt },
  );
  expect(cliOutput).not.toHaveBeenCalled();
});

it.each([
  '--session=writer',
  '--note=STOP',
  '--next-action=Check',
  '--blocker=STOP',
  '--emit-markdown=out.md',
])('refuses %s with bulk end before dispatch', async (flag) => {
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw Error('exit');
  });
  await expect(
    runCommand(sessionCommand, { rawArgs: ['end', '--stale=7d', '--apply', flag] }),
  ).rejects.toThrow('exit');
  expect(cliError).toHaveBeenCalledWith(
    expect.stringContaining('--stale'),
    expect.anything(),
    expect.objectContaining({ name: 'E_INVALID_INPUT' }),
    { operation: 'session.end' },
  );
  expect(dispatchFromCli).not.toHaveBeenCalled();
  expect(dispatchRaw).not.toHaveBeenCalled();
});

it.each([
  ['--note', 'STOP', '--note=other'],
  ['--session=writer', '--session=other'],
  ['--emit-markdown=a', '--emit-markdown=b'],
  ['--session='],
  ['--blocker', '--ref=T803'],
  ['--next-action'],
  ['--changed=done', '--changed='],
  ['--emit-markdown='],
])('refuses ambiguous or empty %s before ending anything', async (...flags) => {
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw Error('exit');
  });
  await expect(runCommand(sessionCommand, { rawArgs: ['end', ...flags] })).rejects.toThrow('exit');
  expect(cliError).toHaveBeenCalledWith(
    expect.stringContaining(flags[0]!.split('=')[0]!),
    2,
    expect.objectContaining({ name: 'E_INVALID_INPUT' }),
    { operation: 'session.end' },
  );
  expect(dispatchFromCli).not.toHaveBeenCalled();
  expect(dispatchRaw).not.toHaveBeenCalled();
});
