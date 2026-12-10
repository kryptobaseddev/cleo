/**
 * End a finished task's worker: its agent-session leases, its place in the lane's spawn
 * queue and, when it is still running, its process group (T14805).
 *
 * Safe to run twice: the second call finds nothing left. A process is signalled only
 * when it is the worker this task spawned (it started within a minute of the worker
 * record, so a reused pid is left alone) and is not the caller or one of its ancestors
 * (a worker that completes its own task ends by itself).
 *
 * @task T14805
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { liveAgentLeases, releaseAgentLease } from '../resources/agent-lease.js';
import { dequeueLaneSpawn } from './lane-admission.js';

/** How far a process's start may differ from its worker record's and still be that worker. */
export const WORKER_START_TOLERANCE_MS = 60_000;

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
  /** Close a worker record (emits SubagentStop once). */
  readonly markExited: (instanceId: string, projectRoot: string) => Promise<void>;
  /** Release the task's leases; returns how many were released. */
  readonly releaseLeases: (projectRoot: string, taskId: string) => number;
  /** Take the task off the lane queue. */
  readonly dequeue: (projectRoot: string, taskId: string) => boolean;
  /** When the process started (epoch ms), or null when it is not running. */
  readonly processStartMs: (pid: number) => number | null;
  /** Whether the pid is the caller or one of its ancestors. */
  readonly isCallerOrAncestor: (pid: number) => boolean;
  /** Send a signal to a pid or, negated, a process group. */
  readonly signal: (target: number, sig: NodeJS.Signals) => void;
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

function elapsedMs(etime: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!m) return null;
  const [, d, h, mi, s] = m;
  return ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(mi)) * 60_000 + Number(s) * 1000;
}

const realDeps = (): EndWorkerDeps => ({
  runningWorkers: async (projectRoot, taskId) => {
    const { listWorkerRecords } = await import('./worker-records.js');
    return (await listWorkerRecords(projectRoot))
      .filter((r) => r.taskId === taskId && r.stoppedAt === null)
      .map((r) => ({ instanceId: r.instanceId, pid: r.pid, pgid: r.pgid, startedAt: r.startedAt }));
  },
  markExited: async (instanceId, projectRoot) => {
    const { markWorkerExited } = await import('./worker-records.js');
    await markWorkerExited({ instanceId }, undefined, projectRoot);
  },
  releaseLeases: (projectRoot, taskId) => {
    const root = resolve(projectRoot);
    const mine = liveAgentLeases().filter((l) => l.taskId === taskId && l.projectRoot === root);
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
    try {
      process.kill(target, sig);
    } catch {
      // already gone
    }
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
  const root = resolve(projectRoot);
  const deps = { ...realDeps(), ...overrides };

  const signalled: number[] = [];
  const leftRunning: number[] = [];
  const workersEnded: string[] = [];
  for (const w of await deps.runningWorkers(root, taskId)) {
    const target = w.pgid ?? w.pid;
    if (target !== null && target > 1) {
      const started = deps.processStartMs(w.pid ?? target);
      const recorded = Date.parse(w.startedAt);
      const ours =
        started !== null &&
        Number.isFinite(recorded) &&
        Math.abs(started - recorded) <= WORKER_START_TOLERANCE_MS;
      if (ours) {
        if (
          deps.isCallerOrAncestor(w.pid ?? target) ||
          (w.pgid !== null && deps.isCallerOrAncestor(w.pgid))
        ) {
          leftRunning.push(target);
        } else {
          deps.signal(w.pgid !== null ? -w.pgid : target, 'SIGTERM');
          signalled.push(target);
        }
      }
    }
    await deps.markExited(w.instanceId, root);
    workersEnded.push(w.instanceId);
  }
  return {
    leasesReleased: deps.releaseLeases(root, taskId),
    dequeued: deps.dequeue(root, taskId),
    workersEnded,
    signalled,
    leftRunning,
  };
}
