/**
 * A recorded verdict or review request starts the refresh of its own PR (T14817).
 *
 * @task T14817
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const startMergeSweep = vi.fn(async () => ({ started: true as const }));
const recordReviewVerdict = vi.fn(async () => ({ id: 'v1' }));
const recordReviewRequest = vi.fn(async () => undefined);
const cliOutput = vi.fn();

vi.mock('../../merge-sweep-spawn.js', () => ({ startMergeSweep }));
vi.mock('@cleocode/core/paths.js', () => ({ getProjectRoot: () => '/proj' }));
vi.mock('@cleocode/core/tasks/review-dispatch.js', () => ({ runReviewDispatch: vi.fn() }));
vi.mock('@cleocode/core/tasks/review-request.js', () => ({
  recordReviewRequest,
  namedReviewersFor: async () => [],
}));
vi.mock('@cleocode/core/tasks/review-verdict.js', () => ({
  buildReviewPacket: vi.fn(),
  checkPrReviews: vi.fn(),
  recordReviewVerdict,
}));
vi.mock('../../renderers/index.js', () => ({ cliOutput, cliError: vi.fn() }));

type RunFn = (ctx: { args: Record<string, unknown> }) => Promise<void>;

async function sub(name: 'verdict' | 'request'): Promise<RunFn> {
  const { reviewCommand } = await import('../review.js');
  const cmd = reviewCommand as unknown as { subCommands: Record<string, { run: RunFn }> };
  return cmd.subCommands[name]?.run as RunFn;
}

describe('review verdict and request refresh their own PR (T14817)', () => {
  beforeEach(() => {
    startMergeSweep.mockClear();
    recordReviewVerdict.mockClear();
    recordReviewRequest.mockClear();
    cliOutput.mockClear();
  });

  const verdictArgs = {
    pr: '3090',
    task: 'T1',
    ac: 'AC1',
    met: true,
    reason: 'the diff delivers it',
    packet: 'x'.repeat(64),
  };

  it('a counted verdict starts an immediate refresh of that PR only', async () => {
    await (await sub('verdict'))({ args: verdictArgs });
    expect(startMergeSweep).toHaveBeenCalledTimes(1);
    expect(startMergeSweep).toHaveBeenCalledWith('/proj', {
      throttled: false,
      command: 'review',
      prNumber: 3090,
    });
  });

  it('with no gh credentials the refresh does not start and the verdict is still recorded and printed', async () => {
    startMergeSweep.mockResolvedValueOnce({ started: false, reason: 'no gh credentials' } as never);
    await (await sub('verdict'))({ args: verdictArgs });
    expect(recordReviewVerdict).toHaveBeenCalledTimes(1);
    expect(cliOutput).toHaveBeenCalledWith(
      { id: 'v1' },
      { command: 'review', operation: 'review.verdict' },
    );
  });

  it('a shadow verdict never refreshes anything', async () => {
    await (await sub('verdict'))({ args: { ...verdictArgs, shadow: true } });
    expect(recordReviewVerdict).toHaveBeenCalledTimes(1);
    expect(startMergeSweep).not.toHaveBeenCalled();
  });

  it('a refused verdict starts no refresh', async () => {
    recordReviewVerdict.mockRejectedValueOnce(new Error('author of the task'));
    await expect((await sub('verdict'))({ args: verdictArgs })).rejects.toThrow();
    expect(startMergeSweep).not.toHaveBeenCalled();
  });

  it('a review request starts an immediate refresh of that PR', async () => {
    await (await sub('request'))({ args: { pr: '3091', task: 'T1,T2', reviewer: 'axiom-dev' } });
    expect(recordReviewRequest).toHaveBeenCalledTimes(2);
    expect(startMergeSweep).toHaveBeenCalledWith('/proj', {
      throttled: false,
      command: 'review',
      prNumber: 3091,
    });
  });
});
