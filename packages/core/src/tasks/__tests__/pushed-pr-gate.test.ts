/**
 * T14875: `cleo done` / `cleo complete` refuse a task whose code is unpushed or
 * has no open or merged PR. git runs for real against a local bare `origin`
 * (no network); gh is a fake, so no test ever reaches GitHub.
 *
 * @task T14875
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  getTaskAccessor: vi.fn(),
}));

vi.mock('../../config.js', () => ({
  loadConfig: vi.fn().mockResolvedValue({ lifecycle: { mode: 'strict' } }),
  getRawConfigValue: vi.fn().mockResolvedValue(undefined),
}));

import { type getAccessor, getTaskAccessor } from '../../store/data-accessor.js';
import type { PublishRun } from '../../worktree/publish.js';
import { defaultPublishDeps } from '../../worktree/publish.js';
import { completeTaskStrict } from '../complete.js';
import { assessPushedPr, requirePushedWithPr } from '../pushed-pr-gate.js';

const TASK = 'T900';
const BRANCH = 'fix/T900-thing';

let dir: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commit(cwd: string, file: string, body: string): void {
  writeFileSync(join(cwd, file), body);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `change ${file}`);
}

/** A fake gh: the PR list it returns (or a failure), recording every call. */
function fakeGh(result: PublishRun | null, ghPath: string | null = '/usr/bin/gh') {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      git: defaultPublishDeps.git,
      ghPath: () => ghPath,
      gh: (_cwd: string, args: string[]): PublishRun => {
        calls.push(args);
        return result ?? { code: 0, stdout: '[]', stderr: '' };
      },
    },
  };
}

const prs = (rows: { number: number; state: string }[]): PublishRun => ({
  code: 0,
  stdout: JSON.stringify(rows.map((r) => ({ ...r, url: `https://x/pull/${r.number}` }))),
  stderr: '',
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pushed-pr-gate-'));
  const origin = join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  repo = join(dir, 'repo');
  git(dir, 'init', '-q', '-b', 'main', repo);
  git(repo, 'remote', 'add', 'origin', origin);
  commit(repo, 'README.md', 'base\n');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('assessPushedPr (T14875)', () => {
  it('a task with no branch is not judged and calls no gh (AC2: no code, unaffected)', () => {
    const gh = fakeGh(null);
    expect(assessPushedPr(repo, TASK, { deps: gh.deps }).status).toBe('not-applicable');
    expect(() => requirePushedWithPr(repo, TASK, { deps: gh.deps })).not.toThrow();
    expect(gh.calls).toEqual([]);
  });

  it('a branch with no commits beyond origin/main is not judged', () => {
    git(repo, 'branch', BRANCH);
    expect(assessPushedPr(repo, TASK, { deps: fakeGh(null).deps }).status).toBe('not-applicable');
  });

  it('a project without an origin remote is not judged', () => {
    git(repo, 'remote', 'remove', 'origin');
    git(repo, 'switch', '-q', '-c', BRANCH);
    commit(repo, 'a.ts', 'a\n');
    expect(assessPushedPr(repo, TASK, { deps: fakeGh(null).deps }).status).toBe('not-applicable');
  });

  it('does not take T90 branches for task T9', () => {
    git(repo, 'switch', '-q', '-c', 'fix/T9000-other');
    commit(repo, 'a.ts', 'a\n');
    expect(assessPushedPr(repo, TASK, { deps: fakeGh(null).deps }).status).toBe('not-applicable');
  });

  it('AC1: unpushed commits refuse with the exact push command for the worktree', () => {
    const wt = join(dir, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt);
    commit(wt, 'a.ts', 'a\n');
    commit(wt, 'b.ts', 'b\n');
    const gh = fakeGh(prs([{ number: 7, state: 'OPEN' }]));
    const found = assessPushedPr(repo, TASK, { deps: gh.deps });
    expect(found).toMatchObject({ status: 'unpushed', branch: BRANCH, unpushed: 2 });
    expect(() => requirePushedWithPr(repo, TASK, { deps: gh.deps })).toThrow(
      expect.objectContaining({
        codeName: 'E_TASK_UNPUSHED',
        fix: expect.stringContaining(`git -C ${found.cwd} push -u origin ${BRANCH}`),
      }),
    );
    expect(found.cwd?.endsWith('/wt')).toBe(true);
    // An open PR for older pushed commits does not excuse newer local ones.
    expect(gh.calls).toEqual([]);
  });

  it('AC1: a worktree path with a space is shell-quoted, and the printed push command runs as printed', () => {
    // CLEO's macOS worktree root is ~/Library/Application Support/cleo/worktrees.
    const wt = join(dir, 'Application Support', 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt);
    commit(wt, 'a.ts', 'a\n');
    const gh = fakeGh(prs([{ number: 7, state: 'OPEN' }]));
    let fix = '';
    try {
      requirePushedWithPr(repo, TASK, { deps: gh.deps });
    } catch (err) {
      fix = (err as { fix?: string }).fix ?? '';
    }
    const push = /Push it: (git -C '[^']*Application Support\/wt' push -u origin \S+) \(or/.exec(
      fix,
    )?.[1];
    expect(push, fix).toBeDefined();
    expect(fix).toMatch(/--path '[^']*Application Support\/wt'/);
    // The shell reads the printed command back as one -C argument: it pushes the branch.
    execFileSync('sh', ['-c', push ?? 'false'], { stdio: 'ignore' });
    expect(assessPushedPr(repo, TASK, { deps: gh.deps }).status).toBe('pass');
  });

  it('AC2: pushed code with no PR refuses with gh pr create and cleo worktree publish', () => {
    git(repo, 'switch', '-q', '-c', BRANCH);
    commit(repo, 'a.ts', 'a\n');
    git(repo, 'push', '-q', '-u', 'origin', BRANCH);
    const gh = fakeGh(prs([{ number: 3, state: 'CLOSED' }]));
    expect(assessPushedPr(repo, TASK, { deps: gh.deps }).status).toBe('no-pr');
    expect(() => requirePushedWithPr(repo, TASK, { deps: gh.deps })).toThrow(
      expect.objectContaining({
        codeName: 'E_TASK_NO_PR',
        fix: expect.stringMatching(
          new RegExp(`gh pr create --head ${BRANCH} --fill.*cleo worktree publish ${TASK}`),
        ),
      }),
    );
    expect(gh.calls[0]).toEqual(expect.arrayContaining(['pr', 'list', '--head', BRANCH]));
  });

  /** A fake gh holding PR #31 only for the query that names `match` (a --head name or a --search sha). */
  function ghHolding(match: (args: string[]) => boolean) {
    const calls: string[][] = [];
    const deps = {
      ...fakeGh(null).deps,
      gh: (_cwd: string, args: string[]): PublishRun => {
        calls.push(args);
        return match(args) ? prs([{ number: 31, state: 'OPEN' }]) : prs([]);
      },
    };
    return { calls, deps };
  }

  it('AC2: a local branch pushed under another remote name is held by the PR of its upstream', () => {
    const local = `task/${TASK}`;
    git(repo, 'switch', '-q', '-c', local);
    commit(repo, 'a.ts', 'a\n');
    git(repo, 'push', '-q', '-u', 'origin', `${local}:${BRANCH}`);
    const gh = ghHolding((args) => args.join(' ').includes(`--head ${BRANCH} `));
    expect(assessPushedPr(repo, TASK, { deps: gh.deps })).toMatchObject({
      status: 'pass',
      branch: local,
      pr: { number: 31 },
    });
    expect(() => requirePushedWithPr(repo, TASK, { deps: gh.deps })).not.toThrow();
  });

  it('AC2: a branch pushed under another name with no upstream is held by the PR of its tip commit', () => {
    const local = `task/${TASK}`;
    git(repo, 'switch', '-q', '-c', local);
    commit(repo, 'a.ts', 'a\n');
    git(repo, 'push', '-q', 'origin', `${local}:${BRANCH}`);
    const tip = git(repo, 'rev-parse', local);
    const gh = ghHolding((args) => args.includes('--search') && args.includes(tip));
    expect(assessPushedPr(repo, TASK, { deps: gh.deps })).toMatchObject({
      status: 'pass',
      pr: { number: 31 },
    });
    expect(gh.calls.map((a) => a.slice(2, 4))).toEqual([
      ['--head', local],
      ['--search', tip],
    ]);
  });

  it.each(['OPEN', 'MERGED'])('pushed code held by a %s PR passes', (state) => {
    git(repo, 'switch', '-q', '-c', BRANCH);
    commit(repo, 'a.ts', 'a\n');
    git(repo, 'push', '-q', '-u', 'origin', BRANCH);
    const deps = fakeGh(prs([{ number: 12, state }])).deps;
    expect(assessPushedPr(repo, TASK, { deps })).toMatchObject({
      status: 'pass',
      pr: { number: 12, state },
    });
    expect(() => requirePushedWithPr(repo, TASK, { deps })).not.toThrow();
  });

  it('gh failing (offline) is unknown with the reason and refuses, never a pass', () => {
    git(repo, 'switch', '-q', '-c', BRANCH);
    commit(repo, 'a.ts', 'a\n');
    git(repo, 'push', '-q', '-u', 'origin', BRANCH);
    const deps = fakeGh({
      code: 1,
      stdout: '',
      stderr: 'error connecting to api.github.com\n',
    }).deps;
    expect(assessPushedPr(repo, TASK, { deps })).toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('error connecting to api.github.com'),
    });
    expect(() => requirePushedWithPr(repo, TASK, { deps })).toThrow(
      expect.objectContaining({ codeName: 'E_TASK_PR_UNKNOWN' }),
    );
    const noGh = fakeGh(null, null).deps;
    expect(assessPushedPr(repo, TASK, { deps: noGh })).toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('gh is not installed'),
    });
  });

  it('a branch squash-merged into origin/main and deleted there passes without gh', () => {
    git(repo, 'switch', '-q', '-c', BRANCH);
    commit(repo, 'a.ts', 'a\n');
    // The squash lands the same content on origin/main as a different commit.
    git(repo, 'switch', '-q', 'main');
    git(repo, 'merge', '-q', '--squash', BRANCH);
    git(repo, 'commit', '-q', '-m', 'squash');
    git(repo, 'push', '-q', 'origin', 'main');
    const gh = fakeGh(null);
    expect(assessPushedPr(repo, TASK, { deps: gh.deps }).status).toBe('pass');
    expect(gh.calls).toEqual([]);
  });
});

describe('completeTaskStrict runs the pushed-and-PR gate (T14875)', () => {
  function mockTask(status: string): void {
    vi.mocked(getTaskAccessor).mockResolvedValue({
      loadSingleTask: vi.fn(async () => ({
        id: TASK,
        title: 't',
        description: '',
        status,
        priority: 'medium',
        type: 'task',
        parentId: null,
        verification: null,
        pipelineStage: 'implementation',
        updatedAt: '2026-01-01T00:00:00.000Z',
      })),
      upsertSingleTask: vi.fn(),
      getChildren: vi.fn(async () => []),
    } as ReturnType<typeof getAccessor> extends Promise<infer T> ? T : never);
  }

  it('cleo done/complete on a task with unpushed commits refuses E_TASK_UNPUSHED (AC1)', async () => {
    git(repo, 'switch', '-q', '-c', BRANCH);
    commit(repo, 'a.ts', 'a\n');
    mockTask('active');
    const result = await completeTaskStrict(repo, TASK);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_TASK_UNPUSHED');
    expect(result.error?.fix).toMatch(new RegExp(`git -C \\S*/repo push -u origin ${BRANCH}`));
  });

  it('a task with no branch is not refused by the gate (AC2)', async () => {
    mockTask('active');
    const result = await completeTaskStrict(repo, TASK);
    expect(result.error?.code ?? '').not.toMatch(/^E_TASK_(UNPUSHED|NO_PR|PR_UNKNOWN)$/);
  });
});
