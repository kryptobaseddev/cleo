/**
 * Sync mode of a chokepoint open (journal spec §1.5 "Opens that skip the sync
 * open pass", T13336): only a canonical, non-dedicated open runs the capture
 * open pass and the replica bind. Backups, snapshots, Gate B copies, exodus
 * handles, bundle staging and credential-transfer handles never install,
 * verify or drop capture triggers, and never rebind.
 *
 * @task T13336
 */

import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CloudSyncResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoCloudSync } from '../../cloud/auto-sync.js';
import { generateEd25519, generateX25519 } from '../../cloud/crypto.js';
import { canonicalGlobalReplicaBinder, canonicalReplicaBinder } from '../../cloud/nexus-attach.js';
import { getNexusCloudStatus, readNexusLocalReplicaId } from '../../cloud/nexus-cloud-status.js';
import {
  applyEnrolment,
  NexusDeviceEnrolment,
  NexusDeviceStore,
} from '../../cloud/nexus-device.js';
import { linkProjectToNexus } from '../../cloud/nexus-link.js';
import { runSyncRepair } from '../../doctor/sync-repair.js';
import { _resetDeviceIdCacheForTests } from '../../llm/stable-device-id.js';
import { createBackup } from '../../system/backup.js';
import {
  _resetDualScopeDbCache,
  getDualScopeNativeDb,
  openDualScopeDb,
  openDualScopeDbAtPath,
  resolveStoreSyncMode,
} from '../dual-scope-db.js';
import { repairStoresFromDoctor } from '../repair-store.js';
import { captureBracketHooks, dropCaptureTriggers, setCaptureEnabled } from '../sync/capture.js';
import { loadClock } from '../sync/clock-store.js';
import { setSyncFlag } from '../sync/flags.js';
import { pendingRebind } from '../sync/rebind.js';
import {
  activeReplica,
  ensureGlobalReplica,
  ensureProjectReplica,
  listReplicas,
  RETIRE_DUE_KEY,
  rebindAfterVaultRestore,
  rebindReplica,
  reconcileDue,
  retireDue,
} from '../sync/replica.js';
import { readDeviceRegistry } from '../sync/replica-registry.js';
import { upsertRowMeta } from '../sync/row-meta.js';
import { putSyncMeta } from '../sync/schema.js';
import { classifyStoreTriggers } from '../sync/trigger-classes.js';
import { storeOutsideTestIsolation, TEST_SANDBOX_MARKER } from '../worktree-build-guard.js';

const SYNC_SCHEMA = resolve(import.meta.dirname, '../../../migrations/sync-journal');
const REPO = resolve(import.meta.dirname, '../../../../..');

/** The fork's own allowed roots (vitest.setup.ts), restored after a test isolates further. */
const SANDBOX_ROOTS = process.env.CLEO_TEST_ALLOWED_DB_ROOTS ?? '';

/** What a sync run of the linked project reports. */
const SYNCED: CloudSyncResult = {
  apiUrl: 'https://api.nexus.test',
  warnings: [],
  streams: [
    {
      scope: 'project',
      streamId: 'project:demo',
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
      after: 0,
      head: 0,
    },
  ],
};

let dir: string;
let home: string;
let dbPath: string;

async function open(path: string, options?: Parameters<typeof openDualScopeDbAtPath>[3]) {
  return getDualScopeNativeDb(await openDualScopeDbAtPath('project', path, undefined, options));
}

function captureTriggerCount(db: DatabaseSync): number {
  return classifyStoreTriggers(db, 'project').classified.filter((t) => t.class === 'capture')
    .length;
}

/** A canonical store with capture on, bound to a replica by a live open. */
async function boundCaptureStore(): Promise<{ db: DatabaseSync; replicaId: string }> {
  const first = await open(dbPath);
  setCaptureEnabled(first, 'project', true, { schemaRoot: SYNC_SCHEMA });
  _resetDualScopeDbCache();
  const db = await open(dbPath);
  const replicaId = activeReplica(db, 'project')?.replicaId;
  if (!replicaId) throw new Error('a live open with capture on must bind the store');
  return { db, replicaId };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-sync-mode-'));
  home = join(dir, 'cleo');
  mkdirSync(join(dir, 'project', '.cleo'), { recursive: true });
  mkdirSync(home, { recursive: true });
  vi.stubEnv('CLEO_HOME', home);
  // The live bind writes the device replica registry under the state dir:
  // CLEO_HOME on macOS and Windows, XDG_STATE_HOME on Linux.
  vi.stubEnv('XDG_STATE_HOME', join(dir, 'state'));
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  _resetDeviceIdCacheForTests();
  dbPath = join(dir, 'project', '.cleo', 'cleo.db');
});

const PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');

function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

async function enrolDeviceInHome(
  targetHome: string,
  apiUrl: string,
  deviceId: string,
): Promise<void> {
  mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  const enc = generateX25519();
  const sig = generateEd25519();
  const store = new NexusDeviceStore(join(targetHome, 'nexus-device.json'), {
    cleoHome: targetHome,
    lockWaitMs: 10_000,
  });
  await store.update((tx) => {
    tx.set(
      apiUrl,
      '0198a1b2-0000-7000-8000-0000000000a1',
      applyEnrolment(
        tx.get(apiUrl, '0198a1b2-0000-7000-8000-0000000000a1'),
        new NexusDeviceEnrolment({
          deviceId,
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
            token: `cnx_d1_${randomBytes(32).toString('base64url')}`,
            profile: 'device',
            scopes: ['account:read', 'devices:read', 'projects:read'],
            createdAt: '2026-04-17T00:00:00.000Z',
          },
        }),
      ),
    );
  });
}

afterEach(() => {
  if (PLATFORM) Object.defineProperty(process, 'platform', PLATFORM);
  _resetDualScopeDbCache();
  _resetDeviceIdCacheForTests();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('resolveStoreSyncMode', () => {
  it('is live only for a canonical, non-dedicated store path', () => {
    expect(resolveStoreSyncMode('project', dbPath)).toBe('live');
    expect(resolveStoreSyncMode('global', join(home, 'cleo.db'))).toBe('live');
    expect(resolveStoreSyncMode('project', '/p/.cleo/backups/sqlite/cleo-1.db')).toBe('off');
    expect(resolveStoreSyncMode('project', '/tmp/stage/cleo.db')).toBe('off');
    expect(resolveStoreSyncMode('global', join(dir, 'elsewhere', 'cleo.db'))).toBe('off');
    expect(resolveStoreSyncMode('project', '/p/.cleo/cleo.db', { dedicated: true })).toBe('off');
    expect(resolveStoreSyncMode('project', '/p/.cleo/cleo.db', { syncMode: 'off' })).toBe('off');
    expect(resolveStoreSyncMode('project', '/tmp/x.db', { syncMode: 'live' })).toBe('live');
  });
});

describe('a canonical open runs the sync open pass in live mode', () => {
  it('binds the store once a sync flag is on, and keeps the same replica on reopen', async () => {
    const { replicaId } = await boundCaptureStore();
    _resetDualScopeDbCache();
    expect(activeReplica(await open(dbPath), 'project')?.replicaId).toBe(replicaId);
  });

  it('keeps the same file and its pending writes across worktree opens from another CLEO home (T15236)', async () => {
    const { db, replicaId } = await boundCaptureStore();
    setSyncFlag(db, 'sync.push', true);
    db.exec(
      "INSERT INTO tasks_tasks (id, title, type, status) VALUES ('T1', 'pending', 'task', 'pending')",
    );
    const project = join(dir, 'project');
    const worker = join(dir, 'worker');
    mkdirSync(join(worker, '.cleo'), { recursive: true });
    writeFileSync(
      join(worker, '.git'),
      `gitdir: ${join(project, '.git', 'worktrees', 'worker')}\n`,
    );
    writeFileSync(join(project, '.cleo', 'project-info.json'), '{"projectId":"abc123def456"}');
    // The main checkout holds the link; the worktree has to find it there.
    const api = 'https://api.nexus.test';
    vi.stubEnv('CLEO_NEXUS_API_URL', api);
    writeFileSync(
      join(project, '.cleo', 'nexus-link.json'),
      JSON.stringify({
        version: 1,
        links: {
          [api]: {
            apiUrl: api,
            localProjectId: 'abc123def456',
            remoteProjectId: 'demo',
            organizationId: 'org',
            label: 'demo',
            streamId: 'project:demo',
            linkedAt: '2026-04-17T00:00:00.000Z',
          },
        },
      }),
    );
    _resetDualScopeDbCache();
    _resetDeviceIdCacheForTests();
    vi.stubEnv('CLEO_HOME', join(dir, 'worker-home'));
    vi.stubEnv('CLEO_AUTO_SYNC_INTERVAL_MIN', '');

    expect((await readNexusLocalReplicaId(worker)).replicaId).toBe(replicaId);
    const outcome = await autoCloudSync(worker, 'command', {
      env: {},
      admit: async () => ({ release: async () => {} }),
      sync: async (root) => {
        await openDualScopeDb('project', root);
        return SYNCED;
      },
    });
    expect(outcome).toBe('synced');
    expect((await readNexusLocalReplicaId(project)).replicaId).toBe(replicaId);
    expect((await createBackup(project)).backupId).toBeTruthy();
    expect(readDeviceRegistry()?.get(replicaId)).toBeUndefined();

    _resetDualScopeDbCache();
    _resetDeviceIdCacheForTests();
    vi.stubEnv('CLEO_HOME', home);
    const after = await open(dbPath);
    expect(listReplicas(after)).toEqual([expect.objectContaining({ replicaId, retiredAt: null })]);
    expect(reconcileDue(after)).toBeNull();
    expect(
      after.prepare("SELECT state FROM _sync_capture WHERE tbl = 'tasks_tasks'").all(),
    ).toEqual([{ state: 'live' }]);
  });

  it('reports the binding even when signed out and refuses a foreign link before contacting Nexus', async () => {
    const ownerHome = join(dir, 'owner home');
    vi.stubEnv('CLEO_HOME', ownerHome);
    const { db, replicaId } = await boundCaptureStore();
    const projectRoot = join(dir, 'project');
    const owner = readDeviceRegistry()?.deviceId;
    writeFileSync(join(projectRoot, '.cleo', 'project-id'), 'abc123def456\n');
    vi.stubEnv('CLEO_NEXUS_DEVICE', '1');
    const fetch = vi.fn<typeof globalThis.fetch>();
    const opts = { projectRoot, fetch };
    expect((await getNexusCloudStatus(opts)).local.replicaBinding).toMatchObject({
      boundDeviceId: owner,
      boundHome: realpathSync(ownerHome),
      currentDeviceId: owner,
      matches: true,
    });
    const other = join(dir, 'empty home');
    vi.stubEnv('CLEO_HOME', other);
    const status = await getNexusCloudStatus(opts);
    expect(status.local.replicaId).toBe(replicaId);
    expect(status.local.replicaBinding).toEqual({
      boundDeviceId: owner,
      boundHome: realpathSync(ownerHome),
      currentHome: other,
      currentDeviceId: null,
      matches: false,
    });
    await expect(linkProjectToNexus(opts)).rejects.toMatchObject({
      code: 'E_NEXUS_REPLICA_HOME',
      fix: expect.stringContaining(`CLEO_HOME='${realpathSync(ownerHome)}' cleo project link`),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(readDeviceRegistry()).toBeNull();
    expect(listReplicas(db)).toHaveLength(1);
    expect(reconcileDue(db)).toBeNull();
  });

  it('requires independent project-to-home evidence on Linux shared XDG state without pre-seeding a global entry', async () => {
    stubPlatform('linux');
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    vi.stubEnv('XDG_STATE_HOME', join(dir, 'state'));
    const owner = join(dir, '.cleo');
    vi.stubEnv('CLEO_HOME', owner);
    const { db, replicaId } = await boundCaptureStore();
    db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(`sync.binding_home:${replicaId}`);
    const registry = readDeviceRegistry();
    if (!registry) throw new Error('expected a device registry');
    const projectRoot = join(dir, 'project');
    const apiUrl = 'https://staging.example.test';
    writeFileSync(join(projectRoot, '.cleo', 'project-id'), 'abc123def456\n');
    const opts = {
      projectRoot,
      apiUrl,
      fetch: vi.fn<typeof globalThis.fetch>(),
    };
    const binding = async () => (await readNexusLocalReplicaId(projectRoot)).replicaBinding;
    const devicePath = join(owner, 'device-id');
    const original = readFileSync(devicePath);

    // Home B copies device-id and logs in (registering B as the SOLE global in shared XDG state).
    // Home A was never pre-seeded globally.
    _resetDualScopeDbCache();
    vi.stubEnv('CLEO_HOME', home);
    copyFileSync(devicePath, join(home, 'device-id'));
    await enrolDeviceInHome(home, apiUrl, '0198a1b2-0000-7000-8000-0000000000b2');
    const homeGlobal = await canonicalGlobalReplicaBinder().ensure();
    expect(registry.get(homeGlobal.replicaId)).toMatchObject({
      scope: 'global',
      dbRealpath: join(realpathSync(home), 'cleo.db'),
    });
    expect(
      Object.values(registry.read().replicas).filter((e) => e.scope === 'global' && !e.retiredAt),
    ).toHaveLength(1);

    // Without independent project-to-home evidence, status must not attribute B and link must refuse
    // without stamping sync.binding_home.
    expect(await binding()).toMatchObject({
      boundDeviceId: registry.deviceId,
      boundHome: null,
      currentDeviceId: registry.deviceId,
      matches: false,
    });
    await expect(linkProjectToNexus(opts)).rejects.toMatchObject({
      code: 'E_NEXUS_REPLICA_HOME',
      fix: expect.stringContaining(`cleo project link --api-url ${apiUrl}`),
    });
    const afterRefusal = await open(dbPath);
    expect(
      afterRefusal
        .prepare('SELECT value FROM _sync_meta WHERE key = ?')
        .get(`sync.binding_home:${replicaId}`),
    ).toBeUndefined();
    expect(listReplicas(afterRefusal)).toHaveLength(1);

    // Independent project-to-home evidence: project link names owner's sealed Nexus device.
    const ownerNexusDevice = '0198a1b2-0000-7000-8000-0000000000a9';
    await enrolDeviceInHome(owner, apiUrl, ownerNexusDevice);
    writeFileSync(
      join(projectRoot, '.cleo', 'nexus-link.json'),
      JSON.stringify({
        version: 1,
        links: {
          [apiUrl]: {
            apiUrl,
            localProjectId: 'abc123def456',
            remoteProjectId: 'abc123def456',
            organizationId: 'org-1',
            label: 'project',
            streamId: 'project:abc123def456',
            linkedAt: '2026-04-17T00:00:00.000Z',
            replicaId,
            nexusDeviceId: ownerNexusDevice,
            attachedAt: '2026-04-17T00:00:00.000Z',
          },
        },
      }),
    );

    // From Home B (still sole global in shared XDG state), status names owner A and link refuses.
    await open(dbPath);
    expect(await binding()).toMatchObject({
      boundHome: realpathSync(owner),
      currentDeviceId: registry.deviceId,
      matches: false,
    });
    await expect(linkProjectToNexus(opts)).rejects.toMatchObject({
      code: 'E_NEXUS_REPLICA_HOME',
      fix: expect.stringContaining(
        `CLEO_HOME=${realpathSync(owner)} cleo project link --api-url ${apiUrl}`,
      ),
    });

    // Copying owner's nexus-device.json into Home B without owner's machine-key cannot unseal.
    copyFileSync(join(owner, 'nexus-device.json'), join(home, 'nexus-device.json'));
    expect(await binding()).toMatchObject({
      boundHome: realpathSync(owner),
      matches: false,
    });

    // Lost device-id in owner home still names the recovery path.
    vi.stubEnv('CLEO_HOME', owner);
    rmSync(devicePath);
    expect(await binding()).toMatchObject({
      boundHome: realpathSync(owner),
      currentDeviceId: null,
      matches: false,
    });
    await expect(linkProjectToNexus(opts)).rejects.toMatchObject({
      code: 'E_NEXUS_REPLICA_HOME',
      fix: expect.stringContaining(join(realpathSync(owner), 'device-id')),
    });
    expect(opts.fetch).not.toHaveBeenCalled();
    expect(readDeviceRegistry()).toBeNull();

    // Restoring device-id proves ownership, while a wrong nonce in the registry still fails closed.
    writeFileSync(devicePath, original);
    expect(await binding()).toMatchObject({ boundHome: realpathSync(owner), matches: true });
    const entry = registry.get(replicaId);
    if (!entry) throw new Error('expected the original registration');
    registry.upsert(replicaId, { ...entry, nonce: 'wrong' });
    expect(await binding()).toMatchObject({ boundHome: null, matches: false });
    await expect(linkProjectToNexus(opts)).rejects.toMatchObject({
      code: 'E_NEXUS_REPLICA_HOME',
      fix: expect.stringContaining('sync registry'),
    });
    registry.upsert(replicaId, entry);
    expect(await canonicalReplicaBinder(projectRoot).ensure()).toEqual({ replicaId });
    rmSync(registry.path);
    vi.stubEnv('CLEO_HOME', home);
    expect(await binding()).toMatchObject({ boundHome: realpathSync(owner), matches: false });
  });

  it('attributes a legacy per-home registry on macOS without a global entry and rejects copied device-id', async () => {
    stubPlatform('darwin');
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    const owner = join(dir, '.cleo');
    vi.stubEnv('CLEO_HOME', owner);
    const { db, replicaId } = await boundCaptureStore();
    db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(`sync.binding_home:${replicaId}`);
    const ownerRegistry = readDeviceRegistry();
    if (!ownerRegistry) throw new Error('expected owner device registry');
    const projectRoot = join(dir, 'project');
    const apiUrl = 'https://staging.example.test';
    writeFileSync(join(projectRoot, '.cleo', 'project-id'), 'abc123def456\n');
    const opts = {
      projectRoot,
      apiUrl,
      fetch: vi.fn<typeof globalThis.fetch>(),
    };
    const binding = async () => (await readNexusLocalReplicaId(projectRoot)).replicaBinding;
    const devicePath = join(owner, 'device-id');
    const original = readFileSync(devicePath);

    expect(await binding()).toMatchObject({ boundHome: realpathSync(owner), matches: true });

    // Home B copies device-id and registers its own global store in its per-home state dir.
    _resetDualScopeDbCache();
    vi.stubEnv('CLEO_HOME', home);
    copyFileSync(devicePath, join(home, 'device-id'));
    await canonicalGlobalReplicaBinder().ensure();
    await open(dbPath);
    expect(await binding()).toMatchObject({
      boundHome: realpathSync(owner),
      currentDeviceId: ownerRegistry.deviceId,
      matches: false,
    });
    await expect(linkProjectToNexus(opts)).rejects.toMatchObject({
      code: 'E_NEXUS_REPLICA_HOME',
      fix: expect.stringContaining(`cleo project link --api-url ${apiUrl}`),
    });

    // Lost device-id in owner home names recovery.
    vi.stubEnv('CLEO_HOME', owner);
    rmSync(devicePath);
    expect(await binding()).toMatchObject({
      boundHome: realpathSync(owner),
      currentDeviceId: null,
      matches: false,
    });
    await expect(linkProjectToNexus(opts)).rejects.toMatchObject({
      code: 'E_NEXUS_REPLICA_HOME',
      fix: expect.stringContaining(join(realpathSync(owner), 'device-id')),
    });
    writeFileSync(devicePath, original);
    expect(await binding()).toMatchObject({ boundHome: realpathSync(owner), matches: true });
    expect(opts.fetch).not.toHaveBeenCalled();
  });

  it('heals the clock and resumes a pending retirement without registering the foreign replica', async () => {
    const { db, replicaId } = await boundCaptureStore();
    upsertRowMeta(db, {
      tbl: 'tasks_tasks',
      uid: 'T1',
      hlc: `9000000000000-000013-${replicaId}`,
      fhlc: null,
      origin: replicaId,
      actor: null,
      version: 1,
      deleted: false,
    });
    const at = new Date().toISOString();
    const due = {
      from: '0192ffff-7f00-7000-8000-00000000000f',
      to: replicaId,
      scope: 'project',
      reasons: ['rollback'],
      hwm: { 'project:abc123def456': 7 },
      at,
    };
    putSyncMeta(db, RETIRE_DUE_KEY, JSON.stringify(due), at);
    _resetDualScopeDbCache();
    _resetDeviceIdCacheForTests();
    vi.stubEnv('CLEO_HOME', join(dir, 'worker-home'));
    const reopened = await open(dbPath);
    expect(loadClock(reopened, replicaId)).toMatchObject({ phys: 9000000000000, ctr: 14 });
    expect(retireDue(reopened)).toBeNull();
    expect(pendingRebind(reopened)).toMatchObject({
      from: due.from,
      to: replicaId,
      lastReplicaSeq: 7,
    });
    expect(readDeviceRegistry()?.get(replicaId)).toBeUndefined();
    expect(listReplicas(reopened)).toHaveLength(1);
  });

  it.each([
    false,
    true,
  ])('rebinds a copy at another canonical path (foreign home: %s)', async (foreign) => {
    const { db, replicaId } = await boundCaptureStore();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const copy = join(dir, 'other', '.cleo', 'cleo.db');
    mkdirSync(join(dir, 'other', '.cleo'), { recursive: true });
    copyFileSync(dbPath, copy);
    if (foreign) {
      _resetDeviceIdCacheForTests();
      vi.stubEnv('CLEO_HOME', join(dir, 'other-home'));
    }
    const row = activeReplica(await open(copy), 'project');
    expect(row?.replicaId).toBeDefined();
    expect(row?.replicaId).not.toBe(replicaId);
    expect(row?.boundWhy).toBe(
      foreign ? 'rebind:file-identity,foreign-device' : 'rebind:file-identity',
    );
    expect(activeReplica(db, 'project')?.replicaId).toBe(replicaId);
  });

  it('re-installs capture triggers a canonical reopen finds missing', async () => {
    const { db } = await boundCaptureStore();
    dropCaptureTriggers(db);
    _resetDualScopeDbCache();
    expect(captureTriggerCount(await open(dbPath))).toBeGreaterThan(0);
  });
});

describe('a sync-off open never touches capture triggers or the replica', () => {
  it('a copy at a non-canonical path (backup, snapshot, scratch) is never rebound', async () => {
    const { db, replicaId } = await boundCaptureStore();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const scratch = join(dir, 'scratch', 'cleo.db');
    mkdirSync(join(dir, 'scratch'), { recursive: true });
    copyFileSync(dbPath, scratch);
    expect(activeReplica(await open(scratch), 'project')?.replicaId).toBe(replicaId);
  });

  it('a dedicated open (exodus, reconcile scratch) neither installs nor drops triggers', async () => {
    const { db } = await boundCaptureStore();
    dropCaptureTriggers(db);
    const dedicated = await openDualScopeDbAtPath('project', dbPath, undefined, {
      dedicated: true,
    });
    try {
      expect(captureTriggerCount(getDualScopeNativeDb(dedicated))).toBe(0);
    } finally {
      dedicated.close();
    }
  });

  it('an explicit off open of a canonical path never rebinds nor re-installs', async () => {
    const { db, replicaId } = await boundCaptureStore();
    dropCaptureTriggers(db);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const copy = join(dir, 'gate-b', '.cleo', 'cleo.db');
    mkdirSync(join(dir, 'gate-b', '.cleo'), { recursive: true });
    copyFileSync(dbPath, copy);
    const off = await open(copy, { syncMode: 'off' });
    expect(activeReplica(off, 'project')?.replicaId).toBe(replicaId);
    expect(captureTriggerCount(off)).toBe(0);
  });
});

/**
 * T15087: a vitest fork's CLEO home holds its own device id. A test that
 * spawned `cleo` against the live main-checkout store (saga-T9787) rebound it
 * as a foreign device, and the next real open rebound it back.
 */
describe('a test process never binds a store outside its isolated roots', () => {
  /**
   * Isolate this process to a nested sandbox, as a fork whose roots exclude
   * `dbPath`: its own marked CLEO home (another device id) and allowed roots.
   */
  function isolateTo(): string {
    const other = join(dir, 'other-fork');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, TEST_SANDBOX_MARKER), 'nested fork sandbox (T15087)\n');
    vi.stubEnv('CLEO_HOME', other);
    vi.stubEnv('CLEO_TEST_ALLOWED_DB_ROOTS', other);
    vi.stubEnv('XDG_STATE_HOME', join(dir, 'other-state'));
    _resetDeviceIdCacheForTests();
    _resetDualScopeDbCache();
    return other;
  }

  /** Back to the fixture's own home and roots. */
  function restoreHome(): void {
    vi.stubEnv('CLEO_HOME', home);
    vi.stubEnv('CLEO_TEST_ALLOWED_DB_ROOTS', SANDBOX_ROOTS);
    vi.stubEnv('XDG_STATE_HOME', join(dir, 'state'));
    _resetDeviceIdCacheForTests();
    _resetDualScopeDbCache();
  }

  it('resolves off for a canonical store outside the roots, live inside them', () => {
    const other = isolateTo();
    expect(resolveStoreSyncMode('project', dbPath)).toBe('off');
    expect(resolveStoreSyncMode('global', join(other, 'cleo.db'))).toBe('live');
    expect(resolveStoreSyncMode('project', join(other, 'p', '.cleo', 'cleo.db'))).toBe('live');
    expect(resolveStoreSyncMode('project', dbPath, { syncMode: 'live' })).toBe('live');
  });

  it('a store in a nested sub-sandbox of the home sandbox stays live', () => {
    const nested = join(dir, 'nested');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, TEST_SANDBOX_MARKER), 'nested sub-sandbox (T15087)\n');
    expect(resolveStoreSyncMode('project', join(nested, 'p', '.cleo', 'cleo.db'))).toBe('live');
  });

  it('decides from the runner, the scoped roots or a marked home, and never restricts production', () => {
    const marked = join(dir, 'marked');
    mkdirSync(marked, { recursive: true });
    writeFileSync(join(marked, TEST_SANDBOX_MARKER), 'marked home (T15087)\n');
    const none = '/nonexistent-cleo-home-t15087';
    expect(storeOutsideTestIsolation('/p/.cleo/cleo.db', { env: {}, cleoHome: none })).toBe(false);
    expect(
      storeOutsideTestIsolation('/p/.cleo/cleo.db', { env: { VITEST: 'true' }, cleoHome: none }),
    ).toBe(true);
    expect(
      storeOutsideTestIsolation('/p/.cleo/cleo.db', {
        env: { CLEO_TEST_ALLOWED_DB_ROOTS: marked },
        cleoHome: none,
      }),
    ).toBe(true);
    expect(storeOutsideTestIsolation('/p/.cleo/cleo.db', { env: {}, cleoHome: marked })).toBe(true);
    expect(
      storeOutsideTestIsolation(join(marked, 'p', '.cleo', 'cleo.db'), {
        env: {},
        cleoHome: marked,
      }),
    ).toBe(false);
  });

  it('keeps the store bound to its replica across an isolated open and the next real open', async () => {
    const { replicaId } = await boundCaptureStore();
    const rows = listReplicas(await open(dbPath)).length;
    isolateTo();
    expect(activeReplica(await open(dbPath), 'project')?.replicaId).toBe(replicaId);
    restoreHome();
    const db = await open(dbPath);
    expect(activeReplica(db, 'project')?.replicaId).toBe(replicaId);
    expect(listReplicas(db)).toHaveLength(rows);
  });

  it('refuses every explicit bind and rebind there: project link, re-enrol, vault restore, pull', async () => {
    const { replicaId } = await boundCaptureStore();
    isolateTo();
    const db = await open(dbPath);
    expect(() => ensureProjectReplica(db, { dbPath, mode: 'live' })).toThrow(/T15087/);
    expect(() => ensureGlobalReplica(db, { dbPath, mode: 'live' })).toThrow(/T15087/);
    // rebindReplica runs rebindReplicaWith, the rebind the pull at head makes (rebind.ts).
    expect(() =>
      rebindReplica(db, { dbPath, scope: 'project', mode: 'live' }, 'device-reenrolled'),
    ).toThrow(/T15087/);
    await expect(rebindAfterVaultRestore(dbPath, 'project', null)).rejects.toThrow(/T15087/);
    restoreHome();
    const after = await open(dbPath);
    expect(activeReplica(after, 'project')?.replicaId).toBe(replicaId);
    expect(listReplicas(after).filter((r) => r.retiredAt !== null)).toEqual([]);
  });
});

describe('backup add, doctor repairs and an upgrade keep the store on its replica (T15087)', () => {
  it('cleo backup add, doctor sync-journal --repair, doctor repair-store and a pending migration never rebind it', async () => {
    const { db, replicaId } = await boundCaptureStore();
    const projectRoot = join(dir, 'project');
    // `cleo backup add` dispatches to createBackup (admin backup.mutate).
    const backup = await createBackup(projectRoot);
    expect(backup.backupId).toBeTruthy();
    // `cleo doctor sync-journal --repair`.
    await runSyncRepair(projectRoot, { repair: true });
    // `cleo doctor repair-store`.
    const receipts = await repairStoresFromDoctor({ projectRoot, cwd: projectRoot });
    expect(receipts.every((r) => r.integrityOK)).toBe(true);
    // An upgrade: one released migration is pending again, and the next open runs it.
    const removed = db
      .prepare("DELETE FROM __drizzle_migrations WHERE name LIKE '%t14268-retire-active'")
      .run();
    expect(removed.changes).toBe(1);
    _resetDualScopeDbCache();
    const upgraded = await open(dbPath);
    expect(
      upgraded
        .prepare(
          "SELECT count(*) AS n FROM __drizzle_migrations WHERE name LIKE '%t14268-retire-active'",
        )
        .get(),
    ).toEqual({ n: 1 });
    expect(activeReplica(upgraded, 'project')?.replicaId).toBe(replicaId);
    expect(listReplicas(upgraded).filter((r) => r.retiredAt !== null)).toEqual([]);
  });
});

describe('capture brackets restore only what they dropped', () => {
  it('a migration bracket on a store with capture on but no triggers installs none', async () => {
    const { db } = await boundCaptureStore();
    dropCaptureTriggers(db);
    const hooks = captureBracketHooks(db, 'project');
    hooks.suspendCapture?.(db);
    hooks.reinstallCapture?.(db);
    expect(captureTriggerCount(db)).toBe(0);
  });

  it('a migration bracket regenerates the triggers it dropped', async () => {
    const { db } = await boundCaptureStore();
    const before = captureTriggerCount(db);
    expect(before).toBeGreaterThan(0);
    const hooks = captureBracketHooks(db, 'project');
    hooks.suspendCapture?.(db);
    expect(captureTriggerCount(db)).toBe(0);
    hooks.reinstallCapture?.(db);
    expect(captureTriggerCount(db)).toBe(before);
  });
});

/**
 * Every non-canonical open path named by §1.5 is pinned to sync mode off:
 * chokepoint opens pass `syncMode: 'off'`, and the raw-handle paths never
 * open through the chokepoint (so no open pass can run on them).
 */
describe('non-canonical open paths are pinned to sync mode off', () => {
  const read = (rel: string) => readFileSync(join(REPO, rel), 'utf8');
  const CHOKEPOINT_OPEN = /openDualScopeDb(?:AtPath)?\(/g;
  /** Whether the match at `at` sits on a comment line (TSDoc or `//`). */
  const isComment = (src: string, at: number): boolean => {
    const line = src.slice(src.lastIndexOf('\n', at) + 1, at).trimStart();
    return line.startsWith('*') || line.startsWith('//') || line.startsWith('/*');
  };

  it.each([
    'packages/core/src/store/exodus/bare-family.ts',
    'packages/core/src/store/exodus/migrate.ts',
    'packages/core/src/store/exodus/on-open.ts',
    'packages/core/src/store/exodus/reconcile.ts',
    'scripts/row-identity-real-store-gate-b.mjs',
  ])('%s passes syncMode off on every chokepoint open', (rel) => {
    const src = read(rel);
    const opens = [...src.matchAll(CHOKEPOINT_OPEN)]
      .map((m) => m.index ?? 0)
      .filter((at) => !isComment(src, at));
    expect(opens.length).toBeGreaterThan(0);
    for (const at of opens) {
      const call = src.slice(at, src.indexOf(');', at));
      expect(call, `${rel}@${at}`).toContain("syncMode: 'off'");
    }
  });

  it.each([
    'packages/core/src/store/backup-pack.ts',
    'packages/core/src/store/credential-transfer.ts',
    'packages/core/src/store/vault-manifest.ts',
    'packages/core/src/snapshot/index.ts',
    'scripts/fingerprint-store.mjs',
  ])('%s never opens a store through the chokepoint', (rel) => {
    const src = read(rel);
    const opens = [...src.matchAll(CHOKEPOINT_OPEN)].filter((m) => !isComment(src, m.index ?? 0));
    expect(opens).toEqual([]);
  });
});
