/**
 * Who inserted a row: the replica of its first signed insert in the change
 * journal (cloud-source-of-truth §6.6, "Author of a personal row"). A row's
 * origin does not answer that, it names the newest change.
 *
 * @module store/sync/row-author
 * @task T16087
 */

import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from './schema.js';

/** The replica that inserted a row, or null when the journal has no insert of it. */
export type RowAuthor = (table: string, uid: string, birthFp: string | null) => string | null;

const keyOf = (table: string, uid: string, fp: string | null): string =>
  JSON.stringify([table, uid, fp]);

/**
 * Read the inserts of `tables` this store knows: its own sealed ones and the
 * received ones.
 *
 * Two people can insert one uid with different birth fingerprints, and a
 * re-keyed row keeps its fingerprint under a new uid, so both are compared. Of
 * several inserts of one row the first counts.
 *
 * @param db - The store.
 * @param tables - The tables to answer for.
 * @returns The lookup.
 */
export function readRowAuthors(db: DatabaseSync, tables: ReadonlySet<string>): RowAuthor {
  const byRow = new Map<string, { hlc: string; replica: string }>();
  const byFp = new Map<string, { hlc: string; replica: string }>();
  const wanted = JSON.stringify([...tables]);
  const collect = (sql: string): void => {
    for (const r of db.prepare(sql).iterate(wanted)) {
      const [table, uid, hlc] = [String(r.tbl), String(r.uid), String(r.hlc)];
      const fp = typeof r.fp === 'string' ? r.fp : null;
      const found = { hlc, replica: String(r.replica) };
      const keep = (map: typeof byRow, key: string): void => {
        const have = map.get(key);
        // Encoded clocks have a fixed width, so their text sorts as they do.
        if (!have || hlc < have.hlc) map.set(key, found);
      };
      keep(byRow, keyOf(table, uid, fp));
      if (fp !== null) keep(byFp, keyOf(table, '', fp));
    }
  };
  if (hasTable(db, '_sync_op')) {
    collect(
      `SELECT o.tbl, o.uid, o.hlc, t.replica, json_extract(o.body, '$.bfp') AS fp
         FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
        WHERE o.o = 'I' AND o.tbl IN (SELECT value FROM json_each(?))`,
    );
  }
  if (hasTable(db, '_sync_inbox')) {
    collect(
      `SELECT e.value ->> '$.t' AS tbl, e.value ->> '$.u' AS uid, e.value ->> '$.h' AS hlc,
              i.replica_id AS replica, e.value ->> '$.bfp' AS fp
         FROM (SELECT replica_id, txn_json FROM _sync_inbox WHERE json_valid(txn_json)) i,
              json_each(i.txn_json, '$.ops') e
        WHERE e.value ->> '$.o' = 'I'
          AND e.value ->> '$.t' IN (SELECT value FROM json_each(?))`,
    );
  }
  // Outlives the ops of an own insert once they are folded (T13399).
  const own = hasTable(db, '_sync_authored')
    ? db.prepare('SELECT replica FROM _sync_authored WHERE tbl = ? AND bfp = ? LIMIT 1')
    : null;
  return (table, uid, fp) => {
    const found = byRow.get(keyOf(table, uid, fp)) ?? byFp.get(keyOf(table, '', fp));
    if (found) return found.replica;
    const folded = fp === null ? undefined : own?.get(table, fp);
    return typeof folded?.replica === 'string' ? folded.replica : null;
  };
}
