/**
 * Steward watchdog: is this project's BRAIN maintenance running?
 * (D11255 deliverable 2, watchdog slice.)
 *
 * Reads the `cleo maintain` attempt rows (`background_jobs`, operation
 * {@link MAINTAIN_OPERATION}) of one project store, plus the no-row failure
 * record `maintain.ts` writes when a visit failed before it could write a row
 * ({@link MAINTAIN_FAILURE_RECORD}), and reports the overdue age, the last
 * attempt and the last named failure. `cleo briefing` shows one line when the
 * project is failing or has no store; `cleo doctor` shows the same as a check.
 * An overdue project is only noted by doctor: nothing
 * consolidates on a schedule until that is safe (T15928), so telling every
 * session to run it would start the pass the schedule must not.
 * Whether the scheduler unit is installed is the steward unit's own report
 * (`steward-unit.ts`, T14750), never re-derived here.
 *
 * A store with no complete attempt is overdue (never maintained), so a
 * scheduler unit that never starts shows up within a day, not months later
 * (the 2026-08-06 to 2026-12-06 silent gap).
 *
 * Read-only: the store is opened through the chokepoint's read-only snapshot
 * open, never `getDb` (which creates, migrates or restores a store), so the
 * briefing and doctor never write the store they report on.
 *
 * It also reads what the steward self-check recorded (`steward-check.ts`,
 * T15925) and turns it into briefing and doctor lines, for the same reason: the
 * readers load no check and no repair.
 *
 * @task T14751
 * @epic T14723
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getCleoStateDir } from '@cleocode/paths';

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

/** Command for a store that cannot be read. */
export const MAINTAIN_STORE_FIX = 'cleo doctor repair-store';

/**
 * What a line says when consolidation is overdue or failing. It names no
 * command: consolidation is not safe to recommend yet (T15928).
 */
const NO_ACTION = 'No action needed: consolidation runs only on request (T15928)';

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

/** Maintenance health of one project store. */
export interface MaintainHealth {
  /**
   * `healthy`; `overdue` (never maintained included); `failing` (the newest
   * outcome failed); `no-store` (the project store is missing, empty or
   * unreadable, so no attempt rows can be read).
   */
  state: 'healthy' | 'overdue' | 'failing' | 'no-store';
  /** Why the store could not be read; set only for `no-store`. */
  storeProblem?: string;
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
  /** Command that repairs the store; null when there is nothing to run. */
  fix: string | null;
}

/** Options of {@link readMaintainHealth}. */
export interface MaintainHealthOptions {
  /** Clock, epoch ms; defaults to now. */
  now?: number;
}

/** An attempt row as read. */
interface AttemptRow {
  id: string;
  status: string;
  started_at: number;
  completed_at: number | null;
  error: string | null;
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

/** The newest maintain attempt row, of one status or any; none on a store without the table. */
function newestAttempt(db: DatabaseSync, status?: 'complete' | 'failed'): AttemptRow | undefined {
  try {
    const sql = `SELECT id, status, started_at, completed_at, error FROM main.background_jobs WHERE operation = ?${status ? ' AND status = ?' : ''} ORDER BY started_at DESC LIMIT 1`;
    const params = status ? [MAINTAIN_OPERATION, status] : [MAINTAIN_OPERATION];
    return db.prepare(sql).get(...params) as AttemptRow | undefined;
  } catch (err) {
    // A store whose schema predates background_jobs has no attempt rows.
    if (err instanceof Error && /no such table/i.test(err.message)) return undefined;
    throw err;
  }
}

/**
 * Read one project store's maintenance health.
 *
 * @param db - A read-only handle on the project store, or null when there is
 *   no readable store (`state: 'no-store'`).
 * @param cleoDir - The project's `.cleo` directory (no-row failure record).
 * @param options - Clock override.
 * @param storeProblem - Why `db` is null, for the `no-store` report.
 * @returns Overdue age, last attempt and last failure.
 * @example
 * ```ts
 * const health = readMaintainHealth(snapshot.db, resolveCleoDir(root));
 * if (health.state !== 'healthy') console.log(maintainHealthLine(health));
 * ```
 */
export function readMaintainHealth(
  db: DatabaseSync | null,
  cleoDir: string,
  options: MaintainHealthOptions = {},
  storeProblem = 'no project store',
): MaintainHealth {
  const now = options.now ?? Date.now();
  const last = db ? newestAttempt(db) : undefined;
  const success = db ? newestAttempt(db, 'complete') : undefined;
  const failedRow = db ? newestAttempt(db, 'failed') : undefined;

  const lastSuccessMs = success ? (success.completed_at ?? success.started_at) : null;
  const rowFailure: MaintainFailureSummary | null = failedRow
    ? {
        at: new Date(failedRow.completed_at ?? failedRow.started_at).toISOString(),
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
    state: db === null ? 'no-store' : failing ? 'failing' : overdue ? 'overdue' : 'healthy',
    ...(db === null && { storeProblem }),
    overdue,
    ageMs,
    lastSuccessAt: lastSuccessMs === null ? null : new Date(lastSuccessMs).toISOString(),
    lastAttempt: last
      ? {
          id: last.id,
          status: last.status,
          startedAt: new Date(last.started_at).toISOString(),
          ...(last.completed_at !== null && {
            completedAt: new Date(last.completed_at).toISOString(),
          }),
        }
      : null,
    lastFailure,
    fix: db === null ? MAINTAIN_STORE_FIX : null,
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
 * doctor: overdue age, last attempt, last failure, fix.
 *
 * @param health - The health read by {@link readMaintainHealth}.
 * @returns The line, or null when healthy.
 */
export function maintainHealthLine(health: MaintainHealth): string | null {
  if (health.state === 'healthy') return null;
  const parts = [
    health.state === 'no-store'
      ? `BRAIN maintenance cannot run: ${health.storeProblem ?? 'no project store'}`
      : health.ageMs === null
        ? 'BRAIN maintenance has never run for this project'
        : health.overdue
          ? `BRAIN maintenance overdue: last success ${formatAge(health.ageMs)} ago (${health.lastSuccessAt})`
          : `BRAIN maintenance failing: last success ${formatAge(health.ageMs)} ago (${health.lastSuccessAt})`,
  ];
  if (health.lastAttempt)
    parts.push(`last attempt ${health.lastAttempt.startedAt} ${health.lastAttempt.status}`);
  else if (health.state !== 'no-store') parts.push('no attempt recorded');
  if (health.lastFailure)
    parts.push(
      `last failure ${health.lastFailure.at} ${health.lastFailure.code}${health.lastFailure.message ? `: ${health.lastFailure.message}` : ''}`,
    );
  const code =
    health.state === 'no-store' ? 'NO_STORE' : health.state === 'failing' ? 'FAILING' : 'OVERDUE';
  return `W_MAINTENANCE_${code}: ${parts.join('; ')}. ${health.fix === null ? NO_ACTION : `Fix: \`${health.fix}\``}`;
}

/**
 * Read a project's maintenance health from its root, without writing the
 * store: a missing or empty store file is reported `no-store` without being
 * opened, and an existing one is opened read-only (the open is the probe; a
 * file that is not a readable SQLite store is reported `no-store` too).
 *
 * @param projectRoot - Absolute project root.
 * @param options - Clock override.
 * @returns The health of the project's store.
 */
export async function readProjectMaintainHealth(
  projectRoot: string,
  options: MaintainHealthOptions = {},
): Promise<MaintainHealth> {
  const [{ resolveDualScopeDbPath }, { openCleoDbSnapshot }, { resolveCleoDir }] =
    await Promise.all([
      import('../store/dual-scope-db.js'),
      import('../store/open-cleo-db.js'),
      import('../paths.js'),
    ]);
  const cleoDir = resolveCleoDir(projectRoot);
  const dbPath = resolveDualScopeDbPath('project', projectRoot);
  if (!existsSync(dbPath))
    return readMaintainHealth(null, cleoDir, options, `no project store at ${dbPath}`);
  if (statSync(dbPath).size === 0)
    return readMaintainHealth(null, cleoDir, options, `the project store at ${dbPath} is empty`);
  let snapshot: ReturnType<typeof openCleoDbSnapshot>;
  try {
    snapshot = openCleoDbSnapshot(dbPath, { readOnly: true, applyPragmas: false });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return readMaintainHealth(
      null,
      cleoDir,
      options,
      `the project store at ${dbPath} is unreadable: ${reason}`,
    );
  }
  try {
    return readMaintainHealth(snapshot.db, cleoDir, options);
  } finally {
    snapshot.close();
  }
}

/** How long briefing and doctor mention a repair that was made. */
const REPAIR_NOTICE_MS = 24 * 60 * 60 * 1000;

/** Most unresolved findings briefing lists one by one. */
const BRIEFING_MAX_FINDINGS = 3;

/** Id prefix of the per-store integrity checks. */
export const STORE_CHECK_PREFIX = 'store_integrity:';

/** Files copied before a repair, journaled so a killed repair can be settled. */
export interface StewardBackup {
  /** Directory of the copies. */
  dir: string;
  /** CLEO version that took it; another version's files are never put back over newer ones. */
  cleoVersion: string;
  /** Each file and its copy's name; null when the file did not exist. */
  files: Array<{ path: string; copy: string | null }>;
}

/** What is remembered of one check between passes. */
export interface StewardCheckState {
  /** ISO time the check last ran, answered or not. */
  checkedAt?: string;
  /** The unresolved problem, absent when healthy. */
  finding?: { message: string; fix: string; since: string };
  /** Why the check could not tell, absent when it could. */
  inconclusive?: string;
  /** Repairs tried since the check was last healthy for `STEWARD_REPAIR_RESET_MS`. */
  attempts?: number;
  /** ISO time of the last repair attempt. */
  attemptedAt?: string;
  /** ISO time since when the check has been healthy without a break. */
  healthySince?: string;
  /** Why the last repair attempt was undone. */
  repairError?: string;
  /** The last repair that worked. */
  repaired?: { at: string; message: string };
  /** Backup of a repair in progress; still present after a pass was killed in it. */
  pending?: StewardBackup;
}

/** The self-check record: one state per check id. */
export type StewardCheckRecord = Record<string, StewardCheckState>;

/** Default steward state dir. */
export function stewardStateDir(): string {
  return join(getCleoStateDir(), 'steward');
}

/** Path of the self-check record. */
export function stewardCheckRecordPath(stateDir: string): string {
  return join(stateDir, 'self-check.json');
}

/**
 * Read the self-check record.
 *
 * @param stateDir - Steward state dir (default: the machine's).
 * @returns The record; empty when none was written or it is unreadable.
 */
export function readStewardChecks(stateDir = stewardStateDir()): StewardCheckRecord {
  try {
    return JSON.parse(readFileSync(stewardCheckRecordPath(stateDir), 'utf8')) as StewardCheckRecord;
  } catch {
    return {};
  }
}

/**
 * Briefing and doctor lines: each unresolved problem with its fix command, and
 * the repairs made in the last day.
 *
 * @param stateDir - Steward state dir (default: the machine's).
 * @param now - Clock.
 * @param store - Only this project store, beside the machine-wide checks; every store when absent.
 * @returns The lines; empty when all is well.
 */
export function stewardCheckLines(
  stateDir = stewardStateDir(),
  now = Date.now(),
  store?: string,
): string[] {
  const states = Object.entries(readStewardChecks(stateDir))
    .filter(
      ([id]) =>
        store === undefined ||
        !id.startsWith(STORE_CHECK_PREFIX) ||
        id === `${STORE_CHECK_PREFIX}${store}`,
    )
    .map(([, state]) => state);
  const lines: string[] = [];
  const findings = states.filter((state) => state.finding);
  for (const { finding, attempts, repairError } of findings.slice(0, BRIEFING_MAX_FINDINGS)) {
    if (!finding) continue;
    const tried = repairError ? ` (${attempts ?? 0} repair(s) undone: ${repairError})` : '';
    lines.push(`W_STEWARD_CHECK ${finding.message}${tried}; fix: ${finding.fix}`);
  }
  if (findings.length > BRIEFING_MAX_FINDINGS) {
    lines.push(
      `W_STEWARD_CHECK ${findings.length - BRIEFING_MAX_FINDINGS} more problem(s); see: cleo maintain --dry-run`,
    );
  }
  for (const { repaired } of states) {
    if (repaired && now - Date.parse(repaired.at) < REPAIR_NOTICE_MS) {
      lines.push(`CLEO repaired itself at ${repaired.at}: ${repaired.message}`);
    }
  }
  return lines;
}
