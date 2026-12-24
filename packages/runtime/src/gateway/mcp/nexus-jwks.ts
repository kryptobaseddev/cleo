/**
 * Built-in Nexus verifiers for `cleo-rpc` confirm tickets and mutation grants
 * (Unified MCP Hub Phase 1.6c).
 *
 * Cleo Nexus signs both with its relay key as compact JWS (RFC 7515):
 *
 *   header  `{ "alg": "EdDSA", "typ": <typ>, "kid": <kid> }`
 *   input   `<b64u(JSON(header))>.<b64u(JSON(claims))>` (ASCII)
 *   sig     raw 64-byte Ed25519 signature, base64url
 *
 * with `typ` `cleo_rpc_confirm_v1` (carried in `caller.confirm_ticket`) or
 * `cleo_rpc_grant_v1` (carried in `caller.mutation_grant.signature`), and
 * publishes the public keys at `<api>/.well-known/nexus-relay-keys.json` as
 * `{ keys: [{ kid, kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", x,
 * status: "active" | "retired" }] }` (cleo-nexus
 * `apps/api/src/services/host-grants.ts` signJws and
 * `services/relay-signing.ts` relayKeySet, main @ 0ad302f).
 *
 * {@link createNexusCleoRpcVerifiers} returns a `verifyConfirmTicket` and a
 * `verifyMutationGrant` that plug straight into {@link createCleoRpcHandler}.
 * They check the exact header (`alg`, `typ` domain separation, `kid`), the
 * Ed25519 signature against the published key set (active and retired keys,
 * so rotation overlaps keep working), `iss` against the Nexus API URL, and
 * `exp` / `nbf` / `iat`. The handler then binds the returned claims to the
 * request (op, args hash, caller, org, project, single-use jti).
 *
 * Zero dependencies: `node:crypto` Ed25519 and `fetch`. Every rejection is
 * `null`, and unexpected errors (key fetch, crypto) go only to the optional
 * `onError` callback. The ONE thing the verifiers throw is
 * {@link CleoRpcKeySourceUnavailableError}, when no usable key set is loaded
 * (never fetched, or the last good set is past its stale-if-error window):
 * that is a transient outage, not a bad token, so the handler re-throws it and
 * the host listener retries the mail later instead of dropping it (PR #3107 B2).
 *
 * Sender keys ({@link NexusCleoRpcVerifiers.getSenderKeyIds}): Nexus signs its
 * `cleo-rpc@nexus-<org slug>` request mail with the SAME relay key (cleo-nexus
 * `apps/api/src/mcp/cleo-tools.ts` roundTrip: `signer_fp: signer.kid`,
 * `sender_verification: 'cloud-delegated'`). A verified AgentMBX envelope
 * names its signing key as `sig.key` = the AgentMBX fingerprint of the
 * signing host's public key (agentmbx `src/crypto.ts` fingerprint: first 16
 * hex chars of sha256(raw key), grouped `xxxx-xxxx-xxxx-xxxx`). Each published
 * key therefore yields three accepted ids, all derived from its `x`: the kid,
 * the Nexus fingerprint (first 16 base64url chars of sha256(raw key), the
 * `nx-` / `dev-` kid suffix and the cloud-identity `signer_fp` format) and
 * the AgentMBX fingerprint.
 *
 * @task T14846
 */

import { createHash, createPublicKey, verify as edVerify, type KeyObject } from 'node:crypto';
import {
  type CleoRpcConfirmClaims,
  type CleoRpcGrantClaims,
  CleoRpcKeySourceUnavailableError,
  type CleoRpcMutationGrant,
  type ConfirmTicketVerifier,
  isCleoRpcKeySourceUnavailable,
  type MutationGrantVerifier,
} from './cleo-rpc.js';

/**
 * The Nexus signer fingerprint of a raw Ed25519 public key: the first 16
 * base64url characters of its sha256 (cleo-nexus `signerFingerprint` in
 * `services/cloud-identities.ts`, and the suffix of relay kids
 * `nx-<fp>` / `dev-<fp>` in `services/relay-signing.ts`).
 *
 * @param raw - The 32-byte public key.
 * @returns The 16-character fingerprint.
 */
export function nexusSignerFingerprint(raw: Uint8Array): string {
  return createHash('sha256').update(raw).digest('base64url').slice(0, 16);
}

/**
 * The AgentMBX key fingerprint of a raw public key, as a verified envelope
 * carries it in `sig.key`: the first 16 hex characters of its sha256, grouped
 * by four (agentmbx `src/crypto.ts` `fingerprint`).
 *
 * @param raw - The 32-byte public key.
 * @returns E.g. `1a2b-3c4d-5e6f-7a8b`.
 */
export function agentMbxKeyFingerprint(raw: Uint8Array): string {
  const h = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return [h.slice(0, 4), h.slice(4, 8), h.slice(8, 12), h.slice(12, 16)].join('-');
}

/**
 * Every id one published relay key may appear as on request mail: its kid,
 * its Nexus fingerprint and its AgentMBX fingerprint (all derived from `x`,
 * so none can be claimed without the key).
 *
 * @param kid - The published kid.
 * @param key - The Ed25519 public key.
 * @returns The ids (deduplicated, kid first).
 */
export function nexusRelaySenderKeyIds(kid: string, key: KeyObject): string[] {
  const x = key.export({ format: 'jwk' }).x;
  if (typeof x !== 'string') return [kid];
  const raw = Buffer.from(x, 'base64url');
  return [...new Set([kid, nexusSignerFingerprint(raw), agentMbxKeyFingerprint(raw)])];
}

/** Where Nexus publishes its relay key set, relative to the API URL. */
export const NEXUS_RELAY_KEYS_PATH = '/.well-known/nexus-relay-keys.json';
/** JWS `typ` of a cleo-rpc confirm ticket. */
export const CLEO_RPC_CONFIRM_TYP = 'cleo_rpc_confirm_v1' as const;
/** JWS `typ` of a cleo-rpc mutation grant. */
export const CLEO_RPC_GRANT_TYP = 'cleo_rpc_grant_v1' as const;

/** Default key-set cache lifetime: 5 minutes. */
export const NEXUS_JWKS_DEFAULT_TTL_MS = 5 * 60 * 1000;
/** Default minimum gap between two key-set fetches (unknown-kid refreshes are rate-limited). */
export const NEXUS_JWKS_DEFAULT_MIN_REFRESH_MS = 30 * 1000;
/** Default allowance past the TTL during which the last good key set is kept when a refresh fails. */
export const NEXUS_JWKS_DEFAULT_MAX_STALE_MS = 60 * 60 * 1000;
/** Default clock skew allowed on `nbf` and `iat` (seconds); `exp` gets none. */
export const NEXUS_JWS_DEFAULT_SKEW_SECONDS = 60;

/** Longest accepted compact JWS (characters); matches the handler's ticket cap. */
const MAX_TOKEN_LEN = 8192;
/** Largest accepted key-set body (bytes), enforced while streaming. */
export const NEXUS_JWKS_MAX_BODY_BYTES = 64 * 1024;
/** Most keys read from one key set. */
const MAX_KEYS = 32;
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The JWS `typ` values these verifiers accept. */
export type NexusCleoRpcTyp = typeof CLEO_RPC_CONFIRM_TYP | typeof CLEO_RPC_GRANT_TYP;

/** One published key as Nexus serves it (RFC 8037 OKP JWK plus a status). */
export interface NexusRelayJwk {
  kid: string;
  kty: 'OKP';
  crv: 'Ed25519';
  alg?: 'EdDSA';
  use?: 'sig';
  x: string;
  /** `retired` keys stay published (verify only) during a rotation overlap. */
  status?: 'active' | 'retired';
  /**
   * G11: the organization this key may sign for. `*` (or absent, an older Nexus) = the deployment's shared key, not
   * org-bound. An organization id = a per-org host key, valid only for that org.
   */
  org_id?: string;
  /** The org slug of a per-org key: it may only sign as the host `nexus-<org_slug>`. */
  org_slug?: string;
}

/** G11: what a published key is bound to. `orgId === NEXUS_KEY_ANY_ORG` means not bound. */
export interface NexusKeyOrgBinding {
  orgId: string;
  orgSlug?: string;
}
/** `org_id` of the deployment's shared (not org-bound) Nexus relay key. */
export const NEXUS_KEY_ANY_ORG = '*';

/** The minimal readable-stream reader the key-set fetch consumes. */
export interface NexusBodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
}

/** The minimal `fetch` response the verifiers read. */
export interface NexusFetchResponse {
  ok: boolean;
  status: number;
  /**
   * Streaming body. When present the 64 KiB cap is enforced chunk by chunk,
   * before the whole body is buffered; when absent (simple mocks) `text()` is
   * read and then checked.
   */
  body?: { getReader(): NexusBodyReader } | null;
  text(): Promise<string>;
}

/** The minimal `fetch` the verifiers use; inject one in tests. */
export type NexusFetch = (
  url: string,
  init: { signal: AbortSignal; redirect: 'error'; headers: Record<string, string> },
) => Promise<NexusFetchResponse>;

/** Host-local record of an unexpected failure; never sent to callers. */
export interface NexusJwksErrorRecord {
  stage: 'fetch-keys' | 'verify';
  error: unknown;
}

/** Why a token was rejected (diagnostics and tests). */
export type NexusJwsRejection =
  | 'malformed'
  | 'bad-header'
  | 'wrong-alg'
  | 'wrong-typ'
  | 'unknown-kid'
  | 'bad-signature'
  | 'bad-claims'
  | 'wrong-iss'
  | 'expired'
  | 'not-yet-valid'
  | 'grant-id-mismatch';

/** Result of {@link NexusCleoRpcVerifiers.verifyCompact}. */
export type NexusJwsResult =
  | {
      ok: true;
      header: { alg: 'EdDSA'; typ: NexusCleoRpcTyp; kid: string };
      claims: Record<string, unknown>;
    }
  | { ok: false; reason: NexusJwsRejection };

/** Options for {@link createNexusCleoRpcVerifiers}. */
export interface NexusCleoRpcVerifierOptions {
  /** Nexus API public URL; the expected `iss` (trailing slashes are dropped). HTTPS required. */
  nexusApiUrl: string;
  /** Key-set URL; defaults to `<nexusApiUrl>/.well-known/nexus-relay-keys.json`. HTTPS required. */
  keysUrl?: string;
  /** Allow `http://` for localhost / 127.0.0.1 / [::1] only (local development and tests). */
  allowInsecureLocalhost?: boolean;
  /** `fetch` implementation; defaults to the global `fetch`. */
  fetch?: NexusFetch;
  /** Clock (ms since epoch); injected in tests. */
  now?: () => number;
  /** Key-set cache lifetime; defaults to {@link NEXUS_JWKS_DEFAULT_TTL_MS}. */
  cacheTtlMs?: number;
  /** Minimum gap between fetches; defaults to {@link NEXUS_JWKS_DEFAULT_MIN_REFRESH_MS}. */
  minRefreshIntervalMs?: number;
  /** Stale-if-error allowance past the TTL; defaults to {@link NEXUS_JWKS_DEFAULT_MAX_STALE_MS}. */
  maxStaleMs?: number;
  /** Key-set fetch timeout; defaults to 5 s. */
  fetchTimeoutMs?: number;
  /** Clock skew on `nbf` / `iat` in seconds; defaults to {@link NEXUS_JWS_DEFAULT_SKEW_SECONDS}. */
  clockSkewSeconds?: number;
  /** Receives unexpected errors (key fetch, crypto). Never changes an outcome. */
  onError?: (record: NexusJwksErrorRecord) => void;
}

/** The verifiers and helpers {@link createNexusCleoRpcVerifiers} returns. */
export interface NexusCleoRpcVerifiers {
  /** The expected `iss`: the normalized Nexus API URL. */
  readonly issuer: string;
  /** The key-set URL in use. */
  readonly keysUrl: string;
  /** Plug into `CleoRpcHandlerOptions.verifyConfirmTicket`. */
  verifyConfirmTicket: ConfirmTicketVerifier;
  /** Plug into `CleoRpcHandlerOptions.verifyMutationGrant`. */
  verifyMutationGrant: MutationGrantVerifier;
  /**
   * The kids of the currently published Ed25519 signing keys (active and
   * retired), for `CleoRpcHandlerOptions.allowedSenderKeyIds`. Empty when the
   * key set cannot be loaded. Pass it as a getter
   * (`allowedSenderKeyIds: () => nexus.getAllowedSenderKeyIds()`) so rotated
   * relay kids are picked up from the cached key set without a host restart.
   */
  getAllowedSenderKeyIds(): Promise<string[]>;
  /**
   * Every accepted sender id of the currently published keys (active and
   * retired): per key its kid, Nexus fingerprint and AgentMBX fingerprint
   * ({@link nexusRelaySenderKeyIds}), for
   * `allowedSenderKeyIds: () => nexus.getSenderKeyIds()`. Unlike
   * {@link getAllowedSenderKeyIds} it THROWS
   * {@link CleoRpcKeySourceUnavailableError} when no usable key set is loaded,
   * so a key-set outage defers requests instead of refusing them. A key set
   * that loaded with no usable keys yields `[]` (nobody is trusted).
   */
  getSenderKeyIds(forOrg?: { orgId: string }): Promise<string[]>;
  /** Raw base64 public keys authorized for an org and optional `nexus-<slug>` host; force bypasses the cache TTL. */
  getSenderPublicKeys(
    forOrg?: { orgId: string; host?: string },
    force?: boolean,
  ): Promise<string[]>;
  /**
   * G11: the org binding of the published key an envelope's `sig.key` names (its kid, Nexus fp or AgentMBX fp), or
   * `null` when no published key has that id. Throws {@link CleoRpcKeySourceUnavailableError} like
   * {@link getSenderKeyIds}.
   */
  getSenderKeyBinding(senderKeyId: string): Promise<NexusKeyOrgBinding | null>;
  /** Verify one compact JWS of the given `typ` (header, signature, iss, time claims). */
  verifyCompact(token: string, typ: NexusCleoRpcTyp): Promise<NexusJwsResult>;
  /** Force a key-set fetch now (still rate-limited). True when a fresh set was loaded. */
  refresh(): Promise<boolean>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmpty(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Strict base64url decode: rejects padding, stray characters and non-canonical trailing bits. */
function b64uDecode(segment: string): Buffer | null {
  if (!SEGMENT.test(segment)) return null;
  const bytes = Buffer.from(segment, 'base64url');
  return bytes.toString('base64url') === segment ? bytes : null;
}

function jsonObject(bytes: Buffer): Record<string, unknown> | null {
  try {
    const v = JSON.parse(bytes.toString('utf8')) as unknown;
    return isRecord(v) ? v : null;
  } catch {
    return null;
  }
}

function checkUrl(name: string, raw: string, allowInsecureLocalhost: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError('createNexusCleoRpcVerifiers: ' + name + ' is not a valid URL');
  }
  if (url.username || url.password) {
    throw new TypeError('createNexusCleoRpcVerifiers: ' + name + ' must not carry credentials');
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && allowInsecureLocalhost && LOCAL_HOSTS.has(url.hostname))
    return url;
  throw new TypeError(
    'createNexusCleoRpcVerifiers: ' +
      name +
      ' must be https (http only for localhost with allowInsecureLocalhost)',
  );
}

/**
 * Read a response body as UTF-8, refusing it once more than `maxBytes` arrive.
 * Streams `res.body` when available so an oversized (or endless) body from a
 * compromised host is cut off without being buffered.
 *
 * @param res - The fetch response.
 * @param maxBytes - Largest accepted body in bytes.
 * @returns The decoded body text.
 * @throws Error when the body exceeds `maxBytes` or is not valid UTF-8.
 */
export async function readNexusBodyCapped(
  res: NexusFetchResponse,
  maxBytes: number = NEXUS_JWKS_MAX_BODY_BYTES,
): Promise<string> {
  const body = res.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel('key set body too large');
        } catch {
          // Cancelling is best effort; the body is refused either way.
        }
        throw new Error('key set body too large');
      }
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('key set body too large');
  return text;
}

/**
 * Parse a key-set body into kid → Ed25519 public key. Keys that are not
 * Ed25519 signing keys, are malformed, or repeat a kid are skipped.
 *
 * @param body - The decoded JSON body of `nexus-relay-keys.json`.
 * @returns The usable keys (possibly empty), or `null` when the body is not a key set.
 */
export function parseNexusRelayKeySet(body: unknown): Map<string, KeyObject> | null {
  if (!isRecord(body) || !Array.isArray(body.keys)) return null;
  const out = new Map<string, KeyObject>();
  const seen = new Set<string>();
  for (const k of body.keys.slice(0, MAX_KEYS)) {
    if (!isRecord(k) || !isNonEmpty(k.kid) || k.kid.length > 256) continue;
    if (seen.has(k.kid)) {
      // A kid published twice is ambiguous: trust neither.
      out.delete(k.kid);
      continue;
    }
    seen.add(k.kid);
    if (k.kty !== 'OKP' || k.crv !== 'Ed25519') continue;
    if (k.use !== undefined && k.use !== 'sig') continue;
    if (k.alg !== undefined && k.alg !== 'EdDSA') continue;
    if (k.status !== undefined && k.status !== 'active' && k.status !== 'retired') continue;
    if (k.d !== undefined) continue; // never accept a private JWK as a verification key
    if (typeof k.x !== 'string') continue;
    const raw = b64uDecode(k.x);
    if (!raw || raw.length !== 32) continue;
    try {
      out.set(
        k.kid,
        createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: k.x }, format: 'jwk' }),
      );
    } catch {
      // not importable: skip
    }
  }
  return out;
}

/**
 * G11: the org binding of each published key, by kid. A key with no `org_id` (an older Nexus) is the shared key.
 * A malformed binding (a non-string org_id, an org_slug that is not a host-safe slug) binds the key to nobody
 * (`orgId: ''`), so it is trusted for no org.
 *
 * @param body - The decoded JSON body of `nexus-relay-keys.json`.
 * @returns kid -> binding (keys that parseNexusRelayKeySet drops are still listed; callers join on kid).
 */
export function parseNexusRelayKeyBindings(body: unknown): Map<string, NexusKeyOrgBinding> {
  const out = new Map<string, NexusKeyOrgBinding>();
  if (!isRecord(body) || !Array.isArray(body.keys)) return out;
  const dup = new Set<string>();
  for (const k of body.keys.slice(0, MAX_KEYS)) {
    if (!isRecord(k) || !isNonEmpty(k.kid)) continue;
    if (out.has(k.kid)) dup.add(k.kid);
    let orgId: string;
    if (k.org_id === undefined) orgId = NEXUS_KEY_ANY_ORG;
    else if (isNonEmpty(k.org_id) && k.org_id.length <= 64) orgId = k.org_id;
    else orgId = '';
    const slug = k.org_slug;
    if (
      slug !== undefined &&
      !(typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug))
    ) {
      out.set(k.kid, { orgId: '' });
      continue;
    }
    out.set(k.kid, { orgId, ...(typeof slug === 'string' ? { orgSlug: slug } : {}) });
  }
  for (const kid of dup) out.set(kid, { orgId: '' });
  return out;
}

/** G11: may a key with this binding speak for the org this host serves? */
export function nexusKeyBoundToOrg(b: NexusKeyOrgBinding | undefined, orgId: string): boolean {
  if (!b || b.orgId === '') return false;
  return b.orgId === NEXUS_KEY_ANY_ORG || b.orgId === orgId;
}

/**
 * Build Nexus-backed verifiers for `cleo-rpc` confirm tickets and mutation grants.
 *
 * @param options - Nexus URL, optional key-set URL, `fetch`, clock, cache and skew settings.
 * @returns Verifiers that plug into {@link createCleoRpcHandler}, plus key helpers.
 * @throws TypeError when `nexusApiUrl` or `keysUrl` is missing, not a URL, or not HTTPS
 *   (configuration errors only; verification throws only
 *   {@link CleoRpcKeySourceUnavailableError} when no key set is loaded).
 *
 * @example
 * const nexus = createNexusCleoRpcVerifiers({ nexusApiUrl: 'https://api.cleonexus.example' });
 * const rpc = createCleoRpcHandler(gateway, {
 *   expectedOrgId, expectedProjectId: relaySlug,
 *   allowedSenderKeyIds: () => nexus.getAllowedSenderKeyIds(),
 *   verifyConfirmTicket: nexus.verifyConfirmTicket,
 *   verifyMutationGrant: nexus.verifyMutationGrant,
 * });
 */
export function createNexusCleoRpcVerifiers(
  options: NexusCleoRpcVerifierOptions,
): NexusCleoRpcVerifiers {
  if (!isRecord(options) || !isNonEmpty(options.nexusApiUrl) || options.nexusApiUrl.trim() === '') {
    throw new TypeError('createNexusCleoRpcVerifiers: nexusApiUrl is required');
  }
  const insecureOk = options.allowInsecureLocalhost === true;
  // Nexus's iss is its PUBLIC_API_URL with trailing slashes dropped (grantIssuer).
  const issuer = options.nexusApiUrl.trim().replace(/\/+$/, '');
  checkUrl('nexusApiUrl', issuer, insecureOk);
  const keysUrl = checkUrl(
    'keysUrl',
    options.keysUrl ?? issuer + NEXUS_RELAY_KEYS_PATH,
    insecureOk,
  ).toString();

  const doFetch: NexusFetch | undefined =
    options.fetch ?? (globalThis.fetch as unknown as NexusFetch | undefined);
  const now = options.now ?? Date.now;
  const ttl = Math.max(0, options.cacheTtlMs ?? NEXUS_JWKS_DEFAULT_TTL_MS);
  const minGap = Math.max(0, options.minRefreshIntervalMs ?? NEXUS_JWKS_DEFAULT_MIN_REFRESH_MS);
  const maxStale = Math.max(0, options.maxStaleMs ?? NEXUS_JWKS_DEFAULT_MAX_STALE_MS);
  const timeoutMs = Math.max(1, options.fetchTimeoutMs ?? 5000);
  const skew = Math.max(0, options.clockSkewSeconds ?? NEXUS_JWS_DEFAULT_SKEW_SECONDS);

  let keys: Map<string, KeyObject> = new Map();
  let bindings: Map<string, NexusKeyOrgBinding> = new Map();
  /** When the current key set was loaded; null before the first success. */
  let loadedAt: number | null = null;
  /** When the last fetch started; drives the refresh rate limit. */
  let lastAttempt: number | null = null;
  let inflight: Promise<boolean> | null = null;

  const report = (record: NexusJwksErrorRecord): void => {
    try {
      options.onError?.(record);
    } catch {
      // Logging must never change the outcome.
    }
  };

  const load = async (): Promise<boolean> => {
    if (!doFetch) throw new Error('no fetch implementation available');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await doFetch(keysUrl, {
        signal: ctl.signal,
        redirect: 'error',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error('key set fetch failed with HTTP ' + res.status);
      const text = await readNexusBodyCapped(res, NEXUS_JWKS_MAX_BODY_BYTES);
      const decoded = JSON.parse(text) as unknown;
      const parsed = parseNexusRelayKeySet(decoded);
      if (!parsed) throw new Error('key set body is not { keys: [...] }');
      keys = parsed;
      bindings = parseNexusRelayKeyBindings(decoded);
      loadedAt = now();
      return true;
    } finally {
      clearTimeout(timer);
    }
  };

  /** Fetch the key set unless one was fetched within the rate-limit gap. Single-flight. */
  const refresh = (force = false): Promise<boolean> => {
    if (inflight) return inflight;
    const t = now();
    if (!force && lastAttempt !== null && t - lastAttempt < minGap) return Promise.resolve(false);
    lastAttempt = t;
    inflight = load()
      .catch((error: unknown) => {
        report({ stage: 'fetch-keys', error });
        return false;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  /** The current key set, refreshed when past its TTL; dropped once too stale. */
  const currentKeys = async (): Promise<Map<string, KeyObject>> => {
    if (loadedAt === null || now() - loadedAt >= ttl) await refresh();
    if (loadedAt === null || now() - loadedAt >= ttl + maxStale) return new Map();
    return keys;
  };

  /** Like {@link currentKeys}, but throws when no usable key set is loaded (transient). */
  const loadedKeys = async (): Promise<Map<string, KeyObject>> => {
    if (loadedAt === null || now() - loadedAt >= ttl) await refresh();
    if (loadedAt === null || now() - loadedAt >= ttl + maxStale) {
      throw new CleoRpcKeySourceUnavailableError(
        loadedAt === null
          ? 'the Nexus relay key set has not been loaded yet'
          : 'the Nexus relay key set is stale and could not be refreshed',
      );
    }
    return keys;
  };

  const keyFor = async (kid: string): Promise<KeyObject | null> => {
    const set = await loadedKeys();
    const hit = set.get(kid);
    if (hit) return hit;
    // Unknown kid: maybe a rotation we have not seen. One rate-limited refresh.
    if (await refresh()) return keys.get(kid) ?? null;
    return null;
  };

  const verifyCompact = async (token: string, typ: NexusCleoRpcTyp): Promise<NexusJwsResult> => {
    const fail = (reason: NexusJwsRejection): NexusJwsResult => ({ ok: false, reason });
    try {
      if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LEN) {
        return fail('malformed');
      }
      const parts = token.split('.');
      if (parts.length !== 3) return fail('malformed');
      const [h, p, s] = parts as [string, string, string];
      const hb = b64uDecode(h);
      const pb = b64uDecode(p);
      const sig = b64uDecode(s);
      if (!hb || !pb || !sig) return fail('malformed');
      const header = jsonObject(hb);
      if (!header) return fail('bad-header');
      if (header.alg !== 'EdDSA') return fail('wrong-alg');
      if (header.typ !== typ) return fail('wrong-typ');
      if (!isNonEmpty(header.kid)) return fail('bad-header');
      // No critical extensions are understood (RFC 7515 section 4.1.11).
      if (header.crit !== undefined) return fail('bad-header');
      if (sig.length !== 64) return fail('bad-signature');
      const key = await keyFor(header.kid);
      if (!key) return fail('unknown-kid');
      if (!edVerify(null, Buffer.from(h + '.' + p, 'ascii'), key, sig)) {
        return fail('bad-signature');
      }
      const claims = jsonObject(pb);
      if (!claims) return fail('bad-claims');
      if (claims.iss !== issuer) return fail('wrong-iss');
      if (!isNum(claims.exp)) return fail('bad-claims');
      const nowS = now() / 1000;
      if (claims.exp <= nowS) return fail('expired');
      if (claims.nbf !== undefined && (!isNum(claims.nbf) || claims.nbf > nowS + skew)) {
        return fail('not-yet-valid');
      }
      if (claims.iat !== undefined && (!isNum(claims.iat) || claims.iat > nowS + skew)) {
        return fail('not-yet-valid');
      }
      return { ok: true, header: { alg: 'EdDSA', typ, kid: header.kid }, claims };
    } catch (error) {
      if (isCleoRpcKeySourceUnavailable(error)) throw error;
      report({ stage: 'verify', error });
      return fail('malformed');
    }
  };

  const verifyConfirmTicket: ConfirmTicketVerifier = async (ticket) => {
    const r = await verifyCompact(ticket, CLEO_RPC_CONFIRM_TYP);
    if (!r.ok) return null;
    const c = r.claims;
    if (
      !isNonEmpty(c.jti) ||
      !isNonEmpty(c.op) ||
      !isNonEmpty(c.args_sha256) ||
      !isNonEmpty(c.caller) ||
      !isNonEmpty(c.org_id) ||
      !isNonEmpty(c.project_id) ||
      !isNum(c.exp)
    ) {
      return null;
    }
    const claims: CleoRpcConfirmClaims = {
      jti: c.jti,
      op: c.op,
      args_sha256: c.args_sha256,
      caller: c.caller,
      org_id: c.org_id,
      project_id: c.project_id,
      exp: c.exp,
    };
    return claims;
  };

  const verifyMutationGrant: MutationGrantVerifier = async (grant: CleoRpcMutationGrant) => {
    if (!isRecord(grant) || typeof grant.signature !== 'string') return null;
    const r = await verifyCompact(grant.signature, CLEO_RPC_GRANT_TYP);
    if (!r.ok) return null;
    const c = r.claims;
    if (
      !isNonEmpty(c.org_id) ||
      !isNonEmpty(c.project_id) ||
      !isNonEmpty(c.agent_label) ||
      !isNum(c.exp)
    ) {
      return null;
    }
    if (c.op !== undefined && !isNonEmpty(c.op)) return null;
    if (c.args_sha256 !== undefined && !isNonEmpty(c.args_sha256)) return null;
    if (c.jti !== undefined && !isNonEmpty(c.jti)) return null;
    if (c.single_use !== undefined && typeof c.single_use !== 'boolean') return null;
    if (c.single_use === true && c.jti === undefined) return null;
    if (c.delegated_by !== undefined && c.delegated_by !== 'owner' && c.delegated_by !== 'lead') {
      return null;
    }
    if (c.delegator !== undefined && !isRecord(c.delegator)) return null;
    const delegator = isRecord(c.delegator) ? c.delegator : undefined;
    for (const field of ['owner_id', 'session_id', 'host_key_id'] as const) {
      if (delegator?.[field] !== undefined && !isNonEmpty(delegator[field])) return null;
    }
    if (c.rule_id !== undefined && !isNonEmpty(c.rule_id)) return null;
    if (
      c.rule_operations !== undefined &&
      (!Array.isArray(c.rule_operations) || !c.rule_operations.every(isNonEmpty))
    ) {
      return null;
    }
    // Nexus always signs grant_id; it must be present and name this envelope's grant.
    if (!isNonEmpty(c.grant_id) || c.grant_id !== grant.grant_id) return null;
    const claims: CleoRpcGrantClaims = {
      exp: c.exp,
      org_id: c.org_id,
      project_id: c.project_id,
      agent_label: c.agent_label,
      ...(c.op !== undefined ? { op: c.op as string } : {}),
      ...(c.args_sha256 !== undefined ? { args_sha256: c.args_sha256 as string } : {}),
      ...(c.jti !== undefined ? { jti: c.jti as string } : {}),
      ...(c.single_use !== undefined ? { single_use: c.single_use as boolean } : {}),
      ...(c.delegated_by !== undefined ? { delegated_by: c.delegated_by as 'owner' | 'lead' } : {}),
      ...(delegator
        ? {
            delegator: {
              ...(delegator.owner_id !== undefined
                ? { owner_id: delegator.owner_id as string }
                : {}),
              ...(delegator.session_id !== undefined
                ? { session_id: delegator.session_id as string }
                : {}),
              ...(delegator.host_key_id !== undefined
                ? { host_key_id: delegator.host_key_id as string }
                : {}),
            },
          }
        : {}),
      ...(c.rule_id !== undefined ? { rule_id: c.rule_id as string } : {}),
      ...(c.rule_operations !== undefined
        ? { rule_operations: c.rule_operations as string[] }
        : {}),
    };
    return claims;
  };

  return {
    issuer,
    keysUrl,
    verifyConfirmTicket,
    verifyMutationGrant,
    verifyCompact,
    refresh,
    async getAllowedSenderKeyIds(): Promise<string[]> {
      return [...(await currentKeys()).keys()];
    },
    async getSenderKeyIds(forOrg?: { orgId: string }): Promise<string[]> {
      const out = new Set<string>();
      for (const [kid, key] of await loadedKeys()) {
        // G11: a key bound to another org is not a sender for this host's org.
        if (forOrg && !nexusKeyBoundToOrg(bindings.get(kid), forOrg.orgId)) continue;
        for (const id of nexusRelaySenderKeyIds(kid, key)) out.add(id);
      }
      return [...out];
    },
    async getSenderPublicKeys(
      forOrg?: { orgId: string; host?: string },
      force = false,
    ): Promise<string[]> {
      if (force) await refresh(true);
      const out = new Set<string>();
      for (const [kid, key] of await loadedKeys()) {
        const binding = bindings.get(kid);
        if (forOrg && !nexusKeyBoundToOrg(binding, forOrg.orgId)) continue;
        if (forOrg?.host && binding?.orgSlug && forOrg.host !== `nexus-${binding.orgSlug}`)
          continue;
        const x = key.export({ format: 'jwk' }).x;
        if (typeof x === 'string') out.add(Buffer.from(x, 'base64url').toString('base64'));
      }
      return [...out];
    },
    async getSenderKeyBinding(senderKeyId: string): Promise<NexusKeyOrgBinding | null> {
      for (const [kid, key] of await loadedKeys()) {
        if (nexusRelaySenderKeyIds(kid, key).includes(senderKeyId))
          return bindings.get(kid) ?? null;
      }
      return null;
    },
  };
}
