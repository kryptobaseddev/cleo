/**
 * The claim heartbeat renews a bound session's leases after its successful
 * mutations (T12502) and before its reads (T14546), and never on failed
 * mutations or unbound calls.
 *
 * @task T12502
 * @task T14546
 */

import { describe, expect, it, vi } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createClaimHeartbeat, isPureReadClaimOp } from '../claim-heartbeat.js';

function request(gateway: DispatchRequest['gateway'], sessionId?: string): DispatchRequest {
  return {
    gateway,
    domain: 'tasks',
    operation: 'update',
    params: {},
    source: 'cli',
    requestId: 'req-1',
    ...(sessionId ? { sessionId } : {}),
  };
}

function response(success: boolean): DispatchResponse {
  return {
    meta: {
      gateway: 'mutate',
      domain: 'tasks',
      operation: 'update',
      timestamp: '2026-09-29T00:00:00.000Z',
      duration_ms: 1,
      source: 'cli',
      requestId: 'req-1',
    },
    success,
    data: {},
  };
}

describe('createClaimHeartbeat (T12502)', () => {
  it('renews after a successful mutation by a bound session', async () => {
    const renew = vi.fn(async () => undefined);
    const res = await createClaimHeartbeat(renew)(request('mutate', 'ses-a'), async () =>
      response(true),
    );
    expect(res.success).toBe(true);
    expect(renew).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'ses-a' }), 'ses-a');
  });

  it('T15902 does not renew a lease after observing or switching sessions on resume', async () => {
    const renew = vi.fn(async () => undefined);
    for (const sessionId of ['ses-a', 'ses-b']) {
      const resume = {
        ...request('mutate', 'ses-a'),
        domain: 'session' as const,
        operation: 'resume',
        params: { sessionId },
      };
      const result = await createClaimHeartbeat(renew)(resume, async () => response(true));
      expect(result.success).toBe(true);
    }
    expect(renew).not.toHaveBeenCalled();
  });

  it('does not renew on failed mutations or unbound calls', async () => {
    const renew = vi.fn(async () => undefined);
    const heartbeat = createClaimHeartbeat(renew);
    await heartbeat(request('mutate', 'ses-a'), async () => response(false));
    await heartbeat(request('mutate'), async () => response(true));
    await heartbeat(request('query'), async () => response(true));
    expect(renew).not.toHaveBeenCalled();
  });

  it("a bound session's read beats once, before it dispatches, whatever the read returns (T14546)", async () => {
    const order: string[] = [];
    const renew = vi.fn(async (req: DispatchRequest) => {
      order.push(`renew:${req.gateway}`);
    });
    const res = await createClaimHeartbeat(renew)(request('query', 'ses-a'), async () => {
      order.push('read');
      return response(false);
    });
    expect(res.success).toBe(false);
    expect(order).toEqual(['renew:query', 'read']);
  });

  it('a failing or stalled renewal never fails or holds a read (T14546)', async () => {
    const failing = vi.fn(async () => {
      throw new Error('store locked');
    });
    expect(
      (await createClaimHeartbeat(failing)(request('query', 'ses-a'), async () => response(true)))
        .success,
    ).toBe(true);
    const stalled = vi.fn(() => new Promise<void>(() => undefined));
    const started = Date.now();
    await createClaimHeartbeat(stalled, 20)(request('query', 'ses-a'), async () => response(true));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('a failing renewal never fails the command', async () => {
    const renew = vi.fn(async () => {
      throw new Error('store locked');
    });
    const res = await createClaimHeartbeat(renew)(request('mutate', 'ses-a'), async () =>
      response(true),
    );
    expect(res.success).toBe(true);
  });

  it('a stalled renewal does not hold the response past the budget', async () => {
    const renew = vi.fn(() => new Promise<void>(() => undefined));
    const started = Date.now();
    const res = await createClaimHeartbeat(renew, 20)(request('mutate', 'ses-a'), async () =>
      response(true),
    );
    expect(res.success).toBe(true);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('pure-read claim ops skip the heartbeat (T14863)', () => {
  it('a bound read of tasks.claim.show never renews; other reads still do', async () => {
    const renew = vi.fn(async () => undefined);
    const heartbeat = createClaimHeartbeat(renew);
    const show: DispatchRequest = { ...request('query', 'ses-a'), operation: 'claim.show' };
    await heartbeat(show, async () => response(true));
    expect(renew).not.toHaveBeenCalled();
    await heartbeat(request('query', 'ses-a'), async () => response(true));
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it.each([
    2, 0,
  ])('never renews a bound session before a board read with limit %i', async (limit) => {
    const renew = vi.fn(async () => undefined);
    const board: DispatchRequest = {
      ...request('query', 'ses-a'),
      source: 'mcp',
      domain: 'session',
      operation: 'board',
      params: { limit },
    };
    const result = await createClaimHeartbeat(renew)(board, async () => response(limit > 0));
    expect(result.success).toBe(limit > 0);
    expect(renew).not.toHaveBeenCalled();
  });

  it.each([
    'status',
    'show',
    'list',
    'find',
    'handoff.show',
    'briefing.show',
    'board',
    'job.list',
  ])('T15907 keeps session.%s passive even when an observer is bound', async (operation) => {
    const renew = vi.fn(async () => undefined);
    const heartbeat = createClaimHeartbeat(renew);
    for (const source of ['cli', 'mcp'] as const) {
      const read: DispatchRequest = {
        ...request('query', 'ses-observer'),
        source,
        domain: 'session',
        operation,
        params: { sessionId: 'ses-peer' },
      };
      for (const success of [true, false]) {
        const result = await heartbeat(read, async () => response(success));
        expect(result.success).toBe(success);
      }
    }
    expect(renew).not.toHaveBeenCalled();
  });

  it('isPureReadClaimOp matches only the query form', () => {
    expect(isPureReadClaimOp({ gateway: 'query', domain: 'session', operation: 'job.list' })).toBe(
      true,
    );
    expect(isPureReadClaimOp({ gateway: 'mutate', domain: 'session', operation: 'job.hold' })).toBe(
      false,
    );
    expect(isPureReadClaimOp({ gateway: 'query', domain: 'tasks', operation: 'claim.show' })).toBe(
      true,
    );
    expect(isPureReadClaimOp({ gateway: 'mutate', domain: 'tasks', operation: 'claim' })).toBe(
      false,
    );
    expect(isPureReadClaimOp({ gateway: 'query', domain: 'tasks', operation: 'show' })).toBe(false);
  });
});
