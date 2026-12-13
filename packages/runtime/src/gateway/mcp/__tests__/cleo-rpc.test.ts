/**
 * Host-side cleo-rpc handler tests (Unified MCP Hub Phase 1.6, R5).
 *
 * Covers: envelope validation, default-deny of non-mcpExposed ops, all 6 reads,
 * 3 writes and the approval-gated tasks.delete, the R5 non-waking ask when a
 * mutation grant is missing, the confirm-ticket refusal, and the 10-minute
 * idempotency_key dedupe (hit, miss, conflict, expiry).
 */

import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { describe, expect, it } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import {
  CLEO_RPC_IDEMPOTENCY_TTL_MS,
  type CleoRpcCaller,
  type CleoRpcRequest,
  createCleoRpcHandler,
  parseCleoRpcRequest,
} from '../cleo-rpc.js';

const READS = ['find', 'show', 'list', 'tree', 'blockers', 'next'] as const;
const WRITES = ['add', 'complete', 'cancel'] as const;

function fakeGateway(opts: { throwOnce?: boolean } = {}): {
  handler: GatewayHandler;
  calls: DispatchRequest[];
} {
  const calls: DispatchRequest[] = [];
  let shouldThrow = opts.throwOnce === true;
  const handler: GatewayHandler = {
    handle(req: DispatchRequest): Promise<DispatchResponse> {
      calls.push(req);
      if (shouldThrow) {
        shouldThrow = false;
        return Promise.reject(new Error('boom'));
      }
      return Promise.resolve({
        meta: {
          gateway: req.gateway,
          domain: req.domain,
          operation: req.operation,
          timestamp: '2026-12-12T00:00:00.000Z',
          duration_ms: 1,
          source: req.source,
          requestId: req.requestId,
        },
        success: true,
        data: { call: calls.length },
      });
    },
  };
  return { handler, calls };
}

function caller(over: Partial<CleoRpcCaller> = {}): CleoRpcCaller {
  return {
    org_id: 'org-a',
    project_id: 'proj-1',
    agent_label: 'grok-bot',
    scopes: ['cleo:read', 'cleo:write'],
    owner_certified: true,
    ...over,
  };
}

function req(
  over: Partial<CleoRpcRequest> & Pick<CleoRpcRequest, 'gateway' | 'operation'>,
): CleoRpcRequest {
  return { rpc_id: 'rpc-1', domain: 'tasks', params: {}, caller: caller(), ...over };
}

describe('cleo-rpc envelope validation', () => {
  it('rejects non-object and malformed envelopes as invalid-envelope', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    for (const bad of [
      null,
      'x',
      [],
      { rpc_id: '' },
      { ...req({ gateway: 'query', operation: 'show' }), gateway: 'admin' },
    ]) {
      const res = await rpc.handle(bad);
      expect(res.status).toBe('refused');
      if (res.status === 'refused') expect(res.reason).toBe('invalid-envelope');
    }
    const noCaller = await rpc.handle({
      rpc_id: 'r9',
      gateway: 'query',
      domain: 'tasks',
      operation: 'show',
      params: {},
    });
    expect(noCaller).toMatchObject({ status: 'refused', reason: 'invalid-envelope', rpc_id: 'r9' });
    expect(calls).toHaveLength(0);
  });

  it('parses a full envelope and defaults params to {}', () => {
    const r = parseCleoRpcRequest({
      rpc_id: 'a',
      idempotency_key: 'k',
      gateway: 'mutate',
      domain: 'tasks',
      operation: 'add',
      caller: caller({
        mutation_grant: { grant_id: 'g', signature: 's' },
        confirm_ticket_verified: false,
      }),
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.request.params).toEqual({});
      expect(r.request.caller.mutation_grant?.grant_id).toBe('g');
    }
  });
});

describe('cleo-rpc default-deny (same filter as stdio MCP)', () => {
  it.each([
    ['tasks', 'update', 'mutate'],
    ['tasks', 'archive', 'mutate'],
    ['account', 'list', 'query'],
    ['provider', 'list', 'query'],
    ['sentient', 'propose.diff', 'query'],
    ['nope', 'nothing', 'query'],
  ] as const)('refuses %s.%s as not-exposed without dispatching', async (domain, operation, gateway) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler).handle(req({ domain, operation, gateway }));
    expect(res).toMatchObject({ status: 'refused', reason: 'not-exposed', rpc_id: 'rpc-1' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a gateway that does not match the registry', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler).handle(
      req({ gateway: 'mutate', operation: 'show' }),
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'gateway-mismatch' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a caller pinned to another project when expectedProjectId is set', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, { expectedProjectId: 'proj-2' });
    const res = await rpc.handle(req({ gateway: 'query', operation: 'show' }));
    expect(res).toMatchObject({ status: 'refused', reason: 'project-mismatch' });
    expect(calls).toHaveLength(0);
  });
});

describe('cleo-rpc reads (cleo:read)', () => {
  it.each(READS)('tasks.%s dispatches as source:mcp query with read scope only', async (op) => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    const res = await rpc.handle(
      req({
        gateway: 'query',
        operation: op,
        params: { taskId: 'T1' },
        caller: caller({ scopes: ['cleo:read'], owner_certified: false }),
      }),
    );
    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.tool).toBe('cleo_tasks_' + op);
      expect(res.replayed).toBe(false);
      expect(res.response.success).toBe(true);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      source: 'mcp',
      gateway: 'query',
      domain: 'tasks',
      operation: op,
      requestId: 'rpc-1',
      params: { taskId: 'T1' },
    });
  });

  it.each(READS)('tasks.%s without cleo:read is refused (scope-missing)', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler).handle(
      req({ gateway: 'query', operation: op, caller: caller({ scopes: ['cleo:write'] }) }),
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });
});

describe('cleo-rpc writes (cleo:write + mutation grant)', () => {
  it.each(WRITES)('tasks.%s runs for an owner-certified caller with cleo:write', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler).handle(
      req({ gateway: 'mutate', operation: op }),
    );
    expect(res).toMatchObject({ status: 'ok', tool: 'cleo_tasks_' + op });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ source: 'mcp', gateway: 'mutate', operation: op });
  });

  it.each(WRITES)('tasks.%s without cleo:write is refused (scope-missing)', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler).handle(
      req({ gateway: 'mutate', operation: op, caller: caller({ scopes: ['cleo:read'] }) }),
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });

  it.each(
    WRITES,
  )('R5: tasks.%s with no grant returns a non-waking ask and never runs later', async (op) => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    const res = await rpc.handle(
      req({
        gateway: 'mutate',
        operation: op,
        idempotency_key: 'k1',
        caller: caller({ owner_certified: false }),
      }),
    );
    expect(res).toEqual({
      version: 'cleo-rpc/v1',
      status: 'ask',
      reason: 'mutation-grant-required',
      rpc_id: 'rpc-1',
      tool: 'cleo_tasks_' + op,
      wake: false,
    });
    expect(calls).toHaveLength(0);
    // Nothing queued: no cache entry, and a later unrelated call does not flush it.
    expect(rpc.idempotencyEntries()).toBe(0);
    await rpc.handle(req({ gateway: 'query', operation: 'show', rpc_id: 'rpc-2' }));
    expect(calls.map((c) => c.operation)).toEqual(['show']);
  });

  it('accepts a verified owner-signed mutation grant', async () => {
    const { handler, calls } = fakeGateway();
    const seen: string[] = [];
    const rpc = createCleoRpcHandler(handler, {
      verifyMutationGrant: (g) => {
        seen.push(g.grant_id);
        return g.signature === 'good';
      },
    });
    const ok = await rpc.handle(
      req({
        gateway: 'mutate',
        operation: 'add',
        caller: caller({
          owner_certified: false,
          mutation_grant: { grant_id: 'g1', signature: 'good' },
        }),
      }),
    );
    expect(ok.status).toBe('ok');
    const bad = await rpc.handle(
      req({
        gateway: 'mutate',
        operation: 'add',
        caller: caller({
          owner_certified: false,
          mutation_grant: { grant_id: 'g2', signature: 'bad' },
        }),
      }),
    );
    expect(bad.status).toBe('ask');
    expect(seen).toEqual(['g1', 'g2']);
    expect(calls).toHaveLength(1);
  });

  it('fails closed: grants without a verifier, expired grants, or a throwing verifier → ask', async () => {
    const { handler, calls } = fakeGateway();
    const grantCaller = (expires_at?: string) =>
      caller({
        owner_certified: false,
        mutation_grant: { grant_id: 'g', signature: 'good', ...(expires_at ? { expires_at } : {}) },
      });
    const noVerifier = createCleoRpcHandler(handler);
    expect(
      (await noVerifier.handle(req({ gateway: 'mutate', operation: 'add', caller: grantCaller() })))
        .status,
    ).toBe('ask');
    const now = Date.parse('2026-12-12T12:00:00Z');
    const verifying = createCleoRpcHandler(handler, {
      now: () => now,
      verifyMutationGrant: () => true,
    });
    expect(
      (
        await verifying.handle(
          req({ gateway: 'mutate', operation: 'add', caller: grantCaller('2026-12-12T11:59:59Z') }),
        )
      ).status,
    ).toBe('ask');
    expect(
      (
        await verifying.handle(
          req({ gateway: 'mutate', operation: 'add', caller: grantCaller('2026-12-12T12:05:00Z') }),
        )
      ).status,
    ).toBe('ok');
    const throwing = createCleoRpcHandler(handler, {
      verifyMutationGrant: () => {
        throw new Error('bad key');
      },
    });
    expect(
      (await throwing.handle(req({ gateway: 'mutate', operation: 'add', caller: grantCaller() })))
        .status,
    ).toBe('ask');
    expect(calls).toHaveLength(1);
  });
});

describe('cleo-rpc approval-gated tasks.delete', () => {
  it('refuses without confirm_ticket_verified even for an owner-certified writer', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    for (const confirm of [undefined, false] as const) {
      const res = await rpc.handle(
        req({
          gateway: 'mutate',
          operation: 'delete',
          params: { taskId: 'T1' },
          caller: caller(confirm === undefined ? {} : { confirm_ticket_verified: confirm }),
        }),
      );
      expect(res).toMatchObject({ status: 'refused', reason: 'confirm-ticket-required' });
    }
    expect(calls).toHaveLength(0);
  });

  it('asks (not refuses) when the grant is missing, before checking the ticket', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler).handle(
      req({
        gateway: 'mutate',
        operation: 'delete',
        caller: caller({ owner_certified: false, confirm_ticket_verified: true }),
      }),
    );
    expect(res).toMatchObject({ status: 'ask', reason: 'mutation-grant-required', wake: false });
    expect(calls).toHaveLength(0);
  });

  it('runs with cleo:write + grant + verified confirm ticket', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler).handle(
      req({
        gateway: 'mutate',
        operation: 'delete',
        params: { taskId: 'T1' },
        caller: caller({ confirm_ticket_verified: true }),
      }),
    );
    expect(res).toMatchObject({ status: 'ok', tool: 'cleo_tasks_delete' });
    expect(calls[0]).toMatchObject({
      source: 'mcp',
      gateway: 'mutate',
      operation: 'delete',
      params: { taskId: 'T1' },
    });
  });
});

describe('cleo-rpc 10-minute idempotency_key dedupe', () => {
  const add = (
    rpc_id: string,
    key: string | undefined,
    params: Record<string, unknown> = { title: 'x' },
  ) =>
    req({
      gateway: 'mutate',
      operation: 'add',
      rpc_id,
      params,
      ...(key ? { idempotency_key: key } : {}),
    });

  it('hit: the same key replays the cached LAFS response without re-running', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    const first = await rpc.handle(add('r1', 'k1'));
    const second = await rpc.handle(add('r2', 'k1'));
    expect(calls).toHaveLength(1);
    expect(first).toMatchObject({ status: 'ok', replayed: false });
    expect(second).toMatchObject({ status: 'ok', replayed: true, rpc_id: 'r2' });
    if (first.status === 'ok' && second.status === 'ok')
      expect(second.response).toEqual(first.response);
  });

  it('dedupes concurrent duplicates to one dispatch', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    const [a, b] = await Promise.all([rpc.handle(add('r1', 'k1')), rpc.handle(add('r2', 'k1'))]);
    expect(calls).toHaveLength(1);
    expect([a.status, b.status]).toEqual(['ok', 'ok']);
  });

  it('miss: separate keys (and keyless calls) execute independently', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    await rpc.handle(add('r1', 'k1'));
    await rpc.handle(add('r2', 'k2'));
    await rpc.handle(add('r3', undefined));
    await rpc.handle(add('r4', undefined));
    expect(calls).toHaveLength(4);
  });

  it('keys are scoped per caller (org, project, agent)', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    await rpc.handle(add('r1', 'k1'));
    await rpc.handle({ ...add('r2', 'k1'), caller: caller({ agent_label: 'other-agent' }) });
    await rpc.handle({ ...add('r3', 'k1'), caller: caller({ org_id: 'org-b' }) });
    expect(calls).toHaveLength(3);
  });

  it('refuses a reused key with different params (idempotency-key-conflict)', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    await rpc.handle(add('r1', 'k1', { title: 'a' }));
    const res = await rpc.handle(add('r2', 'k1', { title: 'b' }));
    expect(res).toMatchObject({ status: 'refused', reason: 'idempotency-key-conflict' });
    expect(calls).toHaveLength(1);
  });

  it('expiry: entries purge after 10 minutes and the key runs again', async () => {
    const { handler, calls } = fakeGateway();
    let t = 1_000_000;
    const rpc = createCleoRpcHandler(handler, { now: () => t });
    await rpc.handle(add('r1', 'k1'));
    expect(rpc.idempotencyEntries()).toBe(1);
    t += CLEO_RPC_IDEMPOTENCY_TTL_MS - 1;
    expect((await rpc.handle(add('r2', 'k1'))).status).toBe('ok');
    expect(calls).toHaveLength(1);
    t += 1;
    expect(rpc.idempotencyEntries()).toBe(0);
    const again = await rpc.handle(add('r3', 'k1'));
    expect(again).toMatchObject({ status: 'ok', replayed: false });
    expect(calls).toHaveLength(2);
  });

  it('a thrown dispatch is not cached: error, then the retry runs', async () => {
    const { handler, calls } = fakeGateway({ throwOnce: true });
    const rpc = createCleoRpcHandler(handler);
    const first = await rpc.handle(add('r1', 'k1'));
    expect(first).toMatchObject({ status: 'error', reason: 'dispatch-failed', message: 'boom' });
    expect(rpc.idempotencyEntries()).toBe(0);
    expect((await rpc.handle(add('r2', 'k1'))).status).toBe('ok');
    expect(calls).toHaveLength(2);
  });

  it('query ops are never cached', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler);
    await rpc.handle(req({ gateway: 'query', operation: 'show', idempotency_key: 'k1' }));
    await rpc.handle(req({ gateway: 'query', operation: 'show', idempotency_key: 'k1' }));
    expect(calls).toHaveLength(2);
    expect(rpc.idempotencyEntries()).toBe(0);
  });
});
