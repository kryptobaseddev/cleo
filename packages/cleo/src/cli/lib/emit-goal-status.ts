/**
 * The body of `cleo goal status`, shared by the command and the fast entry
 * (T15623). Apart from `goal-status-entry.ts` so the command does not pull the
 * entry's process setup into the main bundle's chunks.
 *
 * @task T15623
 */

import { realpathSync } from 'node:fs';
import type { GoalStatusReport } from '@cleocode/contracts';

/**
 * Read the goal status and print it: the body of `cleo goal status`, shared by
 * the command and `runGoalStatusFast` so both answer alike.
 *
 * @param task - Only goals serving this task.
 * @param onStoreRead - Told when a goal needs the task store.
 * @returns Resolves once the envelope is written (exit code set on failure).
 */
export async function emitGoalStatus(task?: string, onStoreRead?: () => void): Promise<void> {
  const [
    { getProjectRoot, goalCheckouts, mayHaveGoals },
    { callerCheckout },
    { goalStatus },
    { cliError, cliOutput },
  ] = await Promise.all([
    import('@cleocode/core/paths.js'),
    import('@cleocode/core/project-scope'),
    import('@cleocode/core/goal/status.js'),
    import('../renderers/index.js'),
  ]);
  // T16656: a worktree with goals of its own shows those.
  const project = getProjectRoot();
  const here = callerCheckout(project);
  const withGoals = goalCheckouts(project);
  const root = withGoals.includes(here) ? here : project;
  const result = await goalStatus({
    projectRoot: root,
    ...(task ? { taskId: task } : {}),
    ...(onStoreRead ? { onStoreRead } : {}),
  });
  if (!result.success) {
    cliError(result.error.message, result.error.code, { fix: result.error.fix });
    process.exitCode = result.error.exitCode ?? 1;
    return;
  }
  const folders = withGoals.filter((dir) => dir !== realpathSync(root));
  // The runtime cannot know a goal whose folder is gone. Only then the store is opened.
  const { hasLostFolder } = await import('@cleocode/core/goal/copy-stamp.js');
  let filesMissing: GoalStatusReport['filesMissing'] = [];
  if (!task && hasLostFolder(root)) {
    onStoreRead?.();
    const { listOpenGoals } = await import('@cleocode/core/goal/current.js');
    filesMissing = (await listOpenGoals(root)).flatMap(({ goal, status, folder, continue: go }) =>
      status === 'files-missing' ? [{ goal, folder, ...(go && { continue: go }) }] : [],
    );
  }
  const report = {
    ...result.data,
    ...(filesMissing.length > 0 && { filesMissing }),
    ...(folders.length > 0 && { elsewhere: { folders, read: 'cleo goal status --open' } }),
  } satisfies GoalStatusReport;
  cliOutput(report, { command: 'goal status', operation: 'goal.status' });
  // T16589: a copy that died is made up here; it runs in its own process.
  if (!mayHaveGoals(root)) return;
  const { copyChangedGoalsInBackground } = await import('@cleocode/core/goal/copy-stamp.js');
  await copyChangedGoalsInBackground(root);
}
