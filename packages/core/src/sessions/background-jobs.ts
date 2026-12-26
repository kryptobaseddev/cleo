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
import { hostname, uptime } from 'node:os';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  BriefingDiedJob,
  SessionBackgroundJob,
  SessionBackgroundJobStatus,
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
import { probePidLiveness } from '../store/pid-alive.js';
import { readProcessEntry } from './terminal-identity.js';

export { BACKGROUND_JOBS_FILE };

/**
 * Two boot times closer than this are the same boot: the boot time derived
 * from `Date.now() - uptime` drifts by the clock's adjustments.
 */
const SAME_BOOT_TOLERANCE_MS = 120_000;

/**
 * Default heartbeat staleness threshold (5 minutes, matching
 * `ORPHAN_HARNESS_GRACE_MS`, T15779). Applies only to jobs that opted into
 * heartbeat tracking (registered with `heartbeatTtlMs` or heartbeated at least
 * once) whose PID is dead or unverifiable on the same boot; a verified-alive
 * local PID with a matching `pidStart` always outranks a stale heartbeat.
 */
export const DEFAULT_JOB_HEARTBEAT_STALE_MS = 5 * 60_000;

export type { BriefingDiedJob, SessionBackgroundJob, SessionBackgroundJobStatus };

/** Whether a registered job still runs. */
export type BackgroundJobState = SessionBackgroundJobStatus['state'];

/**
 * Whether a probed job state proves the job is no longer running (either
 * exited/PID-reused on the same boot, or died with the host via reboot or stale
 * heartbeat, T15779).
 *
 * @param state - Probed job state.
 * @returns `true` for `'gone'` and `'died-with-host'`.
 */
export function isJobGone(state: BackgroundJobState): boolean {
  return state === 'gone' || state === 'died-with-host';
}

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
  /** Optional heartbeat staleness threshold in ms (T15779). @defaultValue {@link DEFAULT_JOB_HEARTBEAT_STALE_MS} */
  heartbeatTtlMs?: number;
  /** Supervision of a server started by `cleo run --class server` (T15059). */
  server?: SessionBackgroundJob['server'];
}

/** Optional fields updated when recording a job heartbeat (T15779). */
export interface HeartbeatBackgroundJobInput {
  /** Updated last-known purpose (e.g. what PR or deploy the watcher now waits for). */
  purpose?: string;
  /** Updated local process id, when the worker respawned under a new PID. */
  pid?: number;
  /** Updated heartbeat staleness threshold in ms. */
  heartbeatTtlMs?: number;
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
  /** Current boot time, epoch ms. */
  bootAtMs(): number;
  /** Kernel host boot session UUID, or null when unavailable (T15779). */
  bootId?(): string | null;
  /** Current wall-clock time, epoch ms (T15779). */
  nowMs?(): number;
  /** Monotonic host uptime, ms, immune to wall-clock jumps (T15779). */
  uptimeMs?(): number;
}

/** On-disk shape of the registry. */
interface BackgroundJobsFile {
  jobs: SessionBackgroundJob[];
}

// A process cannot survive a host reboot, so caching bootId per process is safe.
let cachedHostBootId: string | null | undefined;

/**
 * Read the local host's kernel boot session identifier (T15779).
 *
 * Reads `/proc/sys/kernel/random/boot_id` on Linux and `sysctl -n kern.bootsessionuuid`
 * on macOS, caching the result for the lifetime of the process. Returns `null` when
 * unavailable on the current platform.
 *
 * @returns The trimmed boot identifier string, or `null` when unavailable.
 */
export function readHostBootId(): string | null {
  if (cachedHostBootId !== undefined) return cachedHostBootId;
  try {
    let raw: string | null = null;
    if (process.platform === 'linux') {
      raw = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } else if (process.platform === 'darwin') {
      raw = execFileSync(
        '/usr/sbin/sysctl',
        ['-n', 'kern.bootsessionuuid'],
        boundedExecOptions({
          encoding: 'utf8',
          timeout: 1000,
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      ).trim();
    }
    cachedHostBootId = raw && raw.length > 0 ? raw : null;
  } catch {
    cachedHostBootId = null;
  }
  return cachedHostBootId;
}

/** The real host: signal zero, stable OS start time, boot id, uptime and clock. */
export const hostBackgroundJobProbe: BackgroundJobProbe = {
  isAlive(pid) {
    const state = probePidLiveness(pid);
    return state === 'unknown' ? null : state === 'alive';
  },
  // shortcut: ps resolves starts to seconds, use kernel timestamps for subsecond PID recycling.
  startedAt: (pid) => readProcessEntry(pid)?.startedAt ?? null,
  bootAtMs() {
    return Date.now() - uptime() * 1000;
  },
  bootId() {
    return readHostBootId();
  },
  nowMs() {
    return Date.now();
  },
  uptimeMs() {
    return Math.round(uptime() * 1000);
  },
};

// A host label can change during the same boot. Never expose the raw OS identifier.
let machineId: string | undefined;
function localMachineId(): string | undefined {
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

function validHeartbeatTtlMs(ttl: number) {
  return Number.isInteger(ttl) && ttl > 0;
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
        (job.bootId !== undefined &&
          job.bootId !== null &&
          (typeof job.bootId !== 'string' || !job.bootId.trim())) ||
        (job.heartbeatAt !== undefined &&
          (typeof job.heartbeatAt !== 'string' || !Number.isFinite(Date.parse(job.heartbeatAt)))) ||
        (job.heartbeatUptimeMs !== undefined &&
          job.heartbeatUptimeMs !== null &&
          (typeof job.heartbeatUptimeMs !== 'number' ||
            !Number.isFinite(job.heartbeatUptimeMs) ||
            job.heartbeatUptimeMs < 0)) ||
        (job.heartbeatCount !== undefined &&
          (!Number.isInteger(job.heartbeatCount) || job.heartbeatCount < 0)) ||
        (job.heartbeatTtlMs !== undefined && !validHeartbeatTtlMs(job.heartbeatTtlMs)) ||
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
  if (input.heartbeatTtlMs !== undefined && !validHeartbeatTtlMs(input.heartbeatTtlMs)) {
    // @sync-invariant none:input-shape local job heartbeat ttl
    throw new CleoError(ExitCode.INVALID_INPUT, '--heartbeat-ttl must be a positive integer (ms)');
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
  const owner = input.owner ?? input.sessionId;
  const remoteId = input.remoteId?.trim();
  const host = input.host?.trim() ?? (kind === 'remote' ? undefined : hostname());
  if (!owner.trim() || host === '' || remoteId === '' || (kind === 'remote' && !remoteId)) {
    // @sync-invariant none:input-shape local job metadata
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      'Provide --remote-id for remote jobs. Do not pass blank --owner, --host or --remote-id.',
    );
  }
  const nowIso = new Date(probe.nowMs?.() ?? Date.now()).toISOString();
  const local = kind !== 'remote' && isLocalHost(host);
  const job: SessionBackgroundJob = {
    id: `job_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    kind,
    owner: redactJsonText(owner.trim()),
    target,
    host: host && redactJsonText(host),
    machineId: local ? localMachineId() : null,
    remoteId: remoteId && redactJsonText(remoteId),
    command: redactCommand(input.command.trim()),
    purpose: redactJsonText(input.purpose.trim()),
    restartHint: redactCommand(input.restartHint.trim()),
    pid: input.pid ?? null,
    sessionId: input.sessionId,
    registeredAt: nowIso,
    bootAt: new Date(probe.bootAtMs()).toISOString(),
    bootId: local ? (probe.bootId?.() ?? null) : null,
    heartbeatAt: nowIso,
    heartbeatUptimeMs: local ? (probe.uptimeMs?.() ?? null) : null,
    ...(input.heartbeatTtlMs !== undefined ? { heartbeatTtlMs: input.heartbeatTtlMs } : {}),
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
 * Record a live heartbeat for a registered background job or watcher (T15779).
 *
 * Updates `heartbeatAt` (and, when supplied, the job's last known `purpose`,
 * `pid`, and `heartbeatTtlMs`). Local jobs also refresh `bootId` and `bootAt`
 * from the active host probe when their PID changes or when migrating a legacy
 * entry without a boot id.
 *
 * @param projectRoot - Absolute project root.
 * @param id - Registered job id (`job_<8 hex>`).
 * @param input - Optional updated purpose, pid, or heartbeat TTL.
 * @param probe - Host probe; defaults to {@link hostBackgroundJobProbe}.
 * @returns The updated job record.
 * @throws CleoError INVALID_INPUT for blank purpose or invalid pid / TTL.
 * @throws CleoError NOT_FOUND when no job has this id.
 * @example
 * ```ts
 * await heartbeatBackgroundJob(root, job.id, { purpose: 'waiting on PR #42 CI' });
 * ```
 * @task T15779
 */
export async function heartbeatBackgroundJob(
  projectRoot: string,
  id: string,
  input: HeartbeatBackgroundJobInput = {},
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): Promise<SessionBackgroundJob> {
  if (input.purpose !== undefined && (typeof input.purpose !== 'string' || !input.purpose.trim())) {
    // @sync-invariant none:input-shape local job heartbeat purpose
    throw new CleoError(ExitCode.INVALID_INPUT, '--purpose must not be blank');
  }
  if (input.pid !== undefined && !validPid(input.pid)) {
    // @sync-invariant none:input-shape local job heartbeat pid
    throw new CleoError(ExitCode.INVALID_INPUT, '--pid must be a positive integer');
  }
  if (input.heartbeatTtlMs !== undefined && !validHeartbeatTtlMs(input.heartbeatTtlMs)) {
    // @sync-invariant none:input-shape local job heartbeat ttl
    throw new CleoError(ExitCode.INVALID_INPUT, '--heartbeat-ttl must be a positive integer (ms)');
  }
  const nowIso = new Date(probe.nowMs?.() ?? Date.now()).toISOString();
  const updated = await updateBackgroundJob(
    projectRoot,
    id,
    (job) => {
      const local = isLocal(job);
      const nextBootId =
        local && (job.bootId == null || input.pid !== undefined)
          ? (probe.bootId?.() ?? job.bootId ?? null)
          : job.bootId;
      const nextBootAt =
        local && input.pid !== undefined ? new Date(probe.bootAtMs()).toISOString() : job.bootAt;
      return {
        ...job,
        ...(input.purpose !== undefined ? { purpose: redactJsonText(input.purpose.trim()) } : {}),
        ...(input.pid !== undefined ? { pid: input.pid } : {}),
        ...(input.heartbeatTtlMs !== undefined ? { heartbeatTtlMs: input.heartbeatTtlMs } : {}),
        ...(nextBootId !== undefined ? { bootId: nextBootId } : {}),
        bootAt: nextBootAt,
        heartbeatAt: nowIso,
        heartbeatUptimeMs: local ? (probe.uptimeMs?.() ?? job.heartbeatUptimeMs ?? null) : null,
        heartbeatCount: (job.heartbeatCount ?? 0) + 1,
      };
    },
    probe,
  );
  if (!updated) {
    // @sync-invariant none:local-only missing local registry entry
    throw new CleoError(ExitCode.NOT_FOUND, `No background job ${id}`, {
      fix: 'cleo session job list',
    });
  }
  return updated;
}

/**
 * Whether a job has opted into heartbeat staleness checking and its heartbeat
 * has elapsed past its TTL on the current boot (T15779).
 *
 * Opt-in when the job was registered with `heartbeatTtlMs`, has recorded at
 * least one explicit heartbeat (`heartbeatCount > 0`), or carries a stored
 * `heartbeatAt` distinct from `registeredAt`. Prefers monotonic host uptime
 * (`heartbeatUptimeMs` vs `probe.uptimeMs()`) so forward wall-clock jumps
 * never cause false positives, falling back to wall clock only when monotonic
 * uptime is unavailable.
 */
function isHeartbeatStale(job: SessionBackgroundJob, probe: BackgroundJobProbe): boolean {
  const optedIn =
    job.heartbeatTtlMs !== undefined ||
    (typeof job.heartbeatCount === 'number' && job.heartbeatCount > 0) ||
    (typeof job.heartbeatAt === 'string' && job.heartbeatAt !== job.registeredAt);
  if (!optedIn) return false;
  const staleAfterMs = job.heartbeatTtlMs ?? DEFAULT_JOB_HEARTBEAT_STALE_MS;
  const currentUptimeMs = probe.uptimeMs?.();
  if (
    typeof job.heartbeatUptimeMs === 'number' &&
    Number.isFinite(job.heartbeatUptimeMs) &&
    typeof currentUptimeMs === 'number' &&
    Number.isFinite(currentUptimeMs) &&
    currentUptimeMs >= job.heartbeatUptimeMs
  ) {
    return currentUptimeMs - job.heartbeatUptimeMs > staleAfterMs;
  }
  if (typeof job.heartbeatAt !== 'string') return false;
  const heartbeatMs = Date.parse(job.heartbeatAt);
  if (!Number.isFinite(heartbeatMs)) return false;
  const nowMs = probe.nowMs?.() ?? Date.now();
  return nowMs - heartbeatMs > staleAfterMs;
}

/**
 * Probe one job's state.
 *
 * @remarks Remote liveness stays unknown even after a local reboot. A local
 * job whose host boot id (or boot time) changed reads `'died-with-host'`
 * (`'reboot'`). On the same boot, a verified-alive local PID with a matching
 * `pidStart` outranks a stale heartbeat and stays `'running'`; when the PID is
 * dead, reused, or unverifiable, an opt-in stale heartbeat reads
 * `'died-with-host'` (`'stale-heartbeat'`) with its last known purpose, never
 * `'running'` (T15779).
 * @param job - A registered job.
 * @param probe - Host probe.
 * @returns The job with its state, and whether its script lives in a non-durable path (T14996).
 * @example
 * ```ts
 * const { state } = probeBackgroundJob(job, hostBackgroundJobProbe);
 * ```
 * @task T14923
 * @task T15779
 */
export function probeBackgroundJob(
  job: SessionBackgroundJob,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): SessionBackgroundJobStatus {
  const nonDurable = isNonDurableJob(job);
  const unverified = { ...job, state: 'unknown' as const, goneReason: null, nonDurable };
  if (!isLocal(job)) return unverified;
  const currentBootId = probe.bootId?.();
  if (
    typeof job.bootId === 'string' &&
    job.bootId.trim() !== '' &&
    typeof currentBootId === 'string' &&
    currentBootId.trim() !== ''
  ) {
    if (job.bootId !== currentBootId) {
      return { ...job, state: 'died-with-host', goneReason: 'reboot', nonDurable };
    }
  } else {
    const registeredBoot = Date.parse(job.bootAt);
    if (
      Number.isFinite(registeredBoot) &&
      probe.bootAtMs() - registeredBoot > SAME_BOOT_TOLERANCE_MS
    ) {
      return { ...job, state: 'died-with-host', goneReason: 'reboot', nonDurable };
    }
  }
  // T15059: a supervised server its supervisor stopped is gone, even while the supervisor exits.
  if (job.server?.stoppedAt) return { ...job, state: 'gone', goneReason: 'exited', nonDurable };

  // Same boot: verify local PID liveness and start identity FIRST so a live
  // matching process always outranks a stale heartbeat and never triggers a
  // duplicate restart (T15779).
  let pidOutcome: 'exited' | 'pid-reused' | 'unverified' = 'unverified';
  if (job.pid !== null) {
    const alive = probe.isAlive(job.pid);
    if (alive === false) {
      pidOutcome = 'exited';
    } else if (alive === true && job.pidStart) {
      const start = probe.startedAt?.(job.pid);
      if (start) {
        if (start === job.pidStart) {
          return { ...job, state: 'running', goneReason: null, nonDurable };
        }
        pidOutcome = 'pid-reused';
      }
    }
  }

  // T15779: when the boot is unchanged and the PID is dead, reused, or
  // unverifiable, an opt-in stale heartbeat classifies the job died-with-host.
  if (isHeartbeatStale(job, probe)) {
    return { ...job, state: 'died-with-host', goneReason: 'stale-heartbeat', nonDurable };
  }

  if (pidOutcome === 'exited') {
    return { ...job, state: 'gone', goneReason: 'exited', nonDurable };
  }
  if (pidOutcome === 'pid-reused') {
    return { ...job, state: 'gone', goneReason: 'pid-reused', nonDurable };
  }
  return unverified;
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

/**
 * List unheld background jobs that died with the host (reboot or stale heartbeat)
 * for briefing recovery (T15779).
 *
 * @param projectRoot - Absolute project root.
 * @param probe - Host probe; defaults to {@link hostBackgroundJobProbe}.
 * @returns Died-with-host jobs with their last known purpose and restart command, oldest first.
 * @task T15779
 */
export async function listDiedBackgroundJobs(
  projectRoot: string,
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
): Promise<BriefingDiedJob[]> {
  const jobs = await listBackgroundJobs(projectRoot, probe);
  return jobs
    .filter(
      (
        job,
      ): job is SessionBackgroundJobStatus & {
        state: 'died-with-host';
        goneReason: 'reboot' | 'stale-heartbeat';
      } =>
        job.state === 'died-with-host' &&
        (job.goneReason === 'reboot' || job.goneReason === 'stale-heartbeat') &&
        job.restartHold === undefined,
    )
    .map((job) => ({
      id: job.id,
      ...(job.kind !== undefined ? { kind: job.kind } : {}),
      sessionId: job.sessionId,
      ...(job.owner !== undefined ? { owner: job.owner } : {}),
      ...(job.target !== undefined ? { target: job.target } : {}),
      purpose: job.purpose,
      pid: job.pid,
      bootId: job.bootId ?? null,
      heartbeatAt: job.heartbeatAt ?? null,
      state: job.state,
      goneReason: job.goneReason,
      restartCommand: job.restartHint,
      nonDurable: job.nonDurable,
    }));
}

const jobLookup = { cli: 'cleo session job list', mcp: 'cleo_session_job_list {}' };

/** Most urgent first. */
const JOB_ORDER: readonly SessionBackgroundJobStatus['state'][] = [
  'died-with-host',
  'gone',
  'unknown',
  'running',
];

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
  const counts = { held: 0, running: 0, 'died-with-host': 0, gone: 0, unknown: 0 };
  const preview: SessionRegisteredJobs['preview'] = [];
  let truncated = false;
  const clip = (value: string) => {
    if (value.length <= 96) return value;
    truncated = true;
    return value.slice(0, 95) + '…';
  };
  // Keep held work visible even after a long history of stopped workers.
  for (const group of ['held', 'running', 'died-with-host', 'unknown', 'gone'] as const) {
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
  return isJobGone(job.state) && job.restartHold === undefined;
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
  probe: BackgroundJobProbe = hostBackgroundJobProbe,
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
        next.pid !== null && isLocal(next) ? (probe.startedAt?.(next.pid) ?? null) : null;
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
