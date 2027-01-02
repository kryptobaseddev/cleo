/**
 * Per-request SQLite connection helpers for CLEO Studio.
 *
 * Uses node:sqlite (Node.js built-in).
 *
 * Global databases (`agent-registry` in global `cleo.db`) are shared across all
 * projects and continue to use a module-level cache — they have a single path
 * per machine and never change between requests.
 *
 * Per-project domains (`nexus` code-graph, `brain`, `tasks`, `conduit`) all
 * live in the consolidated project `.cleo/cleo.db` resolved from the active
 * {@link ProjectContext} supplied by the SvelteKit `event.locals` injected in
 * `hooks.server.ts`. No cross-request caching is performed for these: opening
 * SQLite with `node:sqlite` is sub-millisecond and caching across different
 * ProjectContexts causes stale project reads. Callers MUST close returned
 * per-project handles via {@link closeDbHandle} (or use
 * {@link withStudioReadSnapshot}) once their queries finish.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import { applyPerfPragmas } from '@cleocode/core';
import { openCleoDbSnapshot } from '@cleocode/core/store/open-cleo-db';
import { installSchemaWriteGuard } from '@cleocode/core/store/worktree-build-guard';
import {
  dbExists,
  getAgentRegistryDbPath,
  getConduitDbPath,
  getTasksDbPath,
} from '../cleo-home.js';
import type { ProjectContext } from '../project-context.js';

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

// ---------------------------------------------------------------------------
// Global singleton cache (path never changes per process)
// ---------------------------------------------------------------------------

/** Cached global agent-registry connection — global `cleo.db`, machine-scoped. */
let agentRegistryDb: DatabaseSync | null = null;

/**
 * Open a fresh per-project SQLite connection for the given path.
 * Returns null when the database file does not exist on disk.
 */
function openProjectDb(path: string): DatabaseSync | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { open: true });
  installSchemaWriteGuard(db); // T12687
  applyPerfPragmas(db);
  return db;
}

/**
 * Deterministically close a caller-owned SQLite handle, ignoring already-closed
 * or mock handles that omit `.close()`.
 *
 * @param db - Handle returned by a per-project DB getter, or null/undefined.
 */
export function closeDbHandle(db: DatabaseSync | null | undefined): void {
  if (db && typeof db.close === 'function') {
    try {
      db.close();
    } catch {
      // Handle was already closed; safe to ignore during teardown.
    }
  }
}

// ---------------------------------------------------------------------------
// Global DB getters (cached per process)
// ---------------------------------------------------------------------------

/**
 * Returns a read-only connection to the global agent-registry store (`cleo.db`).
 * Returns null when the file does not exist on disk.
 */
export function getAgentRegistryDb(): DatabaseSync | null {
  if (agentRegistryDb) return agentRegistryDb;
  const path = getAgentRegistryDbPath();
  if (!dbExists(path)) return null;
  agentRegistryDb = new DatabaseSync(path, { open: true });
  installSchemaWriteGuard(agentRegistryDb); // T12687
  applyPerfPragmas(agentRegistryDb); // apply pragma SSoT (T9045)
  return agentRegistryDb;
}

// ---------------------------------------------------------------------------
// Per-project DB getters (NOT cached — resolved from ProjectContext)
// ---------------------------------------------------------------------------

/**
 * Opens a connection to the active project's consolidated `cleo.db` containing
 * the code-intelligence graph tables (`nexus_nodes`, `nexus_relations`,
 * `nexus_contracts`, `nexus_code_index`).
 *
 * Per ADR-090 / T11538, code-graph tables reside in the project `cleo.db`
 * (the global `cleo.db` holds only `nexus_project_registry`). Callers must
 * close the returned handle via {@link closeDbHandle} when finished.
 *
 * Returns null when the project store does not exist on disk.
 *
 * @param ctx - Active project context from `event.locals.projectCtx`.
 */
export function getNexusDb(ctx?: ProjectContext): DatabaseSync | null {
  const path = ctx ? ctx.tasksDbPath : getTasksDbPath();
  return openProjectDb(path);
}

/**
 * Opens a connection to the project's `cleo.db` containing brain tables.
 *
 * Each call opens a fresh DatabaseSync against the path stored in `ctx`.
 * No per-request caching is performed; this is intentional to ensure project
 * switching takes effect immediately without stale state.
 *
 * Returns null when the project store does not exist.
 *
 * @param ctx - The active project context from `event.locals.projectCtx`.
 */
export function getBrainDb(ctx: ProjectContext): DatabaseSync | null {
  return openProjectDb(ctx.brainDbPath);
}

/**
 * Opens a connection to the project's `cleo.db` containing task tables.
 *
 * Each call opens a fresh DatabaseSync against the path stored in `ctx`.
 * Returns null when the project store does not exist.
 *
 * @param ctx - The active project context from `event.locals.projectCtx`.
 */
export function getTasksDb(ctx: ProjectContext): DatabaseSync | null {
  return openProjectDb(ctx.tasksDbPath);
}

/**
 * Opens a connection to the project's consolidated `cleo.db` containing
 * `conduit_messages` and sibling conduit tables (never the retired `conduit.db`).
 *
 * Returns null when the project store does not exist on disk.
 *
 * @param ctx - The active project context from `event.locals.projectCtx`.
 */
export function getConduitDb(ctx: ProjectContext): DatabaseSync | null {
  const path = ctx.tasksDbPath || getConduitDbPath(ctx.projectPath);
  return openProjectDb(path);
}

// ---------------------------------------------------------------------------
// Status helper
// ---------------------------------------------------------------------------

/**
 * Returns existence and path information for all five CLEO domains.
 *
 * Per-project paths are resolved from the supplied `ctx` (project `cleo.db`);
 * global paths are resolved from the machine-scoped helpers in `cleo-home.ts`.
 *
 * @param ctx - The active project context from `event.locals.projectCtx`.
 */
export function getDbStatus(ctx: ProjectContext): {
  nexus: boolean;
  brain: boolean;
  tasks: boolean;
  conduit: boolean;
  // Internal availability flag for the global Agent Registry. The HTTP health
  // RESPONSE exposes it under the `agent-registry` key (T11622); this internal
  // field name stays `signaldock` to match existing callers.
  signaldock: boolean;
  nexusPath: string;
  brainPath: string;
  tasksPath: string;
  conduitPath: string;
  signaldockPath: string;
} {
  const projectStorePath = ctx.tasksDbPath || getConduitDbPath(ctx.projectPath);
  const agentRegistryPath = getAgentRegistryDbPath();
  return {
    nexus: existsSync(projectStorePath),
    brain: existsSync(ctx.brainDbPath),
    tasks: existsSync(ctx.tasksDbPath),
    conduit: existsSync(projectStorePath),
    signaldock: dbExists(agentRegistryPath),
    nexusPath: projectStorePath,
    brainPath: ctx.brainDbPath,
    tasksPath: ctx.tasksDbPath,
    conduitPath: projectStorePath,
    signaldockPath: agentRegistryPath,
  };
}

/**
 * Run a read using one owned, read-only canonical snapshot.
 * @typeParam T - Result produced before the snapshot is closed.
 * @param dbPath - Explicit project or global database path selected by the caller.
 * @param read - Probe that releases the borrowed connection when it returns or settles.
 * @returns Probe result, or null when the file is absent.
 * @throws When opening or probing an existing database fails.
 * @remarks The handle is closed in finally on both success and failure. It is
 * independent of cached runtime handles and does not mutate persistent pragmas.
 * Existing legacy getters remain caller-owned and are not migrated by this helper.
 * @example
 * ```ts
 * const count = withStudioReadSnapshot(path, db => db.prepare('SELECT 1').get());
 * ```
 */
export function withStudioReadSnapshot<T>(dbPath: string, read: (db: DatabaseSync) => T): T | null;
export function withStudioReadSnapshot<T>(
  dbPath: string,
  read: (db: DatabaseSync) => T | Promise<T>,
): T | Promise<T> | null {
  if (!existsSync(dbPath)) return null;
  const snapshot = openCleoDbSnapshot(dbPath, { readOnly: true, applyPragmas: false });
  let result: T | Promise<T> | undefined;
  try {
    result = read(snapshot.db);
    return result instanceof Promise ? result.finally(() => snapshot.close()) : result;
  } finally {
    if (!(result instanceof Promise)) snapshot.close();
  }
}
