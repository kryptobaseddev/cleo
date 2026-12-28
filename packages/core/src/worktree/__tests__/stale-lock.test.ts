/**
 * A merged worktree locked for a task that never closed (T15348), against a
 * real git repository, real lock files and the real process probe. Only the
 * task store and the worker records are stubbed.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TASKS = new Map<string, string>();
vi.mock('../../store/sqlite.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../store/sqlite.js')>()),
  getDb: vi.fn(async () => ({}) as never),
  getNativeTasksDb: vi.fn(
    () =>
      ({
        prepare: () => ({
          all: (...ids: string[]) =>
            ids.filter((id) => TASKS.has(id)).map((id) => ({ id, status: TASKS.get(id) })),
        }),
      }) as never,
  ),
}));
vi.mock('../../orchestrate/worker-records.js', () => ({ listWorkerRecords: vi.fn() }));

import { computeProjectHash, resolveWorktreeTaskLockPath } from '@cleocode/paths';
import { acquireWorktreeTaskLock } from '@cleocode/worktree';
import { listWorkerRecords } from '../../orchestrate/worker-records.js';
import { listTasksOpenAfterMerge, listWorktrees } from '../list.js';
import { pruneOrphanedWorktreesByStatus } from '../prune.js';

const DEAD_PID = 2_147_483_647;
const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...args], {
    cwd,
    encoding: 'utf-8',
  }).trim();

let base: string;
let repo: string;

function commit(cwd: string, name: string): void {
  writeFileSync(join(cwd, name), `${name}\n`);
  git(cwd, ['add', name]);
  git(cwd, ['commit', '-q', '-m', name]);
}

/** A worktree with one commit, merged as pull request `pr` and locked with `reason`. */
function mergedWorktree(
  id: string,
  pr: number | null,
  reason: string | null = `cleo-agent-${id}`,
): string {
  const path = join(base, 'wts', id);
  git(repo, ['worktree', 'add', '-q', '-b', `task/${id}`, path, 'main']);
  commit(path, `${id}.txt`);
  const subject = pr === null ? 'merge by hand' : `Merge pull request #${pr} from owner/task/${id}`;
  git(repo, ['merge', '-q', '--no-ff', '-m', subject, `task/${id}`]);
  if (reason !== null) git(repo, ['worktree', 'lock', '--reason', reason, path]);
  TASKS.set(id, 'pending');
  return path;
}

const lockFor = (taskId: string, pid: number) =>
  acquireWorktreeTaskLock({ projectHash: computeProjectHash(repo), taskId, holder: { pid } });

async function rows() {
  const listed = await listWorktrees({ projectRoot: repo });
  if (!listed.success) throw new Error(JSON.stringify(listed.error));
  return new Map(listed.data.worktrees.map((w) => [realpathSync(w.path), w]));
}

async function prune(dryRun = false) {
  const pruned = await pruneOrphanedWorktreesByStatus({
    projectRoot: repo,
    auditLogPath: join(base, 'audit.jsonl'),
    dryRun,
  });
  if (!pruned.success) throw new Error(JSON.stringify(pruned.error));
  return pruned.data;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'wt-stale-lock-')));
  repo = join(base, 'repo');
  mkdirSync(join(repo, '.cleo'), { recursive: true });
  writeFileSync(
    join(repo, '.cleo', 'project.json'),
    JSON.stringify({ schemaVersion: 1, id: 'stale-lock-project', name: 'own' }),
  );
  vi.stubEnv('CLEO_HOME', join(base, 'home'));
  vi.stubEnv('CLEO_ROOT', repo);
  vi.stubEnv('CLEO_DIR', join(repo, '.cleo'));
  vi.mocked(listWorkerRecords).mockResolvedValue([]);
  git(repo, ['init', '-q', '-b', 'main']);
  commit(repo, 'a.txt');
  TASKS.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe('a merged worktree locked for a task that never closed (T15348)', () => {
  it('names the pull request, task and lock age, and prune archives it and keeps the branch', async () => {
    const free = mergedWorktree('T1', 11);
    const dead = mergedWorktree('T2', 12);
    lockFor('T2', DEAD_PID);

    const listed = await rows();
    for (const [path, taskId, prNumber] of [
      [free, 'T1', 11],
      [dead, 'T2', 12],
    ] as const) {
      expect(listed.get(path)).toMatchObject({
        owningTaskStatus: 'pending',
        statusCategory: 'redundant',
        staleLock: { taskId, prNumber, lockAgeDays: 0 },
      });
    }

    const preview = await prune(true);
    expect(preview.outcomes.map((o) => o.staleLock?.prNumber).sort()).toEqual([11, 12]);
    expect(existsSync(free) && existsSync(dead)).toBe(true);

    const done = await prune();
    expect(done.prunedCount).toBe(2);
    expect(existsSync(free) || existsSync(dead)).toBe(false);
    for (const outcome of done.outcomes) {
      expect(outcome.branchDeleted).toBe(false);
      expect(git(repo, ['rev-parse', '--verify', outcome.branch])).toBeTruthy();
      const { archive } = outcome;
      expect(archive && existsSync(archive.receiptPath)).toBe(true);
      expect(git(repo, ['rev-parse', '--verify', archive?.archiveRef ?? ''])).toBe(
        archive?.archiveSha,
      );
    }
  });

  it('never releases a live, unreadable or manual lock, a claimed task or unproven merge', async () => {
    const live = mergedWorktree('T1', 11);
    lockFor('T1', process.pid);
    const unreadable = mergedWorktree('T2', 12);
    lockFor('T2', DEAD_PID);
    writeFileSync(resolveWorktreeTaskLockPath(computeProjectHash(repo), 'T2'), 'not json');
    const manual = mergedWorktree('T3', 13, 'mine, keep');
    const claimed = mergedWorktree('T4', 14);
    TASKS.set('T4', 'active');
    const noPr = mergedWorktree('T5', null);
    const movedOn = mergedWorktree('T6', 16);
    commit(movedOn, 'later.txt');
    const unlocked = mergedWorktree('T7', 17, null);

    const listed = await rows();
    const kept = [live, unreadable, manual, claimed, noPr, movedOn, unlocked];
    for (const path of kept) {
      expect(listed.get(path)?.staleLock, path).toBeUndefined();
      expect(listed.get(path)?.statusCategory, path).toBe('active');
    }
    expect((await prune()).outcomes).toEqual([]);
    for (const path of kept) expect(existsSync(path), path).toBe(true);
  });

  it('reports but keeps one with unsaved files or an open worker record', async () => {
    const dirty = mergedWorktree('T1', 11);
    writeFileSync(join(dirty, 'unsaved.txt'), 'only here');
    const listed = (await rows()).get(dirty);
    expect(listed).toMatchObject({ staleLock: { prNumber: 11 }, statusCategory: 'keep' });

    rmSync(join(dirty, 'unsaved.txt'));
    vi.mocked(listWorkerRecords).mockRejectedValue(new Error('store unreadable'));
    const [outcome] = (await prune()).outcomes;
    expect(outcome).toMatchObject({ pruned: false, staleLock: { prNumber: 11 } });
    expect(outcome?.error).toContain('worker record probe unavailable');
    expect(existsSync(dirty)).toBe(true);
  });

  it('names each task still pending after its pull requests merged, with or without a worktree', async () => {
    const path = mergedWorktree('T1', 11);
    commit(path, 'second.txt');
    git(repo, ['merge', '-q', '--no-ff', '-m', 'Merge pull request #21 from o/task/T1', 'task/T1']);
    git(repo, ['worktree', 'remove', '-f', '-f', path]);
    mergedWorktree('T2', 12);
    TASKS.set('T2', 'done');

    const open = await listTasksOpenAfterMerge(repo);
    expect(open).toMatchObject({ success: true, data: [{ taskId: 'T1', prNumbers: [21, 11] }] });
  });
});
