/**
 * A session that lost its claim cannot finish the task or change its status (T16850).
 * Runs the real tasks handler on a real store.
 */

import { OWNER_SESSION_MARK } from '@cleocode/core/security/owner-override-auth';
import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '@cleocode/core/store/__tests__/test-db-helper';
import { createSession } from '@cleocode/core/store/session-store';
import { getNativeTasksDb } from '@cleocode/core/store/sqlite';
import { claimSpawnedTask } from '@cleocode/core/task-work';
import { taskComplete } from '@cleocode/core/tasks/complete';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TasksHandler } from '../tasks.js';

const A = 'ses_20270101000001_aaaaaa';
const B = 'ses_20270101000002_bbbbbb';
const LEAD = 'ses_20270101000003_cccccc';

describe('claim fence on a session command (T16850)', () => {
  let env: TestDbEnv;
  const tasks = new TasksHandler();

  const as = (session: string | undefined) => vi.stubEnv('CLEO_SESSION_ID', session);
  const run = (operation: string, params: Record<string, unknown>) =>
    tasks.mutate(operation, { taskId: 'T002', ...params });
  const status = async (id = 'T002') => (await env.accessor.loadSingleTask(id))?.status;
  const expire = () =>
    env.accessor.updateTaskFields('T002', { leaseExpiresAt: '2000-01-01T00:00:00.000Z' });
  /** A claims the task, its lease runs out, and B takes it over. */
  const takeOver = async () => {
    as(A);
    expect((await run('claim', {})).success).toBe(true);
    await expire();
    as(B);
    expect((await run('claim', { takeOver: true })).success).toBe(true);
  };

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_DIR', env.cleoDir);
    vi.stubEnv('CLEO_ROOT', env.tempDir);
    for (const name of ['CLEO_AGENT_ID', 'CLEO_AGENT_ROLE', 'CLAUDE_CODE_SESSION_ID'])
      vi.stubEnv(name, undefined);
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Epic', type: 'epic', status: 'pending' },
      { id: 'T002', title: 'Work', type: 'task', status: 'pending', parentId: 'T001' },
    ]);
    for (const id of [A, B, LEAD])
      await createSession(
        {
          id,
          name: id,
          status: 'active',
          scope: { type: 'global' },
          taskWork: { taskId: null, setAt: null },
          startedAt: new Date().toISOString(),
          agentHandle: `agent-${id.slice(-6)}`,
        },
        env.tempDir,
      );
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  it('refuses the worker whose claim was taken over, and names the holder and the next step', async () => {
    await takeOver();
    as(A);
    for (const [operation, params] of [
      ['complete', {}],
      ['update', { status: 'blocked' }],
      ['cancel', { reason: 'not mine any more' }],
      ['delete', {}],
      ['bulk-move', { taskIds: ['T002'], status: 'pending' }],
    ] as const) {
      const { success, error } = await run(operation, params);
      expect([operation, success, error?.code]).toEqual([operation, false, 'E_TASK_CLAIMED']);
      expect(error?.message).toContain(B);
      expect(error?.fix).toContain('cleo unclaim T002');
      expect(JSON.stringify(error)).not.toContain('force');
      expect(await status()).toBe('active');
    }
    expect((await run('update', { notes: 'what I found so far' })).success).toBe(true);
  });

  it('lets the holder go on, and everybody once the claim is over', async () => {
    await takeOver();
    expect((await run('update', { status: 'blocked' })).success).toBe(true);
    expect((await run('update', { status: 'pending' })).success).toBe(true);
    await expire();
    as(A);
    expect((await run('update', { status: 'blocked' })).success).toBe(true);
  });

  it('lets the lead that spawned the holder, a declared lead and the owner through', async () => {
    as(LEAD);
    await claimSpawnedTask(env.tempDir, 'T002', { sessionId: B, agentId: 'agent-bbbbbb' });
    expect((await run('update', { status: 'blocked' })).success).toBe(true);

    as(A);
    expect((await run('update', { status: 'pending' })).error?.code).toBe('E_TASK_CLAIMED');
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    expect((await run('update', { status: 'pending' })).success).toBe(true);
    vi.stubEnv('CLEO_AGENT_ROLE', undefined);
    expect((await run('update', { status: 'blocked' })).error?.code).toBe('E_TASK_CLAIMED');
    // Only a real terminal may set the mark, so the test writes it.
    getNativeTasksDb(env.tempDir)
      ?.prepare('UPDATE tasks_sessions SET owner_auth_token = ? WHERE id = ?')
      .run(OWNER_SESSION_MARK, A);
    expect((await run('update', { status: 'pending' })).success).toBe(true);
  });

  it('tells a person without a session how to act as the owner', async () => {
    await takeOver();
    as(undefined);
    const { error } = await run('update', { status: 'blocked' });
    expect(error?.code).toBe('E_TASK_CLAIMED');
    expect(error?.fix).toContain('cleo session start --owner');
  });

  it('leaves the merge sweep and the automatic close of the parent alone', async () => {
    await takeOver();
    // B also holds the parent; the sweep runs as A and closes both.
    expect((await tasks.mutate('claim', { taskId: 'T001' })).success).toBe(true);
    as(A);
    const swept = await taskComplete(env.tempDir, 'T002', { prNumber: 1 });
    expect(swept.success).toBe(true);
    expect([await status(), await status('T001')]).toEqual(['done', 'done']);
  });
});
