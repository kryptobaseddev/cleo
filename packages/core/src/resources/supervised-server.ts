/**
 * Supervised servers (T15059).
 *
 * A long-lived process a worker starts (a dev server, a watcher, a browser)
 * once grew to about 62 GB and drove swap to 97%, so CLEO refused every worker
 * on every project until a lead killed it by hand. `cleo run --class server`
 * starts such a process under a supervisor instead:
 *
 * - the server runs under a guard ({@link SERVER_GUARD_SCRIPT}) that leads its
 *   process group and stops the group when the supervisor dies for any reason,
 *   with a RAM-derived `--max-old-space-size` (never above a stricter one the
 *   caller set);
 * - it is registered in the background job registry (T14923), so
 *   `cleo session job list` shows it and `cleo resume` lists it once stopped,
 *   with why;
 * - the detached supervisor samples the tree's PHYSICAL footprint (macOS
 *   phys_footprint, Linux RSS + swap: compressed and swapped pages count) and
 *   stops it (SIGTERM, then SIGKILL after a grace period) over its memory
 *   ceiling, after repeated unreadable samples, at its maximum lifetime, after
 *   its idle window, when the agent process that started it exits, when its
 *   session or task is over, or when another session took the task over
 *   ({@link decideDispatchEnd});
 * - the dispatch's end stops it: `cleo complete`, the merge sweep and
 *   `cleo session end` (`endWorker`) and an ingested Orca worker_done
 *   ({@link stopSupervisedServers}); the janitor stops one whose supervisor died
 *   ({@link reapOrphanedServers}). Every signal checks the recorded pid's start
 *   time, so a reused pid is never signalled.
 *
 * Every stop is appended to the server log with its reason. A stop for any
 * reason but the dispatch's end is also noted on the owning task for its lead,
 * and listed by `cleo resume` (also for a server with no task).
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
import type { Session } from '@cleocode/contracts/session.js';
import type { Task } from '@cleocode/contracts/task.js';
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
import { isLiveClaim } from '../store/task-claim.js';
import {
  defaultSingleProcessHeapMb,
  inheritedHeapMb,
  withHeapCeiling,
} from '../tasks/heavy-tool-env.js';
import { isSameProcess, processStartMs, processTreeFootprint } from './process-footprint.js';
import { isSafeSignalTarget, killProcessGroup, ownProcessGroup } from './safe-signal.js';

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

/** Footprint reads in a row that may fail before the server is stopped as unmeasurable. */
export const SERVER_UNMEASURED_LIMIT = 3;

/** How often the supervisor checks that its worker's dispatch is still live. */
export const SERVER_DISPATCH_CHECK_MS = 60_000;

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
  /** Physical footprint of its process tree, bytes; `null` when the read failed. */
  footprintBytes: number | null;
  /** Failed footprint reads in a row, this one included. */
  unknownSamples: number;
  /** Whether the agent process that started it still runs. */
  ownerAlive: boolean;
}

/**
 * Whether a server must stop now, and why: the memory ceiling first (or a
 * footprint that could not be read {@link SERVER_UNMEASURED_LIMIT} times in a
 * row: an unknown footprint is never read as 0 bytes), then its owner's exit,
 * its maximum lifetime and its idle window.
 *
 * @param sample - The latest sample.
 * @param limits - The server's limits.
 * @returns The stop reason, or `null` while it may run on.
 * @example
 * ```ts
 * decideServerStop({ nowMs: 10, startedAtMs: 0, lastOutputAtMs: 0, footprintBytes: 9, unknownSamples: 0, ownerAlive: true }, { ceilingBytes: 8, ttlMs: 99, idleMs: 99 }); // 'ceiling'
 * ```
 * @task T15059
 */
export function decideServerStop(
  sample: ServerSample,
  limits: Pick<ServerLimits, 'ceilingBytes' | 'ttlMs' | 'idleMs'>,
): SupervisedServerStopReason | null {
  if (sample.footprintBytes !== null && sample.footprintBytes > limits.ceilingBytes)
    return 'ceiling';
  if (sample.footprintBytes === null && sample.unknownSamples >= SERVER_UNMEASURED_LIMIT) {
    return 'unmeasured';
  }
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
      serverStartedAtMs: null,
      supervisorStartedAtMs: null,
      stoppedAt: null,
      stopReason: null,
      peakFootprintBytes: 0,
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
  const startedAtMs = processStartMs(pid) ?? Date.now();
  return (
    (await updateBackgroundJob(input.projectRoot, job.id, (j) => ({
      ...j,
      pid,
      ...(j.server ? { server: { ...j.server, supervisorStartedAtMs: startedAtMs } } : {}),
    }))) ?? job
  );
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
 * @throws CleoError SESSION_UNBOUND when no session is bound and none was inherited.
 * @task T15059
 */
export async function startServerFromCli(input: StartServerFromCliInput): Promise<{
  job: SessionBackgroundJob;
  logPath: string;
  limits: ServerLimits;
  /** Why no session owns the job, and how to list and stop it (T15876). */
  notice?: string;
}> {
  const limits = planServerLimits({
    ceilingMb: numberFlag(input.flags.ceilingMb),
    idleMinutes: numberFlag(input.flags.idleMinutes),
    ttlMinutes: numberFlag(input.flags.ttlMinutes),
  });
  const { getProjectRoot } = await import('../paths.js');
  const { getSession, resolveBoundSessionId } = await import('../store/session-store.js');
  const projectRoot = getProjectRoot();
  const bound = input.sessionId ?? (await resolveBoundSessionId().catch(() => null));
  const { resolveSessionIdFromEnv } = await import('../sessions/session-id.js');
  // T15876: a caller refused the session it inherited still runs its server, recorded under
  // no session ('' names none); its limits and its owner process still end it.
  const sessionId = bound ?? (resolveSessionIdFromEnv() === null ? null : '');
  if (sessionId === null) {
    // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
    throw new CleoError(
      ExitCode.SESSION_UNBOUND,
      'No bound session: a supervised server belongs to a session',
      {
        fix: 'cleo session start --scope global --name "<what>"',
      },
    );
  }
  const session = sessionId ? await getSession(sessionId).catch(() => null) : null;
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
  return {
    job,
    logPath: job.server?.logPath ?? '',
    limits,
    ...(sessionId === '' && {
      notice: `No session owns this job: ${resolveSessionIdFromEnv()} is another caller's session. The job stops at its limits${job.server?.ownerPid ? ' or when the process that started it exits' : ''}. List it with 'cleo session job list --id ${job.id}'; stop it with 'kill ${job.pid}'.`,
    }),
  };
}

/**
 * NODE_OPTIONS for a supervised server: the planned heap ceiling, or a
 * stricter `--max-old-space-size` the caller already set, never a raise.
 *
 * @param existing - The inherited NODE_OPTIONS.
 * @param heapMb - The planned ceiling, MiB.
 * @param totalRamMb - Total RAM, MiB (for a percentage flag). @defaultValue os.totalmem()
 * @returns The NODE_OPTIONS to run the server with.
 * @example
 * ```ts
 * serverNodeOptions('--max-old-space-size=512', 4096); // '--max-old-space-size=512'
 * ```
 * @task T15059
 */
export function serverNodeOptions(
  existing: string | undefined,
  heapMb: number,
  totalRamMb: number = totalmem() / MIB,
): string {
  const inherited = inheritedHeapMb(existing, totalRamMb);
  return withHeapCeiling(existing, inherited !== null ? Math.min(inherited, heapMb) : heapMb);
}

/**
 * The guard the server runs under, as a `node -e` script. It is the process
 * group's leader and holds the read end of a pipe from its supervisor: when the
 * supervisor dies for any reason (SIGKILL included) the pipe closes and the
 * guard stops the whole group, SIGTERM then SIGKILL after the grace period, so
 * a server never outlives its watchdog. It ignores SIGTERM itself, and exits
 * with the server. Its spec (argv, grace, and the supervisor's pid and group)
 * comes in `CLEO_SERVER_GUARD`. Every group signal goes through the shared
 * {@link isSafeSignalTarget} guard (its source is embedded, since the guard is
 * a separate `node -e` process), checked against the supervisor's pid and group,
 * so the guard never signals 0, init, or the group that started it.
 *
 * @task T15059
 */
export const SERVER_GUARD_SCRIPT = [
  "const { spawn } = process.getBuiltinModule('node:child_process');",
  "const spec = JSON.parse(process.env.CLEO_SERVER_GUARD || '{}');",
  'delete process.env.CLEO_SERVER_GUARD;',
  String(isSafeSignalTarget),
  'const supervisor = spec.supervisor ?? { pid: process.ppid, pgid: null };',
  'const canSignalGroup = (pid) => isSafeSignalTarget(-pid, supervisor);',
  "for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => {});",
  'const [file, ...args] = spec.argv;',
  "const child = spawn(file, args, { stdio: ['ignore', 'inherit', 'inherit'] });",
  'let orphaned = false;',
  'const killGroup = (sig) => { if (!canSignalGroup(process.pid)) return; try { process.kill(-process.pid, sig); } catch {} };',
  "child.on('exit', (code) => { if (orphaned) killGroup('SIGKILL'); process.exit(code ?? 1); });",
  "child.on('error', () => process.exit(127));",
  'const onOrphan = () => {',
  '  if (orphaned) return;',
  '  orphaned = true;',
  "  killGroup('SIGTERM');",
  "  setTimeout(() => killGroup('SIGKILL'), spec.graceMs);",
  '};',
  "process.stdin.on('data', () => {});",
  "process.stdin.on('end', onOrphan);",
  "process.stdin.on('close', onOrphan);",
  "process.stdin.on('error', onOrphan);",
].join('\n');

/** Host operations of the supervisor; tests inject fakes. */
export interface SupervisorDeps {
  /** Physical footprint of the tree rooted at pid, bytes; `null` when it could not be read. */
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
  /** Interval between dispatch checks, ms. */
  dispatchCheckMs: number;
  /**
   * Why the worker's dispatch is over ({@link decideDispatchEnd}), or `null`
   * while it runs or could not be read (the server runs on).
   */
  dispatchEnd(projectRoot: string, job: SessionBackgroundJob): Promise<DispatchEndReason | null>;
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

/** The stops that end a dispatch, by what happened (T16320). */
export type DispatchEndReason = Extract<
  SupervisedServerStopReason,
  'session-ended' | 'task-closed' | 'task-taken-over'
>;

/**
 * Whether the dispatch that started a server is over. A session that moves on
 * to another task, releases its claim or lets the lease expire keeps its
 * server (T16320): only the end of the session or the task, or another
 * session's live claim on the task, ends it.
 *
 * @param sessionId - The session that started the server.
 * @param session - That session, or `null` when it is not recorded.
 * @param task - The server's task, or `null` when it has none or it was not found.
 * @param now - ISO-8601 UTC instant for the lease check.
 * @returns What ended the dispatch, or `null` while it runs.
 * @task T16320
 */
export function decideDispatchEnd(
  sessionId: string,
  session: Pick<Session, 'status'> | null,
  task: Pick<Task, 'status' | 'claim'> | null,
  now?: string,
): DispatchEndReason | null {
  if (session?.status === 'ended' || session?.status === 'orphaned') return 'session-ended';
  if (task?.status === 'done' || task?.status === 'cancelled') return 'task-closed';
  if (task?.claim && task.claim.sessionId !== sessionId && isLiveClaim(task.claim, now)) {
    return 'task-taken-over';
  }
  return null;
}

async function hostDispatchEnd(
  projectRoot: string,
  job: SessionBackgroundJob,
): Promise<DispatchEndReason | null> {
  try {
    const { getSession } = await import('../store/session-store.js');
    const session = await getSession(job.sessionId, projectRoot);
    const taskId = job.server?.taskId;
    const { getTaskAccessor } = await import('../store/data-accessor.js');
    const task = taskId ? await (await getTaskAccessor(projectRoot)).loadSingleTask(taskId) : null;
    return decideDispatchEnd(job.sessionId, session, task);
  } catch {
    return null;
  }
}

/** The real host. */
export const hostSupervisorDeps: SupervisorDeps = {
  sample: (pid) => processTreeFootprint(pid),
  isAlive: (pid) => hostBackgroundJobProbe.isAlive(pid) !== false,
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
  dispatchCheckMs: SERVER_DISPATCH_CHECK_MS,
  dispatchEnd: hostDispatchEnd,
  async notify(job, message) {
    // A server with no task is reported on the resume board instead: cleo
    // resume lists every stopped job (stoppedJobs) with its stopReason.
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
 * @param pgid - The group (the server's guard pid).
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
  /** Largest physical footprint of its tree seen, bytes. */
  peakFootprintBytes: number;
  /** Whether it ignored SIGTERM and was killed. */
  killed: boolean;
}

/** Stops that are no news for the owning lead: the dispatch is over, or the server ended by itself. */
const QUIET_STOPS: ReadonlySet<SupervisedServerStopReason> = new Set([
  'dispatch-ended',
  'session-ended',
  'task-closed',
  'task-taken-over',
  'exited',
]);

/** The stop notice. It becomes a task note, so it names the job and never its command line (T16040). */
function describeStop(
  jobId: string,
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
    'dispatch-ended': 'CLEO or a signal told its supervisor to stop it',
    'session-ended': 'the session that started it ended',
    'task-closed': `its task ${server.taskId} is done or cancelled`,
    'task-taken-over': `another session claimed its task ${server.taskId}`,
    unmeasured: `its memory footprint could not be read ${SERVER_UNMEASURED_LIMIT} times in a row`,
    'supervisor-lost': 'its supervisor died, and the janitor stopped it',
    exited: 'it exited by itself',
  };
  return `Supervised server ${jobId} stopped (${reason}): ${why[reason]}; peak footprint ${gib(peak)}${killed ? '; it ignored SIGTERM and was killed with SIGKILL' : ''}. Log: ${server.logPath}`;
}

/** Record a stop on the job, keeping a reason recorded first. */
async function recordStop(
  projectRoot: string,
  jobId: string,
  reason: SupervisedServerStopReason,
  peakFootprintBytes: number,
  nowMs: number,
): Promise<SessionBackgroundJob | null> {
  return updateBackgroundJob(projectRoot, jobId, (j) => ({
    ...j,
    ...(j.server
      ? {
          server: {
            ...j.server,
            stoppedAt: j.server.stoppedAt ?? new Date(nowMs).toISOString(),
            stopReason: j.server.stopReason ?? reason,
            peakFootprintBytes: Math.max(j.server.peakFootprintBytes, peakFootprintBytes),
          },
        }
      : {}),
  }));
}

/**
 * Run one registered server under supervision until it stops (the body of the
 * detached supervisor process). The server runs under a guard
 * ({@link SERVER_GUARD_SCRIPT}) that stops it when this process dies.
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
  if (job === undefined || server === undefined || server.argv.length === 0) {
    // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
    throw new CleoError(ExitCode.NOT_FOUND, `No supervised server ${jobId}`, {
      fix: 'cleo session job list',
    });
  }
  const fd = openSync(server.logPath, 'a');
  const guard = spawn(process.execPath, ['-e', SERVER_GUARD_SCRIPT], {
    cwd: server.cwd,
    env: {
      ...process.env,
      NODE_OPTIONS: serverNodeOptions(process.env.NODE_OPTIONS, server.heapMb),
      CLEO_SERVER_GUARD: JSON.stringify({
        argv: server.argv,
        graceMs: server.graceMs,
        supervisor: { pid: process.pid, pgid: ownProcessGroup() },
      }),
    },
    detached: true,
    stdio: ['pipe', fd, fd],
  });
  let exited = false;
  // Settles once the guard has exited and been reaped: a killed child counts
  // as a group member (a zombie) until then.
  const gone = new Promise<void>((done) => {
    guard.on('exit', () => {
      exited = true;
      done();
    });
    guard.on('error', () => {
      exited = true;
      done();
    });
  });
  // The pipe stays open while this process lives; its close stops the group.
  guard.stdin?.on('error', () => undefined);
  const serverPid = guard.pid ?? null;
  let reason: SupervisedServerStopReason | null = null;
  let peakFootprintBytes = 0;
  let killed = false;
  try {
    await updateBackgroundJob(projectRoot, jobId, (j) => ({
      ...j,
      pid: process.pid,
      ...(j.server
        ? {
            server: {
              ...j.server,
              serverPid,
              serverStartedAtMs: serverPid === null ? null : deps.now(),
              supervisorStartedAtMs: Math.round(deps.now() - process.uptime() * 1000),
            },
          }
        : {}),
    }));

    const startedAtMs = deps.now();
    let lastOutputAtMs = startedAtMs;
    let lastSize = deps.fileSize(server.logPath);
    let unknownSamples = 0;
    let nextDispatchCheckMs = startedAtMs + deps.dispatchCheckMs;
    while (reason === null) {
      if (exited || serverPid === null) reason = 'exited';
      else if (options.stop?.aborted) reason = 'dispatch-ended';
      else {
        const footprintBytes = deps.sample(serverPid);
        unknownSamples = footprintBytes === null ? unknownSamples + 1 : 0;
        peakFootprintBytes = Math.max(peakFootprintBytes, footprintBytes ?? 0);
        const size = deps.fileSize(server.logPath);
        const nowMs = deps.now();
        if (size !== lastSize) {
          lastSize = size;
          lastOutputAtMs = nowMs;
        }
        const ownerAlive = server.ownerPid === null || deps.isAlive(server.ownerPid);
        reason = decideServerStop(
          { nowMs, startedAtMs, lastOutputAtMs, footprintBytes, unknownSamples, ownerAlive },
          server,
        );
        if (reason === null && nowMs >= nextDispatchCheckMs) {
          nextDispatchCheckMs = nowMs + deps.dispatchCheckMs;
          reason = await deps.dispatchEnd(projectRoot, job);
        }
        if (reason === null) await wait(deps.sampleMs, options.stop);
      }
    }
  } finally {
    // Also on a throw: never leave the server running without its watchdog.
    if (serverPid !== null && !exited) {
      killed = await stopServerGroup(serverPid, server.graceMs, deps);
      const deadline = deps.now() + server.graceMs;
      await Promise.race([gone, wait(server.graceMs, undefined)]);
      // SIGKILL can reap the guard before its descendants. Share the same cleanup deadline.
      while (killed && deps.groupAlive(serverPid)) {
        const remaining = deadline - deps.now();
        if (remaining <= 0) break;
        await wait(Math.min(25, remaining), undefined);
      }
    }
    guard.stdin?.destroy();
  }
  const final = reason ?? 'exited';
  const message = describeStop(jobId, server, final, peakFootprintBytes, killed);
  try {
    writeSync(fd, `\n[cleo supervisor] ${message}\n`);
  } finally {
    closeSync(fd);
  }
  const stored = await recordStop(projectRoot, jobId, final, peakFootprintBytes, deps.now());
  if (stored !== null && !QUIET_STOPS.has(final)) {
    await deps.notify(stored, message).catch(() => undefined);
  }
  return { reason: final, peakFootprintBytes, killed };
}

/** Host operations of {@link stopSupervisedServers} and {@link reapOrphanedServers}; tests inject fakes. */
export interface StopServersDeps {
  /** Whether `pid` is still the process recorded as starting at `startedAtMs`. */
  sameProcess(pid: number, startedAtMs: number | null): boolean;
  /** Whether any process is left in the group. */
  groupAlive(pgid: number): boolean;
  /** Signal one process. */
  signal(pid: number, sig: NodeJS.Signals): void;
  /** Signal a process group; false when refused. */
  signalGroup(pgid: number, sig: NodeJS.Signals): boolean;
  /** Now, epoch ms. */
  now(): number;
}

const hostStopDeps: StopServersDeps = {
  sameProcess: (pid, startedAtMs) => isSameProcess(pid, startedAtMs),
  groupAlive: groupProbe,
  signal(pid, sig) {
    if (pid !== process.pid) process.kill(pid, sig);
  },
  signalGroup: killProcessGroup,
  now: () => Date.now(),
};

/**
 * Stop the supervised servers a finished dispatch started: those of a task
 * (its id) or of a session (`{ sessionId }`). A running supervisor (checked by
 * pid and start time, so a reused pid is never signalled) gets SIGTERM and
 * stops its server, SIGTERM then SIGKILL after the grace period; a server whose
 * supervisor is gone is killed at once, again only after its start time
 * matches. The jobs leave the registry: nobody restarts a server whose
 * dispatch ended.
 *
 * Runs at `cleo complete`, the merge sweep and `cleo session end` (through
 * `endWorker`) and when an Orca worker_done report is ingested.
 *
 * @param projectRoot - Absolute project root.
 * @param scope - A task id, or a session optionally narrowed to one task.
 * @param deps - Host operations.
 * @returns Ids of the jobs stopped.
 * @task T15059
 */
export async function stopSupervisedServers(
  projectRoot: string,
  scope: string | { readonly sessionId: string; readonly taskId?: string },
  deps: StopServersDeps = hostStopDeps,
): Promise<string[]> {
  const stopped: string[] = [];
  for (const job of await listBackgroundJobs(projectRoot)) {
    const server = job.server;
    if (server === undefined || server.stoppedAt !== null) continue;
    const ours =
      typeof scope === 'string'
        ? server.taskId === scope
        : job.sessionId === scope.sessionId &&
          (scope.taskId === undefined || server.taskId === scope.taskId);
    if (!ours) continue;
    await removeBackgroundJob(projectRoot, job.id).catch(() => undefined);
    try {
      if (job.pid !== null && deps.sameProcess(job.pid, server.supervisorStartedAtMs)) {
        deps.signal(job.pid, 'SIGTERM');
      } else if (
        server.serverPid !== null &&
        deps.sameProcess(server.serverPid, server.serverStartedAtMs)
      ) {
        deps.signalGroup(server.serverPid, 'SIGKILL');
      }
    } catch {
      // Already gone.
    }
    stopped.push(job.id);
  }
  return stopped;
}

/**
 * Stop supervised servers whose supervisor is gone (the janitor's sweep): the
 * guard stops a server when its supervisor dies, and this catches anything
 * left. A server is signalled only when its recorded pid still has its
 * recorded start time. Each such job is recorded `supervisor-lost`, so
 * `cleo resume` lists it, and the owning task gets a note.
 *
 * @param projectRoot - Absolute project root.
 * @param deps - Host operations.
 * @param notify - Report a stop to the owning lead.
 * @returns Ids of the jobs recorded stopped.
 * @task T15059
 */
export async function reapOrphanedServers(
  projectRoot: string,
  deps: StopServersDeps = hostStopDeps,
  notify: SupervisorDeps['notify'] = hostSupervisorDeps.notify,
): Promise<string[]> {
  const reaped: string[] = [];
  for (const job of await listBackgroundJobs(projectRoot)) {
    const server = job.server;
    if (server === undefined || server.stoppedAt !== null) continue;
    if (job.pid !== null && deps.sameProcess(job.pid, server.supervisorStartedAtMs)) continue;
    // A job whose supervisor has not recorded itself yet is still starting.
    if (server.supervisorStartedAtMs === null) continue;
    let killed = false;
    if (server.serverPid !== null && deps.sameProcess(server.serverPid, server.serverStartedAtMs)) {
      killed = await stopServerGroup(server.serverPid, server.graceMs, deps);
    }
    const stored = await recordStop(projectRoot, job.id, 'supervisor-lost', 0, deps.now());
    if (stored === null) continue;
    reaped.push(job.id);
    await notify(
      stored,
      describeStop(job.id, server, 'supervisor-lost', server.peakFootprintBytes, killed),
    ).catch(() => undefined);
  }
  return reaped;
}
