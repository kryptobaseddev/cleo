/**
 * Real `orchestrateSpawn` and `orchestrateSpawnExecute` process-tree root
 * registration (native + Orca worker dispatch) and zero-bearer-token hygiene
 * tests (T15383).
 *
 * Proves:
 * 1. Native `orchestrateSpawnExecute` scrubs legacy bearer tokens from child
 *    env, passes ONLY `CLEO_SIGNING_BROKER_SOCKET` (an address), and registers
 *    the spawned child's root PID via `onProcessStarted` so the child can sign.
 * 2. Orca worker dispatch (`launchRoutedOrcaWorker`) registers the Orca
 *    worker's root PID on the broker so the Orca-dispatched worker can sign as
 *    its own session (distinct from lead).
 * 3. `orchestrateSpawn` JSON payload never leaks any signing token in
 *    `data.worktreeEnv`.
 *
 * @task T15383
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CLEOSpawnAdapter, CLEOSpawnContext, SpawnResult } from '@cleocode/contracts';
import type { OrcaRoutingAdapter } from '@cleocode/contracts/orca-execution.js';
import { SIGNING_BROKER_SOCKET_ENV } from '@cleocode/contracts/signing-identity.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readProcessStartTimeForBroker } from '../../identity/peer-credentials.js';
import {
  resetResolvedBrokerClients,
  SigningBrokerClient,
  type SigningBrokerServerHandle,
  startSigningBrokerServer,
} from '../../identity/signing-broker.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';

const {
  adapterSpawn,
  fakeAdapter,
  spawnWorktree,
  completeWorktreeForTask,
  launchRoutedOrcaWorker,
} = vi.hoisted(() => {
  const spawn = vi.fn(async (ctx: CLEOSpawnContext): Promise<SpawnResult> => {
    await ctx.onProcessStarted?.(process.pid);
    return {
      instanceId: 'inst-hygiene-1',
      taskId: ctx.taskId,
      providerId: 'fake-provider',
      status: 'completed',
      exitCode: 0,
      startTime: new Date().toISOString(),
      ownership: { mode: 'pgid', pid: process.pid, pgid: process.pid },
    };
  });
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
    launchRoutedOrcaWorker: vi.fn(),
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

vi.mock('../orca-routing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../orca-routing.js')>()),
  launchRoutedOrcaWorker,
}));

describe('orchestrateSpawn & orchestrateSpawnExecute process-tree registration & hygiene (T15383)', () => {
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
        description: 'Verify signing broker root registration and env hygiene',
        acceptance: ['Worker signs via process tree with zero env tokens'],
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
      lock: { record: { token: 'lock-tok-1' } },
      envVars: {
        CLEO_WORKTREE_ROOT: join(env.tempDir, 'wt', 'T001'),
        CLEO_WORKTREE_BRANCH: 'task/T001',
        CLEO_SIGNING_TOKEN: 'must-be-scrubbed-from-worktreeEnv',
        CLEO_SIGNING_ADMIN_TOKEN: 'must-be-scrubbed-admin',
        CLEO_SIGNING_BOOTSTRAP_TOKEN: 'must-be-scrubbed-bootstrap',
      },
      preamble: '',
      hookResults: [],
      appliedPatterns: [],
    }));
    adapterSpawn.mockClear();
    completeWorktreeForTask.mockClear();
    launchRoutedOrcaWorker.mockReset();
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

  it('native spawn scrubs legacy bearer tokens, passes only CLEO_SIGNING_BROKER_SOCKET, and registers root PID on broker', async () => {
    if (process.platform === 'win32') return;
    const socketPath = join(sockDir, 'broker', 'broker.sock');
    broker = await startSigningBrokerServer({ socketPath, removeDirOnClose: true });

    vi.stubEnv('CLEO_SIGNING_TOKEN', 'legacy-parent-token');
    vi.stubEnv('CLEO_SIGNING_ADMIN_TOKEN', 'legacy-admin-token');
    vi.stubEnv('CLEO_SIGNING_BOOTSTRAP_TOKEN', 'legacy-bootstrap-token');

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
    expect(childEnv['CLEO_SIGNING_ADMIN_TOKEN'] ?? '').toBe('');
    expect(childEnv['CLEO_SIGNING_TOKEN'] ?? '').toBe('');
    expect(childEnv['CLEO_SIGNING_BOOTSTRAP_TOKEN'] ?? '').toBe('');
    // Finding 5b: core passes its scratch API allocator/releaser into adapters for pre-exec gates.
    expect(typeof spawnCtx.scratch?.allocate).toBe('function');
    expect(typeof spawnCtx.scratch?.release).toBe('function');
    expect(JSON.stringify(res)).not.toContain(broker.adminToken);

    // Spawned root (process.pid) is now registered on the broker and can sign directly without any token!
    const workerClient = new SigningBrokerClient({ socketPath });
    const sig = await workerClient.sign('native-worker-act');
    expect(sig.role).toBe('worker');
    expect(sig.agentId).toBe('agent-t001');
  });

  it('an Orca-dispatched worker registers its root PID with the broker and can sign', async () => {
    if (process.platform === 'win32') return;
    const socketPath = join(sockDir, 'orca-broker', 'broker.sock');
    broker = await startSigningBrokerServer({ socketPath, removeDirOnClose: true });

    // Declare project identity so the Orca custody gate admits the dispatch.
    const infoPath = join(env.cleoDir, 'project-info.json');
    mkdirSync(env.cleoDir, { recursive: true });
    writeFileSync(infoPath, JSON.stringify({ projectId: 'proj-orca-t15383', name: 'test' }));

    // Lead has its own distinct key on the same broker (registered with another PID).
    const uid = process.getuid?.() ?? 0;
    const adminClient = new SigningBrokerClient({ socketPath, adminToken: broker.adminToken });
    const leadStart = await readProcessStartTimeForBroker(process.ppid);
    const leadId = await adminClient.registerSession({
      sessionId: 'ses_orca_lead',
      agentId: 'orca-lead',
      role: 'lead',
      rootPid: process.ppid,
      rootStartTime: leadStart ?? '1',
    });

    // Stub Orca backend discovery + worker-start returning a receipt with `terminal.processId = process.pid`.
    const orcaBackend = {
      leadToolStrip: 'unsupported',
      hasContextHints: () => true,
      discover: async () => ({
        context: {
          runtimeId: 'rt-orca-1',
          coordinatorHandle: 'term_lead_1',
          executionHostId: 'local' as const,
        },
        accounts: [{ provider: 'claude' as const, accountCount: 1, activeAccountPresent: true }],
      }),
    } as unknown as OrcaRoutingAdapter;

    launchRoutedOrcaWorker.mockResolvedValueOnce({
      record: {
        recordId: 'rec-orca-1',
        taskId: 'T001',
        instanceId: 'orca-inst-1',
        agentId: 'agent-worker-t001',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: join(env.tempDir, 'wt', 'T001'),
        leadMailbox: null,
        sessionId: 'ses_orca_worker_1',
        startedAt: new Date().toISOString(),
        stoppedAt: null,
        execution: {
          backend: 'orca',
          version: 1,
          revision: 1,
          context: {
            runtimeId: 'rt-orca-1',
            coordinatorHandle: 'term_lead_1',
            executionHostId: 'local',
          },
          runId: 'run-1',
          orcaTaskId: 'task-orca-1',
          dispatchId: 'ctx-orca-1',
          workspaceId: 'ws-1',
          state: 'ready',
          lastReceipt: JSON.stringify({
            ok: true,
            result: {
              dispatchId: 'ctx-orca-1',
              terminal: { handle: 'term_worker_1', processId: process.pid },
            },
          }),
        },
      },
    });

    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const res = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      skipSessionCheck: true,
      orca: orcaBackend,
      signingBroker: { socketPath, adminToken: broker.adminToken },
    });
    expect(res.success).toBe(true);
    expect(launchRoutedOrcaWorker).toHaveBeenCalledTimes(1);
    // Finding 4: CLEO_SIGNING_BROKER_SOCKET is forwarded into launchRoutedOrcaWorker.
    const launchArg = launchRoutedOrcaWorker.mock.calls[0]?.[0] as
      | { signingBrokerSocket?: string }
      | undefined;
    expect(launchArg?.signingBrokerSocket).toBe(socketPath);

    // The Orca-dispatched worker (process.pid) can now sign directly via the broker — as its OWN worker key, NOT the lead!
    const workerClient = new SigningBrokerClient({ socketPath });
    const workerSig = await workerClient.sign('orca-worker-signed-act');
    expect(workerSig.role).toBe('worker');
    expect(workerSig.pub).not.toBe(leadId.identity.pubkeyHex);
    expect(workerSig.sessionId).not.toBe(leadId.identity.sessionId);
    void uid;
  });

  it('fails the spawn instead of swallowing errors when signing-broker root registration fails (T15383)', async () => {
    if (process.platform === 'win32') return;
    const socketPath = join(sockDir, 'fail-reg-broker', 'broker.sock');
    broker = await startSigningBrokerServer({ socketPath, removeDirOnClose: true });

    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    // Supply a WRONG adminToken so broker root registration rejects with E_SIGNING_ADMIN_REQUIRED.
    const res = await orchestrateSpawnExecute('T001', 'fake-adapter', undefined, env.tempDir, 0, {
      skipSessionCheck: true,
      signingBroker: { socketPath, adminToken: 'wrong-admin-token-0000000000' },
    });
    expect(res.success).toBe(false);
  });

  it('orchestrateSpawn JSON payload never leaks signing tokens in data.worktreeEnv', async () => {
    const socketPath = join(sockDir, 'spawn-json-broker', 'broker.sock');
    broker = await startSigningBrokerServer({ socketPath, removeDirOnClose: true });
    vi.stubEnv(SIGNING_BROKER_SOCKET_ENV, socketPath);
    vi.stubEnv('CLEO_SIGNING_TOKEN', 'json-leak-guard-session-token');
    vi.stubEnv('CLEO_SIGNING_ADMIN_TOKEN', broker.adminToken);
    vi.stubEnv('CLEO_SIGNING_BOOTSTRAP_TOKEN', 'json-leak-guard-bootstrap-token');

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
    expect(worktreeEnv!['CLEO_SIGNING_TOKEN']).toBeUndefined();
    expect(worktreeEnv!['CLEO_SIGNING_ADMIN_TOKEN']).toBeUndefined();
    expect(worktreeEnv!['CLEO_SIGNING_BOOTSTRAP_TOKEN']).toBeUndefined();
  });
});
