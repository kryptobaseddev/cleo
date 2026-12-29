/**
 * Sends the signed outbox of a readable stream (T16546; cleo-nexus contract
 * cloud-source-of-truth §6.6): the texts without an outcome, in the order of
 * their numbers, and keeps what the server decided on each.
 *
 * It can stop anywhere. What has no outcome goes out again, byte for byte, and
 * the server answers a text it already has with its first decision.
 *
 * No command calls it.
 *
 * @task T16546
 * @module cloud/readable-push
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  type PushStop,
  type PushTxn,
  READABLE_SYNC_LIMITS,
} from '@cleocode/contracts/readable-sync';
import { withImmediateTransaction } from '../store/sync/clock-store.js';
import { recordOutcome } from '../store/sync/readable-pull.js';
import {
  checkReadableStore,
  type ReadableStream,
  readReadableStreams,
} from '../store/sync/readable-stream.js';
import type { SyncOpenOptions } from '../store/sync/replica.js';
import { sha256Hex } from './crypto.js';
import type { ReadableStreamCalls } from './readable-sync.js';

/** The store, the stream and its calls. */
export interface PushOptions {
  /** The store, outside a transaction. */
  readonly db: DatabaseSync;
  /** Its file and how it is bound. */
  readonly open: SyncOpenOptions;
  readonly stream: string;
  readonly calls: ReadableStreamCalls;
}

/** Why a push ended. Except after `sent`, texts without an outcome may be left. */
export type PushEnd =
  | { readonly status: 'sent' }
  /** The stream may not push now, or its epoch changed during a call: that answer was not stored. */
  | { readonly status: 'not-open' }
  /** The server gave up the transaction this part belongs to. It has to be sent as a new one. */
  | { readonly status: 'abandoned'; readonly replicaSeq: number }
  /** A removal took this text before the server decided on it. */
  | { readonly status: 'text-removed'; readonly replicaSeq: number }
  /** The outbox no longer has what was sent under this number: the store was replaced meanwhile. */
  | { readonly status: 'copied'; readonly replicaSeq: number }
  | PushStop;

/** Whether the server takes changes from this device now. */
const mayPush = (s: ReadableStream | undefined): s is ReadableStream & { readonly epoch: string } =>
  s !== undefined &&
  s.state === 'open' &&
  s.blocked === null &&
  s.epoch !== null &&
  s.epoch === s.serverEpoch;

/** The next texts without an outcome after a number: as many as one call takes, at least one. */
function nextTexts(
  db: DatabaseSync,
  stream: string,
  replicaId: string,
  after: number,
): { txns: PushTxn[]; removed: number | null } {
  const rows = db
    .prepare(
      `SELECT replica_seq AS replicaSeq, body FROM _sync_readable_outbox
        WHERE stream = ? AND replica_id = ? AND outcome IS NULL AND replica_seq > ?
        ORDER BY replica_seq LIMIT ?`,
    )
    .iterate(stream, replicaId, after, READABLE_SYNC_LIMITS.pushTxns) as Iterable<{
    replicaSeq: number;
    body: string | null;
  }>;
  const txns: PushTxn[] = [];
  let bytes = 0;
  for (const { replicaSeq, body } of rows) {
    const last = txns.at(-1);
    if (last !== undefined && replicaSeq !== last.replicaSeq + 1) break;
    if (body === null) return { txns, removed: replicaSeq };
    bytes += Buffer.byteLength(body, 'utf8');
    if (last !== undefined && bytes > READABLE_SYNC_LIMITS.pushBytes) break;
    txns.push({ replicaSeq, body });
  }
  return { txns, removed: null };
}

/**
 * Send what the server has not decided yet, until nothing is left or it stops.
 *
 * A refused transaction does not stop the run: it has its outcome. After
 * `rejected`, `gap`, `number-used`, `abandoned`, `copied` and `text-removed` the same
 * run would end the same way, so the caller must not just repeat it.
 *
 * @param opts - The store, the stream and its calls.
 * @returns Why it ended.
 * @throws {ReadableCopyError} When the store file is a copy or was restored.
 * @throws {NexusError} When the server refuses a call as a whole (`syncRefusalOf`)
 *   or gives no answer. The outcomes stored before stay.
 */
export async function pushReadableStream(opts: PushOptions): Promise<PushEnd> {
  const { db, stream, calls } = opts;
  let after = -1;
  for (;;) {
    const replicaId = checkReadableStore(db, opts.open);
    // Read again before each call: a pull or another process may have changed it.
    const now = readReadableStreams(db).find((s) => s.stream === stream);
    if (!mayPush(now)) return { status: 'not-open' };
    const { txns, removed } = nextTexts(db, stream, replicaId, after);
    if (txns.length === 0)
      return removed === null
        ? { status: 'sent' }
        : { status: 'text-removed', replicaSeq: removed };

    const at = { epoch: now.epoch, replicaId };
    const { results, stopped } = await calls.push(at, txns, now.confirmedSeq ?? undefined);
    // Checked and stored in one step: the answer counts only under the epoch it was asked for.
    const end = withImmediateTransaction(db, (): PushEnd | null => {
      const then = readReadableStreams(db).find((s) => s.stream === stream);
      if (then?.epoch !== at.epoch || then.serverEpoch !== at.epoch) return { status: 'not-open' };
      for (const [i, { replicaSeq, seq, outcome }] of results.entries()) {
        if (outcome.status === 'abandoned') return { status: 'abandoned', replicaSeq };
        after = replicaSeq;
        const bodyHash = sha256Hex(Buffer.from((txns[i] as PushTxn).body, 'utf8'));
        const answer = { replicaSeq, seq, bodyHash, outcome };
        const kept = recordOutcome(db, { stream, replicaId }, answer);
        if (kept === 'other-text' || kept === 'unknown-number')
          return { status: 'copied', replicaSeq };
      }
      return null;
    });
    if (end !== null) return end;
    if (stopped !== null) return stopped;
  }
}
