/**
 * Replica identity: binding a store file to its replica, and rebinding a
 * copy (journal spec §1.5, H3, N5, N6).
 *
 * A replica is one physical store file, not a machine: a worktree copy or a
 * restored file is a separate replica. The binding is
 * `(st_ino, st_birthtime, nonce)` plus the stable device id and the device
 * registry's high-water mark. `st_dev` is NOT used: external volumes, OS
 * updates, overlay and network mounts renumber it.
 *
 * Birthtime (N5): a birthtime of 0, or one equal to the ctime at bind (the
 * libuv fallback where the filesystem has no birthtime), is stored as NULL,
 * and birthtimes are compared only when both are non-NULL.
 *
 * The open pass rebinds when:
 * - `file-identity`: the inode differs, or both birthtimes are known and
 *   differ (a copy, `VACUUM INTO` output, a restore to a new file);
 * - `foreign-device`: the store was bound on another device. A different
 *   CLEO home alone cannot establish that on an ordinary open (T15236);
 * - `nonce-mismatch`: this device registered the replica id with another
 *   nonce;
 * - `rollback`: for some stream the store's persisted `replicaSeq` is below
 *   the registry's hwm (a restore into the same inode, e.g. `.backup()`).
 * A store missing from the registry is re-registered, never rebound for that
 * alone (N6). The server's "seq exists, hash differs" answer is the authority
 * behind that; S4 reports it through {@link rebindReplica}.
 *
 * A rebind retires the old row, mints a new replica id and nonce, carries the
 * clock forward, marks the old replica's live captures and sealed
 * transactions `inherited` (T12753, {@link markInheritedRows}), and runs the
 * registered {@link RebindHook}s in the same transaction. Discarding the pull
 * cursor, pausing push, the reconcile and the signed retire transaction
 * arrive with those tables (S4); they plug in as hooks.
 *
 * {@link syncOpenPass} is behind the store-level `sync.*` flags: with every
 * flag off it reads and writes nothing. The one exception is
 * {@link ensureProjectReplica}, which `cleo project link` calls to bind the
 * project store with every flag still off (device contract §3.7).
 *
 * @task T12342
 * @module store/sync/replica
 */

import { createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectReplicaBinding } from '@cleocode/contracts/nexus-cloud.js';
import {
  canonicalizePath,
  getCleoHome,
  getDefaultCleoHome,
  resolveLegacyCleoDir,
  resolveSyncReplicaRegistryPath,
} from '@cleocode/paths';
import { uuidv7 } from '../../cloud/uuidv7.js';
import { getStableDeviceId } from '../../llm/stable-device-id.js';
import { DEVICE_ONLY_TABLES } from '../table-classification.js';
import { storeOutsideTestIsolation } from '../worktree-build-guard.js';
import {
  clockHealDue,
  healClock,
  loadClock,
  storeClock,
  withImmediateTransaction,
} from './clock-store.js';
import { anySyncFlagOn } from './flags.js';
import { encodeHlc } from './hlc.js';
import { markInheritedRows } from './inherit.js';
import {
  ReplicaRegistry,
  type ReplicaRegistryEntry,
  readDeviceRegistry,
} from './replica-registry.js';
import { ensureSyncSchema, hasTable, putSyncMeta, syncSchemaPending } from './schema.js';

/** Which store a replica is. */
export type ReplicaScope = 'project' | 'global';

/**
 * How an open treats sync (§1.5). `off` for every non-canonical open
 * (backups, snapshots, scratch copies, bundle staging): nothing is read or
 * written. `live` for the canonical project and global stores. `test` for a
 * scratch-bound replica that must never touch the device registry: the
 * caller passes its own registry.
 */
export type SyncOpenMode = 'off' | 'live' | 'test';

/** Why a store was rebound. */
export type RebindReason =
  | 'file-identity'
  | 'foreign-device'
  | 'nonce-mismatch'
  | 'rollback'
  | 'server-seq-conflict'
  /**
   * The Nexus device that held this replica was revoked and the same user
   * re-enrolled this machine: the server never re-pins a replica, so the
   * store takes a new id (device contract §3.7, R6).
   */
  | 'device-reenrolled'
  /**
   * A vault restore or pull placed a snapshot at this store's path: a new
   * file holding another device's data, or this store rolled back (§1.5
   * rules 1 and 3). The old replica is retired at the same path, so it is a
   * retire candidate for S4, unlike a copy (T13109).
   */
  | 'vault-restore'
  /**
   * Undo reached its budget while the replica could not reach the stream
   * (§3.5 Rule 2, D5): the next pull to head rebinds, reconciles and retires
   * the old id (T13278).
   */
  | 'undo-budget';

/** What `stat` reports about a store file, in nanoseconds. */
export interface FileStat {
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
  readonly ctimeNs: bigint;
}

/** Reads a file's stat. Injectable so tests can simulate filesystems. */
export type StatFn = (path: string) => FileStat;

/** The part of a file's identity the binding compares. */
export interface FileIdentity {
  readonly ino: bigint;
  /** Birthtime in ns, or null when unknown (N5). */
  readonly birth: bigint | null;
}

/** A `_sync_replica` row. */
export interface ReplicaRow {
  readonly replicaId: string;
  readonly scope: ReplicaScope;
  readonly nonce: string;
  readonly deviceId: string;
  readonly fileIno: bigint;
  readonly fileBirth: bigint | null;
  readonly boundAt: string;
  readonly boundWhy: string;
  readonly retiredAt: string | null;
  readonly successor: string | null;
}

/** Context handed to a {@link RebindHook}. */
export interface RebindContext {
  readonly previous: ReplicaRow;
  readonly current: ReplicaRow;
  readonly reasons: readonly RebindReason[];
}

/**
 * Runs inside the rebind transaction, after the new replica is bound and the
 * old replica's outbox rows are marked inherited. S4 registers the hooks that
 * mark unpushed segments, discard the cursor and pause push. A throw rolls the
 * whole rebind back.
 */
export type RebindHook = (db: DatabaseSync, ctx: RebindContext) => void;

const rebindHooks: RebindHook[] = [];

/**
 * Register a hook that runs on every rebind.
 *
 * @returns A function that unregisters it.
 */
export function registerRebindHook(hook: RebindHook): () => void {
  rebindHooks.push(hook);
  return () => {
    const i = rebindHooks.indexOf(hook);
    if (i >= 0) rebindHooks.splice(i, 1);
  };
}

/** `fs.statSync` in bigint mode. */
export const defaultStat: StatFn = (path) => {
  const s = statSync(path, { bigint: true });
  return { ino: s.ino, birthtimeNs: s.birthtimeNs, ctimeNs: s.ctimeNs };
};

/**
 * The binding identity of a store file. A birthtime of 0 or equal to the
 * ctime is the filesystem saying "unknown", so it reads as null (N5).
 */
export function fileIdentity(path: string, stat: StatFn = defaultStat): FileIdentity {
  const s = stat(path);
  const birth = s.birthtimeNs === 0n || s.birthtimeNs === s.ctimeNs ? null : s.birthtimeNs;
  return { ino: s.ino, birth };
}

function rowFrom(r: Record<string, unknown>): ReplicaRow {
  return {
    replicaId: String(r.replica_id),
    scope: r.scope as ReplicaScope,
    nonce: String(r.nonce),
    deviceId: String(r.device_id),
    fileIno: BigInt(r.file_ino as bigint | number),
    fileBirth: r.file_birth === null ? null : BigInt(r.file_birth as bigint | number),
    boundAt: String(r.bound_at),
    boundWhy: String(r.bound_why),
    retiredAt: r.retired_at === null ? null : String(r.retired_at),
    successor: r.successor === null ? null : String(r.successor),
  };
}

/** The active (not retired) replica of a store, if bound. Read-only. */
export function activeReplica(db: DatabaseSync, scope: ReplicaScope): ReplicaRow | undefined {
  if (!hasTable(db, '_sync_replica')) return undefined;
  const stmt = db.prepare(
    'SELECT * FROM _sync_replica WHERE scope = ? AND retired_at IS NULL ORDER BY bound_at DESC LIMIT 1',
  );
  stmt.setReadBigInts(true);
  const r = stmt.get(scope) as Record<string, unknown> | undefined;
  return r ? rowFrom(r) : undefined;
}

/**
 * The active replica id of `scope` in the store at `dbPath`, read without
 * binding or migrating anything: a read-only open, `null` when the store or
 * its replica table does not exist yet (T12336: vault reads never write).
 *
 * @param dbPath - The `cleo.db` file.
 * @param scope - Which replica to read.
 * @returns The replica id, or `null`.
 */
export async function readActiveReplicaId(
  dbPath: string,
  scope: ReplicaScope,
): Promise<string | null> {
  if (!existsSync(dbPath)) return null;
  const { openNativeDatabase } = await import('../sqlite-native.js');
  const db = openNativeDatabase(dbPath, { readonly: true, enableWal: false });
  try {
    return activeReplica(db, scope)?.replicaId ?? null;
  } finally {
    db.close();
  }
}

/**
 * `_sync_meta` key of a retirement the open pass owes the stream (T13337): a
 * rollback or cross-filesystem-move rebind recorded it in the rebind's own
 * transaction, and `settleRetireDue` (store/sync/rebind.ts) turns it into the
 * signed `retire` transaction and the pending server rebind.
 */
export const RETIRE_DUE_KEY = 'sync.retire_due';

/** The value of {@link RETIRE_DUE_KEY}. */
export interface RetireDue {
  /** The retired replica. */
  readonly from: string;
  /** Its successor. */
  readonly to: string;
  readonly scope: ReplicaScope;
  readonly reasons: readonly RebindReason[];
  /**
   * The highest replicaSeq of `from` persisted per stream, by the store or
   * the device registry (which outlives a rollback): every segment of it the
   * server can hold is at or below this.
   */
  readonly hwm: Readonly<Record<string, number>>;
  /** When the store rebound. */
  readonly at: string;
}

/**
 * `_sync_meta` key of the copy reconcile a rebind owes (§1.5 N7,
 * T13335): every rebind the open pass makes (a copy, a move, a rollback,
 * another device's store) and any device re-enrolment with outstanding
 * edits record `{from, to, at}` in the same transaction, discard the
 * inherited pull cursor and pause push. The
 * reconcile against a restored checkpoint pulled to head
 * (`store/sync/reconcile-copy.ts`) clears it.
 */
export const RECONCILE_DUE_KEY = 'sync.reconcile_due';

/** The value of {@link RECONCILE_DUE_KEY}. */
export interface ReconcileDue {
  /** The retired replica, whose unsent changes are inherited. */
  readonly from: string;
  /** The replica the store is bound to now. */
  readonly to: string;
  readonly scope: ReplicaScope;
  /** When the store rebound. */
  readonly at: string;
}

/**
 * The copy reconcile the store still owes, or null. Read-only.
 *
 * @param db - The store.
 * @returns The due reconcile, or null.
 */
export function reconcileDue(db: DatabaseSync): ReconcileDue | null {
  if (!hasTable(db, '_sync_meta')) return null;
  const row = db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(RECONCILE_DUE_KEY) as
    | { value: string }
    | undefined;
  return row ? (JSON.parse(row.value) as ReconcileDue) : null;
}

/**
 * Whether an open-pass rebind retires the old replica (§1.5 "Retirement",
 * T13337): a rollback of the same file (rule 3), or a cross-filesystem move
 * (rule 1 with the registry's old path gone). A copy (its original still at
 * the registry's path), a nonce mismatch or another device's store retires
 * nothing: the original replica is still live.
 *
 * @param reasons - Why the store rebinds.
 * @param entry - The device registry's entry for the old replica, if any.
 * @param realpath - The store file's real path now.
 * @param exists - Whether a path exists (injectable for tests).
 * @returns True when the rebind must retire the old replica.
 */
export function rebindRetires(
  reasons: readonly RebindReason[],
  entry: ReplicaRegistryEntry | undefined,
  realpath: string,
  exists: (path: string) => boolean = existsSync,
): boolean {
  if (reasons.includes('foreign-device') || reasons.includes('nonce-mismatch')) return false;
  if (reasons.includes('rollback')) return true;
  return (
    reasons.includes('file-identity') &&
    entry !== undefined &&
    entry.dbRealpath !== realpath &&
    !exists(entry.dbRealpath)
  );
}

/**
 * The retirement the open pass still owes, or null. Read-only.
 *
 * @param db - The store.
 * @returns The due retirement, or null.
 */
export function retireDue(db: DatabaseSync): RetireDue | null {
  if (!hasTable(db, '_sync_meta')) return null;
  const row = db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(RETIRE_DUE_KEY) as
    | { value: string }
    | undefined;
  return row ? (JSON.parse(row.value) as RetireDue) : null;
}

/** Every replica row of a store, oldest first. Read-only. */
export function listReplicas(db: DatabaseSync): ReplicaRow[] {
  if (!hasTable(db, '_sync_replica')) return [];
  const stmt = db.prepare('SELECT * FROM _sync_replica ORDER BY bound_at, replica_id');
  stmt.setReadBigInts(true);
  return (stmt.all() as Array<Record<string, unknown>>).map(rowFrom);
}

const SEQ_PREFIX = 'seq:';

/**
 * The store-side high-water mark: the last `replicaSeq` this store persisted
 * per stream for a replica. Read-only.
 */
export function storeHwm(db: DatabaseSync, replicaId: string): Record<string, number> {
  if (!hasTable(db, '_sync_meta')) return {};
  const prefix = `${SEQ_PREFIX}${replicaId}:`;
  const rows = db
    .prepare('SELECT key, value FROM _sync_meta WHERE key >= ? AND key < ?')
    .all(prefix, `${prefix}￿`) as Array<{ key: string; value: string }>;
  return Object.fromEntries(rows.map((r) => [r.key.slice(prefix.length), Number(r.value)]));
}

/**
 * Record, in the caller's transaction, that a segment with `seq` was
 * persisted for `stream`. S4 calls this in the segment-persist transaction,
 * then {@link ReplicaRegistry.advanceHwm} after it commits. The value only
 * moves up.
 */
export function persistStoreSeq(
  db: DatabaseSync,
  replicaId: string,
  stream: string,
  seq: number,
  now: Date = new Date(),
): void {
  // @sync-invariant none:local-only programming-error guard on this store's replica sequence
  if (!db.isTransaction) throw new Error('persistStoreSeq must run inside a transaction');
  // @sync-invariant none:local-only a malformed local replica sequence is refused; machine-local bookkeeping
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error(`invalid replicaSeq ${seq}`);
  db.prepare(
    'INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at ' +
      'WHERE CAST(excluded.value AS INTEGER) > CAST(_sync_meta.value AS INTEGER)',
  ).run(`${SEQ_PREFIX}${replicaId}:${stream}`, String(seq), now.toISOString());
}

/**
 * Why a bound store must rebind, if at all. Pure.
 *
 * @param row - The store's active replica row.
 * @param identity - The file's identity now.
 * @param deviceId - This device.
 * @param entry - This device's registry entry for the replica, if any.
 * @param hwm - The store-side hwm for the replica ({@link storeHwm}).
 */
export function rebindReasons(
  row: ReplicaRow,
  identity: FileIdentity,
  deviceId: string,
  entry: ReplicaRegistryEntry | undefined,
  hwm: Readonly<Record<string, number>>,
): RebindReason[] {
  const out: RebindReason[] = [];
  const birthDiffers =
    row.fileBirth !== null && identity.birth !== null && row.fileBirth !== identity.birth;
  if (row.fileIno !== identity.ino || birthDiffers) out.push('file-identity');
  if (row.deviceId !== deviceId) out.push('foreign-device');
  if (entry && entry.nonce !== row.nonce) out.push('nonce-mismatch');
  if (entry && Object.entries(entry.hwm).some(([stream, seq]) => (hwm[stream] ?? 0) < seq)) {
    out.push('rollback');
  }
  return out;
}

const HOME_PREFIX = 'sync.binding_home:';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function registryHasProject(registryPath: string, row: ReplicaRow, realpath: string): boolean {
  const { replicas } = new ReplicaRegistry(registryPath, row.deviceId).read();
  const project = Object.hasOwn(replicas, row.replicaId) ? replicas[row.replicaId] : undefined;
  return (
    project?.scope === 'project' &&
    !project.retiredAt &&
    project.nonce === row.nonce &&
    project.dbRealpath === realpath
  );
}

function linkedDevicesForReplica(
  dbRealpath: string,
  replicaId: string,
): Array<{ origin: string; nexusDeviceId: string }> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dirname(dbRealpath), 'nexus-link.json'), 'utf8'));
  } catch {
    return [];
  }
  if (!isPlainRecord(raw) || raw.version !== 1 || !isPlainRecord(raw.links)) return [];
  const out: Array<{ origin: string; nexusDeviceId: string }> = [];
  for (const [originKey, entry] of Object.entries(raw.links)) {
    if (
      !isPlainRecord(entry) ||
      entry.replicaId !== replicaId ||
      typeof entry.nexusDeviceId !== 'string' ||
      entry.nexusDeviceId.length === 0
    ) {
      continue;
    }
    try {
      out.push({ origin: new URL(originKey).origin, nexusDeviceId: entry.nexusDeviceId });
    } catch {
      /* ignore malformed origin keys */
    }
  }
  return out;
}

function readSecretKeyFile(filePath: string): Buffer | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size !== 32) return null;
    if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o600) return null;
    const bytes = readFileSync(filePath);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

function readHomeHmacKey(realHome: string): Buffer | null {
  const machineKey = readSecretKeyFile(join(realHome, 'machine-key'));
  const globalSalt = readSecretKeyFile(join(realHome, 'global-salt'));
  return machineKey && globalSalt ? Buffer.concat([machineKey, globalSalt]) : null;
}

function openSealedLeaf(ciphertext: string, key: Buffer, associatedData: string): boolean {
  const packed = Buffer.from(ciphertext, 'base64');
  // Global ciphertext framing (crypto/credentials.ts): version(1)=0x01 || iv(12) || ct || tag(16).
  if (packed.length < 29 || packed[0] !== 0x01) return false;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, packed.subarray(1, 13), {
      authTagLength: 16,
    });
    decipher.setAAD(Buffer.from(associatedData, 'utf8'));
    decipher.setAuthTag(packed.subarray(packed.length - 16));
    decipher.update(packed.subarray(13, packed.length - 16));
    decipher.final();
    return true;
  } catch {
    return false;
  }
}

function entryOpensWithMaterial(
  origin: string,
  userId: string,
  entry: Record<string, unknown>,
  hmacKey: Buffer,
): boolean {
  const leaves: Array<[string, string]> = [];
  const add = (val: unknown, fieldPath: string): void => {
    if (typeof val === 'string') leaves.push([val, fieldPath]);
  };
  if (isPlainRecord(entry.keys)) {
    if (isPlainRecord(entry.keys.encryption)) {
      add(entry.keys.encryption.privateKey, 'keys.encryption.privateKey');
    }
    if (isPlainRecord(entry.keys.signing)) {
      add(entry.keys.signing.privateKey, 'keys.signing.privateKey');
    }
  }
  if (isPlainRecord(entry.current)) add(entry.current.token, 'current.token');
  if (isPlainRecord(entry.pending)) add(entry.pending.token, 'pending.token');
  if (isPlainRecord(entry.raceCandidate)) add(entry.raceCandidate.token, 'raceCandidate.token');
  for (const slot of ['pendingSignOut', 'pendingRevoke'] as const) {
    const pendingEnd = entry[slot];
    if (isPlainRecord(pendingEnd) && Array.isArray(pendingEnd.credentials)) {
      for (let i = 0; i < pendingEnd.credentials.length; i++) {
        const cred = pendingEnd.credentials[i];
        if (isPlainRecord(cred)) add(cred.token, `${slot}.credentials.${i}.token`);
      }
    }
  }
  if (leaves.length === 0) return false;
  const key = createHmac('sha256', hmacKey)
    .update(`nexus-device:${JSON.stringify([origin, userId])}`)
    .digest();
  return leaves.every(([cipher, fieldPath]) => openSealedLeaf(cipher, key, fieldPath));
}

function homeOwnsNexusDevice(
  realHome: string,
  linked: ReadonlyArray<{ origin: string; nexusDeviceId: string }>,
): boolean {
  const devicePath = join(realHome, 'nexus-device.json');
  if (storeOutsideTestIsolation(devicePath)) return false;
  let parsed: unknown;
  try {
    if (!lstatSync(devicePath).isFile()) return false;
    parsed = JSON.parse(readFileSync(devicePath, 'utf8'));
  } catch {
    return false;
  }
  const hmacKey = readHomeHmacKey(realHome);
  if (
    hmacKey === null ||
    !isPlainRecord(parsed) ||
    parsed.version !== 1 ||
    !isPlainRecord(parsed.devices)
  ) {
    return false;
  }
  for (const { origin, nexusDeviceId } of linked) {
    const users = Object.hasOwn(parsed.devices, origin) ? parsed.devices[origin] : undefined;
    if (!isPlainRecord(users)) continue;
    for (const [userId, entry] of Object.entries(users)) {
      if (
        isPlainRecord(entry) &&
        entry.deviceId === nexusDeviceId &&
        entryOpensWithMaterial(origin, userId, entry, hmacKey)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Before binding_home, only local project-to-home evidence can attribute a
 * legacy replica. Off Linux the registry itself is per-home; in shared XDG
 * state the registry must witness the project replica and the project's link
 * must match a sealed Nexus device owned by one known home (never a global
 * replica entry in shared state, which another home can register after copying
 * device-id).
 */
function legacyBindingHome(row: ReplicaRow, realpath: string, currentHome: string): string | null {
  const candidates = [currentHome, resolveLegacyCleoDir(), getDefaultCleoHome()];
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const owners = new Set<string>();
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const path = resolveSyncReplicaRegistryPath(row.deviceId, candidate);
      if (seen.has(path) || storeOutsideTestIsolation(path)) continue;
      seen.add(path);
      if (registryHasProject(path, row, realpath)) {
        owners.add(canonicalizePath(candidate));
      }
    }
    return owners.size === 1 ? ([...owners][0] ?? null) : null;
  }
  const registryPath = resolveSyncReplicaRegistryPath(row.deviceId);
  if (storeOutsideTestIsolation(registryPath) || !registryHasProject(registryPath, row, realpath)) {
    return null;
  }
  const linked = linkedDevicesForReplica(realpath, row.replicaId);
  if (linked.length === 0) return null;
  const owners = new Set<string>();
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const realHome = canonicalizePath(candidate);
    if (seen.has(realHome)) continue;
    seen.add(realHome);
    if (homeOwnsNexusDevice(realHome, linked)) owners.add(realHome);
  }
  return owners.size === 1 ? ([...owners][0] ?? null) : null;
}

/**
 * How many rows of tables that never leave the device wait in the outbox of the
 * active replica, left by an older release: sealed, or in a segment the server
 * has not confirmed. While there are any the store must keep
 * its replica id (T16694; T16747 brings the way out).
 *
 * @param db - The store.
 * @param scope - Its scope.
 * @returns The number of rows.
 */
export function unsentDeviceOnlyRows(db: DatabaseSync, scope: ReplicaScope): number {
  const tables = ['_sync_op', '_sync_txn', '_sync_replica', '_sync_segment', '_sync_segment_txn'];
  if (!tables.every((t) => hasTable(db, t))) return 0;
  const { n } = db
    .prepare(
      `SELECT count(*) AS n FROM (SELECT DISTINCT o.tbl, o.uid FROM _sync_op o
         JOIN _sync_txn t ON t.txn = o.txn
        WHERE o.tbl IN (SELECT value FROM json_each(?))
          AND t.replica = (SELECT replica_id FROM _sync_replica WHERE scope = ? AND retired_at IS NULL)
          AND (t.state = 'sealed' OR EXISTS (
            SELECT 1 FROM _sync_segment_txn m JOIN _sync_segment s
              ON s.stream = m.stream AND s.replica_id = m.replica_id AND s.replica_seq = m.replica_seq
             WHERE m.txn = t.txn AND s.state = 'sealed')))`,
    )
    .get(JSON.stringify(DEVICE_ONLY_TABLES[scope]), scope) as { n: number };
  return Number(n);
}

/** Compare a project replica with the caller's persisted local identity without minting one. */
export function projectReplicaBinding(
  db: DatabaseSync,
  row: ReplicaRow,
  dbPath: string,
): ProjectReplicaBinding {
  const currentDeviceId = readDeviceRegistry()?.deviceId ?? null;
  const currentHome = canonicalizePath(getCleoHome());
  const recorded = hasTable(db, '_sync_meta')
    ? db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(HOME_PREFIX + row.replicaId)
        ?.value
    : null;
  const sameDevice = row.deviceId === currentDeviceId;
  const boundHome =
    typeof recorded === 'string'
      ? recorded
      : legacyBindingHome(row, realpathSync(dbPath), currentHome);
  const unsentPrivateRows = unsentDeviceOnlyRows(db, 'project');
  return {
    boundDeviceId: row.deviceId,
    boundHome,
    currentDeviceId,
    currentHome,
    matches: sameDevice && boundHome === currentHome,
    ...(unsentPrivateRows > 0 ? { unsentPrivateRows } : {}),
  };
}

function insertReplica(db: DatabaseSync, row: ReplicaRow): void {
  db.prepare(
    'INSERT INTO _sync_replica (replica_id, scope, nonce, device_id, file_ino, file_birth, bound_at, bound_why) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    row.replicaId,
    row.scope,
    row.nonce,
    row.deviceId,
    row.fileIno,
    row.fileBirth,
    row.boundAt,
    row.boundWhy,
  );
  if (row.scope === 'project' && readDeviceRegistry()?.deviceId === row.deviceId) {
    putSyncMeta(db, HOME_PREFIX + row.replicaId, realpathSync(getCleoHome()), row.boundAt);
  }
}

function mintRow(
  scope: ReplicaScope,
  identity: FileIdentity,
  deviceId: string,
  why: string,
  now: Date,
): ReplicaRow {
  return {
    replicaId: uuidv7(now.getTime()),
    scope,
    nonce: randomBytes(16).toString('hex'),
    deviceId,
    fileIno: identity.ino,
    fileBirth: identity.birth,
    boundAt: now.toISOString(),
    boundWhy: why,
    retiredAt: null,
    successor: null,
  };
}

/**
 * Retire `previous` and bind a new replica in its place, in the caller's
 * transaction. The new replica's clock starts from the old one, so HLCs
 * issued by this store keep increasing. The old replica's live captures and
 * sealed transactions become `inherited`, so the new replica never seals or
 * sends them (§1.5 H3). Runs the rebind hooks.
 */
function rebindInTransaction(
  db: DatabaseSync,
  previous: ReplicaRow,
  identity: FileIdentity,
  deviceId: string,
  reasons: readonly RebindReason[],
  now: Date,
  source: 'open' | 'explicit',
): ReplicaRow {
  const current = mintRow(previous.scope, identity, deviceId, `rebind:${reasons.join(',')}`, now);
  db.prepare('UPDATE _sync_replica SET retired_at = ?, successor = ? WHERE replica_id = ?').run(
    now.toISOString(),
    current.replicaId,
    previous.replicaId,
  );
  insertReplica(db, current);
  const old = healClock(db, previous.replicaId);
  storeClock(db, { phys: old.phys, ctr: old.ctr, replica: current.replicaId });
  const inherited = markInheritedRows(db);
  // A re-enrolment also retires the outbox. Keep push paused until the new id
  // replays those edits, even if a second retry inherits no additional rows.
  const reenrolled = reasons.includes('device-reenrolled');
  const unsent = inherited.captures + inherited.txns + inherited.segments > 0;
  if (source === 'open' || (reenrolled && (unsent || reconcileDue(db) !== null))) {
    const due: ReconcileDue = {
      from: previous.replicaId,
      to: current.replicaId,
      scope: current.scope,
      at: current.boundAt,
    };
    putSyncMeta(db, RECONCILE_DUE_KEY, JSON.stringify(due), due.at);
    if (hasTable(db, '_sync_cursor')) db.prepare('DELETE FROM _sync_cursor').run();
  }
  db.prepare(
    'INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(
    'rebind:last',
    JSON.stringify({ from: previous.replicaId, to: current.replicaId, reasons, inherited }),
    now.toISOString(),
  );
  const retired: ReplicaRow = {
    ...previous,
    retiredAt: now.toISOString(),
    successor: current.replicaId,
  };
  for (const hook of rebindHooks) hook(db, { previous: retired, current, reasons });
  return current;
}

/** Options for {@link syncOpenPass} and {@link rebindReplica}. */
export interface SyncOpenOptions {
  /** Path of the store file the handle has open. */
  readonly dbPath: string;
  readonly scope: ReplicaScope;
  readonly mode: SyncOpenMode;
  /** This device. Defaults to `getStableDeviceId()` (live mode only). */
  readonly deviceId?: string;
  /** The device registry. Required in `test` mode; defaults to the device's in `live` mode. */
  readonly registry?: ReplicaRegistry;
  /** Project link checks the active binding again under the write lock, before any rebind. */
  readonly checkProjectBinding?: (binding: ProjectReplicaBinding) => void;
  readonly stat?: StatFn;
  readonly now?: () => Date;
  /** Sync schema folder override (tests). */
  readonly schemaRoot?: string;
}

/** What an open pass did. */
export type SyncOpenResult =
  | { readonly status: 'off' | 'disabled' }
  | {
      readonly status: 'bound' | 'rebound';
      readonly replicaId: string;
      readonly previousReplicaId?: string;
      readonly reasons: readonly RebindReason[];
      /** Whether the device registry file was written. */
      readonly registryWritten: boolean;
      /** Whether the rebind retires the old replica ({@link RETIRE_DUE_KEY}, T13337). */
      readonly retires?: boolean;
    };

function resolveContext(opts: SyncOpenOptions): { deviceId: string; registry: ReplicaRegistry } {
  if (opts.mode === 'test' && !opts.registry) {
    // @sync-invariant none:local-only test-mode guard: a test open never touches the device registry
    throw new Error("sync open mode 'test' needs an explicit registry; it never uses the device's");
  }
  // Use the same on-disk id as the ownership check, even if a long-lived process cached an older id.
  const registry =
    opts.registry ??
    (opts.deviceId === undefined ? readDeviceRegistry() : null) ??
    ReplicaRegistry.forDevice(opts.deviceId ?? getStableDeviceId());
  const deviceId = opts.deviceId ?? registry.deviceId;
  if (registry.deviceId !== deviceId) {
    // @sync-invariant none:local-only the registry passed in is another device's; machine-local bookkeeping
    throw new Error(`registry belongs to device ${registry.deviceId}, not ${deviceId}`);
  }
  return { deviceId, registry };
}

function register(
  registry: ReplicaRegistry,
  db: DatabaseSync,
  row: ReplicaRow,
  realpath: string,
  now: Date,
): boolean {
  return registry.upsert(
    row.replicaId,
    { nonce: row.nonce, scope: row.scope, dbRealpath: realpath, hwm: storeHwm(db, row.replicaId) },
    now,
  );
}

/**
 * The sync open pass for a canonical store open.
 *
 * With `mode: 'off'`, or with every `sync.*` flag off on the store, it reads
 * nothing beyond the flags and writes nothing. A store already bound to this
 * file with a healed clock is answered from reads (T15633). Otherwise, under
 * `BEGIN IMMEDIATE`: it binds an unbound store, rebinds a copy, a rolled-back
 * or a foreign store, and heals the clock. A device id inferred from CLEO_HOME
 * alone cannot take over an unchanged file. Heal the clock and let the caller
 * settle pending retirements without registering that replica here. An explicit
 * device still runs the foreign-device check. Successful binds refresh the registry
 * (re-registering a store the registry lost, recording a rename).
 *
 * Called by every canonical `live` chokepoint open (`openDualScopeDbAtPath`, T13336).
 */
export function syncOpenPass(db: DatabaseSync, opts: SyncOpenOptions): SyncOpenResult {
  if (opts.mode === 'off' || storeOutsideTestIsolation(opts.dbPath)) return { status: 'off' };
  if (!anySyncFlagOn(db)) return { status: 'disabled' };
  const explicitDevice = opts.deviceId !== undefined || opts.registry !== undefined;
  return bindPass(db, opts, explicitDevice);
}

/**
 * Whether {@link syncOpenPass} and the retire step after it would leave this
 * store unwritten (T15633: the open-time at-head read): every flag is off, or
 * the sync schema is current, the active replica needs no rebind and no clock
 * heal, and no retirement is due. A device with no stable id yet answers
 * false, because the pass mints one. Read-only.
 *
 * @param db - The store.
 * @param opts - The options {@link syncOpenPass} will get.
 * @returns True when the pass takes no write lock.
 * @task T15633
 */
export function syncOpenPassSettled(db: DatabaseSync, opts: SyncOpenOptions): boolean {
  if (opts.mode === 'off' || storeOutsideTestIsolation(opts.dbPath)) return true;
  if (!anySyncFlagOn(db)) return true;
  if (syncSchemaPending(db, opts.schemaRoot) || retireDue(db) !== null) return false;
  const explicitDevice = opts.deviceId !== undefined || opts.registry !== undefined;
  if (!explicitDevice && readDeviceRegistry() === null) return false;
  const { deviceId, registry } = resolveContext(opts);
  const assessed = assessBinding(db, opts, {
    deviceId,
    identity: fileIdentity(opts.dbPath, opts.stat),
    realpath: realpathSync(opts.dbPath),
    known: registry.read().replicas,
    allowDeviceOnlyRebind: explicitDevice,
  });
  return assessed !== undefined && bindingSettled(db, assessed);
}

/**
 * Bind the canonical project store to a replica if it has none, and return
 * the active replica id (device contract §3.7, the T12675 minimal slice used
 * by `cleo project link`).
 *
 * It applies the sync schema (local-only bookkeeping and capture-outbox
 * tables, no triggers) and runs the bind half of {@link syncOpenPass} under
 * `BEGIN IMMEDIATE`, with the same rebind rules, but sets NO `sync.*` flag:
 * capture, seal, push and pull stay off. Idempotent in effect: once bound it
 * keeps the same replica id. A call that checks the project binding, or that
 * has a rebind or a clock heal to write, takes the write lock (waiting on a
 * busy store); every call refreshes the device replica registry file.
 *
 * @param db - The canonical project store handle (opened through the chokepoint).
 * @param opts - Store path and overrides; `scope` is always `project`, and
 *   `mode` `off` is refused because a link must bind.
 * @returns The active replica id, and the retired id when this call rebound a copy.
 * @throws {Error} With `mode: 'off'`.
 */
export function ensureProjectReplica(
  db: DatabaseSync,
  opts: Omit<SyncOpenOptions, 'scope'>,
): { replicaId: string; reboundFrom?: string } {
  // @sync-invariant none:local-only programming-error guard on binding this store's replica
  if (opts.mode === 'off') throw new Error('ensureProjectReplica needs a live or test open');
  const result = bindPass(db, { ...opts, scope: 'project' });
  if (result.status !== 'bound' && result.status !== 'rebound') {
    // @sync-invariant none:local-only the bind pass returned an unexpected status; machine-local bookkeeping
    throw new Error(`ensureProjectReplica: unexpected status ${result.status}`);
  }
  return {
    replicaId: result.replicaId,
    ...(result.previousReplicaId ? { reboundFrom: result.previousReplicaId } : {}),
  };
}

/**
 * {@link ensureProjectReplica} for the global store (`<cleoHome>/cleo.db`):
 * bind it to one global-scope replica, with no `sync.*` flag set (T12952).
 * The replica is what the account's `home:` stream knows this device's
 * global store (the main brain) by.
 *
 * @param db - The canonical global store handle (opened through the chokepoint).
 * @param opts - Store path and overrides; `scope` is always `global`.
 * @returns The active replica id, and the retired id when this call rebound a copy.
 * @throws {Error} With `mode: 'off'`.
 */
export function ensureGlobalReplica(
  db: DatabaseSync,
  opts: Omit<SyncOpenOptions, 'scope'>,
): { replicaId: string; reboundFrom?: string } {
  // @sync-invariant none:local-only programming-error guard on binding this store's replica
  if (opts.mode === 'off') throw new Error('ensureGlobalReplica needs a live or test open');
  const result = bindPass(db, { ...opts, scope: 'global' });
  if (result.status !== 'bound' && result.status !== 'rebound') {
    // @sync-invariant none:local-only the bind pass returned an unexpected status; machine-local bookkeeping
    throw new Error(`ensureGlobalReplica: unexpected status ${result.status}`);
  }
  return {
    replicaId: result.replicaId,
    ...(result.previousReplicaId ? { reboundFrom: result.previousReplicaId } : {}),
  };
}

/**
 * Refuse to bind or rebind a store a test process must not touch (T15087):
 * the one check every bind and rebind passes through ({@link bindPass},
 * {@link rebindReplicaWith}). A test process's CLEO home holds its own device
 * id, so binding the real project store from it rebinds that store.
 *
 * @throws {Error} When {@link storeOutsideTestIsolation} holds for `dbPath`.
 */
function assertBindable(dbPath: string): void {
  if (!storeOutsideTestIsolation(dbPath)) return;
  // @sync-invariant none:local-only a test process never binds or rebinds a store outside its sandbox
  throw new Error(
    `refusing to bind or rebind ${dbPath}: a test process may not touch the sync state of a store outside its sandbox (T15087)`,
  );
}

/** What {@link assessBinding} compares a store's active replica with. */
interface BindingContext {
  readonly deviceId: string;
  readonly identity: FileIdentity;
  readonly realpath: string;
  /** The device registry's entries, read BEFORE the store's own hwm. */
  readonly known: Readonly<Record<string, ReplicaRegistryEntry>>;
  readonly allowDeviceOnlyRebind: boolean;
}

/** A bound store's active replica against this file and device. */
interface AssessedBinding {
  readonly row: ReplicaRow;
  readonly binding: ProjectReplicaBinding | undefined;
  readonly entry: ReplicaRegistryEntry | undefined;
  readonly persisted: Readonly<Record<string, number>>;
  readonly reasons: RebindReason[];
  /** Only the device differs: another CLEO home opened the very same file (T15236). */
  readonly shared: boolean;
}

/** What the bind did with the store's replica. */
interface BindOutcome {
  readonly row: ReplicaRow;
  /** The retired replica, after a rebind. */
  readonly previous?: ReplicaRow;
  readonly reasons: readonly RebindReason[];
  readonly retires?: boolean;
  /** Another CLEO home's binding: this device's registry is left alone. */
  readonly shared?: boolean;
}

/** Assess the active replica, or undefined when the store is unbound. Read-only. */
function assessBinding(
  db: DatabaseSync,
  opts: SyncOpenOptions,
  ctx: BindingContext,
): AssessedBinding | undefined {
  const row = activeReplica(db, opts.scope);
  if (!row) return undefined;
  const inferred =
    opts.mode === 'live' &&
    opts.scope === 'project' &&
    !opts.registry &&
    opts.deviceId === undefined;
  const binding =
    opts.checkProjectBinding || (inferred && row.deviceId === ctx.deviceId)
      ? projectReplicaBinding(db, row, ctx.realpath)
      : undefined;
  if (binding) opts.checkProjectBinding?.(binding);
  const entry = Object.hasOwn(ctx.known, row.replicaId) ? ctx.known[row.replicaId] : undefined;
  const persisted = storeHwm(db, row.replicaId);
  const reasons = rebindReasons(row, ctx.identity, ctx.deviceId, entry, persisted);
  const shared =
    !ctx.allowDeviceOnlyRebind && reasons.length === 1 && reasons[0] === 'foreign-device';
  return { row, binding, entry, persisted, reasons, shared };
}

/** Whether the bind keeps this replica and its clock needs no heal. Read-only. */
function bindingSettled(db: DatabaseSync, a: AssessedBinding): boolean {
  return (a.shared || a.reasons.length === 0) && !clockHealDue(db, a.row.replicaId);
}

/** The bind half of {@link syncOpenPass}: everything after the flag check. */
function bindPass(
  db: DatabaseSync,
  opts: SyncOpenOptions,
  allowDeviceOnlyRebind = true,
): SyncOpenResult {
  assertBindable(opts.dbPath);
  const now = opts.now?.() ?? new Date();
  const { deviceId, registry } = resolveContext(opts);
  ensureSyncSchema(db, { root: opts.schemaRoot, now });
  const identity = fileIdentity(opts.dbPath, opts.stat);
  const realpath = realpathSync(opts.dbPath);
  const known = registry.read().replicas;
  const ctx: BindingContext = { deviceId, identity, realpath, known, allowDeviceOnlyRebind };
  const kept = (a: AssessedBinding): BindOutcome => ({
    row: a.row,
    reasons: a.reasons,
    shared: a.shared || a.binding?.matches === false,
  });

  // T15633: every open of a store with a sync flag on runs this pass, and
  // nearly all of them have nothing to write. Those answer from reads instead
  // of queueing for the write lock behind other writers. Anything else is
  // assessed again under the lock. A project link always takes the lock: its
  // binding check must hold for the write it guards.
  const settled = opts.checkProjectBinding ? undefined : assessBinding(db, opts, ctx);
  const locked = (): BindOutcome => {
    const assessed = assessBinding(db, opts, ctx);
    if (!assessed) {
      const minted = mintRow(opts.scope, identity, deviceId, 'genesis', now);
      insertReplica(db, minted);
      healClock(db, minted.replicaId);
      return { row: minted, reasons: [] };
    }
    const { row, binding, entry, persisted, reasons, shared } = assessed;
    if (shared || reasons.length === 0) {
      // A verified link makes even a custom legacy home discoverable from other homes.
      // Status and unproven opens must never manufacture their own ownership evidence.
      if (opts.checkProjectBinding && binding?.matches) {
        putSyncMeta(db, HOME_PREFIX + row.replicaId, binding.currentHome, row.boundAt);
      }
      healClock(db, row.replicaId);
      return kept(assessed);
    }
    const current = rebindInTransaction(db, row, identity, deviceId, reasons, now, 'open');
    // T13337: a rollback or a cross-filesystem move retires the old id. What
    // it owes the stream commits with the rebind; the retire transaction
    // itself is queued by settleRetireDue.
    const retires = rebindRetires(reasons, entry, realpath);
    if (retires) {
      const hwm: Record<string, number> = { ...persisted };
      for (const [stream, seq] of Object.entries(entry?.hwm ?? {})) {
        hwm[stream] = Math.max(hwm[stream] ?? 0, seq);
      }
      const due: RetireDue = {
        from: row.replicaId,
        to: current.replicaId,
        scope: opts.scope,
        reasons,
        hwm,
        at: now.toISOString(),
      };
      db.prepare(
        'INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ).run(RETIRE_DUE_KEY, JSON.stringify(due), due.at);
    }
    return { row: current, previous: row, reasons, retires };
  };
  const outcome =
    settled && bindingSettled(db, settled) ? kept(settled) : withImmediateTransaction(db, locked);

  let registryWritten = false;
  if (outcome.previous && Object.hasOwn(known, outcome.previous.replicaId)) {
    const prev = known[outcome.previous.replicaId] as ReplicaRegistryEntry;
    // Only the device's own registration of the retired replica is marked; a
    // copy's original keeps its entry untouched when it lives elsewhere. A
    // moved store's old path is gone, so its entry is this file's (T13337).
    if (prev.dbRealpath === realpath || outcome.retires) {
      registryWritten =
        registry.upsert(
          outcome.previous.replicaId,
          {
            ...prev,
            retiredAt: now.toISOString(),
            successor: outcome.row.replicaId,
            retireReason: outcome.reasons.join(','),
          },
          now,
        ) || registryWritten;
    }
  }
  if (!outcome.shared)
    registryWritten = register(registry, db, outcome.row, realpath, now) || registryWritten;

  return {
    status: outcome.previous ? 'rebound' : 'bound',
    replicaId: outcome.row.replicaId,
    ...(outcome.previous ? { previousReplicaId: outcome.previous.replicaId } : {}),
    reasons: outcome.reasons,
    registryWritten,
    ...(outcome.retires ? { retires: true } : {}),
  };
}

/** Options of {@link rebindReplica}. */
export interface RebindReplicaOptions {
  /**
   * Record the retired replica as a retire candidate in the device registry
   * (default `true`). Even then it is recorded only when it was this device's
   * own replica of this file: registered here at this path with this nonce,
   * or, when the registry lost it, bound by this device (T13109 review MED-1).
   */
  readonly recordRetirement?: boolean;
  /**
   * The caller proved the store file is the one this replica was bound to
   * (the vault compares the replaced file's identity), so a registry entry
   * at another path is this file after a rename: the nonce must still match,
   * the path need not, and the entry moves to this path (review LOW-A).
   */
  readonly identityProven?: boolean;
}

/**
 * Work that must commit with the rebind itself: it runs inside the rebind's
 * `BEGIN IMMEDIATE`, after the new replica is bound and the old outbox is
 * marked inherited, and a throw rolls the whole rebind back.
 */
export type RebindWithin<T> = (
  db: DatabaseSync,
  ctx: { readonly previous: ReplicaRow; readonly current: ReplicaRow },
) => T;

/**
 * Force a rebind of a bound store: the hook S4 uses when the server answers a
 * push with "seq exists, hash differs" (N6: the server hwm is authoritative).
 *
 * @throws {Error} When the store has no active replica.
 */
export function rebindReplica(
  db: DatabaseSync,
  opts: SyncOpenOptions,
  reason: RebindReason = 'server-seq-conflict',
  rebindOpts: RebindReplicaOptions = {},
): { replicaId: string; previousReplicaId: string } {
  const out = rebindReplicaWith(db, opts, reason, rebindOpts, () => undefined);
  return { replicaId: out.replicaId, previousReplicaId: out.previousReplicaId };
}

/**
 * {@link rebindReplica}, with `within` run inside the rebind transaction
 * (the T13278 rebind at the next pull to head: its reconcile and retire
 * commit with the rebind, or none of it does).
 *
 * @throws {Error} When the store has no active replica.
 */
export function rebindReplicaWith<T>(
  db: DatabaseSync,
  opts: SyncOpenOptions,
  reason: RebindReason,
  rebindOpts: RebindReplicaOptions,
  within: RebindWithin<T>,
): { replicaId: string; previousReplicaId: string; result: T } {
  assertBindable(opts.dbPath);
  const now = opts.now?.() ?? new Date();
  const { deviceId, registry } = resolveContext(opts);
  const identity = fileIdentity(opts.dbPath, opts.stat);
  const realpath = realpathSync(opts.dbPath);
  const { previous, current, hwm, result } = withImmediateTransaction(db, () => {
    const row = activeReplica(db, opts.scope);
    // @sync-invariant none:local-only no active replica to rebind; machine-local bookkeeping
    if (!row) throw new Error(`no active ${opts.scope} replica to rebind`);
    opts.checkProjectBinding?.(projectReplicaBinding(db, row, realpath));
    const persisted = storeHwm(db, row.replicaId);
    const next = rebindInTransaction(db, row, identity, deviceId, [reason], now, 'explicit');
    const retired: ReplicaRow = { ...row, retiredAt: now.toISOString(), successor: next.replicaId };
    return {
      previous: row,
      hwm: persisted,
      current: next,
      result: within(db, { previous: retired, current: next }),
    };
  });
  // The retired replica is a retire candidate (§1.5 "Retirement"; T13109) only
  // when it was this device's own replica of this file: registered here at
  // this path with this nonce, or, when the registry lost it, bound by this
  // device. A copy (another path) or another device's store retires nothing.
  const prev = registry.get(previous.replicaId);
  const own = prev
    ? (rebindOpts.identityProven === true || prev.dbRealpath === realpath) &&
      prev.nonce === previous.nonce
    : previous.deviceId === deviceId;
  if (own && rebindOpts.recordRetirement !== false) {
    registry.upsert(
      previous.replicaId,
      {
        ...(prev ?? { nonce: previous.nonce, scope: previous.scope, hwm }),
        dbRealpath: realpath,
        retiredAt: now.toISOString(),
        successor: current.replicaId,
        retireReason: reason,
      },
      now,
    );
  }
  register(registry, db, current, realpath, now);
  return { replicaId: current.replicaId, previousReplicaId: previous.replicaId, result };
}

/** What {@link rebindAfterVaultRestore} did. */
export interface VaultRestoreRebind {
  readonly replicaId: string;
  readonly previousReplicaId: string;
  /**
   * `vault-restore` when the retired replica was this device's replica of the
   * file the snapshot replaced (a retire candidate); otherwise the open-pass
   * reason the store carried anyway: `foreign-device` (another device bound
   * it) or `file-identity` (a copy, bound to another file).
   */
  readonly reason: Extract<RebindReason, 'vault-restore' | 'foreign-device' | 'file-identity'>;
}

/**
 * After a vault restore or pull placed a snapshot at `dbPath`, retire the
 * store's replica and bind a new one. The placed file is a new store instance
 * (another device's data, or this store rolled back), so it may not continue
 * the old replica's `replicaSeq` stream (§1.5 rules 1 and 3, N6). Rebinding
 * here, before any open pass sees the new inode, records why; the server keeps
 * the retired replica as history until S4 announces its retirement (T13109).
 *
 * The retired replica is recorded as `vault-restore` (a retire candidate) only
 * when it was bound to the file the snapshot replaced (`before`) by this
 * device. A store that was itself a copy (bound to another file) or came from
 * another device is rebound for that reason, `file-identity` or
 * `foreign-device`, and retires nothing (review MED-1).
 *
 * A store with no bound replica (a project restored onto this machine for the
 * first time) is left alone: its first link binds it.
 *
 * @param dbPath - The placed `cleo.db`.
 * @param scope - Which store it is.
 * @param before - The identity of the file at `dbPath` before the placement, or `null` when there was none.
 * @param opts - Device id, registry, stat and clock overrides (tests).
 * @returns What was rebound, or `null` when the store had no replica.
 */
export async function rebindAfterVaultRestore(
  dbPath: string,
  scope: ReplicaScope,
  before: FileIdentity | null,
  opts: Pick<SyncOpenOptions, 'deviceId' | 'registry' | 'stat' | 'now'> = {},
): Promise<VaultRestoreRebind | null> {
  if (!existsSync(dbPath)) return null;
  const { openNativeDatabase } = await import('../sqlite-native.js');
  const { installSchemaWriteGuard } = await import('../worktree-build-guard.js');
  const db = openNativeDatabase(dbPath);
  try {
    installSchemaWriteGuard(db); // T12687: the rebind is DML only
    const row = activeReplica(db, scope);
    if (!row) return null;
    const deviceId = opts.deviceId ?? opts.registry?.deviceId ?? getStableDeviceId();
    const boundHere =
      before !== null &&
      row.fileIno === before.ino &&
      (row.fileBirth === null || before.birth === null || row.fileBirth === before.birth);
    const reason: VaultRestoreRebind['reason'] =
      row.deviceId !== deviceId ? 'foreign-device' : boundHere ? 'vault-restore' : 'file-identity';
    const out = rebindReplica(db, { ...opts, deviceId, dbPath, scope, mode: 'live' }, reason, {
      recordRetirement: reason === 'vault-restore',
      identityProven: reason === 'vault-restore',
    });
    return { ...out, reason };
  } finally {
    db.close();
  }
}

/** The current clock of the store's active replica, for diagnostics. Read-only. */
export function currentClock(db: DatabaseSync, scope: ReplicaScope): string | undefined {
  const row = activeReplica(db, scope);
  if (!row || !hasTable(db, '_sync_clock')) return undefined;
  return encodeHlc(loadClock(db, row.replicaId));
}
