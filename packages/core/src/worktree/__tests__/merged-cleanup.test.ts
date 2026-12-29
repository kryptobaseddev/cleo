/**
 * Merged-work cleanup (T14142) over a real git fixture: a bare `origin`, a
 * project clone and canonical task worktrees under a sandboxed CLEO_HOME.
 *
 * @task T14142
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

/** Tasks the fixture's store holds as still open; every other task is done. */
const openTasks = new Set<string>();
vi.mock('../../store/data-accessor.js', () => ({
  getTaskAccessor: async () => ({
    loadSingleTask: async (id: string) => ({ id, status: openTasks.has(id) ? 'active' : 'done' }),
  }),
}));
const lockedTasks = new Set<string>();
vi.mock('@cleocode/worktree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cleocode/worktree')>();
  return {
    ...actual,
    readWorktreeTaskLock: (_hash: string, taskId: string) =>
      lockedTasks.has(taskId)
        ? ({ taskId } as ReturnType<typeof actual.readWorktreeTaskLock>)
        : actual.readWorktreeTaskLock(_hash, taskId),
  };
});

const { cleanupMergedWork } = await import('../merged-cleanup.js');
const { createWorktreeDependentsScan, isRegenerable, unprovenContent } = await import(
  '@cleocode/worktree'
);
const { computeProjectHash, resolveWorktreeRootForHash } = await import('@cleocode/paths');

let tmp: string;
let project: string;
let wtRoot: string;
const savedHome = process.env['CLEO_HOME'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-C', cwd, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

/** A canonical task worktree on `task/<id>-x`, with one commit. */
function taskWorktree(taskId: string): string {
  const path = join(wtRoot, taskId);
  git(project, 'worktree', 'add', '-q', '-b', `task/${taskId}-x`, path, 'origin/main');
  writeFileSync(join(path, `${taskId}.txt`), taskId);
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', taskId);
  return path;
}

/** Merge a task branch into main and push it (the PR merged). */
function mergeTask(taskId: string): void {
  git(project, 'merge', '-q', '--no-ff', '-m', `merge ${taskId}`, `task/${taskId}-x`);
  git(project, 'push', '-q', 'origin', 'main', `task/${taskId}-x`);
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-merged-cleanup-')));
  process.env['CLEO_HOME'] = join(tmp, 'cleo-home');
  const origin = join(tmp, 'origin.git');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  project = join(tmp, 'project');
  git(tmp, 'clone', '-q', origin, project);
  writeFileSync(join(project, 'README.md'), 'x');
  git(project, 'add', '.');
  git(project, 'commit', '-q', '-m', 'root');
  git(project, 'push', '-q', '-u', 'origin', 'main');
  git(project, 'remote', 'set-head', 'origin', 'main');
  wtRoot = resolveWorktreeRootForHash(computeProjectHash(project));
  mkdirSync(wtRoot, { recursive: true });
  lockedTasks.clear();
  openTasks.clear();
});

afterEach(() => {
  if (savedHome === undefined) delete process.env['CLEO_HOME'];
  else process.env['CLEO_HOME'] = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

const noOpenPrs = { openPrHeads: () => new Set<string>() };

describe('cleanupMergedWork', () => {
  it('dry run (the default) lists a clean merged worktree and its branches, deleting nothing', async () => {
    const path = taskWorktree('T1');
    mergeTask('T1');
    const r = await cleanupMergedWork({ projectRoot: project, taskIds: ['T1'] }, noOpenPrs);
    expect(r.dryRun).toBe(true);
    expect(r.worktrees).toMatchObject([{ target: path, taskId: 'T1', removed: true }]);
    expect(r.worktrees[0]?.bytes).toBeGreaterThan(0);
    expect(r.localBranches).toMatchObject([{ target: 'task/T1-x', removed: true }]);
    expect(r.remoteBranches).toMatchObject([{ target: 'task/T1-x', removed: true }]);
    expect(r.bytesReclaimed).toBe(r.worktrees[0]?.bytes);
    expect(existsSync(path)).toBe(true);
    expect(git(project, 'branch', '--list', 'task/T1-x')).not.toBe('');
  });

  it('applies: removes the worktree, the local branch and the branch on origin', async () => {
    const path = taskWorktree('T1');
    mergeTask('T1');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T1'], dryRun: false },
      noOpenPrs,
    );
    expect(r.worktrees[0]?.removed).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(git(project, 'branch', '--list', 'task/T1-x')).toBe('');
    expect(git(project, 'ls-remote', '--heads', 'origin', 'task/T1-x')).toBe('');
    // The audit row names the deleted tip and the command that restores it.
    const sha = r.remoteBranches[0]?.sha ?? '';
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    const audit = readFileSync(join(project, '.cleo', 'audit', 'worktree-lifecycle.jsonl'), 'utf8');
    expect(audit).toContain(`git push origin ${sha}:refs/heads/task/T1-x`);
  });

  it('T16296: worktree.holdRemoval keeps the worktree and both branches; a dry run still lists them', async () => {
    const path = taskWorktree('T1');
    mergeTask('T1');
    mkdirSync(join(project, '.cleo'), { recursive: true });
    writeFileSync(
      join(project, '.cleo', 'config.json'),
      JSON.stringify({ worktree: { holdRemoval: true } }),
    );
    const opts = { projectRoot: project, taskIds: ['T1'], rescue: true };
    const r = await cleanupMergedWork({ ...opts, dryRun: false }, noOpenPrs);
    expect(r.skippedReason).toContain('worktree.holdRemoval is on');
    expect(existsSync(path)).toBe(true);
    expect(git(project, 'branch', '--list', 'task/T1-x')).not.toBe('');
    expect(git(project, 'ls-remote', '--heads', 'origin', 'task/T1-x')).not.toBe('');
    const preview = await cleanupMergedWork({ projectRoot: project, taskIds: ['T1'] }, noOpenPrs);
    expect(preview.worktrees[0]?.removed).toBe(true);
  });

  it('keeps a branch whose tip moved after the proof, locally and on origin', async () => {
    taskWorktree('T8');
    mergeTask('T8');
    const moveTips = () => {
      const tip = git(project, 'rev-parse', 'task/T8-x');
      const moved = git(project, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'landed late');
      git(project, 'update-ref', 'refs/heads/task/T8-x', moved);
      git(project, 'push', '-q', 'origin', `${moved}:refs/heads/task/T8-x`);
      return moved;
    };
    let moved = '';
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T8'], dryRun: false },
      { ...noOpenPrs, afterProof: () => (moved = moveTips()) },
    );
    expect(r.localBranches).toMatchObject([
      { target: 'task/T8-x', removed: false, reason: 'tip moved after the proof' },
    ]);
    expect(r.remoteBranches).toMatchObject([
      {
        target: 'task/T8-x',
        removed: false,
        reason: 'tip moved after the proof, or the push failed',
      },
    ]);
    expect(git(project, 'rev-parse', 'task/T8-x')).toBe(moved);
    expect(git(project, 'ls-remote', '--heads', 'origin', 'task/T8-x')).toContain(moved);
  });

  it('keeps a worktree with ignored content the main checkout lacks; an unchanged seeded copy is fine', async () => {
    writeFileSync(join(project, '.gitignore'), '.env\n');
    writeFileSync(join(project, '.env'), 'SEED=1\n');
    git(project, 'add', '.gitignore');
    git(project, 'commit', '-q', '-m', 'ignore .env');
    git(project, 'push', '-q', 'origin', 'main');
    for (const id of ['T10', 'T11']) {
      taskWorktree(id);
      mergeTask(id);
    }
    writeFileSync(join(wtRoot, 'T10', '.env'), 'SEED=1\n'); // seeded, unchanged
    writeFileSync(join(wtRoot, 'T11', '.env'), 'SEED=1\nSECRET=edited\n'); // edited
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T10', 'T11'], dryRun: false },
      noOpenPrs,
    );
    const byTask = Object.fromEntries(r.worktrees.map((w) => [w.taskId, [w.removed, w.reason]]));
    expect(byTask['T10']?.[0]).toBe(true);
    expect(byTask['T11']).toEqual([false, 'ignored content not in the main checkout: .env']);
    expect(existsSync(join(wtRoot, 'T11', '.env'))).toBe(true);
  });

  it("keeps a worktree holding an agent's nested .claude/worktrees checkout", async () => {
    writeFileSync(join(project, '.gitignore'), '.claude/worktrees/\n');
    git(project, 'add', '.gitignore');
    git(project, 'commit', '-q', '-m', 'ignore agent worktrees');
    git(project, 'push', '-q', 'origin', 'main');
    const path = taskWorktree('T12');
    mergeTask('T12');
    const agent = join(path, '.claude', 'worktrees', 'agent-1');
    git(project, 'worktree', 'add', '-q', '--detach', agent, 'origin/main');
    writeFileSync(join(agent, 'work-in-progress.txt'), 'uncommitted');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T12'], dryRun: false },
      noOpenPrs,
    );
    expect(r.worktrees).toMatchObject([{ taskId: 'T12', removed: false }]);
    expect(existsSync(join(agent, 'work-in-progress.txt'))).toBe(true);
  });

  it("keeps a redundant copy inside an active task's worktree: task active", async () => {
    const host = join(wtRoot, 'T36');
    git(project, 'worktree', 'add', '-q', host, 'origin/main');
    const copy = join(host, 'copy');
    cpSync(project, copy, { recursive: true });
    openTasks.add('T36');
    const named = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T36'], dryRun: false },
      noOpenPrs,
    );
    expect(named.nestedCopies).toMatchObject([
      { target: copy, taskId: 'T36', removed: false, reason: 'task active' },
    ]);
    // Out of the named scope is not entered either.
    openTasks.delete('T36');
    const other = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T99'], dryRun: false },
      noOpenPrs,
    );
    expect(other.nestedCopies).toMatchObject([
      { target: copy, removed: false, reason: 'task active' },
    ]);
    expect(existsSync(copy)).toBe(true);
  });

  it('limits a merge preview to named copies and still finds cross-checkout links (T15532)', async () => {
    const target = taskWorktree('T41');
    mergeTask('T41');
    const other = taskWorktree('T42');
    const unrelated = join(other, 'unrelated');
    const copy = join(unrelated, 'copy');
    mkdirSync(unrelated);
    // The local project also holds T42's unpushed tip. Only the bare origin
    // gives this copy exclusively merged refs.
    git(other, 'clone', '-q', join(tmp, 'origin.git'), copy);
    const preview = () => ({ ...noOpenPrs, mergePreview: createWorktreeDependentsScan() });
    const opts = { projectRoot: project, taskIds: ['T41'], dryRun: true };
    const reads = vi.mocked(readdirSync);
    reads.mockClear();
    const clean = await cleanupMergedWork(opts, preview());
    expect(clean.worktrees).toMatchObject([{ taskId: 'T41', removed: true }]);
    expect(reads.mock.calls.some(([dir]) => dir === unrelated)).toBe(false);
    expect(clean.nestedCopies).toEqual([]);

    symlinkSync(target, join(other, 'node_modules'), 'dir');
    const linked = await cleanupMergedWork(opts, preview());
    expect(linked.worktrees).toMatchObject([{ taskId: 'T41', removed: false }]);
    expect(reads.mock.calls.some(([dir]) => dir === unrelated)).toBe(false);
    const namedOpts = { ...opts, taskIds: ['T42'] };
    const named = await cleanupMergedWork(namedOpts, preview());
    expect(named.nestedCopies).toMatchObject([{ target: copy, removed: true }]);
    expect(reads.mock.calls.some(([dir]) => dir === unrelated)).toBe(true);
    expect(named).toEqual(await cleanupMergedWork(namedOpts, noOpenPrs));
    expect(existsSync(copy)).toBe(true);
  });

  it('limits a merge apply to named copies and rechecks links from other worktrees (T15567)', async () => {
    const target = taskWorktree('T45');
    mergeTask('T45');
    const other = taskWorktree('T46');
    const unrelated = join(other, 'unrelated');
    const copy = join(unrelated, 'copy');
    mkdirSync(unrelated);
    git(other, 'clone', '-q', join(tmp, 'origin.git'), copy);
    const opts = { projectRoot: project, taskIds: ['T45'], dryRun: false };
    const preview = { ...noOpenPrs, mergePreview: createWorktreeDependentsScan() };
    const before = await cleanupMergedWork({ ...opts, dryRun: true }, preview);
    expect(before.worktrees).toMatchObject([{ taskId: 'T45', removed: true }]);

    symlinkSync(target, join(other, 'node_modules'), 'dir');
    const reads = vi.mocked(readdirSync);
    reads.mockClear();
    const apply = { ...noOpenPrs, mergeApply: true };
    const linked = await cleanupMergedWork(opts, apply);
    expect(linked.worktrees).toMatchObject([{ taskId: 'T45', removed: false }]);
    expect(existsSync(target)).toBe(true);
    expect(reads.mock.calls.some(([dir]) => dir === unrelated)).toBe(false);
    expect(linked.nestedCopies).toEqual([]);
    expect(existsSync(copy)).toBe(true);

    const named = await cleanupMergedWork({ ...opts, taskIds: ['T46'] }, apply);
    expect(named.nestedCopies).toMatchObject([{ target: copy, removed: true }]);
    expect(existsSync(copy)).toBe(false);
  });

  it('ignores a preview scan at apply time, including links added since the preview (T15532)', async () => {
    const target = taskWorktree('T43');
    mergeTask('T43');
    const other = taskWorktree('T44');
    const opts = { projectRoot: project, taskIds: ['T43'] };
    const deps = { ...noOpenPrs, mergePreview: createWorktreeDependentsScan() };
    const before = await cleanupMergedWork(opts, deps);
    expect(before.worktrees).toMatchObject([{ removed: true }]);
    expect(deps.mergePreview.linkScans).toBeGreaterThan(0);
    symlinkSync(target, join(other, 'node_modules'), 'dir');
    const applied = await cleanupMergedWork({ ...opts, dryRun: false }, deps);
    expect(applied.worktrees).toMatchObject([{ removed: false }]);
    expect(existsSync(target)).toBe(true);
  });

  it('never follows a symlink out of the worktree root', async () => {
    symlinkSync(project, join(wtRoot, 'escape'));
    const host = join(wtRoot, 'T31');
    git(project, 'worktree', 'add', '-q', host, 'origin/main');
    symlinkSync(project, join(host, 'scratch'));
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T31'], dryRun: false },
      noOpenPrs,
    );
    expect(r.nestedCopies).toEqual([]);
    expect(existsSync(join(project, 'README.md'))).toBe(true);
    expect(existsSync(join(project, '.git'))).toBe(true);
  });

  it('keeps a nested copy whose only extra commit is on a tag, or only in its HEAD reflog', async () => {
    const host = join(wtRoot, 'T32');
    git(project, 'worktree', 'add', '-q', host, 'origin/main');
    const tagged = join(host, 'tagged');
    const reflogged = join(host, 'reflogged');
    for (const copy of [tagged, reflogged]) {
      cpSync(project, copy, { recursive: true });
      git(copy, 'commit', '-q', '--allow-empty', '-m', 'not on origin');
    }
    git(tagged, 'tag', 'only-here');
    git(tagged, 'reset', '-q', '--hard', 'HEAD~1');
    git(reflogged, 'reset', '-q', '--hard', 'HEAD~1');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T32'], dryRun: false },
      noOpenPrs,
    );
    const reasons = Object.fromEntries(r.nestedCopies.map((n) => [n.target, n.reason]));
    expect(reasons[tagged]).toBe('holds commits not on origin');
    expect(reasons[reflogged]).toBe('holds commits not on origin');
    expect(existsSync(tagged)).toBe(true);
    expect(existsSync(reflogged)).toBe(true);
  });

  it('deletes nothing of any kind when the fetch fails', async () => {
    const path = taskWorktree('T13');
    mergeTask('T13');
    git(project, 'remote', 'set-url', 'origin', join(tmp, 'no-such-origin.git'));
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T13'], dryRun: false },
      noOpenPrs,
    );
    expect(r.skippedReason).toContain('git fetch origin failed');
    expect(r.worktrees).toEqual([]);
    expect(r.localBranches).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  it("with rescue, pushes a merged worktree's uncommitted work to rescue/<lane>/<task>, then removes it and its branch (T14803)", async () => {
    const path = taskWorktree('T6');
    mergeTask('T6');
    writeFileSync(join(path, 'T6.txt'), 'work in progress'); // a tracked file
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T6'], dryRun: false, rescue: true },
      noOpenPrs,
    );
    expect(r.rescued).toEqual([{ taskId: 'T6', worktreePath: path, branch: 'rescue/project/T6' }]);
    expect(r.worktrees[0]).toMatchObject({ taskId: 'T6', removed: true });
    expect(existsSync(path)).toBe(false);
    expect(git(project, 'branch', '--list', 'task/T6-x')).toBe('');
    // The unsaved file survives on origin.
    git(project, 'fetch', '-q', 'origin', 'rescue/project/T6');
    expect(git(project, 'show', 'FETCH_HEAD:T6.txt')).toBe('work in progress');
  });

  it('with rescue, an untracked non-ignored file keeps the worktree and branch, pushes nothing and names the path (T14803)', async () => {
    const path = taskWorktree('T9');
    mergeTask('T9');
    writeFileSync(join(path, 'T9.txt'), 'tracked edit');
    writeFileSync(join(path, '.env.local'), 'TOP_SECRET=1');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T9'], dryRun: false, rescue: true },
      noOpenPrs,
    );
    expect(r.worktrees[0]).toMatchObject({ taskId: 'T9', removed: false });
    expect(r.worktrees[0]?.reason).toMatch(/^kept, untracked files:.*\.env\.local/);
    expect(JSON.stringify(r)).not.toContain('TOP_SECRET');
    expect(r.rescued).toBeUndefined();
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(join(path, '.env.local'), 'utf8')).toBe('TOP_SECRET=1');
    // Not even the tracked edit was committed or pushed.
    expect(git(path, 'status', '--porcelain')).toContain('T9.txt');
    expect(git(project, 'ls-remote', '--heads', 'origin', 'rescue/project/T9')).toBe('');
    expect(git(project, 'branch', '--list', 'task/T9-x')).not.toBe('');
  });

  it('with rescue, an untracked file covered by .gitignore does not block the rescue (T14803)', async () => {
    const path = taskWorktree('T15');
    mergeTask('T15');
    writeFileSync(join(path, '.gitignore'), 'ignored.log' + String.fromCharCode(10));
    git(path, 'add', '.gitignore');
    git(path, 'commit', '-q', '-m', 'ignore noise');
    writeFileSync(join(path, 'T15.txt'), 'tracked edit');
    writeFileSync(join(path, 'ignored.log'), 'noise');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T15'], dryRun: false, rescue: true },
      noOpenPrs,
    );
    expect(r.rescued).toEqual([
      { taskId: 'T15', worktreePath: path, branch: 'rescue/project/T15' },
    ]);
    // Ignored content is still the disposal rule's call (it may keep the tree); the rescue itself ran.
    expect(r.worktrees[0]?.reason ?? '').not.toMatch(/untracked|rescue failed/);
  });

  it('with rescue, deleting a fully pushed local branch applies only to the named, finished tasks, never every T#### branch (T14803)', async () => {
    taskWorktree('T20');
    taskWorktree('T21');
    taskWorktree('T22');
    for (const id of ['T20', 'T21', 'T22'])
      git(project, 'push', '-q', 'origin', 'task/' + id + '-x');
    openTasks.add('T22'); // not done: out of scope even though it is named
    // Free the branches so only the scope rule decides.
    for (const id of ['T20', 'T21', 'T22'])
      git(project, 'worktree', 'remove', '--force', join(wtRoot, id));
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T20', 'T22'], dryRun: false, rescue: true },
      noOpenPrs,
    );
    expect(r.localBranches.map((b) => b.target)).toEqual(['task/T20-x']);
    expect(git(project, 'branch', '--list', 'task/T20-x')).toBe('');
    expect(git(project, 'branch', '--list', 'task/T21-x')).not.toBe(''); // not named
    expect(git(project, 'branch', '--list', 'task/T22-x')).not.toBe(''); // named but still open
  });

  it('with rescue, a dry run lists the rescue and touches nothing (T14803)', async () => {
    const path = taskWorktree('T7');
    mergeTask('T7');
    writeFileSync(join(path, 'T7.txt'), 'x');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T7'], rescue: true },
      noOpenPrs,
    );
    expect(r.worktrees[0]).toMatchObject({
      removed: false,
      reason: 'would rescue to rescue/project/T7 first',
    });
    expect(readFileSync(join(path, 'T7.txt'), 'utf8')).toBe('x');
    expect(git(project, 'ls-remote', '--heads', 'origin', 'rescue/project/T7')).toBe('');
  });

  it('with rescue, removes a squash-merged worktree whose commits are all on origin (T14803)', async () => {
    const path = taskWorktree('T8');
    git(project, 'push', '-q', 'origin', 'task/T8-x');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T8'], dryRun: false, rescue: true },
      noOpenPrs,
    );
    expect(r.rescued).toBeUndefined();
    expect(r.worktrees[0]).toMatchObject({ taskId: 'T8', removed: true });
    expect(existsSync(path)).toBe(false);
    expect(git(project, 'branch', '--list', 'task/T8-x')).toBe('');
    // Not merged into main, so the branch on origin stays as the copy.
    expect(git(project, 'ls-remote', '--heads', 'origin', 'task/T8-x')).not.toBe('');
  });

  it('keeps a dirty, a git-locked, a lock-held and an unmerged worktree', async () => {
    for (const id of ['T2', 'T3', 'T4']) {
      taskWorktree(id);
      mergeTask(id);
    }
    const unmerged = taskWorktree('T5');
    git(project, 'push', '-q', 'origin', 'task/T5-x');
    writeFileSync(join(wtRoot, 'T2', 'scratch.txt'), 'uncommitted');
    git(project, 'worktree', 'lock', join(wtRoot, 'T3'));
    lockedTasks.add('T4');

    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T2', 'T3', 'T4', 'T5'], dryRun: false },
      noOpenPrs,
    );
    const reasons = Object.fromEntries(r.worktrees.map((w) => [w.taskId, [w.removed, w.reason]]));
    expect(reasons).toEqual({
      T2: [false, 'uncommitted or untracked changes'],
      T3: [false, 'git-locked'],
      T4: [false, 'task lock held'],
      T5: [false, 'unmerged: not in origin/main'],
    });
    for (const id of ['T2', 'T3', 'T4']) expect(existsSync(join(wtRoot, id))).toBe(true);
    expect(existsSync(unmerged)).toBe(true);
    // Their branches stay too: checked out, or (T5) unmerged on both sides.
    expect(r.localBranches.every((b) => !b.removed)).toBe(true);
    expect(r.remoteBranches.find((b) => b.taskId === 'T5')).toMatchObject({
      removed: false,
      reason: 'unmerged: not in origin/main',
    });
    expect(git(project, 'ls-remote', '--heads', 'origin', 'task/T5-x')).not.toBe('');
  });

  it('never touches a named task that is still open (a Refs: PR, more to come)', async () => {
    const path = taskWorktree('T9');
    mergeTask('T9');
    openTasks.add('T9');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T9'], dryRun: false },
      noOpenPrs,
    );
    expect(r.worktrees).toEqual([]);
    expect(r.localBranches).toEqual([]);
    expect(r.remoteBranches).toEqual([]);
    expect(existsSync(path)).toBe(true);
    expect(git(project, 'ls-remote', '--heads', 'origin', 'task/T9-x')).not.toBe('');
  });

  it('never touches tasks outside the scope, nor origin when open PRs cannot be read', async () => {
    taskWorktree('T6');
    mergeTask('T6');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T7'], dryRun: false },
      { openPrHeads: () => null },
    );
    expect(r.worktrees).toEqual([]);
    expect(existsSync(join(wtRoot, 'T6'))).toBe(true);
    const r2 = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T6'] },
      { openPrHeads: () => null },
    );
    expect(r2.remoteBranches).toMatchObject([
      { target: 'task/T6-x', removed: false, reason: 'open pull requests could not be read' },
    ]);
  });

  it('removes a redundant nested repo copy and keeps one holding an unpushed commit, reporting bytes', async () => {
    const host = join(wtRoot, 'T33');
    git(project, 'worktree', 'add', '-q', host, 'origin/main');
    const redundant = join(host, 'copy-a');
    const unpushed = join(host, 'nested', 'copy-b');
    cpSync(project, redundant, { recursive: true });
    cpSync(project, unpushed, { recursive: true });
    writeFileSync(join(unpushed, 'local.txt'), 'only here');
    git(unpushed, 'add', '.');
    git(unpushed, 'commit', '-q', '-m', 'local only');

    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T33'], dryRun: false },
      noOpenPrs,
    );
    const byPath = Object.fromEntries(r.nestedCopies.map((n) => [n.target, n]));
    expect(byPath[redundant]).toMatchObject({ removed: true });
    expect(byPath[redundant]?.bytes).toBeGreaterThan(0);
    expect(byPath[unpushed]).toMatchObject({
      removed: false,
      reason: 'holds commits not on origin',
    });
    expect(existsSync(redundant)).toBe(false);
    expect(existsSync(unpushed)).toBe(true);
    expect(r.bytesReclaimed).toBe(byPath[redundant]?.bytes);
  });
});

describe('T14146: regenerable output, bounded comparison, strict copies', () => {
  function ignore(patterns: string): void {
    writeFileSync(join(project, '.gitignore'), patterns);
    git(project, 'add', '.gitignore');
    git(project, 'commit', '-q', '-m', 'ignore');
    git(project, 'push', '-q', 'origin', 'main');
  }

  it('removes a merged worktree whose only extra content is rebuildable output', async () => {
    ignore('dist/\n*.tsbuildinfo\n.turbo/\ncoverage/\n.env\n');
    const path = taskWorktree('T20');
    mergeTask('T20');
    mkdirSync(join(path, 'packages', 'a', 'dist'), { recursive: true });
    writeFileSync(join(path, 'packages', 'a', 'dist', 'index.js'), 'built');
    writeFileSync(join(path, 'tsconfig.tsbuildinfo'), '{}');
    mkdirSync(join(path, 'coverage'));
    writeFileSync(join(path, 'coverage', 'lcov.info'), 'x');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T20'], dryRun: false },
      noOpenPrs,
    );
    expect(r.worktrees).toMatchObject([{ taskId: 'T20', removed: true }]);
    expect(existsSync(path)).toBe(false);
  });

  it('counts build output only where the build writes it', () => {
    for (const rel of [
      'dist',
      'dist/index.js',
      '.turbo',
      'coverage/lcov.info',
      'tsconfig.tsbuildinfo',
      'packages/core/dist',
      'packages/core/dist/x/y.js',
      'packages/core/tsconfig.tsbuildinfo',
    ]) {
      expect(isRegenerable(rel), rel).toBe(true);
    }
    for (const rel of [
      'secrets/dist/key.pem',
      'packages/core/src/dist/x.js',
      'notes/coverage',
      'packages/dist',
      'packages/core/src/a.tsbuildinfo',
      'packages',
    ]) {
      expect(isRegenerable(rel), rel).toBe(false);
    }
  });

  it('still keeps an edited .env beside rebuildable output', async () => {
    ignore('dist/\n.env\n');
    const path = taskWorktree('T21');
    mergeTask('T21');
    mkdirSync(join(path, 'dist'));
    writeFileSync(join(path, 'dist', 'x.js'), 'built');
    writeFileSync(join(path, '.env'), 'SECRET=only-here');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T21'], dryRun: false },
      noOpenPrs,
    );
    expect(r.worktrees).toMatchObject([
      { removed: false, reason: 'ignored content not in the main checkout: .env' },
    ]);
  });

  it('gives a nested repository copy no node_modules or build-output exemption', async () => {
    ignore('node_modules/\ndist/\n');
    const host = join(wtRoot, 'T34');
    git(project, 'worktree', 'add', '-q', host, 'origin/main');
    const copy = join(host, 'copy');
    cpSync(project, copy, { recursive: true });
    mkdirSync(join(copy, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(copy, 'node_modules', 'pkg', 'patched.js'), 'local patch');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T34'], dryRun: false },
      noOpenPrs,
    );
    expect(r.nestedCopies).toMatchObject([
      {
        target: copy,
        removed: false,
        reason: 'ignored content not in the main checkout: node_modules',
      },
    ]);
    expect(existsSync(copy)).toBe(true);
  });

  it('keeps a nested copy whose extra commit lives only in a branch reflog', async () => {
    const host = join(wtRoot, 'T35');
    git(project, 'worktree', 'add', '-q', host, 'origin/main');
    const copy = join(host, 'copy');
    cpSync(project, copy, { recursive: true });
    const tip = git(copy, 'rev-parse', 'HEAD');
    const extra = git(copy, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'branch-only');
    git(copy, 'update-ref', '-m', 'move', 'refs/heads/side', extra);
    git(copy, 'update-ref', '-m', 'back', 'refs/heads/side', tip);
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T35'], dryRun: false },
      noOpenPrs,
    );
    expect(r.nestedCopies).toMatchObject([
      { target: copy, removed: false, reason: 'holds commits not on origin' },
    ]);
  });

  it('re-checks right before removal: content written after the first check keeps it', async () => {
    const path = taskWorktree('T22');
    mergeTask('T22');
    const r = await cleanupMergedWork(
      { projectRoot: project, taskIds: ['T22'], dryRun: false },
      { ...noOpenPrs, beforeRemove: (p) => writeFileSync(join(p, 'late.txt'), 'written mid-run') },
    );
    expect(r.worktrees).toMatchObject([
      { removed: false, reason: 'changed during cleanup: uncommitted or untracked changes' },
    ]);
    expect(existsSync(join(path, 'late.txt'))).toBe(true);
  });

  it('a spent budget or an unreadable directory is unproven, never a thrown run', () => {
    ignore('.env\nseeded/\n');
    mkdirSync(join(project, 'seeded'));
    writeFileSync(join(project, 'seeded', 'a.txt'), 'same');
    const path = taskWorktree('T23');
    mkdirSync(join(path, 'seeded'));
    writeFileSync(join(path, 'seeded', 'a.txt'), 'same');
    expect(unprovenContent(path, project)).toBeNull();
    expect(unprovenContent(path, project, { budget: { entries: 1, bytes: 1 << 30 } })).toBe(
      'ignored content not in the main checkout: seeded',
    );
    chmodSync(join(path, 'seeded'), 0o000);
    try {
      expect(unprovenContent(path, project)).not.toBeNull();
    } finally {
      chmodSync(join(path, 'seeded'), 0o755);
    }
  });
});
