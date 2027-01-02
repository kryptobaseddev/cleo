/**
 * Cross-project health checks for every project registered in `nexus.db`.
 *
 * This module iterates the global NEXUS `project_registry` table and, for each
 * registered project, probes ALL of its databases (tasks.db, brain.db,
 * conduit.db) plus its key JSON files (config.json, project-info.json). It
 * also probes the global-tier databases (nexus.db, signaldock.db).
 *
 * Results are aggregated into a {@link FullHealthReport} and optionally
 * written back to the `healthStatus` column so subsequent `cleo nexus list`
 * calls surface stale/degraded projects without re-running the full probe.
 *
 * Probe guarantees (STRICT):
 *   1. Public functions NEVER throw — every failure is captured as an `error`
 *      field on a {@link DbProbeResult} or {@link ProjectHealthReport}.
 *   2. All paths come from SSoT resolvers ({@link getPlatformPaths},
 *      {@link getCleoHome}, {@link getCleoDirAbsolute}). No `join(homedir(),
 *      '.cleo')` is constructed locally.
 *   3. Concurrency is bounded by a counter-based limiter (default 8) — no new
 *      third-party dependencies.
 *   4. The registry-update path short-circuits cleanly when `nexus.db` cannot
 *      be opened (fresh install, pre-migration), so this module is safe to
 *      run from `cleo self-update` BEFORE `runUpgrade()` repairs state.
 *
 * @task T-PROJECT-HEALTH
 */

import { constants, access as fsAccess, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { runWithConcurrency } from '../lib/concurrency.js';
import { getLogger } from '../logger.js';
import type { NexusIndexHealth } from '../nexus/index-health.js';
import { getCleoHome, tryResolveCleoDir } from '../paths.js';
import { assertStoreKeepsWal } from '../store/restore-marker.js';

// Cross-OS correct: createRequire for node:sqlite (Vitest/Vite cannot resolve
// the `node:` prefix as a bare ESM specifier). Matches the pattern used in
// packages/core/src/store/sqlite.ts.
const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
type DatabaseSyncModule = {
  DatabaseSync: new (
    path: string,
    options?: { readOnly?: boolean; timeout?: number },
  ) => DatabaseSync;
};
let _databaseSyncCtor: DatabaseSyncModule['DatabaseSync'] | null | undefined;
function getDatabaseSyncCtor(): DatabaseSyncModule['DatabaseSync'] | null {
  if (_databaseSyncCtor !== undefined) return _databaseSyncCtor;
  try {
    const mod = _require('node:sqlite') as DatabaseSyncModule;
    _databaseSyncCtor = mod.DatabaseSync;
  } catch {
    _databaseSyncCtor = null;
  }
  return _databaseSyncCtor;
}

// Re-exported names from packages/cleo/src/cli/paths.ts — redeclared locally
// to preserve the package-boundary contract (core MUST NOT import from cleo).
// These are the exact same string literals as `TASKS_DB_FILENAME` etc.
//
// E6-L1 (T11521): the tasks domain now lives in the consolidated project
// `cleo.db` (opened via openDualScopeDb('project')), not the legacy `tasks.db`.
// E6-L2 (T11522): the brain domain ALSO consolidated into the same `cleo.db`
// (getBrainDb → openDualScopeDb('project')), so the `dbs.brain` probe now
// targets `cleo.db` too — the brain tables live in the shared project DB.
// E6-L3 (T11523): the conduit domain consolidated into the SAME `cleo.db`
// (ensureConduitDb → openDualScopeDb('project')), so the `dbs.conduit` probe now
// targets `cleo.db` too. All three project-tier domains share one physical file.
// E6-L4 (T11524): the nexus domain consolidated into the GLOBAL `cleo.db` under
// getCleoHome() (getNexusDb → openDualScopeDb('global')), so the global-tier
// `dbs.nexus` probe now targets that file. This is a DIFFERENT physical file
// than the project `cleo.db` above (different directory) — it just shares the
// filename. Its expected migration floor is the global cleo-global set, NOT the
// project floor of 3, so it uses NEXUS_GLOBAL_DB_FLOOR (passed inline at the
// probe site) instead of a `[NEXUS_DB]` map entry that would clobber `[TASKS_DB]`.
// E6-L5 (T11525): the signaldock domain consolidated into the GLOBAL `cleo.db`
// under getCleoHome() (ensureGlobalAgentRegistryDb → openDualScopeDb('global')), the
// SAME physical file as the nexus global probe above. Like NEXUS_DB it uses
// NEXUS_GLOBAL_DB_FLOOR inline at its probe site instead of a `[SIGNALDOCK_DB]`
// map entry that would clobber `[TASKS_DB]` (both keys are now 'cleo.db').
const TASKS_DB = 'cleo.db' as const;
const BRAIN_DB = 'cleo.db' as const;
const CONDUIT_DB = 'cleo.db' as const;
const NEXUS_DB = 'cleo.db' as const;
const SIGNALDOCK_DB = 'cleo.db' as const;

/**
 * Expected applied-migration floor for the GLOBAL consolidated `cleo.db`
 * (`drizzle-cleo-global`). E6-L4 (T11524): the nexus domain shares this file
 * with the other global-tier domains and adds its own `drizzle-nexus` journal
 * entries to the SAME `__drizzle_migrations` table, so the live count is
 * strictly ≥ this conservative floor. Kept separate from the project floor (3)
 * because the global file uses a distinct migration set.
 */
const NEXUS_GLOBAL_DB_FLOOR = 2 as const;
const CONFIG_JSON = 'config.json' as const;
const PROJECT_INFO_JSON = 'project-info.json' as const;

// ============================================================================
// Public types
// ============================================================================

/** Discrete health verdict stored on the `project_registry.health_status` column. */
export type ProjectHealthStatus = 'healthy' | 'degraded' | 'unreachable' | 'unknown';

/**
 * Programmatic probe result for a single SQLite database file.
 *
 * Captures filesystem presence, openability, PRAGMA-level integrity, and
 * WAL sidecar coherence. Every field is populated even on the error path so
 * callers can render actionable diagnostics without re-probing.
 */
export interface DbProbeResult {
  /** Absolute path to the probed database file. */
  path: string;
  /** True if the file exists on disk. */
  exists: boolean;
  /** True if the current process has read permission for the file. */
  readable: boolean;
  /** True if `node:sqlite` successfully opened the file. */
  sqliteOpenable: boolean;
  /** True iff `PRAGMA integrity_check` returned exactly the value `'ok'`. */
  integrityOk: boolean;
  /**
   * True if either (a) no WAL sidecar is present, or (b) a WAL sidecar is
   * present AND the DB opened successfully (meaning SQLite could merge it).
   * False if the sidecar exists but the DB could not be opened.
   */
  walSidecarClean: boolean;
  /** Value of `PRAGMA user_version` — undefined if the DB could not be opened. */
  schemaVersion?: number;
  /**
   * Number of applied migrations from the `__drizzle_migrations` table (or the
   * DB-specific equivalent). Undefined when the DB could not be opened or when
   * no recognised migration tracking table exists.
   */
  migrationCount?: number;
  /**
   * Expected migration count for this database as defined by the source-code
   * migration directories. Populated only when `probeDb` is called with the
   * `expectedVersion` option. Undefined otherwise.
   */
  expectedVersion?: number;
  /**
   * True when `migrationCount` is defined and is less than `expectedVersion`,
   * indicating the database is behind the expected schema. Always `false` (not
   * `undefined`) when `expectedVersion` was supplied.
   */
  schemaDrift?: boolean;
  /** Size of the DB file in bytes, or `-1` when `stat` fails. */
  sizeBytes: number;
  /** First error encountered during the probe (null when the probe succeeded). */
  error?: string;
  /** This process may not write the file or its folder, so a store in WAL mode cannot be opened as usual. */
  readOnly?: boolean;
  /** The integrity check could not run: {@link error} is no sign of damage (T16481). */
  unchecked?: boolean;
}

/** Presence + parseability check for a JSON file (config.json, project-info.json). */
export interface JsonFileProbe {
  /** True if the file exists on disk. */
  exists: boolean;
  /** True if the file parsed as JSON without throwing. */
  parseable: boolean;
  /**
   * Schema version extracted from the file's top-level `schemaVersion` or
   * `version` field. Undefined when the file is absent, unparseable, or
   * carries no version field.
   */
  schemaVersion?: string;
  /**
   * Expected schema version for this file. Populated only when
   * {@link probeJsonFile} is called with the `expectedVersion` option.
   */
  expectedVersion?: string;
  /**
   * True when `schemaVersion` is defined and does not match `expectedVersion`.
   * Always `false` (not `undefined`) when `expectedVersion` was supplied.
   */
  schemaDrift?: boolean;
  /** First error encountered (missing file, IO error, parse error). */
  error?: string;
}

/**
 * Aggregated health report for a single registered project.
 *
 * Combines DB probes, JSON-file probes, and a top-level {@link overall}
 * verdict that mirrors the taxonomy stored in `project_registry.healthStatus`.
 */
export interface ProjectHealthReport {
  /** 12-char projectHash PK from `project_registry`. */
  projectHash: string;
  /** Absolute project root path as recorded in the registry. */
  projectPath: string;
  /** True iff the project directory is accessible AND `.cleo/` exists. */
  reachable: boolean;
  /** DB probes for the three project-tier SQLite files. */
  dbs: {
    tasks: DbProbeResult;
    brain: DbProbeResult;
    conduit: DbProbeResult;
  };
  /** Probes for the two canonical JSON config files. */
  files: {
    config: JsonFileProbe;
    projectInfo: JsonFileProbe;
  };
  /**
   * The project's code index (T14021): age, commits behind, missing files and
   * a stale flag. Absent for an unreachable project. A stale index is listed in
   * {@link ProjectHealthReport.issues} but does not change {@link ProjectHealthReport.overall}.
   */
  nexusIndex?: NexusIndexHealth;
  /** Overall verdict — folded from all probes via {@link deriveOverallStatus}. */
  overall: ProjectHealthStatus;
  /** Human-readable summary strings suitable for a table column. */
  issues: string[];
  /** ISO 8601 timestamp when the probe completed. */
  checkedAt: string;
}

/** Aggregated health report for the two global-tier databases. */
export interface GlobalHealthReport {
  /** Absolute CLEO home directory (via {@link getCleoHome}). */
  cleoHome: string;
  /** Global-tier SQLite probes. */
  dbs: {
    nexus: DbProbeResult;
    signaldock: DbProbeResult;
  };
  /** Overall verdict across both global DBs. */
  overall: ProjectHealthStatus;
  /** Human-readable summary strings. */
  issues: string[];
  /** ISO 8601 timestamp when the probe completed. */
  checkedAt: string;
}

/** Top-level report combining global + all per-project reports. */
export interface FullHealthReport {
  /** Global-tier probe. */
  global: GlobalHealthReport;
  /** One report per registered project. */
  projects: ProjectHealthReport[];
  /** Numeric summary for quick rendering. */
  summary: {
    totalProjects: number;
    healthy: number;
    degraded: number;
    unreachable: number;
    unknown: number;
  };
  /** ISO 8601 timestamp when the full report was assembled. */
  generatedAt: string;
  /**
   * Set when the registry could not be read (T12512): `projects` is then
   * empty because nothing could be enumerated, not because none exist.
   */
  registryError?: {
    /** Stable error code — `E_NEXUS_REGISTRY_READ`. */
    code: string;
    /** What failed and why. */
    message: string;
    /** Process exit code the CLI uses for this failure (75). */
    exitCode: number;
    /** Copy-paste remedy. */
    fix: string;
  };
}

/** Options for {@link checkAllRegisteredProjects}. */
export interface CheckAllOptions {
  /**
   * When true, write each project's computed {@link ProjectHealthReport.overall}
   * back to `project_registry.health_status` and bump `last_probed_at`
   * (T12512 — a probe never bumps `last_seen` or `last_opened_at`).
   * Defaults to true.
   */
  updateRegistry?: boolean;
  /** Concurrency cap for per-project probes. Defaults to 8. */
  parallelism?: number;
  /** When true (default), include the global-tier probe. */
  includeGlobal?: boolean;
}

// ============================================================================
// Expected schema version map
// ============================================================================

/**
 * Expected migration counts for each known database file, derived from the
 * number of timestamped directories present in
 * `packages/core/migrations/drizzle-<db>/` at build time.
 *
 * - `tasks.db`, `brain.db`, `nexus.db`, `signaldock.db` use Drizzle migrations
 *   tracked in `__drizzle_migrations`.
 * - `conduit.db` uses a bespoke `_conduit_migrations` table (1 initial entry).
 *
 * When the applied migration count in a database falls below the expected
 * count, {@link probeDb} sets `schemaDrift = true` and the health check
 * surfaces the affected project as `degraded`.
 */
export const DB_EXPECTED_VERSIONS: Readonly<Record<string, number>> = {
  // E6-L1 (T11521) / E6-L2 (T11522) / E6-L3 (T11523): TASKS_DB, BRAIN_DB, and
  // CONDUIT_DB ALL resolve to `cleo.db`. The consolidated project schema is
  // tracked by the `drizzle-cleo-project` migration set (3 entries); the brain
  // (`drizzle-brain`) and conduit (`drizzle-conduit`) domains add their own
  // entries to the SAME `__drizzle_migrations` journal, so the live count is
  // strictly ≥ 3. We keep the conservative cleo-project floor (3) here — drift
  // fires only when the count drops BELOW it, which the merged journal never
  // does. NOTE: do NOT add a separate `[CONDUIT_DB]` entry — it is the same key
  // as `[TASKS_DB]` ('cleo.db') and would clobber the floor of 3.
  // E6-L4 (T11524): NEXUS_DB is also `'cleo.db'` now (the GLOBAL file), so it
  // would clobber `[TASKS_DB]` here too — the nexus probe therefore passes
  // NEXUS_GLOBAL_DB_FLOOR inline at its probe site instead of via this map.
  // E6-L5 (T11525): SIGNALDOCK_DB is ALSO `'cleo.db'` now (same GLOBAL file as
  // nexus), so its former `[SIGNALDOCK_DB]: 1` map entry is removed — it aliased
  // `[TASKS_DB]` and would clobber the floor of 3. The signaldock probe passes
  // NEXUS_GLOBAL_DB_FLOOR inline at its probe site, like the nexus probe.
  [TASKS_DB]: 3,
};

/**
 * Expected schema version strings for the two canonical JSON config files.
 *
 * - `config.json` uses the top-level `version` key (matches `CleoConfig.version`).
 * - `project-info.json` uses the top-level `schemaVersion` key.
 */
export const JSON_EXPECTED_VERSIONS: Readonly<Record<string, string>> = {
  [CONFIG_JSON]: '2.10.0',
  [PROJECT_INFO_JSON]: '1.0.0',
};

// ============================================================================
// Internal helpers
// ============================================================================

/**
 * Best-effort existence probe. Returns false for any access error (ENOENT,
 * EACCES, etc.) so callers can branch without wrapping in try/catch.
 */
async function pathExists(p: string): Promise<boolean> {
  try {
    await fsAccess(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a JSON file, attempt to parse it, extract its schema version, and
 * compare against an expected version when provided. Never throws.
 *
 * @param path - Absolute path to the JSON file.
 * @param expectedVersion - Optional expected `schemaVersion` / `version` string.
 *   When supplied, the result will carry `expectedVersion` and `schemaDrift`.
 */
async function probeJsonFile(path: string, expectedVersion?: string): Promise<JsonFileProbe> {
  if (!(await pathExists(path))) {
    const base: JsonFileProbe = { exists: false, parseable: false, error: 'File not found' };
    if (expectedVersion !== undefined) {
      base.expectedVersion = expectedVersion;
      base.schemaDrift = false; // can't determine drift without the file
    }
    return base;
  }
  try {
    const raw = await readFile(path, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    // Extract version: prefer `schemaVersion`, fall back to `version`.
    const rawVersion = parsed['schemaVersion'] ?? parsed['version'];
    const schemaVersion = typeof rawVersion === 'string' ? rawVersion : undefined;

    const result: JsonFileProbe = { exists: true, parseable: true, schemaVersion };
    if (expectedVersion !== undefined) {
      result.expectedVersion = expectedVersion;
      result.schemaDrift = schemaVersion !== undefined && schemaVersion !== expectedVersion;
    }
    return result;
  } catch (err) {
    const result: JsonFileProbe = {
      exists: true,
      parseable: false,
      error: err instanceof Error ? err.message : String(err),
    };
    if (expectedVersion !== undefined) {
      result.expectedVersion = expectedVersion;
      result.schemaDrift = false; // can't determine drift when unparseable
    }
    return result;
  }
}

/** Compute `overall` for a project report from its constituent probes. */
function deriveOverallStatus(
  reachable: boolean,
  cleoDirExists: boolean,
  dbs: ProjectHealthReport['dbs'],
  files: ProjectHealthReport['files'],
): ProjectHealthStatus {
  if (!reachable) return 'unreachable';
  // Project dir exists but no .cleo/ — user never ran `cleo init` in this dir.
  // Not a system-level failure, just unknown from CLEO's perspective.
  if (!cleoDirExists) return 'unknown';

  const dbProbes: DbProbeResult[] = [dbs.tasks, dbs.brain, dbs.conduit];
  const degradedDb = dbProbes.some(
    (d) =>
      d.exists &&
      (!d.integrityOk || !d.walSidecarClean || !d.sqliteOpenable || d.schemaDrift === true),
  );
  const configBroken = files.config.exists && !files.config.parseable;
  const infoBroken = files.projectInfo.exists && !files.projectInfo.parseable;
  const configDrifted = files.config.schemaDrift === true;
  const infoDrifted = files.projectInfo.schemaDrift === true;
  if (degradedDb || configBroken || infoBroken || configDrifted || infoDrifted) return 'degraded';

  // A project with no DBs at all is unknown (effectively empty .cleo/ dir).
  // A healthy project must have at least tasks.db present and passing.
  if (!dbs.tasks.exists) return 'unknown';

  return 'healthy';
}

/** Build a human-readable issue list from a project report. */
function collectProjectIssues(report: Omit<ProjectHealthReport, 'issues' | 'overall'>): string[] {
  const issues: string[] = [];
  if (!report.reachable) {
    issues.push(`Project directory not reachable: ${report.projectPath}`);
    return issues;
  }
  for (const [label, probe] of [
    ['tasks.db', report.dbs.tasks] as const,
    ['brain.db', report.dbs.brain] as const,
    ['conduit.db', report.dbs.conduit] as const,
  ]) {
    if (probe.exists && !probe.sqliteOpenable) {
      issues.push(`${label}: cannot open (${probe.error ?? 'unknown error'})`);
    } else if (probe.exists && !probe.integrityOk) {
      issues.push(`${label}: integrity_check failed`);
    } else if (probe.exists && !probe.walSidecarClean) {
      issues.push(`${label}: WAL sidecar conflict`);
    } else if (probe.schemaDrift === true) {
      issues.push(
        `${label}: schema drift (migrationCount=${probe.migrationCount ?? '?'} < expected=${probe.expectedVersion ?? '?'})`,
      );
    }
  }
  if (report.files.config.exists && !report.files.config.parseable) {
    issues.push(`config.json: ${report.files.config.error ?? 'parse error'}`);
  } else if (report.files.config.schemaDrift === true) {
    issues.push(
      `config.json: schema drift (version=${report.files.config.schemaVersion ?? '?'} != expected=${report.files.config.expectedVersion ?? '?'})`,
    );
  }
  if (report.nexusIndex?.stale) {
    const index = report.nexusIndex;
    issues.push(
      `nexus index stale: ${index.reason ?? 'unknown'}` +
        (index.ageDays !== null ? ` (indexed ${index.ageDays}d ago)` : '') +
        '; run cleo nexus analyze',
    );
  } else if (report.nexusIndex?.reason && report.dbs.tasks.integrityOk) {
    issues.push(`nexus index: ${report.nexusIndex.reason}`);
  }
  if (report.files.projectInfo.exists && !report.files.projectInfo.parseable) {
    issues.push(`project-info.json: ${report.files.projectInfo.error ?? 'parse error'}`);
  } else if (report.files.projectInfo.schemaDrift === true) {
    issues.push(
      `project-info.json: schema drift (version=${report.files.projectInfo.schemaVersion ?? '?'} != expected=${report.files.projectInfo.expectedVersion ?? '?'})`,
    );
  }
  return issues;
}

/** Build an issue list for the global-tier report. */
function collectGlobalIssues(dbs: GlobalHealthReport['dbs']): string[] {
  const issues: string[] = [];
  for (const [label, probe] of [
    ['nexus.db', dbs.nexus] as const,
    ['signaldock.db', dbs.signaldock] as const,
  ]) {
    if (!probe.exists) {
      // Global DBs may legitimately be absent on a fresh install — warn, don't error.
      issues.push(`${label}: not present (run: cleo init)`);
      continue;
    }
    if (!probe.sqliteOpenable) {
      issues.push(`${label}: cannot open (${probe.error ?? 'unknown error'})`);
    } else if (!probe.integrityOk) {
      issues.push(`${label}: integrity_check failed`);
    } else if (!probe.walSidecarClean) {
      issues.push(`${label}: WAL sidecar conflict`);
    } else if (probe.schemaDrift === true) {
      issues.push(
        `${label}: schema drift (migrationCount=${probe.migrationCount ?? '?'} < expected=${probe.expectedVersion ?? '?'})`,
      );
    }
  }
  return issues;
}

/** Compute the `overall` verdict for the global report. */
function deriveGlobalStatus(dbs: GlobalHealthReport['dbs']): ProjectHealthStatus {
  const probes: DbProbeResult[] = [dbs.nexus, dbs.signaldock];
  // Missing global DB is "unknown" (pre-init) not a failure.
  if (probes.every((p) => !p.exists)) return 'unknown';
  const degraded = probes.some(
    (p) =>
      p.exists &&
      (!p.integrityOk || !p.walSidecarClean || !p.sqliteOpenable || p.schemaDrift === true),
  );
  return degraded ? 'degraded' : 'healthy';
}

// ============================================================================
// Public probe functions
// ============================================================================

/**
 * Probe a single SQLite database file. Never throws — failures surface as
 * `error` on the returned {@link DbProbeResult}.
 *
 * Performs, in order:
 *   1. `fs.access` — existence + read permission.
 *   2. `fs.stat` — size in bytes.
 *   3. WAL sidecar detection (`<path>-wal`).
 *   4. Open via `node:sqlite` in read-only mode.
 *   5. `PRAGMA integrity_check` — expects exactly the string `'ok'`.
 *   6. `PRAGMA user_version` — captured as `schemaVersion`.
 *   7. Applied-migration count from `__drizzle_migrations` (or
 *      `_conduit_migrations` for conduit.db) — captured as `migrationCount`.
 *   8. When `expectedVersion` is provided: compares `migrationCount` against
 *      it and sets `schemaDrift`.
 *
 * A store that this process may not write (T16481) is read immutably when the
 * ordinary open fails, because WAL mode needs a writable sidecar. With commits
 * waiting in a WAL that reading would be of an older state, so the probe then
 * says `unchecked`.
 *
 * @param dbPath - Absolute path to the SQLite DB file.
 * @param expectedVersion - Optional expected migration count for this database.
 *   When provided, {@link DbProbeResult.expectedVersion} and
 *   {@link DbProbeResult.schemaDrift} are populated. Use
 *   {@link DB_EXPECTED_VERSIONS} to look up the canonical value for each DB.
 * @returns A fully populated {@link DbProbeResult}.
 *
 * @example
 * ```typescript
 * const probe = await probeDb('/my/project/.cleo/tasks.db', 11);
 * if (probe.schemaDrift) console.warn('Schema is behind expected version');
 * if (!probe.integrityOk) console.error(probe.error);
 * ```
 */
export async function probeDb(dbPath: string, expectedVersion?: number): Promise<DbProbeResult> {
  const probe = await probeWith(dbPath, expectedVersion, false);
  if (!probe.readable || (await isWritable(dbPath))) return probe;
  if (probe.integrityOk) return { ...probe, readOnly: true };
  const wal = await stat(`${dbPath}-wal`).catch(() => null);
  if (wal && wal.size > 0) return { ...probe, readOnly: true, unchecked: true };
  return { ...(await probeWith(dbPath, expectedVersion, true)), readOnly: true };
}

/** Whether this process may write the file and create its sidecars. */
async function isWritable(dbPath: string): Promise<boolean> {
  try {
    await fsAccess(dbPath, constants.W_OK);
    await fsAccess(dirname(dbPath), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** One pass of {@link probeDb}, through an ordinary or an immutable read-only handle. */
async function probeWith(
  dbPath: string,
  expectedVersion: number | undefined,
  immutable: boolean,
): Promise<DbProbeResult> {
  const result: DbProbeResult = {
    path: dbPath,
    exists: false,
    readable: false,
    sqliteOpenable: false,
    integrityOk: false,
    walSidecarClean: true,
    sizeBytes: -1,
  };

  if (expectedVersion !== undefined) {
    result.expectedVersion = expectedVersion;
  }

  // 1. Existence + readability
  const exists = await pathExists(dbPath);
  result.exists = exists;
  if (!exists) {
    result.error = 'File not found';
    if (expectedVersion !== undefined) result.schemaDrift = false;
    return result;
  }

  try {
    await fsAccess(dbPath);
    result.readable = true;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    if (expectedVersion !== undefined) result.schemaDrift = false;
    return result;
  }

  // 2. Size
  try {
    const st = await stat(dbPath);
    result.sizeBytes = st.size;
  } catch {
    result.sizeBytes = -1;
  }

  // 3. WAL sidecar presence (rechecked after open below)
  const walPath = `${dbPath}-wal`;
  const walExists = await pathExists(walPath);

  // 4. Open via node:sqlite
  const DatabaseSyncCtor = getDatabaseSyncCtor();
  if (!DatabaseSyncCtor) {
    result.error = 'node:sqlite runtime not available';
    result.walSidecarClean = !walExists;
    if (expectedVersion !== undefined) result.schemaDrift = false;
    return result;
  }

  let db: DatabaseSync | null = null;
  try {
    assertStoreKeepsWal(dbPath);
    db = new DatabaseSyncCtor(immutable ? `${pathToFileURL(dbPath).href}?immutable=1` : dbPath, {
      readOnly: true,
      timeout: 5000,
    });
    result.sqliteOpenable = true;

    // 5. Integrity check
    try {
      const row = db.prepare('PRAGMA integrity_check').get() as
        | { integrity_check?: string }
        | undefined;
      result.integrityOk = row?.integrity_check === 'ok';
      if (!result.integrityOk) {
        result.error = `integrity_check returned '${row?.integrity_check ?? 'undefined'}'`;
      }
    } catch (err) {
      result.integrityOk = false;
      result.error = err instanceof Error ? err.message : String(err);
    }

    // 6. Schema version via PRAGMA user_version (best-effort, backward-compat)
    try {
      const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      if (typeof row?.user_version === 'number') {
        result.schemaVersion = row.user_version;
      }
    } catch {
      // user_version read failure is non-fatal
    }

    // 7. Applied-migration count (best-effort).
    //    Check Drizzle's __drizzle_migrations first, then the bespoke
    //    _conduit_migrations table used by conduit.db.
    try {
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('__drizzle_migrations','_conduit_migrations')",
        )
        .all() as Array<{ name: string }>;

      const migrationTable = tables.find(
        (t) => t.name === '__drizzle_migrations' || t.name === '_conduit_migrations',
      );
      if (migrationTable) {
        const countRow = db.prepare(`SELECT COUNT(*) AS c FROM "${migrationTable.name}"`).get() as
          | { c: number }
          | undefined;
        if (typeof countRow?.c === 'number') {
          result.migrationCount = countRow.c;
        }
      }
    } catch {
      // migration count read failure is non-fatal
    }

    // 8. Schema drift: DB has fewer applied migrations than expected.
    if (expectedVersion !== undefined) {
      result.schemaDrift =
        result.migrationCount !== undefined && result.migrationCount < expectedVersion;
    }

    // WAL sidecar is considered clean when the DB opened successfully —
    // that means SQLite could process the WAL (checkpoint/merge) without
    // lock contention.
    result.walSidecarClean = true;
  } catch (err) {
    result.sqliteOpenable = false;
    result.error = err instanceof Error ? err.message : String(err);
    // DB could not be opened — if a WAL sidecar exists, flag it as dirty
    // since we cannot confirm SQLite was able to process it.
    result.walSidecarClean = !walExists;
    if (expectedVersion !== undefined) result.schemaDrift = false;
  } finally {
    try {
      db?.close();
    } catch {
      // Best effort — ignore close errors on failed opens.
    }
  }

  return result;
}

/**
 * Check the health of every database + config file for a single registered
 * project. Never throws — returns a populated report with `error` fields.
 *
 * @param projectPath - Absolute path to the project root (as stored in
 *   `project_registry.project_path`).
 * @param projectHash - 12-char project hash (as stored in
 *   `project_registry.project_hash`).
 * @returns Fully populated {@link ProjectHealthReport}.
 *
 * @example
 * ```typescript
 * const report = await checkProjectHealth('/my/project', 'abcdef012345');
 * if (report.overall !== 'healthy') console.log(report.issues);
 * ```
 */
export async function checkProjectHealth(
  projectPath: string,
  projectHash: string,
): Promise<ProjectHealthReport> {
  const checkedAt = new Date().toISOString();
  const reachable = await pathExists(projectPath);
  if (!reachable) {
    // Short-circuit: build a report that reflects an unreachable project.
    const stubProbe = (p: string): DbProbeResult => ({
      path: p,
      exists: false,
      readable: false,
      sqliteOpenable: false,
      integrityOk: false,
      walSidecarClean: true,
      sizeBytes: -1,
      error: 'Project directory not reachable',
    });
    const cleoDir = join(projectPath, '.cleo');
    const base: Omit<ProjectHealthReport, 'issues' | 'overall'> = {
      projectHash,
      projectPath,
      reachable: false,
      dbs: {
        tasks: stubProbe(join(cleoDir, TASKS_DB)),
        brain: stubProbe(join(cleoDir, BRAIN_DB)),
        conduit: stubProbe(join(cleoDir, CONDUIT_DB)),
      },
      files: {
        config: { exists: false, parseable: false, error: 'Project directory not reachable' },
        projectInfo: {
          exists: false,
          parseable: false,
          error: 'Project directory not reachable',
        },
      },
      checkedAt,
    };
    return {
      ...base,
      overall: deriveOverallStatus(false, false, base.dbs, base.files),
      issues: collectProjectIssues(base),
    };
  }

  // Reachable — resolve the `.cleo/` directory. A reachable project dir may
  // legitimately have NO `.cleo/` yet (never initialized); in that case the
  // SSoT resolver throws E_NO_PROJECT, so use the non-throwing variant and fall
  // back to the conventional `<projectPath>/.cleo` for the not-exists probes.
  const cleoDir = tryResolveCleoDir(projectPath) ?? join(projectPath, '.cleo');
  const cleoDirExists = await pathExists(cleoDir);

  const [tasks, brain, conduit, configProbe, infoProbe] = await Promise.all([
    probeDb(join(cleoDir, TASKS_DB), DB_EXPECTED_VERSIONS[TASKS_DB]),
    probeDb(join(cleoDir, BRAIN_DB), DB_EXPECTED_VERSIONS[BRAIN_DB]),
    probeDb(join(cleoDir, CONDUIT_DB), DB_EXPECTED_VERSIONS[CONDUIT_DB]),
    probeJsonFile(join(cleoDir, CONFIG_JSON), JSON_EXPECTED_VERSIONS[CONFIG_JSON]),
    probeJsonFile(join(cleoDir, PROJECT_INFO_JSON), JSON_EXPECTED_VERSIONS[PROJECT_INFO_JSON]),
  ]);

  // T14021: read-only, walk-free; a store that cannot be read reports a reason, never throws.
  const { probeNexusIndexHealth } = await import('../nexus/index-health.js');
  const nexusIndex = await probeNexusIndexHealth(projectPath, join(cleoDir, TASKS_DB));

  const base: Omit<ProjectHealthReport, 'issues' | 'overall'> = {
    projectHash,
    projectPath,
    reachable: true,
    dbs: { tasks, brain, conduit },
    files: { config: configProbe, projectInfo: infoProbe },
    nexusIndex,
    checkedAt,
  };
  return {
    ...base,
    overall: deriveOverallStatus(true, cleoDirExists, base.dbs, base.files),
    issues: collectProjectIssues(base),
  };
}

/**
 * Check the two global-tier databases (nexus.db, signaldock.db) under
 * `getCleoHome()`. Never throws.
 *
 * Safe to call before `cleo init` — missing global DBs yield an `unknown`
 * verdict rather than a failure.
 *
 * @returns Populated {@link GlobalHealthReport}.
 */
export async function checkGlobalHealth(): Promise<GlobalHealthReport> {
  const cleoHome = getCleoHome();
  const [nexus, signaldock] = await Promise.all([
    // E6-L4 (T11524): the GLOBAL `cleo.db` floor comes from NEXUS_GLOBAL_DB_FLOOR,
    // not DB_EXPECTED_VERSIONS[NEXUS_DB] (which would alias the project-tier key).
    probeDb(join(cleoHome, NEXUS_DB), NEXUS_GLOBAL_DB_FLOOR),
    // E6-L5 (T11525): signaldock shares the SAME GLOBAL `cleo.db` file as nexus,
    // so it uses NEXUS_GLOBAL_DB_FLOOR inline too (not a clobbering map entry).
    probeDb(join(cleoHome, SIGNALDOCK_DB), NEXUS_GLOBAL_DB_FLOOR),
  ]);
  const dbs = { nexus, signaldock };
  return {
    cleoHome,
    dbs,
    overall: deriveGlobalStatus(dbs),
    issues: collectGlobalIssues(dbs),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Load every registered project from `nexus.db` and probe each one. Never
 * throws — if `nexus.db` is not initialized, returns a report with an empty
 * projects list.
 *
 * On success (and when `opts.updateRegistry` is true, the default), writes
 * the computed {@link ProjectHealthReport.overall} back to
 * `project_registry.health_status` and bumps `last_probed_at` (T12512).
 *
 * @param opts - See {@link CheckAllOptions}.
 * @returns Aggregated {@link FullHealthReport}.
 *
 * @example
 * ```typescript
 * const full = await checkAllRegisteredProjects({ parallelism: 4 });
 * console.log(`${full.summary.degraded} project(s) degraded`);
 * ```
 */
export async function checkAllRegisteredProjects(
  opts?: CheckAllOptions,
): Promise<FullHealthReport> {
  const log = getLogger('nexus');
  const updateRegistry = opts?.updateRegistry ?? true;
  const parallelism = Math.max(1, opts?.parallelism ?? 8);
  const includeGlobal = opts?.includeGlobal ?? true;
  const generatedAt = new Date().toISOString();

  // Global-tier probe first — safe even when nexus.db is missing.
  const global: GlobalHealthReport = includeGlobal
    ? await checkGlobalHealth()
    : {
        cleoHome: getCleoHome(),
        dbs: {
          nexus: {
            path: join(getCleoHome(), NEXUS_DB),
            exists: false,
            readable: false,
            sqliteOpenable: false,
            integrityOk: false,
            walSidecarClean: true,
            sizeBytes: -1,
            error: 'Skipped (includeGlobal=false)',
          },
          signaldock: {
            path: join(getCleoHome(), SIGNALDOCK_DB),
            exists: false,
            readable: false,
            sqliteOpenable: false,
            integrityOk: false,
            walSidecarClean: true,
            sizeBytes: -1,
            error: 'Skipped (includeGlobal=false)',
          },
        },
        overall: 'unknown',
        issues: ['Global probe skipped (includeGlobal=false)'],
        checkedAt: generatedAt,
      };

  // Load registered projects. nexusList throws a typed error when the registry
  // cannot be read (T12512); the report carries it instead of looking empty.
  let projects: ProjectHealthReport[] = [];
  let registryError: FullHealthReport['registryError'];
  try {
    const { nexusList } = await import('../nexus/registry.js');
    // T13006: a project that lives on another machine (a cloud vault
    // placeholder row) has nothing here to probe; it is not unreachable.
    const rows = (await nexusList()).filter((row) => !row.remote);
    projects = await runWithConcurrency(rows, parallelism, (row) =>
      checkProjectHealth(row.path, row.hash),
    );
  } catch (err) {
    log.warn({ err }, 'project-health: failed to enumerate registered projects');
    const { NexusRegistryReadError } = await import('../nexus/registry-errors.js');
    const typed =
      err instanceof NexusRegistryReadError
        ? err
        : new NexusRegistryReadError('list projects', err);
    registryError = {
      code: typed.codeName,
      message: typed.message,
      exitCode: typed.code,
      fix: typed.fix ?? 'Run `cleo doctor` to check the global store.',
    };
    global.issues.push(`Registry unreadable: ${registryError.message}`);
  }

  if (updateRegistry && projects.length > 0) {
    await writeHealthBack(projects, log);
  }

  const summary = {
    totalProjects: projects.length,
    healthy: projects.filter((p) => p.overall === 'healthy').length,
    degraded: projects.filter((p) => p.overall === 'degraded').length,
    unreachable: projects.filter((p) => p.overall === 'unreachable').length,
    unknown: projects.filter((p) => p.overall === 'unknown').length,
  };

  return { global, projects, summary, generatedAt, ...(registryError ? { registryError } : {}) };
}

// ============================================================================
// Registry write-back
// ============================================================================

/**
 * Persist each report's `overall` verdict to `project_registry.health_status`
 * and bump `last_probed_at` (T12512 — never `last_seen`). Never throws — individual row failures are logged as
 * warnings so a single busted row cannot break the whole batch.
 *
 * @internal
 */
async function writeHealthBack(
  reports: readonly ProjectHealthReport[],
  log: ReturnType<typeof getLogger>,
): Promise<void> {
  try {
    const [{ getNexusDb }, { projectRegistry }, { eq }] = await Promise.all([
      import('../store/nexus-sqlite.js'),
      import('../store/schema/nexus-schema.js'),
      import('drizzle-orm'),
    ]);
    const db = await getNexusDb();
    const now = new Date().toISOString();
    for (const report of reports) {
      try {
        await db
          .update(projectRegistry)
          .set({
            healthStatus: report.overall,
            healthLastCheck: now,
            // T12512: a health check probes the project; it is not evidence of use.
            lastProbedAt: now,
          })
          .where(eq(projectRegistry.projectHash, report.projectHash));
      } catch (err) {
        log.warn(
          { err, projectHash: report.projectHash },
          'project-health: registry write-back failed for project',
        );
      }
    }
  } catch (err) {
    // nexus.db unavailable (fresh install / schema drift). Non-fatal.
    log.warn({ err }, 'project-health: could not open nexus.db for write-back');
  }
}

// ============================================================================
// Path helpers (kept private; callers use the SSoT resolvers directly)
// ============================================================================

/**
 * Resolve the parent directory of a DB path — used by higher-level callers
 * (e.g. the doctor CLI) to check free space. Local helper; not part of the
 * public contract.
 *
 * @internal
 */
export function _parentDirOf(dbPath: string): string {
  return dirname(dbPath);
}
