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
 * A job is gone when the machine has booted since it was registered, or when
 * its recorded process id no longer runs. A job registered without a process
 * id is reported gone only after a reboot; until then its state is `unknown`.
 *
 * @task T14923
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  SessionBackgroundJob,
  SessionBackgroundJobStatus,
  SessionRegisteredJobs,
} from '@cleocode/contracts/operations/session.js';
import { CleoError } from '../errors.js';
import { atomicWriteJson } from '../store/atomic.js';
import { withLock } from '../store/lock.js';

/** Registry file, relative to the project root. */
export const BACKGROUND_JOBS_FILE = join('.cleo', 'background-jobs.json');

/**
 * Two boot times closer than this are the same boot: the boot time derived
 * from `Date.now() - uptime` drifts by the clock's adjustments.
 */
const SAME_BOOT_TOLERANCE_MS = 120_000;

export type { SessionBackgroundJob, SessionBackgroundJobStatus };

/** Whether a registered job still runs. */
export type BackgroundJobState = SessionBackgroundJobStatus['state'];

/** What a session supplies to register a job. */
export interface RegisterBackgroundJobInput {
  /** The command that runs the job. */
  command: string;
  /** Why the job runs. */
  purpose: string;
  /** How to restart it after it died. */
  restartHint: string;
  /** Process id of the running job, if known. */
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
  /** `true` when a process with this id runs. */
  isAlive(pid: number): boolean;
  /** Current boot time, epoch ms. */
  bootAtMs(): number;
}

/** On-disk shape of the registry. */
interface BackgroundJobsFile {
  jobs: SessionBackgroundJob[];
}

/** The real host: `kill(pid, 0)` and the OS uptime. */
export const hostBackgroundJobProbe: BackgroundJobProbe = {
  isAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM: the process exists but belongs to another user.
      return err instanceof Error && 'code' in err && err.code === 'EPERM';
    }
  },
  bootAtMs() {
    return Date.now() - uptime() * 1000;
  },
};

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
 * @param input - Command, purpose, restart hint, optional pid, registering session.
 * @param probe - Host probe (boot time); defaults to the real host.
 * @returns The stored job.
 * @throws CleoError INVALID_INPUT when a field is empty or the pid is not a positive integer.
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
    if (!value || value.trim() === '') {
      // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
      throw new CleoError(ExitCode.INVALID_INPUT, `${flag} is required`, {
        fix: 'cleo session job add --command "<cmd>" --purpose "<why>" --restart "<how>"',
      });
    }
  }
  if (input.pid !== undefined && !(Number.isInteger(input.pid) && input.pid > 0)) {
    // @sync-invariant none:local-only background-jobs.json is machine-local and never replicated
    throw new CleoError(ExitCode.INVALID_INPUT, '--pid must be a positive integer', {
      fix: 'cleo session job add --command "<cmd>" --purpose "<why>" --restart "<how>" --pid <n>',
    });
  }
  const job: SessionBackgroundJob = {
    id: `job_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    command: input.command.trim(),
    purpose: input.purpose.trim(),
    restartHint: input.restartHint.trim(),
    pid: input.pid ?? null,
    sessionId: input.sessionId,
    registeredAt: new Date().toISOString(),
    bootAt: new Date(probe.bootAtMs()).toISOString(),
    ...(input.server !== undefined ? { server: input.server } : {}),
  };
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
 * @param job - A registered job.
 * @param probe - Host probe.
 * @returns The job with its state, and whether its script lives in a non-durable path (T14996).
 * @task T14923
 */
export function probeBackgroundJob(
  job: SessionBackgroundJob,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): SessionBackgroundJobStatus {
  const nonDurable = isNonDurableJob(job);
  const registeredBoot = Date.parse(job.bootAt);
  if (
    Number.isFinite(registeredBoot) &&
    probe.bootAtMs() - registeredBoot > SAME_BOOT_TOLERANCE_MS
  ) {
    return { ...job, state: 'gone', goneReason: 'reboot', nonDurable };
  }
  // T15059: a supervised server its supervisor stopped is gone, even while the supervisor exits.
  if (job.server?.stoppedAt) return { ...job, state: 'gone', goneReason: 'exited', nonDurable };
  if (job.pid === null) return { ...job, state: 'unknown', goneReason: null, nonDurable };
  return probe.isAlive(job.pid)
    ? { ...job, state: 'running', goneReason: null, nonDurable }
    : { ...job, state: 'gone', goneReason: 'exited', nonDurable };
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
  return jobs.map((job) => probeBackgroundJob(job, probe));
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

/** Keep liveness and restart eligibility consistent even during a concurrent hold. */
export async function registeredJobRecovery(projectRoot: string, warnings: string[]) {
  let jobs: SessionBackgroundJobStatus[];
  try {
    jobs = await listBackgroundJobs(projectRoot);
  } catch {
    warnings.push(
      'registered jobs: .cleo/background-jobs.json is unreadable. Inspect the registry before restarting any jobs.',
    );
    return {
      registeredJobs: { available: false, preview: [], truncated: true, ...jobLookup },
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
  return {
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

/** Only an unheld, gone job may return a restart hint during recovery. */
export function isRestartCandidate(job: SessionBackgroundJobStatus): boolean {
  return job.state === 'gone' && job.restartHold === undefined;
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
 * @param projectRoot - Absolute project root.
 * @param id - Job id.
 * @param change - Returns the job to store.
 * @returns The stored job, or `null` when no job has this id (it was removed).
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
