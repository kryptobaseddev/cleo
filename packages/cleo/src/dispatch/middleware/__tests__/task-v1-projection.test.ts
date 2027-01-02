import { drainWarnings } from '@cleocode/core/output';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createTaskV1Projection } from '../task-v1-projection.js';

const { mockEmitLocal, mockMcpFactory } = vi.hoisted(() => ({
  mockEmitLocal: vi.fn(async () => undefined),
  mockMcpFactory: vi.fn(),
}));

vi.mock('@cleocode/runtime/gateway/mcp/task-v1-emitter', () => {
  mockMcpFactory();
  return { emitLocalTaskV1Projection: mockEmitLocal };
});

function request(
  operation: string,
  params: Record<string, unknown> = { taskId: 'T100' },
): DispatchRequest {
  return {
    gateway: 'mutate',
    domain: 'tasks',
    operation,
    params,
    source: 'cli',
    requestId: `req-${operation}`,
  };
}

function response(request: DispatchRequest): DispatchResponse {
  return {
    meta: {
      gateway: request.gateway,
      domain: request.domain,
      operation: request.operation,
      timestamp: '2026-12-22T00:00:00.000Z',
      duration_ms: 1,
      source: request.source,
      requestId: request.requestId,
    },
    success: true,
    data: {},
  };
}

describe('task/v1 dispatch middleware', () => {
  beforeEach(() => {
    mockEmitLocal.mockClear();
  });

  it('emits a mapped operation after its canonical result and preserves the response', async () => {
    const emit = vi.fn(async () => undefined);
    const middleware = createTaskV1Projection(emit);
    const req = request('claim');
    const res = response(req);
    expect(await middleware(req, async () => res)).toBe(res);
    expect(emit).toHaveBeenCalledOnce();
    expect(emit.mock.calls[0]?.[0]).toBe(req);
    expect(emit.mock.calls[0]?.[1]).toBe(res);
  });

  it('shows a refused notice with its reason in the answer, and the command still succeeds', async () => {
    drainWarnings();
    const middleware = createTaskV1Projection(async () => {
      throw new Error('agentmbx/core send failed: TASK_PROJECT_REQUIRED: needs one project');
    });
    const req = request('complete');
    const res = response(req);
    expect(await middleware(req, async () => res)).toBe(res);
    expect(drainWarnings()).toEqual([
      {
        code: 'W_TASK_NOTICE_FAILED',
        message: expect.stringContaining('TASK_PROJECT_REQUIRED: needs one project'),
      },
    ]);
  });

  it('does not warn when a claim holder has no address, so that no notice was made', async () => {
    drainWarnings();
    const middleware = createTaskV1Projection(async () => {
      throw Object.assign(new Error('no address'), { name: 'UnaddressedHolderError' });
    });
    const req = request('claim');
    await middleware(req, async () => response(req));
    expect(drainWarnings()).toBeUndefined();
  });

  it('does not emit an operation outside the task/v1 matrix', async () => {
    const emit = vi.fn(async () => undefined);
    const middleware = createTaskV1Projection(emit);
    const req = request('archive');
    await middleware(req, async () => response(req));
    expect(emit).not.toHaveBeenCalled();
  });

  it('skips loading @cleocode/runtime/gateway/mcp/task-v1-emitter for plain tasks.update notes (T15739)', async () => {
    const prev = process.env['CLEO_AGENTMBX_DISABLE'];
    delete process.env['CLEO_AGENTMBX_DISABLE'];
    try {
      const middleware = createTaskV1Projection();
      const plain = request('update', { taskId: 'T100', notes: 'plain progress note' });
      const res = response(plain);
      expect(await middleware(plain, async () => res)).toBe(res);
      expect(mockMcpFactory).not.toHaveBeenCalled();
      expect(mockEmitLocal).not.toHaveBeenCalled();

      const blocked = request('update', { taskId: 'T100', status: 'blocked' });
      await middleware(blocked, async () => response(blocked));
      expect(mockEmitLocal).toHaveBeenCalledOnce();
    } finally {
      if (prev === undefined) delete process.env['CLEO_AGENTMBX_DISABLE'];
      else process.env['CLEO_AGENTMBX_DISABLE'] = prev;
    }
  });
});
