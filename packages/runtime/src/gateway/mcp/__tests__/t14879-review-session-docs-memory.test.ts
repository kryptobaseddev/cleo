/**
 * PR review plus read-only session, docs and memory views over MCP and the
 * hosted cleo-rpc allowlist (T14879).
 *
 * Agents without the CLI (hosted harnesses, Grok Bot) could read tasks but not
 * review a PR, see a session, or read docs and memory. These tests pin each new
 * op: registry exposure, allowlist membership, session binding for the one
 * write, params that reach the handler, and refusals for what is not declared.
 *
 * @task T14879
 */

import { OPERATIONS } from '@cleocode/contracts';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { describe, expect, it } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import {
  CLEO_RPC_REMOTE_OPERATIONS,
  CLEO_RPC_SESSION_BOUND_OPERATIONS,
  type CleoRpcCaller,
  type CleoRpcRequest,
  createCleoRpcHandler,
} from '../cleo-rpc.js';
import { operationToToolName } from '../tool-naming.js';
import { buildToolsList, exposedOperations } from '../tools-list.js';

const READS: Record<string, Record<string, unknown>> = {
  'check.review.packet': { prNumber: 7, taskId: 'T1' },
  'check.review.check': { prNumber: 7, taskIds: 'T1', acs: 'AC1' },
  'session.status': {},
  'session.list': { status: 'active', limit: 5 },
  'session.show': { sessionId: 'ses_1', include: 'debrief' },
  'session.find': { query: 'x', limit: 3 },
  'session.handoff.show': { scope: 'global' },
  'session.briefing.show': { maxNextTasks: 3, scope: 'global' },
  'docs.list': { task: 'T1' },
  'docs.fetch': { attachmentRef: 'sha256:abc' },
  'docs.search': { query: 'x', limit: 3 },
  'docs.find': { similarSlug: 'x', limit: 3 },
  'docs.status': {},
  'memory.find': { query: 'x', limit: 3, lessons: true },
  'memory.timeline': { anchor: 'O-1' },
  'memory.fetch': { ids: ['O-1', 'D-2'] },
  'memory.decision.find': { query: 'x', taskId: 'T1' },
  'memory.pattern.find': { query: 'x', minFrequency: 2 },
  'memory.learning.find': { query: 'x', actionableOnly: true },
  'memory.recent': { limit: 3 },
  'memory.lessons': { scope: 'global' },
};
const VERDICT = 'check.review.verdict';
const VERDICT_PARAMS = {
  prNumber: 7,
  taskId: 'T1',
  ac: 'AC1',
  verdict: 'met',
  reason: 'the diff implements it',
  packetSha256: 'a'.repeat(64),
};

const NOW_MS = Date.parse('2026-12-13T12:00:00Z');
const AUTH = { senderKeyId: 'k1' };
const caller = (over: Partial<CleoRpcCaller> = {}): CleoRpcCaller => ({
  org_id: 'org-a',
  project_id: 'proj-1',
  agent_label: 'grok-bot',
  scopes: ['cleo:read', 'cleo:write'],
  owner_certified: false,
  mutation_grant: { grant_id: 'g1', signature: 'sig', expires_at: '2099-01-01T00:00:00.000Z' },
  ...over,
});
const opts = (over = {}) => ({
  expectedOrgId: 'org-a',
  expectedProjectId: 'proj-1',
  allowedSenderKeyIds: ['k1'],
  now: () => NOW_MS,
  verifyMutationGrant: () => ({
    exp: NOW_MS / 1000 + 300,
    org_id: 'org-a',
    project_id: 'proj-1',
    agent_label: 'grok-bot',
  }),
  ...over,
});
function gateway(): { handler: GatewayHandler; calls: DispatchRequest[] } {
  const calls: DispatchRequest[] = [];
  return {
    calls,
    handler: {
      handle: async (r: DispatchRequest): Promise<DispatchResponse> => {
        calls.push(r);
        return {
          meta: {
            gateway: r.gateway,
            domain: r.domain,
            operation: r.operation,
            timestamp: '2026-12-13T00:00:00.000Z',
            duration_ms: 1,
            source: r.source,
            requestId: r.requestId,
          },
          success: true,
          data: {},
        };
      },
    },
  };
}
function rpc(key: string, params: Record<string, unknown>, over: Partial<CleoRpcRequest> = {}) {
  const dot = key.indexOf('.');
  const gw = key === VERDICT ? 'mutate' : 'query';
  return {
    rpc_id: 'rpc-1',
    gateway: gw,
    domain: key.slice(0, dot),
    operation: key.slice(dot + 1),
    params,
    caller: caller(),
    ...(gw === 'mutate' ? { idempotency_key: 'idem-1' } : {}),
    ...over,
  } as CleoRpcRequest;
}

describe('T14879 registry exposure', () => {
  const byKey = new Map(OPERATIONS.map((o) => [o.domain + '.' + o.operation, o]));

  it('exposes exactly the 21 reads and the verdict, as queries and one mutate', () => {
    for (const key of Object.keys(READS)) {
      const def = byKey.get(key);
      expect(def, key).toBeDefined();
      expect(def?.gateway, key).toBe('query');
      expect(def?.mcpExposed, key).toBe(true);
      expect(CLEO_RPC_REMOTE_OPERATIONS, key).toContain(key);
    }
    const verdict = byKey.get(VERDICT);
    expect(verdict?.gateway).toBe('mutate');
    expect(verdict?.mcpExposed).toBe(true);
    expect(verdict?.sessionRequired).toBe(true);
    expect(CLEO_RPC_REMOTE_OPERATIONS).toContain(VERDICT);
  });

  it('lists a required array of memory IDs for a single or batch fetch (T15606)', () => {
    const tool = buildToolsList().find((entry) => entry.name === 'cleo_memory_fetch');
    expect(tool?.inputSchema).toMatchObject({
      required: ['ids'],
      properties: { ids: { type: 'array', items: { type: 'string' } } },
    });
  });

  it('the verdict acts as the caller session, so it is session-bound over cleo-rpc', () => {
    expect(CLEO_RPC_SESSION_BOUND_OPERATIONS).toContain(VERDICT);
    for (const key of Object.keys(READS)) {
      expect(CLEO_RPC_SESSION_BOUND_OPERATIONS, key).not.toContain(key);
    }
  });

  it('names the tools cleo_<domain>_<operation> and lists them for stdio MCP', () => {
    const names = new Set(exposedOperations().map((o) => operationToToolName(o)));
    for (const key of [...Object.keys(READS), VERDICT]) {
      expect(names.has('cleo_' + key.replace(/\./g, '_')), key).toBe(true);
    }
  });

  it('declares the params the handlers read, so a remote call carries them', () => {
    for (const [key, params] of Object.entries(READS)) {
      const declared = new Set((byKey.get(key)?.params ?? []).map((p) => p.name));
      if (declared.size === 0) continue;
      for (const name of Object.keys(params)) {
        expect(declared.has(name), key + ' declares ' + name).toBe(true);
      }
    }
    const v = byKey.get(VERDICT);
    expect(v?.requiredParams).toEqual(
      expect.arrayContaining(['prNumber', 'taskId', 'ac', 'verdict', 'reason', 'packetSha256']),
    );
    expect(byKey.get('memory.find')?.requiredParams).toEqual(['query']);
    // memory.find kept its --agent flag when it gained the other params (#3143 nit).
    expect(byKey.get('memory.find')?.params?.find((p) => p.name === 'agent')?.cli).toEqual({
      flag: '--agent <name>',
    });
    expect(byKey.get('session.show')?.requiredParams).toEqual(['sessionId']);
  });
});

describe('T14879 over cleo-rpc', () => {
  it.each(Object.entries(READS))('%s runs with read scope only', async (key, params) => {
    const { handler, calls } = gateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      rpc(key, params, { caller: caller({ scopes: ['cleo:read'], owner_certified: false }) }),
      AUTH,
    );
    expect(res.status, key).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ gateway: 'query', source: 'mcp', params });
  });

  it.each(Object.keys(READS))('%s without cleo:read is refused', async (key) => {
    const { handler, calls } = gateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      rpc(key, {}, { caller: caller({ scopes: ['cleo:write'] }) }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    expect(calls).toHaveLength(0);
  });

  it('an undeclared param on a declared-param read is refused, not passed through', async () => {
    const { handler, calls } = gateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      rpc('memory.find', { query: 'x', cwd: '/etc' }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(calls).toHaveLength(0);
  });

  it('keeps an explicit status target separate from the connected caller', async () => {
    const { handler, calls } = gateway();
    const sessionId = 'ses_20261213000000_abcdef';
    const target = 'ses_20261212000000_abcdef';
    const client = createCleoRpcHandler(
      handler,
      opts({ resolveSession: () => sessionId, isSessionLive: () => true }),
    );
    const res = await client.handle(
      rpc(
        'session.status',
        { sessionId: target },
        { caller: caller({ scopes: ['cleo:read'], owner_certified: false }) },
      ),
      AUTH,
    );
    expect(res.status).toBe('ok');
    expect(calls[0]).toMatchObject({ sessionId, params: { sessionId: target } });
  });

  it.each([
    'session.status',
    'docs.status',
  ])('%s refuses undeclared params over cleo-rpc (#3143 nit)', async (key) => {
    const { handler, calls } = gateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      rpc(key, { taskId: 'T1' }),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
    expect(calls).toHaveLength(0);
  });

  describe('the verdict is attributed to the remote caller, not the host (#3143 nit)', () => {
    const withSession = () =>
      opts({ resolveSession: () => 'ses_20261213000001_aaaaaa', isSessionLive: () => true });

    it('an omitted agent defaults to caller.agent_label, so the handler never falls back to the host CLEO_AGENT_ID', async () => {
      const { handler, calls } = gateway();
      const res = await createCleoRpcHandler(handler, withSession()).handle(
        rpc(VERDICT, VERDICT_PARAMS),
        AUTH,
      );
      expect(res.status).toBe('ok');
      expect(calls[0]?.params).toEqual({ ...VERDICT_PARAMS, agent: 'grok-bot' });
    });

    it('an agent other than the authenticated caller is refused', async () => {
      const { handler, calls } = gateway();
      const res = await createCleoRpcHandler(handler, withSession()).handle(
        rpc(VERDICT, { ...VERDICT_PARAMS, agent: 'someone-else' }),
        AUTH,
      );
      expect(res).toMatchObject({ status: 'refused', reason: 'invalid-params' });
      expect(calls).toHaveLength(0);
    });
  });

  it('the verdict without a resolvable caller session is refused (session-unbound)', async () => {
    const { handler, calls } = gateway();
    const res = await createCleoRpcHandler(handler, opts()).handle(
      rpc(VERDICT, VERDICT_PARAMS),
      AUTH,
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
    expect(calls).toHaveLength(0);
  });

  it('the verdict runs under the resolved caller session and needs cleo:write', async () => {
    const { handler, calls } = gateway();
    const withSession = opts({
      resolveSession: () => 'ses_20261213000001_aaaaaa',
      isSessionLive: () => true,
    });
    const denied = await createCleoRpcHandler(handler, withSession).handle(
      rpc(VERDICT, VERDICT_PARAMS, { caller: caller({ scopes: ['cleo:read'] }) }),
      AUTH,
    );
    expect(denied).toMatchObject({ status: 'refused', reason: 'scope-missing' });
    const ok = await createCleoRpcHandler(handler, withSession).handle(
      rpc(VERDICT, VERDICT_PARAMS),
      AUTH,
    );
    expect(ok.status).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      gateway: 'mutate',
      domain: 'check',
      operation: 'review.verdict',
    });
  });
});
