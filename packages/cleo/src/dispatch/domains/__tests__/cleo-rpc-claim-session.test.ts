/**
 * Real tasks.claim / tasks.unclaim through the host-side cleo-rpc handler
 * (Unified MCP Hub Phase 1.6d, T14847).
 *
 * The registry marks claim / unclaim `sessionRequired`: core resolves the
 * claimant from the caller's bound session. A remote caller has no terminal,
 * so the handler resolves a host session for it (`resolveSession`) and
 * installs it as the dispatch's connection session. These tests run the real
 * TasksHandler + gateway dispatcher on a real tasks.db and prove the lease
 * lands on the remote caller's session, never the host's ambient one.
 */

import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '@cleocode/core/store/__tests__/test-db-helper';
import { createSession } from '@cleocode/core/store/session-store';
import { createGatewayHandler, type GatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { type CleoRpcRequest, createCleoRpcHandler } from '@cleocode/runtime/gateway/mcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TasksHandler } from '../tasks.js';

const ORG = 'org-a';
const PROJ = 'relay-slug-1';
const KEY = 'nx-relay-1';
const AUTH = { senderKeyId: KEY };
const SES_HOST = 'ses_20261212000001_hostaa';
const SES_REMOTE = 'ses_20261212000002_remote';

describe('cleo-rpc tasks.claim / tasks.unclaim with a resolved caller session (T14847)', () => {
  let env: TestDbEnv;
  let gateway: GatewayHandler;

  async function session(id: string, agent: string): Promise<void> {
    await createSession(
      {
        id,
        name: id,
        status: 'active',
        scope: { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: new Date().toISOString(),
        agentHandle: agent,
      },
      env.tempDir,
    );
  }

  beforeEach(async () => {
    env = await createTestDb();
    vi.stubEnv('CLEO_DIR', env.cleoDir);
    vi.stubEnv('CLEO_ROOT', env.tempDir);
    vi.stubEnv('CLEO_AGENT_ID', undefined);
    await seedTasks(env.accessor, [
      { id: 'T001', title: 'Remote claim target', status: 'pending', priority: 'medium' },
    ]);
    await session(SES_HOST, 'host-daemon');
    await session(SES_REMOTE, 'kimi-dev');
    // The host daemon's own ambient session: remote claims must never use it.
    vi.stubEnv('CLEO_SESSION_ID', SES_HOST);
    gateway = createGatewayHandler({ handlers: new Map([['tasks', new TasksHandler()]]) });
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  const rpcReq = (operation: 'claim' | 'unclaim', key: string): CleoRpcRequest => ({
    rpc_id: 'rpc-' + key,
    idempotency_key: key,
    gateway: 'mutate',
    domain: 'tasks',
    operation,
    params: { taskId: 'T001' },
    caller: {
      org_id: ORG,
      project_id: PROJ,
      agent_label: 'kimi-dev',
      scopes: ['cleo:read', 'cleo:write'],
      owner_certified: true,
    },
  });

  const handler = () =>
    createCleoRpcHandler(gateway, {
      expectedOrgId: ORG,
      expectedProjectId: PROJ,
      allowedSenderKeyIds: [KEY],
      resolveSession: (caller) => (caller.agent_label === 'kimi-dev' ? SES_REMOTE : null),
    });

  it('claims as the remote caller session, then unclaims it', async () => {
    const rpc = handler();
    const claimed = await rpc.handle(rpcReq('claim', 'k-claim'), AUTH);
    expect(claimed.status).toBe('ok');
    if (claimed.status !== 'ok') return;
    expect(claimed.tool).toBe('cleo_tasks_claim');
    expect(claimed.response.success).toBe(true);
    expect(claimed.response.meta.sessionId).toBe(SES_REMOTE);
    const leased = await env.accessor.loadSingleTask('T001');
    expect(leased?.claim?.sessionId).toBe(SES_REMOTE);
    expect(leased?.claim?.sessionId).not.toBe(SES_HOST);

    const released = await rpc.handle(rpcReq('unclaim', 'k-unclaim'), AUTH);
    expect(released.status).toBe('ok');
    if (released.status !== 'ok') return;
    expect(released.tool).toBe('cleo_tasks_unclaim');
    expect(released.response.success).toBe(true);
    const after = await env.accessor.loadSingleTask('T001');
    expect(after?.claim?.sessionId ?? null).toBeNull();
  });

  it('a retry of the same claim replays instead of re-claiming', async () => {
    const rpc = handler();
    expect((await rpc.handle(rpcReq('claim', 'k-twice'), AUTH)).status).toBe('ok');
    const again = await rpc.handle({ ...rpcReq('claim', 'k-twice'), rpc_id: 'rpc-2' }, AUTH);
    expect(again).toMatchObject({ status: 'ok', replayed: true });
  });

  it('without a resolvable caller session the claim is refused before dispatch', async () => {
    const rpc = createCleoRpcHandler(gateway, {
      expectedOrgId: ORG,
      expectedProjectId: PROJ,
      allowedSenderKeyIds: [KEY],
    });
    expect(await rpc.handle(rpcReq('claim', 'k-none'), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'session-unbound',
    });
    const task = await env.accessor.loadSingleTask('T001');
    expect(task?.claim?.sessionId ?? null).toBeNull();
  });
});
