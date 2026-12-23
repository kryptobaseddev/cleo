import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import type {
  TaskV1Actor,
  TaskV1BodyContent,
  TaskV1Meta,
  TaskV1ResultMessage,
  TaskV1StoredResult,
} from '@cleocode/contracts/task-v1.js';
import { resolveClaimMode } from '@cleocode/core/store/task-claim.js';
import type {
  TaskV1LedgerEffect,
  TaskV1LedgerResult,
} from '@cleocode/core/store/task-operation-results.js';
import type { TaskV1Outbox } from '@cleocode/core/store/task-v1-outbox.js';
import {
  CLEO_RPC_VERSION,
  type CleoRpcAuth,
  type CleoRpcGrantClaims,
  type CleoRpcHandler,
  type CleoRpcMutationGrant,
  type CleoRpcRequest,
  type CleoRpcResponse,
  type CleoRpcSenderKeyIdsSource,
  cleoRpcArgsSha256,
  cleoRpcDelegationFailure,
  type MutationGrantVerifier,
} from './cleo-rpc.js';

const projectionSuppression = new AsyncLocalStorage<boolean>();
const TASK_ADDRESS_RE = /^[a-z0-9][a-z0-9-]{1,39}@[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

async function withLedgerEffect(
  key: string,
  work: () => Promise<CleoRpcResponse>,
): Promise<CleoRpcResponse> {
  const { withTaskV1LedgerEffect } = await import('@cleocode/core/store/task-operation-results.js');
  return withTaskV1LedgerEffect(key, work);
}

/** Run one inbound task/v1 dispatch without emitting a duplicate reverse projection. */
export function withoutTaskV1Projection<T>(work: () => T): T {
  return projectionSuppression.run(true, work);
}

/** Whether the current canonical dispatch originated as an inbound task/v1 intent. */
export function isTaskV1ProjectionSuppressed(): boolean {
  return projectionSuppression.getStore() === true;
}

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

/** Non-final outcome: the ledger has no recoverable result yet, so redelivery must retry later. */
export class TaskV1PendingError extends Error {
  constructor() {
    super('task/v1 operation result is still pending');
    this.name = 'TaskV1PendingError';
  }
}

/** A task/v1 message handler backed by CLEO's canonical RPC handler. */
export interface TaskV1RpcAdapter {
  /** Map one intent to CLEO and return its result; null means do not answer forged input. */
  handle(input: TaskV1RpcInput): Promise<TaskV1RpcReply | null>;
  /** Record transport acceptance for one allocated authority reply. */
  markSent?(reply: TaskV1RpcReply, messageId: string): Promise<void>;
}

/** Durable task/v1 result replay, scoped to one project store. */
export interface TaskV1ReplayStore {
  /** Read one result and its pending ownership; ledger-applied outcomes survive expiry. */
  get(key: string): Promise<{
    fingerprint: string;
    result: TaskV1RpcReply;
    ownerId: string | null;
    ownerHeartbeatAt: string | null;
    ledgerApplied: boolean;
    createdAt: string;
  } | null>;
  /** Return whether a single-use grant has already been consumed. */
  getByGrantJti(jti: string): Promise<{ key: string; fingerprint: string } | null>;
  /** Read the epoch persisted with an applied operation result. */
  getTaskEpoch?(key: string): Promise<number | null>;
  /** Refresh one live listener's pending heartbeat. */
  heartbeat(key: string, ownerId: string, heartbeatAt: string): Promise<void>;
  /** Finalize a stale unapplied operation only if its owner and marker are unchanged. */
  refuseStale(
    result: TaskV1StoredResult,
    ownerId: string | null,
    ownerHeartbeatAt: string | null,
  ): Promise<boolean>;
  /** Recover the canonical dispatch result for an envelope id, if its audit receipt exists. */
  getLedgerResult(
    requestId: string,
    effect?: TaskV1LedgerEffect,
  ): Promise<TaskV1LedgerResult | null>;
  /** Atomically reserve a single-use grant before dispatch. */
  begin(result: TaskV1StoredResult): Promise<'started' | 'exists'>;
  /** Persist one result, refusing to overwrite a different operation with the same key. */
  put(result: TaskV1StoredResult): Promise<void>;
  /** Persist a result inside the outbox's SQLite transaction. */
  putAtomic(native: DatabaseSync | null, result: TaskV1StoredResult): void;
  /** Finalize a stale result inside the outbox's SQLite transaction. */
  refuseStaleAtomic(
    native: DatabaseSync | null,
    result: TaskV1StoredResult,
    ownerId: string | null,
    ownerHeartbeatAt: string | null,
  ): boolean;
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
  /** Registered owner allowed to delegate claim overrides; absence refuses every owner override. */
  expectedOwnerId?: string;
  /** Nexus host keys allowed to deliver task intents; an unavailable key source aborts delivery. */
  allowedSenderKeyIds: readonly string[] | CleoRpcSenderKeyIdsSource;
  /** Existing authority verifier; required before a durable replay is returned. */
  verifyMutationGrant?: MutationGrantVerifier;
  /** Durable result store; without it only the handler's process-local replay applies. */
  replayStore?: TaskV1ReplayStore;
  /** Sender-local sequence and receipt store shared with local reverse projection. */
  outbox: TaskV1Outbox;
  /** Bare authority mailbox; defaults to cleo-rpc. */
  as?: string;
  /** Relay project slug for cross-host facts; omit it for local-only delivery. */
  taskProject?: string;
  /** Stable listener instance id for this adapter; generated by default. */
  ownerId?: string;
  /** Pending heartbeat age after which an unapplied operation may be finalized as not applied. */
  ownerStaleAfterMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function authorityGrant(
  content: TaskV1BodyContent | null | undefined,
): CleoRpcMutationGrant | null {
  const token = content?.mutation_grant;
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8')) as unknown;
    if (
      !isRecord(claims) ||
      typeof claims.grant_id !== 'string' ||
      typeof claims.exp !== 'number'
    ) {
      return null;
    }
    return {
      grant_id: claims.grant_id,
      signature: token,
      expires_at: new Date(claims.exp * 1000).toISOString(),
    };
  } catch {
    return null;
  }
}

function commonResult(task: TaskV1Meta, stage: 'applied' | 'refused', code?: string) {
  const { expires_at: _expiry, ...rest } = task;
  return { ...rest, stage, ...(code === undefined ? {} : { code }) } as const;
}

function refusedResult(task: TaskV1Meta, code: string): Omit<TaskV1Meta, 'v'> & { code: string } {
  return { ...commonResult(task, 'refused', code), code };
}

function resultCode(response: CleoRpcResponse): string {
  if (response.status === 'refused') {
    return `E_${response.reason.replaceAll('-', '_').toUpperCase()}`;
  }
  if (response.status === 'ask') return 'E_TASK_AUTHORIZATION_REQUIRED';
  if (response.status === 'error') return 'E_TASK_DISPATCH_FAILED';
  if (response.response.success) {
    return isRecord(response.response.data) && response.response.data.released === false
      ? 'E_TASK_CLAIMED'
      : 'E_TASK_RESULT_UNRECOVERABLE';
  }
  return response.response.error?.code ?? 'E_TASK_DISPATCH_FAILED';
}

function resultMessage(response: CleoRpcResponse, taskId: string): string {
  if (response.status === 'ok') {
    return response.response.success
      ? `CLEO applied the operation, but its result is unrecoverable; inspect with cleo show ${taskId} --full before retrying`
      : (response.response.error?.message ?? 'CLEO operation failed');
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

interface TaskV1Operation {
  domain: 'tasks' | 'check';
  operation: string;
  gateway: 'query' | 'mutate';
  params: Record<string, unknown>;
}

function operationFor(
  codec: TaskV1Codec,
  task: TaskV1Meta,
  body: string,
  actorAddress: string,
  envelopeTs: string,
): TaskV1Operation | { code: string } {
  const epoch = task.epoch;
  if (
    task.op !== 'claim' &&
    task.op !== 'verdict' &&
    task.op !== 'review_request' &&
    epoch === undefined
  ) {
    return { code: 'E_TASK_EPOCH_REQUIRED' };
  }
  const parsed = codec.parseBody(body);
  if (parsed && !parsed.ok) return { code: 'E_TASK_BODY_INVALID' };
  const text = parsed?.ok ? parsed.summary : body;
  switch (task.op) {
    case 'claim':
      return {
        domain: 'tasks',
        operation: 'claim',
        gateway: 'mutate',
        params: {
          taskId: task.task,
          ...(task.mode === 'renew' ? { renew: true } : {}),
          ...(task.mode === 'take-over' ? { takeOver: true } : {}),
          ...(task.mode === 'force' ? { forceClaim: true } : {}),
          ...(epoch === undefined ? {} : { expectedEpoch: epoch }),
        },
      };
    case 'release':
      return {
        domain: 'tasks',
        operation: 'unclaim',
        gateway: 'mutate',
        params: { taskId: task.task, expectedEpoch: epoch },
      };
    case 'progress':
      return {
        domain: 'tasks',
        operation: 'claim',
        gateway: 'mutate',
        params: {
          taskId: task.task,
          renew: true,
          expectedEpoch: epoch,
          ...(text.trim() ? { note: text } : {}),
        },
      };
    case 'block':
      return {
        domain: 'tasks',
        operation: 'update',
        gateway: 'mutate',
        params: {
          taskId: task.task,
          status: 'blocked',
          ...(task.blocked_by ? { addDepends: task.blocked_by } : {}),
          ...(text.trim() ? { blockedBy: text } : {}),
          expectedEpoch: epoch,
        },
      };
    case 'unblock':
      return {
        domain: 'tasks',
        operation: 'update',
        gateway: 'mutate',
        params: {
          taskId: task.task,
          status: 'pending',
          ...(task.blocked_by ? { removeDepends: task.blocked_by } : { depends: [] }),
          clearBlockedBy: true,
          expectedEpoch: epoch,
        },
      };
    case 'decompose': {
      const children = parsed?.ok ? parsed.content.children : undefined;
      if (!children || children.length === 0 || task.children !== children.length) {
        return { code: 'E_TASK_BODY_INVALID' };
      }
      return {
        domain: 'tasks',
        operation: 'add-batch',
        gateway: 'mutate',
        params: {
          defaultParent: task.task,
          tasks: children.map((child) => ({ title: child.title, acceptance: child.acceptance })),
          expectedEpoch: epoch,
        },
      };
    }
    case 'review_request':
      return {
        domain: 'check',
        operation: 'review.packet',
        gateway: 'query',
        params: { prNumber: task.pr, taskId: task.task },
      };
    case 'verdict':
      return {
        domain: 'check',
        operation: 'review.verdict',
        gateway: 'mutate',
        params: {
          prNumber: task.pr,
          taskId: task.task,
          ac: task.ac,
          verdict: task.verdict,
          reason: text,
          packetSha256: task.packet_sha256,
          ...(epoch === undefined ? {} : { expectedEpoch: epoch }),
        },
      };
    case 'done':
      return {
        domain: 'tasks',
        operation: 'complete',
        gateway: 'mutate',
        params: {
          taskId: task.task,
          expectedEpoch: epoch,
          ...(task.pr === undefined ? {} : { prNumber: task.pr }),
          ...(text.trim() ? { notes: text } : {}),
        },
      };
    case 'handoff': {
      if (task.to === actorAddress || !TASK_ADDRESS_RE.test(task.to ?? '')) {
        return { code: 'E_TASK_OP_UNSUPPORTED' };
      }
      const envelopeMs = Date.parse(envelopeTs);
      const expiresMs = Date.parse(task.expires_at ?? '');
      if (!Number.isFinite(envelopeMs) || !Number.isFinite(expiresMs)) {
        return { code: 'E_TASK_INTENT_INVALID' };
      }
      const reservationMs = Math.min(envelopeMs + 15 * 60 * 1000, expiresMs);
      if (reservationMs <= envelopeMs) return { code: 'E_TASK_INTENT_INVALID' };
      const reservationUntil = new Date(reservationMs).toISOString();
      return {
        domain: 'tasks',
        operation: 'unclaim',
        gateway: 'mutate',
        params: {
          taskId: task.task,
          expectedEpoch: epoch,
          reserveFor: task.to,
          reserveUntil: reservationUntil,
          ...(text.trim() ? { note: text } : {}),
        },
      };
    }
  }
}

function appliedResult(
  task: TaskV1Meta,
  response: CleoRpcResponse,
  actor: TaskV1Actor,
): Omit<TaskV1Meta, 'v'> | null {
  if (response.status !== 'ok' || !response.response.success) return null;
  const data = response.response.data;
  if (!isRecord(data)) return null;
  if (task.op === 'claim' || task.op === 'progress') {
    const claim = claimResult(response);
    if (!claim) return null;
    if (task.op === 'progress') return { ...commonResult(task, 'applied'), epoch: claim.epoch };
    return {
      ...commonResult(task, 'applied'),
      epoch: claim.epoch,
      lease_expires_at: claim.leaseExpiresAt,
      holder: { agent: actor.address },
    };
  }
  if (task.op === 'release' || task.op === 'handoff') {
    return data.released === true ? commonResult(task, 'applied') : null;
  }
  if (task.op === 'block' || task.op === 'unblock') return commonResult(task, 'applied');
  if (task.op === 'decompose') {
    if (!Array.isArray(data.tasks)) return null;
    const ids = data.tasks.map((entry) =>
      isRecord(entry) && isRecord(entry.task) && typeof entry.task.id === 'string'
        ? entry.task.id
        : null,
    );
    if (ids.some((id) => id === null)) return null;
    return {
      ...commonResult(task, 'applied'),
      epoch: (task.epoch ?? 0) + 1,
      child_ids: ids as string[],
    };
  }
  if (task.op === 'review_request') {
    if (typeof data.headSha !== 'string' || typeof data.packetSha256 !== 'string') return null;
    return {
      ...commonResult(task, 'applied'),
      head: data.headSha,
    };
  }
  if (task.op === 'done' && (!isRecord(data.task) || data.task.status !== 'done')) return null;
  return commonResult(task, 'applied');
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? value
    : undefined;
}

/**
 * Project one canonical CLEO dispatch result back to its signed task/v1 fact.
 *
 * This is the reverse of {@link operationFor}: local `tasks.claim` / `start`,
 * `tasks.unclaim` / `stop`, blocking updates, batch decomposition, review
 * packets and verdicts, and completion produce their corresponding operation.
 * A failed result is a refusal; a successful result with an invalid payload is
 * not projected. Other task updates have no task/v1 representation and return
 * null. The caller supplies the sender-local monotonically increasing sequence.
 *
 * @param request - Canonical operation and its parameters.
 * @param response - Canonical dispatch result.
 * @param seq - Sender-local sequence for this task.
 * @returns Valid task/v1 metadata input, or null when no fact may be emitted.
 */
export function projectTaskV1Result(
  request: Pick<DispatchRequest, 'domain' | 'operation' | 'params'>,
  response: DispatchResponse,
  seq: number,
): Omit<TaskV1Meta, 'v'> | null {
  const params = request.params ?? {};
  const taskId =
    typeof params.taskId === 'string'
      ? params.taskId
      : typeof params.defaultParent === 'string'
        ? params.defaultParent
        : null;
  if (taskId === null || !Number.isSafeInteger(seq) || seq < 1) return null;
  const data = isRecord(response.data) ? response.data : null;
  if (data?.dryRun === true) return null;
  const stage: 'applied' | 'refused' = response.success ? 'applied' : 'refused';
  const base = {
    task: taskId,
    seq,
    stage,
    ...(response.success || typeof response.error?.code !== 'string'
      ? {}
      : { code: response.error.code }),
  } as const;
  const epoch = typeof params.expectedEpoch === 'number' ? params.expectedEpoch : undefined;
  const withEpoch = <T extends Omit<TaskV1Meta, 'v'>>(value: T): T & { epoch?: number } =>
    epoch === undefined ? value : { ...value, epoch };

  if (request.domain === 'tasks' && ['claim', 'start'].includes(request.operation)) {
    const progress = request.operation === 'claim' && typeof params.note === 'string';
    const op = progress ? ('progress' as const) : ('claim' as const);
    const mode: NonNullable<TaskV1Meta['mode']> = resolveClaimMode(params);
    if (!response.success) {
      return progress ? withEpoch({ ...base, op }) : withEpoch({ ...base, op, mode });
    }
    const claim = data && isRecord(data.claim) ? data.claim : null;
    if (
      !claim ||
      typeof claim.leaseExpiresAt !== 'string' ||
      (claim.epoch !== undefined &&
        (typeof claim.epoch !== 'number' || !Number.isSafeInteger(claim.epoch) || claim.epoch < 0))
    ) {
      return null;
    }
    const actualEpoch = typeof claim.epoch === 'number' ? claim.epoch : 0;
    if (progress) return { ...base, op, epoch: actualEpoch };
    const agent =
      (typeof claim.agentId === 'string' ? claim.agentId : null) ??
      (typeof data?.agentId === 'string' ? data.agentId : null);
    if (agent === null || !TASK_ADDRESS_RE.test(agent)) {
      throw new Error('task/v1 claim holder has no verified name@host AgentMBX address');
    }
    return {
      ...base,
      op,
      epoch: actualEpoch,
      mode,
      lease_expires_at: claim.leaseExpiresAt,
      holder: {
        agent,
        ...(typeof claim.sessionId === 'string' ? { session: claim.sessionId } : {}),
      },
    };
  }

  if (request.domain === 'tasks' && ['unclaim', 'stop'].includes(request.operation)) {
    const handoff = typeof params.reserveFor === 'string';
    const op = handoff ? ('handoff' as const) : ('release' as const);
    if (response.success && data?.released === false) {
      return withEpoch({ ...base, op, stage: 'refused', code: 'E_TASK_CLAIMED' });
    }
    if (!response.success) return withEpoch({ ...base, op });
    if (data?.released !== true) return null;
    return withEpoch({
      ...base,
      op,
      ...(handoff ? { to: params.reserveFor as string } : {}),
    });
  }

  if (request.domain === 'tasks' && request.operation === 'update') {
    const op =
      params.status === 'blocked' ? 'block' : params.status === 'pending' ? 'unblock' : null;
    if (
      op === null ||
      (op === 'unblock' &&
        params.clearBlockedBy !== true &&
        params.removeDepends === undefined &&
        params.depends === undefined)
    ) {
      return null;
    }
    const blockedBy = op === 'block' ? stringList(params.addDepends) : undefined;
    return withEpoch({ ...base, op, ...(blockedBy ? { blocked_by: blockedBy } : {}) });
  }

  if (request.domain === 'tasks' && request.operation === 'add-batch') {
    if (!response.success) {
      const count = Array.isArray(params.tasks) ? params.tasks.length : undefined;
      return withEpoch({ ...base, op: 'decompose', ...(count ? { children: count } : {}) });
    }
    if (!Array.isArray(data?.tasks)) return null;
    const childIds = data.tasks.map((entry) =>
      isRecord(entry) && isRecord(entry.task) && typeof entry.task.id === 'string'
        ? entry.task.id
        : null,
    );
    if (childIds.some((id) => id === null)) return null;
    return {
      ...withEpoch({
        ...base,
        op: 'decompose',
        children: childIds.length,
        child_ids: childIds as string[],
      }),
      ...(epoch === undefined ? {} : { epoch: epoch + 1 }),
    };
  }

  if (request.domain === 'check' && request.operation === 'review.packet') {
    const pr = typeof params.prNumber === 'number' ? params.prNumber : undefined;
    if (!response.success) return { ...base, op: 'review_request', ...(pr ? { pr } : {}) };
    if (
      typeof data?.headSha !== 'string' ||
      typeof data.packetSha256 !== 'string' ||
      pr === undefined
    ) {
      return null;
    }
    return {
      ...base,
      op: 'review_request',
      pr,
      head: data.headSha,
      ...(Array.isArray(data.acs)
        ? {
            acs: data.acs
              .map((ac) => (isRecord(ac) && typeof ac.alias === 'string' ? ac.alias : null))
              .filter((alias): alias is string => alias !== null),
          }
        : {}),
    };
  }

  if (request.domain === 'check' && request.operation === 'review.verdict') {
    if (
      typeof params.ac !== 'string' ||
      (params.verdict !== 'met' && params.verdict !== 'unmet') ||
      typeof params.packetSha256 !== 'string' ||
      typeof data?.headSha !== 'string'
    ) {
      return null;
    }
    return withEpoch({
      ...base,
      op: 'verdict',
      ac: params.ac,
      verdict: params.verdict === 'met' ? 'met' : 'unmet',
      head: data.headSha,
      packet_sha256: params.packetSha256,
      ...(typeof params.prNumber === 'number' ? { pr: params.prNumber } : {}),
    });
  }

  if (request.domain === 'tasks' && request.operation === 'complete') {
    if (!response.success) {
      return withEpoch({
        ...base,
        op: 'done',
        ...(typeof params.prNumber === 'number' ? { pr: params.prNumber } : {}),
      });
    }
    const task = data && isRecord(data.task) ? data.task : null;
    if (task?.status !== 'done') return null;
    return withEpoch({
      ...base,
      op: 'done',
      ...(typeof params.prNumber === 'number' ? { pr: params.prNumber } : {}),
      ...(typeof data?.commit === 'string' ? { commit: data.commit } : {}),
    });
  }
  return null;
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

function taskV1DelegationRequest(
  claims: CleoRpcGrantClaims | null,
  request: CleoRpcRequest,
): CleoRpcRequest {
  const forceUpdate =
    request.domain === 'tasks' &&
    request.operation === 'update' &&
    (request.params.status === 'blocked' || request.params.status === 'pending') &&
    claims?.rule_operations?.includes('tasks.update:force') === true;
  return forceUpdate ? { ...request, params: { ...request.params, forceClaim: true } } : request;
}

function taskGrantValid(
  claims: CleoRpcGrantClaims | null,
  grant: CleoRpcMutationGrant,
  request: CleoRpcRequest,
  envelopeTs: string,
  expiryMs: number,
  expectedOwnerId?: string,
): claims is TaskV1GrantClaims {
  const statedExpiry = Date.parse(grant.expires_at);
  const nowMs = Date.now();
  const envelopeMs = Date.parse(envelopeTs);
  const horizon = nowMs + 24 * 60 * 60 * 1000;
  const grantExpiryFloor = expiryMs <= nowMs ? envelopeMs : nowMs;
  if (
    !claims ||
    !Number.isFinite(envelopeMs) ||
    envelopeMs > nowMs + 60_000 ||
    !Number.isFinite(statedExpiry) ||
    statedExpiry <= grantExpiryFloor ||
    !Number.isFinite(claims.exp) ||
    claims.exp * 1000 <= grantExpiryFloor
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
    claims.args_sha256 === cleoRpcArgsSha256(request.params) &&
    cleoRpcDelegationFailure(claims, taskV1DelegationRequest(claims, request), expectedOwnerId) ===
      null
  );
}

/** Map AgentMBX task/v1 intents through CLEO's existing authorization and ledger dispatch. */
export function createTaskV1RpcAdapter(options: TaskV1RpcAdapterOptions): TaskV1RpcAdapter {
  const { codec, handler, expectedOrgId, expectedProjectId, expectedTaskProject } = options;
  const ownerId = options.ownerId ?? randomUUID();
  const ownerStaleAfterMs = Math.max(1_000, options.ownerStaleAfterMs ?? 30_000);
  const outboxRequests = new WeakMap<TaskV1RpcReply, string>();
  return {
    async handle(input): Promise<TaskV1RpcReply | null> {
      const allowed =
        typeof options.allowedSenderKeyIds === 'function'
          ? await options.allowedSenderKeyIds()
          : options.allowedSenderKeyIds;
      if (!input.auth.senderKeyId || !allowed.includes(input.auth.senderKeyId)) return null;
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
      const key = operationKey(task, actor, input.auth.senderKeyId, expectedTaskProject);
      const fingerprint = operationFingerprint(task, actor, input.auth.senderKeyId);
      const replayStore = options.replayStore;
      let pending: TaskV1StoredResult | undefined;
      const replyFor = (result: Omit<TaskV1Meta, 'v'>, message?: string): TaskV1RpcReply => ({
        body: message ?? (result.code === undefined ? 'CLEO claim applied' : result.code),
        metadata: codec.buildMetadata(result),
        subject: codec.subject(result),
        kind: codec.envelopeKind(result).kind,
        needsReply: codec.envelopeKind(result).needs_reply,
        idempotencyKey: codec.idempotencyKey(result),
      });
      const deliver = async (
        result: Omit<TaskV1Meta, 'v'>,
        message?: string,
        staleOwner?: { ownerId: string | null; ownerHeartbeatAt: string | null },
        persistReplay = true,
      ): Promise<TaskV1RpcReply> => {
        const { project: _project, ...withoutProject } = result;
        try {
          const entry = await options.outbox.enqueue({
            requestId: `${id}\0${fingerprint}${result.code === 'E_TASK_AUTHORIZATION_REQUIRED' ? '\0authorization' : ''}`,
            sender: options.as ?? 'cleo-rpc',
            taskId: task.task,
            resultForSeq: (seq) =>
              replyFor(
                {
                  ...withoutProject,
                  seq,
                  ...(options.taskProject === undefined ? {} : { project: options.taskProject }),
                },
                message,
              ),
            commit: (native, stored) => {
              const code = stored.metadata.task.code;
              if (
                !persistReplay ||
                !replayStore ||
                !pending ||
                pending.grantJti.length === 0 ||
                code === 'E_TASK_AUTHORIZATION_REQUIRED'
              )
                return;
              const next = { ...pending, result: stored, updatedAt: new Date().toISOString() };
              if (staleOwner) {
                const finalized = replayStore.refuseStaleAtomic(
                  native,
                  next,
                  staleOwner.ownerId,
                  staleOwner.ownerHeartbeatAt,
                );
                if (!finalized) throw new TaskV1PendingError();
                return;
              }
              replayStore.putAtomic(native, next);
            },
          });
          outboxRequests.set(entry.result, entry.requestId);
          return entry.result;
        } catch (error) {
          const code = replayRefusalCode(error);
          if (code) {
            return deliver(commonResult(task, 'refused', code), undefined, undefined, false);
          }
          throw error;
        }
      };
      const respond = (
        stage: 'applied' | 'refused',
        code?: string,
        message?: string,
        staleOwner?: { ownerId: string | null; ownerHeartbeatAt: string | null },
        epoch?: number,
      ) =>
        deliver(
          { ...commonResult(task, stage, code), ...(epoch === undefined ? {} : { epoch }) },
          message,
          staleOwner,
        );
      const appliedEpoch = async (): Promise<number | undefined> =>
        replayStore?.getTaskEpoch
          ? ((await replayStore.getTaskEpoch(key)) ?? task.epoch)
          : task.epoch;
      if (task.stage !== 'intent') return null;
      if (task.project !== undefined && task.project !== expectedTaskProject) {
        return respond('refused', 'E_PROJECT_MISMATCH');
      }
      const envelopeTs =
        isRecord(input.envelope) && typeof input.envelope.ts === 'string'
          ? input.envelope.ts
          : null;
      const mapped = operationFor(codec, task, input.body, actor.address, envelopeTs ?? '');
      if ('code' in mapped) {
        const result = refusedResult(task, mapped.code);
        const metadata = codec.buildMetadata(result);
        return {
          body: result.code,
          metadata,
          subject: codec.subject(result),
          kind: codec.envelopeKind(result).kind,
          needsReply: codec.envelopeKind(result).needs_reply,
          idempotencyKey: `${input.auth.senderKeyId}:${createHash('sha256')
            .update(codec.idempotencyKey(result))
            .digest('hex')}`,
        };
      }
      const expiresAt = task.expires_at ?? '';
      const expiryMs = Date.parse(expiresAt);
      if (!Number.isFinite(expiryMs)) return respond('refused', 'E_TASK_INTENT_INVALID');
      if (envelopeTs === null || codec.checkIntentHorizon(task, envelopeTs) !== null) {
        return respond('refused', 'E_TASK_INTENT_INVALID');
      }
      const parsedBody = codec.parseBody(input.body);
      const grant = authorityGrant(parsedBody?.ok ? parsedBody.content : null);
      if (grant === null) return respond('refused', 'E_TASK_AUTHORIZATION_REQUIRED');
      const request: CleoRpcRequest = {
        rpc_id: id,
        idempotency_key: codec.idempotencyKey(task),
        gateway: mapped.gateway,
        domain: mapped.domain,
        operation: mapped.operation,
        params: mapped.params,
        caller: {
          org_id: expectedOrgId,
          project_id: expectedProjectId,
          agent_label: actor.address,
          scopes: ['cleo:read', 'cleo:write'],
          owner_certified: false,
          mutation_grant: grant,
        },
      };
      const now = new Date().toISOString();
      pending = {
        key,
        fingerprint,
        grantJti: '',
        result: replyFor(commonResult(task, 'refused', 'E_TASK_IN_PROGRESS')),
        expiresAt,
        createdAt: now,
        updatedAt: now,
        ownerId,
        ownerHeartbeatAt: now,
      };
      const replayRefusalCode = (
        error: unknown,
      ): 'E_TASK_AUTHORIZATION_REQUIRED' | 'E_TASK_IDEMPOTENCY_CONFLICT' | null => {
        if (!isRecord(error) || error.code !== ExitCode.VERSION_CONFLICT) return null;
        return error.codeName === 'E_TASK_AUTHORIZATION_REQUIRED'
          ? 'E_TASK_AUTHORIZATION_REQUIRED'
          : 'E_TASK_IDEMPOTENCY_CONFLICT';
      };
      const finalize = async (response: CleoRpcResponse): Promise<TaskV1RpcReply> => {
        const applied = appliedResult(task, response, actor);
        if (applied) {
          return deliver(
            applied,
            task.op === 'handoff' && typeof mapped.params.reserveUntil === 'string'
              ? `CLEO handoff applied: released; reserved for ${task.to} until ${mapped.params.reserveUntil}`
              : `CLEO ${task.op} applied`,
          );
        }
        const code = resultCode(response);
        return deliver(
          {
            ...commonResult(task, 'refused', code),
            ...(code === 'E_TASK_RESULT_UNRECOVERABLE' ? { epoch: await appliedEpoch() } : {}),
          },
          resultMessage(response, task.task),
        );
      };
      const reconcile = async (cached: {
        fingerprint: string;
        result: TaskV1RpcReply;
        ownerId: string | null;
        ownerHeartbeatAt: string | null;
        ledgerApplied: boolean;
        createdAt: string;
      }): Promise<TaskV1RpcReply> => {
        if (cached.fingerprint !== fingerprint) {
          return respond('refused', 'E_TASK_IDEMPOTENCY_CONFLICT');
        }
        if (
          cached.result.metadata.task.stage !== 'refused' ||
          cached.result.metadata.task.code !== 'E_TASK_IN_PROGRESS'
        ) {
          outboxRequests.set(cached.result, `${id}\0${fingerprint}`);
          return cached.result;
        }
        if (!replayStore) throw new TaskV1PendingError();
        const recovered = await replayStore.getLedgerResult(id, {
          key,
          task,
          actorAddress: actor.address,
          createdAt: cached.createdAt,
          params: mapped.params,
        });
        if (!recovered && task.op === 'review_request') {
          const response = await withLedgerEffect(key, () =>
            withoutTaskV1Projection(() => handler.handle(request, input.auth)),
          );
          return finalize(response);
        }
        if (!recovered) {
          const heartbeatAt = cached.ownerHeartbeatAt ?? cached.createdAt;
          const heartbeatMs = Date.parse(heartbeatAt);
          const stale =
            !Number.isFinite(heartbeatMs) || Date.now() - heartbeatMs >= ownerStaleAfterMs;
          if (!cached.ledgerApplied && stale) {
            return respond('refused', 'E_TASK_NOT_APPLIED', undefined, {
              ownerId: cached.ownerId,
              ownerHeartbeatAt: cached.ownerHeartbeatAt,
            });
          }
          if (cached.ledgerApplied) {
            return respond(
              'refused',
              'E_TASK_RESULT_UNRECOVERABLE',
              `CLEO applied the operation, but its result is unrecoverable; inspect with cleo show ${task.task} --full before retrying`,
              undefined,
              await appliedEpoch(),
            );
          }
          throw new TaskV1PendingError();
        }
        const response: CleoRpcResponse = {
          version: CLEO_RPC_VERSION,
          status: 'ok',
          rpc_id: id,
          tool: `cleo_${mapped.domain}_${mapped.operation.replaceAll('.', '_')}`,
          replayed: true,
          response: {
            meta: {
              gateway: mapped.gateway,
              domain: mapped.domain,
              operation: mapped.operation,
              timestamp: new Date().toISOString(),
              duration_ms: 0,
              source: 'mcp',
              requestId: id,
            },
            success: recovered.success,
            ...(recovered.data !== undefined ? { data: recovered.data } : {}),
            ...(recovered.error ? { error: recovered.error } : {}),
          },
        };
        return finalize(response);
      };
      if (replayStore) {
        const cached = await replayStore.get(key);
        if (cached?.ledgerApplied) return reconcile(cached);
      }
      const verify = options.verifyMutationGrant;
      if (!verify) return respond('refused', 'E_TASK_AUTHORIZATION_REQUIRED');
      const claims = await verify(grant, request);
      if (
        claims &&
        cleoRpcDelegationFailure(claims, taskV1DelegationRequest(claims, request)) ===
          'lead-unavailable'
      ) {
        return respond(
          'refused',
          'E_TASK_LEAD_DELEGATION_UNAVAILABLE',
          'Lead-delegated claim overrides are unavailable until Nexus lead registration lands in T15508',
        );
      }
      if (!taskGrantValid(claims, grant, request, envelopeTs, expiryMs, options.expectedOwnerId)) {
        return respond('refused', 'E_TASK_AUTHORIZATION_REQUIRED');
      }
      if (expiryMs <= Date.now()) {
        const cached = replayStore ? await replayStore.get(key) : null;
        if (cached?.ledgerApplied) return reconcile(cached);
        return respond('refused', 'E_TASK_INTENT_EXPIRED');
      }
      pending.grantJti = claims.jti;
      if (replayStore) {
        const cached = await replayStore.get(key);
        if (cached) return reconcile(cached);
        if (await replayStore.getByGrantJti(claims.jti)) {
          return respond('refused', 'E_TASK_AUTHORIZATION_REQUIRED');
        }
        try {
          const started = await replayStore.begin(pending);
          if (started === 'exists') {
            const current = await replayStore.get(key);
            if (current) return reconcile(current);
            throw new TaskV1PendingError();
          }
        } catch (error) {
          const code = replayRefusalCode(error);
          if (code) return respond('refused', code);
          throw error;
        }
      }
      const heartbeat = replayStore
        ? setInterval(
            () => {
              void replayStore
                .heartbeat(key, ownerId, new Date().toISOString())
                .catch(() => undefined);
            },
            Math.max(1_000, Math.floor(ownerStaleAfterMs / 3)),
          )
        : undefined;
      heartbeat?.unref();
      try {
        const response = await withLedgerEffect(key, () =>
          withoutTaskV1Projection(() => handler.handle(request, input.auth)),
        );
        return finalize(response);
      } finally {
        if (heartbeat) clearInterval(heartbeat);
      }
    },
    async markSent(reply, messageId) {
      const requestId = outboxRequests.get(reply);
      if (requestId !== undefined) await options.outbox.markSent(requestId, messageId);
    },
  };
}
