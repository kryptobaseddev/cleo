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
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  AdapterSpawnProvider,
  SpawnContext,
  SpawnResult,
  WorkerMcpReport,
} from '@cleocode/contracts';
import { getErrorMessage } from '@cleocode/contracts';
import { LEAD_MAILBOX_MCP_SERVER } from '@cleocode/contracts/operations/orchestrate.js';
import { canSignalGroup } from '@cleocode/core/resources/safe-signal';
import {
  findOnPath,
  WORKER_MCP_CODEX_IGNORE,
  WORKER_MCP_CODEX_MARKER,
  WORKER_MCP_PROFILE_FILES,
} from '@cleocode/paths';
import { spawnCli } from '../shared/cli-spawn.js';
import { assertLeadToolsStrippable } from '../shared/lead-tool-strip.js';
import { removeSpawnPromptFile, writeSpawnPromptFile } from '../shared/prompt-file.js';
import { createSpawnExecGate, mergeSanitizedChildEnv } from '../shared/signing-env.js';
import {
  detachedOwnership,
  endDetachedWorker,
  envStrings,
  trackedWorkerCommand,
  trackedWorkerInstanceId,
} from '../shared/tracked-worker.js';

/** A bare TOML table header `[mcp_servers.<name>]` in Codex's config. */
const CODEX_MCP_TABLE = /^[ \t]*\[[ \t]*mcp_servers\.([A-Za-z0-9_-]+)[ \t]*\][ \t]*(?:#.*)?$/gm;

/** A `command = "..."` line inside a TOML table. */
const CODEX_COMMAND_LINE = /^[ \t]*command[ \t]*=[ \t]*["']([^"'\n]+)["']/m;

/** The key that gives a server its transport, inside a TOML table. */
const CODEX_TRANSPORT_KEY = /^[ \t]*(command|url)[ \t]*=/m;

/**
 * The transport line of a server CLEO switches off in a worktree (T16432).
 * Codex refuses a server table without a transport, and the worker may run
 * under another `CODEX_HOME` that lacks the server, so the table carries its
 * own. A disabled server is never started; the user's value is never copied.
 */
const CODEX_OFF_TRANSPORT = {
  command: 'command = "false"',
  url: 'url = "http://127.0.0.1:9/"',
} as const;

/**
 * A run of server tables CLEO wrote into a worktree config, with or without the
 * transport line, plus the blank line before each and the line break that ends
 * the line above. A table someone added a key to does not match.
 */
const CODEX_GENERATED_TABLES =
  /\n(?:\n?\[mcp_servers\.[A-Za-z0-9_-]+\]\n(?:command = "false"\n|url = "http:\/\/127\.0\.0\.1:9\/"\n)?enabled = false\n)+(?=(?:[ \t]*(?:#.*)?\n)*[ \t]*(?:\[|$))/g;

/** The mailbox run as node with its installed script, first in `args = [...]` (T15081). */
const CODEX_MAILBOX_SCRIPT =
  /^[ \t]*args[ \t]*=[ \t]*\[\s*["'][^"'\n]*[\\/]agentmbx[\\/]+bin[\\/]+agentmbx\.js["']/m;

/** A worker's Codex MCP profile: the `-c` overrides and the report of what loads. */
export interface CodexWorkerMcp {
  /** `-c mcp_servers.<name>.enabled=false` for each configured server outside the profile. */
  readonly args: string[];
  /** Configured servers outside the profile, disabled for this worker (T15081), by transport key. */
  readonly disabled: ReadonlyMap<string, keyof typeof CODEX_OFF_TRANSPORT>;
  /** What the worker loads. */
  readonly report: WorkerMcpReport;
}

/**
 * Codex args that keep a worker to its MCP profile (T15065): every server
 * declared in `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) and
 * not in `servers` is disabled for this run with a `-c` override. A server
 * whose command is the `agentmbx` binary is the mailbox, whatever its name,
 * and is never disabled (T15081). Servers a Codex plugin provides are not in
 * that file and stay on, as do servers declared with a quoted table name. When
 * the config cannot be read nothing is disabled and the report says so (T16432).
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
  let text: string;
  try {
    text = readFileSync(configPath, 'utf-8');
  } catch (error) {
    return {
      args: [],
      disabled: new Map(),
      report: {
        servers: [],
        missing: [],
        applied: false,
        warning: `MCP profile not applied, the Codex config cannot be read (${getErrorMessage(error)}): every server the worker's Codex config enables stays on`,
      },
    };
  }
  const tables = [...text.matchAll(CODEX_MCP_TABLE)];
  const declared = new Map<string, keyof typeof CODEX_OFF_TRANSPORT>();
  // The mailbox is found by its command, never by its name (T15081).
  const mailboxes = new Set<string>();
  tables.forEach((match, i) => {
    const name = match[1] ?? '';
    const section = text.slice((match.index ?? 0) + match[0].length, tables[i + 1]?.index);
    const body = section.split(/^[ \t]*\[/m)[0] ?? '';
    const transport = CODEX_TRANSPORT_KEY.exec(body)?.[1];
    // A table without a transport defines no server (T16432).
    if (transport === 'command' || transport === 'url') declared.set(name, transport);
    const command = CODEX_COMMAND_LINE.exec(body)?.[1];
    if (!command) return;
    if (
      basename(command) === 'agentmbx' ||
      (basename(command) === 'node' && CODEX_MAILBOX_SCRIPT.test(body))
    ) {
      mailboxes.add(name);
    }
  });
  const keep = new Set([...servers, ...mailboxes]);
  const disabled = new Map([...declared].filter(([name]) => !keep.has(name)));
  const found = (name: string): boolean =>
    declared.has(name) || (name === LEAD_MAILBOX_MCP_SERVER && mailboxes.size > 0);
  return {
    args: [...disabled.keys()].flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
    disabled,
    report: {
      servers: [...new Set([...servers.filter((name) => declared.has(name)), ...mailboxes])],
      missing: servers.filter((name) => !found(name)),
      applied: true,
    },
  };
}

/**
 * Write a Codex worker's MCP profile into its worktree (T15081), for a worker
 * Orca launches: Orca's worker-start carries no `-c` overrides, so each server
 * {@link codexWorkerMcp} disables goes into the worktree's project config
 * `.codex/config.toml` as `enabled = false`, which Codex layers over the
 * user's config in a trusted project. Each table carries a placeholder
 * transport, so the file is valid under any `CODEX_HOME` the worker is started
 * or resumed with (T16432). A worktree that already has its own
 * `.codex/config.toml` keeps it, and the profile is not applied. In a file CLEO
 * wrote, only CLEO's own tables are replaced. A `.codex/` created here ignores
 * itself, so the worker never commits the profile.
 *
 * @param worktreePath - The worker's worktree.
 * @param servers - Server names the worker loads.
 * @param env - Environment read for `CODEX_HOME`.
 * @returns What the worker loads.
 * @task T15081
 */
export async function writeCodexWorktreeMcp(
  worktreePath: string,
  servers: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<WorkerMcpReport> {
  const profile = codexWorkerMcp(servers, env);
  const file = join(worktreePath, WORKER_MCP_PROFILE_FILES.codex);
  const existing = existsSync(file) ? readFileSync(file, 'utf-8') : undefined;
  if (existing !== undefined && !existing.startsWith(`${WORKER_MCP_CODEX_MARKER}\n`)) {
    return {
      servers: [],
      missing: [],
      applied: false,
      warning: `MCP profile not applied, the worktree has its own ${WORKER_MCP_PROFILE_FILES.codex}: the worker loads every configured server`,
    };
  }
  if (existing === undefined && !profile.report.applied) return profile.report;
  const dir = join(worktreePath, '.codex');
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(worktreePath, WORKER_MCP_PROFILE_FILES.codexIgnore),
      WORKER_MCP_CODEX_IGNORE,
    );
  }
  const kept = (existing ?? `${WORKER_MCP_CODEX_MARKER}\n`).replace(CODEX_GENERATED_TABLES, '\n');
  // TOML refuses a table defined twice: one the kept content defines stays as it is.
  const own = new Set([...kept.matchAll(CODEX_MCP_TABLE)].map((match) => match[1]));
  const tables = [...profile.disabled]
    .filter(([name]) => !own.has(name))
    .map(
      ([name, transport]) =>
        `\n[mcp_servers.${name}]\n${CODEX_OFF_TRANSPORT[transport]}\nenabled = false\n`,
    );
  const lineEnd = tables.length > 0 && !kept.endsWith('\n') ? '\n' : '';
  await writeFile(file, [kept, lineEnd, ...tables].join(''));
  return profile.report;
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

  /** A new process waits for its record before the harness runs; Windows has no such gate. */
  readonly startGate = process.platform !== 'win32';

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
    const trackedId = trackedWorkerInstanceId(context.options);
    const instanceId =
      trackedId ?? `codex-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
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
      const workerEnv = mergeSanitizedChildEnv(process.env, envStrings(context.options));
      const workerMcp = context.workerMcpServers
        ? codexWorkerMcp(context.workerMcpServers, workerEnv)
        : undefined;
      // --full-auto: non-interactive batch mode (auto-approve all actions)
      const run = trackedWorkerCommand(
        'codex',
        [...(workerMcp?.args ?? []), '--full-auto', tmpFile],
        trackedId,
        workerEnv,
      );
      const spawnOpts: SpawnOptions = {
        detached: true,
        stdio: 'ignore',
        // T15383: always pass the sanitized environment so parent signing
        // secrets are never inherited even when options.env is empty.
        env: workerEnv,
      };

      if (context.workingDirectory) {
        spawnOpts.cwd = context.workingDirectory;
      }

      // T15383: pre-register before exec on POSIX so the worker root PID is
      // bound on the signing broker before `codex` runs; kill and fail on error.
      const execGate =
        context.onProcessStarted && process.platform !== 'win32'
          ? createSpawnExecGate(run.command, run.args, context.scratch)
          : null;
      let child: ReturnType<typeof spawnCli> | undefined;
      let gateReleased = false;
      try {
        child = execGate
          ? spawnCli(execGate.command, execGate.args, spawnOpts)
          : spawnCli(run.command, run.args, spawnOpts);
        // A missing CLI is reported below; without a listener the event would end this process.
        child.on('error', () => undefined);
        child.unref();

        if (child.pid === undefined) {
          throw new Error('Failed to obtain spawned Codex PID before broker registration.');
        }

        if (context.onProcessStarted) {
          await context.onProcessStarted(child.pid);
        }
        if (execGate) {
          await execGate.release();
          gateReleased = true;
        }
      } catch (regErr) {
        if (child?.pid !== undefined) {
          try {
            if (canSignalGroup(child.pid)) {
              process.kill(-child.pid, 'SIGKILL');
            } else {
              child.kill('SIGKILL');
            }
          } catch {
            try {
              child.kill('SIGKILL');
            } catch {
              // Child already exited.
            }
          }
        }
        throw regErr;
      } finally {
        if (!gateReleased) {
          execGate?.cleanup();
        }
      }

      this.processMap.set(instanceId, {
        pid: child.pid,
        taskId: context.taskId,
        startTime,
      });

      const capturedTmpFile = tmpFile;
      const capturedGate = execGate;
      child.on('exit', async () => {
        this.processMap.delete(instanceId);
        capturedGate?.cleanup();
        await removeSpawnPromptFile(capturedTmpFile);
      });

      return {
        instanceId,
        taskId: context.taskId,
        providerId: 'codex',
        status: 'running',
        startTime,
        ownership: detachedOwnership(child.pid),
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
