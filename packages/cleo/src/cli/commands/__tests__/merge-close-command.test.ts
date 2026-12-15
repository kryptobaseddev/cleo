/**
 * `cleo merge-close --pr N` (T14878): a refresh that did not happen exits non-zero with the
 * reason and a fix; a refreshed PR prints its check.
 *
 * @task T14878
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCliError = vi.fn();
const mockCliOutput = vi.fn();
const mockRefresh = vi.fn();

vi.mock('../../renderers/index.js', () => ({
  cliError: (...args: unknown[]) => mockCliError(...args),
  cliOutput: (...args: unknown[]) => mockCliOutput(...args),
}));
vi.mock('@cleocode/core/paths.js', () => ({ getProjectRoot: () => '/project' }));
vi.mock('@cleocode/core/tasks/merge-close.js', () => ({
  refreshMergeCloseStatus: (...args: unknown[]) => mockRefresh(...args),
}));

import { mergeCloseCommand } from '../merge-close.js';

async function run(args: Record<string, unknown>): Promise<void> {
  await mergeCloseCommand.run?.({ args, rawArgs: [], cmd: mergeCloseCommand } as never);
}

describe('cleo merge-close (T14878)', () => {
  beforeEach(() => {
    mockCliError.mockReset();
    mockCliOutput.mockReset();
    mockRefresh.mockReset();
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = undefined;
  });

  it('exits non-zero with the reason and the fix when nothing was refreshed', async () => {
    mockRefresh.mockResolvedValue({
      refreshed: false,
      prNumber: 3120,
      reason: 'gh is not available or not authenticated',
      fix: 'Resolve the reason, then run: cleo merge-close --pr 3120',
    });
    await run({ pr: '3120' });
    expect(mockRefresh).toHaveBeenCalledWith('/project', 3120, { dryRun: false });
    expect(process.exitCode).toBe(1);
    expect(mockCliOutput).not.toHaveBeenCalled();
    const [message, , details] = mockCliError.mock.calls[0] ?? [];
    expect(message).toMatch(/PR #3120: gh is not available/);
    expect(details).toMatchObject({
      name: 'E_MERGE_CLOSE_NOT_REFRESHED',
      fix: expect.stringMatching(/cleo merge-close --pr 3120$/),
    });
  });

  it("prints the open PR's state, description and head when refreshed", async () => {
    const result = {
      refreshed: true,
      prNumber: 3121,
      dryRun: true,
      openCheck: { prNumber: 3121, headSha: 'a'.repeat(40), state: 'success', description: 'ok' },
    };
    mockRefresh.mockResolvedValue(result);
    await run({ pr: '3121', 'dry-run': true });
    expect(mockRefresh).toHaveBeenCalledWith('/project', 3121, { dryRun: true });
    expect(process.exitCode).toBeUndefined();
    expect(mockCliOutput.mock.calls[0]?.[0]).toEqual(result);
  });

  it('refuses a PR that is not a number', async () => {
    await run({ pr: 'abc' });
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(6);
  });
});
