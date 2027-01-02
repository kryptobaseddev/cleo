/**
 * The detached merge sweep start (T14817): a recorded verdict or request starts it at once;
 * the lazy start on read commands still obeys the 5-minute claim.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@cleocode/core/tasks/merge-close.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/core/tasks/merge-close.js')>()),
  lazySweepBlockedReason: async () => null,
}));

import { holdMergeRefresh } from '@cleocode/core/tasks/merge-close.js';
import {
  reportMergeCloseNotRefreshed,
  reviewRefreshReceipt,
  startMergeSweep,
} from '../merge-sweep-spawn.js';

describe('startMergeSweep (T14817)', () => {
  let root: string;
  let calls: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }>;
  const deps = (env: NodeJS.ProcessEnv) => ({
    spawnChild: (args: string[], cwd: string, childEnv: NodeJS.ProcessEnv) => {
      calls.push({ args, cwd, env: childEnv });
    },
    env,
    cwd: root,
    execPath: 'node',
    script: '/cli/index.js',
  });
  const withCiSatisfies = (value: boolean) => {
    mkdirSync(join(root, '.cleo'), { recursive: true });
    writeFileSync(
      join(root, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { ciSatisfies: value } }),
    );
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'merge-sweep-spawn-'));
    calls = [];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('starts a one-PR refresh when a PR number is given (T14817)', async () => {
    withCiSatisfies(true);
    const res = await startMergeSweep(root, {
      throttled: false,
      command: 'review',
      prNumber: 3090,
      deps: deps({ GH_TOKEN: 'x' }),
    });
    expect(res).toEqual({ started: true });
    expect(calls[0]?.args).toEqual(['/cli/index.js', 'done', '--from-merge', '3090', '--quiet']);
  });

  it('T16493: starts nothing while a refresh of the same PR waits, and one again after it', async () => {
    withCiSatisfies(true);
    const refresh = (prNumber: number) =>
      startMergeSweep(root, {
        throttled: false,
        command: 'review',
        prNumber,
        deps: deps({ GH_TOKEN: 'x' }),
      });
    expect(await refresh(7)).toEqual({ started: true });
    expect(await refresh(7)).toMatchObject({ started: false, scheduled: true });
    expect(await refresh(8)).toEqual({ started: true });
    holdMergeRefresh(root, 7, calls[0]?.env['CLEO_MERGE_REFRESH_TOKEN'] ?? '')();
    expect(await refresh(7)).toEqual({ started: true });
    expect(calls.map((c) => c.args[3])).toEqual(['7', '8', '7']);
  });

  it('T15300: a child that fails to spawn reports a skipped refresh', async () => {
    withCiSatisfies(true);
    const result = await startMergeSweep(root, {
      throttled: false,
      command: 'review',
      prNumber: 7,
      deps: {
        cwd: root,
        execPath: join(root, 'absent-executable'),
        script: 'unused',
        env: { GH_TOKEN: 'x' },
      },
    });
    expect(reviewRefreshReceipt(7, result)).toEqual({
      status: 'skipped',
      reason: 'could not start',
      fix: 'cleo merge-close --pr 7',
    });
    expect(readdirSync(join(root, '.cleo'))).toEqual(['project-context.json']);
  });

  it('minIntervalMs coalesces refreshes of one PR and runs one trailing refresh (#3143 nit)', async () => {
    withCiSatisfies(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      const refresh = (pr: number) =>
        startMergeSweep(root, {
          throttled: false,
          command: 'review',
          prNumber: pr,
          minIntervalMs: 15_000,
          deps: {
            ...deps({ GH_TOKEN: 'x' }),
            // Each refresh gets its turn at once.
            spawnChild: (args: string[], cwd: string, childEnv: NodeJS.ProcessEnv) => {
              calls.push({ args, cwd, env: childEnv });
              holdMergeRefresh(cwd, pr, childEnv['CLEO_MERGE_REFRESH_TOKEN'] ?? '')();
            },
          },
        });
      expect(await refresh(5101)).toEqual({ started: true });
      expect(reviewRefreshReceipt(5101, await refresh(5101))).toMatchObject({
        status: 'pending',
        fix: 'cleo merge-close --pr 5101',
      });
      // Ten more calls inside the interval start nothing now...
      for (let i = 0; i < 10; i++) expect((await refresh(5101)).started).toBe(false);
      // ...another PR is not held back by it...
      expect(await refresh(5102)).toEqual({ started: true });
      expect(calls.map((c) => c.args[3])).toEqual(['5101', '5102']);
      // ...and one trailing refresh runs when the interval ends, so the last verdict is reflected.
      await vi.advanceTimersByTimeAsync(15_000);
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      expect(calls.map((c) => c.args[3])).toEqual(['5101', '5102', '5101']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts a detached "done --from-merge all" sweep at once for a recorded verdict', async () => {
    withCiSatisfies(true);
    const res = await startMergeSweep(root, {
      throttled: false,
      command: 'review',
      deps: deps({ GH_TOKEN: 'x' }),
    });
    expect(res).toEqual({ started: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['/cli/index.js', 'done', '--from-merge', 'all', '--quiet']);
    expect(calls[0]?.cwd).toBe(root);
    expect(calls[0]?.env['CLEO_MERGE_SWEEP_CHILD']).toBe('1');
    expect(calls[0]?.env['CLEO_MERGE_SWEEP']).toBe('off');
  });

  it('an immediate start ignores the 5-minute claim; a throttled one obeys it', async () => {
    withCiSatisfies(true);
    const env = { GH_TOKEN: 'x' };
    expect(
      (await startMergeSweep(root, { throttled: true, command: 'show', deps: deps(env) })).started,
    ).toBe(true);
    const again = await startMergeSweep(root, {
      throttled: true,
      command: 'show',
      deps: deps(env),
    });
    expect(again.started).toBe(false);
    const verdict = await startMergeSweep(root, {
      throttled: false,
      command: 'review',
      deps: deps(env),
    });
    expect(verdict.started).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('T15505: a start from a worktree claims and spawns in the main checkout, never the worktree', async () => {
    withCiSatisfies(true);
    writeFileSync(join(root, '.cleo', 'project-info.json'), JSON.stringify({ projectId: 'p' }));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
        cwd: root,
        stdio: 'ignore',
      });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = join(root, 'wt');
    git('worktree', 'add', '-q', '-b', 'task/T1', worktree);
    // No project-context.json in the worktree: the owner's is the one read.
    const env = { GH_TOKEN: 'x', CLEO_WORKTREE_ROOT: worktree, CLEO_PROJECT_HASH: 'h' };
    const res = await startMergeSweep(worktree, {
      throttled: true,
      command: 'show',
      deps: deps(env),
    });
    expect(res).toEqual({ started: true });
    expect(calls[0]?.cwd).toBe(root);
    expect(calls[0]?.env).not.toHaveProperty('CLEO_WORKTREE_ROOT');
    expect(existsSync(join(root, '.cleo', 'merge-sweep.claim'))).toBe(true);
    expect(existsSync(join(worktree, '.cleo', 'merge-sweep.claim'))).toBe(false);
    // Once the worktree is gone, a late start writes nothing there.
    rmSync(worktree, { recursive: true, force: true });
    expect(
      await startMergeSweep(worktree, {
        throttled: false,
        command: 'review',
        prNumber: 1,
        deps: deps(env),
      }),
    ).toEqual({ started: false, reason: 'no CLEO project at ' + worktree });
    expect(existsSync(worktree)).toBe(false);
  });

  it('starts nothing in a project that does not take merged CI as evidence', async () => {
    withCiSatisfies(false);
    const res = await startMergeSweep(root, {
      throttled: false,
      command: 'review',
      deps: deps({ GH_TOKEN: 'x' }),
    });
    expect(res.started).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('starts nothing without gh credentials, in CI, or in a git hook', async () => {
    withCiSatisfies(true);
    const home = mkdtempSync(join(tmpdir(), 'no-gh-'));
    try {
      for (const env of [
        { GH_CONFIG_DIR: home },
        { GH_TOKEN: 'x', CI: 'true' },
        { GH_TOKEN: 'x', GIT_INDEX_FILE: '/tmp/idx' },
        { GH_TOKEN: 'x', CLEO_MERGE_SWEEP: 'off' },
      ]) {
        const res = await startMergeSweep(root, {
          throttled: false,
          command: 'review',
          deps: deps(env),
        });
        expect(res.started).toBe(false);
      }
      expect(calls).toHaveLength(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('never throws when the project context is missing', async () => {
    const res = await startMergeSweep(root, {
      throttled: false,
      command: 'review',
      deps: deps({ GH_TOKEN: 'x' }),
    });
    expect(res.started).toBe(false);
  });
});

describe("a verdict's refresh that did not start says so (T14878)", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'merge-close-refresh-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('prints the reason and the cleo merge-close fix on stderr, and logs it', async () => {
    const lines: string[] = [];
    await reportMergeCloseNotRefreshed(
      root,
      3122,
      'not a ciSatisfies project',
      (line) => void lines.push(line),
    );
    expect(lines).toEqual([
      'cleo/merge-close not refreshed for PR #3122: not a ciSatisfies project. Run: cleo merge-close --pr 3122\n',
    ]);
    const log = join(root, '.cleo', 'logs', 'merge-close-refresh.jsonl');
    expect(existsSync(log)).toBe(true);
    expect(JSON.parse(readFileSync(log, 'utf-8').trim())).toMatchObject({
      pr: 3122,
      command: 'cleo review',
      reason: 'not a ciSatisfies project',
    });
  });
});
