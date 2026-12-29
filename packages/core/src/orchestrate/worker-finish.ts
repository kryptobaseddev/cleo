/**
 * End a finished task's worker: its agent-session leases, its place in the lane's spawn
 * queue and, when it is still running, its process group (T14805).
 *
 * The worker's process comes from two places: an open worker record and the task's
 * agent-session lease, which carries the pid and process group too: spawn-execute records them at
 * spawn, and a packet-spawned worker records its harness on its first heartbeat.
 *
 * Safe to run twice: the second call finds nothing left. A process is signalled only
 * when it is the worker this task spawned (it started within a minute of the time
 * recorded for it, so a reused pid is left alone), is not the caller, one of its ancestors,
 * the caller's own process group or its CLEO session (a worker that completes its own task ends
 * by itself, after it has stored its report), and is not recorded by another task's lease
 * (another lane's or another task's session is never touched). Only the worker's own group is
 * signalled: a group is recorded only when the worker leads it.
 *
 * What a worker that is gone left in its group is ended too. The system gives the number of a
 * group to no new process while the group has members, so only a group that died out can have been
 * replaced by another: every member must have started between the worker's start and its end.
 * Without a recorded end, the time of the look counts as the end of the worker.
 *
 * Two ends are put off, with the record and the leases left as they are: when `ps` cannot say
 * what a process is, and when a live worker has not stored its final report yet. The second
 * waits {@link WORKER_REPORT_WAIT_MS} in a background process, never in the caller (T16366).
 *
 * @task T14805
 */

import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { boundedExecOptions } from '@cleocode/paths';
import { getLogger } from '../logger.js';
import { liveAgentLeases, releaseAgentLease } from '../resources/agent-lease.js';
import { isSafeSignalTarget, killProcessGroup, ownProcessGroup } from '../resources/safe-signal.js';
import { resolveSessionIdFromEnv } from '../sessions/session-id.js';
import { dequeueLaneSpawn } from './lane-admission.js';
import { elapsedMs } from './worker-process.js';

// Kept exported from here: the T14906 tests and callers import them from this module.
export { isSafeSignalTarget, ownProcessGroup };

/** How far a process's start may differ from its worker record's and still be that worker. */
export const WORKER_START_TOLERANCE_MS = 60_000;

/** How long a worker whose task was closed by someone else may still write its report. */
export const WORKER_REPORT_WAIT_MS = 60_000;

/** Whose leases a cleanup is about: a task's (its id) or one session's. */
export type LeaseScope = string | { readonly sessionId: string };

function inScope(
  l: { taskId: string; sessionId: string | null; projectRoot: string },
  root: string,
  scope: LeaseScope,
): boolean {
  if (l.projectRoot !== root) return false;
  return typeof scope === 'string' ? l.taskId === scope : l.sessionId === scope.sessionId;
}

/** What the cleanup touches; tests inject fakes. */
export interface EndWorkerDeps {
  /** The task's worker records; one with `stoppedAt` has ended and may have left processes. */
  readonly runningWorkers: (
    projectRoot: string,
    taskId: string,
  ) => Promise<
    ReadonlyArray<{
      instanceId: string;
      pid: number | null;
      pgid: number | null;
      startedAt: string;
      stoppedAt?: string | null;
      sessionId?: string | null;
      /** The stored record; without one the end is never put off. */
      recordId?: string;
      /** Whether the worker stored its final report. */
      reported?: boolean;
      /** Set by an earlier call that put the end off. */
      endDueAt?: string;
    }>
  >;
  /** Store when a worker is to be ended, and end it then in the background. */
  readonly putOffEnd: (
    projectRoot: string,
    taskId: string,
    recordId: string,
    dueAt: string,
  ) => Promise<void>;
  /** The worker processes recorded on the task's live leases in the project. */
  readonly leaseProcesses: (
    projectRoot: string,
    scope: LeaseScope,
  ) => ReadonlyArray<{
    pid: number | null;
    pgid: number | null;
    procStartedAtMs: number | null;
    sessionId?: string | null;
  }>;
  /** Pids and process groups recorded on any other task's live lease: never signalled. */
  readonly otherTaskProcesses: (projectRoot: string, scope: LeaseScope) => ReadonlySet<number>;
  /** Whether any process is still in the group (a group outlives its exited leader). */
  readonly groupAlive: (pgid: number) => boolean;
  /**
   * Every process in the group and when it started (epoch ms, null when `ps` gave no time), or
   * `unknown` when `ps` fails.
   */
  readonly groupMembers: (
    pgid: number,
  ) => ReadonlyArray<{ pid: number; startedMs: number | null }> | 'unknown';
  /** The caller's own process group. */
  readonly callerPgid: () => number | null;
  /** The CLEO session the caller runs as. */
  readonly callerSession: () => string | null;
  /** Close a worker record (emits SubagentStop once). */
  readonly markExited: (instanceId: string, projectRoot: string) => Promise<void>;
  /** Release the scope's leases; returns how many were released. */
  readonly releaseLeases: (projectRoot: string, scope: LeaseScope) => number;
  /** Take the task off the lane queue. */
  readonly dequeue: (projectRoot: string, taskId: string) => boolean;
  /**
   * When the process started (epoch ms), null when it is not running, or `unknown` when it runs
   * and `ps` gives no answer (a macOS sandbox refuses `ps`).
   */
  readonly processStartMs: (pid: number) => number | null | 'unknown';
  /** Whether the pid is the caller or one of its ancestors, or `unknown` when `ps` fails. */
  readonly isCallerOrAncestor: (pid: number) => boolean | 'unknown';
  /** Stop the supervised servers the scope's worker started (T15059); returns their job ids. */
  readonly stopServers: (projectRoot: string, scope: LeaseScope) => Promise<string[]>;
  /**
   * Send a signal to a pid or, negated, a process group. Returns false when the target was
   * refused as unsafe ({@link isSafeSignalTarget}); the process is then reported as left running.
   */
  readonly signal: (target: number, sig: NodeJS.Signals) => boolean;
  /** The clock. */
  readonly now: () => number;
}

/** What one cleanup did. */
export interface EndWorkerResult {
  readonly leasesReleased: number;
  readonly dequeued: boolean;
  /** Worker records closed (under `dryRun`: that would be). */
  readonly workersEnded: string[];
  /** Process groups (or pids) that were signalled (under `dryRun`: that would be). */
  readonly signalled: number[];
  /**
   * Worker processes left running: the caller itself or an ancestor, or a group whose recorded
   * leader is gone and whose members are not all proven to be the worker's.
   */
  readonly leftRunning: number[];
  /**
   * Processes whose end is put off: `report` until the worker has stored its report or its time is
   * up, `unknown` because `ps` failed, so a later call tries again. Record and leases stay.
   */
  readonly putOff: ReadonlyArray<{ target: number; reason: 'report' | 'unknown' }>;
  /** Supervised servers stopped because their dispatch ended (T15059). */
  readonly serversStopped: string[];
}

function psField(field: string, pid: number): string | null {
  try {
    return execFileSync('ps', ['-o', field + '=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/** Whether a process with this pid exists; EPERM means it does. Needs no `ps`. */
function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Start the process that ends a worker once its report is stored or its time is up. */
function startEndProcess(projectRoot: string, taskId: string): void {
  // The next `cleo orchestrate status` ends it as well, so tests start none.
  if (process.env['VITEST'] !== undefined || process.env['NODE_ENV'] === 'test') return;
  const entry = createRequire(import.meta.url).resolve(
    '@cleocode/core/orchestrate/worker-end-entry',
  );
  const child = spawn(process.execPath, [entry, projectRoot, taskId], {
    cwd: projectRoot,
    detached: true,
    stdio: 'ignore',
  });
  child.on('error', () => undefined);
  child.unref();
}

const realDeps = (): EndWorkerDeps => ({
  runningWorkers: async (projectRoot, taskId) => {
    const { listWorkerRecords } = await import('./worker-records.js');
    return (await listWorkerRecords(projectRoot))
      .filter((r) => r.taskId === taskId)
      .map((r) => ({
        instanceId: r.instanceId,
        pid: r.pid,
        pgid: r.pgid,
        startedAt: r.startedAt,
        stoppedAt: r.stoppedAt,
        sessionId: r.sessionId,
        recordId: r.recordId,
        reported: r.result?.source === 'report',
        ...(r.endDueAt ? { endDueAt: r.endDueAt } : {}),
      }));
  },
  putOffEnd: async (projectRoot, taskId, recordId, dueAt) => {
    const { saveWorkerEndDue } = await import('./worker-records.js');
    // Whoever sets the time starts the process; a second close finds it set.
    if (!(await saveWorkerEndDue(recordId, dueAt, projectRoot))) return;
    try {
      startEndProcess(projectRoot, taskId);
    } catch (err) {
      getLogger('engine:orchestrate').warn(
        { taskId, err: err instanceof Error ? err.message : String(err) },
        'worker end not scheduled; the next cleo orchestrate status ends it',
      );
    }
  },
  leaseProcesses: (projectRoot, scope) => {
    const root = resolve(projectRoot);
    return liveAgentLeases()
      .filter((l) => inScope(l, root, scope))
      .map((l) => ({
        pid: l.pid ?? null,
        pgid: l.pgid ?? null,
        procStartedAtMs: l.procStartedAtMs ?? null,
        sessionId: l.sessionId,
      }));
  },
  otherTaskProcesses: (projectRoot, scope) => {
    const root = resolve(projectRoot);
    const ids = new Set<number>();
    for (const l of liveAgentLeases()) {
      if (inScope(l, root, scope)) continue;
      if (typeof l.pid === 'number') ids.add(l.pid);
      if (typeof l.pgid === 'number') ids.add(l.pgid);
    }
    return ids;
  },
  callerPgid: () => ownProcessGroup(),
  callerSession: () => resolveSessionIdFromEnv(),
  markExited: async (instanceId, projectRoot) => {
    const { markWorkerExited } = await import('./worker-records.js');
    await markWorkerExited({ instanceId }, undefined, projectRoot);
  },
  groupAlive: (pgid) => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  groupMembers: (pgid) => {
    try {
      const table = execFileSync(
        'ps',
        ['-A', '-o', 'pid=,pgid=,etime='],
        boundedExecOptions({ encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
      );
      return table.split('\n').flatMap((line) => {
        const [pid, group, etime] = line.trim().split(/\s+/);
        if (Number(group) !== pgid) return [];
        const ms = elapsedMs(etime ?? '');
        return [{ pid: Number(pid), startedMs: ms === null ? null : Date.now() - ms }];
      });
    } catch {
      return 'unknown';
    }
  },
  releaseLeases: (projectRoot, scope) => {
    const root = resolve(projectRoot);
    const mine = liveAgentLeases().filter((l) => inScope(l, root, scope));
    for (const l of mine) releaseAgentLease(l.id);
    return mine.length;
  },
  dequeue: (projectRoot, taskId) => dequeueLaneSpawn(taskId, projectRoot),
  stopServers: async (projectRoot, scope) => {
    const { stopSupervisedServers } = await import('../resources/supervised-server.js');
    return stopSupervisedServers(projectRoot, scope);
  },
  processStartMs: (pid) => {
    const etime = psField('etime', pid);
    const ms = etime === null ? null : elapsedMs(etime);
    if (ms !== null) return Date.now() - ms;
    // `ps` fails alike for a process that is gone and when it may not run at all.
    return pidExists(pid) ? 'unknown' : null;
  },
  isCallerOrAncestor: (pid) => {
    if (ownProcessGroup() === null) return 'unknown';
    let cur = process.pid;
    for (let i = 0; i < 32 && cur > 1; i++) {
      if (cur === pid) return true;
      const ppid = psField('ppid', cur);
      if (ppid === null) return 'unknown';
      const parent = Number(ppid);
      if (!Number.isInteger(parent) || parent <= 0 || parent === cur) return false;
      cur = parent;
    }
    return cur === pid;
  },
  signal: (target, sig) => {
    if (target < 0) return killProcessGroup(-target, sig);
    if (!isSafeSignalTarget(target, { pid: process.pid, pgid: ownProcessGroup() })) return false;
    try {
      process.kill(target, sig);
    } catch {
      // already gone
    }
    return true;
  },
  now: () => Date.now(),
});

/**
 * End a finished task's worker.
 *
 * @param taskId - The finished task.
 * @param projectRoot - Its project root.
 * @param overrides - Fakes for the process table and stores (tests).
 * @param opts - `dryRun` (T15063): run every ownership check and report the groups that
 *   would be signalled, but signal nothing, close no record, release no lease and keep the
 *   queue place.
 */
export async function endTaskWorker(
  taskId: string,
  projectRoot: string,
  overrides: Partial<EndWorkerDeps> = {},
  opts: { dryRun?: boolean } = {},
): Promise<EndWorkerResult> {
  return endWorker(taskId, taskId, projectRoot, overrides, opts.dryRun === true);
}

/**
 * End the worker of a session that is being ended on purpose (`cleo session end`): the
 * processes recorded on that session's leases, by the same checks as a finished task's.
 * It does not close worker records or touch the lane queue: the task is not finished.
 *
 * @param sessionId - The session being ended.
 * @param projectRoot - Its project root.
 * @param overrides - Fakes for the process table and stores (tests).
 */
export async function endSessionWorker(
  sessionId: string,
  projectRoot: string,
  overrides: Partial<EndWorkerDeps> = {},
): Promise<EndWorkerResult> {
  return endWorker({ sessionId }, null, projectRoot, overrides, false);
}

async function endWorker(
  scope: LeaseScope,
  recordsOfTask: string | null,
  projectRoot: string,
  overrides: Partial<EndWorkerDeps>,
  dryRun: boolean,
): Promise<EndWorkerResult> {
  const root = resolve(projectRoot);
  const deps = { ...realDeps(), ...overrides };

  const signalled: number[] = [];
  const leftRunning: number[] = [];
  const putOff: Array<{ target: number; reason: 'report' | 'unknown' }> = [];
  const workersEnded: string[] = [];
  const others = deps.otherTaskProcesses(root, scope);
  const callerPgid = deps.callerPgid();
  const callerSession = deps.callerSession();
  const seen = new Set<number>();
  /** Sessions of the workers whose end is put off. */
  const waiting = new Set<string>();

  /** Whether every process in a group without its leader is what the worker left there. */
  const provenLeftovers = (
    pgid: number,
    startedMs: number,
    endedMs: number,
  ): 'yes' | 'no' | 'unknown' => {
    const leader = deps.processStartMs(pgid);
    const members = deps.groupMembers(pgid);
    if (leader === 'unknown' || members === 'unknown' || callerPgid === null) return 'unknown';
    if (leader !== null || pgid === callerPgid || others.has(pgid) || members.length === 0)
      return 'no';
    const callers = members.map(({ pid }) => deps.isCallerOrAncestor(pid));
    if (callers.includes(true)) return 'no';
    if (callers.includes('unknown')) return 'unknown';
    return members.every(
      (m) =>
        !others.has(m.pid) &&
        m.startedMs !== null &&
        m.startedMs >= startedMs - WORKER_START_TOLERANCE_MS &&
        // `ps` counts whole seconds, so a start can read up to one second late.
        m.startedMs <= endedMs + 1000,
    )
      ? 'yes'
      : 'no';
  };

  /**
   * Signal one recorded worker process when every ownership check holds.
   * Returns true when its record stays open: that worker is the caller, which still has its report
   * to store, or its end is put off.
   */
  const endProcess = (
    pid: number | null,
    pgid: number | null,
    recordedMs: number,
    sessionId: string | null | undefined,
    waitForReport = false,
    endedMs = deps.now(),
  ): boolean => {
    // Its harness may run commands outside its process tree; the session still names it.
    const own = Boolean(sessionId) && sessionId === callerSession;
    const target = pgid ?? pid;
    if (target === null || target <= 1 || seen.has(target)) return own;
    seen.add(target);
    const started = deps.processStartMs(pid ?? target);
    const ancestry = [pid ?? target, ...(pgid !== null ? [pgid] : [])].map((id) =>
      started === null || started === 'unknown' ? false : deps.isCallerOrAncestor(id),
    );
    if (own && started === 'unknown') {
      leftRunning.push(target);
      return true;
    }
    const unsure = !own && !ancestry.includes(true) && ancestry.includes('unknown');
    if (started === 'unknown' || unsure) {
      // No answer is no proof that it ended, nor whose it is.
      putOff.push({ target, reason: 'unknown' });
      return true;
    }
    const ours =
      started !== null &&
      Number.isFinite(recordedMs) &&
      Math.abs(started - recordedMs) <= WORKER_START_TOLERANCE_MS;
    if (!ours) {
      if (started !== null || pgid === null || !deps.groupAlive(pgid)) return own;
      const proof = own ? 'no' : provenLeftovers(pgid, recordedMs, endedMs);
      if (proof === 'unknown') {
        putOff.push({ target, reason: 'unknown' });
        return true;
      }
      if (proof === 'yes' && (dryRun || deps.signal(-pgid, 'SIGTERM'))) signalled.push(target);
      else leftRunning.push(target);
      return own;
    }
    if (others.has(target) || (pid !== null && others.has(pid))) return own;
    if (own || ancestry.includes(true) || (pgid !== null && pgid === callerPgid)) {
      leftRunning.push(target);
      return true;
    }
    if (waitForReport && !dryRun) {
      putOff.push({ target, reason: 'report' });
      return true;
    }
    if (!dryRun && !deps.signal(pgid !== null ? -pgid : target, 'SIGTERM')) {
      leftRunning.push(target);
      return false;
    }
    signalled.push(target);
    return false;
  };

  if (recordsOfTask !== null) {
    for (const w of await deps.runningWorkers(root, recordsOfTask)) {
      if (w.stoppedAt) {
        // Its process is gone; what it left in its group is not, until the task is finished.
        if (w.pgid !== null && deps.processStartMs(w.pid ?? w.pgid) === null) {
          const end = Date.parse(w.stoppedAt);
          endProcess(w.pid, w.pgid, Date.parse(w.startedAt), w.sessionId, false, end);
        }
        continue;
      }
      // A worker that closes its own task still runs. Its record stays open for its report, and
      // its exit closes it.
      const due = w.endDueAt;
      const wait =
        w.recordId !== undefined && !w.reported && !(due && Date.parse(due) <= deps.now());
      const before = putOff.length;
      if (endProcess(w.pid, w.pgid, Date.parse(w.startedAt), w.sessionId, wait)) {
        if (putOff.length > before) {
          if (w.sessionId) waiting.add(w.sessionId);
          if (w.recordId !== undefined && !due && !dryRun)
            await deps.putOffEnd(
              root,
              recordsOfTask,
              w.recordId,
              new Date(deps.now() + WORKER_REPORT_WAIT_MS).toISOString(),
            );
        }
        continue;
      }
      if (!dryRun) await deps.markExited(w.instanceId, root);
      workersEnded.push(w.instanceId);
    }
  }
  // The lease carries the worker's process with leadWorker.v1 off and on a packet spawn.
  for (const p of deps.leaseProcesses(root, scope)) {
    if (p.sessionId && waiting.has(p.sessionId)) continue;
    if (p.procStartedAtMs !== null) endProcess(p.pid, p.pgid, p.procStartedAtMs, p.sessionId);
  }
  if (dryRun)
    return {
      serversStopped: [],
      leasesReleased: 0,
      dequeued: false,
      workersEnded,
      signalled,
      leftRunning,
      putOff,
    };
  // T15059: servers the worker started under supervision end with its dispatch.
  const serversStopped =
    putOff.length > 0 ? [] : await deps.stopServers(root, scope).catch((): string[] => []);
  return {
    serversStopped,
    // The lease is what names the process for the next try.
    leasesReleased: putOff.length > 0 ? 0 : deps.releaseLeases(root, scope),
    dequeued: recordsOfTask !== null ? deps.dequeue(root, recordsOfTask) : false,
    workersEnded,
    signalled,
    leftRunning,
    putOff,
  };
}

/**
 * End the workers whose end was put off for their report and whose report is stored, whose process
 * is gone or whose time is up. A task that was opened again keeps its worker.
 *
 * @param projectRoot - Project root.
 * @param taskId - Only this task's workers.
 * @param overrides - Fakes for the process table and stores (tests).
 * @returns How many workers still have time, or could not be checked.
 * @task T16366
 */
export async function endDueWorkers(
  projectRoot: string,
  taskId?: string,
  overrides: Partial<EndWorkerDeps> = {},
): Promise<number> {
  const { listWorkerRecords, saveWorkerEndDue } = await import('./worker-records.js');
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const waiting = (await listWorkerRecords(projectRoot)).filter(
    (r) => r.stoppedAt === null && r.endDueAt && (taskId === undefined || r.taskId === taskId),
  );
  let left = 0;
  for (const record of waiting) {
    const task = await (await getTaskAccessor(projectRoot)).loadSingleTask(record.taskId);
    if (task && !['done', 'cancelled', 'archived'].includes(task.status)) {
      await saveWorkerEndDue(record.recordId, null, projectRoot);
      continue;
    }
    left += (await endTaskWorker(record.taskId, projectRoot, overrides)).putOff.length;
  }
  return left;
}
