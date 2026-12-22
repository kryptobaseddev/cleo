import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import type { TaskV1Meta, TaskV1StoredResult } from '@cleocode/contracts/task-v1.js';
import { chooseAgentMbxModule } from '@cleocode/core/orchestrate/agentmbx-host';
import { describe, expect, it } from 'vitest';
import {
  type CleoRpcMutationGrant,
  type CleoRpcRequest,
  cleoRpcArgsSha256,
  createCleoRpcHandler,
} from '../cleo-rpc.js';
import { type AgentMbxRpcCoreMailbox, createAgentMbxCoreRpcMailbox } from '../cleo-rpc-agentmbx.js';
import {
  type CleoRpcListenerMailbox,
  type CleoRpcReplyInput,
  startCleoRpcHostListener,
} from '../cleo-rpc-listener.js';
import {
  type AgentMbxTaskModule,
  createTaskV1RpcAdapter,
  type TaskV1Codec,
  type TaskV1ReplayStore,
} from '../task-v1.js';

const moduleChoice = await chooseAgentMbxModule('core', 'agentmbx/core');
if (!moduleChoice.ok) throw new Error(moduleChoice.reason);
const agentmbx = (await import(moduleChoice.specifier)) as AgentMbxTaskModule;

const codec: TaskV1Codec = {
  envelopeId: (envelope) =>
    typeof envelope === 'object' &&
    envelope !== null &&
    'id' in envelope &&
    typeof envelope.id === 'string'
      ? envelope.id
      : null,
  readMeta: agentmbx.readTaskMeta,
  actor: (envelope, senderVerified) => agentmbx.taskActor(envelope, { senderVerified }),
  parseBody: agentmbx.parseTaskBody,
  subject: agentmbx.taskSubject,
  checkIntentHorizon: agentmbx.checkIntentHorizon,
  idempotencyKey: agentmbx.taskIdempotencyKey,
  envelopeKind: agentmbx.taskEnvelopeKind,
  buildMetadata: agentmbx.buildTaskMetadata,
};

function intent(over: Partial<TaskV1Meta> = {}) {
  return agentmbx.buildTaskMetadata({
    op: 'claim',
    stage: 'intent',
    task: 'T100',
    seq: 1,
    expires_at: '2099-01-01T01:00:00.000Z',
    ...over,
  }).task;
}

function envelope(task: TaskV1Meta, hostKey = 'key-a', address = 'worker@host-a') {
  const host = address.slice(address.indexOf('@') + 1);
  return {
    id: `msg-${hostKey}-${task.seq}`,
    ts: '2099-01-01T00:00:00.000Z',
    from: address,
    sig: { host, key: hostKey, value: 'signed' },
    meta: {
      sender_verification: 'cloud-delegated',
      task,
      mutation_grant: {
        grant_id: `owner-grant-${hostKey}-${task.seq}`,
        signature: 'owner-grant',
        expires_at: task.expires_at ?? '',
      },
    },
    metadata: { task },
  };
}

function gatewayWith(result: (req: DispatchRequest) => DispatchResponse) {
  const calls: DispatchRequest[] = [];
  return {
    calls,
    handler: {
      handle: async (req: DispatchRequest) => {
        calls.push(req);
        return result(req);
      },
    },
  };
}

function success(req: DispatchRequest): DispatchResponse {
  return {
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
    data: {
      taskId: 'T100',
      agentId: 'worker',
      claim: {
        agentId: 'worker',
        claimedAt: '2026-12-12T00:00:00.000Z',
        leaseExpiresAt: '2026-12-12T01:00:00.000Z',
        epoch: 1,
      },
    },
  };
}

function claimed(req: DispatchRequest): DispatchResponse {
  return {
    meta: {
      gateway: req.gateway,
      domain: req.domain,
      operation: req.operation,
      timestamp: '2026-12-12T00:00:00.000Z',
      duration_ms: 1,
      source: req.source,
      requestId: req.requestId,
    },
    success: false,
    error: { code: 'E_TASK_CLAIMED', message: 'Task is already claimed' },
  };
}

function adapterFor(
  result: (req: DispatchRequest) => DispatchResponse,
  replayStore?: TaskV1ReplayStore,
  authorized: () => boolean = () => true,
  expectedTaskProject = 'proj-a',
) {
  const gateway = gatewayWith(result);
  const verifyMutationGrant = async (grant: CleoRpcMutationGrant, req: CleoRpcRequest) => {
    if (!authorized() || grant.signature === 'bad-grant') return null;
    const expiresAt =
      grant.signature === 'expired-grant'
        ? '2000-01-01T00:00:00.000Z'
        : grant.signature === 'over-horizon-grant'
          ? '2099-01-03T00:00:00.000Z'
          : grant.expires_at;
    return {
      exp: Math.floor(Date.parse(expiresAt) / 1000),
      org_id: 'org-a',
      project_id: 'proj-a',
      agent_label: req.caller.agent_label,
      op: 'tasks.claim',
      args_sha256: cleoRpcArgsSha256(
        grant.signature === 'wrong-task-grant' ? { taskId: 'T999' } : req.params,
      ),
      single_use: grant.signature !== 'reusable-grant',
      jti: grant.grant_id,
    };
  };
  const handler = createCleoRpcHandler(gateway.handler, {
    expectedOrgId: 'org-a',
    expectedProjectId: 'proj-a',
    allowedSenderKeyIds: ['key-a', 'key-b'],
    verifyMutationGrant,
    resolveSession: () => 'ses_remote',
    isSessionLive: () => true,
  });
  return {
    calls: gateway.calls,
    adapter: createTaskV1RpcAdapter({
      codec,
      handler,
      expectedOrgId: 'org-a',
      expectedProjectId: 'proj-a',
      expectedTaskProject,
      verifyMutationGrant,
      ...(replayStore ? { replayStore } : {}),
    }),
  };
}

function memoryReplayStore() {
  const rows = new Map<string, TaskV1StoredResult>();
  const store: TaskV1ReplayStore = {
    get: async (key) => {
      const row = rows.get(key);
      if (!row || Date.parse(row.expiresAt) <= Date.now()) return null;
      return { fingerprint: row.fingerprint, result: row.result };
    },
    getByGrantJti: async (jti) => {
      const row = [...rows.values()].find((result) => result.grantJti === jti);
      return row ? { key: row.key, fingerprint: row.fingerprint } : null;
    },
    put: async (result) => {
      const existing = rows.get(result.key);
      if (existing && existing.fingerprint !== result.fingerprint) {
        throw Object.assign(new Error('idempotency conflict'), { code: 23 });
      }
      rows.set(result.key, result);
    },
  };
  return { rows, store };
}

describe('task/v1 claim mapping', () => {
  it("returns CLEO's applied claim with the retained epoch and verified holder", async () => {
    const { adapter, calls } = adapterFor(success);
    const stored = envelope(intent({ epoch: 0 }));
    stored.meta.on_behalf_of = 'cleo-lead';
    const reply = await adapter.handle({
      envelope: stored,
      body: '',
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    expect(reply?.metadata.task).toMatchObject({
      op: 'claim',
      stage: 'applied',
      epoch: 1,
      holder: { agent: 'worker@host-a' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toMatchObject({ taskId: 'T100', expectedEpoch: 0 });
  });

  it('returns the CLEO claim refusal without reclassifying it', async () => {
    const { adapter } = adapterFor(claimed);
    const reply = await adapter.handle({
      envelope: envelope(intent({ epoch: 0 })),
      body: '',
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    expect(reply?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_CLAIMED',
    });
  });

  it('replays one intent without rerunning the claim', async () => {
    const { adapter, calls } = adapterFor(success);
    const input = {
      envelope: envelope(intent()),
      body: '',
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    expect((await adapter.handle(input))?.metadata.task.stage).toBe('applied');
    expect((await adapter.handle(input))?.metadata.task.stage).toBe('applied');
    expect(calls).toHaveLength(1);
  });

  it('replays one durable result after an adapter restart with one gateway call', async () => {
    const { store } = memoryReplayStore();
    const first = adapterFor(success, store);
    const input = {
      envelope: envelope(intent()),
      body: '',
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    expect((await first.adapter.handle(input))?.metadata.task.stage).toBe('applied');
    const restarted = adapterFor(success, store);
    expect((await restarted.adapter.handle(input))?.metadata.task.stage).toBe('applied');
    expect(first.calls).toHaveLength(1);
    expect(restarted.calls).toHaveLength(0);
  });

  it('isolates equal task sequences by verified address and rejects operation reuse', async () => {
    const { rows, store } = memoryReplayStore();
    const first = adapterFor(success, store);
    const second = adapterFor(success, store);
    expect(
      (
        await first.adapter.handle({
          envelope: envelope(intent()),
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task.stage,
    ).toBe('applied');
    expect(
      (
        await second.adapter.handle({
          envelope: envelope(intent(), 'key-b', 'worker@host-b'),
          body: '',
          auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-b' },
        })
      )?.metadata.task.stage,
    ).toBe('applied');
    expect(rows.size).toBe(2);
    expect(
      (
        await second.adapter.handle({
          envelope: envelope(intent({ epoch: 9 }), 'key-b', 'worker@host-b'),
          body: '',
          auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-b' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_IDEMPOTENCY_CONFLICT' });
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
  });

  it('revalidates cached-result authority without dispatching', async () => {
    const { store } = memoryReplayStore();
    let authorized = true;
    const first = adapterFor(success, store, () => authorized);
    const input = {
      envelope: envelope(intent()),
      body: '',
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    expect((await first.adapter.handle(input))?.metadata.task.stage).toBe('applied');
    authorized = false;
    const restarted = adapterFor(success, store, () => authorized);
    expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_AUTHORIZATION_REQUIRED',
    });
    expect(restarted.calls).toHaveLength(0);
  });

  it('refuses a single-use grant reused under a new sequence after restart', async () => {
    const { store } = memoryReplayStore();
    const first = adapterFor(success, store);
    const firstEnvelope = envelope(intent());
    expect(
      (
        await first.adapter.handle({
          envelope: firstEnvelope,
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task.stage,
    ).toBe('applied');
    const reusedEnvelope = envelope(intent({ seq: 2 }));
    reusedEnvelope.meta.mutation_grant.grant_id = firstEnvelope.meta.mutation_grant.grant_id;
    const restarted = adapterFor(success, store);
    expect(
      (
        await restarted.adapter.handle({
          envelope: reusedEnvelope,
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_AUTHORIZATION_REQUIRED' });
    expect(restarted.calls).toHaveLength(0);
  });

  it('refuses a replay from another configured project before reading its result', async () => {
    const { store } = memoryReplayStore();
    const first = adapterFor(success, store);
    const stored = envelope(intent({ project: 'proj-a' }));
    await first.adapter.handle({
      envelope: stored,
      body: '',
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    const otherProject = adapterFor(success, store, () => true, 'proj-b');
    expect(
      (
        await otherProject.adapter.handle({
          envelope: stored,
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_PROJECT_MISMATCH' });
    expect(otherProject.calls).toHaveLength(0);
  });

  it.each([
    'bad-grant',
    'expired-grant',
    'over-horizon-grant',
    'reusable-grant',
    'wrong-task-grant',
  ])('refuses an unauthorized grant: %s', async (signature) => {
    const { adapter, calls } = adapterFor(success);
    const stored = envelope(intent());
    stored.meta.mutation_grant.signature = signature;
    expect(
      (
        await adapter.handle({
          envelope: stored,
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_AUTHORIZATION_REQUIRED' });
    expect(calls).toHaveLength(0);
  });

  it('refuses to mint authority from the intent envelope', async () => {
    const { adapter, calls } = adapterFor(success);
    const stored = envelope(intent());
    delete stored.meta.mutation_grant;
    const reply = await adapter.handle({
      envelope: stored,
      body: '',
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    expect(reply?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_AUTHORIZATION_REQUIRED',
    });
    expect(calls).toHaveLength(0);
  });

  it('refuses project mismatch and over-horizon intents without dispatch', async () => {
    const { adapter, calls } = adapterFor(success);
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ project: 'proj-b' })),
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_PROJECT_MISMATCH' });
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ expires_at: '2099-01-02T01:00:00.000Z' })),
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_INTENT_INVALID' });
    expect(calls).toHaveLength(0);
  });

  it('drops a forged sender and refuses expired or unsupported intents without dispatch', async () => {
    const { adapter, calls } = adapterFor(success);
    expect(
      await adapter.handle({
        envelope: envelope(intent()),
        body: '',
        auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-a' },
      }),
    ).toBeNull();
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ expires_at: '2000-01-01T00:00:00.000Z' })),
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_INTENT_EXPIRED' });
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ op: 'progress', state: 'active' })),
          body: '',
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_OP_UNSUPPORTED' });
    expect(calls).toHaveLength(0);
  });

  it('uses the local signed node for task metadata replies', async () => {
    const drafts: Record<string, unknown>[] = [];
    const mbx: AgentMbxRpcCoreMailbox = {
      selection: { as: 'cleo-rpc' },
      node: {
        send: (draft) => {
          drafts.push(draft);
          return { id: 'reply-1' };
        },
      },
      inbox: () => [],
      read: () => {
        throw new Error('not used');
      },
      send: () => {
        throw new Error('ordinary send must not drop task metadata');
      },
      ack: () => ({ acked: [], failed: [] }),
    };
    const box = createAgentMbxCoreRpcMailbox(mbx);
    const task = {
      ...intent(),
      stage: 'applied' as const,
      epoch: 1,
      holder: { agent: 'worker@host-a' },
      lease_expires_at: '2099-01-01T00:00:00.000Z',
    };
    await box.reply({
      to: 'worker@host-a',
      inReplyTo: 'm1',
      subject: agentmbx.taskSubject(task),
      body: 'CLEO claim applied',
      idempotencyKey: agentmbx.taskIdempotencyKey(task),
      metadata: { task },
      kind: 'status',
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      from: 'cleo-rpc',
      kind: 'status',
      metadata: { task: { stage: 'applied', epoch: 1 } },
    });
  });

  it('replies with signed metadata and acknowledges the intent through the listener', async () => {
    const task = intent();
    const stored = envelope(task);
    const replies: CleoRpcReplyInput[] = [];
    const acked: string[] = [];
    const mailbox: CleoRpcListenerMailbox = {
      list: async () => [
        { id: 'm1', from: 'worker@host-a', subject: agentmbx.taskSubject(task), kind: 'request' },
      ],
      open: async () => ({
        body: '',
        envelope: stored,
        senderKeyId: 'key-a',
        senderAddress: 'worker@host-a',
      }),
      reply: async (input) => {
        replies.push(input);
        return { id: 'reply-1' };
      },
      ack: async (id) => {
        acked.push(id);
      },
    };
    const { adapter } = adapterFor(success);
    const listener = startCleoRpcHostListener({
      mailbox,
      handler: {
        handle: async () => {
          throw new Error('ordinary RPC path should not run');
        },
      },
      taskHandler: adapter,
      maxPolls: 1,
    });
    expect((await listener.done).replied).toBe(1);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      metadata: { task: { op: 'claim', stage: 'applied', epoch: 1 } },
      kind: 'status',
      idempotencyKey: agentmbx.taskIdempotencyKey({ ...task, stage: 'applied' }),
    });
    expect(acked).toEqual(['m1']);
  });
});
