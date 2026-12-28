/**
 * A merged worktree still locked for a task that never closed (T15348).
 *
 * Its pull request merged, but the task stayed pending (a `Refs:`-only PR, a
 * folded task, a missed sweep), so the open task kept the checkout `active`
 * forever. These helpers name such a worktree and prove its lock holder gone.
 *
 * @module
 * @task T15348
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DisposeWorktreeOptions, WorktreeInfo, WorktreeStaleLock } from '@cleocode/contracts';
import {
  boundedExecOptions,
  computeProjectHash,
  resolveWorktreeTaskLockPath,
} from '@cleocode/paths';
import { worktreeReaperInUseProbe } from './in-use-probe.js';

/** One pull request merged into the default branch, read from its merge commit. */
export interface MergedPullRequest {
  /** The pull request number. */
  prNumber: number;
  /** The head commit that was merged. */
  head: string;
  /** The head branch, without its owner. */
  branch: string;
}

/**
 * The pull requests merged into `mainBranch`, newest first, from the merge
 * commits on its first-parent line. Local git only. A squash merge has no
 * merge commit and is not listed.
 *
 * @param projectRoot - Project root for the git invocation.
 * @param mainBranch - The default branch.
 * @returns The merged pull requests, or `[]` when git cannot answer.
 */
export function readMergedPullRequests(
  projectRoot: string,
  mainBranch: string,
): MergedPullRequest[] {
  let out: string;
  try {
    out = execFileSync(
      'git',
      ['log', '--first-parent', '--merges', '--format=%P%x09%s', mainBranch, '--'],
      boundedExecOptions({
        cwd: projectRoot,
        encoding: 'utf-8',
        timeout: 60_000,
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch {
    return [];
  }
  return out.split('\n').flatMap((line) => {
    const match = /^\S+ (\S+)\tMerge pull request #(\d+) from [^/\s]+\/(\S+)$/.exec(line);
    return match?.[1] && match[2] && match[3]
      ? [{ prNumber: Number(match[2]), head: match[1], branch: match[3] }]
      : [];
  });
}

/**
 * When CLEO locked this worktree for this task, or `null` when git's lock is
 * not CLEO's own (`cleo-agent-<taskId>`, written at spawn). A lock someone set
 * by hand is never CLEO's to release.
 */
function cleoLockedAt(worktreePath: string, taskId: string): Date | null {
  try {
    const gitDir = /^gitdir: (.+)$/m.exec(readFileSync(join(worktreePath, '.git'), 'utf-8'))?.[1];
    if (!gitDir) return null;
    const lock = join(resolve(worktreePath, gitDir.trim()), 'locked');
    return readFileSync(lock, 'utf-8').trim() === `cleo-agent-${taskId}`
      ? statSync(lock).mtime
      : null;
  } catch {
    return null;
  }
}

/**
 * The stale lock of a listed worktree, or `undefined`: its exact HEAD was
 * merged by a pull request, its task is still pending (a live claim reads as
 * active), git's lock is CLEO's, and the task lock's holder is gone.
 *
 * @param projectRoot - Owning project.
 * @param worktree - The listed worktree and its HEAD.
 * @param merged - {@link readMergedPullRequests}, read once per listing.
 * @returns The pull request, task and lock age, or `undefined`.
 */
export async function findStaleLock(
  projectRoot: string,
  worktree: Pick<WorktreeInfo, 'path' | 'taskId' | 'isLocked' | 'isMerged' | 'owningTaskStatus'> & {
    head: string | null;
  },
  merged: () => readonly MergedPullRequest[],
): Promise<WorktreeStaleLock | undefined> {
  const { taskId, head } = worktree;
  if (taskId === null || head === null || worktree.owningTaskStatus !== 'pending') return undefined;
  if (!worktree.isLocked || !worktree.isMerged) return undefined;
  const lockedAt = cleoLockedAt(worktree.path, taskId);
  const pr = lockedAt && merged().find((candidate) => candidate.head === head);
  if (!lockedAt || !pr || (await taskLockHolder(projectRoot, taskId)).live) return undefined;
  return {
    taskId,
    prNumber: pr.prNumber,
    lockedAt: lockedAt.toISOString(),
    lockAgeDays: Math.max(0, Math.floor((Date.now() - lockedAt.getTime()) / 86_400_000)),
  };
}

/**
 * The in-use probe for a stale-locked worktree: the holder is judged again,
 * then worker records, session leases and open processes, as for the reaper.
 * A lock taken after that judgement keeps the worktree too.
 *
 * @param projectRoot - Owning project.
 * @param taskId - The worktree's task.
 * @param worktreePath - The worktree.
 * @returns The probe for {@link DisposeWorktreeOptions.inUse}.
 */
export async function staleLockInUseProbe(
  projectRoot: string,
  taskId: string,
  worktreePath: string,
): Promise<NonNullable<DisposeWorktreeOptions['inUse']>> {
  const holder = await taskLockHolder(projectRoot, taskId);
  if (holder.live) return () => 'task lock held';
  const { readWorktreeTaskLock } = await import('@cleocode/worktree');
  const others = await worktreeReaperInUseProbe(projectRoot, taskId, worktreePath);
  const hash = computeProjectHash(projectRoot);
  return () =>
    (readWorktreeTaskLock(hash, taskId)?.token ?? null) === holder.token
      ? others()
      : 'task lock held';
}

/** Whether the task lock's holder must be treated as live; an unreadable lock counts as live. */
async function taskLockHolder(
  projectRoot: string,
  taskId: string,
): Promise<{ live: boolean; token: string | null }> {
  const {
    assessWorktreeLockHolder,
    probeProcess,
    readStableDeviceId,
    readWorktreeTaskLock,
    resolveWorktreeLockTtlMs,
  } = await import('@cleocode/worktree');
  const hash = computeProjectHash(projectRoot);
  const record = readWorktreeTaskLock(hash, taskId);
  if (record === null) {
    return { live: existsSync(resolveWorktreeTaskLockPath(hash, taskId)), token: null };
  }
  const { resolveLockSessionProbe } = await import('../spawn/worktree-lock-holder.js');
  const { live } = assessWorktreeLockHolder(record, {
    ttlMs: resolveWorktreeLockTtlMs(),
    now: Date.now(),
    probe: probeProcess,
    deviceId: readStableDeviceId(),
    sessionProbe: await resolveLockSessionProbe(projectRoot, taskId),
  });
  return { live, token: record.token };
}
