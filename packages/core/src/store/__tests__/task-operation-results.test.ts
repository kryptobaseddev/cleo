import type { TaskV1StoredResult } from '@cleocode/contracts/task-v1.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addBatchTasks } from '../../tasks/add-batch.js';
import { getNativeTasksDb } from '../sqlite.js';
import { captureTableDef } from '../sync/capture.js';
import {
  createTaskV1ReplayStore,
  markTaskV1LedgerApplied,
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

function pendingResult(over: Partial<TaskV1StoredResult> = {}): TaskV1StoredResult {
  const base = storedResult();
  return storedResult({
    ...over,
    result: {
      ...base.result,
      metadata: {
        task: { ...base.result.metadata.task, stage: 'refused', code: 'E_TASK_IN_PROGRESS' },
      },
    },
  });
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

  it('keeps exact replay responses on the origin out of synced capture images', async () => {
    const native = getNativeTasksDb(env.tempDir);
    if (!native) throw new Error('test database is not open');
    const def = captureTableDef(native, 'project', 'tasks_audit_log');
    expect(def?.localOnly?.has('after_json')).toBe(true);
    expect(def?.columns).not.toContain('after_json');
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
        'idx_tasks_task_operation_results_owner_heartbeat',
        'sqlite_autoindex_tasks_task_operation_results_1',
        'uq_tasks_task_operation_results_grant_jti',
        'uq_tasks_task_operation_results_uid',
      ].sort(),
    );
    await store.put(stored);
    expect(await store.get(stored.key)).toEqual({
      fingerprint: stored.fingerprint,
      result: stored.result,
      ownerId: null,
      ownerHeartbeatAt: null,
      ledgerApplied: false,
      createdAt: stored.createdAt,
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
    const stored = pendingResult();
    expect(await store.begin(stored)).toBe('started');
    expect(await store.begin(stored)).toBe('exists');
    expect(await store.getByGrantJti(stored.grantJti)).toEqual({
      key: stored.key,
      fingerprint: stored.fingerprint,
    });
    await store.put(stored);
    expect((await store.get(stored.key))?.result).toEqual(stored.result);
  });

  it('finalizes a pending result once and preserves the first terminal result', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    const pending = pendingResult();
    const terminal = storedResult({ updatedAt: '2026-12-22T00:00:01.000Z' });
    await store.begin(pending);
    await store.put(terminal);
    await store.put(terminal);
    await expect(
      store.put({
        ...terminal,
        updatedAt: '2026-12-22T00:00:02.000Z',
        result: { ...terminal.result, body: 'replacement must not persist' },
      }),
    ).rejects.toMatchObject({ code: 23 });
    expect((await store.get(terminal.key))?.result).toEqual(terminal.result);
  });

  it('retains the epoch from application instead of a later claim holder', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    await seedTasks(env.accessor, [
      { id: 'T100', title: 'Parent', status: 'pending', priority: 'medium' },
    ]);
    await env.accessor.claimTask('T100', {
      sessionId: 'ses-a',
      agentId: 'worker@host-a',
      mode: 'acquire',
      expectedEpoch: 0,
    });
    const pending = pendingResult();
    await store.begin(pending);
    const native = getNativeTasksDb(env.tempDir);
    if (!native) throw new Error('test database is not open');
    withTaskV1LedgerEffect(pending.key, () => markTaskV1LedgerApplied(native));
    await env.accessor.claimTask('T100', {
      sessionId: 'ses-b',
      agentId: 'later@host-b',
      mode: 'force',
      expectedEpoch: 1,
    });
    expect(await store.getTaskEpoch?.(pending.key)).toBe(1);
  });

  it('heartbeats a pending owner and atomically refuses a stale unapplied operation', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    const base = storedResult();
    const pending = pendingResult({
      ownerId: 'listener-a',
      ownerHeartbeatAt: '2000-01-01T00:00:00.000Z',
    });
    await store.begin(pending);
    const heartbeatAt = '2026-12-22T00:00:01.000Z';
    await store.heartbeat(pending.key, 'listener-a', heartbeatAt);
    expect(await store.get(pending.key)).toMatchObject({ ownerHeartbeatAt: heartbeatAt });

    const refusal = storedResult({
      ...pending,
      updatedAt: '2026-12-22T00:00:02.000Z',
      result: {
        ...base.result,
        metadata: {
          task: { ...base.result.metadata.task, stage: 'refused', code: 'E_TASK_NOT_APPLIED' },
        },
      },
    });
    expect(await store.refuseStale(refusal, 'listener-a', heartbeatAt)).toBe(true);
    expect(await store.refuseStale(refusal, 'listener-a', heartbeatAt)).toBe(false);
    const native = getNativeTasksDb(env.tempDir);
    if (!native) throw new Error('test database is not open');
    expect(() =>
      withTaskV1LedgerEffect(pending.key, () => markTaskV1LedgerApplied(native)),
    ).toThrow('Task/v1 durable operation result is missing before the ledger write');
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
    await store.begin(pendingResult({ key: 'effect-claim', grantJti: 'effect-claim' }));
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
    await store.begin(pendingResult({ key: 'effect-release', grantJti: 'effect-release' }));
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
    await store.begin(pendingResult({ key: 'effect-decompose', grantJti: 'effect-decompose' }));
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
          expectedEpoch: 2,
        }),
      ),
    ).toMatchObject({ success: true, data: { tasks: [{ task: { id: 'T101' } }] } });
    expect((await env.accessor.loadSingleTask('T100'))?.claimEpoch).toBe(2);
    await store.begin(pendingResult({ key: 'effect-done', grantJti: 'effect-done' }));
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
    await env.accessor.claimTask('T100', {
      sessionId: 'ses-a',
      agentId: 'worker@host-a',
      mode: 'acquire',
      expectedEpoch: 2,
    });
    expect((await env.accessor.loadSingleTask('T100'))?.claimEpoch).toBe(3);

    await store.begin(pendingResult({ key: 'effect-block', grantJti: 'effect-block' }));
    await withTaskV1LedgerEffect('effect-block', () =>
      env.accessor.updateTaskFields(
        'T100',
        { status: 'blocked' },
        {
          claim: {
            sessionId: 'ses-a',
            mode: 'release',
            now: new Date().toISOString(),
            expectedEpoch: 3,
          },
        },
      ),
    );
    expect(
      await store.getLedgerResult(
        'missing',
        effect('block', { taskId: 'T100', status: 'blocked' }),
      ),
    ).toMatchObject({ success: true, data: { task: { id: 'T100', status: 'blocked' } } });

    await store.begin(pendingResult({ key: 'effect-unblock', grantJti: 'effect-unblock' }));
    await withTaskV1LedgerEffect('effect-unblock', () =>
      env.accessor.updateTaskFields(
        'T100',
        { status: 'pending' },
        {
          claim: {
            sessionId: 'ses-a',
            mode: 'release',
            now: new Date().toISOString(),
            expectedEpoch: 3,
          },
        },
      ),
    );
    expect(
      await store.getLedgerResult('missing', effect('unblock', { taskId: 'T100' })),
    ).toMatchObject({ success: true, data: { task: { id: 'T100', status: 'active' } } });

    await store.begin(pendingResult({ key: 'effect-handoff', grantJti: 'effect-handoff' }));
    await withTaskV1LedgerEffect('effect-handoff', () =>
      env.accessor.unclaimTask('T100', {
        sessionId: 'ses-a',
        reserveFor: 'reviewer@host-b',
        reserveUntil: new Date(Date.now() + 60_000).toISOString(),
      }),
    );
    expect(await store.getLedgerResult('missing', effect('handoff', { taskId: 'T100' }))).toEqual({
      success: true,
      data: { taskId: 'T100', released: true },
    });

    await seedTasks(env.accessor, [
      { id: 'T200', title: 'Unclaimed parent', status: 'pending', priority: 'medium' },
    ]);
    const unclaimed = {
      ...effect('decompose', {
        defaultParent: 'T200',
        tasks: [{ title: 'Unclaimed child', acceptance: [] }],
        expectedEpoch: 0,
      }),
      key: 'effect-decompose-unclaimed',
      task: { ...effect('decompose', {}).task, task: 'T200' },
    };
    await store.begin(pendingResult({ key: unclaimed.key, grantJti: unclaimed.key }));
    await withTaskV1LedgerEffect(unclaimed.key, () =>
      addBatchTasks(
        {
          tasks: [{ title: 'Unclaimed child', acceptance: [] }],
          defaultParent: 'T200',
          expectedEpoch: 0,
        },
        env.accessor,
        env.tempDir,
      ),
    );
    expect(await store.get(unclaimed.key)).toMatchObject({ ledgerApplied: true });
    expect(await store.getLedgerResult('missing', unclaimed)).toMatchObject({
      success: true,
      data: { tasks: [{ task: { id: 'T201' } }] },
    });
  });

  it('does not mark a dry-run batch as ledger-applied', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    await seedTasks(env.accessor, [
      { id: 'T100', title: 'Parent', status: 'pending', priority: 'medium' },
    ]);
    await store.begin(pendingResult({ key: 'effect-dry-run', grantJti: 'effect-dry-run' }));
    const result = await withTaskV1LedgerEffect('effect-dry-run', () =>
      addBatchTasks(
        {
          tasks: [{ title: 'Preview child', acceptance: [] }],
          defaultParent: 'T100',
          expectedEpoch: 0,
          dryRun: true,
        },
        env.accessor,
        env.tempDir,
      ),
    );
    expect(result).toMatchObject({ created: 0, dryRun: true });
    expect(await store.get('effect-dry-run')).toMatchObject({ ledgerApplied: false });
  });

  it('expires unapplied results but retains ledger-applied outcomes', async () => {
    const store = createTaskV1ReplayStore(env.tempDir);
    const stored = storedResult({ expiresAt: '2000-01-01T00:00:00.000Z' });
    await store.put(stored);
    expect(await store.get(stored.key)).toBeNull();
    const native = getNativeTasksDb(env.tempDir);
    if (!native) throw new Error('test database is not open');
    native
      .prepare(
        "UPDATE tasks_task_operation_results SET ledger_applied_at = '2026-12-22T00:00:00.000Z' WHERE key = ?",
      )
      .run(stored.key);
    expect(await store.get(stored.key)).toMatchObject({
      result: stored.result,
      ledgerApplied: true,
    });
  });
});
