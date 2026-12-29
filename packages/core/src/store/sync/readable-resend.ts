/**
 * What a device does after the server said no to an own change (T16559;
 * cleo-nexus contract cloud-source-of-truth §6.6 Push).
 *
 * - {@link signAgain}: the server would not take the text (`rejected`,
 *   `sign-again`), so it decided nothing. The corrected text goes out under
 *   the same number and transaction id.
 * - {@link sendRefusedAgain}: the server took the text and refused the change.
 *   A known id under a new number would count as sent before, so the corrected
 *   change goes out as a new transaction, under a new id and number.
 *
 * No network call is made here, and nothing calls it yet.
 *
 * @module store/sync/readable-resend
 * @task T16559
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { LedgerOp, LedgerTxn, type LedgerWireValue } from '@cleocode/contracts/ledger';
import { loadRowState } from './apply/applier.js';
import { createApplyWriteApi } from './apply/write-api.js';
import { captureTableDef } from './capture.js';
import { tickClock, withImmediateTransaction } from './clock-store.js';
import { heldOp, holdOp, unholdOp } from './held.js';
import { ReadableStepError, readReadableStore, readReadableStreams } from './readable-stream.js';
import { readRowMetaFull } from './row-meta.js';
import { reserveLocalSeq } from './sealer.js';
import { canonicalJson } from './sealer-values.js';
import { ledgerTxnOf, type SealedTxnRow } from './segments.js';
import { resnapshotRowUndo } from './sequencing.js';

/** Signs a transaction for a stream with the device key. */
export type SignTxn = (stream: string, txn: LedgerTxn) => LedgerTxn;

const textOf = (txn: LedgerTxn): { body: string; hash: string } => {
  const body = canonicalJson(txn);
  return { body, hash: createHash('sha256').update(body, 'utf8').digest('hex') };
};

function need(ok: boolean, stream: string, step: string, why: string): void {
  // @sync-invariant none:local-only a caller's step out of order; no row was written
  if (!ok) throw new ReadableStepError(stream, step, why);
}

/** Whether a corrected op is still the same change of the same row. */
const sameTarget = (was: LedgerOp, is: LedgerOp | undefined): boolean =>
  is !== undefined && was.o === is.o && was.t === is.t && was.u === is.u;

/**
 * Sign a corrected text under the number and transaction id of the one the
 * server would not take. The hashes of the earlier texts stay, so a late
 * answer to one of them still settles the transaction.
 *
 * @param db - The store, outside a transaction.
 * @param at - The stream, the replica id it was sent under, and its number.
 * @param correct - Gives the corrected transaction: the same ops of the same
 *   rows in the same order, since the server's answer names them by position.
 * @param sign - {@link SignTxn}.
 * @throws {ReadableStepError} When the server has decided it, its text is
 *   gone, or the correction is another change. Nothing is written.
 */
export function signAgain(
  db: DatabaseSync,
  at: { readonly stream: string; readonly replicaId: string; readonly replicaSeq: number },
  correct: (txn: LedgerTxn) => LedgerTxn,
  sign: SignTxn,
): void {
  const key = [at.stream, at.replicaId, at.replicaSeq] as const;
  const check = (ok: boolean, why: string): void => need(ok, at.stream, 'sign again', why);
  withImmediateTransaction(db, () => {
    const sent = db
      .prepare(
        `SELECT body, body_hashes AS hashes FROM _sync_readable_outbox
          WHERE stream = ? AND replica_id = ? AND replica_seq = ? AND outcome IS NULL`,
      )
      .get(...key) as { body: string | null; hashes: string } | undefined;
    check(typeof sent?.body === 'string', `no text waits under number ${at.replicaSeq}`);
    const { body: old, hashes } = sent as { body: string; hashes: string };
    const was = LedgerTxn.parse(JSON.parse(old));
    const is = correct(was);
    check(
      is.txn === was.txn &&
        canonicalJson(is.part ?? null) === canonicalJson(was.part ?? null) &&
        is.ops.length === was.ops.length &&
        was.ops.every((op, i) => sameTarget(op, is.ops[i])),
      'the corrected text is another change',
    );
    const { body, hash } = textOf(sign(at.stream, is));
    const before = (JSON.parse(hashes) as string[]).filter((h) => h !== hash);
    db.prepare(
      `UPDATE _sync_readable_outbox SET body = ?, body_hashes = ?
        WHERE stream = ? AND replica_id = ? AND replica_seq = ?`,
    ).run(body, JSON.stringify([...before, hash]), ...key);
  });
}

/** Options for {@link sendRefusedAgain}. */
export interface SendAgainOptions {
  readonly scope: TableScope;
  readonly stream: string;
  /** The refused transaction, as a pull named it. */
  readonly txn: string;
  /** The project of the signed text, or null in a home store. */
  readonly project: string | null;
  /** Gives the corrected op: the same row and kind of change. It keeps its clocks unless changed here. */
  readonly correct: (op: LedgerOp, reason: string) => LedgerOp;
  readonly sign: SignTxn;
  /** Wall clock (ms). */
  readonly nowMs: number;
}

/**
 * Send the refused ops of a transaction again, corrected, as a new one.
 *
 * It takes over their row undo, their holds and the frame, so the next pull
 * rewinds and replays it like any unsent change. The refused one stays decided
 * and holds nothing any more, so a second call finds nothing to send.
 *
 * @param db - The store, outside a transaction.
 * @param o - {@link SendAgainOptions}.
 * @returns The new transaction id and number.
 * @throws {ReadableStepError} Before a pull has settled the refusal, when no
 *   op of it is held (one without undo still stands here: change the row
 *   instead), for a re-key, or when the correction is another change. Nothing is written.
 */
export function sendRefusedAgain(
  db: DatabaseSync,
  o: SendAgainOptions,
): { readonly txn: string; readonly replicaSeq: number } {
  const { stream, scope } = o;
  const check = (ok: boolean, why: string): void => need(ok, stream, 'send again', why);
  return withImmediateTransaction(db, () => {
    const store = readReadableStore(db);
    const state = readReadableStreams(db).find((s) => s.stream === stream);
    check(store !== null && state !== undefined, 'readable sync never started');
    check(store?.nextReplicaId === null, 'the replica id of the store is changing');
    const replica = store?.replicaId ?? '';
    const refused = db
      .prepare("SELECT 1 FROM _sync_sequenced WHERE txn = ? AND stream = ? AND outcome = 'void'")
      .get(o.txn, stream);
    check(refused !== undefined, `no pull has settled a refusal of ${o.txn}`);
    const held = (
      db.prepare('SELECT idx, body FROM _sync_op WHERE txn = ? ORDER BY idx').all(o.txn) as Array<{
        idx: number;
        body: string;
      }>
    ).flatMap(({ idx, body }) => {
      const hold = heldOp(db, o.txn, idx);
      return hold ? [{ idx, hold, was: LedgerOp.parse(JSON.parse(body)) }] : [];
    });
    check(held.length > 0, `${o.txn} holds no refused change`);

    const nowIso = new Date(o.nowMs).toISOString();
    const localSeq = reserveLocalSeq(db, nowIso);
    const txn = `${replica}:${localSeq}`;
    db.prepare(
      `INSERT INTO _sync_txn (txn, local_seq, replica, hlc, scope, via, kind, actor, frame, unframed,
         partial, op_count, sealed_at_ms)
       SELECT ?, ?, ?, ?, scope, via, kind, actor, frame, unframed, 0, ?, ? FROM _sync_txn WHERE txn = ?`,
    ).run(txn, localSeq, replica, tickClock(db, replica, o.nowMs), held.length, o.nowMs, o.txn);
    db.prepare('UPDATE _sync_txn SET frame = NULL WHERE txn = ?').run(o.txn);

    const api = createApplyWriteApi(db, scope, null, () => {});
    const addOp = db.prepare(
      'INSERT INTO _sync_op (txn, idx, tbl, uid, o, hlc, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const moveUndo = db.prepare(
      'UPDATE _sync_row_undo SET txn = ?, idx = ? WHERE txn = ? AND idx = ?',
    );
    for (const [i, { idx, hold, was }] of held.entries()) {
      const op = o.correct(was, hold.reason);
      check(was.o !== 'K' && sameTarget(was, op), 'the corrected change is another one');
      addOp.run(txn, i, op.t, op.u, op.o, op.h, canonicalJson(op));
      unholdOp(db, o.txn, idx);
      const afterMeta = readRowMetaFull(db, op.t, op.u) ?? null;
      moveUndo.run(txn, i, o.txn, idx);
      const def = captureTableDef(db, scope, op.t);
      const exists = api.readRow(op.t, op.u) !== null;
      // The row moved on since the undo was kept, and a rewind must give back what is there now.
      // Of an insert that is not there, the undo from before it still holds.
      if (def && (exists || op.o !== 'I')) {
        const { fields } = loadRowState(db, api, def, op.u, replica);
        const now: Record<string, LedgerWireValue> = {};
        for (const c of op.o === 'U' ? Object.keys(op.a ?? {}) : Object.keys(fields)) {
          const field = fields[c];
          if (field) now[c] = field.value;
        }
        resnapshotRowUndo(db, txn, i, op.t, op.u, now);
      }
      const { reason, at, kept } = hold;
      holdOp(db, { txn, idx: i, op, exists, reason, afterMeta, kept, nowIso: at });
    }

    const row = db
      .prepare('SELECT txn, hlc, scope, via, kind, actor, retire_json FROM _sync_txn WHERE txn = ?')
      .get(txn) as SealedTxnRow | undefined;
    // @sync-invariant none:local-only the row written above in this transaction
    if (!row) throw new Error(`${txn} is not there`);
    const { body, hash } = textOf(o.sign(stream, ledgerTxnOf(db, row, o.project)));
    const last = db
      .prepare(
        'SELECT max(replica_seq) AS n FROM _sync_readable_outbox WHERE stream = ? AND replica_id = ?',
      )
      .get(stream, replica) as { n: number | null };
    const replicaSeq = Math.max(last.n ?? -1, state?.confirmedSeq ?? -1) + 1;
    db.prepare(
      `INSERT INTO _sync_readable_outbox
         (stream, replica_id, replica_seq, txn_id, body, body_hashes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(stream, replica, replicaSeq, txn, body, JSON.stringify([hash]), nowIso);
    return { txn, replicaSeq };
  });
}
