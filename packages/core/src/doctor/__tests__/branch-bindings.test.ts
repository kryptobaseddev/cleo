/**
 * `judgeBindings` (T14995): renamed, reused and retargeted bindings, PR-bound
 * and unbound branches, Closes: on epics and closed tasks, tasks with several
 * open PRs, and worktree attribution.
 *
 * @task T14995
 */

import { describe, expect, it } from 'vitest';
import {
  type BindingSnapshot,
  judgeBindings,
  type SnapshotBranch,
  type SnapshotPr,
  type SnapshotTask,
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
  return { number, headRefName, isDraft, directives };
}

function snapshot(over: Partial<BindingSnapshot>): BindingSnapshot {
  return {
    projectHash: 'cleocode-857f8997',
    branches: [],
    prs: [],
    tasks: new Map<string, SnapshotTask>(),
    worktrees: [],
    foreignRootsExcluded: 0,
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
      'git config branch.task/T2-other.cleoTask T2',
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
      'bound-from-pr fix-login',
      'unbound-branch scratch',
    ]);
    expect(report.repairs).toEqual([
      {
        branch: 'fix-login',
        from: null,
        to: 'T5',
        reason: 'the Closes:/Refs: line of PR #8',
        command: 'git config branch.fix-login.cleoTask T5',
        undo: 'git config --unset branch.fix-login.cleoTask',
      },
    ]);
  });

  it('a task branch whose binding was never recorded gets a repair from its name', () => {
    const report = judgeBindings(snapshot({ branches: [branch('task/T6-y', null, ['T6'])] }));
    expect(report.findings[0]).toMatchObject({ kind: 'unrecorded-binding', severity: 'info' });
    expect(report.repairs[0]?.command).toBe('git config branch.task/T6-y.cleoTask T6');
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
});
