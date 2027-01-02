import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '@cleocode/contracts';
import { formatProjectManifest } from '@cleocode/paths';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTaskAccessor } from '../../store/data-accessor.js';
import { closeAllDatabases } from '../../store/sqlite.js';
import { readCurrentOwnerWait, readOwnerWait, recordOwnerWait } from '../owner-wait.js';

let root: string;
const id = 'ses_20261224113911_0f3612';
const env = { CLEO_SESSION_ID: id };
const start = { provider: 'claude-code', phase: 'pending', callId: 'toolu_a' } as const;

async function seed(overrides: Partial<Session> = {}) {
  const accessor = await getTaskAccessor(root);
  await accessor.upsertSingleSession({
    id,
    name: 'fixture',
    status: 'active',
    scope: { type: 'global' },
    taskWork: { taskId: null, setAt: null },
    startedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
  });
}

async function identity(projectId: string) {
  await writeFile(
    join(root, '.cleo', 'project.json'),
    formatProjectManifest({ schemaVersion: 1, id: projectId, name: 'Owner wait fixture' }),
  );
}

beforeEach(async () => {
  for (const key of ['CLEO_ROOT', 'CLEO_DIR', 'CLEO_SESSION_ID', 'CLEO_AGENT_ID'])
    vi.stubEnv(key, undefined);
  vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
  root = await mkdtemp(join(tmpdir(), 'cleo-owner-wait-'));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, '.cleo'));
  await identity('owner-wait-test-a');
  const { TERMINAL_KEY_SOURCES } = await import('../terminal-identity.js');
  for (const { envVar } of TERMINAL_KEY_SOURCES) vi.stubEnv(envVar, undefined);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
  const mbx = await import('../../orchestrate/agentmbx.js');
  vi.spyOn(mbx, 'runnerOf').mockReturnValue(async () => ({
    missing: false,
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify({
      key: 'owner-wait-test-a',
      state: 'live',
      epoch: 1,
      evidence: null,
      head: {
        agent: 'lead',
        host: 'local',
        exp: '2099-01-01T00:00:00.000Z',
        kind: 'owner',
        authority: 'owner',
      },
      liveness: {
        state: 'active',
        authoritative: true,
        scope: 'native',
        heartbeat_age_s: 1,
        stale_after_s: 600,
        session: { session_id: 'fixture-lead' },
      },
    }),
  }));
  await seed();
});

afterEach(async () => {
  await closeAllDatabases();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('T15699 owner wait lifecycle', () => {
  it('survives a cold reopen and repeated callbacks without inferring an owner decision', async () => {
    expect(await readOwnerWait(root, id)).toEqual({ state: 'unknown' });
    expect(await recordOwnerWait(root, env, start)).toBe(true);
    const first = await readOwnerWait(root, id);
    expect(first).toMatchObject({
      state: 'pending',
      provider: start.provider,
      sessionId: id,
      count: 1,
      since: expect.any(String),
    });
    await closeAllDatabases();
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    expect(await readOwnerWait(root, id)).toEqual(first);
    expect(await recordOwnerWait(root, env, { ...start, phase: 'returned' })).toBe(true);
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'returned' });
  });

  it('closes on Esc or a new question and never reopens an abandoned ask', async () => {
    const cancel = { provider: 'claude-code', phase: 'interrupted' } as const;
    await recordOwnerWait(root, env, start);
    expect(await recordOwnerWait(root, env, cancel)).toBe(true);
    expect(await recordOwnerWait(root, env, cancel)).toBe(false);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'interrupted' });
    const next = { ...start, callId: 'second' };
    await recordOwnerWait(root, env, next);
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'pending', count: 1 });
    // A subsequent ask must cover the missing-Interrupt case too.
    const last = { ...start, callId: 'third' };
    await recordOwnerWait(root, env, last);
    expect(await recordOwnerWait(root, env, { ...next, phase: 'returned' })).toBe(false);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'pending', count: 1 });
    expect(await recordOwnerWait(root, env, { ...last, phase: 'returned' })).toBe(true);
    await closeAllDatabases();
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'returned' });
  });

  it('hints only for an open native wait and keeps a newer marker on a late reply', async () => {
    const local = { ...env, HOME: root, CLAUDE_CODE_SESSION_ID: 'fixture-lead' };
    const marker = join(root, '.cache', 'cleo', 'owner-wait', 'fixture-lead');
    expect(existsSync(marker)).toBe(false);
    await recordOwnerWait(root, local, start);
    expect(existsSync(marker)).toBe(true);
    const next = { ...start, callId: 'toolu_b' };
    await recordOwnerWait(root, local, next);
    await recordOwnerWait(root, local, { ...start, phase: 'returned' });
    expect(existsSync(marker)).toBe(true);
    await recordOwnerWait(root, local, { provider: 'claude-code', phase: 'interrupted' });
    expect(existsSync(marker)).toBe(false);
    await recordOwnerWait(root, local, { ...start, callId: 'toolu_c' });
    await recordOwnerWait(root, local, { ...start, callId: 'toolu_c', phase: 'returned' });
    expect(existsSync(marker)).toBe(false);
    await writeFile(marker, '');
    expect(
      await recordOwnerWait(root, local, { provider: 'claude-code', phase: 'interrupted' }),
    ).toBe(false);
    expect(existsSync(marker)).toBe(false);
    await recordOwnerWait(root, local, { ...start, callId: 'lost-marker' });
    await rm(marker);
    expect(await readCurrentOwnerWait(root)).toMatchObject({ state: 'pending' });
    await recordOwnerWait(root, local, { provider: 'claude-code', phase: 'interrupted' });
    expect(await readCurrentOwnerWait(root)).toMatchObject({ state: 'interrupted' });
  });

  it.each([
    'disabled',
    'stale',
    'invalid',
    'revoked',
    'expired',
  ])('preserves an unverified %s start without granting a seat', async (state) => {
    await recordOwnerWait(root, env, start);
    await recordOwnerWait(root, env, { ...start, phase: 'returned' });
    const seat = vi.mocked((await import('../../orchestrate/agentmbx.js')).runnerOf);
    const live = seat();
    vi.stubEnv('CLEO_AGENTMBX_DISABLE', state === 'disabled' ? '1' : '0');
    seat.mockReturnValue(async (...args) => {
      const result = await live(...args);
      return {
        ...result,
        missing: state === 'disabled',
        stdout: JSON.stringify({ ...JSON.parse(result.stdout), state }),
      };
    });
    expect(await recordOwnerWait(root, env, { ...start, callId: 'uncertain' })).toBe(true);
    expect(await readCurrentOwnerWait(root)).toEqual({ state: 'unknown' });
    expect(await readOwnerWait(root, id)).toMatchObject({
      state: 'unknown',
      reason: 'unverified-start',
    });
    seat.mockReturnValue(live);
    await closeAllDatabases();
    expect(await readCurrentOwnerWait(root)).toMatchObject({
      state: 'unknown',
      reason: 'unverified-start',
    });
  });

  it.each([
    true,
    false,
  ])('recovers a first ask during an outage, earlier session answered = %s', async (earlier) => {
    if (earlier) {
      await recordOwnerWait(root, env, start);
      await recordOwnerWait(root, env, { ...start, phase: 'returned' });
      expect(await readCurrentOwnerWait(root)).toMatchObject({ state: 'returned' });
    }
    const nextId = 'ses_20261224123911_0f3613';
    await seed({ id: nextId });
    const nextEnv = { CLEO_SESSION_ID: nextId };
    const seat = vi.mocked((await import('../../orchestrate/agentmbx.js')).runnerOf);
    const live = seat();
    seat.mockImplementation(() => {
      throw new Error('AgentMBX timeout');
    });
    expect(await recordOwnerWait(root, nextEnv, start)).toBe(true);
    expect(await readCurrentOwnerWait(root)).toEqual({ state: 'unknown' });
    const saved = await readOwnerWait(root, nextId);
    expect(saved).toMatchObject({
      state: 'unknown',
      reason: 'unverified-start',
      sessionId: nextId,
      since: expect.any(String),
    });
    await closeAllDatabases();
    seat.mockReturnValue(async (...args) => {
      const result = await live(...args);
      return { ...result, stdout: result.stdout.replace('fixture-lead', 'another-harness') };
    });
    expect(await readCurrentOwnerWait(root)).toEqual({ state: 'unknown' });
    seat.mockReturnValue(live);
    expect(await readCurrentOwnerWait(root)).toEqual(saved);
    expect(await recordOwnerWait(root, nextEnv, start)).toBe(false);
    expect(await readCurrentOwnerWait(root)).toEqual(saved);
    expect(await recordOwnerWait(root, nextEnv, { ...start, callId: 'next' })).toBe(true);
    expect(await readCurrentOwnerWait(root)).toMatchObject({ state: 'pending', sessionId: nextId });
    seat.mockReturnValue(async (...args) => {
      const result = await live(...args);
      return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), epoch: 2 }) };
    });
    expect(await readCurrentOwnerWait(root)).toEqual({ state: 'unknown' });
  });

  it('isolates a nested harness with the same CLEO session, even on an outage and a reused tool id', async () => {
    const lead = { ...env, HOME: root, CLAUDE_CODE_SESSION_ID: 'fixture-lead' };
    const child = { ...lead, CLAUDE_CODE_SESSION_ID: 'nested' };
    const boundary = { provider: 'claude-code', phase: 'interrupted' } as const;
    expect(await recordOwnerWait(root, lead, start)).toBe(true);
    const pending = await readCurrentOwnerWait(root);
    expect(pending).toMatchObject({ state: 'pending', count: 1, sessionId: id });
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'nested');
    expect(await recordOwnerWait(root, child, boundary)).toBe(false);
    expect(await readCurrentOwnerWait(root)).toEqual(pending);
    const seat = vi.mocked((await import('../../orchestrate/agentmbx.js')).runnerOf);
    const live = seat();
    seat.mockImplementation(() => {
      throw new Error('offline');
    });
    expect(await recordOwnerWait(root, child, start)).toBe(true);
    expect(await recordOwnerWait(root, child, { ...start, phase: 'returned' })).toBe(true);
    expect(await recordOwnerWait(root, child, { ...start, callId: 'second' })).toBe(true);
    expect(await recordOwnerWait(root, child, boundary)).toBe(true);
    await closeAllDatabases();
    seat.mockReturnValue(live);
    expect(await readCurrentOwnerWait(root)).toEqual(pending);
    expect(existsSync(join(root, '.cache', 'cleo', 'owner-wait', 'fixture-lead'))).toBe(true);
    expect(existsSync(join(root, '.cache', 'cleo', 'owner-wait', 'nested'))).toBe(false);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
    expect(await recordOwnerWait(root, lead, { ...start, phase: 'returned' })).toBe(true);
    expect(await readCurrentOwnerWait(root)).toMatchObject({ state: 'returned' });
  });

  it('does not replay a previous answer when the next native start cannot reach the seat', async () => {
    await recordOwnerWait(root, env, start);
    await recordOwnerWait(root, env, { ...start, phase: 'returned' });
    const seat = vi.mocked((await import('../../orchestrate/agentmbx.js')).runnerOf);
    seat.mockImplementation(() => {
      throw new Error('MBX timeout');
    });
    const next = { ...start, callId: 'toolu_next' };
    expect(await recordOwnerWait(root, env, next)).toBe(true);
    await closeAllDatabases();
    const pending = await readOwnerWait(root, id);
    expect(pending).toMatchObject({
      state: 'unknown',
      reason: 'unverified-start',
      sessionId: id,
      since: expect.any(String),
    });
    expect(await recordOwnerWait(root, env, next)).toBe(false);
    expect(await readOwnerWait(root, id)).toEqual(pending);
    expect(await recordOwnerWait(root, env, { ...next, phase: 'interrupted' })).toBe(true);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'interrupted' });
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    expect(await recordOwnerWait(root, env, { ...start, callId: 'child' })).toBe(false);
  });

  it('requires live lead proof only at start and never calls MBX to close', async () => {
    expect(await recordOwnerWait(root, env, start)).toBe(true);
    const seat = vi.mocked((await import('../../orchestrate/agentmbx.js')).runnerOf);
    seat.mockClear().mockImplementation(() => {
      throw new Error('MBX timeout');
    });
    expect(await recordOwnerWait(root, env, { ...start, phase: 'returned' })).toBe(true);
    expect(seat).not.toHaveBeenCalled();
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'returned' });
  });

  it('keeps overlapping calls and providers separate and ignores reordered starts', async () => {
    const second = { ...start, provider: 'other' };
    await recordOwnerWait(root, env, start);
    await recordOwnerWait(root, env, second);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'pending', count: 2 });
    await recordOwnerWait(root, env, { ...start, phase: 'interrupted' });
    expect(await readOwnerWait(root, id)).toMatchObject({
      state: 'pending',
      count: 1,
      provider: 'other',
    });
    await recordOwnerWait(root, env, { ...second, phase: 'failed' });
    await recordOwnerWait(root, env, { ...start, callId: 'late', phase: 'interrupted' });
    expect(await recordOwnerWait(root, env, { ...start, callId: 'late' })).toBe(false);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'interrupted' });
  });

  it.each([
    true,
    false,
  ])('T15699: an implicit re-ask supersedes the prior answer without taking the seat (mailbox up = %s)', async (online) => {
    const { getSession, IMPLICIT_SESSION_NOTE, setSessionSpawnedBy } = await import(
      '../../store/session-store.js'
    );
    const { isLeadSession } = await import('../lead-checkpoint.js');
    expect(await recordOwnerWait(root, env, start)).toBe(true);
    expect(await recordOwnerWait(root, env, { ...start, phase: 'returned' })).toBe(true);
    await seed({ status: 'ended', endedAt: '2026-12-24T01:00:00.000Z' });
    const next = 'ses_20261224123911_0f3614';
    const caller = { CLEO_SESSION_ID: next };
    const ask = { ...start, callId: 'toolu_again' };
    const implicit = { id: next, notes: [IMPLICIT_SESSION_NOTE] };
    const seat = vi.mocked((await import('../../orchestrate/agentmbx.js')).runnerOf);
    const live = seat();
    expect(await readCurrentOwnerWait(root)).toMatchObject({ state: 'returned', sessionId: id });
    if (!online)
      seat.mockImplementation(() => {
        throw new Error('AgentMBX timeout');
      });

    const child = 'ses_20261224123911_0f3615';
    await seed({ ...implicit, id: child });
    expect(await setSessionSpawnedBy(child, id, root)).toBe(true);
    expect((await getSession(child, root))?.spawnedBySessionId).toBe(id);
    expect(await recordOwnerWait(root, { CLEO_SESSION_ID: child }, ask)).toBe(false);
    await seed(implicit);
    expect((await getSession(next, root))?.notes).toContain(IMPLICIT_SESSION_NOTE);
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    expect(await recordOwnerWait(root, caller, ask)).toBe(false);
    vi.stubEnv('CLEO_AGENT_ROLE', 'subagent');
    expect(await recordOwnerWait(root, caller, ask)).toBe(false);
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    expect(await recordOwnerWait(root, caller, ask)).toBe(true);
    if (!online) expect(await readCurrentOwnerWait(root)).toEqual({ state: 'unknown' });
    await closeAllDatabases();
    seat.mockReturnValue(live);
    expect(await readCurrentOwnerWait(root)).toMatchObject({
      sessionId: next,
      ...(online
        ? { state: 'pending', count: 1 }
        : { state: 'unknown', reason: 'unverified-start' }),
    });
    expect(await isLeadSession(root, (await getSession(next, root))!)).toBe(false);
  });

  it('rejects a named worker with a structured refusal before recording a wait', async () => {
    const { classifyLeadSession } = await import('../lead-checkpoint.js');
    const { getSession } = await import('../../store/session-store.js');
    await seed({ agentIdentifier: 'worker' });
    const worker = await getSession(id, root);
    expect(worker?.agentIdentifier).toBe('worker');
    expect(await classifyLeadSession(root, worker!)).toBe('rejected');
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'unknown' });
  });

  it('distinguishes a missing observer from a stopped or resumed session', async () => {
    vi.stubEnv('CLEO_AGENT_ROLE', 'worker');
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    vi.stubEnv('CLEO_AGENT_ROLE', 'lead');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'other');
    expect(await recordOwnerWait(root, env, start)).toBe(false);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'fixture-lead');
    await recordOwnerWait(root, env, start);
    expect(await readOwnerWait(root, null)).toEqual({ state: 'unknown' });
    expect(await readOwnerWait(root, 'other')).toEqual({ state: 'unknown' });
    await identity('owner-wait-test-b');
    expect(await readOwnerWait(root, id)).toEqual({ state: 'unknown' });
    await identity('owner-wait-test-a');
    await seed({ status: 'ended', endedAt: '2026-12-24T01:00:00.000Z' });
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'interrupted' });
    await seed({ resumeCount: 1 });
    expect(await readOwnerWait(root, id)).toMatchObject({ state: 'interrupted' });
  });
});
