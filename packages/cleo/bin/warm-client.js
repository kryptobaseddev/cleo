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
 * No dependencies beyond Node and `@cleocode/paths`, so it adds almost
 * nothing to the Node floor.
 *
 * @task T15090
 */

import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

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
 *   firstFrameMs?: number }} [opts] - Test seams; defaults are this process's.
 * @returns {Promise<number | null>} The exit code, or null: run the direct path.
 */
export async function tryWarmCli(args, opts = {}) {
  if (!WARM_COMMANDS.includes(args[0] ?? '') || args.includes('--help') || args.includes('-h'))
    return null;
  let paths;
  let token;
  let version;
  try {
    const cleoHome = opts.cleoHome ?? (await import('@cleocode/paths')).getCleoHome();
    paths = warmPaths(cleoHome);
    if (Buffer.byteLength(paths.socket) > MAX_SOCKET_PATH) return null;
    token = readFileSync(paths.token, 'utf8');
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
    const lost = () => {
      if (settled) return;
      if (!started) return settle(null);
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
          return lost();
        }
      }
    });
    socket.once('error', lost);
    socket.once('close', lost);
  });
}
