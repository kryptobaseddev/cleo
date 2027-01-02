import { createHash, verify } from 'node:crypto';
import { createInterface } from 'node:readline';
import { verifyEnvelope } from 'agentmbx/relay';
import { chooseAgentMbxModule } from '@cleocode/core/orchestrate/agentmbx-host';
import { createCleoRpcGrantStore } from '@cleocode/core/store/rpc-grant-usage';
import { createTaskV1ReplayStore } from '@cleocode/core/store/task-operation-results';
import { createTaskV1Outbox } from '@cleocode/core/store/task-v1-outbox';
import { createGatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { TasksHandler } from '../../../../../cleo/src/dispatch/domains/tasks.ts';
import type {
  CleoRpcGrantClaims,
  CleoRpcMutationGrant,
  CleoRpcRequest,
} from '../cleo-rpc.js';
import { createCleoRpcHandler } from '../cleo-rpc.js';
import type { CleoRpcListenerMailbox } from '../cleo-rpc-listener.js';
import { startCleoRpcHostListener } from '../cleo-rpc-listener.js';
import type { AgentMbxTaskModule, TaskV1Codec } from '../task-v1.js';
import { createTaskV1RpcAdapter, taskV1CodecFrom } from '../task-v1.js';

interface DriverCommand {
  id: string;
  action: 'drain' | 'stop';
  crashMailId?: string;
}

interface SignedNode {
  hostKeys(host: string): string[];
  read(id: string, agent: string): { envelope: string; body: string; thread?: string };
  inbox(
    agent: string,
    opts: { all?: boolean; limit?: number },
  ): { id: string; from_addr: string; subject: string; kind: string }[];
  send(
    draft: {
      from: string;
      to: string[];
      subject: string;
      body: string;
      kind: string;
      reply_to: string;
      thread?: string | null;
      needs_reply: boolean;
      metadata: Record<string, unknown>;
    },
    session?: undefined,
    owner?: undefined,
    prebuilt?: undefined,
    scope?: undefined,
    once?: { key: string },
  ):
    | { id: string }
    | { envelope: { id: string } }
    | Promise<{ id: string } | { envelope: { id: string } }>;
  ack(id: string, agent: string): unknown;
  close(): void;
}

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`); // stdout-write-allowed: JSONL protocol from an isolated test driver
const hostKeyFingerprint = (publicKey: string): string => {
  const hex = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 16);
  return [0, 4, 8, 12].map((offset) => hex.slice(offset, offset + 4)).join('-');
};
const grantPublicKey = required('CLEO_TEST_GRANT_PUBLIC_KEY');
const remoteSession = required('CLEO_TEST_REMOTE_SESSION');
const verifyGrant = (token: CleoRpcMutationGrant): CleoRpcGrantClaims | null => {
  const parts = token.signature.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  if (
    !verify(
      null,
      Buffer.from(`${header}.${payload}`),
      grantPublicKey,
      Buffer.from(signature, 'base64url'),
    )
  ) {
    return null;
  }
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as CleoRpcGrantClaims;
};

const choice = await chooseAgentMbxModule('core', process.env.CLEO_AGENTMBX_CORE);
if (!choice.ok) throw new Error(choice.reason);
const module = (await import(choice.specifier)) as AgentMbxTaskModule & {
  openNode(): SignedNode & { host: string; registerAgent(name: string): unknown };
};
const node = module.openNode();
node.registerAgent('cleo-rpc');
const trustedKeys = new Set<string>(node.hostKeys(node.host).map(hostKeyFingerprint));
const mailbox: CleoRpcListenerMailbox = {
  list: async ({ limit }) =>
    node.inbox('cleo-rpc', { limit }).map((message) => ({
      id: message.id,
      from: message.from_addr,
      subject: message.subject,
      kind: message.kind,
    })),
  open: async (id) => {
    const message = node.read(id, 'cleo-rpc');
    const envelope = JSON.parse(message.envelope) as Parameters<typeof verifyEnvelope>[0];
    const host = envelope.sig?.host;
    const key = envelope.sig?.key;
    const from = envelope.from;
    const verified =
      host && key && from
        ? node.hostKeys(host).some((publicKey) => verifyEnvelope(envelope, publicKey))
        : false;
    return {
      body: typeof message.body === 'string' ? message.body : '',
      envelope,
      thread: message.thread ?? null,
      senderKeyId: verified ? (key ?? null) : null,
      senderAddress: verified ? (from ?? null) : null,
    };
  },
  reply: async (input) => {
    try {
      const sent = await node.send(
        {
          from: 'cleo-rpc',
          to: [input.to],
          subject: input.subject ?? '',
          body: input.body,
          kind: input.kind ?? 'reply',
          reply_to: input.inReplyTo,
          thread: input.thread ?? null,
          needs_reply: input.needsReply ?? false,
          metadata: input.metadata ?? {},
        },
        undefined,
        undefined,
        undefined,
        undefined,
        { key: input.idempotencyKey },
      );
      return { id: 'id' in sent ? sent.id : sent.envelope.id };
    } catch (error) {
      const duplicate = error as { code?: unknown; id?: unknown };
      if (duplicate.code === 'IDEMPOTENT_DUPLICATE' && typeof duplicate.id === 'string') {
        return { id: duplicate.id };
      }
      throw error;
    }
  },
  ack: async (id) => {
    node.ack(id, 'cleo-rpc');
  },
};
const gateway = createGatewayHandler({ handlers: new Map([['tasks', new TasksHandler()]]) });
const handler = createCleoRpcHandler(gateway, {
  expectedOrgId: 'org-a',
  expectedProjectId: 'proj-a',
  allowedSenderKeyIds: () => [...trustedKeys],
  verifyMutationGrant: async (grant: CleoRpcMutationGrant, _request: CleoRpcRequest) =>
    verifyGrant(grant),
  grantStore: createCleoRpcGrantStore(required('CLEO_ROOT')),
  ledgerStore: createTaskV1ReplayStore(required('CLEO_ROOT')),
  resolveSession: () => remoteSession,
  isSessionLive: () => true,
});
let crashMailId: string | null = null;
let crashReported = false;
const crashingHandler: typeof handler = {
  ...handler,
  handle: async (request, auth) => {
    const result = await handler.handle(request, auth);
    if (
      request.rpc_id === crashMailId &&
      !crashReported &&
      result.status === 'ok' &&
      result.response.success
    ) {
      crashReported = true;
      emit({ type: 'committed', mailId: crashMailId });
      await new Promise<never>(() => undefined);
    }
    return result;
  },
};
const adapter = createTaskV1RpcAdapter({
  codec: taskV1CodecFrom(module as AgentMbxTaskModule) as TaskV1Codec,
  handler: crashingHandler,
  expectedOrgId: 'org-a',
  expectedProjectId: 'proj-a',
  expectedTaskProject: 'proj-a',
  allowedSenderKeyIds: () => [...trustedKeys],
  verifyMutationGrant: async (grant: CleoRpcMutationGrant) => verifyGrant(grant),
  replayStore: createTaskV1ReplayStore(required('CLEO_ROOT')),
  outbox: createTaskV1Outbox(required('CLEO_ROOT')),
});

emit({ type: 'ready', pid: process.pid });
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line) as DriverCommand;
  try {
    if (command.action === 'drain') {
      crashMailId = command.crashMailId ?? null;
      crashReported = false;
      const stats = await startCleoRpcHostListener({
        mailbox,
        handler,
        taskHandler: adapter,
        maxPolls: 1,
        concurrency: 1,
      }).done;
      crashMailId = null;
      emit({ id: command.id, ok: true, value: stats });
      continue;
    }
    node.close();
    emit({ id: command.id, ok: true });
    process.exit(0);
  } catch (error) {
    emit({
      id: command.id,
      ok: false,
      warning: error instanceof Error ? error.message : String(error),
    });
  }
}
