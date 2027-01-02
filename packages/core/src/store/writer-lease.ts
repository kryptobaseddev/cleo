/**
 * **DbWriterLease** — single in-process writer-lease arbitration over a persisted
 * SQLite row (T11627 ST-2 · local-mode engine).
 *
 * Heals the T5158 multi-writer corruption (`E_NOT_INITIALIZED` / `E_INTERNAL` on
 * the consolidated `cleo.db`) **while the supervisor daemon stays DISABLED in
 * production** by serializing writers through a `BEGIN IMMEDIATE` claim transaction
 * against a persisted `_writer_leases` row, fenced by an epoch-CAS. The supervisor
 * (ST-5, daemon-on) and Node (this module, daemon-off) share the SAME arbitration
 * primitive and row format — IPC is a coordination optimization over the persisted
 * source-of-truth, never a second source.
 *
 * ## Modes ({@link resolveLeaseMode})
 *
 * `CLEO_WRITER_LEASE_MODE` ∈ `{ supervisor | local | off | require }`, default
 * `local`:
 *
 * - `local` — Node arbitrates the row directly. No IPC. **Heals T5158 with the
 *   daemon off** (the shipping config). DEFAULT.
 * - `supervisor` — would prefer IPC to the supervisor; in ST-2 (no IPC client
 *   wired) it transparently behaves as `local`, logging the demotion once.
 * - `off` — pure pass-through: {@link withWriterLease} just runs `fn` under the
 *   existing `busy_timeout=30000`. Byte-identical to pre-lease behaviour. Rollback
 *   escape hatch.
 * - `require` — strict: an acquire that cannot take the row throws
 *   `E_LEASE_UNAVAILABLE`. No fallback.
 *
 * `busy_timeout=30000` (SSoT in `specs/sqlite-pragmas.json`) backstops every
 * `BEGIN IMMEDIATE`, so a contended claim degrades to today's bounded wait rather
 * than a hang in any mode.
 *
 * ## Re-entrancy
 *
 * A process-local grant memo (`Map<\`${scope}::${lane}\`, { handle, refcount }>`)
 * memoizes the active grant so a nested same-lane write in the SAME process shares
 * one lease (`refcount++` + the row's `reentrancy_depth++`) instead of re-running
 * the claim txn — no second `BEGIN IMMEDIATE`, no IPC. `release()` decrements; the
 * row is freed (`active = 0`) at depth 0.
 *
 * ## DB Open Guard (Gate 3)
 *
 * This module lives under `packages/core/src/store/**`, which is inside the Gate-3
 * raw-open allowlist (the DB chokepoint). It obtains the native handle via
 * {@link openDualScopeDb} (no new raw `new DatabaseSync(`) and runs raw
 * `BEGIN IMMEDIATE` claim/reclaim/release transactions on it.
 *
 * ## Cold-open seam (T11627 ST-3 · Seam 0 — the T5158 heal)
 *
 * {@link withColdOpenLease} leases the `dual-scope-db.ts` cold-open critical
 * section (`reconcileJournal` + `migrateWithRetry` + the exodus-on-open hook)
 * against the SAME native handle the open just created — it does NOT route through
 * the default resolver (which would re-enter `openDualScopeDb` and recurse). It
 * idempotently bootstraps the lease tables on that handle FIRST (the full
 * migration that creates them runs INSIDE the leased section), so exactly one
 * process per scope runs the migrate/reconcile write-txn while peers
 * `BEGIN IMMEDIATE`-queue and then observe a ready DB. This is the heal that ships
 * with the supervisor daemon disabled.
 *
 * @module
 * @task T11627
 * @epic T11625
 * @see ./writer-lease-schema.ts — the drizzle table decls + bootstrap index assertion
 * @see ./dual-scope-db.ts — the open chokepoint this engine routes through (Seams 0 & 1)
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LeaseLane, LeaseScope } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import { boundedExecOptions, resolveStableDeviceIdPath } from '@cleocode/paths';
import { CleoError } from '../errors.js';
import { getLogger } from '../logger.js';
import { pushWarning } from '../output.js';
import { observeOperation } from './background-ops.js';
import {
  getDualScopeNativeDb,
  openDualScopeDb,
  openDualScopeDbAtPath,
  resolveDualScopeDbPath,
} from './dual-scope-db.js';
import { estimateProcessStartMs, probePidLiveness, procStatStartTicks } from './pid-alive.js';
import { getDbSyncConstructor, openNativeDatabase } from './sqlite-native.js';
import { installSchemaWriteGuard } from './worktree-build-guard.js';
import {
  assertWriterLeaseActiveIndexPresent,
  WRITER_LEASES_ACTIVE_INDEX,
  WRITER_LEASES_TABLE,
  WRITER_QUEUE_TABLE,
} from './writer-lease-schema.js';

// Re-export the canonical scope/lane types so consumers can import them from the
// engine surface without reaching into @cleocode/contracts directly.
export type { LeaseLane, LeaseScope } from '@cleocode/contracts';

/**
 * The writer-lease arbitration mode. Resolved once at process start from
 * `CLEO_WRITER_LEASE_MODE`; default `'local'`.
 */
export type LeaseMode = 'supervisor' | 'local' | 'off' | 'require';

/**
 * A held writer-lease grant. Returned by {@link acquireWriterLease}; passed to the
 * callback of {@link withWriterLease}.
 */
export interface LeaseHandle {
  /** Scoped cleanup could not update its original handle; persisted ownership awaits TTL recovery. */
  readonly cleanupPending?: boolean;
  /** The cleo.db scope this lease arbitrates within. */
  readonly scope: LeaseScope;
  /** The write lane this lease arbitrates within the scope. */
  readonly lane: LeaseLane;
  /**
   * The epoch fence assigned to this grant. A write whose epoch no longer matches
   * the row (the lease was reclaimed) must fail rather than corrupt
   * (`E_WRITER_LEASE_STALE`).
   */
  readonly epoch: number;
  /**
   * Release the lease. Decrements the process-local refcount and the row's
   * `reentrancy_depth`; frees the row (`active = 0`) and stops the heartbeat at
   * depth 0. Idempotent — a second call is a no-op.
   */
  release(): Promise<void>;
  /**
   * Advance the lease heartbeat (`heartbeat_at = now`) under the epoch guard. A
   * reclaimed holder's heartbeat no-ops. Called automatically by the internal
   * timer; exposed for callers that want to assert liveness mid-batch.
   */
  heartbeat(): void;
}

/** Options accepted by {@link withWriterLease} / {@link acquireWriterLease}. */
export interface LeaseAcquireOptions {
  /** Shared caller lifetime; scoped acquisition requires an explicit dbPath and never degrades after cancellation. */
  execution?: OperationExecutionContext;
  /** Advisory priority — lower acquires sooner. `0` = highest. Default `100`. */
  priority?: number;
  /** Lease time-to-live in milliseconds. Default {@link DEFAULT_TTL_MS}. */
  ttlMs?: number;
  /**
   * When true (default), a nested same-(scope,dbPath,lane) acquire in this process
   * re-enters the existing grant (refcount++) instead of contending. When false,
   * a nested acquire is forced to take a fresh row (used only by tests exercising
   * cross-holder contention within one process).
   */
  reentrant?: boolean;
  /**
   * Pin the lease to a SPECIFIC cleo.db file path. When omitted the
   * canonical scope→path resolver is used. The path is normalized via
   * `path.resolve()` before memo-keying so alias paths share one grant
   * row (T12042 Finding 4). The chokepoint write primitives resolve
   * identity from their exact DB handle via {@link resolveDbIdentity},
   * not from a process-global registry.
   */
  dbPath?: string;
}

/** Default lease TTL — aligned to `busy_timeout=30000` (specs/sqlite-pragmas.json). */
export const DEFAULT_TTL_MS = 30_000;

/** Default advisory priority (lower acquires sooner). */
const DEFAULT_PRIORITY = 100;

/** The cold-open schema-bootstrap priority (highest). */
export const SCHEMA_BOOTSTRAP_PRIORITY = 0;

/** Max wall-clock a single acquire will spin before giving up (ms). */
const ACQUIRE_DEADLINE_MS = 30_000;

/** Lease TTL of a cold open, unless it extends its claim (ms). */
export const COLD_OPEN_TTL_MS = 60_000;

/** Backoff between contended claim retries (ms). */
const CLAIM_RETRY_DELAY_MS = 25;

/**
 * Lazily-memoized module logger.
 *
 * Constructed on first use rather than at import time. A top-level
 * `getLogger(...)` call executes the `'../logger.js'` factory during module
 * initialization, which — when this module is pulled into a test's mocked
 * import graph via `dual-scope-db.ts` → `writer-lease.ts` — reaches a
 * `vi.mock('../../logger.js')` factory before its module-scoped spy `const` has
 * been initialized, throwing a TDZ `ReferenceError`. Deferring the call to the
 * first log site keeps import-time side-effect-free and matches the
 * call-inside-function pattern used by `dual-scope-db.ts` and
 * `brain-writer-thread.ts`.
 *
 * @task T11627
 */
let _log: ReturnType<typeof getLogger> | null = null;
function log(): ReturnType<typeof getLogger> {
  if (_log === null) _log = getLogger('writer-lease');
  return _log;
}

// ── Mode resolution ───────────────────────────────────────────────────────────

let _cachedMode: LeaseMode | null = null;
let _supervisorDemotionLogged = false;

/**
 * Resolve the writer-lease mode from `CLEO_WRITER_LEASE_MODE`, once per process.
 *
 * Unknown / unset values resolve to `'local'` — the production-safe default while
 * the supervisor daemon is disabled.
 *
 * @returns The resolved {@link LeaseMode}.
 *
 * @task T11627
 */
export function resolveLeaseMode(): LeaseMode {
  if (_cachedMode !== null) return _cachedMode;
  const raw = process.env.CLEO_WRITER_LEASE_MODE;
  switch (raw) {
    case 'supervisor':
    case 'local':
    case 'off':
    case 'require':
      _cachedMode = raw;
      break;
    default:
      _cachedMode = 'local';
      break;
  }
  return _cachedMode;
}

/**
 * The mode actually used for arbitration. `supervisor` demotes to `local` in ST-2
 * because the IPC client is not wired yet — a dead/absent arbiter must never
 * deadlock a write. Logged once.
 */
function effectiveMode(): Exclude<LeaseMode, 'supervisor'> {
  const mode = resolveLeaseMode();
  if (mode === 'supervisor') {
    if (!_supervisorDemotionLogged) {
      _supervisorDemotionLogged = true;
      log().info(
        'CLEO_WRITER_LEASE_MODE=supervisor but no IPC client is wired (ST-2); ' +
          'demoting to local-mode arbitration for the process lifetime.',
      );
    }
    return 'local';
  }
  return mode;
}

/**
 * Reset cached process-global state (mode + demotion flag + grant memo). Tests
 * only — production resolves these once and never resets.
 *
 * @internal
 */
export function _resetWriterLeaseStateForTest(): void {
  _cachedMode = null;
  _supervisorDemotionLogged = false;
  _grantMemo.clear();
  _inflightAcquire.clear();
  _blockedSince.clear();
  _warnedHolders.clear();
  _announcedWaits.clear();
  _nativeDbResolver = defaultNativeDbResolver;
  _dbPathResolver = resolveDualScopeDbPath;
}

// ── Native handle resolution (test-injectable) ────────────────────────────────

/**
 * A resolved lease target: the native `cleo.db` handle for a scope PLUS the
 * absolute on-disk path that physically distinguishes it.
 *
 * The lease scope key is the EXISTING `cacheKey(scope, dbPath)` composite
 * (`${scope}::${dbPath}`), so two DIFFERENT project files opened in one process
 * are DISTINCT lease scopes (spec §6 Seam 0). Keying the grant memo + the
 * resolver on the abstract scope LABEL alone would mis-share an in-process grant
 * across two projects and route the second project's lease writes to the
 * cwd-default file. `dbPath` closes that latent cross-project gap.
 */
export interface LeaseTarget {
  /** The native `DatabaseSync` handle for the scope's `cleo.db`. */
  readonly native: DatabaseSync;
  /** The absolute on-disk path of that `cleo.db` (the lease-scope discriminator). */
  readonly dbPath: string;
}

/**
 * Resolver that yields the native handle + path for a scope's `cleo.db`. When
 * `dbPath` is supplied the resolver MUST open THAT file (an explicit-path lease,
 * e.g. a second project's cleo.db); otherwise it resolves the cwd-default
 * canonical path for the scope. Scoped callers forward their original lifetime;
 * a custom resolver must honor it to promise no late native opens.
 */
export type NativeDbResolver = (
  scope: LeaseScope,
  dbPath?: string,
  execution?: OperationExecutionContext,
) => Promise<LeaseTarget>;

/**
 * Default resolver: route through the dual-scope chokepoint so the lease
 * migration is applied (tables + raw partial-unique index), then extract the
 * native handle drizzle holds on `$client` together with the handle's resolved
 * `dbPath` (the lease-scope discriminator). When an explicit `dbPath` is supplied
 * the cached path-aware opener is used so the lease row lands in THAT file (the
 * multi-project-in-one-process case — Finding 1).
 */
const defaultNativeDbResolver: NativeDbResolver = async (scope, dbPath, execution) => {
  execution?.assertActive();
  const explicit =
    dbPath !== undefined && (execution !== undefined || dbPath !== resolveDualScopeDbPath(scope));
  // Scoped leases already carry the exact database resource. Forward their lifetime
  // directly through the existing opener API, avoiding the paths routing module's
  // nexus/store dependency chain. Legacy canonical opens retain their exodus hook.
  const handle = explicit
    ? scope === 'project'
      ? await openDualScopeDbAtPath('project', dbPath, undefined, { execution })
      : await openDualScopeDbAtPath('global', dbPath, undefined, { execution })
    : scope === 'project'
      ? await openDualScopeDb('project', undefined, { execution })
      : await openDualScopeDb('global', undefined, { execution });
  return { native: getDualScopeNativeDb(handle), dbPath: handle.dbPath };
};

/** Observe native resolution within the shared budget without pretending its opener was preempted. */
async function resolveLeaseTarget(
  scope: LeaseScope,
  dbPath: string,
  execution?: OperationExecutionContext,
): Promise<LeaseTarget> {
  execution?.assertActive();
  const pending = _nativeDbResolver(scope, dbPath, execution);
  if (!execution) return pending;
  const observed = await observeOperation(execution, pending);
  if (!observed.settled) {
    throw new Error(
      'Writer native resolution remains unresolved after operation cancellation; the opener may still finish',
      { cause: observed.reason },
    );
  }
  if (!observed.success) throw observed.error;
  execution.assertActive();
  return observed.value;
}

let _nativeDbResolver: NativeDbResolver = defaultNativeDbResolver;

/**
 * Override how the engine obtains a scope's native `cleo.db` handle + path. Tests
 * inject a temp-dir handle here so arbitration runs against an isolated fixture
 * with no supervisor and no canonical-path side effects.
 *
 * For backward-compatibility a resolver that returns a bare `DatabaseSync` is
 * accepted and adapted to a {@link LeaseTarget} whose `dbPath` is a stable
 * synthetic per-scope token (`test://<scope>`) — sufficient for single-file test
 * fixtures, which key one file per scope.
 *
 * @param resolver - The resolver to use, or `undefined` to restore the default.
 * @internal
 */
export function _setNativeDbResolverForTest(
  resolver:
    | ((
        scope: LeaseScope,
        dbPath?: string,
        execution?: OperationExecutionContext,
      ) => Promise<DatabaseSync | LeaseTarget>)
    | undefined,
): void {
  if (resolver === undefined) {
    _nativeDbResolver = defaultNativeDbResolver;
    return;
  }
  _nativeDbResolver = async (scope, dbPath, execution) => {
    const out = await resolver(scope, dbPath, execution);
    // Adapt a bare native handle to a LeaseTarget with a stable synthetic path.
    return 'native' in out ? out : { native: out, dbPath: dbPath ?? scopePathToken(scope) };
  };
  // Keep the (I/O-free) path resolver consistent with the injected native one so
  // the memo key derived before the resolver await matches the resolved target.
  _dbPathResolver = (scope) => scopePathToken(scope);
}

/** Stable synthetic dbPath token for a scope under a test resolver injection. */
function scopePathToken(scope: LeaseScope): string {
  return `test://${scope}`;
}

/**
 * Resolve the absolute dbPath for a scope WITHOUT opening the handle. Used to
 * build the memo key on the re-entrant fast path (before the native resolver
 * await). Defaults to the canonical scope→path resolver (deterministic, no I/O);
 * a test native-resolver injection swaps in the matching synthetic token so the
 * key built here equals the {@link LeaseTarget.dbPath} the resolver returns.
 */
let _dbPathResolver: (scope: LeaseScope) => string = resolveDualScopeDbPath;

// ── Process-local grant memo (C1 graft · refcounted re-entrancy) ───────────────

interface GrantEntry {
  handle: InternalLeaseHandle;
  refcount: number;
}

/**
 * `Map<\`${scope}::${dbPath}::${lane}\`, GrantEntry>` — the active grant per
 * (scope, dbPath, lane). Keyed on the EXISTING `cacheKey(scope, dbPath)` composite
 * (spec §6 Seam 0) so two DIFFERENT project files in one process are distinct
 * lease scopes — the in-process grant is NEVER mis-shared across projects.
 */
const _grantMemo = new Map<string, GrantEntry>();

/**
 * In-flight FIRST-acquisition promises per memo key (Finding 2 — single-flight).
 *
 * The re-entrant fast path memoizes the active grant, but the FIRST acquisition
 * resolves the native handle (`await _nativeDbResolver`) BEFORE writing the memo
 * entry. Two callers racing the first acquire would both observe an empty memo
 * across that await and both run the full claim path — the loser then spins the
 * whole acquire window and degrades to a lease-less write. This map makes the
 * first acquisition single-flight: concurrent callers await the SAME in-flight
 * acquire and share the resulting grant (refcount++), exactly like a nested
 * same-frame re-entry.
 */
const _inflightAcquire = new Map<string, Promise<LeaseHandle>>();

/**
 * Build the lease-scope memo key. Keyed on `${scope}::${dbPath}::${lane}` — the
 * `${scope}::${dbPath}` prefix is byte-equal to `cacheKey(scope, dbPath)` in
 * `dual-scope-db.ts` so the lease scope and the handle cache agree on identity.
 *
 * Every call site MUST pass a canonicalized dbPath — {@link canonicalizeDbPath}
 * is the single normalization boundary.
 */
function memoKey(scope: LeaseScope, dbPath: string, lane: LeaseLane): string {
  return `${scope}::${dbPath}::${lane}`;
}

/**
 * Normalize a dbPath for memo-key and resolver use before every lease operation.
 *
 * This is the SINGLE normalization boundary. Every public API that accepts or
 * constructs a dbPath (acquire, release, hasActiveGrant, assertWriterLeaseHeld)
 * runs the path through this function before constructing a memo key, so alias
 * filesystem paths produce byte-identical keys and test:// sentinels are
 * preserved as opaque virtual keys.
 *
 * Canonicalization rules:
 * - `test://*` / `sentinel://*` — URI-like test sentinels pass through
 *   unchanged (they are never filesystem paths).
 * - Everything else — normalized via `path.resolve()` so `/a/../a/cleo.db`
 *   and `/a/cleo.db` are byte-identical.
 *
 * @param dbPath - A raw dbPath from opts or an explicit parameter.
 * @returns A canonicalized path ready for memo-key construction.
 *
 * @task T12042 (E6-L12b · Finding 4 — alias normalization)
 */
function canonicalizeDbPath(dbPath: string): string {
  if (dbPath.startsWith('test://') || dbPath.startsWith('sentinel://')) {
    return dbPath;
  }
  return resolvePath(dbPath);
}

/**
 * Writer-lease identity: explicit scope and canonical dbPath.
 *
 * Replaces the removed process-global last-writer scope with explicit per-call
 * identity so concurrent project A, project B, and global writers cannot steal,
 * release, resolve, or close each other's lease identity. Every lease
 * acquire/release/renew/assert and cold-open path uses this same explicit
 * identity — a release for A must never affect B/global even when concurrent.
 *
 * Identity is IMMUTABLE after construction: it is frozen and bound to the
 * exact drizzle DB handle at {@link DualScopeDbHandle} construction time via
 * {@link registerDbIdentity}. Callers resolve it through
 * {@link resolveDbIdentity} — never construct one by hand.
 *
 * @task T12042 (E6-L12b)
 * @task T11627
 */
export interface WriterLeaseIdentity {
  /** The cleo.db scope this lease arbitrates within. */
  readonly scope: LeaseScope;
  /** Absolute canonical on-disk path to this scope's cleo.db (normalized). */
  readonly dbPath: string;
  /** Device captured when an existing file was bound; absent for abstract/unopened identities. */
  readonly fileDevice?: string;
  /** Inode captured with fileDevice, preserving the original open generation across replacement. */
  readonly fileInode?: string;
}

/**
 * Build a frozen {@link WriterLeaseIdentity} from scope + dbPath.
 *
 * The dbPath is normalized via `path.resolve()` before freezing — so alias paths
 * (`/a/../a/cleo.db`, `/a/cleo.db`) produce byte-identical identities and a
 * single memoized grant row. Callers MUST pass the identity through
 * {@link registerDbIdentity} to bind it to a concrete drizzle DB handle; the
 * chokepoint write primitives resolve identity from the handle itself.
 *
 * @param scope - The cleo.db scope.
 * @param dbPath - An absolute or relative path to the scope's cleo.db. Normalized
 *   via `path.resolve()` before freezing.
 * @returns A frozen, normalized identity, with device/inode when the file already exists.
 * @remarks Required schema ownership refuses identities without captured file provenance.
 * Missing abstract paths remain valid for legacy unscoped consumers; other stat errors propagate.
 *
 * @task T12042 (E6-L12b)
 */
export function makeWriterLeaseIdentity(scope: LeaseScope, dbPath: string): WriterLeaseIdentity {
  const path = resolvePath(dbPath);
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  return Object.freeze({
    scope,
    dbPath: path,
    ...(file ? { fileDevice: String(file.dev), fileInode: String(file.ino) } : {}),
  });
}

// ── DB-identity registry (typed WeakMap — immutable, concurrency-safe) ──────

/**
 * Maps a drizzle DB object to its immutable writer-lease identity. Keyed on the
 * EXACT drizzle DB object reference so two different projects' drizzle handles
 * are distinct keys — a caller cannot pair file-A identity with file-B DB.
 *
 * Typed `WeakMap<object, …>` because WeakMap keys must be non-primitive; the DB
 * handles are always objects. Unregistered lookups throw a descriptive error —
 * there is NO fallback, ambient cwd lookup, or compatibility shim.
 *
 * @task T12042 (E6-L12b)
 */
const _dbIdentityRegistry = new WeakMap<object, WriterLeaseIdentity>();

/**
 * Register a drizzle DB handle's immutable writer-lease identity.
 *
 * Called at {@link DualScopeDbHandle} construction time (both cached and
 * dedicated opens). Idempotent when the same DB handle is re-registered with
 * the SAME canonical identity (same scope AND same `dbPath`). Throws
 * `E_WRITER_LEASE_IDENTITY_MISMATCH` when the same DB handle is registered
 * with a DIFFERENT identity — a scope/path mismatch for the same handle is a
 * programming error.
 *
 * @param db - The drizzle DB handle (or any non-primitive key). Must be the
 *   exact same object reference that {@link resolveDbIdentity} will look up.
 * @param identity - The frozen identity built by {@link makeWriterLeaseIdentity}.
 * @throws {Error} When the handle was previously registered with a different
 *   scope or dbPath.
 *
 * @task T12042 (E6-L12b)
 */
export function registerDbIdentity(db: object, identity: WriterLeaseIdentity): void {
  const existing = _dbIdentityRegistry.get(db);
  if (existing) {
    if (
      existing.scope === identity.scope &&
      existing.dbPath === identity.dbPath &&
      (existing.fileDevice === undefined ||
        identity.fileDevice === undefined ||
        (existing.fileDevice === identity.fileDevice && existing.fileInode === identity.fileInode))
    ) {
      // Never upgrade a legacy path-only identity using a later filesystem observation.
      return; // idempotent — same canonical identity; original provenance remains immutable
    }
    throw new Error(
      'E_WRITER_LEASE_IDENTITY_MISMATCH: the same drizzle DB handle was ' +
        `previously registered as ${existing.scope}::${existing.dbPath} ` +
        `but is being re-registered as ${identity.scope}::${identity.dbPath}. ` +
        'A DB handle must carry exactly one immutable identity (T12042).',
    );
  }
  _dbIdentityRegistry.set(db, identity);
}

/**
 * Resolve the immutable writer-lease identity bound to a drizzle DB handle.
 *
 * The chokepoint write primitives ({@link insertIdempotent} /
 * {@link upsertIdempotent}) call this with their `db` parameter to derive the
 * correct scope + dbPath for the writer lease. A handle opened through the
 * dual-scope chokepoint is always registered; a stub or synthetic handle
 * passed in tests must be registered via {@link registerDbIdentity} before a
 * write primitive reaches the identity-resolve point.
 *
 * @param db - The drizzle DB handle whose identity to look up.
 * @returns The frozen identity registered at construction time.
 * @throws {Error} `E_WRITER_LEASE_IDENTITY_UNREGISTERED` when the handle was
 *   not registered — the caller MUST open the DB through the dual-scope
 *   chokepoint or call {@link registerDbIdentity} explicitly.
 *
 * @task T12042 (E6-L12b)
 */
export function resolveDbIdentity(db: object): WriterLeaseIdentity {
  const identity = _dbIdentityRegistry.get(db);
  if (!identity) {
    throw new Error(
      'E_WRITER_LEASE_IDENTITY_UNREGISTERED: the drizzle DB handle has no ' +
        'registered writer-lease identity. Open the DB through the dual-scope ' +
        'chokepoint (openDualScopeDb/openDualScopeDbAtPath) or call ' +
        'registerDbIdentity(handle, identity) explicitly in tests. ' +
        '(T12042 — no ambient fallback)',
    );
  }
  return identity;
}

// ── Small helpers ─────────────────────────────────────────────────────────────

/**
 * Asynchronously wait `ms` between contended claim retries. MUST be async (not
 * `Atomics.wait`): the claim transaction itself is synchronous, but the BETWEEN-
 * retry gap has to yield the event loop so a concurrent holder in THIS process can
 * run its `release()` (which frees the row this waiter is spinning for). A
 * synchronous spin would deadlock single-process re-entrant contention.
 */
function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.round(ms))));
}

/** Which process a holder id names, beyond its pid: that pid's boot or host, pid namespace and start. */
interface HolderOrigin {
  /** Linux boot id; elsewhere the host name. Hashed. */
  readonly boot: string;
  /** Linux pid namespace, since a pid means nothing outside it; `0` elsewhere. */
  readonly namespace: string;
  /** Linux start ticks, which no clock step moves; elsewhere the start in epoch ms. */
  readonly start: number;
}

let _origin: HolderOrigin | null | undefined;

/**
 * Names the host (on Linux its boot and pid namespace too) this process runs in: a pid
 * recorded with the same key means the same thing here. `null` when it cannot be read.
 */
export function processHostKey(): string | null {
  const origin = ownOrigin();
  return origin && `${origin.boot}.${origin.namespace}`;
}

/**
 * This process's {@link HolderOrigin}, read once without spawning; `null` when
 * procfs does not describe this process.
 */
function ownOrigin(): HolderOrigin | null {
  if (_origin !== undefined) return _origin;
  _origin = null;
  const hash = (text: string): string =>
    createHash('sha256').update(text).digest('hex').slice(0, 12);
  if (process.platform !== 'linux') {
    const start = Math.round(performance.timeOrigin);
    _origin = { boot: hash(hostname()), namespace: '0', start };
    return _origin;
  }
  try {
    const start = procStatStartTicks(readFileSync(`/proc/${process.pid}/stat`, 'utf-8'));
    const namespace = /\d+/.exec(readlinkSync('/proc/self/ns/pid'))?.[0];
    // A procfs mounted from another namespace describes other processes.
    if (start !== null && namespace && readlinkSync('/proc/self') === String(process.pid)) {
      const boot = hash(readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8'));
      _origin = { boot, namespace, start };
    }
  } catch {
    // No origin: peers judge this holder by TTL and pid, as before T15932.
  }
  return _origin;
}

/** The inode of the first pid namespace of every Linux kernel (`PROC_PID_INIT_INO`). */
const FIRST_PID_NAMESPACE = 'pid:[4026531836]';

/**
 * The identifier the operating system gives this computer. Never store or print it: hash it.
 *
 * @returns The identifier, or `undefined` when it cannot be read.
 */
export function rawMachineId(): string | undefined {
  try {
    const id =
      process.platform === 'darwin'
        ? execFileSync(
            '/usr/sbin/ioreg',
            ['-rd1', '-c', 'IOPlatformExpertDevice'],
            boundedExecOptions({
              encoding: 'utf8',
              timeout: 1000,
              stdio: ['ignore', 'pipe', 'ignore'],
            }),
          ).match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1]
        : readFileSync(
            process.platform === 'linux' ? '/etc/machine-id' : resolveStableDeviceIdPath(),
            'utf8',
          ).trim();
    // systemd writes this word into an image that has not booted yet: it names no computer.
    return id && id !== 'uninitialized' ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether this process runs in a pid namespace of its own, as in a container. */
function isContained(): boolean {
  return (
    process.platform === 'linux' &&
    processHostKey() !== null &&
    readlinkSync('/proc/self/ns/pid') !== FIRST_PID_NAMESPACE
  );
}

/**
 * When the container this process runs in started (T16749). The start of the computer says nothing
 * about it: a container is rebuilt while the computer runs on.
 *
 * @returns Epoch milliseconds, or `null` outside a container or when it cannot be read.
 */
export function containerStartMs(): number | null {
  return isContained() ? estimateProcessStartMs(1) || null : null;
}

let _place: string | null | undefined;

/**
 * The place this process runs in, as a hash (T16749). One project store can be used from a
 * container or a virtual machine and from its host, and a process recorded on one side does not
 * exist on the other, so its absence there proves nothing. A computer keeps its place across a restart, so a
 * process recorded before it is proven gone after it. Inside a container the boot and the pid
 * namespace name the place instead: an image may carry the machine id of another computer, and no
 * process of a container outlives it.
 *
 * Read once, and only when needed: on macOS it starts a program.
 *
 * @returns The place, or `null` when it cannot be told. Nothing is then judged by a process.
 */
export function processPlace(): string | null {
  if (_place !== undefined) return _place;
  // Null when `/proc` does not describe this process, as inside some sandboxes.
  const host = processHostKey();
  const machine = host === null || isContained() ? undefined : rawMachineId();
  _place = machine
    ? createHash('sha256').update(`cleo-process-place:${machine}`).digest('hex').slice(0, 16)
    : process.platform === 'linux'
      ? host
      : null;
  return _place;
}

let _boot: string | null | undefined;

/**
 * The run of this computer since its last start, as a hash (T16855). A process recorded in the same
 * {@link processPlace} under another boot is gone. Cloned machines can share a machine id and so a
 * place: a caller must also rule out that the process was seen after this boot.
 *
 * @returns The boot, or `null` when the system does not name it.
 */
export function processBoot(): string | null {
  if (_boot !== undefined) return _boot;
  _boot = null;
  try {
    const id =
      process.platform === 'linux'
        ? readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
        : process.platform === 'darwin'
          ? execFileSync(
              '/usr/sbin/sysctl',
              ['-n', 'kern.bootsessionuuid'],
              boundedExecOptions({
                encoding: 'utf8',
                timeout: 1000,
                stdio: ['ignore', 'pipe', 'ignore'],
              }),
            )
          : '';
    if (/^[0-9a-f-]{36}$/i.test(id.trim()))
      _boot = createHash('sha256').update(`cleo-boot:${id.trim()}`).digest('hex').slice(0, 16);
  } catch {
    // Unnamed: no restart is proven.
  }
  return _boot;
}

/** This process's stable holder identity for a lane, with its origin so a reused pid is provable. */
function makeHolderId(lane: LeaseLane): string {
  const origin = ownOrigin();
  const suffix = origin ? `@${origin.boot}.${origin.namespace}.${origin.start}` : '';
  return `pid-${process.pid}:${lane}:${randomUUID().slice(0, 8)}${suffix}`;
}

/** The origin in a holder id, when it was written for the row's own pid (the supervisor's is not). */
function parseOrigin(row: ActiveLeaseRow): HolderOrigin | null {
  const match = /^pid-(\d+):.*@([0-9a-f]+)\.(\d+)\.(\d+)$/.exec(row.holder_id);
  if (!match || Number(match[1]) !== row.holder_pid) return null;
  return { boot: match[2] ?? '', namespace: match[3] ?? '', start: Number(match[4]) };
}

/** Slack between a holder's own start and the 1 s `ps` start of its pid. */
const START_MARGIN_MS = 2_000;

/**
 * How long a holder must be silent, and how much later than its claim the pid's
 * process must have started, before a pid that is not CLEO's counts as reused.
 * Applies to rows without a usable origin; wide, because a clock step moves both.
 */
const UNPROVEN_SILENCE_MS = 3_600_000;
const UNPROVEN_START_MARGIN_MS = 60_000;

/**
 * When the process now using `pid` started, in epoch ms, or `null` when
 * unreadable. Run only for a contended lease whose pid is live.
 */
async function processStartMs(pid: number): Promise<number | null> {
  if (process.platform === 'linux') return estimateProcessStartMs(pid) || null;
  const { readProcessEntry } = await import('../sessions/terminal-identity.js');
  const start = Date.parse(`${readProcessEntry(pid)?.startedAt} UTC`);
  return Number.isFinite(start) ? start : null;
}

/**
 * Whether a live `pid` could be a CLEO process: its executable or command line
 * names CLEO or a JavaScript runtime, or cannot be read. The executable is read
 * from the kernel, since a process can rewrite its own title.
 */
function couldBeCleo(pid: number): boolean {
  try {
    const program =
      process.platform === 'linux'
        ? readlinkSync(`/proc/${pid}/exe`) + readFileSync(`/proc/${pid}/cmdline`, 'utf-8')
        : execFileSync(
            'ps',
            ['-o', 'ucomm=', '-o', 'args=', '-p', String(pid)],
            boundedExecOptions({
              encoding: 'utf8',
              timeout: 1000,
              stdio: ['ignore', 'pipe', 'ignore'],
            }),
          );
    return program.trim() === '' || /node|bun|deno|electron|cleo/i.test(program);
  } catch {
    return true;
  }
}

/**
 * What is known of a contended holder: gone, not provably gone, or (`at-ttl`)
 * not found here, but perhaps running elsewhere until its TTL passes.
 */
type HolderVerdict = boolean | 'at-ttl';

/** Whether the process now using a live `pid` is provably not the row's holder. */
async function isPidReused(row: ActiveLeaseRow, silentMs: number): Promise<HolderVerdict> {
  const own = ownOrigin();
  const holder = parseOrigin(row);
  if (own && holder && process.platform === 'linux') {
    // Another boot (or machine): nothing running here can be the holder.
    if (holder.boot !== own.boot) return 'at-ttl';
    if (holder.namespace === own.namespace) {
      try {
        const ticks = procStatStartTicks(readFileSync(`/proc/${row.holder_pid}/stat`, 'utf-8'));
        return ticks !== null && ticks !== holder.start;
      } catch {
        return false;
      }
    }
  } else if (own && holder) {
    // Both are wall times stamped when a process began, so a later clock step moves neither.
    const start = await processStartMs(row.holder_pid);
    if (start === null || start <= holder.start + START_MARGIN_MS) return false;
    return holder.boot === own.boot || 'at-ttl';
  }
  // The wall clock may have been wrong at the grant, so it never decides alone.
  if (silentMs <= Math.max(row.ttl_ms, UNPROVEN_SILENCE_MS) || couldBeCleo(row.holder_pid))
    return false;
  const start = await processStartMs(row.holder_pid);
  return start !== null && start > row.acquired_at + UNPROVEN_START_MARGIN_MS;
}

/** When this process first met each grant that blocked it, by holder and epoch. */
const _blockedSince = new Map<string, number>();

/**
 * When this process first waited for the holder of `row`. Every acquire counts
 * its window from here, so a command that opens the store several times waits
 * for one holder once, not once per open (T15932: 180 s against a 30 s window).
 */
function blockedSince(row: ActiveLeaseRow): number {
  const key = `${row.holder_id}:${row.epoch}`;
  const since = _blockedSince.get(key) ?? Date.now();
  _blockedSince.set(key, since);
  return since;
}

/**
 * Whether the holder of an active row provably no longer runs (T15932). A
 * holder from this host and pid namespace is gone as soon as the kernel does
 * not know its pid. A holder known to be from elsewhere, or without an origin
 * (an older CLEO), must also outlive its TTL unrenewed: it may run in a
 * container that shares this store, on macOS too, where its pid means nothing
 * here, and an older CLEO recorded nothing that ties its pid to a host.
 * Doubt answers false.
 *
 * @param row - The active row another holder owns.
 * @param judged - This acquire's earlier answers for live pids, so a wait probes a holder once.
 */
async function isHolderGone(
  row: ActiveLeaseRow,
  judged: Map<string, HolderVerdict>,
): Promise<HolderVerdict> {
  const silentMs = Date.now() - row.heartbeat_at;
  const liveness = probePidLiveness(row.holder_pid);
  if (liveness === 'unknown') return false;
  if (liveness === 'gone') {
    const own = ownOrigin();
    const holder = parseOrigin(row);
    const here = own !== null && holder?.boot === own.boot && holder.namespace === own.namespace;
    return here || silentMs > row.ttl_ms || 'at-ttl';
  }
  const key = `${row.holder_id}:${row.epoch}`;
  const reused = judged.get(key) ?? (await isPidReused(row, silentMs));
  judged.set(key, reused);
  return reused === 'at-ttl' && silentMs > row.ttl_ms ? true : reused;
}

/** Slack that lets the first check after a TTL has passed run before the wait ends. */
const TTL_WAIT_SLACK_MS = 1_000;

/**
 * When a wait for the holder of `row` ends: `windowMs` after this process first
 * met it, or after `begun` if sooner. A holder that is gone once its TTL passes
 * is waited for until then, so the wait ends in a grant and not in a refusal.
 * So is one that extended its claim ({@link extendColdOpenClaim}).
 */
function waitDeadline(
  row: ActiveLeaseRow,
  verdict: HolderVerdict,
  begun: number,
  windowMs: number,
): number {
  const since = blockedSince(row);
  const window = Math.min(since, begun) + windowMs;
  // T16672: a holder that asked for longer than a cold open gets says how long its work may take.
  if (verdict !== 'at-ttl' && row.ttl_ms <= COLD_OPEN_TTL_MS) return window;
  return Math.max(window, since + row.ttl_ms + TTL_WAIT_SLACK_MS);
}

/** How long a wait stays silent; ordinary contention ends well within it. */
const WAIT_NOTICE_AFTER_MS = 1_000;

/** Holders whose wait this process has already announced. */
const _announcedWaits = new Set<string>();

/** Say once on stderr what a wait that has lasted a moment is for, and its longest time. */
function announceWait(scope: LeaseScope, row: ActiveLeaseRow, deadline: number): void {
  const now = Date.now();
  // With the TTL: an extended claim is a longer wait, so it is said again.
  const key = `${row.holder_id}:${row.epoch}:${row.ttl_ms}`;
  if (_announcedWaits.has(key) || now - blockedSince(row) < WAIT_NOTICE_AFTER_MS) return;
  _announcedWaits.add(key);
  const line =
    `[cleo] Waiting for the ${scope} store: process ${row.holder_pid} is recorded as writing to it and is not proven to have ended. ` +
    `Longest wait: ${Math.max(1, Math.ceil((deadline - now) / 1_000))} s. It is safe to interrupt this command and run it again.\n`;
  process.stderr.write(line); // json-stream-hygiene-allowed: progress while waiting; stdout carries the one envelope
}

/** Refusals by a holder inside the current {@link failOnLeaseRefusal} call. */
const _refusals = new AsyncLocalStorage<LeaseUnavailableError[]>();

/** Holders this process has already warned about. */
const _warnedHolders = new Set<string>();

/**
 * The refusal for a lease that `row`'s holder kept. It is also a coded warning
 * on the command's envelope, so a caller that goes on without the refused read
 * never reports a plain success.
 */
function refusedBy(
  scope: LeaseScope,
  lane: LeaseLane,
  row: ActiveLeaseRow,
  reason: string,
): LeaseUnavailableError {
  const error = new LeaseUnavailableError(scope, lane, reason, row.holder_pid);
  _refusals.getStore()?.push(error);
  const key = `${row.holder_id}:${row.epoch}`;
  if (!_warnedHolders.has(key)) {
    _warnedHolders.add(key);
    pushWarning({
      // @sync-invariant none:local-only a lease is one machine's; a refused open wrote nothing
      code: 'W_LEASE_UNAVAILABLE',
      severity: 'warn',
      message: `Parts of this answer may be missing: the ${scope} store was busy. ${error.fix}`,
    });
  }
  return error;
}

/**
 * Run a composite read whose sections survive their own failures, and fail it
 * when a lease holder kept any section from being read, so an answer with data
 * missing for that reason is never returned as complete (T15932). An enclosing
 * call fails too, even when the code between them catches the error.
 *
 * @param run - The composite read.
 * @returns Its result, when no lease was refused.
 * @throws {LeaseUnavailableError} The first refusal, naming the holder and what to do.
 *
 * @example
 * ```ts
 * const board = await failOnLeaseRefusal(() => readBoard(projectRoot));
 * ```
 */
export async function failOnLeaseRefusal<T>(run: () => Promise<T>): Promise<T> {
  const refused: LeaseUnavailableError[] = [];
  try {
    const result = await _refusals.run(refused, run);
    if (refused[0]) throw refused[0];
    return result;
  } catch (error) {
    throw refused[0] ?? error;
  } finally {
    _refusals.getStore()?.push(...refused);
  }
}

interface ActiveLeaseRow {
  id: number;
  holder_id: string;
  holder_pid: number;
  epoch: number;
  acquired_at: number;
  heartbeat_at: number;
  ttl_ms: number;
  reentrancy_depth: number;
}

// ── Internal handle ───────────────────────────────────────────────────────────

/**
 * Concrete {@link LeaseHandle} bound to a native handle + holder identity. Owns
 * the heartbeat timer and the epoch-guarded release/heartbeat SQL.
 */
class InternalLeaseHandle implements LeaseHandle {
  readonly scope: LeaseScope;
  readonly lane: LeaseLane;
  readonly epoch: number;
  readonly holderId: string;
  /** The resolved on-disk path of the cleo.db this lease's row lives in. */
  readonly dbPath: string;
  private readonly nativeDb: DatabaseSync;
  private readonly ttlMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private released = false;

  constructor(args: {
    scope: LeaseScope;
    lane: LeaseLane;
    epoch: number;
    holderId: string;
    dbPath: string;
    nativeDb: DatabaseSync;
    ttlMs: number;
  }) {
    this.scope = args.scope;
    this.lane = args.lane;
    this.epoch = args.epoch;
    this.holderId = args.holderId;
    this.dbPath = args.dbPath;
    this.nativeDb = args.nativeDb;
    this.ttlMs = args.ttlMs;
    this.startHeartbeat();
  }

  /** Start the heartbeat timer at `ttl/3` (unref'd so it never holds the event loop open). */
  private startHeartbeat(): void {
    const interval = Math.max(1, Math.floor(this.ttlMs / 3));
    this.heartbeatTimer = setInterval(() => this.heartbeat(), interval);
    // Never keep the process alive solely for a heartbeat.
    this.heartbeatTimer.unref?.();
  }

  heartbeat(): void {
    if (this.released) return;
    if (this.nativeDb.isOpen && this.nativeDb.isTransaction) {
      log().debug(
        { scope: this.scope, lane: this.lane },
        'Lease heartbeat deferred while another caller owns the native transaction',
      );
      return;
    }
    // The heartbeat fires from an unref'd timer; if the underlying native handle
    // was closed out from under a still-held lease (cache eviction / shutdown /
    // test teardown), `prepare()` throws `database is not open` INSIDE the timer
    // callback — an UNCAUGHT exception that would crash Node. Tolerate a closed
    // handle the same way `tryClaimOnce` tolerates a rolled-back txn: stop the
    // timer, mark released, and no-op. A reclaimed holder (new epoch) updates 0
    // rows → no-op via the epoch guard.
    try {
      this.nativeDb
        .prepare(
          `UPDATE ${WRITER_LEASES_TABLE} SET heartbeat_at = ? ` +
            `WHERE scope = ? AND lane = ? AND holder_id = ? AND epoch = ? AND active = 1`,
        )
        .run(Date.now(), this.scope, this.lane, this.holderId, this.epoch);
    } catch (err) {
      // Closed handle (or any heartbeat-write failure): stop heartbeating rather
      // than throw on every subsequent tick. The row is freed by whoever closed
      // the DB (close drops the file lock) or reclaimed via TTL by a peer.
      this.released = true;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      log().debug(
        { scope: this.scope, lane: this.lane, err: err instanceof Error ? err.message : err },
        'writer-lease heartbeat failed (native handle likely closed); stopping heartbeat',
      );
    }
  }

  /**
   * Free the row (`active = 0`) under the epoch guard and stop the heartbeat.
   *
   * @param nativeDb - Handle to use for the release update. A caller may retry
   *   with a freshly resolved handle when the lease's original shared handle
   *   was closed mid-operation.
   * @param guardTransaction - Refuse to borrow another caller's native transaction.
   * @returns True when the release update executed successfully.
   */
  releaseRow(nativeDb: DatabaseSync = this.nativeDb, guardTransaction = false): boolean {
    if (!this.released) {
      this.released = true;
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
    }
    let began = false;
    try {
      if (guardTransaction) {
        nativeDb.exec('BEGIN IMMEDIATE');
        began = true;
      }
      nativeDb
        .prepare(
          `UPDATE ${WRITER_LEASES_TABLE} SET active = 0, reentrancy_depth = 0 ` +
            `WHERE scope = ? AND lane = ? AND holder_id = ? AND epoch = ? AND active = 1`,
        )
        .run(this.scope, this.lane, this.holderId, this.epoch);
      if (began) nativeDb.exec('COMMIT');
      return true;
    } catch (err) {
      if (began) nativeDb.exec('ROLLBACK');
      log().debug(
        { scope: this.scope, lane: this.lane, err: err instanceof Error ? err.message : err },
        'writer-lease releaseRow failed (native handle likely closed); fresh-handle retry required',
      );
      return false;
    }
  }

  /** Adjust a shared grant using its existing connection only; never reopen during cleanup. */
  releaseScopedDepth(depth: number): boolean {
    let began = false;
    try {
      this.nativeDb.exec('BEGIN IMMEDIATE');
      began = true;
      this.nativeDb
        .prepare(
          `UPDATE ${WRITER_LEASES_TABLE} SET reentrancy_depth = ? WHERE scope = ? AND lane = ? AND holder_id = ? AND epoch = ? AND active = 1`,
        )
        .run(depth, this.scope, this.lane, this.holderId, this.epoch);
      this.nativeDb.exec('COMMIT');
      return true;
    } catch (error) {
      if (began) this.nativeDb.exec('ROLLBACK');
      log().debug(
        { scope: this.scope, lane: this.lane, error },
        'Scoped lease depth cleanup deferred; original handle unavailable or owned',
      );
      return false;
    }
  }

  async release(): Promise<void> {
    await releaseGrant(this.scope, this.dbPath, this.lane);
  }
}

// ── Error ─────────────────────────────────────────────────────────────────────

/**
 * Thrown when `require` mode cannot acquire the lease, or (future) when a
 * supervisor explicitly denies. Carries a stable `codeName` for envelope mapping.
 *
 * @public
 */
export class LeaseUnavailableError extends CleoError {
  /** Stable string error code for envelope `codeName` / log correlation. */
  readonly codeName = 'E_LEASE_UNAVAILABLE' as const;
  /**
   * @param scope - The store scope of the refused lease.
   * @param lane - Its write lane.
   * @param reason - Why it was refused.
   * @param holderPid - The process holding it, when one does; the fix names it.
   */
  constructor(scope: LeaseScope, lane: LeaseLane, reason: string, holderPid?: number) {
    super(
      ExitCode.LOCK_TIMEOUT,
      `E_LEASE_UNAVAILABLE: could not acquire ${scope}/${lane} writer lease ` +
        `(mode=require): ${reason}`,
      holderPid === undefined
        ? undefined
        : {
            fix:
              `Process ${holderPid} is recorded as holding the ${scope} store's writer lease, and CLEO could not prove that its holder has ended. ` +
              `Wait and retry this command; the lease clears by itself once that process ends. It may be a program unrelated to CLEO, so leave it running. To see what it is: ` +
              (process.platform === 'win32'
                ? `tasklist /FI "PID eq ${holderPid}"`
                : `ps -p ${holderPid} -o pid,lstart,command`),
            details: { field: 'holderPid', actual: holderPid },
          },
    );
    this.name = 'LeaseUnavailableError';
  }
}

/**
 * Thrown when a write primitive opens the WRITE handle without a held lease
 * (T11627 ST-4 · Seam 2 · AC4). The brain worker (and any other dedicated-handle
 * writer outside the chokepoint) MUST hold its lane's grant before it writes — a
 * lease-less write is exactly the multi-writer race the lease exists to kill.
 *
 * Enforced (not merely advised): the brain writer bootstrap calls
 * {@link assertWriterLeaseHeld} before draining, and a lease-less drain throws
 * this. `off` mode (the rollback escape hatch) is exempt — there is no lease to
 * hold and the underlying `busy_timeout` serializes writes as before.
 *
 * @public
 * @task T11627
 */
export class WriterLeaseRequiredError extends Error {
  /** Stable string error code for envelope `codeName` / log correlation. */
  readonly codeName = 'E_WRITER_LEASE_REQUIRED' as const;
  constructor(scope: LeaseScope, lane: LeaseLane) {
    super(
      `E_WRITER_LEASE_REQUIRED: cannot open the ${scope}/${lane} writer handle ` +
        'without a held writer lease (AC4) — wrap the write in withWriterLease/' +
        'acquireWriterLease, or set CLEO_WRITER_LEASE_MODE=off to bypass.',
    );
    this.name = 'WriterLeaseRequiredError';
  }
}

/**
 * Whether THIS process currently holds an active grant for `(scope, lane)` in the
 * process-local grant memo. Used by dedicated-handle writers (the brain worker) to
 * assert AC4 without re-running the claim txn.
 *
 * @param scope - The cleo.db scope.
 * @param lane - The write lane.
 * @param dbPath - Optional explicit database path to inspect.
 * @returns `true` iff a memoized grant with `refcount > 0` exists for the key.
 *
 * @task T11627
 */
export function hasActiveGrant(scope: LeaseScope, lane: LeaseLane, dbPath?: string): boolean {
  const normalized = dbPath ? canonicalizeDbPath(dbPath) : _dbPathResolver(scope);
  const entry = _grantMemo.get(memoKey(scope, normalized, lane));
  return entry !== undefined && entry.refcount > 0;
}

/** Increment only a live captured grant, refusing borrowed native transactions for scoped callers. */
function incrementGrantDepth(
  native: DatabaseSync,
  scope: LeaseScope,
  lane: LeaseLane,
  entry: GrantEntry,
  execution?: OperationExecutionContext,
): void {
  execution?.assertActive();
  if (execution) native.exec('BEGIN IMMEDIATE');
  try {
    execution?.assertActive();
    const result = native
      .prepare(
        `UPDATE ${WRITER_LEASES_TABLE} SET reentrancy_depth = reentrancy_depth + 1 ` +
          `WHERE scope = ? AND lane = ? AND holder_id = ? AND epoch = ? AND active = 1`,
      )
      .run(scope, lane, entry.handle.holderId, entry.handle.epoch);
    if (execution && Number(result.changes) !== 1) {
      throw new LeaseUnavailableError(scope, lane, 'captured grant is no longer active');
    }
    execution?.assertActive();
    if (execution) native.exec('COMMIT');
  } catch (error) {
    if (execution) native.exec('ROLLBACK');
    throw error;
  }
}

/**
 * AC4 guard. Assert this process holds the `(scope, lane)` writer lease before it
 * opens a dedicated WRITE handle. In `off` mode the assertion is a no-op (there is
 * no lease; `busy_timeout` serializes). In every other mode a missing grant throws
 * {@link WriterLeaseRequiredError}.
 *
 * @param scope - The cleo.db scope the handle writes to.
 * @param lane - The write lane that must be held.
 * @param dbPath - Optional explicit database path the write will target.
 * @throws {WriterLeaseRequiredError} when no grant is held and mode is not `off`.
 *
 * @task T11627
 */
export function assertWriterLeaseHeld(scope: LeaseScope, lane: LeaseLane, dbPath?: string): void {
  if (effectiveMode() === 'off') return;
  if (!hasActiveGrant(scope, lane, dbPath)) {
    throw new WriterLeaseRequiredError(scope, lane);
  }
}

// ── Claim transaction (shared primitive — local mode) ─────────────────────────

/**
 * Attempt ONE `BEGIN IMMEDIATE` claim against the active row. Returns the granted
 * epoch on success, or the active row when another holder owns it. The caller
 * judges that holder outside the transaction ({@link isHolderGone}) and passes the
 * row back as `gone` to replace it; otherwise it backs off and retries.
 */
function tryClaimOnce(
  nativeDb: DatabaseSync,
  scope: LeaseScope,
  lane: LeaseLane,
  holderId: string,
  ttlMs: number,
  execution?: OperationExecutionContext,
  gone?: ActiveLeaseRow,
): number | ActiveLeaseRow {
  execution?.assertActive();
  const now = Date.now();
  nativeDb.exec('BEGIN IMMEDIATE TRANSACTION');
  try {
    execution?.assertActive();
    const active = nativeDb
      .prepare(
        `SELECT id, holder_id, holder_pid, epoch, acquired_at, heartbeat_at, ttl_ms, reentrancy_depth ` +
          `FROM ${WRITER_LEASES_TABLE} WHERE scope = ? AND lane = ? AND active = 1`,
      )
      .get(scope, lane) as ActiveLeaseRow | undefined;

    if (active === undefined) {
      // No active holder — take a fresh row with the next epoch.
      const nextEpoch =
        (
          nativeDb
            .prepare(
              `SELECT COALESCE(MAX(epoch), 0) + 1 AS e FROM ${WRITER_LEASES_TABLE} WHERE scope = ? AND lane = ?`,
            )
            .get(scope, lane) as { e: number } | undefined
        )?.e ?? 1;
      execution?.assertActive();
      nativeDb
        .prepare(
          `INSERT INTO ${WRITER_LEASES_TABLE} ` +
            `(scope, lane, holder_id, holder_pid, epoch, acquired_at, heartbeat_at, ttl_ms, reentrancy_depth, active) ` +
            `VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
        )
        .run(scope, lane, holderId, process.pid, nextEpoch, now, now, ttlMs);
      // Prune the lane's released rows (T15075). Every claim used to leave one
      // behind, so the MAX(epoch) scan above grew without bound (154k rows on a
      // real store). The new active row carries the highest epoch, so dropping
      // the released ones keeps the epoch fence monotonic and the lane at one row.
      nativeDb
        .prepare(`DELETE FROM ${WRITER_LEASES_TABLE} WHERE scope = ? AND lane = ? AND active = 0`)
        .run(scope, lane);
      nativeDb.exec('COMMIT');
      return nextEpoch;
    }

    if (active.holder_id === holderId) {
      // Same holder (defensive — same-process re-entrancy is handled by the memo
      // before reaching here). Bump the durable depth and re-assert the epoch.
      execution?.assertActive();
      nativeDb
        .prepare(
          `UPDATE ${WRITER_LEASES_TABLE} SET reentrancy_depth = reentrancy_depth + 1, heartbeat_at = ? ` +
            `WHERE id = ?`,
        )
        .run(now, active.id);
      nativeDb.exec('COMMIT');
      return active.epoch;
    }

    // A different holder owns the row. Reclaim IFF it is still the very row the
    // caller proved gone — SQLite serializes this inside BEGIN IMMEDIATE so two
    // reclaimers cannot both win; the loser sees the new epoch and re-queues.
    if (
      gone?.id === active.id &&
      gone.epoch === active.epoch &&
      gone.holder_id === active.holder_id &&
      gone.heartbeat_at === active.heartbeat_at
    ) {
      const reclaimedEpoch = active.epoch + 1;
      execution?.assertActive();
      nativeDb
        .prepare(
          `UPDATE ${WRITER_LEASES_TABLE} ` +
            `SET holder_id = ?, holder_pid = ?, epoch = ?, acquired_at = ?, heartbeat_at = ?, ttl_ms = ?, reentrancy_depth = 1 ` +
            `WHERE id = ? AND epoch = ?`,
        )
        .run(holderId, process.pid, reclaimedEpoch, now, now, ttlMs, active.id, active.epoch);
      nativeDb.exec('COMMIT');
      return reclaimedEpoch;
    }

    // Another holder — give up this attempt.
    nativeDb.exec('ROLLBACK');
    return active;
  } catch (err) {
    try {
      nativeDb.exec('ROLLBACK');
    } catch {
      // already rolled back / no active txn — ignore
    }
    throw err;
  }
}

/** Enqueue a waiter row (idempotent per holder) for FIFO+priority ordering / aging. */
function enqueueWaiter(
  nativeDb: DatabaseSync,
  scope: LeaseScope,
  lane: LeaseLane,
  holderId: string,
  priority: number,
  ttlMs: number,
): void {
  const now = Date.now();
  const existing = nativeDb
    .prepare(
      `SELECT ticket FROM ${WRITER_QUEUE_TABLE} WHERE scope = ? AND lane = ? AND holder_id = ?`,
    )
    .get(scope, lane, holderId) as { ticket: number } | undefined;
  if (existing) return;
  nativeDb
    .prepare(
      `INSERT INTO ${WRITER_QUEUE_TABLE} (scope, lane, holder_id, priority, enqueued_at, deadline_at) ` +
        `VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(scope, lane, holderId, priority, now, now + ttlMs);
}

/** Remove this holder's waiter row once granted (or on give-up). */
function dequeueWaiter(
  nativeDb: DatabaseSync,
  scope: LeaseScope,
  lane: LeaseLane,
  holderId: string,
  guardTransaction = false,
): void {
  // Cleanup may run after cancellation, but it must never join another owner's transaction.
  if (guardTransaction) nativeDb.exec('BEGIN IMMEDIATE');
  try {
    nativeDb
      .prepare(`DELETE FROM ${WRITER_QUEUE_TABLE} WHERE scope = ? AND lane = ? AND holder_id = ?`)
      .run(scope, lane, holderId);
    if (guardTransaction) nativeDb.exec('COMMIT');
  } catch (error) {
    if (guardTransaction) nativeDb.exec('ROLLBACK');
    throw error;
  }
}

// ── Acquire / release surface ─────────────────────────────────────────────────

/**
 * Acquire (or re-enter) the writer lease for `(scope, lane)`. Caller MUST call
 * `release()` on the returned handle (use {@link withWriterLease} to do so
 * automatically).
 *
 * - `off` mode → returns a no-op handle (pass-through; no row written).
 * - `local`/`supervisor` mode → arbitrates over the persisted row via
 *   `BEGIN IMMEDIATE` (+ epoch-CAS). A nested same-(scope,lane) acquire in this
 *   process re-enters the memoized grant (refcount++).
 * - `require` mode → throws {@link LeaseUnavailableError} if the row cannot be
 *   taken within the acquire window (`min(ACQUIRE_DEADLINE_MS, ttlMs)`).
 *
 * @remarks A supplied execution context preserves its original deadline and requires
 * an explicit database path. Cancellation never grants degraded write permission.
 * Unsettled native resolution is reported explicitly; its opener is not preempted.
 * @example
 * ```ts
 * const lease = await acquireWriterLease('project', 'brain', options);
 * ```
 * @param scope - The cleo.db scope.
 * @param lane - The write lane within the scope.
 * @param opts - Priority / TTL / re-entrancy options.
 * @returns A held {@link LeaseHandle}.
 *
 * @task T11627
 */
export async function acquireWriterLease(
  scope: LeaseScope,
  lane: LeaseLane,
  opts?: LeaseAcquireOptions,
): Promise<LeaseHandle> {
  opts?.execution?.assertActive();
  if (opts?.execution && !opts.dbPath) {
    throw new TypeError('Scoped writer acquisition requires an explicit database path');
  }
  const mode = effectiveMode();
  const reentrant = opts?.reentrant ?? true;

  // `off` mode — pure pass-through. No row written, no memo entry; busy_timeout on
  // the underlying connection serializes writes exactly as before the lease.
  if (mode === 'off') {
    return makeNoopHandle(scope, lane);
  }

  // Build the lease-scope key up front from the normalized dbPath. Normalizing
  // BEFORE keying and resolver use means alias paths (/a/../a/cleo.db) resolve
  // to the same memo key + grant row as canonical (/a/cleo.db) — a single
  // memoized grant, one active row (T12042 Finding 4).
  const dbPath = opts?.dbPath ? canonicalizeDbPath(opts.dbPath) : _dbPathResolver(scope);
  const key = memoKey(scope, dbPath, lane);

  // Re-entrant fast path: an existing same-(scope,dbPath,lane) grant is shared
  // (refcount++ + durable depth++) without a second claim txn.
  if (reentrant) {
    const existing = _grantMemo.get(key);
    if (existing) {
      existing.refcount += 1;
      try {
        opts?.execution?.assertActive();
        const { native } = await resolveLeaseTarget(scope, dbPath, opts?.execution);
        opts?.execution?.assertActive();
        incrementGrantDepth(native, scope, lane, existing, opts?.execution);
      } catch (err) {
        // Native resolver or depth-update failed — roll back the refcount
        // increment so the grant is not leaked. The caller receives the
        // original error; the held grant is intact (single refcount tick).
        existing.refcount -= 1;
        throw err;
      }
      return scopeLeaseRelease(existing.handle, dbPath, opts?.execution);
    }

    // Single-flight FIRST acquisition (Finding 2): if another caller is already
    // mid-acquire for this key, await its in-flight promise and share the grant
    // (refcount++) instead of racing a second full claim that would spin the whole
    // acquire window and degrade to a lease-less write. Decided synchronously here
    // — no `await` has run since the memo check above, so the two checks are atomic.
    // Scoped callers must not inherit another caller's deadline or cancellation.
    const inflight = opts?.execution ? undefined : _inflightAcquire.get(key);
    if (inflight) {
      const shared = await inflight;
      // Re-check the memo: the in-flight acquire may have already released (e.g.
      // immediate withWriterLease) or degraded to a no-op (not memoized).
      const entry = _grantMemo.get(key);
      if (entry && entry.handle === shared) {
        entry.refcount += 1;
        try {
          opts?.execution?.assertActive();
          const { native } = await resolveLeaseTarget(scope, dbPath, opts?.execution);
          opts?.execution?.assertActive();
          incrementGrantDepth(native, scope, lane, entry, opts?.execution);
        } catch (err) {
          entry.refcount -= 1;
          throw err;
        }
        return scopeLeaseRelease(entry.handle, dbPath, opts?.execution);
      }
      // The shared acquire is no longer active — fall through to a fresh acquire.
    }
  }

  // First acquisition for this key. Register the in-flight promise BEFORE the
  // first `await` so a concurrent reentrant caller (above) can single-flight onto
  // it. Only the reentrant path participates; reentrant:false callers (test cross-
  // holder contention) deliberately bypass the memo + single-flight.
  const acquirePromise = performFirstAcquire(scope, dbPath, lane, mode, key, opts);
  if (reentrant && !opts?.execution) {
    _inflightAcquire.set(key, acquirePromise);
  }
  try {
    return scopeLeaseRelease(await acquirePromise, dbPath, opts?.execution);
  } finally {
    // Always clear our in-flight entry. A degraded acquire resolves to a no-op
    // handle (never memoized) and `require` mode rejects — in both cases the
    // single-flight followers re-check the memo, find nothing, and acquire freshly,
    // so a stale in-flight entry must never linger.
    if (reentrant && _inflightAcquire.get(key) === acquirePromise) {
      _inflightAcquire.delete(key);
    }
  }
}

/**
 * Run ONE full first-acquisition for `(scope, dbPath, lane)` against the persisted
 * row: resolve the native handle, claim/queue/backoff under the bounded acquire
 * window, and on success memoize the grant. Returns a degraded no-op handle on
 * deadline (local) or throws {@link LeaseUnavailableError} (`require`).
 *
 * Factored out of {@link acquireWriterLease} so the single-flight guard can wrap a
 * single in-flight promise per key — the resolved handle (a memoized
 * {@link InternalLeaseHandle}, or a no-op handle on degrade) is what concurrent
 * reentrant followers re-check the memo against before sharing.
 */
async function performFirstAcquire(
  scope: LeaseScope,
  dbPath: string,
  lane: LeaseLane,
  mode: Exclude<LeaseMode, 'supervisor' | 'off'>,
  key: string,
  opts?: LeaseAcquireOptions,
): Promise<LeaseHandle> {
  opts?.execution?.assertActive();
  const { native } = await resolveLeaseTarget(scope, dbPath, opts?.execution);
  opts?.execution?.assertActive();
  // Defensive bootstrap assert: the partial-unique active index MUST exist or AC1
  // is unenforced. Cheap single-row sqlite_master lookup, runs on first acquire.
  assertWriterLeaseActiveIndexPresent(native);

  const holderId = makeHolderId(lane);
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
  const priority = opts?.priority ?? DEFAULT_PRIORITY;

  // Wait at most the lease TTL (but never longer than the hard cap): a caller must
  // not block for a grant longer than the lease itself would live. busy_timeout on
  // the IMMEDIATE lock still backstops every individual claim attempt.
  const acquireWindowMs = Math.min(ACQUIRE_DEADLINE_MS, Math.max(1, ttlMs));
  const begun = Date.now();
  const judged = new Map<string, HolderVerdict>();
  let enqueued = false;
  try {
    for (;;) {
      opts?.execution?.assertActive();
      let claim = tryClaimOnce(native, scope, lane, holderId, ttlMs, opts?.execution);
      const verdict = typeof claim === 'number' || (await isHolderGone(claim, judged));
      if (typeof claim !== 'number' && verdict === true)
        claim = tryClaimOnce(native, scope, lane, holderId, ttlMs, opts?.execution, claim);
      if (typeof claim === 'number') {
        const epoch = claim;
        if (enqueued) dequeueWaiter(native, scope, lane, holderId, opts?.execution !== undefined);
        const handle = new InternalLeaseHandle({
          scope,
          lane,
          epoch,
          holderId,
          dbPath,
          nativeDb: native,
          ttlMs,
        });
        try {
          opts?.execution?.assertActive();
        } catch (error) {
          handle.releaseRow();
          throw error;
        }
        _grantMemo.set(key, { handle, refcount: 1 });
        return handle;
      }

      // Contended by a live holder. Enqueue once for ordering/aging, then back off.
      if (!enqueued) {
        opts?.execution?.assertActive();
        enqueueWaiter(native, scope, lane, holderId, priority, ttlMs);
        enqueued = true;
      }

      const deadline = Math.min(
        waitDeadline(claim, verdict, begun, acquireWindowMs),
        opts?.execution?.deadlineAt ?? Infinity,
      );
      announceWait(scope, claim, deadline);
      if (Date.now() >= deadline) {
        if (enqueued) dequeueWaiter(native, scope, lane, holderId, opts?.execution !== undefined);
        opts?.execution?.assertActive();
        if (mode === 'require' || opts?.execution) {
          // @sync-invariant none:local-only a lease is one machine's; a refused open wrote nothing
          throw refusedBy(
            scope,
            lane,
            claim,
            `live holder (pid ${claim.holder_pid}) did not release within deadline`,
          );
        }
        // local: degrade to today's behaviour — proceed without a lease. busy_timeout
        // on the connection still serializes the actual write. A no-op handle writes
        // no row, starts no heartbeat, and is never memoized — so single-flight
        // followers find no memo entry and acquire freshly.
        const active = native
          .prepare(
            `SELECT holder_id, holder_pid, epoch, heartbeat_at, ttl_ms ` +
              `FROM ${WRITER_LEASES_TABLE} WHERE scope = ? AND lane = ? AND active = 1`,
          )
          .get(scope, lane) as ActiveLeaseRow | undefined;
        log().warn(
          {
            scope,
            lane,
            dbPath,
            activeHolderId: active?.holder_id,
            activeHolderPid: active?.holder_pid,
            activeEpoch: active?.epoch,
            activeHeartbeatAgeMs:
              active === undefined ? undefined : Math.max(0, Date.now() - active.heartbeat_at),
          },
          'writer-lease acquire deadline exceeded; proceeding under busy_timeout fallback (degraded)',
        );
        return makeNoopHandle(scope, lane);
      }
      await sleepAsync(Math.min(CLAIM_RETRY_DELAY_MS, Math.max(0, deadline - Date.now())));
    }
  } finally {
    // Cancellation removes only this operation's waiter; never another holder's grant.
    if (enqueued) dequeueWaiter(native, scope, lane, holderId, opts?.execution !== undefined);
  }
}

/** Bind cleanup to this caller's original grant without reopening after cancellation. */
function scopeLeaseRelease(
  handle: LeaseHandle,
  dbPath: string,
  execution?: OperationExecutionContext,
): LeaseHandle {
  if (!execution) return handle;
  let released = false;
  let cleanupPending = false;
  return {
    get cleanupPending() {
      return cleanupPending;
    },
    scope: handle.scope,
    lane: handle.lane,
    epoch: handle.epoch,
    async release() {
      if (released) return;
      released = true;
      cleanupPending = await releaseGrant(handle.scope, dbPath, handle.lane, handle);
    },
    heartbeat() {
      execution.assertActive();
      if (!released) handle.heartbeat();
    },
  };
}

/** Decrement the memoized grant; free the row at depth 0. */
async function releaseGrant(
  scope: LeaseScope,
  dbPath: string,
  lane: LeaseLane,
  scopedHandle?: LeaseHandle,
): Promise<boolean> {
  const key = memoKey(scope, dbPath, lane);
  const entry = _grantMemo.get(key);
  if (!entry || (scopedHandle && entry.handle !== scopedHandle)) {
    // Stop a stale scoped timer without touching the successor's epoch or reopening.
    return scopedHandle instanceof InternalLeaseHandle
      ? !scopedHandle.releaseRow(undefined, true)
      : false;
  }
  entry.refcount -= 1;
  if (entry.refcount > 0) {
    if (scopedHandle) {
      return !entry.handle.releaseScopedDepth(entry.refcount);
    }
    // Still re-entered above this frame — decrement the durable depth only. Pin the
    // resolver at the grant's own dbPath so the depth-write lands in the SAME file
    // the lease row lives in (matches the memo key, not the cwd-default).
    const { native } = await _nativeDbResolver(scope, dbPath);
    native
      .prepare(
        `UPDATE ${WRITER_LEASES_TABLE} SET reentrancy_depth = reentrancy_depth - 1 ` +
          `WHERE scope = ? AND lane = ? AND holder_id = ? AND epoch = ? AND active = 1`,
      )
      .run(scope, lane, entry.handle.holderId, entry.handle.epoch);
    return false;
  }
  // Depth 0 — free the row and evict the memo.
  _grantMemo.delete(key);
  if (entry.handle.releaseRow(undefined, scopedHandle !== undefined)) return false;
  if (scopedHandle) {
    log().debug(
      { scope, lane, dbPath },
      'Scoped lease release deferred to TTL recovery; no replacement handle opened',
    );
    return true;
  }

  // The domain can close and replace the shared dual-scope handle while a lease
  // is still unwinding. Closing SQLite does not mutate the persisted lease row;
  // retry through the path-aware resolver so the next writer does not wait for
  // the full stale-holder TTL.
  try {
    const { native } = await _nativeDbResolver(scope, dbPath);
    return !entry.handle.releaseRow(native);
  } catch (err) {
    log().debug(
      { scope, lane, dbPath, err: err instanceof Error ? err.message : err },
      'writer-lease fresh-handle release retry failed; row will expire by TTL',
    );
    return true;
  }
}

/**
 * A no-op handle for `off` mode and degraded-fallback returns: it holds no row,
 * starts no heartbeat, and `release()` is a no-op. `epoch` is `0` (sentinel).
 */
function makeNoopHandle(scope: LeaseScope, lane: LeaseLane): LeaseHandle {
  return {
    scope,
    lane,
    epoch: 0,
    async release(): Promise<void> {
      /* pass-through */
    },
    heartbeat(): void {
      /* pass-through */
    },
  };
}

/** Release only this cold-open claim, refusing another native transaction when scoped. */
function releaseColdOpenClaim(
  nativeDb: DatabaseSync,
  scope: LeaseScope,
  lane: LeaseLane,
  holderId: string,
  epoch: number,
  guardTransaction: boolean,
): void {
  if (guardTransaction) nativeDb.exec('BEGIN IMMEDIATE');
  try {
    nativeDb
      .prepare(
        `UPDATE ${WRITER_LEASES_TABLE} SET active = 0, reentrancy_depth = 0 ` +
          `WHERE scope = ? AND lane = ? AND holder_id = ? AND epoch = ? AND active = 1`,
      )
      .run(scope, lane, holderId, epoch);
    if (guardTransaction) nativeDb.exec('COMMIT');
  } catch (error) {
    if (guardTransaction) nativeDb.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Primary surface: acquire → run `fn` → release (always, even on throw).
 *
 * Refcounted + re-entrant by `(scope, lane)`: a nested same-lane write in the same
 * process re-enters the memoized grant rather than re-running the claim txn.
 *
 * - `off` mode → pass-through (runs `fn` under today's busy_timeout, no row).
 * - `require` mode → an unacquirable lease throws {@link LeaseUnavailableError}
 *   before `fn` runs.
 *
 * @remarks A supplied execution context preserves its original deadline and requires
 * an explicit database path. Cancellation never grants degraded write permission.
 * Unsettled native resolution is reported explicitly; its opener is not preempted.
 * @example
 * ```ts
 * const value = await withWriterLease('project', 'brain', write, options);
 * ```
 * @typeParam T - Result of the accepted write callback.
 * @param scope - The cleo.db scope.
 * @param lane - The write lane.
 * @param fn - The work to run while holding the lease; receives the handle.
 * @param opts - Priority / TTL / re-entrancy options.
 * @returns The resolved value of `fn`.
 *
 * @task T11627
 */
export async function withWriterLease<T>(
  scope: LeaseScope,
  lane: LeaseLane,
  fn: (h: LeaseHandle) => Promise<T>,
  opts?: LeaseAcquireOptions,
): Promise<T> {
  const handle = await acquireWriterLease(scope, lane, opts);
  try {
    opts?.execution?.assertActive();
    return await fn(handle);
  } finally {
    await handle.release();
  }
}

/** A live writer lease another process holds on a store. */
export interface ForeignWriterLease {
  scope: string;
  lane: string;
  holderPid: number;
}

/**
 * The live writer leases on the store at `dbPath` held by OTHER processes:
 * active rows whose heartbeat is within their TTL. Read-only; `[]` when the
 * store or the lease table does not exist. A caller about to replace the
 * store file (a vault restore) refuses while any are held, since those
 * writers would keep writing to the replaced file (T12336).
 *
 * @param dbPath - The `cleo.db` file.
 * @param now - Clock (ms since epoch).
 * @returns The foreign live leases.
 */
export function foreignWriterLeases(
  dbPath: string,
  now: number = Date.now(),
): ForeignWriterLease[] {
  if (!existsSync(dbPath)) return [];
  const db = openNativeDatabase(dbPath, { readonly: true, enableWal: false });
  try {
    const present = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(WRITER_LEASES_TABLE);
    if (present === undefined) return [];
    const rows = db
      .prepare(
        `SELECT scope, lane, holder_pid AS holderPid, heartbeat_at AS heartbeatAt, ttl_ms AS ttlMs FROM ${WRITER_LEASES_TABLE} WHERE active = 1`,
      )
      .all() as Array<{
      scope: string;
      lane: string;
      holderPid: number;
      heartbeatAt: number;
      ttlMs: number;
    }>;
    return rows
      .filter((r) => r.holderPid !== process.pid && Number(r.heartbeatAt) + Number(r.ttlMs) > now)
      .map((r) => ({ scope: r.scope, lane: r.lane, holderPid: Number(r.holderPid) }));
  } finally {
    db.close();
  }
}

/**
 * Whether any other connection, in this process or another, has the store at
 * `dbPath` open right now, even an idle one: an exclusive-locking-mode
 * transaction cannot start while another connection holds the WAL index.
 * A caller about to replace the store file (a vault restore) refuses while
 * it does, since that connection would keep writing to the replaced file
 * (T12336). Close this process's own handles first. `false` when the file
 * does not exist.
 *
 * @param dbPath - The `cleo.db` file.
 * @returns `true` when the store is held open elsewhere.
 */
export function storeOpenElsewhere(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  const DatabaseSyncCtor = getDbSyncConstructor();
  // db-open-allowed: a lock probe; it must not set WAL or touch the store before taking the exclusive lock
  const probe = new DatabaseSyncCtor(dbPath, { timeout: 0 }); // schema-guard-exempt: a lock probe; it runs only BEGIN EXCLUSIVE and COMMIT
  try {
    probe.exec('PRAGMA locking_mode = EXCLUSIVE');
    probe.exec('BEGIN EXCLUSIVE');
    probe.exec('COMMIT');
    return false;
  } catch {
    return true;
  } finally {
    probe.close();
  }
}

// ── Cold-open lease (ST-3 · Seam 0 — the T5158 heal) ──────────────────────────

/**
 * The lease-table bootstrap DDL, applied idempotently to a native handle BEFORE
 * the cold-open claim txn. It is byte-equivalent (modulo `IF NOT EXISTS`) to the
 * `_t11891-writer-leases` migration so the claim can run before the full migration
 * (which is what creates these tables) executes inside the leased section. The
 * partial-unique index is identical to the migration's — AC1 holds whether the
 * tables came from here or from the migration.
 */
const COLD_OPEN_LEASE_BOOTSTRAP_DDL: readonly string[] = [
  // Reserve rootpage 2 for drizzle's migration journal — the FIRST table drizzle
  // `migrate()` creates on a fresh DB — BEFORE the lease tables claim it.
  //
  // SQLite assigns b-tree rootpages sequentially: the first `CREATE TABLE` on an
  // empty file takes page 2. Bootstrapping the lease tables here (a prerequisite of
  // the cold-open claim txn, which runs BEFORE the data migrations inside `fn`)
  // would otherwise plant the EMPTY `_writer_leases` table at page 2. After the
  // cold-open lease releases (`active = 0`), that page is an empty leaf — so a DB
  // whose page-2 bytes are later scribbled is NOT flagged by `PRAGMA
  // integrity_check` (no cells to traverse), silently masking real corruption that
  // `cleo doctor` / project-health probes must detect. Pre-creating the journal
  // table (identical DDL to migration-manager's reconcile path) keeps page 2 owned
  // by the always-populated `__drizzle_migrations` table exactly as on a lease-free
  // open — the corruption-detection contract is preserved and the heal is unchanged.
  // `IF NOT EXISTS` → a no-op re-running over an already-migrated DB.
  //
  // @task T11627
  `CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
     id INTEGER PRIMARY KEY,
     hash text NOT NULL,
     created_at numeric,
     name text,
     applied_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS ${WRITER_LEASES_TABLE} (
     id INTEGER PRIMARY KEY,
     scope TEXT NOT NULL,
     lane TEXT NOT NULL,
     holder_id TEXT NOT NULL,
     holder_pid INTEGER NOT NULL,
     epoch INTEGER NOT NULL,
     acquired_at INTEGER NOT NULL,
     heartbeat_at INTEGER NOT NULL,
     ttl_ms INTEGER NOT NULL,
     reentrancy_depth INTEGER NOT NULL DEFAULT 1,
     active INTEGER NOT NULL DEFAULT 1
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ${WRITER_LEASES_ACTIVE_INDEX} ON ${WRITER_LEASES_TABLE} (scope, lane) WHERE active = 1`,
  `CREATE TABLE IF NOT EXISTS ${WRITER_QUEUE_TABLE} (
     ticket INTEGER PRIMARY KEY AUTOINCREMENT,
     scope TEXT NOT NULL,
     lane TEXT NOT NULL,
     holder_id TEXT NOT NULL,
     priority INTEGER NOT NULL DEFAULT 100,
     enqueued_at INTEGER NOT NULL,
     deadline_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS ix_writer_queue_order ON ${WRITER_QUEUE_TABLE} (scope, lane, priority ASC, ticket ASC)`,
];

/**
 * Idempotently create the lease tables + the raw partial-unique active index on
 * `nativeDb`. Safe to call before any migration has run (the migration that
 * normally creates these tables executes INSIDE the leased cold-open section, so
 * the claim txn needs the tables present first). Each statement is `IF NOT EXISTS`
 * so a re-open over an already-migrated DB is a no-op.
 */
function ensureColdOpenLeaseTables(nativeDb: DatabaseSync): void {
  // Every object present: run no DDL at all, so a read-only open stays DDL-free (T15073).
  const present = nativeDb
    .prepare('SELECT count(*) AS n FROM main.sqlite_master WHERE name IN (?, ?, ?, ?, ?)')
    .get(
      '__drizzle_migrations',
      WRITER_LEASES_TABLE,
      WRITER_LEASES_ACTIVE_INDEX,
      WRITER_QUEUE_TABLE,
      'ix_writer_queue_order',
    ) as { n: number };
  if (present.n === COLD_OPEN_LEASE_BOOTSTRAP_DDL.length) return;
  for (const stmt of COLD_OPEN_LEASE_BOOTSTRAP_DDL) {
    nativeDb.exec(stmt);
  }
}

/** Options for existing cold-open calls and required domain establishment ownership.
 * @remarks Required ownership uses an operation-owned handle, never a domain cache.
 * @example
 * ```ts
 * const options: ColdOpenLeaseOptions = { requiredIdentity: resolveDbIdentity(store.db) };
 * ```
 */
export interface ColdOpenLeaseOptions
  extends Pick<LeaseAcquireOptions, 'priority' | 'ttlMs' | 'execution'> {
  /** Require exclusion even in off/local mode using the store's captured file generation. */
  requiredIdentity?: WriterLeaseIdentity;
}

/** A checkpoint for the actual persisted cold-open ownership grant.
 * @remarks `mutate` fences opted-in synchronous writes in their own transaction.
 * `assertHeld` cannot preempt or fence arbitrary callback writes.
 * @example
 * ```ts
 * await withColdOpenLease('project', native, async (ownership) => {
 *   ownership.assertHeld();
 *   return 'ready';
 * });
 * ```
 */
export interface ColdOpenLeaseGuard {
  /** Verify the same grant on the lease handle or another handle to the same main file.
   * @param target - Optional native handle whose main schema must expose the identical grant.
   * @returns Nothing when the persisted holder and epoch match.
   */
  assertHeld(target?: DatabaseSync): void;
  /** Admit synchronous writes after checking this grant inside their SQLite transaction.
   * @typeParam T - Synchronous mutation result.
   * @param target - Native handle for the captured database file, without an active transaction.
   * @param mutation - Synchronous writes; must not control or close the owned transaction.
   * @returns The result after committed writes; throws and rolls back before commit on failure.
   * @remarks Requires operation-owned schema authority. A checkpoint alone cannot fence writes.
   */
  mutate<T>(target: DatabaseSync, mutation: () => T): T;
}

/** Lexical membership expires when its owning callback returns. */
interface RequiredColdOpenScope {
  readonly parent?: RequiredColdOpenScope;
  readonly scope: LeaseScope;
  readonly path: string;
  readonly device: bigint;
  readonly inode: bigint;
  readonly guard: ColdOpenLeaseGuard;
  readonly execution?: OperationExecutionContext;
  active: boolean;
}

/** Operation-local membership, not a process-wide grant or domain-handle cache. */
const requiredColdOpenScope = new AsyncLocalStorage<RequiredColdOpenScope>();

/** Refuse replacement of the exact file protected by this operation. */
function assertColdOpenFile(frame: RequiredColdOpenScope): void {
  const current = statSync(frame.path, { bigint: true });
  if (!frame.active || current.dev !== frame.device || current.ino !== frame.inode) {
    throw new LeaseUnavailableError(
      frame.scope,
      'tasks',
      'required schema ownership expired or database file replaced',
    );
  }
}

/** Hold schema ownership independently of a callback that can close its domain handle. */
async function withRequiredColdOpenLease<T>(
  scope: LeaseScope,
  nativeDb: DatabaseSync,
  fn: (ownership: ColdOpenLeaseGuard) => Promise<T>,
  opts: ColdOpenLeaseOptions,
): Promise<T> {
  opts.execution?.assertActive();
  const captured = opts.requiredIdentity!;
  const path = realpathSync(captured.dbPath);
  const identity = statSync(path, { bigint: true });
  if (
    captured.scope !== scope ||
    captured.fileDevice !== String(identity.dev) ||
    captured.fileInode !== String(identity.ino)
  ) {
    throw new LeaseUnavailableError(
      scope,
      'tasks',
      'required schema identity is missing or its database file was replaced',
    );
  }
  const parent = requiredColdOpenScope.getStore();
  for (let frame = parent; frame; frame = frame.parent) {
    if (!frame.active)
      throw new LeaseUnavailableError(scope, 'tasks', 'expired lexical schema ownership');
    if (frame.path !== path) continue;
    assertColdOpenFile(frame);
    if (frame.scope !== scope)
      throw new LeaseUnavailableError(scope, 'tasks', 'nested schema scope mismatch');
    if (frame.execution && opts.execution && frame.execution !== opts.execution) {
      throw new LeaseUnavailableError(
        scope,
        'tasks',
        'nested schema ownership cannot replace execution authority',
      );
    }
    frame.execution?.assertActive();
    frame.guard.assertHeld(nativeDb);
    const result = await fn(frame.guard);
    assertColdOpenFile(frame);
    frame.guard.assertHeld();
    return result;
  }

  const remaining = opts.execution
    ? Math.max(1, opts.execution.deadlineAt - Date.now())
    : ACQUIRE_DEADLINE_MS;
  const owned = openNativeDatabase(path, { timeout: Math.min(ACQUIRE_DEADLINE_MS, remaining) });
  installSchemaWriteGuard(owned); // T12687
  try {
    opts.execution?.assertActive();
    const afterOpen = statSync(path, { bigint: true });
    if (afterOpen.dev !== identity.dev || afterOpen.ino !== identity.ino) {
      throw new LeaseUnavailableError(scope, 'tasks', 'database file changed during lease open');
    }
    return await runColdOpenLease(
      scope,
      owned,
      async (grant) => {
        const frame: RequiredColdOpenScope = {
          parent,
          scope,
          path,
          device: identity.dev,
          inode: identity.ino,
          get guard() {
            return guard;
          },
          execution: opts.execution,
          active: true,
        };
        const guard: ColdOpenLeaseGuard = {
          assertHeld(target) {
            assertColdOpenFile(frame);
            grant.assertHeld(target);
          },
          mutate(target, mutation) {
            assertColdOpenFile(frame);
            opts.execution?.assertActive();
            if (target !== nativeDb) {
              throw new LeaseUnavailableError(
                scope,
                'tasks',
                'schema mutation requires its captured native handle',
              );
            }
            if (target.isTransaction) {
              throw new LeaseUnavailableError(
                scope,
                'tasks',
                'schema mutation cannot borrow an active transaction',
              );
            }
            const previousTimeout = Number(
              target.prepare('PRAGMA busy_timeout').get()?.timeout ?? 0,
            );
            if (opts.execution) {
              target.exec(
                `PRAGMA busy_timeout = ${Math.max(0, Math.min(previousTimeout, opts.execution.deadlineAt - Date.now()))}`,
              );
            }
            try {
              target.exec('BEGIN IMMEDIATE');
              // Read on the actual writer after its lock, so a competing epoch change
              // cannot occur between ownership validation and these committed writes.
              const assertMutationOwnership = (): void => {
                guard.assertHeld(target);
                const lease = target
                  .prepare(
                    `SELECT heartbeat_at, ttl_ms FROM main.${WRITER_LEASES_TABLE} WHERE scope = ? AND lane = 'tasks' AND active = 1`,
                  )
                  .get(scope);
                if (!lease || Number(lease.heartbeat_at) + Number(lease.ttl_ms) <= Date.now()) {
                  throw new LeaseUnavailableError(
                    scope,
                    'tasks',
                    'schema mutation ownership expired',
                  );
                }
                opts.execution?.assertActive();
              };
              assertMutationOwnership();
              const result = mutation();
              if (
                result !== null &&
                (typeof result === 'object' || typeof result === 'function') &&
                'then' in result
              ) {
                throw new TypeError('schema mutation callback must be synchronous');
              }
              assertMutationOwnership();
              target.exec('COMMIT');
              return result;
            } catch (error) {
              if (target.isTransaction) target.exec('ROLLBACK');
              throw error;
            } finally {
              if (target.isOpen && opts.execution)
                target.exec(`PRAGMA busy_timeout = ${previousTimeout}`);
            }
          },
        };
        // The random holder and epoch must be visible through the actual callback
        // handle. Matching path strings alone cannot establish file identity.
        guard.assertHeld(nativeDb);
        try {
          const result = await requiredColdOpenScope.run(frame, () => fn(guard));
          guard.assertHeld();
          return result;
        } finally {
          frame.active = false;
        }
      },
      opts,
      true,
    );
  } finally {
    owned.close();
  }
}

/**
 * Lease the dual-scope-db COLD-OPEN critical section (Seam 0 — the T5158 heal).
 *
 * This is the high-value gate: it serializes the cold-open `reconcileJournal` +
 * `migrateWithRetry` write-txn — the precise span that races in T5158 — so EXACTLY
 * ONE process per scope runs it while peers `BEGIN IMMEDIATE`-queue and then observe
 * a ready DB. It heals the T5158 `E_NOT_INITIALIZED` / `E_INTERNAL` corruption
 * **with the supervisor daemon disabled** (`local` mode default). The caller
 * (`dual-scope-db.ts`) runs the exodus-on-open hook AFTER this lease releases — the
 * exodus engine owns its own single-flight lock + dedicated connections and
 * closes/re-opens handles, so it must not run under this row lease.
 *
 * Unlike {@link withWriterLease} it operates DIRECTLY on the already-opened native
 * handle — it never routes through the default resolver (which would re-enter
 * `openDualScopeDb` and recurse) and it bootstraps the lease tables first (the full
 * migration that creates them runs inside `fn`). The identity is bound to the
 * drizzle DB handle at construction via {@link registerDbIdentity} — this function
 * no longer records a process-global side effect (T12042).
 *
 * Mode semantics mirror {@link withWriterLease}:
 * - `off` → pass-through: runs `fn` under today's `busy_timeout=30000`, byte-
 *   identical to pre-lease cold-open behaviour.
 * - `local` / `supervisor` (demoted) → claim the row via `BEGIN IMMEDIATE`; on a
 *   contended live holder, spin under the busy-timeout-backstopped deadline, then
 *   degrade to running `fn` (busy_timeout still serializes the migrate write-txn).
 * - `require` → throw {@link LeaseUnavailableError} if the row cannot be taken.
 *
 * @typeParam T - Actual result of the admitted migration callback.
 * @remarks Scoped callbacks receive one original deadline and must cooperate at
 * their own asynchronous boundaries. Required ownership pins the captured file generation,
 * uses an independently owned handle, and refuses off/degraded execution. Explicit
 * checkpoints and publication checks do not fence arbitrary callback writes.
 * A committed callback result survives later
 * cancellation; cancellation never grants degraded migration permission.
 * @example
 * ```ts
 * const result = await withColdOpenLease('project', native, migrate, options);
 * ```
 * @param scope - The cleo.db scope being cold-opened.
 * @param nativeDb - The native handle the cold-open just created (pragmas applied).
 * @param fn - The cold-open body to run while holding the lease.
 * @param opts - Priority / TTL options. Cold-open defaults to highest priority
 *   ({@link SCHEMA_BOOTSTRAP_PRIORITY}) and a 60s TTL (schema bootstrap can be
 *   slow).
 * @returns The resolved value of `fn`.
 *
 * @task T11627
 * @task T12042 (E6-L12b — no process-global side effect)
 */
export async function withColdOpenLease<T>(
  scope: LeaseScope,
  nativeDb: DatabaseSync,
  fn: (ownership: ColdOpenLeaseGuard) => Promise<T>,
  opts?: ColdOpenLeaseOptions,
): Promise<T> {
  return opts?.requiredIdentity
    ? withRequiredColdOpenLease(scope, nativeDb, fn, opts)
    : runColdOpenLease(scope, nativeDb, fn, opts);
}

/** The claim each cold open holds now, by the handle it opened. */
const _coldOpenClaims = new WeakMap<
  DatabaseSync,
  { readonly scope: LeaseScope; readonly holderId: string; readonly epoch: number }
>();

/**
 * Say in the lease how long the cold open on this handle may still take, before work that blocks
 * for long (T16672). Without it the others give up after {@link ACQUIRE_DEADLINE_MS}, go on
 * unleased and each do the same work again. A holder that dies is still replaced at once.
 *
 * Does nothing on a handle without a claim. A failed update is logged: it costs the others their
 * wait, never this open.
 *
 * @param nativeDb - The handle {@link withColdOpenLease} runs on, outside a transaction.
 * @param ttlMs - Longest time the work may take, from now.
 * @task T16672
 */
export function extendColdOpenClaim(nativeDb: DatabaseSync, ttlMs: number): void {
  const claim = _coldOpenClaims.get(nativeDb);
  if (!claim) return;
  try {
    nativeDb
      .prepare(
        `UPDATE ${WRITER_LEASES_TABLE} SET ttl_ms = ?, heartbeat_at = ? ` +
          `WHERE scope = ? AND lane = 'tasks' AND holder_id = ? AND epoch = ? AND active = 1`,
      )
      .run(Math.ceil(ttlMs), Date.now(), claim.scope, claim.holderId, claim.epoch);
  } catch (error) {
    log().warn({ err: error, scope: claim.scope }, 'cold-open claim could not be extended');
  }
}

/** Shared row acquisition; required callers cannot take the compatibility fallback. */
async function runColdOpenLease<T>(
  scope: LeaseScope,
  nativeDb: DatabaseSync,
  fn: (ownership: ColdOpenLeaseGuard) => Promise<T>,
  opts?: ColdOpenLeaseOptions,
  required = false,
): Promise<T> {
  opts?.execution?.assertActive();
  const mode = required ? 'require' : effectiveMode();
  const rejectMutation = (): never => {
    throw new LeaseUnavailableError(
      scope,
      'tasks',
      'schema mutation requires operation-owned authority',
    );
  };
  const unleased: ColdOpenLeaseGuard = {
    assertHeld: () => opts?.execution?.assertActive(),
    mutate: rejectMutation,
  };

  // `off` mode — pure pass-through. busy_timeout=30000 on the connection still
  // serializes the migrate/reconcile write-txn exactly as before the lease.
  if (mode === 'off') {
    return fn(unleased);
  }

  // The lease tables MUST exist before the claim txn — the migration that creates
  // them runs inside `fn`, so bootstrap them idempotently here first.
  ensureColdOpenLeaseTables(nativeDb);
  // Defensive: the partial-unique active index MUST be present or AC1 is unenforced.
  assertWriterLeaseActiveIndexPresent(nativeDb);

  const lane: LeaseLane = 'tasks';
  const holderId = makeHolderId(lane);
  const ttlMs = opts?.ttlMs ?? COLD_OPEN_TTL_MS;
  const priority = opts?.priority ?? SCHEMA_BOOTSTRAP_PRIORITY;

  // Bounded acquire window — never wait longer than the lease TTL. busy_timeout on
  // the IMMEDIATE lock backstops every individual claim attempt.
  const acquireWindowMs = Math.min(ACQUIRE_DEADLINE_MS, Math.max(1, ttlMs));
  const begun = Date.now();
  const judged = new Map<string, HolderVerdict>();
  let enqueued = false;
  let epoch: number | null = null;
  try {
    for (;;) {
      opts?.execution?.assertActive();
      let claim = tryClaimOnce(nativeDb, scope, lane, holderId, ttlMs, opts?.execution);
      const verdict = typeof claim === 'number' || (await isHolderGone(claim, judged));
      if (typeof claim !== 'number' && verdict === true)
        claim = tryClaimOnce(nativeDb, scope, lane, holderId, ttlMs, opts?.execution, claim);
      if (typeof claim === 'number') {
        epoch = claim;
        _coldOpenClaims.set(nativeDb, { scope, holderId, epoch });
        if (enqueued) dequeueWaiter(nativeDb, scope, lane, holderId, opts?.execution !== undefined);
        break;
      }
      if (!enqueued) {
        opts?.execution?.assertActive();
        enqueueWaiter(nativeDb, scope, lane, holderId, priority, ttlMs);
        enqueued = true;
      }
      const deadline = Math.min(
        waitDeadline(claim, verdict, begun, acquireWindowMs),
        opts?.execution?.deadlineAt ?? Infinity,
      );
      announceWait(scope, claim, deadline);
      if (Date.now() >= deadline) {
        if (enqueued) dequeueWaiter(nativeDb, scope, lane, holderId, opts?.execution !== undefined);
        opts?.execution?.assertActive();
        if (mode === 'require' || opts?.execution) {
          // @sync-invariant none:local-only a lease is one machine's; a refused open wrote nothing
          throw refusedBy(
            scope,
            lane,
            claim,
            `cold-open: live holder (pid ${claim.holder_pid}) did not release within deadline`,
          );
        }
        // local/supervisor: degrade to today's behaviour — run the cold-open under
        // busy_timeout, which still serializes the migrate write-txn.
        log().warn(
          { scope },
          'cold-open writer-lease acquire deadline exceeded; proceeding under ' +
            'busy_timeout fallback (degraded)',
        );
        return fn(unleased);
      }
      await sleepAsync(Math.min(CLAIM_RETRY_DELAY_MS, Math.max(0, deadline - Date.now())));
    }

    // Retain an actual committed callback result even if cancellation arrives afterwards.
    opts?.execution?.assertActive();
    return await fn({
      mutate: rejectMutation,
      assertHeld(target = nativeDb) {
        const row = target
          .prepare(
            `SELECT holder_id, epoch FROM main.${WRITER_LEASES_TABLE} WHERE scope = ? AND lane = ? AND active = 1`,
          )
          .get(scope, lane);
        if (!row || row.holder_id !== holderId || row.epoch !== epoch) {
          throw new LeaseUnavailableError(
            scope,
            lane,
            'required schema ownership is stale or belongs to another database',
          );
        }
      },
    });
  } finally {
    if (enqueued) dequeueWaiter(nativeDb, scope, lane, holderId, opts?.execution !== undefined);
    if (epoch !== null) {
      _coldOpenClaims.delete(nativeDb);
      releaseColdOpenClaim(nativeDb, scope, lane, holderId, epoch, opts?.execution !== undefined);
    }
  }
}
