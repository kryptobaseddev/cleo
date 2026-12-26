/**
 * Tests for the T1878 branch-reuse fix and T1927 orphan-history detection
 * in `createWorktree`.
 *
 * Covers four behavioural contracts:
 *
 * 1. Clean first-time creation — new branch is created, `reused` is `false`.
 * 2. Existing-branch reuse — when a prior aborted spawn left a `task/<taskId>`
 *    branch behind (no worktree directory), `createWorktree` attaches to it
 *    via `git worktree add <path> <branch>` (no `-b`), and `reused` is `true`.
 * 3. Orphan-history detection — branch with commits not reachable from baseRef
 *    (e.g. T1878 fixture branches) throws `E_DIRTY_BRANCH`.
 * 4. `forceReset: true` — orphan branch is deleted and recreated from baseRef.
 *
 * All tests use a real temporary git repository; no DB is needed because
 * `createWorktree` only runs git commands.
 *
 * @task T1878
 * @task T1927
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRANCH_LOCK_ERROR_CODES } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeProjectHash } from '../paths.js';
import { createWorktree } from '../worktree-create.js';
import { releaseWorktreeTaskLock } from '../worktree-lock.js';

/** Initialise a bare-minimum git repository in a temp directory. */
function initTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cleo-wt-test-'));

  execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });

  // Commit something so HEAD is resolvable.
  writeFileSync(join(dir, 'README.md'), '# test\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

  return dir;
}

describe('createWorktree — branch provisioning (T1878)', () => {
  let projectRoot: string;
  let cleoHome: string;
  let originalCleoHome: string | undefined;

  beforeEach(() => {
    projectRoot = initTempRepo();
    cleoHome = mkdtempSync(join(tmpdir(), 'cleo-home-'));
    originalCleoHome = process.env['CLEO_HOME'];
    // Route XDG worktree storage to the temp dir so we don't touch real state.
    process.env['CLEO_HOME'] = cleoHome;
  });

  afterEach(() => {
    if (originalCleoHome === undefined) {
      delete process.env['CLEO_HOME'];
    } else {
      process.env['CLEO_HOME'] = originalCleoHome;
    }
    rmSync(cleoHome, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('creates a new branch and returns reused=false on first spawn', async () => {
    const result = await createWorktree(projectRoot, { taskId: 'T9001', lockWorktree: false });

    expect(result.path).toBeTruthy();
    expect(result.branch).toBe('task/T9001');
    expect(result.reused).toBe(false);
    expect(existsSync(result.path)).toBe(true);
  });

  it('advertises strict protection and prepends the shim only when the caller installed it (T13522)', async () => {
    const none = await createWorktree(projectRoot, { taskId: 'T9101', lockWorktree: false });
    expect(none.envVars['CLEO_BRANCH_PROTECTION']).toBe('unavailable');
    expect(none.envVars['CLEO_SHIM_MARKER']).toBeUndefined();
    expect(Object.values(none.envVars).some((v) => v.includes('.cleo/bin/git-shim'))).toBe(false);
    expect(none.preamble).toContain('NOT enforced');

    const shimDir = join(projectRoot, '.cleo', 'bin', 'git-shim');
    const strict = await createWorktree(projectRoot, {
      taskId: 'T9102',
      lockWorktree: false,
      gitShim: { dir: shimDir, installed: true },
    });
    expect(strict.envVars['CLEO_BRANCH_PROTECTION']).toBe('strict');
    expect(Object.values(strict.envVars).some((v) => v.startsWith(shimDir))).toBe(true);

    const failed = await createWorktree(projectRoot, {
      taskId: 'T9103',
      lockWorktree: false,
      gitShim: { dir: shimDir, installed: false },
    });
    expect(failed.envVars['CLEO_BRANCH_PROTECTION']).toBe('unavailable');
  });

  it('T15505: a disposed path reprovisions at once; unregistered content there is refused and kept', async () => {
    // Disposed as `disposeWorktree` leaves it: directory gone, git entry pruned, task lock freed.
    const dispose = (path: string) => {
      rmSync(path, { recursive: true, force: true });
      execFileSync('git', ['worktree', 'prune'], { cwd: projectRoot, stdio: 'pipe' });
      releaseWorktreeTaskLock(computeProjectHash(projectRoot), 'T9004');
    };
    const first = await createWorktree(projectRoot, { taskId: 'T9004', lockWorktree: false });
    dispose(first.path);
    const again = await createWorktree(projectRoot, { taskId: 'T9004', lockWorktree: false });
    expect(again.path).toBe(first.path);
    expect(existsSync(join(again.path, '.git'))).toBe(true);

    // Genuine unregistered content at the path (what a late writer used to leave).
    dispose(again.path);
    mkdirSync(join(again.path, '.cleo'), { recursive: true });
    writeFileSync(join(again.path, '.cleo', 'merge-sweep.json'), '{}\n');
    await expect(
      createWorktree(projectRoot, { taskId: 'T9004', lockWorktree: false }),
    ).rejects.toMatchObject({ code: BRANCH_LOCK_ERROR_CODES.E_WORKTREE_INVALID });
    expect(readFileSync(join(again.path, '.cleo', 'merge-sweep.json'), 'utf-8')).toBe('{}\n');
  });

  it('reuses an existing task branch and returns reused=true', async () => {
    // Simulate a prior aborted spawn: create the branch but leave no worktree dir.
    execFileSync('git', ['branch', 'task/T9002', 'HEAD'], { cwd: projectRoot, stdio: 'pipe' });

    // At this point only the branch exists — no worktree directory.
    const result = await createWorktree(projectRoot, { taskId: 'T9002', lockWorktree: false });

    expect(result.branch).toBe('task/T9002');
    expect(result.reused).toBe(true);
    // Provisioning must not throw and the path must be populated.
    expect(result.path).toBeTruthy();
    expect(existsSync(result.path)).toBe(true);
  });

  it('throws E_DIRTY_BRANCH when task branch has orphan commits not reachable from HEAD (T1927)', async () => {
    // Simulate a T1878-style fixture branch with a commit that is NOT on main:
    // create a detached branch with an extra commit (orphan history).
    execFileSync('git', ['checkout', '-b', 'task/T9003'], { cwd: projectRoot, stdio: 'pipe' });
    writeFileSync(join(projectRoot, 'orphan.txt'), 'fixture garbage\n');
    execFileSync('git', ['add', 'orphan.txt'], { cwd: projectRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'fixture: orphan commit from T1878 test'], {
      cwd: projectRoot,
      stdio: 'pipe',
    });
    // Return to main so the orphan branch is just a branch ref, no worktree dir.
    execFileSync('git', ['checkout', 'main'], { cwd: projectRoot, stdio: 'pipe' });

    await expect(
      createWorktree(projectRoot, { taskId: 'T9003', lockWorktree: false }),
    ).rejects.toThrow(BRANCH_LOCK_ERROR_CODES.E_DIRTY_BRANCH);
  });

  it('deletes orphan branch and creates clean one when forceReset=true (T1927)', async () => {
    // Same setup as above — branch with orphan commit.
    execFileSync('git', ['checkout', '-b', 'task/T9004'], { cwd: projectRoot, stdio: 'pipe' });
    writeFileSync(join(projectRoot, 'garbage.txt'), 'should not survive\n');
    execFileSync('git', ['add', 'garbage.txt'], { cwd: projectRoot, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'fixture: orphan to be force-reset'], {
      cwd: projectRoot,
      stdio: 'pipe',
    });
    execFileSync('git', ['checkout', 'main'], { cwd: projectRoot, stdio: 'pipe' });

    const result = await createWorktree(projectRoot, {
      taskId: 'T9004',
      lockWorktree: false,
      forceReset: true,
    });

    expect(result.branch).toBe('task/T9004');
    expect(result.reused).toBe(false);
    expect(existsSync(result.path)).toBe(true);

    // Verify the orphan commit is NOT in the new branch.
    const log = execFileSync('git', ['log', '--format=%s', 'task/T9004'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(log).not.toContain('orphan to be force-reset');
  });
});
