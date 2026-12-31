/**
 * The journal's tallies of a checkpoint window (journal spec §2.11, T12999):
 * the rows a stream holds after the segments since a checkpoint, from the
 * checkpoint's manifest, the window's declared per-transaction deltas and
 * what this store's inbox says each transaction became (`pending`, `void`,
 * applied). A vault snapshot of a journal stream checkpoints with them
 * instead of a synthetic delta segment, and `cleo cloud verify` compares the
 * store against them instead of the head snapshot's frozen counts.
 *
 * @task T12999
 * @module cloud/journal-tallies
 */

import type { DatabaseSync } from 'node:sqlite';
import type { Checkpoint, TableDeltas, TxnRef } from '@cleocode/contracts/cloud';
import { LedgerTxn } from '@cleocode/contracts/ledger';
import { conflictIncomingOp, listConflicts } from '../store/sync/conflicts.js';
import { type InboxStatus, UNRESOLVED_INBOX_STATUSES } from '../store/sync/inbox.js';
import type { RetiredReplica } from '../store/sync/replica-registry.js';
import { heirOf } from '../store/sync/retire.js';
import { readRowMeta } from '../store/sync/row-meta.js';
import { hasTable } from '../store/sync/schema.js';
import { deltasOf } from '../store/sync/segments.js';
import { isDeviceOnlyTable } from '../store/table-classification.js';
import { cursorFromCheckpoint, type Journal } from './journal.js';
import type { TrustedSigners } from './keys.js';
import { type DeclaredTxn, nextVoidedSet, type SchemaRise, txnRefKey } from './manifest-check.js';

/** A window transaction: its ref, declared deltas and stream seq. */
export interface WindowTxn extends DeclaredTxn {
  /** The stream seq of its segment. */
  readonly seq: number;
}

/** The segments after a checkpoint, as the server declared them. */
export interface JournalWindow {
  /** Every transaction, in stream order. */
  readonly txns: readonly WindowTxn[];
  /** Each segment's seq and schemaVersion, in stream order. */
  readonly schemaVersions: readonly SchemaRise[];
  /** The last seq read (the checkpoint's coversSeq when the window is empty). */
  readonly after: number;
  /** The server's head seq. */
  readonly head: number;
}

/**
 * Read the segments after `parent` up to `upTo` (inclusive; the head when
 * omitted), verified by the journal client: each transaction's declared
 * deltas (`txnDeltas`, or a segment/v2's whole deltas as transaction 0).
 *
 * @param journal - The stream's journal client.
 * @param parent - The checkpoint the window starts after.
 * @param signers - The account's trusted signers.
 * @param upTo - The last seq to include.
 * @returns The window.
 */
export async function readJournalWindow(
  journal: Journal,
  parent: Pick<Checkpoint, 'coversSeq' | 'replicas'>,
  signers: TrustedSigners,
  upTo = Number.POSITIVE_INFINITY,
): Promise<JournalWindow> {
  const txns: WindowTxn[] = [];
  const schemaVersions: SchemaRise[] = [];
  let cursor = cursorFromCheckpoint(parent);
  let after = parent.coversSeq;
  for (;;) {
    const page = await journal.pull(cursor, signers, 200);
    for (const s of page.segments) {
      if (s.seq > upTo) return { txns, schemaVersions, after, head: page.head };
      const per = s.meta.txnDeltas ?? [{ txn: 0, deltas: s.meta.deltas }];
      for (const t of per) {
        txns.push({
          seq: s.seq,
          ref: { replicaId: s.replicaId, replicaSeq: s.replicaSeq, txn: t.txn },
          deltas: t.deltas,
        });
      }
      schemaVersions.push({ seq: s.seq, schemaVersion: s.meta.schemaVersion });
      after = s.seq;
    }
    cursor = page.cursor;
    if (page.segments.length === 0 || cursor.after >= page.head) {
      return { txns, schemaVersions, after, head: page.head };
    }
  }
}

/** A window's accounting (the v3 manifest fields) and the rows it leaves per manifest key. */
export interface JournalTallies {
  /** Per manifest key: parent rows + applied creates - applied deletes - voided. */
  readonly rows: Record<string, number>;
  /** Transactions not applied yet (the window's and the parent's still waiting). */
  readonly pending: TxnRef[];
  /** Effects of applied transactions that did not land. */
  readonly voided: DeclaredTxn[];
  /** Applied transactions whose effects all count (candidates for {@link settleShortfalls}). */
  readonly applied: DeclaredTxn[];
  /**
   * Rows an older release sent or counted of a table that never leaves its device
   * (T16694): in no `rows`, and named to the server, whose row rule expects them.
   */
  readonly pruned: Record<string, number>;
}

const OPEN: ReadonlySet<InboxStatus> = new Set(UNRESOLVED_INBOX_STATUSES);

type InboxRef = { replica_id: string; replica_seq: number; txn_idx: number };
type InboxEntry = InboxRef & { status: InboxStatus; txn_json: string };

const refOf = (r: InboxRef): TxnRef => ({
  replicaId: r.replica_id,
  replicaSeq: Number(r.replica_seq),
  txn: Number(r.txn_idx),
});

function addDeltas(rows: Record<string, number>, d: TableDeltas, sign: number): void {
  for (const [table, c] of Object.entries(d)) {
    rows[table] = (rows[table] ?? 0) + sign * (c.created - c.deleted);
  }
}

/**
 * The window's tallies as this store's inbox resolved it (§2.11 §3, §4). A
 * window transaction this store never staged (a segment past its pull, or a
 * vault delta segment) counts as applied; one staged and still open is
 * pending; a `void` one is voided whole. The parent's pending refs stay
 * pending until the inbox resolves them.
 *
 * @param db - The store (read only), or null for none (every transaction applied).
 * @param stream - The stream id.
 * @param parent - The checkpoint the window starts after.
 * @param window - The window ({@link readJournalWindow}).
 * @returns The tallies.
 */
export function journalTallies(
  db: DatabaseSync | null,
  stream: string,
  parent: Pick<Checkpoint, 'coversSeq' | 'manifest'>,
  window: Pick<JournalWindow, 'txns'>,
): JournalTallies {
  const inbox = db !== null && hasTable(db, '_sync_inbox');
  const entries = new Map<string, InboxEntry>();
  if (inbox) {
    const rows = db
      .prepare(
        'SELECT replica_id, replica_seq, txn_idx, status, txn_json FROM _sync_inbox WHERE stream = ? AND seq > ?',
      )
      .all(stream, parent.coversSeq) as InboxEntry[];
    for (const r of rows) entries.set(txnRefKey(refOf(r)), r);
  }
  const rows: Record<string, number> = {};
  for (const [table, e] of Object.entries(parent.manifest.tables)) rows[table] = e.rows;
  const pending: TxnRef[] = [];
  const voided: DeclaredTxn[] = [];
  const applied: DeclaredTxn[] = [];
  const settle = (ref: TxnRef, deltas: TableDeltas, status: InboxStatus | undefined): void => {
    if (status !== undefined && OPEN.has(status)) {
      pending.push(ref);
      return;
    }
    addDeltas(rows, deltas, 1);
    if (status === 'void') {
      addDeltas(rows, deltas, -1);
      voided.push({ ref, deltas });
    } else {
      applied.push({ ref, deltas });
    }
  };
  for (const t of window.txns) settle(t.ref, t.deltas, entries.get(txnRefKey(t.ref))?.status);
  const find = inbox
    ? db.prepare(
        'SELECT replica_id, replica_seq, txn_idx, status, txn_json FROM _sync_inbox WHERE stream = ? AND replica_id = ? AND replica_seq = ? AND txn_idx = ?',
      )
    : null;
  for (const ref of parent.manifest.pending ?? []) {
    const e = find?.get(stream, ref.replicaId, ref.replicaSeq, ref.txn) as InboxEntry | undefined;
    // Not staged here: still pending, as the parent said.
    if (e === undefined) pending.push(ref);
    else settle(ref, deltasOf(LedgerTxn.parse(JSON.parse(e.txn_json)).ops), e.status);
  }
  const pruned: Record<string, number> = {};
  for (const [table, n] of Object.entries(rows)) {
    if (!isDeviceOnlyTable(table)) continue;
    delete rows[table];
    if (n > 0) pruned[table] = n;
  }
  return { rows, pending, voided, applied, pruned };
}

/** An insert a guard or constraint of this store refused, and what became of it (T16727). */
export interface RefusedInsert {
  /** The transaction that declared it. */
  readonly ref: TxnRef;
  readonly table: string;
  readonly uid: string;
  /** The stream seq of its segment. */
  readonly seq: number;
  /** Whether its conflict is settled: retried, or only acknowledged. */
  readonly settled: boolean;
  /**
   * `here`: the row holds a value of this insert, so `cleo cloud conflicts
   * retry` restored it. `deleted`: it was restored and deleted since. `none`:
   * never landed (still refused, or only acknowledged), or the row is another's.
   */
  readonly row: 'here' | 'deleted' | 'none';
}

/**
 * The inserts of `stream` this store refused. The same conflict kind also
 * records updates, deletes and re-keys; they declare no row and are left out.
 *
 * @param db - The store (read only).
 * @param stream - The stream id.
 * @returns One entry per refused insert whose transaction is still in the inbox.
 */
export function refusedInserts(db: DatabaseSync, stream: string): RefusedInsert[] {
  if (!hasTable(db, '_sync_conflict') || !hasTable(db, '_sync_inbox')) return [];
  const find = db.prepare(
    'SELECT replica_id, replica_seq, txn_idx FROM _sync_inbox WHERE stream = ? AND seq = ? AND txn_idx = ?',
  );
  // Oldest first: an insert refused twice counts as its newest conflict says.
  const out = new Map<string, RefusedInsert>();
  for (const c of listConflicts(db, { stream })) {
    // Below 0: a row a reconcile lets wait (T16721), no transaction of the stream.
    if (c.seq < 0 || c.kind !== 'guard' || c.resolution !== 'op-voided') continue;
    const at = find.get(stream, c.seq, c.txnIdx) as InboxRef | undefined;
    if (at === undefined || conflictIncomingOp(db, c).op?.o !== 'I') continue;
    const { table, uid, seq } = c;
    const ref = refOf(at);
    out.set(JSON.stringify([txnRefKey(ref), table, uid]), {
      ref,
      table,
      uid,
      seq,
      settled: c.resolvedAt !== null,
      row: rowOfInsert(db, table, uid, c.opHlc),
    });
  }
  return [...out.values()];
}

/** What became of the row an insert at `hlc` would have made. */
function rowOfInsert(
  db: DatabaseSync,
  table: string,
  uid: string,
  hlc: string,
): RefusedInsert['row'] {
  const meta = readRowMeta(db, table, uid);
  if (meta === undefined || !hasTable(db, table)) return 'none';
  if (meta.deleted === 1) return 'deleted';
  if (db.prepare(`SELECT 1 FROM main."${table}" WHERE uid = ?`).get(uid) === undefined) {
    return 'none';
  }
  const older = meta.fhlc ? Object.values(JSON.parse(meta.fhlc) as Record<string, string>) : [];
  return meta.hlc === hlc || older.includes(hlc) ? 'here' : 'none';
}

/**
 * Which replica ids are this store: its present one and those it had before.
 * A retirement on the stream says so, and the device registry for an id that a
 * new enrolment or `cleo project link --rebind` replaced, which announces none.
 * A store that a cloud restore put here, and the original of a copy, are not it.
 *
 * @param db - The store (read only).
 * @param stream - The stream id.
 * @param replicaId - The store's present replica id.
 * @param retired - What the device registry retired at this store's path.
 * @returns Whether an id is this store's.
 */
export function ownReplicaIds(
  db: DatabaseSync,
  stream: string,
  replicaId: string,
  retired: readonly Pick<RetiredReplica, 'replicaId' | 'successor' | 'reason'>[],
): (id: string) => boolean {
  const own = new Set([replicaId]);
  const isOwn = (id: string): boolean => own.has(id) || own.has(heirOf(db, stream, id));
  const replaced = retired.filter((r) => r.reason === 'device-reenrolled');
  for (let known = 0; known < own.size; ) {
    known = own.size;
    for (const r of replaced) if (isOwn(r.successor)) own.add(r.replicaId);
  }
  return isOwn;
}

/** What one checkpoint of a lineage voided and revived, and the segments it added (T16727). */
export interface CheckpointVoids {
  /** Its parent's `coversSeq`, or null when the parent is not listed. */
  readonly after: number | null;
  readonly upTo: number;
  /** Whether it may name a loss on another transaction than the refused one. */
  readonly byCount: boolean;
  readonly voided: readonly DeclaredTxn[];
  readonly revived: readonly DeclaredTxn[];
}

/** What earlier checkpoints of a lineage voided and revived (T16727). */
export interface VoidedLineage {
  /** Effects still voided: a checkpoint may revive only these (§2.11 §4). */
  readonly voided: readonly DeclaredTxn[];
  /** Each listed checkpoint, oldest first. */
  readonly line: readonly CheckpointVoids[];
}

/**
 * Follow a checkpoint's parents as far as `checkpoints` goes. The server lists
 * the newest ones only, so an older void can be missing; every entry returned
 * is still voided there.
 *
 * @param head - The checkpoint to start from (included).
 * @param checkpoints - The stream's verified checkpoints.
 * @param byCount - Whether this store made a checkpoint with v2026.12.31 or
 *   older, which named a loss by count, on the first transactions of the window.
 * @returns The voided effects left, and what each checkpoint named.
 */
export function voidedLineage(
  head: Checkpoint,
  checkpoints: readonly Checkpoint[],
  byCount: (c: Checkpoint) => boolean,
): VoidedLineage {
  const byId = new Map(checkpoints.map((c) => [c.checkpointId, c]));
  const line: CheckpointVoids[] = [];
  let voided: DeclaredTxn[] = [];
  const chain: Checkpoint[] = [];
  for (
    let c: Checkpoint | undefined = head;
    c !== undefined;
    c = c.parentCheckpointId === null ? undefined : byId.get(c.parentCheckpointId)
  ) {
    byId.delete(c.checkpointId);
    chain.unshift(c);
  }
  for (const [i, c] of chain.entries()) {
    const names = { voided: c.manifest.voided ?? [], revived: c.manifest.revived ?? [] };
    voided = nextVoidedSet(voided, names.voided, names.revived);
    line.push({
      ...names,
      after: chain[i - 1]?.coversSeq ?? (c.parentCheckpointId === null ? 0 : null),
      upTo: c.coversSeq,
      byCount: byCount(c),
    });
  }
  return { voided, line };
}

/**
 * How many rows of `table` each still voided transaction may get back: what a
 * retry restored since the checkpoint that voided it, less what was revived.
 * A checkpoint that lacked fewer rows than were refused had the others back
 * already; no clock is asked.
 */
function revivable(
  table: string,
  refused: readonly RefusedInsert[],
  line: readonly CheckpointVoids[],
): (ref: TxnRef) => { left: number } {
  const created = (list: readonly DeclaredTxn[]) =>
    list.flatMap((t) => {
      const n = t.deltas[table]?.created ?? 0;
      return n > 0 ? [[txnRefKey(t.ref), n] as const] : [];
    });
  const voidedIn = new Map(line.flatMap((c, i) => created(c.voided).map(([ref]) => [ref, i])));
  const inserts = refused
    .filter((r) => r.table === table)
    .map((r) => {
      const ref = txnRefKey(r.ref);
      const at =
        voidedIn.get(ref) ??
        line.findIndex((c) => c.after !== null && r.seq > c.after && r.seq <= c.upTo);
      return { ...r, ref, at };
    });
  // Such a checkpoint tells only how many inserts it lacked, not which.
  const counted = new Set(
    line.flatMap((c, i) => {
      if (!c.byCount) return [];
      const named = new Map(created(c.voided));
      const own = Map.groupBy(
        inserts.filter((r) => r.at === i),
        (r) => r.ref,
      );
      return [...own].some(([ref, list]) => list.length > (named.get(ref) ?? 0)) ? [i] : [];
    }),
  );
  const keyOf = (ref: string, at = voidedIn.get(ref)): string =>
    at !== undefined && counted.has(at) ? `#${at}` : ref;
  const sumOf = (key: string, list: ReadonlyArray<readonly [string, number]>): number =>
    list.reduce((sum, [ref, n]) => (keyOf(ref) === key ? sum + n : sum), 0);
  const voided = line.flatMap((c) => created(c.voided));
  const revived = line.flatMap((c) => created(c.revived));
  const counts = new Map<string, { left: number }>();
  return (ref) => {
    const key = keyOf(txnRefKey(ref));
    let count = counts.get(key);
    if (count === undefined) {
      const mine = inserts.filter((r) => keyOf(r.ref, r.at) === key);
      const rows = (row: RefusedInsert['row']) =>
        mine.filter((r) => r.settled && r.row === row).length;
      const before = Math.max(0, mine.length - sumOf(key, voided));
      const since = rows('here') + rows('deleted') - before - sumOf(key, revived);
      count = { left: Math.min(rows('here'), since) };
      counts.set(key, count);
    }
    return count;
  };
}

/**
 * Explain the difference between the store's rows and the tallies as voided
 * effects of applied transactions: fewer rows than tallied voids declared
 * creates, more rows voids declared deletes, never beyond a transaction's
 * declared counts (§2.11 §4). Rows more that a retry restored revive the
 * creates of their own transaction that an earlier checkpoint voided (T16727).
 * What nothing explains is returned unexplained, and the checkpoint must not be
 * written.
 *
 * shortcut: a refused insert names its transaction; any other partial void has
 * no per-op tally, so it is attributed by count to the window's applied
 * transactions in order; the server rule (counts within each declared
 * transaction) still holds. Upgrade when the replay records per-op outcomes.
 *
 * @param tallies - The window's tallies.
 * @param local - The store's rows per manifest key.
 * @param keys - The keys to settle (the journal's tables).
 * @param back - What may come back: {@link voidedLineage} and {@link refusedInserts}.
 * @returns The tallies with the extra voids, the revived creates, and the keys left unexplained.
 */
export function settleShortfalls(
  tallies: JournalTallies,
  local: Readonly<Record<string, number>>,
  keys: readonly string[],
  back?: VoidedLineage & { readonly refused: readonly RefusedInsert[] },
): { tallies: JournalTallies; revived: DeclaredTxn[]; unexplained: string[] } {
  const rows = { ...tallies.rows };
  const extra = new Map<string, DeclaredTxn>();
  const revived = new Map<string, DeclaredTxn>();
  const unexplained: string[] = [];
  for (const table of keys) {
    let diff = (local[table] ?? 0) - (rows[table] ?? 0);
    const mayRevive = back && revivable(table, back.refused, back.line);
    for (const v of back?.voided ?? []) {
      const count = mayRevive?.(v.ref) ?? { left: 0 };
      const created = Math.min(v.deltas[table]?.created ?? 0, diff, count.left);
      if (created <= 0) continue;
      const k = txnRefKey(v.ref);
      const deltas = { ...revived.get(k)?.deltas, [table]: { created, deleted: 0 } };
      revived.set(k, { ref: v.ref, deltas });
      diff -= created;
      count.left -= created;
      rows[table] = (rows[table] ?? 0) + created;
    }
    const kind = diff < 0 ? 'created' : 'deleted';
    const take = (t: DeclaredTxn, most: number): void => {
      const k = txnRefKey(t.ref);
      const v = extra.get(k) ?? { ref: t.ref, deltas: {} };
      const was = v.deltas[table] ?? { created: 0, deleted: 0 };
      const n = Math.min((t.deltas[table]?.[kind] ?? 0) - was[kind], Math.abs(diff), most);
      if (n <= 0) return;
      extra.set(k, {
        ref: t.ref,
        deltas: { ...v.deltas, [table]: { ...was, [kind]: was[kind] + n } },
      });
      diff += diff < 0 ? n : -n;
      rows[table] = (rows[table] ?? 0) + (kind === 'created' ? -n : n);
    };
    if (diff < 0) {
      // The transactions whose inserts were refused first, so that a retry finds them.
      const absent = (back?.refused ?? []).filter((r) => r.table === table && r.row === 'none');
      for (const t of tallies.applied) {
        const k = txnRefKey(t.ref);
        take(t, absent.filter((r) => txnRefKey(r.ref) === k).length);
      }
    }
    for (const t of tallies.applied) take(t, Number.POSITIVE_INFINITY);
    if (diff !== 0) unexplained.push(table);
  }
  return {
    tallies: { ...tallies, rows, voided: [...tallies.voided, ...extra.values()] },
    revived: [...revived.values()],
    unexplained,
  };
}
