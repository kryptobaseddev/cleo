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
 * The `worktree list` flags that classify worktrees, which the binding-only
 * read cannot honour (it classifies nothing).
 *
 * @task T15084
 */
export const BINDINGS_CONFLICTING_FLAGS = ['--status', '--days'] as const;

/**
 * The classification flags present in a raw argv (`--status x` or `--status=x`).
 *
 * @param argv - Raw CLI arguments after the binary name.
 * @returns The conflicting flags named, in {@link BINDINGS_CONFLICTING_FLAGS} order.
 * @task T15084
 */
export function bindingsConflicts(argv: readonly string[]): string[] {
  return BINDINGS_CONFLICTING_FLAGS.filter((flag) =>
    argv.some((arg) => arg === flag || arg.startsWith(`${flag}=`)),
  );
}

/**
 * Emit the binding-only worktree read as a LAFS envelope:
 * `data.worktrees: WorktreeBinding[]`. A directory outside any project fails
 * with the project resolver's own error; a git failure with `E_GIT_FAILED`;
 * a classification flag alongside `--bindings` with `E_VALIDATION`.
 *
 * @param conflicts - Classification flags the caller was given (see {@link bindingsConflicts}).
 * @returns Resolves once the envelope is written (exit code set on failure).
 * @task T15084
 */
export async function emitWorktreeBindings(conflicts: readonly string[] = []): Promise<void> {
  const [{ CleoError }, { getProjectRoot }, { listWorktreeBindings }, { cliError, cliOutput }] =
    await Promise.all([
      import('@cleocode/core/errors'),
      import('@cleocode/core/project-scope'),
      import('@cleocode/core/worktree/sentinel-index'),
      import('../renderers/index.js'),
    ]);
  if (conflicts.length > 0) {
    // ExitCode.VALIDATION_ERROR; a literal keeps the contracts module off this path.
    process.exitCode = 6;
    cliError(`--bindings classifies nothing, so it cannot apply ${conflicts.join(' or ')}`, 6, {
      name: 'E_VALIDATION',
      fix: 'Drop --bindings to filter or classify: cleo worktree list --status redundant --days 14',
    });
    return;
  }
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
