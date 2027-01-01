/**
 * Tests for startTask dependency enforcement.
 * @task T5069
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BOUND_TEST_SESSION_ID,
  bindTestSession,
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import type { DataAccessor } from '../../store/data-accessor.js';
import { archiveTasks } from '../../tasks/archive.js';
import { taskClaim } from '../../tasks/engine-wrap-ops.js';
import { assertTaskStartable, currentTask, startTask } from '../index.js';

describe('startTask dependency enforcement', () => {
  let env: TestDbEnv;
  let accessor: DataAccessor;

  beforeEach(async () => {
    env = await createTestDb();
    // T12501: focus writes need a bound session.
    await bindTestSession(env);
    accessor = env.accessor;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await env.cleanup();
  });

  it('refuses to start a task with unresolved dependencies', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Blocker',
        status: 'pending',
        priority: 'medium',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T002',
        title: 'Blocked task',
        status: 'pending',
        priority: 'medium',
        depends: ['T001'],
        createdAt: new Date().toISOString(),
      },
    ]);

    await expect(startTask('T002', env.tempDir, accessor)).rejects.toThrow(
      'blocked by unresolved dependencies',
    );
  });

  it('includes blocker IDs in error message', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Blocker A',
        status: 'pending',
        priority: 'medium',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T002',
        title: 'Blocker B',
        status: 'active',
        priority: 'medium',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T003',
        title: 'Blocked',
        status: 'pending',
        priority: 'medium',
        depends: ['T001', 'T002'],
        createdAt: new Date().toISOString(),
      },
    ]);

    await expect(startTask('T003', env.tempDir, accessor)).rejects.toThrow('T001, T002');
    await expect(assertTaskStartable(accessor, 'T003')).rejects.toMatchObject({
      fix: expect.stringContaining('cleo complete T001'),
    });
  });

  it('T16852: start and claim refuse a task that waits and name what it waits for', async () => {
    await seedTasks(accessor, [
      { id: 'T001', status: 'pending' },
      { id: 'T002', status: 'pending', depends: ['T001'] },
      { id: 'T003', status: 'blocked', blockedBy: 'owner decision D77' },
      { id: 'T004', status: 'pending' },
    ]);
    await expect(startTask('T003', env.tempDir, accessor)).rejects.toMatchObject({
      message: expect.stringContaining('owner decision D77'),
      fix: expect.stringMatching(/^Wait for the owner.* cleo ask show D77$/),
    });
    await accessor.updateTaskFields('T004', { status: 'blocked', blockedBy: 'no printer' });
    await expect(startTask('T004', env.tempDir, accessor)).rejects.toMatchObject({
      message: expect.stringContaining('no printer'),
      fix: expect.stringContaining('--clear-blocked-by'),
    });
    await accessor.updateTaskFields('T004', { status: 'pending', blockedBy: null });
    for (const [taskId, waitsFor] of [
      ['T002', 'T001'],
      ['T003', 'owner decision D77'],
    ] as const) {
      const refused = await taskClaim(env.tempDir, { taskId });
      expect(refused).toMatchObject({
        success: false,
        error: { message: expect.stringContaining(waitsFor) },
      });
      expect((await accessor.loadSingleTask(taskId))?.claim).toBeUndefined();
    }
    // A holder keeps its claim while its own task waits.
    expect((await taskClaim(env.tempDir, { taskId: 'T004' })).success).toBe(true);
    await accessor.updateTaskFields('T004', { status: 'blocked' });
    expect((await taskClaim(env.tempDir, { taskId: 'T004', renew: true })).success).toBe(true);
    expect((await taskClaim(env.tempDir, { taskId: 'T004' })).success).toBe(true);
  });

  it('T16852: a waiting task leaves a holder that is gone, and still cannot start', async () => {
    await seedTasks(accessor, [
      { id: 'T001', status: 'pending' },
      { id: 'T002', status: 'pending', depends: ['T001'] },
      { id: 'T003', status: 'blocked', blockedBy: 'no printer' },
    ]);
    for (const taskId of ['T002', 'T003']) {
      expect((await taskClaim(env.tempDir, { taskId, takeOver: true })).success).toBe(false);
      await accessor.updateTaskFields(taskId, {
        claimedBySession: 'ses_20200101000000_dead00',
        leaseExpiresAt: '2000-01-01T00:00:00.000Z',
      });
      const taken = await taskClaim(env.tempDir, { taskId, takeOver: true });
      expect(taken).toMatchObject({ success: true });
      expect((await accessor.loadSingleTask(taskId))?.claim?.sessionId).toBe(BOUND_TEST_SESSION_ID);
      await expect(startTask(taskId, env.tempDir, accessor)).rejects.toThrow('is blocked');
    }
  });

  it('allows starting a task when all dependencies are done', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Done dep',
        status: 'done',
        priority: 'medium',
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      },
      {
        id: 'T002',
        title: 'Ready task',
        status: 'pending',
        priority: 'medium',
        depends: ['T001'],
        createdAt: new Date().toISOString(),
      },
    ]);

    const result = await startTask('T002', env.tempDir, accessor);
    expect(result.taskId).toBe('T002');
    expect(result.taskTitle).toBe('Ready task');
  });

  it('refuses cancelled prerequisites under the shared execution policy', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Cancelled dep',
        status: 'cancelled',
        priority: 'medium',
        createdAt: new Date().toISOString(),
        cancelledAt: new Date().toISOString(),
      },
      {
        id: 'T002',
        title: 'Ready task',
        status: 'pending',
        priority: 'medium',
        depends: ['T001'],
        createdAt: new Date().toISOString(),
      },
    ]);

    await expect(startTask('T002', env.tempDir, accessor)).rejects.toThrow('T001');
    await expect(assertTaskStartable(accessor, 'T002')).rejects.toMatchObject({
      fix: expect.stringContaining('cleo restore task T001'),
    });
  });

  it('diagnoses a missing dependency without recommending completion of a nonexistent task', async () => {
    await seedTasks(accessor, [{ id: 'T001' }, { id: 'T002', depends: ['T001'] }]);
    vi.spyOn(accessor, 'loadTasks').mockResolvedValueOnce([]);
    await expect(assertTaskStartable(accessor, 'T002')).rejects.toMatchObject({
      fix: expect.stringContaining('cleo find "T001" --include-archive'),
    });
  });

  it('requires review of a proposed prerequisite before its work can be accepted', async () => {
    await seedTasks(accessor, [
      { id: 'T001', status: 'proposed' },
      { id: 'T002', depends: ['T001'] },
    ]);
    await expect(assertTaskStartable(accessor, 'T002')).rejects.toMatchObject({
      fix: expect.stringContaining('Review proposed dependency T001'),
    });
  });

  it('allows canonically archived prerequisites omitted by the active listing', async () => {
    await seedTasks(accessor, [
      { id: 'T001', status: 'done' },
      { id: 'T002', depends: ['T001'] },
    ]);
    expect(await archiveTasks({ taskIds: ['T001'] }, env.tempDir, accessor)).toMatchObject({
      archived: ['T001'],
    });
    expect((await accessor.queryTasks({})).tasks.map((task) => task.id)).not.toContain('T001');
    expect(await startTask('T002', env.tempDir, accessor)).toMatchObject({ taskId: 'T002' });
  });

  it('propagates a required dependency read failure before changing focus', async () => {
    await seedTasks(accessor, [
      { id: 'T000' },
      { id: 'T001', status: 'done' },
      { id: 'T002', depends: ['T001'] },
    ]);
    await archiveTasks({ taskIds: ['T001'] }, env.tempDir, accessor);
    await startTask('T000', env.tempDir, accessor);
    const before = await currentTask(env.tempDir, accessor);
    const read = vi.spyOn(accessor, 'loadTasks').mockRejectedValueOnce(new Error('read failed'));
    await expect(startTask('T002', env.tempDir, accessor)).rejects.toThrow('read failed');
    expect(await currentTask(env.tempDir, accessor)).toEqual(before);
    read.mockRestore();
  });

  it('allows starting a task with no dependencies', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'No deps',
        status: 'pending',
        priority: 'medium',
        createdAt: new Date().toISOString(),
      },
    ]);

    const result = await startTask('T001', env.tempDir, accessor);
    expect(result.taskId).toBe('T001');
  });

  it('blocks when only some dependencies are resolved', async () => {
    await seedTasks(accessor, [
      {
        id: 'T001',
        title: 'Done',
        status: 'done',
        priority: 'medium',
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      },
      {
        id: 'T002',
        title: 'Pending',
        status: 'pending',
        priority: 'medium',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'T003',
        title: 'Partially blocked',
        status: 'pending',
        priority: 'medium',
        depends: ['T001', 'T002'],
        createdAt: new Date().toISOString(),
      },
    ]);

    await expect(startTask('T003', env.tempDir, accessor)).rejects.toThrow('T002');
  });
});
