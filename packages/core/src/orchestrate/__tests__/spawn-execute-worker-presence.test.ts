/**
 * `orchestrateSpawnExecute` posts the started worker's mailbox and harness to
 * the Nexus hub directory (T14884 AC3), through the signed host-presence path
 * `cleo cloud listen` uses, and never lets that post fail or leak into the spawn.
 *
 * Real task store; the provider surface (adapter registry, CAAMP lookup,
 * composer, worktree provisioning) is stubbed, and the presence post runs the
 * real {@link registerWorkerPresence} with an injected signer and fetch.
 *
 * @task T14884
 */

import type { CLEOSpawnAdapter, CLEOSpawnContext, SpawnResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostPresenceFetch } from '../../cloud/nexus-host-presence.js';
import { buildSpawnPrompt } from '../../orchestration/spawn-prompt.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';

const SECRET_SIGNATURE = 'c2VjcmV0LXNpZ25hdHVyZS1ub3QtZm9yLWxvZ3M';
const HOST_KEY_PATH = '/nonexistent/host-ed25519.json';

const { adapterSpawn, fakeAdapter, spawnWorktree, presenceFetch, presenceMode, registerSpy } =
  vi.hoisted(() => {
    const spawn = vi.fn(
      async (ctx: CLEOSpawnContext): Promise<SpawnResult> => ({
        instanceId: 'inst-1',
        taskId: ctx.taskId,
        providerId: 'codex',
        status: 'completed',
        exitCode: 0,
        startTime: new Date().toISOString(),
      }),
    );
    const adapter: CLEOSpawnAdapter = {
      id: 'codex',
      providerId: 'codex',
      canSpawn: async () => true,
      spawn: (ctx) => spawn(ctx),
      listRunning: async () => [],
      terminate: async () => undefined,
    };
    return {
      adapterSpawn: spawn,
      fakeAdapter: adapter,
      spawnWorktree: vi.fn<typeof import('../../sentient/worktree-dispatch.js').spawnWorktree>(),
      presenceFetch: vi.fn<HostPresenceFetch>(),
      presenceMode: { value: 'ok' as 'ok' | 'throw' },
      registerSpy: vi.fn(),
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
  getSpawnCapableProviders: () => [{ id: 'codex' }],
}));

vi.mock('../plan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../plan.js')>()),
  openAgentRegistryDbForComposer: async () => ({ close: () => undefined }),
}));

vi.mock('../../orchestration/spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../orchestration/spawn.js')>()),
  composeSpawnPayload: async (
    ...[_db, task, options]: Parameters<
      typeof import('../../orchestration/spawn.js').composeSpawnPayload
    >
  ) => ({
    taskId: task.id,
    prompt: buildSpawnPrompt({
      ...options,
      task,
      tier: 1,
      protocol: options?.protocol ?? 'implementation',
      projectRoot: options?.projectRoot ?? process.cwd(),
    }).prompt,
    agentId: 'agent-test',
    role: 'worker',
    harnessHint: 'generic',
    atomicity: { allowed: true },
    meta: { protocol: 'implementation' },
  }),
}));

vi.mock('../../sentient/worktree-dispatch.js', () => ({
  spawnWorktree,
}));

// The real naming, over a list of names that holds none of this project's.
vi.mock('../agentmbx.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../agentmbx.js')>();
  return {
    ...real,
    planWorkerMailbox: (...[task, project]: Parameters<typeof real.planWorkerMailbox>) =>
      real.planWorkerMailbox(task, { ...project, root: '/work/fixture-app' }, async () => ({
        missing: false,
        exitCode: 0,
        stdout: JSON.stringify({ host: 'fixture-host', identities: [] }),
        stderr: '',
      })),
  };
});

// The real presence post, with the host signer and fetch injected.
vi.mock('../../cloud/nexus-host-presence.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../cloud/nexus-host-presence.js')>();
  return {
    ...real,
    registerWorkerPresence: async (
      ...[agent, o]: Parameters<typeof real.registerWorkerPresence>
    ): ReturnType<typeof real.registerWorkerPresence> => {
      registerSpy(agent);
      if (presenceMode.value === 'throw') throw new Error('presence exploded');
      return real.registerWorkerPresence(agent, {
        ...o,
        apiUrl: 'https://api.nexus.test',
        loadSigner: async () => () => SECRET_SIGNATURE,
        fetch: presenceFetch,
      });
    },
  };
});

const SES_A = 'ses_20261213000001_aaaaaa';

describe('orchestrateSpawnExecute — worker mailbox in the Nexus hub directory (T14884 AC3)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    vi.stubEnv('CLEO_RPC_ENROLMENT_ID', undefined);
    vi.stubEnv('CLEO_RPC_HOST_KEY_FILE', undefined);
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Spawned', status: 'pending', priority: 'medium' },
    ]);
    await env.accessor.upsertSingleSession({
      id: SES_A,
      name: 'orchestrator',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    vi.stubEnv('CLEO_SESSION_ID', SES_A);
    adapterSpawn.mockClear();
    registerSpy.mockClear();
    presenceFetch.mockReset();
    presenceFetch.mockResolvedValue({ status: 200, json: async () => ({ ok: true }) });
    presenceMode.value = 'ok';
    spawnWorktree.mockReset();
    spawnWorktree.mockRejectedValue(new Error('no worktree in this test'));
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  const enrol = (): void => {
    vi.stubEnv('CLEO_RPC_ENROLMENT_ID', '0f0e0d0c-aaaa-bbbb-cccc-000000000001');
    vi.stubEnv('CLEO_RPC_HOST_KEY_FILE', HOST_KEY_PATH);
  };

  const spawn = async () => {
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    return orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
  };

  it('posts the worker mailbox with its harness, signed by the host key, and names it in the prompt', async () => {
    enrol();
    const result = await spawn();
    expect(result.success, JSON.stringify(result.error)).toBe(true);

    expect(presenceFetch).toHaveBeenCalledTimes(1);
    const [url, init] = presenceFetch.mock.calls[0] ?? [];
    expect(url).toBe('https://api.nexus.test/v1/host/presence');
    expect(init?.headers['x-nexus-host-enrolment']).toBe('0f0e0d0c-aaaa-bbbb-cccc-000000000001');
    expect(init?.headers['x-nexus-host-signature']).toBe(SECRET_SIGNATURE);
    expect(init?.headers).not.toHaveProperty('authorization');
    expect(JSON.parse(init?.body ?? '{}')).toEqual({
      agents: [
        {
          name: 'fixture-app-t001',
          harness: 'codex',
          status: 'online',
          lifetime: 'ephemeral',
          role: 'worker',
          task: 'T001',
          ttl_seconds: 180,
        },
      ],
    });

    const prompt = adapterSpawn.mock.calls[0]?.[0].prompt ?? '';
    expect(prompt).toContain('claim exactly `fixture-app-t001` before any other mbx tool');
  });

  it('makes no presence call and spawns normally without a host presence enrolment', async () => {
    const result = await spawn();
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    expect(adapterSpawn).toHaveBeenCalledTimes(1);
    expect(registerSpy).not.toHaveBeenCalled();
    expect(presenceFetch).not.toHaveBeenCalled();
    // T16360: the worker has its mailbox name without the hub directory too.
    expect(adapterSpawn.mock.calls[0]?.[0].prompt ?? '').toContain('fixture-app-t001');
  });

  it.each([
    [
      'Nexus refuses the post',
      () =>
        presenceFetch.mockResolvedValue({
          status: 401,
          json: async () => ({ error: { details: { reason: 'host-revoked' } } }),
        }),
    ],
    ['the network fails', () => presenceFetch.mockRejectedValue(new Error('ECONNREFUSED'))],
    [
      'registration throws',
      () => {
        presenceMode.value = 'throw';
      },
    ],
  ])('a failed registration (%s) never fails the spawn', async (_label, arrange) => {
    enrol();
    arrange();
    const result = await spawn();
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    expect(adapterSpawn).toHaveBeenCalledTimes(1);
    expect(registerSpy).toHaveBeenCalledTimes(1);
  });

  it('puts no signature, nonce or key path in the spawn result or logs', async () => {
    enrol();
    const stderr = vi.spyOn(process.stderr, 'write');
    const stdout = vi.spyOn(process.stdout, 'write');
    const result = await spawn();
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    const nonce = presenceFetch.mock.calls[0]?.[1].headers['x-nexus-host-nonce'] ?? '';
    expect(nonce).not.toBe('');
    const emitted = [
      JSON.stringify(result),
      ...stderr.mock.calls.map((c) => String(c[0])),
      ...stdout.mock.calls.map((c) => String(c[0])),
    ].join('\n');
    expect(emitted).not.toContain(SECRET_SIGNATURE);
    expect(emitted).not.toContain(nonce);
    expect(emitted).not.toContain(HOST_KEY_PATH);
    stderr.mockRestore();
    stdout.mockRestore();
  });
});

describe('registerWorkerPresence (T14884 AC3)', () => {
  it('returns no signature, nonce or key path, and makes no call without an enrolment', async () => {
    const { registerWorkerPresence } = await vi.importActual<
      typeof import('../../cloud/nexus-host-presence.js')
    >('../../cloud/nexus-host-presence.js');
    const fetch = vi.fn<HostPresenceFetch>(async () => ({ status: 200, json: async () => ({}) }));
    const none = await registerWorkerPresence(
      { name: 't9-worker', harness: 'claude-code', status: 'online' },
      { env: {}, fetch },
    );
    expect(none).toEqual({ posted: false, reason: 'no-host-enrolment' });
    expect(fetch).not.toHaveBeenCalled();

    const posted = await registerWorkerPresence(
      { name: 't9-worker', harness: 'claude-code', status: 'online' },
      {
        env: { CLEO_RPC_ENROLMENT_ID: 'abcdef12', CLEO_RPC_HOST_KEY_FILE: HOST_KEY_PATH },
        apiUrl: 'https://api.nexus.test',
        loadSigner: async () => () => SECRET_SIGNATURE,
        fetch,
      },
    );
    expect(posted).toEqual({ posted: true, name: 't9-worker', harness: 'claude-code' });
    const text = JSON.stringify(posted);
    expect(text).not.toContain(SECRET_SIGNATURE);
    expect(text).not.toContain(HOST_KEY_PATH);
  });

  it('reports an unreadable host key as host-key without the path', async () => {
    const { registerWorkerPresence } = await vi.importActual<
      typeof import('../../cloud/nexus-host-presence.js')
    >('../../cloud/nexus-host-presence.js');
    const fetch = vi.fn<HostPresenceFetch>();
    const r = await registerWorkerPresence(
      { name: 't9-worker', harness: 'codex', status: 'online' },
      {
        env: { CLEO_RPC_ENROLMENT_ID: 'abcdef12', CLEO_RPC_HOST_KEY_FILE: HOST_KEY_PATH },
        apiUrl: 'https://api.nexus.test',
        fetch,
      },
    );
    expect(r).toEqual({ posted: false, reason: 'host-key' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
