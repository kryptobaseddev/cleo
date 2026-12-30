/**
 * A lead that opens its conversation again is no worker of an old session (T16745).
 *
 * @task T16745
 */

import type { Session } from '@cleocode/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveGoalStartAuthority } from '../../goal/start-authority.js';
import { sessionStart } from '../../session/engine-ops.js';
import { createTestDb, type TestDbEnv } from '../../store/__tests__/test-db-helper.js';
import {
  bindTerminalToSession,
  getSession,
  setSessionSpawnedBy,
} from '../../store/session-store.js';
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
    const [, day, month, year, time] = /, (\d+) (\w+) (\d+) (\S+)/.exec(
      new Date(opened).toUTCString(),
    ) ?? ['', '', '', '', ''];
    const own: terminal.TerminalKey = {
      key: `harness:claude:${process.pid}@Mon ${month} ${Number(day)} ${time} ${year}|${PROVIDER.key}`,
      source: 'process',
      kind: 'harness',
    };
    vi.spyOn(terminal, 'resolveTerminalKeys').mockReturnValue([PROVIDER, own]);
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
