/**
 * Canonical DB-open chokepoint for all CLEO SQLite databases.
 *
 * ## Invariant (ADR-068 §3, T9047)
 *
 * Every CLEO SQLite database open MUST flow through `openCleoDb(role, cwd)`.
 * Raw `new DatabaseSync(path)` calls outside `packages/core/src/store/` are
 * rejected by the `db-open-guard` CI job (`scripts/lint-no-raw-db-opens.mjs`).
 *
 * ## Rationale (ADR-069 Coordination Layers)
 *
 * - **Pragma consistency**: every handle receives the SSoT pragma set from
 *   `specs/sqlite-pragmas.json` (busy_timeout, WAL, cache_size, mmap_size).
 * - **Topology visibility**: the `CleoDbRole` union enumerates all databases;
 *   `cleo health` can audit which are open.
 * - **Lifecycle centralisation**: singleton management and WAL state live in
 *   one place, preventing lock contention between concurrent CLI processes.
 *
 * ## Usage
 *
 * ```typescript
 * import { openCleoDb } from '@cleocode/core/store/open-cleo-db';
 *
 * // Dual-scope consolidated cleo.db (D1″ lifecycle — E3/E4 exodus):
 * const projHandle = await openCleoDb('project', cwd);
 * const globHandle = await openCleoDb('global');
 * // use handle.db (native DatabaseSync) ...
 * await handle.close();
 * ```
 *
 * ## Dual-scope delegation (T11517 · E3 · T11526 · E6-L6)
 *
 * `openCleoDb` accepts ONLY `'project'` | `'global'` and delegates directly to
 * {@link openDualScopeDb} from `./dual-scope-db.ts`. The legacy 8-role API
 * (`tasks` / `brain` / `sessions` / `signaldock` / `conduit` / `nexus` /
 * `skills` / `llmtxt`) was removed in E6-L6 (T11526) — the per-domain leaf
 * modules (L1–L5) now open the consolidated `cleo.db` through `openDualScopeDb`
 * directly, so the chokepoint no longer needs the per-role dispatch table.
 *
 * The returned `CleoDbHandle.db` is the **native** `DatabaseSync` handle
 * (extracted from the Drizzle wrapper's `$client`), preserving the contract
 * the legacy roles exposed so callers that issue raw `prepare`/`exec` SQL keep
 * working with only a role-string swap.
 *
 * ## Snapshot opener (read-only, no migrations)
 *
 * For short-lived read-only opens (backup verification, schema integrity
 * checks, registry reads from non-CLEO processes like Studio), use
 * {@link openCleoDbSnapshot}. It applies the same pragma SSoT but skips
 * migrations and singleton management, so the caller owns the handle's
 * lifecycle directly.
 *
 * @task T9047, T9685, T11517, T11526
 * @adr ADR-068, ADR-069
 */

import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type {
  StoreFreshnessFinding,
  StoreGeneration,
  StoreIntegrityInspection,
  StoreRepairFile,
  StoreRestoreIntent,
  StoreRestoreIntentMarker,
} from '@cleocode/contracts/db-recovery.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { pushWarning } from '@cleocode/lafs/envelope';
import { getCleoScratchRoot } from '@cleocode/paths';
import { CleoError } from '../errors.js';
import { allocateScratch, releaseScratch, resolveOrCwd } from '../paths.js';
import { getProjectInfoSync } from '../project-info.js';
import { getProjectRoot, isMissingProjectError } from '../project-scope.js';
import type { DualScope } from './dual-scope-db.js';
import { openDualScopeDb, resolveDualScopeDbPath } from './dual-scope-db.js';
import {
  collectStoreSnapshotCandidates,
  compareStoreFreshness,
  readStoreGeneration,
  storeSnapshotHash,
  storeSnapshotIdentity,
  storeSnapshotIgnored,
  validStoreRecoverySnapshot,
} from './recover-malformed-db.js';
import { isRegisteredProjectPath } from './relocated-store-guard.js';
import {
  heldStoreDamage,
  inspectStoreRestoreIntent,
  openUnlessRestoring,
  repairFileHash,
  storeCorruptError,
  writeStoreRestoreIntentMarker,
} from './restore-marker.js';
import { loadSqliteVecExtension } from './sqlite-native.js';
import { applyPerfPragmas } from './sqlite-pragmas.js';
import { installSchemaWriteGuard } from './worktree-build-guard.js';
import { assertDbPathIsNotWorktreeResident } from './worktree-isolation-guard.js';

/**
 * Canonical scopes for the consolidated CLEO `cleo.db` databases (ADR-068).
 *
 * - `'project'` — consolidated per-project `cleo.db` (delegates to {@link openDualScopeDb})
 * - `'global'`  — consolidated per-user `cleo.db`  (delegates to {@link openDualScopeDb})
 *
 * The legacy 8-role API (`tasks` / `brain` / `sessions` / `signaldock` /
 * `conduit` / `nexus` / `skills` / `llmtxt`) was removed in E6-L6 (T11526).
 * `tasks` / `brain` / `sessions` / `conduit` map to `'project'`; `nexus` /
 * `signaldock` / `skills` map to `'global'`.
 *
 * @task T11517 (E3-T1 · SG-DB-SUBSTRATE-V2), T11526 (E6-L6)
 */
export type CleoDbRole = DualScope; // 'project' | 'global'

interface DrizzleWithClient {
  $client?: unknown;
}

/** Handle returned by {@link openCleoDb}. */
export interface CleoDbHandle {
  db: unknown;
  role: CleoDbRole;
  close(): Promise<void>;
}

/** @deprecated Use {@link CleoDbHandle}. */
export type DBHandle = CleoDbHandle;

function unwrapNativeSqliteDb(db: unknown): unknown {
  if (db && typeof db === 'object' && '$client' in db) {
    return (db as DrizzleWithClient).$client ?? db;
  }
  return db;
}

function isDatabaseSync(db: unknown): db is DatabaseSync {
  return Boolean(db && typeof db === 'object' && 'exec' in db && 'prepare' in db);
}

/**
 * Scopes whose `cleo.db` tracks a per-project `project_id` and therefore need
 * a cross-check against `.cleo/project-info.json` on every open.
 *
 * After the E6 consolidation the cross-project registry (formerly nexus.db)
 * lives inside the **global** `cleo.db`. Its `nexus_project_registry` table
 * (T11578 · AC3 prefixed shape) records one row per known project with
 * keyed by `project_id` alone (`project_path` is not unique since T12469). The
 * drift check verifies that, when rows name the caller's project root, one of
 * them carries the same `project_id` as the caller's
 * `.cleo/project-info.json`. None does → `E_PROJECT_ID_DRIFT`.
 *
 * The project-tier `cleo.db` (tasks, brain, conduit, sessions data) does NOT
 * carry a `project_id` column — it lives under per-project `.cleo/` and
 * inherits project identity from its parent directory. The path-layer (T9803)
 * and worktree-isolation guard (T9806) already prevent cross-project misroutes
 * for the project scope.
 *
 * @task T10322, T11526
 * @saga T10281
 * @adr ADR-068
 */
const PROJECT_ID_TRACKING_ROLES: ReadonlySet<CleoDbRole> = new Set<CleoDbRole>(['global']);

interface ProjectRegistryRow {
  project_id: string;
  project_path: string;
}

/**
 * Cross-check `.cleo/project-info.json::projectId` against the project_id
 * recorded for this project's path inside the DB being opened.
 *
 * No-ops (returns silently) for ALL non-drift cases:
 * - The role does not track `project_id` (see {@link PROJECT_ID_TRACKING_ROLES}).
 * - `.cleo/project-info.json` is missing or unparseable (pre-init / fresh clone).
 * - The `projectId` field is empty (pre-T5333 install).
 * - The DB's project-tracking table does not yet exist (pre-bootstrap).
 * - No row in the tracking table matches the caller's project path
 *   (project not yet registered with nexus).
 *
 * Throws `CleoError(CONFIG_ERROR, "E_PROJECT_ID_DRIFT", ...)` IFF every
 * condition is satisfied:
 * 1. The role tracks project_id, AND
 * 2. `.cleo/project-info.json` reports a non-empty `projectId`, AND
 * 3. The DB has a project-registry row for the caller's `projectRoot`, AND
 * 4. That row's `project_id` differs from the project-info projectId.
 *
 * Read-only: never writes to the DB.
 *
 * @task T10322
 * @saga T10281 (SG-BRAIN-DB-RESILIENCE)
 * @epic T10285 (E4-DB-CROSS-LINKS)
 * @adr ADR-068
 */
export function validateProjectIdConsistency(role: CleoDbRole, db: unknown, cwd?: string): void {
  if (!PROJECT_ID_TRACKING_ROLES.has(role)) {
    return;
  }
  if (!isDatabaseSync(db)) {
    // Cannot probe the schema without a native handle; let the caller
    // surface the underlying type error rather than masking it here.
    return;
  }

  const projectRoot = resolveOrCwd(cwd);
  const projectInfo = getProjectInfoSync(projectRoot);
  if (!projectInfo || projectInfo.projectId.length === 0) {
    // Pre-init or pre-T5333 install — nothing to drift against.
    return;
  }

  let row: ProjectRegistryRow | undefined;
  try {
    // T12469: `project_path` is no longer UNIQUE, but writers keep at most one
    // row per real path (a displaced row is re-homed or given a
    // `superseded:<id>` sentinel — nexus/path-map.ts), so older binaries'
    // un-ordered `LIMIT 1` form of this query stays correct. The ORDER BY is
    // defence in depth: drift means NO row at this path names the caller's id.
    const stmt = db.prepare(
      'SELECT project_id, project_path FROM nexus_project_registry WHERE project_path = ? ORDER BY (project_id = ?) DESC LIMIT 1',
    );
    row = stmt.get(projectInfo.projectRoot, projectInfo.projectId) as
      | ProjectRegistryRow
      | undefined;
  } catch {
    // `nexus_project_registry` (T11578 · AC3 prefixed registry) may not exist
    // yet (fresh global cleo.db before the consolidated migration runs).
    // Bootstrap is not drift.
    return;
  }
  if (!row || typeof row.project_id !== 'string' || row.project_id.length === 0) {
    // Project not yet registered with the nexus — that's a normal first-open
    // state, not drift.
    return;
  }

  if (row.project_id !== projectInfo.projectId) {
    throw new CleoError(
      ExitCode.CONFIG_ERROR,
      `E_PROJECT_ID_DRIFT: ${role} DB reports project_id=${row.project_id} for ` +
        `path=${projectInfo.projectRoot} but .cleo/project-info.json reports ` +
        `projectId=${projectInfo.projectId}. The DB and project-info.json are ` +
        `not pointing at the same project — a backup/restore or directory move ` +
        `has left them inconsistent.`,
      {
        fix:
          `Inspect both values: \`cat ${projectInfo.projectRoot}/.cleo/project-info.json\` ` +
          `and the corresponding row in nexus.db's project_registry. Reconcile by ` +
          `either (a) updating project-info.json to the canonical ID, or (b) ` +
          `re-registering this project with \`cleo init --reset\` if the registry ` +
          `entry is stale.`,
      },
    );
  }
}

/**
 * Open (or create) a CLEO database by dual-scope selector.
 *
 * ## Dual-scope delegation (T11517 · E3 · T11526 · E6-L6)
 *
 * Accepts ONLY `'project'` | `'global'` and delegates to {@link openDualScopeDb}
 * from `./dual-scope-db.ts`, which applies the pragma SSoT, runs migrations,
 * and manages the singleton cache for the consolidated `cleo.db`.
 *
 * ```ts
 * const handle = await openCleoDb('project', cwd);
 * const handle = await openCleoDb('global');
 * ```
 *
 * `CleoDbHandle.db` is the **native** `DatabaseSync` handle (extracted from the
 * Drizzle wrapper's `$client`). This preserves the contract the legacy 8-role
 * API exposed, so callers issuing raw `prepare`/`exec` SQL keep working after
 * swapping their role string (`tasks`/`brain`/`sessions`/`conduit` → `project`;
 * `nexus`/`signaldock`/`skills` → `global`).
 *
 * Single chokepoint for all DB opens. Enforces the worktree-isolation guard
 * (T9806) for the project scope on top of T9803's path-layer THROWS-on-orphan
 * fix.
 *
 * @task T9047, T9685, T11517, T11526
 * @adr ADR-068, ADR-069
 */
export async function openCleoDb(role: CleoDbRole, cwd?: string): Promise<CleoDbHandle> {
  // T9806/D009: defense-in-depth — refuse project-scope opens whose resolved
  // `.cleo/` resides inside a git worktree (gitlink-file parent). The global
  // scope reads from `getCleoHome()` and does not depend on cwd-resolved
  // project root, so it MAY legitimately open from anywhere.
  if (role === 'project') {
    assertDbPathIsNotWorktreeResident('tasks', cwd);
  }

  // Delegate to the E4 chokepoint which applies pragma SSoT, runs migrations,
  // and manages the singleton cache. Explicit conditional narrows the overload.
  const dualHandle =
    role === 'project'
      ? await openDualScopeDb('project', cwd)
      : await openDualScopeDb('global', cwd);

  // Extract the native DatabaseSync from the Drizzle wrapper. Callers that
  // issue raw `prepare`/`exec` SQL (supersede.ts, worktree/list.ts, the agent
  // registry, etc.) depend on `handle.db` being the native handle — the same
  // contract the legacy 8-role shims exposed via `unwrapNativeSqliteDb`.
  const db = unwrapNativeSqliteDb(dualHandle.db);

  // Pragma SSoT (T9053) is already applied by openDualScopeDb, but re-assert it
  // here as defense-in-depth for the native handle.
  if (isDatabaseSync(db)) {
    applyPerfPragmas(db);
  }

  // T10322: runtime gate — every project-id-tracking open is cross-checked
  // against .cleo/project-info.json::projectId. Mismatch throws
  // E_PROJECT_ID_DRIFT. Active for the global scope (which owns the
  // project_registry table); no-ops for the project scope.
  validateProjectIdConsistency(role, db, cwd);

  return {
    db,
    role,
    async close() {
      dualHandle.close();
    },
  };
}

// ============================================================================
// Snapshot opener — readonly + no migrations (T9685-B3)
// ============================================================================

/** Options accepted by {@link openCleoDbSnapshot}. */
export interface CleoDbSnapshotOptions {
  /** Load the installed optional vector extension when inspecting recovery copies. */
  loadSqliteVec?: boolean;
  /**
   * Open the file with `readOnly: true`. Default `true` — the snapshot opener
   * is meant for read-only inspection (backup verification, schema queries,
   * registry reads from short-lived processes like a SvelteKit request).
   */
  readOnly?: boolean;
  /**
   * Apply the canonical pragma set (cache_size, mmap_size, busy_timeout,
   * temp_store, wal_autocheckpoint). Default `true`. WAL/foreign_keys are
   * suppressed automatically when `readOnly === true`.
   */
  applyPragmas?: boolean;
}

/**
 * Handle returned by {@link openCleoDbSnapshot}. Caller-owned lifecycle —
 * `close()` calls `DatabaseSync.close()` directly because snapshot opens are
 * NOT managed by a singleton.
 */
export interface CleoDbSnapshotHandle {
  /** The native node:sqlite handle. */
  db: DatabaseSync;
  /** Absolute path the handle was opened against. */
  path: string;
  /** Close the underlying handle. Safe to call multiple times. */
  close(): void;
}

/**
 * Open a SQLite database file as a read-only snapshot, applying the
 * canonical pragma SSoT but skipping migrations and singleton management.
 *
 * ## When to use
 *
 * - Backup verification (e.g. `migration/checksum.ts`)
 * - Atomic / read-side database validation (e.g. `store/atomic.ts`)
 * - Short-lived registry reads from a non-CLEO process (e.g. Studio
 *   SvelteKit endpoints that read nexus.db for project listings)
 *
 * Do NOT use for the long-lived role databases — those go through
 * {@link openCleoDb} which manages singletons + migrations.
 *
 * ## Pragma application
 *
 * When `applyPragmas !== false` (default), the canonical performance pragmas
 * are applied via `applyPerfPragmas`. For read-only handles, `enableWal` is
 * forced `false` because WAL mode is unsettable on a read-only connection.
 *
 * ## Lifecycle
 *
 * The handle is caller-owned — call `handle.close()` when done. Unlike
 * {@link openCleoDb}, the snapshot opener does NOT participate in any
 * singleton cache, so leaking a snapshot handle leaks a file descriptor.
 *
 * @task T9685
 * @adr ADR-068, ADR-069
 *
 * @example
 * ```typescript
 * import { openCleoDbSnapshot } from '@cleocode/core/store/open-cleo-db';
 *
 * const snap = openCleoDbSnapshot('/path/to/cleo.db');
 * try {
 *   const rows = snap.db.prepare('SELECT * FROM nexus_project_registry').all();
 *   // ...
 * } finally {
 *   snap.close();
 * }
 * ```
 */
export function openCleoDbSnapshot(
  path: string,
  options: CleoDbSnapshotOptions = {},
): CleoDbSnapshotHandle {
  const { readOnly = true, applyPragmas = true } = options;

  // node:sqlite is a CJS-only built-in; createRequire keeps this ESM-safe.
  const _require = createRequire(import.meta.url);
  const { DatabaseSync: DatabaseSyncCtor } = _require('node:sqlite') as {
    DatabaseSync: new (...args: ConstructorParameters<typeof DatabaseSync>) => DatabaseSync;
  };

  // T13258: never open a store file a restore is replacing (before and after the open).
  const db = openUnlessRestoring(
    path,
    () => new DatabaseSyncCtor(path, { readOnly, allowExtension: options.loadSqliteVec === true }),
  );
  if (!readOnly) installSchemaWriteGuard(db); // T12687
  if (options.loadSqliteVec) {
    db.enableLoadExtension(false);
    let needed = !readOnly;
    if (readOnly) {
      try {
        needed =
          db
            .prepare(
              "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND sql LIKE '%vec0%' LIMIT 1",
            )
            .get() !== undefined;
      } catch {
        needed = true;
      }
    }
    if (needed) {
      db.enableLoadExtension(true);
      loadSqliteVecExtension(db);
      db.enableLoadExtension(false);
    }
  }

  if (applyPragmas) {
    // Read-only handles cannot set journal_mode; suppress WAL when readOnly.
    applyPerfPragmas(db, { enableWal: !readOnly });
  }

  let closed = false;
  return {
    db,
    path,
    close() {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        // Ignore close errors — the handle is already in a terminal state.
      }
    },
  };
}

/**
 * Open a store file IMMUTABLY: a read-only connection that creates no WAL or
 * SHM sidecars, even on a WAL-mode database (T14440, census AC3).
 *
 * SQLite's ordinary read-only open of a WAL database still creates and writes
 * the `-shm`/`-wal` sidecars (sqlite.org/wal.html#read_only_databases); the
 * `immutable=1` URI flag does not. The trade-off: SQLite skips WAL recovery,
 * so un-checkpointed transactions in a live WAL are not visible — the census's
 * advisory reads accept that, and fail-closed callers keep the checkout.
 *
 * Cross-project reads that must never write MUST come through here (or
 * `openProjectTasksReadOnly`), never through the writable `getDb`.
 *
 * @param path - Absolute path to the store file.
 * @returns The immutable snapshot handle.
 */
export function openCleoDbImmutable(path: string): CleoDbSnapshotHandle {
  const _require = createRequire(import.meta.url);
  const { DatabaseSync: DatabaseSyncCtor } = _require('node:sqlite') as {
    DatabaseSync: new (...args: ConstructorParameters<typeof DatabaseSync>) => DatabaseSync;
  };

  // T13258: never open a store file a restore is replacing (before and after the open).
  const db = openUnlessRestoring(
    path,
    () => new DatabaseSyncCtor(`${pathToFileURL(path).href}?immutable=1`, { readOnly: true }),
  );
  // No pragmas: an immutable handle cannot write, and setting one would fail.

  let closed = false;
  return {
    db,
    path,
    close() {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch {
        // Ignore close errors — the handle is already in a terminal state.
      }
    },
  };
}

/** SQLite sidecars whose exact original bytes belong in quarantine. */
export const REPAIR_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;

/** Diagnose both physical stores before a doctor health dispatch can open or auto-repair them. */
export function assertDoctorStoreIntegrity(): void {
  const targets = [resolveDualScopeDbPath('global')];
  try {
    targets.push(resolveDualScopeDbPath('project', getProjectRoot()));
  } catch (error) {
    if (!isMissingProjectError(error)) throw error;
  }
  // A busy global store must not hide confirmed damage in the project.
  let busy: CleoError | undefined;
  for (const target of targets) {
    let result: StoreIntegrityInspection;
    try {
      result = inspectStoreCopy(target, undefined, copyDoctorView);
    } catch (error) {
      if (!(error instanceof CleoError && error.code === ExitCode.CONCURRENT_MODIFICATION))
        throw error;
      busy ??= error;
      continue;
    }
    if (!result.healthy)
      // @sync-invariant none:local-only doctor reports store damage without opening a live writer
      throw heldStoreDamage(target) ?? storeCorruptError(target, new Error(result.detail));
    if (result.freshness?.some((f) => f.authoritative === false))
      // @sync-invariant none:local-only an informational local rollback notice; no replicated write
      pushWarning({ code: 'W_STORE_RESTORE_INTENT', message: result.detail, context: { target } });
  }
  if (busy) throw busy;
}

/** Capture the exact pre-existing backup images superseded by an explicit snapshot-only restore. */
export function captureStoreRestoreIntent(
  target: string,
  snapshot: string,
  restoredAt: string,
): StoreRestoreIntent {
  const snapshotSha256 = repairFileHash(snapshot);
  return {
    snapshot,
    snapshotSha256,
    restoredAt,
    ignoredSnapshots: collectStoreSnapshotCandidates(target)
      .map((candidate) => ({
        name: basename(candidate.path),
        sha256: repairFileHash(candidate.path),
        bytes: statSync(candidate.path).size,
      }))
      .filter((f) => f.sha256 !== snapshotSha256),
  };
}

/** Prepare recoverable intent before the caller's single live-image publication. */
export function prepareStoreRestoreIntent(
  target: string,
  intent: StoreRestoreIntent | null,
  mainSha256: string,
  walSha256?: string,
): StoreRestoreIntentMarker {
  const marker: StoreRestoreIntentMarker = {
    version: 1,
    target,
    state: 'prepared',
    intent,
    previous: inspectStoreRestoreIntent(target) ?? null,
    mainSha256,
    walSha256,
    previousMainSha256: existsSync(target) ? repairFileHash(target) : undefined,
    previousWalSha256: existsSync(`${target}-wal`) ? repairFileHash(`${target}-wal`) : undefined,
  };
  writeStoreRestoreIntentMarker(marker);
  return marker;
}

/** Flush a file or its containing directory before publishing a name. */
export function repairFsync(file: string): void {
  const fd = openSync(file, process.platform === 'win32' ? 'r+' : 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The answers of a disk or folder that does not take a copy. */
const WRITE_REFUSALS = new Set(['ENOSPC', 'EDQUOT', 'EFBIG', 'EROFS', 'EIO', 'EACCES', 'EPERM']);

/** Whether this user may read `file`; one that is not there stands in nobody's way. */
function isReadable(file: string): boolean {
  if (!existsSync(file)) return true;
  try {
    accessSync(file, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run a step that copies `sources` into `folder` (default: the scratch root).
 * When the disk or the folder does not take the copy, say so, with the folder
 * and the space needed (T16490): it says nothing about who uses the store.
 */
export function copyingInto<T>(
  sources: readonly string[],
  copy: () => T,
  folder = getCleoScratchRoot(),
): T {
  try {
    return copy();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      !WRITE_REFUSALS.has(String(error.code)) ||
      // Not the copy but the original could not be read.
      ('syscall' in error && error.syscall === 'read') ||
      !sources.every(isReadable)
    )
      throw error;
    const bytes = sources.reduce(
      (sum, file) => sum + (statSync(file, { throwIfNoEntry: false })?.size ?? 0),
      0,
    );
    const space = `${Math.max(1, Math.ceil(bytes / 1024 ** 2))} MiB`;
    // @sync-invariant none:local-only a local copy of store files failed; no synced row is written
    throw new CleoError(
      ExitCode.FILE_ERROR,
      `E_STORE_COPY_FAILED: a copy of ${space} could not be written to ${folder}: ${error.message}`,
      {
        codeName: 'E_STORE_COPY_FAILED',
        fix: `Nothing was replaced. Make sure that ${folder} has ${space} free and can be written, then run the same command again.`,
        cause: error,
      },
    );
  }
}

/** Copy and verify originals without opening them through SQLite or reusing a destination. */
export function copyRepairOriginals(from: string, to: string, sidecars = true): StoreRepairFile[] {
  const files: StoreRepairFile[] = [];
  for (const suffix of sidecars ? REPAIR_SIDECARS : ['']) {
    if (!existsSync(from + suffix)) continue;
    const before = repairFileHash(from + suffix);
    copyFileSync(from + suffix, to + suffix, constants.COPYFILE_EXCL);
    repairFsync(to + suffix);
    if (before !== repairFileHash(to + suffix) || before !== repairFileHash(from + suffix)) {
      // @sync-invariant none:local-only local recovery refuses before publishing a staged store image
      throw new Error(`Store changed while copying ${from + suffix}; repair refused`);
    }
    files.push({
      name: basename(from + suffix),
      sha256: before,
      bytes: statSync(from + suffix).size,
    });
  }
  return files;
}

/**
 * Rebuild a private WAL index; SQLite validates checksums and committed frames on open.
 * @returns The last apparent committed frame, or zero when no commit is present.
 */
export function copyRepairWalView(from: string, to: string): number {
  const path = `${from}-wal`;
  if (!existsSync(path) || statSync(path).size < 32) return 0;
  const bytes = statSync(path).size;
  const fd = openSync(path, 'r');
  let committed = 0;
  try {
    const header = Buffer.alloc(32);
    readSync(fd, header, 0, header.length, 0);
    const pageSize = header.readUInt32BE(8);
    if (
      (header.readUInt32BE(0) & 0xfffffffe) !== 0x377f0682 ||
      pageSize < 512 ||
      pageSize > 65536 ||
      (pageSize & (pageSize - 1)) !== 0
    )
      return 0;
    const frame = Buffer.alloc(24);
    for (let offset = 32; offset + 24 + pageSize <= bytes; offset += 24 + pageSize) {
      readSync(fd, frame, 0, frame.length, offset);
      if (!frame.subarray(8, 16).equals(header.subarray(16, 24))) break;
      if (frame.readUInt32BE(4) > 0) committed = (offset - 32) / (24 + pageSize) + 1;
    }
  } finally {
    closeSync(fd);
  }
  if (!committed) return 0;
  copyRepairOriginals(from, to);
  rmSync(`${to}-shm`, { force: true });
  return committed;
}

/** Why {@link storeEmptied} calls a store damaged. */
export const STORE_EMPTIED_DETAIL = 'the store file is empty (0 bytes) but was in use before';

/**
 * Whether an existing store lost all its bytes. SQLite would open it as a new store. A first
 * open cut short leaves the same file, so this needs evidence of earlier use: a WAL with
 * content (SQLite writes page 1 before it creates one, and deletes it on opening such a pair,
 * also under a process that is still writing to it), a backup or quarantine, this device's heartbeat stamp (written only after a write to the global store,
 * `nexus/devices.ts`), or the project's path in the global registry.
 */
export function storeEmptied(target: string): boolean {
  const size = (file: string): number => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (!existsSync(target) || size(target) > 0) return false;
  // A store being created fills its main file before its WAL, so look at the main file again.
  if (size(`${target}-wal`) > 0) return existsSync(target) && size(target) === 0;
  const home = dirname(target);
  const global = resolveDualScopeDbPath('global');
  return (
    collectStoreSnapshotCandidates(target).length > 0 ||
    existsSync(join(home, 'quarantine')) ||
    (target === global
      ? existsSync(join(home, 'device-heartbeat.stamp'))
      : isRegisteredProjectPath(global, dirname(home)))
  );
}

/**
 * A diagnostic copy needs one stable view across all files. Never open a live
 * writer or reuse a partial copy. Repair still requires byte-verified originals.
 */
function copyDoctorView(target: string, file: string): void {
  const deadline = Date.now() + 2_000;
  // SQLite updates the mapped WAL index without necessarily changing its mtime.
  const sidecar = (path: string): string => (existsSync(path) ? repairFileHash(path) : '');
  for (let attempt = 0; attempt < 16; attempt++) {
    try {
      const before = storeSnapshotIdentity(target);
      const shm = sidecar(`${target}-shm`);
      const journal = sidecar(`${target}-journal`);
      for (const suffix of REPAIR_SIDECARS) {
        if (suffix && !existsSync(target + suffix)) continue;
        copyFileSync(
          target + suffix,
          file + suffix,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
        // A read-only store gives a read-only copy, whose WAL SQLite cannot open (T16481).
        chmodSync(file + suffix, 0o600);
      }
      if (
        shm === sidecar(`${file}-shm`) &&
        shm === sidecar(`${target}-shm`) &&
        journal === sidecar(`${file}-journal`) &&
        journal === sidecar(`${target}-journal`) &&
        before.duplicateKey === storeSnapshotIdentity(file).duplicateKey &&
        before.cacheKey === storeSnapshotIdentity(target).cacheKey
      )
        return;
    } catch (error) {
      // A checkpoint or last close can remove a sidecar between stat and copy.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    if (Date.now() >= deadline) break;
    for (const suffix of REPAIR_SIDECARS) rmSync(file + suffix, { force: true });
  }
  // @sync-invariant none:local-only the diagnostic could not establish a stable view
  throw new CleoError(
    ExitCode.CONCURRENT_MODIFICATION,
    `Could not capture a stable copy of ${target}. A large store can take longer to copy between writes.`,
    {
      codeName: 'E_CONCURRENT_MODIFICATION',
      fix: 'Retry cleo doctor after the current writes finish.',
    },
  );
}

/** Inspect a disposable live view and every distinct retained snapshot, opened read-only. */
export function inspectStoreIntegrity(
  target: string,
  fromSnapshot?: string,
): StoreIntegrityInspection {
  return inspectStoreCopy(target, fromSnapshot, copyRepairOriginals);
}

function inspectStoreCopy(
  target: string,
  fromSnapshot: string | undefined,
  copy: (target: string, file: string) => void,
): StoreIntegrityInspection {
  if (!existsSync(target)) return { healthy: true, detail: 'absent' };
  if (storeEmptied(target)) return { healthy: false, detail: STORE_EMPTIED_DETAIL };
  const scratch = allocateScratch({ owner: 'store/open-cleo-db', purpose: 'integrity-probe' });
  try {
    const file = join(scratch, 'store.db');
    copy(target, file);
    const snap = openCleoDbSnapshot(file, { applyPragmas: false, loadSqliteVec: true });
    try {
      const result = snap.db.prepare('PRAGMA integrity_check').all();
      if (result.length !== 1 || result[0]?.integrity_check !== 'ok')
        return { healthy: false, detail: JSON.stringify(result) };
      const freshness: StoreFreshnessFinding[] = [];
      const liveGeneration = readStoreGeneration(snap.db);
      const restoreIntent = inspectStoreRestoreIntent(target);
      const walView = join(scratch, 'wal-view.db');
      const committedFrames = copyRepairWalView(file, walView);
      if (committedFrames > 0) {
        const wal = openCleoDbSnapshot(walView, {
          readOnly: false,
          applyPragmas: false,
          loadSqliteVec: true,
        });
        try {
          const checkpoint = wal.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
          if (Number(checkpoint?.log) < committedFrames)
            freshness.push({
              source: `${target}-wal`,
              kind: 'wal',
              unreadable: true,
              evidence: [
                `${committedFrames} apparent committed WAL frames, but SQLite accepted ${Math.max(0, Number(checkpoint?.log))} (${JSON.stringify(checkpoint)}); original bytes require quarantine`,
              ],
            });
          const checks = wal.db.prepare('PRAGMA integrity_check').all();
          if (checks.length === 1 && checks[0]?.integrity_check === 'ok') {
            const finding = compareStoreFreshness(snap.db, wal.db, `${target}-wal`, 'wal');
            if (finding) freshness.push(finding);
          }
        } finally {
          wal.close();
        }
      }
      const snapshots = collectStoreSnapshotCandidates(target).filter(
        (s) => s.path !== fromSnapshot,
      );
      if (fromSnapshot && existsSync(fromSnapshot) && statSync(fromSnapshot).isFile())
        snapshots.unshift({
          path: fromSnapshot,
          timestampMs: statSync(fromSnapshot).mtimeMs,
          source: 'system-snapshot',
        });
      const validated: typeof snapshots = [];
      const identities = new Map<string, string>();
      const generations = new Map<string, StoreGeneration>();
      const groups = new Map<string, string[]>();
      for (const candidate of snapshots) {
        let backup: CleoDbSnapshotHandle | undefined;
        try {
          if (candidate.path !== fromSnapshot && storeSnapshotIgnored(target, candidate.path)) {
            freshness.push({
              kind: 'snapshot',
              source: candidate.path,
              authoritative: false,
              evidence: [
                `Retained backup excluded by deliberate restore of ${restoreIntent?.snapshot} at ${restoreIntent?.restoredAt}`,
              ],
            });
            continue;
          }
          const identity = storeSnapshotIdentity(candidate.path);
          const group = groups.get(identity.duplicateKey) ?? [];
          if (group.length > 0) {
            const hash = storeSnapshotHash(candidate.path);
            if (group.some((file) => storeSnapshotHash(file) === hash)) continue;
          }
          backup = openCleoDbSnapshot(candidate.path, { applyPragmas: false, loadSqliteVec: true });
          const hasTasks = (db: DatabaseSync): boolean =>
            db
              .prepare("SELECT 1 FROM main.sqlite_schema WHERE name='tasks_tasks' AND type='table'")
              .get() !== undefined;
          if (hasTasks(snap.db) !== hasTasks(backup.db)) continue;
          if (
            !hasTasks(snap.db) &&
            !backup.db
              .prepare(
                "SELECT 1 FROM main.sqlite_schema WHERE name='nexus_project_registry' AND type='table'",
              )
              .get()
          )
            continue;
          const generation = readStoreGeneration(backup.db);
          if (!liveGeneration || !generation || liveGeneration.history.includes(generation.current))
            continue;
          if (!validStoreRecoverySnapshot(backup.db, candidate.path)) continue;
          validated.push(candidate);
          generations.set(candidate.path, generation);
          identities.set(candidate.path, identity.cacheKey);
          group.push(candidate.path);
          groups.set(identity.duplicateKey, group);
        } catch {
          /* Unreadable snapshots never establish recovery authority. */
        } finally {
          backup?.close();
        }
      }
      const heads = validated.filter((candidate) => {
        const generation = generations.get(candidate.path);
        return (
          generation &&
          !validated.some((other) => {
            const next = generations.get(other.path);
            return (
              next &&
              next.current !== generation.current &&
              next.history.includes(generation.current) &&
              !generation.history.includes(next.current)
            );
          })
        );
      });
      for (const candidate of heads) {
        if (storeSnapshotIdentity(candidate.path).cacheKey !== identities.get(candidate.path)) {
          // @sync-invariant none:local-only recovery authority requires stable retained images
          throw new Error(`Snapshot changed during inspection: ${candidate.path}`);
        }
        const backup = openCleoDbSnapshot(candidate.path, {
          applyPragmas: false,
          loadSqliteVec: true,
        });
        try {
          const generation = readStoreGeneration(backup.db);
          if (!liveGeneration || !generation) continue;
          const ancestry = `Generation ${generation.current} is absent from live ancestry (head ${liveGeneration.current})`;
          const finding = compareStoreFreshness(snap.db, backup.db, candidate.path, 'snapshot');
          freshness.push(
            finding
              ? { ...finding, evidence: [ancestry, ...finding.evidence] }
              : { source: candidate.path, kind: 'snapshot', divergent: true, evidence: [ancestry] },
          );
        } finally {
          backup.close();
        }
      }
      return freshness.length
        ? {
            healthy: !freshness.some((f) => f.authoritative !== false),
            detail: freshness
              .map(
                (f) =>
                  `${f.authoritative === false ? 'Backup retained after deliberate restore' : f.kind === 'wal' ? 'Unapplied WAL' : 'Store older than its own backup'}: ${f.source}; ${f.evidence.join('; ')}${f.divergent ? '; divergent histories: retain live-only rows and report conflicts' : ''}`,
              )
              .join('\n'),
            freshness,
          }
        : { healthy: true, detail: JSON.stringify(result) };
    } finally {
      snap.close();
    }
  } catch (error) {
    if (error instanceof CleoError && error.code === ExitCode.CONCURRENT_MODIFICATION) throw error;
    return { healthy: false, detail: error instanceof Error ? error.message : String(error) };
  } finally {
    releaseScratch(scratch);
  }
}

/** Shared restore evidence remains available at the DB chokepoint. */
export { inspectStoreRestoreIntent, repairFileHash } from './restore-marker.js';
