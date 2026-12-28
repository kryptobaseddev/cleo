/**
 * Reads one store for the AKB memory pilot: how many rows each memory and
 * document table holds, and a digest of them (T16117).
 *
 * The store is opened read-only and read in one transaction, so every table
 * comes from the same moment while another process writes, and what is still in
 * the write-ahead log is included. The store file and a `-wal` that holds rows
 * are never changed. SQLite does mark its reads in an existing `-shm`, and may
 * create both files beside a store that has none and leave them behind.
 *
 * Digests are not salted: whoever can guess a row can check the guess. So a
 * report about private tables is itself private.
 *
 * The table plan says what is read. Derived tables and search indexes are left
 * out and named, and so is every column the replication registry strips as
 * derived (`brain_observations.tree_id`, which a rebuild splitting at random
 * writes). Nothing uses this module outside the pilot.
 *
 * @task T16117
 * @epic T14723
 * @see docs store `akb-memory-pilot-design`
 * @module memory/pilot/export
 */

import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { MemoryCarriedRow, MemoryCell } from '@cleocode/contracts/memory/akb-export.js';
import type {
  MemoryExportReport,
  MemoryLeftOut,
  MemoryRebuild,
  MemoryRowSet,
  MemoryTableDigest,
  MemoryTablePlan,
} from '@cleocode/contracts/memory/table-plan.js';
import { gitRootOf } from '../../doctor/system-health.js';
import { CleoError } from '../../errors.js';
import { combineDigests, rowDigest } from '../../store/migration-safety.js';
import { openCleoDbSnapshot } from '../../store/open-cleo-db.js';
import { classifyTable, getTableRegistry } from '../../store/table-classification.js';
import { memoryRowStays, memoryTablePlan } from './table-plan.js';

type Cell = MemoryCell;
type Value = Cell['value'];

const q = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const textOf = (value: Value): Value =>
  value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : value;

const derivedBy = ({ module, fn }: MemoryRebuild): string =>
  `derived: rebuilt by ${fn} in ${module}`;

/** Columns the replication registry strips whole, because a rebuild writes them. */
function strippedColumns(scope: TableScope, table: string): MemoryLeftOut[] {
  const known = classifyTable(scope, table);
  if (known.kind !== 'entry') return [];
  return (known.entry.columns ?? [])
    .filter((column) => column.class === 'strip' && column.jsonPath === undefined)
    .map(({ column, reason }) => ({ table, column, reason }));
}

/** Which tables to read, and what is left out. Throws when the store and the plan disagree. */
function planExport(
  db: DatabaseSync,
  scope: TableScope,
): { read: Array<[table: string, plan: MemoryTablePlan]>; leftOut: MemoryLeftOut[] } {
  const found = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string; sql: string | null }>;
  const read: Array<[string, MemoryTablePlan]> = [];
  const leftOut: MemoryLeftOut[] = [];
  const wrong: string[] = [];
  let cause: unknown;
  for (const { name, sql } of found) {
    const plan = memoryTablePlan(scope, name);
    if (/^sqlite_stat\d$/.test(name)) {
      leftOut.push({ table: name, reason: 'statistics that ANALYZE keeps for the query planner' });
    } else if (!plan) {
      try {
        if (db.prepare(`SELECT 1 FROM ${q(name)} LIMIT 1`).get()) {
          wrong.push(`${name} holds rows and has no plan`);
        } else {
          leftOut.push({ table: name, reason: 'has no plan, and no rows' });
        }
      } catch (error) {
        // Such as a virtual table without its module. The first cause is kept.
        wrong.push(`${name} cannot be read and has no plan`);
        cause ??= error;
      }
    } else if (plan.dates === null) {
      // Another domain owns it: nothing to read, and nothing left out.
    } else if (plan.home === 'derived') {
      leftOut.push({ table: name, reason: derivedBy(plan.rebuild) });
    } else if (
      /^CREATE VIRTUAL/i.test(sql ?? '') ||
      classifyTable(scope, name).kind === 'pattern'
    ) {
      leftOut.push({ table: name, reason: 'a search index over rows of another table' });
    } else {
      read.push([name, plan]);
      leftOut.push(...strippedColumns(scope, name));
    }
  }
  const present = new Set(found.map(({ name }) => name));
  for (const [name, { status }] of Object.entries(getTableRegistry(scope).tables)) {
    if (present.has(name)) continue;
    const plan = memoryTablePlan(scope, name);
    if (plan?.home === 'derived') {
      // Such as brain_embeddings, where the vector extension does not load.
      leftOut.push({ table: name, reason: `not in this store; ${derivedBy(plan.rebuild)}` });
    } else if (status === 'frozen-legacy' || status === 'optional-transient') {
      // Tables of these two kinds are in some stores only.
    } else if (plan && plan.dates !== null) {
      wrong.push(`${name} is planned and missing`);
    }
  }
  if (wrong.length > 0) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `The ${scope} store does not match the AKB pilot's table plan: ${wrong.join('; ')}`,
      {
        fix: 'Plan each new table in packages/core/src/memory/pilot/table-plan.ts; open the store with this CLEO version to create a missing one.',
        cause,
      },
    );
  }
  return { read, leftOut };
}

/** The rows of one table, one at a time. */
function* rowsOf(
  db: DatabaseSync,
  table: string,
  skipped: ReadonlySet<string | undefined>,
): Generator<Cell[]> {
  const columns = (
    db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden <> 1').all(table) as Array<{
      name: string;
    }>
  )
    .map(({ name }) => name)
    .filter((name) => !skipped.has(name));
  const cells = columns.map(
    (name, i) =>
      `typeof(${q(name)}) AS t${i}, CASE typeof(${q(name)}) WHEN 'text' ` +
      `THEN CAST(${q(name)} AS BLOB) ELSE ${q(name)} END AS v${i}`,
  );
  const statement = db.prepare(`SELECT ${cells.join(', ')} FROM ${q(table)}`);
  // Without it, 1 and 1.0 read alike, and an integer past 2^53 throws.
  statement.setReadBigInts(true);
  for (const row of statement.iterate() as Iterable<Record<string, Value>>) {
    yield columns.map((column, i) => ({
      column,
      type: String(row[`t${i}`]),
      value: row[`v${i}`] ?? null,
    }));
  }
}

/**
 * One line of the rows file: each cell is `null` or `[type, value]`, and bytes are base64.
 *
 * @param table - The physical name.
 * @param cells - The cells of one row.
 * @returns JSON with a line end, which {@link readRowLine} reads back.
 */
export function rowLine(table: string, cells: readonly Cell[]): string {
  type Entry = [column: string, cell: [type: string, value: string] | null];
  const row = cells.map(({ column, type, value }): Entry => {
    if (value === null) return [column, null];
    if (!(value instanceof Uint8Array)) {
      return [column, [type, Object.is(value, -0) ? '-0' : String(value)]];
    }
    const bytes = Buffer.from(value);
    const text = bytes.toString('utf8');
    if (type === 'text' && Buffer.from(text, 'utf8').equals(bytes)) return [column, [type, text]];
    return [column, [type === 'text' ? 'text-base64' : type, bytes.toString('base64')]];
  });
  return `${JSON.stringify({ table, cells: Object.fromEntries(row) })}\n`;
}

function readCell(column: string, cell: unknown): Cell {
  if (cell === null) return { column, type: 'null', value: null };
  const [type, value]: unknown[] = Array.isArray(cell) ? cell : [];
  if (typeof value === 'string') {
    if (type === 'integer') return { column, type, value: BigInt(value) };
    if (type === 'real') return { column, type, value: Number(value) };
    if (type === 'text') return { column, type, value: Buffer.from(value, 'utf8') };
    if (type === 'text-base64')
      return { column, type: 'text', value: Buffer.from(value, 'base64') };
    if (type === 'blob') return { column, type, value: Buffer.from(value, 'base64') };
  }
  // @sync-invariant none:input-shape a line that no rows file holds; nothing is written
  throw new CleoError(ExitCode.VALIDATION_ERROR, `The cell ${column} is not one of a rows file`);
}

/**
 * Read back one line that {@link rowLine} wrote, every cell with its type.
 *
 * @param line - The line, with or without its end.
 * @returns The same row.
 * @throws When the line is no such row.
 */
export function readRowLine(line: string): MemoryCarriedRow {
  const row: unknown = JSON.parse(line);
  if (
    typeof row === 'object' &&
    row !== null &&
    'table' in row &&
    typeof row.table === 'string' &&
    'cells' in row &&
    typeof row.cells === 'object' &&
    row.cells !== null
  ) {
    const cells = Object.entries(row.cells).map(([column, cell]) => readCell(column, cell));
    return { table: row.table, cells };
  }
  // @sync-invariant none:input-shape a line that no rows file holds; nothing is written
  throw new CleoError(ExitCode.VALIDATION_ERROR, 'The line is not a row of a rows file');
}

/**
 * The digest of one row, as the report combines them.
 *
 * @param cells - Every cell but those of stripped columns.
 * @returns Lowercase hex. The order of the cells does not matter.
 */
export function cellsDigest(cells: readonly Cell[]): string {
  // The type is part of the name, so text and equal bytes differ.
  return rowDigest(
    Object.fromEntries(cells.map(({ column, type, value }) => [`${type} ${column}`, value])),
  );
}

/**
 * Create the rows file, for its owner only, under a temporary name beside its
 * own. Refuses when either name is taken: a killed process leaves its `.partial`
 * file, private rows included, until someone removes it.
 */
function createRowsFile(path: string): { path: string; partial: string; fd: number } {
  const full = resolve(path);
  const real = join(realpathSync(dirname(full)), basename(full));
  const repository = gitRootOf(dirname(real));
  if (repository !== null) {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      `The rows hold private text and may not be written into the git repository ${repository}`,
      { fix: 'Pass a path outside every git repository.' },
    );
  }
  const partial = `${real}.partial`;
  for (const taken of [real, partial]) {
    if (!lstatSync(taken, { throwIfNoEntry: false })) continue;
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      `${taken} already exists. Remove it if no export is running.`,
      { fix: 'Remove the file, or pass another path.' },
    );
  }
  return { path: real, partial, fd: openSync(partial, 'wx', 0o600) };
}

const rowSet = (digests: readonly string[]): MemoryRowSet => ({
  rows: digests.length,
  digest: combineDigests(digests),
});

/** Read one store, and hand over each carried row. */
function readStore(
  storePath: string,
  scope: TableScope,
  onRow?: (row: MemoryCarriedRow) => void,
): MemoryExportReport {
  const snapshot = openCleoDbSnapshot(storePath);
  try {
    const { db } = snapshot;
    // The first read fixes the moment; closing the handle ends the transaction.
    db.exec('BEGIN');
    const { read, leftOut } = planExport(db, scope);
    const tables = read.map(([table, plan]): MemoryTableDigest => {
      const skipped = new Set(
        leftOut.filter((entry) => entry.table === table).map(({ column }) => column),
      );
      const deciding = plan.home === 'carried' ? Object.keys(plan.rowsThatStay?.where ?? {}) : [];
      const all: string[] = [];
      const carried: string[] = [];
      for (const cells of rowsOf(db, table, skipped)) {
        const digest = cellsDigest(cells);
        all.push(digest);
        const decides = cells.filter(({ column }) => deciding.includes(column));
        const row = Object.fromEntries(decides.map(({ column, value }) => [column, textOf(value)]));
        if (memoryRowStays(plan, row)) continue;
        carried.push(digest);
        onRow?.({ table, cells });
      }
      return { table, ...rowSet(all), carried: plan.home === 'carried' ? rowSet(carried) : null };
    });
    return { scope, tables, leftOut };
  } finally {
    snapshot.close();
  }
}

/**
 * Count and digest every memory and document table of one store, from one
 * consistent snapshot, without writing to it.
 *
 * Rows are streamed; only one digest per row of the current table is kept.
 *
 * @param storePath - The `cleo.db` to read.
 * @param scope - Which of the two stores it is.
 * @param options - `rowsPath` also writes the carried rows there as JSON lines,
 *   readable by the owner only. `onRow` is given each of them instead, and no
 *   file is made. They hold private text. Rows that stay in SQLite are left out.
 * @returns The digests, and everything they do not cover. Private: see the module.
 * @throws {CleoError} When a table without a plan holds rows or cannot be read, when a planned
 *   table is missing, or when `rowsPath` lies in a git repository or is taken.
 * @example
 * ```ts
 * const before = exportMemoryTables(path, 'project');
 * before.tables.find(({ table }) => table === 'brain_decisions')?.rows;
 * ```
 * @task T16117
 */
export function exportMemoryTables(
  storePath: string,
  scope: TableScope,
  options:
    | { readonly rowsPath: string }
    | { readonly onRow?: (row: MemoryCarriedRow) => void } = {},
): MemoryExportReport {
  if (!('rowsPath' in options)) return readStore(storePath, scope, options.onRow);
  const file = createRowsFile(options.rowsPath);
  let open = true;
  try {
    const report = readStore(storePath, scope, ({ table, cells }) =>
      writeFileSync(file.fd, rowLine(table, cells)),
    );
    // A late write error shows here, before the file gets its final name.
    fsyncSync(file.fd);
    open = false;
    closeSync(file.fd);
    // Unlike a rename, a link never replaces a file that is already there.
    linkSync(file.partial, file.path);
    return report;
  } finally {
    if (open) closeSync(file.fd);
    unlinkSync(file.partial);
  }
}
