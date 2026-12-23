import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateTask } from '../../tasks/update.js';
import { getNativeTasksDb } from '../sqlite.js';
import { captureTableDef } from '../sync/capture.js';
import { createTestDb, type TestDbEnv } from './test-db-helper.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:01:00.000Z';
const T2 = '2026-01-01T00:02:00.000Z';
const T3 = '2026-01-01T00:03:00.000Z';
const T4 = '2026-01-01T00:04:00.000Z';

describe('claim epochs (T14981)', () => {
  let env: TestDbEnv;

  beforeEach(async () => {
    env = await createTestDb();
    await env.accessor.upsertSingleTask({
      id: 'T1',
      title: 'Epoch fixture',
      status: 'pending',
      priority: 'medium',
      createdAt: T0,
    });
  });

  afterEach(async () => {
    await env.cleanup();
  });

  it('preserves renewals, advances replacements and never resets on release', async () => {
    const columns = getNativeTasksDb(env.tempDir)
      .prepare('PRAGMA table_info(tasks_tasks)')
      .all() as Array<{ name: string; dflt_value: unknown }>;
    expect(
      columns.some((column) => column.name === 'claim_epoch' && String(column.dflt_value) === '0'),
    ).toBe(true);

    const first = await env.accessor.claimTask('T1', {
      sessionId: 'ses_a',
      agentId: null,
      mode: 'acquire',
      now: T0,
    });
    expect(first?.epoch).toBe(1);

    const renewed = await env.accessor.claimTask('T1', {
      sessionId: 'ses_a',
      agentId: null,
      mode: 'renew',
      expectedEpoch: 1,
      now: T1,
      note: '50% tested',
    });
    expect(renewed?.epoch).toBe(1);
    expect((await env.accessor.loadSingleTask('T1'))?.notes).toContain('50% tested');

    const replaced = await env.accessor.claimTask('T1', {
      sessionId: 'ses_b',
      agentId: null,
      mode: 'force',
      expectedEpoch: 1,
      now: T2,
    });
    expect(replaced?.epoch).toBe(2);

    await expect(
      env.accessor.unclaimTask('T1', {
        sessionId: 'ses_b',
        expect: {
          sessionId: 'ses_b',
          leaseExpiresAt: replaced?.leaseExpiresAt ?? '',
          epoch: 1,
        },
      }),
    ).rejects.toMatchObject({
      code: 35,
      details: { field: 'claimEpoch', actual: 2, expected: 1 },
    });

    expect(
      await env.accessor.unclaimTask('T1', {
        sessionId: 'ses_b',
        expect: {
          sessionId: 'ses_b',
          leaseExpiresAt: replaced?.leaseExpiresAt ?? '',
          epoch: 2,
        },
      }),
    ).toBe(true);

    await expect(
      env.accessor.unclaimTask('T1', {
        sessionId: 'ses_b',
        expect: {
          sessionId: 'ses_b',
          leaseExpiresAt: replaced?.leaseExpiresAt ?? '',
          epoch: 1,
        },
      }),
    ).rejects.toMatchObject({ code: 35 });
    expect(
      await env.accessor.unclaimTask('T1', {
        sessionId: 'ses_b',
        expect: {
          sessionId: 'ses_b',
          leaseExpiresAt: replaced?.leaseExpiresAt ?? '',
          epoch: 2,
        },
      }),
    ).toBe(false);

    await expect(
      env.accessor.claimTask('T1', {
        sessionId: 'ses_c',
        agentId: null,
        mode: 'acquire',
        expectedEpoch: 99,
        now: T3,
      }),
    ).rejects.toMatchObject({ code: 35 });

    await expect(
      env.accessor.claimTask('T1', {
        sessionId: 'ses_c',
        agentId: null,
        mode: 'renew',
        expectedEpoch: 0,
        now: T3,
      }),
    ).rejects.toMatchObject({ code: 35 });

    await expect(
      env.accessor.claimTask('T1', {
        sessionId: 'ses_c',
        agentId: null,
        mode: 'force',
        expectedEpoch: 1,
        now: T3,
      }),
    ).rejects.toMatchObject({ code: 35 });

    const reclaimed = await env.accessor.claimTask('T1', {
      sessionId: 'ses_c',
      agentId: null,
      mode: 'acquire',
      expectedEpoch: 2,
      now: T4,
    });
    expect(reclaimed?.epoch).toBe(3);
  });

  it('clears dependencies on unblock without taking a claim', async () => {
    await env.accessor.upsertSingleTask({
      id: 'T2',
      title: 'Dependency',
      status: 'pending',
      priority: 'medium',
      createdAt: T0,
    });
    await env.accessor.upsertSingleTask({
      id: 'T1',
      title: 'Epoch fixture',
      status: 'blocked',
      priority: 'medium',
      createdAt: T0,
      depends: ['T2'],
    });
    const result = await updateTask(
      {
        taskId: 'T1',
        status: 'pending',
        depends: [],
        clearBlockedBy: true,
        expectedEpoch: 0,
      },
      env.tempDir,
      env.accessor,
    );
    expect(result.task.status).toBe('pending');
    expect(result.task.depends).toEqual([]);
    expect(result.task.claim).toBeUndefined();
  });

  it('admits only the reserved handoff target and clears the reservation on acquire', async () => {
    await env.accessor.claimTask('T1', { sessionId: 'ses_a', agentId: null, mode: 'acquire' });
    const until = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    expect(
      await env.accessor.unclaimTask('T1', {
        sessionId: 'ses_a',
        reserveFor: 'worker@host-b',
        reserveUntil: until,
        note: 'Continue this work',
      }),
    ).toBe(true);
    await expect(
      env.accessor.claimTask('T1', {
        sessionId: 'ses_other',
        agentId: 'other@host-c',
        mode: 'acquire',
      }),
    ).rejects.toMatchObject({ codeName: 'E_TASK_RESERVED' });
    const target = await env.accessor.claimTask('T1', {
      sessionId: 'ses_target',
      agentId: 'worker@host-b',
      mode: 'acquire',
    });
    expect(target?.epoch).toBe(2);
    expect(target?.sessionId).toBe('ses_target');
    expect(
      getNativeTasksDb(env.tempDir)
        ?.prepare('SELECT COUNT(*) AS count FROM tasks_task_claim_reservations WHERE task_id = ?')
        .get('T1'),
    ).toMatchObject({ count: 0 });
    expect((await env.accessor.loadSingleTask('T1'))?.notes).toContain('Continue this work');
  });

  it('keeps a legacy zero epoch on renewal and advances it on replacement', async () => {
    getNativeTasksDb(env.tempDir)
      .prepare(
        'UPDATE tasks_tasks SET claimed_by_session = ?, claimed_at = ?, lease_expires_at = ?, claim_epoch = 0 WHERE id = ?',
      )
      .run('ses_legacy', T0, '2099-01-01T00:00:00.000Z', 'T1');

    const renewed = await env.accessor.claimTask('T1', {
      sessionId: 'ses_legacy',
      agentId: null,
      mode: 'renew',
      expectedEpoch: 0,
      now: T1,
    });
    expect(renewed?.epoch).toBe(0);

    const replaced = await env.accessor.claimTask('T1', {
      sessionId: 'ses_new',
      agentId: null,
      mode: 'force',
      expectedEpoch: 0,
      now: T2,
    });
    expect(replaced?.epoch).toBe(1);
  });

  it('keeps the local fencing epoch out of synced capture images', async () => {
    const native = getNativeTasksDb(env.tempDir);
    if (!native) throw new Error('test database is not open');
    const def = captureTableDef(native, 'project', 'tasks_tasks');
    expect(def?.localOnly?.has('claim_epoch')).toBe(true);
    expect(def?.columns).not.toContain('claim_epoch');
  });
});
