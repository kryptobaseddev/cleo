/**
 * The retirement a rebound store owes (journal spec §1.5; T13278, T13337).
 *
 * A rebind of this device's own store (a rollback, a move) ends its old
 * replica: {@link settleRetireDue} queues a signed `retire` transaction for the
 * old id, naming the successor and the last replicaSeq the server holds of it;
 * a replica that never landed a segment pins nothing and retires with no
 * journal transaction.
 *
 * The server half (attach the new replica to this device, sign the E31
 * retirement, update the link) needs the network, so the store records
 * {@link REBIND_PENDING_KEY}: the cloud layer completes it before the store
 * pushes or pulls again, and a crash in between resumes there.
 *
 * An older CLEO also rebound a store whose undo filled its budget, at the next
 * pull to head (§3.5 Rule 2 D5). That freed nothing while a push was held, and
 * it sent older unsent edits as new ones, so it is gone (T16418).
 *
 * @task T13278
 * @module store/sync/rebind
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { withImmediateTransaction } from './clock-store.js';
import { activeReplica, RETIRE_DUE_KEY, retireDue } from './replica.js';
import { correctRetireTxn, queueRetireTxn, withdrawRetireTxn } from './retire.js';
import { GENESIS_CUT_KEY_PREFIX, hasTable } from './schema.js';

/**
 * `_sync_meta` key holding the server half of a rebind the store committed
 * and the cloud has not completed yet ({@link PendingRebind}).
 */
export const REBIND_PENDING_KEY = 'sync.rebind_pending';

/** The server half of a committed rebind: attach `to`, retire `from` (E31). */
export interface PendingRebind {
  readonly stream: string;
  readonly scope: TableScope;
  /** The retired replica. */
  readonly from: string;
  /** Its successor, this store's replica now. */
  readonly to: string;
  /** The last replicaSeq of `from` the server holds, or null when it holds none. */
  readonly lastReplicaSeq: number | null;
  /** The journal `retire` transaction, or null when `from` landed nothing. */
  readonly retireTxn: string | null;
  /** When the store rebound. */
  readonly at: string;
}

const metaGet = (db: DatabaseSync, key: string): string | undefined =>
  hasTable(db, '_sync_meta')
    ? (
        db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(key) as
          | { value: string }
          | undefined
      )?.value
    : undefined;

/**
 * The server half of a rebind still to complete, or null. Read-only.
 *
 * @param db - The store.
 * @returns The pending rebind, or null.
 */
export function pendingRebind(db: DatabaseSync): PendingRebind | null {
  const raw = metaGet(db, REBIND_PENDING_KEY);
  return raw === undefined ? null : (JSON.parse(raw) as PendingRebind);
}

/**
 * Record that the server half of a rebind completed (the new replica is
 * attached and the old one retired on the server).
 *
 * @param db - The store, outside a transaction.
 * @param to - The replica the completed rebind bound; a newer pending rebind is kept.
 * @param refused - The rebind whose retirement the server did not take, because it has another
 *   one of the old replica, or because that is not this device's (T16781). Every store keeps the
 *   first `retire` it receives, so the queued one, which is not true, is taken back.
 */
export function clearPendingRebind(db: DatabaseSync, to: string, refused?: PendingRebind): void {
  withImmediateTransaction(db, () => {
    if (refused?.retireTxn) withdrawRetireTxn(db, refused.stream, refused.retireTxn);
    const now = pendingRebind(db);
    if (now !== null && now.to === to) {
      db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(REBIND_PENDING_KEY);
    }
  });
}

/** Record the server half of a committed rebind, in the caller's transaction. */
function writePendingRebind(db: DatabaseSync, pending: PendingRebind): void {
  db.prepare(
    'INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(REBIND_PENDING_KEY, JSON.stringify(pending), pending.at);
}

/**
 * Take the server's word for the last segment it holds of a retired replica
 * (T16747): a segment whose answer was lost, or one another process still sent
 * under the old id. The `retire` transaction is not packed while the server
 * half is pending, so it can still be corrected.
 *
 * @param db - The store, outside a transaction.
 * @param pending - The pending rebind the server refused.
 * @param head - The last replicaSeq the server holds.
 * @returns The corrected pending rebind.
 */
export function retireAtServerHead(
  db: DatabaseSync,
  pending: PendingRebind,
  head: number,
): PendingRebind {
  return withImmediateTransaction(db, () => {
    const retire = { replica: pending.from, successor: pending.to, lastReplicaSeq: head };
    let retireTxn = pending.retireTxn;
    if (retireTxn === null) {
      const { scope, stream } = pending;
      retireTxn = queueRetireTxn(db, { scope, stream, retire, nowMs: Date.now() });
    } else correctRetireTxn(db, pending.stream, retireTxn, retire);
    const next = { ...pending, lastReplicaSeq: head, retireTxn };
    writePendingRebind(db, next);
    return next;
  });
}

/**
 * The stream a store announces a retirement on: the one it holds a pushed
 * high-water, a genesis cut or a pull position for. A store has one stream
 * (T13303); with several, its genesis cut's stream wins, then the first by
 * name. Null when the store never joined a stream.
 */
function retireStream(db: DatabaseSync, hwm: Readonly<Record<string, number>>): string | null {
  const cut = (
    db
      .prepare('SELECT key FROM _sync_meta WHERE key >= ? AND key < ? ORDER BY key')
      .all(GENESIS_CUT_KEY_PREFIX, `${GENESIS_CUT_KEY_PREFIX}\uffff`) as Array<{ key: string }>
  ).map((r) => r.key.slice(GENESIS_CUT_KEY_PREFIX.length));
  if (cut.length > 0) return cut[0] as string;
  const cursors = hasTable(db, '_sync_cursor')
    ? (
        db.prepare('SELECT stream FROM _sync_cursor ORDER BY stream').all() as Array<{
          stream: string;
        }>
      ).map((r) => r.stream)
    : [];
  const all = [...new Set([...Object.keys(hwm), ...cursors])].sort();
  return all[0] ?? null;
}

/**
 * Turn the retirement an open-pass rebind owes (a rollback or a
 * cross-filesystem move, {@link RETIRE_DUE_KEY}; T13337) into the signed
 * `retire` transaction and the pending server rebind, in one transaction.
 * `cloud sync` then completes the server half (`completeServerRebind`)
 * before it pushes or pulls.
 *
 * The retire names the highest replicaSeq of the old replica persisted on
 * the stream, by the store or the device registry; a replica that persisted
 * nothing retires with no journal transaction. A store that never joined a
 * stream owes nothing, and the record is dropped. While another rebind's
 * server half is still pending, nothing is done: that one completes first.
 *
 * @param db - The store, outside a transaction.
 * @param opts - Clock override (tests).
 * @returns The pending rebind it recorded, or null.
 */
export function settleRetireDue(
  db: DatabaseSync,
  opts: { readonly now?: () => Date } = {},
): PendingRebind | null {
  if (retireDue(db) === null || pendingRebind(db) !== null) return null;
  return withImmediateTransaction(db, () => {
    const due = retireDue(db);
    if (due === null || pendingRebind(db) !== null) return null;
    db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(RETIRE_DUE_KEY);
    // A later rebind superseded this one: the store no longer is `to`.
    if (activeReplica(db, due.scope)?.replicaId !== due.to) return null;
    const stream = retireStream(db, due.hwm);
    if (stream === null) return null;
    const now = opts.now?.() ?? new Date();
    // T16747: only what the server took; if it has more, its refusal says so.
    const sentOnly = due.endsAtLastSent === true;
    const segmented = hasTable(db, '_sync_segment')
      ? (
          db
            .prepare(
              `SELECT max(replica_seq) AS s FROM _sync_segment
                WHERE stream = ? AND replica_id = ?${sentOnly ? " AND state = 'pushed'" : ''}`,
            )
            .get(stream, due.from) as { s: number | null }
        ).s
      : null;
    const candidates = [
      sentOnly ? undefined : due.hwm[stream],
      segmented === null ? undefined : Number(segmented),
    ].filter((v): v is number => v !== undefined);
    const lastReplicaSeq = candidates.length > 0 ? Math.max(...candidates) : null;
    const retireTxn =
      lastReplicaSeq === null
        ? null
        : queueRetireTxn(db, {
            scope: due.scope,
            stream,
            retire: { replica: due.from, successor: due.to, lastReplicaSeq },
            nowMs: now.getTime(),
          });
    const pending: PendingRebind = {
      stream,
      scope: due.scope,
      from: due.from,
      to: due.to,
      lastReplicaSeq,
      retireTxn,
      at: now.toISOString(),
    };
    writePendingRebind(db, pending);
    return pending;
  });
}
