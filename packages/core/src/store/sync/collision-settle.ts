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
import type { AcRow, TableScope } from '@cleocode/contracts';
import type { LedgerOp } from '@cleocode/contracts/ledger';
import {
  acItemToText,
  buildAcRowId,
  evidenceBoundSourceKey,
  staleIdHolder,
} from '../../tasks/ac-identity.js';
import { acceptanceOfRows, childOfText, storedAcceptance } from '../converters.js';
import {
  type DisplayIdAliasReason,
  recordDisplayIdAlias,
  rekeyRowUid,
  taskReferenceColumns,
} from '../display-id-alias.js';
import { mintRowUid } from '../row-identity.js';
import {
  BIRTH_FP_COLUMN,
  CRITERIA,
  DISPLAY_KEYS,
  type DisplayKeyTable,
  displayKeyColumn,
  HELD_KEY_SUFFIX,
  placeOf,
  rowIdentitySpec,
  UID_COLUMN,
} from '../row-identity-registry.js';
import {
  advanceTaskIdSequence,
  insertIdentityRowNative,
  moveAcOrdinalNative,
  renameBrainDisplayKeyNative,
  renameTaskDisplayIdNative,
  repointDecisionReferencesNative,
  repointEarlierLinksNative,
  repointPageNodeNative,
  rewriteTaskIdReferencesNative,
  setRowUidNative,
} from '../sqlite-data-accessor.js';
import { wireToSql } from './apply/write-api.js';
import {
  type CaptureTableDef,
  captureRekeyAnnouncement,
  captureTableDef,
  finishCaptureFrame,
  openCaptureFrame,
} from './capture.js';
import { type StagedTxn, stagedTxns } from './inbox.js';
import { heirOf } from './retire.js';
import { fieldHlcsOf, readRowMetaFull } from './row-meta.js';
import { hasTable } from './schema.js';
import { journaledRowImage } from './sealer.js';
import {
  followUidAliases,
  markAliasAnnounced,
  owedAnnouncements,
  PAGE_NODES,
  recordUidAlias,
} from './uid-alias.js';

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
 * Whether this replica, or one it succeeded, sealed the insert of a `table`
 * row born with `fp`, under any uid (T13431): a re-keyed loser keeps its birth
 * fingerprint, not its uid.
 */
function authoredFpHere(db: DatabaseSync, table: string, fp: string, opts: SettleOptions): boolean {
  const authors: Array<{ replica: string }> = [];
  if (hasTable(db, '_sync_authored')) {
    authors.push(
      ...(db
        .prepare('SELECT DISTINCT replica FROM _sync_authored WHERE tbl = ? AND bfp = ?')
        .all(table, fp) as Array<{ replica: string }>),
    );
  }
  if (hasTable(db, '_sync_op')) {
    authors.push(
      ...(db
        .prepare(
          `SELECT DISTINCT t.replica FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
            WHERE o.tbl = ? AND o.o = 'I' AND json_extract(o.body, '$.bfp') = ?`,
        )
        .all(table, fp) as Array<{ replica: string }>),
    );
  }
  return authors.some((a) => heirOf(db, opts.stream, a.replica) === opts.replica);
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
 * into the insert it holds ({@link foldDisplayRemints}). A criterion parked off
 * its place gets the next free one from the device that sees it (T16060).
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
        WHERE stream = ? AND kind IN ('key-collision', 'uid-collision') AND resolved_at IS NULL`,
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
  // A parked criterion takes the next free place, on whichever device sees the
  // clash: the one that placed it may never come back. Two devices that move
  // it merge like any two edits, the newest place wins.
  for (const uid of parkedCriteria(db)) settle(() => moveCriterion(db, uid));
  // Read under the keys the ops would take here: a rename can collide too.
  const defs = (table: string) => captureTableDef(db, opts.scope, table) ?? null;
  const staged = open.length > 0 ? foldDisplayRemints(db, stagedTxns(db, opts.stream), defs) : [];
  // Every staged key, not only the open conflicts: a transaction that waits for
  // another reason shows no clash yet, and the one it waits for may need this move.
  for (const op of staged.flatMap((st) => st.txn.ops)) {
    const col = op.o === 'I' || op.o === 'U' ? displayKeyColumn(op.t) : null;
    const key = col ? op.a?.[col] : undefined;
    if (!col || !op.bfp || typeof key !== 'string') continue;
    const holder = db
      .prepare(
        `SELECT ${q(UID_COLUMN)} AS uid, ${q(BIRTH_FP_COLUMN)} AS fp FROM main.${q(op.t)} WHERE ${q(col)} = ?`,
      )
      .get(key) as { uid: string | null; fp: string | null } | undefined;
    // Only the loser (the greater fingerprint) moves, and only by its origin.
    if (!holder?.uid || !holder.fp || holder.uid === op.u || !(op.bfp < holder.fp)) continue;
    const def = defs(op.t);
    if (def && outdated(db, def, op, col)) continue;
    if (!authoredFpHere(db, op.t, holder.fp, opts)) continue;
    if (edgeStillHeld(db, op.t, key)) continue;
    remint(op.t, holder.uid, holder.fp);
  }
  return out;
}

/**
 * Whether a link this replica wrote to the row with `key` is still held out of
 * its table, not yet sequenced (T16251). It names the key it was written with,
 * and a re-mint only takes along the links it finds. Its own echo puts it back,
 * so the row waits for that to move.
 */
function edgeStillHeld(db: DatabaseSync, table: string, key: string): boolean {
  const kind = Object.keys(NODE_KINDS).find((k) => NODE_KINDS[k] === table);
  if (!kind || !hasTable(db, '_sync_row_undo')) return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM _sync_row_undo h JOIN _sync_op o ON o.txn = h.txn AND o.idx = h.idx
          WHERE h.held_at IS NOT NULL AND o.o = 'I'
            AND ((o.tbl = 'brain_page_edges'
                  AND ?1 IN (json_extract(o.body, '$.a.from_id'), json_extract(o.body, '$.a.to_id')))
              OR (o.tbl = 'brain_memory_links' AND ?1 = json_extract(o.body, '$.a.memory_type')
                  || ':' || json_extract(o.body, '$.a.memory_id')))
            AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = o.txn) LIMIT 1`,
      )
      .get(`${kind}:${key}`) !== undefined
  );
}

/** A decision re-mint this replica applied to a row it had placed (T13433). */
export interface DecisionKeyMove {
  readonly uid: string;
  readonly from: string;
  readonly to: string;
}

/**
 * Make one row of two page nodes that stand for the same thing (T16251). Every
 * device derives the nodes of what it holds, so two devices give one node id
 * two uids, and the insert of the other one waits here for the id. The node
 * with the smaller birth fingerprint keeps its uid and fingerprint; the other
 * becomes that row: a waiting insert through a uid alias, a local row in a
 * `rekey` frame the next push publishes. The insert then merges into the row
 * column by column, like any two writes. Each device decides this alone and
 * alike, so nothing waits for the device that made the node.
 *
 * A `task:` or `decision:` node whose number two rows still claim is left to
 * the re-mint, which renames the node of the row that loses the number.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, stream and this replica.
 * @param nowIso - The time.
 * @returns How many nodes were united.
 */
export function uniteDerivedNodes(db: DatabaseSync, opts: SettleOptions, nowIso: string): number {
  if (!hasTable(db, '_sync_conflict')) return 0;
  const open = db
    .prepare(
      `SELECT 1 FROM _sync_conflict
        WHERE stream = ? AND kind = 'key-collision' AND tbl = ? AND resolved_at IS NULL LIMIT 1`,
    )
    .get(opts.stream, PAGE_NODES);
  if (open === undefined) return 0;
  const defs = (table: string) => captureTableDef(db, opts.scope, table) ?? null;
  const read = (): StagedTxn[] =>
    foldDisplayRemints(
      db,
      stagedTxns(db, opts.stream).map((st) => followUidAliases(db, st, defs)),
      defs,
    );
  const at = db.prepare(
    `SELECT ${q(UID_COLUMN)} AS uid, ${q(BIRTH_FP_COLUMN)} AS fp FROM main.${PAGE_NODES} WHERE id = ?`,
  );
  const clash = (staged: readonly StagedTxn[]) => {
    for (const st of staged) {
      for (const op of st.txn.ops) {
        const id = op.o === 'I' && op.t === PAGE_NODES && op.bfp ? op.a?.id : undefined;
        if (typeof id !== 'string' || !op.bfp || numberClaimed(db, staged, id)) continue;
        const here = at.get(id) as { uid: string | null; fp: string | null } | undefined;
        if (!here?.uid || !here.fp || here.uid === op.u) continue;
        return {
          here: { uid: here.uid, fp: here.fp },
          there: { uid: op.u, fp: op.bfp },
          origin: st.replicaId,
          hlc: op.h,
        };
      }
    }
    return null;
  };
  let n = 0;
  for (let c = clash(read()); c !== null; c = clash(read())) {
    const { here, there } = c;
    const stays = here.fp < there.fp || (here.fp === there.fp && here.uid < there.uid);
    const [keep, move] = stays ? [here, there] : [there, here];
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!stays) {
        const frame = openCaptureFrame(db, 'rekey', null);
        setRowUidNative(db, PAGE_NODES, move.uid, move.fp, keep.uid, keep.fp);
        finishCaptureFrame(db, frame);
      }
      recordUidAlias(
        db,
        {
          table: PAGE_NODES,
          oldUid: move.uid,
          oldBfp: move.fp,
          newUid: keep.uid,
          newBfp: keep.fp,
          origin: stays ? c.origin : opts.replica,
          hlc: c.hlc,
        },
        nowIso,
      );
      db.exec('COMMIT');
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
    n += 1;
  }
  return n;
}

/** Whether two rows claim the counter key the node `id` is named after: one here, one staged. */
function numberClaimed(db: DatabaseSync, staged: readonly StagedTxn[], id: string): boolean {
  const [kind = '', key = ''] = id.split(':', 2);
  const table = NODE_KINDS[kind];
  const col = table ? displayKeyColumn(table) : null;
  if (!table || !col || !hasTable(db, table)) return false;
  const here = db
    .prepare(
      `SELECT ${q(UID_COLUMN)} AS uid, ${q(BIRTH_FP_COLUMN)} AS fp FROM main.${q(table)} WHERE ${q(col)} = ?`,
    )
    .get(key) as { uid: string | null; fp: string | null } | undefined;
  if (here === undefined) return false;
  // Two rows of one second share a uid: the fingerprint tells them apart.
  const other = (o: LedgerOp): boolean =>
    o.u !== here.uid || (o.bfp !== undefined && here.fp !== null && o.bfp !== here.fp);
  return staged.some((st) =>
    st.txn.ops.some((o) => o.t === table && o.a?.[col] === key && other(o)),
  );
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

/** Tables whose rows tie a decision to something by its number, under a natural key. */
export const TIE_TABLES: ReadonlySet<string> = new Set(['brain_page_edges', 'brain_memory_links']);

/**
 * Point the links this replica wrote to its own decision before that one got a
 * new number at the new number (T16478). A re-mint does that itself now; earlier
 * releases left the links on the old number, which names another decision. The
 * alias a re-mint records tells which links those are: at that time this replica
 * gave the number up, so all it had written before meant its own decision. A link
 * of another device can mean either, and only that device's own re-point decides.
 * The caller seals.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, stream and this replica.
 * @returns Links moved.
 */
export function repointEarlierLinks(db: DatabaseSync, opts: SettleOptions): number {
  if (opts.scope !== 'project' || !hasTable(db, 'tasks_display_id_aliases')) return 0;
  const given = db
    .prepare(
      `SELECT a.display_id AS lost, d.id AS now, a.origin, m.hlc
         FROM main.tasks_display_id_aliases a JOIN main.brain_decisions d ON d.uid = a.entity_uid
         JOIN main._sync_row_meta m ON m.tbl = 'tasks_display_id_aliases' AND m.uid = a.uid
        WHERE a.entity_table = 'brain_decisions' AND a.reason = 'collision-remint'
          AND d.id <> a.display_id AND a.origin = substr(m.hlc, 22)
          AND EXISTS (SELECT 1 FROM main.brain_memory_links l JOIN main._sync_row_meta w
                       ON w.tbl = 'brain_memory_links' AND w.uid = l.uid
                      WHERE l.memory_type = 'decision' AND l.memory_id = a.display_id
                        AND coalesce(json_extract(w.fhlc, '$.created_at'), w.hlc) < m.hlc
                        AND substr(coalesce(json_extract(w.fhlc, '$.created_at'), w.hlc), 22) = a.origin)`,
    )
    .all() as Array<{ lost: string; now: string; origin: string; hlc: string }>;
  return inRemintFrame(
    db,
    given
      .filter((g) => heirOf(db, opts.stream, g.origin) === opts.replica)
      .map((g) => () => {
        // The other decision can have come before the new number did (T16060): from
        // then on the old number meant that one here.
        const landed = landedAt(db, 'brain_decisions', g.lost);
        const at = `${String(landed ?? 0).padStart(13, '0')}-000000${g.hlc.slice(20)}`;
        return repointEarlierLinksNative(
          db,
          g.lost,
          g.now,
          landed !== null && at < g.hlc ? at : g.hlc,
        );
      }),
  );
}

/**
 * Write the ties of this replica's own decision again that the re-mint of another
 * one took (T16478). Two devices can tie the decisions that they both gave one
 * number to one task: that is one row, and the device that gives its decision a
 * new number moves it, without knowing of the other's while that is on its way.
 * Only for a number whose decision this replica made: all it ever wrote with that
 * number means it. The caller seals.
 *
 * shortcut: the taken rows are collected in memory during one apply call, as in
 * {@link repointOwnDecisionText}.
 *
 * @param db - The store; must not be inside a transaction.
 * @param opts - Scope, stream and this replica.
 * @param taken - Rows that a `remint` transaction of another replica deleted.
 * @returns Rows written.
 */
export function restoreTakenTies(
  db: DatabaseSync,
  opts: SettleOptions,
  taken: readonly { readonly table: string; readonly uid: string }[],
): number {
  const back: Array<() => number> = [];
  for (const { table, uid } of taken) {
    const col = q(UID_COLUMN);
    if (db.prepare(`SELECT 1 FROM main.${q(table)} WHERE ${col} = ?`).get(uid)) continue;
    const last = db
      .prepare(
        `SELECT o.o FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
          WHERE o.tbl = ? AND o.uid = ? AND t.replica = ? AND o.o IN ('I', 'D')
          ORDER BY t.local_seq DESC, o.idx DESC LIMIT 1`,
      )
      .get(table, uid, opts.replica) as { o: string } | undefined;
    // With its later updates: another writer can have taken an edge over since.
    const row = last?.o === 'I' ? journaledRowImage(db, table, uid) : null;
    if (!row) continue;
    const numbers =
      table === 'brain_memory_links'
        ? row.memory_type === 'decision'
          ? [String(row.memory_id)]
          : []
        : [row.from_id, row.to_id].flatMap((id) =>
            String(id).startsWith('decision:') ? [String(id).slice('decision:'.length)] : [],
          );
    const own = numbers.some((id) => {
      const holder = db
        .prepare(`SELECT ${q(BIRTH_FP_COLUMN)} AS fp FROM main.brain_decisions WHERE id = ?`)
        .get(id) as { fp: string | null } | undefined;
      return !!holder?.fp && authoredFpHere(db, 'brain_decisions', holder.fp, opts);
    });
    if (!own) continue;
    const values = Object.fromEntries(
      Object.entries(row).map(([name, value]) => [name, wireToSql(value)]),
    );
    if (table === 'brain_memory_links' && opts.scope === 'project') {
      const task = db
        .prepare(`SELECT id FROM main.tasks_tasks WHERE ${col} = ?`)
        .get(String(row.task_id)) as { id: string } | undefined;
      if (!task) continue;
      values.task_id = task.id;
    }
    back.push(() => {
      insertIdentityRowNative(db, table, values);
      return 1;
    });
  }
  return inRemintFrame(db, back);
}

/** Run writes in one local `remint` frame, so they propagate; none when there are none. */
function inRemintFrame(db: DatabaseSync, writes: ReadonlyArray<() => number>): number {
  if (writes.length === 0) return 0;
  let n = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const frame = openCaptureFrame(db, 'remint', null);
    for (const write of writes) n += write();
    finishCaptureFrame(db, frame);
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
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
  return table === PAGE_NODES || table === 'tasks_task_acceptance_criteria'
    ? 'id'
    : displayKeyColumn(table);
}

/** A criterion as its claim on a place is judged. */
type Claim = {
  readonly uid: string;
  readonly task: string;
  readonly ordinal: number;
  /** 1 when it stands for a child task: `cleo add` placed it, no person did. */
  readonly child: number;
  readonly fp: string;
};

const CLAIM = `SELECT uid, task_id AS task, ordinal, kind = 'child_task' AS child,
  coalesce(birth_fp, '') AS fp FROM main.${CRITERIA}`;

/** Whether `a` keeps a place `b` claims too: a written criterion, then the smaller fingerprint. */
function keepsPlace(a: Claim, b: Claim): boolean {
  if (a.child !== b.child) return a.child < b.child;
  return a.fp === b.fp ? a.uid < b.uid : a.fp < b.fp;
}

/** The parked criteria. */
function parked(db: DatabaseSync): Claim[] {
  if (!hasTable(db, CRITERIA)) return [];
  return db.prepare(`${CLAIM} WHERE ordinal < 0 AND uid IS NOT NULL ORDER BY uid`).all() as Claim[];
}

/**
 * The criteria parked off their place.
 *
 * @param db - The store.
 * @returns Their uids.
 */
export function parkedCriteria(db: DatabaseSync): string[] {
  return parked(db).map((c) => c.uid);
}

/**
 * Give each place to the criterion with the best claim on it.
 *
 * @param db - The store.
 * @param seat - Writes a criterion's ordinal in an apply frame, parking who has it.
 */
export function seatCriteria(db: DatabaseSync, seat: (uid: string, ordinal: number) => void): void {
  const at = db.prepare(`${CLAIM} WHERE task_id = ? AND ordinal = ?`);
  // One turn each: a criterion a better one parks here has lost the place for good.
  for (const row of parked(db)) {
    const place = placeOf(row.ordinal);
    const holder = at.get(row.task, place) as Claim | undefined;
    if (!holder || keepsPlace(row, holder)) seat(row.uid, place);
  }
}

/**
 * The tasks whose acceptance text can differ from their criteria after `ops`:
 * those whose text or criterion rows the ops write (T16188).
 *
 * @param db - The store; for an update that does not name its task, the live row does.
 * @param ops - The ops of a transaction.
 * @returns Task uids.
 */
export function tasksOfCriteria(db: DatabaseSync, ops: readonly LedgerOp[]): string[] {
  const owner = `SELECT t.uid FROM main.${CRITERIA} c JOIN main.tasks_tasks t ON t.id = c.task_id WHERE c.uid = ?`;
  return ops
    .flatMap((op) => {
      if (op.t === 'tasks_tasks') return op.a && 'acceptance_json' in op.a ? [op.u] : [];
      if (op.t !== CRITERIA) return []; // the global store has no such table
      return [op.a?.task_id, op.b?.task_id, db.prepare(owner).get(op.u)?.uid];
    })
    .filter((uid): uid is string => typeof uid === 'string');
}

/**
 * Write the acceptance text of these tasks as their criterion rows say it
 * (T16188). The text is one newest-wins field, the rows merge one by one: after
 * two devices each added a child it named one of them. Every device derives the
 * same text from the same rows, so nothing is sent.
 *
 * @param db - The store.
 * @param tasks - Task uids.
 * @param set - Writes a task's text in an apply frame.
 */
export function rebuildAcceptanceText(
  db: DatabaseSync,
  tasks: Iterable<string>,
  set: (uid: string, text: string) => void,
): void {
  const task = db.prepare('SELECT id, acceptance_json AS text FROM main.tasks_tasks WHERE uid = ?');
  const rows = db.prepare(
    `SELECT text, kind, source_key AS sourceKey FROM main.${CRITERIA} WHERE task_id = ? ORDER BY ordinal`,
  );
  // A removed or replaced criterion leaves its id here, in the same transaction.
  const removed = db.prepare(`SELECT 1 FROM main.${CRITERIA}_history WHERE ac_id = ? LIMIT 1`);
  for (const uid of tasks) {
    const t = task.get(uid) as { id: string; text: string | null } | undefined;
    const stored = t && storedAcceptance(t.text);
    if (!t || !stored) continue;
    const items = acceptanceOfRows(
      stored,
      rows.all(t.id) as Array<Pick<AcRow, 'text' | 'kind' | 'sourceKey'>>,
      (item) => {
        const text = acItemToText(item);
        const child = childOfText(text);
        const source =
          typeof item === 'object'
            ? evidenceBoundSourceKey(item, text)
            : child
              ? `child:${child}`
              : text;
        return removed.get(buildAcRowId(t.id, source)) !== undefined;
      },
    );
    if (items !== stored) set(uid, JSON.stringify(items));
  }
}

/** Move a criterion that lost its place to the next free one. */
function moveCriterion(db: DatabaseSync, uid: string): DisplayRemint {
  const { from, to } = moveAcOrdinalNative(db, uid);
  return {
    table: CRITERIA,
    uid,
    fromKey: String(placeOf(from)),
    toKey: String(to),
    rewritten: { [`${CRITERIA}.ordinal`]: 1 },
  };
}

/**
 * Whether a transaction moves a row to another counter key: an origin's
 * re-mint. Its number was allocated above every key the store had seen, so it
 * is never taken back by a rewind (T16060).
 *
 * @param ops - The transaction's ops.
 * @returns True for a re-mint.
 */
export function isDisplayRename(ops: readonly LedgerOp[]): boolean {
  return ops.some((o) => {
    const col = o.o === 'U' ? displayKeyColumn(o.t) : null;
    return col !== null && typeof o.a?.[col] === 'string';
  });
}

/**
 * Whether the live row already has a newer value of `col` than the update `op`
 * brings, so `op` cannot take the key it names (T16060).
 *
 * @param db - The store.
 * @param def - The capture definition of the op's table.
 * @param op - The op.
 * @param col - The key column.
 * @returns False for anything but an update of a live row.
 */
export function outdated(
  db: DatabaseSync,
  def: CaptureTableDef,
  op: LedgerOp,
  col: string,
): boolean {
  const meta = op.o === 'U' ? readRowMetaFull(db, op.t, op.u) : undefined;
  return meta !== undefined && !meta.deleted && (fieldHlcsOf(def, meta)[col] ?? meta.hlc) > op.h;
}

/**
 * `ops` under the keys later re-mints of the same origin gave their rows
 * (T16060): an insert takes every column a re-mint wrote, an update only the
 * columns it writes itself; the latest re-mint wins. A criterion deleted before
 * the re-mint is in none, and gives up the keys named after the old number too.
 * The re-mints still apply after it, and then change nothing.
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
  const numbers = new Map<string, Set<string>>(); // renumbered task -> the numbers it lost
  const children = new Map<OpValue, OpValue>(); // child criterion key -> its new one
  const givenBy = new Map<string, string>(); // row -> the number whose re-mint wrote it last
  for (const rename of renames) {
    const tasks = rename.filter((u) => u.t === 'tasks_tasks' && typeof u.a?.id === 'string');
    const given = String(tasks[0]?.a?.id).replace(HELD_KEY_SUFFIX, '');
    for (const u of rename) {
      if (u.o !== 'U' || !u.a) continue;
      const k = `${u.t}\u0000${u.u}`;
      later.set(k, { bfp: u.bfp, a: { ...later.get(k)?.a, ...u.a } });
      if (u.t === CRITERIA && tasks.length === 1) givenBy.set(k, given);
      if (u.t !== 'tasks_tasks' || typeof u.a.id !== 'string') continue;
      const lost = String(u.b?.id).replace(HELD_KEY_SUFFIX, '');
      numbers.set(u.u, (numbers.get(u.u) ?? new Set<string>()).add(lost));
      const from = `child:${lost}`;
      const to = `child:${u.a.id}`;
      for (const [old, now] of children) if (now === from) children.set(old, to);
      if (!children.has(from)) children.set(from, to);
      // A criterion an earlier re-mint moved and a delete then took: it follows too.
      for (const [row, l] of later) {
        const child = l.a?.source_key === from;
        if (!child && givenBy.get(row) !== lost) continue;
        const a: Record<string, OpValue> = { ...l.a };
        if (child) a.source_key = to;
        // A live one gets its next derived id from this re-mint's own op, below.
        if (a.id !== undefined) a.id = row.slice(row.indexOf('\u0000') + 1);
        later.set(row, { ...l, a });
      }
    }
  }
  if (later.size === 0) return ops;
  let changed = false;
  const out = ops.map((op) => {
    const to = later.get(`${op.t}\u0000${op.u}`);
    if (!op.a || op.o === 'D') return op;
    const own = op.a;
    const named: NonNullable<LedgerOp['a']> =
      to?.a && !(to.bfp && op.bfp && to.bfp !== op.bfp) ? to.a : {};
    const set: Record<string, OpValue> = Object.fromEntries(
      Object.entries(named).filter(([col]) => op.o === 'I' || col in own),
    );
    if (op.t === CRITERIA) {
      // Deleted before its task got the new number, a criterion is in no re-mint
      // that would give it the new keys: it must leave the old ones, since the
      // task that kept the number derives the same. One with its own id keeps it.
      const source = own.source_key ?? null;
      const child = 'source_key' in set ? undefined : children.get(source);
      if (child !== undefined) set.source_key = child;
      const id = set.id ?? own.id;
      const identity = String((own.kind === 'text' ? own.text : source) ?? '');
      const lost = [...(numbers.get(String(own.task_id)) ?? [])];
      if (
        id !== undefined &&
        (child !== undefined || lost.some((n) => id === buildAcRowId(n, identity)))
      ) {
        set.id = op.u;
      }
    }
    if (Object.keys(set).length === 0) return op;
    changed = true;
    return { ...op, a: { ...own, ...set } };
  });
  return changed ? out : ops;
}

/**
 * OWN OPS: place an insert that lost its counter key to a live row under a
 * held key instead of refusing it (T16060), with what is named after the key:
 * its page node, its criteria's derived ids and its parent's child criterion.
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
    } else if (op.t === PAGE_NODES && typeof op.a.id === 'string') {
      const [kind = '', name = ''] = op.a.id.split(':', 2);
      const table = NODE_KINDS[kind];
      if (table && hasTable(db, table) && isLost(table, name)) set.id = op.a.id + HELD_KEY_SUFFIX;
    } else if (op.t === 'tasks_task_acceptance_criteria' && typeof op.a.task_id === 'string') {
      const { id, task_id: owner, kind, text, source_key: source } = op.a;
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
  const holder = live?.uid && givesUpId(db, op, key) ? undefined : live?.uid;
  const uid = holder ?? claims?.get(keyClaim(op.t, key)) ?? null;
  return uid === op.u ? null : uid;
}

/** Whether the criterion that holds `key` gives it up to the one `op` inserts (T16294). */
function givesUpId(db: DatabaseSync, op: LedgerOp, key: string): boolean {
  if (op.t !== CRITERIA || op.o !== 'I' || typeof op.a?.task_id !== 'string') return false;
  const { task_id: owner, kind, text, source_key: source } = op.a;
  const task = db.prepare('SELECT id FROM main.tasks_tasks WHERE uid = ?').get(owner) as
    | { id: string }
    | undefined;
  return staleIdHolder(db, op.u, key, { task: task?.id, kind, text, source }) !== null;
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
export function stagedOps(db: DatabaseSync, stream: string | null): LedgerOp[] {
  const streams = !hasTable(db, '_sync_inbox')
    ? []
    : stream !== null
      ? [stream]
      : (
          db.prepare('SELECT DISTINCT stream FROM _sync_inbox').all() as Array<{ stream: string }>
        ).map((r) => r.stream);
  return streams.flatMap((name) => stagedTxns(db, name).flatMap((st) => st.txn.ops));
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
 * A transaction that writes a counter key (or a key named after one) a live row
 * of another uid holds here is read under the keys the same origin's later
 * staged re-mints gave its rows ({@link underLaterKeys}). The re-mints still
 * apply (and change nothing). Pure over `staged`; reads the store.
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
  let far: StagedTxn[] | undefined;
  for (const [i, st] of staged.entries()) {
    if (!st.txn.ops.some((op) => defs(op.t) && foreignKeyHolder(db, op) !== null)) continue;
    far ??= [...(following?.() ?? [])].filter((l) => isDisplayRename(l.txn.ops));
    const origin = heirOf(db, st.key.stream, st.replicaId);
    const renames = [...staged.slice(i + 1), ...far].filter(
      (l) => isDisplayRename(l.txn.ops) && heirOf(db, st.key.stream, l.replicaId) === origin,
    );
    const ops = underLaterKeys(
      st.txn.ops,
      renames.map((l) => l.txn.ops),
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
