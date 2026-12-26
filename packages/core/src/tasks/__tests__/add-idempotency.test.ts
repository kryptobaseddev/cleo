/**
 * A retried `cleo add` returns the existing task instead of creating a
 * duplicate (T14871): an explicit idempotency key, stored with the row, and a
 * keyless same-session retry window.
 *
 * @task T14871
 */

import type { Task } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CleoError } from '../../errors.js';
import {
  bindTestSession,
  createTestDb,
  type TestDbEnv,
} from '../../store/__tests__/test-db-helper.js';
import { getNativeTasksDb, resetDbState } from '../../store/sqlite.js';
import { ADD_RETRY_WINDOW_SECONDS, addTask, findRetriedAdd } from '../add.js';
import { addTaskWithSessionScope } from '../session-scope.js';

vi.mock('../../store/agent-registry-accessor.js', () => ({
  listRegisteredAgentNames: async () => ['codex-2'],
}));

const T0 = new Date('2026-12-01T12:00:00.000Z');

describe('findRetriedAdd', () => {
  const now = T0.getTime();
  const task = (over: Partial<Task>): Task =>
    ({
      id: 'T1',
      title: 'Fix login timeout',
      parentId: 'E1',
      createdAt: new Date(now - 120_000).toISOString(),
      provenance: { createdBy: null, modifiedBy: null, sessionId: 'ses_a' },
      ...over,
    }) as Task;

  it('matches the same normalized title, parent and session inside the window', () => {
    const prior = task({ title: '  fix   LOGIN timeout ' });
    expect(findRetriedAdd('Fix login timeout', 'E1', 'ses_a', [prior], 600, now)).toBe(prior);
  });

  it('returns the newest match', () => {
    const older = task({ id: 'T1', createdAt: new Date(now - 300_000).toISOString() });
    const newer = task({ id: 'T2', createdAt: new Date(now - 30_000).toISOString() });
    expect(findRetriedAdd('Fix login timeout', 'E1', 'ses_a', [older, newer], 600, now)?.id).toBe(
      'T2',
    );
  });

  it('ignores another session, another parent, another title and anything past the window', () => {
    const candidates = [
      task({ id: 'S', provenance: { createdBy: null, modifiedBy: null, sessionId: 'ses_b' } }),
      task({ id: 'P', parentId: 'E2' }),
      task({ id: 'N', title: 'Fix login timeout again' }),
      task({ id: 'O', createdAt: new Date(now - 601_000).toISOString() }),
      task({ id: 'U', provenance: undefined }),
    ];
    expect(findRetriedAdd('Fix login timeout', 'E1', 'ses_a', candidates, 600, now)).toBeNull();
  });
});

describe('addTask idempotency (integration)', () => {
  let env: TestDbEnv;
  let sagaId: string;
  let epicId: string;

  beforeEach(async () => {
    env = await createTestDb();
    process.env['CLEO_DIR'] = env.cleoDir;
    await bindTestSession(env, 'ses_first');
    const saga = await addTask(
      { title: 'Retry saga', description: 'Container for retry tests', type: 'saga' },
      env.tempDir,
      env.accessor,
    );
    sagaId = saga.task.id;
    const epic = await addTask(
      {
        title: 'Retry epic',
        description: 'Holds the retried tasks',
        type: 'epic',
        parentId: sagaId,
      },
      env.tempDir,
      env.accessor,
    );
    epicId = epic.task.id;
  });

  afterEach(async () => {
    delete process.env['CLEO_DIR'];
    resetDbState();
    await env.cleanup();
  });

  const children = async (): Promise<Task[]> =>
    (await env.accessor.queryTasks({ parentId: epicId })).tasks;

  /** Move a task's creation time `seconds` into the past, as if filed then. */
  const backdate = (taskId: string | undefined, seconds: number): void => {
    const createdAt = new Date(Date.now() - seconds * 1000).toISOString();
    getNativeTasksDb(env.tempDir)!
      .prepare('UPDATE tasks_tasks SET created_at = ? WHERE id = ?')
      .run(createdAt, taskId ?? '');
  };

  it('same key twice creates one task; the retry returns it and says nothing was created', async () => {
    const first = await addTaskWithSessionScope(env.tempDir, {
      title: 'Keyed retry task',
      description: 'First attempt',
      parent: epicId,
      idempotencyKey: 'retry-key-1',
    });
    expect(first.success).toBe(true);
    const createdId = first.data?.task.id;
    expect(first.data?.idempotent).toBeUndefined();

    // A fresh store handle, as after a crash: the key must come from the row.
    resetDbState();
    const retry = await addTaskWithSessionScope(env.tempDir, {
      title: 'Keyed retry task',
      description: 'First attempt',
      parent: epicId,
      idempotencyKey: '  retry-key-1  ',
    });

    expect(retry.success).toBe(true);
    expect(retry.data?.task.id).toBe(createdId);
    expect(retry.data?.duplicate).toBe(true);
    expect(retry.data?.idempotent).toMatchObject({
      matched: 'key',
      key: 'retry-key-1',
      existingId: createdId,
      createdAt: first.data?.task.createdAt,
    });
    expect(retry.data?.warnings).toContain(
      `Task ${createdId} already exists for this idempotency key; nothing created`,
    );
    expect((await children()).map((t) => t.id)).toEqual([createdId]);
  });

  it('a key reused for a different title is refused with E_IDEMPOTENCY_KEY_REUSED', async () => {
    const first = await addTask(
      {
        title: 'Original keyed task',
        description: 'Owns the key',
        parentId: epicId,
        idempotencyKey: 'shared-key',
      },
      env.tempDir,
      env.accessor,
    );

    const reuse = addTask(
      {
        title: 'Completely different work',
        description: 'Must not get the original back',
        parentId: epicId,
        idempotencyKey: 'shared-key',
      },
      env.tempDir,
      env.accessor,
    );
    await expect(reuse).rejects.toBeInstanceOf(CleoError);
    await expect(reuse).rejects.toMatchObject({
      codeName: 'E_IDEMPOTENCY_KEY_REUSED',
      fix: expect.stringContaining(`cleo show ${first.task.id}`),
    });
    expect((await children()).map((t) => t.id)).toEqual([first.task.id]);
  });

  it('without a key, the same title, parent and session within the window returns the existing task', async () => {
    const first = await addTaskWithSessionScope(env.tempDir, {
      title: 'Window retry task',
      description: 'Timed out on the client',
      parent: epicId,
    });
    expect(first.success).toBe(true);

    // Filed five minutes ago: past the old 60-second guard, inside the retry window.
    backdate(first.data?.task.id, 5 * 60);
    const retry = await addTaskWithSessionScope(env.tempDir, {
      title: 'Window retry task',
      description: 'Timed out on the client',
      parent: epicId,
    });

    expect(retry.success).toBe(true);
    expect(retry.data?.task.id).toBe(first.data?.task.id);
    expect(retry.data?.duplicateOf).toMatchObject({
      matched: 'window',
      existingId: first.data?.task.id,
      windowSeconds: ADD_RETRY_WINDOW_SECONDS,
    });
    expect(retry.data?.duplicateOf?.note).toContain('--force-duplicate');
    expect(await children()).toHaveLength(1);
  });

  it('a window retry keeps the agent-name warning beside its note (T14921)', async () => {
    const input = {
      title: 'codex-2: window retry with a lane title',
      description: 'Timed out on the client',
      parent: epicId,
    };
    const first = await addTaskWithSessionScope(env.tempDir, input);
    expect(first.success).toBe(true);
    backdate(first.data?.task.id, 5 * 60);

    const retry = await addTaskWithSessionScope(env.tempDir, input);
    expect(retry.data?.task.id).toBe(first.data?.task.id);
    expect(retry.data?.warnings?.some((w) => w.includes("agent name 'codex-2'"))).toBe(true);
    expect(retry.data?.warnings).toContain(retry.data?.duplicateOf?.note);
  });

  it('--force-duplicate still creates inside the window', async () => {
    const first = await addTaskWithSessionScope(env.tempDir, {
      title: 'Forced twin task',
      description: 'Deliberate twin',
      parent: epicId,
    });
    const forced = await addTaskWithSessionScope(env.tempDir, {
      title: 'Forced twin task',
      description: 'Deliberate twin',
      parent: epicId,
      forceDuplicate: true,
    });
    expect(forced.success).toBe(true);
    expect(forced.data?.task.id).not.toBe(first.data?.task.id);
    expect(forced.data?.duplicateOf).toBeUndefined();
    expect(await children()).toHaveLength(2);
  });

  it('another session, or a retry after the window, is not matched by the window', async () => {
    const first = await addTaskWithSessionScope(env.tempDir, {
      title: 'Shared title task',
      description: 'Filed by the first session',
      parent: epicId,
    });
    expect(first.success).toBe(true);
    // Two minutes old: outside the 60-second guard, inside the retry window.
    backdate(first.data?.task.id, 2 * 60);

    await bindTestSession(env, 'ses_second');
    const otherSession = await addTaskWithSessionScope(env.tempDir, {
      title: 'Shared title task',
      description: 'Filed by the first session',
      parent: epicId,
    });
    expect(otherSession.success).toBe(true);
    expect(otherSession.data?.duplicateOf).toBeUndefined();
    expect(otherSession.data?.task.id).not.toBe(first.data?.task.id);
    backdate(otherSession.data?.task.id, 2 * 60);

    await bindTestSession(env, 'ses_first');
    backdate(first.data?.task.id, ADD_RETRY_WINDOW_SECONDS + 60);
    const late = await addTaskWithSessionScope(env.tempDir, {
      title: 'Shared title task',
      description: 'Filed by the first session',
      parent: epicId,
    });
    expect(late.success).toBe(true);
    expect(late.data?.duplicateOf).toBeUndefined();
    expect(late.data?.task.id).not.toBe(first.data?.task.id);
    expect(await children()).toHaveLength(3);
  });
});
