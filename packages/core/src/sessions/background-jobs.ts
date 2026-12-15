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

/** A registered background job. */
export interface BackgroundJob {
  /** Registry id (`job_<8 hex>`). */
  id: string;
  /** The command that runs the job. */
  command: string;
  /** Why the job runs. */
  purpose: string;
  /** How to restart it after it died (a command or an instruction). */
  restartHint: string;
  /** Process id of the running job, when the registering agent knew it. */
  pid: number | null;
  /** Session that registered the job. */
  sessionId: string;
  /** ISO time of registration. */
  registeredAt: string;
  /** ISO boot time of the machine at registration. */
  bootAt: string;
}

/** Whether a registered job still runs. */
export type BackgroundJobState = 'running' | 'gone' | 'unknown';

/** A registered job with its probed state. */
export interface BackgroundJobStatus extends BackgroundJob {
  /** `gone`: rebooted since registration or its process exited; `unknown`: no pid to probe. */
  state: BackgroundJobState;
  /** Why the job is gone: `reboot` or `exited`; `null` otherwise. */
  goneReason: 'reboot' | 'exited' | null;
}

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
  jobs: BackgroundJob[];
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
  return { jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [] };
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
): Promise<BackgroundJob> {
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
  const job: BackgroundJob = {
    id: `job_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    command: input.command.trim(),
    purpose: input.purpose.trim(),
    restartHint: input.restartHint.trim(),
    pid: input.pid ?? null,
    sessionId: input.sessionId,
    registeredAt: new Date().toISOString(),
    bootAt: new Date(probe.bootAtMs()).toISOString(),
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
 * @returns The job with its state.
 * @task T14923
 */
export function probeBackgroundJob(
  job: BackgroundJob,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): BackgroundJobStatus {
  const registeredBoot = Date.parse(job.bootAt);
  if (
    Number.isFinite(registeredBoot) &&
    probe.bootAtMs() - registeredBoot > SAME_BOOT_TOLERANCE_MS
  ) {
    return { ...job, state: 'gone', goneReason: 'reboot' };
  }
  if (job.pid === null) return { ...job, state: 'unknown', goneReason: null };
  return probe.isAlive(job.pid)
    ? { ...job, state: 'running', goneReason: null }
    : { ...job, state: 'gone', goneReason: 'exited' };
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
): Promise<BackgroundJobStatus[]> {
  const { jobs } = await readRegistry(registryPath(projectRoot));
  return jobs.map((job) => probeBackgroundJob(job, probe));
}

/**
 * List the registered jobs whose process is gone: what to restart.
 *
 * @param projectRoot - Absolute project root.
 * @param probe - Host probe; defaults to the real host.
 * @returns Gone jobs, oldest first.
 * @task T14923
 */
export async function listGoneBackgroundJobs(
  projectRoot: string,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): Promise<BackgroundJobStatus[]> {
  return (await listBackgroundJobs(projectRoot, probe)).filter((job) => job.state === 'gone');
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
export async function removeBackgroundJob(projectRoot: string, id: string): Promise<BackgroundJob> {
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
