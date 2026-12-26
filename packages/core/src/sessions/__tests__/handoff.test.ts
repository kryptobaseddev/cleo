/**
 * Tests for session handoff scope resolution and data computation.
 *
 * Validates that getScopeTaskIds (via public API) correctly resolves
 * task scope using rootTaskId, epicId, explicitTaskIds, and global mode.
 *
 * @task T4915
 * @epic T4914
 */

import type { Session, TaskQueryFilters } from '@cleocode/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock data-accessor before importing handoff module
vi.mock('../../store/data-accessor.js', () => ({
  getAccessor: vi.fn(),
  getTaskAccessor: vi.fn(),
  createDataAccessor: vi.fn(),
}));

// Mock decisions module
vi.mock('../decisions.js', () => ({
  getDecisionLog: vi.fn().mockResolvedValue([]),
}));

import { renderBriefing } from '../../render/session/briefing.js';
import { getAccessor, getTaskAccessor } from '../../store/data-accessor.js';
import { readBriefingRecoverySection } from '../briefing-recovery.js';
import {
  computeHandoff,
  debriefForStorage,
  getLastHandoff,
  getProjectHandoff,
  parseHistoricalDebrief,
  readDebriefHandoff,
  selectHandoffWorkstreams,
  stripStoredKnowledgeCoverage,
} from '../handoff.js';
import { queryTasksFromFixture } from './helpers/task-query-fixture.js';

// ---------------------------------------------------------------------------
// Shared test data
// ---------------------------------------------------------------------------

function makeMockTasks() {
  return [
    {
      id: 'T100',
      status: 'active',
      parentId: undefined,
      title: 'Epic',
      description: 'Epic task',
      type: 'epic',
      priority: 'high',
    },
    {
      id: 'T101',
      status: 'pending',
      parentId: 'T100',
      title: 'Child 1',
      description: 'Child task 1',
      priority: 'medium',
    },
    {
      id: 'T102',
      status: 'blocked',
      parentId: 'T100',
      title: 'Child 2 (blocked)',
      description: 'Blocked child',
      priority: 'medium',
    },
    {
      id: 'T103',
      status: 'pending',
      parentId: 'T101',
      title: 'Grandchild',
      description: 'Grandchild task',
      priority: 'low',
    },
    {
      id: 'T200',
      status: 'pending',
      parentId: undefined,
      title: 'Outside epic',
      description: 'Not in scope',
      priority: 'medium',
    },
    {
      id: 'T300',
      status: 'active',
      parentId: undefined,
      title: 'Bug',
      description: 'Bug task',
      type: 'bug',
      labels: ['bug'],
      priority: 'high',
    },
  ];
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-test-1',
    name: 'Test session',
    status: 'active',
    scope: { type: 'epic', epicId: 'T100' },
    taskWork: { taskId: null, setAt: null },
    startedAt: '2026-02-01T10:00:00Z',
    tasksCompleted: [],
    tasksCreated: [],
    notes: [],
    ...overrides,
  };
}

function setupMockAccessor(sessions: Session[], tasks: unknown[] = makeMockTasks()) {
  const focus = { currentTask: null, currentPhase: null };
  const fileMeta = { schemaVersion: '2.10.0' };
  const metaStore: Record<string, unknown> = {
    focus_state: focus,
    file_meta: fileMeta,
  };
  const mockAccessor = {
    loadSessions: vi.fn().mockResolvedValue(sessions),
    saveSessions: vi.fn().mockResolvedValue(undefined),
    getActiveSession: vi.fn().mockResolvedValue(null),
    resolveCurrentSession: vi.fn().mockResolvedValue(null),
    upsertSingleSession: vi.fn().mockResolvedValue(undefined),
    removeSingleSession: vi.fn().mockResolvedValue(undefined),
    // T14680 · T14682: the bounded reads computeHandoff makes — terminal rows,
    // the subtree and ids narrowed as the store narrows them in SQL.
    queryTasks: vi.fn((filters?: TaskQueryFilters) =>
      Promise.resolve(
        queryTasksFromFixture(
          tasks as { id: string; status: string; parentId?: string }[],
          filters,
        ),
      ),
    ),
    loadTasks: vi
      .fn()
      .mockImplementation((ids: string[]) =>
        Promise.resolve((tasks as { id: string }[]).filter((t) => ids.includes(t.id))),
      ),
    getMetaValue: vi
      .fn()
      .mockImplementation((key: string) => Promise.resolve(metaStore[key] ?? null)),
    setMetaValue: vi.fn().mockImplementation((key: string, value: unknown) => {
      metaStore[key] = value;
      return Promise.resolve();
    }),
    loadArchive: vi.fn().mockResolvedValue(null),
    saveArchive: vi.fn().mockResolvedValue(undefined),
    appendLog: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    engine: 'sqlite' as const,
  };

  (getAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);
  (getTaskAccessor as ReturnType<typeof vi.fn>).mockResolvedValue(mockAccessor);
  return mockAccessor;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('computeHandoff scope resolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the action hint and its length aligned with the bounded first step', async () => {
    setupMockAccessor([makeSession({ scope: { type: 'global' } })]);
    const first = 'x'.repeat(600);
    const handoff = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
      nextAction: first,
      continuation: { nextActions: [first, 'Second', 'y'.repeat(501)] },
    });
    expect(handoff.continuation?.nextActions).toEqual([
      first.slice(0, 500),
      'Second',
      'y'.repeat(500),
    ]);
    expect(handoff.nextAction).toBe(handoff.continuation?.nextActions[0]);
    expect(handoff.nextActionChars).toBe(500);
    expect(handoff.nextActionTruncation).toMatchObject({
      truncated: true,
      step: 1,
      count: 2,
      steps: [
        { step: 1, originalChars: 600 },
        { step: 3, originalChars: 501 },
      ],
      originalChars: 600,
      limit: 500,
      warning: expect.stringContaining('600'),
    });
  });

  it.each([
    'primary',
    'debrief',
  ])('T15585 retains equal prefixes and the correct receipt from a %s handoff', async (source) => {
    const prefix = 'x'.repeat(500);
    const later = prefix + ' only after approval';
    setupMockAccessor([makeSession()]);
    const saved = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
      continuation: { nextActions: [' ', prefix, later, later, 'Report'] },
    });
    expect(saved.nextActionTruncation?.steps).toEqual([{ step: 2, originalChars: later.length }]);
    expect(saved.continuation?.nextActions).toEqual([prefix, prefix, 'Report']);
    setupMockAccessor([
      makeSession({
        status: 'ended',
        endedAt: '2026-12-23T12:00:00Z',
        ...(source === 'primary'
          ? { handoffJson: JSON.stringify(saved) }
          : {
              handoffJson: JSON.stringify({ note: 'Keep the primary note' }),
              debriefJson: JSON.stringify({ handoff: saved }),
            }),
      }),
    ]);
    const [row] = (await getProjectHandoff('/fake/project')).workstreams;
    if (source === 'debrief') expect(row?.note).toBe('Keep the primary note');
    expect(row?.continuation?.nextActions).toEqual([prefix, prefix, 'Report']);
    expect(row?.nextActionTruncation).toEqual(saved.nextActionTruncation);
  });

  it('scopes tasks to epicId and its descendants', async () => {
    const session = makeSession({
      scope: { type: 'epic', epicId: 'T100' },
    });
    setupMockAccessor([session]);

    const handoff = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
    });

    // T100 has children T101, T102 and grandchild T103 — all in scope.
    // computeNextSuggested includes non-done/completed/archived/cancelled tasks,
    // sorted by priority and limited to top 3.
    // In scope: T100 (active, high), T101 (pending, medium), T102 (blocked, medium), T103 (pending, low)
    // Top 3 by priority: T100, T101, T102 — T103 is cut by the limit.
    expect(handoff.nextSuggested).toContain('T100');
    expect(handoff.nextSuggested).toContain('T101');
    // Out-of-scope tasks must never appear
    expect(handoff.nextSuggested).not.toContain('T200');
    expect(handoff.nextSuggested).not.toContain('T300');

    // openBlockers should include T102 (blocked, in scope) but not anything outside
    expect(handoff.openBlockers).toContain('T102');

    // openBugs: T300 is a bug but outside scope
    expect(handoff.openBugs).not.toContain('T300');
  });

  it('scopes tasks to rootTaskId when epicId is absent', async () => {
    const session = makeSession({
      scope: { type: 'epic', rootTaskId: 'T100' },
    });
    // Remove epicId to ensure rootTaskId is the only key
    delete (session.scope as unknown as Record<string, unknown>).epicId;

    setupMockAccessor([session]);

    const handoff = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
    });

    // rootTaskId=T100 should still scope correctly
    expect(handoff.nextSuggested).toEqual(expect.arrayContaining(['T101']));
    expect(handoff.nextSuggested).not.toContain('T200');
    expect(handoff.openBlockers).toContain('T102');
  });

  it('rootTaskId takes precedence when both epicId and rootTaskId are present', async () => {
    // Session has epicId=T200 but rootTaskId=T100 — rootTaskId wins
    const session = makeSession({
      scope: { type: 'epic', epicId: 'T200', rootTaskId: 'T100' },
    });
    setupMockAccessor([session]);

    const handoff = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
    });

    // rootTaskId=T100 takes precedence, so descendants of T100 should be in scope
    expect(handoff.nextSuggested).toEqual(expect.arrayContaining(['T101']));
    expect(handoff.nextSuggested).not.toContain('T200');
    expect(handoff.openBlockers).toContain('T102');
  });

  it('global scope includes all tasks', async () => {
    const session = makeSession({
      scope: { type: 'global' },
    });
    setupMockAccessor([session]);

    const handoff = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
    });

    // Global scope includes ALL tasks. nextSuggested is top 3 by priority.
    // High priority: T100 (active, high), T300 (active, high)
    // Medium priority: T101, T102, T200
    // Low priority: T103
    // Top 3: T100, T300, and one of the medium-priority tasks (T101 by array order)
    expect(handoff.nextSuggested).toContain('T100');
    expect(handoff.nextSuggested).toContain('T300');
    expect(handoff.nextSuggested).toHaveLength(3);

    // T102 is blocked — should be in openBlockers
    expect(handoff.openBlockers).toContain('T102');

    // T300 is a bug — should be in openBugs
    expect(handoff.openBugs).toContain('T300');
  });

  it('falls back to global when epic scope has no rootTaskId or epicId', async () => {
    const session = makeSession({
      scope: { type: 'epic' },
    });
    // Remove both epicId and rootTaskId
    delete (session.scope as unknown as Record<string, unknown>).epicId;
    delete (session.scope as unknown as Record<string, unknown>).rootTaskId;

    setupMockAccessor([session]);

    const handoff = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
    });

    // Should fall back to global — all tasks in scope.
    // Verify out-of-hierarchy tasks are now included (T300 is a bug and active).
    expect(handoff.openBugs).toContain('T300');
    // T102 is blocked in the full set
    expect(handoff.openBlockers).toContain('T102');
    // nextSuggested should include tasks from the full set
    expect(handoff.nextSuggested.length).toBeGreaterThan(0);
  });

  it('includes explicitTaskIds in scope set', async () => {
    const session = makeSession({
      scope: { type: 'epic', epicId: 'T100' },
    });
    // Add explicitTaskIds via runtime-safe cast (matches handoff.ts pattern)
    (session.scope as unknown as Record<string, unknown>).explicitTaskIds = ['T200', 'T300'];

    setupMockAccessor([session]);

    const handoff = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
    });

    // T200 and T300 are outside T100's hierarchy but included via explicitTaskIds.
    // T300 is a bug and active — should appear in openBugs (proves it's in scope).
    expect(handoff.openBugs).toContain('T300');

    // The scope now includes T100 hierarchy + T200 + T300.
    // Without explicitTaskIds, T200 and T300 would NOT be in scope.
    // nextSuggested top-3 by priority: T100(high), T300(high), then a medium task.
    // The key assertion: T300 is in scope (via explicitTaskIds) and appears in bugs.
    // Also verify T200 is in scope by checking it could appear in suggestions
    // (it has medium priority, so it may or may not be in top 3).
    // Instead, verify the total scope indirectly: openBlockers should still have T102.
    expect(handoff.openBlockers).toContain('T102');
    // And nextSuggested should have tasks from both the hierarchy and explicit set
    expect(handoff.nextSuggested.length).toBeGreaterThan(0);
    expect(handoff.nextSuggested).toContain('T100');
  });

  it('applies human overrides to handoff', async () => {
    const session = makeSession({
      scope: { type: 'global' },
    });
    setupMockAccessor([session]);

    const handoff = await computeHandoff('/fake/project', {
      sessionId: 'session-test-1',
      note: 'Remember to check T200',
      nextAction: 'Start with T101',
    });

    expect(handoff.note).toBe('Remember to check T200');
    expect(handoff.nextAction).toBe('Start with T101');
  });

  it('throws when session not found', async () => {
    setupMockAccessor([]);

    await expect(
      computeHandoff('/fake/project', { sessionId: 'session-nonexistent' }),
    ).rejects.toThrow(/not found/);
  });
});

// ---------------------------------------------------------------------------
// getLastHandoff tests
// ---------------------------------------------------------------------------

describe('shared task handoff (T14961)', () => {
  function writer(id: string, minute: number, agentHandle: string | null, note: string) {
    return makeSession({
      id,
      agentHandle,
      agentIdentifier: agentHandle ? 'same-provider' : null,
      status: 'ended',
      scope: { type: 'global' },
      endedAt: new Date(Date.UTC(2026, 1, 1, 0, minute)).toISOString(),
      handoffJson: JSON.stringify({
        lastTask: 'T100',
        note,
        nextSuggested: ['T102'],
        ...(id === 'hold' && {
          continuation: { blockers: ['Await consent'], nextActions: ['Check the queue'] },
        }),
      }),
    });
  }

  it.each([
    true,
    false,
  ])('retains independent writers with worker last = %s', async (workerLast) => {
    setupMockAccessor([
      { ...writer('old', 1, 'blue', 'retired revision'), id: 'hold' },
      writer('hold', workerLast ? 2 : 3, 'blue', 'current revision'),
      writer('other', workerLast ? 3 : 2, 'red', 'formatting done'),
    ]);
    const handoff = await getProjectHandoff('/fake/project');
    const ids = workerLast ? ['other', 'hold'] : ['hold', 'other'];
    expect(handoff.workstreams.map((w) => w.sessionId)).toEqual(ids);
    expect(handoff.workstreams.map((w) => w.key)).toEqual(['task:T100', `session:${ids[1]}`]);
    expect(handoff.workstreams.find((w) => w.sessionId === 'hold')).toMatchObject({
      lastTask: 'T100',
      agent: 'same-provider',
      note: 'current revision',
      nextAction: 'Check the queue',
      actionPrStatus: 'unknown',
      continuation: { blockers: ['Await consent'] },
    });
    expect(handoff.nextSuggested).toEqual(['T102']);
    expect(handoff.truncated).toBe(false);
    const rendered = renderBriefing({ projectHandoff: handoff }, false);
    expect(rendered).toContain('current revision');
    expect(rendered).toContain('Await consent');
    expect(rendered).toContain('Check the queue');
    expect(rendered).not.toContain('retired revision');
    expect(rendered).not.toContain('truncated');
  });

  it('does not discard a hold when attribution is absent or mistake it for a claim', async () => {
    setupMockAccessor([writer('hold', 1, null, ''), writer('other', 2, null, '')]);
    const handoff = await getProjectHandoff('/fake/project');
    expect(handoff.workstreams.map((w) => w.sessionId)).toEqual(['other', 'hold']);
    expect(handoff.workstreams[1]?.agent).toBeNull();
  });

  it('keeps the older hold after skipping a note under an anonymous head', async () => {
    setupMockAccessor([
      writer('hold', 1, 'blue', 'pending review'),
      writer('third', 2, 'red', 'plain snapshot'),
      writer('prior', 3, 'blue', 'plain snapshot'),
      writer('anonymous', 4, null, 'newest'),
    ]);
    const { workstreams } = await getProjectHandoff('/fake/project');
    expect(workstreams.map((w) => w.sessionId)).toEqual(['anonymous', 'hold']);
    expect(workstreams[1]?.continuation?.blockers).toEqual(['Await consent']);
  });

  it('treats matching handles and scope chronology as provenance only', async () => {
    setupMockAccessor([
      writer('hold', 1, 'blue', 'pending review'),
      { ...writer('worker', 2, 'blue', 'formatting done'), previousSessionId: 'hold' },
    ]);
    const { workstreams } = await getProjectHandoff('/fake/project');
    expect(workstreams.map((w) => w.sessionId)).toEqual(['worker', 'hold']);
    expect(workstreams.map((w) => w.agent)).toEqual(['same-provider', 'same-provider']);
    expect(workstreams[1]?.continuation?.blockers).toEqual(['Await consent']);
  });

  it('ignores a stale revision of the same session when handles are unavailable', async () => {
    setupMockAccessor([
      { ...writer('hold', 1, null, 'old'), agentIdentifier: 'blue' },
      { ...writer('other', 2, null, 'worker'), agentIdentifier: 'red' },
      { ...writer('latest', 3, null, 'hold cleared'), id: 'hold', agentIdentifier: 'blue' },
    ]);
    const handoff = await getProjectHandoff('/fake/project');
    expect(handoff.workstreams.map((w) => w.agent)).toEqual(['blue', 'red']);
    expect(renderBriefing({ projectHandoff: handoff }, false)).not.toContain('Await consent');
  });

  it('summarizes the empty Axiom window and still warns about missing history', () => {
    const workstreams = Array.from({ length: 20 }, (_, i) => ({ key: `session:empty-${i}` }));
    const rendered = renderBriefing({ projectHandoff: { workstreams, truncated: true } }, false);
    expect(rendered).toContain('Snapshots without recorded work  20');
    expect(rendered).not.toContain('session:empty-');
    expect(rendered).toContain('truncated');
  });

  it('points to omitted handoffs in a budgeted briefing', () => {
    const data = {
      _withheldFetch: {
        projectHandoff: 'cleo briefing inject --section projectHandoff --scope=global --full',
      },
    };
    expect(renderBriefing(data, false)).toContain(data._withheldFetch.projectHandoff);
    expect(renderBriefing(data, true)).toBe('');
  });

  it('keeps the newest entry for a scoped epic', async () => {
    setupMockAccessor(
      [writer('first', 1, 'blue', 'prior'), writer('other', 2, 'red', 'current')].map((row) => ({
        ...row,
        scope: { type: 'epic' as const, epicId: 'T100' },
      })),
    );
    const handoff = await getProjectHandoff('/fake/project');
    expect(handoff.workstreams.map((w) => w.key)).toEqual(['epic:T100']);
    expect(handoff.workstreams[0]?.note).toBe('current');
  });

  it('bounds independent writers and labels partial history without changing quiet output', async () => {
    setupMockAccessor([
      writer('hold', 0, 'blue', 'older map'),
      ...Array.from({ length: 20 }, (_, i) => writer(`s${i}`, i + 1, `w${i}`, 'done')),
    ]);
    const projectHandoff = await getProjectHandoff('/fake/project');
    expect(projectHandoff.sessionsRead).toBe(21);
    expect(projectHandoff.workstreams).toHaveLength(20);
    expect(projectHandoff.truncated).toBe(true);
    expect(selectHandoffWorkstreams(projectHandoff.workstreams, 1, 'resume')[0]?.sessionId).toBe(
      'hold',
    );
    const data = { projectHandoff, nextTasks: [{ id: 'T102' }] };
    const rendered = renderBriefing(data, false);
    expect(rendered).toContain('Project Handoff');
    expect(rendered).toContain('truncated');
    expect(rendered).toContain('Await consent');
    expect(renderBriefing(data, true)).toBe('T102');
  });
});

it('keeps a blocker-only continuation ahead of newer empty snapshots (T15403)', async () => {
  const rows = Array.from({ length: 21 }, (_, i) =>
    makeSession({
      id: 'session-' + i,
      status: 'ended',
      scope: { type: 'global' },
      endedAt: new Date(Date.UTC(2026, 1, 1, 12, i)).toISOString(),
      handoffJson: JSON.stringify({
        openBlockers: ['T102'],
        ...(i === 0 && {
          continuation: {
            blockers: [' Wait for the review ', 'Wait for the review'],
            refs: ['D123'],
          },
        }),
      }),
    }),
  );
  setupMockAccessor(rows);
  const result = await getProjectHandoff('/fake/project');
  expect(result.openBlockers).toEqual(['T102']);
  expect(result.workstreams).toHaveLength(20);
  expect(result.workstreams[0]).not.toHaveProperty('continuation');
  const preview = selectHandoffWorkstreams(result.workstreams, 1, 'resume');
  expect(preview).toMatchObject([
    {
      sessionId: 'session-0',
      openBlockers: ['T102'],
      continuation: { blockers: ['Wait for the review'], refs: ['D123'] },
    },
  ]);
});

it('keeps an older blocker and a later worker on the actual bounded recovery route', async () => {
  const ended = (id: string, minute: number, data: object) =>
    makeSession({
      id,
      status: 'ended',
      scope: { type: 'global' },
      endedAt: new Date(Date.UTC(2026, 1, 1, 12, minute)).toISOString(),
      handoffJson: JSON.stringify(data),
    });
  const earlier = ended('older', 0, { note: 'Primary note' });
  earlier.debriefJson = JSON.stringify({
    handoff: { note: 'stale', continuation: { blockers: ['Wait for CI'], refs: ['D123'] } },
  });
  const worker = ended('worker', 1, { note: 'Other work', nextAction: 'Review changes' });
  const noise = Array.from({ length: 20 }, (_, i) =>
    ended('snapshot-' + i, i + 2, { openBlockers: Array(92).fill('T102') }),
  );
  setupMockAccessor([
    earlier,
    worker,
    ...noise,
    ended('big', 23, { note: '界'.repeat(9000), continuation: { refs: ['D456'] } }),
  ]);
  const read = await readBriefingRecoverySection('/fake/project', 'projectHandoff');
  expect(read.truncated).toBe(true);
  expect(Buffer.byteLength(read.content ?? '')).toBeLessThanOrEqual(8000);
  const preview = JSON.parse(read.content ?? '');
  expect(preview._capped.fullView).toBe(read.full);
  expect(preview.workstreams).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        sessionId: 'older',
        note: 'Primary note',
        continuation: expect.objectContaining({ blockers: ['Wait for CI'], refs: ['D123'] }),
      }),
      expect.objectContaining({
        sessionId: 'worker',
        note: 'Other work',
        nextAction: 'Review changes',
      }),
      expect.objectContaining({
        sessionId: 'big',
        continuation: expect.objectContaining({ refs: ['D456'] }),
      }),
    ]),
  );
  const full = await readBriefingRecoverySection('/fake/project', 'projectHandoff', { full: true });
  expect(JSON.parse(full.content ?? '').workstreams[0].note).toHaveLength(9000);
});

describe('getLastHandoff', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null when no sessions exist', async () => {
    setupMockAccessor([]);

    const result = await getLastHandoff('/fake/project');
    expect(result).toBeNull();
  });

  it('returns null when no ended sessions have handoff data', async () => {
    const session = makeSession({
      status: 'ended',
      endedAt: '2026-02-01T12:00:00Z',
    });
    // No handoffJson set
    setupMockAccessor([session]);

    const result = await getLastHandoff('/fake/project');
    expect(result).toBeNull();
  });

  it('T15478 never replays PR status in a stored handoff or legacy debrief', async () => {
    const handoff = { nextAction: 'Merge #3277', actionPrStatus: 'verified-open' };
    for (const data of [
      { handoffJson: JSON.stringify(handoff) },
      { debriefJson: JSON.stringify({ handoff }) },
    ]) {
      setupMockAccessor([
        makeSession({ status: 'ended', endedAt: '2026-12-22T08:03:00Z', ...data }),
      ]);
      expect((await getLastHandoff('/fake/project'))?.handoff).toMatchObject({
        nextAction: 'Merge #3277',
        actionPrStatus: 'unknown',
      });
    }
  });

  it('returns handoff from most recent ended session', async () => {
    const handoffData = {
      lastTask: 'T101',
      tasksCompleted: ['T103'],
      tasksCreated: [],
      decisionsRecorded: 0,
      nextSuggested: ['T101'],
      openBlockers: [],
      openBugs: [],
    };

    const older = makeSession({
      id: 'session-old',
      status: 'ended',
      endedAt: '2026-02-01T10:00:00Z',
      handoffJson: JSON.stringify({ ...handoffData, lastTask: 'T200' }),
    });
    const newer = makeSession({
      id: 'session-new',
      status: 'ended',
      endedAt: '2026-02-01T14:00:00Z',
      handoffJson: JSON.stringify(handoffData),
    });

    setupMockAccessor([older, newer]);

    const result = await getLastHandoff('/fake/project');
    expect(result).not.toBeNull();
    expect(result!.sessionId).toBe('session-new');
    expect(result!.handoff.lastTask).toBe('T101');
  });

  it('filters by epic scope matching rootTaskId', async () => {
    const handoffA = {
      lastTask: 'T101',
      tasksCompleted: [],
      tasksCreated: [],
      decisionsRecorded: 0,
      nextSuggested: [],
      openBlockers: [],
      openBugs: [],
    };
    const handoffB = { ...handoffA, lastTask: 'T200' };

    const sessionA = makeSession({
      id: 'session-epic-a',
      status: 'ended',
      scope: { type: 'epic', epicId: 'T100', rootTaskId: 'T100' },
      endedAt: '2026-02-01T12:00:00Z',
      handoffJson: JSON.stringify(handoffA),
    });
    const sessionB = makeSession({
      id: 'session-epic-b',
      status: 'ended',
      scope: { type: 'epic', epicId: 'T500', rootTaskId: 'T500' },
      endedAt: '2026-02-01T14:00:00Z',
      handoffJson: JSON.stringify(handoffB),
    });

    setupMockAccessor([sessionA, sessionB]);

    // Filter by epicId=T100 — should return sessionA
    const result = await getLastHandoff('/fake/project', {
      type: 'epic',
      epicId: 'T100',
    });
    expect(result).not.toBeNull();
    expect(result!.sessionId).toBe('session-epic-a');
    expect(result!.handoff.lastTask).toBe('T101');
  });

  it('matches rootTaskId when scope only has rootTaskId (no epicId)', async () => {
    const handoffData = {
      lastTask: 'T101',
      tasksCompleted: [],
      tasksCreated: [],
      decisionsRecorded: 0,
      nextSuggested: [],
      openBlockers: [],
      openBugs: [],
    };

    const session = makeSession({
      id: 'session-root-only',
      status: 'ended',
      scope: { type: 'epic', rootTaskId: 'T100' },
      endedAt: '2026-02-01T12:00:00Z',
      handoffJson: JSON.stringify(handoffData),
    });
    // Remove epicId to simulate engine-layer session
    delete (session.scope as unknown as Record<string, unknown>).epicId;

    setupMockAccessor([session]);

    const result = await getLastHandoff('/fake/project', {
      type: 'epic',
      epicId: 'T100',
    });
    expect(result).not.toBeNull();
    expect(result!.sessionId).toBe('session-root-only');
  });

  it('filters by global scope', async () => {
    const handoffData = {
      lastTask: null,
      tasksCompleted: [],
      tasksCreated: [],
      decisionsRecorded: 0,
      nextSuggested: [],
      openBlockers: [],
      openBugs: [],
    };

    const epicSession = makeSession({
      id: 'session-epic',
      status: 'ended',
      scope: { type: 'epic', epicId: 'T100' },
      endedAt: '2026-02-01T14:00:00Z',
      handoffJson: JSON.stringify(handoffData),
    });
    const globalSession = makeSession({
      id: 'session-global',
      status: 'ended',
      scope: { type: 'global' },
      endedAt: '2026-02-01T12:00:00Z',
      handoffJson: JSON.stringify(handoffData),
    });

    setupMockAccessor([epicSession, globalSession]);

    const result = await getLastHandoff('/fake/project', { type: 'global' });
    expect(result).not.toBeNull();
    expect(result!.sessionId).toBe('session-global');
  });

  it('skips sessions with malformed handoffJson', async () => {
    const validHandoff = {
      lastTask: 'T101',
      tasksCompleted: [],
      tasksCreated: [],
      decisionsRecorded: 0,
      nextSuggested: [],
      openBlockers: [],
      openBugs: [],
    };

    const malformed = makeSession({
      id: 'session-bad',
      status: 'ended',
      endedAt: '2026-02-01T14:00:00Z',
      handoffJson: '{invalid json',
    });
    const valid = makeSession({
      id: 'session-good',
      status: 'ended',
      endedAt: '2026-02-01T12:00:00Z',
      handoffJson: JSON.stringify(validHandoff),
    });

    setupMockAccessor([malformed, valid]);

    const result = await getLastHandoff('/fake/project');
    expect(result).not.toBeNull();
    expect(result!.sessionId).toBe('session-good');
  });

  it('T15618: debriefForStorage and computeHandoff(includeKnowledgeCoverage: false) omit knowledgeCoverage', async () => {
    const session = makeSession({ id: 'session-lean', status: 'active' });
    setupMockAccessor([session]);

    const leanHandoff = await computeHandoff('/fake/project', {
      sessionId: 'session-lean',
      note: 'clean end',
      includeKnowledgeCoverage: false,
    });
    expect('knowledgeCoverage' in leanHandoff).toBe(false);
    expect(leanHandoff.note).toBe('clean end');

    const bloated = {
      ...leanHandoff,
      knowledgeCoverage: {
        status: 'stale' as const,
        projectId: 'proj-1',
        assessedRevision: 'abc',
        indexedRevision: 'def',
        assessedAt: '2026-12-23T00:00:00.000Z',
        reasons: Array.from({ length: 500 }, (_, i) => `file-${i} changed since index`),
        evidence: [],
        limitations: ['Static analysis cannot prove all runtime callers.'],
      },
    };
    const storedHandoff = stripStoredKnowledgeCoverage(bloated);
    expect('knowledgeCoverage' in storedHandoff).toBe(false);
    const storedDebrief = debriefForStorage({
      handoff: bloated,
      sessionId: 'session-lean',
      agentIdentifier: null,
      startedAt: '2026-12-23T00:00:00.000Z',
      endedAt: '2026-12-23T00:05:00.000Z',
      durationMinutes: 5,
      decisions: [],
      gitState: null,
      chainPosition: 1,
      chainLength: 1,
    });
    expect('knowledgeCoverage' in storedDebrief.handoff).toBe(false);
    expect(storedDebrief.handoff.note).toBe('clean end');
    expect(JSON.stringify(storedDebrief).length).toBeLessThan(JSON.stringify(bloated).length / 10);
  });

  it('T15618: legacy debriefJson rows carrying a full knowledgeCoverage payload still parse cleanly', async () => {
    const legacyCoverage = {
      status: 'partial' as const,
      projectId: 'proj-legacy',
      assessedRevision: 'aaa',
      indexedRevision: 'bbb',
      assessedAt: '2026-12-20T00:00:00.000Z',
      reasons: ['src/a.ts modified', 'src/b.ts modified'],
      evidence: [],
      limitations: ['Static analysis cannot prove all runtime callers.'],
    };
    const legacyDebrief = {
      sessionId: 'session-legacy',
      agentIdentifier: 'agent-1',
      startedAt: '2026-12-20T00:00:00.000Z',
      endedAt: '2026-12-20T01:00:00.000Z',
      durationMinutes: 60,
      decisions: [],
      gitState: null,
      chainPosition: 1,
      chainLength: 1,
      handoff: {
        knowledgeCoverage: legacyCoverage,
        lastTask: 'T999',
        tasksCompleted: ['T998'],
        tasksCreated: [],
        decisionsRecorded: 0,
        nextSuggested: ['T999'],
        openBlockers: [],
        openBugs: [],
        note: 'legacy debrief note',
        noteChars: 19,
        nextAction: null,
        nextActionChars: 0,
        continuation: null,
      },
    };
    const raw = JSON.stringify(legacyDebrief);
    const parsed = parseHistoricalDebrief(raw);
    expect(parsed.handoff.knowledgeCoverage).toEqual(legacyCoverage);
    expect(parsed.handoff.note).toBe('legacy debrief note');

    const legacySession = makeSession({
      id: 'session-legacy',
      status: 'ended',
      endedAt: '2026-12-20T01:00:00.000Z',
      debriefJson: raw,
    });
    expect(readDebriefHandoff(legacySession)?.knowledgeCoverage).toEqual(legacyCoverage);

    setupMockAccessor([legacySession]);
    const last = await getLastHandoff('/fake/project');
    expect(last?.sessionId).toBe('session-legacy');
    expect(last?.handoff.knowledgeCoverage).toEqual(legacyCoverage);
    expect(last?.handoff.note).toBe('legacy debrief note');
  });
});
