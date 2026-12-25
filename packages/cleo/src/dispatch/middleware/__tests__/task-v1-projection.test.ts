import { describe, expect, it, vi } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createTaskV1Projection } from '../task-v1-projection.js';

function request(operation: string): DispatchRequest {
  return {
    gateway: 'mutate',
    domain: 'tasks',
    operation,
    params: { taskId: 'T100' },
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

  it('does not emit an operation outside the task/v1 matrix', async () => {
    const emit = vi.fn(async () => undefined);
    const middleware = createTaskV1Projection(emit);
    const req = request('archive');
    await middleware(req, async () => response(req));
    expect(emit).not.toHaveBeenCalled();
  });

  it('skips loading the runtime emitter for plain tasks.update notes (T15739)', async () => {
    const middleware = createTaskV1Projection();
    const req: DispatchRequest = {
      ...request('update'),
      params: { taskId: 'T100', notes: 'plain progress note' },
    };
    const res = response(req);
    expect(await middleware(req, async () => res)).toBe(res);
  });
});
