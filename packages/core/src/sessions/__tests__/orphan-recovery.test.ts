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

import { join } from 'node:path';
import type { ResumeBoard, Session } from '@cleocode/contracts';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStart } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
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
  closeOrphanedSessions,
  harnessSignature,
  IMPLICIT_SESSION_NOTE,
  listOrphanSessions,
  reconcileOnResume,
  startImplicitSession,
} from '../orphan-recovery.js';
import { computeResumeBoard } from '../resume-board.js';
import type { TerminalKey } from '../terminal-identity.js';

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

    const closed = await closeOrphanedSessions(env.tempDir, {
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
});
