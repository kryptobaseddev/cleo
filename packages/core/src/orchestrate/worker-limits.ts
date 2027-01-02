/**
 * What a worker of the background runner used, and how it is ended (T16869).
 *
 * The limits themselves work without CLEO: the harness stops at its dollars, and a watcher in the
 * worker's own process group ends it after its time. Here is what CLEO reads from that afterwards,
 * and the end that somebody asks for.
 *
 * @module orchestrate/worker-limits
 * @task T16869
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { WORKER_OUTPUT_FILES } from '@cleocode/contracts/spawn.js';
import { resolveStoreCleoDir } from '../paths.js';
import { isSafeSignalTarget, killProcessGroup, ownProcessGroup } from '../resources/safe-signal.js';
import { probePidLiveness } from '../store/pid-alive.js';
import type { WorkerRecord } from './worker-records.js';

/** How long a worker may take to end its turn and print its cost, and then to leave. */
const ASKED_MS = 10_000;
const LEAVING_MS = 3_000;

const outputDir = (projectRoot: string, instanceId: string): string =>
  join(resolveStoreCleoDir(projectRoot), 'worker-output', instanceId);

/**
 * Make the private folder a worker's result goes to. It stays until the end is settled.
 *
 * @param projectRoot - Project root.
 * @param instanceId - The worker.
 * @returns Absolute path.
 */
export function createWorkerOutput(projectRoot: string, instanceId: string): string {
  const dir = outputDir(projectRoot, instanceId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** What is known of a worker's use. */
export interface WorkerUsage {
  /** US dollars by the harness's own estimate; `null` when it gave no figure. */
  usd: number | null;
  /** Which limit ended it, if one did. */
  limit: 'dollar' | 'time' | null;
}

/**
 * Read what an ended worker used.
 *
 * @param projectRoot - Project root.
 * @param instanceId - The worker.
 * @returns Its use; never a zero that nobody reported.
 */
export function readWorkerUsage(projectRoot: string, instanceId: string): WorkerUsage {
  const dir = outputDir(projectRoot, instanceId);
  let result: { total_cost_usd?: number; subtype?: string } = {};
  try {
    result = JSON.parse(readFileSync(join(dir, WORKER_OUTPUT_FILES.result), 'utf8')) ?? {};
  } catch {
    // Ended before it printed a result, or started without limits.
  }
  const usd = result.total_cost_usd;
  return {
    usd: typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? usd : null,
    limit: existsSync(join(dir, WORKER_OUTPUT_FILES.overTime))
      ? 'time'
      : result.subtype === 'error_max_budget_usd'
        ? 'dollar'
        : null,
  };
}

/**
 * Remove a worker's output once its use is on the record.
 *
 * @param projectRoot - Project root.
 * @param instanceId - The worker.
 */
export function removeWorkerOutput(projectRoot: string, instanceId: string): void {
  rmSync(outputDir(projectRoot, instanceId), { recursive: true, force: true });
}

/** Wait until nothing of the worker is left. */
async function gone(targets: readonly number[], waitMs: number): Promise<boolean> {
  for (const end = Date.now() + waitMs; ; ) {
    if (targets.every((target) => probePidLiveness(target) === 'gone')) return true;
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * End a worker with its whole process group: first it is asked to end its turn, which lets it print
 * its cost, then it is told to leave, then it is killed. The caller has proved that the recorded
 * process is this worker.
 *
 * @param worker - Its record.
 * @returns `asked` or `killed`, or `null` when it could not be ended.
 */
export async function endWorkerProcess(
  worker: Pick<WorkerRecord, 'pid' | 'pgid'>,
): Promise<'asked' | 'killed' | null> {
  const { pid, pgid } = worker;
  if (pid === null || !isSafeSignalTarget(pid, { pid: process.pid, pgid: ownProcessGroup() }))
    return null;
  const signal = (name: NodeJS.Signals, whole: boolean): void => {
    try {
      if (!(whole && pgid && killProcessGroup(pgid, name))) process.kill(pid, name);
    } catch {
      // Gone already, or not ours to signal: the look afterwards tells.
    }
  };
  const all = pgid ? [pid, -pgid] : [pid];
  signal('SIGINT', false);
  await gone([pid], ASKED_MS);
  signal('SIGTERM', true);
  if (await gone([pid], LEAVING_MS)) {
    // What it left behind may ignore that, as the watcher of its time does.
    if (pgid) signal('SIGKILL', true);
    return (await gone(all, LEAVING_MS)) ? 'asked' : null;
  }
  signal('SIGKILL', true);
  return (await gone(all, LEAVING_MS)) ? 'killed' : null;
}
