/**
 * `cleo resume` (T15078): a smaller-page re-read shares the first read's query
 * scope, so each git or gh question is asked once per invocation.
 *
 * @task T15078
 */
import { cachedQuery } from '@cleocode/paths';
import { afterEach, describe, expect, it, vi } from 'vitest';

const computeResumeBoard = vi.fn();
const fitResumeBoard = vi.fn();
const cliError = vi.fn();
const cliOutput = vi.fn();

vi.mock('@cleocode/core/sessions/resume-board.js', () => ({ computeResumeBoard, fitResumeBoard }));
vi.mock('@cleocode/core/paths.js', () => ({ getProjectRoot: () => '/p' }));
vi.mock('../../renderers/index.js', () => ({ cliError, cliOutput }));

const { resumeCommand } = await import('../resume.js');

afterEach(() => {
  for (const fn of [computeResumeBoard, fitResumeBoard, cliError, cliOutput]) fn.mockReset();
  process.exitCode = undefined;
});

describe('cleo resume query scope (T15078)', () => {
  it('re-reads a smaller page inside the first read scope', async () => {
    let asked = 0;
    computeResumeBoard.mockImplementation(async () => {
      cachedQuery('t15078-resume-probe', () => ++asked);
      return { recovery: undefined };
    });
    fitResumeBoard
      .mockReturnValueOnce({ withinBudget: false, board: {} })
      .mockReturnValueOnce({ withinBudget: true, board: {} });
    await resumeCommand.run?.({ args: { limit: '40' }, rawArgs: [], cmd: resumeCommand } as never);
    expect(computeResumeBoard).toHaveBeenCalledTimes(2);
    expect(asked).toBe(1);
    expect(cliOutput).toHaveBeenCalledTimes(1);
  });
});
