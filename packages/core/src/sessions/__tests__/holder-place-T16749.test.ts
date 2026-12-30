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
import { sessionStart } from '../../session/engine-ops.js';
import { createTestDb, seedTasks, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  isSessionProvenGone,
} from '../../store/session-store.js';
import { getNativeTasksDb } from '../../store/sqlite.js';
import { endStaleSessions } from '../index.js';
import {
  IMPLICIT_SESSION_NOTE,
  isSupersedableImplicit,
  judgeClaimHolder,
  reconcileOnResume,
} from '../orphan-recovery.js';
import { TERMINAL_KEY_SOURCES, type TerminalKey } from '../terminal-identity.js';

/** Where this process says it runs. */
const place = vi.hoisted(() => ({ current: 'host' as string | null }));
vi.mock('../../store/process-place.js', async (original) => ({
  ...(await original<object>().catch(() => ({}))),
  processPlace: () => place.current,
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
    place.current = 'container';
    await bindTerminalToSession(HOLDER, env.tempDir, [provider, harness]);
    place.current = 'host';
  });

  afterEach(async () => {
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

  it('is never replaced as an implicit session of the other place', async () => {
    const implicit = { id: HOLDER, notes: [IMPLICIT_SESSION_NOTE] };
    expect(await isSupersedableImplicit(env.tempDir, implicit, [])).toBe(false);
    place.current = 'container';
    expect(await isSupersedableImplicit(env.tempDir, implicit, [])).toBe(true);
  });

  it('ends in the place that recorded it once its process is gone', async () => {
    expect(await isSessionProvenGone(HOLDER, env.tempDir)).toBe(false);
    place.current = 'container';
    expect(await isSessionProvenGone(HOLDER, env.tempDir)).toBe(true);
    expect((await stale()).ended).toEqual([HOLDER]);
    await claim();
    expect(await judge()).toMatchObject({ state: 'gone', reason: 'process-gone' });
    await sessionStart(env.tempDir, { scope: 'global', name: AGENT, agentHandle: AGENT });
    expect(await status()).toBe('ended');
  });

  it('records the place again when its session is bound after an update', async () => {
    expect(source()).toBe('process@container');
    forgetPlace();
    place.current = 'container';
    await bindTerminalToSession(HOLDER, env.tempDir, [provider, harness]);
    expect(source()).toBe('process@container');
  });
});
