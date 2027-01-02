/**
 * A lead that opens its conversation again is no worker of an old session (T16745).
 *
 * @task T16745
 */

import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveGoalStartAuthority } from '../../goal/start-authority.js';
import { drainWarnings } from '../../output.js';
import { sessionEnd, sessionStart } from '../../session/engine-ops.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  setSessionSpawnedBy,
} from '../../store/session-store.js';
import { getNativeDb } from '../../store/sqlite.js';
import { hostBackgroundJobProbe } from '../background-jobs.js';
import * as resumeLead from '../resume-lead.js';
import * as terminal from '../terminal-identity.js';

vi.mock('../../injection.js', () => ({
  refreshStaleGlobalInstructions: vi
    .fn()
    .mockResolvedValue({ status: 'skipped', stale: [], duplicates: [], updated: [] }),
}));

const HOUR = 3_600_000;
const LEAD = 'shop-lead';
const OLD = 'ses_20261229000000_0ld001';
const OWN = 'ses_20261229000000_0wn001';
const PROVIDER: terminal.TerminalKey = {
  key: 'env:CLAUDE_CODE_SESSION_ID=conversation',
  source: 'CLAUDE_CODE_SESSION_ID',
  kind: 'provider',
};

describe('a conversation that is opened again (T16745)', () => {
  let env: TestDbEnv;
  /** The program that runs the conversation now started an hour ago. */
  const opened = Date.now() - HOUR;

  const save = (id: string, seen: number, more: Partial<Session> = {}) =>
    env.accessor.upsertSingleSession({
      id,
      name: id,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date(seen).toISOString(),
      lastActivity: new Date(seen).toISOString(),
      ...more,
    });
  const named = (name: string) => ({ agentHandle: name, agentIdentifier: name });
  const bindOld = () => bindTerminalToSession(OLD, env.tempDir, [PROVIDER]);
  const start = (name: string) =>
    sessionStart(env.tempDir, { scope: 'global', name, agentHandle: name });
  /** May this session start a goal, with the role a harness hands to all its commands? */
  const mayStartGoal = async (id: string) => {
    vi.stubEnv('CLEO_SESSION_ID', id);
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    const decision = await resolveGoalStartAuthority(env.tempDir);
    vi.stubEnv('CLEO_SESSION_ID', undefined);
    return decision.allowed;
  };
  /** The caller runs in this program, which started when the conversation was opened. */
  const runIn = (program: string | null) => {
    const [, day, month, year, time] =
      /, (\d+) (\w+) (\d+) (\S+)/.exec(new Date(opened).toUTCString()) ?? [];
    const own: terminal.TerminalKey = {
      key: `harness:${program}:${process.pid}@Mon ${month} ${Number(day)} ${time} ${year}|${PROVIDER.key}`,
      source: 'process',
      kind: 'harness',
    };
    vi.spyOn(terminal, 'resolveTerminalKeys').mockReturnValue(
      program ? [PROVIDER, own] : [PROVIDER],
    );
  };
  const leadIs = (name: string) =>
    vi
      .spyOn(resumeLead, 'isVerifiedLead')
      .mockImplementation(async (_root, asked) => asked === name);

  beforeEach(async () => {
    env = await createTestDb();
    for (const { envVar } of terminal.TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
    for (const name of ['CLEO_SESSION_ID', 'CLEO_AGENT_ID', 'CLEO_AGENT_ROLE'])
      vi.stubEnv(name, undefined);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'conversation');
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', '1');
    runIn('claude');
    // The computer runs since long before: only the program is new.
    vi.spyOn(hostBackgroundJobProbe, 'bootAtMs').mockReturnValue(opened - 240 * HOUR);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await env.cleanup();
  });

  it.each([
    ['the same name', named(LEAD), ''],
    ['another name', named('older-name'), LEAD],
    ['no name', {}, LEAD],
  ])('starts the lead without a parent beside an old session with %s', async (_, old, lead) => {
    await save(OLD, opened - HOUR, old);
    await bindOld();
    leadIs(lead);
    const started = await start(LEAD);
    expect(started.error?.message).toBeUndefined();
    const id = started.data?.id ?? '';
    expect((await getSession(id, env.tempDir))?.parentSessionId ?? null).toBeNull();
    expect(await mayStartGoal(id)).toBe(true);
    expect((await getSession(OLD, env.tempDir))?.status).toBe('active');
  });

  it.each([
    ['works in this program', opened + 60_000],
    ['has not said a word yet since it was opened', opened - HOUR],
  ])('keeps a helper below its lead that %s', async (_, seen) => {
    await save(OLD, seen, named(LEAD));
    await bindOld();
    leadIs(LEAD);
    const started = await start('helper');
    const id = started.data?.id ?? '';
    expect((await getSession(id, env.tempDir))?.parentSessionId).toBe(OLD);
    expect(await mayStartGoal(id)).toBe(false);
  });

  describe('a spawned worker whose conversation is opened again', () => {
    const SPAWNER = 'ses_20261229000000_5pawn2';
    const WORKER = 'task-worker';
    const dead: terminal.TerminalKey = {
      key: `harness:claude:900001@Thu Jan 1 00:00:00 1970|${PROVIDER.key}`,
      source: 'process',
      kind: 'harness',
    };

    it.each([
      ['passed over, since the program is new', 'claude', [PROVIDER], 240, 'active'],
      ['passed over, since the computer was restarted', null, [PROVIDER], 0, 'active'],
      ['closed, since its process is gone', null, [PROVIDER, dead], 240, 'ended'],
    ] as const)('stays a worker when its old session is %s', async (_, program, keys, up, state) => {
      vi.mocked(hostBackgroundJobProbe.bootAtMs).mockReturnValue(opened - up * HOUR);
      runIn(program);
      await save(SPAWNER, opened - 3 * HOUR);
      await save(OLD, opened - HOUR, named(WORKER));
      await bindTerminalToSession(OLD, env.tempDir, keys);
      expect(await setSessionSpawnedBy(OLD, SPAWNER, env.tempDir)).toBe(true);
      const started = await start(WORKER);
      expect(started.error?.message).toBeUndefined();
      const id = started.data?.id ?? '';
      expect((await getSession(OLD, env.tempDir))?.status).toBe(state);
      expect((await getSession(id, env.tempDir))?.parentSessionId).toBe(OLD);
      expect(await mayStartGoal(id)).toBe(false);
      const child = 'ses_20261229000000_ch1ld1';
      await save(child, opened);
      expect(await setSessionSpawnedBy(child, id, env.tempDir)).toBe(true);
      expect(await mayStartGoal(id)).toBe(false);
    });

    it('stays one after a clean end, and under another name', async () => {
      await save(SPAWNER, opened - 3 * HOUR);
      await save(OLD, opened - HOUR, named(WORKER));
      await bindOld();
      expect(await setSessionSpawnedBy(OLD, SPAWNER, env.tempDir)).toBe(true);
      const other = await start('another-name');
      expect(other.data?.parentSessionId).toBe(OLD);
      expect(await mayStartGoal(other.data?.id ?? '')).toBe(false);
      await save(OLD, opened - HOUR, {
        ...named(WORKER),
        status: 'ended',
        endedAt: new Date(opened - HOUR).toISOString(),
      });
      const again = await start(WORKER);
      expect(again.data?.parentSessionId).toBe(OLD);
      expect(await mayStartGoal(again.data?.id ?? '')).toBe(false);
    });

    it('stays one through several starts, and under a name that once was a root', async () => {
      await save(SPAWNER, opened - 3 * HOUR);
      await save(OLD, opened - HOUR, named(WORKER));
      await bindOld();
      expect(await setSessionSpawnedBy(OLD, SPAWNER, env.tempDir)).toBe(true);
      const lead = 'ses_20261229000000_1ead03';
      await save(lead, opened - 2 * HOUR, {
        ...named(LEAD),
        status: 'ended',
        endedAt: new Date(opened - 2 * HOUR).toISOString(),
      });
      for (const name of [LEAD, WORKER, 'second-name', 'third-name']) {
        const started = await start(name);
        expect(started.error?.message, name).toBeUndefined();
        expect(await mayStartGoal(started.data?.id ?? ''), name).toBe(false);
      }
    });

    it('stays one even when AgentMBX names it the lead', async () => {
      await save(SPAWNER, opened - 3 * HOUR);
      await save(OLD, opened - HOUR, named(WORKER));
      await bindOld();
      expect(await setSessionSpawnedBy(OLD, SPAWNER, env.tempDir)).toBe(true);
      const proof = leadIs(WORKER);
      drainWarnings();
      const started = await start(WORKER);
      expect(started.data?.parentSessionId).toBe(OLD);
      expect(proof).not.toHaveBeenCalled();
      expect(JSON.stringify(drainWarnings())).toContain('was spawned');
      expect(await mayStartGoal(started.data?.id ?? '')).toBe(false);
    });

    it('does not make its lead a worker', async () => {
      await save(OLD, opened - HOUR, named(LEAD));
      await bindOld();
      const helper = 'ses_20261229000000_he1per';
      await save(helper, opened - HOUR, named('helper'));
      await bindTerminalToSession(helper, env.tempDir, [
        { ...PROVIDER, key: `${PROVIDER.key}|agent:helper`, kind: 'agent' },
      ]);
      expect(await setSessionSpawnedBy(helper, OLD, env.tempDir)).toBe(true);
      const started = await start(LEAD);
      expect(started.data?.parentSessionId ?? null).toBeNull();
      expect(await mayStartGoal(started.data?.id ?? '')).toBe(true);
    });
  });

  it('keeps a helper a helper in a new start, until AgentMBX proves it the lead', async () => {
    // The seat of a lead whose old session had a parent of another name.
    await save(OLD, opened - 3 * HOUR, named('older-name'));
    await save(OWN, opened - 2 * HOUR, {
      ...named(LEAD),
      parentSessionId: OLD,
      status: 'ended',
      endedAt: new Date(opened - HOUR).toISOString(),
    });
    leadIs('');
    drainWarnings();
    const helper = await start(LEAD);
    expect(helper.data?.parentSessionId).toBe(OLD);
    expect(await mayStartGoal(helper.data?.id ?? '')).toBe(false);
    expect(JSON.stringify(drainWarnings())).toContain('cleo session board --lead');
    leadIs(LEAD);
    // Asked before the start opens its write transaction, never inside.
    vi.mocked(resumeLead.isVerifiedLead).mockImplementation(async (_root, asked) => {
      expect(getNativeDb(env.tempDir)?.isTransaction).toBe(false);
      return asked === LEAD;
    });
    expect(await mayStartGoal(helper.data?.id ?? '')).toBe(true);
    await sessionEnd(env.tempDir, undefined, { sessionId: helper.data?.id ?? '' });
    const lead = await start(LEAD);
    expect(lead.data?.parentSessionId ?? null).toBeNull();
    expect(await mayStartGoal(lead.data?.id ?? '')).toBe(true);
  });

  describe('resuming an old session that has a parent', () => {
    const ended = (at: number) => ({
      ...named(LEAD),
      status: 'ended' as const,
      endedAt: new Date(at).toISOString(),
    });

    it('leaves a lead a lead when the parent is from an earlier program', async () => {
      await save(OLD, opened - 2 * HOUR, ended(opened - HOUR));
      await save(OWN, opened - 2 * HOUR, { ...named(LEAD), parentSessionId: OLD });
      expect(await mayStartGoal(OWN)).toBe(true);
      // Not ended, but silent since the program started, and of the same name.
      await save(OLD, opened - 2 * HOUR, { ...named(LEAD), endedAt: undefined });
      await bindOld();
      expect(await mayStartGoal(OWN)).toBe(true);
    });

    it('gives a helper no more than before', async () => {
      // The lead ended while this program ran: its helpers can still run.
      await save(OLD, opened, ended(opened + 60_000));
      await save(OWN, opened, { ...named('helper'), parentSessionId: OLD });
      expect(await mayStartGoal(OWN)).toBe(false);
      // The parent may live in another conversation.
      await save(OLD, opened - HOUR, { ...named('helper'), endedAt: undefined });
      expect(await mayStartGoal(OWN)).toBe(false);
    });

    it('gives a helper nothing when its lead ended before the program started', async () => {
      await save(OLD, opened - 2 * HOUR, ended(opened - HOUR));
      await save(OWN, opened - 2 * HOUR, { ...named('helper'), parentSessionId: OLD });
      expect(await mayStartGoal(OWN)).toBe(false);
      // Nor when it once spawned a worker, beside the lead's living new session.
      const next = 'ses_20261229000000_1ead02';
      await save(next, opened + 60_000, named(LEAD));
      await bindTerminalToSession(next, env.tempDir, [PROVIDER]);
      const worker = 'ses_20261229000000_w0rk01';
      await save(worker, opened - HOUR);
      expect(await setSessionSpawnedBy(worker, OWN, env.tempDir)).toBe(true);
      expect(await mayStartGoal(OWN)).toBe(false);
    });

    it('takes no start time from a program that is no known harness', async () => {
      await save(OLD, opened - 2 * HOUR, ended(opened - HOUR));
      await save(OWN, opened - 2 * HOUR, { ...named(LEAD), parentSessionId: OLD });
      runIn('sshd');
      expect(await mayStartGoal(OWN)).toBe(false);
    });

    it('never makes a spawned worker a lead', async () => {
      await save(OLD, opened - 2 * HOUR, ended(opened - HOUR));
      await save(OWN, opened - 2 * HOUR, { ...named(LEAD), parentSessionId: OLD });
      const spawner = 'ses_20261229000000_5pawn1';
      await save(spawner, opened - 3 * HOUR);
      expect(await setSessionSpawnedBy(OWN, spawner, env.tempDir)).toBe(true);
      expect(await mayStartGoal(OWN)).toBe(false);
      // Nor the successor of one.
      const next = 'ses_20261229000000_next01';
      await save(OWN, opened - 2 * HOUR, { ...ended(opened - HOUR), parentSessionId: OLD });
      await save(next, opened - 2 * HOUR, { ...named(LEAD), parentSessionId: OWN });
      expect(await mayStartGoal(next)).toBe(false);
    });
  });
});
