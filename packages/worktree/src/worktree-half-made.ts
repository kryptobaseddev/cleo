/**
 * A worktree whose `git worktree add` was cut off (T16743). Git locks it with
 * the reason "initializing" until the checkout is complete, so a kill leaves an
 * entry that is registered, on its branch, and not usable.
 *
 * @task T16743
 */

import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_GIT_TIMEOUT_MS, gitSync } from './git.js';

/** Error code for a worktree that is being made or was cut off. */
export const E_WORKTREE_HALF_MADE = 'E_WORKTREE_HALF_MADE';

/** Git's admin folder of the worktree at `path`, or `null` when its gitlink is not there yet. */
function adminDir(path: string): string | null {
  try {
    const link = /^gitdir: (.+)$/m.exec(readFileSync(join(path, '.git'), 'utf-8'))?.[1];
    return link === undefined ? null : resolve(path, link.trim());
  } catch {
    return null;
  }
}

/** Milliseconds since git began to make the worktree, or `null` when that cannot be read. */
function madeSinceMs(path: string): number | null {
  const admin = adminDir(path);
  if (admin === null) return null;
  try {
    return Date.now() - statSync(join(admin, 'locked')).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * The refusal for a half-made worktree: what it is, and how to finish or remove it.
 *
 * @param path - The worktree git has registered.
 * @param taskId - Its task.
 * @returns An error with `code`, `fix` and `alternatives`.
 */
export function halfMadeError(path: string, taskId: string): Error {
  return Object.assign(
    new Error(
      `${E_WORKTREE_HALF_MADE}: the worktree of ${taskId} at ${path} is not complete: it is being made ` +
        'right now, or its making was cut off. Nothing was changed.',
    ),
    {
      code: E_WORKTREE_HALF_MADE,
      fix: `cleo worktree create ${taskId} --finish`,
      alternatives: [
        { action: 'finish it', command: `cleo worktree create ${taskId} --finish` },
        { action: 'remove it', command: `git worktree remove -f -f '${path}'` },
      ],
    },
  );
}

/**
 * Complete the checkout of a half-made worktree and take git's lock away.
 * Refused while the `git worktree add` may still run: CLEO stops that command
 * after {@link DEFAULT_GIT_TIMEOUT_MS}.
 *
 * @param gitRoot - Repository root.
 * @param path - The worktree.
 * @param taskId - Its task.
 * @throws The {@link halfMadeError} when it may still be in the making or cannot be completed.
 */
export function finishHalfMadeWorktree(gitRoot: string, path: string, taskId: string): void {
  const age = madeSinceMs(path);
  if (age === null || age <= DEFAULT_GIT_TIMEOUT_MS) {
    const error = halfMadeError(path, taskId);
    error.message +=
      age === null
        ? ' It broke off too early to be finished: remove it, then create it again.'
        : ` It was begun ${Math.round(age / 1000)} s ago; try again after ${DEFAULT_GIT_TIMEOUT_MS / 1000} s.`;
    throw error;
  }
  try {
    gitSync(['reset', '--hard', '--quiet', 'HEAD'], path);
    gitSync(['worktree', 'unlock', path], gitRoot);
  } catch (err) {
    const error = halfMadeError(path, taskId);
    error.message += ` It could not be finished: ${err instanceof Error ? err.message : String(err)}`;
    throw error;
  }
}
