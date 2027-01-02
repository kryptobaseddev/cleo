import type { DatabaseSync } from 'node:sqlite';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import type {
  TaskV1BodyContent,
  TaskV1Meta,
  TaskV1StoredResult,
} from '@cleocode/contracts/task-v1.js';
import { chooseAgentMbxModule } from '@cleocode/core/orchestrate/agentmbx-host';
import {
  bindTestSession,
  createTestDb,
  makeTasks,
} from '@cleocode/core/store/__tests__/test-db-helper.js';
import { bindTasksDomain, getNativeTasksDb } from '@cleocode/core/store/sqlite.js';
import { createTaskV1ReplayStore } from '@cleocode/core/store/task-operation-results.js';
import { createTaskV1Outbox, type TaskV1Outbox } from '@cleocode/core/store/task-v1-outbox.js';
import { addBatchTasks } from '@cleocode/core/tasks/add-batch.js';
import { describe, expect, it, vi } from 'vitest';
import { createAudit } from '../../../../../cleo/src/dispatch/middleware/audit.js';
import {
  type CleoRpcMutationGrant,
  type CleoRpcRequest,
  cleoRpcArgsSha256,
  createCleoRpcHandler,
  type MutationGrantVerifier,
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
  projectTaskV1Result,
  type TaskV1Codec,
  TaskV1PendingError,
  type TaskV1ReplayStore,
} from '../task-v1.js';
import { createTaskV1ProjectionEmitter } from '../task-v1-emitter.js';

const moduleChoice = await chooseAgentMbxModule(
  'core',
  process.env.CLEO_TEST_AGENTMBX_CORE ?? 'agentmbx/core',
);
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
  parseBody: (body) => {
    if (body.includes('~~~task-body/v1')) {
      const parsed = agentmbx.parseTaskBody(body);
      if (parsed?.ok) return parsed;
      const [summary, block] = body.split('~~~task-body/v1');
      const [json] = (block ?? '').split('~~~');
      return {
        ok: true as const,
        content: JSON.parse(json ?? '{}') as TaskV1BodyContent,
        summary: (summary ?? '').trim(),
      };
    }
    if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(body)) {
      return { ok: true as const, content: { mutation_grant: body }, summary: '' };
    }
    return agentmbx.parseTaskBody(body);
  },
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
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    ...over,
  }).task;
}

function envelope(task: TaskV1Meta, hostKey = 'key-a', address = 'worker@host-a') {
  const host = address.slice(address.indexOf('@') + 1);
  return {
    id: `msg-${hostKey}-${task.seq}`,
    ts: new Date().toISOString(),
    from: address,
    sig: { host, key: hostKey, value: 'signed' },
    meta: {
      sender_verification: 'cloud-delegated',
      task,
    },
    metadata: { task },
  };
}

function grantBody(
  task: TaskV1Meta,
  hostKey = 'key-a',
  signature = 'owner-grant',
  body = '',
): string {
  const expiresAt =
    signature === 'expired-grant'
      ? '2000-01-01T00:00:00.000Z'
      : signature === 'over-horizon-grant'
        ? '2099-01-03T00:00:00.000Z'
        : (task.expires_at ?? '2099-01-01T01:00:00.000Z');
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = [
    encode({ alg: 'EdDSA', typ: 'cleo_rpc_grant_v1' }),
    encode({
      grant_id: `owner-grant-${hostKey}-${task.seq}`,
      exp: Math.floor(Date.parse(expiresAt) / 1000),
    }),
    signature,
  ].join('.');
  if (body.includes('~~~task-body/v1')) {
    const [summary, block] = body.split('~~~task-body/v1');
    const [json] = (block ?? '').split('~~~');
    const content = JSON.parse(json ?? '{}') as TaskV1BodyContent;
    return `${summary}~~~task-body/v1\n${JSON.stringify({ ...content, mutation_grant: token })}\n~~~`;
  }
  const summary = body.trimEnd();
  return `${summary}${summary ? '\n' : ''}~~~task-body/v1\n${JSON.stringify({ mutation_grant: token })}\n~~~`;
}

function asPending(result: TaskV1ResultMessage): TaskV1ResultMessage {
  return {
    ...result,
    metadata: {
      ...result.metadata,
      task: { ...result.metadata.task, stage: 'refused', code: 'E_TASK_IN_PROGRESS' },
    },
  };
}

function resetMemoryReplayRows(rows: Map<string, TaskV1StoredResult>): void {
  for (const [key, row] of rows) rows.set(key, { ...row, result: asPending(row.result) });
}

function resetNativeReplayRows(native: DatabaseSync): void {
  native.prepare('DELETE FROM tasks_task_v1_outbox').run();
  const rows = native
    .prepare('SELECT key, response_json FROM tasks_task_operation_results')
    .all() as Array<{ key: string; response_json: string }>;
  for (const row of rows) {
    const pending = asPending(JSON.parse(row.response_json) as TaskV1ResultMessage);
    native
      .prepare('UPDATE tasks_task_operation_results SET response_json = ? WHERE key = ?')
      .run(JSON.stringify(pending), row.key);
  }
}

function gatewayWith(
  result: (req: DispatchRequest) => DispatchResponse | Promise<DispatchResponse>,
) {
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
      agentId: 'worker@host-a',
      claim: {
        agentId: 'worker@host-a',
        claimedAt: '2026-12-12T00:00:00.000Z',
        leaseExpiresAt: '2026-12-12T01:00:00.000Z',
        epoch: 1,
      },
    },
  };
}

function withData(data: unknown): (req: DispatchRequest) => DispatchResponse {
  return (req) => ({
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
    data,
  });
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

function memoryOutbox(): TaskV1Outbox & { clear: () => void } {
  const entries = new Map<string, { result: TaskV1ResultMessage; sentMessageId: string | null }>();
  const sequences = new Map<string, number>();
  return {
    clear: () => entries.clear(),
    enqueue: async (input) => {
      const existing = entries.get(input.requestId);
      if (existing) {
        input.commit?.(null, existing.result);
        return { requestId: input.requestId, ...existing };
      }
      const sequenceKey = `${input.sender}\0${input.taskId}`;
      const seq = (sequences.get(sequenceKey) ?? 0) + 1;
      sequences.set(sequenceKey, seq);
      const entry = { result: input.resultForSeq(seq), sentMessageId: null };
      entries.set(input.requestId, entry);
      input.commit?.(null, entry.result);
      return { requestId: input.requestId, ...entry };
    },
    markSent: async (requestId, messageId) => {
      const existing = entries.get(requestId);
      if (existing) entries.set(requestId, { ...existing, sentMessageId: messageId });
    },
    pending: async () =>
      [...entries.entries()]
        .filter(([, entry]) => entry.sentMessageId === null)
        .map(([requestId, entry]) => ({ requestId, ...entry })),
  };
}

function crashAfterCommit(outbox: TaskV1Outbox): void {
  const enqueue = outbox.enqueue;
  let fail = true;
  outbox.enqueue = async (input) => {
    try {
      const entry = await enqueue(input);
      if (fail) {
        fail = false;
        throw new Error('simulated crash before final put');
      }
      return entry;
    } catch (error) {
      fail = false;
      throw error;
    }
  };
}

function adapterFor(
  result: (req: DispatchRequest) => DispatchResponse | Promise<DispatchResponse>,
  replayStore?: TaskV1ReplayStore,
  authorized: () => boolean = () => true,
  expectedTaskProject = 'proj-a',
  verifyOverride?: MutationGrantVerifier,
  outbox: TaskV1Outbox = memoryOutbox(),
  reportResult?: (result: TaskV1ResultMessage) => Promise<void>,
  audited = false,
) {
  const gateway = gatewayWith(result);
  const verifyMutationGrant =
    verifyOverride ??
    (async (grant: CleoRpcMutationGrant, req: CleoRpcRequest) => {
      const signature = grant.signature.split('.')[2];
      if (!authorized() || signature === 'bad-grant') return null;
      const expiresAt =
        signature === 'expired-grant'
          ? '2000-01-01T00:00:00.000Z'
          : signature === 'over-horizon-grant'
            ? '2099-01-03T00:00:00.000Z'
            : grant.expires_at;
      return {
        exp: Math.floor(Date.parse(expiresAt) / 1000),
        org_id: 'org-a',
        project_id: 'proj-a',
        agent_label: req.caller.agent_label,
        op: `${req.domain}.${req.operation}`,
        args_sha256: cleoRpcArgsSha256(
          signature === 'wrong-task-grant' ? { taskId: 'T999' } : req.params,
        ),
        single_use: signature !== 'reusable-grant',
        jti: grant.grant_id,
        ...(signature === 'owner-grant'
          ? {
              delegated_by: 'owner' as const,
              delegator: { owner_id: 'owner-1' },
              rule_id: 'owner-standing-rule',
              rule_operations: [
                'tasks.claim:takeover',
                'tasks.claim:force',
                'tasks.update:force',
                'tasks.unclaim:force',
              ],
            }
          : {}),
        ...(signature === 'lead-grant'
          ? {
              delegated_by: 'lead' as const,
              delegator: { session_id: 'ses-lead', host_key_id: 'lead-host-key' },
              rule_id: 'lead-force-rule',
              rule_operations: ['tasks.update:force'],
            }
          : {}),
        ...(signature === 'owner-without-id'
          ? { delegated_by: 'owner' as const, delegator: {} }
          : {}),
      };
    });
  const handler = createCleoRpcHandler(
    audited
      ? {
          handle: (request: DispatchRequest) =>
            createAudit()(request, () => gateway.handler.handle(request)),
        }
      : gateway.handler,
    {
      expectedOrgId: 'org-a',
      expectedProjectId: 'proj-a',
      expectedOwnerId: 'owner-1',
      allowedSenderKeyIds: ['key-a', 'key-b'],
      verifyMutationGrant,
      resolveSession: () => 'ses_remote',
      isSessionLive: () => true,
    },
  );
  return {
    calls: gateway.calls,
    handler,
    adapter: createTaskV1RpcAdapter({
      codec,
      handler,
      expectedOrgId: 'org-a',
      expectedProjectId: 'proj-a',
      expectedTaskProject,
      taskProject: expectedTaskProject,
      outbox,
      expectedOwnerId: 'owner-1',
      allowedSenderKeyIds: ['key-a', 'key-b'],
      verifyMutationGrant,
      ...(replayStore ? { replayStore } : {}),
      ...(reportResult ? { reportResult } : {}),
    }),
  };
}

function memoryReplayStore(failFinalPut = false) {
  let failNextPut = failFinalPut;
  const rows = new Map<string, TaskV1StoredResult>();
  const ledger = new Map<string, Pick<DispatchResponse, 'success' | 'data' | 'error'>>();
  const store: TaskV1ReplayStore = {
    get: async (key) => {
      const row = rows.get(key);
      if (!row || Date.parse(row.expiresAt) <= Date.now()) return null;
      return {
        fingerprint: row.fingerprint,
        result: row.result,
        ownerId: row.ownerId ?? null,
        ownerHeartbeatAt: row.ownerHeartbeatAt ?? null,
        ledgerApplied: false,
        createdAt: row.createdAt,
      };
    },
    getByGrantJti: async (jti) => {
      const row = [...rows.values()].find((result) => result.grantJti === jti);
      return row ? { key: row.key, fingerprint: row.fingerprint } : null;
    },
    heartbeat: async (key, ownerId, heartbeatAt) => {
      const row = rows.get(key);
      if (row?.ownerId === ownerId) rows.set(key, { ...row, ownerHeartbeatAt: heartbeatAt });
    },
    refuseStale: async (result, ownerId, ownerHeartbeatAt) => {
      const row = rows.get(result.key);
      if (
        !row ||
        row.fingerprint !== result.fingerprint ||
        row.result.metadata.task.code !== 'E_TASK_IN_PROGRESS' ||
        (row.ownerId ?? null) !== ownerId ||
        (row.ownerHeartbeatAt ?? null) !== ownerHeartbeatAt
      ) {
        return false;
      }
      rows.set(result.key, result);
      return true;
    },
    getLedgerResult: async (requestId) => ledger.get(requestId) ?? null,
    begin: async (result) => {
      const existing = rows.get(result.key);
      if (existing) {
        if (existing.fingerprint !== result.fingerprint) {
          throw Object.assign(new Error('idempotency conflict'), { code: 23 });
        }
        return 'exists' as const;
      }
      if ([...rows.values()].some((row) => row.grantJti === result.grantJti)) {
        throw Object.assign(new Error('grant conflict'), {
          code: 23,
          codeName: 'E_TASK_AUTHORIZATION_REQUIRED',
        });
      }
      rows.set(result.key, result);
      return 'started' as const;
    },
    putAtomic: (_native, result) => {
      if (failNextPut) {
        failNextPut = false;
        throw new Error('simulated crash before final put');
      }
      const existing = rows.get(result.key);
      if (existing && existing.fingerprint !== result.fingerprint) {
        throw Object.assign(new Error('idempotency conflict'), { code: 23 });
      }
      rows.set(result.key, result);
    },
    refuseStaleAtomic: (_native, result, ownerId, ownerHeartbeatAt) => {
      const row = rows.get(result.key);
      if (
        !row ||
        row.fingerprint !== result.fingerprint ||
        row.result.metadata.task.code !== 'E_TASK_IN_PROGRESS' ||
        (row.ownerId ?? null) !== ownerId ||
        (row.ownerHeartbeatAt ?? null) !== ownerHeartbeatAt
      ) {
        return false;
      }
      rows.set(result.key, result);
      return true;
    },
    put: async (result) => {
      if (failNextPut) {
        failNextPut = false;
        throw new Error('simulated crash before final put');
      }
      const existing = rows.get(result.key);
      if (existing && existing.fingerprint !== result.fingerprint) {
        throw Object.assign(new Error('idempotency conflict'), { code: 23 });
      }
      rows.set(result.key, result);
    },
  };
  return { rows, store, ledger };
}

describe('task/v1 claim mapping', () => {
  it("returns CLEO's applied claim with the retained epoch and verified holder", async () => {
    const { adapter, calls } = adapterFor(success);
    const stored = envelope(intent({ epoch: 0 }));
    stored.meta.on_behalf_of = 'cleo-lead';
    const reply = await adapter.handle({
      envelope: stored,
      body: grantBody(intent()),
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
      body: grantBody(intent()),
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
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    expect((await adapter.handle(input))?.metadata.task.stage).toBe('applied');
    expect((await adapter.handle(input))?.metadata.task.stage).toBe('applied');
    expect(calls).toHaveLength(1);
  });

  it('reports both the initial result and its durable replay', async () => {
    const { store } = memoryReplayStore();
    const reported: TaskV1ResultMessage[] = [];
    const reportResult = async (result: TaskV1ResultMessage) => {
      reported.push(result);
    };
    const first = adapterFor(
      success,
      store,
      undefined,
      'proj-a',
      undefined,
      undefined,
      reportResult,
    );
    const input = {
      envelope: envelope(intent()),
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    await first.adapter.handle(input);
    const restarted = adapterFor(
      success,
      store,
      undefined,
      'proj-a',
      undefined,
      undefined,
      reportResult,
    );
    await restarted.adapter.handle(input);
    expect(reported.map((result) => result.metadata.task)).toEqual([
      expect.objectContaining({ op: 'claim', stage: 'applied', seq: 1 }),
      expect.objectContaining({ op: 'claim', stage: 'applied', seq: 1 }),
    ]);
    expect(first.calls).toHaveLength(1);
    expect(restarted.calls).toHaveLength(0);
  });

  it('replays one durable result after an adapter restart with one gateway call', async () => {
    const { rows, store } = memoryReplayStore();
    const first = adapterFor(success, store);
    const input = {
      envelope: envelope(intent()),
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    expect((await first.adapter.handle(input))?.metadata.task.stage).toBe('applied');
    expect([...rows.values()][0]?.result.metadata.task.stage).toBe('applied');
    const restarted = adapterFor(success, store);
    expect((await restarted.adapter.handle(input))?.metadata.task.stage).toBe('applied');
    expect(first.calls).toHaveLength(1);
    expect(restarted.calls).toHaveLength(0);
  });

  it('keeps a crash pending, then recovers the ledger result without dispatching again', async () => {
    const { rows, store, ledger } = memoryReplayStore(true);
    const outbox = memoryOutbox();
    crashAfterCommit(outbox);
    const first = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
    const input = {
      envelope: envelope(intent()),
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    await expect(first.adapter.handle(input)).rejects.toThrow('simulated crash before final put');
    expect(first.calls).toHaveLength(1);
    outbox.clear();
    resetMemoryReplayRows(rows);
    const restarted = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
    await expect(restarted.adapter.handle(input)).rejects.toBeInstanceOf(TaskV1PendingError);
    expect(restarted.calls).toHaveLength(0);
    const canonicalRequest: DispatchRequest = {
      gateway: 'mutate',
      domain: 'tasks',
      operation: 'claim',
      params: { taskId: 'T100' },
      source: 'mcp',
      requestId: input.envelope.id,
    };
    ledger.set(input.envelope.id, success(canonicalRequest));
    expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
      stage: 'applied',
      op: 'claim',
    });
    expect(restarted.calls).toHaveLength(0);
  });

  it.each([
    {
      name: 'claim',
      task: intent(),
      data: {
        taskId: 'T100',
        agentId: 'worker@host-a',
        claim: {
          agentId: 'worker@host-a',
          sessionId: 'ses-a',
          leaseExpiresAt: '2099-01-01T01:00:00.000Z',
          epoch: 1,
        },
      },
    },
    {
      name: 'progress',
      task: intent({ op: 'progress', epoch: 1, state: 'testing', pct: 50 }),
      data: { claim: { epoch: 1, leaseExpiresAt: '2099-01-01T01:00:00.000Z' } },
    },
    {
      name: 'decompose',
      task: intent({ op: 'decompose', epoch: 1, children: 1 }),
      data: { tasks: [{ task: { id: 'T101' } }] },
    },
  ])('recovers $name using the original pending timestamp', async ({ task, data }) => {
    const { store, rows, ledger } = memoryReplayStore(true);
    const result = withData(data);
    const outbox = memoryOutbox();
    crashAfterCommit(outbox);
    const first = adapterFor(result, store, undefined, 'proj-a', undefined, outbox);
    const input = {
      envelope: envelope(task),
      body:
        task.op === 'decompose'
          ? grantBody(
              task,
              'key-a',
              'owner-grant',
              `Split\n~~~task-body/v1\n${JSON.stringify({ children: [{ title: 'Child', acceptance: ['Done'] }] })}\n~~~`,
            )
          : grantBody(task),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    await expect(first.adapter.handle(input)).rejects.toThrow('simulated crash before final put');
    outbox.clear();
    resetMemoryReplayRows(rows);
    const pending = [...rows.values()][0];
    if (!pending) throw new Error('pending operation was not stored');
    const createdAt = pending.createdAt;
    const original = store.getLedgerResult;
    store.getLedgerResult = async (requestId, effect) => {
      expect(effect?.createdAt).toBe(createdAt);
      return original(requestId, effect);
    };
    ledger.set(
      input.envelope.id,
      result({
        gateway: 'mutate',
        domain: 'tasks',
        operation: 'claim',
        params: {},
        source: 'mcp',
        requestId: input.envelope.id,
      }),
    );

    const restarted = adapterFor(result, store, undefined, 'proj-a', undefined, outbox);
    expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
      op: task.op,
      stage: 'applied',
    });
    expect(restarted.calls).toHaveLength(0);
  });

  it('serializes shared-connection workers so one rollback cannot erase a replied fact', async () => {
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
      const outbox = createTaskV1Outbox(env.tempDir);
      const fixture = adapterFor(
        async (request) => {
          if (request.requestId === 'msg-key-a-1') {
            const { native } = await bindTasksDomain(env.tempDir);
            native.exec('BEGIN IMMEDIATE');
            markFirstStarted();
            await firstMayFinish;
            if (native.isTransaction) native.exec('ROLLBACK');
          }
          return success(request);
        },
        undefined,
        undefined,
        'proj-a',
        undefined,
        outbox,
      );
      const firstTask = intent();
      const secondTask = intent({ seq: 2 });
      const first = fixture.adapter.handle({
        envelope: envelope(firstTask),
        body: grantBody(firstTask),
        auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
      });
      await firstStarted;
      let secondFinished = false;
      const second = fixture.adapter
        .handle({
          envelope: envelope(secondTask),
          body: grantBody(secondTask),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
        .then((reply) => {
          secondFinished = true;
          return reply;
        });
      for (let turn = 0; turn < 20; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const overlapped = secondFinished;
      releaseFirst();
      const replies = await Promise.all([first, second]);
      expect(overlapped).toBe(false);
      expect(replies.map((reply) => reply?.metadata.task.seq)).toEqual([1, 2]);
      expect(
        (await outbox.pending('cleo-rpc')).map((entry) => entry.result.metadata.task.seq),
      ).toEqual([1, 2]);
    } finally {
      releaseFirst();
      await env.cleanup();
    }
  });

  it('serializes a plain RPC write with a task/v1 write on the same handler', async () => {
    const env = await createTestDb();
    let releaseFirst = (): void => {};
    const firstMayFinish = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstStarted = (): void => {};
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let plainSawOpenTransaction = false;
    try {
      const outbox = createTaskV1Outbox(env.tempDir);
      const fixture = adapterFor(
        async (request) => {
          const { native } = await bindTasksDomain(env.tempDir);
          if (request.requestId === 'msg-key-a-1') {
            native.exec('BEGIN IMMEDIATE');
            markFirstStarted();
            await firstMayFinish;
            if (native.isTransaction) native.exec('ROLLBACK');
          } else if (request.requestId === 'plain-rpc') {
            plainSawOpenTransaction = native.isTransaction;
          }
          return success(request);
        },
        undefined,
        undefined,
        'proj-a',
        undefined,
        outbox,
      );
      const task = intent();
      const first = fixture.adapter.handle({
        envelope: envelope(task),
        body: grantBody(task),
        auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
      });
      await firstStarted;
      let plainFinished = false;
      const request: CleoRpcRequest = {
        rpc_id: 'plain-rpc',
        idempotency_key: 'plain-rpc',
        gateway: 'mutate',
        domain: 'tasks',
        operation: 'claim',
        params: { taskId: 'T100' },
        caller: {
          org_id: 'org-a',
          project_id: 'proj-a',
          agent_label: 'worker@host-a',
          scopes: ['cleo:write'],
          owner_certified: false,
          mutation_grant: {
            grant_id: 'plain-grant',
            signature: 'a.b.reusable-grant',
            expires_at: '2099-01-01T00:00:00.000Z',
          },
        },
      };
      const plain = fixture.handler.handle(request, {
        senderKeyId: 'key-a',
        senderAddress: 'worker@host-a',
      });
      void plain.then(() => {
        plainFinished = true;
      });
      for (let turn = 0; turn < 20; turn += 1)
        await new Promise<void>((resolve) => setImmediate(resolve));
      expect(plainFinished).toBe(false);
      releaseFirst();
      const [reply, plainResponse] = await Promise.all([first, plain]);
      expect(reply?.metadata.task.seq).toBe(1);
      expect(plainResponse.status).toBe('ok');
      expect(plainSawOpenTransaction).toBe(false);
      expect(
        (await outbox.pending('cleo-rpc')).map((entry) => entry.result.metadata.task.seq),
      ).toEqual([1]);
    } finally {
      releaseFirst();
      await env.cleanup();
    }
  });

  it('keeps a replied task/v1 fact when a plain RPC write that started first rolls back', async () => {
    const env = await createTestDb();
    let releasePlain = (): void => {};
    const plainMayFinish = new Promise<void>((resolve) => {
      releasePlain = resolve;
    });
    let markPlainStarted = (): void => {};
    const plainStarted = new Promise<void>((resolve) => {
      markPlainStarted = resolve;
    });
    try {
      const outbox = createTaskV1Outbox(env.tempDir);
      const fixture = adapterFor(
        async (request) => {
          if (request.requestId === 'plain-rpc') {
            const { native } = await bindTasksDomain(env.tempDir);
            native.exec('BEGIN IMMEDIATE');
            markPlainStarted();
            await plainMayFinish;
            if (native.isTransaction) native.exec('ROLLBACK');
          }
          return success(request);
        },
        undefined,
        undefined,
        'proj-a',
        undefined,
        outbox,
      );
      const request: CleoRpcRequest = {
        rpc_id: 'plain-rpc',
        idempotency_key: 'plain-rpc',
        gateway: 'mutate',
        domain: 'tasks',
        operation: 'claim',
        params: { taskId: 'T100' },
        caller: {
          org_id: 'org-a',
          project_id: 'proj-a',
          agent_label: 'worker@host-a',
          scopes: ['cleo:write'],
          owner_certified: false,
          mutation_grant: {
            grant_id: 'plain-grant',
            signature: 'a.b.reusable-grant',
            expires_at: '2099-01-01T00:00:00.000Z',
          },
        },
      };
      const auth = { senderKeyId: 'key-a', senderAddress: 'worker@host-a' };
      const plain = fixture.handler.handle(request, auth);
      await plainStarted;
      // No grant: refused before dispatch, so only the adapter's own queue entry can
      // keep its outbox write out of the plain write's open transaction.
      let taskReplied = false;
      const task = fixture.adapter
        .handle({ envelope: envelope(intent()), body: 'no grant here', auth })
        .then((reply) => {
          taskReplied = true;
          return reply;
        });
      for (let turn = 0; turn < 50; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const overlapped = taskReplied;
      releasePlain();
      const [reply, plainResponse] = await Promise.all([task, plain]);
      expect(plainResponse.status).toBe('ok');
      expect(reply?.metadata.task).toMatchObject({
        stage: 'refused',
        code: 'E_TASK_AUTHORIZATION_REQUIRED',
        seq: 1,
      });
      expect(
        (await outbox.pending('cleo-rpc')).map((entry) => entry.result.metadata.task.seq),
      ).toEqual([1]);
      expect(overlapped).toBe(false);
    } finally {
      releasePlain();
      await env.cleanup();
    }
  });

  it.each([
    { outcome: 'applied', result: success, expected: { op: 'claim', stage: 'applied' } },
    {
      outcome: 'refused',
      result: claimed,
      expected: { op: 'claim', stage: 'refused', code: 'E_TASK_CLAIMED' },
    },
  ])('recovers an expired $outcome intent through the real RPC audit path', async ({
    result,
    expected,
  }) => {
    const env = await createTestDb();
    try {
      vi.spyOn(process, 'cwd').mockReturnValue(env.tempDir);
      const store = createTaskV1ReplayStore(env.tempDir);
      const outbox = createTaskV1Outbox(env.tempDir);
      crashAfterCommit(outbox);
      const first = adapterFor(
        result,
        store,
        undefined,
        'proj-a',
        undefined,
        outbox,
        undefined,
        true,
      );
      const input = {
        envelope: envelope(intent()),
        body: grantBody(intent()),
        auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
      };
      await expect(first.adapter.handle(input)).rejects.toThrow('simulated crash before final put');
      vi.spyOn(Date, 'now').mockReturnValue(
        Date.parse(input.envelope.meta.task.expires_at ?? '') + 1000,
      );
      const native = getNativeTasksDb(env.tempDir);
      if (!native) throw new Error('test database is not open');
      resetNativeReplayRows(native);
      native
        .prepare(
          "UPDATE tasks_task_operation_results SET ledger_applied_at = '2026-12-22T00:00:00.000Z'",
        )
        .run();
      const restarted = adapterFor(
        result,
        store,
        undefined,
        'proj-a',
        () => {
          throw new Error('expired applied replay must not reverify the grant');
        },
        outbox,
      );
      expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject(expected);
      expect(restarted.calls).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
      await env.cleanup();
    }
  });

  it.each([
    { name: 'acquire', op: 'claim' as const, mode: 'acquire' as const, expectedEpoch: 2 },
    { name: 'take-over', op: 'claim' as const, mode: 'take-over' as const, expectedEpoch: 2 },
    { name: 'force claim', op: 'claim' as const, mode: 'force' as const, expectedEpoch: 2 },
    { name: 'renewed progress', op: 'progress' as const, mode: 'renew' as const, expectedEpoch: 1 },
  ])('recovers $name after its claim changes and intent expiry without an injected audit result', async ({
    op,
    mode,
    expectedEpoch,
  }) => {
    const env = await createTestDb();
    try {
      await env.accessor.upsertSingleTask(
        makeTasks([{ id: 'T100', title: `${op} recovery`, status: 'pending' }])[0]!,
      );
      const original = await env.accessor.claimTask('T100', {
        sessionId: mode === 'force' ? 'ses-old' : 'ses-worker',
        agentId: mode === 'force' ? 'old@host-a' : 'worker@host-a',
        mode: 'acquire',
      });
      expect(original?.epoch).toBe(1);
      if (mode === 'take-over') {
        const native = getNativeTasksDb(env.tempDir);
        if (!native) throw new Error('test database is not open');
        native
          .prepare(
            "UPDATE tasks_tasks SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = 'T100'",
          )
          .run();
      }
      const store = createTaskV1ReplayStore(env.tempDir);
      const outbox = createTaskV1Outbox(env.tempDir);
      crashAfterCommit(outbox);
      const first = adapterFor(
        async (request) => {
          const lease = await env.accessor.claimTask('T100', {
            sessionId: 'ses-worker',
            agentId: 'worker@host-a',
            mode,
          });
          if (!lease) throw new Error(`${op} did not commit`);
          return withData({ taskId: 'T100', agentId: lease.agentId, claim: lease })(request);
        },
        store,
        undefined,
        'proj-a',
        undefined,
        outbox,
      );
      const task = intent(
        op === 'claim' ? { mode, epoch: 1 } : { op, epoch: 1, state: 'testing', pct: 50 },
      );
      const input = {
        envelope: envelope(task),
        body: grantBody(task),
        auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
      };
      await expect(first.adapter.handle(input)).rejects.toThrow('simulated crash before final put');
      const { native } = await bindTasksDomain(env.tempDir);
      resetNativeReplayRows(native);
      if (mode === 'acquire') {
        expect(
          await env.accessor.unclaimTask('T100', { sessionId: 'ses-worker', force: true }),
        ).toBe(true);
      } else {
        const later = await env.accessor.claimTask('T100', {
          sessionId: 'ses-later',
          agentId: 'later@host-b',
          mode: 'force',
        });
        expect(later?.epoch).toBe(expectedEpoch + 1);
      }
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(task.expires_at ?? '') + 1000);

      const restarted = adapterFor(
        success,
        store,
        undefined,
        'proj-a',
        () => {
          throw new Error('expired applied replay must not reverify the grant');
        },
        outbox,
      );
      expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
        op,
        stage: 'applied',
        ...(op === 'claim' ? { mode, holder: { agent: 'worker@host-a' } } : {}),
        epoch: expectedEpoch,
      });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
      await env.cleanup();
    }
  });

  it('terminates an applied operation when no receipt can be recovered', async () => {
    const env = await createTestDb();
    try {
      const { store } = memoryReplayStore(true);
      const outbox = createTaskV1Outbox(env.tempDir);
      crashAfterCommit(outbox);
      const first = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
      const task = intent({ epoch: 1 });
      const input = {
        envelope: envelope(task),
        body: grantBody(task),
        auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
      };
      await expect(first.adapter.handle(input)).rejects.toThrow('simulated crash before final put');
      const { native } = await bindTasksDomain(env.tempDir);
      resetNativeReplayRows(native);
      const get = store.get;
      store.get = async (key) => {
        const cached = await get(key);
        return cached ? { ...cached, result: asPending(cached.result), ledgerApplied: true } : null;
      };
      const restarted = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
      expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
        stage: 'refused',
        code: 'E_TASK_RESULT_UNRECOVERABLE',
        epoch: 1,
      });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it('terminates a recovered decompose when its child was renamed', async () => {
    const env = await createTestDb();
    try {
      await env.accessor.upsertSingleTask(
        makeTasks([{ id: 'T100', title: 'parent', status: 'pending' }])[0]!,
      );
      await env.accessor.claimTask('T100', {
        sessionId: 'ses-worker',
        agentId: 'worker@host-a',
        mode: 'acquire',
      });
      const store = createTaskV1ReplayStore(env.tempDir);
      const outbox = createTaskV1Outbox(env.tempDir);
      crashAfterCommit(outbox);
      const first = adapterFor(
        async (request) => {
          const child = makeTasks([
            { id: 'T101', title: 'Original child', parentId: 'T100', status: 'pending' },
          ])[0]!;
          await env.accessor.upsertSingleTask(child);
          return withData({ tasks: [{ task: child }] })(request);
        },
        store,
        undefined,
        'proj-a',
        undefined,
        outbox,
      );
      const task = intent({ op: 'decompose', epoch: 1, children: 1 });
      const body = `Split\n~~~task-body/v1\n${JSON.stringify({ children: [{ title: 'Original child', acceptance: ['Done'] }] })}\n~~~`;
      const input = {
        envelope: envelope(task),
        body: grantBody(task, 'key-a', 'owner-grant', body),
        auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
      };
      await expect(first.adapter.handle(input)).rejects.toThrow('simulated crash before final put');
      expect(first.calls).toHaveLength(1);
      const { native } = await bindTasksDomain(env.tempDir);
      resetNativeReplayRows(native);
      native
        .prepare(
          "UPDATE tasks_task_operation_results SET ledger_applied_at = '2026-12-22T00:00:00.000Z'",
        )
        .run();
      native.prepare('UPDATE tasks_tasks SET title = ? WHERE id = ?').run('Renamed child', 'T101');

      const restarted = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
      expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
        stage: 'refused',
        code: 'E_TASK_RESULT_UNRECOVERABLE',
        epoch: 1,
      });
      expect(restarted.calls).toHaveLength(0);
    } finally {
      await env.cleanup();
    }
  });

  it('dedupes a decompose retried with the same sequence without changing the claim epoch', async () => {
    const env = await createTestDb();
    try {
      await env.accessor.upsertSingleTask(
        makeTasks([{ id: 'T100', title: 'parent', status: 'pending' }])[0]!,
      );
      await bindTestSession(env, 'ses-worker');
      await env.accessor.claimTask('T100', {
        sessionId: 'ses-worker',
        agentId: 'worker@host-a',
        mode: 'acquire',
      });
      process.env['CLEO_SESSION_ID'] = 'ses-worker';
      const store = createTaskV1ReplayStore(env.tempDir);
      const outbox = createTaskV1Outbox(env.tempDir);
      const first = adapterFor(
        async (request) => {
          const created = await addBatchTasks(
            {
              tasks: [{ title: 'Only child', acceptance: [] }],
              defaultParent: 'T100',
              expectedEpoch: 1,
            },
            env.accessor,
            env.tempDir,
          );
          return withData({ tasks: created.tasks })(request);
        },
        store,
        undefined,
        'proj-a',
        undefined,
        outbox,
      );
      const firstTask = intent({ op: 'decompose', epoch: 1, children: 1 });
      const body = `Split\n~~~task-body/v1\n${JSON.stringify({ children: [{ title: 'Only child', acceptance: [] }] })}\n~~~`;
      expect(
        (
          await first.adapter.handle({
            envelope: envelope(firstTask),
            body: grantBody(firstTask, 'key-a', 'owner-grant', body),
            auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
          })
        )?.metadata.task,
      ).toMatchObject({ stage: 'applied', epoch: 1, child_ids: ['T101'] });
      expect((await env.accessor.loadSingleTask('T100'))?.claimEpoch).toBe(1);

      const second = adapterFor(
        async (request) => {
          try {
            const created = await addBatchTasks(
              {
                tasks: [{ title: 'Duplicate child', acceptance: [] }],
                defaultParent: 'T100',
                expectedEpoch: 1,
              },
              env.accessor,
              env.tempDir,
            );
            return withData({ tasks: created.tasks })(request);
          } catch {
            return claimed(request);
          }
        },
        store,
        undefined,
        'proj-a',
        undefined,
        outbox,
      );
      const retry = firstTask;
      expect(
        (
          await second.adapter.handle({
            envelope: envelope(retry),
            body: grantBody(retry, 'key-a', 'owner-grant', body),
            auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
          })
        )?.metadata.task,
      ).toMatchObject({ stage: 'applied', epoch: 1, child_ids: ['T101'] });
      expect(second.calls).toHaveLength(0);
      expect(await env.accessor.getChildren('T100')).toHaveLength(1);
    } finally {
      await env.cleanup();
    }
  });

  it('finalizes a stale unapplied owner without dispatching or blocking a later retry', async () => {
    const { rows, store } = memoryReplayStore(true);
    const outbox = memoryOutbox();
    crashAfterCommit(outbox);
    const first = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
    const input = {
      envelope: envelope(intent()),
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    await expect(first.adapter.handle(input)).rejects.toThrow('simulated crash before final put');
    outbox.clear();
    resetMemoryReplayRows(rows);
    const pending = [...rows.values()][0];
    if (!pending) throw new Error('pending operation was not stored');
    rows.set(pending.key, { ...pending, ownerHeartbeatAt: '2000-01-01T00:00:00.000Z' });

    const restarted = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
    expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_NOT_APPLIED',
    });
    expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_NOT_APPLIED',
    });
    expect(restarted.calls).toHaveLength(0);
  });

  it('answers a review query again after a crash with no audit result', async () => {
    const { store } = memoryReplayStore(true);
    const outbox = memoryOutbox();
    crashAfterCommit(outbox);
    const task = intent({
      op: 'review_request',
      pr: 7,
      head: 'a'.repeat(40),
      acs: ['AC2'],
      reviewer: 'reviewer@host-b',
    });
    const input = {
      envelope: envelope(task),
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    const result = (request: DispatchRequest): DispatchResponse => ({
      ...success(request),
      data: { headSha: 'a'.repeat(40), packetSha256: 'a'.repeat(64) },
    });
    const first = adapterFor(result, store, undefined, 'proj-a', undefined, outbox);
    await expect(first.adapter.handle(input)).rejects.toThrow('simulated crash before final put');

    const restarted = adapterFor(result, store, undefined, 'proj-a', undefined, outbox);
    expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
      op: 'review_request',
      stage: 'applied',
      head: 'a'.repeat(40),
    });
    expect(first.calls).toHaveLength(1);
    expect(restarted.calls).toHaveLength(1);
  });

  it('reserves the grant atomically when two listeners race one intent', async () => {
    const { store } = memoryReplayStore();
    const first = adapterFor(success, store);
    const second = adapterFor(success, store);
    const input = {
      envelope: envelope(intent()),
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    const replies = await Promise.allSettled([
      first.adapter.handle(input),
      second.adapter.handle(input),
    ]);
    expect(first.calls.length + second.calls.length).toBe(1);
    expect(
      replies.some(
        (reply) => reply.status === 'rejected' && reply.reason instanceof TaskV1PendingError,
      ),
    ).toBe(true);
    expect(
      replies.some(
        (reply) => reply.status === 'fulfilled' && reply.value?.metadata.task.stage === 'applied',
      ),
    ).toBe(true);
  });

  it('isolates equal task sequences by verified address and rejects operation reuse', async () => {
    const { rows, store } = memoryReplayStore();
    const first = adapterFor(success, store);
    const second = adapterFor(success, store);
    expect(
      (
        await first.adapter.handle({
          envelope: envelope(intent()),
          body: grantBody(intent()),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task.stage,
    ).toBe('applied');
    expect(
      (
        await second.adapter.handle({
          envelope: envelope(intent(), 'key-b', 'worker@host-b'),
          body: grantBody(intent(), 'key-b'),
          auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-b' },
        })
      )?.metadata.task.stage,
    ).toBe('applied');
    expect(rows.size).toBe(2);
    expect(
      (
        await second.adapter.handle({
          envelope: envelope(intent({ epoch: 9 }), 'key-b', 'worker@host-b'),
          body: grantBody(intent({ epoch: 9 }), 'key-b'),
          auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-b' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_IDEMPOTENCY_CONFLICT' });
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
  });

  it('allocates authority and local facts from one sender sequence across requesters', async () => {
    const outbox = memoryOutbox();
    const first = adapterFor(success, undefined, undefined, 'proj-a', undefined, outbox);
    const release = adapterFor(
      withData({ released: true }),
      undefined,
      undefined,
      'proj-a',
      undefined,
      outbox,
    );
    const second = adapterFor(
      withData({
        taskId: 'T100',
        agentId: 'worker@host-b',
        claim: {
          agentId: 'worker@host-b',
          sessionId: 'ses-b',
          leaseExpiresAt: '2099-01-01T00:00:00.000Z',
          epoch: 2,
        },
      }),
      undefined,
      undefined,
      'proj-a',
      undefined,
      outbox,
    );
    const firstReply = await first.adapter.handle({
      envelope: envelope(intent()),
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    const releaseTask = intent({ op: 'release', epoch: 1, seq: 2 });
    const releaseReply = await release.adapter.handle({
      envelope: envelope(releaseTask),
      body: grantBody(releaseTask),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    const secondReply = await second.adapter.handle({
      envelope: envelope(intent(), 'key-b', 'worker@host-b'),
      body: grantBody(intent(), 'key-b'),
      auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-b' },
    });
    expect(firstReply?.metadata.task).toMatchObject({ seq: 1, project: 'proj-a' });
    expect(releaseReply?.metadata.task).toMatchObject({ seq: 2, project: 'proj-a' });
    expect(secondReply?.metadata.task).toMatchObject({ seq: 3, project: 'proj-a', epoch: 2 });
    expect(
      new Set([firstReply, releaseReply, secondReply].map((reply) => reply?.idempotencyKey)).size,
    ).toBe(3);
    await first.adapter.markSent?.(firstReply!, 'mbx-first');
    await release.adapter.markSent?.(releaseReply!, 'mbx-release');
    await second.adapter.markSent?.(secondReply!, 'mbx-second');
    expect(await outbox.pending('cleo-rpc')).toEqual([]);

    const req: DispatchRequest = {
      gateway: 'mutate',
      domain: 'tasks',
      operation: 'claim',
      params: { taskId: 'T100' },
      source: 'cli',
      requestId: 'local-after-remote',
    };
    let localSeq = 0;
    const emit = createTaskV1ProjectionEmitter({
      codec,
      taskAddress: (task) => `task:${task}`,
      transport: {
        send: async (input) => {
          localSeq = input.metadata?.task.seq ?? 0;
          return { ok: true, value: { id: 'mbx-local', duplicate: false } };
        },
        inbox: async () => ({ ok: true, value: [] }),
      },
      outbox,
      project: 'proj-a',
    });
    await emit(req, success(req));
    expect(localSeq).toBe(4);

    const authority = agentmbx.taskActor(
      {
        from: 'cleo-rpc@macbook',
        sig: { host: 'macbook', key: 'authority-key', value: 'signed' },
        meta: { sender_verification: 'leased' },
      },
      { senderVerified: true },
    );
    const observations = [firstReply, releaseReply, secondReply].map((reply, index) => ({
      id: `reply-${index + 1}`,
      ts: new Date(Date.parse('2026-12-22T00:00:00.000Z') + index * 1000).toISOString(),
      actor: authority,
      task: reply!.metadata.task,
      reply_to: `intent-${index + 1}`,
    }));
    const view = agentmbx.reduceTaskEvents('T100', observations, {
      isAuthority: (actor) => actor.host_key === 'authority-key',
    });
    expect(view.conflicts).toEqual([]);
    expect(view.holder).toMatchObject({ agent: 'worker@host-b', epoch: 2 });
  });

  it('allocates an early refusal before an applied claim without an authority sequence conflict', async () => {
    const { adapter } = adapterFor(success);
    const malformed = intent({ op: 'progress', state: 'testing', pct: 10 });
    const refusal = await adapter.handle({
      envelope: envelope(malformed, 'key-b', 'worker@host-b'),
      body: grantBody(malformed, 'key-b'),
      auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-b' },
    });
    const claim = intent({ epoch: 0 });
    const applied = await adapter.handle({
      envelope: envelope(claim),
      body: grantBody(claim),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    expect(refusal?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_EPOCH_REQUIRED',
      seq: 1,
    });
    expect(applied?.metadata.task).toMatchObject({ stage: 'applied', seq: 2, epoch: 1 });
    const authority = agentmbx.taskActor(
      {
        from: 'cleo-rpc@macbook',
        sig: { host: 'macbook', key: 'authority-key', value: 'signed' },
        meta: { sender_verification: 'leased' },
      },
      { senderVerified: true },
    );
    const facts = [refusal, applied].map((reply, index) => ({
      id: `early-refusal-${index + 1}`,
      ts: new Date(Date.UTC(2026, 11, 22, 0, index)).toISOString(),
      actor: authority,
      task: reply!.metadata.task,
    }));
    for (const order of [facts, [...facts].reverse()]) {
      const view = agentmbx.reduceTaskEvents('T100', order, {
        isAuthority: (actor) => actor.host_key === 'authority-key',
      });
      expect(view.conflicts).toEqual([]);
      expect(view.holder).toMatchObject({ agent: 'worker@host-a', epoch: 1 });
    }
  });

  it('allows an authorized retry after an undelivered authorization refusal', async () => {
    const { store } = memoryReplayStore();
    const outbox = memoryOutbox();
    let authorized = false;
    const first = adapterFor(success, store, () => authorized, 'proj-a', undefined, outbox);
    const task = intent();
    const input = {
      envelope: envelope(task),
      body: grantBody(task),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    };
    expect((await first.adapter.handle(input))?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_AUTHORIZATION_REQUIRED',
      seq: 1,
    });
    expect(first.calls).toHaveLength(0);
    authorized = true;
    const restarted = adapterFor(success, store, () => authorized, 'proj-a', undefined, outbox);
    expect((await restarted.adapter.handle(input))?.metadata.task).toMatchObject({
      stage: 'applied',
      seq: 2,
    });
    expect(restarted.calls).toHaveLength(1);
  });

  it('revalidates cached-result authority without dispatching', async () => {
    const { store } = memoryReplayStore();
    let authorized = true;
    const first = adapterFor(success, store, () => authorized);
    const input = {
      envelope: envelope(intent()),
      body: grantBody(intent()),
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
          body: grantBody(intent()),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task.stage,
    ).toBe('applied');
    const reusedEnvelope = envelope(intent({ seq: 2 }));
    const restarted = adapterFor(success, store);
    expect(
      (
        await restarted.adapter.handle({
          envelope: reusedEnvelope,
          body: grantBody(intent()),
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
      body: grantBody(intent()),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    const otherProject = adapterFor(success, store, () => true, 'proj-b');
    expect(
      (
        await otherProject.adapter.handle({
          envelope: stored,
          body: grantBody(intent()),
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
    expect(
      (
        await adapter.handle({
          envelope: stored,
          body: grantBody(intent(), 'key-a', signature),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_AUTHORIZATION_REQUIRED' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    'worker-grant',
    'owner-without-id',
  ])('refuses take-over without valid delegation: %s', async (signature) => {
    const { adapter, calls } = adapterFor(success);
    const task = intent({ mode: 'take-over', epoch: 1 });
    expect(
      (
        await adapter.handle({
          envelope: envelope(task),
          body: grantBody(task, 'key-a', signature),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_AUTHORIZATION_REQUIRED' });
    expect(calls).toHaveLength(0);
  });

  it('admits take-over with owner delegation', async () => {
    const { adapter, calls } = adapterFor(success);
    const task = intent({ mode: 'take-over', epoch: 1 });
    expect(
      (
        await adapter.handle({
          envelope: envelope(task),
          body: grantBody(task),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'applied', mode: 'take-over' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toMatchObject({ takeOver: true, expectedEpoch: 1 });
  });

  it('admits force with owner delegation and binds the new epoch', async () => {
    const { adapter, calls } = adapterFor(success);
    const task = intent({ mode: 'force', epoch: 2 });
    expect(
      (
        await adapter.handle({
          envelope: envelope(task),
          body: grantBody(task),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'applied', mode: 'force' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toMatchObject({ forceClaim: true, expectedEpoch: 2 });
  });

  it('maps an owner-delegated unblock override through the holder force guard', async () => {
    const { adapter, calls } = adapterFor(success);
    const task = intent({ op: 'unblock', epoch: 1 });
    expect(
      (
        await adapter.handle({
          envelope: envelope(task),
          body: grantBody(task),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ op: 'unblock', stage: 'applied' });
    expect(calls[0]?.params).toMatchObject({ forceClaim: true, expectedEpoch: 1 });
  });

  it('refuses a lead force update before consuming the operation grant', async () => {
    const { rows, store } = memoryReplayStore();
    const { adapter, calls } = adapterFor(success, store);
    const task = intent({ op: 'unblock', epoch: 1 });
    const reply = await adapter.handle({
      envelope: envelope(task),
      body: grantBody(task, 'key-a', 'lead-grant'),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    expect(reply?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_LEAD_DELEGATION_UNAVAILABLE',
    });
    expect(rows.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('refuses well-formed lead delegation until T15508 lands', async () => {
    const { adapter, calls } = adapterFor(success);
    const task = intent({ mode: 'take-over', epoch: 1 });
    const reply = await adapter.handle({
      envelope: envelope(task),
      body: grantBody(task, 'key-a', 'lead-grant'),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    expect(reply?.metadata.task).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_LEAD_DELEGATION_UNAVAILABLE',
    });
    expect(reply?.body).toContain('T15508');
    expect(calls).toHaveLength(0);
  });

  it('refuses to mint authority from the intent envelope', async () => {
    const { adapter, calls } = adapterFor(success);
    const stored = envelope(intent());
    Object.assign(stored.meta, {
      mutation_grant: {
        grant_id: 'owner-grant-key-a-1',
        signature: 'owner-grant',
        expires_at: '2099-01-01T01:00:00.000Z',
      },
    });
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

  it('allocates inline refusals from distinct authority sequences', async () => {
    const { adapter } = adapterFor(success);
    const task = intent({ op: 'decompose', children: 1 });
    const first = await adapter.handle({
      envelope: envelope(task, 'key-a', 'worker@host-a'),
      body: grantBody(task, 'key-a'),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    const second = await adapter.handle({
      envelope: envelope(task, 'key-b', 'worker@host-b'),
      body: grantBody(task, 'key-b'),
      auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-b' },
    });
    expect(first?.metadata.task).toMatchObject({ code: 'E_TASK_EPOCH_REQUIRED', seq: 1 });
    expect(second?.metadata.task).toMatchObject({ code: 'E_TASK_EPOCH_REQUIRED', seq: 2 });
    expect(first?.idempotencyKey).not.toBe(second?.idempotencyKey);
  });

  it('refuses project mismatch and over-horizon intents without dispatch', async () => {
    const { adapter, calls } = adapterFor(success);
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ project: 'proj-b' })),
          body: grantBody(intent()),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_PROJECT_MISMATCH' });
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ expires_at: '2099-01-02T01:00:00.000Z' })),
          body: grantBody(intent()),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_INTENT_INVALID' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    {
      name: 'release',
      task: intent({ op: 'release', epoch: 1 }),
      body: '',
      data: { released: true },
      operation: 'unclaim',
      params: { taskId: 'T100', expectedEpoch: 1 },
    },
    {
      name: 'progress',
      task: intent({ op: 'progress', epoch: 1, state: 'testing', pct: 50 }),
      body: '50% tested',
      data: {
        claim: {
          epoch: 1,
          leaseExpiresAt: '2099-01-01T01:00:00.000Z',
        },
      },
      operation: 'claim',
      params: { taskId: 'T100', renew: true, expectedEpoch: 1, note: '50% tested' },
    },
    {
      name: 'block',
      task: intent({ op: 'block', epoch: 1, blocked_by: ['T200'], needs: 'agent' }),
      body: 'blocked by T200',
      data: { task: { status: 'blocked' } },
      operation: 'update',
      params: {
        taskId: 'T100',
        status: 'blocked',
        addDepends: ['T200'],
        blockedBy: 'blocked by T200',
        expectedEpoch: 1,
      },
    },
    {
      name: 'unblock',
      task: intent({ op: 'unblock', epoch: 1 }),
      body: '',
      data: { task: { status: 'pending' } },
      operation: 'update',
      params: {
        taskId: 'T100',
        status: 'pending',
        depends: [],
        clearBlockedBy: true,
        expectedEpoch: 1,
      },
    },
    {
      name: 'decompose',
      task: intent({ op: 'decompose', epoch: 1, children: 2 }),
      body: `Split the work\n~~~task-body/v1\n${JSON.stringify({
        children: [
          { title: 'First child', acceptance: ['First is done'] },
          { title: 'Second child', acceptance: ['Second is done'] },
        ],
      })}\n~~~`,
      data: { tasks: [{ task: { id: 'T101' } }, { task: { id: 'T102' } }] },
      operation: 'add-batch',
      params: {
        defaultParent: 'T100',
        tasks: [
          { title: 'First child', acceptance: ['First is done'] },
          { title: 'Second child', acceptance: ['Second is done'] },
        ],
        expectedEpoch: 1,
      },
    },
    {
      name: 'handoff',
      task: intent({ op: 'handoff', epoch: 1, to: 'worker@host-b' }),
      body: 'Please continue this task.',
      data: { released: true },
      operation: 'unclaim',
      params: {
        taskId: 'T100',
        expectedEpoch: 1,
        reserveFor: 'worker@host-b',
        reserveUntil: expect.any(String),
        note: 'Please continue this task.',
      },
    },
    {
      name: 'review_request',
      task: intent({
        op: 'review_request',
        pr: 7,
        head: 'a'.repeat(40),
        acs: ['AC2'],
        reviewer: 'reviewer@host-b',
      }),
      body: '',
      data: { headSha: 'a'.repeat(40), packetSha256: 'a'.repeat(64) },
      operation: 'review.packet',
      params: { prNumber: 7, taskId: 'T100' },
    },
    {
      name: 'verdict',
      task: intent({
        op: 'verdict',
        epoch: 1,
        pr: 7,
        head: 'a'.repeat(40),
        ac: 'AC2',
        verdict: 'unmet',
        packet_sha256: 'a'.repeat(64),
      }),
      body: 'The negative-limit check is missing.',
      data: { id: 'verdict-1' },
      operation: 'review.verdict',
      params: {
        prNumber: 7,
        taskId: 'T100',
        ac: 'AC2',
        verdict: 'unmet',
        reason: 'The negative-limit check is missing.',
        packetSha256: 'a'.repeat(64),
        expectedEpoch: 1,
      },
    },
    {
      name: 'done',
      task: intent({ op: 'done', epoch: 1, pr: 7, commit: 'a'.repeat(40) }),
      body: 'Completed with the evidence path.',
      data: { task: { status: 'done' } },
      operation: 'complete',
      params: {
        taskId: 'T100',
        expectedEpoch: 1,
        prNumber: 7,
        notes: 'Completed with the evidence path.',
      },
    },
  ])('maps $name to its canonical CLEO operation', async ({
    task,
    body,
    data,
    operation,
    params,
  }) => {
    const { adapter, calls } = adapterFor(withData(data));
    const reply = await adapter.handle({
      envelope: envelope(task),
      body: grantBody(task, 'key-a', 'owner-grant', body),
      auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
    });
    expect(reply?.metadata.task).toMatchObject({ stage: 'applied' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ operation, params, sessionId: 'ses_remote' });
  });

  it('drops a forged sender and refuses expired or unsupported intents without dispatch', async () => {
    const { adapter, calls } = adapterFor(success);
    expect(
      await adapter.handle({
        envelope: envelope(intent()),
        body: grantBody(intent()),
        auth: { senderKeyId: 'key-b', senderAddress: 'worker@host-a' },
      }),
    ).toBeNull();
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ expires_at: '2000-01-01T00:00:00.000Z' })),
          body: grantBody(intent()),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_INTENT_EXPIRED' });
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ op: 'handoff', epoch: 1, to: 'role:reviewer' })),
          body: grantBody(intent()),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_OP_UNSUPPORTED' });
    expect(
      (
        await adapter.handle({
          envelope: envelope(intent({ op: 'handoff', epoch: 1, to: 'worker@host-a' })),
          body: grantBody(intent()),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_OP_UNSUPPORTED' });
    const malformed = intent({
      op: 'handoff',
      epoch: 1,
      to: 'worker@host-b',
    });
    const stored = envelope(malformed);
    stored.ts = 'not-a-timestamp';
    expect(
      (
        await adapter.handle({
          envelope: stored,
          body: grantBody(malformed),
          auth: { senderKeyId: 'key-a', senderAddress: 'worker@host-a' },
        })
      )?.metadata.task,
    ).toMatchObject({ stage: 'refused', code: 'E_TASK_INTENT_INVALID' });
    expect(calls).toHaveLength(0);
  });

  it('uses the local signed node for task metadata replies', async () => {
    const drafts: Record<string, unknown>[] = [];
    const mbx: AgentMbxRpcCoreMailbox = {
      selection: { as: 'cleo-rpc' },
      node: {
        send: (draft) => {
          drafts.push(draft);
          return { envelope: { id: 'reply-1' } };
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
    const replied = await box.reply({
      to: 'worker@host-a',
      inReplyTo: 'm1',
      subject: agentmbx.taskSubject(task),
      body: 'CLEO claim applied',
      idempotencyKey: agentmbx.taskIdempotencyKey(task),
      metadata: { task },
      kind: 'status',
    });
    expect(replied).toEqual({ id: 'reply-1' });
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
        body: grantBody(intent()),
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
      idempotencyKey: agentmbx.taskIdempotencyKey({
        ...task,
        stage: 'applied',
        project: 'proj-a',
      }),
    });
    expect(acked).toEqual(['m1']);
  });

  it('acknowledges a redelivered reply whose idempotency key was already sent', async () => {
    const task = intent();
    const stored = envelope(task);
    const outbox = memoryOutbox();
    const { store } = memoryReplayStore();
    const first = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
    const sentMarks: string[] = [];
    const markSent = outbox.markSent;
    outbox.markSent = async (requestId, messageId) => {
      sentMarks.push(messageId);
      return markSent(requestId, messageId);
    };
    let replyAttempts = 0;
    let ackAttempts = 0;
    let acknowledged = false;
    const mailbox: CleoRpcListenerMailbox = {
      list: async () =>
        acknowledged
          ? []
          : [
              {
                id: 'm1',
                from: 'worker@host-a',
                subject: agentmbx.taskSubject(task),
                kind: 'request',
              },
            ],
      open: async () => ({
        body: grantBody(task),
        envelope: stored,
        senderKeyId: 'key-a',
        senderAddress: 'worker@host-a',
      }),
      reply: async () => {
        replyAttempts += 1;
        if (replyAttempts > 1) {
          throw Object.assign(new Error('already sent as reply-1 (same idempotency key)'), {
            code: 'IDEMPOTENT_DUPLICATE',
            id: 'reply-1',
          });
        }
        return { id: 'reply-1' };
      },
      ack: async () => {
        ackAttempts += 1;
        if (ackAttempts === 1) throw new Error('simulated lost acknowledgement');
        acknowledged = true;
      },
    };
    const handler = {
      handle: async () => {
        throw new Error('ordinary RPC path should not run');
      },
    };
    expect(
      (
        await startCleoRpcHostListener({
          mailbox,
          handler,
          taskHandler: first.adapter,
          maxPolls: 1,
        }).done
      ).ackFailures,
    ).toBe(1);
    const restarted = adapterFor(success, store, undefined, 'proj-a', undefined, outbox);
    expect(
      (
        await startCleoRpcHostListener({
          mailbox,
          handler,
          taskHandler: restarted.adapter,
          maxPolls: 1,
        }).done
      ).replied,
    ).toBe(1);
    expect(first.calls).toHaveLength(1);
    expect(restarted.calls).toHaveLength(0);
    expect(sentMarks).toEqual(['reply-1', 'reply-1']);
    expect(acknowledged).toBe(true);
  });

  it('leaves an unresolved crash pending without a final reply or acknowledgement', async () => {
    const task = intent();
    const replies: CleoRpcReplyInput[] = [];
    const acked: string[] = [];
    const mailbox: CleoRpcListenerMailbox = {
      list: async () => [
        { id: 'm1', from: 'worker@host-a', subject: agentmbx.taskSubject(task), kind: 'request' },
      ],
      open: async () => ({
        body: grantBody(intent()),
        envelope: envelope(task),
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
    const listener = startCleoRpcHostListener({
      mailbox,
      handler: {
        handle: async () => {
          throw new Error('ordinary RPC path should not run');
        },
      },
      taskHandler: {
        handle: async () => {
          throw new TaskV1PendingError();
        },
      },
      maxPolls: 1,
    });
    expect((await listener.done).deferred).toBe(1);
    expect(replies).toHaveLength(0);
    expect(acked).toHaveLength(0);
  });

  it('continues draining later mail after one task operation is deferred', async () => {
    const firstTask = intent();
    const secondTask = intent({ seq: 2 });
    const firstEnvelope = envelope(firstTask);
    const secondEnvelope = envelope(secondTask);
    const acked: string[] = [];
    const mailbox: CleoRpcListenerMailbox = {
      list: async () => [
        {
          id: 'm1',
          from: 'worker@host-a',
          subject: agentmbx.taskSubject(firstTask),
          kind: 'request',
        },
        {
          id: 'm2',
          from: 'worker@host-a',
          subject: agentmbx.taskSubject(secondTask),
          kind: 'request',
        },
      ],
      open: async (id) => ({
        body: id === 'm1' ? grantBody(firstTask) : grantBody(secondTask),
        envelope: id === 'm1' ? firstEnvelope : secondEnvelope,
        senderKeyId: 'key-a',
        senderAddress: 'worker@host-a',
      }),
      reply: async () => ({ id: 'reply-1' }),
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
      taskHandler: {
        handle: async (input) => {
          if (input.envelope === firstEnvelope) throw new TaskV1PendingError();
          return adapter.handle(input);
        },
      },
      concurrency: 1,
      maxPolls: 1,
    });
    expect(await listener.done).toMatchObject({ replied: 1, deferred: 1 });
    expect(acked).toEqual(['m2']);
  });
});

describe('local CLEO to task/v1 reverse projection (T14981 AC1)', () => {
  function request(
    domain: 'tasks' | 'check',
    operation: string,
    params: Record<string, unknown>,
  ): DispatchRequest {
    return {
      gateway: operation === 'review.packet' ? 'query' : 'mutate',
      domain,
      operation,
      params,
      source: 'cli',
      requestId: 'req-local-1',
    };
  }

  function response(req: DispatchRequest, data: unknown, ok = true): DispatchResponse {
    return {
      meta: {
        gateway: req.gateway,
        domain: req.domain,
        operation: req.operation,
        timestamp: '2026-12-22T00:00:00.000Z',
        duration_ms: 1,
        source: req.source,
        requestId: req.requestId,
      },
      success: ok,
      ...(ok ? { data } : { error: { code: 'E_TASK_CLAIMED', message: 'refused' } }),
    };
  }

  const claim = {
    taskId: 'T100',
    agentId: 'worker@host-a',
    claim: {
      agentId: 'worker@host-a',
      sessionId: 'ses-worker',
      leaseExpiresAt: '2099-01-01T01:00:00.000Z',
      epoch: 2,
    },
  };
  const cases: Array<{
    expected: Partial<TaskV1Meta>;
    req: DispatchRequest;
    data: unknown;
  }> = [
    {
      expected: { op: 'claim', epoch: 2, mode: 'acquire', holder: { agent: 'worker@host-a' } },
      req: request('tasks', 'claim', { taskId: 'T100' }),
      data: claim,
    },
    {
      expected: { op: 'progress', epoch: 2 },
      req: request('tasks', 'claim', {
        taskId: 'T100',
        renew: true,
        note: 'working',
        expectedEpoch: 2,
      }),
      data: claim,
    },
    {
      expected: { op: 'release', epoch: 2 },
      req: request('tasks', 'unclaim', { taskId: 'T100', expectedEpoch: 2 }),
      data: { taskId: 'T100', released: true },
    },
    {
      expected: { op: 'block', epoch: 2, blocked_by: ['T99'] },
      req: request('tasks', 'update', {
        taskId: 'T100',
        status: 'blocked',
        addDepends: ['T99'],
        expectedEpoch: 2,
      }),
      data: { task: { id: 'T100', status: 'blocked' } },
    },
    {
      expected: { op: 'unblock', epoch: 2 },
      req: request('tasks', 'update', {
        taskId: 'T100',
        status: 'pending',
        removeDepends: ['T99'],
        clearBlockedBy: true,
        expectedEpoch: 2,
      }),
      data: { task: { id: 'T100', status: 'pending' } },
    },
    {
      expected: { op: 'decompose', epoch: 2, children: 1, child_ids: ['T101'] },
      req: request('tasks', 'add-batch', {
        defaultParent: 'T100',
        tasks: [{ title: 'child', acceptance: [] }],
        expectedEpoch: 2,
      }),
      data: { tasks: [{ task: { id: 'T101' } }] },
    },
    {
      expected: { op: 'handoff', epoch: 2, to: 'reviewer@host-b' },
      req: request('tasks', 'unclaim', {
        taskId: 'T100',
        reserveFor: 'reviewer@host-b',
        expectedEpoch: 2,
      }),
      data: { taskId: 'T100', released: true },
    },
    {
      expected: { op: 'review_request', pr: 42, head: 'a'.repeat(40), acs: ['AC1'] },
      req: request('check', 'review.packet', { taskId: 'T100', prNumber: 42 }),
      data: { headSha: 'a'.repeat(40), packetSha256: 'b'.repeat(64), acs: [{ alias: 'AC1' }] },
    },
    {
      expected: {
        op: 'verdict',
        pr: 42,
        ac: 'AC1',
        verdict: 'met',
        epoch: 2,
        head: 'a'.repeat(40),
      },
      req: request('check', 'review.verdict', {
        taskId: 'T100',
        prNumber: 42,
        ac: 'AC1',
        verdict: 'met',
        packetSha256: 'b'.repeat(64),
        expectedEpoch: 2,
      }),
      data: { id: 'v1', headSha: 'a'.repeat(40) },
    },
    {
      expected: { op: 'done', pr: 42, epoch: 2 },
      req: request('tasks', 'complete', { taskId: 'T100', prNumber: 42, expectedEpoch: 2 }),
      data: { task: { id: 'T100', status: 'done' } },
    },
  ];

  it('maps and validates every task/v1 operation from a canonical local result', () => {
    expect(cases.map((entry) => entry.expected.op).sort()).toEqual(
      [
        'claim',
        'release',
        'progress',
        'block',
        'unblock',
        'decompose',
        'handoff',
        'review_request',
        'verdict',
        'done',
      ].sort(),
    );
    for (const [index, entry] of cases.entries()) {
      const projected = projectTaskV1Result(entry.req, response(entry.req, entry.data), index + 1);
      expect(projected).toMatchObject({ ...entry.expected, task: 'T100', stage: 'applied' });
      expect(agentmbx.buildTaskMetadata(projected as Omit<TaskV1Meta, 'v'>).task).toMatchObject(
        entry.expected,
      );
    }
  });

  it('preserves holder progress, block and review when a later decompose keeps the epoch', () => {
    const claimRequest = request('tasks', 'claim', { taskId: 'T100' });
    const claimFact = projectTaskV1Result(
      claimRequest,
      response(claimRequest, {
        claim: {
          agentId: 'worker@host-a',
          sessionId: 'ses-worker',
          leaseExpiresAt: '2099-01-01T01:00:00.000Z',
          epoch: 1,
        },
      }),
      1,
    );
    const batchRequest = request('tasks', 'add-batch', {
      defaultParent: 'T100',
      tasks: [{ title: 'child', acceptance: [] }],
      expectedEpoch: 1,
    });
    const decomposeFact = projectTaskV1Result(
      batchRequest,
      response(batchRequest, { tasks: [{ task: { id: 'T101' } }] }),
      2,
    );
    if (!claimFact || !decomposeFact) throw new Error('task facts did not project');
    const authority = agentmbx.taskActor(
      {
        from: 'cleo-rpc@macbook',
        sig: { host: 'macbook', key: 'authority-key', value: 'signed' },
        meta: { sender_verification: 'leased' },
      },
      { senderVerified: true },
    );
    const worker = agentmbx.taskActor(
      {
        from: 'worker@host-a',
        sig: { host: 'host-a', key: 'worker-key', value: 'signed' },
        meta: { sender_verification: 'leased' },
      },
      { senderVerified: true },
    );
    const facts = [
      { id: 'claim', actor: authority, task: agentmbx.buildTaskMetadata(claimFact).task },
      {
        id: 'progress',
        actor: worker,
        task: agentmbx.buildTaskMetadata({
          op: 'progress',
          stage: 'applied',
          task: 'T100',
          seq: 1,
          epoch: 1,
          state: 'testing',
          pct: 40,
        }).task,
      },
      {
        id: 'block',
        actor: worker,
        task: agentmbx.buildTaskMetadata({
          op: 'block',
          stage: 'applied',
          task: 'T100',
          seq: 2,
          epoch: 1,
          blocked_by: ['T99'],
          needs: 'agent',
        }).task,
      },
      {
        id: 'review',
        actor: worker,
        task: agentmbx.buildTaskMetadata({
          op: 'review_request',
          stage: 'applied',
          task: 'T100',
          seq: 3,
          epoch: 1,
          pr: 7,
          head: 'a'.repeat(40),
          acs: ['AC1'],
        }).task,
      },
      { id: 'decompose', actor: authority, task: agentmbx.buildTaskMetadata(decomposeFact).task },
      {
        id: 'holder-after-decompose',
        actor: worker,
        task: agentmbx.buildTaskMetadata({
          op: 'progress',
          stage: 'applied',
          task: 'T100',
          seq: 4,
          epoch: 1,
          state: 'testing',
          pct: 90,
        }).task,
      },
    ].map((fact, index) => ({
      ...fact,
      ts: new Date(Date.UTC(2026, 11, 22, 0, index)).toISOString(),
    }));
    for (const order of [facts, [...facts].reverse()]) {
      const view = agentmbx.reduceTaskEvents('T100', order, {
        isAuthority: (actor) => actor.host_key === 'authority-key',
      });
      expect(view).toMatchObject({
        epoch: 1,
        holder: { agent: 'worker@host-a', epoch: 1 },
        state: 'testing',
        pct: 90,
        blocked: { by: ['T99'], needs: 'agent' },
        child_ids: ['T101'],
        conflicts: [],
        ignored: [],
      });
      expect(view.reviews).toMatchObject([{ pr: 7, acs: ['AC1'], by: 'worker@host-a' }]);
    }
  });

  it('does not project dry-run mutations as applied task facts', () => {
    const update = request('tasks', 'update', { taskId: 'T100', status: 'blocked', dryRun: true });
    expect(
      projectTaskV1Result(update, response(update, { dryRun: true, task: { id: 'T100' } }), 1),
    ).toBeNull();
    const batch = request('tasks', 'add-batch', {
      defaultParent: 'T100',
      tasks: [{ title: 'Preview child', acceptance: [] }],
      dryRun: true,
    });
    expect(
      projectTaskV1Result(
        batch,
        response(batch, {
          created: 0,
          dryRun: true,
          tasks: [{ task: { id: 'T???', status: 'pending' } }],
        }),
        1,
      ),
    ).toBeNull();
    const complete = request('tasks', 'complete', { taskId: 'T100', dryRun: true });
    expect(
      projectTaskV1Result(
        complete,
        response(complete, { dryRun: true, task: { id: 'T100', status: 'done' } }),
        1,
      ),
    ).toBeNull();
  });

  it('projects forced claims as force with the executed epoch', () => {
    const forced = request('tasks', 'claim', { taskId: 'T100', forceClaim: true });
    const applied = projectTaskV1Result(forced, response(forced, claim), 1);
    expect(applied).toMatchObject({ op: 'claim', stage: 'applied', mode: 'force', epoch: 2 });
    expect(agentmbx.buildTaskMetadata(applied as Omit<TaskV1Meta, 'v'>).task).toMatchObject({
      mode: 'force',
      epoch: 2,
    });
    expect(projectTaskV1Result(forced, response(forced, null, false), 1)).toMatchObject({
      stage: 'refused',
      mode: 'force',
    });
  });

  it('projects start/stop, refuses failed operations, and rejects malformed successes', () => {
    const started = request('tasks', 'start', { taskId: 'T100' });
    expect(projectTaskV1Result(started, response(started, claim), 1)).toMatchObject({
      op: 'claim',
      stage: 'applied',
    });
    const stopped = request('tasks', 'stop', { taskId: 'T100' });
    expect(projectTaskV1Result(stopped, response(stopped, { released: true }), 1)).toMatchObject({
      op: 'release',
      stage: 'applied',
    });
    const failed = request('tasks', 'claim', { taskId: 'T100' });
    expect(projectTaskV1Result(failed, response(failed, null, false), 1)).toMatchObject({
      op: 'claim',
      stage: 'refused',
      code: 'E_TASK_CLAIMED',
    });
    expect(projectTaskV1Result(failed, response(failed, { taskId: 'T100' }), 1)).toBeNull();
    const unrelated = request('tasks', 'update', { taskId: 'T100', title: 'renamed' });
    expect(projectTaskV1Result(unrelated, response(unrelated, { task: {} }), 1)).toBeNull();
    expect(projectTaskV1Result(failed, response(failed, claim), 0)).toBeNull();
  });
});
