/**
 * Lane admission: cap the live agent sessions per lane and queue spawns while the
 * machine is loaded (T14805).
 *
 * A lane is a project: its live agent-session leases, plus the slots admitted spawns
 * have reserved and not yet turned into a lease, are its sessions. Two limits apply to
 * a spawn before anything is provisioned:
 *
 * - `orchestrate.maxPerLane` (default 2) live sessions in the lane;
 * - `orchestrate.loadQueueThreshold` (default 36): while the 1-minute load average is
 *   above it, every spawn waits.
 *
 * Admission is atomic: the lane's count, queue and reservations are read and written
 * under one lock file, and an admitted spawn reserves its slot before the lock is let
 * go, so parallel spawns can never admit more than the cap. The caller gives the
 * reservation back when the spawn fails, or once its lease holds the slot.
 *
 * A spawn that cannot start is queued, not refused: it gets a place in the lane's
 * first-in-first-out queue and a retryable deferral that names the sessions holding
 * the lane and its position. A retry starts only when its position is within the
 * free slots, so queued spawns start in the order they asked. `--override` with a
 * reason bypasses both limits and writes an audit row.
 *
 * @task T14805
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getCleoHome } from '@cleocode/paths';
import { withFileLock } from '../resources/agent-lease.js';

/** Default live sessions per lane. */
export const DEFAULT_MAX_PER_LANE = 2;
/** Default 1-minute load average above which spawns queue. */
export const DEFAULT_LOAD_QUEUE_THRESHOLD = 36;
/**
 * A queued spawn that has not retried for this long drops out of the queue. Measured
 * from its last retry (`lastSeenMs`), not from when it first queued, so a spawn that
 * keeps retrying keeps its place however long it waits.
 */
export const QUEUE_ENTRY_TTL_MS = 15 * 60_000;
/**
 * How long an admitted spawn's reserved slot lasts if its caller never gives it back
 * (a crashed spawn): longer than the spawn budget (3 minutes).
 */
export const RESERVATION_TTL_MS = 5 * 60_000;
/** Retry hint returned with a queued spawn. */
export const LANE_RETRY_AFTER_MS = 30_000;
/** Error code of a queued spawn (the engine maps it to the retryable deferral exit). */
export const LANE_QUEUED_CODE = 'E_SPAWN_QUEUED' as const;
/** Error code of a spawn refused because the lane queue could not be locked, read or written. */
export const LANE_UNAVAILABLE_CODE = 'E_SPAWN_LANE_UNAVAILABLE' as const;

/** What a spawn reports about its lane when it was admitted (T14805 follow-up). */
export interface LaneSpawnState {
  readonly overridden: boolean;
  /** Other tasks holding the lane (leases or reservations). */
  readonly holders: string[];
  /** Spawns still queued in the lane. */
  readonly queue: string[];
  readonly load1: number;
  readonly maxPerLane: number;
  readonly loadQueueThreshold: number;
}
/** The shortest reason an override accepts. */
export const OVERRIDE_REASON_MIN_LENGTH = 10;
/** The longest admission waits for the lane lock before it gives up (the spawn is refused, retryable). */
export const LANE_LOCK_WAIT_MS = 5_000;
/** A lock file older than this was left by a crashed process and is taken over. */
export const LANE_LOCK_STALE_MS = 10_000;

/** The two limits. */
export interface LaneLimits {
  readonly maxPerLane: number;
  readonly loadQueueThreshold: number;
}

/** One queued spawn. */
export interface QueuedSpawn {
  readonly taskId: string;
  /** When it first queued: its place in line, kept across retries. */
  readonly queuedAtMs: number;
  /** Its latest retry: the entry lapses `QUEUE_ENTRY_TTL_MS` after this. */
  readonly lastSeenMs?: number;
}

/** A slot an admitted spawn holds until its lease is written or the spawn fails. */
export interface LaneReservation {
  readonly taskId: string;
  readonly token: string;
  readonly reservedAtMs: number;
}

interface LaneState {
  entries: QueuedSpawn[];
  reservations: LaneReservation[];
}

/** What the admission reads and writes; tests inject a fake session count and load. */
export interface LaneAdmissionDeps {
  /** Task ids holding a live session (lease) in the lane. */
  readonly holders: () => string[];
  /** The 1-minute load average. */
  readonly load1: () => number;
  /** The clock (epoch ms). */
  readonly now: () => number;
  /** Where the lane's queue and reservations are kept. */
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
      /** The reserved slot to give back (null for a resume, which already holds one). */
      readonly reservation: string | null;
      /** The lane's limits when it was admitted (T14805 follow-up: shown on success). */
      readonly limits: LaneLimits;
      /** Spawns still waiting in the lane after this one was admitted. */
      readonly queue: string[];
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

/**
 * A lane queue file that cannot be read or parsed (T14882). Admission turns it into the
 * retryable `E_SPAWN_LANE_UNAVAILABLE` refusal; a release or dequeue leaves the file alone.
 */
export class LaneStateError extends Error {
  readonly code = 'E_LANE_STATE_UNREADABLE';
  readonly file: string;
  constructor(file: string, message: string) {
    super(message);
    this.file = file;
    this.name = 'LaneStateError';
  }
}

function laneStateError(file: string, what: string, cause: unknown): LaneStateError {
  const why = cause instanceof Error ? ': ' + cause.message : '';
  // @sync-invariant none:local-only the lane queue is a local file; the failure is reported, nothing synced is written
  return new LaneStateError(file, 'lane queue file ' + file + ' ' + what + why);
}

function readState(file: string): LaneState {
  let parsed: unknown;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    // Only a missing file is an empty lane. Any other read failure (EACCES on a mode-000
    // file, EISDIR, EIO) must not read as "nothing queued": that loses reservations and
    // lets the cap be exceeded (T14882 review).
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], reservations: [] };
    // @sync-invariant none:local-only the lane queue is a local file; the failure is reported, nothing synced is written
    throw laneStateError(file, 'could not be read', err);
  }
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // @sync-invariant none:local-only the lane queue is a local file; the failure is reported, nothing synced is written
    throw laneStateError(file, 'is not valid JSON', err);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    // @sync-invariant none:local-only the lane queue is a local file; the failure is reported, nothing synced is written
    throw laneStateError(file, 'is not a lane queue object', undefined);
  }
  const raw = parsed as { entries?: unknown; reservations?: unknown };
  const entries = Array.isArray(raw.entries)
    ? raw.entries.filter(
        (e): e is QueuedSpawn =>
          typeof (e as QueuedSpawn)?.taskId === 'string' &&
          typeof (e as QueuedSpawn)?.queuedAtMs === 'number',
      )
    : [];
  const reservations = Array.isArray(raw.reservations)
    ? raw.reservations.filter(
        (r): r is LaneReservation =>
          typeof (r as LaneReservation)?.taskId === 'string' &&
          typeof (r as LaneReservation)?.token === 'string' &&
          typeof (r as LaneReservation)?.reservedAtMs === 'number',
      )
    : [];
  return { entries, reservations };
}

function writeState(file: string, state: LaneState): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(state) + '\n');
  renameSync(tmp, file);
}

/**
 * Run `fn` holding the lane's lock file (`<queueFile>.lock`, created exclusively). A lock
 * left by a crashed process is taken over, by one process only, once it is
 * `LANE_LOCK_STALE_MS` old (see `withFileLock`). Throws when the lock cannot be had within
 * `LANE_LOCK_WAIT_MS`; the spawn is then refused as retryable (fails closed, T14805 follow-up).
 *
 * @param queueFile - The lane's queue file.
 * @param fn - The read-decide-write step.
 */
export function withLaneLock<T>(queueFile: string, fn: () => T): T {
  return withFileLock(queueFile + '.lock', fn, {
    waitMs: LANE_LOCK_WAIT_MS,
    staleMs: LANE_LOCK_STALE_MS,
  });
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
 * the queue and a load at or under the threshold. The whole step runs under the
 * lane lock, and an admitted spawn leaves holding a reserved slot.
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
  return withLaneLock(deps.queueFile, () => admitLaneLocked(taskId, limits, deps, override));
}

function admitLaneLocked(
  taskId: string,
  limits: LaneLimits,
  deps: LaneAdmissionDeps,
  override?: { readonly reason: string },
): LaneAdmission {
  const now = deps.now();
  const load1 = deps.load1();
  const leaseHolders = deps.holders();
  const state = readState(deps.queueFile);
  const reservations = state.reservations.filter((r) => now - r.reservedAtMs < RESERVATION_TTL_MS);
  // A task counts once, whether it holds a lease, a reservation or both.
  const holders = [...new Set([...leaseHolders, ...reservations.map((r) => r.taskId)])];
  const others = holders.filter((h) => h !== taskId);
  const queue = state.entries.filter(
    (e) => now - (e.lastSeenMs ?? e.queuedAtMs) < QUEUE_ENTRY_TTL_MS && !holders.includes(e.taskId),
  );
  const without = queue.filter((e) => e.taskId !== taskId);
  const reserve = (): string => {
    const token = randomUUID();
    reservations.push({ taskId, token, reservedAtMs: now });
    return token;
  };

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
    const reservation = leaseHolders.includes(taskId) ? null : reserve();
    writeState(deps.queueFile, { entries: without, reservations });
    return {
      admitted: true,
      overridden: true,
      holders: others,
      load1,
      reservation,
      limits,
      queue: without.map((e) => e.taskId),
    };
  }

  if (leaseHolders.includes(taskId)) {
    writeState(deps.queueFile, { entries: without, reservations });
    return {
      admitted: true,
      overridden: false,
      holders: others,
      load1,
      reservation: null,
      limits,
      queue: without.map((e) => e.taskId),
    };
  }

  // Keep the original place of a task that is already queued; refresh its last retry.
  const existing = queue.find((e) => e.taskId === taskId);
  const entries: QueuedSpawn[] = existing
    ? queue.map((e) => (e.taskId === taskId ? { ...e, lastSeenMs: now } : e))
    : [...queue, { taskId, queuedAtMs: now, lastSeenMs: now }];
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
    // A retry of a task whose reservation is still held keeps that one slot.
    const held = reservations.find((r) => r.taskId === taskId);
    const reservation = held !== undefined ? held.token : reserve();
    const rest = entries.filter((e) => e.taskId !== taskId);
    writeState(deps.queueFile, { entries: rest, reservations });
    return {
      admitted: true,
      overridden: false,
      holders: others,
      load1,
      reservation,
      limits,
      queue: rest.map((e) => e.taskId),
    };
  }
  writeState(deps.queueFile, { entries, reservations });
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
 * Give back a reserved slot: the spawn failed, or its lease now holds the slot.
 * Idempotent.
 *
 * @param token - The reservation an admission returned.
 * @param projectRoot - The lane.
 * @param file - The queue file (tests).
 * @returns True when a reservation was removed.
 */
export function releaseLaneReservation(
  token: string,
  projectRoot: string,
  file: string = laneQueueFile(projectRoot),
): boolean {
  return withLaneLock(file, () => {
    let state: LaneState;
    try {
      state = readState(file);
    } catch {
      // Unreadable: leave it as it is (admission refuses until it is fixed); the slot lapses.
      return false;
    }
    const reservations = state.reservations.filter((r) => r.token !== token);
    if (reservations.length === state.reservations.length) return false;
    writeState(file, { entries: state.entries, reservations });
    return true;
  });
}

/**
 * Take a task off its lane's queue and drop any slot it still reserves (it finished,
 * or was cancelled).
 *
 * @param taskId - The task.
 * @param projectRoot - Its project root.
 * @param file - The queue file (tests).
 * @returns True when a queue place or reservation was removed.
 */
export function dequeueLaneSpawn(
  taskId: string,
  projectRoot: string,
  file: string = laneQueueFile(projectRoot),
): boolean {
  return withLaneLock(file, () => {
    let before: LaneState;
    try {
      before = readState(file);
    } catch {
      // Unreadable: never overwrite it with an empty lane (T14882 review).
      return false;
    }
    const entries = before.entries.filter((e) => e.taskId !== taskId);
    const reservations = before.reservations.filter((r) => r.taskId !== taskId);
    if (
      entries.length === before.entries.length &&
      reservations.length === before.reservations.length
    )
      return false;
    writeState(file, { entries, reservations });
    return true;
  });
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

/** Where a lane's override and fail-open rows are audited. */
export function laneAuditFile(projectRoot: string): string {
  return join(resolve(projectRoot), '.cleo', 'audit', 'spawn-override.jsonl');
}

/**
 * Append a row to the lane audit log, never throwing: a fail-open path must stay fast
 * and must not fail because its audit could not be written.
 *
 * @param projectRoot - The lane.
 * @param row - What happened.
 */
export function auditLaneEvent(projectRoot: string, row: Record<string, unknown>): void {
  try {
    const file = laneAuditFile(projectRoot);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
  } catch {
    // the logger warning already carries it
  }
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
      auditFile: laneAuditFile(root),
    },
    override,
  );
}
