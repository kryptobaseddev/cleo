/**
 * One close gate for `cleo done` / `cleo complete` (T14776 + T14875): the single call at
 * the top of `completeTaskStrict`.
 *
 * 1. Saved gate (T14776): the task worktree holds no commits a remote lacks and no
 *    uncommitted tracked changes, unless `--abandon-local --reason` (audited).
 * 2. Pushed-and-PR gate (T14875): the task branch is pushed and held by an open or merged
 *    PR. `--abandon-local` waives the "unpushed" verdict only: the local work is
 *    declared disposable, but a pushed branch with no PR still refuses.
 *
 * @task T14776
 * @task T14875
 */
import { CleoError } from '../errors.js';
import { requireSavedTaskWork } from '../worktree/unsaved-gate.js';
import { type PushedPrGateOpts, requirePushedWithPr } from './pushed-pr-gate.js';

/** The caller's override and test seams. */
export interface CloseGateOptions {
  /** `--abandon-local`. */
  abandonLocal?: boolean;
  /** `--reason` for the abandon (10+ characters, audited). */
  abandonReason?: string;
  /** git/gh seams for the pushed-and-PR gate (tests). */
  pushedPr?: PushedPrGateOpts;
}

/**
 * Refuse closing a task whose work is unsaved or not held by a PR.
 *
 * @param projectRoot - The project.
 * @param taskId - The task being closed.
 * @param opts - The abandon override and seams.
 * @throws {CleoError} `E_UNSAVED_WORK`, `E_TASK_UNPUSHED`, `E_TASK_NO_PR` or `E_TASK_PR_UNKNOWN`.
 */
export function requireTaskWorkSaved(
  projectRoot: string,
  taskId: string,
  opts: CloseGateOptions = {},
): void {
  const abandon = opts.abandonLocal === true;
  requireSavedTaskWork(projectRoot, taskId, 'complete', {
    abandon,
    ...(opts.abandonReason !== undefined ? { reason: opts.abandonReason } : {}),
  });
  try {
    requirePushedWithPr(projectRoot, taskId, opts.pushedPr);
  } catch (err) {
    if (abandon && err instanceof CleoError && err.codeName === 'E_TASK_UNPUSHED') return;
    throw err;
  }
}
