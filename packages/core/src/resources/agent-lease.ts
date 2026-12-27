/**
 * Agent-session leases (T14133): a packet `orchestrate spawn` hands its prompt
 * to a harness and exits, so no process holds an `agent-session` slot while
 * the spawned session runs. A lease is that hold, kept as a file under the
 * governor's lock directory: it is counted against the `agent-session` budget
 * until the spawned session ends, its spawn is abandoned, or it expires.
 *
 * The lease follows the task claim's life: it is renewed by the session's
 * activity heartbeat, with the claim lease, and lapses when the session goes
 * quiet for a claim lease length.
 *
 * @task T14133
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
// The leaf resolver, not core's paths module: this module is loaded by the
// store's session writers, so it must add nothing to the CLI's read paths
// (gate 39) and needs no dynamic import (which deadlocked `cleo session end`).
import { getCleoHome } from '@cleocode/paths';
import { probePidLiveness } from '../store/pid-alive.js';
import { processHostKey } from '../store/writer-lease.js';

/** One packet spawn's hold on an `agent-session` slot. */
export interface AgentSessionLease {
  /** Lease id (uuid); also its file name. */
  readonly id: string;
  /** The spawned task. */
  readonly taskId: string;
  /** The project the task belongs to. */
  readonly projectRoot: string;
  /** The spawned session, once allocated. */
  readonly sessionId: string | null;
  /** When it was taken (epoch ms). */
  readonly takenAtMs: number;
  /** When it lapses unless renewed (epoch ms). */
  readonly expiresAtMs: number;
  /**
   * T14805: the worker's process, once known: set at spawn when CLEO started it
   * (spawn-execute), or by the worker's first heartbeat on a packet spawn. A finished
   * task's cleanup signals only this process (or its own group), and only while its
   * start time still matches `procStartedAtMs` (a reused pid is left alone).
   */
  readonly pid?: number | null;
  /** The worker's own process group (set only when the worker leads it). */
  readonly pgid?: number | null;
  /** When the worker process started (epoch ms). */
  readonly procStartedAtMs?: number | null;
  /** Where `pid` means something: the {@link processHostKey} of who recorded it (T15947). */
  readonly procHost?: string | null;
  /** True once a heartbeat looked for the worker process, found or not (probe once). */
  readonly procProbed?: boolean;
}

/**
 * The longest a lease lives from when it was taken, however often it is
 * renewed: a clock jump or a stuck heartbeat cannot hold a slot forever.
 */
export const AGENT_LEASE_MAX_LIFETIME_MS = 24 * 60 * 60_000;

/**
 * How long a session, or the slot of a spawned one, stays untouched after its last sign of
 * life once its process is proven dead: a resumed session may still come back to it.
 */
export const DEAD_PROCESS_GRACE_MS = 5 * 60_000;

/** Where leases live: beside the `agent-session` slot locks, machine-wide. */
export function agentLeaseDir(): string {
  return join(getCleoHome(), 'locks', 'resource-agent-session', 'leases');
}

function leasePath(id: string): string {
  return join(agentLeaseDir(), `${id}.json`);
}

function isLease(v: unknown): v is AgentSessionLease {
  if (typeof v !== 'object' || v === null) return false;
  const l = v as Record<string, unknown>;
  return (
    typeof l['id'] === 'string' &&
    typeof l['taskId'] === 'string' &&
    typeof l['projectRoot'] === 'string' &&
    (l['sessionId'] === null || typeof l['sessionId'] === 'string') &&
    typeof l['takenAtMs'] === 'number' &&
    typeof l['expiresAtMs'] === 'number'
  );
}

function readLeases(strict = false): AgentSessionLease[] {
  const dir = agentLeaseDir();
  if (strict) {
    try {
      statSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      // @sync-invariant none:local-only unreadable local lease coverage forbids cleanup
      throw err;
    }
  } else if (!existsSync(dir)) return [];
  const leases: AgentSessionLease[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const v: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (
        isLease(v) &&
        (!strict ||
          (isAbsolute(v.projectRoot) &&
            v.taskId.trim().length > 0 &&
            v.id.trim().length > 0 &&
            Number.isFinite(v.takenAtMs) &&
            Number.isFinite(v.expiresAtMs)))
      )
        leases.push(v);
      else if (strict) {
        // @sync-invariant none:local-only unparseable local resource ownership blocks worktree cleanup
        throw new Error(`Invalid agent-session lease: ${name}`);
      }
    } catch (err) {
      // @sync-invariant none:local-only unavailable local resource ownership blocks worktree cleanup
      if (strict) throw err;
      // A torn or foreign file is no lease.
    }
  }
  return leases;
}

/**
 * Read leases for destructive cleanup without deleting expired ones or hiding
 * unreadable/malformed records. Callers keep worktrees when this read fails.
 * @returns All valid lease records, including expired ones.
 * @throws When ownership could not be assessed completely.
 */
export function readAgentLeasesForCleanup(): readonly AgentSessionLease[] {
  return readLeases(true);
}

/**
 * Whether a lease's project root is gone (T14154): one `stat` at count time,
 * never cached. Only `ENOENT` on an absolute root counts: an empty or
 * relative root (a legacy or hand-written lease) cannot be checked, and a
 * permission error or an unreadable mount proves nothing, so those keep the
 * lease and admission fails closed.
 */
function projectRootGone(projectRoot: string): boolean {
  if (projectRoot === '' || !isAbsolute(projectRoot)) return false;
  try {
    statSync(projectRoot);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Whether the worker process a lease recorded is proven dead (T15947): recorded on this
 * host with its start time, its pid gone, and nothing left in its own process group.
 * A spawn that has recorded no process yet, a pid now in use (by anything), a probe that
 * fails, another host or container, and a lease from an older CLEO all answer false.
 *
 * @param lease - The lease.
 * @returns `true` only with proof.
 */
export function isAgentLeaseProcessGone(lease: AgentSessionLease): boolean {
  const { pid, pgid, procStartedAtMs, procHost } = lease;
  if (!pid || pid <= 1 || !procStartedAtMs || !procHost || procHost !== processHostKey())
    return false;
  return (
    probePidLiveness(pid) === 'gone' && (!pgid || pgid <= 1 || probePidLiveness(-pgid) === 'gone')
  );
}

/**
 * When a lease stops counting unless it is renewed (epoch ms): at its expiry, or, once its
 * process is proven dead, {@link DEAD_PROCESS_GRACE_MS} after it was last written.
 *
 * @param lease - The lease.
 */
export function agentLeaseFreesAtMs(lease: AgentSessionLease): number {
  const capped = Math.min(lease.expiresAtMs, lease.takenAtMs + AGENT_LEASE_MAX_LIFETIME_MS);
  if (!isAgentLeaseProcessGone(lease)) return capped;
  try {
    return Math.min(capped, statSync(leasePath(lease.id)).mtimeMs + DEAD_PROCESS_GRACE_MS);
  } catch {
    return capped;
  }
}

/**
 * The leases that hold a slot at `nowMs`: {@link unexpiredAgentLeases} without those whose
 * process is proven dead and that nothing renewed for the grace period (T15947). Such a
 * lease is not removed: a resumed session's heartbeat brings it back.
 *
 * @param nowMs - The clock.
 */
export function liveAgentLeases(nowMs: number = Date.now()): AgentSessionLease[] {
  return unexpiredAgentLeases(nowMs).filter((lease) => agentLeaseFreesAtMs(lease) > nowMs);
}

/**
 * The leases not expired at `nowMs`, whether or not their process still runs. Expired ones, and those whose project
 * root no longer exists (a removed project or worktree runs no session,
 * T14154), are removed as they are found, so an abandoned spawn frees its
 * slot once its lease lapses or its project is gone.
 *
 * @param nowMs - The clock.
 */
export function unexpiredAgentLeases(nowMs: number = Date.now()): AgentSessionLease[] {
  const live: AgentSessionLease[] = [];
  for (const lease of readLeases()) {
    const capped = Math.min(lease.expiresAtMs, lease.takenAtMs + AGENT_LEASE_MAX_LIFETIME_MS);
    if (capped > nowMs && !projectRootGone(lease.projectRoot)) live.push(lease);
    else rmSync(leasePath(lease.id), { force: true });
  }
  return live;
}

/**
 * Write (or overwrite) a lease.
 *
 * @param lease - The lease.
 */
export function writeAgentLease(lease: AgentSessionLease): void {
  withLeaseLock(lease.id, () => writeLeaseFile(lease));
}

/** Lease locks are held for one read-modify-write, so a short wait and takeover will do. */
const LEASE_LOCK_OPTS = { waitMs: 2_000, staleMs: 5_000 } as const;

/** Run `fn` holding the lease's lock file (`<id>.json.lock`, not read as a lease). */
function withLeaseLock<T>(id: string, fn: () => T): T {
  mkdirSync(agentLeaseDir(), { recursive: true });
  return withFileLock(`${leasePath(id)}.lock`, fn, LEASE_LOCK_OPTS);
}

function writeLeaseFile(lease: AgentSessionLease): void {
  mkdirSync(agentLeaseDir(), { recursive: true });
  // Tmp then rename: a reader never sees a torn lease.
  const tmp = `${leasePath(lease.id)}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(lease)}\n`);
  renameSync(tmp, leasePath(lease.id));
}

/**
 * Change a lease under its lock (T14805): re-read it, let `change` return the new lease
 * (or null to leave it), write it. A heartbeat, the process probe and a spawn finishing
 * can all touch one lease; each sees the others' fields instead of overwriting them
 * from a stale copy. A lease that is gone is not recreated.
 *
 * @param id - The lease id.
 * @param change - Builds the new lease from the current one.
 * @returns The lease as written, or null when it is gone or unchanged.
 */
export function updateAgentLease(
  id: string,
  change: (current: AgentSessionLease) => AgentSessionLease | null,
): AgentSessionLease | null {
  return withLeaseLock(id, () => {
    let current: unknown;
    try {
      current = JSON.parse(readFileSync(leasePath(id), 'utf8'));
    } catch {
      return null;
    }
    if (!isLease(current)) return null;
    const next = change(current);
    if (next === null) return null;
    writeLeaseFile(next);
    return next;
  });
}

/**
 * Give a lease back (idempotent).
 *
 * @param id - The lease id.
 */
export function releaseAgentLease(id: string): void {
  rmSync(leasePath(id), { force: true });
}

/**
 * Give back every lease a session holds: the session ended or its spawn was
 * abandoned.
 *
 * @param sessionId - The spawned session.
 * @returns How many leases were released.
 */
export function releaseAgentLeasesForSession(sessionId: string): number {
  return releaseAgentLeasesForSessions(new Set([sessionId]));
}

/**
 * Give back every lease any of `sessionIds` holds, reading the lease
 * directory once however many sessions a bulk save ended (T14151).
 *
 * @param sessionIds - The sessions that ended.
 * @returns How many leases were released.
 */
export function releaseAgentLeasesForSessions(sessionIds: ReadonlySet<string>): number {
  if (sessionIds.size === 0) return 0;
  let released = 0;
  for (const lease of readLeases()) {
    if (lease.sessionId === null || !sessionIds.has(lease.sessionId)) continue;
    releaseAgentLease(lease.id);
    released++;
  }
  return released;
}

/**
 * Extend every live lease a session holds to `expiresAtMs` (its activity
 * heartbeat, with the claim lease).
 *
 * @param sessionId - The spawned session.
 * @param expiresAtMs - The new expiry.
 * @returns How many leases were renewed.
 */
export function renewAgentLeasesForSession(sessionId: string, expiresAtMs: number): number {
  let renewed = 0;
  for (const lease of unexpiredAgentLeases()) {
    const capped = Math.min(expiresAtMs, lease.takenAtMs + AGENT_LEASE_MAX_LIFETIME_MS);
    if (lease.sessionId !== sessionId || lease.expiresAtMs >= capped) continue;
    const next = updateAgentLease(lease.id, (cur) =>
      cur.expiresAtMs >= capped ? null : { ...cur, expiresAtMs: capped },
    );
    if (next !== null) renewed++;
  }
  return renewed;
}

/** The fields of a lease that records no process. */
export const NO_PROCESS = { pid: null, pgid: null, procStartedAtMs: null, procHost: null } as const;

/** A worker process to record on its task's leases (T14805). */
export interface AgentLeaseProcess {
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly procStartedAtMs: number | null;
}

/**
 * Record the worker process on a lease (T14805). Best-effort: a lease that lapsed or
 * was released meanwhile is left alone. A probe that found none clears a process that is
 * proven dead (T15947): the session just showed it still runs.
 *
 * @param id - The lease id.
 * @param proc - The worker process, or null when a probe found none.
 * @returns True when the lease was updated.
 */
export function setAgentLeaseProcess(id: string, proc: AgentLeaseProcess | null): boolean {
  return (
    updateAgentLease(id, (cur) => ({
      ...cur,
      ...(proc
        ? { ...proc, procHost: processHostKey() }
        : isAgentLeaseProcessGone(cur)
          ? NO_PROCESS
          : {}),
      procProbed: true,
    })) !== null
  );
}

// ---- The file lock (T14805) ----
// Kept in this module, not its own file: the lease store loads on every read path, and a
// separate module would add one to the CLI's startup graph (gate 39).
// Takeover of a stale lock is exclusive: only the process holding the sibling
// <lock>.takeover guard (created with O_EXCL) removes it, after looking at its age again.

/** How long to wait for a lock, and how old a lock must be to count as abandoned. */
export interface FileLockOptions {
  readonly waitMs: number;
  readonly staleMs: number;
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms: number): void {
  Atomics.wait(sleepCell, 0, 0, ms);
}

function ageMs(path: string): number | null {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return null; // gone
  }
}

/** Remove an abandoned lock, if this process wins the takeover guard and it is still stale. */
function takeOverStale(lock: string, staleMs: number): void {
  const guard = lock + '.takeover';
  try {
    closeSync(openSync(guard, 'wx'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const guardAge = ageMs(guard);
    if (guardAge !== null && guardAge > staleMs) rmSync(guard, { force: true });
    return;
  }
  try {
    const age = ageMs(lock);
    if (age !== null && age > staleMs) rmSync(lock, { force: true });
  } finally {
    rmSync(guard, { force: true });
  }
}

/**
 * Run `fn` holding the lock file `lock`. Throws (code `E_LOCK_TIMEOUT`) when the lock
 * cannot be had within `opts.waitMs`; callers fail open.
 *
 * @param lock - The lock file path.
 * @param fn - The read-modify-write step.
 * @param opts - The wait and staleness limits.
 */
export function withFileLock<T>(lock: string, fn: () => T, opts: FileLockOptions): T {
  const release = acquireFileLock(lock, opts);
  try {
    return fn();
  } finally {
    release();
  }
}

/** Hold a worker's lease through the orphan transaction commit. A busy lease vetoes the close. */
export function lockWorkerLeaseForClose(id: string): () => void {
  return acquireFileLock(leasePath(id) + '.lock', { ...LEASE_LOCK_OPTS, waitMs: 0 });
}

function acquireFileLock(lock: string, opts: FileLockOptions): () => void {
  mkdirSync(dirname(lock), { recursive: true });
  const token = process.pid + ':' + randomUUID();
  const deadline = Date.now() + opts.waitMs;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      try {
        writeSync(fd, token);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const age = ageMs(lock);
      if (age === null) continue; // released between the open and the stat
      if (age > opts.staleMs) {
        takeOverStale(lock, opts.staleMs);
        continue;
      }
      if (Date.now() > deadline) {
        const timeout = new Error('lock busy for ' + opts.waitMs + 'ms: ' + lock);
        (timeout as NodeJS.ErrnoException).code = 'E_LOCK_TIMEOUT';
        throw timeout;
      }
      sleepMs(10 + Math.floor(Math.random() * 15));
    }
  }
  return () => {
    try {
      if (readFileSync(lock, 'utf8') === token) rmSync(lock, { force: true });
    } catch {
      // already gone (taken over as stale)
    }
  };
}
