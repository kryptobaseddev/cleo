/**
 * `judgeBindings` (T14995): renamed, reused and retargeted bindings, PR-bound
 * and unbound branches, Closes: on epics and closed tasks, tasks with several
 * open PRs, and worktree attribution.
 *
 * @task T14995
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installCleoHooks } from '../../git/hooks-install.js';
import {
  applyBindingRepairs,
  type BindingSnapshot,
  bindingRepair,
  commitTasksFromLog,
  judgeBindings,
  parsePrList,
  readBranchCommits,
  type SnapshotBranch,
  type SnapshotPr,
  type SnapshotTask,
  undoBindingRepair,
} from '../branch-bindings.js';

function branch(
  name: string,
  boundTask: string | null,
  commitTasks: string[] = [],
): SnapshotBranch {
  return { name, boundTask, boundSession: null, commitTasks };
}

function pr(
  number: number,
  headRefName: string,
  directives: SnapshotPr['directives'] = [],
  isDraft = false,
): SnapshotPr {
  return { number, headRefName, isDraft, directives, fromFork: false };
}

function snapshot(over: Partial<BindingSnapshot>): BindingSnapshot {
  return {
    projectHash: 'cleocode-857f8997',
    branches: [],
    prs: [],
    tasks: new Map<string, SnapshotTask>(),
    worktrees: [],
    foreignRootsExcluded: 0,
    prsTruncated: false,
    ...over,
  };
}

const kinds = (s: BindingSnapshot): string[] =>
  judgeBindings(s).findings.map((f) => `${f.kind} ${f.subject}`);

describe('judgeBindings (T14995)', () => {
  it('a branch renamed to another task is mis-bound, with both resolutions offered', () => {
    const report = judgeBindings(snapshot({ branches: [branch('task/T2-other', 'T1', ['T1'])] }));
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      kind: 'renamed-branch',
      severity: 'misbound',
      taskIds: ['T1', 'T2'],
    });
    expect(report.findings[0]?.options).toEqual([
      'git config --unset --fixed-value branch.task/T2-other.cleoTask T1 && git config --add branch.task/T2-other.cleoTask T2',
      'git branch -m task/T2-other task/T1',
    ]);
    expect(report.repairs).toEqual([]);
    expect(report.counts.misbound).toBe(1);
  });

  it('a branch reused for a second task is mis-bound', () => {
    expect(kinds(snapshot({ branches: [branch('task/T1-x', 'T1', ['T2', 'T1'])] }))).toEqual([
      'reused-branch task/T1-x',
    ]);
    // an unbound, unnamed branch whose commits name two tasks is reused too
    expect(kinds(snapshot({ branches: [branch('scratch', null, ['T3', 'T4'])] }))).toEqual([
      'reused-branch scratch',
      'unbound-branch scratch',
    ]);
  });

  it('a PR retargeted to another task is mis-bound', () => {
    const s = snapshot({
      branches: [branch('task/T1-x', 'T1', ['T1'])],
      prs: [pr(7, 'task/T1-x', [{ kind: 'closes', taskId: 'T9' }])],
    });
    expect(kinds(s)).toEqual(['pr-retargeted #7']);
    expect(judgeBindings(s).findings[0]?.taskIds).toEqual(['T1', 'T9']);
  });

  it('a branch with no task id is bound from its PR; one with neither is unbound', () => {
    const report = judgeBindings(
      snapshot({
        branches: [branch('fix-login', null), branch('scratch', null)],
        prs: [pr(8, 'fix-login', [{ kind: 'refs', taskId: 'T5' }])],
      }),
    );
    expect(report.findings.map((f) => `${f.kind} ${f.subject}`)).toEqual([
      'unbound-branch scratch',
      'bound-from-pr fix-login',
    ]);
    expect(report.repairs).toEqual([
      {
        branch: 'fix-login',
        from: null,
        to: 'T5',
        reason: 'the Closes:/Refs: line of PR #8',
        command: 'git config --add branch.fix-login.cleoTask T5',
        undo: 'git config --unset --fixed-value branch.fix-login.cleoTask T5',
      },
    ]);
  });

  it('a task branch whose binding was never recorded gets a repair from its name', () => {
    const report = judgeBindings(snapshot({ branches: [branch('task/T6-y', null, ['T6'])] }));
    expect(report.findings[0]).toMatchObject({ kind: 'unrecorded-binding', severity: 'info' });
    expect(report.repairs[0]?.command).toBe('git config --add branch.task/T6-y.cleoTask T6');
  });

  it('flags a Closes: line naming an epic or an already-closed task', () => {
    const tasks = new Map<string, SnapshotTask>([
      ['T10', { type: 'epic', status: 'active', claimSession: null }],
      ['T11', { type: 'task', status: 'done', claimSession: null }],
      ['T12', { type: 'task', status: 'active', claimSession: null }],
    ]);
    const s = snapshot({
      tasks,
      prs: [
        pr(1, 'task/T10', [{ kind: 'closes', taskId: 'T10' }]),
        pr(2, 'task/T11', [{ kind: 'closes', taskId: 'T11' }]),
        pr(3, 'task/T12', [{ kind: 'closes', taskId: 'T12' }]),
        pr(4, 'task/T10-docs', [{ kind: 'refs', taskId: 'T10' }]),
      ],
    });
    expect(kinds(s)).toEqual(['closes-epic #1', 'closes-closed #2']);
  });

  it('shows one task with several open PRs and each PR role', () => {
    const report = judgeBindings(
      snapshot({
        prs: [
          pr(21, 'task/T20-impl', [{ kind: 'closes', taskId: 'T20' }]),
          pr(22, 'task/T20-docs', [{ kind: 'refs', taskId: 'T20' }], true),
          pr(23, 'task/T20-spike'),
          pr(24, 'task/T30'),
        ],
      }),
    );
    expect(report.multiPrTasks).toEqual([
      {
        taskId: 'T20',
        prs: [
          { number: 21, branch: 'task/T20-impl', role: 'closes', draft: false },
          { number: 22, branch: 'task/T20-docs', role: 'refs', draft: true },
          { number: 23, branch: 'task/T20-spike', role: 'branch', draft: false },
        ],
      },
    ]);
  });

  it('lists an open PR with no task in its branch or body as unbound', () => {
    expect(kinds(snapshot({ prs: [pr(9, 'dependabot/npm/x')] }))).toEqual(['unbound-pr #9']);
  });

  it('attributes worktrees to project, task and owner session; counts ownerless ones', () => {
    const report = judgeBindings(
      snapshot({
        branches: [
          { name: 'task/T40', boundTask: 'T40', boundSession: 'ses_maker', commitTasks: [] },
          branch('task/T41', 'T41'),
        ],
        tasks: new Map([['T41', { type: 'task', status: 'active', claimSession: 'ses_claim' }]]),
        worktrees: [
          { path: '/wt/p/T40', branch: 'task/T40', registered: true },
          { path: '/wt/p/T41', branch: 'task/T41', registered: true },
          { path: '/wt/p/T42', branch: null, registered: false },
          { path: '/wt/p/scratch', branch: 'scratch', registered: true },
        ],
        foreignRootsExcluded: 3,
      }),
    );
    expect(
      report.worktrees.map((w) => [w.taskId, w.ownerSession, w.ownerSource, w.projectHash]),
    ).toEqual([
      ['T40', 'ses_maker', 'binding', 'cleocode-857f8997'],
      ['T41', 'ses_claim', 'claim', 'cleocode-857f8997'],
      ['T42', null, null, 'cleocode-857f8997'],
      [null, null, null, 'cleocode-857f8997'],
    ]);
    expect(report.ownerless.count).toBe(2);
    expect(report.foreignRootsExcluded).toBe(3);
    expect(report.findings.map((f) => f.kind)).toContain('unbound-worktree');
  });

  it('reports PR checks as skipped when the PRs could not be read', () => {
    expect(judgeBindings(snapshot({ prs: null })).prsRead).toBe(false);
  });

  it('never matches a fork PR to the local branch of the same name (review item 2)', () => {
    const report = judgeBindings(
      snapshot({
        branches: [branch('fix-login', null), branch('task/T1-x', 'T1', ['T1'])],
        prs: [
          { ...pr(8, 'fix-login', [{ kind: 'closes', taskId: 'T5' }]), fromFork: true },
          { ...pr(9, 'task/T1-x', [{ kind: 'refs', taskId: 'T1' }]), fromFork: true },
        ],
      }),
    );
    expect(report.findings.map((f) => `${f.kind} ${f.subject}`)).toEqual([
      'unbound-branch fix-login',
    ]);
    expect(report.repairs).toEqual([]);
    expect(report.branches.find((b) => b.branch === 'fix-login')?.taskId).toBeNull();
  });

  it('derives a PR-named binding at read time, without a write (AC5)', () => {
    const report = judgeBindings(
      snapshot({
        branches: [branch('fix-login', null)],
        prs: [pr(8, 'fix-login', [{ kind: 'refs', taskId: 'T5' }])],
        worktrees: [{ path: '/wt/p/login', branch: 'fix-login', registered: true }],
      }),
    );
    expect(report.branches).toEqual([{ branch: 'fix-login', taskId: 'T5', source: 'pr' }]);
    expect(report.worktrees[0]).toMatchObject({ taskId: 'T5', taskSource: 'pr' });
    expect(report.findings[0]).toMatchObject({ kind: 'bound-from-pr', severity: 'info' });
    expect(report.counts.unbound).toBe(0);
  });

  it('reports a worktree whose directory names another task than its branch (AC3)', () => {
    const report = judgeBindings(
      snapshot({
        branches: [branch('task/T40', 'T40')],
        worktrees: [{ path: '/wt/p/T41', branch: 'task/T40', registered: true }],
      }),
    );
    expect(report.findings.map((f) => `${f.kind} ${f.subject}`)).toEqual([
      'worktree-mismatch /wt/p/T41',
    ]);
    expect(report.findings[0]?.taskIds).toEqual(['T40', 'T41']);
  });

  it('attributes a detached worktree through the registry, else lists it unattributed (AC8)', () => {
    const report = judgeBindings(
      snapshot({
        worktrees: [
          { path: '/wt/p/scratch2', branch: null, registered: true, registryTask: 'T44' },
          { path: '/wt/p/loose', branch: null, registered: true },
        ],
      }),
    );
    expect(report.worktrees.map((w) => [w.taskId, w.taskSource])).toEqual([
      ['T44', 'registry'],
      [null, null],
    ]);
    expect(report.findings.map((f) => `${f.kind} ${f.subject}`)).toEqual([
      'unbound-worktree /wt/p/loose',
    ]);
  });

  it('reads fork PRs and reports a PR list cut at its limit (AC7, review item 2)', async () => {
    const rows = [
      {
        number: 1,
        headRefName: 'a',
        isDraft: false,
        body: 'Closes: T1 AC1',
        isCrossRepository: false,
      },
      { number: 2, headRefName: 'b', isDraft: true, body: '', isCrossRepository: true },
    ];
    const cut = await parsePrList(JSON.stringify(rows), 2);
    expect(cut.truncated).toBe(true);
    expect(cut.prs.map((p) => [p.number, p.fromFork, p.directives])).toEqual([
      [1, false, [{ kind: 'closes', taskId: 'T1' }]],
      [2, true, []],
    ]);
    expect((await parsePrList(JSON.stringify(rows), 3)).truncated).toBe(false);
    expect(judgeBindings(snapshot({ prsTruncated: true })).prsTruncated).toBe(true);
  });

  it('counts the subject task of a commit whose trailer names the old binding (review item 3)', () => {
    const log = 'T1\x1ffeat(T2): reuse\x1e\nT1\x1ffeat(T1): first\x1e\n\x1fT3: bare\x1e';
    expect(commitTasksFromLog(log)).toEqual(['T1', 'T2', 'T1', 'T3']);
    const report = judgeBindings(
      snapshot({ branches: [branch('task/T1-x', 'T1', commitTasksFromLog(log))] }),
    );
    expect(report.findings[0]).toMatchObject({
      kind: 'reused-branch',
      taskIds: ['T1', 'T2', 'T3'],
    });
  });
});

describe('applyBindingRepairs (T14995, review item 1)', () => {
  let repo: string;
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
  const config = (): string => {
    try {
      return git('config', '--get', 'branch.x.cleoTask');
    } catch {
      return '';
    }
  };
  const sh = (command: string): void => {
    try {
      execFileSync('/bin/sh', ['-c', command], { cwd: repo, stdio: 'ignore' });
    } catch {
      // a guarded undo that does not apply exits non-zero
    }
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'cleo-binding-apply-'));
    git('init', '-q', '-b', 'main');
    git(
      '-c',
      'user.email=t@cleo.dev',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '--allow-empty',
      '--no-verify',
      '-m',
      'T1: root',
    );
    git('branch', 'x');
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('never overwrites a binding written after the plan, and its undo leaves it intact', async () => {
    const repair = bindingRepair('x', null, 'T5', 'test');
    git('config', 'branch.x.cleoTask', 'T9');
    const result = await applyBindingRepairs(repo, [repair]);
    expect(result.applied).toEqual([]);
    expect(result.stale).toEqual([repair]);
    expect(git('config', '--get-all', 'branch.x.cleoTask')).toBe('T9');
    expect(await undoBindingRepair(repo, repair)).toBe(false);
    sh(repair.undo);
    expect(git('config', '--get-all', 'branch.x.cleoTask')).toBe('T9');
    const rebind = bindingRepair('x', 'T1', 'T5', 'test');
    expect((await applyBindingRepairs(repo, [rebind])).stale).toEqual([rebind]);
    expect(await undoBindingRepair(repo, rebind)).toBe(false);
    sh(rebind.undo);
    expect(git('config', '--get-all', 'branch.x.cleoTask')).toBe('T9');
  });

  it('undoes an applied repair through compare-and-set', async () => {
    const repair = bindingRepair('x', null, 'T5', 'test');
    await applyBindingRepairs(repo, [repair]);
    expect(await undoBindingRepair(repo, repair)).toBe(true);
    expect(config()).toBe('');
  });

  it('applies a planned repair, and its undo restores the prior value only while the repair stands', async () => {
    const fresh = bindingRepair('x', null, 'T5', 'test');
    expect((await applyBindingRepairs(repo, [fresh])).applied).toEqual([fresh]);
    expect(config()).toBe('T5');
    git('config', 'branch.x.cleoTask', 'T6');
    sh(fresh.undo);
    expect(config()).toBe('T6');
    const rebind = bindingRepair('x', 'T6', 'T7', 'test');
    await applyBindingRepairs(repo, [rebind]);
    expect(config()).toBe('T7');
    sh(rebind.undo);
    expect(config()).toBe('T6');
    git('config', 'branch.x.cleoTask', 'T5');
    sh(fresh.undo);
    expect(config()).toBe('');
  });
});

describe('commits that bypass commit-msg (T14995 AC2)', () => {
  let repo: string;
  const env = {
    ...process.env,
    CLEO_BIN: join(tmpdir(), 'no-cleo-here'),
    CLEO_NEXUS_AUTO_REINDEX: 'off',
    CLEO_SESSION_ID: 'ses_ac2',
  };
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, env, encoding: 'utf-8' }).trim();

  beforeEach(async () => {
    repo = mkdtempSync(join(tmpdir(), 'cleo-binding-revert-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@cleo.dev');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    git('commit', '-q', '--allow-empty', '--no-verify', '-m', 'T1: root');
    await installCleoHooks(repo, {
      templatesDir: resolve(__dirname, '..', '..', '..', 'templates', 'git-hooks'),
    });
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('spawn after post-checkout: git worktree add -b binds once, and recording again adds no duplicate', async () => {
    const path = join(repo, '..', `${repo.split('/').pop()}-wt`);
    git('worktree', 'add', '-q', '-b', 'task/T43-y', path);
    expect(git('config', '--get-all', 'branch.task/T43-y.cleoTask')).toBe('T43');
    const { recordBranchBinding } = await import('@cleocode/worktree/branch-binding.js');
    recordBranchBinding(repo, 'task/T43-y', 'T43', 'ses_spawn');
    expect(git('config', '--get-all', 'branch.task/T43-y.cleoTask')).toBe('T43');
    const rebind = bindingRepair('task/T43-y', 'T43', 'T44', 'test');
    expect((await applyBindingRepairs(repo, [rebind])).applied).toEqual([rebind]);
    expect(await undoBindingRepair(repo, rebind)).toBe(true);
    expect(git('config', '--get-all', 'branch.task/T43-y.cleoTask')).toBe('T43');
    rmSync(path, { recursive: true, force: true });
  });

  it('a real git revert --no-edit has no trailer and is attributed from the binding', () => {
    git('checkout', '-q', '-b', 'task/T42-x');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'feat(T42): add a');
    expect(git('log', '-1', '--format=%(trailers:key=Cleo-Task,valueonly)')).toBe('T42');
    git('revert', '--no-edit', 'HEAD');
    // git's sequencer commits a --no-edit revert without running commit-msg
    expect(git('log', '-1', '--format=%s')).toMatch(/^Revert "feat\(T42\): add a"$/);
    expect(git('log', '-1', '--format=%(trailers:key=Cleo-Task,valueonly)')).toBe('');

    const commits = readBranchCommits(repo, 'main', 'task/T42-x');
    expect(commits).toEqual({ tasks: ['T42', 'T42'], untrailered: 1 });
    const report = judgeBindings(
      snapshot({
        branches: [
          {
            name: 'task/T42-x',
            boundTask: git('config', '--get', 'branch.task/T42-x.cleoTask'),
            boundSession: null,
            commitTasks: commits.tasks,
            untrailered: commits.untrailered,
          },
        ],
      }),
    );
    expect(report.findings.map((f) => [f.kind, f.severity, f.taskIds])).toEqual([
      ['derived-attribution', 'info', ['T42']],
    ]);
    expect(report.counts.unbound).toBe(0);
  });
});
