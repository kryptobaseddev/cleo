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
import { startAgentMbxLinkRefresh } from '../agentmbx-link-refresh.js';
import {
  AGENTMBX_LINK_FIX,
  readAgentMbxLinkStatus,
  W_AGENTMBX_NOT_LINKED,
} from '../agentmbx-link-status.js';
import { generateEd25519, generateX25519 } from '../crypto.js';
import type { FetchLike } from '../http.js';
import {
  AGENTMBX_CLOUD_AUDIENCE,
  ensureAgentMbxLinked,
  linkAgentMbxAfterLogin,
  NEXUS_HOST_ENROLMENTS_PATH,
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

/** A fake Nexus that answers with `route(path)` when it gives a response, else `answer`. */
function fakeNexus(answer: () => Response, route: (path: string) => Response | null = () => null) {
  const calls: Array<{ path: string; auth: string; body: unknown }> = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({
      path: url.pathname,
      auth: new Headers(init?.headers).get('authorization') ?? '',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return route(url.pathname) ?? answer();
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
    assertionOrigins: [API],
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

// ---- T15015: the silent link (account + Nexus presence) with a fake agentmbx and a fake Nexus ----

const ED = randomBytes(32).toString('base64url');
const X = randomBytes(32).toString('base64url');
const ENROLMENT = '0198a1b2-1111-7000-8000-00000000e001';

interface FakeHost {
  account: 'linked' | 'unlinked';
  presence: { linked: boolean; apiUrl: string | null };
  /** Exit of `agentmbx nexus link`. */
  nexusLinkExit?: number;
  missing?: boolean;
}

/** A fake agentmbx host answering every command the link uses. */
function fakeHost(h: FakeHost) {
  const calls: RunnerCall[] = [];
  const reply = (stdout: unknown, exitCode = 0) => ({
    missing: false,
    exitCode,
    stdout: `${typeof stdout === 'string' ? stdout : JSON.stringify(stdout)}\n`,
    stderr: '',
  });
  const runner: MbxRunner = async (args, opts) => {
    calls.push({ args, opts });
    if (h.missing) return { missing: true, exitCode: null, stdout: '', stderr: '' };
    const a = args.join(' ');
    if (a === 'status --json --schema mbx.status/v2') {
      return reply({
        schema: 'mbx.status/v2',
        cloud: { relay: null, account: h.account === 'linked' ? { id: 'acct_1' } : null },
      });
    }
    if (a === 'nexus status --json') {
      return reply({
        linked: h.presence.linked,
        enrolment_id: h.presence.linked ? ENROLMENT : null,
        api_url: h.presence.apiUrl,
        host_name: 'macbook',
        ed25519_pub: ED,
        x25519_pub: X,
      });
    }
    if (a === 'login --print-host-jwk') return reply(JWK);
    if (a === 'login --from-cleo') return reply({ ok: true, linked: true, host_id: 'hst_01ABC' });
    if (args[0] === 'nexus' && args[1] === 'link') return reply('', h.nexusLinkExit ?? 0);
    return reply('', 64);
  };
  return { runner, calls };
}

/** A fake Nexus answering the assertion and enrolment endpoints. */
function fakeNexusRoutes(enrol: () => Response = () => ok({ enrolment_id: ENROLMENT })) {
  return fakeNexus(
    () => fail(404, 'E_NOT_FOUND'),
    (path) =>
      path === NEXUS_HOST_ENROLMENTS_PATH
        ? enrol()
        : path === NEXUS_IDENTITY_ASSERTION_PATH
          ? ok({ assertion: ASSERTION })
          : null,
  );
}

const ensure = (fetch: FetchLike, runner: MbxRunner, origins: readonly string[] = [API]) =>
  ensureAgentMbxLinked({
    apiUrl: API,
    fetch,
    runner,
    deviceStore: store,
    store: new FileNexusTokenStore(join(dir, 'nexus-credentials.json')),
    sleep: async () => {},
    assertionOrigins: origins,
    platform: 'darwin',
  });

describe('ensureAgentMbxLinked (T15015)', () => {
  it('links an unlinked signed-in host: minted assertion, then host enrolment and agentmbx nexus link', async () => {
    const nexus = fakeNexusRoutes();
    const mbx = fakeHost({ account: 'unlinked', presence: { linked: false, apiUrl: null } });
    const r = await ensure(nexus.fetch, mbx.runner);
    expect(r).toEqual({
      state: 'linked',
      reason: null,
      hostId: 'hst_01ABC',
      presence: { state: 'linked', reason: null, enrolmentId: ENROLMENT },
    });

    const assertion = nexus.calls.find((c) => c.path === NEXUS_IDENTITY_ASSERTION_PATH);
    expect(assertion?.auth).toBe(`Bearer ${token}`);
    expect(assertion?.body).toEqual({ audience: AGENTMBX_CLOUD_AUDIENCE, host_jwk: JWK });
    const fromCleo = mbx.calls.find((c) => c.args.includes('--from-cleo'));
    expect(JSON.parse(fromCleo?.opts?.stdin ?? '')).toEqual({ assertion: ASSERTION });

    const enrol = nexus.calls.find((c) => c.path === NEXUS_HOST_ENROLMENTS_PATH);
    expect(enrol?.auth).toBe(`Bearer ${token}`);
    expect(enrol?.body).toEqual({
      host_name: 'macbook',
      platform: 'darwin',
      ed25519_pub: Buffer.from(ED, 'base64url').toString('base64'),
      x25519_pub: Buffer.from(X, 'base64url').toString('base64'),
    });
    expect(mbx.calls.find((c) => c.args[0] === 'nexus' && c.args[1] === 'link')?.args).toEqual([
      'nexus',
      'link',
      '--enrolment',
      ENROLMENT,
      '--api-url',
      API,
    ]);
    for (const c of mbx.calls) {
      expect(c.args.join(' ')).not.toContain('cnx_d1_');
      expect(c.opts?.stdin ?? '').not.toContain('cnx_d1_');
    }
  });

  it('is idempotent: an already linked host makes no Nexus request', async () => {
    const nexus = fakeNexusRoutes();
    const mbx = fakeHost({ account: 'linked', presence: { linked: true, apiUrl: API } });
    const r = await ensure(nexus.fetch, mbx.runner);
    expect(r.state).toBe('linked');
    expect(r.presence?.state).toBe('linked');
    expect(r.fix).toBeUndefined();
    expect(nexus.calls).toHaveLength(0);
    expect(mbx.calls.some((c) => c.args.includes('--from-cleo'))).toBe(false);
  });

  it('skips the account step off production with a reason and the repair, still enrolling presence', async () => {
    const nexus = fakeNexusRoutes();
    const mbx = fakeHost({ account: 'unlinked', presence: { linked: false, apiUrl: null } });
    const r = await ensure(nexus.fetch, mbx.runner, ['https://api.cleocode.dev']);
    expect(r.state).toBe('skipped');
    expect(r.reason).toContain('production Cleo Nexus');
    expect(r.fix).toBe(AGENTMBX_LINK_FIX);
    expect(r.presence?.state).toBe('linked');
    expect(nexus.calls.some((c) => c.path === NEXUS_IDENTITY_ASSERTION_PATH)).toBe(false);
  });

  it('degrades with a warning while Nexus has no device-credential enrolment (404)', async () => {
    const nexus = fakeNexusRoutes(() => fail(404, 'E_NOT_FOUND'));
    const mbx = fakeHost({ account: 'linked', presence: { linked: false, apiUrl: null } });
    const r = await ensure(nexus.fetch, mbx.runner);
    expect(r.presence?.state).toBe('skipped');
    expect(r.presence?.reason).toContain('does not accept device-credential host enrolments');
    expect(r.fix).toBe(AGENTMBX_LINK_FIX);
    expect(mbx.calls.some((c) => c.args[0] === 'nexus' && c.args[1] === 'link')).toBe(false);
  });

  it('a failed agentmbx nexus link is a failed presence step, never a throw', async () => {
    const nexus = fakeNexusRoutes();
    const mbx = fakeHost({
      account: 'linked',
      presence: { linked: false, apiUrl: null },
      nexusLinkExit: 2,
    });
    const r = await ensure(nexus.fetch, mbx.runner);
    expect(r.presence?.state).toBe('failed');
    expect(r.presence?.reason).toContain('agentmbx nexus link failed (exit 2)');
    expect(r.fix).toBe(AGENTMBX_LINK_FIX);
  });
});

describe('readAgentMbxLinkStatus (T15015)', () => {
  it('warns with the repair when a signed-in host is unlinked', async () => {
    const mbx = fakeHost({ account: 'unlinked', presence: { linked: false, apiUrl: null } });
    const s = await readAgentMbxLinkStatus({ apiUrl: API, signedIn: true, runner: mbx.runner });
    expect(s?.account).toBe('unlinked');
    expect(s?.presence).toBe('unlinked');
    expect(s?.warning?.code).toBe(W_AGENTMBX_NOT_LINKED);
    expect(s?.warning?.message).toContain(`Repair: ${AGENTMBX_LINK_FIX}`);
  });

  it('has no warning when linked, and nothing to say without agentmbx or a sign-in', async () => {
    const linked = fakeHost({ account: 'linked', presence: { linked: true, apiUrl: API } });
    expect(
      (await readAgentMbxLinkStatus({ apiUrl: API, signedIn: true, runner: linked.runner }))
        ?.warning,
    ).toBeNull();
    const missing = fakeHost({
      account: 'unlinked',
      presence: { linked: false, apiUrl: null },
      missing: true,
    });
    expect(
      await readAgentMbxLinkStatus({ apiUrl: API, signedIn: true, runner: missing.runner }),
    ).toBeNull();
    // Signed in means the device store file exists.
    expect(
      await readAgentMbxLinkStatus({
        apiUrl: API,
        deviceFile: join(dir, 'absent-device.json'),
        runner: linked.runner,
      }),
    ).toBeNull();
    expect(
      (
        await readAgentMbxLinkStatus({
          apiUrl: API,
          deviceFile: join(dir, 'nexus-device.json'),
          runner: linked.runner,
        })
      )?.account,
    ).toBe('linked');
  });
});

describe('startAgentMbxLinkRefresh (T15015)', () => {
  it('spawns at most once per window and never under a test runner or CI', () => {
    const spawned: number[] = [];
    const spawnWorker = () => spawned.push(1);
    const now = () => new Date('2026-12-17T12:00:00Z');
    const env = {};
    expect(startAgentMbxLinkRefresh({ env, cleoHome: dir, now, spawnWorker })).toBe('spawned');
    expect(startAgentMbxLinkRefresh({ env, cleoHome: dir, now, spawnWorker })).toBe('throttled');
    expect(
      startAgentMbxLinkRefresh({
        env,
        cleoHome: dir,
        now: () => new Date('2026-12-17T13:00:01Z'),
        spawnWorker,
      }),
    ).toBe('spawned');
    expect(spawned).toHaveLength(2);
    for (const e of [{ VITEST: 'true' }, { CI: 'true' }, { CLEO_AGENTMBX_DISABLE: '1' }]) {
      expect(startAgentMbxLinkRefresh({ env: e, cleoHome: dir, now, spawnWorker })).toBe('skipped');
    }
    expect(spawned).toHaveLength(2);
  });
});
