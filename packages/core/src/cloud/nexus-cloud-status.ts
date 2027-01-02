/**
 * `cleo cloud status`: the agent's single verification call (cleo-nexus
 * device contract v2.15, §4.4, E3 `GET /v1/status`, §3.7).
 *
 * It reads local facts first (the device credential, the project, its
 * `.cleo/nexus-link.json` entry, the store's replica id), then asks E3, and
 * reports connectivity separately from project and global recovery evidence.
 * A connected local project with incomplete sync evidence gets attention.
 *
 * - no credential: verdict `not-signed-in`, and no network call is made;
 * - the server's verdict is downgraded to `not-linked` when the current
 *   project has no local link entry or no bound replica;
 * - unreachable: `E_NEXUS_UNREACHABLE`, its `publicDetails` (the envelope's `error.details`) carrying `local` and a
 *   summary whose remote fields are null ({@link NexusCloudOfflineError});
 * - outside a project (or `--project` naming an unknown id) the device and
 *   account parts are still reported and the verdict comes from the device
 *   checks only.
 *
 * Every request is a GET. Getting the credential may still upgrade a 9.24
 * session (E1) and retry unsettled logouts (E9/E10), as every device-credential
 * command does (§3.4, §3.5). The replica id is read through
 * `activeReplica(db, 'project')` on a read-only snapshot handle
 * (`openCleoDbSnapshot`, no migrations, no pragmas): this command never binds
 * a replica or writes `cleo.db`. When the store cannot be read that way,
 * `replicaId` is `null` with `W_NEXUS_REPLICA_UNREADABLE` and the verdict is
 * `attention`, never `not-linked`: unknown is not unbound.
 *
 * A server without E3 (404 `E_NOT_FOUND` on `/v1/status`) gets the same
 * `NexusStatus` shape composed client-side from E2, E14 and E15 with the
 * contract's check and verdict rules, plus a `W_NEXUS_STATUS_COMPOSED`
 * warning.
 *
 * TODO(T12905): `cleo cloud status --report` (send presence before E3) is not
 * implemented here; it is the one write this command will gain.
 *
 * @task T12871
 * @epic T12323
 */

import { accessSync, existsSync, constants as fsConstants } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CloudStatusGlobalStore,
  CloudStatusHolder,
  CloudStatusIncoming,
  CloudStatusLocal,
  CloudStatusOfflineDetails,
  CloudStatusResult,
  CloudStatusSummary,
  CloudStatusSync,
  CloudStatusSyncStream,
  CloudStatusVerdict,
  CloudSyncUnknown,
  CloudWarning,
  NexusCloudReplica,
  NexusCloudStatus,
  NexusCloudStatusCheck,
  NexusCloudWhoami,
} from '@cleocode/contracts';
import {
  type CloudRecoveryStatus,
  type CloudReplicationReason,
  NEXUS_PRESENCE_FRESH_SECONDS,
  nexusCloudProjectDetailSchema,
  nexusCloudStatusSchema,
  nexusCloudWhoamiSchema,
} from '@cleocode/contracts/nexus-cloud.js';
import { z } from 'zod';
import { getCleoHome, resolveCleoDir } from '../paths.js';
import { NexusAccountError, resolveNexusApiUrl } from './nexus-auth.js';
import {
  assertNexusCloudDeviceMode,
  connectNexusCloud,
  currentNexusCloudProject,
  listNexusCloudReplicas,
  type NexusCloudConnection,
  type NexusCloudOptions,
  type NexusCloudProject,
  nexusQueryPath,
  retiredReplicasOfProject,
} from './nexus-cloud.js';
import {
  FileNexusTokenStore,
  NexusCredentialsError,
  type NexusTokenStore,
  nexusOriginKey,
} from './nexus-credentials.js';
import { NexusDeviceStore, UnreadableNexusDevice } from './nexus-device.js';
import { nexusHomeReplicaListSchema } from './nexus-home.js';
import type { NexusVaultState } from './nexus-vault-state.js';
import { homeStream, projectStream } from './streams.js';
import type { SyncHoldAnswer } from './sync-hold.js';

/** Warning: the replica list (who holds the project) could not be read for `cleo cloud status` (T13290). */
export const W_NEXUS_STATUS_HOLDERS = 'W_NEXUS_STATUS_HOLDERS';

/**
 * The devices holding a project, from its replica list (E15), each with
 * whether its presence is fresh (T13290). Best-effort: a failure is a warning
 * and yields `undefined`.
 */
async function holdersOf(
  conn: NexusCloudConnection,
  projectId: string,
  retired: ReadonlySet<string>,
  now: () => Date,
  warnings: CloudWarning[],
): Promise<CloudStatusHolder[] | undefined> {
  try {
    const { replicas } = await listNexusCloudReplicas(conn, projectId);
    const nowMs = now().getTime();
    // Replicas this device retired stay listed by the server until S4 (T13109).
    return replicas
      .filter((r) => !retired.has(r.replicaId))
      .map((r) => ({
        deviceId: r.deviceId,
        deviceName: r.deviceName,
        replicaId: r.replicaId,
        presenceAt: r.presenceAt,
        lastSyncAt: r.lastSyncAt,
        fresh:
          r.presenceAt !== null &&
          nowMs - Date.parse(r.presenceAt) <= NEXUS_PRESENCE_FRESH_SECONDS * 1000,
        thisDevice: r.deviceId === conn.device.deviceId,
      }));
  } catch (err) {
    warnings.push({
      code: W_NEXUS_STATUS_HOLDERS,
      message: `could not list the devices holding project ${projectId}: ${err instanceof Error ? err.message : String(err)}`,
    });
    return undefined;
  }
}

/** Warning: the server has no E3, so the status was composed from E2, E14 and E15. */
export const W_NEXUS_STATUS_COMPOSED = 'W_NEXUS_STATUS_COMPOSED';

/** Warning: the current project has no `.cleo/nexus-link.json` entry for the origin. */
export const W_NEXUS_NOT_LINKED_LOCALLY = 'W_NEXUS_NOT_LINKED_LOCALLY';

/** Warning: the current project's store has no bound replica (or none could be read). */
export const W_NEXUS_NO_REPLICA = 'W_NEXUS_NO_REPLICA';

/** Warning: the store exists but could not be read read-only, so `replicaId` is null. */
export const W_NEXUS_REPLICA_UNREADABLE = 'W_NEXUS_REPLICA_UNREADABLE';

/** Warning: `--project` names an id the server does not show; only the device was checked. */
export const W_NEXUS_PROJECT_UNKNOWN = 'W_NEXUS_PROJECT_UNKNOWN';

/** Options for {@link getNexusCloudStatus}. */
export interface NexusCloudStatusOptions extends NexusCloudOptions {
  /** `--project`: the project to check; defaults to the current project. */
  projectId?: string;
  /** Clock for presence freshness when the status is composed (tests). */
  now?: () => Date;
  /** What this machine last synced; defaults to the state file of the CLEO home. */
  vaultState?: NexusVaultState;
}

/**
 * `E_NEXUS_UNREACHABLE` from `cleo cloud status`, carrying the local facts
 * (§4.4 "Offline"). Holds no secret.
 */
export class NexusCloudOfflineError extends NexusAccountError {
  /**
   * Local state, a summary with every remote field null, and the warnings
   * collected so far. Named `publicDetails`: the CLI forwards only this
   * explicitly secret-free field into the error envelope.
   */
  readonly publicDetails: CloudStatusOfflineDetails;

  /**
   * @param message - Human message.
   * @param publicDetails - Local state, summary and warnings.
   * @param fix - Remedy.
   */
  constructor(message: string, publicDetails: CloudStatusOfflineDetails, fix?: string) {
    super('E_NEXUS_UNREACHABLE', message, fix);
    this.name = 'NexusCloudOfflineError';
    this.publicDetails = publicDetails;
  }
}

/**
 * The verdict of a set of checks (E3 rules, §4.2): the first matching rule wins.
 *
 * @param checks - The checks that apply.
 * @returns `not-registered`, `not-linked`, `attention` or `ok`.
 */
export function nexusStatusVerdict(
  checks: readonly NexusCloudStatusCheck[],
): NexusCloudStatus['verdict'] {
  const failed = (id: NexusCloudStatusCheck['id']): boolean =>
    checks.some((c) => c.id === id && !c.ok);
  if (failed('device.registered') || failed('device.active')) return 'not-registered';
  if (failed('project.registered') || failed('replica.attached')) return 'not-linked';
  if (checks.some((c) => c.required && !c.ok)) return 'attention';
  return 'ok';
}

/** The device and credential checks only (for "outside a project"). */
function deviceOnly(checks: readonly NexusCloudStatusCheck[]): NexusCloudStatusCheck[] {
  return checks.filter((c) => c.id.startsWith('credential.') || c.id.startsWith('device.'));
}

/** What {@link readNexusLocalReplicaId} learned about the store's replica. */
export interface NexusLocalReplicaRead {
  /** The active replica id, or `null` (no store, no bound replica, or unreadable). */
  readonly replicaId: string | null;
  /** Local device and home of the active replica, when bound. */
  readonly replicaBinding?: CloudStatusLocal['replicaBinding'];
  /**
   * `true` when the store exists but could not be read: `replicaId: null` then
   * means "unknown", not "unbound", so the caller must not conclude not-linked.
   */
  readonly unreadable: boolean;
  /** `true` when `cleo sync disable` turned this store's sync off (T16373). */
  readonly offByHand?: boolean;
  /** `W_NEXUS_REPLICA_UNREADABLE` when `unreadable`. */
  readonly warning: CloudWarning | null;
}

/** An unreadable-store result with its warning. */
function unreadableStore(reason: string): NexusLocalReplicaRead {
  return {
    replicaId: null,
    unreadable: true,
    warning: {
      code: W_NEXUS_REPLICA_UNREADABLE,
      message: `could not read the project store read-only, so the replica id is unknown: ${reason}`,
    },
  };
}

/**
 * The active replica id of a project store, read-only: a snapshot handle with
 * no migrations and no pragmas, closed before returning. Never binds and never
 * writes a row.
 *
 * SQLite side effect: a read-only open of a WAL-mode store needs the `-wal`
 * and `-shm` sidecars, and SQLite creates them (empty, owned by the caller)
 * when they are missing and the directory is writable — the normal case for
 * a cleanly closed store. The store file itself is never modified. Run as
 * another user (for example under `sudo`), such sidecars would be left owned
 * by that user, so when the store has no `-wal` and the directory is not
 * writable by the caller the open is skipped and the store reported
 * unreadable instead.
 *
 * @param projectRoot - Project root.
 * @returns The replica id, whether the store was unreadable, and a warning.
 */
export async function readNexusLocalReplicaId(projectRoot: string): Promise<NexusLocalReplicaRead> {
  // The project store path, as resolveDualScopeDbPath('project', root) builds it.
  const path = join(resolveCleoDir(projectRoot), 'cleo.db');
  const [{ activeReplica, projectReplicaBinding }, { isSyncDisabledByOperator }] =
    await Promise.all([import('../store/sync/replica.js'), import('../store/sync/disable.js')]);
  const read = await readStoreSnapshot(path, (db) => {
    const row = activeReplica(db, 'project');
    return {
      ...(row
        ? { replicaId: row.replicaId, replicaBinding: projectReplicaBinding(db, row, path) }
        : { replicaId: null }),
      ...(isSyncDisabledByOperator(db) ? { offByHand: true } : {}),
    };
  });
  if (read.kind === 'absent') return { replicaId: null, unreadable: false, warning: null };
  if (read.kind === 'unreadable') return unreadableStore(read.reason);
  return { ...read.value, unreadable: false, warning: null };
}

/** What {@link readStoreSnapshot} found. */
type StoreSnapshotRead<T> =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly reason: string }
  | { readonly kind: 'read'; readonly value: T };

/**
 * Run `read` on a read-only snapshot of a store: no migrations, no pragmas,
 * closed before returning. Never writes a row, and never modifies the store
 * file — but it MAY create empty sidecars, see below.
 *
 * SQLite side effect: a read-only open of a WAL-mode store needs the `-wal`
 * and `-shm` sidecars, and SQLite creates them (empty, owned by the caller)
 * when they are missing and the directory is writable — the normal case for
 * a cleanly closed store. Run as another user (for example under `sudo`),
 * such sidecars would be left owned by that user, so when the store has no
 * `-wal` and the directory is not writable by the caller the open is skipped
 * and the store reported unreadable instead.
 */
async function readStoreSnapshot<T>(
  path: string,
  read: (db: DatabaseSync) => T | Promise<T>,
): Promise<StoreSnapshotRead<T>> {
  if (!existsSync(path)) return { kind: 'absent' };
  if (!existsSync(`${path}-wal`) && !isWritable(dirname(path))) {
    return {
      kind: 'unreadable',
      reason:
        'the store has no -wal file and its directory is not writable, so a read-only open would fail or leave sidecars behind',
    };
  }
  const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
  let snap: ReturnType<typeof openCleoDbSnapshot> | undefined;
  try {
    snap = openCleoDbSnapshot(path, { readOnly: true, applyPragmas: false });
    return { kind: 'read', value: await read(snap.db) };
  } catch (err) {
    return { kind: 'unreadable', reason: err instanceof Error ? err.message : String(err) };
  } finally {
    snap?.close();
  }
}

/** Warning: a store's sync journal could not be read for `cleo cloud status` (T12998). */
export const W_NEXUS_SYNC_UNREADABLE = 'W_NEXUS_SYNC_UNREADABLE';

/** Warning: waiting changes hold reopens that sync will refuse (T16487). */
export const W_SYNC_OLD_REOPENS = 'W_SYNC_OLD_REOPENS';

/** No outbox to count yet: the store has not joined a stream (T13717). */
const UNSENT_UNKNOWN: CloudSyncUnknown = {
  known: false,
  needs: 'sync',
  reason:
    'this store has not joined a sync stream yet (its change journal is off), so there is no outbox to count',
};

/**
 * A fact this store's own journal has not produced yet (T13717). The reason
 * names the real state, never a slice that has already shipped.
 */
function notYet(reason: string): CloudSyncUnknown {
  return { known: false, needs: 'sync', reason };
}

/** A fact only Cleo Nexus knows, when this status ran without it (T13717). */
function needsServer(what: string): CloudSyncUnknown {
  return {
    known: false,
    needs: 'server',
    reason: `${what} comes from Cleo Nexus, and this status did not get it (offline, not signed in, or another stream)`,
  };
}

/** Before a store joins a stream, nothing has been exchanged on it. */
const NOT_JOINED = 'this store has not joined a sync stream yet (its change journal is off)';

/** A stream's local journal position, as `cleo cloud status` reports it (T13370). */
interface StreamJournalFacts {
  readonly stream: string | null;
  readonly genesisCut: number | null;
  readonly genesisPending: boolean;
  readonly unsentOps: CloudStatusSyncStream['unsentOps'];
  readonly lastPushedSeq: CloudStatusSyncStream['lastPushedSeq'];
  readonly lastPulledSeq: CloudStatusSyncStream['lastPulledSeq'];
  readonly incoming: CloudStatusIncoming;
  readonly applyError: CloudStatusSyncStream['applyError'];
}

/**
 * The stream a store's journal belongs to, when its link does not name it:
 * the stream of its genesis cut (a store cuts or joins exactly one, T13303),
 * else of its pull position. The global store learns `home:<user>` this way,
 * since only the server knows the account's user id. Read-only.
 */
function storeStream(
  db: DatabaseSync,
  hasTable: (db: DatabaseSync, t: string) => boolean,
  cutPrefix: string,
): string | null {
  if (hasTable(db, '_sync_meta')) {
    const cut = db
      .prepare(
        'SELECT substr(key, ?) AS stream FROM _sync_meta WHERE substr(key, 1, ?) = ? ORDER BY key LIMIT 1',
      )
      .get(cutPrefix.length + 1, cutPrefix.length, cutPrefix) as { stream: string } | undefined;
    if (cut) return cut.stream;
  }
  if (hasTable(db, '_sync_cursor')) {
    const row = db.prepare('SELECT stream FROM _sync_cursor ORDER BY stream LIMIT 1').get() as
      | { stream: string }
      | undefined;
    if (row) return row.stream;
  }
  return null;
}

/**
 * The cut, the outbox and the pull position of a store's stream (T13370):
 * ops sealed by this replica that no pushed segment carries yet (txns not
 * yet packed, plus txns in segments still waiting to upload) and the
 * captures not sealed yet, what the inbox holds unapplied, the server
 * sequence of the last segment the server stored, and the server sequence
 * the pull has staged up to. Unknown only while the journal tables are
 * absent or no stream is known. Read-only.
 */
async function streamJournalFacts(
  db: DatabaseSync,
  linked: string | null,
  replica: string | null,
  unsealed: number,
): Promise<StreamJournalFacts> {
  const [
    { hasTable, GENESIS_CUT_KEY_PREFIX },
    { genesisCutOf, genesisPending },
    { lastApplyFailure, readStreamCursor },
    { inboxCounts, leftOutRows },
    { unsentSealedOps },
  ] = await Promise.all([
    import('../store/sync/schema.js'),
    import('../store/sync/genesis.js'),
    import('../store/sync/pull.js'),
    import('../store/sync/inbox.js'),
    import('../store/sync/segments.js'),
  ]);
  const stream = linked ?? storeStream(db, hasTable, GENESIS_CUT_KEY_PREFIX);
  const inbox = stream !== null && hasTable(db, '_sync_inbox') ? inboxCounts(db, stream) : {};
  const waiting = {
    staged: inbox.staged ?? 0,
    pending: inbox.pending ?? 0,
    heldSkew: inbox['held-skew'] ?? 0,
    refusedSchema: inbox['refused-schema'] ?? 0,
  };
  const rows = stream === null ? [] : leftOutRows(db, stream);
  const received = {
    incoming: {
      waiting: Object.values(waiting).reduce((n, c) => n + c, 0),
      ...waiting,
      ...(rows.length > 0 ? { rows } : {}),
    },
    applyError: stream === null ? null : lastApplyFailure(db, stream),
  };
  const outbox = hasTable(db, '_sync_txn') && hasTable(db, '_sync_segment');
  if (stream === null || !outbox) {
    return {
      stream,
      genesisCut: null,
      genesisPending: false,
      unsentOps: UNSENT_UNKNOWN,
      lastPushedSeq: notYet(NOT_JOINED),
      lastPulledSeq: notYet(NOT_JOINED),
      ...received,
    };
  }
  // A store not yet bound counts every sealed txn (inherited ones never are).
  const unsent = unsentSealedOps(db, stream, replica);
  const pushed = db
    .prepare(
      "SELECT max(server_seq) AS seq FROM _sync_segment WHERE stream = ? AND state = 'pushed'",
    )
    .get(stream) as { seq: number | null };
  const cursor = readStreamCursor(db, stream);
  const cut = genesisCutOf(db, stream);
  return {
    stream,
    genesisCut: cut ?? null,
    genesisPending: genesisPending(db, stream),
    unsentOps: { known: true, value: unsent + unsealed },
    lastPushedSeq:
      pushed.seq === null
        ? notYet('nothing has been pushed on this stream from this store yet')
        : { known: true, value: pushed.seq },
    lastPulledSeq:
      cursor === null
        ? notYet('nothing has been pulled on this stream into this store yet')
        : { known: true, value: cursor.after },
    ...received,
  };
}

/**
 * One store's local sync journal for `cleo cloud status` (T12998). Read-only:
 * never seals, pushes or binds. Every reader returns empty values when its
 * table is absent, so a store without the journal reports every flag off.
 *
 * @param db - The store, opened read-only.
 * @param scope - Which store it is.
 * @param stream - Its stream when known locally, else `null`.
 * @param dbPath - The store file.
 * @returns The stream's sync block; the server-side fields are unknown, each
 *   with the reason.
 *
 * @task T12998
 */
export async function readStoreSyncStream(
  db: DatabaseSync,
  scope: 'project' | 'global',
  stream: string | null,
  dbPath: string,
): Promise<CloudStatusSyncStream> {
  const [
    { killSwitchVar, readSyncFlags },
    { hasTable },
    { localBacklog },
    { suspectTables },
    { holdsReport },
    { undoBudget },
    { seenTxnReport },
    { activeReplica, reconcileDue },
    { conflictCounts },
    { readSyncDisabled },
    { readSyncHold },
    { undoWaiting },
    { readAutoSyncState },
  ] = await Promise.all([
    import('../store/sync/flags.js'),
    import('../store/sync/schema.js'),
    import('../store/sync/apply-intent.js'),
    import('../store/sync/structural.js'),
    import('../store/sync/held.js'),
    import('../store/sync/sequencing.js'),
    import('../store/sync/pull.js'),
    import('../store/sync/replica.js'),
    import('../store/sync/conflicts.js'),
    import('../store/sync/disable.js'),
    import('../store/sync/hold.js'),
    import('../store/sync/undo-waiting.js'),
    import('./auto-sync.js'),
  ]);
  const holds = holdsReport(db, Date.now());
  const flags = readSyncFlags(db);
  const backlog = localBacklog(db);
  const replica = activeReplica(db, scope)?.replicaId ?? null;
  let lastSealedSeq: number | null = null;
  if (hasTable(db, '_sync_txn')) {
    // This replica's own txns in any state but `inherited` (a copied store's
    // rows from its original replica, §1.5). `folded` txns sit at or below a
    // genesis cut (§2.11) and are still this replica's sealed history.
    const row = (
      replica === null
        ? db.prepare("SELECT max(local_seq) AS seq FROM _sync_txn WHERE state <> 'inherited'").get()
        : db
            .prepare(
              "SELECT max(local_seq) AS seq FROM _sync_txn WHERE state <> 'inherited' AND replica = ?",
            )
            .get(replica)
    ) as { seq: number | null } | undefined;
    lastSealedSeq = row?.seq ?? null;
  }
  const journal = await streamJournalFacts(db, stream, replica, backlog.live);
  const quarantined: Record<string, number> = {};
  if (hasTable(db, '_sync_quarantine')) {
    for (const r of db
      .prepare('SELECT tbl, count(*) AS n FROM _sync_quarantine GROUP BY tbl ORDER BY tbl')
      .all() as Array<{ tbl: string; n: number }>) {
      quarantined[r.tbl] = r.n;
    }
  }
  const reconcilePending = reconcileDue(db) !== null;
  const disabled = readSyncDisabled(db);
  const undo = undoBudget(db);
  return {
    scope,
    stream: journal.stream,
    dbPath,
    localReplicaId: replica,
    reconcilePending,
    suppressed: REPLICATION_FLAGS.filter(
      (key) => process.env[killSwitchVar(`sync.${key}`)] === '0',
    ),
    journalInstalled: hasTable(db, '_sync_capture') && hasTable(db, '_sync_txn'),
    flags: {
      capture: flags['sync.capture'],
      seal: flags['sync.seal'],
      push: flags['sync.push'],
      pull: flags['sync.pull'],
      strict: flags['sync.strict'],
    },
    disabled,
    hold: readSyncHold(db),
    unsealedOps: backlog.live,
    oldestUnsealedAtMs: backlog.oldestAtMs,
    lastSealedSeq,
    genesisCut: journal.genesisCut,
    genesisPending: journal.genesisPending,
    quarantined,
    suspectTables: hasTable(db, '_sync_meta') ? suspectTables(db) : [],
    held: {
      count: holds.total,
      oldestAt: holds.oldestAt,
      long: holds.long.map((h) => ({
        table: h.table,
        uid: h.uid,
        txn: h.txn,
        heldAt: h.heldAt,
        reason: h.reason,
      })),
      warnDays: holds.warnDays,
    },
    undo:
      undo.state === 'ok'
        ? undo
        : {
            ...undo,
            waiting: undoWaiting({
              changes: journal.unsentOps.known ? journal.unsentOps.value : null,
              pushOn: flags['sync.push'],
              disabled,
              reconcilePending,
              applyError: journal.applyError?.message ?? null,
              lastFailure: readAutoSyncState().lastError ?? null,
            }),
          },
    seenTxns: seenTxnReport(db),
    unsentOps: journal.unsentOps,
    lastPushedSeq: journal.lastPushedSeq,
    lastPulledSeq: journal.lastPulledSeq,
    incoming: journal.incoming,
    applyError: journal.applyError,
    serverHeadSeq: needsServer("the server's head for this stream"),
    devices: needsServer('per-device last sync on this stream'),
    // The apply's conflict log is local (T12997): `cleo cloud conflicts` lists them.
    openConflicts: hasTable(db, '_sync_conflict')
      ? { known: true, value: conflictCounts(db, journal.stream ?? undefined).open }
      : notYet(NOT_JOINED),
    lag: needsServer('lag behind the server'),
  };
}

/** What the server reports about one stream, for {@link withServerFacts} (T13717). */
export interface ServerStreamFacts {
  readonly streamId: string;
  readonly headSeq: number;
  /** Each device's last sync, when the server listed them. */
  readonly devices?: ReadonlyArray<{
    readonly deviceId: string;
    readonly lastSyncAt: string | null;
  }>;
}

/**
 * What keeps a stream from being exchanged although its cursor may stand at
 * the server's head (T16195): the cursor moves when segments are staged, not
 * when they are applied, and local changes wait until they are sent.
 */
function unexchanged(s: CloudStatusSyncStream): string[] {
  const quarantined = Object.values(s.quarantined).reduce((n, c) => n + c, 0);
  return [
    ...(s.applyError ? [`the last apply failed: ${s.applyError.message}`] : []),
    ...(s.incoming?.waiting ? [`${s.incoming.waiting} received transaction(s) not applied`] : []),
    ...(s.unsentOps.known && s.unsentOps.value > 0
      ? [`${s.unsentOps.value} local change(s) not sent`]
      : []),
    ...(s.held.count > 0 ? [`${s.held.count} local write(s) held`] : []),
    ...(quarantined > 0 ? [`${quarantined} capture(s) quarantined`] : []),
  ];
}

/** Narrows {@link withServerFacts}'s argument to its list form (T13717). */
function isFactList(
  facts: ServerStreamFacts | readonly ServerStreamFacts[],
): facts is readonly ServerStreamFacts[] {
  return Array.isArray(facts);
}

/**
 * The sync block with the server's facts filled in for the streams the server
 * reported (T13717): the head, the devices with their last sync, and a zero
 * lag when the store has pulled to the head, applied all of it and has
 * nothing unsent or held (T16195). Other streams keep their reasons. Pure.
 *
 * @param sync - The local block from {@link readCloudSyncStatus}.
 * @param facts - The server's facts for one stream, several, or `null`.
 * @returns The block with the known server facts filled in.
 * @task T13717
 */
export function withServerFacts(
  sync: CloudStatusSync,
  facts: ServerStreamFacts | readonly ServerStreamFacts[] | null,
): CloudStatusSync {
  const list: readonly ServerStreamFacts[] =
    facts === null ? [] : isFactList(facts) ? facts : [facts];
  if (list.length === 0) return sync;
  return {
    ...sync,
    streams: sync.streams.map((s) => {
      const f = list.find((x) => x.streamId === s.stream);
      if (f === undefined) return s;
      const pulled = s.lastPulledSeq.known ? s.lastPulledSeq.value : 0;
      const open = unexchanged(s);
      // Lag is known only when it is zero: pulled to the head with nothing
      // waiting on either side. A non-zero lag needs the oldest op's age,
      // which this status does not read, so it gives the reason instead.
      const atHead = pulled >= f.headSeq && s.unsentOps.known && open.length === 0;
      return {
        ...s,
        serverHeadSeq: { known: true, value: f.headSeq },
        devices: f.devices ? { known: true, value: f.devices.map((d) => ({ ...d })) } : s.devices,
        lag: atHead
          ? { known: true, value: { ops: 0, ms: 0 } }
          : open.length > 0
            ? { known: false, needs: 'sync', reason: `not zero: ${open.join('; ')}` }
            : s.lag,
      };
    }),
  };
}

/**
 * The local sync journal of the project and global stores, for
 * `cleo cloud status` (T12998). Read-only; a store that cannot be read is a
 * warning, never a failure.
 *
 * @param projectRoot - The current project, or `null` outside one.
 * @param projectStream - The project's stream when its link records one.
 * @param warnings - Collects `W_NEXUS_SYNC_UNREADABLE`.
 * @param globalHome - The CLEO home holding the global store. @defaultValue getCleoHome()
 * @returns The sync block, or `undefined` when neither store exists.
 *
 * @task T12998
 */
export async function readCloudSyncStatus(
  projectRoot: string | null,
  projectStream: string | null,
  warnings: CloudWarning[],
  globalHome: string = getCleoHome(),
): Promise<CloudStatusSync | undefined> {
  const stores: Array<{ scope: 'project' | 'global'; path: string; stream: string | null }> = [];
  if (projectRoot !== null) {
    stores.push({
      scope: 'project',
      path: join(resolveCleoDir(projectRoot), 'cleo.db'),
      stream: projectStream,
    });
  }
  // The home stream needs the account's user id, which only the server knows;
  // a store that cut or joined it names it in its own journal (T13370).
  stores.push({ scope: 'global', path: join(globalHome, 'cleo.db'), stream: null });
  const streams: CloudStatusSyncStream[] = [];
  for (const store of stores) {
    const read = await readStoreSnapshot(store.path, async (db) => {
      if (store.scope === 'project') {
        const { oldReopensMessage, readOldReopens } = await import('../store/sync/old-reopens.js');
        const { oldReopens, warning } = readOldReopens(db);
        if (warning !== null) warnings.push(warning);
        const message = oldReopensMessage(oldReopens);
        if (message !== null) warnings.push({ code: W_SYNC_OLD_REOPENS, message });
      }
      return readStoreSyncStream(db, store.scope, store.stream, store.path);
    });
    if (read.kind === 'absent') continue;
    if (read.kind === 'unreadable') {
      warnings.push({
        code: W_NEXUS_SYNC_UNREADABLE,
        message: `could not read the ${store.scope} store's sync journal read-only: ${read.reason}`,
      });
      continue;
    }
    streams.push(read.value);
  }
  return streams.length === 0 ? undefined : { streams, partial: true };
}

/** True when the caller may write into `dir`. */
function isWritable(dir: string): boolean {
  try {
    accessSync(dir, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when a device credential (or a 9.24 session to upgrade) is stored for
 * the origin. A session file this CLEO cannot read safely (malformed, or a
 * newer format) reads as no session, with a warning naming it (T13677); a
 * write still refuses it.
 */
async function hasLocalCredential(
  apiUrl: string,
  devices: NexusDeviceStore,
  sessions: NexusTokenStore,
  warnings: CloudWarning[],
): Promise<boolean> {
  const origin = nexusOriginKey(apiUrl);
  for (const d of await devices.list()) {
    if (d instanceof UnreadableNexusDevice || d.origin !== origin) continue;
    if (d.currentBearer() !== null || d.unseal().raceCandidate) return true;
  }
  try {
    return (await sessions.get(apiUrl)) !== null;
  } catch (err) {
    if (!(err instanceof NexusCredentialsError)) throw err;
    warnings.push({ code: 'W_NEXUS_CREDENTIALS_UNREADABLE', message: err.message });
    return false;
  }
}

const REPLICATION_FLAGS = ['capture', 'seal', 'push', 'pull'] as const;

/** Missing prerequisites for this store. Never infer replication from a timestamp. */
function replicationReasons(
  store: CloudStatusSyncStream | undefined,
  attached: boolean | null,
  replicaId: string | null | undefined,
  streamId: string | undefined,
): CloudReplicationReason[] {
  const reasons: CloudReplicationReason[] = [];
  if (!store) reasons.push('store-unavailable');
  else {
    if (!store.journalInstalled) reasons.push('journal-missing');
    for (const key of REPLICATION_FLAGS) {
      if (!store.flags[key]) reasons.push(`${key}-disabled`);
      else if (store.suppressed?.includes(key)) reasons.push(`${key}-suppressed`);
    }
    if (store.reconcilePending) reasons.push('reconcile-pending');
    if (
      store.genesisCut === null ||
      !Number.isSafeInteger(store.genesisCut) ||
      store.genesisCut < 0
    )
      reasons.push('genesis-missing');
    else if (store.genesisPending) reasons.push('genesis-pending');
    if (store.stream && streamId && store.stream !== streamId) reasons.push('stream-mismatch');
    if (attached && (!replicaId || store.localReplicaId !== replicaId))
      reasons.push('replica-mismatch');
  }
  if (attached === null) reasons.push('attachment-unknown');
  else if (!attached) reasons.push('not-attached');
  return reasons;
}

/** Replication can be enabled before a single successful sync. Check this replica and head. */
function recoveryState(
  store: CloudStatusSyncStream | undefined,
  head: CloudStatusGlobalStore['stream'],
  lastSyncAt: string | null,
  reasons: readonly CloudReplicationReason[],
  remote?: NexusCloudStatus,
): CloudRecoveryStatus['state'] {
  if (!remote || !store) return 'unknown';
  const project = store.scope === 'project';
  if (
    (project && (remote.verdict !== 'ok' || remote.replica?.attachedElsewhere)) ||
    reasons.some((reason) => reason !== 'genesis-missing') ||
    !['credential.valid', 'device.registered', 'device.active'].every((id) =>
      remote.checks.some((c) => c.id === id && c.ok),
    ) ||
    (project ? remote.checks : deviceOnly(remote.checks)).some((c) => c.required && !c.ok)
  )
    return 'blocked';
  if (!head?.headCheckpointId?.trim() || reasons.includes('genesis-missing'))
    return 'missing-checkpoint';
  if (!store.stream || store.stream !== head.streamId) return 'unknown';
  if (!lastSyncAt || (project && remote.checks.some((c) => c.id === 'replica.synced' && !c.ok)))
    return 'no-confirmed-sync';
  const synced = Date.parse(lastSyncAt);
  if (
    !Number.isFinite(synced) ||
    synced > (remote.serverTime ? Date.parse(remote.serverTime) : Date.now())
  )
    return 'unknown';
  if (store.applyError) return 'apply-failed';
  if (store.incoming?.waiting) return 'incoming-waiting';
  if (
    store.unsealedOps ||
    store.held.count ||
    store.suspectTables.length ||
    Object.values(store.quarantined).some(Boolean) ||
    (store.unsentOps.known && store.unsentOps.value)
  )
    return 'local-changes';
  if (
    (project && remote.stream?.openConflicts) ||
    (store.openConflicts.known && store.openConflicts.value)
  )
    return 'conflicts';
  if (!store.unsentOps.known || !store.openConflicts.known) return 'unknown';
  // A stored genesis may legitimately have sequence zero before the first pull.
  if (
    (store.lastPulledSeq.known ? store.lastPulledSeq.value : 0) !== head.headSeq ||
    (store.lastPushedSeq.known && store.lastPushedSeq.value > head.headSeq)
  )
    return 'head-mismatch';
  return 'ready-to-verify';
}

/** Preserve settings even when the server cannot confirm either replica. */
function syncSummary(
  sync: CloudStatusSync | undefined,
  local: CloudStatusLocal,
  remote?: NexusCloudStatus,
  global?: CloudStatusGlobalStore,
): Pick<CloudStatusSummary, 'sync' | 'replicationReady' | 'replicationReasons' | 'recovery'> {
  const attached = global?.supported ? global.attached : null;
  const mine = attached
    ? global?.deviceSync?.filter((r) => r.deviceId === local.nexusDeviceId)
    : undefined;
  const projectStore = sync?.streams.find((s) => s.scope === 'project');
  const globalStore = sync?.streams.find((s) => s.scope === 'global');
  const projectReasons = replicationReasons(
    projectStore,
    remote ? remote.replica?.attached === true : null,
    remote?.replica?.replicaId,
    remote?.stream?.streamId,
  );
  const globalReasons = replicationReasons(
    globalStore,
    attached,
    global?.replicaId,
    remote ? homeStream(remote.user.id) : undefined,
  );
  if (remote) {
    // A restored local cut can outlive a server reset. Sequence zero is
    // legitimate for a genesis checkpoint before the first journal segment.
    if (!remote.stream?.headCheckpointId && !projectReasons.includes('genesis-missing'))
      projectReasons.push('genesis-missing');
    const home = global?.stream;
    if (attached && !globalReasons.includes('genesis-missing')) {
      if (
        home &&
        home.streamId !== homeStream(remote.user.id) &&
        !globalReasons.includes('stream-mismatch')
      )
        globalReasons.push('stream-mismatch');
      // Older home listings expose only the segment head. A positive
      // sequence corroborates the local cut. Zero alone proves nothing.
      if (home?.headCheckpointId === undefined) {
        if (!home?.headSeq) globalReasons.push('genesis-unverified');
      } else if (!home.headCheckpointId) globalReasons.push('genesis-missing');
    }
    if (
      !local.linkPath ||
      !remote.project?.registered ||
      remote.project.projectId !== local.projectId
    )
      projectReasons.push('not-linked');
    if (remote.checks.some((c) => c.id === 'project.writable' && !c.ok))
      projectReasons.push('read-only');
    if (
      !remote.device ||
      remote.device.deviceId !== local.nexusDeviceId ||
      remote.device.state !== 'active'
    ) {
      projectReasons.push('device-unverified');
      globalReasons.push('device-unverified');
    }
  }
  if (local.replicaBinding?.matches === false) projectReasons.push('home-mismatch');
  if (attached && mine?.length !== 1) globalReasons.push('attachment-ambiguous');
  const projectSync =
    remote?.replica?.attached &&
    !remote.replica.attachedElsewhere &&
    remote.replica.replicaId === projectStore?.localReplicaId
      ? (remote.replica.lastSyncAt ?? null)
      : null;
  const globalSync = mine?.length === 1 ? mine[0]!.lastSyncAt : null;
  return {
    sync: {
      projectFlags: projectStore?.flags ?? null,
      globalFlags: globalStore?.flags ?? null,
      globalAttached: attached,
      globalLastSyncAt: globalSync,
    },
    recovery: {
      project: {
        state: recoveryState(projectStore, remote?.stream, projectSync, projectReasons, remote),
        headSeq: remote?.stream?.headSeq ?? null,
        lastSyncAt: projectSync,
      },
      global: {
        state: recoveryState(globalStore, global?.stream, globalSync, globalReasons, remote),
        headSeq: global?.stream?.headSeq ?? null,
        lastSyncAt: globalStore?.localReplicaId === global?.replicaId ? globalSync : null,
      },
    },
    replicationReady: { project: projectReasons.length === 0, global: globalReasons.length === 0 },
    replicationReasons: { project: projectReasons, global: globalReasons },
  };
}

/** A summary with no remote facts. */
function emptySummary(
  local: CloudStatusLocal,
  sync: CloudStatusSync | undefined,
): CloudStatusSummary {
  return {
    ...syncSummary(sync, local),
    signedIn: local.signedIn,
    registered: false,
    profile: local.profile,
    linked: false,
    replicaAttached: false,
    devices: 0,
    lastPresenceAt: null,
    lastSyncAt: null,
    headSeq: null,
    openConflicts: localConflicts(sync),
    serverOpenConflicts: null,
    localOpenConflicts: localConflicts(sync),
  };
}

/** One check. */
function check(
  id: NexusCloudStatusCheck['id'],
  ok: boolean,
  required: boolean,
  detail: string,
): NexusCloudStatusCheck {
  return { id, ok, required, detail };
}

/** E2's device and credential checks. */
function deviceChecks(whoami: NexusCloudWhoami): NexusCloudStatusCheck[] {
  const d = whoami.device;
  const out = [
    check('credential.valid', true, true, `${whoami.credential.kind} credential accepted`),
    check('device.registered', d !== null, true, d ? `device ${d.deviceId}` : 'no device'),
    check('device.active', d?.state === 'active', true, `state ${d?.state ?? 'none'}`),
  ];
  if (d && d.certificate !== undefined) {
    out.push(check('device.certified', d.certificate !== null, false, 'device certificate'));
  }
  return out;
}

/** The replica row of `replicaId`, from E14's list or, when that was cut, from E15. */
async function findReplica(
  conn: NexusCloudConnection,
  projectId: string,
  replicaId: string,
  listed: readonly NexusCloudReplica[],
  truncated: boolean,
): Promise<NexusCloudReplica | null> {
  const hit = listed.find((r) => r.replicaId === replicaId);
  if (hit || !truncated) return hit ?? null;
  const all = await listNexusCloudReplicas(conn, projectId);
  return all.replicas.find((r) => r.replicaId === replicaId) ?? null;
}

/**
 * The `NexusStatus` of E3, composed from E2, E14 and E15 with the contract's
 * check rules (§4.2 E3), for a server without E3.
 *
 * @param conn - Connection.
 * @param projectId - Project to check, or `null`.
 * @param replicaId - Replica to check, or `null`.
 * @param now - Clock for presence freshness.
 * @returns The composed status.
 */
export async function composeNexusStatus(
  conn: NexusCloudConnection,
  projectId: string | null,
  replicaId: string | null,
  now: () => Date = () => new Date(),
): Promise<NexusCloudStatus> {
  const whoami = await conn.get('/v1/whoami', nexusCloudWhoamiSchema);
  const checks = deviceChecks(whoami);
  const base = { user: whoami.user, credential: whoami.credential, device: whoami.device };
  if (projectId === null) {
    return {
      ...base,
      project: null,
      replica: null,
      stream: null,
      checks,
      verdict: nexusStatusVerdict(checks),
    };
  }
  const detail = await conn.find(
    `/v1/projects/${encodeURIComponent(projectId)}`,
    nexusCloudProjectDetailSchema,
  );
  checks.push(
    check('project.registered', detail !== null, true, detail ? 'visible' : 'not visible'),
  );
  if (detail === null) {
    const project = {
      projectId,
      registered: false,
      organizationId: null,
      organizationName: null,
      role: null,
    };
    return {
      ...base,
      project,
      replica: null,
      stream: null,
      checks,
      verdict: nexusStatusVerdict(checks),
    };
  }
  const writable = detail.role === 'writer' || detail.role === 'owner';
  const writeRequired =
    whoami.credential.kind === 'device' && whoami.credential.profile === 'device';
  checks.push(check('project.writable', writable, writeRequired, `role ${detail.role}`));
  let replica: NexusCloudStatus['replica'] = null;
  if (replicaId !== null) {
    const row = await findReplica(conn, projectId, replicaId, detail.replicas, detail.truncated);
    const mine = row !== null && row.deviceId === whoami.device?.deviceId;
    replica = {
      replicaId,
      attached: mine,
      attachedElsewhere: row !== null && !mine,
      attachedAt: row?.attachedAt ?? null,
      lastSyncAt: row?.lastSyncAt ?? null,
      presenceAt: row?.presenceAt ?? null,
      lastReplicaSeq: null,
    };
    const fresh =
      replica.presenceAt !== null &&
      now().getTime() - Date.parse(replica.presenceAt) <= NEXUS_PRESENCE_FRESH_SECONDS * 1000;
    const syncOn = row?.presence?.sync?.enabled === true;
    checks.push(
      check(
        'replica.attached',
        mine,
        true,
        mine ? 'attached from this device' : row ? 'attached from another device' : 'not attached',
      ),
      check('presence.fresh', fresh, false, replica.presenceAt ?? 'no presence'),
      check(
        'replica.synced',
        replica.lastSyncAt !== null,
        syncOn,
        replica.lastSyncAt ?? 'never synced',
      ),
    );
  }
  checks.push(
    check('conflicts.none', detail.openConflicts === 0, true, `${detail.openConflicts} open`),
  );
  return {
    ...base,
    project: {
      projectId,
      registered: true,
      organizationId: detail.project.organizationId,
      organizationName: detail.project.organizationName ?? null,
      role: detail.role,
    },
    replica,
    stream: detail.stream
      ? { ...detail.stream, openConflicts: detail.openConflicts, devices: detail.devices }
      : null,
    checks,
    verdict: nexusStatusVerdict(checks),
  };
}

/** E3, or the composed status when the server has no E3. */
async function remoteStatus(
  conn: NexusCloudConnection,
  projectId: string | null,
  replicaId: string | null,
  now: (() => Date) | undefined,
  warnings: CloudWarning[],
): Promise<NexusCloudStatus> {
  const path = nexusQueryPath('/v1/status', {
    projectId: projectId ?? undefined,
    // E3 refuses a replicaId without a projectId.
    replicaId: projectId !== null && replicaId !== null ? replicaId : undefined,
  });
  const status = await conn.find(path, nexusCloudStatusSchema);
  if (status !== null) return status;
  warnings.push({
    code: W_NEXUS_STATUS_COMPOSED,
    message:
      'the server has no GET /v1/status yet; the status was composed from /v1/whoami and the project reads',
  });
  return composeNexusStatus(conn, projectId, replicaId, now);
}

/** `GET /v1/projects/:projectId/relay-link`, the part shown here. */
const relayLinkSchema = z.object({ relaySlug: z.string().nullable() });

/**
 * Say which relay project Nexus reads this project's board through (T16090).
 * Optional: it never changes the verdict, and an older server gets no check.
 */
async function addRelayLinkCheck(
  conn: NexusCloudConnection,
  status: NexusCloudStatus,
): Promise<void> {
  if (!status.project?.registered) return;
  const path = `/v1/projects/${encodeURIComponent(status.project.projectId)}/relay-link`;
  const link = await conn.find(path, relayLinkSchema).catch(() => undefined);
  if (link === null) return;
  status.checks.push(
    check(
      'project.relay-link',
      Boolean(link?.relaySlug),
      false,
      link === undefined
        ? 'could not be read'
        : link.relaySlug
          ? `served as ${link.relaySlug}`
          : 'no device serves this project yet; run cleo cloud listen in it, or choose it under Goals in Cleo Nexus',
    ),
  );
}

/** Apply the local downgrades (§4.4) to the remote verdict. */
function localVerdict(
  remote: NexusCloudStatus,
  project: NexusCloudProject | null,
  isLocal: boolean,
  replica: NexusLocalReplicaRead,
  warnings: CloudWarning[],
): CloudStatusVerdict {
  if (remote.project !== null && !remote.project.registered && !isLocal) {
    warnings.push({
      code: W_NEXUS_PROJECT_UNKNOWN,
      message: `project ${remote.project.projectId} is not registered or not visible; only the device was checked`,
    });
    return nexusStatusVerdict(deviceOnly(remote.checks));
  }
  if (!isLocal || project === null || (remote.verdict !== 'ok' && remote.verdict !== 'attention')) {
    return remote.verdict;
  }
  if (project.link === null) {
    warnings.push({
      code: W_NEXUS_NOT_LINKED_LOCALLY,
      message:
        'this project has no .cleo/nexus-link.json entry for the origin; run `cleo project link`',
    });
    return 'not-linked';
  }
  if (replica.unreadable) {
    // Unknown is not unbound: never conclude not-linked from an unreadable
    // store (W_NEXUS_REPLICA_UNREADABLE already says why).
    return 'attention';
  }
  if (replica.replicaId === null) {
    warnings.push({
      code: W_NEXUS_NO_REPLICA,
      message: "this project's store has no bound replica; run `cleo project link`",
    });
    return 'not-linked';
  }
  return remote.verdict;
}

/** The open conflicts of the project store's own log, or `null` when unknown. */
function localConflicts(sync: CloudStatusSync | undefined): number | null {
  const fact = sync?.streams.find((s) => s.scope === 'project')?.openConflicts;
  return fact?.known ? fact.value : null;
}

/**
 * The server's status with `conflicts.none` failing while this store's own
 * log holds an open conflict, which the server does not know (T16195).
 */
function withLocalConflicts(remote: NexusCloudStatus, local: number | null): NexusCloudStatus {
  if (!local) return remote;
  const server = remote.stream?.openConflicts ?? 0;
  const checks = [
    ...remote.checks.filter((c) => c.id !== 'conflicts.none'),
    check('conflicts.none', false, true, `${server} open on the server, ${local} in this store`),
  ];
  return { ...remote, checks, verdict: remote.verdict === 'ok' ? 'attention' : remote.verdict };
}

/** Whether a store's stream holds something back: never an `ok` status (T16195). */
function holdsBack(s: CloudStatusSyncStream | undefined): boolean {
  return (
    s !== undefined &&
    (!!s.applyError ||
      !!s.incoming?.waiting ||
      s.held.count > 0 ||
      (s.openConflicts.known && s.openConflicts.value > 0))
  );
}

/** Warning code: Cleo Nexus retired this machine's copy of a stream (T16797). */
export const W_NEXUS_REPLICA_RETIRED = 'W_NEXUS_REPLICA_RETIRED';

/**
 * What Cleo Nexus takes no more from this machine's stores, each with the reason, since when, and the
 * way on (T16797): a refused snapshot, or a retired copy.
 */
async function refusals(
  opts: NexusCloudStatusOptions,
  remote: NexusCloudStatus,
  apiUrl: string,
  global: CloudStatusGlobalStore,
  stores: ReadonlyArray<{ readonly streamId: string; readonly root: string }>,
  warnings: CloudWarning[],
): Promise<CloudWarning[]> {
  const { filesMissingWarning, NexusVaultState, snapshotRefusedWarning } = await import(
    './nexus-vault-state.js'
  );
  const state = opts.vaultState ?? new NexusVaultState();
  const out: CloudWarning[] = [];
  if (existsSync(state.path)) {
    for (const s of stores) {
      const synced = state.stream(apiUrl, remote.user.id, s.streamId, s.root);
      const refused = snapshotRefusedWarning(synced);
      if (refused !== null) out.push(refused);
      // Told, but nothing is refused: the verdict stays (T16798).
      const missing = filesMissingWarning(
        synced,
        s.streamId.startsWith('home:') ? 'global' : 'project',
      );
      if (missing !== null) warnings.push(missing);
    }
  }
  for (const [scope, r] of [
    ['project', remote.replica],
    ['global', global],
  ] as const) {
    if (!r?.retiredAt) continue;
    const { RETIRED_REMEDY } = await import('./nexus-vault.js');
    out.push({
      code: W_NEXUS_REPLICA_RETIRED,
      message: `Cleo Nexus retired this ${scope} store (replica ${r.replicaId}) and takes nothing from it since ${r.retiredAt}. ${RETIRED_REMEDY[scope]}`,
    });
  }
  return out;
}

/** The summary of a remote status. */
function summaryOf(
  remote: NexusCloudStatus,
  local: CloudStatusLocal,
  project: NexusCloudProject | null,
  isLocal: boolean,
  sync: CloudStatusSync | undefined,
  global: CloudStatusGlobalStore,
): CloudStatusSummary {
  const ok = (id: NexusCloudStatusCheck['id']): boolean =>
    remote.checks.some((c) => c.id === id && c.ok);
  const registeredRemotely = remote.project?.registered === true;
  const serverOpenConflicts = remote.stream?.openConflicts ?? null;
  const localOpenConflicts = localConflicts(sync);
  return {
    signedIn: true,
    registered: ok('device.registered') && ok('device.active'),
    profile: remote.credential.profile ?? local.profile,
    linked: registeredRemotely && (!isLocal || (project?.link ?? null) !== null),
    replicaAttached: remote.replica?.attached === true,
    devices: remote.stream?.devices.active ?? 0,
    lastPresenceAt: remote.replica?.presenceAt ?? null,
    lastSyncAt: remote.replica?.lastSyncAt ?? null,
    ...syncSummary(sync, local, remote, global),
    headSeq: remote.stream?.headSeq ?? null,
    openConflicts:
      serverOpenConflicts === null && localOpenConflicts === null
        ? null
        : Math.max(serverOpenConflicts ?? 0, localOpenConflicts ?? 0),
    serverOpenConflicts,
    localOpenConflicts,
  };
}

/**
 * `cleo cloud status [--project <id>]`.
 *
 * @param opts - Project, API URL, stores and test overrides.
 * @returns The verdict, summary, local and remote facts, and warnings.
 * @throws {NexusCloudOfflineError} `E_NEXUS_UNREACHABLE` when the server does not answer.
 * @throws {NexusAccountError} `E_NEXUS_DEVICE_REQUIRED`, `E_NEXUS_ACCOUNT_AMBIGUOUS`,
 *   or a mapped API refusal (§4.0.4).
 */
export async function getNexusCloudStatus(
  opts: NexusCloudStatusOptions = {},
): Promise<CloudStatusResult> {
  assertNexusCloudDeviceMode();
  const apiUrl = resolveNexusApiUrl(opts.apiUrl);
  const devices = opts.deviceStore ?? new NexusDeviceStore();
  const sessions = opts.store ?? new FileNexusTokenStore();
  const warnings: CloudWarning[] = [];
  const project = currentNexusCloudProject(apiUrl, opts.projectRoot);
  const projectHere = project ? (project.link?.remoteProjectId ?? project.projectId) : null;
  const isLocal =
    project !== null &&
    (opts.projectId === undefined ||
      opts.projectId === project.projectId ||
      opts.projectId === project.link?.remoteProjectId);
  // The current project (bare, or named by its local or remote id) is asked
  // about by its linked remote id, like the bare command.
  const projectId = isLocal ? projectHere : (opts.projectId ?? null);
  let replica: NexusLocalReplicaRead = { replicaId: null, unreadable: false, warning: null };
  let retiredReplicas: CloudStatusLocal['retiredReplicas'] = [];
  if (isLocal && project !== null) {
    replica = await readNexusLocalReplicaId(project.root);
    if (replica.warning) warnings.push(replica.warning);
    retiredReplicas = await retiredReplicasOfProject(project.root);
  }
  const replicaId = replica.replicaId;
  // T12998: the local sync journal, read on every path (signed in or not,
  // online or offline). The current project's store only when it is the
  // project asked about.
  const projectStreamId =
    isLocal && project?.link
      ? project.link.streamId || projectStream(project.link.remoteProjectId)
      : null;
  const sync = await readCloudSyncStatus(
    isLocal && project !== null ? project.root : null,
    projectStreamId,
    warnings,
  );
  const withSync = sync === undefined ? {} : { sync };
  // T13468: a failed automatic sync shows here once, until one succeeds.
  const { autoSyncWarning } = await import('./auto-sync.js');
  // A replica mismatch still has a link. A disabled store has no current
  // automatic attempt to report, even if it failed before it was turned off.
  const active: string[] = [];
  for (const store of sync?.streams ?? []) {
    const enabled = (['push', 'pull'] as const).some(
      (key) => store.flags[key] && !store.suppressed?.includes(key),
    );
    if (!enabled) continue;
    if (store.scope === 'global') active.push('global');
    else if (projectStreamId) active.push(projectStreamId);
  }
  const autoSync = autoSyncWarning(undefined, active, apiUrl);
  if (autoSync) warnings.push(autoSync);
  // T13602: say so when a test runner or CI suppresses the background sync.
  const { autoSyncSuppressedWarning } = await import('./auto-sync-command.js');
  const suppressed = autoSyncSuppressedWarning();
  if (suppressed) warnings.push(suppressed);
  const local: CloudStatusLocal = {
    apiUrl,
    signedIn: false,
    nexusDeviceId: null,
    profile: null,
    projectId,
    replicaId,
    ...(replica.replicaBinding ? { replicaBinding: replica.replicaBinding } : {}),
    retiredReplicas,
    linkPath: isLocal && project?.link ? project.linkPath : null,
    credentialsPath: devices.location,
  };
  // The hold as Cleo Nexus reports it, else as this store remembers it (T16382).
  const { holdInForce, syncHoldAnswer, W_SYNC_HELD } = await import('./sync-hold.js');
  const { syncHoldLine } = await import('../store/sync/hold.js');
  const warnOfHold = (answer: SyncHoldAnswer): void => {
    const store = sync?.streams.find((st) => st.scope === 'project');
    const hold = store ? holdInForce(answer, store.hold ?? null) : null;
    if (!store || hold === null || warnings.some((w) => w.code === W_SYNC_HELD)) return;
    warnings.push({
      code: W_SYNC_HELD,
      message: syncHoldLine(hold, {
        ...(store.unsentOps.known ? { unsent: store.unsentOps.value } : {}),
        pulling: store.flags.pull && !store.suppressed?.includes('pull'),
      }),
    });
  };
  const notSignedIn = (): CloudStatusResult => {
    warnOfHold('unanswered');
    return {
      verdict: 'not-signed-in',
      connectionVerdict: 'not-signed-in',
      summary: emptySummary(local, sync),
      local,
      remote: null,
      ...withSync,
      warnings,
    };
  };
  if (!(await hasLocalCredential(apiUrl, devices, sessions, warnings))) return notSignedIn();
  try {
    const conn = await connectNexusCloud({
      ...opts,
      apiUrl,
      deviceStore: devices,
      store: sessions,
    });
    warnings.push(...conn.warnings);
    local.signedIn = true;
    local.nexusDeviceId = conn.device.deviceId;
    local.profile = conn.device.unseal().current?.profile ?? null;
    // T15015: a signed-in host whose AgentMBX is not linked says so, with the repair.
    const agentMbx = import('./agentmbx-link-status.js')
      .then((m) => m.readAgentMbxLinkStatus({ apiUrl, signedIn: true }))
      .catch(() => null);
    const remote = await remoteStatus(conn, projectId, replicaId, opts.now, warnings);
    warnOfHold(syncHoldAnswer(remote));
    await addRelayLinkCheck(conn, remote);
    const agentMbxWarning = (await agentMbx)?.warning;
    if (agentMbxWarning) warnings.push(agentMbxWarning);
    const connectionVerdict = localVerdict(remote, project, isLocal, replica, warnings);
    const holders =
      projectId !== null && remote.project?.registered === true
        ? await holdersOf(
            conn,
            projectId,
            new Set(retiredReplicas.map((x) => x.replicaId)),
            opts.now ?? (() => new Date()),
            warnings,
          )
        : undefined;
    const global = await globalStoreOf(conn, warnings);
    const serverFacts: ServerStreamFacts[] = [];
    if (remote.stream) {
      serverFacts.push({
        streamId: remote.stream.streamId,
        headSeq: remote.stream.headSeq,
        ...(holders
          ? {
              devices: holders.map((h) => ({
                deviceId: h.deviceId,
                lastSyncAt: h.lastSyncAt ?? null,
              })),
            }
          : {}),
      });
    }
    if (global.stream) {
      serverFacts.push({
        streamId: global.stream.streamId,
        headSeq: global.stream.headSeq,
        ...(global.deviceSync ? { devices: global.deviceSync } : {}),
      });
    }
    const summary = summaryOf(remote, local, project, isLocal, sync, global);
    const globalHoldsBack =
      global.attached && holdsBack(sync?.streams.find((s) => s.scope === 'global'));
    const refused = await refusals(
      opts,
      remote,
      apiUrl,
      global,
      [
        ...(project !== null && projectStreamId
          ? [{ streamId: projectStreamId, root: project.root }]
          : []),
        { streamId: homeStream(remote.user.id), root: getCleoHome() },
      ],
      warnings,
    );
    warnings.push(...refused);
    const verdict =
      connectionVerdict === 'ok' &&
      (refused.length > 0 ||
        globalHoldsBack ||
        (isLocal && summary.recovery.project.state !== 'ready-to-verify'))
        ? 'attention'
        : connectionVerdict;
    if (connectionVerdict === 'ok') {
      const blocked = (['project', 'global'] as const).filter(
        (scope) => !summary.replicationReady[scope],
      );
      if (blocked.length)
        warnings.push({
          code: 'W_NEXUS_REPLICATION_NOT_READY',
          message: `Connection verified. Replication not ready for ${blocked.join(' and ')}. See summary.replicationReasons.`,
        });
    }
    return {
      verdict,
      connectionVerdict,
      summary,
      local,
      remote: withLocalConflicts(remote, summary.localOpenConflicts ?? null),
      global,
      ...(sync === undefined ? {} : { sync: withServerFacts(sync, serverFacts) }),
      ...(holders !== undefined ? { holders } : {}),
      warnings,
    };
  } catch (err) {
    if (
      err instanceof NexusAccountError &&
      err.code === 'E_NEXUS_NOT_SIGNED_IN' &&
      !local.signedIn
    ) {
      return notSignedIn();
    }
    if (err instanceof NexusAccountError && err.code === 'E_NEXUS_UNREACHABLE') {
      warnOfHold('unanswered');
      throw new NexusCloudOfflineError(
        err.message,
        { local, summary: emptySummary(local, sync), warnings, ...withSync },
        err.fix,
      );
    }
    throw err;
  }
}

/**
 * This device's global store (the main brain) on the account's home stream
 * (T12952): attached or not, its presence, and how many devices attach one.
 * A server without the home-replica endpoints yields `supported: false`.
 */
async function globalStoreOf(
  conn: NexusCloudConnection,
  warnings: CloudWarning[],
): Promise<CloudStatusGlobalStore> {
  try {
    const list = await conn.find('/v1/account/home/replicas', nexusHomeReplicaListSchema);
    if (list === null) {
      return { supported: false, attached: false, replicaId: null, presenceAt: null, devices: 0 };
    }
    const here = list.replicas.filter((r) => r.deviceId === conn.device.deviceId);
    const mine = here.find((r) => !r.retiredAt) ?? here[0] ?? null;
    if (mine === null) {
      warnings.push({
        code: 'W_NEXUS_GLOBAL_NOT_ATTACHED',
        message:
          "this device's global store is not attached to the account; run `cleo login nexus`",
      });
    }
    return {
      supported: true,
      attached: mine !== null,
      replicaId: mine?.replicaId ?? null,
      presenceAt: mine?.presenceAt ?? null,
      ...(mine?.retiredAt ? { retiredAt: mine.retiredAt } : {}),
      devices: new Set(list.replicas.map((r) => r.deviceId)).size,
      stream: list.stream ?? null,
      deviceSync: list.replicas.map((r) => ({
        deviceId: r.deviceId,
        lastSyncAt: r.lastSyncAt ?? null,
      })),
    };
  } catch (err) {
    warnings.push({
      code: 'W_NEXUS_GLOBAL_UNREADABLE',
      message: `could not read the global store attachments: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { supported: false, attached: false, replicaId: null, presenceAt: null, devices: 0 };
  }
}
