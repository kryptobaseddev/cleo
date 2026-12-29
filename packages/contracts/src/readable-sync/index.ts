/**
 * `@cleocode/contracts/readable-sync`: what Cleo Nexus answers on the readable
 * sync path (cleo-nexus contract cloud-source-of-truth §6.6, version 3): the
 * handshake that moves a project, push, pull, files and number blocks.
 *
 * Zod schemas, inferred types and const data only (arch gate 10). The calls
 * live in `@cleocode/core` (`cloud/readable-sync.ts`).
 *
 * Not part of `./cloud`: cleo-nexus CI downloads the files of that folder by
 * name and compares every export with its own copy.
 *
 * Fields this version does not know are dropped from an answer, except in a
 * column's merge state: a part lost there would change a later merge, so such
 * an answer is refused.
 *
 * @module readable-sync
 * @task T15185
 */

import { z } from 'zod';
import { ReplicaId, Sha256Hex, StreamId } from '../cloud/ids.js';
import { LedgerValue, LedgerWireValue } from '../ledger/index.js';

/**
 * A stream of readable rows: a project's shared rows, one account's own rows, or
 * `personal:<projectId>:<userId>`, what one person keeps in one project.
 */
export const ReadableStreamId = z.union([
  StreamId,
  z.string().regex(/^personal:[0-9a-f-]{12,36}:[A-Za-z0-9_-]{8,64}$/),
]);
export type ReadableStreamId = z.infer<typeof ReadableStreamId>;

/** Which life of the server's database this is. It changes when the server is restored. */
export const SyncEpoch = z.string().uuid();
export type SyncEpoch = z.infer<typeof SyncEpoch>;

/** A position in a stream's log, or in what one store pushed. */
const Sequence = z.number().int().nonnegative();

/**
 * Which path is in charge of a stream, as the server has it. `old`: the encrypted
 * log. `push-stopped` and `stopped`: moved, and halted by an owner or the operator.
 */
export const CloudStreamState = z.enum(['old', 'closing', 'open', 'push-stopped', 'stopped']);
export type CloudStreamState = z.infer<typeof CloudStreamState>;

/** The largest sizes the server takes. */
export const READABLE_SYNC_LIMITS = {
  /** Transactions in one push. */
  pushTxns: 100,
  /** UTF-8 bytes of the signed texts of a push with more than one transaction. */
  pushBytes: 8 * 1024 * 1024,
  /** Rows of one pull. */
  pullRows: 1000,
  /** Rows and conflicts of one upload page. */
  pageItems: 5000,
  /** UTF-8 bytes of the canonical JSON of an upload page with more than one row or conflict. */
  pageBytes: 4 * 1024 * 1024,
  /** Files named in one call. */
  files: 100,
  /** Row checksums in one answer. */
  digests: 5000,
} as const;

// ---------- why a call was refused ----------

/**
 * Why the server refused a call as a whole. A refused change inside a push is
 * no error: it comes in {@link TxnOutcome}.
 */
export const SYNC_REFUSAL_REASONS = [
  // The store has to join again before anything else.
  'epoch-changed',
  'cursor-expired',
  'no-base',
  // Which path is in charge.
  'handshake-needed',
  'stream-closing',
  'stream-moved',
  'push-stopped',
  'stream-stopped',
  'sync-held',
  // The handshake.
  'handshake-running',
  'handshake-unavailable',
  'handshake-ended',
  'not-in-trial',
  'old-log-moved',
  'not-closing',
  'not-verified',
  'base-waiting',
  'project-not-moved',
  // An upload page.
  'page-number-used',
  'malformed',
  'text-not-storable',
  'wrong-hash',
  'clock-ahead',
  'unknown-table',
  'unknown-column',
  'secret',
  'wrong-stream',
  'key-taken',
  // This store or device.
  'replica-not-attached',
  'replica-on-another-device',
  'replica-retired',
  'bad-signature',
  'no-write-access',
  'project-role',
  'project-deleted',
  'plan-required',
  'plan-lapsed',
  'plan-limit',
  'team-computer-removed',
  'invalid',
  // The server cannot do it now.
  'numbers-waiting',
  'sync-catalog-missing',
  'job-login-missing',
  'upgrade-needed',
] as const;
export const SyncRefusalReason = z.enum(SYNC_REFUSAL_REASONS);
export type SyncRefusalReason = z.infer<typeof SyncRefusalReason>;

// ---------- rows ----------

/** What a column's next merge needs besides its value and clock. */
export const SyncFieldMergeState = z
  .object({
    leave: z.string().optional(),
    frontier: z
      .array(z.object({ value: LedgerWireValue, hlc: z.string() }).strict())
      .readonly()
      .optional(),
    derived: z.literal(true).optional(),
  })
  .strict();
export type SyncFieldMergeState = z.infer<typeof SyncFieldMergeState>;

/** A row in its newest state. Of a deleted row `data`, `fhlc` and `merge` are empty, and `hlc` is the tombstone. */
export const TravellingRow = z.object({
  tbl: z.string().min(1),
  uid: z.string().min(1),
  deleted: z.boolean(),
  /** Values by column. */
  data: z.record(z.string(), LedgerWireValue),
  /** The clock of every column of `data`. */
  fhlc: z.record(z.string(), z.string()),
  merge: z.record(z.string(), SyncFieldMergeState),
  hlc: z.string(),
  birthFp: z.string().nullable(),
  /** The uid the row was re-keyed to. */
  movedTo: z.string().nullable(),
});
export type TravellingRow = z.infer<typeof TravellingRow>;

/** Both sides of a conflict, by name of the column. */
export const TravellingConflictValues = z.object({
  columns: z.array(z.string()),
  incoming: z.record(z.string(), LedgerValue),
  present: z.record(z.string(), LedgerWireValue),
  rule: z.string().optional(),
  resolution: z.string().optional(),
  incomingHlc: z.string().optional(),
  presentHlc: z.string().optional(),
});
export type TravellingConflictValues = z.infer<typeof TravellingConflictValues>;

/** Up to where rows of an append-only table were pruned. */
export const PruneCutoff = z.object({ tbl: z.string().min(1), cutoffHlc: z.string() });
export type PruneCutoff = z.infer<typeof PruneCutoff>;

// ---------- the handshake ----------

/** One running handshake of one store. Every step after the trial names it. */
export const HandshakeBinding = z.object({
  epoch: SyncEpoch,
  replicaId: ReplicaId,
  handshakeId: z.string().uuid(),
});
export type HandshakeBinding = z.infer<typeof HandshakeBinding>;

/** `switched`, `reopened` and `expired` are over. */
export const HandshakeStatus = z.enum(['trial', 'closing', 'switched', 'reopened', 'expired']);
export type HandshakeStatus = z.infer<typeof HandshakeStatus>;

const RemainingMs = z.number();

/** A table (or the lists `cutoffs` and `conflicts`) that differs, and in what: `count`, `rows`, `merge`. */
export const TableDifference = z.object({
  stream: z.string(),
  table: z.string(),
  what: z.array(z.string()),
});
export type TableDifference = z.infer<typeof TableDifference>;

/** Files that rows of a table name and the server lacks: how many, and the first ones. */
export const MissingFiles = z.object({
  stream: z.string(),
  table: z.string(),
  count: Sequence,
  sha256: z.array(Sha256Hex),
});
export type MissingFiles = z.infer<typeof MissingFiles>;

/** What a comparison could not look at. */
const Unchecked = z.array(z.string());

/** The last comparison of one stream. */
export const StreamComparison = z.object({
  stream: z.string(),
  status: z.enum(['uploading', 'verifying', 'verified', 'mismatch']),
  /** Null when there is none, or one this version cannot read. */
  diff: z
    .object({
      unchecked: Unchecked,
      tables: z.array(TableDifference),
      files: z.array(MissingFiles),
      pages: z.object({ device: Sequence, cloud: Sequence }),
    })
    .nullable()
    .catch(null),
  atSeq: Sequence.nullable(),
  comparedAt: z.string(),
});
export type StreamComparison = z.infer<typeof StreamComparison>;

/** `GET …/handshake`: where the project stands, and what this store did. */
export const HandshakeLook = z.object({
  epoch: SyncEpoch,
  state: CloudStreamState,
  headSeq: Sequence,
  compared: z.array(StreamComparison),
  /** Where the old log ends, once it is closed. */
  closedAt: Sequence.nullable(),
  base: z.object({ id: z.string(), atSeq: Sequence, sha256: Sha256Hex }).nullable(),
  running: z
    .object({
      handshakeId: z.string().uuid(),
      replicaId: ReplicaId,
      status: HandshakeStatus,
      remainingMs: RemainingMs,
    })
    .nullable(),
  replica: z.object({ replicaId: ReplicaId, status: HandshakeStatus.nullable() }),
});
export type HandshakeLook = z.infer<typeof HandshakeLook>;

export const HandshakeTrial = z.object({
  epoch: SyncEpoch,
  handshakeId: z.string().uuid(),
  state: CloudStreamState,
  headSeq: Sequence,
  status: HandshakeStatus,
});
export type HandshakeTrial = z.infer<typeof HandshakeTrial>;

export const HandshakeClosed = z.object({
  epoch: SyncEpoch,
  state: z.literal('closing'),
  closedAt: Sequence,
});
export type HandshakeClosed = z.infer<typeof HandshakeClosed>;

/** After this many ms without a further step the handshake is over. */
export const HandshakeRenewed = z.object({
  epoch: SyncEpoch,
  state: CloudStreamState,
  remainingMs: RemainingMs,
});
export type HandshakeRenewed = z.infer<typeof HandshakeRenewed>;

/** What one upload page holds, at most {@link READABLE_SYNC_LIMITS.pageItems} rows and conflicts. */
export interface UploadPageItems {
  readonly rows: readonly TravellingRow[];
  readonly conflicts: readonly {
    readonly conflictId: string;
    readonly type: string;
    readonly tbl: string;
    readonly uid: string;
    readonly values: TravellingConflictValues;
    /** Settled on the device since an earlier page. */
    readonly resolved?: true;
  }[];
  readonly cutoffs: readonly PruneCutoff[];
  /** The highest number the store has seen, by table: also of rows that are gone. */
  readonly highest: Readonly<Record<string, number>>;
}

export const UploadedPage = HandshakeRenewed.extend({
  /** The same page was there already. */
  duplicate: z.boolean(),
});
export type UploadedPage = z.infer<typeof UploadedPage>;

/** A number of entries, and the checksum over all of them. */
export interface SyncListSum {
  readonly count: number;
  readonly rows: string;
}

/** What the device has, for the server to compare with. */
export interface SyncReport {
  /** How many pages it sent. */
  readonly pages: number;
  readonly streams: Readonly<
    Record<
      string,
      {
        /** `count` and `rows` without deleted rows, `merge` with them. */
        readonly tables: Readonly<Record<string, SyncListSum & { readonly merge?: string }>>;
        readonly cutoffs: SyncListSum;
        /** Only the open ones. */
        readonly conflicts: SyncListSum;
      }
    >
  >;
}

export const HandshakeVerified = HandshakeRenewed.extend({
  /** `incomplete`: nothing differs, but `unchecked` names what was not compared. */
  status: z.enum(['verified', 'mismatch', 'incomplete']),
  pages: Sequence,
  devicePages: Sequence,
  differences: z.array(TableDifference),
  missingFiles: z.array(MissingFiles),
  unchecked: Unchecked,
  /** Everything is equal at the closing point. A server without bases leaves it out. */
  proven: z.boolean().optional(),
  /**
   * Whether a switch at this closing point is allowed now. False with `proven`:
   * the server still stores the base, and a switch answers `base-waiting` until then.
   */
  maySwitch: z.boolean(),
});
export type HandshakeVerified = z.infer<typeof HandshakeVerified>;

/** The two checksums of single rows of a table, by uid in byte order. */
export const RowDigestPage = z.object({
  epoch: SyncEpoch,
  rows: z.array(
    z.object({ uid: z.string().min(1), deleted: z.boolean(), rows: Sha256Hex, merge: Sha256Hex }),
  ),
  more: z.boolean(),
});
export type RowDigestPage = z.infer<typeof RowDigestPage>;

export const MissingFilePage = z.object({
  epoch: SyncEpoch,
  count: Sequence,
  sha256: z.array(Sha256Hex),
  more: z.boolean(),
});
export type MissingFilePage = z.infer<typeof MissingFilePage>;

export const HandshakeSwitched = z.object({
  epoch: SyncEpoch,
  state: z.literal('open'),
  closedAt: Sequence,
});
export type HandshakeSwitched = z.infer<typeof HandshakeSwitched>;

export const HandshakeReopened = z.object({ epoch: SyncEpoch, state: z.literal('old') });
export type HandshakeReopened = z.infer<typeof HandshakeReopened>;

// ---------- files ----------

export interface OfferedFile {
  readonly sha256: string;
  readonly size: number;
}

/** What the server says of an offered file: there already, or where to send its bytes. */
export const FileUpload = z.discriminatedUnion('stored', [
  z.object({ sha256: Sha256Hex, stored: z.literal(true) }),
  z.object({
    sha256: Sha256Hex,
    stored: z.literal(false),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()),
    expiresAt: z.string(),
  }),
]);
export type FileUpload = z.infer<typeof FileUpload>;

export const FileUploads = z.object({ epoch: SyncEpoch, files: z.array(FileUpload) });
export type FileUploads = z.infer<typeof FileUploads>;

/** Whether the bytes arrived. `different`: others are there; offer the file again. */
export const FileArrivals = z.object({
  epoch: SyncEpoch,
  files: z.array(
    z.object({ sha256: Sha256Hex, status: z.enum(['stored', 'missing', 'different']) }),
  ),
});
export type FileArrivals = z.infer<typeof FileArrivals>;

export const FileLink = z.object({ url: z.string().min(1), expiresInSeconds: z.number() });
export type FileLink = z.infer<typeof FileLink>;

// ---------- push ----------

/** What became of one op. A reason is text: an old outcome may carry one this version does not know. */
export const OpOutcome = z.object({
  /** `kept`: the present value stayed, and a conflict names what did not win. */
  result: z.enum(['applied', 'unchanged', 'kept', 'refused']),
  reason: z.string().optional(),
  column: z.string().optional(),
  /** Values the server gave instead of the device's, such as a task id, by column. */
  assigned: z.record(z.string(), z.string()).optional(),
  /** Columns whose text the server changed because another row holds it. */
  renamed: z.array(z.string()).optional(),
});
export type OpOutcome = z.infer<typeof OpOutcome>;

/**
 * What the server decided on a transaction. `waiting` is a part before the last
 * one, `abandoned` a part whose group is gone: both settle nothing.
 */
export const TxnOutcome = z.object({
  status: z.enum(['applied', 'partial', 'refused', 'waiting', 'abandoned']),
  /** Why the whole transaction was refused before it was decided. */
  reason: z.string().optional(),
  ops: z.array(OpOutcome),
});
export type TxnOutcome = z.infer<typeof TxnOutcome>;

/** Why a push ended before its last transaction. Of the named one nothing is stored. */
export const PushStop = z.discriminatedUnion('status', [
  /** A transaction before this one is missing. */
  z.object({ replicaSeq: Sequence, status: z.literal('gap'), expected: Sequence }),
  /** Another text is stored under this number. */
  z.object({ replicaSeq: Sequence, status: z.literal('number-used') }),
  /** The server cannot read this format yet: send the same again later. */
  z.object({ replicaSeq: Sequence, status: z.literal('wait'), serverVersion: z.number() }),
  /** A clock is too far ahead: correct it and sign again. */
  z.object({ replicaSeq: Sequence, status: z.literal('sign-again'), serverTimeMs: z.number() }),
  /**
   * Not provably from this device (`not-canonical`, `bad-signature`), or it holds
   * what may not travel (`forbidden-table`, `forbidden-column`) or was removed for
   * good (`removed-content`). Text, so that a newer reason does not cost the
   * results before it. The same body is refused again: do not repeat it.
   */
  z.object({
    replicaSeq: Sequence,
    status: z.literal('rejected'),
    reason: z.string().min(1),
    table: z.string().optional(),
    uid: z.string().optional(),
    column: z.string().optional(),
  }),
]);
export type PushStop = z.infer<typeof PushStop>;

/** One pushed text. `replicaSeq` counts what this store pushed to this stream: 0, then without a gap. */
export interface PushTxn {
  readonly replicaSeq: number;
  /** The signed text, byte for byte the same on every try. */
  readonly body: string;
}

export const PushAnswer = z.object({
  epoch: SyncEpoch,
  headSeq: Sequence,
  results: z.array(
    z.object({
      replicaSeq: Sequence,
      /** Not for a part that settles nothing. */
      seq: Sequence.optional(),
      duplicate: z.boolean(),
      outcome: TxnOutcome,
    }),
  ),
  stopped: PushStop.nullable(),
});
export type PushAnswer = z.infer<typeof PushAnswer>;

// ---------- pull ----------

export const PulledRow = TravellingRow.extend({
  seq: Sequence,
  /** SHA-256 of the row's values, as in a comparison. */
  digest: Sha256Hex,
});
export type PulledRow = z.infer<typeof PulledRow>;

export const PulledConflict = z.object({
  conflictId: z.string().uuid(),
  type: z.string(),
  tbl: z.string(),
  uid: z.string(),
  values: TravellingConflictValues,
  openedSeq: Sequence,
  resolvedSeq: Sequence.nullable(),
});
export type PulledConflict = z.infer<typeof PulledConflict>;

/**
 * A text was removed for good, such as a password. The row comes as the server
 * now has it, with its old clocks. Undo data and kept transactions are the
 * device's to clean. The text itself is never named.
 */
export const RemovedContent = z.object({
  seq: Sequence,
  tbl: z.string().min(1),
  uid: z.string().min(1),
  /** The entry of the log that lost its content. Null when the text came with the first upload. */
  opSeq: Sequence.nullable(),
  /** The columns that held it. Empty when it stays in the row, in a column that says which row it is. */
  columns: z.array(z.string()),
});
export type RemovedContent = z.infer<typeof RemovedContent>;

/** How far this store's own pushes were taken, and what became of those it has not confirmed. */
export const ReplicaOutcomes = z.object({
  /** Null when the server has nothing from it. */
  lastSeq: Sequence.nullable(),
  outcomes: z.array(
    z.object({
      replicaSeq: Sequence,
      seq: Sequence.optional(),
      /** A restored store may have another text under this number: only the same one is settled. */
      bodyHash: Sha256Hex,
      outcome: TxnOutcome,
    }),
  ),
  moreOutcomes: z.boolean(),
});
export type ReplicaOutcomes = z.infer<typeof ReplicaOutcomes>;

export const PullPage = z.object({
  epoch: SyncEpoch,
  headSeq: Sequence,
  /** More rows or conflicts follow after `next`. */
  more: z.boolean(),
  next: z.string().min(1),
  replica: ReplicaOutcomes.nullable(),
  cutoffs: z.array(PruneCutoff),
  rows: z.array(PulledRow),
  conflicts: z.array(PulledConflict),
  /** Left out by a server that cannot report removals yet: that is not the same as none. */
  removed: z.array(RemovedContent).optional(),
});
export type PullPage = z.infer<typeof PullPage>;

/** The file a device starts from: every row and conflict of the stream up to one point, as a pull gives them. */
export const StreamBase = z.object({
  epoch: SyncEpoch,
  stream: ReadableStreamId,
  /** The form of the file. A reader refuses one it does not know. */
  format: z.literal(1),
  seq: Sequence,
  /** The cursor to pull from after it. */
  next: z.string().min(1),
  /** Of the gzip file as it is, like `bytes`. */
  sha256: Sha256Hex,
  bytes: Sequence,
  rows: Sequence,
  url: z.string().min(1),
  expiresInSeconds: z.number(),
});
export type StreamBase = z.infer<typeof StreamBase>;

// ---------- numbers ----------

/** Numbers lent to one store for good, the last one included. */
export const NumberBlock = z.object({
  first: z.number().int().positive(),
  last: z.number().int().positive(),
});
export type NumberBlock = z.infer<typeof NumberBlock>;

/** Without a block when none was asked for, or when the account may only read. */
export const NumberAnswer = NumberBlock.partial().extend({ epoch: SyncEpoch });
export type NumberAnswer = z.infer<typeof NumberAnswer>;

export const EpochAnswer = z.object({ epoch: SyncEpoch });
export type EpochAnswer = z.infer<typeof EpochAnswer>;
