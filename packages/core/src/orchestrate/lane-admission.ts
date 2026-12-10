/**
 * Lane admission: cap the live agent sessions per lane and queue spawns while the
 * machine is loaded (T14805).
 *
 * A lane is a project: its live agent-session leases are its sessions. Two limits
 * apply to a spawn before anything is provisioned:
 *
 * - `orchestrate.maxPerLane` (default 2) live sessions in the lane;
 * - `orchestrate.loadQueueThreshold` (default 36): while the 1-minute load average is
 *   above it, every spawn waits.
 *
 * A spawn that cannot start is queued, not refused: it gets a place in the lane's
 * first-in-first-out queue and a retryable deferral that names the sessions holding
 * the lane and its position. A retry starts only when its position is within the
 * free slots, so queued spawns start in the order they asked. `--override` with a
 * reason bypasses both limits and writes an audit row.
 *
 * @task T14805
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getCleoHome } from '@cleocode/paths';

/** Default live sessions per lane. */
export const DEFAULT_MAX_PER_LANE = 2;
/** Default 1-minute load average above which spawns queue. */
export const DEFAULT_LOAD_QUEUE_THRESHOLD = 36;
/** A queued spawn that has not retried for this long drops out of the queue. */
export const QUEUE_ENTRY_TTL_MS = 15 * 60_000;
/** Retry hint returned with a queued spawn. */
export const LANE_RETRY_AFTER_MS = 30_000;
/** Error code of a queued spawn (the engine maps it to the retryable deferral exit). */
export const LANE_QUEUED_CODE = 'E_SPAWN_QUEUED' as const;
/** The shortest reason an override accepts. */
export const OVERRIDE_REASON_MIN_LENGTH = 10;

/** The two limits. */
export interface LaneLimits {
  readonly maxPerLane: number;
  readonly loadQueueThreshold: number;
}

/** One queued spawn. */
export interface QueuedSpawn {
  readonly taskId: string;
  readonly queuedAtMs: number;
}

/** What the admission reads and writes; tests inject a fake session count and load. */
export interface LaneAdmissionDeps {
  /** Task ids holding a live session in the lane. */
  readonly holders: () => string[];
  /** The 1-minute load average. */
  readonly load1: () => number;
  /** The clock (epoch ms). */
  readonly now: () => number;
  /** Where the lane's queue is kept. */
  readonly queueFile: string;
  /** Where an override is audited. */
  readonly auditFile: string;
}

/** The result of asking to start a spawn. */
export type LaneAdmission =
  | {
      readonly admitted: true;
      readonly overridden: boolean;
      readonly holders: string[];
      readonly load1: number;
    }
  | {
      readonly admitted: false;
      readonly why: 'lane-cap' | 'load' | 'queue-order';
      readonly reason: string;
      readonly holders: string[];
      readonly queue: string[];
      readonly position: number;
      readonly load1: number;
      readonly limits: LaneLimits;
      readonly retryAfterMs: number;
    };

function readQueue(file: string): QueuedSpawn[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const entries = (parsed as { entries?: unknown }).entries;
    if (!Array.isArray(entries)) return [];
    return entries.filter(
      (e): e is QueuedSpawn =>
        typeof (e as QueuedSpawn)?.taskId === 'string' &&
        typeof (e as QueuedSpawn)?.queuedAtMs === 'number',
    );
  } catch {
    return [];
  }
}

function writeQueue(file: string, entries: readonly QueuedSpawn[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify({ entries }) + '\n');
  renameSync(tmp, file);
}

/**
 * The refusal text for a spawn that waits.
 *
 * @param adm - A queued admission.
 */
export function laneQueuedMessage(adm: Extract<LaneAdmission, { admitted: false }>): string {
  const place =
    adm.queue.length > 1 ? ' (place ' + (adm.position + 1) + ' of ' + adm.queue.length + ')' : '';
  const held = adm.holders.length > 0 ? ' Held by: ' + adm.holders.join(', ') + '.' : '';
  return (
    adm.reason +
    place +
    '.' +
    held +
    ' Retry after ' +
    Math.round(adm.retryAfterMs / 1000) +
    's, or pass --override --override-reason "<why>".'
  );
}

/**
 * Ask to start a spawn in a lane. A task that already holds a session in the lane
 * is admitted (a resume); otherwise it needs a free slot, a place at the front of
 * the queue and a load at or under the threshold.
 *
 * @param taskId - The task to spawn.
 * @param limits - The two limits.
 * @param deps - What to read and write.
 * @param override - A reason that bypasses both limits, audited.
 */
export function admitLane(
  taskId: string,
  limits: LaneLimits,
  deps: LaneAdmissionDeps,
  override?: { readonly reason: string },
): LaneAdmission {
  const now = deps.now();
  const load1 = deps.load1();
  const holders = deps.holders();
  const others = holders.filter((h) => h !== taskId);
  const queue = readQueue(deps.queueFile).filter(
    (e) => now - e.queuedAtMs < QUEUE_ENTRY_TTL_MS && !holders.includes(e.taskId),
  );
  const without = queue.filter((e) => e.taskId !== taskId);

  if (override !== undefined) {
    mkdirSync(dirname(deps.auditFile), { recursive: true });
    appendFileSync(
      deps.auditFile,
      JSON.stringify({
        at: new Date(now).toISOString(),
        action: 'spawn.override',
        taskId,
        reason: override.reason,
        holders: others,
        load1,
        limits,
      }) + '\n',
    );
    writeQueue(deps.queueFile, without);
    return { admitted: true, overridden: true, holders: others, load1 };
  }

  if (holders.includes(taskId)) {
    writeQueue(deps.queueFile, without);
    return { admitted: true, overridden: false, holders: others, load1 };
  }

  // Keep the original place of a task that is already queued.
  const existing = queue.find((e) => e.taskId === taskId);
  const entries = existing
    ? queue.map((e) => (e.taskId === taskId ? { ...e, queuedAtMs: e.queuedAtMs } : e))
    : [...queue, { taskId, queuedAtMs: now }];
  const position = entries.findIndex((e) => e.taskId === taskId);
  const free = Math.max(0, limits.maxPerLane - others.length);

  let why: 'lane-cap' | 'load' | 'queue-order' | null = null;
  let reason = '';
  if (load1 > limits.loadQueueThreshold) {
    why = 'load';
    reason =
      'spawn queued: the 1-minute load average is ' +
      load1.toFixed(1) +
      ', above ' +
      limits.loadQueueThreshold;
  } else if (free === 0) {
    why = 'lane-cap';
    reason =
      'spawn queued: the lane already runs ' +
      others.length +
      ' of ' +
      limits.maxPerLane +
      ' sessions';
  } else if (position >= free) {
    why = 'queue-order';
    reason =
      'spawn queued behind ' +
      position +
      ' earlier spawn(s) waiting for the ' +
      free +
      ' free slot(s)';
  }

  if (why === null) {
    writeQueue(
      deps.queueFile,
      entries.filter((e) => e.taskId !== taskId),
    );
    return { admitted: true, overridden: false, holders: others, load1 };
  }
  writeQueue(deps.queueFile, entries);
  return {
    admitted: false,
    why,
    reason,
    holders: others,
    queue: entries.map((e) => e.taskId),
    position,
    load1,
    limits,
    retryAfterMs: LANE_RETRY_AFTER_MS,
  };
}

/** The lane's queue file under the CLEO home. */
export function laneQueueFile(projectRoot: string): string {
  const key = Buffer.from(resolve(projectRoot)).toString('hex').slice(-32);
  return join(getCleoHome(), 'spawn-queue', key + '.json');
}

/**
 * Take a task off its lane's queue (it finished, or was cancelled).
 *
 * @param taskId - The task.
 * @param projectRoot - Its project root.
 * @returns True when an entry was removed.
 */
export function dequeueLaneSpawn(taskId: string, projectRoot: string): boolean {
  const file = laneQueueFile(projectRoot);
  const before = readQueue(file);
  const after = before.filter((e) => e.taskId !== taskId);
  if (after.length === before.length) return false;
  writeQueue(file, after);
  return true;
}

/** The limits a project's config sets; unset or invalid values keep the defaults. */
export async function laneLimits(projectRoot: string): Promise<LaneLimits> {
  let maxPerLane = DEFAULT_MAX_PER_LANE;
  let loadQueueThreshold = DEFAULT_LOAD_QUEUE_THRESHOLD;
  try {
    const { getConfigValue } = await import('../config/registry.js');
    const [max, load] = await Promise.all([
      getConfigValue<number>('orchestrate.maxPerLane', { projectRoot }),
      getConfigValue<number>('orchestrate.loadQueueThreshold', { projectRoot }),
    ]);
    if (typeof max === 'number' && Number.isInteger(max) && max >= 1) maxPerLane = max;
    if (typeof load === 'number' && Number.isFinite(load) && load > 0) loadQueueThreshold = load;
  } catch {
    // config unavailable: the defaults hold
  }
  return { maxPerLane, loadQueueThreshold };
}

/**
 * Admit or queue a spawn for a project's lane, with the real session count and load.
 *
 * @param taskId - The task to spawn.
 * @param projectRoot - The lane.
 * @param override - A reason that bypasses both limits.
 */
export async function admitSpawnToLane(
  taskId: string,
  projectRoot: string,
  override?: { readonly reason: string },
): Promise<LaneAdmission> {
  const root = resolve(projectRoot);
  const { liveAgentLeases } = await import('../resources/agent-lease.js');
  return admitLane(
    taskId,
    await laneLimits(root),
    {
      holders: () =>
        liveAgentLeases()
          .filter((l) => l.projectRoot === root)
          .map((l) => l.taskId),
      load1: () => loadavg()[0] ?? 0,
      now: () => Date.now(),
      queueFile: laneQueueFile(root),
      auditFile: join(root, '.cleo', 'audit', 'spawn-override.jsonl'),
    },
    override,
  );
}
