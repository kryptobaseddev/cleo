/**
 * Steward watchdog: is this project's BRAIN maintenance running?
 * (D11255 deliverable 2, watchdog slice.)
 *
 * Reads the `cleo maintain` attempt rows (`background_jobs`, operation
 * {@link MAINTAIN_OPERATION}) of one project store, plus the no-row failure
 * record `maintain.ts` writes when a visit failed before it could write a row
 * ({@link MAINTAIN_FAILURE_RECORD}), and reports the overdue age, the last
 * attempt, the last named failure and whether the scheduler unit that runs
 * `cleo maintain` is installed. `cleo briefing` shows one line when the
 * project is overdue or failing and nothing when it is healthy; `cleo doctor`
 * shows the same as a check with the fix command.
 *
 * A store with no complete attempt is overdue (never maintained), so a
 * scheduler unit that never starts shows up within a day, not months later
 * (the 2026-08-06 to 2026-12-06 silent gap).
 *
 * @task T14751
 * @epic T14723
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { backgroundJobs } from '../store/schema/background-jobs.js';
import type { NodeSQLiteDatabase } from '../store/sqlite.js';

/** `background_jobs.operation` of a maintain attempt row (written by `maintain.ts`). */
export const MAINTAIN_OPERATION = 'brain.maintain';

/**
 * File in the project's `.cleo` directory holding the last failure of a
 * maintain visit that wrote no attempt row (`{ at, code, message }`). Written
 * by `maintain.ts`, read here. Both constants live in this module so the
 * watchdog (loaded by every `cleo doctor` and `cleo briefing`) does not load
 * the maintain pass or the dream lock.
 */
export const MAINTAIN_FAILURE_RECORD = 'maintain-last-failure.json';

/** A store with no complete maintain attempt newer than this is overdue. */
export const MAINTAIN_OVERDUE_MS = 24 * 60 * 60 * 1000;

/** Command that runs a maintenance pass now. */
export const MAINTAIN_FIX_COMMAND = 'cleo maintain';

/** launchd label of the scheduler unit that runs `cleo maintain` (macOS). */
export const MAINTAIN_LAUNCHD_LABEL = 'io.cleocode.maintain';

/** systemd user timer of the scheduler unit that runs `cleo maintain` (Linux). */
export const MAINTAIN_SYSTEMD_TIMER = 'cleo-maintain.timer';

/** Longest failure message carried into a briefing or doctor line. */
const MESSAGE_MAX = 160;

/** One attempt row, as the watchdog shows it. */
export interface MaintainAttemptSummary {
  /** Attempt row id. */
  id: string;
  /** Row status: `running`, `complete`, `failed`, ... */
  status: string;
  /** ISO-8601 start of the attempt. */
  startedAt: string;
  /** ISO-8601 end of the attempt, when it ended. */
  completedAt?: string;
}

/** The last named failure of a maintain visit. */
export interface MaintainFailureSummary {
  /** ISO-8601 time of the failure. */
  at: string;
  /** Named failure code, e.g. `E_MAINTAIN_CONSOLIDATION_FAILED`. */
  code: string;
  /** Failure detail, shortened. */
  message: string;
  /** Attempt row of the failure; absent when the visit failed before writing one. */
  attemptId?: string;
}

/** Whether the scheduler unit that runs `cleo maintain` is installed. */
export interface MaintainSchedulerStatus {
  /** True or false where the unit file can be checked; null where it cannot (Windows). */
  installed: boolean | null;
  /** Unit file checked, or null where none is checked. */
  path: string | null;
}

/** Maintenance health of one project store. */
export interface MaintainHealth {
  /** `healthy`, `overdue` (incl. never maintained) or `failing` (newest outcome failed). */
  state: 'healthy' | 'overdue' | 'failing';
  /** True when no complete attempt exists or the newest is older than {@link MAINTAIN_OVERDUE_MS}. */
  overdue: boolean;
  /** Milliseconds since the last complete attempt; null when never maintained. */
  ageMs: number | null;
  /** ISO-8601 end of the last complete attempt; null when never maintained. */
  lastSuccessAt: string | null;
  /** Newest attempt row of any status; null when none exists. */
  lastAttempt: MaintainAttemptSummary | null;
  /** Newest named failure, from a row or the no-row record; null when none. */
  lastFailure: MaintainFailureSummary | null;
  /** Scheduler unit presence. */
  scheduler: MaintainSchedulerStatus;
  /** Command that runs a pass now. */
  fix: string;
}

/** Options of {@link readMaintainHealth}. */
export interface MaintainHealthOptions {
  /** Clock, epoch ms; defaults to now. */
  now?: number;
  /** Scheduler status override (tests); defaults to {@link maintainSchedulerStatus}. */
  scheduler?: MaintainSchedulerStatus;
}

/** Split `E_CODE: detail` into code and detail. */
function splitError(error: string): { code: string; message: string } {
  const match = /^(E_[A-Z0-9_]+):\s*([\s\S]*)$/.exec(error);
  const code = match?.[1] ?? 'E_MAINTAIN_FAILED';
  const message = match?.[2] ?? error;
  return {
    code,
    message: message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX - 1)}…` : message,
  };
}

/** The no-row failure record in the project's `.cleo` directory, or null. */
function readNoRowFailure(cleoDir: string): MaintainFailureSummary | null {
  try {
    const raw = JSON.parse(readFileSync(join(cleoDir, MAINTAIN_FAILURE_RECORD), 'utf-8')) as {
      at?: unknown;
      code?: unknown;
      message?: unknown;
    };
    if (typeof raw.at !== 'string' || typeof raw.code !== 'string') return null;
    const { message } = splitError(`${raw.code}: ${String(raw.message ?? '')}`);
    return { at: raw.at, code: raw.code, message };
  } catch {
    return null;
  }
}

/**
 * Whether the scheduler unit that runs `cleo maintain` is installed for this
 * user: the launchd plist on macOS, the systemd user timer elsewhere (WSL
 * included). Windows Task Scheduler is not checked (`installed: null`).
 *
 * @param env - Environment (XDG_CONFIG_HOME); defaults to `process.env`.
 * @param platform - OS platform; defaults to `process.platform`.
 * @param home - Home directory; defaults to `os.homedir()`.
 * @returns The unit file checked and whether it exists.
 */
export function maintainSchedulerStatus(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): MaintainSchedulerStatus {
  if (platform === 'win32') return { installed: null, path: null };
  const path =
    platform === 'darwin'
      ? join(home, 'Library', 'LaunchAgents', `${MAINTAIN_LAUNCHD_LABEL}.plist`)
      : join(
          env.XDG_CONFIG_HOME || join(home, '.config'),
          'systemd',
          'user',
          MAINTAIN_SYSTEMD_TIMER,
        );
  return { installed: existsSync(path), path };
}

/**
 * Read one project store's maintenance health.
 *
 * @param db - The project's open store (`getDb(projectRoot)`).
 * @param cleoDir - The project's `.cleo` directory (no-row failure record).
 * @param options - Clock and scheduler overrides.
 * @returns Overdue age, last attempt, last failure and scheduler presence.
 * @example
 * ```ts
 * const health = readMaintainHealth(await getDb(root), resolveCleoDir(root));
 * if (health.state !== 'healthy') console.log(maintainHealthLine(health));
 * ```
 */
export function readMaintainHealth(
  db: NodeSQLiteDatabase,
  cleoDir: string,
  options: MaintainHealthOptions = {},
): MaintainHealth {
  const now = options.now ?? Date.now();
  const columns = {
    id: backgroundJobs.id,
    status: backgroundJobs.status,
    startedAt: backgroundJobs.startedAt,
    completedAt: backgroundJobs.completedAt,
    error: backgroundJobs.error,
  };
  const newest = (status?: 'complete' | 'failed') =>
    db
      .select(columns)
      .from(backgroundJobs)
      .where(
        and(
          eq(backgroundJobs.operation, MAINTAIN_OPERATION),
          status ? eq(backgroundJobs.status, status) : undefined,
        ),
      )
      .orderBy(desc(backgroundJobs.startedAt))
      .limit(1)
      .get();

  const last = newest();
  const success = newest('complete');
  const failedRow = newest('failed');

  const lastSuccessMs = success ? (success.completedAt ?? success.startedAt) : null;
  const rowFailure: MaintainFailureSummary | null = failedRow
    ? {
        at: new Date(failedRow.completedAt ?? failedRow.startedAt).toISOString(),
        ...splitError(failedRow.error ?? ''),
        attemptId: failedRow.id,
      }
    : null;
  const noRowFailure = readNoRowFailure(cleoDir);
  const lastFailure =
    rowFailure && noRowFailure
      ? Date.parse(noRowFailure.at) > Date.parse(rowFailure.at)
        ? noRowFailure
        : rowFailure
      : (rowFailure ?? noRowFailure);

  const ageMs = lastSuccessMs === null ? null : Math.max(0, now - lastSuccessMs);
  const overdue = ageMs === null || ageMs > MAINTAIN_OVERDUE_MS;
  // Failing: the newest outcome is a failure (a later success clears it).
  const failing =
    lastFailure !== null && (lastSuccessMs === null || Date.parse(lastFailure.at) > lastSuccessMs);

  return {
    state: failing ? 'failing' : overdue ? 'overdue' : 'healthy',
    overdue,
    ageMs,
    lastSuccessAt: lastSuccessMs === null ? null : new Date(lastSuccessMs).toISOString(),
    lastAttempt: last
      ? {
          id: last.id,
          status: last.status,
          startedAt: new Date(last.startedAt).toISOString(),
          ...(last.completedAt !== null && {
            completedAt: new Date(last.completedAt).toISOString(),
          }),
        }
      : null,
    lastFailure,
    scheduler: options.scheduler ?? maintainSchedulerStatus(),
    fix: MAINTAIN_FIX_COMMAND,
  };
}

/** `3d 4h`, `5h 2m` or `12m`. */
function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

/**
 * One line describing an unhealthy maintenance state, for the briefing and
 * doctor: overdue age, last attempt, last failure, scheduler unit, fix.
 *
 * @param health - The health read by {@link readMaintainHealth}.
 * @returns The line, or null when healthy.
 */
export function maintainHealthLine(health: MaintainHealth): string | null {
  if (health.state === 'healthy') return null;
  const parts = [
    health.ageMs === null
      ? 'BRAIN maintenance has never run for this project'
      : health.overdue
        ? `BRAIN maintenance overdue: last success ${formatAge(health.ageMs)} ago (${health.lastSuccessAt})`
        : `BRAIN maintenance failing: last success ${formatAge(health.ageMs)} ago (${health.lastSuccessAt})`,
  ];
  if (health.lastAttempt)
    parts.push(`last attempt ${health.lastAttempt.startedAt} ${health.lastAttempt.status}`);
  else parts.push('no attempt recorded');
  if (health.lastFailure)
    parts.push(
      `last failure ${health.lastFailure.at} ${health.lastFailure.code}${health.lastFailure.message ? `: ${health.lastFailure.message}` : ''}`,
    );
  if (health.scheduler.installed === false)
    parts.push(`scheduler unit not installed (${health.scheduler.path})`);
  return `W_MAINTENANCE_${health.state === 'failing' ? 'FAILING' : 'OVERDUE'}: ${parts.join('; ')}. Fix: \`${health.fix}\``;
}

/**
 * Read a project's maintenance health from its root (opens the store).
 *
 * @param projectRoot - Absolute project root.
 * @param options - Clock and scheduler overrides.
 * @returns The health of the project's store.
 */
export async function readProjectMaintainHealth(
  projectRoot: string,
  options: MaintainHealthOptions = {},
): Promise<MaintainHealth> {
  const [{ getDb }, { resolveCleoDir }] = await Promise.all([
    import('../store/sqlite.js'),
    import('../paths.js'),
  ]);
  return readMaintainHealth(await getDb(projectRoot), resolveCleoDir(projectRoot), options);
}
