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
import { createTestDb } from '@cleocode/core/store/__tests__/test-db-helper.js';
import { createCleoRpcGrantStore } from '@cleocode/core/store/rpc-grant-usage.js';
import { getNativeTasksDb } from '@cleocode/core/store/sqlite.js';
import { createTaskV1ReplayStore } from '@cleocode/core/store/task-operation-results.js';
import { describe, expect, it } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import {
  CLEO_RPC_BATCH_PARAMS,
  CLEO_RPC_ERROR_MESSAGE,
  CLEO_RPC_IDEMPOTENCY_TTL_MS,
  CLEO_RPC_MAX_BATCH_ENTRIES,
  CLEO_RPC_REMOTE_OPERATIONS,
  CLEO_RPC_SESSION_BOUND_OPERATIONS,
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
    verifyMutationGrant: (_grant, r) => grantClaims({ agent_label: r.caller.agent_label }),
    ...over,
  };
}

/** A caller as Nexus sends it: never owner certified, with a mutation grant. */
function caller(over: Partial<CleoRpcCaller> = {}): CleoRpcCaller {
  return {
    org_id: ORG,
    project_id: PROJ,
    agent_label: 'grok-bot',
    scopes: ['cleo:read', 'cleo:write'],
    owner_certified: false,
    mutation_grant: {
      grant_id: 'g1',
      signature: 'sig',
      expires_at: new Date(NOW_MS + 300_000).toISOString(),
    },
    ...over,
  };
}

let autoIdem = 0;

/**
 * Build a request. Mutate requests get a fresh idempotency_key unless the test
 * sets one (or sets it to undefined), since every remote mutation needs one.
 */
function req(
  over: Partial<CleoRpcRequest> & Pick<CleoRpcRequest, 'gateway' | 'operation'>,
): CleoRpcRequest {
  const auto =
    over.gateway === 'mutate' && !('idempotency_key' in over)
      ? { idempotency_key: 'auto-' + ++autoIdem }
      : {};
  return { rpc_id: 'rpc-1', domain: 'tasks', params: {}, caller: caller(), ...auto, ...over };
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
    caller: caller(),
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
      caller: caller({ mutation_grant: undefined }),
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
      caller: caller({ confirm_ticket: 'tkt' }),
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
    ['tasks', 'archive', 'mutate'],
    ['tasks', 'done', 'mutate'],
    ['check', 'compliance.record', 'mutate'],
    ['tasks', 'req.add', 'mutate'],
    ['tasks', 'decompose', 'mutate'],
    ['session', 'start', 'mutate'],
    ['session', 'end', 'mutate'],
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

  it('T15480 refuses a valid local host probe over remote RPC before dispatch', async () => {
    const { handler, calls } = fakeGateway();
    const result = await createCleoRpcHandler(handler, opts()).handle(
      req({
        domain: 'tools',
        operation: 'adapter.capabilities',
        gateway: 'query',
        params: { id: 'orca', compact: true },
      }),
      AUTH,
    );
    expect(result).toMatchObject({ status: 'refused', reason: 'not-exposed' });
    expect(calls).toHaveLength(0);
  });

  it('keeps sentient.* off cleo-rpc even though stdio MCP exposes it', () => {
    const stdio = exposedOperations().map((o) => o.domain + '.' + o.operation);
    expect(stdio).toContain('sentient.propose.enable');
    expect(CLEO_RPC_REMOTE_OPERATIONS).toHaveLength(79);
    for (const op of CLEO_RPC_REMOTE_OPERATIONS) {
      expect([
        'admin',
        'tasks',
        'check',
        'pipeline',
        'session',
        'docs',
        'memory',
        'goal',
      ]).toContain(op.split('.')[0]);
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
    ['query', 'find', { query: 'x', bogus: 1 }],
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

  it('allows declared keys, including a task filter without query text', async () => {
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
    const params = { parent: 'T1', openOnly: true, limit: 3, offset: 1 };
    const result = await rpc.handle(req({ gateway: 'query', operation: 'find', params }), AUTH);
    expect(result.status).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.params).toEqual(params);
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
        caller: caller({ scopes: ['cleo:read'], mutation_grant: undefined }),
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

describe('cleo-rpc writes (cleo:write + grant)', () => {
  it.each(WRITES)('tasks.%s runs for a caller with cleo:write and a grant', async (op) => {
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
        caller: caller({ mutation_grant: undefined }),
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

describe('caller.owner_certified never replaces a verified grant', () => {
  const MUTATES = exposedOperations().filter(
    (op) =>
      op.gateway === 'mutate' &&
      CLEO_RPC_REMOTE_OPERATIONS.includes(op.domain + '.' + op.operation),
  );
  const FROM_NEXUS = { senderKeyId: KEY, senderAddress: 'cleo-rpc@nexus-org-a' };

  it('covers every remote mutation', () => {
    expect(MUTATES.length).toBeGreaterThan(20);
  });

  it.each([
    ['no grant', undefined],
    ['a rejected grant', caller().mutation_grant],
  ])('every remote mutation asks when the body says true and carries %s', async (_n, grant) => {
    const { handler, calls } = fakeGateway();
    let resolved = 0;
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        verifyMutationGrant: () => null,
        verifyConfirmTicket: (_ticket, r) =>
          confirmClaims(r.params, { op: r.domain + '.' + r.operation }),
        resolveSession: () => {
          resolved++;
          return 'ses-remote';
        },
        isSessionLive: () => true,
      }),
    );
    for (const op of MUTATES) {
      const res = await rpc.handle(
        req({
          gateway: 'mutate',
          domain: op.domain,
          operation: op.operation,
          caller: caller({
            owner_certified: true,
            mutation_grant: grant,
            confirm_ticket: 'tkt',
          }),
        }),
        FROM_NEXUS,
      );
      expect(res, op.domain + '.' + op.operation).toMatchObject({
        status: 'ask',
        reason: 'mutation-grant-required',
        wake: false,
      });
    }
    expect(calls).toHaveLength(0);
    expect(resolved).toBe(0);
    expect(rpc.idempotencyEntries()).toBe(0);
    expect(rpc.consumedJtiEntries()).toBe(0);
  });

  it('covers a plain mutation and both confirm-ticket mutations', () => {
    const gated = MUTATES.filter((op) => op.mcpApprovalRequired === true);
    expect(gated.map((op) => op.domain + '.' + op.operation).sort()).toEqual([
      'pipeline.stage.reset',
      'tasks.delete',
    ]);
    expect(MUTATES.some((op) => op.domain === 'tasks' && op.operation === 'add')).toBe(true);
  });

  it('a read still needs cleo:read when the body says true', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({
        gateway: 'query',
        operation: 'show',
        params: { taskId: 'T1' },
        caller: caller({ owner_certified: true, scopes: ['cleo:write'] }),
      }),
      FROM_NEXUS,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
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
    const none = createCleoRpcHandler(handler, opts({ verifyMutationGrant: undefined }));
    expect((await none.handle(addReq(), AUTH)).status).toBe('ask');
    expect(calls).toHaveLength(0);
  });

  it('asks when the envelope expires_at is expired or unparseable even if claims.exp is fine', async () => {
    const { rpc, calls } = withClaims(grantClaims());
    for (const expires_at of ['2026-12-12T11:59:59Z', 'not-a-date']) {
      const c = caller();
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
    const c = caller();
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
            caller: caller(),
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

  it('replays a restart-safe idempotent result under a reusable grant', async () => {
    const env = await createTestDb();
    try {
      const durable = {
        grantStore: createCleoRpcGrantStore(env.tempDir),
        ledgerStore: createTaskV1ReplayStore(env.tempDir),
      };
      const claims = grantClaims({ jti: 'reusable' });
      const first = withClaims(claims, durable);
      const request = addReq({ idempotency_key: 'restart' });
      expect((await first.rpc.handle(request, AUTH)).status).toBe('ok');
      expect(first.calls).toHaveLength(1);

      const restarted = withClaims(claims, durable);
      expect(await restarted.rpc.handle(request, AUTH)).toMatchObject({
        status: 'ok',
        replayed: true,
      });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it('single-use idempotency retry replays the cached result without re-spending the grant', async () => {
    const { rpc, calls } = withClaims(grantClaims({ single_use: true, jti: 'gj-4' }));
    const first = await rpc.handle(addReq({ idempotency_key: 'k1' }), AUTH);
    const retry = await rpc.handle(addReq({ rpc_id: 'rpc-2', idempotency_key: 'k1' }), AUTH);
    expect(first).toMatchObject({ status: 'ok', replayed: false });
    expect(retry).toMatchObject({ status: 'ok', replayed: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.idempotencyKey).toBe('k1');
  });

  it('replays a single-use result after restart and refuses a new operation with the same grant', async () => {
    const env = await createTestDb();
    try {
      const grantStore = createCleoRpcGrantStore(env.tempDir);
      const ledgerStore = createTaskV1ReplayStore(env.tempDir);
      const claims = grantClaims({ single_use: true, jti: 'restart' });
      const first = withClaims(claims, { grantStore, ledgerStore });
      expect(
        await first.rpc.handle(addReq({ idempotency_key: 'restart-key' }), AUTH),
      ).toMatchObject({ status: 'ok', replayed: false });
      expect(first.calls).toHaveLength(1);

      const restarted = withClaims(claims, { grantStore, ledgerStore });
      expect(
        await restarted.rpc.handle(addReq({ idempotency_key: 'restart-key' }), AUTH),
      ).toMatchObject({ status: 'ok', replayed: true });
      expect(
        await restarted.rpc.handle(
          addReq({ rpc_id: 'rpc-2', idempotency_key: 'new-operation' }),
          AUTH,
        ),
      ).toMatchObject({ status: 'ask', wake: false });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it('serializes grant consumption and dispatch on the shared connection', async () => {
    const env = await createTestDb();
    let releaseFirst = (): void => {};
    const firstMayFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstStarted = (): void => {};
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    try {
      const grantStore = createCleoRpcGrantStore(env.tempDir);
      const fake = fakeGateway();
      const gateway: GatewayHandler = {
        handle: async (request) => {
          if (fake.calls.length === 0) {
            const native = getNativeTasksDb(env.tempDir);
            if (!native) throw new Error('test database is not open');
            native.exec('BEGIN IMMEDIATE');
            markFirstStarted();
            await firstMayFinish;
            if (native.isTransaction) native.exec('COMMIT');
          }
          return fake.handler.handle(request);
        },
      };
      const rpc = createCleoRpcHandler(
        gateway,
        opts({
          grantStore,
          verifyMutationGrant: () => grantClaims({ single_use: true, jti: 'shared-transaction' }),
        }),
      );
      const first = rpc.handle(
        addReq({ rpc_id: 'rpc-first', idempotency_key: 'grant-first' }),
        AUTH,
      );
      await firstStarted;
      let secondFinished = false;
      const second = rpc
        .handle(addReq({ rpc_id: 'rpc-second', idempotency_key: 'grant-second' }), AUTH)
        .then((response) => {
          secondFinished = true;
          return response;
        });
      for (let turn = 0; turn < 20; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const overlapped = secondFinished;
      releaseFirst();
      const responses = await Promise.all([first, second]);
      expect(overlapped).toBe(false);
      expect(responses[0]).toMatchObject({ status: 'ok' });
      expect(responses[1]).toMatchObject({ status: 'ask', reason: 'mutation-grant-required' });
      expect(responses.some((response) => response.status === 'error')).toBe(false);
      const consumed = await grantStore.getByJti('grant:shared-transaction');
      expect(consumed).not.toBeNull();
      expect(await grantStore.getByOperationKey(consumed!.operationKey)).toMatchObject({
        responseJson: expect.stringContaining('"success":true'),
      });
    } finally {
      releaseFirst();
      await env.cleanup();
    }
  });

  it('refuses a keyless redelivery after restart without reapplying the grant', async () => {
    const env = await createTestDb();
    try {
      const durable = {
        grantStore: createCleoRpcGrantStore(env.tempDir),
        ledgerStore: createTaskV1ReplayStore(env.tempDir),
      };
      const claims = grantClaims({ single_use: true, jti: 'keyless-restart' });
      const first = withClaims(claims, durable);
      expect((await first.rpc.handle(addReq({ idempotency_key: 'once' }), AUTH)).status).toBe('ok');
      expect(first.calls).toHaveLength(1);

      const restarted = withClaims(claims, durable);
      expect(
        await restarted.rpc.handle(
          addReq({ rpc_id: 'rpc-new-operation', idempotency_key: 'new-operation-key' }),
          AUTH,
        ),
      ).toMatchObject({ status: 'ask', reason: 'mutation-grant-required' });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it('authenticates before revealing an idempotency conflict for a spent grant', async () => {
    const env = await createTestDb();
    try {
      const durable = {
        grantStore: createCleoRpcGrantStore(env.tempDir),
        ledgerStore: createTaskV1ReplayStore(env.tempDir),
      };
      const claims = grantClaims({ single_use: true, jti: 'fingerprint-restart' });
      const first = withClaims(claims, durable);
      expect(
        await first.rpc.handle(
          addReq({ idempotency_key: 'fingerprint-key', params: { title: 'original' } }),
          AUTH,
        ),
      ).toMatchObject({ status: 'ok' });
      expect(first.calls).toHaveLength(1);

      const restarted = withClaims(claims, durable);
      const conflicting = await restarted.rpc.handle(
        addReq({
          rpc_id: 'fingerprint-conflict',
          idempotency_key: 'fingerprint-key',
          params: { title: 'different' },
        }),
        AUTH,
      );
      expect(conflicting).toMatchObject({ status: 'ask', reason: 'mutation-grant-required' });
      expect(conflicting).not.toMatchObject({ reason: 'idempotency-key-conflict' });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it('fails closed for a pending durable operation after restart instead of dispatching again', async () => {
    const env = await createTestDb();
    try {
      const durable = {
        grantStore: createCleoRpcGrantStore(env.tempDir),
        ledgerStore: createTaskV1ReplayStore(env.tempDir),
      };
      const claims = grantClaims({ single_use: true, jti: 'pending-restart' });
      const first = fakeGateway({ throwOnce: new Error('dispatch outcome lost') });
      const rpc = createCleoRpcHandler(
        first.handler,
        opts({ verifyMutationGrant: () => claims, ...durable }),
      );
      const request = addReq({ idempotency_key: 'pending-key' });
      expect(await rpc.handle(request, AUTH)).toMatchObject({ status: 'error' });
      expect(first.calls).toHaveLength(1);

      const restarted = withClaims(claims, durable);
      expect(await restarted.rpc.handle(request, AUTH)).toMatchObject({ status: 'error' });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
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

  it('control: runs with cleo:write + grant + matching signed ticket', async () => {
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

  it('refuses without a ticket even with a valid grant', async () => {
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
    const res = await rpc.handle(del({}, { mutation_grant: undefined }), AUTH);
    expect(res).toMatchObject({ status: 'ask', reason: 'mutation-grant-required', wake: false });
    expect(calls).toHaveLength(0);
  });

  it('needs both a valid grant AND a valid ticket', async () => {
    const gw = fakeGateway();
    const rpc = createCleoRpcHandler(
      gw.handler,
      opts({
        verifyMutationGrant: () => grantClaims({ op: 'tasks.delete' }),
        verifyConfirmTicket: () => confirmClaims(PARAMS),
      }),
    );
    const c = caller({ confirm_ticket: 'tkt' });
    expect((await rpc.handle(del({ caller: c }), AUTH)).status).toBe('ok');
    expect(gw.calls).toHaveLength(1);
  });

  it('recovers a pending operation after restart without rejecting its ticket', async () => {
    const env = await createTestDb();
    try {
      const durable = {
        grantStore: createCleoRpcGrantStore(env.tempDir),
        ledgerStore: createTaskV1ReplayStore(env.tempDir),
      };
      const claims = confirmClaims(PARAMS, { jti: 'owner-restart-ticket' });
      const first = fakeGateway({ throwOnce: new Error('dispatch outcome lost') });
      const rpc = createCleoRpcHandler(
        first.handler,
        opts({ verifyConfirmTicket: () => claims, ...durable }),
      );
      const request = del({ rpc_id: 'owner-restart-rpc', idempotency_key: 'owner-restart-key' });
      expect(await rpc.handle(request, AUTH)).toMatchObject({ status: 'error' });
      expect(first.calls).toHaveLength(1);

      const restarted = fakeGateway();
      const restartedRpc = createCleoRpcHandler(
        restarted.handler,
        opts({ verifyConfirmTicket: () => claims, ...durable }),
      );
      const recovered = await restartedRpc.handle(request, AUTH);
      expect(recovered).toMatchObject({ status: 'error', reason: 'dispatch-failed' });
      expect(recovered).not.toMatchObject({ reason: 'confirm-ticket-invalid' });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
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

  it('cap: the consumed-jti cache is bounded, and refuses rather than evicting live jtis', async () => {
    const { handler, calls } = fakeGateway();
    let n = 0;
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        maxCacheEntries: 2,
        verifyMutationGrant: () => grantClaims({ single_use: true, jti: 'j' + n++ }),
      }),
    );
    const out = [];
    for (let i = 0; i < 5; i++) out.push(await rpc.handle(addReq({ rpc_id: 'r' + i }), AUTH));
    expect(rpc.consumedJtiEntries()).toBe(2);
    expect(out.map((r) => r.status)).toEqual(['ok', 'ok', 'refused', 'refused', 'refused']);
    expect(out[2]).toMatchObject({ reason: 'replay-cache-full', rpc_id: 'r2' });
    expect(calls).toHaveLength(2);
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

describe('cleo-rpc hardening (PR #3103 review nits)', () => {
  it('nit 1: a full consumed-jti cache sweeps expired jtis first, then admits the new op', async () => {
    let t = NOW_MS;
    const { handler, calls } = fakeGateway();
    let n = 0;
    const exps = [NOW_S + 30, NOW_S + 600, NOW_S + 600];
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        now: () => t,
        maxCacheEntries: 2,
        verifyMutationGrant: () => {
          const i = n++;
          return grantClaims({ single_use: true, jti: 'sj-' + i, exp: exps[i] ?? NOW_S + 600 });
        },
      }),
    );
    expect((await rpc.handle(addReq({ rpc_id: 'a' }), AUTH)).status).toBe('ok');
    expect((await rpc.handle(addReq({ rpc_id: 'b' }), AUTH)).status).toBe('ok');
    // Both live: a third single-use op is refused, nothing is evicted, nothing runs.
    expect(await rpc.handle(addReq({ rpc_id: 'c' }), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'replay-cache-full',
    });
    expect(calls).toHaveLength(2);
    expect(rpc.consumedJtiEntries()).toBe(2);
    // sj-0 expires; its slot is swept and the next single-use op runs.
    t = NOW_MS + 31_000;
    expect((await rpc.handle(addReq({ rpc_id: 'd' }), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(3);
    expect(rpc.consumedJtiEntries()).toBe(2);
  });

  it('nit 1: a live jti is never evicted, so its replay still asks under load', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        maxCacheEntries: 1,
        verifyMutationGrant: (g) => grantClaims({ single_use: true, jti: g.grant_id }),
      }),
    );
    const withGrant = (id: string, rpcId: string) =>
      addReq({
        rpc_id: rpcId,
        caller: caller({
          mutation_grant: {
            grant_id: id,
            signature: 'sig',
            expires_at: new Date(NOW_MS + 300_000).toISOString(),
          },
        }),
      });
    expect((await rpc.handle(withGrant('g-old', 'r1'), AUTH)).status).toBe('ok');
    expect((await rpc.handle(withGrant('g-new', 'r2'), AUTH)).status).toBe('refused');
    // g-old was not evicted to make room, so replaying it is still caught.
    expect((await rpc.handle(withGrant('g-old', 'r3'), AUTH)).status).toBe('ask');
    expect(calls).toHaveLength(1);
  });

  it('nit 1: the idempotency cache sweeps expired entries before evicting live ones', async () => {
    let t = NOW_MS;
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(
      handler,
      opts({ now: () => t, maxCacheEntries: 2, idempotencyTtlMs: 60_000 }),
    );
    const add = (rpcId: string, key: string) =>
      req({
        gateway: 'mutate',
        operation: 'add',
        rpc_id: rpcId,
        params: { title: 'x' },
        idempotency_key: key,
      });
    await rpc.handle(add('r1', 'k1'), AUTH);
    t = NOW_MS + 30_000;
    await rpc.handle(add('r2', 'k2'), AUTH);
    t = NOW_MS + 61_000; // k1 expired, k2 live
    await rpc.handle(add('r3', 'k3'), AUTH);
    expect(rpc.idempotencyEntries()).toBe(2);
    expect(await rpc.handle(add('r4', 'k2'), AUTH)).toMatchObject({ replayed: true });
    expect(await rpc.handle(add('r5', 'k3'), AUTH)).toMatchObject({ replayed: true });
    expect(calls).toHaveLength(3);
  });

  describe('nit 2: idempotency replay only after authorization', () => {
    const KEYED = { idempotency_key: 'shared-key' };

    it('a caller without a grant cannot read a cached result', async () => {
      const { handler, calls } = fakeGateway();
      const rpc = createCleoRpcHandler(handler, opts());
      const first = await rpc.handle(addReq({ ...KEYED, caller: caller() }), AUTH);
      expect(first).toMatchObject({ status: 'ok', replayed: false });
      const probe = await rpc.handle(
        addReq({ ...KEYED, rpc_id: 'probe', caller: caller({ mutation_grant: undefined }) }),
        AUTH,
      );
      expect(probe).toMatchObject({ status: 'ask', wake: false });
      expect(probe).not.toHaveProperty('response');
      expect(calls).toHaveLength(1);
    });

    it('an expired grant cannot replay a cached result', async () => {
      let t = NOW_MS;
      const { handler, calls } = fakeGateway();
      const rpc = createCleoRpcHandler(
        handler,
        opts({ now: () => t, verifyMutationGrant: () => grantClaims({ exp: NOW_S + 60 }) }),
      );
      const ok = await rpc.handle(
        addReq({
          ...KEYED,
          caller: caller({
            mutation_grant: {
              grant_id: 'g1',
              signature: 'sig',
              expires_at: new Date(NOW_MS + 60_000).toISOString(),
            },
          }),
        }),
        AUTH,
      );
      expect(ok.status).toBe('ok');
      t = NOW_MS + 120_000; // grant expired, idempotency entry (10 min) still live
      expect(rpc.idempotencyEntries()).toBe(1);
      const retry = await rpc.handle(addReq({ ...KEYED, rpc_id: 'late' }), AUTH);
      expect(retry).toMatchObject({ status: 'ask' });
      expect(calls).toHaveLength(1);
    });

    it('a mismatched grant (other op) cannot replay a cached result', async () => {
      const { handler, calls } = fakeGateway();
      let op = 'tasks.add';
      const rpc = createCleoRpcHandler(
        handler,
        opts({ verifyMutationGrant: () => grantClaims({ op }) }),
      );
      expect((await rpc.handle(addReq(KEYED), AUTH)).status).toBe('ok');
      op = 'tasks.cancel';
      expect(await rpc.handle(addReq({ ...KEYED, rpc_id: 'r2' }), AUTH)).toMatchObject({
        status: 'ask',
      });
      expect(calls).toHaveLength(1);
    });

    it('tasks.delete: a retry without a valid confirm ticket cannot replay', async () => {
      const { handler, calls } = fakeGateway();
      let valid = true;
      const rpc = createCleoRpcHandler(
        handler,
        opts({
          verifyConfirmTicket: () => (valid ? confirmClaims({ taskId: 'T1' }) : null),
        }),
      );
      const del = (rpcId: string, ticket?: string) =>
        req({
          gateway: 'mutate',
          operation: 'delete',
          rpc_id: rpcId,
          params: { taskId: 'T1' },
          ...KEYED,
          caller: caller(ticket ? { confirm_ticket: ticket } : {}),
        });
      expect(await rpc.handle(del('r1', 'tkt'), AUTH)).toMatchObject({
        status: 'ok',
        replayed: false,
      });
      expect(await rpc.handle(del('r2'), AUTH)).toMatchObject({
        status: 'refused',
        reason: 'confirm-ticket-required',
      });
      valid = false;
      expect(await rpc.handle(del('r3', 'forged'), AUTH)).toMatchObject({
        status: 'refused',
        reason: 'confirm-ticket-invalid',
      });
      // The legitimate retry with the same (already spent) ticket still replays.
      valid = true;
      expect(await rpc.handle(del('r4', 'tkt'), AUTH)).toMatchObject({
        status: 'ok',
        replayed: true,
      });
      expect(calls).toHaveLength(1);
    });

    it('a spent single-use jti replays only for its own idempotency_key and args', async () => {
      const { handler, calls } = fakeGateway();
      const rpc = createCleoRpcHandler(
        handler,
        opts({ verifyMutationGrant: () => grantClaims({ single_use: true, jti: 'once' }) }),
      );
      expect((await rpc.handle(addReq(KEYED), AUTH)).status).toBe('ok');
      // Same key, same args: the retry replays without re-spending.
      expect(await rpc.handle(addReq({ ...KEYED, rpc_id: 'r2' }), AUTH)).toMatchObject({
        status: 'ok',
        replayed: true,
      });
      // Same key, other args: the spent jti is not reusable, so the caller is asked.
      expect(
        await rpc.handle(addReq({ ...KEYED, rpc_id: 'r3', params: { title: 'y' } }), AUTH),
      ).toMatchObject({ status: 'ask' });
      // Other key: spent jti asks.
      expect(
        await rpc.handle(addReq({ idempotency_key: 'other', rpc_id: 'r4' }), AUTH),
      ).toMatchObject({ status: 'ask' });
      expect(calls).toHaveLength(1);
    });

    it('an authorized caller with a conflicting fingerprint still gets idempotency-key-conflict', async () => {
      const { handler, calls } = fakeGateway();
      const rpc = createCleoRpcHandler(handler, opts());
      await rpc.handle(addReq({ ...KEYED, caller: caller() }), AUTH);
      expect(
        await rpc.handle(
          addReq({ ...KEYED, rpc_id: 'r2', params: { title: 'z' }, caller: caller() }),
          AUTH,
        ),
      ).toMatchObject({ status: 'refused', reason: 'idempotency-key-conflict' });
      expect(calls).toHaveLength(1);
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 1.6d (T14847): full task + verification lifecycle parity
// ---------------------------------------------------------------------------

const PHASE_1_6D: Record<string, { gateway: 'query' | 'mutate'; params: Record<string, unknown> }> =
  {
    'tasks.claim': { gateway: 'mutate', params: { taskId: 'T1', agentId: 'grok-bot' } },
    'tasks.unclaim': { gateway: 'mutate', params: { taskId: 'T1' } },
    'tasks.start': { gateway: 'mutate', params: { taskId: 'T1' } },
    'tasks.stop': { gateway: 'mutate', params: {} },
    'tasks.update': {
      gateway: 'mutate',
      params: { taskId: 'T1', status: 'active', addLabels: 'x', addDepends: 'T2' },
    },
    'tasks.assignee': { gateway: 'mutate', params: { taskId: 'T1', assignee: 'keaton' } },
    'tasks.plan': { gateway: 'query', params: {} },
    'tasks.current': { gateway: 'query', params: {} },
    'tasks.depends': { gateway: 'query', params: { taskId: 'T1', direction: 'upstream' } },
    'tasks.completion.evaluate': { gateway: 'query', params: { taskId: 'T1' } },
    'check.gate.status': { gateway: 'query', params: { taskId: 'T1' } },
    'check.gate.set': {
      gateway: 'mutate',
      params: { taskId: 'T1', gate: 'testsPassed', evidence: 'commit:abc1234', agent: 'grok-bot' },
    },
    'check.verify.explain': { gateway: 'query', params: { taskId: 'T1' } },
    'pipeline.stage.status': { gateway: 'query', params: { epicId: 'T1' } },
    'pipeline.stage.gate.pass': {
      gateway: 'mutate',
      params: { taskId: 'T1', gateName: 'review', agent: 'grok-bot', notes: 'met' },
    },
    'pipeline.stage.gate.fail': {
      gateway: 'mutate',
      params: { taskId: 'T1', gateName: 'review', reason: 'AC2 unmet' },
    },
  };
const NEW_OPS = Object.keys(PHASE_1_6D);
const NEW_MUTATES = NEW_OPS.filter((k) => PHASE_1_6D[k]?.gateway === 'mutate');
const NEW_QUERIES = NEW_OPS.filter((k) => PHASE_1_6D[k]?.gateway === 'query');
const SES = 'ses_20261212000001_remote';

/** A request for one of the Phase 1.6d ops, split into domain + operation. */
function lifecycleReq(op: string, over: Partial<CleoRpcRequest> = {}): CleoRpcRequest {
  const spec = PHASE_1_6D[op];
  if (!spec) throw new Error('unknown op ' + op);
  const dot = op.indexOf('.');
  return req({
    gateway: spec.gateway,
    domain: op.slice(0, dot),
    operation: op.slice(dot + 1),
    params: spec.params,
    ...over,
  });
}

const withSession = (over: Partial<CleoRpcHandlerOptions> = {}) =>
  opts({ resolveSession: () => SES, isSessionLive: () => true, ...over });

/** T14879: PR review plus session, docs and memory reads (pinned in t14879-review-session-docs-memory.test.ts). */
const T14879_OPS = [
  'check.review.packet',
  'check.review.check',
  'check.review.verdict',
  'session.status',
  'session.list',
  'session.show',
  'session.find',
  'session.handoff.show',
  'session.briefing.show',
  'docs.list',
  'docs.fetch',
  'docs.search',
  'docs.find',
  'docs.status',
  'memory.find',
  'memory.timeline',
  'memory.fetch',
  'memory.decision.find',
  'memory.pattern.find',
  'memory.learning.find',
  'memory.recent',
  'memory.lessons',
];

describe('cleo-rpc Phase 1.6d lifecycle parity (T14847)', () => {
  it('exposes the pinned 79 remote operations including four goal reads', () => {
    expect([...CLEO_RPC_REMOTE_OPERATIONS].sort()).toEqual(
      [
        'admin.tool-tree',
        'tasks.claim.show',
        'tasks.find',
        'tasks.show',
        'tasks.list',
        'tasks.tree',
        'tasks.blockers',
        'tasks.next',
        'tasks.add',
        'tasks.complete',
        'tasks.cancel',
        'tasks.delete',
        ...NEW_OPS,
        ...Object.keys(PHASE_1_6F),
        ...T14879_OPS,
        // T16332 (pinned in t16332-goal-reads.test.ts)
        'goal.list',
        'goal.status',
        'goal.progress',
        'goal.draft.show',
      ].sort(),
    );
    expect(NEW_OPS).toHaveLength(16);
    expect(NEW_MUTATES).toHaveLength(9);
    expect(NEW_QUERIES).toHaveLength(7);
  });

  it.each(NEW_OPS)('%s is mcpExposed with the expected gateway and is not approval-gated', (op) => {
    const def = exposedOperations().find((o) => o.domain + '.' + o.operation === op);
    expect(def?.mcpExposed).toBe(true);
    expect(def?.gateway).toBe(PHASE_1_6D[op]?.gateway);
    expect(def?.mcpApprovalRequired).not.toBe(true);
  });

  it.each([
    'check.gate.set',
    'pipeline.stage.gate.pass',
    'pipeline.stage.gate.fail',
    'pipeline.stage.status',
    'tasks.depends',
  ])('%s declares real params (accurate tools/list schema)', (op) => {
    const def = exposedOperations().find((o) => o.domain + '.' + o.operation === op);
    expect((def?.params ?? []).length).toBeGreaterThan(0);
    for (const k of Object.keys(PHASE_1_6D[op]?.params ?? {})) {
      expect(def?.params?.map((p) => p.name)).toContain(k);
    }
  });

  it.each(NEW_OPS)('%s dispatches through the gateway as source:mcp', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(lifecycleReq(op), AUTH);
    expect(res).toMatchObject({ status: 'ok', tool: 'cleo_' + op.replaceAll('.', '_') });
    expect(calls).toHaveLength(1);
    const dot = op.indexOf('.');
    expect(calls[0]).toMatchObject({
      source: 'mcp',
      gateway: PHASE_1_6D[op]?.gateway,
      domain: op.slice(0, dot),
      operation: op.slice(dot + 1),
      params: PHASE_1_6D[op]?.params,
    });
  });

  it.each(NEW_QUERIES)('%s runs with cleo:read only and no grant', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq(op, { caller: caller({ scopes: ['cleo:read'], mutation_grant: undefined }) }),
      AUTH,
    );
    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it.each(NEW_QUERIES)('%s without cleo:read is refused (scope-missing)', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq(op, { caller: caller({ scopes: ['cleo:write'] }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });

  it.each(NEW_MUTATES)('%s with read-only scope is refused (scope-missing)', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq(op, { caller: caller({ scopes: ['cleo:read'] }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });

  it.each(NEW_MUTATES)('%s without an idempotency_key is refused', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq(op, { idempotency_key: undefined }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'idempotency-key-required' });
    expect(calls).toHaveLength(0);
  });

  it('queries never need an idempotency_key', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq('check.gate.status'),
      AUTH,
    );
    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it('the existing Phase 1.6 writes also need an idempotency_key now', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      addReq({ idempotency_key: undefined, caller: caller() }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'idempotency-key-required' });
    expect(calls).toHaveLength(0);
  });

  describe('mutation grants', () => {
    const GRANTED = [
      'tasks.claim',
      'tasks.update',
      'check.gate.set',
      'pipeline.stage.gate.pass',
    ] as const;

    it.each(GRANTED)('%s without a grant is a non-waking ask', async (op) => {
      const { handler, calls } = fakeGateway();
      const res = await createCleoRpcHandler(
        handler,
        withSession({ verifyMutationGrant: () => null }),
      ).handle(lifecycleReq(op, { caller: caller({ mutation_grant: undefined }) }), AUTH);
      expect(res).toMatchObject({ status: 'ask', reason: 'mutation-grant-required', wake: false });
      expect(calls).toHaveLength(0);
    });

    it.each(GRANTED)('%s runs under a grant bound to its op and args', async (op) => {
      const { handler, calls } = fakeGateway();
      const params = PHASE_1_6D[op]?.params ?? {};
      const rpc = createCleoRpcHandler(
        handler,
        withSession({
          verifyMutationGrant: () =>
            grantClaims({
              op,
              args_sha256: cleoRpcArgsSha256(params),
              jti: 'j-' + op,
              single_use: true,
            }),
        }),
      );
      expect(await rpc.handle(lifecycleReq(op, { caller: caller() }), AUTH)).toMatchObject({
        status: 'ok',
      });
      // Single use: a second call with another key is asked again.
      expect(
        await rpc.handle(lifecycleReq(op, { caller: caller(), rpc_id: 'r2' }), AUTH),
      ).toMatchObject({ status: 'ask', wake: false });
      expect(calls).toHaveLength(1);
    });

    it.each(GRANTED)('%s refuses a grant bound to a different op', async (op) => {
      const { handler, calls } = fakeGateway();
      const res = await createCleoRpcHandler(
        handler,
        withSession({ verifyMutationGrant: () => grantClaims({ op: 'tasks.add' }) }),
      ).handle(lifecycleReq(op, { caller: caller() }), AUTH);
      expect(res).toMatchObject({ status: 'ask' });
      expect(calls).toHaveLength(0);
    });

    it.each([
      { name: 'absent', delegation: null },
      { name: 'owner id missing', delegation: { delegated_by: 'owner' as const, delegator: {} } },
      {
        name: 'generic approval without an operation-scoped rule',
        delegation: { delegated_by: 'owner' as const, delegator: { owner_id: 'owner-1' } },
      },
      {
        name: 'unregistered owner',
        delegation: {
          delegated_by: 'owner' as const,
          delegator: { owner_id: 'owner-2' },
          rule_id: 'owner-standing-rule',
          rule_operations: ['tasks.claim'],
        },
      },
      {
        name: 'plain operation without the takeover capability',
        delegation: {
          delegated_by: 'owner' as const,
          delegator: { owner_id: 'owner-1' },
          rule_id: 'owner-standing-rule',
          rule_operations: ['tasks.claim'],
        },
      },
      {
        name: 'rule for another operation',
        delegation: {
          delegated_by: 'owner' as const,
          delegator: { owner_id: 'owner-1' },
          rule_id: 'owner-standing-rule',
          rule_operations: ['tasks.add'],
        },
      },
      {
        name: 'lead host missing',
        delegation: { delegated_by: 'lead' as const, delegator: { session_id: 'ses-lead' } },
      },
      {
        name: 'lead session missing',
        delegation: { delegated_by: 'lead' as const, delegator: { host_key_id: 'lead-key' } },
      },
    ])('take-over fails closed with delegation $name', async ({ delegation }) => {
      const { handler, calls } = fakeGateway();
      const params = { taskId: 'T1', agentId: 'grok-bot', takeOver: true };
      const rpc = createCleoRpcHandler(
        handler,
        withSession({
          expectedOwnerId: 'owner-1',
          verifyMutationGrant: () =>
            grantClaims({
              op: 'tasks.claim',
              args_sha256: cleoRpcArgsSha256(params),
              ...(delegation ?? {}),
            }),
        }),
      );
      expect(
        await rpc.handle(lifecycleReq('tasks.claim', { params, caller: caller() }), AUTH),
      ).toMatchObject({ status: 'ask', reason: 'mutation-grant-required' });
      expect(calls).toHaveLength(0);
    });

    it('take-over runs with owner delegation', async () => {
      const { handler, calls } = fakeGateway();
      const params = { taskId: 'T1', agentId: 'grok-bot', takeOver: true };
      const rpc = createCleoRpcHandler(
        handler,
        withSession({
          expectedOwnerId: 'owner-1',
          verifyMutationGrant: () =>
            grantClaims({
              op: 'tasks.claim',
              args_sha256: cleoRpcArgsSha256(params),
              delegated_by: 'owner',
              delegator: { owner_id: 'owner-1' },
              rule_id: 'owner-standing-rule',
              rule_operations: ['tasks.claim:takeover'],
            }),
        }),
      );
      expect(
        await rpc.handle(lifecycleReq('tasks.claim', { params, caller: caller() }), AUTH),
      ).toMatchObject({ status: 'ok' });
      expect(calls).toHaveLength(1);
    });

    it('refuses takeOver and forceClaim together instead of applying the weaker grant', async () => {
      const { handler, calls } = fakeGateway();
      const params = { taskId: 'T1', agentId: 'grok-bot', takeOver: true, forceClaim: true };
      const rpc = createCleoRpcHandler(
        handler,
        withSession({
          expectedOwnerId: 'owner-1',
          verifyMutationGrant: () =>
            grantClaims({
              op: 'tasks.claim',
              args_sha256: cleoRpcArgsSha256(params),
              delegated_by: 'owner',
              delegator: { owner_id: 'owner-1' },
              rule_id: 'owner-takeover-only',
              rule_operations: ['tasks.claim:takeover'],
            }),
        }),
      );
      expect(
        await rpc.handle(lifecycleReq('tasks.claim', { params, caller: caller() }), AUTH),
      ).toMatchObject({ status: 'refused', reason: 'invalid-params' });
      expect(calls).toHaveLength(0);
    });

    it.each([
      ['forceClaim', 1],
      ['takeOver', 'true'],
      ['renew', 'yes'],
    ] as const)('rejects non-boolean %s before a plain grant can authorize an override', async (flag, value) => {
      const { handler, calls } = fakeGateway();
      const params = { taskId: 'T1', agentId: 'grok-bot', [flag]: value };
      const rpc = createCleoRpcHandler(
        handler,
        withSession({
          expectedOwnerId: 'owner-1',
          verifyMutationGrant: () =>
            grantClaims({ op: 'tasks.claim', args_sha256: cleoRpcArgsSha256(params) }),
        }),
      );
      expect(
        await rpc.handle(lifecycleReq('tasks.claim', { params, caller: caller() }), AUTH),
      ).toMatchObject({ status: 'refused', reason: 'invalid-params' });
      expect(calls).toHaveLength(0);
    });

    it('ordinary delegated updates stay in release mode without requiring force claims', async () => {
      const { handler, calls } = fakeGateway();
      const params = { taskId: 'T1', notes: 'ordinary progress', expectedEpoch: 1 };
      const rpc = createCleoRpcHandler(
        handler,
        withSession({
          expectedOwnerId: 'owner-1',
          verifyMutationGrant: () =>
            grantClaims({
              op: 'tasks.update',
              args_sha256: cleoRpcArgsSha256(params),
              delegated_by: 'owner',
              delegator: { owner_id: 'owner-1' },
            }),
        }),
      );
      expect(
        await rpc.handle(lifecycleReq('tasks.update', { params, caller: caller() }), AUTH),
      ).toMatchObject({ status: 'ok' });
      expect(calls[0]?.params).toMatchObject({ expectedEpoch: 1 });
      expect(calls[0]?.params.forceClaim).toBeUndefined();
    });

    it('well-formed lead delegation is refused until T15508 lands', async () => {
      const { handler, calls } = fakeGateway();
      const params = { taskId: 'T1', agentId: 'grok-bot', takeOver: true };
      const rpc = createCleoRpcHandler(
        handler,
        withSession({
          verifyMutationGrant: () =>
            grantClaims({
              op: 'tasks.claim',
              args_sha256: cleoRpcArgsSha256(params),
              delegated_by: 'lead',
              delegator: { session_id: 'ses-lead', host_key_id: 'lead-key' },
            }),
        }),
      );
      const response = await rpc.handle(
        lifecycleReq('tasks.claim', { params, caller: caller() }),
        AUTH,
      );
      expect(response).toMatchObject({ status: 'refused', reason: 'lead-delegation-unavailable' });
      expect(response.status === 'refused' && response.message).toContain('T15508');
      expect(calls).toHaveLength(0);
    });

    it('pipeline.stage.gate.fail and check.gate.set run under standard grants (no confirm ticket)', async () => {
      const { handler, calls } = fakeGateway();
      const rpc = createCleoRpcHandler(
        handler,
        withSession({ verifyMutationGrant: () => grantClaims() }),
      );
      for (const op of ['pipeline.stage.gate.fail', 'check.gate.set']) {
        expect((await rpc.handle(lifecycleReq(op, { caller: caller() }), AUTH)).status).toBe('ok');
      }
      expect(calls).toHaveLength(2);
    });
  });

  it('a tasks.claim retry with the same idempotency_key replays without re-running', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, withSession());
    const r = lifecycleReq('tasks.claim', { idempotency_key: 'claim-1' });
    expect(await rpc.handle(r, AUTH)).toMatchObject({ status: 'ok', replayed: false });
    expect(await rpc.handle({ ...r, rpc_id: 'r2' }, AUTH)).toMatchObject({
      status: 'ok',
      replayed: true,
    });
    expect(calls).toHaveLength(1);
  });

  it('refuses a gateway mismatch on check and pipeline ops', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, withSession());
    expect(
      await rpc.handle(lifecycleReq('check.gate.status', { gateway: 'mutate' }), AUTH),
    ).toMatchObject({ status: 'refused', reason: 'gateway-mismatch' });
    expect(
      await rpc.handle(lifecycleReq('pipeline.stage.gate.pass', { gateway: 'query' }), AUTH),
    ).toMatchObject({ status: 'refused', reason: 'gateway-mismatch' });
    expect(calls).toHaveLength(0);
  });

  it('refuses undeclared params on check.gate.set and any params on param-less ops', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, withSession());
    expect(
      await rpc.handle(
        lifecycleReq('check.gate.set', { params: { taskId: 'T1', bogus: 1 } }),
        AUTH,
      ),
    ).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    for (const op of ['tasks.plan', 'tasks.current', 'tasks.stop']) {
      expect(await rpc.handle(lifecycleReq(op, { params: { x: 1 } }), AUTH)).toMatchObject({
        status: 'refused',
        reason: 'invalid-params',
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses check.gate.set runTyped over cleo-rpc (no remote typed-gate execution)', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, withSession());
    const res = await rpc.handle(
      lifecycleReq('check.gate.set', { params: { taskId: 'T1', all: true, runTyped: true } }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(calls).toHaveLength(0);
    // runTyped: false is the default behaviour and stays allowed.
    expect(
      (
        await rpc.handle(
          lifecycleReq('check.gate.set', { params: { taskId: 'T1', all: true, runTyped: false } }),
          AUTH,
        )
      ).status,
    ).toBe('ok');
  });

  it.each([
    ['tasks.claim', { taskId: 'T1', agentId: 'someone-else' }],
    ['check.gate.set', { taskId: 'T1', gate: 'qaPassed', agent: 'someone-else' }],
    ['pipeline.stage.gate.pass', { taskId: 'T1', gateName: 'review', agent: 'someone-else' }],
  ])('%s refuses an agent identity other than caller.agent_label', async (op, params) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq(op, { params }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(calls).toHaveLength(0);
  });

  describe('caller session binding', () => {
    const BOUND = [
      'tasks.claim',
      'tasks.unclaim',
      'tasks.start',
      'tasks.stop',
      'tasks.current',
      'tasks.update',
    ];

    it.each(BOUND)('%s without resolveSession is refused (session-unbound)', async (op) => {
      const { handler, calls } = fakeGateway();
      const res = await createCleoRpcHandler(handler, opts()).handle(lifecycleReq(op), AUTH);
      expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
      expect(calls).toHaveLength(0);
    });

    it.each([
      ['returns null', () => null],
      ['returns blank', () => '  '],
      [
        'throws',
        () => {
          throw new Error('db down');
        },
      ],
    ])('tasks.claim is refused when resolveSession %s', async (_n, resolveSession) => {
      const { handler, calls } = fakeGateway();
      const res = await createCleoRpcHandler(
        handler,
        opts({ resolveSession, isSessionLive: () => true }),
      ).handle(lifecycleReq('tasks.claim'), AUTH);
      expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
      expect(calls).toHaveLength(0);
    });

    it('passes the resolved session as dispatch sessionId and per caller', async () => {
      const { handler, calls } = fakeGateway();
      const seen: string[] = [];
      const rpc = createCleoRpcHandler(
        handler,
        opts({
          isSessionLive: () => true,
          resolveSession: async (c, op) => {
            seen.push(c.agent_label + ':' + op);
            return 'ses-' + c.agent_label;
          },
        }),
      );
      expect((await rpc.handle(lifecycleReq('tasks.claim'), AUTH)).status).toBe('ok');
      expect(calls[0]?.sessionId).toBe('ses-grok-bot');
      expect(seen).toEqual(['grok-bot:tasks.claim']);
    });

    it('never resolves a session for an unauthorized caller (ask first)', async () => {
      const { handler, calls } = fakeGateway();
      let resolved = 0;
      const res = await createCleoRpcHandler(
        handler,
        opts({
          isSessionLive: () => true,
          resolveSession: () => {
            resolved++;
            return SES;
          },
        }),
      ).handle(
        lifecycleReq('tasks.claim', { caller: caller({ mutation_grant: undefined }) }),
        AUTH,
      );
      expect(res).toMatchObject({ status: 'ask' });
      expect(resolved).toBe(0);
      expect(calls).toHaveLength(0);
    });

    it('non-session ops run without a resolver and carry no sessionId', async () => {
      const { handler, calls } = fakeGateway();
      expect(
        (await createCleoRpcHandler(handler, opts()).handle(lifecycleReq('tasks.assignee'), AUTH))
          .status,
      ).toBe('ok');
      expect(calls[0]?.sessionId).toBeUndefined();
    });
  });
});

describe('cleo-rpc dynamic allowedSenderKeyIds (PR #3104 nit 3)', () => {
  const show = () => req({ gateway: 'query', operation: 'show', params: { taskId: 'T1' } });

  it('a sync getter picks up a rotated key without rebuilding the handler', async () => {
    const { handler, calls } = fakeGateway();
    let live: string[] = ['kid-old'];
    const rpc = createCleoRpcHandler(handler, opts({ allowedSenderKeyIds: () => live }));
    expect((await rpc.handle(show(), { senderKeyId: 'kid-old' })).status).toBe('ok');
    expect((await rpc.handle(show(), { senderKeyId: 'kid-new' })).status).toBe('refused');
    live = ['kid-old', 'kid-new'];
    expect((await rpc.handle(show(), { senderKeyId: 'kid-new' })).status).toBe('ok');
    live = ['kid-new'];
    expect(await rpc.handle(show(), { senderKeyId: 'kid-old' })).toMatchObject({
      status: 'refused',
      reason: 'unauthenticated-sender',
    });
    expect(calls).toHaveLength(2);
  });

  it('accepts an async getter', async () => {
    const { handler } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts({ allowedSenderKeyIds: async () => [KEY] }));
    expect((await rpc.handle(show(), AUTH)).status).toBe('ok');
  });

  it.each([
    ['an empty list', () => []],
    ['a non-array', () => 'kid' as unknown as string[]],
    ['blank ids', () => ['', ' ']],
    [
      'a throw',
      () => {
        throw new Error('jwks down');
      },
    ],
    ['a rejection', () => Promise.reject(new Error('jwks down'))],
  ])('fails closed when the getter yields %s', async (_n, getter) => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(
      handler,
      opts({ allowedSenderKeyIds: getter as () => readonly string[] }),
    );
    expect(await rpc.handle(show(), { senderKeyId: ' ' })).toMatchObject({
      status: 'refused',
      reason: 'unauthenticated-sender',
    });
    expect(await rpc.handle(show(), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'unauthenticated-sender',
    });
    expect(calls).toHaveLength(0);
  });

  it('still rejects a non-array, non-function value at construction', () => {
    const { handler } = fakeGateway();
    expect(() =>
      createCleoRpcHandler(handler, opts({ allowedSenderKeyIds: 'kid' as unknown as string[] })),
    ).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// PR #3105 review fixes (T14847): B1, B2a, B2b and polish 3, 4, 5
// ---------------------------------------------------------------------------

describe('B1: check.gate.set refuses host-executing evidence over cleo-rpc', () => {
  const gate = (evidence: unknown, extra: Record<string, unknown> = {}) =>
    lifecycleReq('check.gate.set', {
      params: { taskId: 'T1', gate: 'testsPassed', evidence, ...extra },
    });

  it.each([
    ['single tool atom', 'tool:pnpm-test'],
    ['mixed with commit', 'commit:abc1234;tool:vitest'],
    ['tool first', 'tool:vitest;commit:abc1234'],
    ['uppercase kind', 'TOOL:vitest'],
    ['mixed case kind', 'commit:abc1234;Tool:vitest'],
    ['space before colon', 'tool :vitest'],
    ['leading whitespace', '   tool:vitest'],
    ['space after separator', 'commit:abc1234;  tool:vitest'],
    ['tab/newline before atom', 'commit:abc1234;\n\ttool:vitest'],
    ['trailing separator', 'tool:vitest;'],
    ['doubled separators', 'commit:abc1234;;tool:vitest'],
    ['three atoms', 'commit:abc1234;files:a.ts,b.ts;tool:biome'],
    ['hidden after a note', 'note:ran it;tool:vitest'],
  ])('refuses %s', async (_n, evidence) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(gate(evidence), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'remote-command-execution-forbidden' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['callsite-coverage', 'callsite-coverage:someSymbol@src/a.ts'],
    ['deploy', 'deploy:railway/9f3c2a@1a2b3c4d|https://internal.example/health'],
    [
      'deploy after commit',
      'commit:abc1234;DEPLOY:railway/9f3c2a@1a2b3c4d|http://169.254.169.254/',
    ],
  ])('refuses %s atoms (host-side exec or egress)', async (_n, evidence) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(gate(evidence), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'remote-command-execution-forbidden' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['an array', ['tool:vitest']],
    ['an object', { tool: 'vitest' }],
    ['a number', 7],
    ['an empty string', ''],
    ['an unknown kind', 'bogus:abc'],
    ['malformed', 'tool'],
  ])('refuses evidence given as %s as invalid-params (fails closed)', async (_n, evidence) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(gate(evidence), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    'commit:abc1234',
    'commit:abc1234;files:a.ts,b.ts',
    'note:the tool: was fine',
    'pr:3105;state:MERGED',
    'decision:D-arch-001',
  ])('still allows non-executing evidence %s', async (evidence) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(gate(evidence), AUTH);
    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it('screens before any grant is spent or session resolved', async () => {
    const { handler, calls } = fakeGateway();
    let resolved = 0;
    const res = await createCleoRpcHandler(
      handler,
      withSession({
        resolveSession: () => {
          resolved++;
          return SES;
        },
      }),
    ).handle(gate('tool:vitest', {}), AUTH);
    expect(res).toMatchObject({ status: 'refused' });
    expect(resolved).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('task/v1 epoch-fenced operations require the caller session', () => {
  it.each([
    ['tasks.complete', { taskId: 'T1', expectedEpoch: 1 }],
    [
      'tasks.add-batch',
      {
        defaultParent: 'T1',
        tasks: [{ title: 'child' }],
        expectedEpoch: 1,
      },
    ],
  ])('%s with expectedEpoch and no resolvable session is refused', async (op, params) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      req({ gateway: 'mutate', domain: 'tasks', operation: op.slice(op.indexOf('.') + 1), params }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
    expect(calls).toHaveLength(0);
  });
});

describe('B2a: tasks.update binds the caller session, including status:active', () => {
  it.each([
    ['status active', { taskId: 'T1', status: 'active' }],
    ['a plain field update', { taskId: 'T1', title: 'x' }],
  ])('%s without a resolvable session is refused (session-unbound)', async (_n, params) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      lifecycleReq('tasks.update', { params }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
    expect(calls).toHaveLength(0);
  });

  it('status:active dispatches with the resolved caller session', async () => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq('tasks.update', { params: { taskId: 'T1', status: 'active' } }),
      AUTH,
    );
    expect(res.status).toBe('ok');
    expect(calls[0]?.sessionId).toBe(SES);
  });
});

describe('B2b: a resolved session id must be a live session', () => {
  it.each([
    ['not live (false)', () => false],
    [
      'liveness check throws',
      () => {
        throw new Error('db down');
      },
    ],
    ['liveness check rejects', () => Promise.reject(new Error('db down'))],
  ])('session-bound op is refused when the session is %s', async (_n, isSessionLive) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(
      handler,
      opts({ resolveSession: () => 'ses-gone', isSessionLive }),
    ).handle(lifecycleReq('tasks.claim'), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
    expect(calls).toHaveLength(0);
  });

  it('a stale session id is refused even for ops that are not session-bound (no ambient fallback)', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(
      handler,
      opts({ resolveSession: () => 'ses-gone', isSessionLive: () => false }),
    );
    for (const op of ['check.gate.set', 'tasks.assignee', 'check.gate.status', 'tasks.plan']) {
      expect(await rpc.handle(lifecycleReq(op), AUTH)).toMatchObject({
        status: 'refused',
        reason: 'session-unbound',
      });
    }
    expect(calls).toHaveLength(0);
  });

  it('the liveness check receives the resolved id and spends no grant when it fails', async () => {
    const { handler, calls } = fakeGateway();
    const seen: string[] = [];
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        resolveSession: () => 'ses-x',
        isSessionLive: (id) => {
          seen.push(id);
          return false;
        },
        verifyMutationGrant: () => grantClaims({ jti: 'j-1', single_use: true }),
      }),
    );
    const r = lifecycleReq('tasks.claim', { caller: caller() });
    expect(await rpc.handle(r, AUTH)).toMatchObject({ reason: 'session-unbound' });
    expect(seen).toEqual(['ses-x']);
    expect(rpc.consumedJtiEntries()).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('polish 3: idempotency_key and rpc_id reject whitespace', () => {
  it.each([
    ['"   "', '   '],
    ['tab', '\t'],
    ['leading space', ' key'],
    ['trailing space', 'key '],
    ['newline', 'key\n'],
  ])('idempotency_key %s is an invalid-envelope', async (_n, key) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq('tasks.assignee', { idempotency_key: key }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-envelope' });
    expect(calls).toHaveLength(0);
  });

  it('rpc_id of only spaces is an invalid-envelope too', async () => {
    const { handler } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq('tasks.plan', { rpc_id: '  ' }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-envelope' });
  });

  it('parseCleoRpcRequest reports the key', () => {
    const r = parseCleoRpcRequest({ ...lifecycleReq('tasks.assignee'), idempotency_key: '   ' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('idempotency_key');
  });
});

describe('polish 4: omitted agent identity defaults to caller.agent_label', () => {
  it.each([
    ['tasks.claim', 'agentId', { taskId: 'T1' }],
    ['check.gate.set', 'agent', { taskId: 'T1', gate: 'testsPassed', evidence: 'commit:abc1234' }],
    ['pipeline.stage.gate.pass', 'agent', { taskId: 'T1', gateName: 'review' }],
  ])('%s injects %s = caller.agent_label when omitted', async (op, key, params) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq(op, { params }),
      AUTH,
    );
    expect(res.status).toBe('ok');
    expect(calls[0]?.params).toEqual({ ...params, [key]: 'grok-bot' });
  });

  it('an explicit matching value is passed through unchanged', async () => {
    const { handler, calls } = fakeGateway();
    await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq('tasks.claim', { params: { taskId: 'T1', agentId: 'grok-bot' } }),
      AUTH,
    );
    expect(calls[0]?.params).toEqual({ taskId: 'T1', agentId: 'grok-bot' });
  });

  it('pipeline.stage.gate.fail declares no agent param, so none is injected', async () => {
    const { handler, calls } = fakeGateway();
    await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq('pipeline.stage.gate.fail'),
      AUTH,
    );
    expect(Object.keys(calls[0]?.params ?? {})).not.toContain('agent');
  });

  it('injection does not change the grant args hash or the idempotency fingerprint', async () => {
    const { handler, calls } = fakeGateway();
    const params = { taskId: 'T1' };
    const rpc = createCleoRpcHandler(
      handler,
      withSession({
        verifyMutationGrant: () =>
          grantClaims({ op: 'tasks.claim', args_sha256: cleoRpcArgsSha256(params) }),
      }),
    );
    const r = lifecycleReq('tasks.claim', {
      params,
      caller: caller(),
      idempotency_key: 'k-inject',
    });
    expect((await rpc.handle(r, AUTH)).status).toBe('ok');
    expect(await rpc.handle({ ...r, rpc_id: 'r2' }, AUTH)).toMatchObject({ replayed: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual({ taskId: 'T1', agentId: 'grok-bot' });
  });
});

describe('polish 5: check.gate.set refuses a caller-supplied sessionId', () => {
  it.each([
    ['a foreign id', 'ses_other'],
    ['the resolved id itself', SES],
    ['blank', ' '],
  ])('sessionId = %s is refused', async (_n, sessionId) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq('check.gate.set', { params: { taskId: 'T1', gate: 'testsPassed', sessionId } }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(res).toMatchObject({ message: expect.stringContaining('sessionId') });
    expect(calls).toHaveLength(0);
  });

  it('the dispatch carries only the host-resolved session (as DispatchRequest.sessionId), never a param', async () => {
    const { handler, calls } = fakeGateway();
    await createCleoRpcHandler(handler, withSession()).handle(
      lifecycleReq('check.gate.set', { params: { taskId: 'T1', gate: 'testsPassed' } }),
      AUTH,
    );
    expect(calls[0]?.sessionId).toBe(SES);
    expect(calls[0]?.params).not.toHaveProperty('sessionId');
  });
});

// ---------------------------------------------------------------------------
// Phase 1.6f (T14848): planning / structure parity + resolveSession fail-closed
// ---------------------------------------------------------------------------

const PHASE_1_6F: Record<string, { gateway: 'query' | 'mutate'; params: Record<string, unknown> }> =
  {
    'tasks.relates': {
      gateway: 'query',
      params: { taskId: 'T1', direction: 'both', type: 'blocks', includeDependencies: true },
    },
    'tasks.relates.add': {
      gateway: 'mutate',
      params: { taskId: 'T1', relatedId: 'T2', type: 'related', reason: 'shared schema' },
    },
    'tasks.relates.add-batch': {
      gateway: 'mutate',
      params: { relations: [{ from: 'T1', to: 'T2', type: 'related', reason: 'x' }], dryRun: true },
    },
    'tasks.relates.remove': {
      gateway: 'mutate',
      params: { taskId: 'T1', relatedId: 'T2', type: 'related' },
    },
    'tasks.deps.validate': { gateway: 'query', params: { epicId: 'T1', scope: 'open' } },
    'tasks.deps.tree': { gateway: 'query', params: { epicId: 'T1', format: 'json' } },
    'tasks.saga.create': {
      gateway: 'mutate',
      params: { title: 'Saga', description: 'Cloud parity', acceptance: ['AC1'], dryRun: true },
    },
    'tasks.saga.add': { gateway: 'mutate', params: { sagaId: 'T1', epicId: 'T2' } },
    'tasks.saga.detach': {
      gateway: 'mutate',
      params: { sagaId: 'T1', memberId: 'T2', reason: 'moved' },
    },
    'tasks.saga.list': { gateway: 'query', params: {} },
    'tasks.saga.members': { gateway: 'query', params: { sagaId: 'T1' } },
    'tasks.saga.rollup': { gateway: 'query', params: { sagaId: 'T1' } },
    'tasks.req.list': { gateway: 'query', params: { taskId: 'T1' } },
    'tasks.rollup': { gateway: 'query', params: { rootId: 'T1' } },
    'tasks.frontier': { gateway: 'query', params: { rootId: 'T1', role: 'dev' } },
    'tasks.label.list': { gateway: 'query', params: {} },
    'tasks.add-batch': {
      gateway: 'mutate',
      params: { tasks: [{ title: 'a' }], defaultParent: 'T1', dryRun: true },
    },
    'tasks.reparent': { gateway: 'mutate', params: { taskId: 'T2', newParentId: 'T1' } },
    'tasks.reorder': { gateway: 'mutate', params: { taskId: 'T2', position: '1' } },
    'pipeline.stage.validate': {
      gateway: 'query',
      params: { epicId: 'T1', targetStage: 'implementation' },
    },
    'pipeline.stage.history': { gateway: 'query', params: { taskId: 'T1' } },
    'pipeline.stage.guidance': { gateway: 'query', params: { epicId: 'T1', format: 'json' } },
    'pipeline.stage.record': {
      gateway: 'mutate',
      params: { taskId: 'T1', stage: 'research', status: 'completed', notes: 'done' },
    },
    'pipeline.stage.skip': {
      gateway: 'mutate',
      params: { taskId: 'T1', stage: 'research', reason: 'covered upstream' },
    },
    'pipeline.stage.reset': {
      gateway: 'mutate',
      params: { taskId: 'T1', stage: 'research', reason: 'redo' },
    },
  };
const F_OPS = Object.keys(PHASE_1_6F);
const F_GATED = ['pipeline.stage.reset'];
const F_UNGATED = F_OPS.filter((op) => !F_GATED.includes(op));
const F_MUTATES = F_UNGATED.filter((k) => PHASE_1_6F[k]?.gateway === 'mutate');
const F_QUERIES = F_OPS.filter((k) => PHASE_1_6F[k]?.gateway === 'query');
/** Phase 1.6f ops made session-bound by PR #3106 nit 2 (T14849). */
const F_SESSION_BOUND = ['pipeline.stage.record', 'pipeline.stage.skip'];

/** A request for one of the Phase 1.6f ops, split into domain + operation. */
function planReq(op: string, over: Partial<CleoRpcRequest> = {}): CleoRpcRequest {
  const spec = PHASE_1_6F[op];
  if (!spec) throw new Error('unknown op ' + op);
  const dot = op.indexOf('.');
  return req({
    gateway: spec.gateway,
    domain: op.slice(0, dot),
    operation: op.slice(dot + 1),
    params: spec.params,
    ...over,
  });
}

const defOf = (op: string) => exposedOperations().find((o) => o.domain + '.' + o.operation === op);

describe('cleo-rpc Phase 1.6f planning / structure parity (T14848)', () => {
  it('adds exactly 25 ops (13 query, 12 mutate) and only pipeline.stage.reset is gated', () => {
    expect(F_OPS).toHaveLength(25);
    expect(F_QUERIES).toHaveLength(13);
    expect(F_MUTATES).toHaveLength(11);
    for (const op of F_OPS) expect(CLEO_RPC_REMOTE_OPERATIONS).toContain(op);
    expect(defOf('pipeline.stage.reset')?.mcpApprovalRequired).toBe(true);
  });

  it.each(F_OPS)('%s is mcpExposed with the expected gateway', (op) => {
    const def = defOf(op);
    expect(def?.mcpExposed).toBe(true);
    expect(def?.gateway).toBe(PHASE_1_6F[op]?.gateway);
    if (!F_GATED.includes(op)) expect(def?.mcpApprovalRequired).not.toBe(true);
  });

  it.each(F_OPS)('%s declares every param its handler reads (accurate schema)', (op) => {
    const declared = (defOf(op)?.params ?? []).map((p) => p.name);
    for (const k of Object.keys(PHASE_1_6F[op]?.params ?? {})) expect(declared).toContain(k);
  });

  it.each([
    ['pipeline.stage.validate', ['epicId', 'targetStage']],
    ['pipeline.stage.history', ['taskId']],
    ['pipeline.stage.record', ['taskId', 'stage', 'status']],
    ['pipeline.stage.skip', ['taskId', 'stage', 'reason']],
    ['pipeline.stage.reset', ['taskId', 'stage', 'reason']],
  ] as const)('%s requires %j (was params: [])', (op, required) => {
    expect(defOf(op)?.requiredParams).toEqual(required);
  });

  it.each(F_UNGATED)('%s dispatches through the gateway as source:mcp', async (op) => {
    const { handler, calls } = fakeGateway();
    const bound = F_SESSION_BOUND.includes(op);
    const res = await createCleoRpcHandler(handler, bound ? withSession() : opts()).handle(
      planReq(op),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'ok', tool: 'cleo_' + op.replaceAll(/[.-]/g, '_') });
    expect(calls).toHaveLength(1);
    const dot = op.indexOf('.');
    expect(calls[0]).toMatchObject({
      source: 'mcp',
      gateway: PHASE_1_6F[op]?.gateway,
      domain: op.slice(0, dot),
      operation: op.slice(dot + 1),
      params: PHASE_1_6F[op]?.params,
    });
    // Only the stage writes are session-bound (PR #3106 nit 2): they carry the
    // resolved caller session; the rest run with no resolver and no sessionId.
    if (bound) expect(calls[0]?.sessionId).toBe(SES);
    else expect(calls[0]?.sessionId).toBeUndefined();
  });

  it.each(F_QUERIES)('%s runs with cleo:read only and no grant', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { caller: caller({ scopes: ['cleo:read'], mutation_grant: undefined }) }),
      AUTH,
    );
    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it.each(F_QUERIES)('%s without cleo:read is refused (scope-missing)', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { caller: caller({ scopes: ['cleo:write'] }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ...F_MUTATES,
    ...F_GATED,
  ])('%s with read-only scope is refused (scope-missing)', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { caller: caller({ scopes: ['cleo:read'] }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });

  it.each([...F_MUTATES, ...F_GATED])('%s without an idempotency_key is refused', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { idempotency_key: undefined }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'idempotency-key-required' });
    expect(calls).toHaveLength(0);
  });

  it.each(F_MUTATES)('%s from a non-owner without a grant is a non-waking ask', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { caller: caller({ mutation_grant: undefined }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'ask', reason: 'mutation-grant-required', wake: false });
    expect(calls).toHaveLength(0);
  });

  it.each(F_MUTATES)('%s runs for a non-owner with a verified grant', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(
      handler,
      (F_SESSION_BOUND.includes(op) ? withSession : opts)({
        verifyMutationGrant: () => grantClaims(),
      }),
    ).handle(planReq(op, { caller: caller() }), AUTH);
    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it.each(F_OPS)('%s refuses the other gateway (gateway-mismatch)', async (op) => {
    const { handler, calls } = fakeGateway();
    const other = PHASE_1_6F[op]?.gateway === 'query' ? 'mutate' : 'query';
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { gateway: other }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'gateway-mismatch' });
    expect(calls).toHaveLength(0);
  });

  it.each(['tasks.saga.list', 'tasks.label.list'])('%s is param-less over cleo-rpc', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { params: { taskId: 'T1' } }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['tasks.relates', { taskId: 'T1', mode: 'semantic' }],
    ['tasks.relates.add', { taskId: 'T1', targetId: 'T2', type: 'related' }],
    ['tasks.reparent', { taskId: 'T2', to: 'T1' }],
    ['pipeline.stage.record', { taskId: 'T1', stage: 'research', status: 'done', cwd: '/tmp' }],
    ['pipeline.stage.guidance', { epicId: 'T1', projectRoot: '/etc' }],
  ] as const)('%s refuses undeclared params %j', async (op, params) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { params: { ...params } }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(calls).toHaveLength(0);
  });

  describe('pipeline.stage.reset needs a signed confirm ticket', () => {
    const PARAMS = PHASE_1_6F['pipeline.stage.reset']?.params ?? {};
    const ticket = (over: Partial<CleoRpcConfirmClaims> = {}) =>
      confirmClaims(PARAMS, { op: 'pipeline.stage.reset', ...over });

    it('refuses without a ticket even with a valid grant', async () => {
      const { handler, calls } = fakeGateway();
      const res = await createCleoRpcHandler(
        handler,
        opts({ verifyConfirmTicket: () => ticket() }),
      ).handle(planReq('pipeline.stage.reset'), AUTH);
      expect(res).toMatchObject({ status: 'refused', reason: 'confirm-ticket-required' });
      expect(calls).toHaveLength(0);
    });

    it('refuses a ticket issued for tasks.delete', async () => {
      const { handler, calls } = fakeGateway();
      const res = await createCleoRpcHandler(
        handler,
        opts({ verifyConfirmTicket: () => ticket({ op: 'tasks.delete' }) }),
      ).handle(
        planReq('pipeline.stage.reset', { caller: caller({ confirm_ticket: 'tkt' }) }),
        AUTH,
      );
      expect(res).toMatchObject({ status: 'refused', reason: 'confirm-ticket-invalid' });
      expect(calls).toHaveLength(0);
    });

    it('control: runs with a matching ticket, and the ticket is single-use', async () => {
      const { handler, calls } = fakeGateway();
      const rpc = createCleoRpcHandler(handler, opts({ verifyConfirmTicket: () => ticket() }));
      const call = () =>
        rpc.handle(
          planReq('pipeline.stage.reset', { caller: caller({ confirm_ticket: 'tkt' }) }),
          AUTH,
        );
      expect(await call()).toMatchObject({ status: 'ok', tool: 'cleo_pipeline_stage_reset' });
      expect(await call()).toMatchObject({ status: 'refused', reason: 'confirm-ticket-invalid' });
      expect(calls).toHaveLength(1);
    });
  });
});

describe('resolveSession that throws fails closed for every op (PR #3105 nit)', () => {
  const THROWERS = [
    [
      'throws',
      () => {
        throw new Error('session store down');
      },
    ],
    ['rejects', () => Promise.reject(new Error('session store down'))],
  ] as const;
  const OPS: Array<[string, (over?: Partial<CleoRpcRequest>) => CleoRpcRequest]> = [
    // session-bound
    ['tasks.claim', (o) => lifecycleReq('tasks.claim', o)],
    ['tasks.current', (o) => lifecycleReq('tasks.current', o)],
    // NOT session-bound: previously these ran with no session, which let core
    // attribute them to the host's ambient CLEO_SESSION_ID / terminal session.
    ['tasks.assignee', (o) => lifecycleReq('tasks.assignee', o)],
    ['tasks.plan', (o) => lifecycleReq('tasks.plan', o)],
    ['check.gate.status', (o) => lifecycleReq('check.gate.status', o)],
    ['tasks.saga.list', (o) => planReq('tasks.saga.list', o)],
    ['tasks.relates.add', (o) => planReq('tasks.relates.add', o)],
    ['pipeline.stage.record', (o) => planReq('pipeline.stage.record', o)],
  ];

  for (const [name, resolveSession] of THROWERS) {
    it.each(OPS)(
      '%s is refused session-unbound when resolveSession ' + name,
      async (_op, build) => {
        const { handler, calls } = fakeGateway();
        const res = await createCleoRpcHandler(
          handler,
          opts({ resolveSession, isSessionLive: () => true }),
        ).handle(build(), AUTH);
        expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
        expect(calls).toHaveLength(0);
      },
    );
  }

  it('a throwing resolver spends no single-use grant', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(
      handler,
      opts({
        resolveSession: () => {
          throw new Error('session store down');
        },
        verifyMutationGrant: () => grantClaims({ jti: 'j-throw', single_use: true }),
      }),
    );
    const r = planReq('tasks.relates.add', { caller: caller() });
    expect(await rpc.handle(r, AUTH)).toMatchObject({ reason: 'session-unbound' });
    expect(rpc.consumedJtiEntries()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('control: a resolver that returns null still lets non-bound ops run without a session', async () => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(handler, opts({ resolveSession: () => null }));
    expect((await rpc.handle(planReq('tasks.saga.list'), AUTH)).status).toBe('ok');
    expect(calls[0]?.sessionId).toBeUndefined();
    expect(await rpc.handle(lifecycleReq('tasks.claim'), AUTH)).toMatchObject({
      reason: 'session-unbound',
    });
  });
});

// ---------------------------------------------------------------------------
// Phase 1.7 (T14849): PR #3106 nits — batch caps + stage-write session guard
// ---------------------------------------------------------------------------

describe('PR #3106 nit 1: remote batch ops are capped at 50 entries', () => {
  const titles = (n: number) => Array.from({ length: n }, (_, i) => ({ title: 't' + i }));
  const edges = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      from: 'T1',
      to: 'T' + (i + 2),
      type: 'related',
      reason: 'r',
    }));

  it('caps exactly tasks.add-batch (tasks) and tasks.relates.add-batch (relations + edges)', () => {
    expect(CLEO_RPC_MAX_BATCH_ENTRIES).toBe(50);
    expect(CLEO_RPC_BATCH_PARAMS).toEqual({
      'tasks.add-batch': ['tasks'],
      'tasks.relates.add-batch': ['relations', 'edges'],
    });
  });

  it.each([
    ['tasks.add-batch', (n: number) => ({ tasks: titles(n) })],
    ['tasks.relates.add-batch', (n: number) => ({ relations: edges(n) })],
    ['tasks.relates.add-batch', (n: number) => ({ edges: edges(n) })],
  ] as const)('%s with 50 entries runs', async (op, params) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      planReq(op, { params: params(50) }),
      AUTH,
    );
    expect(res.status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['tasks.add-batch', (n: number) => ({ tasks: titles(n) })],
    ['tasks.relates.add-batch', (n: number) => ({ relations: edges(n) })],
    ['tasks.relates.add-batch', (n: number) => ({ relations: edges(25), edges: edges(n - 25) })],
  ] as const)('%s with 51 entries is refused invalid-params, spending no grant', async (op, params) => {
    const { handler, calls } = fakeGateway();
    const rpc = createCleoRpcHandler(
      handler,
      opts({ verifyMutationGrant: () => grantClaims({ jti: 'j-batch', single_use: true }) }),
    );
    const res = await rpc.handle(
      planReq(op, { params: params(51), caller: caller(), idempotency_key: 'k-batch' }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(res).toMatchObject({ message: expect.stringContaining('at most 50') });
    expect(calls).toHaveLength(0);
    expect(rpc.consumedJtiEntries()).toBe(0);
    expect(rpc.idempotencyEntries()).toBe(0);
    // The same grant still works for a batch inside the cap.
    const ok = await rpc.handle(
      planReq(op, { params: params(50), caller: caller(), idempotency_key: 'k-batch-ok' }),
      AUTH,
    );
    expect(ok.status).toBe('ok');
    expect(rpc.consumedJtiEntries()).toBe(1);
  });
});

describe('PR #3106 nit 2: stage writes are session-bound', () => {
  it('pipeline.stage.record and pipeline.stage.skip are in CLEO_RPC_SESSION_BOUND_OPERATIONS', () => {
    expect(CLEO_RPC_SESSION_BOUND_OPERATIONS).toContain('pipeline.stage.record');
    expect(CLEO_RPC_SESSION_BOUND_OPERATIONS).toContain('pipeline.stage.skip');
  });

  it.each([
    'pipeline.stage.record',
    'pipeline.stage.skip',
  ])('%s without a resolver is refused session-unbound', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(planReq(op), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    'pipeline.stage.record',
    'pipeline.stage.skip',
  ])('%s with a resolver that returns null is refused session-unbound', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, opts({ resolveSession: () => null })).handle(
      planReq(op),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    'pipeline.stage.record',
    'pipeline.stage.skip',
  ])('%s with a resolved id that is not live is refused session-unbound', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(
      handler,
      opts({ resolveSession: () => SES, isSessionLive: () => false }),
    ).handle(planReq(op), AUTH);
    expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    'pipeline.stage.record',
    'pipeline.stage.skip',
  ])('control: %s runs inside the live caller session', async (op) => {
    const { handler, calls } = fakeGateway();
    const res = await createCleoRpcHandler(handler, withSession()).handle(planReq(op), AUTH);
    expect(res.status).toBe('ok');
    expect(calls[0]?.sessionId).toBe(SES);
  });
});
