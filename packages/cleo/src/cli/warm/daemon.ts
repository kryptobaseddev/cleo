/**
 * The warm CLI daemon process (T15090 prototype; design: spec `cli-warm-daemon`).
 *
 * Started by `bin/warm-daemon.js`, which sets a global flag so `../index.js`
 * runs no command at load and then calls its `startWarmDaemon()`. Serves
 * read-only requests from thin clients over
 * `<cleoHome>/run/warm.sock`, authenticated by the 0600 token beside it:
 *
 *   node --max-old-space-size=1536 --disable-warning=ExperimentalWarning \
 *     <pkg>/bin/warm-daemon.js
 *
 * `bin/cleo.js` uses it unless `CLEO_WARM=0`. It exits on SIGTERM or
 * SIGINT, after `CLEO_WARM_IDLE_MS` without a request (default 10 minutes),
 * when its resident set passes `CLEO_WARM_MAX_RSS_MB` (default 1024), when a
 * request runs past `CLEO_WARM_REQUEST_MS` (default 30 s), or when the
 * installed CLI or core changes under it (version skew).
 *
 * @task T15090
 */

import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { disableTaskRowCache, enableTaskRowCache } from '@cleocode/core/store/task-row-cache.js';
import {
  readWarmState,
  releaseStartLock,
  WARM_START_NONCE_ENV,
  type WarmDaemonState,
  warmRunPaths,
  writeWarmState,
} from './lifecycle.js';
import { startWarmServer, type WarmServerOptions } from './server.js';

/** What the CLI entry hands the daemon. */
export interface WarmDaemonOptions {
  /** The CLI's package version. */
  readonly version: string;
  /** Path of the CLI entry (`dist/cli/index.js`): argv[1] and the stale-install watch. */
  readonly entryPath: string;
  /** Check a context read before asking the client to commit. */
  readonly preflight: WarmServerOptions['preflight'];
  /** Runs one CLI invocation for the current request. */
  readonly run: WarmServerOptions['run'];
}

/**
 * Parse a positive number from an environment value.
 *
 * @param value - The raw value.
 * @returns The number, or undefined when absent or not positive.
 */
function positive(value: string | undefined): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Files whose change means the install was upgraded under the daemon: the CLI
 * entry and its package.json, and core's entry module and package.json (core
 * is a separate package and can be upgraded alone).
 *
 * @param entryPath - The CLI entry (`dist/cli/index.js`).
 * @returns Absolute paths to watch.
 */
function installFiles(entryPath: string): string[] {
  const files = [entryPath, join(dirname(entryPath), '../../package.json')];
  try {
    const coreEntry = fileURLToPath(import.meta.resolve('@cleocode/core/shutdown'));
    files.push(coreEntry);
    let dir = dirname(coreEntry);
    while (dirname(dir) !== dir && !existsSync(join(dir, 'package.json'))) dir = dirname(dir);
    files.push(join(dir, 'package.json'));
  } catch {
    // Core not resolvable from here: the CLI files still guard the version.
  }
  return files;
}

/**
 * Serve warm requests until a signal, the idle window, the memory cap or a
 * changed install ends the daemon; then tear the CLI runtime down once and exit.
 *
 * @param opts - Version, entry path and request runner from the CLI entry.
 */
export async function serveWarmDaemon(opts: WarmDaemonOptions): Promise<void> {
  const paths = warmRunPaths();
  const socketPath = paths.socket;
  // T15091: the start lock's nonce, handed over by the spawner; released once
  // this daemon listens. Failed automatic starts retain the lock for backoff.
  const nonce = process.env[WARM_START_NONCE_ENV];
  delete process.env[WARM_START_NONCE_ENV];
  const startedAt = new Date().toISOString();
  const record = (served: number): void => {
    const state: WarmDaemonState = {
      pid: process.pid,
      version: opts.version,
      startedAt,
      served,
      rssMb: Math.round(process.memoryUsage().rss / 1_048_576),
      lastRequestAt: served > 0 ? new Date().toISOString() : null,
    };
    try {
      writeWarmState(paths.state, state);
    } catch {
      // Status only; serving never depends on it.
    }
  };
  // T15095: keep parsed task rows between requests, dropped on any store write.
  enableTaskRowCache();
  // T15383: host the in-memory signing broker alongside the long-lived warm
  // daemon inside a private 0o700 directory (`signing-broker/broker.sock` at
  // 0o600) and retain the FULL handle (including its in-memory admin capability)
  // via `setInProcessSigningBroker` — never exporting any bearer token to env.
  let signingBroker:
    | import('@cleocode/core/identity/signing-broker.js').SigningBrokerServerHandle
    | null = null;
  let clearInProcessBroker: (() => void) | null = null;
  try {
    const { setInProcessSigningBroker, startSigningBrokerServer } = await import(
      '@cleocode/core/identity/signing-broker.js'
    );
    signingBroker = await startSigningBrokerServer({
      socketPath: join(paths.runDir, 'signing-broker', 'broker.sock'),
      removeDirOnClose: true,
    });
    setInProcessSigningBroker(signingBroker);
    clearInProcessBroker = () => setInProcessSigningBroker(null);
  } catch (err) {
    signingBroker = null;
    process.stderr.write(
      `[cleo warm] signing broker failed to start (agent signing disabled): ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
  const handle = await startWarmServer({
    socketPath,
    tokenPath: paths.token,
    version: opts.version,
    entryPath: opts.entryPath,
    staleWatchPaths: installFiles(opts.entryPath),
    requestTimeoutMs: positive(process.env['CLEO_WARM_REQUEST_MS']),
    preflight: opts.preflight,
    run: opts.run,
    idleMs: positive(process.env['CLEO_WARM_IDLE_MS']),
    maxRssMb: positive(process.env['CLEO_WARM_MAX_RSS_MB']),
    onServed: record,
    onClose: (reason) => {
      if (readWarmState(paths.state)?.pid === process.pid) rmSync(paths.state, { force: true });
      void (async () => {
        process.stderr.write(`[cleo warm] closing: ${reason}\n`);
        // Bounded: after a request timeout the hung command may hold what
        // the teardown waits for.
        setTimeout(() => process.exit(0), 5000).unref();
        try {
          clearInProcessBroker?.();
          if (signingBroker) await signingBroker.close().catch(() => undefined);
          disableTaskRowCache();
          const { shutdownCliRuntime } = await import('@cleocode/core/shutdown');
          await shutdownCliRuntime();
        } finally {
          process.exit(0);
        }
      })();
    },
  });
  if (nonce) releaseStartLock(paths.lock, nonce);
  record(0);
  // `on`, never `once`: an exit hook a command loads (the signal-exit
  // pattern) re-raises the signal when it finds itself the only listener left,
  // which would kill the daemon before it closes. close() runs once.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void handle.close(signal));
  }
  process.stderr.write(
    `${JSON.stringify({ warmDaemon: 'ready', pid: process.pid, version: opts.version, socket: socketPath })}\n`,
  );
}
