/**
 * worktree publish: push the task branch and open its draft PR (T14775,
 * Axiom lost-work CF-1 + EscapePlan push recipe 2026-12-10).
 */
import { describe, expect, it, vi } from 'vitest';
import { ensureTaskAuthor } from '../../tasks/auto-author.js';
import {
  criterionText,
  defaultPrBody,
  ghCredentialArgs,
  loadTaskCriteria,
  type PublishDeps,
  PublishError,
  type PublishRun,
  publishTaskBranch,
  publishTaskBranchOp,
  redactSecrets,
} from '../publish.js';

vi.mock('../../tasks/auto-author.js', () => ({ ensureTaskAuthor: vi.fn() }));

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
  untracked?: string;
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
      if (args[0] === 'ls-files') return ok(opts.untracked ?? '');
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

describe('publish nits from the #3074 review (T14808)', () => {
  it('lists untracked, non-ignored paths (paths only) as a warning and still pushes only commits', async () => {
    const { deps, calls } = fake({
      unpushed: 1,
      untracked: 'notes/todo.md\n.env.local\n',
      prs: ['[{"number":7,"url":"https://github.com/o/r/pull/7"}]'],
    });
    const result = await publishTaskBranch({ worktreePath: '/wt', deps });
    const warning = result.warnings.find((w) => w.includes('untracked'));
    expect(warning).toContain('2 untracked file(s)');
    expect(warning).toContain('notes/todo.md, .env.local');
    const ls = calls.find((c) => c.args[0] === 'ls-files');
    expect(ls?.args).toEqual(['ls-files', '--others', '--exclude-standard']);
    // paths are listed; nothing reads a file's contents
    expect(calls.some((c) => c.args.includes('add') || c.args[0] === 'cat-file')).toBe(false);
  });

  it('names at most 20 untracked paths and counts the rest', async () => {
    const many = Array.from({ length: 25 }, (_, i) => 'f' + i + '.txt').join('\n');
    const { deps } = fake({
      unpushed: 0,
      untracked: many,
      prs: ['[{"number":7,"url":"https://github.com/o/r/pull/7"}]'],
    });
    const result = await publishTaskBranch({ worktreePath: '/wt', deps });
    const warning = result.warnings.find((w) => w.includes('untracked')) ?? '';
    expect(warning).toContain('25 untracked file(s)');
    expect(warning).toContain('f19.txt');
    expect(warning).not.toContain('f20.txt');
    expect(warning).toContain('and 5 more');
  });

  it('a clean worktree adds no untracked warning', async () => {
    const { deps } = fake({
      unpushed: 0,
      prs: ['[{"number":7,"url":"https://github.com/o/r/pull/7"}]'],
    });
    const result = await publishTaskBranch({ worktreePath: '/wt', deps });
    expect(result.warnings.some((w) => w.includes('untracked'))).toBe(false);
  });

  it('redacts a credential in the remote URL and token shapes from a failed push', async () => {
    const token = 'gh' + 'p_' + 'x'.repeat(36);
    const { deps } = fake({
      unpushed: 1,
      push: fail(
        'fatal: unable to access https://octocat:' +
          token +
          '@github.com/o/r.git/: Could not resolve host',
      ),
    });
    const err = await publishTaskBranch({ worktreePath: '/wt', deps }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    const message = (err as PublishError).message;
    expect(message).toContain('https://***@github.com/o/r.git');
    expect(message).not.toContain(token);
    expect(message).not.toContain('octocat');
  });

  it('redactSecrets handles user:pass URLs, bare tokens and Authorization headers', () => {
    const pat = 'github_pat_' + 'A1'.repeat(15);
    expect(redactSecrets('remote https://user:pw@host.example/x.git')).toBe(
      'remote https://***@host.example/x.git',
    );
    expect(redactSecrets('token ' + pat + ' used')).toBe('token *** used');
    expect(redactSecrets('Authorization: Bearer abc.def.ghi')).toBe('Authorization: ***');
    expect(redactSecrets('plain message, no secret')).toBe('plain message, no secret');
  });

  it('redactSecrets leaves no tail of a password that contains a raw @', () => {
    expect(redactSecrets('unable to access https://user:p@ss@word@github.com/o/r.git/: x')).toBe(
      'unable to access https://***@github.com/o/r.git/: x',
    );
    // The AC2 example from the T14808 review: the whole userinfo goes, split at the last @.
    expect(redactSecrets('https://octocat:p@ss@github.com/o/r.git')).toBe(
      'https://***@github.com/o/r.git',
    );
    expect(redactSecrets('https://user:pa@ss@host.example/x')).not.toContain('ss');
    expect(redactSecrets('https://host.example/path@x')).toBe('https://host.example/path@x');
    expect(redactSecrets('fetch https://github.com/o/r.git failed')).toBe(
      'fetch https://github.com/o/r.git failed',
    );
    expect(redactSecrets('see https://host.example?contact=a@b')).toBe(
      'see https://host.example?contact=a@b',
    );
    expect(redactSecrets('see https://u:p@host.example?contact=a@b')).toBe(
      'see https://***@host.example?contact=a@b',
    );
  });
});

describe('default PR body (T14775 AC2)', () => {
  it('opens the draft with a Closes: line naming every criterion, not Refs: AC1', async () => {
    const f = fake({});
    await publishTaskBranch({
      worktreePath: '/wt',
      deps: f.deps,
      criteria: ['AC1: push the branch', 'AC2: open the PR', 'AC3: preamble', 'AC4: failure'],
    });
    const create = f.calls.find((c) => c.tool === 'gh' && c.args[1] === 'create');
    const body = create?.args[create.args.indexOf('--body') + 1] ?? '';
    expect(body).toContain('Closes: T100 AC1,AC2,AC3,AC4');
    expect(body).toContain('- AC3: preamble');
    expect(body).not.toContain('Refs:');
  });

  it('numbers criteria that carry no AC prefix and refuses a blanket close with none', () => {
    expect(defaultPrBody('T9', ['first', 'second'])).toContain('Closes: T9 AC1,AC2');
    const none = defaultPrBody('T9', []);
    expect(none).toContain('Refs: T9');
    expect(none).not.toContain('Closes: T9 AC');
  });
});

describe('loadTaskCriteria reads string and gate criteria (T14775 AC2, review of #3095)', () => {
  const mixed = {
    acceptance: [
      'AC1: a free-text criterion',
      { type: 'test', description: 'AC2: a gate criterion keeps its text in description' },
      { type: 'manual', text: 'AC3: an older row keeps it in text' },
      { type: 'test', description: '' },
      'AC4: another string',
    ],
  };

  it('keeps every criterion of a mixed list, in order, and drops only empty ones', async () => {
    const got = await loadTaskCriteria('T12577', async () => mixed);
    expect(got).toEqual([
      'AC1: a free-text criterion',
      'AC2: a gate criterion keeps its text in description',
      'AC3: an older row keeps it in text',
      'AC4: another string',
    ]);
  });

  it('feeds the default PR body, so a gate criterion is named on the Closes: line', async () => {
    const body = defaultPrBody('T12577', await loadTaskCriteria('T12577', async () => mixed));
    expect(body).toContain('Closes: T12577 AC1,AC2,AC3,AC4');
    expect(body).toContain('- AC2: a gate criterion keeps its text in description');
  });

  it('an unreadable task yields no criteria; criterionText ignores non-criteria', async () => {
    expect(
      await loadTaskCriteria('T1', async () => {
        throw new Error('no store');
      }),
    ).toEqual([]);
    expect(await loadTaskCriteria('T1', async () => null)).toEqual([]);
    expect(criterionText(42)).toBe('');
    expect(criterionText(null)).toBe('');
  });
});

describe('publishTaskBranchOp author provenance (T15266)', () => {
  const author = vi.mocked(ensureTaskAuthor);
  const existing = '[{"number":7,"url":"https://github.com/o/r/pull/7"}]';
  const opts = { worktreePath: '/wt', criteria: ['publish'] };

  it('keeps the new PR and existing warnings when the author cannot be proven', async () => {
    author.mockResolvedValueOnce({ taskId: 'T100', recorded: false, reason: 'no-source' });
    const { deps } = fake({ prs: ['[]', existing], untracked: 'notes.txt' });
    const result = await publishTaskBranchOp({ ...opts, deps });
    expect(result).toMatchObject({
      success: true,
      data: {
        pushed: true,
        pr: { created: true, number: 7 },
        authorWarning: {
          code: 'W_AUTHOR_UNPROVEN',
          reason: 'no-source',
          fix: expect.stringContaining('Only the delivering session should run cleo claim T100'),
        },
        warnings: [
          expect.stringContaining('notes.txt'),
          expect.stringContaining('cleo claim T100'),
        ],
      },
    });
    expect(author).toHaveBeenCalledWith(expect.any(String), {
      taskId: 'T100',
      trigger: 'publish',
      prNumber: 7,
    });
  });

  it.each([
    'task-missing',
    'lookup-failed',
  ] as const)('keeps an existing PR and safely reports %s', async (reason) => {
    if (reason === 'task-missing') {
      author.mockResolvedValueOnce({ taskId: 'T100', recorded: false, reason });
    } else {
      author.mockRejectedValueOnce(new Error('private exception details'));
    }
    const { deps } = fake({ prs: [existing] });
    const result = await publishTaskBranchOp({ ...opts, deps });
    expect(result).toMatchObject({
      success: true,
      data: {
        pr: { created: false },
        authorWarning: { reason, fix: expect.stringContaining('cleo claim T100') },
      },
    });
    expect(JSON.stringify(result)).not.toContain('private exception details');
  });

  it.each([
    true,
    false,
  ])('stays quiet for a proven author (newly recorded: %s)', async (recorded) => {
    author.mockResolvedValueOnce(
      recorded ? { taskId: 'T100', recorded } : { taskId: 'T100', recorded, reason: 'has-author' },
    );
    const { deps } = fake({ prs: [existing] });
    const result = await publishTaskBranchOp({ ...opts, deps });
    expect(result).toMatchObject({ success: true, data: { warnings: [] } });
    expect(result).not.toHaveProperty('data.authorWarning');
  });

  it.each([{ dryRun: true }, { noPr: true }])('skips attribution for %o', async (flags) => {
    author.mockClear();
    const { deps } = fake({ prs: [existing] });
    const result = await publishTaskBranchOp({ ...opts, deps, ...flags });
    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty('data.authorWarning');
    expect(author).not.toHaveBeenCalled();
  });
});
