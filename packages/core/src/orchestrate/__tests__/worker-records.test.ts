/**
 * Durable worker records and the exit-time SubagentStop (T14359).
 *
 * With and without `orchestrate.leadWorker.v1` (T16366), a detached spawn must NOT emit
 * SubagentStop (the worker is still running); it stores a worker record,
 * written before the adapter spawns, instead. The record survives a fresh module graph
 * (a new CLI process), `orchestrateStatus` lists it, and SubagentStop fires
 * exactly once, after the worker's process has exited.
 *
 * Real task store and a real child process; only the provider surface is
 * stubbed, as in spawn-execute-claim.test.ts.
 *
 * @task T14359
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CLEOSpawnAdapter, CLEOSpawnContext, SpawnResult } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRacingChildren } from '../../store/__tests__/race-store-children.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { checkedEnvSessionId, setSessionSpawnedBy } from '../../store/session-store.js';

vi.mock('../agentmbx.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agentmbx.js')>();
  const { runMbxFixture } = await import(
    '../../../../adapters/src/__tests__/orca-execution-fixture.js'
  );
  const client = actual.createAgentMbxClient(runMbxFixture);
  return {
    ...actual,
    createAgentMbxClient: () => client,
    planWorkerMailbox: (...[task, project]: Parameters<typeof actual.planWorkerMailbox>) =>
      actual.planWorkerMailbox(task, { ...project, root: '/work/fixture-app' }, runMbxFixture),
    resolveLeadMailbox: (root: string, explicit?: string) =>
      actual.resolveLeadMailbox(root, explicit, client),
  };
});

const { worker, fakeAdapter } = vi.hoisted(() => {
  const state: {
    child: ChildProcess | null;
    /** Report no pid (an adapter with no exit hook and no ownership.pid). */
    noPid: boolean;
    /** Hold the process at a start gate, as claude-code does. */
    gate: boolean;
    /** Run before spawn returns, e.g. a worker exit hook firing at once. */
    beforeReturn: ((ctx: CLEOSpawnContext) => Promise<void>) | null;
  } = { child: null, noPid: false, gate: false, beforeReturn: null };
  const adapter: CLEOSpawnAdapter = {
    id: 'fake-adapter',
    providerId: 'fake-provider',
    get startGate() {
      return state.gate;
    },
    canSpawn: async () => true,
    spawn: async (ctx: CLEOSpawnContext): Promise<SpawnResult> => {
      const pid = state.child?.pid;
      if (state.beforeReturn) await state.beforeReturn(ctx);
      return {
        instanceId: 'inst-1',
        taskId: ctx.taskId,
        providerId: 'fake-provider',
        status: 'running',
        startTime: new Date().toISOString(),
        ...(state.noPid ? {} : { ownership: { mode: 'pgid', pid, pgid: pid } }),
      };
    },
    listRunning: async () => [],
    terminate: async () => undefined,
  };
  return { worker: state, fakeAdapter: adapter };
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
    prompt: 'do the work',
    agentId: 'agent-test',
    role: 'worker',
    harnessHint: 'generic',
    atomicity: { allowed: true },
    meta: { protocol: 'implementation' },
  }),
}));

// T14358 — with `orchestrate.leadWorker.v1` on, a failed worktree provision
// refuses the spawn, so provisioning succeeds here: a real temp directory
// stands in for the task's worktree.
const { worktreeDir } = vi.hoisted(() => ({ worktreeDir: { path: '' } }));
vi.mock('../../sentient/worktree-dispatch.js', () => ({
  spawnWorktree: async (_root: string, opts: { taskId: string }) => ({
    path: worktreeDir.path,
    branch: `task/${opts.taskId}`,
    projectHash: 'test-project-hash',
  }),
}));

const SES_A = 'ses_20261109000001_aaaaaa';

/** Turn `orchestrate.leadWorker.v1` on in a test project's config.json. */
function enableWorkerRecords(projectRoot: string): void {
  const file = join(projectRoot, '.cleo', 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
  config.orchestrate = { leadWorker: { v1: true } };
  writeFileSync(file, JSON.stringify(config));
}

/** Count SubagentStop dispatches recorded by a `hooks.dispatch` spy. */
function stopCalls(spy: { mock: { calls: unknown[][] } }): unknown[][] {
  return spy.mock.calls.filter((call) => call[0] === 'SubagentStop');
}

describe('durable worker records (T14359)', () => {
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
    worker.child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
    });
    worker.noPid = false;
    worker.beforeReturn = null;
    worktreeDir.path = mkdtempSync(join(tmpdir(), 'cleo-t14359-wt-'));
  });

  afterEach(async () => {
    worker.child?.kill('SIGKILL');
    rmSync(worktreeDir.path, { recursive: true, force: true });
    await env.cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('flag off: a worker is recorded and stops at its end, not at spawn (T16366)', async () => {
    const { hooks } = await import('../../hooks/registry.js');
    const spy = vi.spyOn(hooks, 'dispatch');
    let prompt = '';
    worker.beforeReturn = async (ctx) => {
      prompt = ctx.prompt;
    };
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const result = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
    expect(result).toMatchObject({ success: true });
    expect(prompt).toContain('cleo orchestrate worker-exit --report');
    expect(stopCalls(spy)).toHaveLength(0);
    const { listWorkerRecords, reconcileWorkerExits } = await import('../worker-records.js');
    expect(await listWorkerRecords(env.tempDir)).toMatchObject([
      { taskId: 'T001', stoppedAt: null, pid: worker.child?.pid },
    ]);
    expect(await reconcileWorkerExits(env.tempDir, () => false)).toHaveLength(1);
    expect(stopCalls(spy)).toHaveLength(1);
  });

  it('a persistent role is a label: same session role and environment as a worker (T16374)', async () => {
    await env.accessor.upsertSingleSession({
      id: 'ses_20261109000002_bbbbbb',
      name: 'earlier worker',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    const { setSessionSpawnedBy } = await import('../../store/session-store.js');
    expect(await setSessionSpawnedBy('ses_20261109000002_bbbbbb', SES_A, env.tempDir)).toBe(true);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    let agentRole: string | undefined;
    worker.beforeReturn = async (ctx) => {
      agentRole = (ctx.options?.env as Record<string, string> | undefined)?.CLEO_AGENT_ROLE;
    };
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const result = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
      role: 'docs',
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      success: true,
      data: { role: 'worker' },
    });
    expect(agentRole).toBe('worker');
    const { listWorkerRecords } = await import('../worker-records.js');
    expect(await listWorkerRecords(env.tempDir)).toMatchObject([
      { taskId: 'T001', lifetime: 'persistent', role: 'docs', mailbox: 'fixture-app-docs' },
    ]);
  });

  it('a worker spawn carries the MCP profile from its task labels (T15065)', async () => {
    await seedTasks(env.accessor, [
      {
        id: 'T002',
        title: 'Needs a browser',
        status: 'pending',
        priority: 'medium',
        labels: ['mcp:playwright'],
      },
    ]);
    let seen: readonly string[] | undefined;
    worker.beforeReturn = async (ctx) => {
      seen = ctx.workerMcpServers;
    };
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    await orchestrateSpawnExecute('T002', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
    expect(seen).toEqual(['mbx', 'playwright']);
  });

  it.each([
    'execution',
    'report',
  ])('isolates corrupt %s even on a stopped worker while keeping cleanup strict', async (field) => {
    const { listWorkerRecords, recordWorker } = await import('../worker-records.js');
    const { tasksAgentInstances } = await import('../../store/schema/cleo-project/runtime.js');
    const { getDb } = await import('../../store/sqlite.js');
    const { eq } = await import('drizzle-orm');
    const put = (instanceId: string) =>
      recordWorker(
        {
          taskId: 'T001',
          instanceId,
          agentId: instanceId,
          provider: 'fake-provider',
          pid: null,
          pgid: null,
          worktree: env.tempDir,
          leadMailbox: null,
          sessionId: SES_A,
        },
        env.tempDir,
      );
    const bad = await put('corrupt');
    const db = await getDb(env.tempDir);
    await db
      .update(tasksAgentInstances)
      .set({ status: 'stopped', stoppedAt: new Date().toISOString() })
      .where(eq(tasksAgentInstances.id, bad.recordId))
      .run();
    const peer = await put('peer');
    await db
      .update(tasksAgentInstances)
      .set({ metadataJson: JSON.stringify({ kind: 'worker', instanceId: 'corrupt', [field]: {} }) })
      .where(eq(tasksAgentInstances.id, bad.recordId))
      .run();
    const writer = vi
      .spyOn(await import('../../store/sqlite.js'), 'getDb')
      .mockRejectedValue(new Error('guarded store'));
    const gap = vi.fn();
    expect((await listWorkerRecords(env.tempDir, gap)).map((record) => record.recordId)).toEqual([
      peer.recordId,
    ]);
    expect(writer).not.toHaveBeenCalled();
    writer.mockRestore();
    expect(gap).toHaveBeenCalledExactlyOnceWith(bad.recordId);
    await expect(listWorkerRecords(env.tempDir, true)).rejects.toThrow(/corrupt Orca/);
    await expect(listWorkerRecords(env.tempDir)).rejects.toThrow(/corrupt Orca/);
  });

  it('a silent agent-registry row does not block cleanup reads; a recent or damaged one does (T16237)', async () => {
    const { listWorkerRecords } = await import('../worker-records.js');
    const { registerAgent } = await import('../../agents/registry.js');
    const { getDb } = await import('../../store/sqlite.js');
    const { tasksAgentInstances } = await import('../../store/schema/cleo-project/runtime.js');
    const { eq } = await import('drizzle-orm');
    const row = await registerAgent({ agentType: 'executor' }, env.tempDir);
    const set = async (values: Partial<typeof tasksAgentInstances.$inferInsert>) =>
      (await getDb(env.tempDir))
        .update(tasksAgentInstances)
        .set(values)
        .where(eq(tasksAgentInstances.id, row.id))
        .run();
    // Heard from a moment ago: it may be a live agent, so cleanup still refuses.
    await expect(listWorkerRecords(env.tempDir, true)).rejects.toThrow(row.id);
    await set({ lastHeartbeat: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
    expect(await listWorkerRecords(env.tempDir, true)).toEqual([]);
    for (const metadataJson of [
      '{"kind":',
      '[]',
      'null',
      '{"worktree":"x"}',
      '{"kind":"worker"}',
    ]) {
      await set({ metadataJson });
      await expect(listWorkerRecords(env.tempDir, true)).rejects.toThrow(row.id);
      // Without a task it could belong to any checkout, whatever the caller cleans up.
      await expect(listWorkerRecords(env.tempDir, true, () => false)).rejects.toThrow(row.id);
    }
    // Naming a task, it blocks that task's cleanup only, however damaged it is.
    const corruptReport = '{"kind":"worker","instanceId":"i","report":{}}';
    for (const metadataJson of ['{}', '{"kind":', corruptReport]) {
      await set({ taskId: 'T001', metadataJson });
      await expect(listWorkerRecords(env.tempDir, true)).rejects.toThrow(row.id);
      await expect(listWorkerRecords(env.tempDir, true, () => true)).rejects.toThrow(row.id);
      expect(await listWorkerRecords(env.tempDir, true, () => false)).toEqual([]);
    }
  });

  it('refuses incomplete open worker ownership in cleanup reads while preserving legacy listing', async () => {
    const { listWorkerRecords, recordWorker } = await import('../worker-records.js');
    await recordWorker(
      {
        taskId: 'T001',
        instanceId: 'bad-path',
        agentId: 'bad-path',
        provider: 'fake-provider',
        pid: null,
        pgid: null,
        worktree: 'relative-path',
        leadMailbox: null,
        sessionId: SES_A,
      },
      env.tempDir,
    );
    const legacy = await listWorkerRecords(env.tempDir);
    expect(legacy).toHaveLength(1);
    const gap = vi.fn();
    expect(await listWorkerRecords(env.tempDir, gap)).toEqual([]);
    expect(gap).toHaveBeenCalledExactlyOnceWith(legacy[0]?.recordId);
    await expect(listWorkerRecords(env.tempDir, true)).rejects.toThrow(
      'Worker ownership unavailable',
    );
  });

  it('fails closed: a running worker with no pid and no exit hook stops at spawn', async () => {
    enableWorkerRecords(env.tempDir);
    worker.noPid = true;
    const { hooks } = await import('../../hooks/registry.js');
    const spy = vi.spyOn(hooks, 'dispatch');
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
    expect(stopCalls(spy)).toHaveLength(1);
    const { listWorkerRecords, reconcileWorkerExits } = await import('../worker-records.js');
    const records = await listWorkerRecords(env.tempDir);
    expect(records).toHaveLength(1);
    expect(records[0]?.stoppedAt).not.toBeNull();
    expect(await reconcileWorkerExits(env.tempDir)).toHaveLength(0);
    expect(stopCalls(spy)).toHaveLength(1);
  });

  it('an exit hook that fires before spawn returns finds the pre-spawn record', async () => {
    enableWorkerRecords(env.tempDir);
    const { markWorkerExited } = await import('../worker-records.js');
    const exits: Array<{ emitted: boolean }> = [];
    worker.beforeReturn = async (ctx) => {
      const instanceId = ctx.options?.workerInstanceId;
      expect(typeof instanceId).toBe('string');
      expect(ctx.prompt).toContain('cleo orchestrate worker-exit --report');
      exits.push(
        await markWorkerExited({ instanceId: String(instanceId) }, undefined, env.tempDir),
      );
    };
    const { hooks } = await import('../../hooks/registry.js');
    const spy = vi.spyOn(hooks, 'dispatch');
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
    expect(exits).toEqual([expect.objectContaining({ emitted: true })]);
    const { listWorkerRecords } = await import('../worker-records.js');
    expect((await listWorkerRecords(env.tempDir))[0]?.exitStatus).toBe('partial');
    const stops = stopCalls(spy);
    expect(stops).toHaveLength(1);
    // The task is still active, so the exit does not report `complete`.
    expect(stops[0]?.[2]).toMatchObject({ taskId: 'T001', status: 'partial' });
  });

  it('records a detached worker, lists it after a restart, and emits SubagentStop once on exit', async () => {
    enableWorkerRecords(env.tempDir);
    const { hooks } = await import('../../hooks/registry.js');
    const spawnSpy = vi.spyOn(hooks, 'dispatch');
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const result = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
      leadMailbox: 'fixture-lead',
    });
    expect(result).toMatchObject({ success: true });
    // AC1: the worker is still running, so spawn emits no SubagentStop.
    expect(spawnSpy.mock.calls.some((c) => c[0] === 'SubagentStart')).toBe(true);
    expect(stopCalls(spawnSpy)).toHaveLength(0);

    // AC2: a fresh module graph (a new CLI process) still sees the record.
    vi.resetModules();
    const { orchestrateStatus } = await import('../query-ops.js');
    const status = await orchestrateStatus(undefined, env.tempDir);
    expect(status.success).toBe(true);
    const workers = (status.data as { workers: Array<Record<string, unknown>> }).workers;
    expect(workers).toHaveLength(1);
    expect(workers[0]).toMatchObject({
      taskId: 'T001',
      instanceId: 'inst-1',
      provider: 'fake-provider',
      pid: worker.child?.pid,
      pgid: worker.child?.pid,
      worktree: worktreeDir.path,
      leadMailbox: 'fixture-lead',
      mailbox: 'fixture-app-t001',
      stoppedAt: null,
    });

    // AC1: once the process exits, the next reconcile emits SubagentStop once.
    const { hooks: freshHooks } = await import('../../hooks/registry.js');
    const stopSpy = vi.spyOn(freshHooks, 'dispatch');
    const { reconcileWorkerExits } = await import('../worker-records.js');
    expect(await reconcileWorkerExits(env.tempDir)).toHaveLength(0);
    expect(stopCalls(stopSpy)).toHaveLength(0);

    const exited = new Promise((resolve) => worker.child?.once('exit', resolve));
    worker.child?.kill('SIGKILL');
    await exited;

    const closed = await reconcileWorkerExits(env.tempDir);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.stoppedAt).not.toBeNull();
    expect(await reconcileWorkerExits(env.tempDir)).toHaveLength(0);
    const stops = stopCalls(stopSpy);
    expect(stops).toHaveLength(1);
    expect(stops[0]?.[2]).toMatchObject({ taskId: 'T001', metadata: { instanceId: 'inst-1' } });
  });
});

describe('one open worker per task (T16853)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Spawned', status: 'pending', priority: 'medium' },
    ]);
    worker.child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
    });
    worker.noPid = false;
    worker.beforeReturn = null;
    worktreeDir.path = mkdtempSync(join(tmpdir(), 'cleo-t16853-wt-'));
  });

  afterEach(async () => {
    worker.child?.kill('SIGKILL');
    rmSync(worktreeDir.path, { recursive: true, force: true });
    await env.cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** Start T001 the way every caller does. */
  async function start() {
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    return orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
    });
  }

  async function records() {
    const { listWorkerRecords } = await import('../worker-records.js');
    return listWorkerRecords(env.tempDir);
  }

  async function endChild() {
    const exited = new Promise((resolve) => worker.child?.once('exit', resolve));
    worker.child?.kill('SIGKILL');
    await exited;
  }

  it('refuses a second start right after the first and keeps what the first holds', async () => {
    expect(await start()).toMatchObject({ success: true });
    const claim = (await env.accessor.loadSingleTask('T001'))?.claim;
    const [first] = await records();
    expect(first).toMatchObject({
      attempt: 1,
      claimEpoch: claim?.epoch,
      sessionId: claim?.sessionId,
      processStartedAt: expect.any(String),
    });

    expect(await start()).toMatchObject({
      success: false,
      error: {
        code: 'E_TASK_CLAIMED',
        message: expect.stringContaining('inst-1'),
        details: { state: 'running', pid: worker.child?.pid },
      },
    });
    expect(await records()).toEqual([first]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toEqual(claim);

    const { orchestrateSpawn } = await import('../spawn-ops.js');
    expect(await orchestrateSpawn('T001', undefined, env.tempDir)).toMatchObject({
      success: false,
      error: { code: 'E_TASK_CLAIMED' },
    });
  });

  it('lets one of two starts at the same time through', async () => {
    let starts = 0;
    worker.beforeReturn = async () => {
      starts += 1;
    };
    const results = await Promise.all([start(), start()]);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(results.find((r) => !r.success)).toMatchObject({ error: { code: 'E_TASK_CLAIMED' } });
    expect(starts).toBe(1);
    expect(await records()).toHaveLength(1);
  });

  it('closes the record of a dead worker first and gives the next attempt its own session', async () => {
    await start();
    const [first] = await records();
    await endChild();
    worker.child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
    });
    expect(await start()).toMatchObject({ success: true });
    const all = await records();
    expect(all).toHaveLength(2);
    const second = all.find((r) => r.stoppedAt === null);
    expect(second).toMatchObject({ attempt: 2, pid: worker.child.pid });
    expect(second?.sessionId).not.toBe(first?.sessionId);
    expect(second?.claimEpoch).toBeGreaterThan(first?.claimEpoch ?? 0);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(second?.sessionId);
  });

  /** Change what the stored record of the one worker says. */
  async function changeRecord(change: object) {
    const { eq } = await import('drizzle-orm');
    const { tasksAgentInstances } = await import('../../store/schema/cleo-project/runtime.js');
    const { getDb } = await import('../../store/sqlite.js');
    const db = await getDb(env.tempDir);
    const row = db.select().from(tasksAgentInstances).get();
    db.update(tasksAgentInstances)
      .set({
        metadataJson: JSON.stringify({ ...JSON.parse(row?.metadataJson ?? '{}'), ...change }),
      })
      .where(eq(tasksAgentInstances.id, row?.id ?? ''))
      .run();
  }

  it.each([
    ['without a pid', { pid: null }, false],
    ['from before the start time was stored', { processStartedAt: undefined }, false],
    ['of another computer or container', { place: 'another-place' }, true],
    ['from before the place was stored', { place: undefined }, true],
  ])('leaves an open record %s alone and names the way out', async (_label, change, dead) => {
    await start();
    await changeRecord(change);
    // Its number says nothing here, also when no process has it.
    if (dead) await endChild();
    const claim = (await env.accessor.loadSingleTask('T001'))?.claim;
    const { reconcileWorkerExits } = await import('../worker-records.js');
    expect(await reconcileWorkerExits(env.tempDir)).toEqual([]);

    expect(await start()).toMatchObject({
      success: false,
      error: {
        code: 'E_TASK_CLAIMED',
        fix: expect.stringContaining('cleo orchestrate worker-exit --instance inst-1'),
        details: { state: 'unproved' },
      },
    });
    expect(await records()).toMatchObject([{ stoppedAt: null }]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toEqual(claim);

    // The named command ends the block.
    const { markWorkerExited } = await import('../worker-records.js');
    await markWorkerExited({ instanceId: 'inst-1' }, undefined, env.tempDir);
    expect(await start()).toMatchObject({ success: true });
  });

  it.skipIf(process.platform === 'win32')(
    'does not take a worker for gone while its process group lives',
    async () => {
      const { assessWorkerProcess } = await import('../worker-records.js');
      await endChild();
      // The leader ends at once and leaves a child in its group.
      worker.child = spawn('/bin/sh', ['-c', 'sleep 60 & exit 0'], {
        detached: true,
        stdio: 'ignore',
      });
      const pid = worker.child.pid ?? 0;
      await new Promise((resolve) => worker.child?.once('exit', resolve));
      try {
        await start();
        const [record] = await records();
        if (!record) throw new Error('no record');
        expect(await assessWorkerProcess(record, env.tempDir)).toBe('unproved');
        expect(await start()).toMatchObject({ error: { details: { state: 'unproved' } } });
      } finally {
        process.kill(-pid, 'SIGKILL');
      }
    },
  );

  it('refuses a start while the session of the ended worker is in use again', async () => {
    await start();
    const [record] = await records();
    const { markWorkerExited } = await import('../worker-records.js');
    await markWorkerExited({ instanceId: 'inst-1' }, undefined, env.tempDir);
    const { getSession } = await import('../../store/session-store.js');
    const session = await getSession(record?.sessionId ?? '', env.tempDir);
    if (!session) throw new Error('no session');
    await env.accessor.upsertSingleSession({
      ...session,
      status: 'active',
      lastActivity: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(await start()).toMatchObject({
      success: false,
      error: {
        fix: expect.stringContaining(`cleo session end --session ${session.id}`),
        details: { state: 'resumed' },
      },
    });
    expect((await getSession(session.id, env.tempDir))?.status).toBe('active');
  });

  it('has the process on record, with its gate, before the gate opens (T16855)', async () => {
    worker.gate = true;
    let atGate: Awaited<ReturnType<typeof records>> = [];
    let folder = '';
    worker.beforeReturn = async (ctx) => {
      folder = ctx.scratch?.allocate('adapters/spawn-gate', 'pre-exec-barrier') ?? '';
      expect(existsSync(folder)).toBe(true);
      await ctx.onProcessStarted?.(worker.child?.pid ?? 0);
      atGate = await records();
    };
    try {
      expect(await start()).toMatchObject({ success: true });
    } finally {
      worker.gate = false;
    }
    expect(atGate).toMatchObject([
      { pid: worker.child?.pid, starter: { pid: process.pid, gateDir: folder } },
    ]);
    // The start is over: nothing of it is left to repair.
    expect((await records())[0]?.starter).toBeUndefined();
    expect(existsSync(folder)).toBe(false);
  });

  it('starts without a gate when its folder cannot be made (T16855)', async () => {
    worker.gate = true;
    const paths = await import('../../paths.js');
    vi.spyOn(paths, 'allocateScratch').mockImplementation(() => {
      throw new Error('EROFS: read-only file system');
    });
    let gated = true;
    worker.beforeReturn = async (ctx) => {
      gated = ctx.onProcessStarted !== undefined;
    };
    try {
      expect(await start()).toMatchObject({ success: true });
    } finally {
      worker.gate = false;
    }
    expect(gated).toBe(false);
  });

  it('starts no worker of the runner that cannot be recorded (T16849)', async () => {
    worker.gate = true;
    let ran = false;
    worker.beforeReturn = async () => {
      ran = true;
    };
    const { getDb } = await import('../../store/sqlite.js');
    (await getDb(env.tempDir)).run(
      "CREATE TRIGGER no_worker_rows BEFORE INSERT ON tasks_agent_instances BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    try {
      expect(
        await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
          autoComplete: false,
          byRunner: new Date().toISOString(),
        }),
      ).toMatchObject({ success: false });
    } finally {
      worker.gate = false;
    }
    expect(ran).toBe(false);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
  });

  it('waits for the running worker when the caller asks for it', async () => {
    await start();
    const first = worker.child;
    const waited: string[] = [];
    setTimeout(() => first?.kill('SIGKILL'), 300);
    worker.child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      stdio: 'ignore',
    });
    const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
    const second = await orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, {
      autoComplete: false,
      waitForWorker: { onWait: (w) => waited.push(w.instanceId) },
    });
    expect(second).toMatchObject({ success: true });
    expect(waited).toEqual(['inst-1']);
    expect(await records()).toHaveLength(2);
  });

  it('takes a reused process number for a worker that is gone', async () => {
    const { assessWorkerProcess } = await import('../worker-records.js');
    await start();
    const [record] = await records();
    if (!record) throw new Error('no record');
    expect(await assessWorkerProcess(record, env.tempDir)).toBe('running');
    const other = record.processStartedAt?.replace(/\d(?=\D*$)/, (d) =>
      String((Number(d) + 1) % 10),
    );
    expect(await assessWorkerProcess({ ...record, processStartedAt: other }, env.tempDir)).toBe(
      'gone',
    );
    expect(await assessWorkerProcess(record, env.tempDir, () => false)).toBe('gone');
  });

  const dist = (file: string) => fileURLToPath(new URL(`../../../dist/${file}`, import.meta.url));
  it.skipIf(!existsSync(dist('orchestrate/worker-records.js')))(
    'stores one record when two processes reserve the task at once',
    async () => {
      const script = `(async () => {
        const mod = await import(require('node:url').pathToFileURL(process.env.RECORDS_DIST).href);
        await mod.listWorkerRecords(process.env.PROJECT_ROOT);
        await waitForGo();
        try {
          await mod.recordWorker({
            taskId: 'T001', instanceId: 'race-' + process.pid, agentId: 'worker-T001',
            provider: 'fake-provider', pid: null, pgid: null,
            worktree: process.env.PROJECT_ROOT, leadMailbox: null, sessionId: null,
          }, process.env.PROJECT_ROOT);
          process.stdout.write('stored');
        } catch (err) {
          process.stdout.write(err.message);
        }
        process.exit(0);
      })();`;
      const child = {
        script,
        env: {
          ...process.env,
          PROJECT_ROOT: env.tempDir,
          RECORDS_DIST: dist('orchestrate/worker-records.js'),
        },
      };
      const answers = await runRacingChildren([child, child], join(env.tempDir, 'race'));
      expect(answers.filter((a) => a === 'stored')).toHaveLength(1);
      expect(answers.find((a) => a !== 'stored')).toContain('Refusing to start T001');
      expect(await records()).toHaveLength(1);
    },
  );
});

describe('worker exit paths fire SubagentStop exactly once (T14359)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Worker task', status: 'active', priority: 'medium' },
    ]);
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** Store one open worker record whose pid the tests declare dead. */
  async function setup() {
    const { hooks } = await import('../../hooks/registry.js');
    const spy = vi.spyOn(hooks, 'dispatch');
    const mod = await import('../worker-records.js');
    await mod.recordWorker(
      {
        taskId: 'T001',
        instanceId: 'inst-9',
        agentId: 'worker-T001',
        provider: 'fake-provider',
        pid: 999_999,
        pgid: 999_999,
        worktree: env.tempDir,
        leadMailbox: null,
        sessionId: 'ses_20261109000002_bbbbbb',
      },
      env.tempDir,
    );
    return { spy, mod, dead: () => false };
  }

  it('a worker that closes its own task can still store its report, and its exit keeps it (T16366)', async () => {
    const { spy, mod, dead } = await setup();
    const session = 'ses_20261109000002_bbbbbb';
    await env.accessor.upsertSingleSession({
      id: session,
      name: 'worker',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
    });
    expect(await setSessionSpawnedBy(session, SES_A, env.tempDir)).toBe(true);
    vi.stubEnv('CLEO_SESSION_ID', session);
    await env.accessor.updateTaskFields('T001', { status: 'done', pipelineStage: 'contribution' });
    const { endTaskWorker } = await import('../worker-finish.js');
    await endTaskWorker('T001', env.tempDir, { leaseProcesses: () => [] });
    expect(stopCalls(spy)).toHaveLength(0);
    expect(await checkedEnvSessionId(env.tempDir)).toBe(session);

    const report = { conclusion: 'done', blocker: null, proof: [{ artifact: 'abc1234' }] };
    const recordedAt = new Date().toISOString();
    expect(
      await mod.saveWorkerResult(
        session,
        { status: 'complete', source: 'report', recordedAt, report },
        env.tempDir,
        ['T001'],
      ),
    ).toMatchObject({ kind: 'saved', stored: true });
    expect(await mod.reconcileWorkerExits(env.tempDir, dead)).toMatchObject([
      { exitStatus: 'complete', result: { source: 'report', report } },
    ]);
    expect(stopCalls(spy)).toHaveLength(1);
  });

  it('a task closed by the lead ends its worker after the wait, or never once it is reopened (T16366)', async () => {
    const { spy, mod } = await setup();
    const { endDueWorkers, endTaskWorker } = await import('../worker-finish.js');
    const started = Date.now();
    const signals: number[] = [];
    let clock = started;
    const deps = {
      leaseProcesses: () => [],
      processStartMs: () => started,
      isCallerOrAncestor: () => false,
      callerSession: () => 'ses_lead',
      signal: (target: number) => signals.push(target) > 0,
      now: () => clock,
    };
    const due = async () => (await mod.listWorkerRecords(env.tempDir))[0]?.endDueAt;

    await env.accessor.updateTaskFields('T001', { status: 'done', pipelineStage: 'contribution' });
    await endTaskWorker('T001', env.tempDir, deps);
    expect(signals).toEqual([]);
    expect(stopCalls(spy)).toHaveLength(0);
    expect(await due()).toBeDefined();

    await env.accessor.updateTaskFields('T001', {
      status: 'active',
      pipelineStage: 'implementation',
    });
    expect(await endDueWorkers(env.tempDir, 'T001', deps)).toBe(0);
    expect(await due()).toBeUndefined();

    await env.accessor.updateTaskFields('T001', { status: 'done', pipelineStage: 'contribution' });
    await endTaskWorker('T001', env.tempDir, deps);
    expect(await endDueWorkers(env.tempDir, 'T001', deps)).toBe(1);
    clock += 61_000;
    expect(await endDueWorkers(env.tempDir, 'T001', deps)).toBe(0);
    expect(signals).toEqual([-999_999]);
    expect(stopCalls(spy)).toHaveLength(1);
  });

  it('hook then sweep: the worker-exit hook emits, the sweep emits nothing', async () => {
    const { spy, mod, dead } = await setup();
    const exit = await mod.markWorkerExited({ instanceId: 'inst-9' }, 'complete', env.tempDir);
    expect(exit.emitted).toBe(true);
    expect(await mod.reconcileWorkerExits(env.tempDir, dead)).toHaveLength(0);
    expect(
      (await mod.markWorkerExited({ instanceId: 'inst-9' }, 'complete', env.tempDir)).emitted,
    ).toBe(false);
    const stops = stopCalls(spy);
    expect(stops).toHaveLength(1);
    expect(stops[0]?.[2]).toMatchObject({ status: 'complete', taskId: 'T001' });
  });

  it('a hook with no --status and the task still active records partial, not complete', async () => {
    const { spy, mod } = await setup();
    expect(
      (await mod.markWorkerExited({ instanceId: 'inst-9' }, undefined, env.tempDir)).emitted,
    ).toBe(true);
    expect(stopCalls(spy)[0]?.[2]).toMatchObject({ status: 'partial', taskId: 'T001' });
  });

  it('a hook with no --status records complete once the task is done', async () => {
    const { spy, mod } = await setup();
    await env.accessor.updateTaskFields('T001', { status: 'done', pipelineStage: 'contribution' });
    await mod.markWorkerExited({ instanceId: 'inst-9' }, undefined, env.tempDir);
    expect(stopCalls(spy)[0]?.[2]).toMatchObject({ status: 'complete', taskId: 'T001' });
  });

  it('sweep then hook: the sweep emits, the late hook emits nothing', async () => {
    const { spy, mod, dead } = await setup();
    expect(await mod.reconcileWorkerExits(env.tempDir, dead)).toHaveLength(1);
    const exit = await mod.markWorkerExited(
      { sessionId: 'ses_20261109000002_bbbbbb' },
      'complete',
      env.tempDir,
    );
    expect(exit.emitted).toBe(false);
    expect(exit.record?.stoppedAt).not.toBeNull();
    const stops = stopCalls(spy);
    expect(stops).toHaveLength(1);
    expect(stops[0]?.[2]).toMatchObject({ status: 'partial', taskId: 'T001' });
  });

  describe('final result (T16367)', () => {
    const SESSION = 'ses_20261109000002_bbbbbb';
    const report = (status: string, manifest: string, blocker = 'none') =>
      `Implementation ${status}. manifest:${manifest}\nconclusion: Changed the parser.\nblocker: ${blocker}\nproof: src/parser.ts`;
    const manifest = async (id: string, linked: string[]) => {
      const { pipelineManifestAppend } = await import('../../memory/pipeline-manifest-sqlite.js');
      const appended = await pipelineManifestAppend(
        {
          id,
          file: `${id}.md`,
          title: 'Worker entry',
          date: '2026-11-09',
          status: 'completed',
          agent_type: 'implementation',
          topics: [],
          actionable: false,
          linked_tasks: linked,
        },
        env.tempDir,
      );
      expect(appended.success).toBe(true);
    };
    const store = async (text: string, session: string | null = SESSION) =>
      (await import('../worker-result.js')).storeWorkerResult(session, text, env.tempDir);
    const stored = async () =>
      (await (await import('../worker-records.js')).listWorkerRecords(env.tempDir))[0];

    it('is stored while the worker runs and survives a crash before the stop', async () => {
      const { spy, mod, dead } = await setup();
      const blocked = report('blocked', 'none', 'No access to the registry.');
      expect(await store(blocked)).toMatchObject({ success: true, data: { stored: true } });
      expect(await stored()).toMatchObject({
        stoppedAt: null,
        result: {
          status: 'blocked',
          source: 'report',
          report: { conclusion: 'Changed the parser.', blocker: 'No access to the registry.' },
        },
      });
      expect(stopCalls(spy)).toHaveLength(0);

      expect(await mod.reconcileWorkerExits(env.tempDir, dead)).toHaveLength(1);
      expect(stopCalls(spy)[0]?.[2]).toMatchObject({ status: 'blocked' });
      expect(await stored()).toMatchObject({
        exitStatus: 'blocked',
        result: { status: 'blocked', source: 'report' },
      });
    });

    it('keeps the first report: the same one changes nothing, a different one is refused', async () => {
      await setup();
      await store(report('partial', 'none', 'Tests are red.'));
      const first = await stored();
      expect(await store(report('partial', 'none', 'Tests are red.'))).toMatchObject({
        success: true,
        data: { stored: false },
      });
      expect(await store(report('partial', 'none', 'Something else.'))).toMatchObject({
        success: false,
        error: { code: 'E_WORKER_RESULT_FINAL' },
      });
      expect(await stored()).toEqual(first);
    });

    it('refuses a complete report without its own completed manifest entry', async () => {
      await setup();
      await manifest('entry-other', ['T999']);
      for (const id of ['entry-missing', 'entry-other']) {
        expect(await store(report('complete', id))).toMatchObject({
          success: false,
          error: { code: 'E_WORKER_RESULT_MANIFEST' },
        });
      }
      expect((await stored())?.result).toBeUndefined();

      await manifest('entry-own', ['T001']);
      expect(await store(report('complete', 'entry-own'))).toMatchObject({ success: true });
      expect((await stored())?.result).toMatchObject({
        status: 'complete',
        manifestId: 'entry-own',
      });
    });

    it('refuses a report without proof and a caller without a record', async () => {
      await setup();
      expect(
        await store('Implementation partial. manifest:none\nconclusion: Half.\nblocker: Time.'),
      ).toMatchObject({ success: false, error: { code: 'E_WORKER_REPORT_PROOF' } });
      for (const session of [null, 'ses_20261109000003_cccccc']) {
        expect(await store(report('partial', 'none', 'Time.'), session)).toMatchObject({
          success: false,
          error: { code: 'E_WORKER_RECORD_MISSING' },
        });
      }
      expect((await stored())?.result).toBeUndefined();
    });

    it('derives a result at an end without a report; a late report replaces only that one', async () => {
      const { mod } = await setup();
      await mod.markWorkerExited({ instanceId: 'inst-9' }, undefined, env.tempDir);
      expect((await stored())?.result).toMatchObject({ status: 'partial', source: 'derived' });
      await store(report('blocked', 'none', 'No access.'));
      expect(await stored()).toMatchObject({
        exitStatus: 'blocked',
        result: { status: 'blocked', source: 'report' },
      });
      expect(await store(report('partial', 'none', 'Other.'))).toMatchObject({ success: false });
    });

    it('is kept when the worker reports before the spawn call returns', async () => {
      const { mod } = await setup();
      const record = await stored();
      if (!record) throw new Error('no record');
      await store(report('partial', 'none', 'Time.'));
      await mod.settleWorkerAtSpawn(
        record,
        { instanceId: 'inst-9', running: true, stopStatus: 'partial' },
        env.tempDir,
      );
      expect((await stored())?.result).toMatchObject({ status: 'partial', source: 'report' });
    });

    it('is not derived for a worker that still runs and only cannot be watched', async () => {
      const { mod } = await setup();
      const record = await stored();
      if (!record) throw new Error('no record');
      await mod.settleWorkerAtSpawn(
        record,
        { instanceId: 'foreign-id', running: true, stopStatus: 'partial' },
        env.tempDir,
      );
      const closed = await stored();
      expect(closed?.stoppedAt).not.toBeNull();
      expect(closed?.result).toBeUndefined();
      expect(await store(report('blocked', 'none', 'No access.'))).toMatchObject({ success: true });
      expect((await stored())?.result).toMatchObject({ status: 'blocked' });
    });
  });
});
