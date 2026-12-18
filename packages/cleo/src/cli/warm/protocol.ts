/**
 * Wire protocol of the warm CLI daemon (T15090, design: spec `cli-warm-daemon`).
 *
 * A thin client (`bin/warm-client.js`, plain JS with no dependencies so it
 * adds nothing to the Node floor) connects to the daemon's Unix socket and
 * writes ONE request line: a JSON {@link WarmRequest} terminated by `\n`. The
 * daemon answers with frames of `[kind: u8][length: u32 BE][payload]`:
 *
 * - {@link WARM_FRAME_STDOUT} / {@link WARM_FRAME_STDERR}: bytes the command wrote,
 *   in order, unmodified.
 * - {@link WARM_FRAME_EXIT}: the exit code as ASCII digits; the last frame.
 * - {@link WARM_FRAME_REFUSE}: a refusal code (`E_WARM_*`) sent before any
 *   output, so the client can run the command on the direct path instead.
 *
 * The client keeps its own copy of these constants (it cannot import a
 * TypeScript module); `warm.test.ts` asserts the two copies agree.
 *
 * @task T15090
 */

/** Protocol version carried in every request; a mismatch is refused (2: adds `ppidStart`). */
export const WARM_PROTOCOL_VERSION = 2;

/** Frame kind: bytes for the caller's stdout. */
export const WARM_FRAME_STDOUT = 1;
/** Frame kind: bytes for the caller's stderr. */
export const WARM_FRAME_STDERR = 2;
/** Frame kind: the exit code (ASCII digits); always the final frame. */
export const WARM_FRAME_EXIT = 3;
/** Frame kind: refusal before any output; the client falls back to the direct path. */
export const WARM_FRAME_REFUSE = 4;

/**
 * Verbs the prototype serves warm. Read-only commands only: a request the
 * client abandons (timeout) may still run once in the daemon, which must be
 * harmless. `find` and `next` stay on the direct path until their own work
 * fits the warm budget (T15095).
 */
export const WARM_COMMANDS: readonly string[] = ['show', 'current'];

/**
 * Set on `globalThis` (to `true`) by `bin/warm-daemon.js` before it loads the
 * CLI: the CLI then runs no command at load, and its error exit ends only the
 * current request (`settleThenExit`), never the daemon.
 */
export const WARM_DAEMON_FLAG: unique symbol = Symbol.for('cleocode.cli.warmDaemon');

/**
 * Whether this process is the warm daemon.
 *
 * @returns True inside `bin/warm-daemon.js`.
 */
export function isWarmDaemonProcess(): boolean {
  return Reflect.get(globalThis, WARM_DAEMON_FLAG) === true;
}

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
/** Run directory (mode 0700) under the CLEO home. */
export const WARM_RUN_DIR = 'run';

/**
 * One request from the thin client: everything the CLI would read from its
 * own process if it ran directly, so the command sees the caller's identity,
 * never the daemon's.
 */
export interface WarmRequest {
  /** {@link WARM_PROTOCOL_VERSION}. */
  readonly v: number;
  /** Contents of the 0600 token file. */
  readonly token: string;
  /** The client's `@cleocode/cleo` package version; must equal the daemon's. */
  readonly version: string;
  /** Arguments after `cleo` (process.argv.slice(2) on the direct path). */
  readonly argv: readonly string[];
  /** The caller's working directory (selects the project). */
  readonly cwd: string;
  /** The caller's environment (session, agent, terminal and harness ids). */
  readonly env: Readonly<Record<string, string>>;
  /** Pid of the client process: the CLI's parent on the direct path, where the ppid-chain identity walk starts. */
  readonly ppid: number;
  /**
   * Start time of the client process (any string unique to its lifetime, e.g.
   * epoch ms): with `ppid` it keys the daemon's identity memo, so a recycled
   * pid never reuses another caller's terminal anchor.
   */
  readonly ppidStart: string;
  /** Whether the caller's stdout is a terminal. */
  readonly stdoutIsTTY: boolean;
  /** Whether the caller's stderr is a terminal. */
  readonly stderrIsTTY: boolean;
  /** Terminal width of the caller's stdout, when it is a terminal. */
  readonly columns?: number;
}

/**
 * Encode one response frame.
 *
 * @param kind - One of the `WARM_FRAME_*` kinds.
 * @param payload - Frame body.
 * @returns The framed bytes.
 */
export function encodeWarmFrame(kind: number, payload: Uint8Array | string): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  const head = Buffer.alloc(5);
  head.writeUInt8(kind, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/**
 * Validate a decoded request line. Returns a refusal code, or null when the
 * shape is acceptable (the token and version are checked by the server).
 *
 * @param value - The parsed JSON value.
 * @returns `null` when valid, else the `E_WARM_*` refusal code.
 */
export function checkWarmRequestShape(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return 'E_WARM_BAD_REQUEST';
  const r = value as Record<string, unknown>;
  if (r['v'] !== WARM_PROTOCOL_VERSION) return 'E_WARM_PROTOCOL';
  const strings = ['token', 'version', 'cwd', 'ppidStart'];
  if (strings.some((k) => typeof r[k] !== 'string')) return 'E_WARM_BAD_REQUEST';
  const argv = r['argv'];
  if (!Array.isArray(argv) || argv.some((a) => typeof a !== 'string')) return 'E_WARM_BAD_REQUEST';
  const env = r['env'];
  if (typeof env !== 'object' || env === null) return 'E_WARM_BAD_REQUEST';
  if (Object.values(env).some((v) => typeof v !== 'string')) return 'E_WARM_BAD_REQUEST';
  if (typeof r['ppid'] !== 'number' || !Number.isInteger(r['ppid'])) return 'E_WARM_BAD_REQUEST';
  if (typeof r['stdoutIsTTY'] !== 'boolean' || typeof r['stderrIsTTY'] !== 'boolean')
    return 'E_WARM_BAD_REQUEST';
  return null;
}
