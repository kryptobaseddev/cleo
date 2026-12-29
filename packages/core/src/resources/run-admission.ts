/**
 * `cleo run` admission: the one front door for heavy commands an agent runs
 * itself (test runners, compilers, builds, installs).
 *
 * Every heavy command is admitted by the admission ledger
 * (`admission-ledger.ts`, T13133): one byte budget and one FIFO queue shared
 * by every `cleo run` job and every `cleo verify` evidence run on the machine,
 * whichever agent, session or project asks. This module holds the pure
 * pieces; `run-governed.ts` runs the loop.
 *
 * - {@link resolveRunClass} / {@link isPausable}: the governor class and
 *   whether the job may be paused under pressure
 * - the machine-wide job registry (`<cleoHome>/run/jobs/*.json`): who is
 *   running what, with a heartbeat, so the soft-stop envelope can name the
 *   holders and runners can coordinate pauses
 * - orphan recovery ({@link reapOrphans}): a runner killed outright
 *   (SIGKILL, jetsam) leaves its detached child group behind; the next reap
 *   resumes and terminates it after checking it is the same process (start
 *   time), and a later reap kills what outlived the grace (T16534). A failed
 *   `ps` is "unknown" and never acted on.
 * - {@link decidePause}: under `backoff` only the oldest job runs; a job
 *   resumed by the starvation cap gets a guaranteed run window
 * - {@link buildRunDeferral}: the `E_RESOURCE_DEFERRED` details and the ways
 *   an agent can keep making progress
 *
 * The registry is per `CLEO_HOME` (the machine's CLEO data dir).
 *
 * @module resources/run-admission
 * @task T12979
 * @task T12980
 * @task T13127
 * @task T13133
 * @epic T12978
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { MemoryPressureReading, ResourceClass } from '@cleocode/contracts';
import { shellQuote } from '../lib/shell-quote.js';
import { getCleoHome } from '../paths.js';
import type { AdmissionScope, LedgerEntry } from './admission-ledger.js';
import type { PressureState } from './monitor.js';
import { memoryPressureCause } from './top-memory.js';

// Class resolution lives in the dependency-free run-class module (the provider
// hook imports it on every Bash call); re-exported here for existing callers.
export {
  type CommandTarget,
  canonicalForClass,
  commandTarget,
  isPausable,
  isWatchCommand,
  isWholeSuiteTestRun,
  looksHeavy,
  namedTestFileCount,
  RUN_CLASS_ALIASES,
  resolveRunClass,
} from './run-class.js';

import { boundedExecOptions } from '@cleocode/paths';

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const SECRET_NAME = '[A-Za-z0-9_-]*(?:token|secret|password|passwd|apikey|api-key|api_key|key)';
const SECRET_FLAG = new RegExp(`^--?${SECRET_NAME}$`, 'i');

/** What a redacted value is replaced with. */
export const REDACTED = '<redacted>';

/** An environment assignment token: `NAME=value`, the value quoted or not. */
const ASSIGNMENT_TOKEN = /^([A-Za-z_][A-Za-z0-9_]*)=/;
/** The same, inside a joined command line: at the start or after whitespace. */
const ASSIGNMENT_IN_LINE = /(^|\s)([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"?|'[^']*'?|\S+)/g;
/** A secret-looking flag and its value, `--token X` or `--token=X`. */
const SECRET_FLAG_IN_LINE = new RegExp(
  `(^|\\s)(--?${SECRET_NAME})(=|\\s+)(?!<redacted>)\\S+`,
  'gi',
);

/**
 * A command line as CLEO records and shows it (T14208): every environment
 * assignment (`NAME=value`, as a prefix or an `env NAME=value` argument,
 * whatever the name) becomes `NAME=<redacted>`, as does the value after a
 * secret-looking flag (`--token X`, `--api-key=X`); URL userinfo and bearer or
 * basic credentials are masked; truncated to 160 characters. Idempotent, so a
 * stored line can be redacted again on read.
 *
 * @param line - The command line.
 * @returns The redacted line.
 * @task T14208
 */
export function redactCommandLine(line: string): string {
  const out = line
    .replace(ASSIGNMENT_IN_LINE, `$1$2=${REDACTED}`)
    .replace(SECRET_FLAG_IN_LINE, `$1$2$3${REDACTED}`)
    .replace(/(\w+:\/\/)[^/\s@]+@/g, `$1${REDACTED}@`)
    .replace(/\b(Bearer|Basic)\s+(?!<redacted>)\S+/gi, `$1 ${REDACTED}`);
  return out.length > 160 ? `${out.slice(0, 157)}...` : out;
}

/**
 * The command line of an argv as recorded: each `NAME=value` argument and the
 * argument after a secret-looking flag are replaced whole, so a value holding
 * spaces never survives the join; then {@link redactCommandLine}.
 *
 * @param argv - The command and its arguments.
 * @returns The redacted line.
 */
export function redactCommand(argv: readonly string[]): string {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    const assignment = ASSIGNMENT_TOKEN.exec(token);
    out.push(assignment ? `${assignment[1]}=${REDACTED}` : token);
    if (SECRET_FLAG.test(token) && i + 1 < argv.length) {
      out.push(REDACTED);
      i++;
    }
  }
  return redactCommandLine(out.join(' '));
}

// ---------------------------------------------------------------------------
// Process identity
// ---------------------------------------------------------------------------

/** Process start time as `ps` prints it, or `null` when the pid is gone. */
export type ProcessStartFn = (pid: number) => string | null;

/**
 * `ps` with a fixed locale and timezone. `lstart` is formatted per LC_TIME and
 * TZ, so two processes with different environments (`cleo run -- env TZ=UTC …`)
 * would print different strings for the same start time (#1777 round 4, MED-2).
 */
const PS_ENV: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };

/** A pid we may ever signal or probe: an integer above 1 (never 0, 1 or -1). */
export function isSignalablePid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 1;
}

/** One `ps -o lstart=` exec. Used only off the hot path (spawn, stale records). */
export const processStart: ProcessStartFn = (pid) => {
  if (!isSignalablePid(pid)) return null;
  try {
    const out = execFileSync(
      '/bin/ps',
      ['-o', 'lstart=', '-p', String(pid)],
      boundedExecOptions({
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: PS_ENV,
      }),
    ).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
};

function pidAlive(pid: number): boolean {
  if (!isSignalablePid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: some process holds the pid (maybe not ours); ESRCH: gone.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** How long a stopped run's processes get after SIGTERM before SIGKILL (T16534). */
export const STOP_GRACE_MS = 5_000;

/** One process, told apart from a later one with the same pid by its start time. */
export interface ProcessIdentity {
  readonly pid: number;
  /** `ps -o lstart=` under UTC and the C locale. */
  readonly start: string;
}

/** One row of the process table (T16534). */
export interface ProcessRow extends ProcessIdentity {
  readonly ppid: number;
  readonly pgid: number;
}

/**
 * The rows of a `ps -A -o pid=,ppid=,pgid=,stat=,lstart=` table. Zombies are
 * left out: they have ended and hold no memory.
 *
 * @param table - The `ps` output.
 * @returns One row per running process.
 * @task T16534
 */
export function parseProcessTable(table: string): ProcessRow[] {
  return table.split('\n').flatMap((line) => {
    const [pid, ppid, pgid, stat, ...start] = line.trim().split(/\s+/);
    if (start.length === 0 || stat?.startsWith('Z')) return [];
    return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start: start.join(' ') }];
  });
}

/**
 * Every running process, from ONE `ps`.
 *
 * @returns The table, `null` when `ps` failed (unknown), or an empty one where
 *   the machine has no `ps`.
 * @task T16534
 */
export function processTable(): ProcessRow[] | null {
  try {
    return parseProcessTable(
      execFileSync(
        '/bin/ps',
        ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='],
        boundedExecOptions({
          encoding: 'utf-8',
          timeout: 2000,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: PS_ENV,
          maxBuffer: 32 * 1024 * 1024,
        }),
      ),
    );
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
}

/** Linux `ps` derives `lstart` from the uptime, so one process can print two adjacent seconds. */
function sameStart(a: string, b: string): boolean {
  return a === b || Math.abs(Date.parse(`${a} UTC`) - Date.parse(`${b} UTC`)) <= 1000;
}

/**
 * The processes of a run that still run (T16534): its child, the child's
 * process group, the processes already known as part of its tree (also when
 * their parent has ended), and every descendant of these.
 *
 * The group counts only while a member proves that it is still the run's: the
 * child, a known process, or one that started before the last heartbeat, when
 * the child was alive. An id is not given out again while the group has a
 * member, but it is once the group has ended (after a restart of the machine,
 * for one), and a stranger's group can outlive its own leader too.
 *
 * @param table - The process table now.
 * @param job - The run. A `childStart` of `null` means the caller knows that
 *   `childPid` is still its child.
 * @param known - Processes seen in the tree before.
 * @returns The rows to signal; never a pid that now belongs to another process.
 * @task T16534
 */
export function runSurvivors(
  table: readonly ProcessRow[],
  job: Pick<RunJob, 'childPid' | 'childStart' | 'heartbeatAtMs' | 'leadsGroup' | 'parentJob'>,
  known: readonly ProcessIdentity[] = [],
): ProcessRow[] {
  const isChild = (r: ProcessRow): boolean =>
    r.pid === job.childPid && (job.childStart === null || sameStart(r.start, job.childStart));
  const isKnown = (r: ProcessRow): boolean =>
    known.some((k) => k.pid === r.pid && sameStart(k.start, r.start));
  const groupIsOurs =
    leadsOwnGroup(job) &&
    !table.some((r) => r.pid === job.childPid && !isChild(r)) &&
    table.some(
      (r) =>
        r.pgid === job.childPid &&
        (isChild(r) || isKnown(r) || Date.parse(`${r.start} UTC`) <= job.heartbeatAtMs),
    );
  const found = new Set(
    table.filter((r) => isChild(r) || (groupIsOurs && r.pgid === job.childPid) || isKnown(r)),
  );
  // A Set also visits what is added while it is walked: the whole subtree.
  for (const parent of found) {
    for (const r of table) if (r.ppid === parent.pid) found.add(r);
  }
  return [...found].filter((r) => isSignalablePid(r.pid));
}

/**
 * Whether a signal to the run's child does not reach `row` (T16534): another
 * group, or any other process when the child leads no group.
 *
 * @param row - A process of the run.
 * @param job - The run.
 * @returns `true` when the process needs a signal of its own.
 * @task T16534
 */
export function outsideRunGroup(
  row: ProcessRow,
  job: Pick<RunJob, 'childPid' | 'leadsGroup' | 'parentJob'>,
): boolean {
  return (leadsOwnGroup(job) ? row.pgid : row.pid) !== job.childPid;
}

/** Signal one process (a nested job's non-detached child). Refuses pid ≤ 1. */
export function signalPid(pid: number, signal: NodeJS.Signals): boolean {
  if (!isSignalablePid(pid)) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Signal a whole process group. Never falls back to a bare pid. */
export function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
  // kill(0) is our own group and kill(-1) every process we own: never.
  if (!isSignalablePid(pid)) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Job registry
// ---------------------------------------------------------------------------

/** One running or pending `cleo run` job, as recorded machine-wide. */
export interface RunJob {
  /** Present only before admission; explains a pending sample, ledger or governor wait. */
  readonly waitingReason?: string;
  /** `<pid>-<startedAtMs>`, also the file name. */
  readonly id: string;
  /** The `cleo run` process. */
  readonly pid: number;
  /** `ps` start time of the runner, to tell a reused pid apart. */
  readonly runnerStart: string | null;
  /** The command's process group leader, once spawned. */
  readonly childPid: number | null;
  /** `ps` start time of the child, checked before any orphan signal. */
  readonly childStart: string | null;
  readonly class: ResourceClass;
  /** Redacted, truncated command line. Never the environment. */
  readonly command: string;
  readonly cwd: string;
  readonly startedAtMs: number;
  /** The CLEO or agent session that asked, when known. */
  readonly sessionId: string | null;
  /** When the job was paused under pressure, else `null`. */
  readonly pausedAtMs: number | null;
  /** Whether the job may be paused ({@link isPausable}). */
  readonly pausable: boolean;
  /** Refreshed by the runner on every poll. */
  readonly heartbeatAtMs: number;
  /**
   * The enclosing job when this run is nested in another `cleo run` (its
   * runner lives in that job's process group), else null. Absent in records
   * from older builds.
   */
  readonly parentJob?: string | null;
  /** Whether this job holds a slot of its own (a same-class nested run does not). */
  readonly holdsSlot?: boolean;
  /**
   * Whether the child leads its own process group (spawned detached). False
   * for a nested run and for a `--passthrough` run in a terminal's foreground
   * group: those are signalled by pid, never by group. Absent in records from
   * older builds, where only a nested run (`parentJob`) shares a group.
   */
  readonly leadsGroup?: boolean;
  /** Resident memory of the child's process tree at the last sample (T13563). */
  readonly measuredRssBytes?: number;
  /** CPU time the child's process tree has used, at the last sample (T13563). */
  readonly cpuMs?: number;
  /** Since when the tree has used no CPU, else null (T13563). */
  readonly idleSinceMs?: number | null;
  /** When the run passed its class's maximum wall time, else null (T13563). */
  readonly overdueAtMs?: number | null;
  /** When the run was flagged hung (idle past the window), else null (T13563). */
  readonly hungAtMs?: number | null;
  /**
   * The last signal this runner forwarded to its child's whole process group,
   * and when (T13002). A nested runner in that group got the same delivery, so
   * it does not forward it to its own child a second time.
   */
  readonly forwardedSignal?: { readonly signal: NodeJS.Signals; readonly atMs: number };
  /**
   * Started with `cleo run --detach` (or `CLEO_RUN_DETACHED=1`): meant to
   * outlive the process that started it, so its parent's exit does not stop
   * it (T14080).
   */
  readonly detached?: boolean;
  /**
   * Set once the run is being stopped (T16534): since when, and the processes
   * of its tree at the last look, so that whoever finishes the stop (this
   * runner, or the next reap when it was killed) also finds those whose parent
   * has ended.
   */
  readonly stopping?: { readonly atMs: number; readonly processes: readonly ProcessIdentity[] };
}

/**
 * Whether a record's child leads its own process group (see
 * {@link RunJob.leadsGroup}). Only a boolean is decisive: a missing or
 * corrupt value (`"false"`, `1`) falls back to `parentJob`, so a truthy
 * non-boolean never sends a group signal to a child that leads no group.
 */
function leadsOwnGroup(job: Pick<RunJob, 'leadsGroup' | 'parentJob'>): boolean {
  if (typeof job.leadsGroup === 'boolean') return job.leadsGroup;
  return typeof job.parentJob !== 'string';
}

/** A record whose heartbeat is older than this is checked for a dead runner. */
export const JOB_STALE_MS = 60_000;

/** Registry directory: `<cleoHome>/run/jobs`. */
export function runJobsDir(cleoHome: string = getCleoHome()): string {
  return join(cleoHome, 'run', 'jobs');
}

function writeAtomic(dir: string, name: string, value: unknown): void {
  try {
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${name}.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(value)}\n`);
    renameSync(tmp, join(dir, name));
  } catch {
    // Best effort: a registry failure must never block work.
  }
}

/** Overwrite a job record atomically. Never throws. */
export function writeRunJob(job: RunJob, dir: string = runJobsDir()): void {
  writeAtomic(dir, `${job.id}.json`, job);
}

/** Remove a job record. Never throws. */
export function removeRunJob(id: string, dir: string = runJobsDir()): void {
  removeRecord(join(dir, `${id}.json`));
}

/** Injectable process probes for {@link listRunJobs} (tests). */
export interface RegistryProbes {
  readonly alive: (pid: number) => boolean;
  readonly start: ProcessStartFn;
  /** Signal a process group (a detached job's child leads its own). */
  readonly signal: (pid: number, signal: NodeJS.Signals) => boolean;
  /** Signal one process (a nested job's child, which leads no group). */
  readonly signalPid: (pid: number, signal: NodeJS.Signals) => boolean;
  /** The process table, or `null` when it could not be read (T16534). */
  readonly table: () => readonly ProcessRow[] | null;
  readonly now: () => number;
}

const DEFAULT_PROBES: RegistryProbes = {
  alive: pidAlive,
  start: processStart,
  signal: signalGroup,
  signalPid,
  table: processTable,
  now: Date.now,
};

/** What a record says about its runner, from probes that may fail. */
export type RunnerState = 'live' | 'dead' | 'unknown';

/**
 * The runner of a record: `dead` when its pid is free, or (only once the
 * heartbeat is stale, keeping `ps` off the hot path) when the pid now belongs
 * to a different process. A failed `ps` is `unknown`, never `dead`: under the
 * very overload this governor exists for, `ps` times out or cannot fork, and
 * acting on that would signal live jobs (#1777 round 3, H-1).
 */
export function runnerState(job: RunJob, probes: RegistryProbes): RunnerState {
  if (!probes.alive(job.pid)) return 'dead';
  if (!heartbeatStale(job.heartbeatAtMs, probes.now())) return 'live';
  const start = probes.start(job.pid);
  if (start === null) return 'unknown';
  if (job.runnerStart !== null && !sameStart(start, job.runnerStart)) return 'dead';
  return 'live';
}

/** A heartbeat older than the window, or implausibly far in the future. */
function heartbeatStale(at: number, now: number): boolean {
  return now - at > JOB_STALE_MS || at - now > JOB_STALE_MS;
}

/**
 * Resume and stop a dead runner's detached child group, which keeps running
 * and may sit SIGSTOPped forever.
 *
 * - The child pid is held by a process: signal only when its start time
 *   matches the record (never a reused pid); when `ps` fails, `retry` later.
 * - No process holds the pid: the leader is gone, but its workers may still
 *   be stopped in the group. It is signalled only when a member proves that the
 *   group is still ours ({@link runSurvivors}, T16534).
 *
 * What still runs after the SIGTERM keeps the record, and a reap after
 * {@link STOP_GRACE_MS} sends it SIGKILL (T16534): a busy worker never handles
 * SIGTERM.
 *
 * @returns `null` when the record may be removed, else the record to keep.
 */
function recoverOrphan(job: RunJob, probes: RegistryProbes): RunJob | null {
  if (!isSignalablePid(job.childPid) || job.childStart === null) return null;
  if (job.stopping !== undefined) {
    const table = probes.table();
    if (table === null) return job;
    const processes = runSurvivors(table, job, job.stopping.processes);
    if (probes.now() - job.stopping.atMs >= STOP_GRACE_MS) {
      for (const p of processes) probes.signalPid(p.pid, 'SIGKILL');
    }
    return processes.length === 0 ? null : { ...job, stopping: { ...job.stopping, processes } };
  }
  // A nested or foreground job's child leads no group: signal the process
  // itself, and only while it is provably the same process (T13001).
  const byPid = !leadsOwnGroup(job);
  const childAlive = probes.alive(job.childPid);
  if (childAlive) {
    const start = probes.start(job.childPid);
    if (start === null) return job;
    if (!sameStart(start, job.childStart)) return null;
  } else if (byPid) {
    return null;
  }
  const table = probes.table();
  const processes = table === null ? [] : runSurvivors(table, job);
  if (!childAlive) {
    if (table === null) return job;
    if (processes.length === 0) return null;
  }
  const signal = byPid ? probes.signalPid : probes.signal;
  signal(job.childPid, 'SIGCONT');
  signal(job.childPid, 'SIGTERM');
  for (const p of processes.filter((r) => outsideRunGroup(r, job))) {
    probes.signalPid(p.pid, 'SIGCONT');
    probes.signalPid(p.pid, 'SIGTERM');
  }
  if (table !== null && processes.length === 0) return null;
  return { ...job, stopping: { atMs: probes.now(), processes } };
}

function isJob(v: unknown): v is RunJob {
  const j = v as Partial<RunJob> | null;
  return (
    typeof j === 'object' &&
    j !== null &&
    typeof j.id === 'string' &&
    (j.waitingReason === undefined ||
      (typeof j.waitingReason === 'string' && j.waitingReason.length > 0)) &&
    isSignalablePid(j.pid) &&
    (j.childPid === null || j.childPid === undefined || isSignalablePid(j.childPid)) &&
    typeof j.startedAtMs === 'number' &&
    typeof j.heartbeatAtMs === 'number'
  );
}

/** Parsed records; `null` for an unreadable file. */
function readRecords(dir: string, strict = false): Array<{ path: string; job: RunJob | null }> {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.'));
  } catch (error) {
    if (strict && !(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
    return [];
  }
  return names.map((name) => {
    const path = join(dir, name);
    try {
      const v: unknown = JSON.parse(readFileSync(path, 'utf-8'));
      return { path, job: isJob(v) ? v : null };
    } catch {
      return { path, job: null };
    }
  });
}

/**
 * Include pre-admission waiters and stale records in passive recovery.
 * Keep unreadable input distinct from a confirmed empty directory.
 * @internal
 */
export function readRecoveryRuns(dir: string = runJobsDir()) {
  const rows = readRecords(dir, true);
  return {
    jobs: rows.flatMap(({ job }) => (job ? [job] : [])),
    incomplete: rows.some(({ job }) => !job),
  };
}

/**
 * Live jobs, oldest first. A pure read: it never signals or deletes (reaping
 * is {@link reapOrphans}). Records whose runner is dead, unknown, or alive
 * with a stale heartbeat (a suspended machine) are left out.
 */
export function listRunJobs(
  dir: string = runJobsDir(),
  probes: Partial<RegistryProbes> = {},
): RunJob[] {
  const p: RegistryProbes = { ...DEFAULT_PROBES, ...probes };
  const jobs: RunJob[] = [];
  for (const { job } of readRecords(dir)) {
    if (!job || heartbeatStale(job.heartbeatAtMs, p.now())) continue;
    // T14208: a record an older CLEO wrote is shown redacted.
    if (runnerState(job, p) === 'live')
      jobs.push({ ...job, command: redactCommandLine(job.command) });
  }
  return jobs.sort((a, b) => a.startedAtMs - b.startedAtMs || a.pid - b.pid);
}

/**
 * Include pre-admission runs in the diagnostic ledger view without reserving
 * memory or changing governor-slot admission. A run already in the ledger is
 * shown once, with its pending reason attached only while it waits.
 *
 * @param entries - Actual budget entries.
 * @param jobs - Live run records, including pending resource samples and governor waits.
 * @returns Diagnostic entries for `doctor tool-locks`.
 * @remarks These entries are a read-only view; governor waiters never reserve ledger memory.
 * @example
 * ```ts
 * runAdmissionEntries([], listRunJobs()); // Pending runs, even before a budget entry exists.
 * ```
 */
export function runAdmissionEntries(
  entries: readonly LedgerEntry[],
  jobs: readonly RunJob[],
): LedgerEntry[] {
  const waiting = jobs.filter((j) => j.waitingReason !== undefined);
  return [
    ...entries.map((e) => {
      const reason = waiting.find((j) => j.pid === e.pid)?.waitingReason;
      return e.state === 'waiting' && reason !== undefined ? { ...e, waitingReason: reason } : e;
    }),
    ...waiting
      .filter((j) => !entries.some((e) => e.pid === j.pid))
      .map(
        (j): LedgerEntry => ({
          id: j.id,
          nonce: '',
          pid: j.pid,
          host: hostname(),
          startedAt: j.runnerStart,
          label: `run:${j.class}`,
          command: j.command,
          cwd: j.cwd,
          footprintBytes: 0,
          state: 'waiting',
          enqueuedAtMs: j.startedAtMs,
          admittedAtMs: null,
          heartbeatAtMs: j.heartbeatAtMs,
          toolGroups: [],
          waitingReason: j.waitingReason,
        }),
      ),
  ];
}

/**
 * Remove a registry or queue file. Best effort: a read-only CLEO home must
 * never turn a reap or a queue read into a thrown error (#1777 R8-2).
 */
function removeRecord(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Reap the records of dead runners: resume and stop their orphaned child
 * groups ({@link recoverOrphan}) and delete the record, unless the child's
 * identity could not be read or a process of the run still lives (kept for the
 * next reap). Records whose runner
 * is `unknown` are never touched. Unreadable files older than the stale
 * window are removed.
 *
 * @returns how many records were removed.
 */
export function reapOrphans(
  dir: string = runJobsDir(),
  probes: Partial<RegistryProbes> = {},
): number {
  const p: RegistryProbes = { ...DEFAULT_PROBES, ...probes };
  let removed = 0;
  for (const { path, job } of readRecords(dir)) {
    if (!job) {
      try {
        if (p.now() - statSync(path).mtimeMs > JOB_STALE_MS && removeRecord(path)) removed++;
      } catch {
        // Gone already.
      }
      continue;
    }
    if (runnerState(job, p) !== 'dead') continue;
    const kept = recoverOrphan(job, p);
    if (kept === null) {
      if (removeRecord(path)) removed++;
    } else if (kept !== job) {
      writeRunJob(kept, dir);
    }
  }
  return removed;
}

/** The process group a pid belongs to, from one `ps` exec; null when unknown. */
export function processGroupOf(pid: number): number | null {
  try {
    const out = execFileSync(
      '/bin/ps',
      ['-o', 'pgid=', '-p', String(pid)],
      boundedExecOptions({
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: PS_ENV,
      }),
    ).trim();
    const n = Number.parseInt(out, 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * The process groups of several pids from ONE `ps` exec (T13965); a pid that
 * is gone or unreadable is absent from the map.
 *
 * Linux `ps` exits non-zero for a gone pid but still prints the others. macOS
 * `ps` prints nothing at all when any pid is out of range ("process id too
 * large"), so a failed exec that printed nothing falls back to one `ps` per
 * pid ({@link processGroupOf}).
 *
 * @param pids - The pids to look up.
 * @returns pid → process group.
 */
export function processGroupsOf(pids: readonly number[]): Map<number, number> {
  const groups = new Map<number, number>();
  if (pids.length === 0) return groups;
  let out = '';
  try {
    out = execFileSync(
      '/bin/ps',
      ['-o', 'pid=,pgid=', '-p', pids.join(',')],
      boundedExecOptions({
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: PS_ENV,
      }),
    );
  } catch (err) {
    // Linux ps exits non-zero when any pid is gone, but still prints the others.
    const stdout = err instanceof Error && 'stdout' in err ? err.stdout : undefined;
    out = typeof stdout === 'string' ? stdout : '';
    if (out.trim() === '' && pids.length > 1) {
      for (const pid of pids) {
        const pgid = processGroupOf(pid);
        if (pgid !== null) groups.set(pid, pgid);
      }
      return groups;
    }
  }
  for (const line of out.split('\n')) {
    const [pid, pgid] = line
      .trim()
      .split(/\s+/)
      .map((w) => Number.parseInt(w, 10));
    if (pid !== undefined && pgid !== undefined && pgid > 0) groups.set(pid, pgid);
  }
  return groups;
}

/** CPU time and resident memory of a process and every descendant (T13563). */
export interface ProcessTreeUsage {
  /** Summed CPU time (user + system), ms. */
  readonly cpuMs: number;
  /** Summed resident set size, bytes. */
  readonly rssBytes: number;
  /** Processes in the tree. */
  readonly processes: number;
  /**
   * The tree's command lines, when the table carried them (T13972: whether a
   * git hook is running in it).
   */
  readonly commands?: readonly string[];
}

/**
 * A `ps` `time` value (`[[DD-]HH:]MM:SS[.ff]`, as macOS and procps print it)
 * in ms, or NaN when malformed.
 *
 * @param value - The column text.
 * @returns Milliseconds.
 */
export function parsePsTime(value: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!m) return Number.NaN;
  const [, days = '0', hours = '0', minutes = '0', seconds = '0'] = m;
  return (
    ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60_000 +
    Math.round(Number(seconds) * 1000)
  );
}

/**
 * The usage of `rootPid`'s tree from a `ps -A -o pid=,ppid=,time=,rss=[,command=]`
 * table (rss in KiB); null when the root is not in it.
 *
 * @param table - The `ps` output.
 * @param rootPid - The tree's root.
 * @returns The summed usage.
 */
export function treeUsageFromTable(table: string, rootPid: number): ProcessTreeUsage | null {
  const rows = new Map<number, { ppid: number; cpuMs: number; rssKiB: number; command: string }>();
  for (const line of table.split('\n')) {
    const [pid, ppid, time, rss, ...command] = line.trim().split(/\s+/);
    const row = {
      ppid: Number(ppid),
      cpuMs: parsePsTime(time ?? ''),
      rssKiB: Number(rss),
      command: command.join(' '),
    };
    if (Number.isInteger(Number(pid)) && Number.isFinite(row.cpuMs) && Number.isFinite(row.rssKiB))
      rows.set(Number(pid), row);
  }
  if (!rows.has(rootPid)) return null;
  const children = new Map<number, number[]>();
  for (const [pid, r] of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), pid]);
  let cpuMs = 0;
  let rssKiB = 0;
  let processes = 0;
  const commands: string[] = [];
  const seen = new Set<number>();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const r = rows.get(pid);
    if (!r) continue;
    cpuMs += r.cpuMs;
    rssKiB += r.rssKiB;
    processes++;
    if (r.command !== '') commands.push(r.command);
    stack.push(...(children.get(pid) ?? []));
  }
  const named = commands.length > 0 ? { commands } : {};
  return { cpuMs, rssBytes: rssKiB * 1024, processes, ...named };
}

/**
 * The usage of `rootPid`'s process tree from ONE `ps` of the table; null when
 * `ps` fails or the root is gone.
 *
 * @param rootPid - The run's child.
 * @param withCommands - Also read every command line (T13972: a measured git
 *   hook). The table is then much larger, so it is read only when asked.
 * @returns The summed usage.
 */
export function processTreeUsage(rootPid: number, withCommands = false): ProcessTreeUsage | null {
  try {
    const columns = withCommands ? 'pid=,ppid=,time=,rss=,command=' : 'pid=,ppid=,time=,rss=';
    const out = execFileSync(
      '/bin/ps',
      ['-A', '-o', columns],
      boundedExecOptions({
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: PS_ENV,
        maxBuffer: 32 * 1024 * 1024,
      }),
    );
    return treeUsageFromTable(out, rootPid);
  } catch {
    return null;
  }
}

/** Default maximum wall time of an admitted run, per class (T13563). */
export const RUN_MAX_WALL_MS: Readonly<Partial<Record<ResourceClass, number>>> = {
  light: 10 * 60_000,
  'test-run': 60 * 60_000,
  'scoped-build': 30 * 60_000,
  'full-build': 60 * 60_000,
  'db-heavy': 60 * 60_000,
};

/** Default window of zero CPU after which an admitted run is flagged hung (T13563). */
export const RUN_IDLE_WINDOW_MS = 10 * 60_000;

/** The watchdog limits of a run (T13563). */
export interface RunWatchLimits {
  /** Maximum wall time, unpaused; null when the class has none. */
  readonly maxWallMs: number | null;
  /** Zero-CPU window before a run is flagged hung. */
  readonly idleWindowMs: number;
}

/**
 * The watchdog limits for `cls`: the defaults, overridden for every class by
 * `CLEO_RUN_MAX_WALL_MIN` and `CLEO_RUN_IDLE_MIN` (positive minutes).
 *
 * @param cls - The run's class.
 * @param env - Where the overrides are read. @defaultValue process.env
 * @returns The limits.
 */
export function runWatchLimits(
  cls: ResourceClass,
  env: NodeJS.ProcessEnv = process.env,
): RunWatchLimits {
  const minutes = (v: string | undefined): number | null => {
    const n = Number(v);
    return v !== undefined && Number.isFinite(n) && n > 0 ? n * 60_000 : null;
  };
  return {
    maxWallMs: minutes(env.CLEO_RUN_MAX_WALL_MIN) ?? RUN_MAX_WALL_MS[cls] ?? null,
    idleWindowMs: minutes(env.CLEO_RUN_IDLE_MIN) ?? RUN_IDLE_WINDOW_MS,
  };
}

/** What the watchdog knows between samples (T13563). */
export interface RunWatchState {
  readonly lastCpuMs: number | null;
  readonly idleSinceMs: number | null;
  readonly overdueAtMs: number | null;
  readonly hungAtMs: number | null;
}

/** The watchdog's starting state. */
export const RUN_WATCH_START: RunWatchState = {
  lastCpuMs: null,
  idleSinceMs: null,
  overdueAtMs: null,
  hungAtMs: null,
};

/** A watchdog transition to report once. */
export type RunWatchEvent = 'overdue' | 'hung' | 'active-again';

/**
 * One watchdog step. Overdue: the unpaused run time passed the class's
 * maximum (reported once). Hung: the tree used no CPU for the idle window
 * (reported once per hang; `active-again` when it moves again). A paused run
 * is never idle: SIGSTOP stops its CPU on purpose. Nothing here stops a run.
 *
 * @param prev - The state after the previous step.
 * @param at - This step's clock, run times, pause state and tree usage (null: unmeasured).
 * @param limits - The run's limits.
 * @returns The next state and the transitions to report.
 */
export function watchRun(
  prev: RunWatchState,
  at: {
    readonly nowMs: number;
    readonly startedAtMs: number;
    readonly pausedTotalMs: number;
    readonly paused: boolean;
    readonly usage: ProcessTreeUsage | null;
  },
  limits: RunWatchLimits,
): { readonly next: RunWatchState; readonly events: RunWatchEvent[] } {
  const events: RunWatchEvent[] = [];
  let { lastCpuMs, idleSinceMs, overdueAtMs, hungAtMs } = prev;
  const ranMs = at.nowMs - at.startedAtMs - at.pausedTotalMs;
  if (overdueAtMs === null && limits.maxWallMs !== null && ranMs > limits.maxWallMs) {
    overdueAtMs = at.nowMs;
    events.push('overdue');
  }
  if (at.paused) {
    idleSinceMs = null;
  } else if (at.usage !== null) {
    // Under a second of CPU between samples counts as idle (ps rounds to whole seconds on Linux).
    // A falling sum means a worker exited (the tree's CPU counts live processes only):
    // that is activity, and it resets the baseline, or every smaller later worker
    // would read as idle until it beat the old peak (T13679).
    const moved =
      lastCpuMs === null || at.usage.cpuMs < lastCpuMs || at.usage.cpuMs - lastCpuMs >= 1000;
    if (moved) {
      idleSinceMs = null;
      if (hungAtMs !== null) {
        hungAtMs = null;
        events.push('active-again');
      }
    } else {
      idleSinceMs ??= at.nowMs;
      if (hungAtMs === null && at.nowMs - idleSinceMs >= limits.idleWindowMs) {
        hungAtMs = at.nowMs;
        events.push('hung');
      }
    }
    if (moved) lastCpuMs = at.usage.cpuMs;
  }
  return { next: { lastCpuMs, idleSinceMs, overdueAtMs, hungAtMs }, events };
}

/** Ancestry walks stop after this many parents (a cycle or a runaway table). */
const MAX_ANCESTRY = 64;

/**
 * The ancestors of a pid, nearest first, from ONE `ps` of the process table
 * (pid 1 and below excluded); null when `ps` fails.
 */
export function processAncestors(pid: number): number[] | null {
  let out: string;
  try {
    out = execFileSync(
      '/bin/ps',
      ['-A', '-o', 'pid=,ppid='],
      boundedExecOptions({
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: PS_ENV,
      }),
    );
  } catch {
    return null;
  }
  const parent = new Map<number, number>();
  for (const line of out.split('\n')) {
    const [child, ppid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(child) && Number.isInteger(ppid))
      parent.set(child as number, ppid as number);
  }
  const chain: number[] = [];
  let at = parent.get(pid);
  while (at !== undefined && isSignalablePid(at) && chain.length < MAX_ANCESTRY) {
    if (chain.includes(at)) break;
    chain.push(at);
    at = parent.get(at);
  }
  return chain;
}

/**
 * The running `cleo run` job whose process tree `pid` belongs to, or null.
 *
 * A governed child is normally spawned detached, so it leads its own session
 * and process group (pgid = its pid). A process whose group id equals a live
 * job's `childPid`, with the leader's start time matching the record, runs
 * inside that job. This cannot be forged from outside: a session leader's
 * group can only be joined by processes in its own session, and the
 * start-time check rules out a reused pid.
 *
 * When the group says nothing, ancestry decides: `pid` descends from the
 * child of a live job that leads no group (a `--passthrough` run in a
 * terminal's foreground group, OR a nested run). Ancestry can't be forged
 * either (the kernel sets the parent; an orphan is reparented away from the
 * job). It costs one `ps` of the process table, read only while at least one
 * live job, foreground or nested, leads no group.
 *
 * Any failure to read `ps` returns null (normal admission).
 */
export function parentRunJob(input: {
  readonly pid: number;
  /** Only a parent holding THIS class passes a nested run through (#1777 round 4, MED-1). */
  readonly cls?: ResourceClass;
  readonly jobsDir?: string;
  readonly probes?: Partial<RegistryProbes>;
  readonly groupOf?: (pid: number) => number | null;
  readonly ancestorsOf?: (pid: number) => readonly number[] | null;
}): RunJob | null {
  const p: RegistryProbes = { ...DEFAULT_PROBES, ...input.probes };
  const pgid = (input.groupOf ?? processGroupOf)(input.pid);
  if (pgid !== null && !isSignalablePid(pgid)) return null;
  const jobs = listRunJobs(input.jobsDir ?? runJobsDir(), p).filter(
    (j) => input.cls === undefined || j.class === input.cls,
  );
  /** The job whose child is `leader`, while that pid is provably its child. */
  const childOf = (candidates: readonly RunJob[], leader: number): RunJob | null => {
    const job = candidates.find((j) => j.childPid === leader);
    if (!job || job.childStart === null) return null;
    return p.start(leader) === job.childStart ? job : null;
  };
  // pgid === pid is fine: `cleo run -- cleo run -- …` makes the inner runner
  // the outer job's child and its group leader, and it is nested.
  const byGroup = pgid === null ? null : childOf(jobs, pgid);
  if (byGroup) return byGroup;
  const groupless = jobs.filter((j) => !leadsOwnGroup(j));
  if (groupless.length === 0) return null;
  for (const ancestor of (input.ancestorsOf ?? processAncestors)(input.pid) ?? []) {
    const job = childOf(groupless, ancestor);
    if (job) return job;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Pause policy
// ---------------------------------------------------------------------------

/**
 * A paused job resumes after this long even under pressure (no starvation).
 *
 * Kept below the slot-lock steal threshold: a pause freezes every process in
 * the job's group, including any slot holder nested in it (a `cleo run`
 * runner, or an in-process governor grant such as exodus-on-open or verify),
 * whose lock then stops refreshing. A lock refreshes every
 * `SLOT_LOCK_UPDATE_MS` (15 s) and is stolen once older than
 * `SLOT_LOCK_STALE_MS` (10 min), so a holder frozen for less than 9 min 45 s
 * keeps its slot (#1777 round 6, R6-1).
 */
export const MAX_PAUSE_MS = 9 * 60_000;

/** After a cap resume, the job runs at least this long before it can pause again. */
export const CAP_RUN_WINDOW_MS = 5 * 60_000;

/** Why {@link decidePause} decided what it did. */
export type PauseReason =
  | 'below-backoff'
  | 'not-pausable'
  | 'nested-slot'
  | 'oldest'
  | 'cap'
  | 'run-window'
  | 'younger';

/**
 * Should this job run or pause right now?
 *
 * - Below `backoff`, or a job that may not be paused: run.
 * - A job with a live nested run that holds its own slot: run
 *   (`'nested-slot'`), so that run's slot lock never goes stale while frozen.
 * - At `backoff`: the oldest live job keeps running so the machine always
 *   makes progress; every younger pausable job pauses. Pausing frees CPU at
 *   once and stops memory growth; nothing is killed and no work is lost.
 * - A job paused for {@link MAX_PAUSE_MS} resumes (`'cap'`) and then runs for
 *   at least {@link CAP_RUN_WINDOW_MS} (`'run-window'`) before it can pause
 *   again, so a long backoff alternates jobs instead of starving them.
 *
 * @example
 * ```ts
 * decidePause({ state: 'backoff', self, jobs: [old, self], nowMs }).decision; // 'pause'
 * decidePause({ state: 'hold', self, jobs: [old, self], nowMs }).decision;    // 'run'
 * ```
 */
export function decidePause(input: {
  readonly state: PressureState;
  readonly self: Pick<RunJob, 'id' | 'pausable'>;
  readonly jobs: readonly Pick<RunJob, 'id' | 'parentJob' | 'holdsSlot'>[];
  readonly nowMs: number;
  readonly pausedAtMs?: number | null;
  readonly capResumedAtMs?: number | null;
  readonly maxPauseMs?: number;
  readonly runWindowMs?: number;
}): { decision: 'run' | 'pause'; reason: PauseReason } {
  if (!input.self.pausable) return { decision: 'run', reason: 'not-pausable' };
  // A nested run holding its own slot lives in this job's group: a SIGSTOP
  // would freeze its runner, whose slot lock then goes stale and is taken
  // while its child still runs (#1777 round 5, N1). Never pause over it.
  if (input.jobs.some((j) => j.parentJob === input.self.id && j.holdsSlot === true)) {
    return { decision: 'run', reason: 'nested-slot' };
  }
  if (input.state !== 'backoff') return { decision: 'run', reason: 'below-backoff' };
  const capAt = input.capResumedAtMs ?? null;
  if (capAt !== null && input.nowMs - capAt < (input.runWindowMs ?? CAP_RUN_WINDOW_MS)) {
    return { decision: 'run', reason: 'run-window' };
  }
  const paused = input.pausedAtMs ?? null;
  if (paused !== null && input.nowMs - paused >= (input.maxPauseMs ?? MAX_PAUSE_MS)) {
    return { decision: 'run', reason: 'cap' };
  }
  const oldest = input.jobs[0];
  if (!oldest || oldest.id === input.self.id) return { decision: 'run', reason: 'oldest' };
  return { decision: 'pause', reason: 'younger' };
}

// ---------------------------------------------------------------------------
// Soft-stop envelope (T12980)
// ---------------------------------------------------------------------------

/** One way forward offered with a deferral. Matches the LAFS `alternatives` shape. */
export interface RunAlternative {
  readonly action: string;
  readonly command: string;
}

/** One entry of `running[]`: a `cleo run` job or a `cleo verify` tool slot. */
export interface RunningEntry {
  readonly source: 'run' | 'verify';
  readonly class: string;
  readonly command: string;
  readonly cwd: string | null;
  readonly startedAtMs: number;
  readonly sessionId: string | null;
  readonly pausedAtMs: number | null;
  /** How much of the project it covers (`full` = a whole-suite run), when known (T13132). */
  readonly scope?: AdmissionScope;
  /** The CLEO task it is evidence for, when known (T13132). */
  readonly task?: string;
  /** Bytes of the machine budget it holds, when admitted through the ledger (T13132). */
  readonly footprintBytes?: number;
}

/** `error.details` of an `E_RESOURCE_DEFERRED` from `cleo run`. */
export interface RunDeferralDetails {
  readonly class: ResourceClass;
  readonly reason: string;
  readonly retryAfterMs: number;
  /** Position in the admission queue when it timed out under `--wait`. */
  readonly queuePosition: number | null;
  readonly pressure: {
    readonly state: PressureState;
    /** Memory-scale score (see `pressureScore`). */
    readonly score: number;
    readonly reason: string;
    readonly memAvailableBytes: number | null;
  };
  /**
   * The memory gate's readings when the job was refused for memory pressure
   * (T13127), else `null`.
   */
  readonly memoryPressure: MemoryPressureReading | null;
  /** Live `cleo run` jobs and the ledger's other admitted runs, oldest first. */
  readonly running: readonly RunningEntry[];
}

/**
 * Merge live `cleo run` jobs and the admission ledger's other admitted runs
 * (evidence runs, probes) into one oldest-first list. A `cleo run` job's own
 * ledger entry is represented by its job record, which knows its session and
 * pause state.
 */
export function runningEntries(
  jobs: readonly RunJob[],
  ledger: readonly Pick<
    LedgerEntry,
    | 'label'
    | 'pid'
    | 'command'
    | 'cwd'
    | 'state'
    | 'admittedAtMs'
    | 'enqueuedAtMs'
    | 'footprintBytes'
    | 'scope'
    | 'task'
  >[],
): RunningEntry[] {
  const jobPids = new Set(jobs.map((j) => j.pid));
  const admittedByPid = new Map(
    ledger.filter((e) => e.state === 'admitted').map((e) => [e.pid, e] as const),
  );
  const ledgerFacts = (
    e: (typeof ledger)[number] | undefined,
  ): Pick<RunningEntry, 'scope' | 'task' | 'footprintBytes'> =>
    e === undefined
      ? {}
      : {
          footprintBytes: e.footprintBytes,
          ...(e.scope !== undefined ? { scope: e.scope } : {}),
          ...(e.task !== undefined ? { task: e.task } : {}),
        };
  const entries: RunningEntry[] = [
    ...jobs
      .filter((j) => j.waitingReason === undefined)
      .map((j) => ({
        source: 'run' as const,
        class: j.class,
        command: j.command,
        cwd: j.cwd,
        startedAtMs: j.startedAtMs,
        sessionId: j.sessionId,
        pausedAtMs: j.pausedAtMs,
        ...ledgerFacts(admittedByPid.get(j.pid)),
      })),
    ...ledger
      .filter((e) => e.state === 'admitted' && !jobPids.has(e.pid))
      .map((e) => ({
        source: e.label.startsWith('run:') ? ('run' as const) : ('verify' as const),
        class: e.label,
        command: e.command,
        cwd: e.cwd,
        startedAtMs: e.admittedAtMs ?? e.enqueuedAtMs,
        sessionId: null,
        pausedAtMs: null,
        ...ledgerFacts(e),
      })),
  ];
  return entries.sort((a, b) => a.startedAtMs - b.startedAtMs);
}

/**
 * Build the deferral details plus the ways forward. The alternatives are
 * concrete commands, ordered by how little they cost the machine.
 */
export function buildRunDeferral(input: {
  readonly cls: ResourceClass;
  readonly argv: readonly string[];
  readonly reason: string;
  readonly retryAfterMs: number;
  readonly queuePosition?: number | null;
  readonly pressure: RunDeferralDetails['pressure'];
  readonly running: readonly RunningEntry[];
  /** Set when the refusal was the memory gate's (T13127). */
  readonly memoryPressure?: MemoryPressureReading | null;
}): { details: RunDeferralDetails; alternatives: RunAlternative[]; fix: string } {
  const cmd = input.argv.map(shellQuote).join(' ');
  const alternatives: RunAlternative[] = [];
  if (input.cls === 'test-run') {
    alternatives.push(
      {
        action: 'Use CI as test evidence instead of a local run (zero local cost)',
        command: 'cleo verify <taskId> --gate testsPassed --evidence "ci:<pr>"',
      },
      {
        action: 'Run only the test file(s) you changed',
        command: 'cleo run --class test -- npx vitest run <path/to/changed.test.ts>',
      },
    );
  } else {
    alternatives.push({
      action: 'Narrow the build to the package you changed',
      command: 'cleo run -- pnpm --filter <package> run build',
    });
  }
  alternatives.push(
    {
      action: 'Keep coding and retry later; nothing was started',
      command: `cleo run -- ${cmd}`,
    },
    {
      action: 'Wait in the FIFO queue for this class and start when admitted',
      command: `cleo run --wait --timeout 1800 -- ${cmd}`,
    },
  );
  return {
    details: {
      class: input.cls,
      reason: input.reason,
      retryAfterMs: input.retryAfterMs,
      queuePosition: input.queuePosition ?? null,
      pressure: input.pressure,
      memoryPressure: input.memoryPressure ?? null,
      running: input.running,
    },
    alternatives,
    fix: deferralFix(input.cls, input.pressure.state, input.memoryPressure ?? null),
  };
}

/** The one-line remedy for a deferral. */
function deferralFix(
  cls: ResourceClass,
  state: PressureState,
  memory: MemoryPressureReading | null,
): string {
  if (memory !== null) {
    return (
      `The machine is short of memory (${memoryPressureCause(memory)}); nothing was started. ` +
      `Heavy work starts again once memory pressure falls to ${memory.resumeAtOrBelow} or below ` +
      `(now ${memory.score}): continue other work, close memory-heavy apps, or re-run with --wait to start automatically: cleo run --wait -- <command>`
    );
  }
  return state === 'ok'
    ? `The ${cls} class is at capacity; nothing was started. Continue other work, or re-run with --wait to queue: cleo run --wait -- <command>`
    : `The machine is under pressure (${state}) and the ${cls} class is at capacity; nothing was started. Continue other work, or re-run with --wait to queue: cleo run --wait -- <command>`;
}
