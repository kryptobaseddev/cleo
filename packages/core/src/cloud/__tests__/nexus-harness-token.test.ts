/**
 * `cleo agents login` (T14884): the RFC 8628 device grant against a stub Nexus
 * OAuth server — registration, pending, slow_down, expiry, denial, refresh on
 * expiry with rotation, the 0600 store, and no token in any error.
 *
 * @task T14884
 */

import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEVICE_CODE_GRANT,
  loginNexusHarness,
  NexusHarnessError,
  nexusHarnessBearer,
} from '../nexus-harness-token.js';

const API = 'https://api.nexus.test';
const ACCESS = 'cnx_oauth_ACCESSSECRET0000000000000000000000';
const ACCESS2 = 'cnx_oauth_ACCESSROTATED000000000000000000000';
const REFRESH = 'cnx_rt_REFRESHSECRET00000000000000000000000';
const REFRESH2 = 'cnx_rt_REFRESHROTATED0000000000000000000000';

interface Req {
  path: string;
  body: Record<string, string>;
}

let base: string;
let path: string;
let clock: number;
let requests: Req[];
/** Token endpoint answers for the device_code grant, in order; the last repeats. */
let polls: Array<{ status: number; body: Record<string, unknown> }>;
let refreshAnswer: { status: number; body: Record<string, unknown> };
let sleeps: number[];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const fetchStub = async (url: string, init?: RequestInit): Promise<Response> => {
  const u = new URL(url);
  const raw = typeof init?.body === 'string' ? init.body : '';
  const body: Record<string, string> = raw.startsWith('{')
    ? (JSON.parse(raw) as Record<string, string>)
    : Object.fromEntries(new URLSearchParams(raw));
  requests.push({ path: u.pathname, body });
  switch (u.pathname) {
    case '/.well-known/oauth-authorization-server':
      return json({
        issuer: API,
        token_endpoint: `${API}/oauth2/token`,
        registration_endpoint: `${API}/oauth2/register`,
        device_authorization_endpoint: `${API}/oauth2/device_authorization`,
        grant_types_supported: ['authorization_code', 'refresh_token', DEVICE_CODE_GRANT],
      });
    case '/oauth2/register':
      return json({ client_id: 'client-1', grant_types: body['grant_types'] }, 201);
    case '/oauth2/device_authorization':
      return json({
        device_code: 'cnx_dc_DEVICECODE',
        user_code: 'ABC-DEF-GHJ',
        verification_uri: 'https://nexus.test/device',
        verification_uri_complete: 'https://nexus.test/device?user_code=ABC-DEF-GHJ',
        expires_in: 900,
        interval: 5,
      });
    case '/oauth2/token': {
      if (body['grant_type'] === 'refresh_token')
        return json(refreshAnswer.body, refreshAnswer.status);
      const next = polls.length > 1 ? polls.shift() : polls[0];
      return json(next?.body ?? {}, next?.status ?? 500);
    }
    default:
      return json({}, 404);
  }
};

const sleep = async (ms: number): Promise<void> => {
  sleeps.push(ms);
  clock += ms;
};

const opts = () => ({ apiUrl: API, fetch: fetchStub, now: () => clock, sleep, path });

const granted = {
  status: 200,
  body: {
    access_token: ACCESS,
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: REFRESH,
    scope: 'nexus:read mbx:read mbx:send',
  },
};
const pending = { status: 400, body: { error: 'authorization_pending' } };

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'harness-token-'));
  path = join(base, 'home', 'nexus-harness-tokens.json');
  clock = Date.parse('2026-12-13T12:00:00Z');
  requests = [];
  sleeps = [];
  polls = [granted];
  refreshAnswer = { status: 400, body: { error: 'invalid_grant' } };
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

async function loginOk() {
  polls = [pending, pending, granted];
  const prompts: string[] = [];
  const result = await loginNexusHarness({
    ...opts(),
    label: 'claude-dev',
    onCode: (p) => prompts.push(`${p.verificationUriComplete} ${p.userCode} ${p.label}`),
  });
  return { result, prompts };
}

describe('cleo agents login (device grant)', () => {
  it('happy path: registers a public device client, asks the scopes, polls through pending, stores 0600', async () => {
    const { result, prompts } = await loginOk();
    const reg = requests.find((r) => r.path === '/oauth2/register');
    expect(reg?.body).toMatchObject({
      grant_types: [DEVICE_CODE_GRANT, 'refresh_token'],
      token_endpoint_auth_method: 'none',
    });
    const start = requests.find((r) => r.path === '/oauth2/device_authorization');
    expect(start?.body).toEqual({
      client_id: 'client-1',
      scope: 'nexus:read mbx:read mbx:send',
      resource: `${API}/mcp`,
      device_name: 'claude-dev',
    });
    expect(prompts).toEqual([
      'https://nexus.test/device?user_code=ABC-DEF-GHJ ABC-DEF-GHJ claude-dev',
    ]);
    expect(requests.filter((r) => r.path === '/oauth2/token')).toHaveLength(3);
    expect(sleeps).toEqual([5000, 5000, 5000]);
    expect(result).toMatchObject({ apiUrl: API, label: 'claude-dev', location: path });
    expect(JSON.stringify(result)).not.toContain(ACCESS);
    expect(JSON.stringify(result)).not.toContain(REFRESH);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(readFileSync(path, 'utf-8'));
    expect(stored.clients[API].clientId).toBe('client-1');
    expect(stored.tokens[API].accessToken).toBe(ACCESS);
    expect(await nexusHarnessBearer(opts())).toBe(ACCESS);
  });

  it('a second login reuses the registered client', async () => {
    await loginOk();
    requests = [];
    await loginOk();
    expect(requests.some((r) => r.path === '/oauth2/register')).toBe(false);
  });

  it('slow_down adds 5 s to the interval (and honours a larger interval the server names)', async () => {
    polls = [
      { status: 400, body: { error: 'slow_down' } },
      { status: 400, body: { error: 'slow_down', interval: 20 } },
      granted,
    ];
    await loginNexusHarness(opts());
    expect(sleeps).toEqual([5000, 10000, 20000]);
  });

  it('expired_token ends the login, retryable, fix names the login command', async () => {
    polls = [pending, { status: 400, body: { error: 'expired_token' } }];
    const err = await loginNexusHarness(opts()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NexusHarnessError);
    expect((err as NexusHarnessError).code).toBe('E_NEXUS_AGENTS_LOGIN_EXPIRED');
    expect((err as NexusHarnessError).fix).toContain('cleo agents login');
  });

  it('never polls past expires_in even while the server stays pending', async () => {
    polls = [pending];
    const err = await loginNexusHarness(opts()).catch((e: unknown) => e);
    expect((err as NexusHarnessError).code).toBe('E_NEXUS_AGENTS_LOGIN_EXPIRED');
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(900_000);
    expect(requests.filter((r) => r.path === '/oauth2/token').length).toBeLessThanOrEqual(180);
  });

  it('access_denied ends the login, not retryable, nothing stored', async () => {
    polls = [{ status: 400, body: { error: 'access_denied' } }];
    const err = await loginNexusHarness(opts()).catch((e: unknown) => e);
    expect((err as NexusHarnessError).code).toBe('E_NEXUS_AGENTS_LOGIN_DENIED');
    expect((err as NexusHarnessError).retryable).toBe(false);
    expect(await nexusHarnessBearer(opts())).toBeNull();
  });

  it('refuses metadata that points the token endpoint at another origin', async () => {
    const evil = async (url: string, init?: RequestInit) =>
      new URL(url).pathname === '/.well-known/oauth-authorization-server'
        ? json({
            token_endpoint: 'https://evil.test/token',
            device_authorization_endpoint: `${API}/oauth2/device_authorization`,
            grant_types_supported: [DEVICE_CODE_GRANT],
          })
        : fetchStub(url, init);
    const err = await loginNexusHarness({ ...opts(), fetch: evil }).catch((e: unknown) => e);
    expect((err as NexusHarnessError).code).toBe('E_NEXUS_AGENTS_LOGIN_UNSUPPORTED');
  });

  it('refreshes an expired token once, stores the rotated pair, reuses it until expiry', async () => {
    await loginOk();
    clock += 3600_000; // expired
    refreshAnswer = {
      status: 200,
      body: {
        access_token: ACCESS2,
        refresh_token: REFRESH2,
        expires_in: 3600,
        scope: 'nexus:read',
      },
    };
    requests = [];
    expect(await nexusHarnessBearer(opts())).toBe(ACCESS2);
    const refresh = requests.filter((r) => r.body['grant_type'] === 'refresh_token');
    expect(refresh).toHaveLength(1);
    expect(refresh[0]?.body).toMatchObject({
      refresh_token: REFRESH,
      client_id: 'client-1',
      resource: `${API}/mcp`,
    });
    expect(await nexusHarnessBearer(opts())).toBe(ACCESS2);
    expect(requests.filter((r) => r.body['grant_type'] === 'refresh_token')).toHaveLength(1);
    expect(JSON.parse(readFileSync(path, 'utf-8')).tokens[API].refreshToken).toBe(REFRESH2);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('a refused refresh removes the token and asks for login; the error carries no token', async () => {
    await loginOk();
    clock += 3600_000;
    const err = await nexusHarnessBearer(opts()).catch((e: unknown) => e);
    expect((err as NexusHarnessError).code).toBe('E_NEXUS_AGENTS_LOGIN_REQUIRED');
    expect((err as NexusHarnessError).fix).toContain('cleo agents login');
    const text = JSON.stringify({ ...(err as NexusHarnessError), message: (err as Error).message });
    for (const secret of [ACCESS, REFRESH]) expect(text).not.toContain(secret);
    expect(JSON.parse(readFileSync(path, 'utf-8')).tokens[API]).toBeUndefined();
  });

  it('a 503 on refresh is retryable and keeps the token', async () => {
    await loginOk();
    clock += 3600_000;
    refreshAnswer = { status: 503, body: {} };
    const err = await nexusHarnessBearer(opts()).catch((e: unknown) => e);
    expect((err as NexusHarnessError).retryable).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf-8')).tokens[API].refreshToken).toBe(REFRESH);
  });
});
