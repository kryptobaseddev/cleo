/**
 * The background runner: one turn starts at most one worker, and never waits for it (T16849).
 *
 * A turn looks at the worker records first. It finishes or takes back a start that was cut off,
 * settles every worker of its own that has ended, and only then starts the next one, while the
 * limits allow it. The records are the one truth: a turn that dies is picked up by the next.
 *
 * What follows from an end is decided in {@link settleWorker} and nowhere else, and one write to the
 * record of that worker both stores it and settles the end. Until then the task cannot be started,
 * so no way out of a turn can lead to a second payment. Holds, failures, starts and a pause are
 * all read from the records; the state file holds only the switch, so losing it loses no hold.
 *
 * Starting workers costs money, so it is off until somebody names an adapter and the limits.
 *
 * @module sentient/worker-runner
 * @task T16849
 */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Task } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { isNotNull } from 'drizzle-orm';
import { CleoError } from '../errors.js';
import { laneLimits } from '../orchestrate/lane-admission.js';
import {
  askWatcher,
  endWorkerProcess,
  leftSomething,
  readWorkerUsage,
  removeWorkerOutput,
} from '../orchestrate/worker-limits.js';
import {
  assessWorkerProcess,
  listWorkerRecords,
  type RunnerEnd,
  reconcileWorkerExits,
  releaseRunnerTask,
  saveRunnerCheck,
  settleRunnerWorker,
  type WorkerRecord,
} from '../orchestrate/worker-records.js';
import { reVerifyWorkerReport } from '../orchestrate/worker-verify.js';
import { checkAtomicity } from '../orchestration/atomicity.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { acquireLock } from '../store/lock.js';
import { probePidLiveness } from '../store/pid-alive.js';
import { tasksTasks } from '../store/schema/cleo-project/tasks-core.js';
import { getDb } from '../store/sqlite.js';
import {
  patchSentientState,
  readSentientState,
  type SentientState,
  type WorkerRunnerSwitch,
} from './state.js';
import { readyTasks, whyNothingStartsUnder } from './task-picker.js';
import {
  MAX_PENDING_VERIFY,
  PENDING_VERIFY_MAX_BACKOFF_MS,
  RETRY_BACKOFF_MS,
  type TickOptions,
  type TickOutcome,
} from './tick.js';

/** The most workers the switch accepts. */
export const MAX_RUNNER_WORKERS = 10;

/** How many workers it starts in 24 hours when nobody says another number. */
export const DEFAULT_RUNNER_STARTS_PER_DAY = 10;

/** The most starts in 24 hours the switch accepts. */
export const MAX_RUNNER_STARTS_PER_DAY = 100;

/** Most US dollars for one worker the switch accepts. There is no default: somebody must say it. */
export const MAX_RUNNER_USD = 100;

/** How long one worker may run when nobody says another number, and the longest the switch accepts. */
export const DEFAULT_RUNNER_MINUTES = 30;
export const MAX_RUNNER_MINUTES = 480;

/** So many workers in a row that end without a result stop the runner: the fault is not the task. */
export const RUNNER_EMPTY_ENDS = 3;

/** So many workers of one task may fail; the second failure that was paid for tells enough. */
export const RUNNER_ATTEMPTS = 2;

/** A daemon writes its state every five minutes; after three of them in silence none is at work. */
const DAEMON_SILENCE_MS = 15 * 60_000;

/** A work loop leaves no process number, but a tick every half minute. */
const LOOP_SILENCE_MS = 2 * 60_000;

const DAY_MS = 24 * 60 * 60_000;

/** How long a task whose start was refused is passed over. Nothing was paid for it. */
const REFUSED_WAIT_MS = 30 * 60_000;

/** `nextRetryAt` of a task an earlier daemon gave up; `retry` frees it as well. */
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

/** How long a worker may take to leave, and what it started after it, once its end is on record. */
const LEAVES_WITHIN_MS = 90_000;

/** Whether an ended worker is still leaving, or left something behind that its watcher will end. */
function leaving({ pid, stoppedAt }: WorkerRecord): boolean {
  return Date.parse(stoppedAt ?? '') > Date.now() - LEAVES_WITHIN_MS && leftSomething(pid);
}

/** Starts of the last 24 hours, from the stored records: by the runner, and by somebody else. */
function recentStarts(records: readonly WorkerRecord[]): { runner: number; others: number } {
  const recent = records.filter((record) => Date.parse(record.startedAt) > Date.now() - DAY_MS);
  const byRunner = recent.filter((record) => record.runner !== undefined).length;
  return { runner: byRunner, others: recent.length - byRunner };
}

/** What all its workers of one day may use together, in US dollars; an estimate like its parts. */
function mostPerDay({ maxUsd, perDay }: WorkerRunnerSwitch): number {
  return Number((maxUsd * perDay).toFixed(2));
}

/** What the workers of the runner used that ended in the last 24 hours, or still run. */
export interface RecentUse {
  /** Sum of the known figures in US dollars, by the harness's own estimate. */
  usd: number;
  /** Ended workers with a figure, and without one. */
  known: number;
  unknown: number;
  /** Workers that run: their cost is not known yet. */
  running: number;
}

function recentUse(records: readonly WorkerRecord[]): RecentUse {
  const use: RecentUse = { usd: 0, known: 0, unknown: 0, running: 0 };
  for (const { runner, runnerEnd, stoppedAt } of records) {
    if (!runner) continue;
    if (stoppedAt === null) use.running += 1;
    else if (Date.parse(stoppedAt) > Date.now() - DAY_MS) {
      if (typeof runnerEnd?.usd === 'number') {
        use.usd += runnerEnd.usd;
        use.known += 1;
      } else use.unknown += 1;
    }
  }
  return use;
}

/** {@link RecentUse} in words; an unknown figure is never a zero. */
function useInWords({ usd, known, unknown, running: open }: RecentUse): string {
  const parts = [
    ...(known > 0 ? [`about $${usd.toFixed(2)} for ${known} ended worker(s)`] : []),
    ...(unknown > 0 ? [`unknown for ${unknown} ended worker(s)`] : []),
    ...(open > 0 ? [`not known yet for ${open} that run`] : []),
  ];
  return `Cost in 24 hours: ${parts.length > 0 ? parts.join(', ') : 'nothing ran'}.`;
}

/**
 * What the last settled end of each task says about its next start; nothing after a `retry`. The
 * last is the one with the highest attempt: the clock can be set back, that number only grows.
 */
function lastEnds(records: readonly WorkerRecord[]): Map<string, RunnerEnd> {
  const ends = new Map<string, RunnerEnd>();
  for (const record of [...records].sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0))) {
    if (!record.runnerEnd) continue;
    if (record.runnerEnd.released) ends.delete(record.taskId);
    else ends.set(record.taskId, record.runnerEnd);
  }
  return ends;
}

/** Why the runner is paused under this setting: too many empty ends in a row at any time. */
function whyPaused(runner: WorkerRunnerSwitch, records: readonly WorkerRecord[]): string | null {
  const ended = records
    .filter((record) => record.runnerSwitch === runner.enabledAt && record.runnerEnd)
    .sort((a, b) => String(a.stoppedAt).localeCompare(String(b.stoppedAt)));
  let empty = 0;
  for (const { runnerEnd, taskId } of ended) {
    empty = runnerEnd?.empty ? empty + 1 : 0;
    if (empty >= RUNNER_EMPTY_ENDS)
      return `${empty} workers in a row ended without a result, last for ${taskId}; check that ${runner.adapter} works and is logged in, then switch on again`;
  }
  return null;
}

/** Why the runner may start nobody now although it is on, or `null`. */
async function whyNobodyStarts(
  runner: WorkerRunnerSwitch,
  records: readonly WorkerRecord[],
  projectRoot: string,
): Promise<{ stopped: boolean; reason: string } | null> {
  const paused = whyPaused(runner, records);
  if (paused) return { stopped: true, reason: paused };
  const closed = runner.epicId
    ? await whyNothingStartsUnder(await getTaskAccessor(projectRoot), runner.epicId)
    : null;
  if (closed) return { stopped: true, reason: closed };
  const open = running(records).length + unsettled(records).filter(leaving).length;
  if (open >= runner.limit)
    return { stopped: false, reason: `${open} of at most ${runner.limit} workers run` };
  const recent = recentStarts(records).runner;
  return recent >= runner.perDay
    ? { stopped: false, reason: `${recent} of ${runner.perDay} starts in 24 hours are used` }
    : null;
}

/** Whether a daemon, or `cleo agent work --execute`, runs ticks for this project. */
function ticks({ pid, startedAt, lastTickAt, lastCronFiredAt }: SentientState): boolean {
  if (Date.parse(lastTickAt ?? '') > Date.now() - LOOP_SILENCE_MS) return true;
  const beats = [startedAt, lastTickAt, lastCronFiredAt].map((at) => Date.parse(at ?? '') || 0);
  return (
    pid !== null &&
    probePidLiveness(pid) !== 'gone' &&
    Math.max(...beats) > Date.now() - DAEMON_SILENCE_MS
  );
}

/** The one line that says whether workers start by themselves, and what stops them. */
async function runnerLine(
  state: SentientState,
  records: readonly WorkerRecord[],
  projectRoot: string,
): Promise<string> {
  const { workerRunner: runner } = state;
  const open = running(records).length;
  const use = recentUse(records);
  if (!runner)
    return [
      'Background workers are off.',
      use.running > 0
        ? `${use.running} of them still running; end them with: cleo sentient workers off --now.`
        : 'None of them is running.',
      ...(open > use.running
        ? [`${open - use.running} worker(s) started by hand are running.`]
        : []),
      useInWords(use),
    ].join(' ');
  const why = await whyNobodyStarts(runner, records, projectRoot);
  const recent = recentStarts(records);
  const { maxPerLane } = await laneLimits(projectRoot);
  const lane =
    runner.limit > maxPerLane
      ? ` (but never more than ${maxPerLane}, the lane limit orchestrate.maxPerLane)`
      : '';
  const others = recent.others > 0 ? ` (${recent.others} more started by hand)` : '';
  return [
    whyPaused(runner, records)
      ? `Background workers are PAUSED: ${why?.reason}.`
      : `Background workers are ON${why?.stopped ? `, but nothing starts: ${why.reason}` : ''}.`,
    `${runner.adapter}, ${runner.epicId ? `epic ${runner.epicId}` : 'EVERY ready task'},`,
    `${open} of at most ${runner.limit}${lane} run now,`,
    `${recent.runner} of ${runner.perDay} started in 24 hours${others}.`,
    `At most about $${runner.maxUsd} and ${runner.maxMinutes} minutes per worker, ${runner.perDay} start(s) a day, so about $${mostPerDay(runner)} a day.`,
    useInWords(use),
    ...(ticks(state)
      ? []
      : [
          'No daemon is at work for this project, so nothing starts by itself: cleo sentient start.',
        ]),
    'Off: cleo sentient workers off',
  ].join(' ');
}

/**
 * Why an epic holds nothing that could be started.
 *
 * @param projectRoot - Project root.
 * @param epicId - The epic that was named.
 * @returns The reason, or `null` for an open epic of this project.
 */
export async function whyNoOpenEpic(projectRoot: string, epicId: string): Promise<string | null> {
  const accessor = await getTaskAccessor(projectRoot);
  return (await accessor.loadSingleTask(epicId))?.type === 'epic'
    ? whyNothingStartsUnder(accessor, epicId)
    : `${epicId} is no epic of this project`;
}

/** What `cleo sentient workers on` asks for. */
export interface WorkerRunnerRequest {
  /** Adapter of every worker it starts; it needs a start gate. */
  adapter: string;
  /** Most workers that may run in the project at once. */
  limit: number;
  /** Most workers it starts in 24 hours. */
  perDay?: number;
  /** US dollars one worker may use; there is no default. */
  maxUsd: number;
  /** Minutes one worker may run. */
  maxMinutes?: number;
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
  const { maxUsd, maxMinutes = DEFAULT_RUNNER_MINUTES } = request;
  const fix = `cleo sentient workers on --adapter ${adapterId} --limit 1 --max-usd <dollars> --epic <id>`;
  if (!(maxUsd >= 0.01 && maxUsd <= MAX_RUNNER_USD)) {
    // @sync-invariant none:input-shape a worker without a dollar limit is refused before any write
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Say what one worker may cost at most: --max-usd, from 0.01 to ${MAX_RUNNER_USD} dollars.`,
      { fix },
    );
  }
  for (const [name, value, most] of [
    ['limit', limit, MAX_RUNNER_WORKERS],
    ['per-day', perDay, MAX_RUNNER_STARTS_PER_DAY],
    ['max-minutes', maxMinutes, MAX_RUNNER_MINUTES],
  ] as const)
    if (!Number.isInteger(value) || value < 1 || value > most) {
      // @sync-invariant none:input-shape a limit outside the range is refused before any write
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `--${name} must be a whole number from 1 to ${most}.`,
        { fix },
      );
    }
  if (epicId !== null) {
    const closed = await whyNoOpenEpic(projectRoot, epicId);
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
  if (!adapter?.startGate || !adapter.workerLimits) {
    const { startGateRefusal, workerLimitsRefusal } = await import('../orchestrate/spawn-ops.js');
    const why = adapter?.startGate ? workerLimitsRefusal : startGateRefusal;
    // @sync-invariant none:input-shape an adapter the runner cannot use is refused before any write
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      adapter ? why(adapterId) : `There is no spawn adapter ${adapterId} here.`,
      { fix: 'Name claude-code, on macOS or Linux.' },
    );
  }
  // The picker reads the store of this project: a wrong folder is refused here, not at every tick.
  await listWorkerRecords(projectRoot);
  const runner: WorkerRunnerSwitch = {
    adapter: adapterId,
    limit,
    epicId,
    perDay,
    maxUsd,
    maxMinutes,
    enabledAt: new Date().toISOString(),
  };
  await patchSentientState(statePath, { workerRunner: runner });
  return runner;
}

/** Held while a start is being decided: from the last look at the switch until the gate is open. */
function lockDecision(statePath: string): Promise<() => Promise<void>> {
  return acquireLock(join(dirname(statePath), 'worker-runner-start'), {
    retries: 30,
    stale: 10_000,
    onCompromised: () => undefined,
  });
}

/**
 * Switch the background runner off. Workers that run go on. It returns once a start that was being
 * decided is either through or withdrawn: nobody starts after that.
 *
 * @param statePath - The project's sentient state file.
 * @throws CleoError when such a start takes too long; the runner is off all the same.
 */
export async function disableWorkerRunner(statePath: string): Promise<void> {
  await patchSentientState(statePath, { workerRunner: null });
  let decided: () => Promise<void>;
  try {
    decided = await lockDecision(statePath);
  } catch (cause) {
    // @sync-invariant none:local-only the switch is off already; only the last start is not known
    throw new CleoError(
      ExitCode.LOCK_TIMEOUT,
      'Background workers are off, but the start of one worker was not decided in time.',
      { fix: 'See whether it runs: cleo sentient workers status', cause },
    );
  }
  await decided();
}

/** What `cleo sentient workers off --now` did with one worker. */
export interface EndedRunnerWorker {
  taskId: string;
  instanceId: string;
  /** `asked`: it left when it was told to. `killed`: it did not. `null`: it may still run. */
  how: 'asked' | 'killed' | null;
}

/**
 * Switch the background runner off and end its workers, each with everything it started. Their tasks
 * are held. Workers that somebody started by hand go on.
 *
 * @param projectRoot - Project root.
 * @param statePath - The project's sentient state file.
 * @returns Every worker that ran, and what became of it.
 */
export async function endRunnerWorkers(
  projectRoot: string,
  statePath: string,
): Promise<EndedRunnerWorker[]> {
  await disableWorkerRunner(statePath);
  const records = await listWorkerRecords(projectRoot);
  const mine = [...running(records), ...unsettled(records).filter(leaving)].filter((r) => r.runner);
  const ended = await Promise.all(
    mine.map(async ({ recordId, taskId, instanceId }): Promise<EndedRunnerWorker> => {
      let how: EndedRunnerWorker['how'] = null;
      // A start that was let through a moment ago still belongs to its starter for a short while.
      for (const end = Date.now() + 15_000; ; ) {
        const record = (await listWorkerRecords(projectRoot)).find((r) => r.recordId === recordId);
        if (!record) return { taskId, instanceId, how: 'asked' };
        const state = await assessWorkerProcess(record, projectRoot);
        const { pid } = record;
        if (pid !== null && state !== 'starting' && (state === 'running' || leftSomething(pid))) {
          how = await askWatcher(pid, projectRoot, instanceId);
          // Without an answer the worker itself is ended, and it is still named as one that may run.
          if (how === null && state === 'running')
            await endWorkerProcess(
              pid,
              async () => (await assessWorkerProcess(record, projectRoot)) === 'running',
            );
          break;
        }
        if (record.stoppedAt !== null) how = 'asked';
        else if (state === 'gone' || state === 'never-ran') how = 'asked';
        if (how !== null || Date.now() >= end) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return { taskId, instanceId, how };
    }),
  );
  await reconcileWorkerExits(projectRoot);
  const names = new Set(mine.map((record) => record.recordId));
  // One that reported its work complete is checked and settled by the next turn, as always.
  for (const worker of unsettled(await listWorkerRecords(projectRoot)))
    if (names.has(worker.recordId) && endStatus(worker) !== 'complete')
      await storeEnd(
        worker,
        projectRoot,
        undefined,
        'was ended with cleo sentient workers off --now',
      );
  return ended;
}

/**
 * Let the runner start a task again that it holds, would try later or passes over.
 *
 * @param projectRoot - Project root.
 * @param statePath - The project's sentient state file.
 * @param taskId - The task.
 * @returns `false` when nothing kept it.
 */
export async function retryRunnerTask(
  projectRoot: string,
  statePath: string,
  taskId: string,
): Promise<boolean> {
  let kept = await releaseRunnerTask(taskId, projectRoot);
  await patchSentientState(statePath, ({ stuckTasks }) => {
    const { [taskId]: entry, ...rest } = stuckTasks;
    kept ||= entry !== undefined;
    return { stuckTasks: rest };
  });
  return kept;
}

/** What the background runner is set to, and what it waits for. */
export interface WorkerRunnerStatus {
  /** The switch; `null` while it is off. */
  runner: WorkerRunnerSwitch | null;
  /** Every running worker of the project. */
  running: { taskId: string; instanceId: string; byRunner: boolean }[];
  /** Starts of the last 24 hours. Only those of the runner count against its limit. */
  recentStarts: { runner: number; others: number };
  /** What its workers used in the last 24 hours. */
  recentUse: RecentUse;
  /** About what all its workers of one day may use together, in US dollars; `null` while it is off. */
  mostUsdPerDay: number | null;
  /** Tasks it starts only after `cleo sentient workers retry`. */
  held: { taskId: string; reason: string }[];
  /** Tasks it passes over for now: their start was refused, or is tried again later. */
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
  const state = await readSentientState(statePath);
  const { workerRunner: runner, stuckTasks } = state;
  const records = await listWorkerRecords(projectRoot);
  const kept = [
    ...[...lastEnds(records)].map(([taskId, end]) => ({
      taskId,
      reason: end.reason,
      until: end.outcome === 'held' ? NEVER : (end.retryAt ?? 0),
    })),
    ...Object.entries(stuckTasks).map(([taskId, entry]) => ({
      taskId,
      reason: entry.lastReason,
      until: entry.nextRetryAt,
    })),
  ].filter(({ until }) => until > Date.now());
  const closed = new Set(
    (
      await (
        await getTaskAccessor(projectRoot)
      ).loadTasks(
        kept.map(({ taskId }) => taskId),
        { summary: true },
      )
    )
      .filter((task) => TERMINAL_TASK_STATUSES.has(task.status))
      .map((task) => task.id),
  );
  const keptOpen = kept.filter(({ taskId }) => !closed.has(taskId));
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
    recentStarts: recentStarts(records),
    recentUse: recentUse(records),
    mostUsdPerDay: runner && mostPerDay(runner),
    held: keptOpen
      .filter(({ until }) => until === NEVER)
      .map(({ taskId, reason }) => ({ taskId, reason })),
    passedOver: [
      ...keptOpen
        .filter(({ until }) => until !== NEVER)
        .map(({ taskId, reason }) => ({ taskId, reason })),
      ...unfit,
    ],
    line: await runnerLine(state, records, projectRoot),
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

/** How a worker ended: by its own report, else by what its task says. */
function endStatus(worker: WorkerRecord): 'complete' | 'partial' | 'blocked' | 'failed' {
  return worker.result?.status ?? worker.exitStatus ?? 'partial';
}

/** What follows from an end, but for the check of finished work that cannot run yet. */
function judgeEnd(
  worker: WorkerRecord,
  verdict: { accepted: boolean; pending?: true } | undefined,
  closed: boolean,
  failures: number,
  cut: string | null,
): RunnerEnd {
  const { taskId, instanceId } = worker;
  const status = endStatus(worker);
  const again = `look at ${taskId}, then cleo sentient workers retry ${taskId}`;
  const held = (reason: string): RunnerEnd => ({ outcome: 'held', reason, attempts: failures });
  if (verdict && !verdict.accepted)
    return held(
      `worker ${instanceId} reported complete, but its work ${verdict.pending ? 'could not be checked' : 'failed the check'}; ${again}`,
    );
  if (closed)
    return {
      outcome: 'done',
      reason: `worker ${instanceId} ended; ${taskId} is closed`,
      attempts: 0,
    };
  if (verdict) return held(`worker ${instanceId} finished; the task is still open`);
  const empty = worker.result?.source === 'report' ? {} : { empty: true as const };
  // Ended from outside: another try would only pay for the same once more.
  if (cut) return { ...held(`worker ${instanceId} ${cut}; ${again}`), ...empty };
  if (status !== 'failed')
    return { ...held(`worker ${instanceId} ended ${status}; ${again}`), ...empty };
  const retryAt = Date.now() + (RETRY_BACKOFF_MS[0] ?? 30_000);
  // No process was let through the gate, so nothing was paid for.
  if (worker.pid === null)
    return {
      outcome: 'retry',
      reason: `the start of worker ${instanceId} did not succeed`,
      attempts: failures,
      retryAt,
      ...empty,
    };
  const attempts = failures + 1;
  const reason = `worker ${instanceId} failed (${attempts} of ${RUNNER_ATTEMPTS}); ${again}`;
  return attempts < RUNNER_ATTEMPTS
    ? { outcome: 'retry', reason, attempts, retryAt, ...empty }
    : { outcome: 'held', reason, attempts, ...empty };
}

/** Why a limit ended the worker, for {@link judgeEnd}. */
const LIMIT_REASONS = {
  time: 'was ended: it ran over its time limit',
  dollar: 'ended at its dollar limit',
} as const;

/**
 * Judge an end and store it with what the worker used, in one write.
 *
 * @returns The stored end, or `null` when somebody settled it before.
 */
async function storeEnd(
  worker: WorkerRecord,
  projectRoot: string,
  verdict?: { accepted: boolean; pending?: true },
  cutBy?: string,
): Promise<RunnerEnd | null> {
  const { taskId, instanceId, recordId, startedAt, stoppedAt } = worker;
  const task = await (await getTaskAccessor(projectRoot)).loadSingleTask(taskId);
  const closed = task ? TERMINAL_TASK_STATUSES.has(task.status) : true;
  const failures = lastEnds(await listWorkerRecords(projectRoot)).get(taskId)?.attempts ?? 0;
  const { usd, limit } = readWorkerUsage(projectRoot, instanceId);
  const cut = cutBy ?? (limit ? LIMIT_REASONS[limit] : null);
  const end: RunnerEnd = {
    ...judgeEnd(worker, verdict, closed, failures, cut),
    // A start that never got through the gate cost nothing, and that is known.
    usd: worker.pid === null ? 0 : usd,
    durationMs: Math.max(0, Date.parse(stoppedAt ?? '') - Date.parse(startedAt)),
  };
  if (!(await settleRunnerWorker(recordId, end, projectRoot))) return null;
  removeWorkerOutput(projectRoot, instanceId);
  return end;
}

/**
 * Settle one ended worker of the runner: the only place where an end is counted and a task held.
 *
 * @returns What became of it, or `null` when there is nothing to do yet or any more.
 */
async function settleWorker(
  worker: WorkerRecord,
  options: TickOptions,
  receipts: WorkerEndReceipts,
): Promise<TickOutcome | null> {
  const { taskId, instanceId, recordId, runnerCheck } = worker;
  const { projectRoot, statePath } = options;
  if (runnerCheck && runnerCheck.nextAt > Date.now()) return null;
  if (leaving(worker)) return null;
  const complete = endStatus(worker) === 'complete';
  const verdict = complete ? await verify(taskId, options) : undefined;
  const count = (runnerCheck?.count ?? 0) + 1;
  if (verdict?.pending && count <= MAX_PENDING_VERIFY) {
    const wait = (RETRY_BACKOFF_MS[0] ?? 30_000) * 2 ** (count - 1);
    await saveRunnerCheck(
      recordId,
      { count, nextAt: Date.now() + Math.min(wait, PENDING_VERIFY_MAX_BACKOFF_MS) },
      projectRoot,
    );
    const detail = `the work of ${instanceId} could not be checked yet (${count} of ${MAX_PENDING_VERIFY})`;
    return { kind: 'backoff', taskId, detail };
  }

  const end = await storeEnd(worker, projectRoot, verdict);
  if (!end) return null;

  // Figures and memory: a turn that dies here loses a count, and never doubles one.
  const success = verdict?.accepted === true;
  const failure = verdict ? !success : worker.result?.status === 'failed';
  await patchSentientState(statePath, ({ stats }) => ({
    stats: {
      ...stats,
      tasksCompleted: stats.tasksCompleted + (success ? 1 : 0),
      tasksFailed: stats.tasksFailed + (failure ? 1 : 0),
    },
  }));
  if (success) await receipts.succeeded(taskId);
  if (failure) await receipts.failed(taskId, end.attempts, end.reason);
  if (success)
    return { kind: 'success', taskId, detail: `worker ${instanceId} finished ${taskId}` };
  const kinds = { done: 'waiting', held: 'stuck', retry: 'failure' } as const;
  return { kind: kinds[end.outcome], taskId, detail: end.reason };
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
  asks: {
    wanted: () => Promise<boolean>;
    admit: () => Promise<(() => Promise<void>) | null>;
  },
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
      {
        autoComplete: false,
        byRunner: {
          switchedOnAt: runner.enabledAt,
          maxUsd: runner.maxUsd,
          maxMinutes: runner.maxMinutes,
          ...asks,
        },
      },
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

/**
 * The task the next worker would be started for. It only reads.
 *
 * @param projectRoot - Project root.
 * @param statePath - The project's sentient state file.
 * @param within - Only tasks below this epic or saga.
 * @returns The task, or `undefined` when none can be started.
 */
export async function nextWorkerTask(
  projectRoot: string,
  statePath: string,
  within?: string,
): Promise<Task | undefined> {
  const { stuckTasks } = await readSentientState(statePath);
  const records = await listWorkerRecords(projectRoot);
  const ends = lastEnds(records);
  const keptUntil = (id: string): number => {
    const end = ends.get(id);
    const until = end?.outcome === 'held' ? NEVER : (end?.retryAt ?? 0);
    return Math.max(until, stuckTasks[id]?.nextRetryAt ?? 0);
  };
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
  return (await readyTasks(projectRoot, within)).find(
    (ready) =>
      !taken.has(ready.id) && keptUntil(ready.id) <= Date.now() && whyUnfit(ready) === null,
  );
}

const OFF: TickOutcome = {
  kind: 'off',
  taskId: null,
  detail:
    'no worker starts: cleo sentient workers on --adapter <name> --limit <number> --max-usd <dollars> --epic <id>',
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
    return !lost && !killSwitch && workerRunner?.enabledAt === enabledAt;
  };
  /** The last look at the switch; an `off` waits until the answer is called. */
  const admit = async (enabledAt: string | undefined) => {
    const decided = await lockDecision(statePath).catch(() => null);
    if (!decided || (await stands(enabledAt))) return decided;
    await decided();
    return null;
  };
  try {
    const before = await setting();
    const paused = before && whyPaused(before, await listWorkerRecords(projectRoot));
    await reconcileWorkerExits(projectRoot, undefined, async (record, open) => {
      if (!before || paused) return false;
      const decided = await admit(record.runner ? record.runnerSwitch : before.enabledAt);
      if (!decided) return false;
      open();
      await decided();
      return true;
    });
    let last: TickOutcome | null = null;
    for (const worker of unsettled(await listWorkerRecords(projectRoot)))
      last = (await settleWorker(worker, options, receipts)) ?? last;

    // Read again: settling can take minutes, and it can pause the runner.
    const runner = await setting();
    if (!runner) return last ?? OFF;
    const records = await listWorkerRecords(projectRoot);
    const why = await whyNobodyStarts(runner, records, projectRoot);
    if (why) return last ?? { kind: 'waiting', taskId: null, detail: why.reason };

    const within = runner.epicId ?? options.scopeEpicId ?? options.scopeSagaId;
    const task = await nextWorkerTask(projectRoot, statePath, within);
    if (!task) return last ?? { kind: 'no-task', taskId: null, detail: 'no task can be started' };
    return await startWorker(task.id, runner, options, {
      wanted: () => stands(runner.enabledAt),
      admit: () => admit(runner.enabledAt),
    });
  } finally {
    await unlock().catch(() => undefined);
  }
}
