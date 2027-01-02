/**
 * `cleo cloud status|whoami|devices|projects` against a mocked Nexus API
 * (cleo-nexus device contract v2.15 §4.0.3, §4.0.4, §4.2 E2/E3/E5/E13/E14/E15,
 * §4.4). Every test uses its own temp CLEO home and project; nothing touches
 * the real ones, and no request leaves the process.
 *
 * @task T12871
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStableDeviceId } from '../../llm/stable-device-id.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDbAtPath,
} from '../../store/dual-scope-db.js';
import { setCaptureEnabled } from '../../store/sync/capture.js';
import { setSyncFlag } from '../../store/sync/flags.js';
import { GENESIS_CUT_KEY_PREFIX, GENESIS_PENDING_KEY_PREFIX } from '../../store/sync/genesis.js';
import {
  ensureGlobalReplica,
  ensureProjectReplica,
  listReplicas,
  RECONCILE_DUE_KEY,
  reconcileDue,
} from '../../store/sync/replica.js';
import { ReplicaRegistry } from '../../store/sync/replica-registry.js';
import { putSyncMeta } from '../../store/sync/schema.js';
import { generateEd25519, generateX25519 } from '../crypto.js';
import type { FetchLike } from '../http.js';
import { NexusError } from '../http.js';
import { NexusAccountError } from '../nexus-auth.js';
import {
  listNexusCloudDevices,
  listNexusCloudProjects,
  nexusCloudWhoami,
  showNexusCloudProject,
} from '../nexus-cloud.js';
import {
  getNexusCloudStatus,
  NexusCloudOfflineError,
  nexusStatusVerdict,
  readNexusLocalReplicaId,
  W_NEXUS_NO_REPLICA,
  W_NEXUS_NOT_LINKED_LOCALLY,
  W_NEXUS_REPLICA_UNREADABLE,
  W_NEXUS_STATUS_COMPOSED,
  W_NEXUS_STATUS_HOLDERS,
} from '../nexus-cloud-status.js';
import { FileNexusTokenStore } from '../nexus-credentials.js';
import {
  applyEnrolment,
  NEXUS_DEVICE_ENV,
  NexusDeviceEnrolment,
  NexusDeviceStore,
} from '../nexus-device.js';
import { nexusApiErrorToAccountError } from '../nexus-enrol.js';
import { linkProjectToNexus, readNexusProjectLink } from '../nexus-link.js';

const API = 'https://api.nexus.test';
const USER = '0198a1b2-0000-7000-8000-0000000000aa';
const DEVICE = '0198a1b2-0000-7000-8000-0000000000d1';
const OTHER_DEVICE = '0198a1b2-0000-7000-8000-0000000000d2';
const PROJECT_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const REMOTE_PROJECT_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a99';
const REPLICA = '0198a1b2-0000-7000-8000-0000000000e1';
const ORG = '0198a1b2-0000-7000-8000-0000000000f1';
const NOW = '2026-09-30T12:00:00.000Z';
const GLOBAL_REPLICA = '0198a1b2-0000-7000-8000-0000000000e7';
const OTHER_GLOBAL_REPLICA = '0198a1b2-0000-7000-8000-0000000000e8';
const THIRD_GLOBAL_REPLICA = '0198a1b2-0000-7000-8000-0000000000e9';

function json(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'req-test' },
  });
}

function ok(data: object): Response {
  return json(200, { success: true, data, meta: { requestId: 'r' } });
}

function fail(status: number, code: string, details?: Record<string, string | boolean>): Response {
  return json(status, {
    success: false,
    error: {
      code,
      message: `${code} from server`,
      requestId: 'r',
      ...(details ? { details } : {}),
    },
  });
}

interface Call {
  method: string;
  url: URL;
  auth: string;
}

type Handler = (url: URL) => Response | Promise<Response>;

/** `GET /v1/account/me` as Cleo Nexus answers it: the only place that names the home stream's head (T16462). */
function accountMe(
  homeStream: { streamId: string; headSeq: number; headCheckpointId: string | null } | null,
): Response {
  return ok({
    user: { ...whoami.user, emailVerified: true },
    homeStream,
    devices: 1,
    projects: 1,
    organizations: [{ ...whoami.organizations[0], members: 1 }],
    encryption: { configured: true, keyVersion: 1 },
  });
}

/**
 * A routing mock: `routes[pathname]` answers; anything else is the server's 404.
 * An account without a `/v1/account/me` route has no home stream yet.
 */
function mockServer(given: Record<string, Handler>): { fetch: FetchLike; calls: Call[] } {
  const routes: Record<string, Handler> = { '/v1/account/me': () => accountMe(null), ...given };
  const calls: Call[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({
      method: init?.method ?? 'GET',
      url,
      auth: new Headers(init?.headers).get('authorization') ?? '',
    });
    const handler = routes[url.pathname];
    return handler ? handler(url) : fail(404, 'E_NOT_FOUND');
  };
  return { fetch, calls };
}

const deviceView = {
  deviceId: DEVICE,
  name: 'laptop',
  platform: 'darwin',
  arch: 'arm64',
  cliVersion: '2026.9.99',
  createdAt: NOW,
  lastSeenAt: null,
  state: 'active',
  profile: 'device',
  current: true,
};

const whoami = {
  serverTime: NOW,
  user: { id: USER, email: 'dev@example.test', name: 'Dev' },
  organizations: [{ id: ORG, name: 'Personal', slug: 'personal', role: 'owner', personal: true }],
  credential: {
    kind: 'device',
    credentialId: '0198a1b2-0000-7000-8000-0000000000c1',
    profile: 'device',
    scopes: ['account:read', 'devices:read', 'projects:read'],
    createdAt: NOW,
    lastUsedAt: null,
    idleExpiresAt: NOW,
  },
  device: deviceView,
};

function replicaRow(replicaId: string, deviceId = DEVICE): Record<string, string | null> {
  return {
    projectId: PROJECT_ID,
    replicaId,
    deviceId,
    deviceName: 'laptop',
    deviceState: 'active',
    attachedAt: NOW,
    lastSyncAt: null,
    presence: null,
    presenceAt: NOW,
  };
}

const projectDetail = {
  project: {
    projectId: PROJECT_ID,
    label: 'proj',
    encryptedName: null,
    remoteUrl: null,
    organizationId: ORG,
    createdByUserId: USER,
    createdAt: NOW,
    organizationName: 'Personal',
    deletedAt: null,
  },
  role: 'owner',
  canTrash: true,
  openConflicts: 0,
  replicas: [replicaRow(REPLICA)],
  devices: { active: 1, total: 1 },
  replicaCount: 1,
  lastSyncAt: null,
  truncated: false,
  stream: { streamId: `project:${PROJECT_ID}`, headSeq: 7, headCheckpointId: null },
  checkpoints: [],
};

let base: string;
let home: string;
let projectRoot: string;
let devices: NexusDeviceStore;
let sessions: FileNexusTokenStore;
let savedFlag: string | undefined;
let savedHome: string | undefined;
let savedCleoDir: string | undefined;
let token: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'nexus-cloud-'));
  home = join(base, 'cleo-home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  projectRoot = join(base, 'proj');
  mkdirSync(join(projectRoot, '.cleo'), { recursive: true });
  writeFileSync(join(projectRoot, '.cleo', 'project-id'), `${PROJECT_ID}\n`);
  savedFlag = process.env[NEXUS_DEVICE_ENV];
  savedHome = process.env['CLEO_HOME'];
  savedCleoDir = process.env['CLEO_DIR'];
  process.env[NEXUS_DEVICE_ENV] = '1';
  process.env['CLEO_HOME'] = home;
  // The project's .cleo/ (the test harness pins CLEO_DIR elsewhere otherwise).
  process.env['CLEO_DIR'] = join(projectRoot, '.cleo');
  devices = new NexusDeviceStore(join(home, 'nexus-device.json'), {
    cleoHome: home,
    lockWaitMs: 10_000,
  });
  sessions = new FileNexusTokenStore(join(home, 'nexus-credentials.json'));
  token = '';
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (savedFlag === undefined) delete process.env[NEXUS_DEVICE_ENV];
  else process.env[NEXUS_DEVICE_ENV] = savedFlag;
  if (savedHome === undefined) delete process.env['CLEO_HOME'];
  else process.env['CLEO_HOME'] = savedHome;
  if (savedCleoDir === undefined) delete process.env['CLEO_DIR'];
  else process.env['CLEO_DIR'] = savedCleoDir;
  rmSync(base, { recursive: true, force: true });
});

async function signIn(): Promise<void> {
  token = `cnx_d1_${randomBytes(32).toString('base64url')}`;
  const enc = generateX25519();
  const sig = generateEd25519();
  await devices.update((tx) => {
    tx.set(
      API,
      USER,
      applyEnrolment(
        tx.get(API, USER),
        new NexusDeviceEnrolment({
          deviceId: DEVICE,
          keys: {
            encryption: {
              publicKey: enc.publicKey.toString('base64'),
              privateKey: enc.privateKey.toString('base64'),
            },
            signing: {
              publicKey: sig.publicKey.toString('base64'),
              privateKey: sig.privateKey.toString('base64'),
            },
          },
          credential: {
            credentialId: '0198a1b2-0000-7000-8000-0000000000c1',
            token,
            profile: 'device',
            scopes: ['account:read', 'devices:read', 'projects:read'],
            createdAt: NOW,
          },
        }),
      ),
    );
  });
}

function linkProject(remoteProjectId = PROJECT_ID): void {
  writeFileSync(
    join(projectRoot, '.cleo', 'nexus-link.json'),
    JSON.stringify({
      version: 1,
      links: {
        [API]: {
          apiUrl: API,
          localProjectId: PROJECT_ID,
          remoteProjectId,
          organizationId: ORG,
          label: 'proj',
          streamId: `project:${PROJECT_ID}`,
          linkedAt: NOW,
        },
      },
    }),
  );
}

/** A project store with one active replica row (the S1 `_sync_replica` shape). */
function bindReplica(): void {
  const db = new DatabaseSync(join(projectRoot, '.cleo', 'cleo.db'));
  db.exec(
    `CREATE TABLE _sync_replica (replica_id TEXT PRIMARY KEY, scope TEXT, nonce TEXT, device_id TEXT,
       file_ino INTEGER, file_birth INTEGER, bound_at TEXT, bound_why TEXT, retired_at TEXT, successor TEXT)`,
  );
  db.prepare(
    `INSERT INTO _sync_replica VALUES (?, 'project', 'n', 'host', 1, NULL, ?, 'first-open', NULL, NULL)`,
  ).run(REPLICA, NOW);
  db.close();
}

function opts(fetch: FetchLike, extra: Record<string, string | number | (() => Date)> = {}) {
  return { apiUrl: API, fetch, deviceStore: devices, store: sessions, projectRoot, ...extra };
}

async function failure(p: Promise<object>): Promise<NexusAccountError> {
  const err = await p.then(
    () => null,
    (e: Error) => e,
  );
  expect(err).toBeInstanceOf(NexusAccountError);
  return err as NexusAccountError;
}

describe('cloud whoami (E2)', () => {
  it('returns the caller with the device credential and never the token', async () => {
    await signIn();
    const server = mockServer({ '/v1/whoami': () => ok(whoami) });
    const result = await nexusCloudWhoami(opts(server.fetch));
    expect(result.apiUrl).toBe(API);
    expect(result.credential.profile).toBe('device');
    expect(result.device?.deviceId).toBe(DEVICE);
    expect(server.calls.every((c) => c.auth === `Bearer ${token}`)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('cnx_d1_');
  });

  it('reads the inherited account preference with the same device credential without applying it', async () => {
    await signIn();
    const server = mockServer({
      '/v1/whoami': () => ok({ ...whoami, device: { ...deviceView, policy: { autonomy: null } } }),
      '/v1/account/preferences': () => ok({ autonomy: 'yolo' }),
    });
    const result = await nexusCloudWhoami(opts(server.fetch));
    expect(result.autonomyPreference).toEqual({
      desired: 'yolo',
      source: 'account',
      status: 'selected',
      effective: 'not-verified',
    });
    expect(server.calls.map((c) => [c.method, c.url.pathname])).toEqual([
      ['GET', '/v1/whoami'],
      ['GET', '/v1/account/preferences'],
    ]);
    expect(server.calls.every((c) => c.auth === `Bearer ${token}`)).toBe(true);
  });

  it('prefers explicit device autonomy without reading the account', async () => {
    await signIn();
    const server = mockServer({
      '/v1/whoami': () =>
        ok({ ...whoami, device: { ...deviceView, policy: { autonomy: 'strict' } } }),
      '/v1/account/preferences': () => ok({ autonomy: 'yolo' }),
    });
    const result = await nexusCloudWhoami(opts(server.fetch));
    expect(result.autonomyPreference).toMatchObject({ desired: 'strict', source: 'device' });
    expect(server.calls).toHaveLength(1);
  });

  it('preserves local policy when the override is unavailable or the device differs', async () => {
    await signIn();
    for (const device of [
      deviceView,
      { ...deviceView, policy: { autonomy: 'new-mode' } },
      { ...deviceView, deviceId: OTHER_DEVICE, policy: { autonomy: null } },
      { ...deviceView, state: 'revoked', policy: { autonomy: 'yolo' } },
    ]) {
      const server = mockServer({
        '/v1/whoami': () => ok({ ...whoami, device }),
        '/v1/account/preferences': () => ok({ autonomy: 'yolo' }),
      });
      const result = await nexusCloudWhoami(opts(server.fetch));
      expect(result.autonomyPreference).toMatchObject({ desired: null, source: 'preserve-local' });
      expect(server.calls).toHaveLength(1);
    }
  });

  it('preserves local policy when the account is not the device owner', async () => {
    await signIn();
    const server = mockServer({
      '/v1/whoami': () =>
        ok({
          ...whoami,
          user: { ...whoami.user, id: OTHER_DEVICE },
          device: { ...deviceView, policy: { autonomy: 'yolo' } },
        }),
    });
    const result = await nexusCloudWhoami(opts(server.fetch));
    expect(result.autonomyPreference).toMatchObject({ desired: null, source: 'preserve-local' });
    expect(server.calls).toHaveLength(1);
  });

  it('preserves local policy for null, an older API or denied preference read', async () => {
    await signIn();
    for (const response of [
      () => ok({ autonomy: null }),
      () => ok({}),
      () => ok({ autonomy: 'new-mode' }),
      () => fail(404, 'E_NOT_FOUND'),
      () => fail(403, 'E_FORBIDDEN'),
    ]) {
      const server = mockServer({
        '/v1/whoami': () =>
          ok({ ...whoami, device: { ...deviceView, policy: { autonomy: null } } }),
        '/v1/account/preferences': response,
      });
      const result = await nexusCloudWhoami(opts(server.fetch));
      expect(result.autonomyPreference).toMatchObject({ desired: null, source: 'preserve-local' });
    }
  });

  it('refuses with E_NEXUS_DEVICE_REQUIRED when CLEO_NEXUS_DEVICE=0', async () => {
    process.env[NEXUS_DEVICE_ENV] = '0';
    const server = mockServer({});
    const err = await failure(nexusCloudWhoami(opts(server.fetch)));
    expect(err.code).toBe('E_NEXUS_DEVICE_REQUIRED');
    expect(server.calls).toHaveLength(0);
  });

  it('is E_NEXUS_NOT_SIGNED_IN with no credential', async () => {
    const err = await failure(nexusCloudWhoami(opts(mockServer({}).fetch)));
    expect(err.code).toBe('E_NEXUS_NOT_SIGNED_IN');
  });
});

describe('cloud devices (E5)', () => {
  it('follows nextCursor across pages, sends limit and state, and reports truncation', async () => {
    await signIn();
    const server = mockServer({
      '/v1/devices': (url) =>
        url.searchParams.get('cursor') === null
          ? ok({ devices: [deviceView], nextCursor: 'c1', truncated: false })
          : ok({
              devices: [{ ...deviceView, deviceId: OTHER_DEVICE, current: false }],
              nextCursor: null,
              truncated: true,
            }),
    });
    const result = await listNexusCloudDevices({ ...opts(server.fetch), state: 'all' });
    expect(result.devices.map((d) => d.deviceId)).toEqual([DEVICE, OTHER_DEVICE]);
    expect(result.count).toBe(2);
    expect(result.paging).toEqual({ pages: 2, truncated: true, pageLimitReached: false });
    expect(result.warnings.map((w) => w.code)).toContain('W_NEXUS_TRUNCATED');
    expect(server.calls[0]?.url.searchParams.get('limit')).toBe('200');
    expect(server.calls[0]?.url.searchParams.get('state')).toBe('all');
    expect(server.calls[1]?.url.searchParams.get('cursor')).toBe('c1');
  });

  it('maps a 403 insufficient-scope per §4.0.4', async () => {
    await signIn();
    const server = mockServer({
      '/v1/devices': () =>
        fail(403, 'E_FORBIDDEN', { reason: 'insufficient-scope', requiredScope: 'devices:read' }),
    });
    const err = await failure(listNexusCloudDevices(opts(server.fetch)));
    expect(err.code).toBe('E_NEXUS_INSUFFICIENT_SCOPE');
    expect(err.message).toContain('devices:read');
  });
});

describe('cloud projects (E13, E14, E15)', () => {
  const item = {
    ...projectDetail.project,
    role: 'owner',
    streamId: `project:${PROJECT_ID}`,
    headSeq: 7,
    headCheckpointId: null,
    maxSchemaVersion: null,
    openConflicts: 0,
    replicas: [replicaRow(REPLICA)],
    devices: { active: 1, total: 1 },
    replicaCount: 1,
    lastSyncAt: null,
    replicasTruncated: false,
  };

  it('stops at the page budget and says so', async () => {
    await signIn();
    const server = mockServer({
      '/v1/projects': () =>
        ok({ projects: [item], nextCursor: 'more', projectsTruncated: false, truncated: false }),
    });
    const result = await listNexusCloudProjects({
      ...opts(server.fetch, { maxPages: 1 }),
      organizationId: ORG,
    });
    expect(result.count).toBe(1);
    expect(result.paging.pageLimitReached).toBe(true);
    expect(result.paging.projectsTruncated).toBe(false);
    expect(result.warnings.map((w) => w.code)).toContain('W_NEXUS_PAGE_LIMIT');
    expect(server.calls[0]?.url.searchParams.get('organizationId')).toBe(ORG);
  });

  it('show defaults to the current project and reads the full replica list from E15 when E14 cut it', async () => {
    await signIn();
    const server = mockServer({
      [`/v1/projects/${PROJECT_ID}`]: () => ok({ ...projectDetail, truncated: true }),
      [`/v1/projects/${PROJECT_ID}/replicas`]: (url) =>
        url.searchParams.get('cursor') === null
          ? ok({ replicas: [replicaRow(REPLICA)], nextCursor: 'r2', truncated: false })
          : ok({ replicas: [replicaRow(OTHER_DEVICE)], nextCursor: null, truncated: false }),
    });
    const result = await showNexusCloudProject(opts(server.fetch));
    expect(result.projectId).toBe(PROJECT_ID);
    expect(result.currentProject).toBe(true);
    expect(result.devices.active).toBe(1);
    expect(result.replicas).toHaveLength(2);
    expect(result.replicaPaging.pages).toBe(2);
  });

  it('show without an id outside a project is E_NEXUS_NOT_A_PROJECT, before any request', async () => {
    await signIn();
    const server = mockServer({});
    const outside = join(base, 'empty');
    mkdirSync(outside);
    // No project: unpin the store (an absolute CLEO_DIR wins over projectRoot); afterEach restores it.
    delete process.env['CLEO_DIR'];
    const err = await failure(
      showNexusCloudProject({ ...opts(server.fetch), projectRoot: outside }),
    );
    expect(err.code).toBe('E_NEXUS_NOT_A_PROJECT');
    expect(server.calls).toHaveLength(0);
  });

  it('show of an unknown project is a mapped request failure', async () => {
    await signIn();
    const err = await failure(
      showNexusCloudProject({ ...opts(mockServer({}).fetch), projectId: 'nope' }),
    );
    expect(err.code).toBe('E_NEXUS_REQUEST_FAILED');
  });
});

describe('cloud status (E3, §4.4)', () => {
  const remote = {
    serverTime: NOW,
    apiVersion: 'v1',
    user: whoami.user,
    credential: whoami.credential,
    device: deviceView,
    project: {
      projectId: PROJECT_ID,
      registered: true,
      organizationId: ORG,
      organizationName: 'Personal',
      role: 'owner',
    },
    replica: {
      replicaId: REPLICA,
      attached: true,
      attachedElsewhere: false,
      attachedAt: NOW,
      lastSyncAt: null,
      presenceAt: NOW,
      lastReplicaSeq: null,
    },
    stream: {
      streamId: `project:${PROJECT_ID}`,
      headSeq: 7,
      headCheckpointId: null,
      openConflicts: 0,
      devices: { active: 2, total: 3 },
    },
    checks: [
      { id: 'credential.valid', ok: true, required: true, detail: '' },
      { id: 'device.registered', ok: true, required: true, detail: '' },
      { id: 'device.active', ok: true, required: true, detail: '' },
      { id: 'project.registered', ok: true, required: true, detail: '' },
      { id: 'replica.attached', ok: true, required: true, detail: '' },
    ],
    verdict: 'ok',
  };

  it('is not-signed-in with no credential, and makes no network call', async () => {
    const server = mockServer({});
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.verdict).toBe('not-signed-in');
    expect(result.remote).toBeNull();
    expect(result.summary.signedIn).toBe(false);
    expect(result.local.credentialsPath).toBe(devices.location);
    expect(server.calls).toHaveLength(0);
  });

  it('a malformed session file reads as not signed in, with a warning naming it; the file is left as is (T13677)', async () => {
    writeFileSync(sessions.location, '{"version": 1, "sessions": []}', { mode: 0o600 });
    const server = mockServer({});
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.verdict).toBe('not-signed-in');
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: 'W_NEXUS_CREDENTIALS_UNREADABLE',
        message: expect.stringContaining(sessions.location),
      }),
    );
    expect(server.calls).toHaveLength(0);
  });

  it('lists the devices holding the project, with fresh or stale presence (T13290)', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const stale = new Date(Date.parse(NOW) - 3 * 86_400_000).toISOString();
    const server = mockServer({
      '/v1/status': () => ok(remote),
      [`/v1/projects/${PROJECT_ID}/replicas`]: () =>
        ok({
          replicas: [
            replicaRow(REPLICA),
            { ...replicaRow('r-other', OTHER_DEVICE), deviceName: 'desk', presenceAt: stale },
          ],
          nextCursor: null,
          truncated: false,
        }),
    });
    const result = await getNexusCloudStatus({ ...opts(server.fetch), now: () => new Date(NOW) });
    expect(result.holders).toEqual([
      {
        deviceId: DEVICE,
        deviceName: 'laptop',
        replicaId: REPLICA,
        presenceAt: NOW,
        lastSyncAt: null,
        fresh: true,
        thisDevice: true,
      },
      {
        deviceId: OTHER_DEVICE,
        deviceName: 'desk',
        replicaId: 'r-other',
        presenceAt: stale,
        lastSyncAt: null,
        fresh: false,
        thisDevice: false,
      },
    ]);
    expect(result.warnings.map((w) => w.code)).not.toContain(W_NEXUS_STATUS_HOLDERS);
  });

  it('a replica list that cannot be read is a warning, never a failure (T13290)', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const server = mockServer({ '/v1/status': () => ok(remote) });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
    expect(result.holders).toBeUndefined();
    expect(result.warnings.map((w) => w.code)).toContain(W_NEXUS_STATUS_HOLDERS);
  });

  it('keeps an existing link across a home switch and changes the replica exactly once with --rebind', async () => {
    vi.stubEnv('XDG_STATE_HOME', join(base, 'state'));
    await signIn();
    let switchDuringRegistration = false;
    const other = join(base, 'other');
    const server = mockServer({
      '/v1/projects': () => {
        if (switchDuringRegistration) process.env['CLEO_HOME'] = other;
        return ok({ project: projectDetail.project, streamId: projectDetail.stream.streamId });
      },
      [`/v1/projects/${PROJECT_ID}/replicas`]: () => ok({ replicaId: REPLICA }),
    });
    const options = { ...opts(server.fetch), cliVersion: 'test' };
    const first = await linkProjectToNexus(options);
    expect(first.replica?.replicaId).toBeTruthy();
    expect((await linkProjectToNexus(options)).replica?.replicaId).toBe(first.replica?.replicaId);
    const original = readNexusProjectLink(projectRoot, API);

    switchDuringRegistration = true;
    const race = await failure(linkProjectToNexus(options));
    expect(race.code).toBe('E_NEXUS_REPLICA_HOME');
    expect(race.fix).toContain(`cleo project link --rebind --api-url ${API}`);
    expect(race.fix).toContain(`cleo project link --api-url ${API}`);
    const calls = server.calls.length;
    expect((await failure(linkProjectToNexus(options))).code).toBe('E_NEXUS_REPLICA_HOME');
    expect(server.calls).toHaveLength(calls);
    expect(readNexusProjectLink(projectRoot, API)).toEqual(original);

    const next = await linkProjectToNexus({ ...options, rebind: true });
    expect(next.replica?.reboundFrom).toBe(first.replica?.replicaId);
    expect(next.replica?.replicaId).not.toBe(first.replica?.replicaId);
    const db = new DatabaseSync(join(projectRoot, '.cleo', 'cleo.db'), { readOnly: true });
    try {
      expect(listReplicas(db)).toHaveLength(2);
      expect(reconcileDue(db)).toMatchObject({
        from: first.replica?.replicaId,
        to: next.replica?.replicaId,
      });
    } finally {
      db.close();
    }
  });

  it.each([
    'explicit rebind',
    'revoked holder',
  ])('keeps unsent edits due for replay on %s', async (route) => {
    vi.stubEnv('XDG_STATE_HOME', join(base, 'state'));
    await signIn();
    let attaches = 0;
    const server = mockServer({
      '/v1/projects': () =>
        ok({ project: projectDetail.project, streamId: projectDetail.stream.streamId }),
      [`/v1/projects/${PROJECT_ID}/replicas`]: () => {
        attaches++;
        return route === 'revoked holder' && attaches === 2
          ? fail(409, 'E_CONFLICT', { holderState: 'revoked', holderSameUser: true })
          : ok({ replicaId: REPLICA });
      },
    });
    const options = { ...opts(server.fetch), cliVersion: 'test' };
    const first = await linkProjectToNexus(options);
    const db = new DatabaseSync(join(projectRoot, '.cleo', 'cleo.db'));
    try {
      setCaptureEnabled(db, 'project', true);
      db.exec(
        "INSERT INTO tasks_tasks (id, title, type, status) VALUES ('T1', 'unsent', 'task', 'pending')",
      );
      const edits = db.prepare("SELECT state FROM _sync_capture WHERE tbl = 'tasks_tasks'");
      expect(edits.all()).toEqual([{ state: 'live' }]);
      const next = await linkProjectToNexus({ ...options, rebind: route === 'explicit rebind' });
      expect(next.replica?.reboundFrom).toBe(first.replica?.replicaId);
      // Still live: the new replica seals it as it was written (T16418).
      expect(edits.all()).toEqual([{ state: 'live' }]);
      expect(reconcileDue(db)).toMatchObject({
        from: first.replica?.replicaId,
        to: next.replica?.replicaId,
      });
      expect(attaches).toBe(route === 'explicit rebind' ? 2 : 3);
    } finally {
      db.close();
    }
  });

  it('separates a connected project from a mismatched local home, sending projectId and replicaId', async () => {
    await signIn();
    bindReplica();
    // Legacy stores had no binding_home. The binding home's registry witnessed this nonce and file,
    // and on Linux shared XDG state the project link + sealed Nexus device identify the home.
    vi.stubEnv('HOME', base);
    vi.stubEnv('USERPROFILE', base);
    vi.stubEnv('XDG_STATE_HOME', join(base, 'state'));
    const owner = join(base, '.cleo');
    mkdirSync(owner, { mode: 0o700 });
    const ownerDevice = '0198a1b2-0000-7000-8000-0000000000d9';
    const ownerEnc = generateX25519();
    const ownerSig = generateEd25519();
    const ownerStore = new NexusDeviceStore(join(owner, 'nexus-device.json'), {
      cleoHome: owner,
      lockWaitMs: 10_000,
    });
    await ownerStore.update((tx) => {
      tx.set(
        API,
        USER,
        applyEnrolment(
          tx.get(API, USER),
          new NexusDeviceEnrolment({
            deviceId: ownerDevice,
            keys: {
              encryption: {
                publicKey: ownerEnc.publicKey.toString('base64'),
                privateKey: ownerEnc.privateKey.toString('base64'),
              },
              signing: {
                publicKey: ownerSig.publicKey.toString('base64'),
                privateKey: ownerSig.privateKey.toString('base64'),
              },
            },
            credential: {
              credentialId: '0198a1b2-0000-7000-8000-0000000000c9',
              token: `cnx_d1_${randomBytes(32).toString('base64url')}`,
              profile: 'device',
              scopes: ['account:read', 'devices:read', 'projects:read'],
              createdAt: NOW,
            },
          }),
        ),
      );
    });
    writeFileSync(
      join(projectRoot, '.cleo', 'nexus-link.json'),
      JSON.stringify({
        version: 1,
        links: {
          [API]: {
            apiUrl: API,
            localProjectId: PROJECT_ID,
            remoteProjectId: PROJECT_ID,
            organizationId: ORG,
            label: 'proj',
            streamId: `project:${PROJECT_ID}`,
            linkedAt: NOW,
            replicaId: REPLICA,
            nexusDeviceId: ownerDevice,
            attachedAt: NOW,
          },
        },
      }),
    );
    vi.stubEnv('CLEO_HOME', owner);
    const registry = ReplicaRegistry.forDevice('host');
    registry.upsert(REPLICA, {
      scope: 'project',
      nonce: 'n',
      dbRealpath: realpathSync(join(projectRoot, '.cleo', 'cleo.db')),
    });
    vi.stubEnv('CLEO_HOME', home);
    const server = mockServer({ '/v1/status': () => ok(remote) });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
    expect(result.summary).toMatchObject({
      signedIn: true,
      registered: true,
      linked: true,
      replicaAttached: true,
      devices: 2,
      headSeq: 7,
      openConflicts: 0,
      lastPresenceAt: NOW,
    });
    expect(result.local).toMatchObject({
      nexusDeviceId: DEVICE,
      profile: 'device',
      projectId: PROJECT_ID,
      replicaId: REPLICA,
      replicaBinding: { boundDeviceId: 'host', boundHome: realpathSync(owner), matches: false },
    });
    expect(result.local.linkPath).toContain('nexus-link.json');
    const q = server.calls[0]?.url.searchParams;
    expect(q?.get('projectId')).toBe(PROJECT_ID);
    expect(q?.get('replicaId')).toBe(REPLICA);
    expect(server.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('cnx_d1_');
  });

  it('downgrades to not-linked without a local link entry', async () => {
    await signIn();
    bindReplica();
    const server = mockServer({ '/v1/status': () => ok(remote) });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.verdict).toBe('not-linked');
    expect(result.summary.linked).toBe(false);
    expect(result.warnings.map((w) => w.code)).toContain(W_NEXUS_NOT_LINKED_LOCALLY);
  });

  it('downgrades to not-linked with no bound replica, and sends no replicaId', async () => {
    await signIn();
    linkProject();
    const server = mockServer({ '/v1/status': () => ok({ ...remote, replica: null }) });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.verdict).toBe('not-linked');
    expect(result.local.replicaId).toBeNull();
    expect(server.calls[0]?.url.searchParams.has('replicaId')).toBe(false);
  });

  it('names the relay project Nexus reads the board through, or says it is missing (T16090)', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const relayCheck = async (answer: Handler) => {
      const server = mockServer({
        '/v1/status': () => ok(remote),
        [`/v1/projects/${PROJECT_ID}/relay-link`]: answer,
      });
      const result = await getNexusCloudStatus(opts(server.fetch));
      return result.remote?.checks.find((c) => c.id === 'project.relay-link');
    };
    expect(await relayCheck(() => ok({ relaySlug: 'orchard', available: [] }))).toMatchObject({
      ok: true,
      required: false,
      detail: 'served as orchard',
    });
    expect(await relayCheck(() => ok({ relaySlug: null, available: [] }))).toMatchObject({
      ok: false,
      required: false,
      detail: expect.stringContaining('cleo cloud listen'),
    });
    expect(await relayCheck(() => fail(404, 'E_NOT_FOUND'))).toBeUndefined();
  });

  it('outside a project asks about the device only', async () => {
    await signIn();
    const outside = join(base, 'empty');
    mkdirSync(outside);
    // No project: unpin the store (an absolute CLEO_DIR wins over projectRoot); afterEach restores it.
    delete process.env['CLEO_DIR'];
    const server = mockServer({
      '/v1/status': () => ok({ ...remote, project: null, replica: null, stream: null }),
    });
    const result = await getNexusCloudStatus({ ...opts(server.fetch), projectRoot: outside });
    expect(result.verdict).toBe('ok');
    expect(result.local.projectId).toBeNull();
    expect(server.calls[0]?.url.search).toBe('');
  });

  it('composes the status from E2 and E14 when the server has no E3', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const server = mockServer({
      '/v1/whoami': () => ok(whoami),
      [`/v1/projects/${PROJECT_ID}`]: () => ok(projectDetail),
    });
    const result = await getNexusCloudStatus(opts(server.fetch, { now: () => new Date(NOW) }));
    expect(result.warnings.map((w) => w.code)).toContain(W_NEXUS_STATUS_COMPOSED);
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
    expect(result.summary.replicaAttached).toBe(true);
    expect(result.summary.devices).toBe(1);
    expect(result.remote?.checks.map((c) => c.id)).toEqual([
      'credential.valid',
      'device.registered',
      'device.active',
      'project.registered',
      'project.writable',
      'replica.attached',
      'presence.fresh',
      'replica.synced',
      'conflicts.none',
    ]);
  });

  it('composed: a replica attached from another device is not-linked', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const server = mockServer({
      '/v1/whoami': () => ok(whoami),
      [`/v1/projects/${PROJECT_ID}`]: () =>
        ok({ ...projectDetail, replicas: [replicaRow(REPLICA, OTHER_DEVICE)] }),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.verdict).toBe('not-linked');
    expect(result.remote?.replica?.attachedElsewhere).toBe(true);
  });

  async function configureSync(scope: 'project' | 'global', enabled: boolean) {
    const dir = scope === 'global' ? home : join(projectRoot, '.cleo');
    const db = getDualScopeNativeDb(await openDualScopeDbAtPath(scope, join(dir, 'cleo.db')));
    try {
      const schemaRoot = join(import.meta.dirname, '../../../migrations/sync-journal');
      setCaptureEnabled(db, scope, enabled, { schemaRoot });
      for (const flag of ['sync.seal', 'sync.push', 'sync.pull'] as const)
        setSyncFlag(db, flag, enabled, { schemaRoot, allowUnreleased: true });
    } finally {
      _resetDualScopeDbCache(scope);
    }
  }

  // Bind real scratch replicas in the test home so that local and server ids
  // can be varied independently. Never push, pull, or open the user's stores.
  async function readyStores(
    disabled?: 'capture' | 'seal' | 'push' | 'pull' | 'pending' | 'missing' | 'reconcile',
  ) {
    await signIn();
    linkProject();
    const registry = new ReplicaRegistry(join(home, 'fixture-registry.json'), getStableDeviceId());
    const schemaRoot = join(import.meta.dirname, '../../../migrations/sync-journal');
    async function prepare(scope: 'project' | 'global') {
      const dbPath = join(scope === 'project' ? join(projectRoot, '.cleo') : home, 'cleo.db');
      const db = getDualScopeNativeDb(await openDualScopeDbAtPath(scope, dbPath));
      try {
        const bind = scope === 'project' ? ensureProjectReplica : ensureGlobalReplica;
        const { replicaId } = bind(db, { mode: 'test', registry, schemaRoot, dbPath });
        const omit = scope === 'project' ? disabled : undefined;
        if (omit === 'reconcile')
          putSyncMeta(
            db,
            RECONCILE_DUE_KEY,
            JSON.stringify({ from: REPLICA, to: replicaId, scope, at: NOW }),
            NOW,
          );
        setCaptureEnabled(db, scope, omit !== 'capture', { schemaRoot });
        for (const flag of ['seal', 'push', 'pull'] as const)
          setSyncFlag(db, `sync.${flag}`, omit !== flag, { schemaRoot, allowUnreleased: true });
        const stream = scope === 'project' ? `project:${PROJECT_ID}` : `home:${USER}`;
        if (omit !== 'missing') putSyncMeta(db, GENESIS_CUT_KEY_PREFIX + stream, '0', NOW);
        if (omit === 'pending') putSyncMeta(db, GENESIS_PENDING_KEY_PREFIX + stream, '0', NOW);
        return replicaId;
      } finally {
        _resetDualScopeDbCache(scope);
      }
    }
    const project = await prepare('project');
    const global = await prepare('global');
    return {
      status: {
        ...remote,
        stream: { ...remote.stream, headCheckpointId: 'checkpoint-1' },
        replica: { ...remote.replica, replicaId: project },
      },
      homeRow: { replicaId: global, deviceId: DEVICE, lastSyncAt: null },
    };
  }

  const homeHead = { streamId: `home:${USER}`, headSeq: 1, headCheckpointId: 'home-1' };
  it.each([
    'capture',
    'seal',
    'push',
    'pull',
    'missing',
    'pending',
  ] as const)('T15624 blocks only project replication for %s with an attached, ready home', async (disabled) => {
    const { status, homeRow } = await readyStores(disabled);
    const server = mockServer({
      '/v1/status': () => ok(status),
      '/v1/account/home/replicas': () => ok({ replicas: [homeRow] }),
      '/v1/account/me': () => accountMe(homeHead),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
    expect(result.summary.replicationReady).toEqual({ project: false, global: true });
    const reason =
      disabled === 'missing' || disabled === 'pending'
        ? `genesis-${disabled}`
        : `${disabled}-disabled`;
    expect(result.summary.replicationReasons).toEqual({ project: [reason], global: [] });
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: 'W_NEXUS_REPLICATION_NOT_READY',
        message: expect.stringContaining('project'),
      }),
    );
  });

  it('T15624 accepts confirmed cut zero before the first sync and rejects foreign attachments', async () => {
    const { status, homeRow } = await readyStores();
    const rows = [homeRow];
    const server = mockServer({
      '/v1/status': () => ok(status),
      '/v1/account/home/replicas': () => ok({ replicas: rows }),
      '/v1/account/me': () => accountMe(homeHead),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.summary.replicationReady).toEqual({ project: true, global: true });
    expect(result.summary.replicationReasons).toEqual({ project: [], global: [] });
    expect(result.summary.lastSyncAt).toBeNull();
    expect(result.warnings.map((w) => w.code)).not.toContain('W_NEXUS_REPLICATION_NOT_READY');
    rows.push({ ...homeRow, replicaId: OTHER_GLOBAL_REPLICA });
    const duplicate = await getNexusCloudStatus(opts(server.fetch));
    expect(duplicate.summary.replicationReady).toEqual({ project: true, global: false });
    expect(duplicate.summary.replicationReasons.global).toEqual(['attachment-ambiguous']);
    expect(duplicate.warnings).toContainEqual(
      expect.objectContaining({
        code: 'W_NEXUS_REPLICATION_NOT_READY',
        message: expect.stringContaining('global'),
      }),
    );
    rows.shift();
    status.replica.replicaId = REPLICA;
    const other = await getNexusCloudStatus(opts(server.fetch));
    expect(other.summary.replicationReasons).toEqual({
      project: ['replica-mismatch'],
      global: ['replica-mismatch'],
    });
    expect(server.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('T15624 checks server genesis after a reset and handles a sequence-zero checkpoint', async () => {
    const { status, homeRow } = await readyStores();
    const read = (
      stream: typeof remote.stream | typeof status.stream | null,
      homeStream: Parameters<typeof accountMe>[0],
    ) =>
      getNexusCloudStatus(
        opts(
          mockServer({
            '/v1/status': () => ok({ ...status, stream }),
            '/v1/account/home/replicas': () => ok({ replicas: [homeRow] }),
            '/v1/account/me': () => accountMe(homeStream),
          }).fetch,
        ),
      );
    const missing = await read(null, null);
    expect(missing.summary.replicationReasons).toEqual({
      project: ['genesis-missing'],
      global: ['genesis-missing'],
    });
    const reset = await read(remote.stream, { ...homeHead, headCheckpointId: null });
    expect(reset.summary.recovery.project.state).toBe('missing-checkpoint');
    expect(reset.summary.recovery.global.state).toBe('missing-checkpoint');
    // Data on the server and no verified start (T16462 AC3).
    expect(reset.summary.replicationReasons).toEqual({
      project: ['genesis-missing'],
      global: ['genesis-unverified'],
    });
    const zero = await read(
      { ...remote.stream, headSeq: 0 },
      {
        ...homeHead,
        headSeq: 0,
        headCheckpointId: null,
      },
    );
    expect(zero.summary.replicationReady).toEqual({ project: false, global: false });
    const confirmed = await read(
      { ...status.stream, headSeq: 0 },
      { ...homeHead, headSeq: 0, headCheckpointId: 'checkpoint-2' },
    );
    expect(confirmed.summary.replicationReady).toEqual({ project: true, global: true });
  });

  it('T16462 reads the home head from the account, and says plainly when it was never sent', async () => {
    const { status, homeRow } = await readyStores();
    const project = {
      ...status,
      stream: { ...status.stream, headSeq: 0 },
      replica: { ...status.replica, lastSyncAt: NOW },
    };
    const read = (me: Handler) =>
      getNexusCloudStatus(
        opts(
          mockServer({
            '/v1/status': () => ok(project),
            '/v1/account/home/replicas': () => ok({ replicas: [homeRow] }),
            '/v1/account/me': me,
          }).fetch,
        ),
      );
    const codes = (r: Awaited<ReturnType<typeof read>>) => r.warnings.map((x) => x.code);

    const sent = await read(() => accountMe(homeHead));
    expect(sent.verdict).toBe('ok');
    expect(sent.global?.stream).toEqual(homeHead);
    expect(sent.summary.replicationReady).toEqual({ project: true, global: true });
    expect(codes(sent)).not.toContain('W_NEXUS_REPLICATION_NOT_READY');

    // A head that could not be read proves nothing either way.
    const unread = await read(() => fail(403, 'E_FORBIDDEN'));
    expect(unread.global).toMatchObject({ supported: true, attached: true });
    expect(unread.global?.stream).toBeUndefined();
    expect(unread.summary.replicationReasons.global).toEqual(['genesis-unverified']);
    expect(codes(unread)).toContain('W_NEXUS_GLOBAL_UNREADABLE');

    // Never sent: this store has no cut and the server holds nothing.
    const db = getDualScopeNativeDb(await openDualScopeDbAtPath('global', join(home, 'cleo.db')));
    db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(`${GENESIS_CUT_KEY_PREFIX}home:${USER}`);
    _resetDualScopeDbCache('global');
    for (const empty of [null, { ...homeHead, headSeq: 0, headCheckpointId: null }]) {
      const never = await read(() => accountMe(empty));
      expect(never.verdict).toBe('ok');
      expect(never.summary.replicationReasons).toEqual({ project: [], global: ['never-sent'] });
      expect(never.summary.recovery.global.state).toBe('missing-checkpoint');
      expect(codes(never)).not.toContain('W_NEXUS_REPLICATION_NOT_READY');
      expect(never.warnings.find((x) => x.code === 'W_NEXUS_GLOBAL_NEVER_SENT')?.message).toContain(
        'cleo sync enable push --scope global',
      );
    }
    // Another device sent it: this store has not joined, which is not "never sent".
    const joined = await read(() => accountMe(homeHead));
    expect(joined.summary.replicationReasons.global).toEqual(['genesis-missing']);
  });

  it('T15624 a pending reconcile blocks the rebound project alone', async () => {
    const { status, homeRow } = await readyStores('reconcile');
    const result = await getNexusCloudStatus(
      opts(
        mockServer({
          '/v1/status': () => ok(status),
          '/v1/account/home/replicas': () => ok({ replicas: [homeRow] }),
          '/v1/account/me': () => accountMe(homeHead),
        }).fetch,
      ),
    );
    expect(result.summary.replicationReasons).toEqual({
      project: ['reconcile-pending'],
      global: [],
    });
  });

  it('T15624 reports effective kill switches without changing the saved settings', async () => {
    const { status, homeRow } = await readyStores();
    const server = mockServer({
      '/v1/status': () => ok(status),
      '/v1/account/home/replicas': () => ok({ replicas: [homeRow] }),
      '/v1/account/me': () => accountMe(homeHead),
    });
    for (const flag of ['capture', 'seal', 'push', 'pull'] as const) {
      const name = `CLEO_SYNC_${flag.toUpperCase()}`;
      vi.stubEnv(name, '0');
      const result = await getNexusCloudStatus(opts(server.fetch));
      expect(result.summary.sync?.projectFlags?.[flag]).toBe(true);
      expect(result.summary.sync?.globalFlags?.[flag]).toBe(true);
      const reasons = [`${flag}-suppressed`];
      expect(result.summary.replicationReasons).toEqual({ project: reasons, global: reasons });
      vi.stubEnv(name, undefined);
    }
  });

  it('T15666 requires project evidence even with a current global store', async () => {
    const { status, homeRow } = await readyStores();
    let lastSyncAt: string | null = null;
    const stream = { ...status.stream, headSeq: 0 };
    const server = mockServer({
      '/v1/status': () => ok({ ...status, stream, replica: { ...status.replica, lastSyncAt } }),
      '/v1/account/home/replicas': () =>
        ok({
          replicas: [{ ...homeRow, lastSyncAt: NOW }],
        }),
      '/v1/account/me': () => accountMe({ ...homeHead, headSeq: 0 }),
    });
    const read = () => getNexusCloudStatus(opts(server.fetch));
    const first = await read();
    expect(first.connectionVerdict).toBe('ok');
    expect(first.verdict).toBe('attention');
    expect(first.summary.replicationReady).toEqual({ project: true, global: true });
    expect(first.summary.recovery).toEqual({
      project: { state: 'no-confirmed-sync', headSeq: 0, lastSyncAt: null },
      global: { state: 'ready-to-verify', headSeq: 0, lastSyncAt: NOW },
    });
    lastSyncAt = NOW;
    const current = await read();
    expect(current.verdict).toBe('ok');
    expect(current.summary.recovery.project.state).toBe('ready-to-verify');
    stream.openConflicts = 1;
    expect((await read()).summary.recovery.project.state).toBe('conflicts');
    stream.openConflicts = 0;
    stream.headSeq = 1;
    expect((await read()).summary.recovery.project.state).toBe('head-mismatch');
    stream.headSeq = 0;
    lastSyncAt = '2099-01-01T00:00:00Z';
    expect((await read()).summary.recovery.project.state).toBe('unknown');
    lastSyncAt = NOW;
    status.replica.replicaId = REPLICA;
    expect((await read()).summary.recovery.project).toEqual({
      state: 'blocked',
      headSeq: 0,
      lastSyncAt: null,
    });
    expect(server.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('T16195 names server and local conflicts apart and is never ok while a store holds something', async () => {
    const { status, homeRow } = await readyStores();
    const server = {
      ...status,
      stream: { ...status.stream, headSeq: 0 },
      replica: { ...status.replica, lastSyncAt: NOW },
    };
    const read = () =>
      getNexusCloudStatus(
        opts(
          mockServer({
            '/v1/status': () => ok(server),
            '/v1/account/home/replicas': () => ok({ replicas: [homeRow] }),
            '/v1/account/me': () => accountMe(homeHead),
          }).fetch,
        ),
      );
    const none = (r: Awaited<ReturnType<typeof read>>) =>
      r.remote?.checks.find((c) => c.id === 'conflicts.none')?.ok;
    const store = async (scope: 'project' | 'global', sql: string) => {
      const path = join(scope === 'project' ? join(projectRoot, '.cleo') : home, 'cleo.db');
      getDualScopeNativeDb(await openDualScopeDbAtPath(scope, path)).exec(sql);
      _resetDualScopeDbCache(scope);
    };
    const conflictIn = (stream: string) =>
      `INSERT INTO _sync_conflict (stream, seq, txn_idx, op_idx, kind, tbl, uid, columns_json, resolution, op_hlc, origin, created_at)
       VALUES ('${stream}', 1, 0, 0, 'field', 'tasks_tasks', 'u', '["title"]', 'incoming-applied', 'h', 'r', '${NOW}')`;
    expect((await read()).verdict).toBe('ok');

    await store('project', conflictIn(`project:${PROJECT_ID}`));
    const local = await read();
    expect(local.verdict).toBe('attention');
    expect(local.summary).toMatchObject({
      openConflicts: 1,
      serverOpenConflicts: 0,
      localOpenConflicts: 1,
    });
    expect(none(local)).toBe(false);
    expect(local.summary.recovery.project.state).toBe('conflicts');

    await store('project', "UPDATE _sync_conflict SET resolved_at = 'x'");
    expect((await read()).verdict).toBe('ok');
    await store('global', conflictIn(`home:${USER}`));
    expect((await read()).verdict).toBe('attention');
  });

  it('T15624 Axiom has a healthy connection with all project switches off and no home attachment', async () => {
    const { status } = await readyStores('missing');
    await configureSync('project', false);
    const server = mockServer({
      '/v1/status': () =>
        ok({ ...status, stream: { ...status.stream, headSeq: 0, headCheckpointId: null } }),
      '/v1/account/home/replicas': () => ok({ replicas: [] }),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
    expect(result.summary).toMatchObject({
      linked: true,
      replicaAttached: true,
      headSeq: 0,
      lastSyncAt: null,
      recovery: {
        project: { state: 'blocked', headSeq: 0, lastSyncAt: null },
        global: { state: 'blocked', headSeq: null, lastSyncAt: null },
      },
      replicationReady: { project: false, global: false },
      replicationReasons: {
        project: [
          'capture-disabled',
          'seal-disabled',
          'push-disabled',
          'pull-disabled',
          'genesis-missing',
        ],
        global: ['not-attached'],
      },
    });
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        code: 'W_NEXUS_REPLICATION_NOT_READY',
        message: expect.stringMatching(/project.*global/),
      }),
    );
  });

  it('T15565 keeps local sync flags separate from connection and last sync across scopes', async () => {
    linkProject();
    bindReplica();
    await configureSync('global', true);
    const server = mockServer({
      '/v1/status': () => ok(remote),
      '/v1/account/home/replicas': () =>
        ok({
          replicas: [{ replicaId: OTHER_GLOBAL_REPLICA, deviceId: OTHER_DEVICE, lastSyncAt: NOW }],
        }),
    });
    const flags = {
      projectFlags: { capture: false, seal: false, push: false, pull: false, strict: false },
      globalFlags: { capture: true, seal: true, push: true, pull: true, strict: false },
    };
    const signedOut = await getNexusCloudStatus(opts(server.fetch));
    expect(signedOut.summary.replicationReady).toEqual({ project: false, global: false });
    expect(signedOut.summary.replicationReasons.global).toContain('attachment-unknown');
    expect(signedOut.summary.sync).toEqual({
      ...flags,
      globalAttached: null,
      globalLastSyncAt: null,
    });
    expect(server.calls).toHaveLength(0);
    await signIn();
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
    expect(result.summary).toMatchObject({ linked: true, replicaAttached: true, lastSyncAt: null });
    expect(result.summary.sync).toEqual({
      ...flags,
      globalAttached: false,
      globalLastSyncAt: null,
    });
    expect(server.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(server.calls.filter((c) => c.url.pathname === '/v1/account/home/replicas')).toHaveLength(
      1,
    );
    const other = await getNexusCloudStatus(opts(server.fetch, { projectId: REMOTE_PROJECT_ID }));
    expect(other.summary.replicationReasons.project).toContain('store-unavailable');
    expect(other.summary.sync).toMatchObject({
      projectFlags: null,
      globalFlags: flags.globalFlags,
    });
  });

  it('T15565 reports enabled project sync independently of a disabled but attached home', async () => {
    await signIn();
    linkProject();
    await configureSync('project', true);
    await configureSync('global', false);
    const server = mockServer({
      '/v1/status': () => ok(remote),
      '/v1/account/home/replicas': () =>
        ok({ replicas: [{ replicaId: GLOBAL_REPLICA, deviceId: DEVICE, lastSyncAt: NOW }] }),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.summary.sync).toEqual({
      projectFlags: { capture: true, seal: true, push: true, pull: true, strict: false },
      globalFlags: { capture: false, seal: false, push: false, pull: false, strict: false },
      globalAttached: true,
      globalLastSyncAt: NOW,
    });
    expect(result.summary.lastSyncAt).toBeNull();
    expect(server.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('T15565 leaves an ambiguous home sync time unknown even with an attached device', async () => {
    await signIn();
    const server = mockServer({
      '/v1/status': () => ok(remote),
      '/v1/account/home/replicas': () =>
        ok({
          replicas: [
            { replicaId: GLOBAL_REPLICA, deviceId: DEVICE, lastSyncAt: NOW },
            { replicaId: OTHER_GLOBAL_REPLICA, deviceId: DEVICE, lastSyncAt: null },
          ],
        }),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.summary.sync).toEqual({
      projectFlags: null,
      globalFlags: null,
      globalAttached: true,
      globalLastSyncAt: null,
    });
  });

  it('offline is E_NEXUS_UNREACHABLE carrying the local facts', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const fetch: FetchLike = async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    };
    const err = await failure(getNexusCloudStatus(opts(fetch)));
    expect(err).toBeInstanceOf(NexusCloudOfflineError);
    expect(err.code).toBe('E_NEXUS_UNREACHABLE');
    const details = (err as NexusCloudOfflineError).publicDetails;
    expect(details.local.projectId).toBe(PROJECT_ID);
    expect(details.local.signedIn).toBe(true);
    expect(details.summary.headSeq).toBeNull();
    expect(details.summary.sync).toMatchObject({
      projectFlags: { push: false, pull: false },
      globalFlags: null,
      globalAttached: null,
      globalLastSyncAt: null,
    });
    expect(Array.isArray(details.warnings)).toBe(true);
  });

  it('offline keeps the warnings collected before the failure', async () => {
    await signIn();
    linkProject();
    writeFileSync(join(projectRoot, '.cleo', 'cleo.db'), 'this is not a sqlite database');
    const fetch: FetchLike = async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    };
    const err = await failure(getNexusCloudStatus(opts(fetch)));
    const codes = (err as NexusCloudOfflineError).publicDetails.warnings.map((w) => w.code);
    expect(codes).toContain(W_NEXUS_REPLICA_UNREADABLE);
  });

  it('a revoked device is mapped, not reported as a verdict', async () => {
    await signIn();
    const server = mockServer({
      '/v1/status': () => fail(401, 'E_UNAUTHENTICATED', { reason: 'device-revoked' }),
    });
    const err = await failure(getNexusCloudStatus(opts(server.fetch)));
    expect(err.code).toBe('E_NEXUS_DEVICE_REVOKED');
  });

  it('review M1: an unreadable store is attention, never not-linked, and not reported as unbound', async () => {
    await signIn();
    linkProject();
    writeFileSync(join(projectRoot, '.cleo', 'cleo.db'), 'this is not a sqlite database');
    const server = mockServer({ '/v1/status': () => ok({ ...remote, replica: null }) });
    const result = await getNexusCloudStatus(opts(server.fetch));
    const codes = result.warnings.map((w) => w.code);
    expect(result.local.replicaId).toBeNull();
    expect(result.verdict).toBe('attention');
    expect(codes).toContain(W_NEXUS_REPLICA_UNREADABLE);
    expect(codes).not.toContain(W_NEXUS_NO_REPLICA);
    expect((await failure(linkProjectToNexus(opts(server.fetch)))).code).toBe(
      'E_NEXUS_REPLICA_HOME',
    );
    expect(server.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('review LOW-1: no -wal and a read-only .cleo directory skips the open (no sidecars)', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const dir = join(projectRoot, '.cleo');
    chmodSync(dir, 0o500);
    try {
      const read = await readNexusLocalReplicaId(projectRoot);
      expect(read.unreadable).toBe(true);
      expect(read.replicaId).toBeNull();
      expect(existsSync(join(dir, 'cleo.db-shm'))).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('review LOW-5: --project naming the local id asks about the linked remote id', async () => {
    await signIn();
    linkProject(REMOTE_PROJECT_ID);
    bindReplica();
    const server = mockServer({ '/v1/status': () => ok(remote) });
    const result = await getNexusCloudStatus({ ...opts(server.fetch), projectId: PROJECT_ID });
    expect(server.calls[0]?.url.searchParams.get('projectId')).toBe(REMOTE_PROJECT_ID);
    expect(server.calls[0]?.url.searchParams.get('replicaId')).toBe(REPLICA);
    expect(result.local.projectId).toBe(REMOTE_PROJECT_ID);
  });

  it('review LOW-3: unknown check ids are dropped, an unknown device state is not active, an unknown verdict is attention', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const server = mockServer({
      '/v1/status': () =>
        ok({
          ...remote,
          device: { ...deviceView, state: 'quarantined' },
          checks: [
            ...remote.checks,
            { id: 'device.future', ok: false, required: true, detail: '' },
          ],
          verdict: 'needs-review',
        }),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.remote?.checks.map((c) => c.id)).not.toContain('device.future');
    expect(result.remote?.device?.state).toBe('unknown');
    expect(result.remote?.verdict).toBe('attention');
    expect(result.verdict).toBe('attention');
  });

  it('review LOW-3 (composed): an unknown device state fails device.active', async () => {
    await signIn();
    const outside = join(base, 'empty');
    mkdirSync(outside);
    // No project: unpin the store (an absolute CLEO_DIR wins over projectRoot); afterEach restores it.
    delete process.env['CLEO_DIR'];
    const server = mockServer({
      '/v1/whoami': () => ok({ ...whoami, device: { ...deviceView, state: 'quarantined' } }),
    });
    const result = await getNexusCloudStatus({ ...opts(server.fetch), projectRoot: outside });
    expect(result.verdict).toBe('not-registered');
  });

  it('adds the global store: attached, its replica and the devices with one', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const server = mockServer({
      '/v1/status': () => ok(remote),
      '/v1/account/home/replicas': () =>
        ok({
          replicas: [
            { replicaId: GLOBAL_REPLICA, deviceId: DEVICE, presenceAt: NOW, attachedAt: NOW },
            { replicaId: OTHER_GLOBAL_REPLICA, deviceId: OTHER_DEVICE, presenceAt: null },
            { replicaId: THIRD_GLOBAL_REPLICA, deviceId: OTHER_DEVICE, presenceAt: null },
          ],
        }),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
    expect(result.global).toEqual({
      supported: true,
      attached: true,
      replicaId: GLOBAL_REPLICA,
      presenceAt: NOW,
      devices: 2,
      stream: null,
      deviceSync: [
        { deviceId: DEVICE, lastSyncAt: null },
        { deviceId: OTHER_DEVICE, lastSyncAt: null },
        { deviceId: OTHER_DEVICE, lastSyncAt: null },
      ],
    });
    expect(result.warnings.map((w) => w.code)).not.toContain('W_NEXUS_GLOBAL_NOT_ATTACHED');
    expect(server.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it("fills the project stream's server head and device syncs, and the home stream head (T13717, T15565)", async () => {
    await signIn();
    linkProject();
    bindReplica();
    const synced = '2026-01-02T03:04:05.000Z';
    const server = mockServer({
      '/v1/status': () => ok(remote),
      [`/v1/projects/${PROJECT_ID}/replicas`]: () =>
        ok({
          replicas: [
            { ...replicaRow(REPLICA), lastSyncAt: synced },
            { ...replicaRow('r-other', OTHER_DEVICE), deviceName: 'desk' },
          ],
          nextCursor: null,
          truncated: false,
        }),
      '/v1/account/home/replicas': () =>
        ok({
          replicas: [
            { replicaId: GLOBAL_REPLICA, deviceId: DEVICE, presenceAt: NOW, lastSyncAt: synced },
          ],
        }),
      '/v1/account/me': () =>
        accountMe({ streamId: 'home:u1', headSeq: 3, headCheckpointId: 'home-3' }),
    });
    const result = await getNexusCloudStatus({ ...opts(server.fetch), now: () => new Date(NOW) });
    const project = result.sync?.streams.find((s) => s.scope === 'project');
    expect(project?.stream).toBe(`project:${PROJECT_ID}`);
    // remote.stream.headSeq (7) is this stream's server head.
    expect(project?.serverHeadSeq).toEqual({ known: true, value: 7 });
    // The holders' last syncs are this stream's devices.
    expect(project?.devices).toEqual({
      known: true,
      value: [
        { deviceId: DEVICE, lastSyncAt: synced },
        { deviceId: OTHER_DEVICE, lastSyncAt: null },
      ],
    });
    // The account's home stream head and the home list's device syncs reach the global store.
    expect(result.global?.stream).toEqual({
      streamId: 'home:u1',
      headSeq: 3,
      headCheckpointId: 'home-3',
    });
    expect(result.global?.deviceSync).toEqual([{ deviceId: DEVICE, lastSyncAt: synced }]);
    expect(result.summary.sync).toMatchObject({
      globalAttached: true,
      globalLastSyncAt: synced,
      globalFlags: null,
    });
  });

  it("warns W_NEXUS_GLOBAL_NOT_ATTACHED when this device's global store is not listed", async () => {
    await signIn();
    linkProject();
    bindReplica();
    const server = mockServer({
      '/v1/status': () => ok(remote),
      '/v1/account/home/replicas': () =>
        ok({ replicas: [{ replicaId: OTHER_GLOBAL_REPLICA, deviceId: OTHER_DEVICE }] }),
    });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.global).toEqual({
      supported: true,
      attached: false,
      replicaId: null,
      presenceAt: null,
      devices: 1,
      stream: null,
      deviceSync: [{ deviceId: OTHER_DEVICE, lastSyncAt: null }],
    });
    const w = result.warnings.find((x) => x.code === 'W_NEXUS_GLOBAL_NOT_ATTACHED');
    expect(w?.message).toContain('cleo login nexus');
    // The global store does not change the project verdict.
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
  });

  it('reports the global store as unsupported when the server answers 404', async () => {
    await signIn();
    linkProject();
    bindReplica();
    const server = mockServer({ '/v1/status': () => ok(remote) });
    const result = await getNexusCloudStatus(opts(server.fetch));
    expect(result.summary.sync).toMatchObject({ globalAttached: null, globalLastSyncAt: null });
    expect(result.global).toEqual({
      supported: false,
      attached: false,
      replicaId: null,
      presenceAt: null,
      devices: 0,
    });
    expect(result.warnings.map((w) => w.code)).not.toContain('W_NEXUS_GLOBAL_NOT_ATTACHED');
    expect(result.connectionVerdict).toBe('ok');
    expect(result.verdict).toBe('attention');
  });
});

describe('verdict rules (E3)', () => {
  const c = (id: string, okay: boolean, required = true) => ({
    id: id as 'device.active',
    ok: okay,
    required,
    detail: '',
  });
  it('applies the first matching rule', () => {
    expect(nexusStatusVerdict([c('device.active', false), c('project.registered', false)])).toBe(
      'not-registered',
    );
    expect(nexusStatusVerdict([c('project.registered', false)])).toBe('not-linked');
    expect(nexusStatusVerdict([c('conflicts.none', false)])).toBe('attention');
    expect(nexusStatusVerdict([c('presence.fresh', false, false)])).toBe('ok');
  });
});

describe('error mapping table (§4.0.4, contracts)', () => {
  const map = (status: number, code: string, details: Record<string, string>) =>
    nexusApiErrorToAccountError(
      new NexusError(code as 'E_UNAUTHENTICATED', 'server says no', status, 'r', details),
    ) as NexusAccountError;

  it('maps credential-revoked by revokedReason', () => {
    const r = (revokedReason: string) =>
      map(401, 'E_UNAUTHENTICATED', { reason: 'credential-revoked', revokedReason }).code;
    expect(r('reenrolled')).toBe('E_NEXUS_NOT_SIGNED_IN');
    expect(r('signed-out')).toBe('E_NEXUS_NOT_SIGNED_IN');
    expect(r('revoked')).toBe('E_NEXUS_DEVICE_REVOKED');
    expect(r('rotated')).toBe('E_NEXUS_CREDENTIAL_COMPROMISED');
    expect(map(401, 'E_UNAUTHENTICATED', { reason: 'credential-revoked' }).code).toBe(
      'E_NEXUS_CREDENTIAL_COMPROMISED',
    );
  });

  it('maps the other reasons', () => {
    expect(map(401, 'E_UNAUTHENTICATED', { reason: 'session-used' }).code).toBe(
      'E_NEXUS_SESSION_EXPIRED',
    );
    expect(map(401, 'E_UNAUTHENTICATED', { reason: 'something-new' }).code).toBe(
      'E_NEXUS_NOT_SIGNED_IN',
    );
    expect(map(409, 'E_CONFLICT', { reason: 'rotation-conflict' }).code).toBe(
      'E_NEXUS_CREDENTIAL_COMPROMISED',
    );
    const undeclared = map(403, 'E_FORBIDDEN', { reason: 'route-undeclared' });
    expect(undeclared.code).toBe('E_NEXUS_REQUEST_FAILED');
    expect(undeclared.message).toContain('server says no');
    const limit = map(403, 'E_FORBIDDEN', { reason: 'device-limit', remedy: 'server remedy' });
    expect(limit.fix).toBe('server remedy');
    expect(map(429, 'E_RATE_LIMITED', {}).message).toContain('retryable');
  });
});
