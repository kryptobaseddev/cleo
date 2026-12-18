/**
 * Supervised servers (T15059).
 *
 * A long-lived process a worker starts (a dev server, a watcher, a browser)
 * once grew to about 62 GB and drove swap to 97%, so CLEO refused every worker
 * on every project until a lead killed it by hand. `cleo run --class server`
 * starts such a process under a supervisor instead:
 *
 * - the server runs as its own process group with a RAM-derived
 *   `--max-old-space-size` in NODE_OPTIONS;
 * - it is registered in the background job registry (T14923), so
 *   `cleo session job list` shows it and `cleo session resume` reports it
 *   once it is gone, with why it stopped;
 * - a detached supervisor samples its process tree's resident memory and
 *   stops it (SIGTERM, then SIGKILL after a grace period) when the tree goes
 *   over its memory ceiling, reaches its maximum lifetime, writes no output
 *   for its idle window, or when the agent process that started it exits;
 * - the end of its worker's task (`cleo complete`, the merge sweep) or
 *   session (`cleo session end`) stops it ({@link stopSupervisedServers}).
 *
 * A stop for any reason but the dispatch's end is appended to the server log
 * and noted on the owning task, where its lead reads it.
 *
 * @task T15059
 */

import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  SessionBackgroundJob,
  SessionSupervisedServer,
  SupervisedServerStopReason,
} from '@cleocode/contracts/operations/session.js';
import { CleoError } from '../errors.js';
import {
  hostBackgroundJobProbe,
  listBackgroundJobs,
  registerBackgroundJob,
  removeBackgroundJob,
  updateBackgroundJob,
} from '../sessions/background-jobs.js';
import {
  OWNER_PROCESS_SHELLS,
  PPID_CHAIN_LAUNCHERS,
  resolveOwnerProcess,
} from '../sessions/terminal-identity.js';
import { defaultSingleProcessHeapMb, withHeapCeiling } from '../tasks/heavy-tool-env.js';
import { processTreeUsage } from './run-admission.js';
import { killProcessGroup } from './safe-signal.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Default idle window: stopped after 30 minutes without output. */
export const SERVER_IDLE_MS = 30 * 60_000;

/** Default maximum lifetime: 4 hours. */
export const SERVER_TTL_MS = 4 * 60 * 60_000;

/** Wait between SIGTERM and SIGKILL. */
export const SERVER_GRACE_MS = 10_000;

/** How often the supervisor samples the server. */
export const SERVER_SAMPLE_MS = 5_000;

/** The limits a server runs under. */
export type ServerLimits = Pick<
  SessionSupervisedServer,
  'heapMb' | 'ceilingBytes' | 'idleMs' | 'ttlMs' | 'graceMs'
>;

/** Limits the caller asked for; each one omitted takes its default. */
export interface ServerLimitOverrides {
  /** Memory ceiling of the whole process tree, MiB. */
  ceilingMb?: number;
  /** Idle window, minutes. */
  idleMinutes?: number;
  /** Maximum lifetime, minutes. */
  ttlMinutes?: number;
}

function positive(value: number | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (Number.isFinite(value) && value > 0) return value;
  // @sync-invariant none:input-shape a malformed limit flag, refused before anything starts
  throw new CleoError(ExitCode.INVALID_INPUT, `${flag} must be a positive number`, {
    fix: 'cleo run --class server --ceiling-mb 4096 --idle-min 30 --ttl-min 240 -- <cmd>',
  });
}

/**
 * The limits for a server on this machine: the single-process heap ceiling
 * derived from RAM, and a memory ceiling of a quarter of RAM (at least 2 GiB)
 * that a caller may lower or raise, never above half of RAM.
 *
 * @param overrides - Limits the caller asked for.
 * @param totalBytes - Total RAM. @defaultValue os.totalmem()
 * @returns The limits.
 * @throws CleoError INVALID_INPUT when an override is not a positive number.
 * @example
 * ```ts
 * planServerLimits({}, 64 * 1024 ** 3).ceilingBytes; // 16 GiB
 * ```
 * @task T15059
 */
export function planServerLimits(
  overrides: ServerLimitOverrides = {},
  totalBytes: number = totalmem(),
): ServerLimits {
  const ceilingMb = positive(overrides.ceilingMb, '--ceiling-mb');
  const idleMinutes = positive(overrides.idleMinutes, '--idle-min');
  const ttlMinutes = positive(overrides.ttlMinutes, '--ttl-min');
  const byDefault = Math.max(2 * GIB, Math.floor(totalBytes / 4));
  return {
    heapMb: defaultSingleProcessHeapMb(totalBytes / GIB),
    ceilingBytes: Math.min(
      Math.floor(totalBytes / 2),
      ceilingMb !== undefined ? Math.floor(ceilingMb * MIB) : byDefault,
    ),
    idleMs: idleMinutes !== undefined ? idleMinutes * 60_000 : SERVER_IDLE_MS,
    ttlMs: ttlMinutes !== undefined ? ttlMinutes * 60_000 : SERVER_TTL_MS,
    graceMs: SERVER_GRACE_MS,
  };
}

/** One watchdog sample. */
export interface ServerSample {
  /** Now, epoch ms. */
  nowMs: number;
  /** When the server started, epoch ms. */
  startedAtMs: number;
  /** When its log last grew, epoch ms. */
  lastOutputAtMs: number;
  /** Resident memory of its process tree, bytes. */
  rssBytes: number;
  /** Whether the agent process that started it still runs. */
  ownerAlive: boolean;
}

/**
 * Whether a server must stop now, and why: the memory ceiling first, then
 * its owner's exit, its maximum lifetime and its idle window.
 *
 * @param sample - The latest sample.
 * @param limits - The server's limits.
 * @returns The stop reason, or `null` while it may run on.
 * @example
 * ```ts
 * decideServerStop({ nowMs: 10, startedAtMs: 0, lastOutputAtMs: 0, rssBytes: 9, ownerAlive: true }, { ceilingBytes: 8, ttlMs: 99, idleMs: 99 }); // 'ceiling'
 * ```
 * @task T15059
 */
export function decideServerStop(
  sample: ServerSample,
  limits: Pick<ServerLimits, 'ceilingBytes' | 'ttlMs' | 'idleMs'>,
): SupervisedServerStopReason | null {
  if (sample.rssBytes > limits.ceilingBytes) return 'ceiling';
  if (!sample.ownerAlive) return 'owner-exited';
  if (sample.nowMs - sample.startedAtMs >= limits.ttlMs) return 'ttl';
  if (sample.nowMs - sample.lastOutputAtMs >= limits.idleMs) return 'idle';
  return null;
}

/**
 * The agent process that owns this call (the harness above its shells), or
 * `null` when only a shell or launcher was found: a shell that started the
 * server exits at once, so its exit must not stop the server.
 *
 * @returns The owner's pid, or `null`.
 * @task T15059
 */
export function serverOwnerPid(): number | null {
  const owner = resolveOwnerProcess();
  if (owner === null) return null;
  if (OWNER_PROCESS_SHELLS.has(owner.command) || PPID_CHAIN_LAUNCHERS.has(owner.command))
    return null;
  return owner.pid;
}

/** What starts a supervised server. */
export interface StartSupervisedServerInput {
  /** Absolute project root (the job registry lives there). */
  projectRoot: string;
  /** The server command. */
  argv: string[];
  /** Working directory of the server. */
  cwd: string;
  /** Environment of the supervisor and the server. */
  env: NodeJS.ProcessEnv;
  /** The registering session. */
  sessionId: string;
  /** Task of the worker; its end stops the server. */
  taskId: string | null;
  /** Owning agent process; its exit stops the server. */
  ownerPid: number | null;
  /** Why the server runs. */
  purpose: string;
  /** Its limits. */
  limits: ServerLimits;
  /** The command that runs the supervisor; the job id is appended. */
  supervisor: { command: string; args: string[] };
}

/**
 * Register a server in the background job registry and start its detached
 * supervisor, which starts the server.
 *
 * @param input - The server, its owner and limits.
 * @returns The registered job, with the supervisor's pid.
 * @task T15059
 */
export async function startSupervisedServer(
  input: StartSupervisedServerInput,
): Promise<SessionBackgroundJob> {
  const command = input.argv.join(' ');
  const stamp = `${Date.now()}-${process.pid}`;
  const logPath = join(input.projectRoot, '.cleo', 'logs', 'servers', `server-${stamp}.log`);
  mkdirSync(dirname(logPath), { recursive: true });
  const job = await registerBackgroundJob(input.projectRoot, {
    command,
    purpose: input.purpose,
    restartHint: `cleo run --class server -- ${command}`,
    sessionId: input.sessionId,
    server: {
      argv: input.argv,
      cwd: input.cwd,
      logPath,
      ...input.limits,
      taskId: input.taskId,
      ownerPid: input.ownerPid,
      serverPid: null,
      stoppedAt: null,
      stopReason: null,
      peakRssBytes: 0,
    },
  });
  const supervisor = spawn(input.supervisor.command, [...input.supervisor.args, job.id], {
    cwd: input.cwd,
    env: input.env,
    detached: true,
    stdio: 'ignore',
  });
  supervisor.unref();
  const pid = supervisor.pid ?? null;
  if (pid === null) {
    await removeBackgroundJob(input.projectRoot, job.id);
    // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
    throw new CleoError(
      ExitCode.GENERAL_ERROR,
      `could not start the server supervisor for: ${command}`,
      {
        fix: 'cleo run --class server -- <cmd>',
      },
    );
  }
  return (await updateBackgroundJob(input.projectRoot, job.id, (j) => ({ ...j, pid }))) ?? job;
}

/** What `cleo run --class server` passes in. */
export interface StartServerFromCliInput {
  /** The server command. */
  argv: string[];
  /** Working directory. */
  cwd: string;
  /** `CLEO_SESSION_ID`, when set; otherwise the bound session is resolved. */
  sessionId: string | null;
  /** The raw limit flags and purpose. */
  flags: { ceilingMb?: string; idleMinutes?: string; ttlMinutes?: string; purpose?: string };
  /** The command that runs the supervisor; the job id is appended. */
  supervisor: { command: string; args: string[] };
}

function numberFlag(raw: string | undefined): number | undefined {
  return raw === undefined ? undefined : Number(raw);
}

/**
 * Start a supervised server for `cleo run --class server`: resolve the bound
 * session, its task and the owning agent process, plan the limits, and start
 * it ({@link startSupervisedServer}).
 *
 * @param input - The command, its directory, flags and supervisor command.
 * @returns The registered job, its log file and its limits.
 * @throws CleoError SESSION_UNBOUND when no session is bound: a server belongs to a session.
 * @task T15059
 */
export async function startServerFromCli(
  input: StartServerFromCliInput,
): Promise<{ job: SessionBackgroundJob; logPath: string; limits: ServerLimits }> {
  const limits = planServerLimits({
    ceilingMb: numberFlag(input.flags.ceilingMb),
    idleMinutes: numberFlag(input.flags.idleMinutes),
    ttlMinutes: numberFlag(input.flags.ttlMinutes),
  });
  const { getProjectRoot } = await import('../paths.js');
  const { getSession, resolveBoundSessionId } = await import('../store/session-store.js');
  const projectRoot = getProjectRoot();
  const sessionId = input.sessionId ?? (await resolveBoundSessionId().catch(() => null));
  if (!sessionId) {
    // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
    throw new CleoError(
      ExitCode.SESSION_UNBOUND,
      'No bound session: a supervised server belongs to a session',
      {
        fix: 'cleo session start --scope global --name "<what>"',
      },
    );
  }
  const session = await getSession(sessionId).catch(() => null);
  const handle = session?.agentHandle ?? '';
  const taskId =
    session?.taskWork?.taskId ??
    (handle.startsWith('agent-') ? handle.slice('agent-'.length).toUpperCase() : null);
  const job = await startSupervisedServer({
    projectRoot,
    argv: input.argv,
    cwd: input.cwd,
    env: process.env,
    sessionId,
    taskId,
    ownerPid: serverOwnerPid(),
    purpose: input.flags.purpose?.trim() || 'supervised server',
    limits,
    supervisor: input.supervisor,
  });
  return { job, logPath: job.server?.logPath ?? '', limits };
}

/** Host operations of the supervisor; tests inject fakes. */
export interface SupervisorDeps {
  /** Resident memory of the tree rooted at pid, bytes; `null` when it is gone. */
  sample(pid: number): number | null;
  /** Whether a process runs. */
  isAlive(pid: number): boolean;
  /** Whether any process is left in the group. */
  groupAlive(pgid: number): boolean;
  /** Signal a process group; false when refused. */
  signalGroup(pgid: number, sig: NodeJS.Signals): boolean;
  /** Size of a file, bytes (0 when missing). */
  fileSize(path: string): number;
  /** Now, epoch ms. */
  now(): number;
  /** Interval between samples, ms. */
  sampleMs: number;
  /** Report a stop to the owning lead. */
  notify(job: SessionBackgroundJob, message: string): Promise<void>;
}

function groupProbe(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

/** The real host. */
export const hostSupervisorDeps: SupervisorDeps = {
  sample: (pid) => processTreeUsage(pid)?.rssBytes ?? null,
  isAlive: (pid) => hostBackgroundJobProbe.isAlive(pid),
  groupAlive: groupProbe,
  signalGroup: killProcessGroup,
  fileSize(path) {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  },
  now: () => Date.now(),
  sampleMs: SERVER_SAMPLE_MS,
  async notify(job, message) {
    const taskId = job.server?.taskId;
    if (!taskId) return;
    const { updateTask } = await import('../tasks/update.js');
    await updateTask({ taskId, notes: message }, job.server?.cwd);
  },
};

function wait(ms: number, stop: AbortSignal | undefined): Promise<void> {
  return new Promise((done) => {
    if (stop?.aborted) return done();
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      stop?.removeEventListener('abort', finish);
      done();
    }
    stop?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Stop a process group: SIGTERM, then SIGKILL when anything is left after the
 * grace period.
 *
 * @param pgid - The group (the server's pid).
 * @param graceMs - Wait before SIGKILL.
 * @param deps - Host operations.
 * @returns `true` when SIGKILL was needed.
 * @task T15059
 */
export async function stopServerGroup(
  pgid: number,
  graceMs: number,
  deps: Pick<SupervisorDeps, 'groupAlive' | 'signalGroup' | 'now'> = hostSupervisorDeps,
): Promise<boolean> {
  if (!deps.groupAlive(pgid)) return false;
  deps.signalGroup(pgid, 'SIGTERM');
  const deadline = deps.now() + graceMs;
  while (deps.now() < deadline) {
    if (!deps.groupAlive(pgid)) return false;
    await wait(Math.min(100, graceMs), undefined);
  }
  if (!deps.groupAlive(pgid)) return false;
  deps.signalGroup(pgid, 'SIGKILL');
  return true;
}

/** How a supervised server ended. */
export interface SupervisedServerOutcome {
  /** Why it stopped. */
  reason: SupervisedServerStopReason;
  /** Largest resident memory of its tree seen, bytes. */
  peakRssBytes: number;
  /** Whether it ignored SIGTERM and was killed. */
  killed: boolean;
}

function describeStop(
  server: SessionSupervisedServer,
  reason: SupervisedServerStopReason,
  peak: number,
  killed: boolean,
): string {
  const gib = (b: number): string => `${(b / GIB).toFixed(1)} GiB`;
  const why: Record<SupervisedServerStopReason, string> = {
    ceiling: `its process tree went over its memory ceiling of ${gib(server.ceilingBytes)}`,
    ttl: `it reached its maximum lifetime of ${Math.round(server.ttlMs / 60_000)} min`,
    idle: `it wrote no output for ${Math.round(server.idleMs / 60_000)} min`,
    'owner-exited': `the agent process that started it (pid ${server.ownerPid}) exited`,
    'dispatch-ended': "its worker's task or session ended",
    exited: 'it exited by itself',
  };
  return `Supervised server stopped (${reason}): ${server.argv.join(' ')}: ${why[reason]}; peak ${gib(peak)}${killed ? '; it ignored SIGTERM and was killed with SIGKILL' : ''}. Log: ${server.logPath}`;
}

/**
 * Run one registered server under supervision until it stops (the body of the
 * detached supervisor process).
 *
 * @param projectRoot - Absolute project root.
 * @param jobId - The registered server's job id.
 * @param options - `stop` aborts when the dispatch ends; `deps` fakes the host.
 * @returns How it ended.
 * @throws CleoError NOT_FOUND when no supervised server has this id.
 * @task T15059
 */
export async function superviseServer(
  projectRoot: string,
  jobId: string,
  options: { stop?: AbortSignal; deps?: Partial<SupervisorDeps> } = {},
): Promise<SupervisedServerOutcome> {
  const deps: SupervisorDeps = { ...hostSupervisorDeps, ...options.deps };
  const job = (await listBackgroundJobs(projectRoot)).find((j) => j.id === jobId);
  const server = job?.server;
  const [file, ...args] = server?.argv ?? [];
  if (job === undefined || server === undefined || file === undefined) {
    // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
    throw new CleoError(ExitCode.NOT_FOUND, `No supervised server ${jobId}`, {
      fix: 'cleo session job list',
    });
  }
  const fd = openSync(server.logPath, 'a');
  const child = spawn(file, args, {
    cwd: server.cwd,
    env: { ...process.env, NODE_OPTIONS: withHeapCeiling(process.env.NODE_OPTIONS, server.heapMb) },
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  let exited = false;
  // Settles once the server has exited and been reaped: a killed child counts
  // as a group member (a zombie) until then.
  const gone = new Promise<void>((done) => {
    child.on('exit', () => {
      exited = true;
      done();
    });
    child.on('error', () => {
      exited = true;
      done();
    });
  });
  const serverPid = child.pid ?? null;
  await updateBackgroundJob(projectRoot, jobId, (j) => ({
    ...j,
    pid: process.pid,
    ...(j.server ? { server: { ...j.server, serverPid } } : {}),
  }));

  const startedAtMs = deps.now();
  let lastOutputAtMs = startedAtMs;
  let lastSize = deps.fileSize(server.logPath);
  let peakRssBytes = 0;
  let reason: SupervisedServerStopReason | null = null;
  while (reason === null) {
    if (exited || serverPid === null) reason = 'exited';
    else if (options.stop?.aborted) reason = 'dispatch-ended';
    else {
      const rssBytes = deps.sample(serverPid) ?? 0;
      peakRssBytes = Math.max(peakRssBytes, rssBytes);
      const size = deps.fileSize(server.logPath);
      const nowMs = deps.now();
      if (size !== lastSize) {
        lastSize = size;
        lastOutputAtMs = nowMs;
      }
      const ownerAlive = server.ownerPid === null || deps.isAlive(server.ownerPid);
      reason = decideServerStop(
        { nowMs, startedAtMs, lastOutputAtMs, rssBytes, ownerAlive },
        server,
      );
      if (reason === null) await wait(deps.sampleMs, options.stop);
    }
  }
  const killed =
    reason !== 'exited' && serverPid !== null
      ? await stopServerGroup(serverPid, server.graceMs, deps)
      : false;
  if (serverPid !== null) await Promise.race([gone, wait(server.graceMs, undefined)]);
  const message = describeStop(server, reason, peakRssBytes, killed);
  try {
    writeSync(fd, `\n[cleo supervisor] ${message}\n`);
  } finally {
    closeSync(fd);
  }
  const stored = await updateBackgroundJob(projectRoot, jobId, (j) => ({
    ...j,
    ...(j.server
      ? {
          server: {
            ...j.server,
            stoppedAt: j.server.stoppedAt ?? new Date(deps.now()).toISOString(),
            stopReason: j.server.stopReason ?? reason,
            peakRssBytes,
          },
        }
      : {}),
  }));
  if (stored !== null && reason !== 'dispatch-ended' && reason !== 'exited') {
    await deps.notify(stored, message).catch(() => undefined);
  }
  return { reason, peakRssBytes, killed };
}

/** Host operations of {@link stopSupervisedServers}; tests inject fakes. */
export interface StopServersDeps {
  /** Whether a process runs. */
  isAlive(pid: number): boolean;
  /** Signal one process. */
  signal(pid: number, sig: NodeJS.Signals): void;
  /** Signal a process group; false when refused. */
  signalGroup(pgid: number, sig: NodeJS.Signals): boolean;
}

const hostStopDeps: StopServersDeps = {
  isAlive: (pid) => hostBackgroundJobProbe.isAlive(pid),
  signal(pid, sig) {
    if (pid !== process.pid) process.kill(pid, sig);
  },
  signalGroup: killProcessGroup,
};

/**
 * Stop the supervised servers a finished dispatch started: those of a task
 * (its id) or of a session (`{ sessionId }`). Each running supervisor gets
 * SIGTERM and stops its server (SIGTERM, then SIGKILL after the grace period);
 * a server whose supervisor is gone is killed at once. The jobs leave the
 * registry: nobody restarts a server whose dispatch ended.
 *
 * @param projectRoot - Absolute project root.
 * @param scope - A task id, or `{ sessionId }`.
 * @param deps - Host operations.
 * @returns Ids of the jobs stopped.
 * @task T15059
 */
export async function stopSupervisedServers(
  projectRoot: string,
  scope: string | { readonly sessionId: string },
  deps: StopServersDeps = hostStopDeps,
): Promise<string[]> {
  const stopped: string[] = [];
  for (const job of await listBackgroundJobs(projectRoot)) {
    const server = job.server;
    if (server === undefined || server.stoppedAt !== null || job.state === 'gone') continue;
    const ours =
      typeof scope === 'string' ? server.taskId === scope : job.sessionId === scope.sessionId;
    if (!ours) continue;
    await removeBackgroundJob(projectRoot, job.id).catch(() => undefined);
    try {
      if (job.pid !== null && deps.isAlive(job.pid)) deps.signal(job.pid, 'SIGTERM');
      else if (server.serverPid !== null) deps.signalGroup(server.serverPid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    stopped.push(job.id);
  }
  return stopped;
}
