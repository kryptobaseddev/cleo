import type { TaskV1StoredResult } from '@cleocode/contracts/task-v1.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getNativeTasksDb } from '../sqlite.js';
import { createTaskV1ReplayStore } from '../task-operation-results.js';
import { createTestDb, type TestDbEnv } from './test-db-helper.js';

function storedResult(over: Partial<TaskV1StoredResult> = {}): TaskV1StoredResult {
  return {
    key: ['task/v1', 'key-a', 'worker@host-a', 'proj-a', 'T100', '1'].join('\0'),
    fingerprint: 'fingerprint-a',
    grantJti: 'grant-jti-a',
    result: {
      body: 'CLEO claim applied',
      metadata: {
        task: {
          v: 'task/v1',
          op: 'claim',
          stage: 'applied',
          task: 'T100',
          seq: 1,
          epoch: 1,
        },
      },
      subject: 'task/T100/claim/applied',
      kind: 'status',
      needsReply: false,
      idempotencyKey: 'result-key',
    },
    expiresAt: '2099-01-01T00:00:00.000Z',
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    ...over,
  };
}

describe('task/v1 durable operation results', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('round-trips a result and rejects a conflicting fingerprint', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    const stored = storedResult();
    const columns = getNativeTasksDb(env.tempDir)
      ?.prepare('PRAGMA table_info(tasks_task_operation_results)')
      .all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain('grant_jti');
    const indexes = getNativeTasksDb(env.tempDir)
      ?.prepare('PRAGMA index_list(tasks_task_operation_results)')
      .all() as Array<{ name: string }>;
    expect(indexes.map((index) => index.name).sort()).toEqual(
      [
        'idx_tasks_task_operation_results_expires_at',
        'sqlite_autoindex_tasks_task_operation_results_1',
        'uq_tasks_task_operation_results_grant_jti',
        'uq_tasks_task_operation_results_uid',
      ].sort(),
    );
    await store.put(stored);
    expect(await store.get(stored.key)).toEqual({
      fingerprint: stored.fingerprint,
      result: stored.result,
    });
    await expect(store.put({ ...stored, fingerprint: 'fingerprint-b' })).rejects.toMatchObject({
      code: 23,
    });
    expect((await store.get(stored.key))?.fingerprint).toBe(stored.fingerprint);
    expect(await store.getByGrantJti(stored.grantJti)).toEqual({
      key: stored.key,
      fingerprint: stored.fingerprint,
    });
    await expect(
      store.put({ ...stored, key: 'another-operation', fingerprint: 'fingerprint-c' }),
    ).rejects.toMatchObject({ code: 23, codeName: 'E_TASK_AUTHORIZATION_REQUIRED' });
  });

  it('reserves a pending grant once before its final result exists', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    const stored = storedResult();
    expect(await store.begin(stored)).toBe('started');
    expect(await store.begin(stored)).toBe('exists');
    expect(await store.getByGrantJti(stored.grantJti)).toEqual({
      key: stored.key,
      fingerprint: stored.fingerprint,
    });
    await store.put(stored);
    expect((await store.get(stored.key))?.result).toEqual(stored.result);
  });

  it('does not return an expired result', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    const stored = storedResult({ expiresAt: '2000-01-01T00:00:00.000Z' });
    await store.put(stored);
    expect(await store.get(stored.key)).toBeNull();
  });
});
