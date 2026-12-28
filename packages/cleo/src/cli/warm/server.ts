/**
 * Warm CLI daemon server (T15090 prototype, design: spec `cli-warm-daemon`).
 *
 * One long-lived process keeps the CLI's modules loaded and its stores open,
 * and runs each request through the SAME CLI entry the direct path uses
 * (`runWarmCliRequest` in `../index.ts`). What the CLI would read from its
 * own process is taken from the request instead, for the duration of that
 * request only:
 *
 * - argv, cwd and the environment (session, agent, terminal and harness ids);
 * - `process.ppid`, where the terminal-identity ppid walk starts, so an
 *   implicit session binds the caller's terminal, never the daemon's, and the
 *   caller's start time ({@link CALLER_START_KEY}), which keys core's anchor
 *   memo with it so a recycled pid never reuses an earlier caller's anchor;
 * - stdout/stderr TTY flags and width;
 * - stdout, stderr and the exit code: writes are routed to the caller by an
 *   AsyncLocalStorage context, and `process.exit` ends the request (it throws
 *   a {@link WarmExit} sentinel instead of ending the daemon).
 *
 * Requests run one at a time, each under a deadline: a request still running
 * at its deadline gets exit 1 (or a refusal for a replayable command with no
 * output) and the daemon closes, so a hung command can never
 * wedge the queue behind it. Reads are never stale: every SQLite statement
 * sees the latest committed write of any other process (WAL), and the store
 * handles are the only state kept between requests that a write can change.
 *
 * For a context read, a refusal ({@link WARM_FRAME_REFUSE}) guarantees
 * that the command was never dispatched.
 *
 * @task T15090
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import type { WorktreeScope } from '@cleocode/core/project-scope';
import { CALLER_START_KEY } from '@cleocode/core/sessions/terminal-identity.js';
import { isContextRead, isWarmCommand } from '../../../bin/warm-commands.js';
import { warmGuard } from '../../../bin/warm-lock.js';
import { socketIsLive } from './lifecycle.js';
import {
  checkWarmRequestShape,
  encodeWarmFrame,
  WARM_FRAME_DISPATCH,
  WARM_FRAME_EXIT,
  WARM_FRAME_REFUSE,
  WARM_FRAME_STDERR,
  WARM_FRAME_STDOUT,
  type WarmRequest,
} from './protocol.js';

/** Thrown by the virtualised `process.exit` to unwind a finished request. */
export class WarmExit extends Error {
  /** The exit code the command asked for. */
  readonly code: number;
  /** @param code - The requested exit code. */
  constructor(code: number) {
    super(`warm request exited with ${code}`);
    this.name = 'WarmExit';
    this.code = code;
  }
}

/** Options for {@link startWarmServer}. */
export interface WarmServerOptions {
  /** Absolute socket path (its directory is created with mode 0700). */
  readonly socketPath: string;
  /** Absolute path of the 0600 token file written at start. */
  readonly tokenPath: string;
  /** The daemon's `@cleocode/cleo` version; requests from another version are refused. */
  readonly version: string;
  /** Check whether a context read can run passively before offering dispatch. */
  readonly preflight?: () => Promise<boolean>;
  /** Run an admitted request, optionally scheduling writes after the reply. */
  readonly run: (deferUntilResponse?: WorktreeScope['deferUntilResponse']) => Promise<void>;
  /** Value `process.argv[1]` takes during a request (the CLI entry path). */
  readonly entryPath: string;
  /** Files whose change (an upgrade in place of the CLI or core) makes the daemon refuse and exit. */
  readonly staleWatchPaths?: readonly string[];
  /** Longest a request may run before it is answered and the daemon closes (default 30 s). */
  readonly requestTimeoutMs?: number;
  /** Exit after this long without a request (default 10 minutes). */
  readonly idleMs?: number;
  /** Exit after a request leaves the resident set above this many MB (default 1024). */
  readonly maxRssMb?: number;
  /** Called after each request with the number served so far (T15091: the state file). */
  readonly onServed?: (served: number) => void;
  /** Called once when the server has closed (idle, stale, memory cap or close()). */
  readonly onClose?: (reason: string) => void;
}

/** Live server handle. */
export interface WarmServerHandle {
  /** Stop listening, remove the socket and token, and settle. */
  close(reason?: string): Promise<void>;
  /** Number of requests served. */
  readonly served: () => number;
}

/** Per-request routing state, read through {@link requestScope}. */
interface RequestScope {
  readonly socket: Socket;
  readonly ppid: number;
  readonly ppidStart: string;
  /** No caller-visible output is allowed until the client acknowledges dispatch. */
  phase: 'preflight' | 'noisy' | 'running';
  /** Whether any output frame was sent (a refusal is possible only before). */
  wrote: boolean;
  done: boolean;
  exitCode: number;
  readonly finished: Promise<void>;
  finish(code: number): void;
}

const requestScope = new AsyncLocalStorage<RequestScope>();
let virtualised = false;

/**
 * Route process-level reads and writes through the current request, once per
 * process. Outside a request every patched member behaves as before.
 */
function virtualiseProcess(): void {
  if (virtualised) return;
  virtualised = true;
  for (const [stream, kind] of [
    [process.stdout, WARM_FRAME_STDOUT],
    [process.stderr, WARM_FRAME_STDERR],
  ] as const) {
    const original = stream.write.bind(stream) as (
      chunk: Uint8Array | string,
      ...rest: unknown[]
    ) => boolean;
    const routed = (chunk: Uint8Array | string, ...rest: unknown[]): boolean => {
      const scope = requestScope.getStore();
      if (!scope) return original(chunk, ...rest);
      if (scope.phase !== 'running') {
        scope.phase = 'noisy';
      } else if (!scope.done && !scope.socket.destroyed) {
        const encoding = typeof rest[0] === 'string' ? (rest[0] as BufferEncoding) : 'utf8';
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk;
        scope.wrote = true;
        scope.socket.write(encodeWarmFrame(kind, bytes));
      }
      const callback = rest.find((r) => typeof r === 'function') as (() => void) | undefined;
      if (callback) queueMicrotask(callback);
      return true;
    };
    stream.write = routed as typeof stream.write;
  }
  const realExit = process.exit.bind(process);
  process.exit = ((code?: number | string | null) => {
    const scope = requestScope.getStore();
    if (!scope) return realExit(code ?? undefined);
    const resolved = normaliseExitCode(code ?? process.exitCode);
    scope.finish(resolved);
    throw new WarmExit(resolved);
  }) as typeof process.exit;
  const realPpid = process.ppid;
  Object.defineProperty(process, 'ppid', {
    configurable: true,
    get: () => requestScope.getStore()?.ppid ?? realPpid,
  });
  Object.defineProperty(globalThis, CALLER_START_KEY, {
    configurable: true,
    get: () => requestScope.getStore()?.ppidStart,
  });
  // A WarmExit thrown where nothing awaits it (a timer, a detached promise)
  // has already finished its request; anything else is a daemon fault.
  process.on('unhandledRejection', (reason) => {
    if (reason instanceof WarmExit) return;
    throw reason;
  });
  process.on('uncaughtException', (error) => {
    if (error instanceof WarmExit) return;
    process.stderr.write(
      `[cleo warm] uncaught exception, exiting: ${error.stack ?? error.message}\n`,
    );
    realExit(70);
  });
}

/**
 * Coerce a `process.exit` / `process.exitCode` value to an integer code.
 *
 * @param code - The value the command supplied.
 * @returns Its integer exit code (0 when absent).
 */
function normaliseExitCode(code: number | string | null | undefined): number {
  if (code === undefined || code === null || code === '') return 0;
  const n = Number(code);
  return Number.isInteger(n) ? n : 1;
}

/**
 * Compare two tokens in constant time.
 *
 * @param a - Presented token.
 * @param b - Expected token.
 * @returns Whether they are equal.
 */
function tokensMatch(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Identity of files for stale detection: each one's mtime and size ('-' when absent).
 *
 * @param paths - Files to stat.
 */
function filesIdentity(paths: readonly string[]): string {
  return paths
    .map((path) => {
      try {
        const s = statSync(path);
        return `${s.mtimeMs}:${s.size}`;
      } catch {
        return '-';
      }
    })
    .join('|');
}

/**
 * Replace the process environment's contents (keeping the native-backed
 * `process.env` object) and return the previous contents.
 *
 * @param next - The environment to apply.
 */
function swapEnv(next: Readonly<Record<string, string>>): Record<string, string> {
  const previous: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) previous[k] = v;
    if (!Object.hasOwn(next, k)) delete process.env[k];
  }
  // Each write crosses into libuv. Most keys are identical on consecutive calls.
  for (const [k, v] of Object.entries(next)) if (previous[k] !== v) process.env[k] = v;
  return previous;
}

/**
 * Override a stream's TTY flags for one request; returns the restorer.
 *
 * @param stream - process.stdout or process.stderr.
 * @param isTTY - The caller's flag.
 * @param columns - The caller's width, when a terminal.
 */
function overrideTty(stream: NodeJS.WriteStream, isTTY: boolean, columns?: number): () => void {
  const saved = {
    isTTY: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
    columns: Object.getOwnPropertyDescriptor(stream, 'columns'),
  };
  Object.defineProperty(stream, 'isTTY', { configurable: true, writable: true, value: isTTY });
  Object.defineProperty(stream, 'columns', { configurable: true, writable: true, value: columns });
  return () => {
    for (const key of ['isTTY', 'columns'] as const) {
      const d = saved[key];
      if (d) Object.defineProperty(stream, key, d);
      else Reflect.deleteProperty(stream, key);
    }
  };
}

/**
 * Start the warm daemon's socket server.
 *
 * Refuses to start (throws) when another daemon answers on the socket. Writes
 * a fresh random token (mode 0600) each start, so a client holding an old
 * token is refused and falls back.
 *
 * @param opts - Socket, token, version, runner and lifecycle limits.
 * @returns A handle that closes the server.
 */
/**
 * Verify that `dir` is a regular directory (never a symlink) owned by the
 * current user with exact `0700` permissions (T15741).
 */
function verifySecureDir(dir: string): void {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`warm runtime directory is not a regular directory: ${dir}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`warm runtime directory is owned by another user: ${dir}`);
  }
  const perms = stat.mode & 0o777;
  if (perms !== 0o700) {
    throw new Error(
      `warm runtime directory has unsafe permissions 0${perms.toString(8)} (expected 0700): ${dir}`,
    );
  }
}

/**
 * Create `dir` non-recursively with mode `0700` and verify ownership, type,
 * and permissions without ever following a symlink or chmodding a symlink
 * target (T15741).
 */
function ensureSecureDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`warm runtime directory is not a regular directory: ${dir}`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`warm runtime directory is owned by another user: ${dir}`);
  }
  const perms = stat.mode & 0o777;
  if ((perms & 0o077) !== 0) {
    throw new Error(
      `warm runtime directory has unsafe permissions 0${perms.toString(8)} (expected 0700): ${dir}`,
    );
  }
  if (perms !== 0o700) {
    chmodSync(dir, 0o700);
  }
  verifySecureDir(dir);
}

export async function startWarmServer(opts: WarmServerOptions): Promise<WarmServerHandle> {
  if (process.platform !== 'win32') {
    ensureSecureDir(dirname(opts.socketPath));
  }
  const tokenDir = dirname(opts.tokenPath);
  if (tokenDir !== dirname(opts.socketPath) || process.platform === 'win32') {
    mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
    chmodSync(tokenDir, 0o700);
  }
  const token = randomBytes(32).toString('hex');
  virtualiseProcess();
  const idleMs = opts.idleMs ?? 10 * 60_000;
  const maxRssMb = opts.maxRssMb ?? 1024;
  const requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  const watched = opts.staleWatchPaths ?? [];
  const watchedAtStart = filesIdentity(watched);
  let served = 0;
  let queue: Promise<void> = Promise.resolve();
  let closing: Promise<void> | null = null;
  let idleTimer: NodeJS.Timeout | null = null;

  const server: Server = createServer((socket) => {
    resetIdle();
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      const nl = buffered.indexOf('\n');
      if (nl < 0) {
        if (buffered.length > 1_048_576) {
          // A refusal promises that no later chunk can dispatch this request.
          socket.removeAllListeners('data');
          refuse(socket, 'E_WARM_BAD_REQUEST');
        }
        return;
      }
      const line = buffered.slice(0, nl);
      buffered = '';
      socket.removeAllListeners('data');
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        refuse(socket, 'E_WARM_BAD_REQUEST');
        return;
      }
      const shapeError = checkWarmRequestShape(parsed);
      if (shapeError) {
        refuse(socket, shapeError);
        return;
      }
      const request = parsed as WarmRequest;
      if (!tokensMatch(request.token, token)) return refuse(socket, 'E_WARM_AUTH');
      if (request.version !== opts.version) {
        refuse(socket, 'E_WARM_VERSION');
        void close('version');
        return;
      }
      if (!isWarmCommand(request.argv)) return refuse(socket, 'E_WARM_UNSUPPORTED');
      queue = queue.then(() => serve(request, socket));
    });
    socket.on('error', () => socket.destroy());
  });

  /** Send a refusal frame and close the connection. */
  function refuse(socket: Socket, code: string): void {
    socket.end(encodeWarmFrame(WARM_FRAME_REFUSE, code));
  }

  /** Whether `work` is still unsettled at the request deadline. */
  async function overruns(work: Promise<void>): Promise<boolean> {
    let deadline: NodeJS.Timeout | undefined;
    const late = await Promise.race([
      work.then(() => false),
      new Promise<boolean>((r) => {
        deadline = setTimeout(() => r(true), requestTimeoutMs);
      }),
    ]);
    clearTimeout(deadline);
    return late;
  }

  /** A timed-out caller cannot ACK a queued request, even across a socket close race. */
  async function confirmDispatch(scope: RequestScope): Promise<boolean> {
    const { socket } = scope;
    if (opts.preflight && !(await opts.preflight())) return false;
    if (scope.phase !== 'preflight' || scope.done || socket.destroyed) return false;
    return new Promise((resolve) => {
      socket.once('close', () => resolve(false));
      socket.once('data', (ack: string) => resolve(ack === '+'));
      socket.write(encodeWarmFrame(WARM_FRAME_DISPATCH, ''));
    });
  }

  /** Run one request with the caller's process view, then restore the daemon's. */
  async function serve(request: WarmRequest, socket: Socket): Promise<void> {
    if (socket.destroyed) return;
    if (closing) return refuse(socket, 'E_WARM_CLOSING');
    if (filesIdentity(watched) !== watchedAtStart) {
      refuse(socket, 'E_WARM_STALE');
      void close('stale');
      return;
    }
    const context = isContextRead(request.argv);
    const afterResponse: Array<{
      readonly name: string;
      readonly work: () => Promise<void>;
      state: 'not started' | 'unfinished' | 'settled';
    }> = [];
    // Set at a deadline: this caller's work may still run, and nothing more may start.
    let abandoned = false;
    let finish: (code: number) => void = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = (code: number) => {
        if (scope.done) return;
        scope.done = true;
        scope.exitCode = code;
        if (scope.phase !== 'running') refuse(socket, 'E_WARM_UNSUPPORTED');
        else socket.end(encodeWarmFrame(WARM_FRAME_EXIT, String(code)));
        resolve();
      };
    });
    const scope: RequestScope = {
      socket,
      ppid: request.ppid,
      ppidStart: request.ppidStart,
      phase: context ? 'preflight' : 'running',
      wrote: false,
      done: false,
      exitCode: 0,
      finished,
      finish: (code) => finish(code),
    };
    const savedCwd = process.cwd();
    const savedArgv = process.argv;
    const savedEnv = swapEnv(request.env);
    const restoreOut = overrideTty(process.stdout, request.stdoutIsTTY, request.columns);
    const restoreErr = overrideTty(process.stderr, request.stderrIsTTY);
    process.exitCode = undefined;
    try {
      process.chdir(request.cwd);
      process.argv = [process.execPath, opts.entryPath, ...request.argv];
      const ran = requestScope.run(scope, async () => {
        try {
          if (context) {
            if (!(await confirmDispatch(scope)) || scope.done || scope.phase !== 'preflight')
              return scope.finish(1);
            scope.phase = 'running';
          }
          await opts.run(
            context
              ? (name, work) =>
                  afterResponse.push({
                    name,
                    work: AsyncLocalStorage.bind(work),
                    state: 'not started',
                  })
              : undefined,
          );
          scope.finish(normaliseExitCode(process.exitCode));
        } catch (error) {
          if (error instanceof WarmExit) return;
          const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
          process.stderr.write(`[cleo warm] request failed: ${message}\n`);
          scope.finish(1);
        }
      });
      if (await overruns(finished)) {
        // The command still runs and holds the process: answer the caller,
        // then close, so nothing waits behind it.
        abandoned = true;
        if (scope.phase !== 'running') {
          scope.finish(1);
        } else if (!scope.wrote && !context) {
          scope.done = true;
          refuse(socket, 'E_WARM_TIMEOUT');
        } else {
          requestScope.run(scope, () =>
            process.stderr.write(
              `[cleo warm] request still running after ${requestTimeoutMs} ms; the daemon is closing\n`,
            ),
          );
          scope.finish(1);
        }
        void close('request-timeout');
        return;
      }
      // Let the unwinding command settle before the daemon's view returns.
      await Promise.race([ran, new Promise((r) => setTimeout(r, 1000).unref())]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!scope.done) {
        requestScope.run(scope, () => process.stderr.write(`[cleo warm] ${message}\n`));
        scope.finish(1);
      }
    } finally {
      // The response is complete. Settle optional work before another caller can
      // replace cwd and process.env. A failed job can never change the exit code.
      if (afterResponse.length) {
        const settle = async () => {
          if (!socket.destroyed && !socket.writableFinished) {
            await new Promise<void>((resolve) => {
              socket.once('finish', resolve);
              socket.once('close', () => resolve());
            });
          }
          if (abandoned) return;
          await Promise.all(
            afterResponse.map(async (job) => {
              job.state = 'unfinished';
              try {
                await job.work();
              } catch {
                // Optional work: the caller already has its answer.
              }
              job.state = 'settled';
            }),
          );
        };
        // Like a hung command, a hung job or a caller that never reads ends the daemon.
        if (await overruns(settle())) {
          abandoned = true;
          socket.destroy();
          void close('request-timeout');
        }
        const dropped = afterResponse.filter((job) => job.state !== 'settled');
        if (dropped.length)
          process.stderr.write(
            `[cleo warm] dropped after ${requestTimeoutMs} ms: ${dropped.map((job) => `${job.name} (${job.state})`).join(', ')}\n`,
          );
      }
      process.exitCode = undefined;
      restoreOut();
      restoreErr();
      // Abandoned work keeps its caller's view: this daemon is closing and serves nobody else.
      if (!abandoned) {
        process.argv = savedArgv;
        swapEnv(savedEnv);
        try {
          process.chdir(savedCwd);
        } catch {
          // The daemon's own cwd vanished; nothing resolves against it.
        }
      }
      if (scope.phase === 'running') {
        served++;
        opts.onServed?.(served);
      }
      resetIdle();
      if (process.memoryUsage().rss / 1_048_576 > maxRssMb) void close('memory');
    }
  }

  /** Re-arm the idle timer. */
  function resetIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => void close('idle'), idleMs);
  }

  /** Close once: stop listening, remove the socket and token files. */
  function close(reason = 'closed'): Promise<void> {
    if (closing) return closing;
    if (idleTimer) clearTimeout(idleTimer);
    closing = new Promise<void>((resolve) => {
      rmSync(opts.tokenPath, { force: true });
      // Node unlinks its Unix socket on close. A second unlink can hit a successor.
      server.close(() => resolve());
    }).then(() => opts.onClose?.(reason));
    return closing;
  }

  const release = warmGuard(opts.socketPath);
  if (!release)
    throw new Error(`a warm daemon already listens or is starting on ${opts.socketPath}`);
  try {
    if (process.platform !== 'win32') {
      verifySecureDir(dirname(opts.socketPath));
    }
    if (await socketIsLive(opts.socketPath)) {
      throw new Error(`a warm daemon already listens on ${opts.socketPath}`);
    }
    rmSync(opts.socketPath, { force: true });
    const tmpToken = `${opts.tokenPath}.${process.pid}.tmp`;
    writeFileSync(tmpToken, token, { mode: 0o600 });
    renameSync(tmpToken, opts.tokenPath);

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    chmodSync(opts.socketPath, 0o600);
  } finally {
    release();
  }
  resetIdle();
  return { close, served: () => served };
}
