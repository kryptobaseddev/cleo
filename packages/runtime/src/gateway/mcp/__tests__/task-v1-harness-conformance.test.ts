import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  TASK_V1_CONFORMANCE_SCENARIOS,
  TASK_V1_CONFORMANCE_VERSION,
  type TaskV1HarnessConformanceReport,
  type TaskV1Meta,
} from '@cleocode/contracts/task-v1.js';
import {
  type AgentMbxCoreOpener,
  createAgentMbxCoreTransport,
  resolveAgentMbxBin,
} from '@cleocode/core/orchestrate/agentmbx';
import { chooseAgentMbxModule } from '@cleocode/core/orchestrate/agentmbx-host';
import {
  createTestDb,
  seedTasks,
  type TestDbEnv,
} from '@cleocode/core/store/__tests__/test-db-helper.js';
import { createCleoRpcGrantStore } from '@cleocode/core/store/rpc-grant-usage.js';
import { createSession } from '@cleocode/core/store/session-store';
import { getNativeTasksDb } from '@cleocode/core/store/sqlite.js';
import { createTaskV1ReplayStore } from '@cleocode/core/store/task-operation-results.js';
import { createTaskV1Outbox } from '@cleocode/core/store/task-v1-outbox.js';
import { createGatewayHandler, type GatewayHandler } from '@cleocode/runtime/gateway/dispatch';
import { verifyEnvelope } from 'agentmbx/relay';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TasksHandler } from '../../../../../cleo/src/dispatch/domains/tasks.js';
import type { CleoRpcGrantClaims, CleoRpcMutationGrant, CleoRpcRequest } from '../cleo-rpc.js';
import { cleoRpcArgsSha256, createCleoRpcHandler } from '../cleo-rpc.js';
import type { CleoRpcListenerMailbox, CleoRpcListenerStats } from '../cleo-rpc-listener.js';
import { startCleoRpcHostListener } from '../cleo-rpc-listener.js';
import type { AgentMbxTaskModule, TaskV1Codec } from '../task-v1.js';
import { createTaskV1RpcAdapter, taskV1CodecFrom } from '../task-v1.js';
import { createTaskV1ResultReporter } from '../task-v1-emitter.js';

const DRIVER = join(import.meta.dirname, 'task-v1-harness-driver.mts');
const LISTENER_DRIVER = join(import.meta.dirname, 'task-v1-listener-driver.mts');
const TSX_LOADER = pathToFileURL(createRequire(import.meta.resolve('vitest')).resolve('tsx')).href;
const ORG = 'org-a';
const PROJECT = 'proj-a';
const HOST = 'test-host';
const hostKeyFingerprint = (publicKey: string): string => {
  const hex = createHash('sha256')
    .update(Buffer.from(publicKey, 'base64'))
    .digest('hex')
    .slice(0, 16);
  return [0, 4, 8, 12].map((offset) => hex.slice(offset, offset + 4)).join('-');
};
const MAILBOX = 'worker';
const SES_HOST = 'ses_20261222000001_hostaa';
const SES_REMOTE = 'ses_20261222000002_remote';
const GRANT_KEYS = generateKeyPairSync('ed25519');

type HarnessId = TaskV1HarnessConformanceReport['harness'];

interface DriverResult {
  id: string;
  ok: boolean;
  value?: { duplicate?: boolean; id?: string } | null;
  warning?: string | null;
}

class HarnessProcess {
  private nextId = 0;
  private readonly pending = new Map<string, (result: DriverResult) => void>();

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    createInterface({ input: child.stdout }).on('line', (line) => {
      const result = JSON.parse(line) as DriverResult & { type?: string };
      if (result.type === 'ready') return;
      const resolve = this.pending.get(result.id);
      if (resolve) {
        this.pending.delete(result.id);
        resolve(result);
      }
    });
  }

  static async start(
    hostId: HarnessId,
    env: NodeJS.ProcessEnv,
    projectRoot: string,
  ): Promise<HarnessProcess> {
    const child = spawn(
      process.execPath,
      [
        DRIVER,
        hostId,
        MAILBOX,
        projectRoot,
        hostId === 'codex'
          ? '00000000-0000-4000-8000-000000000001'
          : `ses_${hostId.replaceAll('-', '')}conformance`,
      ],
      {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let readyResolve: () => void;
    let readyReject: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const harness = new HarnessProcess(child);
    const onLine = (line: string) => {
      const value = JSON.parse(line) as { type?: string };
      if (value.type === 'ready') readyResolve();
    };
    createInterface({ input: child.stdout }).on('line', onLine);
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', (error) => readyReject(error));
    child.once('exit', (code) => {
      if (code !== 0) readyReject(new Error(`harness exited with ${code}: ${stderr}`));
    });
    const timer = setTimeout(
      () => readyReject(new Error(`harness start timed out: ${stderr}`)),
      20_000,
    );
    try {
      await ready;
      return harness;
    } finally {
      clearTimeout(timer);
    }
  }

  private request(action: string, extra: Record<string, unknown> = {}): Promise<DriverResult> {
    const id = `command-${++this.nextId}`;
    const promise = new Promise<DriverResult>((resolve) => this.pending.set(id, resolve));
    this.child.stdin.write(`${JSON.stringify({ id, action, ...extra })}\n`);
    return promise;
  }

  async claim(session: string): Promise<void> {
    const result = await this.request('claim', { session });
    if (!result.ok) throw new Error(result.warning ?? 'identity claim failed');
  }

  async release(session: string): Promise<void> {
    const result = await this.request('release', { session });
    if (!result.ok) throw new Error(result.warning ?? 'identity release failed');
  }

  async send(task: TaskV1Meta, grant: string, deliveryKey?: string): Promise<DriverResult> {
    return this.request('send', { task, grant, ...(deliveryKey ? { deliveryKey } : {}) });
  }

  async stop(): Promise<void> {
    const result = await this.request('stop');
    if (!result.ok) throw new Error(result.warning ?? 'harness stop failed');
    await new Promise<void>((resolve) => this.child.once('exit', () => resolve()));
  }
}

interface ListenerResult {
  id: string;
  ok: boolean;
  value?: CleoRpcListenerStats;
  warning?: string;
}

class ListenerProcess {
  private nextId = 0;
  private readonly pending = new Map<
    string,
    { resolve: (result: ListenerResult) => void; reject: (error: Error) => void }
  >();
  private readonly committedIds = new Set<string>();
  private readonly commitWaiters = new Map<string, (() => void)[]>();
  private readonly exited: Promise<void>;

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.exited = new Promise<void>((resolve) => {
      child.once('exit', (code, signal) => {
        const error = new Error(`listener exited with ${code ?? signal ?? 'unknown'}`);
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
        resolve();
      });
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      const result = JSON.parse(line) as ListenerResult & { type?: string; mailId?: string };
      if (result.type === 'ready') return;
      if (result.type === 'committed' && result.mailId) {
        this.committedIds.add(result.mailId);
        for (const resolve of this.commitWaiters.get(result.mailId) ?? []) resolve();
        this.commitWaiters.delete(result.mailId);
        return;
      }
      const pending = this.pending.get(result.id);
      if (pending) {
        this.pending.delete(result.id);
        pending.resolve(result);
      }
    });
  }

  static async start(env: NodeJS.ProcessEnv): Promise<ListenerProcess> {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, LISTENER_DRIVER], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const listener = new ListenerProcess(child);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`listener start timed out: ${stderr}`)),
        20_000,
      );
      createInterface({ input: child.stdout }).on('line', (line) => {
        const value = JSON.parse(line) as { type?: string };
        if (value.type !== 'ready') return;
        clearTimeout(timer);
        resolve();
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`listener exited with ${code}: ${stderr}`));
      });
    });
    return listener;
  }

  private request(action: string, extra: Record<string, unknown> = {}): Promise<ListenerResult> {
    const id = `listener-${++this.nextId}`;
    const promise = new Promise<ListenerResult>((resolve, reject) =>
      this.pending.set(id, { resolve, reject }),
    );
    this.child.stdin.write(`${JSON.stringify({ id, action, ...extra })}\n`);
    return promise;
  }

  async drain(crashMailId?: string): Promise<CleoRpcListenerStats> {
    const result = await this.request('drain', crashMailId ? { crashMailId } : {});
    if (!result.ok || !result.value) throw new Error(result.warning ?? 'listener drain failed');
    return result.value;
  }

  async committed(mailId: string): Promise<void> {
    if (this.committedIds.has(mailId)) return;
    await new Promise<void>((resolve) => {
      const waiters = this.commitWaiters.get(mailId) ?? [];
      waiters.push(resolve);
      this.commitWaiters.set(mailId, waiters);
    });
  }

  async kill(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGKILL');
    }
    await this.exited;
  }

  async stop(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const result = await this.request('stop');
      if (!result.ok) throw new Error(result.warning ?? 'listener stop failed');
    }
    await this.exited;
  }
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
  bindSession(session: { agent: string; cli: string; session_id: string; pid?: number }): string;
  close(): void;
}

function signGrant(claims: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'EdDSA', typ: 'cleo_rpc_grant_v1' })}.${encode(claims)}`;
  return `${unsigned}.${sign(null, Buffer.from(unsigned), GRANT_KEYS.privateKey).toString('base64url')}`;
}

function verifyGrant(token: CleoRpcMutationGrant): CleoRpcGrantClaims | null {
  const parts = token.signature.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  if (
    !verify(
      null,
      Buffer.from(`${header}.${payload}`),
      GRANT_KEYS.publicKey,
      Buffer.from(signature, 'base64url'),
    )
  ) {
    return null;
  }
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as CleoRpcGrantClaims;
}

function grantFor(
  task: TaskV1Meta,
  params: Record<string, unknown>,
  delegatedBy?: 'owner' | 'lead',
): string {
  const now = Date.now();
  const operation =
    task.op === 'done'
      ? 'tasks.complete'
      : task.op === 'handoff' || task.op === 'release'
        ? 'tasks.unclaim'
        : 'tasks.claim';
  return signGrant({
    iss: 'https://nexus.fixture',
    iat: Math.floor(now / 1000),
    exp: Math.floor((now + 300_000) / 1000),
    jti: `grant-${task.seq}`,
    single_use: true,
    grant_id: `grant-${task.seq}`,
    org_id: ORG,
    project_id: PROJECT,
    agent_label: `${MAILBOX}@${HOST}`,
    op: operation,
    args_sha256: cleoRpcArgsSha256(params),
    ...(delegatedBy
      ? {
          delegated_by: delegatedBy,
          delegator:
            delegatedBy === 'owner'
              ? { owner_id: 'owner-1' }
              : { session_id: 'ses-lead', host_key_id: 'lead-key' },
        }
      : {}),
  });
}

function reservation(task: TaskV1Meta): string {
  return new Date(
    Math.min(Date.now() + 15 * 60_000, Date.parse(task.expires_at ?? '')),
  ).toISOString();
}

function taskParams(task: TaskV1Meta): Record<string, unknown> {
  const base = {
    taskId: task.task,
    ...(task.epoch === undefined ? {} : { expectedEpoch: task.epoch }),
  };
  if (task.op === 'handoff') {
    return { ...base, reserveFor: task.to, reserveUntil: reservation(task) };
  }
  if (task.op === 'claim' && task.mode === 'renew') return { ...base, renew: true };
  if (task.op === 'claim' && task.mode === 'take-over') return { ...base, takeOver: true };
  return base;
}

async function openSignedMailbox() {
  const choice = await chooseAgentMbxModule('core', process.env.CLEO_AGENTMBX_CORE);
  if (!choice.ok) throw new Error(choice.reason);
  const module = (await import(choice.specifier)) as AgentMbxTaskModule & {
    openNode(): SignedNode & { host: string; registerAgent(name: string): unknown };
    openMailbox: AgentMbxCoreOpener;
    taskAddress(task: string): string;
  };
  const node = module.openNode();
  node.registerAgent('cleo-rpc');
  return { module, node };
}

function latestTaskResult(
  signed: NonNullable<Awaited<ReturnType<typeof openSignedMailbox>>>,
  mailbox = MAILBOX,
): TaskV1Meta {
  const id = signed.node.inbox(mailbox, { all: true }).at(-1)?.id;
  if (!id) throw new Error('task result is missing');
  const message = signed.node.read(id, mailbox);
  const envelope = JSON.parse(message.envelope) as Parameters<typeof verifyEnvelope>[0];
  const host = envelope.sig?.host;
  if (
    !host ||
    !signed.node.hostKeys(host).some((publicKey) => verifyEnvelope(envelope, publicKey))
  ) {
    throw new Error('task result signature is invalid');
  }
  const result = signed.module.readTaskMeta(envelope);
  if (!result?.ok) throw new Error('signed task metadata is missing');
  return result.task;
}

function persistedTaskResult(env: TestDbEnv, taskId: string): TaskV1Meta {
  const row = getNativeTasksDb(env.tempDir)
    ?.prepare(
      'SELECT result_json FROM tasks_task_v1_outbox WHERE task_id = ? ORDER BY seq DESC LIMIT 1',
    )
    .get(taskId) as { result_json: string } | undefined;
  if (!row) throw new Error('durable task result is missing');
  return (JSON.parse(row.result_json) as { metadata: { task: TaskV1Meta } }).metadata.task;
}

async function runHarnessScenario(hostId: HarnessId): Promise<TaskV1HarnessConformanceReport> {
  const env = await createTestDb();
  const report: TaskV1HarnessConformanceReport = {
    schema: 'cleo.task-v1-harness-conformance/v1',
    version: TASK_V1_CONFORMANCE_VERSION,
    harness: hostId,
    scenarios: {},
    live: { status: 'not-run', reason: 'live model calls require a separate owner decision' },
  };
  let harness: HarnessProcess | undefined;
  let peer: HarnessProcess | undefined;
  let listener: ListenerProcess | undefined;
  let daemon: ChildProcessWithoutNullStreams | undefined;
  let signed: Awaited<ReturnType<typeof openSignedMailbox>> | undefined;
  try {
    await seedTasks(env.accessor, [
      { id: 'T100', title: 'Harness target', status: 'pending', priority: 'medium' },
      { id: 'T101', title: 'Crash recovery target', status: 'pending', priority: 'medium' },
      { id: 'T102', title: 'Completion target', status: 'pending', priority: 'medium' },
    ]);
    await session(env, SES_HOST, 'host-daemon');
    await session(env, SES_REMOTE, 'remote-worker');
    vi.stubEnv('CLEO_DIR', env.cleoDir);
    vi.stubEnv('CLEO_ROOT', env.tempDir);
    vi.stubEnv('CLEO_SESSION_ID', SES_HOST);
    vi.stubEnv('CLEO_AGENT_ID', undefined);

    const mbxHome = join(env.tempDir, 'mbx-home');
    const agentmbxBin = process.env.CLEO_TEST_AGENTMBX_BIN ?? resolveAgentMbxBin();
    const agentmbxRoot = dirname(dirname(realpathSync(agentmbxBin)));
    vi.stubEnv('MBX_HOME', mbxHome);
    vi.stubEnv('CLEO_AGENTMBX_CORE', pathToFileURL(join(agentmbxRoot, 'dist/core.js')).href);
    const processEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('ORCA_')),
      ),
      CLAUDE_CONFIG_DIR: undefined,
      CODEX_HOME: undefined,
      HOME: join(env.tempDir, 'home'),
      XDG_CONFIG_HOME: join(env.tempDir, 'xdg-config'),
      XDG_DATA_HOME: join(env.tempDir, 'xdg-data'),
      XDG_STATE_HOME: join(env.tempDir, 'xdg-state'),
      MBX_HOME: mbxHome,
      CLEO_AGENTMBX_BIN: agentmbxBin,
      CLEO_AGENTMBX_DISABLE: undefined,
      AGENTMBX_DEV: '1',
      MBX_NO_DESKTOP: '1',
    };
    const { execFileSync } = await import('node:child_process');
    execFileSync(agentmbxBin, ['init', '--host', HOST], { env: processEnv, stdio: 'pipe' });
    daemon = spawn(
      process.execPath,
      [
        '-e',
        `import { MbxNode } from ${JSON.stringify(pathToFileURL(join(agentmbxRoot, 'dist/node.js')).href)};
         import { startMcpRelay } from ${JSON.stringify(pathToFileURL(join(agentmbxRoot, 'dist/mcp-relay.js')).href)};
         const node = new MbxNode(process.env.MBX_HOME, { host: ${JSON.stringify(HOST)} });
         startMcpRelay(node);
         console.log('ready');
         setInterval(() => {}, 1 << 30);`,
      ],
      { env: processEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let daemonStderr = '';
    daemon.stderr.on('data', (chunk) => {
      daemonStderr += String(chunk);
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`daemon start timed out: ${daemonStderr}`)),
        20_000,
      );
      daemon?.stdout.once('data', () => {
        clearTimeout(timer);
        resolve();
      });
      daemon?.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      daemon?.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`daemon exited with ${code}: ${daemonStderr}`));
      });
    });
    for (let attempt = 0; attempt < 100 && !existsSync(join(mbxHome, 'mcp.sock')); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (!existsSync(join(mbxHome, 'mcp.sock'))) throw new Error('daemon socket did not appear');
    signed = await openSignedMailbox();
    if (!signed.node) throw new Error('signed node is unavailable');
    const trustedKeys = new Set<string>(
      signed.node.hostKeys(signed.node.host).map(hostKeyFingerprint),
    );
    const listenerMailbox: CleoRpcListenerMailbox = {
      list: async ({ limit }) =>
        signed.node.inbox('cleo-rpc', { limit }).map((message) => ({
          id: message.id,
          from: message.from_addr,
          subject: message.subject,
          kind: message.kind,
        })),
      open: async (id) => {
        const message = signed.node.read(id, 'cleo-rpc');
        const envelope = JSON.parse(message.envelope) as Parameters<typeof verifyEnvelope>[0];
        const host = envelope.sig?.host;
        const key = envelope.sig?.key;
        const from = envelope.from;
        const verified =
          host && key && from
            ? signed.node.hostKeys(host).some((publicKey) => verifyEnvelope(envelope, publicKey))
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
          const sent = await signed.node.send(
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
          if ('id' in sent) return { id: sent.id };
          return { id: sent.envelope.id };
        } catch (error) {
          const duplicate = error as { code?: unknown; id?: unknown };
          if (duplicate.code === 'IDEMPOTENT_DUPLICATE' && typeof duplicate.id === 'string') {
            return { id: duplicate.id };
          }
          throw error;
        }
      },
      ack: async (id) => {
        signed.node.ack(id, 'cleo-rpc');
      },
    };
    const gateway: GatewayHandler = createGatewayHandler({
      handlers: new Map([['tasks', new TasksHandler()]]),
    });
    const handler = createCleoRpcHandler(gateway, {
      expectedOrgId: ORG,
      expectedProjectId: PROJECT,
      allowedSenderKeyIds: () => [...trustedKeys],
      verifyMutationGrant: async (grant: CleoRpcMutationGrant, _request: CleoRpcRequest) =>
        verifyGrant(grant),
      grantStore: createCleoRpcGrantStore(env.tempDir),
      ledgerStore: createTaskV1ReplayStore(env.tempDir),
      resolveSession: () => SES_REMOTE,
      isSessionLive: () => true,
    });
    signed.node.registerAgent('orchestrator');
    signed.node.bindSession({
      agent: 'orchestrator',
      cli: 'claude',
      session_id: 'ses-orchestrator',
      pid: process.pid,
    });
    const groupStore = new DatabaseSync(join(mbxHome, 'mbx.db'));
    groupStore
      .prepare("UPDATE sessions SET task = 'T100' WHERE session_id = 'ses-orchestrator'")
      .run();
    groupStore.close();

    const outbox = createTaskV1Outbox(env.tempDir);
    const adapter = createTaskV1RpcAdapter({
      codec: taskV1CodecFrom(signed.module as AgentMbxTaskModule) as TaskV1Codec,
      handler,
      expectedOrgId: ORG,
      expectedProjectId: PROJECT,
      expectedTaskProject: PROJECT,
      allowedSenderKeyIds: () => [...trustedKeys],
      verifyMutationGrant: async (grant: CleoRpcMutationGrant) => verifyGrant(grant),
      replayStore: createTaskV1ReplayStore(env.tempDir),
      outbox,
      reportResult: createTaskV1ResultReporter({
        codec: taskV1CodecFrom(signed.module as AgentMbxTaskModule) as TaskV1Codec,
        taskAddress: (task) => signed!.module.taskAddress(task),
        projectRoot: env.tempDir,
        transport: createAgentMbxCoreTransport(signed.module.openMailbox),
      }),
    });
    const listenerLog: unknown[] = [];
    const drain = () =>
      startCleoRpcHostListener({
        mailbox: listenerMailbox,
        handler,
        taskHandler: adapter,
        maxPolls: 1,
        concurrency: 1,
        log: (record) => listenerLog.push(record),
      }).done;

    harness = await HarnessProcess.start(hostId, processEnv, env.tempDir);
    const firstSession = `ses-${hostId}-1`;
    await harness.claim(firstSession);
    const peerId: HarnessId = hostId === 'claude-code' ? 'opencode' : 'claude-code';
    peer = await HarnessProcess.start(peerId, processEnv, env.tempDir);
    await expect(peer.claim(`ses-${peerId}-held`)).rejects.toThrow('IDENTITY_REQUEST_FAILED');

    const firstTask = signed.module.buildTaskMetadata({
      op: 'claim',
      stage: 'intent',
      task: 'T100',
      seq: 1,
      epoch: 0,
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    }).task;
    const first = await harness.send(
      firstTask,
      grantFor(firstTask, taskParams(firstTask), 'owner'),
    );
    expect(first.ok, first.warning ?? undefined).toBe(true);
    const firstStats = await drain();
    expect(firstStats.replied, JSON.stringify({ firstStats, listenerLog })).toBe(1);
    expect(latestTaskResult(signed)).toMatchObject({ op: 'claim', stage: 'applied', epoch: 1 });
    expect((await env.accessor.loadSingleTask('T100'))?.claim).toMatchObject({
      sessionId: SES_REMOTE,
      epoch: 1,
    });
    expect(latestTaskResult(signed, 'orchestrator')).toMatchObject({
      task: 'T100',
      op: 'claim',
      stage: 'applied',
      epoch: 1,
    });
    report.scenarios['orchestrator-reporting'] = 'pass';

    signed.node.registerAgent('completion-orchestrator');
    signed.node.bindSession({
      agent: 'completion-orchestrator',
      cli: 'claude',
      session_id: 'ses-completion-orchestrator',
      pid: process.pid,
    });
    const completionGroupStore = new DatabaseSync(join(mbxHome, 'mbx.db'));
    completionGroupStore
      .prepare("UPDATE sessions SET task = 'T102' WHERE session_id = 'ses-completion-orchestrator'")
      .run();
    completionGroupStore.close();
    const completionClaim = signed.module.buildTaskMetadata({
      op: 'claim',
      stage: 'intent',
      task: 'T102',
      seq: 80,
      epoch: 0,
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    }).task;
    expect(
      (
        await harness.send(
          completionClaim,
          grantFor(completionClaim, taskParams(completionClaim), 'owner'),
        )
      ).ok,
    ).toBe(true);
    expect((await drain()).replied).toBe(1);
    const done = signed.module.buildTaskMetadata({
      op: 'done',
      stage: 'intent',
      task: 'T102',
      seq: 81,
      epoch: 1,
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    }).task;
    expect((await harness.send(done, grantFor(done, taskParams(done), 'owner'))).ok).toBe(true);
    expect((await drain()).replied).toBe(1);
    expect(latestTaskResult(signed)).toMatchObject({
      task: 'T102',
      op: 'done',
      stage: 'applied',
      epoch: 1,
    });
    expect((await env.accessor.loadSingleTask('T102'))?.status).toBe('done');
    expect(latestTaskResult(signed, 'completion-orchestrator')).toMatchObject({
      task: 'T102',
      op: 'done',
      stage: 'applied',
      epoch: 1,
    });
    report.scenarios['authorized-completion'] = 'pass';

    await harness.release(firstSession);
    await peer.claim(`ses-${peerId}-handoff`);
    await peer.release(`ses-${peerId}-handoff`);
    await peer.stop();
    peer = undefined;
    await harness.stop();
    harness = await HarnessProcess.start(hostId, processEnv, env.tempDir);
    await harness.claim(`ses-${hostId}-restarted`);
    expect((await env.accessor.loadSingleTask('T100'))?.claim?.epoch).toBe(1);
    report.scenarios['identity-continuity'] = 'pass';

    const duplicate = await harness.send(
      firstTask,
      grantFor(firstTask, taskParams(firstTask), 'owner'),
    );
    expect(duplicate.ok, duplicate.warning ?? undefined).toBe(true);
    expect(duplicate.value?.duplicate).toBe(true);
    expect((await env.accessor.loadSingleTask('T100'))?.claim?.epoch).toBe(1);
    const replayed = await harness.send(
      firstTask,
      grantFor(firstTask, taskParams(firstTask), 'owner'),
      'redelivery-without-daemon-idempotency',
    );
    expect(replayed.ok).toBe(true);
    expect((await drain()).replied).toBe(1);
    expect((await env.accessor.loadSingleTask('T100'))?.claim?.epoch).toBe(1);
    const reused = signed.module.buildTaskMetadata({ ...firstTask, seq: 2 }).task;
    expect(
      (await harness.send(reused, grantFor(firstTask, taskParams(firstTask), 'owner'))).ok,
    ).toBe(true);
    const refusal = await drain();
    expect(refusal.replied).toBe(1);
    expect(latestTaskResult(signed)).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_AUTHORIZATION_REQUIRED',
    });
    expect((await env.accessor.loadSingleTask('T100'))?.claim?.epoch).toBe(1);
    report.scenarios['replay-protection'] = 'pass';

    await env.accessor.claimTask('T100', {
      sessionId: SES_HOST,
      agentId: 'host-daemon',
      mode: 'force',
      expectedEpoch: 1,
    });
    await env.accessor.claimTask('T100', {
      sessionId: SES_REMOTE,
      agentId: 'remote-worker',
      mode: 'force',
      expectedEpoch: 2,
    });
    const stale = signed.module.buildTaskMetadata({
      ...firstTask,
      seq: 3,
      epoch: 1,
      mode: 'renew',
    }).task;
    expect((await harness.send(stale, grantFor(stale, taskParams(stale), 'owner'))).ok).toBe(true);
    expect((await drain()).replied).toBe(1);
    expect(latestTaskResult(signed)).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_CLAIMED',
    });
    expect((await env.accessor.loadSingleTask('T100'))?.claim).toMatchObject({
      sessionId: SES_REMOTE,
      epoch: 3,
    });
    report.scenarios['stale-epoch'] = 'pass';

    const leadOverride = signed.module.buildTaskMetadata({
      ...firstTask,
      seq: 70,
      epoch: 3,
      mode: 'take-over',
    }).task;
    expect(
      (await harness.send(leadOverride, grantFor(leadOverride, taskParams(leadOverride), 'lead')))
        .ok,
    ).toBe(true);
    expect((await drain()).replied).toBe(1);
    expect(latestTaskResult(signed)).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_LEAD_DELEGATION_UNAVAILABLE',
    });
    expect(persistedTaskResult(env, 'T100')).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_LEAD_DELEGATION_UNAVAILABLE',
    });
    expect((await env.accessor.loadSingleTask('T100'))?.claim).toMatchObject({
      sessionId: SES_REMOTE,
      epoch: 3,
    });

    const overLimit = signed.module.buildTaskMetadata({
      ...leadOverride,
      seq: 71,
    }).task;
    expect((await harness.send(overLimit, grantFor(overLimit, taskParams(overLimit)))).ok).toBe(
      true,
    );
    expect((await drain()).replied).toBe(1);
    expect(latestTaskResult(signed)).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_AUTHORIZATION_REQUIRED',
    });
    expect(persistedTaskResult(env, 'T100')).toMatchObject({
      stage: 'refused',
      code: 'E_TASK_AUTHORIZATION_REQUIRED',
    });
    expect((await env.accessor.loadSingleTask('T100'))?.claim).toMatchObject({
      sessionId: SES_REMOTE,
      epoch: 3,
    });
    report.scenarios['delegation-limits'] = 'pass';

    const handoff = signed.module.buildTaskMetadata({
      ...firstTask,
      op: 'handoff',
      seq: 4,
      epoch: 3,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      to: `reviewer@${HOST}`,
    }).task;
    expect((await harness.send(handoff, grantFor(handoff, taskParams(handoff), 'owner'))).ok).toBe(
      true,
    );
    expect((await drain()).replied).toBe(1);
    const handoffResult = latestTaskResult(signed);
    expect(handoffResult, JSON.stringify({ handoffResult, listenerLog })).toMatchObject({
      op: 'handoff',
      stage: 'applied',
    });
    expect((await env.accessor.loadSingleTask('T100'))?.claim).toBeUndefined();
    const crashTask = signed.module.buildTaskMetadata({
      ...firstTask,
      task: 'T101',
      seq: 5,
      epoch: 0,
      mode: 'acquire',
    }).task;
    const crashSent = await harness.send(
      crashTask,
      grantFor(crashTask, taskParams(crashTask), 'owner'),
    );
    const crashId = crashSent.value?.id;
    if (!crashSent.ok || !crashId) throw new Error(crashSent.warning ?? 'crash intent is missing');
    listener = await ListenerProcess.start({
      ...processEnv,
      CLEO_TEST_GRANT_PUBLIC_KEY: GRANT_KEYS.publicKey.export({ format: 'pem', type: 'spki' }),
      CLEO_TEST_REMOTE_SESSION: SES_REMOTE,
    });
    const interrupted = listener.drain(crashId).then(
      (stats) =>
        new Error(
          `listener completed before the crash barrier: ${JSON.stringify({ stats, result: latestTaskResult(signed) })}`,
        ),
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    await Promise.race([
      listener.committed(crashId),
      interrupted.then((error) => {
        throw error;
      }),
    ]);
    expect((await env.accessor.loadSingleTask('T101'))?.claim?.epoch).toBe(1);
    await listener.kill();
    expect((await interrupted).message).toContain('listener exited');
    listener = await ListenerProcess.start({
      ...processEnv,
      CLEO_TEST_GRANT_PUBLIC_KEY: GRANT_KEYS.publicKey.export({ format: 'pem', type: 'spki' }),
      CLEO_TEST_REMOTE_SESSION: SES_REMOTE,
    });
    expect((await listener.drain()).replied).toBe(1);
    expect(latestTaskResult(signed)).toMatchObject({
      task: 'T101',
      op: 'claim',
      stage: 'applied',
      epoch: 1,
    });
    expect((await env.accessor.loadSingleTask('T101'))?.claim?.epoch).toBe(1);
    expect(
      (
        await harness.send(
          crashTask,
          grantFor(crashTask, taskParams(crashTask), 'owner'),
          'crash-network-redelivery',
        )
      ).ok,
    ).toBe(true);
    expect((await listener.drain()).replied).toBe(1);
    expect((await env.accessor.loadSingleTask('T101'))?.claim?.epoch).toBe(1);
    await listener.stop();
    listener = undefined;
    report.scenarios['crash-recovery'] = 'pass';

    const roleHandoff = signed.module.buildTaskMetadata({
      ...handoff,
      seq: 6,
      to: 'role:lead',
    }).task;
    expect(
      (await harness.send(roleHandoff, grantFor(roleHandoff, taskParams(roleHandoff), 'owner'))).ok,
    ).toBe(true);
    expect((await drain()).replied).toBe(1);
    expect(latestTaskResult(signed)).toMatchObject({
      op: 'handoff',
      stage: 'refused',
      code: 'E_TASK_OP_UNSUPPORTED',
    });
    report.scenarios.handoff = 'pass';

    const forged = signed.module.buildTaskMetadata({ ...firstTask, seq: 90 }).task;
    expect((await harness.send(forged, grantFor(forged, taskParams(forged), 'owner'))).ok).toBe(
      true,
    );
    const unread = signed.node.inbox('cleo-rpc', { all: true });
    const forgedId = unread.at(-1)?.id;
    if (!forgedId) throw new Error('forged message is missing');
    const stored = signed.node.read(forgedId, 'cleo-rpc');
    const tampered = JSON.parse(stored.envelope) as { sig: { key: string } };
    tampered.sig.key = 'unauthenticated-key';
    const native = new DatabaseSync(join(mbxHome, 'mbx.db'));
    native
      .prepare('UPDATE messages SET envelope = ? WHERE id = ?')
      .run(JSON.stringify(tampered), forgedId);
    native.close();
    const beforeRefusals = signed.node.inbox(MAILBOX, { all: true }).length;
    expect((await drain()).dropped).toBe(1);
    expect(signed.node.inbox(MAILBOX, { all: true }).length).toBe(beforeRefusals);
    report.scenarios['unauthenticated-sender'] = 'pass';
    return report;
  } finally {
    if (listener) await listener.kill().catch(() => undefined);
    if (peer) await peer.stop().catch(() => undefined);
    if (harness) await harness.stop().catch(() => undefined);
    daemon?.kill();
    if (signed) await signed.node.close();
    await env.cleanup();
    vi.unstubAllEnvs();
  }
}

async function session(env: TestDbEnv, id: string, agentHandle: string): Promise<void> {
  await createSession(
    {
      id,
      name: id,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt: new Date().toISOString(),
      agentHandle,
    },
    env.tempDir,
  );
}

describe('task/v1 offline harness conformance (T15475)', () => {
  it
    .skipIf(!process.env.CLEO_TEST_AGENTMBX_BIN)
    .each<HarnessId>(['claude-code', 'opencode', 'codex', 'kimi'])(
    '%s shares the signed coordination scenarios (requires CLEO_TEST_AGENTMBX_BIN)',
    async (hostId) => {
      const report = await runHarnessScenario(hostId);
      expect(report.live.status).toBe('not-run');
      expect(report.version).toBe(TASK_V1_CONFORMANCE_VERSION);
      expect(Object.keys(report.scenarios).sort()).toEqual(
        [...TASK_V1_CONFORMANCE_SCENARIOS].sort(),
      );
      expect(report.scenarios).toMatchObject({
        'identity-continuity': 'pass',
        'authorized-completion': 'pass',
        'replay-protection': 'pass',
        'stale-epoch': 'pass',
        'delegation-limits': 'pass',
        'orchestrator-reporting': 'pass',
        'crash-recovery': 'pass',
        handoff: 'pass',
        'unauthenticated-sender': 'pass',
      });
    },
    120_000,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});
