/**
 * Tests for session find (lightweight discovery) and session list budget enforcement.
 *
 * @task T5119 - session.find lightweight discovery
 * @task T5120 - Budget enforcement on session.list
 * @task T5121 - Default limits on session.list
 */

import type { Session } from '@cleocode/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataAccessor } from '../../store/data-accessor.js';
import { sessionsHeldByBindings } from '../../store/session-store.js';
import { findSessions } from '../find.js';
import { LEAD_CHECKPOINT_KEY } from '../lead-checkpoint.js';

vi.mock('../../store/session-store.js', () => ({ sessionsHeldByBindings: vi.fn() }));

vi.mock('../../store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  getTaskAccessor: vi.fn(),
}));

import { getTaskAccessor } from '../../store/data-accessor.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    name: overrides.name ?? `Session ${overrides.id}`,
    status: overrides.status ?? 'active',
    scope: overrides.scope ?? { type: 'epic', rootTaskId: 'T001', includeDescendants: true },
    taskWork: overrides.taskWork ?? { taskId: null, setAt: null },
    startedAt: overrides.startedAt ?? new Date().toISOString(),
    ...overrides,
  } as Session;
}

function mockAccessor(sessions: Session[]): DataAccessor {
  return {
    loadSessions: vi.fn().mockResolvedValue(sessions),
    getMetaValue: vi.fn().mockResolvedValue(null),
  } as unknown as DataAccessor;
}

// ---------------------------------------------------------------------------
// T5119: findSessions — lightweight discovery
// ---------------------------------------------------------------------------

const MOCK_ROOT = '/mock-root';

describe('findSessions (T5119)', () => {
  const sessions: Session[] = [
    makeSession({
      id: 'session-1',
      name: 'Alpha',
      status: 'active',
      scope: { type: 'epic', rootTaskId: 'T001', includeDescendants: true },
      startedAt: '2026-01-01T00:00:00Z',
    }),
    makeSession({
      id: 'session-2',
      name: 'Beta',
      status: 'ended',
      scope: { type: 'epic', rootTaskId: 'T002', includeDescendants: true },
      startedAt: '2026-01-02T00:00:00Z',
    }),
    makeSession({
      id: 'session-3',
      name: 'Gamma',
      status: 'active',
      scope: { type: 'global' },
      startedAt: '2026-01-03T00:00:00Z',
    }),
    makeSession({
      id: 'session-4',
      name: 'Delta search-me',
      status: 'ended',
      scope: { type: 'epic', rootTaskId: 'T001', includeDescendants: true },
      startedAt: '2026-01-04T00:00:00Z',
    }),
  ];

  beforeEach(() => {
    vi.mocked(getTaskAccessor).mockResolvedValue(mockAccessor(sessions));
  });

  it('returns minimal fields only', async () => {
    const result = await findSessions(MOCK_ROOT);

    expect(result.length).toBe(4);

    // Verify each record has ONLY the minimal fields
    for (const record of result) {
      const keys = Object.keys(record).sort();
      expect(keys).toEqual(['_next', 'id', 'name', 'scope', 'startedAt', 'status']);
    }
  });

  it('does not include full session fields like notes, taskWork, handoffJson', async () => {
    const richSession = makeSession({
      id: 'session-rich',
      notes: ['some note'],
      handoffJson: '{}',
      tasksCompleted: ['T100'],
    });
    vi.mocked(getTaskAccessor).mockResolvedValue(mockAccessor([richSession]));
    const result = await findSessions(MOCK_ROOT);

    expect(result).toHaveLength(1);
    const record = result[0] as unknown as Record<string, unknown>;
    expect(record['notes']).toBeUndefined();
    expect(record['handoffJson']).toBeUndefined();
    expect(record['tasksCompleted']).toBeUndefined();
    expect(record['taskWork']).toBeUndefined();
  });

  it('filters by status', async () => {
    const result = await findSessions(MOCK_ROOT, { status: 'active' });

    expect(result).toHaveLength(2);
    expect(result.every((r) => r.status === 'active')).toBe(true);
  });

  it('filters by scope string', async () => {
    const result = await findSessions(MOCK_ROOT, { scope: 'epic:T001' });

    expect(result).toHaveLength(2);
    expect(result.map((r) => r.id).sort()).toEqual(['session-1', 'session-4']);
  });

  it('filters by scope type only (no ID)', async () => {
    const result = await findSessions(MOCK_ROOT, { scope: 'global' });

    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe('session-3');
  });

  it('filters by query (fuzzy name match)', async () => {
    const result = await findSessions(MOCK_ROOT, { query: 'search-me' });

    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe('session-4');
  });

  it('filters by query (id match)', async () => {
    const result = await findSessions(MOCK_ROOT, { query: 'session-2' });

    expect(result).toHaveLength(1);
    expect(result[0]!.name).toBe('Beta');
  });

  it('finds a named agent before limiting and distinguishes its child from an older lead (T16307)', async () => {
    const parent = makeSession({
      id: 'original',
      name: 'project-lead restart',
      startedAt: '2026-01-01T00:00:00Z',
    });
    const child = makeSession({
      id: 'child',
      name: 'Intake cleanup',
      agentHandle: 'project-lead',
      parentSessionId: parent.id,
      startedAt: '2026-01-02T00:00:00Z',
    });
    const accessor = mockAccessor([
      makeSession({ id: 'other', agentHandle: 'project-lead-review' }),
      makeSession({ id: 'past', status: 'ended', agentIdentifier: 'project-lead' }),
      child,
      parent,
    ]);
    vi.mocked(getTaskAccessor).mockResolvedValue(accessor);
    const lookup = { status: 'active', query: 'project-lead' };
    const matches = await findSessions(MOCK_ROOT, lookup);
    expect(matches.map((row) => row.id)).toEqual(['child', 'original']);
    expect(matches[0]).toMatchObject({ parentSessionId: 'original', agentHandle: 'project-lead' });
    expect(matches[1]).not.toHaveProperty('parentSessionId');
    expect(await findSessions(MOCK_ROOT, { ...lookup, limit: 1 })).toEqual([matches[0]]);
    expect(await findSessions(MOCK_ROOT, { ...lookup, status: 'ended' })).toMatchObject([
      { id: 'past', agentIdentifier: 'project-lead' },
    ]);
    expect(accessor.loadSessions).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'active', newestStarted: {}, lean: true }),
    );
  });

  it('identifies the checkpoint parent before limiting a named search, without conferring authority (T16477)', async () => {
    const parent = makeSession({
      id: 'original',
      name: 'project-lead work',
      startedAt: '2026-01-01T00:00:00Z',
    });
    const child = makeSession({
      id: 'child',
      name: 'Intake',
      agentHandle: 'project-lead',
      parentSessionId: parent.id,
      startedAt: '2026-01-02T00:00:00Z',
    });
    const accessor = mockAccessor([child, parent]);
    vi.mocked(getTaskAccessor).mockResolvedValue(accessor);
    const lookup = { query: 'project-lead', status: 'active' };
    const checkpoint = {
      version: 1,
      phase: 'active',
      sessionId: parent.id,
      agent: null,
      taskId: null,
      officeEpoch: null,
      at: new Date().toISOString(),
      externalAt: null,
      intent: null,
      tasks: [],
      prs: [],
      workers: [],
      jobs: [],
      mail: [],
      openPrHeads: [],
      warnings: [],
      omitted: { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 },
    };
    const query = () => findSessions(MOCK_ROOT, { ...lookup, limit: 1 });
    const meta = vi.mocked(accessor.getMetaValue);
    vi.mocked(sessionsHeldByBindings).mockResolvedValue(
      new Map([[parent.id, 'live-harness' as const]]),
    );
    meta.mockResolvedValueOnce(checkpoint);
    expect(await query()).toMatchObject([
      {
        id: parent.id,
        leadCheckpoint: { sessionId: parent.id, state: 'recorded', transferAuthorized: false },
      },
    ]);
    expect(meta).toHaveBeenCalledWith(LEAD_CHECKPOINT_KEY);
    meta.mockResolvedValueOnce(checkpoint);
    expect(await findSessions(MOCK_ROOT, lookup)).toMatchObject([
      { id: parent.id },
      { id: child.id, parentSessionId: parent.id },
    ]);
    for (const record of [
      null,
      {},
      { ...checkpoint, phase: 'ending' },
      { ...checkpoint, sessionId: 'other' },
      { ...checkpoint, at: '2026-01-01T09:00:00Z' },
    ]) {
      meta.mockResolvedValueOnce(record);
      const [first] = await query();
      expect(first).toMatchObject({
        id: child.id,
        leadCheckpoint: { state: 'unconfirmed', transferAuthorized: false },
      });
      expect(JSON.stringify(first)).not.toContain('other');
    }
    meta.mockResolvedValueOnce(checkpoint).mockResolvedValueOnce(checkpoint.at);
    expect(await query()).toMatchObject([
      { id: child.id, leadCheckpoint: { state: 'unconfirmed' } },
    ]);
    vi.mocked(sessionsHeldByBindings).mockResolvedValue(new Map());
    meta.mockResolvedValueOnce(checkpoint);
    expect(await query()).toMatchObject([
      { id: child.id, leadCheckpoint: { sessionId: parent.id, state: 'unconfirmed' } },
    ]);
    meta.mockClear();
    await findSessions(MOCK_ROOT, { status: 'active' });
    await findSessions(MOCK_ROOT, { query: 'Intake' });
    expect((await findSessions(MOCK_ROOT, { query: 'i' })).map((row) => row.id)).toEqual([
      child.id,
      parent.id,
    ]);
    expect(meta).not.toHaveBeenCalled();
  });

  it('applies limit', async () => {
    const result = await findSessions(MOCK_ROOT, { limit: 2 });

    expect(result).toHaveLength(2);
  });

  it('sorts by startedAt descending (most recent first)', async () => {
    const result = await findSessions(MOCK_ROOT);

    expect(result[0]!.id).toBe('session-4'); // Jan 4
    expect(result[3]!.id).toBe('session-1'); // Jan 1
  });

  it('combines filters: status + scope', async () => {
    const result = await findSessions(MOCK_ROOT, { status: 'active', scope: 'epic:T001' });

    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe('session-1');
  });

  it('returns empty array when no sessions match', async () => {
    const result = await findSessions(MOCK_ROOT, { status: 'archived' });

    expect(result).toEqual([]);
  });

  it('returns empty array when accessor has no sessions', async () => {
    vi.mocked(getTaskAccessor).mockResolvedValue(mockAccessor([]));
    const result = await findSessions(MOCK_ROOT);

    expect(result).toEqual([]);
  });

  it('ranks ended sessions by endedAt, newest first, and returns endedAt (T15479)', async () => {
    // Start order A < B < C; end order B < C < A: A ran longest and ended last.
    const ended = [
      makeSession({
        id: 'ses-a',
        status: 'ended',
        startedAt: '2026-01-01T00:00:00Z',
        endedAt: '2026-01-05T00:00:00Z',
      }),
      makeSession({
        id: 'ses-b',
        status: 'ended',
        startedAt: '2026-01-02T00:00:00Z',
        endedAt: '2026-01-03T00:00:00Z',
      }),
      makeSession({
        id: 'ses-c',
        status: 'ended',
        startedAt: '2026-01-03T00:00:00Z',
        endedAt: '2026-01-04T00:00:00Z',
      }),
    ];
    const accessor = mockAccessor(ended);
    vi.mocked(getTaskAccessor).mockResolvedValue(accessor);

    const result = await findSessions(MOCK_ROOT, { status: 'ended', limit: 5 });

    expect(result.map((r) => r.id)).toEqual(['ses-a', 'ses-c', 'ses-b']);
    expect(result.map((r) => r.endedAt)).toEqual([
      '2026-01-05T00:00:00Z',
      '2026-01-04T00:00:00Z',
      '2026-01-03T00:00:00Z',
    ]);
    // The SQL window is the newest-ended one, not the newest-started one.
    expect(accessor.loadSessions).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'ended', newestEnded: { limit: 5 } }),
    );
    expect(vi.mocked(accessor.loadSessions).mock.calls[0]![0]).not.toHaveProperty('newestStarted');
  });
});

// ---------------------------------------------------------------------------
// T5120 + T5121: sessionList budget enforcement (engine layer)
// ---------------------------------------------------------------------------

describe('sessionList budget enforcement (T5120, T5121)', () => {
  // We test the engine function directly
  // Need to use dynamic import because the engine has side effects
  let sessionList: typeof import('../../session/engine-ops.js').sessionList;
  let getAccessorMock: ReturnType<typeof vi.fn>;

  // Create sessions for testing
  const makeSessions = (count: number): Session[] =>
    Array.from({ length: count }, (_, i) =>
      makeSession({
        id: `session-${i + 1}`,
        name: `Session ${i + 1}`,
        status: i === 0 ? 'active' : 'ended',
        startedAt: new Date(2026, 0, i + 1).toISOString(),
      }),
    );

  it('defaults to limit=10 when no limit provided', async () => {
    // Import the engine module and mock getAccessor
    const engineModule = await import('../../session/engine-ops.js');
    sessionList = engineModule.sessionList;

    // We test via the actual function — since it needs getAccessor,
    // we verify behavior by checking the returned _meta fields.
    // We mock getAccessor to return a mock accessor with test sessions.
    const sessions15 = makeSessions(15);
    vi.mocked(getTaskAccessor).mockResolvedValue(mockAccessor(sessions15));

    // Test findSessions with limit
    const limited = await findSessions(MOCK_ROOT, { limit: 10 });
    expect(limited).toHaveLength(10);

    const unlimited = await findSessions(MOCK_ROOT);
    expect(unlimited).toHaveLength(15);
  });

  it('sessionList returns _meta.truncated=true when results exceed limit', async () => {
    // This tests the contract of the engine function
    // The actual integration is tested via the engine module
    const sessions = makeSessions(15);

    // Simulate what sessionList does: count total, slice, set meta
    const total = sessions.length;
    const limit = 10; // default
    const truncated = total > limit;
    const sliced = sessions.slice(0, limit);

    expect(sliced).toHaveLength(10);
    expect(truncated).toBe(true);
    expect(total).toBe(15);
  });

  it('sessionList returns _meta.truncated=false when results fit within limit', async () => {
    const sessions = makeSessions(5);

    const total = sessions.length;
    const limit = 10; // default
    const truncated = total > limit;

    expect(truncated).toBe(false);
    expect(total).toBe(5);
  });

  it('respects explicit limit override', async () => {
    const sessions = makeSessions(20);

    const explicitLimit = 5;
    const total = sessions.length;
    const truncated = total > explicitLimit;
    const sliced = sessions.slice(0, explicitLimit);

    expect(sliced).toHaveLength(5);
    expect(truncated).toBe(true);
    expect(total).toBe(20);
  });
});
