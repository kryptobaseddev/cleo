/**
 * Background job registry (T14923).
 *
 * Deploy loops, cron watchers and Orca workers an agent starts outside CLEO die
 * at a reboot and leave no record, so nobody knows what to restart. A session
 * registers each such job here with the command that runs it, its purpose and
 * a restart hint; `cleo session resume` then lists the registered jobs whose
 * process is gone.
 *
 * The registry is `.cleo/background-jobs.json`: machine-local state (process
 * ids and boot times mean nothing on another machine), ignored by git through
 * `.cleo/.gitignore`'s deny-by-default rule, written atomically under a
 * cross-process lock.
 *
 * Only local processes can be verified. A reboot, exit or reused PID proves
 * the original process is gone. A matching PID alone cannot prove it is live.
 *
 * @task T14923
 */

import { execFileSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  SessionBackgroundJob,
  SessionBackgroundJobStatus,
  SessionJobInspection,
  SessionRegisteredJobs,
} from '@cleocode/contracts/operations/session.js';
import type { ResumeBoard, ResumeHarnessJobs, ResumeSummary } from '@cleocode/contracts/resume.js';
import {
  BACKGROUND_JOBS_FILE,
  boundedExecOptions,
  resolveStableDeviceIdPath,
} from '@cleocode/paths';
import { redactCommand, redactJsonText } from '@cleocode/utils';
import { CleoError } from '../errors.js';
import { atomicWriteJson } from '../store/atomic.js';
import { withLock } from '../store/lock.js';
import { hostBootMs, probePidLiveness } from '../store/pid-alive.js';
import { readProcessRow } from './terminal-identity.js';

export { BACKGROUND_JOBS_FILE };

/**
 * Two boot times closer than this are the same boot: the boot time derived
 * from `Date.now() - uptime` drifts by the clock's adjustments.
 */
const SAME_BOOT_TOLERANCE_MS = 120_000;

export type { SessionBackgroundJob, SessionBackgroundJobStatus };

/** Whether a registered job still runs. */
export type BackgroundJobState = SessionBackgroundJobStatus['state'];

/** What a session supplies to register a job. */
export interface RegisterBackgroundJobInput
  extends Pick<SessionBackgroundJob, 'owner' | 'target' | 'remoteId' | 'host'> {
  /** CLI kind, validated before storage. @defaultValue `remote` with a remote ID, otherwise `background`. */
  kind?: string;
  /** The command that runs the job. */
  command: string;
  /** Why the job runs. */
  purpose: string;
  /** How to restart it after it died. */
  restartHint: string;
  /** Process id of the running job. @defaultValue Unspecified when unknown. */
  pid?: number;
  /** The registering session. */
  sessionId: string;
  /** Supervision of a server started by `cleo run --class server` (T15059). */
  server?: SessionBackgroundJob['server'];
}

/**
 * Paths a reboot or temp cleanup deletes (T14996): a harness session
 * scratchpad, `/tmp` (`/private/tmp` on macOS), the per-user temp root under
 * `/var/folders`, or `$TMPDIR`. A job whose script lives there cannot be
 * restarted from its hint after the scratchpad is gone.
 */
const NON_DURABLE_PATH =
  /\/scratchpad(?:\/|\b)|(?:^|[\s'"=:(])(?:\/private)?\/tmp\/|\/var\/folders\/|\$\{?TMPDIR\b/;

/**
 * Whether a job's command or restart hint names a session scratchpad or temp
 * directory (T14996), so its script will not survive a reboot or cleanup.
 *
 * @param job - The command and restart hint.
 * @returns `true` when either names a non-durable path.
 * @example
 * ```ts
 * isNonDurableJob({ command: 'bash /private/tmp/claude-501/s/1/scratchpad/loop.sh', restartHint: '' }); // true
 * ```
 * @task T14996
 */
export function isNonDurableJob(
  job: Pick<SessionBackgroundJob, 'command' | 'restartHint'>,
): boolean {
  return NON_DURABLE_PATH.test(job.command) || NON_DURABLE_PATH.test(job.restartHint);
}

/** Host probes, injectable for tests. */
export interface BackgroundJobProbe {
  /** Only a confirmed exit returns false. */
  isAlive(pid: number): boolean | null;
  /** Stable start identity, or null when the host cannot supply one. */
  startedAt?(pid: number): string | null;
  /** Current boot time, epoch ms, or null when the host does not say. */
  bootAtMs(): number | null;
}

/** On-disk shape of the registry. */
interface BackgroundJobsFile {
  jobs: SessionBackgroundJob[];
}

/** The real host: signal zero, stable OS start time and uptime. */
export const hostBackgroundJobProbe: BackgroundJobProbe = {
  isAlive(pid) {
    const state = probePidLiveness(pid);
    return state === 'unknown' ? null : state === 'alive';
  },
  // shortcut: ps resolves starts to seconds, use kernel timestamps for subsecond PID recycling.
  // The row read waits once longer for a slow `ps`: a busy machine must not hide a live job (T16110).
  startedAt: (pid) => readProcessRow(pid)?.entry.startedAt ?? null,
  bootAtMs: hostBootMs,
};

let machineId: string | undefined;
/**
 * A hash of this machine's own id. A host label can change during the same boot, and the
 * raw OS identifier is never exposed.
 *
 * @returns The hash, or `undefined` when the machine gives no id.
 */
export function localMachineId(): string | undefined {
  if (machineId) return machineId;
  try {
    const id =
      process.platform === 'darwin'
        ? execFileSync(
            '/usr/sbin/ioreg',
            ['-rd1', '-c', 'IOPlatformExpertDevice'],
            boundedExecOptions({
              encoding: 'utf8',
              timeout: 1000,
              stdio: ['ignore', 'pipe', 'ignore'],
            }),
          ).match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1]
        : readFileSync(
            process.platform === 'linux' ? '/etc/machine-id' : resolveStableDeviceIdPath(),
            'utf8',
          ).trim();
    if (id) machineId = hash('sha256', `cleo-background-jobs:${id}`);
  } catch {
    // A missing machine identity cannot verify a record that has one.
  }
  return machineId;
}

function isLocalHost(host: string | undefined) {
  const name = hostname().toLowerCase();
  return (
    !host ||
    [name, name.split('.')[0], 'localhost', '127.0.0.1', '::1'].includes(host.toLowerCase())
  );
}

function isLocal(job: SessionBackgroundJob) {
  if (job.kind === 'remote' || job.machineId === null) return false;
  if (job.machineId !== undefined) return job.machineId === localMachineId();
  // Pre-identity registries only captured process starts for local jobs.
  return job.pidStart !== undefined || isLocalHost(job.host);
}

function isJobKind(kind: string): kind is NonNullable<SessionBackgroundJob['kind']> {
  return kind === 'background' || kind === 'watcher' || kind === 'worker' || kind === 'remote';
}

const JOB_TARGET = /^(?:T\d+|(?:pr:? *#?|#)[1-9]\d*)$/i;

function validPid(pid: number) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function registryPath(projectRoot: string): string {
  return join(projectRoot, BACKGROUND_JOBS_FILE);
}

async function readRegistry(path: string): Promise<BackgroundJobsFile> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return { jobs: [] };
    throw err;
  }
  if (text.trim() === '') return { jobs: [] };
  const parsed = JSON.parse(text) as Partial<BackgroundJobsFile>;
  if (
    !Array.isArray(parsed.jobs) ||
    parsed.jobs.some(
      (job) =>
        !job ||
        typeof job.id !== 'string' ||
        typeof job.purpose !== 'string' ||
        typeof job.command !== 'string' ||
        typeof job.restartHint !== 'string' ||
        (job.pid !== null && !validPid(job.pid)) ||
        (job.pidStart != null && typeof job.pidStart !== 'string') ||
        (job.kind !== undefined && !isJobKind(job.kind)) ||
        (job.target !== undefined && !JOB_TARGET.test(job.target)) ||
        [job.owner, job.target, job.remoteId, job.host, job.machineId ?? undefined].some(
          (value) => value !== undefined && (typeof value !== 'string' || !value.trim()),
        ) ||
        (job.restartHold !== undefined &&
          (!job.restartHold?.id ||
            typeof job.restartHold.reason !== 'string' ||
            !job.restartHold.reason.trim())),
    )
  ) {
    // @sync-invariant none:local-only preserve unreadable local job state
    throw new CleoError(ExitCode.INVALID_INPUT, 'Invalid background job registry');
  }
  return { jobs: parsed.jobs };
}

/**
 * Register a background job for a session.
 *
 * @param projectRoot - Absolute project root.
 * @remarks A task or PR target opts the restart hint into the passive resume view.
 * @param input - Command, purpose, restart hint, session and optional tracking details.
 * @param probe - Local process and boot identity reader.
 * @returns The stored job.
 * @throws CleoError INVALID_INPUT for missing or malformed job details.
 * @example
 * ```ts
 * await registerBackgroundJob(root, watcher, hostBackgroundJobProbe);
 * ```
 * @task T14923
 */
export async function registerBackgroundJob(
  projectRoot: string,
  input: RegisterBackgroundJobInput,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): Promise<SessionBackgroundJob> {
  for (const [flag, value] of [
    ['--command', input.command],
    ['--purpose', input.purpose],
    ['--restart', input.restartHint],
  ] as const) {
    if (typeof value !== 'string' || value.trim() === '') {
      // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
      throw new CleoError(ExitCode.INVALID_INPUT, `${flag} is required`, {
        fix: 'cleo session job add --command "<cmd>" --purpose "<why>" --restart "<how>"',
      });
    }
  }
  if (input.pid !== undefined && !validPid(input.pid)) {
    // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
    throw new CleoError(ExitCode.INVALID_INPUT, '--pid must be a positive integer', {
      fix: 'cleo session job add --command "<cmd>" --purpose "<why>" --restart "<how>" --pid <n>',
    });
  }
  const kind = input.kind ?? (input.remoteId === undefined ? 'background' : 'remote');
  if (!isJobKind(kind)) {
    // @sync-invariant none:input-shape local job kind
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      '--kind must be background, watcher, worker or remote',
    );
  }
  const target = input.target?.trim();
  const tracked = [input.kind, input.owner, input.host, input.remoteId, target].some(
    (value) => value !== undefined,
  );
  if (tracked && (!target || !JOB_TARGET.test(target))) {
    // @sync-invariant none:input-shape local job target
    throw new CleoError(ExitCode.INVALID_INPUT, '--target must name a task (T123) or PR (#123)');
  }
  const owner = input.owner ?? (input.sessionId || 'unbound');
  const remoteId = input.remoteId?.trim();
  const host = input.host?.trim() ?? (kind === 'remote' ? undefined : hostname());
  if (!owner.trim() || host === '' || remoteId === '' || (kind === 'remote' && !remoteId)) {
    // @sync-invariant none:input-shape local job metadata
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      'Provide --remote-id for remote jobs. Do not pass blank --owner, --host or --remote-id.',
    );
  }
  const boot = probe.bootAtMs();
  const job: SessionBackgroundJob = {
    id: `job_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    kind,
    owner: redactJsonText(owner.trim()),
    target,
    host: host && redactJsonText(host),
    machineId: kind !== 'remote' && isLocalHost(host) ? localMachineId() : null,
    remoteId: remoteId && redactJsonText(remoteId),
    command: redactCommand(input.command.trim()),
    purpose: redactJsonText(input.purpose.trim()),
    restartHint: redactCommand(input.restartHint.trim()),
    pid: input.pid ?? null,
    sessionId: input.sessionId,
    registeredAt: new Date().toISOString(),
    bootAt: boot === null ? null : new Date(boot).toISOString(),
    ...(input.server !== undefined ? { server: input.server } : {}),
  };
  if (job.pid !== null && isLocal(job)) job.pidStart = probe.startedAt?.(job.pid) ?? null;
  const path = registryPath(projectRoot);
  await withLock(path, async () => {
    const registry = await readRegistry(path);
    registry.jobs.push(job);
    await atomicWriteJson(path, registry);
  });
  return job;
}

/**
 * Probe one job's state.
 *
 * @remarks Remote liveness stays unknown even after a local reboot.
 * @param job - A registered job.
 * @param probe - Host probe.
 * @returns The job with its state, and whether its script lives in a non-durable path (T14996).
 * @example
 * ```ts
 * const { state } = probeBackgroundJob(job, hostBackgroundJobProbe);
 * ```
 * @task T14923
 */
export function probeBackgroundJob(
  job: SessionBackgroundJob,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): SessionBackgroundJobStatus {
  const nonDurable = isNonDurableJob(job);
  const unverified = { ...job, state: 'unknown' as const, goneReason: null, nonDurable };
  if (!isLocal(job)) return unverified;
  const registeredBoot = Date.parse(job.bootAt ?? '');
  const boot = probe.bootAtMs();
  if (
    boot !== null &&
    Number.isFinite(registeredBoot) &&
    boot - registeredBoot > SAME_BOOT_TOLERANCE_MS
  ) {
    return { ...job, state: 'gone', goneReason: 'reboot', nonDurable };
  }
  // T15059: a supervised server its supervisor stopped is gone, even while the supervisor exits.
  if (job.server?.stoppedAt) return { ...job, state: 'gone', goneReason: 'exited', nonDurable };
  if (job.pid === null) return unverified;
  const alive = probe.isAlive(job.pid);
  if (alive === false) return { ...job, state: 'gone', goneReason: 'exited', nonDurable };
  if (!alive) return unverified;
  // v2026.12.19 stored no start time.
  if (!job.pidStart)
    return {
      ...unverified,
      unknownReason: `pid ${job.pid} is alive, but its start time was not recorded, so it may be another program`,
    };
  const start = probe.startedAt?.(job.pid);
  if (!start) return unverified;
  return start === job.pidStart
    ? { ...job, state: 'running', goneReason: null, nonDurable }
    : { ...job, state: 'gone', goneReason: 'pid-reused', nonDurable };
}

/**
 * List every registered job with its probed state.
 *
 * @param projectRoot - Absolute project root.
 * @param probe - Host probe; defaults to the real host.
 * @returns Registered jobs, oldest first.
 * @task T14923
 */
export async function listBackgroundJobs(
  projectRoot: string,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): Promise<SessionBackgroundJobStatus[]> {
  const { jobs } = await readRegistry(registryPath(projectRoot));
  // Old registry entries may predate command redaction.
  return jobs.map((job) =>
    probeBackgroundJob(
      {
        ...job,
        command: redactCommand(job.command),
        restartHint: redactCommand(job.restartHint),
      },
      probe,
    ),
  );
}

/**
 * List gone jobs across this project whose restart can be considered.
 * An explicit hold survives process exit, a new session and a reboot.
 *
 * @param projectRoot - Absolute project root.
 * @param probe - Host probe; defaults to the real host.
 * @returns Gone jobs, oldest first.
 * @task T14923
 */
export async function listGoneBackgroundJobs(
  projectRoot: string,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): Promise<SessionBackgroundJobStatus[]> {
  return (await listBackgroundJobs(projectRoot, probe)).filter(isRestartCandidate);
}

const jobLookup = { cli: 'cleo session job list', mcp: 'cleo_session_job_list {}' };

/** Most urgent first. */
const JOB_ORDER: readonly SessionBackgroundJobStatus['state'][] = ['gone', 'unknown', 'running'];

/** Only an explicit target opts a restart hint into the resume view. */
function harnessJobView(jobs: SessionBackgroundJobStatus[]): ResumeHarnessJobs | undefined {
  const tracked = jobs
    .filter((job) => job.target)
    .reverse()
    .sort((a, b) => JOB_ORDER.indexOf(a.state) - JOB_ORDER.indexOf(b.state));
  if (!tracked.length) return undefined;
  const items = tracked.map((job) => {
    const { id, kind, owner, target, host, remoteId, state, restartHold } = job;
    return {
      id,
      kind,
      owner,
      target,
      host,
      remoteId,
      status: state === 'running' ? ('live' as const) : state,
      needsRearm: isRestartCandidate(job),
      ...(restartHold
        ? { holdReason: redactJsonText(restartHold.reason) }
        : { rearmCommand: job.restartHint }),
    };
  });
  return { available: true, items, omitted: 0, cli: jobLookup.cli };
}

/**
 * Keep the whole rows that fit, in order, and count the rest as omitted.
 *
 * @param jobs - Every targeted registration, most important first.
 * @param budget - Ceiling for the result, in UTF-8 bytes of JSON.
 * @returns The fitted view. An unreadable registry stays marked unavailable.
 * @example
 * ```ts
 * const shown = fitHarnessJobs(all, 900);
 * ```
 */
export function fitHarnessJobs(jobs: ResumeHarnessJobs, budget: number): ResumeHarnessJobs {
  const view = { ...jobs, items: [] as ResumeHarnessJobs['items'] };
  view.omitted = jobs.omitted + jobs.items.length;
  for (const item of jobs.items) {
    view.items.push(item);
    view.omitted--;
    if (Buffer.byteLength(JSON.stringify(view)) > budget) {
      view.items.pop();
      view.omitted++;
    }
  }
  return view;
}

type JobRecovery = Pick<ResumeBoard, 'harnessJobs' | 'stoppedJobs'> &
  Pick<ResumeSummary, 'registeredJobs'>;

/**
 * Derive job state and restart eligibility from one registry snapshot.
 *
 * @remarks The shared summary excludes commands. Held jobs never suggest a restart.
 * @param projectRoot - Project with the local registry.
 * @param warnings - Receives a warning if the registry is unreadable.
 * @param harnessBudget - Bytes for the optional list of targeted jobs, omitted for briefing.
 * @param snapshot - Optional shared registry observation for a lead recovery read.
 * @returns Counts, eligible stopped jobs and the requested resume view.
 * @example
 * ```ts
 * const { harnessJobs } = await registeredJobRecovery(root, warnings, 900);
 * ```
 */
export async function registeredJobRecovery(
  projectRoot: string,
  warnings: string[],
  harnessBudget?: number,
  snapshot?: ReturnType<typeof listBackgroundJobs>,
): Promise<JobRecovery> {
  let jobs: SessionBackgroundJobStatus[];
  try {
    jobs = await (snapshot ?? listBackgroundJobs(projectRoot));
  } catch {
    warnings.push(
      'registered jobs: .cleo/background-jobs.json is unreadable. Inspect the registry before restarting any jobs.',
    );
    return {
      registeredJobs: { available: false, preview: [], truncated: true, ...jobLookup },
      harnessJobs: { available: false, items: [], omitted: 0, cli: jobLookup.cli },
      stoppedJobs: [],
    };
  }
  if (!jobs.length) return { stoppedJobs: [] };
  const counts = { held: 0, running: 0, gone: 0, unknown: 0 };
  const preview: SessionRegisteredJobs['preview'] = [];
  let truncated = false;
  const clip = (value: string) => {
    if (value.length <= 96) return value;
    truncated = true;
    return value.slice(0, 95) + '…';
  };
  // Keep held work visible even after a long history of stopped workers.
  for (const group of ['held', 'running', 'unknown', 'gone'] as const) {
    for (const job of jobs) {
      if ((job.restartHold === undefined ? job.state : 'held') !== group) continue;
      counts[group]++;
      if (preview.length < 4)
        preview.push({
          id: job.id,
          state: job.state,
          purpose: clip(job.purpose),
          ...(job.restartHold && { holdReason: clip(job.restartHold.reason) }),
        });
    }
  }
  const tracked = harnessBudget ? harnessJobView(jobs) : undefined;
  return {
    harnessJobs: tracked && harnessBudget ? fitHarnessJobs(tracked, harnessBudget) : undefined,
    registeredJobs: {
      available: true,
      counts,
      preview,
      truncated: truncated || preview.length < jobs.length,
      ...jobLookup,
    },
    stoppedJobs: jobs.filter(isRestartCandidate),
  };
}

/**
 * Decide whether a job needs manual re-arming.
 * @remarks A hold takes precedence over evidence of exit.
 * @param job - A probed registration.
 * @returns True only for an unheld job known to be gone.
 * @example
 * ```ts
 * const candidates = jobs.filter(isRestartCandidate);
 * ```
 */
export function isRestartCandidate(job: SessionBackgroundJobStatus): boolean {
  return job.state === 'gone' && job.restartHold === undefined;
}

/**
 * The fields of a job that are safe to show an agent: no launch arguments,
 * restart hint or log paths. A job on hold also names its owner and target and
 * how to lift the hold.
 *
 * @param job - A probed registration.
 * @returns The view; the registry keeps the stored values.
 * @example
 * ```ts
 * const jobs = (await listBackgroundJobs(root)).map(inspectBackgroundJob);
 * ```
 * @task T16039
 */
export function inspectBackgroundJob(job: SessionBackgroundJobStatus): SessionJobInspection {
  const { id, purpose, pid, sessionId, state, goneReason, nonDurable, restartHold } = job;
  const view = {
    ...{ id, purpose, pid, sessionId, state, goneReason, nonDurable, restartHold },
    ...(job.unknownReason && { unknownReason: job.unknownReason }),
  };
  if (restartHold === undefined) return view;
  const { kind, owner, target, host, remoteId, registeredAt } = job;
  return {
    ...view,
    kind,
    owner,
    target,
    host,
    remoteId,
    registeredAt,
    releaseCommand: `cleo session job release ${id} --hold-id ${restartHold.id}`,
  };
}

/** Persist an intentional restart hold without changing the process or its instructions. */
export async function holdBackgroundJob(projectRoot: string, id: string, reason: string) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 300) {
    // @sync-invariant none:local-only invalid restart hold metadata
    throw new CleoError(ExitCode.INVALID_INPUT, 'A hold reason of 1 to 300 characters is required');
  }
  const hold = { id: randomUUID(), reason: reason.trim(), heldAt: new Date().toISOString() };
  const updated = await updateBackgroundJob(projectRoot, id, (job) => {
    if (job.restartHold !== undefined) {
      // @sync-invariant none:local-only preserve a concurrent hold
      throw new CleoError(
        ExitCode.VERSION_CONFLICT,
        'Job already held. Inspect with cleo session job list.',
      );
    }
    return { ...job, restartHold: hold };
  });
  if (!updated) {
    // @sync-invariant none:local-only missing local registry entry
    throw new CleoError(ExitCode.NOT_FOUND, `No background job ${id}`);
  }
  return hold;
}

/** Release only the observed hold under the registry lock. Never start the job. */
export async function releaseBackgroundJob(projectRoot: string, id: string, holdId: string) {
  if (typeof holdId !== 'string' || !holdId.trim()) {
    // @sync-invariant none:local-only require the observed hold id
    throw new CleoError(ExitCode.INVALID_INPUT, 'A hold id from cleo session job list is required');
  }
  const updated = await updateBackgroundJob(projectRoot, id, (job) => {
    if (job.restartHold?.id !== holdId) {
      // @sync-invariant none:local-only reject a delayed hold release
      throw new CleoError(
        ExitCode.VERSION_CONFLICT,
        'Restart hold changed. Inspect with cleo session job list.',
      );
    }
    const { restartHold: _released, ...rest } = job;
    return rest;
  });
  if (!updated) {
    // @sync-invariant none:local-only missing local registry entry
    throw new CleoError(ExitCode.NOT_FOUND, `No background job ${id}`);
  }
  return { id, released: holdId };
}

/**
 * Rewrite one job in the registry under its lock.
 *
 * @remarks Attaching a new PID also captures its process start identity.
 * @param projectRoot - Absolute project root.
 * @param id - Job id.
 * @param change - Returns the job to store.
 * @returns The stored job, or `null` when no job has this id (it was removed).
 * @example
 * ```ts
 * await updateBackgroundJob(root, id, attachSupervisor);
 * ```
 * @task T15059
 */
export async function updateBackgroundJob(
  projectRoot: string,
  id: string,
  change: (job: SessionBackgroundJob) => SessionBackgroundJob,
): Promise<SessionBackgroundJob | null> {
  const path = registryPath(projectRoot);
  return withLock(path, async () => {
    const registry = await readRegistry(path);
    const index = registry.jobs.findIndex((j) => j.id === id);
    const current = registry.jobs[index];
    if (current === undefined) return null;
    const next = change(current);
    // A supervised server attaches its PID after registration.
    if (next.pid !== current.pid)
      next.pidStart =
        next.pid !== null && isLocal(next)
          ? (hostBackgroundJobProbe.startedAt?.(next.pid) ?? null)
          : null;
    registry.jobs[index] = next;
    await atomicWriteJson(path, registry);
    return next;
  });
}

/**
 * Remove a job from the registry (it was stopped for good, or restarted and
 * registered again).
 *
 * @param projectRoot - Absolute project root.
 * @param id - Job id.
 * @returns The removed job.
 * @throws CleoError NOT_FOUND when no job has this id.
 * @task T14923
 */
export async function removeBackgroundJob(
  projectRoot: string,
  id: string,
): Promise<SessionBackgroundJob> {
  const path = registryPath(projectRoot);
  return withLock(path, async () => {
    const registry = await readRegistry(path);
    const job = registry.jobs.find((j) => j.id === id);
    if (!job) {
      // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
      throw new CleoError(ExitCode.NOT_FOUND, `No background job ${id}`, {
        fix: 'cleo session job list',
      });
    }
    registry.jobs = registry.jobs.filter((j) => j.id !== id);
    await atomicWriteJson(path, registry);
    return job;
  });
}
