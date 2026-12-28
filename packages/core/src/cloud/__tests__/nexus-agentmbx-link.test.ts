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
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MbxRunner, MbxRunOptions } from '../../orchestrate/agentmbx.js';
import { AGENTMBX_LINK_STAMP_FILE, startAgentMbxLinkRefresh } from '../agentmbx-link-refresh.js';
import {
  AGENTMBX_LINK_FIX,
  readAgentMbxLastAttempt,
  readAgentMbxLinkStatus,
  W_AGENTMBX_NOT_LINKED,
} from '../agentmbx-link-status.js';
import { generateEd25519, generateX25519 } from '../crypto.js';
import type { FetchLike } from '../http.js';
import {
  AGENTMBX_CLOUD_AUDIENCE,
  ensureAgentMbxLinked,
  linkAgentMbxAfterLogin,
  NEXUS_HOST_ENROLMENT_CHALLENGE_PATH,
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

const fail = (
  status: number,
  code: string,
  message = 'no',
  details?: Record<string, unknown>,
): Response =>
  new Response(
    JSON.stringify({ success: false, error: { code, message, requestId: 'r', details } }),
    { status, headers: { 'content-type': 'application/json' } },
  );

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
  /** What `agentmbx nexus enrol-proof` prints; absent on a version without it (exit 64). */
  proof?: Record<string, string>;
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
    if (args[1] === 'enrol-proof' && h.proof) return reply(h.proof);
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

const ensure = (
  fetch: FetchLike,
  runner: MbxRunner,
  /** `null`: not injected, the production-only default applies. */
  origins: readonly string[] | null = [API],
  apiUrl = API,
) =>
  ensureAgentMbxLinked({
    apiUrl,
    fetch,
    runner,
    deviceStore: store,
    store: new FileNexusTokenStore(join(dir, 'nexus-credentials.json')),
    sleep: async () => {},
    assertionOrigins: origins ?? undefined,
    platform: 'darwin',
    lastAttemptFile: join(dir, 'agentmbx-link-last.json'),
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

  it('by default trusts only the production Nexus for the account step', async () => {
    // Off production, with no injected origins: skipped with the reason.
    const staging = await ensure(
      fakeNexusRoutes().fetch,
      fakeHost({ account: 'unlinked', presence: { linked: true, apiUrl: API } }).runner,
      null,
    );
    expect(staging.state).toBe('skipped');
    expect(staging.reason).toContain(NEXUS_DEFAULT_API_URL);
    expect(staging.fix).toBe(AGENTMBX_LINK_FIX);

    // On production, with no injected origins: the assertion is minted and used.
    const sealed = await store.get(API, USER);
    if (sealed === null) throw new Error('fixture device entry missing');
    const entry = sealed.unseal();
    await store.update((tx) => tx.set(NEXUS_DEFAULT_API_URL, USER, entry));
    const nexus = fakeNexusRoutes();
    const mbx = fakeHost({
      account: 'unlinked',
      presence: { linked: true, apiUrl: NEXUS_DEFAULT_API_URL },
    });
    const prod = await ensure(nexus.fetch, mbx.runner, null, NEXUS_DEFAULT_API_URL);
    expect(prod.state).toBe('linked');
    expect(prod.fix).toBeUndefined();
    expect(nexus.calls.some((c) => c.path === NEXUS_IDENTITY_ASSERTION_PATH)).toBe(true);
    expect(mbx.calls.some((c) => c.args.includes('--from-cleo'))).toBe(true);
  });

  it('links to the existing enrolment when Nexus answers 409 host-already-enrolled', async () => {
    const EXISTING = '0198a1b2-2222-7000-8000-00000000e002';
    const nexus = fakeNexusRoutes(() =>
      fail(409, 'E_CONFLICT', 'this host key is already enrolled in this organization', {
        reason: 'host-already-enrolled',
        enrolmentId: EXISTING,
      }),
    );
    const mbx = fakeHost({ account: 'linked', presence: { linked: false, apiUrl: null } });
    const r = await ensure(nexus.fetch, mbx.runner);
    expect(r.presence).toEqual({ state: 'linked', reason: null, enrolmentId: EXISTING });
    expect(r.fix).toBeUndefined();
    expect(mbx.calls.find((c) => c.args[0] === 'nexus' && c.args[1] === 'link')?.args).toEqual([
      'nexus',
      'link',
      '--enrolment',
      EXISTING,
      '--api-url',
      API,
    ]);
    // A 409 without the enrolment id is still a failure with its reason.
    const bare = await ensure(
      fakeNexusRoutes(() => fail(409, 'E_CONFLICT', 'conflict')).fetch,
      fakeHost({ account: 'linked', presence: { linked: false, apiUrl: null } }).runner,
    );
    expect(bare.presence?.state).toBe('failed');
  });

  it('tells a missing personal organization apart from an undeployed endpoint (404)', async () => {
    const mbx = fakeHost({ account: 'linked', presence: { linked: false, apiUrl: null } });
    const r = await ensure(
      fakeNexusRoutes(() => fail(404, 'E_NOT_FOUND', 'organization not found')).fetch,
      mbx.runner,
    );
    expect(r.presence?.state).toBe('failed');
    expect(r.presence?.reason).toContain('no personal organization');
    expect(r.presence?.reason).not.toContain('does not accept');
  });

  it('degrades with a warning while Nexus has no device-credential enrolment (404)', async () => {
    const nexus = fakeNexusRoutes(() => fail(404, 'E_NOT_FOUND', 'route not found'));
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

describe('signed host enrolment (T16169)', () => {
  const unlinked = { account: 'linked', presence: { linked: false, apiUrl: null } } as const;
  const proof = { signature: 'c2ln', ed25519_pub: ED, x25519_pub: X };
  /** A Nexus that issues nonce-1, nonce-2, ... and answers each enrolment with `enrol(n)`. */
  const signing = (enrol: (n: number) => Response = () => ok({ enrolment_id: ENROLMENT })) => {
    let nonces = 0;
    let enrolments = 0;
    return fakeNexus(
      () => fail(404, 'E_NOT_FOUND'),
      (path) => {
        if (path === NEXUS_HOST_ENROLMENT_CHALLENGE_PATH) {
          nonces += 1;
          return ok({ nonce: `nonce-${nonces}`, expires_in: 300 });
        }
        if (path !== NEXUS_HOST_ENROLMENTS_PATH) return null;
        enrolments += 1;
        return enrol(enrolments);
      },
    );
  };
  const enrolled = (nexus: ReturnType<typeof fakeNexus>) =>
    nexus.calls
      .filter((c) => c.path === NEXUS_HOST_ENROLMENTS_PATH)
      .map((c) => (c.body as { proof?: unknown }).proof);

  it('has AgentMBX sign the nonce for this user and address, and sends the signature', async () => {
    const nexus = signing();
    // The same keys in another spelling are the same keys.
    const mbx = fakeHost({
      ...unlinked,
      proof: { ...proof, ed25519_pub: Buffer.from(ED, 'base64url').toString('base64') },
    });
    const r = await ensure(nexus.fetch, mbx.runner);
    expect(r.presence).toEqual({ state: 'linked', reason: null, enrolmentId: ENROLMENT });
    expect(nexus.calls.find((c) => c.path === NEXUS_HOST_ENROLMENT_CHALLENGE_PATH)?.body).toEqual({
      ed25519_pub: Buffer.from(ED, 'base64url').toString('base64'),
    });
    expect(mbx.calls.find((c) => c.args[1] === 'enrol-proof')?.args.slice(2)).toEqual([
      '--api',
      API,
      '--org',
      'personal',
      '--user',
      USER,
      '--nonce',
      'nonce-1',
    ]);
    expect(enrolled(nexus)).toEqual([{ nonce: 'nonce-1', signature: 'c2ln' }]);
  });

  it('enrols nothing when AgentMBX signed with other keys', async () => {
    for (const other of ['ed25519_pub', 'x25519_pub']) {
      const nexus = signing();
      const mbx = fakeHost({
        ...unlinked,
        proof: { ...proof, [other]: randomBytes(32).toString('base64url') },
      });
      const r = await ensure(nexus.fetch, mbx.runner);
      expect(r.presence?.state).toBe('failed');
      expect(r.presence?.reason).toContain('signed with other keys');
      expect(enrolled(nexus)).toEqual([]);
    }
  });

  it('enrols unsigned with an older AgentMBX, and names the version when Nexus needs the signature', async () => {
    const accepting = signing();
    const r = await ensure(accepting.fetch, fakeHost(unlinked).runner);
    expect(r.presence?.state).toBe('linked');
    expect(enrolled(accepting)).toEqual([undefined]);

    const requiring = signing(() =>
      fail(403, 'E_FORBIDDEN', 'the device itself has to sign', { reason: 'host-proof-required' }),
    );
    const refused = await ensure(requiring.fetch, fakeHost(unlinked).runner);
    expect(refused.presence?.state).toBe('failed');
    expect(refused.presence?.reason).toContain('install agentmbx 0.5.125 or newer');
  });

  it('enrols unsigned with a Nexus that issues no nonce, without asking AgentMBX to sign', async () => {
    const nexus = fakeNexusRoutes();
    const mbx = fakeHost({ ...unlinked, proof });
    expect((await ensure(nexus.fetch, mbx.runner)).presence?.state).toBe('linked');
    expect(enrolled(nexus)).toEqual([undefined]);
    expect(mbx.calls.some((c) => c.args[1] === 'enrol-proof')).toBe(false);
  });

  it('never passes a nonce to AgentMBX that reads as an option', async () => {
    const nexus = fakeNexus(
      () => fail(404, 'E_NOT_FOUND'),
      (path) =>
        path === NEXUS_HOST_ENROLMENT_CHALLENGE_PATH ? ok({ nonce: '--api=https://x' }) : null,
    );
    const mbx = fakeHost({ ...unlinked, proof });
    expect((await ensure(nexus.fetch, mbx.runner)).presence?.state).toBe('failed');
    expect(mbx.calls.some((c) => c.args[1] === 'enrol-proof')).toBe(false);
  });

  it('retries once with a new nonce when the first expired, and not twice', async () => {
    const expired = () => fail(403, 'E_FORBIDDEN', 'too old', { reason: 'host-proof-expired' });
    const once = signing((n) => (n === 1 ? expired() : ok({ enrolment_id: ENROLMENT })));
    const r = await ensure(once.fetch, fakeHost({ ...unlinked, proof }).runner);
    expect(r.presence?.state).toBe('linked');
    expect(enrolled(once)).toEqual([
      { nonce: 'nonce-1', signature: 'c2ln' },
      { nonce: 'nonce-2', signature: 'c2ln' },
    ]);

    const always = signing(expired);
    const failed = await ensure(always.fetch, fakeHost({ ...unlinked, proof }).runner);
    expect(failed.presence?.state).toBe('failed');
    expect(enrolled(always)).toHaveLength(2);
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

describe('last link attempt (T15015)', () => {
  it('doctor and cloud status say why the last attempt did not link', async () => {
    const mbx = fakeHost({
      account: 'linked',
      presence: { linked: false, apiUrl: null },
      nexusLinkExit: 2,
    });
    await ensure(fakeNexusRoutes().fetch, mbx.runner);
    const file = join(dir, 'agentmbx-link-last.json');
    const last = readAgentMbxLastAttempt(file);
    expect(last?.account).toBeNull();
    expect(last?.presence).toContain('agentmbx nexus link failed (exit 2)');
    const s = await readAgentMbxLinkStatus({
      apiUrl: API,
      signedIn: true,
      runner: mbx.runner,
      lastAttemptFile: file,
    });
    expect(s?.lastAttempt).toEqual(last);
    expect(s?.warning?.message).toContain(
      `Last attempt ${last?.at}: agentmbx nexus link failed (exit 2)`,
    );
  });
});

describe('startAgentMbxLinkRefresh (T15015)', () => {
  it('never spawns while another call holds the claim lock, and clears a stale lock', () => {
    const spawned: number[] = [];
    const spawnWorker = () => spawned.push(1);
    const now = new Date('2026-12-17T12:00:00Z');
    const lock = join(dir, `${AGENTMBX_LINK_STAMP_FILE}.lock`);
    writeFileSync(lock, '');
    utimesSync(lock, now, now);
    const at = () => now;
    expect(startAgentMbxLinkRefresh({ env: {}, cleoHome: dir, now: at, spawnWorker })).toBe(
      'throttled',
    );
    expect(spawned).toHaveLength(0);
    const later = () => new Date('2026-12-17T12:05:00Z');
    // The stale lock is removed; the next call claims the window.
    expect(startAgentMbxLinkRefresh({ env: {}, cleoHome: dir, now: later, spawnWorker })).toBe(
      'throttled',
    );
    expect(startAgentMbxLinkRefresh({ env: {}, cleoHome: dir, now: later, spawnWorker })).toBe(
      'spawned',
    );
    expect(existsSync(lock)).toBe(false);
    expect(spawned).toHaveLength(1);
  });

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
