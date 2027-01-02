/**
 * The merge spec of a table: its rules with the live columns, and what the
 * synced-table catalog says of them. Apart from the rules, because every
 * command loads those and only the apply side needs the whole catalog (T16716).
 *
 * @module store/sync/merge/spec
 * @task T16716
 */

import type { LedgerWireValue } from '@cleocode/contracts/ledger';
import { SYNC_MERGE_RULES } from './rules.js';
import { type SyncColumn, syncCatalogTable } from './sync-catalog.js';
import type { TableMergeSpec } from './types.js';

/**
 * The merge spec of `table` for a store whose schema has `columns`.
 *
 * @param table - Sync-set table name.
 * @param columns - The table's live column names.
 * @returns The table's spec; plain per-field LWW when it has no entry.
 */
export function mergeSpecFor(table: string, columns: readonly string[]): TableMergeSpec {
  const synced = syncCatalogTable('project', table) ?? syncCatalogTable('global', table);
  const known: Readonly<Record<string, SyncColumn>> =
    synced && 'columns' in synced ? synced.columns : {};
  const stamps: string[] = [];
  const unsent: Record<string, LedgerWireValue> = {};
  for (const name of columns) {
    const c = Object.hasOwn(known, name) ? known[name] : undefined;
    if (c === undefined) continue;
    if (c.timestamp) stamps.push(name);
    if (ROW_NAMES.has(name)) continue;
    const value = defaultOf(c.default);
    if (c.onWire !== false && c.class !== 'portable-secret' && value !== undefined) {
      unsent[name] = value;
    }
  }
  const secrets = (synced && 'columnClasses' in synced ? (synced.columnClasses ?? []) : [])
    .filter((c) => c.class === 'portable-secret' && columns.includes(c.column))
    .map((c) => c.column);
  return { ...(SYNC_MERGE_RULES[table] ?? {}), columns, stamps, unsent, secrets };
}

/** What names a row. An op carries it beside the values, so a before-image may leave it out. */
const ROW_NAMES: ReadonlySet<string> = new Set(['uid', 'birth_fp']);

/** A column's default as a wire value: NULL when it has none, undefined when SQLite computes it. */
function defaultOf(sql: string | undefined): LedgerWireValue | undefined {
  if (sql === undefined) return null;
  if (sql === 'true' || sql === 'false') return sql === 'true' ? 1 : 0;
  if (/^-?\d+$/.test(sql)) return Number(sql);
  if (/^-?\d+\.\d+$/.test(sql)) return { $r: sql };
  return /^'.*'$/s.test(sql) ? sql.slice(1, -1).replaceAll("''", "'") : undefined;
}
