import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createMbxRpcClient } from '@cleocode/core/orchestrate/agentmbx-rpc';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAdapter as createClaudeAdapter } from '../../../../../adapters/dist/providers/claude-code/index.js';
import { createAdapter as createCodexAdapter } from '../../../../../adapters/dist/providers/codex/index.js';
import { createAdapter as createKimiAdapter } from '../../../../../adapters/dist/providers/kimi/index.js';
import { createAdapter as createOpenCodeAdapter } from '../../../../../adapters/dist/providers/opencode/index.js';

interface DriverCommand {
  id: string;
  action: 'claim' | 'release' | 'send' | 'status' | 'stop';
  session?: string;
  task?: {
    v: 'task/v1';
    op: 'claim' | 'release' | 'progress' | 'block' | 'unblock' | 'decompose' | 'handoff' | 'review_request' | 'verdict' | 'done';
    stage: 'intent';
    task: string;
    seq: number;
    epoch?: number;
    expires_at: string;
    to?: string;
  };
  grant?: string;
  deliveryKey?: string;
}

const [hostId, mailbox, projectRoot, nativeSession] = process.argv.slice(2);
if (
  hostId !== 'claude-code' &&
  hostId !== 'opencode' &&
  hostId !== 'codex' &&
  hostId !== 'kimi'
) {
  throw new Error(`unsupported harness ${hostId}`);
}
if (!mailbox || !projectRoot || !nativeSession) {
  throw new Error('mailbox, project root and native session are required');
}
const adapter =
  hostId === 'claude-code'
    ? createClaudeAdapter()
    : hostId === 'opencode'
      ? createOpenCodeAdapter()
      : hostId === 'codex'
        ? createCodexAdapter()
        : createKimiAdapter();
await adapter.initialize(projectRoot);
const cli = hostId === 'claude-code' ? 'claude' : hostId;
const agentmbxRoot = dirname(dirname(realpathSync(process.env.CLEO_AGENTMBX_BIN ?? 'agentmbx')));
const sdkRoot = join(agentmbxRoot, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client');
const { Client } = await import(pathToFileURL(join(sdkRoot, 'index.js')).href);
const { StdioClientTransport } = await import(pathToFileURL(join(sdkRoot, 'stdio.js')).href);
const { mcpConfiguredCmd, runSetup } = await import(
  pathToFileURL(join(agentmbxRoot, 'src', 'setup.ts')).href
);
const harnessHome = process.env.HOME;
if (!harnessHome) throw new Error(`${hostId} needs HOME for its native MCP configuration`);
const setupRows = runSetup(
  {
    home: harnessHome,
    cmd: [process.execPath, process.env.CLEO_AGENTMBX_BIN ?? 'agentmbx'],
    which: (binary) => (binary === cli ? binary : null),
    useClis: false,
  },
  { mode: 'install', only: [cli] },
);
const setupErrors = setupRows.filter((row) => row.action === 'error');
if (setupErrors.length > 0) throw new Error(`${hostId} MCP setup failed: ${JSON.stringify(setupErrors)}`);
const configured = mcpConfiguredCmd(harnessHome, cli);
if (!configured?.length) throw new Error(`${hostId} has no configured mbx MCP command`);
const [configuredCommand, ...configuredArgs] = configured;
const mcpClient = new Client({ name: `task-v1-${hostId}`, version: '1' });
await mcpClient.connect(
  new StdioClientTransport({
    command: configuredCommand,
    args: [...configuredArgs, 'mcp'],
    env: {
      ...process.env,
      CLAUDE_CODE_SESSION_ID: nativeSession,
      MBX_AGENT: mailbox,
      MBX_CLI: cli,
    } as Record<string, string>,
  }),
);
const callTool = (name: string, args: Record<string, unknown>) =>
  mcpClient.callTool({
    name,
    arguments: args,
    ...(hostId === 'opencode'
      ? { _meta: { 'ai.opencode/sessionID': nativeSession, sessionID: nativeSession } }
      : hostId === 'codex'
        ? { _meta: { threadId: nativeSession } }
        : {}),
  });
const whoami = await callTool('mbx_whoami', {});
const harnessSession = (whoami.structuredContent as { harness_session?: unknown } | undefined)
  ?.harness_session;
if (
  typeof harnessSession !== 'string' ||
  (hostId === 'opencode' || hostId === 'codex'
    ? harnessSession !== nativeSession
    : !/^mcp-\d+$/.test(harnessSession))
) {
  throw new Error(
    `MCP native session mismatch: ${JSON.stringify({ structured: whoami.structuredContent, content: whoami.content })}`,
  );
}
const boundSession = harnessSession;
const rpc = createMbxRpcClient();
const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`); // stdout-write-allowed: JSONL protocol from an isolated test driver
const emitRpcResult = async (
  id: string,
  call: Parameters<typeof rpc.call>[0],
): Promise<void> => {
  const result = await rpc.call(call);
  emit({
    id,
    ok: result.ok,
    value: result.ok ? result.data : null,
    warning: result.ok ? null : `${result.code}: ${result.message}`,
  });
};
emit({ type: 'ready', pid: process.pid, hostId, session: boundSession });

for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line) as DriverCommand;
  try {
    if (command.action === 'claim') {
      if (!command.session) throw new Error('claim requires a session');
      await emitRpcResult(command.id, {
        verb: 'identity.claim',
        args: {
          name: mailbox,
          cli,
          session: boundSession,
          wait_ms: 5000,
        },
      });
      continue;
    }
    if (command.action === 'release') {
      if (!command.session) throw new Error('release requires a session');
      await emitRpcResult(command.id, {
        verb: 'identity.release',
        args: { cli, session: boundSession, wait_ms: 5000 },
      });
      continue;
    }
    if (command.action === 'status') {
      if (!command.session) throw new Error('status requires a session');
      await emitRpcResult(command.id, {
        verb: 'status',
        args: { cli, session: boundSession },
      });
      continue;
    }
    if (command.action === 'send') {
      if (!command.task) throw new Error('send requires a task');
      const task = command.task;
      const result = await callTool('mbx_send', {
        to: ['cleo-rpc'],
        subject: `task/v1 ${task.task} ${task.op} intent`,
        body: `~~~task-body/v1\n${JSON.stringify(command.grant ? { mutation_grant: command.grant } : {})}\n~~~`,
        kind: 'request',
        needs_reply: true,
        idempotency_key: command.deliveryKey ?? `task-intent-${task.seq}`,
        metadata: { task },
      });
      const value = result.structuredContent as { id?: string; duplicate?: boolean } | undefined;
      emit({
        id: command.id,
        ok: result.isError !== true && typeof value?.id === 'string',
        value: value ?? null,
        warning: result.isError === true ? JSON.stringify(result.content) : null,
      });
      continue;
    }
    if (command.action === 'stop') {
      await rpc.close?.();
      await mcpClient.close();
      await adapter.dispose();
      emit({ id: command.id, ok: true });
      process.exit(0);
    }
    throw new Error(`unsupported action ${command.action satisfies never}`);
  } catch (error) {
    emit({ id: command.id, ok: false, warning: error instanceof Error ? error.message : String(error) });
  }
}
