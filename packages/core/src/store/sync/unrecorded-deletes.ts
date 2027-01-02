/**
 * Deletes nobody made (T16784). Until T16720 a repair, a migration and a
 * change of the replica id recorded a delete for a row that was only missing
 * here. What was not sent yet is an ordinary op to the push, and would remove
 * the good copy on every other device.
 *
 * Such a transaction is known by its `via`: `repair` (the repair diff, also
 * before a migration) or `rebind` (the reconcile after a new id). A `rebind`
 * also sent real deletes again. One is real when the journal shows it: the
 * row's delete by an ordinary write before it, a delete the stream sent, or an
 * undo row that names the row's own key. Without a sign nobody can tell, and
 * it counts as one nobody made: a delete can be made again, a lost row cannot.
 *
 * Deletes of an ordinary write, pruning included, are never looked at.
 *
 * @module store/sync/unrecorded-deletes
 * @task T16784
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { accountRebaseRows } from './held.js';
import { encodeHlc, genesisHlc } from './hlc.js';
import { readRowMetaFull, restoreRowMeta } from './row-meta.js';
import { hasTable } from './schema.js';
import { dropSealedOps } from './sealer.js';
import { FK_ORPHANS_ACTOR, readRowUndo } from './sequencing.js';
import { markSuspect } from './structural.js';

/** An unsent delete that no recorded delete of its row explains. */
export interface UnrecordedDelete {
  readonly table: string;
  readonly uid: string;
  /** `missing`: a repair found the row gone. `unknown`: it may be a real delete, but nothing shows it. */
  readonly why: 'missing' | 'unknown';
  readonly txn: string;
  readonly idx: number;
  /** The change package that holds it, signed and unsent, or null when it is in none yet. */
  readonly packedIn: number | null;
}

/** Such deletes of one table, counted. */
export interface HeldDeletes {
  readonly table: string;
  readonly rows: number;
  readonly why: UnrecordedDelete['why'];
}

/**
 * The unsent deletes nobody made, or that nothing shows to be real. Read-only.
 *
 * @param db - The store.
 * @returns The deletes, in journal order.
 */
export function unrecordedDeletes(db: DatabaseSync): UnrecordedDelete[] {
  if (!hasTable(db, '_sync_txn') || !hasTable(db, '_sync_segment_txn')) return [];
  const keyed = hasTable(db, '_sync_undo')
    ? `AND NOT EXISTS (SELECT 1 FROM _sync_undo u WHERE u.txn_local = t.frame AND u.op = 'D'
         AND u.tbl = o.tbl AND u.uid = o.uid AND substr(u.rk, 1, 11) <> '["<orphan>"')`
    : '';
  const found = db
    .prepare(
      `SELECT o.tbl, o.uid, o.txn, o.idx, t.via, s.replica_seq AS packed
         FROM _sync_txn t JOIN _sync_op o ON o.txn = t.txn AND o.o = 'D'
         LEFT JOIN _sync_segment_txn m ON m.txn = t.txn
         LEFT JOIN _sync_segment s
           ON s.stream = m.stream AND s.replica_id = m.replica_id AND s.replica_seq = m.replica_seq
        WHERE t.via IN ('repair', 'rebind') AND t.kind = 'repair'
          AND (t.state = 'sealed' OR (t.state = 'segmented' AND s.state = 'sealed'))
          AND instr(coalesce(t.actor, ''), ?) = 0
          AND NOT EXISTS (
            SELECT 1 FROM _sync_op d JOIN _sync_txn w ON w.txn = d.txn
             WHERE d.tbl = o.tbl AND d.uid = o.uid AND d.o = 'D'
               AND w.via NOT IN ('repair', 'rebind') AND w.local_seq < t.local_seq
               AND NOT EXISTS (
                 SELECT 1 FROM _sync_op i JOIN _sync_txn v ON v.txn = i.txn
                  WHERE i.tbl = o.tbl AND i.uid = o.uid AND i.o = 'I'
                    AND v.local_seq > w.local_seq AND v.local_seq < t.local_seq))
          ${keyed}
        ORDER BY t.local_seq, o.idx`,
    )
    .all(FK_ORPHANS_ACTOR) as Array<{
    tbl: string;
    uid: string;
    txn: string;
    idx: number;
    via: string;
    packed: number | null;
  }>;
  if (found.length === 0) return [];
  const received = receivedDeletes(db, new Set(found.map((d) => `${d.tbl}\u0000${d.uid}`)));
  return found
    .filter((d) => !received.has(`${d.tbl}\u0000${d.uid}`))
    .map((d) => ({
      table: d.tbl,
      uid: d.uid,
      why: d.via === 'repair' ? 'missing' : 'unknown',
      txn: d.txn,
      idx: Number(d.idx),
      packedIn: d.packed === null ? null : Number(d.packed),
    }));
}

/** Of the rows `wanted`, those the stream sent a delete for. */
function receivedDeletes(db: DatabaseSync, wanted: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  if (!hasTable(db, '_sync_inbox')) return out;
  for (const r of db
    .prepare(
      `SELECT e.value ->> '$.t' AS tbl, e.value ->> '$.u' AS uid
         FROM (SELECT txn_json FROM _sync_inbox WHERE json_valid(txn_json)) i,
              json_each(i.txn_json, '$.ops') e
        WHERE e.value ->> '$.o' = 'D'`,
    )
    .iterate() as Iterable<{ tbl: string; uid: string }>) {
    const key = `${r.tbl}\u0000${r.uid}`;
    if (wanted.has(key)) out.add(key);
  }
  return out;
}

/** Count such deletes per table and certainty. */
export function countDeletes(deletes: readonly UnrecordedDelete[]): HeldDeletes[] {
  const out = new Map<string, { table: string; rows: number; why: UnrecordedDelete['why'] }>();
  for (const { table, why } of deletes) {
    const key = `${table} ${why}`;
    const known = out.get(key);
    if (known) known.rows += 1;
    else out.set(key, { table, rows: 1, why });
  }
  return [...out.values()];
}

/** The counts as text, such as `tasks_tasks 3`. */
export const describeHeld = (held: readonly HeldDeletes[]): string =>
  held
    .map((h) => `${h.table} ${h.rows}${h.why === 'unknown' ? ' (may be real deletes)' : ''}`)
    .join(', ');

/**
 * Take the {@link unrecordedDeletes} that are in no package yet out of their
 * transactions. A row that is gone here counts as missing again, as T16720
 * treats it: its table is marked, the report names it, and the repair or the
 * next sync brings it back. The other changes of the transaction stay.
 *
 * @param db - The store, inside the caller's transaction.
 * @param scope - Its scope.
 * @param replica - This store's replica.
 * @returns What was taken out, per table.
 */
export function holdUnrecordedDeletes(
  db: DatabaseSync,
  scope: TableScope,
  replica: string,
): HeldDeletes[] {
  const open = unrecordedDeletes(db).filter((d) => d.packedIn === null);
  if (open.length === 0) return [];
  const missing = new Set<string>();
  for (const d of open) {
    const meta = readRowMetaFull(db, d.table, d.uid);
    if (!meta?.deleted) continue; // the row lives again
    const before = readRowUndo(db, d.txn, d.idx)?.meta;
    restoreRowMeta(
      db,
      d.table,
      d.uid,
      before && !before.deleted
        ? before
        : // Its clocks are gone with the tombstone: the oldest there is, so what the stream has wins.
          { ...meta, deleted: 0, hlc: encodeHlc(genesisHlc(replica)), fhlc: null, chash: null },
    );
    accountRebaseRows(db, d.table, 1);
    missing.add(d.table);
  }
  dropSealedOps(db, open);
  if (missing.size > 0) markSuspect(db, scope, [...missing]);
  return countDeletes(open);
}
