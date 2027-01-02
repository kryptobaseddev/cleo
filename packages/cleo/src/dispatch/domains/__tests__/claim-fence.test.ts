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

/** Runs between the fence and the write, where evidence is checked again. */
const between = vi.hoisted(() => ({ run: async () => {} }));
vi.mock('@cleocode/core/tasks/complete', async (importOriginal) => {
  const real = await importOriginal<typeof import('@cleocode/core/tasks/complete')>();
  const completeTaskStrict: typeof real.completeTaskStrict = async (...args) => {
    await between.run();
    return real.completeTaskStrict(...args);
  };
  return { ...real, completeTaskStrict };
});
vi.mock('@cleocode/core/tasks/update', async (importOriginal) => {
  const real = await importOriginal<typeof import('@cleocode/core/tasks/update')>();
  const taskUpdate: typeof real.taskUpdate = async (...args) => {
    await between.run();
    return real.taskUpdate(...args);
  };
  return { ...real, taskUpdate };
});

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

  /** Another session takes the task while a command of A is under way. */
  const takeOverBetween = () => {
    between.run = async () => {
      between.run = async () => {};
      await expire();
      const mode = 'take-over' as const;
      await env.accessor.claimTask('T002', { sessionId: B, agentId: 'agent-bbbbbb', mode });
    };
  };

  beforeEach(async () => {
    between.run = async () => {};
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
      // Only complete and update compare an epoch, so it opens nothing else.
      ['cancel', { expectedEpoch: 1 }],
      ['delete', { expectedEpoch: 1 }],
      ['bulk-move', { taskIds: ['T002'], status: 'pending', expectedEpoch: 1 }],
    ] as const) {
      const { success, error } = await run(operation, params);
      expect([operation, success, error?.code]).toEqual([operation, false, 'E_TASK_CLAIMED']);
      expect(error?.message).toContain(B);
      expect(JSON.stringify(error)).not.toContain('--force');
      expect(await status()).toBe('active');
    }
    const { error } = await run('complete', {});
    expect(error?.fix).toContain('cleo unclaim T002');
    expect(error?.fix).toContain('a lead runs cleo claim T002 --take-over');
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

  it('refuses a cascade as a whole when another session holds one descendant', async () => {
    await seedTasks(env.accessor, [
      { id: 'T003', title: 'Free', type: 'task', status: 'pending', parentId: 'T001' },
    ]);
    await takeOver();
    as(A);
    for (const [operation, params] of [
      ['cancel', { taskId: 'T001', children: 'cascade' }],
      ['delete', { taskId: 'T001', cascade: true }],
    ] as const) {
      const { error } = await tasks.mutate(operation, params);
      expect(error?.code).toBe('E_TASK_CLAIMED');
      expect(error?.message).toContain('Task T002 is claimed by');
      expect(error?.details).toMatchObject({ heldTasks: ['T002'] });
      expect([await status('T001'), await status(), await status('T003')]).toEqual([
        'pending',
        'active',
        'pending',
      ]);
    }
    await expire();
    const free = await tasks.mutate('cancel', { taskId: 'T001', children: 'cascade' });
    expect(free.success).toBe(true);
    expect(await status()).toBe('cancelled');
  });

  it.each([
    ['complete', {}],
    ['update', { status: 'blocked' }],
  ])('refuses %s when the task is taken over after the fence', async (operation, params) => {
    as(A);
    expect((await run('claim', {})).success).toBe(true);
    takeOverBetween();
    expect((await run(operation, params)).error?.code).toBe('E_TASK_CLAIMED');
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(B);
    expect(await status()).toBe('active');
  });

  it.each([
    ['complete', {}],
    ['update', { status: 'blocked' }],
  ])('refuses %s of a task without a live claim when somebody claims it after the fence', async (operation, params) => {
    as(A);
    between.run = async () => {
      between.run = async () => {};
      const mode = 'acquire' as const;
      await env.accessor.claimTask('T002', { sessionId: B, agentId: 'agent-bbbbbb', mode });
    };
    expect((await run(operation, params)).error?.code).toBe('E_TASK_CLAIMED');
    expect(await status()).toBe('active');

    // The same with a claim that ran out.
    await expire();
    between.run = async () => {
      between.run = async () => {};
      const mode = 'take-over' as const;
      await env.accessor.claimTask('T002', { sessionId: LEAD, agentId: 'agent-cccccc', mode });
    };
    expect((await run(operation, params)).error?.code).toBe('E_TASK_CLAIMED');
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(LEAD);
  });

  it.each([
    ['never claimed', async () => {}],
    ['held by the caller', async () => void (await run('claim', {}))],
    [
      'claimed by the caller for a helper',
      async () => void (await run('claim', { agentId: 'helper' })),
    ],
    [
      'left with an expired claim of another session',
      async () => {
        as(B);
        await run('claim', {});
        await expire();
        as(A);
      },
    ],
  ])('completes a task that is %s, and a retry is a no-op', async (_, prepare) => {
    as(A);
    await prepare();
    for (const attempt of [1, 2]) {
      const done = await run('complete', {});
      expect([attempt, done.error?.message, done.success]).toEqual([attempt, undefined, true]);
      expect(await status()).toBe('done');
    }
  });

  it('lets a main agent finish what its sub-agent holds, but not its own earlier session', async () => {
    const sub = async (id: string, agentHandle: string) => {
      await createSession(
        {
          id,
          name: id,
          status: 'active',
          scope: { type: 'global' },
          taskWork: { taskId: null, setAt: null },
          startedAt: new Date().toISOString(),
          agentHandle,
          parentSessionId: A,
        },
        env.tempDir,
      );
      const mode = 'force' as const;
      await env.accessor.claimTask('T002', { sessionId: id, agentId: agentHandle, mode });
    };
    as(A);
    await sub('ses_20270101000004_dddddd', 'helper');
    expect((await run('update', { status: 'blocked' })).success).toBe(true);
    await sub('ses_20270101000005_eeeeee', 'agent-aaaaaa');
    expect((await run('update', { status: 'pending' })).error?.code).toBe('E_TASK_CLAIMED');
  });

  it('gives no standing for having spawned somebody, but leaves a lead its role', async () => {
    await seedTasks(env.accessor, [
      { id: 'T003', title: 'Other', type: 'task', status: 'pending', parentId: 'T001' },
    ]);
    as(A);
    await claimSpawnedTask(env.tempDir, 'T003', { sessionId: LEAD, agentId: 'agent-cccccc' });
    await takeOver();
    as(A);
    expect((await run('complete', {})).error?.code).toBe('E_TASK_CLAIMED');
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    expect((await run('update', { status: 'blocked' })).success).toBe(true);
  });

  it('tells a person without a session how to act as the owner', async () => {
    await takeOver();
    as(undefined);
    const { error } = await run('update', { status: 'blocked' });
    expect(error?.code).toBe('E_TASK_CLAIMED');
    expect(error?.fix).toContain('cleo session start --owner');

    // In a real terminal a person in an ordinary session is told too; an agent is not.
    as(A);
    expect((await run('update', { status: 'blocked' })).error?.fix).not.toContain('--owner');
    const streams = [process.stdin, process.stderr] as const;
    const before = streams.map((stream) => stream.isTTY);
    try {
      for (const stream of streams) stream.isTTY = true;
      expect((await run('update', { status: 'blocked' })).error?.fix).toContain(
        'cleo session end, then cleo session start --owner',
      );
    } finally {
      streams.forEach((stream, i) => {
        stream.isTTY = before[i] ?? false;
      });
    }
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
