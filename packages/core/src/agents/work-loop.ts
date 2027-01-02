/**
 * The loop behind `cleo agent work`.
 *
 * It has no way of its own to pick or start a task (T16851). With `--execute` every round is one
 * turn of the background runner, under the project's one switch and its limits, so this loop and a
 * daemon together never start more than that. Without it the loop only names the next task.
 *
 * @module agents/work-loop
 * @epic T9833
 * @task T10062
 * @task T16851
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Configuration for the work loop. */
export interface WorkLoopConfig {
  /** The agent ID running the loop. */
  agentId: string;
  /** Root of the project: its main checkout. */
  projectRoot: string;
  /** Pause between two rounds in milliseconds, at least {@link MIN_POLL_INTERVAL_MS}. */
  pollIntervalMs: number;
  /** Start workers, as far as the project's switch allows it. */
  executeMode: boolean;
  /** Only tasks below this epic. */
  epicRestrict?: string;
  /** Only when the switch names this adapter. */
  adapterRestrict?: string;
}

/** Callbacks the CLI layer provides for output. */
export interface WorkLoopCallbacks {
  /** Emit a human-readable info line. */
  onInfo: (message: string) => void;
  /** Emit a human-readable warning line. */
  onWarn: (message: string) => void;
}

/** Summary emitted after the loop terminates. */
export interface WorkLoopSummary {
  agentId: string;
  mode: 'conductor-loop' | 'watch-only';
  iterations: number;
}

/** Shortest pause between two rounds. */
export const MIN_POLL_INTERVAL_MS = 1_000;

// ---------------------------------------------------------------------------
// Work loop
// ---------------------------------------------------------------------------

/** The project's sentient state, loaded late: the CLI loads this module at every start. */
async function readState(projectRoot: string) {
  const { join } = await import('node:path');
  const { readSentientState } = await import('../sentient/state.js');
  const statePath = join(projectRoot, '.cleo', 'sentient-state.json');
  return { statePath, state: await readSentientState(statePath) };
}

/** Why the switch does not cover what this loop was asked for, or `null`. */
async function whyNotCovered(config: WorkLoopConfig): Promise<string | null> {
  const { workerRunner: runner } = (await readState(config.projectRoot)).state;
  const { adapterRestrict: adapter, epicRestrict: epic } = config;
  if (!runner) return 'background workers are switched off';
  if (adapter && adapter !== runner.adapter)
    return `background workers use ${runner.adapter}, not ${adapter}`;
  if (epic && runner.epicId && epic !== runner.epicId)
    return `background workers may work on epic ${runner.epicId}, not on ${epic}`;
  return null;
}

/**
 * Refuse a loop that could do nothing, before it starts.
 *
 * @param config - Loop parameters.
 * @throws CleoError for a pause that is too short or no number, for an epic without open work, and with `executeMode` when the
 *   project's switch is off or set to something else. The loop never touches that switch itself.
 */
export async function assertWorkLoop(config: WorkLoopConfig): Promise<void> {
  if (!Number.isInteger(config.pollIntervalMs) || config.pollIntervalMs < MIN_POLL_INTERVAL_MS) {
    // @sync-invariant none:input-shape a pause that is no number is refused before any write
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `--poll-interval must be a whole number of milliseconds, ${MIN_POLL_INTERVAL_MS} or more.`,
      { fix: 'Leave it out for 30000.' },
    );
  }
  const reason = config.executeMode ? await whyNotCovered(config) : null;
  if (!reason && config.epicRestrict) {
    const { whyNoOpenEpic } = await import('../sentient/worker-runner.js');
    const closed = await whyNoOpenEpic(config.projectRoot, config.epicRestrict);
    if (closed) {
      // @sync-invariant none:input-shape an epic without open work is refused before any write
      throw new CleoError(ExitCode.VALIDATION_ERROR, `There is nothing to work on: ${closed}.`, {
        fix: 'Name an open epic: cleo list --type epic --status pending',
      });
    }
  }
  if (reason) {
    // @sync-invariant none:input-shape a loop the switch does not cover is refused before any write
    throw new CleoError(ExitCode.VALIDATION_ERROR, `Nothing would start: ${reason}.`, {
      fix: 'Every worker costs money. Its owner allows it with: cleo sentient workers on --adapter <name> --limit <number> --max-usd <dollars> --epic <id>',
    });
  }
}

/** One round; the line to show, if there is one. */
async function workOnce(config: WorkLoopConfig): Promise<{ line: string; warn: boolean } | null> {
  const { projectRoot, executeMode, epicRestrict } = config;
  if (!executeMode) {
    const { nextWorkerTask } = await import('../sentient/worker-runner.js');
    const { statePath, state } = await readState(projectRoot);
    // The task the runner would start, so the epic of its switch counts here too.
    const within = epicRestrict ?? state.workerRunner?.epicId ?? undefined;
    const task = await nextWorkerTask(projectRoot, statePath, within);
    return task
      ? { line: `Task available: ${task.id}. Pass --execute to run autonomously.`, warn: false }
      : null;
  }
  const reason = await whyNotCovered(config);
  if (reason) return { line: `nothing starts: ${reason}`, warn: true };
  const { safeRunTick } = await import('../sentient/tick.js');
  const { statePath } = await readState(projectRoot);
  const { kind, taskId, detail } = await safeRunTick({
    projectRoot,
    statePath,
    backgroundWork: false,
    ...(epicRestrict ? { scopeEpicId: epicRestrict } : {}),
  });
  return {
    line: `${kind}${taskId ? ` ${taskId}` : ''}: ${detail}`,
    warn: kind === 'error' || kind === 'failure' || kind === 'stuck',
  };
}

/**
 * Start the work loop. The first round begins at once; the next one a pause after its end.
 *
 * @param config - Loop parameters, checked with {@link assertWorkLoop}.
 * @param callbacks - Output callbacks; the same line is not repeated round after round.
 * @returns `stop` ends the loop, after the round under way, so that no start is cut off.
 */
export function startWorkLoop(
  config: WorkLoopConfig,
  callbacks: WorkLoopCallbacks,
): { stop: () => Promise<WorkLoopSummary> } {
  const { agentId, pollIntervalMs, executeMode } = config;
  let iterations = 0;
  let shown = '';
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const round = async (): Promise<void> => {
    iterations += 1;
    let said: Awaited<ReturnType<typeof workOnce>>;
    try {
      said = await workOnce(config);
    } catch (err) {
      said = { line: err instanceof Error ? err.message : String(err), warn: true };
    }
    if (said && said.line !== shown)
      (said.warn ? callbacks.onWarn : callbacks.onInfo)(`[${agentId}] ${said.line}`);
    shown = said?.line ?? '';
    if (!stopped) timer = setTimeout(next, pollIntervalMs);
  };
  let underWay: Promise<void> = Promise.resolve();
  const next = (): void => {
    underWay = round();
  };
  next();

  return {
    async stop(): Promise<WorkLoopSummary> {
      stopped = true;
      clearTimeout(timer);
      await underWay;
      if (executeMode)
        callbacks.onInfo(`[${agentId}] stopped after ${iterations} rounds; running workers go on.`);
      return { agentId, mode: executeMode ? 'conductor-loop' : 'watch-only', iterations };
    },
  };
}
