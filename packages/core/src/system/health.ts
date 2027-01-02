/**
 * System health checks core module.
 * @task T4783
 * @task T4795
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join } from 'node:path';
import type { DependencyReport } from '@cleocode/contracts';
import { boundedExecOptions, findOnPath, readDeclaredProjectIdentity } from '@cleocode/paths';
import {
  checkRuntimeFileHistory,
  checkTrackedCleoRuntime,
  untrackCleoRuntimeFiles,
} from '../doctor/cleo-runtime-tracking.js';
import { checkCloudSyncedProject } from '../doctor/cloud-sync-folder.js';
import { rowIdentityDoctorCheck } from '../doctor/row-identity.js';
import { stuckProcessesDoctorCheck } from '../doctor/stuck-processes.js';
import { syncSealerDoctorCheck } from '../doctor/sync-sealer.js';
import { syncTriggersDoctorCheck } from '../doctor/sync-triggers.js';
import { twinCollapseDoctorCheck } from '../doctor/twin-collapse.js';
import { CleoError } from '../errors.js';
import { checkGitHooks, type HookCheckResult } from '../hooks.js';
import {
  checkCaampBinary,
  checkGlobalInstructionDelivery,
  checkHarnessInstructions,
  checkInjection,
} from '../injection.js';
import { shellQuote } from '../lib/shell-quote.js';
import { findActiveLogFile, resolveLoggerConfig } from '../logger.js';
import type { MbxRunner } from '../orchestrate/agentmbx.js';
import type { HostStepRunner } from '../orchestrate/agentmbx-host.js';
import {
  getAgentsHome,
  getCleoHome,
  isProjectInitialized,
  recordProjectEncounter,
  resolveOrCwd,
} from '../paths.js';
import { getSystemInfo, type SystemInfo } from '../platform.js';
import {
  checkBrainDb,
  checkCleoStructure,
  checkConfig,
  checkGlobalHome,
  checkGlobalTemplates,
  checkLogDir,
  checkMemoryBridge,
  checkNexusBridge,
  checkProjectContext,
  checkProjectInfo,
  checkSqliteDb,
  ensureCleoStructure,
  ensureGlobalScaffold,
} from '../scaffold.js';
import { checkGlobalSchemas, type CheckResult as SchemaCheckResult } from '../schema-management.js';
import { checkpointGitDir } from '../store/checkpoint-git-dir.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  DEPENDENCY_CYCLE_CODE,
  type DependencyEdge,
  detectDependencyCycles,
} from '../store/dependency-cycles.js';
import {
  type CheckResult,
  checkAffectedTestScope,
  checkCanonicalRcasdPaths,
  checkCiSatisfies,
  checkCleoGitignore,
  checkCoreFilesNotIgnored,
  checkLegacyAgentOutputs,
  checkNodeVersion,
  checkProjectIdentity,
  checkProjectNameDrift,
  checkRootGitignore,
  checkStagedCleoState,
  checkVitalFilesTracked,
} from '../validation/doctor/checks.js';
import type { TaskBackupSearch } from './backup.js';
import { checkAllDependencies } from './dependencies.js';
import { assessLegacyJson, checkStorageMigration } from './storage-preflight.js';

// NOTE on storage-migration preflight consolidation (T511):
// `checkStorageMigration` lives in ./storage-preflight.ts and is the single
// source of truth. Both `self-update.ts` and `upgrade.ts` import it from
// `@cleocode/core/internal`.  No duplication exists — this comment documents
// that the consolidation is already in place.

const _require = createRequire(import.meta.url);

type SqliteModule = typeof import('node:sqlite');
const databaseSyncCtor = (() => {
  try {
    return (_require('node:sqlite') as SqliteModule).DatabaseSync;
  } catch {
    return null;
  }
})();

/** Stale JSON files that should not exist alongside tasks.db (ADR-006). */
const STALE_JSON_FILES = ['todo.json', 'sessions.json', 'todo-archive.json'] as const;

/** Result of {@link checkStructuredLog}. */
interface StructuredLogStatus {
  /** Whether a dated log file exists for the configured path. */
  present: boolean;
  /** One-line message naming the file found, or the path that was expected. */
  message: string;
}

/**
 * Look for the structured log the file logger writes (T14641). The logger
 * never writes the configured path (`logs/cleo.log`) itself, only its dated
 * `cleo.<yyyy-MM-dd>.<n>.log` files, so this reads the same merged settings
 * as the logger and looks for the newest dated file.
 */
function checkStructuredLog(cleoDir: string): StructuredLogStatus {
  const logPath = join(cleoDir, resolveLoggerConfig(cleoDir).filePath);
  const active = findActiveLogFile(logPath);
  if (active) return { present: true, message: `structured log present: ${active}` };
  const ext = extname(logPath);
  const pattern = `${basename(logPath, ext)}.<yyyy-MM-dd>.<n>${ext}`;
  return {
    present: false,
    message: `structured log not found: no ${pattern} in ${dirname(logPath)}`,
  };
}

/**
 * Stored dependency cycles, read-only (T12886). `cleo doctor` exits 2 while
 * one remains; this check is the machine-readable reason in its JSON.
 */
function checkDependencyCycles(dbPath: string): HealthCheck | null {
  if (!databaseSyncCtor) return null;
  try {
    const db = new databaseSyncCtor(dbPath, { readOnly: true });
    let edges: DependencyEdge[] = [];
    try {
      const table = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='tasks_task_dependencies'",
        )
        .get() as { name?: string } | undefined;
      if (!table?.name) return null;
      edges = (
        db.prepare('SELECT task_id, depends_on FROM tasks_task_dependencies').all() as Array<{
          task_id: string;
          depends_on: string;
        }>
      ).map((row) => ({ taskId: row.task_id, dependsOn: row.depends_on }));
    } finally {
      db.close();
    }
    const report = detectDependencyCycles(edges);
    const cycleCount = report.components.length;
    if (cycleCount === 0) {
      return {
        name: 'dependency_cycles',
        status: 'pass',
        message: `no dependency cycles (${report.edgeCount} edge(s))`,
        details: { cycleCount: 0, edgeCount: report.edgeCount },
      };
    }
    return {
      name: 'dependency_cycles',
      status: 'fail',
      message:
        `${DEPENDENCY_CYCLE_CODE}: ${cycleCount} stored dependency cycle(s); cleo doctor exits 2. ` +
        'Review the repair plan: cleo doctor dep-cycles',
      details: {
        code: DEPENDENCY_CYCLE_CODE,
        exitCode: 2,
        cycleCount,
        edgeCount: report.edgeCount,
        cycles: report.components.map((c) => c.cycle),
        repairPlan: report.repairPlan.map((r) => r.command),
      },
    };
  } catch {
    return null;
  }
}

/** The first few items of a list for a one-line message; `details` carries them all. */
function firstFew(items: string[]): string {
  const shown = items.slice(0, 3).join('; ');
  return items.length > 3 ? `${shown}; and ${items.length - 3} more` : shown;
}

/** Saga invariant violations (ADR-073), each with its repair command (T16481). */
async function checkSagaHierarchy(projectRoot: string): Promise<HealthCheck> {
  const name = 'saga_hierarchy';
  try {
    const { auditSagaHierarchy } = await import('../doctor/saga-audit.js');
    const { sagas, count } = await auditSagaHierarchy(projectRoot);
    if (count === 0)
      return { name, status: 'pass', message: `no saga violations (${sagas.length} saga(s))` };
    const violations = sagas
      .flatMap((saga) => saga.violations)
      .filter((violation) => violation.kind !== 'auto-close-drift');
    return {
      name,
      status: 'fail',
      message: `${count} saga violation(s): ${firstFew(violations.map((v) => v.message))}`,
      details: { count, violations },
    };
  } catch (error) {
    return {
      name,
      status: 'info',
      message: `saga audit did not run: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Open conflicts of `cleo migrate agents-v2`, each with its repair command (T16481). */
async function checkAgentMigrationConflicts(projectRoot: string): Promise<HealthCheck> {
  const name = 'agent_migration_conflicts';
  try {
    const { readMigrationConflicts } = await import('../doctor/agent-migration-conflicts.js');
    const conflicts = readMigrationConflicts(projectRoot);
    if (conflicts.length === 0)
      return { name, status: 'pass', message: 'no agent migration conflicts' };
    const repairs = conflicts.map((c) => `cleo agent install --force ${shellQuote(c.filePath)}`);
    return {
      name,
      status: 'fail',
      message:
        `${conflicts.length} agent file(s) differ from the registry. Keep the file with: ` +
        `${firstFew(repairs)}. Or remove it. Then run: cleo migrate agents-v2`,
      details: { count: conflicts.length, conflicts, repairs },
    };
  } catch (error) {
    return {
      name,
      status: 'info',
      message: `agent migration log not read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function checkAuditLogAvailability(dbPath: string): HealthCheck {
  if (!databaseSyncCtor) {
    return {
      name: 'audit_log',
      status: 'warn',
      message: 'audit_log check unavailable: node:sqlite runtime not found',
    };
  }

  try {
    const db = new databaseSyncCtor(dbPath, { readOnly: true });
    try {
      const tableRow = db
        // T13777: the audit (dispatch and task mutations) lives in tasks_audit_log.
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks_audit_log'")
        .get() as { name?: string } | undefined;

      if (!tableRow?.name) {
        return {
          name: 'audit_log',
          status: 'fail',
          message: 'audit_log table missing from tasks.db (run: cleo upgrade)',
        };
      }

      const countRow = db.prepare('SELECT COUNT(1) AS count FROM tasks_audit_log').get() as
        | { count?: number }
        | undefined;
      return {
        name: 'audit_log',
        status: 'pass',
        message: `audit_log table available (${countRow?.count ?? 0} rows)`,
      };
    } finally {
      db.close();
    }
  } catch {
    return {
      name: 'audit_log',
      status: 'warn',
      message: 'Unable to validate audit_log availability from tasks.db',
    };
  }
}

export interface HealthCheck {
  name: string;
  /** `info`: the check could not complete (coverage missing, T14549) — never a pass. */
  status: 'pass' | 'warn' | 'fail' | 'info';
  message?: string;
  /** Machine-readable detail for checks that carry more than a message (T12886). */
  details?: Record<string, unknown>;
}

export interface HealthResult {
  overall: 'healthy' | 'warning' | 'error';
  checks: HealthCheck[];
  version: string;
  installation: 'ok' | 'degraded';
}

export interface DiagnosticsCheck {
  name: string;
  /** `info`: the check could not complete (counted in `total`, never as passed; T14549). */
  status: 'pass' | 'warn' | 'fail' | 'info';
  details?: string;
  fix?: string;
}

export interface DiagnosticsResult {
  timestamp: string;
  checks: DiagnosticsCheck[];
  summary: {
    total: number;
    passed: number;
    warned: number;
    failed: number;
  };
}

// SSoT-EXEMPT:engine-migration-T1571
/**
 * Count the tasks the store actually serves. Since E6-L1 (T11521) task reads and
 * writes use tasks_tasks. The legacy bare tasks table is dead for them, but it is
 * NOT always empty: stores that began as a copy of a pre-consolidation tasks.db
 * keep stale rows there (cleocode had 117, llmtxt 848). So when tasks_tasks
 * exists its count alone decides, and the legacy table is read only when
 * tasks_tasks does not exist. Taking the larger of the two would let stale
 * legacy rows hide a wiped tasks_tasks (T14858).
 */
export function countStoredTasks(db: {
  prepare(sql: string): { get(...args: unknown[]): unknown };
}): number {
  const count = (table: 'tasks_tasks' | 'tasks'): number | null => {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(table) as { name?: string } | undefined;
    if (!exists?.name) return null;
    const row = db.prepare('SELECT COUNT(*) as cnt FROM ' + table).get() as
      | { cnt?: number }
      | undefined;
    return row?.cnt ?? 0;
  };
  const live = count('tasks_tasks');
  if (live !== null) return live;
  return count('tasks') ?? 0;
}

/**
 * Count the tasks in the store file. A read-only store in WAL mode opens only
 * immutably; with commits waiting in its WAL the probe has already said that it
 * cannot be checked (T16481).
 */
async function countTasksIn(dbPath: string, readOnly: boolean): Promise<number> {
  const { openCleoDbImmutable, openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
  const count = (open: () => ReturnType<typeof openCleoDbSnapshot>): number => {
    const store = open();
    try {
      return countStoredTasks(store.db);
    } finally {
      store.close();
    }
  };
  try {
    return count(() => openCleoDbSnapshot(dbPath, { applyPragmas: false }));
  } catch (error) {
    if (!readOnly) throw error;
    return count(() => openCleoDbImmutable(dbPath));
  }
}

/** Entries of `.cleo/` that git carries to a clone, and the log that doctor itself writes. */
const CLONED_CLEO_ENTRIES = new Set([
  '.gitignore',
  'DATA-SAFETY-IMPLEMENTATION-SUMMARY.md',
  'adrs',
  'agent-outputs',
  'logs',
  'owner-settings.json',
  'project-context.json',
  'project-id',
  'project.json',
  'setup-otel.sh',
  'worktree-include',
]);

/** Names that only a store leaves, even where git tracks them. */
const STORE_ENTRY = /\.db\b|^\.?backups$|^blobs$|^quarantine$/;

/**
 * Whether a project without a store is a fresh clone (T16481): it declares its
 * identity, and `.cleo/` holds nothing but what git brought.
 */
function isFreshClone(projectRoot: string): boolean {
  const cleoDir = join(projectRoot, '.cleo');
  if (!existsSync(join(cleoDir, 'project.json'))) return false;
  try {
    const rest = readdirSync(cleoDir).filter((name) => !CLONED_CLEO_ENTRIES.has(name));
    if (rest.length === 0) return true;
    if (rest.some((name) => STORE_ENTRY.test(name))) return false;
    const tracked = execFileSync(
      'git',
      ['ls-files', '-z', '--', '.cleo'],
      boundedExecOptions({
        cwd: projectRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).split('\0');
    return rest.every((name) =>
      tracked.some((path) => path === `.cleo/${name}` || path.startsWith(`.cleo/${name}/`)),
    );
  } catch {
    return false;
  }
}

/**
 * What doctor says of a project without a store (T16481). A fresh clone is a
 * warning. What only git brought looks the same after `git clean -x`, so the
 * registry of this device decides: a store it knew at this path is a loss.
 */
async function checkMissingStore(projectRoot: string): Promise<HealthCheck> {
  const name = 'tasks_db';
  const restore =
    `cleo cloud restore ${shellQuote(readDeclaredProjectIdentity(projectRoot)?.name ?? basename(projectRoot))} ` +
    '(or its id from cleo cloud projects)';
  const linked = existsSync(join(projectRoot, '.cleo', 'nexus-link.json'));
  if (!isFreshClone(projectRoot)) {
    const { findTaskBackup } = await import('./backup.js');
    const search = await findTaskBackup(projectRoot).catch(() => null);
    const local = search === null || search.total === 0 ? '' : `. ${describeTaskBackup(search)}`;
    const cloud = search?.best
      ? `. The project is also linked to Cleo Nexus, which may hold newer tasks: ${restore}. That refuses once a store here holds data`
      : `. The project is linked to Cleo Nexus. Run first: ${restore}`;
    return {
      name,
      status: 'fail',
      message: `tasks.db not found${local}${linked ? cloud : ''}`,
    };
  }
  const next =
    `If the project is in Cleo Nexus, run first: ${restore}. It refuses once a new store holds ` +
    'data of its own. Otherwise run: cleo init';
  const [{ formerStoreAt }, { resolveDualScopeDbPath }, { getStableDeviceId }] = await Promise.all([
    import('../store/relocated-store-guard.js'),
    import('../store/dual-scope-db.js'),
    import('../llm/stable-device-id.js'),
  ]);
  const former = formerStoreAt(resolveDualScopeDbPath('global'), projectRoot, getStableDeviceId());
  if (former === null)
    return {
      name,
      status: 'warn',
      message: `No store here: a fresh clone, or everything that git ignores was deleted. ${next}`,
    };
  if (former.movedTo !== null)
    return {
      name,
      status: 'warn',
      message: `No store here: the store of this project on this computer is now in ${former.movedTo}. Work there`,
    };
  if (former.recloned)
    return {
      name,
      status: 'warn',
      message: `No store here: a new clone. The store that this computer had at this path (known since ${former.since}) is gone with the old folder. ${next}`,
    };
  // A CI workspace is made or cleaned anew for each run, so there it is no loss.
  if (!['', '0', 'false'].includes((process.env['CI'] ?? '').trim().toLowerCase()))
    return {
      name,
      status: 'warn',
      message: `No store here, and this computer had one at this path (known since ${former.since}). CI is set, so doctor takes this for a new or cleaned workspace. ${next}`,
    };
  return {
    name,
    status: 'fail',
    message:
      `The store and its backups are gone: this computer had a store at this path (known since ${former.since}; ` +
      'see cleo nexus projects list), and .cleo/ holds only what git tracks, as after git clean -x. ' +
      `Look for .cleo/cleo.db in your own backups of this folder. ${next}`,
    details: { knownSince: former.since },
  };
}

/** How doctor names the backup that brings the tasks back, or why it names none (T16812). */
function describeTaskBackup({ total, best, passedOver, unchecked }: TaskBackupSearch): string {
  const parts: string[] = [];
  if (best === null) {
    if (passedOver === null) return `None of its ${total} backup(s) holds a task`;
    parts.push(
      `No backup that can be used holds a task. Not named, because it cannot be used: ${passedOver}`,
    );
  } else {
    parts.push(
      `Latest with tasks: ${best.backupId} (${best.timestamp}, ${best.tasks} task(s)` +
        `${best.ownIdentity ? '' : '; it does not record which project it is of'})`,
    );
    if (best.warnings.length > 0)
      parts.push(
        `Its restore brings the tasks back, but ends as partial: ${best.warnings.join('; ')}`,
      );
    if (passedOver !== null) parts.push(`A newer one is not named: ${passedOver}`);
  }
  if (unchecked !== null)
    parts.push(
      `${unchecked.count} more that may hold tasks were not checked, because the ones before them ` +
        `failed (check the newest of them: ${unchecked.command} --dry-run)`,
    );
  parts.push(
    best === null
      ? 'See every backup: cleo backup list'
      : `Preview the restore: ${best.command} --dry-run (then run it without --dry-run)`,
  );
  return parts.join('. ');
}

/**
 * Whether a restore put the empty store there (T16812): its record says that it
 * placed no task, the best backup is the store it replaced, this is still the
 * file it placed, and no task was made in it since.
 */
async function emptiedByRestore(
  dbPath: string,
  { best, passedOver }: TaskBackupSearch,
): Promise<boolean> {
  if (!best?.backupId.startsWith('pre-restore-') || passedOver !== null) return false;
  const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
  const { readStoreRestoreIntentMarker } = await import('../store/restore-marker.js');
  // By any path: the record stays true when the project moves.
  const marker = readStoreRestoreIntentMarker(dbPath, true);
  const intent = marker?.state === 'committed' ? marker.intent : null;
  if (intent?.tasks !== 0 || intent.restoredAt !== best.timestamp) return false;
  // The file is staged before the restore records its time; 0 where the disk keeps no birth time.
  const { birthtimeMs } = statSync(dbPath);
  if (birthtimeMs === 0 || birthtimeMs > Date.parse(intent.restoredAt)) return false;
  let store: ReturnType<typeof openCleoDbSnapshot> | undefined;
  try {
    store = openCleoDbSnapshot(dbPath, { applyPragmas: false });
    return (
      store.db
        .prepare(
          "SELECT 1 FROM tasks_audit_log WHERE task_id GLOB 'T[0-9]*' AND julianday(timestamp) > julianday(?) LIMIT 1",
        )
        .get(intent.restoredAt) === undefined
    );
  } catch {
    return false;
  } finally {
    store?.close();
  }
}

/**
 * The wipe guard for a store with no tasks (T724). A session that ends before the
 * first task leaves a backup without one, so only a backup that holds tasks, or
 * one that cannot be used, is an alert (T16481).
 */
async function checkEmptyStoreBackups(projectRoot: string, dbPath: string): Promise<HealthCheck> {
  const name = 'tasks_wipe_guard';
  const { findTaskBackup } = await import('./backup.js');
  const search = await findTaskBackup(projectRoot);
  if (search.total === 0)
    return {
      name,
      status: 'warn',
      message:
        'tasks.db has 0 tasks and no backups of this project exist (fresh install or data loss without backup recovery).',
    };
  if (search.best === null && search.passedOver === null)
    return {
      name,
      status: 'warn',
      message: `tasks.db has 0 tasks, and none of its ${search.total} backup(s) holds one (new project).`,
    };
  if (search.best !== null && (await emptiedByRestore(dbPath, search)))
    return {
      name,
      status: 'warn',
      message:
        `tasks.db has 0 tasks because a restore put a store without tasks here at ${search.best.timestamp}. ` +
        `The store it replaced is kept: ${search.best.backupId} (${search.best.tasks} task(s)). ` +
        `To get it back: ${search.best.command}`,
    };
  return {
    name,
    status: 'fail',
    message:
      `WIPE ALERT: tasks.db has 0 tasks but ${search.total} backup(s) exist. Probable data loss. ` +
      `${describeTaskBackup(search)} (T724)`,
  };
}

/** Run system health checks (SQLite-first per ADR-006). */
export async function getSystemHealth(
  projectRoot: string,
  opts?: { detailed?: boolean },
): Promise<HealthResult> {
  const cleoDir = join(projectRoot, '.cleo');
  const checks: HealthCheck[] = [];

  // Check .cleo directory
  if (existsSync(cleoDir)) {
    checks.push({ name: 'cleo_dir', status: 'pass', message: '.cleo directory exists' });
  } else {
    checks.push({ name: 'cleo_dir', status: 'fail', message: '.cleo directory not found' });
  }

  // Check the tasks-domain DB via integrity probe (T929 — size-only check
  // misdetected corrupted DBs). probeDb runs PRAGMA integrity_check and catches
  // non-SQLite files that open() rejects.
  // E6-L1 (T11521): the tasks domain now lives in the consolidated `cleo.db`
  // (opened via openDualScopeDb('project')), not the legacy `tasks.db`.
  const dbPath = join(cleoDir, 'cleo.db');
  // T14751: the maintenance check reads attempt rows only from a store this probe passed.
  let storeProbeOk = false;
  let readOnly = false;
  {
    const { probeDb } = await import('./project-health.js');
    const probe = await probeDb(dbPath);
    readOnly = probe.readOnly === true && !probe.unchecked;
    if (!probe.exists) {
      checks.push(await checkMissingStore(projectRoot));
    } else if (probe.unchecked) {
      checks.push({
        name: 'tasks_db',
        status: 'info',
        message: `cannot check tasks.db: it is read-only here, and its WAL holds commits that need a writable .cleo (${probe.error ?? 'open failed'})`,
      });
    } else if (!probe.sqliteOpenable) {
      checks.push({
        name: 'tasks_db',
        status: 'fail',
        message: `tasks.db is not a valid SQLite database: ${probe.error ?? 'open failed'}`,
      });
    } else if (!probe.integrityOk) {
      checks.push({
        name: 'tasks_db',
        status: 'fail',
        message: `tasks.db integrity_check failed: ${probe.error ?? 'unknown error'}`,
      });
    } else if (probe.sizeBytes === 0) {
      checks.push({ name: 'tasks_db', status: 'warn', message: 'tasks.db exists but is empty' });
    } else {
      // The checks behind this flag open the store, which needs a writable one.
      storeProbeOk = !probe.readOnly;
      checks.push({
        name: 'tasks_db',
        status: 'pass',
        message: `tasks.db: ${probe.sizeBytes} bytes, integrity ok${probe.readOnly ? ' (read-only: the checks that open the store are left out)' : ''}`,
      });
    }
  }

  if (existsSync(dbPath)) {
    checks.push(checkAuditLogAvailability(dbPath));
    const cycles = checkDependencyCycles(dbPath);
    if (cycles) checks.push(cycles);
    // T14856: flag a bloated store before it aborts a command (read-only).
    const { keptBackupsHealthCheck, storeSizeHealthCheck } = await import('./store-size-check.js');
    checks.push(await storeSizeHealthCheck(projectRoot));
    // T16713: kept backups never rotate, so say how much they hold.
    const kept = keptBackupsHealthCheck([
      join(cleoDir, 'backups', 'sqlite'),
      join(getCleoHome(), 'backups', 'sqlite'),
    ]);
    if (kept) checks.push(kept);
  }
  const { evidenceSizeHealthCheck } = await import('./store-size-check.js');
  const evidence = evidenceSizeHealthCheck();
  if (evidence) checks.push(evidence);

  // T724 safeguard: detect tasks.db wipe — zero tasks but backups exist indicates
  // a recent accidental wipe. Fires a critical warning so the operator can restore
  // before data loss is compounded (e.g., new tasks written to empty DB overwrite
  // the backup window).
  if (existsSync(dbPath)) {
    try {
      const taskCount = await countTasksIn(dbPath, readOnly);

      if (taskCount === 0) {
        checks.push(await checkEmptyStoreBackups(projectRoot, dbPath));
      } else {
        checks.push({
          name: 'tasks_wipe_guard',
          status: 'pass',
          message: `tasks.db integrity: ${taskCount} task(s) present`,
        });
      }
    } catch (error) {
      // Every command refuses such a store, and only the operator can end that.
      if (error instanceof CleoError && error.codeName === 'E_STORE_RESTORING')
        checks.push({
          name: 'interrupted_restore',
          status: 'fail',
          message: `${error.message}. Fix: ${error.fix}`,
        });
      checks.push({
        name: 'tasks_wipe_guard',
        status: 'info',
        message: `not checked whether tasks were lost: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // Check signaldock.db with schema health (local agent messaging per T225)
  const sdDbPath = join(cleoDir, 'signaldock.db');
  if (existsSync(sdDbPath)) {
    try {
      const { DatabaseSync: SdDb } = _require('node:sqlite') as {
        DatabaseSync: new (
          path: string,
        ) => {
          prepare(sql: string): { get(...args: unknown[]): unknown };
          close(): void;
        };
      };
      const sdDb = new SdDb(sdDbPath);
      try {
        const tables = sdDb
          .prepare(
            "SELECT COUNT(*) as count FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_signaldock%'",
          )
          .get() as { count: number };
        const journalMode = sdDb.prepare('PRAGMA journal_mode').get() as {
          journal_mode: string;
        };
        let schemaVersion = 'unknown';
        try {
          const meta = sdDb
            .prepare("SELECT value FROM _signaldock_meta WHERE key = 'schema_version'")
            .get() as { value: string } | undefined;
          schemaVersion = meta?.value ?? 'unknown';
        } catch {
          /* meta table may not exist */
        }
        checks.push({
          name: 'signaldock_db',
          status: tables.count >= 20 ? 'pass' : 'warn',
          message: `signaldock.db: ${tables.count} tables, ${journalMode.journal_mode}, v${schemaVersion}`,
        });
      } finally {
        sdDb.close();
      }
    } catch {
      checks.push({
        name: 'signaldock_db',
        status: 'pass',
        message: `signaldock.db: ${statSync(sdDbPath).size} bytes`,
      });
    }
  } else {
    checks.push({
      name: 'signaldock_db',
      status: 'warn',
      message: 'signaldock.db not found. Run: cleo init',
    });
  }

  // Check config.json (config remains JSON per ADR-006)
  const configPath = join(cleoDir, 'config.json');
  if (existsSync(configPath)) {
    try {
      JSON.parse(readFileSync(configPath, 'utf-8'));
      checks.push({ name: 'config_json', status: 'pass', message: 'config.json is valid JSON' });
    } catch {
      checks.push({
        name: 'config_json',
        status: 'warn',
        message: 'config.json is not valid JSON',
      });
    }
  } else {
    checks.push({ name: 'config_json', status: 'warn', message: 'config.json not found' });
  }

  // T12353 / ADR-094: tracked write-once identity vs project-info.json.
  {
    const { inspectProjectIdentity } = await import('../doctor/project-identity.js');
    const identity = inspectProjectIdentity(projectRoot);
    if (identity.state !== 'uninitialized') {
      checks.push({
        name: 'project_identity',
        status:
          identity.state === 'ok'
            ? 'pass'
            : identity.state === 'conflict' || identity.state === 'invalid'
              ? 'fail'
              : 'warn',
        message: identity.remedy ? `${identity.message} Run: ${identity.remedy}` : identity.message,
      });
    }
  }

  // T14549: store-corruption causes — git-tracked .cleo runtime files, the
  // commits that added them, and a project inside a cloud-synced folder.
  for (const result of [
    checkTrackedCleoRuntime(projectRoot),
    checkRuntimeFileHistory(projectRoot),
    checkCloudSyncedProject(projectRoot),
  ]) {
    // `info` is either "not a git repository" (nothing to report) or a check
    // that could not complete (`details.incomplete`), which is surfaced.
    const incomplete = result.status === 'info' && result.details['incomplete'] === true;
    if (result.status === 'info' && !incomplete) continue;
    checks.push({
      name: result.id,
      status: incomplete
        ? 'info'
        : result.status === 'passed'
          ? 'pass'
          : result.status === 'warning'
            ? 'warn'
            : 'fail',
      message: result.fix ? `${result.message}. Fix: ${result.fix}` : result.message,
      details: result.details,
    });
  }

  // T15350: macOS Spotlight indexing on CLEO worktree/home roots (read-only).
  if (process.platform === 'darwin') {
    const { checkSpotlightWorktreeRoots } = await import('../doctor/spotlight.js');
    const spotlight = await checkSpotlightWorktreeRoots();
    const incomplete = spotlight.status === 'info' && spotlight.details['incomplete'] === true;
    checks.push({
      name: spotlight.id,
      status: incomplete
        ? 'info'
        : spotlight.status === 'passed'
          ? 'pass'
          : spotlight.status === 'warning'
            ? 'warn'
            : 'fail',
      message: spotlight.fix ? `${spotlight.message}. Fix: ${spotlight.fix}` : spotlight.message,
      details: spotlight.details,
    });
  }

  // T13125: is tool:test evidence scoped to the affected packages, or does
  // every verify run the whole workspace suite? An `info` proposal (a derived
  // affectedCommand to pin) passes; a workspace with no scope at all warns.
  {
    const scope = checkAffectedTestScope(projectRoot);
    checks.push({
      name: 'affected_test_scope',
      status: scope.status === 'warning' || scope.status === 'failed' ? 'warn' : 'pass',
      message: scope.fix ? `${scope.message} Fix: ${scope.fix}` : scope.message,
      details: scope.details,
    });
  }

  // Check for stale JSON files alongside tasks.db
  if (existsSync(dbPath)) {
    const staleFiles = STALE_JSON_FILES.filter((f) => existsSync(join(cleoDir, f)));
    if (staleFiles.length > 0) {
      checks.push({
        name: 'stale_json',
        status: 'warn',
        message: `Stale JSON files found alongside tasks.db: ${staleFiles.join(', ')}. Run: cleo upgrade`,
      });
    }
  }

  if (opts?.detailed) {
    const log = checkStructuredLog(cleoDir);
    checks.push({ name: 'log_file', status: log.present ? 'pass' : 'warn', message: log.message });

    const backupDir = join(cleoDir, '.backups');
    if (existsSync(backupDir)) {
      checks.push({ name: 'backups_dir', status: 'pass', message: '.backups directory exists' });
    } else {
      checks.push({
        name: 'backups_dir',
        status: 'pass',
        message: 'No backups directory (created on first write)',
      });
    }
  }

  // T12535: a failed or pending twin collapse. Read-only and without a domain
  // bind, so it reports even while every bind fails with E_TWIN_COLLAPSE_FAILED.
  if (existsSync(cleoDir)) {
    const twin = twinCollapseDoctorCheck(projectRoot);
    checks.push({
      name: twin.check,
      status: twin.status === 'error' ? 'fail' : twin.status === 'warning' ? 'warn' : 'pass',
      message: twin.fix ? `${twin.message}. ${twin.fix}` : twin.message,
    });
    // T12819: the trigger-suspension table and the owned triggers' clause.
    const triggers = syncTriggersDoctorCheck(projectRoot);
    checks.push({
      name: triggers.check,
      status:
        triggers.status === 'error' ? 'fail' : triggers.status === 'warning' ? 'warn' : 'pass',
      message: triggers.fix ? `${triggers.message}. ${triggers.fix}` : triggers.message,
    });
    // T13036: the sealer's backlog head, quarantined captures, unreleased flags.
    const sealer = syncSealerDoctorCheck(projectRoot);
    checks.push({
      name: sealer.check,
      status: sealer.status === 'error' ? 'fail' : sealer.status === 'warning' ? 'warn' : 'pass',
      message: sealer.fix ? `${sealer.message}. ${sealer.fix}` : sealer.message,
    });
  }

  // T13124: the heavy-command hook per agent harness in use, and whether the
  // `cleo` it calls can answer it. In plain `cleo doctor` too: a missing hook
  // means agent-run tests and builds bypass the machine-wide budget.
  for (const hook of await checkHeavyCommandHooks(projectRoot)) {
    checks.push({
      name: hook.check,
      status: hook.status === 'error' ? 'fail' : hook.status === 'warning' ? 'warn' : 'pass',
      message: hook.fix ? `${hook.message}. Remedy: ${hook.fix}` : hook.message,
      ...(hook.details === undefined ? {} : { details: hook.details }),
    });
  }

  // T14751: BRAIN maintenance overdue age, last attempt and last failure,
  // with the fix command. Never-maintained stores are overdue. Read-only: the
  // rows are read only after the store probe above passed; otherwise the
  // check reports that there is no store to maintain, and opens nothing.
  if (existsSync(cleoDir)) {
    try {
      const { readMaintainHealth, readProjectMaintainHealth, maintainHealthLine } = await import(
        '../memory/maintain-health.js'
      );
      const maintenance = storeProbeOk
        ? await readProjectMaintainHealth(projectRoot)
        : readMaintainHealth(null, cleoDir, {}, `no readable project store at ${dbPath}`);
      // The scheduler unit is the steward unit's own report (T14750): quiet
      // when installed or for a dev checkout.
      const { readStewardRun, stewardUnitBriefingLine } = await import('../memory/steward-unit.js');
      const unit = stewardUnitBriefingLine();
      const unread = readStewardRun()?.failed ?? 0;
      checks.push({
        name: 'brain_maintenance',
        status:
          maintenance.state === 'failing' ||
          (maintenance.state !== 'no-store' && (unit !== null || unread > 0))
            ? 'warn'
            : maintenance.state === 'healthy'
              ? 'pass'
              : 'info',
        message: [
          maintainHealthLine(maintenance) ?? `BRAIN maintenance ran ${maintenance.lastSuccessAt}`,
          ...(unit === null ? [] : [unit]),
          ...(unread === 0
            ? []
            : [`The last scheduled pass could not read ${unread} project(s); see: cleo maintain`]),
        ].join('. '),
        details: { ...maintenance, unit },
      });
    } catch (error) {
      checks.push({
        name: 'brain_maintenance',
        status: 'info',
        message: `maintenance health unavailable: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // T15925: the machine-wide self-check of the last `cleo maintain` passes.
  const { readStewardChecks, stewardCheckLines } = await import('../memory/maintain-health.js');
  const selfCheck = stewardCheckLines();
  const checkStates = Object.values(readStewardChecks());
  checks.push({
    name: 'steward_self_check',
    status: checkStates.some((state) => state.finding)
      ? 'warn'
      : checkStates.length > 0
        ? 'pass'
        : 'info',
    message:
      selfCheck.join('. ') ||
      (checkStates.length > 0
        ? `${checkStates.length} self-check(s) found no problem`
        : 'no self-check has run yet; cleo maintain runs it'),
  });

  // T13787: the owner enrollment behind evidence.overrideCapPerSession —
  // fingerprint, when, which session and terminal — so the owner can spot an
  // enrollment an agent made, and any tampered or unanchored owner settings.
  try {
    const { ownerEnrollmentStatus } = await import('../security/override-cap-setting.js');
    const owner = await ownerEnrollmentStatus(projectRoot);
    const { countLegacyOwnerTokens } = await import('../store/session-store.js');
    // T14751: getDb would create a missing store; read only one the probe passed.
    const legacy = storeProbeOk ? await countLegacyOwnerTokens(projectRoot).catch(() => 0) : 0;
    if (legacy > 0)
      owner.warnings.push(
        `${legacy} session(s) still hold a legacy HMAC owner-auth token (a cheap offline password oracle); the next \`cleo session start\` clears them`,
      );
    checks.push({
      name: 'owner_enrollment',
      status:
        owner.status === 'tampered' || owner.status === 'unconfirmed'
          ? 'fail'
          : owner.warnings.length > 0
            ? 'warn'
            : 'pass',
      message:
        owner.warnings.length > 0
          ? `${owner.message} Check: ${owner.warnings.join('; ')}.`
          : owner.message,
      details: { ...owner },
    });
  } catch {
    // An unreadable enrollment must not break doctor; resolveOverrideCap audits it.
  }

  // T16481: findings that make `cleo doctor` exit 2 stand in its report. The
  // saga audit opens the store, so it runs only on one the probe passed.
  if (storeProbeOk) checks.push(await checkSagaHierarchy(projectRoot));
  if (existsSync(cleoDir)) checks.push(await checkAgentMigrationConflicts(projectRoot));

  // T15040: a stale CAAMP-managed protocol block in the project's AGENTS.md or
  // CLAUDE.md loads a second, older protocol version; `cleo doctor --fix` refreshes it.
  const injection = checkInjection(projectRoot);
  checks.push({
    name: 'injection_health',
    status:
      injection.status === 'passed' ? 'pass' : injection.status === 'failed' ? 'fail' : 'warn',
    message: injection.fix ? `${injection.message}. Run: ${injection.fix}` : injection.message,
    details: injection.details,
  });

  // T14141: standing release authorizations an agent's `cleo release cut --yes`
  // may use, so the owner sees what is active and anything tampered.
  try {
    const { listReleaseAuthorizations } = await import('../release/authorization.js');
    const grants = await listReleaseAuthorizations(projectRoot);
    const active = grants.filter((g) => g.state === 'active');
    const tampered = grants.filter((g) => g.state === 'tampered');
    if (grants.length > 0)
      checks.push({
        name: 'release_authorizations',
        status: tampered.length > 0 ? 'fail' : 'pass',
        message:
          tampered.length > 0
            ? `${tampered.length} release authorization(s) are tampered and ignored: ${tampered.map((g) => `${g.id} (${g.why ?? 'tampered'})`).join('; ')}`
            : `${active.length} active release authorization(s)${active.length > 0 ? `: ${active.map((g) => `${g.id} ${g.scope} until ${g.expiresAt}`).join('; ')}` : ''}`,
        details: { grants },
      });
  } catch {
    // An unreadable grant file must not break doctor.
  }

  // Get version
  let version = 'unknown';
  try {
    const pkgPath = join(projectRoot, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
      version = pkg.version || 'unknown';
    }
  } catch {
    // fallback
  }

  const failCount = checks.filter((c) => c.status === 'fail').length;
  const warnCount = checks.filter((c) => c.status === 'warn').length;
  const overall: HealthResult['overall'] =
    failCount > 0 ? 'error' : warnCount > 0 ? 'warning' : 'healthy';
  const installation: HealthResult['installation'] = failCount > 0 ? 'degraded' : 'ok';

  return { overall, checks, version, installation };
}

/** Run extended diagnostics with fix suggestions. */
export async function getSystemDiagnostics(
  projectRoot: string,
  opts?: { checks?: string[] },
): Promise<DiagnosticsResult> {
  const healthResult = await getSystemHealth(projectRoot, { detailed: true });

  const diagChecks: DiagnosticsCheck[] = healthResult.checks.map((c) => ({
    name: c.name,
    status: c.status,
    details: c.message,
    fix:
      c.status === 'fail'
        ? c.name === 'cleo_dir'
          ? 'Run: cleo init'
          : c.name === 'tasks_db'
            ? 'Run: cleo init (or restore from backup)'
            : undefined
        : undefined,
  }));

  // Storage migration pre-flight check
  const preflight = checkStorageMigration(projectRoot);
  if (preflight.migrationNeeded) {
    diagChecks.push({
      name: 'storage_migration',
      status: 'fail',
      details: preflight.summary,
      fix: preflight.fix ?? undefined,
    });
  } else {
    // T16897: old task files kept beside a live store are a warning only
    // while the store lacks entries of theirs; the pre-flight cannot open it.
    const legacyEntries =
      preflight.details.todoJsonTaskCount +
      preflight.details.archiveJsonTaskCount +
      preflight.details.sessionsJsonCount;
    let missing = 0;
    if (preflight.details.tasksDbExists && legacyEntries > 0) {
      try {
        const coverage = await assessLegacyJson(projectRoot);
        missing = coverage.withId - coverage.covered;
      } catch {
        // The store checks below report a store that cannot be opened.
      }
    }
    diagChecks.push(
      missing > 0
        ? {
            name: 'storage_migration',
            status: 'warn',
            details: `${missing} entries in old task files are not in the store. ${preflight.summary}`,
            fix: 'cleo upgrade --dry-run',
          }
        : { name: 'storage_migration', status: 'pass', details: preflight.summary },
    );
  }

  // Schema version check — read via DataAccessor (per ADR-006)
  // E6-L1 (T11521): tasks domain consolidated into `cleo.db`.
  const cleoDir = join(projectRoot, '.cleo');
  const dbPath = join(cleoDir, 'cleo.db');
  if (existsSync(dbPath)) {
    try {
      const accessor = await getTaskAccessor(projectRoot);
      const schemaVersion = await accessor.getSchemaVersion();
      if (schemaVersion) {
        diagChecks.push({
          name: 'schema_version',
          status: 'pass',
          details: `Schema version: ${schemaVersion}`,
        });
      } else {
        diagChecks.push({
          name: 'schema_version',
          status: 'warn',
          details: 'No schema version in SQLite',
          fix: 'Run: cleo upgrade',
        });
      }
    } catch {
      diagChecks.push({
        name: 'schema_version',
        status: 'warn',
        details: 'Could not read schema version from SQLite',
        fix: 'Run: cleo upgrade',
      });
    }
  }

  // Check for stale sessions — read from SQLite accessor
  if (existsSync(dbPath)) {
    try {
      const accessor = await getTaskAccessor(projectRoot);
      const sessions = await accessor.loadSessions();
      const activeSessions = sessions.filter((s) => s.status === 'active');
      if (activeSessions.length > 3) {
        diagChecks.push({
          name: 'stale_sessions',
          status: 'warn',
          details: `${activeSessions.length} active sessions (may include stale)`,
          fix: 'Run: cleo session gc',
        });
      } else {
        diagChecks.push({
          name: 'stale_sessions',
          status: 'pass',
          details: `${activeSessions.length} active session(s)`,
        });
      }
    } catch {
      // skip
    }
  }

  // Filter checks if specific ones requested
  let filteredChecks = diagChecks;
  if (opts?.checks && opts.checks.length > 0) {
    filteredChecks = diagChecks.filter((c) => opts.checks!.includes(c.name));
  }

  const passedCount = filteredChecks.filter((c) => c.status === 'pass').length;
  const warnedCount = filteredChecks.filter((c) => c.status === 'warn').length;
  const failedCount = filteredChecks.filter((c) => c.status === 'fail').length;

  return {
    timestamp: new Date().toISOString(),
    checks: filteredChecks,
    summary: {
      total: filteredChecks.length,
      passed: passedCount,
      warned: warnedCount,
      failed: failedCount,
    },
  };
}

// ============================================================================
// Doctor Report (Comprehensive)
// ============================================================================

export interface DoctorCheck {
  check: string;
  status: 'ok' | 'error' | 'warning';
  message: string;
  details?: Record<string, unknown>;
  fix?: string;
}

export interface DoctorReport {
  healthy: boolean;
  errors: number;
  warnings: number;
  checks: DoctorCheck[];
  /** Dependency registry report — populated by `checkAllDependencies()`. */
  dependencies?: DependencyReport;
}

async function fileSize(path: string): Promise<number> {
  try {
    return statSync(path).size;
  } catch {
    return -1;
  }
}

function mapCheckResult(cr: CheckResult): DoctorCheck {
  return {
    check: cr.id,
    status:
      cr.status === 'passed'
        ? 'ok'
        : cr.status === 'info'
          ? // A check that could not complete (T14549) is never ok: it stays
            // visible, and `cleo doctor --fix` runs its fixer, which refuses.
            cr.details['incomplete'] === true
            ? 'warning'
            : 'ok'
          : cr.status === 'warning'
            ? 'warning'
            : 'error',
    message: cr.message,
    ...(cr.fix ? { fix: cr.fix } : {}),
  };
}

/** Map HookCheckResult[] from hooks.ts into a single DoctorCheck summary. */
function mapHookResults(results: HookCheckResult[]): DoctorCheck {
  const missing = results.filter((r) => !r.installed);
  const stale = results.filter((r) => r.installed && !r.current);

  if (missing.length > 0) {
    return {
      check: 'git_hooks',
      status: 'warning',
      message: `Missing git hooks: ${missing.map((r) => r.hook).join(', ')}`,
      details: { missing: missing.map((r) => r.hook), fix: 'cleo init --force' },
    };
  }

  if (stale.length > 0) {
    return {
      check: 'git_hooks',
      status: 'warning',
      message: `Stale git hooks: ${stale.map((r) => r.hook).join(', ')}`,
      details: { stale: stale.map((r) => r.hook), fix: 'cleo upgrade' },
    };
  }

  return {
    check: 'git_hooks',
    status: 'ok',
    message: `All ${results.length} managed git hooks installed and current`,
  };
}

/** Map schema-management.ts CheckResult into a DoctorCheck. */
function mapSchemaCheckResult(sr: SchemaCheckResult): DoctorCheck {
  if (sr.missing.length > 0) {
    return {
      check: 'global_schemas',
      status: 'warning',
      message: `Missing global schemas: ${sr.missing.join(', ')}`,
      details: { missing: sr.missing, fix: 'cleo upgrade' },
    };
  }

  if (sr.stale.length > 0) {
    return {
      check: 'global_schemas',
      status: 'warning',
      message: `Stale global schemas: ${sr.stale.join(', ')}`,
      details: { stale: sr.stale, fix: 'cleo upgrade' },
    };
  }

  return {
    check: 'global_schemas',
    status: 'ok',
    message: `All ${sr.installed} global schemas installed and current`,
  };
}

/**
 * Check contributor project dev channel availability and health.
 * No-op for non-contributor projects (ADR-029).
 *
 * Reports whether cleo-dev is on PATH and responsive. Does NOT mandate
 * using cleo-dev — agents should prefer it when healthy, fall back to
 * production cleo when the dev build is broken.
 */
function checkContributorChannel(projectRoot: string): DoctorCheck {
  const configPath = join(projectRoot, '.cleo', 'config.json');
  if (!existsSync(configPath)) {
    return { check: 'contributor_channel', status: 'ok', message: 'Not a contributor project' };
  }
  let isContributor = false;
  let devCli = 'cleo-dev';
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      contributor?: { isContributorProject?: boolean; devCli?: string };
    };
    isContributor = config.contributor?.isContributorProject === true;
    devCli = config.contributor?.devCli ?? 'cleo-dev';
  } catch {
    return { check: 'contributor_channel', status: 'ok', message: 'Not a contributor project' };
  }

  if (!isContributor) {
    return { check: 'contributor_channel', status: 'ok', message: 'Not a contributor project' };
  }

  // Check that cleo-dev is on PATH
  // PATH delimiter + PATHEXT aware: on Windows `cleo-dev` is `cleo-dev.cmd` (T12605).
  const devCliOnPath = findOnPath(devCli) !== null;

  if (!devCliOnPath) {
    return {
      check: 'contributor_channel',
      status: 'warning',
      message: `Contributor project: '${devCli}' not on PATH. Using production cleo. Run ./install.sh --dev to enable dev channel.`,
      fix: './install.sh --dev',
    };
  }

  // Probe whether the dev CLI actually responds
  try {
    const version = execFileSync(devCli, ['--version'], {
      timeout: 5000,
      // A win32 `.cmd` launcher only runs through cmd.exe (T12605).
      shell: process.platform === 'win32',
    })
      .toString()
      .trim();
    return {
      check: 'contributor_channel',
      status: 'ok',
      message: `Contributor project: '${devCli}' healthy (v${version}). Prefer dev channel for unreleased features.`,
    };
  } catch {
    return {
      check: 'contributor_channel',
      status: 'warning',
      message: `Contributor project: '${devCli}' on PATH but not responding. Dev build may need rebuild (npm run build). Production cleo available as fallback.`,
      fix: 'npm run build',
    };
  }
}

/**
 * One doctor check per provider in use: is CLEO's heavy-command hook (T12983)
 * installed, outdated, missing or blocked in this project, with the exact
 * remedy (T13124). Where a hook is in place, one more check says whether the
 * `cleo` on PATH can answer it (an older CLEO governs nothing). Providers not
 * in use add nothing; when none is in use, one `ok` check says so. A delivery
 * module that cannot load is a warning, never a crash of the report.
 *
 * @param projectRoot - Absolute path to the project root
 * @returns The `heavy_command_hook*` checks
 * @task T13124
 */
export async function checkHeavyCommandHooks(projectRoot: string): Promise<DoctorCheck[]> {
  try {
    const {
      HEAVY_HOOK_FIX,
      heavyHookPresent,
      inspectHeavyCommandHooks,
      isHeavyHookProblem,
      probeHeavyHookCliFor,
    } = await import('../resources/heavy-command-hook-delivery.js');
    const { mode, inspections } = await inspectHeavyCommandHooks(projectRoot);
    const checks: DoctorCheck[] = [];
    for (const inspection of inspections) {
      if (inspection.state === 'not-detected') continue;
      const problem = isHeavyHookProblem(inspection) || inspection.state === 'unsupported';
      const governs =
        inspection.provider === 'claude-code' && inspection.state === 'installed'
          ? ' (bypassPermissions/auto mode: every heavy command; default/acceptEdits/dontAsk: those your allow rules pre-approve)'
          : '';
      checks.push({
        check: `heavy_command_hook_${inspection.provider.replace(/-/g, '_')}`,
        status: problem ? 'warning' : 'ok',
        message: `heavy-command hook (${inspection.provider}): ${inspection.state}, ${inspection.detail}${governs}`,
        details: {
          mode,
          target: inspection.target,
          state: inspection.state,
          ...(inspection.snippet === undefined ? {} : { snippet: inspection.snippet }),
        },
        ...(inspection.remedy === undefined ? {} : { fix: inspection.remedy }),
      });
    }
    // An installed hook only governs when the `cleo` it calls has `cleo hook`.
    if (mode !== 'off' && heavyHookPresent(inspections)) {
      const cli = await probeHeavyHookCliFor(projectRoot);
      checks.push({
        check: 'heavy_command_hook_cli',
        status: cli.state === 'current' ? 'ok' : 'warning',
        message: `heavy-command hook CLI: ${cli.state}, ${cli.detail}`,
        details: { state: cli.state, path: cli.path },
        ...(cli.remedy === undefined ? {} : { fix: cli.remedy }),
      });
    }
    if (checks.length === 0) {
      checks.push({
        check: 'heavy_command_hook',
        status: 'ok',
        message: `heavy-command hook: no supported agent harness in use here (mode ${mode}); ${HEAVY_HOOK_FIX} installs it once one is`,
      });
    }
    return checks;
  } catch (err) {
    return [
      {
        check: 'heavy_command_hook',
        status: 'warning',
        message: `heavy-command hook state unknown: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'reinstall CLEO (npm i -g @cleocode/cleo), then run: cleo doctor heavy-command-hook --fix',
      },
    ];
  }
}

/**
 * The CLEO Goal runtime check (`@cleocode/goal`, bin `cleo-goal` or `ocg`):
 * installed or missing, its version, and whether its `status --json` speaks a
 * schema this CLEO understands. Local only: npm is asked for the latest
 * version only with `checkUpdates` (`cleo doctor goal-runtime
 * --check-updates`), never by a bare `cleo doctor`. CLEO works without the
 * runtime, so a missing bin is informational (`ok`) unless an opted-in npm
 * lookup found the package.
 *
 * @remarks
 * When gate writes require signing, the check also authenticates with the
 * local broker so an agent can diagnose a refused goal close without a write.
 *
 * @param projectRoot - absolute project root (cwd of `cleo-goal status --json`)
 * @param options - `checkUpdates` asks npm for the latest version (network)
 * @returns the `goal_runtime` check
 * @example
 * ```ts
 * const check = await checkGoalRuntime(process.cwd(), { checkUpdates: false });
 * if (check.status === 'warning') process.stderr.write(check.message);
 * ```
 * @task T13819
 */
export async function checkGoalRuntime(
  projectRoot: string,
  options: { readonly checkUpdates?: boolean } = {},
): Promise<DoctorCheck> {
  const runtime = await checkGoalBin(projectRoot, options);
  if (
    !process.env['CLEO_AGENT_ROLE']?.trim() &&
    !process.env['CLEO_SIGNING_BROKER_SOCKET']?.trim() &&
    process.env['CLEO_REQUIRE_ATTESTATION'] !== '1'
  )
    return runtime;
  const { resolveBrokerClientFromEnv } = await import('../identity/signing-broker.js');
  const broker = resolveBrokerClientFromEnv(process.env, { allowDefaultSocket: true });
  if (await broker?.whoami().catch(() => null)) return runtime;
  const { GOAL_SIGNING_FIX } = await import('../goal/runtime.js');
  return {
    ...runtime,
    status: 'warning',
    message: `${runtime.message}. Goal close cannot authenticate this process with a signing broker.`,
    fix: [runtime.fix, GOAL_SIGNING_FIX].filter(Boolean).join(' '),
  };
}

/**
 * Whether each installed harness has the Stop hook that continues a goal (T16655). A missing one
 * is a warning only while a goal is open that a session could take over there. Read-only.
 *
 * @param projectRoot - Absolute project root.
 * @param providers - Ids of the installed harnesses; detected when omitted.
 * @returns the `goal_stop_hooks` check, one entry per harness in `details.harnesses`
 */
export async function checkGoalStopHooks(
  projectRoot: string,
  providers?: readonly string[],
): Promise<DoctorCheck> {
  const check = 'goal_stop_hooks';
  try {
    const { goalHarnessHook, goalStopHooks } = await import('../goal/driver.js');
    const { goalHarnessOf } = await import('../goal/start-wiring.js');
    const { mayHaveGoals } = await import('../paths.js');
    const ids =
      providers ?? (await import('@cleocode/caamp')).getInstalledProviders().map(({ id }) => id);
    const installed = new Set<string | undefined>(ids.map(goalHarnessOf));
    const harnesses = goalStopHooks(projectRoot)
      .filter(({ harness }) => installed.has(harness))
      .map(({ harness }) => goalHarnessHook(projectRoot, harness));
    const goals = mayHaveGoals(projectRoot)
      ? await (await import('../goal/current.js')).openGoals(realpathSync(projectRoot))
      : [];
    const open = goals.filter((goal) => !goal.inHarness);
    const missing = harnesses.filter(({ driven }) => driven === 'no');
    const warn = open.length > 0 && missing.length > 0;
    return {
      check,
      status: warn ? 'warning' : 'ok',
      message: [
        open.length > 0
          ? `Open goals: ${open.map(({ slug }) => slug).join(', ')}.`
          : 'No open goal.',
        ...harnesses.map(({ line }) => line),
      ].join(' '),
      details: { harnesses },
      ...(warn && { fix: missing.map(({ harness, fix }) => `${harness}: ${fix}`).join(' | ') }),
    };
  } catch (error) {
    return {
      check,
      status: 'warning',
      message: `Could not check the Stop hooks that continue a goal: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function checkGoalBin(
  projectRoot: string,
  options: { readonly checkUpdates?: boolean },
): Promise<DoctorCheck> {
  const { GOAL_INSTALL_COMMAND, GOAL_PACKAGE, inspectGoalRuntime, readGoalStatus } = await import(
    '../goal/runtime.js'
  );
  const s = inspectGoalRuntime(process.env, options);
  const latest =
    options.checkUpdates !== true
      ? ''
      : s.latest === null
        ? ' (not found on npm)'
        : ` (latest ${s.latest})`;
  if (s.bin === null) {
    const foreign = s.foreign === null ? '' : `; found ${s.foreign}, which is not CLEO Goal`;
    return {
      check: 'goal_runtime',
      status: s.latest === null && s.foreign === null ? 'ok' : 'warning',
      message: `CLEO Goal (${GOAL_PACKAGE}) not installed${latest}${foreign}; goal runs are unavailable, the rest of CLEO is unaffected`,
      details: { bin: null, foreign: s.foreign, version: null, latest: s.latest },
      ...(s.latest === null && s.foreign === null ? {} : { fix: GOAL_INSTALL_COMMAND }),
    };
  }
  // Bounded like --version: a slow machine reports the goal as unknown, not a slow doctor.
  const status = await readGoalStatus(projectRoot, process.env, 2000);
  const details = {
    bin: s.bin,
    version: s.version,
    latest: s.latest,
    goal: status.success ? status.data.goal : null,
    goalStatus: status.success ? status.data.status : null,
  };
  const head = `CLEO Goal ${s.version ?? '(version unknown)'} at ${s.bin}${latest}`;
  if (!status.success && status.error.code === 'E_GOAL_RUNTIME_TIMEOUT') {
    return {
      check: 'goal_runtime',
      status: s.updateAvailable ? 'warning' : 'ok',
      message: `${head}, goal unknown (status --json did not answer within 2 s)`,
      details,
      ...(s.updateAvailable ? { fix: GOAL_INSTALL_COMMAND } : {}),
    };
  }
  if (!status.success) {
    return {
      check: 'goal_runtime',
      status: 'warning',
      message: `${head}: status --json failed: ${status.error.message}`,
      details,
      ...(status.error.fix === undefined ? {} : { fix: status.error.fix }),
    };
  }
  return {
    check: 'goal_runtime',
    status: s.updateAvailable ? 'warning' : 'ok',
    message: `${head}, goal ${status.data.goal ?? 'none'} (${status.data.status})${s.updateAvailable ? ', update available' : ''}`,
    details,
    ...(s.updateAvailable ? { fix: GOAL_INSTALL_COMMAND } : {}),
  };
}

/**
 * The host's AgentMBX install (ADR-100 sections 2.1 and 2.2; D11258): found
 * through `agentmbx version --json`, compared with CLEO's tested range, and
 * its `agentmbx doctor --json` document embedded as reported in
 * `details.agentmbxDoctor`. Read-only: it never edits mailbox state and never
 * runs a check's `fix_command`. CLEO works without AgentMBX, so a host with
 * none is informational (`ok`).
 *
 * @param runner - Process runner (tests); default the real agentmbx CLI,
 *   absent when `CLEO_AGENTMBX_DISABLE=1`.
 * @param stepRunner - Runs `npm prefix -g` (tests).
 * @returns the `agentmbx` check
 * @task T14980
 */
export async function checkAgentMbxHost(
  runner?: MbxRunner,
  stepRunner?: HostStepRunner,
): Promise<DoctorCheck> {
  const {
    planHostAgentMbxAdoption,
    probeAgentMbxHost,
    readAgentMbxDoctor,
    AGENTMBX_MANAGED_RANGE,
  } = await import('../orchestrate/agentmbx-host.js');
  const probe = await probeAgentMbxHost(runner);
  const plan = await planHostAgentMbxAdoption(probe, stepRunner);
  if (probe.state === 'absent') {
    return { check: 'agentmbx', status: 'ok', message: plan.reason, details: { plan } };
  }
  const needsUpgrade = plan.action === 'upgrade' || plan.action === 'upgrade-manually';
  const second =
    plan.secondInstalls.length > 0
      ? `; a second install was found at ${plan.secondInstalls.join(', ')}: keep one`
      : '';
  const doctor = probe.state === 'found' ? await readAgentMbxDoctor(runner) : null;
  const report = doctor?.ok === true ? doctor.report : null;
  const failing = (report?.checks ?? []).filter(
    (c) => c.severity === 'warn' || c.severity === 'fail',
  );
  const doctorLine =
    doctor === null
      ? ''
      : report === null
        ? `; ${doctor.ok ? '' : doctor.warning}`
        : `; agentmbx doctor: ${report.status}${failing.length > 0 ? ` (${failing.map((c) => `${c.id}${c.subject ? `:${c.subject}` : ''}`).join(', ')})` : ''}`;
  // An exit with no agentmbx.doctor/v1 document is an error, never a warning.
  const noDocument = doctor !== null && report === null;
  const warn = needsUpgrade || second !== '' || (report !== null && report.status !== 'ok');
  const fix = needsUpgrade
    ? plan.action === 'upgrade'
      ? 'cleo upgrade agentmbx'
      : `upgrade agentmbx to ${AGENTMBX_MANAGED_RANGE} where it was installed`
    : failing.find((c) => c.fix !== undefined)?.fix;
  return {
    check: 'agentmbx',
    status: noDocument ? 'error' : warn ? 'warning' : 'ok',
    message: `${plan.reason}${second}${doctorLine}`,
    details: { plan, agentmbxDoctor: report },
    ...((warn || noDocument) && fix !== undefined ? { fix } : {}),
  };
}

/**
 * Whether this signed-in host's AgentMBX is linked to its Cleo Nexus account
 * (T15015): the AgentMBX account (`cloud.account`) and the Nexus presence
 * link. Read-only and local (no Nexus request). `ok` when there is nothing to
 * link (not signed in, no agentmbx); a `warning` with the repair
 * `cleo doctor --fix` otherwise, which the CLI `doctor --fix` runs (the link
 * itself is not on the `admin.health` repair path: it needs the Nexus client).
 *
 * @returns the `agentmbx_link` check
 * @task T15015
 */
export async function checkAgentMbxLink(): Promise<DoctorCheck> {
  const { readAgentMbxLinkStatus, AGENTMBX_LINK_FIX } = await import(
    '../cloud/agentmbx-link-status.js'
  );
  const s = await readAgentMbxLinkStatus();
  if (s === null) {
    return {
      check: 'agentmbx_link',
      status: 'ok',
      message: 'AgentMBX link: nothing to link (not signed in to Cleo Nexus, or no agentmbx)',
    };
  }
  if (s.warning === null) {
    return {
      check: 'agentmbx_link',
      status: 'ok',
      message: `AgentMBX is linked to the Cleo Nexus account at ${s.apiUrl} (account and presence)`,
      details: { apiUrl: s.apiUrl, account: s.account, presence: s.presence },
    };
  }
  return {
    check: 'agentmbx_link',
    status: 'warning',
    message: s.warning.message,
    details: {
      apiUrl: s.apiUrl,
      account: s.account,
      presence: s.presence,
      lastAttempt: s.lastAttempt,
    },
    fix: AGENTMBX_LINK_FIX,
  };
}

/**
 * Run adapter health checks for all discovered adapters and return doctor
 * check entries. Returns an empty array when no adapters are initialized
 * (adapters are optional — their absence is not an error).
 *
 * @param projectRoot - Absolute path to the project root
 * @returns Array of DoctorCheck entries, one per adapter (plus a summary if none found)
 */
async function checkAdapterHealth(projectRoot: string): Promise<DoctorCheck[]> {
  const results: DoctorCheck[] = [];
  try {
    const { AdapterManager } = await import('../adapters/index.js');
    const { getPackageRoot } = await import('../scaffold.js');
    // Prefer the caller-supplied projectRoot; fall back to the package root for
    // adapter manifest discovery when projectRoot is not a package root itself.
    const pkgRoot = projectRoot || getPackageRoot();
    const manager = AdapterManager.getInstance(pkgRoot);

    // Discover manifests (idempotent if already discovered)
    manager.discover();

    // Run health checks on any already-initialized adapters
    const healthMap = await manager.healthCheckAll();

    if (healthMap.size === 0) {
      // No adapters initialized — adapters are optional, report as info
      results.push({
        check: 'adapter_health',
        status: 'ok',
        message: 'No adapters initialized (adapters are optional)',
      });
    } else {
      for (const [adapterId, status] of healthMap) {
        results.push({
          check: `adapter_${adapterId.replace(/-/g, '_')}`,
          status: status.healthy ? 'ok' : 'warning',
          message: status.healthy
            ? `Adapter ${adapterId} (${status.provider}) healthy`
            : `Adapter ${adapterId} (${status.provider}) unhealthy`,
          ...(status.details && Object.keys(status.details).length > 0
            ? { details: status.details as Record<string, unknown> }
            : {}),
          ...(!status.healthy ? { fix: `cleo adapter health ${adapterId}` } : {}),
        });
      }
    }
  } catch {
    // Adapter system is non-critical — never let it block the doctor report
    results.push({
      check: 'adapter_health',
      status: 'warning',
      message: 'Adapter health check unavailable (adapter system not reachable)',
    });
  }
  return results;
}

/**
 * True when the project declares deploys (T14877): `evidence.deploySatisfies`
 * lists a gate or `release.deployCommands` names a command. `deploy:` evidence
 * is refused unless `deploySatisfies` lists a gate, so a project declaring
 * neither has no deployment to compare.
 */
function projectDeclaresDeploys(projectRoot: string): boolean {
  try {
    const context = JSON.parse(
      readFileSync(join(projectRoot, '.cleo', 'project-context.json'), 'utf-8'),
    ) as { evidence?: { deploySatisfies?: unknown }; release?: { deployCommands?: unknown } };
    const satisfies = context.evidence?.deploySatisfies;
    const commands = context.release?.deployCommands;
    return (
      (Array.isArray(satisfies) && satisfies.length > 0) ||
      (typeof commands === 'object' && commands !== null && Object.keys(commands).length > 0)
    );
  } catch {
    return false;
  }
}

/**
 * The `deploy_drift` check (T14877). Its module loads only for a project that
 * declares deploys, so `cleo doctor` everywhere else stays within its startup
 * module budget (arch gate 39); the rest get the same `passed` result the
 * module gives a project with no deployment.
 */
async function deployDriftCheck(projectRoot: string): Promise<CheckResult> {
  if (projectDeclaresDeploys(projectRoot))
    return (await import('../release/deploy-drift.js')).checkDeployDrift(projectRoot);
  return {
    id: 'deploy_drift',
    category: 'release',
    status: 'passed',
    message:
      'no deployed environment: the project records no deploy: evidence and declares no deploy',
    details: { environments: [] },
    fix: null,
  };
}
/**
 * Run comprehensive doctor diagnostics combining dependency checks,
 * directory checks, data file checks, gitignore checks, and environment info.
 * @task T4795
 */
// SSoT-EXEMPT:engine-migration-T1571
export async function coreDoctorReport(projectRoot: string): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  // 1. Dependency registry — single source of truth for all external deps (T507)
  const depReport = await checkAllDependencies();
  // Wire individual dependency results into the doctor check list so existing
  // consumers (CLI renderers, tests) see familiar DoctorCheck entries.
  for (const dep of depReport.results) {
    const isRequired = dep.category === 'required';
    const status: 'ok' | 'warning' | 'error' = dep.healthy
      ? dep.installed && !dep.error
        ? 'ok'
        : 'warning' // optional/feature not installed or partly working — warn, not error
      : isRequired
        ? 'error'
        : 'warning';

    // An installed dependency can still report a gap, e.g. missing grammars (T14665).
    const message = dep.installed
      ? `${dep.name}${dep.version ? ` ${dep.version}` : ''}${dep.location ? ` (${dep.location})` : ''}${dep.error ? `: ${dep.error}` : ''}`
      : (dep.error ?? `${dep.name} not found`);

    checks.push({
      check: `dep_${dep.name.replace(/-/g, '_')}`,
      status,
      message,
      ...(dep.suggestedFix ? { fix: dep.suggestedFix } : {}),
    });
  }

  // 2. Check CLEO directories
  const cleoDir = join(projectRoot, '.cleo');
  const dirExists = existsSync(cleoDir);
  checks.push({
    check: 'project_dir',
    status: dirExists ? 'ok' : 'error',
    message: dirExists
      ? `Project dir: ${cleoDir}`
      : `Project dir not found: ${cleoDir}. Run: cleo init`,
  });

  // 3. Check data files — SQLite is the primary store (ADR-006)
  // E6-L1 (T11521): tasks domain consolidated into `cleo.db`.
  const dbPath = join(cleoDir, 'cleo.db');
  const dbExists = existsSync(dbPath);
  const dbSize = await fileSize(dbPath);
  checks.push({
    check: 'tasks_db',
    status: dbExists ? 'ok' : 'error',
    message: dbExists ? `cleo.db: ${dbSize} bytes` : `cleo.db not found. Run: cleo init`,
  });

  if (dbExists) {
    try {
      const accessor = await getTaskAccessor(projectRoot);
      const taskCount = await accessor.countTasks();
      const schemaVersion = (await accessor.getMetaValue<string>('schemaVersion')) ?? 'unknown';
      checks.push({
        check: 'tasks_db_data',
        status: 'ok',
        message: `${taskCount} tasks, schema v${schemaVersion}`,
        details: { taskCount, schemaVersion },
      });
    } catch {
      checks.push({
        check: 'tasks_db_data',
        status: 'error',
        message: 'Failed to read tasks from SQLite database',
      });
    }

    const auditLogCheck = checkAuditLogAvailability(dbPath);
    checks.push({
      check: 'audit_log',
      status:
        auditLogCheck.status === 'pass'
          ? 'ok'
          : auditLogCheck.status === 'warn'
            ? 'warning'
            : 'error',
      message: auditLogCheck.message ?? 'audit_log availability check completed',
      ...(auditLogCheck.status === 'fail' ? { fix: 'Run: cleo upgrade' } : {}),
    });

    // SQLite integrity check
    try {
      const { getNativeDb, getDb: getDbInit } = await import('../store/sqlite.js');
      // Ensure the DB is initialized so getNativeDb() returns a valid handle
      await getDbInit(projectRoot);
      const nativeDb = getNativeDb();
      if (nativeDb) {
        const result = nativeDb.prepare('PRAGMA integrity_check').get() as
          | Record<string, unknown>
          | undefined;
        const integrityOk = result?.integrity_check === 'ok';
        checks.push({
          check: 'sqlite_integrity',
          status: integrityOk ? 'ok' : 'warning',
          message: integrityOk
            ? 'SQLite integrity check passed'
            : 'SQLite integrity check reported issues',
          ...(integrityOk ? {} : { fix: 'Run: cleo upgrade' }),
        });
      }
    } catch {
      // SQLite integrity check is best-effort
    }

    // T14856: flag a bloated store before it aborts a command, with the
    // reversible archive as the fix.
    const { checkStoreSize } = await import('./store-size-check.js');
    checks.push(await checkStoreSize(projectRoot));
  }

  const configPath = join(cleoDir, 'config.json');
  const configExists = existsSync(configPath);
  checks.push({
    check: 'config_file',
    status: configExists ? 'ok' : 'warning',
    message: configExists ? 'config.json present' : 'config.json not found (using defaults)',
  });

  // Check for stale JSON files that should have been cleaned up after migration
  const staleJsonFiles = STALE_JSON_FILES.filter((f) => existsSync(join(cleoDir, f)));
  if (dbExists && staleJsonFiles.length > 0) {
    checks.push({
      check: 'stale_json',
      status: 'warning',
      message: `Stale JSON files found alongside tasks.db: ${staleJsonFiles.join(', ')}. Run: cleo upgrade`,
      details: { files: staleJsonFiles },
    });
  }

  const log = checkStructuredLog(cleoDir);
  checks.push({ check: 'log_file', status: log.present ? 'ok' : 'warning', message: log.message });

  // 4. The project's own rule for .cleo/, if it has one
  checks.push(mapCheckResult(checkRootGitignore(projectRoot)));

  // 5. Gitignore integrity, vital files, legacy paths, canonical paths (delegated to core checks)
  checks.push(mapCheckResult(checkCleoGitignore(projectRoot)));
  checks.push(mapCheckResult(checkVitalFilesTracked(projectRoot)));
  // T14189: CLEO runtime state staged at any path (the managed pre-commit's rule).
  checks.push(mapCheckResult(checkStagedCleoState(projectRoot)));
  // T14549: tracked .cleo runtime files, their history, cloud-synced project folder.
  checks.push(mapCheckResult(checkTrackedCleoRuntime(projectRoot)));
  checks.push(mapCheckResult(checkRuntimeFileHistory(projectRoot)));
  checks.push(mapCheckResult(checkCloudSyncedProject(projectRoot)));
  // T15350: macOS Spotlight indexing on CLEO worktree/home roots (read-only).
  if (process.platform === 'darwin') {
    const { checkSpotlightWorktreeRoots } = await import('../doctor/spotlight.js');
    checks.push(mapCheckResult(await checkSpotlightWorktreeRoots()));
  }
  checks.push(mapCheckResult(checkCoreFilesNotIgnored(projectRoot)));
  checks.push(mapCheckResult(checkLegacyAgentOutputs(projectRoot)));
  // ADR-045: canonical RCASD paths (T708)
  checks.push(mapCheckResult(checkCanonicalRcasdPaths(projectRoot)));

  // 5b. Isolated .cleo/.git checkpoint repo check (T4872)
  const cleoGitHeadExists = existsSync(join(checkpointGitDir(cleoDir), 'HEAD'));
  checks.push({
    check: 'cleo_git_repo',
    status: cleoGitHeadExists ? 'ok' : 'warning',
    message: cleoGitHeadExists
      ? '.cleo/.git isolated checkpoint repo exists'
      : '.cleo/.git not found — run: cleo init',
  });

  // 5c. Global scaffold checks: home, templates, schemas
  checks.push(mapCheckResult(checkGlobalHome()));
  checks.push(mapCheckResult(checkGlobalTemplates()));
  checks.push(mapSchemaCheckResult(checkGlobalSchemas()));

  // 5d. Project scaffold checks: log dir, structure, git hooks, project-info, injection
  checks.push(mapCheckResult(checkLogDir(projectRoot)));

  const hookResults = await checkGitHooks(projectRoot);
  checks.push(mapHookResults(hookResults));

  checks.push(mapCheckResult(checkProjectInfo(projectRoot)));
  // T12353: tracked write-once identity vs project-info.json (ADR-094)
  checks.push(mapCheckResult(checkProjectIdentity(projectRoot)));
  // T12716: registry label vs the name declared in .cleo/project.json
  checks.push(mapCheckResult(await checkProjectNameDrift(projectRoot)));

  // Project context check
  checks.push(mapCheckResult(checkProjectContext(projectRoot)));
  // T13125: is tool:test scoped to the affected packages, or the whole suite?
  checks.push(mapCheckResult(checkAffectedTestScope(projectRoot)));
  // T13096: GitHub workflows but no evidence.ciSatisfies, with the block to add.
  checks.push(mapCheckResult(await checkCiSatisfies(projectRoot)));
  // T14877: a deployed environment whose SHA trails origin/main, or is unknown.
  checks.push(mapCheckResult(await deployDriftCheck(projectRoot)));

  checks.push(mapCheckResult(checkInjection(projectRoot)));

  // T12378: global provider instruction freshness + hand-appended duplicates,
  // and a dead/missing `caamp` binary — each with the exact remedy command.
  for (const result of await checkGlobalInstructionDelivery()) {
    checks.push(mapCheckResult(result));
  }
  // T16622: does every installed harness get CLEO's instructions in this project?
  checks.push(mapCheckResult(await checkHarnessInstructions(projectRoot)));
  checks.push(mapCheckResult(checkCaampBinary()));

  // T13124: is the heavy-command hook in place for every agent harness in use?
  checks.push(...(await checkHeavyCommandHooks(projectRoot)));
  // T13819: the optional CLEO Goal runtime (installed, version, update available).
  checks.push(await checkGoalRuntime(projectRoot));
  // T16655: a goal stops unnoticed in a harness without the Stop hook that continues it.
  checks.push(await checkGoalStopHooks(projectRoot));
  // T14980: the host's one AgentMBX install and its doctor report (read-only).
  checks.push(await checkAgentMbxHost());
  // T15015: a signed-in host's AgentMBX account and Nexus presence link (CLI --fix links).
  checks.push(await checkAgentMbxLink());

  // Contributor project channel check (ADR-029)
  checks.push(checkContributorChannel(projectRoot));

  // T12535: a failed or pending twin collapse (read-only, no domain bind, so
  // it reports even while every bind fails with E_TWIN_COLLAPSE_FAILED).
  checks.push(twinCollapseDoctorCheck(projectRoot));

  // T12341: rows without a uid yet, and rows the uid recipes flag.
  checks.push(rowIdentityDoctorCheck(projectRoot));
  // T12819: the trigger-suspension table and the owned triggers' clause
  // (read-only; the next open repairs).
  checks.push(syncTriggersDoctorCheck(projectRoot));
  // T13036: the sealer's backlog head and quarantine (read-only).
  checks.push(syncSealerDoctorCheck(projectRoot));
  // T14876: CLEO-owned processes that look stuck, with a stop command (read-only).
  checks.push(await stuckProcessesDoctorCheck(projectRoot));

  // Agent definition presence check
  const agentDefPath = join(getAgentsHome(), 'agents', 'cleo-subagent');
  checks.push({
    check: 'agent_definition',
    status: existsSync(agentDefPath) ? 'ok' : 'warning',
    message: existsSync(agentDefPath)
      ? 'cleo-subagent agent definition installed'
      : 'cleo-subagent not found — run: cleo init',
    ...(existsSync(agentDefPath) ? {} : { fix: 'cleo init' }),
  });

  // 5e. brain.db and memory-bridge checks (T511 — consolidate startup checks into doctor)
  // These are checked in startupHealthCheck() as warnings. The doctor report is the
  // comprehensive view so it must include them too, making startupHealthCheck() a subset.
  const brainDbCheckResult = checkBrainDb(projectRoot);
  checks.push({
    check: 'brain_db',
    status:
      brainDbCheckResult.status === 'passed'
        ? 'ok'
        : brainDbCheckResult.status === 'warning'
          ? 'warning'
          : 'error',
    message: brainDbCheckResult.message,
    ...(brainDbCheckResult.fix ? { fix: brainDbCheckResult.fix } : {}),
  });

  const memBridgeCheckResult = checkMemoryBridge(projectRoot);
  checks.push({
    check: 'memory_bridge',
    status: memBridgeCheckResult.status === 'passed' ? 'ok' : 'warning',
    message: memBridgeCheckResult.message,
    ...(memBridgeCheckResult.fix ? { fix: memBridgeCheckResult.fix } : {}),
  });

  const nexusBridgeCheckResult = checkNexusBridge(projectRoot);
  checks.push({
    check: 'nexus_bridge',
    status: nexusBridgeCheckResult.status === 'passed' ? 'ok' : 'warning',
    message: nexusBridgeCheckResult.message,
    ...(nexusBridgeCheckResult.fix ? { fix: nexusBridgeCheckResult.fix } : {}),
  });

  // 5f. Adapter health checks (T511 — wire adapter health into doctor)
  // `cleo adapter health` was previously isolated from the doctor report.
  // The doctor is the comprehensive diagnostic view so adapter health belongs here.
  const adapterChecks = await checkAdapterHealth(projectRoot);
  for (const ac of adapterChecks) {
    checks.push(ac);
  }

  // 6a. GitHub templates presence (informational only — non-critical)
  const gitDir = join(projectRoot, '.git');
  const gitHubTemplatesDir = join(projectRoot, '.github', 'ISSUE_TEMPLATE');
  if (existsSync(gitDir)) {
    // Only check when this is a git repo
    checks.push({
      check: 'github_templates',
      status: 'ok',
      message: existsSync(gitHubTemplatesDir)
        ? '.github/ISSUE_TEMPLATE/ present'
        : '.github/ISSUE_TEMPLATE/ not present (optional: cleo upgrade --github-templates)',
    });
  }

  // 6. Environment - Node.js version validation
  checks.push(mapCheckResult(checkNodeVersion()));

  const sysInfo = getSystemInfo();
  checks.push({
    check: 'platform',
    status: 'ok',
    message: `${sysInfo.osType} ${sysInfo.osRelease} (${sysInfo.platform}/${sysInfo.arch}), Node ${sysInfo.nodeVersion}`,
    details: {
      platform: sysInfo.platform,
      arch: sysInfo.arch,
      osType: sysInfo.osType,
      osRelease: sysInfo.osRelease,
      nodeVersion: sysInfo.nodeVersion,
      totalMemory: sysInfo.totalMemory,
      freeMemory: sysInfo.freeMemory,
      hostname: sysInfo.hostname,
    },
  });

  // Summary
  const errorCount = checks.filter((c) => c.status === 'error').length;
  const warningCount = checks.filter((c) => c.status === 'warning').length;
  const healthy = errorCount === 0;

  return { healthy, errors: errorCount, warnings: warningCount, checks, dependencies: depReport };
}

// ============================================================================
// Doctor --fix Support
// ============================================================================

export interface FixResult {
  check: string;
  action: 'fixed' | 'skipped' | 'failed';
  message: string;
}

/**
 * Run auto-fix for failed doctor checks by calling the corresponding ensure* functions.
 * Returns a list of fix results for each attempted repair.
 */
/**
 * Repair damaged or duplicated CAAMP markers across the instruction-file
 * cascade, including the global hub.
 *
 * Registered as the fixer for `caamp_marker_integrity`, `agents_md_hub` and
 * `injection_health`. Before T12051 none of those checks had a fixer, so
 * `cleo doctor --fix` skipped them silently while the checks kept reporting —
 * and the remediation they printed (`cleo upgrade`) re-runs injection, which is
 * what created the duplicate blocks in the first place.
 *
 * `@cleocode/caamp` is imported dynamically because it is an optional peer;
 * a missing install reports `skipped` rather than failing the whole fix run.
 *
 * @param projectRoot - Project whose instruction files should be repaired
 * @returns A {@link FixResult} describing what was healed
 *
 * @example
 * ```typescript
 * const result = await repairCaampMarkers("/path/to/project");
 * // { check: "caamp_marker_integrity", action: "fixed", message: "healed 2 marker(s)…" }
 * ```
 */
async function repairCaampMarkers(projectRoot: string): Promise<FixResult> {
  const check = 'caamp_marker_integrity';
  try {
    const { getInstalledProviders, repairInstructionFiles } = await import('@cleocode/caamp');
    const result = await repairInstructionFiles(projectRoot, getInstalledProviders());

    if (result.filesModified === 0) {
      return { check, action: 'skipped', message: 'CAAMP markers already well-formed' };
    }
    return {
      check,
      action: 'fixed',
      message:
        `healed ${result.repaired} damaged marker(s) and removed ` +
        `${result.removed} duplicate block(s) across ${result.filesModified} file(s)`,
    };
  } catch (err) {
    return {
      check,
      action: 'failed',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * The `injection_health` fixer behind `cleo doctor --fix`: heal damaged or
 * duplicated CAAMP markers, then refresh the project's existing managed blocks
 * the way `cleo upgrade` does, which also replaces a stale embedded protocol
 * copy (T15040). Text outside the markers is left byte-identical.
 *
 * @param projectRoot - Project whose instruction files are repaired.
 * @returns What the repair did; `skipped` when every block was current.
 *
 * @example
 * ```typescript
 * const result = await fixInjectionHealth('/path/to/project');
 * ```
 */
export async function fixInjectionHealth(projectRoot: string): Promise<FixResult> {
  const { ensureInjection } = await import('../injection.js');
  // Heal damaged/duplicated markers BEFORE re-injecting. `ensureInjection`
  // alone cannot repair a damaged marker — re-running injection is what
  // produced the duplicate blocks in the first place (T12051).
  const repair = await repairCaampMarkers(projectRoot);
  // T13409: a repair refreshes existing managed blocks only, keeping their form.
  const r = await ensureInjection(projectRoot, { mode: 'upgrade' });
  const details = r.details ?? r.action;
  return {
    check: 'injection_health',
    action: r.action === 'skipped' && repair.action !== 'fixed' ? 'skipped' : 'fixed',
    message: repair.action === 'fixed' ? `${repair.message}; ${details}` : details,
  };
}

// SSoT-EXEMPT:engine-migration-T1571
export async function runDoctorFixes(projectRoot: string): Promise<FixResult[]> {
  const {
    ensureCleoStructure,
    ensureGitignore,
    ensureConfig,
    ensureProjectInfo,
    ensureProjectContext,
    ensureCleoGitRepo,
    ensureGlobalHome,
    ensureGlobalTemplates,
  } = await import('../scaffold.js');
  const { ensureGitHooks } = await import('../hooks.js');
  const { ensureGlobalSchemas } = await import('../schema-management.js');

  const report = await coreDoctorReport(projectRoot);
  const failedChecks = report.checks.filter((c) => c.status !== 'ok');
  const results: FixResult[] = [];

  // Map check names to their fix functions
  const fixMap: Record<string, () => Promise<FixResult>> = {
    project_dir: async () => {
      const r = await ensureCleoStructure(projectRoot);
      return {
        check: 'project_dir',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    cleo_gitignore: async () => {
      const r = await ensureGitignore(projectRoot);
      return {
        check: 'cleo_gitignore',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    config_file: async () => {
      const r = await ensureConfig(projectRoot);
      return {
        check: 'config_file',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    cleo_project_info: async () => {
      const r = await ensureProjectInfo(projectRoot, { force: true });
      return {
        check: 'cleo_project_info',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    cleo_project_context: async () => {
      const r = await ensureProjectContext(projectRoot, { force: true });
      return {
        check: 'cleo_project_context',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    cleo_git_repo: async () => {
      const r = await ensureCleoGitRepo(projectRoot);
      return {
        check: 'cleo_git_repo',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    contributor_channel: async () => {
      const { ensureContributorMcp: ensureContributorDev } = await import('../scaffold.js');
      const r = await ensureContributorDev(projectRoot);
      return {
        check: 'contributor_channel',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    git_hooks: async () => {
      const r = await ensureGitHooks(projectRoot, { force: true });
      return {
        check: 'git_hooks',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    global_schemas: async () => {
      const r = ensureGlobalSchemas();
      const msg = `Installed ${r.installed}, updated ${r.updated} of ${r.total} schemas`;
      return {
        check: 'global_schemas',
        action: r.installed + r.updated > 0 ? 'fixed' : 'skipped',
        message: msg,
      };
    },
    injection_health: () => fixInjectionHealth(projectRoot),
    cleo_structure: async () => {
      const r = await ensureCleoStructure(projectRoot);
      return {
        check: 'cleo_structure',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    global_home: async () => {
      const r = await ensureGlobalHome();
      return {
        check: 'global_home',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    global_templates: async () => {
      const r = await ensureGlobalTemplates();
      return {
        check: 'global_templates',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    log_dir: async () => {
      // Log dir is part of REQUIRED_CLEO_SUBDIRS, so ensureCleoStructure fixes it
      const r = await ensureCleoStructure(projectRoot);
      return {
        check: 'log_dir',
        action: r.action === 'skipped' ? 'skipped' : 'fixed',
        message: r.details ?? r.action,
      };
    },
    // T12051: damaged or duplicated CAAMP markers. Registered because the
    // checks that detect them previously had NO fixer here, so `doctor --fix`
    // silently skipped them — and the prescription they printed
    // (`cleo upgrade`) re-runs injection, which is what created the duplicates.
    // T14549: untrack .cleo runtime files with `git rm --cached` only; the
    // message names the commit to make. Idempotent.
    tracked_cleo_runtime: async () => {
      const r = await untrackCleoRuntimeFiles(projectRoot);
      return { check: 'tracked_cleo_runtime', action: r.action, message: r.message };
    },
    caamp_marker_integrity: () => repairCaampMarkers(projectRoot),
    agents_md_hub: () => repairCaampMarkers(projectRoot),
  };

  for (const check of failedChecks) {
    const fixer = fixMap[check.check];
    if (!fixer) continue;

    try {
      const result = await fixer();
      results.push(result);
    } catch (err) {
      results.push({
        check: check.check,
        action: 'failed',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

// ============================================================================
// Startup Health Check (CLI unified entry point)
// ============================================================================

/**
 * Outcome of a startup health check. Tells the caller exactly what state
 * the system is in so it can route to init, upgrade, or proceed normally.
 */
export type StartupState = 'healthy' | 'needs_init' | 'needs_upgrade';

export interface StartupHealthCheck {
  check: string;
  status: 'pass' | 'warn' | 'fail';
  message: string;
  repaired?: boolean;
}

export interface StartupHealthResult {
  /** Overall system state after health check + auto-repair. */
  state: StartupState;
  /** True if the global ~/.cleo scaffold is healthy (after auto-repair). */
  globalHealthy: boolean;
  /** True if the project .cleo/ scaffold is present and healthy. */
  projectHealthy: boolean;
  /** Individual check results for logging/diagnostics. */
  checks: StartupHealthCheck[];
  /** Checks that failed and could not be auto-repaired. */
  failures: StartupHealthCheck[];
  /** Host system snapshot for diagnostics, error reports, and logging. */
  system: SystemInfo;
}

/**
 * Unified startup health check for CLI entry points.
 *
 * This is the single entry point for startup diagnostics. It follows a
 * three-phase approach:
 *
 * Phase 1: Global scaffold (~/.cleo/) — always auto-repaired.
 *   The global home is CLEO infrastructure, not project data. It is safe
 *   to create/repair unconditionally on every startup.
 *
 * Phase 2: Project detection — determines if this is an initialized project.
 *   Uses isProjectInitialized() from paths.ts as the SSoT for detection.
 *
 * Phase 3: Project health — lightweight checks on the project scaffold.
 *   If the project is initialized, runs check* functions to detect drift.
 *   Auto-repairs safe items (missing subdirs via ensureCleoStructure).
 *   Flags items requiring full upgrade (missing DB, config issues).
 *
 * Design principles:
 *   - SSoT: All checks delegate to scaffold.ts check* functions
 *   - DRY: No duplicated health-check logic
 *   - SRP: This function only diagnoses and does safe auto-repair
 *   - Graceful: Never throws. All errors are captured as check results.
 *   - Logged: Returns structured results for the caller to log via pino
 *
 * @param projectRoot - Absolute path to the project root (defaults to cwd)
 */
export async function startupHealthCheck(projectRoot?: string): Promise<StartupHealthResult> {
  const root = resolveOrCwd(projectRoot);
  const system = getSystemInfo();
  const checks: StartupHealthCheck[] = [];
  const failures: StartupHealthCheck[] = [];
  let globalHealthy = true;
  let projectHealthy = true;

  // ── Phase 1: Global scaffold (~/.cleo/) ──────────────────────────
  // Always auto-repair. This is infrastructure, not project data.
  try {
    // Check current state first (read-only)
    const globalHomeCheck = checkGlobalHome();
    const globalTemplateCheck = checkGlobalTemplates();
    const globalSchemaCheck = checkGlobalSchemas();

    const globalNeedsRepair =
      globalHomeCheck.status !== 'passed' ||
      globalTemplateCheck.status !== 'passed' ||
      !globalSchemaCheck.ok;

    if (globalNeedsRepair) {
      // Auto-repair home and templates via ensureGlobalScaffold (idempotent, safe)
      const scaffoldResult = await ensureGlobalScaffold();

      checks.push({
        check: 'global_home',
        status: 'pass',
        message:
          scaffoldResult.home.action === 'skipped'
            ? 'Global home already current'
            : `Global home ${scaffoldResult.home.action}: ${scaffoldResult.home.details ?? ''}`,
        repaired: scaffoldResult.home.action !== 'skipped',
      });

      // Schemas are read at runtime from the package path; only copy if stale
      if (!globalSchemaCheck.ok) {
        const { ensureGlobalSchemas } = await import('../schema-management.js');
        const schemaResult = ensureGlobalSchemas();
        checks.push({
          check: 'global_schemas',
          status: 'pass',
          message: `Schemas: ${schemaResult.installed} installed, ${schemaResult.updated} updated of ${schemaResult.total}`,
          repaired: schemaResult.installed > 0 || schemaResult.updated > 0,
        });
      } else {
        checks.push({
          check: 'global_schemas',
          status: 'pass',
          message: `All ${globalSchemaCheck.installed} schemas current`,
        });
      }

      checks.push({
        check: 'global_templates',
        status: 'pass',
        message:
          scaffoldResult.templates.action === 'skipped'
            ? 'Templates already current'
            : `Templates ${scaffoldResult.templates.action}: ${scaffoldResult.templates.details ?? ''}`,
        repaired: scaffoldResult.templates.action !== 'skipped',
      });
    } else {
      checks.push(
        { check: 'global_home', status: 'pass', message: 'Global home healthy' },
        {
          check: 'global_schemas',
          status: 'pass',
          message: `All ${globalSchemaCheck.installed} schemas current`,
        },
        { check: 'global_templates', status: 'pass', message: 'Templates present' },
      );
    }
  } catch (err) {
    // Global scaffold failure is non-fatal but degrades the system
    globalHealthy = false;
    const msg = err instanceof Error ? err.message : String(err);
    const failCheck: StartupHealthCheck = {
      check: 'global_scaffold',
      status: 'fail',
      message: `Global scaffold repair failed: ${msg}`,
    };
    checks.push(failCheck);
    failures.push(failCheck);
  }

  // ── Phase 2: Project detection ───────────────────────────────────
  if (!isProjectInitialized(root)) {
    checks.push({
      check: 'project_initialized',
      status: 'fail',
      message: 'Project not initialized (.cleo/ or tasks.db missing)',
    });

    return {
      state: 'needs_init',
      globalHealthy,
      projectHealthy: false,
      checks,
      failures,
      system,
    };
  }

  checks.push({
    check: 'project_initialized',
    status: 'pass',
    message: 'Project initialized',
  });

  // ── Phase 3: Lightweight project health checks ───────────────────
  // Run read-only check* functions to detect drift. Only auto-repair
  // safe structural items (missing subdirs). Flag everything else.

  const structureCheck = checkCleoStructure(root);
  const configCheck = checkConfig(root);
  const dbCheck = checkSqliteDb(root);
  const logDirCheck = checkLogDir(root);

  // Structure: auto-repairable (missing subdirs are safe to create)
  if (structureCheck.status !== 'passed') {
    try {
      await ensureCleoStructure(root);
      checks.push({
        check: 'cleo_structure',
        status: 'pass',
        message: 'Structure repaired: missing subdirectories created',
        repaired: true,
      });
    } catch (err) {
      projectHealthy = false;
      const msg = err instanceof Error ? err.message : String(err);
      const failCheck: StartupHealthCheck = {
        check: 'cleo_structure',
        status: 'fail',
        message: `Structure repair failed: ${msg}`,
      };
      checks.push(failCheck);
      failures.push(failCheck);
    }
  } else {
    checks.push({ check: 'cleo_structure', status: 'pass', message: 'Structure healthy' });
  }

  // Config: NOT auto-repairable on startup (requires explicit init/upgrade)
  if (configCheck.status === 'failed') {
    projectHealthy = false;
    const failCheck: StartupHealthCheck = {
      check: 'config',
      status: 'fail',
      message: configCheck.message,
    };
    checks.push(failCheck);
    failures.push(failCheck);
  } else {
    checks.push({
      check: 'config',
      status: configCheck.status === 'warning' ? 'warn' : 'pass',
      message: configCheck.message,
    });
  }

  // SQLite DB: NOT auto-repairable on startup
  if (dbCheck.status === 'failed') {
    projectHealthy = false;
    const failCheck: StartupHealthCheck = {
      check: 'sqlite_db',
      status: 'fail',
      message: dbCheck.message,
    };
    checks.push(failCheck);
    failures.push(failCheck);
  } else {
    checks.push({
      check: 'sqlite_db',
      status: dbCheck.status === 'warning' ? 'warn' : 'pass',
      message: dbCheck.message,
    });
  }

  // Log directory: auto-repairable (part of ensureCleoStructure above,
  // but verify explicitly since it was just added to REQUIRED_CLEO_SUBDIRS)
  if (logDirCheck.status !== 'passed') {
    // ensureCleoStructure above should have created it, but check again
    checks.push({
      check: 'log_dir',
      status: 'warn',
      message: logDirCheck.message,
    });
  } else {
    checks.push({ check: 'log_dir', status: 'pass', message: 'Log directory present' });
  }

  // Brain.db: warning-level check (not a startup failure)
  const brainDbCheck = checkBrainDb(root);
  checks.push({
    check: 'brain_db',
    status: brainDbCheck.status === 'passed' ? 'pass' : 'warn',
    message: brainDbCheck.message,
  });

  // Memory bridge: info-level check
  const memBridgeCheck = checkMemoryBridge(root);
  checks.push({
    check: 'memory_bridge',
    status: memBridgeCheck.status === 'passed' ? 'pass' : 'warn',
    message: memBridgeCheck.message,
  });

  // Nexus bridge: info-level check (T552)
  const nexusBridgeCheck = checkNexusBridge(root);
  checks.push({
    check: 'nexus_bridge',
    status: nexusBridgeCheck.status === 'passed' ? 'pass' : 'warn',
    message: nexusBridgeCheck.message,
  });

  // NEXUS auto-registration (best-effort, never blocks startup)
  try {
    const { shouldAutoRegisterProject } = await import('../nexus/registry-hygiene.js');
    // T12324: a temp/scratch project never lands in a persistent registry.
    const register = shouldAutoRegisterProject(root, getCleoHome());
    if (register) {
      // T12470: a health check is not an explicit registration. The encounter
      // never mints an identity, never writes `.cleo/project-id`, and never
      // repoints an existing project's row to an unconfirmed checkout.
      await recordProjectEncounter(root);
    }
    checks.push({
      check: 'nexus_registration',
      status: 'pass',
      message: register
        ? 'NEXUS registry reconciled'
        : 'NEXUS registration skipped (temp-directory project)',
    });
  } catch {
    checks.push({
      check: 'nexus_registration',
      status: 'warn',
      message: 'NEXUS reconciliation skipped (non-fatal)',
    });
  }

  // Determine overall state
  const hasFailures = failures.length > 0;
  const state: StartupState = hasFailures && !projectHealthy ? 'needs_upgrade' : 'healthy';

  return {
    state,
    globalHealthy,
    projectHealthy,
    checks,
    failures,
    system,
  };
}
