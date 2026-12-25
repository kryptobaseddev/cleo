/**
 * Session-end SQLite snapshot — requested after the session is persisted,
 * taken in a detached child process.
 *
 * ADR-013 / T5158: `.cleo/cleo.db` is not tracked in git, so ending a session
 * writes a point-in-time snapshot to `.cleo/backups/sqlite/`. Both session-end
 * paths call {@link requestSessionEndSnapshot} as their LAST step, after the
 * session row is written as ended:
 *
 *   - the CLI / dispatch path (`cleo session end`, the Claude Code SessionEnd hook,
 *     orchestrate handoff, safestop, GC): `session/engine-ops.ts` `sessionEnd`;
 *   - the SDK path: `sessions/index.ts` `endSession`.
 *
 * The request spawns a detached, unref'd worker and returns — the command that
 * ended the session never waits for a VACUUM. At most one worker is QUEUED per
 * project: a per-project marker ({@link SESSION_END_WORKER_MARKER}) exists from
 * spawn until the worker holds the gate lock. A request that finds a live
 * marker spawns nothing ("coalesced", logged): the queued worker drops the
 * marker only once it holds the lock, and then snapshots UNCONDITIONALLY, so
 * its snapshot contains every write made before any request that coalesced
 * onto it. A generation claimed by some other snapshot while the worker waited
 * proves nothing about those requests, so the worker never counts itself
 * covered (T12508 round 5). A burst therefore keeps at most two workers alive
 * (one running, one queued) and produces at most two snapshots.
 *
 * After the snapshot the same run takes the hourly global backup and the
 * daily audit retention prune (`autoPruneAuditLog`, T13828).
 *
 * The worker appends its outcome as one JSON line to
 * `.cleo/logs/session-end-snapshot.log`; coalesced requests are logged there
 * too.
 *
 * `CLEO_SESSION_END_SNAPSHOT=inline` runs the snapshot in-process instead
 * (bounded lock wait, generation coverage), as does a failure to spawn the
 * worker. Under vitest the default is `inline`, so unit tests do not leave
 * detached processes behind.
 *
 * @task T12508
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  linkSync,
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
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { boundedExecOptions } from '@cleocode/paths';
import { getLogger } from '../logger.js';
import { resolveStoreCleoDir } from '../paths.js';
import { resolveStoreOwnerRoot, withoutWorktreeScope } from '../project-scope.js';
import { probeSnapshot } from '../store/backup-sidecar.js';
import {
  describeSnapshotMiss,
  SESSION_END_LOCK_WAIT_RETRIES,
  type SnapshotGateResult,
} from '../store/snapshot-gate.js';

/** Package specifier of the detached worker's compiled entry. */
const WORKER_SPECIFIER = '@cleocode/core/sessions/session-end-snapshot-entry.js';

/** Basename of the per-project "a worker is queued" marker in the backup dir. */
export const SESSION_END_WORKER_MARKER = '.session-end-worker.pending';

/**
 * Default minimum interval between full session-end SQLite snapshots
 * (30 minutes, T15784 AC3). Repeated session ends within this window reuse or
 * skip the full copy when a verified snapshot already exists on disk, instead
 * of writing several multi-GB copies in quick succession. Configurable via
 * `backup.sessionEndCooldownMs` in `.cleo/config.json` or
 * `CLEO_SESSION_END_SNAPSHOT_COOLDOWN_MS`.
 */
export const DEFAULT_SESSION_END_COOLDOWN_MS = 30 * 60_000;

/**
 * A marker older than this is stale whatever its holder says. The worker
 * drops the marker as soon as it holds the gate lock, and it waits at most
 * about 90 s for that lock, so a live marker is always younger.
 */
export const SESSION_END_MARKER_STALE_MS = 2 * 60_000;

/** A process identity: pid plus its start time, so a reused pid is not mistaken for it. */
interface ProcessIdentity {
  /** Process id. */
  readonly pid: number;
  /** Start time as reported by `ps -o lstart=`, or `null` where `ps` is unavailable. */
  readonly pidStart: string | null;
}

/**
 * Content of the worker-pending marker. Written ONCE, atomically, and never
 * rewritten: the queued worker's identity goes in a per-token sidecar
 * (`<marker>.<token>.worker`), so handing the reservation to the worker can
 * never recreate a marker the worker has already dropped.
 */
interface WorkerMarker extends ProcessIdentity {
  /** Random token handed to the worker; only that worker may remove the marker. */
  readonly token: string;
}

/** How a session-end snapshot was requested. */
export interface SessionEndSnapshotRequest {
  /**
   * `detached`: a worker was spawned to take the snapshot. `coalesced`: a
   * worker was already queued (it has not taken the lock yet), so its
   * snapshot will contain this session's writes — no new worker. `inline`:
   * this process took the snapshot. `reused`: a verified snapshot taken within
   * the session-end cooldown window already exists on disk, so no full copy
   * was written (T15784 AC3).
   */
  readonly mode: 'detached' | 'coalesced' | 'inline' | 'reused';
  /** Snapshot generation observed when the request was made (`null` = unknown). */
  readonly seenGeneration: number | null;
  /** PID of the detached child. */
  readonly pid?: number;
  /** Basename of the recent verified snapshot reused when `mode === 'reused'`. */
  readonly reusedSnapshot?: string;
  /** Gate outcome, for an inline or reused snapshot. */
  readonly result?: SnapshotGateResult | null;
}

/** Options for {@link requestSessionEndSnapshot}. */
export interface RequestSessionEndSnapshotOptions {
  /** Override the session-end cooldown window in milliseconds (0 disables cooldown). */
  readonly cooldownMs?: number;
  /** Clock override for deterministic tests. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Options for {@link snapshotAfterSessionEnd}. */
export interface SessionEndSnapshotOptions {
  /** Generation observed when the request was made; defaults to "now". */
  readonly seenGeneration?: number;
  /** Never treat a prefix as covered (the worker; see the module comment). */
  readonly alwaysSnapshot?: boolean;
  /**
   * When `true` alongside `alwaysSnapshot`, still reuse/skip the full copy if
   * a verified snapshot already exists within the cooldown window (T15784 AC3).
   */
  readonly respectCooldown?: boolean;
  /** Override the session-end cooldown window in milliseconds (0 disables cooldown). */
  readonly cooldownMs?: number;
  /** Clock override for deterministic tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Lock retries; defaults to {@link SESSION_END_LOCK_WAIT_RETRIES} (about 6.5 s). */
  readonly lockWaitRetries?: number;
  /** Called under the gate lock before the generation is claimed. */
  readonly onLockAcquired?: () => void;
}

/** Information about a recent verified snapshot reused within the cooldown window. */
export interface RecentVerifiedSnapshot {
  /** Snapshot filename (e.g. `tasks-20261225-074900.db`). */
  readonly name: string;
  /** Absolute path on disk. */
  readonly path: string;
  /** Elapsed milliseconds since the snapshot file's mtime. */
  readonly ageMs: number;
}

/**
 * Resolve the effective session-end snapshot cooldown window in milliseconds
 * (T15784 AC3): explicit override, else `CLEO_SESSION_END_SNAPSHOT_COOLDOWN_MS`,
 * else `backup.sessionEndCooldownMs` in `.cleo/config.json`, else
 * {@link DEFAULT_SESSION_END_COOLDOWN_MS}.
 *
 * @param projectRoot - Project root whose `.cleo/config.json` is consulted.
 * @param overrideMs - Optional explicit override in ms.
 * @returns Non-negative cooldown window in milliseconds (0 disables cooldown).
 * @task T15784
 */
export function resolveSessionEndCooldownMs(projectRoot: string, overrideMs?: number): number {
  if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs >= 0) {
    return overrideMs;
  }
  const envRaw = process.env['CLEO_SESSION_END_SNAPSHOT_COOLDOWN_MS'];
  if (envRaw !== undefined && envRaw.trim() !== '') {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  try {
    const configPath = join(resolveStoreCleoDir(projectRoot), 'config.json');
    const parsed = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      backup?: { sessionEndCooldownMs?: unknown };
    };
    const configured = parsed.backup?.sessionEndCooldownMs;
    if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) {
      return configured;
    }
  } catch {
    // Missing or unreadable config falls back to default.
  }
  return DEFAULT_SESSION_END_COOLDOWN_MS;
}

/**
 * Find the newest verified full copy of the project store (`tasks-*.db` or
 * `cleo.db.snapshot-*`) in `backupDir` written within `cooldownMs` of `nowMs`
 * (T15784 AC3). Corrupt or empty files are never reused.
 *
 * @param backupDir - `.cleo/backups/sqlite/` directory.
 * @param cooldownMs - Cooldown window in ms (`<= 0` disables reuse).
 * @param nowMs - Current epoch ms (defaults to `Date.now()`).
 * @returns The newest verified snapshot within the window, or `null`.
 * @task T15784
 */
export function findRecentVerifiedSnapshot(
  backupDir: string,
  cooldownMs: number,
  nowMs: number = Date.now(),
): RecentVerifiedSnapshot | null {
  if (cooldownMs <= 0 || !existsSync(backupDir)) return null;
  const candidates: Array<{ name: string; path: string; ageMs: number }> = [];
  try {
    for (const name of readdirSync(backupDir)) {
      if (
        !/^tasks-\d{8}-\d{6}\.db$/.test(name) &&
        !/^cleo\.db\.snapshot-(?:\d{8}-\d{6}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z?)$/.test(
          name,
        )
      ) {
        continue;
      }
      const fullPath = join(backupDir, name);
      try {
        const ageMs = nowMs - statSync(fullPath).mtimeMs;
        if (ageMs >= 0 && ageMs < cooldownMs) {
          candidates.push({ name, path: fullPath, ageMs });
        }
      } catch {
        // File vanished between readdir and stat.
      }
    }
  } catch {
    return null;
  }
  candidates.sort((a, b) => a.ageMs - b.ageMs);
  for (const candidate of candidates) {
    if (probeSnapshot(candidate.path) === 'ok') return candidate;
  }
  return null;
}

/** Append one line to the worker log recording a reused recent snapshot. Never throws. */
function logReused(
  projectRoot: string,
  reused: RecentVerifiedSnapshot,
  cooldownMs: number,
  nowMs: number,
): void {
  try {
    const log = workerLogPath(projectRoot);
    mkdirSync(dirname(log), { recursive: true });
    appendFileSync(
      log,
      `${JSON.stringify({
        event: 'session-end-snapshot-reused',
        at: new Date(nowMs).toISOString(),
        pid: process.pid,
        projectRoot,
        reusedSnapshot: reused.name,
        ageMs: Math.round(reused.ageMs),
        cooldownMs,
      })}\n`,
    );
  } catch {
    // Logging is best-effort.
  }
}

/**
 * Take the session-end snapshot in THIS process through the gate's
 * `required` mode. Used by the detached worker and by the inline fallback.
 *
 * When a verified full copy already exists within the session-end cooldown
 * window (T15784 AC3), the full SQLite copy is skipped/reused (returning
 * `skipped: 'covered'`) while hourly global backup and daily audit pruning
 * still run.
 *
 * Never throws. A result other than a written or covered snapshot is logged
 * at warn level with its cause.
 *
 * @param projectRoot - Project root of the ended session.
 * @param opts - Request generation, cooldown override, and lock wait.
 * @returns The gate outcome, or `null` when no snapshot could be attempted.
 * @task T12508
 * @task T15784
 */
export async function snapshotAfterSessionEnd(
  projectRoot: string,
  opts: SessionEndSnapshotOptions = {},
): Promise<SnapshotGateResult | null> {
  const log = getLogger('session-end-snapshot');
  try {
    const nowMs = (opts.now ?? Date.now)();
    const checkCooldown = opts.alwaysSnapshot !== true || opts.respectCooldown === true;
    let result: SnapshotGateResult | null = null;
    if (checkCooldown) {
      const cooldownMs = resolveSessionEndCooldownMs(projectRoot, opts.cooldownMs);
      const backupDir = join(resolveStoreCleoDir(projectRoot), 'backups', 'sqlite');
      const recent = findRecentVerifiedSnapshot(backupDir, cooldownMs, nowMs);
      if (recent !== null) {
        logReused(projectRoot, recent, cooldownMs, nowMs);
        log.debug(
          { projectRoot, reusedSnapshot: recent.name, ageMs: Math.round(recent.ageMs), cooldownMs },
          'Reusing recent verified session-end snapshot within cooldown window',
        );
        result = {
          snapshotted: [],
          linked: [],
          absent: [],
          failed: [],
          skipped: 'covered',
        };
      }
    }
    if (result === null) {
      const { vacuumIntoBackupAll } = await import('../store/sqlite-backup.js');
      result = await vacuumIntoBackupAll({
        cwd: projectRoot,
        mode: 'required',
        lockWaitRetries: opts.lockWaitRetries ?? SESSION_END_LOCK_WAIT_RETRIES,
        ...(opts.seenGeneration !== undefined && { seenGeneration: opts.seenGeneration }),
        ...(opts.alwaysSnapshot !== undefined && { alwaysSnapshot: opts.alwaysSnapshot }),
        ...(opts.onLockAcquired !== undefined && { onLockAcquired: opts.onLockAcquired }),
      });
      const miss = describeSnapshotMiss(result);
      if (miss) log.warn({ projectRoot, cause: miss }, 'Session-end snapshot not taken');
    }
    // T13245: the global store (global brain, nexus, agent registry) had no
    // backup at all; it gets an hourly-debounced one here.
    const { autoGlobalBackup } = await import('../system/backup.js');
    await autoGlobalBackup();
    // T13828: the audit retention prune, at most once a day per project.
    const { autoPruneAuditLog } = await import('../audit-prune.js');
    await autoPruneAuditLog(projectRoot);
    return result;
  } catch (err) {
    log.warn({ err, projectRoot }, 'Session-end snapshot failed');
    return null;
  }
}

/** Whether to snapshot in-process instead of in a detached child. */
function runInline(): boolean {
  const mode = process.env['CLEO_SESSION_END_SNAPSHOT'];
  if (mode === 'inline') return true;
  if (mode === 'detached') return false;
  return process.env['VITEST'] !== undefined;
}

/** Resolve the compiled worker entry, or `null` when it is not installed/built. */
function resolveWorkerEntry(): string | null {
  try {
    return createRequire(import.meta.url).resolve(WORKER_SPECIFIER);
  } catch {
    return null;
  }
}

/** Absolute path of the worker-pending marker for a project. */
export function sessionEndWorkerMarkerPath(projectRoot: string): string {
  return join(resolveStoreCleoDir(projectRoot), 'backups', 'sqlite', SESSION_END_WORKER_MARKER);
}

/** Path of the sidecar holding the queued worker's identity for `token`. */
function workerSidecarPath(markerPath: string, token: string): string {
  return `${markerPath}.${token}.worker`;
}

/** Path of the session-end worker log for a project. */
function workerLogPath(projectRoot: string): string {
  return join(resolveStoreCleoDir(projectRoot), 'logs', 'session-end-snapshot.log');
}

/** Whether a process with this pid exists (EPERM means it exists but is not ours). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

/**
 * Start time of a process as `ps -o lstart=` prints it (second resolution,
 * stable for the life of the process), or `null` when it cannot be read —
 * the process is gone, or `ps` is unavailable (Windows).
 */
function processStart(pid: number): string | null {
  try {
    const out = execFileSync(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2_000,
        env: { ...process.env, LC_ALL: 'C' },
      }),
    ).trim();
    return out === '' ? null : out;
  } catch {
    return null;
  }
}

/** Identity of a process that is running now. */
function identityOf(pid: number): ProcessIdentity {
  return { pid, pidStart: processStart(pid) };
}

/**
 * Whether `who` is still the process that recorded it: its pid is alive and,
 * where start times are available, the pid's current start time matches. A
 * reused pid (or pid 1, always alive) with a different start time is not.
 */
function isSameLiveProcess(who: ProcessIdentity): boolean {
  if (!isPidAlive(who.pid)) return false;
  if (who.pidStart === null) return true; // Recorded without `ps`: liveness only.
  const now = processStart(who.pid);
  return now === null ? true : now === who.pidStart;
}

/** Parse a JSON process identity (and token), or `null` when malformed. */
function parseIdentity(text: string): (ProcessIdentity & { token?: string }) | null {
  try {
    const v: { pid?: number; pidStart?: string | null; token?: string } | null = JSON.parse(text);
    if (!v || typeof v.pid !== 'number') return null;
    const pidStart = typeof v.pidStart === 'string' ? v.pidStart : null;
    return typeof v.token === 'string'
      ? { pid: v.pid, pidStart, token: v.token }
      : { pid: v.pid, pidStart };
  } catch {
    return null;
  }
}

/** Read the marker, or `null` when it is missing or malformed. */
function readWorkerMarker(path: string): WorkerMarker | null {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
  const v = parseIdentity(text);
  return v?.token === undefined ? null : { token: v.token, pid: v.pid, pidStart: v.pidStart };
}

/** Read the queued worker's identity for `token`, or `null` when not yet handed over. */
function readWorkerSidecar(markerPath: string, token: string): ProcessIdentity | null {
  try {
    return parseIdentity(readFileSync(workerSidecarPath(markerPath, token), 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Whether the marker names a worker that is still queued: it is younger than
 * {@link SESSION_END_MARKER_STALE_MS}, and its holder — the worker named in
 * the sidecar, or else the requester still handing over — is the same live
 * process that recorded it.
 */
function isMarkerLive(path: string): boolean {
  let ageMs: number;
  try {
    ageMs = Date.now() - statSync(path).mtimeMs;
  } catch {
    return false;
  }
  if (ageMs > SESSION_END_MARKER_STALE_MS) return false;
  const marker = readWorkerMarker(path);
  if (!marker) return false;
  return isSameLiveProcess(readWorkerSidecar(path, marker.token) ?? marker);
}

/** Write `text` to `path` atomically: a unique temp file, then rename. */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Create the marker atomically and exclusively: write it complete to a temp
 * file, then `link()` it into place — the link fails with EEXIST if a marker
 * exists, and no reader ever sees a partial marker. Where hard links are not
 * supported, falls back to an O_EXCL create. Returns `false` when a marker
 * already exists.
 */
function tryCreateMarker(path: string, marker: WorkerMarker): boolean {
  const body = JSON.stringify(marker);
  const tmp = `${path}.${marker.token}.new`;
  try {
    writeFileSync(tmp, body);
    try {
      linkSync(tmp, path);
      return true;
    } catch (err) {
      if (!(err instanceof Error && 'code' in err)) throw err;
      if (err.code === 'EEXIST') return false;
      if (!['EPERM', 'ENOTSUP', 'EXDEV', 'EMLINK'].includes(String(err.code))) throw err;
    }
    let fd: number;
    try {
      fd = openSync(path, 'wx');
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'EEXIST') return false;
      throw err;
    }
    try {
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Remove the marker and its worker sidecar. */
function removeMarker(path: string, token: string | null): void {
  rmSync(path, { force: true });
  if (token !== null) rmSync(workerSidecarPath(path, token), { force: true });
}

/** Remove worker sidecars that do not belong to the current marker's token. */
function removeOrphanSidecars(path: string, currentToken: string): void {
  try {
    const dir = dirname(path);
    const prefix = `${SESSION_END_WORKER_MARKER}.`;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.worker')) continue;
      if (name === `${prefix}${currentToken}.worker`) continue;
      rmSync(join(dir, name), { force: true });
    }
  } catch {
    // Orphans are harmless: a sidecar is read only for the current token.
  }
}

/**
 * Reserve the right to spawn the session-end worker for this project.
 * Returns the reservation, or `null` when a live worker is already queued.
 * A stale marker (holder gone or replaced, or older than
 * {@link SESSION_END_MARKER_STALE_MS}) is removed and the reservation retried
 * once.
 */
function reserveWorkerMarker(path: string): WorkerMarker | null {
  const marker: WorkerMarker = { token: randomUUID(), ...identityOf(process.pid) };
  let created = tryCreateMarker(path, marker);
  if (!created) {
    if (isMarkerLive(path)) return null;
    removeMarker(path, readWorkerMarker(path)?.token ?? null);
    created = tryCreateMarker(path, marker);
  }
  if (!created) return null;
  removeOrphanSidecars(path, marker.token);
  return marker;
}

/**
 * Record the spawned worker as the marker's holder, so the marker stays live
 * after this (short-lived) requester exits. Writes only the per-token sidecar,
 * atomically; the marker itself is never touched, so if the worker has already
 * dropped the marker (it holds the lock and is about to snapshot) nothing is
 * recreated and later requests correctly spawn the next worker.
 */
function handMarkerToWorker(path: string, token: string, worker: ProcessIdentity): void {
  try {
    writeAtomic(workerSidecarPath(path, token), JSON.stringify(worker));
  } catch {
    // Without the sidecar the marker goes stale when this requester exits.
  }
}

/**
 * Remove the worker-pending marker if it still carries `token` — i.e. it was
 * created for this worker and not replaced after being judged stale — and the
 * worker's sidecar. Called by the worker under the gate lock, before it
 * snapshots, and again when it exits. Never throws.
 *
 * @param projectRoot - Project whose marker to release.
 * @param token - Token the worker was spawned with.
 * @task T12508
 */
export function releaseSessionEndWorkerMarker(projectRoot: string, token: string): void {
  try {
    const path = sessionEndWorkerMarkerPath(projectRoot);
    if (readWorkerMarker(path)?.token === token) rmSync(path, { force: true });
    rmSync(workerSidecarPath(path, token), { force: true });
  } catch {
    // Best-effort: a leftover marker goes stale within minutes.
  }
}

/** Append one line to the worker log recording a coalesced request. Never throws. */
function logCoalesced(projectRoot: string, markerPath: string): void {
  try {
    const marker = readWorkerMarker(markerPath);
    const holder = marker ? (readWorkerSidecar(markerPath, marker.token) ?? marker) : null;
    const log = workerLogPath(projectRoot);
    mkdirSync(dirname(log), { recursive: true });
    appendFileSync(
      log,
      `${JSON.stringify({
        event: 'session-end-snapshot-coalesced',
        at: new Date().toISOString(),
        pid: process.pid,
        projectRoot,
        queuedWorkerPid: holder?.pid ?? null,
      })}\n`,
    );
  } catch {
    // Logging is best-effort.
  }
}

/**
 * Request the session-end snapshot. Call it as the LAST step of ending a
 * session, after the session row is persisted as ended.
 *
 * Unless a worker is already queued for this project, spawns a detached,
 * unref'd worker that takes the snapshot, and returns immediately. A request
 * that finds a live marker spawns nothing and is logged as coalesced (see the
 * module comment for why that is safe). Falls back to an inline snapshot
 * (bounded lock wait) when the worker cannot be spawned. Never throws.
 *
 * T15505: a session ended in a worktree snapshots its main checkout, and the
 * worker runs there without the worktree scope, because it may outlive the
 * worktree. A session whose worktree is already disposed snapshots nothing.
 *
 * @param sessionRoot - Project root of the ended session.
 * @returns How the snapshot was requested.
 * @task T12508
 * @task T15505
 */
export async function requestSessionEndSnapshot(
  sessionRoot: string,
  opts: RequestSessionEndSnapshotOptions = {},
): Promise<SessionEndSnapshotRequest> {
  const log = getLogger('session-end-snapshot');
  let projectRoot: string;
  try {
    projectRoot = resolveStoreOwnerRoot(sessionRoot);
  } catch (err) {
    log.warn({ err, projectRoot: sessionRoot }, 'Session-end snapshot skipped: project root gone');
    return { mode: 'inline', seenGeneration: null, result: null };
  }
  let seenGeneration: number | null = null;
  try {
    const { readProjectSnapshotGeneration } = await import('../store/sqlite-backup.js');
    seenGeneration = await readProjectSnapshotGeneration(projectRoot);
  } catch {
    // Unknown generation: an inline snapshot is then never considered covered.
  }

  // T15784 AC3: repeated session ends within the short cooldown window reuse
  // the recent verified snapshot instead of spawning another multi-GB copy.
  const nowMs = (opts.now ?? Date.now)();
  const cooldownMs = resolveSessionEndCooldownMs(projectRoot, opts.cooldownMs);
  try {
    const backupDir = join(resolveStoreCleoDir(projectRoot), 'backups', 'sqlite');
    const recent = findRecentVerifiedSnapshot(backupDir, cooldownMs, nowMs);
    if (recent !== null) {
      logReused(projectRoot, recent, cooldownMs, nowMs);
      return {
        mode: 'reused',
        seenGeneration,
        reusedSnapshot: recent.name,
        result: {
          snapshotted: [],
          linked: [],
          absent: [],
          failed: [],
          skipped: 'covered',
        },
      };
    }
  } catch {
    // Unable to resolve backup dir — fall through to normal path.
  }

  const inlineOpts: SessionEndSnapshotOptions = {
    ...(seenGeneration !== null && { seenGeneration }),
    ...(opts.cooldownMs !== undefined && { cooldownMs: opts.cooldownMs }),
    ...(opts.now !== undefined && { now: opts.now }),
  };

  const entry = runInline() ? null : resolveWorkerEntry();
  if (entry !== null) {
    let marker: WorkerMarker | null = null;
    try {
      const backupDir = join(resolveStoreCleoDir(projectRoot), 'backups', 'sqlite');
      mkdirSync(backupDir, { recursive: true });
      const markerPath = sessionEndWorkerMarkerPath(projectRoot);
      marker = reserveWorkerMarker(markerPath);
      if (marker === null) {
        logCoalesced(projectRoot, markerPath);
        return { mode: 'coalesced', seenGeneration };
      }

      const logFile = workerLogPath(projectRoot);
      mkdirSync(dirname(logFile), { recursive: true });
      const fd = openSync(logFile, 'a');
      try {
        const child = spawn(process.execPath, [entry, projectRoot, marker.token], {
          detached: true,
          stdio: ['ignore', fd, fd],
          cwd: projectRoot,
          env: withoutWorktreeScope(process.env),
        });
        // A spawn failure is emitted asynchronously; without a listener it
        // would be an uncaught error in the process ending the session.
        child.on('error', (err) =>
          log.warn({ err, projectRoot }, 'Session-end snapshot worker failed'),
        );
        child.unref();
        if (child.pid !== undefined) {
          handMarkerToWorker(markerPath, marker.token, identityOf(child.pid));
          return { mode: 'detached', seenGeneration, pid: child.pid };
        }
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      log.warn({ err, projectRoot }, 'Could not spawn session-end snapshot worker; running inline');
    }
    if (marker !== null) releaseSessionEndWorkerMarker(projectRoot, marker.token);
  }

  const result = await snapshotAfterSessionEnd(projectRoot, inlineOpts);
  return { mode: 'inline', seenGeneration, result };
}
