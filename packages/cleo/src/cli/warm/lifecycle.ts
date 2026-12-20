/**
 * Warm daemon lifecycle (T15091, design: spec `cli-warm-daemon`).
 *
 * `cleo daemon warm start|stop|status` manage the warm daemon
 * (`bin/warm-daemon.js`); the thin client (`bin/warm-client.js`) starts one
 * detached when it finds none, and runs its own call on the direct path.
 *
 * - One daemon per user: a live socket refuses a second start, and the start
 *   lock (`<cleoHome>/run/warm.lock`, created with O_EXCL) lets at most one
 *   start run at a time. A lock whose pid is gone, or older than
 *   {@link WARM_LOCK_STALE_MS}, is stale. The lock carries a nonce the spawner
 *   hands the daemon (`CLEO_WARM_START_NONCE`); the daemon removes the lock
 *   once it listens. A failed boot backs off until the lock expires.
 * - The daemon records its pid, version, served count and resident set in
 *   `<cleoHome>/run/warm.json` (0600) at start and after every request.
 * - Supervision: both spawners start `bin/warm-daemon.js --supervise`, the
 *   T15059 supervisor that runs the daemon under a heap cap, a memory ceiling,
 *   a maximum lifetime and a guard (`supervisor.ts`).
 * - Restart: the daemon exits on its idle window, its memory cap or ceiling, a
 *   stale install or a crash; the next client that finds no daemon starts a
 *   fresh one.
 *
 * The client keeps its own plain-JS copy of the lock and spawn steps (it cannot
 * import TypeScript); `warm-lifecycle.test.ts` asserts the two interoperate.
 *
 * @task T15091
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCleoHome } from '@cleocode/paths';
import { warmGuard } from '../../../bin/warm-lock.js';

// Kept here, not in protocol.ts: the CLI entry imports protocol.ts, and a
// module this one shares with it would change the entry's chunks (gate 39).
/** File name of the daemon's socket inside the run directory. */
export const WARM_SOCKET_NAME = 'warm.sock';
/** File name of the 0600 per-user token inside the run directory. */
export const WARM_TOKEN_NAME = 'warm.token';
/** File name of the single-flight start lock (`{pid, nonce}`) inside the run directory (T15091). */
export const WARM_LOCK_NAME = 'warm.lock';
/** File name of the daemon's state (pid, version, served count, RSS) inside the run directory (T15091). */
export const WARM_STATE_NAME = 'warm.json';
/** File name of the daemon's log inside the run directory (T15091). */
export const WARM_LOG_NAME = 'warm.log';
/** A start lock older than this, or whose pid is gone, is stale (T15091). */
export const WARM_LOCK_STALE_MS = 30_000;
/** V8 heap cap the daemon is started with, MB (T15091). */
export const WARM_DAEMON_HEAP_MB = 1536;
/** Environment variable carrying the start lock's nonce to the daemon, which releases the lock with it (T15091). */
export const WARM_START_NONCE_ENV = 'CLEO_WARM_START_NONCE';
/** Argument of `bin/warm-daemon.js` that runs it as the T15059 supervisor of the daemon (T15091). */
export const WARM_SUPERVISE_ARG = '--supervise';
/** Run directory (mode 0700) under the CLEO home. */
export const WARM_RUN_DIR = 'run';

/** Files of the warm daemon under one CLEO home. */
export interface WarmRunPaths {
  /** The run directory (mode 0700). */
  readonly runDir: string;
  /** The daemon's Unix socket. */
  readonly socket: string;
  /** The 0600 per-user token. */
  readonly token: string;
  /** The single-flight start lock. */
  readonly lock: string;
  /** The daemon's state file. */
  readonly state: string;
  /** The daemon's stdout/stderr log. */
  readonly log: string;
}

/** What the daemon records about itself in {@link WarmRunPaths.state}. */
export interface WarmDaemonState {
  /** Daemon process id. */
  readonly pid: number;
  /** The daemon's `@cleocode/cleo` version. */
  readonly version: string;
  /** When it started listening (ISO). */
  readonly startedAt: string;
  /** Requests served so far. */
  readonly served: number;
  /** Resident set after the last request (or at start), MB. */
  readonly rssMb: number;
  /** When the last request finished (ISO), or null. */
  readonly lastRequestAt: string | null;
}

/** Result of {@link warmDaemonStatus}. */
export interface WarmDaemonStatus {
  /** Whether a daemon answers on the socket. */
  readonly running: boolean;
  /** Whether a start holds the lock and no daemon answers yet. */
  readonly starting: boolean;
  /** Daemon pid (from its state file), or null. */
  readonly pid: number | null;
  /** Daemon version, or null. */
  readonly version: string | null;
  /** When it started (ISO), or null. */
  readonly startedAt: string | null;
  /** Requests served, or null. */
  readonly served: number | null;
  /** Live resident set (else the last recorded one), MB, or null. */
  readonly rssMb: number | null;
  /** When the last request finished (ISO), or null. */
  readonly lastRequestAt: string | null;
  /** Socket path. */
  readonly socket: string;
  /** Log path. */
  readonly log: string;
}

/** Result of {@link spawnWarmDaemon}. */
export type WarmStartResult =
  | { readonly started: true; readonly pid: number }
  | {
      readonly started: false;
      readonly reason: 'running' | 'starting';
      readonly pid: number | null;
    };

/** Result of {@link stopWarmDaemon}. */
export interface WarmStopResult {
  /** Whether a running daemon was stopped. */
  readonly stopped: boolean;
  /** Its pid, or null when none ran. */
  readonly pid: number | null;
  /** `terminated` (SIGTERM), `killed` (SIGKILL after the wait) or `not running`. */
  readonly reason: 'terminated' | 'killed' | 'not running';
}

/**
 * The warm daemon's files under a CLEO home.
 *
 * @param cleoHome - CLEO home. @defaultValue getCleoHome()
 * @returns Their absolute paths.
 */
export function warmRunPaths(cleoHome: string = getCleoHome()): WarmRunPaths {
  const runDir = join(cleoHome, WARM_RUN_DIR);
  return {
    runDir,
    socket: join(runDir, WARM_SOCKET_NAME),
    token: join(runDir, WARM_TOKEN_NAME),
    lock: join(runDir, WARM_LOCK_NAME),
    state: join(runDir, WARM_STATE_NAME),
    log: join(runDir, WARM_LOG_NAME),
  };
}

/**
 * Whether a process with this pid exists (EPERM counts: it exists).
 *
 * @param pid - Process id.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether a live daemon answers on the socket path. Only a missing or refused
 * socket is safe to replace. Other probe failures propagate.
 *
 * @param socketPath - Socket to probe.
 */
export function socketIsLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = createConnection(socketPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}

/** Contents of the start lock. */
interface StartLock {
  readonly pid: number;
  readonly nonce: string;
}

/**
 * Read the start lock.
 *
 * @param lockPath - Lock file.
 * @returns Its contents, or null when absent or unreadable.
 */
function readStartLock(lockPath: string): StartLock | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<StartLock>;
    return typeof parsed.pid === 'number' && typeof parsed.nonce === 'string'
      ? { pid: parsed.pid, nonce: parsed.nonce }
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether the start lock is stale: older than {@link WARM_LOCK_STALE_MS}, or
 * its pid is gone. A lock still being written (unreadable and young) is live.
 *
 * @param lockPath - Lock file.
 * @param now - Now, epoch ms.
 */
function startLockIsStale(lockPath: string, now: number): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    return true;
  }
  if (now - mtimeMs > WARM_LOCK_STALE_MS) return true;
  const lock = readStartLock(lockPath);
  return lock !== null && !pidAlive(lock.pid);
}

/**
 * Take the single-flight start lock (O_EXCL), replacing a stale one once.
 *
 * @param lockPath - Lock file (its directory must exist).
 * @param nonce - Handed to the daemon, which releases the lock with it.
 * @param now - Now, epoch ms. @defaultValue Date.now()
 * @returns Whether this caller now holds the lock.
 */
export function acquireStartLock(lockPath: string, nonce: string, now = Date.now()): boolean {
  const release = warmGuard(lockPath);
  if (!release) return false;
  try {
    if (existsSync(lockPath)) {
      if (!startLockIsStale(lockPath, now)) return false;
      rmSync(lockPath, { force: true });
    }
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce }), {
      flag: 'wx',
      mode: 0o600,
    });
    return true;
  } catch {
    return false;
  } finally {
    release();
  }
}

/**
 * Release the start lock when it carries this nonce (another start's lock is
 * left alone).
 *
 * @param lockPath - Lock file.
 * @param nonce - The nonce the lock was taken with.
 */
export function releaseStartLock(lockPath: string, nonce: string): void {
  const release = warmGuard(lockPath);
  if (!release) return;
  try {
    if (readStartLock(lockPath)?.nonce === nonce) rmSync(lockPath, { force: true });
  } finally {
    release();
  }
}

/**
 * Write the daemon's state file (0600, through a temp file and rename).
 *
 * @param statePath - State file.
 * @param state - What to record.
 */
export function writeWarmState(statePath: string, state: WarmDaemonState): void {
  const tmp = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, statePath);
}

/**
 * Read the daemon's state file.
 *
 * @param statePath - State file.
 * @returns The state, or null when absent or unreadable.
 */
export function readWarmState(statePath: string): WarmDaemonState | null {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as WarmDaemonState;
    return typeof parsed.pid === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Live resident set of a process, MB (`ps`; null where unavailable).
 *
 * @param pid - Process id.
 */
function liveRssMb(pid: number): number | null {
  const out = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
  const kb = Number(out.stdout?.trim());
  return out.status === 0 && Number.isFinite(kb) && kb > 0 ? Math.round(kb / 1024) : null;
}

/**
 * The daemon entry (`bin/warm-daemon.js`) of the package this module runs from.
 *
 * @returns Its absolute path.
 * @throws Error when no package directory above this module has it.
 */
export function resolveWarmDaemonEntry(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (dirname(dir) !== dir) {
    const entry = join(dir, 'bin', 'warm-daemon.js');
    if (existsSync(entry)) return entry;
    dir = dirname(dir);
  }
  throw new Error('bin/warm-daemon.js not found above the CLI');
}

/**
 * Report the warm daemon: running or starting, and its pid, version, served
 * count and resident set.
 *
 * @param paths - The daemon's files. @defaultValue warmRunPaths()
 */
export async function warmDaemonStatus(paths = warmRunPaths()): Promise<WarmDaemonStatus> {
  const running = await socketIsLive(paths.socket).catch(() => false);
  const state = running ? readWarmState(paths.state) : null;
  const starting = !running && existsSync(paths.lock) && !startLockIsStale(paths.lock, Date.now());
  return {
    running,
    starting,
    pid: state?.pid ?? null,
    version: state?.version ?? null,
    startedAt: state?.startedAt ?? null,
    served: state?.served ?? null,
    rssMb: state ? (liveRssMb(state.pid) ?? state.rssMb) : null,
    lastRequestAt: state?.lastRequestAt ?? null,
    socket: paths.socket,
    log: paths.log,
  };
}

/** Options for {@link spawnWarmDaemon}. */
export interface SpawnWarmDaemonOptions {
  /** The daemon's files. @defaultValue warmRunPaths() */
  readonly paths?: WarmRunPaths;
  /** Daemon entry script. @defaultValue resolveWarmDaemonEntry() */
  readonly entry?: string;
  /** Extra Node flags before the entry (after the heap cap). */
  readonly nodeArgs?: readonly string[];
  /** The daemon's environment. @defaultValue process.env */
  readonly env?: NodeJS.ProcessEnv;
  /** How long to wait for the socket to answer. @defaultValue 20000 */
  readonly waitMs?: number;
}

/**
 * Start the warm daemon detached and wait until it answers. Refused (not
 * started) when a daemon already answers or another start holds the lock.
 *
 * @param opts - Paths, entry, environment and wait.
 * @returns Whether it started, and the pid.
 * @throws Error when the daemon exits or stays silent before it answers.
 */
export async function spawnWarmDaemon(opts: SpawnWarmDaemonOptions = {}): Promise<WarmStartResult> {
  const paths = opts.paths ?? warmRunPaths();
  if (await socketIsLive(paths.socket)) {
    return { started: false, reason: 'running', pid: readWarmState(paths.state)?.pid ?? null };
  }
  mkdirSync(paths.runDir, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(16).toString('hex');
  if (!acquireStartLock(paths.lock, nonce)) {
    return { started: false, reason: 'starting', pid: readStartLock(paths.lock)?.pid ?? null };
  }
  const log = openSync(paths.log, 'a', 0o600);
  const child = spawn(
    process.execPath,
    [
      `--max-old-space-size=${WARM_DAEMON_HEAP_MB}`,
      '--disable-warning=ExperimentalWarning',
      ...(opts.nodeArgs ?? []),
      opts.entry ?? resolveWarmDaemonEntry(),
      // The T15059 supervisor, which runs the daemon (supervisor.ts).
      WARM_SUPERVISE_ARG,
    ],
    {
      detached: true,
      stdio: ['ignore', log, log],
      cwd: paths.runDir,
      env: { ...(opts.env ?? process.env), [WARM_START_NONCE_ENV]: nonce },
    },
  );
  closeSync(log);
  child.unref();
  const pid = child.pid ?? 0;
  const release = warmGuard(paths.lock);
  if (release) {
    try {
      if (readStartLock(paths.lock)?.nonce === nonce)
        writeFileSync(paths.lock, JSON.stringify({ pid, nonce }), { mode: 0o600 });
    } finally {
      release();
    }
  }
  return waitUntilLive(paths, pid, nonce, opts.waitMs ?? 20_000);
}

/**
 * Poll until the daemon answers; release the lock if it dies or stays silent.
 *
 * @param paths - The daemon's files.
 * @param pid - The spawned daemon.
 * @param nonce - The start lock's nonce.
 * @param waitMs - How long to wait.
 */
async function waitUntilLive(
  paths: WarmRunPaths,
  pid: number,
  nonce: string,
  waitMs: number,
): Promise<WarmStartResult> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await socketIsLive(paths.socket)) return { started: true, pid };
    if (!pidAlive(pid)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  releaseStartLock(paths.lock, nonce);
  throw new Error(`the warm daemon (pid ${pid}) did not start; see ${paths.log}`);
}

/**
 * Stop the warm daemon: SIGTERM, then SIGKILL when it is still alive after
 * `waitMs`. Only a daemon that answers on the socket is signalled, so a
 * recycled pid in a leftover state file is never touched.
 *
 * @param paths - The daemon's files. @defaultValue warmRunPaths()
 * @param waitMs - Wait for a clean exit. @defaultValue 8000
 */
export async function stopWarmDaemon(
  paths = warmRunPaths(),
  waitMs = 8000,
): Promise<WarmStopResult> {
  const pid = readWarmState(paths.state)?.pid ?? null;
  if (pid === null || !(await socketIsLive(paths.socket).catch(() => false)) || !pidAlive(pid)) {
    return { stopped: false, pid: null, reason: 'not running' };
  }
  process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && pidAlive(pid)) await new Promise((r) => setTimeout(r, 100));
  if (!pidAlive(pid)) return { stopped: true, pid, reason: 'terminated' };
  process.kill(pid, 'SIGKILL');
  // Leave stale files for the next guarded bind. A successor may already own the socket.
  return { stopped: true, pid, reason: 'killed' };
}
