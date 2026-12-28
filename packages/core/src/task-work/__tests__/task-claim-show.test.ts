/**
 * claim show: read-only lease view (T14863).
 *
 * @task T14863
 */

import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionStart } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { setClaimClock } from '../../store/task-claim.js';
import { taskVersion } from '../../store/task-version.js';
import { taskClaim, taskClaimShow } from '../../tasks/engine-wrap-ops.js';

const ENV_KEYS = [
  'CLEO_SESSION_ID',
  'CLEO_SESSION',
  'CLAUDE_SESSION_ID',
  'AIDER_SESSION_ID',
  'CLEO_AGENT_ID',
  'CLAUDE_CODE_SESSION_ID',
];
const SES_A = 'ses_20261213000001_aaaaaa';
const SES_B = 'ses_20261213000002_bbbbbb';

async function as<T>(sessionId: string | null, fn: () => Promise<T>): Promise<T> {
  const prev = process.env['CLEO_SESSION_ID'];
  if (sessionId) process.env['CLEO_SESSION_ID'] = sessionId;
  else delete process.env['CLEO_SESSION_ID'];
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env['CLEO_SESSION_ID'];
    else process.env['CLEO_SESSION_ID'] = prev;
  }
}

function session(id: string): Session {
  return {
    id,
    name: 'session-' + id,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: new Date().toISOString(),
    agentHandle: 'agent-' + id.slice(-6),
  };
}

describe('tasks.claim.show (T14863)', () => {
  let env: TestDbEnv;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    env = await createTestDb();
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Target', status: 'pending', priority: 'medium' },
    ]);
    await env.accessor.upsertSingleSession(session(SES_A));
    await env.accessor.upsertSingleSession(session(SES_B));
  });

  afterEach(async () => {
    setClaimClock(null);
    await env.cleanup();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('reports an unclaimed task without a claim (AC1)', async () => {
    const r = await taskClaimShow(env.tempDir, { taskId: 'T001' });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({
      taskId: 'T001',
      claimed: false,
      callerState: 'unclaimed',
      live: false,
      expired: false,
      secondsRemaining: 0,
    });
    expect(r.data?.claim).toBeUndefined();
  });

  it('heldByCaller is null on an unclaimed task, even for a bound caller (T14863 review)', async () => {
    const r = await as(SES_A, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    expect(r.data).toMatchObject({ claimed: false, heldByCaller: null });
  });

  it('shows the holder, expiry and heldByCaller for a live lease (AC1)', async () => {
    const claimed = await as(SES_A, () => taskClaim(env.tempDir, { taskId: 'T001' }));
    expect(claimed.success).toBe(true);
    const mine = await as(SES_A, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    expect(mine.data).toMatchObject({
      claimed: true,
      live: true,
      expired: false,
      heldByCaller: true,
      callerState: 'held',
    });
    expect(mine.data?.claim?.sessionId).toBe(SES_A);
    expect(mine.data?.secondsRemaining).toBeGreaterThan(0);
    const theirs = await as(SES_B, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    expect(theirs.data).toMatchObject({ live: true, heldByCaller: false, callerState: 'other' });
    const unbound = await as(null, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    expect(unbound.data).toMatchObject({ live: true, heldByCaller: null, callerState: 'unknown' });
  });

  it('T15902 separates the worker from a shared session without changing the lease', async () => {
    const own = await as(SES_A, () =>
      taskClaim(env.tempDir, { taskId: 'T001', agentId: 'another-worker' }),
    );
    expect(own.data?.claim.agentId).toBe('another-worker');
    const read = await as(SES_A, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    expect(read.data).toMatchObject({
      heldByCaller: true,
      callerState: 'other',
      claim: own.data?.claim,
    });
  });

  it('T15902 uses the bound identity for claim, show and renew when the environment differs', async () => {
    // Only the caller that started the session under another name may act in it (T15876).
    process.env['CLEO_AGENT_ID'] = 'different-worker';
    process.env['CLAUDE_CODE_SESSION_ID'] = 'claim-show';
    const started = await sessionStart(env.tempDir, { scope: 'global', agentHandle: 'started' });
    expect(started.success, started.error?.message).toBe(true);
    await as(started.data?.id ?? null, async () => {
      const own = await taskClaim(env.tempDir, { taskId: 'T001' });
      expect(own.data?.claim.agentId).toBe('started');
      const read = await taskClaimShow(env.tempDir, { taskId: 'T001' });
      expect(read.data).toMatchObject({ callerState: 'held', claim: own.data?.claim });
      const renew = await taskClaim(env.tempDir, { taskId: 'T001', renew: true });
      expect(renew.success).toBe(true);
    });
  });

  it('T15902 leaves individual ownership unknown for a session-only lease', async () => {
    await env.accessor.claimTask('T001', { sessionId: SES_A, agentId: null, mode: 'acquire' });
    const read = await as(SES_A, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    expect(read.data).toMatchObject({ live: true, heldByCaller: true, callerState: 'unknown' });
  });

  it('marks a lapsed lease expired with zero seconds left (AC1)', async () => {
    await as(SES_A, () => taskClaim(env.tempDir, { taskId: 'T001' }));
    const held = await env.accessor.loadSingleTask('T001');
    setClaimClock(() => Date.parse(held?.claim?.leaseExpiresAt ?? '') + 5000);
    const r = await as(SES_A, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    expect(r.data).toMatchObject({
      claimed: true,
      live: false,
      expired: true,
      callerState: 'expired',
      secondsRemaining: 0,
    });
  });

  it('never writes: the task version and claim are unchanged after a show (AC2)', async () => {
    await as(SES_A, () => taskClaim(env.tempDir, { taskId: 'T001' }));
    const before = await env.accessor.loadSingleTask('T001');
    await as(SES_B, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    await as(null, () => taskClaimShow(env.tempDir, { taskId: 'T001' }));
    const after = await env.accessor.loadSingleTask('T001');
    expect(taskVersion(after)).toBe(taskVersion(before));
    expect(after?.claim).toEqual(before?.claim);
  });

  it('answers E_NOT_FOUND for an unknown task and E_INVALID_INPUT for an empty id (AC3)', async () => {
    const missing = await taskClaimShow(env.tempDir, { taskId: 'T999' });
    expect(missing.success).toBe(false);
    expect(missing.error?.code).toBe('E_NOT_FOUND');
    const empty = await taskClaimShow(env.tempDir, { taskId: '' });
    expect(empty.error?.code).toBe('E_INVALID_INPUT');
  });
});
