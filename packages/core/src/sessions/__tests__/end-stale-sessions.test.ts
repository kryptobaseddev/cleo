/**
 * Bulk-end stale sessions: `cleo session end --stale <age>` (T14708).
 *
 * - AC1: a dry run lists the stale sessions and writes nothing; `apply` marks
 *   them `ended` and keeps every record;
 * - AC2: the caller, a session active within the age, one holding a live claim
 *   and one a live agent runs are never selected;
 * - AC3: one backup is requested for the whole batch.
 *
 * Real task store under an isolated CLEO_HOME (worktree-lock release is the
 * shared `releaseSessionWorktreeLocks` path the gc tests cover).
 *
 * @task T14708
 */

import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordWorker } from '../../orchestrate/worker-records.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { getSession } from '../../store/session-store.js';
import { endStaleSessions } from '../index.js';

const CALLER = 'ses_20261101000000_caller';
const STALE_A = 'ses_20261110000000_stale1';
const STALE_B = 'ses_20261110000000_stale2';
const RECENT = 'ses_20261205000000_recent';
const CLAIMING = 'ses_20261110000000_claim0';
const LIVE_AGENT = 'ses_20261110000000_agent0';
const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_PID = 434343;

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

describe('cleo session end --stale (T14708)', () => {
  let env: TestDbEnv;
  const now = Date.now();
  const old = now - 20 * DAY_MS;

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    vi.stubEnv('CLEO_SESSION_ID', '');
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Claimed', status: 'pending', priority: 'medium' },
    ]);
    for (const id of [CALLER, STALE_A, STALE_B, CLAIMING, LIVE_AGENT]) {
      await env.accessor.upsertSingleSession(session(id, old));
    }
    await env.accessor.upsertSingleSession(session(RECENT, now - DAY_MS));
    await env.accessor.claimTask('T001', { sessionId: CLAIMING, agentId: null, mode: 'acquire' });
    await recordWorker(
      {
        taskId: 'T3',
        instanceId: 'inst-t3',
        agentId: 'spawn-agent-t3',
        provider: 'claude-code',
        pid: LIVE_PID,
        pgid: null,
        worktree: join(env.tempDir, 'wt-T3'),
        leadMailbox: null,
        sessionId: LIVE_AGENT,
      },
      env.tempDir,
    );
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  it('dry-runs, then ends only unguarded stale sessions with one backup, keeping records', async () => {
    const requestBackup = vi.fn(async () => undefined);
    const opts = {
      callerSessionId: CALLER,
      now,
      isAlive: (pid: number) => pid === LIVE_PID,
      requestBackup,
    };
    const params = { stale: '7d', staleAgeMs: 7 * DAY_MS };
    const excluded = [
      { sessionId: CALLER, reason: 'caller' },
      { sessionId: CLAIMING, reason: 'live-claim' },
      { sessionId: LIVE_AGENT, reason: 'live-agent' },
    ];

    const preview = await endStaleSessions(env.tempDir, params, opts);
    expect(preview.ended.sort()).toEqual([STALE_A, STALE_B]);
    expect(preview.excluded).toEqual(expect.arrayContaining(excluded));
    expect(preview.excluded).toHaveLength(3);
    expect(preview).toMatchObject({ recent: 1, dryRun: true, backupRequested: false });
    expect((await getSession(STALE_A, env.tempDir))?.status).toBe('active');
    expect(requestBackup).not.toHaveBeenCalled();

    const applied = await endStaleSessions(env.tempDir, { ...params, apply: true }, opts);
    expect(applied.ended.sort()).toEqual([STALE_A, STALE_B]);
    expect(applied).toMatchObject({ dryRun: false, backupRequested: true });
    expect(requestBackup).toHaveBeenCalledTimes(1);
    for (const id of [STALE_A, STALE_B]) {
      const row = await getSession(id, env.tempDir);
      expect(row?.status).toBe('ended');
      expect(row?.endedAt).toBeTruthy();
    }
    for (const id of [CALLER, RECENT, CLAIMING, LIVE_AGENT]) {
      expect((await getSession(id, env.tempDir))?.status).toBe('active');
    }
  });

  it('never selects a session active within the last hour, whatever the age', async () => {
    const result = await endStaleSessions(
      env.tempDir,
      { stale: '1s', staleAgeMs: 1000, apply: true },
      { callerSessionId: CALLER, now: now - 20 * DAY_MS + 60_000, requestBackup: async () => {} },
    );
    expect(result.ended).toEqual([]);
    expect(result.backupRequested).toBe(false);
  });
});
