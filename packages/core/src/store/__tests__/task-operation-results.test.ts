import type { TaskV1StoredResult } from '@cleocode/contracts/task-v1.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addBatchTasks } from '../../tasks/add-batch.js';
import { getNativeTasksDb } from '../sqlite.js';
import {
  createTaskV1ReplayStore,
  type TaskV1LedgerEffect,
  withTaskV1LedgerEffect,
} from '../task-operation-results.js';
import { bindTestSession, createTestDb, seedTasks, type TestDbEnv } from './test-db-helper.js';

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
    vi.unstubAllEnvs();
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
        'idx_tasks_task_operation_results_ledger_applied',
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

  it('recovers a canonical dispatch result by envelope id', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    getNativeTasksDb(env.tempDir)
      ?.prepare(
        `INSERT INTO tasks_audit_log
           (id, timestamp, action, task_id, actor, request_id, after_json, success)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'audit-1',
        '2026-12-22T00:00:00.000Z',
        'claim',
        'T100',
        'worker@host-a',
        'envelope-1',
        JSON.stringify({ success: true, data: { taskId: 'T100', applied: true } }),
        1,
      );
    expect(await store.getLedgerResult('envelope-1')).toEqual({
      success: true,
      data: { taskId: 'T100', applied: true },
    });
    expect(await store.getLedgerResult('missing')).toBeNull();
  });

  it('recovers committed effects from claim, task and child ledger state', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    await seedTasks(env.accessor, [
      { id: 'T100', title: 'Parent', status: 'pending', priority: 'medium' },
    ]);
    const effect = (
      op: TaskV1LedgerEffect['task']['op'],
      params: Record<string, unknown>,
    ): TaskV1LedgerEffect => ({
      key: `effect-${op}`,
      task: { v: 'task/v1', op, stage: 'intent', task: 'T100', seq: 1, epoch: 0 },
      actorAddress: 'worker@host-a',
      createdAt: '2026-12-22T00:00:00.000Z',
      params,
    });
    await store.begin(storedResult({ key: 'effect-claim', grantJti: 'effect-claim' }));
    await withTaskV1LedgerEffect('effect-claim', () =>
      env.accessor.claimTask('T100', {
        sessionId: 'ses-a',
        agentId: 'worker@host-a',
        mode: 'acquire',
        expectedEpoch: 0,
      }),
    );
    const claimed = await store.getLedgerResult('missing', effect('claim', { taskId: 'T100' }));
    expect(claimed).toMatchObject({
      success: true,
      data: { claim: { agentId: 'worker@host-a', epoch: 1 } },
    });
    await store.begin(storedResult({ key: 'effect-release', grantJti: 'effect-release' }));
    await withTaskV1LedgerEffect('effect-release', () =>
      env.accessor.unclaimTask('T100', { sessionId: 'ses-a' }),
    );
    expect(
      await store.getLedgerResult('missing', {
        ...effect('release', { taskId: 'T100', expectedEpoch: 1 }),
        task: { ...effect('release', {}).task, epoch: 1 },
      }),
    ).toEqual({ success: true, data: { taskId: 'T100', released: true } });
    await env.accessor.claimTask('T100', {
      sessionId: 'ses-a',
      agentId: 'worker@host-a',
      mode: 'acquire',
      expectedEpoch: 1,
    });
    await bindTestSession(env, 'ses-a');
    await store.begin(storedResult({ key: 'effect-decompose', grantJti: 'effect-decompose' }));
    await withTaskV1LedgerEffect('effect-decompose', () =>
      addBatchTasks(
        {
          tasks: [{ title: 'Exact child', acceptance: [] }],
          defaultParent: 'T100',
          expectedEpoch: 2,
        },
        env.accessor,
        env.tempDir,
      ),
    );
    expect(
      await store.getLedgerResult(
        'missing',
        effect('decompose', {
          defaultParent: 'T100',
          tasks: [{ title: 'Exact child', acceptance: [] }],
          expectedEpoch: 1,
        }),
      ),
    ).toMatchObject({ success: true, data: { tasks: [{ task: { id: 'T101' } }] } });
    await store.begin(storedResult({ key: 'effect-done', grantJti: 'effect-done' }));
    await withTaskV1LedgerEffect('effect-done', () =>
      env.accessor.updateTaskFields(
        'T100',
        { status: 'done', pipelineStage: 'contribution' },
        {
          claim: {
            sessionId: 'ses-a',
            mode: 'release',
            now: new Date().toISOString(),
            expectedEpoch: 2,
          },
        },
      ),
    );
    expect(
      await store.getLedgerResult('missing', effect('done', { taskId: 'T100' })),
    ).toMatchObject({ success: true, data: { task: { id: 'T100', status: 'done' } } });
  });

  it('does not return an expired result', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    const stored = storedResult({ expiresAt: '2000-01-01T00:00:00.000Z' });
    await store.put(stored);
    expect(await store.get(stored.key)).toBeNull();
  });
});
