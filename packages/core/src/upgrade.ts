/**
 * Core upgrade logic - unified project maintenance.
 *
 * Handles:
 *   1. Storage engine migration (JSON → SQLite)
 *   2. Schema version upgrades
 *   3. Structural repairs (checksums, missing fields)
 *   4. Global ~/.cleo data migration
 *
 * CLI delegates here (shared-core pattern).
 *
 * @task T4699
 * @epic T4454
 */

import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { UpgradeScope } from '@cleocode/contracts';
import { migrateHierarchyDefaults, migrateLegacyConfigFile } from './config/legacy-keys.js';
import { CleoError } from './errors.js';
import { ensureGitHooks } from './hooks.js';
import {
  initCoreSkills,
  initNexusRegistration,
  installGitHubTemplates,
  installHandoffRedirectStubs,
} from './init.js';
import { ensureInjection } from './injection.js';
import { detectLegacyAgentOutputs, migrateAgentOutputs } from './migration/agent-outputs.js';
import type { MbxRunner } from './orchestrate/agentmbx.js';
import {
  getCleoHome,
  getConfigPath,
  getGlobalConfigPath,
  getProjectRoot,
  resolveCleoDir,
  tryResolveCleoDir,
} from './paths.js';
import { readProjectInfoAtDirectory } from './project-scope.js';
import type { RepairAction } from './repair.js';
import {
  createUpgradeFileJournal,
  type UpgradeFileChange,
} from './scaffold/upgrade-file-journal.js';
import {
  ensureCleoGitRepo,
  ensureCleoStructure,
  ensureConfig,
  ensureGitignore,
  ensureProjectContext,
  ensureProjectInfo,
  ensureSqliteDb,
  ensureWorktreeInclude,
  removeCleoFromRootGitignore,
} from './scaffold.js';
import { cleanProjectSchemas, ensureGlobalSchemas } from './schema-management.js';
import { acquireLock, forceCheckpointBeforeOperation, type ReleaseFn } from './store/index.js';
import { describeSnapshotMiss } from './store/snapshot-gate.js';
// applyPerfPragmas no longer needed here — openCleoDb applies SSoT pragmas (T9189)
import {
  assessLegacyJson,
  checkStorageMigration,
  findTaskStorePath,
  type PreflightResult,
} from './system/storage-preflight.js';

/** A single upgrade action with status. */
export interface UpgradeAction {
  action: string;
  status: 'applied' | 'skipped' | 'preview' | 'error';
  details: string;
  reason?: string;
  fix?: string;
  /** Rows a data repair cleared, with the value each held (T16897). */
  receipt?: ReadonlyArray<{ id: string; completedAt: string }>;
}

export type { UpgradeScope };

/**
 * A step an upgrade run has just started, in the order it runs. A project run
 * reports `storage`, `repairs`, then `maintenance`; a global-only run reports
 * `global`. A run that stops early reports no later step.
 */
export interface UpgradeStep {
  /** What the run covers. */
  scope: UpgradeScope;
  /** The step that started. */
  phase: 'storage' | 'repairs' | 'maintenance' | 'global';
}

/** Full upgrade result. */
export interface UpgradeResult {
  /** What the run covered (T16902). */
  scope: UpgradeScope;
  success: boolean;
  upToDate: boolean;
  dryRun: boolean;
  actions: UpgradeAction[];
  applied: number;
  errors: string[];
  /** Summary of what was checked (added for --diagnose and bare upgrade). */
  summary?: UpgradeSummary;
  /**
   * Every project file this run changed, each with the backup of its previous
   * bytes (`null` when the file was created). Empty for a dry run (T13409).
   */
  fileChanges: UpgradeFileChange[];
  /** Storage migration sub-result (if migration was triggered). */
  storageMigration?: {
    migrated: boolean;
    tasksImported: number;
    archivedImported: number;
    sessionsImported: number;
    warnings: string[];
  };
}

/** Counts of what upgrade checked/applied/skipped. */
export interface UpgradeSummary {
  checked: number;
  applied: number;
  skipped: number;
  errors: number;
  warnings: string[];
}

/** A single diagnostic finding from --diagnose. */
export interface DiagnoseFinding {
  check: string;
  status: 'ok' | 'warning' | 'error';
  details: string;
  fix?: string;
}

/** Result from diagnoseUpgrade(). */
export interface DiagnoseResult {
  success: boolean;
  findings: DiagnoseFinding[];
  summary: { ok: number; warnings: number; errors: number };
}

/**
 * Run a full upgrade pass on the project .cleo/ directory.
 *
 * Steps:
 *   1. Pre-flight storage check (JSON → SQLite)
 *   2. If migration needed and not dry-run, run auto-migration with backup
 *   3. Schema version checks on JSON files
 *   4. Structural repairs (checksums, missing fields)
 *
 * @param options.dryRun  Preview changes without applying
 * @param options.includeGlobal  Also check global ~/.cleo
 * @param options.autoMigrate  Auto-migrate storage if needed (default: true)
 * @param options.forceDetect  Force re-detection of project type (ignore staleness)
 * @param options.mapCodebase  Run full codebase analysis and store to brain.db
 * @param options.projectName  Rename the project (`.cleo/project.json`, registry and Nexus label — T12716)
 * @param options.migrateHierarchyDefaults  Remove zero sibling caps with a backup and notice, restoring profile defaults
 * @param options.agentMbxRunner  Runner for the `agentmbx` CLI used to record the lead mailbox (T14448).
 *   Tests inject a fake; default is the real CLI.
 * @param options.cantParses  Whether a `.cant` file parses with the current CANT grammar. Core does not
 *   depend on `@cleocode/cant`, so the CLI supplies it; with it the agent registry sync reports
 *   unparseable agents (D-007) and refreshes unedited seeds from their packaged templates (T14655).
 * @param options.trackCleoFiles  Remove the project's own ignore rule for `.cleo/`, so the CLEO files
 *   can be tracked (T16780). Without it that rule is left alone.
 * @param options.githubTemplates  Write the missing GitHub issue and PR templates (T16780)
 * @param options.globalWhenNoProject  Outside every CLEO project, run the global part alone and
 *   say so, instead of failing (T16902). Callers that name a project they expect leave it off.
 * @param options.projectOnlyFlags  Flags the caller was given that need a project; outside every
 *   project the run is refused and names them, whatever `globalWhenNoProject` says (T16902)
 * @param options.clearFalseCompletedAt  Also clear the completion time an older repair stamped on
 *   cancelled tasks (T16897); off by default
 * @param options.onStep  Called as each step starts, so a caller shows only what ran (T16902)
 * @param options.cwd  Project directory override
 */
export async function runUpgrade(
  options: {
    dryRun?: boolean;
    includeGlobal?: boolean;
    autoMigrate?: boolean;
    forceDetect?: boolean;
    mapCodebase?: boolean;
    projectName?: string;
    migrateHierarchyDefaults?: boolean;
    agentMbxRunner?: MbxRunner;
    cantParses?: (cantPath: string) => Promise<boolean>;
    trackCleoFiles?: boolean;
    githubTemplates?: boolean;
    globalWhenNoProject?: boolean;
    projectOnlyFlags?: readonly string[];
    clearFalseCompletedAt?: boolean;
    onStep?: (step: UpgradeStep) => void;
    cwd?: string;
  } = {},
): Promise<UpgradeResult> {
  const isDryRun = options.dryRun ?? false;
  const autoMigrate = options.autoMigrate ?? true;
  const actions: UpgradeAction[] = [];
  const errors: string[] = [];
  let storageMigrationResult: UpgradeResult['storageMigration'];

  // T16902: outside every project there is no project part; the global part still runs.
  if (options.globalWhenNoProject && tryResolveCleoDir(options.cwd) === null) {
    const searchedFrom = resolve(options.cwd ?? process.cwd()); // CWD-OK: no project exists here; this names where the search for one started
    const flags = options.projectOnlyFlags ?? [];
    if (flags.length > 0) {
      const details = `${flags.join(', ')} ${flags.length === 1 ? 'needs' : 'need'} a CLEO project, and none was found in ${searchedFrom} or above it`;
      return failedBeforeProject(isDryRun, {
        action: 'project_upgrade',
        status: 'error',
        details,
        fix: 'cd into a CLEO project and run the command there',
      });
    }
    return runGlobalOnlyUpgrade(
      searchedFrom,
      isDryRun,
      options.includeGlobal ?? false,
      options.onStep,
    );
  }

  // ── Step 1: Pre-flight storage check ──────────────────────────────
  options.onStep?.({ scope: 'project', phase: 'storage' });
  // T16902: a `.cleo` that cannot be read is an error that names it.
  const unreadable = unreadableCleoDir(options.cwd);
  if (unreadable !== null) {
    return failedBeforeProject(isDryRun, {
      action: 'storage_preflight',
      status: 'error',
      details: `The project directory ${unreadable.path} cannot be read (${unreadable.code})`,
      fix: `Make ${unreadable.path} readable for your user, then run \`cleo upgrade\` again`,
    });
  }
  let preflight: PreflightResult;
  try {
    preflight = checkStorageMigration(options.cwd);
  } catch (err) {
    actions.push({
      action: 'storage_preflight',
      status: 'error',
      details: `Pre-flight check failed: ${String(err)}`,
    });
    return {
      scope: 'project',
      success: false,
      upToDate: false,
      dryRun: isDryRun,
      actions,
      applied: 0,
      errors: [String(err)],
      fileChanges: [],
    };
  }

  // Determine what actions are actually needed
  const cleoDir = resolveCleoDir(options.cwd);
  // T13409: every project file upgrade edits is backed up first and listed.
  const journal = createUpgradeFileJournal(journalRoot(options.cwd, cleoDir), cleoDir);
  // T16897: the live store is `cleo.db`; the preflight resolves it. Only the
  // JSON migration below still writes the pre-consolidation `tasks.db`.
  const legacyDbPath = join(cleoDir, 'tasks.db');
  const legacyDbExists = existsSync(legacyDbPath);
  const storePath = findTaskStorePath(options.cwd);
  const liveStoreExists = storePath !== null && storePath !== legacyDbPath;

  const legacyRecordCount =
    preflight.details.todoJsonTaskCount +
    preflight.details.archiveJsonTaskCount +
    preflight.details.sessionsJsonCount;

  // Migration needed only if: no tasks.db exists AND JSON has data
  let needsMigration = !legacyDbExists && legacyRecordCount > 0;
  // T16897: old task files are never deleted. Beside a live `cleo.db` they are
  // judged by content: an empty store takes the migration (its `tasks.db` is
  // imported when the store is next opened); otherwise the files stay and are
  // named, with whether the store holds every entry of theirs.
  const legacyFileList = (
    [
      ['todo.json', preflight.details.todoJsonExists, preflight.details.todoJsonTaskCount],
      [
        'todo-archive.json',
        preflight.details.archiveJsonExists,
        preflight.details.archiveJsonTaskCount,
      ],
      ['sessions.json', preflight.details.sessionsJsonExists, preflight.details.sessionsJsonCount],
    ] as const
  ).filter(([, exists]) => exists);
  const legacyFileNames = legacyFileList.map(([name]) => name);
  const legacyFiles = legacyFileList
    .map(([name, , count]) => `${name} (${count} ${count === 1 ? 'entry' : 'entries'})`)
    .join(', ');
  const maybeNotTakenOver = (why: string): UpgradeAction => {
    const details = `Old task files, maybe never taken over: ${legacyFiles}. ${why} Nothing was deleted.`;
    return {
      action: 'legacy_json_files',
      status: 'skipped',
      details,
      reason: details,
      fix: 'Check these files under .cleo/ against `cleo list`; they stay until you remove them.',
    };
  };
  let legacyJsonAction: UpgradeAction | null = null;
  // Entries with an id that the live store lacks; `null` when there is no live store to ask.
  let missingFromStore: number | null = null;
  if (legacyFiles.length > 0 && liveStoreExists) {
    needsMigration = false;
    try {
      const coverage =
        legacyRecordCount > 0
          ? await assessLegacyJson(options.cwd)
          : { withId: 0, covered: 0, withoutId: 0, storeTasks: 0 };
      const missing = coverage.withId - coverage.covered;
      missingFromStore = missing;
      const unchecked =
        coverage.withoutId > 0
          ? ` ${coverage.withoutId} entries have no id and could not be checked.`
          : '';
      if (missing <= 0) {
        legacyJsonAction = {
          action: 'legacy_json_files',
          status: 'skipped',
          details: `Old task files, all entry ids present in the store (ids compared, not contents): ${legacyFiles}.${unchecked} Nothing was deleted.`,
        };
      } else if (coverage.storeTasks === 0 && !legacyDbExists) {
        // The migration writes `tasks.db`, which reaches `cleo.db` only through
        // the import on the next open. When that import is switched off or
        // sealed, migrating would leave a `tasks.db` nothing reads.
        const exodusOff = ['1', 'true'].includes(process.env.CLEO_DISABLE_EXODUS_ON_OPEN ?? '');
        let blocked: string | null = null;
        if (exodusOff) {
          blocked =
            'CLEO_DISABLE_EXODUS_ON_OPEN is set, which switches off the import into cleo.db';
        } else {
          // Asked as the import itself asks (store path and handle), so a
          // marker it would refuse is refused here too.
          try {
            const { hasExodusCompleteMarker } = await import('./store/exodus/archive.js');
            const { getNativeDb } = await import('./store/sqlite.js');
            const native = getNativeDb(getProjectRoot(options.cwd));
            if (hasExodusCompleteMarker('project', options.cwd, storePath, native ?? undefined)) {
              blocked = 'this store is sealed as already migrated, so it takes no further import';
            }
          } catch (err) {
            blocked = `the migration marker of this store could not be read (${err instanceof Error ? err.message : String(err)})`;
          }
        }
        if (blocked === null) {
          needsMigration = true;
        } else {
          const paths = legacyFileNames.map((name) => join(cleoDir, name)).join(', ');
          const details = `Old task files hold ${missing} entries that are not in cleo.db, and they cannot be taken over: ${blocked}. Nothing was changed; the files stay at ${paths}.`;
          legacyJsonAction = {
            action: 'storage_migration',
            status: 'error',
            details,
            fix: exodusOff
              ? 'Unset CLEO_DISABLE_EXODUS_ON_OPEN and run `cleo upgrade` again'
              : 'No command takes these files over for such a store yet (tracked as T16888); keep the files.',
          };
          errors.push(details);
        }
      } else {
        legacyJsonAction = maybeNotTakenOver(
          `${missing} of ${coverage.withId} entries are not in the store.${unchecked}`,
        );
      }
    } catch (err) {
      legacyJsonAction = maybeNotTakenOver(
        `They could not be compared with the store (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
  } else if (legacyFiles.length > 0 && legacyDbExists) {
    legacyJsonAction = maybeNotTakenOver(
      'This project has no cleo.db yet, so they could not be compared with it.',
    );
  }

  // What a pending migration is about, in words that hold beside a live store too.
  const pendingMigration =
    missingFromStore !== null
      ? `${missingFromStore} entries in old task files are not in cleo.db (${legacyFiles})`
      : preflight.summary;

  if (needsMigration) {
    if (isDryRun) {
      actions.push({
        action: 'storage_migration',
        status: 'preview',
        details: pendingMigration,
        fix: 'cleo upgrade',
      });
    } else if (autoMigrate) {
      // Auto-migrate with SAFE backup-first approach.
      // CRITICAL: Never delete tasks.db without a verified backup.
      // Previous implementation (pre-2026.2.6) had a destructive bug
      // that unconditionally deleted tasks.db before migration, causing
      // total data loss of 4,295 tasks. This fix follows the project's
      // atomic operation pattern: backup → migrate to temp → validate → rename.
      let migrationLock: ReleaseFn | null = null;
      try {
        // CRITICAL: Acquire migration lock before any destructive operations
        const cleoDir = resolveCleoDir(options.cwd);
        const dbPath = join(cleoDir, 'tasks.db');
        try {
          migrationLock = await acquireLock(dbPath, { stale: 30_000, retries: 0 });
        } catch {
          // Lock acquisition failed — another migration is in progress
          actions.push({
            action: 'storage_migration',
            status: 'error',
            details: 'Cannot acquire migration lock: Another migration is currently in progress',
            fix: 'Wait for the other migration to complete, then retry.',
          });
          errors.push('Cannot acquire migration lock: Another migration is currently in progress');
          return {
            scope: 'project',
            success: false,
            upToDate: false,
            dryRun: isDryRun,
            actions,
            applied: 0,
            errors,
            fileChanges: journal.changes,
          };
        }

        // T12708: the storage migration renames a new database over the store
        // (and restores it on failure) — an open-time rewrite. A
        // worktree-resident store is refused; a run from a worktree against
        // the owning project's store proceeds and is audited first.
        const { assertOwnerStoreRewriteConfirmed, invocationDirectory } = await import(
          './store/worktree-isolation-guard.js'
        );
        let rewriteRefusal: CleoError | null = null;
        try {
          assertOwnerStoreRewriteConfirmed('storage migration', dbPath, {
            cwd: invocationDirectory(options.cwd),
            openTime: true,
          });
        } catch (err) {
          if (!(err instanceof CleoError)) throw err;
          rewriteRefusal = err;
        }
        if (rewriteRefusal !== null) {
          actions.push({
            action: 'storage_migration',
            status: 'error',
            details: rewriteRefusal.message,
            fix: rewriteRefusal.fix ?? undefined,
          });
          errors.push(rewriteRefusal.message);
          return {
            scope: 'project',
            success: false,
            upToDate: false,
            dryRun: isDryRun,
            actions,
            applied: 0,
            errors,
            fileChanges: journal.changes,
          };
        }

        // CRITICAL: Force checkpoint before ANY destructive operations
        const preSnapshot = await forceCheckpointBeforeOperation('storage-migration', options.cwd);
        // T12508: tell the user when no fresh snapshot was taken. Migration
        // still proceeds — the verified pre-migration copy below is its backup.
        const snapshotMiss = describeSnapshotMiss(preSnapshot);
        if (snapshotMiss) {
          actions.push({
            action: 'pre_migration_snapshot',
            status: 'skipped',
            details: 'No fresh SQLite snapshot was taken before the storage migration',
            reason: snapshotMiss,
            fix: 'The migration keeps a verified copy in .cleo/backups/safety/. Run `cleo backup add` afterwards for a fresh snapshot.',
          });
        }

        // Initialize migration state tracking
        const { MigrationLogger } = await import('./migration/logger.js');
        const {
          createMigrationState,
          updateMigrationPhase,
          updateMigrationProgress,
          addMigrationWarning,
          completeMigration,
          failMigration,
        } = await import('./migration/state.js');
        const logger = new MigrationLogger(cleoDir);
        await createMigrationState(cleoDir, {
          todoJson: { path: join(cleoDir, 'todo.json'), checksum: '' },
          sessionsJson: { path: join(cleoDir, 'sessions.json'), checksum: '' },
          archiveJson: { path: join(cleoDir, 'todo-archive.json'), checksum: '' },
        });
        await updateMigrationPhase(cleoDir, 'backup');
        logger.info('init', 'start', 'Migration state initialized');
        const dbBackupPath = join(
          cleoDir,
          'backups',
          'safety',
          `tasks.db.pre-migration.${Date.now()}`,
        );
        const dbTempPath = join(cleoDir, 'tasks.db.migrating');

        // Step 1: Backup existing tasks.db if it exists (NEVER delete without backup)
        if (existsSync(dbPath)) {
          const backupDir = join(cleoDir, 'backups', 'safety');
          if (!existsSync(backupDir)) {
            mkdirSync(backupDir, { recursive: true });
          }
          copyFileSync(dbPath, dbBackupPath);

          // Verify backup integrity: SHA-256 checksum + SQLite open check
          const { createHash } = await import('node:crypto');
          const origChecksum = createHash('sha256').update(readFileSync(dbPath)).digest('hex');
          const backupChecksum = createHash('sha256')
            .update(readFileSync(dbBackupPath))
            .digest('hex');
          if (origChecksum !== backupChecksum) {
            throw new Error(
              `Backup verification failed: checksum mismatch. ` +
                `Aborting migration to prevent data loss.`,
            );
          }
          const { validateSqliteDatabase } = await import('./store/atomic.js');
          const backupIsValid = await validateSqliteDatabase(dbBackupPath);
          if (!backupIsValid) {
            throw new Error(
              `Backup verification failed: backup is not a valid SQLite database. ` +
                `Aborting migration to prevent data loss.`,
            );
          }
          logger.info('backup', 'verified', 'Backup integrity verified', {
            checksum: origChecksum,
          });
        }

        // Step 2: Remove temp DB if leftover from a previous failed attempt
        if (existsSync(dbTempPath)) {
          const { unlinkSync } = await import('node:fs');
          unlinkSync(dbTempPath);
        }

        // Step 3: Save config backup in case we need to restore after failure
        const configPath = join(cleoDir, 'config.json');
        let configBackup: string | null = null;
        if (existsSync(configPath)) {
          configBackup = readFileSync(configPath, 'utf-8');
        }

        // Step 4: Close any existing DB connection before migration
        const { resetDbState } = await import('./store/sqlite.js');
        resetDbState();

        // Step 5 removed — do not delete original DB; atomic rename preserves it until new DB is verified

        // Step 6: Migrate JSON → temp DB, then atomically rename into place
        await updateMigrationPhase(cleoDir, 'import');
        const { migrateJsonToSqliteAtomic } = await import('./store/migration-sqlite.js');
        const { atomicDatabaseMigration, validateSqliteDatabase: validateDb } = await import(
          './store/atomic.js'
        );
        const result = await migrateJsonToSqliteAtomic(options.cwd, dbTempPath, logger);

        // Step 6b: Atomically rename temp DB into place (only if migration succeeded)
        if (result.success) {
          const atomicResult = await atomicDatabaseMigration(dbPath, dbTempPath, validateDb);
          if (!atomicResult.success) {
            throw new Error(
              `Atomic rename failed: ${atomicResult.error}. Original database preserved.`,
            );
          }
        }

        // Update progress
        await updateMigrationProgress(cleoDir, {
          tasksImported: result.tasksImported,
          archivedImported: result.archivedImported,
          sessionsImported: result.sessionsImported,
        });

        // Log any warnings
        for (const warning of result.warnings) {
          await addMigrationWarning(cleoDir, warning);
          logger.warn('import', 'warning', warning);
        }

        // Step 7: Close db connection so config update doesn't conflict
        resetDbState();

        // Step 8: Validate migration result before committing
        if (result.success) {
          // Verify the new DB has reasonable data
          const totalImported = result.tasksImported + result.archivedImported;
          if (totalImported === 0 && existsSync(dbBackupPath)) {
            // Migration "succeeded" but imported nothing — likely a bug.
            // Restore from backup to prevent silent data loss.
            copyFileSync(dbBackupPath, dbPath);
            if (configBackup) {
              writeFileSync(configPath, configBackup);
            }
            actions.push({
              action: 'storage_migration',
              status: 'error',
              details: 'Migration imported 0 tasks despite existing data. Restored from backup.',
              fix: 'Run `cleo upgrade --dry-run` to diagnose, then retry.',
            });
            errors.push('Migration imported 0 tasks — restored from backup to prevent data loss');
          } else {
            // Migration successful with data — update config to sqlite
            let config: Record<string, unknown> = {};
            if (existsSync(configPath)) {
              try {
                config = JSON.parse(readFileSync(configPath, 'utf-8'));
              } catch {
                // Start fresh config
              }
            }
            if (!config.storage || typeof config.storage !== 'object') {
              config.storage = {};
            }
            (config.storage as Record<string, unknown>).engine = 'sqlite';
            writeFileSync(configPath, JSON.stringify(config, null, 2));

            actions.push({
              action: 'storage_migration',
              status: 'applied',
              details:
                `Migrated to SQLite: ${result.tasksImported} tasks, ` +
                `${result.archivedImported} archived, ${result.sessionsImported} sessions`,
            });
            storageMigrationResult = {
              migrated: true,
              tasksImported: result.tasksImported,
              archivedImported: result.archivedImported,
              sessionsImported: result.sessionsImported,
              warnings: result.warnings,
            };

            // Mark migration as complete
            await updateMigrationPhase(cleoDir, 'complete');
            await completeMigration(cleoDir);
            logger.info('complete', 'finish', 'Migration completed successfully');
          }
        } else {
          // Migration had errors — restore DB and config from backup
          if (existsSync(dbBackupPath)) {
            copyFileSync(dbBackupPath, dbPath);
          }
          if (configBackup) {
            writeFileSync(configPath, configBackup);
          }

          // Mark migration as failed
          await updateMigrationPhase(cleoDir, 'failed');
          for (const error of result.errors) {
            await addMigrationWarning(cleoDir, `ERROR: ${error}`);
          }
          await failMigration(cleoDir, result.errors.join('; '));
          logger.error('failed', 'error', 'Migration failed', { errors: result.errors });

          actions.push({
            action: 'storage_migration',
            status: 'error',
            details: `Migration failed: ${result.errors.join('; ')}. Restored from backup.`,
            fix: preflight.fix ?? undefined,
          });
          errors.push(...result.errors);
        }
      } catch (err) {
        // Catastrophic error — attempt to restore from backup
        try {
          const cleoDir = resolveCleoDir(options.cwd);
          const dbPath = join(cleoDir, 'tasks.db');
          const safetyDir = join(cleoDir, 'backups', 'safety');
          if (existsSync(safetyDir)) {
            // Find most recent pre-migration backup
            const backups = readdirSync(safetyDir)
              .filter((f) => f.startsWith('tasks.db.pre-migration.'))
              .sort()
              .reverse();
            if (backups.length > 0 && !existsSync(dbPath)) {
              copyFileSync(join(safetyDir, backups[0]), dbPath);
            }
          }
        } catch {
          // Best-effort recovery — don't mask original error
        }
        actions.push({
          action: 'storage_migration',
          status: 'error',
          details: `Migration error: ${String(err)}`,
          fix: preflight.fix ?? undefined,
        });
        errors.push(String(err));
      } finally {
        // Always release the migration lock
        if (migrationLock) {
          try {
            await migrationLock();
          } catch {
            // Best-effort lock release
          }
        }
      }
    } else {
      // autoMigrate=false: just report
      // T16897: said with a reason, so a caller that hides routine skips shows it.
      actions.push({
        action: 'storage_migration',
        status: 'skipped',
        details: pendingMigration,
        reason: pendingMigration,
        fix: 'cleo upgrade',
      });
    }
  } else {
    actions.push({
      action: 'storage_preflight',
      status: 'skipped',
      details: preflight.summary,
      reason:
        storePath !== null
          ? 'SQLite DB exists and is accessible — no migration needed. Use --diagnose for column/migration validation.'
          : 'No legacy JSON data found and no DB exists — nothing to migrate.',
    });
  }
  if (legacyJsonAction) actions.push(legacyJsonAction);

  // T16897: beside a live `cleo.db` the migration counts only once the
  // entries are in `cleo.db` itself, not in the `tasks.db` it wrote.
  const migrated = actions.find((a) => a.action === 'storage_migration' && a.status === 'applied');
  if (migrated && liveStoreExists) {
    let lacking: string | null = null;
    try {
      // Like with like: entries with an id against the ids the store holds.
      const coverage = await assessLegacyJson(options.cwd);
      const missing = coverage.withId - coverage.covered;
      if (missing > 0) lacking = `cleo.db still lacks ${missing} of ${coverage.withId} entries`;
    } catch (err) {
      lacking = `cleo.db could not be read afterwards (${err instanceof Error ? err.message : String(err)})`;
    }
    if (lacking !== null) {
      migrated.status = 'error';
      migrated.details = `The old task files were migrated into ${legacyDbPath}, but ${lacking}. The old task files are untouched.`;
      migrated.fix = 'Run `cleo doctor superseded-store`';
      errors.push(migrated.details);
      if (storageMigrationResult) storageMigrationResult.migrated = false;
    }
  }

  // ── Step 2: SQLite structural repairs ────────────────────────────
  // Direct Drizzle SQL updates — no TaskFile loading required.
  options.onStep?.({ scope: 'project', phase: 'repairs' });
  const hasTaskStore = findTaskStorePath(options.cwd) !== null;
  if (hasTaskStore) {
    // T16897: every result is kept as it returns, so a repair that throws
    // later cannot drop a backup or a repair that was already applied.
    const repairActions: RepairAction[] = [];
    let thrown: string | null = null;
    try {
      const { repairFalseCompletedAtOnCancelled, runAllRepairs } = await import('./repair.js');
      repairActions.push(...(await runAllRepairs(options.cwd, isDryRun)));
      // Asked for by name only; it has its own receipt and reuses a backup just taken.
      if (options.clearFalseCompletedAt) {
        const snapshot = repairActions.find(
          (a) => a.action === 'repair_snapshot' && a.status === 'applied',
        );
        repairActions.push(
          await repairFalseCompletedAtOnCancelled(options.cwd, isDryRun, snapshot),
        );
      }
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }
    for (const ra of repairActions) {
      // The repair asked for by name fails the run when it had rows to clear and did not run.
      const refused =
        ra.action === 'clear_false_completed_at' &&
        ra.status === 'skipped' &&
        ra.reason !== undefined;
      if (ra.status === 'error' || refused) {
        actions.push({ ...ra, status: 'error' });
        errors.push(ra.reason ?? ra.details);
      } else {
        actions.push(ra);
      }
    }
    if (thrown !== null) {
      const wrote = repairActions.some((a) => a.status === 'applied');
      if (wrote || options.clearFalseCompletedAt) {
        const details = `A repair failed${wrote ? ' after the store was changed' : ''}: ${thrown}`;
        actions.push({ action: 'structural_repairs', status: 'error', details });
        errors.push(details);
      } else {
        actions.push({
          action: 'structural_repairs',
          status: 'skipped',
          details: 'The structural repairs did not run',
          reason: `structural repairs failed: ${thrown}`,
        });
      }
    }
  } else if (options.clearFalseCompletedAt) {
    const details = `--clear-false-completed-at found no task store in ${cleoDir}, so nothing could be cleared`;
    actions.push({ action: 'clear_false_completed_at', status: 'error', details });
    errors.push(details);
  }

  // ── Step 2a: Sequence state migration (.sequence/.sequence.json -> SQLite) ──
  if (hasTaskStore) {
    const legacySequenceFiles = ['.sequence', '.sequence.json'].filter((f) =>
      existsSync(join(cleoDir, f)),
    );

    if (legacySequenceFiles.length > 0) {
      if (isDryRun) {
        actions.push({
          action: 'sequence_migration',
          status: 'preview',
          details: `Would migrate legacy sequence file(s) to SQLite metadata: ${legacySequenceFiles.join(', ')}`,
        });
      } else {
        try {
          // The legacy files are renamed to `.migrated`, as before; nothing is deleted.
          const { migrateLegacySequence } = await import('./sequence/index.js');
          const counter = await migrateLegacySequence(options.cwd);
          actions.push({
            action: 'sequence_migration',
            status: 'applied',
            details: `Migrated legacy sequence state to SQLite (counter=${String(counter ?? 0)}).`,
          });
        } catch (err) {
          actions.push({
            action: 'sequence_migration',
            status: 'error',
            details: `Failed to migrate sequence state: ${String(err)}`,
          });
        }
      }
    }
  }

  // ── Step 2c: Docs identity migration (T14288) ────────────────────
  // Every legacy doc without a conduit identity gets its uid, its exact bytes
  // as the head version and a receipt (`cleo docs migrate`, default all: one
  // run, one backup). Upgrade is the owner-run convergence point; reads never
  // migrate. A store with nothing left runs no step and writes no snapshot.
  // The live store is `cleo.db` (the chokepoint's own path rule), never the
  // `tasks.db` decoy, which a store that never ran the JSON migration lacks.
  const { resolveDualScopeDbPath } = await import('./store/dual-scope-db.js');
  if (existsSync(resolveDualScopeDbPath('project', options.cwd))) {
    try {
      const docsRoot = getProjectRoot(options.cwd);
      const { getDb, getNativeDb } = await import('./store/sqlite.js');
      await getDb(docsRoot);
      const native = getNativeDb(docsRoot);
      if (native) {
        const { runLegacyDocMigration } = await import('./docs/legacy-doc-migration.js');
        const run = await runLegacyDocMigration({
          projectRoot: docsRoot,
          db: native,
          cwd: options.cwd ?? docsRoot,
          dryRun: isDryRun,
        });
        // Moved docs come from the receipts (a dry run reports the plan).
        const moved = isDryRun ? run.counts.toRekey : run.rekeyed.length;
        const touched = run.counts.toCapture + run.counts.toMarkDangling + moved;
        if (run.report.status !== 'completed') {
          actions.push({
            action: 'docs_migrate',
            status: 'error',
            details: `docs identity migration ${run.report.status}: ${run.report.failure ?? 'step failed'}`,
            fix: 'Run `cleo docs migrate --dry-run`, then `cleo docs migrate`, and read its failure.',
          });
          errors.push(`docs migrate: ${run.report.failure ?? run.report.status}`);
        } else if (touched > 0) {
          actions.push({
            action: 'docs_migrate',
            status: isDryRun ? 'preview' : 'applied',
            details:
              `${isDryRun ? 'Would give' : 'Gave'} ${run.counts.toCapture} legacy doc(s) their identity and head ` +
              `(${run.counts.versions} history rows, ${run.counts.toMarkDangling} recorded dangling); ` +
              `${isDryRun ? 'would move' : 'moved'} ${moved} doc(s) onto the shared identity`,
          });
        }
        // T14336: an old-recipe doc that cannot move is named, never left silent.
        if (run.rekeySkipped.length > 0) {
          actions.push({
            action: 'docs_migrate_stuck',
            status: 'skipped',
            details:
              `${run.rekeySkipped.length} doc(s) stay on the pre-T14332 identity: ` +
              run.rekeySkipped
                .map((d) => `${d.slug} (${d.reason}, held by ${d.holder})`)
                .join('; '),
            fix: 'Rename or retire the doc holding the shared identity, then run `cleo docs migrate`.',
          });
        }
        // T14288: identity rows adopted before the metadata columns existed get
        // their doc's metadata (deterministic, so every device writes the same).
        if (!isDryRun && run.report.status === 'completed') {
          const { mirrorUnmirroredConduitDocs } = await import('./store/conduit-doc-history.js');
          const mirrored = await mirrorUnmirroredConduitDocs(docsRoot);
          if (mirrored > 0) {
            actions.push({
              action: 'docs_identity_metadata',
              status: 'applied',
              details: `Mirrored the metadata of ${mirrored} doc(s) onto their identity`,
            });
          }
        }
        // T16705: docs an earlier version left named by a text they no longer have.
        // Also after a halted migration (T16739): it rolled back, this repair is its own.
        if (!isDryRun) {
          const { findReturnedDocs, settleReturnedDoc } = await import('./docs/returned-row.js');
          let settled = 0;
          for (const doc of await findReturnedDocs(docsRoot))
            if (await settleReturnedDoc(docsRoot, doc)) settled++;
          if (settled > 0) {
            actions.push({
              action: 'docs_returned_text',
              status: 'applied',
              details: `Named ${settled} doc(s) by their current text again`,
            });
          }
        }
      }
    } catch (err) {
      actions.push({
        action: 'docs_migrate',
        status: 'error',
        details: `docs identity migration failed: ${String(err)}`,
        fix: 'Run `cleo docs migrate --dry-run` to inspect the plan, and `cleo docs doctor --only returned-text --apply` for the repair that did not run.',
      });
      errors.push(`docs migrate: ${String(err)}`);
    }
  }

  // ── Step 3: global config, storage check and orchestrator (shared with a global-only run)
  options.onStep?.({ scope: 'project', phase: 'maintenance' });
  await globalConfigActions(isDryRun, options.includeGlobal ?? false, actions, errors);

  // ── Step 4a: the project's own rule for .cleo/ (T16780) ──────────
  // Removed only on request, and then never quietly: an error here is reported.
  if (options.trackCleoFiles) {
    const step = { action: 'root_gitignore_cleanup', fix: 'cleo upgrade --track-cleo-files' };
    try {
      const root = getProjectRoot(options.cwd);
      const { ownCleoIgnoreRule } = await import('./doctor/cleo-runtime-tracking.js');
      if (isDryRun) {
        const rule = ownCleoIgnoreRule(root);
        if (rule)
          actions.push({ ...step, status: 'preview', details: `Would remove the rule ${rule}` });
      } else {
        const { removed } = await removeCleoFromRootGitignore(root, journal);
        const rule = ownCleoIgnoreRule(root);
        if (rule)
          actions.push({
            action: step.action,
            status: 'error',
            details: `A rule outside the project's .gitignore still keeps .cleo/ out of git (${rule}). Remove it there by hand.`,
          });
        else if (removed)
          actions.push({
            action: step.action,
            status: 'applied',
            details: '.cleo/ removed from root .gitignore, as asked',
          });
      }
    } catch (err) {
      actions.push({
        ...step,
        status: 'error',
        details: `The rule for .cleo/ could not be removed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // ── Step 4: Gitignore integrity repair ───────────────────────────
  try {
    const projectRoot = getProjectRoot(options.cwd);
    if (isDryRun) {
      // Check current state for dry-run reporting
      const gitignorePath = join(cleoDir, '.gitignore');
      const { ownCleoIgnoreRule } = await import('./doctor/cleo-runtime-tracking.js');
      if (!options.trackCleoFiles && ownCleoIgnoreRule(projectRoot)) {
        actions.push({
          action: 'gitignore_integrity',
          status: 'skipped',
          details: 'The project ignores .cleo/ by its own rule',
        });
      } else if (!existsSync(gitignorePath)) {
        actions.push({
          action: 'gitignore_integrity',
          status: 'preview',
          details: 'Would create .cleo/.gitignore from template',
        });
      } else {
        actions.push({
          action: 'gitignore_integrity',
          status: 'preview',
          details: 'Would verify .cleo/.gitignore matches template',
        });
      }
    } else {
      const gitignoreResult = await ensureGitignore(projectRoot, { journal });
      actions.push({
        action: 'gitignore_integrity',
        status: gitignoreResult.action === 'skipped' ? 'skipped' : 'applied',
        details: gitignoreResult.details ?? gitignoreResult.action,
      });
    }
  } catch {
    // Gitignore repair is best-effort
  }

  // T16780: the project's own rule for .cleo/ is its setting. Say once what it leaves out.
  try {
    const { ownCleoIgnoreNotice, ownCleoIgnoreRule, uncoveredStoreWarning } = await import(
      './doctor/cleo-runtime-tracking.js'
    );
    const root = getProjectRoot(options.cwd);
    const rule = options.trackCleoFiles ? null : ownCleoIgnoreRule(root);
    if (rule) {
      const { text, shown } = ownCleoIgnoreNotice(root, rule);
      actions.push({
        action: 'root_gitignore',
        status: 'skipped',
        details: text,
        ...(shown && { reason: text }),
      });
    }
    const uncovered = isDryRun ? null : uncoveredStoreWarning(root);
    if (uncovered)
      actions.push({
        action: 'uncovered_store',
        status: 'skipped',
        details: 'git would take the CLEO store',
        reason: uncovered,
        fix: 'cleo doctor --fix',
      });
  } catch {
    // Advisory; `cleo doctor` says the same.
  }

  // ── Step 4b: git-tracked .cleo runtime files (T14549) ─────────────
  // Reported, never auto-untracked: untracking stages a deletion the owner
  // commits, so the fix stays the explicit `cleo doctor --fix`.
  try {
    const { trackedCleoRuntimeWarning } = await import('./doctor/cleo-runtime-tracking.js');
    const tracked = trackedCleoRuntimeWarning(getProjectRoot(options.cwd));
    if (tracked) {
      actions.push({
        action: 'tracked_cleo_runtime',
        status: 'skipped',
        details: 'git tracks .cleo runtime files',
        reason: tracked,
        fix: 'cleo doctor --fix',
      });
    }
  } catch {
    // The check is advisory; `cleo doctor` reports the same finding.
  }

  // ── Step 5: Agent-outputs migration (delegated to migration utility)
  try {
    const projectRoot = getProjectRoot(options.cwd);
    const detection = detectLegacyAgentOutputs(projectRoot, cleoDir);

    if (!detection.hasLegacy) {
      actions.push({
        action: 'agent_outputs_migration',
        status: 'skipped',
        details: 'No legacy output directories found',
      });
    } else if (isDryRun) {
      actions.push({
        action: 'agent_outputs_migration',
        status: 'preview',
        details: `Would migrate ${detection.legacyPaths.join(' + ')} → .cleo/agent-outputs/${detection.hasCanonical ? ' (merging with existing)' : ''}`,
      });
    } else {
      const result = migrateAgentOutputs(projectRoot, cleoDir);
      actions.push({
        action: 'agent_outputs_migration',
        status: result.migrated ? 'applied' : 'skipped',
        details: result.summary,
      });
    }
  } catch {
    // Agent outputs migration is best-effort
  }

  // ── Step 6: Project context re-detection ────────────────────────
  try {
    const projectRootForContext = getProjectRoot(options.cwd);
    // T13489: an existing project-context.json is the project's tracked file;
    // only `cleo upgrade --detect` re-detects it (keys and order kept).
    if (existsSync(join(cleoDir, 'project-context.json')) && !options.forceDetect) {
      actions.push({
        action: 'project_context_detection',
        status: 'skipped',
        details: 'project-context.json exists; left unchanged (re-detect: cleo upgrade --detect)',
      });
    } else if (isDryRun) {
      const contextPath = join(cleoDir, 'project-context.json');
      if (!existsSync(contextPath)) {
        actions.push({
          action: 'project_context_detection',
          status: 'preview',
          details: 'Would detect and create project-context.json',
        });
      } else {
        try {
          const context = JSON.parse(readFileSync(contextPath, 'utf-8'));
          if (context.detectedAt) {
            const daysSince =
              (Date.now() - new Date(context.detectedAt).getTime()) / (1000 * 60 * 60 * 24);
            if (daysSince > 30) {
              actions.push({
                action: 'project_context_detection',
                status: 'preview',
                details: `Would refresh project-context.json (${Math.round(daysSince)} days old)`,
              });
            } else {
              actions.push({
                action: 'project_context_detection',
                status: 'skipped',
                details: 'project-context.json is up to date',
              });
            }
          }
        } catch {
          actions.push({
            action: 'project_context_detection',
            status: 'preview',
            details: 'Would regenerate project-context.json (unreadable)',
          });
        }
      }
    } else {
      const contextResult = await ensureProjectContext(projectRootForContext, {
        staleDays: options.forceDetect ? 0 : 30,
        journal,
      });
      actions.push({
        action: 'project_context_detection',
        status: contextResult.action === 'skipped' ? 'skipped' : 'applied',
        details: contextResult.details ?? contextResult.action,
      });
    }
  } catch {
    // Project context detection is best-effort
  }

  // ── Step 7: Refresh project-scope injection ────────────────────
  // Strip legacy CLEO blocks and update CAAMP blocks.
  if (!isDryRun) {
    try {
      const projectRootForInjection = getProjectRoot(options.cwd);
      const injectionResult = await ensureInjection(projectRootForInjection, {
        mode: 'upgrade',
        journal,
      });
      actions.push({
        action: 'injection_refresh',
        status: injectionResult.action === 'skipped' ? 'skipped' : 'applied',
        details: injectionResult.details ?? 'Project docs refreshed',
      });
    } catch {
      // Injection refresh is best-effort
    }
  } else {
    actions.push({
      action: 'injection_refresh',
      status: 'preview',
      details: 'Would refresh project injection (strip legacy CLEO blocks, update CAAMP blocks)',
    });
  }

  // ── Step 8: Structural maintenance ──────────────────────────────
  if (options.migrateHierarchyDefaults) {
    try {
      const removed = await migrateHierarchyDefaults(getConfigPath(options.cwd), journal, isDryRun);
      actions.push({
        action: 'hierarchy_defaults',
        status: removed.length === 0 ? 'skipped' : isDryRun ? 'preview' : 'applied',
        details:
          removed.length === 0
            ? 'No zero-valued hierarchy sibling caps to remove'
            : `${isDryRun ? 'Would remove' : 'Removed'} zero-valued ${removed.join(', ')}; profile defaults apply when these caps are unset. This includes intentional unlimited overrides; set a cap to 0 again to retain unlimited. ${isDryRun ? 'The config would be backed up before writing.' : `Previous config backed up under ${journal.backupDir}.`}`,
      });
    } catch (err) {
      const details = `Failed to migrate hierarchy defaults: ${String(err)}`;
      actions.push({ action: 'hierarchy_defaults', status: 'error', details });
      errors.push(details);
    }
  }
  if (!isDryRun) {
    const projectRootForMaint = getProjectRoot(options.cwd);

    // Create missing .cleo subdirs
    try {
      const structResult = await ensureCleoStructure(projectRootForMaint);
      if (structResult.action !== 'skipped') {
        actions.push({
          action: 'ensure_structure',
          status: 'applied',
          details: structResult.details ?? 'Created missing directories',
        });
      }
    } catch (err) {
      actions.push({
        action: 'ensure_structure',
        status: 'error',
        details: `Directory structure setup failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // Ensure canonical `.worktreeinclude` at project root (T9983).
    // Legacy `.cleo/worktree-include` is preserved if present — `cleo doctor
    // --migrate-worktree-include` is the explicit migration verb.
    try {
      const worktreeResult = await ensureWorktreeInclude(projectRootForMaint, { journal });
      if (worktreeResult.action !== 'skipped') {
        actions.push({
          action: 'worktreeinclude',
          status: 'applied',
          details: worktreeResult.details ?? 'Created or updated .worktreeinclude',
        });
      }
    } catch (err) {
      actions.push({
        action: 'worktreeinclude',
        status: 'error',
        details: `Worktree include update failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // Create .cleo/config.json when missing. T13409: never force-regenerate it;
    // that replaced the user's settings with defaults on every upgrade.
    try {
      const configResult = await ensureConfig(projectRootForMaint);
      if (configResult.action !== 'skipped') {
        actions.push({
          action: 'config_file',
          status: 'applied',
          details: configResult.details ?? 'Regenerated config.json',
        });
      }
    } catch (err) {
      actions.push({
        action: 'config_file',
        status: 'error',
        details: `Config ensure failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // One-time rename of legacy config keys (T14375): orchestrator.contextThresholds
    // -> orchestrate.contextThresholds. Readers already accept the old key.
    try {
      const migratedKeys = await migrateLegacyConfigFile(getConfigPath(projectRootForMaint));
      if (migratedKeys.length > 0) {
        actions.push({
          action: 'config_legacy_keys',
          status: 'applied',
          details: `Moved ${migratedKeys.join(', ')} under orchestrate`,
        });
      }
    } catch (err) {
      actions.push({
        action: 'config_legacy_keys',
        status: 'error',
        details: `Legacy config key migration failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // Install/update git hooks
    try {
      const hooksResult = await ensureGitHooks(projectRootForMaint);
      if (hooksResult.action !== 'skipped') {
        actions.push({
          action: 'git_hooks',
          status: 'applied',
          details: hooksResult.details ?? 'Installed git hooks',
        });
      }
    } catch (err) {
      actions.push({
        action: 'git_hooks',
        status: 'error',
        details: `Git hooks setup failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // Regenerate project-info.json with current schema (preserves projectId + createdAt).
    try {
      const infoResult = await ensureProjectInfo(projectRootForMaint, { force: true });
      if (infoResult.action !== 'skipped') {
        actions.push({
          action: 'project_info',
          status: 'applied',
          details: infoResult.details ?? 'Regenerated project-info.json',
        });
      }
    } catch (err) {
      actions.push({
        action: 'project_info',
        status: 'error',
        details: `Project info update failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // T14448: with orchestrate.leadWorker.v1 on, record the project's lead
    // AgentMBX mailbox. `cleo init` refuses on an initialized project, so
    // `cleo upgrade` is the supported, non-destructive verb for it. An
    // existing record is kept; without agentmbx the warning is surfaced, not
    // swallowed.
    try {
      const { createAgentMbxClient, ensureLeadMailbox } = await import('./orchestrate/agentmbx.js');
      const project = await readProjectInfoAtDirectory(projectRootForMaint, cleoDir);
      const lead = await ensureLeadMailbox(
        projectRootForMaint,
        project,
        createAgentMbxClient(options.agentMbxRunner),
      );
      if (lead.action === 'recorded') {
        actions.push({
          action: 'lead_mailbox',
          status: 'applied',
          details: `Recorded lead mailbox: ${lead.leadMailbox.name}`,
        });
      } else if (lead.action === 'skipped') {
        actions.push({ action: 'lead_mailbox', status: 'skipped', details: lead.warning });
      }
    } catch (err) {
      // T14448: a swallowed failure would report upgrade success with no
      // mailbox and no warning — surface it instead.
      actions.push({
        action: 'lead_mailbox',
        status: 'error',
        details: `Lead mailbox: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    globalSchemasAction(actions);

    // Clean deprecated project schemas
    try {
      const cleanResult = await cleanProjectSchemas(projectRootForMaint);
      if (cleanResult.cleaned) {
        actions.push({
          action: 'clean_project_schemas',
          status: 'applied',
          details: 'Backed up and removed deprecated .cleo/schemas/',
        });
      }
    } catch (err) {
      actions.push({
        action: 'clean_project_schemas',
        status: 'error',
        details: `Deprecated project schemas cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // Initialize .cleo/.git checkpoint repo
    try {
      const gitRepoResult = await ensureCleoGitRepo(projectRootForMaint);
      if (gitRepoResult.action !== 'skipped') {
        actions.push({
          action: 'cleo_git_repo',
          status: 'applied',
          details: gitRepoResult.details ?? 'Created .cleo/.git checkpoint repository',
        });
      }
    } catch (err) {
      actions.push({
        action: 'cleo_git_repo',
        status: 'error',
        details: `Checkpoint git repo setup failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // Initialize SQLite database for fresh projects
    try {
      const dbResult = await ensureSqliteDb(projectRootForMaint);
      if (dbResult.action !== 'skipped') {
        actions.push({
          action: 'ensure_sqlite_db',
          status: 'applied',
          details: dbResult.details ?? 'SQLite database initialized',
        });
      }
    } catch (err) {
      actions.push({
        action: 'ensure_sqlite_db',
        status: 'error',
        details: `SQLite database ensure failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo doctor migrations',
      });
    }

    // Initialize brain.db for BRAIN memory system
    try {
      const { ensureBrainDb } = await import('./scaffold.js');
      const brainResult = await ensureBrainDb(projectRootForMaint);
      if (brainResult.action !== 'skipped') {
        actions.push({
          action: 'ensure_brain_db',
          status: 'applied',
          details: brainResult.details ?? 'brain.db initialized',
        });
      }
    } catch (err) {
      actions.push({
        action: 'ensure_brain_db',
        status: 'error',
        details: `BRAIN database ensure failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo doctor migrations',
      });
    }

    await globalAgentRegistryAction(actions);

    // Initialize conduit.db for project-tier agent messaging (T310)
    try {
      const { ensureConduitDb } = await import('./store/conduit-sqlite.js');
      const cdResult = await ensureConduitDb(projectRootForMaint);
      if (cdResult.action === 'created') {
        actions.push({
          action: 'ensure_conduit_db',
          status: 'applied',
          details: 'conduit.db created with full schema',
        });
      }
    } catch (err) {
      actions.push({
        action: 'ensure_conduit_db',
        status: 'error',
        details: `Conduit database ensure failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo doctor migrations',
      });
    }

    // Regenerate memory-bridge.md
    try {
      const { writeMemoryBridge } = await import('./memory/memory-bridge.js');
      const bridgeResult = await writeMemoryBridge(projectRootForMaint);
      if (bridgeResult.written) {
        actions.push({
          action: 'memory_bridge',
          status: 'applied',
          details: 'memory-bridge.md regenerated',
        });
      }
    } catch (err) {
      actions.push({
        action: 'memory_bridge',
        status: 'error',
        details: `Memory bridge refresh failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // T14378: canonical lead + worker agent files for every detected provider.
    // Replaced files are backed up through the journal; unsupported providers
    // and user-owned files are reported, not skipped silently.
    try {
      const { agentDefinitionReportLines, ensureAgentDefinitions } = await import(
        './agents/ensure-agent-definitions.js'
      );
      const lines = agentDefinitionReportLines(
        await ensureAgentDefinitions(projectRootForMaint, { journal }),
      );
      if (lines.applied.length > 0) {
        actions.push({
          action: 'agent_definition',
          status: 'applied',
          details: lines.applied.join(', '),
        });
      }
      for (const details of lines.warnings) {
        actions.push({ action: 'agent_definition', status: 'skipped', details });
      }
    } catch (err) {
      actions.push({
        action: 'agent_definition',
        status: 'error',
        details: `Agent definitions failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // Deploy starter CANT bundle (team + agents) to .cleo/cant/ if missing.
    // Ensures existing projects get agent definitions on upgrade, not just init. (T555)
    try {
      const { deployStarterBundle } = await import('./init.js');
      const cantCreated: string[] = [];
      const cantWarnings: string[] = [];
      await deployStarterBundle(cleoDir, cantCreated, cantWarnings);
      if (cantCreated.length > 0) {
        actions.push({
          action: 'cant_starter_bundle',
          status: 'applied',
          details: cantCreated.join(', '),
        });
      }
      for (const w of cantWarnings) {
        actions.push({
          action: 'cant_starter_bundle',
          status: 'skipped',
          details: w,
        });
      }
    } catch (err) {
      actions.push({
        action: 'cant_starter_bundle',
        status: 'error',
        details: `CANT starter bundle deploy failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // Reconcile agent registry against on-disk .cant files (T1243).
    // After seed-agents are deployed to disk, sync the global signaldock.db:agents
    // table so it reflects current truth. Reuses cleo agent doctor's
    // buildDoctorReport + reconcileDoctor (no duplication). Idempotent and
    // non-destructive: applies only D-002 orphan-row deletes + D-003 hash
    // refreshes by default, plus D-010 legacy-JSON import (importLegacyJson).
    // Path migration (D-008) is opt-in and not enabled here to avoid mutating
    // user paths during routine upgrade.
    try {
      const [
        { buildDoctorReport, reconcileDoctor },
        { ensureGlobalAgentRegistryDb, getGlobalAgentRegistryNativeDb },
      ] = await Promise.all([
        import('./store/agent-doctor.js'),
        import('./store/agent-registry-store.js'),
      ]);
      // E6-L6 (T11526): the agent registry lives in the legacy signaldock schema
      // inside the global cleo.db — ensureGlobalAgentRegistryDb() guarantees those
      // tables exist (openCleoDb('global') alone only runs the consolidated schema).
      await ensureGlobalAgentRegistryDb();
      const sdDb = getGlobalAgentRegistryNativeDb();
      if (!sdDb) {
        throw new Error(
          'upgrade: global signaldock cleo.db could not be opened (no native handle)',
        );
      }
      try {
        const doctorOptions = {
          projectRoot: projectRootForMaint,
          cantParses: options.cantParses,
        };
        const report = await buildDoctorReport(sdDb, doctorOptions);
        if (report.findings.length === 0) {
          actions.push({
            action: 'agent_registry_sync',
            status: 'skipped',
            details: 'Agent registry in sync with .cant files (no drift)',
          });
        } else {
          const reconciled = await reconcileDoctor(sdDb, report.findings, {
            importLegacyJson: true,
          });
          actions.push({
            action: 'agent_registry_sync',
            status: reconciled.repaired.length > 0 ? 'applied' : 'skipped',
            details:
              `Findings: ${report.summary.error} error(s), ${report.summary.warn} warning(s), ${report.summary.info} info; ` +
              `repaired: ${reconciled.repaired.length > 0 ? reconciled.repaired.join(', ') : '(none)'}; ` +
              `skipped: ${reconciled.skipped.length > 0 ? reconciled.skipped.join(', ') : '(none)'}`,
          });
          // T14655: an agent that still does not parse (edited, or no packaged
          // template) was left alone; name it with the command that fixes it.
          if (report.findings.some((f) => f.code === 'D-007' || f.code === 'D-012')) {
            const after = await buildDoctorReport(sdDb, doctorOptions);
            for (const f of after.findings) {
              if (f.code !== 'D-007' && f.code !== 'D-012') continue;
              actions.push({
                action: 'agent_cant_parse',
                status: 'skipped',
                details: `[${f.code}] ${f.subject}: ${f.message}`,
                reason: f.message,
                ...(f.fixCommand ? { fix: f.fixCommand } : {}),
              });
            }
          }
        }
      } finally {
        sdDb.close();
      }
    } catch (err) {
      actions.push({
        action: 'agent_registry_sync',
        status: 'error',
        details: `Agent registry reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'Run: cleo agent doctor --repair --import-legacy-json',
      });
    }

    await coreSkillsActions(actions);

    // Register with NEXUS
    try {
      const nexusCreated: string[] = [];
      const nexusWarnings: string[] = [];
      // T12470: maintenance never moves a registry row (encounter rules).
      await initNexusRegistration(projectRootForMaint, nexusCreated, nexusWarnings, {
        maintenance: true,
      });
      if (nexusCreated.length > 0) {
        actions.push({
          action: 'nexus_registration',
          status: 'applied',
          details: nexusCreated.join(', '),
        });
      }
    } catch (err) {
      actions.push({
        action: 'nexus_registration',
        status: 'error',
        details: `NEXUS registration failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo doctor projects',
      });
    }

    // Run codebase mapping if requested (delegates to core mapCodebase)
    if (options.mapCodebase) {
      try {
        const { mapCodebase } = await import('./codebase-map/index.js');
        const mapResult = await mapCodebase(projectRootForMaint, { storeToBrain: true });
        actions.push({
          action: 'codebase_map',
          status: 'applied',
          details: `Analyzed: ${mapResult.stack?.languages?.length ?? 0} languages, ${mapResult.concerns?.todos?.length ?? 0} TODOs found`,
        });
      } catch (err) {
        actions.push({
          action: 'codebase_map',
          status: 'error',
          details: `Codebase mapping failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // Update project name if requested: the same path as `cleo project rename`
    // (project.json, registry label, Nexus label hint — T12716).
    if (options.projectName) {
      try {
        const { renameProject } = await import('./project-lifecycle.js');
        const renamed = await renameProject(options.projectName, projectRootForMaint);
        actions.push(
          renamed.success
            ? {
                action: 'project_name_update',
                status: 'applied',
                details: `Project name set to "${renamed.data.newName}" in ${renamed.data.recordedIn ?? 'project-info.json'} (registry: ${renamed.data.registry ?? 'unknown'})${renamed.data.hint ? `; ${renamed.data.hint}` : ''}`,
              }
            : {
                action: 'project_name_update',
                status: 'error',
                details: renamed.error.message,
              },
        );
      } catch (err) {
        actions.push({
          action: 'project_name_update',
          status: 'error',
          details: `Project rename failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // GitHub issue/PR templates — only when asked (T16780)
    try {
      const { existsSync: fsExistsSync } = await import('node:fs');
      const { join: pathJoin } = await import('node:path');
      const hasGit = fsExistsSync(pathJoin(projectRootForMaint, '.git'));
      const hasGitHubTemplates = fsExistsSync(
        pathJoin(projectRootForMaint, '.github', 'ISSUE_TEMPLATE'),
      );

      if (options.githubTemplates && hasGit && !hasGitHubTemplates) {
        const ghCreated: string[] = [];
        const ghSkipped: string[] = [];
        await installGitHubTemplates(projectRootForMaint, ghCreated, ghSkipped);
        if (ghCreated.length > 0) {
          actions.push({
            action: 'github_templates',
            status: 'applied',
            details: `Installed ${ghCreated.length} GitHub template(s): ${ghCreated.join(', ')}`,
          });
        }
      }
    } catch (err) {
      actions.push({
        action: 'github_templates',
        status: 'error',
        details: `GitHub templates install failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // T1610: Replace deprecated markdown handoff files with redirect stubs.
    // Prevents fresh agents from reading stale markdown instead of running `cleo briefing`.
    try {
      const stubCreated: string[] = [];
      await installHandoffRedirectStubs(projectRootForMaint, stubCreated);
      for (const entry of stubCreated) {
        actions.push({
          action: 'handoff_redirect_stub',
          status: 'applied',
          details: entry,
        });
      }
    } catch (err) {
      actions.push({
        action: 'handoff_redirect_stub',
        status: 'error',
        details: `Handoff redirect stub install failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo upgrade',
      });
    }

    // T13128: the adapter discovery/install step was removed (it never found an
    // adapter in any project, and repaired it would have written the
    // user-global ~/.claude/settings.json). The hook step below is the only
    // provider install, and it reports every outcome.
    // T13124: the heavy-command hook (T12983) is its own step.
    // Every provider is synced on its own; each write, and each provider in use
    // whose hook could not be put in place, is reported, never swallowed.
    try {
      const { deliverHeavyCommandHooks, heavyHookReportLines } = await import(
        './resources/heavy-command-hook-delivery.js'
      );
      const { outcomes } = await deliverHeavyCommandHooks(projectRootForMaint);
      for (const line of heavyHookReportLines(outcomes)) {
        actions.push({ action: 'heavy_command_hook', ...line });
      }
    } catch (err) {
      actions.push({
        action: 'heavy_command_hook',
        status: 'error',
        details: 'heavy-command hook delivery failed',
        reason: `heavy-command hook delivery failed: ${err instanceof Error ? err.message : String(err)}`,
        fix: 'cleo doctor heavy-command-hook',
      });
    }

    // T13994 (ADR-098): upgrade no longer seeds the CleoOS hub; the Pi/CleoOS
    // harness is retiring (`cleo admin scaffold-hub` still seeds it).
  } else {
    // Dry-run reporting for new steps
    const { existsSync: fsExistsSync } = await import('node:fs');
    const { join: pathJoin } = await import('node:path');
    const hasGit = fsExistsSync(pathJoin(getProjectRoot(options.cwd), '.git'));
    const hasGitHubTemplates = fsExistsSync(
      pathJoin(getProjectRoot(options.cwd), '.github', 'ISSUE_TEMPLATE'),
    );
    if (options.githubTemplates && hasGit && !hasGitHubTemplates) {
      actions.push({
        action: 'github_templates',
        status: 'preview',
        details: 'Would install GitHub issue/PR templates to .github/',
        fix: 'cleo upgrade --github-templates',
      });
    }

    // T13124: preview the heavy-command hook delivery (read-only).
    try {
      const { inspectHeavyCommandHooks, isHeavyHookProblem } = await import(
        './resources/heavy-command-hook-delivery.js'
      );
      const { inspections } = await inspectHeavyCommandHooks(getProjectRoot(options.cwd));
      for (const inspection of inspections.filter(isHeavyHookProblem)) {
        actions.push({
          action: 'heavy_command_hook',
          status: 'preview',
          details: `Would ${inspection.state === 'blocked' ? 'not ' : ''}sync the heavy-command hook (${inspection.provider}, ${inspection.state}): ${inspection.detail}`,
          fix:
            inspection.state === 'blocked' && inspection.remedy
              ? inspection.remedy
              : 'cleo upgrade',
        });
      }
    } catch {
      /* preview only — `cleo doctor heavy-command-hook` reports a broken delivery */
    }

    // Dry-run preview for agent registry sync (T1243).
    // Read-only buildDoctorReport so users see drift before --fix.
    try {
      const [
        { buildDoctorReport },
        { ensureGlobalAgentRegistryDb, getGlobalAgentRegistryNativeDb },
      ] = await Promise.all([
        import('./store/agent-doctor.js'),
        import('./store/agent-registry-store.js'),
      ]);
      // E6-L6 (T11526): agent registry is the legacy signaldock schema inside the
      // global cleo.db — ensureGlobalAgentRegistryDb() guarantees those tables exist.
      await ensureGlobalAgentRegistryDb();
      const sdDb = getGlobalAgentRegistryNativeDb();
      if (!sdDb) {
        throw new Error(
          'upgrade: global signaldock cleo.db could not be opened (no native handle)',
        );
      }
      try {
        const report = await buildDoctorReport(sdDb, {
          projectRoot: getProjectRoot(options.cwd),
          cantParses: options.cantParses,
        });
        actions.push({
          action: 'agent_registry_sync',
          status: 'preview',
          details:
            report.findings.length === 0
              ? 'Agent registry in sync with .cant files (no drift)'
              : `Would reconcile ${report.findings.length} drift finding(s) (${report.summary.error} error / ${report.summary.warn} warn / ${report.summary.info} info) — see 'cleo agent doctor' for detail`,
        });
      } finally {
        sdDb.close();
      }
    } catch (err) {
      actions.push({
        action: 'agent_registry_sync',
        status: 'preview',
        details: `Would reconcile agent registry against .cant files (preview unavailable: ${err instanceof Error ? err.message : String(err)})`,
      });
    }

    actions.push({
      action: 'structural_maintenance',
      status: 'preview',
      details:
        'Would create missing directories, ensure config, install hooks, schemas, project-info, agent definition, skills, NEXUS registration, and agent registry sync',
    });
  }

  // T12326: project credentials off the path-bound KDF (idempotent; dry-run previews).
  actions.push(...(await credentialKdfMigrationActions(getProjectRoot(options.cwd), isDryRun)));

  return buildUpgradeResult(
    'project',
    isDryRun,
    actions,
    errors,
    journal.changes,
    storageMigrationResult,
  );
}

/**
 * Upgrade the global data alone, for a run started outside every CLEO project
 * (T16902). Runs the global-tier steps a project run also runs and names the
 * project part it left out.
 *
 * @param searchedFrom - Directory the search for a project started from.
 * @param isDryRun - Preview instead of writing.
 * @param includeGlobal - Also report the global storage check.
 * @param onStep - Called as the step starts.
 * @returns The upgrade result, with `scope: 'global'`.
 */
async function runGlobalOnlyUpgrade(
  searchedFrom: string,
  isDryRun: boolean,
  includeGlobal: boolean,
  onStep?: (step: UpgradeStep) => void,
): Promise<UpgradeResult> {
  const actions: UpgradeAction[] = [];
  const errors: string[] = [];
  onStep?.({ scope: 'global', phase: 'global' });
  const details = `No CLEO project found in ${searchedFrom} or above it, so only the global part ran (global config, orchestrator record, global schemas, agent registry, core skills)`;
  actions.push({
    action: 'project_upgrade',
    status: 'skipped',
    details,
    reason: details,
    fix: 'cd into a CLEO project and run `cleo upgrade` there',
  });
  await globalConfigActions(isDryRun, includeGlobal, actions, errors);
  if (isDryRun) {
    actions.push({
      action: 'global_maintenance',
      status: 'preview',
      details: 'Would install global schemas, verify the global agent registry and core skills',
    });
  } else {
    globalSchemasAction(actions);
    await globalAgentRegistryAction(actions);
    await coreSkillsActions(actions);
  }
  return buildUpgradeResult('global', isDryRun, actions, errors, []);
}

/**
 * Result of a run that failed before any project step ran.
 *
 * @param isDryRun - Whether the run was a preview.
 * @param action - The one error action.
 * @returns A failed upgrade result.
 */
function failedBeforeProject(isDryRun: boolean, action: UpgradeAction): UpgradeResult {
  return {
    scope: 'project',
    success: false,
    upToDate: false,
    dryRun: isDryRun,
    actions: [action],
    applied: 0,
    errors: [action.details],
    fileChanges: [],
  };
}

/**
 * Find a project `.cleo` directory that exists but cannot be read or entered.
 *
 * @param cwd - Project directory.
 * @returns The directory and the error code, or `null` when it is readable,
 *   absent, or its resolution fails for another reason (the pre-flight reports that).
 */
function unreadableCleoDir(cwd: string | undefined): { path: string; code: string } | null {
  let cleoDir: string | null;
  try {
    cleoDir = tryResolveCleoDir(cwd);
  } catch {
    return null;
  }
  if (cleoDir === null || !existsSync(cleoDir)) return null;
  try {
    accessSync(cleoDir, constants.R_OK | constants.X_OK);
    return null;
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String(err.code) : 'unreadable';
    return { path: cleoDir, code };
  }
}

/**
 * Build the result of an upgrade run from its actions.
 *
 * @param scope - What the run covered.
 * @param isDryRun - Whether the run was a preview.
 * @param actions - Every action the run recorded.
 * @param errors - Every error the run recorded.
 * @param fileChanges - Project files the run changed.
 * @param storageMigration - Storage migration sub-result, when one ran.
 * @returns The upgrade result.
 */
function buildUpgradeResult(
  scope: UpgradeScope,
  isDryRun: boolean,
  actions: UpgradeAction[],
  errors: string[],
  fileChanges: UpgradeFileChange[],
  storageMigration?: UpgradeResult['storageMigration'],
): UpgradeResult {
  const appliedActions = actions.filter((a) => a.status === 'applied');
  const skippedActions = actions.filter((a) => a.status === 'skipped');
  const errorActions = actions.filter((a) => a.status === 'error');
  const hasErrors = errors.length > 0 || errorActions.length > 0;
  const upToDate = !actions.some((a) => a.status === 'applied' || a.status === 'preview');

  // Build summary of what was checked
  const summaryWarnings: string[] = [];
  for (const a of actions) {
    if (a.status === 'skipped' && a.reason) {
      summaryWarnings.push(`${a.action}: ${a.reason}`);
    }
  }

  return {
    scope,
    success: !hasErrors,
    upToDate,
    dryRun: isDryRun,
    actions,
    applied: appliedActions.length,
    errors,
    fileChanges,
    summary: {
      checked: actions.length,
      applied: appliedActions.length,
      skipped: skippedActions.length,
      errors: errorActions.length,
      warnings: summaryWarnings,
    },
    storageMigration,
  };
}

/**
 * Global-tier steps that run before project maintenance: the optional global
 * storage check, the global config migration (T15338) and the system-tier
 * orchestrator registration (T15166). None needs a project.
 *
 * @param isDryRun - Preview instead of writing.
 * @param includeGlobal - Also report the global storage check.
 * @param actions - Receives the actions.
 * @param errors - Receives the errors.
 */
async function globalConfigActions(
  isDryRun: boolean,
  includeGlobal: boolean,
  actions: UpgradeAction[],
  errors: string[],
): Promise<void> {
  // ── Step 3: Global ~/.cleo check ──────────────────────────────────
  if (includeGlobal) {
    try {
      const globalDir = getCleoHome();
      const globalPreflight = checkStorageMigration(join(globalDir, '..'));
      if (globalPreflight.migrationNeeded) {
        actions.push({
          action: 'global_storage_check',
          status: isDryRun ? 'preview' : 'skipped',
          details: `Global (~/.cleo): ${globalPreflight.summary}`,
          fix: globalPreflight.fix ?? undefined,
        });
      } else {
        actions.push({
          action: 'global_storage_check',
          status: 'skipped',
          details: `Global (~/.cleo): ${globalPreflight.summary}`,
        });
      }
    } catch {
      // Global check is best-effort
    }
  }

  // ── Step 3a: Global config migration to canonical OS config dir (T15338) ─
  try {
    const { hasPendingGlobalConfigMigration, legacyGlobalConfigPaths, migrateGlobalConfig } =
      await import('./llm/global-config-migration.js');
    if (isDryRun) {
      if (hasPendingGlobalConfigMigration()) {
        const sources = legacyGlobalConfigPaths().filter((p) => existsSync(p));
        actions.push({
          action: 'global_config_migration',
          status: 'preview',
          details: `Would migrate legacy global config (${sources.join(', ')}) to ${getGlobalConfigPath()}`,
        });
      }
    } else {
      const mig = migrateGlobalConfig();
      if (mig.migrated) {
        const conflictNote =
          mig.conflicts.length > 0
            ? `; kept target values for ${mig.conflicts.length} conflicting key(s): ${mig.conflicts.join(', ')}`
            : '';
        actions.push({
          action: 'global_config_migration',
          status: 'applied',
          details: `${mig.merged ? 'Merged' : 'Migrated'} global config from ${mig.migratedSources.join(', ')} to ${mig.targetPath}${conflictNote}`,
        });
      } else if (mig.skippedReason === 'error') {
        actions.push({
          action: 'global_config_migration',
          status: 'error',
          details: `Global config migration failed: ${mig.error ?? 'unknown error'}`,
          fix: 'Inspect your global config JSON files and run `cleo config migrate`.',
        });
        errors.push(`global_config_migration: ${mig.error ?? 'unknown error'}`);
      }
    }
  } catch (err) {
    actions.push({
      action: 'global_config_migration',
      status: 'skipped',
      details: 'Global config migration did not run',
      reason: err instanceof Error ? err.message : String(err),
      fix: 'cleo config migrate',
    });
  }

  // ── Step 3b: system-tier orchestrator registration (T15166) ──────
  // Never fails the upgrade (spec cleo-orchestrator §5): an invalid record or
  // a thrown error is a skipped step with its reason and fix.
  try {
    const { registerOrchestrator } = await import('./system/orchestrator.js');
    const reg = await registerOrchestrator({ trigger: 'upgrade', dryRun: isDryRun });
    if (reg.outcome === 'invalid') {
      actions.push({
        action: 'orchestrator_registration',
        status: 'skipped',
        details: `orchestrator record ${reg.path} left unchanged`,
        reason: `orchestrator record ${reg.path}: ${reg.reason}`,
        fix: `mv ${JSON.stringify(reg.path)} ${JSON.stringify(`${reg.path}.invalid`)} && cleo orchestrator register`,
      });
    } else {
      actions.push({
        action: 'orchestrator_registration',
        status:
          reg.outcome === 'created'
            ? 'applied'
            : reg.outcome === 'would-create'
              ? 'preview'
              : 'skipped',
        details: `orchestrator '${reg.record?.name}' ${reg.outcome} (${reg.path})`,
      });
    }
  } catch (err) {
    actions.push({
      action: 'orchestrator_registration',
      status: 'skipped',
      details: 'orchestrator registration did not run',
      reason: `orchestrator registration failed: ${err instanceof Error ? err.message : String(err)}`,
      fix: 'cleo orchestrator register',
    });
  }
}

/**
 * Install the global schemas.
 *
 * @param actions - Receives the action.
 */
function globalSchemasAction(actions: UpgradeAction[]): void {
  // Install global schemas
  try {
    const schemasResult = ensureGlobalSchemas();
    actions.push({
      action: 'global_schemas',
      status: schemasResult.installed + schemasResult.updated > 0 ? 'applied' : 'skipped',
      details: `Installed ${schemasResult.installed} schemas (${schemasResult.updated} updated)`,
    });
  } catch (err) {
    actions.push({
      action: 'global_schemas',
      status: 'error',
      details: `Global schemas install failed: ${err instanceof Error ? err.message : String(err)}`,
      fix: 'cleo upgrade',
    });
  }
}

/**
 * Create or verify the global agent registry.
 *
 * @param actions - Receives the action.
 */
async function globalAgentRegistryAction(actions: UpgradeAction[]): Promise<void> {
  // Initialize/upgrade signaldock.db for global agent identity (T224 / T310)
  // signaldock.db is global-only since T310 — do NOT pass cwd/projectRoot.
  // Project-local messaging uses conduit.db (see ensureConduitDb below).
  try {
    const { ensureGlobalAgentRegistryDb } = await import('./store/agent-registry-store.js');
    const sdResult = await ensureGlobalAgentRegistryDb();
    actions.push({
      action: 'ensure_signaldock_db',
      status: sdResult.action === 'created' ? 'applied' : 'skipped',
      details:
        sdResult.action === 'created'
          ? 'signaldock.db created with full schema'
          : 'signaldock.db schema verified',
    });
  } catch (err) {
    actions.push({
      action: 'ensure_signaldock_db',
      status: 'error',
      details: `Global agent registry ensure failed: ${err instanceof Error ? err.message : String(err)}`,
      fix: 'cleo doctor migrations',
    });
  }
}

/**
 * Install the core skills into CLEO's own store and link them for each provider.
 *
 * @param actions - Receives the actions.
 */
async function coreSkillsActions(actions: UpgradeAction[]): Promise<void> {
  // Install core skills. T13409: provider skill dirs only gain or refresh
  // links into CLEO's own store; a user's file or foreign link is reported.
  try {
    const skillsCreated: string[] = [];
    const skillsWarnings: string[] = [];
    await initCoreSkills(skillsCreated, skillsWarnings);
    if (skillsCreated.length > 0) {
      actions.push({
        action: 'core_skills',
        status: 'applied',
        details: skillsCreated.join(', '),
      });
    }
    if (skillsWarnings.length > 0) {
      actions.push({
        action: 'core_skills',
        status: 'skipped',
        details: skillsWarnings.join('; '),
      });
    }
  } catch (err) {
    actions.push({
      action: 'core_skills',
      status: 'error',
      details: `Core skills install failed: ${err instanceof Error ? err.message : String(err)}`,
      fix: 'cleo doctor global-delivery --repair',
    });
  }
}

/**
 * Root that upgrade backups keep paths relative to: the project root, or the
 * parent of the `.cleo` directory when no project root resolves (a refused
 * worktree store still reports its refusal, not a journal error).
 */
function journalRoot(cwd: string | undefined, cleoDir: string): string {
  try {
    return getProjectRoot(cwd);
  } catch {
    return dirname(cleoDir);
  }
}

/**
 * Upgrade step: re-encrypt project credentials still under the legacy
 * path-bound KDF with the project-identity KDF (T12326), so moving the
 * project directory can no longer strand them.
 *
 * Emits nothing when there is nothing to do. Credentials no candidate key
 * opens are left untouched and reported as `skipped`, with the command that
 * re-enters each one in `fix`. Never throws: a failure becomes an `error`
 * action.
 *
 * @param projectRoot - Project root.
 * @param dryRun - Preview instead of writing.
 * @returns Actions to append to the upgrade result.
 */
async function credentialKdfMigrationActions(
  projectRoot: string,
  dryRun: boolean,
): Promise<UpgradeAction[]> {
  const out: UpgradeAction[] = [];
  try {
    const { auditAgentRegistryKeys, migrateProjectCredentialsAtRoot } = await import(
      './store/credential-transfer.js'
    );
    const result = await migrateProjectCredentialsAtRoot(projectRoot, { dryRun });
    // T12352: agent keys stored as a derived HMAC (real key discarded) are
    // unrecoverable — flag them requires_reauth and say how to re-register.
    const agents = await auditAgentRegistryKeys(join(getCleoHome(), 'cleo.db'), { dryRun });
    for (const r of agents.reentry) {
      out.push({
        action: 'agent_key_storage',
        status: 'skipped',
        details: `Agent ${r.id} has no recoverable API key stored${dryRun ? '' : ' (flagged requires_reauth)'}`,
        reason: r.reason,
        fix: r.reentryCommand,
      });
    }
    if (result.migrated.length > 0) {
      out.push({
        action: 'credential_kdf_migration',
        status: dryRun ? 'preview' : 'applied',
        details: `${dryRun ? 'Would re-key' : 'Re-keyed'} ${result.migrated.length} project credential(s) from the project path to the project identity: ${result.migrated.map((d) => d.id).join(', ')}`,
      });
    }
    for (const r of result.reentry) {
      out.push({
        action: 'credential_kdf_migration',
        status: 'skipped',
        details: `Project credential ${r.id} could not be decrypted and was left unchanged`,
        reason: r.reason,
        fix: r.reentryCommand,
      });
    }
  } catch (err) {
    out.push({
      action: 'credential_kdf_migration',
      status: 'error',
      details: `Credential KDF migration failed: ${err instanceof Error ? err.message : String(err)}`,
      fix: (err instanceof CleoError && err.fix) || 'cleo doctor credentials',
    });
  }
  return out;
}

/**
 * Deep diagnostic inspection of schema and migration state.
 *
 * Unlike bare `cleo upgrade` which skips checks that "look OK",
 * --diagnose validates:
 * - task store: all required columns present via PRAGMA table_info
 * - task store: migration journal entries match local migration files
 * - brain tables: migration journal entries match local migration files
 * - brain tables: expected tables exist
 *
 * The stores are the consolidated `cleo.db` (project and global), or the
 * separate database files of a version before it (T16897). Check names keep
 * their `tasks.db.` / `brain.db.` prefixes.
 * - Stale/orphaned journal entries detected and reported
 *
 * Read-only: does not modify any data.
 *
 * @task T131
 */
export async function diagnoseUpgrade(options: { cwd?: string } = {}): Promise<DiagnoseResult> {
  const findings: DiagnoseFinding[] = [];
  const cleoDir = resolveCleoDir(options.cwd);
  const brainDbPath = join(cleoDir, 'brain.db');

  // ── task store column validation ──
  // T16897: the live store is `cleo.db`, whose tasks table is `tasks_tasks`.
  if (findTaskStorePath(options.cwd) !== null) {
    try {
      const { getNativeDb, getDb } = await import('./store/sqlite.js');
      const projectRoot = getProjectRoot(options.cwd);
      await getDb(projectRoot);
      const nativeDb = getNativeDb(projectRoot);

      if (nativeDb) {
        // Check required columns
        const tasksTable = nativeDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tasks_tasks', 'tasks') ORDER BY name DESC LIMIT 1",
          )
          .get() as { name?: string } | undefined;
        const columns = nativeDb
          .prepare(`PRAGMA table_info(${tasksTable?.name ?? 'tasks'})`)
          .all() as Array<{
          name: string;
        }>;
        const existingCols = new Set(columns.map((c: { name: string }) => c.name));

        const requiredColumns = ['pipeline_stage'];
        const missing = requiredColumns.filter((c) => !existingCols.has(c));

        if (missing.length > 0) {
          findings.push({
            check: 'tasks.db.columns',
            status: 'error',
            details: `Missing required columns: ${missing.join(', ')}`,
            fix: 'Run: cleo upgrade',
          });
        } else {
          findings.push({
            check: 'tasks.db.columns',
            status: 'ok',
            details: `All ${requiredColumns.length} required column(s) present (${columns.length} total)`,
          });
        }

        // Check migration journal
        const hasMigTable = nativeDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'",
          )
          .get() as { name?: string } | undefined;

        if (hasMigTable?.name) {
          const journalEntries = nativeDb
            .prepare('SELECT * FROM __drizzle_migrations')
            .all() as Array<{
            id: number | null;
            hash: string;
            created_at: number | null;
          }>;

          const nullIdEntries = journalEntries.filter((e) => e.id === null || e.id === undefined);
          const staleEntries = journalEntries.filter(
            (e) => e.created_at === null || e.created_at === undefined,
          );

          if (nullIdEntries.length > 0) {
            findings.push({
              check: 'tasks.db.journal',
              status: 'warning',
              details: `${nullIdEntries.length} journal entry/entries with null IDs (orphaned from previous CLEO version)`,
              fix: 'Run: cleo upgrade (will reconcile automatically)',
            });
          } else if (staleEntries.length > 0) {
            findings.push({
              check: 'tasks.db.journal',
              status: 'warning',
              details: `${staleEntries.length} journal entry/entries with null timestamps`,
              fix: 'Run: cleo upgrade (will reconcile automatically)',
            });
          } else {
            findings.push({
              check: 'tasks.db.journal',
              status: 'ok',
              details: `${journalEntries.length} migration(s) in journal, all valid`,
            });
          }
        } else {
          findings.push({
            check: 'tasks.db.journal',
            status: 'warning',
            details: 'No migration journal table found — migrations may not have been tracked',
            fix: 'Run: cleo upgrade',
          });
        }

        // Integrity check
        const integrity = nativeDb.prepare('PRAGMA integrity_check').get() as
          | Record<string, unknown>
          | undefined;
        const ok = integrity?.integrity_check === 'ok';
        findings.push({
          check: 'tasks.db.integrity',
          status: ok ? 'ok' : 'error',
          details: ok ? 'SQLite integrity check passed' : 'SQLite integrity check failed',
          ...(!ok ? { fix: 'Restore from backup: cleo admin backup --action restore' } : {}),
        });
      } else {
        findings.push({
          check: 'tasks.db.connection',
          status: 'error',
          details: 'Could not obtain native DB handle',
        });
      }
    } catch (err) {
      findings.push({
        check: 'tasks.db.connection',
        status: 'error',
        details: `Failed to connect: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    findings.push({
      check: 'tasks.db',
      status: 'error',
      details: 'No task store found (.cleo/cleo.db)',
      fix: 'Run: cleo init',
    });
  }

  // ── brain validation ──
  // T16897: the brain tables live in the consolidated `cleo.db`; a standalone
  // `brain.db` is the store of a version before it.
  const { getBrainDbPath } = await import('./store/memory-sqlite.js');
  if (existsSync(getBrainDbPath(options.cwd)) || existsSync(brainDbPath)) {
    try {
      const { getBrainNativeDb, getBrainDb } = await import('./store/memory-sqlite.js');
      await getBrainDb(options.cwd);
      const nativeDb = getBrainNativeDb(options.cwd);

      if (nativeDb) {
        // Check expected tables
        const tables = nativeDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '__drizzle%' AND name NOT LIKE 'sqlite_%'",
          )
          .all() as Array<{ name: string }>;
        const tableNames = new Set(tables.map((t: { name: string }) => t.name));

        const expectedTables = [
          'brain_observations',
          'brain_decisions',
          'brain_patterns',
          'brain_learnings',
        ];
        const missingTables = expectedTables.filter((t) => !tableNames.has(t));

        if (missingTables.length > 0) {
          findings.push({
            check: 'brain.db.tables',
            status: 'error',
            details: `Missing tables: ${missingTables.join(', ')}`,
            fix: 'Run: cleo upgrade',
          });
        } else {
          findings.push({
            check: 'brain.db.tables',
            status: 'ok',
            details: `All ${expectedTables.length} expected tables present (${tables.length} total)`,
          });
        }

        // Check migration journal
        const hasMigTable = nativeDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='__drizzle_migrations'",
          )
          .get() as { name?: string } | undefined;

        if (hasMigTable?.name) {
          const journalEntries = nativeDb
            .prepare('SELECT * FROM __drizzle_migrations')
            .all() as Array<{
            id: number | null;
            hash: string;
            created_at: number | null;
          }>;

          const nullIdEntries = journalEntries.filter((e) => e.id === null || e.id === undefined);

          if (nullIdEntries.length > 0) {
            findings.push({
              check: 'brain.db.journal',
              status: 'warning',
              details: `${nullIdEntries.length} journal entry/entries with null IDs (orphaned from previous CLEO version)`,
              fix: 'Run: cleo upgrade (will reconcile automatically)',
            });
          } else {
            findings.push({
              check: 'brain.db.journal',
              status: 'ok',
              details: `${journalEntries.length} migration(s) in journal, all valid`,
            });
          }
        } else {
          findings.push({
            check: 'brain.db.journal',
            status: 'warning',
            details: 'No migration journal table found',
            fix: 'Run: cleo upgrade',
          });
        }

        // T528/T531/T549 column validation — ensure brain schema expansions applied
        const brainColumnChecks: Array<{ table: string; columns: string[]; task: string }> = [
          {
            table: 'brain_page_nodes',
            columns: ['quality_score', 'content_hash', 'last_activity_at', 'updated_at'],
            task: 'T528',
          },
          {
            table: 'brain_decisions',
            columns: [
              'quality_score',
              'memory_tier',
              'memory_type',
              'verified',
              'valid_at',
              'invalid_at',
              'source_confidence',
              'citation_count',
            ],
            task: 'T531/T549',
          },
          {
            table: 'brain_observations',
            columns: ['quality_score', 'memory_tier', 'memory_type', 'verified'],
            task: 'T531/T549',
          },
        ];

        const allBrainColsMissing: string[] = [];
        for (const { table, columns, task } of brainColumnChecks) {
          const hasTable = nativeDb
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
            .get(table) as { name?: string } | undefined;
          if (!hasTable?.name) continue;

          const cols = nativeDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{
            name: string;
          }>;
          const colNames = new Set(cols.map((c: { name: string }) => c.name));
          const missing = columns.filter((c) => !colNames.has(c));
          if (missing.length > 0) {
            allBrainColsMissing.push(`${table}: ${missing.join(', ')} (${task})`);
          }
        }

        if (allBrainColsMissing.length > 0) {
          findings.push({
            check: 'brain.db.schema_columns',
            status: 'error',
            details: `Missing brain schema columns: ${allBrainColsMissing.join('; ')}`,
            fix: 'Run: cleo upgrade (will add missing columns automatically)',
          });
        } else {
          findings.push({
            check: 'brain.db.schema_columns',
            status: 'ok',
            details: 'All T528/T531/T549 brain schema columns present',
          });
        }
      } else {
        findings.push({
          check: 'brain.db.connection',
          status: 'error',
          details: 'Could not obtain native DB handle',
        });
      }
    } catch (err) {
      findings.push({
        check: 'brain.db.connection',
        status: 'error',
        details: `Failed to connect: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    findings.push({
      check: 'brain.db',
      status: 'warning',
      details: 'brain.db not found (will be created on first use)',
      fix: 'Run: cleo upgrade',
    });
  }

  // ── signaldock.db validation ──
  // T16897: the agent registry is global (the global `cleo.db`); a project
  // `signaldock.db` is the store of a version before that.
  const { getGlobalAgentRegistryDbPath } = await import('./store/agent-registry-store.js');
  const signaldockDbPath = join(cleoDir, 'signaldock.db');
  if (existsSync(getGlobalAgentRegistryDbPath()) || existsSync(signaldockDbPath)) {
    findings.push({
      check: 'signaldock.db',
      status: 'ok',
      details: 'agent registry store exists',
    });
  } else {
    findings.push({
      check: 'signaldock.db',
      status: 'warning',
      details: 'agent registry store not found',
      fix: 'Run: cleo upgrade',
    });
  }

  // ── conduit.db validation ──
  // T16897: project messaging lives in the consolidated `cleo.db`.
  const { getConduitDbPath } = await import('./store/conduit-sqlite.js');
  const conduitDbPath = join(cleoDir, 'conduit.db');
  if (existsSync(getConduitDbPath(getProjectRoot(options.cwd))) || existsSync(conduitDbPath)) {
    findings.push({
      check: 'conduit.db',
      status: 'ok',
      details: 'conduit store exists',
    });
  } else {
    findings.push({
      check: 'conduit.db',
      status: 'warning',
      details: 'conduit store not found',
      fix: 'Run: cleo upgrade',
    });
  }

  // ── memory-bridge.md validation ──
  const memoryBridgePath = join(cleoDir, 'memory-bridge.md');
  if (existsSync(memoryBridgePath)) {
    try {
      const content = readFileSync(memoryBridgePath, 'utf-8');
      const hasAutoGenMarker = content.includes('Auto-generated');
      const hasGarbage = content.includes('undefined') && content.length < 100;
      if (hasGarbage) {
        findings.push({
          check: 'memory-bridge.md',
          status: 'error',
          details: 'memory-bridge.md contains garbage content',
          fix: 'Run: cleo upgrade (will regenerate)',
        });
      } else if (hasAutoGenMarker) {
        findings.push({
          check: 'memory-bridge.md',
          status: 'ok',
          details: 'memory-bridge.md exists and has valid content',
        });
      } else {
        findings.push({
          check: 'memory-bridge.md',
          status: 'warning',
          details: 'memory-bridge.md exists but may be stale (no auto-generated marker)',
          fix: 'Run: cleo upgrade (will regenerate)',
        });
      }
    } catch {
      findings.push({
        check: 'memory-bridge.md',
        status: 'warning',
        details: 'memory-bridge.md exists but could not be read',
      });
    }
  } else {
    findings.push({
      check: 'memory-bridge.md',
      status: 'warning',
      details: 'memory-bridge.md not found',
      fix: 'Run: cleo upgrade (will regenerate)',
    });
  }

  const okCount = findings.filter((f) => f.status === 'ok').length;
  const warnCount = findings.filter((f) => f.status === 'warning').length;
  const errCount = findings.filter((f) => f.status === 'error').length;

  return {
    success: errCount === 0,
    findings,
    summary: { ok: okCount, warnings: warnCount, errors: errCount },
  };
}
// T11011: migrated
