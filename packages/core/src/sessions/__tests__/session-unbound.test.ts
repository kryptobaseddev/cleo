/**
 * Unbound callers never act on the newest active session (T12500 · epic T12497).
 *
 * Proves:
 *  1. Two terminals each start a session; a THIRD, unbound terminal running
 *     `session end` gets `E_SESSION_UNBOUND` with binding instructions, and
 *     both sessions stay active. Decisions and assumptions refuse the same way.
 *  2. An explicit `--session <id>`, `session resume <id>`, or `CLEO_SESSION_ID`
 *     binds the caller, and the mutation then proceeds on THAT session.
 *  3. With no active session at all there is nothing ambiguous: the existing
 *     `E_SESSION_NOT_FOUND` behaviour is kept.
 *  4. Read-only status never presents another agent’s session to an unbound caller.
 *  5. Safestop and switch from an unbound terminal end / suspend nothing.
 *  6. Spawn allocates the child's own session, never the orchestrator's, and
 *     refuses (E_SESSION_UNBOUND) rather than inheriting it when allocation fails.
 *
 * @task T12500
 * @epic T12497
 */

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExitCode } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import {
  sessionEnd,
  sessionRecordDecision,
  sessionResume,
  sessionStart,
  sessionStatus,
  sessionSwitch,
} from '../../session/engine-ops.js';
import { requireSpawnSession } from '../../spawn/agent-identity.js';
import { optOutOfForeignKeys } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  hasActiveSession,
  requireBoundSession,
  resolveBoundSession,
  resolveBoundSessionId,
  resolveSessionForRead,
  SESSION_LIVE_TTL_MS,
} from '../../store/session-store.js';
import { safestop } from '../../system/safestop.js';
import { endSession, startSession } from '../index.js';
import { SESSION_ENV_KEY_PRECEDENCE } from '../session-id.js';
import { setCallerDirectory, TERMINAL_KEY_SOURCES } from '../terminal-identity.js';

// T13228: fixture spawns allocate sessions for task ids that are never seeded; they run with foreign keys OFF.
optOutOfForeignKeys();

/** Every env var the resolvers read — cleared so the host terminal cannot leak in. */
const IDENTITY_ENV_VARS: readonly string[] = [
  'CLEO_AGENT_ID',
  ...SESSION_ENV_KEY_PRECEDENCE,
  ...TERMINAL_KEY_SOURCES.flatMap((s) =>
    s.qualifierEnvVar ? [s.envVar, s.qualifierEnvVar] : [s.envVar],
  ),
];

function clearIdentityEnv(): void {
  for (const name of IDENTITY_ENV_VARS) vi.stubEnv(name, undefined);
}

/** Run `fn` as if inside a terminal whose only identity is `vars`. */
async function inTerminal<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  clearIdentityEnv();
  for (const [name, value] of Object.entries(vars)) vi.stubEnv(name, value);
  try {
    return await fn();
  } finally {
    clearIdentityEnv();
  }
}

const TERMINAL_A = { CLAUDE_CODE_SESSION_ID: 'claude-aaaa' };
const TERMINAL_B = { TMUX: '/tmp/tmux-501/default,99,0', TMUX_PANE: '%7' };
/** A terminal that never ran `session start` — the P0 hazard. */
const TERMINAL_C = { TERM_SESSION_ID: 'w0t9p0:UNBOUND' };

describe('unbound callers (T12500)', () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    clearIdentityEnv();
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-session-unbound-'));
    const cleoDir = join(tempDir, '.cleo');
    await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false } },
        lifecycle: { mode: 'off' },
        verification: { enabled: false },
      }),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    try {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* ignore */
    }
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
      () => {},
    );
  });

  /** Start a session from a simulated terminal; the handle lets both coexist. */
  async function startIn(vars: Record<string, string>, handle: string): Promise<string> {
    return inTerminal(vars, async () => {
      const res = await sessionStart(tempDir, {
        scope: 'global',
        name: handle,
        agentHandle: handle,
      });
      expect(res.success).toBe(true);
      return res.data!.id;
    });
  }

  async function statusOf(id: string): Promise<string | undefined> {
    return (await getSession(id, tempDir))?.status;
  }

  it('session end from a third, unbound terminal is refused and ends nobody', async () => {
    const sessionA = await startIn(TERMINAL_A, 'agent-a');
    const sessionB = await startIn(TERMINAL_B, 'agent-b');

    const res = await inTerminal(TERMINAL_C, () => sessionEnd(tempDir));

    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('E_SESSION_UNBOUND');
    expect(res.error?.fix).toContain('cleo session start');
    expect(res.error?.fix).toContain('CLEO_SESSION_ID');
    // Neither agent's session was touched — before T12500, B (newest) ended.
    expect(await statusOf(sessionA)).toBe('active');
    expect(await statusOf(sessionB)).toBe('active');
  });

  it('T16178: the fix names the way back first, and never a session whose program runs', async () => {
    const { readProcessEntry } = await import('../terminal-identity.js');
    const runIn = (id: string, conversation: string, pid: number, startedAt = 'gone') =>
      bindTerminalToSession(id, tempDir, [
        {
          key: `harness:claude:${pid}@${startedAt}|env:CLAUDE_CODE_SESSION_ID=${conversation}`,
          source: 'process',
          kind: 'harness',
        },
      ]);
    const fixes = () =>
      inTerminal(TERMINAL_C, async () => {
        const write = await requireBoundSession('test', tempDir).catch((e: CleoError) => e);
        const status = await sessionStatus(tempDir);
        return [(write as CleoError).fix, (status.data as { fix?: string }).fix];
      });
    const own = 'To work in a session of your own';

    const live = await inTerminal(TERMINAL_A, () =>
      startSession(tempDir, { scope: 'global', name: 'live' }),
    );
    await runIn(live.id, 'claude-aaaa', process.pid, readProcessEntry(process.pid)?.startedAt);
    for (const fix of await fixes()) {
      expect(fix?.startsWith(own)).toBe(true);
      expect(fix).not.toContain(live.id);
    }
    const gone = await inTerminal({ CLAUDE_CODE_SESSION_ID: 'claude-gone' }, () =>
      startSession(tempDir, { scope: 'global', name: 'gone' }),
    );
    await runIn(gone.id, 'claude-gone', 999_999_999);
    for (const fix of await fixes()) {
      // One plain command, before any advice to start another session.
      expect(/'([^']+)'/.exec(fix ?? '')?.[1]).toBe(`cleo session resume ${gone.id}`);
      expect(fix).toContain('cleo session start');
      expect(fix).not.toContain(live.id);
    }
    await startIn({ TERM_SESSION_ID: 'w0t1p0:QUIET' }, 'quiet');
    // The write already names the one session proven gone; the status names the list of both.
    expect((await fixes()).map((fix) => /'([^']+)'/.exec(fix ?? '')?.[1])).toEqual([
      `cleo session resume ${gone.id}`,
      'cleo session list --status active',
    ]);
  });

  const first = (fix?: string) => /'([^']+)'/.exec(fix ?? '')?.[1];

  it('T16178: a session without any record is unknown, named after the own start and only without a living lead', async () => {
    const { readProcessEntry } = await import('../terminal-identity.js');
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    const accessor = await getTaskAccessor(tempDir);
    const at = new Date().toISOString();
    for (const id of ['ses_20260101000000_aaaaaa', 'ses_20260101000100_bbbbbb'])
      await accessor.upsertSingleSession({
        id,
        name: id,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: at,
        lastActivity: at,
      });
    const lead = 'ses_20260101000100_bbbbbb';
    const fix = () =>
      inTerminal(
        TERMINAL_C,
        async () => ((await sessionStatus(tempDir)).data as { fix?: string }).fix,
      );
    expect(first(await fix())).toContain('cleo session start');
    expect(await fix()).toContain('cleo session list --status active');

    const none = { tasks: [], prs: [], workers: [], jobs: [], mail: [], openPrHeads: [] };
    const omitted = { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
    await accessor.setMetaValue('lead_checkpoint', {
      ...{ version: 1, phase: 'active', at, externalAt: null },
      ...{ sessionId: lead, agent: 'lead', officeEpoch: null, taskId: null, intent: null },
      ...{ ...none, omitted, warnings: [] },
    });
    expect(await fix()).toContain('cleo session list --status active');
    await bindTerminalToSession(lead, tempDir, [
      {
        key: `harness:claude:${process.pid}@${readProcessEntry(process.pid)?.startedAt}|env:CLAUDE_CODE_SESSION_ID=claude-lead`,
        source: 'process',
        kind: 'harness',
      },
    ]);
    expect(first(await fix())).toContain('cleo session start');
    expect(await fix()).not.toContain('cleo session list');
  });

  it.each([
    ['of another agent', 'someone-else'],
    ['without an agent name', undefined],
  ])('T16178: an inherited id of an ended session leaves the plain resume first, for a caller %s', async (_, agent) => {
    const gone = await inTerminal({ CLAUDE_CODE_SESSION_ID: 'claude-gone' }, () =>
      startSession(tempDir, { scope: 'global', name: 'gone' }),
    );
    await bindTerminalToSession(gone.id, tempDir, [
      {
        key: 'harness:claude:999999999@gone|env:CLAUDE_CODE_SESSION_ID=claude-gone',
        source: 'process',
        kind: 'harness',
      },
    ]);
    const old = await startIn(TERMINAL_B, 'agent-b');
    await inTerminal(TERMINAL_B, () => sessionEnd(tempDir));
    expect(await statusOf(old)).toBe('ended');
    const caller = {
      CLAUDE_CODE_SESSION_ID: 'claude-new',
      ...(agent && { CLEO_AGENT_ID: agent }),
    };
    const inherited = { ...caller, CLEO_SESSION_ID: old };
    const write = await inTerminal(inherited, () =>
      requireBoundSession('test', tempDir).catch((e: CleoError) => e),
    );
    const fix = (write as CleoError).fix;
    expect(first(fix)).toBe(`cleo session resume ${gone.id}`);
    expect(fix).toContain("put 'unset CLEO_SESSION_ID' before every later cleo command");
    if (agent) {
      const end = await inTerminal(inherited, () => sessionEnd(tempDir));
      expect(end.error?.code).toBe('E_SESSION_UNBOUND');
      expect(first(end.error?.fix)).toBe(`cleo session resume ${gone.id}`);
    }
    // The advice works as printed: the resume with the id still set, the next write without it.
    expect((await inTerminal(inherited, () => sessionResume(tempDir, gone.id))).success).toBe(true);
    expect((await inTerminal(caller, () => requireBoundSession('test', tempDir)))?.id).toBe(
      gone.id,
    );
  });

  /** A session whose recorded process is gone; `conversation` null records the process alone. */
  async function crashed(handle: string, conversation: string | null): Promise<string> {
    const id = await startIn({ CLAUDE_CODE_SESSION_ID: conversation ?? 'claude-gone' }, handle);
    const { getNativeTasksDb } = await import('../../store/sqlite.js');
    if (!conversation)
      getNativeTasksDb(tempDir)?.exec(
        `DELETE FROM session_terminal_bindings WHERE session_id = '${id}'`,
      );
    await bindTerminalToSession(id, tempDir, [
      {
        key: `harness:claude:999999999@gone${conversation ? `|env:CLAUDE_CODE_SESSION_ID=${conversation}` : ''}`,
        source: 'process',
        kind: 'harness',
      },
    ]);
    return id;
  }
  const statusFix = async () => ((await sessionStatus(tempDir)).data as { fix?: string }).fix;
  const LIST = 'cleo session list --status active';

  it('T16178: does not print a resume that would be lost because ps does not show the caller', async () => {
    const gone = await crashed('lead', null);
    const caller = { CLAUDE_CODE_SESSION_ID: 'claude-new' };
    const resumed = await inTerminal(caller, () => sessionResume(tempDir, gone));
    expect(resumed.error?.message).toContain('ps does not show your own process');
    expect(first(await inTerminal(caller, statusFix))).toBe(LIST);
  });

  it('T16178: does not print the resume of a crashed session whose name a living one holds', async () => {
    const { readProcessEntry } = await import('../terminal-identity.js');
    const gone = await crashed('lead', 'claude-gone');
    expect(first(await inTerminal(TERMINAL_C, statusFix))).toBe(`cleo session resume ${gone}`);
    const { getTaskAccessor } = await import('../../store/data-accessor.js');
    const at = new Date().toISOString();
    const live = 'ses_20260101000000_aaaaaa';
    await (await getTaskAccessor(tempDir)).upsertSingleSession({
      id: live,
      name: live,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: at,
      lastActivity: at,
      agentHandle: 'lead',
      agentIdentifier: 'lead',
    });
    await bindTerminalToSession(live, tempDir, [
      {
        key: `harness:claude:${process.pid}@${readProcessEntry(process.pid)?.startedAt}|env:CLAUDE_CODE_SESSION_ID=claude-live`,
        source: 'process',
        kind: 'harness',
      },
    ]);
    const refused = await inTerminal(TERMINAL_C, () => sessionResume(tempDir, gone));
    expect(refused.success).toBe(false);
    expect(first(await inTerminal(TERMINAL_C, statusFix))).toBe(LIST);
    const write = await inTerminal(TERMINAL_C, () =>
      requireBoundSession('test', tempDir).catch((e: CleoError) => e),
    );
    expect(first((write as CleoError).fix)).toBe(LIST);
  });

  it('T16178: an inherited id of an active session nobody can check names the list first', async () => {
    const lead = await startIn(TERMINAL_A, 'lead');
    const write = await inTerminal(
      { CLAUDE_CODE_SESSION_ID: 'claude-new', CLEO_AGENT_ID: 'lead', CLEO_SESSION_ID: lead },
      () => requireBoundSession('test', tempDir).catch((e: CleoError) => e),
    );
    expect((write as CleoError).message).toContain('cannot check whether it still runs');
    const fix = (write as CleoError).fix ?? '';
    expect(first(fix)).toBe(LIST);
    // Every command ends where its sentence goes on, so a reader copies no prose with it.
    expect(fix).not.toMatch(/run '[^']+'(?![.,])/);
  });

  it('decisions from an unbound terminal are refused, not filed under the newest session', async () => {
    await startIn(TERMINAL_A, 'agent-a');
    await startIn(TERMINAL_B, 'agent-b');
    const res = await inTerminal(TERMINAL_C, () =>
      sessionRecordDecision(tempDir, { taskId: 'T1', decision: 'd', rationale: 'r' }),
    );
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('E_SESSION_UNBOUND');
  });

  it('requireBoundSession throws a typed SESSION_UNBOUND CleoError', async () => {
    await startIn(TERMINAL_A, 'agent-a');
    const err = await inTerminal(TERMINAL_C, () =>
      requireBoundSession('test', tempDir).then(
        () => null,
        (e: unknown) => e,
      ),
    );
    expect(err).toBeInstanceOf(CleoError);
    expect((err as CleoError).code).toBe(ExitCode.SESSION_UNBOUND);
    expect((err as CleoError).fix).toContain('cleo session start');
  });

  it('each bound terminal still ends its OWN session', async () => {
    const sessionA = await startIn(TERMINAL_A, 'agent-a');
    const sessionB = await startIn(TERMINAL_B, 'agent-b');
    const res = await inTerminal(TERMINAL_A, () => sessionEnd(tempDir));
    expect(res.success).toBe(true);
    expect(res.data?.sessionId).toBe(sessionA);
    expect(await statusOf(sessionA)).toBe('ended');
    expect(await statusOf(sessionB)).toBe('active');
  });

  it('an explicit session id or CLEO_SESSION_ID lets an unbound terminal act', async () => {
    const sessionA = await startIn(TERMINAL_A, 'agent-a');
    const sessionB = await startIn(TERMINAL_B, 'agent-b');

    const byEnv = await inTerminal({ ...TERMINAL_C, CLEO_SESSION_ID: sessionA }, () =>
      sessionEnd(tempDir),
    );
    expect(byEnv.success).toBe(true);
    expect(byEnv.data?.sessionId).toBe(sessionA);

    const explicit = await inTerminal(TERMINAL_C, () =>
      sessionEnd(tempDir, undefined, { sessionId: sessionB }),
    );
    expect(explicit.success).toBe(true);
    expect(explicit.data?.sessionId).toBe(sessionB);
  });

  it('session resume of an active session binds the resuming terminal', async () => {
    await startIn(TERMINAL_A, 'agent-a');
    const sessionB = await startIn(TERMINAL_B, 'agent-b');
    const resumed = await inTerminal(TERMINAL_C, () => sessionResume(tempDir, sessionB));
    expect(resumed.success).toBe(true);
    const bound = await inTerminal(TERMINAL_C, () => resolveBoundSession(tempDir));
    expect(bound?.session.id).toBe(sessionB);
    expect(bound?.via).toBe('terminal');
  });

  it('T15876: a caller with no conversation id cannot take over a live conversation by resuming it', async () => {
    const tab = { TERM_SESSION_ID: 'w0t1p0:CLAUDE-TAB' };
    const conversation = await startIn({ ...TERMINAL_A, ...tab }, 'agent-x');
    const own = await startIn(TERMINAL_C, 'agent-a');

    for (const caller of [TERMINAL_C, {}]) {
      const refused = await inTerminal(caller, () => sessionResume(tempDir, conversation));
      expect(refused).toMatchObject({
        success: false,
        error: { code: 'E_SESSION_UNBOUND', fix: expect.stringContaining('CLEO_SESSION_ID') },
      });
    }
    // The refused caller still writes as itself.
    expect((await inTerminal(TERMINAL_C, () => requireBoundSession('write', tempDir)))?.id).toBe(
      own,
    );
    // An explicit id still selects the session, as does the tab it runs in.
    const explicit = { ...TERMINAL_C, CLEO_SESSION_ID: conversation };
    expect((await inTerminal(explicit, () => requireBoundSession('write', tempDir)))?.id).toBe(
      conversation,
    );
    for (const caller of [explicit, tab]) {
      const resumed = await inTerminal(caller, () => sessionResume(tempDir, conversation));
      expect(resumed.success).toBe(true);
    }
  });

  it('keeps E_SESSION_NOT_FOUND when no session is active at all', async () => {
    const res = await inTerminal(TERMINAL_C, () => sessionEnd(tempDir));
    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('E_SESSION_NOT_FOUND');
  });

  it('T15876: a resumed conversation A never sees or writes as the newest live conversation B', async () => {
    const b = { CLAUDE_CODE_SESSION_ID: 'claude-bbbb' };
    const sessionB = await startIn(b, 'agent-b');
    await inTerminal(TERMINAL_A, async () => {
      const status = await sessionStatus(tempDir);
      expect(status.data).toMatchObject({
        unbound: true,
        hasActiveSession: false,
        session: null,
        fix: expect.stringContaining('cleo session start'),
      });
      expect(JSON.stringify(status)).not.toContain(sessionB);
      expect(await resolveSessionForRead(tempDir)).toEqual({ unbound: true, session: null });
      await expect(requireBoundSession('write', tempDir)).rejects.toMatchObject({
        code: ExitCode.SESSION_UNBOUND,
        fix: expect.stringContaining('CLEO_SESSION_ID'),
      });
    });
    const sessionA = await startIn(TERMINAL_A, 'agent-a');
    await startIn(TERMINAL_B, 'pane');
    expect((await inTerminal(TERMINAL_A, () => sessionStatus(tempDir))).data).toMatchObject({
      session: { id: sessionA },
      bindingSource: 'conversation',
    });
    expect(await inTerminal(TERMINAL_A, () => resolveBoundSessionId(tempDir))).toBe(sessionA);
    expect((await inTerminal(TERMINAL_B, () => sessionStatus(tempDir))).data?.bindingSource).toBe(
      'pane',
    );
    expect(await statusOf(sessionB)).toBe('active');
  });

  it('T15876: rejects a crossed agent or conversation even with an explicit session id', async () => {
    const id = await startIn(TERMINAL_A, 'agent-a');
    const own = { ...TERMINAL_A, CLEO_SESSION_ID: id, CLEO_AGENT_ID: 'agent-a' };
    expect((await inTerminal(own, () => sessionStatus(tempDir))).data?.bindingSource).toBe('env');
    for (const vars of [
      { ...TERMINAL_A, CLEO_AGENT_ID: 'agent-b' },
      { CLAUDE_CODE_SESSION_ID: 'claude-bbbb', CLEO_AGENT_ID: 'agent-b' },
      { ...own, CLEO_AGENT_ID: 'agent-b' },
      { ...own, CLAUDE_CODE_SESSION_ID: 'claude-bbbb' },
    ]) {
      await inTerminal(vars, async () => {
        expect(await resolveBoundSessionId(tempDir)).toBeNull();
        await expect(requireBoundSession('write', tempDir)).rejects.toMatchObject({
          code: ExitCode.SESSION_UNBOUND,
          fix: expect.stringContaining('cleo session start'),
        });
        expect((await sessionStatus(tempDir, id)).data?.callerSessionId).toBeNull();
      });
    }
  });

  it('T15876: a caller that names its session differently still owns it, and only it does', async () => {
    const caller = { ...TERMINAL_A, CLEO_AGENT_ID: 'agent-a' };
    const id = await startIn(caller, 'reviewer');
    // Rebinding by a resume keeps the proof of who started it.
    expect((await inTerminal(caller, () => sessionResume(tempDir, id))).success).toBe(true);
    for (const vars of [caller, { ...caller, CLEO_SESSION_ID: id }]) {
      expect((await inTerminal(vars, () => requireBoundSession('write', tempDir)))?.id).toBe(id);
    }
    for (const other of [
      { ...caller, CLEO_AGENT_ID: 'agent-b' },
      { ...caller, CLAUDE_CODE_SESSION_ID: 'claude-bbbb' },
    ]) {
      for (const vars of [other, { ...other, CLEO_SESSION_ID: id }]) {
        await expect(
          inTerminal(vars, () => requireBoundSession('write', tempDir)),
        ).rejects.toMatchObject({ code: ExitCode.SESSION_UNBOUND });
      }
    }
    expect((await inTerminal(caller, () => sessionEnd(tempDir))).data?.sessionId).toBe(id);
  });

  it('T15876: a binding row alone does not give an agent a session with another name', async () => {
    const id = await startIn(TERMINAL_A, 'agent-a');
    const crossed = { ...TERMINAL_A, CLEO_AGENT_ID: 'agent-b' };
    await inTerminal(crossed, async () => {
      await bindTerminalToSession(id, tempDir);
      expect(await resolveBoundSessionId(tempDir)).toBeNull();
    });
  });

  it.each([
    'CLI calls below one node host',
    'SDK calls in one process',
  ])('T15876: %s never inherit a session another agent started there', async (host) => {
    let child: ReturnType<typeof spawn> | undefined;
    try {
      if (host.startsWith('CLI')) {
        // A real host process, so the ancestor walk reads a live node command line.
        child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        vi.spyOn(process, 'ppid', 'get').mockReturnValue(child.pid ?? 1);
        setCallerDirectory(tempDir);
      }
      const id = await startIn({}, 'agent-a');
      await inTerminal({}, async () => {
        expect(await resolveBoundSessionId(tempDir)).toBeNull();
        await expect(requireBoundSession('write', tempDir)).rejects.toMatchObject({
          code: ExitCode.SESSION_UNBOUND,
          fix: expect.stringContaining('CLEO_SESSION_ID'),
        });
      });
      // The agent that started it names it explicitly.
      expect(
        (await inTerminal({ CLEO_SESSION_ID: id }, () => requireBoundSession('write', tempDir)))
          ?.id,
      ).toBe(id);
    } finally {
      setCallerDirectory(null);
      child?.kill('SIGKILL');
    }
  });

  it('T15876: the owning conversation retains status and write access after an idle hour', async () => {
    const id = await startIn(TERMINAL_A, 'agent-a');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      const other = { CLAUDE_CODE_SESSION_ID: 'claude-bbbb' };
      expect(await inTerminal(other, () => resolveBoundSessionId(tempDir))).toBeNull();
      await expect(
        inTerminal(other, () => requireBoundSession('write', tempDir)),
      ).rejects.toMatchObject({
        code: ExitCode.SESSION_UNBOUND,
      });
      expect((await inTerminal(TERMINAL_A, () => sessionStatus(tempDir))).data).toMatchObject({
        session: { id },
        bindingSource: 'conversation',
      });
      expect((await inTerminal(TERMINAL_A, () => requireBoundSession('write', tempDir)))?.id).toBe(
        id,
      );
      expect(
        await inTerminal({ ...TERMINAL_A, CLEO_SESSION_ID: id }, () =>
          resolveBoundSessionId(tempDir),
        ),
      ).toBe(id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('T15876: an ended session can have only one successor', async () => {
    const id = await startIn(TERMINAL_A, 'agent-a');
    await inTerminal(TERMINAL_A, () => sessionEnd(tempDir));
    const first = await startIn(TERMINAL_A, 'agent-a');
    const second = await startIn(TERMINAL_B, 'agent-b');
    expect((await getSession(first, tempDir))?.previousSessionId).toBe(id);
    expect((await getSession(second, tempDir))?.previousSessionId).toBeFalsy();
    expect((await getSession(id, tempDir))?.nextSessionId).toBe(first);
  });

  it('safestop and switch from an unbound terminal end or suspend nobody', async () => {
    const sessionA = await startIn(TERMINAL_A, 'agent-a');
    const sessionB = await startIn(TERMINAL_B, 'agent-b');

    const stopped = await inTerminal(TERMINAL_C, () => safestop(tempDir, { reason: 'test' }));
    expect(stopped.sessionEnded).toBe(false);

    const switched = await inTerminal(TERMINAL_C, () => sessionSwitch(tempDir, sessionA));
    expect(switched.success).toBe(true);
    expect(await statusOf(sessionA)).toBe('active');
    expect(await statusOf(sessionB)).toBe('active');
  });
});

describe('binding specificity, SDK end, harness env ids, stale sessions (T12500 review)', () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    clearIdentityEnv();
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-session-bind-'));
    const cleoDir = join(tempDir, '.cleo');
    await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false } },
        lifecycle: { mode: 'off' },
        verification: { enabled: false },
      }),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    try {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* ignore */
    }
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
      () => {},
    );
  });

  const TAB = { TERM_SESSION_ID: 'w0t0p0:SHARED-TAB' };
  const TMUX = { TMUX: '/tmp/tmux-501/default,42,0' };
  const PANE_1 = { ...TAB, ...TMUX, TMUX_PANE: '%1' };
  const PANE_2 = { ...TAB, ...TMUX, TMUX_PANE: '%2' };
  const CLAUDE_1 = { ...TAB, CLAUDE_CODE_SESSION_ID: 'claude-one' };
  const CLAUDE_2 = { ...TAB, CLAUDE_CODE_SESSION_ID: 'claude-two' };

  async function start(vars: Record<string, string>, name: string): Promise<string> {
    return inTerminal(vars, async () => {
      const res = await sessionStart(tempDir, { scope: 'global', name, agentHandle: name });
      expect(res.success).toBe(true);
      return res.data!.id;
    });
  }

  it('a sibling tmux pane sharing the tab id cannot end the other pane’s session', async () => {
    const pane1 = await start(PANE_1, 'pane-1');

    const res = await inTerminal(PANE_2, () => sessionEnd(tempDir));

    expect(res.success).toBe(false);
    expect(res.error?.code).toBe('E_SESSION_UNBOUND');
    expect((await getSession(pane1, tempDir))?.status).toBe('active');
    // Pane %1 itself still resolves and ends its own session.
    const own = await inTerminal(PANE_1, () => sessionEnd(tempDir));
    expect(own.data?.sessionId).toBe(pane1);
  });

  it('two Claude Code instances in one tab each own only their session', async () => {
    const one = await start(CLAUDE_1, 'claude-1');
    const two = await start(CLAUDE_2, 'claude-2');
    expect((await inTerminal(CLAUDE_1, () => resolveBoundSession(tempDir)))?.session.id).toBe(one);
    expect((await inTerminal(CLAUDE_2, () => resolveBoundSession(tempDir)))?.session.id).toBe(two);
    // A third instance in the same tab is unbound — the shared tab key is not bound at all.
    const three = await inTerminal({ ...TAB, CLAUDE_CODE_SESSION_ID: 'claude-three' }, () =>
      resolveBoundSession(tempDir),
    );
    expect(three).toBeNull();
  });

  it('a tab-started session is adopted by Claude Code in that tab (attribution, explicit end)', async () => {
    const tabSession = await start(TAB, 'human-tab');

    // Attribution (what update/complete/observe stamp) resolves the tab session.
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(tabSession);

    // Adoption bound the provider key: a NEW tab session does not move Claude.
    const newer = await start(TAB, 'human-tab-2');
    expect(newer).not.toBe(tabSession);
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(tabSession);

    // An adopter may not end the human's session implicitly (round-3 review)…
    const refused = await inTerminal(CLAUDE_1, () => sessionEnd(tempDir));
    expect(refused.success).toBe(false);
    expect(refused.error?.code).toBe('E_SESSION_UNBOUND');
    expect(refused.error?.details?.adopted).toBe(true);
    expect((await getSession(tabSession, tempDir))?.status).toBe('active');
    // …but can when it names the session.
    const ended = await inTerminal(CLAUDE_1, () =>
      sessionEnd(tempDir, undefined, { sessionId: tabSession }),
    );
    expect(ended.success).toBe(true);
    expect(ended.data?.sessionId).toBe(tabSession);
  });

  it('an agent starting its own session never takes over the human tab (live flow, human side)', async () => {
    const human = await start(TAB, 'human');
    // Claude A works in the human's session first…
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(human);
    // …then starts its own.
    const agentA = await start(CLAUDE_1, 'agent-a');
    expect(agentA).not.toBe(human);
    // A session Claude only adopted is not its own, so it is no parent (T15649).
    expect((await getSession(agentA, tempDir))?.parentSessionId ?? null).toBeNull();
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(agentA);

    // The human's shell still resolves the human's session, not A's.
    expect(await inTerminal(TAB, () => resolveBoundSessionId(tempDir))).toBe(human);
    // A new Claude in the tab still reaches the human session.
    expect(await inTerminal(CLAUDE_2, () => resolveBoundSessionId(tempDir))).toBe(human);

    // The human's `session end` ends the human's session and leaves A running.
    const ended = await inTerminal(TAB, () => sessionEnd(tempDir));
    expect(ended.data?.sessionId).toBe(human);
    expect((await getSession(agentA, tempDir))?.status).toBe('active');
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(agentA);
  });

  it('one adopter cannot end the shared human session under another adopter', async () => {
    const human = await start(TAB, 'human');
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(human);
    expect(await inTerminal(CLAUDE_2, () => resolveBoundSessionId(tempDir))).toBe(human);

    const byB = await inTerminal(CLAUDE_2, () => sessionEnd(tempDir));
    expect(byB.success).toBe(false);
    expect(byB.error?.code).toBe('E_SESSION_UNBOUND');
    // SDK path refuses the same way.
    const sdkErr = await inTerminal(CLAUDE_2, () =>
      endSession(tempDir, {}).then(
        () => null,
        (e: unknown) => e,
      ),
    );
    expect((sdkErr as CleoError).code).toBe(ExitCode.SESSION_UNBOUND);

    // A is undisturbed: still bound to the live human session.
    expect((await getSession(human, tempDir))?.status).toBe('active');
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(human);
  });

  it('a restarted Claude (new provider id) still reaches the tab session via the tab', async () => {
    const tabSession = await start(TAB, 'human-tab');
    // First Claude adopts it…
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(tabSession);
    // …then exits; the restarted instance has a new CLAUDE_CODE_SESSION_ID.
    expect(await inTerminal(CLAUDE_2, () => resolveBoundSessionId(tempDir))).toBe(tabSession);
  });

  it('a Claude-started session is ended by that Claude and is visible from the plain tab', async () => {
    const mine = await start(CLAUDE_1, 'claude-own');
    expect(await inTerminal(TAB, () => resolveBoundSessionId(tempDir))).toBe(mine);
    const ended = await inTerminal(CLAUDE_1, () => sessionEnd(tempDir));
    expect(ended.data?.sessionId).toBe(mine);
  });

  it('a Claude that starts its own session is not captured by the tab session', async () => {
    const tabSession = await start(TAB, 'human-tab');
    const mine = await start(CLAUDE_1, 'claude-own');
    expect(mine).not.toBe(tabSession);
    expect(await inTerminal(CLAUDE_1, () => resolveBoundSessionId(tempDir))).toBe(mine);
    // A second Claude in the tab never gets the first Claude's session; it
    // reaches the human's tab session, which Claude 1 did not take over.
    expect(await inTerminal(CLAUDE_2, () => resolveBoundSessionId(tempDir))).toBe(tabSession);
  });

  it('SDK endSession from an unbound terminal throws SESSION_UNBOUND and ends nobody', async () => {
    const one = await inTerminal(CLAUDE_1, () =>
      startSession(tempDir, { name: 'sdk-one', scope: 'global' }),
    );
    const err = await inTerminal(CLAUDE_2, () =>
      endSession(tempDir, {}).then(
        () => null,
        (e: unknown) => e,
      ),
    );
    expect((err as CleoError).code).toBe(ExitCode.SESSION_UNBOUND);
    expect((await getSession(one.id, tempDir))?.status).toBe('active');
    // The starting terminal ends its own session through the SDK.
    const ended = await inTerminal(CLAUDE_1, () => endSession(tempDir, {}));
    expect(ended.id).toBe(one.id);
  });

  it('a harness env id with no CLEO row still binds the terminal on start', async () => {
    const harness = { ...CLAUDE_1, CLAUDE_SESSION_ID: 'not-a-cleo-session' };
    const id = await start(harness, 'harness');
    const res = await inTerminal(harness, () => sessionEnd(tempDir));
    expect(res.success).toBe(true);
    expect(res.data?.sessionId).toBe(id);
  });

  it('a stale never-ended session does not make unbound calls ambiguous', async () => {
    const id = await start(CLAUDE_1, 'stale');
    expect(await hasActiveSession(tempDir)).toBe(true);
    const later = Date.now() + SESSION_LIVE_TTL_MS + 60_000;
    expect(await hasActiveSession(tempDir, later)).toBe(false);
    expect((await getSession(id, tempDir))?.status).toBe('active');
  });
});

describe('spawn session allocation (T12500)', () => {
  let tempDir: string;

  beforeEach(async () => {
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    vi.stubEnv('CLEO_ROOT', undefined);
    vi.stubEnv('CLEO_DIR', undefined);
    clearIdentityEnv();
    tempDir = await mkdtemp(join(tmpdir(), 'cleo-spawn-session-'));
    const cleoDir = join(tempDir, '.cleo');
    await mkdir(join(cleoDir, 'backups', 'operational'), { recursive: true });
    await writeFile(
      join(cleoDir, 'config.json'),
      JSON.stringify({
        enforcement: { session: { requiredForMutate: false } },
        lifecycle: { mode: 'off' },
      }),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    try {
      const { closeAllDatabases } = await import('../../store/sqlite.js');
      await closeAllDatabases();
    } catch {
      /* ignore */
    }
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(
      () => {},
    );
  });

  it('allocates the child its own explicit session, not the orchestrator’s', async () => {
    const orchestrator = await inTerminal(TERMINAL_A, async () => {
      const res = await sessionStart(tempDir, { scope: 'global', name: 'orchestrator' });
      expect(res.success).toBe(true);
      return res.data!.id;
    });

    const spawned = await inTerminal({ ...TERMINAL_A, CLEO_SESSION_ID: orchestrator }, () =>
      requireSpawnSession(tempDir, 'T4242'),
    );

    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    expect(spawned.identity.sessionId).not.toBe(orchestrator);
    const child = await getSession(spawned.identity.sessionId, tempDir);
    expect(child?.status).toBe('active');
    expect(child?.agentHandle).toBe('agent-t4242');
  });

  it('refuses with the REAL allocation error instead of inheriting when allocation fails', async () => {
    const orchestrator = await inTerminal(TERMINAL_A, async () => {
      const res = await sessionStart(tempDir, { scope: 'global', name: 'orchestrator' });
      return res.data!.id;
    });

    const spawned = await inTerminal(TERMINAL_A, () =>
      requireSpawnSession(tempDir, 'T4243', async () => {
        throw new Error('store locked');
      }),
    );

    expect(spawned.ok).toBe(false);
    if (spawned.ok) return;
    // A store failure is reported as itself, never relabelled E_SESSION_UNBOUND.
    expect(spawned.code).toBe('E_INTERNAL');
    expect(spawned.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(spawned.cause).toBe('store locked');
    expect(JSON.stringify(spawned)).not.toContain(orchestrator);
  });

  it('keeps a CleoError allocation failure’s own catalog code', async () => {
    const spawned = await requireSpawnSession(tempDir, 'T4244', async () => {
      throw new CleoError(ExitCode.LOCK_TIMEOUT, 'lock held');
    });
    expect(spawned.ok).toBe(false);
    if (spawned.ok) return;
    expect(spawned.code).not.toBe('E_SESSION_UNBOUND');
    expect(spawned.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
  });
});
