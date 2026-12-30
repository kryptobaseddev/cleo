/**
 * Goal reads over MCP and the hosted cleo-rpc allowlist (T16332): three
 * queries bound to the caller's session and one project-wide read (T16416).
 *
 * @task T16332
 */

import { OPERATIONS } from '@cleocode/contracts';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { describe, expect, it } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import {
  CLEO_RPC_REMOTE_OPERATIONS,
  CLEO_RPC_SESSION_BOUND_OPERATIONS,
  type CleoRpcRequest,
  createCleoRpcHandler,
} from '../cleo-rpc.js';
import { operationToToolName } from '../tool-naming.js';
import { exposedOperations } from '../tools-list.js';

const READS: Record<string, Record<string, unknown>> = {
  'goal.status': { taskId: 'T1' },
  'goal.progress': { taskId: 'T1' },
  'goal.draft.show': { slug: 'ship-a' },
};
const SES = 'ses_20261213000001_aaaaaa';
const AUTH = { senderKeyId: 'k1' };

function host(resolveSession?: () => string | null) {
  const calls: DispatchRequest[] = [];
  const gateway: GatewayHandler = {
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
  };
  const rpc = createCleoRpcHandler(gateway, {
    expectedOrgId: 'org-a',
    expectedProjectId: 'proj-1',
    allowedSenderKeyIds: ['k1'],
    ...(resolveSession ? { resolveSession, isSessionLive: () => true } : {}),
  });
  return { calls, rpc };
}

function request(
  key: string,
  params: Record<string, unknown>,
  gateway: 'query' | 'mutate' = 'query',
): CleoRpcRequest {
  return {
    rpc_id: 'rpc-1',
    gateway,
    domain: 'goal',
    operation: key.slice('goal.'.length),
    params,
    caller: {
      org_id: 'org-a',
      project_id: 'proj-1',
      agent_label: 'grok-bot',
      scopes: gateway === 'query' ? ['cleo:read'] : ['cleo:read', 'cleo:write'],
      owner_certified: gateway === 'mutate',
    },
    ...(gateway === 'mutate' ? { idempotency_key: 'idem-1' } : {}),
  };
}

describe('goal reads over a host (T16332)', () => {
  it('the four reads are all a host has of a goal, and none writes', () => {
    const names = [...Object.keys(READS), 'goal.list'].sort();
    const goal = OPERATIONS.filter((o) => o.domain === 'goal');
    expect(goal.map((o) => `goal.${o.operation}`).sort()).toEqual(names);
    expect(goal.every((o) => o.gateway === 'query' && o.mcpExposed === true)).toBe(true);
    const remote = (list: readonly string[]) => list.filter((k) => k.startsWith('goal.')).sort();
    expect(remote(CLEO_RPC_REMOTE_OPERATIONS)).toEqual(names);
    expect(remote(CLEO_RPC_SESSION_BOUND_OPERATIONS)).toEqual(Object.keys(READS).sort());
    const tools = exposedOperations().map((o) => operationToToolName(o));
    expect(tools).toEqual(
      expect.arrayContaining([
        'cleo_goal_list',
        'cleo_goal_status',
        'cleo_goal_progress',
        'cleo_goal_draft_show',
      ]),
    );
  });

  it('T16416 never resolves a session even on a host that provisions one', async () => {
    let resolved = 0;
    const unbound = host();
    expect((await unbound.rpc.handle(request('goal.list', {}), AUTH)).status).toBe('ok');
    expect(unbound.calls[0]).not.toHaveProperty('sessionId');
    const { rpc, calls } = host(() => {
      resolved++;
      return SES;
    });
    const input = request('goal.list', { slug: 'ship-a' });
    expect((await rpc.handle(input, AUTH)).status).toBe('ok');
    expect(resolved).toBe(0);
    expect(calls[0]).not.toHaveProperty('sessionId');
    expect(calls[0]).toMatchObject({ gateway: 'query', params: { slug: 'ship-a' } });
    for (const other of [
      { ...input.caller, project_id: 'foreign' },
      { ...input.caller, scopes: [] },
    ]) {
      expect((await rpc.handle({ ...input, caller: other }, AUTH)).status).toBe('refused');
    }
    expect((await rpc.handle(request('goal.list', {}, 'mutate'), AUTH)).status).toBe('refused');
    expect(calls).toHaveLength(1);
  });

  it.each(
    Object.entries(READS),
  )('%s runs as the caller session with read scope', async (key, params) => {
    const { rpc, calls } = host(() => SES);
    expect((await rpc.handle(request(key, params), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ gateway: 'query', sessionId: SES, params });
  });

  it.each(Object.entries(READS))('%s without a caller session is refused', async (key, params) => {
    for (const { rpc, calls } of [host(), host(() => null)]) {
      expect(await rpc.handle(request(key, params), AUTH)).toMatchObject({
        status: 'refused',
        reason: 'session-unbound',
      });
      expect(calls).toHaveLength(0);
    }
  });

  it.each([
    'start',
    'close',
    'approve',
    'waive',
    'draft',
  ])('goal.%s is not reachable, even for a certified caller', async (op) => {
    const { rpc, calls } = host(() => SES);
    const res = await rpc.handle(request(`goal.${op}`, {}, 'mutate'), AUTH);
    expect(res.status).toBe('refused');
    expect(calls).toHaveLength(0);
  });
});
