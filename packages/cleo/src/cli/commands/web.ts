/**
 * CLI web command — batteries-included Studio entry-point (T11980) and
 * web UI server lifecycle management.
 *
 * ## Batteries-included behaviour (T11980)
 *
 * Running bare `cleo web` (no subcommand):
 *   1. Ensures the daemon gateway is up (auto-starts `cleo daemon serve` as a
 *      DETACHED child if unreachable — respects `daemon.autoStart` config).
 *   2. Opens the Studio URL in the default browser (`xdg-open` / `open` / `start`).
 *   3. Prints the URL regardless; if Studio assets are absent in this install
 *      (T11979 ships them — in a parallel lane), prints a one-line note.
 *      NEVER touches static-asset serving code (T11979 owns that territory).
 *
 * NEVER activates the systemd cleo-daemon.service unit — auto-start here is
 * spawn-on-demand only.
 *
 * ## Existing subcommands (unchanged)
 *   cleo web start    — launch the Studio server via subsystem start()
 *   cleo web stop     — shut it down via subsystem shutdown()
 *   cleo web restart  — stop then start through the subsystem
 *   cleo web status   — show PID / port / URL of the Studio that answers
 *   cleo web open     — open the browser to the running UI, signed in (T16144)
 *
 * @task T11980 — batteries-included cleo web root action
 * @task T11506 R6-T1
 * @task T11507 R6-T2
 * @task T11257 R6 — migrate web command → daemon subsystem
 * @epic T11243
 * @saga T11243 SG-RUNTIME-UNIFICATION
 */

import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
} from '@cleocode/contracts/gateway/defaults.js';
import { CleoError, formatError, getCleoHome } from '@cleocode/core';
import { createStudioLoginUrl } from '@cleocode/core/gateway-client/studio-login';
import { writePrivateFile } from '@cleocode/core/gateway-client/token';
import { pushWarning } from '@cleocode/core/output';
import { defineCommand } from 'citty';
import {
  probePort,
  shouldAutoStartGateway,
  spawnGatewayIfDown,
} from '../lib/gateway-auto-start.js';
import { cockpitProject } from '../lib/tui/gateway-headers.js';
import { warnUnencryptedHost } from '../lib/unencrypted-host.js';
import { cliOutput } from '../renderers/index.js';
import {
  createWebSubsystem,
  findRunningStudio,
  getWebPaths,
  getWebStatus,
  refuseWildcardHost,
  unknownProcessText,
  WEB_DEFAULT_HOST,
  WEB_DEFAULT_PORT,
  webOrigin,
} from '../web-subsystem.js';

// ---------------------------------------------------------------------------
// Studio URL helpers
// ---------------------------------------------------------------------------

/**
 * Build the Studio URL for the gateway.
 *
 * The gateway serves Studio assets at the root path (T11979 ships the bundle).
 * We point the browser at the root; if the bundle is not present the gateway
 * returns a 404 and we print a note — but the URL is correct either way.
 *
 * @param port - Gateway port (default 7777).
 * @param host - Gateway host (default 127.0.0.1).
 * @returns The Studio URL string.
 */
export function buildStudioUrl(port: number, host: string): string {
  return `http://${host}:${port}`;
}

/**
 * Open a URL in the system default browser.
 *
 * Platform dispatch:
 *  - Linux  → `xdg-open`
 *  - macOS  → `open`
 *  - win32  → `cmd /c start`
 *
 * Never throws — a spawn failure (opener missing) is silently swallowed; the
 * caller MUST print the URL to stderr/stdout for the user regardless.
 *
 * @param url - The URL to open.
 */
export function openBrowser(url: string): void {
  const start = (command: string, args: string[]): void => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    // A missing opener is reported here, not thrown, and would end the process.
    child.on('error', () => undefined);
    child.unref();
  };
  try {
    if (process.platform === 'linux') {
      start('xdg-open', [url]);
    } else if (process.platform === 'darwin') {
      start('open', [url]);
    } else if (process.platform === 'win32') {
      start('cmd', ['/c', 'start', '', url]);
    }
    // Other platforms (FreeBSD, etc.) — no opener; the printed URL suffices.
  } catch {
    // Opener unavailable or spawn failed — the caller already printed the URL.
  }
}

/**
 * Open Studio signed in (T16144).
 *
 * Other users can read the arguments of `open` in the process list, so the
 * browser gets a private file that leads to the login URL, not the URL itself.
 *
 * @param origin - Origin of the running Studio.
 * @returns A second login URL to print, for when no browser opens.
 */
export function openStudio(origin: string): string {
  const page = join(getCleoHome(), 'studio-login.html');
  const url = createStudioLoginUrl(origin);
  writePrivateFile(
    page,
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${url}"><title>CLEO Studio</title><a href="${url}">Open CLEO Studio</a>\n`,
  );
  openBrowser(page);
  return createStudioLoginUrl(origin);
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

/** cleo web start — launch the CLEO Studio server via the daemon subsystem */
const startCommand = defineCommand({
  meta: { name: 'start', description: 'Start the web server' },
  args: {
    port: {
      type: 'string',
      description: 'Server port',
      default: String(WEB_DEFAULT_PORT),
    },
    host: {
      type: 'string',
      description: 'Server host',
      default: WEB_DEFAULT_HOST,
    },
  },
  async run({ args }) {
    try {
      const port = Number.parseInt(args.port, 10);
      const host = args.host;
      warnUnencryptedHost(host, 'the sign-in to Studio');
      const subsystem = createWebSubsystem({ port, host });
      const ctx = await subsystem.start();
      const url = webOrigin(ctx.host, ctx.port);
      const loginUrl = createStudioLoginUrl(url);
      const { logFile } = getWebPaths();
      cliOutput(
        {
          pid: ctx.pid,
          port: ctx.port,
          host: ctx.host,
          url,
          loginUrl,
          logFile,
        },
        { command: 'web', message: `CLEO Web UI running. Open within a minute: ${loginUrl}` },
      );
    } catch (err) {
      if (err instanceof CleoError) {
        console.error(formatError(err));
        process.exit(err.code);
      }
      throw err;
    }
  },
});

/** cleo web stop — gracefully shut down the running server via the daemon subsystem */
const stopCommand = defineCommand({
  meta: { name: 'stop', description: 'Stop the web server' },
  async run() {
    try {
      const { pidFile, logFile } = getWebPaths();
      const status = await getWebStatus();

      if (!status.running || status.pid === null) {
        await rm(pidFile, { force: true });
        cliOutput({ running: false }, { command: 'web', message: 'Server is not running' });
        return;
      }

      // Synthesise the context from live state and delegate to subsystem shutdown.
      // This reuses the SIGTERM → SIGKILL escalation logic from the subsystem
      // without re-spawning a new process.
      const subsystem = createWebSubsystem({
        port: status.port ?? WEB_DEFAULT_PORT,
        host: status.host ?? WEB_DEFAULT_HOST,
      });
      await subsystem.shutdown({
        pid: status.pid,
        pidFile,
        logFile,
        port: status.port ?? WEB_DEFAULT_PORT,
        host: status.host ?? WEB_DEFAULT_HOST,
      });

      cliOutput({ stopped: true }, { command: 'web', message: 'CLEO Web UI stopped' });
    } catch (err) {
      if (err instanceof CleoError) {
        console.error(formatError(err));
        process.exit(err.code);
      }
      throw err;
    }
  },
});

/** cleo web restart — stop then start via the subsystem */
const restartCommand = defineCommand({
  meta: { name: 'restart', description: 'Restart the web server' },
  args: {
    port: { type: 'string', description: 'Server port (defaults to the running Studio port)' },
    host: { type: 'string', description: 'Server host (defaults to the running Studio host)' },
  },
  async run({ args }) {
    try {
      const status = await getWebStatus();
      const port =
        args.port === undefined
          ? (status.port ?? WEB_DEFAULT_PORT)
          : Number.parseInt(args.port, 10);
      const host = args.host ?? status.host ?? WEB_DEFAULT_HOST;
      refuseWildcardHost(host); // before the running server is stopped
      warnUnencryptedHost(host, 'the sign-in to Studio');
      const { pidFile, logFile } = getWebPaths();

      // Stop the existing process if running.
      if (status.running && status.pid !== null) {
        const stopSubsystem = createWebSubsystem({
          port: status.port ?? port,
          host: status.host ?? host,
        });
        await stopSubsystem.shutdown({
          pid: status.pid,
          pidFile,
          logFile,
          port: status.port ?? port,
          host: status.host ?? host,
        });
      }

      // Start fresh via the subsystem.
      const startSubsystem = createWebSubsystem({ port, host });
      const ctx = await startSubsystem.start();
      const url = webOrigin(ctx.host, ctx.port);
      const loginUrl = createStudioLoginUrl(url);

      cliOutput(
        {
          pid: ctx.pid,
          port: ctx.port,
          host: ctx.host,
          url,
          loginUrl,
          logFile,
        },
        { command: 'web', message: `CLEO Web UI running. Open within a minute: ${loginUrl}` },
      );
    } catch (err) {
      if (err instanceof CleoError) {
        console.error(formatError(err));
        process.exit(err.code);
      }
      throw err;
    }
  },
});

/** cleo web status — show PID, port, host, and URL */
const statusCommand = defineCommand({
  meta: { name: 'status', description: 'Check server status' },
  async run() {
    try {
      const studio = await findRunningStudio();
      const { pid } = await getWebStatus();
      if (studio === undefined && pid !== null)
        pushWarning({
          code: 'W_STUDIO_UNKNOWN_PROCESS',
          message: unknownProcessText(pid),
          severity: 'warn',
        });
      cliOutput(
        studio !== undefined
          ? { running: true, ...studio }
          : { running: false, pid: null, port: null, host: null, url: null },
        { command: 'web' },
      );
    } catch (err) {
      if (err instanceof CleoError) {
        console.error(formatError(err));
        process.exit(err.code);
      }
      throw err;
    }
  },
});

/** cleo web open — open the browser to the running UI */
const openCommand = defineCommand({
  meta: { name: 'open', description: 'Open browser to the UI' },
  async run() {
    try {
      const studio = await findRunningStudio();
      if (studio === undefined) {
        // The PID file alone is no proof, and the login key must not go to another program.
        const { pid } = await getWebStatus();
        throw new CleoError(
          ExitCode.GENERAL_ERROR,
          pid !== null
            ? unknownProcessText(pid)
            : 'Web server is not running. Start with: cleo web start',
        );
      }

      const url = openStudio(studio.url);
      cliOutput(
        { url },
        { command: 'web', message: `If no browser opened, open within a minute: ${url}` },
      );
    } catch (err) {
      if (err instanceof CleoError) {
        console.error(formatError(err));
        process.exit(err.code);
      }
      throw err;
    }
  },
});

// ---------------------------------------------------------------------------
// Root command group
// ---------------------------------------------------------------------------

/**
 * Native citty command group for CLEO Web UI server management.
 *
 * ## Root behaviour (T11980 batteries-included)
 *
 * `cleo web` with NO subcommand:
 *   1. Inside a project, ensures the daemon gateway is up (auto-starts as a detached
 *      child when `daemon.autoStart` is not `false` in the project config).
 *   2. Opens `http://<host>:<port>` in the default browser.
 *   3. Always prints the URL. If Studio assets are not present in this install
 *      (T11979 ships them in a parallel lane), prints a one-liner note.
 *
 * NEVER activates the systemd cleo-daemon.service unit.
 *
 * ## Subcommands (unchanged)
 * start, stop, restart, status, open.
 *
 * @task T11980
 * @task T4551 / T623 / T717
 * @epic T4545
 */
export const webCommand = defineCommand({
  meta: { name: 'web', description: 'Open CLEO Studio in the browser (starts gateway on demand)' },
  args: {
    port: {
      type: 'string',
      description: `Gateway port (default ${DEFAULT_GATEWAY_PORT})`,
    },
    host: {
      type: 'string',
      description: `Gateway host (default ${DEFAULT_GATEWAY_HOST})`,
    },
  },
  subCommands: {
    start: startCommand,
    stop: stopCommand,
    restart: restartCommand,
    status: statusCommand,
    open: openCommand,
  },
  async run({ cmd, rawArgs, args }) {
    // Delegate to subcommands when a subcommand name is present.
    const firstArg = rawArgs?.find((a) => !a.startsWith('-'));
    if (firstArg && cmd.subCommands && firstArg in cmd.subCommands) return;

    // ---------------------------------------------------------------------------
    // Batteries-included: ensure gateway up, then open Studio in the browser.
    // ---------------------------------------------------------------------------
    const portArg = args.port as string | undefined;
    const hostArg = args.host as string | undefined;
    const port =
      portArg !== undefined && portArg.length > 0
        ? Number.parseInt(portArg, 10)
        : DEFAULT_GATEWAY_PORT;
    const host = hostArg ?? DEFAULT_GATEWAY_HOST;

    // Read daemon.autoStart from config (tolerantly — default true).
    let autoStart = true;
    try {
      const { getRawConfig } = await import('@cleocode/core');
      const cfg = await getRawConfig();
      autoStart = shouldAutoStartGateway(cfg as Record<string, unknown> | undefined);
    } catch {
      // Config unavailable — proceed with default.
    }

    const studioUrl = buildStudioUrl(port, host);

    // A daemon works on the project it is started in, so there is none to start outside one (T16144).
    const inProject = cockpitProject() !== undefined;
    if (autoStart && inProject) {
      // Spawn gateway on demand; ignore failures (we always print the URL).
      await spawnGatewayIfDown({ port, host });
    } else if (autoStart && !(await probePort(port, host))) {
      pushWarning({
        code: 'W_GATEWAY_NOT_STARTED',
        message:
          'No daemon runs, and none was started: this folder is in no CLEO project. Run cleo web inside one.',
        severity: 'warn',
      });
    }

    // Open the browser — always, even if gateway is not reachable.
    openBrowser(studioUrl);

    // Print the URL to stderr so it is visible regardless of --output mode.
    // Agents reading stdout still get a clean LAFS envelope; humans at a
    // terminal see the URL on stderr.
    const urlNotice = `Opening Studio: ${studioUrl}\n`;
    process.stderr.write(urlNotice); // json-stream-hygiene-allowed: TTY-facing URL notice for cleo web batteries-included (T11980)

    // Note about Studio assets: T11979 ships the static bundle in a parallel
    // lane. If it is not yet merged, the gateway returns a 404 at the root.
    // We do NOT check for the bundle here — that is T11979's concern.
    // Print a one-line note so the user knows what to expect.
    const installNote =
      '  Note: Studio static bundle ships in T11979 (parallel lane).\n' +
      '  If the page is blank, the bundle may not yet be deployed in this install.\n';
    process.stderr.write(installNote); // json-stream-hygiene-allowed: TTY-facing install note for cleo web batteries-included (T11980)

    cliOutput(
      { url: studioUrl, port, host, gatewayAutoStart: autoStart && inProject },
      { command: 'web', message: `Studio URL: ${studioUrl}` },
    );
  },
});
