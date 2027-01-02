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
import type { SigningBrokerServerHandle } from '@cleocode/core/identity/signing-broker.js';
import { disableTaskRowCache, enableTaskRowCache } from '@cleocode/core/store/task-row-cache.js';
import {
  cleanupLegacyWarmFiles,
  readWarmState,
  releaseStartLock,
  WARM_START_NONCE_ENV,
  type WarmDaemonState,
  type WarmRunPaths,
  warmRunPaths,
  writeWarmState,
} from './lifecycle.js';
import { startWarmServer, type WarmServerHandle } from './server.js';

/** What the CLI entry hands the daemon. */
export interface WarmDaemonOptions {
  /** The CLI's package version. */
  readonly version: string;
  /** Path of the CLI entry (`dist/cli/index.js`): argv[1] and the stale-install watch. */
  readonly entryPath: string;
  /** Runs one CLI invocation for the current request. */
  readonly run: () => Promise<void>;
  /** Override resolved daemon paths (used by multi-daemon tests). */
  readonly paths?: WarmRunPaths;
}

/** Running warm daemon handle returned by {@link startWarmDaemonRuntime} (T15753). */
export interface WarmDaemonRuntimeHandle {
  /** Underlying warm socket server handle. */
  readonly server: WarmServerHandle;
  /** Per-socket signing broker handle, or null when broker startup failed. */
  readonly signingBroker: SigningBrokerServerHandle | null;
  /** Resolved warm daemon paths for this instance. */
  readonly paths: WarmRunPaths;
  /** Close the warm server and its keyed signing broker without exiting the process. */
  close(reason?: string): Promise<void>;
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
 * Start a warm daemon server and its per-socket signing broker without
 * installing process signal handlers or calling `process.exit` (T15753).
 *
 * The warm socket binds FIRST (securing its runtime directory and rejecting
 * duplicate listeners on the same socket) before starting the keyed signing
 * broker at {@link WarmRunPaths.brokerSocket}. Closing this handle closes only
 * its own broker and private directory, never touching any other warm daemon's
 * files.
 *
 * @param opts - Version, entry path, request runner, and optional paths.
 * @param onClosed - Optional hook run after the server and broker have closed.
 * @returns Handle for the running warm server and signing broker.
 */
export async function startWarmDaemonRuntime(
  opts: WarmDaemonOptions,
  onClosed?: (reason: string) => void,
): Promise<WarmDaemonRuntimeHandle> {
  const paths = opts.paths ?? warmRunPaths();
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

  let signingBroker: SigningBrokerServerHandle | null = null;
  let clearInProcessBroker: (() => void) | null = null;
  let brokerClosed: Promise<void> | null = null;
  const closeBrokerOnce = (): Promise<void> => {
    if (brokerClosed) return brokerClosed;
    clearInProcessBroker?.();
    brokerClosed = signingBroker ? signingBroker.close().catch(() => undefined) : Promise.resolve();
    return brokerClosed;
  };

  const handle = await startWarmServer({
    socketPath,
    tokenPath: paths.token,
    version: opts.version,
    entryPath: opts.entryPath,
    staleWatchPaths: installFiles(opts.entryPath),
    requestTimeoutMs: positive(process.env['CLEO_WARM_REQUEST_MS']),
    run: opts.run,
    idleMs: positive(process.env['CLEO_WARM_IDLE_MS']),
    maxRssMb: positive(process.env['CLEO_WARM_MAX_RSS_MB']),
    onServed: record,
    onClose: (reason) => {
      if (readWarmState(paths.state)?.pid === process.pid) rmSync(paths.state, { force: true });
      void closeBrokerOnce().finally(() => {
        onClosed?.(reason);
      });
    },
  });

  // T15383 / T15753: host the in-memory signing broker alongside this warm
  // daemon inside its own keyed 0o700 directory (`paths.brokerSocket`, keyed
  // by `getWarmSocketKey(socketPath)`) so multiple warm daemons per CLEO home
  // never unlink or delete each other's broker socket or directory. Started
  // after `startWarmServer` so a losing same-socket racer never touches a live
  // daemon's broker and `dirname(socketPath)` is already verified 0o700.
  try {
    const { getInProcessSigningBroker, setInProcessSigningBroker, startSigningBrokerServer } =
      await import('@cleocode/core/identity/signing-broker.js');
    const started = await startSigningBrokerServer({
      socketPath: paths.brokerSocket,
      removeDirOnClose: true,
    });
    signingBroker = started;
    setInProcessSigningBroker(started);
    clearInProcessBroker = () => {
      if (getInProcessSigningBroker() === started) {
        setInProcessSigningBroker(null);
      }
    };
  } catch (err) {
    signingBroker = null;
    process.stderr.write(
      `[cleo warm] signing broker failed to start (agent signing disabled): ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  // T15753: clean up dead pre-upgrade `run/warm.{sock,token,json,lock}` files.
  void cleanupLegacyWarmFiles(paths).catch(() => false);

  if (nonce) releaseStartLock(paths.lock, nonce);
  record(0);
  return {
    server: handle,
    signingBroker,
    paths,
    close: async (reason = 'closed') => {
      await handle.close(reason);
      await closeBrokerOnce();
    },
  };
}

/**
 * Serve warm requests until a signal, the idle window, the memory cap or a
 * changed install ends the daemon; then tear the CLI runtime down once and exit.
 *
 * @param opts - Version, entry path and request runner from the CLI entry.
 */
export async function serveWarmDaemon(opts: WarmDaemonOptions): Promise<void> {
  const runtime = await startWarmDaemonRuntime(opts, (reason) => {
    void (async () => {
      process.stderr.write(`[cleo warm] closing: ${reason}\n`);
      // Bounded: after a request timeout the hung command may hold what
      // the teardown waits for.
      setTimeout(() => process.exit(0), 5000).unref();
      try {
        disableTaskRowCache();
        const { shutdownCliRuntime } = await import('@cleocode/core/shutdown');
        await shutdownCliRuntime();
      } finally {
        process.exit(0);
      }
    })();
  });
  // `on`, never `once`: an exit hook a command loads (the signal-exit
  // pattern) re-raises the signal when it finds itself the only listener left,
  // which would kill the daemon before it closes. close() runs once.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void runtime.server.close(signal));
  }
  process.stderr.write(
    `${JSON.stringify({ warmDaemon: 'ready', pid: process.pid, version: opts.version, socket: runtime.paths.socket })}\n`,
  );
}
