/**
 * End a finished task's worker: its agent-session leases, its place in the lane's spawn
 * queue and, when it is still running, its process group (T14805).
 *
 * The worker's process comes from two places: an open worker record (with
 * `orchestrate.leadWorker.v1`) and the task's agent-session lease, which carries the pid
 * and process group whether or not that flag is on: spawn-execute records them at
 * spawn, and a packet-spawned worker records its harness on its first heartbeat.
 *
 * Safe to run twice: the second call finds nothing left. A process is signalled only
 * when it is the worker this task spawned (it started within a minute of the time
 * recorded for it, so a reused pid is left alone), is not the caller, one of its
 * ancestors or the caller's own process group (a worker that completes its own task
 * ends by itself), and is not recorded by another task's lease (another lane's or
 * another task's session is never touched). Only the worker's own group is signalled:
 * a group is recorded only when the worker leads it.
 *
 * @task T14805
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { liveAgentLeases, releaseAgentLease } from '../resources/agent-lease.js';
import { dequeueLaneSpawn } from './lane-admission.js';
import { elapsedMs } from './worker-process.js';

/** How far a process's start may differ from its worker record's and still be that worker. */
export const WORKER_START_TOLERANCE_MS = 60_000;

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
  /** Worker records of the project that have not stopped. */
  readonly runningWorkers: (
    projectRoot: string,
    taskId: string,
  ) => Promise<
    ReadonlyArray<{
      instanceId: string;
      pid: number | null;
      pgid: number | null;
      startedAt: string;
    }>
  >;
  /** The worker processes recorded on the task's live leases in the project. */
  readonly leaseProcesses: (
    projectRoot: string,
    scope: LeaseScope,
  ) => ReadonlyArray<{ pid: number | null; pgid: number | null; procStartedAtMs: number | null }>;
  /** Pids and process groups recorded on any other task's live lease: never signalled. */
  readonly otherTaskProcesses: (projectRoot: string, scope: LeaseScope) => ReadonlySet<number>;
  /** Whether any process is still in the group (a group outlives its exited leader). */
  readonly groupAlive: (pgid: number) => boolean;
  /** The caller's own process group. */
  readonly callerPgid: () => number | null;
  /** Close a worker record (emits SubagentStop once). */
  readonly markExited: (instanceId: string, projectRoot: string) => Promise<void>;
  /** Release the scope's leases; returns how many were released. */
  readonly releaseLeases: (projectRoot: string, scope: LeaseScope) => number;
  /** Take the task off the lane queue. */
  readonly dequeue: (projectRoot: string, taskId: string) => boolean;
  /** When the process started (epoch ms), or null when it is not running. */
  readonly processStartMs: (pid: number) => number | null;
  /** Whether the pid is the caller or one of its ancestors. */
  readonly isCallerOrAncestor: (pid: number) => boolean;
  /**
   * Send a signal to a pid or, negated, a process group. Returns false when the target was
   * refused as unsafe ({@link isSafeSignalTarget}); the process is then reported as left running.
   */
  readonly signal: (target: number, sig: NodeJS.Signals) => boolean | void;
  /** The clock. */
  readonly now: () => number;
}

/** What one cleanup did. */
export interface EndWorkerResult {
  readonly leasesReleased: number;
  readonly dequeued: boolean;
  /** Worker records closed. */
  readonly workersEnded: string[];
  /** Process groups (or pids) that were signalled. */
  readonly signalled: number[];
  /** Worker processes left running because they are the caller or its ancestors. */
  readonly leftRunning: number[];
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

/**
 * This process's own group id (T14906): from /proc on Linux, else ps; null when unknown.
 * Read independently of {@link EndWorkerDeps.callerPgid} so the signal guard holds even when
 * that seam is faked or ps fails.
 */
export function ownProcessGroup(): number | null {
  try {
    const stat = readFileSync('/proc/self/stat', 'utf8');
    // pid (comm) state ppid pgrp ...; comm may hold spaces, so split after its closing paren.
    const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
    if (Number.isInteger(pgrp) && pgrp > 0) return pgrp;
  } catch {
    // not Linux
  }
  const n = Number(psField('pgid', process.pid));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Whether the worker cleanup may send a signal to target, a pid or a negated group (T14906).
 *
 * Never 0 or a non-integer (process.kill(0) signals the caller's whole group: one empty read
 * turned into Number('') === 0 killed the CI runner step that ran the tests), never 1 or -1
 * (init, and every process the user owns), never this process, and never this process's own
 * group or its leader. A worker is always spawned as the leader of its own group, so a target
 * in the caller's group is never a recorded worker.
 *
 * @param target - The pid, or the negated process group, about to be signalled.
 * @param self - This process's pid and group (null when the group is unknown).
 * @returns Whether the signal may be sent.
 * @task T14906
 */
export function isSafeSignalTarget(
  target: number,
  self: { readonly pid: number; readonly pgid: number | null },
): boolean {
  if (!Number.isInteger(target)) return false;
  const id = Math.abs(target);
  if (id <= 1) return false;
  if (id === self.pid) return false;
  if (self.pgid !== null && id === self.pgid) return false;
  return true;
}

const realDeps = (): EndWorkerDeps => ({
  runningWorkers: async (projectRoot, taskId) => {
    const { listWorkerRecords } = await import('./worker-records.js');
    return (await listWorkerRecords(projectRoot))
      .filter((r) => r.taskId === taskId && r.stoppedAt === null)
      .map((r) => ({ instanceId: r.instanceId, pid: r.pid, pgid: r.pgid, startedAt: r.startedAt }));
  },
  leaseProcesses: (projectRoot, scope) => {
    const root = resolve(projectRoot);
    return liveAgentLeases()
      .filter((l) => inScope(l, root, scope))
      .map((l) => ({
        pid: l.pid ?? null,
        pgid: l.pgid ?? null,
        procStartedAtMs: l.procStartedAtMs ?? null,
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
  releaseLeases: (projectRoot, scope) => {
    const root = resolve(projectRoot);
    const mine = liveAgentLeases().filter((l) => inScope(l, root, scope));
    for (const l of mine) releaseAgentLease(l.id);
    return mine.length;
  },
  dequeue: (projectRoot, taskId) => dequeueLaneSpawn(taskId, projectRoot),
  processStartMs: (pid) => {
    const etime = psField('etime', pid);
    const ms = etime === null ? null : elapsedMs(etime);
    return ms === null ? null : Date.now() - ms;
  },
  isCallerOrAncestor: (pid) => {
    let cur = process.pid;
    for (let i = 0; i < 32 && cur > 1; i++) {
      if (cur === pid) return true;
      const parent = Number(psField('ppid', cur));
      if (!Number.isInteger(parent) || parent <= 0 || parent === cur) return false;
      cur = parent;
    }
    return cur === pid;
  },
  signal: (target, sig) => {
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
 */
export async function endTaskWorker(
  taskId: string,
  projectRoot: string,
  overrides: Partial<EndWorkerDeps> = {},
): Promise<EndWorkerResult> {
  return endWorker(taskId, taskId, projectRoot, overrides);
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
  return endWorker({ sessionId }, null, projectRoot, overrides);
}

async function endWorker(
  scope: LeaseScope,
  recordsOfTask: string | null,
  projectRoot: string,
  overrides: Partial<EndWorkerDeps>,
): Promise<EndWorkerResult> {
  const root = resolve(projectRoot);
  const deps = { ...realDeps(), ...overrides };

  const signalled: number[] = [];
  const leftRunning: number[] = [];
  const workersEnded: string[] = [];
  const others = deps.otherTaskProcesses(root, scope);
  const callerPgid = deps.callerPgid();
  const seen = new Set<number>();

  /** Signal one recorded worker process when every ownership check holds. */
  const endProcess = (pid: number | null, pgid: number | null, recordedMs: number): void => {
    const target = pgid ?? pid;
    if (target === null || target <= 1 || seen.has(target)) return;
    seen.add(target);
    const started = deps.processStartMs(pid ?? target);
    let ours =
      started !== null &&
      Number.isFinite(recordedMs) &&
      Math.abs(started - recordedMs) <= WORKER_START_TOLERANCE_MS;
    // The leader exited but its children did not: the group lives on while it has members,
    // and while it does its number cannot be handed to another process. Only a group the
    // worker led itself is ever recorded, so the group is the worker's.
    if (!ours && started === null && pgid !== null && deps.groupAlive(pgid)) ours = true;
    if (!ours) return;
    if (others.has(target) || (pid !== null && others.has(pid))) return;
    if (
      deps.isCallerOrAncestor(pid ?? target) ||
      (pgid !== null && (deps.isCallerOrAncestor(pgid) || pgid === callerPgid))
    ) {
      leftRunning.push(target);
      return;
    }
    if (deps.signal(pgid !== null ? -pgid : target, 'SIGTERM') === false) {
      leftRunning.push(target);
      return;
    }
    signalled.push(target);
  };

  if (recordsOfTask !== null) {
    for (const w of await deps.runningWorkers(root, recordsOfTask)) {
      endProcess(w.pid, w.pgid, Date.parse(w.startedAt));
      await deps.markExited(w.instanceId, root);
      workersEnded.push(w.instanceId);
    }
  }
  // The lease carries the worker's process with leadWorker.v1 off and on a packet spawn.
  for (const p of deps.leaseProcesses(root, scope)) {
    if (p.procStartedAtMs !== null) endProcess(p.pid, p.pgid, p.procStartedAtMs);
  }
  return {
    leasesReleased: deps.releaseLeases(root, scope),
    dequeued: recordsOfTask !== null ? deps.dequeue(root, recordsOfTask) : false,
    workersEnded,
    signalled,
    leftRunning,
  };
}
