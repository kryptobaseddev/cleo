/**
 * Leaf reverse-projection helpers for canonical CLEO dispatch results → signed
 * AgentMBX task/v1 metadata (T14981, T15740).
 *
 * Kept separate from `task-v1.ts` / `cleo-rpc.ts` / `server.ts` so local CLI
 * mutations that emit reverse projections never load the MCP server, RPC
 * handler, or operations catalog.
 *
 * @task T14981
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import type { TaskV1Actor, TaskV1BodyContent, TaskV1Meta } from '@cleocode/contracts/task-v1.js';
import { resolveClaimMode } from '@cleocode/core/store/task-claim.js';

const projectionSuppression = new AsyncLocalStorage<boolean>();

/** Verified `name@host` AgentMBX address pattern shared across task/v1 helpers. */
export const TASK_ADDRESS_RE = /^[a-z0-9][a-z0-9-]{1,39}@[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
    ? value
    : undefined;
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

/** A claim whose holder is a bare name: no signed notice can name it, so none is made. */
export class UnaddressedHolderError extends Error {
  override readonly name = 'UnaddressedHolderError';

  /** @param holder - The bare name, or null when the claim names nobody. */
  constructor(readonly holder: string | null) {
    super('task/v1 claim holder has no verified name@host AgentMBX address');
  }
}

/**
 * Project one canonical CLEO dispatch result back to its signed task/v1 fact.
 *
 * This is the reverse of inbound intent mapping: local `tasks.claim` / `start`,
 * `tasks.unclaim` / `stop`, blocking updates, batch decomposition, review
 * packets and verdicts, and completion produce their corresponding operation.
 * A failed result is a refusal; a successful result with an invalid payload is
 * not projected. Other task updates have no task/v1 representation and return
 * null. The caller supplies the sender-local monotonically increasing sequence.
 *
 * @param request - Canonical operation and its parameters.
 * @param response - Canonical dispatch result.
 * @param seq - Sender-local sequence for this task.
 * @param holderAddress - The address AgentMBX gave for a holder with a bare name.
 * @returns Valid task/v1 metadata input, or null when no fact may be emitted.
 */
export function projectTaskV1Result(
  request: Pick<DispatchRequest, 'domain' | 'operation' | 'params'>,
  response: DispatchResponse,
  seq: number,
  holderAddress?: string,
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
    const named =
      (typeof claim.agentId === 'string' ? claim.agentId : null) ??
      (typeof data?.agentId === 'string' ? data.agentId : null);
    const agent = named !== null && !TASK_ADDRESS_RE.test(named) ? holderAddress : named;
    if (!agent || !TASK_ADDRESS_RE.test(agent)) throw new UnaddressedHolderError(named);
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
    return withEpoch({
      ...base,
      op: 'decompose',
      children: childIds.length,
      child_ids: childIds as string[],
    });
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
