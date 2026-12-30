/**
 * A truncated `cleo briefing` names the inject command for each withheld
 * recovery section in `_withheldFetch` (T15051).
 *
 * @task T15051
 */

import { describe, expect, it } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createBudgetEnforcement } from '../budget-enforcement.js';

it.each([
  false,
  true,
])('T14956 points back to actual hidden alerts on a capped briefing, start=%s', async (start) => {
  const request = { ...briefingRequest(), params: { scope: 'epic:T41' } };
  if (start) Object.assign(request, { gateway: 'mutate', operation: 'start' });
  const run = async (alerts: object[]) => {
    const briefing = {
      lastSession: null,
      resume: { ready: ['T1'], projectAnchors: { roots: [{ reference: { id: 'T1' } }] } },
      stuckAgents: alerts,
      ...Object.fromEntries(Array.from({ length: 1500 }, (_, i) => ['z' + i, i])),
    };
    const response = await createBudgetEnforcement()(request, async () => ({
      success: true,
      meta: { ...meta, gateway: request.gateway, operation: request.operation },
      data: start ? { id: 's', briefing } : briefing,
    }));
    expect(response.success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(response.data))).toBeLessThanOrEqual(8192);
    const data = response.data as Record<string, unknown>;
    return start ? data['briefing'] : data;
  };
  expect(await run([{ name: 'worker', failedWakes: 2 }])).toHaveProperty(
    '_withheldFetch.stuckAgents',
    'cleo briefing --field /data/stuckAgents --scope=epic:T41',
  );
  expect(await run([])).not.toHaveProperty('_withheldFetch.stuckAgents');
});

function briefingRequest(scope?: string): DispatchRequest {
  return {
    gateway: 'query',
    domain: 'session',
    operation: 'briefing.show',
    params: { _budget: 200, _budgetMode: 'truncate', ...(scope ? { scope } : {}) },
    source: 'cli',
    requestId: 'req-t15051',
  };
}

const meta: DispatchResponse['meta'] = {
  gateway: 'query',
  domain: 'session',
  operation: 'briefing.show',
  source: 'cli',
  requestId: 'req-t15051',
  timestamp: '2026-12-17T00:00:00.000Z',
  duration_ms: 0,
};

describe('briefing _withheldFetch (T15051)', () => {
  it('maps each withheld recovery section to its inject command', async () => {
    const response = await createBudgetEnforcement()(briefingRequest(), async () => ({
      success: true,
      meta,
      data: {
        warnings: [],
        projectHandoff: { note: 'h'.repeat(4000) },
        lastSession: { note: 'l'.repeat(4000) },
      },
    }));
    expect(response.success).toBe(true);
    expect(response.data).toMatchObject({
      _withheld: { projectHandoff: expect.any(Number), lastSession: expect.any(Number) },
      _withheldFetch: {
        projectHandoff: 'cleo briefing inject --section projectHandoff',
        lastSession: 'cleo briefing inject --section lastSession',
      },
    });
  });

  it('repeats the briefing scope in each command', async () => {
    const response = await createBudgetEnforcement()(briefingRequest('epic:T1'), async () => ({
      success: true,
      meta,
      data: {
        warnings: [],
        lastSession: { note: 'l'.repeat(4000) },
        lessons: [{ rule: 'x'.repeat(4000) }],
      },
    }));
    expect(response.data).toMatchObject({
      _withheldFetch: {
        lastSession: 'cleo briefing inject --section lastSession --scope epic:T1',
        lessons: 'cleo briefing --field /data/lessons --scope=epic:T1',
      },
    });
  });

  it('names the section the envelope byte cap shortened (T15046 path)', async () => {
    const request = briefingRequest();
    request.params = {};
    // ~3000 tokens: under the briefing token budget, over the 8192-byte cap.
    const response = await createBudgetEnforcement()(request, async () => ({
      success: true,
      meta,
      data: { warnings: [], projectHandoff: { note: 'h'.repeat(12_000) } },
    }));
    expect(response.data).toMatchObject({
      _capped: { trimmed: expect.arrayContaining(['/projectHandoff/note']) },
      _withheldFetch: { projectHandoff: 'cleo briefing inject --section projectHandoff' },
    });
  });
});

it.each([
  'preview',
  'fallback',
])('T15942 keeps derived recovery on a default briefing (%s)', async (mode) => {
  const read = 'cleo session board --lead --crash-checkpoint';
  const text = 'Derived from local records, unconfirmed. No saved lead action.';
  const ownerWait =
    mode === 'fallback'
      ? { state: 'unknown', read }
      : {
          state: 'pending',
          provider: 'codex',
          sessionId: 'ses_lead',
          since: meta.timestamp,
          count: 1,
        };
  const standingHolds = {
    total: 1,
    notes: [{ taskId: 'T10', beforeNote: 2, text: 'STOP until the owner replies.' }],
    check: 'Read the task note before acting.',
  };
  const essential = {
    projectAnchors: { roots: [{ reference: { id: 'T10' } }], standingHolds },
    totals: { all: 127 },
    open: { active: 3 },
    next: 'cleo resume',
  };
  const leadCheckpoint = {
    ownerWait,
    at: null,
    minutes: null,
    text,
    freshness: 'unknown',
    externalAt: null,
    externalMinutes: null,
    externalText: null,
    recovery:
      mode === 'fallback'
        ? { read }
        : {
            read,
            intent: null,
            mail: Array.from({ length: 3 }, () => ({ subject: 'notice'.repeat(600) })),
          },
  };
  const result = await createBudgetEnforcement()(
    { ...briefingRequest(), params: {} },
    async () => ({
      success: true,
      meta: { ...meta },
      data: {
        lastSession: null,
        resume: { ...essential, leadCheckpoint },
        ...(mode === 'fallback' &&
          Object.fromEntries(Array.from({ length: 1500 }, (_, i) => ['z' + i, i]))),
      },
    }),
  );
  expect(result.success).toBe(true);
  expect(result.meta['_budgetEnforcement']).toMatchObject({ budget: 4000, withinBudget: true });
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(8192);
  if (mode === 'fallback') expect(result.data).toHaveProperty('_capped.trimmed', ['/']);
  expect(result.data).toMatchObject({
    resume: {
      ...essential,
      leadCheckpoint: { ownerWait, text, freshness: 'unknown', recovery: { read } },
    },
    _truncated: true,
    _withheldFetch: { resume: 'cleo briefing inject --section resume' },
  });
});

it('keeps a cold project entry point through both real caps, including fetch metadata (T15163)', async () => {
  const anchorInput = {
    projectAnchors: {
      status: 'valid',
      projectRoot: '/project',
      file: '/project/.cleo/project.json',
      expectedProjectId: 'p',
      projectId: 'p',
      sha256: 'f'.repeat(64),
      authority: 'unassessed',
      conflicts: 'unassessed',
      roots: [
        {
          reference: { kind: 'task', id: 'T10' },
          status: 'resolved',
          task: {
            id: 'T10',
            liveness: 'unknown',
            title: '根'.repeat(17000),
            linkedPrs: [
              {
                prNumber: 5,
                headSha: 'head',
                refreshedAt: 'now',
                staleVerdictCount: 1,
                verdicts: [{ stale: true }],
              },
            ],
          },
        },
      ],
      index: {
        status: 'mismatched',
        reference: { kind: 'document', slug: 'project-index', sha256: 'a'.repeat(64) },
        document: { slug: 'project-index', sha256: 'b'.repeat(64), contentVerified: false },
      },
      continuation: { reference: { kind: 'task', id: 'T11' }, status: 'missing', reason: 'gone' },
      source: {
        reference: { kind: 'decision', id: 'D12' },
        status: 'unavailable',
        reason: '?'.repeat(12000),
      },
    },
    ready: Array.from({ length: 2000 }, (_, i) => 'T' + i),
    waitingOn: { pr: { total: 2000, ids: Array.from({ length: 2000 }, (_, i) => 'T' + i) } },
    respawn: Array.from({ length: 2000 }, (_, i) => 'T' + i),
    totals: { all: 8000 },
    open: { active: 33, ready: 2000 },
    next: 'cleo resume',
  };
  const spec = {
    gateway: 'query' as const,
    domain: 'session' as const,
    operation: 'briefing.show',
    source: 'cli' as const,
    requestId: 'budget-test',
  };
  const note = 'history'.repeat(20000);
  const result = await createBudgetEnforcement()(
    { ...spec, params: { scope: 'global' } },
    async () => ({
      success: true,
      meta: { ...spec, timestamp: new Date().toISOString(), duration_ms: 0 },
      data: {
        lastSession: { handoff: { note, nextAction: 'Check queue' } },
        lessons: [
          { id: 'O-1', rule: 'Hold', _next: { fetch: 'cleo memory fetch O-1' } },
          { rule: note },
        ],
        currentGuidance: [{ id: 'D1', title: 'Pause' }, { title: note }],
        unownedClaims: { items: [{ taskId: 'T2', spawn: null }] },
        warnings: [note],
        resume: anchorInput,
        knowledgeCoverage: { note },
        projectHandoff: { note },
        memoryContext: { note },
      },
    }),
  );
  expect(result.success).toBe(true);
  expect(result.data).toMatchObject({
    resume: {
      open: anchorInput.open,
      ready: anchorInput.ready.slice(0, 10),
      next: 'cleo resume',
      totals: { all: 8000 },
      projectAnchors: {
        roots: [{ reference: { id: 'T10' }, task: { liveness: 'unknown' } }],
        index: anchorInput.projectAnchors.index,
        continuation: anchorInput.projectAnchors.continuation,
        authority: 'unassessed',
      },
    },
    lastSession: {
      handoff: { note: expect.stringMatching(/^history/), nextAction: 'Check queue' },
    },
    lessons: [{ id: 'O-1', rule: 'Hold', _next: { fetch: 'cleo memory fetch O-1' } }],
    currentGuidance: [{ id: 'D1', title: 'Pause' }],
    unownedClaims: { items: [{ taskId: 'T2', spawn: null }] },
    _withheldFetch: {
      resume: 'cleo briefing inject --section resume --scope global',
      lastSession: 'cleo briefing inject --section lastSession --scope global',
      lessons: 'cleo briefing --field /data/lessons --scope=global',
      currentGuidance: 'cleo briefing --field /data/currentGuidance --scope=global',
    },
  });
  expect(result.meta['_budgetEnforcement']).toMatchObject({
    budget: 4000,
    withinBudget: true,
    truncated: true,
  });
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(8192);
});

it('T16411: keeps the session notes through both caps without a board or a handoff', async () => {
  const sessionNotes = { authority: 'historical', writtenBy: 'agent', notes: ['Hold the merge'] };
  const result = await createBudgetEnforcement()(
    { ...briefingRequest(), params: {} },
    async () => ({
      success: true,
      meta,
      data: { lastSession: null, sessionNotes, nextTasks: ['x'.repeat(50_000)] },
    }),
  );
  expect(result.data).toMatchObject({ sessionNotes, _capped: { capBytes: 8192 } });
});

it('keeps the handoff through both caps when the board is unavailable (T15369)', async () => {
  const request = briefingRequest();
  request.params = {};
  const continuation = { nextActions: ['Check queue'], blockers: ['Wait for review'] };
  const result = await createBudgetEnforcement()(request, async () => ({
    success: true,
    meta,
    data: {
      knowledgeCoverage: { reasons: ['x'.repeat(50000)] },
      lastSession: { handoff: { note: 'Lead checkpoint', continuation } },
      warnings: ['Resume board unavailable'],
    },
  }));
  expect(result.data).toMatchObject({
    lastSession: { handoff: { note: 'Lead checkpoint', continuation } },
    warnings: ['Resume board unavailable'],
  });
  expect(result.data).not.toHaveProperty('resume');
  for (const key of ['lessons', 'currentGuidance']) {
    expect(result.data).not.toHaveProperty(key);
    expect(result.data).not.toHaveProperty('_withheldFetch.' + key);
  }
});

it.each([
  null,
  { handoff: { note: 'Hold until review' } },
])('keeps scoped memory on a heavy session start with predecessor %j', async (lastSession) => {
  const roots = Array.from({ length: 8 }, (_, i) => ({
    status: 'resolved',
    reference: { kind: 'task', id: 'T' + i },
    task: {
      title: 'x'.repeat(100),
      linkedPrs: [{ headSha: 'a'.repeat(40), verdicts: [{ reason: 'x'.repeat(770) }] }],
    },
  }));
  const jobs = { counts: { held: 1 }, preview: [{ id: 'j1', holdReason: 'Do not restart' }] };
  const scope = 'epic:T4';
  const request = {
    ...briefingRequest(scope),
    gateway: 'mutate' as const,
    operation: 'start',
    params: { scope, briefing: true },
  };
  const lesson = { id: 'O-2', rule: 'Check holds', _next: { fetch: 'cleo memory fetch O-2' } };
  const decision = { id: 'D2', title: 'Owner rule', _next: { fetch: 'cleo memory fetch D2' } };
  const result = await createBudgetEnforcement()(request, async () => ({
    success: true,
    meta: { ...meta, operation: 'start', gateway: 'mutate' },
    data: {
      id: 's1',
      briefing: {
        lastSession,
        resume: {
          projectAnchors: { roots },
          open: { active: 8 },
          totals: { all: 8 },
          registeredJobs: jobs,
        },
        unownedClaims: { items: [{ taskId: 'T2' }] },
        lessons: [lesson, { rule: 'more'.repeat(4000) }],
        currentGuidance: [decision, { title: 'more'.repeat(4000) }],
      },
    },
  }));
  expect(result.data).toMatchObject({
    id: 's1',
    briefing: {
      lastSession,
      unownedClaims: { items: [{ taskId: 'T2' }] },
      resume: {
        projectAnchors: { roots: roots.map(({ status, reference }) => ({ status, reference })) },
        registeredJobs: jobs,
      },
      lessons: [lesson],
      currentGuidance: [decision],
      _withheldFetch: {
        lessons: 'cleo briefing --field /data/lessons --scope=epic:T4',
        currentGuidance: 'cleo briefing --field /data/currentGuidance --scope=epic:T4',
      },
    },
  });
  expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(8192);
});

it('does not advertise absent or empty memory when a token budget drops fields', async () => {
  const result = await createBudgetEnforcement()(briefingRequest(), async () => ({
    success: true,
    meta,
    data: { warnings: [], lastSession: { note: 'l'.repeat(4000) }, currentGuidance: [] },
  }));
  expect(result.data).toHaveProperty('_withheld.currentGuidance', 2);
  for (const key of ['currentGuidance', 'lessons']) {
    expect(result.data).not.toHaveProperty(key);
    expect(result.data).not.toHaveProperty('_withheldFetch.' + key);
  }
});

describe.each([false, true])('earlier blocked handoff with session.start=%s (T15409)', (start) => {
  const lastSession = { endedAt: '2026-12-21T12:02:00Z', handoff: { note: 'Worker stopped' } };
  const worker = {
    sessionId: 'last',
    endedAt: lastSession.endedAt,
    continuation: { blockers: ['Current'] },
  };
  const prior = {
    sessionId: 'earlier',
    endedAt: '2026-12-21T12:01:00Z',
    note: 'Hold this change',
    nextAction: 'Read review',
    continuation: {
      blockers: ['Wait for CI'],
      refs: Array.from({ length: 80 }, (_, i) => 'ref-' + i + 'x'.repeat(110)),
    },
  };
  const size = (data: unknown) => Buffer.byteLength(JSON.stringify(data));
  async function dispatch(briefing: object) {
    const req: DispatchRequest = {
      ...briefingRequest(),
      gateway: start ? 'mutate' : 'query',
      operation: start ? 'start' : 'briefing.show',
      params: { scope: 'epic:T15409' },
    };
    const result = await createBudgetEnforcement()(req, async () => ({
      success: true,
      data: start ? { id: 'fresh', briefing } : briefing,
      meta: { ...meta, gateway: req.gateway, operation: req.operation },
    }));
    expect(result.success).toBe(true);
    const data = result.data as Record<string, unknown>;
    expect(size(data)).toBeLessThanOrEqual(8192);
    const view = start ? data['briefing'] : data;
    expect(view).toMatchObject({
      lastSession,
      _withheldFetch: {
        projectHandoff: 'cleo briefing inject --section projectHandoff --scope epic:T15409',
      },
    });
    return { data, view };
  }

  const ordered = {
    ...prior,
    note: 'Check the current version',
    nextAction: 'Keep the hold',
    actionPrStatus: 'closed',
    continuation: {
      ...prior.continuation,
      blockers: [],
      nextActions: ['Read the queue', 'Keep the hold'],
      changedWork: ['Added the review check'],
    },
  };

  it('T15585 gives a written plan space before repeated anonymous queue snapshots', async () => {
    const snapshot = (id: string) => ({
      key: 'session:' + id,
      sessionId: id,
      endedAt: lastSession.endedAt,
      agent: null,
      lastTask: null,
      nextAction: null,
      note: null,
      nextSuggested: ['T1', 'T2'],
      openBlockers: [],
      tasksCompleted: [],
    });
    const author = {
      ...snapshot('writer'),
      ...ordered,
      continuation: {
        ...ordered.continuation,
        blockers: ['Wait for CI'],
        prHeads: ['#29@abc1234'],
        refs: [],
      },
    };
    const retained = [
      { ...snapshot('reordered'), nextSuggested: ['T2', 'T1'] },
      { ...snapshot('held'), openBlockers: ['T3'] },
      { ...snapshot('done'), tasksCompleted: ['T4'] },
      { ...snapshot('new'), evidence: 'Keep future evidence' },
      { ...snapshot('review'), note: 'Updated review' },
      author,
    ];
    const briefing = {
      lastSession,
      resume: {
        projectAnchors: {},
        open: {},
        totals: {},
        registeredJobs: { preview: [{ hold: '' }] },
      },
      projectHandoff: {
        workstreams: [snapshot('a'), snapshot('b'), snapshot('c'), snapshot('d'), ...retained],
        sessionsRead: retained.length + 4,
        truncated: false,
      },
    };
    briefing.resume.registeredJobs.preview[0]!.hold = 'x'.repeat(8192 - size(briefing) + 1);
    const before = structuredClone(briefing);
    const { view } = await dispatch(briefing);
    expect(view).toMatchObject({ projectHandoff: { workstreams: retained, truncated: true } });
    expect(briefing).toEqual(before);
  });

  it('keeps a complete ordered continuation after a note-only worker, with historical PR evidence', async () => {
    const briefing = { lastSession, projectHandoff: { workstreams: [worker, ordered] } };
    const original = structuredClone(briefing);
    const { view } = await dispatch(briefing);
    expect(view).toMatchObject({
      historicalHandoff: {
        authority: 'historical',
        sessionId: ordered.sessionId,
        endedAt: ordered.endedAt,
        note: ordered.note,
        actionPrStatus: 'closed',
        nextActions: ordered.continuation.nextActions,
        changedWork: ordered.continuation.changedWork,
      },
    });
    expect(briefing).toEqual(original);
  });

  it('T15585 never presents a clipped step as the whole instruction', async () => {
    const { normalizeContinuation } = await import('@cleocode/core/sessions/handoff');
    const instruction = 'a'.repeat(500) + ' only after owner approval';
    const marker = {
      truncated: true,
      step: 1,
      count: 1,
      originalChars: instruction.length,
      limit: 500,
      warning: 'Verify the original before acting',
    };
    for (const blockers of [[], ['Wait for review']]) {
      const continuation = normalizeContinuation({ nextActions: [instruction], blockers })!;
      expect(continuation.nextActions[0]).toHaveLength(500);
      const run = async (nextAction: string, marked: boolean, padding = 0) =>
        dispatch({
          lastSession,
          resume: { registeredJobs: { preview: [{ hold: 'x'.repeat(padding) }] } },
          projectHandoff: {
            workstreams: [
              worker,
              {
                ...prior,
                nextAction,
                ...(marked && { nextActionTruncation: marker }),
                continuation: { ...continuation, refs: prior.continuation.refs },
              },
            ],
          },
        });
      for (const marked of [false, true]) {
        const full = await run(instruction, marked);
        expect(full.view).toHaveProperty('historicalHandoff.nextActions', [instruction]);
        const tight = await run(
          instruction,
          marked,
          8192 - size(full.data) + (blockers.length ? (marked ? 880 : 720) : 200),
        );
        expect(tight.view).not.toHaveProperty('historicalHandoff.nextAction');
        expect(tight.view).not.toHaveProperty('historicalHandoff.nextActions');
        if (blockers.length)
          expect(tight.view).toHaveProperty('historicalHandoff.blockers', blockers);
      }
      const clipped = await run(continuation.nextActions[0]!, true);
      expect(clipped.view).toHaveProperty('historicalHandoff.nextActionTruncation', marker);
      expect(clipped.view).toMatchObject({
        historicalHandoff: {
          authority: 'historical',
          endedAt: prior.endedAt,
          blockers,
          nextActions: [
            expect.stringContaining('[clipped: 500 of ' + instruction.length + ' characters.'),
          ],
        },
      });
      const old = await run('Report', false);
      expect(old.view).toHaveProperty(
        'historicalHandoff.nextActions.0',
        expect.stringContaining('possibly clipped'),
      );
      const second = await dispatch({
        lastSession,
        projectHandoff: {
          workstreams: [
            worker,
            {
              ...prior,
              nextAction: 'Read first',
              nextActionTruncation: { ...marker, step: 2 },
              continuation: {
                ...continuation,
                refs: prior.continuation.refs,
                changedWork: ['Updated the board'],
                nextActions: ['Read first', continuation.nextActions[0]],
              },
            },
          ],
        },
      });
      expect(second.view).toMatchObject({
        historicalHandoff: {
          authority: 'historical',
          endedAt: prior.endedAt,
          note: prior.note,
          blockers,
          nextActions: [
            'Read first',
            expect.stringContaining('[clipped: 500 of ' + instruction.length + ' characters.'),
          ],
          changedWork: ['Updated the board'],
        },
      });
    }
  });

  it.each([
    false,
    true,
  ])('T15615 the capped briefing skips 25 generated plans before an older written plan, generated blocker=%s', async (blocked) => {
    const actions = ['Read the reviews', 'Check release holds'];
    const generated = Array.from({ length: 25 }, (_, i) => ({
      ...prior,
      sessionId: 'automatic' + i,
      endedAt: '2026-12-21T12:01:40Z',
      note: null,
      generatedContinuation: true,
      nextAction: 'continue T925: cleo claim adopt',
      continuation: {
        nextActions: ['continue T925: cleo claim adopt'],
        blockers: blocked ? ['Generated'] : [],
      },
    }));
    const result = await dispatch({
      lastSession,
      projectHandoff: {
        workstreams: [
          worker,
          ...generated,
          {
            ...prior,
            nextAction: actions[0],
            continuation: { ...prior.continuation, nextActions: actions, blockers: [] },
          },
        ],
      },
    });
    expect(result.view).toMatchObject({
      historicalHandoff: { sessionId: 'earlier', nextActions: actions },
    });
  });

  it('T15585 preserves a cutoff across trimming and never advances a later hint', async () => {
    const { normalizeContinuation } = await import('@cleocode/core/sessions/handoff');
    const instruction = 'x'.repeat(499) + ' only after approval';
    const steps: { step: number; originalChars: number }[] = [];
    const stored = normalizeContinuation(
      { nextActions: [' ', 'Read', 'Read', 'Report', instruction] },
      steps,
    )!;
    const reread = normalizeContinuation(stored)!;
    expect(steps).toEqual([{ step: 3, originalChars: instruction.length }]);
    expect(reread.nextActions[2]).toHaveLength(499);
    const run = (padding = 0) =>
      dispatch({
        lastSession,
        resume: { registeredJobs: { preview: [{ hold: 'x'.repeat(padding) }] } },
        projectHandoff: {
          workstreams: [
            worker,
            {
              ...prior,
              nextAction: 'Report',
              nextActionTruncation: { steps, ...steps[0], count: 1, limit: 500, truncated: true },
              continuation: { ...prior.continuation, nextActions: reread.nextActions },
            },
          ],
        },
      });
    const full = await run();
    expect(full.view).toHaveProperty('historicalHandoff.nextActions', [
      'Read',
      'Report',
      expect.stringContaining('[clipped: 499 of '),
    ]);
    for (const extra of [10, 100, 250, 400]) {
      const { view } = await run(8192 - size(full.data) + extra);
      expect(view).toHaveProperty('historicalHandoff.nextActions.0', 'Read');
      expect(view).toHaveProperty(
        'historicalHandoff.nextActions.2',
        expect.stringContaining('step 3 clipped'),
      );
    }
    for (const marked of [true, false]) {
      const data = await dispatch({
        lastSession,
        projectHandoff: {
          workstreams: [
            worker,
            {
              ...prior,
              nextAction: stored.nextActions[2],
              ...(marked && {
                nextActionTruncation: { step: 1, count: 1, originalChars: instruction.length },
              }),
              continuation: { ...prior.continuation, nextActions: [reread.nextActions[2]] },
            },
          ],
        },
      });
      expect(data.view).toHaveProperty(
        'historicalHandoff.nextAction',
        expect.stringContaining(
          marked ? '[clipped: 499 of ' : '[possibly clipped: 499 characters.',
        ),
      );
    }
  });

  it('T15585 keeps the earlier blocker when the first action costs 500 bytes', async () => {
    const nextActions = ['a'.repeat(500), 'Report'];
    const earlier = {
      ...prior,
      nextAction: 'Report',
      continuation: { ...prior.continuation, nextActions },
    };
    const run = (padding: number) =>
      dispatch({
        lastSession,
        projectHandoff: { workstreams: [worker, earlier] },
        resume: { registeredJobs: { preview: [{ hold: 'x'.repeat(padding) }] } },
      });
    const full = await run(0);
    expect(full.view).toHaveProperty('historicalHandoff.nextActions', [
      expect.stringContaining(nextActions[0] + ' [possibly clipped: 500 characters.'),
      'Report',
    ]);
    const limit = 8192 - size(full.data);
    for (let extra = 100; extra <= 450; extra += 50) {
      const { view } = await run(limit + extra);
      expect(view).toMatchObject({
        historicalHandoff: {
          sessionId: prior.sessionId,
          blockers: prior.continuation.blockers,
        },
      });
      const row = JSON.parse(JSON.stringify(view)).historicalHandoff;
      if (row.nextActions) expect(row.nextActions[0]).toContain('step 1 possibly clipped');
      else if (row.nextAction) {
        expect(row.nextAction).toContain('step 1 possibly clipped');
        expect(row.nextActionCount).toBe(2);
      }
    }
  });

  it('T15585 keeps a blocker even when the only scalar action exceeds the budget', async () => {
    const run = (padding: number) =>
      dispatch({
        lastSession,
        projectHandoff: { workstreams: [worker, { ...prior, nextAction: 'a'.repeat(500) }] },
        resume: { registeredJobs: { preview: [{ hold: 'x'.repeat(padding) }] } },
      });
    const full = await run(0);
    expect(full.view).toHaveProperty('historicalHandoff.nextAction', 'a'.repeat(500));
    const { view } = await run(8192 - size(full.data) + 300);
    expect(view).toHaveProperty('historicalHandoff.blockers', prior.continuation.blockers);
    expect(view).not.toHaveProperty('historicalHandoff.nextAction');
  });

  it('T15585 keeps the actions and changes belonging to the earlier hold together', async () => {
    const held = {
      ...ordered,
      nextAction: ordered.continuation.nextActions[0],
      continuation: { ...ordered.continuation, blockers: ['Wait for review', 'Do not deploy'] },
    };
    const run = async (row: object) =>
      (await dispatch({ lastSession, projectHandoff: { workstreams: [worker, row] } })).view;
    expect(await run(held)).toMatchObject({
      historicalHandoff: {
        authority: 'historical',
        sessionId: held.sessionId,
        endedAt: held.endedAt,
        note: held.note,
        actionPrStatus: held.actionPrStatus,
        blockers: held.continuation.blockers,
        nextActions: held.continuation.nextActions,
        changedWork: held.continuation.changedWork,
      },
    });
    const tooLarge = {
      ...held,
      continuation: { ...held.continuation, changedWork: ['界'.repeat(3100)] },
    };
    const fallback = await run({ ...tooLarge, nextAction: held.continuation.nextActions[1] });
    expect(fallback).toMatchObject({
      historicalHandoff: {
        authority: 'historical',
        endedAt: held.endedAt,
        sessionId: held.sessionId,
        blockers: held.continuation.blockers,
        nextAction: held.nextAction,
      },
    });
    expect(fallback).not.toHaveProperty('historicalHandoff.changedWork');
    const band = await dispatch({
      lastSession,
      projectHandoff: { workstreams: [worker, tooLarge] },
    });
    const tightHold = await run({
      ...tooLarge,
      note: held.note + 'x'.repeat(8192 - size(band.data) + 12),
    });
    expect(tightHold).toMatchObject({
      historicalHandoff: { blockers: held.continuation.blockers, nextAction: held.nextAction },
    });
    expect(tightHold).not.toHaveProperty('historicalHandoff.endedAt');
    const counted = await dispatch({
      lastSession,
      projectHandoff: {
        workstreams: [
          worker,
          { ...tooLarge, note: held.note + 'x'.repeat(8192 - size(band.data) + 12) },
        ],
      },
    });
    const exact = await run({
      ...tooLarge,
      note: held.note + 'x'.repeat(8192 - size(band.data) + 12 + 8192 - size(counted.data) + 1),
    });
    expect(exact).toHaveProperty('historicalHandoff.blockers', held.continuation.blockers);
    expect(exact).not.toHaveProperty('historicalHandoff.nextAction');
    const single = await run({
      ...tooLarge,
      note: held.note + 'x'.repeat(8192 - size(band.data) + 12 + 8192 - size(counted.data) + 1),
      continuation: { ...tooLarge.continuation, nextActions: [held.nextAction] },
    });
    expect(single).toHaveProperty('historicalHandoff.nextAction', held.nextAction);
    expect(single).not.toHaveProperty('historicalHandoff.nextActionCount');
    const full = await dispatch({ lastSession, projectHandoff: { workstreams: [worker, held] } });
    const tight = await run({
      ...held,
      note: held.note + 'x'.repeat(8192 - size(full.data) + 1),
    });
    expect(tight).toMatchObject({
      historicalHandoff: {
        nextActions: held.continuation.nextActions,
        changedWork: held.continuation.changedWork,
        blockers: held.continuation.blockers,
      },
    });
    expect(tight).not.toHaveProperty('historicalHandoff.nextAction');
  });

  it('keeps an earlier blocker ahead of newer actions and never clips a qualifying instruction', async () => {
    const older = { ...prior, sessionId: 'blocked', endedAt: '2026-12-21T11:59:00Z' };
    const run = async (...rows: object[]) =>
      (await dispatch({ lastSession, projectHandoff: { workstreams: [worker, ...rows] } })).view;
    expect(await run(ordered, older)).toHaveProperty('historicalHandoff.sessionId', 'blocked');
    const large = {
      ...ordered,
      continuation: {
        ...ordered.continuation,
        nextActions: ['Do the work', '界'.repeat(3500) + ' only after verification'],
      },
    };
    expect(await run(large)).not.toHaveProperty('historicalHandoff');
    expect(await run({ ...ordered, endedAt: lastSession.endedAt })).not.toHaveProperty(
      'historicalHandoff',
    );
  });

  it('keeps the latest writer’s changed work with the actions instead of presenting an older plan', async () => {
    const latest = {
      ...lastSession,
      handoff: {
        ...lastSession.handoff,
        continuation: {
          changedWork: ['Updated the board'],
          nextActions: ['Verify the live head'],
          blockers: [],
        },
      },
    };
    const { view } = await dispatch({
      lastSession: latest,
      projectHandoff: { workstreams: [worker, ordered] },
    });
    expect(view).toMatchObject({ lastSession: latest });
    expect(view).not.toHaveProperty('historicalHandoff');
    const both = await dispatch({
      lastSession: latest,
      projectHandoff: { workstreams: [worker, prior] },
    });
    expect(both.view).toMatchObject({
      lastSession: latest,
      historicalHandoff: { blockers: prior.continuation.blockers },
    });
  });

  it('T15585 keeps current changes with no steps and beyond the two-step preview', async () => {
    for (const nextActions of [[], ['First', 'Second', 'Third']]) {
      const changedWork = ['Updated the current board'];
      const { view } = await dispatch({
        lastSession: {
          ...lastSession,
          handoff: { ...lastSession.handoff, continuation: { changedWork, nextActions } },
        },
        projectHandoff: { workstreams: [worker, ordered] },
      });
      expect(view).toHaveProperty('lastSession.handoff.continuation.changedWork', changedWork);
      if (!nextActions.length)
        expect(view).toHaveProperty(
          'historicalHandoff.nextActions',
          ordered.continuation.nextActions,
        );
      else expect(view).not.toHaveProperty('historicalHandoff');
    }
  });

  it('T15585 keeps a newer scalar step ahead of an older ordered plan', async () => {
    const scalar = {
      sessionId: 'recent',
      endedAt: '2026-12-21T12:01:30Z',
      nextAction: 'Check the build',
    };
    const { view } = await dispatch({
      lastSession,
      projectHandoff: { workstreams: [worker, scalar, ordered] },
    });
    expect(view).toMatchObject({
      historicalHandoff: { sessionId: 'recent', nextActions: [scalar.nextAction] },
    });
  });

  it('recovers the complete earlier blocker when only the newer workstream survives', async () => {
    const briefing = { lastSession, projectHandoff: { workstreams: [worker, prior] } };
    const { view } = await dispatch(briefing);
    expect(view).toMatchObject({
      projectHandoff: { workstreams: [worker] },
      historicalHandoff: {
        sessionId: prior.sessionId,
        note: prior.note,
        nextAction: prior.nextAction,
        blockers: prior.continuation.blockers,
      },
    });
    expect(briefing.projectHandoff.workstreams).toHaveLength(2);
    const large = { ...prior, continuation: { blockers: ['界'.repeat(3000)] } };
    expect(
      (await dispatch({ lastSession, projectHandoff: { workstreams: [worker, large] } })).view,
    ).not.toHaveProperty('historicalHandoff');
  });

  it.each([
    false,
    true,
  ])('keeps all eight roots ahead of an optional writer, tight=%s (T15418)', async (tight) => {
    const roots = Array.from({ length: 8 }, (_, i) => ({
      reference: { kind: 'task', id: 'T' + i },
      status: 'resolved',
      task: {
        id: 'T' + i,
        title: 'Project area ' + i + ' ' + 'x'.repeat(i === 0 ? 100 : 50),
        stateClass: 'ready',
        status: 'pending',
        claim: null,
        lastEvidence: null,
        liveness: 'unknown',
        linkedPrs: [],
      },
    }));
    const items = roots.slice(1, 5).map(({ task: { id: taskId } }) => ({
      total: 27,
      params: { taskId, recentNotes: 1, beforeNote: 27 },
      cli: `cleo show ${taskId} --recent-notes 1 --before-note 27 --field /data/task/notePage`,
    }));
    const projectAnchors = {
      roots,
      rootNotes: { mcp: 'cleo_tasks_show', items },
      continuation: { ...roots[0], latestNote: { text: 'x'.repeat(240) } },
    };
    const lesson = { id: 'O1', _next: { fetch: 'cleo memory fetch O1' } };
    const decision = { id: 'D1', _next: { fetch: 'cleo memory fetch D1' } };
    const resume = { projectAnchors, totals: { all: 4238 }, open: { ready: 2796 } };
    if (tight) {
      // At the first cut, adding commands overflows the receipt. One more
      // cut fits all roots and commands, but leaves less than one preview.
      const registeredJobs = {
        preview: [{ hold: 'h'.repeat((start ? 7230 : 7420) - size(resume)) }],
      };
      const essentials = {
        resume: { ...resume, registeredJobs },
        lessons: [lesson],
        currentGuidance: [decision],
      };
      const { view, data } = await dispatch({
        lastSession,
        projectHandoff: { workstreams: [worker, prior] },
        ...essentials,
      });
      expect(view).toMatchObject(essentials);
      expect(size(data)).toBeGreaterThan(8080);
      expect(view).not.toHaveProperty('historicalHandoff');
      return;
    }
    // Exercise a narrow overrun after adding the fetch commands. The continuation
    // and root intentionally share one task, as they do in the resolver cache.
    const input = {
      lastSession,
      projectHandoff: { workstreams: [worker, prior] },
      lessons: [{ ...lesson, rule: 'l'.repeat(190) }],
      currentGuidance: [{ ...decision, title: 'd'.repeat(190) }],
      resume: {
        ...resume,
        registeredJobs: { preview: [{ hold: 'h'.repeat(5850 - size(resume)) }] },
        claimChecks: [{ reason: 'c'.repeat(1000) }],
      },
    };
    const essentials = { resume, lessons: [lesson], currentGuidance: [decision] };
    const { view } = await dispatch({ ...input, warnings: ['w'.repeat(500)] });
    expect(view).toMatchObject(essentials);
    // The additional start receipt leaves room only for the scoped read.
    // A smaller warning leaves room for the complete preview as well.
    if (start) expect(view).not.toHaveProperty('historicalHandoff');
    const room = start ? (await dispatch({ ...input, warnings: ['w'.repeat(400)] })).view : view;
    expect(room).toMatchObject({
      ...essentials,
      historicalHandoff: { sessionId: prior.sessionId, blockers: prior.continuation.blockers },
    });
  });

  it.runIf(start)(
    'T15585 makes room for the earlier plan without dropping live root evidence or holds',
    async () => {
      const active = { task: { id: 'T8', claim: 'live', lastEvidence: 'passed', linkedPrs: [31] } };
      const roots = [
        ...Array.from({ length: 7 }, (_, i) => ({
          task: { id: 'T' + i, claim: null, lastEvidence: null, linkedPrs: [] },
        })),
        active,
      ];
      const ref = { id: 'O-1', scope: 'project', _next: { fetch: 'cleo memory fetch O-1' } };
      const lesson = { ...ref, rule: 'l'.repeat(135) };
      const decision = { id: 'D1', title: 'No restart', _next: { fetch: 'cleo memory fetch D1' } };
      const padding = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['extra' + i, 1]));
      const run = (hold: string, row = ordered) =>
        dispatch({
          ...padding,
          lastSession,
          projectHandoff: { workstreams: [worker, row] },
          lessons: [lesson],
          currentGuidance: [decision],
          resume: {
            projectAnchors: { roots, continuation: roots[0] },
            totals: { all: 4239 },
            open: { ready: 2794 },
            registeredJobs: { preview: [{ hold }] },
          },
        });
      const full = await run('');
      expect(full.view).toMatchObject({
        lessons: [lesson],
        historicalHandoff: { sessionId: ordered.sessionId },
      });
      const hold = 'h'.repeat(8192 - size(full.data) + 212);
      const { view } = await run(hold);
      expect(view).toMatchObject({
        lessons: [ref],
        currentGuidance: [decision],
        resume: { registeredJobs: { preview: [{ hold }] } },
        _withheldFetch: { resume: 'cleo briefing inject --section resume --scope epic:T15409' },
        historicalHandoff: {
          nextActions: ordered.continuation.nextActions,
          changedWork: ordered.continuation.changedWork,
        },
      });
      expect(view).toHaveProperty('resume.projectAnchors.roots.0.task', { id: 'T0', claim: null });
      expect(view).toHaveProperty('resume.projectAnchors.continuation.task', {
        id: 'T0',
        claim: null,
      });
      expect(view).toHaveProperty('resume.projectAnchors.roots.7', active);
      expect(roots[0]?.task).toMatchObject({ lastEvidence: null, linkedPrs: [] });
      const huge = await run(hold, { ...ordered, note: 'x'.repeat(9000) });
      expect(huge.view).not.toHaveProperty('historicalHandoff');
      expect(huge.view).toMatchObject({ lessons: [lesson], resume: { projectAnchors: { roots } } });
    },
  );

  it.runIf(start)('T15585 charges the scoped resume link when no lesson was withheld', async () => {
    const active = { task: { id: 'T9', claim: 'live', lastEvidence: 'passed', linkedPrs: [31] } };
    const roots = [
      ...Array.from({ length: 8 }, (_, i) => ({
        task: { id: 'T' + i, lastEvidence: null, linkedPrs: [] },
      })),
      active,
    ];
    const writer = {
      ...ordered,
      continuation: { ...ordered.continuation, prHeads: ['#29@abc1234'] },
    };
    const run = (hold: string, row = writer) =>
      dispatch({
        lastSession,
        projectHandoff: { workstreams: [worker, row] },
        resume: {
          projectAnchors: { roots },
          totals: { all: 9 },
          open: { ready: 8 },
          registeredJobs: { preview: [{ hold }] },
        },
      });
    const full = await run('');
    expect(full.view).not.toHaveProperty('_withheldFetch.resume');
    expect(full.view).toHaveProperty('historicalHandoff.prHeads', writer.continuation.prHeads);
    const hold = 'h'.repeat(8192 - size(full.data) + 112);
    const { view } = await run(hold);
    expect(view).toMatchObject({
      _withheldFetch: { resume: 'cleo briefing inject --section resume --scope epic:T15409' },
      _capped: { trimmed: expect.arrayContaining(['/resume']) },
      historicalHandoff: {
        nextActions: ordered.continuation.nextActions,
        changedWork: ordered.continuation.changedWork,
      },
    });
    expect(view).toHaveProperty('resume.projectAnchors.roots.8', active);
    expect(view).toHaveProperty('resume.projectAnchors.roots.0.task', { id: 'T0' });
    const tooLarge = await run(hold, { ...writer, note: 'x'.repeat(9000) });
    expect(tooLarge.view).not.toHaveProperty('_withheldFetch.resume');
    expect(tooLarge.view).toHaveProperty('resume.projectAnchors.roots', roots);
  });

  it('T15420 uses one exact lesson reference only when that fits the complete previous blocker', async () => {
    const roots = Array.from({ length: 8 }, (_, i) => ({
      task: { id: 'T' + i, title: 'Area ' + i },
    }));
    const ref = { id: 'O-1', scope: 'project', _next: { fetch: 'cleo memory fetch O-1' } };
    const lesson = { ...ref, rule: 'l'.repeat(135) };
    const decision = { id: 'D1', title: 'No restart', _next: { fetch: 'cleo memory fetch D1' } };
    const padding = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['extra' + i, 1]));
    const run = (hold: string, row: object, older = prior) =>
      dispatch({
        ...padding,
        lastSession,
        projectHandoff: { workstreams: [worker, older] },
        lessons: [row],
        currentGuidance: [decision],
        resume: {
          projectAnchors: { roots },
          totals: { all: 4239 },
          open: { ready: 2794 },
          registeredJobs: { preview: [{ hold }] },
        },
      });
    const full = await run('', lesson);
    expect(full.view).toMatchObject({
      lessons: [lesson],
      historicalHandoff: { sessionId: prior.sessionId },
    });
    const hold = 'h'.repeat(8192 - size(full.data) + 84);
    const tight = await run(hold, lesson);
    if (!start) {
      expect(tight.view).toMatchObject({ lessons: [lesson], currentGuidance: [decision] });
      expect(tight.view).not.toHaveProperty('historicalHandoff');
      return;
    }
    expect(tight.view).toMatchObject({
      lessons: [ref],
      currentGuidance: [decision],
      resume: { projectAnchors: { roots }, registeredJobs: { preview: [{ hold }] } },
      _withheldFetch: { lessons: 'cleo briefing --field /data/lessons --scope=epic:T15409' },
      historicalHandoff: {
        sessionId: prior.sessionId,
        note: prior.note,
        nextAction: prior.nextAction,
        blockers: prior.continuation.blockers,
      },
    });
    expect(tight.view).not.toHaveProperty('lessons.0.rule');
    const huge = { ...prior, note: 'x'.repeat(9000) };
    const fallback = await run(hold, lesson, huge);
    expect(fallback.view).toMatchObject({ lessons: [lesson], currentGuidance: [decision] });
    expect(fallback.view).not.toHaveProperty('historicalHandoff');
    const noFetch = { ...lesson, _next: { fetch: '' } };
    expect((await run(hold, noFetch)).view).toMatchObject({ lessons: [noFetch] });
  });

  it('leaves all essential fields intact when the recovery commands consume the spare bytes', async () => {
    const essential = {
      lessons: [{ id: 'L1', rule: 'Do not merge' }],
      currentGuidance: [{ id: 'D1', rule: 'Recheck' }],
      resume: {
        totals: { all: 12 },
        open: { ready: 3 },
        projectAnchors: { roots: [{ task: { id: 'T1', title: 'Work' } }] },
      },
    };
    const forceMinimal = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => ['h' + i, 1]));
    async function projectBriefing(padding: number, blocked: boolean) {
      const registeredJobs = { preview: [{ hold: 'x'.repeat(padding) }] };
      // No scalar action in the size control. It would now qualify as a historical plan.
      const earlier = blocked
        ? prior
        : { ...prior, nextAction: undefined, continuation: { blockers: [] } };
      const result = await dispatch({
        ...forceMinimal,
        ...essential,
        lastSession,
        resume: { ...essential.resume, registeredJobs },
        projectHandoff: { workstreams: [worker, earlier] },
      });
      expect(result.view).toMatchObject({
        ...essential,
        resume: { ...essential.resume, registeredJobs },
      });
      expect(result.data).toMatchObject({ _capped: { capBytes: 8192 } });
      return result;
    }
    const padding = 8192 - size((await projectBriefing(0, false)).data) - 8;
    const control = await projectBriefing(padding, false);
    expect(size(control.data)).toBeGreaterThan(8170);
    const tight = await projectBriefing(padding, true);
    expect(tight.view).not.toHaveProperty('historicalHandoff');
    expect((await projectBriefing(0, true)).view).toHaveProperty(
      'historicalHandoff.sessionId',
      'earlier',
    );
  });
});
