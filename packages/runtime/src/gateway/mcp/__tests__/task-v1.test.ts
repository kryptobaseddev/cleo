import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import type { TaskV1Meta } from '@cleocode/contracts/task-v1.js';
import { describe, expect, it } from 'vitest';
import * as agentmbx from '../../../../../cleo/node_modules/agentmbx/dist/core.js';
import { createCleoRpcHandler } from '../cleo-rpc.js';
import { type AgentMbxRpcCoreMailbox, createAgentMbxCoreRpcMailbox } from '../cleo-rpc-agentmbx.js';
import {
  type CleoRpcListenerMailbox,
  type CleoRpcReplyInput,
  startCleoRpcHostListener,
} from '../cleo-rpc-listener.js';
import { createTaskV1RpcAdapter, type TaskV1Codec } from '../task-v1.js';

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
    expires_at: '2099-01-01T00:00:00.000Z',
    ...over,
  }).task;
}

function envelope(task: TaskV1Meta, hostKey = 'key-a', address = 'worker@host-a') {
  const host = address.slice(address.indexOf('@') + 1);
  return {
    id: `msg-${hostKey}-${task.seq}`,
    from: address,
    sig: { host, key: hostKey, value: 'signed' },
    meta: { sender_verification: 'cloud-delegated', task },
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

function adapterFor(result: (req: DispatchRequest) => DispatchResponse) {
  const gateway = gatewayWith(result);
  const handler = createCleoRpcHandler(gateway.handler, {
    expectedOrgId: 'org-a',
    expectedProjectId: 'proj-a',
    allowedSenderKeyIds: ['key-a', 'key-b'],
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
    }),
  };
}

describe('task/v1 claim mapping', () => {
  it("returns CLEO's applied claim with the retained epoch and verified holder", async () => {
    const { adapter, calls } = adapterFor(success);
    const reply = await adapter.handle({
      envelope: envelope(intent({ epoch: 0 })),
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

  it('returns the CLEO refusal and maps a stale expected epoch to gate 38', async () => {
    const { adapter } = adapterFor(claimed);
    const reply = await adapter.handle({
      envelope: envelope(intent({ epoch: 0 })),
      body: '',
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    expect(reply?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'task.claim.stale-epoch',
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
