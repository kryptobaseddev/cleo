/**
 * What an apply received, captured, and no seal consumed before an older CLEO
 * replaced the replica (T16418).
 *
 * The sealer tells a received value from an own one by the apply's intents.
 * An older CLEO marked such captures `inherited`, and its next seal deleted
 * their frame with the intents. Sealed now, a received value would go out as
 * this store's own, with a new clock. Dropped unread, an own value a trigger
 * wrote inside that apply would be lost.
 *
 * So each value is looked up in what the stream sent: the inbox of this store
 * and of the merged state, and the merged row. What is found there is dropped.
 * Any other is undecided: the merged value stands, and the undecided one is
 * kept as an open conflict.
 *
 * @task T16418
 * @module store/sync/received
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp, LedgerWireValue } from '@cleocode/contracts/ledger';
import { UID_COLUMN } from '../row-identity-registry.js';
import { transformColumnValue } from '../schema/schema-utils.js';
import { uidOfKey } from './apply/refs.js';
import { createApplyWriteApi } from './apply/write-api.js';
import { SYNC_TRIGGER_DERIVED_COLUMNS } from './apply-intent.js';
import { type CaptureTableDef, captureTableDef, SECRET_MARKER } from './capture.js';
import { recordConflicts } from './conflicts.js';
import { touchedRowKey } from './reconcile.js';
import { keyValues, keyWhere } from './repair.js';
import { fieldHlcsOf, readRowMetaFull } from './row-meta.js';
import { hasTable } from './schema.js';
import { canonicalJson, decodeEnc } from './sealer-values.js';

/** A captured change the stream does not explain. */
export interface UndecidedChange {
  readonly table: string;
  readonly uid: string;
  /** Its columns with this store's values, references as uids; a secret has none. Empty for a delete. */
  readonly values: ReadonlyMap<string, LedgerWireValue | undefined>;
}

/** What {@link readOrphanedReceived} found. */
export interface OrphanedReceived {
  /** Captures to consume, and what each adds to its table's row count. */
  readonly consumed: ReadonlyArray<{
    readonly seq: number;
    readonly tbl: string;
    readonly rows: number;
  }>;
  /** Keyed by {@link touchedRowKey}. */
  readonly undecided: ReadonlyMap<string, UndecidedChange>;
}

type OrphanedCapture = {
  readonly seq: number;
  readonly tbl: string;
  readonly op: 'I' | 'U' | 'D';
  readonly rk: string;
  readonly uid: string | null;
  readonly img: string;
};

/** What the stream sent of one row. */
interface Sent {
  readonly fields: Map<string, Array<{ readonly value: string; readonly hlc: string }>>;
  deleted: boolean;
}

/**
 * Read the inherited apply captures whose frame is gone, and decide each value
 * (module docs). A value the row still holds must come from the change its
 * field clock names: the same value sent earlier does not explain it. A re-key
 * is left to the sealer. What names no row this store ever knew says nothing and
 * goes with the reconcile. Read-only.
 *
 * @param db - The rebound store.
 * @param merged - The merged state.
 * @param scope - The store's scope.
 * @returns What to consume and what stays undecided.
 */
export function readOrphanedReceived(
  db: DatabaseSync,
  merged: DatabaseSync,
  scope: TableScope,
): OrphanedReceived {
  const consumed: Array<{ seq: number; tbl: string; rows: number }> = [];
  const undecided = new Map<string, UndecidedChange>();
  if (!hasTable(db, '_sync_capture') || !hasTable(db, '_sync_frame'))
    return { consumed, undecided };
  const captures = db
    .prepare(
      `SELECT seq, tbl, op, rk, uid, img FROM _sync_capture c
        WHERE state = 'inherited' AND kind = 'apply' AND op <> 'K'
          AND NOT EXISTS (SELECT 1 FROM _sync_frame f WHERE f.frame = c.frame)
        ORDER BY seq`,
    )
    .all() as OrphanedCapture[];
  if (captures.length === 0) return { consumed, undecided };

  const found: Array<{ c: OrphanedCapture; def: CaptureTableDef; uid: string }> = [];
  for (const c of captures) {
    const def = captureTableDef(db, scope, c.tbl);
    if (!def?.identity.includes(UID_COLUMN)) continue;
    const uid =
      c.uid ??
      (
        db
          .prepare(`SELECT x.${UID_COLUMN} AS uid FROM "${def.table}" x WHERE ${keyWhere(def)}`)
          .get(...keyValues(c.rk)) as { uid: string | null } | undefined
      )?.uid;
    if (uid) found.push({ c, def, uid });
  }
  const sent = sentOf([db, merged], new Set(found.map((f) => touchedRowKey(f.c.tbl, f.uid))));
  const here = createApplyWriteApi(db, scope, null, () => undefined);
  const there = createApplyWriteApi(merged, scope, null, () => undefined);

  for (const { c, def, uid } of found) {
    const key = touchedRowKey(c.tbl, uid);
    consumed.push({ seq: c.seq, tbl: c.tbl, rows: Number(c.op === 'I') - Number(c.op === 'D') });
    const theirs = readRowMetaFull(merged, c.tbl, uid);
    // A row the stream never knew is sent whole by the reconcile, as it stands.
    if (!theirs) continue;
    const s = sent.get(key);
    const mine = here.readRow(c.tbl, uid);
    if (c.op === 'D') {
      const known = s?.deleted || theirs.deleted || mine !== null;
      if (!known && !undecided.has(key))
        undecided.set(key, { table: c.tbl, uid, values: new Map() });
      continue;
    }
    const meta = readRowMetaFull(db, c.tbl, uid);
    const clocks = meta && !meta.deleted ? fieldHlcsOf(def, meta) : {};
    const image = JSON.parse(c.img) as Record<string, unknown>;
    const merge = there.readRow(c.tbl, uid);
    for (const col of Object.keys(image)) {
      if (def.identity.includes(col) || !def.columns.includes(col)) continue;
      if (SYNC_TRIGGER_DERIVED_COLUMNS.get(c.tbl)?.has(col)) continue;
      const ref = def.refs.get(col);
      const text = (v: LedgerWireValue): string =>
        canonicalJson(transformColumnValue(c.tbl, col, v));
      /** A stored value as the stream writes it: a reference by its row's uid. */
      const wire = (store: DatabaseSync, v: LedgerWireValue): LedgerWireValue =>
        ref && v !== null ? (uidOfKey(store, ref, v) ?? v) : v;
      const value = def.secret.has(col) ? undefined : capturedValue(c, image[col]);
      const ops = s?.fields.get(col) ?? [];
      let known: boolean;
      if (value === undefined) known = ops.length > 0;
      else {
        const stands = mine !== null && text(wire(db, mine[col] ?? null)) === text(value);
        known =
          (merge !== null && text(wire(merged, merge[col] ?? null)) === text(value)) ||
          ops.some((o) => o.value === text(value) && (!stands || o.hlc === clocks[col]));
      }
      if (known) continue;
      const values = new Map(undecided.get(key)?.values).set(col, value);
      undecided.set(key, { table: c.tbl, uid, values });
    }
  }
  return { consumed, undecided };
}

/**
 * Consume what {@link readOrphanedReceived} read, and record each undecided
 * change as an open conflict with its value. In the caller's apply frame.
 *
 * @param db - The store.
 * @param merged - The merged state.
 * @param read - What was read.
 * @param o - The stream, and the time.
 */
export function settleOrphanedReceived(
  db: DatabaseSync,
  merged: DatabaseSync,
  read: OrphanedReceived,
  o: { readonly stream: string; readonly nowIso: string },
): void {
  const drop = db.prepare("DELETE FROM _sync_capture WHERE seq = ? AND state = 'inherited'");
  const count = hasTable(db, '_sync_ledger')
    ? db.prepare('UPDATE _sync_ledger SET live = live + ? WHERE tbl = ?')
    : null;
  for (const c of read.consumed) {
    if (Number(drop.run(c.seq).changes) > 0 && c.rows !== 0) count?.run(c.rows, c.tbl);
  }
  let opIdx = 0;
  for (const { table, uid, values } of read.undecided.values()) {
    const theirs = readRowMetaFull(merged, table, uid);
    if (!theirs) continue;
    const known = [...values].filter((e): e is [string, LedgerWireValue] => e[1] !== undefined);
    const localHlc = readRowMetaFull(db, table, uid)?.hlc;
    recordConflicts(
      db,
      // No transaction of the stream carries it: segments count from 1.
      { stream: o.stream, seq: 0, txnIdx: 0, opIdx: opIdx++ },
      [
        {
          kind: values.size === 0 ? 'edit-vs-delete' : 'field',
          table,
          uid,
          columns: [...values.keys()],
          resolution: 'incoming-applied',
          opHlc: theirs.hlc,
          ...(localHlc ? { localHlc } : {}),
        },
      ],
      theirs.origin,
      o.nowIso,
      Object.fromEntries(known),
    );
  }
}

/** The value a capture holds for a column after its write, or undefined for a secret. */
function capturedValue(c: OrphanedCapture, raw: unknown): LedgerWireValue | undefined {
  const after: unknown = c.op === 'U' && Array.isArray(raw) ? raw[1] : raw;
  // A reference: its local key, and the uid of the row it named.
  if (Array.isArray(after)) {
    return typeof after[1] === 'string' ? after[1] : decodeEnc(String(after[0]));
  }
  return typeof after === 'string' && after !== SECRET_MARKER ? decodeEnc(after) : undefined;
}

/** What the transactions in the stores' inboxes carry of the rows `wanted` names. */
function sentOf(stores: readonly DatabaseSync[], wanted: ReadonlySet<string>): Map<string, Sent> {
  const out = new Map<string, Sent>();
  for (const store of stores) {
    if (!hasTable(store, '_sync_inbox')) continue;
    const rows = store
      .prepare('SELECT txn_json AS body FROM _sync_inbox WHERE json_valid(txn_json)')
      .iterate();
    for (const { body } of rows as Iterable<{ body: string }>) {
      const { ops } = JSON.parse(body) as { ops?: readonly LedgerOp[] };
      for (const op of ops ?? []) {
        const key = touchedRowKey(op.t, op.u);
        if (!wanted.has(key)) continue;
        const s = out.get(key) ?? { fields: new Map(), deleted: false };
        out.set(key, s);
        if (op.o === 'D') s.deleted = true;
        for (const [col, v] of Object.entries(op.a ?? {})) {
          const value = canonicalJson(transformColumnValue(op.t, col, v as LedgerWireValue));
          s.fields.set(col, [...(s.fields.get(col) ?? []), { value, hlc: op.fh?.[col] ?? op.h }]);
        }
      }
    }
  }
  return out;
}
