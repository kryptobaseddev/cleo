/**
 * Claim and focus identity is (session, agent) (T14269, decision D11234).
 *
 * The real harness shape: Claude Code Agent-tool teammates inherit their
 * lead's `CLAUDE_CODE_SESSION_ID`, so the provider key names ONE shared
 * harness session. Each teammate names itself with `CLEO_AGENT_ID`; its
 * first mutation gets it its own CLEO session, so one teammate's `cleo start`
 * never releases another's claim, and teammates can review each other. An
 * unnamed mutation that cannot tell the agents apart is refused.
 *
 * @task T14269
 */

import { randomUUID } from 'node:crypto';
import { ExitCode } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProcessAncestor,
  ResolveTerminalKeysOptions,
  TerminalKey,
} from '../terminal-identity.js';

const sim = vi.hoisted(() => ({
  table: {} as Record<number, ProcessAncestor & { args?: string }>,
  ppid: 0,
}));

vi.mock('../terminal-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../terminal-identity.js')>();
  return {
    ...actual,
    // The simulated harness is judged against the simulated process table too.
    isBindingProcessLive: (key: string): boolean =>
      actual.isBindingProcessLive(
        key,
        (pid) => sim.table[pid] !== undefined,
        (pid) => sim.table[pid] ?? null,
      ),
    resolveTerminalKeys: (options?: ResolveTerminalKeysOptions): TerminalKey[] =>
      actual.resolveTerminalKeys({
        ...options,
        ppid: options?.ppid ?? sim.ppid,
        lookupProcess: options?.lookupProcess ?? ((pid) => sim.table[pid] ?? null),
        lookupArgs: options?.lookupArgs ?? ((pid) => sim.table[pid]?.args ?? null),
      }),
  };
});

// session start refreshes GLOBAL provider instruction files; never touch the
// developer's real files from a test.
vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi.fn().mockResolvedValue({
    status: 'skipped',
    stale: [],
    duplicates: [],
    updated: [],
  }),
}));

import { CleoError } from '../../errors.js';
import { sessionStart } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  createSession,
  endSession,
  ensureAgentSession,
  getSession,
  isSessionProvenGone,
  readProviderBinding,
  resolveBoundSession,
  unbindSessionTerminals,
} from '../../store/session-store.js';
import { claimAllows, sameClaimAgent } from '../../store/task-claim.js';
import { startTask } from '../../task-work/index.js';
import {
  buildReviewPacket,
  type ReviewDeps,
  recordReviewVerdict,
  reviewVerdictsFor,
} from '../../tasks/review-verdict.js';
import { resolveTerminalKeys } from '../terminal-identity.js';

const SIM_START = 'Tue Sep 30 12:00:00 2026';

/** Build one simulated process-table row for non-provider resolution tests. */
function simProc(
  pid: number,
  ppid: number,
  command: string,
  args?: string,
): ProcessAncestor & { args?: string } {
  return { pid, ppid, startedAt: SIM_START, command, ...(args ? { args } : {}) };
}

/** Identity variables cleared for every test, so the host shell never leaks in. */
const IDENTITY_ENV = [
  'CLEO_SESSION_ID',
  'CLEO_SESSION',
  'CLAUDE_SESSION_ID',
  'AIDER_SESSION_ID',
  'CLEO_AGENT_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'GEMINI_SESSION_ID',
  'KIMI_CODE_SESSION_ID',
  'OPENCODE_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'TMUX',
  'TMUX_PANE',
  'ZELLIJ_PANE_ID',
  'WEZTERM_PANE',
  'WT_SESSION',
  'TERM_SESSION_ID',
  'ITERM_SESSION_ID',
];

/** The harness session id every teammate inherits (Claude Code's real shape). */
const SHARED_HARNESS = 'c77fb93a-dd95-4198-a7bc-92a3fc8ef1ff';
const LEAD = 'ses_20261106000000_1ead00';

let env: TestDbEnv;

/** Act as the process `CLEO_AGENT_ID` names inside the shared harness ('' = the lead). */
function as(agentId: string): void {
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', SHARED_HARNESS);
  vi.stubEnv('CLEO_AGENT_ID', agentId);
}

beforeEach(async () => {
  for (const name of IDENTITY_ENV) vi.stubEnv(name, '');
  env = await createTestDb();
  await seedTasks(
    env.accessor,
    ['T001', 'T002', 'T003', 'T004'].map((id) => ({
      id,
      title: `Task ${id}`,
      status: 'pending' as const,
      priority: 'medium' as const,
    })),
  );
  // The lead started its session in the harness tab: the plain provider key is its.
  // Simulate the Claude parent too, so a nested host harness cannot reclassify it.
  sim.table = {
    1: simProc(1, 0, 'launchd'),
    100: simProc(100, 1, 'node', 'node /usr/local/bin/claude'),
    200: simProc(200, 100, 'bash', "/bin/bash -c 'cleo start T001'"),
  };
  sim.ppid = 200;
  const now = new Date().toISOString();
  await createSession(
    {
      id: LEAD,
      name: 'lead',
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: now,
    },
    env.tempDir,
  );
  as('');
  await bindTerminalToSession(LEAD, env.tempDir, resolveTerminalKeys());
});

afterEach(async () => {
  sim.ppid = 0;
  sim.table = {};
  await env.cleanup();
  vi.unstubAllEnvs();
});

const claimOf = async (id: string) => (await env.accessor.loadSingleTask(id))?.claim;

describe('per-agent claim identity in one shared harness session (T14269)', () => {
  it('real harness shape: B’s cleo start leaves A’s claim intact; each agent has its own session', async () => {
    as('lane-a');
    await startTask('T001', env.tempDir, env.accessor);
    as('lane-b');
    await startTask('T002', env.tempDir, env.accessor);
    // B refocuses: it releases its own T002, never A's T001.
    await startTask('T003', env.tempDir, env.accessor);

    const a = await claimOf('T001');
    const b = await claimOf('T003');
    expect(a?.agentId).toBe('lane-a');
    expect(b?.agentId).toBe('lane-b');
    expect(a?.sessionId).not.toBe(b?.sessionId);
    expect([a?.sessionId, b?.sessionId]).not.toContain(LEAD);
    expect(await claimOf('T002')).toBeUndefined();

    // Each agent session hangs off the shared harness session.
    const aSession = await getSession(a?.sessionId ?? '', env.tempDir);
    expect(aSession).toMatchObject({ parentSessionId: LEAD, agentIdentifier: 'lane-a' });

    // B cannot start A's live task.
    as('lane-b');
    const refused = await startTask('T001', env.tempDir, env.accessor).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CleoError);
    expect((refused as CleoError).code).toBe(ExitCode.TASK_CLAIMED);
    expect((await claimOf('T001'))?.agentId).toBe('lane-a');
  });

  it('the unqualified lead keeps its own binding and session (D11234)', async () => {
    as('lane-a');
    await startTask('T001', env.tempDir, env.accessor);
    as('');
    expect((await resolveBoundSession(env.tempDir))?.session.id).toBe(LEAD);
    await startTask('T004', env.tempDir, env.accessor);
    expect((await claimOf('T004'))?.sessionId).toBe(LEAD);
    expect((await claimOf('T001'))?.agentId).toBe('lane-a');
  });

  it('an unnamed mutation is refused with E_SESSION_AMBIGUOUS while two agents are live and the shared key has no session of its own', async () => {
    as('lane-a');
    await startTask('T001', env.tempDir, env.accessor);
    as('lane-b');
    await startTask('T002', env.tempDir, env.accessor);
    // The lead's binding goes away: the shared provider key now names nobody.
    await unbindSessionTerminals(LEAD, env.tempDir);
    as('');
    const refused = await startTask('T004', env.tempDir, env.accessor).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CleoError);
    expect((refused as CleoError).code).toBe(ExitCode.SESSION_AMBIGUOUS);
    expect((refused as CleoError).toLAFSError().code).toBe('E_SESSION_AMBIGUOUS');
    expect((refused as CleoError).fix).toContain('CLEO_AGENT_ID');
    expect((refused as CleoError).details).toMatchObject({ agents: ['lane-a', 'lane-b'] });
    expect(await claimOf('T004')).toBeUndefined();
    // Naming itself, the same caller proceeds.
    as('lane-c');
    await startTask('T004', env.tempDir, env.accessor);
    expect((await claimOf('T004'))?.agentId).toBe('lane-c');
  });

  it('an agent key never falls through to the shared session, and a read creates none', async () => {
    as('lane-c');
    expect(await resolveBoundSession(env.tempDir)).toBeNull();
    as('');
    expect((await resolveBoundSession(env.tempDir))?.session.id).toBe(LEAD);
  });

  describe('T15876: a start never takes a live agent key', () => {
    const start = (agentHandle?: string) => sessionStart(env.tempDir, { agentHandle });
    const boundId = async () => (await resolveBoundSession(env.tempDir))?.session.id;
    const started = async (agentHandle?: string): Promise<string> => {
      const res = await start(agentHandle);
      if (!res.success) throw new Error(res.error?.message);
      return res.data?.id ?? '';
    };
    /** Every row a start writes. */
    const rows = async () => {
      const { getDb, getNativeTasksDb } = await import('../../store/sqlite.js');
      await getDb(env.tempDir);
      const db = getNativeTasksDb(env.tempDir);
      return [
        'SELECT id, status, next_session_id FROM tasks_sessions ORDER BY id',
        'SELECT binding_key, session_id FROM session_terminal_bindings ORDER BY binding_key',
        "SELECT key, value FROM tasks_schema_meta WHERE key NOT LIKE 'twin_collapse:%' ORDER BY key",
        'SELECT id, claimed_by_session, claimed_at FROM tasks_tasks ORDER BY id',
      ].map((sql) => db?.prepare(sql).all());
    };

    it('refuses a worker that inherited the lead’s name, and the lead keeps its session and claims', async () => {
      as('lead');
      const lead = await started('lead');
      await startTask('T001', env.tempDir, env.accessor);
      const before = await rows();

      const refused = await start('worker');
      expect(refused).toMatchObject({
        success: false,
        error: {
          code: 'E_SESSION_CONFLICT',
          fix: expect.stringContaining(
            'export CLEO_AGENT_ID=worker && cleo session start --agent worker',
          ),
          details: { callerAgent: 'lead', requestedAgent: 'worker', activeSessionId: lead },
        },
      });
      expect(refused.error?.message).toMatch(/lead.*worker/);
      expect(await rows()).toEqual(before);

      expect(await boundId()).toBe(lead);
      await startTask('T002', env.tempDir, env.accessor);
      expect((await claimOf('T002'))?.sessionId).toBe(lead);

      // The printed command gives the worker a session its next bare call resolves.
      as('worker');
      const worker = await started('worker');
      expect(await boundId()).toBe(worker);
      as('lead');
      expect(await boundId()).toBe(lead);
    });

    it('lets an agent start again after its own session ended', async () => {
      as('lead');
      await endSession(await started('lead'), undefined, env.tempDir);
      const again = await started('lead');
      expect(await boundId()).toBe(again);
    });

    it('gives two concurrent first writes one session after the agent’s last one ended', async () => {
      as('lead');
      await endSession(await started('lead'), undefined, env.tempDir);
      const [one, two] = await Promise.all([
        ensureAgentSession(env.tempDir),
        ensureAgentSession(env.tempDir),
      ]);
      expect(one).toBe(two);
      expect(await boundId()).toBe(one);
    });

    it('gives two concurrent starts under one name one winner', async () => {
      as('shared');
      const results = await Promise.all([start('one'), start('two')]);
      const [won, ...others] = results.filter((r) => r.success);
      expect(others).toEqual([]);
      expect(results.find((r) => !r.success)?.error?.code).toBe('E_SESSION_CONFLICT');
      expect(await boundId()).toBe(won?.data?.id);
    });

    it('a subagent under the hook’s exported name starts its own session once', async () => {
      // The hook exports a unique name per subagent; the lead has none.
      as('a1b2c3');
      const worker = await started('worker');
      expect(await boundId()).toBe(worker);
      expect((await start('worker-2')).error?.code).toBe('E_SESSION_CONFLICT');
      expect(await boundId()).toBe(worker);
      as('');
      expect(await boundId()).toBe(LEAD);

      // One whose first write already made a session keeps it.
      as('d4e5f6');
      await startTask('T001', env.tempDir, env.accessor);
      const own = (await claimOf('T001'))?.sessionId;
      expect((await start('other')).error?.details).toMatchObject({ activeSessionId: own });
      expect(await boundId()).toBe(own);
    });

    describe.each([
      'live',
      'not started',
    ] as const)('a helper with the lead’s key starts while the lead (%s)', (lead) => {
      let own: string;
      beforeEach(async () => {
        as('lead');
        own = await started('lead');
        if (lead === 'not started') await endSession(own, undefined, env.tempDir);
      });

      /** One session holds the key and the tasks, whichever caller won, and it exists. */
      const expectOneHolder = async (
        helper: Awaited<ReturnType<typeof start>>,
        taskIds: readonly string[],
      ) => {
        const holder = await boundId();
        expect(holder).toBeTruthy();
        if (lead === 'live') expect(holder).toBe(own);
        expect(helper.success ? helper.data?.id : helper.error?.details?.['activeSessionId']).toBe(
          holder,
        );
        for (const id of taskIds) expect((await claimOf(id))?.sessionId).toBe(holder);
        const { getNativeTasksDb } = await import('../../store/sqlite.js');
        expect(
          getNativeTasksDb(env.tempDir)
            ?.prepare(
              'SELECT id FROM tasks_tasks WHERE claimed_by_session IS NOT NULL AND claimed_by_session NOT IN (SELECT id FROM tasks_sessions)',
            )
            .all(),
        ).toEqual([]);
      };

      it('starts a task', async () => {
        const [, helper] = await Promise.all([
          startTask('T003', env.tempDir, env.accessor),
          start('helper'),
        ]);
        await expectOneHolder(helper, ['T003']);
      });

      it('adopts a crashed session', async () => {
        const gone = 'ses_20260101000000_dead01';
        const seen = new Date(Date.now() - 600_000).toISOString();
        await env.accessor.upsertSingleSession({
          id: gone,
          name: 'crashed',
          status: 'active',
          scope: { type: 'global' },
          taskWork: { taskId: null, setAt: null },
          startedAt: seen,
          lastActivity: seen,
        });
        const provider = 'env:CLAUDE_CODE_SESSION_ID=gone';
        await bindTerminalToSession(gone, env.tempDir, [
          { key: provider, source: 'CLAUDE_CODE_SESSION_ID', kind: 'provider' },
          {
            key: `harness:claude:900031@${SIM_START}|${provider}`,
            source: 'process',
            kind: 'harness',
          },
        ]);
        for (const id of ['T001', 'T002'])
          await env.accessor.claimTask(id, { sessionId: gone, agentId: null, mode: 'acquire' });

        const { adoptSessionClaims } = await import('../orphan-recovery.js');
        const [adopted, helper] = await Promise.all([
          adoptSessionClaims(env.tempDir, gone),
          start('helper'),
        ]);
        expect(adopted.adopted).toEqual(['T001', 'T002']);
        await expectOneHolder(helper, ['T001', 'T002']);
      });
    });

    it('a session write made while another caller’s start is open survives its rollback', async () => {
      const id = 'ses_20260101000000_0dd001';
      const session = {
        id,
        name: 'bystander',
        status: 'active' as const,
        scope: { type: 'global' as const },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
      };
      const opened = Promise.withResolvers<void>();
      const refuse = Promise.withResolvers<void>();
      const open = env.accessor.transaction(async () => {
        opened.resolve();
        await refuse.promise;
        throw new Error('refused');
      });
      await opened.promise;
      const writes = [
        createSession(session, env.tempDir),
        bindTerminalToSession(LEAD, env.tempDir, [
          { key: 'env:CODEX_THREAD_ID=other', source: 'CODEX_THREAD_ID', kind: 'provider' },
        ]),
        endSession(LEAD, 'done', env.tempDir),
      ];
      await new Promise((resolve) => setTimeout(resolve, 50));
      refuse.resolve();
      await expect(open).rejects.toThrow('refused');
      await Promise.all(writes);
      expect((await getSession(id, env.tempDir))?.status).toBe('active');
      expect((await getSession(LEAD, env.tempDir))?.status).toBe('ended');
      expect(await readProviderBinding('env:CODEX_THREAD_ID=other', env.tempDir)).toBe(LEAD);
    });

    it('a claim whose session has no row can be taken over once its lease lapses', async () => {
      as('lead');
      const own = await started('lead');
      const ghost = { sessionId: 'ses_20260101000000_90057a', agentId: null };
      await env.accessor.claimTask('T004', { ...ghost, mode: 'acquire' });
      const take = (now?: string) =>
        env.accessor.claimTask('T004', { sessionId: own, agentId: 'lead', mode: 'take-over', now });
      await expect(take()).rejects.toMatchObject({ code: ExitCode.TASK_CLAIMED });
      const later = new Date(Date.now() + 31 * 60_000).toISOString();
      expect((await take(later))?.sessionId).toBe(own);
    });

    it('a reused pid proves its session gone; the same process does not', async () => {
      const pid = Object.keys(sim.table).map(Number)[0] ?? 4242;
      sim.table[pid] ??= simProc(pid, 1, 'claude');
      const start = sim.table[pid]?.startedAt;
      for (const [id, startedAt, gone] of [
        ['ses_20260101000000_aaaaaa', start, false],
        ['ses_20260101000000_bbbbbb', 'Thu Jan 1 00:00:00 1970', true],
      ] as const) {
        await createSession(
          {
            id,
            name: id,
            status: 'active',
            scope: { type: 'global' },
            taskWork: { taskId: null, setAt: null },
            startedAt: new Date().toISOString(),
          },
          env.tempDir,
        );
        await bindTerminalToSession(id, env.tempDir, [
          { key: `harness:claude:${pid}@${startedAt}`, source: 'process', kind: 'harness' },
        ]);
        expect(await isSessionProvenGone(id, env.tempDir), id).toBe(gone);
      }
    });

    it('an old row’s agent field is no alias, even when the caller’s key names the row', async () => {
      const id = 'ses_20260101000000_01dd01';
      await createSession(
        {
          id,
          name: 'old',
          status: 'active',
          scope: { type: 'global' },
          taskWork: { taskId: null, setAt: null },
          startedAt: new Date().toISOString(),
          agent: 'claude-code',
          agentHandle: 'fixture-other',
        },
        env.tempDir,
      );
      as('claude-code');
      await bindTerminalToSession(id, env.tempDir, resolveTerminalKeys());
      expect(await resolveBoundSession(env.tempDir)).toBeNull();
      vi.stubEnv('CLEO_SESSION_ID', id);
      expect(await resolveBoundSession(env.tempDir)).toBeNull();
    });
  });

  describe('non-provider parent resolution without ppid:1 (T15242)', () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly parentEnv: Record<string, string>;
      readonly table: () => Record<number, ProcessAncestor & { args?: string }>;
      readonly ppid: number;
      readonly expectedParentKeyPrefix: string;
    }> = [
      {
        name: 'claude harness (no provider env, bare)',
        parentEnv: {},
        table: () => ({
          1: simProc(1, 0, 'launchd'),
          100: simProc(100, 1, 'node', 'node /usr/local/bin/claude'),
          200: simProc(200, 100, 'bash', "/bin/bash -c 'cleo review verdict'"),
        }),
        ppid: 200,
        expectedParentKeyPrefix: 'harness:claude:100@',
      },
      {
        name: 'kimi harness inside terminal tab',
        parentEnv: { TERM_SESSION_ID: 'tab-1' },
        table: () => ({
          1: simProc(1, 0, 'launchd'),
          50: simProc(50, 1, 'Terminal'),
          100: simProc(100, 50, 'python3.12', 'python3.12 /usr/local/bin/kimi --yolo'),
          200: simProc(200, 100, 'bash', "/bin/bash -c 'cleo review verdict'"),
        }),
        ppid: 200,
        expectedParentKeyPrefix: 'harness:kimi:100@',
      },
      {
        name: 'tmux pane + interactive shell (multiplexer shadowed by child harness key)',
        parentEnv: {
          TMUX: '/tmp/tmux-501/default,50,0',
          TMUX_PANE: '%1',
          TERM_SESSION_ID: 'tab-1',
        },
        table: () => ({
          1: simProc(1, 0, 'launchd'),
          50: simProc(50, 1, 'tmux'),
          100: simProc(100, 50, 'zsh', '-zsh'),
          200: simProc(200, 100, 'bash', "/bin/bash -c 'cleo review verdict'"),
        }),
        ppid: 200,
        expectedParentKeyPrefix: 'env:TMUX_PANE=',
      },
      {
        name: 'bare interactive shell (proc:)',
        parentEnv: {},
        table: () => ({
          1: simProc(1, 0, 'launchd'),
          100: simProc(100, 1, 'zsh', '-zsh'),
          200: simProc(200, 100, 'bash', "/bin/bash -c 'cleo review verdict'"),
        }),
        ppid: 200,
        expectedParentKeyPrefix: 'proc:100@',
      },
    ];

    it.each(
      cases.flatMap((c) => [false, true].map((inherited) => ({ ...c, inherited }))),
    )('$name (inherited CLEO_SESSION_ID=$inherited): binds child to live parent and resolves it', async ({
      parentEnv,
      table,
      ppid,
      expectedParentKeyPrefix,
      inherited,
    }) => {
      // Clear the shared provider binding from beforeEach so no provider env is active.
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
      await unbindSessionTerminals(LEAD, env.tempDir);

      sim.table = table();
      sim.ppid = ppid;

      const parentKeys = resolveTerminalKeys({ env: parentEnv });
      const bound = await bindTerminalToSession(LEAD, env.tempDir, parentKeys);
      expect(bound.some((k) => k.key.startsWith(expectedParentKeyPrefix))).toBe(true);

      const childEnv: Record<string, string> = {
        ...parentEnv,
        CLEO_AGENT_ID: 'reviewer-one',
        ...(inherited ? { CLEO_SESSION_ID: LEAD } : {}),
      };
      const childKeys = resolveTerminalKeys({ env: childEnv });
      const id = await ensureAgentSession(env.tempDir, childKeys, childEnv);
      expect(id).toBeTruthy();
      expect(id).not.toBe(LEAD);
      expect(await getSession(id ?? '', env.tempDir)).toMatchObject({
        parentSessionId: LEAD,
        agentHandle: 'reviewer-one',
      });
      // Idempotent across repeated calls.
      expect(await ensureAgentSession(env.tempDir, childKeys, childEnv)).toBe(id);
      // Child resolves to its own session (not stuck on the inherited parent), while the parent keeps LEAD.
      expect((await resolveBoundSession(env.tempDir, childEnv))?.session.id).toBe(id);
      expect((await resolveBoundSession(env.tempDir, parentEnv))?.session.id).toBe(LEAD);
    });

    it('tmux sibling pane sharing TERM_SESSION_ID never inherits another pane’s session', async () => {
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
      await unbindSessionTerminals(LEAD, env.tempDir);
      sim.table = {
        1: simProc(1, 0, 'launchd'),
        50: simProc(50, 1, 'tmux'),
        100: simProc(100, 50, 'zsh', '-zsh'),
        200: simProc(200, 100, 'bash', "/bin/bash -c 'cleo start T001'"),
      };
      sim.ppid = 200;

      const pane1 = {
        TMUX: '/tmp/tmux-501/default,50,0',
        TMUX_PANE: '%1',
        TERM_SESSION_ID: 'tab-1',
      };
      const pane2Child = {
        TMUX: '/tmp/tmux-501/default,50,0',
        TMUX_PANE: '%2',
        TERM_SESSION_ID: 'tab-1',
        CLEO_AGENT_ID: 'reviewer-sibling',
      };
      await bindTerminalToSession(LEAD, env.tempDir, resolveTerminalKeys({ env: pane1 }));
      expect(
        await ensureAgentSession(env.tempDir, resolveTerminalKeys({ env: pane2Child }), pane2Child),
      ).toBeNull();
      expect(await resolveBoundSession(env.tempDir, pane2Child)).toBeNull();
    });

    it('unbound non-provider caller with CLEO_AGENT_ID never auto-mints a session (nor after parent ends)', async () => {
      vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
      await unbindSessionTerminals(LEAD, env.tempDir);
      sim.table = {
        1: simProc(1, 0, 'launchd'),
        100: simProc(100, 1, 'zsh', '-zsh'),
        200: simProc(200, 100, 'bash', "/bin/bash -c 'cleo start T001'"),
      };
      sim.ppid = 200;

      const parentEnv = {};
      const childEnv = { CLEO_AGENT_ID: 'reviewer-unbound' };
      // No parent bound at all: must return null and stay unbound.
      expect(
        await ensureAgentSession(env.tempDir, resolveTerminalKeys({ env: childEnv }), childEnv),
      ).toBeNull();
      expect(await resolveBoundSession(env.tempDir, childEnv)).toBeNull();

      // Parent bound, then ended: must also return null and stay unbound.
      await bindTerminalToSession(LEAD, env.tempDir, resolveTerminalKeys({ env: parentEnv }));
      await endSession(LEAD, 'done', env.tempDir);
      expect(
        await ensureAgentSession(env.tempDir, resolveTerminalKeys({ env: childEnv }), childEnv),
      ).toBeNull();
      expect(await resolveBoundSession(env.tempDir, childEnv)).toBeNull();
    });
  });

  it.each([
    false,
    true,
  ])('records an independent verdict and parent provenance with an inherited session %s', async (inherited) => {
    await env.accessor.transaction(async (tx) => {
      await tx.insertAcRows([
        {
          id: randomUUID(),
          taskId: 'T001',
          ordinal: 1,
          text: 'list accepts a limit option',
          kind: 'text' as const,
          sourceKey: 'direct:1',
          targetTaskId: null,
          projection: 'legacy',
        },
      ]);
    });
    if (inherited) {
      // The inherited id itself names the author. Its claim must stay with the parent.
      await env.accessor.claimTask('T001', { sessionId: LEAD, agentId: 'lane-a', mode: 'acquire' });
      vi.stubEnv('CLEO_SESSION_ID', LEAD);
    } else {
      as('lane-a');
      await startTask('T001', env.tempDir, env.accessor);
    }
    as('reviewer-lane-b');

    const head = 'a'.repeat(40);
    const deps: ReviewDeps = {
      prHead: async () => head,
      prCommitMessages: async () => [],
      prDiff: async () => ({
        diff: [
          'diff --git a/src/list.ts b/src/list.ts',
          '--- a/src/list.ts',
          '+++ b/src/list.ts',
          '@@ -1 +1 @@',
          '-export const list = (xs: string[]) => xs;',
          '+export const list = (xs: string[], n?: number) => (n === undefined ? xs : xs.slice(0, n));',
          '',
        ].join('\n'),
        mergeBaseSha: 'e'.repeat(40),
      }),
    };
    const packet = await buildReviewPacket(env.tempDir, 7, 'T001', deps);
    const verdict = await recordReviewVerdict(
      env.tempDir,
      {
        prNumber: 7,
        taskId: 'T001',
        ac: 'AC1',
        verdict: 'met',
        reason: 'list takes an optional limit and slices to it.',
        packetSha256: packet.packetSha256,
      },
      { deps },
    );
    expect(verdict.reviewer.agentId).toBe('reviewer-lane-b');
    expect(verdict.reviewer.sessionId).not.toBe(LEAD);
    expect(await getSession(verdict.reviewer.sessionId, env.tempDir)).toMatchObject({
      parentSessionId: LEAD,
      agentHandle: 'reviewer-lane-b',
    });
    expect((await resolveBoundSession(env.tempDir))?.session.id).toBe(verdict.reviewer.sessionId);
    expect(verdict.authors.agentIds).toEqual(['lane-a']);
    expect(await reviewVerdictsFor(env.tempDir, 'T001', 7)).toEqual([verdict]);
    if (inherited) expect((await claimOf('T001'))?.sessionId).toBe(LEAD);
  });
});

describe('claim compare on (session, agent) (T14269)', () => {
  const now = '2026-11-06T00:00:00.000Z';
  const lease = {
    sessionId: 'ses_shared',
    agentId: 'lane-a',
    claimedAt: now,
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
  };

  it('within one session, a different named agent is not the holder', () => {
    expect(claimAllows(lease, 'acquire', 'ses_shared', now, [], 'lane-b')).toBe(false);
    expect(claimAllows(lease, 'acquire', 'ses_shared', now, [], 'lane-a')).toBe(true);
    // An unnamed side matches as before.
    expect(claimAllows(lease, 'acquire', 'ses_shared', now)).toBe(true);
    expect(sameClaimAgent(null, 'lane-b')).toBe(true);
    expect(claimAllows(lease, 'renew', 'ses_shared', now, [], 'lane-b')).toBe(false);
    expect(claimAllows(lease, 'renew', 'ses_shared', now, [], 'lane-a')).toBe(true);
  });
});
