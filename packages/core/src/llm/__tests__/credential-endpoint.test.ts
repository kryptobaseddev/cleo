/**
 * A key stored with an endpoint of its own is only ever sent there.
 *
 * The stand-in server is the only address that answers. Every key is made up.
 *
 * @task T16929
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetDualScopeDbCache } from '../../store/dual-scope-db.js';
import { __clearGlobalSaltCache } from '../../store/global-salt.js';
import { withVersionSegment } from '../api-mode.js';
import { llmAdd, llmTest } from '../cli-ops.js';
import {
  CredentialHostMismatchError,
  credentialEndpoint,
  resolveCredentials,
  resolveCredentialsAsync,
} from '../credentials.js';
import { ModelRunner } from '../model-runner.js';
import { resolveLLMForRole } from '../role-resolver.js';
import { buildAnthropicClient } from '../transports/anthropic-client-factory.js';

const KEY = 'made-up-key-0001';
let dir: string;
let server: Server;
let own: string;
let seen: { path: string; auth: string }[];

beforeEach(async () => {
  // A regression must fail here, never reach a provider.
  const send = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname === '127.0.0.1'
      ? send(input, init)
      : Promise.reject(new Error(`a test called ${url.host}`));
  });
  dir = mkdtempSync(join(tmpdir(), 'cleo-t16929-'));
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) vi.stubEnv(name, '');
  vi.stubEnv('CLEO_HOME', join(dir, 'cleo'));
  vi.stubEnv('HOME', dir);
  vi.stubEnv('CLEO_DISABLE_EXODUS_ON_OPEN', '1');
  _resetDualScopeDbCache();
  __clearGlobalSaltCache();
  seen = [];
  server = createServer((req, res) => {
    seen.push({ path: req.url ?? '', auth: req.headers.authorization ?? '' });
    res.setHeader('content-type', 'application/json');
    res.end('{"id":"stand-in"}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  own = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const added = await llmAdd({ provider: 'openai', label: 'own', apiKey: KEY, baseUrl: own });
  expect(added.success).toBe(true);
});

afterEach(async () => {
  await new Promise((done) => server.close(done));
  _resetDualScopeDbCache();
  __clearGlobalSaltCache();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('a key with an endpoint of its own (T16929)', () => {
  it('goes there in llm test, with and without a label', async () => {
    for (const label of [undefined, 'own']) {
      const result = await llmTest({ provider: 'openai', model: 'm', ...(label && { label }) });
      expect(result).toMatchObject({ success: true, data: { providerResponseId: 'stand-in' } });
    }
    expect(seen).toEqual([
      { path: '/v1/chat/completions', auth: `Bearer ${KEY}` },
      { path: '/v1/chat/completions', auth: `Bearer ${KEY}` },
    ]);
  });

  it('keeps its endpoint through every resolver', async () => {
    expect(resolveCredentials('openai').baseUrl).toBe(own);
    expect((await resolveCredentialsAsync('openai')).baseUrl).toBe(own);
    const role = await resolveLLMForRole('extraction', {
      projectRoot: dir,
      profileOverride: { provider: 'openai', model: 'm' },
    });
    expect(role.baseUrl).toBe(own);
    const client = buildAnthropicClient({ apiKey: KEY, baseUrl: 'http://127.0.0.1:1' });
    expect(client?.baseURL).toBe('http://127.0.0.1:1');
  });

  it('is refused before anything is sent when the request names another host', async () => {
    await expect(
      ModelRunner.build({
        provider: 'openai',
        model: 'm',
        credential: {
          provider: 'openai',
          apiKey: KEY,
          source: 'cred-file',
          authType: 'api_key',
          baseUrl: own,
        },
        source: 'default',
        apiMode: 'chat_completions',
        baseUrl: 'https://elsewhere.example/v1',
        authType: 'api_key',
      }),
    ).rejects.toThrow(CredentialHostMismatchError);
    expect(seen).toEqual([]);
  });

  it('compares origins, not paths', () => {
    expect(credentialEndpoint(null, 'https://a.example')).toBe('https://a.example');
    expect(credentialEndpoint('https://a.example/v1', null)).toBe('https://a.example/v1');
    expect(credentialEndpoint('https://a.example', 'https://a.example/v1')).toBe(
      'https://a.example/v1',
    );
    for (const other of ['http://a.example', 'https://a.example:8443', 'https://a.example.org'])
      expect(() => credentialEndpoint('https://a.example', other)).toThrow('is not sent to');
    expect(withVersionSegment('http://localhost:11434/')).toBe('http://localhost:11434/v1');
    expect(withVersionSegment('https://a.example/v1')).toBe('https://a.example/v1');
  });
});
