/**
 * `cleo agents` (T14884) against a stub Nexus MCP endpoint: the tool each
 * subcommand calls with the stored harness token, short addresses passed
 * through as given, LAFS envelopes, errors with retryable and fix, the
 * missing-token error naming `cleo agents login`, and that the bearer never
 * reaches stdout or stderr. The REAL core flows run against a temp CLEO home;
 * only `fetch` is stubbed.
 *
 * @task T14884
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandDef } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentsCommand } from '../agents.js';

const API = 'https://api.nexus.test';
const NOW = '2026-12-13T12:00:00.000Z';

interface McpCall {
  name: string;
  arguments: Record<string, unknown>;
  auth: string | null;
  url: string;
}
let calls: McpCall[] = [];
/** The next tool answer: a result, or an MCP tool error. */
let answer: {
  result?: Record<string, unknown>;
  toolError?: Record<string, unknown>;
  status?: number;
} = {};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const LOGIN_ACCESS = `cnx_oauth_${randomBytes(32).toString('base64url')}`;
const LOGIN_REFRESH = `cnx_rt_${randomBytes(32).toString('base64url')}`;
let tokenPolls = 0;

/** A stub of the Nexus OAuth endpoints `cleo agents login` uses (approved on the second poll). */
function oauthStub(path: string, body: string): Response | null {
  if (path === '/.well-known/oauth-authorization-server') {
    return json({
      issuer: API,
      token_endpoint: `${API}/oauth2/token`,
      registration_endpoint: `${API}/oauth2/register`,
      device_authorization_endpoint: `${API}/oauth2/device_authorization`,
      grant_types_supported: ['refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
    });
  }
  if (path === '/oauth2/register') return json({ client_id: 'client-1' }, 201);
  if (path === '/oauth2/device_authorization') {
    return json({
      device_code: 'cnx_dc_x',
      user_code: 'ABC-DEF-GHJ',
      verification_uri: 'https://nexus.test/device',
      expires_in: 900,
      interval: 0.001,
    });
  }
  if (path === '/oauth2/token') {
    expect(new URLSearchParams(body).get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:device_code',
    );
    tokenPolls += 1;
    if (tokenPolls < 2) return json({ error: 'authorization_pending' }, 400);
    return json({
      access_token: LOGIN_ACCESS,
      refresh_token: LOGIN_REFRESH,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'nexus:read mbx:read mbx:send',
    });
  }
  return null;
}

const mockFetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
  const u = new URL(url);
  const oauth = oauthStub(u.pathname, typeof init?.body === 'string' ? init.body : '');
  if (oauth) return oauth;
  if (u.pathname !== '/mcp') return json({ success: false, error: { code: 'E_NOT_FOUND' } }, 404);
  const body = JSON.parse(String(init?.body)) as {
    params: { name: string; arguments: Record<string, unknown> };
  };
  const headers = new Headers(init?.headers);
  calls.push({ ...body.params, auth: headers.get('authorization'), url });
  if (answer.status) return json({}, answer.status);
  if (answer.toolError) {
    return json({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ error: answer.toolError }) }],
        structuredContent: { error: answer.toolError },
        isError: true,
      },
    });
  }
  const result = answer.result ?? {};
  return json({
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
      isError: false,
    },
  });
});

let base: string;
let token: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['CLEO_HOME', 'CLEO_NEXUS_DEVICE', 'CLEO_NEXUS_API_URL', 'CLEO_FORMAT'];

beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  base = mkdtempSync(join(tmpdir(), 'agents-cli-'));
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  process.env['CLEO_HOME'] = home;
  process.env['CLEO_NEXUS_DEVICE'] = '1';
  process.env['CLEO_NEXUS_API_URL'] = API;
  process.env['CLEO_FORMAT'] = 'json';
  mockFetch.mockClear();
  vi.stubGlobal('fetch', mockFetch);
  calls = [];
  answer = {};
  token = '';
  tokenPolls = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(base, { recursive: true, force: true });
});

/** Store a fresh harness token, as `cleo agents login` would. */
function signIn(): void {
  token = `cnx_oauth_${randomBytes(32).toString('base64url')}`;
  const home = process.env['CLEO_HOME'] ?? '';
  writeFileSync(
    join(home, 'nexus-harness-tokens.json'),
    JSON.stringify({
      version: 1,
      clients: { [API]: { clientId: 'client-1' } },
      tokens: {
        [API]: {
          label: 'claude-dev',
          clientId: 'client-1',
          tokenEndpoint: `${API}/oauth2/token`,
          resource: `${API}/mcp`,
          accessToken: token,
          refreshToken: `cnx_rt_${randomBytes(32).toString('base64url')}`,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          scope: 'nexus:read mbx:read mbx:send',
          createdAt: NOW,
        },
      },
    }),
    { mode: 0o600 },
  );
}

/** Run a subcommand, capturing stdout/stderr; `process.exit` throws `__EXIT_<code>__`. */
async function run(name: string, args: Record<string, unknown>) {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => {
      out.push(String(s));
      return true;
    }),
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => {
      err.push(String(s));
      return true;
    }),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`__EXIT_${code}__`);
    }) as never),
  ];
  let exit: string | null = null;
  try {
    const cmd = (agentsCommand.subCommands as Record<string, CommandDef>)[name] as {
      run: (ctx: object) => Promise<void>;
    };
    await cmd.run({ args, rawArgs: [], cmd });
  } catch (e) {
    exit = e instanceof Error ? e.message : String(e);
  } finally {
    for (const s of spies) s.mockRestore();
  }
  const line = out.filter((l) => l.trim().startsWith('{')).at(-1) ?? '{}';
  return { envelope: JSON.parse(line), out: out.join(''), err: err.join(''), exit };
}

describe('cleo agents', () => {
  it('without a harness token: LAFS error, retryable false, fix names cleo agents login, no request', async () => {
    const r = await run('list', {});
    expect(r.exit).toBe('__EXIT_1__');
    expect(r.envelope.success).toBe(false);
    expect(r.envelope.error.codeName).toBe('E_NEXUS_AGENTS_LOGIN_REQUIRED');
    expect(r.envelope.error.retryable).toBe(false);
    expect(r.envelope.error.fix).toContain('cleo agents login --api-url https://api.nexus.test');
    expect(calls).toHaveLength(0);
  });

  it('login: device grant prints the code on stderr, stores the token 0600, never prints it; list then uses it', async () => {
    const r = await run('login', { label: 'claude-dev' });
    expect(r.exit).toBeNull();
    expect(r.envelope.success).toBe(true);
    expect(r.envelope.meta.operation).toBe('agents.login');
    expect(r.envelope.data).toMatchObject({ label: 'claude-dev', apiUrl: API });
    expect(r.err).toContain('ABC-DEF-GHJ');
    expect(r.err).toContain('claude-dev');
    const file = join(process.env['CLEO_HOME'] ?? '', 'nexus-harness-tokens.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    answer = { result: { mailboxes: [] } };
    const list = await run('list', {});
    expect(list.envelope.success).toBe(true);
    expect(calls[0]?.auth).toBe(`Bearer ${LOGIN_ACCESS}`);
    for (const out of [r.out, r.err, list.out, list.err]) {
      expect(out).not.toContain(LOGIN_ACCESS);
      expect(out).not.toContain(LOGIN_REFRESH);
    }
  });

  it('list calls agents_list on /mcp?toolsets=mail with the stored harness token, envelope carries the directory', async () => {
    signIn();
    answer = {
      result: {
        mailbox: 'me@nexus-acme',
        mailboxes: [{ address: 'claude-dev@keaton', status: 'online', harness: 'claude-code' }],
      },
    };
    const r = await run('list', { online: true });
    expect(r.exit).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe('agents_list');
    expect(calls[0]?.arguments).toEqual({ online: true });
    expect(calls[0]?.url).toBe(`${API}/mcp?toolsets=mail`);
    expect(calls[0]?.auth).toBe(`Bearer ${token}`);
    expect(r.envelope.success).toBe(true);
    expect(r.envelope.data.mailboxes[0].address).toBe('claude-dev@keaton');
    expect(r.envelope.meta.operation).toBe('agents.list');
    expect(r.out + r.err).not.toContain(token);
  });

  it('search, status, ping --wake and heartbeat map to their tools; short addresses pass as given', async () => {
    signIn();
    answer = { result: { ok: true } };
    await run('search', { query: 'codex' });
    await run('status', { address: 'codex-dev@keaton' });
    await run('ping', { address: 'claude-dev@keaton', wake: true });
    await run('heartbeat', { status: 'busy', note: 'on T14884' });
    expect(calls.map((c) => [c.name, c.arguments])).toEqual([
      ['agents_search', { query: 'codex' }],
      ['agent_status', { address: 'codex-dev@keaton' }],
      ['agent_ping', { to: 'claude-dev@keaton', wake: true }],
      ['agent_heartbeat', { status: 'busy', note: 'on T14884' }],
    ]);
  });

  it('a Nexus tool error keeps its code, retryable and fix', async () => {
    signIn();
    answer = {
      toolError: {
        code: 'agent-ping-rate-limited',
        message: 'at most 30 pings a minute',
        retryable: true,
        fix: 'Wait a minute before pinging again.',
      },
    };
    const r = await run('ping', { address: 'claude-dev@keaton' });
    expect(r.exit).toBe('__EXIT_1__');
    expect(r.envelope.error.codeName).toBe('E_NEXUS_AGENTS_REFUSED');
    expect(r.envelope.error.retryable).toBe(true);
    expect(r.envelope.error.fix).toBe('Wait a minute before pinging again.');
    expect(r.out + r.err).not.toContain(token);
  });

  it('a credential Nexus will not take for mail tools is retryable:false with a fix', async () => {
    signIn();
    answer = {
      toolError: {
        code: 'oauth-binding-required',
        message: 'mbx_* tools need an OAuth harness token',
      },
    };
    const r = await run('status', { address: 'a@b' });
    expect(r.envelope.error.codeName).toBe('E_NEXUS_AGENTS_CREDENTIAL');
    expect(r.envelope.error.retryable).toBe(false);
    expect(r.envelope.error.fix).toContain('cleo agents login');
  });

  it('a 503 is retryable with a fix', async () => {
    signIn();
    answer = { status: 503 };
    const r = await run('list', {});
    expect(r.envelope.error.codeName).toBe('E_NEXUS_UNAVAILABLE');
    expect(r.envelope.error.retryable).toBe(true);
    expect(r.envelope.error.fix).toBeTruthy();
  });

  it('bad flags fail before any request: retryable false, exit 6', async () => {
    signIn();
    const bad = [
      await run('status', { address: 'not-an-address' }),
      await run('heartbeat', { status: 'asleep' }),
      await run('heartbeat', { note: 'x'.repeat(141) }),
    ];
    for (const r of bad) {
      expect(r.exit).toBe('__EXIT_6__');
      expect(r.envelope.error.codeName).toBe('E_VALIDATION');
      expect(r.envelope.error.retryable).toBe(false);
      expect(r.envelope.error.fix).toBeTruthy();
    }
    expect(calls).toHaveLength(0);
  });
});
