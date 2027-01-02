/**
 * Nexus JWKS verifier tests (Unified MCP Hub Phase 1.6c, T14846).
 *
 * Tokens are signed exactly as cleo-nexus signJws does (host-grants.ts @ 0ad302f):
 * header { alg: 'EdDSA', typ, kid }, input b64u(JSON(header)) + '.' + b64u(JSON(claims)),
 * raw Ed25519 signature base64url. The key set mirrors relayKeySet (relay-signing.ts):
 * { keys: [{ kid, kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', x, status }] }.
 */

import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import type { DispatchRequest, DispatchResponse } from '@cleocode/contracts/gateway';
import { describe, expect, it } from 'vitest';
import type { GatewayHandler } from '../../gateway-handler.js';
import {
  type CleoRpcCaller,
  CleoRpcKeySourceUnavailableError,
  type CleoRpcMutationGrant,
  type CleoRpcRequest,
  cleoRpcArgsSha256,
  createCleoRpcHandler,
} from '../cleo-rpc.js';
import {
  CLEO_RPC_CONFIRM_TYP,
  CLEO_RPC_GRANT_TYP,
  createNexusCleoRpcVerifiers,
  type NexusCleoRpcVerifierOptions,
  type NexusFetch,
  type NexusJwksErrorRecord,
  parseNexusRelayKeySet,
  readNexusBodyCapped,
} from '../nexus-jwks.js';

const ISS = 'https://api.nexus.test';
const KEYS_URL = ISS + '/.well-known/nexus-relay-keys.json';
const NOW_MS = Date.parse('2026-12-12T12:00:00Z');
const NOW_S = Math.floor(NOW_MS / 1000);
const ORG = 'org-a';
const PROJ = 'relay-slug-1';
const AGENT = 'grok-bot';

interface TestKey {
  kid: string;
  privateKey: KeyObject;
  x: string;
}

function makeKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { kid, privateKey, x: publicKey.export({ format: 'jwk' }).x as string };
}

const b64u = (v: string | Uint8Array) => Buffer.from(v).toString('base64url');

/** cleo-nexus signJws, byte for byte. */
function signJws(
  key: TestKey,
  typ: string,
  claims: object,
  header: Record<string, unknown> = { alg: 'EdDSA', typ, kid: key.kid },
): string {
  const input = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(claims));
  return (
    input + '.' + sign(null, Buffer.from(input, 'ascii'), key.privateKey).toString('base64url')
  );
}

/** cleo-nexus RelayJwk. */
const jwk = (k: TestKey, status: 'active' | 'retired' = 'active') => ({
  kid: k.kid,
  kty: 'OKP',
  crv: 'Ed25519',
  alg: 'EdDSA',
  use: 'sig',
  x: k.x,
  status,
});

function keyServer(initial: { keys: unknown[] }) {
  const state = {
    body: initial as unknown,
    calls: 0,
    status: 200,
    fail: false,
    urls: [] as string[],
  };
  const fetch: NexusFetch = async (url) => {
    state.calls++;
    state.urls.push(url);
    if (state.fail) throw new Error('ECONNREFUSED secret-ish detail');
    return {
      ok: state.status >= 200 && state.status < 300,
      status: state.status,
      text: async () => JSON.stringify(state.body),
    };
  };
  return { state, fetch };
}

function confirmClaims(over: Record<string, unknown> = {}) {
  // cleo-nexus mintConfirm claim set.
  return {
    iss: ISS,
    iat: NOW_S,
    exp: NOW_S + 300,
    jti: 'ct-1',
    op: 'tasks.delete',
    args_sha256: cleoRpcArgsSha256({ taskId: 'T1' }),
    caller: AGENT,
    org_id: ORG,
    project_id: PROJ,
    client_id: 'client-1',
    token_id: 'tok-1',
    ...over,
  };
}

function grantClaims(over: Record<string, unknown> = {}) {
  // cleo-nexus mutationGrant claim set.
  return {
    iss: ISS,
    iat: NOW_S,
    exp: NOW_S + 300,
    jti: 'gj-1',
    single_use: true,
    grant_id: 'grant-1',
    org_id: ORG,
    project_id: PROJ,
    agent_label: AGENT,
    op: 'tasks.add',
    args_sha256: cleoRpcArgsSha256({ title: 'x' }),
    ...over,
  };
}

const grantOf = (signature: string, grantId = 'grant-1'): CleoRpcMutationGrant => ({
  grant_id: grantId,
  signature,
  expires_at: new Date(NOW_MS + 300_000).toISOString(),
});

const DUMMY_REQ = {} as CleoRpcRequest;

function setup(
  keys: unknown[],
  over: Partial<NexusCleoRpcVerifierOptions> = {},
  clock: { t: number } = { t: NOW_MS },
) {
  const server = keyServer({ keys });
  const errors: NexusJwksErrorRecord[] = [];
  const v = createNexusCleoRpcVerifiers({
    nexusApiUrl: ISS,
    fetch: server.fetch,
    now: () => clock.t,
    onError: (e) => errors.push(e),
    ...over,
  });
  return { v, server, errors, clock };
}

describe('createNexusCleoRpcVerifiers configuration', () => {
  it('normalizes the issuer (no trailing slash) and derives the key-set URL', () => {
    const v = createNexusCleoRpcVerifiers({
      nexusApiUrl: ISS + '//',
      fetch: keyServer({ keys: [] }).fetch,
    });
    expect(v.issuer).toBe(ISS);
    expect(v.keysUrl).toBe(KEYS_URL);
  });

  it.each([
    ['missing', undefined],
    ['blank', '  '],
    ['not a URL', 'nexus'],
    ['http', 'http://api.nexus.test'],
    ['credentials', 'https://u:p@api.nexus.test'],
    ['http localhost without the flag', 'http://localhost:8787'],
  ])('rejects nexusApiUrl %s', (_n, url) => {
    expect(() => createNexusCleoRpcVerifiers({ nexusApiUrl: url as unknown as string })).toThrow(
      TypeError,
    );
  });

  it('allows http only for localhost with allowInsecureLocalhost', () => {
    for (const host of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787']) {
      const v = createNexusCleoRpcVerifiers({
        nexusApiUrl: 'http://' + host,
        allowInsecureLocalhost: true,
      });
      expect(v.keysUrl).toBe('http://' + host + '/.well-known/nexus-relay-keys.json');
    }
    expect(() =>
      createNexusCleoRpcVerifiers({ nexusApiUrl: 'http://10.0.0.1', allowInsecureLocalhost: true }),
    ).toThrow(TypeError);
  });

  it('uses an explicit https keysUrl and refuses an http one', async () => {
    const k = makeKey('k1');
    const { v, server } = setup([jwk(k)], { keysUrl: 'https://keys.nexus.test/jwks.json' });
    expect(await v.getAllowedSenderKeyIds()).toEqual(['k1']);
    expect(server.state.urls).toEqual(['https://keys.nexus.test/jwks.json']);
    expect(() =>
      createNexusCleoRpcVerifiers({ nexusApiUrl: ISS, keysUrl: 'http://keys.nexus.test/j' }),
    ).toThrow(TypeError);
  });
});

describe('parseNexusRelayKeySet', () => {
  it('keeps active and retired Ed25519 sig keys and skips everything else', () => {
    const a = makeKey('active');
    const r = makeKey('retired');
    const x = generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }).x as string;
    const set = parseNexusRelayKeySet({
      keys: [
        jwk(a),
        jwk(r, 'retired'),
        { ...jwk(makeKey('enc')), use: 'enc' },
        { ...jwk(makeKey('hs')), alg: 'HS256' },
        { ...jwk(makeKey('revoked')), status: 'revoked' },
        { kid: 'xkey', kty: 'OKP', crv: 'X25519', x, use: 'sig' },
        { kid: 'rsa', kty: 'RSA', n: 'abc', e: 'AQAB' },
        { ...jwk(makeKey('priv')), d: 'AAAA' },
        { ...jwk(makeKey('short')), x: 'AAAA' },
        { kty: 'OKP', crv: 'Ed25519', x: a.x },
        'junk',
        null,
      ],
    });
    expect([...(set?.keys() ?? [])]).toEqual(['active', 'retired']);
  });

  it('drops a kid published twice and refuses a non-key-set body', () => {
    const a = makeKey('dup');
    expect(parseNexusRelayKeySet({ keys: [jwk(a), jwk(makeKey('dup'))] })?.size).toBe(0);
    expect(parseNexusRelayKeySet({ nope: [] })).toBeNull();
    expect(parseNexusRelayKeySet([])).toBeNull();
  });
});

describe('verifyConfirmTicket / verifyMutationGrant', () => {
  const active = makeKey('nx-active');
  const retired = makeKey('nx-retired');
  const keys = [jwk(active), jwk(retired, 'retired')];

  it('verifies a Nexus confirm ticket and returns exactly the typed claims', async () => {
    const { v } = setup(keys);
    const claims = await v.verifyConfirmTicket(
      signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims()),
      DUMMY_REQ,
    );
    expect(claims).toEqual({
      jti: 'ct-1',
      op: 'tasks.delete',
      args_sha256: cleoRpcArgsSha256({ taskId: 'T1' }),
      caller: AGENT,
      org_id: ORG,
      project_id: PROJ,
      exp: NOW_S + 300,
    });
  });

  it('verifies a Nexus mutation grant from mutation_grant.signature', async () => {
    const { v } = setup(keys);
    const claims = await v.verifyMutationGrant(
      grantOf(signJws(active, CLEO_RPC_GRANT_TYP, grantClaims())),
      DUMMY_REQ,
    );
    expect(claims).toEqual({
      exp: NOW_S + 300,
      org_id: ORG,
      project_id: PROJ,
      agent_label: AGENT,
      op: 'tasks.add',
      args_sha256: cleoRpcArgsSha256({ title: 'x' }),
      jti: 'gj-1',
      single_use: true,
    });
  });

  it('preserves Nexus-signed owner delegation and its explicit operation scope', async () => {
    const { v } = setup(keys);
    const claims = await v.verifyMutationGrant(
      grantOf(
        signJws(
          active,
          CLEO_RPC_GRANT_TYP,
          grantClaims({
            delegated_by: 'owner',
            delegator: { owner_id: 'owner-1' },
            rule_id: 'rule-claim-override',
            rule_operations: ['tasks.claim'],
          }),
        ),
      ),
      DUMMY_REQ,
    );
    expect(claims).toMatchObject({
      delegated_by: 'owner',
      delegator: { owner_id: 'owner-1' },
      rule_id: 'rule-claim-override',
      rule_operations: ['tasks.claim'],
    });
  });

  it('accepts tokens signed by the retired key during a rotation overlap', async () => {
    const { v } = setup(keys);
    expect(
      await v.verifyConfirmTicket(
        signJws(retired, CLEO_RPC_CONFIRM_TYP, confirmClaims()),
        DUMMY_REQ,
      ),
    ).not.toBeNull();
    expect(await v.getAllowedSenderKeyIds()).toEqual(['nx-active', 'nx-retired']);
  });

  it('caches the key set for its TTL, then refetches', async () => {
    const { v, server, clock } = setup(keys, { cacheTtlMs: 60_000 });
    const t = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims({ exp: NOW_S + 3600 }));
    await v.verifyConfirmTicket(t, DUMMY_REQ);
    await v.verifyConfirmTicket(t, DUMMY_REQ);
    expect(server.state.calls).toBe(1);
    clock.t = NOW_MS + 61_000;
    expect(await v.verifyConfirmTicket(t, DUMMY_REQ)).not.toBeNull();
    expect(server.state.calls).toBe(2);
  });

  it('refreshes once on a new kid (rotation), rate-limited', async () => {
    const { v, server, clock } = setup([jwk(active)], { minRefreshIntervalMs: 30_000 });
    const t1 = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims({ exp: NOW_S + 3600 }));
    expect(await v.verifyConfirmTicket(t1, DUMMY_REQ)).not.toBeNull();
    // Nexus rotates: new active key, old one retired.
    const next = makeKey('nx-next');
    server.state.body = { keys: [jwk(next), jwk(active, 'retired')] };
    clock.t = NOW_MS + 31_000;
    const t2 = signJws(next, CLEO_RPC_CONFIRM_TYP, confirmClaims({ exp: NOW_S + 3600 }));
    expect(await v.verifyConfirmTicket(t2, DUMMY_REQ)).not.toBeNull();
    expect(server.state.calls).toBe(2);
    // An unknown kid right after: no new fetch inside the rate-limit gap, refused.
    const stranger = makeKey('nx-unknown');
    const t3 = signJws(stranger, CLEO_RPC_CONFIRM_TYP, confirmClaims({ exp: NOW_S + 3600 }));
    expect(await v.verifyCompact(t3, CLEO_RPC_CONFIRM_TYP)).toEqual({
      ok: false,
      reason: 'unknown-kid',
    });
    expect(server.state.calls).toBe(2);
    // The old key still verifies while retired.
    expect(await v.verifyConfirmTicket(t1, DUMMY_REQ)).not.toBeNull();
  });

  it('single-flights concurrent unknown-kid refreshes', async () => {
    const { v, server } = setup([jwk(active)], { minRefreshIntervalMs: 0 });
    const stranger = makeKey('nx-unknown');
    const t = signJws(stranger, CLEO_RPC_CONFIRM_TYP, confirmClaims());
    await v.getAllowedSenderKeyIds();
    const res = await Promise.all([1, 2, 3, 4].map(() => v.verifyConfirmTicket(t, DUMMY_REQ)));
    expect(res).toEqual([null, null, null, null]);
    expect(server.state.calls).toBe(2);
  });

  it('a key removed from the set stops verifying after refresh', async () => {
    const { v, server, clock } = setup(keys, { cacheTtlMs: 1000, minRefreshIntervalMs: 0 });
    const t = signJws(retired, CLEO_RPC_CONFIRM_TYP, confirmClaims({ exp: NOW_S + 3600 }));
    expect(await v.verifyConfirmTicket(t, DUMMY_REQ)).not.toBeNull();
    server.state.body = { keys: [jwk(active)] };
    clock.t += 2000;
    expect(await v.verifyConfirmTicket(t, DUMMY_REQ)).toBeNull();
  });

  describe('typ domain separation', () => {
    it('refuses a grant as a confirm ticket and a confirm ticket as a grant', async () => {
      const { v } = setup(keys);
      const grantTok = signJws(active, CLEO_RPC_GRANT_TYP, {
        ...grantClaims(),
        ...confirmClaims(),
      });
      const confirmTok = signJws(active, CLEO_RPC_CONFIRM_TYP, {
        ...confirmClaims(),
        ...grantClaims(),
      });
      expect(await v.verifyConfirmTicket(grantTok, DUMMY_REQ)).toBeNull();
      expect(await v.verifyMutationGrant(grantOf(confirmTok), DUMMY_REQ)).toBeNull();
      expect(await v.verifyCompact(grantTok, CLEO_RPC_CONFIRM_TYP)).toEqual({
        ok: false,
        reason: 'wrong-typ',
      });
    });

    it.each([
      'grant_v1',
      'host_revocation_v1',
      'host_revocation_list_v1',
      'JWT',
      '',
    ])('refuses typ %j for both', async (typ) => {
      const { v } = setup(keys);
      const tok = signJws(active, typ, { ...grantClaims(), ...confirmClaims() });
      expect(await v.verifyConfirmTicket(tok, DUMMY_REQ)).toBeNull();
      expect(await v.verifyMutationGrant(grantOf(tok), DUMMY_REQ)).toBeNull();
    });

    it('refuses a missing typ', async () => {
      const { v } = setup(keys);
      const tok = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims(), {
        alg: 'EdDSA',
        kid: active.kid,
      });
      expect(await v.verifyCompact(tok, CLEO_RPC_CONFIRM_TYP)).toEqual({
        ok: false,
        reason: 'wrong-typ',
      });
    });
  });

  describe('header, signature and claim failures', () => {
    it.each(['none', 'HS256', 'ES256', 'eddsa', undefined])('refuses alg %j', async (alg) => {
      const { v } = setup(keys);
      const header: Record<string, unknown> = { typ: CLEO_RPC_CONFIRM_TYP, kid: active.kid };
      if (alg !== undefined) header.alg = alg;
      const tok = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims(), header);
      expect(await v.verifyCompact(tok, CLEO_RPC_CONFIRM_TYP)).toEqual({
        ok: false,
        reason: 'wrong-alg',
      });
    });

    it('refuses an unsigned alg:none token with an empty signature', async () => {
      const { v } = setup(keys);
      const tok =
        b64u(JSON.stringify({ alg: 'none', typ: CLEO_RPC_CONFIRM_TYP, kid: active.kid })) +
        '.' +
        b64u(JSON.stringify(confirmClaims())) +
        '.';
      expect(await v.verifyConfirmTicket(tok, DUMMY_REQ)).toBeNull();
    });

    it('refuses an unknown kid and a missing kid', async () => {
      const { v } = setup(keys);
      const stranger = makeKey('nope');
      expect(
        await v.verifyCompact(
          signJws(stranger, CLEO_RPC_CONFIRM_TYP, confirmClaims()),
          CLEO_RPC_CONFIRM_TYP,
        ),
      ).toEqual({
        ok: false,
        reason: 'unknown-kid',
      });
      const noKid = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims(), {
        alg: 'EdDSA',
        typ: CLEO_RPC_CONFIRM_TYP,
      });
      expect(await v.verifyCompact(noKid, CLEO_RPC_CONFIRM_TYP)).toEqual({
        ok: false,
        reason: 'bad-header',
      });
    });

    it('refuses a token signed by another key under a published kid', async () => {
      const { v } = setup(keys);
      const forger = { ...makeKey('x'), kid: active.kid };
      expect(
        await v.verifyCompact(
          signJws(forger, CLEO_RPC_CONFIRM_TYP, confirmClaims()),
          CLEO_RPC_CONFIRM_TYP,
        ),
      ).toEqual({
        ok: false,
        reason: 'bad-signature',
      });
    });

    it('refuses a tampered payload, header or signature', async () => {
      const { v } = setup(keys);
      const tok = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims());
      const [h, p, s] = tok.split('.') as [string, string, string];
      const otherPayload = b64u(JSON.stringify(confirmClaims({ args_sha256: 'f'.repeat(64) })));
      expect(await v.verifyCompact(h + '.' + otherPayload + '.' + s, CLEO_RPC_CONFIRM_TYP)).toEqual(
        {
          ok: false,
          reason: 'bad-signature',
        },
      );
      const otherHeader = b64u(
        JSON.stringify({ kid: active.kid, alg: 'EdDSA', typ: CLEO_RPC_CONFIRM_TYP }),
      );
      expect(await v.verifyCompact(otherHeader + '.' + p + '.' + s, CLEO_RPC_CONFIRM_TYP)).toEqual({
        ok: false,
        reason: 'bad-signature',
      });
      const sig = Buffer.from(s, 'base64url');
      sig[0] = (sig[0] ?? 0) ^ 1;
      expect(
        await v.verifyCompact(h + '.' + p + '.' + sig.toString('base64url'), CLEO_RPC_CONFIRM_TYP),
      ).toEqual({
        ok: false,
        reason: 'bad-signature',
      });
      expect(
        await v.verifyCompact(h + '.' + p + '.' + s.slice(0, 40), CLEO_RPC_CONFIRM_TYP),
      ).toMatchObject({ ok: false });
    });

    it.each([
      ['two segments', 'a.b'],
      ['four segments', 'a.b.c.d'],
      ['padding', 'eyJ=.eyJ.abc'],
      ['standard base64', 'ey+J.eyJ.abc'],
      ['non-JSON header', b64u('nope') + '.' + b64u('{}') + '.' + b64u(new Uint8Array(64))],
      ['array header', b64u('[]') + '.' + b64u('{}') + '.' + b64u(new Uint8Array(64))],
      ['oversized', 'a'.repeat(9000)],
      ['empty', ''],
    ])('refuses malformed input (%s) without throwing', async (_n, tok) => {
      const { v } = setup(keys);
      expect(await v.verifyConfirmTicket(tok, DUMMY_REQ)).toBeNull();
      expect(await v.verifyMutationGrant(grantOf(tok), DUMMY_REQ)).toBeNull();
    });

    it('refuses critical header extensions', async () => {
      const { v } = setup(keys);
      const tok = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims(), {
        alg: 'EdDSA',
        typ: CLEO_RPC_CONFIRM_TYP,
        kid: active.kid,
        crit: ['b64'],
        b64: false,
      });
      expect(await v.verifyCompact(tok, CLEO_RPC_CONFIRM_TYP)).toEqual({
        ok: false,
        reason: 'bad-header',
      });
    });

    it.each([
      ['another issuer', { iss: 'https://evil.test' }],
      ['a trailing-slash issuer', { iss: ISS + '/' }],
      ['no issuer', { iss: undefined }],
    ])('refuses %s', async (_n, over) => {
      const { v } = setup(keys);
      const tok = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims(over));
      expect(await v.verifyCompact(tok, CLEO_RPC_CONFIRM_TYP)).toEqual({
        ok: false,
        reason: 'wrong-iss',
      });
    });

    it('refuses expired, exp-less, future-nbf and future-iat tokens; tolerates skew', async () => {
      const { v } = setup(keys);
      const check = (over: Record<string, unknown>) =>
        v.verifyCompact(
          signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims(over)),
          CLEO_RPC_CONFIRM_TYP,
        );
      expect(await check({ exp: NOW_S })).toEqual({ ok: false, reason: 'expired' });
      expect(await check({ exp: NOW_S - 1 })).toEqual({ ok: false, reason: 'expired' });
      expect(await check({ exp: undefined })).toEqual({ ok: false, reason: 'bad-claims' });
      expect(await check({ exp: '9999999999' })).toEqual({ ok: false, reason: 'bad-claims' });
      expect(await check({ nbf: NOW_S + 120 })).toEqual({ ok: false, reason: 'not-yet-valid' });
      expect(await check({ iat: NOW_S + 120 })).toEqual({ ok: false, reason: 'not-yet-valid' });
      expect((await check({ iat: NOW_S + 30, nbf: NOW_S + 30 })).ok).toBe(true);
    });

    it('refuses confirm tickets missing a bound claim', async () => {
      const { v } = setup(keys);
      for (const k of ['jti', 'op', 'args_sha256', 'caller', 'org_id', 'project_id']) {
        const tok = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims({ [k]: undefined }));
        expect(await v.verifyConfirmTicket(tok, DUMMY_REQ)).toBeNull();
      }
    });

    it('refuses grants with missing or ill-typed claims, or a grant_id that differs from the envelope', async () => {
      const { v } = setup(keys);
      const bad = [
        { org_id: undefined },
        { project_id: '' },
        { agent_label: 5 },
        { single_use: 'yes' },
        { single_use: true, jti: undefined },
        { op: '' },
        // PR #3104 nit 2: Nexus always signs grant_id, so it is required.
        { grant_id: undefined },
        { grant_id: '' },
        { grant_id: 7 },
      ];
      for (const over of bad) {
        expect(
          await v.verifyMutationGrant(
            grantOf(signJws(active, CLEO_RPC_GRANT_TYP, grantClaims(over))),
            DUMMY_REQ,
          ),
        ).toBeNull();
      }
      const tok = signJws(active, CLEO_RPC_GRANT_TYP, grantClaims());
      expect(await v.verifyMutationGrant(grantOf(tok, 'grant-OTHER'), DUMMY_REQ)).toBeNull();
      // A reusable grant without op/args binding is fine; the handler applies its own rules.
      const loose = signJws(
        active,
        CLEO_RPC_GRANT_TYP,
        grantClaims({
          single_use: undefined,
          jti: undefined,
          op: undefined,
          args_sha256: undefined,
        }),
      );
      expect(await v.verifyMutationGrant(grantOf(loose), DUMMY_REQ)).toEqual({
        exp: NOW_S + 300,
        org_id: ORG,
        project_id: PROJ,
        agent_label: AGENT,
      });
    });
  });

  // PR #3107 B2: an unavailable key set is a TRANSIENT outage, not a bad token:
  // the verifiers throw CleoRpcKeySourceUnavailableError (the handler re-throws
  // it and the listener retries the mail later) instead of returning null.
  describe('key-set failures throw only CleoRpcKeySourceUnavailableError', () => {
    it('a fetch error throws the transient error and reaches onError', async () => {
      const { v, server, errors } = setup(keys);
      server.state.fail = true;
      const tok = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims());
      await expect(v.verifyConfirmTicket(tok, DUMMY_REQ)).rejects.toBeInstanceOf(
        CleoRpcKeySourceUnavailableError,
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]?.stage).toBe('fetch-keys');
      // Back-compat list stays fail-closed empty; the sender-id getter throws.
      expect(await v.getAllowedSenderKeyIds()).toEqual([]);
      await expect(v.getSenderKeyIds()).rejects.toBeInstanceOf(CleoRpcKeySourceUnavailableError);
    });

    it.each([
      [
        'HTTP 500',
        (s: { status: number; body: unknown }) => {
          s.status = 500;
        },
      ],
      [
        'a non key-set body',
        (s: { status: number; body: unknown }) => {
          s.body = { hello: 1 };
        },
      ],
      [
        'an oversized body',
        (s: { status: number; body: unknown }) => {
          s.body = { keys: ['x'.repeat(70_000)] };
        },
      ],
    ])('%s throws the transient error', async (_n, mutate) => {
      const { v, server, errors } = setup(keys);
      mutate(server.state);
      await expect(
        v.verifyConfirmTicket(signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims()), DUMMY_REQ),
      ).rejects.toBeInstanceOf(CleoRpcKeySourceUnavailableError);
      expect(errors.length).toBeGreaterThan(0);
    });

    it('keeps the last good key set within maxStaleMs when a refresh fails, then fails closed', async () => {
      const { v, server, clock } = setup(keys, {
        cacheTtlMs: 1000,
        maxStaleMs: 10_000,
        minRefreshIntervalMs: 0,
      });
      const tok = signJws(active, CLEO_RPC_CONFIRM_TYP, confirmClaims({ exp: NOW_S + 3600 }));
      expect(await v.verifyConfirmTicket(tok, DUMMY_REQ)).not.toBeNull();
      server.state.fail = true;
      clock.t += 5000;
      expect(await v.verifyConfirmTicket(tok, DUMMY_REQ)).not.toBeNull();
      clock.t += 10_000;
      await expect(v.verifyConfirmTicket(tok, DUMMY_REQ)).rejects.toBeInstanceOf(
        CleoRpcKeySourceUnavailableError,
      );
    });

    it('a loaded key set that lacks the kid is a plain rejection (null), not an outage', async () => {
      const { v } = setup(keys);
      const stranger = makeKey('nx-stranger');
      expect(
        await v.verifyConfirmTicket(
          signJws(stranger, CLEO_RPC_CONFIRM_TYP, confirmClaims()),
          DUMMY_REQ,
        ),
      ).toBeNull();
    });

    it('a throwing onError never changes the outcome', async () => {
      const { v, server } = setup(keys, {
        onError: () => {
          throw new Error('logger down');
        },
      });
      server.state.fail = true;
      await expect(v.verifyConfirmTicket('a.b.c', DUMMY_REQ)).resolves.toBeNull();
    });
  });
});

describe('end to end: Nexus-signed tokens through createCleoRpcHandler', () => {
  const nexusKey = makeKey('nx-e2e');
  const oldKey = makeKey('nx-e2e-old');

  function fakeGateway(): { handler: GatewayHandler; calls: DispatchRequest[] } {
    const calls: DispatchRequest[] = [];
    const handler: GatewayHandler = {
      handle(req: DispatchRequest): Promise<DispatchResponse> {
        calls.push(req);
        return Promise.resolve({
          meta: {
            gateway: req.gateway,
            domain: req.domain,
            operation: req.operation,
            timestamp: '2026-12-12T00:00:00.000Z',
            duration_ms: 1,
            source: req.source,
            requestId: req.requestId,
          },
          success: true,
          data: { call: calls.length },
        });
      },
    };
    return { handler, calls };
  }

  async function wired() {
    const { v, server } = setup([jwk(nexusKey), jwk(oldKey, 'retired')]);
    const gw = fakeGateway();
    const rpc = createCleoRpcHandler(gw.handler, {
      expectedOrgId: ORG,
      expectedProjectId: PROJ,
      expectedOwnerId: 'owner-1',
      allowedSenderKeyIds: await v.getAllowedSenderKeyIds(),
      now: () => NOW_MS,
      verifyConfirmTicket: v.verifyConfirmTicket,
      verifyMutationGrant: v.verifyMutationGrant,
      resolveSession: () => 'ses-nexus-fixture',
      isSessionLive: () => true,
    });
    return { rpc, ...gw, server };
  }

  const AUTH = { senderKeyId: 'nx-e2e' };
  const caller = (over: Partial<CleoRpcCaller> = {}): CleoRpcCaller => ({
    org_id: ORG,
    project_id: PROJ,
    agent_label: AGENT,
    scopes: ['cleo:read', 'cleo:write'],
    owner_certified: false,
    ...over,
  });
  const add = (c: CleoRpcCaller, rpc_id = 'rpc-add') => ({
    rpc_id,
    idempotency_key: 'idem-' + rpc_id,
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'add',
    params: { title: 'x' },
    caller: c,
  });
  const del = (c: CleoRpcCaller, rpc_id = 'rpc-del') => ({
    rpc_id,
    idempotency_key: 'idem-' + rpc_id,
    gateway: 'mutate',
    domain: 'tasks',
    operation: 'delete',
    params: { taskId: 'T1' },
    caller: c,
  });

  it('allowedSenderKeyIds come from the published relay kids', async () => {
    const { rpc } = await wired();
    const c = caller({
      mutation_grant: grantOf(signJws(nexusKey, CLEO_RPC_GRANT_TYP, grantClaims())),
    });
    expect((await rpc.handle(add(c), { senderKeyId: 'nx-e2e-old' })).status).toBe('ok');
    expect((await rpc.handle(add(c), { senderKeyId: 'other' })).status).toBe('refused');
  });

  it('a Nexus single-use grant runs tasks.add once; its replay asks', async () => {
    const { rpc, calls } = await wired();
    const g = grantOf(signJws(nexusKey, CLEO_RPC_GRANT_TYP, grantClaims()));
    expect(await rpc.handle(add(caller({ mutation_grant: g })), AUTH)).toMatchObject({
      status: 'ok',
    });
    expect(await rpc.handle(add(caller({ mutation_grant: g }), 'again'), AUTH)).toMatchObject({
      status: 'ask',
      wake: false,
    });
    expect(calls).toHaveLength(1);
  });

  it('a real Nexus-signed, owner-scoped rule authorizes take-over', async () => {
    const { rpc, calls } = await wired();
    const params = { taskId: 'T1', agentId: AGENT, takeOver: true };
    const grant = grantOf(
      signJws(
        nexusKey,
        CLEO_RPC_GRANT_TYP,
        grantClaims({
          op: 'tasks.claim',
          args_sha256: cleoRpcArgsSha256(params),
          delegated_by: 'owner',
          delegator: { owner_id: 'owner-1' },
          rule_id: 'rule-claim-override',
          rule_operations: ['tasks.claim:takeover'],
        }),
      ),
    );
    const request = {
      rpc_id: 'rpc-owner-take-over',
      idempotency_key: 'idem-owner-take-over',
      gateway: 'mutate' as const,
      domain: 'tasks',
      operation: 'claim',
      params,
      caller: caller({ mutation_grant: grant }),
    };
    expect(await rpc.handle(request, AUTH)).toMatchObject({ status: 'ok' });
    expect(calls).toHaveLength(1);
  });

  it('a grant signed by the retired key still runs during rotation', async () => {
    const { rpc, calls } = await wired();
    const g = grantOf(signJws(oldKey, CLEO_RPC_GRANT_TYP, grantClaims({ jti: 'gj-old' })));
    expect((await rpc.handle(add(caller({ mutation_grant: g })), AUTH)).status).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  /** A single-use Nexus grant for the delete request built by `del`. */
  const delGrant = (jti: string) =>
    grantOf(
      signJws(
        nexusKey,
        CLEO_RPC_GRANT_TYP,
        grantClaims({ jti, op: 'tasks.delete', args_sha256: cleoRpcArgsSha256({ taskId: 'T1' }) }),
      ),
    );

  it('a Nexus confirm ticket runs tasks.delete once, even under a second grant', async () => {
    const { rpc, calls } = await wired();
    const ticket = signJws(nexusKey, CLEO_RPC_CONFIRM_TYP, confirmClaims());
    const c = (jti: string) => caller({ mutation_grant: delGrant(jti), confirm_ticket: ticket });
    expect(await rpc.handle(del(c('gj-del-1')), AUTH)).toMatchObject({
      status: 'ok',
      tool: 'cleo_tasks_delete',
    });
    expect(await rpc.handle(del(c('gj-del-2'), 'again'), AUTH)).toMatchObject({
      status: 'refused',
      reason: 'confirm-ticket-invalid',
    });
    expect(calls).toHaveLength(1);
  });

  it('a non-owner runs tasks.delete with a Nexus grant AND a Nexus confirm ticket', async () => {
    const { rpc, calls } = await wired();
    const g = grantOf(
      signJws(
        nexusKey,
        CLEO_RPC_GRANT_TYP,
        grantClaims({ op: 'tasks.delete', args_sha256: cleoRpcArgsSha256({ taskId: 'T1' }) }),
      ),
    );
    const ticket = signJws(nexusKey, CLEO_RPC_CONFIRM_TYP, confirmClaims());
    expect(
      (await rpc.handle(del(caller({ mutation_grant: g, confirm_ticket: ticket })), AUTH)).status,
    ).toBe('ok');
    expect(calls).toHaveLength(1);
  });

  it('cross-typed, forged, mis-issued and expired tokens never run anything', async () => {
    const { rpc, calls } = await wired();
    const forger = { ...makeKey('f'), kid: nexusKey.kid };
    const grantAsTicket = signJws(nexusKey, CLEO_RPC_GRANT_TYP, { ...confirmClaims() });
    const ticketAsGrant = grantOf(signJws(nexusKey, CLEO_RPC_CONFIRM_TYP, grantClaims()));
    const hostGrant = grantOf(signJws(nexusKey, 'grant_v1', grantClaims()));
    const tickets = [
      grantAsTicket,
      signJws(nexusKey, 'grant_v1', confirmClaims()),
      signJws(forger, CLEO_RPC_CONFIRM_TYP, confirmClaims()),
      signJws(nexusKey, CLEO_RPC_CONFIRM_TYP, confirmClaims({ iss: 'https://evil.test' })),
      signJws(nexusKey, CLEO_RPC_CONFIRM_TYP, confirmClaims({ exp: NOW_S - 1 })),
      signJws(nexusKey, CLEO_RPC_CONFIRM_TYP, confirmClaims(), {
        alg: 'HS256',
        typ: CLEO_RPC_CONFIRM_TYP,
        kid: nexusKey.kid,
      }),
    ];
    for (const t of tickets) {
      expect(
        await rpc.handle(
          del(caller({ mutation_grant: delGrant('gj-del'), confirm_ticket: t })),
          AUTH,
        ),
      ).toMatchObject({
        status: 'refused',
        reason: 'confirm-ticket-invalid',
      });
    }
    const grants = [
      ticketAsGrant,
      hostGrant,
      grantOf(signJws(forger, CLEO_RPC_GRANT_TYP, grantClaims())),
      grantOf(signJws(nexusKey, CLEO_RPC_GRANT_TYP, grantClaims({ iss: ISS + '/' }))),
      grantOf(signJws(nexusKey, CLEO_RPC_GRANT_TYP, grantClaims({ exp: NOW_S - 1 }))),
      grantOf(signJws(nexusKey, CLEO_RPC_GRANT_TYP, grantClaims({ org_id: 'org-b' }))),
      grantOf(
        signJws(
          nexusKey,
          CLEO_RPC_GRANT_TYP,
          grantClaims({ args_sha256: cleoRpcArgsSha256({ title: 'y' }) }),
        ),
      ),
    ];
    for (const g of grants) {
      expect(await rpc.handle(add(caller({ mutation_grant: g })), AUTH)).toMatchObject({
        status: 'ask',
        wake: false,
      });
    }
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// PR #3104 review nits (T14847)
// ---------------------------------------------------------------------------

/** A body stream that serves `chunk` up to `times` times (Infinity = endless). */
function chunkStream(chunk: Uint8Array, times: number) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (state.pulled >= times) {
        ctl.close();
        return;
      }
      state.pulled++;
      ctl.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

describe('nit 1: the 64 KiB key-set cap is enforced while streaming', () => {
  const k = makeKey('nx-stream');

  it('stops reading an endless streamed body past 64 KiB without calling text()', async () => {
    const { stream, state } = chunkStream(new Uint8Array(16 * 1024).fill(0x20), Infinity);
    let textCalls = 0;
    const errors: NexusJwksErrorRecord[] = [];
    const v = createNexusCleoRpcVerifiers({
      nexusApiUrl: ISS,
      now: () => NOW_MS,
      onError: (e) => errors.push(e),
      fetch: async () => ({
        ok: true,
        status: 200,
        body: stream,
        text: async () => {
          textCalls++;
          return '';
        },
      }),
    });
    await expect(
      v.verifyConfirmTicket(signJws(k, CLEO_RPC_CONFIRM_TYP, confirmClaims()), DUMMY_REQ),
    ).rejects.toBeInstanceOf(CleoRpcKeySourceUnavailableError);
    expect(textCalls).toBe(0);
    // 4 x 16 KiB = 64 KiB is allowed; the 5th chunk trips the cap and the stream is cancelled.
    expect(state.pulled).toBeLessThanOrEqual(6);
    expect(state.cancelled).toBe(true);
    expect(String((errors[0]?.error as Error)?.message)).toContain('too large');
  });

  it('accepts a streamed key set under the cap (split across chunks)', async () => {
    const body = new TextEncoder().encode(JSON.stringify({ keys: [jwk(k)] }));
    const mid = Math.floor(body.length / 2);
    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(body.slice(0, mid));
        ctl.enqueue(body.slice(mid));
        ctl.close();
      },
    });
    const v = createNexusCleoRpcVerifiers({
      nexusApiUrl: ISS,
      now: () => NOW_MS,
      fetch: async () => ({
        ok: true,
        status: 200,
        body: stream,
        text: async () => {
          throw new Error('text() must not be used when body streams');
        },
      }),
    });
    expect(
      await v.verifyConfirmTicket(signJws(k, CLEO_RPC_CONFIRM_TYP, confirmClaims()), DUMMY_REQ),
    ).not.toBeNull();
  });

  it('readNexusBodyCapped counts bytes, not characters, on the text() fallback', async () => {
    // 40k two-byte characters: under 64 Ki characters but 80 KB on the wire.
    const wide = 'é'.repeat(40_000);
    await expect(
      readNexusBodyCapped({ ok: true, status: 200, text: async () => wide }),
    ).rejects.toThrow('too large');
    await expect(
      readNexusBodyCapped({ ok: true, status: 200, body: null, text: async () => 'ok' }),
    ).resolves.toBe('ok');
  });

  it('readNexusBodyCapped refuses a streamed body that is not UTF-8', async () => {
    const { stream } = chunkStream(new Uint8Array([0xff, 0xfe, 0xfd]), 1);
    await expect(
      readNexusBodyCapped({ ok: true, status: 200, body: stream, text: async () => '' }),
    ).rejects.toThrow();
  });
});

describe('nit 3: allowedSenderKeyIds getter follows relay key rotation', () => {
  it('a rotated relay kid is accepted from the refreshed key set without a host restart', async () => {
    const k1 = makeKey('nx-rot-1');
    const k2 = makeKey('nx-rot-2');
    const clock = { t: NOW_MS };
    const { v, server } = setup([jwk(k1)], { cacheTtlMs: 1000, minRefreshIntervalMs: 0 }, clock);
    const calls: DispatchRequest[] = [];
    const gateway: GatewayHandler = {
      handle(r: DispatchRequest): Promise<DispatchResponse> {
        calls.push(r);
        return Promise.resolve({
          meta: {
            gateway: r.gateway,
            domain: r.domain,
            operation: r.operation,
            timestamp: '2026-12-12T00:00:00.000Z',
            duration_ms: 1,
            source: r.source,
            requestId: r.requestId,
          },
          success: true,
          data: {},
        });
      },
    };
    const rpc = createCleoRpcHandler(gateway, {
      expectedOrgId: ORG,
      expectedProjectId: PROJ,
      allowedSenderKeyIds: () => v.getAllowedSenderKeyIds(),
      now: () => clock.t,
    });
    const show = {
      rpc_id: 'rpc-show',
      gateway: 'query',
      domain: 'tasks',
      operation: 'show',
      params: { taskId: 'T1' },
      caller: {
        org_id: ORG,
        project_id: PROJ,
        agent_label: AGENT,
        scopes: ['cleo:read'],
        owner_certified: false,
      },
    };
    expect((await rpc.handle(show, { senderKeyId: 'nx-rot-1' })).status).toBe('ok');
    expect((await rpc.handle(show, { senderKeyId: 'nx-rot-2' })).status).toBe('refused');
    // Nexus rotates: k2 active, k1 retired; then k1 is dropped.
    server.state.body = { keys: [jwk(k2), jwk(k1, 'retired')] };
    clock.t += 2000;
    expect((await rpc.handle(show, { senderKeyId: 'nx-rot-2' })).status).toBe('ok');
    expect((await rpc.handle(show, { senderKeyId: 'nx-rot-1' })).status).toBe('ok');
    server.state.body = { keys: [jwk(k2)] };
    clock.t += 2000;
    expect((await rpc.handle(show, { senderKeyId: 'nx-rot-1' })).status).toBe('refused');
    expect(calls).toHaveLength(3);
  });
});
