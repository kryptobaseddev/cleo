/**
 * Every failed dispatch response carries `error.retryable` and `error.fix`
 * (`null` when none), stamped by the Dispatcher so every operation and
 * transport (MCP, HTTP, cleo-rpc, CLI) inherits them (T14867).
 *
 * @task T14867
 */

import type {
  DispatchError,
  DispatchRequest,
  DispatchResponse,
  DomainHandler,
} from '@cleocode/contracts/gateway';
import { describe, expect, it } from 'vitest';
import { Dispatcher } from '../dispatcher.js';

/** A tasks handler whose every operation fails with `error`. */
function failingTasks(error: DispatchError): Map<string, DomainHandler> {
  const fail = (operation: string): Promise<DispatchResponse> =>
    Promise.resolve({
      meta: {
        gateway: 'query',
        domain: 'tasks',
        operation,
        timestamp: '2026-12-13T00:00:00.000Z',
        duration_ms: 0,
        source: 'mcp',
        requestId: 'r',
      },
      success: false,
      error,
    });
  return new Map([['tasks', { query: fail, mutate: fail }]]);
}

function request(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    gateway: 'query',
    domain: 'tasks',
    operation: 'show',
    params: { taskId: 'T1' },
    source: 'mcp',
    requestId: 'req-1',
    ...over,
  };
}

describe('Dispatcher stamps error recovery (T14867)', () => {
  it('a failed operation without a fix carries retryable false and fix null', async () => {
    const dispatcher = new Dispatcher({
      handlers: failingTasks({ code: 'E_NOT_FOUND', exitCode: 4, message: 'Task T1 not found' }),
    });
    const response = await dispatcher.dispatch(request());
    expect(response.success).toBe(false);
    expect(response.error).toMatchObject({ retryable: false, fix: null });
    expect(JSON.parse(JSON.stringify(response)).error).toHaveProperty('fix', null);
  });

  it('keeps the operation fix and marks a busy store retryable', async () => {
    const dispatcher = new Dispatcher({
      handlers: failingTasks({
        code: 'E_STORE_IN_USE',
        message: 'store held',
        fix: '  cleo doctor store-holders  ',
      }),
    });
    const response = await dispatcher.dispatch(request());
    expect(response.error).toMatchObject({ retryable: true, fix: 'cleo doctor store-holders' });
  });

  it('stamps the dispatcher-level refusals too', async () => {
    const dispatcher = new Dispatcher({ handlers: new Map() });
    const unknown = await dispatcher.dispatch(request({ operation: 'no-such-op' }));
    expect(unknown.error).toMatchObject({
      code: 'E_INVALID_OPERATION',
      retryable: false,
      fix: null,
    });
    const noHandler = await dispatcher.dispatch(request());
    expect(noHandler.error).toMatchObject({ code: 'E_NO_HANDLER', retryable: false, fix: null });
  });
});
