/**
 * Thin client of the warm CLI daemon (T15090 prototype; design: spec
 * `cli-warm-daemon`, protocol: `src/cli/warm/protocol.ts`).
 *
 * `bin/cleo.js` calls {@link tryWarmCli} before it starts the CLI unless
 * `CLEO_WARM=0`. It sends the caller's argv, cwd, environment and pid to the
 * daemon over `<cleoHome>/run/warm.sock` with the 0600 token beside it, then
 * copies the daemon's stdout and stderr bytes and exit code through unchanged.
 *
 * It returns `null` (run the command on the direct path) whenever the warm
 * path cannot answer before any output: no daemon, no token, a refused
 * request (auth, version skew, stale install, unsupported verb, closing), a
 * socket path the platform cannot bind, or no answer within the first-byte
 * timeout. Context reads acknowledge a dispatch offer before the daemon
 * can execute. After that acknowledgment a lost reply is a failure.
 *
 * On a miss, task reads (never version or help probes) start a daemon
 * detached for later calls ({@link autostartWarmDaemon}, T15091) and still
 * returns null, so no call waits for a cold start.
 *
 * No dependencies beyond Node and `@cleocode/paths`, so it adds almost
 * nothing to the Node floor.
 *
 * @task T15090
 * @task T15091
 */

import { accessSync, constants as fsConstants, lstatSync, readFileSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWarmSocketKey, getWarmSocketPath } from '@cleocode/paths';
import { isContextRead, isWarmCommand } from './warm-commands.js';

export { WARM_COMMANDS } from './warm-commands.js';

/** Must equal WARM_PROTOCOL_VERSION in src/cli/warm/protocol.ts. */
export const WARM_PROTOCOL_VERSION = 2;
/** Frame kinds; must equal WARM_FRAME_* in src/cli/warm/protocol.ts. */
export const WARM_FRAMES = Object.freeze({ stdout: 1, stderr: 2, exit: 3, refuse: 4, dispatch: 5 });
/** Longest Unix socket path every supported platform binds (macOS sun_path is 104 bytes). */
const MAX_SOCKET_PATH = 103;
/** Default wait for the daemon's first frame before falling back. */
const DEFAULT_FIRST_FRAME_MS = 3000;
/** Match the native client. E_WARM_TIMEOUT and malformed frames do not prove refusal. */
const BEFORE_DISPATCH = new Set([
  'E_WARM_AUTH',
  'E_WARM_VERSION',
  'E_WARM_PROTOCOL',
  'E_WARM_BAD_REQUEST',
  'E_WARM_UNSUPPORTED',
  'E_WARM_CLOSING',
  'E_WARM_STALE',
]);
/** Must equal WARM_LOCK_STALE_MS in src/cli/warm/lifecycle.ts. */
export const WARM_LOCK_STALE_MS = 30_000;
/** Must equal WARM_DAEMON_HEAP_MB in src/cli/warm/lifecycle.ts. */
export const WARM_DAEMON_HEAP_MB = 1536;

/** Socket paths already reported as unusable in this process (report once, T15741). */
const reportedSocketErrors = new Set();

/**
 * Report an unusable warm socket once per `(socketPath, reason)` on stderr (T15741).
 *
 * @param {{ write(b: Uint8Array): unknown }} stderr
 * @param {string} socketPath
 * @param {string} reason
 */
function reportWarmSocketOnce(stderr, socketPath, reason) {
  const key = `${socketPath}\0${reason}`;
  if (reportedSocketErrors.has(key)) return;
  reportedSocketErrors.add(key);
  stderr.write(
    Buffer.from(
      `[cleo] warm socket unavailable (${reason}): ${socketPath}; falling back to direct CLI\n`,
    ),
  );
}

/**
 * Reset the once-per-process warm socket warning cache (test seam, T15741).
 */
export function _resetWarmSocketWarnings() {
  reportedSocketErrors.clear();
}

/**
 * Socket, token, and lock paths for a CLEO home; must match the daemon's
 * (`getWarmSocketPath`, `getWarmSocketKey`, `WARM_RUN_DIR`).
 *
 * @param {string} cleoHome
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ socket: string, token: string, lock: string }}
 */
export function warmPaths(cleoHome, env = process.env) {
  const dir = join(cleoHome, 'run');
  const socket = getWarmSocketPath(cleoHome, { xdgRuntimeDir: env.XDG_RUNTIME_DIR });
  const key = getWarmSocketKey(socket);
  return {
    socket,
    token: join(dir, `warm-${key}.token`),
    lock: join(dir, `warm-${key}.lock`),
  };
}

/**
 * Inspect a Unix warm socket path and its runtime directory before connecting
 * or sending credentials (T15741).
 *
 * - `'ready'`: runtime dir is a non-symlink dir owned by the current uid with
 *   exact mode `0700`, and the socket entry is a non-symlink Unix socket.
 * - `'not-running'`: base runtime dir is an accessible writable directory, but
 *   the socket dir or socket entry does not exist yet (never call `connect()`).
 * - `'unusable'`: path exceeds 103 bytes, base dir is missing/inaccessible,
 *   lstat fails (`EACCES`, etc.), or dir/socket fails ownership/type/mode checks.
 *
 * @param {string} socketPath
 * @returns {{ status: 'ready' } | { status: 'not-running' } | { status: 'unusable', reason: string }}
 */
function inspectUnixSocketPath(socketPath) {
  const socketBytes = Buffer.byteLength(socketPath, 'utf8');
  if (socketBytes > MAX_SOCKET_PATH) {
    return {
      status: 'unusable',
      reason: `path length ${socketBytes} exceeds ${MAX_SOCKET_PATH}-byte Unix socket limit`,
    };
  }
  const parent = dirname(socketPath);
  let parentStat;
  try {
    parentStat = lstatSync(parent);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === 'ENOENT') {
      const base = dirname(parent);
      try {
        const baseStat = statSync(base);
        if (!baseStat.isDirectory()) {
          return {
            status: 'unusable',
            reason: `socket base directory is not a directory: ${base}`,
          };
        }
        accessSync(base, fsConstants.W_OK | fsConstants.X_OK);
      } catch (baseErr) {
        const baseCode = /** @type {NodeJS.ErrnoException} */ (baseErr).code;
        return {
          status: 'unusable',
          reason: `socket base directory is unavailable (${baseCode ?? 'error'}): ${base}`,
        };
      }
      return { status: 'not-running' };
    }
    return {
      status: 'unusable',
      reason: `cannot inspect socket directory (${code ?? 'error'})`,
    };
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return { status: 'unusable', reason: 'socket runtime directory is not a regular directory' };
  }
  if (typeof process.getuid === 'function' && parentStat.uid !== process.getuid()) {
    return { status: 'unusable', reason: 'socket runtime directory is owned by another user' };
  }
  const perms = parentStat.mode & 0o777;
  if (perms !== 0o700) {
    return {
      status: 'unusable',
      reason: `socket runtime directory permissions 0${perms.toString(8)} must be 0700`,
    };
  }
  let sockStat;
  try {
    sockStat = lstatSync(socketPath);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === 'ENOENT') return { status: 'not-running' };
    return {
      status: 'unusable',
      reason: `cannot inspect warm socket (${code ?? 'error'})`,
    };
  }
  if (sockStat.isSymbolicLink() || !sockStat.isSocket()) {
    return { status: 'unusable', reason: 'warm socket path is not a Unix socket' };
  }
  return { status: 'ready' };
}

/**
 * CI and test runners must explicitly opt into a resident process.
 * @param {NodeJS.ProcessEnv} env
 */
function warmEnabled(env) {
  if (env.CLEO_WARM === '0') return false;
  return (
    env.CLEO_WARM === '1' ||
    env.CLEO_WARM_AUTOSTART === '1' ||
    !(
      env.CI ||
      env.VITEST ||
      env.NODE_ENV === 'test' ||
      env.NODE_TEST_CONTEXT ||
      env.JEST_WORKER_ID
    )
  );
}

/**
 * Start a warm daemon detached for later calls (T15091). At most one start per
 * user runs at a time (the start lock); the daemon releases the lock once it
 * listens, with the nonce passed in CLEO_WARM_START_NONCE. Never throws and
 * never waits for the daemon. `CLEO_WARM_AUTOSTART=0` turns it off.
 *
 * @param {string} cleoHome
 * @param {{ env?: NodeJS.ProcessEnv, entry?: string }} [opts] - Test seams.
 * @returns {Promise<boolean>} Whether this call started one.
 */
export async function autostartWarmDaemon(cleoHome, opts = {}) {
  const env = opts.env ?? process.env;
  if (!warmEnabled(env) || env.CLEO_WARM_AUTOSTART === '0') return false;
  try {
    const [{ spawn }, { randomBytes }, fs, { socketIsLive, warmGuard }] = await Promise.all([
      import('node:child_process'),
      import('node:crypto'),
      import('node:fs'),
      import('./warm-lock.js'),
    ]);
    // Must match WARM_RUN_DIR, per-socket lock key, and WARM_LOG_NAME in src/cli/warm/lifecycle.ts.
    const dir = join(cleoHome, 'run');
    const resolved = warmPaths(cleoHome, env);
    const lock = resolved.lock;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const nonce = randomBytes(16).toString('hex');
    const release = warmGuard(lock);
    if (!release) return false;
    try {
      // Only a successful listen clears the lock. A dead starter still gets
      // one stale window of backoff, including crashes before the CLI loads.
      const held = fs.statSync(lock, { throwIfNoEntry: false });
      if (held && Date.now() - held.mtimeMs <= WARM_LOCK_STALE_MS) return false;
      // The daemon may have started and released its lock since the client's miss.
      if (await socketIsLive(resolved.socket)) return false;
      if (held) fs.unlinkSync(lock);
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce }), {
        flag: 'wx',
        mode: 0o600,
      });
      const log = fs.openSync(join(dir, 'warm.log'), 'a', 0o600);
      const child = spawn(
        process.execPath,
        [
          `--max-old-space-size=${WARM_DAEMON_HEAP_MB}`,
          '--disable-warning=ExperimentalWarning',
          opts.entry ?? fileURLToPath(new URL('./warm-daemon.js', import.meta.url)),
          // Runs as the T15059 supervisor of the daemon; must equal WARM_SUPERVISE_ARG.
          '--supervise',
        ],
        {
          detached: true,
          stdio: ['ignore', log, log],
          cwd: dir,
          env: { ...env, CLEO_WARM_START_NONCE: nonce },
        },
      );
      child.on('error', () => {});
      fs.closeSync(log);
      child.unref();
      fs.writeFileSync(lock, JSON.stringify({ pid: child.pid ?? 0, nonce }), { mode: 0o600 });
      return true;
    } finally {
      release();
    }
  } catch {
    return false;
  }
}

/**
 * The environment the CLI would see on the direct path: the shim's own
 * UV_THREADPOOL_SIZE (marked by CLEO_CLI_UV_THREADPOOL_SIZE) is dropped by the
 * CLI at startup, so it is dropped here too.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {Record<string, string>}
 */
export function callerEnv(env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  const marker = out.CLEO_CLI_UV_THREADPOOL_SIZE;
  if (marker !== undefined) {
    if (out.UV_THREADPOOL_SIZE === marker) delete out.UV_THREADPOOL_SIZE;
    delete out.CLEO_CLI_UV_THREADPOOL_SIZE;
  }
  return out;
}

/**
 * Run `cleo <args>` through the warm daemon.
 *
 * @param {string[]} args - Arguments after `cleo`.
 * @param {{ cleoHome?: string, version?: string, cwd?: string, env?: NodeJS.ProcessEnv,
 *   stdout?: { write(b: Uint8Array): unknown, isTTY?: boolean, columns?: number },
 *   stderr?: { write(b: Uint8Array): unknown, isTTY?: boolean },
 *   firstFrameMs?: number, daemonEntry?: string }} [opts] - Test seams; defaults are this process's.
 * @returns {Promise<number | null>} The exit code, or null: run the direct path.
 */
export async function tryWarmCli(args, opts = {}) {
  if (!isWarmCommand(args) || !warmEnabled(opts.env ?? process.env)) return null;
  const canStart = args[0] !== '--version' && args[0] !== '--help';
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const env = opts.env ?? process.env;
  let cleoHome;
  let paths;
  let token;
  let version;
  try {
    cleoHome = opts.cleoHome ?? (await import('@cleocode/paths')).getCleoHome();
    const derived = warmPaths(cleoHome, env);
    paths = opts.socketPath
      ? {
          ...derived,
          socket: opts.socketPath,
          token: join(cleoHome, 'run', `warm-${getWarmSocketKey(opts.socketPath)}.token`),
        }
      : derived;
    if (process.platform !== 'win32') {
      const check = inspectUnixSocketPath(paths.socket);
      if (check.status === 'unusable') {
        reportWarmSocketOnce(stderr, paths.socket, check.reason);
        return null;
      }
      if (check.status === 'not-running') {
        if (canStart) await autostartWarmDaemon(cleoHome, { env: opts.env, entry: opts.daemonEntry });
        return null;
      }
    }
    try {
      token = readFileSync(paths.token, 'utf8');
    } catch {
      // No token: no daemon runs. Start one for later calls; this one runs
      // on the direct path.
      if (canStart) await autostartWarmDaemon(cleoHome, { env: opts.env, entry: opts.daemonEntry });
      return null;
    }
    version =
      opts.version ??
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return null;
  }
  const request = {
    v: WARM_PROTOCOL_VERSION,
    token,
    version,
    argv: args,
    cwd: opts.cwd ?? process.cwd(),
    env: callerEnv(env),
    ppid: process.pid,
    // With the pid, identifies this process even after its pid is recycled.
    ppidStart: String(Math.round(performance.timeOrigin)),
    stdoutIsTTY: stdout.isTTY === true,
    stderrIsTTY: stderr.isTTY === true,
    ...(stdout.isTTY && stdout.columns ? { columns: stdout.columns } : {}),
  };
  const firstFrameMs =
    opts.firstFrameMs ?? (Number(env.CLEO_WARM_FIRST_FRAME_MS) || DEFAULT_FIRST_FRAME_MS);

  return new Promise((resolve) => {
    const socket = connect(paths.socket);
    let started = false;
    const context = isContextRead(args);
    let settled = false;
    let pending = Buffer.alloc(0);
    const settle = (/** @type {number | null} */ value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const lost = (/** @type {NodeJS.ErrnoException | undefined} */ err) => {
      if (settled) return;
      if (!started) {
        // Nothing listens on the socket (the daemon crashed or was killed):
        // start a fresh one for later calls (T15091).
        if (canStart && (err?.code === 'ECONNREFUSED' || err?.code === 'ENOENT')) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          void autostartWarmDaemon(cleoHome, { env: opts.env, entry: opts.daemonEntry }).then(() =>
            resolve(null),
          );
          return;
        }
        if (err && err.code && err.code !== 'ECONNREFUSED' && err.code !== 'ENOENT') {
          reportWarmSocketOnce(stderr, paths.socket, `${err.code}: ${err.message}`);
        }
        return settle(null);
      }
      stderr.write(Buffer.from('[cleo] warm daemon connection lost before the command finished\n'));
      settle(1);
    };
    let timer = setTimeout(() => lost(undefined), firstFrameMs);
    socket.once('connect', () => {
      if (settled) return;
      socket.write(JSON.stringify(request) + '\n');
    });
    socket.on('data', (chunk) => {
      if (settled) return;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 5) {
        const kind = pending.readUInt8(0);
        const length = pending.readUInt32BE(1);
        if (pending.length < 5 + length) break;
        const payload = pending.subarray(5, 5 + length);
        pending = pending.subarray(5 + length);
        if (kind === WARM_FRAMES.dispatch && !length && context && !started) {
          // Commit before the ACK can leave. No disconnect or timeout can now replay.
          started = true;
          clearTimeout(timer);
          timer = setTimeout(() => lost(undefined), 30_000);
          socket.write('+');
        } else if (kind === WARM_FRAMES.stdout || kind === WARM_FRAMES.stderr) {
          if (!started) clearTimeout(timer);
          started = true;
          (kind === WARM_FRAMES.stdout ? stdout : stderr).write(payload);
        } else if (kind === WARM_FRAMES.exit) {
          const code = payload.toString('utf8');
          return settle(/^\d{1,3}$/.test(code) && Number(code) <= 255 ? Number(code) : 1);
        } else if (kind === WARM_FRAMES.refuse && !started && BEFORE_DISPATCH.has(payload.toString('utf8'))) {
          return settle(null);
        } else {
          if (context && !started) return settle(1);
          return lost(undefined);
        }
      }
    });
    socket.once('error', lost);
    socket.once('close', () => lost(undefined));
  });
}
