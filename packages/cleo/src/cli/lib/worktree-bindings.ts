/**
 * `cleo worktree list --bindings` (T15084): each worktree's path, branch and
 * task, with no disposal proof and no task store. The CLI entry runs it before
 * startup maintenance (it opens no store), so callers that only need a
 * checkout's task binding, such as the Orca launch hook, get it in a fraction
 * of the full listing's time.
 *
 * @task T15084
 */

/**
 * Emit the binding-only worktree read as a LAFS envelope:
 * `data.worktrees: WorktreeBinding[]`. A directory outside any project fails
 * with the project resolver's own error; a git failure with `E_GIT_FAILED`.
 *
 * @returns Resolves once the envelope is written (exit code set on failure).
 * @task T15084
 */
export async function emitWorktreeBindings(): Promise<void> {
  const [{ CleoError }, { getProjectRoot }, { listWorktreeBindings }, { cliError, cliOutput }] =
    await Promise.all([
      import('@cleocode/core/errors'),
      import('@cleocode/core/project-scope'),
      import('@cleocode/core/worktree/sentinel-index'),
      import('../renderers/index.js'),
    ]);
  try {
    const worktrees = listWorktreeBindings(getProjectRoot());
    cliOutput({ worktrees }, { command: 'worktree-list', operation: 'worktree.list' });
  } catch (err) {
    process.exitCode = err instanceof CleoError ? err.code : 1;
    cliError(
      err instanceof CleoError
        ? err.message
        : `Failed to enumerate worktrees: ${err instanceof Error ? err.message : String(err)}`,
      process.exitCode,
      err instanceof CleoError
        ? { fix: err.fix }
        : { name: 'E_GIT_FAILED', fix: 'Run `git worktree list --porcelain` to diagnose.' },
    );
  }
}
