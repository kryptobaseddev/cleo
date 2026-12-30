/**
 * `orchestrateSpawnExecute` claim rollback (T12502): an adapter that REPORTS
 * a failed spawn (status `failed`, no throw) never started the child, so the
 * task claim the spawn took must return to the orchestrator and the child
 * session must be ended — exactly as for a spawn that throws.
 *
 * Real task store; only the provider surface (adapter registry, CAAMP
 * capability lookup, composer, worktree provisioning) is stubbed.
 *
 * @task T12502
 */

import { join } from 'node:path';
import type { CLEOSpawnAdapter, CLEOSpawnContext, SpawnResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSpawnPrompt } from '../../orchestration/spawn-prompt.js';
import { requireSpawnSession } from '../../spawn/agent-identity.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { startTask } from '../../task-work/index.js';

const { adapterSpawn, fakeAdapter, spawnWorktree } = vi.hoisted(() => {
  const spawn = vi.fn(
    async (ctx: CLEOSpawnContext): Promise<SpawnResult> => ({
      instanceId: 'inst-1',
      taskId: ctx.taskId,
      providerId: 'fake-provider',
      status: 'failed',
      exitCode: 1,
      error: 'provider refused to start the agent',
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
    spawnWorktree: vi.fn<typeof import('../../sentient/worktree-dispatch.js').spawnWorktree>(),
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
  composeSpawnPayload: async (
    ...[_db, task, options]: Parameters<
      typeof import('../../orchestration/spawn.js').composeSpawnPayload
    >
  ) => ({
    taskId: task.id,
    prompt: buildSpawnPrompt({
      ...options,
      task,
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

const SES_A = 'ses_20260929000001_aaaaaa';

describe('orchestrateSpawnExecute — claim rollback on a reported failure (T12502)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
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
    spawnWorktree.mockReset();
    spawnWorktree.mockRejectedValue(new Error('no worktree in this test'));
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  it('keeps an expired allocation bound to the same worker when the coordinator dispatches it again', async () => {
    const allocated = await requireSpawnSession(env.tempDir, 'T001');
    if (!allocated.ok) throw new Error(allocated.message);
    await env.accessor.updateTaskFields(
      'T001',
      {
        leaseExpiresAt: '2000-01-01T00:00:00.000Z',
      },
      { keepVersion: true },
    );
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const result = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    const context = adapterSpawn.mock.calls[0]?.[0];
    expect(context?.workerSession).toMatchObject({
      sessionId: allocated.identity.sessionId,
      agentId: allocated.identity.agentId,
      role: 'worker',
    });
    const linkage = context?.prompt.split('## Session Linkage')[1]?.split('## ')[0] ?? '';
    expect(linkage).toContain(`**Worker Session**: \`${allocated.identity.sessionId}\``);
    expect(linkage).toContain(
      'If it still reads expired, renew it yourself and carry on: `cleo claim T001 --renew`',
    );
    expect(linkage).toContain(
      'Return blocked to the coordinator for handoff only when that renewal is refused',
    );
    expect(linkage).not.toContain('cleo session start');
  });

  it('a foreign claim refuses dispatch without emitting a worker binding or starting another session', async () => {
    const foreign = 'ses_20260929000002_bbbbbb';
    await env.accessor.upsertSingleSession({
      id: foreign,
      name: 'foreign worker',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    await env.accessor.claimTask('T001', {
      sessionId: foreign,
      agentId: 'foreign-worker',
      mode: 'acquire',
    });
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const result = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('E_TASK_CLAIMED');
    expect(adapterSpawn).not.toHaveBeenCalled();
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toMatchObject({
      sessionId: foreign,
      agentId: 'foreign-worker',
    });
    expect(
      (await env.accessor.loadSessions()).filter(
        (s) => s.status === 'active' && s.agentHandle === 'agent-t001',
      ),
    ).toEqual([]);
  });

  it.each([
    false,
    true,
  ])('binds the final prompt and rolls back a failed spawn (worktree=%s)', async (isolated) => {
    const worktreePath = join(env.tempDir, 'wt', 'T001');
    if (isolated) {
      spawnWorktree.mockResolvedValue({
        path: worktreePath,
        branch: 'task/T001',
        taskId: 'T001',
        projectHash: 'wt',
        baseRef: 'main',
        createdAt: new Date().toISOString(),
        locked: false,
        reused: false,
        envVars: {},
        preamble: '',
        hookResults: [],
        appliedPatterns: [],
      });
    }
    await startTask('T001', env.tempDir, env.accessor);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);

    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const result = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
    expect(adapterSpawn).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    const context = adapterSpawn.mock.calls[0]?.[0];
    expect(context?.coordinatorSessionId).toBe(SES_A);
    expect(context?.workerSession?.agentId).toBe('agent-t001');
    expect(context?.workerSession?.sessionId).not.toBe(SES_A);
    expect(context?.prompt).toContain(
      `CLEO_SESSION_ID='${context?.workerSession?.sessionId}' CLEO_AGENT_ID='agent-t001'`,
    );
    expect(context?.prompt.includes('## Worktree Setup (REQUIRED)')).toBe(isolated);
    expect(context?.workingDirectory).toBe(isolated ? worktreePath : env.tempDir);
    expect(context?.options.env).toMatchObject({
      CLEO_SESSION_ID: context?.workerSession?.sessionId,
      CLEO_AGENT_ID: 'agent-t001',
      CLEO_AGENT_ROLE: 'worker',
    });

    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);
    const children = (await env.accessor.loadSessions()).filter((s) => s.id !== SES_A);
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) expect(child.status).toBe('ended');
  });

  it('gives the claim back when the adapter throws', async () => {
    await startTask('T001', env.tempDir, env.accessor);
    adapterSpawn.mockRejectedValueOnce(new Error('provider crashed'));
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const result = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
    expect(result.success).toBe(false);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);
    const children = (await env.accessor.loadSessions()).filter((s) => s.id !== SES_A);
    expect(children.map((s) => s.status)).toEqual(['ended']);
    // Noted on the record, so a later check never ends a session the spawn kept (T16371).
    const { listWorkerRecords } = await import('../worker-records.js');
    expect((await listWorkerRecords(env.tempDir)).map((r) => r.sessionHandled)).toEqual([true]);
  });
});
