/**
 * Saved gate (T14776 AC2 + AC3).
 *
 * - AC2: unclaim and complete refuse a task whose worktree holds commits no remote has
 *   or tracked files with uncommitted changes; `--abandon-local` needs a reason and
 *   is audited; no origin remote means no gate; squash-landed work counts as saved.
 * - AC3: a lease-expiry lock release keeps the lock of a worktree with unsaved work and
 *   audits `lock-kept-unsaved`; a clean worktree's lock is released as before.
 *
 * Real git repos (bare origin + clone + task worktree) under a temp dir.
 *
 * @task T14776
 */

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeProjectHash } from '@cleocode/paths';
import { acquireWorktreeTaskLock, readWorktreeTaskLock } from '@cleocode/worktree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { releaseSessionWorktreeLocks } from '../../spawn/worktree-lock-holder.js';
import { E_UNSAVED_WORK, findUnsavedTaskWork, requireSavedTaskWork } from '../unsaved-gate.js';

const TASK = 'T900';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

let dir: string;
let project: string;
let wt: string;

async function commitFile(cwd: string, name: string, body: string, msg: string): Promise<void> {
  await writeFile(join(cwd, name), body);
  git(cwd, 'add', name);
  git(cwd, 'commit', '-q', '-m', msg);
}

async function auditLines(): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await readFile(join(project, '.cleo/audit/worktree-lifecycle.jsonl'), 'utf-8');
    return raw
      .trim()
      .split(String.fromCharCode(10))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cleo-saved-gate-'));
  vi.stubEnv('CLEO_HOME', join(dir, 'home'));
  const origin = join(dir, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  project = join(dir, 'project');
  execFileSync('git', ['clone', '-q', origin, project], { stdio: 'ignore' });
  git(project, 'checkout', '-q', '-b', 'main');
  await commitFile(project, 'a.txt', 'one', 'init');
  git(project, 'push', '-q', '-u', 'origin', 'main');
  git(project, 'remote', 'set-head', 'origin', 'main');
  wt = join(dir, 'wt', TASK);
  git(project, 'worktree', 'add', '-q', '-b', 'task/' + TASK, wt);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe('saved gate: findUnsavedTaskWork / requireSavedTaskWork (T14776 AC2)', () => {
  it('a fresh worktree with nothing new is saved', () => {
    expect(findUnsavedTaskWork(project, TASK)).toBeNull();
    expect(() => requireSavedTaskWork(project, TASK, 'complete')).not.toThrow();
  });

  it('refuses an unpushed commit with E_UNSAVED_WORK and a publish / abandon fix', async () => {
    await commitFile(wt, 'b.txt', 'two', 'work');
    const found = findUnsavedTaskWork(project, TASK);
    expect(found?.path).toBe(wt);
    let err: unknown;
    try {
      requireSavedTaskWork(project, TASK, 'unclaim');
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    const e = err as { codeName?: string; fix?: string; message: string };
    expect(e.codeName ?? e.message).toContain(E_UNSAVED_WORK);
    expect(e.fix).toContain('--abandon-local');
  });

  it('a pushed branch is saved', async () => {
    await commitFile(wt, 'b.txt', 'two', 'work');
    git(wt, 'push', '-q', '-u', 'origin', 'task/' + TASK);
    expect(findUnsavedTaskWork(project, TASK)).toBeNull();
  });

  it('refuses uncommitted changes to tracked files, ignores untracked files', async () => {
    await writeFile(join(wt, 'scratch.log'), 'x');
    expect(findUnsavedTaskWork(project, TASK)).toBeNull();
    await writeFile(join(wt, 'a.txt'), 'edited');
    expect(findUnsavedTaskWork(project, TASK)?.reasons.join(' ')).toContain('uncommitted');
  });

  it('squash-merged work (same content on origin/main) counts as saved', async () => {
    await commitFile(wt, 'b.txt', 'two', 'work');
    await commitFile(project, 'b.txt', 'two', 'squash of work');
    git(project, 'push', '-q', 'origin', 'main');
    expect(findUnsavedTaskWork(project, TASK)).toBeNull();
  });

  it('no origin remote: nothing to push to, so no gate (AC4)', async () => {
    await commitFile(wt, 'b.txt', 'two', 'work');
    git(project, 'remote', 'remove', 'origin');
    expect(findUnsavedTaskWork(project, TASK)).toBeNull();
  });

  it('--abandon-local needs a real reason, then passes and is audited', async () => {
    await commitFile(wt, 'b.txt', 'two', 'work');
    expect(() => requireSavedTaskWork(project, TASK, 'complete', { abandon: true })).toThrow();
    expect(() =>
      requireSavedTaskWork(project, TASK, 'complete', { abandon: true, reason: 'nah' }),
    ).toThrow();
    expect(await auditLines()).toEqual([]);
    expect(() =>
      requireSavedTaskWork(project, TASK, 'complete', {
        abandon: true,
        reason: 'spike only, superseded by T901',
      }),
    ).not.toThrow();
    const audit = await auditLines();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'abandon-local', taskId: TASK, target: wt });
    expect(String(audit[0]?.['reason'])).toContain('spike only, superseded by T901');
  });
});

describe('saved gate: lease expiry keeps the lock of unsaved work (T14776 AC3)', () => {
  const keepUnsaved = (taskId: string) => findUnsavedTaskWork(project, taskId);

  it('keeps the lock of a dirty worktree and audits lock-kept-unsaved', async () => {
    const hash = computeProjectHash(project);
    acquireWorktreeTaskLock({ projectHash: hash, taskId: TASK, holder: { sessionId: 'ses_gone' } });
    await commitFile(wt, 'b.txt', 'two', 'work');
    expect(releaseSessionWorktreeLocks(project, 'ses_gone', { keepUnsaved })).toEqual([]);
    expect(readWorktreeTaskLock(hash, TASK)?.sessionId).toBe('ses_gone');
    const audit = await auditLines();
    expect(audit.at(-1)).toMatchObject({ action: 'lock-kept-unsaved', taskId: TASK, target: wt });
  });

  it('releases the lock of a saved worktree as before', async () => {
    const hash = computeProjectHash(project);
    acquireWorktreeTaskLock({ projectHash: hash, taskId: TASK, holder: { sessionId: 'ses_gone' } });
    expect(releaseSessionWorktreeLocks(project, 'ses_gone', { keepUnsaved })).toEqual([TASK]);
    expect(readWorktreeTaskLock(hash, TASK)).toBeNull();
    expect((await auditLines()).at(-1)).toMatchObject({ action: 'lock-release', taskId: TASK });
  });

  it('fails closed: a saved-state check that throws keeps the lock', () => {
    const hash = computeProjectHash(project);
    acquireWorktreeTaskLock({ projectHash: hash, taskId: TASK, holder: { sessionId: 'ses_gone' } });
    const broken = (): never => {
      throw new Error('git exploded');
    };
    expect(releaseSessionWorktreeLocks(project, 'ses_gone', { keepUnsaved: broken })).toEqual([]);
    expect(readWorktreeTaskLock(hash, TASK)?.sessionId).toBe('ses_gone');
  });

  it('session end without keepUnsaved still releases everything (unchanged)', async () => {
    const hash = computeProjectHash(project);
    acquireWorktreeTaskLock({ projectHash: hash, taskId: TASK, holder: { sessionId: 'ses_gone' } });
    await commitFile(wt, 'b.txt', 'two', 'work');
    expect(releaseSessionWorktreeLocks(project, 'ses_gone')).toEqual([TASK]);
  });
});
