import type { TaskV1Actor, TaskV1BodyContent, TaskV1Meta } from '@cleocode/contracts/task-v1.js';
import type {
  CleoRpcAuth,
  CleoRpcHandler,
  CleoRpcMutationGrant,
  CleoRpcRequest,
  CleoRpcResponse,
} from './cleo-rpc.js';

/** AgentMBX task/v1 functions supplied by the dynamically loaded host package. */
export interface TaskV1Codec {
  /** Return the envelope id, or null when absent. */
  envelopeId(envelope: unknown): string | null;
  /** Validate and read signed task metadata. */
  readMeta(source: unknown): { ok: true; task: TaskV1Meta } | { ok: false; reason: string } | null;
  /** Attribute the sender from the verified envelope only. */
  actor(envelope: unknown, senderVerified: boolean): TaskV1Actor;
  /** Parse sealed task prose. */
  parseBody(
    body: string,
  ):
    | { ok: true; content: TaskV1BodyContent; summary: string }
    | { ok: false; reason: string }
    | null;
  /** Build the subject for a task result. */
  subject(task: Pick<TaskV1Meta, 'task' | 'op' | 'stage'>): string;
  /** Build the AgentMBX idempotency key for a task result. */
  idempotencyKey(task: Pick<TaskV1Meta, 'task' | 'op' | 'stage' | 'seq' | 'project'>): string;
  /** Build the envelope kind for a task result. */
  envelopeKind(task: Pick<TaskV1Meta, 'op' | 'stage' | 'verdict' | 'needs'>): {
    kind: string;
    needs_reply: boolean;
  };
  /** Build validated signed task metadata. */
  buildMetadata(input: Omit<TaskV1Meta, 'v'>): { task: TaskV1Meta };
}

/** The task/v1 exports present on both agentmbx/core and agentmbx/relay. */
export interface AgentMbxTaskModule {
  /** Validate and read signed task metadata. */
  readTaskMeta(
    source: unknown,
  ): { ok: true; task: TaskV1Meta } | { ok: false; reason: string } | null;
  /** Attribute an envelope using the receiver's verification result. */
  taskActor(envelope: unknown, options: { senderVerified: boolean }): TaskV1Actor;
  /** Parse sealed task prose. */
  parseTaskBody(
    body: string,
  ):
    | { ok: true; content: TaskV1BodyContent; summary: string }
    | { ok: false; reason: string }
    | null;
  /** Build a task result subject. */
  taskSubject(task: Pick<TaskV1Meta, 'task' | 'op' | 'stage'>): string;
  /** Build a task result idempotency key. */
  taskIdempotencyKey(task: Pick<TaskV1Meta, 'task' | 'op' | 'stage' | 'seq' | 'project'>): string;
  /** Select the task result envelope kind. */
  taskEnvelopeKind(task: Pick<TaskV1Meta, 'op' | 'stage' | 'verdict' | 'needs'>): {
    kind: string;
    needs_reply: boolean;
  };
  /** Build validated task metadata. */
  buildTaskMetadata(input: Omit<TaskV1Meta, 'v'>): { task: TaskV1Meta };
}

/** Adapt the host's dynamically loaded AgentMBX task/v1 exports. */
export function taskV1CodecFrom(module: AgentMbxTaskModule): TaskV1Codec {
  return {
    envelopeId: (envelope) =>
      isRecord(envelope) && typeof envelope.id === 'string' ? envelope.id : null,
    readMeta: (envelope) => module.readTaskMeta(envelope),
    actor: (envelope, senderVerified) => module.taskActor(envelope, { senderVerified }),
    parseBody: (body) => module.parseTaskBody(body),
    subject: (task) => module.taskSubject(task),
    idempotencyKey: (task) => module.taskIdempotencyKey(task),
    envelopeKind: (task) => module.taskEnvelopeKind(task),
    buildMetadata: (input) => module.buildTaskMetadata(input),
  };
}

/** One authenticated task/v1 message delivered by a mailbox adapter. */
export interface TaskV1RpcInput {
  /** The stored signed envelope. */
  envelope: unknown;
  /** The sealed task body. */
  body: string;
  /** The transport-authenticated sender. */
  auth: CleoRpcAuth;
}

/** A task/v1 result ready to seal and send by the mailbox adapter. */
export interface TaskV1RpcReply {
  /** Sealed response body. */
  body: string;
  /** Signed task metadata. */
  metadata: { task: TaskV1Meta };
  /** task/v1 result subject. */
  subject: string;
  /** AgentMBX envelope kind. */
  kind: string;
  /** Whether the response needs a reply. */
  needsReply: boolean;
  /** Stable response idempotency key. */
  idempotencyKey: string;
}

/** A task/v1 message handler backed by CLEO's canonical RPC handler. */
export interface TaskV1RpcAdapter {
  /** Map one intent to CLEO and return its result; null means do not answer forged input. */
  handle(input: TaskV1RpcInput): Promise<TaskV1RpcReply | null>;
}

/** Construction for {@link createTaskV1RpcAdapter}. */
export interface TaskV1RpcAdapterOptions {
  /** Validators from the host's installed AgentMBX version. */
  codec: TaskV1Codec;
  /** The canonical CLEO RPC handler. */
  handler: CleoRpcHandler;
  /** Nexus organization pinned for this host. */
  expectedOrgId: string;
  /** CLEO project pinned for this host. */
  expectedProjectId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function commonResult(task: TaskV1Meta, stage: 'applied' | 'refused', code?: string) {
  const { expires_at: _expiry, ...rest } = task;
  return { ...rest, stage, ...(code === undefined ? {} : { code }) } as const;
}

function refusedResult(task: TaskV1Meta, code: string) {
  return {
    v: 'task/v1' as const,
    op: task.op,
    stage: 'refused' as const,
    task: task.task,
    seq: task.seq,
    ...(task.project === undefined ? {} : { project: task.project }),
    code,
  };
}

function resultCode(response: CleoRpcResponse, expectedEpoch: number | undefined): string {
  if (response.status === 'refused') {
    return `E_${response.reason.replaceAll('-', '_').toUpperCase()}`;
  }
  if (response.status === 'ask') return 'E_TASK_AUTHORIZATION_REQUIRED';
  if (response.status === 'error') return 'E_TASK_DISPATCH_FAILED';
  if (response.response.success) return 'E_TASK_RESULT_INVALID';
  if (expectedEpoch !== undefined && response.response.error?.code === 'E_TASK_CLAIMED') {
    return 'task.claim.stale-epoch';
  }
  return response.response.error?.code ?? 'E_TASK_DISPATCH_FAILED';
}

function resultMessage(response: CleoRpcResponse): string {
  if (response.status === 'ok') {
    return response.response.success
      ? 'CLEO claim applied'
      : (response.response.error?.message ?? 'CLEO claim failed');
  }
  if (response.status === 'ask') return 'CLEO requires a delegated mutation grant';
  return response.message;
}

function claimResult(response: CleoRpcResponse): { epoch: number; leaseExpiresAt: string } | null {
  if (response.status !== 'ok' || !response.response.success) return null;
  const data = response.response.data;
  if (!isRecord(data) || !isRecord(data.claim)) return null;
  const epoch = data.claim.epoch;
  const leaseExpiresAt = data.claim.leaseExpiresAt;
  if (
    (typeof epoch !== 'number' && epoch !== undefined) ||
    (typeof epoch === 'number' && (!Number.isSafeInteger(epoch) || epoch < 0)) ||
    typeof leaseExpiresAt !== 'string'
  ) {
    return null;
  }
  return { epoch: epoch ?? 0, leaseExpiresAt };
}

/** Map AgentMBX task/v1 intents through CLEO's existing authorization and ledger dispatch. */
export function createTaskV1RpcAdapter(options: TaskV1RpcAdapterOptions): TaskV1RpcAdapter {
  const { codec, handler, expectedOrgId, expectedProjectId } = options;
  return {
    async handle(input): Promise<TaskV1RpcReply | null> {
      const id = codec.envelopeId(input.envelope);
      const read = codec.readMeta(input.envelope);
      if (id === null || read === null || !read.ok) return null;
      const task = read.task;
      const actor = codec.actor(input.envelope, true);
      if (
        !actor.verified ||
        actor.host_key !== input.auth.senderKeyId ||
        actor.address !== input.auth.senderAddress
      ) {
        return null;
      }
      const respond = (stage: 'applied' | 'refused', code?: string): TaskV1RpcReply => {
        const result = { ...commonResult(task, stage, code) };
        const metadata = codec.buildMetadata(result);
        return {
          body: code === undefined ? 'CLEO claim applied' : code,
          metadata,
          subject: codec.subject(result),
          kind: codec.envelopeKind(result).kind,
          needsReply: codec.envelopeKind(result).needs_reply,
          idempotencyKey: codec.idempotencyKey(result),
        };
      };
      if (task.stage !== 'intent') return null;
      if (task.op !== 'claim') {
        const result = refusedResult(task, 'E_TASK_OP_UNSUPPORTED');
        const metadata = codec.buildMetadata(result);
        return {
          body: result.code,
          metadata,
          subject: codec.subject(result),
          kind: codec.envelopeKind(result).kind,
          needsReply: codec.envelopeKind(result).needs_reply,
          idempotencyKey: codec.idempotencyKey(result),
        };
      }
      if (Date.parse(task.expires_at ?? '') <= Date.now())
        return respond('refused', 'E_TASK_INTENT_EXPIRED');

      const grant: CleoRpcMutationGrant = {
        grant_id: id,
        signature: JSON.stringify(input.envelope),
        expires_at: task.expires_at ?? '',
      };
      const request: CleoRpcRequest = {
        rpc_id: id,
        idempotency_key: codec.idempotencyKey(task),
        gateway: 'mutate',
        domain: 'tasks',
        operation: 'claim',
        params: {
          taskId: task.task,
          ...(task.mode === 'renew' ? { renew: true } : {}),
          ...(task.mode === 'take-over' ? { takeOver: true } : {}),
          ...(task.epoch === undefined ? {} : { expectedEpoch: task.epoch }),
        },
        caller: {
          org_id: expectedOrgId,
          project_id: expectedProjectId,
          agent_label: actor.on_behalf_of ?? actor.agent,
          scopes: ['cleo:read', 'cleo:write'],
          owner_certified: false,
          mutation_grant: grant,
        },
      };
      const response = await handler.handle(request, input.auth, {
        verifyMutationGrant: async (candidate, req) => {
          if (
            candidate.grant_id !== grant.grant_id ||
            candidate.signature !== grant.signature ||
            candidate.expires_at !== grant.expires_at ||
            req.params.taskId !== task.task
          ) {
            return null;
          }
          return {
            exp: Math.floor(Date.parse(grant.expires_at) / 1000),
            org_id: expectedOrgId,
            project_id: expectedProjectId,
            agent_label: actor.on_behalf_of ?? actor.agent,
            op: 'tasks.claim',
            jti: `task/v1:${actor.host_key}:${task.task}:${task.seq}`,
            single_use: true,
          };
        },
      });
      if (response.status === 'ok' && response.response.success) {
        const claim = claimResult(response);
        if (claim) {
          const result = {
            ...commonResult(task, 'applied'),
            epoch: claim.epoch,
            lease_expires_at: claim.leaseExpiresAt,
            holder: { agent: actor.address },
          };
          const metadata = codec.buildMetadata(result);
          return {
            body: 'CLEO claim applied',
            metadata,
            subject: codec.subject(result),
            kind: codec.envelopeKind(result).kind,
            needsReply: codec.envelopeKind(result).needs_reply,
            idempotencyKey: codec.idempotencyKey(result),
          };
        }
      }
      const code = resultCode(response, task.epoch);
      const result = { ...commonResult(task, 'refused', code) };
      const metadata = codec.buildMetadata(result);
      return {
        body: resultMessage(response),
        metadata,
        subject: codec.subject(result),
        kind: codec.envelopeKind(result).kind,
        needsReply: codec.envelopeKind(result).needs_reply,
        idempotencyKey: codec.idempotencyKey(result),
      };
    },
  };
}
