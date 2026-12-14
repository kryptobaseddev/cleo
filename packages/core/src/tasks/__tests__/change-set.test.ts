/**
 * Change-set derivation for `cleo done` (T12624).
 *
 * Every fixture is a real git repository with a real `origin`, because the
 * behaviours under test ARE git behaviours: merge-base against origin's
 * default branch, a squash commit's name-status, a worktree the task owns, a
 * declared git root among sibling checkouts. Only `gh` and the CLEO stores are
 * injected — `gh` cannot run offline, and the store readers are not what this
 * module decides.
 *
 * @task T12624
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvidenceAtom } from '@cleocode/contracts';
import { validateEvidenceForGate } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PrAtomResolution } from '../../release/pr-evidence.js';
import { mergeStateOfChangeSet, scopedRunSupersededReason } from '../affected-scope.js';
import {
  type ChangeSetDeps,
  type ChangeSetTask,
  defaultListMergedPrs,
  deriveTaskChangeSet,
  type MergedPrSummary,
  type PrDetails,
  resolveChangeSetRoot,
} from '../change-set.js';
import { boundHeadGapReason, parseEvidence, validateAtom } from '../evidence.js';
import { coveredTestFiles } from '../test-run-binding.js';

function git(dir: string, args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
}

/** A bare origin plus a clone whose `origin/HEAD` points at `main`. */
function repoWithOrigin(base: string, name: string): string {
  const origin = join(base, `${name}-origin.git`);
  const work = join(base, name);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(work, { recursive: true });
  git(work, ['init', '-q', '-b', 'main']);
  git(work, ['config', 'user.name', 'Test']);
  git(work, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(work, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(work, 'old.ts'), 'export const old = 1;\n');
  git(work, ['add', '.']);
  git(work, ['commit', '-q', '-m', 'init']);
  git(work, ['remote', 'add', 'origin', origin]);
  git(work, ['push', '-q', '-u', 'origin', 'main']);
  git(work, ['remote', 'set-head', 'origin', 'main']);
  return realpathSync(work);
}

/** Modify a.ts, delete old.ts, add new.ts and commit on the current branch. */
function commitTaskWork(dir: string, taskId: string): string {
  writeFileSync(join(dir, 'a.ts'), 'export const a = 2;\n');
  unlinkSync(join(dir, 'old.ts'));
  writeFileSync(join(dir, 'new.ts'), 'export const n = 1;\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', `${taskId}: work`]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function task(id: string, extra: Partial<ChangeSetTask> = {}): ChangeSetTask {
  return { id, kind: 'work', labels: [], files: undefined, acceptance: [], ...extra };
}

const noPrs: ChangeSetDeps['listMergedPrs'] = async () => ({ ok: true, prs: [] });

/** gh pr view stand-in: every PR merged into `main` unless overridden. */
function details(number: number, extra: Partial<PrDetails> = {}): PrDetails {
  return {
    number,
    title: '',
    headRefName: '',
    baseRefName: 'main',
    state: 'MERGED',
    mergedAt: '2026-09-28T00:00:00Z',
    headRefOid: null,
    mergeCommitSha: null,
    ...extra,
  };
}
const onMain: Pick<ChangeSetDeps, 'viewPr' | 'findPrByHead'> = {
  viewPr: async (n) => details(n),
  findPrByHead: async () => null,
};
const noDocs: Pick<ChangeSetDeps, 'listTaskDocs' | 'listTaskDecisions'> = {
  listTaskDocs: async () => [],
  listTaskDecisions: async () => [],
};

function prResolution(
  prNumber: number,
  mergeCommitSha: string,
  changedPaths: string[],
): PrAtomResolution {
  return {
    ok: true,
    prNumber,
    mergeCommitSha,
    mergedAt: '2026-09-28T00:00:00Z',
    successCount: 1,
    totalChecks: 1,
    cacheHit: false,
    title: '',
    body: '',
    headRefName: '',
    changedPaths,
    changedFileCount: changedPaths.length,
  };
}

const TRACKED_ENV = ['CLEO_EVIDENCE_GIT_ROOT', 'GIT_WORK_TREE', 'GIT_DIR'] as const;
const saved: Record<string, string | undefined> = {};
let base: string;

beforeEach(() => {
  for (const key of TRACKED_ENV) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync(mkdtempSync(join(tmpdir(), 'change-set-')));
});

afterEach(() => {
  for (const key of TRACKED_ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

describe('unmerged task branch (AC2)', () => {
  it('yields commit:HEAD plus the merge-base diff, with the deleted file excluded', async () => {
    const repo = repoWithOrigin(base, 'repo');
    git(repo, ['switch', '-q', '-c', 'task/T900']);
    const head = commitTaskWork(repo, 'T900');

    const cs = await deriveTaskChangeSet(
      { task: task('T900'), storeRoot: repo, cwd: repo },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );

    expect(cs.source).toBe('branch');
    expect(cs.rootSource).toBe('store');
    expect(cs.baseRef).toBe('origin/main');
    expect(cs.commitSha).toBe(head);
    expect(cs.files).toEqual(['a.ts', 'new.ts']);
    expect(cs.deletedFiles).toEqual(['old.ts']);
    expect(cs.implementedEvidence).toBe(`commit:${head};files:a.ts,new.ts`);
    expect(cs.blockers).toEqual([]);
  });

  it('diffs against origin/<default>, not a stale local main', async () => {
    const repo = repoWithOrigin(base, 'repo');
    git(repo, ['switch', '-q', '-c', 'task/T901']);
    commitTaskWork(repo, 'T901');
    // Local main moves ahead of origin/main to the task commit: a local-main
    // merge-base would report an EMPTY diff.
    git(repo, ['branch', '-f', 'main', 'task/T901']);

    const cs = await deriveTaskChangeSet(
      { task: task('T901'), storeRoot: repo, cwd: repo },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );
    expect(cs.files).toEqual(['a.ts', 'new.ts']);
  });

  it('reports a dirty tree as a blocker, because evidence must describe a commit', async () => {
    const repo = repoWithOrigin(base, 'repo');
    git(repo, ['switch', '-q', '-c', 'task/T902']);
    commitTaskWork(repo, 'T902');
    writeFileSync(join(repo, 'a.ts'), 'export const a = 3;\n');

    const cs = await deriveTaskChangeSet(
      { task: task('T902'), storeRoot: repo, cwd: repo },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );
    expect(cs.blockers.map((b) => b.code)).toEqual(['dirty-tree']);
    expect(cs.blockers[0]?.next.command).toContain('commit');
  });

  it('planned atoms pass the existing files: validator (no second validation path)', async () => {
    const repo = repoWithOrigin(base, 'repo');
    git(repo, ['switch', '-q', '-c', 'task/T903']);
    commitTaskWork(repo, 'T903');
    const cs = await deriveTaskChangeSet(
      { task: task('T903'), storeRoot: repo, cwd: repo },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );
    const parsed = parseEvidence(cs.implementedEvidence ?? '');
    const files = parsed.atoms.find((a) => a.kind === 'files');
    expect(files).toBeDefined();
    const result = await validateAtom(files!, repo);
    expect(result.ok).toBe(true);
  });
});

describe('worktrees and declared git roots (AC4)', () => {
  it("from the main checkout, derives from the task's registered worktree", async () => {
    const repo = repoWithOrigin(base, 'repo');
    const wt = join(base, 'wt-T904');
    git(repo, ['worktree', 'add', '-q', '-b', 'task/T904', wt]);
    const head = commitTaskWork(wt, 'T904');

    const cs = await deriveTaskChangeSet(
      { task: task('T904'), storeRoot: repo, cwd: repo },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );
    expect(cs.rootSource).toBe('task-worktree');
    expect(cs.executionRoot).toBe(realpathSync(wt));
    expect(cs.commitSha).toBe(head);
    expect(cs.files).toEqual(['a.ts', 'new.ts']);
  });

  it('from inside a worktree of the project, uses that worktree', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const wt = join(base, 'wt-T905');
    git(repo, ['worktree', 'add', '-q', '-b', 'task/T905', wt]);
    commitTaskWork(wt, 'T905');

    const cs = await deriveTaskChangeSet(
      { task: task('T905'), storeRoot: repo, cwd: wt },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );
    expect(cs.rootSource).toBe('invocation-worktree');
    expect(cs.source).toBe('branch');
  });

  it('a declared evidence.gitRoot outranks every inference in a multi-repo root', async () => {
    const store = join(base, 'store');
    mkdirSync(join(store, '.cleo'), { recursive: true });
    const appA = repoWithOrigin(store, 'app-a');
    const appB = repoWithOrigin(store, 'app-b');
    for (const app of [appA, appB]) {
      git(app, ['switch', '-q', '-c', 'task/T906']);
    }
    const headB = commitTaskWork(appB, 'T906');

    const undeclared = await deriveTaskChangeSet(
      { task: task('T906'), storeRoot: store, cwd: store },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );
    expect(undeclared.source).toBe('none');

    writeFileSync(
      join(store, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { gitRoot: 'app-b' } }),
    );
    const declared = await deriveTaskChangeSet(
      { task: task('T906'), storeRoot: store, cwd: appA },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );
    expect(declared.rootSource).toBe('declared');
    expect(declared.executionRoot).toBe(appB);
    expect(declared.commitSha).toBe(headB);
  });

  it('a linked worktree of the declared repo is the root, and a report run there covers its tests (T13926)', async () => {
    // The axiom layout: the CLEO root parents the git repo, declared as evidence.gitRoot.
    const store = join(base, 'store-nested');
    mkdirSync(join(store, '.cleo'), { recursive: true });
    const app = repoWithOrigin(store, 'app');
    writeFileSync(
      join(store, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { gitRoot: 'app' } }),
    );
    const wt = join(base, 'wt-T907');
    git(app, ['worktree', 'add', '-q', '-b', 'task/T907', wt]);
    const head = commitTaskWork(wt, 'T907');
    const deps = { listMergedPrs: noPrs, ...noDocs, env: {} };

    // Invoked inside the worktree: that checkout, not the declared main one.
    const here = await deriveTaskChangeSet({ task: task('T907'), storeRoot: store, cwd: wt }, deps);
    expect(here.rootSource).toBe('invocation-worktree');
    expect(here.executionRoot).toBe(realpathSync(wt));
    expect(here.commitSha).toBe(head);
    // Invoked from the CLEO root: the task's registered worktree of the declared repo.
    const fromStore = await deriveTaskChangeSet(
      { task: task('T907'), storeRoot: store, cwd: store },
      deps,
    );
    expect(fromStore.rootSource).toBe('task-worktree');
    expect(fromStore.executionRoot).toBe(realpathSync(wt));
    // A report written by a run in that worktree names its test files there.
    const report = {
      testResults: [
        {
          name: join(realpathSync(wt), 'src', 'a.test.ts'),
          assertionResults: [{ status: 'passed' }],
        },
      ],
    };
    expect(coveredTestFiles(report, here.executionRoot)).toEqual(['src/a.test.ts']);
    // Another repository's worktree never stands in for the declared one.
    const other = repoWithOrigin(base, 'other');
    const elsewhere = await deriveTaskChangeSet(
      { task: task('T907'), storeRoot: store, cwd: other },
      deps,
    );
    expect(elsewhere.rootSource).toBe('task-worktree');
  });

  it('T14004: cwd = the declared main checkout, and an ambient GIT_WORK_TREE, resolve the same way', () => {
    const store = join(base, 'store-env');
    mkdirSync(join(store, '.cleo'), { recursive: true });
    const app = repoWithOrigin(store, 'app');
    writeFileSync(
      join(store, '.cleo', 'project-context.json'),
      JSON.stringify({ evidence: { gitRoot: 'app' } }),
    );
    // No task worktree yet: invoked from the declared main checkout, it is the root.
    expect(resolveChangeSetRoot(store, 'T908', app)).toEqual({
      root: realpathSync(app),
      source: 'declared',
    });
    const wt = join(base, 'wt-T908');
    git(app, ['worktree', 'add', '-q', '-b', 'task/T908', wt]);
    // From the main checkout, the task's registered worktree.
    expect(resolveChangeSetRoot(store, 'T908', app).root).toBe(realpathSync(wt));
    // An exported GIT_DIR / GIT_WORK_TREE naming the main checkout is ignored:
    // the invocation's own worktree still wins.
    const env = {
      ...process.env,
      GIT_DIR: join(app, '.git'),
      GIT_WORK_TREE: app,
    };
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = env.GIT_DIR;
    process.env.GIT_WORK_TREE = env.GIT_WORK_TREE;
    try {
      expect(resolveChangeSetRoot(store, 'T908', wt, env)).toEqual({
        root: realpathSync(wt),
        source: 'invocation-worktree',
      });
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved.dir;
      if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = saved.tree;
    }
  });

  it('T13003: a run on a rebased checkout carries the implemented commit; one missing it does not', async () => {
    const repo = repoWithOrigin(base, 'repo-rebase');
    git(repo, ['switch', '-q', '-c', 'task/T911']);
    const fix = commitTaskWork(repo, 'T911');
    const task = {
      id: 'T911',
      verification: {
        passed: false,
        round: 1,
        gates: {},
        lastAgent: null,
        lastUpdated: null,
        failureLog: [],
        evidence: {
          implemented: {
            atoms: [{ kind: 'commit' as const, sha: fix }],
            capturedAt: '2026-10-27T00:00:00Z',
            capturedBy: 'test',
          },
        },
      },
    };
    const run = (headSha: string): EvidenceAtom => ({
      kind: 'test-run',
      path: '/tmp/r.json',
      sha256: 'x',
      passCount: 1,
      failCount: 0,
      skipCount: 0,
      headSha,
    });
    // main moves on; the task branch is rebased onto it: new SHA, same patch.
    git(repo, ['switch', '-q', 'main']);
    writeFileSync(join(repo, 'other.ts'), 'export const o = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'main moves on']);
    const mainTip = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['switch', '-q', 'task/T911']);
    git(repo, ['rebase', '-q', 'main']);
    const rebased = git(repo, ['rev-parse', 'HEAD']);
    expect(rebased).not.toBe(fix);
    expect(await boundHeadGapReason(task, [run(rebased)], repo)).toBeNull();
    // A checkout missing the fix commit (main without it) never saw the work.
    expect(await boundHeadGapReason(task, [run(mainTip)], repo)).toMatch(/never saw/);
  });

  it('T14004: a run bound in the checkout of another task is not evidence for this one', async () => {
    const repo = repoWithOrigin(base, 'repo-heads');
    git(repo, ['switch', '-q', '-c', 'task/T909']);
    const mine = commitTaskWork(repo, 'T909');
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['switch', '-q', '-c', 'task/T910']);
    // T13003: another task's own patch, so it is not patch-equivalent to T909's.
    writeFileSync(join(repo, 't910.ts'), 'export const t910 = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'T910: work']);
    const other = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['switch', '-q', 'task/T909']);
    const task = {
      id: 'T909',
      verification: {
        passed: false,
        round: 1,
        gates: {},
        lastAgent: null,
        lastUpdated: null,
        failureLog: [],
        evidence: {
          implemented: {
            atoms: [{ kind: 'commit' as const, sha: mine }],
            capturedAt: '2026-10-24T00:00:00Z',
            capturedBy: 'test',
          },
        },
      },
    };
    const run = (headSha: string): EvidenceAtom => ({
      kind: 'test-run',
      path: '/tmp/r.json',
      sha256: 'x',
      passCount: 1,
      failCount: 0,
      skipCount: 0,
      headSha,
    });
    const branchBase = git(repo, ['rev-parse', 'main']);
    expect(await boundHeadGapReason(task, [run(mine)], repo)).toBeNull();
    // Two implemented commits: a run that saw only the first never saw the work.
    const both = {
      ...task,
      verification: {
        ...task.verification,
        evidence: {
          implemented: {
            ...task.verification.evidence.implemented,
            atoms: [
              { kind: 'commit' as const, sha: mine },
              { kind: 'commit' as const, sha: other },
            ],
          },
        },
      },
    };
    expect(await boundHeadGapReason(both, [run(mine)], repo)).not.toBeNull();
    expect(await boundHeadGapReason(task, [run(other)], repo)).toMatch(
      /never saw T909's implemented commit/,
    );
    // The branch base is an ancestor of the work, but a run there never saw it.
    expect(await boundHeadGapReason(task, [run(branchBase)], repo)).toMatch(/never saw/);
    // A commit git lacks is named as such, still refused.
    expect(await boundHeadGapReason(task, [run('f'.repeat(40))], repo)).toMatch(
      /git cannot read .* shallow clone/,
    );
    // T13003: a message-only amend keeps the patch, so the run saw the work.
    git(repo, ['commit', '-q', '--amend', '-m', 'T909: work, reworded']);
    const reworded = git(repo, ['rev-parse', 'HEAD']);
    expect(await boundHeadGapReason(task, [run(reworded)], repo)).toBeNull();
    // An amend that changes the patch is this task's own, newer history.
    writeFileSync(join(repo, 'a.ts'), 'export const a = 22;\n');
    git(repo, ['commit', '-q', '-a', '--amend', '-m', 'T909: work, amended']);
    const amended = git(repo, ['rev-parse', 'HEAD']);
    expect(await boundHeadGapReason(task, [run(amended)], repo)).toMatch(
      /rebased, amended or squash-merged.*Re-record implemented/,
    );
    // T13003: tool: runs record the HEAD they measured and are judged the same way.
    const tool = (headSha: string): EvidenceAtom => ({
      kind: 'tool',
      tool: 'test',
      exitCode: 0,
      treeHash: 't',
      headSha,
    });
    expect(await boundHeadGapReason(task, [tool(mine)], repo)).toBeNull();
    expect(await boundHeadGapReason(task, [tool(branchBase)], repo)).toMatch(
      /tool:test ran at .*never saw T909's implemented commit/,
    );

    /** T909's implemented evidence as one `pr:` atom. */
    const viaPr = (mergeCommitSha: string, headSha?: string) => ({
      ...task,
      verification: {
        ...task.verification,
        evidence: {
          implemented: {
            ...task.verification.evidence.implemented,
            atoms: [
              {
                kind: 'pr' as const,
                prNumber: 1,
                mergeCommitSha,
                ...(headSha !== undefined ? { headSha } : {}),
                mergedAt: '2026-10-24T00:00:00Z',
                successCount: 1,
                totalChecks: 1,
              },
            ],
          },
        },
      },
    });
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge task/T909', mine]);
    const merge = git(repo, ['rev-parse', 'HEAD']);
    // A merge: its branch side saw the work, its first parent did not.
    expect(await boundHeadGapReason(viaPr(merge), [run(merge)], repo)).toBeNull();
    expect(await boundHeadGapReason(viaPr(merge), [run(mine)], repo)).toBeNull();
    expect(await boundHeadGapReason(viaPr(merge), [run(branchBase)], repo)).toMatch(/never saw/);
    // A squash: only the PR's recorded head ties the branch run to it.
    git(repo, ['switch', '-q', '-c', 'squashed', branchBase]);
    git(repo, ['merge', '-q', '--squash', mine]);
    git(repo, ['commit', '-q', '-m', 'squash (#1)']);
    const squash = git(repo, ['rev-parse', 'HEAD']);
    // T13003: the branch commit carries the squash's patch, so its run saw the work.
    expect(await boundHeadGapReason(viaPr(squash), [run(mine)], repo)).toBeNull();
    expect(await boundHeadGapReason(viaPr(squash, mine), [run(mine)], repo)).toBeNull();
    // A two-commit branch: a run on its first commit never saw the second.
    git(repo, ['switch', '-q', '-c', 'two', branchBase]);
    writeFileSync(join(repo, 'one.ts'), 'export const one = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'part one']);
    const partOne = git(repo, ['rev-parse', 'HEAD']);
    writeFileSync(join(repo, 'two.ts'), 'export const two = 2;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'part two']);
    const partTwo = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge two', partTwo]);
    const twoMerge = git(repo, ['rev-parse', 'HEAD']);
    expect(await boundHeadGapReason(viaPr(twoMerge), [run(partOne)], repo)).toMatch(/never saw/);
    expect(await boundHeadGapReason(viaPr(twoMerge, partTwo), [run(partOne)], repo)).toMatch(
      /never saw/,
    );
    expect(await boundHeadGapReason(viaPr(twoMerge), [run(partTwo)], repo)).toBeNull();
    // An empty recorded head matches nothing. (T13003: `mine` carries the
    // squash's patch, so the check uses a head without it.)
    expect(await boundHeadGapReason(viaPr(squash, ''), [run(partOne)], repo)).not.toBeNull();
  });
});

describe('merged PR (AC1, AC5)', () => {
  /** Squash-merge task/<id> into main and push; returns the squash commit. */
  function squashMerge(repo: string, taskId: string): string {
    git(repo, ['switch', '-q', '-c', `task/${taskId}`]);
    commitTaskWork(repo, taskId);
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['merge', '-q', '--squash', `task/${taskId}`]);
    git(repo, ['commit', '-q', '-m', `${taskId}: squash (#42)`]);
    git(repo, ['push', '-q', 'origin', 'main']);
    return git(repo, ['rev-parse', 'HEAD']);
  }

  const pr = (number: number, title: string, headRefName = ''): MergedPrSummary => ({
    number,
    title,
    body: '',
    headRefName,
  });

  it('yields pr:<n> plus files read from the squash commit, deleted paths in the receipt', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const squash = squashMerge(repo, 'T910');

    const cs = await deriveTaskChangeSet(
      { task: task('T910'), storeRoot: repo, cwd: repo },
      {
        // #43 cites T9100, which must NOT match T910.
        listMergedPrs: async () => ({
          ok: true,
          prs: [pr(42, 'T910: fix'), pr(43, 'T9100: other')],
        }),
        ...onMain,
        resolvePr: async (n) => prResolution(n, squash, ['a.ts', 'new.ts', 'old.ts']),
        ...noDocs,
        env: {},
      },
    );

    expect(cs.source).toBe('pr');
    expect(cs.candidates.map((c) => c.prNumber)).toEqual([42]);
    expect(cs.mergeCommitSha).toBe(squash);
    expect(cs.files).toEqual(['a.ts', 'new.ts']);
    expect(cs.deletedFiles).toEqual(['old.ts']);
    expect(cs.implementedEvidence).toBe('pr:42;files:a.ts,new.ts');
    expect(cs.blockers).toEqual([]);
  });

  /** escapeplan T740: a path both merged commits changed was listed twice (T14040). */
  it('lists a path changed against both parents of a merge commit once', async () => {
    const repo = repoWithOrigin(base, 'repo');
    git(repo, ['switch', '-q', '-c', 'task/T940']);
    writeFileSync(join(repo, 'a.ts'), 'export const a = 2;\n');
    git(repo, ['commit', '-q', '-am', 'T940: change a']);
    git(repo, ['switch', '-q', 'main']);
    writeFileSync(join(repo, 'a.ts'), 'export const a = 3;\n');
    git(repo, ['commit', '-q', '-am', 'main: change a']);
    try {
      git(repo, ['merge', '-q', '--no-ff', 'task/T940', '-m', 'Merge T940']);
    } catch {
      // The conflict is the point: the resolution differs from both parents.
    }
    writeFileSync(join(repo, 'a.ts'), 'export const a = 4;\n');
    git(repo, ['add', 'a.ts']);
    git(repo, ['commit', '-q', '--no-edit']);
    const merge = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['push', '-q', 'origin', 'main']);

    const cs = await deriveTaskChangeSet(
      { task: task('T940'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({ ok: true, prs: [pr(44, 'T940: change a')] }),
        ...onMain,
        resolvePr: async (n) => prResolution(n, merge, ['a.ts']),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.files).toEqual(['a.ts']);
    expect(cs.implementedEvidence).toBe('pr:44;files:a.ts');
  });

  it('a task shipped across several of its OWN PRs: the latest is primary, the rest are extra implemented attempts (D11151)', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const first = squashMerge(repo, 'T970');
    git(repo, ['switch', '-q', '-c', 'task/T970-b']);
    writeFileSync(join(repo, 'd.ts'), 'export const d = 1;\n');
    git(repo, ['add', 'd.ts']);
    git(repo, ['commit', '-q', '-m', 'T970: part two']);
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['merge', '-q', '--squash', 'task/T970-b']);
    git(repo, ['commit', '-q', '-m', 'T970: part two (#44)']);
    const second = git(repo, ['rev-parse', 'HEAD']);

    const cs = await deriveTaskChangeSet(
      { task: task('T970'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({
          ok: true,
          prs: [
            pr(40, 'integration batch: T970, T971', 'integration/x'),
            pr(42, 'T970: part one', 'task/T970'),
            pr(44, 'T970: part two', 'task/T970-b'),
          ],
        }),
        ...onMain,
        resolvePr: async (n) =>
          n === 42
            ? prResolution(n, first, ['a.ts', 'new.ts', 'old.ts'])
            : prResolution(n, second, ['d.ts']),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.blockers).toEqual([]);
    expect(cs.prNumber).toBe(44);
    expect(cs.implementedEvidence).toBe('pr:44;files:d.ts');
    expect(cs.additionalPrs).toEqual([
      {
        prNumber: 42,
        mergeCommitSha: first,
        files: ['a.ts', 'new.ts'],
        deletedFiles: ['old.ts'],
        implementedEvidence: 'pr:42;files:a.ts,new.ts',
      },
    ]);
  });

  it("a shared PR's files are narrowed to the task's declared files (batch --pr, review LOW)", async () => {
    const repo = repoWithOrigin(base, 'repo');
    const squash = squashMerge(repo, 'T915');
    const cs = await deriveTaskChangeSet(
      { task: task('T915', { files: ['a.ts'] }), storeRoot: repo, cwd: repo, prNumber: 42 },
      {
        listMergedPrs: noPrs,
        ...onMain,
        resolvePr: async (n) => prResolution(n, squash, ['a.ts', 'new.ts', 'old.ts']),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.files).toEqual(['a.ts']);
    expect(cs.implementedEvidence).toBe('pr:42;files:a.ts');
  });

  it('several citing PRs that task.files cannot narrow yield a blocker listing them', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const squash = squashMerge(repo, 'T911');
    const cs = await deriveTaskChangeSet(
      { task: task('T911', { files: ['a.ts'] }), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({
          ok: true,
          prs: [pr(44, 'follow-up T911', 'feat/x'), pr(42, 'T911: fix', 'hotfix/y')],
        }),
        ...onMain,
        resolvePr: async (n) => prResolution(n, squash, ['a.ts']),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.implementedEvidence).toBeNull();
    expect(cs.blockers).toHaveLength(1);
    expect(cs.blockers[0]?.code).toBe('pr-ambiguous');
    expect(cs.blockers[0]?.message).toContain('#42, #44');
    expect(cs.blockers[0]?.next.command).toBe('cleo done T911 --plan --pr 42');
  });

  it("among several citing PRs, the one merged from the task's own branch wins", async () => {
    const repo = repoWithOrigin(base, 'repo');
    const squash = squashMerge(repo, 'T914');
    const cs = await deriveTaskChangeSet(
      { task: task('T914'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({
          ok: true,
          prs: [
            pr(40, 'integration batch: T914, T915', 'integration/x'),
            pr(42, 'fix', 'task/T914'),
          ],
        }),
        ...onMain,
        resolvePr: async (n) => prResolution(n, squash, ['a.ts', 'new.ts', 'old.ts']),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.prNumber).toBe(42);
    expect(cs.blockers).toEqual([]);
  });

  describe('a PR that only mentions the task is not its implementation (T14087)', () => {
    /** One merged PR #42 whose body names `id` in prose only. */
    function mentioning(repo: string, id: string, extraPaths: string[] = []) {
      const squash = squashMerge(repo, 'T999');
      return deriveTaskChangeSet(
        { task: task(id), storeRoot: repo, cwd: repo },
        {
          listMergedPrs: async () => ({
            ok: true,
            prs: [
              {
                number: 42,
                title: 'fix(T999): the scoped run stands in',
                body: `Cases this unblocks: ${id} and others.`,
                headRefName: 'task/T999',
              },
            ],
          }),
          ...onMain,
          resolvePr: async (n) => prResolution(n, squash, ['a.ts', 'new.ts', ...extraPaths]),
          ...noDocs,
          env: {},
        },
      );
    }

    it('a citing-only body is rejected, and the plan says which PR and why', async () => {
      const repo = repoWithOrigin(base, 'repo');
      const cs = await mentioning(repo, 'T915');
      expect(cs.source).not.toBe('pr');
      expect(cs.prNumber ?? null).toBeNull();
      expect(cs.warnings.join('\n')).toMatch(
        /PR #42 only mentions T915 .*not taken as T915's implementation; pass --pr 42/,
      );
    });

    it("a changeset whose tasks list the id makes the PR the task's implementation", async () => {
      const repo = repoWithOrigin(base, 'repo');
      mkdirSync(join(repo, '.changeset'), { recursive: true });
      writeFileSync(
        join(repo, '.changeset', 'x.md'),
        '---\nid: x\ntasks: [T999, T916]\nkind: fix\nsummary: "x"\n---\n\nBody.\n',
      );
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-q', '-m', 'changeset']);
      const cs = await mentioning(repo, 'T916', ['.changeset/x.md']);
      expect(cs.prNumber).toBe(42);
      expect(cs.warnings.join('\n')).not.toMatch(/only mentions/);
    });

    it('a branch name or a Closes/Task line still names the implementation', async () => {
      const repo = repoWithOrigin(base, 'repo');
      const squash = squashMerge(repo, 'T917');
      for (const prs of [
        [{ number: 42, title: 'fix', body: '', headRefName: 'task/T917' }],
        [{ number: 42, title: 'fix', body: 'Closes T917', headRefName: 'feat/x' }],
        [{ number: 42, title: 'fix', body: '- **Task:** T917', headRefName: 'feat/x' }],
      ]) {
        const cs = await deriveTaskChangeSet(
          { task: task('T917'), storeRoot: repo, cwd: repo },
          {
            listMergedPrs: async () => ({ ok: true, prs }),
            ...onMain,
            resolvePr: async (n) => prResolution(n, squash, ['a.ts', 'new.ts', 'old.ts']),
            ...noDocs,
            env: {},
          },
        );
        expect(cs.prNumber, JSON.stringify(prs)).toBe(42);
      }
    });
  });

  it('declared task.files narrow several candidates to the one that touched them', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const squash = squashMerge(repo, 'T912');
    const cs = await deriveTaskChangeSet(
      { task: task('T912', { files: ['a.ts'] }), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({ ok: true, prs: [pr(42, 'T912'), pr(44, 'T912 docs')] }),
        ...onMain,
        resolvePr: async (n) =>
          prResolution(n, squash, n === 42 ? ['a.ts', 'new.ts', 'old.ts'] : ['README.md']),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.prNumber).toBe(42);
    expect(cs.blockers).toEqual([]);
  });

  it('a merge commit absent locally is a blocker, never a working-tree read', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const cs = await deriveTaskChangeSet(
      { task: task('T913'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({ ok: true, prs: [pr(42, 'T913')] }),
        ...onMain,
        resolvePr: async (n) => prResolution(n, 'f'.repeat(40), ['a.ts']),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.blockers.map((b) => b.code)).toEqual(['merge-commit-missing']);
  });

  /** A merge landed on origin by someone else: the local clone has not fetched it. */
  function mergeOnRemote(repo: string): string {
    const origin = git(repo, ['remote', 'get-url', 'origin']);
    const other = join(base, 'other-clone');
    execFileSync('git', ['clone', '-q', origin, other]);
    git(other, ['config', 'user.name', 'Test']);
    git(other, ['config', 'user.email', 'test@example.com']);
    writeFileSync(join(other, 'a.ts'), 'export const a = 3;\n');
    git(other, ['commit', '-q', '-am', 'T915: merged through gh pr merge (#42)']);
    git(other, ['push', '-q', 'origin', 'HEAD:main']);
    return git(other, ['rev-parse', 'HEAD']);
  }

  const mergedDeps = (sha: string, extra: Partial<ChangeSetDeps> = {}): ChangeSetDeps => ({
    listMergedPrs: async () => ({ ok: true, prs: [pr(42, 'T915')] }),
    ...onMain,
    resolvePr: async (n) => prResolution(n, sha, ['a.ts']),
    ...noDocs,
    env: {},
    ...extra,
  });

  it('T14850: a merge commit only on origin is fetched once, and the change set derives with no blocker', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const sha = mergeOnRemote(repo);
    expect(() => git(repo, ['cat-file', '-e', `${sha}^{commit}`])).toThrow();
    const cs = await deriveTaskChangeSet(
      { task: task('T915'), storeRoot: repo, cwd: repo },
      mergedDeps(sha),
    );
    expect(cs.blockers).toEqual([]);
    expect(cs.mergeCommitSha).toBe(sha);
    expect(cs.files).toEqual(['a.ts']);
    expect(git(repo, ['cat-file', '-t', sha])).toBe('commit');
  });

  it('T14850: a commit still absent after the one fetch stays a blocker; the fetch is asked once', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const calls: string[] = [];
    const cs = await deriveTaskChangeSet(
      { task: task('T915'), storeRoot: repo, cwd: repo },
      mergedDeps('f'.repeat(40), {
        fetchOrigin: (root) => {
          calls.push(root);
          return true;
        },
      }),
    );
    expect(calls).toEqual([repo]);
    expect(cs.blockers.map((b) => b.code)).toEqual(['merge-commit-missing']);
    expect(cs.blockers[0]?.message).toContain('even after `git fetch origin`');
  });

  it('T14850: a failed fetch leaves the blocker, and a commit already local never fetches', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const failed = await deriveTaskChangeSet(
      { task: task('T915'), storeRoot: repo, cwd: repo },
      mergedDeps('f'.repeat(40), { fetchOrigin: () => false }),
    );
    expect(failed.blockers.map((b) => b.code)).toEqual(['merge-commit-missing']);

    const head = git(repo, ['rev-parse', 'HEAD']);
    const calls: string[] = [];
    await deriveTaskChangeSet(
      { task: task('T915'), storeRoot: repo, cwd: repo },
      mergedDeps(head, {
        fetchOrigin: (root) => {
          calls.push(root);
          return true;
        },
      }),
    );
    expect(calls).toEqual([]);
  });
});

describe('stacked and reverted PRs', () => {
  /**
   * task/T940-base off main; task/T940 off the base with the work; the task PR
   * merges into the BASE branch (merge commit S), not into main.
   */
  function stackedFixture(repo: string): { stackedMerge: string; baseTip: string } {
    git(repo, ['switch', '-q', '-c', 'task/T940-base']);
    writeFileSync(join(repo, 'base.ts'), 'export const b = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base work']);
    git(repo, ['switch', '-q', '-c', 'task/T940']);
    commitTaskWork(repo, 'T940');
    git(repo, ['switch', '-q', 'task/T940-base']);
    git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge #42 T940 into base', 'task/T940']);
    return {
      stackedMerge: git(repo, ['rev-parse', 'HEAD']),
      baseTip: git(repo, ['rev-parse', 'HEAD']),
    };
  }

  const citing: ChangeSetDeps['listMergedPrs'] = async () => ({
    ok: true,
    prs: [{ number: 42, title: 'T940: work', body: '', headRefName: 'task/T940' }],
  });

  it('a PR merged into an unmerged base branch is pr-stacked, naming the base PR', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const { stackedMerge } = stackedFixture(repo);
    const cs = await deriveTaskChangeSet(
      { task: task('T940'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: citing,
        viewPr: async (n) =>
          details(n, { baseRefName: 'task/T940-base', mergeCommitSha: stackedMerge }),
        findPrByHead: async () =>
          details(41, { state: 'OPEN', mergedAt: null, headRefName: 'task/T940-base' }),
        resolvePr: async () => {
          throw new Error('a stacked PR must not be sent to the pr: validator');
        },
        ...noDocs,
        env: {},
      },
    );
    expect(cs.implementedEvidence).toBeNull();
    expect(cs.blockers.map((b) => b.code)).toEqual(['pr-stacked']);
    expect(cs.blockers[0]?.message).toContain('task/T940-base');
    expect(cs.blockers[0]?.message).toContain('#41');
    expect(cs.blockers[0]?.next.command).toBe('cleo done T940 --plan');
    expect(cs.blockers[0]?.next.why).toContain('#41');
  });

  it('a deletion-only component on the stacked path is credited by a note naming its deletions (T12689)', async () => {
    const repo = repoWithOrigin(base, 'repo');
    git(repo, ['switch', '-q', '-c', 'task/T940-base']);
    writeFileSync(join(repo, 'base.ts'), 'export const b = 1;\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base work']);
    git(repo, ['switch', '-q', '-c', 'task/T940']);
    git(repo, ['rm', '-q', 'old.ts']);
    git(repo, ['commit', '-q', '-m', 'T940: drop old.ts']);
    git(repo, ['switch', '-q', 'task/T940-base']);
    git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge #42 T940 into base', 'task/T940']);
    const stackedMerge = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['merge', '-q', '--squash', 'task/T940-base']);
    git(repo, ['commit', '-q', '-m', 'base (#41)']);
    const baseMerge = git(repo, ['rev-parse', 'HEAD']);

    const cs = await deriveTaskChangeSet(
      { task: task('T940'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: citing,
        viewPr: async (n) =>
          details(n, { baseRefName: 'task/T940-base', mergeCommitSha: stackedMerge }),
        findPrByHead: async () =>
          details(41, {
            headRefName: 'task/T940-base',
            headRefOid: stackedMerge,
            mergeCommitSha: baseMerge,
          }),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.blockers).toEqual([]);
    expect(cs.stackedOn).toBeUndefined();
    expect(cs.files).toEqual([]);
    expect(cs.deletedFiles).toEqual(['old.ts']);
    expect(cs.implementedEvidence).toBe('pr:42@41;note:Component PR #42 only deleted: old.ts');
  });

  it('once the base PR merged to main and contains the stacked commits, the component is not stacked: pr:<component>@<integration> (T12671/T12672)', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const { stackedMerge, baseTip } = stackedFixture(repo);
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['merge', '-q', '--squash', 'task/T940-base']);
    git(repo, ['commit', '-q', '-m', 'base (#41)']);
    const baseMerge = git(repo, ['rev-parse', 'HEAD']);

    const cs = await deriveTaskChangeSet(
      { task: task('T940'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: citing,
        viewPr: async (n) =>
          details(n, { baseRefName: 'task/T940-base', mergeCommitSha: stackedMerge }),
        findPrByHead: async () =>
          details(41, {
            headRefName: 'task/T940-base',
            headRefOid: baseTip,
            mergeCommitSha: baseMerge,
          }),
        resolvePr: async () => {
          throw new Error('the change set needs no pr: resolution of the stacked PR');
        },
        ...noDocs,
        env: {},
      },
    );
    expect(cs.blockers).toEqual([]);
    expect(cs.source).toBe('pr');
    expect(cs.stackedOn).toBeUndefined();
    expect(cs.prNumber).toBe(41);
    expect(cs.componentPrNumber).toBe(42);
    expect(cs.mergeCommitSha).toBe(baseMerge);
    // The component's files only: base.ts is the integration branch's own work.
    expect(cs.files).toEqual(['a.ts', 'new.ts']);
    expect(cs.deletedFiles).toEqual(['old.ts']);
    expect(cs.implementedEvidence).toBe('pr:42@41;files:a.ts,new.ts');
    const filesAtom = parseEvidence(cs.implementedEvidence ?? '').atoms.find(
      (a) => a.kind === 'files',
    );
    expect((await validateAtom(filesAtom!, repo, undefined, baseMerge)).ok).toBe(true);
  });

  describe('an integration PR landing a component PR (T12672)', () => {
    /** integration/i carries its own work plus component PR #42 (task/T941); #41 squash-lands it. */
    function integrationFixture(repo: string) {
      git(repo, ['switch', '-q', '-c', 'integration/i']);
      writeFileSync(join(repo, 'integration-only.ts'), 'export const i = 1;\n');
      git(repo, ['add', '-A']);
      git(repo, ['commit', '-q', '-m', 'integration work']);
      git(repo, ['switch', '-q', '-c', 'task/T941']);
      commitTaskWork(repo, 'T941');
      git(repo, ['switch', '-q', 'integration/i']);
      git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge #42 T941', 'task/T941']);
      const componentMerge = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['switch', '-q', 'main']);
      git(repo, ['merge', '-q', '--squash', 'integration/i']);
      git(repo, ['commit', '-q', '-m', 'integration (#41)']);
      const integrationMerge = git(repo, ['rev-parse', 'HEAD']);
      const deps: ChangeSetDeps = {
        listMergedPrs: async () => ({
          ok: true,
          prs: [
            { number: 42, title: 'T941: work', body: '', headRefName: 'task/T941' },
            { number: 41, title: 'integration', body: 'lands T941', headRefName: 'integration/i' },
          ],
        }),
        viewPr: async (n) =>
          n === 41
            ? details(41, {
                headRefName: 'integration/i',
                headRefOid: componentMerge,
                mergeCommitSha: integrationMerge,
              })
            : details(42, {
                headRefName: 'task/T941',
                baseRefName: 'integration/i',
                mergeCommitSha: componentMerge,
              }),
        findPrByHead: async () =>
          details(41, {
            headRefName: 'integration/i',
            headRefOid: componentMerge,
            mergeCommitSha: integrationMerge,
          }),
        resolvePr: async (n) => ({
          ok: true,
          prNumber: n,
          mergeCommitSha: integrationMerge,
          mergedAt: '2026-09-28T00:00:00Z',
          successCount: 1,
          totalChecks: 1,
          cacheHit: false,
          title: 'integration',
          body: 'lands T941',
          headRefName: 'integration/i',
          headRefOid: componentMerge,
          changedPaths: ['a.ts', 'integration-only.ts', 'new.ts', 'old.ts'],
          changedFileCount: 4,
        }),
        ...noDocs,
        env: {},
      };
      return { deps, integrationMerge };
    }

    it('--pr <integration> records the component PR and ITS files, not the whole integration diff', async () => {
      const repo = repoWithOrigin(base, 'repo');
      const { deps, integrationMerge } = integrationFixture(repo);
      const cs = await deriveTaskChangeSet(
        { task: task('T941'), storeRoot: repo, cwd: repo, prNumber: 41 },
        deps,
      );
      expect(cs.blockers).toEqual([]);
      expect(cs.prNumber).toBe(41);
      expect(cs.componentPrNumber).toBe(42);
      expect(cs.mergeCommitSha).toBe(integrationMerge);
      expect(cs.files).toEqual(['a.ts', 'new.ts']);
      expect(cs.implementedEvidence).toBe('pr:42@41;files:a.ts,new.ts');
    });

    it('--pr <component> and discovery reach the same integration PR', async () => {
      const repo = repoWithOrigin(base, 'repo');
      const { deps } = integrationFixture(repo);
      for (const prNumber of [42, undefined]) {
        const cs = await deriveTaskChangeSet(
          {
            task: task('T941'),
            storeRoot: repo,
            cwd: repo,
            ...(prNumber !== undefined ? { prNumber } : {}),
          },
          deps,
        );
        expect(cs.stackedOn, String(prNumber)).toBeUndefined();
        expect(cs.implementedEvidence, String(prNumber)).toBe('pr:42@41;files:a.ts,new.ts');
      }
    });
  });

  it('a base PR merged to main that does NOT contain the stacked commits stays pr-stacked', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const { stackedMerge } = stackedFixture(repo);
    const mainTip = git(repo, ['rev-parse', 'main']);
    const cs = await deriveTaskChangeSet(
      { task: task('T940'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: citing,
        viewPr: async (n) =>
          details(n, { baseRefName: 'task/T940-base', mergeCommitSha: stackedMerge }),
        findPrByHead: async () =>
          details(41, {
            headRefName: 'task/T940-base',
            headRefOid: mainTip,
            mergeCommitSha: mainTip,
          }),
        resolvePr: async () => {
          throw new Error('unreachable');
        },
        ...noDocs,
        env: {},
      },
    );
    expect(cs.blockers.map((b) => b.code)).toEqual(['pr-stacked']);
    expect(cs.blockers[0]?.next.command).toBe('cleo done T940 --plan --pr 41');
  });

  it('a PR the pr: validator refuses falls back to the task branch, keeping the refusal as a warning', async () => {
    const repo = repoWithOrigin(base, 'repo');
    git(repo, ['switch', '-q', '-c', 'task/T960']);
    const head = commitTaskWork(repo, 'T960');
    const cs = await deriveTaskChangeSet(
      { task: task('T960'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({
          ok: true,
          prs: [{ number: 42, title: 'T960', body: '', headRefName: 'task/T960' }],
        }),
        ...onMain,
        resolvePr: async () => ({
          ok: false,
          reason: 'required gates were not found on this PR',
          codeName: 'E_EVIDENCE_TESTS_FAILED',
        }),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.source).toBe('branch');
    expect(cs.implementedEvidence).toBe(`commit:${head};files:a.ts,new.ts`);
    expect(cs.blockers).toEqual([]);
    expect(cs.warnings.join(' ')).toContain('PR #42 cannot serve as evidence');
    // T12656 review HIGH: the PR still merged. The branch outlives a squash
    // merge, so `source` says nothing about it — an affected-only testsPassed
    // must not stand.
    expect(cs.mergeState).toBe('merged');
    expect(mergeStateOfChangeSet(cs)).toBe('merged');
    expect(
      scopedRunSupersededReason(
        [{ kind: 'tool', tool: 'test-affected', exitCode: 0, scope: 'affected' }],
        mergeStateOfChangeSet(cs),
      ),
    ).toMatch(/merged change needs/);
  });

  it('T12656: a hung gh is a failed discovery, not a hang', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'fake-gh-'));
    writeFileSync(
      join(bin, 'gh'),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gh version 2.0.0"; exit 0; fi\nsleep 5\necho "[]"\n',
      { mode: 0o755 },
    );
    const savedPath = process.env['PATH'];
    process.env['PATH'] = `${bin}:${savedPath ?? ''}`;
    try {
      const started = Date.now();
      const r = await defaultListMergedPrs('T961', base, { timeoutMs: 300 });
      expect(r.ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      process.env['PATH'] = savedPath;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('a later merged Revert PR that cites the task blocks with pr-reverted', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const cs = await deriveTaskChangeSet(
      { task: task('T950'), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({
          ok: true,
          prs: [
            { number: 42, title: 'fix(T950): thing', body: '', headRefName: 'task/T950' },
            {
              number: 45,
              title: 'Revert "fix(T950): thing"',
              body: 'Reverts kryptobaseddev/cleo#42',
              headRefName: 'revert-42-task/T950',
            },
          ],
        }),
        ...onMain,
        resolvePr: async () => {
          throw new Error('a reverted PR must not be attributed');
        },
        ...noDocs,
        env: {},
      },
    );
    expect(cs.implementedEvidence).toBeNull();
    expect(cs.candidates.map((c) => c.prNumber)).toEqual([42]);
    expect(cs.blockers.map((b) => b.code)).toEqual(['pr-reverted']);
    expect(cs.blockers[0]?.message).toContain('#45');
  });
});

describe('research task with attached docs (AC3)', () => {
  function seedBlob(store: string, content: string): string {
    const sha = createHash('sha256').update(content).digest('hex');
    mkdirSync(join(store, '.cleo', 'blobs', 'blobs'), { recursive: true });
    writeFileSync(join(store, '.cleo', 'blobs', 'blobs', sha), content);
    return sha;
  }

  it('yields decision + files for the doc blob + note, and it satisfies implemented without a commit', async () => {
    const store = repoWithOrigin(base, 'repo');
    const sha = seedBlob(store, '# findings\n');
    const cs = await deriveTaskChangeSet(
      { task: task('T920', { kind: 'research' }), storeRoot: store, cwd: store },
      {
        listMergedPrs: noPrs,
        listTaskDocs: async () => [{ id: 'att-1', slug: 'my-findings', sha256: sha }],
        listTaskDecisions: async () => ['D900'],
        env: {},
      },
    );
    expect(cs.source).toBe('docs');
    expect(cs.files).toEqual([`.cleo/blobs/blobs/${sha}`]);
    expect(cs.implementedEvidence).toBe(
      `decision:D900;files:.cleo/blobs/blobs/${sha};note:Deliverable: my-findings`,
    );
    const kinds = parseEvidence(cs.implementedEvidence ?? '').atoms.map((a) => ({ kind: a.kind }));
    expect(validateEvidenceForGate('implemented', kinds).ok).toBe(true);
    const filesAtom = parseEvidence(cs.implementedEvidence ?? '').atoms.find(
      (a) => a.kind === 'files',
    );
    const validated = await validateAtom(filesAtom!, store);
    expect(validated.ok).toBe(true);
    expect((validated as { atom: EvidenceAtom }).atom.kind).toBe('files');
  });

  it('without a linked decision, files+note would be refused, so it is a named blocker', async () => {
    const store = repoWithOrigin(base, 'repo');
    const sha = seedBlob(store, '# findings\n');
    const cs = await deriveTaskChangeSet(
      { task: task('T921', { kind: 'research' }), storeRoot: store, cwd: store },
      {
        listMergedPrs: noPrs,
        listTaskDocs: async () => [{ id: 'att-1', slug: null, sha256: sha }],
        listTaskDecisions: async () => [],
        env: {},
      },
    );
    expect(cs.blockers.map((b) => b.code)).toEqual(['decision-missing']);
    const kinds = parseEvidence(cs.implementedEvidence ?? '').atoms.map((a) => ({ kind: a.kind }));
    expect(validateEvidenceForGate('implemented', kinds).ok).toBe(false);
  });
});

describe('nothing found', () => {
  it('returns source none with one no-change-set next step', async () => {
    const repo = repoWithOrigin(base, 'repo');
    const cs = await deriveTaskChangeSet(
      { task: task('T930'), storeRoot: repo, cwd: repo },
      { listMergedPrs: noPrs, ...noDocs, env: {} },
    );
    expect(cs.source).toBe('none');
    expect(cs.blockers.map((b) => b.code)).toEqual(['no-change-set']);
    expect(cs.blockers[0]?.next.command).toBe('git switch -c task/T930');
  });

  it('T13643: a recorded implemented commit that IS a merged PR’s merge commit names that PR, though it never cites the task', async () => {
    const repo = repoWithOrigin(base, 'repo');
    commitTaskWork(repo, 'other work');
    const merge = git(repo, ['rev-parse', 'HEAD']);
    const verification: ChangeSetTask['verification'] = {
      passed: false,
      round: 1,
      gates: { implemented: true },
      failureLog: [],
      lastAgent: null,
      lastUpdated: null,
      evidence: {
        implemented: {
          atoms: [{ kind: 'commit', sha: merge, shortSha: merge.slice(0, 9) }],
          capturedAt: '2026-10-12T00:00:00Z',
          capturedBy: 'test',
        },
      },
    };
    const cs = await deriveTaskChangeSet(
      { task: task('T940', { verification }), storeRoot: repo, cwd: repo },
      {
        listMergedPrs: async () => ({
          ok: true,
          prs: [{ number: 1812, title: 'batch: other work', body: '', headRefName: 'b' }],
        }),
        listPrsForCommit: async (sha) =>
          sha === merge
            ? [
                {
                  number: 1812,
                  mergedAt: '2026-10-12T00:00:00Z',
                  baseRefName: 'main',
                  mergeCommitSha: merge,
                },
              ]
            : [],
        ...onMain,
        resolvePr: async (n) => prResolution(n, merge, ['a.ts', 'new.ts', 'old.ts']),
        ...noDocs,
        env: {},
      },
    );
    expect(cs.source).toBe('pr');
    expect(cs.prNumber).toBe(1812);
    expect(cs.mergeCommitSha).toBe(merge);
    expect(cs.blockers).toEqual([]);
  });
});
