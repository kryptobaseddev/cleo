/**
 * Cloud vault contracts: `cleo cloud push | pull | restore | verify | activity | lease`.
 *
 * The vault keeps encrypted snapshots of a project's (or this account's
 * global) CLEO state on Cleo Nexus, as checkpoints on the project's journal
 * stream (or the account's `home:` stream). The server stores ciphertext plus
 * a plaintext manifest of per-table row counts and keyed hashes, and refuses a
 * snapshot that does not descend from the stream head or whose counts do not
 * reconcile with the journal.
 *
 * Keys (owner decision 2026-10-01): adding a device needs only `cleo login`
 * and the one-time browser approval. The account master key is escrowed on
 * the server (stored encrypted under a server-held key, cleo-nexus T082) and
 * released only to an approved, active device, sealed to that device's X25519
 * key (`GET /v1/account/keys/escrow`). Snapshots are encrypted, but with keys
 * the server can recover: server-escrowed encryption, not zero-knowledge.
 *
 * The response schemas here parse what the API returns for the endpoints the
 * wire contract (`./cloud/api.ts`, mirrored from cleo-nexus) does not yet
 * carry; every object is loose so a newer server's extra fields survive.
 *
 * @task T12336
 * @task T12337
 * @task T12338
 * @epic T12322
 */

import { z } from 'zod';
import type { LedgerValue, LedgerWireValue } from './ledger/index.js';
import type { CloudSyncDisabled, CloudWarning } from './nexus-cloud.js';

const isoTime = z.iso.datetime({ offset: true });
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

// ---------- wire: reads the vault parses leniently ----------

/** `GET /v1/account/keys` (only the fields the vault reads). */
export const nexusUserKeysSchema = z.looseObject({
  keyVersion: z.number().int().positive(),
  masterKeyVerifier: z.string(),
});

/** `GET /v1/projects/:projectId/keys`: the caller's wrapped project keys, newest first. */
export const nexusProjectKeysSchema = z.looseObject({
  keys: z.array(
    z.looseObject({ wrappedProjectKey: z.string(), keyVersion: z.number().int().positive() }),
  ),
});

// ---------- wire: replica retirement refusals (cleo-nexus T123) ----------

/**
 * The `details.reason` values E31 (`POST …/replicas/:replicaId/retirements`) and the calls it guards answer with
 * (cleo-nexus #41, contract v2.28):
 * - `not-pinned-or-owner` (403): the caller is neither the replica's pinned device nor, on a project stream, an
 *   owner's device (on a home stream, any device of the account may retire).
 * - `retire-below-head` (409): `lastReplicaSeq` is under the replica's highest appended replicaSeq, or null while
 *   the replica has a segment.
 * - `retired` (409): the replica is already retired with another successor or `lastReplicaSeq` (the same pair
 *   again answers 200 with the stored record).
 * - `successor-other-user` (403): on a project stream, the successor is pinned to another user's device.
 * - `successor-taken` (409): another user's retirement already names that successor.
 * - `successor-retired` (409): the successor is itself retired (this also refuses a cycle).
 * - `replica-retired` (409, `E_CONFLICT`, with `lastReplicaSeq` and `successor`): a segment append past the
 *   retirement, or a lease request, for a retired replica.
 * The server's strings, not a cloud wire schema: kept here, beside the vault's other wire constants, so the
 * `@cleocode/contracts/cloud` mirror stays byte-for-byte the server's.
 */
export const NEXUS_REPLICA_RETIREMENT_REASONS = [
  'not-pinned-or-owner',
  'retire-below-head',
  'retired',
  'successor-other-user',
  'successor-taken',
  'successor-retired',
  'replica-retired',
] as const;

/** One E31 refusal reason ({@link NEXUS_REPLICA_RETIREMENT_REASONS}). */
export type NexusReplicaRetirementReason = (typeof NEXUS_REPLICA_RETIREMENT_REASONS)[number];

// ---------- wire: leases (cleo-nexus T083) ----------

/** The lease role of the vault's single writer. */
export const NEXUS_VAULT_LEASE_ROLE = 'writer';

/** A lease as `POST /v1/streams/:streamId/leases` answers it (parsed leniently). */
export const nexusLeaseSchema = z.looseObject({
  streamId: z.string(),
  role: z.string(),
  replicaId: uuid,
  expiresAt: isoTime,
  forkedFromReplicaId: uuid.nullable().optional(),
});

/** `POST /v1/streams/:streamId/leases`. */
export const nexusLeaseAcquireSchema = z.looseObject({ lease: nexusLeaseSchema });

/** `GET /v1/streams/:streamId`. */
export const nexusStreamHeadSchema = z.looseObject({
  streamId: z.string(),
  kind: z.string().optional(),
  headSeq: z.number().int().nonnegative(),
  headCheckpointId: z.string().nullable(),
  /**
   * The highest segment `schemaVersion` the stream holds (the server raises it on every append).
   * Absent from an older server.
   */
  maxSchemaVersion: z.number().int().nonnegative().optional(),
});

// ---------- wire: activity (E18 `GET /v1/account/activity`) ----------

/** One audit event of the caller's own activity. */
export const nexusActivityEventSchema = z.looseObject({
  id: z.union([z.string(), z.number()]),
  at: isoTime,
  actorUserId: z.string().nullable().optional(),
  actorDeviceId: z.string().nullable().optional(),
  requestId: z.string().nullable().optional(),
  action: z.string(),
  target: z.string().nullable().optional(),
  detail: z.unknown().optional(),
});

/** `GET /v1/account/activity`, one page. */
export const nexusActivityPageSchema = z.looseObject({
  events: z.array(nexusActivityEventSchema),
  nextBefore: z.union([z.string(), z.number()]).nullable().optional(),
});

/** Parsed activity event. */
export type NexusActivityEvent = z.infer<typeof nexusActivityEventSchema>;

// ---------- results ----------

/** Which store a vault command acts on: the current project, or this account's global store. */
export type CloudVaultScope = 'project' | 'global';

/** One table of a snapshot manifest. */
export interface CloudVaultTable {
  /** Manifest key (the table name). */
  table: string;
  /** Row count. */
  rows: number;
  /** Keyed hash of the rows (hex). */
  hash: string;
}

/** A per-table comparison line. */
export interface CloudVaultTableDiff {
  table: string;
  /** Rows on this machine, or `null` when the table is absent here. */
  localRows: number | null;
  /** Rows in the compared snapshot, or `null` when absent there. */
  cloudRows: number | null;
  /** Rows and hash both equal. */
  match: boolean;
}

/** One snapshot (checkpoint) in a stream's lineage. */
export interface CloudVaultSnapshot {
  checkpointId: string;
  parentCheckpointId: string | null;
  deviceId: string;
  /** The device's name, when the account's device list has it. */
  deviceName: string | null;
  replicaId: string;
  coversSeq: number;
  createdAt: string | null;
  sizeBytes: number;
  /** Total rows over the manifest. */
  rows: number;
  /** Devices that endorsed (co-signed) it. */
  endorsedBy: string[];
}

/** A live lease on the stream. */
export interface CloudVaultLease {
  role: string;
  replicaId: string;
  deviceId: string | null;
  deviceName: string | null;
  expiresAt: string;
  /** Set when the lease was taken by force: a labelled fork. */
  forkedFromReplicaId: string | null;
  /** When the current holder took it, when the server says. */
  acquiredAt?: string | null;
  /** This machine holds it. */
  mine: boolean;
}

/** `cleo cloud push`. */
export interface CloudPushResult {
  apiUrl: string;
  scope: CloudVaultScope;
  streamId: string;
  /** `pushed`: a new snapshot; `up-to-date`: nothing changed since the head snapshot. */
  status: 'pushed' | 'up-to-date';
  snapshot: CloudVaultSnapshot | null;
  /** The snapshot this one descends from. */
  parentCheckpointId: string | null;
  /** The delta segment appended so the counts reconcile, if one was needed. */
  deltaSegmentSeq: number | null;
  /** The lease this push holds. */
  lease: CloudVaultLease | null;
  /**
   * A labelled fork: pushed with `--force` over a head this store had not synced, or after
   * taking another device's live lease. The label is on the snapshot itself (T13007).
   */
  forked: boolean;
  warnings: CloudWarning[];
}

/** `cleo sync enable push`: the stream's genesis cut and its genesis checkpoint (T12343 S4-1b). */
export interface CloudSyncPushEnableResult {
  apiUrl: string;
  scope: CloudVaultScope;
  streamId: string;
  /**
   * `enabled`: the cut was recorded and its genesis checkpoint stored; `resumed`: a cut recorded
   * by an earlier run whose checkpoint push failed was pushed now; `already`: push was already on;
   * `joined`: this store holds the stream's journal checkpoint another device cut, and now pushes its
   * own writes and pulls the stream's after it, with no genesis of its own (T13312). A store that
   * never synced with the stream joins too, keeping its own rows (see `merged`, T13466).
   * `kept-off`: an automatic enable (login, cloud restore) left a store the operator turned off
   * with `cleo sync disable` off and warned `W_SYNC_DISABLED_KEPT` (T14911), or a project on hold in
   * Cleo Nexus, or without an answer about it, off and warned `W_SYNC_HELD` (T16381). An enable by
   * hand is also kept off when it would have to send a snapshot of a project on hold (T16382).
   */
  status: 'enabled' | 'resumed' | 'already' | 'joined' | 'kept-off';
  /**
   * A merge join (T13466): stream rows adopted here, this store's own rows emitted as its first
   * transactions, and stream rows not placed (an unresolved reference). `overwritten` lists fields of
   * this store's own rows whose older value took the stream's newer one (T13503); `safetyBackup` is
   * the bundle of the store as it was before the merge. Null when the reconcile is still due
   * (`cleo cloud sync` finishes it); absent on any other status.
   */
  merged?: {
    adopted: number;
    emitted: number;
    unresolved: number;
    overwritten: Array<{ table: string; uid: string; column: string }>;
    /**
     * Fields of the stream's rows that took this store's newer value on every replica (T13507);
     * column `*` is a whole row this store's newer edit restored over a stream delete (T13508).
     */
    replaced: Array<{ table: string; uid: string; column: string }>;
    /** This store's own rows a newer stream delete removed; the safety bundle holds them (T13508). */
    deleted: Array<{ table: string; uid: string }>;
    safetyBackup: string;
  } | null;
  /** The genesis cut: the highest capture seq the checkpoint carries. */
  cut: number;
  /** Transactions sealed before the cut, folded into the checkpoint, and rows given genesis row meta. */
  sealed: number;
  folded: number;
  baselined: Record<string, number>;
  /** The genesis checkpoint (null when `already`). */
  snapshot: CloudVaultSnapshot | null;
  /** The delta segment appended so the counts reconcile with the parent, if one was needed. */
  deltaSegmentSeq: number | null;
  /** The replicaSeq this replica's first journal segment follows (null: it starts at 0). */
  replicaSeqFloor: number | null;
  warnings: CloudWarning[];
}

/** Rows whose number two devices both gave out (T16060). */
export interface CloudNumberReport {
  /** Rows that took a new number: what they were called, and are called now. */
  renumbered: Array<{ from: string; to: string; title: string | null }>;
  /**
   * Rows not listed until they get one: `own` ones are held here, others wait to
   * arrive. `device` is the Nexus device whose row must give up the number, or
   * null when that is this device or unknown (T16168).
   */
  waiting: Array<{
    id: string;
    title: string | null;
    own: boolean;
    reason: string;
    device: string | null;
  }>;
}

/** One stream of `cleo cloud sync` (T12996). */
export interface CloudSyncStreamResult {
  scope: CloudVaultScope;
  streamId: string | null;
  /**
   * `synced`: pushed and pulled what was enabled; `disabled`: neither `sync.push` nor `sync.pull` is on;
   * `paused`: push paused for a device clock ahead of the server's; `not-attached`: this machine has no
   * store on that stream; `refused`: a precondition or the server refused (see `refused`); `failed`: an
   * error stopped this stream (see `refused`); the other streams still synced.
   */
  status: 'synced' | 'disabled' | 'paused' | 'not-attached' | 'refused' | 'failed';
  /** Why this stream did not sync fully, or null. */
  refused: string | null;
  /** `held`: the only refusal is a hold on the project in Cleo Nexus (T16382); absent otherwise. */
  refusedKind?: 'held';
  /** What to do about a `failed` stream, when the failure says it (T16797). */
  fix?: string;
  /**
   * Legs with nothing to do, not failures: a flag off, or push before this store has its own genesis
   * (a store that only pulls).
   */
  skipped: string[];
  /** Transactions sealed, segments persisted, segments the server stored (`duplicates` of them retries). */
  sealed: number;
  built: number;
  sent: number;
  duplicates: number;
  /** Segments received, transactions staged, re-deliveries skipped. */
  received: number;
  staged: number;
  redelivered: number;
  /** Transactions applied; still held (pending, clock skew, or a newer schema); in conflict. */
  applied: number;
  /** Own transactions skipped on proof that the store holds them; transactions applied in a rebase. */
  proven: number;
  rebased: number;
  held: number;
  conflicts: number;
  /** Conflicts of this stream still open in this store, from this and earlier syncs (T16336). */
  openConflicts?: number;
  /** The stream position this store has staged up to, and the server's head (null when not pulled). */
  after: number | null;
  head: number | null;
  /** New numbers this sync gave or received, and rows that wait for one; absent when none (T16060). */
  numbers?: CloudNumberReport;
}

/** `cleo cloud sync` (T12996): seal, push, pull and apply each attached stream. */
export interface CloudSyncResult {
  apiUrl: string;
  streams: CloudSyncStreamResult[];
  warnings: CloudWarning[];
}

/** `cleo cloud pull` / `cleo cloud restore`. */
export interface CloudRestoreResult {
  apiUrl: string;
  scope: CloudVaultScope;
  streamId: string;
  /** `restored`: the snapshot was activated; `up-to-date`: this machine already holds the head. */
  status: 'restored' | 'up-to-date';
  snapshot: CloudVaultSnapshot | null;
  /** Where the store was placed (project root, or the CLEO home for global). */
  target: string;
  /** Every table's count and hash matched the manifest before activation. */
  verified: boolean;
  /** Tables checked. */
  tables: number;
  /** Local safety backup taken before activation, if any. */
  safetyBackup: string | null;
  /**
   * The placed file is a new store instance, so the replica this store had is
   * retired and a new one bound (journal spec §1.5; T13109). The server keeps
   * the retired one as history until S4 announces its retirement. `null` when
   * nothing was placed or the store had no replica yet (a first restore here).
   *
   * `reason` is `vault-restore` when the retired replica was this device's
   * replica of the replaced file (recorded as a retire candidate unless the
   * registry write failed), `file-identity` or `foreign-device` when the store
   * was a copy or another device's (the carried replica stays live where it
   * belongs; nothing to retire), and `null` when the rebind's registry write
   * failed.
   */
  replica: {
    retired: string;
    current: string;
    reason: 'vault-restore' | 'file-identity' | 'foreign-device' | null;
  } | null;
  /**
   * Changes newer than the snapshot that the restore read from the change journal and applied
   * (T16325). Absent when there were none, or when sync is off here. A
   * `W_NEXUS_VAULT_JOURNAL_UNREAD` warning says the copy is still behind.
   */
  newerChanges?: number;
  warnings: CloudWarning[];
  /**
   * The step that makes a project restored into another directory usable: the
   * restored project is only a project from inside that directory (T14901).
   * Absent when the store is global or already is the current directory.
   */
  next?: CloudRestoreNext;
}

/** The `cd` step after `cleo cloud restore --into <dir>` (T14901). */
export interface CloudRestoreNext {
  /** The directory to run the next `cleo` command from. */
  cd: string;
  /** The same step as a shell command, with the path quoted when it needs it. */
  command: string;
}

/**
 * `cleo cloud verify --deep` (T13291): the cloud copy downloaded again and
 * checked byte for byte. Local backups are checked by `cleo backup verify`.
 */
export interface CloudVerifyDeepCheck {
  /**
   * The head snapshot and each device's newest snapshot: its bundle downloaded,
   * checked against the size and sha256 its signed checkpoint records, and
   * decrypted. `problem` says why a check failed; `null` when it passed.
   */
  snapshots: Array<{
    checkpointId: string;
    deviceId: string;
    sizeBytes: number;
    ok: boolean;
    problem: string | null;
  }>;
  /**
   * The journal segments after the head snapshot (from the start of the stream
   * when there is none), each re-hashed, signature-checked and decrypted.
   * `from` is the stream seq they start after; `checked` counts the segments
   * that passed; `problem` is the first failure, `null` when none.
   */
  segments: { from: number; checked: number; ok: boolean; problem: string | null };
}

/** `cleo cloud verify`. */
export interface CloudVerifyResult {
  apiUrl: string;
  scope: CloudVaultScope;
  streamId: string;
  /** `match`: local equals the head snapshot; `ahead`: local changed since this machine's last snapshot; `behind`: the cloud has a newer snapshot; `diverged`: both; `empty`: no snapshot yet; `untrusted`: the head snapshot's signature does not verify against a trusted device key (nothing is compared with it), or with `--deep`, its bundle or a segment after it failed the byte check. */
  verdict: 'match' | 'ahead' | 'behind' | 'diverged' | 'empty' | 'untrusted';
  /** What to do about a verdict other than `match` (or a failed integrity check); `null` when nothing. */
  remedy: string | null;
  /** Sync was turned off here on purpose (T16333); `null` when it was not. */
  syncDisabled?: CloudSyncDisabled | null;
  /** Local store passed SQLite integrity_check. */
  localIntegrity: boolean;
  head: CloudVaultSnapshot | null;
  /** This machine's last pushed or restored snapshot. */
  lastSynced: string | null;
  /** Local vs head snapshot, per table. */
  tables: CloudVaultTableDiff[];
  /** The newest snapshot each device wrote, and whether its manifest equals the head's. */
  devices: Array<{
    deviceId: string;
    deviceName: string | null;
    checkpointId: string;
    createdAt: string | null;
    matchesHead: boolean;
  }>;
  /** The byte-level check of `--deep`; absent without it. */
  deep?: CloudVerifyDeepCheck;
  warnings: CloudWarning[];
}

/** `cleo cloud vault` (status of the vault for the current store). */
export interface CloudVaultStatusResult {
  apiUrl: string;
  scope: CloudVaultScope;
  streamId: string;
  headSeq: number;
  head: CloudVaultSnapshot | null;
  /** Newest first, at most 100 (the server's list ceiling). */
  lineage: CloudVaultSnapshot[];
  /** Newest snapshot per device. */
  lastPushByDevice: Array<{
    deviceId: string;
    deviceName: string | null;
    checkpointId: string;
    createdAt: string | null;
  }>;
  /** Tables whose local rows or hash differ from this machine's last snapshot. */
  pendingChanges: CloudVaultTableDiff[];
  lastSynced: string | null;
  leases: CloudVaultLease[];
  warnings: CloudWarning[];
}

/** `cleo cloud repair start|finish` (T16391). It never carries the hold's id. */
export interface CloudRepairResult {
  apiUrl: string;
  projectId: string;
  /** `started`: the project is on hold for this computer; `already`: it was; `finished`: uploaded and released. */
  status: 'started' | 'already' | 'finished';
  /** Since when the hold is or was in force (ISO timestamp). */
  since: string;
  /** The confirmed snapshot of the repaired store; `null` before `finished`. */
  checkpointId: string | null;
  warnings: CloudWarning[];
}

/** `cleo cloud lease release`. */
export interface CloudLeaseReleaseResult {
  apiUrl: string;
  scope: CloudVaultScope;
  streamId: string;
  released: boolean;
  warnings: CloudWarning[];
}

/** One line of `cleo cloud activity`. */
export interface CloudActivityItem {
  at: string;
  action: string;
  target: string | null;
  deviceId: string | null;
  deviceName: string | null;
  /** This machine did it. */
  thisDevice: boolean;
}

/** `cleo cloud activity`. */
export interface CloudActivityResult {
  apiUrl: string;
  /** The project the list is filtered to, if any. */
  projectId: string | null;
  items: CloudActivityItem[];
  /** The server has older events (`--before` this). */
  nextBefore: string | null;
  warnings: CloudWarning[];
}

/** Per-table op counts of one journal transaction, by op kind. */
export interface CloudJournalTableOps {
  I: number;
  U: number;
  D: number;
  K: number;
}

/**
 * One transaction another device (or this one, echoed back) wrote, as this
 * store's journal received it (`cleo cloud activity --journal`, T13369).
 */
export interface CloudJournalActivityItem {
  /** The transaction id, `${replicaId}:${localSeq}`. */
  txn: string;
  stream: string;
  /** The segment's stream sequence number and the transaction's index in it. */
  seq: number;
  txnIdx: number;
  /** The replica (store) that wrote it. */
  replicaId: string;
  /** The Nexus device that signed its segment. */
  deviceId: string;
  /** The device's name from the account's device list; `null` offline or when unknown. */
  deviceName: string | null;
  /** Written by a replica this machine bound. */
  thisDevice: boolean;
  /** The transaction's HLC. */
  hlc: string;
  /** When it was written: the HLC's physical time, ISO-8601. */
  at: string;
  /** When this store staged it, and applied it (`null` until applied). */
  stagedAt: string;
  appliedAt: string | null;
  /** Inbox status: `applied`, `void`, `conflict`, `staged`, `pending`, `held-skew`, `refused-schema`. */
  status: string;
  /** Why it is void, held or refused, when it is. */
  reason: string | null;
  /**
   * Applied as inherited history (§1.5, T13278/T13366): its replica was
   * retired by a server-confirmed retire at a lower stream position, so the
   * merge recorded no conflict for it. Always `false` for an unconfirmed
   * retire or a transaction that was not applied.
   */
  history: boolean;
  /** `write`, `repair`, `retire`, … and how the writes reached the store. */
  kind: string;
  via: string;
  /** The command, agent and session that wrote it, when recorded. */
  actor: { agent?: string; session?: string; op?: string } | null;
  /** The project the transaction is for (`null` for a global-scope txn). */
  project: string | null;
  /** Total ops, and op counts per table. */
  ops: number;
  tables: Record<string, CloudJournalTableOps>;
}

/** One device's share of the journal activity matching the filters. */
export interface CloudJournalActivityDevice {
  deviceId: string;
  deviceName: string | null;
  thisDevice: boolean;
  /** Matching transactions, and the newest one's write time (ISO-8601). */
  txns: number;
  lastAt: string;
  /** The device's last presence report from the account's device list; `null` offline or when unknown. */
  lastSeenAt: string | null;
}

/** `cleo cloud activity --journal`: what each device changed and when, from the local journal. */
export interface CloudJournalActivityResult {
  scope: CloudVaultScope;
  /** Newest first. */
  items: CloudJournalActivityItem[];
  /** Per device, over every matching transaction (not just this page). */
  devices: CloudJournalActivityDevice[];
  /** Pass as `--before` for the next older page; `null` at the end. */
  nextBefore: string | null;
  warnings: CloudWarning[];
}

/**
 * One device in `cleo cloud activity --devices` (T13482): its presence, its
 * newest journal change this store received, and its newest server event.
 */
export interface CloudDeviceOverviewRow {
  deviceId: string;
  /** From the account's device list; `null` offline or when unknown. */
  deviceName: string | null;
  thisDevice: boolean;
  /** `active`, `signed-out` or `revoked`; `null` when not in the device list. */
  state: string | null;
  /** Presence reported within the freshness window; `null` offline or when unknown. */
  online: boolean | null;
  lastSeenAt: string | null;
  /** Its journal transactions in this store, and the newest one; `null` when none. */
  journal: {
    txns: number;
    lastAt: string;
    /** Command (or txn kind), inbox status and tables of the newest transaction on the page read. */
    last: { op: string; status: string; tables: string[] } | null;
  } | null;
  /** Its newest server event (snapshot, lease, enrolment …); `null` offline or when none. */
  server: { at: string; action: string; target: string | null } | null;
  /** The newest of its journal change, server event and presence. */
  lastActivityAt: string | null;
}

/** `cleo cloud activity --devices`: one row per device, newest activity first (T13482). */
export interface CloudDeviceOverviewResult {
  scope: CloudVaultScope;
  devices: CloudDeviceOverviewRow[];
  warnings: CloudWarning[];
}

/** One conflict an apply recorded (`cleo cloud conflicts`, T12344 PR-6). */
export interface CloudConflict {
  id: number;
  stream: string;
  seq: number;
  txnIdx: number;
  /** Op index in the transaction; -1 for a whole-transaction (post-apply) conflict. */
  opIdx: number;
  /** `field`, `typed-rule`, `edit-vs-delete`, `delete-vs-edit`, `dangling-ref`, `guard`, `delete-with-live-children`, `uid-collision`, `key-collision`, `post-apply` … */
  kind: string;
  table: string;
  uid: string;
  columns: string[];
  /** The typed rule, guard message or invariant, when there is one. */
  rule: string | null;
  /** What happened to the incoming op: `incoming-applied`, `incoming-dropped`, `row-deleted`, `op-voided`, `op-held`. */
  resolution: string;
  opHlc: string;
  localHlc: string | null;
  /** The replica that wrote the op. */
  origin: string;
  createdAt: string;
  resolvedAt: string | null;
  /** The row's human id (a task id, a doc slug …) from its declared key, or null (T12997). */
  humanId: string | null;
  /** The Nexus device that wrote the op; null once its inbox row is pruned (T12997). */
  deviceId: string | null;
  /** That device's name from the account's device list; null offline or unknown (T12997). */
  deviceName: string | null;
  /** Whether the incoming op is still in the inbox; when false, `theirs` is null (T12997). */
  opKnown: boolean;
  /** Each conflicting column, both sides (T12997). */
  fields: CloudConflictField[];
}

/** One conflicting column of a {@link CloudConflict}: the incoming op's value and this store's (T12997). */
export interface CloudConflictField {
  column: string;
  /** The incoming op's value (a reference as the target's local key when held); null when unset or unknown. */
  theirs: LedgerValue | null;
  /** This store's current value; null when the row is gone. */
  mine: LedgerWireValue | null;
  /** A secret column: neither value is shown. */
  withheld: boolean;
}

/**
 * A task whose waiting changes hold a reopen written before v2026.12.25, which
 * sync refuses, with the evidence written after it (T16487).
 */
export interface CloudOldReopen {
  /** The task id, or null when the store has no such row. */
  taskId: string | null;
  uid: string;
  /** `received`: refused here when applied. `unsent`: refused where it arrives. */
  source: 'received' | 'unsent';
  /** Reopens that will be refused. */
  reopens: number;
  /** Later evidence changes that will be refused with them. */
  evidence: number;
}

/** `cleo cloud conflicts`: the store's recorded sync conflicts. */
export interface CloudConflictsResult {
  scope: CloudVaultScope;
  /** Unresolved conflicts in the store. */
  open: number;
  /** All conflicts in the store. */
  total: number;
  conflicts: CloudConflict[];
  /** Waiting changes that will become conflicts: old-style reopens (T16487). */
  oldReopens: CloudOldReopen[];
  warnings: CloudWarning[];
}

/** `cleo cloud conflicts retry [--apply]` (T15944). */
export interface CloudConflictsRetryResult {
  scope: CloudVaultScope;
  /** True unless `--apply` was given: everything was rolled back. */
  dryRun: boolean;
  restored: number;
  /** Rows that were already here; their conflicts close. */
  present: number;
  /** Still refused: their conflicts stay open. */
  refused: number;
  /** Open conflicts of any kind, before and after. */
  open: { before: number; after: number };
  /** Rows per table looked at, before and after. */
  rows: Record<string, { before: number; after: number }>;
  items: {
    id: number;
    table: string;
    uid: string;
    outcome: 'restored' | 'present' | 'refused';
    reason: string | null;
  }[];
  /** Whether a store backup was written first (`cleo backup list`). */
  backup: boolean;
  warnings: CloudWarning[];
}

/** `cleo cloud conflicts resolve <id>`. */
export interface CloudConflictResolveResult {
  scope: CloudVaultScope;
  id: number;
  /** False when no open conflict has that id. */
  resolved: boolean;
  /** Columns written with the incoming value by `--keep` (T12997); empty for mine or a plain acknowledge. */
  written: string[];
  warnings: CloudWarning[];
}
