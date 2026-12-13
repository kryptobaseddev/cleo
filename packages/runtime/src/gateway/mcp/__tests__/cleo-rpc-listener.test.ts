/**
 * Host-side cleo-rpc/v1 listener loop tests (Unified MCP Hub Phase 1.7, T14849).
 *
 * Every test uses an in-memory mailbox double and a fake gateway: nothing here
 * opens ~/.agentmbx, a mbx.db or a real CLEO store.
 */

import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { describe, expect, it } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import {
  type CleoRpcCaller,
  type CleoRpcHandlerOptions,
  type CleoRpcRequest,
  type CleoRpcResponse,
  createCleoRpcHandler,
} from '../cleo-rpc.js';
import {
  type AgentMbxRpcCoreMailbox,
  type AgentMbxRpcMessageRow,
  createAgentMbxCoreRpcMailbox,
  verifiedCloudSignerKeyId,
} from '../cleo-rpc-agentmbx.js';
import {
  CLEO_RPC_NEXUS_SENDER,
  type CleoRpcInboxHeader,
  type CleoRpcListenerLogRecord,
  type CleoRpcListenerMailbox,
  type CleoRpcReplyInput,
  createCleoRpcSessionResolver,
  isCleoRpcRequestHeader,
  startCleoRpcHostListener,
} from '../cleo-rpc-listener.js';

const ORG = 'org-a';
const PROJ = 'proj-1';
const KID = 'nexus-relay-kid-1';
const NEXUS = 'cleo-rpc@nexus-acme';

function fakeGateway(delayMs = 0): {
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
        data: { call: calls.length },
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
  const fail = { list: 0, reply: 0, ack: 0, open: 0 };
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
      return { body: r.body, thread: 'th-' + id, senderKeyId: r.senderKeyId };
    },
    async reply(input) {
      log.push('reply:' + input.inReplyTo);
      if (fail.reply > 0) {
        fail.reply -= 1;
        throw new Error('send failed');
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
    expect(stats).toMatchObject({ replyFailures: 1, replied: 1 });
    // The first attempt never acked.
    const firstAck = m.log.indexOf('ack:' + id);
    const replies = m.log.map((l, i) => (l === 'reply:' + id ? i : -1)).filter((i) => i >= 0);
    expect(replies).toHaveLength(2);
    expect(firstAck).toBeGreaterThan(replies[1] ?? Infinity);
    // The mutation ran once; the retry replayed the cached result.
    expect(calls).toHaveLength(1);
    expect(parse(m.replies[0])).toMatchObject({ status: 'ok', replayed: true });
    expect(logs.some((l) => l.event === 'rpc.reply-failed')).toBe(true);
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
    expect(await box.open('m1')).toEqual({ body: '{}', thread: 't1', senderKeyId: KID });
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
