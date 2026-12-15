/**
 * The post-login AgentMBX link (T14917, AgentMBX D048/T799): the host key is
 * read from agentmbx, Nexus is asked for an assertion with the device
 * credential, and the assertion reaches `agentmbx login --from-cleo` on stdin
 * only. The `cnx_d1_` credential never reaches the agentmbx child, and no
 * failure throws.
 *
 * @task T14917
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MbxRunner, MbxRunOptions } from '../../orchestrate/agentmbx.js';
import { generateEd25519, generateX25519 } from '../crypto.js';
import type { FetchLike } from '../http.js';
import {
  AGENTMBX_CLOUD_AUDIENCE,
  linkAgentMbxAfterLogin,
  NEXUS_IDENTITY_ASSERTION_PATH,
} from '../nexus-agentmbx-link.js';
import { FileNexusTokenStore } from '../nexus-credentials.js';
import { applyEnrolment, NexusDeviceEnrolment, NexusDeviceStore } from '../nexus-device.js';
import { uuidv7 } from '../uuidv7.js';

const API = 'https://api.nexus.test';
const USER = '0198a1b2-0000-7000-8000-00000000000a';
const JWK = { kty: 'OKP', crv: 'Ed25519', x: randomBytes(32).toString('base64url') };
const ASSERTION = 'eyJhbGciOiJFZERTQSJ9.eyJhdWQiOiJhZ2VudG1ieC1jbG91ZCJ9.c2lnbmF0dXJl';

let dir: string;
let store: NexusDeviceStore;
let token: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'nexus-agentmbx-'));
  store = new NexusDeviceStore(join(dir, 'nexus-device.json'));
  token = `cnx_d1_${randomBytes(32).toString('base64url')}`;
  const enc = generateX25519();
  const sig = generateEd25519();
  const entry = applyEnrolment(
    null,
    new NexusDeviceEnrolment({
      deviceId: uuidv7(),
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
        credentialId: uuidv7(),
        token,
        profile: 'device',
        scopes: ['account:read'],
        createdAt: new Date().toISOString(),
      },
    }),
  );
  await store.update((tx) => tx.set(API, USER, entry));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface RunnerCall {
  args: readonly string[];
  opts: MbxRunOptions | undefined;
}

/** A fake agentmbx: prints the host key, and answers `--from-cleo` with `fromCleo`. */
function fakeAgentMbx(fromCleo: { exit: number; stdout: string } | 'missing') {
  const calls: RunnerCall[] = [];
  const runner: MbxRunner = async (args, opts) => {
    calls.push({ args, opts });
    if (fromCleo === 'missing') return { missing: true, exitCode: null, stdout: '', stderr: '' };
    if (args.includes('--print-host-jwk')) {
      return { missing: false, exitCode: 0, stdout: `${JSON.stringify(JWK)}\n`, stderr: '' };
    }
    return { missing: false, exitCode: fromCleo.exit, stdout: fromCleo.stdout, stderr: '' };
  };
  return { runner, calls };
}

/** A fake Nexus that answers the assertion endpoint with `answer`. */
function fakeNexus(answer: () => Response) {
  const calls: Array<{ path: string; auth: string; body: unknown }> = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({
      path: url.pathname,
      auth: new Headers(init?.headers).get('authorization') ?? '',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return answer();
  };
  return { fetch, calls };
}

const ok = (data: unknown): Response =>
  new Response(JSON.stringify({ success: true, data, meta: { requestId: 'r' } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const fail = (status: number, code: string): Response =>
  new Response(JSON.stringify({ success: false, error: { code, message: 'no', requestId: 'r' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const link = (fetch: FetchLike, runner: MbxRunner) =>
  linkAgentMbxAfterLogin({
    apiUrl: API,
    fetch,
    runner,
    deviceStore: store,
    store: new FileNexusTokenStore(join(dir, 'nexus-credentials.json')),
    sleep: async () => {},
  });

describe('linkAgentMbxAfterLogin (T14917)', () => {
  it('links: assertion asked with the host key, handed over stdin, credential never given to agentmbx', async () => {
    const nexus = fakeNexus(() => ok({ assertion: ASSERTION }));
    const mbx = fakeAgentMbx({
      exit: 0,
      stdout: '{"ok":true,"linked":true,"host":"mac","host_id":"hst_01ABC"}\n',
    });
    const r = await link(nexus.fetch, mbx.runner);
    expect(r).toEqual({ state: 'linked', reason: null, hostId: 'hst_01ABC' });

    const asked = nexus.calls.filter((c) => c.path === NEXUS_IDENTITY_ASSERTION_PATH);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.auth).toBe(`Bearer ${token}`);
    expect(asked[0]?.body).toEqual({ audience: AGENTMBX_CLOUD_AUDIENCE, host_jwk: JWK });

    const fromCleo = mbx.calls.find((c) => c.args.includes('--from-cleo'));
    expect(fromCleo?.args).toEqual(['login', '--from-cleo']);
    expect(JSON.parse(fromCleo?.opts?.stdin ?? '')).toEqual({ assertion: ASSERTION });
    // The device credential reaches neither argv nor stdin of any agentmbx call.
    for (const c of mbx.calls) {
      expect(c.args.join(' ')).not.toContain('cnx_d1_');
      expect(c.opts?.stdin ?? '').not.toContain('cnx_d1_');
    }
  });

  it('skips without agentmbx and makes no Nexus request', async () => {
    const nexus = fakeNexus(() => ok({ assertion: ASSERTION }));
    const r = await link(nexus.fetch, fakeAgentMbx('missing').runner);
    expect(r.state).toBe('skipped');
    expect(r.reason).toContain('not installed');
    expect(nexus.calls.filter((c) => c.path === NEXUS_IDENTITY_ASSERTION_PATH)).toHaveLength(0);
  });

  it('skips when Nexus has no assertion endpoint yet (404)', async () => {
    const mbx = fakeAgentMbx({ exit: 0, stdout: '' });
    const r = await link(fakeNexus(() => fail(404, 'E_NOT_FOUND')).fetch, mbx.runner);
    expect(r.state).toBe('skipped');
    expect(r.reason).toContain('does not issue AgentMBX assertions');
    expect(mbx.calls.some((c) => c.args.includes('--from-cleo'))).toBe(false);
  });

  it('fails without throwing when Nexus refuses or agentmbx-cloud is unreachable (exit 3)', async () => {
    const refused = await link(
      fakeNexus(() => fail(403, 'E_FORBIDDEN')).fetch,
      fakeAgentMbx({ exit: 0, stdout: '' }).runner,
    );
    expect(refused.state).toBe('failed');
    expect(refused.reason).toContain('HTTP 403');

    const unreachable = await link(
      fakeNexus(() => ok({ assertion: ASSERTION })).fetch,
      fakeAgentMbx({
        exit: 3,
        stdout: '{"ok":false,"linked":false,"reason":"NEXUS_KEYS_UNAVAILABLE"}\n',
      }).runner,
    );
    expect(unreachable).toEqual({
      state: 'failed',
      reason:
        'agentmbx login --from-cleo could not reach the AgentMBX cloud: NEXUS_KEYS_UNAVAILABLE',
      hostId: null,
    });
    expect(unreachable.reason).not.toContain('cnx_d1_');
  });

  it('refuses an answer that is not a compact JWS (never hands it to agentmbx)', async () => {
    const mbx = fakeAgentMbx({ exit: 0, stdout: '' });
    const r = await link(fakeNexus(() => ok({ assertion: token })).fetch, mbx.runner);
    expect(r.state).toBe('failed');
    expect(mbx.calls.some((c) => c.args.includes('--from-cleo'))).toBe(false);
  });
});
