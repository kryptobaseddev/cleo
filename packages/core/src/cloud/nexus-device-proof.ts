/**
 * Inert, local-only proof provider contract for T16823. This module neither
 * loads credentials nor creates native keys. A hardware-backed implementation,
 * server-side atomic authorization and migration gate are separate work.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';

export type DeviceProofPurpose = 'project.link' | 'replica.bind' | 'task.claim' | 'mail.send-as';
export type DeviceProofRefusal =
  | 'unsupported'
  | 'missing'
  | 'locked'
  | 'wrong-key'
  | 'invalid-challenge'
  | 'unavailable'
  | 'aborted';

export interface DeviceProofBinding {
  readonly origin: string;
  readonly owner: string;
  readonly device: string;
  readonly generation: number;
  /** Lowercase SHA-256 of DER SubjectPublicKeyInfo, not a private key. */
  readonly keyFingerprint: string;
}

export interface DeviceProofRequest {
  readonly purpose: DeviceProofPurpose;
  readonly requestHash: string;
}

export interface DeviceProofChallenge extends DeviceProofBinding, DeviceProofRequest {
  readonly purpose: DeviceProofPurpose;
  /** Lowercase SHA-256 of exact request bytes, defined by the paired server. */
  readonly requestHash: string;
  /** Server-generated 32-byte canonical base64url nonce. */
  readonly nonce: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

type ProviderFailure = {
  readonly ok: false;
  readonly reason: 'unsupported' | 'missing' | 'locked' | 'wrong-key' | 'unavailable';
};
type ProviderSignature = ProviderFailure | { readonly ok: true; readonly signature: Uint8Array };

/**
 * Lookup must not create/regenerate/export private keys, prompt, or mutate
 * enrollment. Implementations may return a native opaque signer only. A
 * public signature alone is not evidence that the signer is hardware-backed.
 */
export interface DeviceProofProvider {
  lookup(
    binding: DeviceProofBinding,
    signal: AbortSignal,
  ): Promise<
    | ProviderFailure
    | {
        readonly ok: true;
        readonly publicKeySpki: Uint8Array;
        /** SHA-256/P-256, fixed 64-byte IEEE-P1363 output. No private-key accessor. */
        sign(message: Uint8Array, signal: AbortSignal): Promise<ProviderSignature>;
      }
  >;
}

export type DeviceProofResult =
  | { readonly ok: false; readonly reason: DeviceProofRefusal }
  | { readonly ok: true; readonly signature: string };

const HEX32 = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const PURPOSES: ReadonlySet<string> = new Set<DeviceProofPurpose>([
  'project.link',
  'replica.bind',
  'task.claim',
  'mail.send-as',
]);
function providerReason(reason: unknown): DeviceProofRefusal {
  switch (reason) {
    case 'missing':
    case 'locked':
    case 'wrong-key':
    case 'unsupported':
      return reason;
    default:
      return 'unavailable';
  }
}
const MAX_CHALLENGE_LIFETIME_MS = 30_000;

function validOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}

function validBinding(b: DeviceProofBinding): boolean {
  return (
    validOrigin(b.origin) &&
    ID.test(b.owner) &&
    ID.test(b.device) &&
    Number.isSafeInteger(b.generation) &&
    b.generation > 0 &&
    HEX32.test(b.keyFingerprint)
  );
}

function validChallenge(
  b: DeviceProofBinding,
  request: DeviceProofRequest,
  c: DeviceProofChallenge,
  now: number,
): boolean {
  return (
    validBinding(b) &&
    b.origin === c.origin &&
    b.owner === c.owner &&
    b.device === c.device &&
    b.generation === c.generation &&
    b.keyFingerprint === c.keyFingerprint &&
    request.purpose === c.purpose &&
    request.requestHash === c.requestHash &&
    PURPOSES.has(c.purpose) &&
    HEX32.test(c.requestHash) &&
    /^[A-Za-z0-9_-]{43}$/.test(c.nonce) &&
    Buffer.from(c.nonce, 'base64url').toString('base64url') === c.nonce &&
    Number.isSafeInteger(c.issuedAtMs) &&
    Number.isSafeInteger(c.expiresAtMs) &&
    Number.isSafeInteger(now) &&
    c.issuedAtMs <= now &&
    now < c.expiresAtMs &&
    c.expiresAtMs - c.issuedAtMs <= MAX_CHALLENGE_LIFETIME_MS
  );
}

/** Exact UTF-8 JSON vector: fixed order, no object-property ordering reliance. */
export function deviceProofMessage(c: DeviceProofChallenge): Buffer {
  return Buffer.from(
    JSON.stringify([
      'cleo:nexus:device-proof:v1',
      c.origin,
      c.owner,
      c.device,
      c.generation,
      c.keyFingerprint,
      c.purpose,
      c.requestHash,
      c.nonce,
      c.issuedAtMs,
      c.expiresAtMs,
    ]),
    'utf8',
  );
}

/**
 * Produces a candidate *proof*, never an authorization. Server must verify
 * current owner/device/generation, exact challenge/request/scope, expiry and
 * atomically consume nonce with effect. Caller must not authorize from this.
 */
export async function proveDeviceBinding(
  provider: DeviceProofProvider | undefined,
  binding: DeviceProofBinding,
  request: DeviceProofRequest,
  challenge: DeviceProofChallenge,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<DeviceProofResult> {
  const fail = (reason: DeviceProofRefusal): DeviceProofResult => ({
    ok: false,
    reason,
  });
  // Snapshot scalar fields to avoid caller mutation across async provider awaits.
  const b = Object.freeze({ ...binding });
  const r = Object.freeze({ ...request });
  const c = Object.freeze({ ...challenge });
  if (signal.aborted) return fail('aborted');
  if (!validChallenge(b, r, c, now())) return fail('invalid-challenge');
  if (!provider) return fail('unsupported');
  try {
    const signer = await provider.lookup(b, signal);
    if (signal.aborted) return fail('aborted');
    if (!validChallenge(b, r, c, now())) return fail('invalid-challenge');
    if (!signer.ok) return fail(providerReason(signer.reason));
    // Bound input size before parsing an untrusted bridge response.
    if (signer.publicKeySpki.byteLength > 256) return fail('wrong-key');
    const spki = Buffer.from(signer.publicKeySpki);
    if (createHash('sha256').update(spki).digest('hex') !== b.keyFingerprint)
      return fail('wrong-key');
    const publicKey = createPublicKey({
      key: spki,
      format: 'der',
      type: 'spki',
    });
    if (
      publicKey.asymmetricKeyType !== 'ec' ||
      publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
      !publicKey.export({ format: 'der', type: 'spki' }).equals(spki)
    )
      return fail('wrong-key');
    const message = deviceProofMessage(c);
    const result = await signer.sign(Buffer.from(message), signal);
    if (signal.aborted) return fail('aborted');
    if (!validChallenge(b, r, c, now())) return fail('invalid-challenge');
    if (!result.ok) return fail(providerReason(result.reason));
    if (result.signature.byteLength !== 64) return fail('wrong-key');
    const signature = Buffer.from(result.signature);
    if (!verify('sha256', message, { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)) {
      return fail('wrong-key');
    }
    return { ok: true, signature: signature.toString('base64url') };
  } catch {
    // Native helper failures may contain sensitive details. No raw error output.
    return fail(signal.aborted ? 'aborted' : 'unavailable');
  }
}
