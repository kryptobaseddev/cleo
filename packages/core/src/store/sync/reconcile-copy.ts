/**
 * The copy reconcile (journal spec §1.5 N7, H3; T13335).
 *
 * Every rebind the open pass makes (a copy, a move, a rollback, another
 * device's store) discards the inherited pull cursor, pauses push and records
 * `sync.reconcile_due` (`replica.ts`). The new replica then reconciles its
 * own state against the stream's MERGED state: the latest verified
 * checkpoint restored into a scratch store (`sync: 'off'`) and pulled to head
 * there with the merge engine (`cloud/nexus-vault.ts` builds it). Here, in
 * one apply frame on the store:
 *
 * - **Rule 1** (T16418): what the store changed and the stream never saw is
 *   sent again transaction by transaction, as it was written. The unsent
 *   transactions become the new replica's own (`adoptUnsentTxns`): only the
 *   transaction id, the replica and its number change, never the ops, the
 *   before-images, the kind, the actor or the clocks. They are rewound first
 *   and replayed after the rows below took the merged state (`rewindUnsent`),
 *   so an older edit loses here as it does on every other device, a reopen
 *   stays a reopen, and two different edits still record a conflict. A later
 *   change that no transaction holds yet keeps its fields.
 * - Every field is compared per (table, uid, column) with the merged state, as
 *   it stood before those transactions; a differing field is decided by
 *   {@link decideReconcileField}:
 *   - **rule 2**, the local field HLC is below the merged one (a row with
 *     no row meta, as a never-synced store merging in holds, is dated by its
 *     genesis HLC, §1.2; a local value it loses is reported in `overwritten`):
 *     the merged value is written locally in the apply frame, its intents
 *     recorded so the sealer never sends it, and the merged field HLC and
 *     typed-rule state are stored. Nothing is emitted;
 *   - **rule 3**, the local HLC is at or above the merged one (a value the
 *     original replica sent but the stream never saw): it is emitted in
 *     the `rebind` frame with that HLC pinned (op `fh`, or `h` for a delete).
 * - The store takes the merged state's pull position, and the due record is
 *   cleared, which lets push resume.
 *
 * A store an older CLEO rebound has captures with no clock of their own: they
 * are sealed at the reconcile, never earlier than what was sealed since.
 *
 * Rows: a row only the merged state has is adopted (inserted) unless the
 * store holds a newer tombstone for it (rule 3: a pinned delete); a row the
 * merged state deleted is adopted (deleted) unless the store's row is newer
 * (rule 3: the whole live row re-inserted as an I whose op HLC is above the
 * tombstone, its field HLCs pinned; the merge engine voids a U on a
 * tombstoned row but re-creates the row from a newer I, T13392). A live row the merged state never knew, with
 * no unsent change, is emitted: with its row meta's HLCs pinned when it
 * has meta, else as a plain insert (nothing local is ever deleted that the
 * stream cannot account for).
 *
 * Reference columns are compared by the uid of the row they point at, and an
 * adopted reference is resolved to this store's local key ({@link resolveRef}).
 * A merged row whose reference does not resolve here, or whose insert hits a
 * local constraint, is tried again after all others. What still does not fit is
 * listed in `unresolved` and waits in the inbox, where each apply tries it
 * (T16721): the stream does not send it again. In a merge join
 * (T13466) a local constraint refuses the whole reconcile instead
 * ({@link MergeKeyCollisionError}, T13504).
 *
 * @task T13335
 * @task T16418
 * @module store/sync/reconcile-copy
 */

import type { DatabaseSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import type { LedgerOp, LedgerWireValue } from '@cleocode/contracts/ledger';
import { UID_COLUMN } from '../row-identity-registry.js';
import { transformColumnValue } from '../schema/schema-utils.js';
import { type RewoundUnsent, rewindUnsent } from './apply/applier.js';
import { withApplyFrame } from './apply/frame.js';
import { resolveRef, uidOfKey } from './apply/refs.js';
import { type ApplyWriteApi, createApplyWriteApi } from './apply/write-api.js';
import { type CaptureTableDef, captureTableDef, hasCaptureStamp } from './capture.js';
import { resolveHeldConflicts } from './conflicts.js';
import {
  readFieldFrontiers,
  readFieldLeaves,
  recordFieldLeaves,
  setFieldFrontiers,
} from './field-leave.js';
import { readSyncFlags, syncSetTables } from './flags.js';
import { encodeHlc } from './hlc.js';
import {
  forgetWaitingTxns,
  HAS_SECRET,
  keepWaitingTxns,
  type LeftOutOp,
  stageLeftOut,
} from './inbox.js';
import { adoptUnsentTxns, inheritRetiredTxns, releaseInheritedCaptures } from './inherit.js';
import { type StreamCursor, writeStreamCursor } from './pull.js';
import { readOrphanedReceived, settleOrphanedReceived } from './received.js';
import {
  decideReconcileField,
  emitRebindFrame,
  gatherInherited,
  type PinnedEmit,
  type ReconcileReport,
  touchedRowKey,
  waitingFields,
} from './reconcile.js';
import { genesisColumn, genesisPhys } from './repair.js';
import { activeReplica, RECONCILE_DUE_KEY, reconcileDue } from './replica.js';
import { recordRetirement, retiredReplicas } from './retire.js';
import { fieldHlcsOf, type RowMetaFull, type RowMetaRow, readRowMetaFull } from './row-meta.js';
import { hasTable } from './schema.js';
import { dropDeviceOnlyChanges, type SealOptions, sealPending } from './sealer.js';
import { canonicalJson } from './sealer-values.js';
import { type HeldDeletes, holdUnrecordedDeletes } from './unrecorded-deletes.js';

/** Options for {@link reconcileCopy}. */
export interface ReconcileCopyOptions {
  readonly scope: TableScope;
  /** The stream the merged state was pulled to the head of. */
  readonly stream: string;
  /** The merged state's pull position at head: the store takes it. */
  readonly mergedCursor: StreamCursor;
  /** Wall clock (ms). @defaultValue Date.now */
  readonly now?: () => number;
  /**
   * The checkpoint as restored, before the pull (T13507). A merge join dates a
   * meta-less local row by its `updated_at`, which cannot show which fields it
   * touched; a stream field whose HLC moved past this baseline is a real write
   * since the cut and wins.
   */
  readonly baseline?: DatabaseSync;
  /**
   * Adopt a merged row's secret columns with it (T13544). Set only when the
   * merged state's secret cells already hold this machine's values: the global
   * merge scratch, whose credential cells the checkpoint's sealed sidecar
   * filled under this machine's key. A row this store already holds keeps its
   * own secrets either way. @defaultValue false
   */
  readonly adoptSecrets?: boolean;
  /** Values {@link sealPending} may seal secret columns with; without them such a change waits. */
  readonly secrets?: SealOptions['secrets'];
  /** Environment for the sealer's kill switch. @defaultValue process.env */
  readonly env?: NodeJS.ProcessEnv;
  /** Seal although `sync.seal` is unreleased (tests only). */
  readonly allowUnreleased?: boolean;
}

/** What {@link reconcileCopy} did. */
export interface ReconcileCopyReport {
  /** Fields adopted from the merged state (rule 2), and rows inserted and deleted by adoption. */
  readonly adoptedFields: number;
  readonly adoptedInserts: number;
  readonly adoptedDeletes: number;
  /** Rule-3 emits with pinned HLCs. */
  readonly pinned: number;
  /**
   * Merged rows and fields that do not fit here yet: a reference that does not
   * resolve, or a local constraint. Each waits in the inbox (T16721).
   */
  readonly unresolved: ReadonlyArray<{ table: string; uid: string; reason: string }>;
  /**
   * Fields of a row this store held with no row meta (a merge join, T13466)
   * whose local value lost to a newer merged one: the local value was
   * replaced. Read the store's safety backup to recover one.
   */
  readonly overwritten: ReadonlyArray<{ table: string; uid: string; column: string }>;
  /**
   * The other direction (T13507): fields of such a row whose newer local value
   * replaced the stream's value, so every replica takes the local one.
   */
  readonly replaced: ReadonlyArray<{ table: string; uid: string; column: string }>;
  /**
   * Rows of a never-synced store that a newer stream delete removed (T13508). The store's
   * safety backup holds them.
   */
  readonly deleted: ReadonlyArray<{ table: string; uid: string }>;
  /** Unsent transactions the new replica took over, to be sent as they were written (rule 1, T16418). */
  readonly resent: number;
  /** Rows of unsent changes whose table stays on this computer now: left out of what is sent, still here (T16703). */
  readonly keptHere: ReadonlyArray<{ table: string; rows: number }>;
  /** Unsent deletes of rows that were only missing here: not sent again, the rows come back (T16784). */
  readonly heldDeletes: readonly HeldDeletes[];
  /** Rows an older CLEO left with values the stream does not explain, each kept as an open conflict (`received.ts`). */
  readonly undecided: number;
  /** The `rebind` frame (rule 3). */
  readonly frame: ReconcileReport;
}

const UNKNOWN_HLC = '';

/** A merged row a merge join cannot place: a row this store holds already has its local key (T13504). */
export interface MergeKeyCollision {
  readonly table: string;
  readonly uid: string;
  /** The merged row's local key values. */
  readonly key: readonly LedgerWireValue[];
}

/**
 * A merge join refused: a merged row's local key is held by this store's own
 * row, and nothing yet settles such a collision across devices, so emitting
 * this store's row would leave it held on every peer (T13504). The apply
 * frame rolls back: nothing is adopted or emitted, and the reconcile stays due.
 */
export class MergeKeyCollisionError extends Error {
  constructor(readonly collisions: readonly MergeKeyCollision[]) {
    super(
      `a merge join cannot place ${collisions.length} stream row(s) whose key this store's own row holds: ${collisions
        .map((c) => `${c.table} ${c.key.map((v) => String(v)).join('/')}`)
        .join(', ')}`,
    );
    this.name = 'MergeKeyCollisionError';
  }
}

/**
 * The reconcile refused: a row this store inserted, deleted or re-keyed in a
 * change that is not sealed yet also has older unsent transactions. Rewinding
 * and replaying those would undo the later change (T16418). The apply frame
 * rolls back: nothing is adopted or emitted, and the reconcile stays due.
 */
export class UnsealedRowError extends Error {
  constructor(
    readonly table: string,
    readonly uid: string,
    why: string | null,
  ) {
    super(
      `the latest change of ${table} ${uid} is not sealed yet, and older changes of it wait to be sent${why ? ` (${why})` : ''}`,
    );
    this.name = 'UnsealedRowError';
  }
}

/** The row-level HLC of a row meta: a tombstone's, or the newest field's. */
const rowHlc = (meta: RowMetaRow | undefined): string | null => meta?.hlc ?? null;

/**
 * Reconcile a rebound store against the merged state (module docs). Must
 * run outside a transaction. Does nothing, and returns null, when no
 * reconcile is due.
 *
 * @param db - The rebound store (the canonical store).
 * @param merged - The scratch store: the latest verified checkpoint pulled to head. Read-only here.
 * @param o - Scope, stream, the merged pull position and the clock.
 * @returns What was adopted and emitted, or null when nothing was due.
 * @throws {UnsealedRowError} When an unsealed insert, delete or re-key meets an older unsent change.
 */
export function reconcileCopy(
  db: DatabaseSync,
  merged: DatabaseSync,
  o: ReconcileCopyOptions,
): ReconcileCopyReport | null {
  const due = reconcileDue(db);
  if (due === null) return null;
  // A merge join (T13466) records a due with no rebind: the same replica on both sides.
  const merge = due.from === due.to;
  if (readSyncFlags(db)['sync.capture'] && !hasCaptureStamp(db)) {
    // @sync-invariant none:local-only programming-error guard: without the stamp the apply frame's writes would seal as local writes
    throw new Error(
      'reconcileCopy needs the canonical store handle (capture is on, this connection has no capture stamp)',
    );
  }
  const now = o.now ?? Date.now;
  let unsealed: string | null = null;
  if (!merge) {
    releaseInheritedCaptures(db);
    // Each write gets its own transaction first; one that cannot seal yet stays as it is. One pass
    // takes a bounded batch, so go on while it takes any: a later edit left here would be dated late.
    for (;;) {
      const r = sealPending(db, {
        scope: o.scope,
        now,
        ...(o.secrets ? { secrets: o.secrets } : {}),
        ...(o.env ? { env: o.env } : {}),
        ...(o.allowUnreleased ? { allowUnreleased: true } : {}),
      });
      unsealed = r.refused ?? r.pending[0]?.reason ?? null;
      if (r.captures === 0) break;
    }
  }
  const received = merge ? null : readOrphanedReceived(db, merged, o.scope);
  const mergedApi = createApplyWriteApi(merged, o.scope, null, () => undefined);
  return withApplyFrame(db, o.scope, null, (api) => {
    // Raced by another reconcile while the frame waited for the lock.
    if (reconcileDue(db) === null) return null;
    const pinned: PinnedEmit[] = [];
    const atMs = now();
    const nowIso = new Date(atMs).toISOString();
    const replica = activeReplica(db, o.scope)?.replicaId;
    if (received) settleOrphanedReceived(db, merged, received, { stream: o.stream, nowIso });
    // T16418: the unsent changes become this replica's and are sent as they were
    // written. The rows are compared as they stood before them.
    let resent = 0;
    let keptHere: ReconcileCopyReport['keptHere'] = [];
    let heldDeletes: ReconcileCopyReport['heldDeletes'] = [];
    let unsent: RewoundUnsent | null = null;
    // Rows edited here after the stream deleted them, with that edit's HLC (T13392).
    const revived = new Map<string, string>();
    // The replay may put an older value over a field that waits: read them first, put them back after.
    const waiting = merge ? null : waitingFields(db, o.scope);
    const latest = [...(waiting ?? [])].flatMap(([key, cols]) => {
      const [table = '', uid = ''] = key.split('\u0000');
      const row = cols && api.readRow(table, uid);
      return cols && row ? [{ table, uid, cols, row }] : [];
    });
    if (!merge && replica !== undefined) {
      inheritRetiredTxns(db, o.scope, replica);
      resent = adoptUnsentTxns(db, merged, { scope: o.scope, stream: o.stream, replica });
      // Taken over, they are in no package any more, so what must stay here can be left out.
      keptHere = dropDeviceOnlyChanges(db, o.scope);
      heldDeletes = holdUnrecordedDeletes(db, o.scope, replica);
      unsent = rewindUnsent(db, api, {
        scope: o.scope,
        stream: o.stream,
        replica,
        nowIso,
        sees: (table, uid) => {
          if (waiting?.get(touchedRowKey(table, uid)) === null) {
            // @sync-invariant none:local-only refused locally before anything is adopted or emitted; the frame rolls back
            throw new UnsealedRowError(table, uid, unsealed);
          }
          const theirs = readRowMetaFull(merged, table, uid);
          if (!theirs?.deleted) return;
          const mine = api.rowMeta(table, uid);
          if (mine && !mine.deleted && mine.hlc >= theirs.hlc) {
            revived.set(touchedRowKey(table, uid), mine.hlc);
          }
        },
      });
    }
    // A merge join keeps its replica: what an earlier rebind inherited goes out in its frame.
    const gathered = merge ? gatherInherited(db, o.scope, null) : null;
    /** Columns the reconcile leaves to a change that is sent anyway: null for the whole row. */
    const heldFields = (table: string, uid: string): ReadonlySet<string> | null | undefined => {
      const key = touchedRowKey(table, uid);
      if (waiting) return waiting.get(key);
      const touched = gathered?.rows.get(key);
      return touched?.inserted || touched?.deleted ? null : touched?.cols;
    };
    const wrote: Array<{ table: string; uid: string }> = [];
    /** The typed-rule state of adopted columns comes with them: a reopen must stay one here too. */
    const adoptState = (
      table: string,
      uid: string,
      from: string,
      cols: readonly string[],
    ): void => {
      const adopted = new Set(cols);
      const own = <V>(all: Readonly<Record<string, V>>): Array<[string, V]> =>
        Object.entries(all).filter(([c]) => adopted.has(c));
      recordFieldLeaves(
        db,
        table,
        uid,
        Object.fromEntries(own(readFieldLeaves(merged, table, from))),
      );
      setFieldFrontiers(db, table, uid, {
        ...Object.fromEntries(own(readFieldFrontiers(db, table, uid)).map(([c]) => [c, null])),
        ...Object.fromEntries(own(readFieldFrontiers(merged, table, from))),
      });
      wrote.push({ table, uid });
    };
    let adoptedFields = 0;
    let adoptedInserts = 0;
    let adoptedDeletes = 0;
    /** Merged fields and rows that did not fit; each row is tried again below. */
    const leftFields: LeftOut[] = [];
    let leftRows: LeftOut[] = [];
    const overwritten: Array<{ table: string; uid: string; column: string }> = [];
    const replaced: Array<{ table: string; uid: string; column: string }> = [];
    const deleted: Array<{ table: string; uid: string }> = [];
    const collisions: MergeKeyCollision[] = [];
    const tables = syncSetTables(o.scope)
      .map((t) => captureTableDef(db, o.scope, t))
      .filter(
        (d): d is CaptureTableDef =>
          d?.identity.includes(UID_COLUMN) === true && hasTable(merged, d.table),
      );
    /** A merged value as this store must hold it, or undefined when its reference does not resolve here. */
    const localValue = (
      def: CaptureTableDef,
      col: string,
      v: LedgerWireValue,
    ): LedgerWireValue | undefined => {
      const ref = def.refs.get(col);
      if (ref === undefined || v === null) return v;
      const target = uidOfKey(merged, ref, v);
      if (target === null) return undefined;
      const here = resolveRef(db, ref, target);
      return here.kind === 'row' ? here.key : undefined;
    };
    /** Insert a row only the merged state has; what keeps it out, or null once it is in. */
    const place = (def: CaptureTableDef, uid: string, from: string): string | null => {
      const theirs = mergedApi.readRow(def.table, from);
      if (theirs === null) return null;
      const values: Record<string, LedgerWireValue> = {};
      for (const col of def.columns) {
        if (col === UID_COLUMN || (def.secret.has(col) && o.adoptSecrets !== true)) continue;
        const v = localValue(def, col, theirs[col] ?? null);
        if (v === undefined) return missingRef(def, col);
        values[col] = v;
      }
      // An unsent row here has its number: the re-mint of one of them settles it.
      if (unsent?.keyTaken(def.table, uid, theirs)) return KEY_HELD;
      const refused = insertAdopted(
        api,
        def,
        uid,
        values,
        readRowMetaFull(merged, def.table, from),
      );
      if (refused !== null) return def.secret.size > 0 && !o.adoptSecrets ? HAS_SECRET : refused;
      adoptState(def.table, uid, from, def.columns);
      adoptedInserts += 1;
      return null;
    };

    const deletes: Array<{
      def: CaptureTableDef;
      uid: string;
      tombstone: string;
      meta: RowMetaFull;
    }> = [];

    for (const def of tables) {
      const fields = def.columns.filter((c) => !def.identity.includes(c) && !def.secret.has(c));
      const sameValue = (col: string, a: LedgerWireValue, b: LedgerWireValue): boolean => {
        const ref = def.refs.get(col);
        if (ref === undefined || a === null || b === null) {
          // Both as this store holds them (T13861): a redacted column compares equal.
          const t = (v: LedgerWireValue) => canonicalJson(transformColumnValue(def.table, col, v));
          return t(a) === t(b);
        }
        return uidOfKey(db, ref, a) === uidOfKey(merged, ref, b);
      };
      /** A never-synced row's genesis HLC (§1.2): its modification column, counter 0, this replica. */
      const genesisOf = (
        lMeta: RowMetaRow | undefined,
        local: Record<string, LedgerWireValue>,
      ): string | null => {
        if (lMeta !== undefined || replica === undefined) return null;
        const gcol = genesisColumn(o.scope, def.table);
        return encodeHlc({ phys: genesisPhys(gcol ? local[gcol] : null, atMs), ctr: 0, replica });
      };
      const uids = uidsOf(db, merged, def.table);
      // A row re-keyed here and not yet sent has its old uid on the stream.
      const rekeyed = new Set(
        unsent
          ? uids.map((u) => unsent.streamUid(def.table, u)).filter((u, i) => u !== uids[i])
          : [],
      );
      for (const uid of uids) {
        if (rekeyed.has(uid)) continue;
        const held = heldFields(def.table, uid);
        // Such a change owns a row it inserted, deleted or re-keyed.
        if (held === null) continue;
        // An unsent transaction that was not rewound sends these itself.
        const kept = unsent?.keptFields(def.table, uid);
        const from = unsent?.streamUid(def.table, uid) ?? uid;
        const local = api.readRow(def.table, uid);
        const theirs = mergedApi.readRow(def.table, from);
        const lMeta = api.rowMeta(def.table, uid);
        const mMeta = readRowMetaFull(merged, def.table, from);

        if (local !== null && theirs !== null) {
          const lH = lMeta && !lMeta.deleted ? fieldHlcsOf(def, lMeta) : {};
          // A row with no meta (a never-synced store merging in, T13503) is
          // dated as genesis dates an existing row (§1.2): its modification
          // column, counter 0, this replica. Never adopted blindly.
          const genesis = genesisOf(lMeta, local);
          const mH = mMeta && !mMeta.deleted ? fieldHlcsOf(def, mMeta) : {};
          // The checkpoint's own field HLCs (T13507): a merged field past them was written after the cut.
          const bMeta =
            genesis !== null && o.baseline
              ? readRowMetaFull(o.baseline, def.table, uid)
              : undefined;
          const bH = bMeta && !bMeta.deleted ? fieldHlcsOf(def, bMeta) : {};
          const adopt: Record<string, LedgerWireValue> = {};
          const adoptH: Record<string, string> = {};
          const left: string[] = [];
          const pinCols = new Set<string>();
          const pinH: Record<string, string> = {};
          for (const col of fields) {
            if (held?.has(col)) continue;
            const a = local[col] ?? null;
            const b = theirs[col] ?? null;
            const mergedHlc = mH[col] ?? UNKNOWN_HLC;
            if (sameValue(col, a, b)) {
              // Written again since, with the same value: an older unsent edit must lose to it.
              if (unsent && lH[col] !== undefined && lH[col] < mergedHlc) adoptH[col] = mergedHlc;
              continue;
            }
            // One HLC names one write (it carries the replica): the values
            // differ only in how each store holds them (a timestamp's form).
            // An undecided value is not the one this clock names: a conflict keeps it.
            const undecided =
              received?.undecided.get(touchedRowKey(def.table, uid))?.values.has(col) === true &&
              (lH[col] ?? '') <= mergedHlc;
            if (!undecided && lH[col] !== undefined && lH[col] === mergedHlc) continue;
            const localHlc = lH[col] ?? genesis;
            const writtenSinceCut =
              genesis !== null &&
              o.baseline !== undefined &&
              mH[col] !== undefined &&
              bH[col] !== mH[col];
            const rule =
              writtenSinceCut || undecided
                ? 'adopt-merged'
                : decideReconcileField({ touchedByInherited: false, localHlc, mergedHlc });
            if (rule === 'adopt-merged') {
              const v = localValue(def, col, b);
              if (v === undefined) {
                left.push(col);
                continue;
              }
              adopt[col] = v;
              adoptH[col] = mergedHlc;
              if (lMeta === undefined) overwritten.push({ table: def.table, uid, column: col });
            } else {
              pinCols.add(col);
              pinH[col] = localHlc as string;
              if (lMeta === undefined) replaced.push({ table: def.table, uid, column: col });
            }
          }
          // A row with no local meta (a never-synced store merging in, T13466)
          // takes the merged meta even when its values already match.
          if (left.length > 0) {
            leftFields.push({ def, uid, from, cols: left, reason: missingRef(def, left[0] ?? '') });
          }
          if (Object.keys(adoptH).length > 0 || (lMeta === undefined && mMeta && !mMeta.deleted)) {
            if (Object.keys(adopt).length > 0) api.writeFields(def.table, uid, adopt);
            adoptState(def.table, uid, from, Object.keys(adoptH));
            if (mMeta) {
              api.setMergedRowMeta(def.table, uid, {
                // A field left out keeps this store's clock, or its value would never come.
                fieldHlc:
                  lMeta && !lMeta.deleted
                    ? adoptH
                    : {
                        ...mH,
                        ...adoptH,
                        ...pinH,
                        ...Object.fromEntries(left.map((c) => [c, genesis as string])),
                      },
                tombstone: null,
                origin: mMeta.origin,
                actor: mMeta.actor,
                // Values already equal the merged row's: so does its content hash.
                ...(Object.keys(adopt).length === 0 && pinCols.size === 0 && left.length === 0
                  ? { chash: mMeta.chash }
                  : {}),
              });
            }
            adoptedFields += Object.keys(adopt).length;
          }
          for (const col of kept === null ? [...pinCols] : (kept ?? [])) pinCols.delete(col);
          if (pinCols.size > 0) {
            pinned.push({ tbl: def.table, uid, op: 'U', cols: pinCols, pin: { fh: pinH }, atMs });
          }
          continue;
        }

        if (local !== null) {
          // The merged state has no live row.
          if (mMeta?.deleted) {
            // A never-synced row is dated at genesis too (T13508): a newer local edit survives the delete.
            const genesis = genesisOf(lMeta, local);
            // Its newer edit is replayed on it below; the insert then sends the row as it stands.
            const localH = revived.get(touchedRowKey(def.table, uid)) ?? rowHlc(lMeta) ?? genesis;
            // The re-insert's op HLC must be above the tombstone: a clock
            // that merged it issues one. A tombstone beyond the skew bound
            // cannot be passed, so the delete is adopted.
            const above =
              localH === null || localH < mMeta.hlc || replica === undefined
                ? null
                : api.clockReceive(replica, mMeta.hlc, atMs);
            if (above === null || above.held) {
              deletes.push({ def, uid, tombstone: mMeta.hlc, meta: mMeta });
              if (lMeta === undefined) deleted.push({ table: def.table, uid });
            } else {
              const fh =
                lMeta !== undefined
                  ? fieldHlcsOf(def, lMeta)
                  : Object.fromEntries(fields.map((c) => [c, genesis as string]));
              pinned.push({ tbl: def.table, uid, op: 'I', pin: { h: above.clock, fh }, atMs });
              if (lMeta === undefined) replaced.push({ table: def.table, uid, column: '*' });
            }
            continue;
          }
          // The stream never knew the row and no unsent change explains it.
          if (kept === null) continue;
          pinned.push({
            tbl: def.table,
            uid,
            op: 'I',
            pin: lMeta && !lMeta.deleted ? { fh: fieldHlcsOf(def, lMeta) } : {},
            atMs,
          });
          continue;
        }

        if (theirs !== null) {
          // Only the merged state has the row.
          if (lMeta?.deleted && mMeta && lMeta.hlc >= mMeta.hlc) {
            if (kept === null) continue;
            pinned.push({ tbl: def.table, uid, op: 'D', pin: { h: lMeta.hlc }, atMs });
            continue;
          }
          const reason = place(def, uid, from);
          if (reason !== null) leftRows.push({ def, uid, from, reason });
        }
      }
    }
    // Deletes after every insert and update, children first.
    for (const d of deletes.reverse()) {
      if (!api.deleteRow(d.def.table, d.uid)) continue;
      api.setMergedRowMeta(d.def.table, d.uid, {
        fieldHlc: {},
        tombstone: d.tombstone,
        origin: d.meta.origin,
        actor: d.meta.actor,
      });
      wrote.push({ table: d.def.table, uid: d.uid });
      adoptedDeletes += 1;
    }

    // A row may need one that came later, or a key that has moved on since.
    for (let more = true; more; ) {
      const before = leftRows.length;
      leftRows = leftRows.flatMap((l) => {
        const reason = place(l.def, l.uid, l.from);
        return reason === null ? [] : [{ ...l, reason }];
      });
      more = leftRows.length > 0 && leftRows.length < before;
    }
    const fieldsLeft = leftFields.filter(({ def, uid, from, cols = [] }) => {
      const theirs = mergedApi.readRow(def.table, from);
      const mMeta = readRowMetaFull(merged, def.table, from);
      if (theirs === null || !mMeta || mMeta.deleted) return false;
      const values: Record<string, LedgerWireValue> = {};
      for (const col of cols) {
        const v = localValue(def, col, theirs[col] ?? null);
        if (v === undefined) return true;
        values[col] = v;
      }
      const clocks = fieldHlcsOf(def, mMeta);
      api.writeFields(def.table, uid, values);
      adoptState(def.table, uid, from, cols);
      api.setMergedRowMeta(def.table, uid, {
        fieldHlc: Object.fromEntries(
          cols.flatMap((c) => (clocks[c] === undefined ? [] : [[c, clocks[c]]])),
        ),
        tombstone: null,
        origin: mMeta.origin,
        actor: mMeta.actor,
      });
      adoptedFields += cols.length;
      return false;
    });
    if (merge) {
      for (const { def, uid, from, reason } of leftRows) {
        if (reason.startsWith(MISSING_REF)) continue;
        const theirs = mergedApi.readRow(def.table, from);
        collisions.push({ table: def.table, uid, key: def.key.map((k) => theirs?.[k] ?? null) });
      }
    }
    if (collisions.length > 0) {
      // @sync-invariant none:local-only a merge join is refused locally before anything is adopted or emitted; the frame rolls back
      throw new MergeKeyCollisionError(collisions);
    }
    unsent?.replay(wrote);
    for (const { table, uid, cols, row } of latest) {
      const replayed = api.readRow(table, uid);
      if (replayed === null) continue; // a held insert: its later change is sent all the same
      const back = Object.entries(row).filter(
        ([c, v]) => cols.has(c) && canonicalJson(v) !== canonicalJson(replayed[c] ?? null),
      );
      if (back.length > 0) api.writeFields(table, uid, Object.fromEntries(back));
    }
    // What is written or sealed from here on is later than all this store has now seen.
    if (replica !== undefined && hasTable(merged, '_sync_row_meta')) {
      const seen = merged.prepare('SELECT hlc FROM _sync_row_meta ORDER BY hlc DESC').iterate();
      for (const { hlc } of seen as Iterable<{ hlc: string }>) {
        if (!api.clockReceive(replica, hlc, atMs).held) break;
      }
    }
    const frame = emitRebindFrame(
      db,
      o.scope,
      gathered ?? { rows: new Map(), rekeys: [], ledger: new Map(), captures: 0, txns: 0 },
      unsent ? pinned.flatMap((p) => pinAfterReplay(db, tables, p)) : pinned,
    );
    const left = [...leftRows, ...fieldsLeft];
    for (const key of forgetWaitingTxns(db, o.stream, o.mergedCursor.after)) {
      resolveHeldConflicts(db, key, nowIso);
    }
    // The typed-rule state waits with the row: a reopen must stay one once it is in.
    for (const l of left) adoptState(l.def.table, l.uid, l.from, l.cols ?? l.def.columns);
    stageLeftOut(
      db,
      { stream: o.stream, scope: o.scope, nowIso },
      left.flatMap((l) => leftOutOp(merged, mergedApi, l, o.mergedCursor)),
    );
    keepWaitingTxns(db, merged, o.stream);
    writeStreamCursor(db, o.stream, o.mergedCursor, nowIso);
    // The position jumps over the retirements since the file was written (T16781).
    for (const r of retiredReplicas(merged, o.stream, { includeUnconfirmed: true }).values()) {
      recordRetirement(db, o.stream, { ...r, replica: r.replicaId });
    }
    db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(RECONCILE_DUE_KEY);
    return {
      adoptedFields,
      adoptedInserts,
      adoptedDeletes,
      pinned: pinned.length,
      unresolved: left.map(({ def, uid, reason }) => ({ table: def.table, uid, reason })),
      overwritten,
      replaced,
      deleted,
      resent,
      keptHere,
      heldDeletes,
      undecided: received?.undecided.size ?? 0,
      frame,
    };
  });
}

/**
 * A rule-3 emit once the unsent transactions are back on its row (T16418):
 * their own fields travel with them, so the emit carries only what they left.
 */
function pinAfterReplay(
  db: DatabaseSync,
  tables: readonly CaptureTableDef[],
  p: PinnedEmit,
): PinnedEmit[] {
  const def = tables.find((d) => d.table === p.tbl);
  const meta = readRowMetaFull(db, p.tbl, p.uid);
  if (!def || !meta) return [p];
  if (p.op === 'D') return meta.deleted ? [p] : [];
  if (meta.deleted) return [];
  const now = fieldHlcsOf(def, meta);
  if (p.op === 'I') return [{ ...p, pin: { ...p.pin, fh: now } }];
  const cols = [...(p.cols ?? [])].filter((c) => now[c] === p.pin.fh?.[c]);
  return cols.length > 0 ? [{ ...p, cols: new Set(cols) }] : [];
}

/** A merged row, or some of its fields, this store cannot hold yet (T16721). */
interface LeftOut {
  readonly def: CaptureTableDef;
  readonly uid: string;
  /** The uid the merged state knows the row by. */
  readonly from: string;
  /** The fields; absent for a whole row. */
  readonly cols?: string[];
  readonly reason: string;
}

const MISSING_REF = 'reference';
const KEY_HELD = 'its local key id is held by a row of this store that is not sent yet';
const missingRef = (def: CaptureTableDef, col: string): string =>
  `${MISSING_REF} ${col} to a row of ${def.refs.get(col)?.table ?? '?'} this store does not have`;

/**
 * A merged row, or some of its fields, as the stream would send it: references
 * as uids, with the merged clocks.
 *
 * @param merged - The merged state.
 * @param mergedApi - Its read API.
 * @param row - The row and fields, and whether its secret values go with it.
 * @returns The op and the row's meta, or null when the merged state has no live row.
 */
export function mergedRowOp(
  merged: DatabaseSync,
  mergedApi: ApplyWriteApi,
  {
    def,
    uid,
    from,
    cols,
    secrets = false,
  }: Pick<LeftOut, 'def' | 'uid' | 'from' | 'cols'> & { readonly secrets?: boolean },
): { readonly op: LedgerOp; readonly meta: RowMetaFull } | null {
  const row = mergedApi.readRow(def.table, from);
  const meta = readRowMetaFull(merged, def.table, from);
  if (row === null || !meta || meta.deleted) return null;
  const wire = (col: string): LedgerWireValue => {
    const v = row[col] ?? null;
    const ref = def.refs.get(col);
    return ref && v !== null ? (uidOfKey(merged, ref, v) ?? v) : v;
  };
  const sent = (cols ?? def.columns).filter(
    (c) => !def.identity.includes(c) && (secrets || !def.secret.has(c)),
  );
  const clocks = fieldHlcsOf(def, meta);
  const fh = Object.fromEntries(sent.flatMap((c) => (clocks[c] ? [[c, clocks[c]]] : [])));
  return {
    meta,
    op: {
      t: def.table,
      u: uid,
      o: cols ? 'U' : 'I',
      h: meta.hlc,
      ...(meta.bfp !== null ? { bfp: meta.bfp } : {}),
      ...(meta.key_json !== null ? { k: JSON.parse(meta.key_json) } : {}),
      fh,
      a: Object.fromEntries(sent.map((c) => [c, wire(c)])),
    },
  };
}

/** What was left out, ready to wait in the inbox. */
function leftOutOp(
  merged: DatabaseSync,
  mergedApi: ApplyWriteApi,
  left: LeftOut,
  cursor: StreamCursor,
): LeftOutOp[] {
  const sent = mergedRowOp(merged, mergedApi, left);
  if (sent === null) return [];
  return [
    {
      op: sent.op,
      origin: sent.meta.origin,
      deviceId: cursor.replicas[sent.meta.origin]?.deviceId ?? '',
      reason: `${left.def.table}/${left.uid}: ${left.reason}`,
    },
  ];
}

const qid = (id: string): string => `"${id.replaceAll('"', '""')}"`;

/**
 * The merged rows a merge join (T13466) could not place: a live merged row
 * this store has no row for, whose local key a different row here already
 * holds. Read-only; run it before the join so a refusal changes nothing
 * (T13504). Tables whose key holds a reference are left to the reconcile's
 * own check, which refuses the same way.
 *
 * @param db - The store about to merge in.
 * @param merged - The merged state (checkpoint pulled to head).
 * @param scope - The store's scope.
 * @returns The colliding merged rows, in table order.
 */
export function mergeKeyCollisions(
  db: DatabaseSync,
  merged: DatabaseSync,
  scope: TableScope,
): MergeKeyCollision[] {
  const out: MergeKeyCollision[] = [];
  for (const table of syncSetTables(scope)) {
    const def = captureTableDef(db, scope, table);
    if (!def?.identity.includes(UID_COLUMN) || !hasTable(merged, table)) continue;
    if (def.key.length === 0 || def.key.some((k) => def.refs.has(k))) continue;
    const cols = [UID_COLUMN, ...def.key].map(qid).join(', ');
    const where = def.key.map((k) => `${qid(k)} IS ?`).join(' AND ');
    const holder = db.prepare(`SELECT ${qid(UID_COLUMN)} AS uid FROM ${qid(table)} WHERE ${where}`);
    for (const row of merged
      .prepare(`SELECT ${cols} FROM ${qid(table)} WHERE ${qid(UID_COLUMN)} IS NOT NULL`)
      .all() as Array<Record<string, string | number | null>>) {
      const key = def.key.map((k) => row[k] ?? null);
      const here = holder.get(...key) as { uid: string | null } | undefined;
      if (here !== undefined && here.uid !== row[UID_COLUMN]) {
        out.push({ table, uid: String(row[UID_COLUMN]), key });
      }
    }
  }
  return out;
}

/**
 * Every uid of `table` either store knows: its live rows and its row meta
 * (tombstones included), in a stable order.
 */
function uidsOf(db: DatabaseSync, merged: DatabaseSync, table: string): string[] {
  const out = new Set<string>();
  const q = `"${table.replaceAll('"', '""')}"`;
  for (const store of [db, merged]) {
    for (const r of store
      .prepare(`SELECT ${UID_COLUMN} AS uid FROM ${q} WHERE ${UID_COLUMN} IS NOT NULL`)
      .all() as Array<{ uid: string }>) {
      out.add(r.uid);
    }
    if (hasTable(store, '_sync_row_meta')) {
      for (const r of store
        .prepare('SELECT uid FROM _sync_row_meta WHERE tbl = ?')
        .all(table) as Array<{ uid: string }>) {
        out.add(r.uid);
      }
    }
  }
  return [...out].sort();
}

/**
 * Insert a merged row in the apply frame, with the merged row meta. A local
 * constraint (a key another local row holds) leaves it out: the statement
 * is undone and nothing is recorded.
 *
 * @returns Null once inserted, else the constraint's message.
 */
function insertAdopted(
  api: ApplyWriteApi,
  def: CaptureTableDef,
  uid: string,
  values: Readonly<Record<string, LedgerWireValue>>,
  mMeta: RowMetaFull | undefined,
): string | null {
  try {
    api.insertRow(def.table, uid, values);
  } catch (err) {
    if (err instanceof Error && /constraint/i.test(err.message)) return err.message;
    throw err;
  }
  if (mMeta && !mMeta.deleted) {
    api.setMergedRowMeta(def.table, uid, {
      fieldHlc: fieldHlcsOf(def, mMeta),
      tombstone: null,
      origin: mMeta.origin,
      actor: mMeta.actor,
    });
  }
  return null;
}
