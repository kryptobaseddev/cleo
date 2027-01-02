/**
 * The cloud vault (`cleo cloud push | pull | restore | verify | lease`) and
 * `cleo cloud activity` against an in-process fake Cleo Nexus API: two
 * simulated devices (separate CLEO homes, device stores and project copies)
 * share one fake server's state. The fake follows the cleo-nexus route
 * semantics the vault relies on: segment and checkpoint signatures (v2 and
 * v3 domains), the segment contract (txnDeltas sum check), replicaSeq
 * continuity (E_CONFLICT), lineage (E_LINEAGE), the exact checkpoint rule of
 * journal spec §2.11 with the v3 ratchet (E_REGRESSION, E_MANIFEST_ACCOUNTING,
 * E_STREAM_VERSION via checkManifestV3) and the stream's voided set, the
 * replica map check, blob presign/upload/complete, writer leases
 * (E_LEASE_HELD, forced takes labelled as forks) and key escrow. It also
 * serves the device login (device code, E2, E1), so a machine can be set up
 * by `cleo login nexus` itself (onboarding A, T13100).
 *
 * No request leaves the process; every store lives in a temp directory.
 *
 * @task T12336
 * @task T12337
 * @task T12338
 * @task T12951
 * @task T13034
 * @task T13100
 * @epic T12322
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync as _DatabaseSyncType } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import {
  type CloudVaultScope,
  type CloudWarning,
  NEXUS_FEATURE_MANIFEST_SNAPSHOT_AUTHORITATIVE,
  NEXUS_FEATURE_PROJECT_INITIAL_KEY,
  type NexusLoginResult,
  type PortableBundleManifest,
  SYNC_SCHEMA_VERSION,
} from '@cleocode/contracts';
import {
  AppendSegmentRequest,
  type Checkpoint,
  type DeviceCertificateRecord,
  type DeviceRevocation,
  Manifest,
  type ReplicaHeads,
  type Segment,
  type TableDeltas,
} from '@cleocode/contracts/cloud';
import { getCleoScratchRoot } from '@cleocode/paths';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { create as tarCreate, extract as tarExtract } from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptGlobal, encryptGlobal } from '../../crypto/credentials.js';
import { _resetDeviceIdCacheForTests } from '../../llm/stable-device-id.js';
import { getProjectRoot } from '../../project-scope.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
  openDualScopeDbAtPath,
} from '../../store/dual-scope-db.js';
import { CleoBlobStore } from '../../store/llmtxt-blob-adapter.js';
import { acquireLock } from '../../store/lock.js';
import { runBracketedMigrations } from '../../store/migration-runner.js';
import { computeManifestHash, exportPortableBundle } from '../../store/portable-bundle.js';
import { PROJECT_SHARED_RULES } from '../../store/portable-bundle-scan.js';
import { resolveCorePackageMigrationsFolder } from '../../store/resolve-migrations-folder.js';
import { holdRestoreMarker, RESTORE_MARKER_MAX_AGE_MS } from '../../store/restore-marker.js';
import {
  ROW_IDENTITY_META_TABLE,
  ROW_IDENTITY_RECIPE,
  ROW_IDENTITY_RECIPE_KEY,
} from '../../store/row-identity.js';
import type { ApplyReport } from '../../store/sync/apply/applier.js';
import { retryRefusedInserts } from '../../store/sync/apply/retry-refused.js';
import {
  dropCaptureTriggers,
  installCaptureTriggers,
  setCaptureEnabled,
} from '../../store/sync/capture.js';
import {
  BARE_ACCOUNTS_TABLE,
  bareTableDigest,
  isSyncFlagOn,
  LegacyOnlyStoreError,
  legacyStrands,
  recordBareAccounts,
  setSyncFlag,
  UNRELEASED_FLAGS,
} from '../../store/sync/flags.js';
import {
  cutGenesis,
  GENESIS_CUT_KEY_PREFIX,
  genesisCutOf,
  genesisPending,
  readGenesisCut,
} from '../../store/sync/genesis.js';
import { encodeHlc } from '../../store/sync/hlc.js';
import { stageLeftOut } from '../../store/sync/inbox.js';
import * as journalPull from '../../store/sync/pull.js';
import { type PullStreamReport, readStreamCursor } from '../../store/sync/pull.js';
import { missingRows } from '../../store/sync/repair.js';
import {
  activeReplica,
  ensureProjectReplica,
  reconcileDue,
  storeHwm,
} from '../../store/sync/replica.js';
import { readDeviceRegistry } from '../../store/sync/replica-registry.js';
import { ensureSyncSchema, putSyncMeta } from '../../store/sync/schema.js';
import { markSuspect } from '../../store/sync/structural.js';
import { classifyTable, DEVICE_ONLY_TABLES } from '../../store/table-classification.js';
import { collapseTwinTables, setFreezeBuildForTests } from '../../store/twin-collapse.js';
import {
  buildVaultManifest,
  emptyVaultTableHash,
  isVaultForkManifest,
  VAULT_FORMAT_KEY,
  VAULT_MANIFEST_FORMAT_VERSION,
  vaultFormatEntry,
} from '../../store/vault-manifest.js';
import { buildAcRowId } from '../../tasks/ac-identity.js';
import {
  deriveKey,
  generateEd25519,
  generateX25519,
  type KeyPair,
  open as openAead,
  sealTo,
  sha256Hex,
  signEd25519,
  uuidv7,
  verifyEd25519,
} from '../crypto.js';
import { type FetchLike, Http, NEXUS_STREAM_READER_HEADER, NexusError } from '../http.js';
import {
  cursorFromCheckpoint,
  Journal,
  manifestHash,
  replicasHash,
  segmentMetaHash,
} from '../journal.js';
import {
  createDeviceGrant,
  isSendableWrap,
  masterKeyVerifier,
  unwrapProjectKey,
  wrapProjectKey,
} from '../keys.js';
import {
  checkManifestV3,
  type DeclaredTxn,
  isSnapshotAuthoritativeKey,
  manifestVersion,
  nextVoidedSet,
  schemaRises,
  sumDeltas,
  txnRefKey,
  windowOf,
} from '../manifest-check.js';
import { attachProjectReplica } from '../nexus-attach.js';
import { NexusAccountError } from '../nexus-auth.js';
import { retiredReplicasAmong, retiredReplicasOfProject } from '../nexus-cloud.js';
import { nexusCloudActivity } from '../nexus-cloud-activity.js';
import { FileNexusTokenStore } from '../nexus-credentials.js';
import {
  applyEnrolment,
  NEXUS_DEVICE_ENV,
  NexusDeviceEnrolment,
  NexusDeviceStore,
} from '../nexus-device.js';
import { loginToNexusDevice } from '../nexus-enrol.js';
import { hasUnsyncedNexusBackup, runNexusFirstRun } from '../nexus-first-run.js';
import { linkProjectToNexus } from '../nexus-link.js';
import { listNexusNamedProjects, resolveNexusProjectRef } from '../nexus-project-names.js';
import {
  classifySyncLegs,
  cloudSync,
  confirmableRetirements,
  enableSyncPush,
  formatTransitionPruned,
  journalStreamRemedy,
  nexusVaultStatus,
  pullSyncStream,
  pullToHead,
  pushNexusVault,
  pushSyncStream,
  releaseNexusVaultLease,
  restoreNexusVault,
  serverRetirementsFor,
  syncDisabledRemedy,
  unsettledWarnings,
  verifyNexusVault,
} from '../nexus-vault.js';
import {
  connectNexusVault,
  escrowContext,
  nexusHomeDataKey,
  unlockNexusAccountKey,
} from '../nexus-vault-keys.js';
import { NexusVaultState } from '../nexus-vault-state.js';
import { registerProject } from '../projects.js';
import { acceptSignedOutDevices, type SignedOutHistory } from '../revoked-history.js';
import {
  checkpointSigningMessage,
  deviceRevocationMessage,
  replicasCanonical,
  revocationPinsCanonical,
  segmentSigningMessage,
  segmentSigningVersion,
} from '../signing.js';

/** Restore markers the vault wrote (T13258), recorded and passed through. */
const markerCalls = vi.hoisted(() => [] as Array<{ dbPath: string; kind: string }>);
/** The hold ran out while the restore worked (T16797). */
const markerRanOut = vi.hoisted(() => ({ yes: false }));
vi.mock('../../store/restore-marker.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../store/restore-marker.js')>();
  return {
    ...mod,
    holdRestoreMarker: (...args: Parameters<typeof mod.holdRestoreMarker>) => {
      markerCalls.push({ dbPath: args[0], kind: args[1] });
      const hold = mod.holdRestoreMarker(...args);
      return markerRanOut.yes ? { ...hold, intact: () => false } : hold;
    },
  };
});

/** Runs right after the vault exports a bundle (inside a genesis snapshot, T13390). */
const exportHooks = vi.hoisted(() => ({
  afterExport: null as ((outputPath: string) => void) | null,
}));
vi.mock('../../store/portable-bundle.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../store/portable-bundle.js')>();
  return {
    ...mod,
    exportPortableBundle: async (input: Parameters<typeof mod.exportPortableBundle>[0]) => {
      const out = await mod.exportPortableBundle(input);
      exportHooks.afterExport?.(input.outputPath);
      return out;
    },
  };
});

/** Runs just before the vault places a verified snapshot (after its safety export). */
const importHooks = vi.hoisted(() => ({ beforeImport: null as (() => void) | null }));
vi.mock('../../store/portable-bundle-import.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../store/portable-bundle-import.js')>();
  return {
    ...mod,
    importPortableBundle: async (input: Parameters<typeof mod.importPortableBundle>[0]) => {
      importHooks.beforeImport?.();
      return mod.importPortableBundle(input);
    },
  };
});

/** The manifest format a push records, when a test pushes as an older CLEO did (T16694). */
const recordedFormat = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock('../../store/vault-manifest.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../store/vault-manifest.js')>();
  return {
    ...mod,
    vaultFormatEntry: (key: Uint8Array, format = recordedFormat.value) =>
      mod.vaultFormatEntry(key, format),
  };
});

/**
 * Error and warning lines the code under test logs, from a subsystem logger or
 * any child of one (still written by the real logger; T13104).
 */
const logged = vi.hoisted(() => ({
  lines: [] as Array<{ level: string; subsystem: string; msg: string }>,
}));
vi.mock('../../logger.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../logger.js')>();
  type Logger = ReturnType<typeof mod.getLogger>;
  const capture = (logger: Logger, subsystem: string): Logger =>
    new Proxy(logger, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        if (prop === 'child') {
          return (...args: Parameters<Logger['child']>) =>
            capture(value.apply(target, args), subsystem);
        }
        if (prop !== 'error' && prop !== 'warn') return value;
        return (...args: Array<object | string>) => {
          const msg = args.find((a): a is string => typeof a === 'string') ?? '';
          logged.lines.push({ level: prop, subsystem, msg });
          return value.apply(target, args);
        };
      },
    });
  return { ...mod, getLogger: (subsystem: string) => capture(mod.getLogger(subsystem), subsystem) };
});

const _require = createRequire(import.meta.url);
type DatabaseSync = _DatabaseSyncType;
const { DatabaseSync } = _require('node:sqlite') as {
  DatabaseSync: new (...args: ConstructorParameters<typeof _DatabaseSyncType>) => DatabaseSync;
};

const API = 'https://api.nexus.test';
const BLOB_HOST = 'https://blobs.nexus.test';
const USER = '0198a1b2-0000-7000-8000-0000000000aa';
/** Another account, e.g. an owner who keyed a project and did not share it (T13098). */
const OTHER_USER = '0198a1b2-0000-7000-8000-0000000000bb';
const DEVICE_A = '0198a1b2-0000-7000-8000-0000000000d1';
const DEVICE_B = '0198a1b2-0000-7000-8000-0000000000d2';
const REPLICA_A = '0198a1b2-0000-7000-8000-0000000000e1';
const REPLICA_B = '0198a1b2-0000-7000-8000-0000000000e2';
const DEVICE_C = '0198a1b2-0000-7000-8000-0000000000d3';
const REPLICA_C = '0198a1b2-0000-7000-8000-0000000000e3';
const REMOTE_PROJECT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a99';
const LOCAL_PROJECT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const OTHER_PROJECT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a77';
const ORG = '0198a1b2-0000-7000-8000-0000000000f1';
const NOW = '2026-10-01T12:00:00.000Z';
const STREAM = `project:${REMOTE_PROJECT}`;
const HOME_STREAM = `home:${USER}`;

// ---------------------------------------------------------------------------
// Fake Cleo Nexus
// ---------------------------------------------------------------------------

interface FakeDevice {
  deviceId: string;
  name: string;
  token: string;
  encryptionPublicKey: string;
  signingPublicKey: string;
  /** The credential's profile; default `device` (T13101). */
  profile?: 'device' | 'read-only';
  /** The only projects its policy leaves it; default all (T16325). */
  projectIds?: string[];
  /** The credential's scopes; default every scope (T13101). */
  scopes?: string[];
}

interface FakeLease {
  streamId: string;
  role: string;
  leaseId: string;
  replicaId: string;
  expiresAt: Date;
  forkedFromReplicaId: string | null;
  /** The device that acquired it (listed, not returned on acquire). */
  deviceId: string;
  acquiredAt: string;
}

interface FakeStream {
  streamId: string;
  kind: 'project' | 'home';
  headSeq: number;
  headCheckpointId: string | null;
  segments: Segment[];
  checkpoints: Checkpoint[];
  /** The stream's cumulative voided set (journal spec §2.11 §4), moved by each accepted checkpoint. */
  voided: DeclaredTxn[];
}

/** The declared transactions of segments: a v2 segment is one transaction (txn 0) with its deltas. */
function txnsOf(segments: readonly Segment[]): DeclaredTxn[] {
  return segments.flatMap((x) =>
    (x.txnDeltas ?? [{ txn: 0, deltas: x.deltas }]).map((t) => ({
      ref: { replicaId: x.replicaId, replicaSeq: x.replicaSeq, txn: t.txn },
      deltas: t.deltas,
    })),
  );
}

interface FakeActivity {
  id: number;
  at: string;
  actorUserId: string;
  actorDeviceId: string | null;
  action: string;
  target: string | null;
}

class ApiFail extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>,
    /** The server's message, when a test depends on it (cleo-nexus's "route not found", T13049). */
    readonly serverMessage?: string,
  ) {
    super(code);
  }
}

/** A `Date` header the fake sends on every response, when a test sets it (the server's clock, §1.3). */
let fakeDateHeader: string | null = null;

function json(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-request-id': 'req-test',
      ...(fakeDateHeader !== null ? { date: fakeDateHeader } : {}),
    },
  });
}

/** An in-process Cleo Nexus with just the state the vault touches. */
class FakeNexus {
  devices = new Map<string, FakeDevice>();
  certificates: DeviceCertificateRecord[] = [];
  /** Signed revocation records, every one kept (T16325). */
  revocations: DeviceRevocation[] = [];
  escrow: { mk: Buffer; keyVersion: number; verifier: string; updatedAt: string } | null = null;
  /** `false` plays a server older than account key escrow (cleo-nexus T082): no escrow routes (T13049). */
  escrowRoutes = true;
  /** `true` answers the escrow route with a bare HTML 404, as a proxy or a wrong URL would (T13049). */
  escrowHtml404 = false;
  /** Runs before an escrow PUT is applied (simulates a concurrent first device). */
  beforeEscrowPut: (() => void) | null = null;
  /** Runs before a project key PUT is judged, e.g. to let another device store version 1 first (T13098). */
  beforeProjectKeyPut: ((projectId: string) => void) | null = null;
  /** Every project key PUT body, in order (T13098). */
  projectKeyPuts: Array<Record<string, unknown>> = [];
  /** The user who registered each project (cleo-nexus #33: only they may create v1 from a device). */
  registrants = new Map<string, string>();
  /** Projects on which USER is a writer, not an owner (cleo-nexus T12860: only owners create key versions). */
  writerProjects = new Set<string>();
  /**
   * Every user's wrapped keys of each project, one row per (user, version), as cleo-nexus stores them.
   * The fake has no grants, so each row's user also created it.
   */
  projectKeys = new Map<
    string,
    Array<{ userId: string; wrappedProjectKey: string; keyVersion: number }>
  >();
  /** projectId -> what `GET /v1/projects` (E13) reports as its label and encrypted name (T13102). */
  projectNames = new Map<string, { label: string | null; encryptedName: string | null }>();
  /**
   * E3's `features`; `undefined` omits the field, as servers before it do. With
   * `project.initial-key`, POST /v1/projects stores `initialKey` (cleo-nexus T095, T13101);
   * without it, the field is stripped like any unknown one.
   */
  features: string[] | undefined = undefined;
  /** E3's `project.syncHold` (T16381); `undefined` omits it, as servers before it do. */
  syncHold: { held: boolean; reason?: string; since?: string } | string | null | undefined =
    undefined;
  /** E3's `project.syncHoldEnforced` (T16391): `true` also refuses the writes a hold forbids. */
  syncHoldEnforced: boolean | undefined = undefined;
  /** Who set the hold in force, and with which id (T16391). */
  repairHold: { holdId: string; deviceId: string } | null = null;
  /** The hold id of every write a hold covers, in order; `null` for a write without one (T16391). */
  holdIds: Array<{ write: string; holdId: string | null }> = [];
  /** Runs before every write a hold covers (T16391). */
  onHeldRoute: ((write: string) => void) | null = null;
  /** The next answered request this matches is stored, but its answer never arrives (T16391). */
  loseAnswer: RegExp | null = null;
  /** `false` plays a server without E3 (`GET /v1/status` is not a route). */
  statusRoute = true;
  /** An HTTP status E3 fails with (a transient server error), or `null`. */
  statusFailure: number | null = null;
  /** How many blob downloads from now on fail with a 503 (T16798). */
  failDownloads = 0;
  /** E3 answers for the caller's replica and the stream, all checks good (T16797). */
  statusInFull = false;
  /**
   * USER's role in the organization a new project is created in. cleo-nexus #35 honours `initialKey`
   * only for the project owner role (org owner or admin): a `member` gets 201 with
   * `initialKeyVersion: null`, and the project is one USER writes, not owns (T13101).
   */
  orgRole: 'owner' | 'admin' | 'member' = 'owner';
  /** Every POST /v1/projects body, in order (T13101). */
  projectPosts: Array<Record<string, unknown>> = [];
  /** Runs before a POST /v1/projects is judged, e.g. to register the id concurrently (T13101). */
  beforeProjectPost: (() => void) | null = null;
  /** Every API request (method and path, reads included), in order (T13101). */
  calls: string[] = [];
  /** `true` fails the replica listings (E15, E27) with a 503, as an unreachable server would (T13551). */
  replicaListingsFail = false;
  /** projectId -> replicaId -> deviceId. */
  replicas = new Map<string, Map<string, string>>();
  streams = new Map<string, FakeStream>();
  blobs = new Map<string, { size: number; bytes: Buffer | null; verified: boolean }>();
  /** `false` plays a server without the stream-attachment routes E32-E34 (T13721): they answer 404. */
  attachmentRoutes = true;
  /** `${streamId}|${ref}` -> the recorded blob (E32), first writer wins (T13721). */
  attachments = new Map<string, { blobSha256: string; sizeBytes: number }>();
  leases = new Map<string, FakeLease>();
  /** replicaId -> its retirement (E31). */
  retirements = new Map<string, { successor: string | null; lastReplicaSeq: number | null }>();
  activity: FakeActivity[] = [];
  /** Every mutating API request (method and path), in order. */
  writes: string[] = [];
  /** Runs once before the next segment append by `deviceId` (simulates a concurrent device). */
  beforeSegment: { deviceId: string; run: () => Promise<void> } | null = null;
  /** Codes the next checkpoint creates are refused with, in order. */
  refuseCheckpoint: string[] = [];
  /** As Cleo Nexus with its T540: less than another store's snapshot had is refused unless the push names it. */
  refuseDrops = false;
  /** `meansToDrop` of every checkpoint create that sent one. */
  meantDrops: string[][] = [];
  /** As Cleo Nexus with T13876: a v3 stream's head and checkpoint reads need the stream-reader header. */
  streamReaderRequired = false;
  /** Runs once before the next checkpoint create by `deviceId` (simulates a concurrent author). */
  beforeCheckpoint: { deviceId: string; run: () => Promise<void> } | null = null;
  /** Runs once while the same device is awaiting a writer lease. */
  beforeLease: { deviceId: string; run: () => Promise<void> } | null = null;
  /** Runs once after the server stored a checkpoint, before the response reaches the client. */
  afterCheckpoint: { deviceId: string; run: () => Promise<void> } | null = null;
  /** The server's MAX_SCHEMA_VERSION. */
  maxSchemaVersion = 10_000;
  /** Whether the vault's file and database keys are snapshot-authoritative (T12999); false acts as an older server. */
  snapshotAuthoritativeKeys = true;
  /** Whether the stream head carries `maxSchemaVersion` (a server from before it does not). */
  reportMaxSchemaVersion = true;
  /** Largest activity page this server serves (the real one: 200). */
  activityPageSize = 200;
  now = () => new Date();
  private seq = 0;

  addDevice(d: FakeDevice): void {
    this.devices.set(d.deviceId, d);
  }

  /** E3 fails from now on. */
  stopStatus(): void {
    this.statusFailure = 503;
  }

  /** E3 answers `registered: false, syncHold: null`, as for a project the caller cannot see (T16381). */
  hideProject(projectId: string): void {
    this.registrants.set(projectId, 'someone-else');
    this.syncHold = null;
  }

  addProject(projectId: string, replicas: Record<string, string>, registrant = USER): void {
    this.registrants.set(projectId, registrant);
    this.replicas.set(projectId, new Map(Object.entries(replicas)));
    this.streams.set(`project:${projectId}`, {
      streamId: `project:${projectId}`,
      kind: 'project',
      headSeq: 0,
      headCheckpointId: null,
      segments: [],
      checkpoints: [],
      voided: [],
    });
  }

  stream(streamId: string): FakeStream {
    let s = this.streams.get(streamId);
    if (!s && streamId === HOME_STREAM) {
      s = {
        streamId,
        kind: 'home',
        headSeq: 0,
        headCheckpointId: null,
        segments: [],
        checkpoints: [],
        voided: [],
      };
      this.streams.set(streamId, s);
    }
    if (!s) throw new ApiFail(404, 'E_NOT_FOUND');
    return s;
  }

  record(device: FakeDevice | null, action: string, target: string | null): void {
    this.activity.push({
      id: ++this.seq,
      at: new Date(Date.parse(NOW) + this.seq * 1000).toISOString(),
      actorUserId: USER,
      actorDeviceId: device?.deviceId ?? null,
      action,
      target,
    });
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    const login = this.login(url, init);
    if (login !== null) return login;
    if (this.escrowHtml404 && url.pathname.endsWith('/v1/account/keys/escrow')) {
      return new Response('<html><body>Not Found</body></html>', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      });
    }
    try {
      if (url.origin === BLOB_HOST) return await this.blob(method, url, init);
      this.calls.push(`${method} ${url.pathname}`);
      const token = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
      const device = [...this.devices.values()].find((d) => d.token === token);
      if (!device) throw new ApiFail(401, 'E_UNAUTHENTICATED');
      if (this.streamReaderRequired && method === 'GET') {
        const sm = url.pathname.match(/^\/v1\/streams\/([^/]+)(\/checkpoints)?$/);
        const st = sm ? this.streams.get(decodeURIComponent(sm[1] ?? '')) : undefined;
        const headCp = st?.checkpoints.find((c) => c.checkpointId === st.headCheckpointId);
        if (
          headCp &&
          manifestVersion(headCp.manifest) === 3 &&
          new Headers(init?.headers).get(NEXUS_STREAM_READER_HEADER.name) !==
            NEXUS_STREAM_READER_HEADER.value
        ) {
          throw new ApiFail(409, 'E_STREAM_VERSION');
        }
      }
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (method !== 'GET') this.writes.push(`${method} ${url.pathname}`);
      this.assertNotHeld(device, method, url, init);
      const hook = this.beforeSegment;
      if (
        hook !== null &&
        hook.deviceId === device.deviceId &&
        method === 'POST' &&
        url.pathname.endsWith('/segments')
      ) {
        this.beforeSegment = null;
        await hook.run();
      }
      const cpHook = this.beforeCheckpoint;
      if (
        cpHook !== null &&
        cpHook.deviceId === device.deviceId &&
        method === 'POST' &&
        url.pathname.endsWith('/checkpoints')
      ) {
        this.beforeCheckpoint = null;
        await cpHook.run();
      }
      const leaseHook = this.beforeLease;
      if (
        leaseHook !== null &&
        leaseHook.deviceId === device.deviceId &&
        method === 'POST' &&
        url.pathname.endsWith('/leases')
      ) {
        this.beforeLease = null;
        await leaseHook.run();
      }
      const response = await this.route(device, method, url, body);
      if (this.loseAnswer?.test(`${method} ${url.pathname}`)) {
        this.loseAnswer = null;
        throw new TypeError('fetch failed');
      }
      const afterHook = this.afterCheckpoint;
      if (
        afterHook !== null &&
        afterHook.deviceId === device.deviceId &&
        method === 'POST' &&
        url.pathname.endsWith('/checkpoints') &&
        response.ok
      ) {
        this.afterCheckpoint = null;
        await afterHook.run();
      }
      return response;
    } catch (err) {
      if (err instanceof ApiFail) {
        return json(err.status, {
          success: false,
          error: {
            code: err.code,
            message: err.serverMessage ?? `${err.code} from fake`,
            requestId: 'r',
            ...(err.details ? { details: err.details } : {}),
          },
        });
      }
      throw err;
    }
  };

  /** cleo-nexus T471 and T477: the writes a hold refuses, and the repair that may send them. */
  private assertNotHeld(dev: FakeDevice, method: string, url: URL, init?: RequestInit): void {
    const write = `${method} ${decodeURIComponent(url.pathname)}`;
    const covered = /^(POST .*\/(segments|checkpoints)|(PUT|DELETE) .*\/attachments\/[0-9a-f]+)$/;
    const holdId = new Headers(init?.headers).get('x-cleo-repair-hold');
    if (!covered.test(write)) {
      if (holdId !== null) throw new Error(`the hold id went out on ${write}`);
      return;
    }
    if (this.syncHoldEnforced !== true) return;
    this.holdIds.push({ write, holdId });
    this.onHeldRoute?.(write);
    if (!write.includes(' /v1/streams/project:')) return;
    const hold = typeof this.syncHold === 'object' ? this.syncHold : null;
    if (holdId === null) {
      if (hold?.held !== true) return;
      throw new ApiFail(403, 'E_FORBIDDEN', {
        reason: 'sync-held',
        holdReason: hold.reason,
        since: hold.since,
      });
    }
    if (
      hold?.held !== true ||
      this.repairHold?.holdId !== holdId ||
      this.repairHold.deviceId !== dev.deviceId
    ) {
      throw new ApiFail(403, 'E_FORBIDDEN', { reason: 'repair-hold-invalid' });
    }
  }

  /** PATCH /v1/projects/:id with `syncHold` (cleo-nexus T471, T477). */
  private patchHold(dev: FakeDevice, body: Record<string, unknown>): Response {
    const change = body['syncHold'] as { held: boolean; holdId?: string; since?: string };
    const now = typeof this.syncHold === 'object' ? this.syncHold : null;
    const changed = () => new ApiFail(409, 'E_CONFLICT', { reason: 'sync-hold-changed' });
    if (change.held) {
      const mine =
        this.repairHold?.holdId === change.holdId && this.repairHold?.deviceId === dev.deviceId;
      if (this.repairHold?.holdId === change.holdId && !(mine && now?.held)) throw changed();
      if (!mine) {
        if (now?.held) throw new ApiFail(409, 'E_CONFLICT', { reason: 'sync-held' });
        this.repairHold = { holdId: change.holdId ?? '', deviceId: dev.deviceId };
        this.syncHold = { held: true, reason: 'repair', since: new Date().toISOString() };
      }
    } else {
      if (!now || now.since !== change.since) throw changed();
      this.syncHold = { ...now, held: false };
    }
    return this.ok({ project: { syncHold: this.syncHold } });
  }

  /** Browser sessions the device-code login handed out (better-auth bearers). */
  sessions = new Set<string>();

  /**
   * The device login surface `cleo login nexus` uses (T13100): device code,
   * token, sign-out, E2 (`/v1/whoami`) and E1 (`/v1/devices/enroll`, which
   * registers the device with the keys it sent). `null` for every other
   * request, and for E2/E1 without a session (they then fail as unauthenticated).
   */
  private login(url: URL, init?: RequestInit): Response | null {
    const auth = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
    switch (url.pathname) {
      case '/api/auth/device/code':
        return json(200, {
          device_code: 'dev-code',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://nexus.test/device',
          expires_in: 900,
          interval: 1,
        });
      case '/api/auth/device/token': {
        const session = `sess_${randomBytes(16).toString('hex')}`;
        this.sessions.add(session);
        return json(200, { access_token: session, token_type: 'Bearer', expires_in: 900 });
      }
      case '/api/auth/sign-out':
        this.sessions.delete(auth);
        return json(200, { success: true });
      case '/v1/account/me': {
        const home = this.streams.get(HOME_STREAM);
        return this.ok({
          user: { id: USER, email: 'dev@example.test', name: 'Dev' },
          organizations: [],
          homeStream: home
            ? {
                streamId: HOME_STREAM,
                headSeq: home.headSeq,
                headCheckpointId: home.headCheckpointId,
              }
            : null,
        });
      }
      case '/v1/whoami': {
        const device = [...this.devices.values()].find((d) => d.token === auth);
        if (!this.sessions.has(auth) && !device) return null;
        return this.ok({
          user: { id: USER, email: 'dev@example.test', name: 'Dev' },
          organizations: [],
          credential: device
            ? { kind: 'device', credentialId: null, profile: 'device', scopes: [] }
            : { kind: 'session', credentialId: null, profile: null, scopes: [] },
          device: device
            ? {
                deviceId: device.deviceId,
                name: device.name,
                state: 'active',
                profile: 'device',
                policy: { projectIds: device.projectIds ?? null },
              }
            : null,
        });
      }
      case '/v1/devices/enroll': {
        if (!this.sessions.has(auth)) return null;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const deviceId = String(body['deviceId']);
        const name = String(body['name']);
        const token = `cnx_d1_${randomBytes(32).toString('base64url')}`;
        this.addDevice({
          deviceId,
          name,
          token,
          encryptionPublicKey: String(body['encryptionPublicKey']),
          signingPublicKey: String(body['signingPublicKey']),
        });
        return this.ok(
          {
            device: { deviceId, name, state: 'active', profile: 'device' },
            credential: {
              credentialId: uuidv7(),
              token,
              profile: 'device',
              scopes: ['account:read', 'devices:read', 'projects:read', 'sync:write', 'keys:write'],
              createdAt: NOW,
            },
            created: true,
          },
          201,
        );
      }
      default:
        return null;
    }
  }

  private async blob(method: string, url: URL, init?: RequestInit): Promise<Response> {
    const sha = url.pathname.slice(1);
    const b = this.blobs.get(sha);
    if (!b) return new Response('missing', { status: 404 });
    if (method === 'PUT') {
      // A snapshot uploads as a stream (T14977); read whatever body shape arrives.
      b.bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
      return new Response(null, { status: 200 });
    }
    if (this.failDownloads > 0) {
      this.failDownloads--;
      return new Response('busy', { status: 503 });
    }
    if (!b.bytes) return new Response('missing', { status: 404 });
    return new Response(new Uint8Array(b.bytes), {
      status: 200,
      headers: { 'content-length': String(b.bytes.length) },
    });
  }

  private ok(data: object, status = 200): Response {
    return json(status, { success: true, data, meta: { requestId: 'r' } });
  }

  /** Whether POST /v1/projects stores `initialKey` (cleo-nexus T095). */
  private takesInitialKey(): boolean {
    return this.features?.includes(NEXUS_FEATURE_PROJECT_INITIAL_KEY) === true;
  }

  /** E3 `GET /v1/status`, as far as link reads it. */
  private status(dev: FakeDevice, url: URL): Response {
    if (!this.statusRoute) throw new ApiFail(404, 'E_NOT_FOUND', undefined, 'route not found');
    if (this.statusFailure !== null) throw new ApiFail(this.statusFailure, 'E_INTERNAL');
    const projectId = url.searchParams.get('projectId');
    const visible = projectId !== null && this.registrants.get(projectId) === USER;
    const replicaId = url.searchParams.get('replicaId');
    const full =
      this.statusInFull && projectId !== null && replicaId !== null
        ? { streamId: `project:${projectId}`, s: this.stream(`project:${projectId}`), replicaId }
        : null;
    const retired = this.retirements.get(replicaId ?? '');
    return this.ok({
      serverTime: NOW,
      apiVersion: 'v1',
      ...(this.features ? { features: this.features } : {}),
      user: { id: USER, email: 'dev@example.test', name: 'Dev' },
      credential: { kind: 'device', profile: dev.profile ?? 'device' },
      device: {
        deviceId: dev.deviceId,
        name: dev.name,
        state: 'active',
        profile: dev.profile ?? 'device',
        current: true,
      },
      project:
        projectId === null
          ? null
          : {
              projectId,
              registered: visible,
              organizationId: visible ? ORG : null,
              organizationName: visible ? 'Personal' : null,
              role: visible ? (this.writerProjects.has(projectId) ? 'writer' : 'owner') : null,
              ...(this.syncHold === undefined ? {} : { syncHold: this.syncHold }),
              ...(this.syncHoldEnforced === undefined
                ? {}
                : { syncHoldEnforced: this.syncHoldEnforced }),
            },
      replica: full && {
        replicaId: full.replicaId,
        attached: true,
        attachedElsewhere: false,
        attachedAt: NOW,
        lastSyncAt: NOW,
        presenceAt: NOW,
        retiredAt: retired ? NOW : null,
        successor: retired?.successor ?? null,
      },
      stream: full && {
        streamId: full.streamId,
        headSeq: full.s.headSeq,
        headCheckpointId: full.s.headCheckpointId,
        openConflicts: 0,
        devices: { active: 2, total: 2 },
      },
      checks: full
        ? ['credential.valid', 'device.registered', 'device.active', 'replica.synced'].map(
            (id) => ({ id, ok: true, required: true, detail: 'ok' }),
          )
        : [],
      verdict: 'ok',
    });
  }

  /**
   * POST /v1/projects, with cleo-nexus T095's `initialKey` rules: stored as version 1 in the same
   * call only when the call creates the project (keys:write checked first); a re-registration with a
   * key ignores it while the project has none, answers 200 for the caller's identical version 1, and
   * refuses anything else with 409 `keys-exist`. A server without the feature strips the field.
   */
  private registerProject(dev: FakeDevice, body: Record<string, unknown>): Response {
    this.projectPosts.push(body);
    this.beforeProjectPost?.();
    const projectId = body['projectId'] as string;
    const keyed = this.takesInitialKey();
    const initial = keyed
      ? (body['initialKey'] as { wrappedProjectKey: string } | undefined)
      : undefined;
    const answer = (label: string | null, initialKeyVersion: number | null, status: number) =>
      this.ok(
        {
          project: {
            projectId,
            label,
            encryptedName: null,
            remoteUrl: null,
            organizationId: ORG,
            createdByUserId: this.registrants.get(projectId) ?? null,
            createdAt: NOW,
          },
          streamId: `project:${projectId}`,
          ...(keyed ? { initialKeyVersion } : {}),
        },
        status,
      );
    const label = typeof body['label'] === 'string' ? body['label'] : null;
    const registrant = this.registrants.get(projectId);
    if (registrant !== undefined) {
      if (registrant !== USER) {
        throw new ApiFail(
          409,
          'E_CONFLICT',
          undefined,
          'this project id is registered to another account',
        );
      }
      let initialKeyVersion: number | null = null;
      const keys = this.projectKeys.get(projectId) ?? [];
      if (initial && keys.length > 0) {
        const mine = keys.find((k) => k.keyVersion === 1 && k.userId === USER);
        if (mine?.wrappedProjectKey !== initial.wrappedProjectKey) {
          throw new ApiFail(409, 'E_CONFLICT', { reason: 'keys-exist' });
        }
        initialKeyVersion = 1;
      }
      const kept = label ?? this.projectNames.get(projectId)?.label ?? null;
      this.projectNames.set(projectId, {
        label: kept,
        encryptedName: this.projectNames.get(projectId)?.encryptedName ?? null,
      });
      return answer(kept, initialKeyVersion, 200);
    }
    if (initial && !(dev.scopes ?? ['keys:write']).includes('keys:write')) {
      throw new ApiFail(403, 'E_FORBIDDEN', {
        reason: 'insufficient-scope',
        requiredScope: 'keys:write',
      });
    }
    if (initial && initial.wrappedProjectKey.replace(/=+$/, '') === '') {
      // cleo-nexus #35: an empty or padding-only wrap is a bad request, not a key.
      throw new ApiFail(400, 'E_VALIDATION', undefined, 'initialKey.wrappedProjectKey is empty');
    }
    this.addProject(projectId, {});
    this.projectNames.set(projectId, { label, encryptedName: null });
    // cleo-nexus #35: only the project owner role (org owner or admin) stores initialKey; a member's
    // project is created without it and is one the member writes, not owns.
    const owner = this.orgRole !== 'member';
    if (!owner) this.writerProjects.add(projectId);
    const stored = initial !== undefined && owner;
    if (stored) {
      this.projectKeys.set(projectId, [
        { userId: USER, wrappedProjectKey: initial.wrappedProjectKey, keyVersion: 1 },
      ]);
    }
    this.record(dev, 'project.register', `project:${projectId}`);
    return answer(label, stored ? 1 : null, 201);
  }

  private route(
    dev: FakeDevice,
    method: string,
    url: URL,
    body: Record<string, unknown>,
  ): Response {
    const p = url.pathname;
    const route = `${method} ${p}`;
    let m: RegExpMatchArray | null;

    if (
      this.replicaListingsFail &&
      (route === 'GET /v1/account/home/replicas' ||
        /^GET \/v1\/projects\/[^/]+\/replicas$/.test(route))
    ) {
      throw new ApiFail(503, 'E_UNAVAILABLE');
    }
    if (/^PATCH \/v1\/projects\/[^/]+$/.test(route)) return this.patchHold(dev, body);
    if (route === 'GET /v1/devices') {
      return this.ok({
        devices: [...this.devices.values()].map((d) => ({
          deviceId: d.deviceId,
          name: d.name,
          platform: 'darwin',
          arch: 'arm64',
          cliVersion: '2026.10.1',
          createdAt: NOW,
          lastSeenAt: null,
          state: 'active',
          profile: 'device',
          current: d.deviceId === dev.deviceId,
        })),
        nextCursor: null,
        truncated: false,
      });
    }
    if (route === 'GET /v1/devices/trust') {
      return this.ok({ certificates: this.certificates, revocations: this.revocations });
    }
    m = route.match(/^POST \/v1\/devices\/([^/]+)\/revocations$/);
    if (m) {
      const deviceId = decodeURIComponent(m[1] ?? '');
      const r = body as Omit<DeviceRevocation, 'deviceId'>;
      if (r.signerDeviceId !== dev.deviceId) throw new ApiFail(403, 'E_FORBIDDEN');
      const known = this.certificates.some(
        (c) => c.deviceId === deviceId && c.signingPublicKey === r.signingPublicKey,
      );
      if (!known) throw new ApiFail(404, 'E_NOT_FOUND');
      const message = deviceRevocationMessage({
        userId: USER,
        revokedDeviceId: deviceId,
        revokedSigningPublicKeyHex: Buffer.from(r.signingPublicKey, 'base64').toString('hex'),
        pinsHash: sha256Hex(Buffer.from(revocationPinsCanonical(r.pins), 'utf8')),
        signerDeviceId: dev.deviceId,
      });
      if (
        !verifyEd25519(
          Buffer.from(dev.signingPublicKey, 'base64'),
          message,
          Buffer.from(r.signature, 'base64'),
        )
      ) {
        throw new ApiFail(403, 'E_FORBIDDEN');
      }
      if (!this.revocations.some((x) => x.signature === r.signature)) {
        this.revocations.push({ deviceId, ...r });
      }
      return this.ok({ deviceId, signingPublicKey: r.signingPublicKey });
    }
    m = route.match(/^PUT \/v1\/devices\/([^/]+)\/key$/);
    if (m) {
      const id = decodeURIComponent(m[1] ?? '');
      if (id !== dev.deviceId) throw new ApiFail(403, 'E_FORBIDDEN');
      const record: DeviceCertificateRecord = {
        deviceId: id,
        encryptionPublicKey: dev.encryptionPublicKey,
        signingPublicKey: dev.signingPublicKey,
        keyVersion: body['keyVersion'] as number,
        certificate: body['certificate'] as string,
        live: true,
      };
      this.certificates = [
        ...this.certificates.filter(
          (c) => !(c.deviceId === id && c.keyVersion === record.keyVersion),
        ),
        record,
      ];
      return this.ok({ deviceId: id, keyVersion: record.keyVersion });
    }
    if (route === 'GET /v1/account/keys') throw new ApiFail(404, 'E_NOT_FOUND');
    if (!this.escrowRoutes && route.endsWith(' /v1/account/keys/escrow')) {
      throw new ApiFail(404, 'E_NOT_FOUND', undefined, 'route not found');
    }
    if (route === 'GET /v1/account/keys/escrow') {
      if (!this.escrow) throw new ApiFail(404, 'E_NOT_FOUND', undefined, 'key escrow not found');
      const sealed = sealTo(
        Buffer.from(dev.encryptionPublicKey, 'base64'),
        this.escrow.mk,
        escrowContext(USER, dev.deviceId),
      );
      return this.ok({
        sealedMasterKey: sealed.toString('base64url'),
        keyVersion: this.escrow.keyVersion,
        masterKeyVerifier: this.escrow.verifier,
        deviceId: dev.deviceId,
        updatedAt: this.escrow.updatedAt,
      });
    }
    if (route === 'PUT /v1/account/keys/escrow') {
      this.beforeEscrowPut?.();
      const mk = Buffer.from(body['masterKey'] as string, 'base64url');
      if (mk.length !== 32 || masterKeyVerifier(mk) !== body['masterKeyVerifier']) {
        throw new ApiFail(400, 'E_VALIDATION');
      }
      if (this.escrow) {
        if (this.escrow.mk.equals(mk)) {
          return this.ok({
            keyVersion: this.escrow.keyVersion,
            masterKeyVerifier: this.escrow.verifier,
            updatedAt: this.escrow.updatedAt,
          });
        }
        throw new ApiFail(409, 'E_CONFLICT', { reason: 'escrow-exists' });
      }
      this.escrow = {
        mk,
        keyVersion: body['keyVersion'] as number,
        verifier: body['masterKeyVerifier'] as string,
        updatedAt: NOW,
      };
      this.record(dev, 'keys.escrow', `user:${USER}`);
      return this.ok({
        keyVersion: this.escrow.keyVersion,
        masterKeyVerifier: this.escrow.verifier,
        updatedAt: NOW,
      });
    }
    if (route === 'GET /v1/status') return this.status(dev, url);
    if (route === 'POST /v1/projects') return this.registerProject(dev, body);
    m = route.match(/^POST \/v1\/projects\/([^/]+)\/replicas$/);
    if (m) {
      const projectId = decodeURIComponent(m[1] ?? '');
      const replicaId = body['replicaId'] as string;
      const held = this.replicas.get(projectId);
      if (!held) throw new ApiFail(404, 'E_NOT_FOUND');
      const holder = held.get(replicaId);
      if (holder !== undefined && holder !== dev.deviceId) throw new ApiFail(409, 'E_CONFLICT');
      held.set(replicaId, dev.deviceId);
      return this.ok({ projectId, replicaId, deviceId: dev.deviceId });
    }
    m = route.match(/^PUT \/v1\/projects\/([^/]+)\/replicas\/([^/]+)\/presence$/);
    if (m) {
      return this.ok({
        projectId: decodeURIComponent(m[1] ?? ''),
        replicaId: decodeURIComponent(m[2] ?? ''),
        presenceAt: NOW,
      });
    }
    m = route.match(/^GET \/v1\/projects\/([^/]+)\/keys$/);
    if (m) {
      // The caller's own wraps only, newest first.
      const keys = (this.projectKeys.get(decodeURIComponent(m[1] ?? '')) ?? [])
        .filter((k) => k.userId === USER)
        .sort((x, y) => y.keyVersion - x.keyVersion)
        .map(({ wrappedProjectKey, keyVersion }) => ({ wrappedProjectKey, keyVersion }));
      return this.ok({ keys });
    }
    m = route.match(/^GET \/v1\/projects\/([^/]+)$/);
    if (m) {
      // E14 (T13102): enough of the project detail for the first run's unsynced-backup check.
      const projectId = decodeURIComponent(m[1] ?? '');
      const replicas = this.replicas.get(projectId);
      if (!replicas) throw new ApiFail(404, 'E_NOT_FOUND');
      const s = this.streams.get(`project:${projectId}`);
      return this.ok({
        project: {
          projectId,
          label: this.projectNames.get(projectId)?.label ?? null,
          organizationId: ORG,
        },
        role: 'owner',
        openConflicts: 0,
        replicas: [],
        devices: { active: replicas.size, total: replicas.size },
        truncated: false,
        stream: s
          ? { streamId: s.streamId, headSeq: s.headSeq, headCheckpointId: s.headCheckpointId }
          : null,
      });
    }
    m = route.match(/^PUT \/v1\/projects\/([^/]+)\/keys\/([^/]+)$/);
    if (m) {
      const projectId = decodeURIComponent(m[1] ?? '');
      if (decodeURIComponent(m[2] ?? '') !== USER) throw new ApiFail(403, 'E_FORBIDDEN');
      this.projectKeyPuts.push(body);
      this.beforeProjectKeyPut?.(projectId);
      // cleo-nexus T12860 checks the role before it reads the project's keys.
      if (body['rotate'] === true && this.writerProjects.has(projectId)) {
        throw new ApiFail(
          403,
          'E_FORBIDDEN',
          { reason: 'project-role' },
          'rotating the project key needs the project owner role (organization owners and admins, or a project owner override)',
        );
      }
      // As cleo-nexus does (T12856): a new key version, the first included, is accepted only as a
      // rotation naming the current highest version (T13098). The versions span every user's rows.
      const existing = this.projectKeys.get(projectId) ?? [];
      const max = existing.reduce((acc, k) => Math.max(acc, k.keyVersion), 0);
      const kv = body['keyVersion'] as number;
      const atVersion = existing.filter((k) => k.keyVersion === kv);
      if (body['rotate'] === true) {
        if (kv !== max + 1 || body['expectedMax'] !== max) {
          throw new ApiFail(409, 'E_CONFLICT', { reason: 'rotation-stale', max });
        }
        // Every fake caller is a device credential (cleo-nexus T12877 + #33): it may create only
        // v1, and only of a project its own user registered.
        if (max > 0) {
          throw new ApiFail(
            403,
            'E_FORBIDDEN',
            { reason: 'session-required' },
            'rotating the project key needs a signed-in session',
          );
        }
        if ((this.registrants.get(projectId) ?? USER) !== USER) {
          throw new ApiFail(
            403,
            'E_FORBIDDEN',
            { reason: 'not-registrant' },
            "only the project's registrant may create its first key from a device; use a signed-in session",
          );
        }
      } else if (atVersion.length === 0) {
        throw new ApiFail(
          409,
          'E_CONFLICT',
          { reason: kv === max + 1 ? 'rotation-required' : 'key-version-gap', max },
          max === 0 ? 'the first project key version must be 1, as a rotation' : undefined,
        );
      } else if (atVersion.some((k) => k.userId !== USER)) {
        // Only the user who created a version may add to it.
        throw new ApiFail(409, 'E_CONFLICT', { reason: 'key-version-not-creator', max });
      }
      // Insert-only per (project, user, version).
      if (atVersion.some((k) => k.userId === USER)) {
        throw new ApiFail(409, 'E_CONFLICT', { reason: 'keys-exist' });
      }
      this.projectKeys.set(projectId, [
        ...existing,
        { userId: USER, wrappedProjectKey: body['wrappedProjectKey'] as string, keyVersion: kv },
      ]);
      return this.ok({ projectId, keyVersion: kv });
    }
    if (route === 'GET /v1/projects') {
      return this.ok({
        projects: [...this.replicas].map(([projectId, replicas]) => {
          const s = this.streams.get(`project:${projectId}`);
          const names = this.projectNames.get(projectId);
          return {
            projectId,
            label: names?.label ?? null,
            encryptedName: names?.encryptedName ?? null,
            remoteUrl: null,
            organizationId: ORG,
            organizationName: 'Personal',
            createdByUserId: USER,
            createdAt: NOW,
            role: 'owner',
            streamId: `project:${projectId}`,
            headSeq: s?.headSeq ?? 0,
            headCheckpointId: s?.headCheckpointId ?? null,
            openConflicts: 0,
            replicas: [...replicas].map(([replicaId, deviceId]) => ({
              projectId,
              replicaId,
              deviceId,
              deviceName: this.devices.get(deviceId)?.name ?? 'device',
              attachedAt: NOW,
              lastSyncAt: null,
              presence: null,
              presenceAt: null,
            })),
            replicasTruncated: false,
          };
        }),
        nextCursor: null,
        truncated: false,
      });
    }
    if (route === 'GET /v1/account/activity') {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 50), this.activityPageSize);
      const before = url.searchParams.get('before');
      const events = [...this.activity]
        .reverse()
        .filter((e) => before === null || e.id < Number(before))
        .slice(0, limit);
      return this.ok({
        events,
        nextBefore: events.length === limit ? (events.at(-1)?.id ?? null) : null,
      });
    }
    if (route === 'POST /v1/blobs/presign') {
      const sha = body['sha256'] as string;
      const size = body['sizeBytes'] as number;
      const existing = this.blobs.get(sha);
      if (existing?.verified) {
        return this.ok({
          alreadyPresent: true,
          uploadUrl: null,
          uploadHeaders: null,
          expiresAt: null,
        });
      }
      this.blobs.set(sha, existing ?? { size, bytes: null, verified: false });
      return this.ok({
        alreadyPresent: false,
        uploadUrl: `${BLOB_HOST}/${sha}`,
        uploadHeaders: { 'x-amz-checksum-sha256': Buffer.from(sha, 'hex').toString('base64') },
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      });
    }
    m = route.match(/^POST \/v1\/blobs\/([0-9a-f]{64})\/complete$/);
    if (m) {
      const sha = m[1] ?? '';
      const b = this.blobs.get(sha);
      if (!b) throw new ApiFail(404, 'E_NOT_FOUND');
      if (!b.bytes) throw new ApiFail(409, 'E_BLOB_MISSING');
      if (b.bytes.length !== b.size || sha256Hex(b.bytes) !== sha) {
        throw new ApiFail(409, 'E_BLOB_INTEGRITY');
      }
      b.verified = true;
      return this.ok({ sha256: sha, verified: true });
    }
    m = p.match(/^\/v1\/streams\/([^/]+)(\/.*)?$/);
    if (m) {
      return this.streamRoute(dev, method, decodeURIComponent(m[1] ?? ''), m[2] ?? '', url, body);
    }
    throw new ApiFail(404, 'E_NOT_FOUND');
  }

  private streamRoute(
    dev: FakeDevice,
    method: string,
    streamId: string,
    rest: string,
    url: URL,
    body: Record<string, unknown>,
  ): Response {
    const s = this.stream(streamId);
    const route = `${method} ${rest}`;
    let m: RegExpMatchArray | null;
    if (route === 'GET ') {
      return this.ok({
        streamId,
        kind: s.kind,
        headSeq: s.headSeq,
        headCheckpointId: s.headCheckpointId,
        // As the server keeps it: 0, raised to each appended segment's schemaVersion.
        ...(this.reportMaxSchemaVersion
          ? { maxSchemaVersion: Math.max(0, ...s.segments.map((x) => x.schemaVersion)) }
          : {}),
      });
    }
    if (route === 'POST /segments') {
      // The server parses the contract (with the txnDeltas sum check) and verifies the signature
      // under the domain the metadata picks (segment/v2, or v3 with txnDeltas).
      const parsed = AppendSegmentRequest.safeParse(body);
      if (!parsed.success) throw new ApiFail(400, 'E_VALIDATION');
      const req = parsed.data;
      if (req.deviceId !== dev.deviceId) throw new ApiFail(403, 'E_FORBIDDEN');
      if (req.schemaVersion > this.maxSchemaVersion) throw new ApiFail(422, 'E_SCHEMA_AHEAD');
      const signed = segmentSigningMessage({
        streamId,
        replicaId: req.replicaId,
        deviceId: dev.deviceId,
        replicaSeq: req.replicaSeq,
        segmentHash: req.segmentHash,
        metaHash: segmentMetaHash(req),
        version: segmentSigningVersion(req),
      });
      if (
        !verifyEd25519(
          Buffer.from(dev.signingPublicKey, 'base64'),
          signed,
          Buffer.from(req.signature, 'base64'),
        )
      ) {
        throw new ApiFail(403, 'E_FORBIDDEN', { reason: 'bad-segment-signature' });
      }
      const replicaId = req.replicaId;
      const retired = this.retirements.get(replicaId);
      if (retired && req.replicaSeq > (retired.lastReplicaSeq ?? -1)) {
        throw new ApiFail(409, 'E_CONFLICT', { reason: 'replica-retired', ...retired });
      }
      const dup = s.segments.find(
        (x) => x.replicaId === replicaId && x.segmentHash === body['segmentHash'],
      );
      if (dup) return this.ok({ streamId, seq: dup.seq, duplicate: true });
      if (s.kind === 'project') {
        const attached = this.replicas.get(streamId.slice('project:'.length))?.get(replicaId);
        if (!attached || attached !== dev.deviceId) throw new ApiFail(403, 'E_FORBIDDEN');
      }
      const last = s.segments.filter((x) => x.replicaId === replicaId).at(-1);
      const expected = last ? last.replicaSeq + 1 : 0;
      if (body['replicaSeq'] !== expected) {
        throw new ApiFail(409, 'E_CONFLICT', { expected, got: body['replicaSeq'] as number });
      }
      s.headSeq += 1;
      s.segments.push({
        seq: s.headSeq,
        replicaId,
        deviceId: dev.deviceId,
        replicaSeq: expected,
        segmentHash: body['segmentHash'] as string,
        schemaVersion: body['schemaVersion'] as number,
        opCount: body['opCount'] as number,
        hlcMin: body['hlcMin'] as string,
        hlcMax: body['hlcMax'] as string,
        deltas: body['deltas'] as TableDeltas,
        txnDeltas: req.txnDeltas ?? null,
        signature: body['signature'] as string,
        ciphertext: (body['ciphertext'] as string | undefined) ?? null,
        blobSha256: (body['blobSha256'] as string | undefined) ?? null,
        receivedAt: this.now().toISOString(),
      });
      this.record(dev, 'segment.append', streamId);
      return this.ok({ streamId, seq: s.headSeq, duplicate: false }, 201);
    }
    if (route === 'GET /segments') {
      const after = Number(url.searchParams.get('after') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const rows = s.segments.filter((x) => x.seq > after).slice(0, limit);
      return this.ok({
        streamId,
        segments: rows,
        head: s.headSeq,
        nextAfter: rows.at(-1)?.seq ?? after,
      });
    }
    if (route === 'POST /checkpoints') {
      if (body['deviceId'] !== dev.deviceId) throw new ApiFail(403, 'E_FORBIDDEN');
      const parsedManifest = Manifest.safeParse(body['manifest']);
      if (!parsedManifest.success) throw new ApiFail(400, 'E_VALIDATION');
      const manifest = parsedManifest.data;
      const signed = checkpointSigningMessage({
        streamId,
        checkpointId: body['checkpointId'] as string,
        parentCheckpointId: (body['parentCheckpointId'] as string | null) ?? null,
        replicaId: body['replicaId'] as string,
        deviceId: dev.deviceId,
        coversSeq: body['coversSeq'] as number,
        manifestHash: manifestHash(manifest),
        replicasHash: replicasHash(body['replicas'] as ReplicaHeads),
        blobSha256: body['blobSha256'] as string,
        sizeBytes: body['sizeBytes'] as number,
        version: manifestVersion(manifest),
      });
      if (
        !verifyEd25519(
          Buffer.from(dev.signingPublicKey, 'base64'),
          signed,
          Buffer.from(body['signature'] as string, 'base64'),
        )
      ) {
        throw new ApiFail(403, 'E_FORBIDDEN', { reason: 'bad-checkpoint-signature' });
      }
      // As the server does: the same checkpoint again (id and signature) answers the stored one.
      const again = s.checkpoints.find((c) => c.checkpointId === body['checkpointId']);
      if (again && again.signature === body['signature']) return this.ok({ checkpoint: again });
      const refuse = this.refuseCheckpoint.shift();
      if (refuse === 'authoritative-omitted') {
        // As the server words a list a child left out (cleo-nexus #45).
        throw new ApiFail(409, 'E_MANIFEST_ACCOUNTING', {
          verdict: {
            ok: false,
            code: 'E_MANIFEST_ACCOUNTING',
            findings: [{ reason: 'authoritative-omitted', table: 'tasks_task_work_history' }],
          },
        });
      }
      if (refuse === 'E_STREAM_VERSION') {
        // As the server words its v3 ratchet refusal.
        throw new ApiFail(409, refuse, {
          verdict: {
            ok: false,
            code: 'E_STREAM_VERSION',
            reason: 'stream-v3',
            parentVersion: 3,
            nextVersion: 2,
          },
        });
      }
      if (refuse !== undefined) throw new ApiFail(409, refuse);
      const parentId = (body['parentCheckpointId'] as string | null) ?? null;
      if (parentId !== s.headCheckpointId) {
        throw new ApiFail(409, 'E_LINEAGE', {
          headCheckpointId: s.headCheckpointId,
          parentCheckpointId: parentId,
        });
      }
      const parent = parentId ? s.checkpoints.find((c) => c.checkpointId === parentId) : undefined;
      const coversSeq = body['coversSeq'] as number;
      const fromSeq = parent?.coversSeq ?? 0;
      if (coversSeq < fromSeq || coversSeq > s.headSeq) throw new ApiFail(400, 'E_VALIDATION');
      const expected: ReplicaHeads = {};
      for (const x of s.segments.filter((y) => y.seq <= coversSeq)) {
        expected[x.replicaId] = { deviceId: x.deviceId, lastReplicaSeq: x.replicaSeq };
      }
      if (replicasCanonical(expected) !== replicasCanonical(body['replicas'] as ReplicaHeads)) {
        throw new ApiFail(400, 'E_VALIDATION', { expected });
      }
      const blob = this.blobs.get(body['blobSha256'] as string);
      if (!blob?.verified) throw new ApiFail(409, 'E_BLOB_MISSING');
      if (blob.size !== body['sizeBytes']) throw new ApiFail(400, 'E_VALIDATION');
      // The exact rule of journal spec §2.11 (cleo-nexus checkManifestV3): a v2 manifest is the v3
      // one with empty lists, a v2 segment one transaction; after a v3 checkpoint a v2 one is refused.
      const window = s.segments.filter((x) => x.seq > fromSeq && x.seq <= coversSeq);
      const parentPending = new Set((parent?.manifest.pending ?? []).map(txnRefKey));
      const verdict = checkManifestV3({
        parent: parent?.manifest ?? null,
        next: manifest,
        window: windowOf(
          txnsOf(window),
          window.map((x) => ({ seq: x.seq, schemaVersion: x.schemaVersion })),
        ),
        parentPending: txnsOf(s.segments.filter((x) => x.seq <= fromSeq)).filter((t) =>
          parentPending.has(txnRefKey(t.ref)),
        ),
        voidedBefore: s.voided,
        maxAcceptedSchemaVersion: this.maxSchemaVersion,
        // As the server does (T13777): listed tables any segment at or below coversSeq declared.
        journaledTables: (manifest.snapshotAuthoritative ?? []).filter((t) =>
          s.segments.some((x) => x.seq <= coversSeq && Object.hasOwn(x.deltas, t)),
        ),
      });
      // An older server reconciled the vault's file and database keys like any table.
      const legacyFindings = this.snapshotAuthoritativeKeys
        ? []
        : Object.keys(manifest.tables)
            .filter(isSnapshotAuthoritativeKey)
            .filter((k) => {
              const d = sumDeltas(window.map((x) => x.deltas))[k] ?? { created: 0, deleted: 0 };
              const parentRows = parent?.manifest.tables[k]?.rows ?? 0;
              return parent && manifest.tables[k]?.rows !== parentRows + d.created - d.deleted;
            });
      if (verdict.ok && legacyFindings.length > 0) {
        throw new ApiFail(409, 'E_REGRESSION', { tables: legacyFindings });
      }
      if (!verdict.ok) {
        this.record(dev, `checkpoint.refused.${verdict.code}`, streamId);
        throw new ApiFail(verdict.code === 'E_SCHEMA_AHEAD' ? 422 : 409, verdict.code, {
          verdict,
        });
      }
      const meant = (body['meansToDrop'] as string[] | undefined) ?? [];
      if (body['meansToDrop'] !== undefined) this.meantDrops.push([...meant].sort());
      const ownParent =
        parent?.replicaId === body['replicaId'] && parent?.deviceId === dev.deviceId;
      if (this.refuseDrops && parent && !ownParent) {
        const listed = manifest.snapshotAuthoritative ?? [];
        const shrunk = Object.entries(parent.manifest.tables)
          .filter(([k]) => isSnapshotAuthoritativeKey(k) || listed.includes(k))
          .filter(([k, e]) => (manifest.tables[k]?.rows ?? 0) < e.rows && !meant.includes(k))
          .map(([key]) => key);
        if (shrunk.length > 0) {
          // As Cleo Nexus words it (its T544).
          throw new ApiFail(
            409,
            'E_REGRESSION',
            {
              refusal: 'snapshot-drops',
              shrunk,
              fix: {
                text: 'The newest snapshot has more than this one. This one was not stored, so nothing is lost.',
                command: 'cleo cloud status',
              },
            },
            `another copy of the project made the newest snapshot, and this one has less of ${shrunk.join(', ')}`,
          );
        }
      }
      const cp: Checkpoint = {
        checkpointId: body['checkpointId'] as string,
        streamId,
        parentCheckpointId: parentId,
        replicaId: body['replicaId'] as string,
        deviceId: dev.deviceId,
        coversSeq,
        manifest,
        replicas: body['replicas'] as ReplicaHeads,
        blobSha256: body['blobSha256'] as string,
        sizeBytes: body['sizeBytes'] as number,
        signature: body['signature'] as string,
        endorsements: [],
        createdAt: new Date(Date.parse(NOW) + s.checkpoints.length * 1000).toISOString(),
      };
      s.checkpoints.push(cp);
      s.headCheckpointId = cp.checkpointId;
      s.voided = nextVoidedSet(s.voided, manifest.voided ?? [], manifest.revived ?? []);
      this.record(dev, 'checkpoint.create', streamId);
      return this.ok({ checkpoint: cp }, 201);
    }
    if (route === 'GET /checkpoints') {
      return this.ok({ checkpoints: [...s.checkpoints].reverse() });
    }
    m = route.match(/^GET \/checkpoints\/([^/]+)\/download$/);
    if (m) {
      const cp = s.checkpoints.find((c) => c.checkpointId === m?.[1]);
      if (!cp) throw new ApiFail(404, 'E_NOT_FOUND');
      // As cleo-nexus answers for a bundle its object store lost (T16798).
      if (!this.blobs.get(cp.blobSha256)?.bytes) throw new ApiFail(424, 'E_BLOB_MISSING');
      return this.ok({
        url: `${BLOB_HOST}/${cp.blobSha256}`,
        sha256: cp.blobSha256,
        sizeBytes: cp.sizeBytes,
        expiresInSeconds: 300,
      });
    }
    m = route.match(/^POST \/replicas\/([^/]+)\/retirements$/);
    if (m) {
      // As cleo-nexus T123: never below what it holds, one per replica.
      const replicaId = m[1] ?? '';
      const lastReplicaSeq = body['lastReplicaSeq'] as number | null;
      const successor = body['successor'] as string;
      const stored = this.retirements.get(replicaId);
      if (stored && (stored.successor !== successor || stored.lastReplicaSeq !== lastReplicaSeq)) {
        throw new ApiFail(409, 'E_CONFLICT', { reason: 'retired', ...stored });
      }
      const head = s.segments.filter((x) => x.replicaId === replicaId).at(-1)?.replicaSeq;
      if (head !== undefined && (lastReplicaSeq === null || lastReplicaSeq < head)) {
        throw new ApiFail(409, 'E_CONFLICT', { reason: 'retire-below-head', head });
      }
      this.retirements.set(replicaId, { successor, lastReplicaSeq });
      return this.ok({
        retirement: {
          streamId,
          replicaId,
          successor,
          lastReplicaSeq,
          signerDeviceId: dev.deviceId,
          txnId: body['txnId'],
          signature: body['signature'],
          retiredAt: NOW,
        },
      });
    }
    if (route === 'POST /leases') {
      const role = body['role'] as string;
      const replicaId = body['replicaId'] as string;
      const key = `${streamId}|${role}`;
      const now = this.now();
      const held = this.leases.get(key);
      const live = held !== undefined && held.expiresAt > now && held.replicaId !== replicaId;
      if (live && body['force'] !== true) {
        throw new ApiFail(409, 'E_LEASE_HELD', {
          replicaId: held.replicaId,
          expiresAt: held.expiresAt.toISOString(),
        });
      }
      const renew = held !== undefined && held.replicaId === replicaId && held.expiresAt > now;
      const lease: FakeLease = {
        streamId,
        role,
        leaseId: renew ? held.leaseId : uuidv7(),
        replicaId,
        expiresAt: new Date(now.getTime() + (body['ttlSeconds'] as number) * 1000),
        forkedFromReplicaId: live ? held.replicaId : null,
        deviceId: dev.deviceId,
        acquiredAt: renew ? held.acquiredAt : now.toISOString(),
      };
      this.leases.set(key, lease);
      if (!renew) this.record(dev, live ? 'lease.force_take' : 'lease.acquire', streamId);
      const { deviceId: _d, acquiredAt: _a, ...wire } = lease;
      return this.ok({ lease: { ...wire, expiresAt: lease.expiresAt.toISOString() } });
    }
    m = route.match(/^DELETE \/leases\/([a-z]+)$/);
    if (m) {
      const key = `${streamId}|${m[1]}`;
      const held = this.leases.get(key);
      if (!held || held.replicaId !== url.searchParams.get('replicaId')) {
        throw new ApiFail(404, 'E_NOT_FOUND');
      }
      this.leases.delete(key);
      this.record(dev, 'lease.release', streamId);
      return this.ok({ released: m[1] ?? '' });
    }
    m = route.match(/^(GET|PUT|DELETE) \/attachments\/([0-9a-f]{64})$/);
    if (m && this.attachmentRoutes) {
      const key = `${streamId}|${m[2] ?? ''}`;
      if (m[1] === 'DELETE') return this.ok({ deleted: this.attachments.delete(key) });
      if (m[1] === 'PUT') {
        const created = !this.attachments.has(key);
        if (created) {
          this.attachments.set(key, {
            blobSha256: body['blobSha256'] as string,
            sizeBytes: body['sizeBytes'] as number,
          });
        }
        return this.ok({ ...this.attachments.get(key), created });
      }
      const a = this.attachments.get(key);
      return this.ok({
        download: a
          ? {
              url: `${BLOB_HOST}/${a.blobSha256}`,
              sha256: a.blobSha256,
              sizeBytes: a.sizeBytes,
              expiresInSeconds: 300,
            }
          : null,
      });
    }
    if (route === 'GET /leases') {
      const now = this.now();
      return this.ok({
        leases: [...this.leases.values()]
          .filter((l) => l.streamId === streamId && l.expiresAt > now)
          .map((l) => ({ ...l, expiresAt: l.expiresAt.toISOString() })),
      });
    }
    throw new ApiFail(404, 'E_NOT_FOUND');
  }
}

// ---------------------------------------------------------------------------
// Machines (one CLEO home, device store and project copy each)
// ---------------------------------------------------------------------------

interface Machine {
  name: string;
  deviceId: string;
  replicaId: string;
  home: string;
  configHome: string;
  root: string;
  devices: NexusDeviceStore;
  sessions: FileNexusTokenStore;
  state: NexusVaultState;
  token: string;
  keys: { encryption: KeyPair; signing: KeyPair };
}

let base: string;
let fake: FakeNexus;
let saved: Record<string, string | undefined>;
const ENV_KEYS = [
  'CLEO_NEXUS_API_URL',
  NEXUS_DEVICE_ENV,
  'CLEO_HOME',
  'CLEO_DIR',
  'CLEO_CONFIG_HOME',
];

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-vault-'));
  fake = new FakeNexus();
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env[NEXUS_DEVICE_ENV] = '1';
});

afterEach(() => {
  importHooks.beforeImport = null;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(base, { recursive: true, force: true });
});

const b64 = (b: Buffer) => b.toString('base64');

async function machine(name: string, deviceId: string, replicaId: string): Promise<Machine> {
  const home = path.join(base, name, 'cleo-home');
  const configHome = path.join(base, name, 'config');
  const root = path.join(base, name, 'proj');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(configHome, { recursive: true });
  const devices = new NexusDeviceStore(path.join(home, 'nexus-device.json'), {
    cleoHome: home,
    lockWaitMs: 10_000,
  });
  const sessions = new FileNexusTokenStore(path.join(home, 'nexus-credentials.json'));
  const token = `cnx_d1_${randomBytes(32).toString('base64url')}`;
  const encryption = generateX25519();
  const signing = generateEd25519();
  await devices.update((tx) => {
    tx.set(
      API,
      USER,
      applyEnrolment(
        tx.get(API, USER),
        new NexusDeviceEnrolment({
          deviceId,
          keys: {
            encryption: {
              publicKey: b64(encryption.publicKey),
              privateKey: b64(encryption.privateKey),
            },
            signing: { publicKey: b64(signing.publicKey), privateKey: b64(signing.privateKey) },
          },
          credential: {
            credentialId: uuidv7(),
            token,
            profile: 'device',
            scopes: ['account:read', 'devices:read', 'projects:read', 'sync:write', 'keys:write'],
            createdAt: NOW,
          },
        }),
      ),
    );
  });
  fake.addDevice({
    deviceId,
    name: `${name}-laptop`,
    token,
    encryptionPublicKey: b64(encryption.publicKey),
    signingPublicKey: b64(signing.publicKey),
  });
  return {
    name,
    deviceId,
    replicaId,
    home,
    configHome,
    root,
    devices,
    sessions,
    state: new NexusVaultState(path.join(home, 'nexus-vault.json')),
    token,
    keys: { encryption, signing },
  };
}

/**
 * A machine whose device came from `cleo login nexus` itself (T13100), not
 * from a seeded credential: the login enrols it and sets up the account key.
 */
async function loginMachine(
  name: string,
  replicaId: string,
): Promise<{ m: Machine; login: NexusLoginResult }> {
  const home = path.join(base, name, 'cleo-home');
  const configHome = path.join(base, name, 'config');
  const root = path.join(base, name, 'proj');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(configHome, { recursive: true });
  const devices = new NexusDeviceStore(path.join(home, 'nexus-device.json'), {
    cleoHome: home,
    lockWaitMs: 10_000,
  });
  const sessions = new FileNexusTokenStore(path.join(home, 'nexus-credentials.json'));
  const state = new NexusVaultState(path.join(home, 'nexus-vault.json'));
  process.env['CLEO_HOME'] = home;
  process.env['CLEO_CONFIG_HOME'] = configHome;
  const login = await loginToNexusDevice({
    apiUrl: API,
    fetch: fake.fetch,
    deviceStore: devices,
    store: sessions,
    vaultState: state,
    cliVersion: '2026.10.2-test',
    pollSleep: async () => {},
  });
  const deviceId = login.device?.deviceId ?? '';
  const keys = (await devices.get(API, USER))?.unseal().keys;
  const registered = fake.devices.get(deviceId);
  if (!keys || !registered) throw new Error('fixture: the login did not enrol the device');
  const pair = (kp: { publicKey: string; privateKey: string }): KeyPair => ({
    publicKey: Buffer.from(kp.publicKey, 'base64'),
    privateKey: Buffer.from(kp.privateKey, 'base64'),
  });
  return {
    m: {
      name,
      deviceId,
      replicaId,
      home,
      configHome,
      root,
      devices,
      sessions,
      state,
      token: registered.token,
      keys: { encryption: pair(keys.encryption), signing: pair(keys.signing) },
    },
    login,
  };
}

/** Run `fn` with `m`'s CLEO home, config home and project active. */
async function on<T>(m: Machine, fn: () => Promise<T>): Promise<T> {
  // Each call stands for one CLI process: no database handle survives it.
  _resetDualScopeDbCache();
  process.env['CLEO_HOME'] = m.home;
  process.env['CLEO_CONFIG_HOME'] = m.configHome;
  process.env['CLEO_DIR'] = path.join(m.root, '.cleo');
  return fn();
}

function vopts(m: Machine, extra: Record<string, unknown> = {}) {
  return {
    apiUrl: API,
    fetch: fake.fetch,
    deviceStore: m.devices,
    store: m.sessions,
    vaultState: m.state,
    projectRoot: m.root,
    ...extra,
  };
}

/** A project with a real `.cleo/cleo.db`: syncing, credential, secret and machine-local tables. */
function seedProject(m: Machine, tasks: number): void {
  const cleo = path.join(m.root, '.cleo');
  fs.mkdirSync(cleo, { recursive: true });
  fs.writeFileSync(path.join(cleo, 'project-id'), `${LOCAL_PROJECT}\n`);
  fs.writeFileSync(
    path.join(cleo, 'project-info.json'),
    JSON.stringify({ projectId: LOCAL_PROJECT, name: 'demo' }),
  );
  const db = new DatabaseSync(path.join(cleo, 'cleo.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT, file_path TEXT);
    CREATE TABLE brain_observations (id TEXT PRIMARY KEY, narrative TEXT);
    CREATE TABLE tasks_sessions (id TEXT PRIMARY KEY, owner_auth_token TEXT);
    CREATE TABLE tasks_agent_credentials (id TEXT PRIMARY KEY, api_key_encrypted TEXT);
    CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, device_id TEXT);
  `);
  const ins = db.prepare('INSERT INTO tasks_tasks VALUES (?, ?, ?)');
  for (let i = 0; i < tasks; i++) ins.run(`T${i}`, `task ${i}`, `${m.root}/src/t${i}.ts`);
  db.prepare('INSERT INTO brain_observations VALUES (?, ?)').run(
    'O1',
    `edited ${m.root}/src/app.ts`,
  );
  db.prepare('INSERT INTO tasks_sessions VALUES (?, ?)').run('S1', 'OWNER-TOKEN-SECRET');
  db.prepare('INSERT INTO tasks_agent_credentials VALUES (?, ?)').run('C1', 'API-KEY-SECRET');
  db.prepare('INSERT INTO _sync_replica VALUES (?, ?)').run(`local-${m.name}`, m.deviceId);
  db.close();
}

/** This project's link to the fake server, attached from `m`'s device. */
function link(m: Machine, remoteProjectId = REMOTE_PROJECT, localProjectId = LOCAL_PROJECT): void {
  fs.mkdirSync(path.join(m.root, '.cleo'), { recursive: true });
  fs.writeFileSync(
    path.join(m.root, '.cleo', 'nexus-link.json'),
    JSON.stringify({
      version: 1,
      links: {
        [API]: {
          apiUrl: API,
          localProjectId,
          remoteProjectId,
          organizationId: ORG,
          label: 'demo',
          streamId: `project:${remoteProjectId}`,
          linkedAt: NOW,
          replicaId: m.replicaId,
          nexusDeviceId: m.deviceId,
          attachedAt: NOW,
        },
      },
    }),
  );
}

/** The first run's link step for machine `m`: the binding `cleo project link` would write. */
function linkStep(m: Machine) {
  return async () => {
    link(m);
    return {
      link: {
        apiUrl: API,
        localProjectId: LOCAL_PROJECT,
        remoteProjectId: REMOTE_PROJECT,
        organizationId: ORG,
        label: 'demo',
        streamId: STREAM,
        linkedAt: NOW,
        replicaId: m.replicaId,
        nexusDeviceId: m.deviceId,
        attachedAt: NOW,
      },
      alreadyLinked: false,
      linkPath: path.join(m.root, '.cleo', 'nexus-link.json'),
      replica: {
        replicaId: m.replicaId,
        deviceId: m.deviceId,
        reboundFrom: null,
        presenceAt: NOW,
      },
      attachError: null,
      warnings: [],
    };
  };
}

function sql<T>(m: Machine, query: string, ...params: Array<string | number>): T[] {
  const db = new DatabaseSync(path.join(m.root, '.cleo', 'cleo.db'));
  try {
    return db.prepare(query).all(...params) as T[];
  } finally {
    db.close();
  }
}

function exec(m: Machine, statement: string): void {
  const db = new DatabaseSync(path.join(m.root, '.cleo', 'cleo.db'));
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

const taskCount = (m: Machine) =>
  sql<{ n: number }>(m, 'SELECT COUNT(*) AS n FROM tasks_tasks')[0]?.n ?? -1;

async function failure(p: Promise<object>): Promise<NexusAccountError> {
  const err = await p.then(
    () => null,
    (e: Error) => e,
  );
  expect(err).toBeInstanceOf(NexusAccountError);
  return err as NexusAccountError;
}

/** Device A has pushed the project once (genesis); B is enrolled with an empty CLEO home. */
async function twoMachines(): Promise<{ a: Machine; b: Machine }> {
  const a = await machine('a', DEVICE_A, REPLICA_A);
  const b = await machine('b', DEVICE_B, REPLICA_B);
  fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A, [REPLICA_B]: DEVICE_B });
  seedProject(a, 5);
  link(a);
  return { a, b };
}

/** The account signs the device out: its key stays certified, but is no longer live. */
function signOut(m: Machine): void {
  fake.certificates = fake.certificates.map((c) =>
    c.deviceId === m.deviceId ? { ...c, live: false } : c,
  );
}

/** Append one segment signed by `m`; its content is no transaction. */
async function tail(m: Machine, replicaSeq: number, projectId = REMOTE_PROJECT): Promise<void> {
  const hlc = `${String(Date.now()).padStart(13, '0')}-000000-${m.replicaId}`;
  const escrow = fake.escrow;
  const wrap = fake.projectKeys.get(projectId)?.[0];
  if (!escrow || !wrap) throw new Error('fixture: no keys');
  await new Journal({
    http: new Http({ baseUrl: API, token: m.token, deviceId: m.deviceId, fetch: fake.fetch }),
    streamId: `project:${projectId}`,
    replicaId: m.replicaId,
    deviceId: m.deviceId,
    signing: m.keys.signing,
    key: unwrapProjectKey(escrow.mk, wrap.wrappedProjectKey, projectId, wrap.keyVersion),
    fetch: fake.fetch,
  }).push(replicaSeq, Buffer.from('{"tail":true}'), {
    opCount: 1,
    hlcMin: hlc,
    hlcMax: hlc,
    deltas: { tasks_tasks: { created: 1, deleted: 0 } },
    schemaVersion: SYNC_SCHEMA_VERSION,
  });
}
const lastSeq = (m: Machine) =>
  fake
    .stream(STREAM)
    .segments.filter((x) => x.replicaId === m.replicaId)
    .at(-1)?.replicaSeq ?? -1;

/** B restores the project onto its machine and attaches its own replica. */
async function restoreOntoB(b: Machine, beforeRelink?: () => void) {
  const relinked: string[] = [];
  const result = await on(b, () =>
    restoreNexusVault(
      vopts(b, {
        mode: 'restore',
        projectId: REMOTE_PROJECT,
        into: b.root,
        relink: async (root: string) => {
          relinked.push(root);
          beforeRelink?.();
          link(b);
          return [];
        },
      }),
    ),
  );
  return { result, relinked };
}

/** Run `fn` with what v2026.12.30 put in a snapshot: saves, goals (`rows`), the goal folders, format 3. */
async function asRelease30<T>(fn: () => Promise<T>, rows = true): Promise<T> {
  const names = DEVICE_ONLY_TABLES.project as string[];
  const kept = rows ? names.splice(0) : [];
  const dirs = PROJECT_SHARED_RULES.excludedDirs as Record<string, string>;
  const folders = { ...dirs };
  delete dirs['goals'];
  delete dirs['goals-archive'];
  const entries = (rows ? ['tasks_saved_records', 'tasks_goal'] : []).map((table) => {
    const c = classifyTable('project', table);
    if (c.kind !== 'entry') throw new Error(`fixture: ${table} has no entry`);
    return c.entry;
  });
  for (const e of entries) Object.assign(e, { class: 'portable-personal' });
  recordedFormat.value = 3;
  try {
    return await fn();
  } finally {
    names.push(...kept);
    Object.assign(dirs, folders);
    for (const e of entries) Object.assign(e, { class: 'local-only' });
    recordedFormat.value = undefined;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('cloud vault push (lineage, regression rule)', () => {
  it('a: the first push creates a genesis snapshot; a repeat push is up-to-date', async () => {
    const { a } = await twoMachines();
    const first = await on(a, () => pushNexusVault(vopts(a)));
    expect(first.status).toBe('pushed');
    expect(first.scope).toBe('project');
    expect(first.streamId).toBe(STREAM);
    expect(first.parentCheckpointId).toBeNull();
    expect(first.deltaSegmentSeq).toBeNull();
    expect(first.forked).toBe(false);
    // The lease is handed back once the push is done (T12971).
    expect(first.lease).toBeNull();
    expect(fake.leases.size).toBe(0);
    expect(first.snapshot?.deviceName).toBe('a-laptop');
    const cp = fake.stream(STREAM).checkpoints[0];
    expect(cp?.parentCheckpointId).toBeNull();
    // Only syncing, non-secret tables are in the plaintext manifest.
    // (plus the plain-file inventory, T12969, the format record, T13034, and the authored digest, T13850).
    expect(Object.keys(cp?.manifest.tables ?? {}).sort()).toEqual([
      'brain_observations',
      'tasks_sessions',
      'tasks_tasks',
      'zz_vault_authored',
      'zz_vault_files',
      'zz_vault_format',
    ]);
    expect(cp?.manifest.tables['tasks_tasks']?.rows).toBe(5);
    // The uploaded bundle is ciphertext: no plaintext row content or credential leaks.
    const blob = fake.blobs.get(cp?.blobSha256 ?? '')?.bytes ?? Buffer.alloc(0);
    expect(blob.length).toBeGreaterThan(0);
    expect(blob.includes(Buffer.from('task 1'))).toBe(false);
    expect(blob.includes(Buffer.from('OWNER-TOKEN-SECRET'))).toBe(false);

    const again = await on(a, () => pushNexusVault(vopts(a)));
    expect(again.status).toBe('up-to-date');
    expect(again.lease).toBeNull();
    expect(again.snapshot?.checkpointId).toBe(cp?.checkpointId);
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
    // The account key was minted once and escrowed; the device certified itself.
    expect(fake.escrow).not.toBeNull();
    expect(fake.certificates.map((c) => c.deviceId)).toEqual([DEVICE_A]);

    const verify = await on(a, () => verifyNexusVault(vopts(a)));
    expect(verify.verdict).toBe('match');
    expect(verify.localIntegrity).toBe(true);
    expect(verify.remedy).toBeNull();
    expect(verify.warnings.some((w) => w.code === 'W_NEXUS_VAULT_FORK')).toBe(false);
  });

  it('b: new rows append a delta segment and the snapshot passes the regression rule', async () => {
    const { a } = await twoMachines();
    const first = await on(a, () => pushNexusVault(vopts(a)));
    exec(
      a,
      "INSERT INTO tasks_tasks (id, title) VALUES ('T100', 'new'), ('T101', 'new'), ('T102', 'new')",
    );
    exec(a, "DELETE FROM brain_observations WHERE id = 'O1'");
    const second = await on(a, () => pushNexusVault(vopts(a)));
    expect(second.status).toBe('pushed');
    expect(second.parentCheckpointId).toBe(first.snapshot?.checkpointId);
    expect(second.deltaSegmentSeq).toBe(1);
    const s = fake.stream(STREAM);
    expect(s.segments).toHaveLength(1);
    expect(s.segments[0]?.replicaId).toBe(REPLICA_A);
    expect(s.segments[0]?.replicaSeq).toBe(0);
    expect(s.segments[0]?.deltas).toEqual({
      tasks_tasks: { created: 3, deleted: 0 },
      brain_observations: { created: 0, deleted: 1 },
    });
    const cp = s.checkpoints[1];
    expect(cp?.coversSeq).toBe(1);
    expect(cp?.replicas).toEqual({ [REPLICA_A]: { deviceId: DEVICE_A, lastReplicaSeq: 0 } });
    expect(cp?.manifest.tables['tasks_tasks']?.rows).toBe(8);
    expect(cp?.manifest.tables['brain_observations']?.rows).toBe(0);

    // A third change continues the replica's sequence (replicaSeq 1, not a gap).
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('T103', 'more')");
    const third = await on(a, () => pushNexusVault(vopts(a)));
    expect(third.status).toBe('pushed');
    expect(s.segments[1]?.replicaSeq).toBe(1);
    expect(fake.activity.some((e) => e.action.startsWith('checkpoint.refused'))).toBe(false);

    const status = await on(a, () => nexusVaultStatus(vopts(a)));
    expect(status.lineage.map((x) => x.checkpointId)).toEqual(
      [...s.checkpoints].reverse().map((x) => x.checkpointId),
    );
    expect(status.head?.checkpointId).toBe(third.snapshot?.checkpointId);
    expect(status.pendingChanges).toEqual([]);
    expect(status.leases).toEqual([]);
  });
});

describe('cloud vault restore and verify across two devices', () => {
  it('c: a new machine restores the project and verifies it matches', async () => {
    const { a, b } = await twoMachines();
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('T100', 'new')");
    await on(a, () => pushNexusVault(vopts(a)));

    const { result, relinked } = await restoreOntoB(b);
    expect(result.status).toBe('restored');
    expect(result.verified).toBe(true);
    expect(result.target).toBe(b.root);
    expect(result.safetyBackup).toBeNull();
    expect(relinked).toEqual([b.root]);
    expect(taskCount(b)).toBe(6);
    // Path locators follow the store to its new root; history keeps the text it was written with.
    expect(sql(b, "SELECT file_path FROM tasks_tasks WHERE id = 'T0'")).toEqual([
      { file_path: `${b.root}/src/t0.ts` },
    ]);
    expect(sql<{ narrative: string }>(b, 'SELECT narrative FROM brain_observations')).toEqual([
      { narrative: `edited ${a.root}/src/app.ts` },
    ]);
    // Credentials never travel in a vault snapshot.
    expect(sql(b, 'SELECT owner_auth_token FROM tasks_sessions')).toEqual([
      { owner_auth_token: null },
    ]);
    // B obtained the same account key from escrow and certified itself.
    // B's restore is read-only: it opened the escrowed key but certified nothing (T12974).
    expect(fake.certificates.map((c) => c.deviceId)).toEqual([DEVICE_A]);

    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    const va = await on(a, () => verifyNexusVault(vopts(a)));
    expect(vb.verdict).toBe('match');
    expect(va.verdict).toBe('match');
    expect(vb.tables).toEqual(va.tables);
    expect(vb.tables.every((t) => t.match)).toBe(true);
    expect(vb.devices).toEqual([
      expect.objectContaining({ deviceId: DEVICE_A, deviceName: 'a-laptop', matchesHead: true }),
    ]);
    // T15068: push, restore and verify released every work dir with its scratch record.
    const scratchRoot = getCleoScratchRoot();
    const left = fs.existsSync(scratchRoot)
      ? fs.readdirSync(scratchRoot).filter((n) => n.startsWith('cloud-nexus-vault-'))
      : [];
    expect(left).toEqual([]);
  });

  it('a project restore refuses a target holding another project unless --force (T12976)', async () => {
    const { a } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const c = await machine('c', '0198a1b2-0000-7000-8000-0000000000d3', uuidv7());
    fs.mkdirSync(path.join(c.root, '.cleo'), { recursive: true });
    fs.writeFileSync(path.join(c.root, '.cleo', 'project-id'), `${OTHER_PROJECT}\n`);
    const opts = { mode: 'restore', projectId: REMOTE_PROJECT, into: c.root } as const;
    const err = await failure(on(c, () => restoreNexusVault(vopts(c, opts))));
    expect(err.code).toBe('E_NEXUS_VAULT_TARGET_OCCUPIED');
    expect(err.message).toContain(OTHER_PROJECT);
    expect(fs.existsSync(path.join(c.root, '.cleo', 'cleo.db'))).toBe(false);
    const forced = await on(c, () => restoreNexusVault(vopts(c, { ...opts, force: true })));
    expect(forced.status).toBe('restored');
    expect(taskCount(c)).toBe(5);
  });

  it('d: a stale push is refused, a pull never overwrites local changes, --force does with a backup', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    // A's push already handed the write lease back.
    const released = await on(a, () => releaseNexusVaultLease(vopts(a)));
    expect(released.released).toBe(false);

    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b'), ('B2', 'from b')");
    const pushedB = await on(b, () => pushNexusVault(vopts(b)));
    expect(pushedB.status).toBe('pushed');
    expect(pushedB.forked).toBe(false);
    expect(fake.stream(STREAM).segments.map((x) => [x.replicaId, x.replicaSeq])).toEqual([
      [REPLICA_B, 0],
    ]);
    await on(b, () => releaseNexusVaultLease(vopts(b)));

    // A's view: the cloud moved on.
    const va = await on(a, () => verifyNexusVault(vopts(a)));
    expect(va.verdict).toBe('behind');
    expect(va.remedy).toContain('cleo cloud pull');

    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('A1', 'from a')");
    const stale = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(stale.code).toBe('E_NEXUS_VAULT_BEHIND');

    const refused = await failure(on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    expect(taskCount(a)).toBe(6);

    const forced = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true })));
    expect(forced.status).toBe('restored');
    expect(forced.snapshot?.checkpointId).toBe(pushedB.snapshot?.checkpointId);
    expect(forced.safetyBackup).not.toBeNull();
    expect(fs.existsSync(forced.safetyBackup ?? '')).toBe(true);
    expect(
      sql<{ id: string }>(a, 'SELECT id FROM tasks_tasks ORDER BY id').map((r) => r.id),
    ).toEqual(['B1', 'B2', 'T0', 'T1', 'T2', 'T3', 'T4']);
    // A's machine-local rows survive; its link still names A's own replica.
    expect(sql(a, 'SELECT replica_id FROM _sync_replica')).toEqual([{ replica_id: 'local-a' }]);
    // A's credentials survive: the snapshot carried them cleared (T12966).
    expect(sql(a, 'SELECT owner_auth_token FROM tasks_sessions')).toEqual([
      { owner_auth_token: 'OWNER-TOKEN-SECRET' },
    ]);
    expect(sql(a, 'SELECT api_key_encrypted FROM tasks_agent_credentials')).toEqual([
      { api_key_encrypted: 'API-KEY-SECRET' },
    ]);
    expect(forced.warnings.some((w) => w.code === 'W_NEXUS_VAULT_CREDENTIALS_LOST')).toBe(false);
    const after = await on(a, () => verifyNexusVault(vopts(a)));
    expect(after.verdict).toBe('match');
    // A can push again from here (its replica binding was not replaced by B's).
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('A2', 'from a')");
    const pushedA = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushedA.status).toBe('pushed');
    expect(pushedA.parentCheckpointId).toBe(pushedB.snapshot?.checkpointId);

    // A pull with nothing new is up-to-date.
    const again = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(again.status).toBe('up-to-date');
  });

  it('a pull takes the snapshot over what memory reads wrote, never over an edit (T13850)', async () => {
    const { a, b } = await twoMachines();
    exec(
      a,
      `ALTER TABLE brain_observations ADD COLUMN citation_count INTEGER NOT NULL DEFAULT 0;
       ALTER TABLE brain_observations ADD COLUMN updated_at TEXT;
       CREATE TABLE brain_retrieval_log (id INTEGER PRIMARY KEY, query TEXT NOT NULL);`,
    );
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    const pushedB = await on(b, () => pushNexusVault(vopts(b)));
    await on(b, () => releaseNexusVaultLease(vopts(b)));

    // What `cleo memory fetch O1` writes on A: a retrieval log row and a citation bump.
    exec(
      a,
      `INSERT INTO brain_retrieval_log (query) VALUES ('O1');
       UPDATE brain_observations SET citation_count = citation_count + 1, updated_at = '2026-10-17 12:00:00';`,
    );
    const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(pulled.snapshot?.checkpointId).toBe(pushedB.snapshot?.checkpointId);
    expect(taskCount(a)).toBe(6);

    // An edit beside the telemetry is still a local change.
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B2', 'from b')");
    await on(b, () => pushNexusVault(vopts(b)));
    await on(b, () => releaseNexusVaultLease(vopts(b)));
    exec(
      a,
      `INSERT INTO brain_retrieval_log (query) VALUES ('O1');
       UPDATE brain_observations SET narrative = 'edited on a';`,
    );
    const refused = await failure(on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    expect(refused.message).toContain('brain_observations');
  });

  it('a pull refuses while another live process holds the restore marker, and clears its own (T13258)', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    await on(a, () => releaseNexusVaultLease(vopts(a)));
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    await on(b, () => pushNexusVault(vopts(b)));
    await on(b, () => releaseNexusVaultLease(vopts(b)));

    const marker = path.join(a.root, '.cleo', 'cleo.db.restoring');
    fs.writeFileSync(
      marker,
      JSON.stringify({
        pid: process.ppid,
        host: os.hostname(),
        startedAt: new Date().toISOString(),
        kind: 'restore',
      }),
    );
    vi.stubEnv('CLEO_RESTORE_WAIT_MS', '50');
    try {
      await expect(
        on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true }))),
      ).rejects.toThrow(/E_STORE_RESTORING/);
      expect(taskCount(a)).toBe(5);
    } finally {
      fs.rmSync(marker, { force: true });
      vi.unstubAllEnvs();
    }
    // Others may have written since the backup: nothing is replaced (T16797).
    markerRanOut.yes = true;
    try {
      const late = await failure(
        on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true }))),
      );
      expect(late.code).toBe('E_NEXUS_VAULT_STORE_BUSY');
      expect(late.message).toContain('nothing was replaced');
    } finally {
      markerRanOut.yes = false;
    }
    expect(taskCount(a)).toBe(5);
    expect(fs.existsSync(marker)).toBe(false);

    markerCalls.length = 0;
    const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true })));
    expect(pulled.status).toBe('restored');
    // The placement held the marker on A's store, and released it.
    expect(markerCalls).toEqual([{ dbPath: path.join(a.root, '.cleo', 'cleo.db'), kind: 'vault' }]);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('cloud vault point-in-time restore', () => {
  it('restores an older snapshot; a pull then returns to the head; a push from it is behind unless forced', async () => {
    const { a } = await twoMachines();
    const first = await on(a, () => pushNexusVault(vopts(a)));
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('T100', 'new'), ('T101', 'new')");
    const second = await on(a, () => pushNexusVault(vopts(a)));
    const older = first.snapshot?.checkpointId ?? '';
    const head = second.snapshot?.checkpointId ?? '';
    const stateKey = () =>
      a.state.stream(API, USER, STREAM, a.root) as {
        lastCheckpointId: string;
        lastCoversSeq: number;
      };
    expect(stateKey().lastCheckpointId).toBe(head);

    // Point in time: an explicit older checkpoint is not a rollback refusal.
    const restored = await on(a, () =>
      restoreNexusVault(vopts(a, { mode: 'restore', checkpointId: older, force: true })),
    );
    expect(restored.status).toBe('restored');
    expect(restored.verified).toBe(true);
    expect(restored.snapshot?.checkpointId).toBe(older);
    expect(restored.safetyBackup).not.toBeNull();
    expect(taskCount(a)).toBe(5);
    expect(stateKey()).toMatchObject({ lastCheckpointId: older, lastCoversSeq: 0 });
    const verify = await on(a, () => verifyNexusVault(vopts(a)));
    expect(verify.verdict).toBe('behind');
    expect(verify.lastSynced).toBe(older);

    // Pushing the older generation over the head is refused unless forced.
    const behind = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(behind.code).toBe('E_NEXUS_VAULT_BEHIND');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(2);

    // A plain pull brings the store back to the head (not refused as a rollback or as local changes).
    const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(pulled.snapshot?.checkpointId).toBe(head);
    expect(taskCount(a)).toBe(7);
    expect(stateKey().lastCheckpointId).toBe(head);

    // Forced: the older generation becomes the new head, descending from the old head;
    // the shrink is carried by a delta segment so the regression rule holds.
    await on(a, () =>
      restoreNexusVault(vopts(a, { mode: 'restore', checkpointId: older, force: true })),
    );
    const forced = await on(a, () => pushNexusVault(vopts(a, { force: true })));
    expect(forced.status).toBe('pushed');
    expect(forced.parentCheckpointId).toBe(head);
    expect(fake.stream(STREAM).segments.at(-1)?.deltas).toEqual({
      tasks_tasks: { created: 0, deleted: 2 },
    });
    expect(fake.stream(STREAM).checkpoints.at(-1)?.manifest.tables['tasks_tasks']).toEqual(
      fake.stream(STREAM).checkpoints[0]?.manifest.tables['tasks_tasks'],
    );
    expect(fake.activity.some((e) => e.action.startsWith('checkpoint.refused'))).toBe(false);
  });
});

describe('cloud vault write lease', () => {
  it('e: a live lease refuses another device; --force takes it as a labelled fork', async () => {
    const { a, b } = await twoMachines();
    const heldPush = await on(a, () => pushNexusVault(vopts(a, { hold: true })));
    expect(heldPush.lease?.mine).toBe(true);
    await restoreOntoB(b);
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");

    const held = await failure(on(b, () => pushNexusVault(vopts(b))));
    expect(held.code).toBe('E_NEXUS_VAULT_LEASE_HELD');
    expect(held.message).toContain(REPLICA_A);

    const forced = await on(b, () => pushNexusVault(vopts(b, { force: true, hold: true })));
    expect(forced.status).toBe('pushed');
    expect(forced.forked).toBe(true);
    expect(forced.lease?.forkedFromReplicaId).toBe(REPLICA_A);
    const lease = fake.leases.get(`${STREAM}|writer`);
    expect(lease?.replicaId).toBe(REPLICA_B);
    expect(lease?.forkedFromReplicaId).toBe(REPLICA_A);
    expect(fake.activity.some((e) => e.action === 'lease.force_take')).toBe(true);

    const verifyA = await on(a, () => verifyNexusVault(vopts(a)));
    expect(verifyA.verdict).toBe('behind');
    expect(verifyA.warnings.find((w) => w.code === 'W_NEXUS_VAULT_FORK')?.message).toContain(
      REPLICA_A,
    );

    const status = await on(a, () => nexusVaultStatus(vopts(a)));
    expect(status.leases).toEqual([
      expect.objectContaining({
        replicaId: REPLICA_B,
        deviceId: DEVICE_B,
        deviceName: 'b-laptop',
        forkedFromReplicaId: REPLICA_A,
        mine: false,
      }),
    ]);
  });
});

describe('cloud vault lease on a failed push', () => {
  it('a push refused as behind never takes the lease, even when another device holds it', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    await on(b, () => pushNexusVault(vopts(b, { hold: true })));
    // B still holds its lease: A is told it is behind (the cheaper, truer refusal), not that the lease is held.
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('A1', 'from a')");
    const stale = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(stale.code).toBe('E_NEXUS_VAULT_BEHIND');
    expect(fake.leases.get(`${STREAM}|writer`)?.replicaId).toBe(REPLICA_B);

    await on(b, () => releaseNexusVaultLease(vopts(b)));
    const acquiresBefore = fake.activity.filter((e) => e.action === 'lease.acquire').length;
    const again = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(again.code).toBe('E_NEXUS_VAULT_BEHIND');
    expect(fake.leases.size).toBe(0);
    expect(fake.activity.filter((e) => e.action === 'lease.acquire')).toHaveLength(acquiresBefore);
  });

  it('a push that fails after taking the lease hands it back', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('A1', 'from a')");
    // Refused twice: the retry after a re-replay (T12975) is refused too.
    fake.refuseCheckpoint = ['E_REGRESSION', 'E_REGRESSION'];
    const refused = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
    expect(fake.leases.size).toBe(0);
    expect(fake.activity.slice(-2).map((e) => e.action)).toEqual([
      'segment.append',
      'lease.release',
    ]);
    // The other device can push straight away, without --force.
    await restoreOntoB(b);
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    const pushedB = await on(b, () => pushNexusVault(vopts(b)));
    expect(pushedB.status).toBe('pushed');
    expect(pushedB.forked).toBe(false);
  });
});

describe('cloud vault snapshot coverage beyond cleo.db (T12969)', () => {
  it('a new doc is pushed, and an unsynced doc change blocks a pull without --force', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const filesBefore = fake.stream(STREAM).checkpoints[0]?.manifest.tables['zz_vault_files'];

    // `cleo docs add` writes a document and a blob manifest row.
    fs.mkdirSync(path.join(a.root, '.cleo', 'adrs'), { recursive: true });
    fs.writeFileSync(path.join(a.root, '.cleo', 'adrs', 'adr-1.md'), '# ADR 1\n');
    fs.mkdirSync(path.join(a.root, '.cleo', 'blobs'), { recursive: true });
    const blobs = new DatabaseSync(path.join(a.root, '.cleo', 'blobs', 'manifest.db'));
    blobs.exec(
      "CREATE TABLE blobs (sha TEXT PRIMARY KEY, size INTEGER); INSERT INTO blobs VALUES ('aa', 1);",
    );
    blobs.close();
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    const cp = fake.stream(STREAM).checkpoints.at(-1);
    expect(cp?.manifest.tables['zz_vault_files']?.rows).toBe((filesBefore?.rows ?? 0) + 1);
    expect(cp?.manifest.tables['zz_vault_db_blobs_manifest_db']?.rows).toBe(1);
    expect(fake.stream(STREAM).segments.at(-1)?.deltas).toEqual({
      zz_vault_files: { created: 1, deleted: 0 },
      zz_vault_db_blobs_manifest_db: { created: 1, deleted: 0 },
    });
    // Editing the doc alone is a change too (same count, new hash).
    fs.writeFileSync(path.join(a.root, '.cleo', 'adrs', 'adr-1.md'), '# ADR 1, revised\n');
    const edited = await on(a, () => pushNexusVault(vopts(a)));
    expect(edited.status).toBe('pushed');
    expect(edited.deltaSegmentSeq).toBeNull();

    // B gets the doc; B pushes; A changes the doc without pushing, so A's pull refuses.
    await restoreOntoB(b);
    expect(fs.readFileSync(path.join(b.root, '.cleo', 'adrs', 'adr-1.md'), 'utf8')).toBe(
      '# ADR 1, revised\n',
    );
    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    expect(vb.verdict).toBe('match');
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    await on(b, () => pushNexusVault(vopts(b)));
    fs.writeFileSync(path.join(a.root, '.cleo', 'adrs', 'adr-1.md'), '# ADR 1, local edit\n');
    const refused = await failure(on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    expect(refused.message).toContain('zz_vault_files');
    expect(fs.readFileSync(path.join(a.root, '.cleo', 'adrs', 'adr-1.md'), 'utf8')).toBe(
      '# ADR 1, local edit\n',
    );
    const forced = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true })));
    expect(forced.status).toBe('restored');
    expect(fs.readFileSync(path.join(a.root, '.cleo', 'adrs', 'adr-1.md'), 'utf8')).toBe(
      '# ADR 1, revised\n',
    );
  });
});

/** A journal on the project's stream as `m`, to read and write its snapshots directly. */
function projectJournal(m: Machine): Journal {
  const wrapped = fake.projectKeys.get(REMOTE_PROJECT)?.[0];
  return new Journal({
    http: new Http({ baseUrl: API, token: m.token, deviceId: m.deviceId, fetch: fake.fetch }),
    streamId: STREAM,
    replicaId: m.replicaId,
    deviceId: m.deviceId,
    signing: m.keys.signing,
    key: unwrapProjectKey(
      fake.escrow?.mk ?? Buffer.alloc(0),
      wrapped?.wrappedProjectKey ?? '',
      REMOTE_PROJECT,
      1,
    ),
    fetch: fake.fetch,
  });
}

/** Unpack the newest snapshot of the project's stream into a new directory. */
async function unpackHead(m: Machine, name: string): Promise<{ dir: string; head: Checkpoint }> {
  const head = fake.stream(STREAM).checkpoints.at(-1);
  if (!head) throw new Error('fixture: no snapshot');
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  const { signers } = await on(m, async () =>
    unlockNexusAccountKey(await connectNexusVault(vopts(m))),
  );
  const { bundle } = await projectJournal(m).restoreCheckpoint(head.checkpointId, signers);
  fs.writeFileSync(`${dir}.tar.gz`, bundle);
  await tarExtract({ file: `${dir}.tar.gz`, cwd: dir });
  return { dir, head };
}

describe('snapshot known referenced document-file loss (T16798)', () => {
  /** A's store names a document without bytes, and its newest snapshot has `change`d content. */
  async function withHead(change: (dir: string) => void): Promise<{ a: Machine; sha: string }> {
    const { a } = await twoMachines();
    const sha = sha256Hex(Buffer.from('bytes nobody has'));
    exec(
      a,
      `CREATE TABLE docs_attachments (id TEXT PRIMARY KEY, sha256 TEXT, slug TEXT, attachment_json TEXT);
       INSERT INTO docs_attachments VALUES ('d1', '${sha}', 'a-doc', '{"kind":"blob"}');`,
    );
    await on(a, () => pushNexusVault(vopts(a)));
    const { dir, head } = await unpackHead(a, 'changed-head');
    change(dir);
    await tarCreate({ gzip: true, file: `${dir}.out`, cwd: dir }, fs.readdirSync(dir));
    await projectJournal(a).pushCheckpoint({
      bundle: fs.readFileSync(`${dir}.out`),
      manifest: structuredClone(head.manifest),
      cursor: cursorFromCheckpoint(head),
      parentCheckpointId: head.checkpointId,
    });
    const changed = fake.stream(STREAM).checkpoints.at(-1);
    // No list of its files, as an older CLEO left the state.
    a.state.saveStream(API, USER, STREAM, a.root, {
      lastCheckpointId: changed?.checkpointId ?? '',
      lastCoversSeq: changed?.coversSeq ?? 0,
    });
    fs.writeFileSync(path.join(a.root, '.cleo', 'new.md'), 'new\n');
    return { a, sha };
  }
  const withManifest = (fields: Record<string, string>) => (dir: string) => {
    const file = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...manifest, ...fields }));
  };

  it('a last snapshot of a newer CLEO stops the push and asks for an upgrade', async () => {
    const { a } = await withHead(withManifest({ manifestVersion: '3.0.0' }));
    const before = fake.stream(STREAM).checkpoints.length;
    const refused = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
    expect(refused.fix).toContain('upgrade CLEO');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(before);
  });

  it.each([
    ['an older version', withManifest({ manifestVersion: '1.0.0' })],
    ['another format name', withManifest({ format: 'something-else' })],
    ['no manifest', (dir: string) => fs.rmSync(path.join(dir, 'manifest.json'))],
    [
      'a manifest that is no JSON',
      (dir: string) => fs.writeFileSync(path.join(dir, 'manifest.json'), '{ broken'),
    ],
  ])('a last snapshot with %s is gone for good: the push goes on and names the documents', async (_what, change) => {
    const { a, sha } = await withHead(change);
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    expect(pushed.warnings.map((w) => w.code)).toContain('W_NEXUS_FILES_NOT_COMPARED');
    expect(a.state.stream(API, USER, STREAM, a.root)?.missing?.unproven).toEqual([
      `blobs/blobs/${sha}`,
    ]);
  });

  it.each([
    404, 410,
  ])('a %i of the download means gone only when the object store says so', async (status) => {
    const { a, sha } = await withHead(() => {});
    const answering =
      (body: string): FetchLike =>
      async (input, init) =>
        String(input).startsWith(BLOB_HOST) && (init?.method ?? 'GET') === 'GET'
          ? new Response(body, { status })
          : fake.fetch(input, init);
    const push = (body: string) =>
      on(a, () => pushNexusVault(vopts(a, { fetch: answering(body) })));
    const before = fake.stream(STREAM).checkpoints.length;
    const refused = await failure(push('<html><body>Not Found</body></html>'));
    expect(refused.message).toContain('could not read it now');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(before);

    const pushed = await push(
      '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>gone</Message></Error>',
    );
    expect(pushed.status).toBe('pushed');
    expect(a.state.stream(API, USER, STREAM, a.root)?.missing?.unproven).toEqual([
      `blobs/blobs/${sha}`,
    ]);
  });

  it('refuses a still-referenced lost blob even when an unrelated added file preserves the count', async () => {
    const { a } = await twoMachines();
    const old = '# old referenced bytes\n';
    const newer = '# unrelated new bytes\n';
    const sha = sha256Hex(Buffer.from(old));
    const newSha = sha256Hex(Buffer.from(newer));
    const relative = `blobs/blobs/${sha}`;
    const oldPath = path.join(a.root, '.cleo', relative);
    const newPath = path.join(a.root, '.cleo', 'blobs', 'blobs', newSha);
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, old);
    exec(
      a,
      `CREATE TABLE docs_attachments (id TEXT PRIMARY KEY, sha256 TEXT, slug TEXT, attachment_json TEXT);
       INSERT INTO docs_attachments VALUES ('doc-old', '${sha}', 'keep-this-doc', '{"kind":"blob"}');`,
    );
    const first = await on(a, () => pushNexusVault(vopts(a)));
    expect(first.status).toBe('pushed');
    const previous = fake.stream(STREAM).checkpoints.at(-1);
    expect(previous?.manifest.tables.zz_vault_files?.rows).toBeGreaterThan(0);
    const blobs = fake.blobs.size;
    const activityBefore = fake.activity.length;

    fs.unlinkSync(oldPath);
    fs.writeFileSync(newPath, newer);
    for (const force of [false, true]) {
      const refusal = await failure(on(a, () => pushNexusVault(vopts(a, { force }))));
      expect(refusal.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(refusal.message).toContain(relative);
      expect(refusal.message).toContain('keep-this-doc');
    }
    expect(fake.stream(STREAM).checkpoints.at(-1)?.checkpointId).toBe(previous?.checkpointId);
    expect(fake.blobs.size).toBe(blobs);
    expect(fake.activity.slice(activityBefore).some((e) => e.action === 'lease.acquire')).toBe(
      false,
    );
    expect(fs.readFileSync(newPath, 'utf8')).toBe(newer);
    expect(sql(a, 'SELECT id FROM docs_attachments')).toEqual([{ id: 'doc-old' }]);

    // Removing the authoritative reference is different from losing bytes.
    // This guard is not a veto of an ordinary explicit document deletion.
    exec(a, "DELETE FROM docs_attachments WHERE id = 'doc-old'");
    const intentional = await on(a, () => pushNexusVault(vopts(a)));
    expect(intentional.status).toBe('pushed');
    expect(fake.stream(STREAM).checkpoints.at(-1)?.manifest.tables.zz_vault_files?.rows).toBe(
      previous?.manifest.tables.zz_vault_files?.rows,
    );
  });
});

describe('cloud vault snapshots carry the docs bytes (T13704)', () => {
  /** A doc in A's blob store, a legacy attachment byte file and its index; A pushes. */
  async function pushDocsFromA(a: Machine): Promise<{ legacyRel: string; legacy: string }> {
    const blobs = new CleoBlobStore({ projectRoot: a.root });
    await blobs.open();
    try {
      await blobs.attach('T13704', 'design.md', DOC_BYTES, 'text/markdown');
    } finally {
      await blobs.close();
    }
    const legacy = '# legacy attachment\n';
    const s = sha256Hex(Buffer.from(legacy));
    const legacyRel = `attachments/sha256/${s.slice(0, 2)}/${s.slice(2)}.md`;
    fs.mkdirSync(path.dirname(path.join(a.root, '.cleo', legacyRel)), { recursive: true });
    fs.writeFileSync(path.join(a.root, '.cleo', legacyRel), legacy);
    const index = new DatabaseSync(path.join(a.root, '.cleo', 'attachments', 'index.db'));
    index.exec(
      `CREATE TABLE attachments (sha TEXT PRIMARY KEY); INSERT INTO attachments VALUES ('${s}');`,
    );
    index.close();
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    return { legacyRel, legacy };
  }

  const DOC_BYTES = new Uint8Array(
    Buffer.from('# Design\n\nbytes that must survive a new device\n'),
  );

  it('a fresh device restores the docs databases and bytes, and the blob store serves identical bytes', async () => {
    const { a, b } = await twoMachines();
    const { legacyRel, legacy } = await pushDocsFromA(a);
    const cp = fake.stream(STREAM).checkpoints.at(-1);
    expect(cp?.manifest.tables['zz_vault_db_blobs_manifest_db']?.rows).toBeGreaterThan(0);
    expect(cp?.manifest.tables['zz_vault_db_attachments_index_db']?.rows).toBe(1);

    const { result } = await restoreOntoB(b);
    expect(result.status).toBe('restored');
    expect(result.verified).toBe(true);
    const blobs = new CleoBlobStore({ projectRoot: b.root });
    await blobs.open();
    try {
      const doc = await blobs.get('T13704', 'design.md');
      expect(doc?.data?.equals(Buffer.from(DOC_BYTES))).toBe(true);
      expect(doc?.hash).toBe(sha256Hex(Buffer.from(DOC_BYTES)));
    } finally {
      await blobs.close();
    }
    expect(fs.readFileSync(path.join(b.root, '.cleo', legacyRel), 'utf8')).toBe(legacy);
    const index = new DatabaseSync(path.join(b.root, '.cleo', 'attachments', 'index.db'), {
      readOnly: true,
    });
    try {
      expect(index.prepare('SELECT count(*) AS n FROM attachments').get()).toEqual({ n: 1 });
    } finally {
      index.close();
    }
  });

  it('a snapshot whose docs bytes were altered after export is refused on a fresh device, nothing placed', async () => {
    const { a } = await twoMachines();
    await pushDocsFromA(a);
    const head = fake.stream(STREAM).checkpoints.at(-1) as Checkpoint;
    const mk = fake.escrow?.mk ?? Buffer.alloc(0);
    const wrapped = fake.projectKeys.get(REMOTE_PROJECT)?.[0];
    const pdk = unwrapProjectKey(mk, wrapped?.wrappedProjectKey ?? '', REMOTE_PROJECT, 1);

    // A key holder re-pushes A's bundle with one blob byte flipped (manifest and checksums unchanged).
    const work = path.join(base, 'docs-corrupt');
    const dir = path.join(work, 'x');
    fs.mkdirSync(dir, { recursive: true });
    const gz = path.join(work, 'in.tar.gz');
    await on(a, () =>
      exportPortableBundle({ scope: 'project', projectRoot: a.root, outputPath: gz, label: 't' }),
    );
    await tarExtract({ file: gz, cwd: dir });
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'),
    ) as PortableBundleManifest;
    const blob = manifest.projects[0]?.files.find((f) => f.relPath.startsWith('blobs/blobs/'));
    if (!blob) throw new Error('fixture: the bundle carries no blob bytes');
    const bytes = fs.readFileSync(path.join(dir, blob.bundlePath));
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    fs.writeFileSync(path.join(dir, blob.bundlePath), bytes);
    const out = path.join(work, 'out.tar.gz');
    await tarCreate({ gzip: true, file: out, cwd: dir }, fs.readdirSync(dir));
    const journal = new Journal({
      http: new Http({ baseUrl: API, token: a.token, deviceId: a.deviceId, fetch: fake.fetch }),
      streamId: STREAM,
      replicaId: REPLICA_A,
      deviceId: DEVICE_A,
      signing: a.keys.signing,
      key: pdk,
      fetch: fake.fetch,
    });
    await journal.pushCheckpoint({
      bundle: fs.readFileSync(out),
      manifest: structuredClone(head.manifest),
      cursor: cursorFromCheckpoint(head),
      parentCheckpointId: head.checkpointId,
    });

    const c = await machine('c', '0198a1b2-0000-7000-8000-0000000000d3', uuidv7());
    const err = await on(c, () =>
      restoreNexusVault(vopts(c, { mode: 'restore', projectId: REMOTE_PROJECT, into: c.root })),
    ).then(
      () => null,
      (e: Error & { code?: string }) => e,
    );
    expect(err?.code).toBe('E_BUNDLE_INTEGRITY');
    expect(err?.message).toContain(blob.bundlePath);
    expect(fs.existsSync(path.join(c.root, '.cleo', 'cleo.db'))).toBe(false);
    expect(fs.existsSync(path.join(c.root, '.cleo', blob.relPath))).toBe(false);
  });
});

describe('cloud vault concurrency', () => {
  it('a segment another device appends mid-push is replayed once, and the push lands (T12975)', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    // B is certified, so A trusts its signature.
    await on(b, async () => unlockNexusAccountKey(await connectNexusVault(vopts(b))));
    const mk = fake.escrow?.mk ?? Buffer.alloc(0);
    const wrapped = fake.projectKeys.get(REMOTE_PROJECT)?.[0];
    const pdk = unwrapProjectKey(mk, wrapped?.wrappedProjectKey ?? '', REMOTE_PROJECT, 1);
    fake.beforeSegment = {
      deviceId: DEVICE_A,
      run: async () => {
        const journal = new Journal({
          http: new Http({ baseUrl: API, token: b.token, deviceId: b.deviceId, fetch: fake.fetch }),
          streamId: STREAM,
          replicaId: REPLICA_B,
          deviceId: DEVICE_B,
          signing: b.keys.signing,
          key: pdk,
          fetch: fake.fetch,
        });
        const hlc = `${String(Date.now()).padStart(13, '0')}-000000-${REPLICA_B}`;
        await journal.push(0, Buffer.from('{}'), {
          opCount: 1,
          hlcMin: hlc,
          hlcMax: hlc,
          deltas: { tasks_tasks: { created: 1, deleted: 0 } },
          schemaVersion: 1,
        });
      },
    };
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('A1', 'from a')");
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    const s = fake.stream(STREAM);
    expect(s.segments.map((x) => [x.replicaId, x.replicaSeq])).toEqual([
      [REPLICA_B, 0],
      [REPLICA_A, 0],
      [REPLICA_A, 1],
    ]);
    // The retry's own correction makes the counts reconcile with B's segment counted.
    expect(s.segments[2]?.deltas).toEqual({ tasks_tasks: { created: 0, deleted: 1 } });
    expect(s.checkpoints.at(-1)?.coversSeq).toBe(3);
    expect(s.checkpoints.at(-1)?.manifest.tables['tasks_tasks']?.rows).toBe(6);
    expect(fake.leases.size).toBe(0);
  });

  it('a restore refuses while another process holds a writer lease on the store (T12973)', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    await on(b, () => pushNexusVault(vopts(b)));
    exec(
      a,
      `CREATE TABLE _writer_leases (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, lane TEXT NOT NULL,
         holder_id TEXT NOT NULL, holder_pid INTEGER NOT NULL, epoch INTEGER NOT NULL,
         acquired_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL,
         reentrancy_depth INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1);
       INSERT INTO _writer_leases (scope, lane, holder_id, holder_pid, epoch, acquired_at, heartbeat_at, ttl_ms)
         VALUES ('project', 'tasks', 'other', ${process.pid + 100000}, 1, ${Date.now()}, ${Date.now()}, 60000);`,
    );
    const dbFile = path.join(a.root, '.cleo', 'cleo.db');
    const before = sha256Hex(fs.readFileSync(dbFile));
    const busy = await failure(
      on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true }))),
    );
    expect(busy.code).toBe('E_NEXUS_VAULT_STORE_BUSY');
    expect(busy.message).toContain('tasks lane');
    expect(sha256Hex(fs.readFileSync(dbFile))).toBe(before);
    expect(taskCount(a)).toBe(5);

    // An idle connection another process holds open blocks too (#1773 M4).
    exec(a, 'UPDATE _writer_leases SET heartbeat_at = 0');
    const beforeIdle = sha256Hex(fs.readFileSync(dbFile));
    const idle = new DatabaseSync(dbFile);
    idle.prepare('SELECT COUNT(*) FROM tasks_tasks').get();
    const open = await failure(
      on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true }))),
    );
    expect(open.code).toBe('E_NEXUS_VAULT_STORE_BUSY');
    expect(open.message).toContain('open');
    idle.close();
    expect(sha256Hex(fs.readFileSync(dbFile))).toBe(beforeIdle);
    expect(taskCount(a)).toBe(5);

    // So does another database the restore replaces, held open elsewhere (T13007).
    const blobsFile = path.join(a.root, '.cleo', 'blobs', 'manifest.db');
    fs.mkdirSync(path.dirname(blobsFile), { recursive: true });
    const blobsHeld = new DatabaseSync(blobsFile);
    blobsHeld.exec('PRAGMA journal_mode = WAL; CREATE TABLE blobs (sha TEXT PRIMARY KEY);');
    blobsHeld.prepare('SELECT COUNT(*) FROM blobs').get();
    const blobsBusy = await failure(
      on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true }))),
    );
    expect(blobsBusy.code).toBe('E_NEXUS_VAULT_STORE_BUSY');
    expect(blobsBusy.message).toContain('manifest.db');
    blobsHeld.close();
    expect(taskCount(a)).toBe(5);

    // An expired lease (its holder died) and no open connection do not block.
    const restored = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true })));
    expect(restored.status).toBe('restored');
    expect(taskCount(a)).toBe(6);
  });
});

describe('cloud vault verified restore', () => {
  it('f: a snapshot whose content does not match its signed manifest is refused, nothing placed', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    const dbFile = path.join(b.root, '.cleo', 'cleo.db');
    const before = sha256Hex(fs.readFileSync(dbFile));
    const syncedBefore = fs.readFileSync(b.state.path, 'utf8');

    // A device holding the keys signs a snapshot whose manifest lies about one table's hash
    // (counts unchanged, so the server's regression rule accepts it).
    const mk = fake.escrow?.mk ?? Buffer.alloc(0);
    const wrapped = fake.projectKeys.get(REMOTE_PROJECT)?.[0];
    const pdk = unwrapProjectKey(mk, wrapped?.wrappedProjectKey ?? '', REMOTE_PROJECT, 1);
    const head = fake.stream(STREAM).checkpoints.at(-1) as Checkpoint;
    const bundlePath = path.join(base, 'tampered.cleobundle.tar.gz');
    await on(a, () =>
      exportPortableBundle({
        scope: 'project',
        projectRoot: a.root,
        outputPath: bundlePath,
        label: 't',
      }),
    );
    const lie: Manifest = structuredClone(head.manifest);
    const entry = lie.tables['tasks_tasks'];
    if (entry) entry.hash = 'f'.repeat(64);
    const journal = new Journal({
      http: new Http({ baseUrl: API, token: a.token, deviceId: a.deviceId, fetch: fake.fetch }),
      streamId: STREAM,
      replicaId: REPLICA_A,
      deviceId: DEVICE_A,
      signing: a.keys.signing,
      key: pdk,
      fetch: fake.fetch,
    });
    const tampered = await journal.pushCheckpoint({
      bundle: fs.readFileSync(bundlePath),
      manifest: lie,
      cursor: cursorFromCheckpoint(head),
      parentCheckpointId: head.checkpointId,
    });

    const err = await failure(
      on(b, () => restoreNexusVault(vopts(b, { mode: 'pull', force: true }))),
    );
    expect(err.code).toBe('E_NEXUS_VAULT_VERIFY_FAILED');
    expect(err.message).toContain('tasks_tasks');
    expect(err.message).toContain(tampered.checkpointId);
    expect(sha256Hex(fs.readFileSync(dbFile))).toBe(before);
    expect(fs.readFileSync(b.state.path, 'utf8')).toBe(syncedBefore);

    // A new-machine restore of it places nothing either.
    const c = await machine('c', '0198a1b2-0000-7000-8000-0000000000d3', uuidv7());
    const err2 = await failure(
      on(c, () =>
        restoreNexusVault(vopts(c, { mode: 'restore', projectId: REMOTE_PROJECT, into: c.root })),
      ),
    );
    expect(err2.code).toBe('E_NEXUS_VAULT_VERIFY_FAILED');
    expect(fs.existsSync(path.join(c.root, '.cleo', 'cleo.db'))).toBe(false);
  });
});

describe('cloud vault key escrow', () => {
  it('g: the first device mints and escrows; the next device opens the same key sealed to it', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    const ka = await on(a, async () => unlockNexusAccountKey(await connectNexusVault(vopts(a))));
    expect(fake.escrow?.mk.equals(ka.masterKey)).toBe(true);
    expect(ka.keyVersion).toBe(1);
    const kb = await on(b, async () => unlockNexusAccountKey(await connectNexusVault(vopts(b))));
    expect(kb.masterKey.equals(ka.masterKey)).toBe(true);
    // B trusts A's signing key (certified under the shared key) and its own.
    expect(kb.signers.has(DEVICE_A)).toBe(true);
    expect(kb.signers.has(DEVICE_B)).toBe(true);
    // Trust state persisted per machine.
    expect(b.state.trust(API, USER).keyVersion).toBe(1);
  });

  it('g: verify and status are read-only: no escrow is minted, no certificate written', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    link(a);
    for (const run of [verifyNexusVault, nexusVaultStatus]) {
      const err = await failure(on(a, () => run(vopts(a))));
      expect(err.code).toBe('E_NEXUS_VAULT_EMPTY');
    }
    expect(fake.escrow).toBeNull();
    expect(fake.certificates).toEqual([]);
    expect(fake.projectKeys.size).toBe(0);
    expect(fake.writes).toEqual([]);
  });

  it('a server without key escrow is UNSUPPORTED on push, pull, restore, verify and status, writing nothing (T13049)', async () => {
    fake.escrowRoutes = false;
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    link(a);
    const runs: Array<[string, () => Promise<object>]> = [
      ['push', () => pushNexusVault(vopts(a))],
      ['pull', () => restoreNexusVault(vopts(a, { mode: 'pull' }))],
      [
        'restore',
        () =>
          restoreNexusVault(
            vopts(a, { mode: 'restore', projectId: REMOTE_PROJECT, into: path.join(a.root, 'x') }),
          ),
      ],
      ['verify', () => verifyNexusVault(vopts(a))],
      ['status', () => nexusVaultStatus(vopts(a))],
    ];
    for (const [name, run] of runs) {
      const err = await failure(on(a, run));
      expect({ name, code: err.code }).toEqual({ name, code: 'E_NEXUS_VAULT_UNSUPPORTED' });
      expect(err.message).toMatch(/does not support the cloud vault/);
      expect(err.fix).toMatch(/key escrow/);
    }
    expect(fake.escrow).toBeNull();
    expect(fake.certificates).toEqual([]);
    expect(fake.writes).toEqual([]);
  });

  it('a 404 page that is not from Cleo Nexus is a failed request, not an empty vault (T13049)', async () => {
    fake.escrowHtml404 = true;
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    link(a);
    for (const run of [() => verifyNexusVault(vopts(a)), () => pushNexusVault(vopts(a))]) {
      const err = await failure(on(a, run));
      expect(err.code).toBe('E_NEXUS_REQUEST_FAILED');
    }
    expect(fake.escrow).toBeNull();
    expect(fake.writes).toEqual([]);
  });

  it('a supporting server with nothing escrowed yet stays EMPTY, not UNSUPPORTED (T13049)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    link(a);
    const err = await failure(on(a, () => verifyNexusVault(vopts(a))));
    expect(err.code).toBe('E_NEXUS_VAULT_EMPTY');
  });

  it('a restore on an account that never pushed is EMPTY and writes nothing (T12974)', async () => {
    const c = await machine('c', DEVICE_B, REPLICA_B);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_B]: DEVICE_B });
    const err = await failure(
      on(c, () =>
        restoreNexusVault(vopts(c, { mode: 'restore', projectId: REMOTE_PROJECT, into: c.root })),
      ),
    );
    expect(err.code).toBe('E_NEXUS_VAULT_EMPTY');
    expect(fake.writes).toEqual([]);
    expect(fake.escrow).toBeNull();
    expect(fs.existsSync(path.join(c.root, '.cleo', 'cleo.db'))).toBe(false);
  });

  it('g: verify on a device that never certified reads trust without writing it', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    seedProject(b, 5);
    link(b);
    const before = fake.certificates.length;
    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    expect(fake.certificates).toHaveLength(before);
    expect(vb.head?.deviceId).toBe(DEVICE_A);
    expect(vb.warnings.some((w) => w.code === 'W_NEXUS_VAULT_UNTRUSTED_SNAPSHOT')).toBe(false);
  });

  it('the first push mints the project key as a rotation to version 1 (T13098)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    link(a);
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    expect(fake.projectKeyPuts).toHaveLength(1);
    expect(fake.projectKeyPuts[0]).toMatchObject({ keyVersion: 1, rotate: true, expectedMax: 0 });
    expect(fake.projectKeys.get(REMOTE_PROJECT)?.map((k) => k.keyVersion)).toEqual([1]);
  });

  it('a first push that loses the project key race uses the winner key (T13098)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    link(a);
    const winner = randomBytes(32);
    fake.beforeProjectKeyPut = (projectId) => {
      fake.beforeProjectKeyPut = null;
      if (!fake.escrow) throw new Error('fixture: escrow first');
      fake.projectKeys.set(projectId, [
        {
          userId: USER,
          wrappedProjectKey: wrapProjectKey(fake.escrow.mk, winner, projectId, 1),
          keyVersion: 1,
        },
      ]);
    };
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    const stored = fake.projectKeys.get(REMOTE_PROJECT) ?? [];
    expect(stored).toHaveLength(1);
    if (!fake.escrow || !stored[0]) throw new Error('fixture');
    expect(
      unwrapProjectKey(fake.escrow.mk, stored[0].wrappedProjectKey, REMOTE_PROJECT, 1).equals(
        winner,
      ),
    ).toBe(true);
  });

  it("a project another account registered: the device's first key is refused with a remedy (T13098)", async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A }, OTHER_USER);
    seedProject(a, 2);
    link(a);
    const err = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(err.code).toBe('E_NEXUS_VAULT_KEY_UNAVAILABLE');
    expect(err.message).toMatch(/only a device of the account that registered it/);
    expect(err.fix).toMatch(/cleo project link/);
    expect(fake.projectKeys.size).toBe(0);
  });

  it('a project another account keyed and did not share: the lost rotation explains it (T13098)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A }, OTHER_USER);
    seedProject(a, 2);
    link(a);
    const theirs = {
      userId: OTHER_USER,
      wrappedProjectKey: wrapProjectKey(randomBytes(32), randomBytes(32), REMOTE_PROJECT, 1),
      keyVersion: 1,
    };
    fake.projectKeys.set(REMOTE_PROJECT, [theirs]);
    const err = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(err.code).toBe('E_NEXUS_VAULT_KEY_UNAVAILABLE');
    expect(err.message).toMatch(/was created by another account and has not been shared/);
    expect(err.fix).toMatch(/share the project with this account/);
    expect(fake.projectKeyPuts).toEqual([
      expect.objectContaining({ keyVersion: 1, rotate: true, expectedMax: 0 }),
    ]);
    expect(fake.projectKeys.get(REMOTE_PROJECT)).toEqual([theirs]);
  });

  it('a writer without a key: project-role names the owner-session remedy (T13098, T13101)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A }, OTHER_USER);
    fake.writerProjects.add(REMOTE_PROJECT);
    seedProject(a, 2);
    link(a);
    // The owner already created version 1: the server refuses the role before it sees the version.
    const theirs = {
      userId: OTHER_USER,
      wrappedProjectKey: wrapProjectKey(randomBytes(32), randomBytes(32), REMOTE_PROJECT, 1),
      keyVersion: 1,
    };
    fake.projectKeys.set(REMOTE_PROJECT, [theirs]);
    const err = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(err.code).toBe('E_NEXUS_VAULT_KEY_UNAVAILABLE');
    expect(err.message).toMatch(/holds no key for project .*only a project owner can create one/);
    expect(err.fix).toMatch(
      /^an org owner or admin must create the project key from a signed-in session, or, if the project already has a key, share it with this account$/,
    );
    expect(fake.projectKeys.get(REMOTE_PROJECT)).toEqual([theirs]);
  });

  it('a session-required refusal, a backstop the first key cannot meet, explains it (T13098)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    link(a);
    // cleo-nexus answers rotation-stale first whenever a key exists, so only a server change could
    // send this for version 1.
    fake.beforeProjectKeyPut = () => {
      fake.beforeProjectKeyPut = null;
      throw new ApiFail(
        403,
        'E_FORBIDDEN',
        { reason: 'session-required' },
        'rotating the project key needs a signed-in session',
      );
    };
    const err = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(err.code).toBe('E_NEXUS_VAULT_KEY_UNAVAILABLE');
    expect(err.message).toMatch(/has not been shared with this account/);
  });

  it("any other refusal of the project key names the server's reason, never 'not readable' (T13098)", async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    link(a);
    fake.beforeProjectKeyPut = () => {
      fake.beforeProjectKeyPut = null;
      throw new ApiFail(
        409,
        'E_CONFLICT',
        { reason: 'key-version-not-creator' },
        'only the user who created this key version may add to it',
      );
    };
    const err = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(err.code).toBe('E_NEXUS_VAULT_KEY_UNAVAILABLE');
    expect(err.message).toMatch(/key-version-not-creator/);
    expect(err.message).toMatch(/only the user who created this key version/);
    expect(err.message).not.toMatch(/not readable/);
  });

  it('g: a device that loses the escrow race reads the winner key', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const winner = randomBytes(32);
    fake.beforeEscrowPut = () => {
      fake.beforeEscrowPut = null;
      fake.escrow = {
        mk: winner,
        keyVersion: 1,
        verifier: masterKeyVerifier(winner),
        updatedAt: NOW,
      };
    };
    const ka = await on(a, async () => unlockNexusAccountKey(await connectNexusVault(vopts(a))));
    expect(ka.masterKey.equals(winner)).toBe(true);
  });

  it('g: an escrow that does not match its verifier is refused', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.escrow = {
      mk: randomBytes(32),
      keyVersion: 1,
      verifier: masterKeyVerifier(randomBytes(32)),
      updatedAt: NOW,
    };
    const err = await failure(
      on(a, async () => unlockNexusAccountKey(await connectNexusVault(vopts(a)))),
    );
    expect(err.code).toBe('E_NEXUS_VAULT_KEY_UNAVAILABLE');
  });
});

describe('cloud activity', () => {
  it('h: names devices and filters by project', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    await machine('b', DEVICE_B, REPLICA_B);
    fake.activity = [
      {
        id: 1,
        at: NOW,
        actorUserId: USER,
        actorDeviceId: DEVICE_A,
        action: 'project.link',
        target: `project:${REMOTE_PROJECT}`,
      },
      {
        id: 2,
        at: NOW,
        actorUserId: USER,
        actorDeviceId: DEVICE_B,
        action: 'checkpoint.create',
        target: STREAM,
      },
      {
        id: 3,
        at: NOW,
        actorUserId: USER,
        actorDeviceId: DEVICE_B,
        action: 'checkpoint.create',
        target: `project:${OTHER_PROJECT}`,
      },
      {
        id: 4,
        at: NOW,
        actorUserId: USER,
        actorDeviceId: null,
        action: 'device.enrol',
        target: null,
      },
      {
        id: 5,
        at: NOW,
        actorUserId: USER,
        actorDeviceId: '0198a1b2-0000-7000-8000-0000000000ff',
        action: 'lease.acquire',
        target: HOME_STREAM,
      },
    ];
    const all = await on(a, () => nexusCloudActivity(vopts(a)));
    expect(all.items.map((i) => i.action)).toEqual([
      'lease.acquire',
      'device.enrol',
      'checkpoint.create',
      'checkpoint.create',
      'project.link',
    ]);
    expect(all.items[0]).toMatchObject({ deviceName: null, thisDevice: false });
    expect(all.items[1]).toMatchObject({ deviceId: null, deviceName: null, target: null });
    expect(all.items[2]).toMatchObject({ deviceName: 'b-laptop', thisDevice: false });
    expect(all.items[4]).toMatchObject({ deviceName: 'a-laptop', thisDevice: true });
    expect(all.nextBefore).toBeNull();

    const one = await on(a, () =>
      nexusCloudActivity(vopts(a, { projectId: REMOTE_PROJECT, limit: 10 })),
    );
    expect(one.projectId).toBe(REMOTE_PROJECT);
    expect(one.items.map((i) => i.target)).toEqual([STREAM, `project:${REMOTE_PROJECT}`]);

    const paged = await on(a, () => nexusCloudActivity(vopts(a, { limit: 2 })));
    expect(paged.items).toHaveLength(2);
    expect(paged.nextBefore).toBe('4');

    const byDevice = await on(a, () => nexusCloudActivity(vopts(a, { deviceId: DEVICE_B })));
    expect(byDevice.items.map((i) => [i.deviceId, i.target])).toEqual([
      [DEVICE_B, `project:${OTHER_PROJECT}`],
      [DEVICE_B, STREAM],
    ]);
    const both = await on(a, () =>
      nexusCloudActivity(vopts(a, { deviceId: DEVICE_B, projectId: REMOTE_PROJECT })),
    );
    expect(both.items.map((i) => i.target)).toEqual([STREAM]);
  });

  it('h: follows nextBefore across pages under a filter, within the page budget', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    await machine('b', DEVICE_B, REPLICA_B);
    fake.activityPageSize = 2;
    fake.activity = Array.from({ length: 9 }, (_, i) => ({
      id: i + 1,
      at: NOW,
      actorUserId: USER,
      // B acted at ids 1, 2 and 6; A at every other id.
      actorDeviceId: [1, 2, 6].includes(i + 1) ? DEVICE_B : DEVICE_A,
      action: 'checkpoint.create',
      target: STREAM,
    }));
    const calls: string[] = [];
    const counting: FetchLike = (input, init) => {
      if (new URL(input).pathname === '/v1/account/activity') calls.push(input);
      return fake.fetch(input, init);
    };
    const all = await on(a, () =>
      nexusCloudActivity({ ...vopts(a), fetch: counting, deviceId: DEVICE_B }),
    );
    // Pages (9,8) (7,6) (5,4) (3,2) (1): five requests, all of B's events, server exhausted.
    expect(all.items.map((i) => i.deviceId)).toEqual([DEVICE_B, DEVICE_B, DEVICE_B]);
    expect(calls).toHaveLength(5);
    expect(calls.every((u) => new URL(u).searchParams.get('limit') === '200')).toBe(true);
    expect(new URL(calls[1] ?? '').searchParams.get('before')).toBe('8');
    expect(all.nextBefore).toBeNull();

    // A budget of two pages stops early and hands back where the server stopped.
    const budget = await on(a, () =>
      nexusCloudActivity(vopts(a, { deviceId: DEVICE_B, maxPages: 2 })),
    );
    expect(budget.items).toHaveLength(1);
    expect(budget.nextBefore).toBe('6');

    // Filling the limit mid-page: nextBefore is the last event returned.
    const filled = await on(a, () =>
      nexusCloudActivity(vopts(a, { deviceId: DEVICE_B, limit: 2 })),
    );
    expect(filled.items).toHaveLength(2);
    expect(filled.nextBefore).toBe('2');
  });
});

describe('cloud vault global scope', () => {
  /** A global store with the real schema and a few registry rows. */
  async function seedHome(m: Machine, registry: string[]): Promise<void> {
    await on(m, async () => {
      await openDualScopeDb('global');
      _resetDualScopeDbCache();
    });
    const db = new DatabaseSync(path.join(m.home, 'cleo.db'));
    const ins = db.prepare(
      'INSERT INTO nexus_project_registry (project_id, project_hash, project_path, name) VALUES (?, ?, ?, ?)',
    );
    for (const id of registry) ins.run(id, `hash-${m.name}-${id}`, `${m.home}/projects/${id}`, id);
    db.close();
  }

  function homeSql<T>(m: Machine, query: string): T[] {
    const db = new DatabaseSync(path.join(m.home, 'cleo.db'));
    try {
      return db.prepare(query).all() as T[];
    } finally {
      db.close();
    }
  }

  it('a fresh device pulls the global store without --force: its own heartbeat row is not unsynced data (T13853)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await seedHome(a, ['p1']);
    await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    // B is freshly logged in: an empty global store plus the heartbeat row login writes.
    await seedHome(b, []);
    fs.writeFileSync(path.join(b.home, 'device-id'), 'device-b-fresh\n');
    _resetDeviceIdCacheForTests();
    const heartbeat = (id: string) => {
      const db = new DatabaseSync(path.join(b.home, 'cleo.db'));
      db.prepare(
        "INSERT INTO nexus_devices (device_id, hostname, os, arch, cleo_version) VALUES (?, 'h', 'darwin', 'arm64', '1')",
      ).run(id);
      db.close();
    };
    heartbeat('device-b-fresh');
    // Another device's row is data this store would lose: still refused.
    heartbeat('device-other');
    const refused = await failure(
      on(b, () => restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull' }))),
    );
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    homeSql(b, "DELETE FROM nexus_devices WHERE device_id = 'device-other'");
    // So is one user-authored row.
    homeSql(
      b,
      "INSERT INTO nexus_project_registry (project_id, project_hash, project_path, name) VALUES ('mine', 'h-mine', '/b/mine', 'mine')",
    );
    const mine = await failure(
      on(b, () => restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull' }))),
    );
    expect(mine.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    homeSql(b, "DELETE FROM nexus_project_registry WHERE project_id = 'mine'");
    const pulled = await on(b, () =>
      restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull' })),
    );
    expect(pulled.status).toBe('restored');
    expect(
      homeSql<{ project_id: string }>(b, 'SELECT project_id FROM nexus_project_registry'),
    ).toEqual([{ project_id: 'p1' }]);
  });

  it('a vault snapshot carries no local change journal: capture, undo, frame, quarantine, apply intents (T13042, T12757)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    await seedHome(a, ['p1']);
    const journal = [
      '_sync_capture',
      '_sync_undo',
      '_sync_frame',
      '_sync_quarantine',
      '_sync_apply_intent',
    ];
    const sentinel = 'JOURNAL-IMAGE-SENTINEL-T13042';
    const live = new DatabaseSync(path.join(a.home, 'cleo.db'));
    ensureSyncSchema(live, {
      root: path.resolve(import.meta.dirname, '../../../migrations/sync-journal'),
    });
    const img = JSON.stringify({ name: sentinel });
    live
      .prepare(
        "INSERT INTO _sync_capture (tbl, op, rk, img, at_ms, frame) VALUES ('nexus_project_registry', 'U', 'p1', ?, 0, 'f1')",
      )
      .run(img);
    live.exec("INSERT INTO _sync_frame (frame, kind) VALUES ('f1', 'test')");
    live
      .prepare(
        "INSERT INTO _sync_undo (seq, tbl, rk, op, before_full) VALUES (1, 'nexus_project_registry', 'p1', 'U', ?)",
      )
      .run(img);
    live
      .prepare(
        "INSERT INTO _sync_quarantine (seq, tbl, op, rk, img, at_ms, reason, quarantined_at_ms) VALUES (1, 'nexus_project_registry', 'U', 'p1', ?, 0, 'test', 0)",
      )
      .run(img);
    live
      .prepare(
        "INSERT INTO _sync_apply_intent (frame, tbl, uid, col, enc) VALUES ('f1', 'nexus_project_registry', 'p1', 'name', ?)",
      )
      .run(sentinel);
    live.close();
    await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    const head = fake.stream(HOME_STREAM).checkpoints.at(-1);
    if (!head || !fake.escrow) throw new Error('fixture');
    const dir = path.join(base, 'opened');
    fs.mkdirSync(dir, { recursive: true });
    const gz = path.join(base, 'opened.tar.gz');
    fs.writeFileSync(
      gz,
      openAead(
        nexusHomeDataKey(fake.escrow.mk),
        fake.blobs.get(head.blobSha256)?.bytes ?? Buffer.alloc(0),
        'checkpoint',
        `checkpoint/v2\n${head.streamId}\n${head.checkpointId}\n${head.coversSeq}`,
      ),
    );
    expect(gunzipSync(fs.readFileSync(gz)).includes(Buffer.from(sentinel))).toBe(false);
    await tarExtract({ file: gz, cwd: dir });
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'),
    ) as PortableBundleManifest;
    const entry = manifest.global?.home.databases.find((d) => d.relPath === 'cleo.db');
    if (!entry) throw new Error('fixture: no cleo.db in the snapshot');
    const shipped = new DatabaseSync(path.join(dir, entry.bundlePath), { readOnly: true });
    try {
      for (const t of journal) {
        const n = (shipped.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n;
        expect({ t, n }).toEqual({ t, n: 0 });
      }
    } finally {
      shipped.close();
    }
    // The live journal is this device's and stays.
    for (const t of journal) {
      expect(homeSql<{ n: number }>(a, `SELECT count(*) AS n FROM ${t}`)).toEqual([{ n: 1 }]);
    }
  });

  it('the pushing device verifies match; a later heartbeat then reads ahead (T13852)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    await seedHome(a, ['p1']);
    // The push's own CLI start heartbeats before the snapshot is taken.
    homeSql(
      a,
      "INSERT INTO nexus_devices (device_id, hostname, os, arch, cleo_version, first_seen, last_heartbeat_at) VALUES ('dev-a', 'h', 'darwin', 'arm64', '1', '2026-10-17T00:00:00.000Z', '2026-10-17T00:00:00.000Z')",
    );
    await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    const verified = await on(a, () => verifyNexusVault(vopts(a, { scope: 'global' })));
    expect(verified.verdict).toBe('match');
    // Any later command that heartbeats (cloud verify/status do not) is a real change.
    homeSql(a, "UPDATE nexus_devices SET last_heartbeat_at = '2026-10-17T00:01:01.000Z'");
    const after = await on(a, () => verifyNexusVault(vopts(a, { scope: 'global' })));
    expect(after.verdict).toBe('ahead');
    expect(after.tables.find((t) => t.table === 'nexus_devices')?.match).toBe(false);
  });

  it('i: pushes the home stream and restores it on another device, keeping machine-local state', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await seedHome(a, ['p1', 'p2']);
    await seedHome(b, ['p1']);
    for (const m of [a, b]) {
      // Machine identity and runtime state (T12968).
      fs.writeFileSync(path.join(m.home, 'device-id'), `device-${m.name}\n`);
      fs.mkdirSync(path.join(m.home, 'state', 'sync'), { recursive: true });
      fs.writeFileSync(
        path.join(m.home, 'state', 'sync', `replicas-${m.name}.json`),
        `{"m":"${m.name}"}`,
      );
      // Credentials (T12966): an account secret (portable-secret table) and an agent key.
      const db = new DatabaseSync(path.join(m.home, 'cleo.db'));
      db.prepare(
        "INSERT INTO accounts (id, provider, label, auth_type, secret_enc) VALUES (?, 'p', ?, 'key', ?)",
      ).run(m.name === 'a' ? 1 : 2, `acct-${m.name}`, `SECRET-${m.name}`);
      db.prepare(
        "INSERT INTO agent_registry_agents (id, agent_id, name, created_at, updated_at, api_key_encrypted) VALUES ('ag1', 'ag1', 'agent', '2026-10-01', '2026-10-01', ?)",
      ).run(`KEY-${m.name}`);
      db.close();
    }
    for (const f of [
      'web-server.json',
      'sentient-state.json',
      'device-heartbeat.stamp',
      'nexus.db',
    ]) {
      fs.writeFileSync(path.join(a.home, f), 'machine a');
    }
    fs.mkdirSync(path.join(a.home, 'keys'), { recursive: true });
    fs.writeFileSync(path.join(a.home, 'keys', 'evidence-cache.key'), 'key a');
    // A git remote URL can embed a token: a `strip` column, never in a snapshot (T13007).
    const gitDb = new DatabaseSync(path.join(a.home, 'cleo.db'));
    gitDb
      .prepare(
        "INSERT INTO nexus_project_git_state (project_id, device_id, path, remote_url, probed_at) VALUES ('p2', 'device-a', '/a/p2', ?, '2026-10-01T00:00:00Z')",
      )
      .run('https://user:SEKRIT-TOKEN@git.example/r.git');
    gitDb.close();
    const tableExists = (m: Machine, t: string) =>
      homeSql(m, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${t}'`).length >
      0;

    _resetDeviceIdCacheForTests(); // A's host device id (each machine writes its own)
    const pushed = await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    expect(pushed.status).toBe('pushed');
    expect(pushed.scope).toBe('global');
    expect(pushed.streamId).toBe(HOME_STREAM);
    const cp = fake.stream(HOME_STREAM).checkpoints[0];
    expect(cp?.manifest.tables['nexus_project_registry']?.rows).toBe(2);
    if (!cp || !fake.escrow) throw new Error('fixture');
    const sealed = fake.blobs.get(cp.blobSha256)?.bytes ?? Buffer.alloc(0);
    const tar = gunzipSync(
      openAead(
        nexusHomeDataKey(fake.escrow.mk),
        sealed,
        'checkpoint',
        `checkpoint/v2\n${cp.streamId}\n${cp.checkpointId}\n${cp.coversSeq}`,
      ),
    );
    expect(tar.includes(Buffer.from('nexus_project_git_state'))).toBe(true);
    expect(tar.includes(Buffer.from('SEKRIT-TOKEN'))).toBe(false);
    expect(cp?.manifest.tables['_sync_replica']).toBeUndefined();
    expect(cp?.manifest.tables['accounts']).toBeUndefined();
    // The snapshot names A's own global replica (bound by the push).
    const replicaRows = (m: Machine) =>
      tableExists(m, '_sync_replica')
        ? homeSql<{ replica_id: string }>(m, 'SELECT replica_id FROM _sync_replica ORDER BY 1')
        : [];
    const replicasA = replicaRows(a);
    expect(replicasA.map((r) => r.replica_id)).toContain(cp?.replicaId);
    const again = await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    expect(again.status).toBe('up-to-date');

    // Reads never write (T12974): B's status binds no replica.
    _resetDeviceIdCacheForTests(); // B's host device id from here on
    await on(b, () => nexusVaultStatus(vopts(b, { scope: 'global' })));
    expect(tableExists(b, '_sync_replica')).toBe(false);

    // B never synced its registry row, so the pull needs --force.
    const refused = await failure(
      on(b, () => restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull' }))),
    );
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    const restored = await on(b, () =>
      restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })),
    );
    expect(restored.status).toBe('restored');
    expect(restored.verified).toBe(true);
    expect(restored.target).toBe(b.home);
    // The registry rows come from the snapshot, but this machine keeps its own paths (T12967).
    expect(
      homeSql<{ project_id: string; project_path: string }>(
        b,
        'SELECT project_id, project_path FROM nexus_project_registry ORDER BY 1',
      ),
    ).toEqual([
      { project_id: 'p1', project_path: `${b.home}/projects/p1` },
      // p2 lives on A only: its path is a placeholder here, never A's path (#1773 H2).
      {
        project_id: 'p2',
        project_path: 'cleo-vault-remote:nexus_project_registry:["p2"]:project_path',
      },
    ]);
    // B's credentials survive (T12966); A's account arrives without its secret.
    expect(
      homeSql<{ label: string; secret_enc: string | null }>(
        b,
        'SELECT label, secret_enc FROM accounts ORDER BY id',
      ),
    ).toEqual([
      { label: 'acct-a', secret_enc: null },
      { label: 'acct-b', secret_enc: 'SECRET-b' },
    ]);
    expect(
      homeSql(b, "SELECT api_key_encrypted FROM agent_registry_agents WHERE agent_id = 'ag1'"),
    ).toEqual([{ api_key_encrypted: 'KEY-b' }]);
    // Machine identity and runtime state are not in the snapshot (T12968).
    expect(fs.readFileSync(path.join(b.home, 'device-id'), 'utf8')).toBe('device-b\n');
    expect(fs.readFileSync(path.join(b.home, 'state', 'sync', 'replicas-b.json'), 'utf8')).toBe(
      '{"m":"b"}',
    );
    expect(fs.existsSync(path.join(b.home, 'state', 'sync', 'replicas-a.json'))).toBe(false);
    for (const f of [
      'web-server.json',
      'sentient-state.json',
      'device-heartbeat.stamp',
      'nexus.db',
      'keys',
    ]) {
      expect(fs.existsSync(path.join(b.home, f))).toBe(false);
    }
    // Machine-local tables are never taken from another machine.
    expect(replicaRows(b)).toEqual([]);
    expect(fs.existsSync(path.join(b.home, 'nexus-device.json'))).toBe(true);
    const vb = await on(b, () => verifyNexusVault(vopts(b, { scope: 'global' })));
    expect(vb.verdict).toBe('match');

    // B changes the global store and pushes; A pulls it, keeping its own paths and secrets.
    const db = new DatabaseSync(path.join(b.home, 'cleo.db'));
    db.exec(
      "INSERT INTO nexus_project_registry (project_id, project_hash, project_path, name) VALUES ('p3', 'hash-p3', '/projects/p3', 'p3')",
    );
    db.exec("DELETE FROM agent_registry_agents WHERE agent_id = 'ag1'");
    db.close();
    const pushedB = await on(b, () => pushNexusVault(vopts(b, { scope: 'global' })));
    expect(pushedB.status).toBe('pushed');
    expect(pushedB.parentCheckpointId).toBe(cp?.checkpointId);
    _resetDeviceIdCacheForTests(); // A's own host device id (T13109 review LOW-3)
    const pulled = await on(a, () =>
      restoreNexusVault(vopts(a, { scope: 'global', mode: 'pull' })),
    );
    expect(pulled.status).toBe('restored');
    expect(homeSql(a, 'SELECT COUNT(*) AS n FROM nexus_project_registry')).toEqual([{ n: 3 }]);
    expect(
      homeSql(a, "SELECT project_path FROM nexus_project_registry WHERE project_id = 'p1'"),
    ).toEqual([{ project_path: `${a.home}/projects/p1` }]);
    // A `strip` column is NULL after a restore, for this machine to re-probe (T13022).
    expect(homeSql(a, 'SELECT remote_url FROM nexus_project_git_state')).toEqual([
      { remote_url: null },
    ]);
    // A's own replica rows are carried, never B's; the placed file is a new store
    // instance, so A's replica is retired and a new one bound (T13109).
    expect(pulled.replica).toEqual({
      retired: cp?.replicaId,
      current: expect.any(String),
      reason: 'vault-restore',
    });
    // Recorded in A's own replica registry as a retire candidate for S4.
    const candidates = await on(a, async () => readDeviceRegistry()?.retireCandidates() ?? []);
    expect(candidates).toEqual([
      expect.objectContaining({
        replicaId: cp?.replicaId,
        successor: pulled.replica?.current,
        reason: 'vault-restore',
        scope: 'global',
      }),
    ]);
    const afterPull = homeSql<{ replica_id: string; bound_why: string; successor: string | null }>(
      a,
      'SELECT replica_id, bound_why, successor FROM _sync_replica ORDER BY bound_at',
    );
    expect(afterPull.map((r) => r.replica_id).sort()).toEqual(
      [...replicasA.map((r) => r.replica_id), pulled.replica?.current].sort(),
    );
    expect(afterPull.find((r) => r.replica_id === cp?.replicaId)).toMatchObject({
      successor: pulled.replica?.current,
    });
    expect(afterPull.find((r) => r.replica_id === pulled.replica?.current)).toMatchObject({
      bound_why: 'rebind:vault-restore',
      successor: null,
    });
    expect(fs.readFileSync(path.join(a.home, 'device-id'), 'utf8')).toBe('device-a\n');
    // A's agent key had nowhere to go (B deleted the agent): reported with its remedy.
    const lost = pulled.warnings.find((w) => w.code === 'W_NEXUS_VAULT_CREDENTIALS_LOST');
    expect(lost?.message).toContain('agent_registry_agents');
    expect(lost?.message).toContain('re-issue agent keys');
    const va = await on(a, () => verifyNexusVault(vopts(a, { scope: 'global' })));
    expect(va.verdict).toBe('match');
  });

  it('T15423 global push, deep verify and pull leave runner state on its own machine', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    for (const m of [a, b]) {
      await seedHome(m, ['p1']);
      fs.mkdirSync(path.join(m.home, 'run', 'jobs'), { recursive: true });
    }
    const job = (m: Machine) => path.join(m.home, 'run', 'jobs', 'active.json');
    fs.writeFileSync(job(a), 'source runtime');
    fs.writeFileSync(job(b), 'local runtime');
    await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    fs.unlinkSync(job(a));
    const check = await on(a, () =>
      verifyNexusVault({ ...vopts(a, { scope: 'global' }), deep: true }),
    );
    expect(check.deep?.snapshots[0]?.ok).toBe(true);
    expect(check.verdict).toBe('match');
    await on(b, () => restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })));
    expect(fs.readFileSync(job(b), 'utf8')).toBe('local runtime');
  });

  it('CLEO-installed content and the install id stay per machine (T13022)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await seedHome(a, ['p1']);
    await seedHome(b, ['p1']);
    const installed = [
      'templates/CLEO-INJECTION.md',
      'skills/ct-x/SKILL.md',
      'hooks/nexus-augment.sh',
      'extensions/cleo-startup.js',
      'pi-extensions/orchestrator.ts',
      'llm-catalog/latest.json',
      '.migrations/m1.done',
      'CLEOOS-IDENTITY.md',
      'cant/starter/team.cant',
    ];
    const config = (m: Machine, model: string, installId: string | null) =>
      fs.writeFileSync(
        path.join(m.home, 'config.json'),
        JSON.stringify({
          llm: { model },
          telemetry: { enabled: false, ...(installId ? { installId } : {}) },
        }),
      );
    for (const m of [a, b]) {
      for (const rel of installed) {
        fs.mkdirSync(path.dirname(path.join(m.home, rel)), { recursive: true });
        fs.writeFileSync(path.join(m.home, rel), `cleo version on ${m.name}`);
      }
      config(m, `model-${m.name}`, `install-${m.name}`);
    }
    // B runs a newer CLEO that installed one more skill.
    fs.mkdirSync(path.join(b.home, 'skills', 'ct-new'), { recursive: true });
    fs.writeFileSync(path.join(b.home, 'skills', 'ct-new', 'SKILL.md'), 'newer');

    await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    const cp = fake.stream(HOME_STREAM).checkpoints.at(-1);
    if (!cp || !fake.escrow) throw new Error('fixture');
    const tar = gunzipSync(
      openAead(
        nexusHomeDataKey(fake.escrow.mk),
        fake.blobs.get(cp.blobSha256)?.bytes ?? Buffer.alloc(0),
        'checkpoint',
        `checkpoint/v2\n${cp.streamId}\n${cp.checkpointId}\n${cp.coversSeq}`,
      ),
    );
    // None of A's installed files is in the snapshot (the manifest may name an exclusion).
    expect(tar.includes(Buffer.from('cleo version on a'))).toBe(false);
    expect(tar.includes(Buffer.from('model-a'))).toBe(true);

    const pulled = await on(b, () =>
      restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })),
    );
    expect(pulled.status).toBe('restored');
    for (const rel of installed) {
      expect(fs.readFileSync(path.join(b.home, rel), 'utf8')).toBe('cleo version on b');
    }
    expect(fs.readFileSync(path.join(b.home, 'skills', 'ct-new', 'SKILL.md'), 'utf8')).toBe(
      'newer',
    );
    // The user's settings come from the snapshot; the install id stays this machine's.
    expect(JSON.parse(fs.readFileSync(path.join(b.home, 'config.json'), 'utf8'))).toEqual({
      llm: { model: 'model-a' },
      telemetry: { enabled: false, installId: 'install-b' },
    });
    expect((await on(b, () => verifyNexusVault(vopts(b, { scope: 'global' })))).verdict).toBe(
      'match',
    );

    // A's next push reaches B with a plain pull; B's installed files and id never count as changes.
    config(a, 'model-a2', 'install-a');
    await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    const plain = await on(b, () => restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull' })));
    expect(plain.status).toBe('restored');
    expect(JSON.parse(fs.readFileSync(path.join(b.home, 'config.json'), 'utf8'))).toEqual({
      llm: { model: 'model-a2' },
      telemetry: { enabled: false, installId: 'install-b' },
    });

    // A machine with no install id does not take the snapshot's.
    config(b, 'model-a2', null);
    const forced = await on(b, () =>
      restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })),
    );
    expect(forced.status).toBe('restored');
    expect(JSON.parse(fs.readFileSync(path.join(b.home, 'config.json'), 'utf8'))).toEqual({
      llm: { model: 'model-a2' },
      telemetry: { enabled: false },
    });
  });

  it('a global snapshot never carries git marks: a crafted flag hides nothing (T13038)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await seedHome(a, ['p1']);
    await seedHome(b, ['p1']);
    fs.mkdirSync(path.join(a.home, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(a.home, 'notes', 'global.md'), 'g1\n');
    await on(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    const head = fake.stream(HOME_STREAM).checkpoints.at(-1);
    if (!head || !fake.escrow) throw new Error('fixture');
    const homeKey = nexusHomeDataKey(fake.escrow.mk);

    // A key holder re-pushes the same bundle with the file flagged as git-tracked.
    const work = path.join(base, 'crafted');
    const dir = path.join(work, 'x');
    fs.mkdirSync(dir, { recursive: true });
    const gz = path.join(work, 'in.tar.gz');
    fs.writeFileSync(
      gz,
      openAead(
        homeKey,
        fake.blobs.get(head.blobSha256)?.bytes ?? Buffer.alloc(0),
        'checkpoint',
        `checkpoint/v2\n${head.streamId}\n${head.checkpointId}\n${head.coversSeq}`,
      ),
    );
    await tarExtract({ file: gz, cwd: dir });
    const manifestFile = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as PortableBundleManifest;
    const entry = manifest.global?.home.files.find((f) => f.relPath === 'notes/global.md');
    if (!entry) throw new Error('fixture');
    entry.gitTracked = true;
    manifest.integrity.manifestHash = computeManifestHash(manifest);
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    const out = path.join(work, 'out.tar.gz');
    await tarCreate({ gzip: true, file: out, cwd: dir }, fs.readdirSync(dir));
    const journal = new Journal({
      http: new Http({ baseUrl: API, token: a.token, deviceId: a.deviceId, fetch: fake.fetch }),
      streamId: HOME_STREAM,
      replicaId: head.replicaId,
      deviceId: DEVICE_A,
      signing: a.keys.signing,
      key: homeKey,
      fetch: fake.fetch,
    });
    await journal.pushCheckpoint({
      bundle: fs.readFileSync(out),
      manifest: structuredClone(head.manifest),
      cursor: cursorFromCheckpoint(head),
      parentCheckpointId: head.checkpointId,
    });

    // The flag is ignored: the snapshot verifies with the file counted, and B owns its copy.
    const pulled = await on(b, () =>
      restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })),
    );
    expect(pulled.status).toBe('restored');
    expect(fs.readFileSync(path.join(b.home, 'notes', 'global.md'), 'utf8')).toBe('g1\n');
    expect(b.state.stream(API, USER, HOME_STREAM, b.home)?.gitTracked).toBeUndefined();
    fs.writeFileSync(path.join(b.home, 'notes', 'global.md'), 'b edit\n');
    const vb = await on(b, () => verifyNexusVault(vopts(b, { scope: 'global' })));
    expect(vb.verdict).toBe('ahead');
    const pushed = await on(b, () => pushNexusVault(vopts(b, { scope: 'global' })));
    expect(pushed.status).toBe('pushed');
  });
});

describe('cloud vault round 3 (#1773)', () => {
  const insertTask = (m: Machine, id: string, title = 'new') =>
    exec(m, `INSERT INTO tasks_tasks (id, title) VALUES ('${id}', '${title}')`);
  const warning = (r: { warnings: Array<{ code: string; message: string }> }, code: string) =>
    r.warnings.find((w) => w.code === code);

  it('R3PROBE-1: a file or database another device deleted is deleted here too (T13004)', async () => {
    const { a, b } = await twoMachines();
    const adr = (m: Machine) => path.join(m.root, '.cleo', 'adrs', 'old.md');
    const blobsDb = (m: Machine) => path.join(m.root, '.cleo', 'blobs', 'manifest.db');
    fs.mkdirSync(path.dirname(adr(a)), { recursive: true });
    fs.writeFileSync(adr(a), '# old\n');
    fs.mkdirSync(path.dirname(blobsDb(a)), { recursive: true });
    const blobs = new DatabaseSync(blobsDb(a));
    blobs.exec("CREATE TABLE blobs (sha TEXT PRIMARY KEY); INSERT INTO blobs VALUES ('aa');");
    blobs.close();
    // The docs audit key is a secret: never in a snapshot (T13007).
    fs.mkdirSync(path.join(a.root, '.cleo', 'audit'), { recursive: true });
    fs.writeFileSync(path.join(a.root, '.cleo', 'audit', '.audit-secret'), 'a'.repeat(64));
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    expect(fs.existsSync(adr(b))).toBe(true);
    expect(fs.existsSync(blobsDb(b))).toBe(true);
    expect(fs.existsSync(path.join(b.root, '.cleo', 'audit', '.audit-secret'))).toBe(false);
    // B's own machine-local files and secrets are never removed.
    fs.writeFileSync(path.join(b.root, '.cleo', 'worktrees.json'), '{"b":1}');
    fs.mkdirSync(path.join(b.root, '.cleo', 'audit'), { recursive: true });
    fs.writeFileSync(path.join(b.root, '.cleo', 'audit', '.audit-secret'), 'b'.repeat(64));
    fs.mkdirSync(path.join(b.root, '.cleo', 'keys'), { recursive: true });
    fs.writeFileSync(path.join(b.root, '.cleo', 'keys', 'identity.key'), 'B-KEY');

    fs.rmSync(adr(a));
    fs.rmSync(blobsDb(a));
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(fs.existsSync(adr(b))).toBe(false);
    expect(fs.existsSync(path.dirname(adr(b)))).toBe(false);
    expect(fs.existsSync(blobsDb(b))).toBe(false);
    const removed = warning(pulled, 'W_NEXUS_VAULT_REMOVED')?.message;
    expect(removed).toContain('adrs/old.md');
    expect(removed).toContain('blobs/manifest.db');
    expect(fs.readFileSync(path.join(b.root, '.cleo', 'worktrees.json'), 'utf8')).toBe('{"b":1}');
    expect(fs.readFileSync(path.join(b.root, '.cleo', 'audit', '.audit-secret'), 'utf8')).toBe(
      'b'.repeat(64),
    );
    expect(fs.readFileSync(path.join(b.root, '.cleo', 'keys', 'identity.key'), 'utf8')).toBe(
      'B-KEY',
    );
    expect(fs.existsSync(path.join(b.root, '.cleo', 'nexus-link.json'))).toBe(true);
    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    expect(vb.verdict).toBe('match');

    // A's next push: B's plain pull works (nothing stale is left to look like a local change).
    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    const again = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(again.status).toBe('restored');
    expect(taskCount(b)).toBe(6);
  });

  it('R3PROBE-2: a local config.json edit blocks a plain pull; machine-local files stay (T13005)', async () => {
    const { a, b } = await twoMachines();
    const cfg = (m: Machine) => path.join(m.root, '.cleo', 'config.json');
    const worktrees = (m: Machine) => path.join(m.root, '.cleo', 'worktrees.json');
    fs.writeFileSync(
      cfg(a),
      JSON.stringify({ storage: { root: `${a.root}/data` }, mode: 'a' }, null, 2),
    );
    fs.writeFileSync(path.join(a.root, '.cleo', 'project-context.json'), '{"primaryType":"node"}');
    fs.writeFileSync(worktrees(a), '{"from":"a"}');
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    // The config's paths follow the store, and the relocated copy still verifies.
    expect(JSON.parse(fs.readFileSync(cfg(b), 'utf8'))).toEqual({
      storage: { root: `${b.root}/data` },
      mode: 'a',
    });
    // A's worktree index never arrives: it names A's worktrees.
    expect(fs.existsSync(worktrees(b))).toBe(false);
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
    fs.writeFileSync(worktrees(b), '{"from":"b"}');

    // B edits its config after its last sync, then A pushes.
    fs.writeFileSync(
      cfg(b),
      JSON.stringify({ storage: { root: `${b.root}/data` }, mode: 'b' }, null, 2),
    );
    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    expect(vb.verdict).toBe('ahead');
    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    const refused = await failure(on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    expect(refused.message).toContain('zz_vault_files');
    expect(JSON.parse(fs.readFileSync(cfg(b), 'utf8')).mode).toBe('b');

    // --force takes the cloud's config (relocated here) and keeps B's worktree index.
    const forced = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull', force: true })));
    expect(forced.status).toBe('restored');
    expect(JSON.parse(fs.readFileSync(cfg(b), 'utf8'))).toEqual({
      storage: { root: `${b.root}/data` },
      mode: 'a',
    });
    expect(fs.readFileSync(worktrees(b), 'utf8')).toBe('{"from":"b"}');
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
  });

  it('N4: --force over a newer head with no lease is a labelled fork; synced past it, no warning', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    insertTask(a, 'A1');
    const a2 = await on(a, () => pushNexusVault(vopts(a)));
    insertTask(b, 'B1');
    const stale = await failure(on(b, () => pushNexusVault(vopts(b))));
    expect(stale.code).toBe('E_NEXUS_VAULT_BEHIND');

    // No hold: the lease is handed back, and the label stays on the snapshot.
    const forked = await on(b, () => pushNexusVault(vopts(b, { force: true })));
    expect(forked.status).toBe('pushed');
    expect(forked.forked).toBe(true);
    expect(forked.parentCheckpointId).toBe(a2.snapshot?.checkpointId);
    expect(fake.leases.size).toBe(0);
    expect(fake.activity.some((e) => e.action === 'lease.force_take')).toBe(false);
    expect(fake.stream(STREAM).checkpoints.at(-1)?.manifest.tables['zz_vault_fork']?.rows).toBe(0);

    const va = await on(a, () => verifyNexusVault(vopts(a)));
    expect(va.verdict).toBe('behind');
    expect(va.tables.map((t) => t.table)).not.toContain('zz_vault_fork');
    const fork = warning(va, 'W_NEXUS_VAULT_FORK')?.message;
    expect(fork).toContain(forked.snapshot?.checkpointId);
    expect(fork).toContain(REPLICA_A);
    // The device that forked is not warned about its own fork.
    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    expect(vb.verdict).toBe('match');
    expect(warning(vb, 'W_NEXUS_VAULT_FORK')).toBeUndefined();

    // A fork older than this machine's last sync is no news: no warning once A pulled it.
    const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    const after = await on(a, () => verifyNexusVault(vopts(a)));
    expect(after.verdict).toBe('match');
    expect(warning(after, 'W_NEXUS_VAULT_FORK')).toBeUndefined();

    // The next ordinary push is not a fork and does not carry the label.
    insertTask(a, 'A2');
    const next = await on(a, () => pushNexusVault(vopts(a)));
    expect(next.forked).toBe(false);
    expect(
      fake.stream(STREAM).checkpoints.at(-1)?.manifest.tables['zz_vault_fork'],
    ).toBeUndefined();
    expect(fake.activity.some((e) => e.action.startsWith('checkpoint.refused'))).toBe(false);
  });

  it('N5: a project restored onto a new machine carries none of the pusher machine state', async () => {
    const { a, b } = await twoMachines();
    exec(
      a,
      `ALTER TABLE tasks_tasks ADD COLUMN claimed_by_session TEXT;
       ALTER TABLE tasks_tasks ADD COLUMN lease_expires_at INTEGER;
       UPDATE tasks_tasks SET claimed_by_session = 'sess-a', lease_expires_at = 99 WHERE id = 'T0';
       CREATE TABLE _writer_leases (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, lane TEXT NOT NULL,
         holder_id TEXT NOT NULL, holder_pid INTEGER NOT NULL, epoch INTEGER NOT NULL,
         acquired_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL,
         reentrancy_depth INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1);
       INSERT INTO _writer_leases (scope, lane, holder_id, holder_pid, epoch, acquired_at, heartbeat_at, ttl_ms)
         VALUES ('project', 'tasks', 'a-writer', 4242, 1, ${Date.now()}, ${Date.now()}, 60000);`,
    );
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    // Machine-local tables arrive empty, and another machine's claim is not B's.
    expect(sql(b, 'SELECT replica_id FROM _sync_replica')).toEqual([]);
    expect(sql(b, 'SELECT holder_pid FROM _writer_leases')).toEqual([]);
    expect(
      sql(b, "SELECT claimed_by_session, lease_expires_at FROM tasks_tasks WHERE id = 'T0'"),
    ).toEqual([{ claimed_by_session: null, lease_expires_at: null }]);
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');

    // A later pull keeps B's own claim on a row it has, and brings none for a new row.
    exec(b, "UPDATE tasks_tasks SET claimed_by_session = 'sess-b' WHERE id = 'T1'");
    exec(
      a,
      "INSERT INTO tasks_tasks (id, title, claimed_by_session, lease_expires_at) VALUES ('A1', 'new', 'sess-a', 7)",
    );
    await on(a, () => pushNexusVault(vopts(a)));
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(
      sql(
        b,
        "SELECT id, claimed_by_session, lease_expires_at FROM tasks_tasks WHERE id IN ('A1', 'T1') ORDER BY id",
      ),
    ).toEqual([
      { id: 'A1', claimed_by_session: null, lease_expires_at: null },
      { id: 'T1', claimed_by_session: 'sess-b', lease_expires_at: null },
    ]);
  });

  it("device B pulls device A's reconciled store and enables sync without being refused (T13324)", async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    // Both machines hold the project's bare legacy rows (local-only, never in a snapshot).
    const legacy = `CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT);
      INSERT INTO tasks VALUES ('T0', 'task 0'), ('T8', 'legacy'), ('T9', 'legacy');`;
    exec(b, legacy);
    const enable = (m: Machine) => {
      const db = new DatabaseSync(path.join(m.root, '.cleo', 'cleo.db'));
      try {
        // The fixture's two-column _sync_replica predates the journal schema.
        db.exec('DROP TABLE IF EXISTS _sync_replica');
        return setSyncFlag(db, 'sync.capture', true);
      } finally {
        db.close();
      }
    };
    expect(() => enable(b)).toThrow(LegacyOnlyStoreError);
    // A reconciles: T8 and T9 are carried, T9 is deleted since, and the store
    // records the run (T13320).
    exec(a, `${legacy} INSERT INTO tasks_tasks (id, title) VALUES ('T8', 'legacy');`);
    const da = new DatabaseSync(path.join(a.root, '.cleo', 'cleo.db'));
    try {
      recordBareAccounts(da, [bareTableDigest(da, 'main', 'tasks')], 'exodus-reconcile-a');
      expect(legacyStrands(da)).toEqual([]);
    } finally {
      da.close();
    }
    await on(a, () => pushNexusVault(vopts(a)));

    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    // B keeps its own bare rows and takes A's record, which describes them.
    expect(sql(b, 'SELECT id FROM tasks ORDER BY id')).toEqual([
      { id: 'T0' },
      { id: 'T8' },
      { id: 'T9' },
    ]);
    expect(sql(b, "SELECT id FROM tasks_tasks WHERE id IN ('T8', 'T9')")).toEqual([{ id: 'T8' }]);
    expect(sql(b, `SELECT bare_table, run FROM "${BARE_ACCOUNTS_TABLE}"`)).toEqual([
      { bare_table: 'tasks', run: 'exodus-reconcile-a' },
    ]);
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
    expect(enable(b)).toBe(true);
    expect(sql(b, "SELECT value FROM _sync_meta WHERE key = 'sync.capture'")).toEqual([
      { value: '1' },
    ]);
  });

  it('no snapshot takes what agents saved or a goal, and a pull keeps what this machine has (T16694)', async () => {
    const { a, b } = await twoMachines();
    const saved = (m: Machine) => sql(m, 'SELECT id, text FROM tasks_saved_records');
    const goals = (m: Machine) => sql(m, 'SELECT idempotency_key AS id, intent FROM tasks_goal');
    exec(
      a,
      `CREATE TABLE tasks_saved_records (id TEXT PRIMARY KEY, text TEXT);
       INSERT INTO tasks_saved_records VALUES ('s-a', 'private of a');
       CREATE TABLE tasks_goal (idempotency_key TEXT PRIMARY KEY, intent TEXT);
       INSERT INTO tasks_goal VALUES ('g-a', 'goal of a');`,
    );
    await on(a, () => pushNexusVault(vopts(a)));
    const listed = Object.keys(fake.stream(STREAM).checkpoints.at(-1)?.manifest.tables ?? {});
    expect(listed.filter((t) => /saved_records|goal/.test(t))).toEqual([]);
    await restoreOntoB(b);
    expect([saved(b), goals(b)]).toEqual([[], []]);
    exec(
      b,
      `INSERT INTO tasks_saved_records VALUES ('s-b', 'private of b');
       INSERT INTO tasks_goal VALUES ('g-b', 'goal of b');`,
    );
    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(sql(b, "SELECT id FROM tasks_tasks WHERE id = 'A1'")).toEqual([{ id: 'A1' }]);
    expect(saved(b)).toEqual([{ id: 's-b', text: 'private of b' }]);
    expect(goals(b)).toEqual([{ id: 'g-b', intent: 'goal of b' }]);
    expect(saved(a)).toEqual([{ id: 's-a', text: 'private of a' }]);
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
  });

  it.each([
    ['only goal paths are missing', 'pushed'],
    ['another file is missing, too', 'refused'],
    ['another database is missing, too', 'refused'],
    ['the newest snapshot cannot be read', 'refused'],
  ])('the first snapshot without goals over one of another computer: %s (T16694)', async (what, result) => {
    fake.refuseDrops = true;
    const { a, b } = await twoMachines();
    const at = (m: Machine, rel: string) => path.join(m.root, '.cleo', rel);
    for (const rel of ['goals/g1/ledger.jsonl', 'goals-archive/g0/ledger.jsonl', 'notes/keep.md']) {
      fs.mkdirSync(path.dirname(at(a, rel)), { recursive: true });
      fs.writeFileSync(at(a, rel), `text of ${rel}`);
    }
    for (const rel of ['goals/g1/copy.db', 'notes/other.db']) {
      const db = new DatabaseSync(at(a, rel));
      db.exec("CREATE TABLE who (name TEXT); INSERT INTO who VALUES ('a')");
      db.close();
    }
    await on(a, () => asRelease30(() => pushNexusVault(vopts(a))));
    await restoreOntoB(b);
    const parent = fake.stream(STREAM).checkpoints.at(-1);
    insertTask(b, 'B1');
    if (what.startsWith('another file')) fs.rmSync(at(b, 'notes/keep.md'));
    if (what.startsWith('another database')) fs.rmSync(at(b, 'notes/other.db'));
    if (what.startsWith('the newest')) {
      const blob = fake.blobs.get(parent?.blobSha256 ?? '');
      if (!blob) throw new Error('fixture: no snapshot bytes');
      blob.bytes = null;
    }
    const push = on(b, () => pushNexusVault(vopts(b)));
    if (result === 'pushed') {
      expect((await push).status).toBe('pushed');
      expect(fake.meantDrops).toEqual([['zz_vault_db_goals_g1_copy_db', 'zz_vault_files']]);
      return;
    }
    await expect(push).rejects.toMatchObject({ code: 'E_NEXUS_VAULT_REFUSED' });
    expect(fake.meantDrops).toEqual([]);
    expect(fake.stream(STREAM).checkpoints.at(-1)).toEqual(parent);
  });

  it('a snapshot of v2026.12.30 with goals and saves restores and pulls, and leaves the own ones alone (T16694)', async () => {
    const { a, b } = await twoMachines();
    const tablesOf = (m: Machine) => [
      sql(m, 'SELECT id FROM tasks_saved_records'),
      sql(m, 'SELECT idempotency_key AS id FROM tasks_goal'),
    ];
    const GOAL_FILES = ['goals/g1/ledger.jsonl', 'goals-archive/g0/ledger.jsonl'];
    const GOAL_DB = 'goals/g1/copy.db';
    const at = (m: Machine, rel: string) => path.join(m.root, '.cleo', rel);
    const own = (m: Machine, who: string) => {
      exec(
        m,
        `INSERT INTO tasks_saved_records VALUES ('s-${who}', 'x'); INSERT INTO tasks_goal VALUES ('g-${who}', 'x');`,
      );
      for (const rel of GOAL_FILES) {
        fs.mkdirSync(path.dirname(at(m, rel)), { recursive: true });
        fs.writeFileSync(at(m, rel), `goal of ${who}`);
      }
      const db = new DatabaseSync(at(m, GOAL_DB));
      db.exec(`CREATE TABLE who (name TEXT); INSERT INTO who VALUES ('${who}')`);
      db.close();
    };
    const holdsOwn = (m: Machine, who: string) => {
      expect(tablesOf(m)).toEqual([[{ id: `s-${who}` }], [{ id: `g-${who}` }]]);
      for (const rel of GOAL_FILES) {
        expect(fs.readFileSync(at(m, rel), 'utf8'), rel).toBe(`goal of ${who}`);
      }
      const db = new DatabaseSync(at(m, GOAL_DB), { readOnly: true });
      expect(db.prepare('SELECT name FROM who').all()).toEqual([{ name: who }]);
      db.close();
    };
    exec(
      a,
      `CREATE TABLE tasks_saved_records (id TEXT PRIMARY KEY, text TEXT);
       CREATE TABLE tasks_goal (idempotency_key TEXT PRIMARY KEY, intent TEXT);`,
    );
    own(a, 'a');
    // With rows: a table the parent snapshot had stays listed, with none.
    const goalKeys = () =>
      Object.entries(fake.stream(STREAM).checkpoints.at(-1)?.manifest.tables ?? {})
        .filter(([t, e]) => /saved_records|goal/.test(t) && e.rows > 0)
        .map(([t]) => t);
    await on(a, () => asRelease30(() => pushNexusVault(vopts(a))));
    // The fixture is what the older release sent, or the rest proves nothing.
    expect(goalKeys().sort()).toEqual([
      'tasks_goal',
      'tasks_saved_records',
      'zz_vault_db_goals_g1_copy_db',
    ]);

    await restoreOntoB(b);
    expect(taskCount(b)).toBe(5);
    expect(tablesOf(b)).toEqual([[], []]);
    expect(fs.existsSync(at(b, 'goals'))).toBe(false);
    expect(fs.existsSync(at(b, 'goals-archive'))).toBe(false);

    own(b, 'b');
    insertTask(a, 'A1');
    await on(a, () => asRelease30(() => pushNexusVault(vopts(a))));
    // Its sync state names the goal files of the snapshot; neither they nor b's own count as a change.
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(taskCount(b)).toBe(6);
    holdsOwn(b, 'b');
    const cwd = path.join(b.root, 'safety');
    fs.mkdirSync(cwd);
    await tarExtract({ file: pulled.safetyBackup ?? '', cwd });
    const inSafety = fs.readdirSync(cwd, { recursive: true, encoding: 'utf8' });
    for (const rel of [...GOAL_FILES, GOAL_DB]) {
      expect(
        inSafety.some((f) => f.endsWith(`/cleo/${rel}`)),
        rel,
      ).toBe(true);
    }

    // b's next snapshot has none of it, and a, which pushed the old one, keeps its own.
    insertTask(b, 'B1');
    expect((await on(b, () => pushNexusVault(vopts(b)))).status).toBe('pushed');
    expect(goalKeys()).toEqual([]);
    expect((await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    expect(taskCount(a)).toBe(7);
    holdsOwn(a, 'a');
    expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
  });

  it('N6: a push whose state write was lost does not leave the device behind its own snapshot', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    insertTask(a, 'A1');
    // The crash: the checkpoint lands, the state write never happens.
    const saveStream = a.state.saveStream.bind(a.state);
    a.state.saveStream = () => {
      throw new Error('crashed before recording the snapshot');
    };
    await expect(on(a, () => pushNexusVault(vopts(a)))).rejects.toThrow(/crashed/);
    a.state.saveStream = saveStream;
    const pushed = { snapshot: fake.stream(STREAM).checkpoints.at(-1) ?? null };
    expect(pushed.snapshot?.deviceId).toBe(DEVICE_A);
    const v = await on(a, () => verifyNexusVault(vopts(a)));
    expect(v.verdict).toBe('match');
    expect(v.lastSynced).toBe(pushed.snapshot?.checkpointId);
    const pull = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(pull.status).toBe('up-to-date');
    insertTask(a, 'A2');
    const next = await on(a, () => pushNexusVault(vopts(a)));
    expect(next.status).toBe('pushed');
    expect(next.parentCheckpointId).toBe(pushed.snapshot?.checkpointId);

    // Another device's snapshot is never taken as this store's own.
    await restoreOntoB(b);
    insertTask(a, 'A3');
    await on(a, () => pushNexusVault(vopts(a)));
    insertTask(b, 'B1');
    const behind = await failure(on(b, () => pushNexusVault(vopts(b))));
    expect(behind.code).toBe('E_NEXUS_VAULT_BEHIND');
  });

  it('verify and pull decide nothing from a snapshot whose signature fails', async () => {
    const { a, b } = await twoMachines();
    const v1 = await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    insertTask(a, 'X1', 'same');
    const v2 = await on(a, () => pushNexusVault(vopts(a)));
    // B makes exactly A's change: its store now hashes like v2, not like v1.
    insertTask(b, 'X1', 'same');
    insertTask(a, 'X2', 'more');
    await on(a, () => pushNexusVault(vopts(a)));
    // The server swaps v1's manifest for v2's, so B would look unchanged since its sync.
    const s = fake.stream(STREAM);
    const forged = s.checkpoints.find((c) => c.checkpointId === v1.snapshot?.checkpointId);
    const real = s.checkpoints.find((c) => c.checkpointId === v2.snapshot?.checkpointId);
    if (!forged || !real) throw new Error('fixture');
    forged.manifest = structuredClone(real.manifest);
    const refused = await failure(on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    expect(taskCount(b)).toBe(6);
    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    expect(
      vb.warnings.some(
        (w) =>
          w.code === 'W_NEXUS_VAULT_UNTRUSTED_SNAPSHOT' && w.message.includes(forged.checkpointId),
      ),
    ).toBe(true);

    // A forged head: nothing is compared with it.
    const head = s.checkpoints.at(-1);
    if (!head) throw new Error('fixture');
    head.signature = Buffer.alloc(64).toString('base64');
    const va = await on(a, () => verifyNexusVault(vopts(a)));
    expect(va.verdict).toBe('untrusted');
    expect(va.tables).toEqual([]);
    expect(va.head).toBeNull();
    expect(va.remedy).toContain('do not pull it');
    expect(va.devices.map((d) => d.checkpointId)).not.toContain(head.checkpointId);
  });

  it('safety bundles are rotated, keeping the newest ten', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    const dir = path.join(b.root, '.cleo', 'backups', 'vault');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 12; i++) {
      const day = String(i).padStart(2, '0');
      fs.writeFileSync(
        path.join(dir, `pre-restore-2026-01-${day}T00-00-00-000Z.cleobundle.tar.gz`),
        'old',
      );
    }
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'kept');
    // Older pre-merge bundles rotate on their own: a restore never evicts them (T13507 LOW).
    fs.writeFileSync(path.join(dir, 'pre-merge-2025-01-01T00-00-00-000Z.cleobundle.tar.gz'), 'm');
    const forced = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull', force: true })));
    expect(
      fs.existsSync(path.join(dir, 'pre-merge-2025-01-01T00-00-00-000Z.cleobundle.tar.gz')),
    ).toBe(true);
    const left = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith('pre-restore-'))
      .sort();
    expect(left).toHaveLength(10);
    expect(left[0]).toBe('pre-restore-2026-01-04T00-00-00-000Z.cleobundle.tar.gz');
    expect(left).toContain(path.basename(forced.safetyBackup ?? ''));
    expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toBe('kept');
  });

  it('a project restored onto a new machine records its sync under the stream its link names', async () => {
    const { a, b } = await twoMachines();
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    const linkedStream = `project:${REMOTE_PROJECT}:linked`;
    await on(b, () =>
      restoreNexusVault(
        vopts(b, {
          mode: 'restore',
          projectId: REMOTE_PROJECT,
          into: b.root,
          relink: async () => {
            link(b);
            const file = path.join(b.root, '.cleo', 'nexus-link.json');
            const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as {
              links: Record<string, { streamId: string }>;
            };
            const entry = doc.links[API];
            if (entry) entry.streamId = linkedStream;
            fs.writeFileSync(file, JSON.stringify(doc));
            return [];
          },
        }),
      ),
    );
    expect(b.state.stream(API, USER, linkedStream, b.root)?.lastCheckpointId).toBe(
      pushed.snapshot?.checkpointId,
    );
  });
});

describe('cloud vault round 4 (#1773)', () => {
  const cleoFile = (m: Machine, rel: string) => path.join(m.root, '.cleo', rel);
  const write = (m: Machine, rel: string, text: string) => {
    fs.mkdirSync(path.dirname(cleoFile(m, rel)), { recursive: true });
    fs.writeFileSync(cleoFile(m, rel), text);
  };
  const read = (m: Machine, rel: string) =>
    fs.existsSync(cleoFile(m, rel)) ? fs.readFileSync(cleoFile(m, rel), 'utf8') : null;
  const insertTask = (m: Machine, id: string) =>
    exec(m, `INSERT INTO tasks_tasks (id, title) VALUES ('${id}', 'new')`);
  const warning = (r: { warnings: Array<{ code: string; message: string }> }, code: string) =>
    r.warnings.find((w) => w.code === code);
  /** git in `m`'s project, with no user hooks, signing or ambient repository. */
  const git = (m: Machine, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=vault@test.invalid',
        '-c',
        'user.name=vault test',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {
        cwd: m.root,
        encoding: 'utf8',
        env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
      },
    );
  const commit = (m: Machine, ...rels: string[]) => {
    if (!fs.existsSync(path.join(m.root, '.git'))) git(m, 'init', '-q');
    git(m, 'add', '--', ...rels.map((r) => `.cleo/${r}`));
    git(m, 'commit', '-q', '-m', 'track');
  };

  it('R4PROBE-7: a plain pull never deletes or overwrites a git-tracked path (T13019)', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    // Two checkouts on different branches: B tracks a research note A lacks,
    // and both track a shared ADR with different content.
    write(a, 'adrs/shared.md', 'A branch\n');
    commit(a, 'adrs/shared.md');
    write(b, 'rcasd/T1/research.md', '# research\n');
    write(b, 'adrs/shared.md', 'B branch\n');
    commit(b, 'rcasd/T1/research.md', 'adrs/shared.md');
    // Tracked paths are git's: a branch difference is not a local change.
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');

    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(taskCount(b)).toBe(6);
    expect(read(b, 'rcasd/T1/research.md')).toBe('# research\n');
    expect(read(b, 'adrs/shared.md')).toBe('B branch\n');
    expect(git(b, 'status', '--porcelain', '--', '.cleo/rcasd', '.cleo/adrs')).toBe('');
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
    // And the next round still works: A pushes, B's plain pull lands (T13038).
    insertTask(a, 'A2');
    await on(a, () => pushNexusVault(vopts(a)));
    expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    expect(read(b, 'rcasd/T1/research.md')).toBe('# research\n');
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
  });

  it('reads git tracking from the store checkout even under a calling hook’s GIT_* env (T14189)', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    write(b, 'adrs/shared.md', 'B branch\n');
    commit(b, 'adrs/shared.md');
    // What a git hook in ANOTHER repository exports to a `cleo` call it runs.
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-hook-repo-'));
    vi.stubEnv('GIT_DIR', path.join(foreign, '.git'));
    vi.stubEnv('GIT_INDEX_FILE', path.join(foreign, '.git', 'index'));
    vi.stubEnv('GIT_PREFIX', 'sub/');
    vi.stubEnv('GIT_NAMESPACE', 'hook-ns');
    try {
      // Tracked paths are still read from B's own checkout, so they match.
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(foreign, { recursive: true, force: true });
    }
  });

  it('a directory that is not a git checkout gets the tracked files, and both sides keep pulling (T13019)', async () => {
    const { a, b } = await twoMachines();
    write(a, 'adrs/tracked.md', 'tracked\n');
    commit(a, 'adrs/tracked.md');
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    expect(read(b, 'adrs/tracked.md')).toBe('tracked\n');
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');

    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    // B (no git) pushes; its snapshot still marks the path tracked, so A's plain pull works.
    insertTask(b, 'B1');
    await on(b, () => pushNexusVault(vopts(b)));
    const pa = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(pa.status).toBe('restored');
    expect(taskCount(a)).toBe(7);
    expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
  });

  it('when git cannot list the tracked files, no file is compared, overwritten or removed (T13019)', async () => {
    const { a, b } = await twoMachines();
    write(a, 'adrs/x.md', 'x1\n');
    write(a, 'adrs/gone.md', 'gone\n');
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    // B's checkout is broken: git fails.
    fs.writeFileSync(path.join(b.root, '.git'), 'gitdir: /nonexistent/cleo-vault-test\n');
    write(b, 'adrs/x.md', 'b edit\n');
    write(b, 'adrs/extra.md', 'extra\n');
    write(a, 'adrs/x.md', 'x2\n');
    fs.rmSync(cleoFile(a, 'adrs/gone.md'));
    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(warning(pulled, 'W_NEXUS_VAULT_GIT_UNKNOWN')?.message).toContain(b.root);
    expect(taskCount(b)).toBe(6);
    expect(read(b, 'adrs/x.md')).toBe('b edit\n');
    expect(read(b, 'adrs/extra.md')).toBe('extra\n');
    expect(read(b, 'adrs/gone.md')).toBe('gone\n');
  });

  it('R4PROBE-4: without a synced snapshot, a restore never removes or overwrites local files unless forced (T13020)', async () => {
    const { a } = await twoMachines();
    write(a, 'adrs/shared.md', 'from a\n');
    await on(a, () => pushNexusVault(vopts(a)));
    // C holds the same project with an empty store and files the cloud never saw.
    const c = await machine('c', '0198a1b2-0000-7000-8000-0000000000d3', uuidv7());
    fs.mkdirSync(path.join(c.root, '.cleo'), { recursive: true });
    fs.writeFileSync(path.join(c.root, '.cleo', 'project-id'), `${LOCAL_PROJECT}\n`);
    const empty = new DatabaseSync(path.join(c.root, '.cleo', 'cleo.db'));
    empty.exec('CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY, title TEXT, file_path TEXT)');
    empty.close();
    write(c, 'adrs/my-draft.md', 'draft\n');
    write(c, 'adrs/shared.md', 'c version\n');
    const opts = { mode: 'restore', projectId: REMOTE_PROJECT, into: c.root } as const;
    const restored = await on(c, () => restoreNexusVault(vopts(c, opts)));
    expect(restored.status).toBe('restored');
    expect(taskCount(c)).toBe(5);
    expect(read(c, 'adrs/my-draft.md')).toBe('draft\n');
    expect(read(c, 'adrs/shared.md')).toBe('c version\n');
    expect(warning(restored, 'W_NEXUS_VAULT_KEPT_LOCAL')?.message).toContain('adrs/shared.md');
    expect(warning(restored, 'W_NEXUS_VAULT_REMOVED')).toBeUndefined();

    // --force takes the snapshot, after the safety bundle.
    const forced = await on(c, () => restoreNexusVault(vopts(c, { ...opts, force: true })));
    expect(forced.safetyBackup).not.toBeNull();
    expect(read(c, 'adrs/my-draft.md')).toBeNull();
    expect(read(c, 'adrs/shared.md')).toBe('from a\n');
  });

  it('a file created or edited after the safety export is never removed (T13020)', async () => {
    const { a, b } = await twoMachines();
    write(a, 'adrs/gone.md', 'gone\n');
    write(a, 'adrs/edited.md', 'v1\n');
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    fs.rmSync(cleoFile(a, 'adrs/gone.md'));
    fs.rmSync(cleoFile(a, 'adrs/edited.md'));
    await on(a, () => pushNexusVault(vopts(a)));
    // Between B's safety export and the removal step, B edits one file and writes another.
    importHooks.beforeImport = () => {
      write(b, 'adrs/edited.md', 'edited late\n');
      write(b, 'adrs/late.md', 'late\n');
    };
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(read(b, 'adrs/gone.md')).toBeNull();
    expect(read(b, 'adrs/edited.md')).toBe('edited late\n');
    expect(read(b, 'adrs/late.md')).toBe('late\n');
  });

  it('project-info.json stays per checkout (T13022)', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    const info = JSON.stringify({ projectId: LOCAL_PROJECT, name: 'demo', checkoutNonce: 'b' });
    fs.writeFileSync(cleoFile(b, 'project-info.json'), info);
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
    fs.writeFileSync(
      cleoFile(a, 'project-info.json'),
      JSON.stringify({ projectId: LOCAL_PROJECT, name: 'demo', checkoutNonce: 'a' }),
    );
    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    expect(read(b, 'project-info.json')).toBe(info);
  });

  it('a project restored with --into resolves as a project from that directory, and not from another one (T14901 AC3)', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const { result } = await restoreOntoB(b);
    expect(result.status).toBe('restored');
    expect(path.resolve(result.target)).toBe(path.resolve(b.root));
    const keep = { ...process.env };
    try {
      // A fresh process: no CLEO_DIR / CLEO_ROOT pin, only the working directory decides.
      for (const k of ['CLEO_DIR', 'CLEO_ROOT', 'CLEO_PROJECT_ROOT']) delete process.env[k];
      expect(path.resolve(getProjectRoot(result.target))).toBe(path.resolve(b.root));
      expect(path.resolve(getProjectRoot(path.join(result.target, 'sub')))).toBe(
        path.resolve(b.root),
      );
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-t14901-elsewhere-'));
      try {
        // The failure the "Next: cd" step exists for: any other directory is not the project.
        expect(() => getProjectRoot(elsewhere)).toThrow(/Not inside a CLEO project/);
      } finally {
        fs.rmSync(elsewhere, { recursive: true, force: true });
      }
    } finally {
      for (const k of ['CLEO_DIR', 'CLEO_ROOT', 'CLEO_PROJECT_ROOT']) {
        if (keep[k] === undefined) delete process.env[k];
        else process.env[k] = keep[k];
      }
    }
  });

  it('R5PROBE-1: on a machine without git, an edit to a marked file is a local change (T13038)', async () => {
    const { a, b } = await twoMachines();
    write(a, 'adrs/tracked.md', 'v1\n');
    commit(a, 'adrs/tracked.md');
    await on(a, () => pushNexusVault(vopts(a)));
    // The documented new-machine flow: B restores into a directory with no git.
    await restoreOntoB(b);
    expect(read(b, 'adrs/tracked.md')).toBe('v1\n');
    write(b, 'adrs/tracked.md', 'b edit\n');
    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    expect(vb.verdict).toBe('ahead');
    expect(vb.tables.find((x) => x.table === 'zz_vault_files')?.match).toBe(false);
    const pushed = await on(b, () => pushNexusVault(vopts(b)));
    expect(pushed.status).toBe('pushed');
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');

    // A's checkout leaves the tracked file to git and keeps going.
    expect((await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    expect(read(a, 'adrs/tracked.md')).toBe('v1\n');
    write(b, 'adrs/tracked.md', 'b edit 2\n');
    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    const refused = await failure(on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    expect(refused.message).toContain('adrs/tracked.md');
    expect(read(b, 'adrs/tracked.md')).toBe('b edit 2\n');
  });

  it('R5PROBE-2: checkouts that track different files reach match and keep pulling (T13038)', async () => {
    const { a, b } = await twoMachines();
    write(a, 'notes/y.md', 'y\n');
    write(a, 'notes/z.md', 'z\n');
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    // Both hold both files; A's git tracks y, B's tracks z.
    commit(a, 'notes/y.md');
    commit(b, 'notes/z.md');
    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
    insertTask(b, 'B1');
    await on(b, () => pushNexusVault(vopts(b)));
    expect((await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
    insertTask(a, 'A2');
    await on(a, () => pushNexusVault(vopts(a)));
    expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
    expect(taskCount(b)).toBe(8);
    expect([read(a, 'notes/y.md'), read(a, 'notes/z.md')]).toEqual(['y\n', 'z\n']);
    expect([read(b, 'notes/y.md'), read(b, 'notes/z.md')]).toEqual(['y\n', 'z\n']);
  });

  it('R6PROBE-2: without digests, a machine without git counts its marked files as changed (#1773 R6)', async () => {
    const { a, b } = await twoMachines();
    write(a, 'adrs/tracked.md', 'v1\n');
    commit(a, 'adrs/tracked.md');
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    // An older state: marks, but no per-path digests.
    const doc = JSON.parse(fs.readFileSync(b.state.path, 'utf8')) as {
      accounts: Record<
        string,
        { streams: Record<string, { files?: object; gitTracked?: string[] }> }
      >;
    };
    for (const account of Object.values(doc.accounts)) {
      for (const stream of Object.values(account.streams)) {
        expect(stream.gitTracked).toEqual(['adrs/tracked.md']);
        delete stream.files;
      }
    }
    fs.writeFileSync(b.state.path, JSON.stringify(doc, null, 2));
    write(b, 'adrs/tracked.md', 'b edit\n');
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).not.toBe('match');
    insertTask(a, 'A1');
    await on(a, () => pushNexusVault(vopts(a)));
    const refused = await failure(on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    expect(read(b, 'adrs/tracked.md')).toBe('b edit\n');
  });

  it('a recovered push keeps its per-path digests, so a later edit is still seen (#1773 R6)', async () => {
    const { a, b } = await twoMachines();
    write(a, 'adrs/tracked.md', 'v1\n');
    commit(a, 'adrs/tracked.md');
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    insertTask(b, 'B1');
    // B's push lands, but the crash loses its state write.
    const saveStream = b.state.saveStream.bind(b.state);
    b.state.saveStream = () => {
      throw new Error('crashed before recording the snapshot');
    };
    await expect(on(b, () => pushNexusVault(vopts(b)))).rejects.toThrow(/crashed/);
    b.state.saveStream = saveStream;
    // The next command adopts B's own snapshot, with its digests.
    expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
      'up-to-date',
    );
    const recorded = b.state.stream(API, USER, STREAM, b.root);
    expect(recorded?.lastCheckpointId).toBe(fake.stream(STREAM).checkpoints.at(-1)?.checkpointId);
    expect(Object.keys(recorded?.files ?? {})).toContain('adrs/tracked.md');
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
    write(b, 'adrs/tracked.md', 'b edit\n');
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('ahead');
  });
});

/** The project data key, as every device unwraps it. */
function projectDataKey(): Buffer {
  const wrapped = fake.projectKeys.get(REMOTE_PROJECT)?.[0];
  return unwrapProjectKey(
    fake.escrow?.mk ?? Buffer.alloc(0),
    wrapped?.wrappedProjectKey ?? '',
    REMOTE_PROJECT,
    1,
  );
}

describe('journalStreamRemedy names only commands this build can run (T13851)', () => {
  it('a build without sync.push names no command it cannot run; a build with it says to join', () => {
    // While sync.push is unreleased no released CLEO ships it, so self-update would loop (T13856).
    const unreleased = journalStreamRemedy(false);
    expect(unreleased).not.toContain('cleo self-update');
    expect(unreleased).not.toContain('cleo sync enable push');
    expect(unreleased).toContain('no released CLEO can push to it yet');
    expect(unreleased).toContain('pre-release or allowUnreleased');
    expect(unreleased).toContain('`cleo cloud pull`, `cleo cloud restore` and `cleo cloud verify`');
    const released = journalStreamRemedy(true);
    expect(released).toContain('cleo sync enable push');
    expect(released).not.toContain('cleo self-update');
  });

  it('the E_SYNC_DISABLED fix names cleo sync enable push only where this build ships sync.push (T13856)', () => {
    const unreleased = syncDisabledRemedy(false);
    expect(unreleased).not.toContain('cleo sync enable push');
    expect(unreleased).not.toContain('cleo self-update');
    expect(unreleased).toContain('no released CLEO can push to it yet');
    expect(syncDisabledRemedy(true)).toContain('cleo sync enable push');
  });
});

describe('cloud vault on a stream the change journal writes (segment/v3, checkpoint/v3; T13034)', () => {
  const PIN_HASH = 'c'.repeat(64);
  const insertTask = (m: Machine, id: string) =>
    exec(m, `INSERT INTO tasks_tasks (id, title) VALUES ('${id}', 'new')`);
  const hlc = (replicaId: string, n: number) =>
    `${String(Date.now()).padStart(13, '0')}-${String(n).padStart(6, '0')}-${replicaId}`;
  /** Stream, blob and lease writes since `from` (a refusal before the lease makes none). */
  const streamWrites = (from: number) =>
    fake.writes.slice(from).filter((w) => w.includes('/v1/streams/') || w.includes('/blobs/'));

  /** `m`'s replica as the change journal drives it: its own segments and checkpoints. */
  function journalOf(m: Machine): Journal {
    return new Journal({
      http: new Http({ baseUrl: API, token: m.token, deviceId: m.deviceId, fetch: fake.fetch }),
      streamId: STREAM,
      replicaId: m.replicaId,
      deviceId: m.deviceId,
      signing: m.keys.signing,
      key: projectDataKey(),
      fetch: fake.fetch,
    });
  }

  /** Both devices certified: each trusts the other's signatures. */
  async function certify(...ms: Machine[]): Promise<Map<string, Uint8Array>> {
    for (const m of ms) {
      await on(m, async () => unlockNexusAccountKey(await connectNexusVault(vopts(m))));
    }
    return new Map(ms.map((m) => [m.deviceId, m.keys.signing.publicKey]));
  }

  /**
   * A checkpoint/v3 by `m`'s journal over the head `parent`: the parent's bundle and tables (the
   * journal applied nothing the vault counts), every window transaction listed in `voided` whole,
   * and the replay pin's transitions computed by the server's rise rule.
   */
  async function journalCheckpointV3(
    m: Machine,
    parent: Checkpoint,
    signers: Map<string, Uint8Array>,
    voided: Array<{
      ref: { replicaId: string; replicaSeq: number; txn: number };
      deltas: TableDeltas;
    }>,
  ): Promise<Checkpoint> {
    const j = journalOf(m);
    const page = await j.pull(cursorFromCheckpoint(parent), signers, 200);
    const window = fake.stream(STREAM).segments.filter((x) => x.seq > parent.coversSeq);
    const transitions = schemaRises(
      parent.manifest.schemaVersion,
      window.map((x) => ({ seq: x.seq, schemaVersion: x.schemaVersion })),
    ).map((t) => ({ ...t, journal: PIN_HASH }));
    const { bundle } = await j.restoreCheckpoint(parent.checkpointId, signers);
    return j.pushCheckpoint({
      bundle,
      manifest: {
        schemaVersion: Math.max(
          parent.manifest.schemaVersion,
          ...transitions.map((t) => t.schemaVersion),
        ),
        tables: parent.manifest.tables,
        pending: [],
        voided,
        revived: [],
        pruned: {},
        replayPin: { journal: PIN_HASH, triggerSetHash: PIN_HASH, transitions },
      },
      cursor: page.cursor,
      parentCheckpointId: parent.checkpointId,
    });
  }

  it('mixed v2-then-v3 lineage: a segment/v3 window folds into a v2 snapshot; a checkpoint/v3 head pulls, verifies and refuses a push', async () => {
    const { a, b } = await twoMachines();
    const s = fake.stream(STREAM);
    await on(a, () => pushNexusVault(vopts(a)));
    // The vault stamps the shared sync schema on what it writes, not its manifest format.
    expect(s.checkpoints[0]?.manifest.schemaVersion).toBe(SYNC_SCHEMA_VERSION);
    const signers = await certify(a, b);

    // B's journal appends a segment/v3: two transactions, per-transaction deltas.
    await journalOf(b).push(0, Buffer.from('{"txns":2}'), {
      opCount: 2,
      hlcMin: hlc(REPLICA_B, 0),
      hlcMax: hlc(REPLICA_B, 1),
      deltas: { tasks_tasks: { created: 2, deleted: 0 } },
      txnDeltas: [
        { txn: 0, deltas: { tasks_tasks: { created: 1, deleted: 0 } } },
        { txn: 1, deltas: { tasks_tasks: { created: 1, deleted: 0 } } },
      ],
      schemaVersion: SYNC_SCHEMA_VERSION,
    });
    expect(s.segments[0]?.txnDeltas).toHaveLength(2);
    expect(segmentSigningVersion(s.segments[0] ?? {})).toBe(3);

    // A holds the same two rows: its replay verifies the v3 segment and needs no delta of its own.
    insertTask(a, 'J1');
    insertTask(a, 'J2');
    const folded = await on(a, () => pushNexusVault(vopts(a)));
    expect(folded.status).toBe('pushed');
    expect(folded.deltaSegmentSeq).toBeNull();
    const v2Head = s.checkpoints.at(-1);
    if (!v2Head) throw new Error('fixture');
    expect(manifestVersion(v2Head.manifest)).toBe(2);
    expect(v2Head.coversSeq).toBe(1);
    expect(v2Head.replicas[REPLICA_B]).toEqual({ deviceId: DEVICE_B, lastReplicaSeq: 0 });
    expect(v2Head.manifest.tables['tasks_tasks']?.rows).toBe(7);

    // A pushes a new row; while it uploads, B's journal checkpoints v3 over the head. Its window holds
    // A's cleo-vault-delta/v1 segment, accounted as one transaction (txn 0) and voided whole.
    insertTask(a, 'A1');
    let v3Head: Checkpoint | null = null;
    fake.beforeCheckpoint = {
      deviceId: DEVICE_A,
      run: async () => {
        const delta = s.segments.at(-1);
        if (!delta || delta.replicaId !== REPLICA_A) throw new Error('fixture: no vault delta');
        expect(delta.schemaVersion).toBe(SYNC_SCHEMA_VERSION);
        expect(delta.txnDeltas).toBeNull();
        v3Head = await journalCheckpointV3(b, v2Head, signers, [
          {
            ref: { replicaId: REPLICA_A, replicaSeq: delta.replicaSeq, txn: 0 },
            deltas: delta.deltas,
          },
        ]);
      },
    };
    const raced = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(raced.code).toBe('E_NEXUS_VAULT_BEHIND');
    const head = v3Head as Checkpoint | null;
    if (!head) throw new Error('fixture: no v3 checkpoint');
    expect(s.headCheckpointId).toBe(head.checkpointId);
    expect(manifestVersion(head.manifest)).toBe(3);
    expect(s.voided.map((v) => v.ref)).toEqual([{ replicaId: REPLICA_A, replicaSeq: 0, txn: 0 }]);

    // A push onto the v3 head writes nothing: no lease, no upload, and no delta segment left
    // orphaned in the journal (A still holds a row the head does not). Not synced to it, A is told
    // to pull first, never to fork with --force; with --force the change itself is refused.
    const writes = fake.writes.length;
    const segments = s.segments.length;
    const behind = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(behind.code).toBe('E_NEXUS_VAULT_BEHIND');
    expect(behind.fix).toContain('cleo cloud pull');
    expect(behind.fix).toContain('change journal (`sync.push`)');
    expect(behind.fix).not.toContain('--force');
    // This build ships `sync.push` (T13549), so the remedy names the enable step it can run and
    // never a self-update that would loop (T13851, T13856).
    expect(UNRELEASED_FLAGS.has('sync.push')).toBe(false);
    expect(behind.fix).not.toContain('cleo self-update');
    expect(behind.fix).toContain('cleo sync enable push');
    expect(behind.fix).not.toContain('no released CLEO can push to it yet');
    const refused = await failure(on(a, () => pushNexusVault(vopts(a, { force: true }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_STREAM_UPGRADED');
    expect(refused.message).toContain('checkpoint/v3');
    expect(refused.fix).toContain('nothing was written');
    expect(refused.fix).toContain('change journal (`sync.push`)');
    expect(refused.fix).toContain('T12999');
    expect(refused.fix).toContain('cleo cloud pull');
    expect(streamWrites(writes)).toEqual([]);
    expect(s.segments).toHaveLength(segments);
    expect(s.headCheckpointId).toBe(head.checkpointId);
    expect(fake.leases.size).toBe(0);

    // Verify trusts the v3 head (its checkpoint/v3 signature verifies) and compares with it; its
    // remedy never points at a push the server would refuse.
    const verify = await on(a, () => verifyNexusVault(vopts(a)));
    expect(verify.head?.checkpointId).toBe(head.checkpointId);
    expect(verify.warnings.some((w) => w.code === 'W_NEXUS_VAULT_UNTRUSTED_SNAPSHOT')).toBe(false);
    expect(verify.verdict).toBe('diverged');
    expect(verify.remedy).toContain('change journal (`sync.push`)');
    expect(verify.remedy).toContain('cleo cloud pull --force');
    expect(verify.remedy).not.toContain('cleo cloud push');
    // A plain pull keeps the local change and says how it travels on this stream.
    const kept = await failure(on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' }))));
    expect(kept.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
    expect(kept.fix).toContain('change journal (`sync.push`)');
    expect(kept.fix).not.toContain('cleo cloud push');

    // Pull restores the v3 head (signature, bundle and manifest verified); the stores then match.
    const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', force: true })));
    expect(pulled.status).toBe('restored');
    expect(pulled.verified).toBe(true);
    expect(pulled.snapshot?.checkpointId).toBe(head.checkpointId);
    expect(taskCount(a)).toBe(7);
    expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');

    // An unchanged store reports up-to-date on the v3 head, and writes nothing.
    const quiet = fake.writes.length;
    const upToDate = await on(a, () => pushNexusVault(vopts(a)));
    expect(upToDate.status).toBe('up-to-date');
    expect(upToDate.snapshot?.checkpointId).toBe(head.checkpointId);
    expect(streamWrites(quiet)).toEqual([]);

    // A local change: status and verify say it travels through the change journal; a push is refused.
    insertTask(a, 'A2');
    const status = await on(a, () => nexusVaultStatus(vopts(a)));
    expect(status.pendingChanges.map((d) => d.table)).toContain('tasks_tasks');
    expect(
      status.warnings.find((w) => w.code === 'W_NEXUS_VAULT_JOURNAL_STREAM')?.message,
    ).toContain('change journal (`sync.push`)');
    const ahead = await on(a, () => verifyNexusVault(vopts(a)));
    expect(ahead.verdict).toBe('ahead');
    expect(ahead.remedy).toContain('change journal (`sync.push`)');
    expect(ahead.remedy).not.toContain('cleo cloud push');
    const changed = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(changed.code).toBe('E_NEXUS_VAULT_STREAM_UPGRADED');
    expect(changed.fix).toContain('nothing was written');
    expect(streamWrites(quiet)).toEqual([]);

    // A new machine restores the v3 head too.
    const { result } = await restoreOntoB(b);
    expect(result.status).toBe('restored');
    expect(result.verified).toBe(true);
    expect(result.snapshot?.checkpointId).toBe(head.checkpointId);
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
  });

  it("the server's E_STREAM_VERSION maps to E_NEXUS_VAULT_STREAM_UPGRADED, with nothing left behind", async () => {
    const { a } = await twoMachines();
    const s = fake.stream(STREAM);
    await on(a, () => pushNexusVault(vopts(a)));
    // Same counts, new content: the push needs no delta segment, only a checkpoint.
    exec(a, "UPDATE tasks_tasks SET title = 'renamed' WHERE id = 'T0'");
    fake.refuseCheckpoint = ['E_STREAM_VERSION'];
    const refused = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(refused.code).toBe('E_NEXUS_VAULT_STREAM_UPGRADED');
    expect(refused.message).toContain('checkpoint/v3');
    expect(refused.fix).toContain('cleo cloud pull');
    expect(refused.fix).toContain('change journal (`sync.push`)');
    expect(s.segments).toHaveLength(0);
    expect(s.checkpoints).toHaveLength(1);
    expect(fake.leases.size).toBe(0);
  });

  /** A's genesis, then B's journal appends a segment of the next sync schema; A then needs a delta. */
  async function newerSchemaSegment(): Promise<{ a: Machine; b: Machine; s: FakeStream }> {
    const { a, b } = await twoMachines();
    const s = fake.stream(STREAM);
    await on(a, () => pushNexusVault(vopts(a)));
    await certify(a, b);
    await journalOf(b).push(0, Buffer.from('{}'), {
      opCount: 1,
      hlcMin: hlc(REPLICA_B, 0),
      hlcMax: hlc(REPLICA_B, 0),
      deltas: { tasks_tasks: { created: 1, deleted: 0 } },
      schemaVersion: SYNC_SCHEMA_VERSION + 1,
    });
    // Two new rows here against one declared: this push would need a delta segment.
    insertTask(a, 'A1');
    insertTask(a, 'A2');
    return { a, b, s };
  }

  it('a stream holding a newer sync schema refuses the push before the export and the lease, even with --force', async () => {
    const { a, s } = await newerSchemaSegment();
    // Another device's live lease, which a forced push would take.
    fake.leases.set(`${STREAM}|writer`, {
      streamId: STREAM,
      role: 'writer',
      leaseId: uuidv7(),
      replicaId: REPLICA_B,
      expiresAt: new Date(Date.now() + 600_000),
      forkedFromReplicaId: null,
      deviceId: DEVICE_B,
      acquiredAt: NOW,
    });
    const held = fake.leases.get(`${STREAM}|writer`);
    const writes = fake.writes.length;
    for (const force of [false, true]) {
      const refused = await failure(on(a, () => pushNexusVault(vopts(a, { force }))));
      expect(refused.code).toBe('E_NEXUS_VAULT_STREAM_UPGRADED');
      expect(refused.message).toContain(`sync schema ${SYNC_SCHEMA_VERSION + 1}`);
      expect(refused.fix).toContain('upgrade CLEO');
    }
    // The server's stream head reported it (maxSchemaVersion): no lease taken, nothing written.
    expect(streamWrites(writes)).toEqual([]);
    expect(fake.writes.slice(writes).filter((w) => w.includes('/leases'))).toEqual([]);
    expect(fake.leases.get(`${STREAM}|writer`)).toEqual(held);
    expect(fake.activity.some((e) => e.action === 'lease.force_take')).toBe(false);
    expect(s.segments.map((x) => x.replicaId)).toEqual([REPLICA_B]);
    expect(s.checkpoints).toHaveLength(1);
  });

  it('against a server that does not report maxSchemaVersion, the replayed window refuses before the delta segment', async () => {
    const { a, s } = await newerSchemaSegment();
    fake.reportMaxSchemaVersion = false;
    const refused = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(refused.code).toBe('E_NEXUS_VAULT_STREAM_UPGRADED');
    expect(refused.message).toContain(`sync schema ${SYNC_SCHEMA_VERSION + 1}`);
    expect(s.segments.map((x) => x.replicaId)).toEqual([REPLICA_B]);
    expect(s.checkpoints).toHaveLength(1);
    // The lease this push took is handed back.
    expect(fake.leases.size).toBe(0);
  });

  it('a snapshot records its manifest format; one hashed under a newer format is refused clearly, not as a mismatch', async () => {
    const { a, b } = await twoMachines();
    const s = fake.stream(STREAM);
    await on(a, () => pushNexusVault(vopts(a)));
    const genesis = s.checkpoints[0];
    if (!genesis) throw new Error('fixture');
    const hashKey = deriveKey(projectDataKey(), 'vault-manifest');
    // The record: 0 rows (no count moves), a keyed hash naming this CLEO's format; never compared.
    expect(genesis.manifest.tables[VAULT_FORMAT_KEY]).toEqual(vaultFormatEntry(hashKey));
    expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');

    // The same data, recorded as hashed under the next format (as a newer CLEO would push it).
    const signers = await certify(a, b);
    const j = journalOf(a);
    const { bundle } = await j.restoreCheckpoint(genesis.checkpointId, signers);
    const newer = await j.pushCheckpoint({
      bundle,
      manifest: {
        schemaVersion: SYNC_SCHEMA_VERSION,
        tables: {
          ...genesis.manifest.tables,
          [VAULT_FORMAT_KEY]: vaultFormatEntry(hashKey, VAULT_MANIFEST_FORMAT_VERSION + 1),
        },
      },
      cursor: cursorFromCheckpoint(genesis),
      parentCheckpointId: genesis.checkpointId,
    });
    expect(s.headCheckpointId).toBe(newer.checkpointId);

    // A restore says why it cannot verify the snapshot, and places nothing.
    const refused = await failure(restoreOntoB(b));
    expect(refused.code).toBe('E_NEXUS_VAULT_VERIFY_FAILED');
    expect(refused.message).toContain('vault manifest format this CLEO does not recognise');
    expect(refused.message).toContain(`this CLEO hashes format ${VAULT_MANIFEST_FORMAT_VERSION}`);
    expect(refused.message).not.toContain('does not match its manifest');
    expect(refused.fix).toContain('upgrade CLEO');
    expect(fs.existsSync(path.join(b.root, '.cleo', 'cleo.db'))).toBe(false);

    // Verify warns that its comparison means nothing, and says to upgrade.
    const verify = await on(a, () => verifyNexusVault(vopts(a)));
    expect(verify.warnings.some((w) => w.code === 'W_NEXUS_VAULT_FORMAT')).toBe(true);
    expect(verify.remedy).toContain('upgrade CLEO');

    // A push, even forced, is refused before the export and the lease.
    const writes = fake.writes.length;
    const pushed = await failure(on(a, () => pushNexusVault(vopts(a, { force: true }))));
    expect(pushed.code).toBe('E_NEXUS_VAULT_STREAM_UPGRADED');
    expect(pushed.message).toContain('vault manifest format this CLEO does not recognise');
    expect(streamWrites(writes)).toEqual([]);
  });

  it('a head whose format record a pre-record build carried forward as an emptied table restores and pushes (#1785 LOW-3)', async () => {
    const { a, b } = await twoMachines();
    const s = fake.stream(STREAM);
    await on(a, () => pushNexusVault(vopts(a)));
    const genesis = s.checkpoints[0];
    if (!genesis) throw new Error('fixture');
    const hashKey = deriveKey(projectDataKey(), 'vault-manifest');
    // A build from before the record pushes next: it carries every parent table forward as an
    // emptied one, the format record included (it skipped only the fork label).
    const signers = await certify(a, b);
    const j = journalOf(b);
    const { bundle } = await j.restoreCheckpoint(genesis.checkpointId, signers);
    const carried = await j.pushCheckpoint({
      bundle,
      manifest: {
        schemaVersion: SYNC_SCHEMA_VERSION,
        tables: {
          ...genesis.manifest.tables,
          [VAULT_FORMAT_KEY]: { rows: 0, hash: emptyVaultTableHash(hashKey, VAULT_FORMAT_KEY) },
        },
      },
      cursor: cursorFromCheckpoint(genesis),
      parentCheckpointId: genesis.checkpointId,
    });
    expect(s.headCheckpointId).toBe(carried.checkpointId);

    // It reads as format 2: a new machine restores and verifies it.
    const { result } = await restoreOntoB(b);
    expect(result.status).toBe('restored');
    expect(result.verified).toBe(true);
    const vb = await on(b, () => verifyNexusVault(vopts(b)));
    expect(vb.verdict).toBe('match');
    expect(vb.warnings.some((w) => w.code === 'W_NEXUS_VAULT_FORMAT')).toBe(false);

    // A pulls it and pushes a change over it; the new head records the format again.
    const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    insertTask(a, 'A1');
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    expect(pushed.parentCheckpointId).toBe(carried.checkpointId);
    expect(s.checkpoints.at(-1)?.manifest.tables[VAULT_FORMAT_KEY]).toEqual(
      vaultFormatEntry(hashKey),
    );
  });

  it('the fake holds the server v3 rules: a v2 checkpoint after a v3 one is E_STREAM_VERSION', async () => {
    const { a, b } = await twoMachines();
    const s = fake.stream(STREAM);
    await on(a, () => pushNexusVault(vopts(a)));
    const signers = await certify(a, b);
    const genesis = s.checkpoints[0];
    if (!genesis) throw new Error('fixture');
    const v3 = await journalCheckpointV3(b, genesis, signers, []);
    // A v2 checkpoint over it, signed correctly, as an older vault (without the pre-check) would send.
    const j = journalOf(b);
    const { bundle } = await j.restoreCheckpoint(v3.checkpointId, signers);
    const err = await j
      .pushCheckpoint({
        bundle,
        manifest: { schemaVersion: SYNC_SCHEMA_VERSION, tables: v3.manifest.tables },
        cursor: cursorFromCheckpoint(v3),
        parentCheckpointId: v3.checkpointId,
      })
      .then(
        () => null,
        (e: Error & { code?: string; details?: Record<string, unknown> }) => e,
      );
    expect(err?.code).toBe('E_STREAM_VERSION');
    expect(err?.details?.['verdict']).toMatchObject({ reason: 'stream-v3' });
    expect(s.headCheckpointId).toBe(v3.checkpointId);
  });
});

describe('cleo cloud verify --deep (T13291)', () => {
  /** A's own replica, as the change journal drives it. */
  function journalOfA(a: Machine): Journal {
    const wrapped = fake.projectKeys.get(REMOTE_PROJECT)?.[0];
    return new Journal({
      http: new Http({ baseUrl: API, token: a.token, deviceId: a.deviceId, fetch: fake.fetch }),
      streamId: STREAM,
      replicaId: REPLICA_A,
      deviceId: DEVICE_A,
      signing: a.keys.signing,
      key: unwrapProjectKey(
        fake.escrow?.mk ?? Buffer.alloc(0),
        wrapped?.wrappedProjectKey ?? '',
        REMOTE_PROJECT,
        1,
      ),
      fetch: fake.fetch,
    });
  }

  /** One segment after the head snapshot, from A's replica. */
  async function tailSegment(a: Machine): Promise<void> {
    const hlc = `${String(Date.now()).padStart(13, '0')}-000000-${REPLICA_A}`;
    const last = fake
      .stream(STREAM)
      .segments.filter((x) => x.replicaId === REPLICA_A)
      .at(-1);
    await journalOfA(a).push(last ? last.replicaSeq + 1 : 0, Buffer.from('{"tail":true}'), {
      opCount: 1,
      hlcMin: hlc,
      hlcMax: hlc,
      deltas: { tasks_tasks: { created: 1, deleted: 0 } },
      schemaVersion: SYNC_SCHEMA_VERSION,
    });
  }

  /** Flip one byte of the stored bundle of `cp`. */
  function tamperBundle(cp: Checkpoint | undefined): void {
    const blob = fake.blobs.get(cp?.blobSha256 ?? '');
    if (!blob?.bytes) throw new Error('fixture: no bundle bytes');
    const bytes = Buffer.from(blob.bytes);
    bytes[bytes.length >> 1] = (bytes[bytes.length >> 1] ?? 0) ^ 0xff;
    blob.bytes = bytes;
  }

  it('downloads the head bundle again and re-hashes the segments after it; a plain verify has no deep part', async () => {
    const { a } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    // A second push writes a delta segment its snapshot covers: only the tail after it is re-hashed.
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('A1', 'from a')");
    expect((await on(a, () => pushNexusVault(vopts(a)))).deltaSegmentSeq).toBe(1);
    await tailSegment(a);
    const head = fake.stream(STREAM).checkpoints.at(-1);
    expect(head?.coversSeq).toBe(1);
    expect(fake.stream(STREAM).segments).toHaveLength(2);

    const plain = await on(a, () => verifyNexusVault(vopts(a)));
    expect(plain.verdict).toBe('match');
    expect(plain.deep).toBeUndefined();

    const deep = await on(a, () => verifyNexusVault(vopts(a, { deep: true })));
    expect(deep.verdict).toBe('match');
    expect(deep.remedy).toBeNull();
    expect(deep.deep?.snapshots).toEqual([
      {
        checkpointId: head?.checkpointId,
        deviceId: DEVICE_A,
        sizeBytes: head?.sizeBytes,
        ok: true,
        problem: null,
      },
    ]);
    expect(deep.deep?.segments).toEqual({
      from: head?.coversSeq,
      checked: 1,
      ok: true,
      problem: null,
    });
  });

  it('a head bundle whose bytes changed is untrusted; a plain verify cannot see it', async () => {
    const { a } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const head = fake.stream(STREAM).checkpoints.at(-1);
    tamperBundle(head);

    expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
    const deep = await on(a, () => verifyNexusVault(vopts(a, { deep: true })));
    expect(deep.verdict).toBe('untrusted');
    expect(deep.deep?.snapshots[0]).toMatchObject({
      checkpointId: head?.checkpointId,
      ok: false,
      problem: 'checkpoint bundle does not match its hash',
    });
    expect(deep.remedy).toContain(
      'failed the deep check (checkpoint bundle does not match its hash)',
    );
    expect(deep.remedy).toContain('do not pull it');
  });

  it('a segment after the head whose bytes changed is untrusted', async () => {
    const { a } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await tailSegment(a);
    const seg = fake.stream(STREAM).segments.at(-1);
    if (!seg?.ciphertext) throw new Error('fixture: inline segment expected');
    const bytes = Buffer.from(seg.ciphertext, 'base64');
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    seg.ciphertext = bytes.toString('base64');

    const deep = await on(a, () => verifyNexusVault(vopts(a, { deep: true })));
    expect(deep.verdict).toBe('untrusted');
    expect(deep.deep?.snapshots.every((x) => x.ok)).toBe(true);
    expect(deep.deep?.segments).toMatchObject({
      checked: 0,
      ok: false,
      problem: `segment ${seg.seq} ciphertext does not match its hash`,
    });
    expect(deep.remedy).toContain('failed the deep check');
  });

  it("another device's older snapshot failing is a warning; the verdict stands", async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const older = fake.stream(STREAM).checkpoints.at(-1);
    await restoreOntoB(b);
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    expect((await on(b, () => pushNexusVault(vopts(b)))).status).toBe('pushed');
    const head = fake.stream(STREAM).checkpoints.at(-1);
    expect(head?.blobSha256).not.toBe(older?.blobSha256);
    tamperBundle(older);

    const deep = await on(b, () => verifyNexusVault(vopts(b, { deep: true })));
    expect(deep.verdict).toBe('match');
    expect(deep.deep?.snapshots.map((x) => [x.checkpointId, x.ok])).toEqual([
      [head?.checkpointId, true],
      [older?.checkpointId, false],
    ]);
    const warning = deep.warnings.find((w) => w.code === 'W_NEXUS_VAULT_BLOB_INTEGRITY');
    expect(warning?.message).toContain(`snapshot ${older?.checkpointId} by a-laptop failed`);
    expect(deep.remedy).toBeNull();
  });

  it('a listed snapshot whose bundle answers 404 is blob missing: untrusted for the head (#1947 LOW-1)', async () => {
    const { a } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const head = fake.stream(STREAM).checkpoints.at(-1);
    const blob = fake.blobs.get(head?.blobSha256 ?? '');
    if (!blob) throw new Error('fixture');
    blob.bytes = null;

    const deep = await on(a, () => verifyNexusVault(vopts(a, { deep: true })));
    expect(deep.verdict).toBe('untrusted');
    expect(deep.deep?.snapshots[0]).toMatchObject({
      checkpointId: head?.checkpointId,
      ok: false,
      problem: 'blob missing',
    });
    expect(deep.remedy).toContain('failed the deep check (blob missing)');
  });

  it("another device's older snapshot with a missing bundle is a warning; the verdict stands", async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const older = fake.stream(STREAM).checkpoints.at(-1);
    await restoreOntoB(b);
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    expect((await on(b, () => pushNexusVault(vopts(b)))).status).toBe('pushed');
    const blob = fake.blobs.get(older?.blobSha256 ?? '');
    if (!blob) throw new Error('fixture');
    blob.bytes = null;

    const deep = await on(b, () => verifyNexusVault(vopts(b, { deep: true })));
    expect(deep.verdict).toBe('match');
    const warning = deep.warnings.find((w) => w.code === 'W_NEXUS_VAULT_BLOB_INTEGRITY');
    expect(warning?.message).toContain(
      `snapshot ${older?.checkpointId} by a-laptop failed the deep check: blob missing`,
    );
  });

  it('a 5xx from the blob store is an error, not a verdict', async () => {
    const { a } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const fetch: FetchLike = async (input, init) =>
      String(input).startsWith(BLOB_HOST)
        ? new Response('unavailable', { status: 503 })
        : fake.fetch(input, init);

    const err = await failure(on(a, () => verifyNexusVault(vopts(a, { deep: true, fetch }))));
    expect(err.message).toContain('HTTP 503');
  });
});

describe('guided first run against the fake server (T13102)', () => {
  /** A: `cleo login nexus --yes` inside its unlinked project; B: an empty folder outside any project. */
  async function firstRunOnA() {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 5);
    const result = await on(a, () =>
      runNexusFirstRun({
        ...vopts(a),
        consent: 'yes',
        deviceId: DEVICE_A,
        link: linkStep(a),
      }),
    );
    return { a, b, result };
  }

  /** The server's label and an opaque encryptedName (its format is not specified yet: T098). */
  function nameOnServer(label: string): void {
    fake.projectNames.set(REMOTE_PROJECT, { label, encryptedName: 'c2VhbGVkLW5hbWU=' });
  }

  it('--yes links, then takes the first encrypted backup with the real push', async () => {
    const { result } = await firstRunOnA();
    expect(result.state).toBe('backed-up');
    expect(result.backup?.status).toBe('pushed');
    const head = fake.streams.get(STREAM)?.headCheckpointId ?? null;
    expect(head).not.toBeNull();
    expect(result.backup?.snapshot?.checkpointId).toBe(head);
    // The push minted the account and project keys (the fallback path until onboarding A/B land).
    expect(fake.escrow).not.toBeNull();
    expect(fake.projectKeys.get(REMOTE_PROJECT)).toHaveLength(1);
  });

  const HOLD_LINE = `Sync of this project is on hold in Cleo Nexus since ${NOW.slice(0, 10)}: first upload review.`;
  const NO_ANSWER_LINE =
    'Sync is off for this project: Cleo Nexus has not confirmed that it is released. Changes stay on this computer.';
  /** What Cleo Nexus says about a hold, and the line of a sign-in that sends no backup (or none). */
  const HOLD_ANSWERS: Array<[string, () => void, string | null]> = [
    [
      'held',
      () => {
        fake.syncHold = { held: true, reason: 'first-upload', since: NOW };
      },
      HOLD_LINE,
    ],
    ['not reachable', () => fake.stopStatus(), NO_ANSWER_LINE],
    ['not visible', () => fake.hideProject(REMOTE_PROJECT), NO_ANSWER_LINE],
    [
      'unreadable',
      () => {
        fake.syncHold = 'on';
      },
      NO_ANSWER_LINE,
    ],
    ['answered without the field', () => {}, null],
    [
      'answered by a server without the status route',
      () => {
        fake.statusRoute = false;
      },
      null,
    ],
    [
      'never held',
      () => {
        fake.syncHold = null;
      },
      null,
    ],
  ];
  it.each(
    HOLD_ANSWERS.flatMap(([label, arrange, line]) =>
      (['yes', 'unattended'] as const).map((consent) => ({ label, consent, arrange, line })),
    ),
  )('a first sign-in with the hold $label and consent $consent asks before the first backup (T16381)', async ({
    consent,
    arrange,
    line,
  }) => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 5);
    const result = await on(a, () =>
      runNexusFirstRun({
        ...vopts(a),
        consent,
        deviceId: DEVICE_A,
        cloudBackup: async () => false,
        link: async () => {
          arrange();
          return linkStep(a)();
        },
        enableSync: async () => ({}),
      }),
    );
    const uploads = fake.writes.filter((w) => /segments|checkpoints|blobs/.test(w));
    if (line === null) {
      expect(result.state).toBe('backed-up');
      expect(uploads.length).toBeGreaterThan(0);
      return;
    }
    expect(result.state).toBe('on-hold');
    expect(result.link?.remoteProjectId).toBe(REMOTE_PROJECT);
    expect(result.warnings.map((w) => w.message)).toEqual([line]);
    expect(uploads).toEqual([]);
  });

  it('on a machine with no linked project, login lists the project by name with the restore command, writing nothing', async () => {
    const { b } = await firstRunOnA();
    nameOnServer('Demo Board');
    const emptyDir = path.join(base, 'b', 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const writesBefore = fake.writes.length;
    const result = await on(b, () =>
      runNexusFirstRun({
        ...vopts(b, { projectRoot: emptyDir }),
        consent: 'never',
        deviceId: DEVICE_B,
      }),
    );
    expect(result.state).toBe('projects');
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({
      projectId: REMOTE_PROJECT,
      // The encryptedName is not opened: no reader for its format exists yet.
      name: 'Demo Board',
      nameSource: 'label',
      hasBackup: true,
      onThisDevice: false,
      // The fake API is not the default origin, so the commands name it. The machine-read
      // command is by id; the by-name one is for a person.
      restoreCommand: `cleo cloud restore ${REMOTE_PROJECT} --api-url ${API}`,
      restoreByNameCommand: `cleo cloud restore 'Demo Board' --api-url ${API}`,
    });
    expect(result.nextCommand).toBe(`cleo cloud restore ${REMOTE_PROJECT} --api-url ${API}`);
    // Listing is a read: no mint, escrow, certify or key write.
    expect(fake.writes.slice(writesBefore)).toEqual([]);
    // A, which holds the project, is told it is already there.
    const onA = await listNexusNamedProjects(vopts(b, { deviceId: DEVICE_A }));
    expect(onA.projects[0]?.onThisDevice).toBe(true);
    expect(onA.projects[0]?.restoreCommand).toBeNull();
  });

  it('cleo cloud restore <name> resolves the name and restores the project onto the new machine', async () => {
    const { b } = await firstRunOnA();
    nameOnServer('Demo Board');
    const ref = await on(b, () => resolveNexusProjectRef('demo board', vopts(b)));
    expect(ref).toEqual({ projectId: REMOTE_PROJECT, name: 'Demo Board', matchedBy: 'name' });
    const restored = await on(b, () =>
      restoreNexusVault(
        vopts(b, {
          mode: 'restore',
          projectId: ref.projectId,
          into: b.root,
          relink: async () => {
            link(b);
            return [];
          },
        }),
      ),
    );
    expect(restored.status).toBe('restored');
    expect(taskCount(b)).toBe(5);
    // The id resolves without listing.
    expect((await on(b, () => resolveNexusProjectRef(REMOTE_PROJECT, vopts(b)))).matchedBy).toBe(
      'id',
    );
  });

  it('a non-interactive run inside the unlinked project pushes nothing and prints the next command', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    seedProject(a, 2);
    const result = await on(a, () =>
      runNexusFirstRun({ ...vopts(a), consent: 'never', deviceId: DEVICE_A }),
    );
    expect(result.state).toBe('offered');
    expect(result.nextCommand).toBe(
      `cleo project link --api-url ${API} && cleo cloud push --api-url ${API}`,
    );
    expect(fake.writes).toEqual([]);
    expect(fs.existsSync(path.join(a.root, '.cleo', 'nexus-link.json'))).toBe(false);
  });
  /** This project's link with the server id equal to the tracked local id, as in production. */
  function linkSameId(m: Machine): void {
    fs.mkdirSync(path.join(m.root, '.cleo'), { recursive: true });
    fs.writeFileSync(
      path.join(m.root, '.cleo', 'nexus-link.json'),
      JSON.stringify({
        version: 1,
        links: {
          [API]: {
            apiUrl: API,
            localProjectId: LOCAL_PROJECT,
            remoteProjectId: LOCAL_PROJECT,
            organizationId: ORG,
            label: 'demo',
            streamId: `project:${LOCAL_PROJECT}`,
            linkedAt: NOW,
            replicaId: m.replicaId,
            nexusDeviceId: m.deviceId,
            attachedAt: NOW,
          },
        },
      }),
    );
  }

  /** A pushed the project (server id = local id); B holds a fresh git clone: the tracked id, no store. */
  async function backedUpAndCloned() {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.addProject(LOCAL_PROJECT, { [REPLICA_A]: DEVICE_A, [REPLICA_B]: DEVICE_B });
    seedProject(a, 5);
    linkSameId(a);
    await on(a, () => pushNexusVault(vopts(a)));
    fs.mkdirSync(path.join(b.root, '.cleo'), { recursive: true });
    fs.writeFileSync(path.join(b.root, '.cleo', 'project-id'), `${LOCAL_PROJECT}\n`);
    return { a, b };
  }

  function sameIdLinkResult(m: Machine) {
    return async () => {
      linkSameId(m);
      return {
        link: {
          apiUrl: API,
          localProjectId: LOCAL_PROJECT,
          remoteProjectId: LOCAL_PROJECT,
          organizationId: ORG,
          label: 'demo',
          streamId: `project:${LOCAL_PROJECT}`,
          linkedAt: NOW,
        },
        alreadyLinked: true,
        linkPath: path.join(m.root, '.cleo', 'nexus-link.json'),
        replica: {
          replicaId: m.replicaId,
          deviceId: m.deviceId,
          reboundFrom: null,
          presenceAt: NOW,
        },
        attachError: null,
        warnings: [],
      };
    };
  }

  it('the unsynced-backup check: true for a fresh clone, false for the copy that pushed it', async () => {
    const { a, b } = await backedUpAndCloned();
    const query = (m: Machine) => ({
      ...vopts(m),
      apiUrl: API,
      projectRoot: m.root,
      projectId: LOCAL_PROJECT,
    });
    expect(await on(b, () => hasUnsyncedNexusBackup(query(b)))).toBe(true);
    expect(await on(a, () => hasUnsyncedNexusBackup(query(a)))).toBe(false);
    // A project the server does not have, or with no snapshot, needs a backup, not a restore.
    expect(
      await on(b, () => hasUnsyncedNexusBackup({ ...query(b), projectId: OTHER_PROJECT })),
    ).toBe(false);
    // No answer is not "no backup" (T16373).
    const down: FetchLike = async () => new Response('', { status: 503 });
    await failure(on(b, () => hasUnsyncedNexusBackup({ ...query(b), fetch: down })));
  });

  it('a fresh clone on a new machine: --yes restores the backup there and links it, pushing nothing', async () => {
    const { b } = await backedUpAndCloned();
    const writesBefore = fake.writes.length;
    const result = await on(b, () =>
      runNexusFirstRun({
        ...vopts(b),
        consent: 'yes',
        deviceId: DEVICE_B,
        link: sameIdLinkResult(b),
        // The restore alone; login's sync step (T13549) is covered in nexus-first-run.test.
        readAutoSync: async () => false,
      }),
    );
    expect(result.state).toBe('restored');
    expect(result.offer).toBe('restore');
    expect(result.restore?.status).toBe('restored');
    expect(result.link?.remoteProjectId).toBe(LOCAL_PROJECT);
    expect(taskCount(b)).toBe(5);
    // Restoring reads the snapshot; it never pushes a segment or checkpoint.
    expect(
      fake.writes.slice(writesBefore).filter((w) => /segments|checkpoints|blobs/.test(w)),
    ).toEqual([]);
  });

  it('a fresh clone, non-interactive: restores nothing and names the restore command', async () => {
    const { b } = await backedUpAndCloned();
    const result = await on(b, () =>
      runNexusFirstRun({ ...vopts(b), consent: 'never', deviceId: DEVICE_B }),
    );
    expect(result.state).toBe('offered');
    expect(result.offer).toBe('restore');
    expect(result.nextCommand).toContain(`cleo cloud restore ${LOCAL_PROJECT} --into `);
    expect(result.nextCommand).toContain(`--api-url ${API}`);
    expect(fs.existsSync(path.join(b.root, '.cleo', 'cleo.db'))).toBe(false);
  });
});

describe("cloud vault restore keeps the store's migration journal (T13104)", () => {
  /** A project store built by the real migrations. */
  async function seedMigratedProject(m: Machine): Promise<void> {
    const cleo = path.join(m.root, '.cleo');
    fs.mkdirSync(cleo, { recursive: true });
    fs.writeFileSync(path.join(cleo, 'project-id'), `${LOCAL_PROJECT}\n`);
    fs.writeFileSync(
      path.join(cleo, 'project-info.json'),
      JSON.stringify({ projectId: LOCAL_PROJECT, name: 'demo' }),
    );
    await openStore(m);
  }

  /** Open `m`'s project store the way every command does: migrations and journal reconcile run. */
  async function openStore(m: Machine): Promise<void> {
    await on(m, async () => {
      await openDualScopeDb('project', m.root);
      _resetDualScopeDbCache();
    });
  }

  /** A built store whose migrations stop before the newest one, as an older CLI leaves it. */
  async function seedOlderProject(m: Machine): Promise<string> {
    const cleo = path.join(m.root, '.cleo');
    fs.mkdirSync(cleo, { recursive: true });
    fs.writeFileSync(path.join(cleo, 'project-id'), `${LOCAL_PROJECT}\n`);
    fs.writeFileSync(
      path.join(cleo, 'project-info.json'),
      JSON.stringify({ projectId: LOCAL_PROJECT, name: 'demo' }),
    );
    const current = resolveCorePackageMigrationsFolder('drizzle-cleo-project');
    const older = path.join(base, `older-${m.name}`);
    fs.cpSync(current, older, { recursive: true });
    const newest = fs
      .readdirSync(older)
      .filter((d) => fs.existsSync(path.join(older, d, 'migration.sql')))
      .sort()
      .at(-1);
    if (!newest) throw new Error('fixture: no migrations');
    fs.rmSync(path.join(older, newest), { recursive: true });
    const db = new DatabaseSync(path.join(cleo, 'cleo.db'));
    try {
      runBracketedMigrations(db, drizzle({ client: db }), [{ folder: older }]);
    } finally {
      db.close();
    }
    return newest;
  }

  interface JournalRow {
    id: number;
    hash: string;
    created_at: number | string;
    name: string | null;
    applied_at: string | null;
  }
  const journalOf = (m: Machine) =>
    sql<JournalRow>(
      m,
      'SELECT id, hash, created_at, name, applied_at FROM __drizzle_migrations ORDER BY id',
    );
  const schemaOf = (m: Machine) =>
    sql(
      m,
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    );
  /** Lines the migration reconciler logs when it stamps or patches a migration instead of running it. */
  const stamped = () =>
    logged.lines.filter((l) => /WITHOUT running|partially-applied|partial migration/.test(l.msg));

  it.each([
    [false, false],
    [true, false],
    // Every installed build records the release that froze the docs (T16056).
    [false, true],
    [true, true],
  ])('T15115: restores populated frozen docs with a published receiver %s and sender %s', async (published, sender) => {
    setFreezeBuildForTests({ published: sender, version: '2026.12.11' });
    try {
      const a = await machine('a', DEVICE_A, REPLICA_A);
      const b = await machine('b', DEVICE_B, REPLICA_B);
      fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A, [REPLICA_B]: DEVICE_B });
      await seedMigratedProject(a);
      const { createProjectManifest } = await import('../../scaffold/project-identity.js');
      expect(await createProjectManifest(a.root, LOCAL_PROJECT, 'demo')).toBe('written');
      const projectIdentity = fs.readFileSync(path.join(a.root, '.cleo', 'project.json'), 'utf8');
      // Fresh schemas omit the old tables. Recreate their union shape to
      // represent an upgraded store, then run the production collapse below.
      const fixture = new DatabaseSync(path.join(a.root, '.cleo', 'cleo.db'));
      try {
        for (const twin of ['docs_attachments', 'docs_attachment_refs']) {
          const ddl = fixture
            .prepare('SELECT sql FROM sqlite_master WHERE name = ?')
            .get(twin)?.sql;
          if (typeof ddl !== 'string') throw new Error(`fixture: no ${twin} schema`);
          fixture.exec(ddl.replaceAll(twin, twin.replace('docs_', '')));
        }
      } finally {
        fixture.close();
      }
      exec(
        a,
        `
      INSERT INTO attachments (id, sha256, attachment_json, ref_count)
        VALUES ('legacy-doc', 'frozen-history', '{}', 1);
      INSERT INTO attachment_refs (attachment_id, owner_type, owner_id, attached_at)
        VALUES ('legacy-doc', 'task', 'T15115', '2026-12-18T00:00:00Z');
      INSERT INTO tasks_tasks (id, title) VALUES ('T15115', 'recover shared work');
      INSERT INTO brain_observations (id, type, title, narrative)
        VALUES ('O-recovery', 'discovery', 'durable memory', 'source-linked learning');
      INSERT INTO brain_decisions (id, type, decision, rationale, confidence)
        VALUES ('D-recovery', 'technical', 'keep history', 'owner recovery requirement', 'high');
    `,
      );
      const frozen = new DatabaseSync(path.join(a.root, '.cleo', 'cleo.db'));
      try {
        collapseTwinTables(frozen, path.join(a.root, '.cleo', 'cleo.db'));
      } finally {
        frozen.close();
      }
      // Bind the upgraded store normally, including identities for fixture rows.
      await openStore(a);
      // The frozen row is now history: a second collapse would undo this edit (T16056).
      exec(a, "UPDATE docs_attachments SET summary = 'after the freeze' WHERE id = 'legacy-doc'");
      expect(() => exec(a, "DELETE FROM attachments WHERE id = 'legacy-doc'")).toThrow(
        'docs moved to docs_attachments',
      );
      link(a);
      await on(a, () => pushNexusVault(vopts(a)));
      // Settle the source connection's WAL before fingerprinting the main file.
      _resetDualScopeDbCache();
      const tables = [
        'attachments',
        'attachment_refs',
        'docs_attachments',
        'docs_attachment_refs',
        'tasks_tasks',
        'brain_observations',
        'brain_decisions',
      ];
      const rows = tables.map((table) => sql(a, `SELECT * FROM ${table}`));
      const guards = schemaOf(a);
      const collapseKeys = (m: Machine) =>
        sql(
          m,
          "SELECT key, value FROM tasks_schema_meta WHERE key LIKE 'twin_collapse%' ORDER BY key",
        );
      const collapsed = collapseKeys(a);
      expect(collapsed).not.toHaveLength(0);
      const sourceHash = createHash('sha256')
        .update(fs.readFileSync(path.join(a.root, '.cleo', 'cleo.db')))
        .digest('hex');
      expect(rows[0]).toHaveLength(1);
      expect(rows[2]).toHaveLength(1);

      setFreezeBuildForTests({ published, version: '2026.12.11' });
      const { result } = await restoreOntoB(b, () => {
        expect(fs.readFileSync(path.join(b.root, '.cleo', 'project.json'), 'utf8')).toBe(
          projectIdentity,
        );
        expect(fs.readFileSync(path.join(b.root, '.cleo', 'project-id'), 'utf8')).toBe(
          `${LOCAL_PROJECT}\n`,
        );
        expect(
          JSON.parse(fs.readFileSync(path.join(b.root, '.cleo', 'project-info.json'), 'utf8')),
        ).toMatchObject({ projectId: LOCAL_PROJECT });
      });
      expect(result.status).toBe('restored');
      expect(result.verified).toBe(true);
      for (const m of [a, b]) {
        for (const [index, table] of tables.entries()) {
          expect(sql(m, `SELECT * FROM ${table}`), `${m.name}:${table}`).toEqual(rows[index]);
        }
        expect(schemaOf(m)).toEqual(guards);
        expect(collapseKeys(m), m.name).toEqual(collapsed);
        expect(() => exec(m, "DELETE FROM attachments WHERE id = 'legacy-doc'")).toThrow(
          'docs moved to docs_attachments',
        );
      }
      await openStore(b);
      expect(tables.map((table) => sql(b, `SELECT * FROM ${table}`))).toEqual(rows);
      if (!published) expect(schemaOf(b)).toEqual(guards);
      expect(() => exec(b, "DELETE FROM attachments WHERE id = 'legacy-doc'")).toThrow(
        'docs moved to docs_attachments',
      );
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
      expect(
        createHash('sha256')
          .update(fs.readFileSync(path.join(a.root, '.cleo', 'cleo.db')))
          .digest('hex'),
      ).toBe(sourceHash);
      expect(fs.readFileSync(path.join(a.root, '.cleo', 'project.json'), 'utf8')).toBe(
        projectIdentity,
      );
    } finally {
      setFreezeBuildForTests(undefined);
    }
  });

  it('a new machine gets the source journal and schema, and opens without stamping a migration', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A, [REPLICA_B]: DEVICE_B });
    await seedMigratedProject(a);
    link(a);
    await on(a, () => pushNexusVault(vopts(a)));
    const journal = journalOf(a);
    const schema = schemaOf(a);
    expect(journal.length).toBeGreaterThan(10);

    logged.lines.length = 0;
    const { result } = await restoreOntoB(b);
    expect(result.status).toBe('restored');
    expect(journalOf(b)).toEqual(journal);
    expect(schemaOf(b)).toEqual(schema);

    // The first open after the restore finds nothing to reconcile.
    await openStore(b);
    expect(stamped()).toEqual([]);
    expect(journalOf(b)).toEqual(journal);
    expect(schemaOf(b)).toEqual(schema);
  });

  it('positive control: the capture sees the reconciler stamp migrations into an emptied journal', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    await seedMigratedProject(a);
    exec(a, 'DELETE FROM __drizzle_migrations');
    logged.lines.length = 0;
    await openStore(a);
    expect(stamped().length).toBeGreaterThan(0);
    expect(journalOf(a).some((r) => r.applied_at === null)).toBe(true);
  });

  it('an older snapshot onto a newer CLI: the migration it lacks runs on open, never stamped', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A, [REPLICA_B]: DEVICE_B });
    const withheld = await seedOlderProject(a);
    link(a);
    await on(a, () => pushNexusVault(vopts(a)));
    const journal = journalOf(a);
    expect(journal.some((r) => r.name === withheld)).toBe(false);

    await restoreOntoB(b);
    expect(journalOf(b)).toEqual(journal);
    logged.lines.length = 0;
    await openStore(b);
    expect(stamped()).toEqual([]);
    const after = journalOf(b);
    // The snapshot's rows stay as they were, and the newer migration ran (it has its applied_at).
    expect(after.slice(0, journal.length)).toEqual(journal);
    expect(after.find((r) => r.name === withheld)?.applied_at).toEqual(expect.any(String));
  });

  it('a newer snapshot onto an older CLI: rows this build does not know are kept, nothing is stamped', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A, [REPLICA_B]: DEVICE_B });
    await seedMigratedProject(a);
    // A migration from a build newer than this one.
    exec(
      a,
      "INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at) VALUES ('newer-build', 32503680000000, '30000101000000_from-a-newer-build', '2999-01-01T00:00:00.000Z')",
    );
    link(a);
    await on(a, () => pushNexusVault(vopts(a)));
    const journal = journalOf(a);

    await restoreOntoB(b);
    logged.lines.length = 0;
    await openStore(b);
    expect(stamped()).toEqual([]);
    expect(journalOf(b)).toEqual(journal);
  });

  it("a pull places the snapshot's journal, not the one this machine had", async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A, [REPLICA_B]: DEVICE_B });
    await seedMigratedProject(a);
    link(a);
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    const journal = journalOf(a);
    // B's own journal diverges (as one rebuilt before T13104 does): the next pull replaces it.
    exec(b, 'UPDATE __drizzle_migrations SET applied_at = NULL');
    exec(
      b,
      "INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('b-only', 1, 'b-only')",
    );
    expect(journalOf(b)).not.toEqual(journal);

    logged.lines.length = 0;
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull', force: true })));
    expect(pulled.status).toBe('restored');
    expect(journalOf(b)).toEqual(journal);
    await openStore(b);
    expect(stamped()).toEqual([]);
    expect(journalOf(b)).toEqual(journal);
  });
});

describe('cloud vault pull rebinds the store as vault-restore (T13109)', () => {
  /** Make `m` its own host device for the replica registry (the id is cached per process). */
  function hostDevice(m: Machine): void {
    fs.writeFileSync(path.join(m.home, 'device-id'), `host-${m.name}\n`);
    _resetDeviceIdCacheForTests();
  }
  /** Bind `m`'s project replica, as `cleo project link` does (ensureProjectReplica). */
  async function bindReplica(m: Machine): Promise<string> {
    hostDevice(m);
    return on(m, async () => {
      const dbPath = path.join(m.root, '.cleo', 'cleo.db');
      const db = new DatabaseSync(dbPath);
      try {
        return ensureProjectReplica(db, { dbPath, mode: 'live' }).replicaId;
      } finally {
        db.close();
      }
    });
  }
  /** Two machines whose stores carry the real sync schema, as linked projects do. */
  async function linkedMachines(): Promise<{ a: Machine; b: Machine }> {
    const { a, b } = await twoMachines();
    // The fixture's simplified `_sync_replica` stands in for the real table: replace it.
    exec(a, 'DROP TABLE _sync_replica');
    await bindReplica(a);
    return { a, b };
  }
  const replicaRows = (m: Machine) =>
    sql<{
      replica_id: string;
      bound_why: string;
      retired_at: string | null;
      successor: string | null;
    }>(
      m,
      'SELECT replica_id, bound_why, retired_at, successor FROM _sync_replica ORDER BY bound_at',
    );

  it('a pull retires the replica, binds a new one, records the candidate and labels it', async () => {
    const { a, b } = await linkedMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    const first = await restoreOntoB(b);
    // A project new to this machine has no replica to retire.
    expect(first.result.replica).toBeNull();
    const r1 = await bindReplica(b);

    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('T100', 'new')");
    hostDevice(a);
    await on(a, () => pushNexusVault(vopts(a)));
    hostDevice(b);
    const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    const r2 = pulled.replica?.current;
    expect(pulled.replica).toEqual({
      retired: r1,
      current: expect.any(String),
      reason: 'vault-restore',
    });
    expect(r2).not.toBe(r1);
    expect(replicaRows(b)).toEqual([
      { replica_id: r1, bound_why: 'genesis', retired_at: expect.any(String), successor: r2 },
      { replica_id: r2, bound_why: 'rebind:vault-restore', retired_at: null, successor: null },
    ]);
    // The next link finds the placed file bound already: no second, unlabelled rebind.
    expect(await bindReplica(b)).toBe(r2);

    // Recorded for S4's retire transaction, and labelled for status and projects show.
    const candidates = await on(b, async () => readDeviceRegistry()?.retireCandidates() ?? []);
    expect(candidates).toEqual([
      expect.objectContaining({ replicaId: r1, successor: r2, reason: 'vault-restore' }),
    ]);
    const label = [
      { replicaId: r1, successor: r2, retiredAt: expect.any(String), reason: 'vault-restore' },
    ];
    expect(await on(b, () => retiredReplicasOfProject(b.root))).toEqual(label);
    expect(await on(b, () => retiredReplicasAmong([REPLICA_A, r1, r2 ?? '']))).toEqual(label);
  });

  it('every pull retires the previous replica; the labels list them newest first', async () => {
    const { a, b } = await linkedMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    const r1 = await bindReplica(b);
    const pulls: string[] = [];
    for (const id of ['T101', 'T102']) {
      exec(a, `INSERT INTO tasks_tasks (id, title) VALUES ('${id}', 'new')`);
      hostDevice(a);
      await on(a, () => pushNexusVault(vopts(a)));
      hostDevice(b);
      const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
      pulls.push(pulled.replica?.current ?? '');
    }
    const [r2, r3] = pulls;
    const retired = await on(b, () => retiredReplicasOfProject(b.root));
    expect(retired.map((r) => [r.replicaId, r.successor])).toEqual([
      [r2, r3],
      [r1, r2],
    ]);
  });
});

describe('onboarding A: cleo login sets up the account key, so push mints none (T13100)', () => {
  it('a fresh account: login mints, escrows and certifies; the first push writes no account key or certificate, and a second login restores', async () => {
    const { m: a, login } = await loginMachine('a', REPLICA_A);
    expect(login.account).toMatchObject({ status: 'ready', escrow: 'minted', certificate: 'new' });
    expect(login.warnings).toEqual([]);
    expect(fake.escrow).not.toBeNull();
    expect(fake.writes).toEqual([
      'PUT /v1/account/keys/escrow',
      `PUT /v1/devices/${a.deviceId}/key`,
    ]);

    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: a.deviceId });
    seedProject(a, 5);
    link(a);
    const before = fake.writes.length;
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    const pushWrites = fake.writes.slice(before);
    expect(pushWrites).not.toContain('PUT /v1/account/keys/escrow');
    expect(pushWrites.some((w) => /^PUT \/v1\/devices\/[^/]+\/key$/.test(w))).toBe(false);
    expect(fake.certificates.map((c) => c.deviceId)).toEqual([a.deviceId]);

    // A second device's login receives the same key from escrow and certifies itself,
    // so it restores A's snapshot with no push of its own.
    const mk = fake.escrow?.mk ?? Buffer.alloc(0);
    const { m: b, login: second } = await loginMachine('b', REPLICA_B);
    expect(second.account).toMatchObject({
      status: 'ready',
      escrow: 'fetched',
      certificate: 'new',
    });
    expect(fake.escrow?.mk.equals(mk)).toBe(true);
    expect(fake.certificates.map((c) => c.deviceId).sort()).toEqual(
      [a.deviceId, b.deviceId].sort(),
    );
    fake.replicas.get(REMOTE_PROJECT)?.set(REPLICA_B, b.deviceId);
    const { result } = await restoreOntoB(b);
    expect(result.status).toBe('restored');
    expect(taskCount(b)).toBe(5);
  });

  it('a device that logged in before T13100 (no escrow, not certified) still pushes: push sets the account up itself', async () => {
    const { a } = await twoMachines();
    expect(fake.escrow).toBeNull();
    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    expect(fake.writes).toContain('PUT /v1/account/keys/escrow');
    expect(fake.writes).toContain(`PUT /v1/devices/${DEVICE_A}/key`);
    expect(fake.certificates.map((c) => c.deviceId)).toEqual([DEVICE_A]);
  });

  it('an older device on an account another device set up at login certifies itself on its first push', async () => {
    const { m: a } = await loginMachine('a', REPLICA_A);
    const mk = fake.escrow?.mk ?? Buffer.alloc(0);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: a.deviceId, [REPLICA_B]: DEVICE_B });
    seedProject(b, 2);
    link(b);
    const before = fake.writes.length;
    const pushed = await on(b, () => pushNexusVault(vopts(b)));
    expect(pushed.status).toBe('pushed');
    const pushWrites = fake.writes.slice(before);
    expect(pushWrites).not.toContain('PUT /v1/account/keys/escrow');
    expect(pushWrites).toContain(`PUT /v1/devices/${DEVICE_B}/key`);
    expect(fake.escrow?.mk.equals(mk)).toBe(true);
  });
});

describe('cloud project link stores a new project key with its registration (onboarding B, T13101)', () => {
  const FEATURES = [NEXUS_FEATURE_PROJECT_INITIAL_KEY];

  /** The account key, escrowed as `cleo login` leaves it (onboarding A). */
  function escrowed(): Buffer {
    const mk = randomBytes(32);
    fake.escrow = { mk, keyVersion: 1, verifier: masterKeyVerifier(mk), updatedAt: NOW };
    return mk;
  }

  /** Give the injected binder's fixed id a real binding for the read-only link preflight. */
  function seedLinkProject(m: Machine, tasks: number): void {
    seedProject(m, tasks);
    const device = `host-${m.name}`;
    fs.writeFileSync(path.join(m.home, 'device-id'), `${device}\n`);
    const file = path.join(m.root, '.cleo', 'cleo.db');
    const db = new DatabaseSync(file);
    try {
      db.exec('DROP TABLE _sync_replica');
      ensureSyncSchema(db);
      db.prepare(
        `INSERT INTO _sync_replica (replica_id, scope, nonce, device_id, file_ino, bound_at, bound_why)
         VALUES (?, 'project', 'n', ?, ?, ?, 'genesis')`,
      ).run(m.replicaId, device, fs.statSync(file, { bigint: true }).ino, NOW);
      putSyncMeta(db, `sync.binding_home:${m.replicaId}`, fs.realpathSync(m.home), NOW);
    } finally {
      db.close();
    }
  }

  /** `cleo project link` from `m`: its store is bound to `m.replicaId`. */
  function linkOn(m: Machine, extra: Record<string, unknown> = {}) {
    return on(m, () =>
      linkProjectToNexus({
        ...vopts(m),
        cliVersion: '2026.10.2',
        replicaBinder: {
          ensure: async () => ({ replicaId: m.replicaId }),
          rebindReenrolled: async () => {
            throw new Error('not expected');
          },
        },
        ...extra,
      }),
    );
  }

  const sentKey = (i: number) =>
    fake.projectPosts[i]?.['initialKey'] as { wrappedProjectKey: string } | undefined;

  it('a new project is registered with its v1 key in one call, and the first push mints nothing', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    const mk = escrowed();
    seedLinkProject(a, 2);
    const linked = await linkOn(a);
    expect(linked.alreadyLinked).toBe(false);
    expect(linked.initialKeyVersion).toBe(1);
    expect(linked.warnings).toEqual([]);
    const sent = sentKey(0);
    // The contract's shape: the wrap only, its version implied as 1 (cleo-nexus T095).
    expect(Object.keys(sent ?? {})).toEqual(['wrappedProjectKey']);
    if (!sent) throw new Error('fixture');
    expect(unwrapProjectKey(mk, sent.wrappedProjectKey, LOCAL_PROJECT, 1)).toHaveLength(32);
    expect(fake.projectKeys.get(LOCAL_PROJECT)).toEqual([
      { userId: USER, wrappedProjectKey: sent.wrappedProjectKey, keyVersion: 1 },
    ]);
    // One registration call carried the key: no key PUT, no escrow write, no certificate.
    expect(fake.writes).toEqual([
      'POST /v1/projects',
      `POST /v1/projects/${LOCAL_PROJECT}/replicas`,
      `PUT /v1/projects/${LOCAL_PROJECT}/replicas/${REPLICA_A}/presence`,
    ]);

    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    expect(fake.projectKeyPuts).toHaveLength(0);
    expect(fake.projectKeys.get(LOCAL_PROJECT)).toHaveLength(1);
  });

  it('re-linking, from this machine or another of the account, never sends a second key', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.features = FEATURES;
    escrowed();
    seedLinkProject(a, 2);
    seedLinkProject(b, 1);
    await linkOn(a);
    const stored = fake.projectKeys.get(LOCAL_PROJECT);
    const again = await linkOn(a);
    const other = await linkOn(b);
    for (const r of [again, other]) {
      expect(r.alreadyLinked).toBe(true);
      expect(r.initialKeyVersion).toBeNull();
    }
    expect(fake.projectPosts).toHaveLength(3);
    expect(fake.projectPosts[1]).not.toHaveProperty('initialKey');
    expect(fake.projectPosts[2]).not.toHaveProperty('initialKey');
    expect(fake.projectKeys.get(LOCAL_PROJECT)).toEqual(stored);
  });

  it('a project registered before onboarding B, with no key, keeps the #33 path: its first push mints v1', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    escrowed();
    seedLinkProject(a, 2);
    fake.addProject(LOCAL_PROJECT, {});
    const linked = await linkOn(a);
    expect(linked.alreadyLinked).toBe(true);
    expect(linked.initialKeyVersion).toBeNull();
    expect(fake.projectPosts[0]).not.toHaveProperty('initialKey');
    expect(fake.projectKeys.has(LOCAL_PROJECT)).toBe(false);

    const pushed = await on(a, () => pushNexusVault(vopts(a)));
    expect(pushed.status).toBe('pushed');
    expect(fake.projectKeyPuts).toHaveLength(1);
    expect(fake.projectKeyPuts[0]).toMatchObject({ keyVersion: 1, rotate: true, expectedMax: 0 });
  });

  it.each([
    ['a server whose E3 names no features', () => {}],
    [
      'a server without E3',
      () => {
        fake.statusRoute = false;
      },
    ],
    [
      'a read-only device credential',
      () => {
        fake.features = FEATURES;
        const d = fake.devices.get(DEVICE_A);
        if (d) d.profile = 'read-only';
      },
    ],
  ])('%s: link sends the same registration as before and touches no key', async (_name, arrange) => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    escrowed();
    seedLinkProject(a, 2);
    arrange();
    const linked = await linkOn(a);
    expect(linked.alreadyLinked).toBe(false);
    expect(linked.initialKeyVersion).toBeNull();
    expect(linked.warnings).toEqual([]);
    expect(fake.projectPosts).toEqual([{ projectId: LOCAL_PROJECT, label: 'demo' }]);
    // The account key was never even read.
    expect(fake.calls.some((c) => c.includes('/v1/account/keys'))).toBe(false);
    expect(fake.projectKeys.has(LOCAL_PROJECT)).toBe(false);
  });

  it('an account with no escrowed key yet: registered without a key, never minting the account key', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    seedLinkProject(a, 2);
    const linked = await linkOn(a);
    expect(linked.alreadyLinked).toBe(false);
    expect(linked.initialKeyVersion).toBeNull();
    expect(linked.warnings.join('\n')).toMatch(
      /registered without its encryption key \(this account has no encryption key yet\); the first `cleo cloud push` creates it/,
    );
    expect(fake.projectPosts[0]).not.toHaveProperty('initialKey');
    expect(fake.escrow).toBeNull();
    expect(fake.certificates).toEqual([]);
  });

  it('a project keyed since the probe (409 keys-exist) is re-sent once without the key, keeping the winner key', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    const mk = escrowed();
    seedLinkProject(a, 2);
    const winner = wrapProjectKey(mk, randomBytes(32), LOCAL_PROJECT, 1);
    fake.beforeProjectPost = () => {
      fake.beforeProjectPost = null;
      fake.addProject(LOCAL_PROJECT, {});
      fake.projectKeys.set(LOCAL_PROJECT, [
        { userId: USER, wrappedProjectKey: winner, keyVersion: 1 },
      ]);
    };
    const linked = await linkOn(a);
    expect(fake.projectPosts).toHaveLength(2);
    expect(sentKey(0)).toBeDefined();
    expect(fake.projectPosts[1]).not.toHaveProperty('initialKey');
    expect(linked.alreadyLinked).toBe(true);
    expect(linked.initialKeyVersion).toBeNull();
    expect(fake.projectKeys.get(LOCAL_PROJECT)).toEqual([
      { userId: USER, wrappedProjectKey: winner, keyVersion: 1 },
    ]);
  });

  it('a credential without keys:write (403, no project created) is re-sent once without the key', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    escrowed();
    seedLinkProject(a, 2);
    const d = fake.devices.get(DEVICE_A);
    if (d) d.scopes = ['account:read', 'projects:read', 'projects:write', 'sync:write'];
    const linked = await linkOn(a);
    expect(fake.projectPosts).toHaveLength(2);
    expect(sentKey(0)).toBeDefined();
    expect(fake.projectPosts[1]).not.toHaveProperty('initialKey');
    expect(linked.alreadyLinked).toBe(false);
    expect(linked.initialKeyVersion).toBeNull();
    expect(fake.projectKeys.has(LOCAL_PROJECT)).toBe(false);
  });

  it('a registration whose answer was lost is retried with the identical wrap: 200 with version 1', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    escrowed();
    seedLinkProject(a, 2);
    let dropped = false;
    const flaky: FetchLike = async (input, init) => {
      const res = await fake.fetch(input, init);
      if (!dropped && init?.method === 'POST' && new URL(input).pathname === '/v1/projects') {
        dropped = true;
        throw new TypeError('fetch failed: the answer was lost');
      }
      return res;
    };
    const linked = await linkOn(a, { fetch: flaky });
    expect(fake.projectPosts).toHaveLength(2);
    expect(sentKey(1)).toEqual(sentKey(0));
    expect(linked.alreadyLinked).toBe(true);
    expect(linked.initialKeyVersion).toBe(1);
    expect(fake.projectKeys.get(LOCAL_PROJECT)).toHaveLength(1);
  });

  it.each([
    ['keyed', true],
    ['keyless', false],
  ])('a project-id-taken race won by a %s registration: the key is never stored twice', async (_name, keyed) => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    const mk = escrowed();
    seedLinkProject(a, 2);
    const winner = wrapProjectKey(mk, randomBytes(32), LOCAL_PROJECT, 1);
    fake.beforeProjectPost = () => {
      fake.beforeProjectPost = null;
      fake.addProject(LOCAL_PROJECT, {});
      if (keyed)
        fake.projectKeys.set(LOCAL_PROJECT, [
          { userId: USER, wrappedProjectKey: winner, keyVersion: 1 },
        ]);
      throw new ApiFail(409, 'E_CONFLICT', { reason: 'project-id-taken' });
    };
    const linked = await linkOn(a);
    // The project-id-taken retry repeats the same body; a keyed winner then refuses the key once more.
    expect(sentKey(1)).toEqual(sentKey(0));
    expect(fake.projectPosts).toHaveLength(keyed ? 3 : 2);
    if (keyed) expect(fake.projectPosts[2]).not.toHaveProperty('initialKey');
    expect(linked.alreadyLinked).toBe(true);
    expect(linked.initialKeyVersion).toBeNull();
    expect(fake.projectKeys.get(LOCAL_PROJECT) ?? []).toEqual(
      keyed ? [{ userId: USER, wrappedProjectKey: winner, keyVersion: 1 }] : [],
    );
  });

  it.each([
    [
      'fails (a transient 503)',
      (_m: Machine) => {
        fake.statusFailure = 503;
        return {};
      },
    ],
    [
      'stalls past its timeout',
      (_m: Machine) => {
        const stalling: FetchLike = (input, init) =>
          new URL(input).pathname === '/v1/status'
            ? new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
              })
            : fake.fetch(input, init);
        return { fetch: stalling, probeTimeoutMs: 50 };
      },
    ],
  ])('a probe that %s: registered without a key, and a warning says so', async (_name, arrange) => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    escrowed();
    seedLinkProject(a, 2);
    const linked = await linkOn(a, arrange(a));
    expect(linked.alreadyLinked).toBe(false);
    expect(linked.initialKeyVersion).toBeNull();
    expect(linked.warnings.join('\n')).toMatch(
      /could not ask Cleo Nexus whether it stores a new project's encryption key with its registration .*first `cleo cloud push` creates the key/,
    );
    expect(fake.projectPosts).toEqual([{ projectId: LOCAL_PROJECT, label: 'demo' }]);
    expect(fake.calls.some((c) => c.includes('/v1/account/keys'))).toBe(false);
  });
  it('a team member: the server ignores the key (201, null), link warns, and the first push gets 403 project-role once (cleo-nexus #35)', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    fake.features = FEATURES;
    fake.orgRole = 'member';
    escrowed();
    seedLinkProject(a, 2);
    const linked = await linkOn(a);
    // The key was sent, the project created, the key not stored, and the registration not retried.
    expect(sentKey(0)).toBeDefined();
    expect(fake.projectPosts).toHaveLength(1);
    expect(linked.alreadyLinked).toBe(false);
    expect(linked.initialKeyVersion).toBeNull();
    expect(fake.projectKeys.has(LOCAL_PROJECT)).toBe(false);
    expect(linked.warnings.join('\n')).toMatch(
      /registered the project without its encryption key: only an org owner or admin can create it, so an org owner or admin must create the project key from a signed-in session/,
    );

    const err = await failure(on(a, () => pushNexusVault(vopts(a))));
    expect(err.code).toBe('E_NEXUS_VAULT_KEY_UNAVAILABLE');
    expect(err.fix).toMatch(
      /^an org owner or admin must create the project key from a signed-in session/,
    );
    // One v1 PUT, refused for the role, never retried; still no key on the server.
    expect(fake.projectKeyPuts).toEqual([
      expect.objectContaining({ keyVersion: 1, rotate: true, expectedMax: 0 }),
    ]);
    expect(
      fake.writes.filter((w) => w.startsWith(`PUT /v1/projects/${LOCAL_PROJECT}/keys/`)),
    ).toHaveLength(1);
    expect(fake.projectKeys.has(LOCAL_PROJECT)).toBe(false);
  });

  it('never sends an empty or padding-only wrap (cleo-nexus #35 answers 400)', async () => {
    expect(isSendableWrap('')).toBe(false);
    expect(isSendableWrap('=')).toBe(false);
    expect(isSendableWrap('====')).toBe(false);
    expect(isSendableWrap('AA==')).toBe(true);
    expect(isSendableWrap(wrapProjectKey(randomBytes(32), randomBytes(32), LOCAL_PROJECT, 1))).toBe(
      true,
    );
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const http = new Http({ baseUrl: API, token: a.token, fetch: fake.fetch });
    for (const wrappedProjectKey of ['', '==', '====']) {
      await expect(
        registerProject(http, { projectId: LOCAL_PROJECT, initialKey: { wrappedProjectKey } }),
      ).rejects.toThrow(/empty initialKey wrap/);
    }
    expect(fake.projectPosts).toEqual([]);
    expect(fake.calls.filter((c) => c === 'POST /v1/projects')).toEqual([]);
  });
});

describe('sync enable push: the genesis checkpoint (T12343 S4-1b)', () => {
  const SYNC_JOURNAL = path.resolve(import.meta.dirname, '../../../migrations/sync-journal');

  /**
   * A machine whose project store is a real cleo.db with capture and seal on, bound and linked.
   * Device A by default; device B attaches to the project A registered.
   */
  async function journalMachine(
    device: 'a' | 'b' | Machine = 'a',
    { bare = false }: { bare?: boolean } = {},
  ): Promise<{ m: Machine; dbPath: string }> {
    // An existing device gets a second linked project on the same CLEO home.
    const other = typeof device !== 'string';
    const projectId = other ? OTHER_PROJECT : LOCAL_PROJECT;
    const m = other
      ? { ...device, root: path.join(base, 'other') }
      : device === 'a'
        ? await machine('a', DEVICE_A, REPLICA_A)
        : await machine('b', DEVICE_B, REPLICA_B);
    const cleo = path.join(m.root, '.cleo');
    fs.mkdirSync(cleo, { recursive: true });
    fs.writeFileSync(path.join(cleo, 'project-id'), `${projectId}\n`);
    fs.writeFileSync(
      path.join(cleo, 'project-info.json'),
      JSON.stringify({ projectId, name: 'demo' }),
    );
    const dbPath = path.join(cleo, 'cleo.db');
    const replicaId = await on(m, async () => {
      const db = getDualScopeNativeDb(await openDualScopeDbAtPath('project', dbPath));
      for (const id of ['T1', 'T2']) {
        db.exec(
          `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('${id}', 'title ${id}', 'task', 'pending', 'medium', 'uid-${id}', 'fp-${id}')`,
        );
      }
      db.prepare(
        `INSERT INTO ${ROW_IDENTITY_META_TABLE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(ROW_IDENTITY_RECIPE_KEY, ROW_IDENTITY_RECIPE);
      if (!bare) {
        setCaptureEnabled(db, 'project', true, { schemaRoot: SYNC_JOURNAL });
        setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL, allowUnreleased: true });
      }
      return ensureProjectReplica(db, { dbPath, mode: 'live' }).replicaId;
    });
    m.replicaId = replicaId;
    if (other) fake.addProject(OTHER_PROJECT, { [replicaId]: m.deviceId });
    else if (device === 'a') fake.addProject(REMOTE_PROJECT, { [replicaId]: DEVICE_A });
    else fake.replicas.get(REMOTE_PROJECT)?.set(replicaId, DEVICE_B);
    link(m, other ? OTHER_PROJECT : REMOTE_PROJECT, projectId);
    return { m, dbPath };
  }

  const storeOf = async (dbPath: string) =>
    getDualScopeNativeDb(await openDualScopeDbAtPath('project', dbPath));

  async function enableAutoSync(m: Machine) {
    process.env['CLEO_NEXUS_API_URL'] = API;
    await on(m, () => enableSyncPush(vopts(m)));
    await on(m, async () => {
      const db = getDualScopeNativeDb(
        await openDualScopeDbAtPath('global', path.join(m.home, 'cleo.db')),
      );
      setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_JOURNAL });
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL });
      await enableSyncPush(vopts(m, { scope: 'global' }));
    });
  }

  async function automatic(m: Machine, now: Date) {
    const { autoCloudSync } = await import('../auto-sync.js');
    const streams: string[] = [];
    const outcome = await on(m, () =>
      autoCloudSync(m.root, 'command', {
        env: {},
        now,
        admit: async () => ({ release: async () => {} }),
        sync: async (_root: string, scope?: CloudVaultScope) => {
          const result = await cloudSync(vopts(m, { scope }));
          streams.push(...result.streams.map((s) => `${s.scope}:${s.status}`));
          return result;
        },
      }),
    );
    return { outcome, streams };
  }

  it('T15945 records a project replica mismatch even when the global stream succeeds', async () => {
    const { readAutoSyncState, AUTO_SYNC_INTERVAL_MS } = await import('../auto-sync.js');
    const { getNexusCloudStatus } = await import('../nexus-cloud-status.js');
    const { m } = await journalMachine();
    await enableAutoSync(m);
    const start = new Date();
    expect((await automatic(m, start)).outcome).toBe('synced');
    const good = readAutoSyncState(m.home, STREAM).lastOkAt;
    expect(good).toBeDefined();
    fake.replicas.get(REMOTE_PROJECT)?.set(REPLICA_A, DEVICE_A);
    link({ ...m, replicaId: REPLICA_A });
    const next = new Date(start.getTime() + AUTO_SYNC_INTERVAL_MS);
    const result = await automatic(m, next);
    expect(result.streams).toEqual(['project:failed', 'global:synced']);
    expect(result.outcome).toBe('failed');
    expect(readAutoSyncState(m.home, STREAM)).toMatchObject({
      lastAttemptAt: next.toISOString(),
      lastOkAt: good,
      lastError: {
        streamId: STREAM,
        code: 'E_NEXUS_SYNC_REFUSED',
        message: expect.stringContaining(m.replicaId),
      },
    });
    expect(readAutoSyncState(m.home)).toMatchObject({
      lastAttemptAt: next.toISOString(),
      lastOkAt: expect.any(String),
      lastError: null,
    });
    const warnings = async (project: Machine) =>
      on(project, async () =>
        (await getNexusCloudStatus(vopts(project))).warnings.filter(
          (w) => w.code === 'W_AUTO_SYNC_FAILED',
        ),
      );
    expect((await warnings(m))[0]?.message).toContain(STREAM);
    expect((await automatic(m, next)).outcome).toBe('throttled');
    const { m: other } = await journalMachine(m);
    expect(await warnings(other)).toEqual([]);
    await on(other, () => enableSyncPush(vopts(other)));
    expect(await automatic(other, next)).toEqual({
      outcome: 'synced',
      streams: ['project:synced'],
    });
    expect((await warnings(m))[0]?.message).toContain(STREAM);
    await on(m, async () => {
      const db = await storeOf(path.join(m.root, '.cleo', 'cleo.db'));
      setSyncFlag(db, 'sync.push', false);
      setSyncFlag(db, 'sync.pull', false);
    });
    expect(await warnings(m)).toEqual([]);
    expect(await automatic(m, new Date(next.getTime() + AUTO_SYNC_INTERVAL_MS))).toEqual({
      outcome: 'synced',
      streams: ['global:synced'],
    });
  });

  it('T15945 skips a disconnected host before sync but keeps ambiguous failures visible', async () => {
    const { AUTO_SYNC_INTERVAL_MS, readAutoSyncState } = await import('../auto-sync.js');
    const { getNexusCloudStatus, NexusCloudOfflineError } = await import(
      '../nexus-cloud-status.js'
    );
    const { m } = await journalMachine();
    process.env['CLEO_NEXUS_API_URL'] = API;
    await on(m, () => enableSyncPush(vopts(m)));
    const start = Date.now();
    const at = (slot: number) => new Date(start + slot * AUTO_SYNC_INTERVAL_MS);
    const run = (slot: number) => automatic(m, at(slot));
    expect(await run(0)).toEqual({ outcome: 'synced', streams: ['project:synced'] });
    const before = readAutoSyncState(m.home, STREAM);
    expect(before.lastOkAt).toBeDefined();
    const route = (code: string) => Object.assign(new Error('connect'), { code });
    const network = (code: string) => new TypeError('fetch failed', { cause: route(code) });
    const transport = vi.spyOn(fake, 'fetch').mockRejectedValue(network('ENETUNREACH'));
    expect(await run(1)).toEqual({ outcome: 'skipped', streams: [] });
    expect(transport).toHaveBeenCalled();
    // The skipped run used its slot; nothing else about the stream changed.
    expect(readAutoSyncState(m.home, STREAM)).toEqual({
      ...before,
      lastAttemptAt: at(1).toISOString(),
    });
    expect(readAutoSyncState(m.home)).toEqual({});
    const status = await failure(on(m, () => getNexusCloudStatus(vopts(m))));
    if (!(status instanceof NexusCloudOfflineError)) throw status;
    expect(status.publicDetails.warnings.some((w) => w.code === 'W_AUTO_SYNC_FAILED')).toBe(false);

    // Node may surface the first address's code even when another refused the connection.
    const mixed = new AggregateError([route('ENETUNREACH'), route('ECONNREFUSED')]);
    const cause = Object.assign(mixed, { code: 'ENETUNREACH' });
    transport.mockRejectedValue(new TypeError('fetch failed', { cause }));
    expect(await run(2)).toEqual({ outcome: 'failed', streams: [] });
    expect(readAutoSyncState(m.home, STREAM).lastError?.code).toBe('E_NEXUS_UNREACHABLE');

    // A final unreachable retry cannot disprove an earlier timeout or server response.
    transport.mockRejectedValue(network('ENETUNREACH'));
    transport.mockRejectedValueOnce(network('ETIMEDOUT'));
    expect((await run(3)).outcome).toBe('failed');
    transport.mockResolvedValueOnce(json(503, { success: false }));
    expect((await run(4)).outcome).toBe('failed');
    transport.mockRejectedValue(network('CERT_HAS_EXPIRED'));
    expect((await run(5)).outcome).toBe('failed');
    const failed = readAutoSyncState(m.home, STREAM);
    expect(failed.lastError?.code).toBe('E_NEXUS_UNREACHABLE');
    expect(failed.lastOkAt).toBe(before.lastOkAt);
    // Without a network the name lookup usually fails before any connection.
    for (const [i, code] of ['ENETDOWN', 'ENOTFOUND', 'EAI_AGAIN'].entries()) {
      transport.mockRejectedValue(network(code));
      expect((await run(6 + i)).outcome, code).toBe('skipped');
      expect(readAutoSyncState(m.home, STREAM)).toEqual({
        ...failed,
        lastAttemptAt: at(6 + i).toISOString(),
      });
    }
  });

  it('T15950 pushes both linked projects on one home within one interval despite repeated commands in A', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    const { m: b, dbPath: bDb } = await journalMachine(a);
    await enableAutoSync(a);
    await on(b, () => enableSyncPush(vopts(b)));
    for (const [m, dbPath] of [
      [a, aDb],
      [b, bDb],
    ] as const) {
      await on(m, async () => {
        (await storeOf(dbPath)).exec(
          "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('C1', 'title C1', 'task', 'pending', 'medium', 'uid-C1', 'fp-C1')",
        );
      });
    }
    const now = new Date();
    expect
      .soft(await automatic(a, now))
      .toEqual({ outcome: 'synced', streams: ['project:synced', 'global:synced'] });
    expect((await automatic(a, now)).outcome).toBe('throttled');
    // Even an admitted worker can find the manual sync lock held. Retry B
    // immediately after it is released, without revisiting the global store.
    const release = await acquireLock(path.join(a.home, 'cloud-sync.lock'), { retries: 0 });
    try {
      expect.soft((await automatic(b, now)).outcome).toBe('busy');
    } finally {
      await release();
    }
    expect(await automatic(b, now)).toEqual({ outcome: 'synced', streams: ['project:synced'] });
    for (const id of [STREAM, `project:${OTHER_PROJECT}`])
      expect(fake.stream(id).segments).toHaveLength(1);
  });

  /**
   * Device B with A's journal checkpoint restored, attached under its own bound
   * replica, and not yet joined.
   */
  async function restoredJoiner(): Promise<{ b: Machine; bDb: string }> {
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.replicas.get(REMOTE_PROJECT)?.set(REPLICA_B, DEVICE_B);
    await restoreOntoB(b);
    const bDb = path.join(b.root, '.cleo', 'cleo.db');
    const bound = await on(
      b,
      async () => ensureProjectReplica(await storeOf(bDb), { dbPath: bDb, mode: 'live' }).replicaId,
    );
    b.replicaId = bound;
    fake.replicas.get(REMOTE_PROJECT)?.set(bound, DEVICE_B);
    link(b);
    return { b, bDb };
  }

  it('released (T13549): login leaves a linked project syncing on A, and a second device that logs in joins', async () => {
    const { m: a, dbPath: aDb } = await journalMachine('a', { bare: true });
    const ra = await on(a, () =>
      runNexusFirstRun({ ...vopts(a), consent: 'unattended', deviceId: DEVICE_A }),
    );
    expect(ra.state).toBe('already-linked');
    const projectSyncWarning = (r: typeof ra) =>
      r.warnings.filter(
        (w) => w.code === 'W_NEXUS_FIRST_RUN_SYNC' && /project store/.test(w.message),
      );
    expect(projectSyncWarning(ra)).toEqual([]);
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
    await on(a, async () => {
      const db = await storeOf(aDb);
      expect(genesisCutOf(db, STREAM)).toBeDefined();
      expect(isSyncFlagOn(db, 'sync.push', {})).toBe(true);
      expect(isSyncFlagOn(db, 'sync.pull', {})).toBe(true);
    });
    // A server that knows holds and has none for this project (T16381).
    fake.syncHold = null;
    const { m: b, dbPath: bDb } = await journalMachine('b', { bare: true });
    const rb = await on(b, () =>
      runNexusFirstRun({ ...vopts(b), consent: 'unattended', deviceId: DEVICE_B }),
    );
    expect(rb.state).toBe('already-linked');
    expect(projectSyncWarning(rb)).toEqual([]);
    // One stream, one genesis: B joined A's checkpoint instead of cutting its own.
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
    await on(b, async () => {
      const db = await storeOf(bDb);
      expect(isSyncFlagOn(db, 'sync.push', {})).toBe(true);
      expect(isSyncFlagOn(db, 'sync.pull', {})).toBe(true);
    });
  });

  it('released (T13549): enable push on a store with no sync flag turns capture, seal, push and pull on with its cut', async () => {
    const { m, dbPath } = await journalMachine('a', { bare: true });
    await on(m, async () => {
      expect(isSyncFlagOn(await storeOf(dbPath), 'sync.capture', {})).toBe(false);
    });
    const r = await on(m, () => enableSyncPush(vopts(m)));
    expect(r.status).toBe('enabled');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisCutOf(db, STREAM)).toBe(r.cut);
      for (const flag of ['sync.capture', 'sync.seal', 'sync.push', 'sync.pull'] as const) {
        expect(isSyncFlagOn(db, flag, {})).toBe(true);
      }
    });
  });

  it('T14905: after cleo sync disable, enable push on the cut store turns seal, push and pull back on and says so', async () => {
    const { m, dbPath } = await journalMachine('a', { bare: true });
    const first = await on(m, () => enableSyncPush(vopts(m)));
    expect(first.status).toBe('enabled');
    await on(m, async () => {
      const { disableSyncFlags } = await import('../../store/sync/disable.js');
      const db = await storeOf(dbPath);
      disableSyncFlags(db);
      for (const flag of ['sync.seal', 'sync.push', 'sync.pull'] as const) {
        expect(isSyncFlagOn(db, flag, {})).toBe(false);
      }
      expect(isSyncFlagOn(db, 'sync.capture', {})).toBe(true);
    });
    const again = await on(m, () => enableSyncPush(vopts(m)));
    expect(again.status).toBe('already');
    expect(again.warnings.map((w) => w.code)).toContain('W_SYNC_REENABLED');
    await on(m, async () => {
      const db = await storeOf(dbPath);
      for (const flag of ['sync.capture', 'sync.seal', 'sync.push', 'sync.pull'] as const) {
        expect(isSyncFlagOn(db, flag, {})).toBe(true);
      }
    });
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
  });

  /** `cleo sync disable` on the machine's project store. */
  async function operatorDisables(m: Machine): Promise<void> {
    await on(m, async () => {
      const { disableSyncStore } = await import('../nexus-sync-switch.js');
      await disableSyncStore({ scope: 'project', projectRoot: m.root });
    });
  }

  it.each([
    ['a store that never had sync', true],
    ['a store with capture on, before its first cut', false],
  ])('T14911: %s disabled by the operator is kept off by an automatic enable; an explicit one turns it on', async (_label, bare) => {
    const { m, dbPath } = await journalMachine('a', { bare });
    await operatorDisables(m);
    const auto = await on(m, () =>
      enableSyncPush(vopts(m, { allowUnreleased: true, keepDisabled: true })),
    );
    expect(auto.status).toBe('kept-off');
    expect(auto.warnings.map((w) => w.code)).toContain('W_SYNC_DISABLED_KEPT');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(0);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisCutOf(db, STREAM)).toBeUndefined();
      for (const flag of ['sync.push', 'sync.pull'] as const) {
        expect(isSyncFlagOn(db, flag, {})).toBe(false);
      }
    });
    const explicit = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(explicit.status).toBe('enabled');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
  });

  it.each(
    (
      [
        ['not reachable', () => fake.stopStatus(), false],
        ['not visible', () => fake.hideProject(REMOTE_PROJECT), false],
        ['answered without the field', () => {}, true],
      ] as const
    ).flatMap(([label, arrange, starts]) =>
      (['first', 'later'] as const).map((signIn) => ({ label, arrange, starts, signIn })),
    ),
  )('a $signIn sign-in with the hold $label, with the real sync step: only an answer lets a store without another snapshot start (T16381)', async ({
    arrange,
    starts,
    signIn,
  }) => {
    const { m, dbPath } = await journalMachine('a', { bare: true });
    if (signIn === 'first') fs.rmSync(path.join(m.root, '.cleo', 'nexus-link.json'));
    else arrange();
    const result = await on(m, () =>
      runNexusFirstRun({
        ...vopts(m),
        consent: 'unattended',
        deviceId: DEVICE_A,
        cloudBackup: async () => false,
        link: async () => {
          arrange();
          return linkStep(m)();
        },
      }),
    );
    const refused = signIn === 'first' ? 'on-hold' : 'already-linked';
    expect(result.state).toBe(signIn === 'first' && starts ? 'backed-up' : refused);
    expect(result.warnings.filter((w) => w.code === 'W_SYNC_HELD')).toHaveLength(starts ? 0 : 1);
    expect(fake.stream(STREAM).checkpoints.length > 0).toBe(starts);
    expect(fake.projectKeys.has(REMOTE_PROJECT)).toBe(starts);
    await on(m, async () => {
      expect(isSyncFlagOn(await storeOf(dbPath), 'sync.push', {})).toBe(starts);
    });
  });

  it('a sign-in without an answer about a hold is not remembered: the next one starts sync (T16381)', async () => {
    const { m } = await journalMachine('a', { bare: true });
    const signIn = () =>
      on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true, keepDisabled: true })));
    fake.statusFailure = 503;
    expect((await signIn()).status).toBe('kept-off');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(0);
    fake.statusFailure = null;
    expect((await signIn()).status).toBe('enabled');
  });

  it('T14911: a store disabled with a pending cut is kept off: no resumed push, pull stays off', async () => {
    const { m, dbPath } = await journalMachine();
    fake.beforeCheckpoint = {
      deviceId: DEVICE_A,
      run: async () => {
        throw new ApiFail(403, 'E_FORBIDDEN');
      },
    };
    await expect(
      on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))),
    ).rejects.toThrow();
    fake.beforeCheckpoint = null;
    await operatorDisables(m);
    const auto = await on(m, () =>
      enableSyncPush(vopts(m, { allowUnreleased: true, keepDisabled: true })),
    );
    expect(auto.status).toBe('kept-off');
    expect(auto.warnings.map((w) => w.code)).toContain('W_SYNC_DISABLED_KEPT');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(0);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisPending(db, STREAM)).toBe(true);
      expect(isSyncFlagOn(db, 'sync.pull', {})).toBe(false);
    });
    const explicit = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(explicit.status).toBe('resumed');
  });

  it('T14905 follow-up: login and cloud restore leave a store disabled with cleo sync disable off; explicit enable push turns it back on', async () => {
    const { m, dbPath } = await journalMachine('a', { bare: true });
    expect((await on(m, () => enableSyncPush(vopts(m)))).status).toBe('enabled');
    await on(m, async () => {
      const { disableSyncStore } = await import('../nexus-sync-switch.js');
      await disableSyncStore({ scope: 'project', projectRoot: m.root });
    });
    const auto = await on(m, () => enableSyncPush(vopts(m, { keepDisabled: true })));
    expect(auto.status).toBe('kept-off');
    expect(auto.warnings.map((w) => w.code)).toContain('W_SYNC_DISABLED_KEPT');
    expect(auto.warnings.map((w) => w.code)).not.toContain('W_SYNC_REENABLED');
    await on(m, async () => {
      const db = await storeOf(dbPath);
      for (const flag of ['sync.seal', 'sync.push', 'sync.pull'] as const) {
        expect(isSyncFlagOn(db, flag, {})).toBe(false);
      }
    });
    const explicit = await on(m, () => enableSyncPush(vopts(m)));
    expect(explicit.warnings.map((w) => w.code)).toContain('W_SYNC_REENABLED');
    await on(m, async () => {
      const db = await storeOf(dbPath);
      for (const flag of ['sync.seal', 'sync.push', 'sync.pull'] as const) {
        expect(isSyncFlagOn(db, flag, {})).toBe(true);
      }
    });
    // The explicit enable cleared the marker: a later automatic call is not held back.
    const after = await on(m, () => enableSyncPush(vopts(m, { keepDisabled: true })));
    expect(after.warnings.map((w) => w.code)).not.toContain('W_SYNC_DISABLED_KEPT');
  });

  it('cuts the store and pushes a checkpoint/v3 genesis the server accepts; push turns on and the vault steps aside', async () => {
    const { m, dbPath } = await journalMachine();
    const r = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(r.status).toBe('enabled');
    expect(r.baselined).toEqual({ tasks_tasks: 2 });
    const s = fake.stream(STREAM);
    expect(s.checkpoints).toHaveLength(1);
    const cp = s.checkpoints[0];
    expect(cp?.parentCheckpointId).toBeNull();
    expect(manifestVersion(cp?.manifest ?? { schemaVersion: 1, tables: {} })).toBe(3);
    expect(cp?.manifest).toMatchObject({ pending: [], voided: [], revived: [], pruned: {} });
    expect(cp?.manifest.replayPin?.transitions).toEqual([]);
    expect(cp?.manifest.tables['tasks_tasks']?.rows).toBe(2);
    expect(r.snapshot?.checkpointId).toBe(cp?.checkpointId);
    expect(fake.leases.size).toBe(0);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisCutOf(db, STREAM)).toBe(r.cut);
      expect(genesisPending(db, STREAM)).toBe(false);
      expect(isSyncFlagOn(db, 'sync.push', {})).toBe(true);
    });
    // Nothing waits beside the store.
    expect(fs.readdirSync(path.join(m.root, '.cleo', 'sync-genesis'))).toEqual([]);
    // A second run changes nothing; the vault no longer pushes this store.
    expect((await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })))).status).toBe(
      'already',
    );
    // With sync.push released and on, a vault push checkpoints the journal, never a vault delta
    // that would count the store's changes twice (T12999, T13549).
    const cutBefore = await on(m, async () => genesisCutOf(await storeOf(dbPath), STREAM));
    await on(m, () => pushNexusVault(vopts(m)));
    expect(await on(m, async () => genesisCutOf(await storeOf(dbPath), STREAM))).toBe(cutBefore);
    // A store that holds the journal checkpoint but forgot its cut joins it, never with a
    // second genesis (T13312).
    await on(m, async () => {
      (await storeOf(dbPath)).exec("DELETE FROM _sync_meta WHERE key LIKE 'genesis_%'");
    });
    expect((await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    expect(s.checkpoints).toHaveLength(1);
    // A store that never synced with the stream joins it too, keeping its own
    // rows (T13466): a merge join, never a second genesis.
    const { m: other } = await journalMachine('b');
    const second = await on(other, () => enableSyncPush(vopts(other, { allowUnreleased: true })));
    expect(second.status).toBe('joined');
    expect(second.merged).not.toBeNull();
    expect(s.checkpoints).toHaveLength(1);
  });

  it('over a vault head, genesis parents it, and the first journal segment follows the vault delta', async () => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => pushNexusVault(vopts(m)));
    // A captured write the vault pushes as a delta segment (this replica's replicaSeq 0).
    await on(m, async () => {
      const db = await storeOf(dbPath);
      db.exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('T3', 'title T3', 'task', 'pending', 'medium', 'uid-T3', 'fp-T3')",
      );
    });
    const second = await on(m, () => pushNexusVault(vopts(m)));
    expect(second.deltaSegmentSeq).toBe(1);
    const head = fake.stream(STREAM).checkpoints.at(-1);
    const r = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(r.status).toBe('enabled');
    const cp = fake.stream(STREAM).checkpoints.at(-1);
    expect(cp?.parentCheckpointId).toBe(head?.checkpointId);
    expect(manifestVersion(cp?.manifest ?? { schemaVersion: 1, tables: {} })).toBe(3);
    // The replica's last segment on the stream: the vault's delta (0), or the genesis push's own (1).
    const floor = r.deltaSegmentSeq === null ? 0 : 1;
    expect(r.replicaSeqFloor).toBe(floor);
    await on(m, async () => {
      expect(storeHwm(await storeOf(dbPath), m.replicaId)).toEqual({ [STREAM]: floor });
    });
  });

  /** Where a cut saves its bundle and record for `STREAM` (mirrors genesisBundlePaths). */
  function savedGenesisPaths(dbPath: string): { dir: string; bundle: string; meta: string } {
    const dir = path.join(path.dirname(dbPath), 'sync-genesis');
    const name = createHash('sha256').update(STREAM).digest('hex').slice(0, 16);
    return {
      dir,
      bundle: path.join(dir, `${name}.cleobundle.tar.gz`),
      meta: path.join(dir, `${name}.json`),
    };
  }

  it("a takeover abort leaves the new holder's saved bundle and record in place (T13390)", async () => {
    const { m, dbPath } = await journalMachine();
    const saved = savedGenesisPaths(dbPath);
    let holder: ReturnType<typeof holdRestoreMarker> | undefined;
    exportHooks.afterExport = (out) => {
      if (!out.includes('sync-genesis')) return;
      exportHooks.afterExport = null;
      // A second genesis run takes the marker over and saves its own bundle at the same paths.
      holder = holdRestoreMarker(dbPath, 'genesis');
      fs.mkdirSync(saved.dir, { recursive: true });
      fs.writeFileSync(saved.bundle, 'holder bundle');
      fs.writeFileSync(saved.meta, 'holder record');
    };
    try {
      const err = await failure(on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))));
      expect(err.message).toMatch(/E_SYNC_GENESIS_MARKER_LOST: another process took over/);
      expect(fs.readFileSync(saved.bundle, 'utf8')).toBe('holder bundle');
      expect(fs.readFileSync(saved.meta, 'utf8')).toBe('holder record');
      await on(m, async () => {
        expect(genesisPending(await storeOf(dbPath), STREAM)).toBe(true);
      });
    } finally {
      exportHooks.afterExport = null;
      holder?.release();
    }
  });

  it('an abort on our own expired marker still removes what it saved (T13390)', async () => {
    const { m, dbPath } = await journalMachine();
    const saved = savedGenesisPaths(dbPath);
    const realNow = Date.now;
    exportHooks.afterExport = (out) => {
      if (!out.includes('sync-genesis')) return;
      exportHooks.afterExport = null;
      fs.mkdirSync(saved.dir, { recursive: true });
      fs.writeFileSync(saved.bundle, 'stale bundle');
      fs.writeFileSync(saved.meta, 'stale record');
      const late = realNow() + RESTORE_MARKER_MAX_AGE_MS + 1_000;
      vi.spyOn(Date, 'now').mockImplementation(() => late);
    };
    try {
      const err = await failure(on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))));
      expect(err.message).toMatch(/E_SYNC_GENESIS_MARKER_LOST: the genesis marker went stale/);
    } finally {
      exportHooks.afterExport = null;
      vi.restoreAllMocks();
    }
    expect(fs.existsSync(saved.bundle)).toBe(false);
    expect(fs.existsSync(saved.meta)).toBe(false);
  });

  it('a checkpoint push that fails after the cut keeps the bundle and resumes without a second cut', async () => {
    const { m, dbPath } = await journalMachine();
    fake.beforeCheckpoint = {
      deviceId: DEVICE_A,
      run: async () => {
        throw new ApiFail(403, 'E_FORBIDDEN');
      },
    };
    await expect(
      on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))),
    ).rejects.toThrow();
    expect(fake.leases.size).toBe(0);
    const cut = await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisPending(db, STREAM)).toBe(true);
      return genesisCutOf(db, STREAM);
    });
    expect(cut).toBeDefined();
    expect(fs.readdirSync(path.join(m.root, '.cleo', 'sync-genesis')).sort()).toHaveLength(2);
    // Cut but not yet checkpointed: the vault must not push this store's changes as a delta either.
    // With sync.push on, a vault push would checkpoint the journal; the stream has no journal
    // checkpoint yet, so it is refused and writes nothing (T12999, T13549).
    const vault = await failure(on(m, () => pushNexusVault(vopts(m))));
    expect(vault.code).toBe('E_NEXUS_VAULT_REFUSED');
    expect(vault.message).toContain('is not a journal checkpoint');
    expect(fake.stream(STREAM).checkpoints).toHaveLength(0);
    // A write after the cut: it is not in the saved bundle, and stays for the journal.
    await on(m, async () => {
      const db = await storeOf(dbPath);
      db.exec("UPDATE tasks_tasks SET title = 'after the cut' WHERE id = 'T1'");
    });
    const r = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(r.status).toBe('resumed');
    expect(r.cut).toBe(cut);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisCutOf(db, STREAM)).toBe(cut);
      expect(genesisPending(db, STREAM)).toBe(false);
      expect(
        (
          db.prepare("SELECT count(*) AS n FROM _sync_capture WHERE state = 'live'").get() as {
            n: number;
          }
        ).n,
      ).toBeGreaterThan(0);
    });
  });

  async function knownBlobBeforeGenesis() {
    const { m, dbPath } = await journalMachine();
    const body = '# known-before-genesis document\n';
    const sha = sha256Hex(Buffer.from(body));
    const oldPath = path.join(m.root, '.cleo', 'blobs', 'blobs', sha);
    const newBody = '# unrelated new file\n';
    const newPath = path.join(m.root, '.cleo', 'blobs', 'blobs', sha256Hex(Buffer.from(newBody)));
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, body);
    await on(m, async () => {
      (await storeOf(dbPath)).exec(
        `INSERT INTO docs_attachments (id, sha256, attachment_json, ref_count, slug, type)
           VALUES ('doc-before', '${sha}', '{"kind":"blob","mime":"text/markdown","sha256":"${sha}"}', 0, 'before-genesis', 'note')`,
      );
    });
    await on(m, () => pushNexusVault(vopts(m)));
    const prior = m.state.stream(API, USER, STREAM, m.root);
    if (!prior?.lastCheckpointId || !prior.files) throw new Error('missing known prior snapshot');
    expect(prior.files[`blobs/blobs/${sha}`]).toBe(sha.slice(0, 32));
    return { m, dbPath, body, sha, oldPath, newBody, newPath, prior };
  }

  it('T16798: fresh genesis refuses known referenced loss and rolls the cut back', async () => {
    const { m, dbPath, sha, oldPath, newPath, newBody, prior } = await knownBlobBeforeGenesis();
    fs.unlinkSync(oldPath);
    fs.writeFileSync(newPath, newBody);
    const refused = await failure(on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
    expect(refused.message).toContain(sha);
    expect(fake.stream(STREAM).checkpoints.at(-1)?.checkpointId).toBe(prior.lastCheckpointId);
    expect(fake.leases.size).toBe(0);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisCutOf(db, STREAM)).toBeUndefined();
      expect(genesisPending(db, STREAM)).toBe(false);
    });
    const saved = savedGenesisPaths(dbPath);
    expect(fs.existsSync(saved.bundle)).toBe(false);
    expect(fs.existsSync(saved.meta)).toBe(false);
    expect(fs.readFileSync(newPath, 'utf8')).toBe(newBody);
  });

  it('T16798: resume checks the exact older saved cut, not the repaired live DB or files', async () => {
    const { m, dbPath, body, sha, oldPath, newPath, newBody, prior } =
      await knownBlobBeforeGenesis();
    fs.unlinkSync(oldPath);
    fs.writeFileSync(newPath, newBody);
    // Simulate the older client's inventory-blind cut, then an interrupted upload.
    // Only the synthetic state omits prior files; the preserved snapshot is real.
    // This CLEO would read the list from that snapshot, so its bytes are away meanwhile.
    const head = fake.stream(STREAM).checkpoints.at(-1);
    const headBlob = fake.blobs.get(head?.blobSha256 ?? '');
    if (!headBlob) throw new Error('fixture: no snapshot bytes');
    const headBytes = headBlob.bytes;
    headBlob.bytes = null;
    m.state.saveStream(API, USER, STREAM, m.root, {
      lastCheckpointId: prior.lastCheckpointId ?? '',
      lastCoversSeq: prior.lastCoversSeq,
    });
    fake.beforeCheckpoint = {
      deviceId: DEVICE_A,
      run: async () => {
        throw new ApiFail(403, 'E_FORBIDDEN');
      },
    };
    await expect(
      on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))),
    ).rejects.toThrow();
    headBlob.bytes = headBytes;
    const cut = await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisPending(db, STREAM)).toBe(true);
      return genesisCutOf(db, STREAM);
    });
    const saved = savedGenesisPaths(dbPath);
    const bundle = fs.readFileSync(saved.bundle);
    const meta = fs.readFileSync(saved.meta);
    const record = JSON.parse(meta.toString('utf8')) as { files: Record<string, string> };
    expect(record.files[`blobs/blobs/${sha}`]).toBeUndefined();
    expect(record.files[`blobs/blobs/${sha256Hex(Buffer.from(newBody))}`]).toBeDefined();

    m.state.saveStream(API, USER, STREAM, m.root, {
      lastCheckpointId: prior.lastCheckpointId ?? '',
      lastCoversSeq: prior.lastCoversSeq,
      files: prior.files,
    });
    // Repair the live bytes after the cut. The saved archive is still missing
    // the bytes, so checking the live project would falsely permit it.
    fs.writeFileSync(oldPath, body);
    const activity = fake.activity.length;
    const blobCount = fake.blobs.size;
    const refused = await failure(on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
    expect(refused.message).toContain(sha);
    expect(fake.activity.slice(activity).some((e) => e.action === 'lease.acquire')).toBe(false);
    expect(fake.blobs.size).toBe(blobCount);
    expect(fake.stream(STREAM).checkpoints.at(-1)?.checkpointId).toBe(prior.lastCheckpointId);
    expect(fs.readFileSync(saved.bundle)).toEqual(bundle);
    expect(fs.readFileSync(saved.meta)).toEqual(meta);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisCutOf(db, STREAM)).toBe(cut);
      expect(genesisPending(db, STREAM)).toBe(true);
    });
    expect(fs.readFileSync(oldPath, 'utf8')).toBe(body);
    expect(fs.readFileSync(newPath, 'utf8')).toBe(newBody);
  });

  it('T16798: a successor saved cut replaced during lease acquisition is not updated or uploaded', async () => {
    const { m, dbPath, prior } = await knownBlobBeforeGenesis();
    fake.beforeCheckpoint = {
      deviceId: DEVICE_A,
      run: async () => {
        throw new ApiFail(403, 'E_FORBIDDEN');
      },
    };
    await expect(
      on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))),
    ).rejects.toThrow();
    const saved = savedGenesisPaths(dbPath);
    const original = fs.readFileSync(saved.bundle);
    const successorBundle = Buffer.concat([original, Buffer.from('new generation')]);
    const successorMeta =
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(saved.meta, 'utf8')),
        checkpointIds: [],
      }) + '\n';
    fake.beforeLease = {
      deviceId: DEVICE_A,
      run: async () => {
        fs.writeFileSync(saved.bundle + '.new', successorBundle);
        fs.renameSync(saved.bundle + '.new', saved.bundle);
        fs.writeFileSync(saved.meta + '.new', successorMeta);
        fs.renameSync(saved.meta + '.new', saved.meta);
      },
    };
    const previousBlobs = fake.blobs.size;
    const activity = fake.activity.length;
    const refused = await failure(on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))));
    expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
    expect(refused.message).toContain('changed while being checked');
    expect(fake.activity.slice(activity).some((e) => e.action === 'lease.acquire')).toBe(true);
    expect(fake.leases.size).toBe(0);
    expect(fake.blobs.size).toBe(previousBlobs);
    expect(fake.stream(STREAM).checkpoints.at(-1)?.checkpointId).toBe(prior.lastCheckpointId);
    expect(fs.readFileSync(saved.bundle)).toEqual(successorBundle);
    expect(fs.readFileSync(saved.meta, 'utf8')).toBe(successorMeta);
    await on(m, async () => {
      expect(genesisPending(await storeOf(dbPath), STREAM)).toBe(true);
    });
  });

  it.each([
    'delete-reference',
    'verified-keep',
  ] as const)('T16798: resume permits a valid saved cut with %s', async (intent) => {
    const { m, dbPath, body, sha, oldPath, newPath, newBody } = await knownBlobBeforeGenesis();
    fs.unlinkSync(oldPath);
    fs.writeFileSync(newPath, newBody);
    if (intent === 'delete-reference') {
      await on(m, async () => {
        (await storeOf(dbPath)).exec("DELETE FROM docs_attachments WHERE id = 'doc-before'");
      });
    } else {
      const keep = path.join(m.root, '.cleo', 'attachments', 'keep', sha.slice(0, 2), sha.slice(2));
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.writeFileSync(keep, body);
    }
    fake.beforeCheckpoint = {
      deviceId: DEVICE_A,
      run: async () => {
        throw new ApiFail(403, 'E_FORBIDDEN');
      },
    };
    await expect(
      on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))),
    ).rejects.toThrow();
    const cut = await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisPending(db, STREAM)).toBe(true);
      return genesisCutOf(db, STREAM);
    });
    const resumed = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(resumed.status).toBe('resumed');
    expect(resumed.cut).toBe(cut);
    expect(fake.leases.size).toBe(0);
  });

  /** The bytes of the newest snapshot, gone from the server until the returned function runs. */
  function takeHeadAway(): () => void {
    const blob = fake.blobs.get(fake.stream(STREAM).checkpoints.at(-1)?.blobSha256 ?? '');
    if (!blob) throw new Error('fixture: no snapshot bytes');
    const { bytes } = blob;
    blob.bytes = null;
    return () => {
      blob.bytes = bytes;
    };
  }

  /** A first cut whose upload fails, so it stays saved for the next run. */
  async function interruptedCut(m: Machine): Promise<void> {
    fake.beforeCheckpoint = {
      deviceId: DEVICE_A,
      run: async () => {
        throw new ApiFail(403, 'E_FORBIDDEN');
      },
    };
    await expect(on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })))).rejects.toThrow(
      'E_FORBIDDEN',
    );
  }

  /** As an older CLEO saved a cut: without a word about missing files. */
  function asOlderCleo(meta: string): void {
    const { missing: _m, compared: _c, ...older } = JSON.parse(fs.readFileSync(meta, 'utf8'));
    fs.writeFileSync(meta, `${JSON.stringify(older)}\n`);
  }

  it.each([
    'this CLEO',
    'an older CLEO',
  ] as const)('T16798: a resumed cut of %s says what its snapshot lacks', async (cutBy) => {
    const { m, dbPath } = await knownBlobBeforeGenesis();
    const note = path.join(m.root, '.cleo', 'notes', 'n1.md');
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, 'a note\n');
    await on(m, () => pushNexusVault(vopts(m)));
    fs.unlinkSync(note);
    await interruptedCut(m);
    const saved = savedGenesisPaths(dbPath);
    expect(JSON.parse(fs.readFileSync(saved.meta, 'utf8'))).toMatchObject({
      missing: { files: ['notes/n1.md'] },
      compared: true,
    });
    if (cutBy === 'an older CLEO') asOlderCleo(saved.meta);
    const resumed = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(resumed.status).toBe('resumed');
    expect(m.state.stream(API, USER, STREAM, m.root)?.missing?.files).toEqual(['notes/n1.md']);
  });

  it.each([
    'this CLEO',
    'an older CLEO',
  ] as const)('T16798: a cut of %s that was not compared is compared when it resumes, and a new cut is the way out', async (cutBy) => {
    const { m, dbPath, body, sha, oldPath, prior } = await knownBlobBeforeGenesis();
    fs.unlinkSync(oldPath);
    m.state.saveStream(API, USER, STREAM, m.root, {
      lastCheckpointId: prior.lastCheckpointId ?? '',
      lastCoversSeq: prior.lastCoversSeq,
    });
    const bringBack = takeHeadAway();
    await interruptedCut(m);
    const saved = savedGenesisPaths(dbPath);
    // "Nobody compared" is not "nothing is missing".
    expect(JSON.parse(fs.readFileSync(saved.meta, 'utf8'))).toMatchObject({
      missing: { unproven: [`blobs/blobs/${sha}`] },
      compared: false,
    });
    if (cutBy === 'an older CLEO') asOlderCleo(saved.meta);
    bringBack();
    const activity = fake.activity.length;
    const resume = () => on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));

    // The list cannot be read now: no upload, and the cut waits.
    fake.failDownloads = 2;
    expect((await failure(resume())).message).toContain('could not read it now');

    fs.writeFileSync(oldPath, body);
    const refused = await failure(resume());
    expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
    expect(refused.message).toContain(sha);
    expect(fake.activity.slice(activity).some((e) => e.action === 'lease.acquire')).toBe(false);
    expect(fake.stream(STREAM).checkpoints.at(-1)?.checkpointId).toBe(prior.lastCheckpointId);

    // The way the message names.
    expect(refused.fix).toContain(saved.bundle);
    expect(refused.fix).toContain(saved.meta);
    expect(refused.fix).toContain('cleo sync enable push');
    await on(m, async () => {
      (await storeOf(dbPath)).exec("UPDATE tasks_tasks SET title = 'since' WHERE id = 'T1'");
    });
    for (const file of [saved.bundle, saved.meta])
      fs.renameSync(file, path.join(m.root, path.basename(file)));
    await resume();
    const state = m.state.stream(API, USER, STREAM, m.root);
    expect(state?.files?.[`blobs/blobs/${sha}`]).toBe(sha.slice(0, 32));
    expect(state?.missing).toBeUndefined();
    await on(m, async () => {
      expect(genesisPending(await storeOf(dbPath), STREAM)).toBe(false);
    });
  });

  it('T16798: a cut resumes although the last snapshot is gone for good, and names its documents without bytes', async () => {
    const { m, sha, oldPath, prior } = await knownBlobBeforeGenesis();
    fs.unlinkSync(oldPath);
    m.state.saveStream(API, USER, STREAM, m.root, {
      lastCheckpointId: prior.lastCheckpointId ?? '',
      lastCoversSeq: prior.lastCoversSeq,
    });
    takeHeadAway();
    await interruptedCut(m);
    const resumed = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(resumed.status).toBe('resumed');
    expect(resumed.warnings.map((w) => w.code)).toContain('W_NEXUS_FILES_NOT_COMPARED');
    expect(m.state.stream(API, USER, STREAM, m.root)?.missing?.unproven).toEqual([
      `blobs/blobs/${sha}`,
    ]);
  });

  it('a cut that crashed before its bundle was saved is snapshotted at that cut and pushed (T13301)', async () => {
    const { m, dbPath } = await journalMachine();
    const crashed = await on(m, async () =>
      cutGenesis(await storeOf(dbPath), {
        scope: 'project',
        stream: STREAM,
        env: {},
        allowUnreleased: true,
      }),
    );
    expect(crashed.cut).not.toBeNull();
    const r = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(r).toMatchObject({ status: 'resumed', cut: crashed.cut });
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
    await on(m, async () => {
      expect(genesisPending(await storeOf(dbPath), STREAM)).toBe(false);
    });
  });

  it('a genesis the server stored before the process died is adopted on the next run, never cut twice (T13302)', async () => {
    const { m, dbPath } = await journalMachine();
    // The process dies after the server stored the checkpoint, before it cleared genesis_pending:
    // the bundle and its record (with the uploaded checkpoint id) stay beside the store.
    const dir = path.join(m.root, '.cleo', 'sync-genesis');
    let keptFiles: Array<{ name: string; bytes: Buffer }> = [];
    fake.afterCheckpoint = {
      deviceId: DEVICE_A,
      run: async () => {
        keptFiles = fs
          .readdirSync(dir)
          .map((name) => ({ name, bytes: fs.readFileSync(path.join(dir, name)) }));
      },
    };
    const first = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    for (const f of keptFiles) fs.writeFileSync(path.join(dir, f.name), f.bytes);
    expect(keptFiles).toHaveLength(2);
    // Then a local write, and genesis_pending still set.
    await on(m, async () => {
      const db = await storeOf(dbPath);
      db.prepare(
        "INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, 'x') ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      ).run(`genesis_pending:${STREAM}`, String(first.cut));
      db.exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('T9', 'title T9', 'task', 'pending', 'medium', 'uid-T9', 'fp-T9')",
      );
    });
    const r = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    expect(r).toMatchObject({ status: 'resumed', cut: first.cut });
    expect(r.snapshot?.checkpointId).toBe(first.snapshot?.checkpointId);
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(genesisCutOf(db, STREAM)).toBe(first.cut);
      expect(genesisPending(db, STREAM)).toBe(false);
    });
  });

  it("S4-2: after genesis, a local write is sealed, packed and pushed as this replica's next segment; a rerun sends nothing", async () => {
    const { m, dbPath } = await journalMachine();
    const enabled = await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    await on(m, async () => {
      (await storeOf(dbPath)).exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('T5', 'title T5', 'task', 'pending', 'medium', 'uid-T5', 'fp-T5')",
      );
    });
    const before = fake.stream(STREAM).segments.length;
    const r = await on(m, () => pushSyncStream(vopts(m, { allowUnreleased: true })));
    expect(r).toMatchObject({
      refused: null,
      clockAhead: false,
      built: 1,
      pushed: 1,
      duplicates: 0,
    });
    const s = fake.stream(STREAM);
    expect(s.segments).toHaveLength(before + 1);
    const seg = s.segments.at(-1);
    expect(seg?.replicaId).toBe(m.replicaId);
    expect(seg?.replicaSeq).toBe((enabled.replicaSeqFloor ?? -1) + 1);
    expect(seg?.txnDeltas).toEqual([
      { txn: 0, deltas: { tasks_tasks: { created: 1, deleted: 0 } } },
    ]);
    expect(r.lastServerSeq).toBe(seg?.seq);
    const again = await on(m, () => pushSyncStream(vopts(m, { allowUnreleased: true })));
    expect(again).toMatchObject({ built: 0, pushed: 0 });
    expect(s.segments).toHaveLength(before + 1);
  });

  it('S4-2: a store bound to another replica than the link names is refused, nothing sealed or sent (T13304)', async () => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    await on(m, async () => {
      (await storeOf(dbPath)).exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('T7', 'title T7', 'task', 'pending', 'medium', 'uid-T7', 'fp-T7')",
      );
    });
    const segments = fake.stream(STREAM).segments.length;
    const bound = m.replicaId;
    m.replicaId = REPLICA_A; // relinked: the stream now knows this store as another replica
    link(m);
    const refused = await failure(on(m, () => pushSyncStream(vopts(m, { allowUnreleased: true }))));
    expect(refused.code).toBe('E_NEXUS_SYNC_REFUSED');
    expect(refused.message).toContain(bound);
    expect(fake.stream(STREAM).segments).toHaveLength(segments);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect(
        (
          db.prepare("SELECT count(*) AS n FROM _sync_capture WHERE state = 'live'").get() as {
            n: number;
          }
        ).n,
      ).toBeGreaterThan(0);
      expect(
        (
          db.prepare("SELECT count(*) AS n FROM _sync_txn WHERE state = 'sealed'").get() as {
            n: number;
          }
        ).n,
      ).toBe(0);
    });
  });

  it('S5-1: pull starts after the genesis checkpoint, verifies and stages the own echo, and sequences it', async () => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    await on(m, async () => {
      (await storeOf(dbPath)).exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('T8', 'title T8', 'task', 'pending', 'medium', 'uid-T8', 'fp-T8')",
      );
    });
    const pushed = await on(m, () => pushSyncStream(vopts(m, { allowUnreleased: true })));
    expect(pushed.pushed).toBe(1);
    await on(m, async () => {
      setSyncFlag(await storeOf(dbPath), 'sync.pull', true, { allowUnreleased: true });
    });
    const pulled = await on(m, () => pullSyncStream(vopts(m)));
    expect(pulled).toMatchObject({ segments: 1, staged: 1, redelivered: 0, vaultDeltas: 0 });
    expect(pulled.after).toBe(pushed.lastServerSeq);
    expect(pulled.apply?.applied).toBe(1);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      // The own echo was sequenced (§3.5): its transaction is no longer unsequenced.
      expect(
        (db.prepare('SELECT count(*) AS n FROM _sync_sequenced').get() as { n: number }).n,
      ).toBe(1);
    });
    const again = await on(m, () => pullSyncStream(vopts(m)));
    expect(again).toMatchObject({ segments: 0, staged: 0 });
  });

  it('C-1: cloud sync seals, pushes, pulls and applies the stream in one call; a rerun does nothing', async () => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    await on(m, async () => {
      const db = await storeOf(dbPath);
      setSyncFlag(db, 'sync.pull', true, { allowUnreleased: true });
      db.exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('C1', 'title C1', 'task', 'pending', 'medium', 'uid-C1', 'fp-C1')",
      );
    });
    process.env['CLEO_NEXUS_API_URL'] = API;
    const { projectSyncHint, recordProjectSync } = await import('../project-sync-receipt.js');
    const hint = () =>
      on(m, async () => (await projectSyncHint(m.root, await storeOf(dbPath))).text);
    expect(await hint()).toContain('Last sync unknown. Last transfer unknown.');
    const r = await on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));
    expect(r.streams).toHaveLength(1);
    expect(r.streams[0]).toMatchObject({
      scope: 'project',
      streamId: STREAM,
      status: 'synced',
      refused: null,
      sealed: 1,
      sent: 1,
      received: 1,
      staged: 1,
      applied: 1,
      held: 0,
      conflicts: 0,
    });
    expect(r.streams[0]?.after).toBe(r.streams[0]?.head);
    expect(await hint()).toContain('Last sync 0m ago. Last transfer 0m ago.');
    const dir = path.join(m.home, 'cache', 'project-sync');
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    const stamp = path.join(dir, files[0]!);
    // A legacy transfer receipt is evidence of a successful sync, too.
    const at = new Date(Date.now() - 3_600_000).toISOString();
    fs.writeFileSync(stamp, at);
    const saved = await on(m, async () => projectSyncHint(m.root, await storeOf(dbPath)));
    expect(saved.key).toContain(at);
    expect(saved.text).toContain('Last sync 60m ago. Last transfer 60m ago.');
    expect(saved.ageReserve).toBe(20);
    const stream = r.streams[0]!;
    for (const gap of [
      { held: 1 },
      { conflicts: 1 },
      { skipped: ['push'] },
      { after: null, head: null },
      { after: 0, head: 1 },
      { status: 'failed' as const },
      { scope: 'global' as const },
    ]) {
      await on(m, () =>
        recordProjectSync({ ...stream, sent: 0, received: 0, ...gap }, API, dbPath, m.replicaId),
      );
    }
    expect(await hint()).toBe(saved.text);
    const again = await on(m, () =>
      cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })),
    );
    expect(again.streams[0]).toMatchObject({ status: 'synced', sealed: 0, sent: 0, received: 0 });
    expect(fs.readFileSync(stamp, 'utf8')).toBe(at);
    const idle = await on(m, async () => projectSyncHint(m.root, await storeOf(dbPath)));
    expect(idle.key).not.toBe(saved.key);
    expect(idle.text).toContain('Last sync 0m ago. Last transfer 60m ago.');
    expect(idle.ageReserve).toBe(21);
    // A later transfer advances both clocks. Future dates cannot certify a check.
    fs.writeFileSync(stamp, new Date().toISOString());
    expect(await hint()).toContain('Last sync 0m ago. Last transfer 0m ago.');
    fs.writeFileSync(stamp, new Date(Date.now() + 3_600_000).toISOString());
    expect(await hint()).toContain('Last sync 0m ago. Last transfer unknown.');
    link({ ...m, replicaId: REPLICA_B });
    expect(await hint()).toContain('Replica mismatch');
    link(m);
    fs.writeFileSync(stamp, 'invalid');
    expect(await hint()).toContain('Last sync 0m ago. Last transfer unknown.');
  });

  it('caps checkpoint apply and refuses to snapshot past deferred transactions (T15193)', async () => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    await on(m, async () => {
      setSyncFlag(await storeOf(dbPath), 'sync.pull', true, { allowUnreleased: true });
    });
    const pull = journalPull.pullStream;
    const spy = vi.spyOn(journalPull, 'pullStream').mockImplementationOnce(async (db, opts) => {
      const report = await pull(db, opts);
      if (!report.apply) throw new Error('expected an apply report');
      return { ...report, apply: { ...report.apply, deferred: 1 } };
    });
    try {
      const err = await failure(on(m, () => pushNexusVault(vopts(m))));
      expect(spy.mock.calls[0]?.[1].apply?.budgetMs).toBe(30_000);
      expect(err.code).toBe('E_NEXUS_SYNC_REFUSED');
      expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('C-1: a synced stream with held changes or open conflicts carries a warning, also when an earlier sync left them (T16336)', async () => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    const sync = () =>
      on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));
    const unsettled = (r: { warnings: { code: string; message: string }[] }) =>
      r.warnings.filter((w) => w.code === 'W_NEXUS_SYNC_UNSETTLED').map((w) => w.message);
    const clean = await sync();
    expect(clean.streams[0]).toMatchObject({ status: 'synced', held: 0, openConflicts: 0 });
    expect(unsettled(clean)).toEqual([]);
    await on(m, async () => {
      (await storeOf(dbPath))
        .prepare(
          `INSERT INTO _sync_conflict (stream, seq, txn_idx, op_idx, kind, tbl, uid, columns_json, resolution, op_hlc, origin, created_at)
             VALUES (?, 1, 0, 0, 'divergent', 'tasks_tasks', 'uid-C1', '["title"]', 'local', 'h', 'r', '2026-12-28T00:00:00.000Z')`,
        )
        .run(STREAM);
    });
    const left = await sync();
    expect(left.streams[0]).toMatchObject({ status: 'synced', conflicts: 0, openConflicts: 1 });
    expect(unsettled(left)).toEqual([expect.stringContaining('1 open conflict(s)')]);
    const stream = { ...left.streams[0]!, held: 2, openConflicts: 0 };
    expect(unsettledWarnings([stream])[0]?.message).toContain('2 received transaction(s)');
    expect(unsettledWarnings([{ ...stream, status: 'refused' }])).toEqual([]);
  });

  it('C-1: a sync while another holds the machine sync lock is refused busy, and runs once it is free (T15192)', async () => {
    const { m } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    const lockFile = path.join(m.home, 'cloud-sync.lock');
    fs.writeFileSync(lockFile, '', { flag: 'a' });
    const release = await acquireLock(lockFile, { retries: 0 });
    try {
      const busy = await failure(
        on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true }))),
      );
      expect(busy.code).toBe('E_NEXUS_VAULT_STORE_BUSY');
    } finally {
      await release();
    }
    const r = await on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));
    expect(r.streams).toHaveLength(1);
  });

  it('C-1: an interrupted sync resumes on the next run with nothing sent or applied twice', async () => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    await on(m, async () => {
      const db = await storeOf(dbPath);
      setSyncFlag(db, 'sync.pull', true, { allowUnreleased: true });
      db.exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('C2', 'title C2', 'task', 'pending', 'medium', 'uid-C2', 'fp-C2')",
      );
    });
    fake.beforeSegment = {
      deviceId: DEVICE_A,
      run: async () => {
        throw new ApiFail(403, 'E_FORBIDDEN');
      },
    };
    // The failure is this stream's, reported, never thrown: every other stream still syncs.
    const failed = await on(m, () => cloudSync(vopts(m, { allowUnreleased: true })));
    expect(failed.streams.map((x) => x.scope)).toEqual(['project', 'global']);
    expect(failed.streams[0]).toMatchObject({ status: 'failed', sent: 0 });
    expect(failed.streams[0]?.refused).toMatch(/E_FORBIDDEN/);
    const before = fake.stream(STREAM).segments.length;
    const r = await on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));
    expect(r.streams[0]).toMatchObject({
      status: 'synced',
      built: 0,
      sent: 1,
      received: 1,
      applied: 1,
    });
    expect(fake.stream(STREAM).segments).toHaveLength(before + 1);
    await on(m, async () => {
      const db = await storeOf(dbPath);
      expect((db.prepare('SELECT count(*) AS n FROM _sync_inbox').get() as { n: number }).n).toBe(
        1,
      );
      expect(
        (db.prepare("SELECT count(*) AS n FROM tasks_tasks WHERE id = 'C2'").get() as { n: number })
          .n,
      ).toBe(1);
    });
  });

  it.each([
    'plan-required',
    'plan-lapsed',
  ])('C-1: a push refused with %s still pulls, and the change goes out later (T16225)', async (reason) => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    const add = (id: string) =>
      on(m, async () => {
        (await storeOf(dbPath)).exec(
          `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('${id}', 'title ${id}', 'task', 'pending', 'medium', 'uid-${id}', 'fp-${id}')`,
        );
      });
    // One segment waits on the stream: it was pushed while pull was off.
    await add('P1');
    await on(m, () => pushSyncStream(vopts(m, { allowUnreleased: true })));
    await on(m, async () =>
      setSyncFlag(await storeOf(dbPath), 'sync.pull', true, { allowUnreleased: true }),
    );
    await add('P2');
    const before = fake.stream(STREAM).segments.length;
    fake.beforeSegment = {
      deviceId: DEVICE_A,
      run: async () => {
        throw new ApiFail(
          403,
          'E_FORBIDDEN',
          { reason, fix: { text: 'Open Settings, Billing.', command: 'cleo cloud sync' } },
          'No running plan.',
        );
      },
    };
    const sync = () =>
      on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));
    const refused = await sync();
    expect(refused.streams[0]).toMatchObject({
      status: 'refused',
      refused: 'No running plan. Open Settings, Billing.',
      sent: 0,
      received: 1,
      staged: 1,
      applied: 1,
    });
    expect(fake.stream(STREAM).segments).toHaveLength(before);
    expect((await sync()).streams[0]).toMatchObject({
      status: 'synced',
      built: 0,
      sent: 1,
      received: 1,
    });
    expect(fake.stream(STREAM).segments).toHaveLength(before + 1);
  });

  describe('a project on hold in Cleo Nexus (T16382)', () => {
    const HELD = { held: true, reason: 'repair', since: NOW };
    const LINE = `Sync of this project is on hold in Cleo Nexus since ${NOW.slice(0, 10)}: project repair.`;
    const KEPT = `${LINE} 1 change stays on this computer and is sent when the hold ends. Changes from other devices still arrive.`;
    const uploads = () =>
      fake.writes.filter((w) => /segments|checkpoints|blobs|attachments/.test(w)).length;
    const add = (m: Machine, dbPath: string, id: string) =>
      on(m, async () => {
        (await storeOf(dbPath)).exec(
          `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('${id}', 'title ${id}', 'task', 'pending', 'medium', 'uid-${id}', 'fp-${id}')`,
        );
      });
    const sync = (m: Machine) =>
      on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));

    /** A syncing store with one segment waiting on the stream and one change of its own unsent. */
    async function syncing(): Promise<{ m: Machine; dbPath: string }> {
      const { m, dbPath } = await journalMachine();
      await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
      await add(m, dbPath, 'H1');
      await on(m, () => pushSyncStream(vopts(m, { allowUnreleased: true })));
      await on(m, async () =>
        setSyncFlag(await storeOf(dbPath), 'sync.pull', true, { allowUnreleased: true }),
      );
      await add(m, dbPath, 'H2');
      return { m, dbPath };
    }

    it('sends nothing, still pulls, says one same line everywhere, and goes on once released', async () => {
      const { m, dbPath } = await syncing();
      const sent = uploads();
      fake.syncHold = HELD;
      expect((await sync(m)).streams[0]).toMatchObject({
        status: 'refused',
        refused: KEPT,
        refusedKind: 'held',
        sent: 0,
        received: 1,
        applied: 1,
      });
      expect((await sync(m)).streams[0]).toMatchObject({ refused: KEPT, refusedKind: 'held' });
      const snapshot = await failure(
        on(m, () => pushNexusVault(vopts(m, { scope: 'project', allowUnreleased: true }))),
      );
      expect(snapshot).toMatchObject({ code: 'E_NEXUS_SYNC_REFUSED', message: KEPT });
      expect(snapshot.fix).not.toMatch(/login|cloud sync|again/);
      expect(uploads()).toBe(sent);

      process.env['CLEO_NEXUS_API_URL'] = API;
      const { projectSyncHint } = await import('../project-sync-receipt.js');
      const { getNexusCloudStatus } = await import('../nexus-cloud-status.js');
      const hint = () =>
        on(m, async () => (await projectSyncHint(m.root, await storeOf(dbPath))).text);
      const holdsInStatus = async () =>
        (await on(m, () => getNexusCloudStatus(vopts(m)))).warnings
          .filter((w) => w.code === 'W_SYNC_HELD')
          .map((w) => w.message);
      expect(await hint()).toBe(KEPT);
      expect(await holdsInStatus()).toEqual([KEPT]);

      fake.syncHold = { held: false };
      expect(await holdsInStatus()).toEqual([]);
      expect((await sync(m)).streams[0]).toMatchObject({ status: 'synced', sent: 1 });
      expect(await hint()).not.toContain('on hold');
    });

    it('a hold set during the push is remembered, also when the server then says nothing about holds', async () => {
      const { m } = await syncing();
      fake.syncHold = null;
      fake.beforeSegment = {
        deviceId: DEVICE_A,
        run: async () => {
          throw new ApiFail(403, 'E_FORBIDDEN', {
            reason: 'sync-held',
            holdReason: 'repair',
            since: NOW,
          });
        },
      };
      const before = fake.stream(STREAM).segments.length;
      const refused = { status: 'refused', refused: KEPT, refusedKind: 'held', sent: 0 };
      expect((await sync(m)).streams[0]).toMatchObject({ ...refused, received: 1 });
      const sent = uploads();
      fake.syncHold = undefined;
      expect((await sync(m)).streams[0]).toMatchObject(refused);
      expect(uploads()).toBe(sent);
      expect(fake.stream(STREAM).segments).toHaveLength(before);
      fake.syncHold = null;
      expect((await sync(m)).streams[0]).toMatchObject({ status: 'synced', sent: 1 });
    });

    describe('cleo cloud repair (T16391)', () => {
      const root = (m: Machine) => vopts(m, { allowUnreleased: true });
      const repairFile = (m: Machine) => {
        const dir = path.join(m.home, 'cache', 'repair-hold');
        const names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
        return names[0] === undefined ? null : path.join(dir, names[0]);
      };
      const start = async (m: Machine) => {
        const { startCloudRepair } = await import('../nexus-repair-hold.js');
        return on(m, () => startCloudRepair(root(m)));
      };
      const finish = async (m: Machine) => {
        const { finishCloudRepair } = await import('../nexus-repair-hold.js');
        return on(m, () => finishCloudRepair(root(m)));
      };
      const ids = () => new Set(fake.holdIds.map((h) => h.holdId));
      /** A document body the repair has to put on the stream. */
      const addDocBody = async (m: Machine, dbPath: string) => {
        const sha = sha256Hex(Buffer.from('repaired doc'));
        await on(m, async () => {
          (await storeOf(dbPath)).exec(
            `INSERT INTO docs_attachments (id, sha256, attachment_json, ref_count) VALUES ('doc-r', '${sha}', '{}', 0)`,
          );
        });
        const dir = path.join(m.root, '.cleo', 'blobs', 'blobs');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, sha), 'repaired doc');
      };
      beforeEach(() => {
        fake.syncHold = null;
        fake.syncHoldEnforced = true;
      });

      it('uploads everything under the hold this computer set, confirms it, then ends the hold', async () => {
        const { m, dbPath } = await syncing();
        await addDocBody(m, dbPath);
        const started = await start(m);
        expect(started.status).toBe('started');
        expect((await start(m)).status).toBe('already');
        const file = repairFile(m) ?? '';
        const { holdId } = JSON.parse(fs.readFileSync(file, 'utf8')) as { holdId: string };
        expect(fake.repairHold?.holdId).toBe(holdId);
        if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        // The ordinary sync of this computer sends nothing either.
        expect((await sync(m)).streams[0]).toMatchObject({ refusedKind: 'held', sent: 0 });
        fake.holdIds = [];
        let heldAtCheckpoint: unknown;
        fake.onHeldRoute = (write) => {
          if (write.endsWith('/checkpoints')) heldAtCheckpoint = fake.syncHold;
        };
        const done = await finish(m);
        expect(done).toMatchObject({ status: 'finished', since: started.since });
        expect(done.checkpointId).toBe(fake.stream(STREAM).headCheckpointId);
        const sent = fake.holdIds.map((h) =>
          h.write.replace(/^(\w+) .*\/(segments|checkpoints|attachments).*$/, '$1 $2'),
        );
        expect(new Set(sent)).toEqual(
          new Set(['POST segments', 'PUT attachments', 'POST checkpoints']),
        );
        expect([...ids()]).toEqual([holdId]);
        expect(heldAtCheckpoint).toMatchObject({ held: true });
        expect(fake.syncHold).toMatchObject({ held: false });
        expect(repairFile(m)).toBeNull();
        expect(JSON.stringify([started, done])).not.toContain(holdId);
        // The next ordinary write carries no id.
        fake.holdIds = [];
        await add(m, dbPath, 'H3');
        expect((await sync(m)).streams[0]).toMatchObject({ status: 'synced', sent: 1 });
        expect([...ids()]).toEqual([null]);
      });

      it.each([
        ['ended in Cleo Nexus', () => (fake.repairHold = { holdId: 'other', deviceId: DEVICE_A })],
        [
          'set by another device',
          () => {
            if (fake.repairHold) fake.repairHold.deviceId = DEVICE_B;
          },
        ],
      ])('a hold %s during the upload stops the repair, which never goes on without the id', async (_label, change) => {
        const { m } = await syncing();
        await start(m);
        const { holdId } = JSON.parse(fs.readFileSync(repairFile(m) ?? '', 'utf8')) as {
          holdId: string;
        };
        const before = fake.stream(STREAM);
        const [segments, checkpoints] = [before.segments.length, before.checkpoints.length];
        fake.holdIds = [];
        fake.onHeldRoute = () => change();
        const err = await failure(finish(m));
        expect(err).toMatchObject({ code: 'E_NEXUS_SYNC_REFUSED' });
        expect(err.message).toContain('the repair stopped: the hold of this repair ended');
        expect(`${err.message} ${err.fix} ${err.stack}`).not.toContain(holdId);
        // One refused write, with the id. Nothing after it.
        expect(fake.holdIds).toHaveLength(1);
        expect([...ids()]).toEqual([holdId]);
        expect(fake.stream(STREAM).segments).toHaveLength(segments);
        expect(fake.stream(STREAM).checkpoints).toHaveLength(checkpoints);
      });

      it('a hold that ended before the upload, or that only another computer has, sends nothing', async () => {
        const { m } = await syncing();
        expect((await failure(finish(m))).message).toContain(
          'no repair of this project was started',
        );
        await start(m);
        const sent = uploads();
        fake.syncHold = { held: true, reason: 'repair', since: '2020-01-01T00:00:00.000Z' };
        expect((await failure(finish(m))).message).toContain('is not in force');
        fake.syncHoldEnforced = undefined;
        expect((await failure(finish(m))).message).toContain('does not say that it enforces');
        expect(uploads()).toBe(sent);
      });

      it('a repair does not start on a held project or a server that does not enforce holds', async () => {
        const { m } = await syncing();
        fake.syncHold = { held: true, reason: 'manual', since: NOW };
        expect((await failure(start(m))).message).toContain('manual pause');
        fake.syncHold = null;
        fake.syncHoldEnforced = false;
        expect((await failure(start(m))).message).toContain('does not say that it enforces');
        expect(repairFile(m)).toBeNull();
        expect(fake.writes.some((w) => w.startsWith('PATCH'))).toBe(false);
      });

      it.each([
        ['the start', /^PATCH/],
        ['a segment', /^POST .*\/segments$/],
        ['the snapshot', /^POST .*\/checkpoints$/],
        ['the release', /^PATCH/],
      ])('a lost answer to %s is asked again with the same request', async (what, lost) => {
        const { m } = await syncing();
        if (what === 'the start') fake.loseAnswer = lost;
        await start(m);
        const id = fake.repairHold?.holdId;
        const before = fake.stream(STREAM).segments.length;
        fake.holdIds = [];
        if (what !== 'the start') fake.loseAnswer = lost;
        expect((await finish(m)).status).toBe('finished');
        expect(fake.loseAnswer).toBeNull();
        expect([...ids()]).toEqual([id]);
        expect(fake.stream(STREAM).segments).toHaveLength(before + 1);
        expect(fake.syncHold).toMatchObject({ held: false });
        expect(repairFile(m)).toBeNull();
      });
    });

    it('a server without the field syncs as before', async () => {
      const { m } = await syncing();
      fake.syncHold = undefined;
      expect((await sync(m)).streams[0]).toMatchObject({ status: 'synced', sent: 1 });
    });

    it('neither a first snapshot nor turning push on by hand uploads anything', async () => {
      const { m } = await journalMachine();
      fake.syncHold = HELD;
      const push = await failure(on(m, () => pushNexusVault(vopts(m, { scope: 'project' }))));
      expect(push).toMatchObject({ code: 'E_NEXUS_SYNC_REFUSED' });
      expect(push.message).toContain(LINE);
      const enable = () => on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
      const kept = await enable();
      expect(kept.status).toBe('kept-off');
      expect(kept.warnings.at(-1)?.message).toContain(LINE);
      expect(uploads()).toBe(0);
      expect(fake.stream(STREAM).checkpoints).toHaveLength(0);
      fake.syncHold = { held: false };
      expect((await enable()).status).toBe('enabled');
    });
  });

  it('C-1: with the journal flags off, cloud sync refuses with E_SYNC_DISABLED naming the remedy', async () => {
    const { m } = await journalMachine();
    const refused = await failure(on(m, () => cloudSync(vopts(m, { scope: 'project' }))));
    expect(refused.code).toBe('E_SYNC_DISABLED');
    // This build ships sync.push (T13549), where `cleo sync enable push` is the remedy (T13856).
    expect(UNRELEASED_FLAGS.has('sync.push')).toBe(false);
    expect(refused.fix).toBe(syncDisabledRemedy(true));
    expect(refused.fix).toContain('cleo sync enable push');
  });

  it('S5-1: a store that synced a vault snapshot from before the journal genesis refuses to pull across it (T13306)', async () => {
    const { m: a, dbPath } = await journalMachine();
    await on(a, () => pushNexusVault(vopts(a))); // a vault snapshot, before any journal
    // B restores that vault snapshot and is attached under its own bound replica.
    const b = await machine('b', DEVICE_B, REPLICA_B);
    fake.replicas.get(REMOTE_PROJECT)?.set(REPLICA_B, DEVICE_B);
    await restoreOntoB(b);
    const bDb = path.join(b.root, '.cleo', 'cleo.db');
    const bound = await on(b, async () => {
      const db = await storeOf(bDb);
      setSyncFlag(db, 'sync.pull', true, { allowUnreleased: true });
      return ensureProjectReplica(db, { dbPath: bDb, mode: 'live' }).replicaId;
    });
    b.replicaId = bound;
    fake.replicas.get(REMOTE_PROJECT)?.set(bound, DEVICE_B);
    link(b);
    // A changes the store, then starts the journal: that change is folded into the genesis, never a segment.
    await on(a, async () => {
      (await storeOf(dbPath)).exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('G1', 'title G1', 'task', 'pending', 'medium', 'uid-G1', 'fp-G1')",
      );
    });
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const refused = await failure(on(b, () => pullSyncStream(vopts(b))));
    expect(refused.code).toBe('E_NEXUS_SYNC_REFUSED');
    expect(refused.message).toMatch(/started its change journal .* would silently diverge/);
    expect(refused.fix).toMatch(/restore the journal checkpoint first .*cleo sync enable push/);
    await on(b, async () => {
      const db = await storeOf(bDb);
      expect((db.prepare('SELECT count(*) AS n FROM _sync_inbox').get() as { n: number }).n).toBe(
        0,
      );
    });
    // The remedy works: B restores the journal checkpoint, joins, and holds A's folded change.
    const restored = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull', force: true })));
    expect(restored.status).toBe('restored');
    // The placed store is a new instance bound to a new replica (T13109); `cleo cloud pull`
    // relinks it (the CLI's relink), which this machine helper does by hand.
    const rebound = restored.replica?.current;
    expect(rebound).toBeDefined();
    b.replicaId = rebound ?? '';
    fake.replicas.get(REMOTE_PROJECT)?.set(b.replicaId, DEVICE_B);
    link(b);
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    expect(
      await on(b, async () =>
        (await storeOf(bDb)).prepare("SELECT title FROM tasks_tasks WHERE id = 'G1'").get(),
      ),
    ).toEqual({ title: 'title G1' });
    expect((await on(b, () => pullSyncStream(vopts(b)))).refused).toBeNull();
  });

  it("two devices (T13312, T12996): B restores A's genesis and joins; cloud sync carries each device's writes to the other and converges a concurrent status change", async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    await on(a, async () => {
      setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
    });
    const { b, bDb } = await restoredJoiner();
    const joined = await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })));
    expect(joined.status).toBe('joined');
    const journalCps = fake
      .stream(STREAM)
      .checkpoints.filter((c) => manifestVersion(c.manifest) === 3);
    expect(journalCps).toHaveLength(1);
    // B pulls on from the checkpoint it restored.
    const genesisCp = journalCps[0];
    if (!genesisCp) throw new Error('no journal checkpoint');
    expect(await on(b, async () => readStreamCursor(await storeOf(bDb), STREAM))).toEqual(
      cursorFromCheckpoint(genesisCp),
    );

    const sync = async (m: Machine) => {
      const r = await on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));
      expect(r.streams[0]?.refused ?? null, `${m.name}: ${r.streams[0]?.refused}`).toBeNull();
      return r.streams[0];
    };
    const value = async (m: Machine, dbFile: string, sql: string) =>
      on(m, async () => (await storeOf(dbFile)).prepare(sql).get());

    // Each device edits; both sync; each sees the other's write.
    await on(a, async () => {
      (await storeOf(aDb)).exec("UPDATE tasks_tasks SET title = 'from A' WHERE id = 'T1'");
    });
    await on(b, async () => {
      (await storeOf(bDb)).exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('T9', 'from B', 'task', 'pending', 'medium', 'uid-T9', 'fp-T9')",
      );
    });
    await sync(a);
    await sync(b);
    await sync(a);
    expect(await value(b, bDb, "SELECT title FROM tasks_tasks WHERE id = 'T1'")).toEqual({
      title: 'from A',
    });
    expect(await value(a, aDb, "SELECT title FROM tasks_tasks WHERE id = 'T9'")).toEqual({
      title: 'from B',
    });

    // A concurrent status change of one task: the typed rules decide it the same way on both.
    await on(a, async () => {
      (await storeOf(aDb)).exec(
        "UPDATE tasks_tasks SET status = 'done', pipeline_stage = 'contribution', completed_at = '2026-10-07T00:00:00.000Z' WHERE id = 'T2'",
      );
    });
    await on(b, async () => {
      (await storeOf(bDb)).exec(
        "UPDATE tasks_tasks SET status = 'cancelled', pipeline_stage = 'cancelled', cancelled_at = '2026-10-07T00:00:01.000Z', cancellation_reason = 'dup' WHERE id = 'T2'",
      );
    });
    await sync(a);
    await sync(b);
    await sync(a);
    await sync(b);
    const statusSql =
      "SELECT status, pipeline_stage, completed_at, cancelled_at, cancellation_reason FROM tasks_tasks WHERE id = 'T2'";
    const onA = await value(a, aDb, statusSql);
    const onB = await value(b, bDb, statusSql);
    expect(onB).toEqual(onA);
    // Both are absorbing, so the later write (B's cancel) wins its LWW; the
    // stamps move with it as one group and the stage follows the status.
    expect(onA).toEqual({
      status: 'cancelled',
      pipeline_stage: 'cancelled',
      completed_at: null,
      cancelled_at: '2026-10-07T00:00:01.000Z',
      cancellation_reason: 'dup',
    });
  });

  describe('vault and journal coexistence (T12999)', () => {
    const insertTask = (id: string, title: string) =>
      `INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('${id}', '${title}', 'task', 'pending', 'medium', 'uid-${id}', 'fp-${id}')`;
    const sync = async (m: Machine) => {
      const r = await on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));
      expect(r.streams[0]?.refused ?? null, `${m.name}: ${r.streams[0]?.refused}`).toBeNull();
      return r.streams[0];
    };
    const rowsOf = (r: { tables: Array<{ table: string }> }) =>
      r.tables.find((x) => x.table === 'tasks_tasks');

    /** A journals with pull on; when `withB`, B restored A's genesis, joined, and each wrote once. */
    async function journalDevices(withB: boolean) {
      const { m: a, dbPath: aDb } = await journalMachine();
      await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
      await on(a, async () => {
        setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
      });
      const genesis = fake.stream(STREAM).checkpoints[0];
      if (!genesis) throw new Error('no genesis');
      if (!withB) return { a, aDb, genesis, b: null, bDb: null };
      const { b, bDb } = await restoredJoiner();
      expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
        'joined',
      );
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T9', 'from B')));
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T3', 'from A')));
      await sync(b);
      await sync(a);
      return { a, aDb, genesis, b, bDb };
    }

    it('T16694: link --rebind sends what waits behind a packed private row, without that row, and both computers go on', async () => {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no B');
      await sync(b);
      const write = (m: Machine, file: string, statement: string) =>
        on(m, async () => (await storeOf(file)).exec(statement));
      const trySync = async (m: Machine) => {
        const r = await on(m, () =>
          cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })),
        );
        return { ...r.streams[0], warnings: r.warnings };
      };
      // As v2026.12.30 left it: a save packed beside an edit, and not sent.
      await write(a, aDb, insertTask('T20', 'packed beside the save'));
      await write(a, aDb, insertTask('T21', 'stands for a save'));
      fake.beforeSegment = {
        deviceId: a.deviceId,
        run: async () => {
          throw new ApiFail(403, 'E_FORBIDDEN');
        },
      };
      expect((await trySync(a)).status).toBe('failed');
      await on(a, async () => {
        const db = await storeOf(aDb);
        const changed = db
          .prepare(
            `UPDATE _sync_op SET tbl = 'tasks_saved_records', uid = 'save-1',
               body = json_set(body, '$.t', 'tasks_saved_records', '$.u', 'save-1', '$.a.title', 'PRIVATE')
              WHERE uid = 'uid-T21'`,
          )
          .run();
        expect(Number(changed.changes)).toBe(1);
      });
      await write(b, bDb, insertTask('T22', 'from B meanwhile'));
      await sync(b);
      const s = fake.stream(STREAM);
      const before = s.segments.length;
      const stopped = await trySync(a);
      expect(stopped.status).toBe('refused');
      expect(stopped.refused).toContain(`cleo project link --rebind --api-url ${API}`);
      expect(stopped.refused).toContain(`cleo cloud sync --api-url ${API}`);
      expect(s.segments).toHaveLength(before);
      // Receiving goes on.
      expect(sql(a, "SELECT title FROM tasks_tasks WHERE id = 'T22'")).toHaveLength(1);

      const old = a.replicaId;
      const attached = await on(a, () =>
        attachProjectReplica({
          apiUrl: API,
          bearer: a.token,
          deviceId: a.deviceId,
          projectId: REMOTE_PROJECT,
          projectRoot: a.root,
          cliVersion: '2026.12.34',
          rebind: true,
          fetch: fake.fetch,
        }),
      );
      expect(attached.replica.reboundFrom).toBe(old);
      a.replicaId = attached.replica.replicaId;
      link(a);
      const again = await trySync(a);
      expect(again.refused ?? null).toBeNull();
      expect(again.status).toBe('synced');
      expect(again.warnings.find((w) => w.code === 'W_SYNC_KEPT_HERE')?.message).toContain(
        'tasks_saved_records 1',
      );
      const sent = s.segments.slice(before);
      expect(sent.map((x) => x.replicaId)).not.toContain(old);
      expect(sent.flatMap((x) => Object.keys(x.deltas))).not.toContain('tasks_saved_records');
      // T16747: the old id ends at the last package the server took, so nobody delivers the held one.
      const last = s.segments.filter((x) => x.replicaId === old).at(-1)?.replicaSeq ?? -1;
      expect(fake.retirements.get(old)).toEqual({ successor: a.replicaId, lastReplicaSeq: last });
      await expect(on(a, () => tail({ ...a, replicaId: old }, last + 1))).rejects.toMatchObject({
        code: 'E_CONFLICT',
      });

      await sync(b);
      expect(sql(b, "SELECT title FROM tasks_tasks WHERE id = 'T20'")).toEqual([
        { title: 'packed beside the save' },
      ]);
      await write(b, bDb, insertTask('T23', 'from B after'));
      await sync(b);
      await sync(a);
      expect(sql(a, "SELECT title FROM tasks_tasks WHERE id = 'T23'")).toHaveLength(1);
      expect(sql(b, 'SELECT id FROM _sync_conflict')).toEqual([]);
    }, 120_000);

    /** Two journalling computers, and a backup of A's file that can be put back over it. */
    async function withBackup(beforeBackup = '') {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no B');
      const write = (m: Machine, statement: string) =>
        on(m, async () => (await storeOf(m === a ? aDb : bDb)).exec(statement));
      if (beforeBackup) await write(a, beforeBackup);
      const old = a.replicaId;
      const backup = path.join(base, 'backup.db');
      await on(a, async () => {
        (await storeOf(aDb)).exec('PRAGMA wal_checkpoint(TRUNCATE)');
      });
      fs.copyFileSync(aDb, backup);
      const putBack = async () => {
        _resetDualScopeDbCache();
        for (const s of ['', '-wal', '-shm']) fs.rmSync(`${aDb}${s}`, { force: true });
        fs.copyFileSync(backup, aDb);
        a.replicaId = await on(
          a,
          async () =>
            ensureProjectReplica(await storeOf(aDb), { dbPath: aDb, mode: 'live' }).replicaId,
        );
        expect(a.replicaId).not.toBe(old);
      };
      return { a, b, old, write, putBack };
    }

    it('T16793: the first sync of a store that was moved sends and receives', async () => {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no B');
      const old = a.replicaId;
      const from = a.root;
      _resetDualScopeDbCache();
      a.root = path.join(base, 'elsewhere', 'proj');
      fs.cpSync(from, a.root, { recursive: true });
      fs.rmSync(from, { recursive: true, force: true });
      const moved = path.join(a.root, path.relative(from, aDb));
      a.replicaId = await on(
        a,
        async () =>
          ensureProjectReplica(await storeOf(moved), { dbPath: moved, mode: 'live' }).replicaId,
      );
      expect(a.replicaId).not.toBe(old);
      await on(a, async () => (await storeOf(moved)).exec(insertTask('TA1', 'from A')));
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('TB1', 'from B')));
      await sync(b);
      await sync(a);
      expect(sql(a, "SELECT id FROM tasks_tasks WHERE id = 'TB1'")).toHaveLength(1);
      await sync(b);
      expect(sql(b, "SELECT id FROM tasks_tasks WHERE id = 'TA1'")).toHaveLength(1);
      expect(fake.retirements.get(old)?.successor).toBe(a.replicaId);
    }, 120_000);

    it.each([
      ['the same backup, twice', false],
      ['a backup from before link --rebind', true],
    ])(
      'T16781: %s: the store syncs both ways again',
      async (_what, rebindFirst) => {
        const { a, b, old, write, putBack } = await withBackup();
        // Sent after the backup, so the file that is put back is behind its own id.
        await write(a, insertTask('TA0', 'from A 0'));
        await sync(a);
        const goesOn = async (n: number) => {
          await write(a, insertTask(`TA${n}`, `from A ${n}`));
          await write(b, insertTask(`TB${n}`, `from B ${n}`));
          for (const m of [a, b, a, b]) await sync(m);
          for (const m of [a, b]) {
            expect(
              sql(m, `SELECT id FROM tasks_tasks WHERE id IN ('TA${n}', 'TB${n}') ORDER BY id`),
            ).toEqual([{ id: `TA${n}` }, { id: `TB${n}` }]);
          }
        };

        if (rebindFirst) {
          const attached = await on(a, () =>
            attachProjectReplica({
              apiUrl: API,
              bearer: a.token,
              deviceId: a.deviceId,
              projectId: REMOTE_PROJECT,
              projectRoot: a.root,
              cliVersion: '2026.12.35',
              rebind: true,
              fetch: fake.fetch,
            }),
          );
          a.replicaId = attached.replica.replicaId;
          link(a);
        } else await putBack();
        await goesOn(1);
        const first = a.replicaId;
        expect(fake.retirements.get(old)?.successor).toBe(first);

        await putBack();
        expect(a.replicaId).not.toBe(first);
        await goesOn(2);
        // The first retirement stands, and no store was told of another one.
        expect(fake.retirements.get(old)?.successor).toBe(first);
        for (const m of [a, b]) {
          expect(
            sql(m, `SELECT successor FROM _sync_retired WHERE replica_id = '${old}'`),
            m.name,
          ).toEqual([{ successor: first }]);
          expect(sql(m, 'SELECT id FROM _sync_conflict'), m.name).toEqual([]);
        }
        // What A sent before the backup was put back is there, too.
        expect(
          sql(a, "SELECT id FROM tasks_tasks WHERE id IN ('TA0', 'TA1') ORDER BY id"),
        ).toHaveLength(2);
      },
      120_000,
    );

    it.each([
      'uid-A100',
      'uid-Z100',
    ])('T16721: an older backup whose unsent task has the number of a row on the stream (%s): none is left out', async (own) => {
      const hundred = (uid: string, title: string) =>
        insertTask('T100', title)
          .replace("'uid-T100'", `'${uid}'`)
          .replace("'fp-T100'", `'${uid}-fp'`);
      const { a, b, write, putBack } = await withBackup(hundred(own, 'on A'));
      await write(b, hundred('uid-M100', 'on B'));
      const settle = async () => {
        for (const m of [a, b, a, b, a, b]) await sync(m);
      };
      await settle();
      const both = (m: Machine) =>
        sql<{ uid: string; id: string; title: string }>(
          m,
          "SELECT uid, id, title FROM tasks_tasks WHERE uid LIKE 'uid-_100' ORDER BY uid",
        );
      const shared = both(b);
      expect(shared.map((r) => r.title).sort()).toEqual(['on A', 'on B']);
      expect(new Set(shared.map((r) => r.id)).size).toBe(2);

      await putBack();
      expect(both(a)).toEqual([{ uid: own, id: 'T100', title: 'on A' }]);
      await settle();
      expect(both(b)).toEqual(shared);
      expect(both(a)).toEqual(shared);
      expect(sql(a, "SELECT seq FROM _sync_inbox WHERE status = 'pending'")).toEqual([]);
    }, 120_000);

    /** SQL that change capture does not see: a write outside the journal. */
    const uncaptured = (db: DatabaseSync, statement: string) => {
      db.exec("INSERT INTO cleo_trigger_suspend (scope) VALUES ('capture')");
      db.exec(statement);
      db.exec("DELETE FROM cleo_trigger_suspend WHERE scope = 'capture'");
    };

    /** Record that the store refused a task's op of kind `o`; a refused insert leaves no row. */
    const refuse = (db: DatabaseSync, id: string, o: 'I' | 'U' = 'I') => {
      const rows = db
        .prepare("SELECT * FROM _sync_inbox WHERE txn_json LIKE '%uid-' || ? || '%' ORDER BY seq")
        .all(id) as Array<{ seq: number; txn_idx: number; replica_id: string; txn_json: string }>;
      for (const at of rows) {
        const ops = (
          JSON.parse(at.txn_json) as { ops: Array<{ t: string; u: string; o: string; h: string }> }
        ).ops;
        const idx = ops.findIndex(
          (op) => op.t === 'tasks_tasks' && op.u === `uid-${id}` && op.o === o,
        );
        if (idx < 0) continue;
        if (o === 'I') {
          uncaptured(db, `DELETE FROM tasks_tasks WHERE uid = 'uid-${id}'`);
          db.exec(`DELETE FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND uid = 'uid-${id}'`);
        }
        db.prepare(
          `INSERT INTO _sync_conflict (stream, seq, txn_idx, op_idx, kind, tbl, uid, columns_json, rule, resolution, op_hlc, origin, created_at)
           VALUES (?, ?, ?, ?, 'guard', 'tasks_tasks', ?, '["id"]', 'NOT NULL constraint failed', 'op-voided', ?, ?, ?)`,
        ).run(STREAM, at.seq, at.txn_idx, idx, `uid-${id}`, ops[idx]?.h ?? '', at.replica_id, NOW);
        return { replicaId: at.replica_id, seq: at.seq };
      }
      throw new Error(`fixture: no ${o} of ${id} in the inbox`);
    };

    /** Mark a task's conflict as seen, without a retry. */
    const acknowledge = (db: DatabaseSync, id: string) =>
      db.prepare('UPDATE _sync_conflict SET resolved_at = ? WHERE uid = ?').run(NOW, `uid-${id}`);

    /** One journaling device, and what a retry story does with it. */
    async function retryDevice() {
      const { a, aDb } = await journalDevices(false);
      const inStore = <T>(fn: (db: DatabaseSync) => T) => on(a, async () => fn(await storeOf(aDb)));
      return {
        a,
        s: fake.stream(STREAM),
        inStore,
        /** Write, send it, and read it back as staged by the own pull. */
        write: async (statement: string) => {
          await inStore((db) => db.exec(statement));
          await sync(a);
          await sync(a);
        },
        push: () => on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true }))),
        retry: () =>
          inStore((db) =>
            retryRefusedInserts(db, {
              scope: 'project',
              replica: a.replicaId,
              nowIso: new Date().toISOString(),
              dryRun: false,
            }).items.map((i) => [i.uid, i.outcome]),
          ),
      };
    }
    const lastOf = (s: { checkpoints: Checkpoint[] }) => s.checkpoints.at(-1)?.manifest;

    it('T16727: a snapshot after a retry names the restored row revived; verify matches and a new device has it', async () => {
      const { a, s, inStore, write, push, retry } = await retryDevice();
      await write(insertTask('T3', 'refused once'));
      await inStore((db) => refuse(db, 'T3'));
      expect((await push()).status).toBe('pushed');
      const voided = lastOf(s)?.voided ?? [];
      expect(voided.map((v) => v.deltas)).toEqual([{ tasks_tasks: { created: 1, deleted: 0 } }]);

      expect(await retry()).toEqual([['uid-T3', 'restored']]);
      expect((await push()).status).toBe('pushed');
      expect(lastOf(s)).toMatchObject({ voided: [], revived: voided });
      expect(s.voided).toEqual([]);
      expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
      const { b } = await restoredJoiner();
      expect(sql(b, "SELECT title FROM tasks_tasks WHERE id = 'T3'")).toEqual([
        { title: 'refused once' },
      ]);
    });

    it('T16727: a second retry in the same table is named, after the first restored row was deleted', async () => {
      const { a, s, inStore, write, push, retry } = await retryDevice();
      await write(insertTask('T3', 'first'));
      await inStore((db) => refuse(db, 'T3'));
      await push();
      await retry();
      expect((await push()).status).toBe('pushed');
      await write("DELETE FROM tasks_tasks WHERE id = 'T3'");
      await write(insertTask('T4', 'second'));
      await inStore((db) => refuse(db, 'T4'));
      await push();
      const voided = lastOf(s)?.voided ?? [];
      expect(voided).toHaveLength(1);
      expect(await retry()).toEqual([['uid-T4', 'restored']]);
      expect((await push()).status).toBe('pushed');
      expect(lastOf(s)).toMatchObject({ voided: [], revived: voided });
      expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
    });

    it('T16727: of two refused inserts, the one a retry restored is named', async () => {
      const { s, inStore, write, push, retry } = await retryDevice();
      await write(insertTask('T3', 'acknowledged'));
      await write(insertTask('T4', 'restored'));
      const refs = await inStore((db) => ['T3', 'T4'].map((id) => refuse(db, id)));
      await push();
      expect(lastOf(s)?.voided).toHaveLength(2);
      await inStore((db) => acknowledge(db, 'T3'));
      expect(await retry()).toEqual([['uid-T4', 'restored']]);
      expect((await push()).status).toBe('pushed');
      const seqOf = (r: { replicaId: string; replicaSeq: number }) =>
        s.segments.find((x) => x.replicaId === r.replicaId && x.replicaSeq === r.replicaSeq)?.seq;
      expect((lastOf(s)?.revived ?? []).map((r) => seqOf(r.ref))).toEqual([refs[1]?.seq]);
    });

    it('T16727: an acknowledged refused update explains no row that was written outside the journal', async () => {
      const { s, inStore, write, push } = await retryDevice();
      await write(insertTask('T3', 'still refused'));
      await inStore((db) => refuse(db, 'T3'));
      await push();
      await write(insertTask('T4', 'always here'));
      await write("UPDATE tasks_tasks SET title = 'changed' WHERE id = 'T4'");
      await push();
      await inStore((db) => {
        refuse(db, 'T4', 'U');
        acknowledge(db, 'T4');
        uncaptured(db, insertTask('T5', 'outside the journal'));
      });
      const before = s.checkpoints.length;
      const refused = await failure(push());
      expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(refused.message).toContain('do not reconcile');
      expect(s.checkpoints).toHaveLength(before);
    });

    it('T16727: the snapshot of another computer that names one refused insert is no word about a second one', async () => {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no B');
      for (const id of ['T5', 'T6']) {
        await on(b, async () => (await storeOf(bDb)).exec(insertTask(id, 'from B')));
        await sync(b);
      }
      await sync(b);
      await sync(a);
      await on(b, async () => refuse(await storeOf(bDb), 'T5'));
      const push = (m: Machine) => on(m, () => pushNexusVault(vopts(m, { allowUnreleased: true })));
      expect((await push(b)).status).toBe('pushed');
      const s = fake.stream(STREAM);
      expect(lastOf(s)?.voided).toHaveLength(1);

      await on(a, async () => {
        const db = await storeOf(aDb);
        refuse(db, 'T5');
        refuse(db, 'T6');
        acknowledge(db, 'T5');
        const { items } = retryRefusedInserts(db, {
          scope: 'project',
          replica: a.replicaId,
          nowIso: new Date().toISOString(),
          dryRun: false,
        });
        expect(items).toMatchObject([{ uid: 'uid-T6', outcome: 'restored' }]);
        uncaptured(db, insertTask('T7', 'outside the journal'));
      });
      await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
      const refused = await failure(push(a));
      expect(refused.message).toContain('do not reconcile');
    });

    it('T16346: what a pull applied is no local change: verify says behind, not diverged, when the cloud moves on', async () => {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no B');
      await sync(b);
      const waiting = await on(b, async () =>
        (await storeOf(bDb))
          .prepare(
            "SELECT count(*) AS n FROM _sync_capture WHERE state = 'live' AND kind = 'apply'",
          )
          .get(),
      );
      expect(Number(waiting?.['n'])).toBeGreaterThan(0);
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T4', 'from A')));
      await sync(a);
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('behind');
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T10', 'from B')));
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('diverged');
    });

    it('T16694: a journal snapshot without the goals of the newest one, from another computer, names them', async () => {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no B');
      await sync(b);
      const push = (m: Machine) => pushNexusVault(vopts(m, { allowUnreleased: true }));
      const goal = path.join(path.dirname(aDb), 'goals', 'g1', 'ledger.jsonl');
      fs.mkdirSync(path.dirname(goal), { recursive: true });
      fs.writeFileSync(goal, 'goal of a');
      expect((await on(a, () => asRelease30(() => push(a), false))).status).toBe('pushed');
      expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
        'restored',
      );
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T10', 'from B')));
      fake.refuseDrops = true;
      expect((await on(b, () => push(b))).status).toBe('pushed');
      expect(fake.meantDrops).toEqual([['zz_vault_files']]);
    });

    /** Two computers with one file on the stream; B lost its copy, and Nexus refuses B's snapshot. */
    async function lostFile() {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no B');
      const { getNexusCloudStatus } = await import('../nexus-cloud-status.js');
      const push = () => on(b, () => pushNexusVault(vopts(b, { allowUnreleased: true })));
      const file = (m: Machine) => path.join(m.root, '.cleo', 'adrs', 'adr-1.md');
      await sync(b);
      fs.mkdirSync(path.dirname(file(a)), { recursive: true });
      fs.writeFileSync(file(a), '# one\n');
      await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
      expect(fs.existsSync(file(b))).toBe(true);
      fake.refuseDrops = true;
      fake.statusInFull = true;
      return {
        a,
        b,
        bDb,
        file: file(b),
        push,
        status: () => on(b, () => getNexusCloudStatus(vopts(b))),
        verify: () => on(b, () => verifyNexusVault(vopts(b))),
      };
    }
    const REFUSED = 'W_NEXUS_SNAPSHOT_REFUSED';

    it("T16797: a refused snapshot gives the server's reason and fix, and status and verify name it until one goes through", async () => {
      const { a, b, bDb, file, push, status, verify } = await lostFile();
      expect((await status()).verdict).toBe('ok');
      expect((await verify()).verdict).toBe('match');

      fs.rmSync(file);
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T40', 'from B')));
      const refused = await failure(push());
      expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(refused.message).toContain('this one has less of zz_vault_files');
      expect(refused.fix).toContain('This one was not stored, so nothing is lost.');
      expect(refused.fix).toContain('`cleo cloud pull` brings the files back');
      expect(refused.fix).not.toContain('upgrade');

      const said = async () => {
        const [st, v] = [await status(), await verify()];
        expect(st.verdict).toBe('attention');
        expect(v.verdict).not.toBe('match');
        const line = st.warnings.find((w) => w.code === REFUSED)?.message ?? '';
        expect(line).toContain('this one has less of zz_vault_files');
        expect(v.remedy).toBe(line);
        expect(v.warnings.map((w) => w.code)).toContain(REFUSED);
        return /since (\S+Z):/.exec(line)?.[1] ?? '';
      };
      const since = await said();
      expect(Math.abs(Date.now() - Date.parse(since))).toBeLessThan(60_000);
      // Refused again: still since the first time.
      await failure(push());
      expect(await said()).toBe(since);

      // A pull that takes only files settles no refusal.
      fs.writeFileSync(file, '# one\n');
      fs.writeFileSync(path.join(a.root, '.cleo', 'adrs', 'adr-2.md'), '# two\n');
      await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
      expect(pulled).toMatchObject({ status: 'restored', replica: null });
      expect((await status()).warnings.map((w) => w.code)).toContain(REFUSED);

      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T43', 'after the pull')));
      expect((await push()).status).toBe('pushed');
      const st = await status();
      expect(st.warnings.map((w) => w.code)).not.toContain(REFUSED);
      expect(st.verdict).toBe('ok');
      expect((await verify()).verdict).toBe('match');
    }, 120_000);

    it('T16797: after lost files, one forced pull says what it replaces, has the store let go, and the next snapshot goes through', async () => {
      const { b, bDb, file, push, status } = await lostFile();
      fs.rmSync(file);
      await failure(push());
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T41', 'not sent')));
      const pull = (extra: Record<string, unknown> = {}) =>
        on(b, () => restoreNexusVault(vopts(b, { mode: 'pull', force: true, ...extra })));
      const hold = () => {
        _resetDualScopeDbCache();
        const db = new DatabaseSync(bDb);
        db.prepare('SELECT COUNT(*) FROM tasks_tasks').get();
        return db;
      };
      const holder = hold();
      expect((await failure(pull({ releaseStore: async () => {} }))).code).toBe(
        'E_NEXUS_VAULT_STORE_BUSY',
      );
      expect(fs.existsSync(file)).toBe(false);

      expect(fs.existsSync(`${bDb}.restoring`)).toBe(false);
      const order: string[] = [];
      const backups = () => {
        const dir = path.join(b.root, '.cleo', 'backups', 'vault');
        return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
      };
      const before = backups();
      const pulled = await pull({
        onReplace: (what: {
          target: string;
          unsent: number | null;
          snapshot: { checkpointId: string };
        }) => {
          order.push('said');
          // From here to the end nobody else opens the store, so no write misses the backup.
          const marker = JSON.parse(fs.readFileSync(`${bDb}.restoring`, 'utf8'));
          expect(marker).toMatchObject({ pid: process.pid, kind: 'vault' });
          expect(backups()).toBe(before);
          expect(fs.existsSync(file)).toBe(false);
          expect(what).toMatchObject({
            target: b.root,
            unsent: 1,
            snapshot: { checkpointId: fake.stream(STREAM).headCheckpointId },
          });
        },
        releaseStore: async () => {
          order.push('released');
          holder.close();
        },
        // The placed store has a new id; `cleo cloud pull` attaches it, which is done by hand here.
        relink: async () => {
          order.push('attached');
          b.replicaId =
            sql<{ replica_id: string }>(
              b,
              'SELECT replica_id FROM _sync_replica WHERE retired_at IS NULL',
            )[0]?.replica_id ?? '';
          fake.replicas.get(REMOTE_PROJECT)?.set(b.replicaId, DEVICE_B);
          link(b);
          return [];
        },
      });
      expect(order).toEqual(['released', 'said', 'attached']);
      expect(pulled.status).toBe('restored');
      expect(pulled.safetyBackup).not.toBeNull();
      expect(fs.existsSync(`${bDb}.restoring`)).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe('# one\n');
      expect((await status()).warnings.map((w) => w.code)).not.toContain(REFUSED);

      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T44', 'after the way back')));
      const pushed = await push();
      expect(pushed.status).toBe('pushed');
      expect(pushed.forked).toBe(false);
      expect((await status()).warnings.map((w) => w.code)).not.toContain(REFUSED);
    }, 120_000);

    it('T16797: a plain pull says first which files it replaces here, and nothing when it only brings one back', async () => {
      const { a, b, file } = await lostFile();
      fake.refuseDrops = false;
      const of = (m: Machine, name: string) => path.join(m.root, '.cleo', 'adrs', name);
      const pushA = async () =>
        expect(
          (await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })))).status,
        ).toBe('pushed');
      const said: Array<{ count: number; named: string } | undefined> = [];
      const pull = () =>
        on(b, () =>
          restoreNexusVault(
            vopts(b, {
              mode: 'pull',
              onReplace: (what: { only?: { count: number; named: string } }) => {
                said.push(what.only);
                // Nothing is written yet.
                expect(fs.readFileSync(of(b, 'adr-3.md'), 'utf8')).toBe('# three\n');
                expect(fs.existsSync(file)).toBe(false);
              },
            }),
          ),
        );
      fs.writeFileSync(of(a, 'adr-3.md'), '# three\n');
      await pushA();
      await pull();
      expect(fs.readFileSync(of(b, 'adr-3.md'), 'utf8')).toBe('# three\n');

      // Only gone: brought back, and nothing is replaced.
      fs.rmSync(file);
      await pull();
      expect(fs.existsSync(file)).toBe(true);
      expect(said).toEqual([]);

      // Gone here, while another computer pushed a newer file.
      fs.rmSync(file);
      fs.writeFileSync(of(a, 'adr-3.md'), '# three, newer\n');
      await pushA();
      await pull();
      expect(said).toEqual([{ count: 1, named: 'adrs: 1 (adrs/adr-3.md)' }]);
      expect(fs.readFileSync(of(b, 'adr-3.md'), 'utf8')).toBe('# three, newer\n');
      expect(fs.existsSync(file)).toBe(true);

      // Edited on both sides: refused, nothing said, nothing written.
      fs.rmSync(file);
      fs.writeFileSync(of(b, 'adr-3.md'), '# three, mine\n');
      fs.writeFileSync(of(a, 'adr-3.md'), '# three, newest\n');
      await pushA();
      expect((await failure(pull())).code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
      expect(said).toHaveLength(1);
      expect(fs.readFileSync(of(b, 'adr-3.md'), 'utf8')).toBe('# three, mine\n');
      expect(fs.existsSync(file)).toBe(false);
    }, 120_000);

    /** One journalling computer with a document, some notes, and a snapshot of them. */
    async function withFiles(bodiesOnStream = false) {
      // With them a sync brings a lost body back by itself.
      fake.attachmentRoutes = bodiesOnStream;
      const { a, aDb } = await journalDevices(false);
      const { getNexusCloudStatus } = await import('../nexus-cloud-status.js');
      const text = Buffer.from('# the guide\n');
      const sha = createHash('sha256').update(text).digest('hex');
      const at = (rel: string) => path.join(a.root, '.cleo', rel);
      const put = (rel: string, body: string | Buffer = `text of ${rel}`) => {
        fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
        fs.writeFileSync(at(rel), body);
      };
      const write = (statement: string) => on(a, async () => (await storeOf(aDb)).exec(statement));
      await write(
        `INSERT INTO docs_attachments (id, sha256, attachment_json, slug) VALUES ('d1', '${sha}', '{"kind":"blob"}', 'the-guide')`,
      );
      const bytes = `blobs/blobs/${sha}`;
      put(bytes, text);
      for (let i = 0; i < 60; i++) put(`notes/n${i}.md`);
      for (let i = 0; i < 12; i++) put(`plans/p${i}.md`);
      const push = (extra: Record<string, unknown> = {}) =>
        on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true, ...extra })));
      expect((await push()).status).toBe('pushed');
      fake.statusInFull = true;
      const codes = async () =>
        (await on(a, () => getNexusCloudStatus(vopts(a)))).warnings.map((w) => w.code);
      const snapshots = () => fake.stream(STREAM).checkpoints.length;
      return { a, aDb, at, put, write, bytes, push, codes, snapshots };
    }
    const MISSING = 'W_NEXUS_FILES_MISSING';
    /** As an older CLEO left the state: no list of the last snapshot's files. */
    const forgetFiles = (m: Machine) => {
      const state = JSON.parse(fs.readFileSync(m.state.path, 'utf8'));
      for (const account of Object.values<{ streams: Record<string, { files?: unknown }> }>(
        state.accounts,
      )) {
        for (const stream of Object.values(account.streams)) delete stream.files;
      }
      fs.writeFileSync(m.state.path, JSON.stringify(state));
    };

    it('T16798: a lost document stops the snapshot although the count is the same; changes sync, and the pull brings it back', async () => {
      const { a, at, put, write, bytes, push, codes, snapshots } = await withFiles();
      fs.rmSync(at(bytes));
      put('notes/new.md');
      await write(insertTask('T60', 'sent all the same'));
      const before = snapshots();
      const refused = await failure(push());
      expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(refused.message).toContain(`${bytes} (document "the-guide")`);
      expect(refused.fix).toContain('`cleo cloud pull` brings the files back');
      expect(refused.fix).toContain('it says first what it replaces here');
      expect(refused.fix).not.toContain('--confirm-missing');
      expect(snapshots()).toBe(before);
      const sent = fake.stream(STREAM).segments.flatMap((x) => Object.entries(x.deltas));
      expect(sent.at(-1)).toEqual(['tasks_tasks', { created: 1, deleted: 0 }]);
      expect(await codes()).toContain(REFUSED);

      put('notes/n1.md', 'edited since');
      const pulled = await on(a, () =>
        restoreNexusVault(vopts(a, { mode: 'pull', releaseStore: async () => {} })),
      );
      expect(pulled).toMatchObject({ status: 'restored', replica: null });
      expect(fs.readFileSync(at(bytes), 'utf8')).toBe('# the guide\n');
      expect(
        pulled.warnings.find((w) => w.code === 'W_NEXUS_FILES_BROUGHT_BACK')?.message,
      ).toContain(bytes);
      expect(fs.readFileSync(at('notes/n1.md'), 'utf8')).toBe('edited since');
      expect(fs.existsSync(at('notes/new.md'))).toBe(true);
      await write(insertTask('T61', 'after'));
      expect((await push()).status).toBe('pushed');
      expect(await codes()).not.toContain(REFUSED);
    }, 120_000);

    it('T16798: a lost document whose bytes are on the stream comes back with the sync of the push', async () => {
      const { at, bytes, put, push } = await withFiles(true);
      fs.rmSync(at(bytes));
      put('notes/new.md');
      expect((await push()).status).toBe('pushed');
      expect(fs.readFileSync(at(bytes), 'utf8')).toBe('# the guide\n');
    }, 120_000);

    it('T16798: another missing file is a warning that stays until it is back or confirmed', async () => {
      const { at, put, write, push, codes } = await withFiles();
      const gone = ['notes/n1.md', 'notes/n2.md'];
      for (const rel of gone) fs.rmSync(at(rel));
      const first = await push();
      expect(first.status).toBe('pushed');
      const said = first.warnings.find((w) => w.code === MISSING)?.message ?? '';
      expect(said).toContain('notes: 2 (notes/n1.md, notes/n2.md)');
      expect(said).toContain(first.parentCheckpointId ?? 'no parent');
      expect(await codes()).toContain(MISSING);

      // The next snapshots do not have them either: still told, still that snapshot.
      put('notes/n1.md');
      await write(insertTask('T62', 'later'));
      const second = await push();
      const still = second.warnings.find((w) => w.code === MISSING)?.message ?? '';
      expect(still).toContain('notes: 1 (notes/n2.md)');
      expect(still).toContain(first.parentCheckpointId ?? 'no parent');

      // Confirmed when nothing else is new, too.
      expect((await push({ confirmMissing: true })).status).toBe('up-to-date');
      expect(await codes()).not.toContain(MISSING);
    }, 120_000);

    it('T16798: --confirm-missing confirms only what was named, and says what that is', async () => {
      const { at, write, bytes, push, codes, snapshots } = await withFiles();
      const confirmed = (r: { warnings: Array<{ code: string; message: string }> }) =>
        r.warnings.find((w) => w.code === 'W_NEXUS_FILES_CONFIRMED')?.message;
      fs.rmSync(at('notes/n1.md'));
      expect((await push()).status).toBe('pushed');
      // Nobody was told of this one yet.
      fs.rmSync(at('notes/n2.md'));
      const second = await push({ confirmMissing: true });
      expect(second.status).toBe('pushed');
      expect(confirmed(second)).toContain('notes: 1 (notes/n1.md)');
      expect(second.warnings.find((w) => w.code === MISSING)?.message).toContain(
        'notes: 1 (notes/n2.md)',
      );
      expect(fake.meantDrops.at(-1)).toEqual(['zz_vault_files']);
      await write(insertTask('T64', 'after'));
      expect(confirmed(await push({ confirmMissing: true }))).toContain('notes/n2.md');
      expect(await codes()).not.toContain(MISSING);
    }, 120_000);

    it('T16798: nothing waives the bytes of a document the store refers to, but a copy or a deleted document does', async () => {
      const { a, at, put, write, bytes, push, codes, snapshots } = await withFiles();
      const { noteRemovedFiles } = await import('../../store/blob-keep.js');
      fs.rmSync(at(bytes));
      noteRemovedFiles(path.join(a.root, '.cleo'), [at(bytes)]);
      const before = snapshots();
      // Named by the first refusal, so the later ones would confirm it if they could.
      for (const extra of [{}, { confirmMissing: true }, { confirmMissing: true, force: true }]) {
        const refused = await failure(push(extra));
        expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
        expect(refused.message).toContain(`${bytes} (document "the-guide")`);
      }
      expect(snapshots()).toBe(before);
      expect(await codes()).toContain(REFUSED);

      const sha = path.basename(bytes);
      const keep = `attachments/keep/${sha.slice(0, 2)}/${sha.slice(2)}`;
      put(keep, '# the guide\n');
      expect((await push()).status).toBe('pushed');
      expect(await codes()).not.toContain(REFUSED);

      // The sync made the blob again from the copy, so both go.
      expect(fs.existsSync(at(bytes))).toBe(true);
      fs.rmSync(at(bytes));
      fs.rmSync(at(keep));
      expect((await failure(push({ confirmMissing: true }))).message).toContain('the-guide');
      await write("DELETE FROM docs_attachments WHERE id = 'd1'");
      expect((await push()).status).toBe('pushed');
    }, 120_000);

    it('T16798: bytes that an earlier snapshot lost stop the next one once a document refers to them', async () => {
      const { at, put, write, push, codes, snapshots } = await withFiles();
      const text = '# nobody refers to this yet\n';
      const sha = sha256Hex(Buffer.from(text));
      const spare = `blobs/blobs/${sha}`;
      put(spare, text);
      expect((await push()).status).toBe('pushed');
      fs.rmSync(at(spare));
      expect((await push()).warnings.map((w) => w.code)).toContain(MISSING);
      await write(
        `INSERT INTO docs_attachments (id, sha256, attachment_json, slug) VALUES ('d2', '${sha}', '{"kind":"blob"}', 'late')`,
      );
      const before = snapshots();
      for (const confirmMissing of [false, true]) {
        expect((await failure(push({ confirmMissing }))).message).toContain(
          `${spare} (document "late")`,
        );
      }
      expect(snapshots()).toBe(before);
      expect(await codes()).toContain(MISSING);
      await write("DELETE FROM docs_attachments WHERE id = 'd2'");
      expect((await push({ confirmMissing: true })).status).toBe('pushed');
      expect(await codes()).not.toContain(MISSING);
    }, 120_000);

    it('T16798: a file on disk that the snapshot does not carry is missing like any other', async () => {
      const { a, at, bytes, push } = await withFiles();
      // A bundle carries no links, so the path exists here and is not in the snapshot.
      const link = (rel: string) => {
        const kept = path.join(a.root, path.basename(rel));
        fs.renameSync(at(rel), kept);
        fs.symlinkSync(kept, at(rel));
        expect(fs.existsSync(at(rel))).toBe(true);
      };
      link('notes/n1.md');
      const first = await push();
      expect(first.status).toBe('pushed');
      expect(first.warnings.find((w) => w.code === MISSING)?.message).toContain('notes/n1.md');

      link(bytes);
      forgetFiles(a);
      const refused = await failure(push({ confirmMissing: true }));
      expect(refused.message).toContain(`${bytes} (document "the-guide")`);
    }, 120_000);

    it('T16798: a push whose answer was lost still knows what its snapshot lacks', async () => {
      const { a, at, write, push, codes } = await withFiles();
      fs.rmSync(at('notes/n1.md'));
      let marked = '';
      fake.afterCheckpoint = {
        deviceId: a.deviceId,
        run: async () => {
          marked = fs.readFileSync(a.state.path, 'utf8');
        },
      };
      await push();
      // The process died before it recorded the stored snapshot.
      expect(marked).toContain('pushInFlight');
      fs.writeFileSync(a.state.path, marked);
      await write(insertTask('T65', 'go on'));
      const next = await push();
      expect(next.warnings.find((w) => w.code === MISSING)?.message).toContain('notes/n1.md');
      expect(await codes()).toContain(MISSING);
    }, 120_000);

    it("T16798: a plain pull brings a lost document back from another computer's snapshot, too", async () => {
      const { a, b, bDb, file: note } = await lostFile();
      fake.refuseDrops = false;
      fake.attachmentRoutes = false;
      const text = Buffer.from('# shared\n');
      const sha = createHash('sha256').update(text).digest('hex');
      const rel = path.join('.cleo', 'blobs', 'blobs', sha);
      const push = (m: Machine) => on(m, () => pushNexusVault(vopts(m, { allowUnreleased: true })));
      const aDb = path.join(a.root, '.cleo', 'cleo.db');
      fs.mkdirSync(path.dirname(path.join(b.root, rel)), { recursive: true });
      fs.writeFileSync(path.join(b.root, rel), text);
      await on(b, async () =>
        (await storeOf(bDb)).exec(
          `INSERT INTO docs_attachments (id, sha256, attachment_json, slug) VALUES ('d1', '${sha}', '{"kind":"blob"}', 'shared')`,
        ),
      );
      expect((await push(b)).status).toBe('pushed');
      await sync(a);
      await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
      expect(fs.existsSync(path.join(a.root, rel))).toBe(true);
      // Only rows change in B's next snapshot, so A may push over it.
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T66', 'rows only')));
      expect((await push(b)).status).toBe('pushed');

      fs.rmSync(path.join(a.root, rel));
      const edited = path.join(a.root, '.cleo', 'adrs', 'adr-1.md');
      fs.writeFileSync(edited, '# edited on A\n');
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T67', 'from A')));
      const refused = await failure(push(a));
      expect(refused.message).toContain('document "shared"');
      expect(refused.fix).toContain('`cleo cloud pull` brings the files back');
      const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
      expect(pulled).toMatchObject({ status: 'restored', replica: null });
      expect(fs.readFileSync(path.join(a.root, rel), 'utf8')).toBe('# shared\n');
      expect(fs.readFileSync(edited, 'utf8')).toBe('# edited on A\n');
      expect((await push(a)).status).toBe('pushed');

      // Edited on both sides: neither edit is thrown away.
      await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
      expect(fs.readFileSync(note, 'utf8')).toBe('# edited on A\n');
      fs.writeFileSync(note, '# edited on B\n');
      expect((await push(b)).status).toBe('pushed');
      fs.writeFileSync(edited, '# edited on A again\n');
      const both = await failure(on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' }))));
      expect(both.code).toBe('E_NEXUS_VAULT_LOCAL_CHANGES');
      expect(both.message).toContain('adrs/adr-1.md');
      expect(fs.readFileSync(edited, 'utf8')).toBe('# edited on A again\n');
      expect(fs.existsSync(note)).toBe(true);
    }, 120_000);

    it('T16798: a sudden large loss stops the snapshot, unless a CLEO command said that it removed the files', async () => {
      const { a, at, push, codes, snapshots } = await withFiles();
      const before = snapshots();
      fs.rmSync(at('plans'), { recursive: true });
      const folder = await failure(push());
      expect(folder.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(folder.message).toContain('the whole folder plans (12 files)');
      for (let i = 0; i < 20; i++) fs.rmSync(at(`notes/n${i}.md`));
      expect((await failure(push())).message).toContain('plans (12 files)');
      expect(snapshots()).toBe(before);

      const { noteRemovedFiles, readRemovedFiles } = await import('../../store/blob-keep.js');
      const cleo = path.join(a.root, '.cleo');
      noteRemovedFiles(
        cleo,
        Array.from({ length: 12 }, (_, i) => at(`plans/p${i}.md`)),
      );
      expect((await failure(push())).message).toContain('20 of 7');
      noteRemovedFiles(
        cleo,
        Array.from({ length: 20 }, (_, i) => at(`notes/n${i}.md`)),
      );
      expect((await push()).status).toBe('pushed');
      expect(await codes()).not.toContain(MISSING);
      expect(readRemovedFiles(cleo).size).toBe(0);
    }, 120_000);

    it('T16798: without a list of the last snapshot it is read from the snapshot, and the push stops when that fails', async () => {
      const { a, at, bytes, put, write, push, snapshots } = await withFiles();
      forgetFiles(a);
      fs.rmSync(at(bytes));
      const before = snapshots();
      // One failed download is tried again.
      fake.failDownloads = 1;
      expect((await failure(push())).message).toContain('document "the-guide"');
      fake.failDownloads = 2;
      const stopped = await failure(push());
      expect(stopped.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(stopped.message).toContain('could not read it now');
      expect(stopped.fix).toContain('run the same command again');
      expect(snapshots()).toBe(before);
      expect((await failure(push())).message).toContain('document "the-guide"');

      put(bytes, '# the guide\n');
      await write(insertTask('T63', 'go on'));
      expect((await push()).status).toBe('pushed');
    }, 120_000);

    it('T16798: a last snapshot that is gone for good stops nobody, and its documents without bytes stay named', async () => {
      const { a, at, bytes, put, write, push, codes } = await withFiles();
      forgetFiles(a);
      fs.rmSync(at(bytes));
      const blob = fake.blobs.get(fake.stream(STREAM).checkpoints.at(-1)?.blobSha256 ?? '');
      if (!blob) throw new Error('fixture: no snapshot bytes');
      blob.bytes = null;
      await write(insertTask('T63', 'go on'));
      const pushed = await push();
      expect(pushed.status).toBe('pushed');
      expect(pushed.warnings.map((w) => w.code)).toContain('W_NEXUS_FILES_NOT_COMPARED');
      const told = pushed.warnings.find((w) => w.code === MISSING)?.message;
      expect(told).toContain(bytes);
      expect(told).toContain(`Snapshot ${pushed.parentCheckpointId} could not be read`);

      // The next ones go out, too; nothing but the bytes or the end of the document ends it.
      await write(insertTask('T68', 'and on'));
      const next = await push({ confirmMissing: true });
      expect(next.status).toBe('pushed');
      expect(next.warnings.find((w) => w.code === MISSING)?.message).toContain(bytes);
      expect((await push({ confirmMissing: true })).status).toBe('up-to-date');
      expect(await codes()).toContain(MISSING);
      put(bytes, '# the guide\n');
      expect((await push()).status).toBe('pushed');
      expect(await codes()).not.toContain(MISSING);

      // Had again, so it is guarded again.
      fs.rmSync(at(bytes));
      expect((await failure(push({ confirmMissing: true }))).message).toContain('the-guide');
    }, 120_000);

    it('T16798: a pull puts the right bytes of a damaged document back and keeps the damaged copy', async () => {
      const { a, at, bytes, put, write, push, codes } = await withFiles();
      put(bytes, '# the gui');
      put('notes/n1.md', 'edited since');
      await write(insertTask('T69', 'meanwhile'));
      const refused = await failure(push());
      expect(refused.message).toContain('document "the-guide"');
      expect(refused.fix).toContain('`cleo cloud pull` brings the files back');
      const pull = () =>
        on(a, () => restoreNexusVault(vopts(a, { mode: 'pull', releaseStore: async () => {} })));
      const pulled = await pull();
      expect(pulled.status).toBe('restored');
      expect(pulled.warnings.find((w) => w.code === 'W_NEXUS_FILES_REPAIRED')?.message).toContain(
        bytes,
      );
      expect(fs.readFileSync(at(bytes), 'utf8')).toBe('# the guide\n');
      expect(fs.readFileSync(at('notes/n1.md'), 'utf8')).toBe('edited since');
      const kept = `backups/damaged-files/${bytes}.${sha256Hex(Buffer.from('# the gui')).slice(0, 16)}`;
      expect(fs.readFileSync(at(kept), 'utf8')).toBe('# the gui');
      expect((await push()).status).toBe('pushed');
      expect(await codes()).not.toContain(REFUSED);
      expect((await pull()).status).toBe('up-to-date');
      // The damaged copy stays on this computer.
      const { dir } = await unpackHead(a, 'after-repair');
      const names = fs.readdirSync(dir, { recursive: true }).map(String);
      expect(names.some((n) => n.endsWith(path.basename(bytes)))).toBe(true);
      expect(names.filter((n) => n.includes('damaged-files'))).toEqual([]);
    }, 120_000);

    it('T16798: files of a folder that no snapshot carries any more are not missing', async () => {
      const { a, write, push } = await withFiles();
      const state = JSON.parse(fs.readFileSync(a.state.path, 'utf8'));
      for (const account of Object.values<{
        streams: Record<string, { files?: Record<string, string> }>;
      }>(state.accounts)) {
        for (const { files } of Object.values(account.streams))
          for (let i = 0; files && i < 12; i++) files[`cache/c${i}.json`] = '0'.repeat(32);
      }
      fs.writeFileSync(a.state.path, JSON.stringify(state));
      await write(insertTask('T70', 'go on'));
      const pushed = await push();
      expect(pushed.status).toBe('pushed');
      expect(pushed.warnings.map((w) => w.code)).not.toContain(MISSING);
    }, 120_000);

    it('T16797: a retired store names the command that sends what it still holds, and it does', async () => {
      const { a, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no B');
      const { getNexusCloudStatus } = await import('../nexus-cloud-status.js');
      await sync(b);
      const old = b.replicaId;
      const last = fake
        .stream(STREAM)
        .segments.filter((x) => x.replicaId === old)
        .at(-1);
      // As its owner retires it on the website: nobody follows it.
      fake.retirements.set(old, { successor: null, lastReplicaSeq: last?.replicaSeq ?? null });
      fake.statusInFull = true;
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T42', 'after the retirement')));

      const pushed = await failure(
        on(b, () => pushNexusVault(vopts(b, { allowUnreleased: true }))),
      );
      expect(pushed.message).toContain('retired');
      expect(pushed.fix).toContain('cleo project link --rebind');
      const synced = await on(b, () =>
        cloudSync(vopts(b, { scope: 'project', allowUnreleased: true })),
      );
      expect(synced.streams[0]).toMatchObject({ status: 'failed', fix: pushed.fix });
      const st = await on(b, () => getNexusCloudStatus(vopts(b)));
      expect(st.verdict).toBe('attention');
      expect(st.warnings.find((w) => w.code === 'W_NEXUS_REPLICA_RETIRED')?.message).toMatch(
        /retired .*since .*cleo project link --rebind/s,
      );

      const attached = await on(b, () =>
        attachProjectReplica({
          apiUrl: API,
          bearer: b.token,
          deviceId: b.deviceId,
          projectId: REMOTE_PROJECT,
          projectRoot: b.root,
          cliVersion: '2026.12.35',
          rebind: true,
          fetch: fake.fetch,
        }),
      );
      b.replicaId = attached.replica.replicaId;
      link(b);
      await sync(b);
      await sync(a);
      expect(sql(a, "SELECT title FROM tasks_tasks WHERE id = 'T42'")).toEqual([
        { title: 'after the retirement' },
      ]);
    }, 120_000);

    it('T13867: a store that reads snapshots only is behind once the journal moves past the head: pull refuses, verify says behind, never up-to-date or match', async () => {
      fake.streamReaderRequired = true;
      const { a, aDb } = await journalDevices(false);
      // B restores the genesis and never joins the journal: it reads snapshots only.
      const { b, bDb } = await restoredJoiner();
      // The restored bundle carries no genesis cut of A's: B does not pass for a journal reader.
      expect(await on(b, () => readGenesisCut(bDb, STREAM))).toBeUndefined();
      expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
        'up-to-date',
      );
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
      // A writes through the journal: a segment past the head checkpoint.
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T3', 'from A')));
      await sync(a);
      const pulled = await failure(on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' }))));
      expect(pulled.code).toBe('E_NEXUS_VAULT_BEHIND');
      expect(pulled.message).toContain('reads snapshots only');
      expect(pulled.fix).toContain('cleo sync enable push');
      const verified = await on(b, () => verifyNexusVault(vopts(b)));
      expect(verified.verdict).toBe('behind');
      expect(verified.remedy).toContain('cleo sync enable push');
      // A genesis cut alone (as a restored bundle could carry A's) does not make B a journal reader.
      await on(b, async () => {
        const db = await storeOf(bDb);
        db.exec(
          'CREATE TABLE IF NOT EXISTS _sync_meta (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)',
        );
        db.prepare(
          'INSERT INTO _sync_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        ).run(`${GENESIS_CUT_KEY_PREFIX}${STREAM}`, '0', '2026-10-17');
      });
      expect(await on(b, () => readGenesisCut(bDb, STREAM))).toBe(0);
      const cutOnly = await failure(on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' }))));
      expect(cutOnly.code).toBe('E_NEXUS_VAULT_BEHIND');
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('behind');
      // A device that writes the journal is not held behind by it.
      expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
      // This client sent the stream-reader header throughout; a client without it (released
      // v2026.10.19) is refused a v3 stream's reads by a T13876 server, never shown it as current.
      const old = await fake.fetch(`${API}/v1/streams/${encodeURIComponent(STREAM)}/checkpoints`, {
        headers: { authorization: `Bearer ${b.token}` },
      });
      expect(old.status).toBe(409);
      expect(JSON.stringify(await old.json())).toContain('E_STREAM_VERSION');
    });

    it('T16333: a store whose sync was turned off on purpose is told so by verify, sync and pull, never to turn it on', async () => {
      const { a, aDb } = await journalDevices(false);
      const { b, bDb } = await restoredJoiner();
      vi.stubEnv('CLEO_AGENT_ID', 'agent-b');
      await on(b, async () => {
        const { disableSyncStore } = await import('../nexus-sync-switch.js');
        const opts = { scope: 'project', projectRoot: b.root } as const;
        await disableSyncStore({ ...opts, reason: 'backlog under repair' });
        // A repeat without a reason keeps the record.
        const again = await disableSyncStore(opts);
        expect(again.disabled).toMatchObject({ by: 'agent-b', reason: 'backlog under repair' });
        (await storeOf(bDb))
          .prepare(
            `INSERT INTO _sync_inbox (stream, seq, txn_idx, replica_id, replica_seq, device_id, schema_version, txn_json, hlc, status, staged_at)
             VALUES (?, 1, 0, 'r', 1, 'd', 1, '{}', 'h', 'staged', 'x')`,
          )
          .run(STREAM);
      });
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T3', 'from A')));
      await sync(a);
      const verified = await on(b, () => verifyNexusVault(vopts(b)));
      expect(verified.verdict).toBe('behind');
      expect(verified.syncDisabled).toMatchObject({
        by: 'agent-b',
        reason: 'backlog under repair',
      });
      const pulled = await failure(on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' }))));
      expect(pulled.code).toBe('E_NEXUS_VAULT_BEHIND');
      const synced = await failure(
        on(b, () => cloudSync(vopts(b, { scope: 'project', allowUnreleased: true }))),
      );
      expect(synced.code).toBe('E_SYNC_DISABLED');
      for (const advice of [verified.remedy, pulled.fix, synced.fix]) {
        expect(advice).toContain('turned off on purpose by agent-b');
        expect(advice).toContain('a dry run without --apply');
        expect(advice).toContain('1 received change(s) wait');
        expect(advice).not.toContain('sync enable');
      }
    });

    it('T13867: on a journal head, a table only snapshots carry is listed but does not decide the verdict', async () => {
      const { a, aDb } = await journalDevices(false);
      await on(a, async () =>
        (await storeOf(aDb)).exec(
          "INSERT INTO schedules (schedule_id, cron_expr, title) VALUES ('s-t13867', '0 * * * *', 'machine-local schedule')",
        ),
      );
      const v = await on(a, () => verifyNexusVault(vopts(a)));
      expect(v.tables.find((r) => r.table === 'schedules')?.match).toBe(false);
      expect(v.verdict).toBe('match');
      expect(v.warnings.find((w) => w.code === 'W_NEXUS_VAULT_SNAPSHOT_ONLY')?.message).toContain(
        'schedules',
      );
    });

    it('AC1: with sync.push on, cloud push checkpoints at the sealed journal hwm with no delta segment; the server v3 rule accepts it', async () => {
      const { a, aDb, genesis } = await journalDevices(true);
      // A write not sealed yet: the push seals and pushes it first.
      await on(a, async () => {
        (await storeOf(aDb)).exec("UPDATE tasks_tasks SET title = 'edited' WHERE id = 'T2'");
      });
      const s = fake.stream(STREAM);
      const pushed = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      expect(pushed.status).toBe('pushed');
      expect(pushed.deltaSegmentSeq).toBeNull();
      // Every segment on the stream is a journal segment its replica persisted: no synthetic one.
      const aSegments = await on(a, async () =>
        Number(
          (
            (await storeOf(aDb))
              .prepare('SELECT count(*) AS n FROM _sync_segment WHERE replica_id = ?')
              .get(a.replicaId) as { n: number }
          ).n,
        ),
      );
      expect(s.segments.filter((x) => x.replicaId === a.replicaId)).toHaveLength(aSegments);
      expect(s.checkpoints).toHaveLength(2);
      const cp = s.checkpoints[1];
      expect(cp?.checkpointId).toBe(pushed.snapshot?.checkpointId);
      expect(cp?.parentCheckpointId).toBe(genesis.checkpointId);
      expect(manifestVersion(cp?.manifest ?? { schemaVersion: 1, tables: {} })).toBe(3);
      // At the sealed high-water mark: the stream's head, which A's pull position reached.
      expect(cp?.coversSeq).toBe(s.segments.at(-1)?.seq);
      expect(await on(a, async () => readStreamCursor(await storeOf(aDb), STREAM)?.after)).toBe(
        cp?.coversSeq,
      );
      expect(cp?.manifest.tables['tasks_tasks']?.rows).toBe(4);
      expect(cp?.manifest).toMatchObject({ pending: [], voided: [], revived: [], pruned: {} });
      // Nothing new since: no second checkpoint.
      expect((await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })))).status).toBe(
        'up-to-date',
      );
      expect(s.checkpoints).toHaveLength(2);
      // With sync.push off the vault push stays refused, as before.
      await on(a, async () => {
        setSyncFlag(await storeOf(aDb), 'sync.push', false, { allowUnreleased: true });
      });
      const off = await failure(on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true }))));
      expect(off.code).toBe('E_NEXUS_VAULT_STREAM_UPGRADED');
      expect(s.checkpoints).toHaveLength(2);
    });

    it('AC1: a new doc is snapshot-authoritative: no delta segment, and a server without the exemption refuses with a clear message', async () => {
      const { a, aDb } = await journalDevices(false);
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T3', 'from A')));
      fs.mkdirSync(path.join(a.root, '.cleo', 'adrs'), { recursive: true });
      fs.writeFileSync(path.join(a.root, '.cleo', 'adrs', 'adr-1.md'), '# ADR 1\n');
      const s = fake.stream(STREAM);
      const filesBefore = s.checkpoints[0]?.manifest.tables['zz_vault_files']?.rows ?? 0;
      // An older server reconciles the file inventory against the journal: refused, nothing written.
      fake.snapshotAuthoritativeKeys = false;
      const refused = await failure(
        on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true }))),
      );
      expect(refused.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(refused.fix).toContain('snapshot-authoritative');
      expect(s.checkpoints).toHaveLength(1);
      const segments = s.segments.length;
      fake.snapshotAuthoritativeKeys = true;
      const pushed = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      expect(pushed.status).toBe('pushed');
      expect(pushed.deltaSegmentSeq).toBeNull();
      expect(s.segments).toHaveLength(segments);
      const cp = s.checkpoints.at(-1);
      expect(cp?.manifest.tables['zz_vault_files']?.rows).toBe(filesBefore + 1);
      expect(cp?.manifest.tables['tasks_tasks']?.rows).toBe(3);
      // The journal's numbering is untouched: its next segment follows on.
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T4', 'from A')));
      expect((await sync(a))?.sent).toBe(1);
      const own = s.segments.filter((x) => x.replicaId === a.replicaId).map((x) => x.replicaSeq);
      expect(own).toEqual(own.map((_, i) => i));
      expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
    });

    it('a write racing the snapshot is never a voided delete: the push syncs and snapshots again, and refuses if it keeps moving', async () => {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no device B');
      await on(b, async () => (await storeOf(bDb)).exec("DELETE FROM tasks_tasks WHERE id = 'T9'"));
      await sync(b);
      await sync(a);
      const s = fake.stream(STREAM);
      // A writes between the push's sync and its snapshot (after the pull's listing, at the push's).
      // `pick` chooses which checkpoint listings write: each attempt lists twice (the pull, then the push).
      let raced = 0;
      const racing = (pick: (listing: number) => boolean) => {
        let lists = 0;
        const fetch: FetchLike = async (input, init) => {
          const url = String(input instanceof Request ? input.url : input);
          if ((init?.method ?? 'GET') === 'GET' && url.endsWith('/checkpoints')) {
            lists += 1;
            if (pick(lists)) {
              await on(a, async () =>
                (await storeOf(aDb)).exec(insertTask(`R${++raced}`, 'raced')),
              );
            }
          }
          return fake.fetch(input, init);
        };
        return fetch;
      };
      const pushed = await on(a, () =>
        pushNexusVault(vopts(a, { allowUnreleased: true, fetch: racing((n) => n === 2) })),
      );
      expect(pushed.status).toBe('pushed');
      const cp = s.checkpoints.at(-1);
      // B's applied delete stays applied; the raced row travelled through the journal first.
      expect(cp?.manifest.voided).toEqual([]);
      expect(cp?.manifest.tables['tasks_tasks']?.rows).toBe(4);
      expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
      await sync(b);
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
      // A store that keeps moving is refused, nothing written.
      const checkpoints = s.checkpoints.length;
      const moving = await failure(
        on(a, () =>
          pushNexusVault(vopts(a, { allowUnreleased: true, fetch: racing((n) => n % 2 === 0) })),
        ),
      );
      expect(moving.code).toBe('E_NEXUS_SYNC_REFUSED');
      expect(moving.message).toContain('changed while it was snapshotted');
      expect(s.checkpoints).toHaveLength(checkpoints);
      // Once quiet, the next push voids nothing of its own.
      const next = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      expect(next.status).toBe('pushed');
      expect(s.checkpoints.at(-1)?.manifest.voided).toEqual([]);
    });

    it('AC2+AC3: a store restored from a journal checkpoint binds its own replica, resumes at its coversSeq and never re-sends inherited rows', async () => {
      const { a, aDb } = await journalDevices(false);
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T3', 'from A')));
      await sync(a);
      const pushed = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      const s = fake.stream(STREAM);
      const cp = s.checkpoints.find((c) => c.checkpointId === pushed.snapshot?.checkpointId);
      if (!cp) throw new Error('no journal checkpoint');
      expect(cp.coversSeq).toBeGreaterThan(0);

      const { b, bDb } = await restoredJoiner();
      expect(b.replicaId).not.toBe(a.replicaId);
      expect(
        await on(b, async () =>
          (await storeOf(bDb)).prepare("SELECT title FROM tasks_tasks WHERE id = 'T3'").get(),
        ),
      ).toEqual({ title: 'from A' });
      expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
        'joined',
      );
      // AC3: the pull resumes right after the checkpoint it restored.
      expect(await on(b, async () => readStreamCursor(await storeOf(bDb), STREAM))).toEqual(
        cursorFromCheckpoint(cp),
      );
      // AC2: the rows it inherited never travel again.
      const segments = s.segments.length;
      expect((await sync(b))?.sent).toBe(0);
      expect(s.segments).toHaveLength(segments);
      expect(s.segments.filter((x) => x.replicaId === b.replicaId)).toEqual([]);
      // Its own new write goes out alone, under its own replica.
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T10', 'from B')));
      expect((await sync(b))?.sent).toBe(1);
      const own = s.segments.filter((x) => x.replicaId === b.replicaId);
      expect(own).toHaveLength(1);
      expect(own[0]?.deltas).toEqual({ tasks_tasks: { created: 1, deleted: 0 } });
      await sync(a);
      expect(
        await on(a, async () =>
          (await storeOf(aDb)).prepare("SELECT title FROM tasks_tasks WHERE id = 'T10'").get(),
        ),
      ).toEqual({ title: 'from B' });
    });

    it("a stale device never drops another device's files: refused as behind, --force pushes a labelled fork; journal-only movement still pushes", async () => {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no device B');
      const s = fake.stream(STREAM);
      const push = (m: Machine, extra: Record<string, unknown> = {}) =>
        on(m, () => pushNexusVault(vopts(m, { allowUnreleased: true, ...extra })));
      // Journal-only movement: B checkpoints; A, which never pulled that snapshot, still pushes.
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T30', 'from B')));
      expect((await push(b)).status).toBe('pushed');
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T31', 'from A')));
      expect((await push(a)).status).toBe('pushed');
      // B adds a doc and pushes it; A never pulls, writes a task and pushes.
      await sync(b);
      fs.mkdirSync(path.join(b.root, '.cleo', 'adrs'), { recursive: true });
      fs.writeFileSync(path.join(b.root, '.cleo', 'adrs', 'adr-b.md'), '# ADR B\n');
      const fromB = await push(b);
      expect(fromB.status).toBe('pushed');
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T32', 'from A')));
      const checkpoints = s.checkpoints.length;
      const behind = await failure(push(a));
      expect(behind.code).toBe('E_NEXUS_VAULT_BEHIND');
      expect(behind.fix).toContain('--force');
      expect(s.checkpoints).toHaveLength(checkpoints);
      expect(s.headCheckpointId).toBe(fromB.snapshot?.checkpointId);
      // The named remedy: a pull brings in B's file and leaves the journal tables alone.
      const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
      expect(pulled.status).toBe('restored');
      expect(fs.readFileSync(path.join(a.root, '.cleo', 'adrs', 'adr-b.md'), 'utf8')).toBe(
        '# ADR B\n',
      );
      const aRows = async () =>
        on(a, async () =>
          Number(
            (
              (await storeOf(aDb)).prepare('SELECT count(*) AS n FROM tasks_tasks').get() as {
                n: number;
              }
            ).n,
          ),
        );
      expect(
        await on(a, async () =>
          (await storeOf(aDb)).prepare("SELECT title FROM tasks_tasks WHERE id = 'T32'").get(),
        ),
      ).toEqual({ title: 'from A' });
      const after = await push(a);
      expect(after.status).toBe('pushed');
      expect(after.forked).toBe(false);
      const head = s.checkpoints.at(-1);
      // The head carries B's file and A's write.
      expect(head?.manifest.tables['zz_vault_files']).toEqual(
        s.checkpoints.find((c) => c.checkpointId === fromB.snapshot?.checkpointId)?.manifest.tables[
          'zz_vault_files'
        ],
      );
      expect(head?.manifest.tables['tasks_tasks']?.rows).toBe(await aRows());
      // B adds another doc; A writes and pushes with --force: a fork labelled over B's snapshot.
      await sync(b);
      fs.writeFileSync(path.join(b.root, '.cleo', 'adrs', 'adr-b2.md'), '# ADR B2\n');
      expect((await push(b)).status).toBe('pushed');
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T33', 'from A')));
      expect((await failure(push(a))).code).toBe('E_NEXUS_VAULT_BEHIND');
      const forced = await push(a, { force: true });
      expect(forced.status).toBe('pushed');
      expect(forced.forked).toBe(true);
      expect(isVaultForkManifest(s.checkpoints.at(-1)?.manifest ?? { tables: {} })).toBe(true);
    });

    it('a merge-joined store with no synced snapshot: refused as behind, the pull remedy brings it level, and its push lands', async () => {
      const { a, aDb } = await journalDevices(false);
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T3', 'from A')));
      await sync(a);
      const { m: b, dbPath: bDb } = await journalMachine('b');
      const joined = await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })));
      expect(joined.status).toBe('joined');
      expect(joined.merged).not.toBeNull();
      await on(b, async () => {
        setSyncFlag(await storeOf(bDb), 'sync.pull', true, { allowUnreleased: true });
      });
      const push = () => on(b, () => pushNexusVault(vopts(b, { allowUnreleased: true })));
      const s = fake.stream(STREAM);
      const checkpoints = s.checkpoints.length;
      const behind = await failure(push());
      expect(behind.code).toBe('E_NEXUS_VAULT_BEHIND');
      expect(behind.fix).toContain('cleo cloud pull');
      expect(s.checkpoints).toHaveLength(checkpoints);
      const pulled = await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })));
      expect(pulled.status).toBe('restored');
      const pushed = await push();
      expect(pushed.status).toBe('pushed');
      expect(pushed.forked).toBe(false);
      const bRows = await on(b, async () =>
        Number(
          (
            (await storeOf(bDb)).prepare('SELECT count(*) AS n FROM tasks_tasks').get() as {
              n: number;
            }
          ).n,
        ),
      );
      expect(s.checkpoints.at(-1)?.manifest.tables['tasks_tasks']?.rows).toBe(bRows);
      expect(bRows).toBeGreaterThanOrEqual(3);
    });

    it('T13777: a portable table the journal does not carry is named snapshot-authoritative, only to a server that takes the list', async () => {
      const { a, aDb } = await journalDevices(false);
      const s = fake.stream(STREAM);
      // A session's task-work row: portable, still exempt from row identity, never journaled.
      await on(a, async () => {
        const db = await storeOf(aDb);
        db.exec(insertTask('T3', 'from A'));
        db.exec(
          "INSERT INTO tasks_sessions (id, name, started_at) VALUES ('ses_t13777', 'work', '2026-10-16 09:00:00')",
        );
        db.exec(
          "INSERT INTO tasks_task_work_history (session_id, task_id, set_at) VALUES ('ses_t13777', 'T3', '2026-10-16 09:00:01')",
        );
      });
      // A server without the list: refused, naming the cause, nothing written.
      fake.features = undefined;
      const old = await failure(on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true }))));
      expect(old.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(old.message).toContain('manifest.snapshot-authoritative');
      expect(old.message).toContain('tasks_task_work_history');
      expect(s.checkpoints).toHaveLength(1);
      // A server that takes it: the checkpoint names the table and lands.
      fake.features = [NEXUS_FEATURE_MANIFEST_SNAPSHOT_AUTHORITATIVE];
      const pushed = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      expect(pushed.status).toBe('pushed');
      const cp = s.checkpoints.at(-1);
      expect(cp?.manifest.snapshotAuthoritative).toContain('tasks_task_work_history');
      expect(cp?.manifest.snapshotAuthoritative).not.toContain('tasks_tasks');
      expect(cp?.manifest.tables['tasks_task_work_history']?.rows).toBeGreaterThan(0);
      expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
      // More work rows later: the next checkpoint lands too, its list no longer than the parent's.
      await on(a, async () => {
        (await storeOf(aDb)).exec(
          "INSERT INTO tasks_task_work_history (session_id, task_id, set_at) VALUES ('ses_t13777', 'T3', '2026-10-16 09:00:02')",
        );
      });
      const again = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      expect(again.status).toBe('pushed');
      const next = s.checkpoints.at(-1)?.manifest.snapshotAuthoritative ?? [];
      expect(next.every((x) => cp?.manifest.snapshotAuthoritative?.includes(x))).toBe(true);
      // A refusal for an omitted list (an older cleo on another device) names the cause and the fix.
      await on(a, async () => {
        (await storeOf(aDb)).exec(
          "INSERT INTO tasks_task_work_history (session_id, task_id, set_at) VALUES ('ses_t13777', 'T3', '2026-10-16 09:00:03')",
        );
      });
      fake.refuseCheckpoint = ['authoritative-omitted'];
      const omitted = await failure(
        on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true }))),
      );
      expect(omitted.code).toBe('E_NEXUS_VAULT_REFUSED');
      expect(omitted.message).toContain('snapshot-authoritative list');
      expect(omitted.fix).toContain('upgrade cleo on the other devices');
    });

    it('T13808: a row local by its row-identity spec is out of the manifest: push lands, both devices verify match', async () => {
      const { m: a, dbPath: aDb } = await journalMachine();
      // Legacy duplicates from before the journal: a second handoff for one session stays local (no uid).
      await on(a, async () => {
        const db = await storeOf(aDb);
        db.exec(
          "INSERT INTO tasks_sessions (id, name, started_at) VALUES ('ses_t13808', 'dup', '2026-10-16 09:00:00')",
        );
        db.exec(
          `INSERT INTO tasks_session_handoff_entries (session_id, handoff_json, created_at) VALUES
             ('ses_t13808', '{"n":"first"}', '2026-10-16 09:00:01'),
             ('ses_t13808', '{"n":"second"}', '2026-10-16 09:00:02')`,
        );
      });
      await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
      await on(a, async () => {
        setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
      });
      const genesis = fake.stream(STREAM).checkpoints[0];
      expect(genesis?.manifest.tables['tasks_session_handoff_entries']?.rows).toBe(1);
      const { b, bDb } = await restoredJoiner();
      expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
        'joined',
      );
      await on(a, async () => (await storeOf(aDb)).exec(insertTask('T3', 'from A')));
      await sync(a);
      const pushed = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      expect(pushed.status).toBe('pushed');
      expect(
        fake.stream(STREAM).checkpoints.at(-1)?.manifest.tables['tasks_session_handoff_entries']
          ?.rows,
      ).toBe(1);
      expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
      await sync(b);
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
      expect(
        await on(b, async () =>
          (await storeOf(bDb))
            .prepare('SELECT count(*) AS n FROM tasks_session_handoff_entries WHERE uid IS NULL')
            .get(),
        ),
      ).toEqual({ n: 1 });
    });

    it('T13808: a parent of an older vault format counted local rows; the next checkpoint names them pruned and the row rule holds', () => {
      const tallies = { rows: { t: 5, u: 3 }, pending: [], voided: [], applied: [], pruned: {} };
      // The store holds 3 synced rows of t and 2 local ones the old format counted; u has none.
      const moved = formatTransitionPruned(2, tallies, { t: 3, u: 3 }, { t: 2 });
      expect(moved.pruned).toEqual({ t: 2 });
      expect(moved.tallies.rows).toEqual({ t: 3, u: 3 });
      // In the current format the parent already left them out: nothing is pruned.
      expect(formatTransitionPruned(3, tallies, { t: 3, u: 3 }, { t: 2 }).pruned).toEqual({});
      expect(formatTransitionPruned(4, tallies, { t: 3, u: 3 }, { t: 2 }).pruned).toEqual({});
      // Capped by the local rows the parent held: a shortfall they do not explain stays for the settle.
      expect(formatTransitionPruned(2, tallies, { t: 1, u: 3 }, { t: 2 }).pruned).toEqual({ t: 2 });
      // T13816 probe: the parent held 98 synced + 2 local; now 95 synced + 5 local. Only the 2 the
      // parent counted are pruned, leaving 3 rows short for the settle to refuse.
      const probe = formatTransitionPruned(
        2,
        { rows: { t: 100 }, pending: [], voided: [], applied: [], pruned: {} },
        { t: 95 },
        { t: 2 },
      );
      expect(probe.pruned).toEqual({ t: 2 });
      expect(probe.tallies.rows).toEqual({ t: 98 });
    });

    it('T13816: over a format-2 parent another device pushed, the pruned cap is the local rows in its bundle: old local rows here do not mask a lost synced row; with nothing lost the push passes the server rule', async () => {
      const { m: a, dbPath: aDb } = await journalMachine();
      const HANDOFF = 'tasks_session_handoff_entries';
      // Session x: one handoff (synced). Session y: two, the second local.
      await on(a, async () => {
        const db = await storeOf(aDb);
        db.exec(
          "INSERT INTO tasks_sessions (id, name, started_at) VALUES ('ses_x', 'x', '2026-09-30 09:00:00'), ('ses_y', 'y', '2026-09-30 09:00:00')",
        );
        db.exec(
          `INSERT INTO tasks_session_handoff_entries (session_id, handoff_json, created_at) VALUES
             ('ses_x', '{"n":"x"}', '2026-09-30 09:00:01'),
             ('ses_y', '{"n":"y1"}', '2026-09-30 09:00:02'),
             ('ses_y', '{"n":"y2"}', '2026-09-30 09:00:03')`,
        );
      });
      await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
      await on(a, async () => {
        setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
      });
      const { b } = await restoredJoiner();
      expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
        'joined',
      );
      const s = fake.stream(STREAM);
      const g3 = s.checkpoints[0];
      if (!g3) throw new Error('no genesis');
      expect(g3.manifest.tables[HANDOFF]?.rows).toBe(2);

      // B pushes the head as an older CLEO did: format 2, its one local row counted (3 rows).
      for (const m of [a, b]) {
        await on(m, async () => unlockNexusAccountKey(await connectNexusVault(vopts(m))));
      }
      const jb = new Journal({
        http: new Http({ baseUrl: API, token: b.token, deviceId: b.deviceId, fetch: fake.fetch }),
        streamId: STREAM,
        replicaId: b.replicaId,
        deviceId: b.deviceId,
        signing: b.keys.signing,
        key: projectDataKey(),
        fetch: fake.fetch,
      });
      const { bundle } = await jb.restoreCheckpoint(
        g3.checkpointId,
        new Map([[a.deviceId, a.keys.signing.publicKey]]),
      );
      const x = path.join(b.root, 'g2x');
      fs.mkdirSync(x);
      fs.writeFileSync(path.join(x, 'b.tar.gz'), bundle);
      await tarExtract({ file: path.join(x, 'b.tar.gz'), cwd: x });
      const bm = JSON.parse(
        fs.readFileSync(path.join(x, 'manifest.json'), 'utf8'),
      ) as PortableBundleManifest;
      const section = bm.projects[0];
      const primary = section?.databases.find((d) => d.relPath === 'cleo.db');
      if (!section || !primary) throw new Error('fixture: no primary store');
      const hashKey = deriveKey(projectDataKey(), 'vault-manifest');
      const v2 = buildVaultManifest(path.join(x, primary.bundlePath), {
        scope: 'project',
        hashKey,
        root: section.originalPath ?? section.originalRoot,
        countLocalRows: true,
      });
      expect(v2.manifest.tables[HANDOFF]?.rows).toBe(3);
      s.checkpoints.length = 0;
      s.headCheckpointId = null;
      const g2 = await jb.pushCheckpoint({
        bundle,
        manifest: {
          ...g3.manifest,
          tables: {
            ...g3.manifest.tables,
            [HANDOFF]: v2.manifest.tables[HANDOFF] ?? { rows: 0, hash: '' },
            [VAULT_FORMAT_KEY]: vaultFormatEntry(hashKey, 2),
          },
        },
        cursor: cursorFromCheckpoint(g3),
        parentCheckpointId: null,
        // Under the genesis id: both stores' pull positions name it.
        checkpointId: g3.checkpointId,
      });
      expect(g2.deviceId).toBe(b.deviceId);

      // On A: x's synced handoff lost outside the journal, and a local row the parent never held,
      // stamped before it. Capping by A's local rows (2) would prune both and mask the loss.
      const lost = await on(a, async () => {
        const db = await storeOf(aDb);
        db.exec("INSERT INTO cleo_trigger_suspend (scope) VALUES ('capture')");
        const row = db
          .prepare("SELECT * FROM tasks_session_handoff_entries WHERE session_id = 'ses_x'")
          .get() as Record<string, string | number | null>;
        db.exec("DELETE FROM tasks_session_handoff_entries WHERE session_id = 'ses_x'");
        db.exec("DELETE FROM cleo_trigger_suspend WHERE scope = 'capture'");
        db.exec(
          `INSERT INTO tasks_session_handoff_entries (session_id, handoff_json, created_at) VALUES ('ses_y', '{"n":"y3"}', '2026-09-30 09:00:04')`,
        );
        return row;
      });
      const refused = await failure(
        on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true }))),
      );
      expect({ code: refused.code, message: refused.message }).toMatchObject({
        code: 'E_NEXUS_VAULT_REFUSED',
        message: expect.stringContaining(HANDOFF),
      });
      expect(refused.message).toContain('vault format 2');
      expect(refused.fix).toContain('cleo cloud pull --force');
      expect(refused.fix).toContain('cleo cloud push --force');
      expect(refused.fix).not.toContain('cloud sync');
      expect(s.checkpoints).toHaveLength(1);

      // Nothing lost: the push prunes only the one local row the parent's bundle held.
      await on(a, async () => {
        const db = await storeOf(aDb);
        db.exec("INSERT INTO cleo_trigger_suspend (scope) VALUES ('capture')");
        const cols = Object.keys(lost);
        db.prepare(
          `INSERT INTO tasks_session_handoff_entries (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        ).run(...cols.map((c) => lost[c] ?? null));
        db.exec("DELETE FROM cleo_trigger_suspend WHERE scope = 'capture'");
      });
      const pushed = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
      expect(pushed.status).toBe('pushed');
      expect(pushed.parentCheckpointId).toBe(g2.checkpointId);
      const cp = s.checkpoints.at(-1);
      expect(cp?.manifest.pruned).toEqual({ [HANDOFF]: 1 });
      expect(cp?.manifest.tables[HANDOFF]?.rows).toBe(2);
    });
    it('a checkpoint with pending transactions restores on a new device, and they apply exactly once after a sync', async () => {
      const { a, aDb, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no device B');
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T20', 'held')));
      await sync(b);
      const s = fake.stream(STREAM);
      const held = s.segments.at(-1);
      if (!held) throw new Error('no segment from B');
      // A's clock runs an hour behind: B's write is past the skew bound, so A holds it (pending).
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() - 3_600_000);
        await sync(a);
        const pushed = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
        expect(pushed.status).toBe('pushed');
      } finally {
        vi.useRealTimers();
      }
      const cp = s.checkpoints.at(-1);
      if (!cp) throw new Error('no checkpoint');
      expect(cp.manifest.pending).toEqual([
        { replicaId: held.replicaId, replicaSeq: held.replicaSeq, txn: 0 },
      ]);
      expect(cp.coversSeq).toBeGreaterThanOrEqual(held.seq);

      // C, a new device, restores that checkpoint and joins.
      const c = await machine('c', DEVICE_C, REPLICA_C);
      fake.replicas.get(REMOTE_PROJECT)?.set(REPLICA_C, DEVICE_C);
      await restoreOntoB(c);
      const cDb = path.join(c.root, '.cleo', 'cleo.db');
      c.replicaId = await on(
        c,
        async () =>
          ensureProjectReplica(await storeOf(cDb), { dbPath: cDb, mode: 'live' }).replicaId,
      );
      fake.replicas.get(REMOTE_PROJECT)?.set(c.replicaId, DEVICE_C);
      link(c);
      // Only the unresolved receive row travelled, never A's applied history.
      expect(
        await on(c, async () =>
          (await storeOf(cDb)).prepare('SELECT replica_id, status FROM _sync_inbox').all(),
        ),
      ).toEqual([{ replica_id: held.replicaId, status: 'held-skew' }]);
      expect((await on(c, () => enableSyncPush(vopts(c, { allowUnreleased: true })))).status).toBe(
        'joined',
      );
      const applied = async (m: Machine, dbFile: string) =>
        on(m, async () => {
          const db = await storeOf(dbFile);
          return {
            rows: (
              db.prepare("SELECT count(*) AS n FROM tasks_tasks WHERE id = 'T20'").get() as {
                n: number;
              }
            ).n,
            inbox: db
              .prepare(
                'SELECT status FROM _sync_inbox WHERE stream = ? AND replica_id = ? AND replica_seq = ?',
              )
              .all(STREAM, held.replicaId, held.replicaSeq),
          };
        });
      await sync(c);
      await sync(c);
      expect(await applied(c, cDb)).toEqual({ rows: 1, inbox: [{ status: 'applied' }] });
      // A, its clock right again, applies it once too.
      await sync(a);
      await sync(a);
      expect(await applied(a, aDb)).toEqual({ rows: 1, inbox: [{ status: 'applied' }] });
    });

    it('AC4: cloud verify compares a journal store with the journal tallies past the head; without the journal it is unchanged', async () => {
      const { a, b, bDb } = await journalDevices(true);
      if (!b || !bDb) throw new Error('no device B');
      // The head is the genesis (2 rows); the journal carried two more since.
      const va = await on(a, () => verifyNexusVault(vopts(a)));
      expect(va.verdict).toBe('match');
      expect(rowsOf(va)).toMatchObject({ localRows: 4, cloudRows: 4, match: true });
      // B has not pulled A's write yet.
      const vb = await on(b, () => verifyNexusVault(vopts(b)));
      expect(vb.verdict).toBe('behind');
      expect(rowsOf(vb)).toMatchObject({ localRows: 3, cloudRows: 4, match: false });
      await sync(b);
      expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
      // A write B has not pushed.
      await on(b, async () => (await storeOf(bDb)).exec(insertTask('T11', 'from B')));
      const ahead = await on(b, () => verifyNexusVault(vopts(b)));
      expect(ahead.verdict).toBe('ahead');
      expect(rowsOf(ahead)).toMatchObject({ localRows: 5, cloudRows: 4, match: false });
      // Without the journal (no genesis cut) the head's own counts decide, as before.
      await on(b, async () => {
        (await storeOf(bDb)).exec("DELETE FROM _sync_meta WHERE key LIKE 'genesis_%'");
      });
      expect(rowsOf(await on(b, () => verifyNexusVault(vopts(b))))).toMatchObject({
        localRows: 5,
        cloudRows: 2,
        match: false,
      });
    });
  });

  it('two idle replicas syncing in a loop exchange no segments after the first round (T13256, §3.5 R7-7)', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    await on(a, async () => {
      setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
    });
    const { b, bDb } = await restoredJoiner();
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    const sync = async (m: Machine) => {
      const r = await on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true })));
      expect(r.streams[0]?.status, `${m.name}: ${r.streams[0]?.refused}`).toBe('synced');
      return r.streams[0];
    };
    // One real write each, then a first round carries them both ways.
    await on(a, async () => {
      (await storeOf(aDb)).exec("UPDATE tasks_tasks SET title = 'from A' WHERE id = 'T1'");
    });
    await on(b, async () => {
      (await storeOf(bDb)).exec("UPDATE tasks_tasks SET title = 'from B' WHERE id = 'T2'");
    });
    await sync(a);
    await sync(b);
    await sync(a);
    const settled = fake.stream(STREAM).segments.length;
    expect(settled).toBe(2);
    // Idle from here on: applying the other's segment never makes either side send one back.
    for (let round = 0; round < 4; round++) {
      const ra = await sync(a);
      const rb = await sync(b);
      // Nothing sealed (no echo re-sealed and netted away), sent or received.
      for (const [who, r] of [
        ['A', ra],
        ['B', rb],
      ] as const) {
        expect(r?.sealed, `round ${round}: ${who} sealed`).toBe(0);
        expect(r?.sent, `round ${round}: ${who} sent`).toBe(0);
        expect(r?.received, `round ${round}: ${who} received`).toBe(0);
      }
    }
    expect(fake.stream(STREAM).segments).toHaveLength(settled);
    const titles = "SELECT id, title FROM tasks_tasks WHERE id IN ('T1', 'T2') ORDER BY id";
    const onA = await on(a, async () => (await storeOf(aDb)).prepare(titles).all());
    expect(await on(b, async () => (await storeOf(bDb)).prepare(titles).all())).toEqual(onA);
    expect(onA).toEqual([
      { id: 'T1', title: 'from A' },
      { id: 'T2', title: 'from B' },
    ]);
  });

  it('a copied store reconciles against the restored checkpoint pulled to head before it syncs (T13335, §1.5 N7)', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    await on(a, async () => {
      setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
    });
    const sync = async (m: Machine) =>
      (await on(m, () => cloudSync(vopts(m, { scope: 'project', allowUnreleased: true }))))
        .streams[0];
    await on(a, async () => {
      (await storeOf(aDb)).exec("UPDATE tasks_tasks SET title = 'from A' WHERE id = 'T1'");
    });
    expect((await sync(a))?.status).toBe('synced');
    // The whole project is copied to another machine.
    const c = await machine('c', DEVICE_B, REPLICA_B);
    fs.cpSync(path.join(a.root, '.cleo'), path.join(c.root, '.cleo'), { recursive: true });
    const cDb = path.join(c.root, '.cleo', 'cleo.db');
    // A goes on.
    await on(a, async () => {
      (await storeOf(aDb)).exec("UPDATE tasks_tasks SET title = 'later from A' WHERE id = 'T2'");
    });
    expect((await sync(a))?.status).toBe('synced');
    // The copy's first canonical open rebinds it: it owes a reconcile, and has no cursor.
    const copied = await on(c, async () => {
      const db = await storeOf(cDb);
      return { replica: activeReplica(db, 'project')?.replicaId, due: reconcileDue(db) };
    });
    expect(copied.due).toMatchObject({ to: copied.replica });
    expect(copied.replica).not.toBe(a.replicaId);
    c.replicaId = copied.replica ?? '';
    fake.replicas.get(REMOTE_PROJECT)?.set(c.replicaId, DEVICE_B);
    link(c);
    const before = fake.stream(STREAM).segments.length;
    const e15 = `GET /v1/projects/${REMOTE_PROJECT}/replicas`;
    const listedBefore = fake.calls.filter((x) => x === e15).length;
    const r = await sync(c);
    // The reconcile scratch confirms retires through E15 like the live pull (T13551).
    expect(fake.calls.filter((x) => x === e15).length - listedBefore).toBe(2);
    expect(r?.status, r?.refused ?? '').toBe('synced');
    // It adopted A's later write, and sent nothing: no change of its own, none re-sent.
    expect(
      await on(c, async () =>
        (await storeOf(cDb))
          .prepare("SELECT id, title FROM tasks_tasks WHERE id IN ('T1', 'T2') ORDER BY id")
          .all(),
      ),
    ).toEqual([
      { id: 'T1', title: 'from A' },
      { id: 'T2', title: 'later from A' },
    ]);
    expect(r?.sent).toBe(0);
    expect(fake.stream(STREAM).segments).toHaveLength(before);
    expect(await on(c, async () => reconcileDue(await storeOf(cDb)))).toBeNull();
  });

  it('rows a restored store lost to damage come back at the next sync, and no snapshot is written without them (T16720)', async () => {
    const { m: a } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const { b, bDb } = await restoredJoiner();
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    const rows = () =>
      on(b, async () =>
        (await storeOf(bDb)).prepare('SELECT * FROM tasks_tasks ORDER BY id').all(),
      );
    const want = await rows();
    const lose = (id: string, more = ''): Promise<void> =>
      on(b, async () => {
        const db = await storeOf(bDb);
        dropCaptureTriggers(db);
        db.exec(`DELETE FROM tasks_tasks WHERE id = '${id}'; ${more}`);
        installCaptureTriggers(db, 'project');
        markSuspect(db, 'project', ['tasks_tasks']);
      });
    await lose('T1');
    const segments = fake.stream(STREAM).segments.length;
    const report = await on(b, () =>
      cloudSync(vopts(b, { scope: 'project', allowUnreleased: true })),
    );
    expect(report.streams[0]?.status, report.streams[0]?.refused ?? '').toBe('synced');
    expect(report.warnings.map((w) => w.code)).toContain('W_SYNC_ROWS_RESTORED');
    expect(await rows()).toEqual(want);
    expect(await on(b, async () => missingRows(await storeOf(bDb), 'project'))).toEqual([]);

    // A field of the row is newer here than on the stream: nothing holds that value any more.
    const later = encodeHlc({ phys: Date.now() + 1000, ctr: 0, replica: b.replicaId });
    await lose(
      'T2',
      `UPDATE _sync_row_meta SET hlc = '${later}', fhlc = NULL WHERE uid = 'uid-T2'`,
    );
    const refused = await failure(on(b, () => pushNexusVault(vopts(b))));
    expect(refused.code).toBe('E_NEXUS_SYNC_REFUSED');
    expect(refused.message).toMatch(/tasks_tasks\/uid-T2: 1 row\(s\) are missing here/);
    expect(fake.stream(STREAM).segments).toHaveLength(segments);
    expect(fake.stream(STREAM).checkpoints).toHaveLength(1);
  });

  it('every sync names the rows that wait to fit, and no snapshot is written without them (T16721)', async () => {
    const { m: a } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const { b, bDb } = await restoredJoiner();
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    await on(b, async () => {
      const at = { stream: STREAM, scope: 'project' as const, nowIso: new Date().toISOString() };
      const hlc = encodeHlc({ phys: Date.now(), ctr: 0, replica: a.replicaId });
      stageLeftOut(
        await storeOf(bDb),
        at,
        Array.from({ length: 7 }, (_, i) => ({
          op: {
            t: 'tasks_tasks',
            u: `uid-W${i}`,
            o: 'I' as const,
            h: hlc,
            a: { parent_id: 'uid-none' },
          },
          origin: a.replicaId,
          deviceId: DEVICE_A,
          reason: 'not placed yet',
        })),
      );
    });
    for (let run = 0; run < 2; run++) {
      const report = await on(b, () =>
        cloudSync(vopts(b, { scope: 'project', allowUnreleased: true })),
      );
      const named = report.warnings.filter((w) => w.code === 'W_SYNC_MERGE_UNRESOLVED');
      expect(named).toHaveLength(1);
      expect(named[0]?.message).toMatch(
        /^7 row\(s\).*uid-W0: reference parent_id.*and 2 more.*cleo cloud status/,
      );
    }
    const refused = await failure(on(b, () => pushNexusVault(vopts(b))));
    expect(refused.code).toBe('E_NEXUS_SYNC_REFUSED');
    expect(refused.message).toContain('uid-W0');
  });

  it('a joined store with push off syncs pull-only: synced, the push leg skipped (T13312)', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const { b, bDb } = await restoredJoiner();
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    await on(b, async () => {
      setSyncFlag(await storeOf(bDb), 'sync.push', false, { allowUnreleased: true });
    });
    await on(a, async () => {
      (await storeOf(aDb)).exec("UPDATE tasks_tasks SET title = 'from A' WHERE id = 'T1'");
    });
    await on(a, () => pushSyncStream(vopts(a, { allowUnreleased: true })));
    const r = await on(b, () => cloudSync(vopts(b, { scope: 'project', allowUnreleased: true })));
    expect(r.streams[0]).toMatchObject({ status: 'synced', skipped: ['sync.push is off'] });
    expect(
      await on(b, async () =>
        (await storeOf(bDb)).prepare("SELECT title FROM tasks_tasks WHERE id = 'T1'").get(),
      ),
    ).toEqual({ title: 'from A' });
  });

  it('a freshly restored device pulls an edited criterion and one added with its old text: all applied, same ids (T16294)', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    const criterion = (uid: string, ordinal: number, text: string): string =>
      `INSERT INTO tasks_task_acceptance_criteria (id, task_id, ordinal, text, kind, source_key, uid, birth_fp, created_at)
         VALUES ('${buildAcRowId('T1', text)}', 'T1', ${ordinal}, '${text}', 'text', 'text:${ordinal}:${text}', '${uid}', 'fp-${uid}', '2026-12-28T00:00:00.000Z');`;
    const onA = (sql: string) => on(a, async () => (await storeOf(aDb)).exec(sql));
    await onA(criterion('one', 1, 'old'));
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const { b, bDb } = await restoredJoiner();
    // The edit as the store writes it: the row leaves and returns with a new id.
    await onA(
      `BEGIN; DELETE FROM tasks_task_acceptance_criteria WHERE uid = 'one'; ${criterion('one', 1, 'new')} COMMIT;`,
    );
    await onA(criterion('two', 2, 'old'));
    await on(a, () => pushSyncStream(vopts(a, { allowUnreleased: true })));
    await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })));
    const r = await on(b, () => cloudSync(vopts(b, { scope: 'project', allowUnreleased: true })));
    expect(r.streams[0]).toMatchObject({ status: 'synced', held: 0, openConflicts: 0 });
    const rows = (dbPath: string) => async () =>
      (await storeOf(dbPath))
        .prepare('SELECT uid, id, text FROM tasks_task_acceptance_criteria ORDER BY uid')
        .all();
    const want = [
      { uid: 'one', id: buildAcRowId('T1', 'new'), text: 'new' },
      { uid: 'two', id: buildAcRowId('T1', 'old'), text: 'old' },
    ];
    expect(await on(a, rows(aDb))).toEqual(want);
    expect(await on(b, rows(bDb))).toEqual(want);
  });

  it('a join is refused, never folded, when the store changed since its restore (T13312)', async () => {
    const { m: a } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const { b, bDb } = await restoredJoiner();
    await on(b, async () => {
      (await storeOf(bDb)).exec("UPDATE tasks_tasks SET title = 'edited on B' WHERE id = 'T1'");
    });
    const err = await failure(on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true }))));
    expect(err.code).toBe('E_NEXUS_SYNC_REFUSED');
    expect(err.message).toContain('tasks_tasks');
    expect(err.fix).toContain('cleo cloud restore --force');
    await on(b, async () => {
      const db = await storeOf(bDb);
      expect(genesisCutOf(db, STREAM)).toBeUndefined();
      expect(isSyncFlagOn(db, 'sync.push', {})).toBe(false);
    });
    expect(fake.stream(STREAM).segments).toHaveLength(0);
  });

  it('a join is refused, never sealed past, while a capture waits to seal (T13312)', async () => {
    const { m: a } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const { b, bDb } = await restoredJoiner();
    // A write captured but not sealed: joining would seal it as if the checkpoint authored it.
    await on(b, async () => {
      (await storeOf(bDb)).exec(
        "INSERT INTO _sync_capture (tbl, op, rk, uid, img, at_ms) VALUES ('tasks_tasks', 'U', 'T1', 'uid-T1', '{}', 0)",
      );
    });
    const err = await failure(on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true }))));
    expect(err.code).toBe('E_NEXUS_SYNC_REFUSED');
    expect(err.message).toContain('captures still waiting to seal');
  });

  it('a join is refused when the restored row meta does not match the rows (T13312)', async () => {
    const { m: a } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const { b, bDb } = await restoredJoiner();
    await on(b, async () => {
      (await storeOf(bDb)).exec(
        "DELETE FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND uid = (SELECT uid FROM _sync_row_meta WHERE tbl = 'tasks_tasks' ORDER BY uid LIMIT 1)",
      );
    });
    const err = await failure(on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true }))));
    expect(err.code).toBe('E_NEXUS_SYNC_REFUSED');
    expect(err.message).toContain('tasks_tasks');
    await on(b, async () => {
      const db = await storeOf(bDb);
      expect(genesisCutOf(db, STREAM)).toBeUndefined();
      expect(isSyncFlagOn(db, 'sync.seal', {})).toBe(false);
    });
  });

  it('restore and join keep the checkpoint row meta; a later pull keeps the writer origin and field HLCs (T13462)', async () => {
    const META =
      "SELECT tbl, uid, hlc, fhlc, origin, actor, version, deleted, key_json, chash FROM _sync_row_meta WHERE tbl = 'tasks_tasks' ORDER BY uid";
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const atGenesis = await on(a, async () => (await storeOf(aDb)).prepare(META).all());
    expect(atGenesis).toHaveLength(2);
    const { b, bDb } = await restoredJoiner();
    // The restore keeps the snapshot's merge state, never an empty or local one.
    expect(await on(b, async () => (await storeOf(bDb)).prepare(META).all())).toEqual(atGenesis);
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    expect(await on(b, async () => (await storeOf(bDb)).prepare(META).all())).toEqual(atGenesis);
    // A's later edit reaches B attributed to A, with A's HLCs.
    await on(a, async () => {
      (await storeOf(aDb)).exec("UPDATE tasks_tasks SET title = 'from A' WHERE id = 'T1'");
    });
    await on(a, () => pushSyncStream(vopts(a, { allowUnreleased: true })));
    expect((await on(b, () => pullSyncStream(vopts(b)))).refused).toBeNull();
    // The apply leaves chash for B's sealer to recompute from the applied row.
    await on(b, () => pushSyncStream(vopts(b, { allowUnreleased: true })));
    const T1 =
      "SELECT hlc, fhlc, origin, version, deleted, chash FROM _sync_row_meta WHERE tbl = 'tasks_tasks' AND uid = 'uid-T1'";
    const onA = await on(a, async () => (await storeOf(aDb)).prepare(T1).get());
    expect(onA).toMatchObject({ origin: a.replicaId });
    expect(await on(b, async () => (await storeOf(bDb)).prepare(T1).get())).toEqual(onA);
  });

  it('T16798: journal refetches exact missing bytes before checkpoint, without losing new files', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    await on(a, async () => {
      setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
    });
    const body = '# journal doc bytes\n';
    const sha = sha256Hex(Buffer.from(body));
    const oldPath = path.join(a.root, '.cleo', 'blobs', 'blobs', sha);
    const newBody = '# different unrelated file\n';
    const newPath = path.join(a.root, '.cleo', 'blobs', 'blobs', sha256Hex(Buffer.from(newBody)));
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, body);
    await on(a, async () => {
      (await storeOf(aDb)).exec(
        `INSERT INTO docs_attachments (id, sha256, attachment_json, ref_count, slug, type)
           VALUES ('doc-loss', '${sha}', '{"kind":"blob","mime":"text/markdown","sha256":"${sha}"}', 0, 'loss-doc', 'note')`,
      );
    });
    const first = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
    expect(first.status).toBe('pushed');
    const head = fake.stream(STREAM).checkpoints.at(-1);
    const seq = fake.stream(STREAM).segments.length;
    fs.unlinkSync(oldPath);
    fs.writeFileSync(newPath, newBody);
    await on(a, async () => {
      (await storeOf(aDb)).exec(
        "UPDATE tasks_tasks SET title = 'changed while snapshot waits' WHERE id = 'T1'",
      );
    });
    const repaired = await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })));
    // Existing journal byte refetch repairs the loss before the snapshot
    // guard runs; this is a healthy new checkpoint, not a concealed loss.
    expect(repaired.status).toBe('pushed');
    expect(sha256Hex(fs.readFileSync(oldPath))).toBe(sha);
    expect(fs.readFileSync(newPath, 'utf8')).toBe(newBody);
    expect(fake.stream(STREAM).segments.length).toBeGreaterThan(seq);
    expect(fake.stream(STREAM).checkpoints.at(-1)?.checkpointId).not.toBe(head?.checkpointId);
    expect(
      await on(a, async () =>
        (await storeOf(aDb))
          .prepare("SELECT sha256 FROM docs_attachments WHERE id = 'doc-loss'")
          .get(),
      ),
    ).toEqual({ sha256: sha });
  });

  it('doc bodies travel through cloud sync push and pull, project scope, unrefused legs only (T13721)', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const { b, bDb } = await restoredJoiner();
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    const body = '# synced doc\n\nbytes from A\n';
    const sha = sha256Hex(Buffer.from(body));
    const blobOf = (root: string) => path.join(root, '.cleo', 'blobs', 'blobs', sha);
    await on(a, async () => {
      (await storeOf(aDb)).exec(
        `INSERT INTO docs_attachments (id, sha256, attachment_json, ref_count, slug, type)
           VALUES ('doc-a', '${sha}', '{"kind":"blob","mime":"text/markdown","sha256":"${sha}"}', 0, 'synced-doc', 'note')`,
      );
    });
    fs.mkdirSync(path.dirname(blobOf(a.root)), { recursive: true });
    fs.writeFileSync(blobOf(a.root), body);
    const attachmentCalls = () => fake.calls.filter((c) => c.includes('/attachments/')).length;

    // A refused leg (push off) moves no bytes.
    await on(a, async () => {
      setSyncFlag(await storeOf(aDb), 'sync.push', false, { allowUnreleased: true });
    });
    expect(
      (await on(a, () => pushSyncStream(vopts(a, { allowUnreleased: true })))).refused,
    ).not.toBeNull();
    expect(attachmentCalls()).toBe(0);
    await on(a, async () => {
      setSyncFlag(await storeOf(aDb), 'sync.push', true, { allowUnreleased: true });
    });

    expect(
      (await on(a, () => pushSyncStream(vopts(a, { allowUnreleased: true })))).refused,
    ).toBeNull();
    expect(fake.attachments.size).toBe(1);
    expect((await on(b, () => pullSyncStream(vopts(b)))).refused).toBeNull();
    expect(fs.readFileSync(blobOf(b.root), 'utf8')).toBe(body);
    expect(
      await on(b, async () =>
        (await storeOf(bDb)).prepare('SELECT slug FROM docs_attachments WHERE sha256 = ?').get(sha),
      ),
    ).toEqual({ slug: 'synced-doc' });
  });

  it('a doc body the journal delivered is no local change: the peer pulls the snapshot, then pushes, without --force (T13813)', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    await on(a, async () => {
      setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
    });
    const { b, bDb } = await restoredJoiner();
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    // B adds a doc: its row and body travel by the journal; a file only B holds travels by snapshot.
    const body = '# doc from B\n';
    const sha = sha256Hex(Buffer.from(body));
    const blobRel = path.join('.cleo', 'blobs', 'blobs', sha);
    const onlyB = path.join(
      '.cleo',
      'attachments',
      'sha256',
      sha.slice(0, 2),
      `${sha.slice(2)}.md`,
    );
    await on(b, async () => {
      (await storeOf(bDb)).exec(
        `INSERT INTO docs_attachments (id, sha256, attachment_json, ref_count, slug, type)
           VALUES ('doc-b', '${sha}', '{"kind":"blob","mime":"text/markdown","sha256":"${sha}"}', 0, 'doc-b', 'note')`,
      );
    });
    for (const rel of [blobRel, onlyB]) {
      fs.mkdirSync(path.dirname(path.join(b.root, rel)), { recursive: true });
      fs.writeFileSync(path.join(b.root, rel), body);
    }
    expect(
      (await on(b, () => pushSyncStream(vopts(b, { allowUnreleased: true })))).refused,
    ).toBeNull();
    expect((await on(b, () => pushNexusVault(vopts(b, { allowUnreleased: true })))).status).toBe(
      'pushed',
    );
    // A's sync delivers the body: the same bytes the head snapshot holds.
    expect((await on(a, () => pullSyncStream(vopts(a)))).refused).toBeNull();
    expect(fs.readFileSync(path.join(a.root, blobRel), 'utf8')).toBe(body);
    const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(fs.readFileSync(path.join(a.root, onlyB), 'utf8')).toBe(body);
    await on(a, async () =>
      (await storeOf(aDb)).exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority) VALUES ('T5', 'after the pull', 'task', 'pending', 'medium')",
      ),
    );
    expect((await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })))).status).toBe(
      'pushed',
    );
    expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
  });

  it("both devices add a doc between syncs: A's own new files are no change to keep; A pulls, pushes, and its files travel (T13813)", async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    await on(a, async () => {
      setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
    });
    const { b, bDb } = await restoredJoiner();
    expect((await on(b, () => enableSyncPush(vopts(b, { allowUnreleased: true })))).status).toBe(
      'joined',
    );
    /** A doc on `m`: its row, its body, and an attachment copy only `m` holds. */
    const addDoc = async (m: Machine, dbPath: string, id: string) => {
      const body = `# ${id}\n`;
      const sha = sha256Hex(Buffer.from(body));
      await on(m, async () => {
        (await storeOf(dbPath)).exec(
          `INSERT INTO docs_attachments (id, sha256, attachment_json, ref_count, slug, type)
             VALUES ('${id}', '${sha}', '{"kind":"blob","mime":"text/markdown","sha256":"${sha}"}', 0, '${id}', 'note')`,
        );
      });
      const own = path.join(
        '.cleo',
        'attachments',
        'sha256',
        sha.slice(0, 2),
        `${sha.slice(2)}.md`,
      );
      for (const rel of [path.join('.cleo', 'blobs', 'blobs', sha), own]) {
        fs.mkdirSync(path.dirname(path.join(m.root, rel)), { recursive: true });
        fs.writeFileSync(path.join(m.root, rel), body);
      }
      return { body, own };
    };
    const docA = await addDoc(a, aDb, 'doc-a');
    const docB = await addDoc(b, bDb, 'doc-b');
    expect(
      (await on(b, () => pushSyncStream(vopts(b, { allowUnreleased: true })))).refused,
    ).toBeNull();
    expect((await on(b, () => pushNexusVault(vopts(b, { allowUnreleased: true })))).status).toBe(
      'pushed',
    );
    expect((await on(a, () => pullSyncStream(vopts(a)))).refused).toBeNull();
    // A's new paths are not in the head: the pull leaves them, so they do not refuse it.
    const pulled = await on(a, () => restoreNexusVault(vopts(a, { mode: 'pull' })));
    expect(pulled.status).toBe('restored');
    expect(fs.readFileSync(path.join(a.root, docB.own), 'utf8')).toBe(docB.body);
    expect(fs.readFileSync(path.join(a.root, docA.own), 'utf8')).toBe(docA.body);
    expect((await on(a, () => pushNexusVault(vopts(a, { allowUnreleased: true })))).status).toBe(
      'pushed',
    );
    expect((await on(a, () => verifyNexusVault(vopts(a)))).verdict).toBe('match');
    // A's files travel in its snapshot: B pulls them.
    expect((await on(b, () => pullSyncStream(vopts(b)))).refused).toBeNull();
    expect((await on(b, () => restoreNexusVault(vopts(b, { mode: 'pull' })))).status).toBe(
      'restored',
    );
    expect(fs.readFileSync(path.join(b.root, docA.own), 'utf8')).toBe(docA.body);
  });

  it('a server without the attachment routes: cloud sync still syncs, and one warning names why (T13721)', async () => {
    const { m: a, dbPath: aDb } = await journalMachine();
    await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
    const sha = sha256Hex(Buffer.from('body'));
    await on(a, async () => {
      (await storeOf(aDb)).exec(
        `INSERT INTO docs_attachments (id, sha256, attachment_json, ref_count) VALUES ('doc-a', '${sha}', '{}', 0)`,
      );
    });
    fs.mkdirSync(path.join(a.root, '.cleo', 'blobs', 'blobs'), { recursive: true });
    fs.writeFileSync(path.join(a.root, '.cleo', 'blobs', 'blobs', sha), 'body');
    fake.attachmentRoutes = false;
    const r = await on(a, () => cloudSync(vopts(a, { scope: 'project', allowUnreleased: true })));
    expect(r.streams[0]?.status).toBe('synced');
    expect(
      r.warnings.filter((w) => w.code === 'W_SYNC_DOC_BYTES_UNAVAILABLE').length,
    ).toBeGreaterThan(0);
    expect(r.warnings.find((w) => w.code === 'W_SYNC_DOC_BYTES_UNAVAILABLE')?.message).toContain(
      'does not carry doc bytes yet',
    );
  });

  it('S4-2: a device clock ahead of the server pauses push', async () => {
    const { m, dbPath } = await journalMachine();
    await on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true })));
    await on(m, async () => {
      (await storeOf(dbPath)).exec(
        "INSERT INTO tasks_tasks (id, title, type, status, priority, uid, birth_fp) VALUES ('T6', 'title T6', 'task', 'pending', 'medium', 'uid-T6', 'fp-T6')",
      );
    });
    const before = fake.stream(STREAM).segments.length;
    fakeDateHeader = new Date(Date.now() - 10 * 60 * 1000).toUTCString();
    try {
      const r = await on(m, () => pushSyncStream(vopts(m, { allowUnreleased: true })));
      expect(r).toMatchObject({ clockAhead: true, pushed: 0 });
      expect(fake.stream(STREAM).segments).toHaveLength(before);
    } finally {
      fakeDateHeader = null;
    }
  });

  describe('a device that joins by cloud restore turns sync on (T13718)', () => {
    /** Restore A's checkpoint onto B; the relink binds and attaches B's replica, as `linkProjectToNexus` does. */
    async function restoreJoin(
      before?: (b: Machine) => void,
      bind = true,
      confirmSignedOut?: () => Promise<boolean>,
      fetch: FetchLike = fake.fetch,
    ): Promise<{ b: Machine; bDb: string; warnings: CloudWarning[]; newerChanges?: number }> {
      const b = await machine('b', DEVICE_B, REPLICA_B);
      before?.(b);
      fake.replicas.get(REMOTE_PROJECT)?.set(REPLICA_B, DEVICE_B);
      const bDb = path.join(b.root, '.cleo', 'cleo.db');
      const result = await on(b, () =>
        restoreNexusVault(
          vopts(b, {
            mode: 'restore',
            projectId: REMOTE_PROJECT,
            into: b.root,
            allowUnreleased: true,
            confirmSignedOut,
            fetch,
            relink: async () => {
              if (!bind) {
                // The link names a replica the store is not bound to: enable refuses.
                link(b);
                return [];
              }
              b.replicaId = ensureProjectReplica(await storeOf(bDb), {
                dbPath: bDb,
                mode: 'live',
              }).replicaId;
              fake.replicas.get(REMOTE_PROJECT)?.set(b.replicaId, DEVICE_B);
              link(b);
              return [];
            },
          }),
        ),
      );
      return { b, bDb, warnings: result.warnings, newerChanges: result.newerChanges };
    }

    const titleOnB = (b: Machine, bDb: string) =>
      on(b, async () =>
        (await storeOf(bDb)).prepare("SELECT title FROM tasks_tasks WHERE id = 'T1'").get(),
      );
    const UNREAD = 'W_NEXUS_VAULT_JOURNAL_UNREAD';

    /** Device A with sync on and one edit B has not seen. */
    async function syncingA(): Promise<Machine> {
      const { m: a, dbPath: aDb } = await journalMachine();
      await on(a, () => enableSyncPush(vopts(a, { allowUnreleased: true })));
      await on(a, async () => {
        setSyncFlag(await storeOf(aDb), 'sync.pull', true, { allowUnreleased: true });
      });
      await on(a, async () => {
        (await storeOf(aDb)).exec("UPDATE tasks_tasks SET title = 'from A' WHERE id = 'T1'");
      });
      await on(a, () => pushSyncStream(vopts(a, { allowUnreleased: true })));
      return a;
    }

    beforeEach(() => {
      // As on a real machine: outside the test runner's VITEST/NODE_ENV and CI (T13606).
      vi.stubEnv('VITEST', '');
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('CI', '');
      vi.stubEnv('CLEO_DISABLE_AUTO_SYNC', '');
      // A server that knows holds and has none for this project; the hold cases change it (T16381).
      fake.syncHold = null;
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      fake.statusFailure = null;
    });

    const uploads = () => fake.writes.filter((w) => /segments|checkpoints|blobs/.test(w)).length;
    const autoEnable = (b: Machine) =>
      on(b, () =>
        enableSyncPush(vopts(b, { scope: 'project', allowUnreleased: true, keepDisabled: true })),
      );
    const flagsOf = (b: Machine, bDb: string) =>
      on(b, async () => {
        const db = await storeOf(bDb);
        return (['sync.push', 'sync.pull'] as const).map((f) => isSyncFlagOn(db, f, {}));
      });
    const HELD = { held: true, reason: 'first-upload', since: NOW };
    const HELD_LINE = `Sync of this project is on hold in Cleo Nexus since ${NOW.slice(0, 10)}: first upload review.`;
    const UNCONFIRMED_LINE = 'Cleo Nexus has not confirmed that it is released';

    it.each([
      ['held', HELD, null, HELD_LINE],
      ['unknown to an older server', undefined, null, UNCONFIRMED_LINE],
      ['not answered', null, 503, UNCONFIRMED_LINE],
    ])('a hold that is %s: the restored project stays off, sends nothing and says why, until released (T16381)', async (_label, syncHold, statusFailure, says) => {
      await syncingA();
      const sent = uploads();
      fake.syncHold = syncHold;
      fake.statusFailure = statusFailure;
      const { b, bDb, warnings } = await restoreJoin();
      expect(await titleOnB(b, bDb)).toEqual({ title: 'title T1' });
      expect(warnings.find((w) => w.code === 'W_SYNC_HELD')?.message).toContain(says);
      expect(warnings.find((w) => w.code === UNREAD)?.message).not.toContain('sync enable push');
      // The next login does not turn it on either.
      expect((await autoEnable(b)).status).toBe('kept-off');
      expect(await flagsOf(b, bDb)).toEqual([false, false]);
      expect(uploads()).toBe(sent);
      // Nor does a server that answers but does not know holds.
      fake.statusFailure = null;
      fake.syncHold = undefined;
      expect((await autoEnable(b)).status).toBe('kept-off');
      fake.syncHold = { held: false };
      expect((await autoEnable(b)).status).toBe('joined');
      expect(await flagsOf(b, bDb)).toEqual([true, true]);
    });

    it.each([
      ['a server that stops answering', () => fake.stopStatus()],
      ['a project this account no longer sees', () => fake.hideProject(REMOTE_PROJECT)],
    ])('%s does not end a hold it reported (T16381)', async (_label, change) => {
      await syncingA();
      fake.syncHold = HELD;
      const { b } = await restoreJoin();
      change();
      const again = await autoEnable(b);
      expect(again.status).toBe('kept-off');
      expect(again.warnings.map((w) => w.message)).toContain(HELD_LINE);
    });

    it('cleo sync enable push by hand works during a hold and names it first (T16381)', async () => {
      await syncingA();
      fake.syncHold = HELD;
      const { b, bDb } = await restoreJoin();
      let flagsWhenNamed: boolean[] = [];
      const onHeld = vi.fn(() => {
        flagsWhenNamed = [
          isSyncFlagOn(openB, 'sync.push', {}),
          isSyncFlagOn(openB, 'sync.pull', {}),
        ];
      });
      let openB: Awaited<ReturnType<typeof storeOf>>;
      const byHand = await on(b, async () => {
        openB = await storeOf(bDb);
        return enableSyncPush(vopts(b, { scope: 'project', allowUnreleased: true, onHeld }));
      });
      expect(byHand.status).toBe('joined');
      expect(onHeld).toHaveBeenCalledWith({ code: 'W_SYNC_HELD', message: HELD_LINE });
      expect(flagsWhenNamed).toEqual([false, false]);
      expect(byHand.warnings[0]).toEqual({ code: 'W_SYNC_HELD', message: HELD_LINE });
      expect(await flagsOf(b, bDb)).toEqual([true, true]);
    });

    it('a restore over a store that already joined stays off without an answer about a hold (T16381)', async () => {
      await syncingA();
      const { b, bDb } = await restoreJoin();
      expect(await flagsOf(b, bDb)).toEqual([true, true]);
      // Off with its cut in place and no mark, as an older CLEO left it.
      const { disableSyncFlags } = await import('../../store/sync/disable.js');
      await on(b, async () => disableSyncFlags(await storeOf(bDb)));
      fake.syncHold = undefined;
      const again = await on(b, () =>
        restoreNexusVault(
          vopts(b, {
            mode: 'restore',
            projectId: REMOTE_PROJECT,
            into: b.root,
            force: true,
            allowUnreleased: true,
            relink: async () => {
              b.replicaId = ensureProjectReplica(await storeOf(bDb), {
                dbPath: bDb,
                mode: 'live',
              }).replicaId;
              fake.replicas.get(REMOTE_PROJECT)?.set(b.replicaId, DEVICE_B);
              link(b);
              return [];
            },
          }),
        ),
      );
      expect(again.status).toBe('restored');
      expect(again.warnings.find((w) => w.code === 'W_SYNC_HELD')?.message).toContain(
        UNCONFIRMED_LINE,
      );
      expect(await flagsOf(b, bDb)).toEqual([false, false]);
      expect((await autoEnable(b)).status).toBe('kept-off');
    });

    it('cleo sync disable on the first computer rules only there, not on the second (T16381)', async () => {
      const a = await syncingA();
      const aDb = path.join(a.root, '.cleo', 'cleo.db');
      const { disableSyncFlags, isSyncDisabledByOperator, markSyncDisabled } = await import(
        '../../store/sync/disable.js'
      );
      await on(a, async () => {
        const db = await storeOf(aDb);
        markSyncDisabled(db, { reason: 'large backlog' });
        disableSyncFlags(db);
      });
      const { b, bDb, warnings } = await restoreJoin();
      expect(warnings.map((w) => w.code)).not.toContain('W_SYNC_HELD');
      expect(await on(b, async () => isSyncDisabledByOperator(await storeOf(bDb)))).toBe(false);
      expect(await flagsOf(b, bDb)).toEqual([true, true]);
      expect(await on(a, async () => isSyncDisabledByOperator(await storeOf(aDb)))).toBe(true);
      expect(await flagsOf(a, aDb)).toEqual([false, false]);
    });

    it("a fresh device restores, and cloud sync applies the other device's ops with no enable step", async () => {
      await syncingA();
      const { b, bDb, warnings } = await restoreJoin();
      expect(warnings.filter((w) => w.message.includes('project store'))).toEqual([]);
      const r = await on(b, () => cloudSync(vopts(b, { scope: 'project', allowUnreleased: true })));
      expect(r.streams[0]?.refused ?? null).toBeNull();
      expect(
        await on(b, async () =>
          (await storeOf(bDb)).prepare("SELECT title FROM tasks_tasks WHERE id = 'T1'").get(),
        ),
      ).toEqual({ title: 'from A' });
    });

    it('the restore itself reads what is newer than the snapshot, without a sync (T16325)', async () => {
      await syncingA();
      const sent = fake.stream(STREAM).segments.length;
      const { b, bDb, warnings, newerChanges } = await restoreJoin();
      expect(await titleOnB(b, bDb)).toEqual({ title: 'from A' });
      expect(newerChanges).toBeGreaterThan(0);
      expect(warnings.map((w) => w.code)).not.toContain(UNREAD);
      // It only reads: nothing of B's is sent by the restore.
      expect(fake.stream(STREAM).segments).toHaveLength(sent);
    });

    it('the only device is signed out: after a yes the restore holds its last change too (T16325)', async () => {
      await syncingA();
      fake.certificates = fake.certificates.map((c) =>
        c.deviceId === DEVICE_A ? { ...c, live: false } : c,
      );
      const { b, bDb, warnings } = await restoreJoin(undefined, true, async () => true);
      expect(await titleOnB(b, bDb)).toEqual({ title: 'from A' });
      expect(warnings.map((w) => w.code)).not.toContain(UNREAD);
    });

    /** C once wrote here and is signed out now, with no record of it. */
    async function signedOutC(): Promise<Machine> {
      const c = await machine('c', DEVICE_C, REPLICA_C);
      fake.replicas.get(REMOTE_PROJECT)?.set(REPLICA_C, DEVICE_C);
      await on(c, async () => unlockNexusAccountKey(await connectNexusVault(vopts(c))));
      signOut(c);
      return c;
    }
    const neverAsk = () => Promise.reject(new Error('asked'));

    it('a change of a signed-out device that shows up only after the check is refused, not applied (T16325)', async () => {
      await syncingA();
      const c = await signedOutC();
      let shown = false;
      const later: FetchLike = async (input, init) => {
        const real = await fake.fetch(input, init);
        const isRead = (init?.method ?? 'GET') === 'GET';
        if (!shown && isRead && new URL(input).pathname.endsWith('/segments')) {
          shown = true;
          await tail(c, 0);
        }
        return real;
      };
      const { warnings } = await restoreJoin(undefined, true, neverAsk, later);
      expect(shown).toBe(true);
      expect(warnings.find((w) => w.code === UNREAD)?.message).toContain(
        '--accept-signed-out-devices',
      );
      expect(fake.revocations).toEqual([]);
    });

    it('a change that names a signed-in device but is signed by a signed-out one is refused (T16325)', async () => {
      const a = await syncingA();
      const c = await signedOutC();
      await tail(c, 0);
      const forged = fake.stream(STREAM).segments.at(-1);
      if (!forged) throw new Error('fixture: no segment');
      forged.deviceId = a.deviceId;
      forged.signature = b64(
        signEd25519(
          c.keys.signing,
          segmentSigningMessage({
            streamId: STREAM,
            replicaId: forged.replicaId,
            deviceId: a.deviceId,
            replicaSeq: forged.replicaSeq,
            segmentHash: forged.segmentHash,
            metaHash: segmentMetaHash(forged),
            version: segmentSigningVersion(forged),
          }),
        ),
      );
      const { warnings } = await restoreJoin(undefined, true, neverAsk);
      expect(warnings.find((w) => w.code === UNREAD)?.message).toContain('invalid signature');
      expect(fake.revocations).toEqual([]);
    });

    it('a server that shows a lower head while reading does not make the copy current (T16325)', async () => {
      await syncingA();
      const older: FetchLike = async (input, init) => {
        const real = await fake.fetch(input, init);
        const url = new URL(input);
        if ((init?.method ?? 'GET') !== 'GET' || !url.pathname.endsWith('/segments')) return real;
        const body = (await real.json()) as { data: Record<string, unknown> };
        const after = Number(url.searchParams.get('after'));
        return Response.json({
          ...body,
          data: { ...body.data, segments: [], head: after, nextAfter: after },
        });
      };
      const { warnings } = await restoreJoin(undefined, true, neverAsk, older);
      expect(warnings.find((w) => w.code === UNREAD)?.message).toContain('not read');
    });

    it('after a plain sign-out of the only device a new one restores the current state and is asked nothing (T16325)', async () => {
      const a = await syncingA();
      // `cleo logout` ends the credential; the account keeps the device and its live certificate.
      const signedOut = fake.devices.get(a.deviceId);
      if (!signedOut) throw new Error('fixture: no device A');
      signedOut.token = 'signed-out';
      const { b, bDb, warnings } = await restoreJoin(undefined, true, () =>
        Promise.reject(new Error('asked')),
      );
      expect(await titleOnB(b, bDb)).toEqual({ title: 'from A' });
      expect(warnings.map((w) => w.code)).not.toContain(UNREAD);
      expect(fake.revocations).toEqual([]);
    });

    it('a pull stops when another command changed the stored trust while it read, and goes on after it (T16325)', async () => {
      await syncingA();
      vi.stubEnv('CLEO_DISABLE_AUTO_SYNC', '1');
      const { b, bDb } = await restoreJoin();
      await on(b, () =>
        enableSyncPush(vopts(b, { scope: 'project', allowUnreleased: true, keepDisabled: false })),
      );
      const trust = b.state.trust(API, USER);
      const between: FetchLike = async (input, init) => {
        const page = await fake.fetch(input, init);
        if (init?.method !== 'POST' && new URL(input).pathname.endsWith('/segments')) {
          b.state.saveTrust(API, USER, { ...trust, keyVersion: trust.keyVersion + 1 });
        }
        return page;
      };
      const cursor = () => on(b, async () => readStreamCursor(await storeOf(bDb), STREAM));
      const before = await cursor();
      const err = await failure(
        on(b, () => pullSyncStream(vopts(b, { scope: 'project', fetch: between }))),
      );
      expect(err.code).toBe('E_NEXUS_BUSY');
      expect(await cursor()).toEqual(before);
      expect(await titleOnB(b, bDb)).toEqual({ title: 'title T1' });
      b.state.saveTrust(API, USER, trust);
      await on(b, () => pullSyncStream(vopts(b, { scope: 'project' })));
      expect(await titleOnB(b, bDb)).toEqual({ title: 'from A' });
    });

    it('a restore that cannot read what is newer says that the copy is behind and what to do (T16325)', async () => {
      await syncingA();
      vi.stubEnv('CLEO_DISABLE_AUTO_SYNC', '1');
      const { b, bDb, warnings, newerChanges } = await restoreJoin();
      expect(await titleOnB(b, bDb)).toEqual({ title: 'title T1' });
      expect(newerChanges).toBeUndefined();
      expect(warnings).toContainEqual(
        expect.objectContaining({
          code: UNREAD,
          message: expect.stringContaining('cleo sync enable push'),
        }),
      );
    });

    it('an enable that fails warns W_NEXUS_FIRST_RUN_SYNC; the restore still succeeds', async () => {
      await syncingA();
      const { bDb, warnings } = await restoreJoin(undefined, false);
      expect(fs.existsSync(bDb)).toBe(true);
      expect(warnings).toContainEqual(
        expect.objectContaining({
          code: 'W_NEXUS_FIRST_RUN_SYNC',
          message: expect.stringContaining('sync is not on for the project store'),
        }),
      );
    });

    it('a project restore turns sync on for the project store only, never the global store (T14911)', async () => {
      await syncingA();
      const homeBefore = fake.stream(HOME_STREAM).checkpoints.length;
      const { warnings } = await restoreJoin();
      expect(warnings.filter((w) => w.message.includes('global store'))).toEqual([]);
      // Turning the global store on would cut it and push a genesis to the home stream.
      expect(fake.stream(HOME_STREAM).checkpoints).toHaveLength(homeBefore);
    });

    it('a store the operator disabled stays off through a cloud restore, and the restore envelope says so (T14911)', async () => {
      await syncingA();
      const { b, bDb } = await restoreJoin();
      await on(b, async () => {
        const { disableSyncStore } = await import('../nexus-sync-switch.js');
        await disableSyncStore({ scope: 'project', projectRoot: b.root });
      });
      const again = await on(b, () =>
        restoreNexusVault(
          vopts(b, {
            mode: 'restore',
            projectId: REMOTE_PROJECT,
            into: b.root,
            force: true,
            allowUnreleased: true,
            relink: async () => {
              b.replicaId = ensureProjectReplica(await storeOf(bDb), {
                dbPath: bDb,
                mode: 'live',
              }).replicaId;
              fake.replicas.get(REMOTE_PROJECT)?.set(b.replicaId, DEVICE_B);
              link(b);
              return [];
            },
          }),
        ),
      );
      expect(again.status).toBe('restored');
      expect(again.warnings.map((w) => w.code)).toContain('W_SYNC_DISABLED_KEPT');
      await on(b, async () => {
        const db = await storeOf(bDb);
        for (const flag of ['sync.push', 'sync.pull', 'sync.seal'] as const) {
          expect(isSyncFlagOn(db, flag, {})).toBe(false);
        }
      });
      const refused = await failure(
        on(b, () => cloudSync(vopts(b, { scope: 'project', allowUnreleased: true }))),
      );
      expect(refused.code).toBe('E_SYNC_DISABLED');
    });

    it('CLEO_DISABLE_AUTO_SYNC=1 keeps sync off after the restore', async () => {
      await syncingA();
      vi.stubEnv('CLEO_DISABLE_AUTO_SYNC', '1');
      const { b } = await restoreJoin();
      const refused = await failure(
        on(b, () => cloudSync(vopts(b, { scope: 'project', allowUnreleased: true }))),
      );
      expect(refused.code).toBe('E_SYNC_DISABLED');
    });

    it('cloud.autoSync false keeps sync off after the restore', async () => {
      await syncingA();
      const { b: joined } = await restoreJoin((b) =>
        fs.writeFileSync(
          path.join(b.home, 'config.json'),
          JSON.stringify({ cloud: { autoSync: false } }),
        ),
      );
      const refused = await failure(
        on(joined, () => cloudSync(vopts(joined, { scope: 'project', allowUnreleased: true }))),
      );
      expect(refused.code).toBe('E_SYNC_DISABLED');
    });
  });

  it('refuses when the store and link name different replicas', async () => {
    const { m } = await journalMachine();
    const realReplica = m.replicaId;
    m.replicaId = REPLICA_A;
    fake.addProject(REMOTE_PROJECT, { [REPLICA_A]: DEVICE_A });
    link(m);
    const mismatch = await failure(
      on(m, () => enableSyncPush(vopts(m, { allowUnreleased: true }))),
    );
    expect(mismatch.code).toBe('E_NEXUS_SYNC_REFUSED');
    expect(mismatch.message).toContain(realReplica);
    expect(fake.stream(STREAM).checkpoints).toHaveLength(0);
  });
});

describe('cloud sync leg classification (T13315)', () => {
  const none = { refused: null, refusedKind: null } as const;

  it('classifies by refusal kind, so a reworded skip message is still a skip', () => {
    const r = classifySyncLegs(
      { refused: 'push is switched off for this store', refusedKind: 'push-off' },
      { refused: 'pulling is disabled', refusedKind: 'pull-off' },
    );
    expect(r).toEqual({
      skipped: ['push is switched off for this store', 'pulling is disabled'],
      refused: [],
      disabled: true,
      pullSkipped: true,
    });
  });

  it('push before genesis is skipped; a store behind the server and a refused segment are refusals', () => {
    expect(
      classifySyncLegs({ refused: 'no cut yet', refusedKind: 'no-genesis' }, none),
    ).toMatchObject({ skipped: ['no cut yet'], refused: [], disabled: false, pullSkipped: false });
    expect(
      classifySyncLegs({ refused: 'not stored', refusedKind: 'genesis-pending' }, none).skipped,
    ).toEqual(['not stored']);
    expect(
      classifySyncLegs(
        { refused: 'behind', refusedKind: 'store-behind' },
        { refused: 'bad segment', refusedKind: 'segment' },
      ),
    ).toMatchObject({ skipped: [], refused: ['behind', 'bad segment'], disabled: false });
    // A message that reads like a skip but carries no skip kind is a refusal.
    expect(
      classifySyncLegs({ refused: 'sync.push is off', refusedKind: 'schema-missing' }, none)
        .refused,
    ).toEqual(['sync.push is off']);
  });
});

describe('the main brain stream through cloud sync (T13370)', () => {
  const SYNC_JOURNAL = path.resolve(import.meta.dirname, '../../../migrations/sync-journal');
  const homeDb = (m: Machine) => path.join(m.home, 'cleo.db');
  const globalStore = async (m: Machine) =>
    getDualScopeNativeDb(await openDualScopeDbAtPath('global', homeDb(m)));
  const observationSql = "SELECT uid, title FROM brain_observations WHERE id = 'O-home0001'";
  /** {@link on}, re-reading the machine's own host device id (`<cleoHome>/device-id`). */
  const onM = <T>(m: Machine, fn: () => Promise<T>): Promise<T> => {
    _resetDeviceIdCacheForTests();
    return on(m, fn);
  };

  it('T15423 journal pull verifies a legacy global snapshot but never places its runner files or databases', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await onM(a, async () => {
      const db = await globalStore(a);
      setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_JOURNAL });
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL, allowUnreleased: true });
      await enableSyncPush(vopts(a, { scope: 'global', allowUnreleased: true }));
    });
    await onM(b, () => restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })));
    await onM(b, () => enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })));
    for (const m of [a, b]) {
      fs.mkdirSync(path.join(m.home, 'run'), { recursive: true });
      fs.writeFileSync(path.join(m.home, 'run', 'job.json'), m === a ? 'remote' : 'local');
    }
    const db = new DatabaseSync(path.join(a.home, 'run', 'local.db'));
    db.exec('CREATE TABLE transient(id TEXT)');
    db.close();
    fs.writeFileSync(path.join(a.home, 'durable.txt'), 'tracked');
    // Only the sending device uses pre-T15423 scan rules.
    const { GLOBAL_HOME_RULES } = await import('../../store/portable-bundle-scan.js');
    const { run, ...legacy } = GLOBAL_HOME_RULES.excludedDirs;
    expect(run).toBeTruthy();
    const restore = GLOBAL_HOME_RULES.excludedDirs;
    try {
      GLOBAL_HOME_RULES.excludedDirs = legacy;
      await onM(a, () => pushNexusVault(vopts(a, { scope: 'global' })));
    } finally {
      GLOBAL_HOME_RULES.excludedDirs = restore;
    }
    importHooks.beforeImport = () => {
      throw new Error('expected journal-only placement');
    };
    const result = await onM(b, () =>
      restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull' })),
    );
    expect(result.status).toBe('restored');
    expect(fs.readFileSync(path.join(b.home, 'durable.txt'), 'utf8')).toBe('tracked');
    expect(fs.readFileSync(path.join(b.home, 'run', 'job.json'), 'utf8')).toBe('local');
    expect(fs.existsSync(path.join(b.home, 'run', 'local.db'))).toBe(false);
  });

  it("A cuts home:<user>, B restores and joins, and cloud sync carries each device's brain writes and converges a concurrent edit", async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await onM(a, async () => {
      const db = await globalStore(a);
      // Written before the journal starts: folded into the genesis checkpoint.
      db.exec(
        "INSERT INTO brain_observations (id, type, title, created_at, valid_at) VALUES ('O-home0001', 'discovery', 'before the cut', '2026-10-10T09:00:00.000Z', '2026-10-10 09:00:00')",
      );
      setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_JOURNAL });
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL, allowUnreleased: true });
    });
    const enabled = await onM(a, () =>
      enableSyncPush(vopts(a, { scope: 'global', allowUnreleased: true })),
    );
    expect(enabled.status).toBe('enabled');
    expect(enabled.streamId).toBe(HOME_STREAM);
    await onM(a, async () => {
      setSyncFlag(await globalStore(a), 'sync.pull', true, { allowUnreleased: true });
    });

    const restored = await onM(b, () =>
      restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })),
    );
    expect(restored.status).toBe('restored');
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    const read = async (m: Machine, sql: string) =>
      onM(m, async () => (await globalStore(m)).prepare(sql).get());
    const atA0 = await read(a, observationSql);
    expect(await read(b, observationSql)).toEqual(atA0);

    const sync = async (m: Machine) => {
      const r = await onM(m, () => cloudSync(vopts(m, { scope: 'global', allowUnreleased: true })));
      expect(r.streams[0]?.refused ?? null, `${m.name}: ${r.streams[0]?.refused}`).toBeNull();
      expect(r.streams[0]?.streamId).toBe(HOME_STREAM);
      return r.streams[0];
    };

    // A new decision on A reaches B with the same uid.
    await onM(a, async () => {
      (await globalStore(a)).exec(
        "INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at, valid_at) VALUES ('D9001', 'architecture', 'Sync the main brain', 'two devices', 'high', '2026-10-10 09:01:00', '2026-10-10 09:01:00')",
      );
    });
    await sync(a);
    await sync(b);
    const decisionSql = "SELECT uid, decision FROM brain_decisions WHERE id = 'D9001'";
    const decisionA = await read(a, decisionSql);
    expect(decisionA).toMatchObject({ decision: 'Sync the main brain' });
    expect(await read(b, decisionSql)).toEqual(decisionA);

    // A concurrent retitle of one observation: the later write wins on both.
    await onM(a, async () => {
      (await globalStore(a)).exec(
        "UPDATE brain_observations SET title = 'from A' WHERE id = 'O-home0001'",
      );
    });
    await onM(b, async () => {
      (await globalStore(b)).exec(
        "UPDATE brain_observations SET title = 'from B' WHERE id = 'O-home0001'",
      );
    });
    await sync(a);
    await sync(b);
    await sync(a);
    await sync(b);
    const onA = await read(a, observationSql);
    expect(await read(b, observationSql)).toEqual(onA);
    expect(onA).toMatchObject({ title: 'from B' });
  });

  it('T13777: a project registered on one device changes the registry count; the home checkpoint names it snapshot-authoritative', async () => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    await onM(a, async () => {
      const db = await globalStore(a);
      setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_JOURNAL });
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL, allowUnreleased: true });
    });
    expect(
      (await onM(a, () => enableSyncPush(vopts(a, { scope: 'global', allowUnreleased: true }))))
        .status,
    ).toBe('enabled');
    await onM(a, async () => {
      setSyncFlag(await globalStore(a), 'sync.pull', true, { allowUnreleased: true });
    });
    const register = (id: string) =>
      onM(a, async () => {
        (await globalStore(a)).exec(
          `INSERT INTO nexus_project_registry (project_id, project_hash, project_path, name) VALUES ('${id}', 'hash-${id}', '/work/${id}', 'project ${id}')`,
        );
      });
    const s = fake.stream(HOME_STREAM);
    const push = () =>
      onM(a, () => pushNexusVault(vopts(a, { scope: 'global', allowUnreleased: true })));
    // `cleo init` of a new project: one more registry row, which no segment declares.
    await register('p-new-1');
    // Against a server without the list, the push is refused, naming why.
    fake.features = undefined;
    const old = await failure(push());
    expect(old.code).toBe('E_NEXUS_VAULT_REFUSED');
    expect(old.message).toContain('nexus_project_registry');
    expect(old.message).toContain('manifest.snapshot-authoritative');
    // A server that takes it: the home checkpoint names the registry and lands.
    fake.features = [NEXUS_FEATURE_MANIFEST_SNAPSHOT_AUTHORITATIVE];
    const pushed = await push();
    expect(pushed.status).toBe('pushed');
    const cp = s.checkpoints.at(-1);
    expect(cp?.manifest.snapshotAuthoritative).toContain('nexus_project_registry');
    expect(cp?.manifest.tables['nexus_project_registry']?.rows).toBe(
      (s.checkpoints[0]?.manifest.tables['nexus_project_registry']?.rows ?? 0) + 1,
    );
    // Another new project later: the inherited list goes out again (an omitted list is no reset).
    await register('p-new-2');
    const again = await push();
    expect(again.status).toBe('pushed');
    expect(s.checkpoints.at(-1)?.manifest.snapshotAuthoritative).toContain(
      'nexus_project_registry',
    );
  });

  it("with sync on, two devices see each other's brain writes after a session end, with no manual cloud sync (T13468)", async () => {
    const { autoCloudSync } = await import('../auto-sync.js');
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await onM(a, async () => {
      const db = await globalStore(a);
      setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_JOURNAL });
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL, allowUnreleased: true });
    });
    await onM(a, () => enableSyncPush(vopts(a, { scope: 'global', allowUnreleased: true })));
    await onM(a, async () => {
      setSyncFlag(await globalStore(a), 'sync.pull', true, { allowUnreleased: true });
    });
    await onM(b, () => restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })));
    await onM(b, () => enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })));

    // What the session-end worker runs: the real flag check and lock, this
    // machine's cloud sync, and each call a minute after the last.
    let clock = Date.parse('2026-10-10T10:00:00Z');
    const sessionEnd = (m: Machine) => {
      clock += 61_000;
      const now = new Date(clock);
      return onM(m, () =>
        autoCloudSync(m.root, 'session-end', {
          cleoHome: m.home,
          now,
          admit: async () => ({ release: async () => {} }),
          sync: () => cloudSync(vopts(m, { allowUnreleased: true })),
          unreleasedFlags: new Set(),
          // As on a real machine: outside the test runner's VITEST/NODE_ENV (T13606).
          env: {},
        }),
      );
    };
    const read = async (m: Machine, sql: string) =>
      onM(m, async () => (await globalStore(m)).prepare(sql).get());

    await onM(a, async () => {
      (await globalStore(a)).exec(
        "INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at, valid_at) VALUES ('D9101', 'architecture', 'Auto sync at session end', 'no manual sync', 'high', '2026-10-10 10:01:00', '2026-10-10 10:01:00')",
      );
    });
    await onM(b, async () => {
      (await globalStore(b)).exec(
        "INSERT INTO brain_observations (id, type, title, created_at, valid_at) VALUES ('O-home0101', 'discovery', 'written on B', '2026-10-10T10:02:00.000Z', '2026-10-10 10:02:00')",
      );
    });
    expect(await sessionEnd(a)).toBe('synced');
    expect(await sessionEnd(b)).toBe('synced');
    expect(await sessionEnd(a)).toBe('synced');

    const decisionSql = "SELECT uid, decision FROM brain_decisions WHERE id = 'D9101'";
    const obsSql = "SELECT uid, title FROM brain_observations WHERE id = 'O-home0101'";
    const decisionA = await read(a, decisionSql);
    expect(decisionA).toMatchObject({ decision: 'Auto sync at session end' });
    expect(await read(b, decisionSql)).toEqual(decisionA);
    const obsB = await read(b, obsSql);
    expect(obsB).toMatchObject({ title: 'written on B' });
    expect(await read(a, obsSql)).toEqual(obsB);
  });

  /** An observation row with its own modification time and narrative. */
  const obsAt = (id: string, title: string, narrative: string, at: string) =>
    `INSERT INTO brain_observations (id, type, title, narrative, created_at, updated_at, valid_at) VALUES ('${id}', 'discovery', '${title}', '${narrative}', '2026-10-10T08:00:00.000Z', '${at}', '2026-10-10 08:00:00')`;
  const decAt = (id: string, decision: string, at: string) =>
    `INSERT INTO brain_decisions (id, type, decision, rationale, confidence, created_at, valid_at) VALUES ('${id}', 'architecture', '${decision}', 'r', 'high', '${at}', '${at}')`;
  /** A cuts home:<user> over `seedA`; B (never synced) holds `seedB`. */
  const twoBrains = async (seedA: string[], seedB: string[]) => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await onM(a, async () => {
      const db = await globalStore(a);
      for (const sql of seedA) db.exec(sql);
      setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_JOURNAL });
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL, allowUnreleased: true });
    });
    expect(
      (await onM(a, () => enableSyncPush(vopts(a, { scope: 'global', allowUnreleased: true }))))
        .status,
    ).toBe('enabled');
    await onM(a, async () => {
      setSyncFlag(await globalStore(a), 'sync.pull', true, { allowUnreleased: true });
    });
    await onM(b, async () => {
      const db = await globalStore(b);
      for (const sql of seedB) db.exec(sql);
    });
    return { a, b };
  };
  const syncOk = async (m: Machine) => {
    const r = await onM(m, () => cloudSync(vopts(m, { scope: 'global', allowUnreleased: true })));
    expect(r.streams[0]?.refused ?? null, `${m.name}: ${r.streams[0]?.refused}`).toBeNull();
  };
  const rowsOf = (m: Machine, sql: string) =>
    onM(m, async () => (await globalStore(m)).prepare(sql).all());

  it('a merge join whose replica listing fails still reconciles and warns, never pausing push (T13551)', async () => {
    const { b } = await twoBrains(
      [obsAt('O-a0000001', 'A before the cut', 'a', '2026-10-10 08:00:00')],
      [obsAt('O-b0000001', 'B on its own', 'b', '2026-10-10 08:00:00')],
    );
    fake.replicaListingsFail = true;
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    expect(joined.merged).toMatchObject({ adopted: 1, emitted: 1, unresolved: 0 });
    const codes = joined.warnings.map((w) => w.code);
    expect(codes).toContain('W_NEXUS_RETIREMENTS_UNAVAILABLE');
    expect(codes).not.toContain('W_SYNC_MERGE_PENDING');
  });

  it('T16882: a sign-in on B outside any project brings the knowledge about the person; offline it stands and says so', async () => {
    const { b } = await twoBrains(
      [obsAt('O-a0000001', 'known on A', 'a', '2026-10-10 08:00:00')],
      [],
    );
    const signIn = (extra: Partial<Parameters<typeof runNexusFirstRun>[0]> = {}) =>
      onM(b, () =>
        runNexusFirstRun({
          ...vopts(b, { projectRoot: b.home }),
          consent: 'unattended',
          deviceId: DEVICE_B,
          ...extra,
        }),
      );
    const titles = () => rowsOf(b, 'SELECT title FROM brain_observations');
    const offline = await signIn({
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    expect(offline).toMatchObject({ state: 'projects', personal: 'missing' });
    expect(offline.warnings.map((w) => w.message).join()).toContain('knowledge about you');
    expect(await titles()).toEqual([]);

    expect(await signIn()).toMatchObject({
      state: 'projects',
      projectRoot: null,
      personal: 'here',
    });
    expect(await titles()).toEqual([{ title: 'known on A' }]);
    // Signing in again changes nothing.
    expect((await signIn()).personal).toBe('here');
    expect(await titles()).toHaveLength(1);
  });

  it('B with its own main brain joins without a restore: both end with the union, same uids and hashes, and no local edit is lost silently (T13466, T13503)', async () => {
    const { a, b } = await twoBrains(
      [
        obsAt('O-a0000001', 'A before the cut', 'a', '2026-10-10 08:00:00'),
        // One row on both devices (same birth, one uid), edited on each.
        obsAt('O-shared01', 'shared one', 'A detail', '2026-10-10 08:00:00'),
        obsAt('O-shared02', 'shared two', 'A newer', '2026-10-10 09:30:00'),
        decAt('D0001', 'A decides', '2026-10-10 08:00:00'),
      ],
      [
        obsAt('O-b0000001', 'B on its own', 'b', '2026-10-10 08:00:00'),
        // B's edit is newer than A's: B keeps it and the stream takes it.
        obsAt('O-shared01', 'shared one', 'B detail', '2026-10-10 09:00:00'),
        // B's edit is older than A's: the stream's value wins, and the report names it.
        obsAt('O-shared02', 'shared two', 'B older', '2026-10-10 08:30:00'),
        decAt('D0002', 'B decides', '2026-10-10 08:05:00'),
      ],
    );
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    // A's observation and decision adopted; B's own observation and decision emitted.
    expect(joined.merged).toMatchObject({ adopted: 2, emitted: 2, unresolved: 0 });
    const lost = (joined.merged?.overwritten ?? []).map((f) => f.column).sort();
    expect(lost).toEqual(['narrative', 'updated_at']);
    expect(joined.merged?.overwritten.every((f) => f.table === 'brain_observations')).toBe(true);
    expect(joined.warnings.find((w) => w.code === 'W_SYNC_MERGE_OVERWROTE')?.message).toContain(
      'narrative',
    );
    // The store as it was before the merge is kept.
    expect(fs.existsSync(joined.merged?.safetyBackup ?? '')).toBe(true);

    await syncOk(b);
    await syncOk(a);
    await syncOk(b);
    // A received B's rows on its last pull; its next seal fills their content hashes.
    await syncOk(a);
    const obsSql = 'SELECT uid, id, title, narrative FROM brain_observations ORDER BY uid';
    const onA = await rowsOf(a, obsSql);
    expect(onA.map((r) => (r as { id: string }).id).sort()).toEqual([
      'O-a0000001',
      'O-b0000001',
      'O-shared01',
      'O-shared02',
    ]);
    expect(await rowsOf(b, obsSql)).toEqual(onA);
    const narrative = (rows: unknown[], id: string) =>
      (rows as Array<{ id: string; narrative: string }>).find((r) => r.id === id)?.narrative;
    // The newer write wins on both devices, whichever side made it.
    expect(narrative(onA, 'O-shared01')).toBe('B detail');
    expect(narrative(onA, 'O-shared02')).toBe('A newer');
    const decSql = 'SELECT uid, id, decision FROM brain_decisions ORDER BY id';
    const decA = await rowsOf(a, decSql);
    expect(decA.map((r) => (r as { id: string }).id)).toEqual(['D0001', 'D0002']);
    expect(await rowsOf(b, decSql)).toEqual(decA);
    const hashSql =
      "SELECT tbl, uid, chash FROM _sync_row_meta WHERE tbl IN ('brain_observations', 'brain_decisions') ORDER BY tbl, uid";
    const hashA = await rowsOf(a, hashSql);
    expect(hashA).toHaveLength(6);
    expect(hashA.every((r) => (r as { chash: string | null }).chash !== null)).toBe(true);
    expect(await rowsOf(b, hashSql)).toEqual(hashA);
  });

  it("a stream field written after the cut beats a never-synced row's later updated_at; each side's losses are reported (T13507)", async () => {
    const { a, b } = await twoBrains(
      [obsAt('O-shared03', 'shared three', 'orig', '2026-10-10 08:00:00')],
      [obsAt('O-shared03', 'shared three', 'orig', '2026-10-10 08:00:00')],
    );
    // A edits the narrative after its cut and pushes it.
    await onM(a, async () => {
      (await globalStore(a)).exec(
        "UPDATE brain_observations SET narrative = 'A real edit' WHERE id = 'O-shared03'",
      );
    });
    await syncOk(a);
    // Later, B (never synced) edits only the subtitle; its updated_at is newer than A's write.
    await new Promise((r) => setTimeout(r, 1500));
    await onM(b, async () => {
      (await globalStore(b)).exec(
        "UPDATE brain_observations SET subtitle = 'B edit', updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = 'O-shared03'",
      );
    });
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    // B's narrative ('orig') lost to A's real edit, and the report names it.
    expect(joined.merged?.overwritten).toContainEqual({
      table: 'brain_observations',
      uid: expect.any(String),
      column: 'narrative',
    });
    // The stream's untouched subtitle took B's newer value.
    expect((joined.merged?.replaced ?? []).map((f) => f.column)).toContain('subtitle');
    await syncOk(b);
    await syncOk(a);
    await syncOk(b);
    const sql = "SELECT uid, narrative, subtitle FROM brain_observations WHERE id = 'O-shared03'";
    const onA = await rowsOf(a, sql);
    expect(onA).toMatchObject([{ narrative: 'A real edit', subtitle: 'B edit' }]);
    expect(await rowsOf(b, sql)).toEqual(onA);
  });

  it('a never-synced row edited after the stream deleted it survives the delete on every device; an older one is removed and reported (T13508)', async () => {
    const { a, b } = await twoBrains(
      [
        obsAt('O-shared05', 'shared five', 'orig', '2026-10-10 08:00:00'),
        obsAt('O-shared06', 'shared six', 'orig', '2026-10-10 08:00:00'),
      ],
      [
        obsAt('O-shared05', 'shared five', 'orig', '2026-10-10 08:00:00'),
        // B's copy is untouched since before A's delete: the delete wins.
        obsAt('O-shared06', 'shared six', 'orig', '2026-10-10 08:00:00'),
      ],
    );
    // A deletes both rows after its cut and pushes.
    await onM(a, async () => {
      (await globalStore(a)).exec(
        "DELETE FROM brain_observations WHERE id IN ('O-shared05', 'O-shared06')",
      );
    });
    await syncOk(a);
    // Later, B (never synced) edits O-shared05; its updated_at is newer than A's delete.
    await new Promise((r) => setTimeout(r, 1500));
    await onM(b, async () => {
      (await globalStore(b)).exec(
        "UPDATE brain_observations SET narrative = 'B edit', updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = 'O-shared05'",
      );
    });
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    // The older copy lost to the delete, and the report and warning name it.
    expect(joined.merged?.deleted).toEqual([
      { table: 'brain_observations', uid: expect.any(String) },
    ]);
    expect(joined.warnings.find((w) => w.code === 'W_SYNC_MERGE_DELETED')?.message).toContain(
      joined.merged?.safetyBackup ?? '?',
    );
    // The newer edit restored its row over the delete, and the report names it.
    expect(joined.merged?.replaced).toContainEqual({
      table: 'brain_observations',
      uid: expect.any(String),
      column: '*',
    });
    await syncOk(b);
    await syncOk(a);
    await syncOk(b);
    const sql =
      "SELECT uid, id, narrative FROM brain_observations WHERE id IN ('O-shared05', 'O-shared06') ORDER BY id";
    const onA = await rowsOf(a, sql);
    expect(onA).toMatchObject([{ id: 'O-shared05', narrative: 'B edit' }]);
    expect(await rowsOf(b, sql)).toEqual(onA);
  });

  it('a merge join whose own row holds a key the stream already has is refused before anything changes, and joins once the key is freed (T13504)', async () => {
    const { a, b } = await twoBrains(
      [decAt('D0001', 'A decides', '2026-10-10 08:00:00')],
      [decAt('D0001', 'B also numbered it D0001', '2026-10-10 08:06:00')],
    );
    const refused = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    ).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toContain('brain_decisions D0001');
    // Nothing changed: B holds only its own row, never joined, and took no backup.
    const d1 = 'SELECT id, decision FROM brain_decisions ORDER BY id';
    expect(await rowsOf(b, d1)).toEqual([{ id: 'D0001', decision: 'B also numbered it D0001' }]);
    expect(
      await rowsOf(
        b,
        "SELECT key FROM _sync_meta WHERE key LIKE 'genesis%' OR key = 'sync.reconcile_due'",
      ),
    ).toEqual([]);

    // B gives its row a free key; the join now merges.
    await onM(b, async () => {
      (await globalStore(b)).exec("UPDATE brain_decisions SET id = 'D0003' WHERE id = 'D0001'");
    });
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    expect(joined.merged).toMatchObject({ adopted: 1, emitted: 1, unresolved: 0, overwritten: [] });
    await syncOk(b);
    await syncOk(a);
    await syncOk(b);
    const both = [
      { id: 'D0001', decision: 'A decides' },
      { id: 'D0003', decision: 'B also numbered it D0001' },
    ];
    expect(await rowsOf(a, d1)).toEqual(both);
    expect(await rowsOf(b, d1)).toEqual(both);
  });

  /** A cuts home:<user> with two credentials; B (never synced) holds its own for one of them (T13544). */
  const credentialBrains = async (beforeCut?: (a: Machine) => Promise<void>) => {
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    const account = async (m: Machine, id: number, label: string, secret: string) =>
      (await globalStore(m)).exec(
        `INSERT INTO accounts (id, provider, label, auth_type, secret_enc) VALUES (${id}, 'anthropic', '${label}', 'key', '${await encryptGlobal(secret, `account:anthropic:${label}`, { cleoHome: m.home })}')`,
      );
    await onM(a, async () => {
      await account(a, 1, 'work', 'sk-A-work');
      await account(a, 2, 'team', 'sk-A-team');
      await beforeCut?.(a);
      const db = await globalStore(a);
      setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_JOURNAL });
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL, allowUnreleased: true });
    });
    expect(
      (await onM(a, () => enableSyncPush(vopts(a, { scope: 'global', allowUnreleased: true }))))
        .status,
    ).toBe('enabled');
    await onM(a, async () => {
      setSyncFlag(await globalStore(a), 'sync.pull', true, { allowUnreleased: true });
    });
    await onM(b, () => account(b, 7, 'work', 'sk-B-work'));
    const secretOn = async (label: string) => {
      const row = (await onM(b, async () =>
        (
          await globalStore(b)
        )
          .prepare("SELECT secret_enc FROM accounts WHERE provider = 'anthropic' AND label = ?")
          .get(label),
      )) as { secret_enc: string | null } | undefined;
      return decryptGlobal(row?.secret_enc ?? '', `account:anthropic:${label}`, {
        cleoHome: b.home,
      });
    };
    return { a, b, secretOn };
  };

  it("a never-synced B merge-joins and can use A's credential, while B's own credential keeps B's value (T13544)", async () => {
    const { b, secretOn } = await credentialBrains();
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    // A's credential arrived usable under B's own key; the one B held stayed B's.
    expect(await secretOn('team')).toBe('sk-A-team');
    expect(await secretOn('work')).toBe('sk-B-work');
    expect(
      await onM(b, async () =>
        (await globalStore(b))
          .prepare("SELECT name FROM sqlite_master WHERE name = '_vault_sealed_credentials'")
          .all(),
      ),
    ).toEqual([]);
  });

  it('a merge join takes a credential A changed after the cut, not the stale checkpoint value (T13592)', async () => {
    const { a, b, secretOn } = await credentialBrains();
    // After the cut, A rotates its team key; cloud sync seals and pushes the change.
    await onM(a, async () => {
      (await globalStore(a))
        .prepare(
          "UPDATE accounts SET secret_enc = ? WHERE provider = 'anthropic' AND label = 'team'",
        )
        .run(
          await encryptGlobal('sk-A-team-rotated', 'account:anthropic:team', { cleoHome: a.home }),
        );
    });
    const pushed = await onM(a, () =>
      cloudSync(vopts(a, { scope: 'global', allowUnreleased: true })),
    );
    expect(pushed.streams[0]?.refused ?? null).toBeNull();

    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    expect(await secretOn('team')).toBe('sk-A-team-rotated');
    expect(await secretOn('work')).toBe('sk-B-work');
  });

  it('a merge join keeps a credential A revoked after the cut revoked, never re-filled from the checkpoint (T13593)', async () => {
    // A connects a service before the cut, so the checkpoint carries its sealed credential.
    const { a, b } = await credentialBrains(async (m) => {
      const blob = await encryptGlobal('{"access_token":"tok"}', 'service:github:personal', {
        cleoHome: m.home,
      });
      (await globalStore(m))
        .prepare(
          "INSERT INTO service_connections (id, provider, label, status, credentials_enc) VALUES (1, 'github', 'personal', 'active', ?)",
        )
        .run(blob);
    });
    // After the cut, A revokes it the way revokeConnection does, and syncs.
    await onM(a, async () => {
      (await globalStore(a)).exec(
        "UPDATE service_connections SET status = 'revoked', credentials_enc = NULL WHERE provider = 'github' AND label = 'personal'",
      );
    });
    const pushed = await onM(a, () =>
      cloudSync(vopts(a, { scope: 'global', allowUnreleased: true })),
    );
    expect(pushed.streams[0]?.refused ?? null).toBeNull();

    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    expect(
      await onM(b, async () =>
        (await globalStore(b))
          .prepare(
            "SELECT status, credentials_enc FROM service_connections WHERE provider = 'github'",
          )
          .get(),
      ),
    ).toEqual({ status: 'revoked', credentials_enc: null });
  });

  it('a merge join whose credential fill fails changes nothing, and the next attempt joins with them (T13544)', async () => {
    const { b, secretOn } = await credentialBrains();
    // B's machine key cannot be read: re-encrypting A's credential fails.
    const keyPath = path.join(b.home, 'machine-key');
    const saved = fs.readFileSync(keyPath);
    fs.rmSync(keyPath);
    fs.mkdirSync(keyPath);
    await expect(
      onM(b, () => enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true }))),
    ).rejects.toThrow();
    expect(
      await onM(b, async () =>
        (await globalStore(b)).prepare('SELECT label FROM accounts ORDER BY label').all(),
      ),
    ).toEqual([{ label: 'work' }]);
    fs.rmSync(keyPath, { recursive: true });
    fs.writeFileSync(keyPath, saved, { mode: 0o600 });
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    expect(await secretOn('team')).toBe('sk-A-team');
  });

  it('a credential A set before the cut is usable on B after restore + join, and never plaintext in the checkpoint (T13530)', async () => {
    const SECRET = 'sk-live-T13530-do-not-leak';
    const a = await machine('a', DEVICE_A, REPLICA_A);
    const b = await machine('b', DEVICE_B, REPLICA_B);
    await onM(a, async () => {
      const db = await globalStore(a);
      // Set before the journal starts: it can only reach B through the genesis checkpoint.
      db.prepare(
        "INSERT INTO accounts (id, provider, label, auth_type, secret_enc) VALUES (1, 'anthropic', 'work', 'key', ?)",
      ).run(await encryptGlobal(SECRET, 'account:anthropic:work', { cleoHome: a.home }));
      setCaptureEnabled(db, 'global', true, { schemaRoot: SYNC_JOURNAL });
      setSyncFlag(db, 'sync.seal', true, { schemaRoot: SYNC_JOURNAL, allowUnreleased: true });
    });
    const enabled = await onM(a, () =>
      enableSyncPush(vopts(a, { scope: 'global', allowUnreleased: true })),
    );
    expect(enabled.status).toBe('enabled');
    await onM(a, async () => {
      setSyncFlag(await globalStore(a), 'sync.pull', true, { allowUnreleased: true });
    });

    // The genesis checkpoint holds no plaintext secret (nor A's machine-bound ciphertext).
    const cp = fake.stream(HOME_STREAM).checkpoints.at(-1);
    if (!cp || !fake.escrow) throw new Error('fixture');
    const tar = gunzipSync(
      openAead(
        nexusHomeDataKey(fake.escrow.mk),
        fake.blobs.get(cp.blobSha256)?.bytes ?? Buffer.alloc(0),
        'checkpoint',
        `checkpoint/v2\n${cp.streamId}\n${cp.checkpointId}\n${cp.coversSeq}`,
      ),
    );
    expect(tar.includes(Buffer.from(SECRET))).toBe(false);
    const encA = await onM(a, async () =>
      (await globalStore(a)).prepare('SELECT secret_enc FROM accounts WHERE id = 1').get(),
    );
    expect(tar.includes(Buffer.from(String((encA as { secret_enc: string }).secret_enc)))).toBe(
      false,
    );

    const restored = await onM(b, () =>
      restoreNexusVault(vopts(b, { scope: 'global', mode: 'pull', force: true })),
    );
    expect(restored.status).toBe('restored');
    const joined = await onM(b, () =>
      enableSyncPush(vopts(b, { scope: 'global', allowUnreleased: true })),
    );
    expect(joined.status).toBe('joined');
    const r = await onM(b, () => cloudSync(vopts(b, { scope: 'global', allowUnreleased: true })));
    expect(r.streams[0]?.refused ?? null).toBeNull();

    const onB = (await onM(b, async () =>
      (
        await globalStore(b)
      )
        .prepare("SELECT secret_enc FROM accounts WHERE provider = 'anthropic' AND label = 'work'")
        .get(),
    )) as { secret_enc: string | null } | undefined;
    expect(onB?.secret_enc ?? null).not.toBeNull();
    // Usable on B: it opens under B's own machine key.
    expect(
      await decryptGlobal(onB?.secret_enc ?? '', 'account:anthropic:work', { cleoHome: b.home }),
    ).toBe(SECRET);
    // The sealed sidecar never reaches the placed store.
    expect(
      await onM(b, async () =>
        (await globalStore(b))
          .prepare("SELECT name FROM sqlite_master WHERE name = '_vault_sealed_credentials'")
          .all(),
      ),
    ).toEqual([]);
  });
});

describe('the server retirements a receiver confirms a retire by (T13366)', () => {
  const R1 = '0192aaaa-7f00-7000-8000-00000000000a';
  const R2 = '0192bbbb-7f00-7000-8000-00000000000b';
  const D1 = '0192dddd-7f00-7000-8000-00000000000d';
  const listed = (path: string, replicas: unknown[] | null) => ({
    find: async <T>(
      p: string,
      schema: { safeParse(v: unknown): { success: boolean; data?: T } },
    ): Promise<T | null> => {
      expect(p).toBe(path);
      if (replicas === null) return null;
      const parsed = schema.safeParse({ replicas });
      if (!parsed.success || parsed.data === undefined) throw new Error('listing does not parse');
      return parsed.data;
    },
  });
  const base = { deviceId: D1, deviceState: 'active', attachedAt: '2026-10-01T00:00:00.000Z' };
  const quiet = { lastSyncAt: null, presence: null, presenceAt: null };

  it('home: every retired replica on the listing with its successor; live ones confirm nothing', async () => {
    const conn = listed('/v1/account/home/replicas', [
      { ...base, ...quiet, replicaId: R1, retiredAt: '2026-10-09T00:00:01.000Z', successor: R2 },
      { ...base, ...quiet, replicaId: R2, retiredAt: null, successor: null },
    ]);
    expect(await serverRetirementsFor(conn, 'global')).toEqual([
      { replicaId: R1, successor: R2, retiredAt: '2026-10-09T00:00:01.000Z' },
    ]);
  });

  it('home on a server without the listing: none; a project stream with no server project: no source', async () => {
    expect(await serverRetirementsFor(listed('/v1/account/home/replicas', null), 'global')).toEqual(
      [],
    );
    const never = {
      find: async () => {
        throw new Error('a project stream without a server project has no retirement read');
      },
    };
    expect(await serverRetirementsFor(never, 'project')).toBeUndefined();
  });

  it('project: retired replicas from E15, a server without it confirms none (T13391)', async () => {
    const P = '0192ffff-7f00-7000-8000-00000000000f';
    const row = { projectId: P, deviceId: D1, deviceName: 'd', ...quiet };
    const e15 = (replicas: unknown[] | null) => ({
      find: async <T>(
        p: string,
        schema: { safeParse(v: unknown): { success: boolean; data?: T } },
      ): Promise<T | null> => {
        expect(p.startsWith(`/v1/projects/${P}/replicas?`)).toBe(true);
        if (replicas === null) return null;
        const parsed = schema.safeParse({ replicas, nextCursor: null });
        if (!parsed.success || parsed.data === undefined) throw new Error('E15 does not parse');
        return parsed.data;
      },
    });
    expect(
      await serverRetirementsFor(
        e15([
          { ...row, replicaId: R1, retiredAt: '2026-10-09T00:00:01.000Z', successor: R2 },
          { ...row, replicaId: R2 },
        ]),
        'project',
        P,
      ),
    ).toEqual([{ replicaId: R1, successor: R2, retiredAt: '2026-10-09T00:00:01.000Z' }]);
    expect(await serverRetirementsFor(e15(null), 'project', P)).toEqual([]);
  });

  it('a listing that fails confirms nothing this round and warns, never failing the pull (T13395)', async () => {
    for (const fail of [
      new Error('fetch failed'),
      new NexusError('E_NETWORK', 'server unavailable', 503, null),
      new NexusError('E_NOT_FOUND', 'no such route', 404, null),
    ]) {
      const conn = {
        warnings: [] as Array<{ code: string; message: string }>,
        find: async () => {
          throw fail;
        },
      };
      expect(await confirmableRetirements(conn, 'global')).toEqual([]);
      expect(conn.warnings).toHaveLength(1);
      expect(conn.warnings[0]?.code).toBe('W_NEXUS_RETIREMENTS_UNAVAILABLE');
    }
    const ok = {
      ...listed('/v1/account/home/replicas', []),
      warnings: [] as Array<{ code: string; message: string }>,
    };
    expect(await confirmableRetirements(ok, 'global')).toEqual([]);
    expect(ok.warnings).toHaveLength(0);
    const project = {
      find: async () => {
        throw new Error('never called');
      },
      warnings: [],
    };
    expect(await confirmableRetirements(project, 'project')).toBeUndefined();
  });
});

describe('history of a signed-out device (T16325)', () => {
  const yes = async () => true;
  const restoreB = (b: Machine, extra: Record<string, unknown> = {}) =>
    on(b, () =>
      restoreNexusVault(
        vopts(b, {
          mode: 'restore',
          projectId: REMOTE_PROJECT,
          into: b.root,
          relink: async () => {
            link(b);
            return [];
          },
          ...extra,
        }),
      ),
    );
  /** A second project of the account, with a key of its own and nothing in it. */
  function addOtherProject(): void {
    fake.addProject(OTHER_PROJECT, { [REPLICA_C]: DEVICE_A });
    const escrow = fake.escrow;
    if (!escrow) throw new Error('fixture: no escrow');
    const pdk = randomBytes(32);
    const wrappedProjectKey = wrapProjectKey(escrow.mk, pdk, OTHER_PROJECT, escrow.keyVersion);
    fake.projectKeys.set(OTHER_PROJECT, [
      { userId: USER, wrappedProjectKey, keyVersion: escrow.keyVersion },
    ]);
  }
  /** What B could have changed on the account. */
  const account = () => structuredClone({ c: fake.certificates, r: fake.revocations });
  it('the only device is signed out: after a yes a new device restores everything and writes the pins it verified', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await tail(a, lastSeq(a) + 1);
    signOut(a);
    const asked: SignedOutHistory[][] = [];
    const result = await restoreB(b, {
      confirmSignedOut: async (found: SignedOutHistory[]) => {
        asked.push(found);
        // Asked before anything is written.
        expect(account().r).toEqual([]);
        expect(fake.certificates.map((c) => c.deviceId)).toEqual([DEVICE_A]);
        return true;
      },
    });
    expect(result.status).toBe('restored');
    expect(taskCount(b)).toBe(taskCount(a));
    expect(asked).toEqual([
      [expect.objectContaining({ deviceId: DEVICE_A, name: 'a-laptop', streams: [STREAM] })],
    ]);
    expect(fake.revocations.map((r) => [r.deviceId, r.signerDeviceId, r.pins])).toEqual([
      [
        DEVICE_A,
        DEVICE_B,
        {
          replicas: { [REPLICA_A]: lastSeq(a) },
          checkpoints: { [STREAM]: fake.stream(STREAM).checkpoints.at(-1)?.coversSeq },
        },
      ],
    ]);
    // Asked once: the record answers from now on.
    await restoreB(b, { force: true, confirmSignedOut: () => Promise.reject(new Error('asked')) });
  });

  it.each([
    ['alone', false],
    ['next to a project that does not verify', true],
  ] as const)('a snapshot of a device that is still signed in needs no question and no record, %s', async (_, broken) => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    exec(b, "INSERT INTO tasks_tasks (id, title) VALUES ('B1', 'from b')");
    await on(b, () => pushNexusVault(vopts(b)));
    signOut(a);
    if (broken) {
      addOtherProject();
      // The listing names changes that the stream does not show.
      fake.stream(`project:${OTHER_PROJECT}`).headSeq = 3;
    }
    const c = await machine('c', DEVICE_C, REPLICA_C);
    const result = await restoreB(c, {
      confirmSignedOut: () => Promise.reject(new Error('asked')),
    });
    expect(result.status).toBe('restored');
    expect(taskCount(c)).toBe(taskCount(b));
    expect(fake.revocations).toEqual([]);
  });

  it('the record of one restore covers the other projects the device wrote to', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    addOtherProject();
    await tail({ ...a, replicaId: REPLICA_C }, 0, OTHER_PROJECT);
    signOut(a);
    await restoreB(b, { confirmSignedOut: yes });
    expect(fake.revocations.map((r) => r.pins.replicas[REPLICA_C])).toEqual([0]);
    const trusted = await on(b, async () =>
      unlockNexusAccountKey(await connectNexusVault(vopts(b)), { readOnly: true }),
    );
    const wrap = fake.projectKeys.get(OTHER_PROJECT)?.[0];
    const page = await new Journal({
      http: new Http({ baseUrl: API, token: b.token, deviceId: b.deviceId, fetch: fake.fetch }),
      streamId: `project:${OTHER_PROJECT}`,
      replicaId: b.replicaId,
      deviceId: b.deviceId,
      signing: b.keys.signing,
      key: unwrapProjectKey(trusted.masterKey, wrap?.wrappedProjectKey ?? '', OTHER_PROJECT, 1),
      fetch: fake.fetch,
    }).pull({ after: 0, knowsAllReplicas: true, replicas: {} }, trusted.signers);
    expect(page.segments).toHaveLength(1);
  });

  it('a newest snapshot the server leaves out of its list is never replaced by an older one', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    exec(a, "INSERT INTO tasks_tasks (id, title) VALUES ('A1', 'from a')");
    await on(a, () => pushNexusVault(vopts(a)));
    const older: FetchLike = async (input, init) => {
      const real = await fake.fetch(input, init);
      const isRead = (init?.method ?? 'GET') === 'GET';
      if (!isRead || !new URL(input).pathname.endsWith('/checkpoints')) return real;
      const body = (await real.json()) as { data: { checkpoints: Checkpoint[] } };
      const newest = fake.stream(STREAM).headCheckpointId;
      const checkpoints = body.data.checkpoints.filter((cp) => cp.checkpointId !== newest);
      return Response.json({ ...body, data: { ...body.data, checkpoints } });
    };
    await expect(restoreB(b, { fetch: older })).rejects.toThrow();
    expect(fs.existsSync(path.join(b.root, '.cleo', 'cleo.db'))).toBe(false);
  });

  it('a restore counts the conflicts of every turn, not only of the last', async () => {
    const turn = (over: Partial<ApplyReport>, after: number): PullStreamReport => ({
      stream: STREAM,
      refused: null,
      refusedKind: null,
      segments: 1,
      vaultDeltas: 0,
      staged: 1,
      redelivered: 0,
      after,
      head: 2,
      apply: {
        applied: 1,
        conflict: 0,
        void: 0,
        pending: 0,
        heldSkew: 0,
        refusedSchema: 0,
        conflicts: 0,
        passes: 1,
        rebased: 0,
        proven: 0,
        held: [],
        undoBudget: null,
        deferred: 0,
        ...over,
      },
    });
    const turns = [turn({ conflict: 1, deferred: 1 }, 2), turn({}, 2)];
    const next = async () => turns.shift() ?? turn({}, 2);
    expect(await pullToHead(next, 2)).toEqual({
      applied: 2,
      problem: '1 change(s) in conflict',
    });
    expect(await pullToHead(async () => turn({}, 2), 2)).toEqual({ applied: 1, problem: null });
    expect((await pullToHead(async () => turn({}, 2), 5)).problem).toBe('3 segment(s) not read');
  });

  it('a no, and nobody to ask, leave the account and the target as they were', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    signOut(a);
    const before = account();
    const no = await failure(restoreB(b, { confirmSignedOut: async () => false }));
    expect(no.code).toBe('E_NEXUS_SIGNED_OUT_HISTORY');
    const nobody = await failure(restoreB(b));
    expect(nobody.code).toBe('E_NEXUS_SIGNED_OUT_HISTORY');
    expect(nobody.message).toContain('a-laptop');
    expect(nobody.fix).toContain('--accept-signed-out-devices');
    expect(account()).toEqual(before);
    expect(fs.existsSync(path.join(b.root, '.cleo', 'cleo.db'))).toBe(false);
  });

  it('what the key signs past its pins stays refused, and a withheld record does not widen them', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    signOut(a);
    await restoreB(b, { confirmSignedOut: yes });
    const pinned = lastSeq(a);
    await tail(a, pinned + 1);
    const key = async () =>
      on(b, async () =>
        unlockNexusAccountKey(await connectNexusVault(vopts(b)), { readOnly: true }),
      );
    const pull = async () => {
      const k = await key();
      const wrap = fake.projectKeys.get(REMOTE_PROJECT)?.[0];
      return new Journal({
        http: new Http({ baseUrl: API, token: b.token, deviceId: b.deviceId, fetch: fake.fetch }),
        streamId: STREAM,
        replicaId: b.replicaId,
        deviceId: b.deviceId,
        signing: b.keys.signing,
        key: unwrapProjectKey(k.masterKey, wrap?.wrappedProjectKey ?? '', REMOTE_PROJECT, 1),
        fetch: fake.fetch,
      }).pull({ after: 0, knowsAllReplicas: true, replicas: {} }, k.signers);
    };
    await expect(pull()).rejects.toThrow(/past its pin/);
    fake.revocations = [];
    fake.certificates = fake.certificates.map((c) => ({ ...c, live: true }));
    await expect(pull()).rejects.toThrow(/past its pin/);
  });

  it('several signed-out devices, and a replaced key of a device that is still signed in, are accepted together', async () => {
    const { a, b } = await twoMachines();
    const c = await machine('c', DEVICE_C, REPLICA_C);
    fake.replicas.get(REMOTE_PROJECT)?.set(REPLICA_C, DEVICE_C);
    await on(a, () => pushNexusVault(vopts(a)));
    await on(c, async () => unlockNexusAccountKey(await connectNexusVault(vopts(c))));
    await tail(c, 0);
    signOut(a);
    signOut(c);
    // C signed in again with new keys: the old certificate stays, a new live one joins it.
    const signing = generateEd25519();
    const encryption = generateX25519();
    const escrow = fake.escrow;
    if (!escrow) throw new Error('fixture: no escrow');
    const grant = createDeviceGrant({
      masterKey: escrow.mk,
      userId: USER,
      keyVersion: escrow.keyVersion,
      recipient: {
        deviceId: DEVICE_C,
        encryptionPublicKey: encryption.publicKey,
        signingPublicKey: signing.publicKey,
      },
      signer: { deviceId: DEVICE_C, signing },
    });
    fake.certificates.push({
      deviceId: DEVICE_C,
      encryptionPublicKey: b64(encryption.publicKey),
      signingPublicKey: b64(signing.publicKey),
      keyVersion: escrow.keyVersion,
      certificate: grant.certificate,
      live: true,
    });
    const result = await restoreB(b, { confirmSignedOut: yes });
    expect(result.status).toBe('restored');
    expect(fake.revocations.map((r) => r.deviceId).sort()).toEqual([DEVICE_A, DEVICE_C]);
    expect(fake.revocations.find((r) => r.deviceId === DEVICE_C)?.signingPublicKey).toBe(
      b64(c.keys.signing.publicKey),
    );
  });

  it('a stream that does not verify to its end stops everything before the question', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await tail(a, lastSeq(a) + 1);
    signOut(a);
    const last = fake.stream(STREAM).segments.at(-1);
    if (!last) throw new Error('fixture: no segment');
    last.signature = b64(Buffer.alloc(64, 1));
    const before = account();
    const err = await failure(
      restoreB(b, { confirmSignedOut: () => Promise.reject(new Error('asked')) }),
    );
    expect(err.code).toBe('E_NEXUS_SIGNED_OUT_HISTORY');
    expect(err.message).toContain('invalid signature');
    expect(account()).toEqual(before);
  });

  it.each([
    ['its key', /\/projects\/[^/]+\/keys$/, 404, 'could not be read'],
    ['its snapshot list', /\/checkpoints$/, 404, 'did not find it'],
    ['its newest snapshot', /\/checkpoints$/, { checkpoints: [] }, 'newest snapshot'],
    ['its newest changes', /\/segments$/, { segments: [] }, 'newest changes'],
  ] as const)('a server that leaves out %s gets no record: pins only narrow', async (_, route, answer, says) => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await tail(a, lastSeq(a) + 1);
    signOut(a);
    const hiding: FetchLike = async (input, init) => {
      const url = new URL(input);
      const real = await fake.fetch(input, init);
      if ((init?.method ?? 'GET') !== 'GET' || !route.test(url.pathname)) return real;
      if (!decodeURIComponent(url.pathname).includes(REMOTE_PROJECT)) return real;
      if (answer === 404) {
        const error = { code: 'E_NOT_FOUND', message: 'not found', requestId: 'r' };
        return Response.json({ success: false, error }, { status: 404 });
      }
      const body = (await real.json()) as { data: Record<string, unknown> };
      const nextAfter = Number(url.searchParams.get('after'));
      return Response.json({ ...body, data: { ...body.data, nextAfter, ...answer } });
    };
    const before = account();
    const confirm = () => Promise.reject(new Error('asked'));
    const err = await failure(
      on(b, () => acceptSignedOutDevices({ ...vopts(b), fetch: hiding, confirm })),
    );
    expect(err.code).toBe('E_NEXUS_SIGNED_OUT_HISTORY');
    expect(err.message).toContain(says);
    expect(err.message).toContain('nothing was changed');
    expect(account()).toEqual(before);
  });

  it('a device held to some projects cannot accept: it would lock out what it does not see', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    signOut(a);
    const device = fake.devices.get(DEVICE_B);
    if (!device) throw new Error('fixture: no device B');
    device.projectIds = [REMOTE_PROJECT];
    const before = account();
    const err = await failure(restoreB(b, { confirmSignedOut: yes }));
    expect(err.code).toBe('E_NEXUS_SIGNED_OUT_HISTORY');
    expect(err.message).toContain('only some of your projects');
    expect(account()).toEqual(before);
  });

  it('a certificate the account key did not make is never pinned', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    fake.certificates = fake.certificates.map((c) => ({
      ...c,
      live: false,
      certificate: b64(Buffer.alloc(32, 7)),
    }));
    const err = await restoreB(b, { confirmSignedOut: yes }).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain('unknown device');
    expect(fake.revocations).toEqual([]);
  });

  it('a record that could not be written is written on the next run', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    signOut(a);
    let broken = true;
    const flaky: FetchLike = async (input, init) => {
      if (broken && new URL(input).pathname.endsWith('/revocations')) {
        throw new TypeError('network down');
      }
      return fake.fetch(input, init);
    };
    await expect(restoreB(b, { confirmSignedOut: yes, fetch: flaky })).rejects.toThrow();
    expect(fake.revocations).toEqual([]);
    broken = false;
    const again = await restoreB(b, { confirmSignedOut: yes, fetch: flaky });
    expect(again.status).toBe('restored');
    expect(fake.revocations).toHaveLength(1);
  });

  it('a machine that already holds the data accepts the device without a restore', async () => {
    const { a, b } = await twoMachines();
    await on(a, () => pushNexusVault(vopts(a)));
    await restoreOntoB(b);
    signOut(a);
    const accepted = await on(b, () => acceptSignedOutDevices({ ...vopts(b), confirm: yes }));
    expect(accepted.map((d) => d.deviceId)).toEqual([DEVICE_A]);
    expect(await on(b, () => acceptSignedOutDevices({ ...vopts(b), confirm: yes }))).toEqual([]);
    expect((await on(b, () => verifyNexusVault(vopts(b)))).verdict).toBe('match');
  });
});
