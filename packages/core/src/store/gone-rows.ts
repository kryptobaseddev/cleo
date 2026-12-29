/**
 * What a store remembers of rows that are gone (T16505).
 *
 * - The highest number deleted from a table with counted ids. The next id is
 *   one above it, so another device never sees one number mean two rows.
 * - How far an append-only table was pruned, for each replica that wrote it
 *   (T16590). Its deleted rows leave no tombstone, so these clocks tell a
 *   pruned row from one never seen, and each person has their own.
 *
 * Both are written in the transaction that deletes the rows, and only go up.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { PruneCutoff } from '@cleocode/contracts/readable-sync';
import { DISPLAY_KEYS } from './row-identity-registry.js';
import { parseHlc } from './sync/hlc.js';
import { hasTable, putSyncMeta } from './sync/schema.js';

const DELETED_KEY = 'highest_deleted:';
const CUTOFF_KEY = 'prune_cutoff:';

/**
 * The next decision id, as SQL: evaluated by the insert that uses it, so two
 * writers never get the same one.
 */
export const NEXT_DECISION_ID_SQL = `'D' || printf('%03d', 1 + max(
  coalesce((SELECT max(CAST(substr(id, 2) AS INTEGER)) FROM main.brain_decisions WHERE id GLOB 'D[0-9]*'), 0),
  coalesce((SELECT CAST(value AS INTEGER) FROM main.brain_schema_meta WHERE key = '${DELETED_KEY}brain_decisions'), 0)))`;

/**
 * The highest number that was ever deleted from `table`; 0 when none was.
 *
 * @param db - The store.
 * @param table - `brain_decisions` or `brain_sticky_notes`; tasks have their own counter.
 */
export function highestDeletedNumber(db: DatabaseSync, table: string): number {
  if (!hasTable(db, 'brain_schema_meta')) return 0;
  const row = db
    .prepare('SELECT CAST(value AS INTEGER) AS n FROM main.brain_schema_meta WHERE key = ?')
    .get(`${DELETED_KEY}${table}`);
  return typeof row?.n === 'number' ? row.n : 0;
}

/**
 * Remember the numbers of rows about to be deleted. Call it in the transaction
 * that deletes them. An id that is no number is left alone.
 *
 * @param db - The store.
 * @param table - The table; one without counted ids, or with a counter, is ignored.
 * @param ids - The ids of the rows.
 */
export function rememberDeletedNumbers(
  db: DatabaseSync,
  table: string,
  ids: readonly string[],
): void {
  const prefix = DISPLAY_KEYS[table]?.prefix;
  if (prefix === undefined || table === 'tasks_tasks' || !hasTable(db, 'brain_schema_meta')) return;
  let highest = 0;
  for (const id of ids) {
    const digits = id.startsWith(prefix) ? id.slice(prefix.length) : '';
    if (/^\d{1,12}$/.test(digits)) highest = Math.max(highest, Number(digits));
  }
  if (highest <= highestDeletedNumber(db, table)) return;
  db.prepare(
    'INSERT INTO main.brain_schema_meta (key, value) VALUES (?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(`${DELETED_KEY}${table}`, String(highest));
}

/**
 * Remember that rows of one replica up to `cutoffHlc` are being pruned from an
 * append-only table. Call it in the transaction that deletes them.
 *
 * @param db - A store with the sync tables.
 * @param cutoff - The table and the newest clock among the replica's pruned rows.
 */
export function rememberPruneCutoff(db: DatabaseSync, { tbl, cutoffHlc }: PruneCutoff): void {
  const { replica } = parseHlc(cutoffHlc);
  // Encoded clocks sort as text.
  const later = pruneCutoffsOf(db, tbl).some(
    (c) => c.cutoffHlc >= cutoffHlc && parseHlc(c.cutoffHlc).replica === replica,
  );
  if (later) return;
  putSyncMeta(db, `${CUTOFF_KEY}${tbl}:${replica}`, cutoffHlc, new Date().toISOString());
}

/**
 * Up to where the rows of each replica in `table` were pruned, the latest last;
 * empty when none were. A row that is still in the store is not deleted,
 * however old it is.
 *
 * @param db - The store.
 * @param table - An append-only synced table.
 */
export function pruneCutoffsOf(db: DatabaseSync, table: string): PruneCutoff[] {
  if (!hasTable(db, '_sync_meta')) return [];
  const prefix = `${CUTOFF_KEY}${table}:`;
  return db
    .prepare('SELECT value FROM main._sync_meta WHERE substr(key, 1, ?) = ? ORDER BY value')
    .all(prefix.length, prefix)
    .map((row) => ({ tbl: table, cutoffHlc: String(row.value) }));
}
