/**
 * What a rebind does with the old replica's outbox (journal spec §1.5 H3;
 * T12753, T16418).
 *
 * A rebind means this store file is no longer the replica that wrote its
 * outbox: it is a copy, a restore or a rolled-back file. Every sealed
 * transaction the old replica never sent is marked `inherited` in the rebind
 * transaction, and only non-inherited transactions are ever built or sent.
 *
 * Segments the old replica built and never pushed are inherited too, with
 * the transactions they carry (S4, T13278): push only ever sends the active
 * replica's segments, and the state says why these never will be. What the
 * server stored of them all the same is in the merged state, so it is not
 * sent again.
 *
 * Captures not sealed yet stay `live` (T16418). They name no replica, and the
 * new one seals them in order, each in its own frame with its kind and actor,
 * at the time of its write on the clock it took over. Push stays paused until
 * the reconcile either way.
 *
 * What a copy changed and never sent is not lost: the copy reconcile takes the
 * inherited transactions over ({@link adoptUnsentTxns}) and they are sent as
 * they were written (`reconcile-copy.ts`).
 *
 * @task T12753
 * @task T16418
 * @module store/sync/inherit
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp } from '@cleocode/contracts/ledger';
import { hasTable, UID_ALIAS_JOURNAL_TABLE } from './schema.js';

/** What of the old replica's work a rebind found unsent. */
export interface InheritedRows {
  /** Unsealed captures: live ones, which the new replica seals, and any an older CLEO's rebind marked `inherited`. */
  readonly captures: number;
  /** Sealed transactions not yet carried by a pushed segment. */
  readonly txns: number;
  /** Segments built and never pushed. */
  readonly segments: number;
}

/**
 * Mark every sealed transaction, and every unpushed segment with the
 * transactions it carries, `inherited`. Runs in the caller's (rebind)
 * transaction; a store without the outbox tables has nothing to mark.
 *
 * @returns How many rows were marked, and how many captures wait to be sealed.
 */
export function markInheritedRows(db: DatabaseSync): InheritedRows {
  const captures = hasTable(db, '_sync_capture')
    ? Number(
        // An inherited one still needs the reconcile: uncounted, a new enrolment would owe none.
        db
          .prepare("SELECT count(*) AS n FROM _sync_capture WHERE state IN ('live', 'inherited')")
          .get()?.n ?? 0,
      )
    : 0;
  let txns = 0;
  let segments = 0;
  if (hasTable(db, '_sync_txn')) {
    if (hasTable(db, '_sync_segment')) {
      txns += Number(
        db
          .prepare(
            `UPDATE _sync_txn SET state = 'inherited' WHERE state = 'segmented' AND txn IN (
               SELECT m.txn FROM _sync_segment_txn m JOIN _sync_segment s
                 ON s.stream = m.stream AND s.replica_id = m.replica_id AND s.replica_seq = m.replica_seq
                WHERE s.state = 'sealed')`,
          )
          .run().changes,
      );
      segments = Number(
        db.prepare("UPDATE _sync_segment SET state = 'inherited' WHERE state = 'sealed'").run()
          .changes,
      );
    }
    txns += Number(
      db.prepare("UPDATE _sync_txn SET state = 'inherited' WHERE state = 'sealed'").run().changes,
    );
  }
  return { captures, txns, segments };
}

/**
 * Inherit every unsequenced transaction of a replica this store no longer is
 * (T15148). A rebind inherits the old replica's unsent outbox, but a
 * transaction it had already pushed stayed `segmented` and unsequenced: its
 * echo arrives under the retired replica, so it is never sequenced as this
 * store's own, and every rebase rewound it from under the inherited
 * transactions between it and the rebind (a doc slug it freed was claimed
 * back while an inherited row still held it). Inherited, it lands as history
 * like the rest of the old replica's work. Idempotent; runs before each apply, so a store that
 * rebound before this rule is healed on its next sync.
 *
 * @param db - The store.
 * @param scope - The store's scope.
 * @param replica - This store's replica.
 * @returns How many transactions were inherited.
 */
export function inheritRetiredTxns(db: DatabaseSync, scope: TableScope, replica: string): number {
  if (!hasTable(db, '_sync_txn') || !hasTable(db, '_sync_sequenced')) return 0;
  return Number(
    db
      .prepare(
        `UPDATE _sync_txn SET state = 'inherited'
          WHERE state IN ('sealed', 'segmented') AND scope = ? AND replica <> ?
            AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = _sync_txn.txn)`,
      )
      .run(scope, replica).changes,
  );
}

/** `_sync_meta` key: the `local_seq` of an older CLEO's `rebind` transaction, which sent those below it of earlier replicas again. */
const RESENT_BELOW_KEY = 'sync.resent_below';

/**
 * The `local_seq` from which an inherited transaction was not sent again by an
 * older CLEO. Read-only.
 *
 * @param db - The store, with the sync tables.
 * @returns The first `local_seq` that can still wait.
 */
export function resentBelow(db: DatabaseSync): number {
  const fixed = db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(RESENT_BELOW_KEY);
  const newest = () =>
    db
      .prepare(
        "SELECT coalesce(max(local_seq), 0) AS value FROM _sync_txn WHERE via = 'rebind' AND kind <> 'retire'",
      )
      .get();
  return Number((fixed ?? newest())?.value ?? 0);
}

/**
 * Turn captures an older CLEO's rebind marked `inherited` back to `live`, so
 * the sealer takes them (T16418). They carry no clock of their own, and their
 * kind and actor are gone when something was sealed since that rebind. What an
 * apply wrote then stays inherited: nothing tells any more which values were
 * received, so the reconcile decides them (`received.ts`).
 *
 * @param db - The store.
 */
export function releaseInheritedCaptures(db: DatabaseSync): void {
  if (!hasTable(db, '_sync_capture')) return;
  db.prepare(
    `UPDATE _sync_capture SET state = 'live' WHERE state = 'inherited'
       AND NOT (kind IS 'apply' AND op <> 'K'
         AND NOT EXISTS (SELECT 1 FROM _sync_frame f WHERE f.frame = _sync_capture.frame))`,
  ).run();
}

/**
 * Take over the unsent transactions of the replicas this store was before
 * (T16418): each becomes `replica`'s own, sealed, under the id
 * `${replica}:${local_seq}`. Its place in the commit order, kind, actor, ops,
 * before-images, clocks and undo stay as they were written, so a device that
 * already got the same change from the original store sees no second one.
 *
 * Left `inherited`: a transaction a pushed segment carries or the merged state
 * already holds, a retirement, and what an older CLEO's reconcile sent again
 * in its `rebind` transaction. That one holds only what earlier replicas left:
 * an edit its own replica sealed before it is unsent like any other. The merged state knows only the transactions it
 * pulled after its checkpoint: one the checkpoint already covers counts as
 * unsent and is sent again with its old clocks (T16444).
 *
 * @param db - The store, inside a transaction.
 * @param merged - The merged state, whose seen transactions are on the stream.
 * @param o - Scope, stream and the replica that takes over.
 * @returns How many transactions were taken over.
 */
export function adoptUnsentTxns(
  db: DatabaseSync,
  merged: DatabaseSync,
  o: { readonly scope: TableScope; readonly stream: string; readonly replica: string },
): number {
  if (!hasTable(db, '_sync_txn')) return 0;
  // Fixed the first time: a later `rebind` transaction pins lost values and sends no other again.
  const below = resentBelow(db);
  db.prepare(
    `INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT (key) DO NOTHING`,
  ).run(RESENT_BELOW_KEY, String(below));
  const segments = hasTable(db, '_sync_segment_txn') && hasTable(db, '_sync_segment');
  const unpushed = segments
    ? ` AND NOT EXISTS (SELECT 1 FROM _sync_segment_txn m JOIN _sync_segment s
          ON s.stream = m.stream AND s.replica_id = m.replica_id AND s.replica_seq = m.replica_seq
         WHERE m.txn = t.txn AND s.state = 'pushed')`
    : '';
  const unsent = db
    .prepare(
      `SELECT t.txn, t.local_seq AS seq, t.replica FROM _sync_txn t
        WHERE t.state = 'inherited' AND t.scope = ?1 AND t.kind <> 'retire'
          AND (t.local_seq >= ?2 OR t.replica = (SELECT r.replica FROM _sync_txn r WHERE r.local_seq = ?2))${unpushed}
        ORDER BY t.local_seq`,
    )
    .all(o.scope, below) as Array<{ txn: string; seq: number; replica: string }>;
  const seen = hasTable(merged, '_sync_seen_txn')
    ? merged.prepare('SELECT 1 FROM _sync_seen_txn WHERE stream = ? AND txn = ?')
    : null;
  const own = db.prepare(
    "UPDATE _sync_txn SET txn = ?, replica = ?, state = 'sealed' WHERE txn = ?",
  );
  const keyed = ['_sync_op', '_sync_row_undo']
    .filter((t) => hasTable(db, t))
    .map((t) => db.prepare(`UPDATE ${t} SET txn = ? WHERE txn = ?`));
  const packed = segments ? db.prepare('DELETE FROM _sync_segment_txn WHERE txn = ?') : null;
  const authored = hasTable(db, '_sync_authored')
    ? db.prepare(
        'UPDATE _sync_authored SET replica = ? WHERE tbl = ? AND uid = ? AND bfp = ? AND replica = ?',
      )
    : null;
  const alias = hasTable(db, UID_ALIAS_JOURNAL_TABLE)
    ? db.prepare(
        `UPDATE ${UID_ALIAS_JOURNAL_TABLE} SET origin = ? WHERE tbl = ? AND old_uid = ? AND origin = ?`,
      )
    : null;
  const ops = db.prepare("SELECT body FROM _sync_op WHERE txn = ? AND o IN ('I', 'K')");
  let adopted = 0;
  for (const t of unsent) {
    if (seen?.get(o.stream, t.txn) !== undefined) continue;
    for (const { body } of ops.all(t.txn) as Array<{ body: string }>) {
      const op = JSON.parse(body) as LedgerOp;
      if (op.o === 'K') alias?.run(o.replica, op.t, op.u, t.replica);
      else if (op.bfp) authored?.run(o.replica, op.t, op.u, op.bfp, t.replica);
    }
    const id = `${o.replica}:${t.seq}`;
    own.run(id, o.replica, t.txn);
    for (const s of keyed) s.run(id, t.txn);
    packed?.run(t.txn);
    adopted += 1;
  }
  return adopted;
}
