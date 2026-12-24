/**
 * `cleo goal status` without the CLI bootstrap (T15623).
 *
 * `bin/cleo.js` imports this module directly for `cleo goal status`, as it
 * does `hook-entry.ts` for hooks: the read takes under a millisecond, and the
 * heap-cap re-exec, startup maintenance and project encounter around it took
 * ~300 ms and opened a store. Only the plain form (`--json`, `--task <id>`) is
 * answered here; every other flag, and any error before output, goes to the
 * full CLI, which prints what it always printed.
 *
 * No store is opened unless a goal's `cleo:` block needs a task lookup; then
 * the CLI's own teardown runs once the answer is out. Keep core imports lazy.
 *
 * @task T15623
 * @epic T15057
 */

import { enforceNodeVersion } from '@cleocode/paths';
import { releaseCliThreadpoolEnv } from './lib/cli-threadpool-env.js';
import { installModuleResolveFastPath } from './module-resolve-fast-path.js';

/**
 * Read the goal status and print it: the body of `cleo goal status`, shared by
 * the command and {@link runGoalStatusFast} so both answer alike.
 *
 * @param task - Only goals serving this task.
 * @param onStoreRead - Told when a goal needs the task store.
 * @returns Resolves once the envelope is written (exit code set on failure).
 */
export async function emitGoalStatus(task?: string, onStoreRead?: () => void): Promise<void> {
  const [{ getProjectRoot }, { goalStatus }, { cliError, cliOutput }] = await Promise.all([
    import('@cleocode/core/paths.js'),
    import('@cleocode/core/goal/status.js'),
    import('./renderers/index.js'),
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
}

/**
 * The `--task` filter of a plain `goal status` call, or `null` when the
 * arguments need the full CLI.
 *
 * @param args - Arguments after `goal status`.
 * @returns The filter (`{}` without one), or `null`.
 */
export function plainStatusArgs(args: readonly string[]): { readonly task?: string } | null {
  let task: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--json') continue;
    const value = arg === '--task' ? args[++i] : arg.match(/^--task=(.*)$/)?.[1];
    if (!value || value.startsWith('-') || task !== undefined) return null;
    task = value;
  }
  return task === undefined ? {} : { task };
}

/**
 * Answer `cleo goal status` in this process.
 *
 * @param args - Arguments after `goal status`.
 * @returns `false` when nothing was printed and the full CLI must run instead.
 */
export async function runGoalStatusFast(args: readonly string[]): Promise<boolean> {
  const plain = plainStatusArgs(args);
  if (plain === null) return false;
  enforceNodeVersion();
  releaseCliThreadpoolEnv();
  installModuleResolveFastPath();
  let storeRead = false;
  try {
    const [{ runWithWorktreeScopeFromEnv }, { WarningCollector, withWarningCollector }] =
      await Promise.all([import('@cleocode/core/paths.js'), import('@cleocode/lafs/envelope')]);
    await runWithWorktreeScopeFromEnv(() =>
      withWarningCollector(new WarningCollector(), () =>
        emitGoalStatus(plain.task, () => {
          storeRead = true;
        }),
      ),
    );
  } catch {
    // Outside a project, a moved project, a failed load: the full CLI words it.
    return false;
  }
  if (storeRead) {
    const { exitPath } = await import('./lib/exit-path.js');
    const { armExitBackstop, formatShutdownOutcomes, shutdownCliRuntime } = await exitPath();
    const diagnostics = formatShutdownOutcomes(await shutdownCliRuntime());
    if (diagnostics) process.stderr.write(diagnostics);
    armExitBackstop();
  }
  return true;
}
