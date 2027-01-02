/**
 * The cloud vault: encrypted snapshots of a project's (or this account's
 * global) CLEO store on Cleo Nexus, with lineage, a single-writer lease and
 * verified restore (T12336 protocol, T12337 CLI, T12338 lease handoff).
 *
 * A snapshot is a checkpoint on the store's journal stream (`project:<id>`,
 * or the account's `home:<userId>`):
 *
 * - **Bundle**: the store's portable bundle (`exportPortableBundle`, no
 *   secrets; for the global store without machine-local state or the config
 *   home), sealed with the stream data key and uploaded as a blob. The data
 *   key derives from the account master key, which is escrowed on Cleo Nexus
 *   (released only to your approved devices; see `nexus-vault-keys.ts` for the
 *   threat model), so this is encrypted at rest, not zero-knowledge.
 * - **Manifest** (plaintext): per-table row counts and keyed hashes of the
 *   store's syncing tables (`buildVaultManifest`). The server checks counts
 *   reconcile with the journal; only key holders can check hashes.
 * - **Lineage**: each snapshot names its parent; the server refuses one that
 *   does not descend from the stream head (E_LINEAGE). The client refuses
 *   earlier, with `E_NEXUS_VAULT_BEHIND`, when the head is not the snapshot
 *   this store last pushed or restored: another device wrote since.
 * - **Counts**: a non-genesis snapshot's counts must equal the parent's plus
 *   the per-table deltas of the journal segments between them. A push whose
 *   counts changed appends one signed "vault delta" segment carrying exactly
 *   the difference (the journal sync of Stage C will carry real ops).
 * - **Lease**: a push takes the stream's `writer` lease. Another device's
 *   live lease refuses the push (`E_NEXUS_VAULT_LEASE_HELD`); `--force`
 *   takes it, and the server labels the take as a fork from the holder.
 * - **Fork label**: a `--force` push over a head this store had not synced,
 *   or over another device's lease, carries `zz_vault_fork` (0 rows) in its
 *   signed manifest, so every device's verify still sees the fork after the
 *   lease is released (T13007).
 * - **Stream format** (T13034): the vault writes checkpoint/v2 and stamps
 *   `SYNC_SCHEMA_VERSION` (shared with the change journal) on its segments
 *   and manifests. It reads and verifies the segment/v3 and checkpoint/v3 the
 *   journal writes, and refuses a push onto a stream whose head snapshot is
 *   checkpoint/v3 (the server's `E_STREAM_VERSION` ratchet) or that holds a
 *   newer sync schema before it writes anything
 *   (`E_NEXUS_VAULT_STREAM_UPGRADED`).
 *
 * Restore downloads, verifies the author's signature, decrypts, and checks
 * every table's count and hash against the manifest before anything is
 * placed; this machine's `local-only` rows are carried into the snapshot so
 * machine state (replica binding, registry paths) is never overwritten, and
 * what the snapshot no longer lists is removed afterwards (T13004).
 *
 * Nothing here blocks normal commands: the vault runs only when asked.
 *
 * @task T12336
 * @task T12337
 * @task T12338
 * @epic T12322
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type {
  CloudLeaseReleaseResult,
  CloudPushResult,
  CloudRestoreResult,
  CloudSyncDisabled,
  CloudSyncPushEnableResult,
  CloudSyncResult,
  CloudSyncStreamResult,
  CloudVaultLease,
  CloudVaultScope,
  CloudVaultSnapshot,
  CloudVaultStatusResult,
  CloudVaultTableDiff,
  CloudVerifyDeepCheck,
  CloudVerifyResult,
  CloudWarning,
  PortableBundleManifest,
  SyncHold,
} from '@cleocode/contracts';
import {
  type Checkpoint,
  ListCheckpointsResult,
  ListHomeReplicasResult,
  ListLeasesResult,
  type Manifest,
  ReplayPin,
} from '@cleocode/contracts/cloud';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import {
  NEXUS_CLOUD_MAX_PAGES,
  NEXUS_FEATURE_MANIFEST_SNAPSHOT_AUTHORITATIVE,
  NEXUS_PAGE_LIMIT_MAX,
  type NexusCloudReplica,
  nexusCloudDevicePageSchema,
  nexusCloudReplicaPageSchema,
  nexusCloudStatusSchema,
} from '@cleocode/contracts/nexus-cloud.js';
import {
  NEXUS_VAULT_LEASE_ROLE,
  nexusLeaseAcquireSchema,
  nexusStreamHeadSchema,
} from '@cleocode/contracts/nexus-vault.js';
import { SYNC_SCHEMA_VERSION } from '@cleocode/contracts/sync-schema.js';
import { boundedExecOptions, readDeclaredProjectIdentity } from '@cleocode/paths';
import { extract as tarExtract } from 'tar';
import { z } from 'zod';
import { discoveryEnv } from '../git/work-tree.js';
import { shellQuote } from '../lib/shell-quote.js';
import { currentDeviceId } from '../nexus/path-map.js';
import { allocateScratch, getCleoHome, releaseScratch, resolveOrCwd } from '../paths.js';
import { acquireLock, withLock } from '../store/lock.js';
import {
  exportPortableBundle,
  globalHomeRules,
  NewerBundleError,
  PortableBundleError,
} from '../store/portable-bundle.js';
import {
  extractPortableBundle,
  importPortableBundle,
  preparePortablePlacement,
  replacePortableFile as replaceFile,
} from '../store/portable-bundle-import.js';
import {
  integrityCheck,
  isDeviceOnlyPath,
  leftOutByRules,
  PROJECT_SHARED_RULES,
  type SectionRules,
  type SectionScan,
  scanSection,
  sha256File,
} from '../store/portable-bundle-scan.js';
import { holdRestoreMarker, type RestoreMarkerHold } from '../store/restore-marker.js';
import { ROW_IDENTITY_EXEMPT } from '../store/row-identity-registry.js';
import { FIRST_OPEN_LOCK_SUFFIX } from '../store/sqlite.js';
import { localBacklog } from '../store/sync/apply-intent.js';
import { setCaptureEnabled } from '../store/sync/capture.js';
import {
  clearSyncDisabled,
  describeSyncDisabled,
  isSyncDisabledByOperator,
  readSyncDisabled,
  reenableSyncFlags,
  syncOffAdvice,
} from '../store/sync/disable.js';
import { isSyncFlagOn, readSyncFlags, setSyncFlag, UNRELEASED_FLAGS } from '../store/sync/flags.js';
import {
  completeGenesis,
  cutGenesisWithSnapshot,
  GenesisRacedError,
  GenesisTakenOverError,
  genesisCutOf,
  genesisPending,
  joinStream,
  readGenesisCut,
} from '../store/sync/genesis.js';
import {
  clearSyncHold,
  readSyncHold,
  setSyncHold,
  storeHoldLine,
  syncHoldLine,
  unconfirmedHold,
} from '../store/sync/hold.js';
import { inboxCounts, leftOutRows, UNRESOLVED_INBOX_STATUSES } from '../store/sync/inbox.js';
import {
  type PullStreamReport,
  pullStream,
  readStreamCursor,
  type SegmentPuller,
  type StreamCursor,
  type TxnVerifier,
} from '../store/sync/pull.js';
import { type PushRefusal, type PushStreamReport, pushStream } from '../store/sync/push.js';
import {
  MergeKeyCollisionError,
  mergeKeyCollisions,
  type ReconcileCopyReport,
  reconcileCopy,
  UnsealedRowError,
} from '../store/sync/reconcile-copy.js';
import {
  missingRows,
  planRepair,
  repairSuspectTables,
  syncEnablePushCommand,
} from '../store/sync/repair.js';
import { migrationJournalHash, replayPinOf } from '../store/sync/replay-pin.js';
import {
  activeReplica,
  fileIdentity,
  readActiveReplicaId,
  rebindAfterVaultRestore,
  reconcileDue,
} from '../store/sync/replica.js';
import { readDeviceRegistry } from '../store/sync/replica-registry.js';
import type { ServerRetirement } from '../store/sync/retire.js';
import { hasTable } from '../store/sync/schema.js';
import { sealBacklog } from '../store/sync/seal-backlog.js';
import { sealPending } from '../store/sync/sealer.js';
import { unpushedSegments } from '../store/sync/segments.js';
import { suspectTables } from '../store/sync/structural.js';
import { firstBadTxnSignature, signTxn } from '../store/sync/txn-signing.js';
import { describeHeld, type HeldDeletes } from '../store/sync/unrecorded-deletes.js';
import {
  buildVaultManifest,
  type CarriedMachineState,
  carryMachineState,
  compareVaultManifests,
  emptyVaultTableHash,
  isVaultAnnotationKey,
  isVaultForkManifest,
  sameVaultAuthoredState,
  sameVaultManifest,
  VAULT_FILES_KEY,
  VAULT_FORK_KEY,
  VAULT_FORMAT_KEY,
  VAULT_FORMAT_WITHOUT_LOCAL_ROWS,
  VAULT_GLOBAL_CONFIG_LOCAL_KEYS,
  VAULT_MANIFEST_FORMAT_VERSION,
  type VaultManifest,
  vaultDatabaseEntry,
  vaultDatabaseKey,
  vaultFileDigest,
  vaultFilesEntry,
  vaultForkEntry,
  vaultFormatEntry,
  vaultManifestFormat,
  vaultStripColumns,
} from '../store/vault-manifest.js';
import { foreignWriterLeases, storeOpenElsewhere } from '../store/writer-lease.js';
import { autoSyncSuppressedBy, OFFLINE_BEFORE_SYNC } from './auto-sync.js';
import { deriveKey, uuidv7 } from './crypto.js';
import { type FetchLike, NexusError } from './http.js';
import { cursorFromCheckpoint, initialPullCursor, Journal, type PullCursor } from './journal.js';
import {
  type JournalTallies,
  type JournalWindow,
  journalTallies,
  ownReplicaIds,
  type RefusedInsert,
  readJournalWindow,
  refusedInserts,
  settleShortfalls,
  voidedLineage,
} from './journal-tallies.js';
import { signerKeys, type TrustedSigners } from './keys.js';
import {
  type DeclaredTxn,
  isSnapshotAuthoritativeKey,
  manifestVersion,
  schemaRises,
} from './manifest-check.js';
import { canonicalGlobalReplicaBinder } from './nexus-attach.js';
import { NexusAccountError } from './nexus-auth.js';
import { connectNexusCloud, nexusQueryPath } from './nexus-cloud.js';
import { nexusApiErrorToAccountError } from './nexus-enrol.js';
import { readNexusProjectLink } from './nexus-link.js';
import {
  connectNexusVault,
  type NexusAccountKey,
  type NexusVaultConnection,
  type NexusVaultOptions,
  nexusHomeDataKey,
  nexusProjectDataKey,
  unlockNexusAccountKey,
} from './nexus-vault-keys.js';
import {
  filesMissingWarning,
  missingSchema,
  snapshotRefusedWarning,
  type VaultStreamState,
} from './nexus-vault-state.js';
import type { RepairUpload } from './repair-upload.js';
import { completeOwedRebinds } from './replica-rebind.js';
import {
  acceptSignedOutHistory,
  type ConfirmSignedOutHistory,
  hasPendingKeys,
  needsSignedOutHistory,
} from './revoked-history.js';
import {
  blobAddress,
  documentBlobsWithoutBytes,
  missingSnapshotDocumentBlobs,
} from './snapshot-file-loss.js';
import { homeStream, projectStream } from './streams.js';
import {
  holdInForce,
  rememberSyncHold,
  type SyncHoldAnswer,
  serverHold,
  syncHeldRefusal,
  syncHoldAnswer,
  W_SYNC_HELD,
} from './sync-hold.js';

/** Default lease length of a push: long enough for a large upload, short enough to hand off. */
export const NEXUS_VAULT_LEASE_TTL_SECONDS = 900;

/** Why CLEO-installed global content is never in a vault snapshot (T13022). */
const INSTALLED_BY_CLEO =
  "installed by this machine's CLEO version (devices on other versions would downgrade it); never in a vault snapshot";

/**
 * Global-home paths a vault snapshot never carries (T12968): this machine's
 * identity and runtime state, and the content CLEO's installer writes for its
 * own version (T13022: templates, harness skills, hooks, extensions, the
 * model catalog, migration markers, the CleoOS hub extensions and identity,
 * and the CANT starter bundle the CleoOS postinstall rewrites, T13038).
 * A global pull must leave them as they are, so the bundle does not hold them
 * at all. The config home is left out too.
 */
export const VAULT_GLOBAL_EXCLUSIONS = {
  dirs: {
    state:
      'machine-local state (on macOS the replica registries live here); never in a vault snapshot',
    keys: 'machine-local keys (evidence cache key); never in a vault snapshot',
    'rate-limit-state': 'machine-local rate-limit counters; never in a vault snapshot',
    templates: INSTALLED_BY_CLEO,
    skills: INSTALLED_BY_CLEO,
    hooks: INSTALLED_BY_CLEO,
    extensions: INSTALLED_BY_CLEO,
    'pi-extensions': INSTALLED_BY_CLEO,
    'llm-catalog': INSTALLED_BY_CLEO,
    '.migrations': INSTALLED_BY_CLEO,
    'cant/starter': INSTALLED_BY_CLEO,
  },
  files: {
    'CLEOOS-IDENTITY.md': INSTALLED_BY_CLEO,
    'device-id': "this machine's stable device id; never in a vault snapshot",
    'web-server.json': 'machine-local web server runtime state; never in a vault snapshot',
    'sentient-state.json': 'machine-local daemon state; never in a vault snapshot',
    'device-heartbeat.stamp': 'machine-local heartbeat; never in a vault snapshot',
    'nexus.db': 'machine-local code index (rebuilt per machine); never in a vault snapshot',
    'exodus-complete': 'machine-local migration marker; never in a vault snapshot',
    'telemetry-config.json':
      "this install's telemetry opt-in and anonymous id; never in a vault snapshot",
    'decide/spend.json':
      "this machine's decision spend ledger (in-flight reservations); never in a vault snapshot",
    'decide/budget.json': "this machine's decision request token bucket; never in a vault snapshot",
    // A pre-consolidation copy of a legacy store (`cleo-pre-cleo.db.bak`): its
    // old schema holds credentials the redaction list does not name, and the
    // live store already carries its data (T15088).
    '*.db.bak':
      'legacy store backup left by a migration (machine-local); never in a vault snapshot',
  },
} as const;

/**
 * Plain files of a snapshot that belong to the machine, not to the store
 * (T13005), so they are outside its hashed file inventory and a restore never
 * overwrites them:
 *
 * - `skip`: never placed from a snapshot (`worktrees.json` names this
 *   machine's worktrees).
 * - `keep`: this machine's copy stays; the snapshot's is placed only where
 *   this machine has none: the replica link (`nexus-link.json`), the
 *   per-checkout identity cache (`project-info.json`, T13022), files CLEO
 *   regenerates on its own (`memory-bridge.md`, timestamped) and per-session
 *   scratch (top-level dotfiles, `tmp/`, `state/`), which would otherwise read
 *   as a change on every run.
 *
 * Everything else, `config.json` and `project-context.json` included, is in
 * the inventory: hashed (relocation-aware, {@link vaultFileDigest}) and placed.
 */
function machineLocalFile(relPath: string): 'keep' | 'skip' | null {
  if (relPath === 'worktrees.json') return 'skip';
  return relPath === 'nexus-link.json' ||
    relPath === 'project-info.json' ||
    relPath === 'memory-bridge.md' ||
    (!relPath.includes('/') && relPath.startsWith('.')) ||
    relPath.startsWith('tmp/') ||
    relPath.startsWith('state/')
    ? 'keep'
    : null;
}

/** A plain file outside the vault's hashed inventory ({@link machineLocalFile}). */
const inventoryExcluded = (relPath: string): boolean => machineLocalFile(relPath) !== null;

/** Whether a path of this store's section never leaves the device (T16694). */
const staysHere = (t: VaultTarget, relPath: string): boolean =>
  t.scope === 'project' && isDeviceOnlyPath(relPath);

/** Options shared by the vault commands. */
export interface NexusVaultCommandOptions extends NexusVaultOptions {
  /** `project` (the current project, default) or `global` (this account's global store). */
  scope?: CloudVaultScope;
}

/** The store a vault command acts on. */
interface VaultTarget {
  scope: CloudVaultScope;
  streamId: string;
  /** Project root, or the CLEO home for global. */
  storeRoot: string;
  /** The store's `cleo.db`. */
  dbPath: string;
  /** Server project id (project scope). */
  projectId: string | null;
  /** This machine's replica on the stream (project: the attached one; global: minted once). */
  replicaId: string | null;
  /** Stream data key. */
  dataKey: Buffer;
}

const tableScopeOf = (t: Pick<VaultTarget, 'scope'>) =>
  t.scope === 'global' ? 'global' : 'project';
const hashKeyOf = (dataKey: Buffer) => deriveKey(dataKey, 'vault-manifest');
const streamPath = (streamId: string) => `/v1/streams/${encodeURIComponent(streamId)}`;

function vaultError(
  code: ConstructorParameters<typeof NexusAccountError>[0],
  message: string,
  fix?: string,
): NexusAccountError {
  return new NexusAccountError(code, message, fix);
}

/**
 * The store a command acts on. `push` binds the global replica and may mint
 * the project key; `read` only reads (a read-only replica lookup, no key
 * minting), so status, verify, restore and lease release never write (T12974).
 */
async function resolveTarget(
  conn: NexusVaultConnection,
  mk: Buffer,
  opts: NexusVaultCommandOptions,
  mode: 'push' | 'read',
): Promise<VaultTarget> {
  const store = await resolveStore(conn, opts, mode);
  return { ...store, dataKey: await storeDataKey(conn, mk, store, mode) };
}

/** {@link resolveTarget} without the data key, which a push may have to create on the server. */
async function resolveStore(
  conn: NexusVaultConnection,
  opts: NexusVaultCommandOptions,
  mode: 'push' | 'read',
): Promise<Omit<VaultTarget, 'dataKey'>> {
  if (opts.scope === 'global') {
    const cleoHome = getCleoHome();
    const dbPath = path.join(cleoHome, 'cleo.db');
    let replicaId: string | null;
    if (mode === 'push') {
      replicaId = (await canonicalGlobalReplicaBinder().ensure()).replicaId;
      // The binder's handle must not stay open past the bind (a later restore replaces the file).
      const { _resetDualScopeDbCache } = await import('../store/dual-scope-db.js');
      _resetDualScopeDbCache('global');
    } else {
      replicaId = await readActiveReplicaId(dbPath, 'global');
    }
    return {
      scope: 'global',
      streamId: homeStream(conn.userId),
      storeRoot: cleoHome,
      dbPath,
      projectId: null,
      replicaId,
    };
  }
  const root = path.resolve(resolveOrCwd(opts.projectRoot));
  if (!readDeclaredProjectIdentity(root)) {
    throw vaultError(
      'E_NEXUS_NOT_A_PROJECT',
      `${root} is not a CLEO project`,
      'run it inside a CLEO project, or pass --scope global',
    );
  }
  const link = readNexusProjectLink(root, conn.apiUrl);
  if (!link) {
    throw vaultError(
      'E_NEXUS_VAULT_NOT_LINKED',
      `this project is not linked to Cleo Nexus at ${conn.apiUrl}`,
      'run `cleo project link`',
    );
  }
  return {
    scope: 'project',
    streamId: link.streamId || projectStream(link.remoteProjectId),
    storeRoot: root,
    dbPath: path.join(root, '.cleo', 'cleo.db'),
    projectId: link.remoteProjectId,
    replicaId: link.replicaId && link.nexusDeviceId === conn.deviceId ? link.replicaId : null,
  };
}

async function storeDataKey(
  conn: NexusVaultConnection,
  mk: Buffer,
  store: Pick<VaultTarget, 'projectId'>,
  mode: 'push' | 'read',
): Promise<Buffer> {
  if (store.projectId === null) return nexusHomeDataKey(mk);
  const dataKey = await nexusProjectDataKey(conn, mk, store.projectId, mode === 'push');
  if (dataKey === null) {
    throw vaultError(
      'E_NEXUS_VAULT_EMPTY',
      'the cloud holds no snapshot of this project yet',
      'run `cleo cloud push` on a device that has it',
    );
  }
  return dataKey;
}

function journalFor(conn: NexusVaultConnection, t: VaultTarget): Journal {
  return new Journal({
    http: conn.http,
    streamId: t.streamId,
    replicaId: t.replicaId ?? '00000000-0000-7000-8000-000000000000',
    deviceId: conn.deviceId,
    signing: conn.keys.signing,
    key: t.dataKey,
    fetch: conn.blobFetch,
    ...(conn.repair && t.projectId !== null ? { repair: conn.repair } : {}),
  });
}

async function deviceNames(conn: NexusVaultConnection): Promise<Map<string, string>> {
  try {
    const page = await conn.call('GET', '/v1/devices?limit=100', nexusCloudDevicePageSchema);
    return new Map(page.devices.map((d) => [d.deviceId, d.name]));
  } catch {
    return new Map();
  }
}

function snapshotOf(cp: Checkpoint, names: Map<string, string>): CloudVaultSnapshot {
  return {
    checkpointId: cp.checkpointId,
    parentCheckpointId: cp.parentCheckpointId,
    deviceId: cp.deviceId,
    deviceName: names.get(cp.deviceId) ?? null,
    replicaId: cp.replicaId,
    coversSeq: cp.coversSeq,
    createdAt: (cp as Checkpoint & { createdAt?: string }).createdAt ?? null,
    sizeBytes: cp.sizeBytes,
    rows: Object.values(cp.manifest.tables).reduce((n, t) => n + t.rows, 0),
    endorsedBy: cp.endorsements.map((e) => e.deviceId),
  };
}

async function listCheckpoints(
  conn: NexusVaultConnection,
  streamId: string,
): Promise<Checkpoint[]> {
  const res = await conn.find(`${streamPath(streamId)}/checkpoints`, ListCheckpointsResult);
  return res?.checkpoints ?? [];
}

async function streamHead(conn: NexusVaultConnection, streamId: string) {
  return (
    (await conn.find(streamPath(streamId), nexusStreamHeadSchema)) ?? {
      streamId,
      headSeq: 0,
      headCheckpointId: null,
    }
  );
}

/**
 * Whether the stream's newest snapshot is `checkpointId`, asked anew (T16391).
 *
 * @param conn - The connection.
 * @param streamId - The stream.
 * @param checkpointId - The snapshot.
 * @returns True when it is.
 */
export async function isStreamHeadCheckpoint(
  conn: NexusVaultConnection,
  streamId: string,
  checkpointId: string,
): Promise<boolean> {
  return (await streamHead(conn, streamId)).headCheckpointId === checkpointId;
}

async function leasesOf(
  conn: NexusVaultConnection,
  t: VaultTarget,
  names: Map<string, string>,
  warnings: CloudWarning[],
): Promise<CloudVaultLease[]> {
  try {
    const res = await conn.raw('GET', `${streamPath(t.streamId)}/leases`, ListLeasesResult);
    return res.leases.map((l) => ({
      role: l.role,
      replicaId: l.replicaId,
      deviceId: l.deviceId ?? null,
      deviceName: l.deviceId ? (names.get(l.deviceId) ?? null) : null,
      expiresAt: l.expiresAt,
      forkedFromReplicaId: l.forkedFromReplicaId ?? null,
      acquiredAt: l.acquiredAt ?? null,
      mine: l.replicaId === t.replicaId,
    }));
  } catch (err) {
    if (err instanceof NexusError && err.status === 404) {
      warnings.push({
        code: 'W_NEXUS_LEASES_UNAVAILABLE',
        message: 'this Cleo Nexus server does not list leases yet',
      });
      return [];
    }
    throw err;
  }
}

/**
 * What Cleo Nexus says to do about its refusal (`details.fix`), or null when it says nothing.
 * Its command is named only when it is one of ours.
 */
function serverAdvice(err: NexusError): string | null {
  const fix = err.details?.['fix'] as { text?: unknown; command?: unknown } | null | undefined;
  if (typeof fix?.text !== 'string') return null;
  const { command } = fix;
  return typeof command === 'string' && command.startsWith('cleo ')
    ? `${fix.text} See \`${command}\`.`
    : fix.text;
}

/** A store Cleo Nexus retired (E31), with the way that sends what it still holds, or null (T16797). */
function retiredError(t: VaultTarget, err: unknown): NexusAccountError | null {
  if (!(err instanceof NexusError) || err.details?.['reason'] !== 'replica-retired') return null;
  return vaultError(
    'E_NEXUS_SYNC_REFUSED',
    `Cleo Nexus retired this copy (replica ${t.replicaId} on ${t.streamId}), so it takes nothing more from it: ${err.message}`,
    RETIRED_REMEDY[t.scope],
  );
}

/** The store and its stream name two replicas: what was not done, and the command that joins them. */
function otherReplicaError(
  t: Pick<VaultTarget, 'streamId'>,
  bound: string | null,
  replicaId: string,
  left: string,
): NexusAccountError {
  return vaultError(
    'E_NEXUS_SYNC_REFUSED',
    `this store is bound to replica ${bound ?? '(none)'}, but ${t.streamId} knows it as ${replicaId}`,
    `${left}; run \`cleo project link\`, then \`cleo cloud sync\`. If that is refused too, \`cleo project link --rebind\` gives this copy a new id, keeps what was not sent, and retires the old id for good: if this copy is a clone of another computer that still uses the old id, that computer must then take a new id, too`,
  );
}

/** Keep a refused snapshot for `cloud status` and `cloud verify` (T16797). */
function recordRefusal(
  conn: NexusVaultConnection,
  t: VaultTarget,
  err: unknown,
  files: readonly string[] = [],
): void {
  if (!(err instanceof NexusAccountError) || err.code !== 'E_NEXUS_VAULT_REFUSED') return;
  conn.state.saveRefusal(conn.apiUrl, conn.userId, t.streamId, t.storeRoot, {
    reason: err.message,
    fix: err.fix ?? '',
    ...(files.length > 0 ? { files: [...files].sort() } : {}),
  });
}

/** A command as it reads for a store: without `--scope global` it would act on the project's. */
const scoped = (command: string, scope: CloudVaultScope): string =>
  `${command}${scope === 'global' ? ' --scope global' : ''}`;

/** The command that brings lost files back; a store that syncs keeps everything it has (T16798). */
const bringsFilesBack = (syncs: boolean, scope: CloudVaultScope): string =>
  syncs
    ? `\`${scoped('cleo cloud pull', scope)}\` brings the files back from the newest snapshot. It also takes what that snapshot changed since: it says first what it replaces here, and refuses where the same file was edited here, too`
    : `\`${scoped('cleo cloud pull', scope)} --force\` brings the files back from the newest snapshot: it says first what it replaces, and saves this copy before`;

/**
 * Where a pull keeps the damaged copy of a document file it replaces, in the store's folder (T16798).
 * No snapshot carries `backups/`.
 */
const DAMAGED_COPIES = 'backups/damaged-files';

/** The command that says missing files were removed on purpose (T16798). */
const confirmMissing = (scope: CloudVaultScope): string =>
  `If they were removed on purpose, run \`${scoped('cleo cloud push', scope)} --confirm-missing\``;

/**
 * Of a snapshot's files, those only snapshots carry: not git's, not this machine's, and nothing that
 * this CLEO leaves out of every snapshot though an older one did not (T16798).
 */
function snapshotsOwn(
  t: VaultTarget,
  git: GitTracking,
  synced: VaultStreamState | null,
  paths: readonly string[],
): string[] {
  const marked = new Set(syncedMarks(t, synced));
  const rules = sectionRules(t);
  return paths.filter(
    (p) =>
      !inventoryExcluded(p) &&
      !leftOutByRules(p, rules) &&
      !(git.mode !== 'none' && (git.tracked.has(p) || marked.has(p))),
  );
}

/**
 * Whether a store that writes the journal lacks files of the snapshot it last
 * synced, or has wrong bytes where a document's should be: a pull of that same
 * snapshot brings them back (T16798).
 */
async function lacksFiles(t: VaultTarget, synced: VaultStreamState): Promise<boolean> {
  if (synced.files === undefined || !fs.existsSync(t.dbPath)) return false;
  if ((await readGenesisCut(t.dbPath, t.streamId)) === undefined) return false;
  const git = gitTracking(t);
  if (git.mode === 'unknown') return false;
  const { sectionRoot } = sectionScan(t);
  const { readRemovedFiles } = await import('../store/blob-keep.js');
  const { documentsByContent } = await import('../store/snapshot-files.js');
  const removed = readRemovedFiles(sectionRoot);
  const own = snapshotsOwn(t, git, synced, Object.keys(synced.files));
  if (own.some((p) => !removed.has(p) && !fs.existsSync(path.join(sectionRoot, p)))) return true;
  const { openNativeDatabase } = await import('../store/sqlite-native.js');
  const db = openNativeDatabase(t.dbPath, { readonly: true, enableWal: false });
  let bodies: string[];
  try {
    const documentOf = documentsByContent(db);
    bodies = own.filter((p) => {
      const sha = blobAddress(p);
      const good = sha !== null && synced.files?.[p] === sha.slice(0, SYNC_FILE_DIGEST_LENGTH);
      return good && !removed.has(p) && documentOf(sha) !== null;
    });
  } finally {
    db.close();
  }
  for (const p of bodies)
    if ((await sha256File(path.join(sectionRoot, p))) !== blobAddress(p)) return true;
  return false;
}

/** What {@link checkMissingFiles} found, for the snapshot that may go up. */
interface MissingChecked {
  /** What to record with the snapshot: the files it lacks, or null for none. */
  readonly missing: NonNullable<VaultStreamState['missing']> | null;
  /** The person confirmed that files are gone, so the server may take fewer. */
  readonly confirmed: boolean;
  /** Whether the files were compared; `false` says nothing about what is missing. */
  readonly compared: boolean;
}

/** The saved bundle and record of a cut that waits for its upload. */
type SavedCut = Pick<ReturnType<typeof genesisBundlePaths>, 'bundle' | 'meta'>;

/** The way on for a saved cut that lacks files: nothing repairs its copy, so a new one is cut (T16798). */
const cutsAgain = (saved: SavedCut, scope: CloudVaultScope): string =>
  `This snapshot was cut and saved earlier, and nothing changes that saved copy. Bring the files back into this store first. Then move ${saved.bundle} and ${saved.meta} to another folder, keep them there, and run \`${syncEnablePushCommand(scope)}\` again: it cuts a new snapshot from this store as it is then`;

/** The files a person was told are missing: only these does `--confirm-missing` confirm (T16798). */
const toldMissing = (synced: VaultStreamState | null): string[] => [
  ...new Set([...(synced?.missing?.files ?? []), ...(synced?.refused?.files ?? [])]),
];

/** Document files nobody could compare ({@link missingSchema}) whose bytes the snapshot still lacks. */
function stillUnproven(
  synced: VaultStreamState | null,
  dbPath: string,
  files: ReadonlyMap<string, string>,
): string[] {
  const unproven = synced?.missing?.unproven ?? [];
  if (unproven.length === 0) return [];
  const lacking = new Set(documentBlobsWithoutBytes(dbPath, files));
  return unproven.filter((p) => lacking.has(blobAddress(p) ?? ''));
}

/**
 * What `--confirm-missing` leaves when the snapshot is the newest one already: only what documents
 * still name stays missing.
 */
async function confirmUnchanged(
  synced: VaultStreamState | null,
  dbPath: string,
  files: ReadonlyMap<string, string>,
  warnings: CloudWarning[],
): Promise<Pick<MissingChecked, 'missing'>> {
  const open = stillUnproven(synced, dbPath, files);
  await sayConfirmed(
    warnings,
    toldMissing(synced).filter((p) => !files.has(p) && !open.includes(p)),
  );
  return {
    missing:
      synced?.missing && open.length > 0
        ? { ...synced.missing, files: open, unproven: open }
        : null,
  };
}

/** Say which files `--confirm-missing` confirmed. */
async function sayConfirmed(warnings: CloudWarning[], files: readonly string[]): Promise<void> {
  const { namedByFolder } = await import('../store/snapshot-files.js');
  warnings.push({
    code: 'W_NEXUS_FILES_CONFIRMED',
    message:
      files.length > 0
        ? `confirmed as removed on purpose: ${namedByFolder(files)}`
        : 'nothing to confirm: no missing file was named before',
  });
}

/** A file as a snapshot's own manifest lists it. */
type BundledFile = PortableBundleManifest['projects'][number]['files'][number];

/**
 * Whether a download failed because the bundle is not there: Cleo Nexus answers 424 when its object
 * store lost it, the object store itself 404 or 410 with its own `NoSuchKey`. Without that code the
 * answer may be a proxy's, and `E_BLOB_MISSING` alone says nothing: every failed download has it.
 */
const bundleMissing = (err: NexusError): boolean =>
  err.code === 'E_BLOB_MISSING' &&
  (err.status === 424 ||
    ([404, 410].includes(err.status) && err.details?.['storeCode'] === 'NoSuchKey'));

/**
 * Whether a snapshot is gone for good: nobody has it any more, or its content is wrong. Any other
 * failure (no network, a server that is down, no access, a full disk) can pass.
 */
function goneForGood(err: unknown): boolean {
  if (err instanceof PortableBundleError) return true;
  if (!(err instanceof NexusError))
    return err instanceof Error && 'code' in err && /^(?:TAR|Z)_/.test(String(err.code));
  return (
    bundleMissing(err) ||
    (err.code === 'E_NOT_FOUND' && err.status === 404) ||
    (err.code === 'E_BLOB_INTEGRITY' && err.status === 0)
  );
}

/** The wait before a snapshot that could not be read is read again. */
const READ_AGAIN_MS = 1_000;

/**
 * The files of a snapshot this store has no list of, read from the snapshot itself (T16798).
 *
 * @returns The files, or why the snapshot can never be read again (it failed so twice).
 * @throws {NexusAccountError} `E_NEXUS_VAULT_REFUSED` when it could not be read now, or only by a newer CLEO.
 */
async function filesOfSnapshot(a: {
  readonly conn: NexusVaultConnection;
  readonly t: VaultTarget;
  readonly journal: Journal;
  readonly signers: TrustedSigners;
  readonly parent: Checkpoint;
}): Promise<{ readonly files: BundledFile[] } | { readonly gone: string }> {
  const { conn, t, parent } = a;
  const failures: unknown[] = [];
  while (failures.length < 2) {
    if (failures.length > 0) await new Promise((done) => setTimeout(done, READ_AGAIN_MS));
    try {
      return {
        files: await withParentBundle(a.journal, parent, a.signers, (_dir, manifest) =>
          (
            (t.scope === 'global' ? manifest.global?.home : manifest.projects[0])?.files ?? []
          ).filter((f) => !f.secret),
        ),
      };
    } catch (err) {
      failures.push(err);
      if (err instanceof NewerBundleError) break;
    }
  }
  const last = failures.at(-1);
  const newer = last instanceof NewerBundleError;
  if (!newer && failures.every(goneForGood)) return { gone: failureText(last) };
  const err = vaultError(
    'E_NEXUS_VAULT_REFUSED',
    newer
      ? `this store has no list of the files in snapshot ${parent.checkpointId}, and a newer CLEO made that snapshot, so a lost file would go unnoticed`
      : `this store has no list of the files in snapshot ${parent.checkpointId} and could not read it now (${failureText(last)}), so a lost file would go unnoticed`,
    newer
      ? 'no snapshot was written; upgrade CLEO on this computer, then run the same command again'
      : 'no snapshot was written; run the same command again when Cleo Nexus can be reached',
  );
  recordRefusal(conn, t, err);
  throw err;
}

/**
 * Compare the files of the next snapshot by name with the last one this store
 * synced (T16798), before anything is uploaded and after
 * {@link assertKnownSnapshotDocumentBlobs}. Only the files of the next snapshot
 * count: one that lies on disk but is not in it is missing like any other. Bytes
 * the store still refers to stop the snapshot, whatever was confirmed or said to
 * be removed, and so does a sudden large loss. Other missing files are a warning
 * that is kept until they are back or `--confirm-missing` ends it. That confirms
 * only what was named before; a file nobody was told about is judged as ever.
 *
 * @throws {NexusAccountError} `E_NEXUS_VAULT_REFUSED`, which names the files and the way back.
 */
async function checkMissingFiles(a: {
  readonly conn: NexusVaultConnection;
  readonly t: VaultTarget;
  readonly journal: Journal;
  readonly signers: TrustedSigners;
  readonly parent: Checkpoint | null;
  readonly synced: VaultStreamState | null;
  readonly git: GitTracking;
  /** The next snapshot's plain files with their digests, and its `cleo.db`, as extracted. */
  readonly files: ReadonlyMap<string, string>;
  readonly dbPath: string;
  readonly confirm: boolean;
  /** Set when that snapshot is a saved cut, which only a new cut replaces. */
  readonly savedCut?: SavedCut;
  readonly warnings: CloudWarning[];
}): Promise<MissingChecked> {
  const { conn, t, parent, synced, git, files: now } = a;
  if (parent === null) return { missing: null, confirmed: false, compared: true };
  const syncs = isJournalSnapshot(parent);
  const before = synced?.missing;
  let listed = synced?.files && Object.keys(synced.files);
  if (listed === undefined) {
    const read = await filesOfSnapshot({ conn, t, journal: a.journal, signers: a.signers, parent });
    if ('gone' in read) {
      // Nobody can compare any more, and that must not stop this store for ever: every document
      // without bytes is named, as it may be one that snapshot still had.
      a.warnings.push({
        code: 'W_NEXUS_FILES_NOT_COMPARED',
        message: `this store has no list of the files in snapshot ${parent.checkpointId}, and that snapshot cannot be read any more (${read.gone}), so files that are gone from here could not be compared`,
      });
      const named = new Set(before?.files.map(blobAddress));
      const unproven = [
        ...stillUnproven(synced, a.dbPath, now),
        ...documentBlobsWithoutBytes(a.dbPath, now)
          .filter((sha) => !named.has(sha))
          .map((sha) => `blobs/blobs/${sha}`),
      ];
      if (unproven.length === 0)
        return { missing: before ?? null, confirmed: false, compared: false };
      const missing = {
        since: before?.since ?? new Date().toISOString(),
        snapshot: before?.snapshot ?? parent.checkpointId,
        files: [...new Set([...(before?.files ?? []), ...unproven])].sort(),
        unproven: unproven.sort(),
        unread: [...new Set([...(before?.unread ?? []), parent.checkpointId])],
      };
      const warning = filesMissingWarning({ missing }, t.scope);
      if (warning) a.warnings.push(warning);
      return { missing, confirmed: false, compared: false };
    }
    const inParent = read.files;
    // The export had no list to check the documents against: it has one now.
    assertKnownSnapshotDocumentBlobs(
      t,
      {
        lastCheckpointId: parent.checkpointId,
        files: Object.fromEntries(inParent.map((f) => [f.relPath, f.sha256])),
      },
      a.dbPath,
      now,
      { conn, syncs, savedCut: a.savedCut },
    );
    listed = inParent.filter((f) => f.gitTracked !== true).map((f) => f.relPath);
  }
  const { sectionRoot } = sectionScan(t);
  const own = snapshotsOwn(t, git, synced, listed);
  const unproven = new Set(before?.unproven);
  const open = stillUnproven(synced, a.dbPath, now);
  const missedBefore = snapshotsOwn(t, git, synced, before?.files ?? []).filter(
    (p) => !unproven.has(p),
  );
  const { readRemovedFiles } = await import('../store/blob-keep.js');
  const { documentsByContent, missingFromSnapshot, namedByFolder } = await import(
    '../store/snapshot-files.js'
  );
  const { openNativeDatabase } = await import('../store/sqlite-native.js');
  const db = openNativeDatabase(a.dbPath, { readonly: true, enableWal: false });
  const told = new Set(
    a.confirm ? toldMissing(synced).filter((p) => !now.has(p) && !open.includes(p)) : [],
  );
  let all: ReturnType<typeof missingFromSnapshot>;
  // What the store refers to is judged without the confirmation: that never covers it.
  let referred: ReturnType<typeof missingFromSnapshot>['referred'];
  let left: ReturnType<typeof missingFromSnapshot>;
  try {
    const removed = readRemovedFiles(sectionRoot);
    const documentOf = documentsByContent(db);
    const compare = (known: readonly string[]) =>
      missingFromSnapshot({ known, now: new Set(now.keys()), documentOf, removed });
    all = compare(own);
    referred = compare([...new Set([...own, ...missedBefore])]).referred;
    left = told.size > 0 ? compare(own.filter((p) => !told.has(p))) : all;
  } finally {
    db.close();
  }
  const { other, large } = left;
  if (referred.length > 0 || large !== null) {
    const documents = referred.slice(0, 10).map((r) => `${r.path} (document ${r.document})`);
    const confirmable = other.length > 0 ? ` ${confirmMissing(t.scope)}` : '';
    const err = vaultError(
      'E_NEXUS_VAULT_REFUSED',
      [
        referred.length > 0
          ? `${referred.length} file(s) this store still refers to are gone: ${documents.join(', ')}${referred.length > documents.length ? ', …' : ''}`
          : '',
        large !== null
          ? `much of the last snapshot is gone at once: ${large}. ${namedByFolder([...referred.map((r) => r.path), ...other])}`
          : other.length > 0
            ? `also gone: ${namedByFolder(other)}`
            : '',
      ]
        .filter(Boolean)
        .join('. '),
      a.savedCut
        ? cutsAgain(a.savedCut, t.scope)
        : `no snapshot was written${syncs ? ', and changes are still sent and received' : ''}. ${bringsFilesBack(syncs, t.scope)}.${confirmable}`,
    );
    recordRefusal(conn, t, err, [...new Set([...all.paths, ...referred.map((r) => r.path)])]);
    throw err;
  }
  if (a.confirm) await sayConfirmed(a.warnings, [...told].sort());
  const confirmed = told.size > 0;
  const files = [...new Set([...missedBefore, ...open, ...other])].filter(
    (p) => !now.has(p) && !told.has(p),
  );
  if (files.length === 0) return { missing: null, confirmed, compared: true };
  const missing = {
    since: before?.since ?? new Date().toISOString(),
    snapshot: before?.snapshot ?? synced?.lastCheckpointId ?? parent.checkpointId,
    files: files.sort(),
    ...(open.length > 0 ? { unproven: open, unread: before?.unread } : {}),
  };
  const warning = filesMissingWarning({ missing }, t.scope);
  if (warning) a.warnings.push(warning);
  return { missing, confirmed, compared: true };
}

/** The stored snapshot has settled what CLEO commands said they removed (T16798). */
async function forgetRemoved(t: VaultTarget): Promise<void> {
  const { forgetRemovedFiles } = await import('../store/blob-keep.js');
  forgetRemovedFiles(sectionScan(t).sectionRoot);
}

/** Take (or renew) the stream's writer lease; `force` takes it from a live holder (a labelled fork). */
async function acquireLease(
  conn: NexusVaultConnection,
  t: VaultTarget,
  force: boolean,
  reason: string,
): Promise<{ lease: CloudVaultLease; forked: boolean }> {
  if (!t.replicaId) throw new Error('acquireLease: no replica');
  try {
    const res = await conn.raw(
      'POST',
      `${streamPath(t.streamId)}/leases`,
      nexusLeaseAcquireSchema,
      {
        role: NEXUS_VAULT_LEASE_ROLE,
        replicaId: t.replicaId,
        ttlSeconds: NEXUS_VAULT_LEASE_TTL_SECONDS,
        force,
        reason,
      },
    );
    const l = res.lease;
    return {
      lease: {
        role: l.role,
        replicaId: l.replicaId,
        deviceId: conn.deviceId,
        deviceName: null,
        expiresAt: l.expiresAt,
        forkedFromReplicaId: l.forkedFromReplicaId ?? null,
        mine: true,
      },
      forked: force && (l.forkedFromReplicaId ?? null) !== null,
    };
  } catch (err) {
    if (err instanceof NexusError && err.code === 'E_LEASE_HELD') {
      const holder = String(err.details?.['replicaId'] ?? 'another replica');
      const until = String(err.details?.['expiresAt'] ?? 'its expiry');
      throw vaultError(
        'E_NEXUS_VAULT_LEASE_HELD',
        `another device holds the write lease on ${t.streamId} (replica ${holder}, until ${until})`,
        'wait for it to push and release (`cleo cloud lease release` on that machine), then `cleo cloud pull`; or `--force` to take it, which labels this snapshot as a fork',
      );
    }
    throw retiredError(t, err) ?? err;
  }
}

/** Hand the writer lease back, ignoring failures (a failed push must not keep it). */
async function releaseLeaseQuietly(conn: NexusVaultConnection, t: VaultTarget): Promise<void> {
  if (!t.replicaId) return;
  try {
    await conn.raw(
      'DELETE',
      `${streamPath(t.streamId)}/leases/${NEXUS_VAULT_LEASE_ROLE}?replicaId=${encodeURIComponent(t.replicaId)}`,
      z.looseObject({}),
    );
  } catch {
    // It expires on its own.
  }
}

/**
 * Every segment after `cursor`, replayed through the journal (signatures and
 * gaps checked, segment/v2 and /v3 alike): the per-segment deltas, and the
 * highest segment `schemaVersion` seen (0 when there is none).
 */
async function replaySegments(
  journal: Journal,
  cursor: PullCursor,
  signers: TrustedSigners,
): Promise<{
  cursor: PullCursor;
  deltas: Array<Record<string, { created: number; deleted: number }>>;
  maxSchemaVersion: number;
}> {
  const deltas: Array<Record<string, { created: number; deleted: number }>> = [];
  let maxSchemaVersion = 0;
  let c = cursor;
  for (;;) {
    const page = await journal.pull(c, signers, 200);
    for (const s of page.segments) {
      deltas.push(s.meta.deltas);
      maxSchemaVersion = Math.max(maxSchemaVersion, s.meta.schemaVersion);
    }
    c = page.cursor;
    if (page.segments.length === 0 || c.after >= page.head) {
      return { cursor: c, deltas, maxSchemaVersion };
    }
  }
}

/**
 * What works on a stream the change journal writes (its head snapshot is
 * checkpoint/v3), for every message that would otherwise say "push" (T13034).
 * A build where `sync.push` is unreleased cannot join the journal, since `cleo sync enable push`
 * refuses there (T13851). While it is unreleased no released CLEO ships it either, so the remedy
 * never sends the user to `cleo self-update`: a pre-release or allowUnreleased build started the
 * journal, and pull, restore and verify keep working (T13856).
 *
 * @param pushReleased - Whether this build ships `sync.push`; defaults to the release state.
 * @returns The remedy clause, naming only commands this build can run.
 */
export function journalStreamRemedy(pushReleased = !UNRELEASED_FLAGS.has('sync.push')): string {
  if (pushReleased) {
    return 'on this stream local changes travel through the change journal (`sync.push`), and with it on a vault push checkpoints the journal (T12999); a store that has not joined it joins with `cleo sync enable push`, which keeps its own rows and merges them into the stream (T13466); `cleo cloud pull`, `cleo cloud restore` and `cleo cloud verify` still work';
  }
  return `on this stream local changes travel through the change journal (\`sync.push\`), which checkpoints the stream (T12999) and which this CLEO cannot run: ${SYNC_PUSH_UNRELEASED_CLAUSE}; \`cleo cloud pull\`, \`cleo cloud restore\` and \`cleo cloud verify\` keep working`;
}

/** Why no CLEO can push while `sync.push` is unreleased (T13856): no release ships it yet. */
const SYNC_PUSH_UNRELEASED_CLAUSE =
  '`sync.push` is not released yet, so a pre-release or allowUnreleased CLEO build started this journal and no released CLEO can push to it yet (T13856)';

/**
 * The fix for E_SYNC_DISABLED: turn the journal on where this build can, and otherwise say that no
 * released CLEO can yet (T13856), never naming `cleo sync enable push` where it refuses.
 *
 * @param pushReleased - Whether this build ships `sync.push`; defaults to the release state.
 * @returns The fix text.
 */
export function syncDisabledRemedy(pushReleased = !UNRELEASED_FLAGS.has('sync.push')): string {
  if (pushReleased) return 'turn the change journal on first: `cleo sync enable push`';
  return `the change journal is off here and this CLEO cannot turn it on: ${SYNC_PUSH_UNRELEASED_CLAUSE}; \`cleo cloud pull\`, \`cleo cloud restore\` and \`cleo cloud verify\` keep working`;
}

/**
 * The way on for a store Cleo Nexus retired (T16797). A project's copy can take a new id and send what
 * waits. The global store has no such command.
 */
export const RETIRED_REMEDY: Readonly<Record<CloudVaultScope, string>> = {
  project:
    'Nothing is lost here. If you still work in this copy, run `cleo project link --rebind`, then `cleo cloud sync`: it gets a new id and sends what waits. If another copy took over, work there and leave this one.',
  global:
    'Nothing is lost while this store stays as it is. `cleo cloud pull --scope global --force` takes the cloud copy instead, but changes that were not sent are then only in the backup it makes first.',
};

const W_JOURNAL_UNREAD = 'W_NEXUS_VAULT_JOURNAL_UNREAD';
/** What a store that reads only snapshots does about journal changes past the head (T13867). */
const JOURNAL_UNREAD_REMEDY =
  'join the change journal with `cleo sync enable push` to receive them, or run `cleo cloud push` on a device that writes the journal (its push checkpoints the journal, T12999), then pull again';

/**
 * The change-journal segments past a checkpoint/v3 head that this store does
 * not hold (T13867): it reads snapshots only, so the head is all it has, and
 * every segment past the head's `coversSeq` is missing from it. A store is on
 * the journal when it holds a genesis cut of the stream AND `sync.push` or
 * `sync.pull` is on: a cut alone, as a restored bundle could carry, does not
 * make it one. 0 for any other head, or a store on the journal.
 */
async function journalUnread(
  t: VaultTarget,
  headSeq: number,
  headCp: Checkpoint | null | undefined,
): Promise<number> {
  if (!headCp || !isJournalSnapshot(headCp) || headSeq <= headCp.coversSeq) return 0;
  if (fs.existsSync(t.dbPath)) {
    const { openNativeDatabase } = await import('../store/sqlite-native.js');
    const db = openNativeDatabase(t.dbPath, { readonly: true, enableWal: false });
    try {
      const on = isSyncFlagOn(db, 'sync.push') || isSyncFlagOn(db, 'sync.pull');
      if (on && genesisCutOf(db, t.streamId) !== undefined) return 0;
    } finally {
      db.close();
    }
  }
  return headSeq - headCp.coversSeq;
}

/**
 * The advice for a store whose sync was turned off on purpose (T16333), which takes the place of
 * every remedy that would turn it on.
 *
 * @returns The record and the advice, or null when nobody turned it off.
 */
async function syncOff(
  t: Pick<VaultTarget, 'scope' | 'dbPath' | 'streamId'>,
): Promise<{ disabled: CloudSyncDisabled; advice: string } | null> {
  if (!fs.existsSync(t.dbPath)) return null;
  const [{ openNativeDatabase }, { conflictCounts }] = await Promise.all([
    import('../store/sqlite-native.js'),
    import('../store/sync/conflicts.js'),
  ]);
  const db = openNativeDatabase(t.dbPath, { readonly: true, enableWal: false });
  try {
    const disabled = readSyncDisabled(db);
    if (disabled === null) return null;
    const inbox = hasTable(db, '_sync_inbox') ? inboxCounts(db, t.streamId) : {};
    const waiting = UNRESOLVED_INBOX_STATUSES.reduce((sum, s) => sum + (inbox[s] ?? 0), 0);
    const openConflicts = hasTable(db, '_sync_conflict') ? conflictCounts(db, t.streamId).open : 0;
    return {
      disabled,
      advice: syncOffAdvice({ disabled, scope: t.scope, waiting, openConflicts }),
    };
  } finally {
    db.close();
  }
}

/** Whether a snapshot is checkpoint/v3: the change journal writes its stream (T13034). */
function isJournalSnapshot(cp: Checkpoint | null | undefined): boolean {
  return cp !== null && cp !== undefined && manifestVersion(cp.manifest) === 3;
}

/**
 * Why this CLEO cannot push to the stream at all (T13034), or `null`: the
 * stream holds data of a newer sync schema (a segment, or the head snapshot,
 * above {@link SYNC_SCHEMA_VERSION}), so a snapshot stamped with the older
 * schema would sit below what the stream already reached; or the head
 * snapshot records a vault manifest format this CLEO does not recognise, so this store
 * cannot even tell whether it changed. Checked on the stream head before the
 * export and the lease (`maxSchemaVersion`, which the server raises on every
 * append), and on the replayed window again before the delta segment, for a
 * segment appended in between.
 */
function aheadOfThisCleo(
  t: VaultTarget,
  schemaVersion: number,
  parent: Checkpoint | null,
): NexusAccountError | null {
  if (schemaVersion > SYNC_SCHEMA_VERSION) {
    return streamUpgradedError(
      `${t.streamId} holds data of sync schema ${schemaVersion}, newer than the schema ${SYNC_SCHEMA_VERSION} this CLEO writes`,
      'nothing was written; upgrade CLEO on this machine, then push again',
    );
  }
  if (parent && vaultManifestFormat(parent.manifest, hashKeyOf(t.dataKey)) === 'unknown') {
    return streamUpgradedError(
      `the head snapshot ${parent.checkpointId} records a vault manifest format this CLEO does not recognise (this CLEO hashes format ${VAULT_MANIFEST_FORMAT_VERSION}; a different vault format wrote it, most likely a newer CLEO)`,
      'nothing was written; if a newer CLEO pushed it, upgrade CLEO on this machine, then push again (`cleo cloud vault` shows which device pushed it)',
    );
  }
  return null;
}

/**
 * The refusal of a push that would write over a checkpoint/v3 head (T13034).
 * The server refuses a v2 checkpoint after a v3 one (`E_STREAM_VERSION`,
 * reason `stream-v3`), and the vault writes v2 only: a v3 checkpoint carries
 * the journal's replay pin, which endorsers recompute by replay, and its
 * bundle carries the unresolved journal entries (journal spec §2.11 §6, §7).
 * A store snapshot has neither, so the vault never claims them. Raised after
 * the up-to-date check (an unchanged store reports up-to-date) and before the
 * lease, upload or delta segment, so it never appends a segment it would
 * orphan.
 */
function journalStreamRefusal(t: VaultTarget, parent: Checkpoint): NexusAccountError {
  return streamUpgradedError(
    `${t.streamId} takes only checkpoint/v3 snapshots: its head snapshot ${parent.checkpointId} is one (the change journal writes this stream), and the server refuses the checkpoint/v2 snapshots this CLEO's vault writes after it`,
    `nothing was written; ${journalStreamRemedy()}`,
  );
}

function streamUpgradedError(message: string, fix: string): NexusAccountError {
  return vaultError('E_NEXUS_VAULT_STREAM_UPGRADED', message, fix);
}

/**
 * A warning when a snapshot's hashes use another vault manifest format than
 * this CLEO's (T13034): every table then compares as changed, so a verdict
 * or a pending-change list against it says nothing. `null` when the formats
 * match or there is no snapshot.
 */
function formatWarning(t: VaultTarget, cp: Checkpoint | null | undefined): CloudWarning | null {
  if (!cp) return null;
  const format = vaultManifestFormat(cp.manifest, hashKeyOf(t.dataKey));
  // Format 2 is compared in its own terms (local rows counted, T13808).
  if (format !== 'unknown' && format >= 2) return null;
  return {
    code: 'W_NEXUS_VAULT_FORMAT',
    message:
      format === 'unknown'
        ? `snapshot ${cp.checkpointId} records a vault manifest format this CLEO does not recognise (this CLEO hashes format ${VAULT_MANIFEST_FORMAT_VERSION}; a different vault format wrote it, most likely a newer CLEO), so tables compared with it read as changed; if a newer CLEO pushed it, upgrade CLEO on this machine`
        : `snapshot ${cp.checkpointId} was hashed under vault manifest format ${format}, older than this CLEO's (${VAULT_MANIFEST_FORMAT_VERSION}), so tables compared with it read as changed; the next push records the current format`,
  };
}

/**
 * The checkpoints whose author signature (or a live device's endorsement)
 * verifies against the trusted signers. Each one that does not is reported
 * when `warnings` is given and left out (T13007), so no verdict, comparison
 * or refusal is decided from a manifest the server could have forged.
 */
function trustedCheckpoints(
  journal: Journal,
  cps: readonly Checkpoint[],
  signers: TrustedSigners,
  warnings: CloudWarning[] | null,
): Checkpoint[] {
  return cps.filter((cp) => {
    try {
      journal.verifyCheckpoint(cp, signers);
      return true;
    } catch (err) {
      warnings?.push({
        code: 'W_NEXUS_VAULT_UNTRUSTED_SNAPSHOT',
        message: `snapshot ${cp.checkpointId}: ${err instanceof Error ? err.message : String(err)}`,
      });
      return false;
    }
  });
}

/**
 * What this store last synced with on the stream. A push whose state write
 * was lost (a crash between the checkpoint and the state file, T13007) left
 * its in-flight mark and the head as this device and replica's own snapshot
 * over the marked parent: that head is what this store holds, so it counts
 * as synced (`adopted`; push and pull record it). Without the mark (a store
 * restored to an older snapshot of its own) nothing is adopted.
 */
function syncedState(
  conn: NexusVaultConnection,
  t: VaultTarget,
  trusted: readonly Checkpoint[],
  headCheckpointId: string | null,
): { state: VaultStreamState | null; adopted: Checkpoint | null } {
  const recorded = conn.state.stream(conn.apiUrl, conn.userId, t.streamId, t.storeRoot);
  const head = trusted.find((c) => c.checkpointId === headCheckpointId);
  if (
    head !== undefined &&
    t.replicaId !== null &&
    head.deviceId === conn.deviceId &&
    head.replicaId === t.replicaId &&
    recorded?.pushInFlight !== undefined &&
    head.checkpointId !== recorded.lastCheckpointId &&
    head.parentCheckpointId === recorded.pushInFlight.parentCheckpointId
  ) {
    // The mark carries the pushed snapshot's marks and digests (#1773 R6).
    const pushed = recorded.pushInFlight;
    const gitTracked = pushed.gitTracked ?? recorded.gitTracked;
    // An older CLEO's mark says nothing of missing files: what was recorded stays (T16798).
    const missing = pushed.missing === undefined ? recorded.missing : pushed.missing;
    return {
      state: {
        lastCheckpointId: head.checkpointId,
        lastCoversSeq: head.coversSeq,
        updatedAt: head.createdAt,
        ...(gitTracked !== undefined ? { gitTracked } : {}),
        ...(pushed.files !== undefined ? { files: pushed.files } : {}),
        ...(missing ? { missing } : {}),
      },
      adopted: head,
    };
  }
  return { state: recorded, adopted: null };
}

/** What a sync records besides the snapshot (T13019, T13038). */
interface SyncRecord {
  /** Paths the snapshot marks as git-tracked (project scope). */
  gitTracked: readonly string[];
  /** The snapshot's plain files, path to digest prefix ({@link syncFiles}); absent when not known. */
  files?: Readonly<Record<string, string>>;
  /** Only files were taken, so a refused snapshot of this store stays refused (T16797). */
  keepRefused?: true;
  /** What the snapshot lacks of earlier ones (T16798); null once confirmed. */
  missing?: VaultStreamState['missing'] | null;
  /** Another stream key to record it under (the stream a project's link names). */
  streamId?: string;
}

/** Length of the digest prefix a sync records per file: 128 bits tell edits apart. */
const SYNC_FILE_DIGEST_LENGTH = 32;

/** Per-path digests as a sync records them (the digest prefix). */
function syncFiles(files: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries([...files].map(([p, d]) => [p, d.slice(0, SYNC_FILE_DIGEST_LENGTH)]));
}

/** Record that this store holds `cp` on the stream, with its marks and per-path digests. */
function saveSynced(
  conn: NexusVaultConnection,
  t: VaultTarget,
  cp: Checkpoint,
  record: SyncRecord,
): void {
  conn.state.saveStream(conn.apiUrl, conn.userId, record.streamId ?? t.streamId, t.storeRoot, {
    lastCheckpointId: cp.checkpointId,
    lastCoversSeq: cp.coversSeq,
    gitTracked: t.scope === 'project' ? record.gitTracked : [],
    ...(record.files !== undefined ? { files: record.files } : {}),
    ...(record.keepRefused ? { keepRefused: true } : {}),
    ...(record.missing !== undefined ? { missing: record.missing } : {}),
  });
}

/** The marks of the snapshot this store last synced; a global store has none (T13038). */
function syncedMarks(t: VaultTarget, synced: VaultStreamState | null): string[] {
  return t.scope === 'project' ? (synced?.gitTracked ?? []) : [];
}

/**
 * The paths a push marks as git-tracked (T13019, T13038): the marks of the
 * snapshot this store last synced, so tracked-ness travels with the data and
 * converges across checkouts, plus what this checkout's git tracks. A global
 * store marks nothing.
 */
function trackedForPush(
  t: VaultTarget,
  git: GitTracking,
  synced: VaultStreamState | null,
): ReadonlySet<string> {
  if (t.scope !== 'project') return new Set();
  return new Set([...git.tracked, ...syncedMarks(t, synced)]);
}

/**
 * The paths left out of the file-inventory hash this store compares when it
 * has no per-path digests of its last sync (T13019): in a checkout, what its
 * git tracks and what that snapshot marks. A machine without git leaves
 * nothing out: it holds the snapshot's copies of marked files, so without
 * digests to judge them by they count as changed, never skipped (#1773 R6).
 */
function untrackedComparison(
  t: VaultTarget,
  git: GitTracking,
  synced: VaultStreamState | null,
): ReadonlySet<string> {
  if (git.mode !== 'known') return new Set();
  return new Set([...git.tracked, ...syncedMarks(t, synced)]);
}

/**
 * The plain files this store changed since the snapshot it last synced,
 * judged path by path against the digests that sync recorded (T13038):
 * added, removed or edited. In a checkout, paths git owns are skipped (tracked
 * here, or marked by that snapshot). A machine without git compares every
 * path, marked ones included, since it holds the snapshot's copies: an edit
 * there is a local change. `null` when the sync recorded no digests (an older
 * state, a recovered push) or git cannot say: the inventory hash decides.
 *
 * @returns Changed paths, sorted, or `null`.
 */
function fileChangesSinceSync(
  local: ReadonlyMap<string, string>,
  t: VaultTarget,
  git: GitTracking,
  synced: VaultStreamState | null,
): string[] | null {
  const recorded = synced?.files;
  if (git.mode === 'unknown' || recorded === undefined) return null;
  const marked = new Set(syncedMarks(t, synced));
  // An older CLEO recorded the goal folders too (T16694).
  const skip = (p: string) =>
    staysHere(t, p) || (git.mode === 'known' && (git.tracked.has(p) || marked.has(p)));
  const out = new Set<string>();
  for (const [p, digest] of local) {
    if (!skip(p) && recorded[p] !== digest.slice(0, SYNC_FILE_DIGEST_LENGTH)) out.add(p);
  }
  for (const p of Object.keys(recorded)) if (!skip(p) && !local.has(p)) out.add(p);
  return [...out].sort();
}

/**
 * Compare this store with a snapshot it synced, table by table (T13038): the
 * file inventory is judged path by path when `changes` is known, else by its
 * hash (without it when git cannot say, {@link comparable}). A database only
 * the snapshot has, in a goal folder, came from an older CLEO (T16694).
 */
function compareWithSynced(
  local: Pick<VaultManifest, 'tables'>,
  snapshot: Pick<VaultManifest, 'tables'>,
  git: GitTracking,
  changes: readonly string[] | null,
): ReturnType<typeof compareVaultManifests> {
  const rows = compareVaultManifests(local, comparable(snapshot, git)).filter(
    (r) =>
      r.localRows !== null ||
      r.table === vaultDatabaseKey('goals.db') ||
      !r.table.startsWith(`${vaultDatabaseKey('goals/')}_`),
  );
  if (changes === null) return rows;
  return rows.map((r) => (r.table === VAULT_FILES_KEY ? { ...r, match: changes.length === 0 } : r));
}

/**
 * The changes a pull must not overwrite (T13850): {@link compareWithSynced},
 * except that `cleo.db` tables count as unchanged when the authored digests
 * agree, since then they differ only in what memory reads wrote (retrieval
 * log, citation counters), and the snapshot may replace that.
 */
function changesToKeep(
  local: Pick<VaultManifest, 'tables'>,
  snapshot: Pick<VaultManifest, 'tables'>,
  git: GitTracking,
  changes: readonly string[] | null,
): ReturnType<typeof compareVaultManifests> {
  const rows = compareWithSynced(local, snapshot, git, changes);
  if (!sameVaultAuthoredState(local, snapshot)) return rows;
  return rows.map((r) => (isSnapshotAuthoritativeKey(r.table) ? r : { ...r, match: true }));
}

/**
 * This device's local-only change journal, emptied in every vault snapshot
 * (T13042): capture, undo and quarantined images, and apply intents (T12757),
 * hold values the snapshot strips, and a restore takes these tables from the
 * live store anyway.
 */
/**
 * The merge state a journal checkpoint carries for the rows it holds (journal
 * spec §2.10: row meta travels inside checkpoint bundles): a restore keeps
 * the snapshot's, never this machine's, so the restored rows keep their HLCs
 * and a JOIN can push and pull them (T13312).
 */
const JOURNAL_SNAPSHOT_CARRIED: ReadonlySet<string> = new Set([
  '_sync_row_meta',
  '_sync_field_leave',
  // The checkpoint's unresolved transactions travel in its bundle (§2.11 §6; the
  // export keeps only those rows): a restore pulls on after coversSeq, so a
  // pending one would never arrive again (T12999).
  '_sync_inbox',
]);

const VAULT_CLEARED_JOURNAL_TABLES = [
  '_sync_capture',
  '_sync_undo',
  // The undo's row values (T12535): a rewound delete's secret columns.
  '_sync_row_undo',
  '_sync_frame',
  '_sync_quarantine',
  '_sync_apply_intent',
  // Where this device's pull stands (T12343 S5-1): a restored store resumes
  // from the checkpoint it restored, never from another device's position.
  '_sync_cursor',
  '_sync_seen_txn',
  // Its floor goes with it: a floor without its seen rows would refuse
  // every transaction below it (T13318).
  '_sync_seen_floor',
];

/** The account key a global snapshot seals its credential cells under (T13530). */
interface VaultCredentialSeal {
  /** The account master key. */
  masterKey: Uint8Array;
  /** Receives a warning for each credential this machine cannot decrypt. */
  warn: (w: CloudWarning) => void;
}

/**
 * Export the store the way the vault snapshots it: no plaintext secrets, no
 * `strip` columns (T13007), no local change journal (T13042), and for the
 * global store without machine-local state or the config home (T12968). A
 * global snapshot carries its credential cells sealed under the account key
 * when `seal` is given, so a device that restores it can use them (T13530).
 */
async function exportVaultBundle(
  t: VaultTarget,
  outputPath: string,
  label: string,
  tracked: ReadonlySet<string>,
  seal: VaultCredentialSeal | null,
  inspect?: (snapshotPath: string) => Promise<void>,
): Promise<void> {
  await exportPortableBundle({
    ...(inspect ? { inspectSnapshot: inspect } : {}),
    // Only the unresolved receive rows travel: a journal checkpoint's pending
    // transactions, never the whole history (T12999).
    keepRows: { _sync_inbox: { column: 'status', values: UNRESOLVED_INBOX_STATUSES } },
    scope: t.scope === 'global' ? 'global' : 'project',
    ...(t.scope === 'project' ? { projectRoot: t.storeRoot } : {}),
    ...(t.scope === 'global'
      ? { globalHomeExclusions: VAULT_GLOBAL_EXCLUSIONS, includeConfigHome: false }
      : {}),
    ...(t.scope === 'project' && tracked.size > 0 ? { gitTrackedFiles: tracked } : {}),
    stripColumns: vaultStripColumns(tableScopeOf(t)),
    clearTables: VAULT_CLEARED_JOURNAL_TABLES,
    ...(t.scope === 'global' && seal !== null
      ? {
          sealCredentials: async (snapshotPath: string) => {
            const { sealSnapshotCredentials, secretValuesKey } = await import('./secret-seal.js');
            return sealSnapshotCredentials(snapshotPath, secretValuesKey(seal.masterKey), {
              cleoHome: t.storeRoot,
              warn: seal.warn,
            });
          },
        }
      : {}),
    outputPath,
    label,
  });
}

/**
 * What git says about a project section's plain files (T13019). Paths git
 * tracks are git's job: the vault neither compares, overwrites nor removes
 * them in a checkout, and places them only into a directory that is not one.
 *
 * - `none`: not a git checkout (the global home, or a directory with no
 *   repository above it): every file is the vault's.
 * - `known`: `tracked` holds the section's tracked paths (relative to `.cleo/`).
 * - `unknown`: a checkout git could not list (timeout, broken repository, no
 *   git): no file is compared, overwritten or removed.
 */
interface GitTracking {
  mode: 'none' | 'known' | 'unknown';
  tracked: ReadonlySet<string>;
}

/** How long `git ls-files` may run before the vault treats tracking as unknown. */
const GIT_LS_FILES_TIMEOUT_MS = 15_000;

/** Largest `git ls-files` output read (the `.cleo/` pathspec of a large repository). */
const GIT_LS_FILES_MAX_BYTES = 64 * 1024 * 1024;

/** The store's git tracking, each side from its own checkout (T13019). */
function gitTracking(t: VaultTarget): GitTracking {
  const none: GitTracking = { mode: 'none', tracked: new Set() };
  if (t.scope === 'global') return none;
  let dir = path.resolve(t.storeRoot);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const up = path.dirname(dir);
    if (up === dir) return none;
    dir = up;
  }
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '--', '.cleo'],
      boundedExecOptions({
        cwd: t.storeRoot,
        encoding: 'utf8',
        timeout: GIT_LS_FILES_TIMEOUT_MS,
        maxBuffer: GIT_LS_FILES_MAX_BYTES,
        stdio: ['ignore', 'pipe', 'ignore'],
        // The store's own checkout, never one an inherited GIT_* names (T14189).
        env: discoveryEnv(),
      }),
    );
    const tracked = new Set<string>();
    for (const p of out.split('\0'))
      if (p.startsWith('.cleo/')) tracked.add(p.slice('.cleo/'.length));
    return { mode: 'known', tracked };
  } catch {
    return { mode: 'unknown', tracked: new Set() };
  }
}

/** The warning for a checkout git could not list (T13019). */
function gitUnknownWarning(t: VaultTarget): CloudWarning {
  return {
    code: 'W_NEXUS_VAULT_GIT_UNKNOWN',
    message: `git could not list the tracked files of ${t.storeRoot}; the vault leaves every plain file under .cleo/ alone (not compared, overwritten or removed) until it can`,
  };
}

/**
 * A manifest as this store can compare it: without the file inventory when
 * git tracking is unknown, since local files are then left alone (T13019).
 */
function comparable<M extends Pick<VaultManifest, 'tables'>>(m: M, git: GitTracking): M {
  if (git.mode !== 'unknown' || !Object.hasOwn(m.tables, VAULT_FILES_KEY)) return m;
  const { [VAULT_FILES_KEY]: _files, ...tables } = m.tables;
  return { ...m, tables };
}

/**
 * The vault manifest of an extracted bundle: the syncing tables of its
 * `cleo.db`, one entry per other database of the section, and one entry for
 * its plain-file inventory (T12969), so a change anywhere in the bundle is seen.
 * Checked against a checkpoint hashed under format 2 (`like`), rows local by
 * row-identity spec are counted as that format did (T13808).
 */
async function snapshotManifest(
  extractDir: string,
  manifest: PortableBundleManifest,
  t: VaultTarget,
  like?: Manifest,
): Promise<{
  vault: VaultManifest;
  dbPath: string;
  files: Map<string, string>;
  localRows: Record<string, number>;
}> {
  const section = t.scope === 'global' ? manifest.global?.home : manifest.projects[0];
  const entry = section?.databases.find((d) => d.role === 'primary' && d.relPath === 'cleo.db');
  if (!section || !entry) {
    throw vaultError('E_NEXUS_VAULT_VERIFY_FAILED', 'the snapshot holds no primary cleo.db');
  }
  // A restore relocates a project's primary store from its original path; a
  // global store, and every other database, is placed as is.
  const root =
    t.scope === 'global' ? null : (manifest.projects[0]?.originalPath ?? section.originalRoot);
  const hashKey = hashKeyOf(t.dataKey);
  const dbPath = path.join(extractDir, entry.bundlePath);
  const likeFormat = like ? vaultManifestFormat(like, hashKey) : VAULT_MANIFEST_FORMAT_VERSION;
  const built = buildVaultManifest(dbPath, {
    scope: tableScopeOf(t),
    hashKey,
    root,
    countLocalRows: likeFormat === 2,
  });
  const vault = built.manifest;
  for (const d of section.databases) {
    if (d === entry) continue;
    vault.tables[vaultDatabaseKey(d.relPath)] = vaultDatabaseEntry(
      path.join(extractDir, d.bundlePath),
      { hashKey, root: null },
    );
  }
  const files: Array<{ relPath: string; sha256: string }> = [];
  const digests = new Map<string, string>();
  for (const f of section.files) {
    if (f.secret || inventoryExcluded(f.relPath)) continue;
    const digest = await vaultFileDigest(path.join(extractDir, f.bundlePath), f.relPath, {
      scope: tableScopeOf(t),
      root,
      sha256: f.sha256,
    });
    digests.set(f.relPath, digest);
    // Tracked by the pusher's git: git's job, out of the hash (T13019). A
    // global snapshot never carries marks, so a flag there is ignored (T13038).
    if (t.scope === 'project' && f.gitTracked === true) continue;
    files.push({ relPath: f.relPath, sha256: digest });
  }
  vault.tables[VAULT_FILES_KEY] = vaultFilesEntry(files, hashKey);
  return { vault, dbPath, files: digests, localRows: built.localRows };
}

/** What the document guard compares with: the last snapshot's files, and those missing since an earlier one. */
type KnownFiles = Pick<VaultStreamState, 'lastCheckpointId' | 'files' | 'missing'>;

/**
 * Refuse known referenced-byte loss in the extracted, not the live, store. It comes before every
 * other check of missing files, and neither `--force` nor `--confirm-missing` waives it. The refusal
 * is kept for `cloud status` (T16797).
 *
 * @param how - The connection, and what decides the way to bring the bytes back: whether the store
 *   syncs, and the saved cut when this is one.
 */
function assertKnownSnapshotDocumentBlobs(
  t: VaultTarget,
  previous: KnownFiles | null | undefined,
  dbPath: string,
  files: ReadonlyMap<string, string>,
  how: {
    readonly conn: NexusVaultConnection;
    readonly syncs: boolean;
    readonly savedCut?: SavedCut;
  },
): void {
  if (previous && (previous.files !== undefined || previous.missing !== undefined)) {
    // A later snapshot went up without these, so only the list of missing files still knows them.
    const unproven = new Set(previous.missing?.unproven);
    const earlier = (previous.missing?.files ?? [])
      .filter((p) => !unproven.has(p))
      .map((p) => [p, blobAddress(p) ?? ''] as const);
    const missing = missingSnapshotDocumentBlobs(
      dbPath,
      { ...Object.fromEntries(earlier), ...previous.files },
      files,
    );
    if (missing.length > 0) {
      const preview = missing
        .slice(0, 10)
        .map(
          (item) =>
            `${item.paths[0]} (document ${JSON.stringify(item.documents[0]?.slice(0, 120))})`,
        );
      const inLast = missing.some((item) => item.paths.some((p) => previous.files?.[p]));
      const source = inLast ? previous.lastCheckpointId : previous.missing?.snapshot;
      const back = how.savedCut
        ? ` ${cutsAgain(how.savedCut, t.scope)}.`
        : inLast
          ? ` ${bringsFilesBack(how.syncs, t.scope)}.`
          : '';
      const err = vaultError(
        'E_NEXUS_VAULT_REFUSED',
        `snapshot refused: ${missing.length} previously present document blob(s) are still referenced but their verified bytes are missing: ${preview.join('; ')}`,
        `preserve the current checkout and recover the named bytes from the last known snapshot ${source}; run \`cleo cloud vault\` to list checkpoints.${back} Do not force this replacement snapshot.`,
      );
      recordRefusal(
        how.conn,
        t,
        err,
        missing.flatMap((item) => item.paths),
      );
      throw err;
    }
  }
}

/** Export and extract the store into `work`, returning its bundle and vault manifest. */
async function exportAndRead(
  t: VaultTarget,
  work: string,
  label: string,
  tracked: ReadonlySet<string>,
  seal: VaultCredentialSeal | null,
  previous: VaultStreamState | null,
  how: { readonly conn: NexusVaultConnection; readonly syncs: boolean },
  inspect?: (snapshotPath: string) => Promise<void>,
): Promise<{
  bundlePath: string;
  vault: VaultManifest;
  gitTracked: string[];
  files: Map<string, string>;
  /** The extracted snapshot's primary `cleo.db`. */
  dbPath: string;
}> {
  const bundlePath = path.join(work, 'snapshot.cleobundle.tar.gz');
  await exportVaultBundle(t, bundlePath, label, tracked, seal, inspect);
  const extractDir = path.join(work, 'x');
  fs.mkdirSync(extractDir);
  await tarExtract({ file: bundlePath, cwd: extractDir });
  const bundleManifest = JSON.parse(
    fs.readFileSync(path.join(extractDir, 'manifest.json'), 'utf8'),
  ) as PortableBundleManifest;
  const { vault, files, dbPath } = await snapshotManifest(extractDir, bundleManifest, t);
  assertKnownSnapshotDocumentBlobs(t, previous, dbPath, files, how);
  return {
    bundlePath,
    vault,
    gitTracked: snapshotGitTracked(bundleManifest, t),
    files,
    dbPath,
  };
}

/** The paths a project snapshot's bundle marks as git-tracked; a global one has none (T13019, T13038). */
function snapshotGitTracked(manifest: PortableBundleManifest, t: VaultTarget): string[] {
  if (t.scope !== 'project') return [];
  return (manifest.projects[0]?.files ?? [])
    .filter((f) => f.gitTracked === true)
    .map((f) => f.relPath);
}

/**
 * The vault manifest of this machine's store as a push would snapshot it, or
 * `null` when it has none, computed from the live databases (one read
 * transaction each) and a walk with the export's own rules: no export, no
 * VACUUM, so `cloud vault`, `verify` and the pull checks stay cheap (#1773 P0).
 * The values match {@link snapshotManifest} of a fresh export: credential
 * columns hash as NULL in every database, as the export clears them. Paths
 * in `untracked` (git-tracked here, or marked by the snapshot it is compared
 * with) are left out of the inventory hash, and every inventory file's digest
 * is returned for a path-by-path comparison (T13038); with tracking unknown
 * the file inventory is left out entirely (T13019). Compared with a
 * checkpoint hashed under format 2 (`like`), rows local by row-identity spec
 * are counted as that format did (T13808).
 */
async function localManifest(
  t: VaultTarget,
  git: GitTracking,
  untracked: ReadonlySet<string>,
  like?: Manifest,
): Promise<{ manifest: VaultManifest; files: Map<string, string> } | null> {
  if (!fs.existsSync(t.dbPath)) return null;
  const { sectionRoot, scan, primaryRel } = sectionScan(t);
  const hashKey = hashKeyOf(t.dataKey);
  const root = t.scope === 'global' ? null : t.storeRoot;
  const vault = buildVaultManifest(t.dbPath, {
    scope: tableScopeOf(t),
    hashKey,
    root,
    countLocalRows: like !== undefined && vaultManifestFormat(like, hashKey) === 2,
  }).manifest;
  for (const rel of scan.sqlite) {
    if (rel === primaryRel) continue;
    try {
      vault.tables[vaultDatabaseKey(rel)] = vaultDatabaseEntry(path.join(sectionRoot, rel), {
        hashKey,
        root: null,
      });
    } catch {
      // Unreadable: the export leaves it out of an unencrypted bundle too.
    }
  }
  const digests = new Map<string, string>();
  if (git.mode === 'unknown') return { manifest: vault, files: digests };
  const files: Array<{ relPath: string; sha256: string }> = [];
  for (const rel of scan.files) {
    if (inventoryExcluded(rel)) continue;
    const digest = await vaultFileDigest(path.join(sectionRoot, rel), rel, {
      scope: tableScopeOf(t),
      root,
    });
    digests.set(rel, digest);
    if (!untracked.has(rel)) files.push({ relPath: rel, sha256: digest });
  }
  vault.tables[VAULT_FILES_KEY] = vaultFilesEntry(files, hashKey);
  return { manifest: vault, files: digests };
}

/**
 * Rows a store writes about this machine on its own: the device's heartbeat
 * row in `nexus_devices`, which login and every CLI start write and the next
 * start rewrites. A restore that replaces it loses nothing, so it never makes
 * a never-synced store hold data of its own (T13853).
 */
async function ownMachineRows(t: VaultTarget): Promise<Record<string, number>> {
  if (t.scope !== 'global') return {};
  const { openNativeDatabase } = await import('../store/sqlite-native.js');
  const db = openNativeDatabase(t.dbPath, { readonly: true, enableWal: false });
  try {
    if (!hasTable(db, 'nexus_devices')) return {};
    const { n } = db
      .prepare('SELECT count(*) AS n FROM nexus_devices WHERE device_id = ?')
      .get(currentDeviceId()) as { n: number | bigint };
    return Number(n) > 0 ? { nexus_devices: Number(n) } : {};
  } finally {
    db.close();
  }
}

/** The walk rules of what this store's snapshots carry. */
const sectionRules = (t: VaultTarget): SectionRules =>
  t.scope === 'global' ? globalHomeRules(VAULT_GLOBAL_EXCLUSIONS) : PROJECT_SHARED_RULES;

/**
 * This store's section as a vault snapshot walks it: the section root, the
 * export's walk rules (so secrets, excluded directories and machine-local
 * global state are never in it) and the primary store's path in it.
 */
function sectionScan(t: VaultTarget): {
  sectionRoot: string;
  scan: SectionScan;
  primaryRel: string;
} {
  const sectionRoot = t.scope === 'global' ? t.storeRoot : path.join(t.storeRoot, '.cleo');
  return {
    sectionRoot,
    scan: scanSection(sectionRoot, sectionRules(t)),
    primaryRel: path.relative(sectionRoot, t.dbPath).split(path.sep).join('/'),
  };
}

/** A registered scratch dir (T15068); callers remove it, and a sweep drops the stale record. */
function tempDir(prefix: string): string {
  return allocateScratch({ owner: 'cloud/nexus-vault', purpose: prefix });
}

/** `cleo cloud push`. */
/**
 * Register a checkpoint of `manifest` over `parent` (T12975): replay the
 * window since the parent, append this replica's count-delta segment when the
 * store's rows differ from the parent plus the window, then push the bundle
 * as the checkpoint. A segment another device appends in between makes the
 * server's count or replica-map check fail: replay once more and retry, once.
 *
 * @returns The stored checkpoint, the delta segment's seq (or null), and the
 *   cursor the checkpoint was signed with.
 */
async function appendCheckpoint(a: {
  readonly conn: NexusVaultConnection;
  readonly t: VaultTarget;
  readonly journal: Journal;
  readonly signers: TrustedSigners;
  readonly parent: Checkpoint | null;
  readonly manifest: Manifest;
  readonly bundlePath: string;
  readonly replicaId: string;
  /** The paths of the bundle's plain files. */
  readonly files: ReadonlySet<string>;
  /** Sees each replayed window before the delta and the checkpoint (a genesis refuses a schema rise). */
  readonly onReplay?: (replay: { readonly maxSchemaVersion: number }) => void;
  /** Mints each attempt's checkpoint id before its upload (a genesis records them, T13302). */
  readonly mintCheckpointId?: () => string;
  /** The files the snapshot lacks, and whether the person confirmed any (T16798). */
  readonly missing?: MissingChecked['missing'];
  readonly confirmed?: boolean;
}): Promise<{ cp: Checkpoint; deltaSegmentSeq: number | null; cursor: PullCursor }> {
  const { conn, t, journal, parent, manifest, bundlePath, replicaId } = a;
  const meansToDrop = [
    ...new Set([
      ...(await goalPartsLeftOut({ ...a, tables: manifest.tables })),
      ...(a.confirmed ? [VAULT_FILES_KEY] : []),
    ]),
  ];
  let deltaSegmentSeq: number | null = null;
  let cp: Checkpoint | null = null;
  let pushedWith: PullCursor | null = null;
  // A segment another device appends between our replay and our checkpoint
  // makes the server's count or replica-map check fail: replay once more
  // (our own delta is then part of the history) and retry (T12975). The
  // retry seals the bundle under a new checkpoint id (the AAD covers it),
  // so the first attempt's uploaded blob is left unreferenced: one orphan
  // per retry, for the server's blob garbage collection.
  for (let attempt = 0; cp === null; attempt++) {
    const replay = await replaySegments(
      journal,
      parent ? cursorFromCheckpoint(parent) : initialPullCursor(),
      a.signers,
    );
    let cursor = replay.cursor;
    // A segment of a newer sync schema appended since the head was read: refused
    // before our delta segment (the push hands the lease back).
    const windowAhead = aheadOfThisCleo(t, replay.maxSchemaVersion, null);
    if (windowAhead) throw windowAhead;
    if (parent) {
      const between: Record<string, { created: number; deleted: number }> = {};
      for (const d of replay.deltas) {
        for (const [table, v] of Object.entries(d)) {
          const p = between[table] ?? { created: 0, deleted: 0 };
          between[table] = { created: p.created + v.created, deleted: p.deleted + v.deleted };
        }
      }
      const need: Record<string, number> = {};
      const deltas: Record<string, { created: number; deleted: number }> = {};
      for (const table of new Set([
        ...Object.keys(manifest.tables),
        ...Object.keys(parent.manifest.tables),
        ...Object.keys(between),
      ])) {
        const expected =
          (parent.manifest.tables[table]?.rows ?? 0) +
          (between[table]?.created ?? 0) -
          (between[table]?.deleted ?? 0);
        const diff = (manifest.tables[table]?.rows ?? 0) - expected;
        if (diff !== 0) {
          need[table] = diff;
          deltas[table] = { created: Math.max(0, diff), deleted: Math.max(0, -diff) };
        }
      }
      if (Object.keys(deltas).length > 0) {
        // A replica's first segment is replicaSeq 0 (the server and every puller enforce it).
        const mine = cursor.replicas[replicaId];
        const replicaSeq = mine ? mine.replicaSeq + 1 : 0;
        const hlc = `${String(Date.now()).padStart(13, '0')}-000000-${replicaId}`;
        const appended = await journal.push(
          replicaSeq,
          Buffer.from(
            JSON.stringify({
              kind: 'cleo-vault-delta/v1',
              base: parent.checkpointId,
              tables: need,
            }),
            'utf8',
          ),
          {
            opCount: 1,
            hlcMin: hlc,
            hlcMax: hlc,
            deltas,
            schemaVersion: SYNC_SCHEMA_VERSION,
          },
        );
        deltaSegmentSeq = appended.seq;
        cursor = {
          after: appended.seq,
          knowsAllReplicas: cursor.knowsAllReplicas,
          replicas: {
            ...cursor.replicas,
            [replicaId]: { deviceId: conn.deviceId, replicaSeq },
          },
        };
      }
    }
    try {
      cp = await journal.pushCheckpoint({
        bundlePath,
        manifest,
        cursor,
        parentCheckpointId: parent?.checkpointId ?? null,
        meansToDrop,
        ...(a.mintCheckpointId ? { checkpointId: a.mintCheckpointId() } : {}),
      });
      pushedWith = cursor;
    } catch (err) {
      if (err instanceof NexusError && err.code === 'E_LINEAGE') {
        throw vaultError(
          'E_NEXUS_VAULT_BEHIND',
          'another device pushed a snapshot while this one was uploading',
          'run `cleo cloud pull`, then push again',
        );
      }
      // The server's v3 ratchet (reason `stream-v3`). The check above refuses a v3 head before
      // anything is written; this maps a server whose head this client did not see as v3.
      if (err instanceof NexusError && err.code === 'E_STREAM_VERSION') {
        throw streamUpgradedError(
          `the server refused the snapshot: ${t.streamId} takes only checkpoint/v3 snapshots (${err.message})`,
          journalStreamRemedy(),
        );
      }
      const countRefusal =
        err instanceof NexusError && (err.code === 'E_REGRESSION' || err.code === 'E_VALIDATION');
      if (countRefusal && attempt === 0) continue;
      if (countRefusal) {
        throw snapshotRefusedError(err, undefined, false, t.scope, await namedMissing(a.missing));
      }
      throw err;
    }
  }
  if (cp === null || pushedWith === null) {
    // @sync-invariant none:local-only unreachable: the loop exits only once a checkpoint is stored
    throw new Error('appendCheckpoint: no checkpoint stored');
  }
  return { cp, deltaSegmentSeq, cursor: pushedWith };
}

/** The files a snapshot lacks, by name, or nothing. */
async function namedMissing(missing: MissingChecked['missing'] | undefined): Promise<string> {
  if (!missing) return '';
  const { namedByFolder } = await import('../store/snapshot-files.js');
  return namedByFolder(missing.files);
}

/** A snapshot Cleo Nexus refused: its own reason and advice, else `fallback` (T16797). */
function snapshotRefusedError(
  err: NexusError,
  fallback: string | undefined,
  syncs: boolean,
  scope: CloudVaultScope,
  gone: string,
): NexusAccountError {
  const advice = serverAdvice(err);
  return vaultError(
    'E_NEXUS_VAULT_REFUSED',
    `the server refused the snapshot: ${err.message}${gone ? `. Gone from this store: ${gone}` : ''}`,
    advice === null
      ? fallback
      : err.details?.['refusal'] === 'snapshot-drops'
        ? `${advice} If this copy only lost files, ${bringsFilesBack(syncs, scope)}.${gone ? ` ${confirmMissing(scope)}.` : ''}`
        : advice,
  );
}

/**
 * Whether a refusal names an omitted snapshot-authoritative list (T13777): a
 * parent checkpoint carried one and this push did not, the mark of a device on
 * a cleo that predates the list.
 */
function authoritativeOmitted(err: unknown): boolean {
  if (!(err instanceof NexusError) || err.code !== 'E_MANIFEST_ACCOUNTING') return false;
  const verdict = err.details?.['verdict'];
  const findings =
    typeof verdict === 'object' && verdict !== null && 'findings' in verdict
      ? verdict.findings
      : null;
  return (
    Array.isArray(findings) &&
    findings.some(
      (f) =>
        typeof f === 'object' &&
        f !== null &&
        'reason' in f &&
        f.reason === 'authoritative-omitted',
    )
  );
}

/**
 * The rows a parent hashed under an older vault format counted that this
 * format leaves out (T13808): rows local by row-identity spec. They never
 * travelled, so the journal declares no delete for them; the checkpoint names
 * them `pruned`, so the server's row rule takes them off the parent's count.
 * Per table, the shortfall against the tallies, capped by the local rows the
 * parent itself held ({@link parentLocalRows}); a parent whose format already
 * left them out prunes nothing.
 *
 * @param parentFormat - The parent's {@link vaultManifestFormat}.
 * @param tallies - The window's tallies.
 * @param local - The store's rows per manifest key.
 * @param localRows - Per table, the local rows the parent's own store held.
 * @returns The tallies less the pruned rows, and the `pruned` map.
 */
export function formatTransitionPruned(
  parentFormat: number | 'unknown',
  tallies: JournalTallies,
  local: Readonly<Record<string, number>>,
  localRows: Readonly<Record<string, number>>,
): { tallies: JournalTallies; pruned: Record<string, number> } {
  const pruned: Record<string, number> = {};
  if (parentFormat === 'unknown' || parentFormat >= VAULT_FORMAT_WITHOUT_LOCAL_ROWS) {
    return { tallies, pruned };
  }
  const rows = { ...tallies.rows };
  for (const [table, n] of Object.entries(localRows)) {
    const take = Math.min(n, (rows[table] ?? 0) - (local[table] ?? 0));
    if (take <= 0) continue;
    pruned[table] = take;
    rows[table] = (rows[table] ?? 0) - take;
  }
  return { tallies: { ...tallies, rows }, pruned };
}

/**
 * The local rows a parent of an older vault format counted (T13816): rows local
 * by row-identity spec in the parent's own `cleo.db`, read from its bundle. Exact
 * whichever device pushed it, and no clock: the local rows this store holds
 * are not the parent's, and counting them would mask lost synced rows.
 */
async function parentLocalRows(
  journal: Journal,
  parent: Checkpoint,
  signers: TrustedSigners,
  t: VaultTarget,
): Promise<Record<string, number>> {
  return withParentBundle(
    journal,
    parent,
    signers,
    async (extractDir, manifest) => (await snapshotManifest(extractDir, manifest, t)).localRows,
  );
}

/** Download, verify and extract a parent's bundle for `read`; nothing of it stays on disk. */
async function withParentBundle<T>(
  journal: Journal,
  parent: Checkpoint,
  signers: TrustedSigners,
  read: (extractDir: string, manifest: PortableBundleManifest) => T | Promise<T>,
): Promise<T> {
  const work = tempDir('cleo-vault-parent-');
  try {
    const bundlePath = path.join(work, 'parent.cleobundle.tar.gz');
    await journal.restoreCheckpointTo(parent.checkpointId, signers, bundlePath);
    const staging = path.join(work, 'staging');
    fs.mkdirSync(staging);
    const { extractDir, manifest } = await extractPortableBundle(bundlePath, staging);
    return await read(extractDir, manifest);
  } finally {
    releaseScratch(work);
  }
}

/**
 * The manifest keys this snapshot has less of than its parent only because
 * goals no longer leave the device (T16694). Cleo Nexus refuses a snapshot with
 * less than another store's, unless the push names the part (cleo-nexus T540).
 * It sees counts only, so the parent's own file list decides here: one other
 * file or database missing, or a parent that cannot be read, names nothing, and
 * the server's refusal stands.
 *
 * @param a - The parent, and what the snapshot to push holds: its manifest
 *   entries and the paths of its plain files.
 * @returns The keys to name; empty when there is nothing to explain.
 */
async function goalPartsLeftOut(a: {
  readonly conn: NexusVaultConnection;
  readonly t: VaultTarget;
  readonly journal: Journal;
  readonly signers: TrustedSigners;
  readonly parent: Checkpoint | null;
  readonly tables: Manifest['tables'];
  readonly files: ReadonlySet<string>;
}): Promise<string[]> {
  const { conn, t, parent, tables, files } = a;
  if (parent === null || t.scope !== 'project') return [];
  // The server lets a store drop what it sent itself: no download for that.
  if (parent.replicaId === t.replicaId && parent.deviceId === conn.deviceId) return [];
  const format = vaultManifestFormat(parent.manifest, hashKeyOf(t.dataKey));
  if (format === 'unknown' || format >= VAULT_MANIFEST_FORMAT_VERSION) return [];
  const less = Object.entries(parent.manifest.tables)
    .filter(([k, e]) => isSnapshotAuthoritativeKey(k) && (tables[k]?.rows ?? 0) < e.rows)
    .map(([k]) => k);
  if (less.length === 0) return [];
  try {
    return await withParentBundle(a.journal, parent, a.signers, (_dir, manifest) => {
      const section = manifest.projects[0];
      if (!section) return [];
      const counted = section.files.filter(
        (f) => !f.secret && f.gitTracked !== true && !inventoryExcluded(f.relPath),
      );
      const goals = counted.filter((f) => isDeviceOnlyPath(f.relPath));
      const lost = counted.some((f) => !isDeviceOnlyPath(f.relPath) && !files.has(f.relPath));
      const goalKeys = new Set<string>(goals.length > 0 ? [VAULT_FILES_KEY] : []);
      const otherKeys = new Set<string>();
      for (const d of section.databases) {
        (isDeviceOnlyPath(d.relPath) ? goalKeys : otherKeys).add(vaultDatabaseKey(d.relPath));
      }
      return lost || less.some((k) => !goalKeys.has(k) || otherKeys.has(k)) ? [] : less;
    });
  } catch {
    return [];
  }
}

/**
 * Whether a release up to v2026.12.31 made the checkpoint: it named a loss by
 * count (T16727). Those write vault format 3 at most; the first release that
 * names the refused transaction writes format 4 (T16694).
 */
function namesLossByCount(cp: Checkpoint, t: VaultTarget): boolean {
  const format = vaultManifestFormat(cp.manifest, hashKeyOf(t.dataKey));
  return format !== 'unknown' && format <= 3;
}

/** Whether this store's `sync.push` is on: its vault push checkpoints the journal (T12999). */
async function journalPushOn(t: VaultTarget): Promise<boolean> {
  const { openNativeDatabase } = await import('../store/sqlite-native.js');
  const db = openNativeDatabase(t.dbPath, { readonly: true, enableWal: false });
  try {
    return isSyncFlagOn(db, 'sync.push');
  } finally {
    db.close();
  }
}

/** A ref and deltas in the wire's normal form: only tables with a non-zero count. */
function normalRefDeltas(list: readonly DeclaredTxn[]): DeclaredTxn[] {
  const out: DeclaredTxn[] = [];
  for (const v of list) {
    const deltas = Object.fromEntries(
      Object.entries(v.deltas).filter(([, c]) => c.created > 0 || c.deleted > 0),
    );
    if (Object.keys(deltas).length > 0) out.push({ ref: v.ref, deltas });
  }
  return out;
}

/**
 * What a journal checkpoint's snapshot holds of the journal, read from the
 * snapshot as taken (before the export clears the local journal): its pull
 * position, and what it holds that the stream does not have yet (live
 * captures, sealed transactions not packed, segments not pushed). A
 * snapshot whose store moved after the sync is not the sealed state.
 */
async function snapshotJournalState(
  snapshotPath: string,
  stream: string,
  replicaId: string,
): Promise<{ cursor: StreamCursor | null; unsent: number }> {
  const { openNativeDatabase } = await import('../store/sqlite-native.js');
  const db = openNativeDatabase(snapshotPath, { readonly: true, enableWal: false });
  try {
    const unpacked = hasTable(db, '_sync_txn')
      ? Number(
          (
            db
              .prepare("SELECT count(*) AS n FROM _sync_txn WHERE state = 'sealed' AND replica = ?")
              .get(replicaId) as { n: number }
          ).n,
        )
      : 0;
    return {
      cursor: readStreamCursor(db, stream),
      unsent: sealBacklog(db).live + unpacked + unpushedSegments(db, stream, replicaId).length,
    };
  } finally {
    db.close();
  }
}

/**
 * The tables a journal checkpoint names as snapshot-authoritative (T13777): the manifest's portable
 * tables that are still exempt from row identity, so the change journal never carries them and no
 * segment declares their rows. Kept to the parent's list when it has one (the server allows only a
 * shrinking list). `list` is null when the server does not take the field
 * ({@link NEXUS_FEATURE_MANIFEST_SNAPSHOT_AUTHORITATIVE} absent from E3), so the manifest omits it.
 */
async function snapshotAuthoritativeTables(
  conn: NexusVaultConnection,
  t: VaultTarget,
  keys: readonly string[],
  parent: Checkpoint,
): Promise<{ list: string[] | null; exempt: ReadonlySet<string> }> {
  const exempt = new Set(Object.keys(ROW_IDENTITY_EXEMPT[tableScopeOf(t)]));
  const allowed = parent.manifest.snapshotAuthoritative;
  // A parent with a list proves the server takes it, and omitting it would be refused as a reset.
  if (allowed === undefined) {
    const status = await conn.find(
      t.projectId !== null
        ? nexusQueryPath('/v1/status', { projectId: t.projectId })
        : '/v1/status',
      nexusCloudStatusSchema,
    );
    if (!(status?.features ?? []).includes(NEXUS_FEATURE_MANIFEST_SNAPSHOT_AUTHORITATIVE)) {
      return { list: null, exempt };
    }
  }
  return {
    list: keys.filter((k) => exempt.has(k) && (allowed === undefined || allowed.includes(k))),
    exempt,
  };
}

/**
 * `cleo cloud push` on a store that writes its stream's change journal
 * (`sync.push` on; T12999, journal spec §2.11): seal, push and pull the
 * journal first, then snapshot the store as a checkpoint/v3 at the journal's
 * sealed high-water mark (the snapshot's pull position). Its counts reconcile
 * through the journal's tallies (pending and voided transactions of the
 * window), never a synthetic delta segment: the segments already declare
 * those rows, and a delta would count them twice. The vault-only entries
 * (files, other databases), which the journal never carries, are
 * snapshot-authoritative on the server. A write that lands between the sync
 * and the snapshot makes the snapshot more than the sealed state: the push
 * syncs and snapshots once more, then refuses.
 */
async function pushJournalCheckpoint(
  conn: NexusVaultConnection,
  key: NexusAccountKey,
  opts: NexusVaultCommandOptions & {
    force?: boolean;
    hold?: boolean;
    allowUnreleased?: boolean;
    confirmMissing?: boolean;
  },
  scope: CloudVaultScope,
  warnings: CloudWarning[],
): Promise<CloudPushResult> {
  for (let attempt = 0; ; attempt++) {
    const synced0 = await syncOneStream({ conn, key }, opts, scope, 'checkpoint');
    conn.repair?.assertRunning();
    if (synced0.refusedKind === 'held') throw heldError(synced0.refused ?? synced0.status);
    if (synced0.status !== 'synced') {
      throw vaultError(
        'E_NEXUS_SYNC_REFUSED',
        `the change journal did not sync before the snapshot (${synced0.status}${synced0.refused ? `: ${synced0.refused}` : ''})`,
        synced0.fix ?? 'nothing was snapshotted; run `cleo cloud sync`, then push again',
      );
    }
    // Resolved again: a pull that rebound at head moved the store to its successor replica.
    const t = await resolveTarget(conn, key.masterKey, { ...opts, scope }, 'push');
    const replicaId = t.replicaId;
    if (!replicaId) {
      throw vaultError(
        'E_NEXUS_VAULT_NOT_LINKED',
        'this copy of the project is not attached from this device',
        'run `cleo project link`',
      );
    }
    const journal = journalFor(conn, t);
    const head = await streamHead(conn, t.streamId);
    const checkpoints = head.headCheckpointId ? await listCheckpoints(conn, t.streamId) : [];
    const parent = checkpoints.find((c) => c.checkpointId === head.headCheckpointId) ?? null;
    if (parent === null || !isJournalSnapshot(parent)) {
      throw vaultError(
        'E_NEXUS_VAULT_REFUSED',
        `${t.streamId}'s head snapshot ${head.headCheckpointId ?? '(none)'} is not a journal checkpoint, but this store writes the stream's change journal`,
      );
    }
    journal.verifyCheckpoint(parent, key.signers);
    const ahead = aheadOfThisCleo(
      t,
      Math.max(head.maxSchemaVersion ?? 0, parent.manifest.schemaVersion),
      parent,
    );
    if (ahead) throw ahead;
    const { state: synced } = syncedState(conn, t, checkpoints, head.headCheckpointId);
    // Another device's snapshot since this store last synced: journal movement
    // is fine (the sync just pulled it), but its files and databases travel only
    // in snapshots, and this one would drop them. Only `--force` pushes over
    // them, labelled a fork on the checkpoint, as a vault push does (T13007).
    const lastSynced = checkpoints.find((c) => c.checkpointId === synced?.lastCheckpointId);
    const vaultOnlyMoved =
      parent.checkpointId !== lastSynced?.checkpointId &&
      (lastSynced === undefined ||
        [
          ...new Set([
            ...Object.keys(parent.manifest.tables),
            ...Object.keys(lastSynced.manifest.tables),
          ]),
        ]
          .filter(isSnapshotAuthoritativeKey)
          .some(
            (k) =>
              parent.manifest.tables[k]?.hash !== lastSynced.manifest.tables[k]?.hash ||
              parent.manifest.tables[k]?.rows !== lastSynced.manifest.tables[k]?.rows,
          ));
    if (vaultOnlyMoved && opts.force !== true) {
      throw vaultError(
        'E_NEXUS_VAULT_BEHIND',
        `another device pushed snapshot ${parent.checkpointId} after this machine's last sync, with files or databases this machine does not have`,
        "run `cleo cloud pull` first (on a store that writes the change journal it brings in only the snapshot's files and databases), then push again; or `--force` to push this store as a labelled fork",
      );
    }
    const git = gitTracking(t);
    if (git.mode === 'unknown' && attempt === 0) warnings.push(gitUnknownWarning(t));
    const work = tempDir('cleo-vault-push-');
    try {
      type Taken = {
        cursor: StreamCursor | null;
        unsent: number;
        /** Read before the export prunes the snapshot's resolved inbox rows. */
        read: {
          window: JournalWindow;
          tallies: JournalTallies;
          pin: ReplayPin;
          leftOut: Array<{ readonly reason: string }>;
          refused: RefusedInsert[];
          /** The checkpoints this store made, under this replica id or one it succeeded. */
          own: Set<string>;
        } | null;
      };
      let snap: Taken | null = null;
      const { bundlePath, vault, gitTracked, files, dbPath } = await exportAndRead(
        t,
        work,
        `cloud-vault-${scope}`,
        trackedForPush(t, git, synced),
        { masterKey: key.masterKey, warn: (w) => warnings.push(w) },
        synced,
        { conn, syncs: true },
        async (snapshotPath) => {
          const state = await snapshotJournalState(snapshotPath, t.streamId, replicaId);
          let read: Taken['read'] = null;
          if (
            state.cursor !== null &&
            state.unsent === 0 &&
            parent.coversSeq <= state.cursor.after
          ) {
            const window = await readJournalWindow(
              journal,
              parent,
              key.signers,
              state.cursor.after,
            );
            const { openNativeDatabase } = await import('../store/sqlite-native.js');
            const snapDb = openNativeDatabase(snapshotPath, { readonly: true, enableWal: false });
            try {
              const isOwn = ownReplicaIds(
                snapDb,
                t.streamId,
                replicaId,
                readDeviceRegistry()?.retired({ dbRealpath: fs.realpathSync(t.dbPath) }) ?? [],
              );
              read = {
                window,
                tallies: journalTallies(snapDb, t.streamId, parent, window),
                leftOut: [
                  ...leftOutRows(snapDb, t.streamId),
                  ...missingRows(snapDb, tableScopeOf(t)).map((l) => ({
                    reason: `${l.uids.map((uid) => `${l.table}/${uid}`).join(', ')}: ${l.why}`,
                  })),
                ],
                refused: refusedInserts(snapDb, t.streamId),
                own: new Set(
                  checkpoints
                    .filter((c) =>
                      c.replicaId === replicaId ? c.deviceId === conn.deviceId : isOwn(c.replicaId),
                    )
                    .map((c) => c.checkpointId),
                ),
                // The journal in force from each rise: the snapshot's, which replays at the newest schema.
                pin: replayPinOf(
                  snapDb,
                  schemaRises(parent.manifest.schemaVersion, window.schemaVersions).map((r) => ({
                    ...r,
                    journal: migrationJournalHash(snapDb),
                  })),
                ),
              };
            } finally {
              snapDb.close();
            }
          }
          snap = { ...state, read };
        },
      );
      // Read through a const: TypeScript does not see the callback assign it.
      const taken = snap as Taken | null;
      const cursor = taken?.cursor ?? null;
      if (taken === null || cursor === null || taken.unsent > 0) {
        if (attempt === 0) continue;
        throw vaultError(
          'E_NEXUS_SYNC_REFUSED',
          `${t.streamId}: this store changed while it was snapshotted (${taken === null || cursor === null ? 'no pull position' : `${taken.unsent} change(s) not on the stream yet`}), so the snapshot is not the journal's sealed state`,
          'nothing was written; push again once the store is quiet',
        );
      }
      if (parent.coversSeq > cursor.after) {
        throw vaultError(
          'E_NEXUS_VAULT_BEHIND',
          `another device checkpointed ${t.streamId} at seq ${parent.coversSeq}, past this store's pull position ${cursor.after}`,
          'run `cleo cloud sync`, then push again',
        );
      }
      if (taken?.read == null) {
        // @sync-invariant none:local-only unreachable: a clean snapshot at or past the parent was read
        throw new Error('pushJournalCheckpoint: the snapshot was not read');
      }
      const { window, pin, own, leftOut } = taken.read;
      if (leftOut.length > 0) {
        // T16721, T16720: a snapshot without them would tell every new device they are gone.
        throw vaultError(
          'E_NEXUS_SYNC_REFUSED',
          `${leftOut.length} row(s) of ${t.streamId} are not in this store yet (${namedRows(leftOut)}), so this store cannot stand for the stream`,
          'no snapshot was written, and changes are still sent and received; each row above says what it waits for',
        );
      }
      const names = await deviceNames(conn);
      if (
        window.txns.length === 0 &&
        compareVaultManifests(vault, comparable(parent.manifest, git)).every((r) => r.match)
      ) {
        saveSynced(conn, t, parent, {
          gitTracked,
          files: syncFiles(files),
          ...(opts.confirmMissing ? await confirmUnchanged(synced, dbPath, files, warnings) : {}),
        });
        warnings.push(...conn.state.drainWarnings());
        return {
          apiUrl: conn.apiUrl,
          scope,
          streamId: t.streamId,
          status: 'up-to-date',
          snapshot: snapshotOf(parent, names),
          parentCheckpointId: parent.parentCheckpointId,
          deltaSegmentSeq: null,
          lease: null,
          forked: false,
          warnings,
        };
      }
      const { missing, confirmed } = await checkMissingFiles({
        conn,
        t,
        journal,
        signers: key.signers,
        parent,
        synced,
        git,
        files,
        dbPath,
        confirm: opts.confirmMissing === true,
        warnings,
      });
      const tables: Manifest['tables'] = {
        ...vault.tables,
        [VAULT_FORMAT_KEY]: vaultFormatEntry(hashKeyOf(t.dataKey)),
      };
      for (const table of Object.keys(parent.manifest.tables)) {
        if (isVaultAnnotationKey(table)) continue;
        tables[table] ??= { rows: 0, hash: buildEmptyHash(t, table) };
      }
      const local: Record<string, number> = {};
      for (const [table, e] of Object.entries(tables)) local[table] = e.rows;
      const keys = [...new Set([...Object.keys(tables), ...Object.keys(parent.manifest.tables)])]
        .filter((k) => !isVaultAnnotationKey(k))
        .sort();
      // Portable tables the journal does not carry yet are the snapshot's alone (T13777), named in
      // the manifest only to a server that takes the list; the list only shrinks along the lineage.
      const authoritative = await snapshotAuthoritativeTables(conn, t, keys, parent);
      const parentFormat = vaultManifestFormat(parent.manifest, hashKeyOf(t.dataKey));
      const transition =
        parentFormat !== 'unknown' && parentFormat < VAULT_FORMAT_WITHOUT_LOCAL_ROWS;
      const formatPruned = formatTransitionPruned(
        parentFormat,
        taken.read.tallies,
        local,
        transition ? await parentLocalRows(journal, parent, key.signers, t) : {},
      );
      const { tallies, revived, unexplained } = settleShortfalls(
        formatPruned.tallies,
        local,
        keys.filter(
          (k) => !isSnapshotAuthoritativeKey(k) && !(authoritative.list?.includes(k) ?? false),
        ),
        {
          ...voidedLineage(
            parent,
            trustedCheckpoints(journal, checkpoints, key.signers, null),
            (c) => own.has(c.checkpointId) && namesLossByCount(c, t),
          ),
          refused: taken.read.refused,
        },
      );
      if (unexplained.length > 0) {
        const exemptOnly =
          authoritative.list === null && unexplained.every((k) => authoritative.exempt.has(k));
        throw vaultError(
          'E_NEXUS_VAULT_REFUSED',
          `this store's rows do not reconcile with ${t.streamId}'s change journal (${unexplained.slice(0, 8).join(', ')}): ${exemptOnly ? 'these tables are not in the change journal yet, and this Cleo Nexus server does not take a snapshot-authoritative list (manifest.snapshot-authoritative)' : transition ? `the head snapshot is vault format ${parentFormat}, and the local rows it counted do not explain the shortfall: synced rows are missing from this store` : 'a write landed outside the journal'}`,
          exemptOnly
            ? 'nothing was written; upgrade the Cleo Nexus server, then push again'
            : transition
              ? 'nothing was written; run `cleo cloud pull --force` to take the cloud copy, or `cleo cloud push --force` to keep this store as a labelled fork'
              : 'nothing was written; run `cleo cloud sync`, then push again',
        );
      }
      const vaultOnlyChanged = keys.some(
        (k) => isSnapshotAuthoritativeKey(k) && local[k] !== (parent.manifest.tables[k]?.rows ?? 0),
      );
      const meansToDrop = await goalPartsLeftOut({
        conn,
        t,
        journal,
        signers: key.signers,
        parent,
        tables,
        files: new Set(files.keys()),
      });
      const acquired = await acquireLease(
        conn,
        t,
        opts.force === true,
        opts.force === true ? 'cleo cloud push --force' : 'cleo cloud push',
      );
      const forked = vaultOnlyMoved || acquired.forked;
      if (forked)
        tables[VAULT_FORK_KEY] = vaultForkEntry(hashKeyOf(t.dataKey), parent.checkpointId);
      try {
        conn.state.markPushInFlight(
          conn.apiUrl,
          conn.userId,
          t.streamId,
          t.storeRoot,
          parent.checkpointId,
          {
            gitTracked: t.scope === 'project' ? gitTracked : [],
            files: syncFiles(files),
            missing,
          },
        );
        let cp: Checkpoint;
        try {
          cp = await journal.pushCheckpoint({
            bundlePath,
            manifest: {
              schemaVersion: SYNC_SCHEMA_VERSION,
              tables,
              pending: tallies.pending,
              voided: normalRefDeltas(tallies.voided),
              revived: normalRefDeltas(revived),
              pruned: { ...tallies.pruned, ...formatPruned.pruned },
              replayPin: pin,
              ...(authoritative.list !== null ? { snapshotAuthoritative: authoritative.list } : {}),
            },
            cursor: {
              after: cursor.after,
              knowsAllReplicas: cursor.knowsAllReplicas,
              replicas: { ...cursor.replicas },
            },
            parentCheckpointId: parent.checkpointId,
            meansToDrop: [...new Set([...meansToDrop, ...(confirmed ? [VAULT_FILES_KEY] : [])])],
          });
        } catch (err) {
          if (err instanceof NexusError && err.code === 'E_LINEAGE') {
            throw vaultError(
              'E_NEXUS_VAULT_BEHIND',
              'another device pushed a snapshot while this one was uploading',
              'run `cleo cloud pull`, then push again',
            );
          }
          if (authoritativeOmitted(err)) {
            throw vaultError(
              'E_NEXUS_VAULT_REFUSED',
              `the server refused the snapshot: a device on ${t.streamId} sent a snapshot-authoritative list and this push did not carry it (${(err as Error).message})`,
              'nothing was written; once one device sends the list, every device on the stream must run a cleo that sends it: upgrade cleo on the other devices, then push again',
            );
          }
          if (
            err instanceof NexusError &&
            (err.code === 'E_REGRESSION' || err.code === 'E_VALIDATION')
          ) {
            throw snapshotRefusedError(
              err,
              vaultOnlyChanged
                ? 'nothing was written; this snapshot changed files or databases the journal never carries, and a Cleo Nexus server without snapshot-authoritative keys (T12999) reconciles them against the journal: upgrade the server, then push again (if another device wrote during the push, `cleo cloud sync` first)'
                : 'nothing was written; another device may have written during the push: run `cleo cloud sync`, then push again',
              true,
              t.scope,
              await namedMissing(missing),
            );
          }
          throw err;
        }
        saveSynced(conn, t, cp, { gitTracked, files: syncFiles(files), missing });
        await forgetRemoved(t);
        if (opts.hold !== true) await releaseLeaseQuietly(conn, t);
        warnings.push(...conn.state.drainWarnings());
        return {
          apiUrl: conn.apiUrl,
          scope,
          streamId: t.streamId,
          status: 'pushed',
          snapshot: snapshotOf(cp, names),
          parentCheckpointId: cp.parentCheckpointId,
          deltaSegmentSeq: null,
          lease: opts.hold === true ? acquired.lease : null,
          forked,
          warnings,
        };
      } catch (err) {
        await releaseLeaseQuietly(conn, t);
        recordRefusal(conn, t, err, missing?.files);
        throw err;
      }
    } finally {
      releaseScratch(work);
    }
  }
}

async function pushNexusVaultImpl(
  opts: NexusVaultCommandOptions & {
    force?: boolean;
    hold?: boolean;
    confirmMissing?: boolean;
    allowUnreleased?: boolean;
    repair?: RepairUpload;
  } = {},
): Promise<CloudPushResult> {
  const conn: NexusVaultConnection = {
    ...(await connectNexusVault(opts)),
    ...(opts.repair ? { repair: opts.repair } : {}),
  };
  const key = await unlockNexusAccountKey(conn);
  const t = await resolveTarget(conn, key.masterKey, opts, 'push');
  const scope: CloudVaultScope = t.scope;
  const warnings: CloudWarning[] = [...conn.warnings];
  const replicaId = t.replicaId;
  if (!replicaId) {
    throw vaultError(
      'E_NEXUS_VAULT_NOT_LINKED',
      'this copy of the project is not attached from this device',
      'run `cleo project link`',
    );
  }
  // Past its genesis cut, this store's changes travel through the change
  // journal: a vault delta would count them twice (T12343 S4-1b).
  const cut = await readGenesisCut(t.dbPath, t.streamId);
  // With sync.push on (and released), the snapshot checkpoints the journal (T12999); off, it stays refused.
  const pushReleased = !UNRELEASED_FLAGS.has('sync.push') || opts.allowUnreleased === true;
  if (cut !== undefined && pushReleased && (await journalPushOn(t))) {
    // The checkpoint syncs the stream first: one sync per machine (T15192).
    return withCloudSyncLock(() => pushJournalCheckpoint(conn, key, opts, scope, warnings));
  }
  if (cut !== undefined) {
    throw streamUpgradedError(
      `this store started ${t.streamId}'s change journal (genesis cut at capture ${cut}); its changes are pushed as journal segments, not vault snapshots`,
      `nothing was written; ${journalStreamRemedy()}`,
    );
  }
  const force = opts.force === true;
  const journal = journalFor(conn, t);
  const head = await streamHead(conn, t.streamId);
  const checkpoints = head.headCheckpointId ? await listCheckpoints(conn, t.streamId) : [];
  const parent = checkpoints.find((c) => c.checkpointId === head.headCheckpointId) ?? null;
  if (head.headCheckpointId && !parent) {
    throw vaultError(
      'E_NEXUS_VAULT_REFUSED',
      `the head snapshot ${head.headCheckpointId} is not in the stream's list`,
    );
  }
  if (parent) journal.verifyCheckpoint(parent, key.signers);
  // A stream past this CLEO refuses before the export and the lease (T13034).
  const ahead = aheadOfThisCleo(
    t,
    Math.max(head.maxSchemaVersion ?? 0, parent?.manifest.schemaVersion ?? 0),
    parent,
  );
  if (ahead) throw ahead;
  const { state: synced, adopted } = syncedState(
    conn,
    t,
    parent ? [parent] : [],
    head.headCheckpointId,
  );
  if (adopted) {
    saveSynced(conn, t, adopted, {
      gitTracked: syncedMarks(t, synced),
      ...(synced?.files !== undefined ? { files: synced.files } : {}),
      missing: synced?.missing ?? null,
    });
  }
  // Another device pushed since this store last synced: only `--force` pushes
  // over it, and that snapshot is labelled a fork on the checkpoint (T13007).
  const overUnsynced =
    head.headCheckpointId !== null && head.headCheckpointId !== synced?.lastCheckpointId;
  if (overUnsynced && !force) {
    throw vaultError(
      'E_NEXUS_VAULT_BEHIND',
      `another device pushed snapshot ${head.headCheckpointId} after this machine's last sync`,
      isJournalSnapshot(parent)
        ? `run \`cleo cloud pull\` first (it refuses to overwrite local changes); ${journalStreamRemedy()}`
        : 'run `cleo cloud pull` first (it refuses to overwrite local changes), or `--force` to push this store as a labelled fork',
    );
  }

  const git = gitTracking(t);
  if (git.mode === 'unknown') warnings.push(gitUnknownWarning(t));
  const work = tempDir('cleo-vault-push-');
  try {
    const { bundlePath, vault, gitTracked, files, dbPath } = await exportAndRead(
      t,
      work,
      `cloud-vault-${scope}`,
      trackedForPush(t, git, synced),
      { masterKey: key.masterKey, warn: (w) => warnings.push(w) },
      synced,
      { conn, syncs: false },
    );
    const names = await deviceNames(conn);
    // Nothing changed since the head: no lease, no upload (T12971). Against the
    // snapshot this store synced, files are judged path by path (T13038).
    const changes =
      parent !== null && parent.checkpointId === synced?.lastCheckpointId
        ? fileChangesSinceSync(files, t, git, synced)
        : null;
    // Without digests, a machine without git cannot judge the marked files it
    // holds (their edits are out of the hash): they count as changed (#1773 R6).
    const marksUnjudged =
      changes === null && git.mode === 'none' && syncedMarks(t, synced).length > 0;
    const unchanged =
      parent !== null &&
      !marksUnjudged &&
      compareVaultManifests(vault, parent.manifest).every((r) =>
        r.table === VAULT_FILES_KEY && changes !== null ? changes.length === 0 : r.match,
      );
    if (parent && unchanged) {
      saveSynced(conn, t, parent, {
        gitTracked,
        files: syncFiles(files),
        ...(opts.confirmMissing ? await confirmUnchanged(synced, dbPath, files, warnings) : {}),
      });
      warnings.push(...conn.state.drainWarnings());
      return {
        apiUrl: conn.apiUrl,
        scope,
        streamId: t.streamId,
        status: 'up-to-date',
        snapshot: snapshotOf(parent, names),
        parentCheckpointId: parent.parentCheckpointId,
        deltaSegmentSeq: null,
        lease: null,
        forked: false,
        warnings,
      };
    }
    // A change onto a checkpoint/v3 head: refused before the lease (T13034).
    if (parent && isJournalSnapshot(parent)) throw journalStreamRefusal(t, parent);
    const { missing, confirmed } = await checkMissingFiles({
      conn,
      t,
      journal,
      signers: key.signers,
      parent,
      synced,
      git,
      files,
      dbPath,
      confirm: opts.confirmMissing === true,
      warnings,
    });

    // A table the parent lists must stay listed (0 rows when it is gone); the
    // parent's annotations (fork label, format record) are not tables and are
    // not carried. The snapshot records the format its hashes use (T13034).
    const manifest: VaultManifest = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      tables: { ...vault.tables, [VAULT_FORMAT_KEY]: vaultFormatEntry(hashKeyOf(t.dataKey)) },
    };
    if (parent) {
      for (const table of Object.keys(parent.manifest.tables)) {
        if (isVaultAnnotationKey(table)) continue;
        manifest.tables[table] ??= { rows: 0, hash: buildEmptyHash(t, table) };
      }
    }

    const heldLine = await heldNow(conn, t);
    if (heldLine !== null) throw heldError(heldLine);
    // The lease is taken only after the cheap refusals and the up-to-date
    // check, and handed back when the push ends (kept only with `hold`).
    const acquired = await acquireLease(
      conn,
      t,
      force,
      force ? 'cleo cloud push --force' : 'cleo cloud push',
    );
    const { lease } = acquired;
    // A fork: over a head this store had not synced, or over another device's
    // live lease. Labelled on the signed checkpoint, so every device's verify
    // still sees it after the lease is handed back (T13007).
    const forked = overUnsynced || acquired.forked;
    if (forked && parent) {
      manifest.tables[VAULT_FORK_KEY] = vaultForkEntry(hashKeyOf(t.dataKey), parent.checkpointId);
    }
    try {
      // A crash before the snapshot is recorded must not leave this store behind its own push.
      conn.state.markPushInFlight(
        conn.apiUrl,
        conn.userId,
        t.streamId,
        t.storeRoot,
        parent?.checkpointId ?? null,
        {
          gitTracked: t.scope === 'project' ? gitTracked : [],
          files: syncFiles(files),
          missing,
        },
      );
      const { cp, deltaSegmentSeq } = await appendCheckpoint({
        conn,
        t,
        journal,
        signers: key.signers,
        parent,
        manifest,
        bundlePath,
        replicaId,
        files: new Set(files.keys()),
        missing,
        confirmed,
      });
      saveSynced(conn, t, cp, { gitTracked, files: syncFiles(files), missing });
      await forgetRemoved(t);
      if (opts.hold !== true) await releaseLeaseQuietly(conn, t);
      warnings.push(...conn.state.drainWarnings());
      return {
        apiUrl: conn.apiUrl,
        scope,
        streamId: t.streamId,
        status: 'pushed',
        snapshot: snapshotOf(cp, names),
        parentCheckpointId: cp.parentCheckpointId,
        deltaSegmentSeq,
        lease: opts.hold === true ? lease : null,
        forked,
        warnings,
      };
    } catch (err) {
      await releaseLeaseQuietly(conn, t);
      recordRefusal(conn, t, err, missing?.files);
      throw err;
    }
  } finally {
    releaseScratch(work);
  }
}

/** Where a cut's genesis bundle waits until its checkpoint is stored: beside the store, per stream. */
function genesisBundlePaths(t: VaultTarget): { dir: string; bundle: string; meta: string } {
  const dir = path.join(path.dirname(t.dbPath), 'sync-genesis');
  const name = createHash('sha256').update(t.streamId).digest('hex').slice(0, 16);
  return {
    dir,
    bundle: path.join(dir, `${name}.cleobundle.tar.gz`),
    meta: path.join(dir, `${name}.json`),
  };
}

/** What a cut saved for its checkpoint push: the vault manifest, replay pin and git marks. */
const GenesisSaved = z.object({
  cut: z.number().int().nonnegative(),
  vault: z.object({
    schemaVersion: z.number().int().positive(),
    tables: z.record(
      z.string(),
      z.object({ rows: z.number().int().nonnegative(), hash: z.string() }),
    ),
  }),
  replayPin: ReplayPin,
  gitTracked: z.array(z.string()),
  files: z.record(z.string(), z.string()),
  /** What the snapshot lacks of earlier ones (T16798). */
  missing: missingSchema.nullish(),
  /** Whether its files were compared with the last snapshot's; absent from an older CLEO (T16798). */
  compared: z.boolean().optional(),
  /** Every checkpoint id an upload of this genesis was attempted under (T13302). */
  checkpointIds: z.array(z.string()).default([]),
});

/**
 * Revalidate an interrupted saved cut before upload. Older CLEO could save a
 * loss-bearing bundle without the guard. Verify the saved archive itself, copy
 * it to an owned scratch path (reflink when supported), rebuild its manifest
 * from the extracted contents, and use exactly that copy for append. Never
 * substitute the current live DB or delete/re-cut the pending state on refusal.
 */
async function inspectSavedGenesisLoss(
  conn: NexusVaultConnection,
  t: VaultTarget,
  saved: SavedCut,
  previous: VaultStreamState | null,
): Promise<{
  work: string;
  bundlePath: string;
  /** The record with what {@link note} added; only `mint` writes it. */
  readonly record: z.infer<typeof GenesisSaved>;
  /** The saved snapshot itself: its plain files with their digests, and its `cleo.db`. */
  files: ReadonlyMap<string, string>;
  dbPath: string;
  note: (found: Pick<MissingChecked, 'missing' | 'compared'>) => void;
  assertCurrent: () => void;
  mint: (id: string) => void;
}> {
  const work = tempDir('cleo-genesis-resume-verify-');
  try {
    const bundleBefore = fs.lstatSync(saved.bundle);
    let metaBefore = fs.lstatSync(saved.meta);
    const recordChanged = () =>
      vaultError(
        'E_NEXUS_VAULT_REFUSED',
        'the pending genesis bundle or record changed while being checked',
        'the pending cut was kept; retry only after the saved snapshot is stable',
      );
    if (!bundleBefore.isFile() || !metaBefore.isFile()) throw recordChanged();
    let expectedMeta = fs.readFileSync(saved.meta);
    let currentRecord = GenesisSaved.parse(JSON.parse(expectedMeta.toString('utf8')));
    const record = currentRecord;
    const bundlePath = path.join(work, 'saved.cleobundle.tar.gz');
    fs.copyFileSync(saved.bundle, bundlePath, fs.constants.COPYFILE_FICLONE);
    const sameFile = (before: fs.Stats, after: fs.Stats) =>
      after.isFile() &&
      before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size &&
      before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs;
    const assertCurrent = () => {
      try {
        // Check identity as well as exact metadata bytes. An atomic replacement with
        // identical bytes is still a different generation, not ours to update.
        if (
          !sameFile(bundleBefore, fs.lstatSync(saved.bundle)) ||
          !sameFile(metaBefore, fs.lstatSync(saved.meta)) ||
          !fs.readFileSync(saved.meta).equals(expectedMeta) ||
          !sameFile(metaBefore, fs.lstatSync(saved.meta))
        )
          throw recordChanged();
      } catch {
        throw recordChanged();
      }
    };
    assertCurrent();
    const staging = path.join(work, 'staging');
    fs.mkdirSync(staging);
    const { extractDir, manifest } = await extractPortableBundle(bundlePath, staging);
    const actual = await snapshotManifest(extractDir, manifest, t);
    assertKnownSnapshotDocumentBlobs(t, previous, actual.dbPath, actual.files, {
      conn,
      syncs: false,
      savedCut: saved,
    });
    if (
      !sameVaultManifest(record.vault, actual.vault) ||
      !isDeepStrictEqual(record.files, syncFiles(actual.files)) ||
      !isDeepStrictEqual([...record.gitTracked].sort(), snapshotGitTracked(manifest, t).sort())
    ) {
      throw vaultError(
        'E_NEXUS_VAULT_REFUSED',
        'the saved genesis bundle differs from its recorded snapshot manifest',
        'the pending cut and its saved bundle were kept; do not replace them with the current live store',
      );
    }
    assertCurrent();
    return {
      work,
      bundlePath,
      get record() {
        return currentRecord;
      },
      files: actual.files,
      dbPath: actual.dbPath,
      note({ missing, compared }) {
        currentRecord = { ...currentRecord, missing, compared };
      },
      assertCurrent,
      mint(id) {
        assertCurrent();
        // Synchronous recheck and atomic replacement; track only our own generation.
        // This is not a cross-process lock against a noncooperative path writer.
        currentRecord = { ...currentRecord, checkpointIds: [...currentRecord.checkpointIds, id] };
        expectedMeta = Buffer.from(`${JSON.stringify(currentRecord)}\n`);
        replaceFile(saved.meta, { text: expectedMeta.toString('utf8') });
        metaBefore = fs.lstatSync(saved.meta);
        assertCurrent();
      },
    };
  } catch (err) {
    releaseScratch(work);
    throw err;
  }
}

/** Warning code: login or cloud restore left a store the operator disabled off (T14911). */
export const W_SYNC_DISABLED_KEPT = 'W_SYNC_DISABLED_KEPT';

/** Warning code: the undo kept for changes that wait fills its budget (T16418). */
export const W_SYNC_UNDO_BUDGET = 'W_SYNC_UNDO_BUDGET';

const SYNC_DISABLED_KEPT_MESSAGE =
  'sync stays off: this store was turned off with `cleo sync disable`; run `cleo sync enable push` to turn it back on';

/** The warnings an automatic enable reports back to its caller's envelope (T14911). */
export function keptOffWarnings(r: { warnings?: readonly CloudWarning[] }): CloudWarning[] {
  return (r.warnings ?? []).filter(
    (w) => w.code === W_SYNC_DISABLED_KEPT || w.code === W_SYNC_HELD,
  );
}

/** Ask Cleo Nexus whether the project is on hold; a failed request is no answer. */
async function askSyncHold(
  conn: Pick<NexusVaultConnection, 'find'>,
  projectId: string,
): Promise<SyncHoldAnswer> {
  try {
    return syncHoldAnswer(
      await conn.find(nexusQueryPath('/v1/status', { projectId }), nexusCloudStatusSchema),
    );
  } catch {
    return 'unanswered';
  }
}

/** The error of a command that sends a snapshot of a project on hold (T16382). */
const heldError = (line: string): NexusAccountError =>
  vaultError('E_NEXUS_SYNC_REFUSED', line, 'nothing was sent; nothing to do here until it ends');

/**
 * The line of the hold that forbids sending a snapshot of the store now, or `null`: asked right
 * before the lease, so a held project is never asked for an upload (T16382).
 */
async function heldNow(
  conn: Pick<NexusVaultConnection, 'find' | 'repair'>,
  t: VaultTarget,
): Promise<string | null> {
  if (t.projectId === null) return null;
  if (conn.repair) {
    const path = nexusQueryPath('/v1/status', { projectId: t.projectId });
    conn.repair.assertHeld(await conn.find(path, nexusCloudStatusSchema));
    return null;
  }
  const answer = await askSyncHold(conn, t.projectId);
  // Without a hold, now or remembered, the live store is not opened: a push only reads a copy of it.
  const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
  const snap = openCleoDbSnapshot(t.dbPath, { readOnly: true, applyPragmas: false });
  try {
    const remembered = readSyncHold(snap.db);
    if (remembered === null && holdInForce(answer, null) === null) return null;
  } finally {
    snap.close();
  }
  const { openDualScopeDbAtPath, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
  const db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', t.dbPath));
  const hold = rememberSyncHold(db, answer);
  // Only Cleo Nexus's own word stops a push by hand; a mark without it never did.
  return hold?.source === 'server' ? storeHoldLine(db, t.streamId, t.replicaId, hold) : null;
}

/**
 * Whether a hold forbids the first backup of a sign-in, which is sent before sync turns on: Cleo
 * Nexus reports one, or gave no answer. A server that does not know holds forbids nothing.
 *
 * @param query - API origin, the server's project id, stores and test overrides.
 * @returns The warning to show, or `null`.
 */
export async function syncHeldWarning(
  query: NexusVaultOptions & { projectId: string },
): Promise<CloudWarning | null> {
  const answer = await connectNexusCloud(query).then(
    (conn) => askSyncHold(conn, query.projectId),
    () => 'unanswered' as const,
  );
  if (answer !== 'unanswered' && answer?.held !== true) return null;
  const hold = answer === 'unanswered' ? unconfirmedHold() : serverHold(answer);
  return { code: W_SYNC_HELD, message: syncHoldLine(hold) };
}

async function enableSyncPushImpl(
  opts: NexusVaultCommandOptions & {
    /** Enable the unreleased `sync.push` (tests and staging only). Never set from user input. */
    allowUnreleased?: boolean;
    /** Automatic callers (login, cloud restore): do not turn back on a store the operator disabled. */
    keepDisabled?: boolean;
    /** A restore just placed this store: it stays off on a server that does not know holds (T16381). */
    afterRestore?: boolean;
    /** An enable by hand: called with the hold before anything turns on (T16381). */
    onHeld?: (warning: CloudWarning) => void;
  } = {},
): Promise<CloudSyncPushEnableResult> {
  if (UNRELEASED_FLAGS.has('sync.push') && opts.allowUnreleased !== true) {
    throw vaultError(
      'E_NEXUS_SYNC_REFUSED',
      'sync.push is unreleased: its slices are still landing (T12343)',
      'nothing was cut; push stays off until the owner releases it',
    );
  }
  const conn = await connectNexusVault(opts);
  const key = await unlockNexusAccountKey(conn);
  const store = await resolveStore(conn, opts, 'push');
  const dataKeyOf = () => storeDataKey(conn, key.masterKey, store, 'push');
  // An automatic caller asks about a hold before it may create the project's key (T16381).
  const dataKey = opts.keepDisabled === true ? null : await dataKeyOf();
  const warnings: CloudWarning[] = [...conn.warnings];
  const replicaId = store.replicaId;
  if (!replicaId) {
    throw vaultError(
      'E_NEXUS_VAULT_NOT_LINKED',
      'this copy of the project is not attached from this device',
      'run `cleo project link`',
    );
  }
  const { openDualScopeDbAtPath, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
  const db = getDualScopeNativeDb(
    store.scope === 'global'
      ? await openDualScopeDbAtPath('global', store.dbPath)
      : await openDualScopeDbAtPath('project', store.dbPath),
  );
  const keptOff = (warning: CloudWarning): CloudSyncPushEnableResult => ({
    apiUrl: conn.apiUrl,
    scope: store.scope,
    streamId: store.streamId,
    status: 'kept-off',
    cut: genesisCutOf(db, store.streamId) ?? 0,
    sealed: 0,
    folded: 0,
    baselined: {},
    snapshot: null,
    deltaSegmentSeq: null,
    replicaSeqFloor: null,
    warnings: [...warnings.filter((w) => w.code !== warning.code), warning],
  });
  // T14911: a store the operator turned off with `cleo sync disable` stays off for the automatic
  // callers (login, cloud restore), whatever its cut state; only an explicit enable turns it back on.
  if (opts.keepDisabled === true && isSyncDisabledByOperator(db)) {
    return keptOff({ code: W_SYNC_DISABLED_KEPT, message: SYNC_DISABLED_KEPT_MESSAGE });
  }
  if (opts.keepDisabled !== true) {
    // An enable by hand goes through; the hold is named before it does (T16381).
    const disabled = readSyncDisabled(db);
    if (disabled !== null) {
      const warning = { code: W_SYNC_HELD, message: describeSyncDisabled(disabled) };
      opts.onHeld?.(warning);
      warnings.unshift(warning);
    }
    clearSyncDisabled(db);
  }
  // The cut seals as the store's bound replica; the stream knows it by the link's.
  const bound = activeReplica(db, tableScopeOf(store))?.replicaId ?? null;
  if (bound !== replicaId) {
    throw otherReplicaError(store, bound, replicaId, 'nothing was cut');
  }
  // T16381: turning a project's push on asks Cleo Nexus for a hold first. The mark a hold leaves in
  // another computer's store never reaches this one, so only the server can say.
  let holdUnknown = false;
  if (store.projectId !== null && !readSyncFlags(db)['sync.push']) {
    const answer = await askSyncHold(conn, store.projectId);
    if (answer === undefined || answer === 'unanswered') {
      holdUnknown = true;
      if (opts.keepDisabled === true && readSyncHold(db) === null) {
        if (opts.afterRestore === true) {
          setSyncHold(db, unconfirmedHold());
        } else if (answer === 'unanswered') {
          // Not remembered: the next sign-in asks again, also a server that does not know holds.
          return keptOff({ code: W_SYNC_HELD, message: syncHoldLine(unconfirmedHold()) });
        }
      }
    } else if (answer?.held === true) {
      setSyncHold(db, serverHold(answer));
    } else {
      clearSyncHold(db);
    }
    const hold = readSyncHold(db);
    if (hold !== null) {
      const warning = { code: W_SYNC_HELD, message: syncHoldLine(hold) };
      if (opts.keepDisabled === true) return keptOff(warning);
      opts.onHeld?.(warning);
      warnings.unshift(warning);
      if (hold.source === 'unconfirmed') clearSyncHold(db);
    }
  }
  const t: VaultTarget = { ...store, dataKey: dataKey ?? (await dataKeyOf()) };
  const saved = genesisBundlePaths(t);
  const cutBefore = genesisCutOf(db, t.streamId);
  const pendingCut = cutBefore !== undefined && genesisPending(db, t.streamId);
  // A cut whose checkpoint push failed kept its bundle: push that. A cut that
  // crashed before its bundle was saved is resumed (or re-cut) by
  // cutGenesisWithSnapshot (T13301).
  const resuming = pendingCut && fs.existsSync(saved.bundle) && fs.existsSync(saved.meta);
  const base = { apiUrl: conn.apiUrl, scope: t.scope, streamId: t.streamId };
  if (cutBefore !== undefined && !pendingCut) {
    // T14905: a store taken off with `cleo sync disable` is turned back on here (seal, push, pull).
    const reenabled = reenableSyncFlags(db).changed;
    if (reenabled.length > 0) {
      warnings.push({
        code: 'W_SYNC_REENABLED',
        message: 'turned sync back on: ' + reenabled.join(', '),
      });
    }
    return {
      ...base,
      status: 'already',
      cut: cutBefore,
      sealed: 0,
      folded: 0,
      baselined: {},
      snapshot: null,
      deltaSegmentSeq: null,
      replicaSeqFloor: null,
      warnings,
    };
  }
  const journal = journalFor(conn, t);
  const head = await streamHead(conn, t.streamId);
  const checkpoints = head.headCheckpointId ? await listCheckpoints(conn, t.streamId) : [];
  const parent = checkpoints.find((c) => c.checkpointId === head.headCheckpointId) ?? null;
  if (head.headCheckpointId && !parent) {
    throw vaultError(
      'E_NEXUS_VAULT_REFUSED',
      `the head snapshot ${head.headCheckpointId} is not in the stream's list`,
    );
  }
  if (parent) journal.verifyCheckpoint(parent, key.signers);
  const ahead = aheadOfThisCleo(
    t,
    Math.max(head.maxSchemaVersion ?? 0, parent?.manifest.schemaVersion ?? 0),
    parent,
  );
  if (ahead) throw ahead;
  // T16381: without an answer about a hold, an automatic enable never joins data another computer
  // put in the cloud. A project of this store's own goes on as before.
  if (
    opts.keepDisabled === true &&
    holdUnknown &&
    cutBefore === undefined &&
    parent !== null &&
    parent.replicaId !== replicaId
  ) {
    const hold = unconfirmedHold();
    setSyncHold(db, hold);
    return keptOff({ code: W_SYNC_HELD, message: syncHoldLine(hold) });
  }
  // T13302: `genesis_pending` means "not confirmed stored", not "never
  // pushed". A push the server accepted before this process died left the
  // genesis checkpoint on the stream: adopt it, never cut a second genesis.
  if (pendingCut) {
    const kept = fs.existsSync(saved.meta)
      ? GenesisSaved.parse(JSON.parse(fs.readFileSync(saved.meta, 'utf8')))
      : null;
    // Only this cut's own upload, by the id recorded before it was sent.
    const stored = checkpoints.find(
      (c) =>
        isJournalSnapshot(c) &&
        c.replicaId === replicaId &&
        (kept?.checkpointIds.includes(c.checkpointId) ?? false),
    );
    if (stored) {
      journal.verifyCheckpoint(stored, key.signers);
      const replicaSeqFloor = stored.replicas[replicaId]?.lastReplicaSeq ?? null;
      saveSynced(conn, t, stored, {
        gitTracked: kept?.gitTracked ?? [],
        files: kept?.files ?? {},
        ...(kept?.missing !== undefined ? { missing: kept.missing } : {}),
      });
      if (kept?.compared === undefined && stored.parentCheckpointId !== null) {
        warnings.push({
          code: 'W_NEXUS_FILES_NOT_COMPARED',
          message: `an older CLEO stored snapshot ${stored.checkpointId} without comparing its files with snapshot ${stored.parentCheckpointId}, so files that were gone by then are not named`,
        });
      }
      completeGenesis(db, {
        stream: t.streamId,
        replica: replicaId,
        replicaSeqFloor,
        nowIso: new Date().toISOString(),
      });
      fs.rmSync(saved.bundle, { force: true });
      fs.rmSync(saved.meta, { force: true });
      setSyncFlag(db, 'sync.pull', true);
      warnings.push(...conn.state.drainWarnings());
      return {
        ...base,
        status: 'resumed',
        cut: cutBefore ?? 0,
        sealed: 0,
        folded: 0,
        baselined: {},
        snapshot: snapshotOf(stored, await deviceNames(conn)),
        deltaSegmentSeq: null,
        replicaSeqFloor,
        warnings,
      };
    }
  }
  const { state: synced } = syncedState(conn, t, parent ? [parent] : [], head.headCheckpointId);
  // Another device already started this stream's journal: never a second
  // genesis. A store that holds exactly that journal checkpoint JOINS it
  // (T13312); any other store restores it first.
  if (parent !== null && isJournalSnapshot(parent)) {
    // A store that never synced with this stream keeps its own rows (T13466):
    // it joins, then reconciles against the checkpoint pulled to head, which
    // adopts the stream's rows and emits its own as its first transactions.
    if (synced === null) {
      let safetyBackup = '';
      let cut = 0;
      // Assigned inside the callback: typed so the checks below are not narrowed to null.
      let merged = null as ReconcileCopyReport | null;
      // `warnings` copied conn.warnings at the start; the scratch pull adds more (T13551).
      const connWarned = conn.warnings.length;
      await withMergedScratch({ conn, key, t }, async (scratch, mergedCursor, baseline) => {
        // A stream row whose key this store's own row holds cannot be
        // settled yet (T13504): refuse before anything changes.
        const collisions = mergeKeyCollisions(db, scratch, tableScopeOf(t));
        if (collisions.length > 0) {
          throw vaultError(
            'E_NEXUS_SYNC_REFUSED',
            new MergeKeyCollisionError(collisions).message,
            `nothing was joined or changed; give this store's row a key the stream does not hold, then run \`${syncEnablePushCommand(tableScopeOf(t))}\` again`,
          );
        }
        // The merge decides field by field which side's value stays: keep the
        // store as it is now first, so a value it replaces can be recovered.
        safetyBackup = await exportSafetyBundle(t, 'pre-merge', 'cloud-sync-pre-merge');
        const joined = joinStream(db, {
          scope: tableScopeOf(t),
          stream: t.streamId,
          cursor: cursorFromCheckpoint(parent),
          merge: true,
          ...(opts.allowUnreleased ? { allowUnreleased: true } : {}),
        });
        if (joined.refused !== null) {
          throw vaultError('E_NEXUS_SYNC_REFUSED', `the join was refused: ${joined.refused}`);
        }
        cut = joined.cut ?? 0;
        // A failure leaves the reconcile due and push paused; `cleo cloud sync` finishes it.
        try {
          merged = reconcileCopy(db, scratch, {
            scope: tableScopeOf(t),
            stream: t.streamId,
            mergedCursor,
            baseline,
            // The global scratch's credentials were filled under this machine's key (T13544).
            adoptSecrets: t.scope === 'global',
          });
        } catch (err) {
          warnings.push({
            code: 'W_SYNC_MERGE_PENDING',
            message: `joined ${t.streamId}, but merging this store's rows did not finish (${err instanceof Error ? err.message : String(err)}); push stays paused until \`cleo cloud sync\` finishes it`,
          });
        }
      });
      warnings.push(...conn.warnings.slice(connWarned));
      if (merged !== null && merged.overwritten.length > 0) {
        warnings.push({
          code: 'W_SYNC_MERGE_OVERWROTE',
          message: `${merged.overwritten.length} field(s) of this store's own rows lost to the stream's value (older here, or written on the stream after its checkpoint): ${merged.overwritten
            .map((f) => `${f.table} ${f.uid} ${f.column}`)
            .join(', ')}; the store as it was is kept at ${safetyBackup}`,
        });
      }
      if (merged !== null && merged.replaced.length > 0) {
        warnings.push({
          code: 'W_SYNC_MERGE_REPLACED',
          message: `${merged.replaced.length} field(s) of the stream took this store's newer value on every replica: ${merged.replaced
            .map((f) => `${f.table} ${f.uid} ${f.column}`)
            .join(', ')}`,
        });
      }
      if (merged !== null && merged.deleted.length > 0) {
        warnings.push({
          code: 'W_SYNC_MERGE_DELETED',
          message: `${merged.deleted.length} of this store's own row(s) were removed by a newer delete on the stream: ${merged.deleted
            .map((r) => `${r.table} ${r.uid}`)
            .join(', ')}; the store as it was is kept at ${safetyBackup}`,
        });
      }
      if (merged !== null) warnings.push(...leftOutWarnings(merged.unresolved));
      warnings.push(...conn.state.drainWarnings());
      return {
        ...base,
        status: 'joined',
        cut,
        sealed: 0,
        folded: 0,
        baselined: {},
        snapshot: snapshotOf(parent, await deviceNames(conn)),
        deltaSegmentSeq: null,
        replicaSeqFloor: null,
        merged:
          merged === null
            ? null
            : {
                adopted: merged.adoptedInserts,
                emitted: merged.frame.inserts,
                unresolved: merged.unresolved.length,
                overwritten: [...merged.overwritten],
                replaced: [...merged.replaced],
                deleted: [...merged.deleted],
                safetyBackup,
              },
        warnings,
      };
    }
    if (synced?.lastCheckpointId !== parent.checkpointId) {
      throw vaultError(
        'E_NEXUS_SYNC_STREAM_JOURNALED',
        `${t.streamId} already carries the change journal: its head snapshot ${parent.checkpointId} is a journal checkpoint this store has not restored`,
        `nothing was cut; restore the journal checkpoint (\`cleo cloud restore${tableScopeOf(t) === 'global' ? ' --scope global' : ''}\`), then join the stream with \`${syncEnablePushCommand(tableScopeOf(t))}\``,
      );
    }
    // Unchanged since the restore: the rows match the checkpoint's manifest
    // (row data) here, and joinStream checks every row against its meta.
    const git = gitTracking(t);
    const local = await localManifest(t, git, untrackedComparison(t, git, synced), parent.manifest);
    const changed =
      local === null
        ? ['(no store)']
        : compareWithSynced(local.manifest, parent.manifest, git, null)
            .filter(
              (r) => r.table !== VAULT_FILES_KEY && !isVaultAnnotationKey(r.table) && !r.match,
            )
            .map((r) => r.table);
    if (changed.length > 0) {
      throw vaultError(
        'E_NEXUS_SYNC_REFUSED',
        `this store changed since it restored ${parent.checkpointId} (${changed.slice(0, 8).join(', ')}); joining would lose those changes`,
        `nothing was joined; restore the journal checkpoint again (\`cleo cloud restore --force${tableScopeOf(t) === 'global' ? ' --scope global' : ''}\`, a safety backup is taken first), then \`${syncEnablePushCommand(tableScopeOf(t))}\``,
      );
    }
    const joined = joinStream(db, {
      scope: tableScopeOf(t),
      stream: t.streamId,
      cursor: cursorFromCheckpoint(parent),
      ...(opts.allowUnreleased ? { allowUnreleased: true } : {}),
    });
    if (joined.refused !== null) {
      throw vaultError('E_NEXUS_SYNC_REFUSED', `the join was refused: ${joined.refused}`);
    }
    warnings.push(...conn.state.drainWarnings());
    return {
      ...base,
      status: 'joined',
      cut: joined.cut ?? 0,
      sealed: 0,
      folded: 0,
      baselined: {},
      snapshot: snapshotOf(parent, await deviceNames(conn)),
      deltaSegmentSeq: null,
      replicaSeqFloor: null,
      warnings,
    };
  }
  if (head.headCheckpointId !== null && head.headCheckpointId !== synced?.lastCheckpointId) {
    throw vaultError(
      'E_NEXUS_VAULT_BEHIND',
      `another device pushed snapshot ${head.headCheckpointId} after this machine's last sync`,
      'run `cleo cloud pull` first, then enable push again',
    );
  }
  // T16382: the cut sends a snapshot, which a held project does not take. A join above sends nothing.
  const heldLine = await heldNow(conn, t);
  if (heldLine !== null) return keptOff({ code: W_SYNC_HELD, message: heldLine });
  const git = gitTracking(t);
  if (git.mode === 'unknown') warnings.push(gitUnknownWarning(t));

  // A resumed cut is checked against its saved archive, not the current
  // project. Refuse before acquiring the writer lease or creating a new cut.
  const checked =
    resuming && (parent !== null || synced?.files !== undefined)
      ? await inspectSavedGenesisLoss(conn, t, saved, synced)
      : null;
  try {
    // An older CLEO cut it without comparing its files, or nobody could: now, and with that archive.
    if (checked && checked.record.compared !== true) {
      checked.note(
        await checkMissingFiles({
          conn,
          t,
          journal,
          signers: key.signers,
          parent,
          synced,
          git,
          files: checked.files,
          dbPath: checked.dbPath,
          confirm: false,
          savedCut: saved,
          warnings,
        }),
      );
    }
    // T13549: a released push turns on the capture and sealing its cut needs.
    if (!isSyncFlagOn(db, 'sync.capture')) setCaptureEnabled(db, tableScopeOf(t), true);
    if (!isSyncFlagOn(db, 'sync.seal')) setSyncFlag(db, 'sync.seal', true);
    await acquireLease(conn, t, false, 'cleo sync enable push');
  } catch (err) {
    if (checked) releaseScratch(checked.work);
    throw err;
  }
  try {
    const assertCheckedCut = () => {
      if (!checked) return;
      checked.assertCurrent();
      if (!genesisPending(db, t.streamId) || genesisCutOf(db, t.streamId) !== checked.record.cut) {
        throw vaultError(
          'E_NEXUS_VAULT_REFUSED',
          'the pending genesis cut changed while being checked',
          'the successor cut was left alone; retry with its saved snapshot',
        );
      }
    };
    // The same device can acquire/renew a lease while another local run is waiting.
    // Refuse before using the checked scratch copy or touching the successor's record.
    assertCheckedCut();
    let cut = cutBefore ?? 0;
    let sealed = 0;
    let folded = 0;
    let baselined: Record<string, number> = {};
    let resumedCut = false;
    if (!resuming) {
      fs.mkdirSync(saved.dir, { recursive: true });
      const work = tempDir('cleo-sync-genesis-');
      // Filled by the snapshot callback (a holder, so the assignment survives the closure).
      const snap: { taken: { bundlePath: string; record: z.infer<typeof GenesisSaved> } | null } = {
        taken: null,
      };
      try {
        const report = await cutGenesisWithSnapshot(
          db,
          {
            scope: tableScopeOf(t),
            stream: t.streamId,
            dbPath: t.dbPath,
            ...(opts.allowUnreleased ? { allowUnreleased: true } : {}),
          },
          async (at) => {
            // The store exactly as the committed cut left it: the genesis marker
            // holds every other writer off until this returns (T13296, T13297).
            const exported = await exportAndRead(
              t,
              work,
              `sync-genesis-${t.scope}`,
              trackedForPush(t, git, synced),
              { masterKey: key.masterKey, warn: (w) => warnings.push(w) },
              synced,
              { conn, syncs: false },
            );
            const { missing, compared } = await checkMissingFiles({
              conn,
              t,
              journal,
              signers: key.signers,
              parent,
              synced,
              git,
              files: exported.files,
              dbPath: exported.dbPath,
              confirm: false,
              warnings,
            });
            snap.taken = {
              bundlePath: exported.bundlePath,
              record: {
                cut: at,
                vault: exported.vault,
                replayPin: replayPinOf(db),
                gitTracked: exported.gitTracked,
                files: syncFiles(exported.files),
                missing,
                compared,
                checkpointIds: [],
              },
            };
          },
        );
        if (report.refused !== null) {
          fs.rmSync(saved.bundle, { force: true });
          fs.rmSync(saved.meta, { force: true });
          throw vaultError(
            'E_NEXUS_SYNC_REFUSED',
            `the genesis cut was refused: ${report.refused}`,
          );
        }
        // Saved only once the cut's race check passed: a bundle and record on
        // disk always describe a cut that stands. A crash before this is a
        // pending cut with nothing saved, which the next run resumes (T13301).
        const snapshotted = snap.taken;
        if (snapshotted === null) {
          // @sync-invariant none:local-only programming error: a committed cut always ran its snapshot
          throw new Error('the genesis cut returned without a snapshot');
        }
        replaceFile(saved.bundle, { copyFrom: snapshotted.bundlePath });
        replaceFile(saved.meta, { text: `${JSON.stringify(snapshotted.record)}\n` });
        cut = report.cut ?? 0;
        resumedCut = report.resumed;
        sealed = report.sealed;
        folded = report.folded;
        baselined = { ...report.baselined };
      } catch (err) {
        // The cut was undone (a failed export, or a write raced it): nothing is saved or pushed.
        // After a takeover the pending cut, and any bundle saved at these paths, belong
        // to the new holder: leave them (T13390).
        if (!(err instanceof GenesisTakenOverError)) {
          fs.rmSync(saved.bundle, { force: true });
          fs.rmSync(saved.meta, { force: true });
        }
        if (err instanceof GenesisRacedError) {
          throw vaultError('E_NEXUS_SYNC_REFUSED', err.message, 'nothing was pushed; run it again');
        }
        throw err;
      } finally {
        releaseScratch(work);
      }
    }

    const record =
      checked?.record ?? GenesisSaved.parse(JSON.parse(fs.readFileSync(saved.meta, 'utf8')));
    // checkpoint/v3 with empty accounting: genesis snapshots the store (§2.11 §10).
    const manifest: Manifest = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      tables: {
        ...record.vault.tables,
        [VAULT_FORMAT_KEY]: vaultFormatEntry(hashKeyOf(t.dataKey)),
      },
      pending: [],
      voided: [],
      revived: [],
      pruned: {},
      replayPin: record.replayPin,
    };
    if (parent) {
      for (const table of Object.keys(parent.manifest.tables)) {
        if (isVaultAnnotationKey(table)) continue;
        manifest.tables[table] ??= { rows: 0, hash: buildEmptyHash(t, table) };
      }
    }
    const parentVersion = parent?.manifest.schemaVersion ?? 0;
    const { cp, deltaSegmentSeq, cursor } = await appendCheckpoint({
      conn,
      t,
      journal,
      signers: key.signers,
      parent,
      manifest,
      bundlePath: checked?.bundlePath ?? saved.bundle,
      replicaId,
      files: new Set(Object.keys(record.files)),
      // Recorded before each upload, so a run that dies after the server
      // stored it adopts this checkpoint instead of cutting again (T13302).
      mintCheckpointId: () => {
        const id = uuidv7();
        assertCheckedCut();
        if (checked) {
          checked.mint(id);
          return id;
        }
        const now = GenesisSaved.parse(JSON.parse(fs.readFileSync(saved.meta, 'utf8')));
        replaceFile(saved.meta, {
          text: `${JSON.stringify({ ...now, checkpointIds: [...now.checkpointIds, id] })}\n`,
        });
        return id;
      },
      onReplay: (replay) => {
        // A schema rise inside the window would need its journal hash in the
        // pin's transitions; genesis is cut on a window without one.
        if (parent !== null && replay.maxSchemaVersion > parentVersion) {
          throw vaultError(
            'E_NEXUS_SYNC_REFUSED',
            `${t.streamId} rose to sync schema ${replay.maxSchemaVersion} since its head snapshot (schema ${parentVersion})`,
            'pull first (`cleo cloud pull`), then enable push again',
          );
        }
      },
    });
    assertCheckedCut();
    const replicaSeqFloor = cursor.replicas[replicaId]?.replicaSeq ?? null;
    // Synced first: a crash before completeGenesis leaves the cut pending,
    // and the next run adopts this checkpoint by its recorded id (T13302).
    saveSynced(conn, t, cp, {
      gitTracked: record.gitTracked,
      files: record.files,
      ...(record.missing !== undefined ? { missing: record.missing } : {}),
    });
    completeGenesis(db, {
      stream: t.streamId,
      replica: replicaId,
      replicaSeqFloor,
      nowIso: new Date().toISOString(),
    });
    fs.rmSync(saved.bundle, { force: true });
    fs.rmSync(saved.meta, { force: true });
    await releaseLeaseQuietly(conn, t);
    // Pull rides with push (T13549): a store that pushes also receives.
    setSyncFlag(db, 'sync.pull', true);
    warnings.push(...conn.state.drainWarnings());
    return {
      ...base,
      status: resuming || resumedCut ? 'resumed' : 'enabled',
      cut: resuming ? record.cut : cut,
      sealed,
      folded,
      baselined,
      snapshot: snapshotOf(cp, await deviceNames(conn)),
      deltaSegmentSeq,
      replicaSeqFloor,
      warnings,
    };
  } catch (err) {
    await releaseLeaseQuietly(conn, t);
    throw err;
  } finally {
    if (checked) releaseScratch(checked.work);
  }
}

/** One connection, the account key and one scope's store, shared by a stream's push and pull (T12996). */
interface StreamSession {
  readonly conn: NexusVaultConnection;
  readonly key: NexusAccountKey;
  readonly t: VaultTarget;
}

/** Connect, unlock the account key and resolve the scope's store, once. */
async function openStreamSession(opts: NexusVaultCommandOptions): Promise<StreamSession> {
  const conn = await connectNexusVault(opts);
  const key = await unlockNexusAccountKey(conn);
  const t = await resolveTarget(conn, key.masterKey, opts, 'push');
  return { conn, key, t };
}

/**
 * Complete a rebind's server half the store still owes (T13278): the retire a
 * rollback or move rebind at open recorded (T13337), or one a crash or a
 * refused call left pending. Until it is done
 * the stream does not know the store's replica, so nothing is pushed or
 * pulled first. Returns the session with the replica the store is bound to.
 */
async function withCompletedRebind(session: StreamSession): Promise<StreamSession> {
  const { conn, t } = session;
  if (!t.replicaId) return session;
  const { openDualScopeDbAtPath, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
  const db = getDualScopeNativeDb(
    t.scope === 'global'
      ? await openDualScopeDbAtPath('global', t.dbPath)
      : await openDualScopeDbAtPath('project', t.dbPath),
  );
  const done = await completeOwedRebinds(conn, t, db);
  // §1.5 N7 (T13335): a store the open pass rebound reconciles before it
  // pushes or pulls; push stays refused until this commits.
  const reconciled = await reconcileOwedCopy(session, db);
  if (reconciled !== null && reconciled.keptHere.length > 0) {
    conn.warnings.push({
      code: 'W_SYNC_KEPT_HERE',
      message: `an older CLEO had prepared rows to send that stay on this computer now; they are still in the store and were left out: ${reconciled.keptHere.map((k) => `${k.table} ${k.rows}`).join(', ')}`,
    });
  }
  if (reconciled !== null) conn.warnings.push(...heldDeleteWarnings(reconciled.heldDeletes));
  if (reconciled !== null && reconciled.undecided > 0) {
    conn.warnings.push({
      code: 'W_SYNC_RECEIVED_UNDECIDED',
      message: `${reconciled.undecided} row(s) hold values an older CLEO left that the stream does not explain; the stream's values stand, and this store's are kept as open conflicts: see \`cleo cloud conflicts\``,
    });
  }
  return done === null ? session : { ...session, t: { ...t, replicaId: done.to } };
}

/** At most this many waiting rows are named in one message; `cleo cloud status` lists all. */
const NAMED_ROWS = 5;
const namedRows = (rows: ReadonlyArray<{ readonly reason: string }>): string =>
  rows
    .slice(0, NAMED_ROWS)
    .map((r) => r.reason)
    .join('; ') + (rows.length > NAMED_ROWS ? `; and ${rows.length - NAMED_ROWS} more` : '');

/** Rows of the stream that do not fit here yet, named until they do (T16721). */
function leftOutWarnings(rows: ReadonlyArray<{ readonly reason: string }>): CloudWarning[] {
  if (rows.length === 0) return [];
  return [
    {
      code: 'W_SYNC_MERGE_UNRESOLVED',
      message: `${rows.length} row(s) of the stream do not fit here yet and wait; every sync tries them again, and until then this store writes no snapshot: ${namedRows(rows)}. All of them: \`cleo cloud status\``,
    },
  ];
}

/** Deletes an older CLEO recorded for rows that were only missing here, held back and named (T16784). */
function heldDeleteWarnings(held: readonly HeldDeletes[]): CloudWarning[] {
  if (held.length === 0) return [];
  return [
    {
      code: 'W_SYNC_DELETES_HELD',
      message: `an older CLEO had recorded deletes for rows that were only missing here; they were not sent, other computers keep the rows, and they are brought back here: ${describeHeld(held)}. If one of them was meant, delete it again`,
    },
  ];
}

/** Pages the stream's verified segments for {@link pullStream}. */
function journalPuller(
  conn: NexusVaultConnection,
  journal: Journal,
  key: NexusAccountKey,
): SegmentPuller {
  return async (cursor) => {
    const page = await journal.pull(
      {
        after: cursor.after,
        knowsAllReplicas: cursor.knowsAllReplicas,
        replicas: { ...cursor.replicas },
      },
      key.signers,
    );
    // Another command may have learned of a revocation since `key` was read. Its trust is stored before
    // any cursor moves, so reading it here keeps this pull from accepting more than it allows (T16325).
    if (!isDeepStrictEqual(conn.state.trust(conn.apiUrl, conn.userId), key.trust)) {
      throw new NexusAccountError(
        'E_NEXUS_BUSY',
        'another cleo command changed which devices this machine trusts while this one was reading',
        'run the command again',
      );
    }
    return {
      segments: page.segments.map((s) => ({
        seq: s.seq,
        replicaId: s.replicaId,
        replicaSeq: s.replicaSeq,
        deviceId: s.deviceId,
        plaintext: s.plaintext,
        schemaVersion: s.meta.schemaVersion,
      })),
      cursor: page.cursor,
      head: page.head,
    };
  };
}

/** Checks each pulled transaction's device signature for {@link pullStream}. */
function txnVerifier(key: NexusAccountKey, streamId: string): TxnVerifier {
  return (deviceId, txns) => {
    const keys = signerKeys(key.signers, deviceId);
    const first = keys[0];
    if (first === undefined) return 0;
    for (const k of keys) {
      if (firstBadTxnSignature(k.publicKey, streamId, txns) === null) return null;
    }
    return firstBadTxnSignature(first.publicKey, streamId, txns);
  };
}

/**
 * The copy reconcile a store the open pass rebound owes (§1.5 N7, T13335):
 * restore the stream's latest verified journal checkpoint into a scratch
 * store (`sync: 'off'`, a dedicated handle), pull the stream to head there
 * with the merge engine, and reconcile the store against that merged state
 * ({@link reconcileCopy}). The scratch is removed whatever happens. Nothing
 * is done when no reconcile is due.
 *
 * @throws {NexusAccountError} `E_NEXUS_SYNC_REFUSED` when the stream has no
 *   verified journal checkpoint, or the scratch pull stopped short; the
 *   reconcile stays due and push stays refused.
 */
async function reconcileOwedCopy(
  session: StreamSession,
  db: DatabaseSync,
): Promise<ReconcileCopyReport | null> {
  if (reconcileDue(db) === null) return null;
  const { conn, key, t } = session;
  // What waits to be sealed is sealed first, secret values included (T16418).
  const { prepareSecretSeals, secretValuesKey } = await import('./secret-seal.js');
  const secrets = await prepareSecretSeals(db, tableScopeOf(t), secretValuesKey(key.masterKey), {
    warn: (w) => {
      conn.warnings.push(w);
    },
  });
  return withMergedScratch(session, (scratch, mergedCursor, baseline) => {
    try {
      return reconcileCopy(db, scratch, {
        scope: tableScopeOf(t),
        stream: t.streamId,
        mergedCursor,
        baseline,
        adoptSecrets: t.scope === 'global',
        secrets,
      });
    } catch (err) {
      if (err instanceof UnsealedRowError) {
        throw vaultError(
          'E_NEXUS_SYNC_REFUSED',
          err.message,
          'nothing was merged or pushed, and push stays paused; run `cleo cloud sync` again once that change can be sealed',
        );
      }
      if (!(err instanceof MergeKeyCollisionError)) throw err;
      throw vaultError(
        'E_NEXUS_SYNC_REFUSED',
        err.message,
        "nothing was merged or pushed, and push stays paused; give this store's row a key the stream does not hold, then run `cleo cloud sync`",
      );
    }
  });
}

/**
 * Run `fn` against the stream's merged state: its latest verified journal
 * checkpoint restored into a scratch store (`sync: 'off'`, a dedicated
 * handle) and pulled to head there with the merge engine (§1.5 N7). The
 * scratch is removed whatever happens.
 *
 * @param session - The stream session.
 * @param fn - Gets the scratch (read it only) and its pull position at head.
 * @returns What `fn` returns.
 * @throws {NexusAccountError} `E_NEXUS_SYNC_REFUSED` when the stream has no
 *   verified journal checkpoint, or the scratch pull stopped short.
 */
async function withMergedScratch<T>(
  session: StreamSession,
  fn: (scratch: DatabaseSync, mergedCursor: StreamCursor, baseline: DatabaseSync) => T | Promise<T>,
): Promise<T> {
  const { conn, key, t } = session;
  const journal = journalFor(conn, t);
  const journalCheckpoints = trustedCheckpoints(
    journal,
    await listCheckpoints(conn, t.streamId),
    key.signers,
    null,
  )
    .filter(isJournalSnapshot)
    .sort((a, b) => b.coversSeq - a.coversSeq);
  const latest = journalCheckpoints[0];
  // The merge join's baseline is the cut (the oldest journal checkpoint, T13508 LOW): a
  // later checkpoint would hide stream edits made between the cut and it.
  const cutCheckpoint = journalCheckpoints[journalCheckpoints.length - 1];
  if (latest === undefined) {
    throw vaultError(
      'E_NEXUS_SYNC_REFUSED',
      `${t.streamId} has no verified journal checkpoint to reconcile this store against`,
      'nothing was pushed or pulled; restore the stream (`cleo cloud restore`) instead',
    );
  }
  const work = tempDir('cleo-reconcile-');
  try {
    const bundlePath = path.join(work, 'checkpoint.cleobundle.tar.gz');
    await journal.restoreCheckpointTo(latest.checkpointId, key.signers, bundlePath);
    const staging = path.join(work, 'staging');
    fs.mkdirSync(staging);
    const { extractDir, manifest } = await extractPortableBundle(bundlePath, staging);
    const section = t.scope === 'global' ? manifest.global?.home : manifest.projects[0];
    const entry = section?.databases.find((d) => d.role === 'primary' && d.relPath === 'cleo.db');
    if (!entry) {
      throw vaultError('E_NEXUS_VAULT_VERIFY_FAILED', 'the checkpoint holds no primary cleo.db');
    }
    const scratchPath = path.join(work, 'scratch', 'cleo.db');
    fs.mkdirSync(path.dirname(scratchPath));
    fs.copyFileSync(path.join(extractDir, entry.bundlePath), scratchPath);
    // The checkpoint as restored, never pulled: a merge join's baseline (T13507).
    const baselinePath = path.join(work, 'baseline', 'cleo.db');
    fs.mkdirSync(path.dirname(baselinePath));
    if (cutCheckpoint === undefined || cutCheckpoint.checkpointId === latest.checkpointId) {
      fs.copyFileSync(path.join(extractDir, entry.bundlePath), baselinePath);
    } else {
      const cutBundle = path.join(work, 'cut.cleobundle.tar.gz');
      await journal.restoreCheckpointTo(cutCheckpoint.checkpointId, key.signers, cutBundle);
      const cutStaging = path.join(work, 'cut-staging');
      fs.mkdirSync(cutStaging);
      const cut = await extractPortableBundle(cutBundle, cutStaging);
      const cutSection =
        t.scope === 'global' ? cut.manifest.global?.home : cut.manifest.projects[0];
      const cutEntry = cutSection?.databases.find(
        (d) => d.role === 'primary' && d.relPath === 'cleo.db',
      );
      if (!cutEntry) {
        throw vaultError(
          'E_NEXUS_VAULT_VERIFY_FAILED',
          'the cut checkpoint holds no primary cleo.db',
        );
      }
      fs.copyFileSync(path.join(cut.extractDir, cutEntry.bundlePath), baselinePath);
    }
    const { openDualScopeDbAtPath, getDualScopeNativeDb } = await import(
      '../store/dual-scope-db.js'
    );
    // The reconcile scratch is never bound and runs no open pass (§1.5).
    const openScratch = (p: string) =>
      t.scope === 'global'
        ? openDualScopeDbAtPath('global', p, undefined, { dedicated: true, syncMode: 'off' })
        : openDualScopeDbAtPath('project', p, undefined, { dedicated: true, syncMode: 'off' });
    const handle = await openScratch(scratchPath);
    const baselineHandle = await openScratch(baselinePath);
    try {
      const scratch = getDualScopeNativeDb(handle);
      // The scratch replays the stream; it never seals or pushes. The store
      // it reconciles already has its sync flags, so the release gate holds.
      setSyncFlag(scratch, 'sync.pull', true, { allowUnreleased: true });
      const { openSnapshotCredentials, prepareSecretOpens, secretValuesKey } = await import(
        './secret-seal.js'
      );
      // The checkpoint's sealed credential cells fill the scratch at the checkpoint's
      // state, under this machine's key (T13544), BEFORE the pull: a post-cut op then
      // applies on top, so a revoked (cleared) credential stays cleared (T13593). A
      // failure aborts the merge: the reconcile stays due and the next sync retries.
      if (t.scope === 'global') {
        await openSnapshotCredentials(scratchPath, secretValuesKey(key.masterKey), {
          cleoHome: t.storeRoot,
        });
      }
      // Soft and project-aware like the live pull (T13551): a failed listing confirms none, never aborts.
      const serverRetirements = await confirmableRetirements(conn, t.scope, t.projectId);
      const merged = await pullStream(scratch, {
        scope: tableScopeOf(t),
        stream: t.streamId,
        // No own echoes: the scratch is no replica.
        replica: randomUUID(),
        initialCursor: cursorFromCheckpoint(latest),
        pull: journalPuller(conn, journal, key),
        verify: txnVerifier(key, t.streamId),
        // Its own captures are never sealed, so no page may wait for them (T16452).
        seal: undefined,
        // Sealed secrets written after the cut open as the live pull opens them, so the
        // merged state holds their newest values, not the checkpoint's (T13592). One this
        // machine cannot open stays pending, as on the live pull.
        ...(t.scope === 'global'
          ? {
              openSecrets: () =>
                prepareSecretOpens(
                  scratch,
                  tableScopeOf(t),
                  t.streamId,
                  secretValuesKey(key.masterKey),
                  {
                    cleoHome: t.storeRoot,
                  },
                ),
            }
          : {}),
        ...(serverRetirements !== undefined ? { serverRetirements } : {}),
      });
      const left = merged.apply?.deferred ?? 0;
      if (merged.refused !== null || left > 0) {
        throw vaultError(
          'E_NEXUS_SYNC_REFUSED',
          `the merged state this store reconciles against stopped short of ${t.streamId}'s head: ${merged.refused ?? `${left} received change(s) were not applied`}`,
          'nothing was pushed or pulled; run `cleo cloud sync` again',
        );
      }
      return await fn(
        scratch,
        readStreamCursor(scratch, t.streamId) ?? cursorFromCheckpoint(latest),
        getDualScopeNativeDb(baselineHandle),
      );
    } finally {
      handle.close();
      baselineHandle.close();
    }
  } finally {
    releaseScratch(work);
  }
}

async function pushSyncStreamImpl(
  opts: NexusVaultCommandOptions & {
    /** Push although `sync.push` is unreleased (tests and staging only). Never set from user input. */
    allowUnreleased?: boolean;
  } = {},
): Promise<PushStreamReport> {
  return pushWithSession(await openStreamSession(opts), opts);
}

/**
 * What to tell the person when Nexus takes no new changes without a running
 * plan (cleo-nexus T278), or null for any other failure. Only the push is
 * refused: the pull still runs.
 */
function planRefusal(err: unknown): string | null {
  if (!(err instanceof NexusError) || err.status !== 403) return null;
  const { reason, fix } = err.details ?? {};
  if (reason !== 'plan-required' && reason !== 'plan-lapsed') return null;
  const text = (fix as { text?: unknown } | null | undefined)?.text;
  const what =
    typeof text === 'string'
      ? text
      : 'Your changes stay on this device. Choose a plan in Cleo Nexus under Settings, Billing, then run `cleo cloud sync`.';
  return `${err.serverMessage} ${what}`;
}

async function pushWithSession(
  opened: StreamSession,
  opts: { readonly allowUnreleased?: boolean },
): Promise<PushStreamReport> {
  const session = await withCompletedRebind(opened);
  const { conn, key, t } = session;
  const replicaId = t.replicaId;
  if (!replicaId) {
    throw vaultError(
      'E_NEXUS_VAULT_NOT_LINKED',
      'this copy of the project is not attached from this device',
      'run `cleo project link`',
    );
  }
  const journal = journalFor(conn, t);
  // A first request also gives the server's clock (Date header, §1.3).
  await streamHead(conn, t.streamId);
  // The server-authoritative rollback check (§1.5): E3 knows this replica's
  // last stored segment on a project stream.
  const status =
    t.projectId !== null
      ? await conn.find(
          nexusQueryPath('/v1/status', { projectId: t.projectId, replicaId }),
          nexusCloudStatusSchema,
        )
      : null;
  const { openDualScopeDbAtPath, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
  const db = getDualScopeNativeDb(
    t.scope === 'global'
      ? await openDualScopeDbAtPath('global', t.dbPath)
      : await openDualScopeDbAtPath('project', t.dbPath),
  );
  // T13304: push seals and packs as the replica the stream knows; the store
  // must be bound to that same one, or its own txns would never be selected.
  const bound = activeReplica(db, tableScopeOf(t))?.replicaId ?? null;
  if (bound !== replicaId) {
    throw otherReplicaError(t, bound, replicaId, 'nothing was sealed or sent');
  }
  // T16382: a held project takes no writes; what is unsent stays, and the pull still runs.
  const lineOf = (hold: SyncHold): string => storeHoldLine(db, t.streamId, replicaId, hold);
  // A repair writes under its own hold instead (T16391).
  if (t.projectId !== null) conn.repair?.assertHeld(status);
  const hold =
    t.projectId === null || conn.repair ? null : rememberSyncHold(db, syncHoldAnswer(status));
  // §2.5 phase A (T13467): seal the secret values the pending captures will
  // send; only here, where the master key is held, never at store open.
  const { prepareSecretSeals, secretValuesKey } = await import('./secret-seal.js');
  const warn = (w: CloudWarning): void => {
    conn.warnings.push(w);
  };
  const secrets = await prepareSecretSeals(db, tableScopeOf(t), secretValuesKey(key.masterKey), {
    warn,
  });
  try {
    const report = await pushStream(db, {
      secrets,
      scope: tableScopeOf(t),
      stream: t.streamId,
      replica: replicaId,
      project: t.projectId,
      sealer: (replicaSeq, plaintext, meta) => journal.sealSegment(replicaSeq, plaintext, meta),
      signTxn: (stream, txn) => signTxn(conn.keys.signing, stream, txn),
      upload: async (seg) => {
        try {
          return await journal.push(seg.replicaSeq, new Uint8Array(0), seg.meta, seg.sealed);
        } catch (err) {
          const held = syncHeldRefusal(err);
          if (held !== null) {
            setSyncHold(db, held);
            return { refused: lineOf(held), refusedKind: 'held' };
          }
          const refused = planRefusal(err);
          if (refused === null) throw err;
          return { refused, refusedKind: 'plan' };
        }
      },
      ...(conn.apiUrl !== NEXUS_DEFAULT_API_URL
        ? { atServer: ` --api-url ${shellQuote(conn.apiUrl)}` }
        : {}),
      serverOffsetMs: conn.http.lastServerOffsetMs,
      serverLastReplicaSeq: status?.replica?.lastReplicaSeq ?? null,
      heldLine: hold === null ? null : lineOf(hold),
      // This computer's own, not the Nexus device's: a file put back is known by it (T16781).
      registry: readDeviceRegistry() ?? undefined,
      ...(opts.allowUnreleased ? { allowUnreleased: true } : {}),
    });
    // A held group holds back every later capture (§2.9): name it, never stay silent.
    for (const h of report.held) {
      warn({
        code: 'W_SYNC_CAPTURE_HELD',
        message: `${t.streamId}: capture ${h.firstSeq} is held (${h.reason}); later changes wait behind it`,
      });
    }
    for (const w of heldDeleteWarnings(report.heldDeletes)) warn(w);
    // T13721: doc rows travel in segments, their bodies as stream blobs.
    if (t.scope === 'project' && report.refused === null) {
      const { pushDocBytes } = await import('./doc-bytes.js');
      const warned = conn.warnings.length;
      await pushDocBytes(db, journal, {
        stream: t.streamId,
        cleoDir: path.dirname(t.dbPath),
        warn,
      });
      // A repair ends with everything stored; an ordinary sync tries a doc body again next time.
      const unsent = conn.warnings
        .slice(warned)
        .find((w) => /^W_SYNC_DOC_BYTES_(UNAVAILABLE|CONTESTED|UNVERIFIED)$/.test(w.code));
      conn.repair?.assertRunning();
      if (conn.repair && unsent) throw conn.repair.stop(unsent.message);
    }
    return report;
  } catch (err) {
    // The server holds a different segment at this replicaSeq, or a later one
    // than this store has: the store is behind (§1.5, §2.9).
    const retired = retiredError(t, err);
    if (retired !== null) throw retired;
    if (err instanceof NexusError && err.code === 'E_CONFLICT') {
      throw vaultError(
        'E_NEXUS_SYNC_REFUSED',
        `the server refused a segment of replica ${replicaId} on ${t.streamId}: ${err.message}`,
        'this store is behind the stream (restored or copied); it must rebind to a new replica (T12753)',
      );
    }
    throw err;
  }
}

async function pullSyncStreamImpl(opts: NexusVaultCommandOptions = {}): Promise<PullStreamReport> {
  return pullWithSession(await openStreamSession(opts));
}

/**
 * The server's retirements a receiver of `scope`'s stream confirms a `retire`
 * by (T13366). The home stream: `retiredAt` and `successor` on
 * `GET /v1/account/home/replicas`. A project stream: the same fields on E15
 * `GET /v1/projects/:projectId/replicas`, every page (T13391). A server
 * without the listing (404), or one older than retirement, confirms none.
 *
 * @param conn - The vault connection.
 * @param scope - The store's scope.
 * @param projectId - The server project of a project stream.
 * @returns The retirements, or undefined for a project stream with no server project.
 */
export async function serverRetirementsFor(
  conn: Pick<NexusVaultConnection, 'find'>,
  scope: CloudVaultScope,
  projectId: string | null = null,
): Promise<ServerRetirement[] | undefined> {
  const retired = (
    rows: ReadonlyArray<{
      replicaId: string;
      retiredAt?: string | null;
      successor?: string | null;
    }>,
  ) =>
    rows.flatMap((r) =>
      r.retiredAt
        ? [{ replicaId: r.replicaId, successor: r.successor ?? null, retiredAt: r.retiredAt }]
        : [],
    );
  if (scope === 'global') {
    const list = await conn.find('/v1/account/home/replicas', ListHomeReplicasResult);
    return list === null ? [] : retired(list.replicas);
  }
  if (projectId === null) return undefined;
  const out: ServerRetirement[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < NEXUS_CLOUD_MAX_PAGES; page++) {
    const res: { replicas: NexusCloudReplica[]; nextCursor: string | null } | null =
      await conn.find(
        nexusQueryPath(`/v1/projects/${encodeURIComponent(projectId)}/replicas`, {
          limit: NEXUS_PAGE_LIMIT_MAX,
          cursor: cursor ?? undefined,
        }),
        nexusCloudReplicaPageSchema,
      );
    if (res === null) return out;
    out.push(...retired(res.replicas));
    cursor = res.nextCursor;
    if (cursor === null) return out;
  }
  return out;
}

/**
 * {@link serverRetirementsFor}, soft (T13395): a listing that fails (network,
 * 5xx, a 404) confirms nothing this round instead of failing the pull. The
 * pull still stages and applies; retires it records stay unconfirmed until a
 * later pull reads the listing. The failure is a `W_NEXUS_RETIREMENTS_UNAVAILABLE`
 * warning on the connection.
 *
 * @param conn - The vault connection (its warnings collect the failure).
 * @param scope - The store's scope.
 * @param projectId - The server project of a project stream.
 * @returns The retirements, `[]` when the listing failed, or undefined for a project stream with no server project.
 */
export async function confirmableRetirements(
  conn: Pick<NexusVaultConnection, 'find' | 'warnings'>,
  scope: CloudVaultScope,
  projectId: string | null = null,
): Promise<ServerRetirement[] | undefined> {
  try {
    return await serverRetirementsFor(conn, scope, projectId);
  } catch (err) {
    conn.warnings.push({
      code: 'W_NEXUS_RETIREMENTS_UNAVAILABLE',
      message: `the replica listing could not be read (${err instanceof Error ? err.message : String(err)}); no replica retire is confirmed this round`,
    });
    return [];
  }
}

/**
 * Bring back rows that damage took from this store, from the stream's merged
 * state (T16720): the repair names them and sends nothing, but a row that came
 * with a snapshot is in no journal here. What stays missing is named; a failure
 * never fails the pull.
 */
async function bringBackMissing(
  session: StreamSession,
  db: DatabaseSync,
  replica: string,
): Promise<void> {
  const { conn, t } = session;
  const scope = tableScopeOf(t);
  // Building the merged state costs a download: only for rows it can give back.
  const tables = missingRows(db, scope).flatMap((l) => (l.fetchable ? [l.table] : []));
  let cause = '';
  if (tables.length > 0) {
    try {
      const { restoreMissingRows } = await import('../store/sync/apply/restore-missing.js');
      const back = await withMergedScratch(session, (scratch) =>
        restoreMissingRows(db, {
          scope,
          replica,
          nowIso: new Date().toISOString(),
          tables,
          merged: { db: scratch, secrets: t.scope === 'global' },
        }),
      );
      if (back.length > 0) {
        conn.warnings.push({
          code: 'W_SYNC_ROWS_RESTORED',
          message: `${back.reduce((n, b) => n + b.uids.length, 0)} row(s) this store had lost came back from the stream: ${back.map((b) => `${b.table} ${b.uids.length}`).join(', ')}`,
        });
      }
    } catch (err) {
      cause = `; they could not be fetched: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  // Clear the mark where nothing is left to repair, also where a reconcile brought the rows
  // back (T16784): other repairs stay a command of their own.
  const done = suspectTables(db).filter((table) => {
    const plan = planRepair(db, scope, table);
    return plan.inserts.length + plan.updates.length + plan.missing.length === 0;
  });
  if (done.length > 0) repairSuspectTables(db, { scope, tables: done });
  const left = missingRows(db, scope);
  if (left.length > 0) {
    conn.warnings.push({
      code: 'W_SYNC_ROWS_MISSING',
      message: `${left.map((l) => `${l.table} (${l.uids.join(', ')}): ${l.why}`).join('; ')}${cause}`,
    });
  }
}

async function pullWithSession(opened: StreamSession): Promise<PullStreamReport> {
  const session = await withCompletedRebind(opened);
  const { conn, key, t } = session;
  const replicaId = t.replicaId;
  if (!replicaId) {
    throw vaultError(
      'E_NEXUS_VAULT_NOT_LINKED',
      'this copy of the project is not attached from this device',
      'run `cleo project link`',
    );
  }
  const journal = journalFor(conn, t);
  const { openDualScopeDbAtPath, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
  const db = getDualScopeNativeDb(
    t.scope === 'global'
      ? await openDualScopeDbAtPath('global', t.dbPath)
      : await openDualScopeDbAtPath('project', t.dbPath),
  );
  // Own echoes are recognised by the bound replica: it must be the stream's (T13304).
  const bound = activeReplica(db, tableScopeOf(t))?.replicaId ?? null;
  if (bound !== replicaId) {
    throw otherReplicaError(t, bound, replicaId, 'nothing was pulled');
  }
  // With sync.pull off, pullStream refuses at once: no network round trip.
  if (!isSyncFlagOn(db, 'sync.pull')) {
    conn.warnings.push(...leftOutWarnings(leftOutRows(db, t.streamId)));
    return pullStream(db, {
      scope: tableScopeOf(t),
      stream: t.streamId,
      replica: replicaId,
      initialCursor: initialPullCursor(),
      pull: async () => ({ segments: [], cursor: initialPullCursor(), head: 0 }),
      verify: () => 0,
      seal: () => {},
    });
  }
  const head = await streamHead(conn, t.streamId);
  const checkpoints = head.headCheckpointId ? await listCheckpoints(conn, t.streamId) : [];
  // A store with no pull position starts after the checkpoint it last synced
  // (the genesis it cut, or the snapshot it restored), seeded from its signed
  // replica map.
  let initialCursor = readStreamCursor(db, t.streamId);
  if (initialCursor === null) {
    const { state: synced } = syncedState(conn, t, checkpoints, head.headCheckpointId);
    const from = checkpoints.find((c) => c.checkpointId === synced?.lastCheckpointId) ?? null;
    if (from === null) {
      throw vaultError(
        'E_NEXUS_SYNC_REFUSED',
        `this store has synced no checkpoint of ${t.streamId}, so it has no position to pull from`,
        'restore the stream (`cleo cloud restore`), or enable push (`cleo sync enable push`), first',
      );
    }
    // T13306: a vault snapshot from before the stream's journal genesis. What
    // the genesis device changed between that snapshot and its cut was folded
    // into the genesis checkpoint, never sent as segments: pulling across it
    // would silently diverge.
    const genesis = isJournalSnapshot(from)
      ? undefined
      : checkpoints.find((c) => isJournalSnapshot(c) && c.coversSeq >= from.coversSeq);
    if (genesis) {
      throw vaultError(
        'E_NEXUS_SYNC_REFUSED',
        `${t.streamId} started its change journal at checkpoint ${genesis.checkpointId}, after the vault snapshot ${from.checkpointId} this store last synced: the changes folded into that journal checkpoint never travel as segments, so pulling from here would silently diverge`,
        'nothing was pulled; restore the journal checkpoint first (`cleo cloud restore`), then join the stream with `cleo sync enable push` (T12999)',
      );
    }
    journal.verifyCheckpoint(from, key.signers);
    initialCursor = cursorFromCheckpoint(from);
  }
  // §2.5 phase A and §2.7 (T13467): the sealer's secrets, and the opened
  // staged secrets re-encrypted under this machine's key before the frame.
  const { prepareSecretOpens, prepareSecretSeals, secretValuesKey } = await import(
    './secret-seal.js'
  );
  const secretKey = secretValuesKey(key.masterKey);
  const secrets = await prepareSecretSeals(db, tableScopeOf(t), secretKey, {
    warn: (w) => {
      conn.warnings.push(w);
    },
  });
  // Seen-txn rows below each origin's staged floor are pruned after every
  // pull (T13318): an origin's transactions are first delivered in local_seq
  // order, so one at or below the floor with no seen row is refused loudly
  // (`below-floor`), never applied twice. No rebind path re-delivers a txn id
  // (T13520): an identical upload retry is a server duplicate, a reconcile sends
  // only what the merged state does not hold, under ids of the new replica
  // (T16418), and a retired replica's late segment carries ids never stored before.
  const serverRetirements = await confirmableRetirements(conn, t.scope, t.projectId);
  const report = await pullStream(db, {
    scope: tableScopeOf(t),
    stream: t.streamId,
    replica: replicaId,
    initialCursor,
    pruneSeen: true,
    pull: journalPuller(conn, journal, key),
    verify: txnVerifier(key, t.streamId),
    seal: () => {
      sealPending(db, { scope: tableScopeOf(t), replica: replicaId, secrets });
    },
    openSecrets: () => prepareSecretOpens(db, tableScopeOf(t), t.streamId, secretKey),
    // T13366: a retire counts only once the server confirms it.
    ...(serverRetirements !== undefined ? { serverRetirements } : {}),
    // T15192: a bounded apply; the rest stays staged for the next sync.
    apply: { budgetMs: CLOUD_SYNC_APPLY_BUDGET_MS },
  });
  if (report.refused === null) await bringBackMissing(session, db, replicaId);
  conn.warnings.push(...leftOutWarnings(leftOutRows(db, t.streamId)));
  // T13721: the bodies of doc rows this pull brought, from the stream's blobs.
  if (t.scope === 'project' && report.refused === null) {
    const { pullDocBytes } = await import('./doc-bytes.js');
    await pullDocBytes(db, journal, {
      stream: t.streamId,
      cleoDir: path.dirname(t.dbPath),
      warn: (w) => {
        conn.warnings.push(w);
      },
    });
  }
  return report;
}

/** A `cleo cloud sync` stream result with nothing done yet. */
const syncStreamResult = (
  scope: CloudVaultScope,
  fields: Partial<CloudSyncStreamResult>,
): CloudSyncStreamResult => ({
  scope,
  streamId: null,
  status: 'synced',
  refused: null,
  skipped: [],
  sealed: 0,
  built: 0,
  sent: 0,
  duplicates: 0,
  received: 0,
  staged: 0,
  redelivered: 0,
  applied: 0,
  proven: 0,
  rebased: 0,
  held: 0,
  conflicts: 0,
  after: null,
  head: null,
  ...fields,
});

/**
 * What a stream that synced still leaves to do here (T16336): `synced` says the
 * transfer reached the head, not that every received change is in the store.
 *
 * @param streams - The stream results of one sync.
 * @returns One warning per stream with held changes or open conflicts.
 */
export function unsettledWarnings(streams: readonly CloudSyncStreamResult[]): CloudWarning[] {
  return streams.flatMap((st) => {
    const open = st.openConflicts ?? 0;
    if (st.status !== 'synced' || (st.held === 0 && open === 0)) return [];
    const scope = st.scope === 'global' ? ' --scope global' : '';
    return {
      code: 'W_NEXUS_SYNC_UNSETTLED',
      message: `${st.streamId ?? st.scope} is not settled: ${st.held} received transaction(s) not applied, ${open} open conflict(s) in this store; see \`cleo cloud status\` and \`cleo cloud conflicts${scope}\``,
    };
  });
}

/** Codes meaning this machine has no store on the stream of a scope. */
const NOT_ATTACHED_CODES: ReadonlySet<string> = new Set([
  'E_NEXUS_VAULT_NOT_LINKED',
  'E_NEXUS_NOT_A_PROJECT',
]);

/** Push refusals that mean "nothing to do here", not a failure (LOW-3 on #1962). */
const PUSH_SKIPS: ReadonlySet<PushRefusal> = new Set(['push-off', 'no-genesis', 'genesis-pending']);

/** How one stream's push and pull legs ended, classified by refusal kind (T13315). */
export interface SyncLegOutcome {
  /** Refusals that mean "nothing to do here": a flag off, or push before this store's genesis. */
  readonly skipped: string[];
  /** Every other refusal. */
  readonly refused: string[];
  /** Both flags off: the stream is disabled. */
  readonly disabled: boolean;
  /** The pull leg was skipped, so its position says nothing. */
  readonly pullSkipped: boolean;
}

/**
 * Classify a stream's push and pull results (T13315). Classification uses
 * each report's typed `refusedKind`, never its message, so rewording a
 * refusal never turns a skip into a refusal.
 *
 * @param push - The push leg's `refused` and `refusedKind`.
 * @param pull - The pull leg's `refused` and `refusedKind`.
 * @returns Skipped and refused messages, and whether the stream is disabled.
 */
export function classifySyncLegs(
  push: Pick<PushStreamReport, 'refused' | 'refusedKind'>,
  pull: Pick<PullStreamReport, 'refused' | 'refusedKind'>,
): SyncLegOutcome {
  const pushSkipped = push.refusedKind !== null && PUSH_SKIPS.has(push.refusedKind);
  const pullSkipped = pull.refusedKind === 'pull-off';
  const skipped: string[] = [];
  const refused: string[] = [];
  for (const [msg, skip] of [
    [push.refused, pushSkipped],
    [pull.refused, pullSkipped],
  ] as const) {
    if (msg === null) continue;
    (skip ? skipped : refused).push(msg);
  }
  return {
    skipped,
    refused,
    disabled: push.refusedKind === 'push-off' && pullSkipped,
    pullSkipped,
  };
}

/** The code and message of a failure, for a stream result. */
function failureText(err: unknown): string {
  if (err instanceof NexusAccountError || err instanceof NexusError)
    return `${err.code}: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** A failure as a stream result, with what to do about it when it says so (T16797). */
function failed(err: unknown): Pick<CloudSyncStreamResult, 'status' | 'refused' | 'fix'> {
  const fix = err instanceof NexusAccountError ? err.fix : undefined;
  return { status: 'failed', refused: failureText(err), ...(fix !== undefined ? { fix } : {}) };
}

/**
 * Seal, push, pull and apply one scope's stream (T12996). The run's one
 * connection and account key serve both legs. A failure is reported on this stream
 * (`failed`), never thrown, so the next stream still syncs.
 */
async function syncOneStream(
  shared: { readonly conn: NexusVaultConnection; readonly key: NexusAccountKey },
  opts: NexusVaultCommandOptions & { allowUnreleased?: boolean },
  scope: CloudVaultScope,
  mode: 'sync' | 'checkpoint' = 'sync',
): Promise<CloudSyncStreamResult> {
  let session: StreamSession;
  try {
    session = {
      ...shared,
      t: await resolveTarget(shared.conn, shared.key.masterKey, { ...opts, scope }, 'push'),
    };
  } catch (err) {
    if (err instanceof NexusAccountError && NOT_ATTACHED_CODES.has(err.code)) {
      return syncStreamResult(scope, { status: 'not-attached', refused: err.message });
    }
    return syncStreamResult(scope, { status: 'failed', refused: failureText(err) });
  }
  const streamId = session.t.streamId;
  if (!session.t.replicaId) {
    return syncStreamResult(scope, {
      streamId,
      status: 'not-attached',
      refused: 'this copy of the project is not attached from this device',
    });
  }
  let push: PushStreamReport;
  try {
    // Here, not in the push alone: the pull must know the store by its new id, too (T16793).
    session = await withCompletedRebind(session);
    push = await pushWithSession(session, opts);
  } catch (err) {
    // What blocks the push is the reason the changes wait; the push error stays the result.
    await warnUndoBudget(shared.conn, session.t, failureText(err)).catch(() => undefined);
    return syncStreamResult(scope, { streamId, ...failed(err) });
  }
  let pull: PullStreamReport;
  try {
    pull = await pullWithSession(session);
  } catch (err) {
    return syncStreamResult(scope, {
      streamId,
      ...failed(err),
      sealed: push.sealed,
      built: push.built,
      sent: push.pushed,
      duplicates: push.duplicates,
    });
  }
  const legs = classifySyncLegs(push, pull);
  const { skipped, refused } = legs;
  const apply = pull.apply;
  // The checkpoint covers the pull cursor. Deferred transactions would be missing from it.
  if (mode === 'checkpoint' && apply?.deferred) {
    refused.push(`${apply.deferred} staged transactions still await apply`);
  }
  if (apply?.undoBudget?.state !== 'ok') {
    await warnUndoBudget(shared.conn, session.t, refused.length > 0 ? refused.join('; ') : null);
  }
  const result = syncStreamResult(scope, {
    streamId,
    status: legs.disabled
      ? 'disabled'
      : refused.length > 0
        ? 'refused'
        : push.clockAhead
          ? 'paused'
          : 'synced',
    refused: refused.length > 0 ? refused.join('; ') : null,
    ...(push.refusedKind === 'held' && refused.length === 1
      ? { refusedKind: 'held' as const }
      : {}),
    skipped,
    sealed: push.sealed,
    built: push.built,
    sent: push.pushed,
    duplicates: push.duplicates,
    received: pull.segments,
    staged: pull.staged,
    redelivered: pull.redelivered,
    applied: apply?.applied ?? 0,
    proven: apply?.proven ?? 0,
    rebased: apply?.rebased ?? 0,
    held:
      (apply?.pending ?? 0) +
      (apply?.heldSkew ?? 0) +
      (apply?.refusedSchema ?? 0) +
      (apply?.deferred ?? 0),
    conflicts: apply?.conflict ?? 0,
    openConflicts: await openConflictsOf(session.t),
    after: legs.pullSkipped ? null : pull.after,
    head: legs.pullSkipped ? null : pull.head,
    ...(apply?.numbers ? { numbers: apply.numbers } : {}),
  });
  const replica = session.t.replicaId;
  if (scope === 'project' && mode === 'sync' && replica) {
    // A local receipt failure cannot invalidate a committed transfer.
    await import('./project-sync-receipt.js')
      .then(({ recordProjectSync }) =>
        recordProjectSync(result, shared.conn.apiUrl, session.t.dbPath, replica),
      )
      .catch(() => undefined);
  }
  return result;
}

/**
 * Warn while the undo this store keeps fills its budget (§3.5 Rule 2, D5;
 * T16418): what waits, why (this sync's refusal first) and what to run.
 */
async function warnUndoBudget(
  conn: NexusVaultConnection,
  t: VaultTarget,
  refused: string | null,
): Promise<void> {
  const [{ openDualScopeDbAtPath, getDualScopeNativeDb }, { readStoreSyncStream }, undoText] =
    await Promise.all([
      import('../store/dual-scope-db.js'),
      import('./nexus-cloud-status.js'),
      import('../store/sync/undo-waiting.js'),
    ]);
  const db = getDualScopeNativeDb(
    t.scope === 'global'
      ? await openDualScopeDbAtPath('global', t.dbPath)
      : await openDualScopeDbAtPath('project', t.dbPath),
  );
  const { undo } = await readStoreSyncStream(db, t.scope, t.streamId, t.dbPath);
  const message = undoText.describeUndoBudget(
    refused !== null && undo.waiting
      ? {
          ...undo,
          waiting: { ...undo.waiting, reason: `this sync did not go through: ${refused}` },
        }
      : undo,
  );
  if (message !== null) {
    conn.warnings.push({ code: W_SYNC_UNDO_BUDGET, message: `${t.scope}: ${message}` });
  }
}

/** Open conflicts of the target's stream in this store. */
async function openConflictsOf(t: VaultTarget): Promise<number> {
  const { openDualScopeDbAtPath, getDualScopeNativeDb } = await import('../store/dual-scope-db.js');
  const { conflictCounts } = await import('../store/sync/conflicts.js');
  const db = getDualScopeNativeDb(
    t.scope === 'global'
      ? await openDualScopeDbAtPath('global', t.dbPath)
      : await openDualScopeDbAtPath('project', t.dbPath),
  );
  return hasTable(db, '_sync_conflict') ? conflictCounts(db, t.streamId).open : 0;
}

/** Transport codes of a host without a network: no route, or no name lookup. */
const OFFLINE_CODES = new Set(['ENETUNREACH', 'ENETDOWN', 'ENOTFOUND', 'EAI_AGAIN']);

async function cloudSyncImpl(
  opts: NexusVaultCommandOptions & { allowUnreleased?: boolean } = {},
): Promise<CloudSyncResult> {
  // HTTP maps all transport failures to the same account error. Only mark
  // offline when every preflight attempt was a GET that found no network route
  // or no address for the host, which is how a missing network usually shows.
  // A response, a possible write, or an ambiguous failure rules this out.
  const base = opts.fetch ?? globalThis.fetch;
  let offline: boolean | undefined;
  const fetch: FetchLike = async (input, init) => {
    try {
      const response = await base(input, init);
      offline = false;
      return response;
    } catch (err) {
      const cause = err instanceof TypeError ? err.cause : null;
      if (offline !== false)
        offline =
          init?.method === 'GET' &&
          cause instanceof Error &&
          !(cause instanceof AggregateError) &&
          'code' in cause &&
          OFFLINE_CODES.has(String(cause.code));
      throw err;
    }
  };
  const conn = await connectNexusVault({ ...opts, fetch });
  let key: NexusAccountKey;
  try {
    key = await unlockNexusAccountKey(conn);
  } catch (err) {
    if (offline && err instanceof NexusAccountError && err.code === 'E_NEXUS_UNREACHABLE')
      err.cause = OFFLINE_BEFORE_SYNC;
    throw err;
  }
  const scopes: CloudVaultScope[] = opts.scope ? [opts.scope] : ['project', 'global'];
  const streams: CloudSyncStreamResult[] = [];
  for (const scope of scopes) streams.push(await syncOneStream({ conn, key }, opts, scope));
  const worked = streams.filter((r) => r.status !== 'disabled' && r.status !== 'not-attached');
  if (worked.length === 0 && streams.some((r) => r.status === 'disabled')) {
    const advice: string[] = [];
    for (const { scope } of streams.filter((r) => r.status === 'disabled')) {
      const t = await resolveTarget(conn, key.masterKey, { ...opts, scope }, 'read');
      const off = await syncOff(t);
      if (off !== null) advice.push(`${scope}: ${off.advice}`);
    }
    throw vaultError(
      'E_SYNC_DISABLED',
      'no attached stream has sync.push or sync.pull on',
      advice.length > 0 ? advice.join(' ') : syncDisabledRemedy(),
    );
  }
  return {
    apiUrl: conn.apiUrl,
    streams,
    warnings: [...conn.warnings, ...unsettledWarnings(streams)],
  };
}

/** The keyed hash of an empty table (a table the parent lists that this store no longer has). */
function buildEmptyHash(t: VaultTarget, table: string): string {
  return emptyVaultTableHash(hashKeyOf(t.dataKey), table);
}

/** What a pull or restore is about to replace (T16797). */
export interface VaultReplacement {
  readonly scope: CloudVaultScope;
  /** The project root, or the CLEO home. */
  readonly target: string;
  readonly snapshot: CloudVaultSnapshot;
  /** Changes here that were never sent: only the safety backup keeps them. `null` when not readable. */
  readonly unsent: number | null;
  /**
   * Set when not the whole store is replaced but these of its files and databases: how many, and up
   * to ten by name.
   */
  readonly only?: { readonly count: number; readonly named: string };
}

/** Changes of this store that its stream does not have, or `null` when the store does not say. */
async function unsentChanges(t: VaultTarget): Promise<number | null> {
  try {
    const { openNativeDatabase } = await import('../store/sqlite-native.js');
    const { readStoreSyncStream } = await import('./nexus-cloud-status.js');
    const db = openNativeDatabase(t.dbPath, { readonly: true, enableWal: false });
    try {
      const { unsentOps } = await readStoreSyncStream(db, t.scope, t.streamId, t.dbPath);
      return unsentOps.known ? unsentOps.value : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Options of {@link restoreNexusVault}. */
export interface NexusVaultRestoreOptions extends NexusVaultCommandOptions {
  /** `pull`: bring this store to the head; `restore`: any snapshot (`checkpointId`), or a project onto a new machine. */
  mode: 'pull' | 'restore';
  /** A specific snapshot (restore only). */
  checkpointId?: string;
  /** Overwrite local changes (a safety backup is taken first). */
  force?: boolean;
  /** Restore a project this machine does not have: its server id. */
  projectId?: string;
  /** Where to place a project restored onto this machine (default: the current directory). */
  into?: string;
  /** Asks whether to accept history written by a signed-out device; without it such a restore is refused (T16325). */
  confirmSignedOut?: ConfirmSignedOutHistory;
  /** Hears how many streams are checked before that question. */
  onSignedOutCheck?: (streams: number) => void;
  /** Hears what the snapshot replaces, once the store is ours and before anything in it changes (T16797). */
  onReplace?: (what: VaultReplacement) => void;
  /** Has a process of ours that holds the store let go of it (the warm daemon); asked only when one does. */
  releaseStore?: () => Promise<void>;
  /** Called after a project restore to attach this store (defaults to `linkProjectToNexus`). */
  relink?: (projectRoot: string) => Promise<string[]>;
}

/** Warnings for what {@link carryMachineState} could not keep. */
function carryWarnings(kept: CarriedMachineState): CloudWarning[] {
  const out: CloudWarning[] = [];
  if (kept.skipped.length > 0) {
    out.push({
      code: 'W_NEXUS_VAULT_LOCAL_TABLES',
      message: `machine-local values taken from the snapshot (the table is shaped differently here or has no primary key): ${kept.skipped.join(', ')}`,
    });
  }
  for (const l of kept.lost) {
    out.push({
      code: 'W_NEXUS_VAULT_CREDENTIALS_LOST',
      message: `${l.rows} row(s) of ${l.table} held credentials on this machine that the snapshot no longer has a place for: ${l.remedy}`,
    });
  }
  return out;
}

/**
 * Refuse to replace a store another process has open (T12973): a live writer
 * lease means a write is in flight, and any other open connection (an idle
 * session, the sentient daemon) would keep writing to the replaced file
 * afterwards. Every database the restore replaces is checked: the primary
 * store and the section's others (blobs manifest, attachments index, a legacy
 * `brain.db`, T13007). This process's own handles are closed first. Residual:
 * a process that opens a store between this check and the placement (a few
 * milliseconds, under the first-open lock that a store's first open also takes).
 */
async function assertStoreQuiescent(
  t: VaultTarget,
  releaseStore?: () => Promise<void>,
): Promise<void> {
  const { closeAllDatabases } = await import('../store/sqlite.js');
  await closeAllDatabases();
  const { _resetDualScopeDbCache } = await import('../store/dual-scope-db.js');
  _resetDualScopeDbCache();
  const held = foreignWriterLeases(t.dbPath);
  if (held.length > 0) {
    throw vaultError(
      'E_NEXUS_VAULT_STORE_BUSY',
      `another CLEO process is writing to ${t.dbPath} (${held.map((h) => `${h.lane} lane, pid ${h.holderPid}`).join('; ')}); restoring now would lose its writes`,
      'wait for it to finish (or stop it), then run the command again',
    );
  }
  const { sectionRoot, scan, primaryRel } = sectionScan(t);
  const databases = [
    t.dbPath,
    ...scan.sqlite.filter((rel) => rel !== primaryRel).map((rel) => path.join(sectionRoot, rel)),
  ];
  let open = databases.filter((db) => storeOpenElsewhere(db));
  if (open.length > 0 && releaseStore !== undefined) {
    await releaseStore();
    open = databases.filter((db) => storeOpenElsewhere(db));
  }
  if (open.length > 0) {
    throw vaultError(
      'E_NEXUS_VAULT_STORE_BUSY',
      `another process has ${open.join(', ')} open (a CLEO session, daemon or tool); it would keep writing to the replaced store`,
      'close it (end the session, stop the daemon with `cleo daemon stop`), then run the command again',
    );
  }
}

/**
 * Take a store over for a restore (T16797): from here to the returned release every open elsewhere waits
 * or refuses (T13258), so nothing is written after the safety backup read the store.
 *
 * @param t - The store.
 * @param releaseStore - Has a process of ours that holds it let go.
 * @returns The hold; `release` lets the store go again.
 */
async function holdStore(
  t: VaultTarget,
  releaseStore: (() => Promise<void>) | undefined,
): Promise<RestoreMarkerHold> {
  const marker = holdRestoreMarker(t.dbPath, 'vault');
  try {
    await assertStoreQuiescent(t, releaseStore);
    return marker;
  } catch (err) {
    marker.release();
    throw err;
  }
}

/** Safety bundles kept per store under `backups/vault`; older ones are removed (T13007). */
export const NEXUS_VAULT_SAFETY_BUNDLES_KEPT = 10;

/** A safety bundle's file name: its kind, then its timestamp. */
const SAFETY_BUNDLE = /^pre-(restore|merge)-(.+)\.cleobundle\.tar\.gz$/;

/**
 * Export the store as it is now to a safety bundle under `backups/vault`,
 * keeping the newest {@link NEXUS_VAULT_SAFETY_BUNDLES_KEPT}.
 *
 * @returns The bundle's path.
 */
async function exportSafetyBundle(
  t: VaultTarget,
  kind: 'pre-restore' | 'pre-merge',
  label: string,
): Promise<string> {
  const dir =
    t.scope === 'global'
      ? path.join(t.storeRoot, 'backups', 'vault')
      : path.join(t.storeRoot, '.cleo', 'backups', 'vault');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(
    dir,
    `${kind}-${new Date().toISOString().replace(/[:.]/g, '-')}.cleobundle.tar.gz`,
  );
  await exportPortableBundle({
    scope: t.scope === 'global' ? 'global' : 'project',
    ...(t.scope === 'project' ? { projectRoot: t.storeRoot } : {}),
    outputPath: out,
    label,
    // A local safety copy: it shares nothing (T13250).
    sharesIdentity: false,
  });
  rotateSafetyBundles(dir, kind);
  return out;
}

/**
 * Keep the newest {@link NEXUS_VAULT_SAFETY_BUNDLES_KEPT} safety bundles of `kind` in `dir`: each kind
 * rotates on its own, so repeated merges never evict the last pre-restore bundle.
 */
function rotateSafetyBundles(dir: string, kind: 'pre-restore' | 'pre-merge'): void {
  const bundles = fs
    .readdirSync(dir)
    .filter((name) => SAFETY_BUNDLE.test(name) && name.startsWith(`${kind}-`))
    // Oldest first by the timestamp.
    .sort((a, b) => a.replace(SAFETY_BUNDLE, '$2').localeCompare(b.replace(SAFETY_BUNDLE, '$2')));
  for (const name of bundles.slice(
    0,
    Math.max(0, bundles.length - NEXUS_VAULT_SAFETY_BUNDLES_KEPT),
  )) {
    fs.rmSync(path.join(dir, name), { force: true });
  }
}

/**
 * What a safety bundle holds of the store's section: each plain file's
 * SHA-256, and each database (`null`; a VACUUM copy never hashes like the
 * live file). Read from the bundle's own manifest.
 */
async function safetyInventory(
  bundlePath: string,
  t: VaultTarget,
): Promise<Map<string, string | null>> {
  const dir = tempDir('cleo-vault-safety-');
  try {
    await tarExtract({ file: bundlePath, cwd: dir, filter: (p) => p === 'manifest.json' });
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'),
    ) as PortableBundleManifest;
    const section = t.scope === 'global' ? manifest.global?.home : manifest.projects[0];
    const out = new Map<string, string | null>();
    for (const f of section?.files ?? []) out.set(f.relPath, f.sha256);
    for (const d of section?.databases ?? []) out.set(d.relPath, null);
    return out;
  } finally {
    releaseScratch(dir);
  }
}

/**
 * After a verified snapshot is placed, remove what this store holds inside
 * the vault's inventory scope that the snapshot does not list (T13004), so a
 * file or database another device deleted is deleted here too: inventory
 * files, and databases other than the primary store (with their sidecars).
 * Never removed (T13019, T13020): machine-local files
 * ({@link machineLocalFile}), secrets and excluded directories (outside the
 * scope); a path this checkout's git tracks (or any file, when git cannot
 * say); and anything the safety bundle does not hold as it is now (a file
 * created or edited after the safety export). Runs only after the safety
 * backup, under the store's first-open lock.
 *
 * @returns The removed paths, relative to the section root.
 */
async function pruneUnlisted(
  t: VaultTarget,
  listed: ReadonlySet<string>,
  git: GitTracking,
  safety: ReadonlyMap<string, string | null>,
): Promise<string[]> {
  const { sectionRoot, scan, primaryRel } = sectionScan(t);
  const removed: string[] = [];
  const remove = (rel: string, sidecars: boolean) => {
    const abs = path.join(sectionRoot, rel);
    fs.rmSync(abs, { force: true });
    if (sidecars) {
      for (const suffix of ['-wal', '-shm', '-journal'])
        fs.rmSync(`${abs}${suffix}`, { force: true });
    }
    // Leave no emptied directory behind (never the section root itself).
    for (
      let dir = path.dirname(abs);
      dir.startsWith(`${sectionRoot}${path.sep}`);
      dir = path.dirname(dir)
    ) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
    }
    removed.push(rel);
  };
  if (git.mode !== 'unknown') {
    for (const rel of scan.files) {
      if (inventoryExcluded(rel) || listed.has(rel) || git.tracked.has(rel)) continue;
      const held = safety.get(rel);
      if (held === undefined || held === null) continue;
      if ((await sha256File(path.join(sectionRoot, rel))) === held) remove(rel, false);
    }
  }
  for (const rel of scan.sqlite) {
    if (rel !== primaryRel && !listed.has(rel) && safety.has(rel)) remove(rel, true);
  }
  return removed;
}

/** The global `config.json` install keys of a file, to keep them across a restore (T13022). */
function readGlobalConfigLocalKeys(configPath: string): Map<string, string | null> {
  const out = new Map<string, string | null>();
  let doc: Record<string, Record<string, string | null> | null> | null = null;
  try {
    doc = JSON.parse(fs.readFileSync(configPath, 'utf8')) as typeof doc;
  } catch {
    doc = null;
  }
  for (const [section, key] of VAULT_GLOBAL_CONFIG_LOCAL_KEYS) {
    const value = doc?.[section]?.[key];
    out.set(`${section}.${key}`, typeof value === 'string' ? value : null);
  }
  return out;
}

/**
 * Put this machine's install keys back into the placed global `config.json`
 * (absent here: removed from the placed copy), so the snapshot's install id
 * never becomes this machine's (T13022). A placed file that is not JSON is
 * left as it is.
 */
function keepGlobalConfigLocalKeys(
  configPath: string,
  local: ReadonlyMap<string, string | null>,
): void {
  let doc: Record<string, Record<string, string> | string | number | boolean | null>;
  try {
    doc = JSON.parse(fs.readFileSync(configPath, 'utf8')) as typeof doc;
  } catch {
    return;
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return;
  let changed = false;
  for (const [section, key] of VAULT_GLOBAL_CONFIG_LOCAL_KEYS) {
    const want = local.get(`${section}.${key}`) ?? null;
    const inner = doc[section];
    const block =
      inner !== null && typeof inner === 'object' && !Array.isArray(inner) ? inner : null;
    const have = block?.[key];
    if (want === null) {
      if (block !== null && have !== undefined) {
        delete block[key];
        changed = true;
      }
    } else if (have !== want) {
      doc[section] = { ...(block ?? {}), [key]: want };
      changed = true;
    }
  }
  if (!changed) return;
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  fs.renameSync(tmp, configPath);
}

/** `cleo cloud pull` and `cleo cloud restore`. */
/**
 * `cleo cloud pull` on a store that writes its stream's change journal
 * (T12999): its journal tables are already on the stream (the journal carries
 * them both ways), so only what snapshots alone carry is pulled: the head's
 * plain files and other databases (the snapshot-authoritative entries).
 * `cleo.db` is never touched. Refused when this store's own files or databases
 * changed since its last sync and the head changed them, too, unless the change
 * already equals the head's copy (a doc body the journal delivered, T13813). What
 * only this store edited stays as it is, and what is only gone here is brought
 * back (T16798). A store that never synced keeps the files it has (T13020). The
 * head is then recorded as synced, so a journal push follows it.
 */
async function pullVaultOnlyEntries(a: {
  readonly conn: NexusVaultConnection;
  readonly key: NexusAccountKey;
  readonly t: VaultTarget;
  readonly journal: Journal;
  readonly target: Checkpoint;
  readonly last: Checkpoint | undefined;
  readonly git: GitTracking;
  readonly synced: VaultStreamState | null;
  readonly warnings: CloudWarning[];
  readonly names: Map<string, string>;
  readonly releaseStore?: () => Promise<void>;
  readonly onReplace?: (what: VaultReplacement) => void;
}): Promise<CloudRestoreResult> {
  const { conn, key, t, journal, target, last, git, synced, warnings } = a;
  // The head's database is the one of this store's last sync: an edit here is the newer one.
  const headKeeps = (k: string) =>
    last?.manifest.tables[k]?.hash === target.manifest.tables[k]?.hash;
  const read = await localManifest(t, git, untrackedComparison(t, git, synced), last?.manifest);
  // Local changes since the last sync, judged against the head once its files are read (T13813).
  const fileChanges =
    read !== null && last !== undefined ? fileChangesSinceSync(read.files, t, git, synced) : null;
  const changedKeys =
    read !== null && last !== undefined
      ? compareWithSynced(read.manifest, last.manifest, git, fileChanges)
          .filter((d) => isSnapshotAuthoritativeKey(d.table) && !d.match)
          .map((d) => d.table)
          // A database already holding the head's copy is no change to keep.
          .filter(
            (k) =>
              k === VAULT_FILES_KEY ||
              // Gone here is no edit to protect: the pull brings it back (T16798).
              (read.manifest.tables[k] !== undefined &&
                !headKeeps(k) &&
                read.manifest.tables[k]?.hash !== target.manifest.tables[k]?.hash),
          )
      : [];
  const work = tempDir('cleo-vault-pull-');
  let marker: RestoreMarkerHold | null = null;
  try {
    const bundlePath = path.join(work, 'snapshot.cleobundle.tar.gz');
    const restored = await journal.restoreCheckpointTo(
      target.checkpointId,
      key.signers,
      bundlePath,
    );
    const staging = path.join(work, 'staging');
    fs.mkdirSync(staging);
    const { extractDir, manifest } = await extractPortableBundle(bundlePath, staging);
    const staged = await snapshotManifest(extractDir, manifest, t, restored.checkpoint.manifest);
    const diff = compareVaultManifests(staged.vault, restored.checkpoint.manifest).filter(
      (d) => !d.match,
    );
    if (diff.length > 0) {
      throw vaultError(
        'E_NEXUS_VAULT_VERIFY_FAILED',
        `snapshot ${target.checkpointId} does not match its manifest (${diff.map((d) => d.table).join(', ')}); nothing was pulled`,
      );
    }
    // A changed file the head holds byte for byte (a doc body the journal delivered) is no change to keep,
    // nor is a path the head lacks: the pull never touches it, and it travels in the next snapshot. A file
    // that is only gone here is brought back (T16798).
    // Wrong bytes under the name of their content are no edit either, where the snapshot has the right ones.
    const damaged = new Set(
      [...staged.files.keys()].filter((p) => {
        const sha = blobAddress(p);
        const here = read?.files.get(p);
        return sha !== null && staged.files.get(p) === sha && here !== undefined && here !== sha;
      }),
    );
    const edited = (fileChanges ?? []).filter(
      (p) =>
        staged.files.has(p) &&
        read?.files.has(p) &&
        read.files.get(p) !== staged.files.get(p) &&
        !damaged.has(p),
    );
    // Edited here, and in the head as it was: the edit is the newer one, and stays.
    const onlyHere = new Set(
      edited.filter(
        (p) => staged.files.get(p)?.slice(0, SYNC_FILE_DIGEST_LENGTH) === synced?.files?.[p],
      ),
    );
    const ownFiles = edited.filter((p) => !onlyHere.has(p));
    const changed = changedKeys.flatMap((k) =>
      k !== VAULT_FILES_KEY
        ? [k]
        : fileChanges === null
          ? [k]
          : ownFiles.length > 0
            ? [`${k}: ${ownFiles.slice(0, 5).join(', ')}${ownFiles.length > 5 ? ', …' : ''}`]
            : [],
    );
    if (changed.length > 0) {
      throw vaultError(
        'E_NEXUS_VAULT_LOCAL_CHANGES',
        `this store's files or databases changed since its last cloud sync (${changed.slice(0, 8).join(', ')}); pulling the snapshot's would overwrite them`,
        'run `cleo cloud push --force` to keep them (a labelled fork), or `cleo cloud pull --force` to take the cloud copy (a safety backup is taken first)',
      );
    }
    const original = t.scope === 'global' ? manifest.global?.home : manifest.projects[0];
    if (!original)
      throw vaultError('E_NEXUS_VAULT_VERIFY_FAILED', 'Missing verified snapshot section');
    const { sectionRoot, primaryRel } = sectionScan(t);
    const { section } = preparePortablePlacement(original, sectionRoot, t.scope === 'global');
    marker = await holdStore(t, a.releaseStore);
    const globalConfig = t.scope === 'global' ? path.join(t.storeRoot, 'config.json') : null;
    const ownConfigKeys =
      globalConfig !== null && fs.existsSync(globalConfig)
        ? readGlobalConfigLocalKeys(globalConfig)
        : new Map<string, string | null>();
    const { readRemovedFiles } = await import('../store/blob-keep.js');
    const { missingFromSnapshot, namedByFolder } = await import('../store/snapshot-files.js');
    const removed = readRemovedFiles(sectionRoot);
    const isHere = (rel: string) => fs.existsSync(path.join(sectionRoot, rel));
    const known = snapshotsOwn(t, git, synced, Object.keys(synced?.files ?? {}));
    // Files this store lost and the snapshot does not have either: only the list still knows them (T16798).
    const lost = missingFromSnapshot({
      known: known.filter((p) => !staged.files.has(p)),
      now: new Set([...(read?.files.keys() ?? []), ...known.filter(isHere)]),
      documentOf: () => null,
      removed,
    }).other;
    const broughtBack = known.filter((p) => staged.files.has(p) && !isHere(p) && !removed.has(p));
    // Never-synced local copies stay (T13020); machine-local and git-tracked paths are never placed (T13005, T13019).
    const placeable = (rel: string, gitTracked: boolean): boolean =>
      machineLocalFile(rel) === null &&
      !staysHere(t, rel) &&
      git.mode !== 'unknown' &&
      !(git.mode !== 'none' && (gitTracked || git.tracked.has(rel))) &&
      // What a CLEO command removed here on purpose stays away (T16798).
      (isHere(rel)
        ? damaged.has(rel) || (last !== undefined && !onlyHere.has(rel))
        : !removed.has(rel));
    const files = (section?.files ?? []).filter((f) =>
      placeable(f.relPath, t.scope === 'project' && f.gitTracked === true),
    );
    // The journal carries cleo.db's tables: never replaced here.
    const databases = (section?.databases ?? []).filter(
      (d) =>
        d.relPath !== primaryRel &&
        placeable(d.relPath, false) &&
        !(isHere(d.relPath) && headKeeps(vaultDatabaseKey(d.relPath))),
    );
    // Said before the backup and the first write (T16797 AC4); equal content is no replacement.
    const replaced = [
      ...files.filter((f) => read?.files.get(f.relPath) !== staged.files.get(f.relPath)),
      ...databases.filter((d) => {
        const k = vaultDatabaseKey(d.relPath);
        return read?.manifest.tables[k]?.hash !== target.manifest.tables[k]?.hash;
      }),
    ]
      .map((x) => x.relPath)
      .filter(isHere)
      .sort();
    if (replaced.length > 0) {
      a.onReplace?.({
        scope: t.scope,
        target: t.storeRoot,
        snapshot: snapshotOf(restored.checkpoint, a.names),
        unsent: 0,
        only: { count: replaced.length, named: namedByFolder(replaced) },
      });
    }
    const safetyBackup = await exportSafetyBundle(t, 'pre-restore', 'cloud-vault-pre-restore');
    const repaired: string[] = [];
    for (const f of files) {
      const dst = path.join(sectionRoot, f.relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (damaged.has(f.relPath)) {
        // The digest in the name keeps every damaged copy.
        const copy = path.join(
          sectionRoot,
          `${DAMAGED_COPIES}/${f.relPath}.${read?.files.get(f.relPath)?.slice(0, 16)}`,
        );
        fs.mkdirSync(path.dirname(copy), { recursive: true });
        fs.copyFileSync(dst, copy);
        repaired.push(f.relPath);
      }
      replaceFile(dst, { copyFrom: path.join(extractDir, f.bundlePath) });
    }
    for (const d of databases) {
      const dst = path.join(sectionRoot, d.relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      replaceFile(dst, { copyFrom: path.join(extractDir, d.bundlePath) }, () => {
        for (const suffix of ['-wal', '-shm']) fs.rmSync(`${dst}${suffix}`, { force: true });
      });
    }
    if (globalConfig !== null && fs.existsSync(globalConfig)) {
      keepGlobalConfigLocalKeys(globalConfig, ownConfigKeys);
    }
    saveSynced(conn, t, restored.checkpoint, {
      gitTracked: snapshotGitTracked(manifest, t),
      files: syncFiles(staged.files),
      keepRefused: true,
      ...(lost.length > 0
        ? {
            missing: {
              ...synced?.missing,
              since: synced?.missing?.since ?? new Date().toISOString(),
              snapshot:
                synced?.missing?.snapshot ?? synced?.lastCheckpointId ?? target.checkpointId,
              files: [...new Set([...(synced?.missing?.files ?? []), ...lost])].sort(),
            },
          }
        : {}),
    });
    if (repaired.length > 0) {
      warnings.push({
        code: 'W_NEXUS_FILES_REPAIRED',
        message: `these document files had wrong bytes here and have the right ones from the snapshot again: ${namedByFolder(repaired)}. The damaged copies are kept in ${path.join(sectionRoot, DAMAGED_COPIES)}`,
      });
    }
    if (broughtBack.length > 0) {
      warnings.push({
        code: 'W_NEXUS_FILES_BROUGHT_BACK',
        message: `these files were gone from this store and are back from the snapshot: ${namedByFolder(broughtBack)}. If you deleted one on purpose, delete it again: the next \`cleo cloud push\` names it and says how to confirm`,
      });
    }
    return {
      apiUrl: conn.apiUrl,
      scope: t.scope,
      streamId: t.streamId,
      status: 'restored',
      snapshot: snapshotOf(restored.checkpoint, a.names),
      target: t.storeRoot,
      verified: true,
      tables: Object.keys(restored.checkpoint.manifest.tables).filter(
        (k) => !isVaultAnnotationKey(k),
      ).length,
      safetyBackup,
      replica: null,
      warnings: [...warnings, ...conn.state.drainWarnings()],
    };
  } finally {
    marker?.release();
    releaseScratch(work);
  }
}

/** @param seen - Receives the stream's head as the server gave it when the restore began. */
async function restoreNexusVaultImpl(
  opts: NexusVaultRestoreOptions,
  seen: { headSeq: number },
): Promise<CloudRestoreResult> {
  const conn = await connectNexusVault(opts);
  // Read-only: a restore never mints or escrows, and certifies only to accept a signed-out device's
  // history after a yes (T12974, T16325).
  let key = await unlockNexusAccountKey(conn, { readOnly: true, includePending: true });
  const warnings: CloudWarning[] = [...conn.warnings];
  let t: VaultTarget;
  if (opts.scope !== 'global' && opts.projectId) {
    // The target of a new-machine restore is where the user stands (it is not
    // a project yet), never an enclosing project root.
    const into = path.resolve(opts.into ?? opts.projectRoot ?? process.cwd()); // CWD-OK: restore target directory, not a project root lookup
    const dataKey = await nexusProjectDataKey(conn, key.masterKey, opts.projectId, false);
    if (dataKey === null) {
      throw vaultError(
        'E_NEXUS_VAULT_EMPTY',
        `the cloud holds no snapshot of project ${opts.projectId}`,
      );
    }
    t = {
      scope: 'project',
      streamId: projectStream(opts.projectId),
      storeRoot: into,
      dbPath: path.join(into, '.cleo', 'cleo.db'),
      projectId: opts.projectId,
      replicaId: null,
      dataKey,
    };
  } else {
    t = await resolveTarget(conn, key.masterKey, opts, 'read');
  }
  const journal = journalFor(conn, t);
  const head = await streamHead(conn, t.streamId);
  seen.headSeq = head.headSeq;
  const target = opts.checkpointId ?? head.headCheckpointId;
  if (!target) {
    throw vaultError(
      'E_NEXUS_VAULT_EMPTY',
      `the cloud holds no snapshot on ${t.streamId}`,
      'run `cleo cloud push` on a device that has the data',
    );
  }
  const cps = await listCheckpoints(conn, t.streamId);
  if (hasPendingKeys(key.signers)) {
    const wanted = cps.find((c) => c.checkpointId === target);
    // Only a restore of the newest snapshot goes on to the changes after it.
    const readsOn =
      opts.mode === 'restore' && target === head.headCheckpointId && isJournalSnapshot(wanted);
    if (
      wanted &&
      (await needsSignedOutHistory(journal, key.signers, wanted, readsOn ? head.headSeq : null))
    ) {
      await acceptSignedOutHistory(conn, key, {
        ...opts,
        confirm: opts.confirmSignedOut,
        onCheck: opts.onSignedOutCheck,
      });
    }
    // From here on only recorded trust counts: a pending key is never used to restore.
    key = await unlockNexusAccountKey(conn, { readOnly: true });
  }
  // Only a snapshot whose signature verifies says what this store holds (T13007).
  const trusted = trustedCheckpoints(journal, cps, key.signers, null);
  const { state: synced, adopted } = syncedState(conn, t, trusted, head.headCheckpointId);
  if (adopted) {
    saveSynced(conn, t, adopted, {
      gitTracked: syncedMarks(t, synced),
      ...(synced?.files !== undefined ? { files: synced.files } : {}),
      missing: synced?.missing ?? null,
    });
  }
  const names = await deviceNames(conn);
  if (
    opts.mode === 'pull' &&
    synced?.lastCheckpointId === target &&
    opts.force !== true &&
    !(await lacksFiles(t, synced))
  ) {
    const cp = cps.find((c) => c.checkpointId === target) ?? null;
    const unread =
      target === head.headCheckpointId
        ? await journalUnread(
            t,
            head.headSeq,
            trusted.find((c) => c.checkpointId === target),
          )
        : 0;
    if (unread > 0) {
      // @sync-invariant none:local-only a read-only refusal: nothing is written
      throw vaultError(
        'E_NEXUS_VAULT_BEHIND',
        `${t.streamId}: the change journal holds ${unread} segment(s) past snapshot ${target}, and this store reads snapshots only, so it is not up to date`,
        (await syncOff(t))?.advice ?? JOURNAL_UNREAD_REMEDY,
      );
    }
    warnings.push(...conn.state.drainWarnings());
    return {
      apiUrl: conn.apiUrl,
      scope: t.scope,
      streamId: t.streamId,
      status: 'up-to-date',
      snapshot: cp ? snapshotOf(cp, names) : null,
      target: t.storeRoot,
      verified: false,
      tables: 0,
      safetyBackup: null,
      replica: null,
      warnings,
    };
  }
  // A snapshot hashed under another vault manifest format cannot be checked
  // against its manifest here; say so instead of reporting a mismatch (T13034).
  const targetCp = trusted.find((c) => c.checkpointId === target);
  const format = targetCp ? vaultManifestFormat(targetCp.manifest, hashKeyOf(t.dataKey)) : null;
  // Format 2 is format 3 with local rows counted: a restore checks it that way (T13808).
  if (format === 'unknown' || (format !== null && format < 2)) {
    throw vaultError(
      'E_NEXUS_VAULT_VERIFY_FAILED',
      format === 'unknown'
        ? `snapshot ${target} records a vault manifest format this CLEO does not recognise (this CLEO hashes format ${VAULT_MANIFEST_FORMAT_VERSION}; a different vault format wrote it, most likely a newer CLEO), so it cannot be verified here; nothing was restored`
        : `snapshot ${target} was hashed under vault manifest format ${format}, older than this CLEO's (${VAULT_MANIFEST_FORMAT_VERSION}), so it cannot be verified here; nothing was restored`,
      format === 'unknown'
        ? 'if a newer CLEO pushed it, upgrade CLEO on this machine, then run the command again (`cleo cloud vault` shows which device pushed it)'
        : 'push a new snapshot from a device that holds this data with a current CLEO, then run the command again',
    );
  }
  const git = gitTracking(t);
  if (git.mode === 'unknown') warnings.push(gitUnknownWarning(t));
  // Never overwrite unsynced local work without --force: tables, other
  // databases and files alike (T12969).
  const hasLocal = fs.existsSync(t.dbPath);
  const force = opts.force === true;
  const last = synced ? trusted.find((c) => c.checkpointId === synced.lastCheckpointId) : undefined;
  // A store that writes the journal pulls only what snapshots alone carry (T12999).
  if (
    opts.mode === 'pull' &&
    !force &&
    opts.checkpointId === undefined &&
    hasLocal &&
    targetCp !== undefined &&
    isJournalSnapshot(targetCp) &&
    (await readGenesisCut(t.dbPath, t.streamId)) !== undefined
  ) {
    return pullVaultOnlyEntries({
      conn,
      key,
      t,
      journal,
      target: targetCp,
      last,
      git,
      synced,
      warnings,
      names,
      ...(opts.releaseStore ? { releaseStore: opts.releaseStore } : {}),
      ...(opts.onReplace ? { onReplace: opts.onReplace } : {}),
    });
  }
  const local =
    hasLocal && !force
      ? await localManifest(t, git, untrackedComparison(t, git, synced), last?.manifest)
      : null;
  if (local !== null) {
    const own = last ? {} : await ownMachineRows(t);
    const hasRows = Object.entries(local.manifest.tables).some(
      ([name, x]) => x.rows - (own[name] ?? 0) > 0 && name !== VAULT_FILES_KEY,
    );
    const fileChanges = fileChangesSinceSync(local.files, t, git, synced);
    const rows = last ? changesToKeep(local.manifest, last.manifest, git, fileChanges) : [];
    if ((!last && hasRows) || rows.some((d) => !d.match)) {
      const changed = rows
        .filter((d) => !d.match)
        .map((d) =>
          d.table === VAULT_FILES_KEY && fileChanges !== null && fileChanges.length > 0
            ? `${d.table}: ${fileChanges.slice(0, 5).join(', ')}${fileChanges.length > 5 ? ', …' : ''}`
            : d.table,
        );
      throw vaultError(
        'E_NEXUS_VAULT_LOCAL_CHANGES',
        last
          ? `this store changed since its last cloud sync (${changed.slice(0, 8).join(', ')}); restoring would overwrite those changes`
          : 'this store holds data that was never synced with this cloud snapshot; restoring would replace it',
        isJournalSnapshot(targetCp)
          ? `to keep them: ${journalStreamRemedy()}; or pass --force to restore anyway (a safety backup is taken first)`
          : 'run `cleo cloud push` to keep them (as a fork with --force if another device pushed since), or pass --force to restore anyway (a safety backup is taken first)',
      );
    }
  }
  // Local files this store never synced (no synced snapshot to judge them by)
  // are kept as they are without --force: never overwritten, never removed (T13020).
  const keepUnsynced = hasLocal && !force && !last;
  const work = tempDir('cleo-vault-restore-');
  // T13258: the restore-in-progress marker, held from before the safety backup
  // until the placement is done; every store open refuses meanwhile.
  let marker: RestoreMarkerHold | null = null;
  try {
    const bundlePath = path.join(work, 'snapshot.cleobundle.tar.gz');
    const restored = await journal.restoreCheckpointTo(target, key.signers, bundlePath, {
      minCoversSeq: opts.checkpointId ? 0 : (synced?.lastCoversSeq ?? 0),
    });
    if (hasLocal) {
      marker = await holdStore(t, opts.releaseStore);
      opts.onReplace?.({
        scope: t.scope,
        target: t.storeRoot,
        snapshot: snapshotOf(restored.checkpoint, names),
        unsent: await unsentChanges(t),
      });
    }
    let safetyBackup: string | null = null;
    let safety: ReadonlyMap<string, string | null> = new Map();
    if (hasLocal) {
      safetyBackup = await exportSafetyBundle(t, 'pre-restore', 'cloud-vault-pre-restore');
      safety = await safetyInventory(safetyBackup, t);
    }
    let tables = 0;
    // Every path the snapshot lists in its section; the rest of the inventory is removed.
    const listed = new Set<string>();
    // Paths the pusher's git tracks: placed only into a directory that is not a checkout (T13019).
    const snapshotTracked = new Set<string>();
    // The snapshot's plain files, path to digest, recorded with the sync (T13038).
    const snapshotFiles = new Map<string, string>();
    // Never-synced local files kept in place of the snapshot's copies (T13020).
    const keptUnsynced: string[] = [];
    const placement = (rel: string): 'keep' | 'skip' | null => {
      const own = staysHere(t, rel) ? 'skip' : machineLocalFile(rel);
      if (own !== null) return own;
      if (git.mode !== 'none' && (snapshotTracked.has(rel) || git.tracked.has(rel))) return 'skip';
      return git.mode === 'unknown' || keepUnsynced ? 'keep' : null;
    };
    const globalConfig = t.scope === 'global' ? path.join(t.storeRoot, 'config.json') : null;
    const ownConfigKeys =
      globalConfig !== null && fs.existsSync(globalConfig)
        ? readGlobalConfigLocalKeys(globalConfig)
        : new Map<string, string | null>();
    if (t.scope === 'project') fs.mkdirSync(t.storeRoot, { recursive: true });
    const place = () =>
      importPortableBundle({
        bundlePath,
        ...(t.scope === 'project' ? { target: t.storeRoot } : {}),
        force: true,
        cwd: t.storeRoot,
        confirmOwnerStore: true,
        requireLossless: false,
        // This machine keeps its own link, worktree index, scratch, git-tracked
        // files and never-synced files (T13005, T13019, T13020).
        machineLocalFile: placement,
        onStaged: async (extractDir, manifest) => {
          // A project restored onto this machine never lands on another project (T12976).
          if (opts.projectId && !force) {
            const present = readDeclaredProjectIdentity(t.storeRoot);
            const incoming = manifest.projects[0]?.projectId ?? null;
            if (present && incoming !== null && present.projectId !== incoming) {
              throw vaultError(
                'E_NEXUS_VAULT_TARGET_OCCUPIED',
                `${t.storeRoot} already holds project ${present.projectId}, not ${incoming}`,
                'pass --into an empty directory, or --force to replace it (a safety backup is taken first)',
              );
            }
          }
          const staged = await snapshotManifest(
            extractDir,
            manifest,
            t,
            restored.checkpoint.manifest,
          );
          const diff = compareVaultManifests(staged.vault, restored.checkpoint.manifest).filter(
            (d) => !d.match,
          );
          if (diff.length > 0) {
            throw vaultError(
              'E_NEXUS_VAULT_VERIFY_FAILED',
              `snapshot ${target} does not match its manifest (${diff.map((d) => d.table).join(', ')}); nothing was restored`,
            );
          }
          tables = Object.keys(restored.checkpoint.manifest.tables).filter(
            (k) => !isVaultAnnotationKey(k),
          ).length;
          const section = t.scope === 'global' ? manifest.global?.home : manifest.projects[0];
          for (const e of [
            ...(section?.files ?? []),
            ...(section?.databases ?? []),
            ...(section?.symlinks ?? []),
          ]) {
            listed.add(e.relPath);
          }
          for (const p of snapshotGitTracked(manifest, t)) snapshotTracked.add(p);
          for (const [p, digest] of staged.files) snapshotFiles.set(p, digest);
          if (keepUnsynced && git.mode !== 'unknown') {
            const sectionRoot = sectionScan(t).sectionRoot;
            const snapshotRoot = manifest.projects[0]?.originalPath ?? null;
            for (const f of section?.files ?? []) {
              const here = path.join(sectionRoot, f.relPath);
              if (placement(f.relPath) !== 'keep' || machineLocalFile(f.relPath) !== null) continue;
              if (!fs.existsSync(here)) continue;
              const scope = tableScopeOf(t);
              const mine = await vaultFileDigest(here, f.relPath, {
                scope,
                root: t.scope === 'global' ? null : t.storeRoot,
              });
              const theirs = await vaultFileDigest(path.join(extractDir, f.bundlePath), f.relPath, {
                scope,
                root: t.scope === 'global' ? null : snapshotRoot,
                sha256: f.sha256,
              });
              if (mine !== theirs) keptUnsynced.push(f.relPath);
            }
          }
          // Checked again under the lock, with the marker held.
          fs.mkdirSync(path.dirname(t.dbPath), { recursive: true });
          marker ??= holdRestoreMarker(t.dbPath, 'vault');
          if (hasLocal) await assertStoreQuiescent(t);
          if (!marker.intact()) {
            throw vaultError(
              'E_NEXUS_VAULT_STORE_BUSY',
              `the restore held ${t.dbPath} so long that others may have written to it since the safety backup; nothing was replaced`,
              'run the command again while no other cleo works in this store',
            );
          }
          // Keep this machine's own state: local-only tables and columns,
          // credentials (T12966, T12967). A store new to this machine is
          // carried against none, so no machine state of the pusher's arrives
          // (T13007).
          warnings.push(
            ...carryWarnings(
              carryMachineState(staged.dbPath, hasLocal ? t.dbPath : null, tableScopeOf(t), {
                snapshotRoot:
                  t.scope === 'global' ? null : (manifest.projects[0]?.originalPath ?? null),
                // A journal checkpoint carries its rows' merge state (T13312).
                ...(isJournalSnapshot(targetCp)
                  ? { snapshotCarried: JOURNAL_SNAPSHOT_CARRIED }
                  : {}),
              }),
            ),
          );
          // Credential cells the snapshot carries sealed fill what this
          // machine does not hold, under its own key (T13530).
          if (t.scope === 'global') {
            const { openSnapshotCredentials, secretValuesKey } = await import('./secret-seal.js');
            await openSnapshotCredentials(staged.dbPath, secretValuesKey(key.masterKey), {
              cleoHome: t.storeRoot,
            });
          }
        },
      });
    let replica: CloudRestoreResult['replica'] = null;
    const placeAndPrune = async () => {
      // Which file the snapshot replaces: its replica is retired as a vault
      // restore only if it was bound to that file (T13109 review MED-1).
      const before = fs.existsSync(t.dbPath) ? fileIdentity(t.dbPath) : null;
      // T13258: the marker (written in onStaged) is held through the rebind,
      // so no open can bind the placed file first (T13262).
      try {
        await place();
        // The snapshot's install id never becomes this machine's (T13022).
        if (globalConfig !== null && fs.existsSync(globalConfig)) {
          keepGlobalConfigLocalKeys(globalConfig, ownConfigKeys);
        }
        // The placed file is a new store instance: its replica is retired and a
        // new one bound (§1.5; T13109).
        const placedReplica = await readActiveReplicaId(t.dbPath, t.scope).catch(() => null);
        try {
          const rebound = await rebindAfterVaultRestore(t.dbPath, t.scope, before);
          if (rebound) {
            replica = {
              retired: rebound.previousReplicaId,
              current: rebound.replicaId,
              reason: rebound.reason,
            };
          }
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          // The store's transaction may have committed before the registry write failed.
          const now = await readActiveReplicaId(t.dbPath, t.scope).catch(() => null);
          if (placedReplica !== null && now !== null && now !== placedReplica) {
            replica = { retired: placedReplica, current: now, reason: null };
            warnings.push({
              code: 'W_NEXUS_VAULT_REBIND',
              message: `this store's replica ${placedReplica} was retired and ${now} bound, but recording it in this device's replica registry failed (${why}), so it may not be a retire candidate`,
            });
          } else {
            warnings.push({
              code: 'W_NEXUS_VAULT_REBIND',
              message: `restored, but this store's replica was not rebound (${why}); ${t.scope === 'global' ? 'the next global push' : 'the next `cleo project link`'} rebinds it as a copied file`,
            });
          }
        }
      } finally {
        marker?.release();
        marker = null;
      }
      // Deletions propagate: what the snapshot no longer lists goes (T13004);
      // without a synced snapshot, only --force removes anything (T13020).
      if (!hasLocal || keepUnsynced) return;
      const removed = await pruneUnlisted(t, listed, git, safety);
      if (removed.length > 0) {
        warnings.push({
          code: 'W_NEXUS_VAULT_REMOVED',
          message: `removed ${removed.length} file(s) the snapshot no longer has (the safety backup ${safetyBackup} keeps a copy): ${removed.slice(0, 8).join(', ')}${removed.length > 8 ? ', …' : ''}`,
        });
      }
    };
    // Serialise with first-open migrations and auto-recovery of the same store.
    if (hasLocal) {
      await withLock(t.dbPath + FIRST_OPEN_LOCK_SUFFIX, placeAndPrune);
    } else {
      await placeAndPrune();
    }
    if (keptUnsynced.length > 0) {
      warnings.push({
        code: 'W_NEXUS_VAULT_KEPT_LOCAL',
        message: `kept ${keptUnsynced.length} local file(s) this store never synced with the cloud, in place of the snapshot's copies: ${keptUnsynced.slice(0, 8).join(', ')}${keptUnsynced.length > 8 ? ', …' : ''}; ${isJournalSnapshot(restored.checkpoint) ? `to keep them: ${journalStreamRemedy()}; or` : 'push to keep them, or'} pull with --force to take the snapshot's`,
      });
    }
    saveSynced(conn, t, restored.checkpoint, {
      gitTracked: [...snapshotTracked],
      files: syncFiles(snapshotFiles),
    });
    if (t.scope === 'project' && opts.relink) {
      for (const message of await opts.relink(t.storeRoot)) {
        warnings.push({ code: 'W_NEXUS_VAULT_RELINK', message });
      }
      // Later commands key this store by the stream its link names (T13007).
      const linked = readNexusProjectLink(t.storeRoot, conn.apiUrl);
      if (linked?.streamId && linked.streamId !== t.streamId) {
        saveSynced(conn, t, restored.checkpoint, {
          gitTracked: [...snapshotTracked],
          files: syncFiles(snapshotFiles),
          streamId: linked.streamId,
        });
      }
    }
    const unread =
      restored.checkpoint.checkpointId === head.headCheckpointId
        ? await journalUnread(t, head.headSeq, restored.checkpoint)
        : 0;
    if (unread > 0) {
      warnings.push({
        code: W_JOURNAL_UNREAD,
        message: `the change journal holds ${unread} segment(s) past snapshot ${restored.checkpoint.checkpointId}, which this store does not have: ${(await syncOff(t))?.advice ?? JOURNAL_UNREAD_REMEDY}`,
      });
    }
    warnings.push(...conn.state.drainWarnings());
    return {
      apiUrl: conn.apiUrl,
      scope: t.scope,
      streamId: t.streamId,
      status: 'restored',
      snapshot: snapshotOf(restored.checkpoint, names),
      target: t.storeRoot,
      verified: true,
      tables,
      safetyBackup,
      replica,
      warnings,
    };
  } finally {
    marker?.release();
    releaseScratch(work);
  }
}

/** `cleo cloud vault`: lineage, last push per device, pending changes, leases. */
async function nexusVaultStatusImpl(
  opts: NexusVaultCommandOptions = {},
): Promise<CloudVaultStatusResult> {
  const conn = await connectNexusVault(opts);
  const key = await unlockNexusAccountKey(conn, { readOnly: true });
  const t = await resolveTarget(conn, key.masterKey, opts, 'read');
  const warnings: CloudWarning[] = [...conn.warnings];
  const names = await deviceNames(conn);
  const head = await streamHead(conn, t.streamId);
  const cps = await listCheckpoints(conn, t.streamId);
  const lineage = cps.map((c) => snapshotOf(c, names));
  const byDevice = new Map<string, CloudVaultSnapshot>();
  for (const s of lineage) if (!byDevice.has(s.deviceId)) byDevice.set(s.deviceId, s);
  const trusted = trustedCheckpoints(journalFor(conn, t), cps, key.signers, warnings);
  const { state: synced } = syncedState(conn, t, trusted, head.headCheckpointId);
  const last = synced ? trusted.find((c) => c.checkpointId === synced.lastCheckpointId) : undefined;
  const git = gitTracking(t);
  if (git.mode === 'unknown') warnings.push(gitUnknownWarning(t));
  const local = await localManifest(t, git, untrackedComparison(t, git, synced), last?.manifest);
  const pendingChanges: CloudVaultTableDiff[] =
    local && last
      ? compareWithSynced(
          local.manifest,
          last.manifest,
          git,
          fileChangesSinceSync(local.files, t, git, synced),
        ).filter((d) => !d.match)
      : [];
  const lastFormat = formatWarning(t, last);
  if (lastFormat) warnings.push(lastFormat);
  // On a stream the change journal writes, these changes do not go out with a push (T13034).
  const headCp = trusted.find((c) => c.checkpointId === head.headCheckpointId);
  if (headCp && isJournalSnapshot(headCp) && pendingChanges.length > 0) {
    warnings.push({
      code: 'W_NEXUS_VAULT_JOURNAL_STREAM',
      message: `${pendingChanges.length} table(s) changed since the last sync, and the newest snapshot ${headCp.checkpointId} is checkpoint/v3 (the change journal writes this stream): ${(await syncOff(t))?.advice ?? journalStreamRemedy()}`,
    });
  }
  return {
    apiUrl: conn.apiUrl,
    scope: t.scope,
    streamId: t.streamId,
    headSeq: head.headSeq,
    head: lineage.find((s) => s.checkpointId === head.headCheckpointId) ?? null,
    lineage,
    lastPushByDevice: [...byDevice.values()].map((s) => ({
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      checkpointId: s.checkpointId,
      createdAt: s.createdAt,
    })),
    pendingChanges,
    lastSynced: synced?.lastCheckpointId ?? null,
    leases: await leasesOf(conn, t, names, warnings),
    warnings: [...warnings, ...conn.state.drainWarnings()],
  };
}

/**
 * The fork labels this store has not synced past: labelled snapshots
 * ({@link VAULT_FORK_KEY}) on the lineage from the head back to the
 * snapshot this store last synced, exclusive, by another device (T13007).
 * A store that never synced sees only the head's label.
 */
function unsyncedForks(
  trusted: readonly Checkpoint[],
  headCheckpointId: string | null,
  syncedCheckpointId: string | null,
  deviceId: string,
): Checkpoint[] {
  const byId = new Map(trusted.map((c) => [c.checkpointId, c]));
  const out: Checkpoint[] = [];
  let id = headCheckpointId;
  for (let walked = 0; id !== null && id !== syncedCheckpointId && walked < byId.size; walked++) {
    const cp = byId.get(id);
    if (!cp) break;
    if (isVaultForkManifest(cp.manifest) && cp.deviceId !== deviceId) out.push(cp);
    if (syncedCheckpointId === null) break;
    id = cp.parentCheckpointId;
  }
  return out;
}

/**
 * What the client refused in bytes the server sent (T13291): every client-side
 * refusal carries `details.reason`. A network or HTTP failure is no finding
 * about the cloud copy, so it returns `null` and the caller rethrows it.
 */
function refusalOf(err: unknown): string | null {
  return err instanceof NexusError && typeof err.details?.['reason'] === 'string'
    ? err.serverMessage
    : null;
}

/**
 * `cleo cloud verify --deep` (T13291): download the head snapshot and each
 * device's newest snapshot again, checking size, sha256 and decryption, then
 * re-hash, signature-check and decrypt every journal segment after the head.
 * The segments a snapshot covers are what its bundle captured, so the tail
 * after the head is what a pull would still replay.
 */
async function deepVerify(
  journal: Journal,
  signers: TrustedSigners,
  headCp: Checkpoint | null,
  snapshots: readonly Checkpoint[],
): Promise<CloudVerifyDeepCheck> {
  const picked = new Map<string, Checkpoint>();
  if (headCp) picked.set(headCp.checkpointId, headCp);
  for (const cp of snapshots) if (!picked.has(cp.checkpointId)) picked.set(cp.checkpointId, cp);
  const checked: CloudVerifyDeepCheck['snapshots'] = [];
  for (const cp of picked.values()) {
    let problem: string | null = null;
    try {
      await journal.restoreCheckpointTo(cp.checkpointId, signers, null);
    } catch (err) {
      // A snapshot the server listed whose checkpoint or bundle then answers
      // 404 is unreadable: a finding about the cloud copy, not a transport
      // failure (#1947 review LOW-1). Timeouts, 5xx and auth still throw.
      problem =
        err instanceof NexusError && (err.status === 404 || bundleMissing(err))
          ? 'blob missing'
          : refusalOf(err);
      if (problem === null) throw err;
    }
    checked.push({
      checkpointId: cp.checkpointId,
      deviceId: cp.deviceId,
      sizeBytes: cp.sizeBytes,
      ok: problem === null,
      problem,
    });
  }
  let cursor: PullCursor = headCp ? cursorFromCheckpoint(headCp) : initialPullCursor();
  const from = cursor.after;
  let count = 0;
  let problem: string | null = null;
  try {
    for (;;) {
      const page = await journal.pull(cursor, signers);
      count += page.segments.length;
      cursor = page.cursor;
      if (page.segments.length === 0 || cursor.after >= page.head) break;
    }
  } catch (err) {
    problem = refusalOf(err);
    if (problem === null) throw err;
  }
  return {
    snapshots: checked,
    segments: { from, checked: count, ok: problem === null, problem },
  };
}

/**
 * The cloud side of `cleo cloud verify` for a store that writes the stream's
 * change journal (T12999; journal spec §2.11): the rows the journal's tallies
 * leave past the head checkpoint (counts only: tallies carry no hashes),
 * whether the stream holds segments this store has not pulled, and whether
 * the store holds changes it has not pushed.
 */
async function journalVerifySide(
  journal: Journal,
  signers: TrustedSigners,
  t: VaultTarget,
  headCp: Checkpoint,
): Promise<{
  rows: Record<string, number>;
  cloudAdvanced: boolean;
  localChanged: boolean;
  /** Portable tables the journal does not carry yet (T13777): compared with the head, not the tallies. */
  authoritative: ReadonlySet<string>;
}> {
  const window = await readJournalWindow(journal, headCp, signers);
  const { openNativeDatabase } = await import('../store/sqlite-native.js');
  const db = openNativeDatabase(t.dbPath, { readonly: true, enableWal: false });
  try {
    const { rows } = journalTallies(db, t.streamId, headCp, window);
    const after = readStreamCursor(db, t.streamId)?.after ?? headCp.coversSeq;
    const unpushed = t.replicaId ? unpushedSegments(db, t.streamId, t.replicaId).length : 0;
    return {
      rows,
      cloudAdvanced: after < window.head,
      localChanged: unpushed > 0 || localBacklog(db).live > 0,
      authoritative: new Set(Object.keys(ROW_IDENTITY_EXEMPT[tableScopeOf(t)])),
    };
  } finally {
    db.close();
  }
}

/** `cleo cloud verify`: local integrity, local vs head per table, and every device's newest snapshot vs the head. */
async function verifyNexusVaultImpl(
  opts: NexusVaultCommandOptions & { deep?: boolean } = {},
): Promise<CloudVerifyResult> {
  const conn = await connectNexusVault(opts);
  const key = await unlockNexusAccountKey(conn, { readOnly: true });
  const t = await resolveTarget(conn, key.masterKey, opts, 'read');
  const warnings: CloudWarning[] = [...conn.warnings];
  const names = await deviceNames(conn);
  const journal = journalFor(conn, t);
  const head = await streamHead(conn, t.streamId);
  const cps = await listCheckpoints(conn, t.streamId);
  // A snapshot whose signature does not verify is reported and decides nothing (T13007).
  const trusted = trustedCheckpoints(journal, cps, key.signers, warnings);
  const headCp = trusted.find((c) => c.checkpointId === head.headCheckpointId) ?? null;
  const headUntrusted = head.headCheckpointId !== null && headCp === null;
  const localIntegrity = fs.existsSync(t.dbPath) ? integrityCheck(t.dbPath) === 'ok' : false;
  const { state: synced } = syncedState(conn, t, trusted, head.headCheckpointId);
  const git = gitTracking(t);
  if (git.mode === 'unknown') warnings.push(gitUnknownWarning(t));
  const read = await localManifest(t, git, untrackedComparison(t, git, synced), headCp?.manifest);
  const local = read?.manifest ?? { schemaVersion: SYNC_SCHEMA_VERSION, tables: {} };
  // Files changed since the last sync, path by path (T13038).
  const fileChanges = read ? fileChangesSinceSync(read.files, t, git, synced) : null;
  const last = synced ? trusted.find((c) => c.checkpointId === synced.lastCheckpointId) : undefined;
  let tables = headCp
    ? compareWithSynced(
        local,
        headCp.manifest,
        git,
        headCp.checkpointId === last?.checkpointId ? fileChanges : null,
      )
    : [];
  // A store that writes the stream's change journal is compared with the
  // journal's tallies past the head, never the head's frozen counts (T12999).
  const journalSide =
    headCp &&
    isJournalSnapshot(headCp) &&
    (await readGenesisCut(t.dbPath, t.streamId)) !== undefined
      ? await journalVerifySide(journal, key.signers, t, headCp)
      : null;
  if (journalSide !== null) {
    tables = tables.map((r) => {
      if (isSnapshotAuthoritativeKey(r.table) || journalSide.authoritative.has(r.table)) return r;
      const cloudRows = journalSide.rows[r.table] ?? 0;
      return { ...r, cloudRows, match: (r.localRows ?? 0) === cloudRows };
    });
  }
  // On a journal head, tables only snapshots carry (files, other databases, the
  // row-identity-exempt tables) hold machine-local state: listed, never the verdict (T13867).
  const journalHead = isJournalSnapshot(headCp);
  const snapshotOnly = new Set(Object.keys(ROW_IDENTITY_EXEMPT[tableScopeOf(t)]));
  const decides = (r: CloudVaultTableDiff): boolean =>
    !journalHead || !(isSnapshotAuthoritativeKey(r.table) || snapshotOnly.has(r.table));
  const asideDiffer = tables.filter((r) => !r.match && !decides(r)).map((r) => r.table);
  if (asideDiffer.length > 0) {
    warnings.push({
      code: 'W_NEXUS_VAULT_SNAPSHOT_ONLY',
      message: `${asideDiffer.length} table(s) only snapshots carry differ from the newest snapshot (machine-local, or not checkpointed yet), so they do not decide the verdict: ${asideDiffer.slice(0, 8).join(', ')}`,
    });
  }
  const unread = await journalUnread(t, head.headSeq, headCp);
  let verdict: CloudVerifyResult['verdict'];
  if (headUntrusted) verdict = 'untrusted';
  else if (!headCp) verdict = 'empty';
  else if (unread > 0) verdict = 'behind';
  else if (journalSide?.localChanged && journalSide.cloudAdvanced) {
    // The journal compares row counts: one row added on each side counts equal (T16346).
    verdict = 'diverged';
  } else if (tables.filter(decides).every((x) => x.match)) verdict = 'match';
  else if (journalSide !== null) verdict = journalSide.cloudAdvanced ? 'behind' : 'ahead';
  else {
    const localChanged = last
      ? compareWithSynced(local, last.manifest, git, fileChanges).some(
          (d) => !d.match && decides(d),
        )
      : true;
    const cloudAdvanced = synced?.lastCheckpointId !== headCp.checkpointId;
    verdict = localChanged && cloudAdvanced ? 'diverged' : cloudAdvanced ? 'behind' : 'ahead';
  }
  // A refused snapshot differs from the newest one in what only snapshots carry, either way (T16797).
  const refused = snapshotRefusedWarning(
    conn.state.stream(conn.apiUrl, conn.userId, t.streamId, t.storeRoot),
  );
  if (refused !== null) {
    warnings.push(refused);
    if (verdict === 'match') verdict = 'diverged';
  }
  const newest = new Map<string, Checkpoint>();
  for (const cp of trusted) if (!newest.has(cp.deviceId)) newest.set(cp.deviceId, cp);
  const deep = opts.deep
    ? await deepVerify(journal, key.signers, headCp, [...newest.values()])
    : undefined;
  // The head's bundle or the tail after it failing the byte check decides the
  // verdict; another device's older snapshot failing it is reported (T13291).
  const deepFailure = deep
    ? (deep.snapshots.find((x) => x.checkpointId === headCp?.checkpointId && !x.ok)?.problem ??
      deep.segments.problem)
    : null;
  if (deepFailure !== null) verdict = 'untrusted';
  for (const x of deep?.snapshots ?? []) {
    if (!x.ok && x.checkpointId !== headCp?.checkpointId) {
      warnings.push({
        code: 'W_NEXUS_VAULT_BLOB_INTEGRITY',
        message: `snapshot ${x.checkpointId} by ${names.get(x.deviceId) ?? x.deviceId} failed the deep check: ${x.problem}`,
      });
    }
  }
  // Only a fork this machine has not synced past is news to it (T12976). The
  // label is on the checkpoint, so it outlives the lease (T13007); a forced
  // lease whose push has not landed yet is reported from the lease.
  const fork = unsyncedForks(
    trusted,
    headCp?.checkpointId ?? null,
    synced?.lastCheckpointId ?? null,
    conn.deviceId,
  )[0];
  const forkedLease = (await leasesOf(conn, t, names, warnings)).find(
    (l) =>
      l.forkedFromReplicaId !== null &&
      !l.mine &&
      (synced === null ||
        l.acquiredAt === null ||
        l.acquiredAt === undefined ||
        l.acquiredAt > synced.updatedAt),
  );
  if (fork) {
    const over = trusted.find((c) => c.checkpointId === fork.parentCheckpointId);
    warnings.push({
      code: 'W_NEXUS_VAULT_FORK',
      message: `snapshot ${fork.checkpointId} by ${names.get(fork.deviceId) ?? fork.deviceId} is a labelled fork: pushed with --force over snapshot ${fork.parentCheckpointId}${over ? ` (replica ${over.replicaId})` : ''}, which that device had not synced${forkedLease ? `; the write lease was taken by force from replica ${forkedLease.forkedFromReplicaId}` : ''}`,
    });
  } else if (forkedLease) {
    warnings.push({
      code: 'W_NEXUS_VAULT_FORK',
      message: `the write lease was taken by force from replica ${forkedLease.forkedFromReplicaId}: the newest snapshot is a labelled fork`,
    });
  }
  // A head hashed another way compares as changed everywhere; a head the change
  // journal writes takes no push (T13034).
  const headFormat = formatWarning(t, headCp);
  if (headFormat) warnings.push(headFormat);
  const off = await syncOff(t);
  const remedy =
    deepFailure !== null
      ? `the cloud copy failed the deep check (${deepFailure}): do not pull it; see which device pushed the newest snapshot with \`cleo cloud vault\` and \`cleo cloud activity\`, then push a fresh snapshot from a machine whose store passes \`cleo cloud verify\``
      : verdict === 'untrusted'
        ? `the newest snapshot ${head.headCheckpointId} is not signed by a device this account trusts: do not pull it; see which device pushed it with \`cleo cloud vault\` and \`cleo cloud activity\`, and revoke that device if you do not recognise it`
        : headCp && vaultManifestFormat(headCp.manifest, hashKeyOf(t.dataKey)) === 'unknown'
          ? `the newest snapshot records a vault manifest format this CLEO does not recognise (this CLEO hashes format ${VAULT_MANIFEST_FORMAT_VERSION}): if a newer CLEO pushed it, upgrade CLEO on this machine, then verify again`
          : off !== null && journalHead && ['behind', 'ahead', 'diverged'].includes(verdict)
            ? off.advice
            : refused !== null && ['ahead', 'diverged'].includes(verdict)
              ? refused.message
              : verdict === 'behind'
                ? unread > 0
                  ? `the change journal holds ${unread} segment(s) past the newest snapshot, which this store reads snapshots only and does not have: ${JOURNAL_UNREAD_REMEDY}`
                  : 'run `cleo cloud pull` to bring this machine to the newest snapshot'
                : verdict === 'ahead'
                  ? journalHead
                    ? `this machine changed since the newest snapshot, which is checkpoint/v3 (the change journal writes this stream): ${journalStreamRemedy()}`
                    : 'run `cleo cloud push` to back up the local changes'
                  : verdict === 'diverged'
                    ? journalHead
                      ? `both sides changed, and the newest snapshot is checkpoint/v3 (the change journal writes this stream): ${journalStreamRemedy()}; or \`cleo cloud pull --force\` to take the cloud (a safety backup is taken first)`
                      : 'both sides changed: run `cleo cloud push --force` to keep this machine (a labelled fork), or `cleo cloud pull --force` to take the cloud (a safety backup is taken first)'
                    : verdict === 'empty'
                      ? 'run `cleo cloud push` to make the first snapshot'
                      : !localIntegrity
                        ? 'the local store failed its integrity check: run `cleo doctor` and `cleo cloud restore`'
                        : null;
  return {
    apiUrl: conn.apiUrl,
    scope: t.scope,
    streamId: t.streamId,
    verdict,
    remedy,
    syncDisabled: off?.disabled ?? null,
    localIntegrity,
    head: headCp ? snapshotOf(headCp, names) : null,
    lastSynced: synced?.lastCheckpointId ?? null,
    tables,
    devices: [...newest.values()].map((cp) => ({
      deviceId: cp.deviceId,
      deviceName: names.get(cp.deviceId) ?? null,
      checkpointId: cp.checkpointId,
      createdAt: (cp as Checkpoint & { createdAt?: string }).createdAt ?? null,
      matchesHead: headCp ? sameVaultManifest(cp.manifest, headCp.manifest) : false,
    })),
    ...(deep ? { deep } : {}),
    warnings: [...warnings, ...conn.state.drainWarnings()],
  };
}

/** `cleo cloud lease release`: hand the write lease back so another device can push. */
async function releaseNexusVaultLeaseImpl(
  opts: NexusVaultCommandOptions = {},
): Promise<CloudLeaseReleaseResult> {
  const conn = await connectNexusVault(opts);
  const key = await unlockNexusAccountKey(conn, { readOnly: true });
  const t = await resolveTarget(conn, key.masterKey, opts, 'read');
  if (!t.replicaId) {
    throw vaultError(
      'E_NEXUS_VAULT_NOT_LINKED',
      'this copy is not attached from this device',
      'run `cleo project link`',
    );
  }
  let released = true;
  try {
    await conn.raw(
      'DELETE',
      `${streamPath(t.streamId)}/leases/${NEXUS_VAULT_LEASE_ROLE}?replicaId=${encodeURIComponent(t.replicaId)}`,
      z.looseObject({}),
    );
  } catch (err) {
    if (!(err instanceof NexusError && err.status === 404)) throw err;
    released = false;
  }
  return {
    apiUrl: conn.apiUrl,
    scope: t.scope,
    streamId: t.streamId,
    released,
    warnings: [...conn.warnings],
  };
}

/** Run a vault command; a raw API failure becomes a mapped {@link NexusAccountError}. */
async function mapped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const held = syncHeldRefusal(err);
    if (held !== null) throw heldError(syncHoldLine(held));
    throw err instanceof NexusError ? nexusApiErrorToAccountError(err) : err;
  }
}

/**
 * `cleo cloud push`: snapshot this store into the vault under the write lease.
 *
 * @param opts - Scope, `force` (take the lease, push over a newer head as a labelled fork),
 *   `hold` (keep the writer lease after the push instead of releasing it) and overrides.
 * @returns What was pushed.
 * @throws {NexusAccountError} `E_NEXUS_VAULT_LEASE_HELD`, `E_NEXUS_VAULT_BEHIND`, `E_NEXUS_VAULT_REFUSED`,
 *   `E_NEXUS_VAULT_STREAM_UPGRADED`, `E_NEXUS_VAULT_NOT_LINKED`, `E_NEXUS_VAULT_KEY_UNAVAILABLE`, or a
 *   mapped API error.
 */
export function pushNexusVault(
  opts: NexusVaultCommandOptions & {
    force?: boolean;
    hold?: boolean;
    /** The files that are gone from this store were removed on purpose (T16798). */
    confirmMissing?: boolean;
    /** Push the journal although `sync.push` is unreleased (tests and staging only). Never set from user input. */
    allowUnreleased?: boolean;
    /** The repair this push finishes (T16391). Set by `finishCloudRepair` only. */
    repair?: RepairUpload;
  } = {},
): Promise<CloudPushResult> {
  return mapped(() => pushNexusVaultImpl(opts));
}

/**
 * `cleo sync enable push`: record this store's genesis cut on its stream and
 * push the genesis checkpoint (journal spec §2.11 §10; T12343 S4-1b). The
 * store is snapshotted under its write lock, so other cleo processes pause
 * their writes (they wait, then refuse with `E_STORE_GENESIS`) while the
 * bundle is exported. A push that fails after the cut keeps the bundle beside
 * the store and resumes on the next run; a cut that crashed before its bundle
 * was saved is resumed or re-cut (T13301).
 *
 * @param opts - Scope and overrides; `allowUnreleased` for tests and staging only.
 * @returns What was cut and pushed.
 * @throws {NexusAccountError} `E_NEXUS_SYNC_REFUSED`, `E_NEXUS_SYNC_STREAM_JOURNALED`,
 *   `E_NEXUS_VAULT_BEHIND`, `E_NEXUS_VAULT_LEASE_HELD`,
 *   `E_NEXUS_VAULT_NOT_LINKED`, or a mapped API error.
 */
export function enableSyncPush(
  opts: NexusVaultCommandOptions & {
    allowUnreleased?: boolean;
    keepDisabled?: boolean;
    afterRestore?: boolean;
    onHeld?: (warning: CloudWarning) => void;
  } = {},
): Promise<CloudSyncPushEnableResult> {
  return mapped(() => enableSyncPushImpl(opts));
}

/**
 * Push this store's change journal on its stream (journal spec §2.8, §2.9;
 * T12343 S4-2): seal, persist segments, upload the lowest unpushed first.
 * Pauses while this device's clock runs ahead of the server's, and refuses a
 * store behind the server (it must rebind). `cleo cloud sync` (T12996) runs
 * it with pull and apply.
 *
 * @param opts - Scope and overrides; `allowUnreleased` for tests and staging only.
 * @returns What was sealed, persisted and stored, or why nothing was sent.
 * @throws {NexusAccountError} `E_NEXUS_SYNC_REFUSED` (a segment conflict: the store is behind),
 *   `E_NEXUS_VAULT_NOT_LINKED`, or a mapped API error.
 */
export function pushSyncStream(
  opts: NexusVaultCommandOptions & { allowUnreleased?: boolean } = {},
): Promise<PushStreamReport> {
  return mapped(() => pushSyncStreamImpl(opts));
}

/**
 * Pull this store's stream journal (journal spec §3.1; T12343 S5-1): verified
 * segments after the store's cursor are decoded, signature-checked, staged
 * (a re-delivered transaction never twice, a vault delta passed over) and
 * applied. A store with no pull position starts after the checkpoint it last
 * synced. `cleo cloud sync` (T12996) runs it with push.
 *
 * @param opts - Scope and overrides.
 * @returns What was received, staged and applied.
 * @throws {NexusAccountError} `E_NEXUS_SYNC_REFUSED` (replica mismatch, no position),
 *   `E_NEXUS_VAULT_NOT_LINKED`, or a mapped API error.
 */
export function pullSyncStream(opts: NexusVaultCommandOptions = {}): Promise<PullStreamReport> {
  return mapped(() => pullSyncStreamImpl(opts));
}

/**
 * `cleo cloud sync`: seal, push, pull and apply the change journal of each
 * attached stream (the project's `project:<id>`, the account's `home:<user>`;
 * T12996). One result per stream: sealed, persisted, sent, received, staged,
 * applied, held and in conflict, and how far the store has staged against
 * the server's head. An interrupted run resumes on the next: a segment is
 * resent with the same bytes, and a transaction is never staged twice.
 *
 * @param opts - `scope` (one stream; default every attached one), overrides;
 *   `allowUnreleased` for tests and staging only.
 * @returns Every stream's result.
 * @throws {NexusAccountError} `E_SYNC_DISABLED` when no attached stream has a journal flag on.
 */
export function cloudSync(
  opts: NexusVaultCommandOptions & { allowUnreleased?: boolean } = {},
): Promise<CloudSyncResult> {
  return mapped(() => withCloudSyncLock(() => cloudSyncImpl(opts)));
}

/** How long one stream's apply may run in a `cloud sync` before the rest waits for the next (T15192). */
export const CLOUD_SYNC_APPLY_BUDGET_MS = 30_000;

/** A sync whose holder stopped refreshing its lock this long ago is gone (a sync blocks for seconds at most). */
const CLOUD_SYNC_LOCK_STALE_MS = 5 * 60_000;

/**
 * Run `fn` under this machine's single-flight lock for syncing the change
 * journal (T15192): a manual `cloud sync`, a journal `cloud push`, the command
 * piggyback, session end and the sentient tick never run two syncs at once,
 * each one competing with CLI writers for the store.
 *
 * @param fn - The sync.
 * @returns What `fn` returns.
 * @throws {NexusAccountError} `E_NEXUS_VAULT_STORE_BUSY` while another sync holds the lock;
 *   any other failure to take it is thrown as it is.
 */
async function withCloudSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  const release = await acquireCloudSyncLock();
  try {
    return await fn();
  } finally {
    await release().catch(() => undefined);
  }
}

async function acquireCloudSyncLock(): Promise<() => Promise<void>> {
  const lockFile = path.join(getCleoHome(), 'cloud-sync.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  // The lock needs its target to exist; appending nothing creates it.
  fs.writeFileSync(lockFile, '', { flag: 'a' });
  try {
    return await acquireLock(lockFile, {
      retries: 0,
      stale: CLOUD_SYNC_LOCK_STALE_MS,
      // A lock lost mid-sync (its refresh starved past `stale`) only loses
      // single-flight; never crash the sync over it.
      onCompromised: () => undefined,
    });
  } catch (err) {
    // Only a lock another process holds is busy; an unwritable CLEO home is not.
    const cause = err instanceof Error ? err.cause : undefined;
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'ELOCKED')) throw err;
    // @sync-invariant none:local-only a refusal before any read or write: another sync holds the machine's sync lock
    throw vaultError(
      'E_NEXUS_VAULT_STORE_BUSY',
      'another cloud sync is already running on this machine',
      'wait for it to finish, then run `cleo cloud sync` again',
    );
  }
}

/**
 * `cleo cloud pull` / `cleo cloud restore`: verify and activate a snapshot.
 * A restore then turns sync on for the store it restored (T13718), never the
 * other scope, and leaves a store disabled with `cleo sync disable` off (T14911)
 * and a project on hold in Cleo Nexus, or without an answer about it, too (T16381).
 *
 * @param opts - Mode, snapshot, project and target overrides;
 *   `allowUnreleased` for tests and staging only.
 * @returns What was restored.
 * @throws {NexusAccountError} `E_NEXUS_VAULT_LOCAL_CHANGES`, `E_NEXUS_VAULT_VERIFY_FAILED`,
 *   `E_NEXUS_VAULT_EMPTY`, `E_NEXUS_VAULT_KEY_UNAVAILABLE`, or a mapped API error.
 */
export async function restoreNexusVault(
  opts: NexusVaultRestoreOptions & { allowUnreleased?: boolean },
): Promise<CloudRestoreResult> {
  const seen = { headSeq: 0 };
  const result = await mapped(() => restoreNexusVaultImpl(opts, seen));
  if (opts.mode !== 'restore' || result.status !== 'restored') return result;
  const {
    mode,
    checkpointId,
    force,
    projectId,
    into,
    relink,
    confirmSignedOut,
    onSignedOutCheck,
    ...vault
  } = opts;
  const sync = await turnSyncOnAfterJoin(vault, result);
  const behind = result.warnings.some((w) => w.code === W_JOURNAL_UNREAD);
  // T16381: that warning's remedy turns sync on, which nobody should be told during a hold.
  const held = sync.warnings.some((w) => w.code === W_SYNC_HELD);
  const restored = result.warnings.map((w) =>
    held && w.code === W_JOURNAL_UNREAD
      ? {
          ...w,
          message:
            'the snapshot is restored, but Cleo Nexus holds newer changes; they arrive once sync is on',
        }
      : w,
  );
  const joined = { ...result, warnings: [...restored, ...sync.warnings] };
  return sync.on && behind ? readJournalAfterRestore(vault, joined, seen.headSeq) : joined;
}

/**
 * Pull until the store holds the stream up to `headSeq` (T16325). The apply works in turns with a time
 * budget, so this goes on as long as it gets further, and counts conflicts over all turns.
 *
 * @param pull - One turn: pull and apply.
 * @param headSeq - The head the server gave before; a lower one in a pull does not make the store current.
 * @returns The changes applied, and what is missing (`null`: nothing).
 */
export async function pullToHead(
  pull: () => Promise<PullStreamReport>,
  headSeq: number,
): Promise<{ applied: number; problem: string | null }> {
  let applied = 0;
  let conflicts = 0;
  for (;;) {
    let turn: PullStreamReport;
    try {
      turn = await pull();
    } catch (err) {
      return { applied, problem: failureText(err) };
    }
    const a = turn.apply;
    applied += a?.applied ?? 0;
    conflicts += a?.conflict ?? 0;
    if (turn.refused === null && a && a.deferred > 0 && a.applied > 0) continue;
    const waiting =
      (a?.pending ?? 0) + (a?.heldSkew ?? 0) + (a?.refusedSchema ?? 0) + (a?.deferred ?? 0);
    const missing = Math.max(turn.head, headSeq) - turn.after;
    const left = [
      turn.refused ?? a?.blocked,
      missing > 0 && `${missing} segment(s) not read`,
      waiting > 0 && `${waiting} change(s) waiting`,
      conflicts > 0 && `${conflicts} change(s) in conflict`,
    ].filter((s) => typeof s === 'string');
    return { applied, problem: left.length > 0 ? left.join('; ') : null };
  }
}

/**
 * Bring a store a restore just placed up to the stream's head (T16325). The snapshot is only the
 * newest checkpoint, and with every other device signed out nobody would tell this one that the
 * journal holds more. Pull and apply only; nothing is pushed.
 *
 * @param opts - The restore's connection options.
 * @param restored - The restore result, with its warning about unread segments.
 * @param headSeq - The stream's head when the restore began.
 * @returns The result with that warning gone, or replaced by what is still missing and the next step.
 */
async function readJournalAfterRestore(
  opts: NexusVaultCommandOptions,
  restored: CloudRestoreResult,
  headSeq: number,
): Promise<CloudRestoreResult> {
  const projectRoot = restored.scope === 'project' ? restored.target : opts.projectRoot;
  const warnings = restored.warnings.filter((w) => w.code !== W_JOURNAL_UNREAD);
  const { applied, problem } = await withCloudSyncLock(() =>
    pullToHead(
      () => mapped(() => pullSyncStreamImpl({ ...opts, projectRoot, scope: restored.scope })),
      headSeq,
    ),
  ).catch((err: unknown) => ({ applied: 0, problem: failureText(err) }));
  if (problem !== null) {
    warnings.push({
      code: W_JOURNAL_UNREAD,
      message: `this copy is not current yet: the snapshot is restored and ${applied} newer change(s) were applied, but not all of them (${problem}); run \`cleo cloud sync\` in it, then \`cleo cloud verify\``,
    });
  }
  return { ...restored, newerChanges: applied, warnings };
}

/**
 * After a restore places a store on this device (`cleo cloud restore`, or the
 * login first run's restore), turn sync on for that store only, so a device that
 * joins by restore is syncing with no enable step (T13718); the other scope's sync
 * state is not this restore's to change, and a store the operator disabled with
 * `cleo sync disable` stays off with `W_SYNC_DISABLED_KEPT` (T14911). Inert while `sync.push`
 * is unreleased; skipped under a test runner or CI and by the opt-outs
 * `CLEO_DISABLE_AUTO_SYNC=1` or `cloud.autoSync: false`. A failure warns
 * `W_NEXUS_FIRST_RUN_SYNC`; the restore stands.
 */
async function turnSyncOnAfterJoin(
  opts: NexusVaultCommandOptions & { allowUnreleased?: boolean },
  restored: CloudRestoreResult,
): Promise<{ on: boolean; warnings: CloudWarning[] }> {
  const off = { on: false, warnings: [] };
  if (UNRELEASED_FLAGS.has('sync.push') && opts.allowUnreleased !== true) return off;
  if (autoSyncSuppressedBy(process.env) !== null) return off;
  if (process.env['CLEO_DISABLE_AUTO_SYNC'] === '1') return off;
  const projectRoot =
    restored.scope === 'project' ? restored.target : (opts.projectRoot ?? process.cwd()); // CWD-OK: global restore, root only feeds the cloud.autoSync lookup
  try {
    const { getConfigValue } = await import('../config/registry.js');
    if ((await getConfigValue<boolean>('cloud.autoSync', { projectRoot })) === false) return off;
  } catch {
    // An unreadable config is not an opt-out.
  }
  // Only the scope that was restored: the other store's sync state is not this restore's to change.
  const scopes: CloudVaultScope[] = [restored.scope];
  const warnings: CloudWarning[] = [];
  let on = true;
  for (const scope of scopes) {
    try {
      const kept = keptOffWarnings(
        await enableSyncPush({
          ...opts,
          projectRoot,
          scope,
          keepDisabled: true,
          afterRestore: true,
        }),
      );
      warnings.push(...kept);
      if (kept.length > 0) on = false;
    } catch (err) {
      on = false;
      warnings.push({
        code: 'W_NEXUS_FIRST_RUN_SYNC',
        message: `restored, but sync is not on for the ${scope} store: ${err instanceof Error ? err.message : String(err)}; run \`cleo sync enable push --scope ${scope}\``,
      });
    }
  }
  return { on, warnings };
}

/**
 * `cleo cloud vault`: the vault's lineage, last push per device, pending changes and leases.
 *
 * @param opts - Scope and overrides.
 * @returns The vault status.
 */
export function nexusVaultStatus(
  opts: NexusVaultCommandOptions = {},
): Promise<CloudVaultStatusResult> {
  return mapped(() => nexusVaultStatusImpl(opts));
}

/**
 * `cleo cloud verify`: compare this store with the cloud and every device's newest snapshot.
 * Local backups are checked by `cleo backup verify`.
 *
 * @param opts - Scope and overrides; `deep` downloads the snapshots again and
 *   re-checks their bytes and the journal segments after the head (T13291).
 * @returns The verdict and per-table comparison, with the deep check when asked.
 */
export function verifyNexusVault(
  opts: NexusVaultCommandOptions & { deep?: boolean } = {},
): Promise<CloudVerifyResult> {
  return mapped(() => verifyNexusVaultImpl(opts));
}

/**
 * `cleo cloud lease release`: hand the write lease back.
 *
 * @param opts - Scope and overrides.
 * @returns Whether a lease was released.
 */
export function releaseNexusVaultLease(
  opts: NexusVaultCommandOptions = {},
): Promise<CloudLeaseReleaseResult> {
  return mapped(() => releaseNexusVaultLeaseImpl(opts));
}
