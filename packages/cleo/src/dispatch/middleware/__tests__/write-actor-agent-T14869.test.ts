/**
 * Audit rows record the bound session's agent when CLEO_AGENT_ID is unset
 * (T14869): the write-actor middleware names the session's agent handle on
 * every mutate operation, and `resolveAuditActor` reads it.
 *
 * @task T14869
 */

import { resolveAuditActor } from '@cleocode/core/store/sync/write-actor';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DispatchRequest, DispatchResponse } from '../../types.js';
import { createWriteActor } from '../write-actor.js';

vi.mock('@cleocode/core/store/session-store', () => ({
  getSession: vi.fn(async (id: string) =>
    id === 'ses-worker'
      ? { id, agentHandle: 'worker-a', agentIdentifier: 'worker-a' }
      : id === 'ses-anon'
        ? { id, agentHandle: null, agentIdentifier: null }
        : null,
  ),
}));

function request(sessionId?: string): DispatchRequest {
  return {
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'complete',
    params: {},
    source: 'cli',
    requestId: 'req-1',
    ...(sessionId ? { sessionId } : {}),
  };
}

const response = { success: true, data: {} } as unknown as DispatchResponse;

async function actorDuring(sessionId?: string): Promise<string> {
  let seen = '';
  await createWriteActor()(request(sessionId), async () => {
    await Promise.resolve();
    seen = resolveAuditActor();
    return response;
  });
  return seen;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('audit actor from the bound session (T14869)', () => {
  it('records the bound session agent when CLEO_AGENT_ID is unset', async () => {
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    expect(await actorDuring('ses-worker')).toBe('worker-a');
  });

  it('an explicit CLEO_AGENT_ID still wins', async () => {
    vi.stubEnv('CLEO_AGENT_ID', 'named-agent');
    expect(await actorDuring('ses-worker')).toBe('named-agent');
  });

  it("falls back to 'cleo' with no session, or a session with no agent", async () => {
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    expect(await actorDuring()).toBe('cleo');
    expect(await actorDuring('ses-anon')).toBe('cleo');
    expect(await actorDuring('ses-missing')).toBe('cleo');
    expect(resolveAuditActor()).toBe('cleo');
  });
});
