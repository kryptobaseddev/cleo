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

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKER_OUTPUT_FILES } from '@cleocode/contracts/spawn.js';
import { resolveStoreCleoDir } from '../paths.js';
import { isSafeSignalTarget, killProcessGroup, ownProcessGroup } from '../resources/safe-signal.js';
import { probePidLiveness } from '../store/pid-alive.js';

/** How long a worker may take to end its turn and print its cost, and then to leave. */
const ASKED_MS = 10_000;
const LEAVING_MS = 3_000;

/** How long the watcher of a worker may take for all of it, on a busy computer too. */
const WATCHER_MS = 45_000;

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
async function gone(target: number, waitMs: number): Promise<boolean> {
  for (const end = Date.now() + waitMs; ; ) {
    if (probePidLiveness(target) === 'gone') return true;
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * Whether a process leads a group of its own. Only then can everything it starts be ended with it.
 *
 * @param pid - The process.
 * @returns `false` also when that is not known.
 */
export function leadsOwnGroup(pid: number): boolean {
  return pid > 1 && probePidLiveness(-pid) === 'alive';
}

/**
 * Whether something of a worker is left: itself, what it started, or the watcher that ends those.
 *
 * @param pid - The worker; `null` when it never ran.
 * @returns `false` also when that is not known.
 */
export function leftSomething(pid: number | null): boolean {
  return pid !== null && (probePidLiveness(pid) === 'alive' || leadsOwnGroup(pid));
}

/**
 * Have a worker ended by its own watcher, with everything it started, in whatever process group.
 *
 * @param pid - The worker; it may be gone while something it started still runs.
 * @param projectRoot - Project root.
 * @param instanceId - The worker.
 * @returns `asked` or `killed` once nothing of it is left, or `null` when that is not known.
 */
export async function askWatcher(
  pid: number,
  projectRoot: string,
  instanceId: string,
): Promise<'asked' | 'killed' | null> {
  const dir = outputDir(projectRoot, instanceId);
  if (!existsSync(dir)) return null;
  writeFileSync(join(dir, WORKER_OUTPUT_FILES.end), '', { mode: 0o600 });
  await gone(-pid, WATCHER_MS);
  try {
    const how = readFileSync(join(dir, WORKER_OUTPUT_FILES.ended), 'utf8').trim();
    return how === 'asked' || how === 'killed' ? how : null;
  } catch {
    return null;
  }
}

/**
 * End a worker whose watcher does not answer, with its process group. What it started in other groups
 * is not reached. First it is asked to end its turn, which lets it print
 * its cost, then the group is told to leave, then it is killed.
 *
 * @param pid - The worker; it leads a group of its own.
 * @param isStill - Whether that number still is this worker, asked before every signal: in the
 *   seconds in between it can end, and another process can get its number.
 * @returns `asked` or `killed`, or `null` when it may still run.
 */
export async function endWorkerProcess(
  pid: number,
  isStill: () => Promise<boolean>,
): Promise<'asked' | 'killed' | null> {
  if (!leadsOwnGroup(pid)) return (await gone(pid, 0)) ? 'asked' : null;
  /** What it left in its group is its own: the group keeps the number while it has a member. */
  const ours = async () => probePidLiveness(pid) === 'gone' || (await isStill());

  if (!(await ours())) return 'asked';
  if (isSafeSignalTarget(pid, { pid: process.pid, pgid: ownProcessGroup() }))
    try {
      process.kill(pid, 'SIGINT');
    } catch {
      // Gone in this moment.
    }
  await gone(pid, ASKED_MS);
  if (!(await ours())) return 'asked';
  if (!killProcessGroup(pid, 'SIGTERM')) return null;
  const left = await gone(pid, LEAVING_MS);
  if (!(await ours())) return 'asked';
  // Also after it left: what it started, and the watcher of its time, may ignore the word to leave.
  if (!killProcessGroup(pid, 'SIGKILL')) return null;
  if (!(await gone(-pid, LEAVING_MS))) return null;
  return left ? 'asked' : 'killed';
}
