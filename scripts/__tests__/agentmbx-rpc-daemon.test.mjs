import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const checkout = process.env['AGENTMBX_T929_CHECKOUT'];
const caller = fileURLToPath(new URL('./fixtures/agentmbx-rpc-caller.mjs', import.meta.url));

describe('CLEO adapter against the real T929 daemon', () => {
  // CI installs the released AgentMBX, which does not yet contain T929's dist or this standalone-peer macOS fixture.
  it.skipIf(!checkout || process.platform !== 'darwin')(
    'uses MBXRPC1 with a standalone peer, durable store, and MCP lease',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'cleo-mbx-t929-'));
      const home = join(root, 'mail');
      const project = join(root, 'project');
      mkdirSync(project);
      execFileSync('git', ['init', '--quiet', project]);
      const load = (file) => import(pathToFileURL(resolve(checkout, 'dist', file)).href);
      const [{ MbxNode }, { startMcpRelay }, { noteProject }] = await Promise.all([
        load('node.js'),
        load('mcp-relay.js'),
        load('registry.js'),
      ]);
      const node = new MbxNode(home, { host: 'integration' });
      node.registerAgent('peer');
      noteProject(node.store, 'direct', project, true);
      const relay = startMcpRelay(node);
      let storeLocked = false;
      try {
        node.send({
          from: 'peer',
          to: ['direct'],
          subject: 'T123 reply',
          body: 'T123 reply',
          kind: 'request',
          needs_reply: true,
          refs: [],
        });
        const child = spawn(process.execPath, [caller], {
          cwd: project,
          env: {
            ...process.env,
            AGENTMBX_T929_CHECKOUT: checkout,
            MBX_HOME: home,
            MBX_TEST_PROJECT: project,
          },
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        });
        child.on('message', (message) => {
          if (message?.action === 'lock') {
            node.store.db.exec('BEGIN EXCLUSIVE');
            storeLocked = true;
            child.send({ state: 'locked' });
          } else if (message?.action === 'unlock' && storeLocked) {
            node.store.db.exec('ROLLBACK');
            storeLocked = false;
            child.send({ state: 'unlocked' });
          }
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        const timer = setTimeout(() => child.kill('SIGKILL'), 25000);
        const [code] = await once(child, 'close');
        clearTimeout(timer);
        if (code !== 0) throw new Error(JSON.stringify({ code, stderr, stdout }));
        expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
        expect(JSON.parse(stdout)).toMatchObject({
          ok: true,
          cliCalls: 0,
          authRefusal: true,
          busy: true,
          disconnect: true,
          persistentReconnect: true,
        });
      } finally {
        if (storeLocked) node.store.db.exec('ROLLBACK');
        await relay.stop();
        node.close();
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
    30000,
  );
});
