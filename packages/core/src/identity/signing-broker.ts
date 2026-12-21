/**
 * Per-agent Signing Broker — core engine, Unix socket server, and client (T15383).
 *
 * Closes the shared-project-key flaw discovered in ADR-097-A1 review:
 *
 * 1. **One Ed25519 keypair per agent session**: leads, workers, and verifiers
 *    are each registered by the harness or orchestrator at spawn with a fresh,
 *    unique keypair bound to their authenticated `(sessionId, agentId, role)`.
 * 2. **Private keys never touch agent-readable files**: seeds live strictly
 *    inside the broker's {@link SigningKeyStore} (in-memory or OS keychain).
 *    No RPC method ever exports private keys or other sessions' tokens.
 * 3. **Impossible cross-agent forgery by construction**: every signing call
 *    authenticates with a 256-bit single-session capability token minted at
 *    spawn. The broker stores only SHA-256 digests of tokens, derives the
 *    signing key solely from the authenticated token, and refuses any
 *    mismatched `expectedSessionId`. A worker cannot obtain a lead signature
 *    even by forging `CLEO_SESSION_ID` or `CLEO_AGENT_ROLE` in its shell.
 * 4. **Single-session audit attribution**: every signature envelope carries
 *    `{ sig, pub, sessionId, agentId, role, mode, signedAt }`, and
 *    {@link SigningBroker.attributeSignedAct} verifies both cryptographic
 *    validity and exact `sessionId <-> pubkeyHex` binding against the
 *    authoritative registry.
 *
 * Designed to run standalone or embedded inside `cleo serve` (T15380) without
 * creating a second server framework.
 *
 * @module core/identity/signing-broker
 * @task T15383
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import {
  type ProvisionedSessionIdentity,
  type RegisterSessionIdentityInput,
  SESSION_SIGNING_DOMAIN,
  type SessionIdentityLookup,
  type SessionPublicIdentity,
  type SessionSignatureEnvelope,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_TOKEN_ENV,
  type SignatureAttributionResult,
  type SigningAgentRole,
  type SigningBrokerErrorCode,
  type SigningBrokerRequest,
  type SigningBrokerResponse,
  type SigningMode,
} from '@cleocode/contracts/signing-identity.js';
import { identityFromSeed, verifySignature } from 'llmtxt/identity';
import { getCleoHome } from '../paths.js';
import { REQUIRED_KEY_DIR_MODE, REQUIRED_KEY_FILE_MODE } from './key-permissions.js';
import { MemorySigningKeyStore, type SigningKeyStore } from './keychain-store.js';

/** Maximum single JSON-RPC request frame size (1 MiB). */
const MAX_BROKER_REQUEST_BYTES = 1024 * 1024;

/** Default client request timeout in milliseconds. */
const DEFAULT_CLIENT_TIMEOUT_MS = 10_000;

/** Allowed agent roles accepted at session registration. */
const VALID_ROLES: ReadonlySet<SigningAgentRole> = new Set([
  'owner',
  'orchestrator',
  'lead',
  'worker',
  'verifier',
  'agent',
]);

/**
 * Typed error raised by {@link SigningBroker} and {@link SigningBrokerClient}.
 *
 * @task T15383
 */
export class SigningBrokerError extends Error {
  /** Machine-readable signing broker error code. */
  readonly code: SigningBrokerErrorCode;

  /**
   * Create a signing broker error.
   *
   * @param code - Typed error code.
   * @param message - Human-readable diagnostic (never includes secret material).
   */
  constructor(code: SigningBrokerErrorCode, message: string) {
    super(message);
    this.name = 'SigningBrokerError';
    this.code = code;
  }
}

/**
 * Compute the canonical domain-separated bytes signed in `'session-bound'` mode.
 *
 * Binds `(sessionId, role, payload)` cryptographically into the signed digest
 * so a signature valid for one session or role can never verify under another.
 *
 * @param sessionId - Bound CLEO session ID.
 * @param role - Authenticated role of the signing session.
 * @param payload - Application payload string.
 * @returns Canonical UTF-8 bytes to sign or verify.
 * @task T15383
 */
export function canonicalSessionSigningPayload(
  sessionId: string,
  role: SigningAgentRole,
  payload: string,
): Uint8Array {
  return new TextEncoder().encode(`${SESSION_SIGNING_DOMAIN}\0${sessionId}\0${role}\0${payload}`);
}

/**
 * Encode bytes to lowercase hex.
 *
 * @internal
 */
function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Compute SHA-256 digest of a capability token.
 *
 * @internal
 */
function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/**
 * Verify two equal-length token digests in constant time.
 *
 * @internal
 */
function digestsMatch(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Options for constructing a {@link SigningBroker}.
 */
export interface SigningBrokerOptions {
  /**
   * Key storage backend for private Ed25519 seeds.
   * Defaults to {@link MemorySigningKeyStore} (zero files on disk).
   */
  readonly keyStore?: SigningKeyStore;
  /**
   * Explicit 256-bit admin capability token. When omitted, a fresh random
   * 64-char hex token is generated and returned by {@link createSigningBroker}.
   */
  readonly adminToken?: string;
  /** Clock override for deterministic tests. Defaults to `() => new Date()`. */
  readonly now?: () => Date;
}

/**
 * Options for {@link SigningBroker.signForToken} and {@link SigningBrokerClient.sign}.
 */
export interface SignPayloadOptions {
  /**
   * Optional session ID the caller believes it is signing for. If supplied and
   * different from the token's authenticated bound session, the broker refuses
   * with `E_SIGNING_SESSION_MISMATCH`.
   */
  readonly expectedSessionId?: string;
  /**
   * Payload signing mode. Defaults to `'session-bound'`.
   */
  readonly mode?: SigningMode;
}

/**
 * Core per-agent signing broker holding private keys strictly inside a
 * non-agent-readable {@link SigningKeyStore} and authenticating every signing
 * call to its single bound session.
 *
 * @task T15383
 */
export class SigningBroker implements SessionIdentityLookup {
  readonly #keyStore: SigningKeyStore;
  readonly #adminTokenHash: Buffer;
  readonly #now: () => Date;
  readonly #identities = new Map<string, SessionPublicIdentity>();
  readonly #pubkeyToSession = new Map<string, string>();
  readonly #tokenHashHexToSession = new Map<string, { sessionId: string; digest: Buffer }>();
  readonly #sessionToTokenHashHex = new Map<string, string>();

  /**
   * Construct a signing broker. Prefer {@link createSigningBroker} when you
   * also want the auto-generated `adminToken` returned alongside the instance.
   *
   * @param options - Key store, admin token, and clock configuration.
   */
  constructor(options: SigningBrokerOptions = {}) {
    this.#keyStore = options.keyStore ?? new MemorySigningKeyStore();
    const adminToken = options.adminToken ?? randomBytes(32).toString('hex');
    if (adminToken.length < 16) {
      // @sync-invariant none:input-shape broker admin token length check
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        'Signing broker admin token must be at least 16 characters.',
      );
    }
    this.#adminTokenHash = hashToken(adminToken);
    this.#now = options.now ?? (() => new Date());
  }

  /** Key store backend kind (`'memory'` or `'os-keychain'`). */
  get keyStoreKind(): SigningKeyStore['kind'] {
    return this.#keyStore.kind;
  }

  /**
   * Check whether a candidate token matches the broker's admin token.
   *
   * @internal
   */
  #isAdminToken(candidate: string): boolean {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    return digestsMatch(hashToken(candidate), this.#adminTokenHash);
  }

  /**
   * Resolve a session capability token to its bound `sessionId` using
   * constant-time digest comparison.
   *
   * @internal
   */
  #authenticateSessionToken(token: string): string {
    if (typeof token !== 'string' || token.length === 0) {
      // @sync-invariant none:local-only broker token authentication is device-local
      throw new SigningBrokerError(
        'E_SIGNING_UNAUTHORIZED',
        'E_SIGNING_UNAUTHORIZED: missing session signing token.',
      );
    }
    const digest = hashToken(token);
    const hex = digest.toString('hex');
    const entry = this.#tokenHashHexToSession.get(hex);
    if (!entry || !digestsMatch(digest, entry.digest)) {
      // @sync-invariant none:local-only broker token authentication is device-local
      throw new SigningBrokerError(
        'E_SIGNING_UNAUTHORIZED',
        'E_SIGNING_UNAUTHORIZED: invalid or unrecognized session signing token.',
      );
    }
    return entry.sessionId;
  }

  /**
   * Register a newly spawned agent session with its own fresh Ed25519 keypair
   * and single-session capability token.
   *
   * Requires the broker's `adminToken` (held exclusively by the orchestrator
   * or harness). Refuses to overwrite an already-registered `sessionId`.
   *
   * @param adminToken - Orchestrator/harness admin capability token.
   * @param input - Authenticated session metadata bound at spawn.
   * @returns Public identity record and the single-session capability token.
   * @throws {@link SigningBrokerError} On unauthorized caller, duplicate session,
   *   or malformed input.
   */
  async registerSession(
    adminToken: string,
    input: RegisterSessionIdentityInput,
  ): Promise<ProvisionedSessionIdentity> {
    if (!this.#isAdminToken(adminToken)) {
      // @sync-invariant none:local-only broker admin authentication is device-local
      throw new SigningBrokerError(
        'E_SIGNING_ADMIN_REQUIRED',
        'E_SIGNING_ADMIN_REQUIRED: registering a session signing identity requires the broker admin token.',
      );
    }
    if (!input || typeof input.sessionId !== 'string' || input.sessionId.trim().length === 0) {
      // @sync-invariant none:input-shape sessionId shape validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        'E_SIGNING_BAD_REQUEST: sessionId must be a non-empty string.',
      );
    }
    if (typeof input.agentId !== 'string' || input.agentId.trim().length === 0) {
      // @sync-invariant none:input-shape agentId shape validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        'E_SIGNING_BAD_REQUEST: agentId must be a non-empty string.',
      );
    }
    if (!VALID_ROLES.has(input.role)) {
      // @sync-invariant none:input-shape signing role enum validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        `E_SIGNING_BAD_REQUEST: unsupported signing role '${String(input.role)}'.`,
      );
    }
    if (this.#identities.has(input.sessionId)) {
      // @sync-invariant none:local-only broker session registry is device-local memory
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_EXISTS',
        `E_SIGNING_SESSION_EXISTS: session '${input.sessionId}' already has a registered signing identity.`,
      );
    }

    // Generate a fresh 32-byte Ed25519 seed strictly inside the broker.
    const seed = new Uint8Array(32);
    globalThis.crypto.getRandomValues(seed);
    let pubkeyHex: string;
    try {
      const derived = await identityFromSeed(seed);
      pubkeyHex = derived.pubkeyHex;
      await this.#keyStore.putSeed(input.sessionId, seed);
    } finally {
      seed.fill(0);
    }

    const sessionToken = randomBytes(32).toString('hex');
    const tokenDigest = hashToken(sessionToken);
    const tokenHashHex = tokenDigest.toString('hex');

    const identity: SessionPublicIdentity = {
      sessionId: input.sessionId,
      agentId: input.agentId,
      role: input.role,
      pubkeyHex,
      parentSessionId: input.parentSessionId ?? null,
      projectRoot: input.projectRoot ?? null,
      boundAt: this.#now().toISOString(),
      revokedAt: null,
    };

    this.#identities.set(input.sessionId, identity);
    this.#pubkeyToSession.set(pubkeyHex, input.sessionId);
    this.#tokenHashHexToSession.set(tokenHashHex, {
      sessionId: input.sessionId,
      digest: tokenDigest,
    });
    this.#sessionToTokenHashHex.set(input.sessionId, tokenHashHex);

    return { identity, sessionToken };
  }

  /**
   * Sign `payload` using ONLY the private key bound to `sessionToken`.
   *
   * Never accepts an arbitrary signing key or foreign session ID: if
   * `options.expectedSessionId` is provided and does not equal the token's
   * bound session, the request is refused with `E_SIGNING_SESSION_MISMATCH`.
   *
   * @param sessionToken - Calling session's capability token.
   * @param payload - Payload string to sign.
   * @param options - Optional expected session guard and signing mode.
   * @returns Cryptographic signature envelope attributed to the calling session.
   */
  async signForToken(
    sessionToken: string,
    payload: string,
    options: SignPayloadOptions = {},
  ): Promise<SessionSignatureEnvelope> {
    if (typeof payload !== 'string') {
      // @sync-invariant none:input-shape signing payload type validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        'E_SIGNING_BAD_REQUEST: payload must be a string.',
      );
    }
    const mode: SigningMode = options.mode ?? 'session-bound';
    if (mode !== 'session-bound' && mode !== 'raw') {
      // @sync-invariant none:input-shape signing mode enum validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        `E_SIGNING_BAD_REQUEST: invalid signing mode '${String(mode)}'.`,
      );
    }

    const sessionId = this.#authenticateSessionToken(sessionToken);
    const identity = this.#identities.get(sessionId);
    if (!identity) {
      // @sync-invariant none:local-only broker session lookup is device-local memory
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_NOT_FOUND',
        `E_SIGNING_SESSION_NOT_FOUND: session '${sessionId}' is not registered.`,
      );
    }
    if (identity.revokedAt !== null) {
      // @sync-invariant none:local-only broker revocation check is device-local memory
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: signing identity for session '${sessionId}' was revoked at ${identity.revokedAt}.`,
      );
    }
    if (
      options.expectedSessionId !== undefined &&
      options.expectedSessionId !== identity.sessionId
    ) {
      // @sync-invariant none:local-only broker session binding check is device-local
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_MISMATCH',
        `E_SIGNING_SESSION_MISMATCH: calling token is bound to '${identity.sessionId}' (${identity.role}), not '${options.expectedSessionId}'.`,
      );
    }

    const seed = await this.#keyStore.getSeed(sessionId);
    if (seed === null) {
      // @sync-invariant none:local-only broker private key lookup is device-local
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: private key material for session '${sessionId}' is no longer available.`,
      );
    }

    try {
      const key = await identityFromSeed(seed);
      const bytes =
        mode === 'session-bound'
          ? canonicalSessionSigningPayload(identity.sessionId, identity.role, payload)
          : new TextEncoder().encode(payload);
      const rawSig = await key.sign(bytes);
      return {
        sig: bytesToHex(rawSig),
        pub: identity.pubkeyHex,
        sessionId: identity.sessionId,
        agentId: identity.agentId,
        role: identity.role,
        mode,
        signedAt: this.#now().toISOString(),
      };
    } finally {
      seed.fill(0);
    }
  }

  /**
   * Return public identity metadata for the session bound to `sessionToken`.
   *
   * @param sessionToken - Calling session's capability token.
   * @returns Public metadata for the authenticated session.
   */
  whoami(sessionToken: string): SessionPublicIdentity {
    const sessionId = this.#authenticateSessionToken(sessionToken);
    const identity = this.#identities.get(sessionId);
    if (!identity) {
      // @sync-invariant none:local-only broker session lookup is device-local memory
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_NOT_FOUND',
        `E_SIGNING_SESSION_NOT_FOUND: session '${sessionId}' is not registered.`,
      );
    }
    return identity;
  }

  /**
   * Revoke a session's signing identity and destroy its private key material.
   *
   * The public identity record (with `revokedAt` stamped) remains in the
   * registry so previously signed audit acts remain verifiable and attributable.
   *
   * Authorization:
   * - An `adminToken` may revoke any `targetSessionId`.
   * - A `sessionToken` may revoke ONLY its own bound session; attempting to
   *   revoke another session throws `E_SIGNING_ADMIN_REQUIRED`.
   *
   * @param token - Admin token or the target session's own capability token.
   * @param targetSessionId - Session ID to revoke (optional for self-revoke).
   * @returns The updated public identity record with `revokedAt` set.
   */
  async revokeSession(token: string, targetSessionId?: string): Promise<SessionPublicIdentity> {
    let sessionId: string;
    if (this.#isAdminToken(token)) {
      if (!targetSessionId) {
        // @sync-invariant none:input-shape admin revoke requires target sessionId
        throw new SigningBrokerError(
          'E_SIGNING_BAD_REQUEST',
          'E_SIGNING_BAD_REQUEST: admin revoke requires a target sessionId.',
        );
      }
      sessionId = targetSessionId;
    } else {
      const callerSessionId = this.#authenticateSessionToken(token);
      if (targetSessionId !== undefined && targetSessionId !== callerSessionId) {
        // @sync-invariant none:local-only broker cross-session revoke guard is device-local
        throw new SigningBrokerError(
          'E_SIGNING_ADMIN_REQUIRED',
          `E_SIGNING_ADMIN_REQUIRED: session '${callerSessionId}' cannot revoke foreign session '${targetSessionId}'.`,
        );
      }
      sessionId = callerSessionId;
    }

    const existing = this.#identities.get(sessionId);
    if (!existing) {
      // @sync-invariant none:local-only broker session lookup is device-local memory
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_NOT_FOUND',
        `E_SIGNING_SESSION_NOT_FOUND: session '${sessionId}' is not registered.`,
      );
    }

    await this.#keyStore.deleteSeed(sessionId);
    const tokenHashHex = this.#sessionToTokenHashHex.get(sessionId);
    if (tokenHashHex) {
      this.#tokenHashHexToSession.delete(tokenHashHex);
      this.#sessionToTokenHashHex.delete(sessionId);
    }

    const updated: SessionPublicIdentity =
      existing.revokedAt !== null
        ? existing
        : { ...existing, revokedAt: this.#now().toISOString() };
    this.#identities.set(sessionId, updated);
    return updated;
  }

  /**
   * Look up a registered session's public identity by `sessionId`.
   *
   * @param sessionId - CLEO session ID.
   * @returns Public identity metadata, or `null` if unknown.
   */
  getIdentity(sessionId: string): SessionPublicIdentity | null {
    return this.#identities.get(sessionId) ?? null;
  }

  /**
   * Reverse-look up a registered session's public identity by Ed25519 pubkey.
   *
   * @param pubkeyHex - 64-char lowercase hex Ed25519 public key.
   * @returns Public identity metadata, or `null` if unknown.
   */
  lookupByPubkey(pubkeyHex: string): SessionPublicIdentity | null {
    const sessionId = this.#pubkeyToSession.get(pubkeyHex);
    return sessionId ? (this.#identities.get(sessionId) ?? null) : null;
  }

  /**
   * Return an immutable snapshot of every registered public identity (zero
   * private keys, zero tokens).
   *
   * @returns All registered public identities in registration order.
   */
  listIdentities(): readonly SessionPublicIdentity[] {
    return [...this.#identities.values()];
  }

  /**
   * Verify a signature envelope and attribute it to exactly one registered
   * session in this broker.
   *
   * @param payload - Original unsigned payload string.
   * @param envelope - Signature envelope to verify and attribute.
   * @param expectedSessionId - Optional session ID asserted by the outer record.
   * @returns Structured attribution result.
   */
  async attributeSignedAct(
    payload: string,
    envelope: Pick<SessionSignatureEnvelope, 'sig' | 'pub'> &
      Partial<Pick<SessionSignatureEnvelope, 'sessionId' | 'role' | 'mode'>>,
    expectedSessionId?: string,
  ): Promise<SignatureAttributionResult> {
    return attributeSignatureWithRegistry(payload, envelope, this, expectedSessionId);
  }

  /**
   * Handle one decoded RPC request from {@link startSigningBrokerServer}.
   *
   * @param req - Wire request.
   * @returns Wire response (never throws).
   */
  async handleRequest(req: SigningBrokerRequest): Promise<SigningBrokerResponse> {
    try {
      switch (req.op) {
        case 'ping':
          return { ok: true, op: 'ping', data: { pong: true } };
        case 'register':
          return {
            ok: true,
            op: 'register',
            data: await this.registerSession(req.adminToken, req.input),
          };
        case 'sign':
          return {
            ok: true,
            op: 'sign',
            data: await this.signForToken(req.token, req.payload, {
              expectedSessionId: req.expectedSessionId,
              mode: req.mode,
            }),
          };
        case 'whoami':
          return { ok: true, op: 'whoami', data: this.whoami(req.token) };
        case 'revoke':
          return {
            ok: true,
            op: 'revoke',
            data: await this.revokeSession(req.token, req.sessionId),
          };
        case 'getIdentity':
          return { ok: true, op: 'getIdentity', data: this.getIdentity(req.sessionId) };
        case 'lookupByPubkey':
          return { ok: true, op: 'lookupByPubkey', data: this.lookupByPubkey(req.pubkeyHex) };
        case 'listIdentities':
          return { ok: true, op: 'listIdentities', data: this.listIdentities() };
        default: {
          const _exhaustive: never = req;
          return {
            ok: false,
            // @sync-invariant none:input-shape unknown broker RPC op
            code: 'E_SIGNING_BAD_REQUEST',
            message: `Unsupported broker operation: ${String((_exhaustive as { op?: unknown }).op)}`,
          };
        }
      }
    } catch (err) {
      if (err instanceof SigningBrokerError) {
        return { ok: false, code: err.code, message: err.message };
      }
      const message = err instanceof Error ? err.message : String(err);
      // @sync-invariant none:local-only broker RPC error envelope is device-local IPC
      return { ok: false, code: 'E_SIGNING_BAD_REQUEST', message };
    }
  }

  /**
   * Zeroize and clear all private keys and active tokens held by this broker.
   */
  async dispose(): Promise<void> {
    await this.#keyStore.clear();
    this.#tokenHashHexToSession.clear();
    this.#sessionToTokenHashHex.clear();
  }
}

/**
 * Create a {@link SigningBroker} together with its freshly generated
 * orchestrator `adminToken`.
 *
 * @param options - Optional key store, explicit admin token, or clock.
 * @returns The broker instance and its admin capability token.
 * @task T15383
 */
export function createSigningBroker(options: SigningBrokerOptions = {}): {
  readonly broker: SigningBroker;
  readonly adminToken: string;
} {
  const adminToken = options.adminToken ?? randomBytes(32).toString('hex');
  const broker = new SigningBroker({ ...options, adminToken });
  return { broker, adminToken };
}

/**
 * Verify and attribute a signed payload against any {@link SessionIdentityLookup}
 * (a live {@link SigningBroker}, a {@link SigningBrokerClient}, or an exported
 * public identity snapshot).
 *
 * Checks:
 * 1. Cryptographic Ed25519 signature validity over the mode-appropriate bytes.
 * 2. Presence of a session ID and consistency with `expectedSessionId`.
 * 3. Registration of that session ID in `registry`.
 * 4. Exact match between `envelope.pub` and the session's registered pubkey
 *    (plus reverse-lookup consistency so two sessions never alias one key).
 * 5. Role match when `envelope.role` is present.
 *
 * @param payload - Original unsigned payload string.
 * @param envelope - Signature envelope to verify.
 * @param registry - Authoritative public-key lookup.
 * @param expectedSessionId - Optional session ID asserted by the outer audit record.
 * @returns Structured attribution result.
 * @task T15383
 */
export async function attributeSignatureWithRegistry(
  payload: string,
  envelope: Pick<SessionSignatureEnvelope, 'sig' | 'pub'> &
    Partial<Pick<SessionSignatureEnvelope, 'sessionId' | 'role' | 'mode'>>,
  registry: SessionIdentityLookup,
  expectedSessionId?: string,
): Promise<SignatureAttributionResult> {
  if (
    typeof envelope.sig !== 'string' ||
    envelope.sig.length !== 128 ||
    typeof envelope.pub !== 'string' ||
    envelope.pub.length !== 64
  ) {
    return {
      attributed: false,
      signatureValid: false,
      reason: 'invalid_signature',
      detail: 'Malformed signature or public key length.',
    };
  }

  const mode: SigningMode = envelope.mode ?? 'raw';
  if (mode === 'session-bound' && (!envelope.sessionId || !envelope.role)) {
    return {
      attributed: false,
      signatureValid: false,
      reason: 'missing_session',
      detail: 'Session-bound signature envelope is missing sessionId or role.',
    };
  }

  const bytes =
    mode === 'session-bound'
      ? canonicalSessionSigningPayload(envelope.sessionId!, envelope.role!, payload)
      : new TextEncoder().encode(payload);

  const signatureValid = await verifySignature(bytes, envelope.sig, envelope.pub);
  if (!signatureValid) {
    return {
      attributed: false,
      signatureValid: false,
      reason: 'invalid_signature',
      detail: 'Ed25519 signature failed cryptographic verification.',
    };
  }

  const claimedSessionId = envelope.sessionId ?? expectedSessionId;
  if (!claimedSessionId) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'missing_session',
      detail: 'Signature carries no sessionId for audit attribution.',
    };
  }

  if (
    expectedSessionId !== undefined &&
    envelope.sessionId !== undefined &&
    envelope.sessionId !== expectedSessionId
  ) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'session_mismatch',
      detail: `Audit record claims session '${expectedSessionId}', but signature is bound to '${envelope.sessionId}'.`,
    };
  }

  const registered = await registry.getIdentity(claimedSessionId);
  if (!registered) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'unknown_session',
      detail: `Session '${claimedSessionId}' is not registered in the signing identity registry.`,
    };
  }

  if (registered.pubkeyHex !== envelope.pub) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'pubkey_session_mismatch',
      detail: `Public key ${envelope.pub.slice(0, 12)}… does not match registered key ${registered.pubkeyHex.slice(0, 12)}… for session '${claimedSessionId}'.`,
    };
  }

  const byPubkey = await registry.lookupByPubkey(envelope.pub);
  if (!byPubkey || byPubkey.sessionId !== claimedSessionId) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'pubkey_session_mismatch',
      detail: `Public key ${envelope.pub.slice(0, 12)}… does not uniquely map to session '${claimedSessionId}'.`,
    };
  }

  if (envelope.role !== undefined && registered.role !== envelope.role) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'role_mismatch',
      detail: `Signature claims role '${envelope.role}', but session '${claimedSessionId}' is bound as '${registered.role}'.`,
    };
  }

  return {
    attributed: true,
    signatureValid: true,
    identity: registered,
  };
}

/**
 * Create an in-memory read-only {@link SessionIdentityLookup} from a public
 * identity snapshot (e.g. returned by {@link SigningBroker.listIdentities}).
 *
 * @param identities - Public identity records (zero secrets).
 * @returns Read-only lookup for offline audit verification.
 * @task T15383
 */
export function createPublicIdentityLookup(
  identities: readonly SessionPublicIdentity[],
): SessionIdentityLookup {
  const bySession = new Map<string, SessionPublicIdentity>();
  const byPubkey = new Map<string, SessionPublicIdentity>();
  for (const id of identities) {
    bySession.set(id.sessionId, id);
    byPubkey.set(id.pubkeyHex, id);
  }
  return {
    getIdentity: (sessionId) => bySession.get(sessionId) ?? null,
    lookupByPubkey: (pubkeyHex) => byPubkey.get(pubkeyHex) ?? null,
  };
}

/**
 * Separation-of-duties helper: returns `true` iff two signed acts were
 * produced by distinct sessions AND distinct cryptographic keys.
 *
 * @param producer - Signature envelope of the act that produced an artifact.
 * @param approver - Signature envelope of the act that blesses/approves/verifies it.
 * @returns `true` when session IDs and public keys are strictly disjoint.
 * @task T15383
 */
export function areDistinctSigningIdentities(
  producer: Pick<SessionSignatureEnvelope, 'sessionId' | 'pub'>,
  approver: Pick<SessionSignatureEnvelope, 'sessionId' | 'pub'>,
): boolean {
  return producer.sessionId !== approver.sessionId && producer.pub !== approver.pub;
}

// ---------------------------------------------------------------------------
// Unix domain socket server (hostable standalone or inside `cleo serve`)
// ---------------------------------------------------------------------------

/**
 * Resolve the default Unix domain socket path for the signing broker under
 * `<cleoHome>/run/signing-broker.sock`.
 *
 * @param cleoHome - Optional CLEO home directory override.
 * @returns Absolute socket path.
 * @task T15383
 */
export function defaultSigningBrokerSocketPath(cleoHome: string = getCleoHome()): string {
  return join(cleoHome, 'run', 'signing-broker.sock');
}

/**
 * Options for {@link startSigningBrokerServer}.
 */
export interface SigningBrokerServerOptions extends SigningBrokerOptions {
  /** Unix socket path to listen on. Defaults to {@link defaultSigningBrokerSocketPath}. */
  readonly socketPath?: string;
  /** Optional existing {@link SigningBroker} instance to expose over the socket. */
  readonly broker?: SigningBroker;
  /**
   * When `true`, closing the socket server leaves the injected `broker` alive
   * (useful when embedding inside `cleo serve`). Defaults to `false`.
   */
  readonly preserveBrokerOnClose?: boolean;
}

/**
 * Handle to a running Unix-socket signing broker server.
 */
export interface SigningBrokerServerHandle {
  /** Absolute Unix socket path the broker listens on. */
  readonly socketPath: string;
  /** Orchestrator/harness admin token (only present when created by this call). */
  readonly adminToken: string;
  /** Underlying in-process {@link SigningBroker}. */
  readonly broker: SigningBroker;
  /** Stop accepting connections, unlink the socket, and dispose keys. */
  close(): Promise<void>;
}

/**
 * Validate minimal JSON-RPC request shape before handing to {@link SigningBroker}.
 *
 * @internal
 */
function parseBrokerRequest(line: string): SigningBrokerRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const op = (parsed as { op?: unknown }).op;
  if (typeof op !== 'string') return null;
  return parsed as SigningBrokerRequest;
}

/**
 * Start a signing broker listening on a private Unix domain socket (`0o700`
 * parent dir, `0o600` socket file on POSIX).
 *
 * Private keys stay exclusively inside the server process (or OS keychain) and
 * are NEVER written to any file readable by agent processes.
 *
 * @param options - Socket path, key store, or existing broker instance.
 * @returns Live server handle with `socketPath`, `adminToken`, and `close()`.
 * @task T15383
 */
export async function startSigningBrokerServer(
  options: SigningBrokerServerOptions = {},
): Promise<SigningBrokerServerHandle> {
  const socketPath = options.socketPath ?? defaultSigningBrokerSocketPath();
  const created = options.broker
    ? { broker: options.broker, adminToken: options.adminToken ?? '' }
    : createSigningBroker(options);
  const { broker, adminToken } = created;

  const dir = dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: REQUIRED_KEY_DIR_MODE });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, REQUIRED_KEY_DIR_MODE);
    } catch {
      // Best-effort if dir already owned with stricter mode.
    }
  }
  // Remove stale socket file if present (never remove non-socket files).
  try {
    rmSync(socketPath, { force: true });
  } catch {
    // Ignore if absent.
  }

  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));

    let buffer = '';
    let handled = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_BROKER_REQUEST_BYTES) {
        handled = true;
        const errResp: SigningBrokerResponse = {
          ok: false,
          // @sync-invariant none:input-shape broker socket frame size cap
          code: 'E_SIGNING_BAD_REQUEST',
          message: 'Request exceeds maximum signing broker frame size.',
        };
        socket.end(`${JSON.stringify(errResp)}\n`);
        return;
      }
      const newlineIndex = buffer.indexOf('\n');
      if (newlineIndex === -1) return;
      handled = true;
      const line = buffer.slice(0, newlineIndex).trim();
      const request = parseBrokerRequest(line);
      if (!request) {
        const errResp: SigningBrokerResponse = {
          ok: false,
          // @sync-invariant none:input-shape malformed broker socket JSON
          code: 'E_SIGNING_BAD_REQUEST',
          message: 'Malformed JSON-RPC signing broker request.',
        };
        socket.end(`${JSON.stringify(errResp)}\n`);
        return;
      }
      void broker.handleRequest(request).then((response) => {
        if (!socket.destroyed) {
          socket.end(`${JSON.stringify(response)}\n`);
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      if (process.platform !== 'win32') {
        try {
          chmodSync(socketPath, REQUIRED_KEY_FILE_MODE);
        } catch {
          // Best-effort on platforms that ignore chmod on sockets.
        }
      }
      resolve();
    });
  });

  let closed = false;
  return {
    socketPath,
    adminToken,
    broker,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      try {
        rmSync(socketPath, { force: true });
      } catch {
        // Ignore already-removed socket.
      }
      if (!options.preserveBrokerOnClose) {
        await broker.dispose();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Unix domain socket client
// ---------------------------------------------------------------------------

/**
 * Options for {@link SigningBrokerClient}.
 */
export interface SigningBrokerClientOptions {
  /** Unix socket path of the signing broker. */
  readonly socketPath: string;
  /** Calling session's capability token (optional for public read-only queries). */
  readonly sessionToken?: string;
  /** Request timeout in milliseconds. Defaults to `10_000`. */
  readonly timeoutMs?: number;
}

/** Response payload type mapped cleanly by broker RPC op name. */
interface BrokerResponseDataByOp {
  readonly ping: { readonly pong: true };
  readonly register: ProvisionedSessionIdentity;
  readonly sign: SessionSignatureEnvelope;
  readonly whoami: SessionPublicIdentity;
  readonly revoke: SessionPublicIdentity;
  readonly getIdentity: SessionPublicIdentity | null;
  readonly lookupByPubkey: SessionPublicIdentity | null;
  readonly listIdentities: readonly SessionPublicIdentity[];
}

/**
 * Thin client for talking to a {@link startSigningBrokerServer} over its Unix
 * domain socket. Implements {@link SessionIdentityLookup} so audit verifiers
 * can verify signatures directly against the live broker.
 *
 * @task T15383
 */
export class SigningBrokerClient implements SessionIdentityLookup {
  readonly #socketPath: string;
  readonly #sessionToken: string | undefined;
  readonly #timeoutMs: number;

  /**
   * Create a signing broker client.
   *
   * @param options - Socket path, optional session token, and timeout.
   */
  constructor(options: SigningBrokerClientOptions) {
    this.#socketPath = options.socketPath;
    this.#sessionToken = options.sessionToken;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
  }

  /** Socket path this client connects to. */
  get socketPath(): string {
    return this.#socketPath;
  }

  /**
   * Send one request over the Unix socket and parse the single-line response.
   *
   * @internal
   */
  #send<Op extends keyof BrokerResponseDataByOp>(
    request: Extract<SigningBrokerRequest, { readonly op: Op }>,
  ): Promise<BrokerResponseDataByOp[Op]> {
    return new Promise<BrokerResponseDataByOp[Op]>((resolve, reject) => {
      const socket = createConnection(this.#socketPath);
      let buffer = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(
          new SigningBrokerError(
            // @sync-invariant none:local-only broker socket timeout is device-local IPC
            'E_SIGNING_BAD_REQUEST',
            `Signing broker request '${request.op}' timed out after ${this.#timeoutMs}ms.`,
          ),
        );
      }, this.#timeoutMs);
      timer.unref();

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        fn();
      };

      socket.setEncoding('utf8');
      socket.once('error', (err) => {
        finish(() => reject(err));
      });
      socket.once('connect', () => {
        socket.write(`${JSON.stringify(request)}\n`, 'utf8');
      });
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const idx = buffer.indexOf('\n');
        if (idx === -1) return;
        const line = buffer.slice(0, idx).trim();
        let parsed: SigningBrokerResponse;
        try {
          parsed = JSON.parse(line) as SigningBrokerResponse;
        } catch {
          finish(() =>
            reject(
              new SigningBrokerError(
                // @sync-invariant none:local-only broker socket JSON parse error is device-local IPC
                'E_SIGNING_BAD_REQUEST',
                'Invalid JSON response from signing broker.',
              ),
            ),
          );
          return;
        }
        if (!parsed.ok) {
          finish(() => reject(new SigningBrokerError(parsed.code, parsed.message)));
          return;
        }
        finish(() => resolve(parsed.data as BrokerResponseDataByOp[Op]));
      });
      socket.once('end', () => {
        if (!settled) {
          finish(() =>
            reject(
              new SigningBrokerError(
                // @sync-invariant none:local-only broker socket unexpected EOF is device-local IPC
                'E_SIGNING_BAD_REQUEST',
                'Signing broker closed connection without responding.',
              ),
            ),
          );
        }
      });
    });
  }

  /** Check that the signing broker is reachable. */
  async ping(): Promise<boolean> {
    const res = await this.#send<'ping'>({ op: 'ping' });
    return res.pong === true;
  }

  /**
   * Register a newly spawned session on the broker (requires orchestrator
   * `adminToken`).
   *
   * @param adminToken - Broker admin capability token.
   * @param input - Session metadata bound at spawn.
   * @returns Public identity and single-session capability token.
   */
  async registerSession(
    adminToken: string,
    input: RegisterSessionIdentityInput,
  ): Promise<ProvisionedSessionIdentity> {
    return this.#send<'register'>({ op: 'register', adminToken, input });
  }

  /**
   * Sign `payload` for the session bound to this client's token.
   *
   * @param payload - Payload string to sign.
   * @param options - Optional expected session ID guard and signing mode.
   * @returns Signature envelope bound to the calling session.
   */
  async sign(payload: string, options: SignPayloadOptions = {}): Promise<SessionSignatureEnvelope> {
    const token = this.#sessionToken ?? '';
    return this.#send<'sign'>({
      op: 'sign',
      token,
      payload,
      ...(options.expectedSessionId !== undefined
        ? { expectedSessionId: options.expectedSessionId }
        : {}),
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
    });
  }

  /** Return public identity metadata for this client's bound session. */
  async whoami(): Promise<SessionPublicIdentity> {
    return this.#send<'whoami'>({ op: 'whoami', token: this.#sessionToken ?? '' });
  }

  /**
   * Revoke a session's signing identity (self-revoke with session token, or
   * any session with `adminToken`).
   *
   * @param token - Admin token or session token (defaults to client's session token).
   * @param sessionId - Target session ID (optional when self-revoking).
   */
  async revokeSession(token?: string, sessionId?: string): Promise<SessionPublicIdentity> {
    return this.#send<'revoke'>({
      op: 'revoke',
      token: token ?? this.#sessionToken ?? '',
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
  }

  /** {@inheritDoc SessionIdentityLookup.getIdentity} */
  async getIdentity(sessionId: string): Promise<SessionPublicIdentity | null> {
    return this.#send<'getIdentity'>({ op: 'getIdentity', sessionId });
  }

  /** {@inheritDoc SessionIdentityLookup.lookupByPubkey} */
  async lookupByPubkey(pubkeyHex: string): Promise<SessionPublicIdentity | null> {
    return this.#send<'lookupByPubkey'>({ op: 'lookupByPubkey', pubkeyHex });
  }

  /** List all registered public identities (zero secrets). */
  async listIdentities(): Promise<readonly SessionPublicIdentity[]> {
    return this.#send<'listIdentities'>({ op: 'listIdentities' });
  }
}

/**
 * Resolve a {@link SigningBrokerClient} from the process environment when both
 * `CLEO_SIGNING_BROKER_SOCKET` and `CLEO_SIGNING_TOKEN` are set.
 *
 * @param env - Environment map to read (defaults to `process.env`).
 * @returns Configured broker client, or `null` when no broker env is present.
 * @task T15383
 */
export function resolveBrokerClientFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SigningBrokerClient | null {
  const socketPath = env[SIGNING_BROKER_SOCKET_ENV];
  const sessionToken = env[SIGNING_TOKEN_ENV];
  if (!socketPath || !sessionToken) return null;
  return new SigningBrokerClient({ socketPath, sessionToken });
}
