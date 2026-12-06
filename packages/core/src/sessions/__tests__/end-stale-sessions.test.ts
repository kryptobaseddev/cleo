/**
 * Bulk-end stale sessions: `cleo session end --stale <age>` (T14708).
 *
 * - AC1: a dry run lists the stale sessions and writes nothing; `apply` marks
 *   them `ended` and keeps every record;
 * - AC2: the caller, a session active within the age, one holding a live claim,
 *   one a live agent runs and one bound to a still-running harness (same pid
 *   and start time) are never selected; a recycled harness pid is not live;
 * - AC3: one backup is requested for the whole batch, also when a write fails
 *   partway (the result names the sessions ended before it).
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
import { bindTerminalToSession, getSession } from '../../store/session-store.js';
import { endStaleSessions } from '../index.js';
import { readProcessEntry, type TerminalKey } from '../terminal-identity.js';

const CALLER = 'ses_20261101000000_caller';
const STALE_A = 'ses_20261110000000_stale1';
const STALE_B = 'ses_20261110000000_stale2';
const RECENT = 'ses_20261205000000_recent';
const CLAIMING = 'ses_20261110000000_claim0';
const LIVE_AGENT = 'ses_20261110000000_agent0';
const HARNESS = 'ses_20261110000000_harnes';
const DAY_MS = 24 * 60 * 60 * 1000;
const LIVE_PID = 434343;

/** A harness binding key for this test process, with the given start time. */
function harnessKey(startedAt: string): TerminalKey {
  return { key: `harness:claude:${process.pid}@${startedAt}`, source: 'process', kind: 'harness' };
}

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
    for (const id of [CALLER, STALE_A, STALE_B, CLAIMING, LIVE_AGENT, HARNESS]) {
      await env.accessor.upsertSingleSession(session(id, old));
    }
    await env.accessor.upsertSingleSession(session(RECENT, now - DAY_MS));
    // HARNESS: an idle lead/human tab whose harness (this process) still runs.
    // STALE_A: bound to the same pid under another start time (a recycled pid).
    const started = readProcessEntry(process.pid)?.startedAt;
    expect(started).toBeTruthy();
    await bindTerminalToSession(HARNESS, env.tempDir, [harnessKey(String(started))]);
    await bindTerminalToSession(STALE_A, env.tempDir, [harnessKey('Thu Jan 1 00:00:00 1970')]);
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
      { sessionId: HARNESS, reason: 'live-harness' },
    ];

    const preview = await endStaleSessions(env.tempDir, params, opts);
    expect(preview.ended.sort()).toEqual([STALE_A, STALE_B]);
    expect(preview.excluded).toEqual(expect.arrayContaining(excluded));
    expect(preview.excluded).toHaveLength(4);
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
    for (const id of [CALLER, RECENT, CLAIMING, LIVE_AGENT, HARNESS]) {
      expect((await getSession(id, env.tempDir))?.status).toBe('active');
    }
  });

  it('a write failing partway reports the sessions already ended and still takes the backup', async () => {
    const requestBackup = vi.fn(async () => undefined);
    let writes = 0;
    const result = await endStaleSessions(
      env.tempDir,
      { stale: '7d', staleAgeMs: 7 * DAY_MS, apply: true },
      {
        callerSessionId: CALLER,
        now,
        isAlive: (pid: number) => pid === LIVE_PID,
        requestBackup,
        writeSession: async (row) => {
          writes += 1;
          if (writes === 2) throw new Error('disk full');
          await env.accessor.upsertSingleSession(row);
        },
      },
    );
    expect(result.ended).toHaveLength(1);
    expect(result.failed).toMatchObject({ message: 'disk full' });
    expect([STALE_A, STALE_B]).toContain(result.failed?.sessionId);
    expect(result.backupRequested).toBe(true);
    expect(requestBackup).toHaveBeenCalledTimes(1);
    expect((await getSession(result.ended[0] ?? '', env.tempDir))?.status).toBe('ended');
    expect((await getSession(result.failed?.sessionId ?? '', env.tempDir))?.status).toBe('active');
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
