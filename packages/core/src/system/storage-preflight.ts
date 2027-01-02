/**
 * Storage pre-flight checks.
 *
 * Detects when legacy JSON data exists but has not been migrated to SQLite,
 * and provides actionable diagnostics for users upgrading from V1.
 *
 * Per ADR-006, SQLite is the only supported storage engine.
 *
 * @task T4699
 * @task T5305
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveCleoDir } from '../paths.js';
import { resolveDualScopeDbPath } from '../store/dual-scope-db.js';

/**
 * Find the SQLite store that holds the project's tasks.
 *
 * The live store is the consolidated `cleo.db`. A `tasks.db` counts only when
 * no `cleo.db` exists: the store of a version before the consolidation.
 *
 * @param cwd - Project directory. Defaults to the current directory.
 * @returns The store's path, or `null` when the project has no SQLite store.
 * @throws CleoError when `cwd` is not inside a CLEO project.
 *
 * @task T16897
 */
export function findTaskStorePath(cwd?: string): string | null {
  const live = resolveDualScopeDbPath('project', cwd);
  if (existsSync(live)) return live;
  const legacy = join(dirname(live), 'tasks.db');
  return existsSync(legacy) ? legacy : null;
}

/** Pre-flight check result. */
export interface PreflightResult {
  /** Whether a storage migration is needed. */
  migrationNeeded: boolean;
  /** Current detected storage engine. Always 'sqlite' or 'none'. */
  currentEngine: 'sqlite' | 'none';
  /** Human-readable summary of what was detected. */
  summary: string;
  /** Actionable fix command. */
  fix: string | null;
  /** Detailed diagnostics. */
  details: {
    todoJsonExists: boolean;
    todoJsonTaskCount: number;
    archiveJsonExists: boolean;
    archiveJsonTaskCount: number;
    sessionsJsonExists: boolean;
    sessionsJsonCount: number;
    /** Whether the project has a SQLite task store (`cleo.db`, else a legacy `tasks.db`). */
    tasksDbExists: boolean;
    /** Size in bytes of that store. */
    tasksDbSize: number;
    configEngine: string | null;
  };
}

/**
 * Check whether legacy JSON data needs to be migrated to SQLite.
 *
 * Returns a diagnostic result that callers can use to warn users.
 * This function is read-only and never modifies any files.
 */
export function checkStorageMigration(cwd?: string): PreflightResult {
  const cleoDir = resolveCleoDir(cwd);

  const details: PreflightResult['details'] = {
    todoJsonExists: false,
    todoJsonTaskCount: 0,
    archiveJsonExists: false,
    archiveJsonTaskCount: 0,
    sessionsJsonExists: false,
    sessionsJsonCount: 0,
    tasksDbExists: false,
    tasksDbSize: 0,
    configEngine: null,
  };

  const configPath = join(cleoDir, 'config.json');
  if (existsSync(configPath)) {
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf-8'));
      details.configEngine = config?.storage?.engine ?? null;
    } catch {
      // Ignore parse errors
    }
  }

  const todoPath = join(cleoDir, 'todo.json');
  if (existsSync(todoPath)) {
    details.todoJsonExists = true;
    try {
      const data = JSON.parse(readFileSync(todoPath, 'utf-8'));
      details.todoJsonTaskCount = (data.tasks ?? []).length;
    } catch {
      // Corrupted but exists
    }
  }

  const archivePath = join(cleoDir, 'todo-archive.json');
  if (existsSync(archivePath)) {
    details.archiveJsonExists = true;
    try {
      const data = JSON.parse(readFileSync(archivePath, 'utf-8'));
      details.archiveJsonTaskCount = (data.tasks ?? data.archivedTasks ?? []).length;
    } catch {
      // Corrupted but exists
    }
  }

  const sessionsPath = join(cleoDir, 'sessions.json');
  if (existsSync(sessionsPath)) {
    details.sessionsJsonExists = true;
    try {
      const data = JSON.parse(readFileSync(sessionsPath, 'utf-8'));
      details.sessionsJsonCount = (data.sessions ?? []).length;
    } catch {
      // Corrupted but exists
    }
  }

  // T16897: the live store is `cleo.db`; `tasks.db` alone is a pre-consolidation store.
  const dbPath = findTaskStorePath(cwd);
  if (dbPath !== null) {
    details.tasksDbExists = true;
    try {
      details.tasksDbSize = statSync(dbPath).size;
    } catch {
      // Can't stat
    }
  }

  const currentEngine: PreflightResult['currentEngine'] = details.tasksDbExists ? 'sqlite' : 'none';

  const jsonHasData =
    details.todoJsonTaskCount > 0 ||
    details.archiveJsonTaskCount > 0 ||
    details.sessionsJsonCount > 0;

  let migrationNeeded = false;
  let summary = '';
  let fix: string | null = null;

  const hasStaleLegacyFiles =
    details.todoJsonExists || details.archiveJsonExists || details.sessionsJsonExists;

  if (!details.tasksDbExists && jsonHasData) {
    const totalTasks = details.todoJsonTaskCount + details.archiveJsonTaskCount;
    migrationNeeded = true;
    summary =
      `Found ${totalTasks} task(s) in legacy JSON files but no SQLite database. ` +
      'SQLite is the only supported storage engine (ADR-006). ' +
      'Run migration to upgrade.';
    fix = 'cleo upgrade';
  } else if (!details.tasksDbExists && !jsonHasData) {
    summary = 'No data found. Run cleo init to set up a new project.';
  } else if (dbPath !== join(cleoDir, 'tasks.db') && hasStaleLegacyFiles) {
    // T16897: beside a live `cleo.db` the old files are kept, so they are no
    // pending migration. Whether the store holds their entries needs the store
    // open, which this read-only check never does: `cleo upgrade` says it.
    const kept = [
      details.todoJsonExists && `todo.json (${details.todoJsonTaskCount})`,
      details.archiveJsonExists && `todo-archive.json (${details.archiveJsonTaskCount})`,
      details.sessionsJsonExists && `sessions.json (${details.sessionsJsonCount})`,
    ].filter((name) => typeof name === 'string');
    summary =
      `SQLite storage active (${details.tasksDbSize} bytes). Old task files are kept beside it, ` +
      `with their entry counts: ${kept.join(', ')}. The legacy_json_files action of ` +
      '`cleo upgrade --dry-run` says whether the store holds their entries.';
  } else if (details.tasksDbExists && hasStaleLegacyFiles) {
    summary = `SQLite storage active (${details.tasksDbSize} bytes) but stale legacy JSON files exist.`;
    migrationNeeded = true;
    fix = 'cleo upgrade';
  } else {
    summary = `SQLite storage active (${details.tasksDbSize} bytes).`;
  }

  return {
    migrationNeeded,
    currentEngine,
    summary,
    fix,
    details,
  };
}
