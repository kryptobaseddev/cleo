/**
 * A new start after a worker that died with unsaved work in its worktree (T16853).
 *
 * Real store, real git repository, real worktree and real processes; only the provider surface is
 * stubbed, as in worker-records.test.ts.
 *
 * @task T16853
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CLEOSpawnAdapter, CLEOSpawnContext, SpawnResult } from '@cleocode/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';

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
    /** Where the last start put the worker. */
    workingDirectory?: string;
    /** Run before spawn returns, e.g. a worker exit hook firing at once. */
    beforeReturn: ((ctx: CLEOSpawnContext) => Promise<void>) | null;
  } = { child: null, noPid: false, beforeReturn: null };
  const adapter: CLEOSpawnAdapter = {
    id: 'fake-adapter',
    providerId: 'fake-provider',
    canSpawn: async () => true,
    spawn: async (ctx: CLEOSpawnContext): Promise<SpawnResult> => {
      const pid = state.child?.pid;
      state.workingDirectory = ctx.workingDirectory;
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

let env: TestDbEnv;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
  });
const child = () =>
  spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });

beforeEach(async () => {
  vi.stubEnv('CLEO_ROOT', undefined);
  vi.stubEnv('CLEO_DIR', undefined);
  env = await createTestDb();
  await seedTasks(env.accessor, [
    { id: 'T001', title: 'Spawned', status: 'pending', priority: 'medium' },
  ]);
  git(env.tempDir, 'init', '-q', '-b', 'main');
  writeFileSync(join(env.tempDir, 'kept.txt'), 'committed\n');
  git(env.tempDir, 'add', 'kept.txt');
  git(env.tempDir, 'commit', '-q', '-m', 'first');
  worker.child = child();
});

afterEach(async () => {
  worker.child?.kill('SIGKILL');
  await env.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('keeps the unsaved work of the dead worker', async () => {
  const { orchestrateSpawnExecute } = await import('../spawn-ops.js');
  const start = () =>
    orchestrateSpawnExecute('T001', undefined, undefined, env.tempDir, 0, { autoComplete: false });

  const first = await start();
  expect(first, JSON.stringify(first)).toMatchObject({ success: true });
  const worktree = worker.workingDirectory ?? '';
  expect(worktree).not.toBe(env.tempDir);
  writeFileSync(join(worktree, 'kept.txt'), 'changed and not committed\n');
  writeFileSync(join(worktree, 'new.txt'), 'never added\n');
  const exited = new Promise((resolve) => worker.child?.once('exit', resolve));
  worker.child?.kill('SIGKILL');
  await exited;
  worker.child = child();

  const second = await start();
  expect(second, JSON.stringify(second)).toMatchObject({ success: true });
  expect(worker.workingDirectory).toBe(worktree);
  expect(readFileSync(join(worktree, 'kept.txt'), 'utf8')).toBe('changed and not committed\n');
  expect(existsSync(join(worktree, 'new.txt'))).toBe(true);
  const { listWorkerRecords } = await import('../worker-records.js');
  const attempts = (await listWorkerRecords(env.tempDir)).map((r) => r.attempt);
  expect(attempts.sort()).toEqual([1, 2]);
});
