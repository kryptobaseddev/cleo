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

import { runWithConnectionHandle } from '@cleocode/core/sessions/connection-session-handle';
import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '@cleocode/core/store/__tests__/test-db-helper';
import { createSession, endSession } from '@cleocode/core/store/session-store';
import { completeTask } from '@cleocode/core/tasks/complete';
import {
  CLAIM_AUTHOR_ACTIONS,
  reviewAuthors,
  reviewerIsAuthor,
} from '@cleocode/core/tasks/review-verdict';
import { createGatewayHandler, type GatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import {
  type CleoRpcRequest,
  createCleoRpcHandler,
  type MutationGrantVerifier,
} from '@cleocode/runtime/gateway/mcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TasksHandler } from '../tasks.js';

const ORG = 'org-a';
const PROJ = 'relay-slug-1';
const KEY = 'nx-relay-1';
const AUTH = { senderKeyId: KEY };
const SES_HOST = 'ses_20261212000001_hostaa';
const SES_REMOTE = 'ses_20261212000002_remote';
/** Accepts the fixture grant, including the claim overrides these tests use. */
const verifyMutationGrant: MutationGrantVerifier = (_grant, request) => ({
  exp: Math.floor(Date.now() / 1000) + 300,
  org_id: ORG,
  project_id: PROJ,
  agent_label: request.caller.agent_label,
  delegated_by: 'owner',
  delegator: { owner_id: 'owner-1' },
  rule_id: 'rule-1',
  rule_operations: ['tasks.claim:force', 'tasks.unclaim:force'],
});
const TRUST = { allowedSenderKeyIds: [KEY], expectedOwnerId: 'owner-1', verifyMutationGrant };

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
    await session(SES_REMOTE, 'session-handle-not-the-caller');
    // The host daemon's own ambient session: remote claims must never use it.
    vi.stubEnv('CLEO_SESSION_ID', SES_HOST);
    gateway = createGatewayHandler({ handlers: new Map([['tasks', new TasksHandler()]]) });
  });

  afterEach(async () => {
    await env.cleanup();
    vi.unstubAllEnvs();
  });

  const rpcReq = (
    operation: 'claim' | 'unclaim' | 'update' | 'add-batch',
    key: string,
    params: Record<string, unknown> = { taskId: 'T001' },
  ): CleoRpcRequest => ({
    rpc_id: 'rpc-' + key,
    idempotency_key: key,
    gateway: 'mutate',
    domain: 'tasks',
    operation,
    params,
    caller: {
      org_id: ORG,
      project_id: PROJ,
      agent_label: 'kimi-dev',
      scopes: ['cleo:read', 'cleo:write'],
      owner_certified: false,
      mutation_grant: {
        grant_id: 'g1',
        signature: 'sig',
        expires_at: '2099-01-01T00:00:00.000Z',
      },
    },
  });

  const handler = () =>
    createCleoRpcHandler(gateway, {
      expectedOrgId: ORG,
      expectedProjectId: PROJ,
      ...TRUST,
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

  it('counts the remote claimant as an author for the independent-verdict rule', async () => {
    const rpc = handler();
    expect((await rpc.handle(rpcReq('claim', 'k-author'), AUTH)).status).toBe('ok');
    const task = await env.accessor.loadSingleTask('T001');
    if (!task) throw new Error('claim fixture missing');
    const claimRows = await env.accessor.queryAuditLog({
      taskIds: ['T001'],
      actions: CLAIM_AUTHOR_ACTIONS,
    });
    const authors = reviewAuthors(task, claimRows, []);
    expect(authors.sessionIds).toContain(SES_REMOTE);
    expect(reviewerIsAuthor(authors, { sessionId: SES_REMOTE, agentId: 'kimi-dev' })).toBe(true);
    expect(reviewerIsAuthor(authors, { sessionId: SES_HOST, agentId: 'host-daemon' })).toBe(false);
  });

  it('fences local completion to the remote claim generation', async () => {
    const rpc = handler();
    expect((await rpc.handle(rpcReq('claim', 'k-completion'), AUTH)).status).toBe('ok');
    await env.accessor.claimTask('T001', {
      sessionId: SES_HOST,
      agentId: 'host-daemon',
      mode: 'force',
      expectedEpoch: 1,
    });
    await expect(
      completeTask({ taskId: 'T001', expectedEpoch: 1 }, env.tempDir, env.accessor),
    ).rejects.toMatchObject({ code: 35 });
    expect((await env.accessor.loadSingleTask('T001'))?.status).toBe('active');
    vi.stubEnv('CLEO_SESSION_ID', SES_REMOTE);
    await expect(
      completeTask({ taskId: 'T001', expectedEpoch: 2 }, env.tempDir, env.accessor),
    ).rejects.toMatchObject({ code: 35 });
    expect((await env.accessor.loadSingleTask('T001'))?.status).toBe('active');
    vi.stubEnv('CLEO_SESSION_ID', SES_HOST);
    const completed = await completeTask(
      { taskId: 'T001', expectedEpoch: 2 },
      env.tempDir,
      env.accessor,
    );
    expect(completed.task.status).toBe('done');
  });

  it.each([
    ['released', null],
    ['handed to another agent with a reservation', 'other@host'],
    ['held by another session whose claim expired', undefined],
  ])('T16850 refuses a late remote done with the right epoch on a task that is %s', async (_, reserveFor) => {
    const rpc = handler();
    if (reserveFor === undefined) {
      await env.accessor.claimTask('T001', { sessionId: SES_HOST, agentId: null, mode: 'acquire' });
      await env.accessor.updateTaskFields('T001', { leaseExpiresAt: '2000-01-01T00:00:00.000Z' });
    } else {
      expect((await rpc.handle(rpcReq('claim', 'k-late'), AUTH)).status).toBe('ok');
      await env.accessor.unclaimTask('T001', {
        sessionId: SES_REMOTE,
        ...(reserveFor && {
          reserveFor,
          reserveUntil: new Date(Date.now() + 60_000).toISOString(),
        }),
      });
    }
    const before = await env.accessor.loadSingleTask('T001');
    expect(before?.claim?.epoch ?? before?.claimEpoch).toBe(1);
    // A remote done needs a signed ticket, so this enters where the handler dispatches it. The
    // epoch of the fence is not the caller's to send.
    for (const sent of [{}, { fencedEpoch: 1 }]) {
      const params = { taskId: 'T001', expectedEpoch: 1, ...sent };
      const late = await runWithConnectionHandle(
        'conn-late',
        () => new TasksHandler().mutate('complete', params),
        SES_REMOTE,
      );
      expect(late.success).toBe(false);
      expect(late.error?.message).toMatch(/has no claim held by|is claimed by/);
    }
    expect((await env.accessor.loadSingleTask('T001'))?.status).toBe('pending');
  });

  it('fences add-batch to the current parent epoch', async () => {
    const rpc = handler();
    expect((await rpc.handle(rpcReq('claim', 'k-batch'), AUTH)).status).toBe('ok');
    await env.accessor.claimTask('T001', {
      sessionId: SES_HOST,
      agentId: 'host-daemon',
      mode: 'force',
      expectedEpoch: 1,
    });
    const stale = await rpc.handle(
      rpcReq('add-batch', 'k-batch-stale', {
        defaultParent: 'T001',
        tasks: [{ title: 'Stale child', acceptance: [] }],
        expectedEpoch: 1,
      }),
      AUTH,
    );
    expect(stale.status).toBe('ok');
    if (stale.status !== 'ok') return;
    expect(stale.response).toMatchObject({
      success: false,
      error: { code: 'E_TASK_CLAIMED', exitCode: 35 },
    });
    expect((await env.accessor.getChildren('T001')).length).toBe(0);

    const nonHolder = await rpc.handle(
      rpcReq('add-batch', 'k-batch-current', {
        defaultParent: 'T001',
        tasks: [{ title: 'Non-holder child', acceptance: [] }],
        expectedEpoch: 2,
      }),
      AUTH,
    );
    expect(nonHolder.status).toBe('ok');
    if (nonHolder.status !== 'ok') return;
    expect(nonHolder.response.success).toBe(false);
    expect((await env.accessor.getChildren('T001')).length).toBe(0);

    expect(
      (
        await rpc.handle(
          rpcReq('claim', 'k-batch-reclaim', {
            taskId: 'T001',
            forceClaim: true,
            expectedEpoch: 2,
          }),
          AUTH,
        )
      ).status,
    ).toBe('ok');
    const current = await rpc.handle(
      rpcReq('add-batch', 'k-batch-holder', {
        defaultParent: 'T001',
        tasks: [{ title: 'Current child', acceptance: [] }],
        expectedEpoch: 3,
      }),
      AUTH,
    );
    expect(current.status).toBe('ok');
    if (current.status !== 'ok') return;
    expect(current.response.success).toBe(true);
    expect((await env.accessor.getChildren('T001')).length).toBe(1);
  });

  it('does not release a lease replaced since the expected generation', async () => {
    const rpc = handler();
    expect((await rpc.handle(rpcReq('claim', 'k-release-epoch'), AUTH)).status).toBe('ok');
    await env.accessor.claimTask('T001', {
      sessionId: SES_HOST,
      agentId: 'host-daemon',
      mode: 'force',
      expectedEpoch: 1,
    });
    const stale = await rpc.handle(
      rpcReq('unclaim', 'k-stale-release', { taskId: 'T001', expectedEpoch: 1 }),
      AUTH,
    );
    expect(stale.status).toBe('ok');
    if (stale.status !== 'ok') return;
    expect(stale.response).toMatchObject({
      success: false,
      error: { code: 'E_TASK_CLAIMED' },
    });
    expect((await env.accessor.loadSingleTask('T001'))?.claim?.epoch).toBe(2);
    const current = await rpc.handle(
      rpcReq('unclaim', 'k-current-release', {
        taskId: 'T001',
        expectedEpoch: 2,
        forceClaim: true,
      }),
      AUTH,
    );
    expect(current.status).toBe('ok');
    if (current.status !== 'ok') return;
    expect(current.response).toMatchObject({ success: true, data: { released: true } });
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
      ...TRUST,
    });
    expect(await rpc.handle(rpcReq('claim', 'k-none'), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'session-unbound',
    });
    const task = await env.accessor.loadSingleTask('T001');
    expect(task?.claim?.sessionId ?? null).toBeNull();
  });

  it('an omitted agentId claims as caller.agent_label, not the session handle or CLEO_AGENT_ID (polish 4)', async () => {
    vi.stubEnv('CLEO_AGENT_ID', 'host-env-agent');
    const claimed = await handler().handle(rpcReq('claim', 'k-agent'), AUTH);
    expect(claimed.status).toBe('ok');
    const leased = await env.accessor.loadSingleTask('T001');
    expect(leased?.claim?.agentId).toBe('kimi-dev');
    expect(leased?.claim?.sessionId).toBe(SES_REMOTE);
  });

  describe('B2b: a resolved session with no live row never falls back to the host session', () => {
    const rpcWith = (resolveSession: () => string | null) =>
      createCleoRpcHandler(gateway, {
        expectedOrgId: ORG,
        expectedProjectId: PROJ,
        ...TRUST,
        resolveSession,
      });

    it('a non-existent session id is refused (session-unbound), the host session is untouched', async () => {
      // CLEO_SESSION_ID names a LIVE host session (beforeEach): core would fall back to it.
      const res = await rpcWith(() => 'ses_20261212999999_nonexistent').handle(
        rpcReq('claim', 'k-ghost'),
        AUTH,
      );
      expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
      const task = await env.accessor.loadSingleTask('T001');
      expect(task?.claim?.sessionId ?? null).toBeNull();
    });

    it('an ended session id is refused (session-unbound)', async () => {
      await endSession(SES_REMOTE, 'done', env.tempDir);
      const res = await rpcWith(() => SES_REMOTE).handle(rpcReq('claim', 'k-ended'), AUTH);
      expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
      const task = await env.accessor.loadSingleTask('T001');
      expect(task?.claim?.sessionId ?? null).toBeNull();
    });

    it('control: the same request with the live remote session claims for the remote session', async () => {
      const res = await rpcWith(() => SES_REMOTE).handle(rpcReq('claim', 'k-live'), AUTH);
      expect(res.status).toBe('ok');
      expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId).toBe(SES_REMOTE);
    });
  });

  describe('B2a: tasks.update status:active takes the lease as the remote session', () => {
    const active = { taskId: 'T001', status: 'active' };

    it('with a resolved live session the lease lands on the remote session, not the host', async () => {
      const res = await handler().handle(rpcReq('update', 'k-upd', active), AUTH);
      expect(res.status).toBe('ok');
      if (res.status === 'ok') expect(res.response.success).toBe(true);
      const task = await env.accessor.loadSingleTask('T001');
      expect(task?.claim?.sessionId).toBe(SES_REMOTE);
      expect(task?.claim?.sessionId).not.toBe(SES_HOST);
    });

    it('without a session resolver it is refused before dispatch and no host lease is taken', async () => {
      const rpc = createCleoRpcHandler(gateway, {
        expectedOrgId: ORG,
        expectedProjectId: PROJ,
        ...TRUST,
      });
      expect(await rpc.handle(rpcReq('update', 'k-upd2', active), AUTH)).toMatchObject({
        status: 'refused',
        reason: 'session-unbound',
      });
      expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId ?? null).toBeNull();
    });

    it('a non-existent session for status:active is refused and does not claim as the host session', async () => {
      const rpc = createCleoRpcHandler(gateway, {
        expectedOrgId: ORG,
        expectedProjectId: PROJ,
        ...TRUST,
        resolveSession: () => 'ses_20261212999999_nonexistent',
      });
      expect(await rpc.handle(rpcReq('update', 'k-upd3', active), AUTH)).toMatchObject({
        status: 'refused',
        reason: 'session-unbound',
      });
      expect((await env.accessor.loadSingleTask('T001'))?.claim?.sessionId ?? null).toBeNull();
    });
  });
});
