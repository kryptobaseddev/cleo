/** Process-only synthetic P-256 tests; no native provider or device data. @task T16823 */
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type DeviceProofBinding,
  type DeviceProofChallenge,
  type DeviceProofProvider,
  type DeviceProofPurpose,
  type DeviceProofRequest,
  deviceProofMessage,
  proveDeviceBinding,
} from '../nexus-device-proof.js';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
function mockSigner() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKeySpki = publicKey.export({ format: 'der', type: 'spki' });
  let count = 0;
  const signer = {
    ok: true as const,
    publicKeySpki,
    sign: async (message: Uint8Array) => {
      count++;
      return {
        ok: true as const,
        signature: sign('sha256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' }),
      };
    },
  };
  const provider: DeviceProofProvider = { lookup: async () => signer };
  return { publicKey, fp: hash(publicKeySpki), count: () => count, provider, signer };
}

function fixture() {
  const a = mockSigner(),
    b = mockSigner();
  const binding: DeviceProofBinding = {
    owner: 'fake_owner',
    device: 'fake_device',
    origin: 'https://fixture.invalid',
    generation: 1,
    keyFingerprint: a.fp,
  };
  const request: DeviceProofRequest = { purpose: 'task.claim', requestHash: hash('synthetic') };
  const challenge = {
    ...binding,
    ...request,
    nonce: randomBytes(32).toString('base64url'),
    issuedAtMs: 1000,
    expiresAtMs: 1030,
  };
  const controller = new AbortController();
  const run = (
    provider: DeviceProofProvider = a.provider,
    bindingInput: DeviceProofBinding = binding,
    requestInput: DeviceProofRequest = request,
    challengeInput: DeviceProofChallenge = challenge,
    now = () => 1001,
  ) =>
    proveDeviceBinding(
      provider,
      bindingInput,
      requestInput,
      challengeInput,
      controller.signal,
      now,
    );
  return { a, b, binding, request, challenge, controller, run };
}

describe('inert device proof provider', () => {
  it('valid original signs and verifies exact canonical vector', async () => {
    const f = fixture();
    const proof = await f.run();
    expect(proof.ok).toBe(true);
    if (!proof.ok) throw new Error('expected proof');
    const signature = Buffer.from(proof.signature, 'base64url');
    expect(signature.length).toBe(64);
    expect(
      verify(
        'sha256',
        deviceProofMessage(f.challenge),
        { key: f.a.publicKey, dsaEncoding: 'ieee-p1363' },
        signature,
      ),
    ).toBe(true);
  });
  it('copied public metadata on other platform key denied for all four purposes; original unaffected', async () => {
    const f = fixture();
    const purposes: readonly DeviceProofPurpose[] = [
      'project.link',
      'replica.bind',
      'task.claim',
      'mail.send-as',
    ];
    for (const purpose of purposes) {
      const r = { ...f.request, purpose };
      const c = { ...f.challenge, purpose };
      expect(await f.run(f.b.provider, structuredClone(f.binding), r, c)).toEqual({
        ok: false,
        reason: 'wrong-key',
      });
    }
    expect(f.b.count()).toBe(0);
    expect((await f.run()).ok).toBe(true);
  });
  it('unsupported, missing, locked and arbitrary provider failure closed; no error text', async () => {
    const f = fixture();
    expect(
      await proveDeviceBinding(
        undefined,
        f.binding,
        f.request,
        f.challenge,
        f.controller.signal,
        () => 1001,
      ),
    ).toEqual({ ok: false, reason: 'unsupported' });
    for (const reason of ['missing', 'locked', 'unsupported', 'wrong-key'] as const) {
      expect(await f.run({ lookup: async () => ({ ok: false, reason }) })).toEqual({
        ok: false,
        reason,
      });
    }
    // Exercise malformed native bridge response outside its declared type.
    const malformed = {
      lookup: async () => ({ ok: false, reason: 'synthetic private text' }),
    } as unknown as DeviceProofProvider;
    expect(await f.run(malformed)).toEqual({ ok: false, reason: 'unavailable' });
    expect(
      await f.run({
        lookup: async () => {
          throw Error('synthetic private text');
        },
      }),
    ).toEqual({ ok: false, reason: 'unavailable' });
  });
  it('owner, origin, device, key, generation substitution denied before lookup', async () => {
    const f = fixture();
    let calls = 0;
    const provider = {
      lookup: async () => {
        calls++;
        throw Error('unexpected lookup');
      },
    };
    for (const override of [
      { owner: 'other' },
      { origin: 'https://other.invalid' },
      { device: 'other' },
      { keyFingerprint: f.b.fp },
      { generation: 2 },
    ]) {
      expect(await f.run(provider, f.binding, f.request, { ...f.challenge, ...override })).toEqual({
        ok: false,
        reason: 'invalid-challenge',
      });
    }
    expect(calls).toBe(0);
  });
  it('expected purpose and request hash are independently bound', async () => {
    const f = fixture();
    const overrides: Partial<DeviceProofRequest>[] = [
      { purpose: 'mail.send-as' },
      { requestHash: hash('other') },
    ];
    for (const override of overrides) {
      expect(
        await f.run(f.a.provider, f.binding, f.request, { ...f.challenge, ...override }),
      ).toEqual({ ok: false, reason: 'invalid-challenge' });
    }
    expect(f.a.count()).toBe(0);
  });
  it('exact expiry, future, excessive lifetime and noncanonical nonce denied', async () => {
    const f = fixture();
    expect(await f.run(f.a.provider, f.binding, f.request, f.challenge, () => 1030)).toEqual({
      ok: false,
      reason: 'invalid-challenge',
    });
    for (const override of [
      { issuedAtMs: 1002 },
      { expiresAtMs: 32000 },
      { nonce: 'x'.repeat(43) },
    ]) {
      expect(
        await f.run(f.a.provider, f.binding, f.request, { ...f.challenge, ...override }),
      ).toEqual({ ok: false, reason: 'invalid-challenge' });
    }
  });
  it('expiry rechecked after async lookup and after signing', async () => {
    const f = fixture();
    let clock = 1001;
    expect(
      await f.run(
        {
          lookup: async () => {
            clock = 1030;
            return f.a.signer;
          },
        },
        f.binding,
        f.request,
        f.challenge,
        () => clock,
      ),
    ).toEqual({ ok: false, reason: 'invalid-challenge' });
    expect(f.a.count()).toBe(0);
    clock = 1001;
    expect(
      await f.run(
        {
          lookup: async () => ({
            ...f.a.signer,
            sign: async (m) => {
              const result = await f.a.signer.sign(m);
              clock = 1030;
              return result;
            },
          }),
        },
        f.binding,
        f.request,
        f.challenge,
        () => clock,
      ),
    ).toEqual({ ok: false, reason: 'invalid-challenge' });
  });
  it('provider key changes behind lookup; signature reverified with pinned key', async () => {
    const f = fixture();
    expect(await f.run({ lookup: async () => ({ ...f.a.signer, sign: f.b.signer.sign }) })).toEqual(
      { ok: false, reason: 'wrong-key' },
    );
  });
  it('abort before and after provider lookup cannot return proof', async () => {
    const f = fixture();
    f.controller.abort();
    expect(await f.run()).toEqual({ ok: false, reason: 'aborted' });
    const g = fixture();
    expect(
      await g.run({
        lookup: async () => {
          g.controller.abort();
          return g.a.signer;
        },
      }),
    ).toEqual({ ok: false, reason: 'aborted' });
    expect(g.a.count()).toBe(0);
  });
  it('caller mutation while lookup awaits cannot alter pinned proof', async () => {
    const f = fixture();
    const captured = { ...f.challenge };
    const proof = await f.run({
      lookup: async () => {
        f.challenge.purpose = 'mail.send-as';
        return f.a.signer;
      },
    });
    expect(proof.ok).toBe(true);
    if (!proof.ok) throw new Error('expected proof');
    expect(
      verify(
        'sha256',
        deviceProofMessage(captured),
        { key: f.a.publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(proof.signature, 'base64url'),
      ),
    ).toBe(true);
  });
});
