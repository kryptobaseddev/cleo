/**
 * The sealer, S3a + S3b (journal spec §2.5 phase B, §2.4, §1.6, §2.6, §4.3;
 * T12984, T12985).
 *
 * `sealPending` turns live `_sync_capture` rows into sealed transactions:
 *
 * 1. **Group (§2.4).** A validated frame (its `_sync_frame` row exists) is
 *    one transaction. Every capture with no validated frame is a singleton
 *    transaction flagged `unframed`, provenance `foreign` (ruling (c)): the
 *    sealer never claims atomicity it did not observe. A batch ends on a
 *    group boundary. Apply and rebase frames wait for S5's intent subtraction.
 * 2. **Draft ops (§2.6).** Each capture becomes one draft. Values are decoded
 *    from the capture's `enc()` text to typed wire values; references become
 *    uids (resolved from the local key when the capture saw none); secret
 *    columns and the local columns a stored ref uid is derived from (`ac_id`)
 *    are removed. Natural rows carry `k`, their key with references as uids.
 *    An unreadable capture is quarantined (`_sync_quarantine`, its table
 *    suspect) and never stalls the outbox (T13036).
 * 3. **Net (§2.4, {@link netTransaction}).** Per (table, uid) inside the
 *    transaction. Across transactions, the dead incarnation of a row that
 *    never got a uid (its captures up to its delete) is dropped whole
 *    (T13036). A minted row with no uid or `birth_fp` keeps its group
 *    pending, and nothing after it seals first (§2.9). A group held for a
 *    secret phase A could not seal (an unreadable credential, or no master key)
 *    is not such a stall (T13534): it stays pending and is retried on the next
 *    pass, a later group touching or referencing one of its rows waits behind
 *    it, and every unrelated group still seals.
 * 4. **HLC.** `tick(at_ms)` per op in order, at its last capture's time; the
 *    transaction's HLC is its maximum.
 * 5. **Write.** `_sync_txn`, `_sync_op`; `_sync_row_meta` upserted per op
 *    (version, origin, actor, per-field `fhlc`, tombstone on D, key on
 *    natural rows) and MOVED on K (hlc, fhlc, version and chash kept);
 *    `chash` recomputed from the live row once no live capture of that row
 *    remains; `_sync_ledger` per table; the `sealer.local_seq` counter.
 * 6. **Consume.** Sealed, dropped and quarantined captures are deleted, and
 *    frames no live capture references.
 *
 * S3c: timestamp columns are canonical on the wire and in `chash`
 * ({@link canonicalStoreTimestamp}; local rows are never rewritten here), and
 * a delete in an append-only table leaves no per-row tombstone (§1.7 R5-5).
 * The step-0 fill and the repair diff of suspect tables are S3d. Those slices
 * landed and T13549 released `sync.seal`; the sealer still refuses a persisted
 * flag that a future unfinished slice lists in `UNRELEASED_FLAGS`.
 *
 * Phase B is synchronous: one `BEGIN IMMEDIATE` … `COMMIT` with no await, so
 * a caller on the accessor's transaction queue serializes it with every
 * writer on the handle.
 *
 * @module store/sync/sealer
 * @task T12984
 * @epic T12323
 */

import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { TableScope } from '@cleocode/contracts';
import { naturalRowUid } from '../row-identity.js';
import {
  BIRTH_FP_COLUMN,
  CRITERIA,
  placeOf,
  rowIdentitySpec,
  UID_COLUMN,
} from '../row-identity-registry.js';
import { DEVICE_ONLY_TABLES } from '../table-classification.js';
import { loadFrameIntents, subtractApplyIntents } from './apply-intent.js';
import {
  type CaptureTableDef,
  captureTableDef,
  chunkedObject,
  enc,
  SECRET_MARKER,
  syncSetTables,
} from './capture.js';
import { sealWallCeiling, tickClock, withImmediateTransaction } from './clock-store.js';
import {
  actorOpOf,
  clearFieldLeaves,
  localFrontierUpdates,
  localLeaves,
  recordFieldLeaves,
  setFieldFrontiers,
} from './field-leave.js';
import {
  isSyncFlagOn,
  legacyStrandRemedy,
  legacyStrandsCached,
  UNRELEASED_FLAGS,
} from './flags.js';
import { mergeGroupsOf } from './merge/rules.js';
import {
  type DraftOp,
  type MetaFacts,
  type NetResult,
  type NettedOp,
  netTransaction,
} from './netting.js';
import { encText, remapCapture, remapPending } from './remap.js';
import { activeReplica } from './replica.js';
import { compressFieldHlcs, nextFhlc, type RowMetaRow, upsertRowMeta } from './row-meta.js';
import { hasTable, isAnnouncedOldUid, isAnnouncedRekey } from './schema.js';
import { canonicalJson, decodeEnc, type WireValue } from './sealer-values.js';
import { snapshotRowUndo, undoEnabled } from './sequencing.js';
import { markSuspect } from './structural.js';
import { canonicalStoreTimestamp, timestampColumns } from './timestamps.js';

export { sealBacklog } from './seal-backlog.js';
export { canonicalJson, decodeEnc, type WireValue } from './sealer-values.js';

// ---------------------------------------------------------------------------
// Ops (§2.6)
// ---------------------------------------------------------------------------

/** One sealed op (§2.6 `LedgerOp`, without the transaction-level fields). */
export interface SealedOp {
  readonly t: string;
  /** Row uid; for K the OLD uid. */
  readonly u: string;
  readonly o: 'I' | 'U' | 'D' | 'K';
  readonly h: string;
  readonly nu?: string;
  readonly bfp?: string;
  readonly obfp?: string;
  readonly k?: Record<string, WireValue>;
  readonly a?: Record<string, WireValue>;
  readonly b?: Record<string, WireValue>;
  /** Field HLCs other than `h`: only a copy reconcile's rule-3 op pins them (§1.5 N7, T13335). */
  readonly fh?: Record<string, string>;
}

/** What one `sealPending` call did. */
export interface SealReport {
  readonly txns: number;
  readonly ops: number;
  readonly captures: number;
  readonly unframed: number;
  /** Groups left pending (a minted row without uid or birth_fp), by first seq. */
  readonly pending: ReadonlyArray<{ readonly firstSeq: number; readonly reason: string }>;
  /** Captures of dead incarnations dropped whole (I … D of a row with no uid; T13036). */
  readonly dropped: number;
  /** Unreadable captures moved to `_sync_quarantine` (T13036). */
  readonly quarantined: ReadonlyArray<{
    readonly seq: number;
    readonly tbl: string;
    readonly reason: string;
  }>;
  /** Why nothing was sealed, when the preconditions refused. */
  readonly refused: string | null;
}

const emptyReport = (refused: string | null): SealReport => ({
  txns: 0,
  ops: 0,
  captures: 0,
  unframed: 0,
  pending: [],
  dropped: 0,
  quarantined: [],
  refused,
});

interface CaptureRow {
  readonly seq: number;
  readonly tbl: string;
  readonly op: 'I' | 'U' | 'D' | 'K';
  readonly rk: string;
  readonly uid: string | null;
  readonly img: string;
  readonly at_ms: number;
  readonly frame: string | null;
  /** A rule-3 copy-reconcile capture's pinned HLCs (`{h?, fh?}`), or null (T13335). */
  readonly pin_json?: string | null;
}

interface Group {
  readonly frame: string | null;
  readonly kind: string;
  readonly actor: string | null;
  readonly captures: CaptureRow[];
}

/** Ledger transaction kinds a frame kind maps to (§2.6). */
const TXN_KINDS = new Set(['write', 'remint', 'rekey', 'repair', 'exodus', 'import']);

const q = (id: string): string => `"${id.replaceAll('"', '""')}"`;

/**
 * Most image text one batch reads. A row budget alone let one batch hold 80 MB
 * of session images, all parsed under the write lock on every pass (T15548).
 */
const BATCH_IMAGE_CHARS = 8 * 1024 * 1024;

/** Options for {@link sealPending}. */
export interface SealOptions {
  readonly scope: TableScope;
  /**
   * This store's replica id (the HLC's replica part, `origin`).
   * @defaultValue the store's active replica (`_sync_replica`)
   */
  readonly replica?: string;
  /**
   * Most captures to consume; the batch still ends on a group boundary, and
   * earlier once its images reach `imageChars`. Where a batch is cut never
   * changes a sealed op. @defaultValue 5000
   */
  readonly budget?: number;
  /** Most image text one batch reads. @defaultValue 8 MB ({@link BATCH_IMAGE_CHARS}) */
  readonly imageChars?: number;
  /** Wall clock in ms. @defaultValue Date.now */
  readonly now?: () => number;
  /** Environment for the kill switch. @defaultValue process.env */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Stop starting new groups after this long spent sealing in one transaction,
   * so a batch never holds the write lock for long (T13032). Reading and parsing
   * the batch does not count: it is bounded by size, and charging it here left
   * time for one group per pass (T15548). @defaultValue 200
   */
  readonly maxMs?: number;
  /**
   * Seal although `sync.seal` is unreleased (tests only; T13037). Never set
   * from user input.
   */
  readonly allowUnreleased?: boolean;
  /**
   * Phase A's sealed secret values (§2.5, §2.7; T13467), keyed by
   * {@link secretSealKey}. Without one, a group writing a secret column of a
   * {@link SEALED_SECRET_TABLES} table stays pending: the open-time sealer never
   * sends a credential row without its secret, and only `cloud sync` (which
   * holds the master key) runs phase A.
   */
  readonly secrets?: SecretSeals;
}

/**
 * Tables whose secret columns travel sealed on the home stream (§2.7, T13467;
 * owner decision `t13467-global-secrets-sync-design`). Every other secret
 * column is dropped at seal and never travels (an agent's API key is
 * per-machine).
 */
export const SEALED_SECRET_TABLES: ReadonlySet<string> = new Set([
  'accounts',
  'service_connections',
  'service_configs',
  'agent_service_grants',
  // T12535: a playbook approval's resume token is NOT NULL, so a row whose
  // token were dropped could never be written on another device.
  'tasks_playbook_approvals',
]);

/** One secret column value prepared by phase A (§2.5). */
export interface SecretSeal {
  /** Canonical JSON of the column's live wire value when phase A read it. */
  readonly live: string;
  /** The sealed envelope (base64), or null when the live value was NULL. */
  readonly sealed: string | null;
}

/** Phase A's output, keyed by {@link secretSealKey}. */
export type SecretSeals = ReadonlyMap<string, SecretSeal>;

/**
 * The values a rewind of a sealed delete restores (T12535): the op's before
 * image plus the row's secret columns, which the image never carries (a
 * sealed table's travel separately, every other one is dropped). Read from
 * the delete capture's undo image (`_sync_undo.before_full`, the full local
 * row). Without them a re-inserted row loses a NOT NULL secret and the rewind
 * fails. `undefined` when the table has no secret column or no undo image.
 */
function deletedRowValues(
  db: DatabaseSync,
  def: CaptureTableDef,
  op: { readonly b?: Readonly<Record<string, WireValue>> },
  captureSeq: number,
): Record<string, WireValue> | undefined {
  if (def.secret.size === 0) return undefined;
  const row = db
    .prepare("SELECT before_full FROM _sync_undo WHERE seq = ? AND op = 'D'")
    .get(captureSeq) as { before_full: string | null } | undefined;
  if (!row?.before_full) return undefined;
  const local = JSON.parse(row.before_full) as Record<string, string>;
  const out: Record<string, WireValue> = { ...(op.b ?? {}) };
  for (const col of def.secret) if (col in local) out[col] = decodeEnc(local[col] as string);
  return out;
}

/** The key of one secret column value: its table, row uid and column (the seal's AAD). */
export function secretSealKey(table: string, uid: string, column: string): string {
  return `${table}\n${uid}\n${column}`;
}

/** A row of a sealed-secret table with live captures waiting for phase A. */
export interface PendingSecretRow {
  readonly table: string;
  readonly uid: string;
  /** The row's natural key, as local values (the credential id is derived from it). */
  readonly key: Readonly<Record<string, WireValue>>;
  /** Every secret column's live wire value. */
  readonly values: Readonly<Record<string, WireValue>>;
  /**
   * Other uids the row's live captures still carry (T13603): a held insert
   * captured before a re-key keeps its old uid, so phase A seals under it too.
   */
  readonly capturedUids: readonly string[];
}

/** The two identity columns an op carries as `u` / `bfp` instead of in its images. */
const OP_IDENTITY: ReadonlySet<string> = new Set([UID_COLUMN, BIRTH_FP_COLUMN]);

/** A capture the sealer cannot read (a table left the sync set, a malformed image). */
class SealInputError extends Error {}

class TableContext {
  private readonly defs = new Map<string, CaptureTableDef | null>();
  private readonly stmts = new Map<string, StatementSync>();
  private readonly sources = new Map<string, ReadonlySet<string>>();
  private readonly stamps = new Map<string, ReadonlySet<string>>();
  /** The last live D capture's seq per `tbl\0uid`, listed on first use ({@link deletedBirthFp}). */
  private deletes: Map<string, number> | undefined;
  constructor(
    readonly db: DatabaseSync,
    readonly scope: TableScope,
  ) {}

  /** A statement prepared once per sealing pass (T13032). */
  stmt(sql: string): StatementSync {
    let st = this.stmts.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.stmts.set(sql, st);
    }
    return st;
  }

  /**
   * The local columns a stored ref uid is derived from (`ac_id` for
   * `ac_uid`): another replica's local ids, so they never travel or hash;
   * the stored uid carries the reference (T13037).
   */
  refSources(table: string): ReadonlySet<string> {
    let out = this.sources.get(table);
    if (!out) {
      const spec = rowIdentitySpec(this.scope, table);
      out = new Set((spec?.storedRefUids ?? []).map((r) => r.from));
      this.sources.set(table, out);
    }
    return out;
  }

  /** The table's key columns: a D-then-I U never carries them (§2.4). */
  keyColumns(table: string): readonly string[] {
    return rowIdentitySpec(this.scope, table)?.key ?? [];
  }

  /** The birth_fp row meta recorded for a uid (survives a delete or a re-key). */
  metaBirthFp(table: string, uid: string): string | undefined {
    const row = this.stmt('SELECT bfp AS f FROM _sync_row_meta WHERE tbl = ? AND uid = ?').get(
      table,
      uid,
    ) as { f: string | null } | undefined;
    return row?.f ?? undefined;
  }

  /**
   * A natural row's key as row meta recorded it (refs as uids), for a repair
   * D whose row is gone (T12987).
   */
  metaKey(table: string, uid: string): Record<string, WireValue> {
    const row = this.stmt('SELECT key_json AS k FROM _sync_row_meta WHERE tbl = ? AND uid = ?').get(
      table,
      uid,
    ) as { k: string | null } | undefined;
    if (!row?.k)
      // @sync-invariant none:input-shape a repair D of a natural row without a recorded key is quarantined, never sealed
      throw new SealInputError(`${table} ${uid}: orphaned natural row has no recorded key`);
    return JSON.parse(row.k) as Record<string, WireValue>;
  }

  /** The live row's uid by its local key (the capture's `rk`). */
  uidByKey(table: string, rk: string): string | null {
    const def = this.def(table);
    if (!def.identity.includes(UID_COLUMN)) return null;
    const parts = (JSON.parse(rk) as string[]).map((p) => decodeEnc(p));
    if (parts.some((v) => v !== null && typeof v === 'object')) return null;
    const where = def.key.map((k) => `${q(k)} = ?`).join(' AND ');
    const row = this.stmt(`SELECT ${q(UID_COLUMN)} AS u FROM ${q(table)} WHERE ${where}`).get(
      ...(parts as Array<string | number | null>),
    ) as { u: string | null } | undefined;
    return row?.u ?? null;
  }

  /** A non-symmetric natural row's uid from its key (refs as uids), or null. */
  naturalUid(table: string, key: Record<string, WireValue>): string | null {
    const spec = rowIdentitySpec(this.scope, table);
    if (!spec || spec.kind === 'minted' || spec.symmetric) return null;
    const parts = spec.key.map((c) => key[c]);
    if (parts.some((v) => v === null || v === undefined || typeof v === 'object')) return null;
    return naturalRowUid(this.scope, table, parts as Array<string | number>);
  }

  /** The live row's birth_fp, so U ops of minted rows carry `bfp` (H5). */
  liveBirthFp(table: string, uid: string): string | undefined {
    const row = this.stmt(
      `SELECT ${q(BIRTH_FP_COLUMN)} AS f FROM ${q(table)} WHERE ${q(UID_COLUMN)} = ?`,
    ).get(uid) as { f: string | null } | undefined;
    return row?.f ?? undefined;
  }

  /** The table's definition, read once per pass, or null when it is not in the sync set. */
  tableDef(table: string): CaptureTableDef | null {
    let d = this.defs.get(table);
    if (d === undefined) {
      d = captureTableDef(this.db, this.scope, table) ?? null;
      this.defs.set(table, d);
    }
    return d;
  }

  def(table: string): CaptureTableDef {
    const d = this.tableDef(table);
    // §2.10: every op's table is in the sync set. A capture of any other table
    // holds its group (reported), never aborts the batch (T13029).
    // @sync-invariant none:input-shape a capture of a table outside the sync set is quarantined, never sealed
    if (d === null) throw new SealInputError(`capture for ${table}, which is not in the sync set`);
    return d;
  }

  minted(table: string): boolean {
    return rowIdentitySpec(this.scope, table)?.kind === 'minted';
  }

  /** The table's captured timestamp columns (§1.8). */
  timestamps(table: string): ReadonlySet<string> {
    let t = this.stamps.get(table);
    if (!t) {
      t = timestampColumns(this.scope, table);
      this.stamps.set(table, t);
    }
    return t;
  }

  /** The uid of `table`'s row whose first key column is `key`. */
  uidOf(table: string, keyColumn: string, key: WireValue): string | null {
    if (key === null || typeof key === 'object') return null;
    const row = this.stmt(
      `SELECT ${q(UID_COLUMN)} AS u FROM ${q(table)} WHERE ${q(keyColumn)} = ?`,
    ).get(key) as { u: string | null } | undefined;
    if (row !== undefined) return row.u ?? null;
    return this.deletedUid(table, keyColumn, key) ?? this.renamedUid(table, keyColumn, key);
  }

  /**
   * The uid of a row whose local key moved off `key`, from its live U capture
   * (T16060). A re-mint renames the row before its references, so each
   * reference's before-image names a key no row holds any more; read as NULL,
   * the unchanged reference would travel as a change from nothing.
   */
  private renamedUid(table: string, keyColumn: string, key: string | number): string | null {
    const u = this.stmt(
      `SELECT uid FROM _sync_capture WHERE state = 'live' AND tbl = ? AND op = 'U'
         AND json_extract(img, ?) = ? ORDER BY seq DESC LIMIT 1`,
    ).get(
      table,
      `$.${JSON.stringify(keyColumn)}[0]`,
      typeof key === 'string' ? encText(key) : String(key),
    ) as { uid: string | null } | undefined;
    return u?.uid ?? null;
  }

  /**
   * The uid of a row deleted but not yet sealed, from its live D capture
   * (T13226). An FK action fires while its parent is already gone: a child's
   * SET NULL or cascaded D refers to the parent by local key, and only the
   * parent's own D capture (same transaction, so same frame and batch) still
   * knows its uid. Single-column local keys only; the latest such D wins.
   */
  private deletedUid(table: string, keyColumn: string, key: string | number): string | null {
    if (this.keyColumns(table).length !== 1 || this.keyColumns(table)[0] !== keyColumn) return null;
    const rk = JSON.stringify([typeof key === 'string' ? encText(key) : String(key)]);
    const d = this.stmt(
      `SELECT uid, json_extract(img, '$.${UID_COLUMN}') AS iu FROM _sync_capture
       WHERE state = 'live' AND tbl = ? AND op = 'D' AND rk = ? ORDER BY seq DESC LIMIT 1`,
    ).get(table, rk) as { uid: string | null; iu: string | null } | undefined;
    if (!d) return null;
    if (d.uid !== null) return d.uid;
    const v = d.iu === null ? null : decodeEnc(d.iu);
    return typeof v === 'string' ? v : null;
  }

  /**
   * The birth_fp a live D capture of the row records, wherever it sits in the
   * backlog (T15548): the only source left for a row that was never sealed and
   * is already gone. The deletes are listed once per pass, without their
   * images; only a wanted one is read.
   */
  deletedBirthFp(table: string, uid: string): string | undefined {
    if (this.deletes === undefined) {
      this.deletes = new Map();
      for (const d of this.db
        .prepare(
          `SELECT seq, tbl, uid, CASE WHEN uid IS NULL AND json_valid(img)
             THEN json_extract(img, '$.${UID_COLUMN}') END AS iu
           FROM _sync_capture WHERE state = 'live' AND op = 'D' ORDER BY seq`,
        )
        .iterate() as Iterable<{ seq: number; tbl: string; uid: string | null; iu: unknown }>) {
        const u = d.uid ?? (typeof d.iu === 'string' ? str(decodeEnc(d.iu)) : undefined);
        if (u) this.deletes.set(rowKey(d.tbl, u), d.seq);
      }
    }
    const seq = this.deletes.get(rowKey(table, uid));
    if (seq === undefined) return undefined;
    const c = this.stmt(`SELECT ${CAPTURE_COLS} FROM _sync_capture WHERE seq = ?`).get(
      seq,
    ) as unknown as CaptureRow;
    return batchBirths([c]).get(rowKey(table, uid));
  }

  /**
   * The first live delete of (table, rk) after `seq`, if any (T13041). The
   * live row under that local key is then a later incarnation, so it must
   * not lend its uid to an earlier capture.
   */
  laterDelete(table: string, rk: string, seq: number): { uid: string | null } | undefined {
    return this.stmt(
      "SELECT uid FROM _sync_capture WHERE state = 'live' AND tbl = ? AND rk = ? AND op = 'D' AND seq > ? ORDER BY seq LIMIT 1",
    ).get(table, rk, seq) as { uid: string | null } | undefined;
  }
}

/**
 * A timestamp column's wire value: canonical when the canonicalizer accepts
 * it, else the raw text (`timestamp_ambiguous`, §1.8).
 */
function wireTimestamp(stamps: ReadonlySet<string>, col: string, v: WireValue): WireValue {
  if (typeof v !== 'string' || !stamps.has(col)) return v;
  return canonicalStoreTimestamp(v) ?? v;
}

/**
 * A decoded column value: references become uids, secrets disappear,
 * timestamps are canonical. Decoded by the value's shape (T13029): a
 * `[local key, uid]` pair is a reference however the column is declared now,
 * a string is an `enc()` value.
 */
function columnValue(
  ctx: TableContext,
  def: CaptureTableDef,
  col: string,
  raw: unknown,
): WireValue | undefined {
  if (def.secret.has(col)) {
    // T13467: a sealed-secret table keeps the marker for phase B to replace
    // with phase A's sealed value; a NULL travels as NULL. Others drop it.
    if (!SEALED_SECRET_TABLES.has(def.table)) return undefined;
    return raw === SECRET_MARKER ? SECRET_MARKER : raw === 'NULL' ? null : undefined;
  }
  if (Array.isArray(raw)) {
    const [localKey, uid] = raw as [unknown, unknown];
    if (typeof uid === 'string') return uid;
    const local = typeof localKey === 'string' ? decodeEnc(localKey) : null;
    if (local === null) return null;
    const ref = def.refs.get(col);
    return ref ? ctx.uidOf(ref.table, ref.key, local) : local;
  }
  if (typeof raw !== 'string')
    // @sync-invariant none:input-shape a malformed capture image is quarantined, never sealed
    throw new SealInputError(`${def.table}.${col}: unexpected image value`);
  if (raw === SECRET_MARKER) return undefined;
  let v: WireValue;
  try {
    v = decodeEnc(raw);
  } catch (err) {
    // @sync-invariant none:input-shape an undecodable capture value is quarantined, never sealed
    throw new SealInputError(`${def.table}.${col}: ${(err as Error).message}`);
  }
  // A parked ordinal is local: other devices know the place it stands for (T16060).
  if (def.table === CRITERIA && col === 'ordinal' && typeof v === 'number') return placeOf(v);
  return wireTimestamp(ctx.timestamps(def.table), col, v);
}

function imageValues(
  ctx: TableContext,
  def: CaptureTableDef,
  img: Record<string, unknown>,
  skipIdentity: boolean,
): Record<string, WireValue> {
  const out: Record<string, WireValue> = {};
  for (const [col, raw] of Object.entries(img)) {
    // Only uid and birth_fp move to `u` / `bfp`; stored ref uids (ac_uid,
    // ac_text_hash) are row content and stay in the image (T13030).
    if (skipIdentity && OP_IDENTITY.has(col)) continue;
    if (ctx.refSources(def.table).has(col)) continue;
    const v = columnValue(ctx, def, col, raw);
    if (v !== undefined) out[col] = v;
  }
  return out;
}

/** Natural rows: the key, with references as uids, from the capture's `rk`. */
function naturalKey(
  ctx: TableContext,
  def: CaptureTableDef,
  rk: string,
): Record<string, WireValue> {
  const parts = JSON.parse(rk) as string[];
  const out: Record<string, WireValue> = {};
  def.key.forEach((col, i) => {
    const local = decodeEnc(parts[i] as string);
    const ref = def.refs.get(col);
    out[col] = ref ? ctx.uidOf(ref.table, ref.key, local) : local;
  });
  return out;
}

function str(v: WireValue | undefined): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** birth_fp per `tbl\0uid`, as capture images record it (T13030). */
type BatchBirths = Map<string, string>;

const rowKey = (t: string, u: string): string => `${t}\u0000${u}`;

/**
 * The birth_fp each of these captures records: I and D images, and both
 * sides of a K. A later op on a row that was since deleted or re-keyed then
 * still carries `bfp` (T13030). Unreadable captures are skipped here; their
 * group reports them.
 */
function batchBirths(batch: readonly CaptureRow[]): BatchBirths {
  const out: BatchBirths = new Map();
  for (const c of batch) {
    try {
      const img = JSON.parse(c.img) as Record<string, unknown>;
      if (c.op === 'K') {
        const u = img[UID_COLUMN] as [string, string] | undefined;
        const f = img[BIRTH_FP_COLUMN] as [string, string] | undefined;
        if (f) {
          // A K that changes only birth_fp keeps its uid (the capture's).
          const [ou, nu] = u
            ? [str(decodeEnc(u[0])), str(decodeEnc(u[1]))]
            : [c.uid ?? undefined, c.uid ?? undefined];
          const [of, nf] = [str(decodeEnc(f[0])), str(decodeEnc(f[1]))];
          if (ou && of && ou !== nu) out.set(rowKey(c.tbl, ou), of);
          if (nu && nf) out.set(rowKey(c.tbl, nu), nf);
        }
        continue;
      }
      const uid =
        c.uid ??
        (typeof img[UID_COLUMN] === 'string'
          ? str(decodeEnc(img[UID_COLUMN] as string))
          : undefined);
      const bfp =
        typeof img[BIRTH_FP_COLUMN] === 'string'
          ? str(decodeEnc(img[BIRTH_FP_COLUMN] as string))
          : undefined;
      if (uid && bfp) out.set(rowKey(c.tbl, uid), bfp);
    } catch {
      // reported by the capture's group
    }
  }
  return out;
}

/**
 * A minted row's birth_fp when its own image lacks it (T13029, T13030): the
 * batch and later re-keys first, then row meta (kept across a delete or
 * re-key), then the live row, then a delete past the batch (T15548).
 */
function resolveBirthFp(
  ctx: TableContext,
  births: BatchBirths,
  table: string,
  uid: string | null,
): string | undefined {
  if (uid === null) return undefined;
  return (
    births.get(rowKey(table, uid)) ??
    ctx.metaBirthFp(table, uid) ??
    ctx.liveBirthFp(table, uid) ??
    ctx.deletedBirthFp(table, uid)
  );
}

/**
 * Build one draft op from a capture (S3b: netting runs on drafts). The uid
 * may stay NULL here; the netted op is checked afterwards, so a clear-and-
 * refill pair (K x → NULL, K NULL → y) can net to one K first (N8).
 */
/**
 * The uid of an I, U or D capture's row (§2.5 step 3): the capture's own,
 * else the image's `uid`, else the live row's by local key (unless a later
 * capture deletes that local row: the live row is then a later
 * incarnation, T13041), else a natural row's uid from its key.
 */
function resolveCaptureUid(
  ctx: TableContext,
  c: CaptureRow,
  img: Record<string, unknown>,
  naturalK: Record<string, WireValue> | undefined,
): string | null {
  const def = ctx.def(c.tbl);
  let uid = c.uid;
  if (uid === null && def.identity.includes(UID_COLUMN)) {
    const raw = img[UID_COLUMN];
    if (typeof raw === 'string') uid = str(decodeEnc(raw)) ?? null;
  }
  if (uid === null && !ctx.laterDelete(c.tbl, c.rk, c.seq)) uid = ctx.uidByKey(c.tbl, c.rk);
  // A natural row's uid is a function of its key with references as uids
  // (T12341 §5.3), so a capture taken before the fill still seals. Symmetric
  // edges need the fill's twin rule and wait for it (the step-0 fill, S3d).
  if (uid === null && naturalK) uid = ctx.naturalUid(c.tbl, naturalK);
  return uid;
}

/** The uid a capture is matched to apply intents by (a K: the uid before the re-key). */
function intentUid(ctx: TableContext, c: CaptureRow): string | null {
  if (c.op === 'K') return c.uid;
  const img = JSON.parse(c.img) as Record<string, unknown>;
  const natural = ctx.minted(c.tbl) ? undefined : naturalKey(ctx, ctx.def(c.tbl), c.rk);
  return resolveCaptureUid(ctx, c, img, natural);
}

function buildDraft(
  ctx: TableContext,
  c: CaptureRow,
  births: BatchBirths,
  repair = false,
): DraftOp {
  const def = ctx.def(c.tbl);
  const img = JSON.parse(c.img) as Record<string, unknown>;
  const minted = ctx.minted(c.tbl);
  // A repair D of an orphaned meta row (§4.4, T12987) has no live row and no
  // local key: its image is empty, and a natural row's key comes from meta.
  const orphan = repair && c.op === 'D' && c.uid !== null && Object.keys(img).length === 0;
  const natural = minted
    ? {}
    : { k: orphan && c.uid !== null ? ctx.metaKey(c.tbl, c.uid) : naturalKey(ctx, def, c.rk) };
  const base = { t: c.tbl, rk: c.rk, seq: c.seq };
  if (c.op === 'K') {
    const pair = (col: string) => {
      const p = img[col] as [string, string] | undefined;
      return p ? [str(decodeEnc(p[0])), str(decodeEnc(p[1]))] : [undefined, undefined];
    };
    const [, nu] = pair(UID_COLUMN);
    const [obfp, bfp] = pair(BIRTH_FP_COLUMN);
    return {
      ...base,
      o: 'K',
      u: c.uid,
      nu: nu ?? null,
      ...(bfp ? { bfp } : {}),
      ...(obfp ? { obfp } : {}),
      ...natural,
    };
  }
  const uid = resolveCaptureUid(ctx, c, img, natural.k);

  switch (c.op) {
    case 'I': {
      // The uid may have come from the live row (the capture predates the
      // fill): take birth_fp the same way, so the I never waits forever (T13029).
      const bfp =
        str(columnValue(ctx, def, BIRTH_FP_COLUMN, img[BIRTH_FP_COLUMN] ?? 'NULL')) ??
        (minted ? resolveBirthFp(ctx, births, c.tbl, uid) : undefined);
      return {
        ...base,
        o: 'I',
        u: uid,
        ...(bfp ? { bfp } : {}),
        ...natural,
        a: imageValues(ctx, def, img, true),
      };
    }
    case 'U': {
      const a: Record<string, WireValue> = {};
      const b: Record<string, WireValue> = {};
      let unknownBefore = false;
      for (const [col, pair] of Object.entries(img)) {
        if (ctx.refSources(def.table).has(col)) continue;
        const [before, after] = pair as [unknown, unknown];
        const nv = columnValue(ctx, def, col, after);
        if (nv !== undefined) a[col] = nv;
        // A JSON null before is a repair U's (§4.4, T12987): only the content
        // hash was kept, so the before-image is unknown. No trigger writes
        // one: a NULL value is the text 'NULL'.
        if (before === null && repair) {
          unknownBefore = true;
          continue;
        }
        const ov = def.secret.has(col) ? undefined : columnValue(ctx, def, col, before);
        if (ov !== undefined) b[col] = ov;
      }
      const bfp = minted ? resolveBirthFp(ctx, births, c.tbl, uid) : undefined;
      return {
        ...base,
        o: 'U',
        u: uid,
        ...(bfp ? { bfp } : {}),
        ...natural,
        a,
        ...(unknownBefore ? { unknownBefore: true as const } : { b }),
      };
    }
    case 'D': {
      const bfp =
        str(columnValue(ctx, def, BIRTH_FP_COLUMN, img[BIRTH_FP_COLUMN] ?? 'NULL')) ??
        (minted ? resolveBirthFp(ctx, births, c.tbl, uid) : undefined);
      return {
        ...base,
        o: 'D',
        u: uid,
        ...(bfp ? { bfp } : {}),
        ...natural,
        // An orphan's row is gone: its before-image is the last one this
        // replica journaled (T15089). Its writer journals no orphan without one.
        b: withoutSecrets(
          def,
          orphan && c.uid !== null
            ? orphanImage(ctx, c.tbl, c.uid)
            : imageValues(ctx, def, img, true),
        ),
      };
    }
  }
}

/** An orphan D's before-image ({@link journaledRowImage}); refused when the journal has none. */
function orphanImage(ctx: TableContext, table: string, uid: string): Record<string, WireValue> {
  const img = journaledRowImage(ctx.db, table, uid);
  if (img === null) {
    // @sync-invariant none:input-shape an orphan delete with no journaled image is quarantined; its writers forget such rows instead
    throw new SealInputError(`${table}/${uid}: orphan delete with no journaled before-image`);
  }
  return img;
}

/**
 * The last image of a row this replica's journal holds (T15089): its newest
 * insert with every later update over it, or the before-image of the delete
 * that removed it. A repair or rebind D of a row gone without a capture (an
 * orphan) carries it, so no op ever travels with an empty before-image.
 *
 * @param db - The store.
 * @param table - The row's table.
 * @param uid - The row's uid.
 * @returns The wire image, or null when no sealed op of the row has one.
 */
export function journaledRowImage(
  db: DatabaseSync,
  table: string,
  uid: string,
): Record<string, WireValue> | null {
  if (!hasTable(db, '_sync_op')) return null;
  let img: Record<string, WireValue> | null = null;
  for (const r of db
    .prepare(
      `SELECT o.body FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn
        WHERE o.tbl = ? AND o.uid = ? ORDER BY t.local_seq, o.idx`,
    )
    .all(table, uid) as Array<{ body: string }>) {
    const op = JSON.parse(r.body) as {
      o: string;
      a?: Record<string, WireValue | { $inc: number }>;
      b?: Record<string, WireValue>;
    };
    if (op.o === 'D') {
      if (op.b && Object.keys(op.b).length > 0) img = { ...op.b };
      continue;
    }
    // A K moves nothing; a U before any insert or delete is only part of a row.
    if ((op.o !== 'I' && op.o !== 'U') || (op.o === 'U' && img === null)) continue;
    const next: Record<string, WireValue> = op.o === 'I' || img === null ? {} : { ...img };
    for (const [col, v] of Object.entries(op.a ?? {})) {
      const cur = next[col];
      next[col] = isIncrement(v) ? (typeof cur === 'number' ? cur : 0) + v.$inc : v;
    }
    img = next;
  }
  return img !== null && Object.keys(img).length > 0 ? img : null;
}

/** A counter delta (`{ $inc }`, §2.6) rather than a value. */
function isIncrement(v: WireValue | { $inc: number }): v is { $inc: number } {
  return typeof v === 'object' && v !== null && '$inc' in v;
}

/** A before-image without secret columns (§2.7: before-images never hold secret values). */
function withoutSecrets(
  def: CaptureTableDef,
  img: Record<string, WireValue>,
): Record<string, WireValue> {
  if (def.secret.size === 0) return img;
  const out: Record<string, WireValue> = {};
  for (const [col, v] of Object.entries(img)) if (!def.secret.has(col)) out[col] = v;
  return out;
}

/** A column's live wire value by row uid, or undefined when the row is gone. */
function liveWire(
  ctx: TableContext,
  table: string,
  uid: string,
  col: string,
): WireValue | undefined {
  const row = ctx
    .stmt(`SELECT ${enc(q(col))} AS v FROM main.${q(table)} WHERE ${q(UID_COLUMN)} = ?`)
    .get(uid) as { v: string } | undefined;
  if (!row) return undefined;
  return wireTimestamp(ctx.timestamps(table), col, decodeEnc(row.v));
}

/**
 * Phase B for secret columns (§2.5, §2.7; T13467): every `<changed>` marker a
 * sealed-secret op carries becomes phase A's sealed value. A marker with no
 * prepared value, or whose live value changed since phase A read it, holds
 * the group (the reason is returned) until the next `cloud sync`.
 */
function sealSecretOps(
  ctx: TableContext,
  ops: readonly NettedOp[],
  secrets: SecretSeals | undefined,
): NettedOp[] | string {
  const out: NettedOp[] = [];
  for (const op of ops) {
    if (!op.a || !SEALED_SECRET_TABLES.has(op.t) || !Object.values(op.a).includes(SECRET_MARKER)) {
      out.push(op);
      continue;
    }
    const a = { ...op.a };
    for (const [col, v] of Object.entries(op.a)) {
      if (v !== SECRET_MARKER) continue;
      const s = op.u === null ? undefined : secrets?.get(secretSealKey(op.t, op.u, col));
      if (op.u === null || s === undefined)
        return `${op.t} seq ${op.seq}: secret ${col} waits for cloud sync to seal it (§2.5 phase A)`;
      const live = liveWire(ctx, op.t, op.u, col);
      if (live !== undefined && canonicalJson(live) !== s.live)
        return `${op.t} seq ${op.seq}: secret ${col} changed since phase A sealed it`;
      a[col] = s.sealed;
    }
    out.push({ ...op, a });
  }
  return out;
}

/**
 * The rows of {@link SEALED_SECRET_TABLES} with live captures, and each secret
 * column's live wire value: what phase A (§2.5) must seal before phase B can
 * send them (T13467). Read-only and synchronous; phase A itself (the machine-
 * key decrypt and the seal) is async and runs only inside `cloud sync`.
 *
 * @param db - The store.
 * @param scope - Its scope.
 * @returns One entry per live row, in capture order.
 */
export function pendingSecretRows(db: DatabaseSync, scope: TableScope): PendingSecretRow[] {
  const ctx = new TableContext(db, scope);
  const names = [...SEALED_SECRET_TABLES];
  const caps = db
    .prepare(
      `SELECT tbl, rk, min(seq) AS first FROM _sync_capture
       WHERE state = 'live' AND tbl IN (${names.map(() => '?').join(', ')})
       GROUP BY tbl, rk ORDER BY first`,
    )
    .all(...names) as Array<{ tbl: string; rk: string }>;
  const out: PendingSecretRow[] = [];
  for (const c of caps) {
    const def = captureTableDef(db, scope, c.tbl);
    if (!def) continue;
    const parts = (JSON.parse(c.rk) as string[]).map((p) => decodeEnc(p));
    const cols = [...def.secret].filter((col) => !OP_IDENTITY.has(col));
    const row = ctx
      .stmt(
        `SELECT ${q(UID_COLUMN)} AS uid, ${chunkedObject(cols.map((col) => [col, enc(q(col))] as const))} AS img
         FROM main.${q(c.tbl)} WHERE ${def.key.map((k) => `${q(k)} IS ?`).join(' AND ')}`,
      )
      .get(...(parts as Array<string | number | null>)) as
      | { uid: string | null; img: string }
      | undefined;
    if (!row?.uid) continue;
    const stamps = ctx.timestamps(c.tbl);
    const values: Record<string, WireValue> = {};
    for (const [col, raw] of Object.entries(JSON.parse(row.img) as Record<string, string>)) {
      values[col] = wireTimestamp(stamps, col, decodeEnc(raw));
    }
    const key: Record<string, WireValue> = {};
    def.key.forEach((k, i) => {
      key[k] = parts[i] ?? null;
    });
    const captured = ctx
      .stmt(
        `SELECT DISTINCT uid FROM _sync_capture
         WHERE state = 'live' AND tbl = ? AND rk = ? AND uid IS NOT NULL AND uid IS NOT ?`,
      )
      .all(c.tbl, c.rk, row.uid) as Array<{ uid: string }>;
    out.push({ table: c.tbl, uid: row.uid, key, values, capturedUids: captured.map((r) => r.uid) });
  }
  return out;
}

/** Why a netted op cannot be sealed yet, or null. */
function unsealable(ctx: TableContext, op: NettedOp): string | null {
  if (op.u === null) return `${op.t} seq ${op.seq}: row has no uid`;
  if (op.o === 'K' && (op.nu ?? null) === null)
    return `${op.t} seq ${op.seq}: re-key to a NULL uid`;
  if (
    op.o === 'I' &&
    ctx.minted(op.t) &&
    ctx.def(op.t).identity.includes(BIRTH_FP_COLUMN) &&
    op.bfp === undefined
  ) {
    return `${op.t} seq ${op.seq}: minted row has no birth_fp`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Row meta, chash, ledger
// ---------------------------------------------------------------------------

/**
 * sha256 of a row's canonical WIRE image (§2.7, M6; T13031): the values an I
 * op of the row would carry, so every replica hashes identical bytes. Secret
 * columns, uid and birth_fp, and a minted table's local key (a display id or
 * an autoincrement id, which differ per replica) are left out; references are
 * their uids; NULL columns are omitted, as in an I image; and timestamp
 * columns hash their canonical form (§1.8), so a replica holding legacy text
 * hashes like one that received the canonical value.
 */
export function rowChash(
  db: DatabaseSync,
  scope: TableScope,
  def: CaptureTableDef,
  uid: string,
): string | null {
  return chashOf(new TableContext(db, scope), def, uid);
}

/**
 * The facts of live rows the repair diff (§4.4, T12987) reads, from the same
 * code the sealer uses, so a repaired row hashes exactly as a sealed one.
 * Statements are prepared once per view.
 */
export interface SealerRowView {
  /** The row's content hash ({@link rowChash}). */
  chash(def: CaptureTableDef, uid: string): string | null;
  /** A natural row's key with refs as uids (canonical JSON), from its local key `rk`. */
  naturalKeyJson(def: CaptureTableDef, rk: string): string;
  /** The live row's birth_fp, or undefined. */
  liveBirthFp(table: string, uid: string): string | undefined;
  /** A natural row's uid from its local key `rk` (null for a minted or symmetric table). */
  naturalUid(def: CaptureTableDef, rk: string): string | null;
}

/**
 * A {@link SealerRowView} over `db`, valid while its schema does not change.
 *
 * @param db - The store.
 * @param scope - Its scope.
 */
export function sealerRowView(db: DatabaseSync, scope: TableScope): SealerRowView {
  const ctx = new TableContext(db, scope);
  return {
    chash: (def, uid) => chashOf(ctx, def, uid),
    naturalKeyJson: (def, rk) => canonicalJson(naturalKey(ctx, def, rk)),
    liveBirthFp: (table, uid) => ctx.liveBirthFp(table, uid),
    naturalUid: (def, rk) =>
      ctx.minted(def.table) ? null : ctx.naturalUid(def.table, naturalKey(ctx, def, rk)),
  };
}

function chashOf(ctx: TableContext, def: CaptureTableDef, uid: string): string | null {
  const spec = rowIdentitySpec(ctx.scope, def.table);
  const localKey = new Set(spec?.kind === 'minted' ? spec.key : []);
  const sources = ctx.refSources(def.table);
  const cols = def.columns.filter(
    (c) => !def.secret.has(c) && !OP_IDENTITY.has(c) && !localKey.has(c) && !sources.has(c),
  );
  if (cols.length === 0) return null;
  const stamps = ctx.timestamps(def.table);
  const row = ctx
    .stmt(
      `SELECT ${chunkedObject(cols.map((c) => [c, enc(q(c))] as const))} AS img FROM ${q(def.table)} WHERE ${q(UID_COLUMN)} = ?`,
    )
    .get(uid) as { img: string } | undefined;
  if (!row) return null;
  const wire: Record<string, WireValue> = {};
  for (const [col, raw] of Object.entries(JSON.parse(row.img) as Record<string, string>)) {
    const local = decodeEnc(raw);
    const ref = def.refs.get(col);
    const v =
      ref && local !== null
        ? ctx.uidOf(ref.table, ref.key, local)
        : wireTimestamp(stamps, col, local);
    if (v !== null) wire[col] = v;
  }
  return createHash('sha256').update(canonicalJson(wire)).digest('hex');
}

// ---------------------------------------------------------------------------
// sealPending
// ---------------------------------------------------------------------------

/**
 * Why the sealer refuses to run, or `null` when it may. A persisted
 * `sync.seal` is refused while the flag is listed in `UNRELEASED_FLAGS`
 * (T13037), whatever wrote it; the list is empty since T13549 released it.
 */
export function sealPreconditions(
  db: DatabaseSync,
  env: NodeJS.ProcessEnv,
  allowUnreleased = false,
): string | null {
  if (!hasTable(db, '_sync_capture') || !hasTable(db, '_sync_txn')) {
    return 'sync schema not installed';
  }
  if (!isSyncFlagOn(db, 'sync.seal', env)) return 'sync.seal is off';
  if (UNRELEASED_FLAGS.has('sync.seal') && !allowUnreleased) {
    return 'sync.seal is listed as unreleased in UNRELEASED_FLAGS (T13032)';
  }
  // T13224, T13225: a flag persisted before the store's rows were stranded in
  // the bare family still never seals a view missing them.
  // Decided once per data_version, not on every batch (T13319).
  const strands = legacyStrandsCached(db);
  if (strands.length > 0) {
    return `legacy-only store: ${legacyStrandRemedy(db, strands)}`;
  }
  return null;
}

/** Where the sealer's transaction counter is persisted (T13033). */
export const SEAL_COUNTER_KEY = 'sealer.local_seq';

/**
 * Take the next transaction counter for a transaction written outside a
 * sealing pass (a `retire` control transaction, T13278), in the caller's
 * transaction. The counter only rises, so the sealer continues past it.
 *
 * @param db - The store, inside a transaction.
 * @param atIso - Now (ISO-8601), recorded with the counter.
 * @returns The reserved `local_seq`.
 */
export function reserveLocalSeq(db: DatabaseSync, atIso: string): number {
  const stored = db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(SEAL_COUNTER_KEY) as
    | { value: string }
    | undefined;
  const maxRow = (
    db.prepare('SELECT coalesce(max(local_seq), 0) AS n FROM _sync_txn').get() as { n: number }
  ).n;
  const next = Math.max(Number(stored?.value ?? 0) || 0, maxRow) + 1;
  setSealMeta(db, SEAL_COUNTER_KEY, String(next), atIso);
  return next;
}

/**
 * Seal up to `budget` live captures (ending on a group boundary) into
 * transactions, in one synchronous `BEGIN IMMEDIATE` transaction.
 *
 * Groups seal strictly in capture order (§2.9): the first group that cannot
 * seal yet (a row without uid or birth_fp, an unreadable capture) stops the
 * batch, and is reported in `pending` until it can. Nothing after it gets an
 * HLC first.
 *
 * @returns what was sealed, what stays pending, or why nothing ran.
 */
export function sealPending(db: DatabaseSync, opts: SealOptions): SealReport {
  const refused = sealPreconditions(db, opts.env ?? process.env, opts.allowUnreleased === true);
  if (refused) return emptyReport(refused);
  const replica = opts.replica ?? activeReplica(db, opts.scope)?.replicaId;
  if (!replica) return emptyReport('no bound replica');
  const now = opts.now ?? Date.now;
  const budget = Math.max(1, opts.budget ?? 5000);
  return withImmediateTransaction(db, () =>
    sealInTransaction(db, { ...opts, replica }, budget, now),
  );
}

const CAPTURE_COLS = 'seq, tbl, op, rk, uid, img, at_ms, frame, pin_json';

/** The uid pair a K capture's image records, decoded; null when unreadable. */
function kUids(img: string): [string | null, string | null] | null {
  try {
    const pair = (JSON.parse(img) as Record<string, unknown>)[UID_COLUMN];
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
      return null;
    }
    return [str(decodeEnc(pair[0])) ?? null, str(decodeEnc(pair[1])) ?? null];
  } catch {
    return null;
  }
}

/**
 * A clear K(x → NULL) and what follows it on the same local row (T13041).
 * Until the row's next delete or its refill K(NULL → y), the row is still x:
 * those captures are pointed at x (in `_sync_capture`, so a later pass sees
 * it too) and the clear is consumed. A cleared-then-deleted row then seals as
 * D(x), and a clear and refill in different transactions as K(x → y) (N8).
 * With neither yet, the clear waits.
 *
 * @returns x and the seqs pointed at it, or null when `c` is not a clear or
 *   must wait.
 */
function resolveClear(ctx: TableContext, c: CaptureRow): { uid: string; seqs: number[] } | null {
  if (c.op !== 'K' || c.uid === null) return null;
  const pair = kUids(c.img);
  if (pair === null || pair[1] !== null) return null;
  const end = ctx
    .stmt(
      "SELECT seq, op, img FROM _sync_capture WHERE state = 'live' AND tbl = ? AND rk = ? AND seq > ? AND op IN ('D', 'K') ORDER BY seq LIMIT 1",
    )
    .get(c.tbl, c.rk, c.seq) as { seq: number; op: string; img: string } | undefined;
  if (!end) return null;
  // Only a refill (a K from NULL) continues the cleared row.
  if (end.op === 'K' && kUids(end.img)?.[0] !== null) return null;
  const seqs = (
    ctx
      .stmt(
        "SELECT seq FROM _sync_capture WHERE state = 'live' AND tbl = ? AND rk = ? AND seq > ? AND seq <= ? AND uid IS NULL ORDER BY seq",
      )
      .all(c.tbl, c.rk, c.seq, end.seq) as Array<{ seq: number }>
  ).map((r) => r.seq);
  ctx
    .stmt(
      "UPDATE _sync_capture SET uid = ? WHERE state = 'live' AND tbl = ? AND rk = ? AND seq > ? AND seq <= ? AND uid IS NULL",
    )
    .run(c.uid, c.tbl, c.rk, c.seq, end.seq);
  return { uid: c.uid, seqs };
}

/**
 * The seqs of the dead incarnation that starts at draft `d` (T13036), or
 * null. `d` has no uid; its row's live captures from `d` on run to a delete
 * of the same local row; none of them names a uid row meta knows as live;
 * and no earlier capture of this incarnation (back to the previous delete of
 * the local row) names a uid some sealed op carried (T13041). Otherwise some
 * replica knew the row, and it waits.
 */
function deadIncarnation(ctx: TableContext, facts: MetaFacts, d: DraftOp): number[] | null {
  const earlier = ctx
    .stmt(
      "SELECT op, uid, img FROM _sync_capture WHERE state = 'live' AND tbl = ? AND rk = ? AND seq < ? ORDER BY seq DESC",
    )
    .all(d.t, d.rk, d.seq) as Array<{ op: string; uid: string | null; img: string }>;
  for (const r of earlier) {
    if (r.op === 'D') break;
    const named = r.op === 'K' ? [r.uid, ...(kUids(r.img) ?? [])] : [r.uid];
    if (named.some((u) => u !== null && u !== undefined && facts.known(d.t, u))) return null;
  }
  const rows = ctx
    .stmt(
      "SELECT seq, op, uid, img FROM _sync_capture WHERE state = 'live' AND tbl = ? AND rk = ? AND seq >= ? ORDER BY seq",
    )
    .all(d.t, d.rk, d.seq) as Array<{ seq: number; op: string; uid: string | null; img: string }>;
  const out: number[] = [];
  for (const r of rows) {
    out.push(r.seq);
    const uids = [r.uid];
    if (r.op === 'K') {
      try {
        const pair = (JSON.parse(r.img) as Record<string, unknown>)[UID_COLUMN];
        if (Array.isArray(pair) && typeof pair[1] === 'string')
          uids.push(str(decodeEnc(pair[1])) ?? null);
      } catch {
        return null;
      }
    }
    if (uids.some((u) => u !== null && u !== undefined && facts.live(d.t, u))) return null;
    if (r.op === 'D') return out;
  }
  return null;
}

/**
 * The net row-count effect of a table's live captures, for the ledger's
 * first sight (§4.3; T13037), mirroring how they will seal: per local row,
 * `(exists after the last capture) − (existed before the first)`. A first I
 * counts as a new row unless its uid is one row meta knows live: that is a
 * foreign REPLACE, which seals as a U and adds nothing.
 */
function waitingEffect(db: DatabaseSync, tbl: string, facts: MetaFacts): number {
  const rows = db
    .prepare("SELECT rk, op, uid FROM _sync_capture WHERE tbl = ? AND state = 'live' ORDER BY seq")
    .all(tbl) as Array<{ rk: string; op: string; uid: string | null }>;
  const span = new Map<string, { first: (typeof rows)[number]; last: (typeof rows)[number] }>();
  for (const r of rows) {
    const s = span.get(r.rk);
    if (s) s.last = r;
    else span.set(r.rk, { first: r, last: r });
  }
  let n = 0;
  for (const { first, last } of span.values()) {
    const before = first.op === 'I' && !(first.uid !== null && facts.live(tbl, first.uid)) ? 0 : 1;
    const after = last.op === 'D' ? 0 : 1;
    n += after - before;
  }
  return n;
}

/** Write one `_sync_meta` value (the sealer's own bookkeeping keys). */
function setSealMeta(db: DatabaseSync, key: string, value: string, atIso: string): void {
  db.prepare(
    'INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, atIso);
}

/** Set once the sealed-but-unsent ops have been made group-whole (T13233). */
export const LEGACY_GROUPS_KEY = 'sealer.group_whole_v1';

/** The merge-group members a U image or op carries part of, and lacks. */
function missingGroupMembers(
  def: CaptureTableDef,
  carried: Readonly<Record<string, unknown>>,
): string[] {
  return mergeGroupsOf(def.table, def.columns).flatMap((g) =>
    g.some((m) => m in carried) ? g.filter((m) => !(m in carried)) : [],
  );
}

/** `enc()` of SQL NULL. */
const ENC_NULL = 'NULL';

/**
 * A column's `enc()` value at the time of capture `c`:
 * - the before-image of the row's next live U capture that recorded it;
 * - else, at the row's next I or D capture, its image (which omits NULL
 *   columns, so a member it does not name was NULL, T13235);
 * - else the live row; a row that no longer exists held NULL.
 */
function encAtCapture(ctx: TableContext, c: CaptureRow, col: string): string {
  const later = ctx
    .stmt(
      "SELECT op, img FROM _sync_capture WHERE state = 'live' AND tbl = ? AND rk = ? AND seq > ? ORDER BY seq",
    )
    .all(c.tbl, c.rk, c.seq) as Array<{ op: string; img: string }>;
  for (const l of later) {
    if (l.op !== 'U' && l.op !== 'I' && l.op !== 'D') continue;
    const img = JSON.parse(l.img) as Record<string, unknown>;
    if (!(col in img)) {
      if (l.op === 'U') continue;
      return ENC_NULL;
    }
    const raw = img[col];
    const v = l.op === 'U' && Array.isArray(raw) ? raw[0] : raw;
    return typeof v === 'string' ? v : ENC_NULL;
  }
  if (c.uid === null) return ENC_NULL;
  const row = ctx
    .stmt(`SELECT ${enc(q(col))} AS v FROM main.${q(c.tbl)} WHERE ${q(UID_COLUMN)} = ?`)
    .get(c.uid) as { v: unknown } | undefined;
  return typeof row?.v === 'string' ? row.v : ENC_NULL;
}

/**
 * Complete the merge groups of U captures the pre-T13222 trigger recorded
 * (changed columns only, T13233): each missing member is added unchanged
 * (before = after) with its value at the capture, so the sealed op carries
 * the whole group instead of being refused by every receiver. A capture
 * from the current trigger always records whole groups and is untouched.
 */
function completeLegacyCaptureGroups(ctx: TableContext, batch: CaptureRow[]): CaptureRow[] {
  return batch.map((c) => {
    if (c.op !== 'U') return c;
    const img = JSON.parse(c.img) as Record<string, unknown>;
    if (mergeGroupsOf(c.tbl, Object.keys(img)).length === 0) return c;
    const def = ctx.def(c.tbl);
    const missing = missingGroupMembers(def, img);
    if (missing.length === 0) return c;
    for (const m of missing) {
      const v = encAtCapture(ctx, c, m);
      img[m] = [v, v];
    }
    return { ...c, img: JSON.stringify(img) };
  });
}

/**
 * Make sealed-but-unsent U ops group-whole once (T13233): ops sealed from
 * pre-T13222 captures carry part of a merge group. Only `state = 'sealed'`
 * transactions are rewritten (in place, `_sync_op.body`): segmented ops have
 * left the device and inherited ones belong to another replica. A missing
 * member's value at the op is the before-image of the row's next sealed U
 * that carries it, or of its next D (which omits NULL columns, so an absent
 * member was NULL), else the live row's; a row that no longer exists held
 * NULL. Runs once per store ({@link LEGACY_GROUPS_KEY}), set only when every
 * op came out whole.
 *
 * Per-field HLCs: the completed members travel at the op's HLC, while the
 * origin's row meta keeps their older field HLC. Group LWW decides on the
 * group's newest HLC, so merges agree; only a per-field HLC comparison (the
 * repair diff) can see the difference.
 *
 * @returns The transactions still carrying a partial group (a secret member
 *   this pass cannot fill), empty once every op is whole.
 */
function completeLegacySealedGroups(ctx: TableContext, atIso: string): ReadonlySet<string> {
  const db = ctx.db;
  const partial = new Set<string>();
  if (db.prepare('SELECT 1 FROM _sync_meta WHERE key = ?').get(LEGACY_GROUPS_KEY)) return partial;
  const rows = db
    .prepare(
      "SELECT o.txn, o.idx, o.body FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn WHERE t.state = 'sealed' ORDER BY t.local_seq, o.idx",
    )
    .all() as Array<{ txn: string; idx: number; body: string }>;
  const ops = rows.map((r) => ({ ...r, op: JSON.parse(r.body) as SealedOp }));
  let fixed = 0;
  ops.forEach((r, i) => {
    if (r.op.o !== 'U' || !r.op.a) return;
    if (mergeGroupsOf(r.op.t, Object.keys(r.op.a)).length === 0) return;
    const def = ctx.def(r.op.t);
    const missing = missingGroupMembers(def, r.op.a);
    if (missing.length === 0) return;
    const a: Record<string, WireValue> = { ...r.op.a };
    const b: Record<string, WireValue> = { ...(r.op.b ?? {}) };
    for (const m of missing) {
      // The row's next sealed op that tells: a U carrying the member in `b`,
      // or a D, whose before-image omits NULL columns (T13235).
      const next = ops
        .slice(i + 1)
        .find(
          (x) =>
            x.op.t === r.op.t &&
            x.op.u === r.op.u &&
            (x.op.o === 'D' || (x.op.o === 'U' && x.op.b !== undefined && m in x.op.b)),
        );
      let v: WireValue | undefined;
      if (next) {
        v = next.op.b?.[m] ?? null;
      } else {
        const row = ctx
          .stmt(`SELECT ${enc(q(m))} AS v FROM main.${q(r.op.t)} WHERE ${q(UID_COLUMN)} = ?`)
          .get(r.op.u) as { v: unknown } | undefined;
        // A row that no longer exists held NULL.
        v = typeof row?.v === 'string' ? columnValue(ctx, def, m, row.v) : null;
      }
      if (v === undefined) {
        partial.add(r.txn); // a secret member: never sealed whole by this pass
        continue;
      }
      a[m] = v;
      b[m] = v;
    }
    const body = canonicalJson({ ...r.op, a, b });
    db.prepare('UPDATE _sync_op SET body = ? WHERE txn = ? AND idx = ?').run(body, r.txn, r.idx);
    r.op = { ...r.op, a, b };
    fixed += 1;
  });
  // Marked done only when every op is whole: an op left partial is retried
  // on the next seal, never pushed as if the pass had covered it.
  if (partial.size === 0) setSealMeta(db, LEGACY_GROUPS_KEY, String(fixed), atIso);
  return partial;
}

/**
 * Make sealed-but-unsent ops group-whole before they are packed (T13287):
 * the one-time T13233 pass otherwise runs only at the next seal, so a
 * segment built first would carry a pre-T13222 partial op off the device.
 * A no-op once {@link LEGACY_GROUPS_KEY} is set. Runs in the caller's
 * transaction (the segment's `BEGIN IMMEDIATE`).
 *
 * @param db - The store, inside a transaction.
 * @param scope - The store's scope.
 * @param atIso - When the pass ran (the marker's `updated_at`).
 * @returns The sealed transactions still carrying a partial group, which
 *   must not be packed; empty once every op is whole.
 */
export function completeLegacyGroupsBeforePack(
  db: DatabaseSync,
  scope: TableScope,
  atIso: string,
): ReadonlySet<string> {
  if (!db.isTransaction) {
    // @sync-invariant none:local-only programming-error guard: the pass must share the pack's transaction
    throw new Error('completeLegacyGroupsBeforePack must run inside a transaction');
  }
  return completeLegacySealedGroups(new TableContext(db, scope), atIso);
}

/**
 * The pinned HLCs of a copy-reconcile capture (§1.5 N7 rule 3, T13335),
 * kept to the fields the op carries: an insert's every field, an update's
 * changed ones. Null when the capture carries no pin.
 */
function capturePin(
  raw: string | null | undefined,
  op: { readonly o: string; readonly a?: Readonly<Record<string, unknown>> },
): { h?: string; fh?: Record<string, string> } | null {
  if (raw === null || raw === undefined) return null;
  const pin = JSON.parse(raw) as { h?: string; fh?: Record<string, string> };
  const fields = op.o === 'I' || op.o === 'U' ? Object.keys(op.a ?? {}) : [];
  const fh: Record<string, string> = {};
  for (const col of fields) {
    const at = pin.fh?.[col];
    if (at !== undefined) fh[col] = at;
  }
  return {
    ...(pin.h !== undefined ? { h: pin.h } : {}),
    ...(Object.keys(fh).length > 0 ? { fh } : {}),
  };
}

/**
 * Drop what the journal still holds of the {@link DEVICE_ONLY_TABLES} (T16694):
 * captures and ops an earlier release wrote. They are never sealed, packed or
 * set aside. A transaction already packed is left as it is: it was sent, or the
 * push stops before its segment. The other ops of such a transaction move up, their row undo with
 * them, since both are read by position. A transaction that held nothing else
 * goes: the server takes no transaction without an op, and a
 * receiver allows a gap in the numbers. Reads by index when there is nothing.
 *
 * @param db - The store, inside the caller's transaction.
 * @param scope - Its scope.
 * @returns Per table, how many rows a dropped insert or update was of. The rows themselves stay.
 */
export function dropDeviceOnlyChanges(
  db: DatabaseSync,
  scope: TableScope,
): Array<{ table: string; rows: number }> {
  const gone: Array<{ txn: string; idx: number }> = [];
  const kept: Array<{ table: string; rows: number }> = [];
  for (const table of DEVICE_ONLY_TABLES[scope]) {
    db.prepare('DELETE FROM _sync_capture WHERE tbl = ?').run(table);
    const ops = db
      .prepare(
        "SELECT o.txn, o.idx, o.uid, o.o FROM _sync_op o JOIN _sync_txn t ON t.txn = o.txn WHERE o.tbl = ? AND t.state = 'sealed'",
      )
      .all(table);
    gone.push(...ops.map((r) => ({ txn: String(r.txn), idx: Number(r.idx) })));
    const rows = new Set(ops.filter((r) => r.o !== 'D').map((r) => r.uid)).size;
    if (rows > 0) kept.push({ table, rows });
  }
  dropSealedOps(db, gone);
  return kept;
}

/**
 * Take ops out of sealed transactions that are in no package yet. The ops after
 * one move up, their row undo with them, since both are read by position. A
 * transaction that is left empty goes: the server takes none without an op, and
 * a receiver allows a gap in the numbers.
 *
 * @param db - The store, inside the caller's transaction.
 * @param ops - The transactions and positions.
 */
export function dropSealedOps(
  db: DatabaseSync,
  ops: ReadonlyArray<{ readonly txn: string; readonly idx: number }>,
): void {
  if (ops.length === 0) return;
  // From the last op to the first, so that the positions still to come hold.
  const gone = [...ops].sort((x, y) => y.idx - x.idx);
  const byPosition = [
    {
      drop: db.prepare('DELETE FROM _sync_op WHERE txn = ? AND idx = ?'),
      // By way of negative numbers: (txn, idx) is the key and stays unique.
      lift: db.prepare('UPDATE _sync_op SET idx = -idx WHERE txn = ? AND idx > ?'),
      settle: db.prepare('UPDATE _sync_op SET idx = -idx - 1 WHERE txn = ? AND idx < 0'),
    },
    ...(hasTable(db, '_sync_row_undo')
      ? [
          {
            drop: db.prepare('DELETE FROM _sync_row_undo WHERE txn = ? AND idx = ?'),
            lift: db.prepare('UPDATE _sync_row_undo SET idx = -idx WHERE txn = ? AND idx > ?'),
            settle: db.prepare(
              'UPDATE _sync_row_undo SET idx = -idx - 1 WHERE txn = ? AND idx < 0',
            ),
          },
        ]
      : []),
  ];
  for (const { txn, idx } of gone) {
    for (const { drop, lift, settle } of byPosition) {
      drop.run(txn, idx);
      lift.run(txn, idx);
      settle.run(txn);
    }
  }
  const recount = db.prepare(
    'UPDATE _sync_txn SET op_count = (SELECT count(*) FROM _sync_op o WHERE o.txn = _sync_txn.txn) WHERE txn = ?',
  );
  const dropEmpty = db.prepare(
    "DELETE FROM _sync_txn WHERE txn = ? AND op_count = 0 AND kind <> 'retire'",
  );
  for (const txn of new Set(gone.map((r) => r.txn))) {
    recount.run(txn);
    dropEmpty.run(txn);
  }
}

function sealInTransaction(
  db: DatabaseSync,
  opts: SealOptions & { readonly replica: string },
  budget: number,
  now: () => number,
): SealReport {
  dropDeviceOnlyChanges(db, opts.scope);
  const ctx = new TableContext(db, opts.scope);
  const maxMs = opts.maxMs ?? 200;
  const replica = opts.replica;
  // §1.3: a capture stamped while this clock ran ahead seals no later than
  // the server's date plus MAX_DRIFT, once a recent server date is known.
  const ceiling = sealWallCeiling(db, now());
  const wall = (ms: number): number => (ceiling === null ? ms : Math.min(ms, ceiling));

  // 1. Read a batch. A frame cut by the budget is completed only when it is
  //    the batch's first group (it must seal whole); otherwise it is left for
  //    the next batch, so the extension stays bounded (T13032).
  const imageChars = opts.imageChars ?? BATCH_IMAGE_CHARS;
  let batch: CaptureRow[] = [];
  let chars = 0;
  for (const row of db
    .prepare(`SELECT ${CAPTURE_COLS} FROM _sync_capture WHERE state = 'live' ORDER BY seq LIMIT ?`)
    .iterate(budget)) {
    const c = row as unknown as CaptureRow;
    batch.push(c);
    chars += c.img.length;
    if (chars >= imageChars) break;
  }
  const cut = batch.length === budget || chars >= imageChars;
  // T13233: ops sealed from pre-T13222 captures become group-whole, once.
  completeLegacySealedGroups(ctx, new Date(now()).toISOString());
  if (batch.length === 0) return emptyReport(null);
  const lastFrame = batch[batch.length - 1]?.frame ?? null;
  if (lastFrame !== null && cut) {
    if (batch[0]?.frame === lastFrame) {
      const maxSeq = batch[batch.length - 1]?.seq ?? 0;
      batch.push(
        ...(db
          .prepare(
            `SELECT ${CAPTURE_COLS} FROM _sync_capture WHERE state = 'live' AND frame = ? AND seq > ? ORDER BY seq`,
          )
          .all(lastFrame, maxSeq) as unknown as CaptureRow[]),
      );
    } else {
      batch = batch.filter((c) => c.frame !== lastFrame);
    }
  }
  batch = completeLegacyCaptureGroups(ctx, batch);
  // Re-keys past the batch count too, so an op's bfp never depends on where the
  // batch was cut (T15548). They are few, and their images hold only identity.
  const rekeys = cut
    ? (db
        .prepare(
          `SELECT ${CAPTURE_COLS} FROM _sync_capture WHERE state = 'live' AND op = 'K' AND seq > ? ORDER BY seq`,
        )
        .all(batch[batch.length - 1]?.seq ?? 0) as unknown as CaptureRow[])
    : [];
  const births = batchBirths([...batch, ...rekeys]);
  const started = performance.now();

  // 2. Group: a validated frame is one transaction; anything else a singleton.
  const frames = new Map<string, { kind: string; actor: string | null }>();
  for (const f of db.prepare('SELECT frame, kind, actor FROM _sync_frame').all() as Array<{
    frame: string;
    kind: string;
    actor: string | null;
  }>) {
    frames.set(f.frame, { kind: f.kind, actor: f.actor });
  }
  const groups: Group[] = [];
  const byFrame = new Map<string, Group>();
  for (const c of batch) {
    const f = c.frame !== null ? frames.get(c.frame) : undefined;
    if (c.frame !== null && f) {
      let g = byFrame.get(c.frame);
      if (!g) {
        g = { frame: c.frame, kind: f.kind, actor: f.actor, captures: [] };
        byFrame.set(c.frame, g);
        groups.push(g);
      }
      g.captures.push(c);
    } else {
      groups.push({ frame: null, kind: 'write', actor: null, captures: [c] });
    }
  }

  // 3–5. Seal each group, in order.
  const meta = {
    get: db.prepare(
      'SELECT hlc, fhlc, version, deleted, key_json, chash, bfp FROM _sync_row_meta WHERE tbl = ? AND uid = ?',
    ),
    remove: db.prepare('DELETE FROM _sync_row_meta WHERE tbl = ? AND uid = ?'),
    // A re-key moves the row's meta and keeps hlc, fhlc, version and chash
    // (§2.5 step 5, T13031); only the key and birth_fp follow the new uid.
    move: db.prepare(
      `UPDATE _sync_row_meta SET uid = ?, key_json = coalesce(?, key_json), bfp = coalesce(?, bfp)
       WHERE tbl = ? AND uid = ?`,
    ),
    flags: db.prepare('SELECT sent, deleted FROM _sync_row_meta WHERE tbl = ? AND uid = ?'),
  };
  const insTxn = db.prepare(
    `INSERT INTO _sync_txn (txn, local_seq, replica, hlc, scope, via, kind, actor, frame, unframed, partial, op_count, sealed_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insOp = db.prepare(
    'INSERT INTO _sync_op (txn, idx, tbl, uid, o, hlc, body) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  // Minted rows this replica sealed an insert of: the settle path's origin
  // test outlives the ops (T13399).
  const insAuthored = hasTable(db, '_sync_authored')
    ? db.prepare(
        `INSERT INTO _sync_authored (tbl, uid, bfp, replica) VALUES (?, ?, ?, ?)
         ON CONFLICT (tbl, uid, bfp) DO NOTHING`,
      )
    : null;
  // The counter only rises: a txn id is never reused after old rows are
  // collected (T13033).
  const stored = db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(SEAL_COUNTER_KEY) as
    | { value: string }
    | undefined;
  const maxRow = (
    db.prepare('SELECT coalesce(max(local_seq), 0) AS n FROM _sync_txn').get() as { n: number }
  ).n;
  let localSeq = Math.max(Number(stored?.value ?? 0) || 0, maxRow);
  const firstSeq = localSeq;

  let txns = 0;
  let ops = 0;
  let unframed = 0;
  const consumed = new Set<number>();
  const pending: Array<{ firstSeq: number; reason: string }> = [];
  const touched = new Map<string, { tbl: string; uid: string; rk: string }>();
  const ledgerDelta = new Map<string, number>();
  const leaveTable = hasTable(db, '_sync_field_leave');
  // §3.5 Rule 2 (T13193): while undo is on, each sealed op snapshots its
  // row's prior merge state, so a rebase rewind restores HLCs with values.
  const rowUndo = hasTable(db, '_sync_row_undo') && undoEnabled(db);

  const metaFacts: MetaFacts = {
    // An announced re-key's old uid came from the stream (T13399).
    sent: (t, u) =>
      (meta.flags.get(t, u) as { sent: number } | undefined)?.sent === 1 ||
      isAnnouncedOldUid(db, t, u),
    live: (t, u) => (meta.flags.get(t, u) as { deleted: number } | undefined)?.deleted === 0,
    known: (t, u) => meta.flags.get(t, u) !== undefined,
  };
  const quarantine = db.prepare(
    `INSERT INTO _sync_quarantine
       (seq, tbl, op, rk, uid, img, at_ms, frame, reason, quarantined_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (seq) DO NOTHING`,
  );
  const dead = new Set<number>();
  // Captures pointed at a cleared row's uid in this pass (T13041).
  const pointedAt = new Map<number, string>();
  let dropped = 0;
  const quarantined: Array<{ seq: number; tbl: string; reason: string }> = [];
  // T13534: rows held because their secret could not be sealed, by uid. A later
  // group touching or referencing one waits behind it (§2.9 order for related
  // rows); every unrelated group still seals, so one held credential never
  // stalls the outbox.
  // A dropped re-key of a held row (its I never sealed, so netting drops the K
  // and leaves the old uid only in `renames`) is related too: both ends count,
  // or the re-keyed row's later change would seal ahead of its insert (T13601).
  const heldUids = new Set<string>();
  const holds = (n: NetResult): boolean =>
    heldUids.size > 0 &&
    (n.renames.some((r) => heldUids.has(r.from) || heldUids.has(r.to)) ||
      n.ops.some(
        (op) =>
          (op.u !== null && heldUids.has(op.u)) ||
          [...Object.values(op.a ?? {}), ...Object.values(op.k ?? {})].some(
            (v) => typeof v === 'string' && heldUids.has(v),
          ),
      ));
  const hold = (n: NetResult): void => {
    for (const op of n.ops) if (op.u !== null) heldUids.add(op.u);
    for (const r of n.renames) {
      heldUids.add(r.from);
      heldUids.add(r.to);
    }
  };

  for (const [gi, g] of groups.entries()) {
    // Bound the time this transaction holds the write lock (T13032).
    if (txns > 0 && performance.now() - started > maxMs) break;
    // T13041: a clear whose row is deleted or refilled later is consumed, and
    // what follows it on the row is pointed at the cleared uid.
    for (const c of g.captures) {
      if (dead.has(c.seq)) continue;
      const cleared = resolveClear(ctx, c);
      if (cleared === null) continue;
      for (const seq of cleared.seqs) pointedAt.set(seq, cleared.uid);
      dead.add(c.seq);
      consumed.add(c.seq);
    }
    let captures = g.captures
      .filter((c) => !dead.has(c.seq))
      .map((c) => (pointedAt.has(c.seq) ? { ...c, uid: pointedAt.get(c.seq) ?? null } : c));
    if (captures.length === 0) continue;
    const head = captures[0]?.seq ?? 0;
    if (g.frame !== null && g.kind === 'rebase') {
      // A rebase frame replays rewound local ops (§3.5); it seals with S5's
      // scoped rebase (T13037).
      pending.push({ firstSeq: head, reason: 'rebase frames wait for the S5 scoped rebase' });
      break;
    }
    if (g.frame !== null && g.kind === 'apply') {
      // §3.3 (T12757): subtract what the apply wrote; only residual fields
      // seal, as local writes. A removed capture is consumed: the applied row
      // exists, so the ledger counts it and its chash is refreshed.
      const sub = subtractApplyIntents(captures, loadFrameIntents(db, g.frame), (c) =>
        intentUid(ctx, c),
      );
      for (const c of sub.removed) {
        consumed.add(c.seq);
        const uid = intentUid(ctx, c);
        if (c.op === 'I') ledgerDelta.set(c.tbl, (ledgerDelta.get(c.tbl) ?? 0) + 1);
        if (c.op === 'D') ledgerDelta.set(c.tbl, (ledgerDelta.get(c.tbl) ?? 0) - 1);
        if (uid !== null && (c.op === 'I' || c.op === 'U')) {
          touched.set(rowKey(c.tbl, uid), { tbl: c.tbl, uid, rk: c.rk });
        }
      }
      captures = sub.residual;
      if (captures.length === 0) continue;
    }
    const capOf = new Map(captures.map((c) => [c.seq, c] as const));
    let drafts: DraftOp[] = [];
    let partial = false;
    for (const c of captures) {
      try {
        drafts.push(buildDraft(ctx, c, births, g.kind === 'repair' || g.kind === 'rebind'));
      } catch (err) {
        if (!(err instanceof SealInputError)) throw err;
        // T13036: an unreadable capture never stalls the outbox. It moves to
        // _sync_quarantine, which marks its table suspect for S3d's repair
        // diff, and the rest of the group seals.
        quarantine.run(
          c.seq,
          c.tbl,
          c.op,
          c.rk,
          c.uid,
          c.img,
          c.at_ms,
          c.frame,
          err.message,
          now(),
        );
        markSuspect(db, opts.scope, [c.tbl]);
        quarantined.push({ seq: c.seq, tbl: c.tbl, reason: err.message });
        consumed.add(c.seq);
        partial = true;
      }
    }
    // T13036: a row that never had a uid and is gone again is a dead
    // incarnation no replica ever knew (§2.4: an I and a later D of a uid
    // that never left the device drop both). Its captures, up to its delete,
    // are dropped wherever they sit, so it cannot hold the outbox forever.
    for (const d of drafts) {
      if (d.u !== null || d.o === 'K' || dead.has(d.seq)) continue;
      for (const seq of deadIncarnation(ctx, metaFacts, d) ?? []) {
        if (dead.has(seq)) continue;
        dead.add(seq);
        consumed.add(seq);
        dropped += 1;
      }
    }
    drafts = drafts.filter((d) => !dead.has(d.seq));
    const netted = netTransaction(drafts, metaFacts, {
      keyColumns: (t) => ctx.keyColumns(t),
      columns: (t) => ctx.def(t).columns,
    });
    const wait = netted.ops.map((op) => unsealable(ctx, op)).find((r) => r !== null) ?? null;
    if (wait !== null) {
      // §2.9: stop here. Nothing after a waiting group seals before it.
      pending.push({ firstSeq: head, reason: wait });
      break;
    }
    if (holds(netted)) {
      pending.push({ firstSeq: head, reason: 'waits behind a held credential row it touches' });
      hold(netted);
      continue;
    }
    const withSecrets = sealSecretOps(ctx, netted.ops, opts.secrets);
    if (typeof withSecrets === 'string') {
      // T13534: held, but never a head-of-line stall; retried on the next pass.
      pending.push({ firstSeq: head, reason: withSecrets });
      hold(netted);
      continue;
    }
    // Dropped re-keys (no sealed op carried the old uid): the meta follows the row.
    for (const r of netted.renames) {
      meta.remove.run(r.t, r.to);
      meta.move.run(r.to, null, null, r.t, r.from);
    }
    // §3.3 G (T12779): the stream never learns a dropped re-key's old uid, so
    // every reference to it that is still pending moves to the new uid: the
    // other ops of this transaction, the captures still waiting (in this
    // batch and in the store), and sealed ops not yet in a segment.
    let txnOps = withSecrets;
    if (netted.renames.length > 0) {
      const renamed = new Map(netted.renames.map((r) => [r.from, r.to] as const));
      const swap = <V>(vals: Record<string, V>): Record<string, V> => {
        const out: Record<string, V> = {};
        for (const [col, v] of Object.entries(vals)) {
          const to = typeof v === 'string' ? renamed.get(v) : undefined;
          out[col] = to !== undefined ? (to as V) : v;
        }
        return out;
      };
      txnOps = txnOps.map((op) => ({
        ...op,
        ...(op.a !== undefined ? { a: swap(op.a) } : {}),
        ...(op.b !== undefined ? { b: swap(op.b) } : {}),
        ...(op.k !== undefined ? { k: swap(op.k) } : {}),
      }));
      for (const r of netted.renames) {
        const remap = { table: r.t, oldUid: r.from, newUid: r.to, newBfp: null };
        remapPending(db, remap);
        for (const later of groups.slice(gi + 1)) {
          later.captures.forEach((c, i) => {
            later.captures[i] = remapCapture(c, remap);
          });
        }
      }
    }
    for (const c of captures) consumed.add(c.seq);
    if (txnOps.length === 0) continue; // everything netted away

    localSeq += 1;
    const txn = `${replica}:${localSeq}`;
    // An op's time and local key are its LAST capture's (T13037).
    const at = (op: { seq: number; last: number }) => capOf.get(op.last) ?? capOf.get(op.seq);
    const sealedOps: Array<SealedOp & { readonly seq: number; readonly last: number }> = txnOps.map(
      (op) => {
        const { seq, last, ...rest } = op;
        // §1.5 N7 rule 3 (T13335) and a repair of a write nobody dated
        // (T16418): pinned HLCs are published unchanged; this breaks
        // per-replica HLC order on purpose.
        const pin =
          g.kind === 'rebind' || g.kind === 'repair' ? capturePin(at(op)?.pin_json, rest) : null;
        return {
          ...(rest as Omit<SealedOp, 'h'>),
          ...(pin?.fh ? { fh: pin.fh } : {}),
          seq,
          last,
          h: pin?.h ?? tickClock(db, replica, wall(at(op)?.at_ms ?? now())),
        };
      },
    );
    const txnHlc = sealedOps.reduce((m, o) => (o.h > m ? o.h : m), sealedOps[0]?.h ?? '');
    // A rebind frame is the reconcile's repair, under the new replica (§1.5 N7, T13278).
    const kind =
      g.frame !== null && g.kind === 'rebind'
        ? 'repair'
        : g.frame !== null && TXN_KINDS.has(g.kind)
          ? g.kind
          : 'write';
    insTxn.run(
      txn,
      localSeq,
      replica,
      txnHlc,
      opts.scope,
      g.frame === null
        ? 'foreign'
        : g.kind === 'repair'
          ? 'repair'
          : g.kind === 'rebind'
            ? 'rebind'
            : 'accessor',
      kind,
      g.actor,
      g.frame,
      g.frame === null ? 1 : 0,
      partial ? 1 : 0,
      sealedOps.length,
      now(),
    );
    sealedOps.forEach(({ seq, last, ...op }, i) => {
      const rk = at({ seq, last })?.rk ?? '';
      insOp.run(txn, i, op.t, op.u, op.o, op.h, canonicalJson(op));
      if (op.o === 'I' && op.bfp) insAuthored?.run(op.t, op.u, op.bfp, replica);
      const def = ctx.def(op.t);
      // An announcement K re-states a re-key already applied here from another
      // replica (T13399): it moves nothing, so it keeps no undo and leaves row
      // meta where the apply put it.
      if (
        op.o === 'K' &&
        typeof op.nu === 'string' &&
        op.obfp &&
        isAnnouncedRekey(db, op.t, op.u, op.obfp, op.nu)
      ) {
        return;
      }
      const prev = meta.get.get(op.t, op.u) as RowMetaRow | undefined;
      if (rowUndo)
        snapshotRowUndo(
          db,
          txn,
          i,
          op.t,
          op.u,
          op.o === 'D' ? deletedRowValues(db, def, op, last) : undefined,
        );
      const keyJson = op.k ? canonicalJson(op.k) : null;
      if (op.o === 'K' && op.nu !== undefined) {
        // A K that keeps its uid changes only birth_fp: its meta stays put.
        if (op.nu !== op.u) meta.remove.run(op.t, op.nu);
        if (prev) {
          meta.move.run(op.nu, keyJson, op.bfp ?? null, op.t, op.u);
        } else {
          upsertRowMeta(db, {
            tbl: op.t,
            uid: op.nu,
            hlc: op.h,
            fhlc: null,
            origin: replica,
            actor: g.actor,
            version: 1,
            deleted: false,
            keyJson,
            chash: null,
            bfp: op.bfp ?? null,
          });
        }
        touched.delete(rowKey(op.t, op.u));
        touched.set(rowKey(op.t, op.nu), { tbl: op.t, uid: op.nu, rk });
        return;
      }
      if (op.o === 'D' && def.appendOnly) {
        // §1.7 R5-5: append-only rows get no per-row tombstone; deleted vs
        // never seen is decided by the prune cutoff. The D op still travels.
        meta.remove.run(op.t, op.u);
        ledgerDelta.set(op.t, (ledgerDelta.get(op.t) ?? 0) - 1);
        touched.delete(rowKey(op.t, op.u));
        return;
      }
      const changed = op.o === 'U' ? Object.keys(op.a ?? {}) : [];
      const fhlc =
        op.o === 'U'
          ? nextFhlc(prev, def, changed, op.h, op.fh)
          : op.o === 'I' && op.fh
            ? compressFieldHlcs(def, op.fh, op.h)
            : null;
      upsertRowMeta(db, {
        tbl: op.t,
        uid: op.u,
        hlc: op.h,
        fhlc,
        origin: replica,
        actor: g.actor,
        version: (prev?.version ?? 0) + 1,
        deleted: op.o === 'D',
        keyJson,
        chash: op.o === 'D' ? (prev?.chash ?? null) : null,
        bfp: op.bfp ?? null,
      });
      // Explicit leaves of absorbing states, which the merge reads (T12344).
      if (leaveTable && op.o === 'U') {
        const leaves = localLeaves(op.t, op, actorOpOf(g.actor));
        recordFieldLeaves(db, op.t, op.u, leaves);
        // A local rank-max write joins the stored frontier (T13232).
        setFieldFrontiers(db, op.t, op.u, localFrontierUpdates(db, op.t, op.u, op, leaves));
      }
      if (leaveTable && op.o === 'D') clearFieldLeaves(db, op.t, op.u);
      if (op.o === 'I') ledgerDelta.set(op.t, (ledgerDelta.get(op.t) ?? 0) + 1);
      if (op.o === 'D') ledgerDelta.set(op.t, (ledgerDelta.get(op.t) ?? 0) - 1);
      if (op.o === 'D') touched.delete(rowKey(op.t, op.u));
      else touched.set(rowKey(op.t, op.u), { tbl: op.t, uid: op.u, rk });
    });
    txns += 1;
    ops += sealedOps.length;
    if (g.frame === null) unframed += 1;
  }

  if (localSeq !== firstSeq) {
    setSealMeta(db, SEAL_COUNTER_KEY, String(localSeq), new Date(now()).toISOString());
  }

  // Consume the sealed captures (and frames nothing references any more).
  const del = db.prepare('DELETE FROM _sync_capture WHERE seq = ?');
  for (const seq of consumed) del.run(seq);
  db.exec(
    "DELETE FROM _sync_frame WHERE NOT EXISTS (SELECT 1 FROM _sync_capture c WHERE c.frame = _sync_frame.frame AND c.state = 'live')",
  );
  // A frame's apply intents go with it (§3.3, T12757).
  if (hasTable(db, '_sync_apply_intent')) {
    db.exec(
      'DELETE FROM _sync_apply_intent WHERE NOT EXISTS (SELECT 1 FROM _sync_frame f WHERE f.frame = _sync_apply_intent.frame)',
    );
  }

  // chash from the live row, once no live capture of that row remains.
  const stillLive = db.prepare(
    "SELECT 1 FROM _sync_capture WHERE tbl = ? AND rk = ? AND state = 'live' LIMIT 1",
  );
  const setChash = db.prepare('UPDATE _sync_row_meta SET chash = ? WHERE tbl = ? AND uid = ?');
  for (const { tbl, uid, rk } of touched.values()) {
    if (stillLive.get(tbl, rk)) continue;
    setChash.run(chashOf(ctx, ctx.def(tbl), uid), tbl, uid);
  }

  // Ledger: sealed live rows per table. First sight: count(*) minus the net
  // effect of captures still waiting to be sealed.
  const ledgerGet = db.prepare('SELECT live FROM _sync_ledger WHERE tbl = ?');
  const ledgerSet = db.prepare(
    'INSERT INTO _sync_ledger (tbl, live) VALUES (?, ?) ON CONFLICT (tbl) DO UPDATE SET live = excluded.live',
  );
  for (const [tbl, delta] of ledgerDelta) {
    const row = ledgerGet.get(tbl) as { live: number } | undefined;
    if (row) {
      ledgerSet.run(tbl, row.live + delta);
      continue;
    }
    const count = (db.prepare(`SELECT count(*) AS n FROM ${q(tbl)}`).get() as { n: number }).n;
    ledgerSet.run(tbl, count - waitingEffect(db, tbl, metaFacts));
  }

  return {
    txns,
    ops,
    captures: consumed.size,
    unframed,
    pending,
    dropped,
    quarantined,
    refused: null,
  };
}

/** `_sync_meta` key of the sync-set version the row-meta `chash` baseline matches (§2.3a rule 3). */
export const CHASH_BASELINE_KEY = 'sync.set_version';

/**
 * The sync set's version: a hash of every sync-set table's captured columns,
 * secret columns and references as this store's schema has them (§2.3a,
 * §2.9). A migration that changes what is captured changes it.
 *
 * @param db - The store.
 * @param scope - Its scope.
 */
export function syncSetVersion(db: DatabaseSync, scope: TableScope): string {
  const shape = syncSetTables(scope)
    .sort()
    .map((table) => {
      const def = hasTable(db, table) ? captureTableDef(db, scope, table) : undefined;
      if (!def) return [table, null];
      return [
        table,
        {
          columns: [...def.columns],
          secret: [...def.secret].sort(),
          refs: [...def.refs].map(([col, r]) => [col, r.table, r.key]).sort(),
        },
      ];
    });
  return createHash('sha256').update(canonicalJson(shape)).digest('hex').slice(0, 32);
}

/**
 * Which row-meta rows a migration pass may re-baseline: taken BEFORE the first
 * migration ({@link chashBaselineSnapshot}), under the old schema.
 */
export interface ChashSnapshot {
  /** The sync-set tables it covers: no other table is read or re-baselined. */
  readonly tables: readonly string[];
  /** `tbl \0 uid` of live rows whose `chash` equals their live hash. */
  readonly inBaseline: ReadonlySet<string>;
  /** Tables with a live row whose `chash` already differs (an uncaptured edit). */
  readonly divergent: ReadonlySet<string>;
  /** Tables already marked `suspect:` (their repair diff is pending). */
  readonly suspect: ReadonlySet<string>;
  /** `total_changes()` when the snapshot was taken. */
  readonly changes: number;
  /** The sync-set version at that time. */
  readonly version: string;
}

/** What {@link rebaselineChash} did. */
export interface ChashRebaseline {
  /** Row-meta rows whose `chash` moved to the live row's hash. */
  readonly rows: number;
  /** The sync-set version the baseline now matches. */
  readonly version: string;
}

const metaKey = (tbl: string, uid: string): string => `${tbl}\u0000${uid}`;

/** One table's live row-meta rows. */
function liveMeta(db: DatabaseSync, tbl: string): Array<{ uid: string; chash: string | null }> {
  return db
    .prepare('SELECT uid, chash FROM _sync_row_meta WHERE tbl = ? AND deleted = 0')
    .all(tbl) as Array<{ uid: string; chash: string | null }>;
}

function totalChanges(db: DatabaseSync): number {
  return (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
}

function suspectTables(db: DatabaseSync): Set<string> {
  return new Set(
    (
      db.prepare("SELECT key FROM _sync_meta WHERE key LIKE 'suspect:%'").all() as Array<{
        key: string;
      }>
    ).map((r) => r.key.slice('suspect:'.length)),
  );
}

/**
 * Before a migration pass: which live rows are in baseline (`chash` equals the
 * live hash under the current schema), and which tables already diverge. Only
 * in-baseline rows may be re-baselined afterwards; a divergence is an
 * uncaptured edit the repair diff (S3d) must still see (§2.3a rule 3,
 * NEW-8).
 *
 * A suspect table is not hashed: the re-baseline leaves it to its repair diff.
 *
 * @param db - The store, before the migration's statements.
 * @param scope - Its scope.
 * @param tables - The sync-set tables the migration can affect (default: all).
 */
export function chashBaselineSnapshot(
  db: DatabaseSync,
  scope: TableScope,
  tables: readonly string[] = syncSetTables(scope),
): ChashSnapshot {
  const version = syncSetVersion(db, scope);
  if (!hasTable(db, '_sync_row_meta') || !hasTable(db, '_sync_meta')) {
    return {
      tables,
      inBaseline: new Set(),
      divergent: new Set(),
      suspect: new Set(),
      changes: totalChanges(db),
      version,
    };
  }
  const ctx = new TableContext(db, scope);
  const suspect = suspectTables(db);
  const inBaseline = new Set<string>();
  const divergent = new Set<string>();
  // A row with a live capture differs because of a captured edit the sealer
  // will hash: neither in baseline nor an uncaptured divergence.
  const liveCapture = hasTable(db, '_sync_capture')
    ? db.prepare("SELECT 1 FROM _sync_capture WHERE state = 'live' AND tbl = ? AND uid = ? LIMIT 1")
    : null;
  for (const tbl of tables) {
    const def = suspect.has(tbl) ? null : ctx.tableDef(tbl);
    if (!def) continue;
    for (const m of liveMeta(db, tbl)) {
      if (liveCapture?.get(tbl, m.uid)) continue;
      if (chashOf(ctx, def, m.uid) === m.chash) inBaseline.add(metaKey(tbl, m.uid));
      else divergent.add(tbl);
    }
  }
  return { tables, inBaseline, divergent, suspect, changes: totalChanges(db), version };
}

/**
 * Re-baseline `_sync_row_meta.chash` after a migration, emitting nothing
 * (§2.3a rule 3; B, T12775). A migration's backfill is deterministic and
 * every replica runs it itself, so its changes must not travel; but the row
 * meta's content hash would otherwise make the repair diff read every migrated
 * row as an uncaptured edit.
 *
 * Only rows that were in baseline before the pass ({@link ChashSnapshot}) move
 * to the live hash. A row that already diverged keeps its `chash`, and its
 * table is marked `suspect:` so the repair diff still emits the edit. A table
 * already suspect, and a row with a live capture (the sealer will hash it),
 * are left alone. Live rows only: a tombstone keeps the hash it was deleted
 * with. When the migration changed no row and the sync-set version did not
 * move, nothing is re-hashed. Records {@link CHASH_BASELINE_KEY}.
 *
 * Runs in the caller's transaction when there is one: the migration bracket
 * calls it before its COMMIT, so a migration and its re-baseline commit or
 * roll back together. Otherwise it opens its own `BEGIN IMMEDIATE`.
 *
 * @param db - The store.
 * @param scope - Its scope.
 * @param snapshot - From {@link chashBaselineSnapshot}, before the migration's
 *   statements.
 */
export function rebaselineChash(
  db: DatabaseSync,
  scope: TableScope,
  snapshot: ChashSnapshot,
): ChashRebaseline {
  const version = syncSetVersion(db, scope);
  const changes = totalChanges(db);
  const unchanged = changes === snapshot.changes && version === snapshot.version;
  if (unchanged || !hasTable(db, '_sync_row_meta') || !hasTable(db, '_sync_meta')) {
    return { rows: 0, version };
  }
  // Inside the migration's own transaction (the bracket calls it before
  // COMMIT), so a migration and its re-baseline commit or roll back together.
  const inTxn = db.isTransaction;
  const run = <T>(fn: () => T): T => (inTxn ? fn() : withImmediateTransaction(db, fn));
  return run(() => {
    const ctx = new TableContext(db, scope);
    const skip = new Set([...snapshot.suspect, ...suspectTables(db)]);
    markSuspect(
      db,
      scope,
      [...snapshot.divergent].filter((t) => !skip.has(t)),
    );
    const liveCapture = hasTable(db, '_sync_capture')
      ? db.prepare(
          "SELECT 1 FROM _sync_capture WHERE state = 'live' AND tbl = ? AND uid = ? LIMIT 1",
        )
      : null;
    const setChash = db.prepare('UPDATE _sync_row_meta SET chash = ? WHERE tbl = ? AND uid = ?');
    let rows = 0;
    for (const tbl of snapshot.tables) {
      const def = skip.has(tbl) ? null : ctx.tableDef(tbl);
      if (!def) continue;
      for (const m of liveMeta(db, tbl)) {
        if (!snapshot.inBaseline.has(metaKey(tbl, m.uid))) continue;
        if (liveCapture?.get(tbl, m.uid)) continue;
        const next = chashOf(ctx, def, m.uid);
        if (next === m.chash) continue;
        setChash.run(next, tbl, m.uid);
        rows += 1;
      }
    }
    setSealMeta(db, CHASH_BASELINE_KEY, version, new Date().toISOString());
    return { rows, version };
  });
}
