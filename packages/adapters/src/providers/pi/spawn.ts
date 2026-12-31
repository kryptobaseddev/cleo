/**
 * Pi Spawn Provider
 *
 * Implements AdapterSpawnProvider for Pi coding agent CLI.
 *
 * Uses the `pi` CLI (or the path from `PI_CLI_PATH` env var) to spawn
 * subagent processes with prompts written to temporary files. Processes
 * run detached and are tracked by PID for listing and termination.
 *
 * Pi detection: `PI_CLI_PATH` env var or a PATH search for `pi`.
 *
 * @task T553
 */

import type { SpawnOptions } from 'node:child_process';
import type { AdapterSpawnProvider, SpawnContext, SpawnResult } from '@cleocode/contracts';
import { getErrorMessage } from '@cleocode/contracts';
import { findOnPath } from '@cleocode/paths';
import { spawnCli } from '../shared/cli-spawn.js';
import { assertLeadToolsStrippable } from '../shared/lead-tool-strip.js';
import { removeSpawnPromptFile, writeSpawnPromptFile } from '../shared/prompt-file.js';
import { mergeSanitizedChildEnv } from '../shared/signing-env.js';
import {
  detachedOwnership,
  endDetachedWorker,
  envStrings,
  trackedWorkerCommand,
  trackedWorkerInstanceId,
} from '../shared/tracked-worker.js';

/** Internal tracking entry for a spawned process. */
interface TrackedProcess {
  pid: number;
  taskId: string;
  startTime: string;
}

/**
 * Resolve the Pi CLI executable path.
 *
 * Honours `PI_CLI_PATH` env var when set, otherwise uses `pi` (expects
 * the binary on PATH).
 */
function getPiCliPath(): string {
  return process.env['PI_CLI_PATH'] ?? 'pi';
}

/**
 * Spawn provider for Pi coding agent.
 *
 * Spawns detached Pi CLI processes for subagent execution. Each spawn
 * writes its prompt to a temporary file, then runs the Pi CLI with the
 * prompt file as the primary argument as a detached, unref'd child process.
 *
 * @remarks
 * Prompts are written to temporary files under a private temp directory (`os.tmpdir()`) and cleaned up
 * after the child process exits. Processes are tracked by instance ID in
 * an in-memory map and verified via `kill(pid, 0)` liveness checks.
 * All failures are best-effort and non-blocking.
 */
export class PiSpawnProvider implements AdapterSpawnProvider {
  /** Cannot remove tools from a spawned agent: a lead spawn is refused (T14357). */
  readonly leadToolStrip = 'unsupported' as const;

  /** Map of instance IDs to tracked process info. */
  private processMap = new Map<string, TrackedProcess>();

  /**
   * Check if the Pi CLI is available.
   *
   * Checks `PI_CLI_PATH` env var first, then searches PATH for `pi`.
   *
   * @returns true if the Pi CLI is accessible
   */
  async canSpawn(): Promise<boolean> {
    const cliPath = getPiCliPath();
    // A custom path is checked directly, a bare name searched on PATH/PATHEXT
    // — no `test -x`/`which` shell-out, neither exists on Windows (T12604).
    return findOnPath(cliPath) !== null;
  }

  /**
   * Spawn a subagent via Pi CLI.
   *
   * Writes the prompt to a temporary file and spawns a detached Pi
   * process. The process runs independently of the parent.
   *
   * @param context - Spawn context with taskId, prompt, and options
   * @returns Spawn result with instance ID and status
   */
  async spawn(context: SpawnContext): Promise<SpawnResult> {
    assertLeadToolsStrippable('pi', this.leadToolStrip, context);
    const trackedId = trackedWorkerInstanceId(context.options);
    const instanceId =
      trackedId ?? `pi-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const startTime = new Date().toISOString();
    let tmpFile: string | undefined;

    try {
      tmpFile = await writeSpawnPromptFile('pi-spawn', context.prompt);

      const workerEnv = mergeSanitizedChildEnv(process.env, envStrings(context.options));
      const run = trackedWorkerCommand(getPiCliPath(), [tmpFile], trackedId, workerEnv);
      const spawnOpts: SpawnOptions = {
        detached: true,
        stdio: 'ignore',
        env: workerEnv,
      };

      if (context.workingDirectory) {
        spawnOpts.cwd = context.workingDirectory;
      }

      const child = spawnCli(run.command, run.args, spawnOpts);
      // A missing CLI is reported below; without a listener the event would end this process.
      child.on('error', () => undefined);
      child.unref();
      if (child.pid === undefined) throw new Error('The pi CLI did not start.');

      this.processMap.set(instanceId, {
        pid: child.pid,
        taskId: context.taskId,
        startTime,
      });

      const capturedTmpFile = tmpFile;
      child.on('exit', async () => {
        this.processMap.delete(instanceId);
        await removeSpawnPromptFile(capturedTmpFile);
      });

      return {
        instanceId,
        taskId: context.taskId,
        providerId: 'pi',
        status: 'running',
        startTime,
        ownership: detachedOwnership(child.pid),
      };
    } catch (error) {
      console.error(`[PiSpawnProvider] Failed to spawn: ${getErrorMessage(error)}`);

      if (tmpFile) {
        await removeSpawnPromptFile(tmpFile);
      }

      return {
        instanceId,
        taskId: context.taskId,
        providerId: 'pi',
        status: 'failed',
        startTime,
        endTime: new Date().toISOString(),
        error: getErrorMessage(error),
      };
    }
  }

  /**
   * List currently running Pi subagent processes.
   *
   * Checks each tracked process via kill(pid, 0) to verify it is still alive.
   * Dead processes are automatically cleaned from the tracking map.
   *
   * @returns Array of spawn results for running processes
   */
  async listRunning(): Promise<SpawnResult[]> {
    const running: SpawnResult[] = [];

    for (const [instanceId, tracked] of this.processMap.entries()) {
      try {
        process.kill(tracked.pid, 0);
        running.push({
          instanceId,
          taskId: tracked.taskId,
          providerId: 'pi',
          status: 'running',
          startTime: tracked.startTime,
        });
      } catch {
        this.processMap.delete(instanceId);
      }
    }

    return running;
  }

  /**
   * Terminate a running spawn by instance ID.
   *
   * Sends SIGTERM to the worker's process group. If the process is not found
   * or has already exited, this is a no-op.
   *
   * @param instanceId - ID of the spawn instance to terminate
   */
  async terminate(instanceId: string): Promise<void> {
    const tracked = this.processMap.get(instanceId);
    if (!tracked) return;

    endDetachedWorker(tracked.pid);
    this.processMap.delete(instanceId);
  }
}
