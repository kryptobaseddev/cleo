/**
 * Crash-safe sessions (T14996 · D11268): session end is never required.
 *
 * - AC1: killing a harness mid-task and recovering yields the same board as a
 *   clean session end;
 * - AC2: an orphaned session is closed with a continuation built from audit,
 *   claims and linked PRs, no note required;
 * - AC3: a dead session's claims are surfaced in `cleo resume` and adopted in
 *   one call;
 * - AC4: an unbound caller with an unambiguous terminal identity starts a
 *   session implicitly; a ppid-only shell does not;
 * - AC5: the next session in the same harness and worktree continues the
 *   crashed one silently and says so once; another harness starts fresh and
 *   adopts explicitly;
 * - AC6: claims of agents offline past the threshold are released on resume
 *   unless their harness still runs;
 * - AC7: a registered job whose process is gone is reported with its restart
 *   hint, and one living in a scratchpad is flagged non-durable.
 *
 * @task T14996
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ResumeBoard, Session } from '@cleocode/contracts';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { eq, getTableName, sql } from 'drizzle-orm';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGoal } from '../../goal/store.js';
import { createAgentMbxClient } from '../../orchestrate/agentmbx.js';
import { drainWarnings } from '../../output.js';
import {
  readAgentLeasesForCleanup,
  setAgentLeaseProcess,
  writeAgentLease,
} from '../../resources/agent-lease.js';
import {
  sessionComputeDebrief,
  sessionEnd,
  sessionResume,
  sessionStart,
} from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import { sessionTerminalBindings } from '../../store/session-binding-schema.js';
import * as sessionStore from '../../store/session-store.js';
import {
  bindTerminalToSession,
  ensureAgentSession,
  getSession,
  insertHandoffEntry,
  resolveTerminalBinding,
} from '../../store/session-store.js';
import { getDb, getNativeTasksDb } from '../../store/sqlite.js';
import { auditLog, sessions, tasks } from '../../store/tasks-schema.js';
import { taskClaim } from '../../tasks/engine-wrap-ops.js';
import { runMergeTrain } from '../../tasks/merge-train.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import { resolveReviewer } from '../../tasks/review-verdict.js';
import {
  hostBackgroundJobProbe,
  isNonDurableJob,
  listGoneBackgroundJobs,
  registerBackgroundJob,
} from '../background-jobs.js';
import { endSession, startSession } from '../index.js';
import { LEAD_CHECKPOINT_KEY, type LeadCrashCheckpoint } from '../lead-checkpoint.js';
import {
  adoptOrphanClaims,
  adoptSessionClaims,
  closeOrphanedSessions,
  harnessSignature,
  IMPLICIT_SESSION_NOTE,
  isSupersedableImplicit,
  listOrphanSessions,
  reconcileOnResume,
  startImplicitSession,
} from '../orphan-recovery.js';
import { computeResumeBoard, readResumeLead } from '../resume-board.js';
import { readProcessEntry, TERMINAL_KEY_SOURCES, type TerminalKey } from '../terminal-identity.js';

vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi.fn().mockResolvedValue({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
  }),
}));

const CRASHED = 'ses_20261216100000_crash1';
const MINUTE = 60_000;
const DEAD = () => false;

/** The keys a harness of `program` resolves in `worktree`: provider id, worktree, harness process. */
function harnessKeys(
  program: string,
  providerVar: string,
  id: string,
  pid: number,
  worktree: string,
): TerminalKey[] {
  const provider: TerminalKey = {
    key: `env:${providerVar}=${id}`,
    source: providerVar,
    kind: 'provider',
  };
  return [
    { key: `worktree:${worktree}`, source: 'cwd', kind: 'worktree' },
    provider,
    {
      key: `harness:${program}:${pid}@Thu Jan 1 00:00:00 1970|${provider.key}`,
      source: 'process',
      kind: 'harness',
    },
  ];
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

/** A claude harness in worktree /w/T1, last seen at `lastSeenMs`, that held T001 and T002 and died. */
async function crash(env: TestDbEnv, lastSeenMs: number, bound = true): Promise<void> {
  await env.accessor.upsertSingleSession(session(CRASHED, lastSeenMs));
  if (bound)
    await bindTerminalToSession(
      CRASHED,
      env.tempDir,
      harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'old', 900001, '/w/T1'),
    );
  for (const taskId of ['T001', 'T002']) {
    await env.accessor.claimTask(taskId, { sessionId: CRASHED, agentId: null, mode: 'acquire' });
  }
}

/** What a resuming agent acts on: open counts, task states and claims, respawns, spawn commands. */
function actionable(board: ResumeBoard): unknown {
  return {
    open: board.summary.open,
    tasks: board.tasks.items.map((t) => [t.id, t.stateClass, t.claim?.live ?? null]),
    respawn: board.respawn.map((r) => r.taskId),
    unowned: board.unowned.items.map((c) => c.taskId),
    spawnCommands: board.spawnCommands,
  };
}

const TASKS = [
  { id: 'T001', title: 'First', status: 'pending' as const, priority: 'high' as const },
  { id: 'T002', title: 'Second', status: 'pending' as const, priority: 'medium' as const },
  { id: 'T003', title: 'Other', status: 'pending' as const, priority: 'low' as const },
];

describe('crash-safe sessions (T14996)', () => {
  let env: TestDbEnv;
  const now = Date.now();

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    vi.stubEnv('CLEO_SESSION_ID', '');
    vi.stubEnv('CLEO_AGENT_ID', '');
    vi.stubEnv('CLEO_IMPLICIT_SESSION', '');
    // Explicit clean ends must not run as an unrelated conversation inherited from Vitest.
    for (const source of TERMINAL_KEY_SOURCES) {
      if (source.kind === 'provider') vi.stubEnv(source.envVar, undefined);
    }
    await seedTasks(env.accessor, TASKS);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  it('T15875: concurrent resumes of one role admit one claimant, even with explicit session ids', async () => {
    const ids = [CRASHED, 'ses_20261216100001_crash2'];
    for (const id of ids) {
      await env.accessor.upsertSingleSession({
        ...session(id, now),
        status: 'ended',
        endedAt: new Date(now).toISOString(),
        agentHandle: 'helpdesk-lead',
      });
    }
    const results = await Promise.all(ids.map((id) => sessionResume(env.tempDir, id)));
    const winners = results.filter((result) => result.success);
    expect(winners).toHaveLength(1);
    const holder = winners[0]!.data!.id;
    const other = ids.find((id) => id !== holder)!;
    expect(results.find((result) => !result.success)?.error).toMatchObject({
      message: expect.stringContaining(holder),
      fix: expect.stringContaining('cleo session board --lead'),
    });
    vi.stubEnv('CLEO_SESSION_ID', holder);
    expect((await taskClaim(env.tempDir, { taskId: 'T001' })).success).toBe(true);
    vi.stubEnv('CLEO_SESSION_ID', other);
    expect((await taskClaim(env.tempDir, { taskId: 'T002' })).error?.message).toContain(holder);
    expect((await env.accessor.loadSingleTask('T002'))?.claim).toBeUndefined();
  });

  it('T15875: a fresh heartbeat protects an unbound holder until expiry, then resume renews the winner', async () => {
    const other = 'ses_20261216100001_crash2';
    const expired = now - sessionStore.SESSION_LIVE_TTL_MS - MINUTE;
    const incumbent = { ...session(CRASHED, expired), agentHandle: 'secretary' };
    await env.accessor.upsertSingleSession({
      ...incumbent,
      lastActivity: new Date(now).toISOString(),
    });
    await env.accessor.upsertSingleSession({
      ...session(other, expired),
      agentHandle: 'secretary',
    });
    vi.stubEnv('CLEO_SESSION_ID', other);
    const refused = await sessionResume(env.tempDir, other);
    expect(refused.error?.message).toContain(CRASHED);
    expect(refused.error?.fix).toContain(`cleo session resume ${other}`);

    await env.accessor.upsertSingleSession(incumbent);
    expect((await sessionResume(env.tempDir, other)).success).toBe(true);
    const winner = await getSession(other, env.tempDir);
    expect(Date.parse(winner?.lastActivity ?? '')).toBeGreaterThanOrEqual(now);
    expect((await taskClaim(env.tempDir, { taskId: 'T001' })).success).toBe(true);
    vi.stubEnv('CLEO_SESSION_ID', CRASHED);
    expect((await sessionResume(env.tempDir, CRASHED)).error?.message).toContain(other);
    expect((await getSession(CRASHED, env.tempDir))?.status).toBe('active');
  });

  it('T15875: a pre-existing copy stays visible but cannot claim, send, review or execute a merge', async () => {
    const other = 'ses_20261216100001_crash2';
    await env.accessor.upsertSingleSession({
      ...session(CRASHED, now - MINUTE),
      agentHandle: 'secretary',
    });
    await env.accessor.upsertSingleSession({
      ...session(other, now),
      agentHandle: 'secretary-copy',
      agentIdentifier: 'secretary',
    });
    vi.stubEnv('CLEO_ROOT', env.tempDir);
    vi.stubEnv('CLEO_SESSION_ID', other);
    const duplicate = { role: 'agent:secretary', holder: CRASHED, duplicate: other };
    const board = await computeResumeBoard(env.tempDir, {
      prs: false,
      mbx: false,
      reconcile: true,
    });
    expect(board.duplicateSessions).toEqual([duplicate]);
    expect(board.recovery).toBeUndefined();
    expect((await readResumeLead(env.tempDir, false)).duplicateSessions).toEqual([duplicate]);
    expect((await sessionResume(env.tempDir, other)).error?.message).toContain(CRASHED);
    expect((await taskClaim(env.tempDir, { taskId: 'T002' })).error?.message).toContain(CRASHED);
    await expect(resolveReviewer(env.tempDir, process.env)).rejects.toThrow(CRASHED);
    const runner = vi.fn();
    const mbx = createAgentMbxClient(runner);
    expect(
      await mbx.send({ as: 'secretary', to: 'lead', subject: 'reply', body: 'test' }),
    ).toMatchObject({ ok: false, warning: expect.stringContaining(CRASHED) });
    expect(runner).not.toHaveBeenCalled();
    await expect(runMergeTrain(env.tempDir, { execute: true })).rejects.toThrow(CRASHED);
    await env.accessor.upsertSingleSession({ ...session(CRASHED, now), status: 'ended' });
    expect((await taskClaim(env.tempDir, { taskId: 'T002' })).success).toBe(true);
  });

  it('T15875: the recorded lead keeps the seat even when an older copy is active', async () => {
    const lead = 'ses_20261216100001_lead01';
    const agent = 'helpdesk-lead';
    await env.accessor.upsertSingleSession({ ...session(CRASHED, now - MINUTE), agent });
    await env.accessor.upsertSingleSession({ ...session(lead, now), agentHandle: agent });
    await env.accessor.setMetaValue(LEAD_CHECKPOINT_KEY, {
      version: 1,
      phase: 'active',
      at: new Date(now).toISOString(),
      externalAt: null,
      sessionId: lead,
      agent,
      officeEpoch: null,
      taskId: null,
      intent: null,
      tasks: [],
      prs: [],
      workers: [],
      jobs: [],
      openPrHeads: [],
      mail: [],
      omitted: { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 },
      warnings: [],
    } satisfies LeadCrashCheckpoint);
    expect((await sessionResume(env.tempDir, CRASHED)).error?.message).toContain(lead);
    expect((await readResumeLead(env.tempDir, false)).duplicateSessions).toEqual([
      { role: 'agent:helpdesk-lead', holder: lead, duplicate: CRASHED },
    ]);
  });

  it('T15875: a shared active goal conflicts across handles, but a dead harness cannot hold it', async () => {
    const other = 'ses_20261216100001_crash2';
    for (const id of [CRASHED, other]) {
      await env.accessor.upsertSingleSession({ ...session(id, now), agentHandle: id });
      await createGoal(
        {
          goalKind: { kind: 'task-completion', targetTaskId: 'T001' },
          intent: id,
          turnBudget: 10,
          owner: { sessionId: id, agentId: id },
        },
        env.tempDir,
      );
    }
    vi.stubEnv('CLEO_SESSION_ID', other);
    expect((await readResumeLead(env.tempDir, false)).duplicateSessions).toEqual([
      { role: 'goal:T001', holder: CRASHED, duplicate: other },
    ]);
    expect((await taskClaim(env.tempDir, { taskId: 'T003' })).error?.message).toContain(CRASHED);
    await bindTerminalToSession(
      CRASHED,
      env.tempDir,
      harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'old', 900001, '/w/T1'),
    );
    expect((await taskClaim(env.tempDir, { taskId: 'T003' })).success).toBe(true);
    expect((await readResumeLead(env.tempDir, false)).duplicateSessions).toBeUndefined();
  });

  it.each([
    true,
    false,
  ])('T15947: worker with terminal binding %s, running then killed', async (bound) => {
    await crash(env, now - 10 * MINUTE, bound);
    const child = spawn('sleep', ['120'], { stdio: 'ignore' });
    await once(child, 'spawn');
    writeAgentLease({
      id: 'L1',
      taskId: 'T001',
      projectRoot: env.tempDir,
      sessionId: CRASHED,
      takenAtMs: now - 10 * MINUTE,
      expiresAtMs: now + 20 * MINUTE,
    });
    const close = async () =>
      (
        await closeOrphanedSessions(env.tempDir, {
          now: now + 10 * MINUTE,
          isHarnessLive: DEAD,
          keys: [],
        })
      ).closed;
    // Still starting: no process is recorded.
    expect(await close()).toEqual([]);
    setAgentLeaseProcess('L1', { pid: child.pid as number, pgid: null, procStartedAtMs: now });
    expect(await close()).toEqual([]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeDefined();
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    expect((await closeOrphanedSessions(env.tempDir, { now, keys: [] })).closed).toEqual([]);
    if (!bound) {
      // A recent, expired or unrelated lease cannot establish death for this session.
      const [lease] = readAgentLeasesForCleanup();
      assert.isDefined(lease);
      for (const change of [
        { projectRoot: join(env.tempDir, 'other') },
        { expiresAtMs: now },
        { procHost: 'other-host' },
        { procStartedAtMs: null },
        { pid: process.pid },
      ]) {
        writeAgentLease({ ...lease, ...change });
        expect(await close()).toEqual([]);
      }
      writeAgentLease(lease);
      // An unverified terminal cannot be overruled by a worker lease.
      await bindTerminalToSession(CRASHED, env.tempDir, [
        { key: 'env:CODEX_THREAD_ID=new', source: 'CODEX_THREAD_ID', kind: 'provider' },
      ]);
      expect(await close()).toEqual([]);
      expect(await sessionStore.unbindSessionTerminals(CRASHED, env.tempDir)).toBeGreaterThan(0);
      // A worker reconnects while the continuation is being saved.
      const save = sessionStore.insertHandoffEntry;
      const restart = vi
        .spyOn(sessionStore, 'insertHandoffEntry')
        .mockImplementationOnce(async (...args) => {
          const result = await save(...args);
          setAgentLeaseProcess('L1', { pid: process.pid, pgid: null, procStartedAtMs: now });
          return result;
        });
      try {
        expect(await close()).toEqual([]);
        expect(restart).toHaveBeenCalledOnce();
        expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(CRASHED);
      } finally {
        restart.mockRestore();
      }
      expect((await getSession(CRASHED, env.tempDir))?.handoffJson).toBeFalsy();
      await env.accessor.claimTask('T003', { sessionId: CRASHED, agentId: null, mode: 'acquire' });
      expect((await env.accessor.loadSingleTask('T003'))?.claim?.sessionId).toBe(CRASHED);
      writeAgentLease(lease);
    }
    const latest = await closeOrphanedSessions(env.tempDir, {
      now: now + 10 * MINUTE,
      isHarnessLive: DEAD,
      keys: [],
    });
    expect(latest.failed).toEqual([]);
    expect(latest.closed.map((o) => o.sessionId)).toEqual([CRASHED]);
    if (!bound) expect(latest.closed[0]?.claims).toContain('T003');
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
  });

  /** The lease of a spawned worker of the crashed session, whose real process was killed. */
  async function killedWorkerLease(): Promise<void> {
    const child = spawn('sleep', ['120'], { stdio: 'ignore' });
    await once(child, 'spawn');
    writeAgentLease({
      id: 'L1',
      taskId: 'T001',
      projectRoot: env.tempDir,
      sessionId: CRASHED,
      takenAtMs: now - 10 * MINUTE,
      expiresAtMs: now + 20 * MINUTE,
    });
    setAgentLeaseProcess('L1', { pid: child.pid as number, pgid: null, procStartedAtMs: now });
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }

  it('T15947: a killed worker whose earlier close saved the handoff but never ended is closed from it', async () => {
    await crash(env, now - 10 * MINUTE, false);
    await killedWorkerLease();
    const orphan = {
      reason: 'harness-gone',
      closedAt: new Date(now).toISOString(),
      claims: ['T001', 'T002'],
      signature: {},
    };
    await insertHandoffEntry(CRASHED, JSON.stringify({ orphan }), env.tempDir);
    const { closed, failed } = await closeOrphanedSessions(env.tempDir, {
      now: now + 10 * MINUTE,
      isHarnessLive: DEAD,
      keys: [],
    });
    expect(failed).toEqual([]);
    expect(closed.map((o) => [o.sessionId, o.claims])).toEqual([[CRASHED, ['T001', 'T002']]]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
  });

  it.each([
    'bound lease',
    'bound provider',
    'bound recent',
    'unbound lease',
    'late renewal',
  ])('T15947: preserves claims and handoff slot on %s', async (scenario) => {
    await crash(env, now - 10 * MINUTE, scenario.startsWith('bound'));
    await killedWorkerLease();
    const reconnect = () =>
      setAgentLeaseProcess('L1', { pid: process.pid, pgid: null, procStartedAtMs: now });
    const save = sessionStore.insertHandoffEntry;
    const end = sessionStore.updateSession;
    let injected = false;
    const insert = vi
      .spyOn(sessionStore, 'insertHandoffEntry')
      .mockImplementationOnce(async (...args) => {
        await save(...args);
        if (scenario === 'bound lease') injected = reconnect();
        if (scenario === 'bound provider') {
          const added = await bindTerminalToSession(CRASHED, env.tempDir, [
            { key: 'env:CODEX_THREAD_ID=new', source: 'CODEX_THREAD_ID', kind: 'provider' },
          ]);
          injected = added.length > 0;
        }
      });
    const update = vi
      .spyOn(sessionStore, 'updateSession')
      .mockImplementationOnce(async (...args) => {
        if (scenario === 'unbound lease') injected = reconnect();
        const result = await end(...args);
        if (scenario === 'late renewal') injected = reconnect();
        return result;
      });
    try {
      const outcome = await closeOrphanedSessions(env.tempDir, {
        now: now + (scenario === 'bound recent' ? 1 : 10) * MINUTE,
        isHarnessLive: DEAD,
        keys: [],
      });
      expect(injected).toBe(scenario !== 'bound recent');
      expect(outcome.failed).toEqual([]);
      expect(outcome.closed).toEqual([]);
      const fresh = await getSession(CRASHED, env.tempDir);
      expect(fresh?.status).toBe('active');
      expect(fresh?.handoffJson).toBeFalsy();
      expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(CRASHED);
      if (scenario.endsWith('lease') || scenario === 'late renewal')
        expect(readAgentLeasesForCleanup()[0]?.pid).toBe(process.pid);
    } finally {
      insert.mockRestore();
      update.mockRestore();
    }
  });

  it('AC1: a killed harness yields the same resume board as a clean session end', async () => {
    await crash(env, now - 10 * MINUTE);
    const crashed = await computeResumeBoard(env.tempDir, {
      prs: false,
      reconcile: true,
      reconcileOptions: {
        now,
        isHarnessLive: DEAD,
        keys: harnessKeys('codex', 'CODEX_THREAD_ID', 'other', 900002, '/w/T9'),
        callerSessionId: 'ses_20261216100000_observ',
      },
    });
    expect(crashed.recovery?.closed.map((o) => o.sessionId)).toEqual([CRASHED]);
    await env.cleanup();

    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    await seedTasks(env.accessor, TASKS);
    await crash(env, now - 10 * MINUTE);
    await endSession(env.tempDir, { sessionId: CRASHED });
    const clean = await computeResumeBoard(env.tempDir, { prs: false });

    expect(actionable(crashed)).toEqual(actionable(clean));
  });

  it('AC2: an orphan is closed with a continuation from audit, claims and PRs, no note', async () => {
    await crash(env, now);
    const db = await getDb(env.tempDir);
    await db
      .insert(auditLog)
      .values({
        id: 'audit-1',
        action: 'task_start',
        operation: 'start',
        taskId: 'T001',
        sessionId: CRASHED,
        actor: 'test',
      })
      .run();
    await linkTaskPr(
      env.tempDir,
      { taskId: 'T001', prNumber: 42 },
      { readPr: async () => ({ headSha: 'abc1234def', state: 'OPEN', ciState: 'success' }) },
    );

    const { closed } = await closeOrphanedSessions(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'old', 900003, '/w/T1'),
    });

    expect(closed).toHaveLength(1);
    const [orphan] = closed;
    expect(orphan?.reason).toBe('harness-gone');
    expect(orphan?.claims).toEqual(['T001', 'T002']);
    // The claims themselves were audited under the session, beside its own start.
    expect(orphan?.continuation?.changedWork).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^T001: .*start/),
        expect.stringMatching(/^T002: task_claimed$/),
      ]),
    );
    expect(orphan?.continuation?.nextActions).toEqual([
      `continue T001 (First): cleo claim adopt ${CRASHED}`,
      `continue T002 (Second): cleo claim adopt ${CRASHED}`,
    ]);
    expect(orphan?.continuation?.prHeads).toEqual(['#42@abc1234 (T001)']);
    const row = await getSession(CRASHED, env.tempDir);
    expect(row?.status).toBe('ended');
    // The derived continuation is persisted with the close, never optional.
    expect(JSON.parse(row?.handoffJson ?? '{}').continuation).toEqual(orphan?.continuation);
    expect(JSON.parse(row?.handoffJson ?? '{}').generatedContinuation).toBe(true);
    // Its claims are released exactly as a clean end releases them, and its bindings are gone.
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
    expect(
      await resolveTerminalBinding(
        env.tempDir,
        harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'old', 1, '/w/T1'),
      ),
    ).toBeNull();
  });

  it('AC3: dead-session claims are surfaced in resume and adopted in one call', async () => {
    await crash(env, now);
    await closeOrphanedSessions(env.tempDir, {
      now: now + 10 * MINUTE,
      isHarnessLive: DEAD,
      keys: [],
    });
    const board = await computeResumeBoard(env.tempDir, { prs: false });
    expect(board.orphans.map((o) => [o.sessionId, o.claims, o.adopt])).toEqual([
      [CRASHED, ['T001', 'T002'], `cleo claim adopt ${CRASHED}`],
    ]);

    const adopter = 'ses_20261216100500_adopt1';
    await env.accessor.upsertSingleSession(session(adopter, now));
    const result = await adoptOrphanClaims(env.tempDir, CRASHED, {
      sessionId: adopter,
      agentId: null,
    });
    expect(result.adopted).toEqual(['T001', 'T002']);
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(adopter);
    expect(await listOrphanSessions(env.tempDir)).toEqual([]);
  });

  it('AC4: an unbound caller with an unambiguous identity starts a session implicitly', async () => {
    const tab: TerminalKey[] = [
      { key: 'env:TERM_SESSION_ID=w0t1p0:fresh', source: 'TERM_SESSION_ID', kind: 'terminal' },
    ];
    const started = await startImplicitSession(env.tempDir, { now, keys: tab });
    expect(started?.continuedFrom).toBeNull();
    expect(started?.notice).toBe('');
    const bound = await resolveTerminalBinding(env.tempDir, tab);
    expect(bound?.session.id).toBe(started?.sessionId);

    const ppidOnly: TerminalKey[] = [{ key: 'ppid:1@x', source: 'process', kind: 'ppid' }];
    expect(await startImplicitSession(env.tempDir, { now, keys: ppidOnly })).toBeNull();
    vi.stubEnv('CLEO_IMPLICIT_SESSION', '0');
    expect(await startImplicitSession(env.tempDir, { now, keys: tab })).toBeNull();
  });

  it.each([
    ['cleo session start', 'cli'],
    ['the SDK startSession', 'sdk'],
  ] as const)('AC4: %s replaces the implicit session and keeps its claims', async (_label, path) => {
    await seedTasks(env.accessor, TASKS);
    // A real terminal identity for this process, so both starts see the same caller.
    vi.stubEnv('TERM_SESSION_ID', `w0t0p0:t14996-${path}`);
    const implicit = await startImplicitSession(env.tempDir, { now });
    expect(implicit).not.toBeNull();
    const implicitId = implicit?.sessionId ?? '';
    expect((await getSession(implicitId, env.tempDir))?.notes).toContain(IMPLICIT_SESSION_NOTE);
    await env.accessor.claimTask('T001', { sessionId: implicitId, agentId: null, mode: 'acquire' });

    let explicitId: string;
    if (path === 'cli') {
      const started = await sessionStart(env.tempDir, { scope: 'global', name: 'explicit' });
      expect(started.success, JSON.stringify(started.error)).toBe(true);
      explicitId = started.data?.id ?? '';
    } else {
      explicitId = (await startSession(env.tempDir, { scope: 'global', name: 'explicit' })).id;
    }

    expect(explicitId).not.toBe(implicitId);
    expect((await getSession(implicitId, env.tempDir))?.status).toBe('ended');
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(explicitId);
    // The transfer is audited with the previous holder and why it was allowed.
    const db = await getDb(env.tempDir);
    const [adoptedRow] = await db
      .select({ sessionId: auditLog.sessionId, details: auditLog.detailsJson })
      .from(auditLog)
      .where(eq(auditLog.action, 'task_claim_adopted'))
      .all();
    expect(adoptedRow?.sessionId).toBe(explicitId);
    expect(adoptedRow?.details).toContain(implicitId);
  });

  describe('a start after the computer restarted (T16742)', () => {
    const AGENT = 'shop-lead';
    const HOUR = 60 * MINUTE;
    const id = (end: string) => `ses_20261216100000_${end}`;
    const agentKey = (conversation: string): TerminalKey => ({
      key: `env:CLAUDE_CODE_SESSION_ID=${conversation}|agent:${AGENT}`,
      source: 'CLAUDE_CODE_SESSION_ID',
      kind: 'agent',
    });
    const save = (sessionId: string, seen: number, more: Partial<Session> = {}) =>
      env.accessor.upsertSingleSession({
        ...session(sessionId, seen),
        agentHandle: AGENT,
        agentIdentifier: AGENT,
        ...more,
      });
    const start = () =>
      sessionStart(env.tempDir, { scope: 'global', name: AGENT, agentHandle: AGENT });
    const status = async (sessionId: string) => (await getSession(sessionId, env.tempDir))?.status;
    const said = () =>
      (drainWarnings() ?? []).find(({ code }) => code === 'W_EARLIER_SESSIONS')?.message ?? '';

    beforeEach(() => {
      vi.stubEnv('TERM_SESSION_ID', 'w0t0p0:t16742');
      vi.spyOn(hostBackgroundJobProbe, 'bootAtMs').mockReturnValue(now - MINUTE);
      drainWarnings();
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('starts beside three old sessions of the name, ends only the one whose process is gone, and can work', async () => {
      const [gone, unchecked, unbound, live] = [id('gone'), id('open'), id('none'), id('live')];
      const claim = (taskId: string, sessionId: string) =>
        env.accessor.claimTask(taskId, { sessionId, agentId: AGENT, mode: 'acquire' });
      await save(gone, now - 3 * MINUTE);
      const keys = harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'one', 900001, '/w/T1');
      await bindTerminalToSession(gone, env.tempDir, keys);
      await claim('T001', gone);
      await save(unchecked, now - 2 * HOUR);
      await bindTerminalToSession(unchecked, env.tempDir, [agentKey('two')]);
      await claim('T002', unchecked);
      await save(unbound, now - 40 * HOUR);
      const own = readProcessEntry(process.pid);
      assert(own);
      await save(live, now - 2 * HOUR, { agentHandle: 'helper', agentIdentifier: 'helper' });
      await bindTerminalToSession(live, env.tempDir, [
        { key: `harness:claude:${own.pid}@${own.startedAt}`, source: 'process', kind: 'harness' },
      ]);

      const started = await start();
      expect(started.error?.message).toBeUndefined();
      const mine = started.data?.id ?? '';
      expect(await Promise.all([gone, unchecked, unbound, live].map(status))).toEqual([
        'ended',
        'active',
        'active',
        'active',
      ]);
      const message = said();
      for (const text of [
        `cleo claim adopt ${gone}`,
        `cleo session resume ${unchecked}`,
        `cleo session resume ${unbound}`,
      ])
        expect(message).toContain(text);
      expect(message).not.toContain(live);

      // The new session works under the name. A lease of an old one stays with it.
      vi.stubEnv('CLEO_SESSION_ID', mine);
      expect((await taskClaim(env.tempDir, { taskId: 'T003' })).error?.message).toBeUndefined();
      expect((await taskClaim(env.tempDir, { taskId: 'T002' })).success).toBe(false);
      expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(unchecked);
      const claimant = { sessionId: mine, agentId: AGENT };
      expect((await adoptOrphanClaims(env.tempDir, gone, claimant)).adopted).toEqual(['T001']);

      // The first sign of life of an old one brings the usual check back.
      await save(unchecked, now - 2 * HOUR, { lastActivity: new Date().toISOString() });
      expect((await taskClaim(env.tempDir, { taskId: 'T003' })).error?.message).toContain(
        unchecked,
      );
    });

    it('ends no session for a process that is no known harness, such as the sshd of one call', async () => {
      const old = id('remo');
      const remote = 'env:CLAUDE_CODE_SESSION_ID=laptop';
      for (const key of [
        `harness:sshd:900001@Thu Jan 1 00:00:00 1970#agent=${AGENT}`,
        `harness:cron:900001@Thu Jan 1 00:00:00 1970|${remote}`,
        'proc:900001@Thu Jan 1 00:00:00 1970',
      ]) {
        await save(old, now - 2 * HOUR);
        const kind = key.startsWith('proc:') ? 'process' : 'harness';
        await bindTerminalToSession(old, env.tempDir, [{ key, source: 'process', kind }]);
        const started = await start();
        expect(started.error?.message, key).toBeUndefined();
        expect(await status(old), key).toBe('active');
        expect(said()).toContain(`cleo session resume ${old}`);
        const ended = await sessionEnd(env.tempDir, undefined, {
          sessionId: started.data?.id ?? '',
        });
        expect(ended.error?.message).toBeUndefined();
        const left = getNativeTasksDb(env.tempDir)
          ?.prepare("SELECT count(*) AS n FROM tasks_schema_meta WHERE key LIKE 'silent_holders:%'")
          .get();
        expect(left).toEqual({ n: 0 });
      }
    });

    it('is refused beside a session that may still run', async () => {
      const old = id('keep');
      const refused = async () => {
        expect((await start()).error).toMatchObject({ code: 'E_SESSION_CONFLICT' });
        expect(await status(old)).toBe('active');
      };
      // It showed a sign of life since the start of the computer.
      await save(old, now);
      await refused();
      // Nobody knows when the computer started.
      await save(old, now - 2 * HOUR);
      vi.mocked(hostBackgroundJobProbe.bootAtMs).mockReturnValue(null);
      await refused();
      vi.mocked(hostBackgroundJobProbe.bootAtMs).mockReturnValue(now - MINUTE);
      // Its process exists, but it is another user's or cannot be probed.
      const keys = harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'one', 900001, '/w/T1');
      await bindTerminalToSession(old, env.tempDir, keys);
      const kill = process.kill.bind(process);
      for (const code of ['EPERM', 'EINVAL']) {
        const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
          if (pid === 900001) throw Object.assign(new Error(code), { code });
          return kill(pid, signal);
        });
        await refused();
        probe.mockRestore();
      }
    });

    it('lets only one of two starts at the same moment pass', async () => {
      const old = id('old1');
      await save(old, now - 2 * HOUR);
      const both = await Promise.all([start(), start()]);
      expect(both.filter(({ success }) => success)).toHaveLength(1);
      const winner = both.find(({ success }) => success)?.data?.id;
      const loser = both.find(({ success }) => !success)?.error;
      expect(loser).toMatchObject({ code: 'E_SESSION_CONFLICT' });
      expect(loser?.message).toContain(winner);
      expect(await status(old)).toBe('active');
    });

    it('stays the child its old session was after the same conversation was opened again (T16745)', async () => {
      const [old, above] = [id('chld'), id('prnt')];
      await save(above, now - 3 * HOUR, { agentHandle: 'boss', agentIdentifier: 'boss' });
      vi.stubEnv('TERM_SESSION_ID', undefined);
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'back');
      vi.stubEnv('CLEO_AGENT_ID', AGENT);
      await save(old, now - 2 * HOUR, { parentSessionId: above });
      await bindTerminalToSession(old, env.tempDir, [agentKey('back')]);
      const started = await start();
      expect(started.error?.message).toBeUndefined();
      // Only its own root or AgentMBX's proof of the lead sets the origin aside.
      expect(started.data?.parentSessionId).toBe(above);
      expect(await status(old)).toBe('active');
      expect((await taskClaim(env.tempDir, { taskId: 'T003' })).error?.message).toBeUndefined();
      expect((await env.accessor.loadSingleTask('T003'))?.claim?.sessionId).toBe(started.data?.id);
    });

    it('names a few old sessions and the number of the rest', async () => {
      for (let i = 0; i < 9; i++) await save(id(`old${i}`), now - (i + 2) * HOUR);
      expect((await start()).success).toBe(true);
      const message = said();
      expect(message.match(/cleo session resume/g)).toHaveLength(3);
      expect(message).toContain('and 6 more');
      expect(message).toContain(id('old0'));
    });
  });

  it('AC4: an explicit session is never replaced by a second explicit start', async () => {
    vi.stubEnv('TERM_SESSION_ID', 'w0t0p0:t14996-explicit');
    const first = await sessionStart(env.tempDir, { scope: 'global', name: 'first' });
    expect(first.success).toBe(true);
    const second = await sessionStart(env.tempDir, { scope: 'global', name: 'second' });
    expect(second.success).toBe(false);
    expect(second.error?.code).toBe('E_SESSION_CONFLICT');
  });

  it('AC5: only the same conversation in the same worktree continues a closed crash', async () => {
    await crash(env, now);
    const elsewhere = await startImplicitSession(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: harnessKeys('codex', 'CODEX_THREAD_ID', 'x', 900004, '/w/T7'),
    });
    // Inside the grace window another harness neither closes nor continues it.
    expect(elsewhere?.closed).toEqual([]);
    expect(elsewhere?.continuedFrom).toBeNull();

    const keys = harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'old', 900005, '/w/T1');
    const { closed } = await closeOrphanedSessions(env.tempDir, { now, isHarnessLive: DEAD, keys });
    expect(closed.map((row) => row.sessionId)).toEqual([CRASHED]);
    const same = await startImplicitSession(env.tempDir, { now, isHarnessLive: DEAD, keys });
    expect(same?.continuedFrom).toBe(CRASHED);
    expect(same?.adopted).toEqual(['T001', 'T002']);
    expect(same?.notice).toBe(`resumed orphan ${CRASHED}, adopted claims T001, T002`);
    expect((await getSession(same?.sessionId ?? '', env.tempDir))?.previousSessionId).toBe(CRASHED);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(same?.sessionId);

    // Surfaced once: while that session lives, a new one in the harness continues nothing.
    const again = await startImplicitSession(env.tempDir, {
      now,
      isHarnessLive: (key) => key.includes(':900005@'),
      keys: harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'newer', 900006, '/w/T1'),
    });
    expect(again?.continuedFrom).toBeNull();
    expect(again?.notice).toBe('');
  });

  it('AC5: a crash noticed by another harness after the grace window stays adoptable', async () => {
    await crash(env, now - 10 * MINUTE);
    const other = await startImplicitSession(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: harnessKeys('codex', 'CODEX_THREAD_ID', 'y', 900007, '/w/T8'),
    });
    expect(other?.closed).toEqual([CRASHED]);
    expect(other?.continuedFrom).toBeNull();
    expect((await listOrphanSessions(env.tempDir)).map((o) => o.claims)).toEqual([
      ['T001', 'T002'],
    ]);
  });

  it('T15568: a full window of empty claims uses the index without loading large handoffs', async () => {
    const db = await getDb(env.tempDir);
    const endedAt = new Date(now).toISOString();
    const handoffJson = JSON.stringify({ coverage: '🟢'.repeat(4096), orphan: { claims: [] } });
    await db.insert(sessions).values(
      Array.from({ length: 100 }, (_, i) => ({
        id: `empty-${i}`,
        name: 'empty',
        status: 'ended' as const,
        endedAt,
        handoffJson,
      })),
    );
    const native = getNativeTasksDb(env.tempDir)!;
    const prepare = vi.spyOn(native, 'prepare');
    let reads: string[];
    try {
      expect(await listOrphanSessions(env.tempDir)).toEqual([]);
      reads = prepare.mock.calls
        .map(([statement]) => String(statement))
        .filter((statement) => statement.includes('from "tasks_sessions"'));
    } finally {
      prepare.mockRestore();
    }
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/substr\(cast\(.+as blob\), -512\)/i);
    const plan = native.prepare(`EXPLAIN QUERY PLAN ${reads[0]}`).all('ended', 100);
    expect(JSON.stringify(plan)).toContain('idx_tasks_sessions_orphan_window');
    expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
  });

  function expectOneHandoffRead(reads: string[]): void {
    const bodies = reads.filter(
      (query) =>
        query.includes('from "tasks_sessions"') &&
        query.includes('"handoff_json"') &&
        !query.includes('substr('),
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatch(/"id" in \(\?\)/i);
  }

  it('T15569: finds and adopts real claims behind multiple windows of newer empty handoffs', async () => {
    await crash(env, now);
    await closeOrphanedSessions(env.tempDir, {
      now: now + 10 * MINUTE,
      isHarnessLive: DEAD,
      keys: [],
    });
    const db = await getDb(env.tempDir);
    const endedAt = new Date(now + 11 * MINUTE).toISOString();
    const empty = JSON.stringify({ coverage: '🟢'.repeat(4096), orphan: { claims: [] } });
    await db.insert(sessions).values(
      Array.from({ length: 205 }, (_, i) => ({
        id: `newer-${i}`,
        name: 'empty',
        status: 'ended' as const,
        endedAt,
        handoffJson: empty,
      })),
    );
    const prepare = vi.spyOn(getNativeTasksDb(env.tempDir)!, 'prepare');
    try {
      expect(await listOrphanSessions(env.tempDir)).toMatchObject([
        { sessionId: CRASHED, claims: ['T001', 'T002'] },
      ]);
      const reads = prepare.mock.calls.map(([statement]) => String(statement));
      expectOneHandoffRead(reads);
      const pages = reads.filter((query) => query.includes('substr('));
      const later = pages.find((query) => query.includes('<='));
      expect(later).toBeDefined();
      const plan = getNativeTasksDb(env.tempDir)!
        .prepare(`EXPLAIN QUERY PLAN ${later}`)
        .all('ended', endedAt, 'newer-2', 101);
      expect(JSON.stringify(plan)).toContain('idx_tasks_sessions_orphan_window');
      expect(JSON.stringify(plan)).toContain('ended_at');
      expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
    } finally {
      prepare.mockRestore();
    }
    const adopter = 'ses_20261216100500_adopt1';
    await env.accessor.upsertSingleSession(session(adopter, now));
    const result = await adoptOrphanClaims(env.tempDir, CRASHED, {
      sessionId: adopter,
      agentId: null,
    });
    expect(result.adopted).toEqual(['T001', 'T002']);
    expect(await listOrphanSessions(env.tempDir)).toEqual([]);
  });

  it('T15569: avoids body reads for completed, retaken and already adopted claims', async () => {
    const db = await getDb(env.tempDir);
    await db
      .update(tasks)
      .set({
        status: 'done',
        pipelineStage: 'contribution',
        completedAt: new Date(now).toISOString(),
      })
      .where(eq(tasks.id, 'T002'));
    const owner = 'ses_20261216100500_owner1';
    await env.accessor.upsertSingleSession(session(owner, now));
    await env.accessor.claimTask('T003', { sessionId: owner, agentId: null, mode: 'acquire' });
    const coverage = 'x'.repeat(8192);
    await db.insert(sessions).values(
      Array.from({ length: 211 }, (_, i) => ({
        id: `old-${i}`,
        name: 'history',
        status: 'ended' as const,
        endedAt: new Date(now - i * 1000).toISOString(),
        notesJson: i < 210 && i % 3 === 0 ? '["[orphan-adopted-by:other]"]' : '[]',
        handoffJson: JSON.stringify({
          coverage,
          orphan: { claims: i === 210 ? ['T001', 'T002', 'T003'] : [`T00${1 + (i % 3)}`] },
        }),
      })),
    );
    const prepare = vi.spyOn(getNativeTasksDb(env.tempDir)!, 'prepare');
    try {
      expect(await listOrphanSessions(env.tempDir)).toMatchObject([
        { sessionId: 'old-210', claims: ['T001'] },
      ]);
      expectOneHandoffRead(prepare.mock.calls.map(([statement]) => String(statement)));
    } finally {
      prepare.mockRestore();
    }
  });

  it('T15569: skips empty and already adopted rows while preserving newest-first order', async () => {
    const db = await getDb(env.tempDir);
    await db.insert(sessions).values(
      Array.from({ length: 207 }, (_, i) => ({
        id: `row-${i}`,
        name: 'row',
        status: 'ended' as const,
        endedAt: i <= 100 ? new Date(now - i * 1000).toISOString() : null,
        notesJson: i === 0 ? '["[orphan-adopted-by:other]"]' : '[]',
        handoffJson: JSON.stringify({
          note: 'history',
          [i === 1 ? 'ORPHAN' : 'orphan']: {
            claims: [0, 99, 100, 101, 106, 107, 206].includes(i) ? ['T001'] : [],
          },
        }),
      })),
    );
    expect((await listOrphanSessions(env.tempDir)).map((o) => o.sessionId)).toEqual([
      'row-99',
      'row-100',
      'row-206',
      'row-107',
      'row-106',
      'row-101',
    ]);
  });

  it('T15568: ambiguous tails fall back to the full record, with or without the index', async () => {
    const db = await getDb(env.tempDir);
    const continuation = { nextActions: ['verify current PR head'] };
    const marker = {
      claims: ['T001'],
      reason: 'harness-gone',
      closedAt: new Date(now).toISOString(),
    };
    const bodies = [
      JSON.stringify({
        continuation,
        orphan: marker,
        nested: { note: 'n', orphan: { claims: [] } },
      }),
      JSON.stringify({
        continuation,
        orphan: { ...marker, signature: { worktree: 'x'.repeat(2048) } },
      }),
      JSON.stringify({ orphan: marker, continuation }),
      '{"invalid":, "orphan":{"claims":["T001"]}}',
    ];
    await db.insert(sessions).values(
      bodies.map((handoffJson, i) => ({
        id: `case-${i}`,
        name: 'case',
        status: 'ended' as const,
        endedAt: new Date(now - i * 1000).toISOString(),
        handoffJson,
      })),
    );
    const found = await listOrphanSessions(env.tempDir);
    expect(found.map((o) => [o.sessionId, o.claims, o.continuation])).toEqual(
      [0, 1, 2].map((i) => [`case-${i}`, ['T001'], continuation]),
    );
    await db.run(sql`DROP INDEX IF EXISTS idx_tasks_sessions_orphan_window`);
    expect(await listOrphanSessions(env.tempDir)).toEqual(found);
    const migration = readFileSync(
      new URL(
        '../../../migrations/drizzle-cleo-project/20261223030000_t15568-orphan-handoff-window/migration.sql',
        import.meta.url,
      ),
      'utf8',
    );
    const native = getNativeTasksDb(env.tempDir)!;
    // Setting the legacy pragma even to OFF makes LIKE unsafe in a schema expression.
    native.exec('PRAGMA case_sensitive_like = OFF');
    native.exec(migration);
    native.exec(migration);
    expect(await listOrphanSessions(env.tempDir)).toEqual(found);
    const stored = await db
      .select({ body: sessions.handoffJson })
      .from(sessions)
      .orderBy(sessions.id)
      .all();
    expect(stored.map((row) => row.body)).toEqual(bodies);
  });

  it('T15876: a live pid with another start time is a reused pid: its session is closed', async () => {
    const start = readProcessEntry(process.pid)?.startedAt ?? 'unknown';
    for (const [id, startedAt] of [
      ['ses_20261216080000_alive2', start],
      ['ses_20261216080000_reused', 'Thu Jan 1 00:00:00 1970'],
    ] as const) {
      await env.accessor.upsertSingleSession(session(id, now - 3 * 60 * MINUTE));
      await bindTerminalToSession(id, env.tempDir, [
        { key: `harness:claude:${process.pid}@${startedAt}`, source: 'process', kind: 'harness' },
      ]);
    }
    const { closed } = await closeOrphanedSessions(env.tempDir, { now, callerSessionId: null });
    expect(closed.map((row) => row.sessionId)).toEqual(['ses_20261216080000_reused']);
  });

  it('AC6: resume releases claims of offline agents whose harness is gone, never a live one', async () => {
    const live = 'ses_20261216080000_alive1';
    await env.accessor.upsertSingleSession(session(live, now - 3 * 60 * MINUTE));
    await bindTerminalToSession(live, env.tempDir, [
      { key: `harness:claude:${process.pid}@LIVE`, source: 'process', kind: 'harness' },
    ]);
    await env.accessor.claimTask('T003', { sessionId: live, agentId: null, mode: 'acquire' });
    // T001's holder has no session row here (it ran on another device, or the row was
    // pruned with its trigger suspended): no end trigger will ever release it.
    const longAgo = new Date(now - 3 * 60 * MINUTE).toISOString();
    const db = await getDb(env.tempDir);
    await db
      .update(tasks)
      .set({
        claimedBySession: 'ses_20261216000000_gone00',
        claimedAt: longAgo,
        leaseExpiresAt: longAgo,
      })
      .where(eq(tasks.id, 'T001'))
      .run();
    const caller = 'ses_20261216110000_caller';
    await env.accessor.upsertSingleSession(session(caller, now));

    const recovery = await reconcileOnResume(env.tempDir, {
      now: now + 3 * 60 * MINUTE,
      callerSessionId: caller,
      isHarnessLive: (key) => key.includes('@LIVE'),
      keys: [],
    });

    expect(recovery.released.map((c) => c.taskId)).toEqual(['T001']);
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
    expect((await env.accessor.loadSingleTask('T003'))?.claim?.sessionId).toBe(live);
    expect(recovery.closed).toEqual([]);
  });

  it('AC7: a stopped registered job carries its restart hint; a scratchpad script is non-durable', async () => {
    const probe = { isAlive: () => false, bootAtMs: () => now - 60 * MINUTE };
    await registerBackgroundJob(
      env.tempDir,
      {
        command: 'bash /private/tmp/claude-501/s/1/scratchpad/babysit.sh',
        purpose: 'merge loop',
        restartHint: 'bash /private/tmp/claude-501/s/1/scratchpad/babysit.sh &',
        pid: 999_999,
        sessionId: CRASHED,
      },
      probe,
    );
    await registerBackgroundJob(
      env.tempDir,
      {
        command: 'node scripts/watch.mjs',
        purpose: 'watcher',
        restartHint: 'node scripts/watch.mjs',
        pid: 999_998,
        sessionId: CRASHED,
      },
      probe,
    );
    const gone = await listGoneBackgroundJobs(env.tempDir, probe);
    expect(gone.map((j) => [j.purpose, j.restartHint, j.nonDurable])).toEqual([
      ['merge loop', 'bash /private/tmp/claude-501/s/1/scratchpad/babysit.sh &', true],
      ['watcher', 'node scripts/watch.mjs', false],
    ]);
    expect(isNonDurableJob({ command: 'sh -c "$TMPDIR/x.sh"', restartHint: '' })).toBe(true);
    expect(isNonDurableJob({ command: 'node /repo/tmp-tools/x.mjs', restartHint: '' })).toBe(false);
  });

  it('reads the harness signature from caller keys and stored bindings alike', () => {
    expect(
      harnessSignature(harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'a', 1, '/w/T1')),
    ).toEqual({
      worktree: 'worktree:/w/T1',
      harness: 'claude',
      agent: null,
      conversation: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    expect(
      harnessSignature([
        { key: 'env:CLAUDE_CODE_SESSION_ID=a|agent:worker-1', kind: 'agent' },
        { key: 'env:CLAUDE_CODE_SESSION_ID=a', kind: 'provider' },
      ]),
    ).toEqual({
      worktree: null,
      harness: 'CLAUDE_CODE_SESSION_ID',
      agent: 'worker-1',
      conversation: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
  });
  // ── Review of e9097c46 (safety before coverage) ─────────────────────────

  it('review 1: a session of unknown liveness is never closed, and is reported as liveness-unknown', async () => {
    const quiet = 'ses_20261216050000_quiet1';
    await env.accessor.upsertSingleSession(session(quiet, now - 3 * 60 * MINUTE));
    // A Claude Code session id records no process: nothing can prove it gone.
    await bindTerminalToSession(quiet, env.tempDir, [
      {
        key: 'env:CLAUDE_CODE_SESSION_ID=idle',
        source: 'CLAUDE_CODE_SESSION_ID',
        kind: 'provider',
      },
    ]);
    const recovery = await reconcileOnResume(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      callerSessionId: 'ses_20261216110000_caller',
      keys: [],
    });
    expect(recovery.closed).toEqual([]);
    expect(recovery.kept).toEqual([{ sessionId: quiet, reason: 'liveness-unknown', claims: [] }]);
    expect((await getSession(quiet, env.tempDir))?.status).toBe('active');
  });

  it('review 2/7: an unqualified caller of a harness live agents share starts nothing, so ambiguity still refuses', async () => {
    const provider: TerminalKey = {
      key: 'env:CLAUDE_CODE_SESSION_ID=lead',
      source: 'CLAUDE_CODE_SESSION_ID',
      kind: 'provider',
    };
    for (const name of ['a', 'b']) {
      const id = `ses_20261216090000_agent${name}`;
      await env.accessor.upsertSingleSession(session(id, now));
      await bindTerminalToSession(id, env.tempDir, [
        { key: `${provider.key}|agent:${name}`, source: 'CLEO_AGENT_ID', kind: 'agent' },
      ]);
    }
    expect(await startImplicitSession(env.tempDir, { now, keys: [provider] })).toBeNull();
    expect(await resolveTerminalBinding(env.tempDir, [provider])).toBeNull();
    await expect(ensureAgentSession(env.tempDir, [provider], {})).rejects.toThrow(
      /Several agents share this harness session \(a, b\)/,
    );
  });

  it('review 2: an implicit start never takes a worktree another live or unknown session owns', async () => {
    const owner = 'ses_20261216090000_owner1';
    await env.accessor.upsertSingleSession(session(owner, now));
    const worktree: TerminalKey = { key: 'worktree:/w/T5', source: 'cwd', kind: 'worktree' };
    await bindTerminalToSession(owner, env.tempDir, [
      worktree,
      { key: 'env:TERM_SESSION_ID=owner-tab', source: 'TERM_SESSION_ID', kind: 'terminal' },
    ]);
    // A named agent in that worktree gets its own session; the worktree stays with its owner.
    vi.stubEnv('CLEO_AGENT_ID', 'helper');
    const provider = 'env:CLAUDE_CODE_SESSION_ID=shared';
    const agentStart = await startImplicitSession(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: [
        worktree,
        { key: provider, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
        { key: `${provider}|agent:helper`, source: 'CLEO_AGENT_ID', kind: 'agent' },
      ],
    });
    expect(agentStart?.sessionId).toBeTruthy();
    expect(agentStart?.sessionId).not.toBe(owner);
    vi.stubEnv('CLEO_AGENT_ID', '');
    // An unqualified caller in another tab of that worktree is not given it either.
    const tabStart = await startImplicitSession(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: [
        worktree,
        { key: 'env:TERM_SESSION_ID=other', source: 'TERM_SESSION_ID', kind: 'terminal' },
      ],
    });
    expect(tabStart).not.toBeNull();
    expect((await resolveTerminalBinding(env.tempDir, [worktree]))?.session.id).toBe(owner);
  });

  it('review 3: a live implicit session is never taken over by handle alone', async () => {
    const implicit = 'ses_20261216090000_implic';
    await env.accessor.upsertSingleSession({
      ...session(implicit, now),
      notes: [IMPLICIT_SESSION_NOTE],
      agentHandle: 'h1',
    });
    const start = readProcessEntry(process.pid)?.startedAt ?? 'unknown';
    const liveForeign: TerminalKey = {
      key: `harness:other:${process.pid}@${start}`,
      source: 'process',
      kind: 'harness',
    };
    await bindTerminalToSession(implicit, env.tempDir, [liveForeign]);
    await env.accessor.claimTask('T001', { sessionId: implicit, agentId: null, mode: 'acquire' });

    const started = await sessionStart(env.tempDir, { scope: 'global', agentHandle: 'h1' });
    expect(started.success).toBe(false);
    expect(started.error?.code).toBe('E_SESSION_CONFLICT');
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(implicit);
    // Supersedable only when every process it recorded is the caller's own or dead.
    expect(
      await isSupersedableImplicit(
        env.tempDir,
        { id: implicit, notes: [IMPLICIT_SESSION_NOTE] },
        [],
      ),
    ).toBe(false);
    expect(
      await isSupersedableImplicit(env.tempDir, { id: implicit, notes: [IMPLICIT_SESSION_NOTE] }, [
        liveForeign,
      ]),
    ).toBe(true);
    expect(
      await isSupersedableImplicit(
        env.tempDir,
        { id: implicit, notes: [IMPLICIT_SESSION_NOTE] },
        [],
        DEAD,
      ),
    ).toBe(true);
  });

  it('review 4/9: a handoff that cannot be written keeps the session and its claims, reported as failed', async () => {
    await crash(env, now - 10 * MINUTE);
    // The write-once handoff slot is already taken by something that is not an orphan record.
    await insertHandoffEntry(CRASHED, JSON.stringify({ note: 'unrelated' }), env.tempDir);
    const board = await computeResumeBoard(env.tempDir, {
      prs: false,
      reconcile: true,
      reconcileOptions: {
        now,
        isHarnessLive: DEAD,
        keys: harnessKeys('codex', 'CODEX_THREAD_ID', 'z', 900010, '/w/T9'),
        callerSessionId: 'ses_20261216110000_caller',
      },
    });
    expect(board.recovery?.closed).toEqual([]);
    expect(board.recovery?.failed.map((f) => [f.sessionId, f.claims])).toEqual([
      [CRASHED, ['T001', 'T002']],
    ]);
    expect((await getSession(CRASHED, env.tempDir))?.status).toBe('active');
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(CRASHED);
  });

  it('review 5: an orphan is offered once; tasks its adopter released are not re-offered', async () => {
    await crash(env, now - 10 * MINUTE);
    await closeOrphanedSessions(env.tempDir, { now, isHarnessLive: DEAD, keys: [] });
    const adopter = 'ses_20261216100500_adopt1';
    await env.accessor.upsertSingleSession(session(adopter, now));
    expect(
      (await adoptOrphanClaims(env.tempDir, CRASHED, { sessionId: adopter, agentId: null }))
        .adopted,
    ).toEqual(['T001', 'T002']);
    // The adopter ends without finishing: its claims are released again.
    await endSession(env.tempDir, { sessionId: adopter });
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();

    expect(await listOrphanSessions(env.tempDir)).toEqual([]);
    const again = await startImplicitSession(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'later', 900011, '/w/T1'),
    });
    expect(again?.continuedFrom).toBeNull();
    expect(again?.adopted).toEqual([]);
  });

  it('T15876: a new conversation in the same harness and worktree cannot inherit a crash', async () => {
    await crash(env, now);
    const sameHarness = harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'fresh', 900012, '/w/T1');
    // The worktree still names the crashed session, but it is proven gone.
    expect(await resolveTerminalBinding(env.tempDir, sameHarness)).toBeNull();
    const same = await startImplicitSession(env.tempDir, { now, keys: sameHarness });
    expect(same?.continuedFrom).toBeNull();
    expect(same?.adopted).toEqual([]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(CRASHED);
    expect((await resolveTerminalBinding(env.tempDir, sameHarness))?.session.id).toBe(
      same?.sessionId,
    );
  });

  it('review 6: another harness in the crashed worktree starts new and adopts explicitly', async () => {
    await crash(env, now);
    const codex = harnessKeys('codex', 'CODEX_THREAD_ID', 'cx', 900013, '/w/T1');
    expect(await resolveTerminalBinding(env.tempDir, codex)).toBeNull();
    const fresh = await startImplicitSession(env.tempDir, { now, keys: codex });
    expect(fresh?.continuedFrom).toBeNull();
    expect((await getSession(CRASHED, env.tempDir))?.status).toBe('active');

    vi.stubEnv('CODEX_THREAD_ID', 'cx');
    vi.stubEnv('CLEO_SESSION_ID', fresh?.sessionId ?? '');
    // Its work may outlive the harness, so adoption waits for the grace window (T15912).
    await expect(adoptSessionClaims(env.tempDir, CRASHED)).rejects.toThrow('was active');
    expect((await getSession(CRASHED, env.tempDir))?.status).toBe('active');
    await env.accessor.upsertSingleSession(session(CRASHED, Date.now() - 6 * MINUTE));
    const adopted = await adoptSessionClaims(env.tempDir, CRASHED);
    expect(adopted.adopted).toEqual(['T001', 'T002']);
    expect((await getSession(CRASHED, env.tempDir))?.status).toBe('ended');
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(fresh?.sessionId);
  });

  it("review 8: resume never releases the caller's own claims or a holder of unknown liveness", async () => {
    const caller = 'ses_20261216110000_caller';
    const unknown = 'ses_20261216050000_unknwn';
    await env.accessor.upsertSingleSession(session(caller, now - 3 * 60 * MINUTE));
    await env.accessor.upsertSingleSession(session(unknown, now - 3 * 60 * MINUTE));
    await bindTerminalToSession(unknown, env.tempDir, [
      { key: 'env:CODEX_THREAD_ID=quiet', source: 'CODEX_THREAD_ID', kind: 'provider' },
    ]);
    const longAgo = new Date(now - 3 * 60 * MINUTE).toISOString();
    const db = await getDb(env.tempDir);
    for (const [taskId, holder] of [
      ['T001', caller],
      ['T002', unknown],
    ] as const) {
      await db
        .update(tasks)
        .set({ claimedBySession: holder, claimedAt: longAgo, leaseExpiresAt: longAgo })
        .where(eq(tasks.id, taskId))
        .run();
    }
    const recovery = await reconcileOnResume(env.tempDir, {
      now,
      callerSessionId: caller,
      isHarnessLive: DEAD,
      keys: [],
    });
    expect(recovery.released).toEqual([]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(caller);
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(unknown);
    expect(recovery.kept).toEqual([
      { sessionId: unknown, reason: 'liveness-unknown', claims: ['T002'] },
    ]);
  });

  it('AC1 end to end: a killed harness and a clean end give the same board through the real probe', async () => {
    const HOLDER = 'ses_20261216100000_e2e001';
    const provider = 'env:CLAUDE_CODE_SESSION_ID=e2e';
    /** One run: a real process holds a session and claims two tasks, then ends cleanly or is killed. */
    const run = async (finish: 'clean' | 'kill'): Promise<ResumeBoard> => {
      const identity = readDeclaredProjectIdentity(env.tempDir);
      expect(identity?.source).toBe('project-info');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      const exited = new Promise((r) => child.once('exit', r));
      const pid = child.pid ?? 0;
      await new Promise((r) => setTimeout(r, 200));
      const started = readProcessEntry(pid)?.startedAt ?? 'unknown';
      await env.accessor.upsertSingleSession(session(HOLDER, Date.now() - 10 * MINUTE));
      await bindTerminalToSession(HOLDER, env.tempDir, [
        { key: 'worktree:/w/T1', source: 'cwd', kind: 'worktree' },
        { key: provider, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
        { key: `harness:node:${pid}@${started}|${provider}`, source: 'process', kind: 'harness' },
      ]);
      for (const taskId of ['T001', 'T002']) {
        await env.accessor.claimTask(taskId, { sessionId: HOLDER, agentId: null, mode: 'acquire' });
      }
      try {
        if (finish === 'clean') {
          // `cleo session end` with no flags: end, then the debrief and its handoff.
          expect((await sessionEnd(env.tempDir, undefined, { sessionId: HOLDER })).success).toBe(
            true,
          );
          expect((await sessionComputeDebrief(env.tempDir, HOLDER, {})).success).toBe(true);
        } else {
          // While the process runs, a fresh call with the real probe closes nothing.
          expect((await reconcileOnResume(env.tempDir)).closed).toEqual([]);
        }
      } finally {
        child.kill('SIGKILL');
      }
      await exited;
      // A fresh CLEO call: `cleo resume` with the real liveness probe, nothing injected.
      const board = await computeResumeBoard(env.tempDir, { prs: false, reconcile: true });
      expect(board.summary.projectAnchors).toMatchObject({
        status: 'absent',
        projectRoot: env.tempDir,
        expectedProjectId: identity?.projectId,
        file: join(env.tempDir, '.cleo', 'project.json'),
      });
      return board;
    };

    const clean = await run('clean');
    await env.cleanup();
    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    await seedTasks(env.accessor, TASKS);
    const crashed = await run('kill');

    // Sections excluded from the equality, each asserted on its own below:
    // - generatedAt and the end/close stamps: wall clock of two separate runs;
    // - recovery: only the crash path has something to recover (the close it did);
    // - orphans and summary.crashedSessions: only a crash leaves claims to adopt (a clean end gave them up);
    // - continuity[].continuation, its PR label and projectHandoff: a clean end with no note
    //   records none; a crash derives one (AC2), so the crash board holds MORE.
    // - anchor source identity: each fixture's actual identity is checked above.
    const comparable = (board: ResumeBoard): unknown =>
      JSON.parse(
        JSON.stringify({
          ...board,
          generatedAt: 0,
          recovery: undefined,
          orphans: undefined,
          projectHandoff: undefined,
          continuity: board.continuity.map((c) =>
            c.id === HOLDER
              ? {
                  ...c,
                  continuation: undefined,
                  generatedContinuation: undefined,
                  actionPrStatus: undefined,
                }
              : c,
          ),
          summary: {
            ...board.summary,
            crashedSessions: undefined,
            projectAnchors: {
              ...board.summary.projectAnchors,
              projectRoot: '<fixture-root>',
              expectedProjectId: '<fixture-project-id>',
              file: '<fixture-root>/.cleo/project.json',
            },
          },
        }).replace(/"(endedAt|closedAt)":"[^"]+"/g, '"$1":0'),
      );
    expect(comparable(crashed)).toEqual(comparable(clean));

    expect(clean.recovery?.closed).toEqual([]);
    expect(clean.orphans).toEqual([]);
    expect(clean.summary.crashedSessions).toBeUndefined();
    expect(crashed.summary.crashedSessions).toMatchObject({
      count: 1,
      sessions: [{ sessionId: HOLDER, tasks: ['T001', 'T002'] }],
    });
    expect(crashed.recovery?.closed.map((o) => [o.sessionId, o.reason, o.claims])).toEqual([
      [HOLDER, 'harness-gone', ['T001', 'T002']],
    ]);
    expect(crashed.orphans.map((o) => [o.sessionId, o.claims])).toEqual([
      [HOLDER, ['T001', 'T002']],
    ]);
    expect(clean.continuity.find((c) => c.id === HOLDER)?.generatedContinuation).toBeUndefined();
    expect(crashed.continuity.find((c) => c.id === HOLDER)?.generatedContinuation).toBe(true);
    const derived = crashed.continuity.find((c) => c.id === HOLDER)?.continuation;
    expect(clean.continuity.find((c) => c.id === HOLDER)?.continuation ?? null).toBeNull();
    expect(derived?.nextActions[0]).toContain('continue T001');
    expect(clean.continuity.find((c) => c.id === HOLDER)?.actionPrStatus).toBeUndefined();
    expect(crashed.continuity.find((c) => c.id === HOLDER)?.actionPrStatus).toBe('unknown');
    // Nothing the clean board carries is missing after the crash.
    for (const ws of clean.projectHandoff.workstreams) {
      expect(crashed.projectHandoff.workstreams.map((w) => w.key)).toContain(ws.key);
    }
    // The derived continuation is persisted with the close.
    const row = await getSession(HOLDER, env.tempDir);
    expect(JSON.parse(row?.handoffJson ?? '{}').continuation).toEqual(derived);
  });

  // ── Re-review of 3c745421 ───────────────────────────────────────────────

  it('re-review AC3: a failed close keeps its stale claims; resume releases nothing of it', async () => {
    await crash(env, now - 3 * 60 * MINUTE);
    await insertHandoffEntry(CRASHED, JSON.stringify({ note: 'unrelated' }), env.tempDir);
    const recovery = await reconcileOnResume(env.tempDir, {
      now: now + 3 * 60 * MINUTE,
      isHarnessLive: DEAD,
      keys: [],
      callerSessionId: 'ses_20261216110000_caller',
    });
    expect(recovery.failed.map((f) => f.sessionId)).toEqual([CRASHED]);
    expect(recovery.released).toEqual([]);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(CRASHED);
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(CRASHED);
  });

  it('re-review AC3: an earlier orphan handoff that misses a held claim does not stand in for it', async () => {
    await crash(env, now - 10 * MINUTE);
    const earlier = {
      orphan: {
        reason: 'harness-gone',
        closedAt: new Date(now).toISOString(),
        claims: ['T001'],
        signature: {},
      },
    };
    await insertHandoffEntry(CRASHED, JSON.stringify(earlier), env.tempDir);
    const { closed, failed } = await closeOrphanedSessions(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: [],
    });
    expect(closed).toEqual([]);
    expect(failed.map((f) => [f.sessionId, f.claims])).toEqual([[CRASHED, ['T001', 'T002']]]);
    expect((await getSession(CRASHED, env.tempDir))?.status).toBe('active');
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(CRASHED);
  });

  it('T15876: a fresh unbound agent adopts only the crashed session it names', async () => {
    await crash(env, now - 10 * MINUTE);
    const other = 'ses_20261216100000_crash2';
    await env.accessor.upsertSingleSession(session(other, now - 10 * MINUTE));
    await bindTerminalToSession(
      other,
      env.tempDir,
      harnessKeys('codex', 'CODEX_THREAD_ID', 'other', 900021, '/w/T2'),
    );
    await env.accessor.claimTask('T003', { sessionId: other, agentId: null, mode: 'acquire' });

    vi.stubEnv('TERM_SESSION_ID', 'w0t0p0:t15876-fresh');
    expect((await adoptSessionClaims(env.tempDir, CRASHED)).adopted).toEqual(['T001', 'T002']);
    const holder = (await env.accessor.loadSingleTask('T001'))?.claim?.sessionId ?? '';
    expect((await getSession(holder, env.tempDir))?.notes).toContain(IMPLICIT_SESSION_NOTE);
    expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(holder);
    expect((await env.accessor.loadSingleTask('T003'))?.claim?.sessionId).toBe(other);
    expect(await getSession(other, env.tempDir)).toMatchObject({ status: 'active' });
  });

  it.each([
    'implicit start',
    'explicit adoption',
  ] as const)('T15876: an implicit start and an adoption race for one orphan; %s runs first', async (first) => {
    await crash(env, now - 10 * MINUTE);
    const keys = harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'old', 900022, '/w/T1');
    await closeOrphanedSessions(env.tempDir, { now, isHarnessLive: DEAD, keys });
    const rival = 'ses_20261216100500_rival1';
    await env.accessor.upsertSingleSession(session(rival, now));
    const start = () => startImplicitSession(env.tempDir, { now, isHarnessLive: DEAD, keys });
    const adopt = () =>
      adoptOrphanClaims(env.tempDir, CRASHED, { sessionId: rival, agentId: null }).catch(
        (err: Error) => err,
      );
    const runs = first === 'implicit start' ? ([start(), adopt()] as const) : null;
    const [adopted, started] = runs
      ? [await runs[1], await runs[0]]
      : await Promise.all([adopt(), start()]);
    const startWon = started?.continuedFrom === CRASHED;
    const winner = startWon ? started.sessionId : rival;
    expect(adopted instanceof Error).toBe(startWon);
    expect(started?.adopted).toEqual(startWon ? ['T001', 'T002'] : []);
    for (const id of ['T001', 'T002'])
      expect((await env.accessor.loadSingleTask(id))?.claim?.sessionId).toBe(winner);
    const successor = startWon ? winner : null;
    expect((await getSession(CRASHED, env.tempDir))?.nextSessionId ?? null).toBe(successor);
    expect(
      (await getSession(started?.sessionId ?? '', env.tempDir))?.previousSessionId ?? null,
    ).toBe(startWon ? CRASHED : null);
  });

  it.each([
    ['adopted', `notes_json = '["[orphan-adopted-by:ses_rival]"]'`],
    ['given a successor', `next_session_id = 'ses_20261216100500_rival2'`],
  ])('T15876: an implicit start takes nothing from an orphan %s after it chose it', async (_label, change) => {
    await crash(env, now - 10 * MINUTE);
    const keys = harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'old', 900023, '/w/T1');
    await closeOrphanedSessions(env.tempDir, { now, isHarnessLive: DEAD, keys });
    await env.accessor.upsertSingleSession(session('ses_20261216100500_rival2', now));
    const db = await getDb(env.tempDir);
    const table = `main."${getTableName(sessions)}"`;
    // The rival commits between the choice of the orphan and its adoption.
    db.run(
      sql.raw(
        `CREATE TEMP TRIGGER rival_first AFTER INSERT ON ${table} BEGIN UPDATE "${getTableName(sessions)}" SET ${change} WHERE id = '${CRASHED}'; END`,
      ),
    );
    const started = await startImplicitSession(env.tempDir, { now, isHarnessLive: DEAD, keys });
    expect(started).toMatchObject({ continuedFrom: null, adopted: [], notice: '' });
    const own = await getSession(started?.sessionId ?? '', env.tempDir);
    expect(own?.status).toBe('active');
    expect(own?.previousSessionId ?? null).toBeNull();
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
    expect((await env.accessor.loadSingleTask('T002'))?.claim).toBeUndefined();
  });

  it('re-review AC4: two concurrent starts never both take a free worktree', async () => {
    const db = await getDb(env.tempDir);
    const table = getTableName(sessionTerminalBindings);
    db.run(sql.raw('CREATE TEMP TABLE worktree_moves (from_session TEXT, to_session TEXT)'));
    db.run(
      sql.raw(
        `CREATE TEMP TRIGGER worktree_moved AFTER UPDATE ON main."${table}" WHEN OLD.key_kind = 'worktree' AND OLD.session_id <> NEW.session_id BEGIN INSERT INTO worktree_moves VALUES (OLD.session_id, NEW.session_id); END`,
      ),
    );
    const worktree: TerminalKey = { key: 'worktree:/w/T7', source: 'cwd', kind: 'worktree' };
    const tab = (name: string): TerminalKey => ({
      key: `env:TERM_SESSION_ID=${name}`,
      source: 'TERM_SESSION_ID',
      kind: 'terminal',
    });
    const [a, b] = await Promise.all([
      startImplicitSession(env.tempDir, { now, keys: [worktree, tab('a')] }),
      startImplicitSession(env.tempDir, { now, keys: [worktree, tab('b')] }),
    ]);
    expect(a?.sessionId).toBeTruthy();
    expect(b?.sessionId).toBeTruthy();
    // The first owner is never overwritten by the second start.
    expect(db.all(sql.raw('SELECT * FROM worktree_moves'))).toEqual([]);
    // Serialized: exactly one session is started; the second caller joins it.
    expect(a?.sessionId).toBe(b?.sessionId);
    const active = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.status, 'active'))
      .all();
    expect(active.map((r) => r.id)).toEqual([a?.sessionId]);
    expect((await resolveTerminalBinding(env.tempDir, [worktree]))?.session.id).toBe(a?.sessionId);
  });

  it('round 3 AC4: across processes the binding compare-and-set picks one winner; the loser writes nothing', async () => {
    const racers = ['ses_20261216120000_raceA', 'ses_20261216120000_raceB'];
    for (const id of racers) await env.accessor.upsertSingleSession(session(id, now));
    const keys: TerminalKey[] = [
      { key: 'worktree:/w/T8', source: 'cwd', kind: 'worktree' },
      { key: 'env:TERM_SESSION_ID=race', source: 'TERM_SESSION_ID', kind: 'terminal' },
    ];
    const results = await Promise.all(
      racers.map((id) => sessionStore.claimTerminalForSession(id, env.tempDir, keys, DEAD)),
    );
    const winners = racers.filter((_, i) => (results[i]?.length ?? 0) > 0);
    expect(winners).toHaveLength(1);
    const loser = racers.find((id) => id !== winners[0]) ?? '';
    const rows = await sessionStore.listSessionBindingKeys([loser], env.tempDir);
    expect(rows.get(loser) ?? []).toEqual([]);
    expect((await resolveTerminalBinding(env.tempDir, keys))?.session.id).toBe(winners[0]);
  });

  it('round 3: a close re-checks liveness right before it writes anything', async () => {
    await crash(env, now - 10 * MINUTE);
    // Dead when judged, back by the time the close would write.
    let probes = 0;
    const { closed } = await closeOrphanedSessions(env.tempDir, {
      now,
      keys: [],
      isHarnessLive: () => probes++ > 0,
    });
    expect(closed).toEqual([]);
    const row = await getSession(CRASHED, env.tempDir);
    expect(row?.status).toBe('active');
    expect(row?.handoffJson ?? null).toBeNull();
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(CRASHED);
  });

  describe('re-review AC5: a reused provider id', () => {
    const provider: TerminalKey = {
      key: 'env:CLAUDE_CODE_SESSION_ID=conv',
      source: 'CLAUDE_CODE_SESSION_ID',
      kind: 'provider',
    };
    const tree = (path: string): TerminalKey => ({
      key: `worktree:${path}`,
      source: 'cwd',
      kind: 'worktree',
    });
    const harness = (program: string, pid: number, start: string): TerminalKey => ({
      key: `harness:${program}:${pid}@${start}|${provider.key}`,
      source: 'process',
      kind: 'harness',
    });
    const RESUMED = 'ses_20261216090000_resum1';
    const liveStart = (): string => readProcessEntry(process.pid)?.startedAt ?? 'unknown';
    const crashedConversation = async (): Promise<void> => {
      await env.accessor.upsertSingleSession(session(RESUMED, now - 30 * MINUTE));
      await bindTerminalToSession(RESUMED, env.tempDir, [
        tree('/w/T3'),
        provider,
        harness('claude', 900020, 'Thu Jan 1 00:00:00 1970'),
      ]);
      await env.accessor.claimTask('T001', { sessionId: RESUMED, agentId: null, mode: 'acquire' });
      sessionStore.takeCrashResumeNotices();
    };
    const receipts = async () =>
      (await getDb(env.tempDir))
        .select({ details: auditLog.detailsJson, domain: auditLog.domain })
        .from(auditLog)
        .where(eq(auditLog.action, 'session_crash_resumed'))
        .all();

    it('T16711: a helper in its own worktree leaves the conversation with the lead whose process ended', async () => {
      await crashedConversation();
      const helper = 'ses_20261216120000_helper';
      await env.accessor.upsertSingleSession(session(helper, now));
      const own = harness('claude', process.pid, liveStart());
      const bound = await sessionStore.claimTerminalForSession(
        helper,
        env.tempDir,
        [tree('/w/T4'), provider, own],
        DEAD,
      );
      expect(bound?.map((k) => k.key)).toEqual([tree('/w/T4').key, own.key]);
      const lead = (await sessionStore.listSessionBindingKeys([RESUMED], env.tempDir)).get(RESUMED);
      expect(lead?.map((k) => k.key)).toContain(provider.key);
      // In the lead's own worktree the new session follows it, and takes the conversation too.
      const next = 'ses_20261216120500_next01';
      await env.accessor.upsertSingleSession(session(next, now));
      const taken = await sessionStore.claimTerminalForSession(
        next,
        env.tempDir,
        [tree('/w/T3'), provider],
        DEAD,
      );
      expect(taken?.map((k) => k.key)).toEqual([tree('/w/T3').key, provider.key]);
    });

    it('T15875: heartbeat expiry never displaces a live harness', async () => {
      const agentHandle = 'secretary';
      await env.accessor.upsertSingleSession({
        ...session(RESUMED, now - sessionStore.SESSION_LIVE_TTL_MS - MINUTE),
        agentHandle,
      });
      await bindTerminalToSession(RESUMED, env.tempDir, [
        provider,
        harness('claude', process.pid, liveStart()),
      ]);
      await env.accessor.upsertSingleSession({ ...session(CRASHED, now), agentHandle });
      expect((await sessionResume(env.tempDir, CRASHED)).error?.message).toContain(RESUMED);
    });

    it('T15875: two provider conversations cannot adopt a role when no process identity is available', async () => {
      await env.accessor.upsertSingleSession({ ...session(RESUMED, now), agentHandle: 'helpdesk' });
      const identity = vi.spyOn(await import('../terminal-identity.js'), 'resolveTerminalKeys');
      try {
        identity.mockReturnValue([provider]);
        expect((await sessionResume(env.tempDir, RESUMED)).success).toBe(true);
        identity.mockReturnValue([{ ...provider, key: provider.key + '-copy' }]);
        const refused = await sessionResume(env.tempDir, RESUMED);
        expect(refused.error?.message).toContain(RESUMED);
        expect(refused.error?.message).not.toContain(provider.key);
        vi.stubEnv('CLEO_SESSION_ID', RESUMED);
        expect((await taskClaim(env.tempDir, { taskId: 'T002' })).error?.message).toContain(
          RESUMED,
        );
        identity.mockReturnValue([provider]);
        expect((await taskClaim(env.tempDir, { taskId: 'T002' })).success).toBe(true);
      } finally {
        identity.mockRestore();
      }
    });

    it('T15875: two live harnesses on one provider session cannot both claim', async () => {
      await env.accessor.upsertSingleSession({ ...session(RESUMED, now), agentHandle: 'helpdesk' });
      const first = harness('claude', process.pid, liveStart());
      const second = harness(
        'claude',
        process.ppid,
        readProcessEntry(process.ppid)?.startedAt ?? 'unknown',
      );
      for (const key of [first, second, first]) {
        await bindTerminalToSession(RESUMED, env.tempDir, [provider, key]);
      }
      const identity = vi.spyOn(await import('../terminal-identity.js'), 'resolveTerminalKeys');
      try {
        identity.mockReturnValue([provider, second]);
        vi.stubEnv('CLEO_SESSION_ID', RESUMED);
        expect((await readResumeLead(env.tempDir, false)).duplicateSessions).toEqual([
          {
            role: 'agent:helpdesk',
            holder: RESUMED,
            duplicate: RESUMED,
            holderBinding: `pid ${process.pid}`,
            duplicateBinding: `pid ${process.ppid}`,
          },
        ]);
        expect((await taskClaim(env.tempDir, { taskId: 'T002' })).error?.message).toContain(
          `pid ${process.pid}`,
        );
        // The first process moved on to a new conversation (/clear). It was recorded first, so it
        // still holds the session (T15997): the copy must not lock it out, nor get in itself.
        const cleared = [
          { ...provider, key: provider.key + '-cleared' },
          { ...first, key: first.key + '-cleared' },
        ];
        const claimant = async () =>
          (await env.accessor.loadSingleTask('T002'))?.claim?.sessionId ?? null;
        /** The copy, in the old conversation: refused for resume and claim, by the holder's pid. */
        const copyIsRefused = async (held: string | null) => {
          identity.mockReturnValue([provider, second]);
          for (const act of [
            () => sessionResume(env.tempDir, RESUMED),
            () => taskClaim(env.tempDir, { taskId: 'T002' }),
          ]) {
            const { success, error } = await act();
            expect(success).toBe(false);
            expect(`${error?.message} ${error?.fix}`).toContain(`pid ${process.pid}`);
          }
          expect(await claimant()).toBe(held);
        };
        // Without the exported id the first is offered its session, not continued in it.
        vi.stubEnv('CLEO_SESSION_ID', undefined);
        identity.mockReturnValue(cleared);
        expect(await sessionStore.resolveBoundSessionId(env.tempDir)).toBeNull();
        expect(await sessionStore.requireBoundSession('claim', env.tempDir)).toBeNull();
        const left = await getSession(RESUMED, env.tempDir);
        expect(left && (await sessionStore.callerMayTake(left, env.tempDir))).toBe('resume');
        await copyIsRefused(null);
        vi.stubEnv('CLEO_SESSION_ID', RESUMED);
        await copyIsRefused(null);
        // With it, the first resumes and claims, and the copy stays out.
        identity.mockReturnValue(cleared);
        const resumed = await sessionResume(env.tempDir, RESUMED);
        expect(resumed.success, resumed.error?.message).toBe(true);
        const claimed = await taskClaim(env.tempDir, { taskId: 'T002' });
        expect(claimed.success, claimed.error?.message).toBe(true);
        await copyIsRefused(RESUMED);
      } finally {
        identity.mockRestore();
      }
    });

    it('resumes the same conversation only through recovery: a receipt and a once-only notice', async () => {
      await crashedConversation();
      const keys = [tree('/w/T3'), provider, harness('claude', process.pid, liveStart())];
      expect((await resolveTerminalBinding(env.tempDir, keys))?.session.id).toBe(RESUMED);
      expect(sessionStore.takeCrashResumeNotices()).toEqual([
        `resumed session ${RESUMED} after crash; claims T001 kept`,
      ]);
      const [receipt] = await receipts();
      expect(receipt?.domain).toBe('session');
      expect(JSON.parse(receipt?.details ?? '{}')).toMatchObject({
        generation: 1,
        previousHarness: [harness('claude', 900020, 'Thu Jan 1 00:00:00 1970').key],
        claims: ['T001'],
      });
      // Surfaced once: the next call in that process is the session's own.
      expect((await resolveTerminalBinding(env.tempDir, keys))?.session.id).toBe(RESUMED);
      expect(sessionStore.takeCrashResumeNotices()).toEqual([]);
      expect(await receipts()).toHaveLength(1);
      expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(RESUMED);
    });

    it('never revives a session for a non-resumable provider id', async () => {
      const gemini: TerminalKey = {
        key: 'env:GEMINI_SESSION_ID=g1',
        source: 'GEMINI_SESSION_ID',
        kind: 'provider',
      };
      const geminiHarness = (pid: number, start: string): TerminalKey => ({
        key: `harness:gemini:${pid}@${start}|${gemini.key}`,
        source: 'process',
        kind: 'harness',
      });
      await env.accessor.upsertSingleSession(session(RESUMED, now - 30 * MINUTE));
      await bindTerminalToSession(RESUMED, env.tempDir, [
        tree('/w/T3'),
        gemini,
        geminiHarness(900021, 'Thu Jan 1 00:00:00 1970'),
      ]);
      expect(
        await resolveTerminalBinding(env.tempDir, [
          tree('/w/T3'),
          gemini,
          geminiHarness(process.pid, liveStart()),
        ]),
      ).toBeNull();
      expect(await receipts()).toEqual([]);
    });

    it('treats a caller with no harness record as unknown: no revival', async () => {
      await crashedConversation();
      expect(await resolveTerminalBinding(env.tempDir, [tree('/w/T3'), provider])).toBeNull();
      expect(await receipts()).toEqual([]);
    });

    it('never revives the binding from another worktree or another harness kind', async () => {
      await crashedConversation();
      const live = liveStart();
      expect(
        await resolveTerminalBinding(env.tempDir, [
          tree('/w/T4'),
          provider,
          harness('claude', process.pid, live),
        ]),
      ).toBeNull();
      expect(
        await resolveTerminalBinding(env.tempDir, [
          tree('/w/T3'),
          provider,
          harness('codex', process.pid, live),
        ]),
      ).toBeNull();
      expect(await receipts()).toEqual([]);
    });
  });

  it('re-review AC5: a failed adoption marker write fails loudly and moves no claim', async () => {
    await crash(env, now - 10 * MINUTE);
    await closeOrphanedSessions(env.tempDir, { now, isHarnessLive: DEAD, keys: [] });
    const adopter = 'ses_20261216100500_adopt2';
    await env.accessor.upsertSingleSession(session(adopter, now));
    const db = await getDb(env.tempDir);
    db.run(
      sql.raw(
        `CREATE TEMP TRIGGER adoption_marker_fails BEFORE UPDATE ON main."${getTableName(sessions)}" WHEN NEW.notes_json LIKE '%orphan-adopted-by%' BEGIN SELECT RAISE(ABORT, 'marker write failed'); END`,
      ),
    );
    await expect(
      adoptOrphanClaims(env.tempDir, CRASHED, { sessionId: adopter, agentId: null }),
    ).rejects.toMatchObject({ cause: { message: expect.stringContaining('marker write failed') } });
    expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
    expect((await env.accessor.loadSingleTask('T002'))?.claim).toBeUndefined();
  });

  it('re-review AC6: a session that recorded no binding is never closed, even on explicit adoption', async () => {
    const silent = 'ses_20261216050000_silent';
    await env.accessor.upsertSingleSession(session(silent, now - 3 * 60 * MINUTE));
    const caller = 'ses_20261216110000_caller';
    await env.accessor.upsertSingleSession(session(caller, now));
    const recovery = await reconcileOnResume(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: [],
      callerSessionId: caller,
    });
    expect(recovery.closed).toEqual([]);
    expect(recovery.kept).toContainEqual({
      sessionId: silent,
      reason: 'liveness-unknown',
      claims: [],
    });
    vi.stubEnv('CLEO_SESSION_ID', caller);
    const adopted = await adoptSessionClaims(env.tempDir, silent);
    expect(adopted.adopted).toEqual([]);
    expect((await getSession(silent, env.tempDir))?.status).toBe('active');
  });

  it('re-review AC6: a forced release clears only the lease it read', async () => {
    const holder = 'ses_20261216080000_holder';
    await env.accessor.upsertSingleSession(session(holder, now));
    const lease = await env.accessor.claimTask('T001', {
      sessionId: holder,
      agentId: null,
      mode: 'acquire',
    });
    const stale = { sessionId: holder, leaseExpiresAt: '2000-01-01T00:00:00.000Z' };
    expect(
      await env.accessor.unclaimTask('T001', { sessionId: null, force: true, expect: stale }),
    ).toBe(false);
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(holder);
    const read = { sessionId: holder, leaseExpiresAt: lease?.leaseExpiresAt ?? '' };
    expect(
      await env.accessor.unclaimTask('T001', { sessionId: null, force: true, expect: read }),
    ).toBe(true);
  });

  it('T15265: reconcileOnResume checks deadline expiry before claim adoption and unowned release mutations', async () => {
    const caller = 'ses_20261216110000_caller';
    await env.accessor.upsertSingleSession(session(caller, now));

    // Part A: deadline expires after continuableOrphan, immediately before adoptOrphanClaims.
    await crash(env, now - 10 * MINUTE);
    await closeOrphanedSessions(env.tempDir, { now, isHarnessLive: DEAD, keys: [] });
    const deadline = now + 500;
    let nowCalls = 0;
    let expiredNotified = false;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      nowCalls += 1;
      // Call 1: entry check, Call 2: post-closeOrphans check, Call 3+: expired before adoptOrphanClaims.
      return nowCalls <= 2 ? now : deadline + 100;
    });
    try {
      const recovery = await reconcileOnResume(env.tempDir, {
        now,
        deadline,
        keys: harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'new', 12345, '/w/T1'),
        callerSessionId: caller,
        onDeadlineExceeded: () => {
          expiredNotified = true;
        },
      });
      expect(expiredNotified).toBe(true);
      expect(recovery.continued).toBeNull();
      expect((await env.accessor.loadSingleTask('T001'))?.claim).toBeUndefined();
      expect((await listOrphanSessions(env.tempDir)).map((o) => o.sessionId)).toContain(CRASHED);
    } finally {
      nowSpy.mockRestore();
    }

    // Part B: deadline expires after listUnownedClaims, before releaseUnownedClaims.
    const endedHolder = 'ses_20261216060000_ended';
    await env.accessor.upsertSingleSession({
      ...session(endedHolder, now - 3 * 60 * MINUTE),
      status: 'ended',
      endedAt: new Date(now - 2 * 60 * MINUTE).toISOString(),
    });
    const db = await getDb(env.tempDir);
    db.run(
      sql.raw(
        `UPDATE tasks_tasks SET status = 'active', claimed_by_session = '${endedHolder}', claimed_by_agent = 'agent-ended', claimed_at = '${new Date(now - 3 * 60 * MINUTE).toISOString()}', lease_expires_at = '${new Date(now - 2 * 60 * MINUTE).toISOString()}' WHERE id = 'T002'`,
      ),
    );
    const unownedMod = await import('../../task-work/unowned-claims.js');
    const realList = unownedMod.listUnownedClaims;
    let fakeNow = now;
    expiredNotified = false;
    const nowSpyB = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const listSpy = vi
      .spyOn(unownedMod, 'listUnownedClaims')
      .mockImplementation(async (...args) => {
        const result = await realList(...args);
        fakeNow = deadline + 100;
        return result;
      });
    try {
      const recovery = await reconcileOnResume(env.tempDir, {
        now,
        deadline,
        keys: [],
        callerSessionId: caller,
        onDeadlineExceeded: () => {
          expiredNotified = true;
        },
      });
      expect(expiredNotified).toBe(true);
      expect(recovery.released).toEqual([]);
      expect((await env.accessor.loadSingleTask('T002'))?.claim?.sessionId).toBe(endedHolder);
    } finally {
      listSpy.mockRestore();
      nowSpyB.mockRestore();
    }
  });
});
