/**
 * `cleo llm stream` sends a key only to the endpoint it was stored with. The key is made up, and the
 * stand-in server is the only address that answers.
 *
 * @task T16929
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { llmAdd } from '@cleocode/core/llm/cli-ops.js';
import { _resetDualScopeDbCache } from '@cleocode/core/store/dual-scope-db.js';
import { __clearGlobalSaltCache } from '@cleocode/core/store/global-salt.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LlmHandler } from '../../../dispatch/domains/llm/index.js';
import { ServiceHandler } from '../../../dispatch/domains/service.js';
import { runLlmStream } from '../llm-stream.js';

let dir: string;

beforeEach(() => {
  // A regression must fail here, never reach a provider.
  const send = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname === '127.0.0.1'
      ? send(input, init)
      : Promise.reject(new Error(`a test called ${url.host}`));
  });
  dir = mkdtempSync(join(tmpdir(), 'cleo-t16929-'));
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CLEO_DISABLE_EXODUS_ON_OPEN', '1');
  _resetDualScopeDbCache();
  __clearGlobalSaltCache();
});

afterEach(() => {
  _resetDualScopeDbCache();
  __clearGlobalSaltCache();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it('streams from the endpoint of the key (T16929)', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    res.setHeader('content-type', 'text/event-stream');
    const chunk = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm' };
    const say = (delta: object, finish_reason: string | null) =>
      res.write(
        `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    say({ role: 'assistant', content: 'hello' }, null);
    say({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const key = 'made-up-key-0001';
    await llmAdd({ provider: 'openai', label: 'own', apiKey: key, baseUrl });
    const out: string[] = [];
    const sink = new PassThrough().on('data', (part) => out.push(String(part)));
    await runLlmStream({
      provider: 'openai',
      prompt: 'hi',
      model: 'm',
      stdout: sink,
      stderr: sink,
    });
    expect(out.join('')).toContain('hello');
    expect(seen).toEqual([`/v1/chat/completions Bearer ${key}`]);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

it('llm list fails and names a key that cannot be opened (T16928)', async () => {
  await llmAdd({ provider: 'openai', label: 'own', apiKey: 'made-up-key-0001' });
  const handler = new LlmHandler();
  expect((await handler.query('list', {})).success).toBe(true);
  rmSync(join(dir, 'cleo', 'machine-key'));
  const listed = await handler.query('list', {});
  expect(listed).toMatchObject({
    success: false,
    error: {
      code: 'E_CREDENTIAL_UNREADABLE',
      message: expect.stringContaining('machine-key is missing'),
      details: { unreadable: [{ id: 'openai:own' }] },
    },
  });
  expect(JSON.stringify(listed)).not.toContain('made-up-key');
});

it('service list fails and names a token that cannot be opened (T16928)', async () => {
  const handler = new ServiceHandler();
  const token = 'made-up-token-0002';
  expect(
    (await handler.mutate('connect', { provider: 'github', label: 'main', token })).success,
  ).toBe(true);
  expect((await handler.query('list', {})).success).toBe(true);
  rmSync(join(dir, 'cleo', 'machine-key'));
  const listed = await handler.query('list', {});
  expect(listed).toMatchObject({
    success: false,
    error: {
      code: 'E_CREDENTIAL_UNREADABLE',
      message: expect.stringContaining('machine-key is missing'),
      details: { connections: [{ provider: 'github' }], unreadable: [{ id: 'github:main' }] },
    },
  });
  expect(JSON.stringify(listed)).not.toContain(token);
  // Another provider is not affected.
  expect((await handler.query('list', { provider: 'google' })).success).toBe(true);
});
