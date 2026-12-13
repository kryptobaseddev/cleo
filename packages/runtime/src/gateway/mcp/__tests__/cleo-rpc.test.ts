/**
 * Host-side cleo-rpc handler tests (Unified MCP Hub Phase 1.6, R5).
 *
 * Covers: sender authentication, construction pins, envelope validation,
 * default-deny + the remote allowlist, org/project pinning, undeclared params,
 * all 6 reads, 3 writes and the approval-gated tasks.delete, the R5 non-waking
 * ask, mutation-grant claim binding + single use, signed confirm tickets (arg
 * hash, caller, org, project, exp, replay), idempotency (hit, miss, conflict,
 * expiry, caps) and generic error responses.
 */

import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { describe, expect, it } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import {
  CLEO_RPC_ERROR_MESSAGE,
  CLEO_RPC_IDEMPOTENCY_TTL_MS,
  CLEO_RPC_REMOTE_OPERATIONS,
  type CleoRpcCaller,
  type CleoRpcConfirmClaims,
  type CleoRpcErrorRecord,
  type CleoRpcGrantClaims,
  type CleoRpcHandlerOptions,
  type CleoRpcRequest,
  cleoRpcArgsSha256,
  createCleoRpcHandler,
  parseCleoRpcRequest,
} from '../cleo-rpc.js';
import { exposedOperations } from '../tools-list.js';

const ORG = 'org-a';
const PROJ = 'proj-1';
const KEY = 'nexus-host-key-1';
const AUTH = { senderKeyId: KEY };
const NOW_MS = Date.parse('2026-12-12T12:00:00Z');
const NOW_S = NOW_MS / 1000;

/** Params each read op declares in the registry (find/blockers/next declare none). */
const READ_PARAMS: Record<string, Record<string, unknown>> = {
  find: { query: 'x' },
  show: { taskId: 'T1' },
  list: { status: 'pending' },
  tree: { rootId: 'T1' },
  blockers: {},
  next: {},
};
const READS = Object.keys(READ_PARAMS);
const WRITES = ['add', 'complete', 'cancel'] as const;
const WRITE_PARAMS: Record<string, Record<string, unknown>> = {
  add: { title: 'x' },
  complete: { taskId: 'T1' },
  cancel: { taskId: 'T1' },
};

function fakeGateway(opts: { throwOnce?: unknown } = {}): {
  handler: GatewayHandler;
  calls: DispatchRequest[];
} {
  const calls: DispatchRequest[] = [];
  let toThrow = opts.throwOnce;
  const handler: GatewayHandler = {
    handle(req: DispatchRequest): Promise<DispatchResponse> {
      calls.push(req);
      if (toThrow !== undefined) {
        const e = toThrow;
        toThrow = undefined;
        return Promise.reject(e);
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

function opts(over: Partial<CleoRpcHandlerOptions> = {}): CleoRpcHandlerOptions {
  return {
    expectedOrgId: ORG,
    expectedProjectId: PROJ,
    allowedSenderKeyIds: [KEY],
    now: () => NOW_MS,
    ...over,
  };
}

function caller(over: Partial<CleoRpcCaller> = {}): CleoRpcCaller {
  return {
    org_id: ORG,
    project_id: PROJ,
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

/** A non-owner caller carrying a mutation grant. */
function grantCaller(over: Partial<CleoRpcCaller> = {}): CleoRpcCaller {
  return caller({
    owner_certified: false,
    mutation_grant: {
      grant_id: 'g1',
      signature: 'sig',
      expires_at: new Date(NOW_MS + 300_000).toISOString(),
    },
    ...over,
  });
}

function grantClaims(over: Partial<CleoRpcGrantClaims> = {}): CleoRpcGrantClaims {
  return { exp: NOW_S + 300, org_id: ORG, project_id: PROJ, agent_label: 'grok-bot', ...over };
}

function confirmClaims(
  params: Record<string, unknown>,
  over: Partial<CleoRpcConfirmClaims> = {},
): CleoRpcConfirmClaims {
  return {
    jti: 'ct-1',
    op: 'tasks.delete',
    args_sha256: cleoRpcArgsSha256(params),
    caller: 'grok-bot',
    org_id: ORG,
    project_id: PROJ,
    exp: NOW_S + 300,
    ...over,
  };
}

const addReq = (over: Partial<CleoRpcRequest> = {}) =>
  req({
    gateway: 'mutate',
    operation: 'add',
    params: { title: 'x' },
    caller: grantCaller(),
    ...over,
  });

describe('createCleoRpcHandler construction', () => {
  it.each([
    ['expectedOrgId missing', { expectedOrgId: undefined }],
    ['expectedOrgId blank', { expectedOrgId: '  ' }],
    ['expectedProjectId missing', { expectedProjectId: undefined }],
    ['expectedProjectId blank', { expectedProjectId: '' }],
    ['allowedSenderKeyIds missing', { allowedSenderKeyIds: undefined }],
    ['allowedSenderKeyIds empty', { allowedSenderKeyIds: [] }],
    ['allowedSenderKeyIds blank entry', { allowedSenderKeyIds: [' '] }],
  ])('throws when %s', (_name, over) => {
    const { handler } = fakeGateway();
    expect(() =>
      createCleoRpcHandler(handler, { ...opts(), ...over } as unknown as CleoRpcHandlerOptions),
    ).toThrow(TypeError);
    expect(() => createCleoRpcHandler(handler, undefined as never)).toThrow(TypeError);
  });
});

describe('cleo-rpc sender authentication', () => {
  it.each([
    ['missing auth', undefined],
    ['null auth', null],
    ['empty key id', { senderKeyId: '' }],
    ['unlisted key id', { senderKeyId: 'someone-else' }],
    ['non-string key id', { senderKeyId: 7 }],
  ])('refuses %s without dispatching, echoing or reading the envelope', async (_n, auth) => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    // Even a fully forged owner-certified body is refused for an unauthenticated sender.
    const res = await rpc.handle(req({ gateway: 'query', operation: 'show' }), auth as never);
    expect(res).toMatchObject({
      status: 'refused',
      reason: 'unauthenticated-sender',
      rpc_id: null,
    });
    expect(calls).toHaveLength(0);
  });

  it('accepts any listed sender key id', async () => {
    const { handler } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts({ allowedSenderKeyIds: ['k-a', KEY] }));
    const res = await rpc.handle(
      req({ gateway: 'query', operation: 'show', params: { taskId: 'T1' } }),
      { senderKeyId: 'k-a' },
    );
    expect(res.status).toBe('ok');
  });
});

describe('cleo-rpc envelope validation', () => {
  it('rejects non-object and malformed envelopes as invalid-envelope', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    for (const bad of [
      null,
      'x',
      [],
      { rpc_id: '' },
      { ...req({ gateway: 'query', operation: 'show' }), gateway: 'admin' },
    ]) {
      const res = await rpc.handle(bad, AUTH);
      expect(res.status).toBe('refused');
      if (res.status === 'refused') expect(res.reason).toBe('invalid-envelope');
    }
    const noCaller = await rpc.handle(
      { rpc_id: 'r9', gateway: 'query', domain: 'tasks', operation: 'show', params: {} },
      AUTH,
    );
    expect(noCaller).toMatchObject({ status: 'refused', reason: 'invalid-envelope', rpc_id: 'r9' });
    expect(calls).toHaveLength(0);
  });

  it('requires mutation_grant.expires_at and a string confirm_ticket', async () => {
    const base = {
      rpc_id: 'a',
      gateway: 'mutate',
      domain: 'tasks',
      operation: 'add',
      caller: caller({ owner_certified: false }),
    };
    expect(
      parseCleoRpcRequest({
        ...base,
        caller: { ...base.caller, mutation_grant: { grant_id: 'g', signature: 's' } },
      }).ok,
    ).toBe(false);
    expect(parseCleoRpcRequest({ ...base, caller: { ...base.caller, confirm_ticket: 5 } }).ok).toBe(
      false,
    );
    expect(
      parseCleoRpcRequest({ ...base, caller: { ...base.caller, confirm_ticket: '' } }).ok,
    ).toBe(false);
  });

  it('parses a full envelope and defaults params to {}', () => {
    const r = parseCleoRpcRequest({
      rpc_id: 'a',
      idempotency_key: 'k',
      gateway: 'mutate',
      domain: 'tasks',
      operation: 'add',
      caller: grantCaller({ confirm_ticket: 'tkt' }),
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.request.params).toEqual({});
      expect(r.request.caller.mutation_grant?.grant_id).toBe('g1');
      expect(r.request.caller.confirm_ticket).toBe('tkt');
    }
  });
});

describe('cleo-rpc default-deny and the remote allowlist', () => {
  it.each([
    ['tasks', 'update', 'mutate'],
    ['tasks', 'archive', 'mutate'],
    ['account', 'list', 'query'],
    ['provider', 'list', 'query'],
    ['sentient', 'propose.diff', 'query'],
    ['sentient', 'status', 'query'],
    ['sentient', 'propose.list', 'query'],
    ['sentient', 'propose.enable', 'mutate'],
    ['nope', 'nothing', 'query'],
  ] as const)('refuses %s.%s as not-exposed without dispatching', async (domain, operation, gateway) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ domain, operation, gateway }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'not-exposed', rpc_id: 'rpc-1' });
    expect(calls).toHaveLength(0);
  });

  it('keeps sentient.* off cleo-rpc even though stdio MCP exposes it', () => {
    const stdio = exposedOperations().map((o) => o.domain + '.' + o.operation);
    expect(stdio).toContain('sentient.propose.enable');
    expect(CLEO_RPC_REMOTE_OPERATIONS).toHaveLength(10);
    for (const op of CLEO_RPC_REMOTE_OPERATIONS) {
      expect(op.startsWith('tasks.')).toBe(true);
      expect(stdio).toContain(op);
    }
  });

  it('an op that is mcpExposed but not on the allowlist stays refused', async () => {
    const { handler, calls } = fakeGateway();
    const extra = {
      gateway: 'mutate',
      domain: 'tasks',
      operation: 'archive',
      description: 'x',
      tier: 0,
      idempotent: false,
      sessionRequired: false,
      requiredParams: [],
      params: [],
      mcpExposed: true,
    } as unknown as ReturnType<typeof exposedOperations>[number];
    const rpc = createCleoRpcHandler(
      handler,
      opts({ exposed: () => [...exposedOperations(), extra] }),
    );
    const res = await rpc.handle(req({ gateway: 'mutate', operation: 'archive' }), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'not-exposed' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a gateway that does not match the registry', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ gateway: 'mutate', operation: 'show' }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'gateway-mismatch' });
    expect(calls).toHaveLength(0);
  });
});

describe('cleo-rpc org and project pinning', () => {
  it('refuses a caller from another org', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ gateway: 'query', operation: 'show', caller: caller({ org_id: 'org-b' }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'org-mismatch' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a caller pinned to another project', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts({ expectedProjectId: 'proj-2' })).handle(
      req({ gateway: 'query', operation: 'show' }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'project-mismatch' });
    expect(calls).toHaveLength(0);
  });

  it('refuses mutations from another org/project even with a valid owner flag', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    for (const over of [{ org_id: 'org-b' }, { project_id: 'proj-9' }]) {
      const res = await rpc.handle(
        req({ gateway: 'mutate', operation: 'add', params: { title: 'x' }, caller: caller(over) }),
        AUTH,
      );
      expect(res.status).toBe('refused');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('cleo-rpc undeclared params', () => {
  it.each([
    ['query', 'show', { taskId: 'T1', bogus: 1 }],
    ['query', 'tree', { taskId: 'T1' }],
    ['mutate', 'add', { title: 'x', __admin: true }],
    ['mutate', 'complete', { taskId: 'T1', force: true }],
  ] as const)('refuses unknown keys on %s %s', async (gateway, operation, params) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ gateway, operation, params }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(calls).toHaveLength(0);
  });

  it('runs when every key is declared, and does not restrict ops that declare no params', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    expect(
      (
        await rpc.handle(
          req({ gateway: 'query', operation: 'show', params: { taskId: 'T1', history: true } }),
          AUTH,
        )
      ).status,
    ).toBe('ok');
    // tasks.find declares no params in the registry yet, so nothing to check against.
    expect(
      (await rpc.handle(req({ gateway: 'query', operation: 'find', params: { query: 'x' } }), AUTH))
        .status,
    ).toBe('ok');
    expect(calls).toHaveLength(2);
  });
});

describe('cleo-rpc reads (cleo:read)', () => {
  it.each(READS)('tasks.%s dispatches as source:mcp query with read scope only', async (op) => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    const res = await rpc.handle(
      req({
        gateway: 'query',
        operation: op,
        params: READ_PARAMS[op],
        caller: caller({ scopes: ['cleo:read'], owner_certified: false }),
      }),
      AUTH,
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
      params: READ_PARAMS[op],
    });
  });

  it.each(READS)('tasks.%s without cleo:read is refused (scope-missing)', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ gateway: 'query', operation: op, caller: caller({ scopes: ['cleo:write'] }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });
});

describe('cleo-rpc writes (cleo:write + owner or grant)', () => {
  it.each(WRITES)('tasks.%s runs for an owner-certified caller with cleo:write', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ gateway: 'mutate', operation: op, params: WRITE_PARAMS[op] }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'ok', tool: 'cleo_tasks_' + op });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ source: 'mcp', gateway: 'mutate', operation: op });
  });

  it.each(WRITES)('tasks.%s without cleo:write is refused (scope-missing)', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ gateway: 'mutate', operation: op, caller: caller({ scopes: ['cleo:read'] }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });

  it.each(
    WRITES,
  )('R5: tasks.%s with no grant returns a non-waking ask and never runs later', async (op) => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    const res = await rpc.handle(
      req({
        gateway: 'mutate',
        operation: op,
        params: WRITE_PARAMS[op],
        idempotency_key: 'k1',
        caller: caller({ owner_certified: false }),
      }),
      AUTH,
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
    expect(rpc.idempotencyEntries()).toBe(0);
    await rpc.handle(
      req({ gateway: 'query', operation: 'show', params: { taskId: 'T1' }, rpc_id: 'rpc-2' }),
      AUTH,
    );
    expect(calls.map((c) => c.operation)).toEqual(['show']);
  });
});

describe('cleo-rpc mutation grants (verified claims)', () => {
  const withClaims = (
    claims: CleoRpcGrantClaims | null,
    extra: Partial<CleoRpcHandlerOptions> = {},
  ) => {
    const gw = fakeGateway();
    const rpc = createCleoRpcHandler(
      gw.handler,
      opts({ verifyMutationGrant: () => claims, ...extra }),
    );
    return { ...gw, rpc };
  };

  it('control: a grant whose claims match is accepted', async () => {
    const { rpc, calls } = withClaims(grantClaims());
    expect((await rpc.handle(addReq(), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it('passes the grant and the request to the verifier', async () => {
    const seen: string[] = [];
    const { handler } = fakeGateway();
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        verifyMutationGrant: (g, r) => {
          seen.push(g.grant_id + ':' + r.rpc_id);
          return grantClaims();
        },
      }),
    );
    await rpc.handle(addReq(), AUTH);
    expect(seen).toEqual(['g1:rpc-1']);
  });

  it.each([
    ['expired exp', { exp: NOW_S - 1 }],
    ['exp at now', { exp: NOW_S }],
    ['NaN exp', { exp: Number.NaN }],
    ['string exp', { exp: String(NOW_S + 300) as unknown as number }],
    ['other org', { org_id: 'org-b' }],
    ['other project', { project_id: 'proj-9' }],
    ['other agent', { agent_label: 'someone-else' }],
    ['other op', { op: 'tasks.cancel' }],
    ['other args', { args_sha256: cleoRpcArgsSha256({ title: 'other' }) }],
  ] as const)('asks when verified claims have %s', async (_n, over) => {
    const { rpc, calls } = withClaims(grantClaims(over as Partial<CleoRpcGrantClaims>));
    expect(await rpc.handle(addReq(), AUTH)).toMatchObject({ status: 'ask', wake: false });
    expect(calls).toHaveLength(0);
  });

  it('accepts claims bound to the exact op and args', async () => {
    const { rpc, calls } = withClaims(
      grantClaims({ op: 'tasks.add', args_sha256: cleoRpcArgsSha256({ title: 'x' }) }),
    );
    expect((await rpc.handle(addReq(), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it('args binding is order-insensitive (stable JSON)', async () => {
    const params = { title: 'x', description: 'd' };
    const { rpc } = withClaims(
      grantClaims({ args_sha256: cleoRpcArgsSha256({ description: 'd', title: 'x' }) }),
    );
    expect((await rpc.handle(addReq({ params }), AUTH)).status).toBe('ok');
  });

  it('asks when the verifier returns null, throws, or is absent', async () => {
    const { rpc: nullRpc, calls } = withClaims(null);
    expect((await nullRpc.handle(addReq(), AUTH)).status).toBe('ask');
    const { handler } = fakeGateway();
    const throwing = createCleoRpcHandler(
      handler,
      opts({
        verifyMutationGrant: () => {
          throw new Error('bad key');
        },
      }),
    );
    expect((await throwing.handle(addReq(), AUTH)).status).toBe('ask');
    const none = createCleoRpcHandler(handler, opts());
    expect((await none.handle(addReq(), AUTH)).status).toBe('ask');
    expect(calls).toHaveLength(0);
  });

  it('asks when the envelope expires_at is expired or unparseable even if claims.exp is fine', async () => {
    const { rpc, calls } = withClaims(grantClaims());
    for (const expires_at of ['2026-12-12T11:59:59Z', 'not-a-date']) {
      const c = grantCaller();
      c.mutation_grant = {
        ...(c.mutation_grant as NonNullable<typeof c.mutation_grant>),
        expires_at,
      };
      expect((await rpc.handle(addReq({ caller: c }), AUTH)).status).toBe('ask');
    }
    expect(calls).toHaveLength(0);
  });

  it('a missing expires_at is an invalid envelope', async () => {
    const { rpc, calls } = withClaims(grantClaims());
    const c = grantCaller();
    c.mutation_grant = { grant_id: 'g1', signature: 'sig' } as never;
    expect(await rpc.handle(addReq({ caller: c }), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'invalid-envelope',
    });
    expect(calls).toHaveLength(0);
  });

  it('single_use: the jti is consumed once; a replay asks', async () => {
    const { rpc, calls } = withClaims(grantClaims({ single_use: true, jti: 'gj-1' }));
    expect((await rpc.handle(addReq(), AUTH)).status).toBe('ok');
    expect(rpc.consumedJtiEntries()).toBe(1);
    expect(await rpc.handle(addReq({ rpc_id: 'rpc-2' }), AUTH)).toMatchObject({
      status: 'ask',
      wake: false,
    });
    expect(calls).toHaveLength(1);
  });

  it('single_use without a jti asks', async () => {
    const { rpc, calls } = withClaims(grantClaims({ single_use: true }));
    expect((await rpc.handle(addReq(), AUTH)).status).toBe('ask');
    expect(calls).toHaveLength(0);
  });

  it('single_use: two concurrent uses of one grant run exactly once', async () => {
    const { rpc, calls } = withClaims(grantClaims({ single_use: true, jti: 'gj-race' }));
    const [a, b] = await Promise.all([
      rpc.handle(addReq({ rpc_id: 'r1' }), AUTH),
      rpc.handle(addReq({ rpc_id: 'r2' }), AUTH),
    ]);
    expect([a.status, b.status].sort()).toEqual(['ask', 'ok']);
    expect(calls).toHaveLength(1);
  });

  it('a rejected call does not burn a single-use grant', async () => {
    const { rpc, calls } = withClaims(
      grantClaims({ single_use: true, jti: 'gj-2', op: 'tasks.add' }),
    );
    // Wrong op: mismatch, not consumed.
    expect(
      (
        await rpc.handle(
          req({
            gateway: 'mutate',
            operation: 'cancel',
            params: { taskId: 'T1' },
            caller: grantCaller(),
          }),
          AUTH,
        )
      ).status,
    ).toBe('ask');
    expect(rpc.consumedJtiEntries()).toBe(0);
    expect((await rpc.handle(addReq(), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it('a reusable (non single_use) grant may run repeatedly until exp', async () => {
    const { rpc, calls } = withClaims(grantClaims({ jti: 'gj-3' }));
    await rpc.handle(addReq({ rpc_id: 'a' }), AUTH);
    await rpc.handle(addReq({ rpc_id: 'b' }), AUTH);
    expect(calls).toHaveLength(2);
    expect(rpc.consumedJtiEntries()).toBe(0);
  });

  it('single-use idempotency retry replays the cached result without re-spending the grant', async () => {
    const { rpc, calls } = withClaims(grantClaims({ single_use: true, jti: 'gj-4' }));
    const first = await rpc.handle(addReq({ idempotency_key: 'k1' }), AUTH);
    const retry = await rpc.handle(addReq({ rpc_id: 'rpc-2', idempotency_key: 'k1' }), AUTH);
    expect(first).toMatchObject({ status: 'ok', replayed: false });
    expect(retry).toMatchObject({ status: 'ok', replayed: true });
    expect(calls).toHaveLength(1);
  });
});

describe('cleo-rpc approval-gated tasks.delete (signed confirm ticket)', () => {
  const PARAMS = { taskId: 'T1' };
  const del = (over: Partial<CleoRpcRequest> = {}, c: Partial<CleoRpcCaller> = {}) =>
    req({
      gateway: 'mutate',
      operation: 'delete',
      params: PARAMS,
      caller: caller({ confirm_ticket: 'tkt', ...c }),
      ...over,
    });
  const withTicket = (claims: CleoRpcConfirmClaims | null) => {
    const gw = fakeGateway();
    const rpc = createCleoRpcHandler(gw.handler, opts({ verifyConfirmTicket: () => claims }));
    return { ...gw, rpc };
  };

  it('control: runs with cleo:write + owner + matching signed ticket', async () => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS));
    const res = await rpc.handle(del(), AUTH);
    expect(res).toMatchObject({ status: 'ok', tool: 'cleo_tasks_delete' });
    expect(calls[0]).toMatchObject({
      source: 'mcp',
      gateway: 'mutate',
      operation: 'delete',
      params: PARAMS,
    });
  });

  it('refuses without a ticket even for an owner-certified writer', async () => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS));
    const res = await rpc.handle(del({ caller: caller() }), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'confirm-ticket-required' });
    expect(calls).toHaveLength(0);
  });

  it('a bare boolean is no longer a confirm ticket', async () => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS));
    const forged = { ...del(), caller: { ...caller(), confirm_ticket_verified: true } };
    expect(await rpc.handle(forged, AUTH)).toMatchObject({
      status: 'refused',
      reason: 'confirm-ticket-required',
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses when no verifier is configured (fail closed)', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    expect(await rpc.handle(del(), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'confirm-ticket-required',
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['blank jti', { jti: '' }],
    ['other op', { op: 'tasks.cancel' }],
    ['other args hash', { args_sha256: cleoRpcArgsSha256({ taskId: 'T2' }) }],
    ['other caller', { caller: 'someone-else' }],
    ['other org', { org_id: 'org-b' }],
    ['other project', { project_id: 'proj-9' }],
    ['expired', { exp: NOW_S - 1 }],
    ['exp at now', { exp: NOW_S }],
    ['NaN exp', { exp: Number.NaN }],
  ] as const)('refuses a ticket with %s', async (_n, over) => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS, over as Partial<CleoRpcConfirmClaims>));
    expect(await rpc.handle(del(), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'confirm-ticket-invalid',
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses a ticket signed for different args than the request carries', async () => {
    const { rpc, calls } = withTicket(confirmClaims({ taskId: 'T1' }));
    const res = await rpc.handle(del({ params: { taskId: 'T1', cascade: true } }), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'confirm-ticket-invalid' });
    expect(calls).toHaveLength(0);
  });

  it('refuses when the verifier returns null or throws', async () => {
    const { rpc, calls } = withTicket(null);
    expect(await rpc.handle(del(), AUTH)).toMatchObject({ reason: 'confirm-ticket-invalid' });
    const { handler } = fakeGateway();
    const throwing = createCleoRpcHandler(
      handler,
      opts({
        verifyConfirmTicket: () => {
          throw new Error('bad sig');
        },
      }),
    );
    expect(await throwing.handle(del(), AUTH)).toMatchObject({ reason: 'confirm-ticket-invalid' });
    expect(calls).toHaveLength(0);
  });

  it('consumes the jti once: a replay is refused', async () => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS));
    expect((await rpc.handle(del(), AUTH)).status).toBe('ok');
    expect(rpc.consumedJtiEntries()).toBe(1);
    expect(await rpc.handle(del({ rpc_id: 'rpc-2' }), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'confirm-ticket-invalid',
    });
    expect(calls).toHaveLength(1);
  });

  it('two concurrent uses of one ticket run exactly once', async () => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS));
    const [a, b] = await Promise.all([
      rpc.handle(del({ rpc_id: 'r1' }), AUTH),
      rpc.handle(del({ rpc_id: 'r2' }), AUTH),
    ]);
    expect([a.status, b.status].sort()).toEqual(['ok', 'refused']);
    expect(calls).toHaveLength(1);
  });

  it('a refused attempt does not burn the ticket', async () => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS));
    expect((await rpc.handle(del({ params: { taskId: 'T9' } }), AUTH)).status).toBe('refused');
    expect(rpc.consumedJtiEntries()).toBe(0);
    expect((await rpc.handle(del(), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it('a retry with the same idempotency_key replays instead of re-spending the ticket', async () => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS));
    const a = await rpc.handle(del({ idempotency_key: 'k1' }), AUTH);
    const b = await rpc.handle(del({ rpc_id: 'rpc-2', idempotency_key: 'k1' }), AUTH);
    expect(a).toMatchObject({ status: 'ok', replayed: false });
    expect(b).toMatchObject({ status: 'ok', replayed: true });
    expect(calls).toHaveLength(1);
  });

  it('asks (not refuses) when the grant is missing, before checking the ticket', async () => {
    const { rpc, calls } = withTicket(confirmClaims(PARAMS));
    const res = await rpc.handle(del({}, { owner_certified: false }), AUTH);
    expect(res).toMatchObject({ status: 'ask', reason: 'mutation-grant-required', wake: false });
    expect(calls).toHaveLength(0);
  });

  it('a non-owner needs both a valid grant AND a valid ticket', async () => {
    const gw = fakeGateway();
    const rpc = createCleoRpcHandler(
      gw.handler,
      opts({
        verifyMutationGrant: () => grantClaims({ op: 'tasks.delete' }),
        verifyConfirmTicket: () => confirmClaims(PARAMS),
      }),
    );
    const c = grantCaller({ confirm_ticket: 'tkt' });
    expect((await rpc.handle(del({ caller: c }), AUTH)).status).toBe('ok');
    expect(gw.calls).toHaveLength(1);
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
    const rpc = createCleoRpcHandler(handler, opts());
    const first = await rpc.handle(add('r1', 'k1'), AUTH);
    const second = await rpc.handle(add('r2', 'k1'), AUTH);
    expect(calls).toHaveLength(1);
    expect(first).toMatchObject({ status: 'ok', replayed: false });
    expect(second).toMatchObject({ status: 'ok', replayed: true, rpc_id: 'r2' });
    if (first.status === 'ok' && second.status === 'ok')
      expect(second.response).toEqual(first.response);
  });

  it('dedupes concurrent duplicates to one dispatch', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    const [a, b] = await Promise.all([
      rpc.handle(add('r1', 'k1'), AUTH),
      rpc.handle(add('r2', 'k1'), AUTH),
    ]);
    expect(calls).toHaveLength(1);
    expect([a.status, b.status]).toEqual(['ok', 'ok']);
  });

  it('miss: separate keys (and keyless calls) execute independently', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    await rpc.handle(add('r1', 'k1'), AUTH);
    await rpc.handle(add('r2', 'k2'), AUTH);
    await rpc.handle(add('r3', undefined), AUTH);
    await rpc.handle(add('r4', undefined), AUTH);
    expect(calls).toHaveLength(4);
  });

  it('keys are scoped per caller agent', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    await rpc.handle(add('r1', 'k1'), AUTH);
    await rpc.handle({ ...add('r2', 'k1'), caller: caller({ agent_label: 'other-agent' }) }, AUTH);
    expect(calls).toHaveLength(2);
  });

  it('refuses a reused key with different params (idempotency-key-conflict)', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    await rpc.handle(add('r1', 'k1', { title: 'a' }), AUTH);
    const res = await rpc.handle(add('r2', 'k1', { title: 'b' }), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'idempotency-key-conflict' });
    expect(calls).toHaveLength(1);
  });

  it('expiry: entries purge after 10 minutes and the key runs again', async () => {
    const { handler, calls } = fakeGateway();
    let t = 1_000_000;
    const rpc = createCleoRpcHandler(handler, opts({ now: () => t }));
    await rpc.handle(add('r1', 'k1'), AUTH);
    expect(rpc.idempotencyEntries()).toBe(1);
    t += CLEO_RPC_IDEMPOTENCY_TTL_MS - 1;
    expect((await rpc.handle(add('r2', 'k1'), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(1);
    t += 1;
    expect(rpc.idempotencyEntries()).toBe(0);
    const again = await rpc.handle(add('r3', 'k1'), AUTH);
    expect(again).toMatchObject({ status: 'ok', replayed: false });
    expect(calls).toHaveLength(2);
  });

  it('cap: the idempotency cache evicts the oldest entry beyond maxCacheEntries', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts({ maxCacheEntries: 2 }));
    await rpc.handle(add('r1', 'k1'), AUTH);
    await rpc.handle(add('r2', 'k2'), AUTH);
    await rpc.handle(add('r3', 'k3'), AUTH);
    expect(rpc.idempotencyEntries()).toBe(2);
    expect(calls).toHaveLength(3);
    // k3 and k2 are still cached; k1 was evicted and runs again.
    expect(await rpc.handle(add('r4', 'k3'), AUTH)).toMatchObject({ replayed: true });
    expect(await rpc.handle(add('r5', 'k1'), AUTH)).toMatchObject({ replayed: false });
    expect(calls).toHaveLength(4);
  });

  it('cap: the consumed-jti cache is bounded too', async () => {
    const { handler } = fakeGateway();
    let n = 0;
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        maxCacheEntries: 2,
        verifyMutationGrant: () => grantClaims({ single_use: true, jti: 'j' + n++ }),
      }),
    );
    for (let i = 0; i < 5; i++) await rpc.handle(addReq({ rpc_id: 'r' + i }), AUTH);
    expect(rpc.consumedJtiEntries()).toBe(2);
  });

  it('a thrown dispatch is not cached: error, then the retry runs', async () => {
    const { handler, calls } = fakeGateway({ throwOnce: new Error('boom') });
    const rpc = createCleoRpcHandler(handler, opts());
    const first = await rpc.handle(add('r1', 'k1'), AUTH);
    expect(first).toMatchObject({ status: 'error', reason: 'dispatch-failed' });
    expect(rpc.idempotencyEntries()).toBe(0);
    expect((await rpc.handle(add('r2', 'k1'), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(2);
  });

  it('query ops are never cached', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts());
    const q = () =>
      req({ gateway: 'query', operation: 'show', params: { taskId: 'T1' }, idempotency_key: 'k1' });
    await rpc.handle(q(), AUTH);
    await rpc.handle(q(), AUTH);
    expect(calls).toHaveLength(2);
    expect(rpc.idempotencyEntries()).toBe(0);
  });
});

describe('cleo-rpc error responses never leak host details', () => {
  const SECRET = 'ENOENT /Users/keaton/.cleo/secrets.db SELECT token FROM keys password=hunter2';

  it('returns a generic message + opaque error_id and logs the raw error locally', async () => {
    const { handler } = fakeGateway({ throwOnce: new Error(SECRET) });
    const records: CleoRpcErrorRecord[] = [];
    const rpc = createCleoRpcHandler(handler, opts({ onError: (r) => records.push(r) }));
    const res = await rpc.handle(
      req({ gateway: 'query', operation: 'show', params: { taskId: 'T1' } }),
      AUTH,
    );
    expect(res).toMatchObject({
      status: 'error',
      reason: 'dispatch-failed',
      message: CLEO_RPC_ERROR_MESSAGE,
    });
    if (res.status !== 'error') throw new Error('expected error');
    expect(res.error_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const wire = JSON.stringify(res);
    for (const leak of ['hunter2', '/Users', 'SELECT', 'ENOENT', 'secrets.db']) {
      expect(wire).not.toContain(leak);
    }
    expect(records).toHaveLength(1);
    expect(records[0].errorId).toBe(res.error_id);
    expect(records[0].rpcId).toBe('rpc-1');
    expect((records[0].error as Error).message).toBe(SECRET);
  });

  it('non-Error throws are generic too, and each failure gets a distinct error_id', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const { handler } = fakeGateway({ throwOnce: { sql: SECRET } });
      const res = await createCleoRpcHandler(handler, opts()).handle(
        req({ gateway: 'query', operation: 'show', params: { taskId: 'T1' } }),
        AUTH,
      );
      expect(JSON.stringify(res)).not.toContain('hunter2');
      if (res.status === 'error') ids.add(res.error_id);
    }
    expect(ids.size).toBe(3);
  });

  it('a throwing onError callback does not change the response', async () => {
    const { handler } = fakeGateway({ throwOnce: new Error(SECRET) });
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        onError: () => {
          throw new Error('logger down');
        },
      }),
    );
    const res = await rpc.handle(
      req({ gateway: 'query', operation: 'show', params: { taskId: 'T1' } }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'error', message: CLEO_RPC_ERROR_MESSAGE });
  });

  it('a mutate dispatch failure is generic as well', async () => {
    const { handler } = fakeGateway({ throwOnce: new Error(SECRET) });
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ gateway: 'mutate', operation: 'add', params: { title: 'x' }, idempotency_key: 'k' }),
      AUTH,
    );
    expect(JSON.stringify(res)).not.toContain('hunter2');
    expect(res).toMatchObject({ status: 'error', message: CLEO_RPC_ERROR_MESSAGE });
  });
});
