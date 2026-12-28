/**
 * Dual-scope SQLite DB open chokepoint for the SG-DB-SUBSTRATE-V2 consolidated schema.
 *
 * ## Overview (D1″ lifecycle split · T11246/E3 + T11247/E4)
 *
 * The owner-ratified D1″ decision (2026-05-30) collapses the CLEO SQLite fleet
 * into exactly **two `cleo.db` files per machine view**:
 *
 *   - **Project scope** — `<projectRoot>/.cleo/cleo.db`
 *     Contains every project-tier domain: `tasks_*` / `brain_*` (project-local
 *     memory) / `conduit_*` / `docs_*` / `telemetry_*` / lifecycle / provenance /
 *     chain / playbooks / agents (87 tables / 903 columns, T11360 count).
 *
 *   - **Global scope** — `$XDG_DATA_HOME/cleo/cleo.db`
 *     Contains every cross-project domain: `nexus_*` / `skills_*` /
 *     `signaldock_*` / `brain_*` (global cross-project memory)
 *     (49 tables / 555 columns, T11361 count).
 *
 * ## Lifecycle
 *
 * `openDualScopeDb` is the **single chokepoint** for all opens of the
 * consolidated schema. It:
 *   1. Resolves the DB file path from scope + `cwd` (project) or `getCleoHome()`
 *      (global).
 *   2. Opens a `node:sqlite` `DatabaseSync` handle.
 *   3. Applies the canonical pragma set from `specs/sqlite-pragmas.json` via
 *      {@link applyPerfPragmas}.
 *   4. Runs the drizzle-kit migrate step against the scope-appropriate
 *      migrations folder (`drizzle-cleo-project` or `drizzle-cleo-global`).
 *   5. Returns a cached, typed `NodeSQLiteDatabase<TSchema>` handle.
 *      Subsequent calls for the same (scope, cwd) return the cached handle.
 *
 * ## Note on co-existence with legacy openCleoDb
 *
 * During the E3/E4 → E6 exodus transition, `openCleoDb` (the existing
 * 8-role chokepoint) and `openDualScopeDb` (this module) co-exist. `openCleoDb`
 * will be updated by E3 to delegate to this function for the consolidated
 * schema. Until the E6 store rewrite, individual store modules still open their
 * own legacy DBs via `openCleoDb`. The E6 milestone removes the legacy opens.
 *
 * @module
 * @task T11512 (E4-T1)
 * @task T11513 (E4-T2 — idempotent write helpers in this same file)
 * @epic T11247 (E4)
 * @saga T11242 (SG-DB-SUBSTRATE-V2)
 * @adr ADR-068, ADR-069
 * @see packages/core/src/store/schema/cleo-project/index.ts — project schema
 * @see packages/core/src/store/schema/cleo-global/index.ts — global schema
 * @see packages/core/migrations/drizzle-cleo-project — project migrations
 * @see packages/core/migrations/drizzle-cleo-global — global migrations
 */

import { existsSync, mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import { isVaultRemotePath } from '@cleocode/paths';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { CleoError } from '../errors.js';
import { getLogger } from '../logger.js';
import { getCleoHome, resolveCleoDir } from '../paths.js';
import { worktreeScope } from '../project-scope.js';
import { observeOperation } from './background-ops.js';
import { loadNodeSqliteDrizzle } from './drizzle-node-sqlite.js';
import {
  EXODUS_DEFERRED_FIX,
  type ExodusAbortDetail,
  ExodusAbortWriteUnsafeError,
  ExodusGuardFailedError,
  ExodusRunInProgressError,
  exodusRefusalMessage,
  exodusRunActiveElsewhere,
  getRecordedExodusAbort,
} from './exodus/abort-events.js';
import type { ExodusOnOpenPreparation } from './exodus/on-open.js';
import { installExodusWriteGuard, peekExodusWriteGuard } from './exodus/write-guard.js';
import {
  ForeignKeysNotRestoredError,
  lineageAtHead,
  migrateBracketed,
} from './migration-runner.js';
import { snapshotBeforePendingMigrations } from './pre-repair-snapshot.js';
import { assertStoreNotRelocated } from './relocated-store-guard.js';
import {
  resolveConsolidatedJournalSiblings,
  resolveCorePackageMigrationsFolder,
} from './resolve-migrations-folder.js';
import {
  awaitStoreWritable,
  heldStoreDamage,
  isStoreCorruption,
  openUnlessRestoring,
  readStoreDamageNotice,
  restoreMarkerBlocks,
  storeCorruptError,
  storeHeldDamagedError,
  storeSignature,
} from './restore-marker.js';
import {
  AC_UID_GRAVEYARD,
  healRowIdentitySchema,
  missingRowIdentitySchema,
  ROW_IDENTITY,
  registerRowUidFunction,
  rowIdentityFillPending,
  unscopedBrainFtsUpdateTriggers,
  upgradeBrainFtsUpdateTriggers,
} from './row-identity.js';
import { rowUidFillEnabled } from './row-identity-flag.js';
import { prefetchTableColumns, withSchemaSnapshot } from './sqlite-native.js';
import { applyPerfPragmas } from './sqlite-pragmas.js';
import {
  captureOpenPassReadOnly,
  captureRemintsPending,
  syncCaptureOpenPass,
} from './sync/capture.js';
import { anySyncFlagOn, readSyncFlags } from './sync/flags.js';
import { prepareRowIdentityUnderCapture } from './sync/identity-fill.js';
import { syncMigrationHooks } from './sync/migration-hooks.js';
import { auditScrubPending } from './sync/schema.js';
import {
  ensureTriggerSuspendTable,
  hasTriggerSuspendTable,
  verifyOwnedTriggers,
} from './sync/trigger-classes.js';
import { assertWriterVersion } from './sync/writer-version.js';
import {
  explainSchemaWriteDenial,
  installSchemaWriteGuard,
  storeOutsideTestIsolation,
} from './worktree-build-guard.js';
import {
  assertStorePathIsNotWorktreeResident,
  invocationDirectory,
} from './worktree-isolation-guard.js';
import {
  makeWriterLeaseIdentity,
  registerDbIdentity,
  resolveDbIdentity,
  type WriterLeaseIdentity,
  withColdOpenLease,
  withWriterLease,
} from './writer-lease.js';

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * The two canonical scopes for the consolidated dual-scope `cleo.db` substrate.
 *
 * - `'project'` — per-project DB at `<projectRoot>/.cleo/cleo.db`
 * - `'global'` — per-user DB at `$XDG_DATA_HOME/cleo/cleo.db`
 */
export type DualScope = 'project' | 'global';

/** Typed Drizzle handle for the project-scope `cleo.db`. */
export type CleoProjectDb = NodeSQLiteDatabase;

/** Typed Drizzle handle for the global-scope `cleo.db`. */
export type CleoGlobalDb = NodeSQLiteDatabase;

/**
 * Handle returned by {@link openDualScopeDb}.
 *
 * `TScope extends DualScope` narrows `db` to the correct schema type:
 * - `openDualScopeDb('project')` → `DualScopeDbHandle<'project'>` with `db: CleoProjectDb`
 * - `openDualScopeDb('global')` → `DualScopeDbHandle<'global'>` with `db: CleoGlobalDb`
 */
export interface DualScopeDbHandle<TScope extends DualScope = DualScope> {
  /** The Drizzle ORM handle typed against the consolidated schema for `scope`. */
  readonly db: TScope extends 'project' ? CleoProjectDb : CleoGlobalDb;
  /** The scope this handle was opened against. */
  readonly scope: TScope;
  /** Absolute path to the underlying SQLite file. */
  readonly dbPath: string;
  /**
   * Immutable writer-lease identity bound to this exact handle at construction
   * (T12042). The chokepoint write primitives derive scope + dbPath from this
   * identity via {@link resolveDbIdentity} — a caller cannot pair file-A
   * identity with file-B DB. Frozen and normalized.
   */
  readonly identity: WriterLeaseIdentity;
  /**
   * Whether the underlying native `DatabaseSync` connection is still
   * open. Reflects `nativeDb.isOpen` and is `false` after `close()`.
   */
  readonly isOpen: boolean;
  /**
   * Set ONLY when the exodus-on-open data-continuity gate ABORTED the first-open
   * auto-migration for this scope (T11828 · DHQ-059). When present, the handle is
   * live and the consolidated `cleo.db` is internally consistent but EMPTY — the
   * user's real data is still in the legacy fleet, which was kept as the source
   * of truth. A read-only caller may safely ignore this marker; a MUTATING caller
   * MUST treat its write as not-durable-against-source and react (see
   * {@link assertWriteDurable}). `undefined` on every normal (migrated / skipped /
   * fresh-install) open.
   */
  readonly exodusAbort?: ExodusAbortDetail;
  /**
   * Close the underlying native handle and evict this entry from the
   * singleton cache. Safe to call multiple times (idempotent).
   */
  close(): void;
}

/**
 * Obtain the native connection owned by an already-open dual-scope handle.
 *
 * Validates the driver's runtime client instead of casting the schema-typed
 * Drizzle database, whose public type does not expose `$client`.
 *
 * @param handle - Exact cached or dedicated handle whose connection is required.
 * @returns Its native SQLite connection; ownership remains with the handle.
 * @throws When the driver exposes no native SQLite connection.
 * @remarks Dedicated migration handles retain independent connection ownership.
 * @example
 * ```ts
 * const native = getDualScopeNativeDb(handle);
 * native.prepare('SELECT 1').get();
 * ```
 */
export function getDualScopeNativeDb(handle: DualScopeDbHandle): DatabaseSync {
  const db = handle.db;
  if ('$client' in db && db.$client instanceof getDatabaseSyncCtor()) return db.$client;
  throw new Error(`No native SQLite connection for ${handle.scope}::${handle.dbPath}`);
}

/**
 * Options for {@link openDualScopeDbAtPath}.
 *
 * @task T11782 (FIX D — dedicated migrate connection)
 */
export interface OpenDualScopeAtPathOptions {
  /** Prevent a failed retry from recursively repairing the same store. @internal */
  readonly repairOnCorruption?: boolean;
  /** Captured operation lifetime; defaults to the existing async routing scope when present. */
  readonly execution?: OperationExecutionContext;
  /**
   * When `true`, open a DEDICATED, NON-cached connection — a second SQLite
   * handle to the same file, independent of the singleton `_cache`. Used by the
   * exodus migrate engine so its copy + rollback transactions are isolated from
   * the caller's cached handle (and any concurrent task INSERTs sharing it). The
   * returned handle's `close()` closes only the native connection and never
   * mutates the cache; the caller MUST close it to avoid a descriptor leak.
   *
   * @default false
   */
  readonly dedicated?: boolean;
  /**
   * How the physical open treats sync (journal spec §1.5, T13336). `live`
   * runs the capture open pass (triggers match `sync.capture`) and the
   * replica bind (`syncOpenPass`). `off` runs neither: no capture
   * trigger is installed, verified or dropped, and the store is never bound
   * or rebound, so nothing it writes is sealed as a new replica's.
   *
   * Defaults to `off` for a dedicated handle, for any path that is not a
   * canonical store (`<root>/.cleo/cleo.db`, or `<cleoHome>/cleo.db` for the
   * global scope), and for a store outside the test sandbox this process's
   * CLEO home sits in (T15087), and to `live` otherwise. A cached handle keeps
   * the mode of the open that created it.
   */
  readonly syncMode?: StoreSyncMode;
}

/** How a chokepoint open treats sync: see {@link OpenDualScopeAtPathOptions.syncMode}. */
export type StoreSyncMode = 'live' | 'off';

/**
 * Refuse a command while the global store is stopped as damaged (T15933). Many commands
 * tolerate a failed global read, so without this they would report success on part of the data.
 *
 * @param allowHeld - Let a command that shows recovery information go on while another process
 *   holds the damaged store; it then carries `W_DB_DAMAGED`.
 */
export function assertGlobalStoreNotStopped(allowHeld = false): void {
  const path = resolveDualScopeDbPath('global');
  const notice = readStoreDamageNotice(path);
  // @sync-invariant none:local-only a damaged local store refuses commands until it is repaired
  if (notice?.state === 'stopped') throw storeCorruptError(path, new Error(notice.message));
  const held = allowHeld ? undefined : heldStoreDamage(path);
  // @sync-invariant none:local-only a damaged local store refuses commands until it is repaired
  if (held) throw held;
}

/** Stores whose possible-loss notice this process already reported. */
const _lossReported = new Set<string>();

/**
 * Before SQLite touches a store file: refuse one already found damaged, without examining it
 * again; report a repair that may have lost rows; and refuse a store emptied to zero bytes,
 * which SQLite would open as a new one (T15933).
 */
async function assertStoreUsable(path: string): Promise<void> {
  const notice = readStoreDamageNotice(path);
  // @sync-invariant none:local-only corrupt local store opening or recovery was refused
  if (notice?.state === 'stopped') throw storeCorruptError(path, new Error(notice.message));
  const held = heldStoreDamage(path);
  // @sync-invariant none:local-only corrupt local store opening or recovery was refused
  if (held) throw held;
  if (notice && !_lossReported.has(path)) {
    _lossReported.add(path);
    const { pushWarning } = await import('../output.js');
    pushWarning({
      // @sync-invariant none:local-only reports an earlier local repair; no replicated write rejection
      code: 'W_DB_POSSIBLE_LOSS',
      severity: 'warn',
      message: `Recovered with possible loss on ${notice.at}. ${notice.message} Once checked: cleo doctor repair-store --acknowledge-loss`,
      context: { target: path, quarantineDir: notice.quarantineDir },
    });
  }
  if (statSync(path, { throwIfNoEntry: false })?.size !== 0) return;
  const { STORE_EMPTIED_DETAIL, storeEmptied } = await import('./open-cleo-db.js');
  // The text makes this a corruption error, so the ordinary recovery path takes it.
  // @sync-invariant none:local-only an emptied local store goes to recovery; nothing is written
  if (storeEmptied(path)) throw new Error(`file is not a database: ${STORE_EMPTIED_DETAIL}`);
}

/** Retry a corrupt canonical store only after the lossless repair proves exclusive access. */
async function recoverCorruptOpen(
  scope: DualScope,
  path: string,
  cwd: string | undefined,
  options: OpenDualScopeAtPathOptions | undefined,
  cause: Error,
): Promise<DualScopeDbHandle> {
  // @sync-invariant none:local-only corrupt local store opening or recovery was refused
  if (cause instanceof CleoError && cause.codeName === 'E_DB_CORRUPT') throw cause;
  const root = cwd ?? dirname(dirname(path));
  const canonical =
    scope === 'project'
      ? resolveDualScopeDbPath('project', root)
      : resolveDualScopeDbPath('global');
  if (options?.repairOnCorruption === false || path !== canonical)
    // @sync-invariant none:local-only corrupt local store opening or recovery was refused
    throw storeCorruptError(path, cause);
  try {
    const { describeStoreRepair, repairStore } = await import('./repair-store.js');
    const receipt = await repairStore({
      scope,
      projectRoot: root,
      cwd: invocationDirectory(undefined),
      openTime: true,
      onPhase: () => options?.execution?.assertActive(),
    });
    // @sync-invariant none:local-only corrupt local store opening or recovery was refused
    if (!receipt.integrityOK || receipt.status === 'absent') throw storeCorruptError(path, cause);
    const { pushWarning } = await import('../output.js');
    pushWarning({
      // @sync-invariant none:local-only reports the local recovery receipt; no replicated write rejection
      code: 'W_DB_REPAIRED',
      severity: 'warn',
      message:
        receipt.status === 'repaired'
          ? describeStoreRepair(receipt)
          : `${path} is sound again; another process repaired it`,
      context: { receipt },
    });
    const retry = { ...options, repairOnCorruption: false };
    return scope === 'project'
      ? await openDualScopeDbAtPath('project', path, cwd, retry)
      : await openDualScopeDbAtPath('global', path, cwd, retry);
  } catch (error) {
    if (error instanceof CleoError && /E_WT_STORE_REWRITE/.test(error.message)) throw error;
    if (error instanceof CleoError && error.codeName === 'E_STORE_IN_USE') {
      const held = storeHeldDamagedError(path, cause, error);
      const { pushWarning } = await import('../output.js');
      pushWarning({
        // @sync-invariant none:local-only reports local damage; no replicated write rejection
        code: 'W_DB_DAMAGED',
        severity: 'warn',
        message: `${held.message} This answer lacks whatever only that store holds. ${held.fix}`,
        context: { target: path },
      });
      // @sync-invariant none:local-only corrupt local store opening or recovery was refused
      throw held;
    }
    // @sync-invariant none:local-only corrupt local store opening or recovery was refused
    throw storeCorruptError(path, error instanceof Error ? error : cause);
  }
}

/**
 * Whether `normalizedPath` is a canonical store file: the global store at
 * `<cleoHome>/cleo.db`, or a project store at `<root>/.cleo/cleo.db`.
 * Backups, snapshots, scratch copies and staged bundles live elsewhere.
 */
function isCanonicalStorePath(scope: DualScope, normalizedPath: string): boolean {
  if (scope === 'global') return normalizedPath === resolve(resolveDualScopeDbPath('global'));
  return basename(normalizedPath) === 'cleo.db' && basename(dirname(normalizedPath)) === '.cleo';
}

/**
 * The sync mode of a physical open (T13336): the caller's, else `off` for a
 * dedicated handle or a non-canonical path, else `live`.
 *
 * A test process opens any store outside its isolated roots `off`
 * ({@link storeOutsideTestIsolation}, T15087). Its CLEO home holds its own
 * device id, so a live open would read the real store as another device's and
 * rebind it, and the next real open would rebind it back: two new replica ids
 * per test run, and `cleo sync enable push` refused until `cleo project link`.
 * The replica module refuses an explicit bind or rebind there with the same
 * check.
 */
export function resolveStoreSyncMode(
  scope: DualScope,
  dbPath: string,
  options?: Pick<OpenDualScopeAtPathOptions, 'dedicated' | 'syncMode'>,
): StoreSyncMode {
  if (options?.syncMode) return options.syncMode;
  if (options?.dedicated === true) return 'off';
  const store = resolve(dbPath);
  if (!isCanonicalStorePath(scope, store)) return 'off';
  return storeOutsideTestIsolation(store) ? 'off' : 'live';
}

// The refusal error lives with the abort records (exodus/abort-events.ts), a
// light module the CORE error converters can import (T13167).
export { ExodusAbortWriteUnsafeError };

/**
 * Assert that a {@link DualScopeDbHandle} is safe to WRITE through.
 *
 * Call this at the head of a MUTATING code path (insert/update/delete) that holds
 * a dual-scope handle. If the handle carries an {@link DualScopeDbHandle.exodusAbort}
 * marker — i.e. the first-open auto-migration aborted and the consolidated DB is
 * empty with legacy kept as source — this throws {@link ExodusAbortWriteUnsafeError}
 * so the write is rejected with a non-zero signal rather than silently landing in
 * a DB that does not hold the user's data.
 *
 * READ-only callers MUST NOT call this — they are expected to operate on the
 * empty-but-consistent consolidated DB without error, exactly as before T11828.
 *
 * @param handle - The handle returned by {@link openDualScopeDb}.
 * @throws {ExodusAbortWriteUnsafeError} When `handle.exodusAbort` is set.
 *
 * @example
 * ```ts
 * const h = await openDualScopeDb('project', cwd);
 * assertWriteDurable(h);            // throws if a prior exodus-on-open aborted
 * await h.db.insert(table).values(row);
 * ```
 *
 * @task T11828 (DHQ-059)
 * @epic T11833
 * @saga T11242
 * @public
 */
export function assertWriteDurable(handle: DualScopeDbHandle): void {
  if (handle.exodusAbort) {
    throw new ExodusAbortWriteUnsafeError(handle.exodusAbort);
  }
}

/**
 * Throw {@link ExodusAbortWriteUnsafeError} when the store behind `db` cannot be
 * written durably: its exodus-on-open migration is deferred (an active guard on
 * this connection) or aborted (a recorded abort for this store's path).
 *
 * Used by the consolidated-schema MUTATION primitives ({@link insertIdempotent} /
 * {@link upsertIdempotent}) which do not receive the originating
 * {@link DualScopeDbHandle}. T13158: matched to the store being written, so a
 * deferral or abort on one store never refuses another. When the store cannot
 * be identified, any recorded abort refuses (the T11828 behaviour). Read paths
 * never call these primitives, so the guard is write-only.
 *
 * @param db - The drizzle handle about to be written.
 * @throws {ExodusAbortWriteUnsafeError} When that store cannot be written durably.
 * @internal
 * @task T11828
 * @task T13158
 */
// biome-ignore lint/suspicious/noExplicitAny: accepts both project and global schema handles
async function assertNoExodusRefusal(db: NodeSQLiteDatabase<any>): Promise<void> {
  const native = '$client' in db && db.$client instanceof getDatabaseSyncCtor() ? db.$client : null;
  const path = native?.location() ?? null;
  if (native === null || path === null) {
    const detail = getRecordedExodusAbort();
    // @sync-invariant none:local-only this store's own legacy migration aborted or is pending; never replicated
    if (detail) throw new ExodusAbortWriteUnsafeError(detail);
    return;
  }
  await assertExodusWriteSafe(native);
  for (const scope of ['project', 'global'] as const) {
    const detail = getRecordedExodusAbort(scope);
    if (detail && detail.kind !== 'deferred' && resolve(detail.dbPath) === resolve(path)) {
      // @sync-invariant none:local-only this store's own legacy migration aborted; never replicated
      throw new ExodusAbortWriteUnsafeError(detail);
    }
  }
}

// ── Deferred exodus-on-open (T13158) ─────────────────────────────────────────

/**
 * Refuse a write through `nativeDb` while that store still owes its legacy
 * migration: exodus-on-open was deferred or aborted while legacy rows wait
 * (T13158, T13167).
 *
 * The production write chokepoints call this first (the task accessor's write
 * transaction, session creation, {@link insertIdempotent},
 * {@link upsertIdempotent}), so the caller gets the typed
 * {@link ExodusAbortWriteUnsafeError} and its remedy rather than a wrapped
 * SQLite trigger error. The guard is per connection, so one store's refusal
 * never refuses another. Once the scope's anchor table has rows (the migration
 * or a reconcile ran, in this process or another) the guard lifts and writes
 * proceed. The temp triggers remain the backstop for every other write path.
 * It first waits out another process's genesis or restore marker
 * ({@link awaitStoreWritable}, T12343).
 *
 * @param nativeDb - The connection about to be written.
 * @throws {ExodusAbortWriteUnsafeError} When that store still owes its migration.
 * @example
 * ```ts
 * await assertExodusWriteSafe(nativeDb);
 * ```
 * @task T13158
 * @task T13167
 */
export async function assertExodusWriteSafe(nativeDb: DatabaseSync): Promise<void> {
  // T12343: a sync genesis cut (or a restore) in another process holds the
  // store; wait for it, or refuse with its remedy, instead of failing with
  // SQLITE_BUSY mid-write.
  await awaitStoreWritable(nativeDb.location());
  const { activeExodusWriteGuard } = await import('./exodus/write-guard.js');
  const guard = activeExodusWriteGuard(nativeDb);
  if (guard !== undefined) {
    // @sync-invariant none:local-only this store's own legacy migration is pending or aborted; never replicated
    throw new ExodusAbortWriteUnsafeError(guard.detail);
  }
  // T12785: another process is copying legacy rows into this store.
  const path = nativeDb.location();
  if (path !== null && exodusRunActiveElsewhere(path)) {
    // @sync-invariant none:local-only another local process runs this store's legacy migration or reconcile; never replicated
    throw new ExodusRunInProgressError(path);
  }
}

/** Default bound on how long an open waits for the exodus `db-heavy` slot. */
const EXODUS_ADMISSION_WAIT_MS = 5_000;

/**
 * How long an open waits for `db-heavy` before deferring its exodus migration:
 * `CLEO_EXODUS_ADMISSION_WAIT_MS` (0–60000), else 5 s. Memory pressure defers at
 * once regardless; the wait covers a slot another heavy op holds.
 */
function exodusAdmissionWaitMs(): number {
  const raw = process.env['CLEO_EXODUS_ADMISSION_WAIT_MS'];
  if (raw === undefined || raw.trim() === '') return EXODUS_ADMISSION_WAIT_MS;
  const ms = Number(raw);
  return Number.isInteger(ms) && ms >= 0 && ms <= 60_000 ? ms : EXODUS_ADMISSION_WAIT_MS;
}

/** The anchor table whose first row marks a scope's store as populated. */
function exodusAnchorTable(scope: DualScope): string {
  return scope === 'project' ? 'tasks_tasks' : 'nexus_project_registry';
}

/**
 * Guard a store that owes its legacy migration (T13158, T13167).
 *
 * When this scope's legacy sources hold rows, every INSERT into a table the
 * migration fills is refused on this connection while the anchor table is
 * empty (`E_EXODUS_DEFERRED_WRITE_UNSAFE` or `E_EXODUS_ABORT_WRITE_UNSAFE`,
 * remedy included), and the refusal is recorded. Every handle on the
 * connection reports it as `exodusAbort`. Called before a pending migration's
 * handle is published (`deferred`), and on an `aborted` outcome.
 *
 * @param nativeDb - The handle's native connection.
 * @param scope - The scope.
 * @param dbPath - The consolidated store.
 * @param cwd - Working directory used to resolve the project root.
 * @param kind - `deferred` (not run yet) or `aborted`.
 * @param reason - Why no migration has run, or why it aborted.
 * @returns `true` when a guard was installed (legacy rows wait).
 */
async function guardStrandedStore(
  nativeDb: DatabaseSync,
  scope: DualScope,
  dbPath: string,
  cwd: string | undefined,
  kind: 'aborted' | 'deferred',
  reason: string,
): Promise<boolean> {
  const log = getLogger('dual-scope-db');
  const { pendingExodusTargets } = await import('./exodus/write-guard.js');
  let sources: readonly string[];
  let tables: readonly string[];
  let sentinels: Readonly<Record<string, readonly string[]>> = {};
  try {
    ({ sources, tables, sentinels } = await pendingExodusTargets(scope, cwd));
  } catch (err) {
    // The legacy files could not be read: assume they hold rows and protect the
    // anchor table, whose first row would stop the migration for good.
    log.warn({ err, scope, kind }, 'exodus-on-open: legacy sources could not be assessed');
    sources = ['legacy stores (unreadable)'];
    tables = [exodusAnchorTable(scope)];
  }
  if (sources.length === 0) return false;
  const detail = strandedDetail(scope, dbPath, kind, reason, sources);
  let markerPath: string | null = null;
  try {
    const { exodusMarkerPath } = await import('./exodus/archive.js');
    markerPath = exodusMarkerPath(scope, cwd, dbPath);
  } catch {
    // No marker location: the guard lifts on the anchor alone.
  }
  installExodusWriteGuard(
    nativeDb,
    {
      anchor: exodusAnchorTable(scope),
      tables: [...new Set([...tables, exodusAnchorTable(scope)])],
      sentinels,
      sources,
      markerPath,
      detail,
    },
    exodusRefusalMessage(scope, detail.reason, kind),
  );
  const { emitExodusAbort } = await import('./exodus/abort-events.js');
  emitExodusAbort(detail);
  return true;
}

/**
 * Last-resort guard for a store that owes a migration, used when
 * {@link guardStrandedStore} throws: refuse INSERTs into the scope's anchor
 * table, whose first row would stop the migration for good. A guard that is
 * already installed is kept, since it covers more tables.
 *
 * @param nativeDb - The handle's native connection.
 * @param scope - The scope.
 * @param dbPath - The consolidated store.
 * @param kind - `deferred` (not run yet) or `aborted`.
 * @param reason - Why no migration has run, or why it aborted.
 * @throws {ExodusGuardFailedError} When not even the anchor trigger can be
 *   installed: the open is refused rather than publishing a store any write
 *   (raw SQL included) could strand (T13171).
 */
function guardAnchorOnly(
  nativeDb: DatabaseSync,
  scope: DualScope,
  dbPath: string,
  kind: 'aborted' | 'deferred',
  reason: string,
): void {
  if (peekExodusWriteGuard(nativeDb) !== undefined) return;
  const anchor = exodusAnchorTable(scope);
  const sources = ['stores'];
  const detail = strandedDetail(scope, dbPath, kind, reason, sources);
  try {
    installExodusWriteGuard(
      nativeDb,
      { anchor, tables: [anchor], sources, markerPath: null, detail },
      exodusRefusalMessage(scope, detail.reason, kind),
    );
  } catch (err) {
    getLogger('dual-scope-db').error(
      { err, scope },
      'exodus-on-open: the store could not be guarded before its migration; refusing the open',
    );
    // @sync-invariant none:local-only this store's own legacy migration could not be guarded; never replicated
    throw new ExodusGuardFailedError(scope, err);
  }
}

/** The refusal detail for a store that owes the migration of `sources`. */
function strandedDetail(
  scope: DualScope,
  dbPath: string,
  kind: 'aborted' | 'deferred',
  reason: string,
  sources: readonly string[],
): ExodusAbortDetail {
  return {
    scope,
    dbPath,
    reason: `${reason}; legacy ${sources.join(', ')} still hold rows`,
    at: Date.now(),
    kind,
  };
}

/**
 * Record why a guarded store's migration was deferred this open (T13158):
 * the refusal detail takes the governor's reason, the deferral is logged with
 * it, and readers get a `W_EXODUS_DEFERRED` warning.
 *
 * @param nativeDb - The guarded connection.
 * @param scope - The deferred scope.
 * @param dbPath - The consolidated store.
 * @param deferral - The governor's reason for deferring.
 */
async function announceDeferredExodus(
  nativeDb: DatabaseSync,
  scope: DualScope,
  dbPath: string,
  deferral: string,
): Promise<void> {
  const log = getLogger('dual-scope-db');
  const { activeExodusWriteGuard } = await import('./exodus/write-guard.js');
  const guard = activeExodusWriteGuard(nativeDb);
  if (guard === undefined) return;
  const detail = strandedDetail(scope, dbPath, 'deferred', deferral, guard.sources);
  guard.detail = detail;
  const { emitExodusAbort } = await import('./exodus/abort-events.js');
  emitExodusAbort(detail);
  log.warn(
    { scope, dbPath, reason: deferral, sources: guard.sources, guardedTables: guard.tables.length },
    'exodus-on-open deferred: the store is empty while legacy rows wait; writes to the ' +
      'tables the migration fills are refused until it runs (T13158)',
  );
  try {
    const { pushWarning } = await import('../output.js');
    pushWarning({
      // @sync-invariant none:local-only a read warning about this store's pending legacy migration
      code: 'W_EXODUS_DEFERRED',
      message:
        `The ${scope} store has not been migrated from the legacy stores yet (${deferral}), so ` +
        `results omit the data in ${guard.sources.join(', ')}. Writes are refused until it ` +
        `runs. ${EXODUS_DEFERRED_FIX}`,
    });
  } catch {
    // A warning must never fail the open.
  }
}

// ── Internal singleton state ─────────────────────────────────────────────────

/** Cache key = `${scope}::${dbPath}` */
type CacheKey = string;

interface CacheEntry {
  execution?: OperationExecutionContext;
  handle: DualScopeDbHandle | null;
  nativeDb: DatabaseSync | null;
  initPromise: Promise<DualScopeDbHandle> | null;
  /** {@link fileIdentity} of the file `nativeDb` opened. */
  file?: string;
}

const _cache = new Map<CacheKey, CacheEntry>();

/**
 * Build the singleton cache key for a given scope + resolved DB path.
 * Uses `::` as a separator that cannot appear in POSIX paths.
 */
function cacheKey(scope: DualScope, dbPath: string): CacheKey {
  return `${scope}::${dbPath}`;
}

// ── Path resolution ──────────────────────────────────────────────────────────

/**
 * Refuse a cloud vault placeholder as a project directory (T13006, T13021):
 * it names a project that lives on another machine, so resolving it (raw, or
 * already resolved against a working directory) would open or create a store
 * under the caller's directory.
 *
 * @param cwd - A project directory, as given or resolved.
 * @throws {CleoError} `NOT_FOUND` for a placeholder.
 */
export function assertNotVaultRemotePath(cwd: string | undefined): void {
  if (!isVaultRemotePath(cwd)) return;
  // @sync-invariant none:local-only a placeholder path names no location on this machine; it gates a local store open, never a synced write
  throw new CleoError(
    ExitCode.NOT_FOUND,
    `'${cwd}' is a cloud vault placeholder for a project that lives on another machine, not a path; it has no store here`,
    {
      fix: 'restore the project onto this machine with `cleo cloud restore --project <id> --into <dir>`',
    },
  );
}

/**
 * Resolve the absolute path to the dual-scope `cleo.db` for the given scope.
 *
 * - `project`: `resolveCleoDir(cwd)` + `'cleo.db'` (falls under `<root>/.cleo/`); a cloud
 *   vault placeholder `cwd` (a project on another machine) is refused with `E_NOT_FOUND`
 * - `global`: `getCleoHome()` + `'cleo.db'` (falls under XDG data home `/cleo/`).
 * @param scope - Project or global storage ownership.
 * @param cwd - Explicit project root when resolving project storage.
 * @param capturedGlobalHome - Previously captured global home, independent of later environment changes.
 * @returns Canonical consolidated store path.
 * @throws {CleoError} `NOT_FOUND` when `cwd` is a cloud vault placeholder (T13006).
 * @remarks Omitting the captured home preserves ambient global routing. A project
 * resolution never uses the global home override. Capture ownership before awaiting.
 * @example
 * ```ts
 * const path = resolveDualScopeDbPath('global', undefined, capturedHome);
 * ```
 */
export function resolveDualScopeDbPath(
  scope: DualScope,
  cwd?: string,
  capturedGlobalHome?: string,
): string {
  if (scope === 'project') {
    assertNotVaultRemotePath(cwd);
    return join(resolveCleoDir(cwd), 'cleo.db');
  }
  return join(capturedGlobalHome ?? getCleoHome(), 'cleo.db');
}

// ── Migration folder resolution ──────────────────────────────────────────────

/**
 * Return the migrations folder name for the given scope.
 * The folder lives under `@cleocode/core/migrations/<name>`.
 */
function migrationsSetName(scope: DualScope): string {
  return scope === 'project' ? 'drizzle-cleo-project' : 'drizzle-cleo-global';
}

// ── Lazy native loading ──────────────────────────────────────────────────────

// drizzle's node-sqlite driver loads lazily through ./drizzle-node-sqlite.ts
// (T11280, T13126). DatabaseSync is lazy too, to avoid an eager node:sqlite pull.
const _require = createRequire(import.meta.url);
type DatabaseSyncCtor = new (
  path: string,
  options?: { readOnly?: boolean; allowExtension?: boolean },
) => DatabaseSync;

let _DatabaseSyncCtor: DatabaseSyncCtor | null = null;

function getDatabaseSyncCtor(): DatabaseSyncCtor {
  if (_DatabaseSyncCtor === null) {
    const mod = _require('node:sqlite') as { DatabaseSync: DatabaseSyncCtor };
    _DatabaseSyncCtor = mod.DatabaseSync;
  }
  return _DatabaseSyncCtor;
}

// ── Extension-loading capability fallback (T15378) ───────────────────────────

/** Set once this process's SQLite library refused extension loading at open. */
let _extensionLoadingUnsupported = false;

/**
 * Open a chokepoint connection only while no restore is replacing the file
 * (T13258), then apply its pragmas and install the schema-write guard (T12687)
 * on it, whichever handle the open produced. Only the constructor calls run
 * inside {@link openUnlessRestoring}, so no pragma (`journal_mode=WAL` creates
 * the `-wal`/`-shm` sidecars) and no schema read runs before its re-check. It
 * asks for extension loading (the brain domain loads `sqlite-vec` on the
 * shared handle, T11522), unless this process's SQLite library is built with
 * `SQLITE_OMIT_LOAD_EXTENSION` (Bun's system SQLite on macOS). That refusal
 * reopens the file plain, once, and is remembered, so every later open is plain
 * and the brain reports vector search unavailable. Any other construction error
 * (a corrupt or unreadable file) is rethrown unchanged. A pragma or guard
 * failure closes the handle (ignoring a close error) and rethrows the failure.
 */
function constructNativeDb(path: string): DatabaseSync {
  const DatabaseSyncCtor = getDatabaseSyncCtor();
  // Then T11829 bounds per-connection memory and T12687 denies a foreign store's DDL.
  const nativeDb = openUnlessRestoring(path, () => {
    if (!_extensionLoadingUnsupported) {
      try {
        return new DatabaseSyncCtor(path, { allowExtension: true });
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes('SQLITE_OMIT_LOAD_EXTENSION'))
          throw err;
        _extensionLoadingUnsupported = true;
      }
    }
    return new DatabaseSyncCtor(path);
  });
  try {
    applyPerfPragmas(nativeDb, memoryBoundedPragmaOverrides());
    installSchemaWriteGuard(nativeDb);
  } catch (err) {
    try {
      nativeDb.close();
    } catch {
      // The pragma or guard failure is the error to report.
    }
    throw err;
  }
  return nativeDb;
}

/**
 * Whether this process's SQLite library refused extension loading at an open
 * (T15378), so the brain's vector layer (sqlite-vec) is unavailable for every
 * store this process opens.
 *
 * @returns True once an open fell back to a plain handle.
 */
export function sqliteExtensionLoadingUnsupported(): boolean {
  return _extensionLoadingUnsupported;
}

/**
 * Test seam (T15378): replace the `node:sqlite` constructor, or pass
 * `undefined` to restore it; either way the remembered extension refusal is
 * cleared.
 *
 * @param ctor - The constructor to use, or `undefined` for `node:sqlite`'s.
 * @internal
 */
export function _setDatabaseSyncCtorForTest(ctor: DatabaseSyncCtor | undefined): void {
  _DatabaseSyncCtor = ctor ?? null;
  _extensionLoadingUnsupported = false;
}

// ── Existence table for migration reconciliation ──────────────────────────────

/**
 * The "existence table" used by {@link reconcileJournal} to detect whether
 * migrations have been run before.
 *
 * For the project scope the first domain is `tasks_tasks`; for global it
 * is `nexus_project_registry`. These are the canonical first tables in each
 * scope's migration.
 */
function existenceTable(scope: DualScope): string {
  return scope === 'project' ? 'tasks_tasks' : 'nexus_project_registry';
}

// ── Per-connection memory bounding (T11829) ────────────────────────────────────

/**
 * Per-open pragma overrides that bound a connection's memory footprint for
 * one-shot CLI invocations and short-lived daemon-tick opens (T11829).
 *
 * The canonical SSoT pragmas reserve `cache_size=-64000` (64 MB page cache) +
 * `mmap_size=268435456` (256 MB mmap window) + `temp_store=MEMORY` per connection
 * ≈ 320-550 MB of address space PER PROCESS. With many concurrent uncapped
 * processes (queued `cleo` opens + a respawning daemon + parallel agents), that sum
 * blows past host RAM and the OOM-killer fires. A one-shot `cleo` command opens,
 * does a small read/write, and exits — it gains nothing from a 256 MB mmap window
 * or a 64 MB cache, so we shrink BOTH for these short-lived opens:
 *
 *   - `mmap_size = 0`   — disable the memory-mapped read window entirely.
 *   - `cache_size = -8000` (8 MB) — a modest page cache, plenty for CLI queries.
 *
 * The SSoT default in `specs/sqlite-pragmas.json` is UNCHANGED (the long-lived
 * daemon may legitimately want the larger cache/mmap for its working set). This is
 * a per-OPEN override only. Neither `cache_size` nor `mmap_size` is in the
 * `cleo doctor` pragma-drift list (`pragma-ssot.ts#driftPragmas` checks only
 * journal_mode/busy_timeout/foreign_keys/synchronous/page_size/application_id), so
 * shrinking them here does NOT trip the drift gate.
 *
 * The daemon (`CLEO_SENTIENT_DAEMON=1`) keeps the full SSoT footprint — it is a
 * single long-lived process whose working set benefits from the larger cache.
 *
 * @returns Pragma overrides to pass to {@link applyPerfPragmas}, or `{}` for the
 *   daemon (full SSoT footprint).
 */
function memoryBoundedPragmaOverrides(): { mmapSizeBytes?: number; cacheSizeKb?: number } {
  // The long-lived sentient daemon keeps the full SSoT footprint.
  if (process.env.CLEO_SENTIENT_DAEMON === '1') return {};
  // Allow an explicit opt-out for any caller that wants the full footprint.
  if (process.env.CLEO_DB_FULL_MEM === '1') return {};
  return { mmapSizeBytes: 0, cacheSizeKb: 8000 };
}

// ── Core open logic ──────────────────────────────────────────────────────────

/**
 * Open (or re-use) the consolidated dual-scope `cleo.db` for the given scope.
 *
 * @param scope - `'project'` for the per-project DB; `'global'` for the
 *   per-user cross-project DB.
 * @param cwd - Optional working directory used to resolve the project root for
 *   the `'project'` scope. Ignored for `'global'`.
 * @param options - Optional dedicated handle and captured operation lifetime.
 * @throws Error if the operation expires or a nested call replaces its captured context.
 * @remarks Cancellation guards asynchronous continuations and publication, but cannot
 * preempt synchronous SQLite work. A cancelled initializer never closes a published
 * handle which another caller may already use.
 * @returns A typed {@link DualScopeDbHandle} wrapping the Drizzle ORM instance
 *   bound to the consolidated schema for the requested scope. The handle is
 *   cached per (scope, dbPath) — subsequent calls return the same instance.
 *
 * @example
 * ```ts
 * const proj = await openDualScopeDb('project', process.cwd());
 * const global = await openDualScopeDb('global');
 * ```
 *
 * @task T11512
 * @epic T11247 (E4)
 * @saga T11242
 */
export async function openDualScopeDb(
  scope: 'project',
  cwd?: string,
  options?: OpenDualScopeAtPathOptions,
): Promise<DualScopeDbHandle<'project'>>;
export async function openDualScopeDb(
  scope: 'global',
  cwd?: string,
  options?: OpenDualScopeAtPathOptions,
): Promise<DualScopeDbHandle<'global'>>;
export async function openDualScopeDb(
  scope: DualScope,
  cwd?: string,
  options?: OpenDualScopeAtPathOptions,
): Promise<DualScopeDbHandle> {
  const inherited = worktreeScope.getStore()?.execution;
  if (inherited && options?.execution && inherited !== options.execution) {
    throw new Error('Nested database opening cannot replace its captured execution context');
  }
  const execution = options?.execution ?? inherited;
  execution?.assertActive();
  const open = () => {
    const dbPath = resolveDualScopeDbPath(scope, cwd);
    // Dispatch on the scope literal so the overloaded path-aware opener resolves to
    // the correct typed return; the union `scope` cannot satisfy either literal
    // overload directly. The `cwd` is forwarded so the exodus-on-open hook
    // (E6 · T11553) can build a correct legacy-source plan for THIS canonical
    // open. The explicit-path form (test fixtures / legacy-path domains) never
    // receives a `cwd` and therefore never auto-migrates.
    return scope === 'project'
      ? openDualScopeDbAtPath('project', dbPath, cwd, options)
      : openDualScopeDbAtPath('global', dbPath, cwd, options);
  };
  return execution
    ? worktreeScope.run(
        {
          worktreeRoot: execution.identity.projectRoot,
          projectHash: execution.identity.projectId,
          execution,
        },
        open,
      )
    : open();
}

/**
 * Assert a chokepoint handle has `foreign_keys = 1`, at open, after the
 * schema pass; never per transaction (NEW-6, T12786). Every chokepoint
 * handle is ON: `applyPerfPragmas` sets it outside vitest, and `node:sqlite`
 * opens with foreign keys enabled when the pragma is skipped (vitest), so a
 * test runs on the same mode production does.
 *
 * @throws {ForeignKeysNotRestoredError} `E_STORE_FK_OFF` when it is off.
 */
export function assertHandleForeignKeys(nativeDb: DatabaseSync): void {
  const expected = 1;
  const actual = Number(
    (nativeDb.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys,
  );
  // @sync-invariant none:local-only store-open FK mode assert on this handle; no synced row is written
  if (actual !== expected) throw new ForeignKeysNotRestoredError(expected, actual);
}

/**
 * The cold-open schema pass of a consolidated store, under the cold-open
 * lease (journal spec §2.3a, §3.5 Rule 4; T12796, T12809, T12819):
 *
 * 1. **Step 0 (both scopes):** `cleo_trigger_suspend` exists and is empty,
 *    BEFORE migrations. The owned guard and side-effect triggers (project) and
 *    every capture trigger (both scopes) read it, so a store without it cannot
 *    write a captured table, and any `ALTER … RENAME` fails (T13398).
 * 2. `reconcileJournal` and every pending migration, one bracket per file,
 *    with the journal drizzle's `migrateSync` would write
 *    ({@link migrateBracketed}).
 * 3. **Identity heal (T12878):** missing row-identity DDL is recreated, before
 *    any trigger is verified or capture installed.
 * 4. **Owned triggers (project):** each owned trigger's live text is
 *    compared with its owned DDL and repaired when it is missing or differs
 *    (an older build, or a table rebuild, can leave one without its clause).
 */
async function migrateScopeSchema(
  scope: DualScope,
  nativeDb: DatabaseSync,
  // biome-ignore lint/suspicious/noExplicitAny: dual-scope handle is untyped at construction
  db: NodeSQLiteDatabase<any>,
  migrationsFolder: string,
  log: ReturnType<typeof getLogger>,
  sync: { readonly mode: StoreSyncMode; readonly dbPath: string },
  execution?: OperationExecutionContext,
): Promise<void> {
  execution?.assertActive();
  // S2 ruling (c): before any write, refuse a store that requires a newer
  // writer (sync capture on under a newer build).
  assertWriterVersion(nativeDb);
  // Both scopes (T13398): global capture triggers read the table too.
  const step0 = ensureTriggerSuspendTable(nativeDb);
  if (step0.created && scope === 'project')
    log.warn({ scope }, 'cleo_trigger_suspend was missing; recreated before migrations (T12819)');
  if (step0.cleared > 0) {
    log.error(
      { scope, rows: step0.cleared },
      'cleo_trigger_suspend held committed suspension rows; cleared (T12819)',
    );
  }
  execution?.assertActive();
  migrateBracketed(
    db,
    nativeDb,
    migrationsFolder,
    existenceTable(scope),
    `dual-scope-db[${scope}]`,
    resolveConsolidatedJournalSiblings(migrationsSetName(scope)),
    scope === 'project'
      ? {
          ...syncMigrationHooks(nativeDb, scope),
          // T14268: a project store is snapshotted before its first pending
          // migration, inside this cold-open lease (one snapshot per upgrade).
          beforePendingMigrations: (d, pending) => {
            const outcome = snapshotBeforePendingMigrations(d, sync.dbPath, pending);
            if (outcome.kind === 'snapshot') {
              log.info(
                { scope, snapshot: outcome.path },
                'pre-migration snapshot written (T14268)',
              );
            }
          },
        }
      : syncMigrationHooks(nativeDb, scope),
  );
  // NEW-6: the handle leaves the schema pass in its configured FK mode.
  assertHandleForeignKeys(nativeDb);
  execution?.assertActive();
  // T12878 heal, inside the schema pass (journal S2 order: runner -> heal ->
  // owned triggers -> capture). DDL only: identity tables, the graveyard
  // trigger, early-table and uid columns, indexes. Healing here, before the
  // capture triggers are installed, keeps the heal (and its receipt) out of
  // the change journal and lets verifyOwnedTriggers see the healed shape.
  // The chokepoint writers (the heal receipt) load lazily and only when there
  // is work (see identityWorkOnOpen): a static import closes the store import
  // cycle through sqlite.js, and loading them on every open re-entered it.
  if (identityWorkOnOpen(nativeDb, scope)) {
    await import('./sqlite-data-accessor.js');
    healRowIdentitySchema(nativeDb, scope);
  }
  // T12894: the identity fill UPDATEs brain rows; an unscoped brain FTS update
  // trigger would replay a delete the index never held and corrupt it. Scope
  // any older trigger to its indexed columns before the fill runs.
  const ftsRewritten = upgradeBrainFtsUpdateTriggers(nativeDb);
  if (ftsRewritten.length > 0) {
    log.info({ scope, triggers: ftsRewritten }, 'brain FTS update triggers scoped (T12894)');
  }
  execution?.assertActive();
  if (scope === 'project') {
    const findings = verifyOwnedTriggers(nativeDb, { repair: true });
    if (findings.length > 0) {
      log.warn({ scope, findings }, 'owned triggers repaired from their owned DDL (T12819)');
    }
  }
  // §1.5 (T13336): a non-canonical open (dedicated, backup, scratch copy)
  // never installs, verifies or drops capture triggers, and never binds.
  if (sync.mode === 'off') return;
  // T12343 (S2): capture triggers match the persisted sync.capture flag;
  // with the flag off and no trigger present this only reads.
  const capture = syncCaptureOpenPass(nativeDb, scope);
  if (
    capture.capture === 'on' &&
    capture.report.installed.length + capture.report.replaced.length > 0
  ) {
    log.info({ scope, report: capture.report }, 'capture triggers installed (T12343)');
  } else if (capture.capture === 'off' && capture.dropped.length > 0) {
    log.info(
      { scope, dropped: capture.dropped },
      'capture triggers dropped: sync.capture is off (T12343)',
    );
  }
  // T13857: one-time local scrub of secrets written to audit rows before
  // T13855, with capture suspended. The module loads only while its marker is
  // absent, so later opens pay one indexed read.
  if (auditScrubPending(nativeDb)) {
    const { scrubAuditSecrets } = await import('./sync/audit-scrub.js');
    const scrub = scrubAuditSecrets(nativeDb);
    if (scrub.status === 'done' && Object.keys(scrub.rewritten).length > 0) {
      log.info({ scope, rewritten: scrub.rewritten }, 'audit secrets scrubbed (T13857)');
    }
  }
  // §1.5 (T13336): the replica bind of a canonical open. With every sync.*
  // flag off it reads only the flags, so the module loads only when one is on.
  if (anySyncFlagOn(nativeDb)) {
    const { retireDue, syncOpenPass } = await import('./sync/replica.js');
    const bound = syncOpenPass(nativeDb, { dbPath: sync.dbPath, scope, mode: 'live' });
    if (bound.status === 'off') return;
    if (bound.status === 'rebound') {
      log.warn(
        {
          scope,
          replicaId: bound.replicaId,
          previous: bound.previousReplicaId,
          reasons: bound.reasons,
          retires: bound.retires === true,
        },
        'store rebound to a new replica at open (T13336)',
      );
    }
    // T13337: a rollback or move rebind owes the stream a signed retire; also
    // resumes one a crash left between the rebind and its retire.
    if (retireDue(nativeDb) !== null) {
      const { settleRetireDue } = await import('./sync/rebind.js');
      const pending = settleRetireDue(nativeDb);
      if (pending !== null) {
        log.info(
          { scope, stream: pending.stream, from: pending.from, to: pending.to },
          'retire queued for the replica this store retired at open (T13337)',
        );
      }
    }
  }
}

/**
 * Whether the cold-open schema pass ({@link migrateScopeSchema} and the
 * row-identity fill) would write nothing on this store (T14210), decided by
 * reads from the same sources the pass uses:
 *
 * - step 0: `cleo_trigger_suspend` exists and is empty;
 * - the scope's lineage is at head ({@link lineageAtHead}), so its migration
 *   bracket is skipped;
 * - no row-identity schema to heal ({@link identityWorkOnOpen}) and no
 *   unscoped brain FTS update trigger;
 * - project: every owned trigger matches its owned DDL ({@link verifyOwnedTriggers});
 * - a live-sync open: the capture step only reads ({@link captureOpenPassReadOnly}),
 *   no audit scrub is pending, and every sync flag is off or the replica bind
 *   only reads (`syncOpenPassSettled`, T15633);
 * - the identity fill has nothing pending ({@link rowIdentityFillPending})
 *   and, with capture on, no re-mint is due ({@link captureRemintsPending}).
 *
 * The writer-version check, the per-connection uid triggers and function, and
 * the exodus assessment run in the pass itself on both paths. Any doubt, or a
 * throw, answers false. Read-only.
 */
async function openSchemaAtHead(
  scope: DualScope,
  nativeDb: DatabaseSync,
  migrationsFolder: string,
  sync: { readonly mode: StoreSyncMode; readonly dbPath: string },
): Promise<boolean> {
  try {
    if (
      !hasTriggerSuspendTable(nativeDb) ||
      nativeDb.prepare('SELECT 1 AS held FROM main.cleo_trigger_suspend LIMIT 1').get() !==
        undefined
    )
      return false;
    // T15807: prefetch only the bounded table set needed by the cold-open
    // at-head checks (`__drizzle_migrations`, `ROW_IDENTITY[scope]`, and the
    // project identity-support tables checked by `missingRowIdentitySchema`) in
    // one narrowed join instead of scanning every table and view in sqlite_master.
    prefetchTableColumns(nativeDb, [
      '__drizzle_migrations',
      ...ROW_IDENTITY[scope].map((spec) => spec.table),
      ...(scope === 'project' ? ['tasks_display_id_aliases', AC_UID_GRAVEYARD] : []),
    ]);
    if (!lineageAtHead(nativeDb, migrationsFolder)) return false;
    if (identityWorkOnOpen(nativeDb, scope)) return false;
    if (unscopedBrainFtsUpdateTriggers(nativeDb).length > 0) return false;
    if (scope === 'project' && verifyOwnedTriggers(nativeDb).length > 0) return false;
    if (sync.mode !== 'off') {
      if (!captureOpenPassReadOnly(nativeDb, scope) || auditScrubPending(nativeDb)) return false;
      if (anySyncFlagOn(nativeDb)) {
        const { syncOpenPassSettled } = await import('./sync/replica.js');
        if (!syncOpenPassSettled(nativeDb, { dbPath: sync.dbPath, scope, mode: 'live' }))
          return false;
      }
    }
    if (rowUidFillEnabled() && ROW_IDENTITY[scope].length > 0) {
      registerRowUidFunction(nativeDb, scope);
      if (rowIdentityFillPending(nativeDb, scope).length > 0) return false;
      if (readSyncFlags(nativeDb)['sync.capture'] && captureRemintsPending(nativeDb, scope))
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Which file a path names now: changes when another file is moved onto it. */
function fileIdentity(path: string): string | undefined {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat && `${stat.dev}:${stat.ino}`;
}

/** Signature of each store {@link storeOpensClean} last found clean. */
const _cleanStores = new Map<string, string>();

/**
 * Whether a new process would open this canonical store with nothing to repair, migrate or
 * report. A long-lived process answers from handles it already holds, which never look at the
 * file again, so it asks this first and leaves any doubt to a new process (T15847).
 *
 * @remarks Runs the read-only checks of an ordinary open on a separate connection, and only
 * when the files changed since the last clean answer. Damage those checks do not read is not
 * found here, nor by an ordinary open. A sound file moved onto the path is also refused while
 * this process still has the earlier one open.
 *
 * @param scope - The store's scope.
 * @param path - Its canonical path.
 * @returns False when a new process would find work or damage, or when that is unknown.
 */
export async function storeOpensClean(scope: DualScope, path: string): Promise<boolean> {
  if (readStoreDamageNotice(path) || heldStoreDamage(path) || restoreMarkerBlocks(path))
    return false;
  const open = _cache.get(cacheKey(scope, resolve(path)));
  if (open?.nativeDb?.isOpen && open.file !== fileIdentity(path)) return false;
  const signature = storeSignature(path);
  if (_cleanStores.get(path) === signature) return true;
  const { openCleoDbSnapshot } = await import('./open-cleo-db.js');
  try {
    const { db, close } = openCleoDbSnapshot(path);
    try {
      const folder = resolveCorePackageMigrationsFolder(migrationsSetName(scope));
      const sync = { mode: resolveStoreSyncMode(scope, path), dbPath: path };
      if (!(await withSchemaSnapshot(db, () => openSchemaAtHead(scope, db, folder, sync))))
        return false;
    } finally {
      close();
    }
  } catch {
    return false;
  }
  _cleanStores.set(path, signature);
  return true;
}

/** The store's live schema cookie: any committed schema change moves it. */
function liveSchemaVersion(nativeDb: DatabaseSync): number {
  const row = nativeDb.prepare('PRAGMA main.schema_version').get() as { schema_version: number };
  return row.schema_version;
}

/** Whether SQLite refused a write (`SQLITE_READONLY`), also when drizzle wrapped the error. */
function isReadonlyRefusal(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ('errcode' in err && (Number(err.errcode) & 0xff) === 8) return true;
  return isReadonlyRefusal(err.cause);
}

/**
 * Run the schema pass of an at-head store without the cold-open lease, and
 * without the ability to write (T15633).
 *
 * The at-head answer and the pass share one column snapshot, so another
 * process can migrate the store in between. The pass then compares live
 * triggers with stale columns and would replace the new capture triggers.
 * `query_only` makes SQLite refuse every write of the pass, and the schema
 * cookie read before the at-head test shows a schema change even when the
 * pass tried no write. In both cases, or when the pass reports a step it
 * could not finish, the caller runs the whole pass again under the lease.
 * The handle is not published yet, so no other caller sees `query_only`.
 *
 * @param nativeDb - The unpublished connection.
 * @param atHead - The at-head test ({@link openSchemaAtHead}).
 * @param pass - The schema pass; false when a step failed without throwing.
 * @returns True when the pass ran to its end on an unchanged schema.
 * @throws The pass's own error, when neither a refused write nor a schema change explains it.
 * @task T15633
 */
async function schemaPassWithoutWriting(
  nativeDb: DatabaseSync,
  atHead: () => Promise<boolean>,
  pass: () => Promise<boolean>,
): Promise<boolean> {
  const version = liveSchemaVersion(nativeDb);
  if (!(await atHead())) return false;
  nativeDb.exec('PRAGMA query_only = ON');
  try {
    return (await pass()) && liveSchemaVersion(nativeDb) === version;
  } catch (err) {
    if (isReadonlyRefusal(err)) return false;
    if (nativeDb.isOpen && liveSchemaVersion(nativeDb) !== version) return false;
    throw err;
  } finally {
    if (nativeDb.isOpen) nativeDb.exec('PRAGMA query_only = OFF');
  }
}

/**
 * Whether the schema pass has row-identity work: identity schema to heal
 * (T12878). A scope with nothing declared has none. The fill is decided after
 * the schema pass by {@link rowIdentityFillPending} (T12341 C1).
 */
function identityWorkOnOpen(nativeDb: DatabaseSync, scope: DualScope): boolean {
  if (ROW_IDENTITY[scope].length === 0) return false;
  return missingRowIdentitySchema(nativeDb, scope).length > 0;
}

/**
 * The fill's pending work for this open, with the identity SQL functions
 * registered. The chokepoint writers load only when there is work: a store the
 * fill already completed opens without loading `sqlite-data-accessor` (T12341
 * C1; it cost ~170 ms and ~15 MB on every open).
 */
async function prepareFillWriters(nativeDb: DatabaseSync, scope: DualScope): Promise<string[]> {
  registerRowUidFunction(nativeDb, scope);
  const pending = rowIdentityFillPending(nativeDb, scope);
  if (pending.length > 0) await import('./sqlite-data-accessor.js');
  return pending;
}

/**
 * Open a DEDICATED, NON-cached consolidated dual-scope `cleo.db` connection
 * (T11782 · FIX D).
 *
 * This opens a fresh `DatabaseSync` to `dbPath`, applies the canonical pragmas,
 * wraps it in Drizzle, reconciles + runs migrations, and returns a handle whose
 * `close()` ONLY closes the native connection — it never reads or mutates the
 * singleton `_cache`. WAL mode permits this second connection to coexist with
 * the cached caller handle on the same file. The exodus migrate engine uses this
 * so its bulk-copy + parity-abort rollback transactions are physically isolated
 * from the caller's connection (and any concurrent task INSERTs sharing it).
 *
 * @param scope  - The consolidated schema scope.
 * @param dbPath - Absolute path to the consolidated `cleo.db` file.
 * @param log    - The module logger.
 * @param syncMode - Always `off` unless the caller asked for `live` (T13336).
 * @returns A typed {@link DualScopeDbHandle} backed by a dedicated connection.
 *
 * @task T11782 (FIX D — rollback connection isolation)
 */
async function openDedicatedDualScopeDb(
  scope: DualScope,
  dbPath: string,
  log: ReturnType<typeof getLogger>,
  syncMode: StoreSyncMode,
  execution?: OperationExecutionContext,
): Promise<DualScopeDbHandle> {
  execution?.assertActive();
  log.debug({ scope, dbPath }, 'opening DEDICATED (non-cached) dual-scope cleo.db (T11782 FIX D)');

  // Ensure the directory exists before opening.
  const dir = dirname(dbPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  execution?.assertActive();
  // T13258: constructNativeDb never opens a store file a restore is replacing.
  await assertStoreUsable(dbPath);
  const nativeDb = constructNativeDb(dbPath);

  // Every operation after construction is wrapped so any exception —
  // pragmas, Drizzle wrapping, migration-folder resolution, lease, or
  // migration — closes the native handle before rethrow.
  try {
    // constructNativeDb applied the pragmas and the T12687 schema-write guard.
    const drizzle = loadNodeSqliteDrizzle();
    // biome-ignore lint/suspicious/noExplicitAny: dual-scope handle is untyped at construction; typed via DualScopeDbHandle<TScope>
    const db = drizzle({ client: nativeDb }) as NodeSQLiteDatabase<any>;

    const migrationsFolder = resolveCorePackageMigrationsFolder(migrationsSetName(scope));

    // ── Cold-open lease (F4 · T12036) ──────────────────────────────────────
    // Dedicated opens also serialize their cold-open migrations through the same
    // writer-lease so they never race on the `__drizzle_migrations` journal
    // even when two dedicated opens of a fresh file are concurrent.
    const handle = await withColdOpenLease(
      scope,
      nativeDb,
      async (): Promise<DualScopeDbHandle> => {
        execution?.assertActive();
        await migrateScopeSchema(
          scope,
          nativeDb,
          db,
          migrationsFolder,
          log,
          { mode: syncMode, dbPath },
          execution,
        );

        // T12341: fill row uids (on unless CLEO_ROW_UID_FILL=0). No per-connection uid triggers:
        // dedicated handles run the exodus copy, whose effect inspection
        // refuses a trigger that calls an opaque function; the next open fills
        // its rows. The identity schema was healed in the schema pass; the
        // writers were loaded there when the fill is on.
        execution?.assertActive();
        if (rowUidFillEnabled() && ROW_IDENTITY[scope].length > 0) {
          const pending = await prepareFillWriters(nativeDb, scope);
          // Uncaptured under sync capture, with its tables marked suspect.
          prepareRowIdentityUnderCapture(nativeDb, scope, { triggers: false, pending });
        }

        execution?.assertActive();
        log.debug({ scope, dbPath }, 'DEDICATED dual-scope cleo.db ready (T11782 FIX D)');

        const identity = makeWriterLeaseIdentity(scope, dbPath);
        registerDbIdentity(db, identity);

        return {
          db,
          scope,
          dbPath,
          identity,
          get isOpen() {
            return nativeDb.isOpen;
          },
          close() {
            // Dedicated handles are never cached — close only the native connection.
            try {
              nativeDb.close();
            } catch {
              // Idempotent — ignore double-close errors.
            }
          },
        };
      },
      { execution },
    );

    execution?.assertActive();
    return handle;
  } catch (err) {
    // Close the native handle on any failure after construction to avoid
    // leaking a file descriptor. The primary error is rethrown unchanged.
    // T12687: name the cause of a denied schema change (worktree build).
    const explained = explainSchemaWriteDenial(nativeDb, err);
    try {
      nativeDb.close();
    } catch {
      // Already closed or never opened — safe to ignore.
    }
    throw explained;
  }
}

/**
 * Open (or re-use) a consolidated dual-scope `cleo.db` at an EXPLICIT path,
 * bypassing the scope→path resolver.
 *
 * This is the path-aware sibling of {@link openDualScopeDb}. Production callers
 * MUST prefer {@link openDualScopeDb}, which resolves the canonical path from
 * `cwd` / `getCleoHome()`. The explicit-path form exists for two cases:
 *
 *   1. Tests that materialise an isolated consolidated `cleo.db` under a
 *      `mkdtemp` directory (e.g. the skills-db `{ path }` override, E6-L5),
 *      without having to monkey-patch `getCleoHome()`.
 *   2. Domain modules whose legacy lifecycle API accepted an explicit on-disk
 *      path and must keep that contract while still flowing every open through
 *      the single dual-scope chokepoint (so DB Open Guard Gate 3 stays green).
 *
 * The handle is cached per (scope, dbPath) exactly like {@link openDualScopeDb};
 * a test path and the canonical path are distinct cache keys and never collide.
 *
 * @param scope - The consolidated schema scope (`'project'` | `'global'`).
 * @param dbPath - The absolute path to the consolidated `cleo.db` file. The
 *   parent directory is created if absent.
 * @param exodusCwd - Internal canonical root enabling migration-on-open checks.
 * @param options - Optional dedicated handle and captured operation lifetime.
 * @throws Error if opening, migration, cancellation, or initializer ownership checks fail.
 * @remarks Scoped cancellation is cooperative; synchronous SQLite work can overrun
 * the deadline. Live waiters may retry after their initializing caller is cancelled.
 * @returns A typed {@link DualScopeDbHandle} bound to the scope's schema.
 *
 * @task T11525 (E6-L5)
 * @epic T11249 (E6)
 * @saga T11242
 */
export async function openDualScopeDbAtPath(
  scope: 'project',
  dbPath: string,
  exodusCwd?: string,
  options?: OpenDualScopeAtPathOptions,
): Promise<DualScopeDbHandle<'project'>>;
export async function openDualScopeDbAtPath(
  scope: 'global',
  dbPath: string,
  exodusCwd?: string,
  options?: OpenDualScopeAtPathOptions,
): Promise<DualScopeDbHandle<'global'>>;
export async function openDualScopeDbAtPath(
  scope: DualScope,
  dbPath: string,
  /**
   * Internal: the resolved `cwd` from the canonical {@link openDualScopeDb}
   * call. When present (and `dbPath` is the canonical path for that scope+cwd)
   * the exodus-on-open data-continuity hook (E6 · T11553) is armed. Omitted by
   * the public explicit-path callers (tests / legacy-path domains), which must
   * never auto-migrate an isolated fixture DB.
   */
  exodusCwd?: string,
  options?: OpenDualScopeAtPathOptions,
): Promise<DualScopeDbHandle> {
  const inherited = worktreeScope.getStore()?.execution;
  if (inherited && options?.execution && inherited !== options.execution) {
    throw new Error('Nested database opening cannot replace its captured execution context');
  }
  const execution = options?.execution ?? inherited;
  execution?.assertActive();
  if (execution && !inherited) {
    return worktreeScope.run(
      {
        worktreeRoot: execution.identity.projectRoot,
        projectHash: execution.identity.projectId,
        execution,
      },
      () =>
        scope === 'project'
          ? openDualScopeDbAtPath('project', dbPath, exodusCwd, options)
          : openDualScopeDbAtPath('global', dbPath, exodusCwd, options),
    );
  }
  const dedicated = options?.dedicated === true;
  // Normalize the path before keying so equivalent spellings share one
  // cache entry — the chokepoint key mirrors the runtime's path.resolve.
  const normalizedPath = resolve(dbPath);
  const key = cacheKey(scope, normalizedPath);

  // A DEDICATED open (T11782 · FIX D) bypasses the singleton cache entirely: it
  // opens a SECOND SQLite connection to the same file (WAL allows concurrent
  // connections) so the exodus migrate engine can copy + (on abort) truncate on
  // an ISOLATED handle. The caller's cached handle — shared by concurrent task
  // INSERTs — is a physically distinct connection, so the migration's rollback
  // can only ever truncate its OWN connection's transaction, never the caller's
  // concurrent writes. The returned handle's `close()` only closes the native
  // connection; it never touches `_cache`. Callers MUST close it after use to
  // avoid a file-descriptor leak.
  if (!dedicated) {
    // Return cached handle if available and not mid-init.
    const existing = _cache.get(key);
    if (existing) {
      if (existing.initPromise) {
        try {
          if (!execution) return await existing.initPromise;
          const observed = await observeOperation(execution, existing.initPromise);
          if (!observed.settled) throw observed.reason;
          if (!observed.success) throw observed.error;
          execution.assertActive();
          return observed.value;
        } catch (error) {
          execution?.assertActive();
          if (existing.execution?.signal.aborted && existing.execution !== execution) {
            // The cancelled initializer owns only its unpublished connection. A live
            // waiter gets its own attempt rather than inheriting that cancellation.
            return scope === 'project'
              ? openDualScopeDbAtPath('project', normalizedPath, exodusCwd, options)
              : openDualScopeDbAtPath('global', normalizedPath, exodusCwd, options);
          }
          throw error;
        }
      }
      if (existing.handle && existing.nativeDb?.isOpen) {
        return existing.handle;
      }
      _cache.delete(key);
    }
  }

  // T12460: every physical project-scope open (cached-miss, dedicated, and the
  // runtime/port binds that route here) checks the path it is ABOUT TO OPEN.
  // A `<worktree>/.cleo/cleo.db` is a diverged copy whose writes are lost.
  if (scope === 'project') {
    assertStorePathIsNotWorktreeResident('project', normalizedPath);
    // T12558: never CREATE an empty store where a project used to live.
    assertStoreNotRelocated(normalizedPath, resolveDualScopeDbPath('global'));
  }

  const log = getLogger('dual-scope-db');
  // §1.5 (T13336): only a canonical, non-dedicated open runs the sync open pass.
  const syncMode = resolveStoreSyncMode(scope, normalizedPath, options);

  if (dedicated) {
    try {
      return await openDedicatedDualScopeDb(scope, normalizedPath, log, syncMode, execution);
    } catch (error) {
      if (error instanceof Error && isStoreCorruption(error)) {
        return recoverCorruptOpen(
          scope,
          normalizedPath,
          exodusCwd,
          { ...options, execution },
          error,
        );
      }
      throw error;
    }
  }

  // Create a placeholder entry so concurrent callers wait for the same init.
  // MUST run BEFORE the async IIFE is defined: the IIFE starts executing
  // synchronously, and the cold-open callback inside withColdOpenLease runs
  // synchronously before the outer IIFE yields — if the placeholder entry
  // doesn't exist yet, the callback cannot find and update it (T12035).
  let initResolve: ((h: DualScopeDbHandle) => void) | null = null;
  let initReject: ((e: unknown) => void) | null = null;
  const initPromise = new Promise<DualScopeDbHandle>((resolve, reject) => {
    initResolve = resolve;
    initReject = reject;
  });

  _cache.set(key, {
    execution,
    handle: null,
    nativeDb: null,
    initPromise,
  });

  // Defense-in-depth: if init REJECTS, evict the placeholder so a transient open
  // failure (e.g. a one-shot migration crash) does not POISON the cache. Without
  // this, the rejected promise stays in `_cache` and every later caller hits
  // `return existing.initPromise` (above) and re-receives the same rejection —
  // which the engine's bare catch then surfaces as "Task database not
  // initialized" forever. Only evict if the SAME placeholder entry is still
  // present (a successful init replaces `initPromise` with `null`, so this guard
  // never clobbers a healthy cached handle). Returns the original (rejecting)
  // promise unchanged so callers still see the real error.
  initPromise.catch(() => {
    const entry = _cache.get(key);
    if (entry && entry.initPromise === initPromise) {
      _cache.delete(key);
    }
  });

  // Start the actual init work. The IIFE is a fire-and-forget callback that
  // resolves/rejects the externally-created initPromise. Separating promise
  // creation from the async IIFE ensures the cache placeholder exists before
  // any synchronous work runs inside withColdOpenLease's fn callback (T12035).
  (async (): Promise<void> => {
    let openingNative: DatabaseSync | null = null;
    let published = false;
    // T13158: the exodus assessment, made BEFORE the handle is published (a
    // holder object: the lease callback assigns it).
    const exodusState: { preparation: ExodusOnOpenPreparation | null } = { preparation: null };
    try {
      execution?.assertActive();
      log.debug({ scope, dbPath: normalizedPath }, 'opening dual-scope cleo.db');

      // Ensure the directory exists before opening.
      const dir = dirname(normalizedPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }

      // Open the native SQLite handle.
      //
      // `allowExtension: true` permits — but does NOT load — SQLite loadable
      // extensions. The brain domain (E6-L2 · T11522) loads the `sqlite-vec`
      // extension on this shared handle for vector similarity search; node:sqlite
      // requires the flag at construction time (it cannot be toggled afterwards
      // via `enableLoadExtension`). Enabling the flag is harmless for every other
      // domain — no extension is loaded automatically, and the cache stays
      // single-keyed regardless of which domain opens the handle first. Where the
      // SQLite library omits extension loading (Bun's system SQLite on macOS),
      // the open falls back to a plain handle (T15378, constructNativeDb).
      execution?.assertActive();
      // T13258: constructNativeDb never opens a store file a restore is replacing.
      await assertStoreUsable(normalizedPath);
      const nativeDb = constructNativeDb(normalizedPath);
      const file = fileIdentity(normalizedPath);
      openingNative = nativeDb;

      // constructNativeDb applied the canonical pragmas (T11829) and the T12687
      // schema-write guard, on whichever handle the open produced.

      // Create the Drizzle ORM wrapper.
      const drizzle = loadNodeSqliteDrizzle();
      // biome-ignore lint/suspicious/noExplicitAny: dual-scope handle is untyped at construction; typed via DualScopeDbHandle<TScope>
      const db = drizzle({ client: nativeDb }) as NodeSQLiteDatabase<any>;

      // Resolve the migrations folder for this scope.
      const migrationsFolder = resolveCorePackageMigrationsFolder(migrationsSetName(scope));

      // ── Seam 0 — cold-open critical section (THE T5158 HEAL · T11627 ST-3) ────
      // Lease the migrate/reconcile cold-open write-txn against the just-opened
      // native handle so EXACTLY ONE process per scope runs it while concurrent
      // cold-open peers BEGIN IMMEDIATE-queue and then observe a ready DB. This heals
      // the T5158 `E_NOT_INITIALIZED` / `E_INTERNAL` corruption (concurrent cold-open
      // migrate write-txns racing the consolidated cleo.db's single shared
      // `__drizzle_migrations` journal) WITH the supervisor daemon disabled (`local`
      // mode default). `off` mode is a pass-through → byte-identical to pre-lease
      // behaviour (busy_timeout=30000 still serializes the write-txn).
      // The identity is bound to the drizzle DB handle via
      // registerDbIdentity during construction — the chokepoint write
      // primitives resolve it from the exact handle binding (T12042), no
      // longer from a process-global active-scope registry.
      //
      // The lease wraps ONLY the schema pass (reconcileJournal + migrations) — the precise write-
      // txn that races in T5158. The exodus-on-open hook runs AFTER the lease releases
      // (below): it owns its OWN single-flight lock + dedicated migrate connections,
      // and `runExodusMigrate` CLOSES + re-opens the scope handles, which would
      // close the very handle the lease row lives on mid-section. Releasing first is
      // both correct (exodus is already serialized) and necessary (no close-under-lease).
      const schemaPass = async (): Promise<boolean> => {
        // Reconcile the migration journal (handles WAL/journal divergence across
        // SQLite version upgrades — same pattern as sqlite.ts / memory-sqlite.ts).
        // T11829: pass the OTHER lineages that share this scope's consolidated cleo.db
        // journal so their rows are not deleted as cross-lineage orphans (the confirmed
        // OOM root cause: each lineage previously deleted the others' rows so the shared
        // journal never converged).
        execution?.assertActive();
        // The schema pass also heals the identity schema (T12878), on every
        // open, flag or not, before capture is installed.
        await migrateScopeSchema(
          scope,
          nativeDb,
          db,
          migrationsFolder,
          log,
          { mode: syncMode, dbPath: normalizedPath },
          execution,
        );

        // T12341 (on unless CLEO_ROW_UID_FILL=0, T13305): fill every NULL row uid
        // deterministically, inside this lease so two processes never fill at
        // once, and arm this connection's uid triggers. Never throws.
        execution?.assertActive();
        if (rowUidFillEnabled() && ROW_IDENTITY[scope].length > 0) {
          const pending = await prepareFillWriters(nativeDb, scope);
          // A derived rewrite: uncaptured, its tables marked suspect (S2).
          // It never throws: a null report is a fill that failed (T15633).
          return prepareRowIdentityUnderCapture(nativeDb, scope, { pending }).report !== null;
        }
        return true;
      };

      // Build the handle and publish it, after the schema pass.
      const publish = async (): Promise<DualScopeDbHandle> => {
        execution?.assertActive();
        log.debug({ scope, dbPath: normalizedPath }, 'dual-scope cleo.db ready');

        const identity = makeWriterLeaseIdentity(scope, normalizedPath);
        registerDbIdentity(db, identity);

        const built: DualScopeDbHandle = {
          db,
          scope,
          dbPath: normalizedPath,
          identity,
          get isOpen() {
            return nativeDb.isOpen;
          },
          // T13158 / T13167: the marker is the connection's write guard, so
          // every in-process holder sees a deferral or abort set (or lifted)
          // after publication.
          get exodusAbort() {
            return peekExodusWriteGuard(nativeDb)?.detail;
          },
          close() {
            // Identity-guarded deletion: only evict from the singleton cache
            // when the current entry still references THIS exact handle. A stale
            // store close after a replacement was opened leaves the replacement
            // intact. The native connection is always closed regardless.
            const entry = _cache.get(key);
            if (entry?.handle === built) {
              _cache.delete(key);
            }
            try {
              nativeDb.close();
            } catch {
              // Idempotent — ignore double-close errors.
            }
          },
        };

        // T13158: never publish an unguarded handle for a store that still
        // owes a migration. Publication hands this connection to every
        // concurrent in-process open, and an INSERT through it before the
        // migration (or its guard) would make the store look populated and
        // strand the legacy rows. So assess first, and when a migration is
        // pending, guard the connection before anyone else can see it.
        // Populated stores cost one COUNT(*) here.
        if (
          exodusCwd !== undefined &&
          normalizedPath === resolveDualScopeDbPath(scope, exodusCwd)
        ) {
          try {
            execution?.assertActive();
            const { prepareExodusOnOpen } = await import('./exodus/on-open.js');
            execution?.assertActive();
            exodusState.preparation = await prepareExodusOnOpen(
              scope,
              normalizedPath,
              nativeDb,
              exodusCwd,
            );
          } catch (err) {
            execution?.assertActive();
            exodusState.preparation = null;
            log.warn({ err, scope }, 'exodus-on-open assessment unavailable (non-fatal)');
          }
          // An abort decided at assessment (unreadable marker, plan mismatch,
          // assessment failure) owes the same protection before publication
          // as a pending migration (#1839 review HIGH): the post-lease abort
          // branch would guard only after concurrent opens could write.
          const preparation = exodusState.preparation;
          const stranded =
            preparation?.kind === 'pending'
              ? { kind: 'deferred' as const, reason: 'its migration has not run yet' }
              : preparation?.kind === 'decided' && preparation.result.outcome === 'aborted'
                ? { kind: 'aborted' as const, reason: preparation.result.reason }
                : null;
          if (stranded !== null) {
            try {
              execution?.assertActive();
              await guardStrandedStore(
                nativeDb,
                scope,
                normalizedPath,
                exodusCwd,
                stranded.kind,
                stranded.reason,
              );
            } catch (err) {
              execution?.assertActive();
              // A failed guard must cost neither the migration nor the
              // protection (#1836 review LOW-a): the preparation stays
              // pending, so the migration still runs after the lease, and the
              // anchor table is guarded at the least. If even that fails, the
              // open is refused (E_EXODUS_GUARD_FAILED, T13171).
              log.warn(
                { err, scope },
                'exodus-on-open: the store could not be fully guarded before its migration',
              );
              guardAnchorOnly(nativeDb, scope, normalizedPath, stranded.kind, stranded.reason);
            }
          }
        }

        execution?.assertActive();
        // Update the cache entry to mark init complete.
        const entry = _cache.get(key);
        if (!entry || entry.initPromise !== initPromise) {
          throw new Error('Database initialization lost its cache ownership before publication');
        }
        if (entry) {
          entry.initPromise = null;
          entry.handle = built;
          entry.nativeDb = nativeDb;
          entry.file = file;
          published = true;
        }

        return built;
      };
      // T14210: the lease serialises the schema pass's WRITES. A store this
      // scope reads as already at head gets none, so the same pass runs without
      // claiming the lease (its claim is a BEGIN IMMEDIATE that made every open,
      // read commands included, wait behind any other writer). Any doubt, and
      // every store owing schema work, takes the lease. That pass cannot write
      // (T15633): when it would, or the schema moved under it, it is abandoned
      // before the handle is published and the leased pass runs in full.
      // T15076: the schema pass answers its existence and column questions
      // from one schema snapshot. The at-head test and the unleased pass share
      // one; the leased pass takes its own inside the lease, so it never reads
      // a schema another writer changed while this open waited for it.
      const handle =
        (await withSchemaSnapshot(nativeDb, async () =>
          (await schemaPassWithoutWriting(
            nativeDb,
            () =>
              openSchemaAtHead(scope, nativeDb, migrationsFolder, {
                mode: syncMode,
                dbPath: normalizedPath,
              }),
            schemaPass,
          ))
            ? publish()
            : undefined,
        )) ??
        (await withColdOpenLease(
          scope,
          nativeDb,
          () =>
            withSchemaSnapshot(nativeDb, async () => {
              await schemaPass();
              return publish();
            }),
          { execution },
        ));

      // ── Exodus-on-open (E6 · T11553) — runs AFTER the cold-open lease releases ──
      // Data-continuity safety net: on a canonical open where the consolidated
      // cleo.db is empty but the legacy fleet (tasks.db/brain.db/…) has rows for
      // THIS scope, lazily auto-migrate ONCE — gated by a parity verify, serialised
      // by a single-flight lock, rolled back to empty on parity failure (legacy
      // kept). Re-entrancy/concurrency are handled inside the hook. Lazy `import()`
      // breaks the cycle (exodus/migrate.ts imports openDualScopeDb from here).
      //
      // NOTE: `runExodusMigrate` opens DEDICATED connections (not cached).
      // When the migration finishes those dedicated handles close only their own
      // `DatabaseSync` — they never touch the singleton `_cache`. After a
      // `migrated`/`aborted` outcome the `handle` built above (and its
      // `nativeDb`) is CLOSED. We therefore re-open this scope fresh
      // (cache-miss, NOT armed — no `exodusCwd`) and return the new live
      // handle. That re-open flows through the cold-open lease again on a FRESH handle
      // (cheap claim/release — the DB is now migrated), with no contention against the
      // already-released outer lease.
      //
      // Armed ONLY when `exodusCwd` was threaded through the canonical
      // `openDualScopeDb` AND `dbPath` is the canonical path for that scope+cwd —
      // never for explicit-path opens (test fixtures / legacy-path domains).
      execution?.assertActive();
      let finalHandle = handle;
      if (exodusCwd !== undefined && normalizedPath === resolveDualScopeDbPath(scope, exodusCwd)) {
        // ── Exodus-on-open admission (T12001 · T13158) ──────────────────────────
        // Decide first, without a lock or the governor, whether this open needs
        // a migration at all: a populated store costs one COUNT(*), and only a
        // PENDING migration (empty store, this scope's legacy sources present)
        // asks for admission. The migration (reconcile + parity verify + copy)
        // is a heavy DB op, so it runs in the governor's machine-wide `db-heavy`
        // class, waiting a bounded time for the slot (T13158): `db-heavy` has one
        // slot machine-wide, so a sentient tick, a `cleo run --class db` job,
        // another project's exodus or a second `cleo` racing this first open
        // would otherwise defer it. Memory pressure still defers it at once
        // (CPU saturation never does: db-heavy is budgeted on memory alone, T13170).
        //
        // A migration still deferred after the wait does not run this open, and
        // the command gets the EMPTY store. While legacy rows wait, a write there
        // would strand them (a populated store never migrates), so the store
        // refuses INSERTs into every table the migration fills and readers are
        // warned (`guardStrandedStore`). The next open admits it again.
        // Fail-open: a governor error proceeds un-gated, as before T12001.
        let releaseDbHeavy: (() => Promise<void>) | null = null;
        let deferral: string | null = null;
        const preparation = exodusState.preparation;
        if (preparation?.kind === 'pending') {
          // The connection was guarded before publication (above). The guard
          // stays up through the admission wait AND the migration: the copy runs
          // on dedicated connections that never see its temp triggers, and the
          // triggers stop refusing on their own once the copy commits the anchor.
          try {
            execution?.assertActive();
            const { governor } = await import('../resources/governor.js');
            execution?.assertActive();
            const admit = await governor.acquire('db-heavy', {
              blocking: true,
              timeoutMs: exodusAdmissionWaitMs(),
            });
            if (admit.deferred) {
              deferral = admit.reason;
            } else {
              releaseDbHeavy = admit.release;
            }
          } catch {
            execution?.assertActive();
            // Governor unavailable — fail open (proceed un-gated).
          }
          if (deferral !== null) {
            await announceDeferredExodus(nativeDb, scope, normalizedPath, deferral);
          }
        }
        if (preparation === null || deferral !== null) {
          // Assessment unavailable, or the migration deferred: the published
          // handle (guarded when legacy rows wait) is returned as opened.
        } else {
          const ready = preparation;
          try {
            execution?.assertActive();
            const result = ready.kind === 'decided' ? ready.result : await ready.run();
            execution?.assertActive();
            if (result.outcome === 'migrated' || result.outcome === 'aborted') {
              if (result.outcome === 'migrated') {
                // The store now holds the legacy data: the pre-publication guard
                // (if this connection is still open and cached) comes down (T13158).
                // On `aborted` it stays: the store is still empty while legacy rows wait.
                const { liftExodusWriteGuard } = await import('./exodus/write-guard.js');
                liftExodusWriteGuard(nativeDb);
              }
              // The migrate engine closed our handle — re-open fresh (un-armed) so the
              // caller receives a valid, live handle bound to the now-(de)populated DB.
              const reopened =
                scope === 'project'
                  ? await openDualScopeDbAtPath('project', normalizedPath)
                  : await openDualScopeDbAtPath('global', normalizedPath);
              if (result.outcome === 'aborted') {
                // T11828 (DHQ-059): the data-continuity gate aborted — the consolidated
                // DB is empty + consistent, legacy kept as source. Surface this to a
                // MUTATING caller (read-only callers ignore it) by (a) stamping a
                // structured marker on the returned handle and (b) broadcasting a typed
                // event. The non-zero error itself is raised on the write path via
                // `assertWriteDurable(handle)` — NOT here, so read opens never throw.
                log.warn(
                  { scope, reason: result.reason },
                  'exodus-on-open aborted; consolidated cleo.db left empty, legacy kept as source — ' +
                    'writes to the tables the migration fills are refused (T11828, T13167)',
                );
                // T13167: while legacy rows wait, guard the store the caller gets
                // exactly as a deferral is guarded: every INSERT into a table the
                // migration fills refuses, and the typed write checks and the
                // handle's `exodusAbort` marker report the abort.
                const guarded = await guardStrandedStore(
                  getDualScopeNativeDb(reopened),
                  scope,
                  normalizedPath,
                  exodusCwd,
                  'aborted',
                  result.reason,
                );
                if (guarded) {
                  finalHandle = reopened;
                  try {
                    const { pushWarning } = await import('../output.js');
                    pushWarning({
                      // @sync-invariant none:local-only a read warning about this store's aborted legacy migration
                      code: 'W_EXODUS_ABORTED',
                      message:
                        `The ${scope} store's migration from the legacy stores aborted ` +
                        `(${result.reason}), so results omit the legacy data. Writes are refused ` +
                        'until it is resolved: run `cleo doctor exodus-health`, then ' +
                        '`cleo exodus migrate`.',
                    });
                  } catch {
                    // A warning must never fail the open.
                  }
                } else {
                  // No legacy rows at risk: record and mark the abort as before.
                  const abort: ExodusAbortDetail = {
                    scope,
                    dbPath: normalizedPath,
                    reason: result.reason,
                    at: Date.now(),
                    kind: 'aborted',
                  };
                  const { emitExodusAbort } = await import('./exodus/abort-events.js');
                  emitExodusAbort(abort);
                  finalHandle = { ...reopened, exodusAbort: abort };
                }
              } else {
                // A subsequent SUCCESSFUL migration resolves any prior abort recorded
                // for this scope, so writes are no longer rejected (T11828).
                const { clearExodusAborts } = await import('./exodus/abort-events.js');
                clearExodusAborts(scope);
                finalHandle = reopened;
              }
            } else if (ready.kind === 'pending') {
              // Skipped after all (a concurrent process migrated it first): the
              // store owes nothing more, so the guard comes down (T13158).
              const { liftExodusWriteGuard } = await import('./exodus/write-guard.js');
              liftExodusWriteGuard(nativeDb);
            }
          } catch (err) {
            execution?.assertActive();
            // Best-effort safety net: a hook failure must not make the DB
            // unopenable. Warn and re-open fresh; `cleo exodus migrate` remains the
            // manual path. (The handle may have been closed mid-migrate.)
            log.warn(
              { err, scope },
              'exodus-on-open hook failed (non-fatal); re-opening consolidated handle',
            );
            finalHandle =
              scope === 'project'
                ? await openDualScopeDbAtPath('project', normalizedPath)
                : await openDualScopeDbAtPath('global', normalizedPath);
          } finally {
            // Release the db-heavy slot on EVERY exit path (early returns above run
            // `finally` first). Idempotent; release errors are swallowed.
            if (releaseDbHeavy) await releaseDbHeavy().catch(() => {});
          }
        }
      }

      execution?.assertActive();
      initResolve!(finalHandle);
    } catch (err) {
      // Only the unpublished connection belongs exclusively to this initializer.
      // Published handles may already be in use by another caller.
      // T12687: name the cause of a denied schema change (worktree build).
      const explained = openingNative ? explainSchemaWriteDenial(openingNative, err) : err;
      try {
        if (!published && openingNative?.isOpen) openingNative.close();
      } catch (closeError) {
        log.warn({ closeError }, 'failed to close unpublished database initializer');
      }
      if (!published && explained instanceof Error && isStoreCorruption(explained)) {
        if (_cache.get(key)?.initPromise === initPromise) _cache.delete(key);
        try {
          initResolve!(
            await recoverCorruptOpen(
              scope,
              normalizedPath,
              exodusCwd,
              { ...options, execution },
              explained,
            ),
          );
        } catch (recoveryError) {
          initReject!(recoveryError);
        }
        return;
      }
      initReject!(explained);
    }
  })();

  return initPromise;
}

/**
 * Reset cached dual-scope handles. Primarily for use in tests between test
 * cases and by domain `closeDb()`/`resetDbState()` paths. Closes the targeted
 * open handles before evicting them from the cache.
 *
 * ## Scope filter (E6-L4 · T11524)
 *
 * Pass `scope` to evict ONLY that scope's entries. This matters because the
 * `'project'` and `'global'` scopes now share this cache: the tasks/brain/conduit
 * domains hold the project-scope `cleo.db`, while nexus/signaldock/skills hold the
 * global-scope `cleo.db`. A project-domain reset (`closeDb`/`resetDbState` in
 * sqlite.ts) must NOT close the global handle out from under an in-flight nexus
 * query — and vice-versa. When `scope` is omitted, ALL entries are evicted (the
 * coordinated full teardown used by `closeAllDatabases` and test global resets).
 *
 * @param scope - When provided, only entries opened against this scope are
 *   closed + evicted. When omitted, every cached handle is reset.
 * @internal
 */
export function _resetDualScopeDbCache(scope?: DualScope): void {
  for (const [key, entry] of _cache) {
    // Skip entries that belong to a different scope when a scope filter is set.
    // A mid-init placeholder (handle === null) cannot be scope-matched, so it is
    // only evicted on a full (unscoped) reset.
    if (scope !== undefined && entry.handle?.scope !== scope) continue;
    if (entry.handle) {
      try {
        entry.handle.close();
      } catch {
        // ignore
      }
    }
    // handle.close() already deletes the key for the targeted entry; delete
    // defensively in case the handle was a mid-init placeholder.
    _cache.delete(key);
  }
}

// ── CleoRuntime store registry (E6-L12 · T12036) ───────────────────────────────

/**
 * A typed handle to a single project's consolidated `cleo.db`, keyed by canonical
 * database path. Obtained from {@link CleoRuntime.openProject}.
 *
 * Each {@link ProjectStore} wraps ONE shared {@link DualScopeDbHandle} — closing
 * it affects only this project; other projects and the global scope are untouched.
 *
 * ## Lifecycle identity
 *
 * Every store carries an opaque identity tag. Its `close()` is stale-safe: it only
 * evicts the registry entry when that entry still belongs to THIS store (not a
 * replacement opened after close). An old stale `close()` is a no-op.
 *
 * @task T12036 (E6-L12)
 * @epic T11249 (E6)
 * @saga T11242
 */
export interface ProjectStore {
  /** The literal scope discriminator. */
  readonly scope: 'project';
  /** Absolute on-disk path to this project's `cleo.db`. */
  readonly dbPath: string;
  /**
   * Immutable writer-lease identity bound to this store's underlying
   * {@link DualScopeDbHandle} at construction (T12042).
   */
  readonly identity: WriterLeaseIdentity;
  /** The typed Drizzle ORM handle for the project-scope consolidated schema. */
  readonly db: CleoProjectDb;
  /**
   * Whether the underlying native `DatabaseSync` connection is still
   * open. `false` after `close()`. Delegates to
   * {@link DualScopeDbHandle.isOpen}.
   */
  readonly isOpen: boolean;
  /**
   * Set when the exodus-on-open auto-migration aborted for this project
   * (T11828 · DHQ-059). `undefined` on a normal open.
   */
  readonly exodusAbort?: ExodusAbortDetail;
  /**
   * Close this project's handle and evict it from the runtime registry
   * if-and-only-if the registry still points to this store. Safe to call
   * multiple times (idempotent). Does NOT affect the global scope or other
   * open projects.
   */
  close(): void;
}

/**
 * A typed handle to the global consolidated `cleo.db`, keyed by canonical
 * database path. Obtained from {@link CleoRuntime.openGlobal}.
 *
 * The {@link GlobalStore} wraps the shared dual-scope chokepoint handle —
 * closing it only disposes the global entry, never any project.
 *
 * ## Lifecycle identity
 *
 * Same stale-safe semantics as {@link ProjectStore}: an old `close()` after a
 * reopen is a no-op.
 *
 * @task T12036 (E6-L12)
 * @epic T11249 (E6)
 * @saga T11242
 */
export interface GlobalStore {
  /** The literal scope discriminator. */
  readonly scope: 'global';
  /** Absolute on-disk path to the global `cleo.db`. */
  readonly dbPath: string;
  /**
   * Immutable writer-lease identity bound to this store's underlying
   * {@link DualScopeDbHandle} at construction (T12042).
   */
  readonly identity: WriterLeaseIdentity;
  /** The typed Drizzle ORM handle for the global-scope consolidated schema. */
  readonly db: CleoGlobalDb;
  /**
   * Whether the underlying native `DatabaseSync` connection is still
   * open. `false` after `close()`. Delegates to
   * {@link DualScopeDbHandle.isOpen}.
   */
  readonly isOpen: boolean;
  /**
   * Set when the exodus-on-open auto-migration aborted for the global scope
   * (T11828 · DHQ-059). `undefined` on a normal open.
   */
  readonly exodusAbort?: ExodusAbortDetail;
  /**
   * Close the global handle and evict it from the runtime registry
   * if-and-only-if the registry still points to this store. Safe to call
   * multiple times (idempotent).
   */
  close(): void;
}

/**
 * Run one domain establishment with the runtime store's captured file ownership.
 * @typeParam T - Result produced by the domain establishment callback.
 * @param store - Canonical project or global store whose immutable identity is required.
 * @param native - Existing domain connection; its main file must expose the same lease grant.
 * @param establish - Callback admitted under required cross-process schema exclusion.
 * @returns The callback result after ownership checks and owned lease-handle cleanup.
 * @remarks The lease handle is independent of the callback connection, allowing
 * deliberate callback closure. File/epoch checkpoints do not preempt synchronous
 * work or fence arbitrary uncooperative callback writes.
 * @example
 * ```ts
 * const value = await withStoreSchemaOwnership(store, native, async () => {
 *   return establishSchema(native);
 * });
 * ```
 */
export function withStoreSchemaOwnership<T>(
  store: ProjectStore | GlobalStore,
  native: DatabaseSync,
  establish: () => Promise<T>,
): Promise<T> {
  return withColdOpenLease(store.scope, native, establish, {
    requiredIdentity: store.identity,
    execution: worktreeScope.getStore()?.execution,
  });
}

/**
 * The CleoRuntime store registry — the explicit composition root that owns
 * project and global database entries keyed by canonical database path.
 *
 * Created via {@link createCleoRuntime}. Each entry in the registry is a
 * {@link ProjectStore} or {@link GlobalStore} that wraps a shared consolidated
 * {@link DualScopeDbHandle} obtained from the dual-scope chokepoint
 * ({@link openDualScopeDbAtPath}). The registry provides:
 *
 * - **Path-keyed identity** — entries are keyed by `${scope}::${canonical
 *   dbPath}` (scoped composite key), not cwd or "last opened project".
 *   Equivalent path spellings are normalized via `path.resolve` before keying
 *   so `/path/./to/cleo.db` and `/path/to/cleo.db` single-flight together.
 * - **Single-flight** — concurrent `openProject(p)` or `openGlobal()` calls
 *   for the same key share one initialization. If the entry is closed during
 *   that initialization, the acquired handle is closed and the openers reject.
 * - **Scoped disposal** — closing a project never closes another project or
 *   the global scope. `closeAll()` disposes every entry. Each store's `close()`
 *   is stale-safe: only evicts if the registry still references that exact
 *   store instance.
 * - **Cache-hit liveness** — when the underlying `DatabaseSync` was externally
 *   closed, the registry evicts and reopens (mirrors the dual-scope chokepoint
 *   pattern).
 *
 * ## Cross-runtime sharing
 *
 * Two separate {@link CleoRuntime} instances (created by independent calls to
 * {@link createCleoRuntime}) share the **process-global** dual-scope handle
 * cache (`_cache` in this module). A project opened by runtime A returns a
 * store whose `close()` closes that shared handle — runtime B's store for the
 * same path will observe `isOpen === false` on its store, and the
 * **cache-hit liveness** check in this runtime will reacquire a fresh handle
 * on the next `openProject`/`openGlobal`. This is by design: the runtime
 * registry owns **entry lifecycle**, not the underlying connection.
 *
 * For connection-level isolation, pass `{ dedicated: true }` to
 * {@link CleoRuntime.openProject} or {@link CleoRuntime.openGlobal}. This
 * opens a second `DatabaseSync` connection to the same file (WAL allows
 * concurrent connections), bypasses the shared chokepoint cache, and returns
 * a store whose `close()` closes only that dedicated connection. Dedicated
 * entries are NOT keyed or tracked by the runtime registry — they are
 * returned directly and the caller is responsible for closing them.
 *
 * @task T12036 (E6-L12)
 * @epic T11249 (E6)
 * @saga T11242
 */

/**
 * Options for {@link CleoRuntime.openProject} and
 * {@link CleoRuntime.openGlobal}.
 *
 * @task T12036 (E6-L12)
 */
export interface CleoRuntimeOpenOptions {
  /**
   * When `true`, open a DEDICATED, NON-cached connection — a second SQLite
   * handle to the same file, independent of the singleton `_cache`. The
   * returned store is NOT tracked in the runtime registry and its `close()`
   * closes only that dedicated connection. Used for isolation between
   * concurrent consumers (e.g. a snapshot worker, a migration engine).
   *
   * @default false
   */
  readonly dedicated?: boolean;

  /**
   * The project working directory that this open was resolved FROM.
   *
   * Forwarded verbatim to {@link openDualScopeDbAtPath} as its `exodusCwd`
   * argument, which is what arms the exodus-on-open legacy-fleet
   * auto-migration (E6 · T11553). {@link openDualScopeDb} passes its own
   * `cwd` for exactly this reason; a runtime open that omits it would
   * silently DISABLE auto-migration for users still carrying legacy
   * standalone `tasks.db` / `brain.db` files.
   *
   * Domain ports that replace a `getDb(cwd)`-style facade MUST forward the
   * caller's `cwd` here so behaviour is identical to the facade they retire.
   * Leave `undefined` for explicit-path opens (test fixtures, snapshots)
   * that must never auto-migrate.
   *
   * @task T12037 (E6-L13)
   */
  readonly exodusCwd?: string;
}

export interface CleoRuntime {
  /**
   * Open (or reuse) the project-scope `cleo.db` at the given path.
   *
   * The path may be relative or absolute — it is normalized via
   * `path.resolve()` before keying. The path MUST resolve to a project's
   * canonical `cleo.db` file (use {@link resolveDualScopeDbPath} to compute
   * it from a project root directory).
   *
   * Concurrent calls for the same normalized path single-flight — all callers
   * receive the same {@link ProjectStore} instance unless `dedicated: true`
   * was passed.
   *
   * @param dbPath - Absolute or relative path to the project's `cleo.db`.
   *   Normalized via `path.resolve()` before keying.
   * @param options - Optional open mode (e.g. `{ dedicated: true }`).
   * @returns A typed {@link ProjectStore} bound to the requested path.
   */
  openProject(dbPath: string, options?: CleoRuntimeOpenOptions): Promise<ProjectStore>;

  /**
   * Open (or reuse) the global-scope `cleo.db`. The path is resolved
   * internally via {@link getCleoHome}.
   *
   * Concurrent calls single-flight — all callers receive the same
   * {@link GlobalStore} instance unless `dedicated: true`.
   *
   * @param options - Optional open mode (e.g. `{ dedicated: true }`).
   * @returns A typed {@link GlobalStore} bound to the global scope.
   */
  openGlobal(options?: CleoRuntimeOpenOptions): Promise<GlobalStore>;

  /**
   * Open (or reuse) a global-scope `cleo.db` at an EXPLICIT path, bypassing the
   * `getCleoHome()` resolver.
   *
   * The path-aware sibling of {@link openGlobal}, mirroring
   * {@link openProject}. Exists for domains whose lifecycle API accepts an
   * explicit on-disk path — notably the skills registry's test-sandbox
   * `{ path }` override — so those opens still flow through ONE registry
   * instead of a private cache.
   *
   * Keyed as `global::<normalized path>`, so a sandbox file and the canonical
   * global `cleo.db` are distinct entries that never collide.
   *
   * @param dbPath - Absolute or relative path to a global-scope `cleo.db`.
   *   Normalized via `path.resolve()` before keying.
   * @param options - Optional open mode (e.g. `{ dedicated: true }`).
   * @returns A typed {@link GlobalStore} bound to the requested path.
   *
   * @task T12039 (E6-L15)
   */
  openGlobalAt(dbPath: string, options?: CleoRuntimeOpenOptions): Promise<GlobalStore>;

  /**
   * Close and evict a single project entry from the registry. The
   * underlying dual-scope handle is closed (evicted from the chokepoint
   * cache) and this project is removed from the registry map. Other
   * projects and the global scope are unaffected.
   *
   * If the project is mid-initialization, the in-flight open is cancelled:
   * its acquired handle is closed and its promise rejects.
   *
   * Idempotent — a path not in the registry is a no-op.
   *
   * @param dbPath - The path previously passed to {@link openProject}.
   *   Normalized internally.
   */
  closeProject(dbPath: string): void;

  /**
   * Close and evict every entry in the registry. Disposes all project
   * handles and the global handle if open. Cancels any in-flight opens.
   * Safe to call multiple times.
   */
  closeAll(): void;

  /**
   * The set of composite registry keys (`scope::normalizedDbPath`)
   * currently tracked by this runtime. The key format matches the
   * internal scope-qualified cache key and distinguishes a project
   * path from a global path that happens to share the same spelling.
   *
   * Read-only snapshot — concurrent opens/closes may race the snapshot.
   */
  readonly openPaths: ReadonlySet<string>;
}

/**
 * Opaque identity tag carried by every store for stale-safe close.
 */
type EntryId = number;

/**
 * Internal mutable state for a single runtime entry.
 */
interface RuntimeEntry {
  id: EntryId;
  store: ProjectStore | GlobalStore | null;
  initPromise: Promise<ProjectStore | GlobalStore> | null;
  /** The operation the initializing open ran under, if any (T13552). */
  execution?: OperationExecutionContext;
}

/**
 * Error thrown when a runtime entry is cancelled during initialization
 * (e.g. {@link CleoRuntime.closeProject} called while an open is in flight).
 */
class EntryCancelledError extends Error {
  constructor(scope: DualScope, dbPath: string) {
    super(`CleoRuntime entry cancelled during initialization: ${scope}::${dbPath}`);
    this.name = 'EntryCancelledError';
  }
}

/**
 * Thrown when the post-await liveness reacquisition exhausts its bounded
 * retries — two consecutive opens returned a dead handle. The caller can
 * distinguish a transient liveness loss (one retry succeeds) from a
 * persistent failure (both handles dead).
 *
 * @task T12036 (E6-L12)
 */
class LivenessExhaustedError extends Error {
  constructor(scope: DualScope, dbPath: string) {
    super(`CleoRuntime liveness exhausted after bounded reacquisition: ${scope}::${dbPath}`);
    this.name = 'LivenessExhaustedError';
  }
}

/**
 * Concrete implementation of the {@link CleoRuntime} store registry.
 *
 * Maintains a private `Map<string, RuntimeEntry>` keyed by the scope-qualified
 * composite `${scope}::${normalizedDbPath}`. Each call to {@link openProject}
 * or {@link openGlobal} flows through the existing dual-scope chokepoint
 * ({@link openDualScopeDbAtPath}) so migrations, pragmas, and the singleton
 * `_cache` are shared — the runtime adds explicit per-entry wrapping, identity
 * tracking, and scoped disposal on top.
 *
 * ## Key invariants
 *
 * 1. **Scope-qualified keys** — `'project::/abs/path'` and
 *    `'global::/abs/path'` are distinct keys even when the path is the same
 *    string. A `GlobalStore` can never be cast to a `ProjectStore` via a
 *    key collision.
 * 2. **Entry identity** — every entry carries a monotonically-increasing `id`.
 *    After `await openDualScopeDbAtPath`, the init publishes ONLY when the
 *    current entry's `id` still matches. If another call (close/re-open)
 *    replaced the entry, the acquired handle is closed and the init rejects.
 * 3. **Stale-safe close** — each store records its entry `id`. `close()` only
 *    evicts the registry entry when its `id` still matches; an old stale close
 *    is a no-op.
 * 4. **Cache-hit liveness** — before returning a cached store, the runtime
 *    checks {@link ProjectStore.isOpen} / {@link GlobalStore.isOpen}
 *    (which delegates to {@link DualScopeDbHandle.isOpen}, a typed getter
 *    reflecting the underlying `DatabaseSync.isOpen`). A handle closed
 *    externally (e.g. `_resetDualScopeDbCache`) is evicted and re-opened.
 * 5. **Path normalization** — all paths are normalized via `path.resolve()`
 *    before keying, so `/path/./to/db` and `/path/to/db` share one entry.
 * 6. **Dedicated mode** — passing `{ dedicated: true }` opens a second
 *    `DatabaseSync` connection (WAL-allowed) that bypasses the shared cache.
 *    Dedicated stores are NOT registered or tracked; the caller is responsible
 *    for closing them.
 *
 * @task T12036 (E6-L12)
 */
class CleoRuntimeImpl implements CleoRuntime {
  private readonly _registry = new Map<string, RuntimeEntry>();
  private _nextId: EntryId = 0;

  /**
   * Injectable opener function. Defaults to {@link openDualScopeDbAtPath}.
   * Tests override this to return a pre-closed handle for exercising the
   * post-await liveness branch. Not part of the public {@link CleoRuntime}
   * interface.
   */
  openDualScopeFn: typeof openDualScopeDbAtPath = openDualScopeDbAtPath;

  /** @inheritdoc */
  get openPaths(): ReadonlySet<string> {
    return new Set(this._registry.keys());
  }

  /** @inheritdoc */
  async openProject(dbPath: string, options?: CleoRuntimeOpenOptions): Promise<ProjectStore> {
    const normalized = resolve(dbPath);
    if (options?.dedicated) {
      const handle = await openDualScopeDbAtPath('project', normalized, options?.exodusCwd, {
        dedicated: true,
      });
      return this.buildStore('project', handle, 0) as ProjectStore;
    }
    return this.openEntry('project', normalized, 0, options?.exodusCwd) as Promise<ProjectStore>;
  }

  /** @inheritdoc */
  async openGlobal(options?: CleoRuntimeOpenOptions): Promise<GlobalStore> {
    const dbPath = resolveDualScopeDbPath('global');
    const normalized = resolve(dbPath);
    if (options?.dedicated) {
      const handle = await openDualScopeDbAtPath('global', normalized, options?.exodusCwd, {
        dedicated: true,
      });
      return this.buildStore('global', handle, 0) as GlobalStore;
    }
    return this.openEntry('global', normalized, 0, options?.exodusCwd) as Promise<GlobalStore>;
  }

  /** @inheritdoc */
  async openGlobalAt(dbPath: string, options?: CleoRuntimeOpenOptions): Promise<GlobalStore> {
    const normalized = resolve(dbPath);
    if (options?.dedicated) {
      const handle = await openDualScopeDbAtPath('global', normalized, options?.exodusCwd, {
        dedicated: true,
      });
      return this.buildStore('global', handle, 0) as GlobalStore;
    }
    return this.openEntry('global', normalized, 0, options?.exodusCwd) as Promise<GlobalStore>;
  }

  /** @inheritdoc */
  closeProject(dbPath: string): void {
    const normalized = resolve(dbPath);
    this.closeEntry('project', normalized);
  }

  /** @inheritdoc */
  closeAll(): void {
    // Snapshot keys: closeEntry mutates the map during iteration.
    for (const key of [...this._registry.keys()]) {
      try {
        this.closeEntryByKey(key);
      } catch {
        // Continue closing remaining entries.
      }
    }
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  /**
   * Open (or reuse) a scoped entry. All five key invariants are enforced
   * on this single code path.
   *
   * @param depth - Reacquisition depth guard. Starts at 0; capped at 1.
   *   When the post-await liveness check finds a dead handle, the bounded
   *   retry calls this with `depth + 1`. A second dead handle at depth 1
   *   throws {@link LivenessExhaustedError} instead of recursing further.
   */
  private async openEntry(
    scope: DualScope,
    dbPath: string,
    depth = 0,
    /**
     * Forwarded to the chokepoint as `exodusCwd` so a runtime open arms the
     * exodus-on-open legacy-fleet auto-migration exactly like
     * {@link openDualScopeDb} does. NOT part of the registry key — the key is
     * the canonical path this cwd already resolved to (T12037).
     */
    exodusCwd?: string,
  ): Promise<ProjectStore | GlobalStore> {
    const key = cacheKey(scope, dbPath);

    // ── Cache-hit liveness (invariant 4) ─────────────────────────────────
    const existing = this._registry.get(key);
    if (existing) {
      if (existing.initPromise) {
        try {
          return await existing.initPromise;
        } catch (error) {
          // A cancelled or expired initializer's deadline is not this caller's:
          // a live waiter gets its own attempt, as the chokepoint does (T13552).
          const own = worktreeScope.getStore()?.execution;
          own?.assertActive();
          if (existing.execution?.signal.aborted && existing.execution !== own) {
            if (this._registry.get(key) === existing) this._registry.delete(key);
            return this.openEntry(scope, dbPath, depth, exodusCwd);
          }
          throw error;
        }
      }
      if (existing.store?.isOpen) {
        return existing.store;
      }
      // Handle was closed externally — evict and re-open.
      this._registry.delete(key);
    }

    // ── Placeholder with identity (invariant 2) ──────────────────────────
    const entryId = ++this._nextId;
    let initResolve!: (store: ProjectStore | GlobalStore) => void;
    let initReject!: (err: unknown) => void;
    const initPromise = new Promise<ProjectStore | GlobalStore>((resolve, reject) => {
      initResolve = resolve;
      initReject = reject;
    });

    const execution = worktreeScope.getStore()?.execution;
    this._registry.set(key, {
      id: entryId,
      store: null,
      initPromise,
      ...(execution ? { execution } : {}),
    });

    // Evict on failure so a transient error doesn't poison.
    initPromise.catch(() => {
      const placeholder = this._registry.get(key);
      if (placeholder?.initPromise === initPromise) {
        this._registry.delete(key);
      }
    });

    try {
      // Dispatch on scope literal so the overloaded opener resolves to the
      // correct typed return. The union `DualScope` cannot satisfy either
      // literal overload directly.
      const dualHandle =
        scope === 'project'
          ? await this.openDualScopeFn('project', dbPath, exodusCwd)
          : await this.openDualScopeFn('global', dbPath, exodusCwd);

      // ── Publish only if THIS init is still current (invariant 2) ───────
      const current = this._registry.get(key);
      if (!current || current.id !== entryId) {
        // Cancelled during init. Do NOT close dualHandle — a replacement
        // entry for the same scope/key may be awaiting the same in-flight
        // chokepoint promise. The handle stays in the shared cache; the
        // replacement inherits it live.
        throw new EntryCancelledError(scope, dbPath);
      }

      // ── Post-await liveness (invariant 4b) ─────────────────────────
      // The chokepoint resolved with a live handle, but an external close
      // (e.g. _resetDualScopeDbCache or a test-injected dead-handle opener)
      // between the await and this publish can kill it. If the handle is
      // dead, close it (evict from cache), delete the placeholder, and
      // perform ONE bounded reacquisition.
      if (!dualHandle.isOpen) {
        dualHandle.close();
        this._registry.delete(key);

        if (depth >= 1) {
          throw new LivenessExhaustedError(scope, dbPath);
        }

        const retryStore = await this.openEntry(scope, dbPath, depth + 1, exodusCwd);
        initResolve(retryStore);
        return retryStore;
      }

      const store = this.buildStore(scope, dualHandle, entryId);
      current.store = store;
      current.initPromise = null;
      initResolve(store);
      return store;
    } catch (err) {
      initReject(err);
      throw err;
    }
  }

  /**
   * Build a typed {@link ProjectStore} or {@link GlobalStore} from a
   * {@link DualScopeDbHandle}. The store's `close()` is stale-safe
   * (invariant 3): it only evicts the registry entry when the entry's
   * identity still matches.
   */
  private buildStore(
    scope: DualScope,
    dualHandle: DualScopeDbHandle,
    entryId: EntryId,
  ): ProjectStore | GlobalStore {
    const dbPath = dualHandle.dbPath;
    const identity = dualHandle.identity;
    const exodusAbort = dualHandle.exodusAbort;
    const key = cacheKey(scope, dbPath);

    if (scope === 'project') {
      const store: ProjectStore = {
        scope: 'project',
        dbPath,
        identity,
        db: dualHandle.db as CleoProjectDb,
        get isOpen() {
          return dualHandle.isOpen;
        },
        exodusAbort,
        close: () => {
          dualHandle.close();
          this.cleanupEntry(key, entryId);
        },
      };
      return store;
    }

    const store: GlobalStore = {
      scope: 'global',
      dbPath,
      identity,
      db: dualHandle.db as CleoGlobalDb,
      get isOpen() {
        return dualHandle.isOpen;
      },
      exodusAbort,
      close: () => {
        dualHandle.close();
        this.cleanupEntry(key, entryId);
      },
    };
    return store;
  }

  /**
   * Conditionally evict a registry entry. Only deletes when the current
   * entry's identity still matches `entryId` — an old stale close is a no-op
   * (invariant 3).
   */
  private cleanupEntry(key: string, entryId: EntryId): void {
    const entry = this._registry.get(key);
    if (entry && entry.id === entryId) {
      this._registry.delete(key);
    }
  }

  /**
   * Close and evict a single scoped entry from the registry by composite
   * key. Cancels in-flight opens by deleting the placeholder entry — the
   * in-flight init detects the missing/id-mismatched entry and rejects
   * after its `await` resolves (invariant 2).
   */
  private closeEntry(scope: DualScope, dbPath: string): void {
    this.closeEntryByKey(cacheKey(scope, dbPath));
  }

  /**
   * Close and evict a single entry by composite registry key.
   */
  private closeEntryByKey(key: string): void {
    const entry = this._registry.get(key);
    if (!entry) return;
    // Delete FIRST so in-flight inits observe a missing entry
    // (invariant 2 — cancellation). Even if the store close below throws,
    // the entry is gone — the caller won't get it back and the dual-scope
    // chokepoint cache still owns the SQLite close.
    this._registry.delete(key);
    if (entry.store) {
      try {
        entry.store.close();
      } catch {
        // Close is best-effort; the entry is already evicted.
      }
    }
  }
}

/**
 * Override the dual-scope opener function used by the given
 * {@link CleoRuntime} instance. Tests inject a custom opener to return a
 * pre-closed handle, exercising the post-await liveness and bounded-
 * reacquisition code paths.
 *
 * The injected function receives the same `(scope, dbPath)` signature as
 * {@link openDualScopeDbAtPath} and must return a
 * {@link DualScopeDbHandle}. Only non-dedicated opens (
 * {@link CleoRuntime.openProject} and {@link CleoRuntime.openGlobal}
 * without `{ dedicated: true }`) are affected. Dedicated opens always
 * call {@link openDualScopeDbAtPath} directly — a custom opener can
 * never turn a dedicated store into a cached/shared store.
 *
 * Pass `undefined` to restore the default (`openDualScopeDbAtPath`).
 *
 * @param runtime - The runtime instance to configure.
 * @param fn - The opener to use, or `undefined` to reset.
 *
 * @internal Test seam; imported directly from this module, not the barrel.
 */
export function setRuntimeOpenFn(
  runtime: CleoRuntime,
  fn: typeof openDualScopeDbAtPath | undefined,
): void {
  (runtime as CleoRuntimeImpl).openDualScopeFn = fn ?? openDualScopeDbAtPath;
}

/**
 * Create a new {@link CleoRuntime} store registry.
 *
 * The returned runtime is the explicit composition root for project and
 * global database entries. Use {@link CleoRuntime.openProject} to open a
 * project's `cleo.db` at a canonical path, and {@link CleoRuntime.openGlobal}
 * for the global scope. Closing a project via {@link CleoRuntime.closeProject}
 * or the store's own `close()` disposes only that entry.
 *
 * ## Cross-runtime behavior
 *
 * Two separate runtime instances SHARE the **process-global dual-scope
 * handle cache** (`_cache`). Closing a store in one runtime closes the
 * shared `DatabaseSync` — another runtime referencing the same path
 * will observe a closed connection. The **cache-hit liveness** check in
 * this runtime reacquires a fresh handle on the next `openProject`/
 * `openGlobal`. This is by design: the runtime owns **entry lifecycle**,
 * not the underlying connection. Use a dedicated connection for isolation.
 *
 * @returns A fresh {@link CleoRuntime} instance with an empty registry.
 *
 * @example
 * ```ts
 * import { createCleoRuntime, resolveDualScopeDbPath } from '@cleocode/core/db';
 *
 * const runtime = createCleoRuntime();
 * const projectA = await runtime.openProject(resolveDualScopeDbPath('project', '/path/to/projA'));
 * const projectB = await runtime.openProject(resolveDualScopeDbPath('project', '/path/to/projB'));
 * // projectA and projectB are distinct, independent handles.
 * projectA.close(); // Only closes projectA; projectB and any global handle are intact.
 * ```
 *
 * @task T12036 (E6-L12)
 * @epic T11249 (E6)
 * @saga T11242
 */
export function createCleoRuntime(): CleoRuntime {
  return new CleoRuntimeImpl();
}

// ── Idempotent write helpers (E4-T2 · T11513) ───────────────────────────────

import type { InferInsertModel } from 'drizzle-orm';
import type { SQLiteTableWithColumns, TableConfig } from 'drizzle-orm/sqlite-core';

/**
 * Attempt to insert `row` into `table`. If a row with the same value for
 * `keyColumn` already exists (UNIQUE conflict), the insert is silently skipped.
 *
 * Wraps Drizzle v1's `.onConflictDoNothing()` to provide a type-safe,
 * retry-safe idempotent insert for tables that carry an `idempotency_key`
 * column or any other UNIQUE column.
 *
 * @param db - The Drizzle database handle (project or global scope).
 * @param table - The Drizzle table reference from the consolidated schema.
 * @param row - The row data to insert (all required columns).
 * @param _keyColumn - The column name to conflict on (informational; the
 *   conflict resolution is applied table-wide via `.onConflictDoNothing()`).
 *   Pass the column name as a hint for documentation purposes.
 * @returns The number of rows actually inserted (0 or 1).
 *
 * Refuses the write (throws {@link ExodusAbortWriteUnsafeError}) when a prior
 * exodus-on-open aborted in this process (T11828 · DHQ-059) — these helpers are
 * the consolidated-schema MUTATION primitives, so the guard is write-only and
 * never affects read paths.
 *
 * Derives the writer-lease identity from the DB handle itself via
 * {@link resolveDbIdentity} — the identity was registered at
 * {@link DualScopeDbHandle} construction, so a caller cannot pair file-A
 * identity with file-B DB (T12042).
 *
 * @example
 * ```ts
 * import { tasksTasksTable } from '@cleocode/core/store/schema/cleo-project';
 * const inserted = await insertIdempotent(db, tasksTasksTable, newTask, 'idempotencyKey');
 * ```
 *
 * @task T11513 (E4-T2)
 * @task T11828 (write-side exodus-abort guard)
 * @task T12042 (E6-L12b — exact DB-bound identity)
 * @epic T11247 (E4)
 * @saga T11242
 */
export async function insertIdempotent<TTable extends SQLiteTableWithColumns<TableConfig>>(
  // biome-ignore lint/suspicious/noExplicitAny: accepts both project and global schema handles
  db: NodeSQLiteDatabase<any>,
  table: TTable,
  row: InferInsertModel<TTable>,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _keyColumn: string,
): Promise<number> {
  await assertNoExodusRefusal(db);
  const identity = resolveDbIdentity(db);
  return withWriterLease(
    identity.scope,
    'tasks',
    async () => {
      const result = await db.insert(table).values(row).onConflictDoNothing().returning();
      return result.length;
    },
    { dbPath: identity.dbPath },
  );
}

/**
 * Upsert `row` into `table`, updating all non-key columns when a row with
 * the same `keyColumn` value already exists.
 *
 * Wraps Drizzle v1's `.onConflictDoUpdate()` for retry-safe upsert semantics.
 *
 * @param db - The Drizzle database handle.
 * @param table - The Drizzle table reference.
 * @param row - The row data to insert or update.
 * @param keyColumn - The conflict-target column name (must be a UNIQUE or
 *   PRIMARY KEY column on the table).
 * @param conflictTarget - The column reference used as the `.target` for
 *   `.onConflictDoUpdate()`. Pass the Drizzle column reference (e.g.
 *   `table.idempotencyKey`).
 * @param set - The columns to update on conflict. If omitted, all columns
 *   in `row` are used as the update set.
 * @returns The number of rows inserted or updated (always 1).
 *
 * Refuses the write (throws {@link ExodusAbortWriteUnsafeError}) when a prior
 * exodus-on-open aborted in this process (T11828 · DHQ-059) — write-only guard.
 *
 * Derives the writer-lease identity from the DB handle itself via
 * {@link resolveDbIdentity} (T12042 — exact DB-bound identity, no fallback).
 *
 * @example
 * ```ts
 * await upsertIdempotent(db, tasksTasksTable, updatedTask, 'idempotencyKey',
 *   tasksTasksTable.idempotencyKey);
 * ```
 *
 * @task T11513 (E4-T2)
 * @task T11828 (write-side exodus-abort guard)
 * @task T12042 (E6-L12b — exact DB-bound identity)
 * @epic T11247 (E4)
 * @saga T11242
 */
export async function upsertIdempotent<TTable extends SQLiteTableWithColumns<TableConfig>>(
  // biome-ignore lint/suspicious/noExplicitAny: accepts both project and global schema handles
  db: NodeSQLiteDatabase<any>,
  table: TTable,
  row: InferInsertModel<TTable>,
  /** The conflict-target column name (informational hint for callers). */
  _keyColumn: string,
  // biome-ignore lint/suspicious/noExplicitAny: column reference type varies by table
  conflictTarget: any,
  set?: Partial<InferInsertModel<TTable>>,
): Promise<number> {
  await assertNoExodusRefusal(db);
  const identity = resolveDbIdentity(db);
  return withWriterLease(
    identity.scope,
    'tasks',
    async () => {
      const updateSet = set ?? row;
      const result = await db
        .insert(table)
        .values(row)
        .onConflictDoUpdate({
          target: conflictTarget,
          // biome-ignore lint/suspicious/noExplicitAny: updateSet shape varies by table; type-safe at call sites
          set: updateSet as any,
        })
        .returning();
      return result.length;
    },
    { dbPath: identity.dbPath },
  );
}
