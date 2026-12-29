/**
 * Automatic session ends (T16284).
 *
 * - AC1: no sweep ends an idle session whose recorded program still runs;
 * - AC2: every automatic end stores its reason, command and time, and
 *   `session show` returns them;
 * - AC3: resuming such a session names the command that takes each former
 *   claim back, unless somebody else took it.
 *
 * Real task store under an isolated CLEO_HOME.
 *
 * @task T16284
 */

import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endLeadSession } from '../../orchestrate/lead-records.js';
import { sessionEnd, sessionResume, sessionShow } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  setSessionSpawnedBy,
} from '../../store/session-store.js';
import { defaultMergeCloseDeps } from '../../tasks/merge-close.js';
import { endingCommand } from '../auto-end.js';
import { cleanupSessions, endStaleSessions, gcSessions } from '../index.js';
import { supersedeImplicitSession } from '../orphan-recovery.js';
import { orphanSessionsAndReleaseLocks } from '../retire-worker-session.js';
import { readProcessEntry, type TerminalKey } from '../terminal-identity.js';

const RUNNING = 'ses_20261110000000_runnin';
const GONE = 'ses_20261110000000_gone00';
const OTHER = 'ses_20261110000000_other0';
const HOUR_MS = 60 * 60 * 1000;
const TWO_HOURS = { stale: '2h', staleAgeMs: 2 * HOUR_MS, apply: true };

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

describe('automatic session ends (T16284)', () => {
  let env: TestDbEnv;
  const now = Date.now();
  const opts = { callerSessionId: null, now, isAlive: () => false, requestBackup: async () => {} };

  /** An idle session bound to this test process, started now or under a recycled pid. */
  async function seed(id: string, idleMs: number, startedAt: string): Promise<void> {
    await env.accessor.upsertSingleSession(session(id, now - idleMs));
    const key: TerminalKey = {
      key: `harness:claude:${process.pid}@${startedAt}`,
      source: 'process',
      kind: 'harness',
    };
    await bindTerminalToSession(id, env.tempDir, [key]);
  }

  async function seedBoth(idleMs: number): Promise<void> {
    await seed(RUNNING, idleMs, String(readProcessEntry(process.pid)?.startedAt));
    await seed(GONE, idleMs, 'Thu Jan 1 00:00:00 1970');
  }

  const status = async (id: string) => (await getSession(id, env.tempDir))?.status;
  const shownEnd = async (id: string) => {
    const shown = await sessionShow(env.tempDir, id);
    return shown.success ? shown.data.autoEnd : undefined;
  };

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    vi.stubEnv('CLEO_SESSION_ID', '');
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'One', status: 'pending', priority: 'medium' },
      { id: 'T002', title: 'Two', status: 'pending', priority: 'medium' },
    ]);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  it.each([
    ['session end --stale', 2.5, 'ended', () => endStaleSessions(env.tempDir, TWO_HOURS, opts)],
    ['session gc', 2.5, 'orphaned', () => gcSessions(env.tempDir, { maxAgeDays: 2 / 24 }, opts)],
    ['the 7-day cleanup', 8 * 24, 'ended', () => cleanupSessions(env.tempDir)],
  ])('AC1+AC2: %s keeps an idle running program and records the other end', async (_name, hours, ended, sweep) => {
    await seedBoth(hours * HOUR_MS);

    await sweep();

    expect(await status(RUNNING)).toBe('active');
    expect(await shownEnd(RUNNING)).toBeUndefined();
    const gone = await getSession(GONE, env.tempDir);
    expect(gone?.status).toBe(ended);
    expect(await shownEnd(GONE)).toEqual({
      reason: expect.stringMatching(/idle|inactivity/),
      command: endingCommand(),
      at: gone?.endedAt,
    });
  });

  it('the 7-day cleanup keeps an old session that was active today', async () => {
    await env.accessor.upsertSingleSession({
      ...session(GONE, now - HOUR_MS),
      startedAt: new Date(now - 9 * 24 * HOUR_MS).toISOString(),
    });
    expect((await cleanupSessions(env.tempDir)).autoEnded).toEqual([]);
  });

  it('AC2: a worker exit and an explicit start over an implicit session store their reason', async () => {
    await env.accessor.upsertSingleSession(session(GONE, now));
    await env.accessor.upsertSingleSession({ ...session(OTHER, now), notes: ['kept'] });

    await orphanSessionsAndReleaseLocks(env.tempDir, [session(GONE, now)], 'its worker exited');
    await supersedeImplicitSession(env.tempDir, OTHER);

    expect((await shownEnd(GONE))?.reason).toBe('its worker exited');
    expect((await shownEnd(OTHER))?.reason).toContain('replaced by an explicit session start');
    expect((await getSession(OTHER, env.tempDir))?.notes?.[0]).toBe('kept');
  });

  it('AC1+AC2: the merge sweep keeps a running worker for a retry and records the other end', async () => {
    await seedBoth(HOUR_MS);
    for (const id of [RUNNING, GONE]) {
      const row = await getSession(id, env.tempDir);
      if (!row) throw new Error('not seeded');
      await env.accessor.upsertSingleSession({
        ...row,
        agentHandle: 'agent-t001',
        taskWork: { taskId: 'T001', setAt: row.startedAt },
      });
      expect(await setSessionSpawnedBy(id, OTHER, env.tempDir)).toBe(true);
    }
    const sweep = async (dryRun: boolean) =>
      defaultMergeCloseDeps.endTaskSessions?.(env.tempDir, ['T001'], dryRun);

    expect(await sweep(true)).toEqual([GONE]);
    await expect(sweep(false)).rejects.toThrow(`${RUNNING}: its program still runs`);

    expect(await status(RUNNING)).toBe('active');
    expect((await shownEnd(GONE))?.reason).toContain('T001 merged');
  });

  it.each([
    ['the runner or the reaper', () => endLeadSession(GONE, 'lead exited', env.tempDir)],
    [
      'the hook of its harness',
      async () => {
        vi.stubEnv('CLEO_AUTO_END', '1');
        const ended = await sessionEnd(env.tempDir, 'lead exited', { sessionId: GONE });
        vi.stubEnv('CLEO_AUTO_END', undefined);
        expect(ended).toMatchObject({ success: true });
      },
    ],
  ])('AC2+AC3: a lead exit seen by %s is recorded and its claims are offered back', async (_by, end) => {
    await env.accessor.upsertSingleSession(session(GONE, now));
    await env.accessor.claimTask('T001', { sessionId: GONE, agentId: null, mode: 'acquire' });

    await end();

    const gone = await getSession(GONE, env.tempDir);
    expect(await shownEnd(GONE)).toMatchObject({ reason: 'lead exited', at: gone?.endedAt });
    expect(await sessionResume(env.tempDir, GONE)).toMatchObject({
      success: true,
      data: { formerClaims: [{ taskId: 'T001', claim: 'cleo claim T001' }] },
    });
  });

  it('AC2: an end the agent asked for is not recorded as automatic', async () => {
    await env.accessor.upsertSingleSession(session(GONE, now));
    expect(await sessionEnd(env.tempDir, 'done', { sessionId: GONE })).toMatchObject({
      success: true,
    });
    expect(await shownEnd(GONE)).toBeUndefined();
  });

  it('AC2: the command names verbs and flags, never values', () => {
    const run = (...args: string[]) => endingCommand(['node', '/x/bin/cleo.js', ...args]);
    expect(run('session', 'end', '--stale', '2h', '--apply')).toBe(
      'cleo session end --stale --apply',
    );
    expect(run('find', 'My Secret', '--note=token')).toBe('cleo find --note');
  });

  it('AC3: resume offers the former claims nobody else took, and only for that end', async () => {
    await seed(GONE, 3 * HOUR_MS, 'Thu Jan 1 00:00:00 1970');
    await env.accessor.upsertSingleSession(session(OTHER, now));
    const claim = (taskId: string, sessionId: string) =>
      env.accessor.claimTask(taskId, { sessionId, agentId: null, mode: 'acquire' });
    await claim('T001', GONE);
    await claim('T002', GONE);
    // The leases have lapsed by the time the sweep looks.
    const later = { ...opts, now: now + 24 * HOUR_MS };
    await endStaleSessions(env.tempDir, TWO_HOURS, { ...later, callerSessionId: OTHER });
    expect(await status(GONE)).toBe('ended');
    await claim('T002', OTHER);

    const resumed = await sessionResume(env.tempDir, GONE);
    expect(resumed).toMatchObject({
      success: true,
      data: { formerClaims: [{ taskId: 'T001', claim: 'cleo claim T001' }] },
    });

    // An end its own agent asked for offers nothing, although the old record is still there.
    await env.accessor.upsertSingleSession({
      ...session(GONE, now),
      status: 'ended',
      endedAt: new Date(now + 48 * HOUR_MS).toISOString(),
      notes: (await getSession(GONE, env.tempDir))?.notes,
    });
    const again = await sessionResume(env.tempDir, GONE);
    expect(again.success && again.data.formerClaims).toBeUndefined();
  });
});
