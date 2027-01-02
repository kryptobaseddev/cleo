/**
 * `agentmbx/core` adapter for the host `cleo-rpc/v1` listener (Phase 1.7, T14849).
 *
 * Wraps an `agentmbx/core` `Mailbox` (`openMailbox({ as: 'cleo-rpc', cli, session })`,
 * agentmbx >= 0.5.64) as a {@link CleoRpcListenerMailbox}. CLEO takes no package
 * dependency on agentmbx: the CLI loads `agentmbx/core` at run time and passes the
 * opened mailbox here, and tests pass a double (no test ever opens `~/.agentmbx`).
 *
 * Sender authentication (PR #3107 review B1): the adapter only reports a
 * `senderKeyId` the local agentmbx node VERIFIED, read from the fields a real
 * stored AgentMBX v3 envelope carries (agentmbx `src/envelope.ts` `Envelope`,
 * `src/node.ts` receive):
 *
 *   - `trust === 'verified'`: the node checked `envelope.sig` on receipt
 *     against the APPROVED paired host `sig.host` (receive refuses mail whose
 *     `sig.host` is not the relaying peer or whose `from` is not `@sig.host`);
 *   - `envelope.sig = { alg: 'ed25519', host, key, value }`, where `sig.key`
 *     is the AgentMBX fingerprint of that host's public key (16 hex chars of
 *     sha256, grouped `xxxx-xxxx-xxxx-xxxx`). This is the primary sender id,
 *     and `envelope.from` must be an address at `sig.host`;
 *   - `envelope.meta.sender_verification`, when present, must be
 *     `cloud-delegated` or `leased` (`unverified` senders are refused). A
 *     leased sender still needs the verified host signature and address binding
 *     above; only `cloud-delegated` can use the unsigned delegation path below.
 *
 * Only when a verified envelope has NO `sig` (a future relay path that
 * verified a Nexus delegation itself) is `meta.signer_fp` used, and only with
 * `sender_verification === 'cloud-delegated'`. When `sig` is present,
 * `meta.signer_fp` is ignored: it is signed by the sending host, so any paired
 * peer could otherwise claim the Nexus kid. Anything else yields `null` and the
 * handler refuses it as an unauthenticated sender. The CLI matches the id
 * against ids derived from the Nexus relay key set (`getSenderKeyIds`: kid,
 * Nexus fingerprint, AgentMBX fingerprint). Hosts on a transport that proves
 * the signer some other way pass `senderKeyIdOf`.
 *
 * @task T14849
 * @epic T11666
 */

import {
  type CleoRpcInboxHeader,
  type CleoRpcListenerMailbox,
  type CleoRpcOpenedMail,
  type CleoRpcReplyInput,
  sentAtOf,
} from './cleo-rpc-listener.js';

/** The subset of an agentmbx/core `InboxItem` the adapter reads. */
export interface AgentMbxRpcInboxItem {
  id: string;
  from: string;
  subject: string;
  kind: string;
  thread?: string;
  /** When the sender signed it, ISO-8601. */
  ts?: string;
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

interface AgentMbxTaskDraft {
  from: string;
  to: string[];
  subject: string;
  body: string;
  kind: string;
  reply_to: string;
  thread?: string | null;
  needs_reply: boolean;
  metadata: Record<string, unknown>;
}

/** Structural subset of agentmbx/core `Mailbox` (methods may be sync or async). */
export interface AgentMbxRpcCoreMailbox {
  /** Optional signed node path required for task/v1 metadata. */
  node?: {
    send(
      draft: AgentMbxTaskDraft,
      session?: undefined,
      owner?: undefined,
      prebuilt?: undefined,
      scope?: undefined,
      once?: { key: string },
    ):
      | { id: string }
      | { envelope: { id: string } }
      | Promise<{ id: string } | { envelope: { id: string } }>;
  };
  /** Mailbox identity used for a signed task result. */
  selection?: { as?: string };
  inbox(opts?: {
    all?: boolean;
    limit?: number;
    newest?: boolean;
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
  senderKeyIdOf?: (row: AgentMbxRpcMessageRow) => string | null | Promise<string | null>;
}

/** AgentMBX idempotency keys are 1-100 characters. */
const MAX_IDEMPOTENCY_KEY = 100;

/** A verified signer: the key id and (when the envelope was transport-signed) its host. */
export interface AgentMbxVerifiedSigner {
  /** `sig.key` (AgentMBX fingerprint), or the delegated `meta.signer_fp`. */
  keyId: string;
  /** `sig.host`, e.g. `nexus-acme`; `null` for a delegated `signer_fp`. */
  host: string | null;
  /** Which field the key id came from. */
  source: 'sig.key' | 'meta.signer_fp';
  /** The verified envelope sender, when present. */
  address: string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const cleanId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 256 && v === v.trim();

/**
 * G11: the org a Nexus-signed envelope must belong to. `keyBinding` is the published key's org binding
 * (`getSenderKeyBinding`): `orgId '*'` is the deployment's shared key; an org id is a per-org key.
 */
export interface AgentMbxSignerOrgCheck {
  /** The org this host serves. */
  expectedOrgId: string;
  /** The binding of the key that signed (null = no published key has that id: refuse). */
  keyBinding: { orgId: string; orgSlug?: string } | null;
}

/**
 * The verified signer of a stored message, or `null` (see the module doc).
 *
 * With `orgCheck` (G11) a signature made with a key bound to another org is refused, and so is a per-org key used on
 * any host other than `nexus-<org_slug>`: one trusted Nexus key can no longer act for every org.
 *
 * @param row - The stored message (`trust` and the stored envelope JSON).
 * @param orgCheck - The org binding to enforce (omit for the pre-G11 behaviour).
 * @returns The signer, else `null`.
 */
export function verifiedCloudSigner(
  row: AgentMbxRpcMessageRow,
  orgCheck?: AgentMbxSignerOrgCheck,
): AgentMbxVerifiedSigner | null {
  const signer = verifiedCloudSignerUnbound(row);
  if (!signer || !orgCheck) return signer;
  const b = orgCheck.keyBinding;
  if (!b || b.orgId === '') return null;
  if (b.orgId === '*') return signer;
  if (b.orgId !== orgCheck.expectedOrgId) return null;
  if (b.orgSlug !== undefined && signer.host !== 'nexus-' + b.orgSlug) return null;
  return signer;
}

function verifiedCloudSignerUnbound(row: AgentMbxRpcMessageRow): AgentMbxVerifiedSigner | null {
  if (!row || row.trust !== 'verified' || typeof row.envelope !== 'string') return null;
  let env: unknown;
  try {
    env = JSON.parse(row.envelope) as unknown;
  } catch {
    return null;
  }
  if (!isObj(env)) return null;
  const meta = isObj(env.meta) ? env.meta : {};
  const address = typeof env.from === 'string' ? env.from : null;
  const sv = meta.sender_verification;
  if (sv !== undefined && sv !== 'cloud-delegated' && sv !== 'leased') return null;
  const sig = env.sig;
  if (sig !== undefined && sig !== null) {
    if (!isObj(sig)) return null;
    if (sig.alg !== undefined && sig.alg !== 'ed25519') return null;
    if (!cleanId(sig.key) || !cleanId(sig.host)) return null;
    if (typeof sig.value !== 'string' || sig.value.length === 0) return null;
    if (
      env.from !== undefined &&
      (typeof env.from !== 'string' || !env.from.endsWith('@' + sig.host))
    ) {
      return null;
    }
    return { keyId: sig.key, host: sig.host, source: 'sig.key', address };
  }
  if (sv === 'cloud-delegated' && cleanId(meta.signer_fp)) {
    return { keyId: meta.signer_fp, host: null, source: 'meta.signer_fp', address: null };
  }
  return null;
}

/**
 * The verified sender key id of a stored message, or `null`.
 *
 * @param row - The stored message.
 * @returns `envelope.sig.key` of a verified envelope (or a delegated
 *   `meta.signer_fp` when there is no `sig`), else `null`.
 */
export function verifiedCloudSignerKeyId(row: AgentMbxRpcMessageRow): string | null {
  return verifiedCloudSigner(row)?.keyId ?? null;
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
      // Oldest first, a new request would wait behind every one that cannot be answered (T16805).
      const items = await mailbox.inbox({ limit, newest: true });
      return (Array.isArray(items) ? items : []).map((m) => ({
        id: m.id,
        from: m.from,
        subject: m.subject,
        kind: m.kind,
        ...sentAtOf(m.ts),
      }));
    },
    async open(id: string): Promise<CleoRpcOpenedMail> {
      const { message } = await mailbox.read(id, { mode: 'full' });
      let envelope: unknown;
      try {
        envelope = JSON.parse(message.envelope);
      } catch {
        envelope = undefined;
      }
      return {
        body: typeof message.body === 'string' ? message.body : '',
        thread: message.thread ?? null,
        senderKeyId: await keyOf(message),
        senderAddress: verifiedCloudSigner(message)?.address ?? null,
        ...(envelope === undefined ? {} : { envelope }),
      };
    },
    async reply(input: CleoRpcReplyInput): Promise<{ id: string }> {
      if (input.metadata) {
        if (!mailbox.node || !mailbox.selection?.as) {
          throw new Error('task/v1 replies require the signed AgentMBX node');
        }
        const sent = await mailbox.node.send(
          {
            from: mailbox.selection.as,
            to: [input.to],
            subject: input.subject ?? '',
            body: input.body,
            kind: input.kind ?? 'reply',
            reply_to: input.inReplyTo,
            thread: input.thread ?? null,
            needs_reply: input.needsReply ?? false,
            metadata: input.metadata,
          },
          undefined,
          undefined,
          undefined,
          undefined,
          { key: input.idempotencyKey.slice(0, MAX_IDEMPOTENCY_KEY) },
        );
        return { id: 'id' in sent ? sent.id : sent.envelope.id };
      }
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
