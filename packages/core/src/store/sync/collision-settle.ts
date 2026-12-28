/**
 * The origin settles a uid collision it lost (T13397; T12341 §6.4 "Re-key",
 * §9.2 origin rule).
 *
 * Apply holds an incoming row whose uid a local row holds with another birth
 * fingerprint (T13394) and records a `uid-collision` conflict naming the
 * loser, the greater fingerprint. When the local row is the loser and this
 * replica authored it, this replica is the authority that re-keys it: the row
 * gets a fresh uid in a local `rekey` frame, so the capture triggers journal
 * the K (and the cascade's K ops) and the next push publishes it. The held
 * winner then places under the freed uid on the next pass, and every receiver
 * holding the loser follows the K through its alias (store/sync/uid-alias).
 *
 * A loser this replica only received (its origin is elsewhere) is never
 * re-keyed here: it waits for its origin's K, which moves it like any re-key.
 *
 * @module store/sync/collision-settle
 * @task T13397
 * @task T13405
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp } from '@cleocode/contracts/ledger';
import { buildAcRowId } from '../../tasks/ac-identity.js';
import {
  type DisplayIdAliasReason,
  recordDisplayIdAlias,
  rekeyRowUid,
  taskReferenceColumns,
} from '../display-id-alias.js';
import { mintRowUid } from '../row-identity.js';
import {
  BIRTH_FP_COLUMN,
  DISPLAY_KEYS,
  type DisplayKeyTable,
  displayKeyColumn,
  HELD_KEY_SUFFIX,
  rowIdentitySpec,
  UID_COLUMN,
} from '../row-identity-registry.js';
import {
  advanceTaskIdSequence,
  moveAcOrdinalNative,
  moveChildAcOrdinalNative,
  renameBrainDisplayKeyNative,
  renameTaskDisplayIdNative,
  repointDecisionReferencesNative,
  repointPageNodeNative,
  rewriteTaskIdReferencesNative,
  setRowUidNative,
} from '../sqlite-data-accessor.js';
import {
  type CaptureTableDef,
  captureRekeyAnnouncement,
  captureTableDef,
  finishCaptureFrame,
  openCaptureFrame,
} from './capture.js';
import { parseHlc } from './hlc.js';
import { type StagedTxn, stagedTxns } from './inbox.js';
import { readRowMetaFull } from './row-meta.js';
import { hasTable } from './schema.js';
import { markAliasAnnounced, owedAnnouncements } from './uid-alias.js';

/** What {@link settleLostUidCollisions} needs. */
export interface SettleOptions {
  readonly scope: TableScope;
  readonly stream: string;
  /** This replica's id. */
  readonly replica: string;
}

/** One re-key this replica made as the loser's origin. */
export interface SettledCollision {
  readonly table: string;
  readonly oldUid: string;
  readonly newUid: string;
  /** The loser's birth fingerprint (it keeps it). */
  readonly birthFp: string;
}

const q = (id: string): string => `"${id.replaceAll('"', '""')}"`;

/** The incoming (winner) fingerprint of each open lost collision, by row. */
function lostCollisions(
  db: DatabaseSync,
  stream: string,
): Map<string, { table: string; uid: string; incomingFp: string }> {
  const open = db
    .prepare(
      `SELECT seq, txn_idx AS txnIdx, op_idx AS opIdx, tbl, uid FROM _sync_conflict
        WHERE stream = ? AND kind = 'uid-collision' AND rule = 'loser:local' AND resolved_at IS NULL`,
    )
    .all(stream) as Array<{ seq: number; txnIdx: number; opIdx: number; tbl: string; uid: string }>;
  const out = new Map<string, { table: string; uid: string; incomingFp: string }>();
  if (open.length === 0) return out;
  const staged = stagedTxns(db, stream);
  for (const c of open) {
    const st = staged.find((s) => s.key.seq === c.seq && s.key.txnIdx === c.txnIdx);
    const op = st?.txn.ops[c.opIdx];
    if (op?.bfp)
      out.set(`${c.tbl}\u0000${c.uid}`, { table: c.tbl, uid: c.uid, incomingFp: op.bfp });
  }
  return out;
}

/**
 * Whether this replica sealed the insert of the row (table, uid,
 * fingerprint). `_sync_authored` keeps it after the transaction's ops are
 * folded or collected (T13399); a store without it falls back to the ops.
 */
function authoredHere(
  db: DatabaseSync,
  table: string,
  uid: string,
  fp: string,
  replica: string,
): boolean {
  if (
    hasTable(db, '_sync_authored') &&
    db
      .prepare('SELECT 1 FROM _sync_authored WHERE tbl = ? AND uid = ? AND bfp = ? AND replica = ?')
      .get(table, uid, fp, replica) !== undefined
  ) {
    return true;
  }
  return (
    hasTable(db, '_sync_op') &&
    db
      .prepare(
        `SELECT 1 FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
          WHERE o.tbl = ? AND o.uid = ? AND o.o = 'I' AND t.replica = ?
            AND json_extract(o.body, '$.bfp') = ? LIMIT 1`,
      )
      .get(table, uid, replica, fp) !== undefined
  );
}

/**
 * Whether this replica sealed the insert of a `table` row born with `fp`,
 * under any uid (T13431): a re-keyed loser keeps its birth fingerprint, not
 * its uid.
 */
function authoredFpHere(db: DatabaseSync, table: string, fp: string, replica: string): boolean {
  if (
    hasTable(db, '_sync_authored') &&
    db
      .prepare('SELECT 1 FROM _sync_authored WHERE tbl = ? AND bfp = ? AND replica = ?')
      .get(table, fp, replica) !== undefined
  ) {
    return true;
  }
  return (
    hasTable(db, '_sync_op') &&
    db
      .prepare(
        `SELECT 1 FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
          WHERE o.tbl = ? AND o.o = 'I' AND t.replica = ?
            AND json_extract(o.body, '$.bfp') = ? LIMIT 1`,
      )
      .get(table, replica, fp) !== undefined
  );
}

/**
 * Re-key every row this replica lost a uid collision with and authored
 * (module doc). Each re-key is its own local transaction in a `rekey` frame;
 * the caller seals and applies again.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, stream and this replica.
 * @returns The re-keys made.
 */
export function settleLostUidCollisions(db: DatabaseSync, opts: SettleOptions): SettledCollision[] {
  if (!hasTable(db, '_sync_conflict')) return [];
  const settled: SettledCollision[] = [];
  for (const c of lostCollisions(db, opts.stream).values()) {
    const row = db
      .prepare(
        `SELECT ${q(BIRTH_FP_COLUMN)} AS fp FROM main.${q(c.table)} WHERE ${q(UID_COLUMN)} = ?`,
      )
      .get(c.uid) as { fp: string | null } | undefined;
    const fp = row?.fp ?? null;
    // Only the loser (the greater fingerprint) is re-keyed, and only by its origin.
    if (fp === null || !(c.incomingFp < fp)) continue;
    if (!authoredHere(db, c.table, c.uid, fp, opts.replica)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      const frame = openCaptureFrame(db, 'rekey', null);
      let newUid: string;
      if (opts.scope === 'project' && rowIdentitySpec('project', c.table)?.kind === 'minted') {
        // The project re-key cascades owned children and natural rows, and
        // writes the portable uid alias (T12341 §6.4).
        newUid = rekeyRowUid(
          db,
          c.table,
          c.uid,
          { loserBirthFp: fp, winnerBirthFp: c.incomingFp },
          { origin: opts.replica },
        ).newUid;
      } else {
        // The global store's minted tables (brain) own no children by uid.
        newUid = mintRowUid();
        setRowUidNative(db, c.table, c.uid, fp, newUid);
      }
      finishCaptureFrame(db, frame);
      db.exec('COMMIT');
      settled.push({ table: c.table, oldUid: c.uid, newUid, birthFp: fp });
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }
  return settled;
}

/**
 * Re-mint the counter key of every local row that lost a key collision and
 * that this replica authored (T13405, T13431). Apply holds an incoming insert
 * whose counter key (`T####`, `D###`, `SN-###`) a live row of another uid holds
 * here (`key-collision`); the greater birth fingerprint loses, as for uids.
 * Its origin gives it the next free key in a local `remint` frame, so the
 * held insert places on the next pass and every receiver folds the rename
 * into the insert it holds ({@link foldDisplayRemints}). A criterion's place on
 * its task is settled the same way (T16060, {@link placeClash}).
 *
 * Driven by the open conflicts, not by the uid re-key: a re-mint that fails
 * (a kill, `SQLITE_BUSY`) leaves the conflict open, and the next apply re-mints
 * it. A uid collision's K commits first, so receivers record its alias before
 * they meet the rename.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, stream and this replica.
 * @returns The re-mints made.
 */
export function remintLostKeyCollisions(db: DatabaseSync, opts: SettleOptions): DisplayRemint[] {
  if (!hasTable(db, '_sync_conflict')) return [];
  const open = db
    .prepare(
      `SELECT seq, txn_idx AS txnIdx, op_idx AS opIdx, tbl FROM _sync_conflict
        WHERE stream = ? AND kind = 'key-collision' AND resolved_at IS NULL`,
    )
    .all(opts.stream) as Array<{ seq: number; txnIdx: number; opIdx: number; tbl: string }>;
  const out: DisplayRemint[] = [];
  const settle = (move: () => DisplayRemint | null): void => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const frame = openCaptureFrame(db, 'remint', null);
      const done = move();
      finishCaptureFrame(db, frame);
      db.exec('COMMIT');
      if (done) out.push(done);
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  };
  const remint = (table: string, uid: string, fp: string): void =>
    settle(() =>
      remintDisplayKey(db, opts.scope, table, uid, fp, {
        stream: opts.stream,
        origin: opts.replica,
      }),
    );
  // An own loser placed under a held key takes its number now (T16060).
  for (const [table, spec] of Object.entries(DISPLAY_KEYS)) {
    if (!hasTable(db, table)) continue;
    const held = db
      .prepare(
        `SELECT ${q(UID_COLUMN)} AS uid, ${q(BIRTH_FP_COLUMN)} AS fp FROM main.${q(table)} WHERE substr(${q(spec.column)}, -${HELD_KEY_SUFFIX.length}) = ?`,
      )
      .all(HELD_KEY_SUFFIX) as Array<{ uid: string; fp: string }>;
    for (const r of held) remint(table, r.uid, r.fp);
  }
  // So does an own criterion parked off the place it lost.
  if (hasTable(db, CRITERIA)) {
    const parked = db
      .prepare(`SELECT uid, birth_fp AS fp FROM main.${CRITERIA} WHERE ordinal < 0`)
      .all() as Array<{ uid: string; fp: string | null }>;
    for (const r of parked) {
      if (r.fp && authoredFpHere(db, CRITERIA, r.fp, opts.replica)) {
        settle(() => moveCriterion(db, r.uid, opts.stream));
      }
    }
  }
  // Read under the keys the ops would take here: a rename can collide too.
  const defs = (table: string) => captureTableDef(db, opts.scope, table) ?? null;
  const staged = open.length > 0 ? foldDisplayRemints(db, stagedTxns(db, opts.stream), defs) : [];
  for (const c of open) {
    const col = displayKeyColumn(c.tbl);
    if (!col && c.tbl !== CRITERIA) continue;
    const st = staged.find((s) => s.key.seq === c.seq && s.key.txnIdx === c.txnIdx);
    const op = st?.txn.ops[c.opIdx];
    if (!col) {
      // A criterion under another's id is no question of its place.
      if (!st || !op || foreignKeyHolder(db, op) !== null) continue;
      const uid = placeClash(db, op, st.txn);
      const holder = uid === null ? null : placeOf(db, uid);
      if (!holder) continue;
      const own = placeOf(db, op.u);
      const child = op.a?.kind === undefined ? own?.child : op.a.kind === 'child_task';
      const fp = op.bfp ?? own?.fp;
      // A child makes room for a written criterion, else the greater fingerprint moves.
      const loses = holder.child === child ? !!fp && !!holder.fp && fp < holder.fp : holder.child;
      // Whoever placed it moves it, not who created it: only there is it sure to be live.
      if (!loses || !placedHere(db, opts.stream, holder.uid, opts.replica)) continue;
      settle(() => moveCriterion(db, holder.uid, opts.stream));
      continue;
    }
    const key = op?.a?.[col];
    if (!op?.bfp || typeof key !== 'string') continue;
    const holder = db
      .prepare(
        `SELECT ${q(UID_COLUMN)} AS uid, ${q(BIRTH_FP_COLUMN)} AS fp FROM main.${q(c.tbl)} WHERE ${q(col)} = ?`,
      )
      .get(key) as { uid: string | null; fp: string | null } | undefined;
    // Only the loser (the greater fingerprint) moves, and only by its origin.
    if (!holder?.uid || !holder.fp || holder.uid === op.u || !(op.bfp < holder.fp)) continue;
    if (!authoredFpHere(db, c.tbl, holder.fp, opts.replica)) continue;
    remint(c.tbl, holder.uid, holder.fp);
  }
  return out;
}

/** A decision re-mint this replica applied to a row it had placed (T13433). */
export interface DecisionKeyMove {
  readonly uid: string;
  readonly from: string;
  readonly to: string;
}

/**
 * Re-point this replica's own text references to decisions another origin
 * re-minted after this replica had placed them (T13433): evidence atoms and
 * page edges it wrote with `decision:<old>` meant the loser, while the old key
 * now names the winner everywhere. A local `remint` frame, so the rewrite
 * propagates; a move the apply rolled back (the row no longer has the new key)
 * is skipped. The caller seals.
 *
 * shortcut: the moves are collected in memory during one apply call, so a crash
 * between that apply's commit and this frame drops them; persist them if that
 * window matters.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, stream and this replica.
 * @param moves - Decision key moves applied in this call.
 * @returns Rows rewritten.
 */
export function repointOwnDecisionText(
  db: DatabaseSync,
  opts: SettleOptions,
  moves: readonly DecisionKeyMove[],
): number {
  let n = 0;
  for (const m of moves) {
    const live = db
      .prepare(`SELECT id FROM main.brain_decisions WHERE ${q(UID_COLUMN)} = ?`)
      .get(m.uid) as { id: string } | undefined;
    if (live?.id !== m.to) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      const frame = openCaptureFrame(db, 'remint', null);
      for (const k of Object.values(
        repointDecisionReferencesNative(db, m.from, m.to, opts.replica),
      )) {
        n += k;
      }
      finishCaptureFrame(db, frame);
      db.exec('COMMIT');
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }
  return n;
}

/**
 * Announce every re-key this replica applied to a loser it had placed
 * (T13399). The loser's origin draws the boundary for its own references with
 * its K; a replica the origin's insert reached before the winner's may also
 * have written references to the old uid that meant the loser. Receivers only
 * read a writer's references through an alias that writer drew, so this
 * replica re-states the re-key under its own name: an alias-only K in a local
 * `rekey` frame (it moves nothing here). The caller seals.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, stream and this replica.
 * @param nowIso - The time.
 * @returns The announcements captured.
 */
export function announcePlacedRekeys(
  db: DatabaseSync,
  opts: SettleOptions,
  nowIso: string,
): number {
  const owed = owedAnnouncements(db);
  if (owed.length === 0) return 0;
  let n = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const frame = openCaptureFrame(db, 'rekey', null);
    // Capture off: nothing can be announced, and the debt stays.
    if (frame !== null) {
      for (const a of owed) {
        const def = captureTableDef(db, opts.scope, a.table);
        if (def) n += captureRekeyAnnouncement(db, def, a.oldUid, a.newUid, a.oldBfp);
        markAliasAnnounced(db, a, nowIso);
      }
      finishCaptureFrame(db, frame);
    }
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
  return n;
}

// ---- Counter-key re-mint (T13405) ----------------------------------------

/*
 * Display-key re-mint for a settled uid collision (T13405; T12341 §6.4 step 7,
 * §9.2 origin rule).
 *
 * Counter keys (`T####`, `D####`, `SN-###`) are allocated locally, so two
 * offline stores can mint the same one. A uid collision on a minted table
 * whose uid hashes that key always shares it too: once the origin re-keys its
 * losing row (above), the held winner still collides on the key
 * (`key-collision`); two rows of different uids can share a key without any
 * uid collision as well. The origin of the losing row (the greater birth
 * fingerprint) re-mints its key in a local `remint` frame
 * ({@link remintLostKeyCollisions}, driven by the open conflict, so a failed
 * re-mint is retried): the next counter value above every key it holds
 * or has staged, written through the chokepoint with its local references
 * (child rows, supersession links, `decision:<id>` page nodes, edges and
 * evidence atoms). The capture triggers journal the rename as ordinary U ops.
 *
 * Receivers never allocate. A receiver holding the loser's insert behind the
 * key collision folds the origin's later rename U into that insert
 * ({@link foldDisplayRemints}), so it places under the new key and the U then
 * changes nothing; a receiver that had placed the loser applies the U like
 * any write, and the applier points its local references at the new key. Its
 * own text references to a re-minted decision (evidence atoms, page edges)
 * mean the loser too, so it re-points those in a local frame that propagates
 * ({@link repointOwnDecisionText}).
 *
 * `display-id-alias.ts` keeps the older authority-driven protocol
 * (`remintAuthority`, `remintTaskDisplayId`): it has no production caller, and
 * this origin re-mint is the one the journal runs.
 *
 * Authority: the origin, until a server path exists (T13404). The spec names
 * the server once a project syncs to the cloud.
 *
 * @task T13405
 */

/** A value an op carries in `a`. */
type OpValue = NonNullable<LedgerOp['a']>[string];

/** Page-node kinds named after a counter key, and the table of that key. */
const NODE_KINDS: Readonly<Record<string, string>> = {
  task: 'tasks_tasks',
  decision: 'brain_decisions',
};

/**
 * The local key column a held insert of `table` may take from its origin's
 * later rename (T13432): the counter keys, plus what is named after one and
 * renamed with it: the `decision:<id>` and `task:<id>` page nodes, and an
 * acceptance criterion, whose id derives from its task's (T16060).
 *
 * @param table - A sync-set table.
 * @returns The key column, or null.
 */
export function foldKeyColumn(table: string): string | null {
  return table === 'brain_page_nodes' || table === 'tasks_task_acceptance_criteria'
    ? 'id'
    : displayKeyColumn(table);
}

/** The table whose rows hold a place, unique per task, beside their own key. */
const CRITERIA = 'tasks_task_acceptance_criteria';

/** A criterion and the place it holds on its task (T16060). */
export interface CriterionPlace {
  readonly uid: string;
  /** The task's uid. */
  readonly parent: string;
  readonly ordinal: number;
  /** Whether it stands for a child task: `cleo add` places it, no person does. */
  readonly child: boolean;
  readonly fp: string | null;
}

const PLACE = `SELECT c.uid, t.uid AS parent, c.ordinal, c.kind = 'child_task' AS child, c.birth_fp AS fp
  FROM main.${CRITERIA} c JOIN main.tasks_tasks t ON t.id = c.task_id`;

type PlaceRow = Omit<CriterionPlace, 'child'> & { child: number };

/** The place the live criterion `uid` holds, or null. */
function placeOf(db: DatabaseSync, uid: string): CriterionPlace | null {
  const row = db.prepare(`${PLACE} WHERE c.uid = ?`).get(uid) as PlaceRow | undefined;
  return row ? { ...row, child: row.child === 1 } : null;
}

/** Map key of a place. */
const placeKey = (at: { readonly parent: string; readonly ordinal: number }): string =>
  `${at.parent}\u0000${at.ordinal}`;

/**
 * The places the criteria `ops` write hold here, by {@link placeKey}: what a
 * rewind of those ops keeps a claim on.
 *
 * @param db - The store, before the rewind.
 * @param ops - The ops about to be rewound.
 * @returns The places.
 */
export function placeClaims(
  db: DatabaseSync,
  ops: readonly LedgerOp[],
): ReadonlyMap<string, CriterionPlace> {
  return new Map(
    ops.flatMap((op) => {
      const at = op.t === CRITERIA ? placeOf(db, op.u) : null;
      return at ? [[placeKey(at), at] as const] : [];
    }),
  );
}

/**
 * The criterion that holds the place `op` gives its own, or null (T16060).
 * Two devices that each add a child to one task offline take the same place;
 * the later insert waits like one whose number is taken, instead of being
 * voided by the UNIQUE index. A clash between two written criteria is an edit
 * conflict and stays one, unless a re-mint made the move.
 *
 * @param db - The store.
 * @param op - An insert or update.
 * @param txn - Its transaction: a holder it moves or deletes is not in the way.
 * @param claims - Places of own rows a rewind took out for now.
 * @returns The holder's uid, or null.
 */
export function placeClash(
  db: DatabaseSync,
  op: LedgerOp,
  txn: { readonly kind: string; readonly ops: readonly LedgerOp[] },
  claims?: ReadonlyMap<string, CriterionPlace>,
): string | null {
  const ordinal = op.a?.ordinal;
  if (op.t !== CRITERIA || (op.o !== 'I' && op.o !== 'U') || typeof ordinal !== 'number') {
    return null;
  }
  const own = placeOf(db, op.u);
  const parent = op.a?.task_id ?? own?.parent;
  if (typeof parent !== 'string') return null;
  const live = db
    .prepare(`${PLACE} WHERE t.uid = ? AND c.ordinal = ? AND c.uid <> ?`)
    .get(parent, ordinal, op.u) as PlaceRow | undefined;
  const holder = live
    ? { uid: live.uid, child: live.child === 1 }
    : claims?.get(placeKey({ parent, ordinal }));
  if (!holder || holder.uid === op.u) return null;
  const child = op.a?.kind === undefined ? own?.child : op.a.kind === 'child_task';
  if (!child && !holder.child && txn.kind !== 'remint') return null;
  const leaves = txn.ops.some(
    (o) =>
      o.t === CRITERIA && o.u === holder.uid && (o.o === 'D' || typeof o.a?.ordinal === 'number'),
  );
  return leaves ? null : holder.uid;
}

/**
 * Whether this replica, or one it succeeded, last wrote the place of the live
 * criterion `uid`: the replica of the ordinal's field HLC, else the row HLC.
 */
function placedHere(db: DatabaseSync, stream: string, uid: string, replica: string): boolean {
  const meta = readRowMetaFull(db, CRITERIA, uid);
  if (!meta) return true; // never replicated: a local row
  const fields: Record<string, string> = meta.fhlc ? JSON.parse(meta.fhlc) : {};
  const writer = parseHlc(fields.ordinal ?? meta.hlc).replica;
  return (
    writer === replica ||
    (hasTable(db, '_sync_retired') &&
      db
        .prepare(
          `WITH RECURSIVE heir (id) AS (
             SELECT ? UNION SELECT r.successor FROM _sync_retired r JOIN heir ON r.replica_id = heir.id
              WHERE r.stream = ?)
           SELECT 1 FROM heir WHERE id = ?`,
        )
        .get(writer, stream, replica) !== undefined)
  );
}

/** PLACE WRITER ONLY: move a criterion that lost its place to the next free one. */
function moveCriterion(db: DatabaseSync, uid: string, stream: string): DisplayRemint | null {
  const at = placeOf(db, uid);
  if (!at) return null;
  const to = moveAcOrdinalNative(db, uid, stagedPlaces(db, stream, at.parent));
  return {
    table: CRITERIA,
    uid,
    fromKey: String(at.ordinal),
    toKey: String(to),
    rewritten: { [`${CRITERIA}.ordinal`]: 1 },
  };
}

/**
 * Whether a transaction moves a row to another counter key, or a criterion
 * off a place it lost: an origin's re-mint. The new key was allocated above
 * every key the store had seen, so it is never taken back by a rewind (T16060).
 *
 * @param txn - The transaction's kind and ops.
 * @returns True for a re-mint.
 */
export function isDisplayRename(txn: {
  readonly kind: string;
  readonly ops: readonly LedgerOp[];
}): boolean {
  return txn.ops.some((o) => {
    if (o.o !== 'U') return false;
    const col = displayKeyColumn(o.t);
    if (col !== null) return typeof o.a?.[col] === 'string';
    return txn.kind === 'remint' && o.t === CRITERIA && typeof o.a?.ordinal === 'number';
  });
}

/**
 * `ops` under the keys later re-mints of the same origin gave their rows
 * (T16060): an insert takes every column a re-mint wrote, an update only the
 * columns it writes itself; the latest re-mint wins. The re-mints still apply
 * after it, and then change nothing.
 *
 * @param ops - A transaction's ops.
 * @param renames - The ops of the origin's later re-mints, in order.
 * @returns `ops` itself when no re-mint touches its rows.
 */
export function underLaterKeys(
  ops: readonly LedgerOp[],
  renames: Iterable<readonly LedgerOp[]>,
): readonly LedgerOp[] {
  const later = new Map<string, { readonly bfp: string | undefined; readonly a: LedgerOp['a'] }>();
  for (const rename of renames) {
    for (const u of rename) {
      if (u.o !== 'U' || !u.a) continue;
      const k = `${u.t}\u0000${u.u}`;
      later.set(k, { bfp: u.bfp, a: { ...later.get(k)?.a, ...u.a } });
    }
  }
  if (later.size === 0) return ops;
  let changed = false;
  const out = ops.map((op) => {
    const to = later.get(`${op.t}\u0000${op.u}`);
    if (!to?.a || !op.a || (to.bfp && op.bfp && to.bfp !== op.bfp)) return op;
    const own = op.a;
    const set = Object.entries(to.a).filter(([col]) => op.o === 'I' || col in own);
    if (set.length === 0) return op;
    changed = true;
    return { ...op, a: { ...own, ...Object.fromEntries(set) } };
  });
  return changed ? out : ops;
}

/**
 * `ops` with each criterion at the place the newest later write gave it, on any
 * device (T16060). While a row waits for its place, a later move of it waits
 * behind it, and the device that placed it may see no clash any more, so
 * nobody would settle it. A row deleted later goes to the negative place until
 * its delete applies. The later writes still apply after it.
 *
 * @param ops - A transaction's ops.
 * @param later - The ops of every later staged transaction.
 * @returns `ops` itself when no later write moves its criteria.
 */
function underLaterPlaces(
  ops: readonly LedgerOp[],
  later: Iterable<readonly LedgerOp[]>,
): readonly LedgerOp[] {
  const newest = new Map<string, LedgerOp>();
  for (const batch of later) {
    for (const o of batch) {
      if (o.t !== CRITERIA || (o.o !== 'D' && typeof o.a?.ordinal !== 'number')) continue;
      const seen = newest.get(o.u);
      if (!seen || seen.h < o.h) newest.set(o.u, o);
    }
  }
  let changed = false;
  const out = ops.map((op) => {
    const ordinal = op.t === CRITERIA ? op.a?.ordinal : undefined;
    const to = newest.get(op.u);
    if (typeof ordinal !== 'number' || !to || to.h <= op.h) return op;
    if (to.bfp && op.bfp && to.bfp !== op.bfp) return op;
    changed = true;
    return { ...op, a: { ...op.a, ordinal: to.o === 'D' ? -ordinal : (to.a?.ordinal ?? ordinal) } };
  });
  return changed ? out : ops;
}

/**
 * OWN OPS: place an insert that lost its counter key to a live row under a
 * held key instead of refusing it (T16060), with what is named after the key:
 * its page node, its criteria's derived ids and its parent's child criterion.
 * A criterion that lost its place on the task is parked at the negative place.
 * {@link remintLostKeyCollisions} then gives the row its new number. Stores
 * that refused such an insert before this existed recover the same way.
 *
 * @param db - The store.
 * @param ops - The ops of a transaction this replica authored.
 * @returns `ops` itself when none lost its key.
 */
export function underHeldKeys(db: DatabaseSync, ops: readonly LedgerOp[]): readonly LedgerOp[] {
  const lost = new Map<string, string>(); // row -> the key it lost
  for (const op of ops) {
    const col = op.o === 'I' ? displayKeyColumn(op.t) : null;
    const key = col ? op.a?.[col] : undefined;
    if (!col || typeof key !== 'string' || !op.bfp) continue;
    const holder = db
      .prepare(
        `SELECT ${q(UID_COLUMN)} AS uid, ${q(BIRTH_FP_COLUMN)} AS fp FROM main.${q(op.t)} WHERE ${q(col)} = ?`,
      )
      .get(key) as { uid: string | null; fp: string | null } | undefined;
    if (holder?.fp && holder.uid !== op.u && holder.fp < op.bfp) {
      lost.set(`${op.t}\u0000${op.u}`, key);
    }
  }
  const keyOf = (table: string, uid: string): string | null =>
    (
      db.prepare(`SELECT id FROM main.${q(table)} WHERE ${q(UID_COLUMN)} = ?`).get(uid) as
        | { id: string }
        | undefined
    )?.id ?? null;
  /** The key the row (table, uid) lost: in these ops, or in an earlier transaction. */
  const lostBy = (table: string, uid: string): string | null => {
    const here = lost.get(`${table}\u0000${uid}`);
    if (here !== undefined) return here;
    const id = keyOf(table, uid);
    return id?.endsWith(HELD_KEY_SUFFIX) ? id.slice(0, -HELD_KEY_SUFFIX.length) : null;
  };
  const isLost = (table: string, key: string): boolean =>
    [...lost].some(([row, k]) => k === key && row.startsWith(`${table}\u0000`)) ||
    db.prepare(`SELECT 1 FROM main.${q(table)} WHERE id = ?`).get(key + HELD_KEY_SUFFIX) !==
      undefined;
  let changed = false;
  const out = ops.map((op) => {
    if (op.o !== 'I' || !op.a) return op;
    const set: Record<string, OpValue> = {};
    const col = displayKeyColumn(op.t);
    const key = lost.get(`${op.t}\u0000${op.u}`);
    if (col && key !== undefined) {
      set[col] = key + HELD_KEY_SUFFIX;
    } else if (op.t === 'brain_page_nodes' && typeof op.a.id === 'string') {
      const [kind = '', name = ''] = op.a.id.split(':', 2);
      const table = NODE_KINDS[kind];
      if (table && hasTable(db, table) && isLost(table, name)) set.id = op.a.id + HELD_KEY_SUFFIX;
    } else if (op.t === 'tasks_task_acceptance_criteria' && typeof op.a.task_id === 'string') {
      const { id, task_id: owner, kind, text, source_key: source, ordinal: place } = op.a;
      if (typeof place === 'number' && placeClash(db, op, { kind: 'write', ops }) !== null) {
        set.ordinal = -place;
      }
      const lostOwner = lostBy('tasks_tasks', owner);
      const ownerKey = lostOwner ?? keyOf('tasks_tasks', owner);
      const child = typeof source === 'string' && source.startsWith('child:') ? source : null;
      const childLost = child !== null && isLost('tasks_tasks', child.slice('child:'.length));
      if (lostOwner !== null || childLost) {
        const newSource = childLost ? child + HELD_KEY_SUFFIX : source;
        const identity = (s: OpValue | undefined): string =>
          String((kind === 'text' ? text : s) ?? '');
        if (childLost) set.source_key = child + HELD_KEY_SUFFIX;
        // The re-mint re-derives an id only when it derives from the key it moves off.
        if (ownerKey !== null && id === buildAcRowId(ownerKey, identity(source))) {
          set.id = buildAcRowId(
            lostOwner !== null ? lostOwner + HELD_KEY_SUFFIX : ownerKey,
            identity(newSource),
          );
        }
      }
    }
    if (Object.keys(set).length === 0) return op;
    changed = true;
    return { ...op, a: { ...op.a, ...set } };
  });
  return changed ? out : ops;
}

/**
 * The uid of another row that holds the counter key (or a key named after
 * one, {@link foldKeyColumn}) `op` writes, or null.
 *
 * @param db - The store.
 * @param op - An insert or update.
 * @param claims - Keys of own rows a rewind took out for now, by {@link keyClaim}.
 */
export function foreignKeyHolder(
  db: DatabaseSync,
  op: LedgerOp,
  claims?: ReadonlyMap<string, string>,
): string | null {
  const col = op.o === 'I' || op.o === 'U' ? foldKeyColumn(op.t) : null;
  const key = col ? op.a?.[col] : undefined;
  if (!col || typeof key !== 'string') return null;
  const live = db
    .prepare(`SELECT ${q(UID_COLUMN)} AS uid FROM main.${q(op.t)} WHERE ${q(col)} = ?`)
    .get(key) as { uid: string | null } | undefined;
  const uid = live?.uid ?? claims?.get(keyClaim(op.t, key)) ?? null;
  return uid === op.u ? null : uid;
}

/** Map key of a claim on `key` in `table`. */
export function keyClaim(table: string, key: string): string {
  return `${table}\u0000${key}`;
}

/** The counter value of `key` under `spec`, or 0 when it is not one. */
function counterOf(spec: DisplayKeyTable, key: OpValue | string | null | undefined): number {
  if (typeof key !== 'string' || !key.startsWith(spec.prefix)) return 0;
  const digits = key.slice(spec.prefix.length);
  return /^[0-9]+$/.test(digits) ? Number(digits) : 0;
}

/** Every op staged for `stream`, or for any stream when null; none without the inbox. */
function stagedOps(db: DatabaseSync, stream: string | null): LedgerOp[] {
  const streams = !hasTable(db, '_sync_inbox')
    ? []
    : stream !== null
      ? [stream]
      : (
          db.prepare('SELECT DISTINCT stream FROM _sync_inbox').all() as Array<{ stream: string }>
        ).map((r) => r.stream);
  return streams.flatMap((name) => stagedTxns(db, name).flatMap((st) => st.txn.ops));
}

/** The criterion ordinals staged transactions take on the task `parentUid`: inserts and moves. */
function stagedPlaces(db: DatabaseSync, stream: string | null, parentUid: string): number[] {
  const parents = new Map<string, OpValue | undefined>(
    (
      db
        .prepare(
          `SELECT c.uid FROM main.tasks_task_acceptance_criteria c JOIN main.tasks_tasks t ON t.id = c.task_id
            WHERE t.uid = ?`,
        )
        .all(parentUid) as Array<{ uid: string }>
    ).map((c) => [c.uid, parentUid]),
  );
  return stagedOps(db, stream).flatMap((op) => {
    if (op.t !== 'tasks_task_acceptance_criteria' || !op.a) return [];
    if (op.a.task_id !== undefined) parents.set(op.u, op.a.task_id);
    const { ordinal } = op.a;
    return parents.get(op.u) === parentUid && typeof ordinal === 'number' ? [ordinal] : [];
  });
}

/**
 * The next counter key of `table` above every key it holds and every key a
 * staged transaction would write, so the re-mint never lands on a row that is
 * still held in the inbox.
 */
function allocateDisplayKey(db: DatabaseSync, table: string, stream: string | null): string {
  const spec = DISPLAY_KEYS[table];
  // @sync-invariant none:input-shape callers pass only tables from DISPLAY_KEYS
  if (!spec) throw new Error(`display key: ${table} has no counter key`);
  const col = `"${spec.column}"`;
  let floor = 0;
  for (const r of db
    .prepare(`SELECT ${col} AS k FROM main."${table}" WHERE substr(${col}, 1, ?) = ?`)
    .all(spec.prefix.length, spec.prefix) as Array<{ k: string | null }>) {
    floor = Math.max(floor, counterOf(spec, r.k));
  }
  // Keys staged for this stream (every stream when `stream` is null: a local
  // re-key, T14324) are taken too.
  for (const op of stagedOps(db, stream)) {
    if (op.t === table && op.a) floor = Math.max(floor, counterOf(spec, op.a[spec.column]));
  }
  const next =
    table === 'tasks_tasks' ? (advanceTaskIdSequence(db, floor) ?? floor + 1) : floor + 1;
  return `${spec.prefix}${String(next).padStart(spec.width, '0')}`;
}

/**
 * Every column holding a task display id that a re-mint must rewrite: the
 * declared references, plus `brain_task_observations.task_id`, which holds a
 * task id without a declaration on stores where that table is not synced
 * (T13433; #2034 declares it, and the Map key keeps one entry).
 */
function taskKeyColumns(db: DatabaseSync): ReturnType<typeof taskReferenceColumns> {
  const cols = taskReferenceColumns(db);
  const has =
    hasTable(db, 'brain_task_observations') &&
    !cols.some((c) => c.table === 'brain_task_observations' && c.column === 'task_id');
  return has
    ? [...cols, { table: 'brain_task_observations', column: 'task_id', jsonArray: false }]
    : cols;
}

/** When the stream first placed the row that holds `key` here (epoch ms), or null when unknown. */
function landedAt(db: DatabaseSync, table: string, key: string): number | null {
  if (!hasTable(db, '_sync_inbox')) return null;
  const row = db
    .prepare(
      `SELECT min(i.applied_at) AS at FROM _sync_inbox i, main.${q(table)} r
        WHERE r.id = ? AND i.applied_at IS NOT NULL AND instr(i.txn_json, r.uid) > 0`,
    )
    .get(key) as { at: string | null };
  return row.at === null ? null : Date.parse(row.at);
}

/** A re-mint the origin made. */
export interface DisplayRemint {
  readonly table: string;
  readonly uid: string;
  readonly fromKey: string;
  readonly toKey: string;
  /** Rows rewritten per `table.column`, the row itself included. */
  readonly rewritten: Readonly<Record<string, number>>;
}

/**
 * ORIGIN ONLY: give the row (`table`, `uid`) a fresh counter key and point its
 * local references at it. Call inside the caller's transaction and capture
 * frame; it defers foreign keys for that transaction.
 *
 * @param db - The store.
 * @param scope - Its scope.
 * @param table - A table with a counter key ({@link displayKeyColumn}).
 * @param uid - The losing row's (new) uid.
 * @param birthFp - Its birth fingerprint.
 * @param opts - The stream (for staged keys; null takes every staged stream),
 *   this replica (the alias origin, null when the store has none), and why the
 *   key moved (default `collision-remint`; a legacy re-key passes `manual`).
 * @returns The re-mint, or null when the row is gone.
 */
export function remintDisplayKey(
  db: DatabaseSync,
  scope: TableScope,
  table: string,
  uid: string,
  birthFp: string,
  opts: {
    readonly stream: string | null;
    readonly origin: string | null;
    readonly reason?: DisplayIdAliasReason;
  },
): DisplayRemint | null {
  const spec = DISPLAY_KEYS[table];
  if (!spec) return null;
  const row = db
    .prepare(`SELECT "${spec.column}" AS k FROM main."${table}" WHERE "${UID_COLUMN}" = ?`)
    .get(uid) as { k: string | null } | undefined;
  if (!row?.k) return null;
  const fromKey = row.k;
  // The number the row was created with: a held key is never shown or aliased.
  const shownKey = fromKey.endsWith(HELD_KEY_SUFFIX)
    ? fromKey.slice(0, -HELD_KEY_SUFFIX.length)
    : fromKey;
  const toKey = allocateDisplayKey(db, table, opts.stream);
  // A recovered row's edges and evidence still name the number it lost: those
  // this device wrote before the winner's row came (T16060).
  const lostAt = shownKey === fromKey ? null : landedAt(db, table, shownKey);
  db.exec('PRAGMA defer_foreign_keys = ON');
  let rewritten: Record<string, number>;
  if (table === 'tasks_tasks') {
    rewritten = {
      'tasks_tasks.id': 1,
      ...renameTaskDisplayIdNative(db, uid, toKey, taskKeyColumns(db)).rewritten,
      ...repointPageNodeNative(
        db,
        `task:${fromKey}`,
        `task:${toKey}`,
        opts.origin ?? undefined,
        true,
      ),
    };
    if (lostAt !== null && opts.origin !== null) {
      for (const [k, n] of Object.entries(
        repointPageNodeNative(db, `task:${shownKey}`, `task:${toKey}`, opts.origin, false, lostAt),
      )) {
        rewritten[k] = (rewritten[k] ?? 0) + n;
      }
    }
    const places = moveChildAcOrdinalNative(db, toKey, (parentUid) =>
      stagedPlaces(db, opts.stream, parentUid),
    );
    if (places > 0) rewritten['tasks_task_acceptance_criteria.ordinal'] = places;
  } else {
    rewritten = renameBrainDisplayKeyNative(
      db,
      table as 'brain_decisions' | 'brain_sticky_notes',
      uid,
      fromKey,
      toKey,
    );
    if (table === 'brain_decisions') {
      for (const [k, n] of Object.entries(
        // A store with no replica (null origin) wrote every reference itself.
        repointDecisionReferencesNative(db, fromKey, toKey, opts.origin ?? undefined, true),
      )) {
        rewritten[k] = (rewritten[k] ?? 0) + n;
      }
      if (lostAt !== null && opts.origin !== null) {
        for (const [k, n] of Object.entries(
          repointDecisionReferencesNative(db, shownKey, toKey, opts.origin, false, lostAt),
        )) {
          rewritten[k] = (rewritten[k] ?? 0) + n;
        }
      }
    }
  }
  // The portable display alias lets `T0001` still resolve (project store only).
  if (scope === 'project' && hasTable(db, 'tasks_display_id_aliases')) {
    recordDisplayIdAlias(db, {
      table,
      displayId: shownKey,
      entityUid: uid,
      entityBirthFp: birthFp,
      reason: opts.reason ?? 'collision-remint',
      origin: opts.origin,
    });
  }
  return { table, uid, fromKey: shownKey, toKey, rewritten };
}

/**
 * RECEIVER: fold an origin's re-mint into the insert it held (module doc).
 * A transaction that writes a counter key (or a key named after one, or a
 * criterion's place) a live row of another uid holds here is read under the
 * keys the same origin's later staged re-mints gave its rows
 * ({@link underLaterKeys}), and at the places any later write gave them
 * ({@link underLaterPlaces}). Those writes still apply (and change nothing). Pure over `staged`; reads the store.
 *
 * @param db - The store.
 * @param staged - Staged transactions in stream order (aliases followed).
 * @param defs - Capture definitions by table.
 * @param following - Later windows, read only for a collision.
 * @returns `staged`, with folded inserts replaced.
 */
export function foldDisplayRemints(
  db: DatabaseSync,
  staged: readonly StagedTxn[],
  defs: (table: string) => CaptureTableDef | null,
  following?: () => Iterable<StagedTxn>,
): StagedTxn[] {
  const out = [...staged];
  for (const [i, st] of staged.entries()) {
    const taken = st.txn.ops.some(
      (op) =>
        defs(op.t) && (foreignKeyHolder(db, op) !== null || placeClash(db, op, st.txn) !== null),
    );
    if (!taken) continue;
    function* laterOps(want: (l: StagedTxn) => boolean) {
      for (const l of staged.slice(i + 1)) if (want(l)) yield l.txn.ops;
      if (!following) return;
      for (const l of following()) if (want(l)) yield l.txn.ops;
    }
    const ops = underLaterPlaces(
      underLaterKeys(
        st.txn.ops,
        laterOps((l) => l.replicaId === st.replicaId && isDisplayRename(l.txn)),
      ),
      laterOps(() => true),
    );
    if (ops !== st.txn.ops) out[i] = { ...st, txn: { ...st.txn, ops: [...ops] } };
  }
  return out;
}

/**
 * Local columns that reference `table` by `keyColumn` (T13405): every
 * sync-set table's declared reference to it, with that table's uid.
 *
 * @param db - The store.
 * @param defs - Capture definitions by table.
 * @param table - The re-keyed table.
 * @param keyColumn - Its key column.
 * @returns The referencing (table, column) pairs.
 */
export function displayKeyReferrers(
  db: DatabaseSync,
  defs: (table: string) => CaptureTableDef | null,
  table: string,
  keyColumn: string,
): Array<{ readonly table: string; readonly column: string }> {
  const out: Array<{ table: string; column: string }> = [];
  const tables = db
    .prepare("SELECT name FROM main.sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    const def = defs(name);
    if (!def) continue;
    for (const [column, target] of def.refs) {
      if (target.table === table && target.key === keyColumn) out.push({ table: name, column });
    }
  }
  return out;
}

/**
 * Point the columns of tables OUTSIDE the sync set that hold a moved task id
 * at its new id (T13405). They carry no capture and no uid (derived or
 * local-only tables such as the acceptance projections), so the write API
 * cannot reach them, and their foreign keys would otherwise fail at commit.
 *
 * @param db - The project store.
 * @param defs - Capture definitions by table (null outside the sync set).
 * @param fromId - The task's old display id.
 * @param toId - Its new display id.
 * @returns Rows rewritten per `table.column`.
 */
export function followLocalTaskRefs(
  db: DatabaseSync,
  defs: (table: string) => CaptureTableDef | null,
  fromId: string,
  toId: string,
): Record<string, number> {
  const local = taskKeyColumns(db).filter((r) => defs(r.table) === null);
  return local.length > 0 ? rewriteTaskIdReferencesNative(db, local, fromId, toId) : {};
}
