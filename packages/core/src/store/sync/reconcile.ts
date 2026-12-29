/**
 * The rebind reconcile (journal spec §1.5 N7; T12763, T13278).
 *
 * After a rebind, what the old replica changed and the stream never saw is
 * `inherited` (`inherit.ts`): live captures, sealed transactions, and the
 * transactions of segments it never pushed. The new replica re-emits those
 * fields, deciding each one by the three-way rule
 * ({@link decideReconcileField}):
 *
 * 1. changed by an inherited capture or an inherited sealed-but-unpushed op:
 *    emit it at `tick(at_ms)` of that change, under the new replica;
 * 2. untouched, and the local field HLC is below the merged one: adopt the
 *    merged value locally, emitting nothing;
 * 3. otherwise (a local HLC at or above the merged one that no inherited
 *    change explains): emit it with that HLC unchanged.
 *
 * These are `repair` transactions with `via: 'rebind'`, and they break the
 * per-replica monotonic-HLC promise on purpose (§1.3, K10).
 *
 * {@link reconcileInPlace} is the reconcile of a rebind of the SAME file
 * after a pull to head (the undo-budget rebind, D5): the store itself is the
 * merged state, since the pull applied the stream and rebased the old
 * replica's unsequenced writes over it. Every field no inherited change
 * touched therefore already equals the merged value (rule 2 has nothing left
 * to adopt and rule 3 nothing to explain), and every touched field is rule 1.
 * It writes the touched rows as the captures of one `rebind` frame, read
 * from the live rows (the current value, which is what every replica must
 * converge on, whichever side the rebase let win), at the time of the last
 * inherited change of each row; the sealer seals the frame as one `repair`
 * transaction, `via: 'rebind'`, ticking each op at its row's time. A copy's
 * reconcile against a restored checkpoint (rules 2 and 3 over a scratch
 * store) is a separate pass.
 *
 * @task T12763
 * @task T13278
 * @module store/sync/reconcile
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { LedgerOp } from '@cleocode/contracts/ledger';
import { BIRTH_FP_COLUMN, UID_COLUMN } from '../row-identity-registry.js';
import { type CaptureTableDef, captureTableDef, repairImageSql } from './capture.js';
import { parseHlc } from './hlc.js';
import { forgetUnjournaledOrphan, keyValues, keyWhere } from './repair.js';
import { readRowMetaFull } from './row-meta.js';
import { hasTable } from './schema.js';
import { canonicalJson } from './sealer-values.js';
import { undoEnabled } from './sequencing.js';

/** A row an unsent `rebind` transaction of an older CLEO could change wrongly ({@link unsentRebindRows}). */
export interface UnsentRebindRow {
  readonly table: string;
  readonly uid: string;
  /** The fields dated at the rebind, or `*` for a delete. */
  readonly columns: readonly string[];
}

/**
 * The rows whose changes an older CLEO sent again in one `rebind` transaction
 * that is sealed and not pushed yet (T16418). It dated each field at the
 * rebind, without the old value, the kind or the actor, so on another device
 * it can beat a newer edit, or lose a reopen. Values pinned to the clock they
 * were written with, and inserts of rows nobody else has, are not listed.
 * Read-only.
 *
 * @param db - The store.
 * @returns The rows, in table and uid order.
 * @task T16418
 */
export function unsentRebindRows(db: DatabaseSync): readonly UnsentRebindRow[] {
  if (!hasTable(db, '_sync_txn')) return [];
  const packed =
    hasTable(db, '_sync_segment_txn') && hasTable(db, '_sync_segment')
      ? ` OR EXISTS (SELECT 1 FROM _sync_segment_txn m JOIN _sync_segment s
            ON s.stream = m.stream AND s.replica_id = m.replica_id AND s.replica_seq = m.replica_seq
           WHERE m.txn = t.txn AND s.state = 'sealed')`
      : '';
  const rows = new Map<string, UnsentRebindRow>();
  for (const { body, replica } of db
    .prepare(
      `SELECT o.body, t.replica FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
        WHERE t.via = 'rebind' AND t.kind <> 'retire' AND o.o IN ('U', 'D') AND (t.state = 'sealed'${packed})
        ORDER BY o.tbl, o.uid`,
    )
    .iterate() as Iterable<{ body: string; replica: string }>) {
    const op = JSON.parse(body) as LedgerOp;
    const here = (hlc: string): boolean => parseHlc(hlc).replica === replica;
    const columns =
      op.o === 'D'
        ? here(op.h)
          ? ['*']
          : []
        : Object.keys(op.a ?? {}).filter((c) => here(op.fh?.[c] ?? op.h));
    if (columns.length === 0) continue;
    const key = rowKey(op.t, op.u);
    const known = rows.get(key)?.columns ?? [];
    rows.set(key, { table: op.t, uid: op.u, columns: [...new Set([...known, ...columns])] });
  }
  return [...rows.values()];
}

/** What the three-way rule does with one differing field (§1.5 N7). */
export type ReconcileRule = 'emit-tick' | 'adopt-merged' | 'emit-pinned';

/** The facts the three-way rule decides one field by. */
export interface ReconcileField {
  /** An inherited capture, or an inherited sealed-but-unpushed op, changed the field. */
  readonly touchedByInherited: boolean;
  /** The field's HLC in this store's row meta, or null when the store has no meta for it. */
  readonly localHlc: string | null;
  /** The field's HLC in the merged state (checkpoint plus stream to head). */
  readonly mergedHlc: string;
}

/**
 * The three-way rule for one field that differs from the merged state.
 * Pure.
 *
 * @param f - Whether an inherited change touched it, and both HLCs.
 * @returns `emit-tick` (rule 1), `adopt-merged` (rule 2) or `emit-pinned` (rule 3).
 */
export function decideReconcileField(f: ReconcileField): ReconcileRule {
  if (f.touchedByInherited) return 'emit-tick';
  if (f.localHlc === null || f.localHlc < f.mergedHlc) return 'adopt-merged';
  return 'emit-pinned';
}

/** One row an inherited change touched, under its current uid. */
export interface TouchedRow {
  readonly tbl: string;
  uid: string;
  /** The stream never saw the row: an inherited change inserted it. */
  inserted: boolean;
  /** A sealed transaction inserted it, whose segment may still land on the stream (T15709). */
  sealedInsert: boolean;
  /** An inherited change deleted it. */
  deleted: boolean;
  /** Columns an inherited U changed. */
  readonly cols: Set<string>;
  /** The capture of an inherited, never-sealed delete: its local key and full image (T15089). */
  deletion?: { readonly rk: string; readonly img: string };
  /** The time of its last inherited change (ms). */
  atMs: number;
}

/** A re-key the stream never saw, re-emitted ahead of the row changes. */
export interface Rekey {
  readonly tbl: string;
  readonly rk: string;
  readonly oldUid: string;
  readonly img: string;
  readonly atMs: number;
}

/** What {@link reconcileInPlace} did. */
export interface ReconcileReport {
  /** The `rebind` frame the re-emitted rows were captured in, or null when nothing was touched. */
  readonly frame: string | null;
  /** Rows re-emitted as I, U and D, and re-keys re-emitted. */
  readonly inserts: number;
  readonly updates: number;
  readonly deletes: number;
  readonly rekeys: number;
  /** Inherited captures consumed. */
  readonly captures: number;
  /** Inherited transactions whose ops were read. */
  readonly txns: number;
}

const q = (id: string): string => `"${id.replaceAll('"', '""')}"`;
const rowKey = (tbl: string, uid: string): string => `${tbl}\u0000${uid}`;

/** An `enc()` text of a string or null, as a capture image carries it. */
const encText = (v: string | null | undefined): string =>
  v == null ? 'NULL' : `'${v.replaceAll("'", "''")}'`;

/** The physical ms of an op's HLC; 0 when unparseable. */
function physMs(hlc: string): number {
  try {
    return parseHlc(hlc).phys;
  } catch {
    return 0;
  }
}

/**
 * Re-emit what the previous replica changed and the stream never saw, as the
 * captures of one `rebind` frame, in the caller's (rebind) transaction
 * (module docs). Afterwards:
 * - the inherited captures are consumed (deleted): their changes now travel
 *   in the frame;
 * - the ledger forgets the row-count effect of the previous replica's
 *   inherited sealed transactions, which the frame's I and D ops count again
 *   when they seal;
 * - while undo is on, each capture gets its undo row (a reconcile repair
 *   keeps its undo until its echo, D1).
 *
 * @param db - The store, inside the rebind transaction.
 * @param o - Scope and the previous (retired) replica.
 * @returns What was re-emitted.
 */
export function reconcileInPlace(
  db: DatabaseSync,
  o: { readonly scope: TableScope; readonly previousReplica: string },
): ReconcileReport {
  // @sync-invariant none:local-only programming-error guard: the reconcile commits with its rebind
  if (!db.isTransaction) throw new Error('reconcileInPlace must run inside the rebind transaction');
  return emitRebindFrame(db, o.scope, gatherInherited(db, o.scope, o.previousReplica), []);
}

/** What the previous replica changed and the stream never saw ({@link gatherInherited}). */
export interface InheritedChanges {
  /** Touched rows, keyed by {@link touchedRowKey}. */
  readonly rows: ReadonlyMap<string, TouchedRow>;
  readonly rekeys: readonly Rekey[];
  /** Row-count effect of the inherited sealed transactions, per table. */
  readonly ledger: ReadonlyMap<string, number>;
  /** Inherited captures read. */
  readonly captures: number;
  /** Inherited transactions whose ops were read. */
  readonly txns: number;
}

/** The key of a touched row in {@link InheritedChanges.rows}. */
export const touchedRowKey = (tbl: string, uid: string): string => rowKey(tbl, uid);

/**
 * Read what the previous replica changed and the stream never saw (rule 1
 * of §1.5 N7): its inherited sealed transactions, in commit order, then the
 * inherited captures, in capture order. Read-only.
 *
 * @param db - The store.
 * @param scope - The store's scope.
 * @param previousReplica - The retired replica whose inherited transactions
 *   count, or null for every replica's (a store rebound more than once
 *   before it reconciled).
 * @returns The touched rows, the re-keys and the inherited row counts.
 */
export function gatherInherited(
  db: DatabaseSync,
  scope: TableScope,
  previousReplica: string | null,
): InheritedChanges {
  const o = { scope, previousReplica };
  const defs = new Map<string, CaptureTableDef | null>();
  const defOf = (t: string): CaptureTableDef | null => {
    if (!defs.has(t)) defs.set(t, captureTableDef(db, o.scope, t) ?? null);
    return defs.get(t) ?? null;
  };
  const rows = new Map<string, TouchedRow>();
  const rekeys: Rekey[] = [];
  const ledger = new Map<string, number>();
  const alias = new Map<string, string>();
  const current = (tbl: string, uid: string): string => alias.get(rowKey(tbl, uid)) ?? uid;
  const touch = (tbl: string, uid: string, atMs: number): TouchedRow => {
    const key = rowKey(tbl, current(tbl, uid));
    let r = rows.get(key);
    if (!r) {
      r = {
        tbl,
        uid: current(tbl, uid),
        inserted: false,
        sealedInsert: false,
        deleted: false,
        cols: new Set(),
        atMs,
      };
      rows.set(key, r);
    }
    r.atMs = Math.max(r.atMs, atMs);
    return r;
  };
  const rekey = (tbl: string, oldUid: string, newUid: string): void => {
    const was = rows.get(rowKey(tbl, oldUid));
    alias.set(rowKey(tbl, oldUid), newUid);
    if (was) {
      rows.delete(rowKey(tbl, oldUid));
      was.uid = newUid;
      rows.set(rowKey(tbl, newUid), was);
    }
  };
  const uidByRk = (def: CaptureTableDef, rk: string): string | null => {
    if (!def.identity.includes(UID_COLUMN)) return null;
    const r = db
      .prepare(`SELECT x.${q(UID_COLUMN)} AS uid FROM ${q(def.table)} x WHERE ${keyWhere(def)}`)
      .get(...keyValues(rk)) as { uid: string | null } | undefined;
    return r?.uid ?? null;
  };

  // 1. Inherited sealed transactions of the previous replica, in commit
  //    order: what they changed, and the row counts they already moved.
  let txns = 0;
  if (hasTable(db, '_sync_txn')) {
    // A transaction a pushed segment carries is on the stream already: its
    // echo lands as history, so re-emitting it would only re-stamp its fields
    // at a new HLC (T15148: the apply inherits a retired replica's pushed txns).
    const unpushed =
      hasTable(db, '_sync_segment_txn') && hasTable(db, '_sync_segment')
        ? ` AND NOT EXISTS (SELECT 1 FROM _sync_segment_txn m JOIN _sync_segment s
           ON s.stream = m.stream AND s.replica_id = m.replica_id AND s.replica_seq = m.replica_seq
          WHERE m.txn = _sync_txn.txn AND s.state = 'pushed')`
        : '';
    const txnRows = (
      o.previousReplica === null
        ? db
            .prepare(
              `SELECT txn FROM _sync_txn WHERE state = 'inherited' AND kind != 'retire'${unpushed} ORDER BY local_seq`,
            )
            .all()
        : db
            .prepare(
              `SELECT txn FROM _sync_txn WHERE state = 'inherited' AND replica = ?${unpushed} ORDER BY local_seq`,
            )
            .all(o.previousReplica)
    ) as Array<{ txn: string }>;
    const ops = db.prepare('SELECT body FROM _sync_op WHERE txn = ? ORDER BY idx');
    for (const t of txnRows) {
      txns += 1;
      for (const raw of ops.all(t.txn) as Array<{ body: string }>) {
        const op = LedgerOp.parse(JSON.parse(raw.body));
        const at = physMs(op.h);
        if (op.o === 'K') {
          const nu = op.nu ?? op.u;
          const known = rows.get(rowKey(op.t, current(op.t, op.u)));
          if (!known?.inserted && nu !== op.u) {
            const def = defOf(op.t);
            const img = JSON.stringify({
              [UID_COLUMN]: [encText(op.u), encText(nu)],
              ...(op.bfp !== undefined || op.obfp !== undefined
                ? { [BIRTH_FP_COLUMN]: [encText(op.obfp), encText(op.bfp)] }
                : {}),
            });
            const rk = def ? liveRk(db, def, nu) : null;
            if (rk !== null) rekeys.push({ tbl: op.t, rk, oldUid: op.u, img, atMs: at });
          }
          rekey(op.t, op.u, nu);
          continue;
        }
        const r = touch(op.t, op.u, at);
        if (op.o === 'I') {
          r.inserted = true;
          r.sealedInsert = true;
          r.deleted = false;
          ledger.set(op.t, (ledger.get(op.t) ?? 0) + 1);
        } else if (op.o === 'D') {
          r.deleted = true;
          ledger.set(op.t, (ledger.get(op.t) ?? 0) - 1);
        } else {
          for (const c of Object.keys(op.a ?? {})) r.cols.add(c);
        }
      }
    }
  }

  // 2. Inherited captures, in capture order: changes never sealed.
  let captures = 0;
  if (hasTable(db, '_sync_capture')) {
    const caps = db
      .prepare(
        "SELECT seq, tbl, op, rk, uid, img, at_ms FROM _sync_capture WHERE state = 'inherited' ORDER BY seq",
      )
      .all() as Array<{
      seq: number;
      tbl: string;
      op: 'I' | 'U' | 'D' | 'K';
      rk: string;
      uid: string | null;
      img: string;
      at_ms: number;
    }>;
    for (const c of caps) {
      captures += 1;
      const def = defOf(c.tbl);
      if (!def) continue; // the table left the sync set: nothing to re-emit
      const at = Number(c.at_ms);
      if (c.op === 'K') {
        const pair = (JSON.parse(c.img) as Record<string, [string, string]>)[UID_COLUMN];
        const oldUid = c.uid ?? (pair ? decodeText(pair[0]) : null);
        const newUid = pair ? decodeText(pair[1]) : null;
        if (oldUid === null || newUid === null) continue; // a fill: the I carries the uid
        const known = rows.get(rowKey(c.tbl, current(c.tbl, oldUid)));
        if (!known?.inserted && newUid !== oldUid) {
          rekeys.push({ tbl: c.tbl, rk: c.rk, oldUid, img: c.img, atMs: at });
        }
        rekey(c.tbl, oldUid, newUid);
        continue;
      }
      const uid = c.uid ?? uidByRk(def, c.rk);
      if (uid === null) continue; // a row that never got a uid and is gone: never known
      const r = touch(c.tbl, uid, at);
      if (c.op === 'I') {
        r.inserted = true;
        r.deleted = false;
        r.deletion = undefined;
      } else if (c.op === 'D') {
        r.deleted = true;
        r.deletion = { rk: c.rk, img: c.img };
      } else {
        for (const col of Object.keys(JSON.parse(c.img) as Record<string, unknown>)) {
          r.cols.add(col);
        }
      }
    }
  }
  return { rows, rekeys, ledger, captures, txns };
}

/**
 * The rows and fields captures still wait to be sealed for (T16418), such as a
 * credential no key could seal yet: the sealer sends them later, so a
 * reconcile leaves them as they are. Read-only.
 *
 * @param db - The store.
 * @param scope - The store's scope.
 * @returns Per {@link touchedRowKey}: the columns, or null for the whole row.
 */
export function waitingFields(
  db: DatabaseSync,
  scope: TableScope,
): ReadonlyMap<string, ReadonlySet<string> | null> {
  const out = new Map<string, Set<string> | null>();
  if (!hasTable(db, '_sync_capture')) return out;
  const rows = db
    .prepare("SELECT tbl, op, rk, uid, img FROM _sync_capture WHERE state = 'live' ORDER BY seq")
    .all() as Array<{ tbl: string; op: string; rk: string; uid: string | null; img: string }>;
  for (const c of rows) {
    const def = captureTableDef(db, scope, c.tbl);
    if (!def?.identity.includes(UID_COLUMN)) continue;
    const pair =
      c.op === 'K'
        ? (JSON.parse(c.img) as Record<string, [string, string]>)[UID_COLUMN]
        : undefined;
    const uid =
      (pair ? decodeText(pair[1]) : c.uid) ??
      (
        db
          .prepare(`SELECT x.${q(UID_COLUMN)} AS uid FROM ${q(def.table)} x WHERE ${keyWhere(def)}`)
          .get(...keyValues(c.rk)) as { uid: string | null } | undefined
      )?.uid;
    if (!uid) continue;
    const key = rowKey(c.tbl, uid);
    const cols = out.get(key);
    if (c.op !== 'U') out.set(key, null);
    else if (cols !== null) {
      out.set(key, new Set([...(cols ?? []), ...Object.keys(JSON.parse(c.img) as object)]));
    }
  }
  return out;
}

/**
 * A field the copy reconcile publishes with the HLC the original replica
 * issued (rule 3 of §1.5 N7): the capture carries `pin_json` and the sealer
 * uses `h` as the op's HLC and `fh` as its field HLCs instead of ticking.
 */
export interface PinnedEmit {
  readonly tbl: string;
  readonly uid: string;
  /** `I` the whole live row, `U` the `cols` of the live row, `D` a row gone here. */
  readonly op: 'I' | 'U' | 'D';
  readonly cols?: ReadonlySet<string>;
  readonly pin: { readonly h?: string; readonly fh?: Readonly<Record<string, string>> };
  /** The capture time (ms). */
  readonly atMs: number;
}

/**
 * Write one `rebind` frame (module docs): the inherited re-keys, every
 * touched row from its live state (rule 1), then the `pinned` emits (rule 3,
 * the copy reconcile), and consume what was gathered: the inherited
 * captures are deleted and the ledger forgets the inherited sealed row
 * counts. In the caller's transaction.
 *
 * @param db - The store, inside a transaction.
 * @param scope - The store's scope.
 * @param gathered - {@link gatherInherited}'s result.
 * @param pinned - Rule-3 emits; empty for the rebind at head.
 * @returns What was re-emitted.
 */
export function emitRebindFrame(
  db: DatabaseSync,
  scope: TableScope,
  gathered: InheritedChanges,
  pinned: readonly PinnedEmit[],
): ReconcileReport {
  const { rows, rekeys, ledger, captures, txns } = gathered;
  const defs = new Map<string, CaptureTableDef | null>();
  const defOf = (t: string): CaptureTableDef | null => {
    if (!defs.has(t)) defs.set(t, captureTableDef(db, scope, t) ?? null);
    return defs.get(t) ?? null;
  };
  if (hasTable(db, '_sync_capture')) {
    db.prepare("DELETE FROM _sync_capture WHERE state = 'inherited'").run();
  }

  // 3. The ledger forgets the inherited sealed row counts (the frame recounts).
  const forget = hasTable(db, '_sync_ledger')
    ? db.prepare('UPDATE _sync_ledger SET live = live - ? WHERE tbl = ?')
    : null;
  for (const [tbl, delta] of ledger) if (delta !== 0) forget?.run(delta, tbl);

  if (rows.size === 0 && rekeys.length === 0 && pinned.length === 0) {
    return { frame: null, inserts: 0, updates: 0, deletes: 0, rekeys: 0, captures, txns };
  }

  // 4. One rebind frame: the re-keys first, then each row from its live state.
  const frame = randomUUID();
  const first = (
    db.prepare('SELECT coalesce(max(seq), 0) + 1 AS n FROM main._sync_capture').get() as {
      n: number;
    }
  ).n;
  db.prepare('INSERT INTO _sync_frame (frame, kind, actor, first_seq) VALUES (?, ?, ?, ?)').run(
    frame,
    'rebind',
    null,
    first,
  );
  const undoOn = undoEnabled(db);
  const undo = db.prepare(
    `INSERT INTO _sync_undo (seq, txn_local, kind, tbl, rk, uid, op, before_full, after_full)
     SELECT c.seq, ?, 'repair', c.tbl, c.rk, c.uid, c.op, ?, CASE WHEN c.op IN ('I', 'U') THEN c.img END
       FROM _sync_capture c WHERE c.seq = last_insert_rowid()`,
  );
  const insRaw = db.prepare(
    `INSERT INTO _sync_capture (tbl, op, rk, uid, img, at_ms, frame, kind) VALUES (?, ?, ?, ?, ?, ?, ?, 'rebind')`,
  );
  let inserts = 0;
  let updates = 0;
  let deletes = 0;
  for (const k of rekeys) {
    insRaw.run(k.tbl, 'K', k.rk, k.oldUid, k.img, k.atMs, frame);
    if (undoOn) undo.run(frame, null);
  }
  for (const r of rows.values()) {
    const def = defOf(r.tbl);
    if (!def) continue;
    const rk = liveRk(db, def, r.uid);
    if (rk === null) {
      // Gone here. An insert never sealed left no trace. A sealed one may still
      // land in a late segment, so its D travels and tombstones its meta (T15709).
      if (r.inserted && !r.sealedInsert) continue;
      // A held insert is gone because a rebase could not replay it, not because it was deleted.
      if (r.sealedInsert && !r.deleted && readRowMetaFull(db, r.tbl, r.uid)?.held) continue;
      // Step 3 forgot that insert already; the D's seal takes one off again.
      if (r.sealedInsert) forget?.run(-1, r.tbl);
      // A D with its real before-image (T15089): the inherited delete's own
      // capture, else (sealed) the sealer reads it from the journal. A row the
      // journal never held is forgotten here, never sent with an empty image.
      if (r.deletion) {
        insRaw.run(r.tbl, 'D', r.deletion.rk, r.uid, r.deletion.img, r.atMs, frame);
      } else if (forgetUnjournaledOrphan(db, r.tbl, r.uid)) {
        continue;
      } else {
        insRaw.run(r.tbl, 'D', JSON.stringify(['<orphan>', r.uid]), r.uid, '{}', r.atMs, frame);
      }
      if (undoOn) undo.run(frame, metaKey(db, r.tbl, r.uid));
      deletes += 1;
      continue;
    }
    const img = repairImageSql(def, 'x');
    if (r.inserted) {
      // The stream never saw this row: the meta an inherited seal wrote must
      // not make the sealer read the re-emitted insert as a REPLACE (a U).
      dropRowMeta(db, r.tbl, r.uid);
      captureFromLive(db, def, img.insert, 'I', rk, r.uid, r.atMs, frame);
      if (undoOn) undo.run(frame, null);
      inserts += 1;
      continue;
    }
    const cols = new Set(
      [...r.cols].filter(
        (c) => def.columns.includes(c) && !def.identity.includes(c) && !def.secret.has(c),
      ),
    );
    if (r.deleted && !r.inserted) {
      // Deleted by an inherited change, then re-created locally: the whole row.
      captureFromLive(db, def, img.insert, 'I', rk, r.uid, r.atMs, frame);
      if (undoOn) undo.run(frame, null);
      inserts += 1;
      continue;
    }
    if (cols.size === 0) continue;
    captureFromLive(db, def, repairImageSql(def, 'x', cols).update, 'U', rk, r.uid, r.atMs, frame);
    if (undoOn) undo.run(frame, null);
    updates += 1;
  }
  // Rule 3 (the copy reconcile): the original replica's values, HLCs pinned.
  const pinLast = db.prepare(
    'UPDATE _sync_capture SET pin_json = ? WHERE seq = last_insert_rowid()',
  );
  for (const p of pinned) {
    const def = defOf(p.tbl);
    if (!def) continue;
    const pin = canonicalJson(p.pin);
    if (p.op === 'D') {
      insRaw.run(p.tbl, 'D', JSON.stringify(['<orphan>', p.uid]), p.uid, '{}', p.atMs, frame);
      pinLast.run(pin);
      if (undoOn) undo.run(frame, metaKey(db, p.tbl, p.uid));
      deletes += 1;
      continue;
    }
    const rk = liveRk(db, def, p.uid);
    if (rk === null) continue;
    if (p.op === 'I') {
      // A pinned insert (a row the stream never saw, or one it deleted that
      // is newer here, T13392): the meta of the original replica's seal must
      // not make the sealer read it as a REPLACE (a U, which a receiver
      // without the row, or with its tombstone, never applies). The pin
      // carries the field HLCs.
      dropRowMeta(db, p.tbl, p.uid);
    }
    const img = repairImageSql(def, 'x', p.op === 'U' ? new Set(p.cols ?? []) : undefined);
    captureFromLive(
      db,
      def,
      p.op === 'I' ? img.insert : img.update,
      p.op,
      rk,
      p.uid,
      p.atMs,
      frame,
    );
    pinLast.run(pin);
    if (undoOn) undo.run(frame, null);
    if (p.op === 'I') inserts += 1;
    else updates += 1;
  }
  return { frame, inserts, updates, deletes, rekeys: rekeys.length, captures, txns };
}

/**
 * Forget a row's meta so the sealer reads a re-emitted insert as an insert,
 * never as a REPLACE (a U). The emit carries its own HLCs (rule 1's tick, or
 * rule 3's pin).
 */
function dropRowMeta(db: DatabaseSync, tbl: string, uid: string): void {
  db.prepare('DELETE FROM _sync_row_meta WHERE tbl = ? AND uid = ?').run(tbl, uid);
}

/** The text an `enc()` string value decodes to, or null. */
function decodeText(v: string | undefined): string | null {
  if (v === undefined || v === 'NULL') return null;
  return v.startsWith("'") && v.endsWith("'") ? v.slice(1, -1).replaceAll("''", "'") : null;
}

/** A live row's local key `rk`, found by uid, or null when the row is gone. */
function liveRk(db: DatabaseSync, def: CaptureTableDef, uid: string): string | null {
  if (!def.identity.includes(UID_COLUMN)) return null;
  const r = db
    .prepare(
      `SELECT ${repairImageSql(def, 'x').rk} AS rk FROM ${q(def.table)} x WHERE x.${q(UID_COLUMN)} = ?`,
    )
    .get(uid) as { rk: string } | undefined;
  return r?.rk ?? null;
}

/** The natural key row meta keeps for a uid (a D's undo before-image), or null. */
function metaKey(db: DatabaseSync, tbl: string, uid: string): string | null {
  if (!hasTable(db, '_sync_row_meta')) return null;
  const r = db
    .prepare('SELECT key_json FROM _sync_row_meta WHERE tbl = ? AND uid = ?')
    .get(tbl, uid) as { key_json: string | null } | undefined;
  return r?.key_json ?? null;
}

/** Insert one capture of the live row `rk` with the SQL image `image`. */
function captureFromLive(
  db: DatabaseSync,
  def: CaptureTableDef,
  image: string,
  op: 'I' | 'U',
  rk: string,
  uid: string,
  atMs: number,
  frame: string,
): void {
  db.prepare(
    `INSERT INTO _sync_capture (tbl, op, rk, uid, img, at_ms, frame, kind)
     SELECT ?, '${op}', ?, ?, ${image}, ?, ?, 'rebind' FROM ${q(def.table)} x WHERE ${keyWhere(def)}`,
  ).run(def.table, rk, uid, atMs, frame, ...keyValues(rk));
}
