/**
 * The bracketed migration runner (journal spec §2.3a rules 1–3; T12774,
 * T12781, T12785, T12786, T12795, T12796, T12797, T12809).
 *
 * Drizzle's `migrateSync` runs every pending migration in ONE transaction of
 * its own, with `PRAGMA foreign_keys` left ON (the PRAGMA is a no-op inside a
 * transaction). A table rebuild's `DROP TABLE` therefore cascade-deletes
 * child rows, and nothing can run inside its transaction. This runner keeps
 * drizzle's journal byte-for-byte and replaces the transaction discipline:
 *
 * - **Journal-identical (R5-3).** Pending migrations are selected by NAME
 *   (drizzle's `getMigrationsToRun`), each row is written with the RAW file's
 *   sha256, `created_at = folderMillis`, `name` and `applied_at`, exactly as
 *   `migrateSync` writes it. `reconcileJournal` and drizzle's own
 *   `upgradeSyncIfNeeded` run inside the leading bracket, in today's order.
 *   Statements run one per `prepare()`, as drizzle's session does.
 * - **One bracket per migration FILE (R6-6).** Each file gets its own
 *   `BEGIN IMMEDIATE … COMMIT` and its own journal row.
 * - **FK discipline (A, NEW-1, R5-2, R5-4, NEW-6).** `foreign_keys` is turned
 *   OFF before `BEGIN` only for a file that rebuilds a table. For such a file
 *   the runner snapshots the FK violations of its scope (rebuilt and
 *   DML-touched tables plus their FK children) as a rowid-free multiset,
 *   re-checks after the statements, and rolls back on any NEW violation.
 *   Pre-existing orphans never block a migration. `finally` restores
 *   `foreign_keys`, reads it back and asserts no transaction is open.
 * - **Recovery kept.** A duplicate-column or table-exists error re-runs
 *   `reconcileJournal` once and retries, as `migrateWithRetry` does; a BUSY
 *   error retries the whole bracket with backoff, never mid-bracket.
 * - **Hooks (D4, NEW-8).** `beforePendingMigrations` runs first, with the
 *   pending files (the pre-migration snapshot, T14268); `beforeMigrations` runs before the first bracket
 *   (the sealer's pending work and the repair diff for suspect tables, S3);
 *   `suspendCapture` / `reinstallCapture` run inside each bracket around the
 *   statements (the capture triggers, S2); `afterMigration` runs after each
 *   commit (the `chash` re-baseline, S3). All are optional.
 *
 * Drizzle is pinned to {@link PINNED_DRIZZLE_VERSION}; a test fails when the
 * installed version differs, so an upgrade must re-run the parity suite.
 *
 * @task T12796
 * @task T12809
 * @module store/migration-runner
 */

import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { MigrationMeta } from 'drizzle-orm/migrator';
import { getMigrationsToRun } from 'drizzle-orm/migrator.utils';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { sql } from 'drizzle-orm/sql';
import { upgradeSyncIfNeeded } from 'drizzle-orm/up-migrations/sqlite';
import { getLogger } from '../logger.js';
import { readMigrationFilesCached } from './migration-files.js';
import {
  isDuplicateColumnError,
  isTableAlreadyExistsError,
  JOURNAL_HASH_UNIQUE_INDEX,
  journalHasDuplicateHashes,
  lineageFullyJournaled,
  reconcileJournal,
  sanitizeMigrationStatements,
  tableExists,
} from './migration-manager.js';
import { schemaObjectExists, tableColumns } from './sqlite-native.js';
import { isSqliteBusy } from './with-retry.js';
import {
  assertNoPendingMigrationsForWorktreeBuild,
  recordMigrationRun,
} from './worktree-build-guard.js';

/** The drizzle-orm version the runner's journal parity was proven against. */
export const PINNED_DRIZZLE_VERSION = '1.0.0-rc.4';

/** The journal table drizzle uses by default. */
export const MIGRATIONS_TABLE = '__drizzle_migrations';

const MAX_BUSY_RETRIES = 5;
const BUSY_BASE_DELAY_MS = 100;
const BUSY_MAX_DELAY_MS = 2000;

/** Optional work around the brackets (D4 ordering). */
export interface MigrationBracketHooks {
  /**
   * Before the first bracket and before {@link beforeMigrations}, outside any
   * transaction, with the lineage's pending files: the pre-migration snapshot
   * (T14268). A throw refuses the migration: nothing has been written.
   */
  beforePendingMigrations?(db: DatabaseSync, pending: readonly MigrationMeta[]): void;
  /** Before the first bracket, with the pending files: seal pending captures, repair suspect tables (S3). */
  beforeMigrations?(db: DatabaseSync, pending: readonly MigrationMeta[]): void;
  /** Inside each bracket, before the file's statements: drop the capture triggers (S2). */
  suspendCapture?(db: DatabaseSync, migration: MigrationMeta): void;
  /** Inside each bracket, after the statements: reinstall the capture triggers (S2). */
  reinstallCapture?(db: DatabaseSync): void;
  /** After each committed bracket: re-baseline `chash` for the file's tables (S3). */
  afterMigration?(db: DatabaseSync, migration: { name: string; hash: string }): void;
}

/** One migration lineage sharing the store's journal. */
export interface MigrationLineage {
  readonly folder: string;
  /** Run `reconcileJournal` for this lineage first (as the callers do today). */
  readonly reconcile?: {
    readonly existenceTable: string;
    readonly logSubsystem: string;
    readonly siblings?: readonly string[];
  };
}

/**
 * Legacy lineages the runner refuses by folder name (cleo-dev ruling on the
 * S2 runner scope, 2026-09-30). They keep `migrateWithRetry` in their own
 * binders (`sqlite.ts`, `memory-sqlite.ts`, `nexus-sqlite.ts`,
 * `conduit-sqlite.ts`, …); only the consolidated `cleo.db` lineages run
 * bracketed.
 */
export const LEGACY_LINEAGES: ReadonlySet<string> = new Set([
  'drizzle-tasks',
  'drizzle-brain',
  'drizzle-nexus',
  'drizzle-conduit',
  'drizzle-agent-registry',
  'drizzle-skills',
  'drizzle-telemetry',
  'drizzle-signaldock',
]);

/** A legacy lineage was handed to the runner. */
export class LegacyLineageRefusedError extends Error {
  readonly code = 'E_MIGRATION_RUNNER_LEGACY_LINEAGE';

  constructor(readonly lineage: string) {
    super(
      `The bracketed migration runner runs only the consolidated cleo.db lineages; refusing legacy lineage ${lineage}`,
    );
    this.name = 'LegacyLineageRefusedError';
  }
}

/** What {@link runBracketedMigrations} did. */
export interface MigrationRunReport {
  /** Names of the migrations applied, in order. */
  readonly applied: string[];
  /** Names of the files that ran with `foreign_keys = OFF` (rebuilds). */
  readonly rebuilds: string[];
}

/**
 * A pending migration set could not be snapshotted first, so it was not run (T14268, T15931). No
 * migration changed the store, and the next open tries again.
 */
export class MigrationSnapshotRequiredError extends Error {
  readonly code = 'E_MIGRATION_SNAPSHOT_REQUIRED';

  constructor(
    readonly migrations: readonly string[],
    reason: string,
  ) {
    super(
      `Refusing to run ${migrations.length} pending migration(s) (${migrations.join(', ')}) ` +
        `without a pre-migration snapshot: ${reason}. The store was not changed. ` +
        'Free disk space, or make the backup folder writable, then run the same command again.',
    );
    this.name = 'MigrationSnapshotRequiredError';
  }
}

/** A migration file that introduced a foreign-key violation (rolled back). */
export class MigrationForeignKeyError extends Error {
  readonly code = 'E_MIGRATION_FK_VIOLATION';

  constructor(
    readonly migration: string,
    readonly violations: readonly string[],
  ) {
    super(
      `Migration ${migration} would leave ${violations.length} new foreign-key violation(s); ` +
        `rolled back. First: ${violations.slice(0, 3).join('; ')}`,
    );
    this.name = 'MigrationForeignKeyError';
  }
}

/** `foreign_keys` could not be restored on a handle after a bracket. */
export class ForeignKeysNotRestoredError extends Error {
  readonly code = 'E_STORE_FK_OFF';

  constructor(expected: number, actual: number) {
    super(`PRAGMA foreign_keys is ${actual} after a migration bracket; expected ${expected}`);
    this.name = 'ForeignKeysNotRestoredError';
  }
}

const IDENT = String.raw`[\`"[]?(\w+)[\`"\]]?`;

/** Strip `--` comments so prose never looks like DDL. */
function code(stmt: string): string {
  return stmt.replace(/--[^\n]*/g, '');
}

/**
 * The tables a migration file rebuilds or drops: `CREATE TABLE __new_x`
 * (→ `x`), `DROP TABLE x`, `ALTER TABLE x RENAME TO y` (→ `x`, `y`).
 * Empty for a file that rebuilds nothing.
 */
export function rebuiltTables(statements: readonly string[]): string[] {
  const out = new Set<string>();
  const final = (t: string) => t.replace(/^__new_/, '');
  for (const s of statements.map(code)) {
    for (const m of s.matchAll(
      new RegExp(String.raw`\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${IDENT}`, 'gi'),
    )) {
      if ((m[1] as string).startsWith('__new_')) out.add(final(m[1] as string));
    }
    for (const m of s.matchAll(
      new RegExp(String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${IDENT}`, 'gi'),
    )) {
      out.add(final(m[1] as string));
    }
    for (const m of s.matchAll(
      new RegExp(String.raw`\bALTER\s+TABLE\s+${IDENT}\s+RENAME\s+TO\s+${IDENT}`, 'gi'),
    )) {
      out.add(final(m[1] as string));
      out.add(final(m[2] as string));
    }
  }
  return [...out].sort();
}

/**
 * Where each table a migration file renames ends up: every `ALTER TABLE a RENAME TO b`, in statement
 * order and composed, so `a → b` then `b → c` gives `a → c` (T13027). Unrenamed tables are absent.
 */
export function renamedTables(statements: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  // Anchored: only a statement that IS the rename counts, never text inside a
  // string literal or another statement's body.
  const rename = new RegExp(
    String.raw`^\s*ALTER\s+TABLE\s+${IDENT}\s+RENAME\s+TO\s+${IDENT}\s*;?\s*$`,
    'i',
  );
  for (const s of statements.map(code)) {
    const m = rename.exec(s);
    if (!m) continue;
    const from = m[1] as string;
    const to = m[2] as string;
    const original = [...out.entries()].find(([, now]) => now === from)?.[0] ?? from;
    out.set(original, to);
  }
  return out;
}

/** An `ALTER TABLE` form after which SQLite re-validates every view and trigger in the schema. */
const SCHEMA_CHECKING_ALTER = /\bALTER\s+TABLE\b[^;]*\b(?:RENAME|DROP\s+COLUMN)\b/i;

/** SQLite's rename-check error for a view or trigger whose table or column is gone. */
const ORPHAN_OBJECT_ERROR =
  /^error in (view|trigger) (\S+?)(?: after \w+)?: no such (?:table|column)\b/;

/**
 * Drop every view and trigger that can never compile because a table or column
 * it reads no longer exists, so a migration's `RENAME` / `DROP COLUMN` is not
 * refused for a schema object nothing can use (T13631: a store whose stamped
 * T9686-B2 never dropped `releases_view` kept it over the dropped
 * `release_manifests`, and 2026.10.10's first table rebuild failed every open).
 *
 * The check is SQLite's own: a throwaway rename inside a savepoint reports the
 * first object that fails validation. Only a missing-dependency error drops an
 * object; any other error leaves the schema as is for the migration to report.
 * Call inside the migration's transaction, so a failed migration restores the
 * dropped objects too.
 *
 * @param db - The store handle, inside an open transaction.
 * @returns The dropped objects, as `view <name>` / `trigger <name>`.
 */
export function dropOrphanSchemaObjects(db: DatabaseSync): string[] {
  const dropped: string[] = [];
  const { n } = db
    .prepare(`SELECT count(*) AS n FROM main.sqlite_master WHERE type IN ('view', 'trigger')`)
    .get() as { n: number };
  for (let i = 0; i <= n; i++) {
    let message = '';
    db.exec('SAVEPOINT cleo_orphan_probe');
    try {
      db.exec('CREATE TABLE main."__cleo_rename_probe" (x)');
      db.exec('ALTER TABLE main."__cleo_rename_probe" RENAME TO "__cleo_rename_probe2"');
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    db.exec('ROLLBACK TO cleo_orphan_probe');
    db.exec('RELEASE cleo_orphan_probe');
    const m = ORPHAN_OBJECT_ERROR.exec(message);
    if (!m) break;
    const kind = m[1] as string;
    const name = m[2] as string;
    db.exec(`DROP ${kind.toUpperCase()} IF EXISTS main."${name.replace(/"/g, '""')}"`);
    dropped.push(`${kind} ${name}`);
  }
  return dropped;
}

/** The tables a migration's DML writes (INSERT / UPDATE / DELETE / REPLACE). */
export function dmlTables(statements: readonly string[]): string[] {
  const out = new Set<string>();
  for (const s of statements.map(code)) {
    for (const m of s.matchAll(
      new RegExp(
        String.raw`\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+${IDENT}`,
        'gi',
      ),
    )) {
      out.add((m[1] as string).replace(/^__new_/, ''));
    }
  }
  return [...out].sort();
}

/**
 * Whether a pending migration set changes data, not only schema (T14268): any
 * file with a statement {@link dmlTables} finds (INSERT, REPLACE, UPDATE or
 * DELETE), which includes a table rebuild's copy into `__new_<table>`. Such a
 * set never runs without a pre-migration snapshot; a schema-only set only
 * warns when the snapshot fails.
 *
 * @param pending - The pending migration files.
 * @returns `true` when any file has data DML.
 */
export function pendingHasDataDml(pending: readonly MigrationMeta[]): boolean {
  return pending.some((m) => dmlTables(m.sql).length > 0);
}

/** The tables a migration changes, from {@link migrationTouchedTables}. */
export interface MigrationTouchedTables {
  /** Tables whose rows the file can write, or that it creates, rebuilds or drops. */
  readonly rows: readonly string[];
  /** Tables whose columns it alters. */
  readonly altered: readonly string[];
}

/**
 * The tables a migration file can change (spec §2.3a rule 3; T15691), read
 * from its statements before they run: its DML, created, rebuilt and dropped
 * tables, closed over the triggers that fire on them and the foreign-key
 * actions of their children, plus the tables it alters. It may name a table
 * the file leaves alone, never the reverse; a test runs every shipped
 * migration against SQLite's own write authorizations.
 *
 * @param db - The store, before the statements.
 * @param statements - The file's statements.
 */
export function migrationTouchedTables(
  db: DatabaseSync,
  statements: readonly string[],
): MigrationTouchedTables {
  const named = (pattern: string): string[] =>
    statements.flatMap((s) =>
      [...code(s).matchAll(new RegExp(pattern + IDENT, 'gi'))].map((m) =>
        (m[1] as string).replace(/^__new_/, ''),
      ),
    );
  const rows = new Set([
    ...dmlTables(statements),
    ...rebuiltTables(statements),
    ...named(String.raw`\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`),
  ]);
  const triggers = db
    .prepare("SELECT tbl_name AS tbl, sql FROM main.sqlite_master WHERE type = 'trigger'")
    .all() as Array<{ tbl: string; sql: string }>;
  const children = listTables(db).flatMap((child) =>
    foreignKeys(db, child)
      .filter((fk) => [fk.on_update, fk.on_delete].some((a) => /CASCADE|SET/i.test(a)))
      .map((fk) => ({ child, parent: fk.table })),
  );
  // A Set iterates members added while it is being walked, so this is the closure.
  for (const table of rows) {
    for (const t of triggers) if (t.tbl === table) for (const w of dmlTables([t.sql])) rows.add(w);
    for (const c of children) if (c.parent === table) rows.add(c.child);
  }
  return { rows: [...rows], altered: named(String.raw`\bALTER\s+TABLE\s+`) };
}

function listTables(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}

interface FkRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string | null;
  on_update: string;
  on_delete: string;
}

function foreignKeys(db: DatabaseSync, table: string): FkRow[] {
  return db.prepare(`PRAGMA main.foreign_key_list("${table}")`).all() as unknown as FkRow[];
}

/**
 * The FK scope of a rebuild file: the given tables plus every table with a
 * foreign key to one of them (children), restricted to tables that exist.
 */
export function foreignKeyScope(db: DatabaseSync, tables: readonly string[]): string[] {
  const all = listTables(db);
  const existing = new Set(all);
  const scope = new Set(tables.filter((t) => existing.has(t)));
  const parents = new Set(tables);
  for (const t of all) {
    if (foreignKeys(db, t).some((fk) => parents.has(fk.table))) scope.add(t);
  }
  return [...scope].sort();
}

/** SQLite's affinity for a declared column type (§3.1 of the datatype doc). */
function affinity(declared: string): 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC' {
  const t = declared.toUpperCase();
  if (t.includes('INT')) return 'INTEGER';
  if (/CHAR|CLOB|TEXT/.test(t)) return 'TEXT';
  if (t === '' || t.includes('BLOB')) return 'BLOB';
  if (/REAL|FLOA|DOUB/.test(t)) return 'REAL';
  return 'NUMERIC';
}

interface ColInfo {
  name: string;
  type: string;
  pk: number;
}

/**
 * The foreign-key violations of `tables`, as a multiset keyed by rowid-free
 * identity (R5-2): (table, the child's primary-key values normalized by
 * column affinity — or the whole row for a table without a declared PK,
 * parent table, the child's FK values). Duplicates count.
 *
 * FK column NAMES are not part of the key: a rebuild may rename an FK column
 * while the violation stays the same row and value (T13027). Two orphaned
 * FKs of one row with equal values are still counted twice.
 */
export function foreignKeyViolations(
  db: DatabaseSync,
  tables: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const table of tables) {
    const rows = db.prepare(`PRAGMA main.foreign_key_check("${table}")`).all() as Array<{
      table: string;
      rowid: number | bigint | null;
      parent: string;
      fkid: number;
    }>;
    if (rows.length === 0) continue;
    const cols = db.prepare(`PRAGMA main.table_info("${table}")`).all() as unknown as ColInfo[];
    const pkCols = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    const keyCols = pkCols.length > 0 ? pkCols : cols;
    const fks = foreignKeys(db, table);
    const seenNoRowid = new Set<number>();
    const enc = (c: ColInfo, alias: string) => {
      const a = affinity(c.type);
      const ref = `${alias}"${c.name}"`;
      return a === 'BLOB' ? `quote(${ref})` : `quote(CAST(${ref} AS ${a}))`;
    };
    const keySql = (alias: string) => `json_array(${keyCols.map((c) => enc(c, alias)).join(', ')})`;
    for (const v of rows) {
      const fkCols = fks.filter((f) => f.id === v.fkid).sort((a, b) => a.seq - b.seq);
      const fkSql = (alias: string) =>
        `json_array(${fkCols.map((f) => `quote(${alias}"${f.from}")`).join(', ')})`;
      let identities: Array<{ k: string; f: string }>;
      if (v.rowid !== null && v.rowid !== undefined) {
        identities = db
          .prepare(
            `SELECT ${keySql('')} AS k, ${fkSql('')} AS f FROM main."${table}" WHERE rowid = ?`,
          )
          .all(v.rowid) as Array<{ k: string; f: string }>;
      } else {
        // WITHOUT ROWID: no rowid to point at; list this FK's violating rows.
        const parentPk = (
          db.prepare(`PRAGMA main.table_info("${v.parent}")`).all() as unknown as ColInfo[]
        )
          .filter((c) => c.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((c) => c.name);
        const match = fkCols
          .map((f, i) => `p."${f.to ?? parentPk[i] ?? f.from}" = c."${f.from}"`)
          .join(' AND ');
        identities = db
          .prepare(
            `SELECT ${keySql('c.')} AS k, ${fkSql('c.')} AS f FROM main."${table}" c ` +
              `WHERE ${fkCols.map((f) => `c."${f.from}" IS NOT NULL`).join(' AND ')} ` +
              `AND NOT EXISTS (SELECT 1 FROM main."${v.parent}" p WHERE ${match})`,
          )
          .all() as Array<{ k: string; f: string }>;
        // foreign_key_check lists one row per violation; this query lists them
        // all at once, so take it for the first report of this FK only.
        if (seenNoRowid.has(v.fkid)) identities = [];
        seenNoRowid.add(v.fkid);
      }
      for (const id of identities) {
        const key = JSON.stringify([table, id.k, v.parent, id.f]);
        out.set(key, (out.get(key) ?? 0) + 1);
      }
    }
  }
  return out;
}

/**
 * A before-snapshot re-keyed to the names its tables have after a file's
 * renames (T13027): child and parent tables move through `renames` when the
 * new name exists afterwards. A table renamed away and dropped (`x → __old_x`
 * in a rebuild) keeps its name, since its rows now live under the old name.
 */
export function renameViolations(
  before: Map<string, number>,
  renames: ReadonlyMap<string, string>,
  exists: (table: string) => boolean,
): Map<string, number> {
  if (renames.size === 0) return before;
  const to = (t: string) => {
    const r = renames.get(t);
    return r !== undefined && exists(r) ? r : t;
  };
  const out = new Map<string, number>();
  for (const [k, n] of before) {
    const [table, pk, parent, values] = JSON.parse(k) as [string, string, string, string];
    const key = JSON.stringify([to(table), pk, to(parent), values]);
    out.set(key, (out.get(key) ?? 0) + n);
  }
  return out;
}

/** Keys whose count in `after` exceeds their count in `before`. */
export function newViolations(before: Map<string, number>, after: Map<string, number>): string[] {
  const out: string[] = [];
  for (const [k, n] of after) {
    const extra = n - (before.get(k) ?? 0);
    for (let i = 0; i < extra; i++) out.push(k);
  }
  return out;
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(ms));
}

/** Run `fn`, retrying the whole thing on SQLITE_BUSY with backoff. */
function withBusyRetry<T>(fn: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusy(err) || attempt >= MAX_BUSY_RETRIES) throw err;
      sleepMs(
        Math.min(
          BUSY_BASE_DELAY_MS * 2 ** (attempt - 1) * (1 + Math.random() * 0.5),
          BUSY_MAX_DELAY_MS,
        ),
      );
    }
  }
}

function readForeignKeys(db: DatabaseSync): number {
  return Number((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys);
}

/**
 * The leading bracket of a lineage: reconcile (when configured), then
 * drizzle's journal-format upgrade, then create the journal table on a new
 * store. Returns the names already journaled.
 */
function leadingBracket(
  nativeDb: DatabaseSync,
  // biome-ignore lint/suspicious/noExplicitAny: drizzle's session type is generic over the schema
  db: NodeSQLiteDatabase<any>,
  lineage: MigrationLineage,
  migrations: MigrationMeta[],
): void {
  withBusyRetry(() => {
    nativeDb.exec('BEGIN IMMEDIATE');
    try {
      if (lineage.reconcile) {
        reconcileJournal(
          nativeDb,
          lineage.folder,
          lineage.reconcile.existenceTable,
          lineage.reconcile.logSubsystem,
          lineage.reconcile.siblings ?? [],
        );
      }
      // Drizzle's own upgrade, with its inner transaction folded into ours.
      const session = db._.session;
      const inBracket = new Proxy(session, {
        get(target, prop, receiver) {
          if (prop === 'transaction') return (fn: (tx: unknown) => unknown) => fn(receiver);
          return Reflect.get(target, prop, receiver);
        },
      });
      const { newDb } = upgradeSyncIfNeeded(MIGRATIONS_TABLE, inBracket, migrations);
      if (newDb) {
        session.run(sql`
			CREATE TABLE IF NOT EXISTS ${sql.identifier(MIGRATIONS_TABLE)} (
				id INTEGER PRIMARY KEY,
				hash text NOT NULL,
				created_at numeric,
				name text,
				applied_at TEXT
			)`);
      }
      nativeDb.exec('COMMIT');
    } catch (err) {
      if (nativeDb.isTransaction) nativeDb.exec('ROLLBACK');
      throw err;
    }
  });
}

/** A journal row as drizzle's `getMigrationsToRun` reads it. */
interface JournalRow {
  id: number;
  hash: string;
  created_at: string;
  name: string | null;
}

function journalRows(nativeDb: DatabaseSync): JournalRow[] {
  return nativeDb
    .prepare(`SELECT id, hash, created_at, name FROM main."${MIGRATIONS_TABLE}"`)
    .all() as unknown as JournalRow[];
}

/**
 * Whether a lineage needs no schema work on this store (T14210), decided by a
 * read from the sources the schema pass uses. Conservative: any doubt answers
 * false.
 *
 * - The journal exists in drizzle's v1 format (a `name` column), so neither
 *   `upgradeSharedJournalFormat` nor drizzle's `upgradeSyncIfNeeded` writes.
 * - Its hash-unique index exists and no hash repeats, so
 *   `ensureJournalHashUnique` writes nothing.
 * - Every local migration is journaled by hash ({@link lineageFullyJournaled}),
 *   so `reconcileJournal`'s Scenarios 1, 2B, 3 and 4 have nothing to do (orphans
 *   with every local hash present are Sub-case A, which writes nothing).
 * - Drizzle's own `getMigrationsToRun` over the same journal rows finds nothing
 *   pending, the set {@link runBracketedMigrations} and drizzle's migrate apply.
 *
 * @param nativeDb - The store.
 * @param migrationsFolder - The lineage folder.
 * @returns True when the lineage is at head.
 * @task T14210
 */
export function lineageAtHead(nativeDb: DatabaseSync, migrationsFolder: string): boolean {
  if (!tableExists(nativeDb, MIGRATIONS_TABLE)) return false;
  if (!tableColumns(nativeDb, MIGRATIONS_TABLE).some((c) => c.name === 'name')) return false;
  const indexed = schemaObjectExists(nativeDb, 'index', JOURNAL_HASH_UNIQUE_INDEX);
  if (!indexed || journalHasDuplicateHashes(nativeDb)) return false;
  if (!lineageFullyJournaled(nativeDb, migrationsFolder)) return false;
  const migrations = sanitizeMigrationStatements(readMigrationFilesCached(migrationsFolder));
  return (
    getMigrationsToRun({ localMigrations: migrations, dbMigrations: journalRows(nativeDb) })
      .length === 0
  );
}

/**
 * Apply one migration file in its own bracket. Returns whether it ran with
 * foreign keys off.
 */
function migrationBracket(
  nativeDb: DatabaseSync,
  migration: MigrationMeta,
  hooks: MigrationBracketHooks,
): boolean {
  const statements = migration.sql;
  const rebuilt = rebuiltTables(statements);
  const rebuild = rebuilt.length > 0;
  const prev = readForeignKeys(nativeDb);
  let failure: unknown;
  let committed = false;
  try {
    if (rebuild) nativeDb.exec('PRAGMA foreign_keys = OFF');
    nativeDb.exec('BEGIN IMMEDIATE');
    const scopeTables = [...rebuilt, ...dmlTables(statements)];
    const before = rebuild
      ? foreignKeyViolations(nativeDb, foreignKeyScope(nativeDb, scopeTables))
      : new Map<string, number>();
    hooks.suspendCapture?.(nativeDb, migration);
    if (statements.some((s) => SCHEMA_CHECKING_ALTER.test(code(s)))) {
      const orphans = dropOrphanSchemaObjects(nativeDb);
      if (orphans.length > 0) {
        getLogger('migration-runner').warn(
          { migration: migration.name, dropped: orphans },
          'Dropped views/triggers over missing tables or columns before a schema-checking ALTER',
        );
      }
    }
    for (const stmt of statements) nativeDb.prepare(stmt).run();
    nativeDb
      .prepare(
        `INSERT INTO main."${MIGRATIONS_TABLE}" ("hash", "created_at", "name", "applied_at") values(?, ?, ?, ?)`,
      )
      .run(
        migration.hash,
        migration.folderMillis,
        migration.name ?? null,
        new Date().toISOString(),
      );
    if (rebuild) {
      // Re-scope after the statements: the rebuild may have created tables.
      const after = foreignKeyViolations(nativeDb, foreignKeyScope(nativeDb, scopeTables));
      // A renamed table keeps its pre-existing orphans: compare under the new names (T13027).
      const live = new Set(listTables(nativeDb));
      const renamed = renameViolations(before, renamedTables(statements), (t) => live.has(t));
      const added = newViolations(renamed, after);
      // @sync-invariant none:local-only a migration that adds FK violations is refused locally before commit; schema, not synced rows
      if (added.length > 0) throw new MigrationForeignKeyError(migration.name ?? '', added);
    }
    hooks.reinstallCapture?.(nativeDb);
    nativeDb.exec('COMMIT');
    committed = true;
  } catch (err) {
    failure = err;
  }
  // NEW-6: never leave a pooled handle inside a transaction or with FK off.
  if (nativeDb.isTransaction) nativeDb.exec('ROLLBACK');
  nativeDb.exec(`PRAGMA foreign_keys = ${prev}`);
  const now = readForeignKeys(nativeDb);
  if (now !== prev || nativeDb.isTransaction) {
    // @sync-invariant none:local-only the migration runner restores this handle's FK mode; local schema pass
    throw Object.assign(new ForeignKeysNotRestoredError(prev, now), { cause: failure });
  }
  if (!committed) throw failure;
  return rebuild;
}

/**
 * Apply every pending migration of each lineage, in order, with the journal
 * `migrateSync` would leave, one bracket per file.
 *
 * @param nativeDb - The store handle.
 * @param db - The drizzle wrapper of `nativeDb` (for drizzle's journal upgrade).
 * @param lineages - The lineages sharing the journal, in apply order.
 * @param hooks - Optional D4 hooks.
 */
export function runBracketedMigrations(
  nativeDb: DatabaseSync,
  // biome-ignore lint/suspicious/noExplicitAny: drizzle's session type is generic over the schema
  db: NodeSQLiteDatabase<any>,
  lineages: readonly MigrationLineage[],
  hooks: MigrationBracketHooks = {},
): MigrationRunReport {
  const applied: string[] = [];
  const rebuilds: string[] = [];
  let hooked = false;
  for (const lineage of lineages) {
    const name = basename(lineage.folder.replace(/[\\/]+$/, ''));
    // @sync-invariant none:local-only refuses a retired migration lineage on this store; local schema pass
    if (LEGACY_LINEAGES.has(name)) throw new LegacyLineageRefusedError(name);
  }
  for (const lineage of lineages) {
    const raw = readMigrationFilesCached(lineage.folder);
    // T12687: a worktree build never applies its migrations to a foreign store.
    assertNoPendingMigrationsForWorktreeBuild(nativeDb, raw);
    // T14210: a lineage already at head needs no bracket. The leading bracket
    // opens BEGIN IMMEDIATE, so running it on every open made every open of a
    // current store wait behind any other writer.
    if (lineageAtHead(nativeDb, lineage.folder)) continue;
    const migrations = sanitizeMigrationStatements(raw);
    let reconciledDuplicate = false;
    let reconciledExists = false;
    leadingBracket(nativeDb, db, lineage, migrations);
    for (;;) {
      const pending = getMigrationsToRun({
        localMigrations: migrations,
        dbMigrations: journalRows(nativeDb),
      });
      if (pending.length === 0) break;
      if (!hooked) {
        hooks.beforePendingMigrations?.(nativeDb, pending);
        hooks.beforeMigrations?.(nativeDb, pending);
        hooked = true;
      }
      const next = pending[0] as MigrationMeta;
      try {
        const rebuild = withBusyRetry(() => migrationBracket(nativeDb, next, hooks));
        applied.push(next.name ?? '');
        if (rebuild) rebuilds.push(next.name ?? '');
        hooks.afterMigration?.(nativeDb, { name: next.name ?? '', hash: next.hash });
      } catch (err) {
        const dup = isDuplicateColumnError(err) && !reconciledDuplicate;
        const exists = isTableAlreadyExistsError(err) && !reconciledExists;
        if (lineage.reconcile && (dup || exists)) {
          if (dup) reconciledDuplicate = true;
          if (exists) reconciledExists = true;
          getLogger(lineage.reconcile.logSubsystem).warn(
            { migration: next.name, message: (err as Error).message },
            'Migration hit an already-applied DDL target; reconciling the journal and retrying',
          );
          leadingBracket(nativeDb, db, lineage, migrations);
          continue;
        }
        recordMigrationRun(nativeDb, applied); // the ones before this failure are committed
        throw err;
      }
    }
  }
  recordMigrationRun(nativeDb, applied);
  return { applied, rebuilds };
}

/**
 * Same as {@link runBracketedMigrations} for one lineage, in the shape the
 * callers of `reconcileJournal` + `migrateWithRetry` use today.
 */
export function migrateBracketed(
  // biome-ignore lint/suspicious/noExplicitAny: drizzle's session type is generic over the schema
  db: NodeSQLiteDatabase<any>,
  nativeDb: DatabaseSync,
  migrationsFolder: string,
  existenceTable: string,
  logSubsystem: string,
  siblings: readonly string[] = [],
  hooks: MigrationBracketHooks = {},
): MigrationRunReport {
  return runBracketedMigrations(
    nativeDb,
    db,
    [{ folder: migrationsFolder, reconcile: { existenceTable, logSubsystem, siblings } }],
    hooks,
  );
}
