/**
 * The background runner: one turn starts at most one worker, and never waits for it (T16849).
 *
 * A turn looks at the worker records first. It finishes or takes back a start that was cut off,
 * settles every worker of its own that has ended, and only then starts the next one, while the
 * limits allow it. The records are the one truth: a turn that dies is picked up by the next.
 *
 * What follows from an end is decided in {@link settleWorker} and nowhere else: it stores the
 * count, the hold and a pause in one write, and marks the record after that. Until the mark is set
 * the task cannot be started, so no way out of a turn can lead to a second payment.
 *
 * Starting workers costs money, so it is off until somebody names an adapter and the limits.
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
  markRunnerWorkerSettled,
  reconcileWorkerExits,
  type WorkerRecord,
} from '../orchestrate/worker-records.js';
import { reVerifyWorkerReport } from '../orchestrate/worker-verify.js';
import { checkAtomicity } from '../orchestration/atomicity.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { acquireLock } from '../store/lock.js';
import { tasksTasks } from '../store/schema/cleo-project/tasks-core.js';
import { getDb } from '../store/sqlite.js';
import {
  patchSentientState,
  readSentientState,
  type StuckTaskRecord,
  type WorkerRunnerSwitch,
} from './state.js';
import { readyTasks, whyNothingStartsUnder } from './task-picker.js';
import {
  MAX_PENDING_VERIFY,
  MAX_TASK_ATTEMPTS,
  PENDING_VERIFY_MAX_BACKOFF_MS,
  RETRY_BACKOFF_MS,
  type TickOptions,
  type TickOutcome,
} from './tick.js';

/** The most workers the switch accepts. */
export const MAX_RUNNER_WORKERS = 10;

/** How many workers it starts in one day when nobody says another number. */
export const DEFAULT_RUNNER_STARTS_PER_DAY = 10;

/** The most starts in one day the switch accepts. */
export const MAX_RUNNER_STARTS_PER_DAY = 100;

/** So many workers in a row that end without a result stop the runner: the fault is not the task. */
export const RUNNER_EMPTY_ENDS = 3;

/** How long a task whose start was refused is passed over. Nothing was paid for it. */
const REFUSED_WAIT_MS = 30 * 60_000;

/** `nextRetryAt` of a task that waits for `cleo sentient workers retry`. */
const NEVER = Number.MAX_SAFE_INTEGER;

/** What the tick writes to the project's memory about an end. */
export interface WorkerEndReceipts {
  succeeded: (taskId: string) => Promise<void>;
  failed: (taskId: string, attempt: number, reason: string) => Promise<void>;
}

/** Workers of the project that have not ended, whoever started them. */
function running(records: readonly WorkerRecord[]): WorkerRecord[] {
  return records.filter((record) => record.stoppedAt === null);
}

/** Workers of the runner that have ended, and whose end it has not settled yet; oldest first. */
function unsettled(records: readonly WorkerRecord[]): WorkerRecord[] {
  return records.filter((r) => r.runner === 'open' && r.stoppedAt !== null).reverse();
}

/** Starts since midnight, from the stored records: by the runner, and by somebody else. */
function startsToday(records: readonly WorkerRecord[]): { runner: number; others: number } {
  const midnight = new Date().setHours(0, 0, 0, 0);
  const today = records.filter((record) => Date.parse(record.startedAt) >= midnight);
  const byRunner = today.filter((record) => record.runner !== undefined).length;
  return { runner: byRunner, others: today.length - byRunner };
}

/** Why the runner may start nobody now although it is on, or `null`. */
async function whyNobodyStarts(
  runner: WorkerRunnerSwitch,
  records: readonly WorkerRecord[],
  projectRoot: string,
): Promise<{ stopped: boolean; reason: string } | null> {
  if (runner.pausedReason) return { stopped: true, reason: runner.pausedReason };
  const closed = runner.epicId
    ? await whyNothingStartsUnder(await getTaskAccessor(projectRoot), runner.epicId)
    : null;
  if (closed) return { stopped: true, reason: closed };
  const open = running(records).length;
  if (open >= runner.limit)
    return { stopped: false, reason: `${open} of at most ${runner.limit} workers run` };
  const today = startsToday(records).runner;
  return today >= runner.perDay
    ? { stopped: false, reason: `${today} of ${runner.perDay} starts of today are used` }
    : null;
}

/** The one line that says whether workers start by themselves, and what stops them. */
async function runnerLine(
  runner: WorkerRunnerSwitch | null,
  records: readonly WorkerRecord[],
  projectRoot: string,
): Promise<string> {
  const open = running(records).length;
  const today = startsToday(records);
  if (!runner)
    return `Background workers are off. ${open} worker(s) run, started by hand or before it was switched off.`;
  const why = await whyNobodyStarts(runner, records, projectRoot);
  const what = runner.epicId ? `epic ${runner.epicId}` : 'EVERY ready task';
  return [
    runner.pausedReason
      ? `Background workers are PAUSED: ${runner.pausedReason}.`
      : `Background workers are ON${why?.stopped ? `, but nothing starts: ${why.reason}` : ''}.`,
    `${runner.adapter}, ${what}, ${open} of at most ${runner.limit} run now,`,
    `${today.runner} of ${runner.perDay} today${today.others > 0 ? ` (${today.others} more started by hand)` : ''}.`,
    'Off: cleo sentient workers off',
  ].join(' ');
}

/** What `cleo sentient workers on` asks for. */
export interface WorkerRunnerRequest {
  /** Adapter of every worker it starts; it needs a start gate. */
  adapter: string;
  /** Most workers that may run in the project at once. */
  limit: number;
  /** Most workers it starts in one day. */
  perDay?: number;
  /** The epic whose tasks it starts, or `null` for every ready task of the project. */
  epicId: string | null;
}

/**
 * Switch the background runner on, or set it anew. It also ends a pause.
 *
 * @param projectRoot - Project root.
 * @param statePath - The project's sentient state file.
 * @param request - Adapter, limits and scope.
 * @returns The switch as stored.
 * @throws CleoError for an adapter it cannot use, a limit out of range, or an epic without open work.
 */
export async function enableWorkerRunner(
  projectRoot: string,
  statePath: string,
  request: WorkerRunnerRequest,
): Promise<WorkerRunnerSwitch> {
  const { adapter: adapterId, limit, perDay = DEFAULT_RUNNER_STARTS_PER_DAY, epicId } = request;
  for (const [name, value, most] of [
    ['limit', limit, MAX_RUNNER_WORKERS],
    ['per-day', perDay, MAX_RUNNER_STARTS_PER_DAY],
  ] as const)
    if (!Number.isInteger(value) || value < 1 || value > most) {
      // @sync-invariant none:input-shape a limit outside the range is refused before any write
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `--${name} must be a whole number from 1 to ${most}.`,
        { fix: `cleo sentient workers on --adapter ${adapterId} --limit 1 --epic <id>` },
      );
    }
  if (epicId !== null) {
    const accessor = await getTaskAccessor(projectRoot);
    const closed =
      (await accessor.loadSingleTask(epicId))?.type === 'epic'
        ? await whyNothingStartsUnder(accessor, epicId)
        : `${epicId} is no epic of this project`;
    if (closed) {
      // @sync-invariant none:input-shape a scope that holds no open work is refused before any write
      throw new CleoError(ExitCode.VALIDATION_ERROR, `Nothing would start: ${closed}.`, {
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
  const runner: WorkerRunnerSwitch = {
    adapter: adapterId,
    limit,
    epicId,
    perDay,
    enabledAt: new Date().toISOString(),
    emptyEnds: 0,
    pausedReason: null,
  };
  await patchSentientState(statePath, { workerRunner: runner });
  return runner;
}

/**
 * Switch the background runner off. Workers that run go on; a start under way ends at its gate.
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
  let held = false;
  await patchSentientState(statePath, ({ stuckTasks }) => {
    const { [taskId]: entry, ...rest } = stuckTasks;
    held = entry !== undefined;
    return { stuckTasks: rest };
  });
  return held;
}

/** What the background runner is set to, and what it waits for. */
export interface WorkerRunnerStatus {
  /** The switch; `null` while it is off. */
  runner: WorkerRunnerSwitch | null;
  /** Every running worker of the project. */
  running: { taskId: string; instanceId: string; byRunner: boolean }[];
  /** Starts since midnight. Only those of the runner count against its limit. */
  startedToday: { runner: number; others: number };
  /** Tasks it starts only after `cleo sentient workers retry`. */
  held: { taskId: string; reason: string }[];
  /** Tasks it passes over for now, because their start was refused. */
  passedOver: { taskId: string; reason: string }[];
  /** All of it in one line. */
  line: string;
}

/**
 * Read what the background runner is set to, and what it waits for.
 *
 * @param projectRoot - Project root.
 * @param statePath - The project's sentient state file.
 * @param everyTask - Also look for tasks that could not be started as they are; it reads all open
 *   tasks in the scope of the switch.
 * @returns The status.
 */
export async function workerRunnerStatus(
  projectRoot: string,
  statePath: string,
  everyTask = false,
): Promise<WorkerRunnerStatus> {
  const { workerRunner: runner, stuckTasks } = await readSentientState(statePath);
  const records = await listWorkerRecords(projectRoot);
  const entries = Object.entries(stuckTasks).map(([taskId, task]) => ({
    taskId,
    reason: task.lastReason,
    held: task.nextRetryAt === NEVER,
    refused: task.refused === true && task.nextRetryAt > Date.now(),
  }));
  const unfit =
    everyTask && runner
      ? (await readyTasks(projectRoot, runner.epicId ?? undefined)).flatMap(
          (task) => whyUnfit(task) ?? [],
        )
      : [];
  return {
    runner,
    running: running(records).map(({ taskId, instanceId, runner: by }) => ({
      taskId,
      instanceId,
      byRunner: by !== undefined,
    })),
    startedToday: startsToday(records),
    held: entries.filter((e) => e.held).map(({ taskId, reason }) => ({ taskId, reason })),
    passedOver: [
      ...entries.filter((e) => e.refused).map(({ taskId, reason }) => ({ taskId, reason })),
      ...unfit,
    ],
    line: await runnerLine(runner, records, projectRoot),
  };
}

/** Why a worker for the task would be refused whatever happens, or `null`. */
function whyUnfit(task: Task): { taskId: string; reason: string } | null {
  const { allowed, message } = checkAtomicity({
    taskId: task.id,
    role: 'worker',
    declaredFiles: task.files,
    parentId: task.parentId,
    taskType: task.type,
  });
  return allowed ? null : { taskId: task.id, reason: message ?? 'its files do not allow a worker' };
}

/** Check the work of a worker that reported `complete`. */
async function verify(
  taskId: string,
  options: TickOptions,
): Promise<{ accepted: boolean; pending?: true }> {
  if (options.skipReVerify === true) return { accepted: true };
  try {
    return await (options.reVerify ?? reVerifyWorkerReport)(
      { taskId, selfReportSuccess: true, evidenceAtoms: ['tool:test'], touchedFiles: [] },
      { projectRoot: options.projectRoot },
    );
  } catch {
    // A check that breaks says nothing about the work: it is repeated, a few times.
    return { accepted: false, pending: true };
  }
}

/**
 * Settle one ended worker of the runner: the only place where an end is counted, a task is held
 * and the runner is paused.
 *
 * @returns What became of it, or `null` while its check has to wait.
 */
async function settleWorker(
  worker: WorkerRecord,
  options: TickOptions,
  receipts: WorkerEndReceipts,
): Promise<TickOutcome | null> {
  const { taskId, instanceId } = worker;
  const { projectRoot, statePath } = options;
  const earlier = (await readSentientState(statePath)).stuckTasks[taskId];
  const mine = earlier?.worker === instanceId ? earlier : undefined;
  if (mine && mine.pendingVerify === undefined) {
    // A turn died after it stored this end and before the mark.
    await markRunnerWorkerSettled(worker.recordId, projectRoot);
    return null;
  }
  if (mine && mine.nextRetryAt > Date.now()) return null;

  const status = worker.result?.status ?? worker.exitStatus ?? 'partial';
  const attempts = earlier?.attempts ?? 0;
  const entry = (lastReason: string, nextRetryAt: number, count = attempts): StuckTaskRecord => ({
    attempts: count,
    lastFailureAt: new Date().toISOString(),
    nextRetryAt,
    lastReason,
    worker: instanceId,
  });
  const verdict = status === 'complete' ? await verify(taskId, options) : undefined;
  if (verdict?.pending && (mine?.pendingVerify ?? 0) < MAX_PENDING_VERIFY) {
    const count = (mine?.pendingVerify ?? 0) + 1;
    const wait = Math.min(
      (RETRY_BACKOFF_MS[0] ?? 30_000) * 2 ** (count - 1),
      PENDING_VERIFY_MAX_BACKOFF_MS,
    );
    const reason = `the work of ${instanceId} could not be checked yet (${count} of ${MAX_PENDING_VERIFY})`;
    // The record keeps its mark off: the task stays taken until the check has an answer.
    await patchSentientState(statePath, ({ stuckTasks }) => ({
      stuckTasks: {
        ...stuckTasks,
        [taskId]: { ...entry(reason, Date.now() + wait), pendingVerify: count },
      },
    }));
    return { kind: 'backoff', taskId, detail: reason };
  }

  const task = await (await getTaskAccessor(projectRoot)).loadSingleTask(taskId);
  const closed = task ? TERMINAL_TASK_STATUSES.has(task.status) : true;
  const again = `look at ${taskId}, then cleo sentient workers retry ${taskId}`;
  let next: StuckTaskRecord | null;
  if (verdict)
    next = verdict.accepted
      ? closed
        ? null
        : entry(`worker ${instanceId} finished; the task is still open`, NEVER)
      : entry(
          `worker ${instanceId} reported complete, but its work ${verdict.pending ? 'could not be checked' : 'failed the check'}; ${again}`,
          NEVER,
        );
  else if (closed) next = null;
  else if (status === 'failed') {
    const count = attempts + 1;
    const wait = RETRY_BACKOFF_MS[count - 1] ?? NEVER;
    next = entry(
      `worker ${instanceId} failed (${count} of ${MAX_TASK_ATTEMPTS}); ${again}`,
      count >= MAX_TASK_ATTEMPTS ? NEVER : Date.now() + wait,
      count,
    );
  } else next = entry(`worker ${instanceId} ended ${status}; ${again}`, NEVER);

  const success = verdict?.accepted === true;
  const failure = verdict?.accepted === false || status === 'failed';
  const empty = !closed && status !== 'complete' && worker.result?.source !== 'report';
  await patchSentientState(statePath, ({ stuckTasks, stats, workerRunner }) => {
    const { [taskId]: _replaced, ...others } = stuckTasks;
    const emptyEnds = empty ? (workerRunner?.emptyEnds ?? 0) + 1 : 0;
    return {
      stuckTasks: next ? { ...others, [taskId]: next } : others,
      stats: {
        ...stats,
        tasksCompleted: stats.tasksCompleted + (success ? 1 : 0),
        tasksFailed: stats.tasksFailed + (failure ? 1 : 0),
      },
      // An end under an earlier setting says nothing about this one.
      ...(workerRunner && worker.runnerSwitch === workerRunner.enabledAt
        ? {
            workerRunner: {
              ...workerRunner,
              emptyEnds,
              pausedReason:
                workerRunner.pausedReason ??
                (emptyEnds >= RUNNER_EMPTY_ENDS
                  ? `${emptyEnds} workers in a row ended without a result, last for ${taskId}; check that ${workerRunner.adapter} works and is logged in, then switch on again`
                  : null),
            },
          }
        : {}),
    };
  });
  await markRunnerWorkerSettled(worker.recordId, projectRoot);
  if (success) await receipts.succeeded(taskId);
  if (failure) await receipts.failed(taskId, next?.attempts ?? 0, next?.lastReason ?? status);
  if (success)
    return { kind: 'success', taskId, detail: `worker ${instanceId} finished ${taskId}` };
  return next
    ? { kind: next.nextRetryAt === NEVER ? 'stuck' : 'failure', taskId, detail: next.lastReason }
    : { kind: 'waiting', taskId, detail: `worker ${instanceId} ended; ${taskId} is closed` };
}

/** Codes of a start that did not happen for a reason that is not the task's. */
const WAITING_CODES: ReadonlySet<string> = new Set([
  'E_RUNNER_STOPPED',
  'E_SPAWN_QUEUED',
  'E_SPAWN_LANE_UNAVAILABLE',
  'E_RESOURCE_DEFERRED',
  'E_RESOURCE_EXTERNAL_PRESSURE',
]);

/** Start one worker, as `cleo orchestrate spawn-execute --no-auto-complete` does. */
async function startWorker(
  taskId: string,
  runner: WorkerRunnerSwitch,
  options: TickOptions,
  wanted: () => Promise<boolean>,
): Promise<TickOutcome> {
  const { projectRoot, statePath } = options;
  await patchSentientState(statePath, ({ stats }) => ({
    activeTaskId: taskId,
    stats: { ...stats, tasksPicked: stats.tasksPicked + 1 },
  }));
  try {
    const { orchestrateSpawnExecute } = await import('../orchestrate/spawn-ops.js');
    const answer = await orchestrateSpawnExecute(
      taskId,
      runner.adapter,
      undefined,
      projectRoot,
      undefined,
      { autoComplete: false, byRunner: { switchedOnAt: runner.enabledAt, wanted } },
    );
    if (answer.success) {
      const { status, instanceId } = answer.data as { status?: string; instanceId?: string };
      // Its record has the end, and the next turn settles it; an answer never counts as one.
      return status === 'failed'
        ? { kind: 'failure', taskId, detail: `${runner.adapter} did not start a worker` }
        : { kind: 'started', taskId, detail: `worker ${instanceId} was started for ${taskId}` };
    }
    const reason = answer.error?.message ?? 'the start was refused';
    if (WAITING_CODES.has(String(answer.error?.code)))
      return { kind: 'waiting', taskId, detail: reason };
    // Passed over for a while, so that one task that cannot start does not hold up the others.
    await patchSentientState(statePath, ({ stuckTasks }) => ({
      stuckTasks: {
        ...stuckTasks,
        [taskId]: {
          attempts: stuckTasks[taskId]?.attempts ?? 0,
          lastFailureAt: new Date().toISOString(),
          nextRetryAt: Date.now() + REFUSED_WAIT_MS,
          lastReason: reason.slice(0, 500),
          refused: true,
        },
      },
    }));
    return { kind: 'failure', taskId, detail: reason };
  } finally {
    await patchSentientState(statePath, { activeTaskId: null });
  }
}

const OFF: TickOutcome = {
  kind: 'off',
  taskId: null,
  detail:
    'no worker starts: cleo sentient workers on --adapter <name> --limit <number> --epic <id>',
};

/**
 * One turn of the background runner. Ended workers are settled also while it is off or paused.
 *
 * @param options - The tick's options.
 * @param receipts - What the tick writes to memory about an end.
 * @returns What the turn did last.
 */
export async function runWorkerTurn(
  options: TickOptions,
  receipts: WorkerEndReceipts,
): Promise<TickOutcome> {
  const { projectRoot, statePath } = options;
  const setting = async () => (await readSentientState(statePath)).workerRunner;
  if (
    !(await setting()) &&
    !(await listWorkerRecords(projectRoot)).some((record) => record.runner === 'open')
  )
    return OFF;

  // One turn at a time: two would both count the same free place.
  mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
  let lost = false;
  let unlock: () => Promise<void>;
  try {
    unlock = await acquireLock(join(projectRoot, '.cleo', 'worker-runner'), {
      retries: 0,
      stale: 60_000,
      onCompromised: () => {
        lost = true;
      },
    });
  } catch {
    return { kind: 'waiting', taskId: null, detail: 'another turn of the runner is under way' };
  }
  /** Whether the setting still stands under which a worker was, or is to be, started. */
  const stands = async (enabledAt: string | undefined): Promise<boolean> => {
    const { workerRunner, killSwitch } = await readSentientState(statePath);
    return (
      !lost && !killSwitch && !workerRunner?.pausedReason && workerRunner?.enabledAt === enabledAt
    );
  };
  try {
    await reconcileWorkerExits(projectRoot, undefined, async (record) =>
      record.runner ? stands(record.runnerSwitch) : (await setting()) !== null,
    );
    let last: TickOutcome | null = null;
    for (const worker of unsettled(await listWorkerRecords(projectRoot)))
      last = (await settleWorker(worker, options, receipts)) ?? last;

    // Read again: settling can take minutes, and it can pause the runner.
    const runner = await setting();
    if (!runner) return last ?? OFF;
    const records = await listWorkerRecords(projectRoot);
    const why = await whyNobodyStarts(runner, records, projectRoot);
    if (why) return last ?? { kind: 'waiting', taskId: null, detail: why.reason };

    const { stuckTasks } = await readSentientState(statePath);
    // Held by a session, or left by one: who takes that over is decided by a lead, with proof.
    const claimed = (await getDb(projectRoot))
      .select({ id: tasksTasks.id })
      .from(tasksTasks)
      .where(isNotNull(tasksTasks.claimedBySession))
      .all();
    const taken = new Set([
      ...[...running(records), ...unsettled(records)].map((worker) => worker.taskId),
      ...claimed.map(({ id }) => id),
    ]);
    const within = runner.epicId ?? options.scopeEpicId ?? options.scopeSagaId;
    const task = (await readyTasks(projectRoot, within)).find(
      (ready) =>
        !taken.has(ready.id) &&
        (stuckTasks[ready.id]?.nextRetryAt ?? 0) <= Date.now() &&
        whyUnfit(ready) === null,
    );
    if (!task) return last ?? { kind: 'no-task', taskId: null, detail: 'no task can be started' };
    return await startWorker(task.id, runner, options, () => stands(runner.enabledAt));
  } finally {
    await unlock().catch(() => undefined);
  }
}
