/**
 * `agentmbx/core` adapter for the host `cleo-rpc/v1` listener (Phase 1.7, T14849).
 *
 * Wraps an `agentmbx/core` `Mailbox` (`openMailbox({ as: 'cleo-rpc', cli, session })`,
 * agentmbx >= 0.5.64) as a {@link CleoRpcListenerMailbox}. CLEO takes no package
 * dependency on agentmbx: the CLI loads `agentmbx/core` at run time and passes the
 * opened mailbox here, and tests pass a double (no test ever opens `~/.agentmbx`).
 *
 * Sender authentication: the adapter only reports a `senderKeyId` the local
 * agentmbx node VERIFIED. A message counts as verified when its stored trust is
 * `verified` (the node checked the envelope signature on receipt) and its
 * envelope marks a `cloud-delegated` sender with a `signer_fp` (the Nexus
 * relay signing kid). Anything else yields `null`, so the handler refuses it as
 * an unauthenticated sender. Hosts on a transport that proves the signer some
 * other way pass `senderKeyIdOf`.
 *
 * @task T14849
 * @epic T11666
 */

import type {
  CleoRpcInboxHeader,
  CleoRpcListenerMailbox,
  CleoRpcOpenedMail,
  CleoRpcReplyInput,
} from './cleo-rpc-listener.js';

/** The subset of an agentmbx/core `InboxItem` the adapter reads. */
export interface AgentMbxRpcInboxItem {
  id: string;
  from: string;
  subject: string;
  kind: string;
  thread?: string;
}

/** The subset of an agentmbx/core stored `MessageRow` the adapter reads. */
export interface AgentMbxRpcMessageRow {
  id: string;
  body: string;
  /** The stored v3 envelope as JSON. */
  envelope: string;
  /** `local`, `verified` or `legacy`. */
  trust: string;
  thread?: string;
}

/** Structural subset of agentmbx/core `Mailbox` (methods may be sync or async). */
export interface AgentMbxRpcCoreMailbox {
  inbox(opts?: {
    all?: boolean;
    limit?: number;
  }): AgentMbxRpcInboxItem[] | Promise<AgentMbxRpcInboxItem[]>;
  read(
    id: string,
    opts?: { mode?: 'full' },
  ): { message: AgentMbxRpcMessageRow } | Promise<{ message: AgentMbxRpcMessageRow }>;
  send(input: {
    to: string;
    subject?: string;
    body?: string;
    kind?: 'reply';
    replyTo?: string;
    idempotencyKey?: string;
  }): { id: string } | Promise<{ id: string }>;
  ack(
    ids: string[],
  ):
    | { acked: string[]; failed: { id: string; code: string; message: string }[] }
    | Promise<{ acked: string[]; failed: { id: string; code: string; message: string }[] }>;
}

/** Options for {@link createAgentMbxCoreRpcMailbox}. */
export interface AgentMbxCoreRpcMailboxOptions {
  /** Override sender-key extraction (must return only a VERIFIED key id). */
  senderKeyIdOf?: (row: AgentMbxRpcMessageRow) => string | null;
}

/** AgentMBX idempotency keys are 1-100 characters. */
const MAX_IDEMPOTENCY_KEY = 100;

/**
 * The verified Nexus signer kid of a stored message, or `null`.
 *
 * @param row - The stored message.
 * @returns The `signer_fp` of a verified cloud-delegated envelope, else `null`.
 */
export function verifiedCloudSignerKeyId(row: AgentMbxRpcMessageRow): string | null {
  if (row.trust !== 'verified' || typeof row.envelope !== 'string') return null;
  let env: unknown;
  try {
    env = JSON.parse(row.envelope) as unknown;
  } catch {
    return null;
  }
  if (typeof env !== 'object' || env === null) return null;
  const meta = (env as { meta?: unknown }).meta;
  if (typeof meta !== 'object' || meta === null) return null;
  const m = meta as { sender_verification?: unknown; signer_fp?: unknown };
  if (m.sender_verification !== 'cloud-delegated') return null;
  return typeof m.signer_fp === 'string' &&
    m.signer_fp.trim().length > 0 &&
    m.signer_fp === m.signer_fp.trim()
    ? m.signer_fp
    : null;
}

/**
 * Adapt an agentmbx/core mailbox to the listener port.
 *
 * @param mailbox - An opened agentmbx/core `Mailbox` bound to the host's `cleo-rpc` identity.
 * @param opts - Sender-key extraction override.
 * @returns The listener mailbox.
 */
export function createAgentMbxCoreRpcMailbox(
  mailbox: AgentMbxRpcCoreMailbox,
  opts: AgentMbxCoreRpcMailboxOptions = {},
): CleoRpcListenerMailbox {
  const keyOf = opts.senderKeyIdOf ?? verifiedCloudSignerKeyId;
  return {
    async list({ limit }): Promise<readonly CleoRpcInboxHeader[]> {
      const items = await mailbox.inbox({ limit });
      return (Array.isArray(items) ? items : []).map((m) => ({
        id: m.id,
        from: m.from,
        subject: m.subject,
        kind: m.kind,
      }));
    },
    async open(id: string): Promise<CleoRpcOpenedMail> {
      const { message } = await mailbox.read(id, { mode: 'full' });
      return {
        body: typeof message.body === 'string' ? message.body : '',
        thread: message.thread ?? null,
        senderKeyId: keyOf(message),
      };
    },
    async reply(input: CleoRpcReplyInput): Promise<{ id: string }> {
      const sent = await mailbox.send({
        to: input.to,
        subject: input.subject,
        body: input.body,
        kind: 'reply',
        replyTo: input.inReplyTo,
        idempotencyKey: input.idempotencyKey.slice(0, MAX_IDEMPOTENCY_KEY),
      });
      return { id: sent.id };
    },
    async ack(id: string): Promise<void> {
      const res = await mailbox.ack([id]);
      const failed = res.failed.find((f) => f.id === id);
      if (failed || !res.acked.length) {
        throw Object.assign(new Error('ack failed: ' + (failed?.code ?? 'not acked')), {
          code: failed?.code ?? 'E_ACK',
        });
      }
    },
  };
}
