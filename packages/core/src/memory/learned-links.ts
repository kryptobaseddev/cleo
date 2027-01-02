/**
 * What the learning steps need to know about a retrieval: which computer logged it, and which graph
 * node each of its entries is (T16863, T16895).
 *
 * @module memory/learned-links
 * @task T16895
 */

import type { DatabaseSync } from 'node:sqlite';
import { getStableDeviceId } from '../llm/stable-device-id.js';
import { schemaObjectExists } from '../store/sqlite-native.js';
import { parseIdPrefix } from './brain-similarity.js';

/**
 * SQL that keeps the retrievals this computer logged itself. The mark of what was counted does not
 * sync, but retrievals and weights do: if each computer counted all of them, every retrieval would
 * count once for each computer (T16863).
 *
 * A row without sync data is a local one. Use it in a query on `brain_retrieval_log`.
 *
 * @param nativeDb - The project brain handle.
 * @returns A conjunctive SQL fragment without parameters, empty in a store that does not sync.
 * @example
 * ```ts
 * const sql = `SELECT id FROM brain_retrieval_log WHERE id > ?${ownRetrievalsSql(nativeDb)}`;
 * ```
 */
export function ownRetrievalsSql(nativeDb: DatabaseSync): string {
  for (const table of ['_sync_row_meta', '_sync_replica'])
    if (!schemaObjectExists(nativeDb, 'table', table)) return '';
  const device = getStableDeviceId().replaceAll("'", "''");
  return ` AND NOT EXISTS (
    SELECT 1 FROM _sync_row_meta m
    WHERE m.tbl = 'brain_retrieval_log' AND m.uid = brain_retrieval_log.uid
      AND m.origin NOT IN (SELECT replica_id FROM _sync_replica WHERE device_id = '${device}'))`;
}

/**
 * Finds the graph node of a retrieved entry.
 *
 * Until T16895 every entry became `observation:<id>`, also decisions, lessons and patterns. No node
 * has such an id, so 85 of 100 learned links led nowhere.
 *
 * @param nativeDb - The project brain handle.
 * @returns `nodeOf` gives the node id, or null when the entry has no node; `missing` holds the
 *   entries without one.
 * @example
 * ```ts
 * const { nodeOf } = entryNodes(nativeDb);
 * nodeOf('D11294'); // 'decision:D11294'
 * ```
 */
export function entryNodes(nativeDb: DatabaseSync): {
  nodeOf: (entryId: string) => string | null;
  missing: ReadonlySet<string>;
} {
  const find = nativeDb.prepare('SELECT 1 FROM main.brain_page_nodes WHERE id = ?');
  const known = new Map<string, string | null>();
  const missing = new Set<string>();
  return {
    missing,
    nodeOf: (entryId) => {
      let node = known.get(entryId);
      if (node === undefined) {
        const kind = parseIdPrefix(entryId) ?? (/^T\d/.test(entryId) ? 'task' : 'observation');
        const id = entryId.includes(':') ? entryId : `${kind}:${entryId}`;
        node = find.get(id) ? id : null;
        known.set(entryId, node);
        if (node === null) missing.add(entryId);
      }
      return node;
    },
  };
}
