/**
 * `cleo worktree create <task>` (T16743): the one command for a worktree made
 * by hand. It goes through the engine the spawn uses, so the worktree lies at
 * the one known place and is recorded with its task, maker, purpose and state;
 * a plain `git worktree add` puts it anywhere and records at best its caller.
 *
 * @task T16743
 */

import { existsSync } from 'node:fs';
import type {
  CreateTaskWorktreeOpts,
  CreateTaskWorktreeResult,
  EngineResult,
} from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { createWorktree, listRegisteredWorktrees } from '@cleocode/worktree';
import { resolveSpawnLockHolder } from '../spawn/worktree-lock-holder.js';
import { taskIdFromBranch, taskIdFromWorktreeDir } from './sentinel-index.js';

/**
 * Create the worktree and branch of a task, or name the one it has already.
 *
 * Dependencies are not installed: the result names the command. The worktree
 * gets no git lock, so it goes with its merged task like any finished one.
 *
 * @param opts - Project root, task, and optionally the base and the purpose.
 * @returns Path and branch, and whether this call created them; an error for an unknown task.
 * @example
 * ```ts
 * const r = await createTaskWorktree({ projectRoot, taskId: 'T16743', purpose: 'fix' });
 * if (r.success) console.log(r.data.path, r.data.created);
 * ```
 * @task T16743
 */
export async function createTaskWorktree(
  opts: CreateTaskWorktreeOpts,
): Promise<EngineResult<CreateTaskWorktreeResult>> {
  const { projectRoot, taskId } = opts;
  const { taskExists } = await import('../tasks/show.js');
  const known = await taskExists(projectRoot, taskId);
  if (!known.success) return known;
  if (!known.data.exists)
    // @sync-invariant none:input-shape no such task; nothing is written
    return engineError('E_NOT_FOUND', `No task ${taskId} in this project; nothing was created.`, {
      fix: `cleo find "${taskId}" --all`,
    });

  // Git's first entry is the primary checkout, which is nobody's task worktree.
  const existing = listRegisteredWorktrees(projectRoot)
    .slice(1)
    .find(
      (wt) =>
        existsSync(wt.path) &&
        ((wt.branch === null ? null : taskIdFromBranch(wt.branch)) ??
          taskIdFromWorktreeDir(wt.path)) === taskId,
    );
  if (existing !== undefined)
    return engineSuccess({
      taskId,
      path: existing.path,
      branch: existing.branch,
      created: false,
    });

  const made = await createWorktree(projectRoot, {
    taskId,
    holder: resolveSpawnLockHolder({
      sessionId: process.env['CLEO_SESSION_ID'] ?? null,
      agentId: process.env['CLEO_AGENT_ID'] ?? null,
    }),
    lockWorktree: false,
    skipInstall: true,
    ...(opts.baseRef !== undefined ? { baseRef: opts.baseRef } : {}),
    ...(opts.purpose !== undefined ? { purpose: opts.purpose } : {}),
  });
  return engineSuccess({
    taskId,
    path: made.path,
    branch: made.branch,
    created: true,
    baseRef: made.baseRef,
    ...(opts.purpose !== undefined ? { purpose: opts.purpose } : {}),
    ...(made.install?.command ? { installCommand: made.install.command } : {}),
  });
}
