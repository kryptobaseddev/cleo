/**
 * Persistent and ephemeral agents (T16374): who names a role, what the record keeps, what is listed.
 *
 * @task T16374
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { setSessionSpawnedBy } from '../../store/session-store.js';
import { refuseNamedRole } from '../named-role.js';
import { orchestrateStatus } from '../query-ops.js';
import { listWorkerRecords, markWorkerExited, recordWorker } from '../worker-records.js';

const LEAD = 'ses_20261229000001_aaaaaa';

describe('persistent and ephemeral agents (T16374)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CLEO_AGENT_ROLE', 'CLEO_AGENT_ID'])
      vi.stubEnv(key, undefined);
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Epic', status: 'active', priority: 'medium', type: 'epic' },
      { id: 'T002', title: 'One', status: 'active', priority: 'medium', parentId: 'T001' },
      { id: 'T003', title: 'Two', status: 'active', priority: 'medium', parentId: 'T001' },
    ]);
    // An orchestrator is a session that has spawned one.
    for (const id of [LEAD, 'ses_20261229000002_bbbbbb'])
      await env.accessor.upsertSingleSession({
        id,
        name: id,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
      });
    expect(await setSessionSpawnedBy('ses_20261229000002_bbbbbb', LEAD, env.tempDir)).toBe(true);
    vi.stubEnv('CLEO_SESSION_ID', LEAD);
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  const start = (instanceId: string, taskId: string, role?: string) =>
    recordWorker(
      {
        taskId,
        instanceId,
        agentId: `worker-${taskId}`,
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: env.tempDir,
        leadMailbox: null,
        sessionId: null,
        ...(role ? { kind: 'persistent' as const, role } : {}),
      },
      env.tempDir,
    );
  const end = (instanceId: string) => markWorkerExited({ instanceId }, undefined, env.tempDir);
  const status = async (id?: string) => {
    const result = await orchestrateStatus(id, env.tempDir);
    if (!result.success) throw new Error(result.error.message);
    return result.data as {
      workers: { instanceId: string; result?: { status: string } }[];
      finishedWorkers?: { count: number };
    };
  };
  const listed = async (id?: string) => (await status(id)).workers.map((w) => w.instanceId).sort();

  it('lets an orchestrator name a role, and a worker not', async () => {
    expect(await refuseNamedRole(env.tempDir, 'docs')).toBeNull();
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    expect(await refuseNamedRole(env.tempDir, 'docs')).toMatchObject({
      success: false,
      error: { code: 'E_AGENT_ROLE_NOT_ALLOWED', details: { reason: 'worker' } },
    });
  });

  it.each([
    'lead',
    'orchestrator',
    'owner',
    'worker',
    't123',
    't123-2',
    'Docs',
    'a b',
    '-x',
    'x-',
  ])('refuses %s as a role name', async (role) => {
    expect(await refuseNamedRole(env.tempDir, role)).toMatchObject({
      error: { code: 'E_INVALID_INPUT' },
    });
  });

  it('runs a role once at a time, and again after it ended', async () => {
    await start('docs-1', 'T002', 'docs');
    expect(await refuseNamedRole(env.tempDir, 'docs')).toMatchObject({
      error: { code: 'E_AGENT_ROLE_RUNNING', details: { taskId: 'T002' } },
    });
    expect(await refuseNamedRole(env.tempDir, 'release')).toBeNull();
    await end('docs-1');
    expect(await refuseNamedRole(env.tempDir, 'docs')).toBeNull();
  });

  it('records a worker as ephemeral unless a role was named', async () => {
    await start('one', 'T002');
    await start('docs-1', 'T003', 'docs');
    const kinds = (await listWorkerRecords(env.tempDir)).map((w) => [w.instanceId, w.kind, w.role]);
    expect(kinds.sort()).toEqual([
      ['docs-1', 'persistent', 'docs'],
      ['one', 'ephemeral', 'worker'],
    ]);
  });

  it('drops a finished worker from the lists and finds it by its task, with its result', async () => {
    await start('one', 'T002');
    await start('two', 'T003');
    expect(await listed()).toEqual(['one', 'two']);
    await end('one');
    expect(await listed()).toEqual(['two']);
    expect(await status('T001')).toMatchObject({ finishedWorkers: { count: 1 } });
    expect(await listed('T001')).toEqual(['two']);
    expect((await status('T002')).workers).toMatchObject([
      { instanceId: 'one', result: { source: 'derived' } },
    ]);
  });

  it('keeps the last run of a persistent role listed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    await start('docs-1', 'T002', 'docs');
    await end('docs-1');
    expect(await listed()).toEqual(['docs-1']);
    vi.setSystemTime(Date.now() + 1000);
    await start('docs-2', 'T003', 'docs');
    vi.useRealTimers();
    expect(await listed()).toEqual(['docs-2']);
  });
});
