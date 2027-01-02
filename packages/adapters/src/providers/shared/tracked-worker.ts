/**
 * Make the end of a detached worker CLI observable (T16366).
 *
 * A worker outlives the `cleo` call that started it, so nobody waits for its exit code. On POSIX a
 * small shell stays around the CLI and reports its end to the worker record; on Windows, and when
 * the whole process group is killed, CLEO's sweep sees that the reported pid is gone.
 *
 * @task T16366
 */

import type { AgentSuiteOwnership, SpawnContext } from '@cleocode/contracts';
import { killProcessGroup } from '@cleocode/core/resources/safe-signal';
import { findOnPath } from '@cleocode/paths';

/** Runs the CLI (`$@`), then reports its end for the instance id in `$0`; keeps its exit code. */
const REPORT_EXIT =
  'code=0; "$@" || code=$?; if [ "$code" -eq 0 ]; then set --; else set -- --status failed; fi; cleo orchestrate worker-exit --instance "$0" "$@" </dev/null >/dev/null 2>&1; exit "$code"';

/**
 * Instance id CLEO pre-assigned to a tracked worker (`options.workerInstanceId`), when it is
 * shell-safe.
 *
 * @param options - Spawn context options.
 * @returns The id, or undefined when the spawn is not tracked.
 */
export function trackedWorkerInstanceId(options: SpawnContext['options']): string | undefined {
  const id = options?.workerInstanceId;
  return typeof id === 'string' && /^[A-Za-z0-9-]+$/.test(id) ? id : undefined;
}

/**
 * The string-valued entries of `options.env`: the worker's own session and agent id.
 *
 * @param options - Spawn context options.
 * @returns The environment overrides for the worker.
 */
export function envStrings(options: SpawnContext['options']): Record<string, string> {
  const env = options?.env;
  const out: Record<string, string> = {};
  if (typeof env !== 'object' || env === null) return out;
  for (const [key, value] of Object.entries(env)) if (typeof value === 'string') out[key] = value;
  return out;
}

/**
 * The command line of a worker CLI, wrapped so that its end is reported.
 *
 * @param command - CLI name or path.
 * @param args - Its arguments, passed on unchanged.
 * @param instanceId - Pre-assigned instance id; without one nothing is wrapped.
 * @param env - The worker's environment, whose PATH must find the CLI: a missing CLI must still
 *   fail the start instead of ending inside the shell.
 * @returns The command and arguments to start.
 * @example
 * ```ts
 * const run = trackedWorkerCommand('codex', ['--full-auto', file], trackedId, workerEnv);
 * const child = spawnCli(run.command, run.args, { detached: true, env: workerEnv });
 * ```
 */
export function trackedWorkerCommand(
  command: string,
  args: readonly string[],
  instanceId: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): { command: string; args: string[] } {
  if (!instanceId || process.platform === 'win32' || findOnPath(command, { env }) === null)
    return { command, args: [...args] };
  return { command: '/bin/sh', args: ['-c', REPORT_EXIT, instanceId, command, ...args] };
}

/**
 * Containment handle of a worker started with `detached: true`: it leads its own process group.
 *
 * @param pid - Pid of the started process.
 * @returns The handle for the worker record and the lane lease.
 */
export function detachedOwnership(pid: number): AgentSuiteOwnership {
  return { mode: 'pgid', pid, pgid: pid };
}

/**
 * Ask a detached worker to end: its whole group, since the CLI can run below the reporting shell.
 *
 * @param pid - Pid of the started process.
 */
export function endDetachedWorker(pid: number): void {
  try {
    if (process.platform === 'win32') process.kill(pid, 'SIGTERM');
    else killProcessGroup(pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
}
