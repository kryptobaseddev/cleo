/**
 * Per-agent Signing Broker — core engine, Unix socket server, and client (T15383).
 *
 * Closes the shared-project-key flaw discovered in ADR-097-A1 review:
 *
 * 1. **One Ed25519 keypair per agent session**: leads, workers, and verifiers
 *    are each registered by the harness or orchestrator at spawn with a fresh,
 *    unique keypair bound to their authenticated `(sessionId, agentId, role)`.
 * 2. **Private keys live strictly in broker memory**: seeds stay inside the
 *    broker process's {@link MemorySigningKeyStore} (zeroized on revoke/close),
 *    never written to `.cleo/keys/` or to a same-user-readable OS keychain.
 * 3. **One-time bootstrap exchange + short TTL + OS peer `(pid, uid)` binding**:
 *    - `registerSession` mints a single-use, short-lived `bootstrapToken`
 *      (default 60s TTL) that CANNOT sign directly.
 *    - The spawned agent exchanges `bootstrapToken` ONCE over the broker's
 *      `0o600` Unix socket (`exchange`). The broker atomically consumes and
 *      destroys `bootstrapToken`, checks OS peer credentials `(pid, uid)`, and
 *      mints a short-lived `sessionToken` (default 15m TTL) bound strictly to
 *      `(sessionId, peer.pid, peer.uid)`.
 *    - Every `sign`, `whoami`, `renew`, `listIdentities`, `getIdentity`, and
 *      `lookupByPubkey` call requires an authenticated, unexpired token whose
 *      socket peer `(pid, uid)` matches its bound peer. Unauthenticated
 *      enumeration is refused (`E_SIGNING_UNAUTHORIZED`).
 * 4. **Single-session audit attribution**: every signature envelope carries
 *    `{ sig, pub, sessionId, agentId, role, mode, signedAt }`, and
 *    {@link attributeSignatureWithRegistry} verifies both cryptographic
 *    validity and exact `sessionId <-> pubkeyHex <-> role` binding.
 *
 * Honest security boundary: when agents share a single OS user account, a
 * separate OS user per agent is the only hard guarantee against OS-level
 * process tracing. Within one OS user, fail-closed signing, in-memory-only
 * broker keys, peer `(pid, uid)` binding, one-time token exchange, and strict
 * child env scrubbing eliminate shared-key forgery and token inheritance.
 *
 * @module core/identity/signing-broker
 * @task T15383
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import {
  DEFAULT_BOOTSTRAP_TTL_MS,
  DEFAULT_SESSION_TOKEN_TTL_MS,
  type ExchangedSessionToken,
  type ProvisionedSessionIdentity,
  type RegisterSessionIdentityInput,
  SESSION_SIGNING_DOMAIN,
  type SessionIdentityLookup,
  type SessionPublicIdentity,
  type SessionSignatureEnvelope,
  SIGNING_BOOTSTRAP_TOKEN_ENV,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_TOKEN_ENV,
  type SignatureAttributionResult,
  type SigningAgentRole,
  type SigningBrokerErrorCode,
  type SigningBrokerRequest,
  type SigningBrokerResponse,
  type SigningMode,
  type SocketPeerCredentials,
} from '@cleocode/contracts/signing-identity.js';
import { identityFromSeed, verifySignature } from 'llmtxt/identity';
import { getCleoHome } from '../paths.js';
import { REQUIRED_KEY_DIR_MODE, REQUIRED_KEY_FILE_MODE } from './key-permissions.js';
import { MemorySigningKeyStore, type SigningKeyStore } from './keychain-store.js';
import {
  resolveSocketPeerCredentials,
  type SocketPeerCredentialsResolver,
} from './peer-credentials.js';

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

/** Encode bytes to lowercase hex. @internal */
function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** Compute SHA-256 digest of a capability token. @internal */
function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Verify two equal-length token digests in constant time. @internal */
function digestsMatch(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Internal state for a single-use bootstrap token awaiting exchange. @internal */
interface PendingBootstrapRecord {
  readonly sessionId: string;
  readonly digest: Buffer;
  readonly expiresAtMs: number;
  readonly sessionTokenTtlMs: number;
  consumed: boolean;
}

/** Internal state for an exchanged short-lived session token bound to one OS peer. @internal */
interface ActiveSessionTokenRecord {
  readonly sessionId: string;
  readonly digest: Buffer;
  readonly expiresAtMs: number;
  readonly boundPid: number;
  readonly boundUid: number;
  readonly sessionTokenTtlMs: number;
}

/**
 * Options for constructing a {@link SigningBroker}.
 */
export interface SigningBrokerOptions {
  /**
   * Key storage backend for private Ed25519 seeds.
   * Defaults to {@link MemorySigningKeyStore} (private keys strictly in RAM).
   */
  readonly keyStore?: SigningKeyStore;
  /**
   * Explicit 256-bit admin capability token. When omitted, a fresh random
   * 64-char hex token is generated.
   */
  readonly adminToken?: string;
  /**
   * Expected POSIX UID for socket peer checks. Defaults to `process.getuid?.() ?? 0`.
   */
  readonly expectedUid?: number;
  /** Default single-use bootstrap token TTL in ms (default 60s). */
  readonly defaultBootstrapTtlMs?: number;
  /** Default exchanged session token TTL in ms (default 15m). */
  readonly defaultSessionTokenTtlMs?: number;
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
  /** Payload signing mode. Defaults to `'session-bound'`. */
  readonly mode?: SigningMode;
}

/**
 * Core per-agent signing broker holding private keys strictly in memory and
 * authenticating every signing and registry call via short-lived, one-time-
 * exchanged, OS-peer-bound capability tokens.
 *
 * @task T15383
 */
export class SigningBroker implements SessionIdentityLookup {
  readonly #keyStore: SigningKeyStore;
  readonly #adminTokenHash: Buffer;
  readonly #expectedUid: number;
  readonly #defaultBootstrapTtlMs: number;
  readonly #defaultSessionTokenTtlMs: number;
  readonly #now: () => Date;
  readonly #identities = new Map<string, SessionPublicIdentity>();
  readonly #pubkeyToSession = new Map<string, string>();
  readonly #bootstrapHashToRecord = new Map<string, PendingBootstrapRecord>();
  readonly #sessionToBootstrapHash = new Map<string, string>();
  readonly #sessionTokenHashToRecord = new Map<string, ActiveSessionTokenRecord>();
  readonly #sessionToActiveTokenHash = new Map<string, string>();

  /**
   * Construct a signing broker. Prefer {@link createSigningBroker} when you
   * also want the auto-generated `adminToken` returned alongside the instance.
   *
   * @param options - Key store, admin token, TTLs, UID, and clock configuration.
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
    this.#expectedUid = options.expectedUid ?? process.getuid?.() ?? 0;
    this.#defaultBootstrapTtlMs = options.defaultBootstrapTtlMs ?? DEFAULT_BOOTSTRAP_TTL_MS;
    this.#defaultSessionTokenTtlMs =
      options.defaultSessionTokenTtlMs ?? DEFAULT_SESSION_TOKEN_TTL_MS;
    this.#now = options.now ?? (() => new Date());
  }

  /** Key store backend kind (`'memory'` or `'os-keychain'`). */
  get keyStoreKind(): SigningKeyStore['kind'] {
    return this.#keyStore.kind;
  }

  /** Default in-process peer credentials when called directly in memory. @internal */
  #defaultPeer(): SocketPeerCredentials {
    return { pid: process.pid, uid: this.#expectedUid };
  }

  /** Validate peer credentials exist and match the broker's OS UID. @internal */
  #assertPeerUid(peer: SocketPeerCredentials | null | undefined): SocketPeerCredentials {
    if (
      !peer ||
      !Number.isInteger(peer.pid) ||
      peer.pid <= 0 ||
      !Number.isInteger(peer.uid) ||
      peer.uid < 0
    ) {
      // @sync-invariant none:local-only OS socket peer credentials check is device-local
      throw new SigningBrokerError(
        'E_SIGNING_PEER_MISMATCH',
        'E_SIGNING_PEER_MISMATCH: could not verify OS peer credentials (pid/uid) on broker socket.',
      );
    }
    if (peer.uid !== this.#expectedUid) {
      // @sync-invariant none:local-only OS socket peer UID check is device-local
      throw new SigningBrokerError(
        'E_SIGNING_PEER_MISMATCH',
        `E_SIGNING_PEER_MISMATCH: socket peer uid ${peer.uid} does not match broker uid ${this.#expectedUid}.`,
      );
    }
    return peer;
  }

  /** Check whether a candidate token matches the broker's admin token. @internal */
  #isAdminToken(candidate: string): boolean {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    return digestsMatch(hashToken(candidate), this.#adminTokenHash);
  }

  /**
   * Authenticate an exchanged short-lived session token against TTL and OS peer
   * `(pid, uid)`. Rejects unexchanged bootstrap tokens with
   * `E_SIGNING_EXCHANGE_REQUIRED`.
   *
   * @internal
   */
  #authenticateSessionToken(
    token: string,
    peer: SocketPeerCredentials | null | undefined,
  ): ActiveSessionTokenRecord {
    const verifiedPeer = this.#assertPeerUid(peer);
    if (typeof token !== 'string' || token.length === 0) {
      // @sync-invariant none:local-only broker token authentication is device-local
      throw new SigningBrokerError(
        'E_SIGNING_UNAUTHORIZED',
        'E_SIGNING_UNAUTHORIZED: missing session signing token.',
      );
    }
    const digest = hashToken(token);
    const hex = digest.toString('hex');

    // Catch attempts to sign directly with an unexchanged bootstrap token.
    const pendingBootstrap = this.#bootstrapHashToRecord.get(hex);
    if (pendingBootstrap && digestsMatch(digest, pendingBootstrap.digest)) {
      // @sync-invariant none:local-only bootstrap token must be exchanged once before signing
      throw new SigningBrokerError(
        'E_SIGNING_EXCHANGE_REQUIRED',
        'E_SIGNING_EXCHANGE_REQUIRED: bootstrap tokens cannot sign directly; exchange once via the broker socket first.',
      );
    }

    const record = this.#sessionTokenHashToRecord.get(hex);
    if (!record || !digestsMatch(digest, record.digest)) {
      // @sync-invariant none:local-only broker token authentication is device-local
      throw new SigningBrokerError(
        'E_SIGNING_UNAUTHORIZED',
        'E_SIGNING_UNAUTHORIZED: invalid or unrecognized session signing token.',
      );
    }

    const nowMs = this.#now().getTime();
    if (nowMs > record.expiresAtMs) {
      this.#sessionTokenHashToRecord.delete(hex);
      if (this.#sessionToActiveTokenHash.get(record.sessionId) === hex) {
        this.#sessionToActiveTokenHash.delete(record.sessionId);
      }
      // @sync-invariant none:local-only short-lived session token expiry is device-local
      throw new SigningBrokerError(
        'E_SIGNING_TOKEN_EXPIRED',
        `E_SIGNING_TOKEN_EXPIRED: session signing token for '${record.sessionId}' expired; renew or re-register.`,
      );
    }

    if (verifiedPeer.pid !== record.boundPid || verifiedPeer.uid !== record.boundUid) {
      // @sync-invariant none:local-only OS peer pid/uid binding enforcement is device-local
      throw new SigningBrokerError(
        'E_SIGNING_PEER_MISMATCH',
        `E_SIGNING_PEER_MISMATCH: session token for '${record.sessionId}' is bound to pid=${record.boundPid} uid=${record.boundUid}, not peer pid=${verifiedPeer.pid} uid=${verifiedPeer.uid}.`,
      );
    }

    return record;
  }

  /**
   * Authenticate either `adminToken` (with valid peer UID) or an active
   * peer-bound `sessionToken` (for read-only public registry endpoints).
   *
   * @internal
   */
  #authenticateAnyCaller(token: string, peer: SocketPeerCredentials | null | undefined): void {
    this.#assertPeerUid(peer);
    if (this.#isAdminToken(token)) return;
    this.#authenticateSessionToken(token, peer);
  }

  /**
   * Register a newly spawned agent session with its own fresh Ed25519 keypair
   * in broker memory and a single-use, short-lived `bootstrapToken`.
   *
   * Requires the broker's `adminToken`. Refuses to overwrite an already-
   * registered `sessionId`.
   *
   * @param adminToken - Orchestrator/harness admin capability token.
   * @param input - Authenticated session metadata bound at spawn.
   * @param peer - Optional OS peer credentials (defaults to current process in-memory).
   * @returns Public identity record and single-use `bootstrapToken` + expiry.
   */
  async registerSession(
    adminToken: string,
    input: RegisterSessionIdentityInput,
    peer: SocketPeerCredentials | null | undefined = this.#defaultPeer(),
  ): Promise<ProvisionedSessionIdentity> {
    this.#assertPeerUid(peer);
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

    const bootstrapTtlMs = input.bootstrapTtlMs ?? this.#defaultBootstrapTtlMs;
    const sessionTokenTtlMs = input.sessionTokenTtlMs ?? this.#defaultSessionTokenTtlMs;
    if (
      !Number.isFinite(bootstrapTtlMs) ||
      bootstrapTtlMs <= 0 ||
      !Number.isFinite(sessionTokenTtlMs) ||
      sessionTokenTtlMs <= 0
    ) {
      // @sync-invariant none:input-shape token TTL must be a positive finite number
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        'E_SIGNING_BAD_REQUEST: bootstrapTtlMs and sessionTokenTtlMs must be positive numbers.',
      );
    }

    // Generate a fresh 32-byte Ed25519 seed strictly inside broker RAM.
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

    const nowMs = this.#now().getTime();
    const bootstrapToken = randomBytes(32).toString('hex');
    const bootstrapDigest = hashToken(bootstrapToken);
    const bootstrapHashHex = bootstrapDigest.toString('hex');
    const bootstrapExpiresAtMs = nowMs + bootstrapTtlMs;

    const identity: SessionPublicIdentity = {
      sessionId: input.sessionId,
      agentId: input.agentId,
      role: input.role,
      pubkeyHex,
      parentSessionId: input.parentSessionId ?? null,
      projectRoot: input.projectRoot ?? null,
      boundAt: new Date(nowMs).toISOString(),
      revokedAt: null,
      boundPid: null,
      boundUid: null,
    };

    this.#identities.set(input.sessionId, identity);
    this.#pubkeyToSession.set(pubkeyHex, input.sessionId);
    this.#bootstrapHashToRecord.set(bootstrapHashHex, {
      sessionId: input.sessionId,
      digest: bootstrapDigest,
      expiresAtMs: bootstrapExpiresAtMs,
      sessionTokenTtlMs,
      consumed: false,
    });
    this.#sessionToBootstrapHash.set(input.sessionId, bootstrapHashHex);

    return {
      identity,
      bootstrapToken,
      bootstrapExpiresAt: new Date(bootstrapExpiresAtMs).toISOString(),
    };
  }

  /**
   * Exchange a single-use `bootstrapToken` ONCE for a short-lived
   * `sessionToken` bound to the calling socket's OS peer `(pid, uid)`.
   *
   * A second call with the same `bootstrapToken` is unconditionally refused
   * with `E_SIGNING_BOOTSTRAP_CONSUMED`.
   *
   * @param bootstrapToken - Single-use bootstrap token issued at spawn.
   * @param peer - OS peer credentials observed on the Unix socket.
   * @returns Peer-bound short-lived session token and updated public identity.
   */
  exchangeBootstrapToken(
    bootstrapToken: string,
    peer: SocketPeerCredentials | null | undefined = this.#defaultPeer(),
  ): ExchangedSessionToken {
    const verifiedPeer = this.#assertPeerUid(peer);
    if (typeof bootstrapToken !== 'string' || bootstrapToken.length === 0) {
      // @sync-invariant none:local-only bootstrap token validation is device-local
      throw new SigningBrokerError(
        'E_SIGNING_UNAUTHORIZED',
        'E_SIGNING_UNAUTHORIZED: missing bootstrap token.',
      );
    }

    const digest = hashToken(bootstrapToken);
    const hex = digest.toString('hex');
    const pending = this.#bootstrapHashToRecord.get(hex);
    if (!pending || !digestsMatch(digest, pending.digest)) {
      // @sync-invariant none:local-only bootstrap token validation is device-local
      throw new SigningBrokerError(
        'E_SIGNING_UNAUTHORIZED',
        'E_SIGNING_UNAUTHORIZED: invalid or unrecognized bootstrap token.',
      );
    }
    if (pending.consumed) {
      // @sync-invariant none:local-only one-time bootstrap exchange replay refusal is device-local
      throw new SigningBrokerError(
        'E_SIGNING_BOOTSTRAP_CONSUMED',
        `E_SIGNING_BOOTSTRAP_CONSUMED: bootstrap token for session '${pending.sessionId}' was already exchanged once.`,
      );
    }

    const nowMs = this.#now().getTime();
    if (nowMs > pending.expiresAtMs) {
      pending.consumed = true;
      // @sync-invariant none:local-only bootstrap token TTL enforcement is device-local
      throw new SigningBrokerError(
        'E_SIGNING_BOOTSTRAP_EXPIRED',
        `E_SIGNING_BOOTSTRAP_EXPIRED: bootstrap token for session '${pending.sessionId}' expired before exchange.`,
      );
    }

    const existing = this.#identities.get(pending.sessionId);
    if (!existing) {
      // @sync-invariant none:local-only broker session lookup is device-local
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_NOT_FOUND',
        `E_SIGNING_SESSION_NOT_FOUND: session '${pending.sessionId}' is not registered.`,
      );
    }
    if (existing.revokedAt !== null) {
      pending.consumed = true;
      // @sync-invariant none:local-only revoked session refusal is device-local
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: session '${pending.sessionId}' was revoked before token exchange.`,
      );
    }

    // Consume atomically so any replay immediately fails with E_SIGNING_BOOTSTRAP_CONSUMED.
    pending.consumed = true;

    const sessionToken = randomBytes(32).toString('hex');
    const tokenDigest = hashToken(sessionToken);
    const tokenHashHex = tokenDigest.toString('hex');
    const expiresAtMs = nowMs + pending.sessionTokenTtlMs;

    const updatedIdentity: SessionPublicIdentity = {
      ...existing,
      boundPid: verifiedPeer.pid,
      boundUid: verifiedPeer.uid,
    };
    this.#identities.set(existing.sessionId, updatedIdentity);
    this.#sessionTokenHashToRecord.set(tokenHashHex, {
      sessionId: existing.sessionId,
      digest: tokenDigest,
      expiresAtMs,
      boundPid: verifiedPeer.pid,
      boundUid: verifiedPeer.uid,
      sessionTokenTtlMs: pending.sessionTokenTtlMs,
    });
    this.#sessionToActiveTokenHash.set(existing.sessionId, tokenHashHex);

    return {
      identity: updatedIdentity,
      sessionToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /**
   * Rotate an active, unexpired, peer-verified session token to a fresh
   * short-lived token bound to the same `(sessionId, boundPid, boundUid)`.
   *
   * @param sessionToken - Current valid session token.
   * @param peer - OS peer credentials observed on the Unix socket.
   * @returns Freshly rotated short-lived session token.
   */
  renewSessionToken(
    sessionToken: string,
    peer: SocketPeerCredentials | null | undefined = this.#defaultPeer(),
  ): ExchangedSessionToken {
    const active = this.#authenticateSessionToken(sessionToken, peer);
    const identity = this.#identities.get(active.sessionId);
    if (!identity || identity.revokedAt !== null) {
      // @sync-invariant none:local-only revoked session refusal is device-local
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: session '${active.sessionId}' is revoked.`,
      );
    }

    const oldHex = hashToken(sessionToken).toString('hex');
    this.#sessionTokenHashToRecord.delete(oldHex);

    const nowMs = this.#now().getTime();
    const nextToken = randomBytes(32).toString('hex');
    const nextDigest = hashToken(nextToken);
    const nextHashHex = nextDigest.toString('hex');
    const expiresAtMs = nowMs + active.sessionTokenTtlMs;

    this.#sessionTokenHashToRecord.set(nextHashHex, {
      sessionId: active.sessionId,
      digest: nextDigest,
      expiresAtMs,
      boundPid: active.boundPid,
      boundUid: active.boundUid,
      sessionTokenTtlMs: active.sessionTokenTtlMs,
    });
    this.#sessionToActiveTokenHash.set(active.sessionId, nextHashHex);

    return {
      identity,
      sessionToken: nextToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /**
   * Sign `payload` using ONLY the private key bound to the authenticated,
   * unexpired, peer-verified `sessionToken`.
   *
   * @param sessionToken - Calling session's exchanged capability token.
   * @param payload - Payload string to sign.
   * @param options - Optional expected session guard and signing mode.
   * @param peer - OS peer credentials observed on the Unix socket.
   * @returns Cryptographic signature envelope attributed to the calling session.
   */
  async signForToken(
    sessionToken: string,
    payload: string,
    options: SignPayloadOptions = {},
    peer: SocketPeerCredentials | null | undefined = this.#defaultPeer(),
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

    const active = this.#authenticateSessionToken(sessionToken, peer);
    const identity = this.#identities.get(active.sessionId);
    if (!identity) {
      // @sync-invariant none:local-only broker session lookup is device-local memory
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_NOT_FOUND',
        `E_SIGNING_SESSION_NOT_FOUND: session '${active.sessionId}' is not registered.`,
      );
    }
    if (identity.revokedAt !== null) {
      // @sync-invariant none:local-only broker revocation check is device-local memory
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: signing identity for session '${active.sessionId}' was revoked at ${identity.revokedAt}.`,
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

    const seed = await this.#keyStore.getSeed(active.sessionId);
    if (seed === null) {
      // @sync-invariant none:local-only broker private key lookup is device-local
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: private key material for session '${active.sessionId}' is no longer available.`,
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
   * @param sessionToken - Calling session's exchanged capability token.
   * @param peer - OS peer credentials observed on the Unix socket.
   * @returns Public metadata for the authenticated session.
   */
  whoami(
    sessionToken: string,
    peer: SocketPeerCredentials | null | undefined = this.#defaultPeer(),
  ): SessionPublicIdentity {
    const active = this.#authenticateSessionToken(sessionToken, peer);
    const identity = this.#identities.get(active.sessionId);
    if (!identity) {
      // @sync-invariant none:local-only broker session lookup is device-local memory
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_NOT_FOUND',
        `E_SIGNING_SESSION_NOT_FOUND: session '${active.sessionId}' is not registered.`,
      );
    }
    return identity;
  }

  /**
   * Revoke a session's signing identity and destroy its private key material.
   *
   * @param token - Admin token or the target session's own capability token.
   * @param targetSessionId - Session ID to revoke (optional for self-revoke).
   * @param peer - OS peer credentials observed on the Unix socket.
   * @returns The updated public identity record with `revokedAt` set.
   */
  async revokeSession(
    token: string,
    targetSessionId?: string,
    peer: SocketPeerCredentials | null | undefined = this.#defaultPeer(),
  ): Promise<SessionPublicIdentity> {
    this.#assertPeerUid(peer);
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
      const caller = this.#authenticateSessionToken(token, peer);
      if (targetSessionId !== undefined && targetSessionId !== caller.sessionId) {
        // @sync-invariant none:local-only broker cross-session revoke guard is device-local
        throw new SigningBrokerError(
          'E_SIGNING_ADMIN_REQUIRED',
          `E_SIGNING_ADMIN_REQUIRED: session '${caller.sessionId}' cannot revoke foreign session '${targetSessionId}'.`,
        );
      }
      sessionId = caller.sessionId;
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
    const activeTokenHash = this.#sessionToActiveTokenHash.get(sessionId);
    if (activeTokenHash) {
      this.#sessionTokenHashToRecord.delete(activeTokenHash);
      this.#sessionToActiveTokenHash.delete(sessionId);
    }
    const bootstrapHash = this.#sessionToBootstrapHash.get(sessionId);
    if (bootstrapHash) {
      const pending = this.#bootstrapHashToRecord.get(bootstrapHash);
      if (pending) pending.consumed = true;
    }

    const updated: SessionPublicIdentity =
      existing.revokedAt !== null
        ? existing
        : { ...existing, revokedAt: this.#now().toISOString() };
    this.#identities.set(sessionId, updated);
    return updated;
  }

  /**
   * Look up a registered session's public identity by `sessionId` (in-process).
   *
   * @param sessionId - CLEO session ID.
   * @returns Public identity metadata, or `null` if unknown.
   */
  getIdentity(sessionId: string): SessionPublicIdentity | null {
    return this.#identities.get(sessionId) ?? null;
  }

  /**
   * Reverse-look up a registered session's public identity by Ed25519 pubkey
   * (in-process).
   *
   * @param pubkeyHex - 64-char lowercase hex Ed25519 public key.
   * @returns Public identity metadata, or `null` if unknown.
   */
  lookupByPubkey(pubkeyHex: string): SessionPublicIdentity | null {
    const sessionId = this.#pubkeyToSession.get(pubkeyHex);
    return sessionId ? (this.#identities.get(sessionId) ?? null) : null;
  }

  /**
   * Return an immutable snapshot of every registered public identity (in-process).
   * Over the Unix socket, `listIdentities` requires an authenticated caller.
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
   * @param peer - OS peer credentials resolved for this connection.
   * @returns Wire response (never throws).
   */
  async handleRequest(
    req: SigningBrokerRequest,
    peer: SocketPeerCredentials | null | undefined = this.#defaultPeer(),
  ): Promise<SigningBrokerResponse> {
    try {
      switch (req.op) {
        case 'ping':
          this.#assertPeerUid(peer);
          return { ok: true, op: 'ping', data: { pong: true } };
        case 'register':
          return {
            ok: true,
            op: 'register',
            data: await this.registerSession(req.adminToken, req.input, peer),
          };
        case 'exchange':
          return {
            ok: true,
            op: 'exchange',
            data: this.exchangeBootstrapToken(req.bootstrapToken, peer),
          };
        case 'renew':
          return {
            ok: true,
            op: 'renew',
            data: this.renewSessionToken(req.token, peer),
          };
        case 'sign':
          return {
            ok: true,
            op: 'sign',
            data: await this.signForToken(
              req.token,
              req.payload,
              {
                expectedSessionId: req.expectedSessionId,
                mode: req.mode,
              },
              peer,
            ),
          };
        case 'whoami':
          return { ok: true, op: 'whoami', data: this.whoami(req.token, peer) };
        case 'revoke':
          return {
            ok: true,
            op: 'revoke',
            data: await this.revokeSession(req.token, req.sessionId, peer),
          };
        case 'getIdentity':
          this.#authenticateAnyCaller(req.token, peer);
          return { ok: true, op: 'getIdentity', data: this.getIdentity(req.sessionId) };
        case 'lookupByPubkey':
          this.#authenticateAnyCaller(req.token, peer);
          return { ok: true, op: 'lookupByPubkey', data: this.lookupByPubkey(req.pubkeyHex) };
        case 'listIdentities':
          this.#authenticateAnyCaller(req.token, peer);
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
    this.#bootstrapHashToRecord.clear();
    this.#sessionToBootstrapHash.clear();
    this.#sessionTokenHashToRecord.clear();
    this.#sessionToActiveTokenHash.clear();
  }
}

/**
 * Create a {@link SigningBroker} together with its freshly generated
 * orchestrator `adminToken`.
 *
 * @param options - Optional key store, explicit admin token, TTLs, or clock.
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
 * Verify and attribute a signed payload against any {@link SessionIdentityLookup}.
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
 * identity snapshot.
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
// Unix domain socket server (hostable from lead, warm daemon, or cleo serve)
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
   * When `true`, closing the socket server leaves the injected `broker` alive.
   * Defaults to `false`.
   */
  readonly preserveBrokerOnClose?: boolean;
  /**
   * Custom OS peer-credential resolver (defaults to
   * {@link resolveSocketPeerCredentials} on POSIX). Injectable for deterministic
   * tests of foreign UID / PID refusal.
   */
  readonly peerCredentialsResolver?: SocketPeerCredentialsResolver;
}

/**
 * Handle to a running Unix-socket signing broker server.
 */
export interface SigningBrokerServerHandle {
  /** Absolute Unix socket path the broker listens on. */
  readonly socketPath: string;
  /** Orchestrator/harness admin token (held in memory only, never on disk). */
  readonly adminToken: string;
  /** Underlying in-process {@link SigningBroker}. */
  readonly broker: SigningBroker;
  /** Stop accepting connections, unlink the socket if still a socket, and dispose keys. */
  close(): Promise<void>;
}

/** Validate minimal JSON-RPC request shape. @internal */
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
 * Unlink `socketPath` ONLY if `lstatSync` proves it is an existing Unix socket.
 * Refuses to delete regular files, symlinks, directories, or FIFOs.
 *
 * @internal
 */
function unlinkExistingSocketOnly(socketPath: string): void {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(socketPath);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return;
    throw err;
  }
  if (!stats.isSocket()) {
    // @sync-invariant none:local-only refusing to unlink non-socket path is device-local safety
    throw new SigningBrokerError(
      'E_SIGNING_BAD_REQUEST',
      `E_SIGNING_BAD_REQUEST: refusing to remove '${socketPath}' because it exists and is not a Unix domain socket.`,
    );
  }
  unlinkSync(socketPath);
}

/**
 * Start a signing broker listening on a private Unix domain socket (`0o700`
 * parent dir, `0o600` socket file on POSIX) with OS peer-credential
 * verification on every connection.
 *
 * Private keys stay exclusively inside the server process's RAM and are NEVER
 * written to any file or same-user-readable keychain.
 *
 * @param options - Socket path, key store, peer resolver, or existing broker.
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
  const resolvePeer: SocketPeerCredentialsResolver =
    options.peerCredentialsResolver ?? resolveSocketPeerCredentials;

  const dir = dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: REQUIRED_KEY_DIR_MODE });
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, REQUIRED_KEY_DIR_MODE);
    } catch {
      // Best-effort if dir already owned with stricter mode.
    }
  }

  // Only remove an existing stale Unix socket — NEVER delete regular files or symlinks.
  unlinkExistingSocketOnly(socketPath);

  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));

    // Resolve OS peer credentials once per accepted connection before closing it.
    const peerPromise = resolvePeer(socket, socketPath).catch(() => null);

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
      void peerPromise
        .then((peer) => broker.handleRequest(request, peer))
        .then((response) => {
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
        unlinkExistingSocketOnly(socketPath);
      } catch {
        // Ignore if already removed or replaced.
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
  /** Exchanged short-lived session token (or admin token for admin/audit reads). */
  readonly sessionToken?: string;
  /**
   * Single-use bootstrap token to exchange automatically on first authenticated
   * call. Cleared in memory once exchanged.
   */
  readonly bootstrapToken?: string;
  /**
   * Optional env map whose `CLEO_SIGNING_BOOTSTRAP_TOKEN` should be cleared
   * immediately upon successful one-time exchange.
   */
  readonly clearBootstrapFromEnv?: Record<string, string | undefined>;
  /** Request timeout in milliseconds. Defaults to `10_000`. */
  readonly timeoutMs?: number;
}

/** Response payload type mapped cleanly by broker RPC op name. */
interface BrokerResponseDataByOp {
  readonly ping: { readonly pong: true };
  readonly register: ProvisionedSessionIdentity;
  readonly exchange: ExchangedSessionToken;
  readonly renew: ExchangedSessionToken;
  readonly sign: SessionSignatureEnvelope;
  readonly whoami: SessionPublicIdentity;
  readonly revoke: SessionPublicIdentity;
  readonly getIdentity: SessionPublicIdentity | null;
  readonly lookupByPubkey: SessionPublicIdentity | null;
  readonly listIdentities: readonly SessionPublicIdentity[];
}

/**
 * Thin client for talking to a {@link startSigningBrokerServer} over its Unix
 * domain socket. Supports one-time bootstrap token exchange and implements
 * {@link SessionIdentityLookup} for authenticated audit verification.
 *
 * @task T15383
 */
export class SigningBrokerClient implements SessionIdentityLookup {
  readonly #socketPath: string;
  #sessionToken: string | undefined;
  #pendingBootstrapToken: string | undefined;
  readonly #clearBootstrapFromEnv: Record<string, string | undefined> | undefined;
  readonly #timeoutMs: number;
  #exchangeInFlight: Promise<string> | null = null;

  /**
   * Create a signing broker client.
   *
   * @param options - Socket path, session or bootstrap token, and timeout.
   */
  constructor(options: SigningBrokerClientOptions) {
    this.#socketPath = options.socketPath;
    this.#sessionToken = options.sessionToken;
    this.#pendingBootstrapToken = options.bootstrapToken;
    this.#clearBootstrapFromEnv = options.clearBootstrapFromEnv;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
  }

  /** Socket path this client connects to. */
  get socketPath(): string {
    return this.#socketPath;
  }

  /**
   * Resolve the active auth token, automatically exchanging a pending one-time
   * bootstrap token once if present.
   *
   * @internal
   */
  async #resolveAuthToken(): Promise<string> {
    if (this.#sessionToken) return this.#sessionToken;
    if (!this.#pendingBootstrapToken) return '';
    if (!this.#exchangeInFlight) {
      const bootstrap = this.#pendingBootstrapToken;
      this.#exchangeInFlight = this.exchangeBootstrapToken(bootstrap)
        .then((exchanged) => {
          this.#sessionToken = exchanged.sessionToken;
          this.#pendingBootstrapToken = undefined;
          if (this.#clearBootstrapFromEnv) {
            delete this.#clearBootstrapFromEnv[SIGNING_BOOTSTRAP_TOKEN_ENV];
          }
          return exchanged.sessionToken;
        })
        .finally(() => {
          this.#exchangeInFlight = null;
        });
    }
    return this.#exchangeInFlight;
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
   * `adminToken`). Returns a single-use `bootstrapToken`.
   *
   * @param adminToken - Broker admin capability token.
   * @param input - Session metadata bound at spawn.
   */
  async registerSession(
    adminToken: string,
    input: RegisterSessionIdentityInput,
  ): Promise<ProvisionedSessionIdentity> {
    return this.#send<'register'>({ op: 'register', adminToken, input });
  }

  /**
   * Exchange a single-use `bootstrapToken` once over the Unix socket to bind
   * this OS process's `(pid, uid)` and obtain a short-lived `sessionToken`.
   *
   * @param bootstrapToken - Single-use bootstrap token issued at spawn.
   */
  async exchangeBootstrapToken(bootstrapToken: string): Promise<ExchangedSessionToken> {
    const exchanged = await this.#send<'exchange'>({ op: 'exchange', bootstrapToken });
    this.#sessionToken = exchanged.sessionToken;
    this.#pendingBootstrapToken = undefined;
    return exchanged;
  }

  /**
   * Rotate the active short-lived session token to a fresh token bound to the
   * same `(sessionId, pid, uid)`.
   */
  async renewSessionToken(): Promise<ExchangedSessionToken> {
    const token = await this.#resolveAuthToken();
    const renewed = await this.#send<'renew'>({ op: 'renew', token });
    this.#sessionToken = renewed.sessionToken;
    return renewed;
  }

  /**
   * Sign `payload` for the session bound to this client's token.
   *
   * @param payload - Payload string to sign.
   * @param options - Optional expected session ID guard and signing mode.
   */
  async sign(payload: string, options: SignPayloadOptions = {}): Promise<SessionSignatureEnvelope> {
    const token = await this.#resolveAuthToken();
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
    const token = await this.#resolveAuthToken();
    return this.#send<'whoami'>({ op: 'whoami', token });
  }

  /**
   * Revoke a session's signing identity (self-revoke with session token, or
   * any session with `adminToken`).
   *
   * @param token - Admin token or session token (defaults to client's session token).
   * @param sessionId - Target session ID (optional when self-revoking).
   */
  async revokeSession(token?: string, sessionId?: string): Promise<SessionPublicIdentity> {
    const authToken = token ?? (await this.#resolveAuthToken());
    return this.#send<'revoke'>({
      op: 'revoke',
      token: authToken,
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
  }

  /** {@inheritDoc SessionIdentityLookup.getIdentity} */
  async getIdentity(sessionId: string): Promise<SessionPublicIdentity | null> {
    const token = await this.#resolveAuthToken();
    return this.#send<'getIdentity'>({ op: 'getIdentity', token, sessionId });
  }

  /** {@inheritDoc SessionIdentityLookup.lookupByPubkey} */
  async lookupByPubkey(pubkeyHex: string): Promise<SessionPublicIdentity | null> {
    const token = await this.#resolveAuthToken();
    return this.#send<'lookupByPubkey'>({ op: 'lookupByPubkey', token, pubkeyHex });
  }

  /** List all registered public identities (requires authenticated token). */
  async listIdentities(): Promise<readonly SessionPublicIdentity[]> {
    const token = await this.#resolveAuthToken();
    return this.#send<'listIdentities'>({ op: 'listIdentities', token });
  }
}

/**
 * Process-scoped cache of exchanged {@link SigningBrokerClient} instances keyed
 * by `socketPath` so a single-use `CLEO_SIGNING_BOOTSTRAP_TOKEN` exchanged once
 * in a process stays usable for subsequent in-process signing calls without
 * keeping any static secret in `process.env`.
 */
const EXCHANGED_ENV_CLIENTS = new Map<string, SigningBrokerClient>();

/**
 * Clear the in-process cached broker clients (intended for tests between runs).
 *
 * @task T15383
 */
export function resetResolvedBrokerClients(): void {
  EXCHANGED_ENV_CLIENTS.clear();
}

/**
 * Resolve a {@link SigningBrokerClient} from the process environment when
 * `CLEO_SIGNING_BROKER_SOCKET` and either `CLEO_SIGNING_TOKEN` or a one-time
 * `CLEO_SIGNING_BOOTSTRAP_TOKEN` (or an already-exchanged client for this
 * socket) are present.
 *
 * @param env - Environment map to read (defaults to `process.env`).
 * @returns Configured broker client, or `null` when no broker env is present.
 * @task T15383
 */
export function resolveBrokerClientFromEnv(
  env: Record<string, string | undefined> = process.env,
): SigningBrokerClient | null {
  const socketPath = env[SIGNING_BROKER_SOCKET_ENV];
  if (!socketPath) return null;

  const sessionToken = env[SIGNING_TOKEN_ENV];
  if (sessionToken) {
    return new SigningBrokerClient({ socketPath, sessionToken });
  }

  const bootstrapToken = env[SIGNING_BOOTSTRAP_TOKEN_ENV];
  if (bootstrapToken) {
    const client = new SigningBrokerClient({
      socketPath,
      bootstrapToken,
      clearBootstrapFromEnv: env,
    });
    EXCHANGED_ENV_CLIENTS.set(socketPath, client);
    return client;
  }

  return EXCHANGED_ENV_CLIENTS.get(socketPath) ?? null;
}
