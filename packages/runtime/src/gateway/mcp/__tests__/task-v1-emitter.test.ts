import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import type { TaskV1ResultMessage } from '@cleocode/contracts/task-v1.js';
import type { AgentMbxCoreMailbox, MbxSendInput } from '@cleocode/core/orchestrate/agentmbx.js';
import { chooseAgentMbxModule } from '@cleocode/core/orchestrate/agentmbx-host';
import { TERMINAL_KEY_SOURCES } from '@cleocode/core/sessions/terminal-identity.js';
import { createTestDb } from '@cleocode/core/store/__tests__/test-db-helper.js';
import { getNativeTasksDb } from '@cleocode/core/store/sqlite.js';
import type {
  TaskV1Outbox,
  TaskV1OutboxEnqueueInput,
} from '@cleocode/core/store/task-v1-outbox.js';
import { createTaskV1Outbox } from '@cleocode/core/store/task-v1-outbox.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentMbxTaskModule, type TaskV1Codec, withoutTaskV1Projection } from '../task-v1.js';
import {
  configureLocalTaskV1Projection,
  createTaskV1ProjectionEmitter,
  createTaskV1ResultReporter,
  emitLocalTaskV1Projection,
  holderAddressOf,
} from '../task-v1-emitter.js';

const codec: TaskV1Codec = {
  envelopeId: () => null,
  readMeta: () => null,
  actor: () => {
    throw new Error('not used');
  },
  parseBody: () => null,
  subject: (task) => `task/v1 ${task.task} ${task.op} ${task.stage}`,
  checkIntentHorizon: () => null,
  idempotencyKey: (task) => `${task.task}-${task.op}-${task.stage}-${task.seq}`,
  envelopeKind: () => ({ kind: 'status', needs_reply: false }),
  buildMetadata: (input) => ({ task: { v: 'task/v1', ...input } }),
};

function request(operation = 'claim', over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    gateway: 'mutate',
    domain: 'tasks',
    operation,
    params: { taskId: 'T100' },
    source: 'cli',
    requestId: 'req-local-1',
    ...over,
  };
}

function response(req: DispatchRequest): DispatchResponse {
  return {
    meta: {
      gateway: req.gateway,
      domain: req.domain,
      operation: req.operation,
      timestamp: '2026-12-22T00:00:00.000Z',
      duration_ms: 1,
      source: req.source,
      requestId: req.requestId,
    },
    success: true,
    data: {
      taskId: 'T100',
      agentId: 'worker@host-a',
      claim: {
        agentId: 'worker@host-a',
        sessionId: 'ses-worker',
        leaseExpiresAt: '2099-01-01T00:00:00.000Z',
        epoch: 1,
      },
    },
  };
}

/** A successful claim by this holder. */
function claimedBy(agentId: string, req: DispatchRequest): DispatchResponse {
  return {
    ...response(req),
    data: {
      taskId: 'T100',
      agentId,
      claim: {
        agentId,
        sessionId: 'ses-worker',
        leaseExpiresAt: '2099-01-01T00:00:00.000Z',
        epoch: 1,
      },
    },
  };
}

/** Birth of this process as AgentMBX records it in a lease. */
function processBirth(store: DatabaseSync): string {
  if (process.platform === 'linux') {
    const row = store.prepare("SELECT pid_start FROM sessions WHERE session_id = 's-1'").get();
    return String(row?.pid_start);
  }
  const born = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
    env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
    encoding: 'utf8',
  });
  return `ps-utc:${born.trim().replace(/\s+/g, ' ')}`;
}

/** Make this process a command of one Claude Code conversation, or of none. */
function callFrom(conversation: string | undefined): void {
  for (const { envVar, kind } of TERMINAL_KEY_SOURCES)
    if (kind === 'provider') vi.stubEnv(envVar, undefined);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', conversation);
}

function fixture(sendWarning?: string, holderAddress?: (name: string) => Promise<string | null>) {
  const sent: MbxSendInput[] = [];
  const facts = new Map<string, TaskV1ResultMessage>();
  const receipts: string[] = [];
  const outbox: TaskV1Outbox = {
    enqueue: async (input: TaskV1OutboxEnqueueInput) => {
      const existing = facts.get(input.requestId);
      if (existing) {
        return {
          requestId: input.requestId,
          result: existing,
          sentMessageId: receipts.includes(input.requestId) ? 'mbx-1' : null,
        };
      }
      const result = input.resultForSeq(facts.size + 1);
      facts.set(input.requestId, result);
      return { requestId: input.requestId, result, sentMessageId: null };
    },
    markSent: async (requestId) => {
      receipts.push(requestId);
    },
    pending: async () => [],
  };
  const emit = createTaskV1ProjectionEmitter({
    codec,
    ...(holderAddress ? { holderAddress } : {}),
    taskAddress: (task) => `task:${task}`,
    projectRoot: '/work/shop',
    outbox,
    transport: {
      send: async (input) => {
        sent.push(input);
        return sendWarning
          ? { ok: false, warning: sendWarning }
          : { ok: true, value: { id: 'mbx-1', duplicate: false } };
      },
      inbox: async () => ({ ok: true, value: [] }),
    },
  });
  return { emit, sent, facts, receipts };
}

describe('task/v1 local projection emitter', () => {
  it('reports an actual result to its task group with a stable retry key', async () => {
    const sent: MbxSendInput[] = [];
    const report = createTaskV1ResultReporter({
      codec: {
        ...codec,
        idempotencyKey: (task) =>
          [task.project ?? '-', task.task, task.op, task.stage, task.seq].join(':'),
      },
      taskAddress: (task) => `task:${task}`,
      projectRoot: '/work/shop',
      transport: {
        send: async (input) => {
          sent.push(input);
          return { ok: true, value: { id: 'mbx-report', duplicate: false } };
        },
        inbox: async () => ({ ok: true, value: [] }),
      },
    });
    const result: TaskV1ResultMessage = {
      body: 'CLEO claim applied',
      subject: 'task/v1 T100 claim applied',
      kind: 'status',
      needsReply: false,
      idempotencyKey: 'task-v1:-:T100:claim:applied:1',
      metadata: {
        task: { v: 'task/v1', op: 'claim', stage: 'applied', task: 'T100', seq: 1 },
      },
    };
    await report(result);
    await report(result);
    await report({
      ...result,
      metadata: { task: { ...result.metadata.task, project: 'other-project' } },
    });
    expect(sent).toHaveLength(3);
    expect(sent.map((input) => input.idempotencyKey)).toEqual([
      'orchestrator:-:T100:claim:applied:1',
      'orchestrator:-:T100:claim:applied:1',
      'orchestrator:other-project:T100:claim:applied:1',
    ]);
    expect(sent[0]).toMatchObject({
      to: 'task:T100',
      project: '/work/shop',
      metadata: result.metadata,
    });
  });

  it('durably enqueues before sending and records acceptance once', async () => {
    const { emit, sent, facts, receipts } = fixture();
    const req = request();
    const res = response(req);
    await emit(req, res);
    await emit(req, res);
    expect(facts.size).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      project: '/work/shop',
      as: 'cleo-rpc',
      to: 'task:T100',
      idempotencyKey: 'T100-claim-applied-1',
      metadata: { task: { op: 'claim', stage: 'applied', seq: 1 } },
    });
    expect(receipts).toEqual(['req-local-1']);
  });

  it('deduplicates a caller-scoped idempotency key across request ids', async () => {
    const { emit, sent, facts, receipts } = fixture();
    const first = request('claim', {
      requestId: 'req-1',
      idempotencyKey: 'retry-1',
      sessionId: 'ses-remote',
      source: 'mcp',
    });
    const failure = (req: DispatchRequest): DispatchResponse => ({
      ...response(req),
      success: false,
      error: { code: 'E_TASK_CLAIMED', message: 'already claimed' },
    });
    await emit(first, failure(first));
    const retry = { ...first, requestId: 'req-2' };
    await emit(retry, failure(retry));
    expect(facts.size).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      idempotencyKey: 'T100-claim-refused-1',
      metadata: { task: { stage: 'refused', code: 'E_TASK_CLAIMED', seq: 1 } },
    });
    expect(receipts).toEqual(['mcp\0ses-remote\0retry-1']);

    const otherCaller = { ...first, requestId: 'req-3', sessionId: 'ses-other' };
    await emit(otherCaller, failure(otherCaller));
    expect(facts.size).toBe(2);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ idempotencyKey: 'T100-claim-refused-2' });
  });

  it('coalesces identical local refusals per minute without merging distinct failures', async () => {
    const { emit, sent, facts } = fixture();
    const failure = (
      req: DispatchRequest,
      code = 'E_TASK_CLAIMED',
      timestamp = '2026-12-22T00:00:00.000Z',
    ): DispatchResponse => {
      const base = response(req);
      return {
        ...base,
        meta: { ...base.meta, timestamp },
        success: false,
        error: { code, message: 'refused' },
      };
    };
    const first = request('claim', { requestId: 'local-1', sessionId: 'ses-local' });
    await emit(first, failure(first));
    await emit({ ...first, requestId: 'local-2' }, failure({ ...first, requestId: 'local-2' }));
    expect(facts.size).toBe(1);
    expect(sent).toHaveLength(1);

    const stale = { ...first, requestId: 'local-3' };
    await emit(stale, failure(stale, 'E_TASK_STALE'));
    expect(facts.size).toBe(2);
    expect(sent).toHaveLength(2);

    const nextMinute = { ...first, requestId: 'local-4' };
    await emit(nextMinute, failure(nextMinute, 'E_TASK_CLAIMED', '2026-12-22T00:01:00.000Z'));
    expect(facts.size).toBe(3);
    expect(sent.map((input) => input.idempotencyKey)).toEqual([
      'T100-claim-refused-1',
      'T100-claim-refused-2',
      'T100-claim-refused-3',
    ]);
  });

  it('suppresses inbound echo and unrelated operations', async () => {
    const { emit, sent, facts } = fixture();
    const req = request();
    await withoutTaskV1Projection(() => emit(req, response(req)));
    await emit(request('archive'), response(req));
    expect(sent).toHaveLength(0);
    expect(facts.size).toBe(0);
  });

  it.each([
    'agentmbx/core send failed: TASK_PROJECT_NO_MATCH: task:T100 has no unique live binding',
    'agentmbx/core send failed: NOT_FOUND: mailbox is not initialized at /h; run agentmbx setup',
  ])('is no failure when there is nobody to tell: %s', async (refusal) => {
    const { emit, facts, receipts } = fixture(refusal);
    const req = request();
    await emit(req, response(req));
    expect(facts.size).toBe(1);
    expect(receipts).toHaveLength(0);
  });

  it('keeps the durable fact pending when transport refuses it', async () => {
    const { emit, facts, receipts } = fixture('relay unavailable');
    const req = request();
    await expect(emit(req, response(req))).rejects.toThrow('relay unavailable');
    expect(facts.size).toBe(1);
    expect(receipts).toHaveLength(0);
  });

  it('refuses a bare holder identity before allocating a fact', async () => {
    const { emit, facts } = fixture();
    const req = request();
    await expect(emit(req, claimedBy('cleo-worker', req))).rejects.toThrow(
      'no verified name@host AgentMBX address',
    );
    expect(facts.size).toBe(0);
  });

  it('names a bare holder by the address AgentMBX gives, and asks for nobody else', async () => {
    const asked: string[] = [];
    const { emit, sent } = fixture(undefined, async (name) => {
      asked.push(name);
      return `${name}@host-b`;
    });
    const req = request();
    await emit(req, claimedBy('cleo-worker', req));
    await emit(req, claimedBy('cleo-worker', req));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.metadata?.task.holder).toEqual({
      agent: 'cleo-worker@host-b',
      session: 'ses-worker',
    });
    const full = request('claim', { requestId: 'req-2' });
    await emit(full, claimedBy('worker@host-a', full));
    expect(sent[1]?.metadata?.task.holder?.agent).toBe('worker@host-a');
    expect(asked).toEqual(['cleo-worker', 'cleo-worker']);
  });

  it.each([
    'rpc',
    'http',
    'mcp',
  ] as const)('gives no address of this computer to a bare name that came over %s', async (source) => {
    const asked: string[] = [];
    const { emit, facts } = fixture(undefined, async (name) => {
      asked.push(name);
      return `${name}@host-b`;
    });
    const req = { ...request(), source };
    await expect(emit(req, claimedBy('cleo-worker', req))).rejects.toThrow('no verified name@host');
    expect([asked, facts.size]).toEqual([[], 0]);
  });

  describe('the address of a bare holder (T16708)', () => {
    const mine = { cli: 'claude', session_id: 'mine' };
    const mailbox = {
      name: 'worker',
      state: 'held',
      registered: true,
      retired: false,
      holder: mine as typeof mine | null,
    };
    const addressOf = (identities: (typeof mailbox)[]) =>
      holderAddressOf(
        { identityList: () => ({ host: 'host-b', identities }) },
        '/work/shop',
        'worker',
      );
    beforeEach(() => callFrom('mine'));
    afterEach(() => vi.unstubAllEnvs());

    it('comes from the mailbox the conversation that claimed holds', async () => {
      expect(await addressOf([mailbox])).toBe('worker@host-b');
    });

    it.each([
      ['no such mailbox', []],
      ['another name', [{ ...mailbox, name: 'worker-2' }]],
      ['one nobody registered', [{ ...mailbox, registered: false }]],
      ['a retired one', [{ ...mailbox, retired: true }]],
      ['one nobody ever held', [{ ...mailbox, state: 'legacy', holder: null }]],
      ['one its holder released', [{ ...mailbox, state: 'available' }]],
      ['one whose holder only left its name', [{ ...mailbox, state: 'idle' }]],
      ['one whose owner is in dispute', [{ ...mailbox, state: 'conflict' }]],
      [
        'one another conversation holds',
        [{ ...mailbox, holder: { ...mine, session_id: 'other' } }],
      ],
      ['one another harness holds', [{ ...mailbox, holder: { ...mine, cli: 'codex' } }]],
    ])('is never made up for %s', async (_, rows) => {
      expect(await addressOf(rows)).toBeNull();
    });

    it('is unknown when the caller is, or AgentMBX cannot say', async () => {
      const fails = () => {
        throw new Error('mailbox is not initialized');
      };
      expect(await holderAddressOf({ identityList: fails }, '/work/shop', 'worker')).toBeNull();
      expect(await holderAddressOf({}, '/work/shop', 'worker')).toBeNull();
      callFrom(undefined);
      expect(await addressOf([mailbox])).toBeNull();
    });
  });

  it('delivers signed metadata through real CLEO and AgentMBX stores', async () => {
    const env = await createTestDb();
    const previousHome = process.env.MBX_HOME;
    const previousCore = process.env.CLEO_AGENTMBX_CORE;
    process.env.MBX_HOME = join(env.tempDir, 'agentmbx-home');
    const choice = await chooseAgentMbxModule(
      'core',
      process.env.CLEO_TEST_AGENTMBX_CORE ?? 'agentmbx/core',
    );
    if (!choice.ok) throw new Error(choice.reason);
    const corePath = choice.specifier.startsWith('file:')
      ? fileURLToPath(choice.specifier)
      : fileURLToPath(import.meta.resolve(choice.specifier));
    execFileSync(
      join(dirname(corePath), '..', 'bin', 'agentmbx.js'),
      ['init', '--host', 'test-host'],
      {
        env: process.env,
        stdio: 'pipe',
      },
    );
    let mailbox:
      | (AgentMbxCoreMailbox & {
          node?: NonNullable<AgentMbxCoreMailbox['node']> & {
            registerAgent(agent: string): void;
            bindSession(session: {
              agent: string;
              cli: string;
              session_id: string;
              pid: number;
            }): void;
            inbox(agent: string, opts: { all: boolean }): { id: string }[];
            read(id: string, agent: string): { envelope: string };
          };
        })
      | null = null;
    try {
      const module = (await import(choice.specifier)) as AgentMbxTaskModule & {
        openMailbox(selection: {
          as?: string;
          cli?: string;
          session?: string;
        }): NonNullable<typeof mailbox>;
      };
      const outbox = createTaskV1Outbox(env.tempDir);
      configureLocalTaskV1Projection({ project: 'cleo' });
      process.env.CLEO_AGENTMBX_CORE = choice.specifier;
      const req = request();
      // Nobody works on the task yet: that is no failure, and the fact is kept.
      await emitLocalTaskV1Projection(req, response(req), env.tempDir);
      expect(await outbox.pending('cleo-rpc')).toHaveLength(1);
      mailbox = module.openMailbox({ as: 'cleo-rpc' });
      if (!mailbox) throw new Error('mailbox did not open');
      const node = mailbox.node;
      if (!node) throw new Error('signed node is unavailable');
      node.registerAgent('worker');
      node.bindSession({ agent: 'worker', cli: 'claude', session_id: 's-1', pid: process.pid });
      // AgentMBX keys a project by its tracked id, else by its folder.
      const tracked = join(env.tempDir, '.cleo', 'project.json');
      const key = existsSync(tracked) ? JSON.parse(readFileSync(tracked, 'utf8')).id : null;
      const store = new DatabaseSync(join(process.env.MBX_HOME, 'mbx.db'));
      store.exec("UPDATE sessions SET task = 'T100' WHERE session_id = 's-1'");
      store
        .prepare(
          'INSERT INTO identity_projects (name, project, project_key, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)',
        )
        .run('worker', env.tempDir, key, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      store.close();
      await emitLocalTaskV1Projection(req, response(req), env.tempDir);
      expect(await outbox.pending('cleo-rpc')).toEqual([]);
      expect(node.inbox('worker', { all: true })).toHaveLength(1);
      const native = getNativeTasksDb(env.tempDir);
      if (!native) throw new Error('test database is not open');
      const stored = native
        .prepare('SELECT sent_message_id FROM tasks_task_v1_outbox WHERE request_id = ?')
        .get(req.requestId) as { sent_message_id: string | null } | undefined;
      const id = stored?.sent_message_id;
      if (!id) throw new Error('signed task message has no persisted delivery id');
      const message = node.read(id, 'cleo-rpc');
      const envelope = JSON.parse(message.envelope) as {
        metadata?: { task?: { op?: string; stage?: string; seq?: number; project?: string } };
      };
      expect(envelope.metadata?.task).toMatchObject({
        op: 'claim',
        stage: 'applied',
        seq: 1,
        project: 'cleo',
      });

      // A bare name gets its address from the mailbox its conversation holds, and from nothing else.
      const registry = new DatabaseSync(join(process.env.MBX_HOME, 'mbx.db'));
      registry
        .prepare('INSERT INTO identities (name, role, registered_at) VALUES (?, ?, ?)')
        .run('worker', 'worker', '2026-01-01T00:00:00.000Z');
      const now = Date.now();
      registry
        .prepare(
          `INSERT INTO identity_leases
             (name, token, holder_pid, holder_start, key_fp, cli, session_id, claimed_at, heartbeat_at, idle_ttl)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'worker',
          'lease-1',
          process.pid,
          processBirth(registry),
          'aaaa-bbbb-cccc-dddd',
          'claude',
          's-1',
          now,
          now,
          1_800_000,
        );
      registry.close();
      const bare = request('claim', { requestId: 'req-bare' });
      callFrom('s-other');
      await expect(
        emitLocalTaskV1Projection(bare, claimedBy('worker', bare), env.tempDir),
      ).rejects.toThrow('no verified name@host');
      callFrom('s-1');
      await emitLocalTaskV1Projection(bare, claimedBy('worker', bare), env.tempDir);
      const [latest] = node
        .inbox('worker', { all: true })
        .map(({ id }) => JSON.parse(node.read(id, 'worker').envelope))
        .filter((envelope) => envelope.metadata?.task?.seq === 2);
      expect(latest?.metadata.task.holder.agent).toBe('worker@test-host');
      const unknown = request('claim', { requestId: 'req-unknown' });
      await expect(
        emitLocalTaskV1Projection(unknown, claimedBy('stranger', unknown), env.tempDir),
      ).rejects.toThrow('no verified name@host');
      expect(node.inbox('worker', { all: true })).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
      configureLocalTaskV1Projection({});
      await mailbox?.close();
      if (previousHome === undefined) delete process.env.MBX_HOME;
      else process.env.MBX_HOME = previousHome;
      if (previousCore === undefined) delete process.env.CLEO_AGENTMBX_CORE;
      else process.env.CLEO_AGENTMBX_CORE = previousCore;
      await env.cleanup();
    }
  });
});
