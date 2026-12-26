/**
 * Unit tests for the MVI record projection middleware
 * (T9922 / Saga T9855 / E8.3).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setFieldContext } from '../../../cli/field-context.js';
import { resetProjectionOptOut, setProjectionOptOut } from '../../../cli/projection-context.js';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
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
