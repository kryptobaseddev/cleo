/**
 * Leased task claims (T12502 · epic T12497), in one process.
 *
 * `task-claims-multiprocess.test.ts` proves the compare-and-set across real
 * processes; this file covers the lease lifecycle:
 *
 *  - `cleo start` takes the caller session's lease; the human assignee is
 *    untouched (AC3);
 *  - a second session is refused with `E_TASK_CLAIMED` naming the holder and
 *    lease expiry, and nothing it would have written is written (AC1);
 *  - an expired lease still blocks a plain start, is taken with `--take-over`
 *    (audited), and a live one only with `--force-claim` (audited) (AC2);
 *  - renew (heartbeat and explicit), stop, completion, session end and
 *    session deletion release or extend the lease;
 *  - spawn takes the lease for the spawned session, hands it over from the
 *    orchestrator, and is refused by a foreign holder.
 *
 * @task T12502
 * @epic T12497
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  ExitCode,
  type Session,
  type TaskClaimedDetails,
  type WorktreeLockRecord,
} from '@cleocode/contracts';
import {
  computeProjectHash,
  resolveTaskWorktreePath,
  resolveWorktreeTaskLockPath,
} from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CleoError } from '../../errors.js';
import { pivotTask } from '../../orchestrate/pivot.js';
import { writeAgentLease } from '../../resources/agent-lease.js';
import {
  CLAIM_KEEPALIVE_MS,
  renewClaimsOfHookProcess,
  renewInvokingSessionClaims,
} from '../../resources/claim-keepalive.js';
import { readFocusState } from '../../sessions/focus-state-store.js';
import { gcSessions } from '../../sessions/index.js';
import { readProcessEntry } from '../../sessions/terminal-identity.js';
import { abandonSpawnSession, requireSpawnSession } from '../../spawn/agent-identity.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { bindTerminalToSession, endSession } from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { DEFAULT_TASK_CLAIM_LEASE_MS, isLiveClaim, setClaimClock } from '../../store/task-claim.js';
import { taskVersion } from '../../store/task-version.js';
import { taskClaim } from '../../tasks/engine-wrap-ops.js';
import {
  claimSpawnedTask,
  renewClaimsForSession,
  renewStaleSessionClaims,
  startTask,
  stopTask,
} from '../index.js';

const ENV_KEYS = [
  'CLEO_ROOT',
  'CLEO_PROJECT_ROOT',
  'CLEO_DIR',
  'CLEO_SESSION_ID',
  'CLEO_SESSION',
  'CLAUDE_SESSION_ID',
  'AIDER_SESSION_ID',
  'CLEO_AGENT_ID',
  'CLEO_CLAIM_LEASE_MINUTES',
];

const SES_A = 'ses_20260929000001_aaaaaa';
const SES_B = 'ses_20260929000002_bbbbbb';
const SES_C = 'ses_20260929000003_cccccc';

/** Run `fn` as the process bound to `sessionId` (or unbound for `null`). */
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

/** Capture the CleoError a promise rejects with. */
async function rejection(p: Promise<unknown>): Promise<CleoError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof CleoError) return err;
    throw err;
  }
  throw new Error('expected a rejection');
}

function session(id: string): Session {
  const now = new Date().toISOString();
  return {
    id,
    name: `session-${id}`,
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: now,
    agentHandle: `agent-${id.slice(-6)}`,
  };
}

describe('leased task claims (T12502)', () => {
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
      { id: 'T002', title: 'Other', status: 'pending', priority: 'medium' },
    ]);
    await env.accessor.updateTaskFields('T001', { assignee: 'keaton' });
    await env.accessor.upsertSingleSession(session(SES_A));
    await env.accessor.upsertSingleSession(session(SES_B));
  });

  afterEach(async () => {
    await env.cleanup();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const start = (sessionId: string | null, taskId = 'T001', opts = {}) =>
    as(sessionId, () => startTask(taskId, env.tempDir, env.accessor, opts));

  /** Push T001's lease into the past (simulates a holder that stopped renewing). */
  const expireLease = () =>
    env.accessor.updateTaskFields(
      'T001',
      { leaseExpiresAt: '2000-01-01T00:00:00.000Z' },
      { keepVersion: true },
    );

  it('start takes the session lease and leaves the human assignee alone (AC1, AC3)', async () => {
    const result = await start(SES_A);
    expect(result.claim).toMatchObject({ sessionId: SES_A, agentId: 'agent-aaaaaa' });
    const task = await env.accessor.loadSingleTask('T001');
    expect(task?.assignee).toBe('keaton');
    expect(task?.claim?.sessionId).toBe(SES_A);
    expect(Date.parse(task?.claim?.leaseExpiresAt ?? '')).toBeGreaterThan(Date.now());
  });

  it('a one-minute claim reads active, then pending once the fake clock passes its lease, with no write (T14268 AC5)', async () => {
    process.env['CLEO_CLAIM_LEASE_MINUTES'] = '1';
    await start(SES_A);
    const leased = await env.accessor.loadSingleTask('T001');
    expect(leased?.status).toBe('active');
    const activeIds = async () =>
      (await env.accessor.queryTasks({ status: 'active' })).tasks.map((t) => t.id);
    expect(await activeIds()).toEqual(['T001']);

    setClaimClock(() => Date.parse(leased?.claim?.leaseExpiresAt ?? '') + 1000);
    try {
      const lapsed = await env.accessor.loadSingleTask('T001');
      expect(lapsed?.status).toBe('pending');
      expect(await activeIds()).toEqual([]);
      expect(taskVersion(lapsed)).toBe(taskVersion(leased));
    } finally {
      setClaimClock(null);
    }
  });

  it('a second session is refused with E_TASK_CLAIMED naming the holder; nothing is written (AC1)', async () => {
    await start(SES_A);
    const before = await env.accessor.loadSingleTask('T001');
    const err = await rejection(start(SES_B));
    expect(err.code).toBe(ExitCode.TASK_CLAIMED);
    expect(err.toLAFSError().code).toBe('E_TASK_CLAIMED');
    expect(err.message).toContain(SES_A);
    const expected: Partial<TaskClaimedDetails> = {
      field: 'claimedBySession',
      taskId: 'T001',
      expired: false,
      override: '--force-claim',
    };
    expect(err.details).toMatchObject({
      ...expected,
      holder: { sessionId: SES_A, leaseExpiresAt: before?.claim?.leaseExpiresAt },
      requester: { sessionId: SES_B },
    });
    // The refused start wrote nothing: no focus for B, no version change.
    expect(await readFocusState(env.accessor, SES_B)).toBeNull();
    const after = await env.accessor.loadSingleTask('T001');
    expect(taskVersion(after)).toBe(taskVersion(before));
    expect(after?.claim?.sessionId).toBe(SES_A);
  });

  it('an unbound caller is refused (E_SESSION_UNBOUND) and takes no lease (T12501)', async () => {
    // Before T12501 AC2 an unbound start went through lease-less and wrote the
    // shared legacy focus key. It is now refused before anything is written.
    const free = await rejection(start(null, 'T002'));
    expect(free.code).toBe(ExitCode.SESSION_UNBOUND);
    expect((await env.accessor.loadSingleTask('T002'))?.claim).toBeUndefined();
    await start(SES_A);
    const err = await rejection(start(null));
    expect(err.code).toBe(ExitCode.SESSION_UNBOUND);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);
  });

  it('the holder re-starting renews its own lease without moving the version', async () => {
    const first = await start(SES_A);
    const v = taskVersion(await env.accessor.loadSingleTask('T001'));
    await expireLease();
    const again = await start(SES_A);
    expect(again.claim?.claimedAt).toBe(first.claim?.claimedAt);
    expect(Date.parse(again.claim?.leaseExpiresAt ?? '')).toBeGreaterThan(Date.now());
    expect(taskVersion(await env.accessor.loadSingleTask('T001'))).toBe(v);
  });

  it('an expired lease blocks a plain start and is taken over explicitly, audited (AC2)', async () => {
    await start(SES_A);
    await expireLease();
    const err = await rejection(start(SES_B));
    expect(err.details).toMatchObject({ expired: true, override: '--take-over' });
    expect(err.fix).toContain('--take-over');

    const taken = await start(SES_B, 'T001', { takeOver: true });
    expect(taken.claim?.sessionId).toBe(SES_B);
    const audit = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: ['task_claim_takeover'],
    });
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]?.beforeJson ?? '{}')).toMatchObject({ sessionId: SES_A });
    expect(JSON.parse(audit[0]?.detailsJson ?? '{}')).toMatchObject({ leaseExpired: true });
  });

  it('T15905 acquires a restored expired lease from an ended session once and audits both holders', async () => {
    const leaseExpiresAt = '2000-01-01T00:00:00.000Z';
    await env.accessor.upsertSingleSession({ ...session(SES_A), status: 'ended' });
    await env.accessor.updateTaskFields('T001', {
      claimedBySession: SES_A,
      leaseExpiresAt,
      claimEpoch: 7,
    });
    const stale = await as(SES_B, () =>
      taskClaim(env.tempDir, { taskId: 'T001', expectedEpoch: 6 }),
    );
    expect(stale.error?.code).toBe('E_TASK_CLAIMED');
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);

    const acquired = await as(SES_B, () => taskClaim(env.tempDir, { taskId: 'T001' }));
    expect(acquired.success).toBe(true);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toMatchObject({
      sessionId: SES_B,
      epoch: 8,
    });
    const audit = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: ['task_claim_takeover'],
    });
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]?.beforeJson ?? '{}')).toMatchObject({
      sessionId: SES_A,
      leaseExpiresAt,
      epoch: 7,
    });
    expect(JSON.parse(audit[0]?.afterJson ?? '{}')).toMatchObject({ sessionId: SES_B, epoch: 8 });
    expect(JSON.parse(audit[0]?.detailsJson ?? '{}')).toMatchObject({
      mode: 'acquire',
      leaseExpired: true,
    });
  });

  it('T15905 respects a reservation even if an ended worker’s expired claim is restored', async () => {
    await start(SES_A);
    await env.accessor.unclaimTask('T001', {
      sessionId: SES_A,
      reserveFor: 'other@local',
      reserveUntil: new Date(Date.now() + 60_000).toISOString(),
    });
    await env.accessor.upsertSingleSession({ ...session(SES_A), status: 'ended' });
    await env.accessor.updateTaskFields('T001', {
      claimedBySession: SES_A,
      leaseExpiresAt: '2000-01-01T00:00:00.000Z',
    });
    const result = await as(SES_B, () => taskClaim(env.tempDir, { taskId: 'T001' }));
    expect(result.error?.code).toBe('E_TASK_RESERVED');
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);
  });

  it('T15905 refuses an ended lease without proof of expiry', async () => {
    await env.accessor.upsertSingleSession({ ...session(SES_A), status: 'ended' });
    await env.accessor.updateTaskFields('T001', { claimedBySession: SES_A, leaseExpiresAt: null });
    await expect(
      env.accessor.updateTaskFields('T001', { leaseExpiresAt: 'invalid' }),
    ).rejects.toThrow(/ISO-8601/);
    const result = await as(SES_B, () => taskClaim(env.tempDir, { taskId: 'T001' }));
    expect(result.error?.code).toBe('E_TASK_CLAIMED');
  });

  it.each([
    ['active', true, true],
    ['missing', true, true],
    ['suspended', true, true],
    ['orphaned', true, true],
    ['ended', false, true],
    ['orphaned', false, true],
    ['active', false, false],
    ['suspended', false, false],
    ['missing', false, false],
  ] as const)('claim, start and pivot explain holder status %s (expired=%s, takeover=%s)', async (status, expired, takeover) => {
    // Simulate a restored claim after the session-end trigger already ran.
    const missing = status === 'missing';
    const sessionId = missing ? SES_C : SES_A;
    if (!missing) await env.accessor.upsertSingleSession({ ...session(SES_A), status });
    const leaseExpiresAt = new Date(Date.now() + (expired ? -60_000 : 600_000)).toISOString();
    await env.accessor.updateTaskFields('T001', { claimedBySession: sessionId, leaseExpiresAt });
    await start(SES_B, 'T002');
    const claim = await as(SES_B, () => taskClaim(env.tempDir, { taskId: 'T001' }));
    const startError = await rejection(start(SES_B));
    const pivotError = await rejection(
      as(SES_B, () =>
        pivotTask('T002', 'T001', {
          reason: 'switch',
          projectRoot: env.tempDir,
          accessor: env.accessor,
        }),
      ),
    );
    for (const error of [claim.error, startError, pivotError]) {
      expect(
        error instanceof CleoError ? error.toLAFSError().code : error?.code,
        error?.message,
      ).toBe('E_TASK_CLAIMED');
      expect(error?.details).toMatchObject({
        expired,
        holder: {
          sessionId,
          sessionName: missing ? null : session(sessionId).name,
          sessionStatus: missing ? null : status,
          leaseExpiresAt,
        },
        override: takeover ? '--take-over' : '--force-claim',
      });
      if (takeover) {
        expect(error?.fix).toContain('cleo claim T001 --take-over');
        expect(error?.fix).not.toMatch(/owner|--force-claim/i);
      } else {
        // T15922: the next working command is named, but only from the lease expiry on.
        expect(error?.fix).toMatch(
          new RegExp(`wait until ${leaseExpiresAt} .*cleo claim T001 --take-over.*owner decision`),
        );
      }
    }
    expect((await readFocusState(env.accessor, SES_B))?.currentTask).toBe('T002');
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.leaseExpiresAt).toBe(leaseExpiresAt);
    const result = await as(SES_B, () =>
      taskClaim(env.tempDir, { taskId: 'T001', takeOver: true }),
    );
    expect(result.success).toBe(takeover);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(
      takeover ? SES_B : sessionId,
    );
    const audit = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: ['task_claim_takeover'],
    });
    expect(audit).toHaveLength(takeover ? 1 : 0);
    if (takeover && !expired) {
      expect(JSON.parse(audit[0]?.detailsJson ?? '{}')).toMatchObject({
        leaseExpired: false,
        proof: { state: 'gone', reason: 'session-ended', sessionStatus: status },
      });
    }
  });

  describe('--take-over on a running lease (T15922)', () => {
    const MINUTE = 60_000;
    const children: ChildProcess[] = [];

    beforeEach(() => {
      vi.stubEnv('HOME', env.tempDir);
      vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    });

    async function kill(child: ChildProcess): Promise<void> {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }

    afterEach(async () => {
      await Promise.all(children.splice(0).map(kill));
      vi.unstubAllEnvs();
    });

    /** Session A holds T001 and T002 from a real process, all last seen `minutes` ago. */
    async function holder(minutes: number): Promise<ChildProcess> {
      const child = spawn('sleep', ['120'], { stdio: 'ignore' });
      children.push(child);
      await once(child, 'spawn');
      const at = new Date(Date.now() - minutes * MINUTE).toISOString();
      await env.accessor.upsertSingleSession({
        ...session(SES_A),
        startedAt: at,
        lastActivity: at,
        notes: ['unfinished: push the branch'],
      });
      const entry = readProcessEntry(child.pid as number);
      const key = `harness:claude:${entry?.pid}@${entry?.startedAt}`;
      await bindTerminalToSession(SES_A, env.tempDir, [
        { key, source: 'process', kind: 'harness' },
      ]);
      for (const taskId of ['T001', 'T002']) {
        await env.accessor.claimTask(taskId, {
          sessionId: SES_A,
          agentId: 'agent-aaaaaa',
          mode: 'acquire',
          now: at,
        });
      }
      return child;
    }

    const takeOver = (taskId = 'T001') =>
      as(SES_B, () => taskClaim(env.tempDir, { taskId, takeOver: true }));

    async function takeOvers() {
      return env.accessor.queryAuditLog({ taskIds: ['T001'], actions: ['task_claim_takeover'] });
    }

    it('takes it from a killed holder, with the proof, and leaves the rest of its session', async () => {
      const child = await holder(10);
      await kill(child);
      const before = await env.accessor.loadSingleTask('T001');
      const plain = await as(SES_B, () => taskClaim(env.tempDir, { taskId: 'T001' }));
      expect(plain.error?.fix).toMatch(/process is gone.*cleo claim T001 --take-over/);
      expect(plain.error?.fix).not.toMatch(/owner|--force-claim/);

      const taken = await takeOver();
      expect(taken.error).toBeUndefined();
      expect(taken.data?.claim.sessionId).toBe(SES_B);
      const [row, ...others] = await takeOvers();
      expect(others).toEqual([]);
      expect(row?.sessionId).toBe(SES_B);
      expect(JSON.parse(row?.beforeJson ?? '{}')).toMatchObject({
        sessionId: SES_A,
        agentId: 'agent-aaaaaa',
        leaseExpiresAt: before?.claim?.leaseExpiresAt,
      });
      expect(JSON.parse(row?.detailsJson ?? '{}')).toMatchObject({
        leaseExpired: false,
        proof: { state: 'gone', reason: 'process-gone', processes: [{ pid: child.pid }] },
      });
      expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(SES_A);
      expect((await env.accessor.loadSessions({ id: SES_A }))[0]).toMatchObject({
        status: 'active',
        notes: ['unfinished: push the branch'],
      });
    });

    it('waits 5 minutes after the last beat and 6 after the last renewal of a killed holder', async () => {
      await kill(await holder(1));
      const early = await takeOver();
      const from = /From (\S+), run cleo claim T001 --take-over/.exec(early.error?.fix ?? '')?.[1];
      expect(Date.parse(from ?? '') - Date.now()).toBeGreaterThan(4 * MINUTE);
      expect(Date.parse(from ?? '') - Date.now()).toBeLessThanOrEqual(5 * MINUTE);

      // A run queued by the dead harness still renews the lease, without a session beat.
      const at = new Date(Date.now() - 10 * MINUTE).toISOString();
      await env.accessor.upsertSingleSession({
        ...session(SES_A),
        startedAt: at,
        lastActivity: at,
      });
      expect(await renewClaimsForSession(env.accessor, SES_A)).toBe(2);
      expect((await takeOver()).error?.fix).toContain('may still be running');
      expect(await takeOvers()).toEqual([]);

      // The next renewal is due after CLAIM_KEEPALIVE_MS; one that is a little late still counts.
      const renewedAt = Date.now();
      vi.useFakeTimers({ toFake: ['Date'], now: renewedAt + CLAIM_KEEPALIVE_MS + 30_000 });
      try {
        expect((await takeOver()).error?.fix).toContain('may still be running');
        vi.setSystemTime(renewedAt + CLAIM_KEEPALIVE_MS + 61_000);
        expect((await takeOver()).data?.claim.sessionId).toBe(SES_B);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['running', 'stopped'])('refuses a %s holder', async (state) => {
      const child = await holder(10);
      if (state === 'stopped') child.kill('SIGSTOP');
      const { error } = await takeOver();
      const expiry = (await env.accessor.loadSingleTask('T001'))?.claim?.leaseExpiresAt;
      expect(error?.code).toBe('E_TASK_CLAIMED');
      expect(error?.message).toContain(expiry);
      expect(error?.fix).toMatch(/^The holder is running\. Ask session/);
      expect(error?.details).toMatchObject({ holderLiveness: { state: 'live' } });
      expect(await takeOvers()).toEqual([]);
    });

    it('refuses a killed holder whose agent lease cannot be judged', async () => {
      const child = await holder(10);
      const lease = {
        id: 'L1',
        taskId: 'T001',
        projectRoot: env.tempDir,
        sessionId: SES_A,
        takenAtMs: Date.now() - 10 * MINUTE,
        expiresAtMs: Date.now() + 30 * MINUTE,
      };
      await kill(child);
      for (const over of [
        { pid: child.pid, procStartedAtMs: Date.now() - 10 * MINUTE, procHost: 'another.0' },
        {}, // no process recorded
      ]) {
        writeAgentLease({ ...lease, ...over });
        const { error } = await takeOver();
        expect(error?.fix).toContain('not proven dead');
        expect(error?.details).toMatchObject({ holderLiveness: { state: 'unknown' } });
      }
      expect(await takeOvers()).toEqual([]);
    });
  });

  it('--take-over does not take a LIVE lease; --force-claim does, audited', async () => {
    await start(SES_A);
    const err = await rejection(start(SES_B, 'T001', { takeOver: true }));
    expect(err.code).toBe(ExitCode.TASK_CLAIMED);
    const forced = await start(SES_B, 'T001', { forceClaim: true });
    expect(forced.claim?.sessionId).toBe(SES_B);
    const audit = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: ['task_claim_force'],
    });
    expect(audit).toHaveLength(1);
  });

  it.each([
    ['active', { status: 'active' }],
    ['pending', { status: 'pending' }],
    ['blocked', { status: 'blocked' }],
    ['waiting', { status: 'pending', waitingOn: 'ci', waitingFor: 'run-1' }],
  ] as const)('the heartbeat extends an expired %s claim without changing its version (T15870)', async (_state, fields) => {
    await start(SES_A);
    await env.accessor.updateTaskFields('T001', { ...fields }, { keepVersion: true });
    await expireLease();
    const before = await env.accessor.loadSingleTask('T001');
    const v = taskVersion(before);
    expect(await renewClaimsForSession(env.accessor, SES_A)).toBe(1);
    const task = await env.accessor.loadSingleTask('T001');
    expect(Date.parse(task?.claim?.leaseExpiresAt ?? '')).toBeGreaterThan(Date.now());
    expect(task?.claim).toMatchObject({ sessionId: SES_A, agentId: 'agent-aaaaaa' });
    expect(task?.claim?.claimedAt).toBe(before?.claim?.claimedAt);
    expect(taskVersion(task)).toBe(v);
    expect(await renewClaimsForSession(env.accessor, SES_B)).toBe(0);
  });

  it('T15617 waits for a competing writer before reading the release set', async () => {
    await env.accessor.claimTask('T001', { sessionId: SES_A, agentId: null, mode: 'acquire' });
    // A separate thread can commit while the main SQLite handle waits.
    const writer = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       const { DatabaseSync } = require('node:sqlite');
       const db = new DatabaseSync(workerData);
       db.exec('BEGIN IMMEDIATE');
       parentPort.postMessage('locked');
       setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);`,
      { eval: true, workerData: join(env.cleoDir, 'cleo.db') },
    );
    try {
      expect(await once(writer, 'message')).toEqual(['locked']);
      const ended = await endSession(SES_A, 'lead exited', env.tempDir);
      expect(ended?.status).toBe('ended');
      expect(ended?.stats?.claimsAtEnd?.taskIds).toEqual(['T001']);
      expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeFalsy();
    } finally {
      await writer.terminate();
    }
  });

  it('T15617 joins an existing transaction on partial end without nesting BEGIN', async () => {
    await env.accessor.claimTask('T001', { sessionId: SES_A, agentId: null, mode: 'acquire' });
    await env.accessor.transaction(async () => {
      const ended = await endSession(SES_A, 'lead exited', env.tempDir);
      expect(ended?.stats?.claimsAtEnd?.taskIds).toEqual(['T001']);
    });
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeFalsy();
  });

  it('T15617 preserves assignments when worker retirement orphans a session', async () => {
    const { orphanSessionsAndReleaseLocks } = await import(
      '../../sessions/retire-worker-session.js'
    );
    const { computeHandoff } = await import('../../sessions/handoff.js');
    await env.accessor.claimTask('T001', { sessionId: SES_A, agentId: null, mode: 'acquire' });
    await orphanSessionsAndReleaseLocks(env.tempDir, [session(SES_A)]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeFalsy();
    const history = await computeHandoff(env.tempDir, { sessionId: SES_A });
    expect(history.claimedTaskIdsAtEnd).toEqual(['T001']);
  });

  it('T15617 exposes a lead exit in the shared briefing even after a lease lapses', async () => {
    const { endLeadSession } = await import('../../orchestrate/lead-records.js');
    const { computeBriefing } = await import('../../sessions/briefing.js');
    await env.accessor.claimTask('T001', { sessionId: SES_A, agentId: null, mode: 'acquire' });
    await env.accessor.claimTask('T002', { sessionId: SES_A, agentId: null, mode: 'acquire' });
    await expireLease();
    const ended = await endLeadSession(SES_A, 'lead exited', env.tempDir);
    expect(ended?.stats?.claimsAtEnd).toEqual({
      endedAt: ended?.endedAt,
      taskIds: ['T001', 'T002'],
    });
    expect((await env.accessor.loadSingleTask('T002'))?.claim).toBeFalsy();
    expect((await computeBriefing(env.tempDir)).lastSession?.handoff).toMatchObject({
      claimedTaskIdsAtEnd: ['T001', 'T002'],
    });
    const again = await endLeadSession(SES_A, 'lead died; reaped', env.tempDir);
    expect(again?.endedAt).toEqual(ended?.endedAt);
    expect(again?.notes).toEqual(['lead exited']);
  });

  it('T15617 preserves every claim released by the end trigger, even without a note', async () => {
    const { computeHandoff, getProjectHandoff, persistHandoff } = await import(
      '../../sessions/handoff.js'
    );
    const { computeBriefing } = await import('../../sessions/briefing.js');
    const { readBriefingRecoverySection } = await import('../../sessions/briefing-recovery.js');
    const { capEnvelopeData } = await import('../../dispatch/mvi-projection.js');
    const live = Array.from({ length: 12 }, (_, i) => 'T' + (101 + i));
    await seedTasks(
      env.accessor,
      live.map((id, i) => ({ id, ...(i === 1 && { depends: [live[0]!] }) })),
    );
    const ids = ['T001', ...live];
    for (const id of ids) {
      await env.accessor.claimTask(id, { sessionId: SES_A, agentId: null, mode: 'acquire' });
    }
    await env.accessor.claimTask('T002', { sessionId: SES_B, agentId: null, mode: 'acquire' });
    await expireLease();
    const finish = async (id: string, at: string) => {
      const ending: Session = { ...session(id), status: 'ended', endedAt: at };
      await env.accessor.upsertSingleSession(ending);
      // A retry can carry the original record from before the release.
      await env.accessor.upsertSingleSession(ending);
      const handoff = await computeHandoff(env.tempDir, { sessionId: id });
      await persistHandoff(env.tempDir, id, handoff);
    };
    // T001 lapsed but the end trigger still clears this session's assignment.
    await finish(SES_A, new Date().toISOString());
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeFalsy();
    expect((await env.accessor.loadSingleTask(live[0]!))?.claim).toBeFalsy();
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(SES_B);
    const briefing = await computeBriefing(env.tempDir);
    expect(briefing.lastSession?.handoff).toMatchObject({ claimedTaskIdsAtEnd: ids, note: null });
    const capped = capEnvelopeData(
      { ...briefing, extra: 'x'.repeat(10000) },
      { fullView: 'cleo briefing --full' },
    );
    expect(capped.bytes).toBeLessThanOrEqual(8192);
    expect(capped.data).toMatchObject({
      lastSession: {
        handoff: { claimedTaskIdsAtEnd: ids.slice(0, 8), claimCountAtEnd: ids.length },
      },
    });
    await finish(SES_B, new Date(Date.now() + 1000).toISOString());
    const rows = (await getProjectHandoff(env.tempDir)).workstreams;
    expect(rows.find((r) => r.sessionId === SES_B)).toMatchObject({
      claimedTaskIdsAtEnd: ['T002'],
    });
    expect(rows.find((r) => r.sessionId === SES_A)).toMatchObject({ claimedTaskIdsAtEnd: ids });
    const section = await readBriefingRecoverySection(env.tempDir, 'projectHandoff', {
      full: true,
    });
    expect(JSON.parse(section.content!).history).toContainEqual(
      expect.objectContaining({ sessionId: SES_A, claimedTaskIdsAtEnd: ids }),
    );
    expect((await env.accessor.loadSingleTask(live[1]!))?.depends).toEqual([live[0]]);
  });

  it('T15889 advises a different worker in the same session to take over only after expiry', async () => {
    await start(SES_A);
    const worker = { sessionId: SES_A, agentId: 'agent-bbbbbb' };
    const renew = () => env.accessor.claimTask('T001', { ...worker, mode: 'renew' });
    const takeOver = () => env.accessor.claimTask('T001', { ...worker, mode: 'take-over' });
    const live = await rejection(renew());
    expect(live.code).toBe(ExitCode.TASK_CLAIMED);
    expect(live.details).toMatchObject({
      holder: { sessionName: session(SES_A).name, sessionStatus: 'active' },
      expired: false,
      override: '--force-claim',
    });
    expect(live.fix).toMatch(/active.*coordinate.*wait/i);
    expect(live.fix).toMatch(
      /wait until .*after that, if the lease is still expired, .*cleo claim T001 --take-over/i,
    );
    expect(live.fix).not.toMatch(/undefined|--force-claim/);
    expect((await rejection(takeOver())).code).toBe(ExitCode.TASK_CLAIMED);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.agentId).toBe('agent-aaaaaa');

    await expireLease();
    const expired = await rejection(renew());
    expect(expired.details).toMatchObject({ expired: true, override: '--take-over' });
    expect(expired.fix).toContain('cleo claim T001 --take-over');
    expect(await takeOver()).toMatchObject(worker);
  });

  it('explicit renew after a lapsed wait works only for the holder and preserves authorship (T15870)', async () => {
    await start(SES_A);
    await env.accessor.updateTaskFields(
      'T001',
      { waitingOn: 'ci', waitingFor: 'run-1' },
      { keepVersion: true },
    );
    const before = await env.accessor.loadSingleTask('T001');
    await expireLease();
    const err = await rejection(
      env.accessor.claimTask('T001', { sessionId: SES_B, agentId: null, mode: 'renew' }),
    );
    expect(err.code).toBe(ExitCode.TASK_CLAIMED);
    const renewed = await env.accessor.claimTask('T001', {
      sessionId: SES_A,
      agentId: 'agent-aaaaaa',
      mode: 'renew',
    });
    expect(renewed).toMatchObject({
      sessionId: SES_A,
      agentId: 'agent-aaaaaa',
      claimedAt: before?.claim?.claimedAt,
    });
    expect(Date.parse(renewed?.leaseExpiresAt ?? '')).toBeGreaterThan(Date.now());
    expect(await env.accessor.loadSingleTask('T001')).toMatchObject({
      waitingOn: 'ci',
      waitingFor: 'run-1',
      claim: { sessionId: SES_A, agentId: 'agent-aaaaaa' },
    });
  });

  it('stop releases the caller’s lease; starting another task releases the previous one', async () => {
    await start(SES_A, 'T002');
    await start(SES_A, 'T001');
    expect((await env.accessor.loadSingleTask('T002'))?.claim).toBeUndefined();
    await as(SES_A, () => stopTask(env.tempDir, env.accessor));
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
  });

  it('completion releases the lease (trigger)', async () => {
    await start(SES_A);
    await env.accessor.updateTaskFields('T001', {
      status: 'done',
      pipelineStage: 'contribution',
      completedAt: new Date().toISOString(),
    });
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
  });

  it('the holder session ending or being deleted releases its leases (trigger)', async () => {
    await start(SES_A, 'T001');
    await start(SES_B, 'T002');
    await endSession(SES_A, undefined, env.tempDir);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(SES_B);
    await env.accessor.removeSingleSession(SES_B);
    expect((await env.accessor.loadSingleTask('T002'))?.claim).toBeUndefined();
  });

  it('spawn claims for the spawned session and hands off from the orchestrator, audited', async () => {
    await start(SES_A);
    const receipt = await as(SES_A, () =>
      claimSpawnedTask(env.tempDir, 'T001', { sessionId: SES_B, agentId: 'agent-t001' }),
    );
    expect(receipt.claim?.sessionId).toBe(SES_B);
    expect(receipt.previous?.sessionId).toBe(SES_A);
    const audit = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: ['task_claim_handoff'],
    });
    expect(audit).toHaveLength(1);
  });

  it('allocates concurrent workers separately and resumes an unused allocation without re-claiming', async () => {
    const spawned = await as(SES_A, () =>
      Promise.all(['T001', 'T002'].map((id) => requireSpawnSession(env.tempDir, id))),
    );
    const sessions: string[] = [];
    for (const [index, result] of spawned.entries()) {
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      const taskId = index === 0 ? 'T001' : 'T002';
      const task = await env.accessor.loadSingleTask(taskId);
      expect(task?.claim).toMatchObject({
        sessionId: result.identity.sessionId,
        agentId: result.identity.agentId,
      });
      sessions.push(result.identity.sessionId);
      const resumed = await as(SES_A, () => requireSpawnSession(env.tempDir, taskId));
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) throw new Error(resumed.message);
      expect(resumed.identity.sessionId).toBe(result.identity.sessionId);
      expect(resumed.identity.agentId).toBe(result.identity.agentId);
      expect((await env.accessor.loadSingleTask(taskId))?.claim).toEqual(task?.claim);
    }
    expect(new Set(sessions).size).toBe(2);
    expect(sessions).not.toContain(SES_A);
  });

  it('spawn is refused with E_TASK_CLAIMED when another session holds the task', async () => {
    await start(SES_A);
    const spawned = await as(SES_B, () => requireSpawnSession(env.tempDir, 'T001'));
    expect(spawned.ok).toBe(false);
    if (spawned.ok) return;
    expect(spawned.code).toBe('E_TASK_CLAIMED');
    expect(spawned.exitCode).toBe(ExitCode.TASK_CLAIMED);
    expect(spawned.details).toMatchObject({ holder: { sessionId: SES_A } });
    // The session allocated for the refused spawn was ended, not leaked.
    const leaked = (await env.accessor.loadSessions()).filter(
      (s) => s.status === 'active' && s.agentHandle === 'agent-t001',
    );
    expect(leaked).toHaveLength(0);
  });

  it('spawn records the orchestrator as parent; the claim moves within the family without an override', async () => {
    await start(SES_A);
    await as(SES_A, () =>
      claimSpawnedTask(env.tempDir, 'T001', { sessionId: SES_B, agentId: 'agent-t001' }),
    );
    const child = (await env.accessor.loadSessions()).find((x) => x.id === SES_B);
    expect(child?.parentSessionId).toBe(SES_A);
    expect(child?.spawnedBySessionId).toBe(SES_A);
    // A worker call that resolves to the PARENT's session is not refused …
    const parent = await as(SES_A, () =>
      env.accessor.claimTask('T001', { sessionId: SES_A, agentId: null, mode: 'acquire' }),
    );
    expect(parent?.sessionId).toBe(SES_A);
    // … nor is the child taking it back.
    const back = await start(SES_B);
    expect(back.claim?.sessionId).toBe(SES_B);
    const handoffs = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: ['task_claim_handoff'],
    });
    expect(handoffs.length).toBeGreaterThanOrEqual(3);
    // An unrelated session is still refused.
    await env.accessor.upsertSingleSession(session(SES_C));
    expect((await rejection(start(SES_C))).code).toBe(ExitCode.TASK_CLAIMED);
  });

  it('a forged parent link (CLEO_PARENT_SESSION_ID) does not let a session take a live lease', async () => {
    await start(SES_A);
    // X declares A as its parent at `session start` — a self-declared edge —
    // and even tries to smuggle the trusted spawn edge through the whole-row
    // session upsert. Neither makes X part of A's claim family.
    await env.accessor.upsertSingleSession({
      ...session(SES_C),
      parentSessionId: SES_A,
      spawnedBySessionId: SES_A,
    });
    const forged = (await env.accessor.loadSessions()).find((x) => x.id === SES_C);
    expect(forged?.spawnedBySessionId ?? null).toBeNull();
    const err = await rejection(start(SES_C));
    expect(err.code).toBe(ExitCode.TASK_CLAIMED);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);
    // Nor can the forged child be taken back from by its claimed "parent".
    await start(SES_B, 'T002');
    await env.accessor.upsertSingleSession({ ...session(SES_B), parentSessionId: SES_A });
    expect((await rejection(start(SES_A, 'T002'))).code).toBe(ExitCode.TASK_CLAIMED);
  });

  it('a spawn that fails after claiming leaves the orchestrator holding the lease and ends the child session', async () => {
    await start(SES_A);
    const spawned = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    const childId = spawned.identity.sessionId;
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(childId);
    // The spawn fails later (worktree, compose, adapter): the finally undoes it.
    await abandonSpawnSession(env.tempDir, 'T001', spawned);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);
    const child = (await env.accessor.loadSessions()).find((x) => x.id === childId);
    expect(child?.status).toBe('ended');
  });

  describe('re-spawn over a live worker session (T13491, axiom T1544)', () => {
    /** First spawn: the orchestrator (A) hands T001 to the per-agent session. */
    const firstSpawn = async () => {
      await start(SES_A);
      const first = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      if (!first.ok) throw new Error(`first spawn refused: ${first.message}`);
      return first.identity.sessionId;
    };
    /** The worker running under `sessionId` makes a mutation `afterMs` after the spawn (the dispatch heartbeat renews its lease). */
    const workerActs = async (sessionId: string, afterMs = 5_000) => {
      const claimedAt = (await env.accessor.loadSingleTask('T001'))?.claim?.claimedAt ?? '';
      await renewClaimsForSession(
        env.accessor,
        sessionId,
        new Date(Date.parse(claimedAt) + afterMs).toISOString(),
      );
    };

    it('refuses with E_TASK_CLAIMED and a hand-off naming holder, agent and lease expiry', async () => {
      const worker = await firstSpawn();
      await workerActs(worker);
      const again = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      expect(again.ok).toBe(false);
      if (again.ok) return;
      expect(again.code).toBe('E_TASK_CLAIMED');
      expect(again.exitCode).toBe(ExitCode.TASK_CLAIMED);
      expect(again.details).toMatchObject({
        holder: { sessionId: worker, agentId: 'agent-t001' },
        handoff: { holderSessionId: worker, holderAgentId: 'agent-t001' },
      });
      expect(again.fix).toContain(`cleo session end --session ${worker}`);
      // The worker keeps its session and its lease.
      const row = (await env.accessor.loadSessions()).find((x) => x.id === worker);
      expect(row?.status).toBe('active');
      expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(worker);
    });

    it('a worker active within its first minute is detected (no activity throttle, T13498)', async () => {
      const worker = await firstSpawn();
      await workerActs(worker, 2_000);
      const again = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      expect(again.ok).toBe(false);
      if (!again.ok) expect(again.code).toBe('E_TASK_CLAIMED');
    });

    it('a lease length raised between spawn and re-spawn still refuses a renewed lease (T13514)', async () => {
      const worker = await firstSpawn();
      await workerActs(worker);
      // Configured lease doubled after the spawn: claimedAt + 60 min would cover the renewal.
      process.env['CLEO_CLAIM_LEASE_MINUTES'] = '60';
      const again = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      expect(again.ok).toBe(false);
      if (!again.ok) expect(again.code).toBe('E_TASK_CLAIMED');
      const grants = await env.accessor.queryAuditLog({
        taskIds: ['T001'],
        actions: ['spawn_claim_grant'],
      });
      expect(grants).toHaveLength(1);
    });

    it('a malformed grant row is skipped, never failing the spawn (T13514)', async () => {
      const worker = await firstSpawn();
      await env.accessor.appendLog({
        action: 'spawn_claim_grant',
        taskId: 'T001',
        actor: 'test',
        sessionId: worker,
        details: { claimedAt: 'x' },
      });
      // Corrupt the newest grant row's JSON in place.
      getNativeTasksDb(env.tempDir)
        ?.prepare(
          "UPDATE tasks_audit_log SET details_json = '{not json' WHERE id = (SELECT id FROM tasks_audit_log WHERE action = 'spawn_claim_grant' ORDER BY timestamp DESC LIMIT 1)",
        )
        .run();
      const again = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      expect(again.ok).toBe(true);
    });

    it('an unused session still reads unused after the lease length changes', async () => {
      await firstSpawn();
      process.env['CLEO_CLAIM_LEASE_MINUTES'] = '5';
      const again = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      expect(again.ok).toBe(true);
    });

    it('a session no worker has used yet is reused without renewing its lease, every time', async () => {
      const worker = await firstSpawn();
      const lease = (await env.accessor.loadSingleTask('T001'))?.claim;
      for (let i = 0; i < 2; i++) {
        const again = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
        expect(again.ok).toBe(true);
        if (again.ok) expect(again.identity.sessionId).toBe(worker);
        expect((await env.accessor.loadSingleTask('T001'))?.claim).toEqual(lease);
      }
    });

    it('a worker whose lease expired is reclaimed, audited', async () => {
      const worker = await firstSpawn();
      await workerActs(worker);
      await expireLease();
      const again = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      expect(again.ok).toBe(true);
      // The re-claim starts a fresh lease, so the old worker's renewals no longer count.
      const fresh = (await env.accessor.loadSingleTask('T001'))?.claim;
      expect(Date.parse(fresh?.claimedAt ?? '')).toBeGreaterThan(Date.now() - 60_000);
      const third = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      expect(third.ok).toBe(true);
      const audit = await env.accessor.queryAuditLog({
        taskIds: ['T001'],
        actions: ['spawn_session_reclaim'],
      });
      expect(audit).toHaveLength(1);
      // Rows about a session belong to its person, not to the shared task history (T16087).
      expect(
        getNativeTasksDb(env.tempDir)
          ?.prepare(
            "SELECT DISTINCT action, domain FROM tasks_audit_log WHERE action IN ('spawn_claim_grant', 'spawn_session_reclaim') ORDER BY action",
          )
          .all(),
      ).toEqual([
        { action: 'spawn_claim_grant', domain: 'session' },
        { action: 'spawn_session_reclaim', domain: 'session' },
      ]);
    });

    it('a worker whose session ended is replaced by a fresh session (T13425)', async () => {
      const worker = await firstSpawn();
      await workerActs(worker);
      await endSession(worker, 'worker done', env.tempDir);
      const again = await as(SES_A, () => requireSpawnSession(env.tempDir, 'T001'));
      expect(again.ok).toBe(true);
      if (again.ok) {
        expect(again.identity.reused).toBe(false);
        expect(again.identity.sessionId).not.toBe(worker);
      }
    });
  });

  it("a governed wait renews only the invoking session's own leases (T13492)", async () => {
    await start(SES_A);
    await start(SES_B, 'T002');
    // Both leases are about to lapse while their holders sit in the queue.
    const soon = new Date(Date.now() + 60_000).toISOString();
    for (const id of ['T001', 'T002']) {
      await env.accessor.updateTaskFields(id, { leaseExpiresAt: soon }, { keepVersion: true });
    }
    const renewed = await as(SES_A, () => renewInvokingSessionClaims(env.tempDir));
    expect(renewed).toBe(1);
    const mine = (await env.accessor.loadSingleTask('T001'))?.claim;
    const foreign = (await env.accessor.loadSingleTask('T002'))?.claim;
    expect(mine?.sessionId).toBe(SES_A);
    expect(Date.parse(mine?.leaseExpiresAt ?? '')).toBeGreaterThan(Date.now() + 20 * 60_000);
    expect(foreign?.leaseExpiresAt).toBe(soon);
    // An unbound waiter renews nothing.
    expect(await as(null, () => renewInvokingSessionClaims(env.tempDir))).toBe(0);
  });

  describe('a live worker keeps its claim (T14546)', () => {
    const T0 = Date.parse('2026-11-16T00:00:00.000Z');
    const MINUTE = 60_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const claimOf = async (taskId = 'T001') => (await env.accessor.loadSingleTask(taskId))?.claim;
    /** One hook beat of a process whose own environment names `sessionId`. */
    const beat = (sessionId: string, nowMs: number) =>
      renewClaimsOfHookProcess({
        cwd: env.tempDir,
        env: { CLEO_SESSION_ID: sessionId },
        projectRoot: env.tempDir,
        nowMs,
        stampDir: join(env.tempDir, 'beats'),
      });
    /**
     * A task's canonical worktree with the lock record spawn writes for it. The
     * record is written as a file: taking the lock needs the native addon, and
     * the beat only reads it.
     */
    const lockedWorktree = (
      holder: { sessionId: string; agentId: string | null },
      taskId = 'T001',
    ) => {
      const projectHash = computeProjectHash(env.tempDir);
      const record: WorktreeLockRecord = {
        schemaVersion: 1,
        token: `token-${taskId}`,
        taskId,
        projectHash,
        sessionId: holder.sessionId,
        agentId: holder.agentId,
        deviceId: null,
        pid: process.pid,
        processStartedAt: null,
        hostname: 'test-host',
        acquiredAt: iso(T0),
        heartbeatAt: iso(T0),
      };
      const lockPath = resolveWorktreeTaskLockPath(projectHash, taskId);
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, JSON.stringify(record));
      const dir = resolveTaskWorktreePath(projectHash, taskId);
      mkdirSync(join(dir, 'packages'), { recursive: true });
      return dir;
    };
    /** One hook beat of a process that runs in `cwd` and has no session in its environment. */
    const beatIn = (cwd: string, nowMs: number) =>
      renewClaimsOfHookProcess({
        cwd,
        env: {},
        projectRoot: env.tempDir,
        nowMs,
        stampDir: join(env.tempDir, 'beats'),
      });

    it('a claim outlives its default lease while its worker runs shell commands and never mutates (AC1, AC3)', async () => {
      await env.accessor.claimTask('T001', {
        sessionId: SES_A,
        agentId: 'agent-t001',
        mode: 'acquire',
        now: iso(T0),
      });
      const granted = await claimOf();
      expect(granted?.leaseExpiresAt).toBe(iso(T0 + DEFAULT_TASK_CLAIM_LEASE_MS));
      // With no beat, this lease is over at its default length.
      expect(isLiveClaim(granted, iso(T0 + DEFAULT_TASK_CLAIM_LEASE_MS))).toBe(false);

      // A shell command every 10 minutes for three lease lengths; no CLEO mutation.
      const end = T0 + 3 * DEFAULT_TASK_CLAIM_LEASE_MS;
      let renewals = 0;
      for (let now = T0 + 10 * MINUTE; now <= end; now += 10 * MINUTE) {
        renewals += await beat(SES_A, now);
        expect(isLiveClaim(await claimOf(), iso(now))).toBe(true);
      }
      const kept = await claimOf();
      expect(kept).toMatchObject({ sessionId: SES_A, agentId: 'agent-t001' });
      expect(kept?.claimedAt).toBe(iso(T0));
      expect(Date.parse(kept?.leaseExpiresAt ?? '')).toBeGreaterThan(end);
      // Only a lease whose time is half gone is written: every other beat here.
      expect(renewals).toBe(4);
    });

    it('the beat opens the store at most once per keepalive window', async () => {
      await start(SES_A);
      expect(await beat(SES_A, T0)).toBe(0); // fresh lease: nothing to extend
      await expireLease();
      expect(await beat(SES_A, T0 + CLAIM_KEEPALIVE_MS - 1)).toBe(0);
      expect((await claimOf())?.leaseExpiresAt).toBe('2000-01-01T00:00:00.000Z');
      expect(await beat(SES_A, T0 + CLAIM_KEEPALIVE_MS)).toBe(1);
      expect((await claimOf())?.leaseExpiresAt).toBe(
        iso(T0 + CLAIM_KEEPALIVE_MS + DEFAULT_TASK_CLAIM_LEASE_MS),
      );
    });

    it("a non-holder's commands never revive the holder's lapsed claim, and the takeover still works", async () => {
      await start(SES_A);
      await expireLease();
      // SES_B is active and bound to its own process; it holds nothing.
      expect(await beat(SES_B, T0)).toBe(0);
      expect((await claimOf())?.leaseExpiresAt).toBe('2000-01-01T00:00:00.000Z');
      const taken = await start(SES_B, 'T001', { takeOver: true });
      expect(taken.claim?.sessionId).toBe(SES_B);
      // The old holder's later commands do not take it back or touch the new lease.
      const held = await claimOf();
      expect(await beat(SES_A, T0 + CLAIM_KEEPALIVE_MS)).toBe(0);
      expect(await claimOf()).toEqual(held);
    });

    it('the beat renews only an active session, only its own leases, and ignores an id that is no session', async () => {
      await start(SES_A);
      await start(SES_B, 'T002');
      for (const id of ['T001', 'T002']) {
        await env.accessor.updateTaskFields(
          id,
          { leaseExpiresAt: '2000-01-01T00:00:00.000Z' },
          { keepVersion: true },
        );
      }
      expect(await beat('../escape', T0)).toBe(0);
      expect(await beat('ses_20260929000009_unknown', T0)).toBe(0);
      expect(await beat(SES_A, T0)).toBe(1);
      expect((await claimOf('T002'))?.leaseExpiresAt).toBe('2000-01-01T00:00:00.000Z');
      // An ended session's lease is released, and a later beat brings nothing back.
      await endSession(SES_B, 'worker done', env.tempDir);
      expect(await beat(SES_B, T0)).toBe(0);
      expect(await claimOf('T002')).toBeUndefined();
    });

    it('a process in a task worktree is bound through the worktree lock, while its holder holds the claim', async () => {
      await env.accessor.claimTask('T001', {
        sessionId: SES_A,
        agentId: 'agent-t001',
        mode: 'acquire',
      });
      const worktree = lockedWorktree({ sessionId: SES_A, agentId: 'agent-t001' });
      await expireLease();
      // Outside any worktree, with no session in its environment, a process is nobody.
      expect(await beatIn(env.tempDir, T0)).toBe(0);
      expect((await claimOf())?.leaseExpiresAt).toBe('2000-01-01T00:00:00.000Z');
      // From a subdirectory of the worktree, the lock holder's claim is renewed.
      expect(await beatIn(join(worktree, 'packages'), T0)).toBe(1);
      expect((await claimOf())?.leaseExpiresAt).toBe(iso(T0 + DEFAULT_TASK_CLAIM_LEASE_MS));
    });

    it('a worktree renews nothing once another session or agent holds its task, or without a lock', async () => {
      await start(SES_A);
      await expireLease();
      const projectHash = computeProjectHash(env.tempDir);
      const unlocked = resolveTaskWorktreePath(projectHash, 'T001');
      mkdirSync(unlocked, { recursive: true });
      expect(await beatIn(unlocked, T0)).toBe(0);
      // The lock names SES_B, but SES_A holds the claim: not this worktree's to renew.
      lockedWorktree({ sessionId: SES_B, agentId: null });
      expect(await beatIn(unlocked, T0 + CLAIM_KEEPALIVE_MS)).toBe(0);
      expect((await claimOf())?.leaseExpiresAt).toBe('2000-01-01T00:00:00.000Z');
      // Same session, a different named agent (T14269): still not the holder.
      await env.accessor.claimTask('T002', {
        sessionId: SES_A,
        agentId: 'lane-a',
        mode: 'acquire',
      });
      const other = lockedWorktree({ sessionId: SES_A, agentId: 'lane-b' }, 'T002');
      await env.accessor.updateTaskFields(
        'T002',
        { leaseExpiresAt: '2000-01-01T00:00:00.000Z' },
        { keepVersion: true },
      );
      expect(await beatIn(other, T0)).toBe(0);
      expect((await claimOf('T002'))?.leaseExpiresAt).toBe('2000-01-01T00:00:00.000Z');
    });

    it('a read by the holder revives a lapsed lease; a fresh lease costs no write', async () => {
      await start(SES_A);
      const fresh = await claimOf();
      expect(await renewStaleSessionClaims(env.tempDir, SES_A)).toBe(0);
      expect(await claimOf()).toEqual(fresh);
      await expireLease();
      const v = taskVersion(await env.accessor.loadSingleTask('T001'));
      expect(await renewStaleSessionClaims(env.tempDir, SES_B)).toBe(0);
      expect(await renewStaleSessionClaims(env.tempDir, SES_A)).toBe(1);
      const task = await env.accessor.loadSingleTask('T001');
      expect(isLiveClaim(task?.claim, new Date().toISOString())).toBe(true);
      expect(task?.claim?.claimedAt).toBe(fresh?.claimedAt);
      expect(taskVersion(task)).toBe(v);
    });

    it('a worker renews its own expired claim with `cleo claim --renew` (AC2)', async () => {
      await start(SES_A);
      const before = await claimOf();
      await expireLease();
      const result = await as(SES_A, () => taskClaim(env.tempDir, { taskId: 'T001', renew: true }));
      expect(result.success).toBe(true);
      const after = await claimOf();
      expect(after?.sessionId).toBe(SES_A);
      expect(after?.claimedAt).toBe(before?.claimedAt);
      expect(isLiveClaim(after, new Date().toISOString())).toBe(true);
    });

    it('`cleo claim --renew` is refused, naming the new holder, after another session took the task (AC2)', async () => {
      await start(SES_A);
      await expireLease();
      await start(SES_B, 'T001', { takeOver: true });
      const held = await claimOf();
      const result = await as(SES_A, () => taskClaim(env.tempDir, { taskId: 'T001', renew: true }));
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('E_TASK_CLAIMED');
      expect(result.error?.message).toContain('Cannot renew your claim on T001');
      expect(result.error?.message).toContain(SES_B);
      expect(result.error?.fix).toContain('Do not take it back');
      expect(result.error?.fix).not.toContain('--take-over');
      expect(result.error?.details).toMatchObject({ holder: { sessionId: SES_B } });
      // The refused renewal wrote nothing: the new holder keeps its lease as it was.
      expect(await claimOf()).toEqual(held);
    });
  });

  it('an unbound --take-over / --force-claim is refused with E_SESSION_UNBOUND and a fix', async () => {
    await start(SES_A);
    for (const mode of ['take-over', 'force'] as const) {
      const err = await rejection(
        env.accessor.claimTask('T001', { sessionId: null, agentId: null, mode }),
      );
      expect(err.code).toBe(ExitCode.SESSION_UNBOUND);
      expect(err.toLAFSError().code).toBe('E_SESSION_UNBOUND');
      expect(err.fix).toContain('cleo session start');
    }
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);
  });

  it('the heartbeat of a session holding no lease writes nothing and takes no write lock', async () => {
    await start(SES_A);
    // Another connection holds the write lock: a BEGIN IMMEDIATE would block.
    const other = new DatabaseSync(join(env.cleoDir, 'cleo.db'));
    other.exec('PRAGMA busy_timeout = 0');
    other.exec('BEGIN IMMEDIATE');
    try {
      const started = Date.now();
      expect(await renewClaimsForSession(env.accessor, SES_B)).toBe(0);
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
  });

  it('a renewal blocked by another writer returns at once without renewing or erroring', async () => {
    await start(SES_A);
    await expireLease();
    const busyTimeout = () =>
      Number(getNativeTasksDb(env.tempDir)?.prepare('PRAGMA busy_timeout').get()?.['timeout']);
    const before = busyTimeout();
    // A second connection holds the write lock: a renewal waiting out the
    // store's 30 s busy_timeout would block the (synchronous) event loop.
    const other = new DatabaseSync(join(env.cleoDir, 'cleo.db'));
    other.exec('PRAGMA busy_timeout = 0');
    other.exec('BEGIN IMMEDIATE');
    try {
      const started = Date.now();
      expect(await renewClaimsForSession(env.accessor, SES_A)).toBe(0);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.leaseExpiresAt).toBe(
      '2000-01-01T00:00:00.000Z',
    );
    // The connection's lock policy is restored, and the next beat renews.
    expect(busyTimeout()).toBe(before);
    expect(await renewClaimsForSession(env.accessor, SES_A)).toBe(1);
  });

  it('session gc keeps a stale-started session whose lease is still being renewed', async () => {
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    await env.accessor.upsertSingleSession({ ...session(SES_A), startedAt: old });
    await env.accessor.upsertSingleSession({ ...session(SES_B), startedAt: old });
    await start(SES_A);
    const result = await gcSessions(env.tempDir, { maxAgeDays: 1 });
    expect(result.orphaned).toEqual([SES_B]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_A);
  });

  it('the migration installs the claim release triggers', async () => {
    const db = new DatabaseSync(join(env.cleoDir, 'cleo.db'), { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%claim%'")
        .all()
        .map((r) => String(r['name']));
      expect(rows.sort()).toEqual([
        'tasks_sessions_release_claims_on_delete',
        'tasks_sessions_release_claims_on_end',
        'tasks_tasks_release_claim_on_terminal',
      ]);
    } finally {
      db.close();
    }
  });
});
