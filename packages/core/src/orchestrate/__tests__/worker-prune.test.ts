/**
 * Closed worker records are pruned by age and count, never one that still holds something (T14400).
 *
 * @task T14400
 */

import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { tasksAgentInstances } from '../../store/schema/cleo-project/runtime.js';
import { getDb } from '../../store/sqlite.js';
import {
  listWorkerRecords,
  pruneWorkerRecords,
  recordWorker,
  type WorkerRecord,
} from '../worker-records.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('pruning of closed worker records (T14400)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Open task', status: 'active', priority: 'medium' },
    ]);
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  /** A record that stopped `days` ago, or is open with `null`; `extra` goes into its metadata. */
  async function seed(name: string, days: number | null, extra: Partial<WorkerRecord> = {}) {
    const db = await getDb(env.tempDir);
    const at = new Date(Date.now() - (days ?? 90) * DAY_MS).toISOString();
    db.insert(tasksAgentInstances)
      .values({
        id: name,
        agentType: 'executor',
        status: days === null ? 'active' : 'stopped',
        taskId: 'T001',
        startedAt: at,
        lastHeartbeat: at,
        stoppedAt: days === null ? null : at,
        metadataJson: JSON.stringify({
          kind: 'worker',
          instanceId: name,
          agentId: 'worker-T001',
          provider: 'claude-code',
          pid: null,
          pgid: null,
          worktree: join(env.tempDir, 'gone'),
          result: { status: 'complete', source: 'derived', recordedAt: at },
          ...extra,
        }),
      })
      .run();
  }
  const left = async () =>
    (await listWorkerRecords(env.tempDir)).map(({ recordId }) => recordId).sort();
  const checked = { checks: 1, checkedAt: new Date().toISOString() };

  it('removes what is past the age limit and never an open record', async () => {
    await seed('old', 31);
    await seed('young', 29);
    await seed('open', null);
    expect(await pruneWorkerRecords(env.tempDir)).toEqual(['old']);
    expect(await left()).toEqual(['open', 'young']);
    expect(await pruneWorkerRecords(env.tempDir)).toEqual([]);
  });

  it('keeps the newest beyond the count, and everything from the last day', async () => {
    await seed('a', 0.1);
    await seed('b', 0.2);
    await seed('c', 3);
    await seed('d', 4);
    expect(await pruneWorkerRecords(env.tempDir, { keep: 1 })).toEqual(['c', 'd']);
    expect(await left()).toEqual(['a', 'b']);
  });

  it('keeps a record with unread or uncounted mail at any age', async () => {
    await seed('unread', 90, {
      mailbox: 'proj-t001',
      mailboxEnd: { state: 'released', unread: 2, noticeId: 'message-1', ...checked },
    });
    await seed('unknown', 90, {
      mailbox: 'proj-t001-2',
      mailboxEnd: { state: 'unconfirmed', ...checked },
    });
    await seed('empty', 90, {
      mailbox: 'proj-t001-3',
      mailboxEnd: { state: 'released', unread: 0, ...checked },
    });
    expect(await pruneWorkerRecords(env.tempDir)).toEqual(['empty']);
    expect(await left()).toEqual(['unknown', 'unread']);
  });

  it('keeps a result that has not reached the lead, until the age limit', async () => {
    const waiting = { leadNotice: { state: 'unconfirmed', ...checked } } as const;
    await seed('waiting', 5, waiting);
    await seed('no-result', 5, { result: undefined });
    await seed('told', 5, { leadNotice: { state: 'delivered', ...checked } });
    await seed('waited', 31, waiting);
    expect((await pruneWorkerRecords(env.tempDir, { keep: 0 })).sort()).toEqual(['told', 'waited']);
    expect(await left()).toEqual(['no-result', 'waiting']);
  });

  it('keeps an undelivered Orca report at any age', async () => {
    const delivery = { key: 'k', mailbox: 'proj-lead', messageId: null, deliveredAt: null };
    await seed('pending', 90, {
      reportDelivery: { ...delivery, state: 'pending', lastError: 'no answer' },
    });
    expect(await pruneWorkerRecords(env.tempDir)).toEqual([]);
  });

  it('removes a bounded number at a time, oldest first, with every new worker', async () => {
    for (const days of [40, 50, 60]) await seed(`d${days}`, days);
    expect(await pruneWorkerRecords(env.tempDir, { batch: 1 })).toEqual(['d60']);
    const started = await recordWorker(
      {
        taskId: 'T001',
        instanceId: 'inst-1',
        agentId: 'worker-T001',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: env.tempDir,
        leadMailbox: null,
        sessionId: null,
      },
      env.tempDir,
    );
    expect(await left()).toEqual([started.recordId]);
  });

  it('leaves an unreadable record for a repair', async () => {
    await seed('broken', 90);
    const db = await getDb(env.tempDir);
    db.update(tasksAgentInstances)
      .set({ metadataJson: JSON.stringify({ kind: 'worker', instanceId: 'x', execution: 1 }) })
      .where(eq(tasksAgentInstances.id, 'broken'))
      .run();
    expect(await pruneWorkerRecords(env.tempDir)).toEqual([]);
  });
});
