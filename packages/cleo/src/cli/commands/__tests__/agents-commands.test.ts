/**
 * `cleo agents` (T14884) against a stub Nexus MCP endpoint: the tool each
 * subcommand calls, short addresses passed through as given, LAFS envelopes,
 * errors with retryable and fix, the missing-credential error naming the login
 * command, and that the bearer never reaches stdout or stderr. The REAL core
 * flows run against a temp CLEO home; only `fetch` is stubbed.
 *
 * @task T14884
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateEd25519, generateX25519 } from '@cleocode/core/cloud/crypto.js';
import {
  applyEnrolment,
  NexusDeviceEnrolment,
  NexusDeviceStore,
} from '@cleocode/core/cloud/nexus-device.js';
import type { CommandDef } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentsCommand } from '../agents.js';

const API = 'https://api.nexus.test';
const USER = '0198a1b2-0000-7000-8000-0000000000aa';
const DEVICE = '0198a1b2-0000-7000-8000-0000000000d1';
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

const mockFetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
  const u = new URL(url);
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
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(base, { recursive: true, force: true });
});

async function signIn(): Promise<void> {
  token = `cnx_d1_${randomBytes(32).toString('base64url')}`;
  const home = process.env['CLEO_HOME'] ?? '';
  const store = new NexusDeviceStore(join(home, 'nexus-device.json'), { cleoHome: home });
  const enc = generateX25519();
  const sig = generateEd25519();
  await store.update((tx) => {
    tx.set(
      API,
      USER,
      applyEnrolment(
        tx.get(API, USER),
        new NexusDeviceEnrolment({
          deviceId: DEVICE,
          keys: {
            encryption: {
              publicKey: enc.publicKey.toString('base64'),
              privateKey: enc.privateKey.toString('base64'),
            },
            signing: {
              publicKey: sig.publicKey.toString('base64'),
              privateKey: sig.privateKey.toString('base64'),
            },
          },
          credential: {
            credentialId: '0198a1b2-0000-7000-8000-0000000000c1',
            token,
            profile: 'device',
            scopes: ['account:read'],
            createdAt: NOW,
          },
        }),
      ),
    );
  });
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
  it('without a Nexus credential: LAFS error, retryable false, fix names the login command, no request', async () => {
    const r = await run('list', {});
    expect(r.exit).toBe('__EXIT_1__');
    expect(r.envelope.success).toBe(false);
    expect(r.envelope.error.codeName).toBe('E_NEXUS_NOT_SIGNED_IN');
    expect(r.envelope.error.retryable).toBe(false);
    expect(r.envelope.error.fix).toContain('cleo login nexus --api-url https://api.nexus.test');
    expect(calls).toHaveLength(0);
  });

  it('list calls agents_list on /mcp?toolsets=mail with the device credential, envelope carries the directory', async () => {
    await signIn();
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
    await signIn();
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
    await signIn();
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
    await signIn();
    answer = {
      toolError: {
        code: 'oauth-binding-required',
        message: 'mbx_* tools need an OAuth harness token',
      },
    };
    const r = await run('status', { address: 'a@b' });
    expect(r.envelope.error.codeName).toBe('E_NEXUS_AGENTS_CREDENTIAL');
    expect(r.envelope.error.retryable).toBe(false);
    expect(typeof r.envelope.error.fix).toBe('string');
  });

  it('a 503 is retryable with a fix', async () => {
    await signIn();
    answer = { status: 503 };
    const r = await run('list', {});
    expect(r.envelope.error.codeName).toBe('E_NEXUS_UNAVAILABLE');
    expect(r.envelope.error.retryable).toBe(true);
    expect(r.envelope.error.fix).toBeTruthy();
  });

  it('bad flags fail before any request: retryable false, exit 6', async () => {
    await signIn();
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
