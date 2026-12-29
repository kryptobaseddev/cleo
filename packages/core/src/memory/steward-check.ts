/**
 * Steward self-check — the part of `cleo maintain` that looks for damage in
 * CLEO itself, repairs what is safe to repair unattended, and reports the rest
 * (T15925, D11255).
 *
 * It adds no checks of its own: every entry calls a function `cleo doctor`
 * already uses. An `auto` entry may only replace files CLEO ships. The files
 * are backed up and the backup is journaled before the repair starts, the
 * check runs again afterwards, and the backup is put back when it still fails.
 * A pass killed mid-repair is settled from the journal by the next one.
 * Everything else, project files and stores included, is only reported, with
 * the command that fixes it.
 *
 * @task T15925
 * @epic T14723
 */

import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getCleoVersion } from '../scaffold/ensure-config.js';
import { atomicWriteJson } from '../store/atomic.js';
import { withLock } from '../store/lock.js';
import {
  readStewardChecks,
  STORE_CHECK_PREFIX,
  type StewardBackup,
  type StewardCheckState,
  stewardCheckRecordPath,
  stewardStateDir,
} from './maintain-health.js';
import { cliRefusal, defaultStewardUnitEnv } from './steward-unit.js';

/** Repairs of one check before it is only reported. */
export const STEWARD_REPAIR_MAX_ATTEMPTS = 3;

/** Wait after a repair attempt; doubles with each further one. */
export const STEWARD_REPAIR_BACKOFF_MS = 6 * 60 * 60 * 1000;

/** A check must stay healthy this long before its repair attempts are forgotten. */
export const STEWARD_REPAIR_RESET_MS = 7 * 24 * 60 * 60 * 1000;

/** How often one store's integrity is checked. */
export const STEWARD_STORE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/** No further check starts after this much of a pass; the oldest go first next time. */
export const STEWARD_CHECK_BUDGET_MS = 60 * 1000;

/** What a check found wrong. */
export interface StewardFinding {
  /** What is wrong. */
  message: string;
  /** The command that fixes it. */
  fix: string;
  /** Files the check's repair may write; without them it is only reported. */
  files?: string[];
}

/** One integrity check of the steward pass. */
export interface StewardCheck {
  /** Stable id; keys the state record. */
  id: string;
  /** `auto`: repaired unattended; `report`: only reported, with its fix command. */
  repair: 'auto' | 'report';
  /** Least time between two runs of a healthy check; every pass when absent. */
  intervalMs?: number;
  /** Look for the problem; null when healthy. Changes nothing. A throw means it could not tell. */
  detect: () => Promise<StewardFinding | null>;
  /** Repair it, writing only the finding's `files`. Required for `auto`. */
  apply?: () => Promise<void>;
}

/** What happened to one check in a pass. */
export interface StewardCheckOutcome {
  /** Check id. */
  id: string;
  /**
   * `would-repair` appears only in a dry run; `undone` is a repair that failed
   * and was rolled back; `inconclusive` is a check that could not tell.
   */
  status: 'healthy' | 'found' | 'repaired' | 'undone' | 'would-repair' | 'inconclusive';
  /** The problem, or why the check could not tell. */
  message?: string;
  /** The command that fixes an unresolved problem. */
  fix?: string;
}

/** Result of one self-check. */
export interface StewardCheckResult {
  /** Whether nothing was changed on purpose. */
  dryRun: boolean;
  /** The checks that ran, in order. */
  checks: StewardCheckOutcome[];
  /** Ids of due checks the time budget left for the next pass. */
  remaining: string[];
  /** Why the self-check itself did not run, if so. */
  error?: string;
}

/** Options of {@link runStewardChecks}; every field has the machine's default. */
export interface StewardCheckOptions {
  /** Only look: no repair and no record. */
  dryRun?: boolean;
  /** Checks to run. */
  checks?: StewardCheck[];
  /** Steward state dir. */
  stateDir?: string;
  /** Time after which no further check starts. */
  budgetMs?: number;
  /** Why this process must not repair machine files, or null when it may. */
  repairRefusal?: () => string | null;
  /** Clock. */
  now?: () => number;
}

/** What SQLite says of a damaged file; any other failure (busy, no permission) proves nothing. */
const DAMAGE = /malformed|not a database|integrity/i;

/** A SQLite store is never shorter than its smallest page. */
const MIN_STORE_BYTES = 512;

/** Integrity of one CLEO store, read-only. */
function storeCheck(id: string, dbPath: string, fix: string): StewardCheck {
  return {
    id,
    repair: 'report',
    intervalMs: STEWARD_STORE_INTERVAL_MS,
    detect: async () => {
      const { probeDb } = await import('../system/project-health.js');
      const { exists, sizeBytes, integrityOk, error } = await probeDb(dbPath);
      if (!exists) return null;
      // SQLite reads a truncated file as an empty, healthy database.
      if (sizeBytes >= 0 && sizeBytes < MIN_STORE_BYTES)
        return { message: `${dbPath}: truncated to ${sizeBytes} bytes`, fix };
      if (integrityOk) return null;
      const reason = error ?? 'integrity_check failed';
      // @sync-invariant none:local-only a read-only probe that could not tell; no row is written
      if (!DAMAGE.test(reason)) throw new Error(reason);
      // integrity_check lists every bad page; the first two lines say enough.
      return { message: `${dbPath}: ${reason.split('\n').slice(0, 2).join(' ')}`, fix };
    },
  };
}

/** Quote a path for a POSIX shell. */
function shellQuote(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/** Paths in the project registry, read-only: the ordinary open creates or migrates the store. */
async function registeredProjectPaths(globalDbPath: string): Promise<string[]> {
  if (!existsSync(globalDbPath)) return [];
  const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
  const snapshot = openCleoDbSnapshot(globalDbPath, { readOnly: true, applyPragmas: false });
  try {
    return snapshot.db
      .prepare('SELECT project_path AS path FROM nexus_project_registry')
      .all()
      .map((row) => String(row.path));
  } finally {
    snapshot.close();
  }
}

/**
 * The checks of a scheduled pass: CLEO's own machine-wide files first, then
 * the integrity of the global store and of every registered project's store.
 *
 * @returns The checks; a registry that cannot be read is itself a finding.
 */
export async function defaultStewardChecks(): Promise<StewardCheck[]> {
  const { checkGlobalSchemas, ensureGlobalSchemas } = await import('../schema-management.js');
  const { checkGlobalIdentity, checkGlobalTemplates, ensureGlobalTemplates } = await import(
    '../scaffold.js'
  );
  const { checkGlobalInstructionDelivery } = await import('../injection.js');
  const { getCleoSchemasDir, resolveCleoDir } = await import('../paths.js');
  const { resolveDualScopeDbPath } = await import('../store/dual-scope-db.js');

  const checks: StewardCheck[] = [
    {
      id: 'global_schemas',
      repair: 'auto',
      detect: async () => {
        const { ok, missing, stale } = checkGlobalSchemas();
        if (ok) return null;
        return {
          message: `CLEO schema files are out of date: ${missing.length} missing, ${stale.length} stale`,
          fix: 'cleo upgrade',
          files: [...missing, ...stale].map((file) => join(getCleoSchemasDir(), file)),
        };
      },
      apply: async () => {
        ensureGlobalSchemas();
      },
    },
    {
      // Apart from global_schemas, whose repair would otherwise look failed: these files stay.
      id: 'global_schemas_newer',
      repair: 'report',
      detect: async () => {
        const { newer } = checkGlobalSchemas();
        if (newer.length === 0) return null;
        return {
          message: `this CLEO is older than the installed schema files: ${newer.join(', ')}`,
          fix: 'cleo self-update',
        };
      },
    },
    {
      id: 'global_templates',
      repair: 'auto',
      detect: async () => {
        const { status, message, fix, details } = checkGlobalTemplates();
        if (status === 'passed') return null;
        const path = details.exists === false ? details.path : undefined;
        return {
          message,
          fix: fix ?? 'cleo upgrade',
          // Only a missing template is restored; a differing one may be newer.
          ...(typeof path === 'string' && { files: [path] }),
        };
      },
      apply: async () => {
        await ensureGlobalTemplates();
      },
    },
    {
      id: 'global_identity',
      repair: 'report',
      detect: async () => {
        const { status, message, fix } = checkGlobalIdentity();
        return status === 'passed' ? null : { message, fix: fix ?? 'cleo upgrade' };
      },
    },
    {
      id: 'global_instructions',
      repair: 'report',
      detect: async () => {
        const failed = (await checkGlobalInstructionDelivery()).find((c) => c.status !== 'passed');
        return failed
          ? { message: failed.message, fix: failed.fix ?? 'cleo doctor global-delivery --repair' }
          : null;
      },
    },
    storeCheck(
      'global_store',
      resolveDualScopeDbPath('global'),
      'cleo doctor repair-store --global',
    ),
  ];
  try {
    for (const project of await registeredProjectPaths(resolveDualScopeDbPath('global'))) {
      if (!existsSync(project)) continue;
      const fix = `cd ${shellQuote(project)} && cleo doctor repair-store`;
      try {
        const dbPath = join(resolveCleoDir(project), 'cleo.db');
        checks.push(storeCheck(`${STORE_CHECK_PREFIX}${dbPath}`, dbPath, fix));
      } catch {
        // No CLEO project there any more: `cleo doctor projects` reports it.
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    checks.push({
      id: 'project_registry',
      repair: 'report',
      detect: async () => {
        // @sync-invariant none:local-only a read-only probe that could not tell; no row is written
        if (!DAMAGE.test(message)) throw new Error(message);
        return {
          message: `the project registry cannot be read: ${message}`,
          fix: 'cleo doctor repair-store --global',
        };
      },
    });
  }
  return checks;
}

/** Copy the files a repair may write. */
function takeBackup(stateDir: string, id: string, files: readonly string[]): StewardBackup {
  const dir = join(stateDir, 'backups', id.replace(/[^\w-]/g, '_'));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    cleoVersion: getCleoVersion(),
    files: files.map((path, index) => {
      if (!existsSync(path)) return { path, copy: null };
      copyFileSync(path, join(dir, String(index)));
      return { path, copy: String(index) };
    }),
  };
}

/** Put every file back as it was when the backup was taken. */
function restoreBackup(backup: StewardBackup): void {
  for (const { path, copy } of backup.files) {
    if (copy === null) {
      rmSync(path, { force: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(join(backup.dir, copy), path);
  }
}

/** Error text of a thrown value. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether a check's backoff and attempt limit allow another repair now. */
function mayRepair(state: StewardCheckState, now: number): boolean {
  const attempts = state.attempts ?? 0;
  if (attempts >= STEWARD_REPAIR_MAX_ATTEMPTS) return false;
  if (attempts === 0) return true;
  const wait = STEWARD_REPAIR_BACKOFF_MS * 2 ** (attempts - 1);
  return now - Date.parse(state.attemptedAt ?? '') >= wait;
}

/** Run one check and, when allowed, its repair. `save` persists the record. */
async function runCheck(
  check: StewardCheck,
  state: StewardCheckState,
  context: {
    stateDir: string;
    dryRun: boolean;
    now: () => number;
    repairRefusal: () => string | null;
    save: () => Promise<void>;
  },
): Promise<StewardCheckOutcome> {
  const { id } = check;
  const { now, save } = context;
  let finding: StewardFinding | null;
  try {
    finding = await check.detect();
    // A pass was killed in this repair. Keep the files when they are good now
    // (the repair finished, or something newer replaced them), else undo it,
    // unless CLEO changed since: its files may be newer than the backup.
    // Undoing writes machine files, so it needs the same permission as a repair.
    const mayUndo = finding === null || context.repairRefusal() === null;
    if (state.pending && !context.dryRun && mayUndo) {
      if (finding !== null && state.pending.cleoVersion === getCleoVersion()) {
        restoreBackup(state.pending);
        state.repairError = 'the pass was killed during the repair';
        finding = await check.detect();
      }
      delete state.pending;
      await save();
    }
  } catch (err) {
    state.inconclusive = errorText(err);
    // Counts as this check's turn, so a check that always throws cannot starve the others.
    state.checkedAt = new Date(now()).toISOString();
    return { id, status: 'inconclusive', message: state.inconclusive };
  }

  const at = new Date(now()).toISOString();
  state.checkedAt = at;
  delete state.inconclusive;
  if (finding === null) {
    delete state.finding;
    state.healthySince ??= at;
    if (now() - Date.parse(state.healthySince) >= STEWARD_REPAIR_RESET_MS) {
      delete state.attempts;
      delete state.attemptedAt;
      delete state.repairError;
    }
    return { id, status: 'healthy' };
  }

  const { message, fix, files } = finding;
  delete state.healthySince;
  state.finding = { message, fix, since: state.finding?.since ?? at };
  const found: StewardCheckOutcome = { id, status: 'found', message, fix };
  if (check.repair !== 'auto' || !check.apply || !files?.length) return found;
  if (!mayRepair(state, now()) || context.repairRefusal() !== null) return found;
  if (context.dryRun) return { ...found, status: 'would-repair' };

  // Counted before the backup, so one that fails backs off like any other attempt.
  state.attempts = (state.attempts ?? 0) + 1;
  state.attemptedAt = at;
  let backup: StewardBackup;
  try {
    backup = takeBackup(context.stateDir, id, files);
  } catch (err) {
    state.repairError = `the backup failed: ${errorText(err)}`;
    return { ...found, message: `${message} (not repaired: ${state.repairError})` };
  }
  state.pending = backup;
  await save();
  let failure: string | null;
  try {
    await check.apply();
    const left = await check.detect();
    failure = left === null ? null : `still failing after the repair: ${left.message}`;
  } catch (err) {
    failure = errorText(err);
  }
  if (failure !== null) {
    // A throw here keeps the journal, so the next pass restores again.
    restoreBackup(backup);
    delete state.pending;
    state.repairError = failure;
    return { ...found, status: 'undone', message: `${message} (repair undone: ${failure})` };
  }
  delete state.pending;
  delete state.finding;
  delete state.repairError;
  state.repaired = { at, message };
  return { id, status: 'repaired', message };
}

/** Run every due check, oldest first, until the budget is used. */
async function runDue(options: StewardCheckOptions, stateDir: string): Promise<StewardCheckResult> {
  const now = options.now ?? Date.now;
  const dryRun = options.dryRun === true;
  const checks = options.checks ?? (await defaultStewardChecks());
  const record = readStewardChecks(stateDir);
  const save = async (): Promise<void> => {
    if (!dryRun) await atomicWriteJson(stewardCheckRecordPath(stateDir), record);
  };

  // Forget stores that are gone, unless the registry could not be read.
  const ids = new Set(checks.map((check) => check.id));
  if (!ids.has('project_registry')) {
    for (const id of Object.keys(record)) if (!ids.has(id)) delete record[id];
  }

  const checkedAt = (check: StewardCheck): number =>
    Date.parse(record[check.id]?.checkedAt ?? '') || 0;
  const due = checks.filter((check) => {
    const state = record[check.id];
    if (!check.intervalMs || !state || state.finding || state.inconclusive) return true;
    return now() - checkedAt(check) >= check.intervalMs;
  });
  // Checks that run every pass first, then the longest unchecked.
  due.sort(
    (a, b) =>
      Number(a.intervalMs !== undefined) - Number(b.intervalMs !== undefined) ||
      checkedAt(a) - checkedAt(b),
  );

  const startedAt = now();
  const outcomes: StewardCheckOutcome[] = [];
  const remaining: string[] = [];
  const repairRefusal = options.repairRefusal ?? (() => cliRefusal(defaultStewardUnitEnv()));
  for (const check of due) {
    if (now() - startedAt >= (options.budgetMs ?? STEWARD_CHECK_BUDGET_MS)) {
      remaining.push(check.id);
      continue;
    }
    const state = record[check.id] ?? {};
    record[check.id] = state;
    try {
      outcomes.push(await runCheck(check, state, { stateDir, dryRun, now, repairRefusal, save }));
    } catch (err) {
      // One broken check never stops the others.
      outcomes.push({ id: check.id, status: 'inconclusive', message: errorText(err) });
    }
    await save();
  }
  return { dryRun, checks: outcomes, remaining };
}

/**
 * Check CLEO's own integrity, repair what is safe, and record the rest. Never
 * throws: a self-check that cannot run says so in `error`.
 *
 * @param options - Dry run, and overrides of the machine's defaults.
 * @returns What each check found and what was done about it.
 * @example
 * ```ts
 * const { checks } = await runStewardChecks({ dryRun: true });
 * ```
 */
export async function runStewardChecks(
  options: StewardCheckOptions = {},
): Promise<StewardCheckResult> {
  const stateDir = options.stateDir ?? stewardStateDir();
  try {
    if (options.dryRun) return await runDue(options, stateDir);
    mkdirSync(stateDir, { recursive: true });
    // An integrity check blocks the event loop, so the lock must outlive it.
    return await withLock(stewardCheckRecordPath(stateDir), () => runDue(options, stateDir), {
      stale: 10 * 60 * 1000,
      retries: 0,
      onCompromised: () => {},
    });
  } catch (err) {
    return { dryRun: options.dryRun === true, checks: [], remaining: [], error: errorText(err) };
  }
}
