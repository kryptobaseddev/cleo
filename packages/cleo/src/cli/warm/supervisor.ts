/**
 * The warm daemon under T15059 supervision (T15091, spec `cli-warm-daemon`).
 *
 * `bin/warm-daemon.js --supervise` runs {@link runWarmSupervisor}: it registers
 * the daemon as a supervised server in its own registry
 * (`<cleoHome>/run/supervisor/.cleo/background-jobs.json`; the daemon belongs
 * to the user, not to a project or session) and runs core's
 * {@link superviseServer}. That gives the daemon:
 *
 * - a heap cap (`NODE_OPTIONS`, at most {@link WARM_DAEMON_HEAP_MB});
 * - a memory ceiling on the physical footprint of its process tree (macOS
 *   phys_footprint, Linux RSS + swap), sampled between requests too, stopped
 *   SIGTERM then SIGKILL after the grace period ({@link WARM_CEILING_MB},
 *   `CLEO_WARM_CEILING_MB`);
 * - a maximum lifetime (the T15059 default);
 * - a guard that stops it when this supervisor dies for any reason.
 *
 * The idle window stays the daemon's own (`CLEO_WARM_IDLE_MS`): the daemon
 * writes no log output per request, so the supervisor's output-based idle stop
 * is set to the lifetime and never fires first. The supervisor ends when the
 * daemon exits, for any reason; the next client that finds no daemon starts a
 * fresh supervised one (restart on next miss).
 *
 * @task T15091
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  planServerLimits,
  type ServerLimits,
  type SupervisedServerOutcome,
  type SupervisorDeps,
  superviseServer,
} from '@cleocode/core/resources/supervised-server.js';
import {
  registerBackgroundJob,
  removeBackgroundJob,
} from '@cleocode/core/sessions/background-jobs.js';
import { WARM_DAEMON_HEAP_MB, warmRunPaths } from './lifecycle.js';

/** Default memory ceiling of the daemon's process tree, MiB (`CLEO_WARM_CEILING_MB` overrides). */
export const WARM_CEILING_MB = 2048;

/** The session id the supervised daemon is registered under (it has none of its own). */
export const WARM_SUPERVISOR_SESSION = 'warm-daemon';

/**
 * The daemon's limits: T15059's plan with the warm heap cap, the warm memory
 * ceiling, and the idle stop moved out to the lifetime (the daemon owns idle).
 *
 * @param env - Environment (`CLEO_WARM_CEILING_MB`). @defaultValue process.env
 * @returns The limits.
 */
export function planWarmDaemonLimits(env: NodeJS.ProcessEnv = process.env): ServerLimits {
  const raw = Number(env['CLEO_WARM_CEILING_MB']);
  const ceilingMb = Number.isFinite(raw) && raw > 0 ? raw : WARM_CEILING_MB;
  const planned = planServerLimits({ ceilingMb });
  return {
    ...planned,
    heapMb: Math.min(planned.heapMb, WARM_DAEMON_HEAP_MB),
    idleMs: planned.ttlMs,
  };
}

/** Options for {@link superviseWarmDaemon}. */
export interface SuperviseWarmDaemonOptions {
  /** The daemon command: `[node, ...flags, bin/warm-daemon.js]`. */
  readonly daemonArgv: readonly string[];
  /** Registry root. @defaultValue `<runDir>/supervisor` */
  readonly root?: string;
  /** The daemon's working directory. @defaultValue the run directory */
  readonly cwd?: string;
  /** Log of the daemon's output. @defaultValue the warm log */
  readonly logPath?: string;
  /** Limits. @defaultValue planWarmDaemonLimits() */
  readonly limits?: ServerLimits;
  /** Host fakes for tests. */
  readonly deps?: Partial<SupervisorDeps>;
}

/**
 * Register the daemon as a supervised server and supervise it until it stops;
 * the registry entry is removed afterwards.
 *
 * @param opts - Command, paths, limits and test seams.
 * @returns How the daemon ended.
 */
export async function superviseWarmDaemon(
  opts: SuperviseWarmDaemonOptions,
): Promise<SupervisedServerOutcome> {
  const paths = warmRunPaths();
  const root = opts.root ?? join(paths.runDir, 'supervisor');
  // The registry lives in <root>/.cleo, as a project's does.
  mkdirSync(join(root, '.cleo'), { recursive: true, mode: 0o700 });
  const limits = opts.limits ?? planWarmDaemonLimits();
  const job = await registerBackgroundJob(root, {
    command: opts.daemonArgv.join(' '),
    purpose: 'warm CLI daemon',
    restartHint: 'cleo daemon warm start',
    pid: process.pid,
    sessionId: WARM_SUPERVISOR_SESSION,
    server: {
      argv: [...opts.daemonArgv],
      cwd: opts.cwd ?? paths.runDir,
      logPath: opts.logPath ?? paths.log,
      ...limits,
      taskId: null,
      ownerPid: null,
      serverPid: null,
      serverStartedAtMs: null,
      supervisorStartedAtMs: null,
      stoppedAt: null,
      stopReason: null,
      peakFootprintBytes: 0,
    },
  });
  try {
    return await superviseServer(root, job.id, {
      // No dispatch owns the daemon and no task takes its notes.
      deps: { dispatchLive: async () => true, notify: async () => undefined, ...opts.deps },
    });
  } finally {
    await removeBackgroundJob(root, job.id).catch(() => undefined);
  }
}

/**
 * Body of `bin/warm-daemon.js --supervise`: supervise the daemon at `entry`,
 * report how it ended on stderr (the warm log), and exit.
 *
 * @param entry - Absolute path of `bin/warm-daemon.js`.
 */
export async function runWarmSupervisor(entry: string): Promise<void> {
  const outcome = await superviseWarmDaemon({
    daemonArgv: [process.execPath, '--disable-warning=ExperimentalWarning', entry],
  });
  process.stderr.write(`${JSON.stringify({ warmSupervisor: 'ended', ...outcome })}\n`);
  process.exit(0);
}
