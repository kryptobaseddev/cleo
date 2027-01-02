/**
 * The background runner: one turn starts at most one worker, and never waits for it (T16849).
 *
 * A turn looks at the worker records first. It finishes or takes back a start that was cut off,
 * settles every worker of its own that has ended, once, and only then starts the next one, while
 * fewer workers run in the project than the limit allows. The records are the one truth: a turn
 * that dies is picked up by the next.
 *
 * Starting workers costs money, so it is off until somebody names an adapter and a limit.
 *
 * @module sentient/worker-runner
 * @task T16849
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { isNotNull } from 'drizzle-orm';
import { CleoError } from '../errors.js';
import {
  listWorkerRecords,
  reconcileWorkerExits,
  takeEndedRunnerWorkers,
  type WorkerRecord,
} from '../orchestrate/worker-records.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { acquireLock } from '../store/lock.js';
import { tasksTasks } from '../store/schema/cleo-project/tasks-core.js';
import { getDb } from '../store/sqlite.js';
import { patchSentientState, readSentientState, type WorkerRunnerSwitch } from './state.js';
import type { SpawnResult, TickOptions, TickOutcome } from './tick.js';

/** The most workers the switch accepts. */
export const MAX_RUNNER_WORKERS = 10;

/** What the tick gives a turn: how to record an end, and how to pick and start. */
export interface WorkerTurnSteps {
  settle: (taskId: string, result: SpawnResult) => Promise<TickOutcome>;
  start: (
    spawn: NonNullable<TickOptions['spawn']>,
    skip: (task: Task) => boolean,
    epicId: string | null,
  ) => Promise<TickOutcome>;
}

/** Workers of the project that have not ended, whoever started them. */
function running(records: readonly WorkerRecord[]): WorkerRecord[] {
  return records.filter((record) => record.stoppedAt === null);
}

/**
 * The one line that says whether workers start by themselves.
 *
 * @param runner - The switch.
 * @param workers - How many workers run now.
 * @returns The line.
 */
export function workerRunnerLine(runner: WorkerRunnerSwitch | null, workers: number): string {
  return runner
    ? `Background workers are ON: ${runner.adapter}, ${runner.epicId ? `epic ${runner.epicId}` : 'EVERY ready task'}, ${workers} of at most ${runner.limit} run now. Off: cleo sentient workers off`
    : `Background workers are off. ${workers} worker(s) run, started by hand or by another agent.`;
}

/**
 * Switch the background runner on.
 *
 * @param projectRoot - Project root.
 * @param statePath - The project's sentient state file.
 * @param adapterId - Adapter of every worker it starts; it needs a start gate.
 * @param limit - Most workers that may run in the project at once.
 * @param epicId - The epic whose tasks it starts, or `null` for every ready task of the project.
 * @returns The switch as stored.
 * @throws CleoError for an adapter it cannot use, or a limit that is no number from 1 to 10.
 */
export async function enableWorkerRunner(
  projectRoot: string,
  statePath: string,
  adapterId: string,
  limit: number,
  epicId: string | null,
): Promise<WorkerRunnerSwitch> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RUNNER_WORKERS) {
    // @sync-invariant none:input-shape a limit outside the range is refused before any write
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `The limit must be a whole number from 1 to ${MAX_RUNNER_WORKERS}.`,
      { fix: `cleo sentient workers on --adapter ${adapterId} --limit 1 --epic <id>` },
    );
  }
  if (epicId !== null) {
    const epic = await (await getTaskAccessor(projectRoot)).loadSingleTask(epicId);
    if (epic?.type !== 'epic' || TERMINAL_TASK_STATUSES.has(epic.status)) {
      // @sync-invariant none:input-shape a scope that holds no open work is refused before any write
      throw new CleoError(ExitCode.VALIDATION_ERROR, `${epicId} is no open epic of this project.`, {
        fix: 'Name an open epic: cleo list --type epic --status pending',
      });
    }
  }
  const { initializeDefaultAdapters, spawnRegistry } = await import('../spawn/adapter-registry.js');
  await initializeDefaultAdapters();
  const adapter = spawnRegistry.get(adapterId);
  if (!adapter?.startGate) {
    const { startGateRefusal } = await import('../orchestrate/spawn-ops.js');
    // @sync-invariant none:input-shape an adapter the runner cannot use is refused before any write
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      adapter ? startGateRefusal(adapterId) : `There is no spawn adapter ${adapterId} here.`,
      { fix: 'Name claude-code or codex, on macOS or Linux.' },
    );
  }
  // The picker reads the store of this project: a wrong folder is refused here, not at every tick.
  await listWorkerRecords(projectRoot);
  const runner = { adapter: adapterId, limit, epicId, enabledAt: new Date().toISOString() };
  await patchSentientState(statePath, { workerRunner: runner });
  return runner;
}

/**
 * Switch the background runner off. Workers that run go on.
 *
 * @param statePath - The project's sentient state file.
 */
export async function disableWorkerRunner(statePath: string): Promise<void> {
  await patchSentientState(statePath, { workerRunner: null });
}

/**
 * Let the runner start a held task again.
 *
 * @param statePath - The project's sentient state file.
 * @param taskId - The task.
 * @returns `false` when it was not held.
 */
export async function retryRunnerTask(statePath: string, taskId: string): Promise<boolean> {
  const { [taskId]: held, ...rest } = (await readSentientState(statePath)).stuckTasks;
  if (held) await patchSentientState(statePath, { stuckTasks: rest });
  return held !== undefined;
}

/**
 * What the background runner is set to, and what it waits for.
 *
 * @param projectRoot - Project root.
 * @param statePath - The project's sentient state file.
 * @returns The switch, the running workers, the held tasks with their reasons, and the one line.
 */
export async function workerRunnerStatus(
  projectRoot: string,
  statePath: string,
): Promise<{
  runner: WorkerRunnerSwitch | null;
  running: { taskId: string; instanceId: string; byRunner: boolean }[];
  held: { taskId: string; reason: string }[];
  line: string;
}> {
  const { workerRunner: runner, stuckTasks } = await readSentientState(statePath);
  const workers = running(await listWorkerRecords(projectRoot));
  return {
    runner,
    running: workers.map(({ taskId, instanceId, runner: by }) => ({
      taskId,
      instanceId,
      byRunner: by !== undefined,
    })),
    held: Object.entries(stuckTasks)
      .filter(([, task]) => task.nextRetryAt === Number.MAX_SAFE_INTEGER)
      .map(([taskId, task]) => ({ taskId, reason: task.lastReason })),
    line: workerRunnerLine(runner, workers.length),
  };
}

/**
 * Keep a task from being started again until somebody asks for it. A worker that ended without a
 * failure has done what it could: another start would pay for the same work again.
 */
async function hold(statePath: string, taskId: string, reason: string): Promise<void> {
  const { stuckTasks } = await readSentientState(statePath);
  await patchSentientState(statePath, {
    stuckTasks: {
      ...stuckTasks,
      [taskId]: {
        attempts: stuckTasks[taskId]?.attempts ?? 0,
        lastFailureAt: new Date().toISOString(),
        nextRetryAt: Number.MAX_SAFE_INTEGER,
        lastReason: reason,
      },
    },
  });
}

/** Settle one ended worker of the runner. */
async function settleWorker(
  worker: WorkerRecord,
  options: TickOptions,
  settle: WorkerTurnSteps['settle'],
): Promise<TickOutcome> {
  const { taskId, instanceId } = worker;
  const status = worker.result?.status ?? worker.exitStatus ?? 'partial';
  if (status === 'failed')
    return settle(taskId, { exitCode: 1, stdout: '', stderr: `worker ${instanceId} failed` });
  const task = await (await getTaskAccessor(options.projectRoot)).loadSingleTask(taskId);
  const closed = task ? TERMINAL_TASK_STATUSES.has(task.status) : true;
  if (status === 'complete') {
    const outcome = await settle(taskId, { exitCode: 0, stdout: '', stderr: '' });
    // Done but still open, for example until its pull request is merged.
    if (outcome.kind === 'success' && !closed)
      await hold(
        options.statePath,
        taskId,
        `worker ${instanceId} finished; the task is still open`,
      );
    return outcome;
  }
  const detail = `worker ${instanceId} ended ${status}; look at ${taskId}, then cleo sentient workers retry ${taskId}`;
  if (!closed) await hold(options.statePath, taskId, detail);
  return { kind: 'stuck', taskId, detail };
}

/** Codes of a start that did not happen because something else must come first. */
const WAITING_CODES: ReadonlySet<string> = new Set([
  'E_TASK_CLAIMED',
  'E_SPAWN_QUEUED',
  'E_SPAWN_LANE_UNAVAILABLE',
  'E_RESOURCE_DEFERRED',
  'E_RESOURCE_EXTERNAL_PRESSURE',
]);

/** Start one worker, as `cleo orchestrate spawn-execute --no-auto-complete` does. */
async function startWorker(
  taskId: string,
  adapter: string,
  projectRoot: string,
): Promise<SpawnResult> {
  const { orchestrateSpawnExecute } = await import('../orchestrate/spawn-ops.js');
  const answer = await orchestrateSpawnExecute(taskId, adapter, undefined, projectRoot, undefined, {
    autoComplete: false,
    byRunner: true,
  });
  if (!answer.success) {
    const stderr = answer.error?.message ?? 'the start was refused';
    return WAITING_CODES.has(String(answer.error?.code))
      ? { exitCode: 75, stdout: '', stderr, waiting: true }
      : { exitCode: 1, stdout: '', stderr };
  }
  const { status, instanceId } = answer.data as { status?: string; instanceId?: string };
  // An end is settled from the record, whoever sees it first; an answer never counts as one.
  return status === 'failed'
    ? { exitCode: 1, stdout: '', stderr: `${adapter} did not start a worker` }
    : {
        exitCode: 0,
        stdout: `worker ${instanceId} was started for ${taskId}`,
        stderr: '',
        running: true,
      };
}

/**
 * One turn of the background runner.
 *
 * @param options - The tick's options.
 * @param steps - How the tick records an end and picks the next task.
 * @returns What the turn did last.
 */
export async function runWorkerTurn(
  options: TickOptions,
  steps: WorkerTurnSteps,
): Promise<TickOutcome> {
  const { projectRoot, statePath } = options;
  const { workerRunner: runner } = await readSentientState(statePath);
  if (!runner)
    return {
      kind: 'off',
      taskId: null,
      detail:
        'no worker starts: cleo sentient workers on --adapter <name> --limit <number> --epic <id>',
    };

  // One turn at a time: two would both count the same free place.
  mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
  let unlock: () => Promise<void>;
  try {
    unlock = await acquireLock(join(projectRoot, '.cleo', 'worker-runner'), {
      retries: 0,
      stale: 60_000,
      onCompromised: () => undefined,
    });
  } catch {
    return { kind: 'waiting', taskId: null, detail: 'another turn of the runner is under way' };
  }
  try {
    await reconcileWorkerExits(projectRoot, undefined, true);
    let last: TickOutcome | undefined;
    for (const worker of await takeEndedRunnerWorkers(projectRoot)) {
      last = await settleWorker(worker, options, steps.settle);
      if (last.kind === 'self-paused') return last;
    }

    const open = running(await listWorkerRecords(projectRoot));
    if (open.length >= runner.limit)
      return (
        last ?? {
          kind: 'waiting',
          taskId: null,
          detail: `${open.length} of at most ${runner.limit} workers run`,
        }
      );

    const { stuckTasks } = await readSentientState(statePath);
    const now = Date.now();
    // Held by a session, or left by one: who takes that over is decided by a lead, with proof.
    const claimed = (await getDb(projectRoot))
      .select({ id: tasksTasks.id })
      .from(tasksTasks)
      .where(isNotNull(tasksTasks.claimedBySession))
      .all();
    const busy = new Set([...open.map((worker) => worker.taskId), ...claimed.map(({ id }) => id)]);
    const skip = (task: Task): boolean =>
      busy.has(task.id) || (stuckTasks[task.id]?.nextRetryAt ?? 0) > now;
    const started = await steps.start(
      (taskId) => startWorker(taskId, runner.adapter, projectRoot),
      skip,
      runner.epicId,
    );
    return started.kind === 'no-task' && last ? last : started;
  } finally {
    await unlock().catch(() => undefined);
  }
}
