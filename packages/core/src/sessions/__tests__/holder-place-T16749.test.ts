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
import { drainWarnings } from '../../output.js';
import { sessionEnd, sessionStart } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  isSessionProvenGone,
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
