/**
 * Reverse projection from canonical CLEO dispatch results to durable, signed
 * AgentMBX task/v1 facts. Transport and store ports are injected in tests; the
 * default path loads the host's agentmbx/core module in process, never a CLI.
 *
 * @task T14981
 */

import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import type { TaskV1ResultMessage } from '@cleocode/contracts/task-v1.js';
import type {
  AgentMbxCoreOpener,
  AgentMbxTransport,
  MbxKind,
} from '@cleocode/core/orchestrate/agentmbx';
import type { TaskV1Outbox } from '@cleocode/core/store/task-v1-outbox.js';
import {
  type AgentMbxTaskModule,
  isTaskV1ProjectionSuppressed,
  projectTaskV1Result,
  type TaskV1Codec,
  taskV1CodecFrom,
  UnaddressedHolderError,
} from './task-v1-projection.js';

/** Dependencies of {@link createTaskV1ProjectionEmitter}. */
export interface TaskV1ProjectionEmitterOptions {
  /** Host AgentMBX validators and renderers. */
  codec: TaskV1Codec;
  /** Resolve the live task group address. */
  taskAddress: (task: string) => string;
  /** Folder of the project the tasks belong to: a task id alone names no recipient. */
  projectRoot: string;
  /** Signed in-process transport. */
  transport: AgentMbxTransport;
  /** Durable local sequence and receipt store. */
  outbox: TaskV1Outbox;
  /** Bare authority mailbox; defaults to cleo-rpc. */
  as?: string;
  /** Relay project slug, when the host is linked to one. */
  project?: string;
  /** Ask AgentMBX for the address of a claim holder with a bare name; null when it has none. */
  holderAddress?: (name: string) => Promise<string | null>;
}

/** Dependencies of {@link createTaskV1ResultReporter}. */
export interface TaskV1ResultReporterOptions {
  /** Host AgentMBX idempotency-key builder. */
  codec: TaskV1Codec;
  /** Resolve the live task group address. */
  taskAddress: (task: string) => string;
  /** Folder of the project the tasks belong to: a task id alone names no recipient. */
  projectRoot: string;
  /** Signed transport used for the group report. */
  transport: AgentMbxTransport;
  /** Bare authority mailbox; defaults to cleo-rpc. */
  as?: string;
}

/** Report an actual inbound result to its orchestrator group with retry-safe identity. */
export function createTaskV1ResultReporter(
  options: TaskV1ResultReporterOptions,
): (result: TaskV1ResultMessage) => Promise<void> {
  return async (result) => {
    const task = result.metadata.task;
    const sent = await options.transport.send({
      as: options.as ?? 'cleo-rpc',
      to: options.taskAddress(task.task),
      project: options.projectRoot,
      subject: result.subject,
      body: result.body,
      kind: kindOf(result.kind),
      needsReply: result.needsReply,
      idempotencyKey: `orchestrator:${options.codec.idempotencyKey(task)}`,
      metadata: result.metadata,
    });
    if (!sent.ok && !hasNoReader(sent.warning)) throw new Error(sent.warning);
  };
}

/**
 * Whether there is simply nobody to tell, which is no fault: nobody works on the task now, which
 * AgentMBX 0.5.115+ refuses, or AgentMBX was never set up on this computer.
 */
function hasNoReader(warning: string): boolean {
  return (
    warning.includes('TASK_PROJECT_NO_MATCH') || warning.includes('mailbox is not initialized')
  );
}

function kindOf(value: string): MbxKind {
  if (['message', 'request', 'reply', 'status', 'decision', 'alert', 'task'].includes(value)) {
    return value as MbxKind;
  }
  throw new Error(`AgentMBX returned an unsupported task/v1 envelope kind: ${value}`);
}

/** Create the canonical dispatch-result to task/v1 emitter. */
export function createTaskV1ProjectionEmitter(
  options: TaskV1ProjectionEmitterOptions,
): (request: DispatchRequest, response: DispatchResponse) => Promise<void> {
  const as = options.as ?? 'cleo-rpc';
  return async (request, response) => {
    if (isTaskV1ProjectionSuppressed()) return;
    let draft: ReturnType<typeof projectTaskV1Result>;
    try {
      draft = projectTaskV1Result(request, response, 1);
    } catch (error) {
      if (!(error instanceof UnaddressedHolderError) || !error.holder) throw error;
      // Only a command runs inside the conversation of its caller. A server keeps the conversation
      // that started it, whoever sends the request.
      const address = request.source === 'cli' ? await options.holderAddress?.(error.holder) : null;
      if (!address) throw error;
      draft = projectTaskV1Result(request, response, 1, address);
    }
    if (!draft) return;
    const task = draft.task;
    const retryId =
      request.idempotencyKey === undefined
        ? null
        : [request.source, request.sessionId ?? '', request.idempotencyKey].join('\0');
    const refusalBucket =
      retryId === null && !response.success
        ? Math.floor(Date.parse(response.meta.timestamp) / 60_000)
        : null;
    const outboxRequestId =
      retryId ??
      (refusalBucket !== null && Number.isFinite(refusalBucket)
        ? [
            'refusal',
            request.source,
            request.sessionId ?? '',
            task,
            draft.op,
            draft.code ?? '',
            refusalBucket,
          ].join('\0')
        : request.requestId);
    const pending = await options.outbox.enqueue({
      requestId: outboxRequestId,
      sender: as,
      taskId: task,
      resultForSeq: (seq) => {
        const input = {
          ...draft,
          seq,
          ...(options.project ? { project: options.project } : {}),
        };
        const kind = options.codec.envelopeKind(input);
        return {
          body:
            input.op === 'handoff' && typeof request.params?.reserveUntil === 'string'
              ? `CLEO handoff applied: reserved for ${input.to} until ${request.params.reserveUntil}`
              : `CLEO ${input.op} ${input.stage}`,
          metadata: options.codec.buildMetadata(input),
          subject: options.codec.subject(input),
          kind: kind.kind,
          needsReply: kind.needs_reply,
          idempotencyKey: options.codec.idempotencyKey(input),
        };
      },
    });
    if (pending.sentMessageId) return;
    const result: TaskV1ResultMessage = pending.result;
    const sent = await options.transport.send({
      as,
      to: options.taskAddress(task),
      project: options.projectRoot,
      subject: result.subject,
      body: result.body,
      kind: kindOf(result.kind),
      needsReply: result.needsReply,
      idempotencyKey: result.idempotencyKey,
      metadata: result.metadata,
    });
    if (!sent.ok) {
      // The fact stays in the outbox.
      if (hasNoReader(sent.warning)) return;
      throw new Error(sent.warning);
    }
    if (sent.value.id) await options.outbox.markSent(pending.requestId, sent.value.id);
  };
}

/** What `identityList` of agentmbx/core says about one mailbox, as far as it is read here. */
interface ListedMailbox {
  name: string;
  state: string;
  registered: boolean;
  retired: boolean;
  holder: { cli: string; session_id: string } | null;
}

interface AgentMbxEmitterModule extends AgentMbxTaskModule {
  taskAddress(task: string): string;
  openMailbox: AgentMbxCoreOpener;
  /** Mailboxes of this computer. `releaseFor` narrows it to one; a version without it lists all. */
  identityList?(
    home: string | undefined,
    options: { project: string; releaseFor: string },
  ): { host: string; identities: ListedMailbox[] };
}

/**
 * The address of a claim holder with a bare name, from AgentMBX and never from the name alone:
 * the notice is signed (T16708). The name must be a mailbox registered for this project on this
 * computer, and the conversation that made the claim must hold it: another agent may use the
 * same name.
 *
 * @param module - agentmbx/core.
 * @param projectRoot - Project of the task.
 * @param name - The bare name.
 * @returns `name@host`, or null when AgentMBX does not show that the mailbox is the holder's.
 */
export async function holderAddressOf(
  module: Pick<AgentMbxEmitterModule, 'identityList'>,
  projectRoot: string,
  name: string,
): Promise<string | null> {
  const [{ providerKeyOf }, { resolveTerminalKeys }] = await Promise.all([
    import('@cleocode/core/sessions/session-end-release'),
    import('@cleocode/core/sessions/terminal-identity'),
  ]);
  const caller = resolveTerminalKeys({ cwd: null }).find((key) => key.kind === 'provider')?.key;
  if (!caller) return null;
  let listed: ReturnType<NonNullable<AgentMbxEmitterModule['identityList']>> | undefined;
  try {
    listed = module.identityList?.(undefined, { project: projectRoot, releaseFor: name });
  } catch {
    // Not set up here, busy or unreadable: nothing is known, so nothing is claimed.
  }
  const mailbox = listed?.identities.find((row) => row.name === name);
  if (!listed || !mailbox?.registered || mailbox.retired || !mailbox.holder) return null;
  // Any other state may name the last holder of a mailbox that is free now.
  if (mailbox.state !== 'held') return null;
  const { cli, session_id: session } = mailbox.holder;
  return providerKeyOf({ cli, session }) === caller ? `${name}@${listed.host}` : null;
}

let localTaskProject: string | undefined;

/** Select the relay slug shared with inbound task/v1 delivery; omit it for local-only delivery. */
export function configureLocalTaskV1Projection(options: { project?: string }): void {
  localTaskProject = options.project;
}

/** Emit one local CLEO result through the host's signed in-process AgentMBX mailbox. */
export async function emitLocalTaskV1Projection(
  request: DispatchRequest,
  response: DispatchResponse,
  projectRoot: string,
): Promise<void> {
  if (isTaskV1ProjectionSuppressed()) return;
  const { chooseAgentMbxModule } = await import('@cleocode/core/orchestrate/agentmbx-host');
  const choice = await chooseAgentMbxModule('core', process.env.CLEO_AGENTMBX_CORE);
  if (!choice.ok) throw new Error(choice.reason);
  const module = (await import(choice.specifier)) as AgentMbxEmitterModule;
  const [{ createAgentMbxCoreTransport }, { createTaskV1Outbox }] = await Promise.all([
    import('@cleocode/core/orchestrate/agentmbx'),
    import('@cleocode/core/store/task-v1-outbox.js'),
  ]);
  const emit = createTaskV1ProjectionEmitter({
    codec: taskV1CodecFrom(module),
    taskAddress: (task) => module.taskAddress(task),
    projectRoot,
    transport: createAgentMbxCoreTransport(module.openMailbox),
    outbox: createTaskV1Outbox(projectRoot),
    holderAddress: (name) => holderAddressOf(module, projectRoot, name),
    ...(localTaskProject === undefined ? {} : { project: localTaskProject }),
  });
  await emit(request, response);
}
