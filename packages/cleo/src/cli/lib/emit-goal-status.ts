/**
 * The body of `cleo goal status`, shared by the command and the fast entry
 * (T15623). Apart from `goal-status-entry.ts` so the command does not pull the
 * entry's process setup into the main bundle's chunks.
 *
 * @task T15623
 */

/**
 * Read the goal status and print it: the body of `cleo goal status`, shared by
 * the command and `runGoalStatusFast` so both answer alike.
 *
 * @param task - Only goals serving this task.
 * @param onStoreRead - Told when a goal needs the task store.
 * @returns Resolves once the envelope is written (exit code set on failure).
 */
export async function emitGoalStatus(task?: string, onStoreRead?: () => void): Promise<void> {
  const [{ getProjectRoot, mayHaveGoals }, { goalStatus }, { cliError, cliOutput }] =
    await Promise.all([
      import('@cleocode/core/paths.js'),
      import('@cleocode/core/goal/status.js'),
      import('../renderers/index.js'),
    ]);
  const result = await goalStatus({
    projectRoot: getProjectRoot(),
    ...(task ? { taskId: task } : {}),
    ...(onStoreRead ? { onStoreRead } : {}),
  });
  if (!result.success) {
    cliError(result.error.message, result.error.code, { fix: result.error.fix });
    process.exitCode = result.error.exitCode ?? 1;
    return;
  }
  cliOutput(result.data, { command: 'goal status', operation: 'goal.status' });
  // T16589: a copy that died is made up here; it runs in its own process.
  const root = getProjectRoot();
  if (!mayHaveGoals(root)) return;
  const { copyChangedGoalsInBackground } = await import('@cleocode/core/goal/copy-stamp.js');
  await copyChangedGoalsInBackground(root);
}
