/**
 * Only an answer that stays on this computer may name other projects (T16683).
 *
 * @task T16683
 */

import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import {
  isForThisComputer,
  runWithAnswerScope,
} from '@cleocode/core/sessions/connection-session-handle';
import { describe, expect, it } from 'vitest';
import { Dispatcher } from '../../dispatcher.js';
import { type CleoRpcRequest, createCleoRpcHandler } from '../cleo-rpc.js';

const seen: boolean[] = [];

/** Every domain answers with nothing and notes the scope it ran in. */
function dispatcher(): Dispatcher {
  const answer = async (domain: string, operation: string): Promise<DispatchResponse> => {
    seen.push(isForThisComputer());
    const meta = {
      gateway: 'query' as const,
      domain,
      operation,
      timestamp: '2026-12-30T00:00:00.000Z',
      duration_ms: 1,
      source: 'mcp' as const,
      requestId: 'r',
    };
    return { meta, success: true, data: {} };
  };
  const handler = (domain: string) => ({
    query: (operation: string) => answer(domain, operation),
    mutate: (operation: string) => answer(domain, operation),
    getSupportedOperations: () => ({ query: [], mutate: [] }),
  });
  return new Dispatcher({
    handlers: new Map(['tasks', 'session'].map((domain) => [domain, handler(domain)])),
  });
}

const request = (domain: string, operation: string): CleoRpcRequest => ({
  rpc_id: 'rpc-1',
  gateway: 'query',
  domain,
  operation,
  params: {},
  caller: {
    org_id: 'org-a',
    project_id: 'proj-1',
    agent_label: 'grok-bot',
    scopes: ['cleo:read', 'cleo:context:read'],
    owner_certified: false,
  },
});

describe('the answer scope of a request (T16683)', () => {
  it.each([
    ['tasks', 'plan', null],
    ['tasks', 'plan', 'ses_20261213000001_aaaaaa'],
    ['session', 'briefing.show', 'ses_20261213000001_aaaaaa'],
    ['session', 'briefing.show', null],
  ])('%s.%s for a host, session %s, is never local, also inside a CLI process', async (domain, operation, session) => {
    seen.length = 0;
    const gateway = { handle: (r: DispatchRequest) => dispatcher().dispatch(r) };
    const rpc = createCleoRpcHandler(gateway, {
      expectedOrgId: 'org-a',
      expectedProjectId: 'proj-1',
      allowedSenderKeyIds: ['k1'],
      ...(session && { resolveSession: () => session, isSessionLive: () => true }),
    });
    // `cleo rpc listen` is itself a CLI command.
    const { status } = await runWithAnswerScope(true, () =>
      rpc.handle(request(domain, operation), { senderKeyId: 'k1' }),
    );
    if (status === 'ok') expect(seen).toEqual([false]);
    else expect(seen).toEqual([]);
    if (domain === 'tasks') expect(status).toBe('ok');
  });

  it('is local for the CLI', async () => {
    seen.length = 0;
    await dispatcher().dispatch({
      gateway: 'query',
      domain: 'tasks',
      operation: 'plan',
      params: {},
      source: 'cli',
      requestId: 'r',
    });
    expect(seen).toEqual([true]);
  });
});
