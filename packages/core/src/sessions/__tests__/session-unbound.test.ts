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
  updateSession,
} from '../../store/session-store.js';
import { safestop } from '../../system/safestop.js';
import { computeBriefing } from '../briefing.js';
import { getLastHandoff } from '../handoff.js';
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

  it('T16277: safestop stores its handoff text as the note of the ended session', async () => {
    const id = await startIn(TERMINAL_A, 'agent-a');

    const open = await inTerminal(TERMINAL_A, () =>
      safestop(tempDir, { handoff: 'kept open', noSessionEnd: true }),
    );
    expect(open.sessionEnded).toBe(false);
    expect((await getSession(id, tempDir))?.notes).toEqual([expect.stringContaining('kept open')]);

    const stopped = await inTerminal(TERMINAL_A, () =>
      safestop(tempDir, { reason: 'test', handoff: 'SAFESTOP NOTE' }),
    );
    expect(stopped.sessionEnded).toBe(true);
    const last = await getLastHandoff(tempDir);
    expect(last?.sessionId).toBe(id);
    expect(last?.handoff.note).toBe('SAFESTOP NOTE');
  });

  it('T16277: safestop --handoff - prints the handoff document and stores no note', async () => {
    const id = await startIn(TERMINAL_A, 'agent-a');
    const stopped = await inTerminal(TERMINAL_A, () => safestop(tempDir, { handoff: '-' }));
    expect(stopped.sessionEnded).toBe(true);
    expect(stopped.handoff).toContain(id);
    expect((await getLastHandoff(tempDir))?.handoff.note).toBeNull();
  });

  it('T16411: a briefing shows the newest notes of the own open session, and of no other', async () => {
    const noted = (handoff: string) =>
      inTerminal(TERMINAL_A, () => safestop(tempDir, { handoff, noSessionEnd: true }));
    const briefed = async (terminal: Record<string, string>) =>
      (await inTerminal(terminal, () => computeBriefing(tempDir))).sessionNotes;
    const id = await startIn(TERMINAL_A, 'agent-a');
    await startIn(TERMINAL_B, 'agent-b');
    expect(await briefed(TERMINAL_A)).toBeUndefined();

    await noted('one');
    // CLEO's own entries are no notes.
    const [first] = (await getSession(id, tempDir))?.notes ?? [];
    const own = ['Resumed at 2026-12-29T00:00:00.000Z', '[implicit-start]', first ?? ''];
    await updateSession(id, { notes: own }, tempDir);
    expect(await briefed(TERMINAL_A)).toEqual({
      authority: 'historical',
      writtenBy: 'agent',
      notes: [expect.stringMatching(/\] one$/)],
    });

    // Quotes, line breaks and wide characters take more bytes than they have letters.
    for (const text of ['"\n'.repeat(500), '\u0001'.repeat(500), '💾é'.repeat(500)])
      await noted(text);
    const notes = await briefed(TERMINAL_A);
    expect(notes).toMatchObject({ read: `cleo session show ${id} --full` });
    expect(notes?.notes).toHaveLength(3);
    for (const note of notes?.notes ?? []) {
      expect(note).toMatch(/^\[\d{4}-.*…$/s);
      expect(Buffer.byteLength(JSON.stringify(note))).toBeLessThanOrEqual(200);
    }

    for (const other of [TERMINAL_B, TERMINAL_C]) expect(await briefed(other)).toBeUndefined();
  });

  it('safestop and switch from an unbound terminal end or suspend nobody', async () => {
    const sessionA = await startIn(TERMINAL_A, 'agent-a');
    const sessionB = await startIn(TERMINAL_B, 'agent-b');

    const stopped = await inTerminal(TERMINAL_C, () => safestop(tempDir, { reason: 'test' }));
    expect(stopped.sessionEnded).toBe(false);
    expect(stopped.warnings?.join()).toContain('cleo session start');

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
