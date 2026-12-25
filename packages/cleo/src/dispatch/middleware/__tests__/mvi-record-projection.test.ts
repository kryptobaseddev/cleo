/**
 * Unit tests for the MVI record projection middleware
 * (T9922 / Saga T9855 / E8.3).
 */

import * as lead from '@cleocode/core/sessions/terminal-identity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFieldContext } from '../../../cli/field-context.js';
import { resetProjectionOptOut, setProjectionOptOut } from '../../../cli/projection-context.js';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createBudgetEnforcement } from '../budget-enforcement.js';
import { createMviRecordProjection } from '../mvi-record-projection.js';

const FULL_TASK = {
  id: 'T9922',
  title: 'MVI projection default',
  description: 'Long description that should be stripped under MVI.',
  status: 'pending' as const,
  priority: 'high' as const,
  type: 'task',
  parentId: 'T9919',
  acceptance: ['ac1', 'ac2'],
  verification: { passed: false, round: 1 },
};

function makeRequest(
  domain: string,
  operation: string,
  params?: Record<string, unknown>,
): DispatchRequest {
  return {
    gateway: 'query',
    domain,
    operation,
    params,
    source: 'cli',
    requestId: 'req-1',
  };
}

function makeSuccessResponse(data: unknown): DispatchResponse {
  return {
    meta: {
      gateway: 'query',
      domain: 'tasks',
      operation: 'show',
      timestamp: '2026-05-24T00:00:00.000Z',
      duration_ms: 1,
      source: 'cli',
      requestId: 'req-1',
    },
    success: true,
    data,
  };
}

describe('createMviRecordProjection middleware', () => {
  beforeEach(() => {
    resetProjectionOptOut();
  });

  it('projects tasks.show data.task to MVI under default (no opt-out)', async () => {
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', { taskId: 'T9922' });
    const response = await mw(req, async () =>
      makeSuccessResponse({ task: FULL_TASK, view: null, attachments: [] }),
    );
    const data = response.data as { task: Record<string, unknown> };
    expect(data.task['description']).toBeUndefined();
    expect(data.task['verification']).toBeUndefined();
    expect(data.task['acceptance']).toBeUndefined();
    expect(data.task['id']).toBe('T9922');
    expect(data.task['title']).toBe('MVI projection default');
    expect(response.meta.projection).toBe('mvi');
  });

  it('passes data through unchanged when --verbose opt-out is set', async () => {
    setProjectionOptOut(true);
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', { taskId: 'T9922' });
    const response = await mw(req, async () =>
      makeSuccessResponse({ task: FULL_TASK, view: null, attachments: [] }),
    );
    const data = response.data as { task: Record<string, unknown> };
    expect(data.task['description']).toBe(FULL_TASK.description);
    expect(data.task['verification']).toEqual(FULL_TASK.verification);
    expect(response.meta.projection).toBe('full');
  });

  it('honours a per-request _projection override even when the global flag is set', async () => {
    setProjectionOptOut(true);
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', {
      taskId: 'T9922',
      _projection: 'mvi',
    });
    const response = await mw(req, async () =>
      makeSuccessResponse({ task: FULL_TASK, view: null, attachments: [] }),
    );
    const data = response.data as { task: Record<string, unknown> };
    expect(data.task['description']).toBeUndefined();
    expect(response.meta.projection).toBe('mvi');
    // Override token must be stripped before the handler runs.
    expect(req.params).toBeDefined();
    expect(req.params?.['_projection']).toBeUndefined();
  });

  it.each([
    'mcp',
    'rpc',
    'http',
  ] as const)('selects only search row fields on %s and keeps page metadata', async (source) => {
    const req = makeRequest('tasks', 'find', { fields: ' id, description, id, constructor ' });
    req.source = source;
    const population = { matched: 5, returned: 2, truncated: true };
    const response = await createMviRecordProjection()(req, async () =>
      makeSuccessResponse({ results: [FULL_TASK, { id: 'T2' }], total: 5, population }),
    );
    expect(response.data).toEqual({
      results: [{ id: FULL_TASK.id, description: FULL_TASK.description }, { id: 'T2' }],
      total: 5,
      population,
    });
  });

  it('limits a verbose search to that request and respects the explicit compact override', async () => {
    const mw = createMviRecordProjection();
    const search = (params: Record<string, unknown>) => {
      const req = makeRequest('tasks', 'find', params);
      req.source = 'mcp';
      return mw(req, async () => makeSuccessResponse({ results: [FULL_TASK] }));
    };
    const verbose = await search({ verbose: true });
    expect(verbose.data).toEqual({ results: [FULL_TASK] });
    expect(verbose.meta.projection).toBe('full');
    const picked = await search({ verbose: true, fields: 'id' });
    expect(picked.data).toEqual({ results: [{ id: FULL_TASK.id }] });
    for (const params of [
      {},
      { verbose: 'false' },
      { fields: ' , ' },
      { verbose: true, _projection: 'mvi' },
    ]) {
      const compact = await search(params);
      expect(compact.meta.projection).toBe('mvi');
      expect(compact.data).not.toHaveProperty('results.0.description');
    }
  });

  it('does not project ops absent from PROJECTION_PLANS', async () => {
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'add', { title: 'x' });
    const response = await mw(req, async () =>
      makeSuccessResponse({ id: 'T1', title: 'x', description: 'kept' }),
    );
    const data = response.data as Record<string, unknown>;
    expect(data['description']).toBe('kept');
    // No plan → no projection meta stamp.
    expect(response.meta.projection).toBeUndefined();
  });

  it('projects tasks.list arrays under default', async () => {
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'list');
    const response = await mw(req, async () =>
      makeSuccessResponse({
        tasks: [FULL_TASK, { ...FULL_TASK, id: 'T2' }],
        total: 2,
        filtered: 2,
      }),
    );
    const data = response.data as { tasks: Record<string, unknown>[] };
    expect(data.tasks).toHaveLength(2);
    for (const t of data.tasks) {
      expect(t['description']).toBeUndefined();
      expect(t['id']).toBeDefined();
    }
    expect(response.meta.projection).toBe('mvi');
  });

  it('stamps meta.projection on the response even when the handler returns an error', async () => {
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', { taskId: 'T1' });
    const errResponse: DispatchResponse = {
      meta: {
        gateway: 'query',
        domain: 'tasks',
        operation: 'show',
        timestamp: '2026-05-24T00:00:00.000Z',
        duration_ms: 1,
        source: 'cli',
        requestId: 'req-1',
      },
      success: false,
      error: { code: 'E_NOT_FOUND', message: 'no task' },
    };
    const response = await mw(req, async () => errResponse);
    expect(response.meta.projection).toBe('mvi');
    expect(response.success).toBe(false);
  });
});

describe('--field pointer fallback to the full projection (T12108 / gh#1197)', () => {
  const FULL_FIELD_CONTEXT = {
    mvi: 'minimal',
    mviSource: 'default',
    expectsCustomMvi: false,
  } as const;

  beforeEach(() => {
    resetProjectionOptOut();
    setFieldContext({ ...FULL_FIELD_CONTEXT });
  });

  afterEach(() => {
    setFieldContext({ ...FULL_FIELD_CONTEXT });
  });

  const TASK_WITH_GATES = {
    ...FULL_TASK,
    verification: { gates: { implemented: true, testsPassed: false } },
  };

  it('selects the full projection when the pointer only resolves there', async () => {
    setFieldContext({ ...FULL_FIELD_CONTEXT, field: '/data/task/verification/gates' });
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', { taskId: 'T9922' });
    const response = await mw(req, async () =>
      makeSuccessResponse({ task: TASK_WITH_GATES, view: null, attachments: [] }),
    );
    const data = response.data as { task: Record<string, unknown> };
    // The MVI-stripped field survived because the --field pointer needs it.
    expect(data.task['verification']).toEqual(TASK_WITH_GATES.verification);
    expect(data.task['description']).toBe(TASK_WITH_GATES.description);
    expect(response.meta.projection).toBe('full');
  });

  it('resolves an AC row UUID the MVI projection withholds (T12523)', async () => {
    const acRows = [
      { id: '0e121631-9501-5a9f-a24d-b1ff28e6ede2', alias: 'AC1', ordinal: 1, text: 'ac1' },
    ];
    setFieldContext({ ...FULL_FIELD_CONTEXT, field: '/data/acRows/0/id' });
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', { taskId: 'T9922' });
    const response = await mw(req, async () =>
      makeSuccessResponse({ task: FULL_TASK, view: null, attachments: [], acRows }),
    );
    const data = response.data as { acRows: Record<string, unknown>[] };
    expect(data.acRows[0]?.['id']).toBe(acRows[0]?.id);
    expect(response.meta.projection).toBe('full');
  });

  it('keeps the MVI projection when the pointer already resolves in it', async () => {
    setFieldContext({ ...FULL_FIELD_CONTEXT, field: '/data/task/title' });
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', { taskId: 'T9922' });
    const response = await mw(req, async () =>
      makeSuccessResponse({ task: TASK_WITH_GATES, view: null, attachments: [] }),
    );
    const data = response.data as { task: Record<string, unknown> };
    expect(data.task['title']).toBe(TASK_WITH_GATES.title);
    expect(data.task['verification']).toBeUndefined();
    expect(response.meta.projection).toBe('mvi');
  });

  it('keeps the MVI projection when the pointer resolves nowhere (E_FIELD_NOT_FOUND path)', async () => {
    setFieldContext({ ...FULL_FIELD_CONTEXT, field: '/data/task/nonexistent/deep' });
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', { taskId: 'T9922' });
    const response = await mw(req, async () =>
      makeSuccessResponse({ task: TASK_WITH_GATES, view: null, attachments: [] }),
    );
    const data = response.data as { task: Record<string, unknown> };
    expect(data.task['verification']).toBeUndefined();
    expect(response.meta.projection).toBe('mvi');
  });

  it('does not fall back for ops other than tasks.show', async () => {
    setFieldContext({ ...FULL_FIELD_CONTEXT, field: '/data/tasks/0/verification' });
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'list');
    const response = await mw(req, async () =>
      makeSuccessResponse({ tasks: [TASK_WITH_GATES], total: 1, filtered: 1 }),
    );
    const data = response.data as { tasks: Record<string, unknown>[] };
    expect(data.tasks[0]?.['verification']).toBeUndefined();
    expect(response.meta.projection).toBe('mvi');
  });

  it('ignores non-/data pointers (/meta/... resolves against envelope chrome)', async () => {
    setFieldContext({ ...FULL_FIELD_CONTEXT, field: '/meta/operation' });
    const mw = createMviRecordProjection();
    const req = makeRequest('tasks', 'show', { taskId: 'T9922' });
    const response = await mw(req, async () =>
      makeSuccessResponse({ task: TASK_WITH_GATES, view: null, attachments: [] }),
    );
    const data = response.data as { task: Record<string, unknown> };
    expect(data.task['verification']).toBeUndefined();
    expect(response.meta.projection).toBe('mvi');
  });
});

describe('lead CLI defaults (T15671)', () => {
  const argv = process.argv;
  const project = createMviRecordProjection();
  beforeEach(() => {
    resetProjectionOptOut();
    vi.spyOn(lead, 'holdsLeadSeat').mockResolvedValue(true);
  });
  afterEach(() => {
    process.argv = argv;
    resetProjectionOptOut();
    vi.restoreAllMocks();
  });

  it.each([
    'find',
    'list',
  ])('pages %s before dispatch and discloses omissions once', async (verb) => {
    const path = verb === 'find' ? 'results' : 'tasks';
    const req = { ...makeRequest('tasks', verb, { offset: 2 }), sessionId: 'lead' };
    process.argv = ['node', 'cleo', verb, '--label', "it's $work", '--offset', '2'];
    const population = { returned: 5, matched: 15, offset: 2, limit: 5, truncated: true };
    const response = await project(req, async () => {
      expect(req.params).toEqual({ offset: 2, limit: 5 });
      return makeSuccessResponse({ [path]: Array(5).fill(FULL_TASK), population });
    });
    expect(response.data).toMatchObject({
      population,
      fullView: `cleo ${verb} --label 'it'\\''s $work' --offset 2 --limit 0 --verbose`,
      _withheld: { [`${path}/*/description`]: 5 * Buffer.byteLength(FULL_TASK.description) },
    });
    expect(response.data).toHaveProperty([path, 0, 'title'], FULL_TASK.title);
    expect(response.data).not.toHaveProperty([path, 0, '_withheld']);
  });

  it('preserves workers, other transports, explicit limits and full output', async () => {
    process.argv = ['node', 'cleo', 'find', 'test'];
    const request = { ...makeRequest('tasks', 'find', {}), sessionId: 'worker' };
    const next = async () => makeSuccessResponse({ results: [FULL_TASK] });
    vi.mocked(lead.holdsLeadSeat).mockResolvedValueOnce(false);
    const worker = await project(request, next);
    expect(worker.data).toHaveProperty('results.0._withheld');
    expect(request.params).toEqual({});
    for (const req of [
      { ...request, source: 'mcp' as const },
      { ...request, params: { limit: 0 } },
    ]) {
      expect((await project(req, next)).data).toEqual(worker.data);
    }
    setProjectionOptOut(true);
    expect((await project(request, next)).data).toEqual({ results: [FULL_TASK] });
  });

  it('keeps blockers, diagnostic states and exact show/focus reads', async () => {
    process.argv = ['node', 'cleo', 'show', 'T9922'];
    const show = { ...makeRequest('tasks', 'show', { taskId: 'T9922' }), sessionId: 'lead' };
    const task = await project(show, async () =>
      makeSuccessResponse({
        task: FULL_TASK,
        acRows: [{ alias: 'AC1', text: 'Ship it. HOLD until QA signs off' }],
        view: { nextAction: 'review' },
      }),
    );
    expect(task.data).toMatchObject({
      fullView: 'cleo show T9922 --full',
      task: { id: 'T9922' },
      nextAction: 'review',
      acceptance: { AC1: 'Ship it. HOLD until QA signs off' },
    });
    process.argv = ['node', 'cleo', 'focus', 'T9922'];
    const focus = { ...makeRequest('focus', 'show', { id: 'T9922' }), sessionId: 'lead' };
    const data = {
      identity: { id: 'T9922' },
      blockers: ['T2'],
      coverage: { status: 'partial', capabilities: { legend: 'large' } },
      brainContext: 'long '.repeat(5000),
    };
    const read = () =>
      project(focus, () => createBudgetEnforcement()(focus, async () => makeSuccessResponse(data)));
    expect((await read()).data).toMatchObject({
      fullView: 'cleo focus T9922 --full',
      blockers: ['T2'],
      identity: data.identity,
      // Named fields are summed, never dropped: the marker still carries their bytes.
      coverage: {
        status: 'partial',
        _withheld: { '*': Buffer.byteLength(JSON.stringify(data.coverage.capabilities)) },
      },
    });
    setProjectionOptOut(true);
    expect((await read()).data).toEqual(data);
  });

  it('prints the newest notes and ten holds whole on lead focus and lists every other note', async () => {
    process.argv = ['node', 'cleo', 'focus', 'T9922'];
    const focus = { ...makeRequest('focus', 'show', { id: 'T9922' }), sessionId: 'lead' };
    const stamp = '2026-12-24 05:00:00 UTC: ';
    const old = [
      // Real T15098 notes that no hold rule recognises (review ctx_9e710b6f1121).
      'no clearance to restart',
      'Wait for #3507 before rebasing and publishing',
      'Axiom PR freeze retained',
      `${'x'.repeat(900)}\nsecond line`,
      'STOP: do not merge PR 77',
    ].map((note) => stamp + note);
    const holds = Array.from({ length: 10 }, (_, i) => `${stamp}HOLD T${i}`);
    // Equal text: position decides which note is older.
    const newest = ['a', 'b', 'c', `d ${'y'.repeat(200)}\nmore`, 'no clearance to restart'].map(
      (note) => stamp + note,
    );
    const readyWave = [
      { id: 'T5', title: 'Next', priority: 'high', depends: ['T1'] },
      { id: 'T6', title: 'Free', priority: 'high' },
    ];
    // The old order lost these trailing fields to the token ceiling first.
    const read = () =>
      project(focus, () =>
        createBudgetEnforcement()(focus, async () =>
          makeSuccessResponse({
            identity: { id: 'T9922' },
            brainContext: 'long '.repeat(5000),
            blockers: [],
            readyWave: readyWave.map((row) => ({ depends: [], ...row })),
            recentNotes: [...old, ...holds, ...newest],
          }),
        ),
      );
    const { data } = await read();
    expect(data).toMatchObject({
      readyWave,
      recentNotes: [...holds, ...newest],
      notesState: 'partial',
      olderNotes: {
        holds: { whole: 15, listed: 5, unclassified: 9 },
        readHolds: 'cleo show T9922 --holds --field /data/task/notePage',
        read: 'cleo show T9922 --recent-notes 5 --before-note 5 --field /data/task/notePage',
        firstLines: {
          1: '[hold?] no clearance to restart',
          2: '[hold?] Wait for #3507 before rebasing and publishing',
          3: '[hold?] Axiom PR freeze retained',
          4: `[hold?] ${'x'.repeat(80)}…`,
          5: '[hold] STOP: do not merge PR 77',
        },
      },
      fullView: 'cleo focus T9922 --full',
      _withheld: { brainContext: 25000 },
    });
    expect(focus.params).toMatchObject({ allNotes: true });
  });

  it.each([
    '**Blocker:** T4 not merged',
    '- [ ] Hold merges',
    '“Hold” for QA',
    'hold: merges',
    'Next: hold the release',
    'PR is blocked by T9',
    '## Blockers\n- T4',
    '> Blocked on T9',
    '• Stop all merges',
    '1️⃣ Hold the release',
    '[Hold] waiting for owner',
    'Status: Blocked - needs owner',
    'Blocking: owner answer',
    'Merge is on hold until T4',
    '__Blocked__ by T2',
    'Do not merge PR 77 until QA signs off',
    'No npm deprecate now; revisit later. Do not start.',
    'Gates recorded for AC1 ONLY. DO NOT COMPLETE: AC2 needs a receipt',
    'AC2 and AC3 remain open. No merge until green.',
    'Reviewed; don’t dispatch past T9',
    'Never push this branch',
    'Preserve cloud hold D11294',
    'Continue T4061 hold',
    'No manual re-run. Holding new PRs.',
    'Rollout held until the owner answers',
  ])('prints an older note with this hold or blocker form whole: %s', async (text) => {
    process.argv = ['node', 'cleo', 'focus', 'T9922'];
    const focus = { ...makeRequest('focus', 'show', { id: 'T9922' }), sessionId: 'lead' };
    const stamp = '2026-12-24 05:00:00 UTC: ';
    const note = stamp + text;
    const ordinary = [
      `CI is green ${'x'.repeat(900)}`,
      'unblocked T7, stop-gap fix landed, hold music fixed',
      'Do not infer a release from this. It never merged.',
      ...['a', 'b', 'c'],
    ].map((n) => stamp + n);
    const { data } = await project(focus, async () =>
      makeSuccessResponse({ identity: { id: 'T9922' }, recentNotes: [note, ...ordinary] }),
    );
    expect(data).toMatchObject({
      recentNotes: [note, ...ordinary.slice(1)],
      olderNotes: {
        holds: { whole: 6, listed: 1, unclassified: 6 },
        firstLines: { 2: `[hold?] CI is green ${'x'.repeat(68)}…` },
      },
    });
  });

  it('bounds a long note history on lead focus and lists short ones whole', async () => {
    process.argv = ['node', 'cleo', 'focus', 'T9922'];
    const read = async (notes: string[]) => {
      const focus = { ...makeRequest('focus', 'show', { id: 'T9922' }), sessionId: 'lead' };
      const data = { identity: { id: 'T9922' }, recentNotes: notes };
      return (await project(focus, async () => makeSuccessResponse(data))).data;
    };
    const history = Array.from(
      { length: 230 },
      (_, i) => `${i % 3 ? 'Plain' : 'HOLD'} ${'z'.repeat(500)}`,
    );
    const long = await read(history);
    expect(long).toMatchObject({
      olderNotes: { holds: { whole: 13, listed: 217, unclassified: 153 } },
    });
    expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThan(16_000);
    // The list would cost more than these notes do.
    const short = ['1', '2', '3', '4', '5', '6'];
    const whole = await read(short);
    expect(whole).toMatchObject({ recentNotes: short });
    expect(whole).not.toHaveProperty('notesState');
  });

  it('leaves a worker focus as it was, with and without --full', async () => {
    const recentNotes = ['Do not merge PR 77 until QA signs off'];
    const record = { identity: { id: 'T9922' }, brainContext: 'long '.repeat(5000), recentNotes };
    const read = async () => {
      const focus = { ...makeRequest('focus', 'show', { id: 'T9922' }), sessionId: 'any' };
      process.argv = ['node', 'cleo', 'focus', 'T9922'];
      const { data } = await project(focus, () =>
        createBudgetEnforcement()(focus, async () => makeSuccessResponse(record)),
      );
      return { data, params: focus.params };
    };
    for (const full of [false, true]) {
      setProjectionOptOut(full);
      vi.mocked(lead.holdsLeadSeat).mockResolvedValue(false);
      const worker = await read();
      expect(worker.params).toEqual({ id: 'T9922' });
      expect(worker.data).toMatchObject({ _truncatedFields: ['recentNotes', 'brainContext'] });
      vi.mocked(lead.holdsLeadSeat).mockResolvedValue(true);
      expect(await read()).toMatchObject({ params: { allNotes: true }, data: { recentNotes } });
    }
  });

  it('bounds the criteria on lead show, never a criterion that states a hold', async () => {
    process.argv = ['node', 'cleo', 'show', 'T9922'];
    const show = { ...makeRequest('tasks', 'show', { taskId: 'T9922' }), sessionId: 'lead' };
    const acRows = Array.from({ length: 60 }, (_, i) => ({ alias: `AC${i + 1}`, text: 'Ship it' }));
    acRows[58] = { alias: 'AC59', text: 'HOLD until QA signs off' };
    const { data } = await project(show, async () =>
      makeSuccessResponse({ task: FULL_TASK, acRows }),
    );
    expect(data).toMatchObject({
      moreAcceptance: {
        count: 54,
        bytes: Buffer.byteLength(JSON.stringify(Array(54).fill('Ship it'))),
        fullView: 'cleo show T9922 --full',
      },
    });
    expect(data).toHaveProperty('acceptance', {
      ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`AC${n}`, 'Ship it'])),
      AC59: 'HOLD until QA signs off',
    });
  });

  it('bounds the ready wave on lead focus and counts the rest', async () => {
    process.argv = ['node', 'cleo', 'focus', 'T9922'];
    const focus = { ...makeRequest('focus', 'show', { id: 'T9922' }), sessionId: 'lead' };
    const readyWave = Array.from({ length: 8 }, (_, i) => ({ id: `T${i}`, title: 'Next' }));
    const { data } = await project(focus, async () =>
      makeSuccessResponse({ identity: { id: 'T9922' }, readyWave }),
    );
    expect(data).toMatchObject({
      readyWave: readyWave.slice(0, 3),
      moreReady: { count: 5, bytes: expect.any(Number) },
    });
  });

  it('states repeated row metadata once and keeps every omitted byte counted', async () => {
    const reason = 'Case-insensitive literal query terms in the named fields';
    const rows = ['lexical', 'fuzzy'].map((kind) => ({
      ...FULL_TASK,
      scope: 'feature',
      cancelledAt: '',
      createdAt: '2026-05-24T00:00:00.000Z',
      match: { kind, fields: ['title'], terms: ['lead'], reason },
    }));
    process.argv = ['node', 'cleo', 'find', 'lead'];
    const find = { ...makeRequest('tasks', 'find', {}), sessionId: 'lead' };
    const { data } = await project(find, async () =>
      makeSuccessResponse({ results: rows, searchType: 'lexical', query: 'lead' }),
    );
    const size = (value: string) => Buffer.byteLength(value);
    expect(data).toMatchObject({
      results: [
        { id: 'T9922', status: 'pending', match: { fields: ['title'] } },
        // A match kind that differs from the page's search type stays on its row.
        { match: { kind: 'fuzzy' } },
      ],
    });
    expect(data).toHaveProperty('_withheld', {
      'results/*/*':
        2 * (size(reason) + size('feature') + 24 + size(JSON.stringify(FULL_TASK.verification))) +
        size('lexical') +
        2 * size('["lead"]'),
      'results/*/acceptance': 2 * size(JSON.stringify(FULL_TASK.acceptance)),
      'results/*/description': 2 * size(FULL_TASK.description),
    });
    expect(JSON.stringify(data)).not.toContain(reason);
  });

  it('never calls criteria it prints withheld, and names the withheld prose', async () => {
    process.argv = ['node', 'cleo', 'show', 'T9922'];
    const show = { ...makeRequest('tasks', 'show', { taskId: 'T9922' }), sessionId: 'lead' };
    const { data } = await project(show, async () =>
      makeSuccessResponse({ task: FULL_TASK, acRows: [{ alias: 'AC1', text: 'Ship it' }] }),
    );
    expect(data).not.toHaveProperty('_withheld');
    expect(data).toHaveProperty('task._withheld', {
      '*': Buffer.byteLength(JSON.stringify(FULL_TASK.verification)),
      description: Buffer.byteLength(FULL_TASK.description),
    });
  });

  it('keeps reaps and live workers, with all records on --all or epic reads', async () => {
    process.argv = ['node', 'cleo', 'orchestrate', 'status'];
    const live = { recordId: 'w1', stoppedAt: null };
    const data = { workers: [live, { recordId: 'w2', stoppedAt: 'today' }], reapedLeads: ['T2'] };
    const status = { ...makeRequest('orchestrate', 'status'), sessionId: 'lead' };
    const next = async () => makeSuccessResponse(data);
    expect((await project(status, next)).data).toEqual({
      workers: [live],
      stoppedCount: 1,
      reapedLeads: ['T2'],
      fullView: 'cleo orchestrate status --all',
    });
    for (const params of [{ _projection: 'full' }, { epicId: 'T1' }]) {
      expect((await project({ ...status, params }, next)).data).toEqual(data);
    }
  });
});
