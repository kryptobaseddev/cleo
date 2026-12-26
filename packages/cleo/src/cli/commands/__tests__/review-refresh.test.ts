/**
 * A recorded verdict or review request starts the refresh of its own PR (T14817).
 *
 * @task T14817
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeGlobalValueFlags } from '../../lib/strict-args.js';

const startMergeSweep = vi.fn(
  async (): Promise<{ started: true } | { started: false; reason: string }> => ({ started: true }),
);
const reportMergeCloseNotRefreshed = vi.fn(async () => undefined);
const recordReviewVerdict = vi.fn(async () => ({ id: 'v1' }));
const recordReviewRequest = vi.fn(async () => undefined);
const approvePr = vi.fn(async () => ({ recorded: [], checks: [] }));
vi.mock('@cleocode/core/tasks/review-approve.js', () => ({ approvePr }));
const cliOutput = vi.fn();
const cliError = vi.fn();
const refreshPrLinks = vi.fn(async () => []);
const linkedPrsFor = vi.fn(async () => []);
const state = vi.hoisted(() => ({ root: '/proj', rootCalls: 0 }));

vi.mock('../../merge-sweep-spawn.js', async (original) => ({
  ...(await original<typeof import('../../merge-sweep-spawn.js')>()),
  startMergeSweep,
  reportMergeCloseNotRefreshed,
}));
vi.mock('@cleocode/core/paths.js', () => ({
  getProjectRoot: () => {
    state.rootCalls += 1;
    return state.root;
  },
}));
vi.mock('@cleocode/core/tasks/review-dispatch.js', () => ({ runReviewDispatch: vi.fn() }));
vi.mock('@cleocode/core/tasks/review-request.js', () => ({
  assertRequesterNotAuthor: vi.fn(async () => null),
  recordReviewRequest,
  namedReviewersFor: async () => [],
}));
vi.mock('@cleocode/core/tasks/review-verdict.js', () => ({
  LOCAL_REVIEW: 0,
  buildReviewPacket: vi.fn(),
  checkPrReviews: vi.fn(),
  recordReviewVerdict,
}));
vi.mock('../../renderers/index.js', () => ({ cliOutput, cliError }));
vi.mock('@cleocode/core/tasks/pr-link.js', () => ({
  refreshPrLinks,
  linkedPrsFor,
  linkPrToTasks: vi.fn(),
}));

describe.each(['refresh', 'links', 'approve'])('review %s scope (T15471)', (verb) => {
  const call = async (...args: string[]) => {
    const { reviewCommand } = await import('../review.js');
    const prefix = verb === 'approve' ? ['3425', '--reason', 'verified'] : [];
    await runCommand(reviewCommand, {
      rawArgs: normalizeGlobalValueFlags([verb, ...prefix, ...args]),
    });
  };
  const previousExit = process.exitCode;
  beforeEach(() => {
    vi.clearAllMocks();
    state.rootCalls = 0;
  });
  afterEach(() => {
    process.exitCode = previousExit;
  });

  it.each([
    ['3425'],
    ['T15469'],
    ['--taks', 'T1'],
    ['--pr=3425'],
    ['--task'],
    ['--task='],
    ['--task', '--json'],
    ['--task', '--taks'],
    ['--task', '--'],
    ['--task=--output'],
    ['--task', 'T1, --quiet'],
    ['--task', 'T1, T1'],
    ['--task', 'T1,,T2'],
    ['--field', '--task=T1'],
    ['--task', ' , '],
    ['--task', 'T1', 'T2'],
    ['--task=T1', '--task=T2'],
    ['--', 'T1'],
  ])('refuses a malformed selector %s before accessing the project', async (...args) => {
    await call(...args);
    expect(process.exitCode).toBe(6);
    expect(cliError).toHaveBeenCalledWith(expect.stringContaining('--task'), 6, {
      name: 'E_VALIDATION',
      fix: expect.stringContaining('cleo review ' + verb),
    });
    expect(approvePr).not.toHaveBeenCalled();
    expect(state.rootCalls).toBe(0);
    expect(refreshPrLinks).not.toHaveBeenCalled();
    expect(linkedPrsFor).not.toHaveBeenCalled();
  });
  it('preserves an explicit task list, the equals form and an intentional all-task read', async () => {
    const fn = verb === 'refresh' ? refreshPrLinks : linkedPrsFor;
    await call('--task', 'T1, T2', '--field', '/data/links', '--quiet');
    await call('--task=T1', '--json');
    await call('--human');
    await call('--output', 'json', '--task=T2');
    if (verb === 'approve') {
      const base = { prNumber: 3425, reason: 'verified' };
      expect(approvePr.mock.calls).toEqual([
        ['/proj', { ...base, taskIds: ['T1', 'T2'] }],
        ['/proj', { ...base, taskIds: ['T1'] }],
        ['/proj', base],
        ['/proj', { ...base, taskIds: ['T2'] }],
      ]);
      return;
    }
    expect(fn.mock.calls).toEqual([
      ['/proj', ['T1', 'T2']],
      ['/proj', ['T1']],
      ['/proj', undefined],
      ['/proj', ['T2']],
    ]);
  });

  if (verb === 'approve') {
    it('T15473: does not count a --reason value like "--task=x" or "--task" as a --task flag', async () => {
      const { reviewCommand } = await import('../review.js');
      await runCommand(reviewCommand, {
        rawArgs: normalizeGlobalValueFlags(['approve', '3425', '--reason', '--task=x']),
      });
      await runCommand(reviewCommand, {
        rawArgs: normalizeGlobalValueFlags(['approve', '3425', '--reason', '--task']),
      });
      await runCommand(reviewCommand, {
        rawArgs: normalizeGlobalValueFlags([
          'approve',
          '3425',
          '--reason',
          '--task=x',
          '--task',
          'T1',
        ]),
      });
      expect(cliError).not.toHaveBeenCalled();
      expect(approvePr.mock.calls).toEqual([
        ['/proj', { prNumber: 3425, reason: '--task=x' }],
        ['/proj', { prNumber: 3425, reason: '--task' }],
        ['/proj', { prNumber: 3425, reason: '--task=x', taskIds: ['T1'] }],
      ]);

      // A repeated real --task flag alongside a --task=x reason value is still refused.
      approvePr.mockClear();
      await runCommand(reviewCommand, {
        rawArgs: normalizeGlobalValueFlags([
          'approve',
          '3425',
          '--reason',
          '--task=x',
          '--task',
          'T1',
          '--task',
          'T2',
        ]),
      });
      expect(process.exitCode).toBe(6);
      expect(cliError).toHaveBeenCalledWith(expect.stringContaining('--task'), 6, {
        name: 'E_VALIDATION',
        fix: expect.stringContaining('cleo review approve'),
      });
      expect(approvePr).not.toHaveBeenCalled();
    });
  }
});

type RunFn = (ctx: { args: Record<string, unknown> }) => Promise<void>;

async function sub(name: 'verdict' | 'request'): Promise<RunFn> {
  const { reviewCommand } = await import('../review.js');
  const cmd = reviewCommand as unknown as { subCommands: Record<string, { run: RunFn }> };
  return cmd.subCommands[name]?.run as RunFn;
}

describe('review verdict and request refresh their own PR (T14817)', () => {
  beforeEach(() => {
    startMergeSweep.mockClear();
    reportMergeCloseNotRefreshed.mockClear();
    recordReviewVerdict.mockClear();
    recordReviewRequest.mockClear();
    cliOutput.mockClear();
    state.root = '/proj';
    state.rootCalls = 0;
  });

  const verdictArgs = {
    pr: '3090',
    task: 'T1',
    ac: 'AC1',
    met: true,
    reason: 'the diff delivers it',
    packet: 'x'.repeat(64),
  };

  it('records local evidence verdicts without refreshing a PR', async () => {
    const { reviewCommand } = await import('../review.js');
    const { buildReviewPacket } = await import('@cleocode/core/tasks/review-verdict.js');
    await runCommand(reviewCommand, { rawArgs: ['packet', 'local', '--task', 'T1'] });
    expect(buildReviewPacket).toHaveBeenCalledWith('/proj', 0, 'T1');
    await runCommand(reviewCommand, {
      rawArgs: [
        'verdict',
        'local',
        '--task',
        'T1',
        '--ac',
        'AC1',
        '--met',
        '--reason',
        'verified',
        '--packet',
        verdictArgs.packet,
      ],
    });
    expect(recordReviewVerdict).toHaveBeenCalledWith(
      '/proj',
      expect.objectContaining({ prNumber: 0, taskId: 'T1' }),
    );
    expect(startMergeSweep).not.toHaveBeenCalled();
  });

  it('a counted verdict starts an immediate refresh of that PR only', async () => {
    await (await sub('verdict'))({ args: verdictArgs });
    expect(startMergeSweep).toHaveBeenCalledTimes(1);
    expect(startMergeSweep).toHaveBeenCalledWith('/proj', {
      throttled: false,
      command: 'review',
      prNumber: 3090,
    });
    expect(cliOutput).toHaveBeenCalledWith(
      { id: 'v1', mergeClose: { status: 'pending', fix: 'cleo merge-close --pr 3090' } },
      { command: 'review', operation: 'review.verdict' },
    );
  });

  it('with no gh credentials the real sweep start declines and the verdict is still recorded and printed (T14827)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'review-nocreds-'));
    const home = mkdtempSync(join(tmpdir(), 'review-nogh-'));
    try {
      mkdirSync(join(root, '.cleo'), { recursive: true });
      writeFileSync(
        join(root, '.cleo', 'project-context.json'),
        JSON.stringify({ evidence: { ciSatisfies: true } }),
      );
      state.root = root;
      const actual = await vi.importActual<typeof import('../../merge-sweep-spawn.js')>(
        '../../merge-sweep-spawn.js',
      );
      const spawned: string[][] = [];
      let result: unknown;
      startMergeSweep.mockImplementationOnce((async (r: string, o: object) => {
        result = await actual.startMergeSweep(r, {
          ...(o as { throttled: boolean; command: string }),
          deps: {
            spawnChild: (args: string[]) => void spawned.push(args),
            env: { GH_CONFIG_DIR: home },
            cwd: root,
            execPath: 'node',
            script: '/cli/index.js',
          },
        });
        return result;
      }) as never);
      await (await sub('verdict'))({ args: verdictArgs });
      expect(result).toEqual({ started: false, reason: 'sweeps are off here' });
      expect(spawned).toEqual([]);
      expect(recordReviewVerdict).toHaveBeenCalledTimes(1);
      expect(cliOutput).toHaveBeenCalledWith(
        {
          id: 'v1',
          mergeClose: {
            status: 'skipped',
            reason: 'sweeps are off here',
            fix: 'cleo merge-close --pr 3090',
          },
        },
        { command: 'review', operation: 'review.verdict' },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a verdict whose refresh did not start reports it with the fix (T14878)', async () => {
    startMergeSweep.mockResolvedValueOnce({ started: false, reason: 'sweeps are off here' });
    await (await sub('verdict'))({ args: verdictArgs });
    expect(reportMergeCloseNotRefreshed).toHaveBeenCalledWith('/proj', 3090, 'sweeps are off here');
    expect(cliOutput).toHaveBeenCalledWith(
      {
        id: 'v1',
        mergeClose: {
          status: 'skipped',
          reason: 'sweeps are off here',
          fix: 'cleo merge-close --pr 3090',
        },
      },
      { command: 'review', operation: 'review.verdict' },
    );
    await (await sub('verdict'))({ args: verdictArgs });
    expect(reportMergeCloseNotRefreshed).toHaveBeenCalledTimes(1);
  });

  it('a verdict reads the project root once and reuses it (T14827)', async () => {
    await (await sub('verdict'))({ args: verdictArgs });
    expect(state.rootCalls).toBe(1);
  });

  it('withdrawing a reviewer starts no refresh; naming one still does (T14827)', async () => {
    await (await sub('request'))({
      args: {
        pr: '3091',
        task: 'T1',
        reviewer: 'axiom-dev',
        withdraw: true,
        reason: 'wrong person',
      },
    });
    expect(recordReviewRequest).toHaveBeenCalledTimes(1);
    expect(startMergeSweep).not.toHaveBeenCalled();
  });
  it('a shadow verdict never refreshes anything', async () => {
    await (await sub('verdict'))({ args: { ...verdictArgs, shadow: true } });
    expect(recordReviewVerdict).toHaveBeenCalledTimes(1);
    expect(startMergeSweep).not.toHaveBeenCalled();
    expect(cliOutput).toHaveBeenCalledWith(
      { id: 'v1' },
      { command: 'review', operation: 'review.verdict' },
    );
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
