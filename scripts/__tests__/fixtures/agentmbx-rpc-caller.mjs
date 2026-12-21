import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAgentMbxClient } from '../../../packages/core/dist/orchestrate/agentmbx.js';
import { createMbxRpcClient } from '../../../packages/core/dist/orchestrate/agentmbx-rpc.js';

const checkout = process.env['AGENTMBX_T929_CHECKOUT'];
const home = process.env['MBX_HOME'];
const project = process.env['MBX_TEST_PROJECT'];
if (!checkout || !home || !project)
  throw new Error('T929 caller fixture environment is incomplete');

async function startIdentity() {
  const env = {
    ...process.env,
    HOME: join(home, '..', 'home'),
    MBX_AGENT: 'direct',
    MBX_CLI: 'claude',
    MBX_MCP_RELAY: '0',
    MBX_NO_DESKTOP: '1',
    MBX_SESSION_SOCKET: '0',
  };
  delete env.AGENTMBX_DEV;
  const child = spawn(process.execPath, [resolve(checkout, 'bin/agentmbx.js'), 'mcp'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let nextId = 0;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    }
  });
  const request = (method, params) =>
    new Promise((resolveRequest, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        child.kill('SIGTERM');
        reject(new Error(`MCP ${method} timed out`));
      }, 5000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveRequest(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'cleo-rpc-integration', version: '1' },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const claimed = await request('tools/call', {
    name: 'mbx_identity',
    arguments: { action: 'claim', name: 'direct' },
  });
  assert.equal(claimed.isError, undefined);
  const identified = await request('tools/call', { name: 'mbx_whoami', arguments: {} });
  const session = identified.structuredContent?.harness_session;
  assert.equal(typeof session, 'string');
  return { child, session };
}

let identity;
try {
  identity = await startIdentity();
  const rpc = createMbxRpcClient({ socketPath: join(home, 'mcp.sock'), timeoutMs: 5000 });
  const cliCalls = [];
  const client = createAgentMbxClient(async (args) => {
    cliCalls.push([...args]);
    return { missing: false, exitCode: 1, stdout: '', stderr: 'unexpected CLI fallback' };
  }, rpc);
  const selector = { cli: 'claude', session: identity.session };
  assert.equal(await client.available(), true);
  const status = await client.status(selector);
  assert.equal(status.ok, true, status.ok ? undefined : status.warning);
  assert.equal(status.value.name, 'direct');

  const message = {
    as: 'direct',
    to: 'peer',
    subject: 'T123 integration',
    body: 'T123 integration',
    idempotencyKey: 'rpc-integration-1',
    session: selector,
  };
  const probe = await rpc.call({
    verb: 'send',
    args: {
      as: message.as,
      to: message.to,
      subject: message.subject,
      body: message.body,
      kind: 'message',
      idempotency_key: 'rpc-probe',
      cli: selector.cli,
      session: selector.session,
    },
  });
  if (!probe.ok) {
    const { MbxNode } = await import(pathToFileURL(resolve(checkout, 'dist/node.js')).href);
    const { listIdentityControls } = await import(
      pathToFileURL(resolve(checkout, 'dist/identity-control.js')).href
    );
    const debugNode = new MbxNode(home, { host: 'integration' });
    const controls = listIdentityControls(debugNode.store);
    debugNode.close();
    throw new Error(JSON.stringify({ probe, pid: process.pid, ppid: process.ppid, controls }));
  }
  const first = await client.send(message);
  assert.equal(first.ok, true, first.ok ? undefined : first.warning);
  assert.equal(typeof first.value.id, 'string');
  const repeated = await client.send(message);
  assert.equal(repeated.ok, true, repeated.ok ? undefined : repeated.warning);
  assert.equal(repeated.value.id, first.value.id);
  assert.equal(repeated.value.duplicate, true);

  const inbox = await client.inbox('direct', selector);
  assert.equal(inbox.ok, true, inbox.ok ? undefined : inbox.warning);
  assert.equal(inbox.value.length, 1);
  assert.equal(inbox.value[0].from, 'peer@integration');
  assert.equal(inbox.value[0].subject, 'T123 reply');

  const holder = await client.holder('direct', project);
  if (holder.ok && holder.value === null) {
    const listing = await rpc.call({ verb: 'identity.list', args: { project } });
    throw new Error(JSON.stringify({ holder, listing }));
  }
  assert.deepEqual(holder, { ok: true, value: selector });
  const agents = await rpc.call({ verb: 'agents', args: {} });
  assert.equal(agents.ok, true);
  const search = await rpc.call({
    verb: 'search.tasks',
    args: { as: 'direct', tasks: 'T123', project },
  });
  assert.equal(search.ok, true, search.ok ? undefined : JSON.stringify(search));

  const released = await client.release(selector);
  assert.equal(released.ok, true, released.ok ? undefined : released.warning);
  const claimed = await client.claim('direct', selector);
  assert.equal(claimed.ok, true, claimed.ok ? undefined : claimed.warning);
  assert.deepEqual(cliCalls, []);
  process.stdout.write(JSON.stringify({ ok: true, messageId: first.value.id, cliCalls: 0 }) + '\n');
} finally {
  if (identity) {
    identity.child.stdin.end();
    const force = setTimeout(() => identity.child.kill('SIGKILL'), 3000);
    await once(identity.child, 'exit');
    clearTimeout(force);
  }
}
