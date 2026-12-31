/**
 * One project store used from two places, such as a container and its host (T16749).
 *
 * A process recorded in one place does not exist in the other, so its absence there proves
 * nothing. Only the place that recorded it may end the session or free its tasks.
 *
 * @task T16749
 */

import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MbxRunner } from '../../orchestrate/agentmbx.js';
import { writeLeadRecord } from '../../orchestrate/lead-records.js';
import { drainWarnings } from '../../output.js';
import { sessionEnd, sessionStart } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  isSessionProvenGone,
  readSilentHolders,
} from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { hostBackgroundJobProbe } from '../background-jobs.js';
import { endStaleSessions } from '../index.js';
import {
  IMPLICIT_SESSION_NOTE,
  isSupersedableImplicit,
  judgeClaimHolder,
  reconcileOnResume,
} from '../orphan-recovery.js';
import { contestedAgentName } from '../session-end-release.js';
import { TERMINAL_KEY_SOURCES, type TerminalKey } from '../terminal-identity.js';

/** Where this process says it runs. */
const place = vi.hoisted(() => ({
  current: 'host' as string | null,
  /** When this container started; null outside one. */
  startedAt: null as number | null,
}));
vi.mock('../../store/writer-lease.js', async (original) => ({
  ...(await original<object>()),
  processPlace: () => place.current,
  containerStartMs: () => place.startedAt,
}));

/** The `agentmbx` of this place, and what runs while the end prepares its handoff. */
const fake = vi.hoisted(() => ({
  mbx: null as MbxRunner | null,
  meanwhile: null as (() => void) | null,
}));
vi.mock('../../orchestrate/agentmbx.js', async (original) => {
  const real = await original<typeof import('../../orchestrate/agentmbx.js')>();
  return {
    ...real,
    createAgentMbxClient: () => real.createAgentMbxClient(fake.mbx ?? undefined, null),
  };
});
vi.mock('../decisions.js', async (original) => {
  const real = await original<typeof import('../decisions.js')>();
  return {
    ...real,
    getDecisionLog: (...args: Parameters<typeof real.getDecisionLog>) => {
      fake.meanwhile?.();
      return real.getDecisionLog(...args);
    },
  };
});

const HOLDER = 'ses_20261216100000_holder';
const AGENT = 'shop-lead';
const HOUR = 60 * 60_000;

describe('a session recorded in another place (T16749)', () => {
  let env: TestDbEnv;
  const now = Date.now();
  const provider: TerminalKey = {
    key: 'env:CLAUDE_CODE_SESSION_ID=there',
    source: 'CLAUDE_CODE_SESSION_ID',
    kind: 'provider',
  };
  /** Runs on the other side only: no process of this machine has this pid. */
  const harness: TerminalKey = {
    key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${provider.key}`,
    source: 'process',
    kind: 'harness',
  };
  const status = async () => (await getSession(HOLDER, env.tempDir))?.status;
  const holder = async () => (await env.accessor.loadSingleTask('T001'))?.claim?.sessionId;
  const source = () =>
    getNativeTasksDb(env.tempDir)
      ?.prepare('SELECT key_source FROM session_terminal_bindings WHERE binding_key = ?')
      .get(harness.key)?.['key_source'];

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_SESSION_ID', '');
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
    vi.stubEnv('TERM_SESSION_ID', 'w0t0p0:t16749');
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Claimed', status: 'pending', priority: 'medium' },
    ]);
    const at = new Date(now - 20 * 24 * HOUR).toISOString();
    const session: Session = {
      id: HOLDER,
      name: AGENT,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: at,
      lastActivity: at,
      agentHandle: AGENT,
      agentIdentifier: AGENT,
    };
    await env.accessor.upsertSingleSession(session);
    place.current = 'container.1';
    await bindTerminalToSession(HOLDER, env.tempDir, [provider, harness]);
    place.current = 'host';
    place.startedAt = null;
    vi.spyOn(hostBackgroundJobProbe, 'bootAtMs').mockReturnValue(now - 90 * 24 * HOUR);
    drainWarnings();
  });

  afterEach(async () => {
    Object.assign(fake, { mbx: null, meanwhile: null });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  const claim = async () => {
    // A lease that lapsed long ago: only the proof of the holder's end is left to decide.
    await env.accessor.claimTask('T001', { sessionId: HOLDER, agentId: AGENT, mode: 'acquire' });
    const late = new Date(now - 2 * HOUR).toISOString();
    getNativeTasksDb(env.tempDir)?.exec(
      `UPDATE tasks_tasks SET lease_expires_at = '${late}', claimed_at = '${late}' WHERE id = 'T001'`,
    );
    getNativeTasksDb(env.tempDir)?.exec(
      `UPDATE tasks_sessions SET last_activity = '${late}' WHERE id = '${HOLDER}'`,
    );
  };
  /** The lease that `cleo claim --take-over` judges. */
  const judge = async () => {
    const lease = (await env.accessor.loadSingleTask('T001'))?.claim;
    if (!lease) throw new Error('T001 has no claim');
    return judgeClaimHolder(env.tempDir, lease);
  };
  const stale = () =>
    endStaleSessions(
      env.tempDir,
      { stale: '7d', staleAgeMs: 7 * 24 * HOUR },
      { callerSessionId: null, now },
    );
  /** A record of a release that did not name the place. */
  const forgetPlace = () =>
    getNativeTasksDb(env.tempDir)?.exec(
      "UPDATE session_terminal_bindings SET key_source = 'process' WHERE key_kind = 'harness'",
    );

  it.each([
    ['from the other place', () => {}],
    ['with a record that names no place', forgetPlace],
    [
      'when this place is unknown',
      () => {
        place.current = null;
      },
    ],
  ])('stays, with its tasks, %s', async (_, arrange) => {
    arrange();
    expect((await stale()).ended).toEqual([]);
    await claim();
    expect(await judge()).toMatchObject({ state: 'unknown' });
    const { closed, released, kept } = await reconcileOnResume(env.tempDir, {
      now,
      callerSessionId: null,
      keys: [],
    });
    expect({ closed, released }).toEqual({ closed: [], released: [] });
    expect(kept).toMatchObject([{ sessionId: HOLDER, reason: 'liveness-unknown' }]);
    await sessionStart(env.tempDir, { scope: 'global', name: AGENT, agentHandle: AGENT });
    expect(await status()).toBe('active');
    expect(await holder()).toBe(HOLDER);
  });

  const seen = (hoursAgo: number) =>
    getNativeTasksDb(env.tempDir)?.exec(
      `UPDATE tasks_sessions SET last_activity = '${new Date(now - hoursAgo * HOUR).toISOString()}' WHERE id = '${HOLDER}'`,
    );
  const start = () =>
    sessionStart(env.tempDir, { scope: 'global', name: AGENT, agentHandle: AGENT });
  const said = () =>
    (drainWarnings() ?? []).find(({ code }) => code === 'W_EARLIER_SESSIONS')?.message ?? '';

  it('starts after a restart of the computer beside a record that names no place', async () => {
    forgetPlace();
    seen(2);
    vi.mocked(hostBackgroundJobProbe.bootAtMs).mockReturnValue(now - HOUR);
    const started = await start();
    expect(started.error?.message).toBeUndefined();
    expect(said()).toContain(`cleo session resume ${HOLDER}`);
    expect(await status()).toBe('active');
  });

  it('starts in a rebuilt container beside the session of the old one, and ends nothing', async () => {
    place.current = 'container.2';
    place.startedAt = now - HOUR;
    await claim();
    const started = await start();
    expect(started.error?.message).toBeUndefined();
    expect(said()).toContain(HOLDER);
    expect(said()).not.toContain(`cleo session resume ${HOLDER}`);
    expect(await status()).toBe('active');
    expect(await holder()).toBe(HOLDER);
  });

  it('says when a name held elsewhere is free, and then closes its session by one command', async () => {
    // The caller works in another conversation than the holder.
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'here');
    seen(2);
    const refused = await start();
    expect(refused.error).toMatchObject({ code: 'E_SESSION_CONFLICT' });
    const free = new Date(now + 22 * HOUR).toISOString();
    expect(refused.error?.fix).toContain('another container or on another computer');
    expect(refused.error?.fix).toContain(free);
    vi.stubEnv('CLEO_AGENT_ID', AGENT);
    const early = await sessionEnd(env.tempDir, undefined, { sessionId: HOLDER });
    expect(early.error?.fix).toContain(free);
    expect(await status()).toBe('active');

    seen(25);
    const other = await sessionEnd(env.tempDir, undefined, { sessionId: HOLDER });
    expect(other.error?.message).toBeUndefined();
    expect(await status()).toBe('ended');
    expect((await start()).error?.message).toBeUndefined();
  });

  it('never closes it while it holds a lease that runs on, and says until when', async () => {
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'here');
    vi.stubEnv('CLEO_AGENT_ID', AGENT);
    await claim();
    const until = new Date(now + 30 * HOUR).toISOString();
    getNativeTasksDb(env.tempDir)?.exec(
      `UPDATE tasks_tasks SET lease_expires_at = '${until}' WHERE id = 'T001'`,
    );
    seen(25);
    const ended = await sessionEnd(env.tempDir, undefined, { sessionId: HOLDER });
    expect(ended.error?.fix).toContain(until);
    expect(await status()).toBe('active');
    expect(await holder()).toBe(HOLDER);
  });

  it('keeps the name of a session on another computer for a day, also in a fresh container', async () => {
    getNativeTasksDb(env.tempDir)?.exec(
      "UPDATE session_terminal_bindings SET key_source = 'process@computer' WHERE key_kind = 'harness'",
    );
    place.current = 'container.2';
    place.startedAt = now - HOUR;
    seen(2);
    expect((await start()).error).toMatchObject({ code: 'E_SESSION_CONFLICT' });
    seen(25);
    expect((await start()).error?.message).toBeUndefined();
    expect(await status()).toBe('active');
  });

  /** An AgentMBX that is installed here and was never set up. */
  const neverSetUp: MbxRunner = async () => ({
    missing: false,
    exitCode: 3,
    stdout: '',
    stderr: 'agentmbx: mailbox is not initialized; run agentmbx setup',
  });
  const recordLead = (sessionId: string) =>
    writeLeadRecord(env.tempDir, {
      epicId: 'T900',
      processes: [],
      mode: 'interactive',
      cleoSessionId: sessionId,
      providerSessionId: 'there',
      providerCli: 'claude',
      mailbox: 'epic-lead',
      mailboxProof: { generation: 'a'.repeat(64), seatEpoch: 0 },
      tempDir: null,
      startedAt: '2026-12-16T10:00:00.000Z',
    });

  it('closes it without AgentMBX, and names the mailbox it leaves', async () => {
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'here');
    vi.stubEnv('CLEO_AGENT_ID', AGENT);
    recordLead(HOLDER);
    seen(25);
    const calls: string[] = [];
    fake.mbx = async (args) => {
      calls.push(args.join(' '));
      return neverSetUp(args);
    };
    const ended = await sessionEnd(env.tempDir, 'closed for good', { sessionId: HOLDER });
    expect(ended.error?.message).toBeUndefined();
    expect(ended.data?.warnings?.join(' ')).toContain('epic-lead');
    expect(ended.data?.mailbox?.state).toBe('unchecked');
    expect(calls).toEqual([]);
    expect(await status()).toBe('ended');
  });

  it('still refuses for a lead recorded here whose mailbox nothing can check', async () => {
    place.current = 'container.1';
    recordLead(HOLDER);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'there');
    vi.stubEnv('CLEO_AGENT_ID', AGENT);
    fake.mbx = neverSetUp;
    const ended = await sessionEnd(env.tempDir, undefined, { sessionId: HOLDER });
    expect(ended.error?.details).toMatchObject({ failedStep: 'mail.release', ended: false });
    expect(await status()).toBe('active');
  });

  it.each<[what: string, happens: () => void]>([
    ['works again', () => seen(0)],
    [
      'takes a lease',
      () =>
        getNativeTasksDb(env.tempDir)?.exec(
          `UPDATE tasks_tasks SET lease_expires_at = '${new Date(now + HOUR).toISOString()}' WHERE id = 'T001'`,
        ),
    ],
  ])('never closes it when it %s while the end runs, and leaves no note for it', async (_, happens) => {
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'here');
    vi.stubEnv('CLEO_AGENT_ID', AGENT);
    await claim();
    seen(25);
    fake.meanwhile = happens;
    const ended = await sessionEnd(env.tempDir, 'not its note', { sessionId: HOLDER });
    expect(ended.error?.details).toMatchObject({ failedStep: 'commit', ended: false });
    expect(ended.error?.fix).toContain(HOLDER);
    expect(await status()).toBe('active');
    expect(await holder()).toBe(HOLDER);
    const saved = getNativeTasksDb(env.tempDir)
      ?.prepare("SELECT count(*) AS n FROM tasks_schema_meta WHERE key LIKE 'session_end:%'")
      .get();
    expect(saved).toEqual({ n: 0 });
  });

  it('lets a new session give back its own mailbox beside a silent one of its name', async () => {
    seen(25);
    const started = await start();
    expect(started.error?.message).toBeUndefined();
    const mine = await getSession(started.data?.id ?? '', env.tempDir);
    if (!mine) throw new Error('no new session');
    const silent = await readSilentHolders(mine.id, env.tempDir);
    expect(await contestedAgentName(env.tempDir, mine)).toContain(HOLDER);
    expect(await contestedAgentName(env.tempDir, mine, silent)).toBeNull();
    seen(0);
    expect(await contestedAgentName(env.tempDir, mine, silent)).toContain(HOLDER);
  });

  it('never closes it for an agent of another name', async () => {
    seen(25);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'here');
    vi.stubEnv('CLEO_AGENT_ID', 'somebody-else');
    const ended = await sessionEnd(env.tempDir, undefined, { sessionId: HOLDER });
    expect(ended.success).toBe(false);
    expect(await status()).toBe('active');
  });

  it('can be checked again once a process recorded here stands beside older records', async () => {
    forgetPlace();
    const again = { ...harness, key: harness.key.replace('900001', '900002') };
    await bindTerminalToSession(HOLDER, env.tempDir, [provider, again]);
    expect(await isSessionProvenGone(HOLDER, env.tempDir, undefined, { requirePlace: true })).toBe(
      true,
    );
    place.current = 'container.1';
    expect(await isSessionProvenGone(HOLDER, env.tempDir)).toBe(false);
  });

  it('is never replaced as an implicit session of the other place', async () => {
    const implicit = { id: HOLDER, notes: [IMPLICIT_SESSION_NOTE] };
    expect(await isSupersedableImplicit(env.tempDir, implicit, [])).toBe(false);
    place.current = 'container.1';
    expect(await isSupersedableImplicit(env.tempDir, implicit, [])).toBe(true);
  });

  it('ends in the place that recorded it once its process is gone', async () => {
    expect(await isSessionProvenGone(HOLDER, env.tempDir)).toBe(false);
    place.current = 'container.1';
    expect(await isSessionProvenGone(HOLDER, env.tempDir)).toBe(true);
    expect((await stale()).ended).toEqual([HOLDER]);
    await claim();
    expect(await judge()).toMatchObject({ state: 'gone', reason: 'process-gone' });
    await sessionStart(env.tempDir, { scope: 'global', name: AGENT, agentHandle: AGENT });
    expect(await status()).toBe('ended');
  });

  it('records the place again when its session is bound after an update', async () => {
    expect(source()).toBe('process@container.1');
    forgetPlace();
    place.current = 'container.1';
    await bindTerminalToSession(HOLDER, env.tempDir, [provider, harness]);
    expect(source()).toBe('process@container.1');
  });
});
