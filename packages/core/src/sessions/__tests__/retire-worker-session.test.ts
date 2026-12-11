/**
 * Spawned worker sessions that outlive their worker (T14690).
 *
 * A worker that exits without `session end` left its session `active`, so its
 * worktree task lock (owned by the long-lived lead harness pid) never read as
 * dead and the worktree was kept forever. These tests pin:
 *
 * - AC1: a worker exit retires its spawned session and frees its lock;
 * - AC2: `gc --workers` selects only spawned worker sessions with no live
 *   worker, dry-runs, and never selects a lead or human session;
 * - AC3: every gc skips the caller's own session and recent activity.
 *
 * Real task store and real lock files under an isolated CLEO_HOME.
 *
 * @task T14690
 */

import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { computeProjectHash } from '@cleocode/paths';
import { acquireWorktreeTaskLock, readWorktreeTaskLock } from '@cleocode/worktree';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markWorkerExited, recordWorker } from '../../orchestrate/worker-records.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getSession, setSessionSpawnedBy } from '../../store/session-store.js';
import { gcSessions } from '../index.js';
import { retireSpawnedWorkerSession } from '../retire-worker-session.js';

const LEAD = 'ses_20261101000000_lead00';
const WORKER = 'ses_20261113000000_work01';
const WORKER_LIVE = 'ses_20261113000000_work02';
const HUMAN = 'ses_20261101000000_human0';
const DAY_MS = 24 * 60 * 60 * 1000;

function session(id: string, lastSeenMs: number): Session {
  const at = new Date(lastSeenMs).toISOString();
  return {
    id,
    name: `session-${id}`,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: at,
    lastActivity: at,
  };
}

describe('spawned worker sessions are retired with their worker (T14690)', () => {
  let env: TestDbEnv;
  let hash: string;
  const now = Date.now();

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    vi.stubEnv('CLEO_SESSION_ID', '');
    hash = computeProjectHash(env.tempDir);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  /** Seed an active session, optionally spawned by `spawner`, holding `taskId`'s lock. */
  async function seed(id: string, lastSeenMs: number, spawner?: string, taskId?: string) {
    await env.accessor.upsertSingleSession(session(id, lastSeenMs));
    if (spawner) expect(await setSessionSpawnedBy(id, spawner, env.tempDir)).toBe(true);
    if (taskId) acquireWorktreeTaskLock({ projectHash: hash, taskId, holder: { sessionId: id } });
  }

  it('AC1: a worker exit orphans its spawned session and releases its worktree lock', async () => {
    await seed(LEAD, now, undefined, 'T1');
    await seed(WORKER, now, LEAD, 'T2');
    await recordWorker(
      {
        taskId: 'T2',
        instanceId: 'inst-t2',
        agentId: 'spawn-agent-t2',
        provider: 'claude-code',
        pid: null,
        pgid: null,
        worktree: join(env.tempDir, 'wt-T2'),
        leadMailbox: null,
        sessionId: WORKER,
      },
      env.tempDir,
    );

    const exited = await markWorkerExited({ instanceId: 'inst-t2' }, 'complete', env.tempDir);

    expect(exited.emitted).toBe(true);
    expect((await getSession(WORKER, env.tempDir))?.status).toBe('orphaned');
    expect(readWorktreeTaskLock(hash, 'T2')).toBeNull();
    // The lead's session and lock are untouched.
    expect((await getSession(LEAD, env.tempDir))?.status).toBe('active');
    expect(readWorktreeTaskLock(hash, 'T1')?.sessionId).toBe(LEAD);
  });

  it('AC2: gc --workers dry-runs, then orphans only dead spawned workers and frees their locks', async () => {
    const old = now - 14 * DAY_MS;
    await seed(LEAD, old, undefined, 'T1');
    await seed(HUMAN, old);
    await seed(WORKER, old, LEAD, 'T2');
    await seed(WORKER_LIVE, old, LEAD, 'T3');
    await recordWorker(
      {
        taskId: 'T3',
        instanceId: 'inst-t3',
        agentId: 'spawn-agent-t3',
        provider: 'claude-code',
        pid: 424242,
        pgid: null,
        worktree: join(env.tempDir, 'wt-T3'),
        leadMailbox: null,
        sessionId: WORKER_LIVE,
      },
      env.tempDir,
    );
    const opts = { callerSessionId: null, now, isAlive: (pid: number) => pid === 424242 };

    const preview = await gcSessions(
      env.tempDir,
      { maxAgeDays: 3, workers: true, dryRun: true },
      opts,
    );
    expect(preview).toEqual({ orphaned: [WORKER], removed: [], locksReleased: [], dryRun: true });
    expect((await getSession(WORKER, env.tempDir))?.status).toBe('active');
    expect(readWorktreeTaskLock(hash, 'T2')?.sessionId).toBe(WORKER);

    const swept = await gcSessions(env.tempDir, { maxAgeDays: 3, workers: true }, opts);
    expect(swept).toEqual({ orphaned: [WORKER], removed: [], locksReleased: ['T2'] });
    expect((await getSession(WORKER, env.tempDir))?.status).toBe('orphaned');
    expect(readWorktreeTaskLock(hash, 'T2')).toBeNull();
    for (const id of [LEAD, HUMAN, WORKER_LIVE]) {
      expect((await getSession(id, env.tempDir))?.status).toBe('active');
    }
    expect(readWorktreeTaskLock(hash, 'T1')?.sessionId).toBe(LEAD);
    expect(readWorktreeTaskLock(hash, 'T3')?.sessionId).toBe(WORKER_LIVE);
  });

  it('never selects or retires a spawned lead: spawned for an epic, or one that spawned others', async () => {
    const old = now - 14 * DAY_MS;
    await seedTasks(env.accessor, [
      { id: 'T900', title: 'Epic', type: 'epic', status: 'active', priority: 'medium' },
      { id: 'T901', title: 'Task', type: 'task', status: 'active', priority: 'medium' },
    ]);
    const EPIC_LEAD = 'ses_20261113000000_lead01';
    const PARENT = 'ses_20261113000000_lead02';
    await env.accessor.upsertSingleSession({
      ...session(EPIC_LEAD, old),
      agentHandle: 'agent-t900',
    });
    expect(await setSessionSpawnedBy(EPIC_LEAD, LEAD, env.tempDir)).toBe(true);
    await env.accessor.upsertSingleSession({ ...session(PARENT, old), agentHandle: 'agent-t901' });
    expect(await setSessionSpawnedBy(PARENT, LEAD, env.tempDir)).toBe(true);
    await seed(WORKER, old, PARENT, 'T2');
    const opts = { callerSessionId: null, now, isAlive: () => false };

    const preview = await gcSessions(
      env.tempDir,
      { maxAgeDays: 3, workers: true, dryRun: true },
      opts,
    );
    expect(preview.orphaned).toEqual([WORKER]);
    expect(await retireSpawnedWorkerSession(env.tempDir, EPIC_LEAD)).toBe(false);
    expect(await retireSpawnedWorkerSession(env.tempDir, PARENT)).toBe(false);
    expect((await getSession(EPIC_LEAD, env.tempDir))?.status).toBe('active');
    expect((await getSession(PARENT, env.tempDir))?.status).toBe('active');
  });

  it("AC3: gc never orphans the caller's own session or one active in the last hour", async () => {
    await seed(LEAD, now - 33 * DAY_MS);
    await seed(HUMAN, now - 10 * 60 * 1000);
    await seed(WORKER, now - 2 * DAY_MS);

    const preview = await gcSessions(
      env.tempDir,
      { maxAgeDays: 0, dryRun: true },
      { callerSessionId: LEAD, now },
    );
    expect(preview.orphaned).toEqual([WORKER]);
    expect(preview.dryRun).toBe(true);
    expect((await getSession(WORKER, env.tempDir))?.status).toBe('active');

    const result = await gcSessions(env.tempDir, { maxAgeDays: 0 }, { callerSessionId: LEAD, now });
    expect(result.orphaned).toEqual([WORKER]);
    expect((await getSession(LEAD, env.tempDir))?.status).toBe('active');
    expect((await getSession(HUMAN, env.tempDir))?.status).toBe('active');
  });
});
