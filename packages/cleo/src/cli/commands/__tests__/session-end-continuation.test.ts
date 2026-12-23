/** Exercise the real session-end argument parser up to its dispatch boundary. @task T14963 */
import { runCommand } from 'citty';
import { expect, it, vi } from 'vitest';
import { dispatchFromCli, dispatchRaw } from '../../../dispatch/adapters/cli.js';
import { sessionCommand } from '../session.js';

vi.mock('../../../dispatch/adapters/cli.js', () => ({
  dispatchFromCli: vi.fn(),
  dispatchRaw: vi.fn(async () => ({ success: true })),
}));
vi.mock('../../renderers/index.js', () => ({ cliOutput: vi.fn() }));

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

it('dispatches the same ordered plan when markdown output is requested', async () => {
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
  expect(dispatchRaw).toHaveBeenLastCalledWith('query', 'session', 'handoff.show', {});
});
