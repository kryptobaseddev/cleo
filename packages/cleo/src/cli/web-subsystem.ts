/**
 * Web subsystem — expresses the CLEO Studio web server as a supervised daemon
 * {@link Subsystem} via `defineSubsystem()`.
 *
 * This is the **R6 migration target**: the standalone spawn loop that previously
 * lived in `commands/web.ts` is moved here so a `SubsystemRegistry` can drive
 * its `start → healthProbe → shutdown` lifecycle identically to every other
 * long-running concern (the gateway, the GC cron, …).
 *
 * The CLI command (`cleo web start/stop/status/restart`) delegates the heavy
 * lifecycle logic here; the command handlers themselves remain thin citty
 * dispatch. No `@cleocode/cleo` dependency is introduced in this module — it
 * only imports from `@cleocode/contracts`, `@cleocode/core`, and Node built-ins.
 *
 * Context threaded from `start()` into `shutdown()`:
 * - `pid`      — the child process PID for SIGTERM/SIGKILL escalation.
 * - `pidFile`  — path to the atomic PID file for cleanup on shutdown.
 * - `logFile`  — path to the server log (informational).
 *
 * @packageDocumentation
 * @module @cleocode/cleo/cli
 *
 * @task T11506 R6-T1 — create web-subsystem.ts; delete standalone spawn
 * @task T11257 R6 — migrate web command → daemon subsystem
 * @saga T11243 SG-RUNTIME-UNIFICATION
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SubsystemHealth, SubsystemState } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError, getCleoHome } from '@cleocode/core';
import { pushWarning } from '@cleocode/core/output';
import { defineSubsystem } from '@cleocode/runtime/daemon';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default TCP port the Studio web server binds to (preserved from the old web.ts). */
export const WEB_DEFAULT_PORT = 3456;

/** Default bind host (loopback only by default). */
export const WEB_DEFAULT_HOST = '127.0.0.1';

/** Logical subsystem name — matches the supervised `child_id`. */
export const WEB_SUBSYSTEM_NAME = 'cleo-web';

/** Grace-period iterations at 500 ms each (30 s total) before SIGKILL. */
const SIGTERM_GRACE_ITERATIONS = 60;

/** Startup poll iterations at 500 ms each (15 s total). */
const STARTUP_POLL_ITERATIONS = 30;

/** How often a Studio that gives no answer is asked before it counts as unknown. */
const HEALTH_ASKS = 3;

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** Identify a source checkout from the executing CLI's own layout, never from ambient cwd. */
function resolveStudioCheckout(moduleUrl: string): string | undefined {
  try {
    const packageRoot = resolve(dirname(fileURLToPath(moduleUrl)), '..', '..');
    const checkout = resolve(packageRoot, '..', '..');
    if (packageRoot !== join(checkout, 'packages', 'cleo')) return undefined;
    const markers = [
      join(packageRoot, 'src', 'cli', 'web-subsystem.ts'),
      join(checkout, 'pnpm-workspace.yaml'),
      join(checkout, 'build.mjs'),
      join(checkout, 'packages', 'studio', 'package.json'),
      join(checkout, 'packages', 'studio', 'src', 'app.html'),
    ];
    return markers.every((path) => statSync(path).isFile()) ? checkout : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the Studio `build/` directory for the web server.
 *
 * Resolution order (first match wins):
 *
 *  1. `CLEO_STUDIO_DIR` environment variable — explicit override for testing
 *     and advanced deployments.
 *  2. `<cleo-package-root>/studio-dist/` — the bundled build produced by the
 *     monorepo `postbuild` copy step and included in the `@cleocode/cleo` npm
 *     tarball. This is the batteries-included path that works from a plain
 *     `npm install -g @cleocode/cleo` with no repo checkout (T11979).
 *  3. `<source-checkout>/packages/studio/build` only when the executing CLI
 *     belongs to that checkout and its source/build markers exist. Ambient
 *     project roots cannot supply or trigger a build for an installed CLI.
 *
 * @param moduleUrl - URL of the CLI module within `src/cli` or `dist/cli`;
 *   defaults to this module, including when bundled into the CLI entry point.
 * @returns The absolute path to the Studio build directory, or `undefined` when
 *   none of the candidates exist on disk.
 * @example
 * ```ts
 * const studioDir = resolveStudioDir();
 * ```
 */
export function resolveStudioDir(moduleUrl = import.meta.url): string | undefined {
  // 1. Explicit override.
  const envOverride = process.env['CLEO_STUDIO_DIR'];
  if (
    envOverride !== undefined &&
    envOverride.length > 0 &&
    existsSync(join(envOverride, 'index.js'))
  ) {
    return envOverride;
  }

  // 2. Bundled path (T11979): <cleo-package-root>/studio-dist/
  //    import.meta.url resolves to the compiled .js file under dist/cli/;
  //    walking up 2 levels reaches the package root (also true for src/cli/).
  try {
    const pkgRoot = resolve(dirname(fileURLToPath(moduleUrl)), '..', '..');
    const bundled = join(pkgRoot, 'studio-dist');
    if (existsSync(join(bundled, 'index.js'))) {
      return bundled;
    }
  } catch {
    // import.meta.url unavailable or path resolution failed — fall through.
  }

  // 3. Only the executing CLI's verified source layout may supply a dev build.
  const checkout = resolveStudioCheckout(moduleUrl);
  if (checkout) {
    const devPath = join(checkout, 'packages', 'studio', 'build');
    if (existsSync(join(devPath, 'index.js'))) return devPath;
  }

  return undefined;
}

/**
 * Resolve the Studio `build/client/` static asset directory for gateway
 * static serving (T11979).
 *
 * Returns the `client/` subdirectory of the resolved Studio build dir, or
 * `undefined` when no build exists. This path is injected into the gateway's
 * HTTP server to serve Studio static assets at `/studio`.
 *
 * @returns Absolute path to `build/client/`, or `undefined`.
 */
export function resolveStudioStaticDir(): string | undefined {
  const buildDir = resolveStudioDir();
  if (buildDir === undefined) return undefined;
  const clientDir = join(buildDir, 'client');
  return existsSync(clientDir) ? clientDir : undefined;
}

/**
 * Resolve the runtime file paths for the web server.
 *
 * All paths are rooted under `getCleoHome()` so they follow the XDG convention
 * used by the rest of the CLEO runtime.
 */
export function getWebPaths(): {
  pidFile: string;
  configFile: string;
  logDir: string;
  logFile: string;
} {
  const cleoHome = getCleoHome();
  return {
    pidFile: join(cleoHome, 'web-server.pid'),
    configFile: join(cleoHome, 'web-server.json'),
    logDir: join(cleoHome, 'logs'),
    logFile: join(cleoHome, 'logs', 'web-server.log'),
  };
}

// ---------------------------------------------------------------------------
// Shared utilities
// ---------------------------------------------------------------------------

/**
 * The one origin Studio answers under. It refuses a request for any other host,
 * and takes this for its own address when it checks where a write came from.
 *
 * @param host - Bind host.
 * @param port - TCP port.
 * @returns The origin, with an IPv6 address in brackets.
 * @task T16144
 */
export function webOrigin(host: string, port: number): string {
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
}

/**
 * Refuses a bind host that stands for every address of this machine: Studio
 * answers only under the address it was started with, and nobody opens that one.
 *
 * @param host - Bind host.
 * @throws {CleoError} For `0.0.0.0`, `::` and their other spellings.
 * @task T16144
 */
export function refuseWildcardHost(host: string): void {
  const origin = webOrigin(host, WEB_DEFAULT_PORT);
  const name = URL.canParse(origin) ? new URL(origin).hostname : host;
  if (!['', '0.0.0.0', '[::]', '[::ffff:0:0]'].includes(name)) return;
  throw new CleoError(
    ExitCode.INVALID_INPUT,
    `Studio cannot use the host "${host}": it stands for every address of this machine, and Studio answers under one only. Give the address you will open, such as --host 192.168.1.20.`,
  );
}

/**
 * The run value of the Studio that answers at `origin`. Only a started process
 * knows the value it was given, so it tells our Studio from any other server.
 *
 * @param origin - Origin to ask.
 * @returns The value, or undefined when no Studio answers.
 */
async function studioRun(origin: string): Promise<string | undefined> {
  try {
    const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2_000) });
    const health = (await response.json()) as { run?: string } | null;
    return response.ok ? health?.run : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Check whether a process is alive by sending signal 0.
 *
 * Returns `true` if the process exists and is not a zombie; `false` otherwise.
 *
 * @param pid - OS process ID.
 */
export function isWebProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the current web server status from the PID file and config file.
 *
 * Returns a structured status object usable by CLI command handlers.
 */
export async function getWebStatus(): Promise<{
  running: boolean;
  pid: number | null;
  port: number | null;
  host: string | null;
  url: string | null;
}> {
  const { pidFile, configFile } = getWebPaths();

  try {
    const pidStr = (await readFile(pidFile, 'utf-8')).trim();
    const pid = Number(pidStr);

    if (!Number.isSafeInteger(pid) || pid <= 0 || !isWebProcessRunning(pid)) {
      return { running: false, pid: null, port: null, host: null, url: null };
    }

    let port = WEB_DEFAULT_PORT;
    let host = WEB_DEFAULT_HOST;

    try {
      const config = JSON.parse(await readFile(configFile, 'utf-8')) as {
        port?: number;
        host?: string;
      };
      port = config.port ?? WEB_DEFAULT_PORT;
      host = config.host ?? WEB_DEFAULT_HOST;
    } catch {
      // Defaults are fine.
    }

    return { running: true, pid, port, host, url: webOrigin(host, port) };
  } catch {
    return { running: false, pid: null, port: null, host: null, url: null };
  }
}

/**
 * The Studio that this CLEO started and that still answers. A live PID alone
 * does not show that: another program may have it by now (T16144).
 *
 * @returns Its status, or undefined.
 * @task T16144
 */
export async function findRunningStudio(): Promise<
  { pid: number; port: number; host: string; url: string } | undefined
> {
  for (let ask = 1; ; ask++) {
    const { pid, port, host, url } = await getWebStatus();
    if (pid === null || port === null || host === null || url === null) return undefined;
    try {
      const { run, pid: startedPid } = JSON.parse(
        await readFile(getWebPaths().configFile, 'utf-8'),
      ) as {
        run?: string;
        pid?: number;
      };
      // Older runs predate the second PID. Never pair a fresh run with a stale PID file.
      if (!run || (startedPid !== undefined && startedPid !== pid)) return undefined;
      const answer = await studioRun(url);
      if (answer === run) return { pid, port, host, url };
      // Another value is another Studio. No value may be ours, busy or shutting down.
      if (answer !== undefined || ask === HEALTH_ASKS) return undefined;
    } catch {
      return undefined;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
  }
}

/** How to look at a process and, when it is Studio, end it. A hanging Studio ignores SIGTERM. */
function endByHandText(pid: number): string {
  const [look, end] =
    process.platform === 'win32'
      ? [`tasklist /FI "PID eq ${pid}"`, `taskkill /PID ${pid} /F`]
      : [`ps -p ${pid} -o args=`, `kill -9 ${pid}`];
  return `To see what it is, run: ${look}. Only if it is Studio (it hangs, or is from before the last update), end it with: ${end}`;
}

/**
 * What to do about a live PID that is not known to be Studio.
 *
 * @param pid - The PID in the PID file.
 * @returns The text for the user.
 * @task T16144
 */
export function unknownProcessText(pid: number): string {
  return `Process ${pid} from web-server.pid is alive but does not answer as the Studio that CLEO started, so it was left alone. ${endByHandText(pid)}. Then, or if it is another program, run: cleo web start`;
}

// ---------------------------------------------------------------------------
// Subsystem context
// ---------------------------------------------------------------------------

/**
 * The live context the web subsystem threads from `start()` into `shutdown()`.
 *
 * Carrying `pid` + `pidFile` lets `shutdown()` send SIGTERM/SIGKILL without
 * re-reading the PID file (which might be gone by shutdown time).
 */
export interface WebSubsystemContext {
  /** The child process PID. */
  readonly pid: number;
  /** Absolute path to the atomic PID file. */
  readonly pidFile: string;
  /** Absolute path to the server log file (informational). */
  readonly logFile: string;
  /** The bound port (for healthProbe reporting). */
  readonly port: number;
  /** The bind host (for healthProbe reporting). */
  readonly host: string;
}

// ---------------------------------------------------------------------------
// Subsystem factory
// ---------------------------------------------------------------------------

/** Options for a web subsystem instance. */
export interface WebSubsystemOptions {
  /** TCP port the server should bind. Defaults to {@link WEB_DEFAULT_PORT}. */
  port?: number;
  /** Bind host. Defaults to {@link WEB_DEFAULT_HOST}. */
  host?: string;
}

/**
 * Declare the CLEO Studio web server as a supervised daemon subsystem.
 *
 * The returned subsystem (frozen by `defineSubsystem`) is registered with a
 * `SubsystemRegistry`, which then drives its lifecycle uniformly:
 *
 *  - `start()`       — launches the Studio adapter-node server as a detached
 *    child process, writes the PID file atomically, and polls the health
 *    endpoint until it responds (or fails after 15 s).
 *  - `healthProbe()` — reads the PID file and returns a {@link SubsystemHealth}
 *    row. Reports `running` while the process is alive, `stopped` otherwise.
 *  - `shutdown()`    — sends SIGTERM with a 30 s grace period, escalating to
 *    SIGKILL on timeout, then removes the PID file.
 *
 * @param opts - Optional port / host overrides.
 * @param moduleUrl - Executing CLI module URL, used to distinguish installed and source layouts.
 * @returns A frozen subsystem ready to `register()` with a `SubsystemRegistry`.
 *
 * @example
 * ```ts
 * const registry = new SubsystemRegistry();
 * registry.register(createWebSubsystem({ port: 3456 }));
 * await registry.startAll();
 * ```
 */
export function createWebSubsystem(
  opts: WebSubsystemOptions = {},
  moduleUrl = import.meta.url,
): ReturnType<typeof defineSubsystem<WebSubsystemContext>> {
  const port = opts.port ?? WEB_DEFAULT_PORT;
  const asked = opts.host ?? WEB_DEFAULT_HOST;
  // One literal address: `localhost` may bind ::1 while a client tries 127.0.0.1 first.
  const host = asked.toLowerCase() === 'localhost' ? WEB_DEFAULT_HOST : asked;

  // Closure-captured live context so healthProbe() can report state without
  // arguments (the Subsystem contract passes no args to healthProbe).
  let live: WebSubsystemContext | undefined;

  return defineSubsystem<WebSubsystemContext>({
    name: WEB_SUBSYSTEM_NAME,

    async start(): Promise<WebSubsystemContext> {
      const { pidFile, configFile, logFile, logDir } = getWebPaths();

      // Guard: do not start if already running.
      const existing = await findRunningStudio();
      if (existing !== undefined) {
        // Reuse the live context — the server is already up.
        const ctx: WebSubsystemContext = {
          pid: existing.pid,
          pidFile,
          logFile,
          port: existing.port,
          host: existing.host,
        };
        live = ctx;
        return ctx;
      }
      refuseWildcardHost(host);

      const resolvedStudioDir = resolveStudioDir(moduleUrl);
      const checkout = resolveStudioCheckout(moduleUrl);
      const studioDir =
        resolvedStudioDir ?? (checkout ? join(checkout, 'packages', 'studio', 'build') : undefined);
      if (!studioDir) {
        throw new CleoError(
          ExitCode.NOT_FOUND,
          'Packaged Studio bundle is missing its index.js entry. Reinstall a complete CLEO package or set CLEO_STUDIO_DIR to a built Studio bundle.',
        );
      }
      const webIndexPath = join(studioDir, 'index.js');

      // A server that is alive but gives no sign (it hangs, or is from before the run value)
      // may hold the port. Its files come back when this start fails, so its PID is not lost.
      const { pid: silentPid } = await getWebStatus();
      const silent =
        silentPid !== null
          ? await Promise.all([pidFile, configFile].map((file) => readFile(file).catch(() => '')))
          : undefined;

      const run = randomUUID();
      await mkdir(logDir, { recursive: true });

      // Build Studio if needed (dev-checkout only — the bundled path already has index.js).
      try {
        await stat(webIndexPath);
      } catch {
        if (!checkout || studioDir !== join(checkout, 'packages', 'studio', 'build')) {
          throw new CleoError(ExitCode.NOT_FOUND, `Studio entry is missing: ${webIndexPath}`);
        }
        try {
          execFileSync('pnpm', ['--filter', '@cleocode/studio', 'run', 'build'], {
            cwd: checkout,
            stdio: 'ignore',
            timeout: 120_000,
          });
        } catch {
          throw new Error(
            `Studio build failed. Run: pnpm --filter @cleocode/studio run build\nLogs: ${logFile}`,
          );
        }
        await stat(webIndexPath);
      }

      // Open log file for stdio redirection (O_CREAT | O_APPEND).
      const logFileHandle = await open(logFile, 'a');

      // Spawn the Studio adapter-node server detached. It has its own copy of the log handle, so
      // ours closes here, also when the start throws (T16653).
      let serverProcess: ChildProcess;
      try {
        serverProcess = spawn('node', [webIndexPath], {
          cwd: studioDir,
          env: {
            ...process.env,
            HOST: host,
            PORT: String(port),
            ORIGIN: webOrigin(host, port),
            CLEO_STUDIO_RUN: run,
            CLEO_ROOT: process.env['CLEO_ROOT'] ?? process.cwd(),
          },
          detached: true,
          stdio: ['ignore', logFileHandle.fd, logFileHandle.fd],
        });
      } finally {
        await logFileHandle.close();
      }

      // Detach from the parent process so the server survives terminal close.
      serverProcess.unref();

      // Only now: until a new process runs, the config describes the old one (T16144).
      await writeFile(
        configFile,
        JSON.stringify({
          port,
          host,
          run,
          pid: serverProcess.pid,
          startedAt: new Date().toISOString(),
        }),
      );

      // Atomically write PID file.
      const pidFileTmp = `${pidFile}.tmp`;
      await writeFile(pidFileTmp, String(serverProcess.pid));
      await rm(pidFile, { force: true });
      await writeFile(pidFile, String(serverProcess.pid));
      await rm(pidFileTmp, { force: true });

      const alive = (): boolean =>
        serverProcess.exitCode === null && serverProcess.signalCode === null;

      // Poll for server readiness (up to 15 s). Another server may hold the port and answer, so
      // only the value given to this process counts (T16144).
      let started = false;
      for (let i = 0; i < STARTUP_POLL_ITERATIONS && alive(); i++) {
        if ((await studioRun(webOrigin(host, port))) === run && alive()) {
          started = true;
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
      }

      if (!started) {
        const exited = !alive();
        // Best-effort kill the child so it doesn't become an orphan.
        serverProcess.kill('SIGTERM');
        if (silent === undefined) await rm(pidFile, { force: true });
        else await Promise.all([pidFile, configFile].map((f, i) => writeFile(f, silent[i] ?? '')));
        throw new Error(
          exited
            ? `Studio stopped while it was starting. Another program may use port ${port}. Logs: ${logFile}`
            : `Studio web server failed to start within 15 seconds. Logs: ${logFile}`,
        );
      }

      if (silentPid !== null)
        pushWarning({
          code: 'W_STUDIO_REPLACED',
          message: `Process ${silentPid} was in web-server.pid, is alive and did not answer as the Studio that CLEO started. The file now names the new Studio, so cleo web stop does not reach process ${silentPid}. ${endByHandText(silentPid)}`,
          severity: 'warn',
        });

      const ctx: WebSubsystemContext = {
        pid: serverProcess.pid!,
        pidFile,
        logFile,
        port,
        host,
      };
      live = ctx;
      return ctx;
    },

    healthProbe(): SubsystemHealth {
      if (live === undefined) {
        const stopped: SubsystemState = 'stopped';
        return {
          child_id: WEB_SUBSYSTEM_NAME,
          pid: 0,
          state: stopped,
          restart_count: 0,
          detail: 'not started',
        };
      }

      const alive = isWebProcessRunning(live.pid);
      const state: SubsystemState = alive ? 'running' : 'stopped';
      return {
        child_id: WEB_SUBSYSTEM_NAME,
        pid: alive ? live.pid : 0,
        state,
        restart_count: 0,
        detail: alive
          ? `url=${webOrigin(live.host, live.port)} pid=${live.pid}`
          : `pid=${live.pid} exited`,
      };
    },

    async shutdown(context: WebSubsystemContext): Promise<void> {
      const { pidFile } = context;

      const own = (await findRunningStudio())?.pid === context.pid;
      // Asked after that: a Studio that was shutting down may be gone by now.
      if (!isWebProcessRunning(context.pid)) {
        await rm(pidFile, { force: true });
        live = undefined;
        return;
      }

      // Never signal a process on the word of a PID file: another program may have the PID (T16144).
      if (!own) throw new CleoError(ExitCode.GENERAL_ERROR, unknownProcessText(context.pid));

      // SIGTERM with grace period.
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(context.pid), '/T'], { stdio: 'ignore' });
        } else {
          process.kill(context.pid, 'SIGTERM');
        }
      } catch {
        /* ignore — process may have exited already */
      }

      for (let i = 0; i < SIGTERM_GRACE_ITERATIONS; i++) {
        if (!isWebProcessRunning(context.pid)) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 500));
      }

      // Escalate to SIGKILL if still alive after grace period.
      if (isWebProcessRunning(context.pid)) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/PID', String(context.pid), '/F', '/T'], { stdio: 'ignore' });
          } else {
            process.kill(context.pid, 'SIGKILL');
          }
        } catch {
          /* ignore */
        }
      }

      await rm(pidFile, { force: true });
      live = undefined;
    },
  });
}
