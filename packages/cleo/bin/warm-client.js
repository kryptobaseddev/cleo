/**
 * Thin client of the warm CLI daemon (T15090 prototype; design: spec
 * `cli-warm-daemon`, protocol: `src/cli/warm/protocol.ts`).
 *
 * `bin/cleo.js` calls {@link tryWarmCli} before it starts the CLI when
 * `CLEO_WARM=1`. It sends the caller's argv, cwd, environment and pid to the
 * daemon over `<cleoHome>/run/warm.sock` with the 0600 token beside it, then
 * copies the daemon's stdout and stderr bytes and exit code through unchanged.
 *
 * It returns `null` (run the command on the direct path) whenever the warm
 * path cannot answer before any output: no daemon, no token, a refused
 * request (auth, version skew, stale install, unsupported verb, closing), a
 * socket path the platform cannot bind, or no answer within the first-byte
 * timeout. Only read commands are sent, so a request the client abandoned and
 * the daemon still runs is harmless.
 *
 * When it finds no daemon (no token, or nothing listening) it starts one
 * detached for later calls ({@link autostartWarmDaemon}, T15091) and still
 * returns null, so no call waits for a cold start.
 *
 * No dependencies beyond Node and `@cleocode/paths`, so it adds almost
 * nothing to the Node floor.
 *
 * @task T15090
 * @task T15091
 */

import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Must equal WARM_PROTOCOL_VERSION in src/cli/warm/protocol.ts. */
export const WARM_PROTOCOL_VERSION = 2;
/** Frame kinds; must equal WARM_FRAME_* in src/cli/warm/protocol.ts. */
export const WARM_FRAMES = Object.freeze({ stdout: 1, stderr: 2, exit: 3, refuse: 4 });
/** Verbs sent to the daemon; must equal WARM_COMMANDS in src/cli/warm/protocol.ts. */
export const WARM_COMMANDS = Object.freeze(['show', 'find', 'next', 'current']);

/** Longest Unix socket path every supported platform binds (macOS sun_path is 104 bytes). */
const MAX_SOCKET_PATH = 103;
/** Default wait for the daemon's first frame before falling back. */
const DEFAULT_FIRST_FRAME_MS = 3000;
/** Must equal WARM_LOCK_STALE_MS in src/cli/warm/lifecycle.ts. */
export const WARM_LOCK_STALE_MS = 30_000;
/** Must equal WARM_DAEMON_HEAP_MB in src/cli/warm/lifecycle.ts. */
export const WARM_DAEMON_HEAP_MB = 1536;

/**
 * Socket and token paths under a CLEO home; must match the daemon's
 * (`WARM_RUN_DIR`, `WARM_SOCKET_NAME`, `WARM_TOKEN_NAME`).
 *
 * @param {string} cleoHome
 * @returns {{ socket: string, token: string }}
 */
export function warmPaths(cleoHome) {
  const dir = join(cleoHome, 'run');
  return { socket: join(dir, 'warm.sock'), token: join(dir, 'warm.token') };
}

/**
 * Whether a process exists (EPERM counts: it exists).
 *
 * @param {number} pid
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/**
 * Take the single-flight start lock (O_EXCL), replacing a stale one (older
 * than WARM_LOCK_STALE_MS, or its pid gone) once. Same rules as
 * acquireStartLock in src/cli/warm/lifecycle.ts.
 *
 * @param {typeof import('node:fs')} fs
 * @param {string} lock
 * @param {string} nonce
 * @returns {boolean}
 */
function acquireStartLock(fs, lock, nonce) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce }), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST' || attempt > 0) return false;
      let stale;
      try {
        stale = Date.now() - fs.statSync(lock).mtimeMs > WARM_LOCK_STALE_MS;
        if (!stale) {
          const held = JSON.parse(fs.readFileSync(lock, 'utf8'));
          stale = typeof held.pid === 'number' && !pidAlive(held.pid);
        }
      } catch {
        // Unreadable and young: a start is still writing it.
        stale = false;
      }
      if (!stale) return false;
      fs.rmSync(lock, { force: true });
    }
  }
  return false;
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
  if (env.CLEO_WARM_AUTOSTART === '0') return false;
  try {
    const [{ spawn }, { randomBytes }, fs] = await Promise.all([
      import('node:child_process'),
      import('node:crypto'),
      import('node:fs'),
    ]);
    // Must match WARM_RUN_DIR, WARM_LOCK_NAME and WARM_LOG_NAME in src/cli/warm/lifecycle.ts.
    const dir = join(cleoHome, 'run');
    const lock = join(dir, 'warm.lock');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const nonce = randomBytes(16).toString('hex');
    if (!acquireStartLock(fs, lock, nonce)) return false;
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
  if (!WARM_COMMANDS.includes(args[0] ?? '') || args.includes('--help') || args.includes('-h'))
    return null;
  let cleoHome;
  let paths;
  let token;
  let version;
  try {
    cleoHome = opts.cleoHome ?? (await import('@cleocode/paths')).getCleoHome();
    paths = warmPaths(cleoHome);
    if (Buffer.byteLength(paths.socket) > MAX_SOCKET_PATH) return null;
    try {
      token = readFileSync(paths.token, 'utf8');
    } catch {
      // No token: no daemon runs. Start one for later calls; this one runs
      // on the direct path.
      await autostartWarmDaemon(cleoHome, { env: opts.env, entry: opts.daemonEntry });
      return null;
    }
    version =
      opts.version ??
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return null;
  }
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const env = opts.env ?? process.env;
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
        if (err?.code === 'ECONNREFUSED' || err?.code === 'ENOENT') {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          void autostartWarmDaemon(cleoHome, { env: opts.env, entry: opts.daemonEntry }).then(() =>
            resolve(null),
          );
          return;
        }
        return settle(null);
      }
      stderr.write(Buffer.from('[cleo] warm daemon connection lost before the command finished\n'));
      settle(1);
    };
    const timer = setTimeout(() => {
      if (!started) settle(null);
    }, firstFrameMs);
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 5) {
        const kind = pending.readUInt8(0);
        const length = pending.readUInt32BE(1);
        if (pending.length < 5 + length) break;
        const payload = pending.subarray(5, 5 + length);
        pending = pending.subarray(5 + length);
        if (kind === WARM_FRAMES.stdout || kind === WARM_FRAMES.stderr) {
          started = true;
          (kind === WARM_FRAMES.stdout ? stdout : stderr).write(payload);
        } else if (kind === WARM_FRAMES.exit) {
          const code = Number(payload.toString('utf8'));
          return settle(Number.isInteger(code) ? code : 1);
        } else {
          return lost(undefined);
        }
      }
    });
    socket.once('error', lost);
    socket.once('close', () => lost(undefined));
  });
}
