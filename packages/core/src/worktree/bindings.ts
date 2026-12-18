/**
 * The binding-only worktree read (T15084): each registered checkout's path,
 * branch and task, and nothing else. No disposal proof, task store or git
 * history: one `git worktree list --porcelain` and the sentinel index, so a
 * caller that only needs to know which task a checkout belongs to (the Orca
 * launch hook) never waits on {@link listWorktrees}' classification.
 *
 * Kept free of the store and of `@cleocode/worktree`'s disposal engine so
 * `cleo worktree list --bindings` loads only this module.
 *
 * @task T15084
 */

import type { WorktreeBinding } from '@cleocode/contracts';
import { readWorktreePorcelain } from '@cleocode/worktree/worktree-locate.js';
import { readSentinelIndex, taskIdFromBranch, taskIdFromWorktreeDir } from './sentinel-index.js';

/**
 * One row of porcelain output from `git worktree list --porcelain`.
 *
 * @internal
 */
export interface PorcelainEntry {
  path: string;
  branch: string;
  locked: boolean;
  /** The worktree's own HEAD commit, or null when git did not report one (T14236). */
  head: string | null;
}

/**
 * The worktrees git has registered for `projectRoot`, read through the
 * `@cleocode/worktree` facade's light locate subpath (T10866). A detached
 * worktree reports branch `'HEAD'` so downstream filters see something
 * deterministic (detached worktrees yield `taskId=null`); a bare repository
 * entry is skipped.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns One row per registered worktree.
 * @throws Error when git cannot list the worktrees.
 */
export function enumerateWorktrees(projectRoot: string): PorcelainEntry[] {
  return readWorktreePorcelain(projectRoot)
    .filter((entry) => entry.bare !== true)
    .map((entry) => ({
      path: entry.path,
      branch: entry.branch ?? 'HEAD',
      locked: entry.locked,
      head: entry.head ?? null,
    }));
}

/**
 * The task a worktree names: its branch, else its directory (T14236).
 *
 * @param branch - The checked-out branch (`'HEAD'` when detached).
 * @param path - The worktree directory.
 * @returns The task ID, or null when neither names one.
 */
export function worktreeTaskId(branch: string, path: string): string | null {
  return taskIdFromBranch(branch) ?? taskIdFromWorktreeDir(path);
}

/**
 * Every worktree's binding, in {@link listWorktrees}' order and with its
 * values: git's registered worktrees, then sentinel-index entries git does
 * not list (T9804). The task adopt recorded for a path wins over the one its
 * branch or directory names (T14165).
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns Path, branch and task of each worktree.
 * @throws Error when git cannot list the worktrees.
 * @task T15084
 */
export function listWorktreeBindings(projectRoot: string): WorktreeBinding[] {
  const sentinel = readSentinelIndex(projectRoot);
  const adopted = new Map(sentinel.map((entry) => [entry.path, entry]));
  const rows: WorktreeBinding[] = enumerateWorktrees(projectRoot).map((entry) => ({
    path: entry.path,
    branch: entry.branch,
    taskId: adopted.get(entry.path)?.taskId ?? worktreeTaskId(entry.branch, entry.path),
  }));
  const listed = new Set(rows.map((row) => row.path));
  for (const entry of sentinel) {
    if (listed.has(entry.path)) continue;
    rows.push({
      path: entry.path,
      branch: entry.branch,
      taskId: entry.taskId ?? worktreeTaskId(entry.branch, entry.path),
    });
  }
  return rows;
}
