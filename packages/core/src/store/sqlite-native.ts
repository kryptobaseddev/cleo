/**
 * Leaf module for node:sqlite native binding access.
 *
 * This file MUST have no imports that transitively reach back to any CLEO
 * module that participates in the agent-resolver → dispatch-trace →
 * extraction-gate → graph-auto-populate → memory-sqlite → sqlite.ts cycle
 * (see T1325/T1331; the dispatch-trace writer was removed by T13946, the
 * leaf rule stays). Only node builtins are imported below this line.
 *
 * ## Why this exists
 *
 * `sqlite.ts` previously declared `let _DatabaseSyncCtor = null` at module
 * scope. When Vitest eagerly traced the dynamic `import('../memory/dispatch-trace.js')`
 * that `agent-resolver.ts` had until T13946, it re-entered `sqlite.ts` before the
 * module finished initializing. Because `let` declarations in ESM are hoisted (TDZ) but not yet
 * initialized at re-entry, any access to `_DatabaseSyncCtor` throws
 * `Cannot access '_DatabaseSyncCtor' before initialization`.
 *
 * The v2 fix moved the constructor cache into this leaf module. The v3 fix
 * (T1331) goes further: `openNativeDatabase` itself now lives here so that
 * `sqlite.ts` has ZERO value-binding imports from `sqlite-native.ts` at module
 * scope. `sqlite.ts` only re-exports this module's symbols — re-exports are
 * live-binding getters (Vite transforms them as property accessors, not `const`
 * bindings), so they cannot be in TDZ during module initialization.
 *
 * ## Invariant (updated T9024)
 *
 * Modules imported here MUST NOT have live bindings that participate in the
 * agent-resolver TDZ cycle. Node builtins (fs, os, path, module) are always
 * safe. `sqlite-pragmas.ts` is now also safe (confirmed T9024): its only
 * import is `import type { DatabaseSync } from 'node:sqlite'` — a type-only
 * import erased at runtime, so it never enters the live binding graph. All
 * other CLEO modules remain forbidden here.
 *
 * It also holds the store-open schema snapshot (`withSchemaSnapshot`,
 * `schemaObjectExists`, `schemaObjectSql`, `tableColumns`; T15076), which
 * imports nothing.
 *
 * @module sqlite-native
 * @task T1331
 * @epic T1323
 */

import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
// T9024: sqlite-pragmas.ts has only `import type { DatabaseSync } from 'node:sqlite'`
// and zero CLEO-module deps — so importing it here does NOT re-introduce the TDZ
// cycle described in T1331/T1325. The cycle risk was from full CLEO imports; a
// type-only import leaf is safe. Confirmed by the full Vitest suite passing.
import { openUnlessRestoring } from './restore-marker.js';
import { applyPerfPragmas, readJournalMode, testForeignKeysOff } from './sqlite-pragmas.js';

const _require = createRequire(import.meta.url);

/** Load the installed optional vector extension on an extension-enabled native handle. */
export function loadSqliteVecExtension(db: DatabaseSync): boolean {
  try {
    const sqliteVec = _require('sqlite-vec') as typeof import('sqlite-vec');
    sqliteVec.load(db);
    return true;
  } catch {
    return false;
  }
}

/** Re-exported DatabaseSync type for consumers of this leaf module. */
export type DatabaseSync = _DatabaseSyncType;

/**
 * Cached node:sqlite DatabaseSync constructor.
 *
 * Initialized to `null` and populated on first call to
 * {@link getDbSyncConstructor}. Lives in this leaf module (zero CLEO imports)
 * so that the TDZ cycle described above cannot reach it.
 */
let _ctor: (new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync) | null =
  null;

/**
 * Returns the node:sqlite DatabaseSync constructor, loading it on first call.
 *
 * Uses `createRequire` rather than a top-level `import` because Vitest/Vite
 * cannot resolve `node:sqlite` as an ESM import (it strips the `node:` prefix
 * in some environments). The constructor is memoized after the first call.
 *
 * This function is safe to call from module initialization code in `sqlite.ts`
 * and any other consumer because this leaf module has no CLEO imports and
 * therefore cannot participate in a circular-import cycle.
 *
 * @returns The DatabaseSync class constructor from node:sqlite.
 */
export function getDbSyncConstructor(): new (
  ...args: ConstructorParameters<typeof _DatabaseSyncType>
) => DatabaseSync {
  if (_ctor === null) {
    const mod = _require('node:sqlite') as {
      DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
    };
    _ctor = mod.DatabaseSync;
  }
  return _ctor;
}

/**
 * Resolve a path to its real, absolute form. Falls back to a non-realpath
 * absolute resolution when the file does not exist yet (the common case for
 * a fresh tasks.db about to be created).
 */
function resolveAbsoluteSafe(p: string): string {
  const abs = isAbsolute(p) ? p : resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const missingParts: string[] = [];
    let cursor = abs;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      missingParts.unshift(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cursor = parent;
      try {
        return join(realpathSync(cursor), ...missingParts);
      } catch {}
    }
  }
}

/** Returns true when `child` is the same path as `parent` or nested under it. */
function isPathUnder(child: string, parent: string): boolean {
  if (child === parent) return true;
  const withSep = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(withSep);
}

/**
 * Vitest production-DB leak guard.
 *
 * Under `process.env.VITEST`, refuses to open any SQLite path that is not
 * inside an isolated test root. The chokepoint lives here, in
 * {@link openNativeDatabase}, so every CLEO database surface (tasks.db,
 * brain.db, signaldock.db, nexus.db, telemetry.db, migration tmp dbs, …)
 * is covered by a single check that no caller can bypass.
 *
 * Allowed paths:
 *  - `:memory:` — in-memory dbs are inherently isolated.
 *  - Anything below `os.tmpdir()` (canonicalised via realpath).
 *  - Anything below a directory listed in `CLEO_TEST_ALLOWED_DB_ROOTS`
 *    (`:`-separated list of absolute paths) — opt-in for integration tests.
 *
 * There is no override for a real project or CLEO-home store (T15087): the
 * former `CLEO_TEST_ALLOW_PROJECT_DB=true` opened every path, and a test that
 * used it rebound the live project store's replica. A test that needs a store
 * builds one under its sandbox.
 *
 * Anything else throws synchronously, BEFORE the SQLite handle is opened.
 * Background: a vitest run leaked task fixtures (T9001…T9010) into the
 * project's production tasks.db on 2026-05-06 because library helpers like
 * `lifecycle/pipeline.ts` call `getDb()` with no `cwd`, silently falling
 * back to `process.cwd()/.cleo/tasks.db`. This guard makes that class of
 * leak fail loudly instead of silently mutating production state.
 */
function assertVitestSafePath(path: string): void {
  if (process.env.VITEST !== 'true') return;
  if (path === ':memory:') return;
  if (path === '' || path === '/dev/null') return;

  const resolved = resolveAbsoluteSafe(path);
  const tmpRoot = resolveAbsoluteSafe(tmpdir());
  if (isPathUnder(resolved, tmpRoot)) return;

  const allowList = (process.env.CLEO_TEST_ALLOWED_DB_ROOTS ?? '')
    .split(delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const root of allowList) {
    if (isPathUnder(resolved, resolveAbsoluteSafe(root))) return;
  }

  throw new Error(
    `[CLEO test isolation guard] Refusing to open SQLite at "${resolved}" ` +
      `during a vitest run. Tests MUST use an isolated database under ` +
      `os.tmpdir() (e.g. via fs.mkdtemp(os.tmpdir(), 'cleo-test-')). ` +
      `If this open is intentional (integration/e2e suite), extend ` +
      `CLEO_TEST_ALLOWED_DB_ROOTS=<absPath>:<absPath> with a fixture root. ` +
      `Prevents the T9001-style production-fixture leak (2026-05-06).`,
  );
}

/**
 * Open a node:sqlite DatabaseSync with CLEO standard pragmas.
 *
 * This function lives in the leaf module (zero CLEO imports) so that callers
 * in the agent-resolver cycle can reach it without triggering a TDZ on any
 * Vite SSR binding. `sqlite.ts` re-exports this symbol — callers that already
 * import from `sqlite.js` continue to work unchanged.
 *
 * CRITICAL: WAL mode is verified, not just requested. If another process holds
 * an EXCLUSIVE lock in DELETE mode, PRAGMA journal_mode=WAL silently returns
 * 'delete'. This caused data loss (T5173) when concurrent processes opened
 * the same database — writes were silently dropped under lock contention.
 *
 * Under vitest, {@link assertVitestSafePath} blocks any open against a
 * path outside an isolated test root. See that function's doc for opt-outs.
 *
 * @param path - Absolute path to the SQLite database file.
 * @param options - Optional open settings.
 * @returns An open DatabaseSync instance with WAL and busy_timeout applied.
 * @task T1331
 */
export function openNativeDatabase(
  path: string,
  options?: {
    readonly?: boolean;
    timeout?: number;
    enableWal?: boolean;
    allowExtension?: boolean;
  },
): DatabaseSync {
  assertVitestSafePath(path);
  const DatabaseSyncCtor = getDbSyncConstructor();
  // T13258: never open a store file a restore is replacing (checked before
  // and after the open).
  const db = openUnlessRestoring(
    path,
    () =>
      new DatabaseSyncCtor(path, {
        // schema-guard-exempt: the native chokepoint; every writable caller installs the guard
        enableForeignKeyConstraints: true,
        readOnly: options?.readonly ?? false,
        // Default handle-open lock timeout mirrors the SSoT busy_timeout
        // (specs/sqlite-pragmas.json — raised 5000 → 30000 in T11363).
        timeout: options?.timeout ?? 30000,
        allowExtension: options?.allowExtension ?? false,
      }),
  );

  // Apply canonical pragma set via SSoT (T9024 — removed inline duplication).
  // applyPerfPragmas is safe to import here: sqlite-pragmas.ts has only
  // `import type { DatabaseSync } from 'node:sqlite'` and zero CLEO deps,
  // so it does not participate in the agent-resolver TDZ cycle (T1331).
  // WAL is handled separately below (with retry logic), so disable here.
  applyPerfPragmas(db, {
    enableWal: false, // WAL applied below with retry (T1331)
    busyTimeoutMs: options?.timeout ?? 30000, // SSoT busy_timeout (T11363)
  });

  // Enable WAL for concurrent multi-process access (ADR-006, ADR-010)
  if (options?.enableWal !== false) {
    const MAX_WAL_RETRIES = 3;
    const RETRY_DELAY_MS = 200;
    // WAL persists in the file: a store already in WAL needs no write (T15080).
    let walSet = readJournalMode(db) === 'wal';

    for (let attempt = 1; !walSet && attempt <= MAX_WAL_RETRIES; attempt++) {
      db.exec('PRAGMA journal_mode=WAL');

      // CRITICAL: Verify WAL was actually set — the PRAGMA returns the mode
      // that was applied, which may be 'delete' if another connection holds a lock
      const result = db.prepare('PRAGMA journal_mode').get() as Record<string, unknown> | undefined;
      const currentMode = (result?.journal_mode as string)?.toLowerCase?.() ?? 'unknown';

      if (currentMode === 'wal') {
        walSet = true;
        break;
      }

      // WAL not set — another connection likely holds an EXCLUSIVE lock
      if (attempt < MAX_WAL_RETRIES) {
        // Sync sleep via Atomics for retry delay (node:sqlite is sync-only)
        const buf = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(buf), 0, 0, RETRY_DELAY_MS * attempt);
      }
    }

    if (!walSet) {
      // Verify one final time
      const finalResult = db.prepare('PRAGMA journal_mode').get() as
        | Record<string, unknown>
        | undefined;
      const finalMode = (finalResult?.journal_mode as string)?.toLowerCase?.() ?? 'unknown';

      if (finalMode !== 'wal') {
        db.close();
        throw new Error(
          `CRITICAL: Failed to set WAL journal mode after ${MAX_WAL_RETRIES} attempts. ` +
            `Database is in '${finalMode}' mode. Another process likely holds an EXCLUSIVE lock ` +
            `on ${path}. Refusing to open — concurrent writes in DELETE mode cause data loss. ` +
            `Kill other cleo processes and retry. (T5173)`,
        );
      }
    }
  }

  // FK enforcement on, under vitest too (T13228); a test whose fixtures seed
  // out of FK order opts out explicitly.
  db.exec(`PRAGMA foreign_keys=${testForeignKeysOff() ? 'OFF' : 'ON'}`);

  return db;
}

// ---------------------------------------------------------------------------
// Schema snapshot (T15076)
//
// One read of `main.sqlite_master` and the table column lists per store open
// pass, instead of one probe statement per question. It lives in this leaf
// (it imports nothing) because every store open already loads this module, so
// the snapshot adds no module to a command's startup graph (gate 39).
//
// The open pass asks "does table X exist", "does index Y exist", "what columns
// does Z have" a few thousand times per command (row identity, sync capture,
// owned triggers, twin collapse). Inside `withSchemaSnapshot` those questions
// are answered from one `sqlite_master` read and one column read, both taken
// lazily; outside it every helper queries the store directly, as before.
//
// Staleness: while a scope is active the handle's `exec` and `prepare` are
// observed. A script run through `exec` that can change the schema (`CREATE`,
// `DROP`, `ALTER`) or undo a change (`ROLLBACK`) drops the snapshot before it
// runs (the next question re-reads it); one that only creates or drops
// triggers keeps the tables, columns and indexes and re-reads the trigger
// names when next asked; `CREATE … IF NOT EXISTS` of an object the snapshot
// holds, and `CREATE TEMP`, change nothing it holds. A prepared statement that
// can change the schema switches the scope to direct probes for its remainder
// (it may run at any later time). A scope covers one pass on one connection;
// it does not see schema changes made by another connection during the pass,
// so a pass that takes the cold-open lease opens its scope inside the lease.
// ---------------------------------------------------------------------------

/** A schema object type as `sqlite_master.type` reports it. */
export type SchemaObjectType = 'table' | 'index' | 'trigger' | 'view';

/** One column of a `main` table, as `PRAGMA table_info` reports it. */
export interface SchemaColumn {
  readonly name: string;
  readonly type: string;
  readonly pk: number;
}

/** Statements that change the schema, or roll back a change, so a snapshot may be stale after them. */
const SCHEMA_CHANGE = /\b(?:CREATE|DROP|ALTER|ROLLBACK)\b/i;

/** `CREATE TEMP …` changes only the `temp` schema, which the snapshot does not hold. */
const CREATE_TEMP = /\bCREATE\s+TEMP(?:ORARY)?\b/gi;

/** `CREATE TRIGGER` / `DROP TRIGGER`: changes no table, column or index. */
const TRIGGER_DDL = /\b(?:CREATE|DROP)\s+TRIGGER\b/gi;

/**
 * What a script run through `exec` may change in the `main` schema: `none`,
 * `triggers` only, or anything (`all`, also for a `ROLLBACK`). Conservative:
 * a word in a string literal counts.
 */
function schemaChangeOf(sql: string, snapshot: Snapshot | undefined): 'none' | 'triggers' | 'all' {
  const main = sql.replace(CREATE_TEMP, '');
  if (!SCHEMA_CHANGE.test(main)) return 'none';
  if (snapshot && createsOnlyExisting(main, snapshot)) return 'none';
  return SCHEMA_CHANGE.test(main.replace(TRIGGER_DDL, '')) ? 'all' : 'triggers';
}

/** `CREATE [UNIQUE] <type> IF NOT EXISTS [main.]<name>` at the start of the input. */
const CREATE_IF_NOT_EXISTS =
  /^CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX|TRIGGER|VIEW)\s+IF\s+NOT\s+EXISTS\s+(?:(?:main|"main")\s*\.\s*)?(?:"((?:[^"]|"")+)"|`([^`]+)`|\[([^\]]+)\]|(\w+))/i;

/**
 * Whether every schema keyword in `sql` opens a `CREATE … IF NOT EXISTS` of
 * a `main` object the snapshot already holds: such a script changes nothing.
 */
function createsOnlyExisting(sql: string, snapshot: Snapshot): boolean {
  const keywords = new RegExp(SCHEMA_CHANGE.source, 'gi');
  for (let m = keywords.exec(sql); m !== null; m = keywords.exec(sql)) {
    const create = CREATE_IF_NOT_EXISTS.exec(sql.slice(m.index));
    if (!create) return false;
    const [, type = '', dq, bq, sq, bare] = create;
    const name = dq?.replaceAll('""', '"') ?? bq ?? sq ?? bare ?? '';
    if (!snapshot.objects.has(key(type.toLowerCase(), name))) return false;
    if (type.toLowerCase() === 'trigger' && snapshot.triggersStale) return false;
  }
  return true;
}

/** Leading whitespace and comments, then the first keyword of one statement. */
const FIRST_KEYWORD = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(\w+)(?:\s+(\w+))?/;

/**
 * Whether one prepared statement may change the `main` schema (or undo a
 * change): it starts with `CREATE` (not `CREATE TEMP`), `DROP`, `ALTER`
 * or `ROLLBACK`. A query that merely mentions those words does not.
 */
function statementMayChangeSchema(sql: string): boolean {
  const [, first = '', second = ''] = FIRST_KEYWORD.exec(sql) ?? [];
  const verb = first.toUpperCase();
  if (verb === 'CREATE') return !/^TEMP(?:ORARY)?$/i.test(second);
  return verb === 'DROP' || verb === 'ALTER' || verb === 'ROLLBACK';
}

interface Snapshot {
  /** `<type>\0<name>` of every `main` schema object. */
  readonly objects: Set<string>;
  /** Names of the virtual tables (their columns are read on their own). */
  readonly virtualTables: Set<string>;
  /** `<type>\0<name>` → `sqlite_master.sql`, read on the first SQL question. */
  sql?: Map<string, string | null>;
  /** Trigger DDL ran since {@link Snapshot.objects} was read: re-read the trigger names. */
  triggersStale?: boolean;
  /** Table and view columns cached inside this snapshot scope. */
  columns?: Map<string, SchemaColumn[]>;
  /** Whether {@link Snapshot.columns} holds every ordinary `main` table from the bulk read. */
  columnsComplete?: boolean;
  /** Distinct unprefetched ordinary-table single reads taken so far (promotes to bulk on broad use). */
  singleTableReads?: number;
  /** Set when the `pragma_table_info(m.name)` join is unavailable on this store; falls back to per-table reads. */
  bulkJoinUnsupported?: boolean;
}

interface Scope {
  depth: number;
  snapshot: Snapshot | undefined;
  /** A schema change was prepared: answer directly for the rest of the scope. */
  bypass: boolean;
}

const scopes = new WeakMap<DatabaseSync, Scope>();

/** The active, usable scope for `db`, if any. */
function activeScope(db: DatabaseSync): Scope | undefined {
  const scope = scopes.get(db);
  return scope && !scope.bypass ? scope : undefined;
}

function snapshotOf(db: DatabaseSync, scope: Scope): Snapshot {
  if (scope.snapshot) return scope.snapshot;
  const rows = db
    .prepare(
      // A virtual table is the only table without a b-tree (rootpage 0), so
      // the read never touches the (large) sql text.
      `SELECT type, name, (type = 'table' AND rootpage = 0) AS virtual FROM main.sqlite_master`,
    )
    .all() as Array<{ type: string; name: string; virtual: number }>;
  const snapshot: Snapshot = {
    objects: new Set(rows.map((r) => key(r.type, r.name))),
    virtualTables: new Set(rows.filter((r) => r.virtual === 1).map((r) => r.name)),
  };
  scope.snapshot = snapshot;
  return snapshot;
}

function key(type: string, name: string): string {
  return `${type}\0${name}`;
}

/** Re-read the trigger names after trigger DDL (one statement). */
function refreshTriggers(db: DatabaseSync, snapshot: Snapshot): void {
  for (const k of snapshot.objects) if (k.startsWith('trigger\0')) snapshot.objects.delete(k);
  const rows = db
    .prepare("SELECT name FROM main.sqlite_master WHERE type = 'trigger'")
    .all() as Array<{ name: string }>;
  for (const r of rows) snapshot.objects.add(key('trigger', r.name));
  snapshot.triggersStale = false;
}

/** Read one table's columns directly. */
function readColumns(db: DatabaseSync, table: string): SchemaColumn[] {
  return db.prepare('SELECT name, type, pk FROM pragma_table_info(?)').all(table) as Array<{
    name: string;
    type: string;
    pk: number;
  }>;
}

/**
 * Observe the handle's `exec` and `prepare` for schema changes while a
 * scope is active. Returns the function that removes the observers.
 */
function observe(db: DatabaseSync, scope: Scope): () => void {
  const proto: DatabaseSync = Object.getPrototypeOf(db);
  const exec = db.exec;
  const prepare = db.prepare;
  // Put back whatever own properties the handle had (another observer's).
  const ownExec = Object.getOwnPropertyDescriptor(db, 'exec');
  const ownPrepare = Object.getOwnPropertyDescriptor(db, 'prepare');
  let active = true;
  const observedExec = (sql: string): void => {
    if (!active) {
      (ownExec ? exec : proto.exec).call(db, sql);
      return;
    }
    const change = schemaChangeOf(sql, scope.snapshot);
    if (change === 'all') scope.snapshot = undefined;
    else if (change === 'triggers' && scope.snapshot) {
      // Tables, columns and indexes stand; only the trigger names and SQL may differ.
      scope.snapshot.triggersStale = true;
      scope.snapshot.sql = undefined;
    }
    try {
      exec.call(db, sql);
    } catch (err) {
      // A script that failed part-way may have changed anything before the failure.
      if (change !== 'none') scope.snapshot = undefined;
      throw err;
    }
  };
  const observedPrepare = (sql: string) => {
    if (!active) return (ownPrepare ? prepare : proto.prepare).call(db, sql);
    if (statementMayChangeSchema(sql)) {
      scope.snapshot = undefined;
      scope.bypass = true;
    }
    return prepare.call(db, sql);
  };
  db.exec = observedExec;
  db.prepare = observedPrepare;
  // Put back only what is still ours: a wrapper installed during the scope
  // (the uid-trigger arm, T15073) stays, or the scope's end would disarm it.
  // Marking `active = false` turns the chained observer into a pass-through (T15131).
  return () => {
    active = false;
    if (db.exec === observedExec) {
      if (ownExec) Object.defineProperty(db, 'exec', ownExec);
      else Reflect.deleteProperty(db, 'exec');
    }
    if (db.prepare === observedPrepare) {
      if (ownPrepare) Object.defineProperty(db, 'prepare', ownPrepare);
      else Reflect.deleteProperty(db, 'prepare');
    }
  };
}

/**
 * Run `fn` with schema questions on `db` answered from one snapshot of
 * `main.sqlite_master` and the column lists (see the module doc for when the
 * snapshot is dropped). Nested scopes on the same handle share the outer one.
 * A promise result keeps the scope open until it settles.
 *
 * @param db - The connection the pass runs on.
 * @param fn - The pass.
 * @returns What `fn` returns.
 */
export function withSchemaSnapshot<T>(db: DatabaseSync, fn: () => T): T {
  let scope = scopes.get(db);
  let unobserve: (() => void) | undefined;
  if (scope) {
    scope.depth += 1;
  } else {
    scope = { depth: 1, snapshot: undefined, bypass: false };
    scopes.set(db, scope);
    unobserve = observe(db, scope);
  }
  const active = scope;
  const leave = (): void => {
    active.depth -= 1;
    if (active.depth > 0) return;
    scopes.delete(db);
    unobserve?.();
  };
  let result: T;
  try {
    result = fn();
  } catch (err) {
    leave();
    throw err;
  }
  if (result instanceof Promise) {
    return result.finally(leave) as T;
  }
  leave();
  return result;
}

/**
 * Whether a schema object of `type` named `name` exists in `main`.
 *
 * @param db - Connection on the store.
 * @param type - The `sqlite_master.type`.
 * @param name - The `sqlite_master.name`.
 */
export function schemaObjectExists(
  db: DatabaseSync,
  type: SchemaObjectType,
  name: string,
): boolean {
  const scope = activeScope(db);
  if (!scope) return schemaObjectSql(db, type, name) !== undefined;
  const snapshot = snapshotOf(db, scope);
  if (type === 'trigger' && snapshot.triggersStale) refreshTriggers(db, snapshot);
  return snapshot.objects.has(key(type, name));
}

/**
 * The stored SQL of a `main` schema object: `undefined` when it does not
 * exist, `null` when it has none (an automatic index).
 *
 * @param db - Connection on the store.
 * @param type - The `sqlite_master.type`.
 * @param name - The `sqlite_master.name`.
 */
export function schemaObjectSql(
  db: DatabaseSync,
  type: SchemaObjectType,
  name: string,
): string | null | undefined {
  const scope = activeScope(db);
  if (scope) {
    const snapshot = snapshotOf(db, scope);
    if (!snapshot.sql) {
      const rows = db.prepare('SELECT type, name, sql FROM main.sqlite_master').all() as Array<{
        type: string;
        name: string;
        sql: string | null;
      }>;
      snapshot.sql = new Map(rows.map((r) => [key(r.type, r.name), r.sql]));
    }
    return snapshot.sql.get(key(type, name));
  }
  const row = db
    .prepare('SELECT sql FROM main.sqlite_master WHERE type = ? AND name = ?')
    .get(type, name) as { sql: string | null } | undefined;
  return row === undefined ? undefined : row.sql;
}

/**
 * Preload column metadata for a bounded set of `main` tables inside an active
 * {@link withSchemaSnapshot} scope using one narrowed `pragma_table_info` join
 * (T15807). Avoids scanning every table and view in `sqlite_master` when a
 * caller only inspects a known subset (such as cold open's `__drizzle_migrations`
 * and `ROW_IDENTITY` tables). No-op outside a snapshot scope or when the bulk
 * column map is already complete.
 *
 * @param db - Connection on the store.
 * @param tables - Table names the caller expects to inspect.
 */
export function prefetchTableColumns(db: DatabaseSync, tables: Iterable<string>): void {
  const scope = activeScope(db);
  if (!scope) return;
  const snapshot = snapshotOf(db, scope);
  if (snapshot.columnsComplete || snapshot.bulkJoinUnsupported) return;
  let columns = snapshot.columns;
  if (!columns) {
    columns = new Map<string, SchemaColumn[]>();
    snapshot.columns = columns;
  }
  const needed: string[] = [];
  const seen = new Set<string>();
  for (const table of tables) {
    if (seen.has(table) || columns.has(table)) continue;
    seen.add(table);
    if (snapshot.objects.has(key('table', table)) && !snapshot.virtualTables.has(table)) {
      needed.push(table);
    }
  }
  if (needed.length === 0) return;
  if (needed.length === 1) {
    const only = needed[0] as string;
    columns.set(only, readColumns(db, only));
    return;
  }
  const placeholders = needed.map(() => '?').join(', ');
  try {
    const rows = db
      .prepare(
        `SELECT m.name AS tbl, p.name AS name, p.type AS type, p.pk AS pk
           FROM main.sqlite_master m, pragma_table_info(m.name) p
          WHERE m.type = 'table'
            AND m.rootpage <> 0
            AND m.name IN (${placeholders})
          ORDER BY m.name, p.cid`,
      )
      .all(...needed) as Array<{ tbl: string; name: string; type: string; pk: number }>;
    for (const table of needed) columns.set(table, []);
    for (const { tbl, name, type, pk } of rows) {
      const list = columns.get(tbl);
      if (list) list.push({ name, type, pk });
    }
  } catch {
    for (const table of needed) columns.delete(table);
    snapshot.bulkJoinUnsupported = true;
  }
}

/**
 * The columns of a `main` table or view (empty when it does not exist), in
 * declaration order.
 *
 * Inside {@link withSchemaSnapshot}:
 * - missing names return `[]` from the object set with zero SQL queries;
 * - views and virtual tables are read on demand and cached;
 * - the first unprefetched ordinary table uses a single `pragma_table_info`
 *   read, and broader unprefetched access promotes to one table-only bulk read
 *   (excluding views) with automatic fallback when the `pragma_table_info` join
 *   is unavailable (T15807).
 *
 * @param db - Connection on the store.
 * @param table - The table or view name.
 */
export function tableColumns(db: DatabaseSync, table: string): readonly SchemaColumn[] {
  const scope = activeScope(db);
  if (!scope) return readColumns(db, table);
  const snapshot = snapshotOf(db, scope);
  let columns = snapshot.columns;
  if (!columns) {
    columns = new Map<string, SchemaColumn[]>();
    snapshot.columns = columns;
  }
  const cached = columns.get(table);
  if (cached) return cached;
  const isTable = snapshot.objects.has(key('table', table));
  const isView = snapshot.objects.has(key('view', table));
  if (!isTable && !isView) return [];
  if (isView || snapshot.virtualTables.has(table) || snapshot.bulkJoinUnsupported) {
    const own = readColumns(db, table);
    columns.set(table, own);
    return own;
  }
  if (snapshot.columnsComplete) return [];
  const misses = (snapshot.singleTableReads ?? 0) + 1;
  snapshot.singleTableReads = misses;
  if (misses === 1) {
    const own = readColumns(db, table);
    columns.set(table, own);
    return own;
  }
  readAllColumns(db, snapshot);
  const afterBulk = columns.get(table);
  if (afterBulk) return afterBulk;
  if (snapshot.columnsComplete) return [];
  const own = readColumns(db, table);
  columns.set(table, own);
  return own;
}

/**
 * Every ordinary `main` table's columns in one statement (excluding views and
 * virtual tables, which are read on demand so cold opens never expand view SQL
 * or touch unloaded virtual-table modules such as `vec0`, T15807). Should the
 * join fail on a store without a usable `pragma_table_info` join, marks
 * `bulkJoinUnsupported` so callers fall back to per-table reads.
 */
function readAllColumns(db: DatabaseSync, snapshot: Snapshot): Map<string, SchemaColumn[]> {
  let columns = snapshot.columns;
  if (!columns) {
    columns = new Map<string, SchemaColumn[]>();
    snapshot.columns = columns;
  }
  try {
    const rows = db
      .prepare(
        `SELECT m.name AS tbl, p.name AS name, p.type AS type, p.pk AS pk
           FROM main.sqlite_master m, pragma_table_info(m.name) p
          WHERE m.type = 'table'
            AND m.rootpage <> 0
          ORDER BY m.name, p.cid`,
      )
      .all() as Array<{ tbl: string; name: string; type: string; pk: number }>;
    const seen = new Set<string>();
    for (const { tbl, name, type, pk } of rows) {
      let list = columns.get(tbl);
      if (!seen.has(tbl)) {
        list = [];
        columns.set(tbl, list);
        seen.add(tbl);
      }
      (list as SchemaColumn[]).push({ name, type, pk });
    }
    snapshot.columnsComplete = true;
  } catch {
    snapshot.bulkJoinUnsupported = true;
  }
  return columns;
}
