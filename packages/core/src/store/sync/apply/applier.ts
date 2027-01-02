/**
 * The applier loop (T12344; journal spec §3.1, §3.2, §2.9).
 *
 * {@link applyStagedTxns} drains a stream's inbox in `(seq, txn_idx)` order.
 * Each transaction is decided and applied in ONE apply frame, together with
 * its status, its conflict records, its row meta and its leaves:
 *
 * 1. **Schema.** A segment or transaction format newer than this build is
 *    `refused-schema` (E_SCHEMA_AHEAD). Every call re-opens the stream's
 *    `refused-schema` transactions first, so one applies as soon as the
 *    build or the store's schema has what it needs (T13719).
 * 2. **Skew (§1.3).** A transaction whose HLC is beyond the skew bound is
 *    `held-skew`, and so is every later transaction of the same origin
 *    replica in this pass (FIFO); other replicas keep flowing.
 * 3. **Dependency holds.** A transaction touching a row a pending
 *    transaction writes waits (`pending`) behind it. Holds are scoped to
 *    those rows, never head-of-line.
 * 4. **Plan** (nothing written). Each op is decided against the store's
 *    state carried forward inside the transaction. The transaction is
 *    `pending` when an op updates a row never seen, re-keys a row never
 *    seen, references a target never seen (§3.2 NEW-2: no age limit), or
 *    carries a secret (not unsealed yet); `refused-schema` when an op names
 *    an unknown table or column, or is malformed.
 * 5. **Apply**, op by op, each against the store as it is now and inside its
 *    own savepoint:
 *    - references travel as target uids and are written as the targets'
 *      local keys ({@link resolveRef}, following `tasks_uid_aliases`); a
 *      reference to a deleted target is a `dangling-ref` conflict and a
 *      revivable void, never pending;
 *    - a guard trigger or constraint that aborts the write rolls back only
 *      that op: a `guard` conflict and a void (§3.2 D, T12777);
 *    - a parent delete whose CASCADE sync-set children remain follows the
 *      table's `onRemoteParentDelete` policy: `conflict` voids it with a
 *      `delete-with-live-children` conflict, `cascade-with-ops` deletes the
 *      children first with tombstones;
 *    - a K op re-keys the row through the write API (its meta and typed-rule
 *      state move with it), after `remapPending` moves local captures and
 *      unsent ops onto the new uid; a re-key onto a live uid is a
 *      `uid-collision` void.
 *    The effects go through the write API, which records the apply intents,
 *    so the sealer echoes nothing; row meta is set to the engine's state,
 *    conflicts are recorded, and the transaction is marked `applied`,
 *    `conflict` (something recorded) or `void` (every op refused).
 *    A late transaction of a replica retired earlier in the stream is
 *    inherited history (§3.5 D5, T13278): applied the same way, but its merge
 *    conflicts are not recorded against the successor's reconcile.
 *
 * Passes repeat while a pass applies something, so a transaction pending on
 * a row a later transaction inserts applies in the same call.
 *
 * Deletes run with foreign keys ON: the origin journals cascaded child Ds
 * before the parent's D, so a child D whose row is already gone applies as a
 * tombstone, never a missing-row failure; and SET NULL actions are not
 * journaled yet (T13226), so this replica's own FK actions fill that gap
 * (the delete records their intents, so nothing is re-emitted).
 *
 * Out of this slice: Gate C validators (PR-5), soft references across
 * streams (`_sync_soft_ref`), holds that follow a re-keyed uid, and the
 * scoped rebase (§3.5).
 *
 * @module store/sync/apply/applier
 * @task T12344
 */

import type { DatabaseSync } from 'node:sqlite';
import type { CloudNumberReport, TableScope } from '@cleocode/contracts';
import type { LedgerActor, LedgerOp, LedgerWireValue } from '@cleocode/contracts/ledger';
import { LEDGER_TXN_VERSION } from '@cleocode/contracts/ledger/version.js';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { buildAcRowId } from '../../../tasks/ac-identity.js';
import { yieldedDocSlug } from '../../row-identity.js';
import {
  BIRTH_FP_COLUMN,
  CRITERIA,
  displayKeyColumn,
  placeOf,
  UID_COLUMN,
} from '../../row-identity-registry.js';
import { isDeviceOnlyTable } from '../../table-classification.js';
import { type CaptureTableDef, captureTableDef } from '../capture.js';
import {
  announcePlacedRekeys,
  type DecisionKeyMove,
  displayKeyReferrers,
  foldDisplayRemints,
  foldKeyColumn,
  followLocalTaskRefs,
  foreignKeyHolder,
  isDisplayRename,
  keyClaim,
  outdated,
  parkedCriteria,
  rebuildAcceptanceText,
  remintLostKeyCollisions,
  repointOwnDecisionText,
  seatCriteria,
  settleLostUidCollisions,
  stagedOps,
  tasksOfCriteria,
  underHeldKeys,
  underLaterKeys,
  uniteDerivedNodes,
} from '../collision-settle.js';
import {
  type ConflictSite,
  hasConflictBetween,
  heldRefusals,
  isMachineSealed,
  recordConflictOnce,
  recordConflicts,
  reopenIndexRefusals,
  resolveHeldConflicts,
} from '../conflicts.js';
import {
  clearFieldLeaves,
  type FieldFrontier,
  readFieldFrontiers,
  readFieldLeaves,
  recordFieldLeaves,
  restoreFieldState,
  setFieldFrontiers,
} from '../field-leave.js';
import { accountRebaseRows, heldOp, holdOp, type KeptRow, txnHasHold, unholdOp } from '../held.js';
import { compareHlc, encodeHlc, genesisHlc, isWithinSkew, parseHlc } from '../hlc.js';
import {
  endLeftOut,
  HAS_SECRET,
  type InboxKey,
  type InboxStatus,
  isLeftOut,
  markTxns,
  reopenRefusedSchema,
  type StagedTxn,
  stagedWindows,
} from '../inbox.js';
import { inheritRetiredTxns } from '../inherit.js';
import { applyOp, checkSchemaVersion } from '../merge/engine.js';
import { mergeGroupsOf } from '../merge/rules.js';
import { mergeSpecFor } from '../merge/spec.js';
import {
  type FieldState,
  type MergeConflict,
  type OpOutcome,
  type RowState,
  type TableMergeSpec,
  UNSEEN_ROW,
} from '../merge/types.js';
import { remapPending } from '../remap.js';
import { isInheritedHistory } from '../retire.js';
import { fieldHlcsOf, type RowMetaFull, readRowMetaFull, restoreRowMeta } from '../row-meta.js';
import { hasTable } from '../schema.js';
import { canonicalJson } from '../sealer-values.js';
import {
  capturePosition,
  echoUnchanged,
  isJournalVia,
  type LocalTxn,
  markAllSequenced,
  nextUnsequenced,
  ownEchoFastPath,
  readRowUndo,
  recordForeignTouches,
  recordSequenced,
  recordUndoBudget,
  resnapshotRowUndo,
  type SequencedAt,
  settleSequenced,
  type TouchedRow,
  type UndoBudget,
  type UnsequencedTxn,
  unsequencedFrame,
  unsequencedLocalTxns,
} from '../sequencing.js';
import { canonicalStoreTimestamp } from '../timestamp-canon.js';
import { withTriggersSuspended } from '../trigger-classes.js';
import {
  dropUidAliasesOf,
  followOwnRekeys,
  followUidAliases,
  hasUidAlias,
  markAliasPlaced,
  ownRekeyHlc,
  PAGE_NODES,
  recordUidAlias,
} from '../uid-alias.js';
import { uniqueKeyHolders, widenFootprint } from './footprints.js';
import { type ApplyApi, withApplyFrame } from './frame.js';
import { parentDeletePolicy } from './parent-delete.js';
import { checkApplyPreconditions, checkTaskTreeShape, type PageRow } from './post-apply.js';
import { resolveRef, uidOfKey } from './refs.js';
import { sentByItself } from './sent-writes.js';
import { type ApplyWriteApi, wireToSql } from './write-api.js';

/** How {@link applyStagedTxns} runs. */
export interface ApplyStagedOptions {
  readonly scope: TableScope;
  readonly stream: string;
  /** This replica's id: its clock receives every applied transaction. */
  readonly replica: string;
  /** The wall clock in ms; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * Seal this replica's pending captures first (§3.2 step 1), so the row
   * meta the merge reads covers every local write. Called again before a page
   * when another writer wrote since (T16452). Leave it out for a store that
   * never seals: one that takes nothing leaves the rest staged.
   */
  readonly seal?: () => void;
  /** At most this many passes; defaults to 16. */
  readonly maxPasses?: number;
  /** Ops per page; defaults to {@link REBASE_PAGE_OPS}. */
  readonly pageOps?: number;
  /**
   * A page stops taking transactions after this many ms; defaults to {@link REBASE_PAGE_MS}, or to
   * what planning and rewinding the page took, when that was longer.
   */
  readonly pageMs?: number;
  /** The undo budget in bytes; defaults to 256 MiB (`UNDO_BUDGET_BYTES`). */
  readonly undoBudgetBytes?: number;
  /**
   * Start no new page once this many ms have passed (T15192): what is left
   * stays staged for the next apply, counted in {@link ApplyReport.deferred}.
   * Every pass still applies at least one page, unless a local write cannot be
   * sealed first (T16452). Unbounded by default.
   */
  readonly budgetMs?: number;
  /**
   * Leaves the write lock free for `ms` between two frames (T15192); defaults
   * to blocking this thread. A test seam.
   */
  readonly writerTurn?: (ms: number) => void;
  /**
   * Secret values the receiver unsealed and re-encrypted under its own machine
   * key BEFORE the frame (§2.7, H1; T13467), keyed by {@link openedSecretKey}.
   * An op whose sealed secret has no entry here stays pending.
   */
  readonly secrets?: ReadonlyMap<string, LedgerWireValue>;
  /**
   * Reads the numbers two devices both gave, for {@link ApplyReport.numbers}
   * (T16060). The pull loads and passes it, so the store's start path does not.
   */
  readonly numberReport?: (db: DatabaseSync, since: string) => CloudNumberReport;
}

/**
 * The key of one opened secret: its table, row uid, column and the sealed
 * envelope it was opened from (so a later re-seal of the column never reuses
 * a stale opening).
 */
export function openedSecretKey(
  table: string,
  uid: string,
  column: string,
  sealed: string,
): string {
  return `${table}\n${uid}\n${column}\n${sealed}`;
}

/** Ops whose every sealed secret was replaced by its opened value. */
const OPENED_SECRETS = new WeakSet<LedgerOp>();

/**
 * A staged transaction with each sealed secret replaced by the value the
 * receiver opened for it (§2.7). An op missing any opening is left as is, so
 * {@link notYet} holds it.
 */
function withOpenedSecrets(
  st: StagedTxn,
  defs: (table: string) => CaptureTableDef | null,
  secrets: ReadonlyMap<string, LedgerWireValue> | undefined,
): StagedTxn {
  if (secrets === undefined || secrets.size === 0) return st;
  let changed = false;
  const ops = st.txn.ops.map((op): LedgerOp => {
    const def = defs(op.t);
    if (!def || !op.a) return op;
    const sealed = Object.entries(op.a).filter(([c, v]) => v !== null && def.secret.has(c));
    if (sealed.length === 0) return op;
    const a = { ...op.a };
    for (const [col, v] of sealed) {
      const opened =
        typeof v === 'string' ? secrets.get(openedSecretKey(op.t, op.u, col, v)) : undefined;
      if (opened === undefined) return op;
      a[col] = opened;
    }
    changed = true;
    const out: LedgerOp = { ...op, a };
    OPENED_SECRETS.add(out);
    return out;
  });
  return changed ? { ...st, txn: { ...st.txn, ops } } : st;
}

/** Every new number, whenever its origin gave it: an apply reports those it did not know. */
const NUMBERS_SINCE = '1970-01-01T00:00:00.000Z';

/** What one {@link applyStagedTxns} call left in the inbox, per status. */
export interface ApplyReport {
  readonly applied: number;
  readonly conflict: number;
  readonly void: number;
  readonly pending: number;
  readonly heldSkew: number;
  readonly refusedSchema: number;
  /** Conflict records written. */
  readonly conflicts: number;
  readonly passes: number;
  /** Transactions applied inside a scoped rebase frame (§3.5 Rule 2). */
  readonly rebased: number;
  /** Own echoes sequenced on proof that the store already holds them, without applying (T15958). */
  readonly proven: number;
  /** Local transactions this call left held: a replay the stream refused (§3.5 Rule 5). */
  readonly held: readonly string[];
  /** Undo against its budget; `exceeded` is the persistent warning every pull carries (D5). */
  readonly undoBudget: UndoBudget | null;
  /** Why nothing was applied (PAC-15 apply preconditions), when so. */
  readonly blocked?: string;
  /**
   * Staged transactions left for the next apply: {@link ApplyStagedOptions.budgetMs}
   * ran out (T15192), or a local write made meanwhile could not be sealed (T16452).
   */
  readonly deferred: number;
  /** New numbers since the call began and rows waiting for one; absent when none (T16060). */
  readonly numbers?: CloudNumberReport;
}

/** An op's decision inside its transaction. */
interface Decided {
  readonly op: LedgerOp;
  readonly def: CaptureTableDef;
  readonly before: RowState;
  readonly out: OpOutcome;
  /** Reference columns' local keys (wire uid → target key). */
  readonly refKeys: ReadonlyMap<string, LedgerWireValue>;
}

/** What applying one op did. */
type OpResult = 'applied' | 'void' | 'skipped';

/** The decision for a whole transaction. */
type TxnPlan =
  | { readonly kind: 'apply' }
  | {
      readonly kind: 'pending';
      readonly reason: string;
      /** Rows later transactions must not write before this one applies. */
      readonly holds: readonly string[];
      /** A held uid or key collision (T12341 §6.4 steps 3 and 7), recorded once as a conflict. */
      readonly collision?: { readonly opIdx: number; readonly conflict: MergeConflict };
    }
  | { readonly kind: 'refused-schema'; readonly reason: string };

const rowKey = (t: string, u: string): string => `${t}\u0000${u}`;
const keyText = (k: InboxKey): string => `${k.stream}:${k.seq}:${k.txnIdx}`;

/**
 * The row's state as the merge sees it: the live row with its field HLCs
 * and leaves, a tombstone, or never seen. A live row with no row meta (not
 * yet sealed) carries the genesis HLC, so any stream write wins over it.
 *
 * @param db - The store.
 * @param api - The write API (only its reads are used).
 * @param def - The table's capture definition.
 * @param uid - The row uid.
 * @param localReplica - This store's replica (the genesis floor).
 * @returns The row state.
 */
export function loadRowState(
  db: DatabaseSync,
  api: Pick<ApplyWriteApi, 'rowMeta' | 'readRow'>,
  def: CaptureTableDef,
  uid: string,
  localReplica: string,
): RowState {
  const meta = api.rowMeta(def.table, uid);
  const row = api.readRow(def.table, uid);
  if (row === null) {
    return meta?.deleted ? { live: false, tombstone: meta.hlc, fields: {} } : UNSEEN_ROW;
  }
  const floor = encodeHlc(genesisHlc(localReplica));
  const fh = meta && !meta.deleted ? fieldHlcsOf(def, meta) : {};
  const leaves = readFieldLeaves(db, def.table, uid);
  const frontiers = readFieldFrontiers(db, def.table, uid);
  const fields: Record<string, FieldState> = {};
  for (const [col, stored] of Object.entries(row)) {
    // The merge compares stream values: a reference reads as its target's uid.
    const target = def.refs.get(col);
    // A timestamp reads in the form the sealer sends (T13714): a legacy
    // `YYYY-MM-DD HH:MM:SS` row must not diverge from its own canonical echo.
    // A parked criterion reads at the place its newest write gave it (T16060).
    const value =
      target && stored !== null
        ? (uidOfKey(db, target, stored) ?? stored)
        : def.table === CRITERIA && col === 'ordinal' && typeof stored === 'number'
          ? placeOf(stored)
          : typeof stored === 'string' && def.timestamps.has(col)
            ? (canonicalStoreTimestamp(stored) ?? stored)
            : stored;
    const hlc = fh[col] ?? (meta && !meta.deleted ? meta.hlc : floor);
    const leave = leaves[col];
    const frontier = frontiers[col];
    fields[col] = {
      value,
      hlc,
      ...(leave !== undefined ? { leave } : {}),
      ...(frontier !== undefined ? { frontier } : {}),
    };
  }
  return { live: true, tombstone: null, fields };
}

/**
 * This replica's own echo (§3.1: own segments are staged and applied like
 * any other) without its counter deltas: a `{ $inc }` the replica authored is
 * already in its row, and applying it again would double it. Everything else
 * is idempotent for an echo (the fields already carry the op's HLCs).
 */
function ownEcho(op: LedgerOp, st: StagedTxn, localReplica: string): LedgerOp {
  if (st.replicaId !== localReplica || !op.a) return op;
  const a = Object.fromEntries(
    Object.entries(op.a).filter(([, v]) => !(typeof v === 'object' && v !== null && '$inc' in v)),
  );
  return { ...op, a };
}

/**
 * A journal-only U (a repair diff or rebind reconcile, §4.4) with no
 * before-image that carries part of a merge group, completed from the
 * receiver's own row (T15089). Before T15089 a rebind reconcile sealed a row
 * it re-inserted over live meta as such a U from the insert image, which
 * omits NULL columns, so a group member could be missing; every receiver, its
 * own echo included, refused it as malformed. A missing member is the
 * receiver's value, left as it stands: nothing is lost on any replica. Every
 * other op passes unchanged, so a malformed write is still refused.
 */
function journalGroups(
  op: LedgerOp,
  st: StagedTxn,
  before: RowState,
  columns: readonly string[],
): LedgerOp {
  if (op.o !== 'U' || !op.a || op.b !== undefined || !isJournalVia(st.txn.via)) return op;
  let a: Record<string, NonNullable<LedgerOp['a']>[string]> | null = null;
  for (const g of mergeGroupsOf(op.t, columns)) {
    if (!g.some((c) => c in (op.a ?? {}))) continue;
    for (const c of g) {
      if (c in (a ?? op.a)) continue;
      a ??= { ...op.a };
      a[c] = before.fields[c]?.value ?? null;
    }
  }
  return a === null ? op : { ...op, a };
}

/** Why this slice cannot apply `op` yet, or null. */
function notYet(op: LedgerOp, def: CaptureTableDef): string | null {
  if (OPENED_SECRETS.has(op)) return null;
  for (const [col, v] of Object.entries(op.a ?? {})) {
    if (v !== null && def.secret.has(col))
      return `${op.t}/${op.u}: secret ${col} (needs unsealing)`;
  }
  return null;
}

/** Whether a row with `uid` exists in `table`. */
function rowExists(api: ApplyApi, table: string, uid: string): boolean {
  return api.readRow(table, uid) !== null;
}

/** Map key of a rewound own row's claim on `uid`; its value is the birth fingerprint. */
const uidClaim = (table: string, uid: string): string => `uid\u0000${rowKey(table, uid)}`;

/** The birth fingerprint of the live row with `uid`; null without a row, a fingerprint or the column. */
function liveBirthFp(db: DatabaseSync, def: CaptureTableDef, uid: string): string | null {
  if (!def.identity.includes(BIRTH_FP_COLUMN)) return null;
  const row = db
    .prepare(
      `SELECT "${BIRTH_FP_COLUMN}" AS bfp FROM main."${def.table.replaceAll('"', '""')}" WHERE "${UID_COLUMN}" = ?`,
    )
    .get(uid) as { bfp: string | null } | undefined;
  return row?.bfp ?? null;
}

/**
 * The uid collision `op` would merge into, or null (T12341 §6.4 step 3,
 * T13394): a minted row op whose birth fingerprint differs from the live row
 * holding its uid here. Two different rows that minted one uid are never
 * merged. The conflict names the loser, the greater fingerprint (§6.4), in
 * its `rule`. A row without a stored fingerprint (not filled yet) or an op
 * without `bfp` (an older build) is not classified. An own row the page's
 * rewind took out for now keeps its claim on the uid (T16251).
 */
function uidCollision(
  db: DatabaseSync,
  def: CaptureTableDef,
  op: LedgerOp,
  resolution: MergeConflict['resolution'],
  claims?: ReadonlyMap<string, string>,
): MergeConflict | null {
  if (op.o === 'K' || !op.bfp) return null;
  const bfp = liveBirthFp(db, def, op.u) ?? claims?.get(uidClaim(op.t, op.u)) ?? null;
  if (bfp === null || bfp === op.bfp) return null;
  return {
    kind: 'uid-collision',
    table: op.t,
    uid: op.u,
    columns: [UID_COLUMN, BIRTH_FP_COLUMN],
    rule: `loser:${op.bfp > bfp ? 'incoming' : 'local'}`,
    resolution,
    opHlc: op.h,
  };
}

/**
 * The local-key collision an insert would hit, or null (T12341 §6.4 step 7,
 * T13397): a minted row whose local key (a display id, never the uid or a
 * device-local rowid) a live row of another uid holds here. The insert is
 * held, never voided by the UNIQUE constraint: a re-mint of the key settles
 * it (§9.2). So is an update that moves a row onto a counter key another row
 * holds, and a key of an own row the page's rewind took out for now (T16060).
 */
function keyCollision(
  db: DatabaseSync,
  def: CaptureTableDef,
  op: LedgerOp,
  goneInTxn: (uid: string) => boolean,
  claims?: ReadonlyMap<string, string>,
): MergeConflict | null {
  const counter = foldKeyColumn(op.t);
  const holder = counter ? foreignKeyHolder(db, op, claims) : null;
  if (counter && holder !== null && !goneInTxn(holder) && !outdated(db, def, op, counter)) {
    return {
      kind: 'key-collision',
      table: op.t,
      uid: op.u,
      columns: [counter],
      resolution: 'op-held',
      opHlc: op.h,
    };
  }
  if (op.o !== 'I' || !op.a || !def.identity.includes(BIRTH_FP_COLUMN)) return null;
  const cols = def.key.filter((k) => k !== UID_COLUMN && k !== def.localRowid);
  if (cols.length === 0 || cols.some((k) => op.a?.[k] === undefined || op.a?.[k] === null)) {
    return null;
  }
  const row = db
    .prepare(
      `SELECT "${UID_COLUMN}" AS uid FROM main."${def.table.replaceAll('"', '""')}" WHERE ${cols
        .map((k) => `"${k.replaceAll('"', '""')}" = ?`)
        .join(' AND ')}`,
    )
    .get(...cols.map((k) => wireToSql(op.a?.[k] as LedgerWireValue))) as
    | { uid: string | null }
    | undefined;
  // The holder is this row, or a row the transaction deletes first (a key re-used).
  if (!row || row.uid === op.u || (row.uid !== null && goneInTxn(row.uid))) return null;
  // A criterion's one key is its id, judged above by its holder's uid: this one gives it up (T16294).
  if (op.t === CRITERIA && row.uid !== null) return null;
  return {
    kind: 'key-collision',
    table: op.t,
    uid: op.u,
    columns: cols,
    resolution: 'op-held',
    opHlc: op.h,
  };
}

/**
 * A reference of `op` to a uid in an open uid collision here, or null
 * (T13397). Until the collision settles the uid names two rows, so the
 * reference waits rather than bind to the wrong one; after the loser's K its
 * origin's earlier references are read through the alias.
 */
function collidingRef(
  db: DatabaseSync,
  op: LedgerOp,
  def: CaptureTableDef,
  inTxn: ReadonlySet<string>,
): { col: string; uid: string } | null {
  if (!op.a || !hasTable(db, '_sync_conflict')) return null;
  const open = db.prepare(
    `SELECT 1 FROM _sync_conflict WHERE kind = 'uid-collision' AND tbl = ? AND uid = ? AND resolved_at IS NULL LIMIT 1`,
  );
  for (const [col, v] of Object.entries(op.a)) {
    const target = def.refs.get(col);
    if (!target || typeof v !== 'string' || inTxn.has(rowKey(target.table, v))) continue;
    if (open.get(target.table, v) !== undefined) return { col, uid: v };
  }
  return null;
}

/** Whether a uid collision on (table, uid) was ever recorded here (T13399). */
function hadUidCollision(db: DatabaseSync, table: string, uid: string): boolean {
  return (
    hasTable(db, '_sync_conflict') &&
    db
      .prepare(
        `SELECT 1 FROM _sync_conflict WHERE kind = 'uid-collision' AND tbl = ? AND uid = ? LIMIT 1`,
      )
      .get(table, uid) !== undefined
  );
}

/**
 * A missing reference of `op` (a target never seen), or null. A target the
 * transaction itself inserts or re-keys to counts as present wherever its op
 * sits: netting keeps an op at its FIRST capture, so a row may reference a
 * row inserted after it in the same transaction (T13238).
 */
function missingRef(
  db: DatabaseSync,
  op: LedgerOp,
  def: CaptureTableDef,
  inTxn: ReadonlySet<string>,
): { readonly col: string; readonly uid: string } | 'malformed' | null {
  for (const [col, v] of Object.entries(op.a ?? {})) {
    const target = def.refs.get(col);
    if (!target || v === null) continue;
    if (typeof v !== 'string') return 'malformed';
    if (inTxn.has(rowKey(target.table, v))) continue;
    if (resolveRef(db, target, v).kind === 'missing') return { col, uid: v };
  }
  return null;
}

/** Decide every op of `txn` against the store, carrying row state forward. */
function planTxn(
  db: DatabaseSync,
  api: ApplyApi,
  st: StagedTxn,
  defs: (table: string) => CaptureTableDef | null,
  localReplica: string,
  claims?: ReadonlyMap<string, string>,
): TxnPlan {
  const states = new Map<string, RowState>();
  const specs = new Map<string, TableMergeSpec>();
  // Rows the transaction itself creates: its inserts and re-key targets.
  const txnRows = new Set(
    st.txn.ops.flatMap((o) =>
      o.o === 'I' ? [rowKey(o.t, o.u)] : o.o === 'K' && o.nu ? [rowKey(o.t, o.nu)] : [],
    ),
  );
  // Rows a pending transaction holds: every row it writes but the one it waits for.
  const holds = (except?: string): string[] => [
    ...new Set(st.txn.ops.map((o) => rowKey(o.t, o.u)).filter((k) => k !== except)),
  ];
  for (const [opIdx, op] of st.txn.ops.entries()) {
    const def = defs(op.t);
    if (!def) return { kind: 'refused-schema', reason: `unknown table ${op.t}` };
    const blocked = notYet(op, def);
    if (blocked !== null) return { kind: 'pending', reason: blocked, holds: holds() };
    const k = rowKey(op.t, op.u);
    if (op.o === 'K') {
      const nu = op.nu ?? op.u;
      // It moves nothing: a device before T16251 could send its own K this way.
      if (nu === op.u && (op.obfp ?? op.bfp) === op.bfp) continue;
      const known = (u: string): boolean =>
        states.get(rowKey(op.t, u))?.live === true ||
        rowExists(api, op.t, u) ||
        api.rowMeta(op.t, u)?.deleted === 1;
      if (!known(op.u) && !known(nu)) {
        return {
          kind: 'pending',
          reason: `${op.t}/${op.u}: re-key of a row not seen yet`,
          holds: holds(k),
        };
      }
      continue;
    }
    // A uid this transaction placed earlier is its own row, not a collision.
    const collision = states.has(k) ? null : uidCollision(db, def, op, 'op-held', claims);
    if (collision !== null) {
      return {
        kind: 'pending',
        reason: `${op.t}/${op.u}: uid collision with a local row of another birth fingerprint (${collision.rule})`,
        // The local row holding the uid is a different row: writes to it
        // (its own echo, later edits) are not held behind this one.
        holds: holds(k),
        collision: { opIdx, conflict: collision },
      };
    }
    const missing = missingRef(db, op, def, txnRows);
    if (missing === 'malformed') {
      return { kind: 'refused-schema', reason: `${op.t}/${op.u}: a reference that is not a uid` };
    }
    if (missing !== null) {
      return {
        kind: 'pending',
        reason: `${op.t}/${op.u}: reference ${missing.col} to ${missing.uid} not seen yet`,
        holds: holds(),
      };
    }
    const ambiguous = collidingRef(db, op, def, txnRows);
    if (ambiguous !== null) {
      return {
        kind: 'pending',
        reason: `${op.t}/${op.u}: reference ${ambiguous.col} to ${ambiguous.uid}, a uid in an open collision`,
        holds: holds(),
      };
    }
    // An own criterion's echo passes the claim of a later own one: this device gave
    // the later one the id only after the edit that freed it (T16294).
    const passesClaim = op.t === CRITERIA && st.replicaId === localReplica;
    const gone = (uid: string): boolean => states.get(rowKey(op.t, uid))?.live === false;
    const keyClash = states.has(k)
      ? null
      : keyCollision(db, def, op, gone, passesClaim ? undefined : claims);
    if (keyClash !== null) {
      return {
        kind: 'pending',
        reason: `${op.t}/${op.u}: local key ${keyClash.columns.join(', ')} is held by another row`,
        // Only its new rows wait: the re-mint that frees the key may come after
        // other writes to the rows it merely updates, a shared parent (T16060).
        holds: [...new Set([...txnRows, k])],
        collision: { opIdx, conflict: keyClash },
      };
    }
    const before = states.get(k) ?? loadRowState(db, api, def, op.u, localReplica);
    let spec = specs.get(op.t);
    if (!spec) {
      spec = mergeSpecFor(op.t, def.columns);
      specs.set(op.t, spec);
    }
    const out = applyOp(
      before,
      journalGroups(ownEcho(op, st, localReplica), st, before, def.columns),
      {
        table: spec,
        actorOp: st.txn.actor?.op ?? null,
      },
    );
    if (out.status === 'refused-schema') {
      const reason = out.malformed?.length
        ? `${op.t}/${op.u}: malformed column(s) ${out.malformed.join(', ')}`
        : `${op.t}: unknown column(s) ${(out.unknownColumns ?? []).join(', ')}`;
      return { kind: 'refused-schema', reason };
    }
    if (out.status === 'pending') {
      return { kind: 'pending', reason: `${op.t}/${op.u}: row not seen yet`, holds: holds(k) };
    }
    states.set(k, out.next);
  }
  return { kind: 'apply' };
}

/** Values of `cols` in the merged row. */
function valuesOf(next: RowState, cols: readonly string[]): Record<string, LedgerWireValue> {
  const out: Record<string, LedgerWireValue> = {};
  for (const c of cols) {
    const f = next.fields[c];
    if (f) out[c] = f.value;
  }
  return out;
}

/**
 * {@link valuesOf} with reference uids translated to the targets' local keys,
 * and the local keys the op left out derived from their stored uids (T15944).
 * One whose row is not here stays out, so the table's own guard decides.
 */
function localValues(
  db: DatabaseSync,
  def: CaptureTableDef,
  next: RowState,
  cols: readonly string[],
  refKeys: ReadonlyMap<string, LedgerWireValue>,
): Record<string, LedgerWireValue> {
  const out = valuesOf(next, cols);
  for (const c of Object.keys(out)) {
    const key = refKeys.get(c);
    if (key !== undefined && out[c] !== null) out[c] = key;
  }
  for (const [col, src] of def.refSources ?? []) {
    const uid = out[src.uidColumn];
    if (typeof uid !== 'string') continue;
    const ref = resolveRef(db, src, uid);
    if (ref.kind === 'row') out[col] = ref.key;
  }
  return out;
}

/** Where op `i` of a transaction is recorded: its index in the whole one, also when only some apply. */
const siteOf = (st: StagedTxn, i: number): ConflictSite => ({
  ...st.key,
  opIdx: st.opIdx?.[i] ?? i,
});

/** Perform one decided op through the write API; returns the conflicts recorded. */
function effect(
  db: DatabaseSync,
  api: ApplyApi,
  st: StagedTxn,
  opIdx: number,
  d: Decided,
  nowIso: string,
  quiet = false,
): number {
  const { op, def, before, out } = d;
  const actor = st.txn.actor ? JSON.stringify(st.txn.actor) : null;
  const meta = { origin: st.replicaId, actor, keyJson: op.k ? canonicalJson(op.k) : null };
  // Merged field HLCs; on insert a column the op omits (a NULL) is at op.h.
  const liveHlcs = (): Record<string, string> => {
    const m: Record<string, string> = {};
    if (out.effect === 'insert') for (const c of def.columns) m[c] = op.h;
    for (const [c, f] of Object.entries(out.next.fields)) m[c] = f.hlc;
    return m;
  };
  switch (out.effect) {
    case 'insert': {
      // The sealer sends the birth fingerprint as `bfp`, not in `a` (identity
      // columns are read from the live row at capture); the insert needs it.
      const values = localValues(db, def, out.next, out.written, d.refKeys);
      if (def.identity.includes(BIRTH_FP_COLUMN) && values[BIRTH_FP_COLUMN] == null && op.bfp) {
        values[BIRTH_FP_COLUMN] = op.bfp;
      }
      api.insertRow(op.t, op.u, values);
      api.setMergedRowMeta(op.t, op.u, {
        ...meta,
        fieldHlc: liveHlcs(),
        tombstone: null,
        bfp: op.bfp ?? null,
      });
      break;
    }
    case 'update': {
      // A journal-only transaction (T15089) journals a row as it stands, so a
      // column it writes with the value the row already holds is not written
      // again: an UPDATE fires the table's guards even when nothing changes,
      // and a write-once table refuses it. Its field HLC still moves with the
      // row meta below. A merge group is written whole: its capture holds every
      // member, and one without an intent would be sent as this device's own
      // new edit (T16418).
      const differs = (c: string): boolean =>
        before.fields[c] === undefined ||
        canonicalJson(before.fields[c].value) !== canonicalJson(out.next.fields[c]?.value ?? null);
      const groups = mergeGroupsOf(op.t, out.written);
      const changed = !isJournalVia(st.txn.via)
        ? out.written
        : out.written.filter((c) => (groups.find((g) => g.includes(c)) ?? [c]).some(differs));
      api.writeFields(op.t, op.u, localValues(db, def, out.next, changed, d.refKeys));
      api.setMergedRowMeta(op.t, op.u, { ...meta, fieldHlc: liveHlcs(), tombstone: null });
      break;
    }
    case 'delete':
    case 'tombstone': {
      if (out.effect === 'delete') api.deleteRow(op.t, op.u);
      clearFieldLeaves(db, op.t, op.u);
      api.setMergedRowMeta(op.t, op.u, {
        ...meta,
        fieldHlc: {},
        tombstone: out.next.tombstone,
        chash: api.rowMeta(op.t, op.u)?.chash ?? null,
        bfp: op.bfp ?? null,
      });
      break;
    }
    case 'none':
      // A later delete of a deleted row moves its tombstone forward.
      if (!out.next.live && out.next.tombstone !== before.tombstone) {
        api.setMergedRowMeta(op.t, op.u, {
          ...meta,
          fieldHlc: {},
          tombstone: out.next.tombstone,
          chash: api.rowMeta(op.t, op.u)?.chash ?? null,
        });
      }
      break;
  }
  if (out.next.live) {
    const leaves: Record<string, string> = {};
    const frontiers: Record<string, FieldFrontier | null> = {};
    for (const [c, f] of Object.entries(out.next.fields)) {
      const was = before.fields[c];
      if (f.leave !== undefined && f.leave !== was?.leave) leaves[c] = f.leave;
      if (canonicalJson(f.frontier ?? null) !== canonicalJson(was?.frontier ?? null)) {
        frontiers[c] = f.frontier ?? null;
      }
    }
    recordFieldLeaves(db, op.t, op.u, leaves);
    setFieldFrontiers(db, op.t, op.u, frontiers);
  }
  if (!quiet) {
    // A secret stays in the log only as this machine's ciphertext (T16930).
    const kept = (col: string) => !def.secret.has(col) || isMachineSealed(op.t, col);
    // The pre-merge values, so `--keep mine` can re-assert what an applied op overwrote (T13624).
    const local = before.live
      ? Object.fromEntries(
          Object.entries(before.fields)
            .filter(([col]) => kept(col))
            .map(([col, f]) => [col, f.value]),
        )
      : null;
    // And the values it did not take, which the inbox alone held (T16357).
    const incoming = Object.fromEntries(Object.entries(op.a ?? {}).filter(([col]) => kept(col)));
    recordConflicts(db, siteOf(st, opIdx), out.conflicts, st.replicaId, nowIso, local, incoming);
  }
  return out.conflicts.length;
}

/**
 * The page PAC-01 judges: only rows whose shape this transaction could have
 * changed (an insert, a re-key, or an op carrying `parent_id` or `type`).
 * A row that already broke the matrix before (legacy data) never voids an
 * unrelated edit of it; two valid ops that merge into a bad tree each carry
 * one of those columns, so nothing introduced is missed (T13244).
 */
export function treeShapePage(ops: readonly LedgerOp[]): PageRow[] {
  return ops
    .filter(
      (o) =>
        o.o === 'I' || o.o === 'K' || (o.a !== undefined && ('parent_id' in o.a || 'type' in o.a)),
    )
    .map((o) => ({
      table: o.t,
      uid: o.o === 'K' && o.nu ? o.nu : o.u,
      typeChanged: o.o === 'I' || (o.a !== undefined && 'type' in o.a),
    }));
}

/** The status of an applied transaction from its ops' results. */
function txnStatus(results: readonly OpResult[], conflicts: number): InboxStatus {
  const voided = results.filter((r) => r === 'void').length;
  const effective = results.filter((r) => r === 'applied').length;
  if (voided > 0 && effective === 0) return 'void';
  return conflicts > 0 ? 'conflict' : 'applied';
}

/** SQLite's primary result code for a constraint violation (trigger RAISE, FK, UNIQUE, CHECK, NOT NULL). */
const SQLITE_CONSTRAINT = 19;

/**
 * A write the store refused by rule: a guard trigger's `RAISE(ABORT)` or a
 * constraint (primary code SQLITE_CONSTRAINT). Anything else (disk full, I/O,
 * corruption, read-only, a schema error) is not the op's fault: it fails the
 * pass, to be retried, and never voids a remote op (T13239).
 */
function isGuardRefusal(err: unknown): err is Error {
  return (
    err instanceof Error &&
    'errcode' in err &&
    typeof err.errcode === 'number' &&
    (err.errcode & 0xff) === SQLITE_CONSTRAINT
  );
}

/**
 * The order to apply a transaction's ops in: its own order, except that an
 * insert another op references comes before that op (T13238). Netting keeps
 * each row's single op at its first capture, so `I A(parent = B)` can precede
 * `I B`; with immediate foreign keys A's insert would fail. Each row has one
 * op per transaction, so moving an insert never reorders a row's own ops. A
 * reference cycle keeps the original order (its first insert then fails as a
 * guard conflict). An insert is never hoisted ahead of an earlier delete on
 * its table, so a natural-key re-add keeps its order.
 */
function applyOrder(
  ops: readonly LedgerOp[],
  defs: (table: string) => CaptureTableDef | null,
): number[] {
  const insertAt = new Map<string, number>();
  ops.forEach((o, i) => {
    if (o.o === 'I') insertAt.set(rowKey(o.t, o.u), i);
  });
  const order: number[] = [];
  const state = new Map<number, 'visiting' | 'done'>();
  const visit = (i: number): void => {
    if (state.has(i)) return;
    state.set(i, 'visiting');
    const op = ops[i] as LedgerOp;
    // An insert never moves ahead of a delete on its table that preceded it:
    // a natural-key re-add (D X, I Y with X's key) must keep its order.
    if (op.o === 'I') {
      for (let k = 0; k < i; k++) {
        const prior = ops[k] as LedgerOp;
        if (prior.o === 'D' && prior.t === op.t && state.get(k) !== 'visiting') visit(k);
      }
    }
    const def = defs(op.t);
    for (const [col, v] of Object.entries(op.a ?? {})) {
      const target = def?.refs.get(col);
      if (!target || typeof v !== 'string') continue;
      const j = insertAt.get(rowKey(target.table, v));
      if (j !== undefined && j !== i && state.get(j) !== 'visiting') visit(j);
    }
    state.set(i, 'done');
    order.push(i);
  };
  ops.forEach((_, i) => {
    visit(i);
  });
  return order;
}

/** What the rest of the transaction still writes to a row. */
interface OwedWrite {
  /** Ops still to come on the row. */
  left: number;
  readonly columns: Set<string>;
  /** Whether one of them removes the row. */
  removes: boolean;
}

/** A parked column: the value the row held, and the spare one it holds now. */
interface ParkedValue {
  readonly held: LedgerWireValue;
  readonly spare: LedgerWireValue;
}

/**
 * The UNIQUE keys the rows of one transaction trade among themselves (T15958).
 * Renumbering criteria seals as net ops (1 to 2, 2 to 3), so whichever is
 * written first takes a key its sibling still holds. The holder is parked on a
 * spare value until its own op moves it.
 */
interface KeyTrade {
  /** Rows a later op of the transaction still writes, by {@link rowKey}. */
  readonly owed: Map<string, OwedWrite>;
  /** Parked columns, by {@link rowKey}. */
  readonly parked: Map<string, Map<string, ParkedValue>>;
  /** Spare numbers handed out: never reused, since an earlier one may still be held. */
  spares: number;
}

/** A parked row never moved off its spare value: the ops must apply without parking. */
class KeyTradeRefused extends Error {}

/**
 * A write of this store, replayed or come back in the stream, meets a value that another replica
 * wrote meanwhile, so neither had seen the other. For a secret no before-image tells that later:
 * keep the value that loses (T16930).
 */
function recordSecretRace(c: OpContext, opIdx: number, op: LedgerOp, before: RowState): void {
  for (const [column, mine] of Object.entries(op.a ?? {})) {
    const held = before.fields[column];
    if (!isMachineSealed(op.t, column) || held === undefined) continue;
    const theirs = held.value;
    const replica = parseHlc(held.hlc).replica;
    if (typeof mine !== 'string' || typeof theirs !== 'string' || mine === theirs) continue;
    if (replica === c.replica) continue;
    const own = op.fh?.[column] ?? op.h;
    const mineStands = compareHlc(parseHlc(own), parseHlc(held.hlc)) > 0;
    const conflict: MergeConflict = {
      kind: 'field',
      table: op.t,
      uid: op.u,
      columns: [column],
      resolution: mineStands ? 'incoming-dropped' : 'incoming-applied',
      opHlc: held.hlc,
      localHlc: own,
    };
    // Every pull until the write comes back replays it again.
    if (hasConflictBetween(c.db, conflict)) continue;
    const site = siteOf(c.st, opIdx);
    recordConflicts(
      c.db,
      site,
      [conflict],
      replica,
      c.nowIso,
      { [column]: mine },
      { [column]: theirs },
    );
  }
}

/** The trade of these ops; `removes` is the op kind that takes its row away (I when rewinding). */
function tradeOf(ops: readonly LedgerOp[], removes: 'D' | 'I'): KeyTrade {
  const owed = new Map<string, OwedWrite>();
  for (const op of ops) {
    const key = rowKey(op.t, op.u);
    const o = owed.get(key) ?? { left: 0, columns: new Set<string>(), removes: false };
    o.left += 1;
    if (op.o === removes) o.removes = true;
    if (op.o === 'U') for (const col of Object.keys(op.a ?? {})) o.columns.add(col);
    owed.set(key, o);
  }
  return { owed, parked: new Map(), spares: 0 };
}

/** Park the siblings holding a UNIQUE key `values` gives the row `uid`; returns the rows parked. */
function parkKeyHolders(
  c: OpContext,
  trade: KeyTrade | undefined,
  def: CaptureTableDef,
  uid: string,
  values: Readonly<Record<string, LedgerWireValue>>,
): string[] {
  const out: string[] = [];
  if (!trade || trade.owed.size === 0) return out;
  for (const holder of uniqueKeyHolders(c.db, def, uid, values)) {
    const key = rowKey(def.table, holder.uid);
    const owed = trade.owed.get(key);
    const column = holder.columns.find(
      (col) =>
        !def.refs.has(col) &&
        // The write API makes room for a criterion's place itself (T16060).
        !(def.table === CRITERIA && col === 'ordinal') &&
        (owed?.removes || owed?.columns.has(col)),
    );
    if (!owed || column === undefined) continue;
    const held = c.api.readRow(def.table, holder.uid)?.[column] ?? null;
    const cols = trade.parked.get(key) ?? new Map<string, ParkedValue>();
    trade.parked.set(key, cols);
    // One spare per parked value, outside every real ordinal.
    trade.spares += 1;
    const spare = typeof held === 'number' ? -(2 ** 40) - trade.spares : `parked:${holder.uid}`;
    c.api.writeFields(def.table, holder.uid, { [column]: spare });
    cols.set(column, { held, spare });
    out.push(key);
  }
  return out;
}

/** The row's state for a merge: a parked column reads as the value the row held. */
function rowStateIn(c: OpContext, def: CaptureTableDef, uid: string): RowState {
  const state = loadRowState(c.db, c.api, def, uid, c.replica);
  const parked = c.trade?.parked.get(rowKey(def.table, uid));
  if (!parked || !state.live) return state;
  const fields = { ...state.fields };
  for (const [col, p] of parked) {
    const f = fields[col];
    if (f) fields[col] = { ...f, value: p.held };
  }
  return { ...state, fields };
}

/** Close one op's part of the trade: its row is parked no more once it moved or went. */
function settleTrade(c: OpContext, trade: KeyTrade | undefined, op: LedgerOp): void {
  if (!trade) return;
  const key = rowKey(op.t, op.u);
  const owed = trade.owed.get(key);
  if (owed) {
    owed.left -= 1;
    if (owed.left === 0) trade.owed.delete(key);
  }
  const parked = trade.parked.get(key);
  if (!parked) return;
  const row = c.api.readRow(op.t, op.u);
  for (const [col, p] of parked) if (!row || row[col] !== p.spare) parked.delete(col);
  if (parked.size === 0) trade.parked.delete(key);
}

/**
 * Apply a transaction's ops inside the caller's savepoint `sp`, parking the
 * UNIQUE keys its rows trade. When a parked row keeps its key after all (its op
 * was refused or lost the merge), the savepoint is rolled back and the ops apply
 * again without parking, so the op that wanted the key is a guard conflict.
 */
function withKeyTrade<T>(
  c: OpContext,
  sp: string,
  ops: readonly LedgerOp[],
  run: (c: OpContext) => T,
): T {
  const trade = tradeOf(ops, 'D');
  const moves = decisionMoves.get(c.db)?.length ?? 0;
  try {
    const out = run({ ...c, trade });
    // @sync-invariant none:local-only control flow: caught below, nothing is refused
    if (trade.parked.size > 0) throw new KeyTradeRefused();
    return out;
  } catch (err) {
    if (!(err instanceof KeyTradeRefused)) throw err;
    c.db.exec(`ROLLBACK TO ${sp}`);
    decisionMoves.get(c.db)?.splice(moves);
    return run(c);
  }
}

/** Everything one op's apply needs. */
export interface OpContext {
  readonly db: DatabaseSync;
  readonly api: ApplyApi;
  readonly st: StagedTxn;
  readonly defs: (table: string) => CaptureTableDef | null;
  readonly replica: string;
  readonly nowIso: string;
  /**
   * Set while a rebase replays a local op (§3.5): the op is this replica's,
   * with its own actor; counter deltas are applied (the rewind took them
   * out); conflicts are not recorded here, since its echo records them.
   */
  readonly replay?: {
    readonly actor: LedgerActor | null;
    /** Told why an op the replay refuses stays rewound (its hold reason, Rule 5). */
    readonly onVoid?: (conflicts: readonly MergeConflict[]) => void;
  };
  /**
   * The transaction is inherited history: a late transaction of a replica
   * retired earlier in the stream (§3.5 D5, T13278). It applies as an
   * ordinary op, but its merge conflicts are not recorded against the
   * successor's reconcile; a void (the op refused) is still recorded.
   */
  readonly history?: boolean;
  /** The UNIQUE keys this transaction's rows trade; absent when nothing is parked (T15958). */
  readonly trade?: KeyTrade;
}

const voidWith = (
  c: OpContext,
  opIdx: number,
  conflict: MergeConflict,
): { readonly result: OpResult; readonly conflicts: number } => {
  if (!c.replay) {
    recordConflicts(c.db, siteOf(c.st, opIdx), [conflict], c.st.replicaId, c.nowIso);
  } else {
    c.replay.onVoid?.([conflict]);
  }
  return { result: 'void', conflicts: 1 };
};

/** Apply a K op: move the row to its new uid (and birth fingerprint). */
function applyRekey(
  c: OpContext,
  opIdx: number,
  op: LedgerOp,
): { readonly result: OpResult; readonly conflicts: number } {
  const nu = op.nu ?? op.u;
  const oldLive = rowExists(c.api, op.t, op.u);
  const newLive = nu !== op.u && rowExists(c.api, op.t, nu);
  // The re-keyed row's later ops, and its origin's earlier references, follow
  // it (T12341 §6.4 step 1, T13397).
  const oldFp = op.obfp ?? op.bfp;
  if (oldFp && nu !== op.u) {
    recordUidAlias(
      c.db,
      {
        table: op.t,
        oldUid: op.u,
        oldBfp: oldFp,
        newUid: nu,
        // T14335: the K's bfp is the fingerprint after the re-key.
        newBfp: op.bfp ?? null,
        // A replayed K is this replica's own, whatever transaction it follows (T16251).
        origin: c.replay ? c.replica : c.st.replicaId,
        hlc: op.h,
      },
      c.nowIso,
    );
  }
  // Already re-keyed, deleted, or never placed here (a held loser): the alias is all.
  if (!oldLive) return { result: 'skipped', conflicts: 0 };
  // A K names the row it moves by (uid, old fingerprint): a live row holding
  // that uid with another fingerprint is the collision's winner, and a re-key
  // of the other row never touches it (T12341 §6.4, T13394).
  const def = c.defs(op.t);
  if (def && op.obfp && uidCollision(c.db, def, { ...op, o: 'U', bfp: op.obfp }, 'op-voided')) {
    return { result: 'skipped', conflicts: 0 };
  }
  // Two page nodes became one (T16251) and the one that keeps the uid is
  // deleted here: where the re-key came first, that delete took the row too.
  const there = op.t === PAGE_NODES && !newLive ? readRowMetaFull(c.db, op.t, nu) : undefined;
  if (there?.deleted && op.bfp !== op.obfp && there.bfp === op.bfp) {
    cascadeDelete(c, op.t, op.u, there.hlc, there.actor);
    return { result: 'applied', conflicts: 0 };
  }
  if (newLive || (nu !== op.u && c.api.rowMeta(op.t, nu) !== undefined)) {
    return voidWith(c, opIdx, {
      kind: 'uid-collision',
      table: op.t,
      uid: op.u,
      columns: [UID_COLUMN],
      resolution: 'op-voided',
      opHlc: op.h,
    });
  }
  // Local captures and unsent ops still naming the old uid follow it (§3.3 G).
  // First: remapping after the re-key would rewrite the re-key's own capture,
  // and it would no longer match its `*K` intent.
  const refsSince = ownRekeyHlc(c.db, op.t, op.u, c.replica);
  remapPending(c.db, {
    table: op.t,
    oldUid: op.u,
    newUid: nu,
    newBfp: op.bfp ?? null,
    ...(oldFp ? { oldBfp: oldFp } : {}),
    ...(refsSince ? { refsSince } : {}),
  });
  c.api.rekeyRow(op.t, op.u, nu, op.bfp ?? null);
  // Another replica settled a uid collision by re-keying a loser this replica
  // had placed: its own earlier references to the old uid meant this row, so
  // it owes the re-key's announcement (T13399).
  if (op.obfp && nu !== op.u && c.st.replicaId !== c.replica && hadUidCollision(c.db, op.t, op.u)) {
    markAliasPlaced(c.db, op.t, op.u, op.obfp);
  }
  return { result: 'applied', conflicts: 0 };
}

/**
 * Delete a row and, depth-first, its CASCADE sync-set children, each with a
 * tombstone. `seen` stops a reference cycle in the data. Children without a
 * uid are not listed (`childRows`), so SQLite's own cascade removes them
 * with no intent; every sync-set row has a uid while row uids are on.
 */
function cascadeDelete(
  c: OpContext,
  table: string,
  uid: string,
  h: string,
  actor: string | null,
  seen: Set<string> = new Set(),
): void {
  if (seen.has(rowKey(table, uid))) return;
  seen.add(rowKey(table, uid));
  for (const child of c.api.childRows(table, uid)) {
    if (child.key.onDelete === 'CASCADE') {
      cascadeDelete(c, child.key.child, child.uid, h, actor, seen);
    }
  }
  c.api.deleteRow(table, uid);
  clearFieldLeaves(c.db, table, uid);
  c.api.setMergedRowMeta(table, uid, {
    fieldHlc: {},
    tombstone: h,
    origin: c.st.replicaId,
    actor,
    chash: c.api.rowMeta(table, uid)?.chash ?? null,
  });
}

/**
 * Decide and apply one op against the store as it is now, inside its own
 * savepoint: a guard refusal rolls back only this op and records it.
 */
export function applyOne(
  c: OpContext,
  opIdx: number,
  op: LedgerOp,
): { readonly result: OpResult; readonly conflicts: number } {
  if (op.o === 'K') {
    // A re-key gets the same savepoint and guard path as any op (T13239).
    const sp = `apply_op_${opIdx}`;
    c.db.exec(`SAVEPOINT ${sp}`);
    try {
      const r = applyRekey(c, opIdx, op);
      c.db.exec(`RELEASE ${sp}`);
      return r;
    } catch (err) {
      c.db.exec(`ROLLBACK TO ${sp}`);
      c.db.exec(`RELEASE ${sp}`);
      if (!isGuardRefusal(err)) throw err;
      return voidWith(c, opIdx, {
        kind: 'guard',
        table: op.t,
        uid: op.u,
        columns: [UID_COLUMN],
        rule: err.message.slice(0, 200),
        resolution: 'op-voided',
        opHlc: op.h,
      });
    }
  }
  const def = c.defs(op.t);
  // @sync-invariant none:input-shape planning refused-schema'd every op on an unknown table
  if (!def) throw new Error(`apply: ${op.t} is not a sync-set table`);
  // Planning holds a collision; a replay or a row placed since is refused here.
  const collision = uidCollision(c.db, def, op, 'op-voided');
  if (collision !== null) return voidWith(c, opIdx, collision);
  const refKeys = new Map<string, LedgerWireValue>();
  for (const [col, v] of Object.entries(op.a ?? {})) {
    const target = def.refs.get(col);
    if (!target || typeof v !== 'string') continue;
    const ref = resolveRef(c.db, target, v);
    if (ref.kind === 'row') {
      refKeys.set(col, ref.key);
      continue;
    }
    // Planning saw it; a tombstoned target is a revivable dangling reference.
    return voidWith(c, opIdx, {
      kind: 'dangling-ref',
      table: op.t,
      uid: op.u,
      columns: [col],
      resolution: 'op-voided',
      opHlc: op.h,
    });
  }
  const before = rowStateIn(c, def, op.u);
  const { out, renameLocal } = yieldDocSlug(
    c.db,
    op,
    applyOp(
      before,
      c.replay ? op : journalGroups(ownEcho(op, c.st, c.replica), c.st, before, def.columns),
      {
        table: mergeSpecFor(op.t, def.columns),
        actorOp: (c.replay ? c.replay.actor?.op : c.st.txn.actor?.op) ?? null,
        writer: c.replay ? c.replica : c.st.replicaId,
        sentByItself: (w) => sentByItself(c.db, c.st.key.stream, w),
      },
    ),
    c.trade,
  );
  const live =
    out.effect === 'delete'
      ? c.api.childRows(op.t, op.u).filter((x) => x.key.onDelete === 'CASCADE')
      : [];
  if (live.length > 0) {
    if (parentDeletePolicy(op.t) === 'conflict') {
      return voidWith(c, opIdx, {
        kind: 'delete-with-live-children',
        table: op.t,
        uid: op.u,
        columns: live.map((x) => `${x.key.child}:${x.uid}`).sort(),
        resolution: 'op-voided',
        opHlc: op.h,
      });
    }
  }
  const keyMove = displayKeyMove(def, before, out);
  const sp = `apply_op_${opIdx}`;
  c.db.exec(`SAVEPOINT ${sp}`);
  let parked: readonly string[] = [];
  try {
    if (out.effect === 'insert' || out.effect === 'update') {
      const values = localValues(c.db, def, out.next, out.written, refKeys);
      parked = parkKeyHolders(c, c.trade, def, op.u, values);
    }
    // A display key that moves leaves its referrers behind until they follow.
    if (keyMove) c.db.exec('PRAGMA defer_foreign_keys = ON');
    if (renameLocal) c.api.writeFields(op.t, renameLocal.uid, { slug: renameLocal.slug });
    // cascade-with-ops: the remaining children go first, with ops' tombstones.
    const actor = c.st.txn.actor ? JSON.stringify(c.st.txn.actor) : null;
    for (const x of live) cascadeDelete(c, x.key.child, x.uid, op.h, actor);
    const st: StagedTxn = c.replay
      ? { ...c.st, replicaId: c.replica, txn: { ...c.st.txn, actor: c.replay.actor } }
      : c.st;
    const history = c.history === true && out.status !== 'void';
    const ownWrite = !history && (c.replay !== undefined || c.st.replicaId === c.replica);
    // recordSecretRace lists those of a write of this store, seen from here.
    const conflicts = ownWrite
      ? out.conflicts.filter((x) => !x.columns.every((col) => isMachineSealed(op.t, col)))
      : out.conflicts;
    const recorded = effect(
      c.db,
      c.api,
      st,
      opIdx,
      { op, def, before, out: { ...out, conflicts }, refKeys },
      c.nowIso,
      c.replay !== undefined || history,
    );
    if (ownWrite) recordSecretRace(c, opIdx, op, before);
    if (keyMove) followDisplayKey(c, op.t, op.u, keyMove);
    const n = history ? 0 : recorded;
    c.db.exec(`RELEASE ${sp}`);
    const result: OpResult =
      out.status === 'applied' || out.status === 'partial'
        ? 'applied'
        : out.status === 'void'
          ? 'void'
          : 'skipped';
    if (c.replay && result === 'void') c.replay.onVoid?.(out.conflicts);
    return { result, conflicts: n };
  } catch (err) {
    c.db.exec(`ROLLBACK TO ${sp}`);
    c.db.exec(`RELEASE ${sp}`);
    if (!isGuardRefusal(err)) throw err;
    for (const key of parked) c.trade?.parked.delete(key);
    return voidWith(c, opIdx, {
      kind: 'guard',
      table: op.t,
      uid: op.u,
      columns: [...out.written],
      rule: err.message.slice(0, 200),
      resolution: 'op-voided',
      opHlc: op.h,
    });
  }
}

/** The docs table whose UNIQUE slug two devices can both claim (T12919). */
const DOC_SLUG_TABLE = 'docs_attachments';

/**
 * Two devices that add different docs under one slug (T12919, #2260 review):
 * the UNIQUE slug index would void one insert and leave that doc on one
 * replica only. Instead the row with the greater uid yields the slug, renamed
 * `<slug>-<last 8 hex of its uid>`, on every replica alike whatever order the
 * ops arrive in, and a `key-collision` conflict records it. Same-content docs
 * never get here: their natural uid over sha256 is one row.
 *
 * A holder whose slug a later op of the same transaction moves does not
 * collide: the two rows trade it (T15958).
 *
 * @returns The outcome to apply, and the local row to rename first when the
 *   local row yields.
 */
function yieldDocSlug(
  db: DatabaseSync,
  op: LedgerOp,
  out: OpOutcome,
  trade: KeyTrade | undefined,
): { readonly out: OpOutcome; readonly renameLocal: { uid: string; slug: string } | null } {
  const none = { out, renameLocal: null };
  if (op.t !== DOC_SLUG_TABLE || !out.next.live || !out.written.includes('slug')) return none;
  const field = out.next.fields.slug;
  if (!field || typeof field.value !== 'string') return none;
  const holder = db
    .prepare(
      `SELECT "${UID_COLUMN}" AS uid FROM main.${DOC_SLUG_TABLE} WHERE slug = ? AND uid <> ?`,
    )
    .get(field.value, op.u) as { uid: string | null } | undefined;
  if (!holder?.uid) return none;
  const owed = trade?.owed.get(rowKey(DOC_SLUG_TABLE, holder.uid));
  if (owed?.removes || owed?.columns.has('slug')) return none;
  const loser = holder.uid > op.u ? holder.uid : op.u;
  const slug = yieldedDocSlug(field.value, loser);
  const conflicts = [
    ...out.conflicts,
    {
      kind: 'key-collision' as const,
      table: op.t,
      uid: loser,
      columns: ['slug'],
      rule: 'docs.slug.yield',
      resolution: 'incoming-applied' as const,
      opHlc: op.h,
    },
  ];
  if (loser === holder.uid)
    return { out: { ...out, conflicts }, renameLocal: { uid: loser, slug } };
  const fields = { ...out.next.fields, slug: { ...field, value: slug } };
  return { out: { ...out, next: { ...out.next, fields }, conflicts }, renameLocal: null };
}

/** Decision key moves applied in the current apply call, by store (T13433). */
const decisionMoves = new WeakMap<DatabaseSync, DecisionKeyMove[]>();

/** A counter display key an applied update moves (T13405), or null. */
function displayKeyMove(
  def: CaptureTableDef,
  before: RowState,
  out: { readonly effect: string; readonly next: RowState },
): { readonly column: string; readonly from: string; readonly to: string } | null {
  const column = displayKeyColumn(def.table);
  if (!column || out.effect !== 'update' || !before.live) return null;
  const from = before.fields[column]?.value;
  const to = out.next.fields[column]?.value;
  return typeof from === 'string' && typeof to === 'string' && from !== to
    ? { column, from, to }
    : null;
}

/**
 * Point the local rows that reference a moved display key at the new key
 * (T13405): a replica that had placed a re-minted loser keeps its own
 * children on it, never on the winner that takes the old key. Writes go
 * through the write API, so each is an apply intent, not a local change.
 */
function followDisplayKey(
  c: OpContext,
  table: string,
  uid: string,
  move: { readonly column: string; readonly from: string; readonly to: string },
): void {
  // Its own text references re-point after the passes, in a local frame (T13433).
  if (table === 'brain_decisions' && !c.replay) {
    const moves = decisionMoves.get(c.db) ?? [];
    moves.push({ uid, from: move.from, to: move.to });
    decisionMoves.set(c.db, moves);
  }
  for (const ref of displayKeyReferrers(c.db, c.defs, table, move.column)) {
    const rows = c.db
      .prepare(
        `SELECT "${UID_COLUMN}" AS uid FROM main."${ref.table.replaceAll('"', '""')}" WHERE "${ref.column.replaceAll('"', '""')}" = ? AND "${UID_COLUMN}" IS NOT NULL`,
      )
      .all(move.from) as Array<{ uid: string }>;
    for (const r of rows) c.api.writeFields(ref.table, r.uid, { [ref.column]: move.to });
  }
  if (table !== 'tasks_tasks') return;
  // Its parent's child criterion names it in a text key. The re-mint does not
  // write it when its origin had already deleted the criterion (T16060).
  const child = c.db
    .prepare(
      `SELECT uid, task_id AS task FROM main.${CRITERIA} WHERE source_key = ? AND uid IS NOT NULL`,
    )
    .all(`child:${move.from}`) as Array<{ uid: string; task: string }>;
  const taken = c.db.prepare(`SELECT 1 FROM main.${CRITERIA} WHERE task_id = ? AND source_key = ?`);
  for (const r of child) {
    if (taken.get(r.task, `child:${move.to}`) !== undefined) continue;
    c.api.writeFields(CRITERIA, r.uid, { source_key: `child:${move.to}` });
  }
  // The same for an id derived from the old number, while that delete waits
  // here: the task that keeps the number derives the same id.
  const named = c.db
    .prepare(
      `SELECT uid, id, task_id AS task, kind, text, source_key AS source FROM main.${CRITERIA}
        WHERE (task_id = ? OR source_key = ?) AND uid IS NOT NULL`,
    )
    .all(move.to, `child:${move.to}`) as Array<{
    uid: string;
    id: string;
    task: string;
    kind: string;
    text: string;
    source: string | null;
  }>;
  const lost = named.filter((r) => {
    const source = r.source === `child:${move.to}` ? `child:${move.from}` : r.source;
    const identity = r.kind === 'text' ? r.text : (source ?? '');
    return r.id === buildAcRowId(r.task === move.to ? move.from : r.task, identity);
  });
  if (lost.length > 0) {
    const deleted = new Set(
      stagedOps(c.db, c.st.key.stream)
        .filter((o) => o.o === 'D' && o.t === CRITERIA)
        .map((o) => o.u),
    );
    for (const r of lost) if (deleted.has(r.uid)) c.api.writeFields(CRITERIA, r.uid, { id: r.uid });
  }
  followLocalTaskRefs(c.db, c.defs, move.from, move.to);
}

/** What a scoped rebase does around one incoming transaction (§3.5 Rule 3). */
interface RebasePlan {
  /** Local transactions to rewind, in local commit order. */
  readonly rewind: readonly UnsequencedTxn[];
  /** Of those, the ones to replay after the incoming transaction applies. */
  readonly replay: readonly UnsequencedTxn[];
  /** The local transaction the incoming one echoes, when it is ours. */
  readonly own: UnsequencedTxn | null;
  /** Every unsequenced local transaction in local commit order, rewound or not. */
  readonly locals: readonly UnsequencedTxn[];
}

/** The rows a transaction's ops write (a re-key's both uids). */
export function touchedRows(ops: readonly LedgerOp[]): TouchedRow[] {
  return ops.flatMap((o) =>
    o.o === 'K' && o.nu && o.nu !== o.u
      ? [
          { table: o.t, uid: o.u },
          { table: o.t, uid: o.nu },
        ]
      : [{ table: o.t, uid: o.u }],
  );
}

/**
 * Give the unfilled natural-key rows `ops` name their uid (T13273): the
 * op's key (`k`, references as uids) resolved to local keys. A key whose
 * reference does not resolve is left for planning to judge.
 */
function adoptNaturalRows(
  db: DatabaseSync,
  api: ApplyApi,
  defs: (table: string) => CaptureTableDef | null,
  ops: readonly LedgerOp[],
): void {
  for (const op of ops) {
    const def = defs(op.t);
    if (!def || !op.k) continue;
    const local: Record<string, LedgerWireValue> = {};
    let resolved = true;
    for (const [col, v] of Object.entries(op.k)) {
      if (typeof v === 'object' && v !== null && '$inc' in v) {
        resolved = false;
        break;
      }
      const target = def.refs.get(col);
      if (target && typeof v === 'string') {
        const ref = resolveRef(db, target, v);
        if (ref.kind !== 'row') {
          resolved = false;
          break;
        }
        local[col] = ref.key;
      } else {
        local[col] = v;
      }
    }
    if (resolved) api.adoptNaturalRow(op.t, op.u, local);
  }
}

/**
 * A staged transaction with every op's local-only column values removed: the
 * local INTEGER PRIMARY KEY (T12896) and every `local-only` override
 * (T13719). This build never sends them; an older build's op, or one captured
 * before a column was reclassified, still may. The receiver drops them rather
 * than refuse the column (the merge knows only captured columns), collide
 * with its own row of that id, or overwrite a device's own value; an insert
 * takes the local default.
 *
 * Retired columns (`RETIRED_SYNC_COLUMNS`, T14311) this store's table no
 * longer has are dropped the same way, from I, U and D images alike: a store
 * that dropped a column never gains it back, so refusing an older peer's op
 * would hold the stream forever. Any other unknown column is still refused.
 *
 * An op on a table that never leaves its device ({@link isDeviceOnlyTable}) is
 * left out whole (T16694). New ones are not staged; an older release staged them.
 */
function withoutLocalColumns(
  st: StagedTxn,
  defs: (table: string) => CaptureTableDef | null,
): StagedTxn {
  const ops = withoutLocalValues(st.txn.ops, defs);
  const same = ops.length === st.txn.ops.length && ops.every((op, i) => op === st.txn.ops[i]);
  return same ? st : { ...st, txn: { ...st.txn, ops } };
}

/** The ops of {@link withoutLocalColumns}; one that names no such column is returned as is. */
function withoutLocalValues(
  all: readonly LedgerOp[],
  defs: (table: string) => CaptureTableDef | null,
): LedgerOp[] {
  return all
    .filter((op) => !isDeviceOnlyTable(op.t))
    .map((op): LedgerOp => {
      const def = defs(op.t);
      const local = new Set([
        ...(def?.localOnly ?? (def?.localRowid ? [def.localRowid] : [])),
        ...(def?.retired ?? []),
      ]);
      const has = (v: Readonly<Record<string, unknown>> | undefined): boolean =>
        v !== undefined && Object.keys(v).some((k) => local.has(k));
      if (!has(op.a) && !has(op.b) && !has(op.fh)) return op;
      return {
        ...op,
        ...(op.a ? { a: omitKeys(op.a, local) } : {}),
        ...(op.b ? { b: omitKeys(op.b, local) } : {}),
        ...(op.fh ? { fh: omitKeys(op.fh, local) } : {}),
      };
    });
}

/** `record` without `keys`. */
function omitKeys<V>(
  record: Readonly<Record<string, V>>,
  keys: ReadonlySet<string>,
): Record<string, V> {
  const out: Record<string, V> = {};
  for (const [k, v] of Object.entries(record)) if (!keys.has(k)) out[k] = v;
  return out;
}

/** Whether `op` writes an append-only table (insert-only rows, never rewound). */
function isAppendOnly(defs: (table: string) => CaptureTableDef | null, op: LedgerOp): boolean {
  return defs(op.t)?.appendOnly === true;
}

/**
 * The rows ops write or reference, widened by what their guards and checks
 * read (their footprint, Rule 3; R7-6), by row key.
 */
function footprintOf(
  db: DatabaseSync,
  ops: readonly LedgerOp[],
  defs: (table: string) => CaptureTableDef | null,
): Map<string, TouchedRow> {
  const out = new Map<string, TouchedRow>();
  const add = (table: string, uid: string): void => {
    out.set(rowKey(table, uid), { table, uid });
  };
  widenFootprint(db, ops, defs, add);
  for (const o of ops) {
    add(o.t, o.u);
    if (o.o === 'K' && o.nu) add(o.t, o.nu);
    const def = defs(o.t);
    for (const [col, v] of Object.entries(o.a ?? {})) {
      const target = def?.refs.get(col);
      if (target && typeof v === 'string') add(target.table, v);
    }
  }
  return out;
}

/**
 * Whether an own echo may apply in place and be sequenced (the fast path,
 * Rule 3): no foreign touch of its footprint since its commit, and no later
 * unsequenced local transaction on that footprint (the echo would otherwise
 * apply over that transaction's effects). Otherwise a rebase decides.
 */
function echoInPlace(
  db: DatabaseSync,
  fp: ReadonlyMap<string, TouchedRow>,
  local: UnsequencedTxn,
  position: number,
  latest: ReadonlyMap<string, number>,
): boolean {
  if (txnHasHold(db, local.txn)) return false;
  if (!ownEchoFastPath(db, local, [...fp.values()])) return false;
  for (const key of fp.keys()) if ((latest.get(key) ?? -1) > position) return false;
  return true;
}

/**
 * Grow `scope` over `locals` to a fixed point (Rule 3): a local transaction
 * whose footprint meets `reach` joins, and its footprint joins `reach`. The
 * rewind set, in local commit order, or null when it is empty or a member
 * has an op without row undo (it cannot be rewound: apply in place, as
 * before undo existed).
 */
function scopeRewind(
  db: DatabaseSync,
  locals: readonly UnsequencedTxn[],
  footprints: ReadonlyMap<string, readonly string[]>,
  reach: Set<string>,
  scope: Set<string>,
): UnsequencedTxn[] | null {
  if (!reach.size && !scope.size) return null;
  for (let grown = true; grown; ) {
    grown = false;
    for (const l of locals) {
      if (scope.has(l.txn)) continue;
      const fp = footprints.get(l.txn) ?? [];
      if (fp.some((k) => reach.has(k))) {
        scope.add(l.txn);
        for (const k of fp) reach.add(k);
        grown = true;
      }
    }
  }
  const rewind = locals.filter((l) => scope.has(l.txn));
  if (rewind.length === 0) return null;
  for (const l of rewind) {
    for (let i = 0; i < l.ops.length; i++) if (!readRowUndo(db, l.txn, i)) return null;
  }
  return rewind;
}

/**
 * Plan the scoped rebase around one own echo the post-apply checks refused
 * while it sat in place (Rule 6): its transaction and the local ones its
 * footprint reaches, leaving out those the page already rewound.
 */
function planOwnRebase(
  db: DatabaseSync,
  st: StagedTxn,
  defs: (table: string) => CaptureTableDef | null,
  exclude: ReadonlySet<string>,
): RebasePlan | null {
  const all = followOwnRekeys(db, unsequencedLocalTxns(db));
  const locals = all.filter((l) => !exclude.has(l.txn));
  const own = locals.find((l) => l.txn === st.txn.txn) ?? null;
  if (!own) return null;
  const reach = new Set(footprintOf(db, st.txn.ops, defs).keys());
  for (const k of footprintOf(db, own.ops, defs).keys()) reach.add(k);
  const footprints = new Map(
    locals.map((l) => [l.txn, [...footprintOf(db, l.ops, defs).keys()]] as const),
  );
  const rewind = scopeRewind(db, locals, footprints, reach, new Set([own.txn]));
  return rewind ? { rewind, replay: rewind.filter((l) => l !== own), own, locals: all } : null;
}

/**
 * Plan a page's scoped rebase (Rule 3): the unsequenced local transactions
 * whose footprint meets a foreign transaction of the page, or an own echo
 * of the page that fails the fast path or that receivers would not take whole
 * (T15958), to a fixed point. Null when none.
 */
function planPageRebase(
  db: DatabaseSync,
  api: ApplyApi,
  page: readonly StagedTxn[],
  defs: (table: string) => CaptureTableDef | null,
  localReplica: string,
  parsed: Map<string, LedgerOp>,
): { readonly plan: RebasePlan | null; readonly inPlace: ReadonlySet<string> } {
  const inPlace = new Set<string>();
  if (page.every((st) => st.replicaId === localReplica)) {
    const pending = db.prepare(
      `SELECT 1 FROM _sync_txn t WHERE txn = ? AND state IN ('sealed','segmented')
       AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = t.txn)`,
    );
    if (!page.some((st) => pending.get(st.txn.txn))) return { plan: null, inPlace };
  }
  const locals = followOwnRekeys(db, unsequencedLocalTxns(db, parsed));
  if (locals.length === 0) return { plan: null, inPlace };
  // Footprints consult live rows. Index them once per page, never across commits.
  const latest = new Map<string, number>();
  const footprints = new Map<string, string[]>();
  for (const [i, l] of locals.entries()) {
    const keys = [...footprintOf(db, l.ops, defs).keys()];
    footprints.set(l.txn, keys);
    for (const key of keys) latest.set(key, i);
  }
  const reach = new Set<string>();
  const scope = new Set<string>();
  for (const st of page) {
    const fp = footprintOf(db, st.txn.ops, defs);
    if (st.replicaId === localReplica) {
      const i = locals.findIndex((l) => l.txn === st.txn.txn);
      const own = locals[i];
      if (!own) continue;
      if (
        echoInPlace(db, fp, own, i, latest) &&
        !mergeWouldDiffer(db, { api, defs }, localReplica, st)
      ) {
        inPlace.add(own.txn);
        continue;
      }
      scope.add(own.txn);
      for (const k of footprints.get(own.txn) ?? []) reach.add(k);
    }
    for (const k of fp.keys()) reach.add(k);
  }
  const rewind = scopeRewind(db, locals, footprints, reach, scope);
  for (const l of rewind ?? []) inPlace.delete(l.txn);
  return { plan: rewind ? { rewind, replay: rewind, own: null, locals } : null, inPlace };
}

/**
 * Wire values with references turned into local keys (unresolvable ones drop
 * to NULL). A key derived from a stored uid (T15944) falls back to that uid: a
 * rewind restores a row the store already held, and its uid is what names it.
 */
function toLocal(
  db: DatabaseSync,
  def: CaptureTableDef,
  values: Readonly<Record<string, LedgerWireValue>>,
): Record<string, LedgerWireValue> {
  const out: Record<string, LedgerWireValue> = {};
  for (const [col, v] of Object.entries(values)) {
    if (col === UID_COLUMN) continue;
    const target = def.refs.get(col);
    if (target && typeof v === 'string') {
      const ref = resolveRef(db, target, v);
      out[col] = ref.kind === 'row' ? ref.key : null;
    } else {
      out[col] = v;
    }
  }
  for (const [col, src] of def.refSources ?? []) {
    const uid = values[src.uidColumn];
    if (typeof uid !== 'string' || col in values) continue;
    const ref = resolveRef(db, src, uid);
    out[col] = ref.kind === 'row' ? ref.key : uid;
  }
  return out;
}

/** Put back what a rewound insert kept, once its insert applied again. */
function restoreKept(
  c: OpContext,
  op: LedgerOp,
  result: OpResult,
  kept: ReadonlyMap<string, KeptRow>,
): void {
  if (op.o !== 'I' || result !== 'applied') return;
  const k = kept.get(rowKey(op.t, op.u));
  if (!k) return;
  if (k.local) c.api.writeLocalOnly(op.t, op.u, k.local);
  c.api.writeLocalDescendants(k.descendants);
}

/** Re-snapshot op `i`'s row undo with the row as it stands now (D2). */
function resnapshotOp(c: OpContext, l: UnsequencedTxn, i: number, op: LedgerOp): void {
  const def = c.defs(op.t);
  if (!def) return;
  const state = rowStateIn(c, def, op.u);
  const now: Record<string, LedgerWireValue> = {};
  const cols = op.o === 'U' ? Object.keys(op.a ?? {}) : Object.keys(state.fields);
  for (const col of cols) {
    const f = state.fields[col];
    if (f) now[col] = f.value;
  }
  resnapshotRowUndo(c.db, l.txn, i, op.t, op.u, now);
}

/**
 * Rewind the plan's local transactions, newest op first (Rules 2, 4): each
 * row's values go back to what they were before the op (its last replay's
 * snapshot, else the sealed op's own before-image), and its row meta, leaves
 * and frontiers back to the op's row undo. Capture, guard and side-effect
 * triggers are suspended; local-only columns of rewound inserts are kept for
 * the replay (R7-2).
 */
/** What a rewind leaves its replay: kept inserts and each op's after-meta. */
interface Rewound {
  /** What rewound inserts kept, by row key. */
  readonly kept: Map<string, KeptRow>;
  /** Each rewound op's row meta as the op left it, by {@link opKey}. */
  readonly after: Map<string, RowMetaFull | null>;
  /** The uids ({@link uidClaim}) and counter keys ({@link keyClaim}) rewound inserts keep a claim on (T16060). */
  readonly claims: ReadonlyMap<string, string>;
  /** An own transaction's ops under the keys its rows have by now (T16060). */
  readonly ownOps: (txn: string, ops: readonly LedgerOp[]) => readonly LedgerOp[];
}

const opKey = (txn: string, idx: number): string => `${txn}\u0000${idx}`;

/** A one-line conflict preview of why a replay refused an op (Rule 5). */
function describeConflicts(cs: readonly MergeConflict[]): string {
  return cs
    .map(
      (x) =>
        `${x.kind}${x.rule ? ` (${x.rule})` : ''} on ${x.table}/${x.uid}${x.columns.length > 0 ? ` [${x.columns.join(', ')}]` : ''}`,
    )
    .join('; ');
}

function rewindTxns(c: OpContext, plan: RebasePlan): Rewound {
  const kept = new Map<string, KeptRow>();
  const after = new Map<string, RowMetaFull | null>();
  const claims = new Map<string, string>();
  for (const [txn, i, op] of plan.rewind.flatMap((l) =>
    l.ops.map((o, i) => [l.txn, i, o] as const),
  )) {
    if (!c.defs(op.t)) continue; // its table no longer syncs (T16703)
    // One held out of its table since comes back under its uid too.
    if (op.o === 'I' && op.bfp && (rowExists(c.api, op.t, op.u) || heldOp(c.db, txn, i))) {
      claims.set(uidClaim(op.t, op.u), op.bfp);
    }
    const col = op.o === 'I' ? foldKeyColumn(op.t) : null;
    const key = col ? c.api.readRow(op.t, op.u)?.[col] : undefined;
    if (typeof key === 'string') claims.set(keyClaim(op.t, key), op.u);
  }
  // A re-mint need not be rewound itself: its rows may be out of the plan's reach.
  // Found once: every rewound and replayed transaction asks, over the whole backlog (T15193).
  const positions = new Map(plan.locals.map((r, i) => [r.txn, i] as const));
  const renames = plan.locals.flatMap((r, i) =>
    isDisplayRename(r.ops) ? [{ at: i, ops: r.ops }] : [],
  );
  const renamesAfter = (l: UnsequencedTxn): Array<readonly LedgerOp[]> => {
    const from = positions.get(l.txn) ?? -1;
    return renames.filter((r) => r.at > from).map((r) => r.ops);
  };
  // T13868: rewind skips append-only children, so undoing a parent's INSERT
  // leaves them pointing at it until the stream or the replay puts it back.
  // Rewind, apply and replay share this frame's transaction: check FKs at COMMIT.
  c.db.exec('PRAGMA defer_foreign_keys = ON');
  withTriggersSuspended(c.db, ['capture', 'guard', 'side-effect'], 'rewind', () => {
    for (const l of [...plan.rewind].reverse()) {
      // A journal-only transaction (the repair diff, a rebind reconcile;
      // journal spec §4.4) journals rows as they already stood and changes no
      // value, so its rewind restores row meta only (T15089). An fk_orphans
      // repair writes for real and rewinds like any write. Undoing its ops as
      // writes deleted every row its I journaled and re-inserted its orphan
      // D's row from an empty image (NOT NULL), and the echo could then void
      // rows whose references it inserts later in the same transaction.
      const journalOnly = l.journalOnly;
      // A re-mint stays: undone, its row would go back to a number that is no
      // longer its own (T16060). Inserts return under it through `ownOps`.
      // Neither is a re-key: another row may hold the old uid now (T16251).
      const stays = l.rekey || isDisplayRename(l.ops);
      adoptNaturalRows(c.db, c.api, c.defs, l.ops);
      const trade = tradeOf(l.ops, 'I');
      const park = (def: CaptureTableDef, uid: string, vals: Record<string, LedgerWireValue>) =>
        parkKeyHolders(c, trade, def, uid, vals);
      for (let i = l.ops.length - 1; i >= 0; i--) {
        const op = l.ops[i] as LedgerOp;
        const def = c.defs(op.t);
        const undo = readRowUndo(c.db, l.txn, i);
        if (!def || !undo || def.appendOnly) {
          settleTrade(c, trade, op);
          continue;
        }
        const exists = (uid: string): boolean => c.api.readRow(op.t, uid) !== null;
        // A held op is decided again: lift its hold, keep what it kept.
        const held = heldOp(c.db, l.txn, i);
        if (held) {
          unholdOp(c.db, l.txn, i);
          if (held.kept) kept.set(rowKey(op.t, op.u), held.kept);
        }
        const had = exists(op.u);
        const before = undo.values ?? op.b ?? {};
        // A replay that found its row already gone snapshotted it as absent.
        const absent = undo.values !== null && Object.keys(undo.values).length === 0;
        if (journalOnly || stays) {
          // A repair op changed no value: the row stands as it was before it.
        } else if (
          op.o === 'I' &&
          exists(op.u) &&
          undo.values &&
          Object.keys(undo.values).length > 0
        ) {
          // Its last replay sat on a row the stream had inserted too (a natural
          // twin): rewinding restores that row, never deletes it (D2).
          const local = toLocal(c.db, def, undo.values);
          park(def, op.u, local);
          if (Object.keys(local).length > 0) c.api.writeFields(op.t, op.u, local);
        } else if (op.o === 'I' && exists(op.u)) {
          kept.set(rowKey(op.t, op.u), {
            local: c.api.readLocalOnly(op.t, op.u),
            descendants: c.api.readLocalDescendants(op.t, op.u),
          });
          c.api.deleteRow(op.t, op.u);
        } else if (op.o === 'U' && exists(op.u)) {
          const cols = Object.keys(op.a ?? {});
          const vals: Record<string, LedgerWireValue> = {};
          for (const col of cols) if (col in before) vals[col] = before[col] as LedgerWireValue;
          const local = toLocal(c.db, def, vals);
          park(def, op.u, local);
          if (Object.keys(local).length > 0) c.api.writeFields(op.t, op.u, local);
        } else if (op.o === 'D' && !absent && !exists(op.u)) {
          // The later re-mints stay, so the row returns under the keys they gave.
          const [back] = underLaterKeys([{ ...op, o: 'I', a: before }], renamesAfter(l));
          const keys = Object.entries(back?.a ?? {}).filter(
            (e): e is [string, string] => typeof e[1] === 'string',
          );
          const vals = toLocal(c.db, def, { ...before, ...Object.fromEntries(keys) });
          if (def.identity.includes(BIRTH_FP_COLUMN) && vals[BIRTH_FP_COLUMN] == null && op.bfp) {
            vals[BIRTH_FP_COLUMN] = op.bfp;
          }
          park(def, op.u, vals);
          c.api.insertRow(op.t, op.u, vals);
        } else if (op.o === 'K' && op.nu && exists(op.nu)) {
          c.api.rekeyRow(op.t, op.nu, op.u, op.obfp ?? null);
        }
        if (op.o === 'I' || op.o === 'D') {
          accountRebaseRows(c.db, op.t, Number(exists(op.u)) - Number(had));
        }
        after.set(opKey(l.txn, i), readRowMetaFull(c.db, op.t, op.u) ?? null);
        if (!stays) {
          restoreRowMeta(c.db, op.t, op.u, undo.meta);
          restoreFieldState(c.db, op.t, op.u, undo.state);
        }
        settleTrade(c, trade, op);
      }
      // A row its undo left parked gets its value back, or the frame fails: never a spare.
      for (const [key, cols] of trade.parked) {
        const op = l.ops.find((o) => rowKey(o.t, o.u) === key) as LedgerOp;
        for (const [col, p] of cols) c.api.writeFields(op.t, op.u, { [col]: p.held });
      }
    }
  });
  const ownOps: Rewound['ownOps'] = (txn, ops) => {
    const own = plan.rewind.find((l) => l.txn === txn);
    return own ? underHeldKeys(c.db, underLaterKeys(ops, renamesAfter(own))) : ops;
  };
  return { kept, after, claims, ownOps };
}

/**
 * Replay the plan's local transactions in commit order, after the incoming
 * one applied (Rule 4): each op goes through the merge engine against the
 * state now, so a field the stream wrote with a newer HLC is not overwritten
 * (R6-7), and an op the stream now refuses stays rewound (Rule 6). Before each
 * op its row undo is re-snapshotted, so the next rewind restores exactly what
 * this replay sat on (D2). Capture and side-effect triggers are suspended;
 * guards stay active, and each replayed transaction gets the post-apply
 * checks: one that fails them stays rewound whole (Rule 6, T13268).
 * Returns the transactions it left held (Rule 5).
 */
function replayTxns(c: OpContext, plan: RebasePlan, rw: Rewound): string[] {
  const exists = (op: LedgerOp): boolean => c.api.readRow(op.t, op.u) !== null;
  const heldTxns: string[] = [];
  withTriggersSuspended(c.db, ['capture', 'side-effect'], 'forward', () => {
    for (const l of plan.replay) {
      let refused: string | null = null;
      const rc: OpContext = {
        ...c,
        replay: {
          actor: l.actor,
          onVoid: (cs) => {
            refused = describeConflicts(cs);
          },
        },
      };
      let holds: Array<{ readonly idx: number; readonly reason: string }> = [];
      const ops = rw.ownOps(l.txn, l.ops);
      c.db.exec('SAVEPOINT replay_txn');
      withKeyTrade(rc, 'replay_txn', ops, (tc) => {
        holds = [];
        ops.forEach((op, i) => {
          // Never rewound, so never replayed: an append-only row, or one of a
          // table that no longer syncs (T16703).
          if (!c.defs(op.t) || isAppendOnly(c.defs, op)) {
            settleTrade(tc, tc.trade, op);
            return;
          }
          resnapshotOp(tc, l, i, op);
          const had = exists(op);
          refused = null;
          const r = applyOne(tc, i, op);
          if (op.o === 'I' || op.o === 'D') {
            accountRebaseRows(c.db, op.t, Number(exists(op)) - Number(had));
          }
          restoreKept(c, op, r.result, rw.kept);
          if (r.result === 'void') holds.push({ idx: i, reason: refused ?? 'refused on replay' });
          settleTrade(tc, tc.trade, op);
        });
      });
      // Gate C over the replay too (T13268): a replayed transaction that
      // breaks a post-apply check stays rewound whole, as its echo will be
      // voided on every receiver. Every op of it now sits on the rewound row.
      const broken = checkTaskTreeShape(c.db, treeShapePage(l.ops));
      if (broken.length > 0) {
        c.db.exec('ROLLBACK TO replay_txn');
        l.ops.forEach((op, i) => {
          resnapshotOp(c, l, i, op);
        });
        const reason = broken.map((v) => `${v.check}: ${v.message}`).join('; ');
        holds = l.ops.flatMap((op, i) => (c.defs(op.t) ? [{ idx: i, reason }] : []));
      }
      c.db.exec('RELEASE replay_txn');
      // What stays rewound is held until its echo is decided (Rule 5).
      if (holds.length > 0) heldTxns.push(l.txn);
      for (const h of holds) {
        const op = l.ops[h.idx] as LedgerOp;
        holdOp(c.db, {
          txn: l.txn,
          idx: h.idx,
          op,
          exists: exists(op),
          reason: h.reason,
          afterMeta: rw.after.get(opKey(l.txn, h.idx)) ?? null,
          kept: rw.kept.get(rowKey(op.t, op.u)) ?? null,
          nowIso: c.nowIso,
        });
      }
    }
  });
  return heldTxns;
}

/** This replica's unsent transactions, rewound ({@link rewindUnsent}). */
export interface RewoundUnsent {
  /**
   * What the unsent transactions that were not rewound write of this row: the
   * columns, null for the whole row (an insert or delete), undefined for none.
   */
  readonly keptFields: (table: string, uid: string) => ReadonlySet<string> | null | undefined;
  /** Whether a rewound insert keeps its number: the row's key is taken, though no row holds it now. */
  readonly keyTaken: (
    table: string,
    uid: string,
    row: Readonly<Record<string, unknown>>,
  ) => boolean;
  /** The uid the stream still knows a locally re-keyed row by, else `uid` itself. */
  readonly streamUid: (table: string, uid: string) => string;
  /** Replay them, once the caller brought the rows to the merged state; `wrote` names the rows it changed. */
  readonly replay: (wrote: readonly TouchedRow[]) => void;
}

/**
 * Rewind this replica's unsent transactions, so the caller can bring the rows
 * to the merged state under them (T16418). Each is then replayed as it was
 * written, with its own clocks, actor and before-image: the store ends where
 * every receiver will, and the echoes decide as after any pull.
 *
 * A transaction without row undo is not rewound, and neither is any earlier
 * one that meets its rows: their echoes are applied in place, merged with the
 * rows as they are then.
 *
 * @param db - The store, inside the apply frame.
 * @param api - The frame's API.
 * @param o - Scope, stream, this replica, the time, and `sees`, called with each row they write before anything is rewound.
 * @returns What the caller needs, and the replay it must run in the same frame.
 * @task T16418
 */
export function rewindUnsent(
  db: DatabaseSync,
  api: ApplyApi,
  o: {
    readonly scope: TableScope;
    readonly stream: string;
    readonly replica: string;
    readonly nowIso: string;
    readonly sees: (table: string, uid: string) => void;
  },
): RewoundUnsent {
  const defCache = new Map<string, CaptureTableDef | null>();
  const defs = (table: string): CaptureTableDef | null => {
    if (!defCache.has(table)) defCache.set(table, captureTableDef(db, o.scope, table) ?? null);
    return defCache.get(table) ?? null;
  };
  const locals = hasTable(db, '_sync_sequenced')
    ? followOwnRekeys(db, unsequencedLocalTxns(db))
    : [];
  const kept = new Set<string>();
  const keptCols = new Map<string, Set<string> | null>();
  const streamUids = new Map<string, string>();
  const rewind: UnsequencedTxn[] = [];
  for (const l of [...locals].reverse()) {
    for (const op of l.ops) if (defs(op.t)) o.sees(op.t, op.u);
    const rows = [...footprintOf(db, l.ops, defs).keys()];
    const stays = rows.some((k) => kept.has(k)) || l.ops.some((_, i) => !readRowUndo(db, l.txn, i));
    if (stays) {
      for (const k of rows) kept.add(k);
      for (const op of l.ops) {
        if (op.o === 'K') continue;
        const k = rowKey(op.t, op.u);
        const cols = keptCols.get(k);
        if (op.o !== 'U') keptCols.set(k, null);
        else if (cols !== null) {
          keptCols.set(k, new Set([...(cols ?? []), ...Object.keys(op.a ?? {})]));
        }
      }
    } else rewind.unshift(l);
    // A re-key stands even when it is rewound.
    if (stays || l.rekey) {
      for (const op of l.ops) {
        if (op.o !== 'K' || !op.nu || op.nu === op.u) continue;
        const now = rowKey(op.t, op.nu);
        streamUids.set(rowKey(op.t, op.u), streamUids.get(now) ?? op.nu);
      }
    }
  }
  const known = new Map(
    [...streamUids].map(([was, now]) => {
      const [table = '', uid = ''] = was.split('\u0000');
      return [rowKey(table, now), uid] as const;
    }),
  );
  const plan: RebasePlan = { rewind, replay: rewind, own: null, locals };
  const c: OpContext = {
    db,
    api,
    // A replay reads no more of the incoming transaction than the stream and the replica.
    st: {
      key: { stream: o.stream, seq: 0, txnIdx: 0 },
      parts: [],
      replicaId: o.replica,
      replicaSeq: 0,
      deviceId: '',
      schemaVersion: SYNC_SCHEMA_VERSION,
      status: 'staged',
      txn: {
        v: LEDGER_TXN_VERSION,
        txn: `${o.replica}:0`,
        hlc: encodeHlc(genesisHlc(o.replica)),
        scope: o.scope,
        project: null,
        via: 'rebind',
        kind: 'repair',
        actor: null,
        ops: [],
        sig: '',
      },
    },
    defs,
    replica: o.replica,
    nowIso: o.nowIso,
  };
  const rw = rewindTxns(c, plan);
  return {
    keptFields: (table, uid) => keptCols.get(rowKey(table, uid)),
    keyTaken: (table, uid, row) => {
      const col = foldKeyColumn(table);
      const key = col ? row[col] : undefined;
      const holder = typeof key === 'string' ? rw.claims.get(keyClaim(table, key)) : undefined;
      return holder !== undefined && holder !== uid;
    },
    streamUid: (table, uid) => known.get(rowKey(table, uid)) ?? uid,
    replay: (wrote) => {
      // The echo of an unsent transaction on one of these rows is decided at its stream position.
      recordForeignTouches(db, wrote, capturePosition(db));
      replayTxns(c, plan, rw);
    },
  };
}

/** A page holds at most this many ops (§3.5 Rule 3), unless one transaction is larger. */
export const REBASE_PAGE_OPS = 2_000;
/** A page stops taking transactions after this long (§3.5 Rule 3). */
export const REBASE_PAGE_MS = 50;

/** Frames that held the write lock this long in all since the last writer turn give other writers one (T15192). */
export const WRITER_TURN_AFTER_MS = 100;

/**
 * How long the applier leaves the write lock free after such a frame: longer
 * than SQLite's longest busy-handler sleep (100 ms), so a writer waiting in
 * `busy_timeout` always takes the lock before the next frame does (T15192).
 */
export const WRITER_TURN_MS = 150;

/** How often one page waits for the seal of a local write before the rest is left for the next apply (T16452). */
const PAGE_RESEALS_MAX = 3;

/** Block this thread for `ms` without holding any lock (the apply is synchronous). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A staged transaction of a page, with the actor its apply frame records. */
interface PageTxn {
  readonly st: StagedTxn;
  readonly actor: string | null;
}

/**
 * Consecutive own echoes share a rewind across capture actors. A
 * page breaks only between transactions, and a transaction larger than a
 * page is a page alone (the declared exemption).
 */
function takePage(
  staged: readonly StagedTxn[],
  from: number,
  maxOps: number,
  replica: string,
): PageTxn[] {
  const out: PageTxn[] = [];
  let ownOnly = true;
  let ops = 0;
  for (let i = from; i < staged.length; i++) {
    const st = staged[i] as StagedTxn;
    const actor = st.txn.actor ? JSON.stringify(st.txn.actor) : null;
    const first = out[0];
    if (first && ops + st.txn.ops.length > maxOps) break;
    if (first && actor !== out.at(-1)?.actor && (st.replicaId !== replica || !ownOnly)) break;
    if (st.replicaId !== replica) ownOnly = false;
    out.push({ st, actor });
    ops += st.txn.ops.length;
  }
  return out;
}

/** The value `col` had right after op `idx` of `next`: what a later own op moved it from, else its value now. */
function valueAfter(
  db: DatabaseSync,
  api: ApplyApi,
  def: CaptureTableDef,
  uid: string,
  col: string,
  replica: string,
  at: { readonly localSeq: number; readonly idx: number },
): LedgerWireValue | undefined {
  const later = db
    .prepare(
      `SELECT o.body, t.via FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
        WHERE o.tbl = ? AND o.uid = ? AND (t.local_seq > ? OR (t.local_seq = ? AND o.idx > ?))
        ORDER BY t.local_seq, o.idx`,
    )
    .all(def.table, uid, at.localSeq, at.localSeq, at.idx) as Array<{ body: string; via: string }>;
  for (const l of later) {
    const op = JSON.parse(l.body) as LedgerOp;
    if (op.b && col in op.b) return op.b[col];
    // A repair or a rebind journals the row as it already stood.
    const stood = op.a?.[col];
    if (isJournalVia(l.via) && stood !== undefined) return stood as LedgerWireValue;
    if (op.o !== 'U' || (op.a && col in op.a)) return undefined; // moved, from an unknown value
  }
  // A write not sealed yet may have moved it since.
  if (db.prepare('SELECT 1 FROM _sync_capture WHERE tbl = ? AND uid = ?').get(def.table, uid)) {
    return undefined;
  }
  return loadRowState(db, api, def, uid, replica).fields[col]?.value;
}

/**
 * Whether the merge takes op `idx` of the own transaction `next` whole,
 * judged as a receiver judges it: against the state the op was written on,
 * which its row undo still holds (T15958). Read-only. A typed rule that would
 * drop or change part of it, a conflict, or a state no longer known is a no.
 *
 * Rank-max candidates a terminal status hides are not compared: an echo
 * applied in place does not record them on its origin either.
 */
function mergeTakesWhole(
  db: DatabaseSync,
  at: { readonly api: ApplyApi; readonly defs: (table: string) => CaptureTableDef | null },
  replica: string,
  st: StagedTxn,
  next: { readonly txn: string; readonly localSeq: number },
  idx: number,
  op: LedgerOp,
): boolean {
  const def = at.defs(op.t);
  const undo = readRowUndo(db, next.txn, idx);
  if (!def || op.o === 'K' || (!undo && op.o !== 'I')) return false;
  const spec = mergeSpecFor(op.t, def.columns);
  const meta = undo?.meta ?? null;
  let before: RowState = UNSEEN_ROW;
  if (meta?.deleted) before = { live: false, tombstone: meta.hlc, fields: {} };
  else if (meta || op.o !== 'I') {
    // A repair or a rebind changes no value here, so a rebase judges it on its own values too.
    const own = isJournalVia(st.txn.via) ? (op.a as Record<string, LedgerWireValue>) : undefined;
    const was: Record<string, LedgerWireValue> = { ...own, ...(undo?.values ?? op.b) };
    const read = new Set([
      ...(spec.coupled ?? []).flatMap((c) => [c.status, c.column]),
      ...Object.values(spec.rules ?? {}).flatMap((r) =>
        r.kind === 'frozen-while' ? r.column : [],
      ),
      ...(isJournalVia(st.txn.via) ? mergeGroupsOf(op.t, def.columns).flat() : []),
    ]);
    if (op.o === 'U') {
      for (const col of Object.keys(op.a ?? {})) if (!(col in was)) return false;
      for (const col of read) {
        if (col in was || !def.columns.includes(col)) continue;
        const value = valueAfter(db, at.api, def, op.u, col, replica, {
          localSeq: next.localSeq,
          idx,
        });
        if (value === undefined) return false;
        was[col] = value;
      }
    }
    const fields: Record<string, FieldState> = {};
    // A row from before the journal has no meta: it stands at the genesis HLC.
    const floor = encodeHlc(genesisHlc(replica));
    const hlcs = meta ? fieldHlcsOf(def, meta) : {};
    for (const col of def.columns) {
      if (def.identity.includes(col)) continue;
      const hlc = hlcs[col] ?? floor;
      const leave = undo?.state?.leaves[col];
      const frontier = undo?.state?.frontiers[col];
      fields[col] = {
        value: was[col] ?? null, // read by no rule unless it is in `was`
        hlc,
        ...(leave !== undefined ? { leave } : {}),
        ...(frontier !== undefined ? { frontier } : {}),
      };
    }
    before = { live: true, tombstone: null, fields };
  }
  const echo = journalGroups(ownEcho(op, st, replica), st, before, def.columns);
  const out = applyOp(before, echo, {
    table: spec,
    actorOp: st.txn.actor?.op ?? null,
    writer: st.replicaId,
    sentByItself: (w) => sentByItself(db, st.key.stream, w),
  });
  // A rebind also journals rows that were gone already: gone is gone, whatever the stamps.
  if (op.o === 'D') {
    return !out.next.live && (out.conflicts.length === 0 || isJournalVia(st.txn.via));
  }
  if (out.status === 'void' || out.status === 'pending' || out.status === 'refused-schema') {
    return false;
  }
  // Every column stands as the op has it, whether it wins now or stood there already.
  return (
    (out.conflicts.length === 0 || isJournalVia(st.txn.via)) &&
    [...Object.keys(echo.a ?? {}), ...out.written].every(
      (col) =>
        canonicalJson(out.next.fields[col]?.value ?? null) === canonicalJson(echo.a?.[col] ?? null),
    )
  );
}

/**
 * Whether receivers would drop or change part of this own echo. In place it
 * merges into a row that already holds it, so no rule would refuse it here and
 * the origin alone would keep the value: it has to be rewound first (T15958).
 * An op without row undo cannot be rewound and is not judged.
 */
function mergeWouldDiffer(
  db: DatabaseSync,
  at: { readonly api: ApplyApi; readonly defs: (table: string) => CaptureTableDef | null },
  replica: string,
  st: StagedTxn,
): boolean {
  const { txn } = st.txn;
  const row = db.prepare('SELECT local_seq AS n FROM _sync_txn WHERE txn = ?').get(txn) as
    | { n: number }
    | undefined;
  if (!row) return false;
  const next = { txn, localSeq: Number(row.n) };
  return st.txn.ops.some(
    (op, i) =>
      op.o !== 'K' &&
      readRowUndo(db, txn, i) !== undefined &&
      !mergeTakesWhole(db, at, replica, st, next, i, op),
  );
}

/**
 * Sequence the own echoes at the head of `staged` that provably change nothing
 * (T15958), without rewinding or applying them. Each must be the next own
 * transaction in commit order, equal the sealed one op for op, meet no foreign
 * write since, carry no hold or conflict, and be taken whole by the merge and
 * the post-apply checks, as on a receiver ({@link mergeTakesWhole}). The first
 * that fails one of these ends the run and takes the normal path.
 *
 * @param after - The last own transaction (`local_seq`) already proven.
 * @returns The transactions sequenced, and the last one's `local_seq`.
 */
function sequenceProven(
  db: DatabaseSync,
  staged: Iterable<StagedTxn>,
  opts: ApplyStagedOptions,
  at: {
    readonly api: ApplyApi;
    readonly defs: (table: string) => CaptureTableDef | null;
    readonly after: number;
    readonly now: () => number;
  },
): { readonly done: readonly StagedTxn[]; readonly after: number } {
  const start = at.now();
  const nowIso = new Date(start).toISOString();
  const conflicted = db.prepare(
    'SELECT 1 FROM _sync_conflict WHERE stream = ? AND seq = ? AND txn_idx = ? LIMIT 1',
  );
  const done: StagedTxn[] = [];
  const marks: Parameters<typeof markAllSequenced>[1][number][] = [];
  let after = at.after;
  let ops = 0;
  for (const st of staged) {
    ops += st.txn.ops.length;
    // The bounds of any page; one larger transaction still goes whole.
    if (done.length > 0 && ops > (opts.pageOps ?? REBASE_PAGE_OPS)) break;
    if (done.length > 0 && at.now() - start > (opts.pageMs ?? REBASE_PAGE_MS)) break;
    if (st.replicaId !== opts.replica) break;
    if (checkSchemaVersion(st.schemaVersion, st.txn.v)) break;
    if (!isWithinSkew(parseHlc(st.txn.hlc), start)) break;
    const next = nextUnsequenced(db, after);
    if (next?.txn !== st.txn.txn || txnHasHold(db, next.txn)) break;
    if (conflicted.get(st.key.stream, st.key.seq, st.key.txnIdx) !== undefined) break;
    if (!echoUnchanged(db, next, st.txn.ops, (o) => withoutLocalValues(o, at.defs))) break;
    if (!st.txn.ops.every((op, i) => mergeTakesWhole(db, at, opts.replica, st, next, i, op))) break;
    if (checkTaskTreeShape(db, treeShapePage(st.txn.ops)).length > 0) break;
    after = next.localSeq;
    marks.push({ local: next, at: { stream: st.key.stream, seq: st.key.seq, nowIso } });
    done.push(st);
  }
  if (done.length > 0) {
    markAllSequenced(db, marks);
    for (const st of done) {
      markTxns(db, st.parts, 'applied', { frame: at.api.frame, reason: null, nowIso });
    }
  }
  return { done, after };
}

/** What {@link applyInPage} needs from its page. */
interface PageContext {
  readonly db: DatabaseSync;
  readonly api: ApplyApi;
  readonly defs: (table: string) => CaptureTableDef | null;
  readonly opts: ApplyStagedOptions;
  readonly sequencingOn: boolean;
  /** Local transactions the page rewound. */
  readonly rewound: ReadonlySet<string>;
  /** Local transactions whose echo in this page takes the fast path. */
  readonly inPlace: ReadonlySet<string>;
  /** Mark an own echo sequenced; the page drops its undo at the end (T15193). */
  readonly mark: (local: Pick<LocalTxn, 'txn' | 'frame'>, at: SequencedAt) => void;
  readonly rw: Rewound;
  readonly nowMs: number;
  readonly nowIso: string;
  readonly held: ReadonlySet<string>;
  /** Of those, the rows a reconcile could not place (T16721). */
  readonly leftOut: ReadonlySet<string>;
  readonly heldReplicas: ReadonlySet<string>;
}

/** How one staged transaction of a page ended. */
interface InPageResult {
  readonly status: InboxStatus;
  /** Rows a pending transaction holds. */
  readonly holds: readonly string[];
  /** Conflicts recorded. */
  readonly n: number;
  /** Whether it went through apply (not refused or held before it). */
  readonly applied: boolean;
  /** The rewound local transaction its echo decided, when it was one. */
  readonly decided: string | null;
  /** Local transactions a rebase it ran left held (Rule 5). */
  readonly heldTxns?: readonly string[];
  /** It waits, but recorded the alias of a K it carries (T14336): pass again. */
  readonly aliased?: boolean;
}

/**
 * Record the aliases of the K ops a waiting transaction carries for rows not
 * placed here (T14336). Such a K, applied, records its alias and nothing else
 * ({@link applyRekey}); but its transaction waits behind the one holding the
 * row it re-keys, which in turn waits for the alias to follow the K: a
 * deadlock. So the alias is recorded now, in this page's frame, once the
 * transaction passes what its apply would check first: every table known,
 * every column known, and a plan that is not refused. A transaction refused
 * later drops it again ({@link dropUidAliasesOf}, in `stop`).
 *
 * @returns Whether a new alias was recorded (the caller passes again).
 */
function aliasWaitingRekeys(x: PageContext, st: StagedTxn): boolean {
  const { db, api, defs } = x;
  const ks: Array<{ readonly op: LedgerOp; readonly nu: string; readonly oldBfp: string }> = [];
  for (const op of st.txn.ops) {
    const oldBfp = op.obfp ?? op.bfp;
    if (op.o !== 'K' || !op.nu || op.nu === op.u || !oldBfp || !defs(op.t)) continue;
    const def = defs(op.t);
    const live = def ? liveBirthFp(db, def, op.u) : null;
    // The row living there may be the other one of that uid (T16251).
    const other = live !== null && live !== oldBfp;
    if (other || !rowExists(api, op.t, op.u)) ks.push({ op, nu: op.nu, oldBfp });
  }
  if (ks.length === 0) return false;
  for (const op of st.txn.ops) {
    const def = defs(op.t);
    if (!def) return false;
    if (Object.keys(op.a ?? {}).some((c) => !def.columns.includes(c))) return false;
  }
  if (planTxn(db, api, st, defs, x.opts.replica).kind === 'refused-schema') return false;
  let added = false;
  for (const { op, nu, oldBfp } of ks) {
    if (hasUidAlias(db, op.t, op.u, oldBfp)) continue;
    recordUidAlias(
      db,
      {
        table: op.t,
        oldUid: op.u,
        oldBfp,
        newUid: nu,
        newBfp: op.bfp ?? null,
        origin: st.replicaId,
        hlc: op.h,
      },
      x.nowIso,
    );
    added = true;
  }
  return added;
}

/** Whether a delete of a row by this store still waits for its place on the stream. */
function ownDeleteWaits(
  db: DatabaseSync,
  row: { readonly t: string; readonly u: string },
): boolean {
  if (!hasTable(db, '_sync_op') || !hasTable(db, '_sync_sequenced')) return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
          WHERE o.tbl = ? AND o.uid = ? AND o.o = 'D' AND t.state IN ('sealed', 'segmented')
            AND NOT EXISTS (SELECT 1 FROM _sync_sequenced s WHERE s.txn = t.txn) LIMIT 1`,
      )
      .get(row.t, row.u) !== undefined
  );
}

/**
 * What is left to do of a row or fields a reconcile could not place (T16721):
 * the op without the fields this store holds a value for that is not older, or
 * why nothing is left. A reference to a row deleted since ends as its foreign
 * key ended it on the other devices: empty, or the row gone with its parent.
 */
function leftOutNow(x: PageContext, op: LedgerOp, def: CaptureTableDef): LedgerOp | string {
  const { db, api } = x;
  const meta = api.rowMeta(op.t, op.u);
  // A field waited on a live row, so a tombstone is later, unless the delete is this
  // store's own and the stream has not decided it yet.
  if (op.o === 'U' && meta?.deleted && !ownDeleteWaits(db, op)) return 'the row was deleted';
  const live = meta && !meta.deleted && rowExists(api, op.t, op.u);
  const clocks: Readonly<Record<string, string>> = live ? fieldHlcsOf(def, meta) : {};
  const a: NonNullable<LedgerOp['a']> = {};
  for (const [col, v] of Object.entries(op.a ?? {})) {
    if ((clocks[col] ?? '') >= (op.fh?.[col] ?? op.h)) continue;
    const target = def.refs.get(col);
    const gone = target && typeof v === 'string' && resolveRef(db, target, v).kind === 'tombstoned';
    if (gone) {
      const fk = db
        .prepare('SELECT on_delete AS act FROM pragma_foreign_key_list(?) WHERE "from" = ?')
        .get(op.t, col) as { act: string } | undefined;
      if (fk?.act.toUpperCase() === 'CASCADE') return 'the row it belongs to was deleted';
    }
    a[col] = gone ? null : v;
  }
  if ((live || op.o === 'U') && Object.keys(a).length === 0) return 'this store has newer values';
  return { ...op, a };
}

/**
 * Apply one staged transaction inside its page's frame: the pre-checks,
 * planning, the clock, its ops in one Gate C savepoint, the post-apply
 * checks, sequencing and the inbox mark. The page's rewind is already done
 * and its replay follows the page.
 */
function applyInPage(x: PageContext, staged: StagedTxn): InPageResult {
  const { db, api, defs, opts, nowIso } = x;
  // An own echo the page rewound returns under the numbers its rows have by now.
  let st: StagedTxn =
    staged.replicaId === opts.replica
      ? {
          ...staged,
          txn: { ...staged.txn, ops: [...x.rw.ownOps(staged.txn.txn, staged.txn.ops)] },
        }
      : staged;
  const stop = (status: InboxStatus, reason: string | null, holds: readonly string[] = []) => {
    // A refused transaction leaves no alias its waiting K recorded (T14336).
    if (status === 'refused-schema') dropUidAliasesOf(db, st.replicaId, st.txn.ops);
    markTxns(db, st.parts, status, { reason, nowIso });
    return { status, holds, n: 0, applied: false, decided: null };
  };
  const refusal = checkSchemaVersion(st.schemaVersion, st.txn.v);
  if (refusal) return stop('refused-schema', `${refusal.code}: ${refusal.message}`);
  if (x.heldReplicas.has(st.replicaId)) {
    return stop('held-skew', `behind a held transaction of replica ${st.replicaId}`);
  }
  if (!isWithinSkew(parseHlc(st.txn.hlc), x.nowMs)) {
    return stop('held-skew', `HLC ${st.txn.hlc} is beyond the skew bound`);
  }
  let one = isLeftOut(st.key) ? st.txn.ops[0] : undefined;
  const oneDef = one ? defs(one.t) : null;
  if (one && oneDef) {
    const now = leftOutNow(x, one, oneDef);
    if (typeof now === 'string') {
      resolveHeldConflicts(db, st.key, nowIso);
      return stop('applied', now);
    }
    one = now;
    st = { ...st, txn: { ...st.txn, ops: [now] } };
    if (one.o === 'I' && oneDef.secret.size > 0 && !rowExists(api, one.t, one.u)) {
      return stop('pending', `${one.t}/${one.u}: ${HAS_SECRET}`, [rowKey(one.t, one.u)]);
    }
  }
  // Another device's re-mint does not wait for a live row it moves: the merge
  // orders each field by its HLC, and the transaction ahead may wait for the
  // number it frees (T16060). An own echo keeps its turn: sequenced before an
  // older own transaction on the row, that one's next rewind would undo it.
  // Nor does a re-key of the row that lives here: the one ahead may write the
  // other row of that uid, and wait for this re-key to free it (T16251).
  const foreign = st.replicaId !== opts.replica;
  const passes = (o: LedgerOp): boolean => {
    if (!foreign) return false;
    const def = defs(o.t);
    // A row that could not be placed is gone at once when the stream deletes it (T16721).
    if (o.o === 'D') return x.leftOut.has(rowKey(o.t, o.u));
    if (o.o === 'K') return !!def && !!o.obfp && liveBirthFp(db, def, o.u) === o.obfp;
    return st.txn.kind === 'remint' && o.o === 'U' && rowExists(api, o.t, o.u);
  };
  const waits = st.txn.ops.find((o) => x.held.has(rowKey(o.t, o.u)) && !passes(o));
  if (waits) {
    const aliased = aliasWaitingRekeys(x, st);
    return {
      ...stop(
        'pending',
        `waits on a pending transaction writing ${waits.t}/${waits.u}`,
        st.txn.ops.map((o) => rowKey(o.t, o.u)),
      ),
      aliased,
    };
  }
  const plan = planTxn(db, api, st, defs, opts.replica, x.rw.claims);
  if (plan.kind !== 'apply') {
    if (plan.kind === 'pending' && plan.collision) {
      recordConflictOnce(
        db,
        siteOf(st, plan.collision.opIdx),
        plan.collision.conflict,
        st.replicaId,
        nowIso,
      );
    }
    // A field merges by its own clock, so one that waits holds nothing back (T16721).
    const holds = plan.kind === 'pending' && one?.o !== 'U' ? plan.holds : [];
    return stop(plan.kind, plan.reason, holds);
  }
  if (api.clockReceive(opts.replica, st.txn.hlc, x.nowMs).held) {
    return stop('held-skew', 'clock refused the HLC');
  }
  // §3.5 Rule 3 (T13193): where this txn sits in the capture order.
  const touchPos = x.sequencingOn ? capturePosition(db) : 0;
  const local =
    x.sequencingOn && st.replicaId === opts.replica ? unsequencedFrame(db, st.txn.txn) : null;
  // An own echo whose transaction the page rewound applies it at its stream position.
  const rewoundEcho = local !== null && x.rewound.has(local.txn);
  const c: OpContext = {
    db,
    api,
    st,
    defs,
    replica: opts.replica,
    nowIso,
    history: isInheritedHistory(db, opts.stream, st.replicaId, st.key.seq),
  };
  let n = 0;
  // Gate C (§3.6): the whole transaction is one savepoint, so a broken
  // multi-row invariant rolls all of it back (the page's rewind stays).
  db.exec('SAVEPOINT apply_txn');
  const results = withKeyTrade(c, 'apply_txn', st.txn.ops, (tc) => {
    n = 0;
    return applyOrder(st.txn.ops, defs).map((i) => {
      const op = st.txn.ops[i] as LedgerOp;
      const r = applyOne(tc, i, op);
      n += r.conflicts;
      // A rewound own insert applies again here: put back what it kept.
      if (rewoundEcho && r.result === 'applied' && op.o === 'I') {
        withTriggersSuspended(db, ['capture', 'side-effect'], 'forward', () => {
          restoreKept(c, op, r.result, x.rw.kept);
        });
      }
      settleTrade(tc, tc.trade, op);
      return r.result;
    });
  });
  // Every per-transaction post-apply check, by name (the registry's runtime gates).
  const violations = [...checkTaskTreeShape(db, treeShapePage(st.txn.ops))];
  if (one && (results.includes('void') || violations.length > 0)) {
    // The stream does not send it again, so it is never given up: it waits, with the reason.
    const why =
      violations[0]?.message ??
      db
        .prepare(
          'SELECT coalesce(rule, kind) AS why FROM _sync_conflict WHERE stream = ? AND seq = ? AND txn_idx = ? ORDER BY id DESC',
        )
        .get(st.key.stream, st.key.seq, st.key.txnIdx)?.why;
    db.exec('ROLLBACK TO apply_txn');
    db.exec('RELEASE apply_txn');
    const holds = one.o === 'U' ? [] : [rowKey(one.t, one.u)];
    return stop('pending', `${one.t}/${one.u}: ${why ?? 'refused here'}`, holds);
  }
  if (violations.length > 0) {
    db.exec('ROLLBACK TO apply_txn');
    db.exec('RELEASE apply_txn');
    recordConflicts(
      db,
      { ...st.key, opIdx: -1 },
      violations.map((v) => ({
        kind: 'post-apply' as const,
        table: v.table,
        uid: v.uid,
        columns: [],
        rule: `${v.check}: ${v.message}`.slice(0, 200),
        resolution: 'op-voided' as const,
        opHlc: st.txn.hlc,
      })),
      st.replicaId,
      nowIso,
    );
    // A refused own echo stays rewound and keeps its undo (Rule 6). Rewound
    // by the page, the rollback left it so; in place, rewind it now.
    const own = local && !rewoundEcho ? planOwnRebase(db, st, defs, x.rewound) : null;
    const heldTxns = own ? replayTxns(c, own, rewindTxns(c, own)) : [];
    if (local && (rewoundEcho || own)) {
      x.mark(local, { stream: st.key.stream, seq: st.key.seq, nowIso, outcome: 'void' });
    }
    markTxns(db, st.parts, 'void', {
      frame: api.frame,
      reason: `post-apply: ${violations.map((v) => v.check).join(', ')}`,
      nowIso,
    });
    return {
      status: 'void',
      holds: [],
      n: violations.length,
      applied: true,
      decided: rewoundEcho && local ? local.txn : null,
      heldTxns,
    };
  }
  db.exec('RELEASE apply_txn');
  for (const op of st.txn.ops) {
    if (op.o !== 'D' || rowExists(api, op.t, op.u)) continue;
    for (const key of endLeftOut(db, st.key.stream, op, nowIso))
      resolveHeldConflicts(db, key, nowIso);
  }
  const status = txnStatus(results, n);
  if (x.sequencingOn) {
    if (st.replicaId !== opts.replica) {
      // The rows it wrote: an echo widens its own footprint by what its
      // guards read, so a write to any of those rows meets it (R7-6).
      recordForeignTouches(db, touchedRows(st.txn.ops), touchPos);
    } else if (local && rewoundEcho) {
      // Rebased at its stream position: the stream decided it. A voided
      // echo stays rewound and keeps its undo (Rule 6).
      x.mark(local, {
        stream: st.key.stream,
        seq: st.key.seq,
        nowIso,
        outcome: results.includes('void') ? 'void' : 'applied',
      });
    } else if (local && !results.includes('void') && x.inPlace.has(local.txn)) {
      // Own echo in place: the stream order agrees with ours.
      x.mark(local, { stream: st.key.stream, seq: st.key.seq, nowIso });
    }
  }
  markTxns(db, st.parts, status, {
    frame: api.frame,
    reason: n > 0 ? `${n} conflict(s) recorded` : null,
    nowIso,
  });
  // A collision it was held on has settled: it went through (T13397).
  resolveHeldConflicts(db, st.key, nowIso);
  return { status, holds: [], n, applied: true, decided: rewoundEcho && local ? local.txn : null };
}

/**
 * Apply a stream's staged transactions (see the module doc).
 *
 * @param db - The store (the journal schema applied, capture on); must not
 *   be inside a transaction.
 * @param opts - Scope, stream, this replica, clock, sealing and pass bound.
 * @returns What the inbox holds for the transactions tried, per status.
 *
 * @example
 * ```ts
 * stageTxns(db, stream, segment, new Date().toISOString());
 * const r = applyStagedTxns(db, { scope: 'project', stream, replica });
 * if (r.pending > 0) reportHolds();
 * ```
 */
export function applyStagedTxns(db: DatabaseSync, opts: ApplyStagedOptions): ApplyReport {
  const now = opts.now ?? Date.now;
  const maxPasses = opts.maxPasses ?? 16;
  // PAC-15: a store that refuses writes applies nothing; the inbox waits.
  const blocked = checkApplyPreconditions(db);
  if (blocked !== null) {
    return {
      applied: 0,
      conflict: 0,
      void: 0,
      pending: 0,
      heldSkew: 0,
      refusedSchema: 0,
      conflicts: 0,
      passes: 0,
      rebased: 0,
      proven: 0,
      held: [],
      undoBudget: null,
      blocked,
      deferred: 0,
    };
  }
  const report = (): CloudNumberReport =>
    opts.numberReport?.(db, NUMBERS_SINCE) ?? { renumbered: [], waiting: [] };
  const known = new Set(report().renumbered.map((r) => `${r.from}>${r.to}`));
  reopenRefusedSchema(db, opts.stream);
  reopenIndexRefusals(db, opts.stream, (parts) =>
    markTxns(db, parts, 'staged', { nowIso: new Date(now()).toISOString() }),
  );
  const refused = heldRefusals(db, opts.stream);
  /** The rest of a transaction with a refused op was applied then: only that op has a turn. */
  const onlyRefused = (st: StagedTxn): StagedTxn => {
    const only = refused.get(`${st.key.seq}:${st.key.txnIdx}`);
    if (!only) return st;
    const opIdx = [...st.txn.ops.keys()].filter((i) => only.has(i));
    return { ...st, opIdx, txn: { ...st.txn, ops: st.txn.ops.filter((_, i) => only.has(i)) } };
  };
  inheritRetiredTxns(db, opts.scope, opts.replica);
  // T16452: a write made between two pages is a capture no page sees, so the
  // merge would write an older value over it. Whatever was captured after
  // `sealedTo` is sealed before the next page; what the seal below leaves is
  // stuck for another reason, and never stops an apply. The protection lasts
  // this one call: a write still unsealed when the next apply starts counts as
  // stuck there, so an older value can go over it; its capture stays, and is
  // sent once it can be sealed.
  const watched = opts.seal !== undefined && hasTable(db, '_sync_capture');
  let sealedTo = watched ? capturePosition(db) : 0;
  const sealAll = (): void => {
    // Only what is there now: a writer that never rests would hide what a seal took.
    const upTo = watched ? capturePosition(db) : 0;
    opts.seal?.();
    if (!watched) return;
    const live = db.prepare(
      "SELECT count(*) AS n FROM _sync_capture WHERE state = 'live' AND seq <= ?",
    );
    const left = (): number => Number((live.get(upTo) as { n: number }).n);
    // One seal takes a bounded batch: go on while it takes any.
    for (let n = left(); n > 0; ) {
      opts.seal?.();
      const rest = left();
      if (rest >= n) return;
      n = rest;
    }
  };
  const unsealedWrite = watched
    ? db.prepare(
        "SELECT 1 FROM _sync_capture WHERE seq > ? AND state = 'live' AND kind IS NOT 'apply' LIMIT 1",
      )
    : null;
  sealAll();
  const sequencingOn = hasTable(db, '_sync_sequenced');
  const defCache = new Map<string, CaptureTableDef | null>();
  const defs = (table: string): CaptureTableDef | null => {
    if (!defCache.has(table)) defCache.set(table, captureTableDef(db, opts.scope, table) ?? null);
    return defCache.get(table) ?? null;
  };
  const parsed = new Map<string, LedgerOp>();
  const last = new Map<string, InboxStatus>();
  let conflicts = 0;
  let passes = 0;
  let rebased = 0;
  let proven = 0;
  let provenUpTo = 0;
  const heldTxns = new Set<string>();
  const criteriaOf = new Set<string>(); // tasks whose criteria or text this call wrote
  const wrote = (ops: readonly LedgerOp[]): void => {
    for (const uid of tasksOfCriteria(db, ops)) criteriaOf.add(uid);
  };
  const deadline = opts.budgetMs === undefined ? Number.POSITIVE_INFINITY : now() + opts.budgetMs;
  let deferred = 0;
  // Write-lock time since other writers last had a turn: short frames back to back starve them too.
  let heldSinceTurn = 0;
  const writerTurn = opts.writerTurn ?? sleepSync;
  const runPasses = (): void => {
    for (let progress = true; progress && passes < maxPasses && deferred === 0; ) {
      progress = false;
      passes += 1;
      const heldReplicas = new Set<string>();
      const held = new Set<string>(); // rows written by a pending transaction
      const leftOut = new Set<string>(); // of those, by one a reconcile could not place
      const windows = stagedWindows(db, opts.stream);
      const prepare = (st: StagedTxn) =>
        followUidAliases(
          db,
          withOpenedSecrets(withoutLocalColumns(onlyRefused(st), defs), defs, opts.secrets),
          defs,
        );
      let staged: StagedTxn[] = [];
      let next = 0;
      let at = 0;
      let started = false;
      let reseals = 0;
      while (at < staged.length || next < windows.length) {
        if (started && now() >= deadline) {
          deferred = staged.length - at + (windows[next - 1]?.remaining ?? 0);
          break;
        }
        if (at === staged.length) {
          const window = windows[next++];
          if (!window) break;
          // Only a display collision needs to look ahead for a later re-mint.
          staged = foldDisplayRemints(db, window.read().map(prepare), defs, function* () {
            for (const later of windows.slice(next)) yield* later.read().map(prepare);
          });
          at = 0;
          if (!staged.length) continue;
        }
        started = true;
        const page = takePage(staged, at, opts.pageOps ?? REBASE_PAGE_OPS, opts.replica);
        const pageStart = now();
        const done = withApplyFrame(db, opts.scope, page[0]?.actor ?? null, (api, selectActor) => {
          // Under the write lock: no other write can follow before this page commits.
          if (unsealedWrite?.get(sealedTo) !== undefined) return 0;
          const pageIso = new Date(pageStart).toISOString();
          if (sequencingOn && held.size === 0 && heldReplicas.size === 0) {
            const run = sequenceProven(db, staged.slice(at), opts, {
              api,
              defs,
              after: provenUpTo,
              now,
            });
            if (run.done.length > 0) {
              provenUpTo = run.after;
              proven += run.done.length;
              for (const st of run.done) last.set(keyText(st.key), 'applied');
              progress = true;
              if (watched) sealedTo = capturePosition(db);
              return run.done.length;
            }
          }
          for (const p of page) adoptNaturalRows(db, api, defs, p.st.txn.ops);
          const planned = sequencingOn
            ? planPageRebase(
                db,
                api,
                page.map((p) => p.st),
                defs,
                opts.replica,
                parsed,
              )
            : { plan: null, inPlace: new Set<string>() };
          const rebase = planned.plan;
          const c0: OpContext = {
            db,
            api,
            st: (page[0] as PageTxn).st,
            defs,
            replica: opts.replica,
            nowIso: pageIso,
          };
          const rw: Rewound = rebase
            ? rewindTxns(c0, rebase)
            : { kept: new Map(), after: new Map(), claims: new Map(), ownOps: (_, ops) => ops };
          const rewound = new Set(rebase?.rewind.map((l) => l.txn) ?? []);
          const decided = new Set<string>(); // rewound locals whose echo this page applied
          // The time bound covers applying, not the rewind: a large scope must
          // not shrink every page to one transaction that rewinds it again. A page
          // that rewound may apply for as long as planning and rewinding took, since
          // each further page pays that again (T15193).
          const applyStart = now();
          const pageMs =
            opts.pageMs ?? Math.max(REBASE_PAGE_MS, rebase ? applyStart - pageStart : 0);
          const marked: string[] = [];
          let sequenced = false;
          let taken = 0;
          for (const { st, actor } of page) {
            // The time bound cuts a page between transactions (never inside one).
            if (taken > 0 && now() - applyStart > pageMs) break;
            selectActor(actor);
            taken += 1;
            const nowMs = now();
            const nowIso = new Date(nowMs).toISOString();
            const id = keyText(st.key);
            const result = applyInPage(
              {
                db,
                api,
                defs,
                opts,
                sequencingOn,
                rewound,
                inPlace: planned.inPlace,
                mark: (local, at) => {
                  sequenced = true;
                  marked.push(...recordSequenced(db, [{ local, at }]));
                },
                rw,
                nowMs,
                nowIso,
                held,
                leftOut,
                heldReplicas,
              },
              st,
            );
            if (result.applied) wrote(st.txn.ops);
            if (result.decided) decided.add(result.decided);
            for (const t of result.heldTxns ?? []) heldTxns.add(t);
            if (result.status !== null) last.set(id, result.status);
            conflicts += result.n;
            if (rebase && result.applied) rebased += 1;
            if (result.status === 'held-skew') heldReplicas.add(st.replicaId);
            if (result.status === 'pending') {
              for (const k of result.holds) held.add(k);
              if (isLeftOut(st.key)) for (const k of result.holds) leftOut.add(k);
            }
            if (
              result.status === 'applied' ||
              result.status === 'conflict' ||
              result.status === 'void' ||
              result.aliased === true
            ) {
              progress = true;
            }
          }
          if (sequenced) settleSequenced(db, marked);
          // Replay what the page rewound and did not decide by its echo.
          if (rebase) {
            const replay = rebase.rewind.filter((l) => !decided.has(l.txn));
            for (const t of replayTxns(c0, { ...rebase, replay, own: null }, rw)) {
              heldTxns.add(t);
            }
            for (const l of rebase.rewind) wrote(l.ops);
          }
          if (watched) sealedTo = capturePosition(db);
          return taken;
        });
        if (done === 0) {
          if (reseals === PAGE_RESEALS_MAX) {
            deferred = staged.length - at + (windows[next - 1]?.remaining ?? 0);
            break;
          }
          reseals += 1;
          sealAll();
          continue;
        }
        reseals = 0;
        at += done;
        // T15192: back-to-back frames starved writers waiting in busy_timeout, since
        // the next frame took the lock back at once. Leave it free for their turn.
        heldSinceTurn += now() - pageStart;
        if (
          heldSinceTurn >= WRITER_TURN_AFTER_MS &&
          (at < staged.length || next < windows.length)
        ) {
          writerTurn(WRITER_TURN_MS);
          heldSinceTurn = 0;
        }
      }
    }
  };
  /** Run the passes, then show each place's best claimant (T16060). */
  const settlePasses = (): void => {
    runPasses();
    if (parkedCriteria(db).length === 0) return;
    withApplyFrame(db, opts.scope, null, (api) =>
      seatCriteria(db, (uid, ordinal) => api.writeFields(CRITERIA, uid, { ordinal })),
    );
  };
  settlePasses();
  // The origin of a lost uid collision re-keys its row, then the held winner
  // places under the freed uid (T12341 §6.4, T13397). The origin of a row that
  // lost a key collision re-mints its key, then the held insert places
  // (T13405). Driven by the open conflicts, so a failed re-mint is retried by
  // the next apply (T13431). What places then can take a criterion's place
  // (T16060) or show the next collision of its transaction (T16251), so again
  // until nothing is lost: each move goes above every key and place known here.
  const settle = (): boolean => {
    if (settleLostUidCollisions(db, opts).length > 0) return true;
    const moved = remintLostKeyCollisions(db, opts);
    for (const m of moved)
      if (m.table === CRITERIA) wrote([{ o: 'U', t: CRITERIA, u: m.uid, h: '' }]);
    return moved.length > 0 || uniteDerivedNodes(db, opts, new Date(now()).toISOString()) > 0;
  };
  while (deferred === 0 && settle()) {
    opts.seal?.();
    settlePasses();
  }
  if (criteriaOf.size > 0) {
    withApplyFrame(db, opts.scope, null, (api) =>
      rebuildAcceptanceText(db, criteriaOf, (uid, text) =>
        api.writeFields('tasks_tasks', uid, { acceptance_json: text }),
      ),
    );
  }
  // Forget the moves only once their frames committed: a busy or failed frame
  // keeps them for the next apply on this handle (re-pointing is idempotent).
  const moves = decisionMoves.get(db) ?? [];
  if (repointOwnDecisionText(db, opts, moves) > 0) opts.seal?.();
  decisionMoves.delete(db);
  // Every other replica that had placed a re-keyed loser announces the
  // re-key, so its earlier references follow the loser too (T13399).
  if (announcePlacedRekeys(db, opts, new Date(now()).toISOString()) > 0) opts.seal?.();
  const numbers = report();
  const renumbered = numbers.renumbered.filter((r) => !known.has(`${r.from}>${r.to}`));
  const count = (s: InboxStatus): number => [...last.values()].filter((v) => v === s).length;
  return {
    applied: count('applied'),
    conflict: count('conflict'),
    void: count('void'),
    pending: count('pending'),
    heldSkew: count('held-skew'),
    refusedSchema: count('refused-schema'),
    conflicts,
    passes,
    rebased,
    proven,
    // Still held when the call ends (a later page of it may have applied one).
    held: [...heldTxns].filter((t) => txnHasHold(db, t)),
    undoBudget: sequencingOn
      ? recordUndoBudget(db, new Date(now()).toISOString(), opts.undoBudgetBytes)
      : null,
    deferred,
    ...(renumbered.length + numbers.waiting.length > 0
      ? { numbers: { renumbered, waiting: numbers.waiting } }
      : {}),
  };
}
