/**
 * Host-side cleo-rpc/v1 listener loop tests (Unified MCP Hub Phase 1.7, T14849).
 *
 * Every test uses an in-memory mailbox double and a fake gateway: nothing here
 * opens ~/.agentmbx, a mbx.db or a real CLEO store.
 */

import { generateKeyPairSync } from 'node:crypto';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { describe, expect, it } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import {
  type CleoRpcAuth,
  type CleoRpcCaller,
  type CleoRpcHandlerOptions,
  CleoRpcKeySourceUnavailableError,
  type CleoRpcRequest,
  type CleoRpcResponse,
  createCleoRpcHandler,
} from '../cleo-rpc.js';
import {
  type AgentMbxRpcCoreMailbox,
  type AgentMbxRpcMessageRow,
  createAgentMbxCoreRpcMailbox,
  verifiedCloudSigner,
  verifiedCloudSignerKeyId,
} from '../cleo-rpc-agentmbx.js';
import {
  CLEO_RPC_LISTENER_MAX_BODY_BYTES,
  CLEO_RPC_NEXUS_SENDER,
  type CleoRpcInboxHeader,
  type CleoRpcListenerLogRecord,
  type CleoRpcListenerMailbox,
  CleoRpcMailboxPausedError,
  type CleoRpcReplyInput,
  cleoRpcCallerKey,
  cleoRpcNexusSenderFor,
  cleoRpcSessionId,
  createCleoRpcSessionResolver,
  isCleoRpcRequestHeader,
  isNonRetryableReplyError,
  startCleoRpcHostListener,
} from '../cleo-rpc-listener.js';
import {
  agentMbxKeyFingerprint,
  createNexusCleoRpcVerifiers,
  NEXUS_KEY_ANY_ORG,
  type NexusFetch,
  nexusKeyBoundToOrg,
  nexusSignerFingerprint,
  parseNexusRelayKeyBindings,
} from '../nexus-jwks.js';
import { createNexusOrgSenderPolicy } from '../nexus-org-sender.js';

const ORG = 'org-a';
const PROJ = 'proj-1';
const KID = 'nexus-relay-kid-1';
const NEXUS = 'cleo-rpc@nexus-acme';

/** The agentmbx relay refusal for an over-cap body (relay-stateless.js). */
const bodyCapError = (): Error =>
  new Error('body must be a string of at most ' + CLEO_RPC_LISTENER_MAX_BODY_BYTES + ' bytes');

function fakeGateway(
  delayMs = 0,
  bigFor: (req: DispatchRequest) => boolean = () => false,
): {
  handler: GatewayHandler;
  calls: DispatchRequest[];
  maxActive: () => number;
} {
  const calls: DispatchRequest[] = [];
  let active = 0;
  let peak = 0;
  const handler: GatewayHandler = {
    async handle(req: DispatchRequest): Promise<DispatchResponse> {
      calls.push(req);
      active += 1;
      peak = Math.max(peak, active);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      active -= 1;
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
        data: bigFor(req)
          ? { call: calls.length, blob: 'x'.repeat(CLEO_RPC_LISTENER_MAX_BODY_BYTES + 1024) }
          : { call: calls.length },
      };
    },
  };
  return { handler, calls, maxActive: () => peak };
}

function rpcHandler(gateway: GatewayHandler, over: Partial<CleoRpcHandlerOptions> = {}) {
  return createCleoRpcHandler(gateway, {
    expectedOrgId: ORG,
    expectedProjectId: PROJ,
    allowedSenderKeyIds: [KID],
    ...over,
  });
}

function caller(over: Partial<CleoRpcCaller> = {}): CleoRpcCaller {
  return {
    org_id: ORG,
    project_id: PROJ,
    agent_label: 'grok-bot',
    scopes: ['cleo:read', 'cleo:write'],
    owner_certified: true,
    ...over,
  };
}

function request(over: Partial<CleoRpcRequest> = {}): CleoRpcRequest {
  return {
    rpc_id: 'rpc-1',
    gateway: 'query',
    domain: 'tasks',
    operation: 'show',
    params: { taskId: 'T1' },
    caller: caller(),
    ...over,
  };
}

interface Stored {
  header: CleoRpcInboxHeader;
  body: string;
  senderKeyId: string | null;
  acked: boolean;
}

/** An in-memory mailbox with failure injection and a call log. */
function memMailbox() {
  const rows: Stored[] = [];
  const log: string[] = [];
  const replies: CleoRpcReplyInput[] = [];
  const fail = { list: 0, reply: 0, ack: 0, open: 0, replyWith: null as Error | null };
  let seq = 0;
  const mailbox: CleoRpcListenerMailbox = {
    async list({ limit }) {
      log.push('list');
      if (fail.list > 0) {
        fail.list -= 1;
        throw Object.assign(new Error('relay down\nsecond line'), { code: 'E_RELAY' });
      }
      return rows
        .filter((r) => !r.acked)
        .slice(0, limit)
        .map((r) => r.header);
    },
    async open(id) {
      log.push('open:' + id);
      if (fail.open > 0) {
        fail.open -= 1;
        throw new Error('open failed');
      }
      const r = rows.find((x) => x.header.id === id);
      if (!r) throw new Error('no such message');
      return {
        body: r.body,
        thread: 'th-' + id,
        senderKeyId: r.senderKeyId,
        senderAddress: r.header.from,
      };
    },
    async reply(input) {
      log.push('reply:' + input.inReplyTo);
      if (fail.reply > 0) {
        fail.reply -= 1;
        throw fail.replyWith ?? new Error('send failed');
      }
      // Like the agentmbx relay: an over-cap body is refused, every time.
      if (Buffer.byteLength(input.body, 'utf8') > CLEO_RPC_LISTENER_MAX_BODY_BYTES) {
        throw bodyCapError();
      }
      replies.push(input);
      return { id: 'reply-' + input.inReplyTo };
    },
    async ack(id) {
      log.push('ack:' + id);
      if (fail.ack > 0) {
        fail.ack -= 1;
        throw new Error('store busy');
      }
      const r = rows.find((x) => x.header.id === id);
      if (r) r.acked = true;
    },
  };
  const add = (
    body: unknown,
    over: Partial<CleoRpcInboxHeader> & { senderKeyId?: string | null } = {},
  ): string => {
    const id = over.id ?? 'm' + ++seq;
    const { senderKeyId = KID, ...hdr } = over;
    rows.push({
      header: {
        id,
        from: NEXUS,
        subject: 'cleo-rpc/v1 tasks.show',
        kind: 'request',
        sentAt: Date.now(),
        ...hdr,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      senderKeyId,
      acked: false,
    });
    return id;
  };
  return { mailbox, rows, log, replies, fail, add };
}

const noSleep = async (): Promise<void> => undefined;
const parse = (r: CleoRpcReplyInput | undefined): CleoRpcResponse =>
  JSON.parse(r?.body ?? 'null') as CleoRpcResponse;

describe('isCleoRpcRequestHeader', () => {
  it.each([
    [{ kind: 'request', subject: 'cleo-rpc/v1 tasks.show', from: NEXUS }, true],
    [{ kind: 'message', subject: 'cleo-rpc/v1 tasks.show', from: NEXUS }, false],
    [{ kind: 'request', subject: 'hello', from: NEXUS }, false],
    [{ kind: 'request', subject: 'cleo-rpc/v2 tasks.show', from: NEXUS }, false],
    [{ kind: 'request', subject: 'cleo-rpc/v1 tasks.show', from: 'agent@laptop' }, false],
    [{ kind: 'request', subject: 'cleo-rpc/v1 tasks.show', from: 'cleo-rpc@nexus-ACME' }, false],
  ])('%j -> %s', (row, ok) => {
    expect(isCleoRpcRequestHeader({ id: 'x', ...row })).toBe(ok);
  });

  it('the default sender pattern is lowercase cleo-rpc@nexus-<slug>', () => {
    expect(CLEO_RPC_NEXUS_SENDER.test('cleo-rpc@nexus-acme-2')).toBe(true);
    expect(CLEO_RPC_NEXUS_SENDER.test('cleo-rpc@nexus-')).toBe(false);
  });
});

describe('startCleoRpcHostListener', () => {
  it('happy path: list -> open -> handle -> reply -> ack (ack strictly after reply)', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const id = m.add(request());
    const listener = startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      maxPolls: 1,
      sleep: noSleep,
    });
    const stats = await listener.done;
    expect(stats).toMatchObject({ polls: 1, replied: 1, dropped: 0, replyFailures: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ domain: 'tasks', operation: 'show', source: 'mcp' });
    expect(m.log).toEqual(['list', 'open:' + id, 'reply:' + id, 'ack:' + id]);
    const reply = m.replies[0];
    expect(reply).toMatchObject({
      to: NEXUS,
      inReplyTo: id,
      thread: 'th-' + id,
      subject: 'cleo-rpc/v1 cleo_tasks_show ok',
      idempotencyKey: 'cleo-rpc-reply:' + id,
    });
    expect(parse(reply)).toMatchObject({ version: 'cleo-rpc/v1', status: 'ok', rpc_id: 'rpc-1' });
    expect(m.rows[0]?.acked).toBe(true);
  });

  it('non-RPC mail is never opened or acked, and does not starve requests', async () => {
    const m = memMailbox();
    const { handler } = fakeGateway();
    const chat = m.add('hi', { kind: 'message', subject: 'hello' });
    const spoof = m.add(request(), { from: 'mallory@laptop' });
    const other = m.add(request(), { subject: 'status update' });
    const rpc = m.add(request());
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      maxPolls: 2,
      batchSize: 1,
      sleep: noSleep,
    }).done;
    for (const id of [chat, spoof, other]) {
      expect(m.log).not.toContain('open:' + id);
      expect(m.log).not.toContain('ack:' + id);
      expect(m.rows.find((r) => r.header.id === id)?.acked).toBe(false);
    }
    expect(m.log).toContain('ack:' + rpc);
    expect(stats.skipped).toBe(3);
    expect(stats.replied).toBe(1);
  });

  it('a failed reply leaves the request unacked; the next poll retries and replays the mutation', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const id = m.add(
      request({
        gateway: 'mutate',
        operation: 'add',
        params: { title: 'x' },
        idempotency_key: 'k1',
      }),
      { subject: 'cleo-rpc/v1 tasks.add' },
    );
    m.fail.reply = 1;
    const logs: CleoRpcListenerLogRecord[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      maxPolls: 2,
      sleep: noSleep,
      log: (r) => logs.push(r),
    }).done;
    expect(stats).toMatchObject({ replyFailures: 1, replied: 1, replyDropped: 0 });
    // The first attempt never acked.
    const firstAck = m.log.indexOf('ack:' + id);
    const replies = m.log.map((l, i) => (l === 'reply:' + id ? i : -1)).filter((i) => i >= 0);
    expect(replies).toHaveLength(2);
    expect(firstAck).toBeGreaterThan(replies[1] ?? Infinity);
    // The mutation ran once; the retry sent the kept answer without opening the request again.
    expect(calls).toHaveLength(1);
    expect(m.log.filter((l) => l === 'open:' + id)).toHaveLength(1);
    expect(parse(m.replies[0])).toMatchObject({ status: 'ok' });
    expect(logs.some((l) => l.event === 'rpc.reply-failed')).toBe(true);
  });

  it('an oversized response is replaced by response-too-large, replied and acked; the next mail still runs (T14886)', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway(0, (req) => req.operation === 'saga.list');
    const big = m.add(request({ rpc_id: 'rpc-big', operation: 'saga.list', params: {} }), {
      subject: 'cleo-rpc/v1 tasks.saga.list',
    });
    const next = m.add(request({ rpc_id: 'rpc-next' }));
    const logs: CleoRpcListenerLogRecord[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      concurrency: 1,
      maxPolls: 1,
      sleep: noSleep,
      log: (r) => logs.push(r),
    }).done;
    expect(calls).toHaveLength(2);
    expect(stats).toMatchObject({ replied: 2, oversizedReplies: 1, replyFailures: 0 });
    expect(m.rows.every((r) => r.acked)).toBe(true);
    expect(m.log).toEqual([
      'list',
      'open:' + big,
      'reply:' + big,
      'ack:' + big,
      'open:' + next,
      'reply:' + next,
      'ack:' + next,
    ]);
    const sub = m.replies[0];
    expect(sub?.subject).toBe('cleo-rpc/v1 cleo_tasks_saga_list error');
    expect(Buffer.byteLength(sub?.body ?? '', 'utf8')).toBeLessThan(2048);
    const res = parse(sub);
    expect(res).toMatchObject({
      version: 'cleo-rpc/v1',
      status: 'error',
      reason: 'response-too-large',
      code: 'E_RESPONSE_TOO_LARGE',
      retryable: false,
      rpc_id: 'rpc-big',
      tool: 'cleo_tasks_saga_list',
      max_bytes: CLEO_RPC_LISTENER_MAX_BODY_BYTES,
    });
    expect('response_bytes' in res && res.response_bytes).toBeGreaterThan(
      CLEO_RPC_LISTENER_MAX_BODY_BYTES,
    );
    expect('message' in res && res.message).toMatch(/narrow the query/);
    expect(parse(m.replies[1])).toMatchObject({ status: 'ok', rpc_id: 'rpc-next' });
    expect(logs.some((l) => l.event === 'rpc.reply-oversized')).toBe(true);
    expect(logs.some((l) => l.event === 'listener.batch-stalled')).toBe(false);
  });

  it('a non-retryable reply failure is dropped and acked, never stalling the batch (T14886)', async () => {
    const m = memMailbox();
    const { handler } = fakeGateway();
    const poison = m.add(request({ rpc_id: 'rpc-poison' }));
    const next = m.add(request({ rpc_id: 'rpc-next' }));
    m.fail.reply = 1;
    m.fail.replyWith = bodyCapError();
    const logs: CleoRpcListenerLogRecord[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      concurrency: 1,
      maxPolls: 1,
      sleep: noSleep,
      log: (r) => logs.push(r),
    }).done;
    expect(stats).toMatchObject({
      replyDropped: 1,
      replyFailures: 0,
      replied: 1,
      stalledBatches: 0,
    });
    expect(m.rows.every((r) => r.acked)).toBe(true);
    expect(m.log.filter((l) => l === 'reply:' + poison)).toHaveLength(1);
    expect(m.log).toContain('ack:' + next);
    expect(logs.find((l) => l.event === 'rpc.reply-dropped')).toMatchObject({
      mailId: poison,
      rpcId: 'rpc-poison',
    });
  });

  it('a transient reply failure is not dropped: the request stays unacked and the batch backs off', async () => {
    const m = memMailbox();
    const { handler } = fakeGateway();
    const id = m.add(request());
    m.fail.reply = 1;
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    expect(stats).toMatchObject({ replyFailures: 1, replyDropped: 0, replied: 0 });
    expect(m.log).not.toContain('ack:' + id);
    expect(m.rows[0]?.acked).toBe(false);
  });

  it('isNonRetryableReplyError matches only body-size refusals', () => {
    expect(isNonRetryableReplyError(bodyCapError())).toBe(true);
    expect(
      isNonRetryableReplyError(new Error('body is over 256 KB; put large content in refs')),
    ).toBe(true);
    expect(isNonRetryableReplyError(new Error('send failed'))).toBe(false);
    expect(isNonRetryableReplyError(new Error('relay timeout: body upload'))).toBe(false);
    expect(isNonRetryableReplyError('nope')).toBe(false);
  });

  it('an ack failure is retried ack-only (no second reply)', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const id = m.add(request());
    m.fail.ack = 1;
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      maxPolls: 2,
      sleep: noSleep,
    }).done;
    expect(m.log.filter((l) => l === 'reply:' + id)).toHaveLength(1);
    expect(m.log.filter((l) => l === 'ack:' + id)).toHaveLength(2);
    expect(m.log.filter((l) => l === 'open:' + id)).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(stats.ackFailures).toBe(1);
    expect(m.rows[0]?.acked).toBe(true);
  });

  it('a forged mutation grant is answered with a non-waking ask, replied and acked', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const id = m.add(
      request({
        gateway: 'mutate',
        operation: 'add',
        params: { title: 'x' },
        idempotency_key: 'k-forged',
        caller: caller({
          owner_certified: false,
          mutation_grant: {
            grant_id: 'g1',
            signature: 'forged',
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        }),
      }),
      { subject: 'cleo-rpc/v1 tasks.add' },
    );
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      // The JWKS verifier rejects the forged signature.
      handler: rpcHandler(handler, { verifyMutationGrant: () => null }),
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    expect(calls).toHaveLength(0);
    expect(parse(m.replies[0])).toMatchObject({
      status: 'ask',
      reason: 'mutation-grant-required',
      wake: false,
      rpc_id: 'rpc-1',
    });
    expect(m.log).toContain('ack:' + id);
    expect(stats.replied).toBe(1);
  });

  it('a refusal for an authenticated sender (wrong org) is replied cleanly', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    m.add(request({ caller: caller({ org_id: 'org-b' }) }));
    await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    expect(calls).toHaveLength(0);
    expect(parse(m.replies[0])).toMatchObject({ status: 'refused', reason: 'org-mismatch' });
  });

  it.each([
    ['an unverified signer', request(), null],
    ['a sender key Nexus does not publish', request(), 'some-other-kid'],
    ['an unparseable body', '{not json', KID],
    ['an oversized body', JSON.stringify({ pad: 'x'.repeat(300 * 1024) }), KID],
  ] as const)('%s is acked and dropped without a reply', async (_n, body, senderKeyId) => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const id = m.add(body, { senderKeyId });
    const logs: CleoRpcListenerLogRecord[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      maxPolls: 1,
      sleep: noSleep,
      log: (r) => logs.push(r),
    }).done;
    expect(m.replies).toHaveLength(0);
    expect(m.log).toContain('ack:' + id);
    expect(calls).toHaveLength(0);
    expect(stats.dropped).toBe(1);
    expect(logs.find((l) => l.event === 'rpc.dropped')).toBeDefined();
  });

  it('a transient poll error backs off exponentially (capped) and recovers', async () => {
    const m = memMailbox();
    const { handler } = fakeGateway();
    m.add(request());
    m.fail.list = 3;
    const sleeps: number[] = [];
    const logs: CleoRpcListenerLogRecord[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      pollIntervalMs: 100,
      maxBackoffMs: 300,
      maxPolls: 4,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      log: (r) => logs.push(r),
    }).done;
    expect(sleeps.slice(0, 3)).toEqual([100, 200, 300]);
    expect(stats).toMatchObject({ pollErrors: 3, polls: 1, replied: 1 });
    const err = logs.find((l) => l.event === 'listener.poll-failed');
    // One line, error class + code, no stack.
    expect(err?.error).toBe('Error E_RELAY: relay down second line');
  });

  it('an AbortSignal stops the loop cleanly, letting the in-flight request finish', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway(20);
    m.add(request());
    const ac = new AbortController();
    const listener = startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      signal: ac.signal,
      pollIntervalMs: 50,
    });
    // Abort while the request is being handled.
    await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    const stats = await listener.done;
    expect(calls).toHaveLength(1);
    expect(stats.replied).toBe(1);
    expect(m.rows[0]?.acked).toBe(true);
  });

  it('an already-aborted signal never polls', async () => {
    const m = memMailbox();
    const ac = new AbortController();
    ac.abort();
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(fakeGateway().handler),
      signal: ac.signal,
    }).done;
    expect(stats.polls).toBe(0);
    expect(m.log).toEqual([]);
  });

  it('bounds concurrency', async () => {
    const m = memMailbox();
    const gw = fakeGateway(10);
    for (let i = 0; i < 8; i++) m.add(request({ rpc_id: 'rpc-' + i }));
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(gw.handler),
      concurrency: 2,
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    expect(stats.replied).toBe(8);
    expect(gw.maxActive()).toBe(2);
  });

  it('log records never carry bodies, grants or tickets', async () => {
    const m = memMailbox();
    m.add(
      request({
        params: { taskId: 'T-SECRET-PARAM' },
        caller: caller({ confirm_ticket: 'TICKET-SECRET' }),
      }),
    );
    const logs: CleoRpcListenerLogRecord[] = [];
    await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(fakeGateway().handler),
      maxPolls: 1,
      sleep: noSleep,
      log: (r) => logs.push(r),
    }).done;
    const text = JSON.stringify(logs);
    expect(text).not.toContain('T-SECRET-PARAM');
    expect(text).not.toContain('TICKET-SECRET');
    expect(logs.some((l) => l.event === 'rpc.replied')).toBe(true);
  });

  it('requires a mailbox and a handler', () => {
    expect(() =>
      startCleoRpcHostListener({} as unknown as Parameters<typeof startCleoRpcHostListener>[0]),
    ).toThrow(TypeError);
  });
});

describe('verified sender addresses', () => {
  it('refuses a missing adapter address instead of trusting the header from', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const id = m.add(request());
    const mailbox: CleoRpcListenerMailbox = {
      ...m.mailbox,
      open: async (mailId) => {
        const opened = await m.mailbox.open(mailId);
        delete opened.senderAddress;
        return opened;
      },
    };
    const stats = await startCleoRpcHostListener({
      mailbox,
      handler: rpcHandler(handler),
      maxPolls: 1,
    }).done;
    expect(stats.dropped).toBe(1);
    expect(calls).toHaveLength(0);
    expect(id).toBe('m1');
  });
});

describe('createCleoRpcSessionResolver', () => {
  it('creates one session per caller (shared by concurrent first calls) and reuses it', async () => {
    let n = 0;
    const r = createCleoRpcSessionResolver({
      createSession: async () => {
        await new Promise((res) => setTimeout(res, 5));
        return 'ses_' + ++n;
      },
      mutateOps: new Set(['tasks.add']),
    });
    const [a, b] = await Promise.all([
      r.resolveSession(caller(), 'tasks.add'),
      r.resolveSession(caller(), 'tasks.claim'),
    ]);
    expect(a).toBe('ses_1');
    expect(b).toBe('ses_1');
    expect(await r.resolveSession(caller({ agent_label: 'other' }), 'tasks.add')).toBe('ses_2');
    expect(await r.resolveSession(caller(), 'tasks.show')).toBe('ses_1');
  });

  it('reads never create a session', async () => {
    let n = 0;
    const r = createCleoRpcSessionResolver({ createSession: async () => 'ses_' + ++n });
    expect(await r.resolveSession(caller(), 'tasks.show')).toBeNull();
    expect(n).toBe(0);
  });

  it('recreates a cached session that is no longer live, and ends what it created', async () => {
    let n = 0;
    const ended: string[] = [];
    const live = new Set<string>();
    const r = createCleoRpcSessionResolver({
      createSession: async () => {
        const id = 'ses_' + ++n;
        live.add(id);
        return id;
      },
      isSessionLive: async (id) => live.has(id),
      endSession: async (id) => {
        ended.push(id);
      },
    });
    expect(await r.resolveSession(caller(), 'tasks.claim')).toBe('ses_1');
    live.delete('ses_1');
    expect(await r.resolveSession(caller(), 'tasks.claim')).toBe('ses_2');
    await r.endAll();
    expect(ended).toEqual(['ses_1', 'ses_2']);
    expect(r.sessions().size).toBe(0);
  });

  it('isolates verified senders and derives restart-stable remote session ids', async () => {
    const makeResolver = () =>
      createCleoRpcSessionResolver({
        createSession: async (c, auth) => {
          if (!auth) throw new Error('verified auth is required');
          return cleoRpcSessionId(c, auth);
        },
      });
    const auth = { senderKeyId: 'key-a', senderAddress: 'agent@host-a' };
    const resolver = makeResolver();
    const first = await resolver.resolveSession(caller(), 'tasks.claim', auth);
    expect(first).toMatch(/^ses_cleo_rpc_[0-9a-f]{24}$/);
    expect(await resolver.resolveSession(caller(), 'tasks.claim', auth)).toBe(first);
    expect(
      await resolver.resolveSession(caller(), 'tasks.claim', {
        ...auth,
        senderKeyId: 'key-b',
      }),
    ).not.toBe(first);
    expect(
      await resolver.resolveSession(caller(), 'tasks.claim', {
        ...auth,
        senderAddress: 'other@host-a',
      }),
    ).not.toBe(first);
    expect(await makeResolver().resolveSession(caller(), 'tasks.claim', auth)).toBe(first);
    expect(() => cleoRpcSessionId(caller(), { senderKeyId: 'key-a' })).toThrow(TypeError);
  });

  it('passes the verified transport identity into session resolution', async () => {
    const { handler } = fakeGateway();
    const seen: CleoRpcAuth[] = [];
    const auth = { senderKeyId: KID, senderAddress: NEXUS };
    const result = await rpcHandler(handler, {
      resolveSession: (_caller, _op, received) => {
        seen.push(received);
        return 'ses-remote';
      },
      isSessionLive: () => true,
    }).handle(
      request({
        gateway: 'mutate',
        operation: 'claim',
        params: { taskId: 'T1' },
        idempotency_key: 'k',
      }),
      auth,
    );
    expect(result.status).toBe('ok');
    expect(seen).toEqual([auth]);
  });

  it("does not replay one verified sender's mutation for another sender", async () => {
    const { handler, calls } = fakeGateway();
    const rpc = rpcHandler(handler, {
      allowedSenderKeyIds: [KID, 'key-b'],
      resolveSession: () => 'ses-remote',
      isSessionLive: () => true,
    });
    const req = () =>
      request({
        gateway: 'mutate',
        operation: 'claim',
        params: { taskId: 'T1' },
        idempotency_key: 'shared-key',
      });
    expect((await rpc.handle(req(), { senderKeyId: KID, senderAddress: NEXUS })).status).toBe('ok');
    expect(
      (await rpc.handle(req(), { senderKeyId: 'key-b', senderAddress: 'agent@host-b' })).status,
    ).toBe('ok');
    const replay = await rpc.handle(req(), { senderKeyId: 'key-b', senderAddress: 'agent@host-b' });
    expect(replay).toMatchObject({ status: 'ok', replayed: true });
    expect(calls).toHaveLength(2);
  });

  it('does not collide verified identities whose fields contain slashes', () => {
    const first = caller({ agent_label: 'v/w' });
    const second = caller({ agent_label: 'w' });
    expect(cleoRpcCallerKey(first, { senderKeyId: 'key', senderAddress: 'u@h' })).not.toBe(
      cleoRpcCallerKey(second, { senderKeyId: 'key', senderAddress: 'u@h/v' }),
    );
  });

  it('a failing createSession throws, so the handler fails closed (session-unbound)', async () => {
    const r = createCleoRpcSessionResolver({
      createSession: async () => {
        throw new Error('db locked');
      },
    });
    const { handler, calls } = fakeGateway();
    const res = await rpcHandler(handler, {
      resolveSession: (c, op) => r.resolveSession(c, op),
      isSessionLive: () => true,
    }).handle(
      request({
        gateway: 'mutate',
        operation: 'claim',
        params: { taskId: 'T1' },
        idempotency_key: 'k',
      }),
      { senderKeyId: KID },
    );
    expect(res).toMatchObject({ status: 'refused', reason: 'session-unbound' });
    expect(calls).toHaveLength(0);
  });
});

describe('agentmbx/core adapter', () => {
  const row = (over: Partial<AgentMbxRpcMessageRow> = {}, meta: Record<string, unknown> = {}) => ({
    id: 'm1',
    body: '{}',
    trust: 'verified',
    thread: 't1',
    envelope: JSON.stringify({
      from: NEXUS,
      meta: { sender_verification: 'cloud-delegated', signer_fp: KID, ...meta },
    }),
    ...over,
  });

  it.each([
    ['verified cloud-delegated', row(), KID],
    ['local trust', row({ trust: 'local' }), null],
    ['legacy trust', row({ trust: 'legacy' }), null],
    ['leased (not cloud-delegated)', row({}, { sender_verification: 'leased' }), null],
    ['no signer_fp', row({}, { signer_fp: undefined }), null],
    ['padded signer_fp', row({}, { signer_fp: ' ' + KID }), null],
    ['bad envelope JSON', row({ envelope: '{' }), null],
  ])('verifiedCloudSignerKeyId: %s', (_n, r, want) => {
    expect(verifiedCloudSignerKeyId(r)).toBe(want);
  });

  function coreDouble(ackResult: {
    acked: string[];
    failed: { id: string; code: string; message: string }[];
  }) {
    const sent: unknown[] = [];
    const mbx: AgentMbxRpcCoreMailbox = {
      inbox: () => [
        { id: 'm1', from: NEXUS, subject: 'cleo-rpc/v1 tasks.show', kind: 'request', thread: 't1' },
      ],
      read: () => ({ message: row() }),
      send: (input) => {
        sent.push(input);
        return { id: 'r1' };
      },
      ack: () => ackResult,
    };
    return { mbx, sent };
  }

  it('maps list / open / reply / ack onto the core mailbox', async () => {
    const { mbx, sent } = coreDouble({ acked: ['m1'], failed: [] });
    const box = createAgentMbxCoreRpcMailbox(mbx);
    expect(await box.list({ limit: 5 })).toEqual([
      { id: 'm1', from: NEXUS, subject: 'cleo-rpc/v1 tasks.show', kind: 'request' },
    ]);
    expect(await box.open('m1')).toMatchObject({
      body: '{}',
      thread: 't1',
      senderKeyId: KID,
      senderAddress: null,
    });
    await box.reply({
      to: NEXUS,
      inReplyTo: 'm1',
      subject: 's',
      body: '{}',
      idempotencyKey: 'cleo-rpc-reply:' + 'x'.repeat(200),
    });
    expect(sent[0]).toMatchObject({ to: NEXUS, kind: 'reply', replyTo: 'm1' });
    expect((sent[0] as { idempotencyKey: string }).idempotencyKey).toHaveLength(100);
    await expect(box.ack('m1')).resolves.toBeUndefined();
  });

  it('an ack the core mailbox reports as failed throws (the listener retries it)', async () => {
    const { mbx } = coreDouble({
      acked: [],
      failed: [{ id: 'm1', code: 'STORE_BUSY', message: 'busy' }],
    });
    await expect(createAgentMbxCoreRpcMailbox(mbx).ack('m1')).rejects.toThrow(/STORE_BUSY/);
  });
});

// ---------------------------------------------------------------------------
// PR #3107 review fixes (B1, B2, N1, N2, N5)
// ---------------------------------------------------------------------------

/** A real Ed25519 relay key, published the way cleo-nexus relayKeySet does. */
function relayKey(kidPrefix = 'nx') {
  const { publicKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x as string;
  const raw = Buffer.from(x, 'base64url');
  const fp = nexusSignerFingerprint(raw);
  return {
    x,
    kid: kidPrefix + '-' + fp,
    nexusFp: fp,
    sigKey: agentMbxKeyFingerprint(raw),
    jwk: {
      kid: kidPrefix + '-' + fp,
      kty: 'OKP',
      crv: 'Ed25519',
      alg: 'EdDSA',
      use: 'sig',
      x,
      status: 'active',
    },
  };
}

/** A key-set fetch double: serves `keys`, or throws while `down` is set. */
function jwksFetch(keys: unknown[]) {
  const state = { down: false, calls: 0 };
  const fetch: NexusFetch = async () => {
    state.calls += 1;
    if (state.down) throw new Error('ECONNREFUSED');
    const text = JSON.stringify({ keys });
    return { ok: true, status: 200, text: async () => text };
  };
  return { fetch, state };
}

/** A stored agentmbx row exactly as a v3 envelope from Nexus arrives (no meta.signer_fp). */
function realRow(
  sigKey: string,
  over: Partial<AgentMbxRpcMessageRow> = {},
  env: Record<string, unknown> = {},
): AgentMbxRpcMessageRow {
  return {
    id: 'm1',
    body: JSON.stringify(request()),
    trust: 'verified',
    thread: 't1',
    envelope: JSON.stringify({
      v: 3,
      id: 'm1',
      ts: '2026-12-12T00:00:00.000Z',
      from: NEXUS,
      to: ['cleo-rpc@mac-mini'],
      thread: 't1',
      reply_to: null,
      kind: 'request',
      subject: 'cleo-rpc/v1 tasks.show',
      body: '',
      needs_reply: true,
      refs: [],
      meta: {
        mentions: [],
        directives: [],
        tags: [],
        task_refs: [],
        sender_verification: 'cloud-delegated',
      },
      authority: null,
      enc: null,
      sig: { alg: 'ed25519', host: 'nexus-acme', key: sigKey, value: 'c2lnbmF0dXJl' },
      ...env,
    }),
    ...over,
  };
}

/** An agentmbx/core mailbox double holding stored rows. */
function coreBox(rows: AgentMbxRpcMessageRow[], from = NEXUS) {
  const acked = new Set<string>();
  const sent: { to: string; replyTo?: string }[] = [];
  const mbx: AgentMbxRpcCoreMailbox = {
    inbox: () =>
      rows
        .filter((r) => !acked.has(r.id))
        .map((r) => ({ id: r.id, from, subject: 'cleo-rpc/v1 tasks.show', kind: 'request' })),
    read: (id) => {
      const message = rows.find((r) => r.id === id);
      if (!message) throw new Error('no such message');
      return { message };
    },
    send: (input) => {
      sent.push(input);
      return { id: 'reply-' + (input.replyTo ?? '') };
    },
    ack: (ids) => {
      for (const id of ids) acked.add(id);
      return { acked: ids, failed: [] };
    },
  };
  return { mbx, acked, sent };
}

describe('B1: sender auth from real AgentMBX envelopes', () => {
  const key = relayKey();

  it('agentMbxKeyFingerprint matches the agentmbx format (16 hex, grouped by 4)', () => {
    expect(key.sigKey).toMatch(/^[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}$/);
    expect(key.nexusFp).toMatch(/^[A-Za-z0-9_-]{16}$/);
  });

  it.each([
    [
      'real verified envelope (sig.key, cloud-delegated, no meta.signer_fp)',
      realRow(key.sigKey),
      key.sigKey,
    ],
    [
      'no sender_verification (agentmbx main today)',
      realRow(key.sigKey, {}, { meta: { mentions: [] } }),
      key.sigKey,
    ],
    [
      'sig present: a sender-asserted meta.signer_fp is ignored',
      realRow(
        key.sigKey,
        {},
        { meta: { sender_verification: 'cloud-delegated', signer_fp: key.kid } },
      ),
      key.sigKey,
    ],
    ['local trust', realRow(key.sigKey, { trust: 'local' }), null],
    ['legacy trust', realRow(key.sigKey, { trust: 'legacy' }), null],
    [
      'unverified sender',
      realRow(key.sigKey, {}, { meta: { sender_verification: 'unverified' } }),
      null,
    ],
    [
      'leased sender with verified host and address binding',
      realRow(key.sigKey, {}, { meta: { sender_verification: 'leased' } }),
      key.sigKey,
    ],
    [
      'sig.host is not the from host',
      realRow(key.sigKey, {}, { from: 'cleo-rpc@evil-host' }),
      null,
    ],
    [
      'non-ed25519 sig',
      realRow(
        key.sigKey,
        {},
        { sig: { alg: 'rsa', host: 'nexus-acme', key: key.sigKey, value: 'x' } },
      ),
      null,
    ],
    [
      'sig without value',
      realRow(key.sigKey, {}, { sig: { alg: 'ed25519', host: 'nexus-acme', key: key.sigKey } }),
      null,
    ],
  ])('verifiedCloudSignerKeyId: %s', (_n, r, want) => {
    expect(verifiedCloudSignerKeyId(r)).toBe(want);
  });

  it('reports the signing host and source', () => {
    expect(verifiedCloudSigner(realRow(key.sigKey))).toEqual({
      keyId: key.sigKey,
      host: 'nexus-acme',
      source: 'sig.key',
      address: NEXUS,
    });
  });

  it('getSenderKeyIds derives kid, Nexus fp and AgentMBX fp from each published x', async () => {
    const { fetch } = jwksFetch([key.jwk]);
    const nexus = createNexusCleoRpcVerifiers({ nexusApiUrl: 'https://api.cleocode.dev', fetch });
    expect(await nexus.getSenderKeyIds()).toEqual([key.kid, key.nexusFp, key.sigKey]);
    // Back-compat: the grant/ticket kid list is unchanged.
    expect(await nexus.getAllowedSenderKeyIds()).toEqual([key.kid]);
  });

  it('end to end: a real envelope signed by the published relay key is replied; a wrong key is dropped', async () => {
    const other = relayKey();
    const { fetch } = jwksFetch([key.jwk]);
    const nexus = createNexusCleoRpcVerifiers({ nexusApiUrl: 'https://api.cleocode.dev', fetch });
    const { handler, calls } = fakeGateway();
    const good = realRow(key.sigKey, { id: 'good' });
    const bad = realRow(other.sigKey, {
      id: 'bad',
      body: JSON.stringify(request({ rpc_id: 'rpc-bad' })),
    });
    const box = coreBox([good, bad]);
    const stats = await startCleoRpcHostListener({
      mailbox: createAgentMbxCoreRpcMailbox(box.mbx),
      handler: rpcHandler(handler, { allowedSenderKeyIds: () => nexus.getSenderKeyIds() }),
      expectedSender: NEXUS,
      concurrency: 1,
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    expect(stats).toMatchObject({ replied: 1, dropped: 1, deferred: 0 });
    expect(calls).toHaveLength(1);
    expect(box.sent).toHaveLength(1);
    expect(box.sent[0]).toMatchObject({ to: NEXUS, replyTo: 'good' });
    expect([...box.acked].sort()).toEqual(['bad', 'good']);
  });
});

describe('B2: a key-set outage never acks and drops real requests', () => {
  const key = relayKey();

  it('JWKS fetch fails -> mail stays unacked, no reply, listener backs off', async () => {
    const { fetch, state } = jwksFetch([key.jwk]);
    state.down = true;
    let t = 0;
    const nexus = createNexusCleoRpcVerifiers({
      nexusApiUrl: 'https://api.cleocode.dev',
      fetch,
      now: () => t,
      minRefreshIntervalMs: 0,
    });
    const { handler, calls } = fakeGateway();
    const box = coreBox([realRow(key.sigKey, { id: 'a' }), realRow(key.sigKey, { id: 'b' })]);
    const sleeps: number[] = [];
    const logs: CleoRpcListenerLogRecord[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: createAgentMbxCoreRpcMailbox(box.mbx),
      handler: rpcHandler(handler, { allowedSenderKeyIds: () => nexus.getSenderKeyIds() }),
      pollIntervalMs: 100,
      maxBackoffMs: 1000,
      concurrency: 1,
      maxPolls: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      log: (r) => logs.push(r),
    }).done;
    expect(calls).toHaveLength(0);
    expect(box.sent).toHaveLength(0);
    expect(box.acked.size).toBe(0);
    // One deferral per poll: the rest of the batch waits for the keys.
    expect(stats).toMatchObject({ deferred: 3, dropped: 0, replied: 0, stalledBatches: 2 });
    expect(sleeps).toEqual([100, 200]);
    expect(logs.some((l) => l.event === 'rpc.key-source-unavailable')).toBe(true);
    expect(logs.some((l) => l.event === 'rpc.dropped')).toBe(false);

    // Keys come back: the same mail is now served.
    state.down = false;
    const after = await startCleoRpcHostListener({
      mailbox: createAgentMbxCoreRpcMailbox(box.mbx),
      handler: rpcHandler(handler, { allowedSenderKeyIds: () => nexus.getSenderKeyIds() }),
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    expect(after.replied).toBe(2);
    expect(box.acked.size).toBe(2);
  });

  it('JWKS loaded, signer key not authorized -> acked and dropped, no reply', async () => {
    const stranger = relayKey();
    const { fetch } = jwksFetch([key.jwk]);
    const nexus = createNexusCleoRpcVerifiers({ nexusApiUrl: 'https://api.cleocode.dev', fetch });
    const { handler, calls } = fakeGateway();
    const box = coreBox([realRow(stranger.sigKey, { id: 'x' })]);
    const stats = await startCleoRpcHostListener({
      mailbox: createAgentMbxCoreRpcMailbox(box.mbx),
      handler: rpcHandler(handler, { allowedSenderKeyIds: () => nexus.getSenderKeyIds() }),
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    expect(stats).toMatchObject({ dropped: 1, deferred: 0, replied: 0 });
    expect(calls).toHaveLength(0);
    expect(box.sent).toHaveLength(0);
    expect(box.acked.has('x')).toBe(true);
  });

  it('the handler re-throws the outage from a grant verifier too (nothing consumed)', async () => {
    const { handler, calls } = fakeGateway();
    const h = rpcHandler(handler, {
      verifyMutationGrant: async () => {
        throw new CleoRpcKeySourceUnavailableError();
      },
    });
    await expect(
      h.handle(
        request({
          gateway: 'mutate',
          operation: 'add',
          params: { title: 'x' },
          idempotency_key: 'idem-1',
          caller: caller({
            owner_certified: false,
            mutation_grant: {
              grant_id: 'g1',
              expires_at: new Date(Date.now() + 60_000).toISOString(),
              signature: 'a.b.c',
            },
          }),
        }),
        { senderKeyId: KID },
      ),
    ).rejects.toBeInstanceOf(CleoRpcKeySourceUnavailableError);
    expect(calls).toHaveLength(0);
  });
});

describe('N1: the expected sender is bound to the org slug', () => {
  it('cleoRpcNexusSenderFor lowercases and validates', () => {
    expect(cleoRpcNexusSenderFor(' My-Org ')).toBe('cleo-rpc@nexus-my-org');
    expect(() => cleoRpcNexusSenderFor('bad slug')).toThrow(TypeError);
  });

  it('mail from cleo-rpc@nexus-other-org is never opened when listening for my-org', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const foreign = m.add(request({ rpc_id: 'rpc-foreign' }), { from: 'cleo-rpc@nexus-other-org' });
    const mine = m.add(request(), { from: 'cleo-rpc@nexus-my-org' });
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      expectedSender: cleoRpcNexusSenderFor('my-org'),
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    expect(m.log).not.toContain('open:' + foreign);
    expect(m.log).not.toContain('ack:' + foreign);
    expect(m.log).toContain('ack:' + mine);
    expect(stats).toMatchObject({ replied: 1, skipped: 1 });
    expect(calls).toHaveLength(1);
  });

  it('refuses an expectedSender that is not a Nexus sender address', () => {
    expect(() =>
      startCleoRpcHostListener({
        mailbox: memMailbox().mailbox,
        handler: rpcHandler(fakeGateway().handler),
        expectedSender: 'mallory@laptop',
      }),
    ).toThrow(/expectedSender/);
  });
});

describe('N2: a full batch that makes no progress backs off instead of spinning', () => {
  it('every row fails its reply -> exponential backoff, capped', async () => {
    const m = memMailbox();
    const { handler } = fakeGateway();
    m.add(request({ rpc_id: 'rpc-a' }));
    m.add(request({ rpc_id: 'rpc-b' }));
    m.fail.reply = 1000;
    const sleeps: number[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      batchSize: 2,
      pollIntervalMs: 100,
      maxBackoffMs: 300,
      maxPolls: 5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }).done;
    expect(sleeps).toEqual([100, 200, 300, 300]);
    expect(stats.stalledBatches).toBe(4);
    expect(stats.replied).toBe(0);
  });

  it('a full batch that made progress still polls again at once', async () => {
    const m = memMailbox();
    const { handler } = fakeGateway();
    for (let i = 0; i < 4; i++) m.add(request({ rpc_id: 'rpc-' + i }));
    const sleeps: number[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(handler),
      batchSize: 2,
      pollIntervalMs: 100,
      maxPolls: 4,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }).done;
    expect(stats.replied).toBe(4);
    // Two full batches with progress: no sleep between them.
    expect(sleeps).toEqual([100]);
  });
});

describe('N5: abort stops drain between queued rows', () => {
  it('rows queued behind the in-flight one are not started after an abort', async () => {
    const m = memMailbox();
    const ac = new AbortController();
    const calls: DispatchRequest[] = [];
    const gateway: GatewayHandler = {
      async handle(req) {
        calls.push(req);
        ac.abort();
        return fakeGateway().handler.handle(req);
      },
    };
    const ids = [0, 1, 2].map((i) => m.add(request({ rpc_id: 'rpc-' + i })));
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(gateway),
      signal: ac.signal,
      concurrency: 1,
      sleep: noSleep,
    }).done;
    expect(calls).toHaveLength(1);
    expect(stats.replied).toBe(1);
    expect(m.log).not.toContain('open:' + ids[1]);
    expect(m.log).not.toContain('open:' + ids[2]);
    expect(m.rows.filter((r) => !r.acked)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// G11: a Nexus relay key bound to an org is trusted only for that org
// ---------------------------------------------------------------------------

describe('G11 org-bound Nexus relay keys', () => {
  const shared = relayKey('shared');
  const acme = relayKey('acme');
  const other = relayKey('other');
  const bound = (k: ReturnType<typeof relayKey>, org_id: string, org_slug?: string) => ({
    ...k.jwk,
    org_id,
    ...(org_slug ? { org_slug } : {}),
  });
  const keys = [shared.jwk, bound(acme, 'org-a', 'acme'), bound(other, 'org-b', 'other')];
  const verifiers = () =>
    createNexusCleoRpcVerifiers({
      nexusApiUrl: 'https://api.cleocode.dev',
      fetch: jwksFetch(keys).fetch,
    });

  it('parses org_id / org_slug; absent org_id is the shared key; malformed binds to nobody', () => {
    const m = parseNexusRelayKeyBindings({
      keys: [
        { kid: 'a' },
        { kid: 'b', org_id: 'org-a', org_slug: 'acme' },
        { kid: 'c', org_id: 7 },
        { kid: 'd', org_id: 'org-a', org_slug: 'Not A Slug!' },
        { kid: 'e', org_id: '*' },
        { kid: 'e', org_id: 'org-a' },
      ],
    });
    expect(m.get('a')).toEqual({ orgId: NEXUS_KEY_ANY_ORG });
    expect(m.get('b')).toEqual({ orgId: 'org-a', orgSlug: 'acme' });
    expect(m.get('c')).toEqual({ orgId: '' });
    expect(m.get('d')).toEqual({ orgId: '' });
    expect(m.get('e')).toEqual({ orgId: '' }); // a duplicated kid is ambiguous
    expect(nexusKeyBoundToOrg(m.get('a'), 'org-a')).toBe(true);
    expect(nexusKeyBoundToOrg(m.get('b'), 'org-a')).toBe(true);
    expect(nexusKeyBoundToOrg(m.get('b'), 'org-b')).toBe(false);
    expect(nexusKeyBoundToOrg(m.get('c'), 'org-a')).toBe(false);
    expect(nexusKeyBoundToOrg(undefined, 'org-a')).toBe(false);
  });

  it('getSenderKeyIds(org) lists shared + that org keys only; without an org it lists all (back-compat)', async () => {
    const v = verifiers();
    const a = await v.getSenderKeyIds({ orgId: 'org-a' });
    expect(a).toEqual(expect.arrayContaining([shared.sigKey, acme.sigKey]));
    expect(a).not.toContain(other.sigKey);
    const b = await v.getSenderKeyIds({ orgId: 'org-b' });
    expect(b).toContain(other.sigKey);
    expect(b).not.toContain(acme.sigKey);
    expect(await v.getSenderKeyIds()).toEqual(expect.arrayContaining([acme.sigKey, other.sigKey]));
    expect(await v.getSenderKeyIds({ orgId: 'org-zzz' })).toEqual([
      shared.kid,
      shared.nexusFp,
      shared.sigKey,
    ]);
  });

  it('getSenderKeyBinding resolves a kid, Nexus fp or AgentMBX fp; unknown is null', async () => {
    const v = verifiers();
    for (const id of [acme.kid, acme.nexusFp, acme.sigKey]) {
      expect(await v.getSenderKeyBinding(id)).toEqual({ orgId: 'org-a', orgSlug: 'acme' });
    }
    expect(await v.getSenderKeyBinding(shared.sigKey)).toEqual({ orgId: NEXUS_KEY_ANY_ORG });
    expect(await v.getSenderKeyBinding('nope')).toBeNull();
  });

  const sigRow = (k: ReturnType<typeof relayKey>, host: string, id = 'm1') =>
    realRow(
      k.sigKey,
      { id },
      { id, from: 'cleo-rpc@' + host, sig: { alg: 'ed25519', host, key: k.sigKey, value: 'c2ln' } },
    );
  // org-b key with no slug: only its org differs from the host this test serves.
  const otherNoSlug = relayKey('other-noslug');
  const keysIso = [shared.jwk, bound(acme, 'org-a', 'acme'), bound(otherNoSlug, 'org-b')];
  const verifiersIso = () =>
    createNexusCleoRpcVerifiers({
      nexusApiUrl: 'https://api.cleocode.dev',
      fetch: jwksFetch(keysIso).fetch,
    });

  it('verifiedCloudSigner org check: a key bound to another org is refused when nothing else is wrong', async () => {
    const v = verifiersIso();
    const row = sigRow(otherNoSlug, 'nexus-acme'); // from and sig.host agree, so the pre-G11 checks pass
    expect(verifiedCloudSigner(row)).toMatchObject({
      keyId: otherNoSlug.sigKey,
      host: 'nexus-acme',
    });
    const keyBinding = await v.getSenderKeyBinding(otherNoSlug.sigKey);
    expect(verifiedCloudSigner(row, { expectedOrgId: 'org-a', keyBinding })).toBeNull();
    // Control: the same row for the key's own org is accepted, so the org is the only reason above.
    expect(verifiedCloudSigner(row, { expectedOrgId: 'org-b', keyBinding })).toMatchObject({
      keyId: otherNoSlug.sigKey,
    });
  });

  it('verifiedCloudSigner slug-host check: a per-org key signing as another host is refused when nothing else is wrong', async () => {
    const v = verifiersIso();
    const keyBinding = await v.getSenderKeyBinding(acme.sigKey);
    expect(keyBinding).toEqual({ orgId: 'org-a', orgSlug: 'acme' });
    const evil = sigRow(acme, 'nexus-evil'); // from and sig.host agree, org matches
    expect(verifiedCloudSigner(evil)).not.toBeNull();
    expect(verifiedCloudSigner(evil, { expectedOrgId: 'org-a', keyBinding })).toBeNull();
    // Control: the key's own host is accepted.
    expect(
      verifiedCloudSigner(sigRow(acme, 'nexus-acme'), { expectedOrgId: 'org-a', keyBinding }),
    ).toMatchObject({ host: 'nexus-acme' });
  });

  it('verifiedCloudSigner: the shared key is ok for any org and host; an unpublished key (null binding) is refused', async () => {
    const v = verifiersIso();
    const keyBinding = await v.getSenderKeyBinding(shared.sigKey);
    for (const org of ['org-a', 'org-zzz']) {
      expect(
        verifiedCloudSigner(sigRow(shared, 'nexus-anything'), { expectedOrgId: org, keyBinding }),
      ).toMatchObject({ keyId: shared.sigKey });
    }
    expect(
      verifiedCloudSigner(sigRow(shared, 'nexus-acme'), {
        expectedOrgId: 'org-a',
        keyBinding: null,
      }),
    ).toBeNull();
  });

  it('getSenderKeyIds(org) alone refuses the org-b key (the listener accepts what the list holds)', async () => {
    const v = verifiersIso();
    expect(await v.getSenderKeyIds()).toContain(otherNoSlug.sigKey); // unfiltered holds it
    expect(await v.getSenderKeyIds({ orgId: 'org-a' })).not.toContain(otherNoSlug.sigKey);
  });

  it('policy.senderKeyIdOf is the live check: it refuses the org-b row, keeps shared and org-a rows', async () => {
    const policy = createNexusOrgSenderPolicy(verifiersIso(), { orgId: 'org-a' });
    expect(await policy.senderKeyIdOf(sigRow(otherNoSlug, 'nexus-acme'))).toBeNull();
    expect(await policy.senderKeyIdOf(sigRow(acme, 'nexus-acme'))).toBe(acme.sigKey);
    expect(await policy.senderKeyIdOf(sigRow(shared, 'nexus-acme'))).toBe(shared.sigKey);
    expect(await policy.senderKeyIdOf(sigRow(acme, 'nexus-evil'))).toBeNull(); // slug host
    expect(await policy.senderKeyIdOf(realRow('not-published-fp'))).toBeNull();
  });

  it('pins honour the org filter: a pinned key published for another org is refused; an unpublished pin is trusted; the list is the pins', async () => {
    const stranger = relayKey('stranger');
    const policy = createNexusOrgSenderPolicy(verifiersIso(), {
      orgId: 'org-a',
      pins: [otherNoSlug.sigKey, acme.sigKey, stranger.sigKey],
    });
    expect(await policy.allowedSenderKeyIds()).toEqual([
      otherNoSlug.sigKey,
      acme.sigKey,
      stranger.sigKey,
    ]);
    expect(await policy.senderKeyIdOf(sigRow(otherNoSlug, 'nexus-acme'))).toBeNull();
    expect(await policy.keyIdForOrg(otherNoSlug.sigKey)).toBeNull();
    expect(await policy.senderKeyIdOf(sigRow(acme, 'nexus-acme'))).toBe(acme.sigKey);
    expect(await policy.senderKeyIdOf(sigRow(stranger, 'nexus-acme'))).toBe(stranger.sigKey);
    expect(await policy.keyIdForOrg(stranger.sigKey)).toBe(stranger.sigKey);
    // An unpinned unpublished key is still refused.
    expect(await policy.senderKeyIdOf(sigRow(relayKey('x'), 'nexus-acme'))).toBeNull();
  });

  it('a key-set outage while checking a pin throws (the mail is retried), it does not trust the pin unchecked', async () => {
    const f = jwksFetch(keysIso);
    const v = createNexusCleoRpcVerifiers({
      nexusApiUrl: 'https://api.cleocode.dev',
      fetch: f.fetch,
    });
    f.state.down = true;
    const policy = createNexusOrgSenderPolicy(v, { orgId: 'org-a', pins: [acme.sigKey] });
    await expect(policy.senderKeyIdOf(sigRow(acme, 'nexus-acme'))).rejects.toThrow();
  });

  const runListener = async (
    rows: AgentMbxRpcMessageRow[],
    o: { mailboxCheck: boolean; filteredList: boolean },
  ) => {
    const v = verifiersIso();
    const policy = createNexusOrgSenderPolicy(v, { orgId: 'org-a' });
    const { handler } = fakeGateway();
    const box = coreBox(rows);
    const stats = await startCleoRpcHostListener({
      mailbox: createAgentMbxCoreRpcMailbox(
        box.mbx,
        o.mailboxCheck ? { senderKeyIdOf: policy.senderKeyIdOf } : {},
      ),
      handler: rpcHandler(handler, {
        allowedSenderKeyIds: o.filteredList
          ? policy.allowedSenderKeyIds
          : () => v.getSenderKeyIds(),
      }),
      expectedSender: NEXUS,
      concurrency: 1,
      maxPolls: 1,
      sleep: noSleep,
    }).done;
    return { stats, replied: box.sent.map((s) => s.replyTo).sort() };
  };
  const e2eRows = () => [
    sigRow(acme, 'nexus-acme', 'acme'),
    sigRow(otherNoSlug, 'nexus-acme', 'other'),
    sigRow(shared, 'nexus-acme', 'shared'),
  ];

  it('end to end, mailbox check only: the unfiltered key list holds the org-b key, so only the live check drops it', async () => {
    const { stats, replied } = await runListener(e2eRows(), {
      mailboxCheck: true,
      filteredList: false,
    });
    expect(stats).toMatchObject({ replied: 2, dropped: 1 });
    expect(replied).toEqual(['acme', 'shared']);
  });

  it('end to end, key-list filter only: without the live check, the org-filtered list alone drops the org-b key', async () => {
    const { stats, replied } = await runListener(e2eRows(), {
      mailboxCheck: false,
      filteredList: true,
    });
    expect(stats).toMatchObject({ replied: 2, dropped: 1 });
    expect(replied).toEqual(['acme', 'shared']);
  });

  it('end to end, neither: the org-b key is replied (this is the hole G11 closes)', async () => {
    const { stats } = await runListener(e2eRows(), { mailboxCheck: false, filteredList: false });
    expect(stats).toMatchObject({ replied: 3, dropped: 0 });
  });
});

describe('T16805: newest first, old requests closed, no call during a pause', () => {
  const NOW = Date.parse('2027-01-02T04:00:00.000Z');
  const SECOND = 1000;
  const sent = (secondsAgo: number) => ({ sentAt: NOW - secondsAgo * SECOND });
  const write = (rpc_id: string) =>
    request({
      rpc_id,
      gateway: 'mutate',
      operation: 'add',
      params: { title: 'x' },
      idempotency_key: 'k-' + rpc_id,
    });
  const run = async (
    m: ReturnType<typeof memMailbox>,
    gateway: GatewayHandler,
    over: Partial<Parameters<typeof startCleoRpcHostListener>[0]> = {},
  ) => {
    const logs: CleoRpcListenerLogRecord[] = [];
    const sleeps: number[] = [];
    const stats = await startCleoRpcHostListener({
      mailbox: m.mailbox,
      handler: rpcHandler(gateway),
      now: () => NOW,
      maxPolls: 1,
      concurrency: 1,
      log: (rec) => logs.push(rec),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      ...over,
    }).done;
    return { stats, logs, sleeps };
  };

  it('answers the newest request first and closes those nobody waits for, with one line a poll', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const old = Array.from({ length: 30 }, (_, i) => m.add(request(), sent(5 * 86_400 + i)));
    const earlier = m.add(request({ rpc_id: 'earlier' }), sent(40));
    const newest = m.add(request({ rpc_id: 'newest' }), sent(2));
    // This mailbox hands out 20 rows at a time, the oldest first.
    const { stats, logs, sleeps } = await run(m, handler, { maxPolls: 2 });
    expect(sleeps).toEqual([]);
    expect(m.replies.map((r) => r.inReplyTo)).toEqual([newest, earlier]);
    expect(calls).toHaveLength(2);
    expect(stats).toMatchObject({ replied: 2, expired: 30 });
    for (const id of old) expect(m.log).not.toContain('open:' + id);
    expect(m.rows.every((r) => r.acked)).toBe(true);
    expect(logs.filter((l) => l.event === 'listener.backlog')).toEqual([
      { level: 'info', event: 'listener.backlog', waiting: 0, undelivered: 0, expired: 20 },
      { level: 'info', event: 'listener.backlog', waiting: 0, undelivered: 0, expired: 10 },
    ]);
  });

  it('never runs a write late, though a read of that age is still answered', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const late = m.add(write('late'), sent(61));
    m.add(request({ rpc_id: 'read' }), sent(61));
    m.add(write('no-time'), { sentAt: undefined });
    const { stats } = await run(m, handler);
    expect(calls.map((c) => c.gateway)).toEqual(['query']);
    expect(stats).toMatchObject({ replied: 1, expired: 2 });
    expect(m.rows.find((r) => r.header.id === late)?.acked).toBe(true);
  });

  it('never runs a write whose turn came only after a pause', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    let clock = NOW;
    m.add(request({ rpc_id: 'first' }), sent(1));
    m.add(write('second'), sent(2));
    m.fail.reply = 1;
    m.fail.replyWith = new CleoRpcMailboxPausedError(90 * SECOND);
    const { stats } = await run(m, handler, {
      now: () => clock,
      maxPolls: 2,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(calls.map((c) => c.gateway)).toEqual(['query']);
    expect(stats).toMatchObject({ replied: 1, expired: 1 });
  });

  it('runs a tool once and sends its kept answer until it is delivered', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    // The handler forgets at once, so only the kept answer can prevent a second run.
    const id = m.add(write('w'), sent(1));
    m.fail.reply = 3;
    const { stats } = await run(m, handler, {
      handler: rpcHandler(handler, { idempotencyTtlMs: 0 }),
      maxPolls: 4,
    });
    expect(calls).toHaveLength(1);
    expect(m.log.filter((l) => l === 'reply:' + id)).toHaveLength(4);
    expect(stats).toMatchObject({ replied: 1, replyFailures: 3 });
  });

  it('stops everything during a pause and sleeps exactly as long as told', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    for (let i = 0; i < 5; i++) m.add(request({ rpc_id: 'r' + i }), sent(i));
    m.fail.reply = 1;
    m.fail.replyWith = new CleoRpcMailboxPausedError(60 * SECOND);
    const { stats, sleeps, logs } = await run(m, handler, { maxPolls: 2 });
    expect(sleeps).toEqual([60 * SECOND]);
    expect(stats).toMatchObject({ replied: 5, replyFailures: 1, stalledBatches: 0 });
    expect(calls).toHaveLength(5);
    expect(logs).toContainEqual({
      level: 'info',
      event: 'listener.backlog',
      waiting: 4,
      undelivered: 1,
      expired: 0,
    });
    // A refused poll waits as told, too, and not by the doubling backoff.
    const p = memMailbox();
    const list = p.mailbox.list.bind(p.mailbox);
    let polls = 0;
    p.mailbox.list = async (o) => {
      if (++polls <= 2) throw new CleoRpcMailboxPausedError(7 * SECOND);
      return list(o);
    };
    expect((await run(p, handler, { maxPolls: 3 })).sleeps).toEqual([7 * SECOND, 7 * SECOND]);
  });

  it('rests after a full batch in which some replies failed', async () => {
    const m = memMailbox();
    const { handler } = fakeGateway();
    for (let i = 0; i < 6; i++) m.add(request({ rpc_id: 'r' + i }), sent(i));
    m.fail.reply = 1;
    const { sleeps, stats } = await run(m, handler, { batchSize: 3, maxPolls: 3, pollMs: 2000 });
    expect(sleeps).toEqual([2000]);
    expect(stats.replied).toBe(6);
  });

  it('reaches a new request behind more than one page that cannot be answered', async () => {
    const { handler, calls } = fakeGateway();
    const rows = Array.from({ length: 25 }, (_, i) => ({ id: 'stuck' + i, ts: NOW - 30_000 + i }));
    rows.push({ id: 'new', ts: NOW - 1000 });
    const answered: string[] = [];
    // As agentmbx: a page of the oldest messages, or of the newest when asked.
    const core: AgentMbxRpcCoreMailbox = {
      inbox: (o = {}) => {
        const open = rows.filter((r) => !answered.includes(r.id));
        return (o.newest ? open.reverse() : open).slice(0, o.limit).map((r) => ({
          id: r.id,
          from: NEXUS,
          subject: 'cleo-rpc/v1 tasks.show',
          kind: 'request',
          thread: null,
          ts: new Date(r.ts).toISOString(),
        }));
      },
      read: (id) => {
        if (id.startsWith('stuck')) throw new Error('cannot be opened');
        return { message: realRow(KID, { id, body: JSON.stringify(request()) }) };
      },
      send: (input) => {
        answered.push(input.replyTo ?? '');
        return { id: 'r' };
      },
      ack: (ids) => ({ acked: [ids].flat(), failed: [] }),
    };
    const box = createAgentMbxCoreRpcMailbox(core);
    const { stats } = await run({ ...memMailbox(), mailbox: box }, handler);
    expect(answered).toEqual(['new']);
    expect(calls).toHaveLength(1);
    expect(stats.replied).toBe(1);
  });

  it('obeys a pause of more than an hour, and names it once', async () => {
    const m = memMailbox();
    const { handler } = fakeGateway();
    const list = m.mailbox.list.bind(m.mailbox);
    const day = 86_400 * SECOND;
    let polls = 0;
    m.mailbox.list = async (o) => {
      polls += 1;
      if (polls <= 2 || polls === 4) throw new CleoRpcMailboxPausedError(day);
      return list(o);
    };
    const { sleeps, logs } = await run(m, handler, { maxPolls: 5, pollMs: 2000 });
    expect(sleeps).toEqual([day, day, 2000, day]);
    // Twice for the first pause, once more after it was over.
    expect(logs.filter((l) => l.event === 'listener.long-pause')).toHaveLength(2);
  });

  it('never runs an expired request whose ack failed', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    const id = m.add(request(), sent(86_400));
    m.fail.ack = 1;
    const { stats } = await run(m, handler, { maxPolls: 2 });
    expect(calls).toHaveLength(0);
    expect(stats.expired).toBe(1);
    expect(m.log).not.toContain('open:' + id);
    expect(m.rows[0]?.acked).toBe(true);
  });

  it('checks the age of a write again when its turn comes after another write', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    let clock = NOW;
    m.add(write('slow'), sent(1));
    m.add(write('queued'), sent(2));
    const { stats } = await run(
      m,
      {
        async handle(req) {
          // The first write takes longer than the second may wait.
          clock += 90 * SECOND;
          return handler.handle(req);
        },
      },
      { now: () => clock, concurrency: 2 },
    );
    expect(calls).toHaveLength(1);
    expect(stats).toMatchObject({ replied: 1, expired: 1 });
  });

  it('keeps the answer of a write that ran, however long the relay refuses it', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    let clock = NOW;
    const id = m.add(write('ran'), sent(1));
    m.fail.reply = 3;
    const { stats, logs } = await run(m, handler, {
      now: () => clock,
      maxPolls: 4,
      sleep: async () => {
        clock += 86_400 * SECOND;
      },
    });
    expect(calls).toHaveLength(1);
    expect(m.replies.map((r) => r.inReplyTo)).toEqual([id]);
    expect(stats).toMatchObject({ replied: 1, expired: 0, replyFailures: 3 });
    expect(logs.filter((l) => l.event === 'listener.backlog')).toEqual([
      { level: 'info', event: 'listener.backlog', waiting: 0, undelivered: 1, expired: 0 },
      { level: 'info', event: 'listener.backlog', waiting: 0, undelivered: 0, expired: 0 },
    ]);
  });

  it('leaves a read without a time and task/v1 mail to their own rules', async () => {
    const m = memMailbox();
    const { handler, calls } = fakeGateway();
    m.add(request(), { sentAt: undefined });
    const task = m.add('{}', { subject: 'task/v1 open', ...sent(86_400) });
    const seen: unknown[] = [];
    await run(m, handler, {
      taskHandler: {
        handle: async (input) => {
          seen.push(input.body);
          return null;
        },
      },
    });
    expect(calls).toHaveLength(1);
    expect(seen).toEqual(['{}']);
    expect(m.log).toContain('open:' + task);
  });
});
