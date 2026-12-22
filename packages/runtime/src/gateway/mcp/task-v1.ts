import { createHash } from 'node:crypto';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  TaskV1Actor,
  TaskV1BodyContent,
  TaskV1Meta,
  TaskV1ResultMessage,
  TaskV1StoredResult,
} from '@cleocode/contracts/task-v1.js';
import {
  type CleoRpcAuth,
  type CleoRpcGrantClaims,
  type CleoRpcHandler,
  type CleoRpcMutationGrant,
  type CleoRpcRequest,
  type CleoRpcResponse,
  cleoRpcArgsSha256,
  type MutationGrantVerifier,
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
  /** Enforce the 24-hour intent horizon against the signed envelope timestamp. */
  checkIntentHorizon(
    task: Pick<TaskV1Meta, 'stage' | 'expires_at'>,
    envelopeTs: string,
  ): string | null;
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
  /** Enforce the 24-hour intent horizon against the signed envelope timestamp. */
  checkIntentHorizon(
    task: Pick<TaskV1Meta, 'stage' | 'expires_at'>,
    envelopeTs: string,
  ): string | null;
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
    checkIntentHorizon: (task, envelopeTs) => module.checkIntentHorizon(task, envelopeTs),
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
export type TaskV1RpcReply = TaskV1ResultMessage;

/** A task/v1 message handler backed by CLEO's canonical RPC handler. */
export interface TaskV1RpcAdapter {
  /** Map one intent to CLEO and return its result; null means do not answer forged input. */
  handle(input: TaskV1RpcInput): Promise<TaskV1RpcReply | null>;
}

/** Durable task/v1 result replay, scoped to one project store. */
export interface TaskV1ReplayStore {
  /** Read one unexpired result, or null when absent or expired. */
  get(key: string): Promise<{ fingerprint: string; result: TaskV1RpcReply } | null>;
  /** Return whether a single-use grant has already been consumed. */
  getByGrantJti(jti: string): Promise<{ key: string; fingerprint: string } | null>;
  /** Persist one result, refusing to overwrite a different operation with the same key. */
  put(result: TaskV1StoredResult): Promise<void>;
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
  /** AgentMBX relay project slug accepted for this host. */
  expectedTaskProject: string;
  /** Existing authority verifier; required before a durable replay is returned. */
  verifyMutationGrant?: MutationGrantVerifier;
  /** Durable result store; without it only the handler's process-local replay applies. */
  replayStore?: TaskV1ReplayStore;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function authorityGrant(envelope: unknown): CleoRpcMutationGrant | null {
  if (!isRecord(envelope) || !isRecord(envelope.meta)) return null;
  const grant = envelope.meta.mutation_grant;
  if (!isRecord(grant)) return null;
  if (
    typeof grant.grant_id !== 'string' ||
    typeof grant.signature !== 'string' ||
    typeof grant.expires_at !== 'string'
  ) {
    return null;
  }
  return {
    grant_id: grant.grant_id,
    signature: grant.signature,
    expires_at: grant.expires_at,
  };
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

function resultCode(response: CleoRpcResponse): string {
  if (response.status === 'refused') {
    return `E_${response.reason.replaceAll('-', '_').toUpperCase()}`;
  }
  if (response.status === 'ask') return 'E_TASK_AUTHORIZATION_REQUIRED';
  if (response.status === 'error') return 'E_TASK_DISPATCH_FAILED';
  if (response.response.success) return 'E_TASK_RESULT_INVALID';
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

function operationKey(
  task: TaskV1Meta,
  actor: TaskV1Actor,
  senderKeyId: string,
  expectedTaskProject: string,
): string {
  return [
    'task/v1',
    senderKeyId,
    actor.address,
    task.project ?? expectedTaskProject,
    task.task,
    String(task.seq),
  ].join('\0');
}

function operationFingerprint(task: TaskV1Meta, actor: TaskV1Actor, senderKeyId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([task, senderKeyId, actor.address]))
    .digest('hex');
}

type TaskV1GrantClaims = CleoRpcGrantClaims & {
  single_use: true;
  jti: string;
  args_sha256: string;
  op: string;
};

function taskGrantValid(
  claims: CleoRpcGrantClaims | null,
  grant: CleoRpcMutationGrant,
  request: CleoRpcRequest,
  envelopeTs: string,
): claims is TaskV1GrantClaims {
  const statedExpiry = Date.parse(grant.expires_at);
  const horizon = Date.parse(envelopeTs) + 24 * 60 * 60 * 1000;
  if (
    !claims ||
    !Number.isFinite(statedExpiry) ||
    statedExpiry <= Date.now() ||
    !Number.isFinite(claims.exp) ||
    claims.exp * 1000 <= Date.now()
  ) {
    return false;
  }
  return (
    statedExpiry <= horizon &&
    claims.exp * 1000 <= horizon &&
    claims.single_use === true &&
    typeof claims.jti === 'string' &&
    claims.jti.length > 0 &&
    claims.org_id === request.caller.org_id &&
    claims.project_id === request.caller.project_id &&
    claims.agent_label === request.caller.agent_label &&
    claims.op === `${request.domain}.${request.operation}` &&
    claims.args_sha256 === cleoRpcArgsSha256(request.params)
  );
}

/** Map AgentMBX task/v1 intents through CLEO's existing authorization and ledger dispatch. */
export function createTaskV1RpcAdapter(options: TaskV1RpcAdapterOptions): TaskV1RpcAdapter {
  const { codec, handler, expectedOrgId, expectedProjectId, expectedTaskProject } = options;
  return {
    async handle(input): Promise<TaskV1RpcReply | null> {
      const id = codec.envelopeId(input.envelope);
      const read = codec.readMeta(input.envelope);
      if (id === null || read === null || !read.ok) return null;
      const task = read.task;
      const actor = codec.actor(
        input.envelope,
        Boolean(input.auth.senderKeyId && input.auth.senderAddress),
      );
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
      if (task.project !== undefined && task.project !== expectedTaskProject) {
        return respond('refused', 'E_PROJECT_MISMATCH');
      }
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
      const expiresAt = task.expires_at ?? '';
      const expiryMs = Date.parse(expiresAt);
      if (!Number.isFinite(expiryMs)) return respond('refused', 'E_TASK_INTENT_INVALID');
      if (expiryMs <= Date.now()) return respond('refused', 'E_TASK_INTENT_EXPIRED');
      const envelopeTs =
        isRecord(input.envelope) && typeof input.envelope.ts === 'string'
          ? input.envelope.ts
          : null;
      if (envelopeTs === null || codec.checkIntentHorizon(task, envelopeTs) !== null) {
        return respond('refused', 'E_TASK_INTENT_INVALID');
      }
      const grant = authorityGrant(input.envelope);
      if (grant === null) return respond('refused', 'E_TASK_AUTHORIZATION_REQUIRED');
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
          agent_label: actor.address,
          scopes: ['cleo:read', 'cleo:write'],
          owner_certified: false,
          mutation_grant: grant,
        },
      };
      const verify = options.verifyMutationGrant;
      if (!verify) return respond('refused', 'E_TASK_AUTHORIZATION_REQUIRED');
      const claims = await verify(grant, request);
      if (!taskGrantValid(claims, grant, request, envelopeTs)) {
        return respond('refused', 'E_TASK_AUTHORIZATION_REQUIRED');
      }
      const replayStore = options.replayStore;
      const key = operationKey(task, actor, input.auth.senderKeyId, expectedTaskProject);
      const fingerprint = operationFingerprint(task, actor, input.auth.senderKeyId);
      if (replayStore) {
        const cached = await replayStore.get(key);
        if (cached) {
          if (cached.fingerprint !== fingerprint) {
            return respond('refused', 'E_TASK_IDEMPOTENCY_CONFLICT');
          }
          return cached.result;
        }
        if (await replayStore.getByGrantJti(claims.jti)) {
          return respond('refused', 'E_TASK_AUTHORIZATION_REQUIRED');
        }
      }
      const response = await handler.handle(request, input.auth);
      let reply: TaskV1RpcReply | null = null;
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
          reply = {
            body: 'CLEO claim applied',
            metadata,
            subject: codec.subject(result),
            kind: codec.envelopeKind(result).kind,
            needsReply: codec.envelopeKind(result).needs_reply,
            idempotencyKey: codec.idempotencyKey(result),
          };
        }
      }
      if (reply === null) {
        const code = resultCode(response);
        const result = { ...commonResult(task, 'refused', code) };
        const metadata = codec.buildMetadata(result);
        reply = {
          body: resultMessage(response),
          metadata,
          subject: codec.subject(result),
          kind: codec.envelopeKind(result).kind,
          needsReply: codec.envelopeKind(result).needs_reply,
          idempotencyKey: codec.idempotencyKey(result),
        };
      }
      if (replayStore) {
        const now = new Date().toISOString();
        const stored: TaskV1StoredResult = {
          key,
          fingerprint,
          grantJti: claims.jti,
          result: reply,
          expiresAt,
          createdAt: now,
          updatedAt: now,
        };
        try {
          await replayStore.put(stored);
        } catch (error) {
          if (isRecord(error) && error.code === ExitCode.VERSION_CONFLICT) {
            return respond(
              'refused',
              error.codeName === 'E_TASK_AUTHORIZATION_REQUIRED'
                ? 'E_TASK_AUTHORIZATION_REQUIRED'
                : 'E_TASK_IDEMPOTENCY_CONFLICT',
            );
          }
          throw error;
        }
      }
      return reply;
    },
  };
}
