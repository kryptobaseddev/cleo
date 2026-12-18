/**
 * Codex CLI Spawn Provider
 *
 * Implements `AdapterSpawnProvider` for the OpenAI Codex CLI (`codex` binary).
 *
 * The `codex` binary is the OpenAI Codex CLI agent, available at:
 * https://github.com/openai/codex
 *
 * Invocation: `codex --full-auto <prompt-file>`
 *
 * The provider uses `--full-auto` (non-interactive, auto-approve all actions)
 * which is the headless equivalent of the Claude Code `--dangerously-skip-permissions`
 * flag. Processes run detached and are tracked by PID for listing and termination.
 *
 * If the `codex` binary is not found, `canSpawn()` returns `false` with a
 * graceful error — no crash.
 *
 * @remarks
 * As of 2026, the Codex CLI is the successor to the original OpenAI Codex
 * playground. It reads prompts from stdin or file arguments and emits output
 * to stdout. The `--full-auto` flag suppresses interactive approval prompts.
 * Install: `npm install -g @openai/codex` or see the GitHub repo above.
 *
 * @task T648
 */

import type { SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  AdapterSpawnProvider,
  SpawnContext,
  SpawnResult,
  WorkerMcpReport,
} from '@cleocode/contracts';
import { getErrorMessage } from '@cleocode/contracts';
import { findOnPath } from '@cleocode/paths';
import { spawnCli } from '../shared/cli-spawn.js';
import { assertLeadToolsStrippable } from '../shared/lead-tool-strip.js';
import { removeSpawnPromptFile, writeSpawnPromptFile } from '../shared/prompt-file.js';

/** A bare TOML table header `[mcp_servers.<name>]` in Codex's config. */
const CODEX_MCP_TABLE = /^[ \t]*\[[ \t]*mcp_servers\.([A-Za-z0-9_-]+)[ \t]*\][ \t]*(?:#.*)?$/gm;

/** A worker's Codex MCP profile: the `-c` overrides and the report of what loads. */
export interface CodexWorkerMcp {
  /** `-c mcp_servers.<name>.enabled=false` for each configured server outside the profile. */
  readonly args: string[];
  /** What the worker loads. */
  readonly report: WorkerMcpReport;
}

/**
 * Codex args that keep a worker to its MCP profile (T15065): every server
 * declared in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) and
 * not in `servers` is disabled for this run with a `-c` override. Servers a
 * Codex plugin provides are not in that file and stay on, as do servers
 * declared with a quoted table name.
 *
 * @param servers - Server names the worker loads.
 * @param env - The worker's environment (spawn overrides included), read for `CODEX_HOME`.
 * @returns The overrides and what loads.
 * @task T15065
 */
export function codexWorkerMcp(
  servers: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): CodexWorkerMcp {
  const configPath = join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
  let text = '';
  try {
    text = readFileSync(configPath, 'utf-8');
  } catch {
    // No readable config: no user-declared server to disable.
  }
  const declared = new Set([...text.matchAll(CODEX_MCP_TABLE)].map((match) => match[1] ?? ''));
  const keep = new Set(servers);
  return {
    args: [...declared]
      .filter((name) => !keep.has(name))
      .flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
    report: {
      servers: servers.filter((name) => declared.has(name)),
      missing: servers.filter((name) => !declared.has(name)),
      applied: true,
    },
  };
}

/** Internal tracking entry for a spawned process. */
interface TrackedProcess {
  pid: number;
  taskId: string;
  startTime: string;
}

/**
 * Spawn provider for the OpenAI Codex CLI.
 *
 * Spawns detached Codex CLI processes for subagent execution. Each spawn
 * writes its prompt to a temporary file, then runs
 * `codex --full-auto <tmpFile>` as a detached, unref'd child process.
 *
 * @remarks
 * `canSpawn()` returns `false` (with no crash) when the `codex` binary is
 * not found in PATH. Install instructions are emitted via `console.warn`
 * once to help operators discover the binary is missing.
 *
 * Processes are tracked by instance ID in an in-memory map and verified
 * via `kill(pid, 0)` liveness checks.
 *
 * @task T648
 */
export class CodexSpawnProvider implements AdapterSpawnProvider {
  /** Cannot remove tools from a spawned agent: a lead spawn is refused (T14357). */
  readonly leadToolStrip = 'unsupported' as const;

  /** Map of instance IDs to tracked process info. */
  private processMap = new Map<string, TrackedProcess>();

  /**
   * Check if the Codex CLI is available in PATH.
   *
   * @returns `true` if `codex` is found on PATH (PATHEXT-aware on Windows)
   */
  async canSpawn(): Promise<boolean> {
    if (findOnPath('codex') !== null) return true;
    console.warn(
      '[CodexSpawnProvider] codex CLI not found. ' +
        'Install: npm install -g @openai/codex  ' +
        'Docs: https://github.com/openai/codex',
    );
    return false;
  }

  /**
   * Spawn a subagent via the Codex CLI.
   *
   * Writes the prompt to a temporary file and spawns a detached Codex
   * process. The process runs independently of the parent.
   *
   * @param context - Spawn context with taskId, prompt, and options
   * @returns Spawn result with instance ID and status
   */
  async spawn(context: SpawnContext): Promise<SpawnResult> {
    assertLeadToolsStrippable('codex', this.leadToolStrip, context);
    const instanceId = `codex-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const startTime = new Date().toISOString();
    let tmpFile: string | undefined;

    try {
      // Enrich prompt with CANT bundle, memory bridge, and mental model.
      // Best-effort: if CANT context is unavailable, the raw prompt is used.
      let enrichedPrompt = context.prompt;
      try {
        const { buildCantEnrichedPrompt } = await import('../../cant-context.js');
        enrichedPrompt = await buildCantEnrichedPrompt({
          projectDir: context.workingDirectory ?? process.cwd(),
          basePrompt: context.prompt,
          agentName: (context.options?.agentName as string) ?? undefined,
        });
      } catch {
        // CANT enrichment unavailable — use raw prompt
      }

      tmpFile = await writeSpawnPromptFile('codex-spawn', enrichedPrompt);

      // T15065: a worker starts only the MCP servers its profile names, read
      // from the config the worker's own environment points at.
      const optionsEnv: Record<string, string> = {};
      const rawEnv = context.options?.env;
      if (typeof rawEnv === 'object' && rawEnv !== null) {
        for (const [key, value] of Object.entries(rawEnv)) {
          if (typeof value === 'string') optionsEnv[key] = value;
        }
      }
      const workerEnv = { ...process.env, ...optionsEnv };
      const workerMcp = context.workerMcpServers
        ? codexWorkerMcp(context.workerMcpServers, workerEnv)
        : undefined;
      // --full-auto: non-interactive batch mode (auto-approve all actions)
      const args = [...(workerMcp?.args ?? []), '--full-auto', tmpFile];
      const spawnOpts: SpawnOptions = {
        detached: true,
        stdio: 'ignore',
      };

      if (context.workingDirectory) {
        spawnOpts.cwd = context.workingDirectory;
      }
      // The worker runs with the environment its MCP profile was read from.
      if (Object.keys(optionsEnv).length > 0) spawnOpts.env = workerEnv;

      const child = spawnCli('codex', args, spawnOpts);
      child.unref();

      if (child.pid) {
        this.processMap.set(instanceId, {
          pid: child.pid,
          taskId: context.taskId,
          startTime,
        });
      }

      const capturedTmpFile = tmpFile;
      child.on('exit', async () => {
        this.processMap.delete(instanceId);
        await removeSpawnPromptFile(capturedTmpFile);
      });

      return {
        instanceId,
        taskId: context.taskId,
        providerId: 'codex',
        status: 'running',
        startTime,
        ...(workerMcp ? { workerMcp: workerMcp.report } : {}),
      };
    } catch (error) {
      console.error(`[CodexSpawnProvider] Failed to spawn: ${getErrorMessage(error)}`);

      if (tmpFile) {
        await removeSpawnPromptFile(tmpFile);
      }

      return {
        instanceId,
        taskId: context.taskId,
        providerId: 'codex',
        status: 'failed',
        startTime,
        endTime: new Date().toISOString(),
        error: getErrorMessage(error),
      };
    }
  }

  /**
   * List currently running Codex subagent processes.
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
          providerId: 'codex',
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
   * Sends SIGTERM to the tracked process. If the process is not found
   * or has already exited, this is a no-op.
   *
   * @param instanceId - ID of the spawn instance to terminate
   */
  async terminate(instanceId: string): Promise<void> {
    const tracked = this.processMap.get(instanceId);
    if (!tracked) return;

    try {
      process.kill(tracked.pid, 'SIGTERM');
    } catch {
      // Process may have already exited
    }
    this.processMap.delete(instanceId);
  }
}
