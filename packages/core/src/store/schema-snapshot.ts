/**
 * One read of `main.sqlite_master` and the table column lists per store open
 * pass, instead of one probe statement per question (T15076).
 *
 * The open pass asks "does table X exist", "does index Y exist", "what columns
 * does Z have" a few thousand times per command (row identity, sync capture,
 * owned triggers, twin collapse). Inside {@link withSchemaSnapshot} those
 * questions are answered from one `sqlite_master` read and one column read,
 * both taken lazily; outside it every helper queries the store directly, as
 * before.
 *
 * Staleness: while a scope is active the handle's `exec` and `prepare` are
 * observed. A script run through `exec` that can change the schema
 * (`CREATE`, `DROP`, `ALTER`) or undo a change (`ROLLBACK`) drops the
 * snapshot before it runs (the next question re-reads it); one that only
 * creates or drops triggers keeps the tables, columns and indexes and re-reads
 * the trigger names when next asked; `CREATE … IF NOT EXISTS` of an object
 * the snapshot holds, and `CREATE TEMP`, change nothing it holds. A prepared
 * statement that can change the schema switches the scope to direct probes
 * for its remainder (it may run at any later time). A scope covers one pass
 * on one connection; it does not see schema changes made by another connection during the pass,
 * so a pass that takes the cold-open lease opens its scope inside the lease.
 *
 * @task T15076
 */

import type { DatabaseSync } from 'node:sqlite';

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
  /** Table columns, read in one statement on the first column question. */
  columns?: Map<string, SchemaColumn[]>;
  /** Whether {@link Snapshot.columns} came from the one-statement read (holds every table). */
  columnsComplete?: boolean;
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
  const exec = db.exec;
  const prepare = db.prepare;
  // Put back whatever own properties the handle had (another observer's).
  const ownExec = Object.getOwnPropertyDescriptor(db, 'exec');
  const ownPrepare = Object.getOwnPropertyDescriptor(db, 'prepare');
  db.exec = (sql: string): void => {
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
  db.prepare = (sql: string) => {
    if (statementMayChangeSchema(sql)) {
      scope.snapshot = undefined;
      scope.bypass = true;
    }
    return prepare.call(db, sql);
  };
  return () => {
    if (ownExec) Object.defineProperty(db, 'exec', ownExec);
    else Reflect.deleteProperty(db, 'exec');
    if (ownPrepare) Object.defineProperty(db, 'prepare', ownPrepare);
    else Reflect.deleteProperty(db, 'prepare');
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
 * The columns of a `main` table (empty when it does not exist), in
 * declaration order.
 *
 * @param db - Connection on the store.
 * @param table - The table name.
 */
export function tableColumns(db: DatabaseSync, table: string): readonly SchemaColumn[] {
  const scope = activeScope(db);
  if (!scope) return readColumns(db, table);
  const snapshot = snapshotOf(db, scope);
  const columns = snapshot.columns ?? readAllColumns(db, snapshot);
  const cached = columns.get(table);
  if (cached) return cached;
  // The bulk read holds every ordinary table and view: a name it lacks is
  // missing, or a virtual table (read on its own, its module may be absent).
  if (snapshot.columnsComplete && !snapshot.virtualTables.has(table)) return [];
  const own = readColumns(db, table);
  columns.set(table, own);
  return own;
}

/**
 * Every ordinary `main` table's and view's columns in one statement. Virtual
 * tables are left out (one whose module is not loaded, such as `vec0`, fails
 * the read) and read when first asked about. Should the read fail anyway, the
 * map starts empty and every table is read when first asked about.
 */
function readAllColumns(db: DatabaseSync, snapshot: Snapshot): Map<string, SchemaColumn[]> {
  const columns = new Map<string, SchemaColumn[]>();
  snapshot.columns = columns;
  try {
    const rows = db
      .prepare(
        `SELECT m.name AS tbl, p.name AS name, p.type AS type, p.pk AS pk
           FROM main.sqlite_master m, pragma_table_info(m.name) p
          WHERE m.type IN ('table', 'view')
            AND (m.type = 'view' OR m.rootpage <> 0)
          ORDER BY m.name, p.cid`,
      )
      .all() as Array<{ tbl: string; name: string; type: string; pk: number }>;
    for (const { tbl, name, type, pk } of rows) {
      const list = columns.get(tbl) ?? [];
      list.push({ name, type, pk });
      columns.set(tbl, list);
    }
    snapshot.columnsComplete = true;
  } catch {
    columns.clear();
  }
  return columns;
}
