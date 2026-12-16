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
import { join } from 'node:path';
import type { ResumeBoard, Session } from '@cleocode/contracts';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionComputeHandoff, sessionEnd, sessionStart } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  ensureAgentSession,
  getSession,
  insertHandoffEntry,
  resolveTerminalBinding,
} from '../../store/session-store.js';
import { getDb } from '../../store/sqlite.js';
import { auditLog, tasks } from '../../store/tasks-schema.js';
import { linkTaskPr } from '../../tasks/pr-link.js';
import {
  isNonDurableJob,
  listGoneBackgroundJobs,
  registerBackgroundJob,
} from '../background-jobs.js';
import { endSession, startSession } from '../index.js';
import {
  adoptOrphanClaims,
  adoptSessionClaims,
  closeOrphanedSessions,
  deriveSessionContinuation,
  harnessSignature,
  IMPLICIT_SESSION_NOTE,
  isSupersedableImplicit,
  listOrphanSessions,
  reconcileOnResume,
  startImplicitSession,
} from '../orphan-recovery.js';
import { computeResumeBoard } from '../resume-board.js';
import { readProcessEntry, type TerminalKey } from '../terminal-identity.js';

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
async function crash(env: TestDbEnv, lastSeenMs: number): Promise<void> {
  await env.accessor.upsertSingleSession(session(CRASHED, lastSeenMs));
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
    await seedTasks(env.accessor, TASKS);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.cleanup();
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
      keys: harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'new', 900003, '/w/T1'),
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

  it('AC4: an explicit session is never replaced by a second explicit start', async () => {
    vi.stubEnv('TERM_SESSION_ID', 'w0t0p0:t14996-explicit');
    const first = await sessionStart(env.tempDir, { scope: 'global', name: 'first' });
    expect(first.success).toBe(true);
    const second = await sessionStart(env.tempDir, { scope: 'global', name: 'second' });
    expect(second.success).toBe(false);
    expect(second.error?.code).toBe('E_SESSION_CONFLICT');
  });

  it('AC5: the same harness and worktree continues the crash silently; another harness adopts explicitly', async () => {
    await crash(env, now);
    const elsewhere = await startImplicitSession(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: harnessKeys('codex', 'CODEX_THREAD_ID', 'x', 900004, '/w/T7'),
    });
    // Inside the grace window another harness neither closes nor continues it.
    expect(elsewhere?.closed).toEqual([]);
    expect(elsewhere?.continuedFrom).toBeNull();

    const same = await startImplicitSession(env.tempDir, {
      now,
      isHarnessLive: DEAD,
      keys: harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'new', 900005, '/w/T1'),
    });
    expect(same?.closed).toEqual([CRASHED]);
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
    });
    expect(
      harnessSignature([
        { key: 'env:CLAUDE_CODE_SESSION_ID=a|agent:worker-1', kind: 'agent' },
        { key: 'env:CLAUDE_CODE_SESSION_ID=a', kind: 'provider' },
      ]),
    ).toEqual({ worktree: null, harness: 'CLAUDE_CODE_SESSION_ID', agent: 'worker-1' });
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

  it('review 6: a crashed worktree binding no longer captures a new harness; same harness continues, another adopts', async () => {
    await crash(env, now);
    const sameHarness = harnessKeys('claude', 'CLAUDE_CODE_SESSION_ID', 'fresh', 900012, '/w/T1');
    // The worktree still names the crashed session, but it is proven gone.
    expect(await resolveTerminalBinding(env.tempDir, sameHarness)).toBeNull();
    const same = await startImplicitSession(env.tempDir, { now, keys: sameHarness });
    expect(same?.continuedFrom).toBe(CRASHED);
    expect(same?.notice).toBe(`resumed orphan ${CRASHED}, adopted claims T001, T002`);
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

    vi.stubEnv('CLEO_SESSION_ID', fresh?.sessionId ?? '');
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

  it('review 10: killing a real harness process yields the board of a clean end', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    const pid = child.pid ?? 0;
    await new Promise((r) => setTimeout(r, 200));
    const started = readProcessEntry(pid)?.startedAt ?? 'unknown';
    const provider = 'env:CLAUDE_CODE_SESSION_ID=real';
    const realKeys: TerminalKey[] = [
      { key: 'worktree:/w/T1', source: 'cwd', kind: 'worktree' },
      { key: provider, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
      { key: `harness:node:${pid}@${started}|${provider}`, source: 'process', kind: 'harness' },
    ];
    const seed = async (): Promise<void> => {
      await env.accessor.upsertSingleSession(session(CRASHED, now - 10 * MINUTE));
      await bindTerminalToSession(CRASHED, env.tempDir, realKeys);
      for (const taskId of ['T001', 'T002']) {
        await env.accessor.claimTask(taskId, {
          sessionId: CRASHED,
          agentId: null,
          mode: 'acquire',
        });
      }
    };
    const observer = {
      now,
      keys: harnessKeys('codex', 'CODEX_THREAD_ID', 'obs', 900014, '/w/T9'),
      callerSessionId: 'ses_20261216110000_observ',
    };
    await seed();
    try {
      // Alive: nothing is closed.
      const alive = await reconcileOnResume(env.tempDir, observer);
      expect(alive.closed).toEqual([]);
    } finally {
      child.kill('SIGKILL');
    }
    await new Promise((r) => child.once('exit', r));
    const crashed = await computeResumeBoard(env.tempDir, {
      prs: false,
      reconcile: true,
      reconcileOptions: observer,
    });
    expect(crashed.recovery?.closed.map((o) => o.sessionId)).toEqual([CRASHED]);
    const continuation = crashed.recovery?.closed[0]?.continuation ?? null;
    expect(continuation).not.toBeNull();
    await env.cleanup();

    env = await createTestDb();
    vi.stubEnv('CLEO_HOME', join(env.tempDir, '.cleo-home'));
    await seedTasks(env.accessor, TASKS);
    await seed();
    // A clean end that records what the crash derived.
    const derived = await deriveSessionContinuation(
      env.tempDir,
      { id: CRASHED, startedAt: new Date(now - 10 * MINUTE).toISOString() },
      TASKS.slice(0, 2),
    );
    expect(derived).toEqual(continuation);
    // `cleo session end`: end, then compute and persist the handoff.
    expect((await sessionEnd(env.tempDir, undefined, { sessionId: CRASHED })).success).toBe(true);
    expect(
      (
        await sessionComputeHandoff(env.tempDir, CRASHED, {
          ...(derived ? { continuation: derived, nextAction: derived.nextActions[0] } : {}),
        })
      ).success,
    ).toBe(true);
    const clean = await computeResumeBoard(env.tempDir, { prs: false });

    // The whole board, minus what only a recovery adds (asserted above) and wall-clock stamps.
    const comparable = (board: ResumeBoard): string =>
      JSON.stringify({ ...board, generatedAt: 0, recovery: undefined, orphans: undefined }).replace(
        /"(endedAt|closedAt)":"[^"]+"/g,
        '"$1":0',
      );
    expect(JSON.parse(comparable(crashed))).toEqual(JSON.parse(comparable(clean)));
    expect(crashed.orphans.map((o) => o.sessionId)).toEqual([CRASHED]);
  });
});
