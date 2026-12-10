/**
 * worktree publish: push the task branch and open its draft PR (T14775,
 * Axiom lost-work CF-1 + EscapePlan push recipe 2026-12-10).
 */
import { describe, expect, it } from 'vitest';
import {
  ghCredentialArgs,
  type PublishDeps,
  PublishError,
  type PublishRun,
  publishTaskBranch,
  publishTaskBranchOp,
} from '../publish.js';

interface Call {
  tool: 'git' | 'gh';
  args: string[];
  env?: NodeJS.ProcessEnv;
}

const ok = (stdout = ''): PublishRun => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string, code: number | null = 1): PublishRun => ({
  code,
  stdout: '',
  stderr,
});

function fake(opts: {
  branch?: string;
  unpushed?: number;
  dirty?: string;
  push?: PublishRun;
  prs?: string[];
  creates?: PublishRun[];
}): { deps: PublishDeps; calls: Call[]; slept: number[] } {
  const calls: Call[] = [];
  const slept: number[] = [];
  const prs = [...(opts.prs ?? [])];
  const creates = [...(opts.creates ?? [])];
  const deps: PublishDeps = {
    git: (_cwd, args, env) => {
      calls.push({ tool: 'git', args, env });
      if (args[0] === 'rev-parse') return ok((opts.branch ?? 'task/T100-thing') + '\n');
      if (args[0] === 'rev-list') return ok(String(opts.unpushed ?? 1) + '\n');
      if (args[0] === 'status') return ok(opts.dirty ?? '');
      if (args[0] === 'symbolic-ref') return ok('origin/main\n');
      if (args.includes('push')) return opts.push ?? ok();
      return fail('unexpected git ' + args.join(' '));
    },
    gh: (_cwd, args) => {
      calls.push({ tool: 'gh', args });
      if (args[1] === 'list') return ok(prs.shift() ?? '[]');
      if (args[1] === 'create') return creates.shift() ?? ok('https://github.com/o/r/pull/7\n');
      return fail('unexpected gh');
    },
    ghPath: () => '/opt/homebrew/bin/gh',
    sleep: async (ms) => {
      slept.push(ms);
    },
  };
  return { deps, calls, slept };
}

describe('publishTaskBranch (T14775)', () => {
  it('pushes the task branch with no prompt, only the gh credential helper, never force, then opens a draft PR', async () => {
    const { deps, calls } = fake({
      unpushed: 2,
      prs: ['[]', '[{"number":7,"url":"https://github.com/o/r/pull/7"}]'],
    });
    const result = await publishTaskBranch({ worktreePath: '/wt', deps });
    expect(result).toMatchObject({
      taskId: 'T100',
      branch: 'task/T100-thing',
      unpushedBefore: 2,
      pushed: true,
    });
    expect(result.pr).toEqual({ number: 7, url: 'https://github.com/o/r/pull/7', created: true });
    const push = calls.find((c) => c.args.includes('push'));
    expect(push?.args).toEqual([
      '-c',
      'credential.helper=',
      '-c',
      'credential.helper=!/opt/homebrew/bin/gh auth git-credential',
      'push',
      '--set-upstream',
      'origin',
      'HEAD:refs/heads/task/T100-thing',
    ]);
    expect(push?.args.some((a) => a.includes('force') || a.startsWith('+'))).toBe(false);
    expect(push?.env?.['GIT_TERMINAL_PROMPT']).toBe('0');
    const create = calls.find((c) => c.args[1] === 'create');
    expect(create?.args).toContain('--draft');
    expect(
      create?.args.slice(create.args.indexOf('--base'), create.args.indexOf('--base') + 2),
    ).toEqual(['--base', 'main']);
  });

  it('finds the open PR before creating one, so a second publish is a no-op PR-wise', async () => {
    const { deps, calls } = fake({
      unpushed: 0,
      prs: ['[{"number":9,"url":"https://github.com/o/r/pull/9"}]'],
    });
    const result = await publishTaskBranch({ worktreePath: '/wt', deps });
    expect(result.pushed).toBe(false);
    expect(result.pr).toEqual({ number: 9, url: 'https://github.com/o/r/pull/9', created: false });
    expect(calls.some((c) => c.args[1] === 'create')).toBe(false);
  });

  it('after a transient 5xx on create, looks for the PR first and does not create a duplicate', async () => {
    const { deps, calls } = fake({
      prs: ['[]', '[{"number":11,"url":"https://github.com/o/r/pull/11"}]'],
      creates: [fail('HTTP 502: Bad Gateway')],
    });
    const result = await publishTaskBranch({ worktreePath: '/wt', deps });
    expect(result.pr).toEqual({ number: 11, url: 'https://github.com/o/r/pull/11', created: true });
    expect(calls.filter((c) => c.args[1] === 'create')).toHaveLength(1);
  });

  it('retries a transient create failure with backoff, then gives up naming the fix', async () => {
    const { deps, slept } = fake({
      creates: [fail('HTTP 503'), fail('HTTP 503'), fail('HTTP 503')],
    });
    await expect(publishTaskBranch({ worktreePath: '/wt', deps })).rejects.toMatchObject({
      code: 'E_PUBLISH_PR_FAILED',
    });
    expect(slept).toEqual([5000, 10000]);
  });

  it('refuses main and any non-task branch without running a push', async () => {
    for (const branch of ['main', 'feature/x']) {
      const { deps, calls } = fake({ branch });
      await expect(publishTaskBranch({ worktreePath: '/wt', deps })).rejects.toBeInstanceOf(
        PublishError,
      );
      expect(calls.some((c) => c.args.includes('push'))).toBe(false);
    }
  });

  it('refuses a task id that does not own the branch', async () => {
    const { deps } = fake({});
    await expect(
      publishTaskBranch({ worktreePath: '/wt', taskId: 'T999', deps }),
    ).rejects.toMatchObject({
      code: 'E_PUBLISH_REFUSED',
    });
  });

  it('a push timeout reports the unsaved commit count and the fix', async () => {
    const { deps } = fake({ unpushed: 3, push: fail('', null) });
    const err = await publishTaskBranch({ worktreePath: '/wt', deps, timeoutMs: 120_000 }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(PublishError);
    expect(err.code).toBe('E_PUBLISH_PUSH_FAILED');
    expect(err.message).toContain('timed out after 120s');
    expect(err.message).toContain('3 commit(s) are still on no remote');
  });

  it('dry run pushes nothing and creates nothing, and warns about dirty files', async () => {
    const { deps, calls } = fake({ unpushed: 1, dirty: ' M src/a.ts\n' });
    const result = await publishTaskBranch({ worktreePath: '/wt', deps, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.dirtyFiles).toEqual(['src/a.ts']);
    expect(calls.some((c) => c.args.includes('push') || c.args[1] === 'create')).toBe(false);
    expect(result.warnings.join(' ')).toContain('would push 1 commit');
  });

  it('the op form turns a refusal into an engine error with its fix', async () => {
    const { deps } = fake({ branch: 'main' });
    const result = await publishTaskBranchOp({ worktreePath: '/wt', deps });
    expect(result.success).toBe(false);
  });

  it('quotes a gh path with spaces in the credential helper', () => {
    expect(ghCredentialArgs('/Applications/My Tools/gh')[3]).toBe(
      'credential.helper=!"/Applications/My Tools/gh" auth git-credential',
    );
    expect(ghCredentialArgs(null)[3]).toBe('credential.helper=!gh auth git-credential');
  });
});
