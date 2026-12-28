/**
 * Wire protocol of the warm CLI daemon (T15090, design: spec `cli-warm-daemon`).
 *
 * A thin client (`bin/warm-client.js`, plain JS with no dependencies so it
 * adds nothing to the Node floor) connects to the daemon's Unix socket and
 * writes a request line: a JSON {@link WarmRequest} terminated by `\n`. The
 * daemon answers with frames of `[kind: u8][length: u32 BE][payload]`:
 *
 * - {@link WARM_FRAME_STDOUT} / {@link WARM_FRAME_STDERR}: bytes the command wrote,
 *   in order, unmodified.
 * - {@link WARM_FRAME_EXIT}: the exit code as ASCII digits; the last frame.
 * - {@link WARM_FRAME_REFUSE}: a refusal before dispatch.
 * - {@link WARM_FRAME_DISPATCH}: the daemon is ready for a context read.
 *   The client commits by sending one '+' byte. Until then the daemon
 *   cannot execute, even if the client's queue deadline races this frame.
 *
 * The client keeps its own copy of these constants (it cannot import a
 * TypeScript module); `warm.test.ts` asserts the two copies agree.
 *
 * @task T15090
 */

/**
 * Protocol version carried in every request; 2 adds `ppidStart`. Raise it only when the request
 * line changes. Peers of different package versions never serve each other, and an older daemon
 * refuses a higher number without closing, which would keep every new client off it (T15847).
 */
export const WARM_PROTOCOL_VERSION = 2;

/** Frame kind: bytes for the caller's stdout. */
export const WARM_FRAME_STDOUT = 1;
/** Frame kind: bytes for the caller's stderr. */
export const WARM_FRAME_STDERR = 2;
/** Frame kind: the exit code (ASCII digits); always the final frame. */
export const WARM_FRAME_EXIT = 3;
/** Frame kind: refusal before output. Only a pre-dispatch refusal permits retrying a context read. */
export const WARM_FRAME_REFUSE = 4;
/** Empty dispatch offer. A context read requires a one-byte acknowledgment. */
export const WARM_FRAME_DISPATCH = 5;

/**
 * Whole verbs safe to retry before output. The shared isWarmCommand predicate
 * also handles grouped commands and context reads requiring preflight.
 */
export const WARM_COMMANDS: readonly string[] = [
  'show',
  'find',
  'next',
  'current',
  'list',
  '--version',
  '--help',
];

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
