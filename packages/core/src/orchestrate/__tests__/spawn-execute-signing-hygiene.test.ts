/**
 * Real `orchestrateSpawn` and `orchestrateSpawnExecute` signing token hygiene
 * tests (T15383 — adversarial review Finding 1).
 *
 * Uses the real task store, real `orchestrateSpawn` / `orchestrateSpawnExecute`,
 * and a real `startSigningBrokerServer` over Unix domain socket; only the
 * external adapter spawn / worktree checkout / composer are stubbed.
 *
 * @task T15383
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CLEOSpawnAdapter, CLEOSpawnContext, SpawnResult } from '@cleocode/contracts';
import {
  SIGNING_ADMIN_TOKEN_ENV,
  SIGNING_BOOTSTRAP_TOKEN_ENV,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_TOKEN_ENV,
} from '@cleocode/contracts/signing-identity.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetResolvedBrokerClients,
  SigningBrokerClient,
  type SigningBrokerServerHandle,
  startSigningBrokerServer,
} from '../../identity/signing-broker.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';

const { adapterSpawn, fakeAdapter, spawnWorktree, completeWorktreeForTask } = vi.hoisted(() => {
  const spawn = vi.fn(
    async (ctx: CLEOSpawnContext): Promise<SpawnResult> => ({
      instanceId: 'inst-hygiene-1',
      taskId: ctx.taskId,
      providerId: 'fake-provider',
      status: 'completed',
      exitCode: 0,
      startTime: new Date().toISOString(),
    }),
  );
  const adapter: CLEOSpawnAdapter = {
    id: 'fake-adapter',
    providerId: 'fake-provider',
    canSpawn: async () => true,
    spawn: (ctx) => spawn(ctx),
    listRunning: async () => [],
    terminate: async () => undefined,
  };
  return {
    adapterSpawn: spawn,
    fakeAdapter: adapter,
    spawnWorktree: vi.fn(),
    completeWorktreeForTask: vi.fn(() => ({
      taskId: 'T001',
      outcome: 'merged',
      integration: null,
      reason: 'merged',
    })),
  };
});

vi.mock('../../spawn/adapter-registry.js', () => ({
  initializeDefaultAdapters: async () => undefined,
  spawnRegistry: {
    get: () => fakeAdapter,
    listSpawnCapable: async () => [fakeAdapter],
  },
}));

vi.mock('@cleocode/caamp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cleocode/caamp')>()),
  providerSupportsById: () => true,
  getSpawnCapableProviders: () => [{ id: 'fake-provider' }],
}));

vi.mock('../plan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../plan.js')>()),
  openAgentRegistryDbForComposer: async () => ({ close: () => undefined }),
}));

vi.mock('../../orchestration/spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestration/spawn.js')>()),
  composeSpawnPayload: async (_db: object, task: { id: string }) => ({
    taskId: task.id,
    prompt: 'implement T001',
    agentId: 'agent-worker-t001',
    role: 'worker',
    harnessHint: 'generic',
    atomicity: { allowed: true },
    meta: { protocol: 'implementation' },
  }),
}));

vi.mock('../../sentient/worktree-dispatch.js', () => ({ spawnWorktree }));

vi.mock('../worktree-complete.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worktree-complete.js')>()),
  completeWorktreeForTask,
}));

describe('orchestrateSpawn & orchestrateSpawnExecute signing token hygiene (T15383)', () => {
  let env: TestDbEnv;
  let sockDir: string;
  let broker: SigningBrokerServerHandle | null = null;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    vi.stubEnv('CLEO_NO_AUTO_WORKTREE_COMPLETE', '1');
    resetResolvedBrokerClients();
    env = await createTestDb();
    sockDir = mkdtempSync(join(tmpdir(), 'cleo-spawn-hygiene-'));
    await seedTasks(env.accessor, [
      {
        id: 'T001',
        title: 'Spawn signing test',
        description: 'Verify signing token hygiene across spawn paths',
        acceptance: ['Zero leaked tokens'],
        status: 'pending',
        priority: 'medium',
      },
    ]);
    spawnWorktree.mockReset();
    spawnWorktree.mockImplementation(async () => ({
      path: join(env.tempDir, 'wt', 'T001'),
      branch: 'task/T001',
      projectHash: 'abc123',
      reused: false,
      envVars: {
        CLEO_WORKTREE_ROOT: join(env.tempDir, 'wt', 'T001'),
        CLEO_WORKTREE_BRANCH: 'task/T001',
        [SIGNING_TOKEN_ENV]: 'must-be-scrubbed-from-worktreeEnv',
        [SIGNING_ADMIN_TOKEN_ENV]: 'must-be-scrubbed-admin',
        [SIGNING_BOOTSTRAP_TOKEN_ENV]: 'must-be-scrubbed-bootstrap',
      },
      preamble: '',
      hookResults: [],
      appliedPatterns: [],
    }));
    adapterSpawn.mockClear();
    completeWorktreeForTask.mockClear();
  });

  afterEach(async () => {
    resetResolvedBrokerClients();
    if (broker) {
      await broker.close();
      broker = null;
    }
    rmSync(sockDir, { recursive: true, force: true });
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  it('non-admin spawn scrubs parent CLEO_SIGNING_TOKEN, ADMIN_TOKEN, and BOOTSTRAP_TOKEN from child env', async () => {
    vi.stubEnv(SIGNING_TOKEN_ENV, 'parent-lead-live-session-token');
    vi.stubEnv(SIGNING_ADMIN_TOKEN_ENV, 'parent-admin-secret');
    vi.stubEnv(SIGNING_BOOTSTRAP_TOKEN_ENV, 'parent-bootstrap-secret');
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, '');

    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const res = await orchestrateSpawnExecute('T001', 'fake-adapter', undefined, env.tempDir, 0, {
      skipSessionCheck: true,
    });
    expect(res.success).toBe(true);
    expect(adapterSpawn).toHaveBeenCalledTimes(1);

    const spawnCtx = adapterSpawn.mock.calls[0]![0] as CLEOSpawnContext;
    const childEnv = spawnCtx.options?.env ?? {};
    // All three sensitive keys are explicitly cleared (empty string / absent), never holding parent secrets.
    expect(childEnv[SIGNING_TOKEN_ENV] ?? '').toBe('');
    expect(childEnv[SIGNING_ADMIN_TOKEN_ENV] ?? '').toBe('');
    expect(childEnv[SIGNING_BOOTSTRAP_TOKEN_ENV] ?? '').toBe('');
    const serialized = JSON.stringify(spawnCtx);
    expect(serialized).not.toContain('parent-lead-live-session-token');
    expect(serialized).not.toContain('parent-admin-secret');
    expect(serialized).not.toContain('parent-bootstrap-secret');
  });

  it('broker-backed spawn mints a distinct child bootstrap token and strips parent/admin secrets', async () => {
    const socketPath = join(sockDir, 'broker.sock');
    const uid = process.getuid?.() ?? 0;
    broker = await startSigningBrokerServer({
      socketPath,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid }),
    });

    // Simulate parent lead having its own session token + admin token in process.env.
    const adminClient = new SigningBrokerClient({ socketPath });
    const leadProvisioned = await adminClient.registerSession(broker.adminToken, {
      sessionId: 'ses_lead_parent_001',
      agentId: 'lead-parent',
      role: 'lead',
    });
    vi.stubEnv(SIGNING_TOKEN_ENV, 'parent-lead-session-secret');
    vi.stubEnv(SIGNING_ADMIN_TOKEN_ENV, broker.adminToken);
    vi.stubEnv(SIGNING_BOOTSTRAP_TOKEN_ENV, leadProvisioned.bootstrapToken);

    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const res = await orchestrateSpawnExecute('T001', 'fake-adapter', undefined, env.tempDir, 0, {
      skipSessionCheck: true,
      signingBroker: { socketPath, adminToken: broker.adminToken },
    });
    expect(res.success).toBe(true);
    expect(adapterSpawn).toHaveBeenCalledTimes(1);

    const spawnCtx = adapterSpawn.mock.calls[0]![0] as CLEOSpawnContext;
    const childEnv = spawnCtx.options?.env ?? {};
    expect(childEnv[SIGNING_BROKER_SOCKET_ENV]).toBe(socketPath);
    expect(childEnv[SIGNING_ADMIN_TOKEN_ENV] ?? '').toBe('');
    expect(childEnv[SIGNING_TOKEN_ENV] ?? '').toBe('');
    expect(childEnv[SIGNING_BOOTSTRAP_TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
    expect(childEnv[SIGNING_BOOTSTRAP_TOKEN_ENV]).not.toBe(leadProvisioned.bootstrapToken);

    // JSON return value from orchestrateSpawnExecute MUST NOT leak any token.
    const resJson = JSON.stringify(res);
    expect(resJson).not.toContain(broker.adminToken);
    expect(resJson).not.toContain('parent-lead-session-secret');
    expect(resJson).not.toContain(childEnv[SIGNING_BOOTSTRAP_TOKEN_ENV]!);

    // Child exchanging its freshly minted bootstrap token gets its own keypair, distinct from lead.
    const childClient = new SigningBrokerClient({
      socketPath,
      bootstrapToken: childEnv[SIGNING_BOOTSTRAP_TOKEN_ENV],
    });
    const childWho = await childClient.whoami();
    expect(childWho.pubkeyHex).not.toBe(leadProvisioned.identity.pubkeyHex);
    expect(childWho.role).toBe('worker');
  });

  it('orchestrateSpawn JSON payload never leaks signing tokens in data.worktreeEnv', async () => {
    const socketPath = join(sockDir, 'spawn-json-broker.sock');
    const uid = process.getuid?.() ?? 0;
    broker = await startSigningBrokerServer({
      socketPath,
      peerCredentialsResolver: async () => ({ pid: process.pid, uid }),
    });
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, socketPath);
    vi.stubEnv(SIGNING_TOKEN_ENV, 'json-leak-guard-session-token');
    vi.stubEnv(SIGNING_ADMIN_TOKEN_ENV, broker.adminToken);
    vi.stubEnv(SIGNING_BOOTSTRAP_TOKEN_ENV, 'json-leak-guard-bootstrap-token');

    const { orchestrateSpawn } = await import('../spawn-ops.js');
    const res = await orchestrateSpawn('T001', undefined, env.tempDir, 0, false);
    expect(res).toMatchObject({ success: true });

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('json-leak-guard-session-token');
    expect(serialized).not.toContain(broker.adminToken);
    expect(serialized).not.toContain('json-leak-guard-bootstrap-token');
    expect(serialized).not.toContain('must-be-scrubbed-from-worktreeEnv');
    expect(serialized).not.toContain('must-be-scrubbed-admin');
    expect(serialized).not.toContain('must-be-scrubbed-bootstrap');
    const worktreeEnv = (res.data as { worktreeEnv?: Record<string, string> } | undefined)
      ?.worktreeEnv;
    expect(worktreeEnv).toBeDefined();
    expect(worktreeEnv![SIGNING_TOKEN_ENV]).toBeUndefined();
    expect(worktreeEnv![SIGNING_ADMIN_TOKEN_ENV]).toBeUndefined();
    expect(worktreeEnv![SIGNING_BOOTSTRAP_TOKEN_ENV]).toBeUndefined();
  });
});
