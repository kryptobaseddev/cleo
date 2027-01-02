/**
 * What a replica is proven to have sent itself, for the merge (T16716): an op
 * that repeats such a write under another replica id opens no second conflict.
 *
 * @module store/sync/apply/sent-writes
 * @task T16716
 */

import { hash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LedgerOp, LedgerTxn, LedgerValue } from '@cleocode/contracts/ledger';
import { parseHlc } from '../hlc.js';
import type { FieldWrite } from '../merge/types.js';
import { isInheritedHistory } from '../retire.js';
import { canonicalJson } from '../sealer-values.js';

/** Per store and `stream|replica`: the writes read so far, and the seq they are read up to. */
const cache = new WeakMap<DatabaseSync, Map<string, { upTo: number; writes: Set<string> }>>();

const keyOf = (t: string, u: string, column: string, hlc: string, value: LedgerValue): string =>
  hash('sha256', canonicalJson([t, u, column, hlc, value]), 'base64');

/** One inbox row of the replica. */
interface SentRow {
  readonly seq: number;
  readonly status: string;
  readonly txn_json: string;
}

/**
 * Whether exactly this write (table, row, column, clock and value) is on the
 * stream from the replica its clock names, and was judged here: applied, or
 * applied with its conflicts recorded. A refused or still open transaction, and
 * a late one of a retired replica, prove nothing; nor does a row that is gone.
 *
 * The inbox is read once per replica, only when a merge asks, and again from
 * the first row that was still open.
 *
 * @param db - The store.
 * @param stream - The stream id.
 * @param w - The write.
 * @returns Whether it is proven.
 */
export function sentByItself(db: DatabaseSync, stream: string, w: FieldWrite): boolean {
  const { replica } = parseHlc(w.hlc);
  const byReplica = cache.get(db) ?? new Map<string, { upTo: number; writes: Set<string> }>();
  cache.set(db, byReplica);
  const at = `${stream}|${replica}`;
  const known = byReplica.get(at) ?? { upTo: -1, writes: new Set<string>() };
  byReplica.set(at, known);
  const key = keyOf(w.table, w.uid, w.column, w.hlc, w.value);
  if (known.writes.has(key)) return true;
  const { last } = db
    .prepare('SELECT coalesce(max(seq), -1) AS last FROM _sync_inbox WHERE stream = ?')
    .get(stream) as { last: number };
  if (last <= known.upTo) return false;
  const late = (seq: number): boolean => isInheritedHistory(db, stream, replica, seq);
  const retired = late(Number.MAX_SAFE_INTEGER);
  const rows = db
    .prepare(
      'SELECT seq, status, txn_json FROM _sync_inbox WHERE stream = ? AND seq > ? AND replica_id = ? ORDER BY seq',
    )
    .iterate(stream, known.upTo, replica) as Iterable<SentRow>;
  let upTo = last;
  for (const r of rows) {
    const seq = Number(r.seq);
    if (r.status !== 'applied' && r.status !== 'conflict') {
      if (r.status !== 'void') upTo = Math.min(upTo, seq - 1);
      continue;
    }
    if (retired && late(seq)) continue;
    for (const op of (JSON.parse(r.txn_json) as LedgerTxn).ops) addWrites(known.writes, op);
  }
  known.upTo = upTo;
  return known.writes.has(key);
}

function addWrites(writes: Set<string>, op: LedgerOp): void {
  for (const [column, value] of Object.entries(op.a ?? {})) {
    writes.add(keyOf(op.t, op.u, column, op.fh?.[column] ?? op.h, value));
  }
}
