import type { TaskV1ResultMessage } from '@cleocode/contracts/task-v1.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getNativeTasksDb } from '../sqlite.js';
import { createTaskV1Outbox } from '../task-v1-outbox.js';
import { createTestDb, type TestDbEnv } from './test-db-helper.js';

function result(task: string, seq: number): TaskV1ResultMessage {
  return {
    body: 'CLEO claim applied',
    metadata: {
      task: { v: 'task/v1', op: 'claim', stage: 'applied', task, seq, epoch: 1 },
    },
    subject: `task/v1 ${task} claim applied`,
    kind: 'status',
    needsReply: false,
    idempotencyKey: `task-${task}-claim-applied-${seq}`,
  };
}

describe('task/v1 local outbound store', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('allocates per-sender/task sequences and replays a request without advancing', async () => {
    const store = createTaskV1Outbox(env.tempDir);
    const input = {
      requestId: 'req-1',
      sender: 'cleo-rpc',
      taskId: 'T100',
      resultForSeq: (seq: number) => result('T100', seq),
    };
    const first = await store.enqueue(input);
    expect(first.result.metadata.task.seq).toBe(1);
    expect(await store.enqueue(input)).toEqual(first);
    expect(
      (
        await store.enqueue({
          requestId: 'req-2',
          sender: 'cleo-rpc',
          taskId: 'T100',
          resultForSeq: (seq) => result('T100', seq),
        })
      ).result.metadata.task.seq,
    ).toBe(2);
    expect(
      (
        await store.enqueue({
          requestId: 'req-3',
          sender: 'cleo-rpc',
          taskId: 'T101',
          resultForSeq: (seq) => result('T101', seq),
        })
      ).result.metadata.task.seq,
    ).toBe(1);
    const replay = await store.enqueue({ ...input, resultForSeq: (seq) => result('T101', seq) });
    expect(replay).toEqual(first);
  });

  it('rolls back the outbox entry and its sequence when the paired write fails', async () => {
    const store = createTaskV1Outbox(env.tempDir);
    const input = {
      requestId: 'req-rollback',
      sender: 'cleo-rpc',
      taskId: 'T100',
      resultForSeq: (seq: number) => result('T100', seq),
    };
    await expect(
      store.enqueue({
        ...input,
        commit: () => {
          throw new Error('simulated replay failure');
        },
      }),
    ).rejects.toThrow('simulated replay failure');
    expect(await store.pending('cleo-rpc')).toEqual([]);
    const retry = await store.enqueue(input);
    expect(retry.result.metadata.task.seq).toBe(1);
    expect((await store.pending('cleo-rpc')).map((entry) => entry.requestId)).toEqual([
      'req-rollback',
    ]);
  });

  it('does not roll back a transaction owned by its caller', async () => {
    const store = createTaskV1Outbox(env.tempDir);
    const native = getNativeTasksDb(env.tempDir);
    if (!native) throw new Error('test database is not open');
    native.exec('BEGIN IMMEDIATE');
    try {
      const entry = await store.enqueue({
        requestId: 'req-nested',
        sender: 'cleo-rpc',
        taskId: 'T100',
        resultForSeq: (seq) => result('T100', seq),
      });
      expect(entry.result.metadata.task.seq).toBe(1);
      expect(native.isTransaction).toBe(true);
    } finally {
      if (native.isTransaction) native.exec('ROLLBACK');
    }
    expect(await store.pending('cleo-rpc')).toEqual([]);
  });

  it('preserves every sequence under concurrent enqueue calls', async () => {
    const store = createTaskV1Outbox(env.tempDir);
    const entries = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        store.enqueue({
          requestId: `req-race-${index}`,
          sender: 'cleo-rpc',
          taskId: 'T100',
          resultForSeq: (seq) => result('T100', seq),
        }),
      ),
    );
    expect(entries.map((entry) => entry.result.metadata.task.seq).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 12 }, (_, index) => index + 1),
    );
  });

  it('records transport acceptance and drains only pending facts', async () => {
    const store = createTaskV1Outbox(env.tempDir);
    const first = await store.enqueue({
      requestId: 'req-1',
      sender: 'cleo-rpc',
      taskId: 'T100',
      resultForSeq: (seq) => result('T100', seq),
    });
    await store.enqueue({
      requestId: 'req-2',
      sender: 'cleo-rpc',
      taskId: 'T100',
      resultForSeq: (seq) => result('T100', seq),
    });
    expect((await store.pending('cleo-rpc')).map((entry) => entry.requestId)).toEqual([
      'req-1',
      'req-2',
    ]);
    await store.markSent(first.requestId, 'mbx-1');
    await store.markSent(first.requestId, 'mbx-1');
    expect((await store.pending('cleo-rpc')).map((entry) => entry.requestId)).toEqual(['req-2']);
  });
});
