/**
 * The body of `cleo goal status`, shared by the command and the fast entry
 * (T15623). Apart from `goal-status-entry.ts` so the command does not pull the
 * entry's process setup into the main bundle's chunks.
 *
 * @task T15623
 */

import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { GoalStatusReport } from '@cleocode/contracts';

/** What to say of a task id this project does not have: ids repeat, so it can be another one's (T16683). */
async function unknownHere(
  project: string,
  id: string,
  onStoreRead?: () => void,
): Promise<GoalStatusReport['unknownTask']> {
  if (!/^T\d+$/.test(id)) return undefined;
  // A read never makes the store of a project that has none.
  if (existsSync(join(project, '.cleo', 'cleo.db'))) {
    onStoreRead?.();
    const { getTaskAccessor } = await import('@cleocode/core/store/data-accessor');
    // Without a readable store nobody knows whether the task is here; the goals still are shown.
    const here = await getTaskAccessor(project)
      .then((accessor) => accessor.loadSingleTask(id))
      .then((row) => row !== null)
      .catch(() => true);
    if (here) return undefined;
  }
  const { projectsWithGoalFor } = await import('@cleocode/core/plan/context.js');
  const projects = await projectsWithGoalFor(project, id).catch(() => []);
  const where = projects.length > 0 ? `: ${projects.map((p) => p.project).join(', ')}` : '';
  return {
    note: `${id} is no task of this project. It may belong to another one${where || '; none on this computer has a goal for it'}.`,
    projects,
  };
}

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
  const unknownTask =
    task && result.data.goals.length === 0
      ? await unknownHere(project, task.toUpperCase(), onStoreRead)
      : undefined;
  const report = {
    ...result.data,
    ...(unknownTask && { unknownTask }),
    ...(filesMissing.length > 0 && { filesMissing }),
    ...(folders.length > 0 && { elsewhere: { folders, read: 'cleo goal status --open' } }),
  } satisfies GoalStatusReport;
  cliOutput(report, { command: 'goal status', operation: 'goal.status' });
  // T16589: a copy that died is made up here; it runs in its own process.
  if (!mayHaveGoals(root)) return;
  const { copyChangedGoalsInBackground } = await import('@cleocode/core/goal/copy-stamp.js');
  await copyChangedGoalsInBackground(root);
}
