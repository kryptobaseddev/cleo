/**
 * The conflict log (T12344; journal spec §3.2 "conflict records").
 *
 * Every conflict an apply decides — a typed rule refusing or overriding a
 * write, an edit of a deleted row, a delete over newer edits, a concurrent
 * divergent edit of one field — is a row of `_sync_conflict`, written in the
 * apply's own transaction. Nothing is silently dropped: `cleo cloud
 * conflicts` lists the open ones, and a resolution (an ordinary write in a
 * `write` frame) marks them resolved.
 *
 * @module store/sync/conflicts
 * @task T12344
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import {
  type LedgerOp,
  LedgerTxn,
  type LedgerValue,
  type LedgerWireValue,
} from '@cleocode/contracts/ledger';
import { type CaptureTableDef, captureTableDef, enc } from './capture.js';
import type { InboxKey } from './inbox.js';
import type { MergeConflict } from './merge/types.js';
import { hasTable, putSyncMeta } from './schema.js';
import { canonicalJson, decodeEnc, type WireValue } from './sealer-values.js';

/** Where a conflict arose: the inbox transaction and the op in it. */
export interface ConflictSite extends InboxKey {
  /** Index of the op in the (joined) transaction. */
  readonly opIdx: number;
}

/** One stored conflict. */
export interface ConflictRecord extends ConflictSite {
  readonly id: number;
  /** A {@link MergeConflict} kind, or a later kind (`dangling-ref`, `guard` …). */
  readonly kind: string;
  readonly table: string;
  readonly uid: string;
  readonly columns: readonly string[];
  readonly rule: string | null;
  readonly resolution: string;
  readonly opHlc: string;
  readonly localHlc: string | null;
  /** The replica that wrote the op. */
  readonly origin: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  /**
   * This store's pre-merge values of the conflicting, non-secret columns
   * (references as uids), or null when unknown (T13624).
   */
  readonly local: Readonly<Record<string, LedgerWireValue>> | null;
  /**
   * The non-secret values of the conflicting columns the merge did not take
   * (references as uids), or null when it took them or they are unknown (T16357).
   */
  readonly incoming: Readonly<Record<string, LedgerValue>> | null;
}

type ConflictRow = {
  id: number;
  stream: string;
  seq: number;
  txn_idx: number;
  op_idx: number;
  kind: string;
  tbl: string;
  uid: string;
  columns_json: string;
  rule: string | null;
  resolution: string;
  op_hlc: string;
  local_hlc: string | null;
  origin: string;
  created_at: string;
  resolved_at: string | null;
  local_json?: string | null;
  incoming_json?: string | null;
};

/**
 * Record the conflicts of one op.
 *
 * @param db - The store, inside the apply frame's transaction.
 * @param site - The inbox transaction and op index.
 * @param conflicts - What the merge decided.
 * @param origin - The op's origin replica.
 * @param nowIso - The time.
 * @param local - This store's pre-merge non-secret values of the row, kept for
 *   each conflict's columns (T13624); omitted when unknown.
 * @param incoming - The op's non-secret values, kept for the columns of a
 *   conflict that dropped or voided them (T16357).
 */
export function recordConflicts(
  db: DatabaseSync,
  site: ConflictSite,
  conflicts: readonly MergeConflict[],
  origin: string,
  nowIso: string,
  local?: Readonly<Record<string, LedgerWireValue>> | null,
  incoming?: Readonly<Record<string, LedgerValue>> | null,
): void {
  if (conflicts.length === 0) return;
  const ins = db.prepare(
    `INSERT INTO _sync_conflict (stream, seq, txn_idx, op_idx, kind, tbl, uid, columns_json,
       rule, resolution, op_hlc, local_hlc, origin, created_at, local_json, incoming_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const c of conflicts) {
    const keep = (values: Readonly<Record<string, LedgerValue>> | null | undefined) => {
      const cols = values ? c.columns.filter((col) => col in values) : [];
      return cols.length > 0
        ? canonicalJson(Object.fromEntries(cols.map((col) => [col, values?.[col]])))
        : null;
    };
    const lost = c.resolution === 'incoming-dropped' || c.resolution === 'op-voided';
    ins.run(
      site.stream,
      site.seq,
      site.txnIdx,
      site.opIdx,
      c.kind,
      c.table,
      c.uid,
      JSON.stringify(c.columns),
      c.rule ?? null,
      c.resolution,
      c.opHlc,
      c.localHlc ?? null,
      origin,
      nowIso,
      keep(local),
      lost ? keep(incoming) : null,
    );
  }
}

/**
 * Record a conflict of one op unless that op already has one of its kind.
 * For a transaction re-planned on every apply call while it stays pending
 * (a held uid collision, T13394), so the hold is listed once, not per pass.
 *
 * @param db - The store, inside the apply frame's transaction.
 * @param site - The inbox transaction and op index.
 * @param conflict - The conflict.
 * @param origin - The op's origin replica.
 * @param nowIso - The time.
 * @returns Whether it was recorded now.
 */
export function recordConflictOnce(
  db: DatabaseSync,
  site: ConflictSite,
  conflict: MergeConflict,
  origin: string,
  nowIso: string,
): boolean {
  const seen = db
    .prepare(
      `SELECT 1 FROM _sync_conflict
        WHERE stream = ? AND seq = ? AND txn_idx = ? AND op_idx = ? AND kind = ?`,
    )
    .get(site.stream, site.seq, site.txnIdx, site.opIdx, conflict.kind);
  if (seen) return false;
  recordConflicts(db, site, [conflict], origin, nowIso);
  return true;
}

/**
 * The recorded conflicts, oldest first.
 *
 * @param db - The store.
 * @param opts - `open` lists only unresolved ones; `stream` narrows to one stream.
 * @returns The conflicts.
 */
export function listConflicts(
  db: DatabaseSync,
  opts: { readonly open?: boolean; readonly stream?: string } = {},
): ConflictRecord[] {
  const where: string[] = [];
  const args: string[] = [];
  if (opts.open) where.push('resolved_at IS NULL');
  if (opts.stream !== undefined) {
    where.push('stream = ?');
    args.push(opts.stream);
  }
  const rows = db
    .prepare(
      `SELECT * FROM _sync_conflict ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`,
    )
    .all(...args) as ConflictRow[];
  return rows.map((r) => ({
    id: r.id,
    stream: r.stream,
    seq: r.seq,
    txnIdx: r.txn_idx,
    opIdx: r.op_idx,
    kind: r.kind,
    table: r.tbl,
    uid: r.uid,
    columns: JSON.parse(r.columns_json) as string[],
    rule: r.rule,
    resolution: r.resolution,
    opHlc: r.op_hlc,
    localHlc: r.local_hlc,
    origin: r.origin,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
    local: r.local_json ? (JSON.parse(r.local_json) as Record<string, LedgerWireValue>) : null,
    incoming: r.incoming_json ? (JSON.parse(r.incoming_json) as Record<string, LedgerValue>) : null,
  }));
}

/**
 * Mark an open conflict resolved (its resolution, an ordinary write, has been
 * made or the conflict was reviewed and accepted).
 *
 * @param db - The store.
 * @param id - The conflict id.
 * @param nowIso - The time.
 * @returns Whether an open conflict had that id.
 */
export function resolveConflict(db: DatabaseSync, id: number, nowIso: string): boolean {
  const r = db
    .prepare('UPDATE _sync_conflict SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL')
    .run(nowIso, id);
  return Number(r.changes) > 0;
}

/**
 * Mark the held-collision conflicts of one inbox transaction resolved, once
 * it has gone through (T13397): the uid collision settled by the loser's
 * re-key, or the local key freed. Other conflicts stay open. The record of a
 * drop decided again ({@link redoDroppedEvidence}) goes: nothing was dropped.
 *
 * @param db - The store, inside the apply frame's transaction.
 * @param key - The inbox transaction.
 * @param nowIso - The time.
 * @returns How many were resolved.
 */
export function resolveHeldConflicts(db: DatabaseSync, key: InboxKey, nowIso: string): number {
  const r = db
    .prepare(
      `UPDATE _sync_conflict SET resolved_at = ?
        WHERE stream = ? AND seq = ? AND txn_idx = ? AND resolution = 'op-held'
          AND kind IN ('uid-collision', 'key-collision', 'guard') AND resolved_at IS NULL`,
    )
    .run(nowIso, key.stream, key.seq, key.txnIdx);
  const redone = db
    .prepare(
      `DELETE FROM _sync_conflict WHERE stream = ? AND seq = ? AND txn_idx = ?
          AND kind = 'typed-rule' AND resolution = 'op-held'`,
    )
    .run(key.stream, key.seq, key.txnIdx);
  return Number(r.changes) + Number(redone.changes);
}

/** Every inbox position of one split transaction: its parts apply together. */
const PARTS_SQL = `SELECT stream, seq, txn_idx AS txnIdx FROM _sync_inbox
  WHERE stream = ? AND json_valid(txn_json) AND json_extract(txn_json, '$.txn') = ?`;

/**
 * Give the ops a UNIQUE index refused another turn (T16168). A release before
 * T16060 refused a criterion whose place, or a row whose number, was taken, and
 * was done with the transaction; both are settled now. Its transaction is
 * staged again and those ops are held on it ({@link heldRefusals}). An op gets
 * one more turn, so one refused again stays refused.
 *
 * @param db - The store, outside a transaction.
 * @param stream - The stream id.
 * @param stage - Marks a transaction's inbox rows staged.
 * @returns How many ops get another turn.
 */
export function reopenIndexRefusals(
  db: DatabaseSync,
  stream: string,
  stage: (parts: readonly InboxKey[]) => void,
): number {
  const sites = db
    .prepare(
      `SELECT c.id, c.seq, c.txn_idx AS txnIdx, json_extract(i.txn_json, '$.txn') AS txn,
              json_type(i.txn_json, '$.part') AS part
         FROM _sync_conflict c
         JOIN _sync_inbox i ON i.stream = c.stream AND i.seq = c.seq AND i.txn_idx = c.txn_idx
        WHERE c.stream = ? AND c.kind = 'guard' AND c.resolution = 'op-voided'
          AND c.resolved_at IS NULL AND c.rule LIKE 'UNIQUE constraint failed:%'
          AND i.status IN ('void', 'conflict') AND json_valid(i.txn_json)
          AND NOT EXISTS (SELECT 1 FROM _sync_conflict p
            WHERE p.stream = c.stream AND p.seq = c.seq AND p.txn_idx = c.txn_idx
              AND p.op_idx = c.op_idx AND p.kind = 'guard' AND p.id < c.id)`,
    )
    .all(stream) as Array<{
    id: number;
    seq: number;
    txnIdx: number;
    txn: string;
    part: string | null;
  }>;
  if (sites.length === 0) return 0;
  // Only these: a NOT NULL or trigger refusal of the same transaction stays open.
  const hold = db.prepare("UPDATE _sync_conflict SET resolution = 'op-held' WHERE id = ?");
  const parts = db.prepare(PARTS_SQL);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const s of sites) {
      hold.run(s.id);
      stage(
        s.part === null
          ? [{ stream, seq: s.seq, txnIdx: s.txnIdx }]
          : (parts.all(stream, s.txn) as Array<{ stream: string; seq: number; txnIdx: number }>),
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return sites.length;
}

/** The typed rule whose old form dropped a device's own later evidence (T16357). */
const EVIDENCE_RULE = 'task.verification.frozen-on-done';
const EVIDENCE_COLUMN = 'verification_json';
/** `_sync_meta` key prefix: the uids of the tasks a stream's last redo gave newer evidence. */
export const EVIDENCE_REDONE_KEY_PREFIX = 'evidence_redone:';

/**
 * Decide again, by today's rule, the evidence an earlier release dropped
 * (T16357). That release dropped every change of a done task's evidence and
 * kept no copy in the conflict, which is how its records are known; a record
 * decided here gets one, so each is looked at once.
 *
 * In stream order, a dropped change made on the value the stream held then is
 * held on its record and staged again ({@link heldRefusals}); the apply drops
 * the record ({@link resolveHeldConflicts}). Any other stays dropped, against
 * the value that now stands. Where the stream has changed the evidence since,
 * the row is left alone. A change no longer in the inbox cannot be decided:
 * its record stays as it is, for `evidenceReport` to name.
 *
 * @param db - The store, outside a transaction.
 * @param stream - The stream id.
 * @param standing - The HLC of the evidence the stream left on a task, or
 *   null when the task is gone.
 * @param stage - Marks a transaction's inbox rows staged.
 * @param nowIso - The time.
 */
export function redoDroppedEvidence(
  db: DatabaseSync,
  stream: string,
  standing: (uid: string) => string | null,
  stage: (parts: readonly InboxKey[]) => void,
  nowIso: string,
): void {
  const old = new Set(
    (
      db
        .prepare(
          `SELECT id FROM _sync_conflict WHERE stream = ? AND rule = ?
             AND resolution = 'incoming-dropped' AND incoming_json IS NULL`,
        )
        .all(stream, EVIDENCE_RULE) as Array<{ id: number }>
    ).map((r) => r.id),
  );
  if (old.size === 0) return;
  const byTask = new Map<string, ConflictRecord[]>();
  for (const c of listConflicts(db, { stream })) {
    if (old.has(c.id)) byTask.set(c.uid, [...(byTask.get(c.uid) ?? []), c]);
  }
  const hold = db.prepare(
    "UPDATE _sync_conflict SET resolution = 'op-held', resolved_at = NULL WHERE id = ?",
  );
  const decide = db.prepare(
    'UPDATE _sync_conflict SET local_json = ?, local_hlc = ?, incoming_json = ? WHERE id = ?',
  );
  const parts = db.prepare(PARTS_SQL);
  const redone: string[] = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const [uid, records] of byTask) {
      const at = standing(uid);
      /** The evidence that stands, once a change was taken. */
      let taken: { readonly value: LedgerValue; readonly hlc: string } | null = null;
      records.sort((x, y) => x.seq - y.seq || x.txnIdx - y.txnIdx || x.opIdx - y.opIdx);
      for (const c of records) {
        const { op, txn } = conflictIncomingOp(db, c);
        const value = op?.a?.[EVIDENCE_COLUMN];
        if (!op || !txn || value === undefined) continue;
        const now = taken?.value ?? c.local?.[EVIDENCE_COLUMN];
        const seen = op.b?.[EVIDENCE_COLUMN];
        if (
          at !== null &&
          c.localHlc === at &&
          now !== undefined &&
          seen !== undefined &&
          canonicalJson(seen) === canonicalJson(now)
        ) {
          hold.run(c.id);
          stage(
            txn.part
              ? (parts.all(stream, txn.txn) as unknown as InboxKey[])
              : [{ stream, seq: c.seq, txnIdx: c.txnIdx }],
          );
          taken = { value, hlc: op.fh?.[EVIDENCE_COLUMN] ?? op.h };
          continue;
        }
        const against = taken && c.localHlc === at ? taken : null;
        decide.run(
          against
            ? canonicalJson({ [EVIDENCE_COLUMN]: against.value })
            : c.local && canonicalJson(c.local),
          against?.hlc ?? c.localHlc,
          canonicalJson({ [EVIDENCE_COLUMN]: value }),
          c.id,
        );
      }
      if (taken) redone.push(uid);
    }
    if (redone.length > 0) {
      putSyncMeta(db, EVIDENCE_REDONE_KEY_PREFIX + stream, JSON.stringify(redone), nowIso);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * The open records of dropped evidence whose value this store holds nowhere
 * any more (T16357): recorded by an earlier release, the inbox row gone since.
 *
 * @param db - The store.
 * @returns The records.
 */
export function lostEvidence(db: DatabaseSync): ConflictRecord[] {
  return listConflicts(db, { open: true }).filter(
    (c) =>
      c.rule === EVIDENCE_RULE &&
      c.resolution === 'incoming-dropped' &&
      c.incoming === null &&
      conflictIncomingOp(db, c).op === undefined,
  );
}

/**
 * The refused ops that have another turn ({@link reopenIndexRefusals},
 * {@link redoDroppedEvidence}), by
 * inbox position `seq:txnIdx`: of these transactions only these ops still apply.
 *
 * @param db - The store.
 * @param stream - The stream id.
 * @returns The op indexes per transaction.
 */
export function heldRefusals(db: DatabaseSync, stream: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  const rows = db
    .prepare(
      `SELECT seq, txn_idx AS txnIdx, op_idx AS opIdx FROM _sync_conflict
        WHERE stream = ? AND kind IN ('guard', 'typed-rule') AND resolution = 'op-held'
          AND resolved_at IS NULL`,
    )
    .all(stream) as Array<{ seq: number; txnIdx: number; opIdx: number }>;
  for (const r of rows) {
    const at = `${r.seq}:${r.txnIdx}`;
    out.set(at, (out.get(at) ?? new Set<number>()).add(r.opIdx));
  }
  return out;
}

/**
 * How many conflicts the store holds, or one stream of it.
 *
 * @param db - The store.
 * @param stream - Only this stream's conflicts, when given.
 * @returns Open (unresolved) and total counts.
 */
export function conflictCounts(db: DatabaseSync, stream?: string): { open: number; total: number } {
  const sql =
    'SELECT count(*) AS total, coalesce(sum(resolved_at IS NULL), 0) AS open FROM _sync_conflict';
  const row = (
    stream === undefined ? db.prepare(sql).get() : db.prepare(`${sql} WHERE stream = ?`).get(stream)
  ) as { total: number; open: number };
  return { open: Number(row.open), total: Number(row.total) };
}

/** One conflicting column, both sides (T12997). */
export interface ConflictFieldValues {
  readonly column: string;
  /**
   * The incoming op's value (a reference as the target's local key when this
   * store has it); null when the op did not set it, or neither the inbox nor
   * the conflict holds it any more.
   */
  readonly theirs: LedgerValue | null;
  /** This store's current value; null when the row is gone. */
  readonly mine: WireValue | null;
  /** A secret column: neither value is shown. */
  readonly withheld: boolean;
}

/** What a conflict is about, for `cleo cloud conflicts` (T12997). */
export interface ConflictDetail {
  /** The row's human id (a task id, a doc slug …) from its declared key, or null. */
  readonly humanId: string | null;
  /** The Nexus device that wrote the op; null once its inbox row is pruned. */
  readonly deviceId: string | null;
  /** Whether the incoming values are known: the op is still in the inbox, or the conflict kept them. */
  readonly opKnown: boolean;
  readonly fields: readonly ConflictFieldValues[];
}

const qi = (id: string): string => `"${id.replaceAll('"', '""')}"`;

/** The op a conflict was recorded for and its transaction, its split parts joined, or undefined. */
function incomingOp(
  db: DatabaseSync,
  c: ConflictRecord,
  row: { replica_id: string; txn_json: string },
): { readonly op: LedgerOp; readonly txn: LedgerTxn } | undefined {
  const parse = (text: string): LedgerTxn | undefined => {
    try {
      const ok = LedgerTxn.safeParse(JSON.parse(text));
      return ok.success ? ok.data : undefined;
    } catch {
      return undefined;
    }
  };
  const head = parse(row.txn_json);
  if (!head) return undefined;
  let ops = head.ops;
  if (head.part) {
    const parts = (
      db
        .prepare(
          `SELECT txn_json FROM _sync_inbox WHERE stream = ? AND replica_id = ?
             AND json_valid(txn_json) AND json_extract(txn_json, '$.txn') = ?`,
        )
        .all(c.stream, row.replica_id, head.txn) as Array<{ txn_json: string }>
    )
      .map((r) => parse(r.txn_json))
      .filter((t): t is LedgerTxn => t !== undefined)
      .sort((a, b) => (a.part?.[0] ?? 0) - (b.part?.[0] ?? 0));
    ops = parts.flatMap((t) => t.ops);
  }
  const at = ops[c.opIdx];
  const op =
    at && at.t === c.table && at.u === c.uid
      ? at
      : ops.findLast((o) => o.t === c.table && o.u === c.uid);
  return op && { op, txn: { ...head, ops } };
}

/**
 * The op a conflict was recorded for, its transaction (split parts joined) and
 * the Nexus device that wrote it, from the inbox; all absent once the inbox row
 * is pruned after a checkpoint.
 *
 * @param db - The store.
 * @param c - The conflict.
 * @returns The op, its transaction and the device id.
 */
export function conflictIncomingOp(
  db: DatabaseSync,
  c: ConflictRecord,
): { op: LedgerOp | undefined; txn: LedgerTxn | undefined; deviceId: string | null } {
  const inbox = hasTable(db, '_sync_inbox')
    ? (db
        .prepare(
          'SELECT replica_id, device_id, txn_json FROM _sync_inbox WHERE stream = ? AND seq = ? AND txn_idx = ?',
        )
        .get(c.stream, c.seq, c.txnIdx) as
        | { replica_id: string; device_id: string; txn_json: string }
        | undefined)
    : undefined;
  const found = inbox ? incomingOp(db, c, inbox) : undefined;
  return {
    op: found?.op,
    txn: found?.txn,
    deviceId: inbox?.device_id ?? null,
  };
}

/** The row's current values by uid, as wire values, or undefined when it is gone. */
function currentRow(
  db: DatabaseSync,
  def: CaptureTableDef,
  uid: string,
): Map<string, WireValue> | undefined {
  const cols = [...new Set([...def.key, ...def.columns])];
  const r = db
    .prepare(
      `SELECT ${cols.map((col, i) => `${enc(qi(col))} AS c${i}`).join(', ')} FROM main.${qi(def.table)} WHERE uid = ?`,
    )
    .get(uid) as Record<string, string> | undefined;
  return r ? new Map(cols.map((col, i) => [col, decodeEnc(String(r[`c${i}`]))])) : undefined;
}

/** A reference's uid as the target row's local key, when this store holds it. */
function localKeyOf(
  db: DatabaseSync,
  ref: { table: string; key: string },
  uid: LedgerWireValue,
): LedgerWireValue;
function localKeyOf(
  db: DatabaseSync,
  ref: { table: string; key: string },
  uid: LedgerValue,
): LedgerValue;
function localKeyOf(
  db: DatabaseSync,
  ref: { table: string; key: string },
  uid: LedgerValue,
): LedgerValue {
  if (typeof uid !== 'string' || !hasTable(db, ref.table)) return uid;
  const r = db
    .prepare(`SELECT ${enc(qi(ref.key))} AS k FROM main.${qi(ref.table)} WHERE uid = ?`)
    .get(uid) as { k: string } | undefined;
  return r ? decodeEnc(r.k) : uid;
}

const show = (v: LedgerValue | undefined): string | null =>
  v === undefined || v === null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v);

/**
 * Describe one recorded conflict: the row's human id, the device that wrote
 * the incoming op, and each conflicting column's incoming and current
 * values (secret columns withheld). Read-only.
 *
 * @param db - The store.
 * @param scope - The store's scope.
 * @param c - The conflict.
 * @returns The detail.
 */
export function conflictDetail(
  db: DatabaseSync,
  scope: TableScope,
  c: ConflictRecord,
): ConflictDetail {
  const { op, deviceId } = conflictIncomingOp(db, c);
  const def = captureTableDef(db, scope, c.table);
  const row = def ? currentRow(db, def, c.uid) : undefined;
  const keyParts = (def?.key ?? []).map((k) => show(row?.get(k) ?? op?.k?.[k] ?? op?.a?.[k]));
  const humanId =
    keyParts.length > 0 && keyParts.every((p) => p !== null) ? keyParts.join('/') : null;
  const fields = c.columns.map((column): ConflictFieldValues => {
    if (def?.secret.has(column)) return { column, theirs: null, mine: null, withheld: true };
    const raw = op?.a?.[column] ?? op?.k?.[column] ?? c.incoming?.[column] ?? null;
    const ref = def?.refs.get(column);
    // Mine is what this store held before the merge (T13624), else its current value.
    const kept = c.local?.[column];
    return {
      column,
      theirs: raw !== null && ref ? localKeyOf(db, ref, raw) : raw,
      mine:
        kept === undefined
          ? (row?.get(column) ?? null)
          : kept !== null && ref
            ? localKeyOf(db, ref, kept)
            : kept,
      withheld: false,
    };
  });
  return { humanId, deviceId, opKnown: op !== undefined || c.incoming !== null, fields };
}
