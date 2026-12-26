/**
 * Per-agent Signing Broker — process-tree-bound core engine, Unix socket
 * server, detached lifecycle helper, and client (T15383).
 *
 * Closes the shared-project-key flaw discovered in ADR-097-A1 review without
 * bearer tokens in process environments:
 *
 * 1. **One Ed25519 keypair per agent session**: leads, workers, and verifiers
 *    are each registered at spawn with a fresh, unique Ed25519 keypair bound
 *    to their harness root process `(rootPid, rootStartTime)` and OS UID.
 * 2. **Private keys live strictly in broker memory**: seeds stay inside the
 *    broker process's {@link MemorySigningKeyStore} (zeroized on revoke/close),
 *    never written to `.cleo/keys/` or to a same-user-readable OS keychain.
 * 3. **Process-tree authentication, zero bearer tokens in env**:
 *    - `CLEO_SIGNING_BROKER_SOCKET` is purely a socket address (no secrets).
 *    - On every request, the broker resolves the connecting socket's exact OS
 *      peer `(pid, uid, pidStartTime)` and walks `pid -> ppid -> ...`,
 *      verifying every hop's process start time (`ps -o lstart=` on macOS or
 *      `/proc/<pid>/stat` field 22 on Linux), until it reaches the nearest
 *      registered root.
 *    - Consecutive short-lived `cleo` subprocesses spawned by one worker all
 *      walk up to that worker's registered root and sign as that worker.
 *    - Nearest-ancestor matching prevents a worker from signing as its lead or
 *      sibling; unregistered same-user processes and recycled PIDs with
 *      mismatched start times are refused (`E_SIGNING_UNAUTHORIZED` /
 *      `E_SIGNING_PEER_MISMATCH`).
 *    - Registry reads (`listIdentities`, `getIdentity`, `lookupByPubkey`)
 *      require an authenticated caller (registered process tree or in-memory
 *      broker-owner `adminToken`).
 * 4. **Private `0o700` directory + `0o600` socket + automatic cleanup**:
 *    each lead runs one broker in a private `0o700` directory with its socket
 *    at `0o600`, kept alive for the lead's entire lifetime (including
 *    `--detached` leads) and removed on exit.
 *
 * Honest security boundary: when agents share a single OS user account, a
 * separate OS user per agent remains the only hard guarantee against OS-level
 * process tracing/debugging. Within one OS user, process-tree-bound broker
 * identity, start-time verification on every hop, in-memory-only keys, and
 * fail-closed agent signing eliminate shared-key forgery, bearer-token theft,
 * and silent fallback.
 *
 * @module core/identity/signing-broker
 * @task T15383
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import {
  type ProcessNodeInfo,
  type ProvisionedSessionIdentity,
  type RegisterSessionIdentityInput,
  SESSION_SIGNING_DOMAIN,
  type SessionIdentityLookup,
  type SessionPublicIdentity,
  type SessionSignatureEnvelope,
  SIGNING_BROKER_SOCKET_ENV,
  type SignatureAttributionResult,
  type SigningAgentRole,
  type SigningBrokerErrorCode,
  type SigningBrokerRequest,
  type SigningBrokerResponse,
  type SigningMode,
  type SocketPeerCredentials,
} from '@cleocode/contracts/signing-identity.js';
import { getCleoScratchRoot } from '@cleocode/paths';
import { identityFromSeed, verifySignature } from 'llmtxt/identity';
import { getCleoHome } from '../paths.js';
import { REQUIRED_KEY_DIR_MODE, REQUIRED_KEY_FILE_MODE } from './key-permissions.js';
import { MemorySigningKeyStore, type SigningKeyStore } from './memory-key-store.js';
import {
  isParentNewerThanChild,
  type ProcessTreeReader,
  readProcessNodeInfo,
  resolveSocketPeerCredentials,
  type SocketPeerCredentialsResolver,
} from './peer-credentials.js';

/** Maximum single JSON-RPC request frame size (1 MiB). */
const MAX_BROKER_REQUEST_BYTES = 1024 * 1024;

/** Maximum hops walked up the process parent chain before refusing. */
const MAX_ANCESTRY_HOPS = 64;

/** Default client request timeout in milliseconds. */
const DEFAULT_CLIENT_TIMEOUT_MS = 10_000;

/** Default poll interval for watching a lead root process lifetime. */
const DEFAULT_WATCH_INTERVAL_MS = 1_500;

/** Allowed agent roles accepted at session registration. */
const VALID_ROLES: ReadonlySet<SigningAgentRole> = new Set([
  'owner',
  'orchestrator',
  'lead',
  'worker',
  'verifier',
  'agent',
]);

/** Roles permitted to register child worker/verifier roots over peer auth. */
const REGISTRAR_ROLES: ReadonlySet<SigningAgentRole> = new Set(['owner', 'orchestrator', 'lead']);

/** Child roles a lead (without broker-owner adminToken) may register. */
const LEAD_CHILD_ROLES: ReadonlySet<SigningAgentRole> = new Set(['worker', 'verifier', 'agent']);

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

/** Compute SHA-256 digest of an in-memory admin capability token. @internal */
function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Verify two equal-length digests in constant time. @internal */
function digestsMatch(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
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
   * Explicit 256-bit in-memory broker-owner admin capability token (never put
   * in any environment variable). When omitted, a fresh random 64-char hex
   * token is generated.
   */
  readonly adminToken?: string;
  /**
   * Expected POSIX UID for socket peer checks. Defaults to `process.getuid?.() ?? 0`.
   */
  readonly expectedUid?: number;
  /**
   * Reader for `(pid, ppid, startTime, uid?)` used when walking a caller's
   * parent chain. Defaults to {@link readProcessNodeInfo}.
   */
  readonly processTreeReader?: ProcessTreeReader;
  /** Clock override for deterministic tests. Defaults to `() => new Date()`. */
  readonly now?: () => Date;
}

/**
 * Options for {@link SigningBroker.signForPeer} and {@link SigningBrokerClient.sign}.
 */
export interface SignPayloadOptions {
  /**
   * Optional session ID the caller believes it is signing for. If supplied and
   * different from the authenticated process tree's session, the broker refuses
   * with `E_SIGNING_SESSION_MISMATCH`.
   */
  readonly expectedSessionId?: string;
  /** Payload signing mode. Defaults to `'session-bound'`. */
  readonly mode?: SigningMode;
}

/**
 * Core per-agent signing broker holding private keys strictly in memory and
 * authenticating every caller by OS peer credentials and start-time-verified
 * process-tree ancestry.
 *
 * @task T15383
 */
export class SigningBroker implements SessionIdentityLookup {
  readonly #keyStore: SigningKeyStore;
  readonly #adminTokenHash: Buffer;
  readonly #expectedUid: number;
  readonly #processTreeReader: ProcessTreeReader;
  readonly #now: () => Date;
  readonly #identities = new Map<string, SessionPublicIdentity>();
  readonly #pubkeyToSession = new Map<string, string>();
  /** Map from `rootPid -> Map<rootStartTime, sessionId>` for active roots. */
  readonly #rootsByPid = new Map<number, Map<string, string>>();

  /**
   * Construct a signing broker. Prefer {@link createSigningBroker} when you
   * also want the auto-generated in-memory `adminToken` returned alongside the
   * instance.
   *
   * @param options - Key store, admin token, UID, process-tree reader, and clock.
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
    this.#processTreeReader = options.processTreeReader ?? readProcessNodeInfo;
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

  /** Check whether an in-memory admin token matches the broker owner's token. @internal */
  #isAdminToken(candidate: string | undefined): boolean {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    return digestsMatch(hashToken(candidate), this.#adminTokenHash);
  }

  /**
   * Verify a caller's OS peer credentials and walk its parent chain
   * (`pid -> ppid -> ...`), verifying process start time on EVERY hop, until
   * reaching the nearest registered root process.
   *
   * - Nearest registered ancestor wins, so a worker's subprocesses always
   *   resolve to the worker's root rather than its lead's root.
   * - A PID registered with a DIFFERENT `rootStartTime` never matches (guards
   *   against PID recycling).
   * - A hop whose parent started strictly AFTER the child (recycled `ppid`)
   *   or whose UID mismatches fails closed with `E_SIGNING_PEER_MISMATCH`.
   * - A caller with no registered ancestor fails closed with
   *   `E_SIGNING_UNAUTHORIZED`.
   *
   * @param peer - Verified OS socket peer credentials.
   * @returns The nearest registered ancestor's public signing identity.
   * @task T15383
   */
  async resolveIdentityForPeer(
    peer: SocketPeerCredentials | null | undefined,
  ): Promise<SessionPublicIdentity> {
    const verifiedPeer = this.#assertPeerUid(peer);
    const visited = new Set<number>();
    let currentPid = verifiedPeer.pid;
    let prevNode: ProcessNodeInfo | null = null;
    let sawReusedRootPid = false;

    for (let hop = 0; hop < MAX_ANCESTRY_HOPS; hop++) {
      if (!Number.isInteger(currentPid) || currentPid <= 0 || visited.has(currentPid)) {
        break;
      }
      visited.add(currentPid);

      const node = await this.#processTreeReader(currentPid);
      if (!node || typeof node.startTime !== 'string' || node.startTime.trim().length === 0) {
        // Cannot verify this hop's start time — stop walking (fail closed).
        break;
      }
      if (node.uid !== undefined && node.uid !== this.#expectedUid) {
        if (hop === 0) {
          // @sync-invariant none:local-only cross-UID peer is refused
          throw new SigningBrokerError(
            'E_SIGNING_PEER_MISMATCH',
            `E_SIGNING_PEER_MISMATCH: peer pid=${currentPid} has uid=${node.uid}, expected ${this.#expectedUid}.`,
          );
        }
        // Reached a different-UID ancestor (e.g. root pid 1 / init): stop walking
        // this user's ancestry chain rather than crossing UID boundaries.
        break;
      }
      if (
        hop === 0 &&
        verifiedPeer.pidStartTime !== undefined &&
        verifiedPeer.pidStartTime !== null &&
        verifiedPeer.pidStartTime !== node.startTime
      ) {
        // @sync-invariant none:local-only peer PID recycled between accept and tree walk
        throw new SigningBrokerError(
          'E_SIGNING_PEER_MISMATCH',
          `E_SIGNING_PEER_MISMATCH: peer pid=${currentPid} start time changed between socket accept and ancestry verification.`,
        );
      }
      if (prevNode !== null && isParentNewerThanChild(node.startTime, prevNode.startTime)) {
        // @sync-invariant none:local-only parent PID recycled after child forked
        throw new SigningBrokerError(
          'E_SIGNING_PEER_MISMATCH',
          `E_SIGNING_PEER_MISMATCH: parent pid=${currentPid} started after child pid=${prevNode.pid} (recycled PID).`,
        );
      }

      const byStart = this.#rootsByPid.get(currentPid);
      if (byStart && byStart.size > 0) {
        const matchedSessionId = byStart.get(node.startTime);
        if (matchedSessionId !== undefined) {
          const identity = this.#identities.get(matchedSessionId);
          if (identity) {
            // T15383: Nearest registered ancestor wins. The lead's own harness
            // root is registered with the lead identity so the lead's short-lived
            // `cleo` subprocesses sign as lead, while every worker/verifier is
            // registered as its own nearer root before exec (and stays in
            // `#rootsByPid` as a revoked tombstone on revoke), so a worker's
            // subprocesses never walk past its root to the lead.
            return identity;
          }
        }
        // This PID is registered for an earlier start time — never inherit!
        sawReusedRootPid = true;
      }

      if (node.ppid <= 0 || node.ppid === currentPid) {
        break;
      }
      prevNode = node;
      currentPid = node.ppid;
    }

    if (sawReusedRootPid) {
      // @sync-invariant none:local-only recycled PID with different start time cannot inherit identity
      throw new SigningBrokerError(
        'E_SIGNING_PEER_MISMATCH',
        `E_SIGNING_PEER_MISMATCH: process pid=${verifiedPeer.pid} matched a registered root PID with a different start time (PID reuse refused).`,
      );
    }

    // @sync-invariant none:local-only unregistered OS process tree is refused
    throw new SigningBrokerError(
      'E_SIGNING_UNAUTHORIZED',
      `E_SIGNING_UNAUTHORIZED: caller pid=${verifiedPeer.pid} has no registered ancestor root on this signing broker.`,
    );
  }

  /**
   * Authenticate either the in-memory `adminToken` (with matching peer UID) or
   * any active registered process tree (for authenticated read-only registry
   * endpoints).
   *
   * @internal
   */
  async #authenticateAnyCaller(
    peer: SocketPeerCredentials | null | undefined,
    adminToken?: string,
  ): Promise<SessionPublicIdentity | null> {
    const verifiedPeer = this.#assertPeerUid(peer);
    if (this.#isAdminToken(adminToken)) return null;
    const identity = await this.resolveIdentityForPeer(verifiedPeer);
    if (identity.revokedAt !== null) {
      // @sync-invariant none:local-only revoked session cannot query broker
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: signing identity for session '${identity.sessionId}' has been revoked.`,
      );
    }
    return identity;
  }

  /**
   * Register a newly spawned agent session with its own fresh Ed25519 keypair
   * in broker memory, bound to the launched harness root process
   * `(rootPid, rootStartTime)`.
   *
   * Authorized by EITHER:
   * - The broker owner's in-memory `adminToken` (for initial lead / daemon
   *   registration), OR
   * - An OS-peer-verified active `lead`, `orchestrator`, or `owner` caller
   *   registering a child (`worker`, `verifier`, or `agent`) root — requiring
   *   zero admin token in the lead's environment!
   *
   * @param input - Authenticated session + root process metadata.
   * @param auth - Optional in-memory `adminToken` and verified OS `peer`.
   * @returns Public identity record (zero tokens).
   * @task T15383
   */
  async registerSession(
    input: RegisterSessionIdentityInput,
    auth: {
      readonly adminToken?: string;
      readonly peer?: SocketPeerCredentials | null;
    } = {},
  ): Promise<ProvisionedSessionIdentity> {
    const verifiedPeer = this.#assertPeerUid(auth.peer ?? this.#defaultPeer());
    const hasAdmin = this.#isAdminToken(auth.adminToken);
    if (!hasAdmin) {
      let caller: SessionPublicIdentity;
      try {
        caller = await this.resolveIdentityForPeer(verifiedPeer);
      } catch {
        // @sync-invariant none:local-only broker registration requires admin or registered lead/orchestrator
        throw new SigningBrokerError(
          'E_SIGNING_ADMIN_REQUIRED',
          'E_SIGNING_ADMIN_REQUIRED: registering a session signing root requires broker admin authority or an authenticated lead/orchestrator session.',
        );
      }
      if (caller.revokedAt !== null || !REGISTRAR_ROLES.has(caller.role)) {
        // @sync-invariant none:local-only worker/verifier cannot register new signing roots
        throw new SigningBrokerError(
          'E_SIGNING_ADMIN_REQUIRED',
          `E_SIGNING_ADMIN_REQUIRED: role '${caller.role}' is not permitted to register signing identities.`,
        );
      }
      if (caller.role === 'lead' && !LEAD_CHILD_ROLES.has(input?.role)) {
        // @sync-invariant none:local-only lead cannot escalate role when registering children
        throw new SigningBrokerError(
          'E_SIGNING_ADMIN_REQUIRED',
          `E_SIGNING_ADMIN_REQUIRED: lead session '${caller.sessionId}' may only register worker/verifier/agent child roles, not '${String(input?.role)}'.`,
        );
      }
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
      // @sync-invariant none:input-shape role allowlist validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        `E_SIGNING_BAD_REQUEST: invalid signing role '${String(input.role)}'.`,
      );
    }
    if (!Number.isInteger(input.rootPid) || input.rootPid <= 0) {
      // @sync-invariant none:input-shape rootPid validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        'E_SIGNING_BAD_REQUEST: rootPid must be a positive integer.',
      );
    }
    if (typeof input.rootStartTime !== 'string' || input.rootStartTime.trim().length === 0) {
      // @sync-invariant none:input-shape rootStartTime validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        'E_SIGNING_BAD_REQUEST: rootStartTime must be a non-empty canonical process start time.',
      );
    }

    const sessionId = input.sessionId.trim();
    const agentId = input.agentId.trim();
    const rootStartTime = input.rootStartTime.trim();

    if (this.#identities.has(sessionId)) {
      // @sync-invariant none:local-only session signing registry uniqueness is device-local
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_EXISTS',
        `E_SIGNING_SESSION_EXISTS: signing identity already exists for session '${sessionId}'.`,
      );
    }
    const existingForRoot = this.#rootsByPid.get(input.rootPid)?.get(rootStartTime);
    if (existingForRoot !== undefined) {
      // @sync-invariant none:local-only one root process cannot be bound to two sessions simultaneously
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_EXISTS',
        `E_SIGNING_SESSION_EXISTS: root pid=${input.rootPid} (startTime=${rootStartTime}) is already bound to session '${existingForRoot}'.`,
      );
    }

    const seed = new Uint8Array(randomBytes(32));
    try {
      const id = await identityFromSeed(seed);
      await this.#keyStore.putSeed(sessionId, seed);

      const publicIdentity: SessionPublicIdentity = {
        sessionId,
        agentId,
        role: input.role,
        pubkeyHex: id.pubkeyHex,
        parentSessionId: input.parentSessionId ?? null,
        projectRoot: input.projectRoot ?? null,
        boundAt: this.#now().toISOString(),
        revokedAt: null,
        rootPid: input.rootPid,
        rootStartTime,
        boundUid: this.#expectedUid,
      };

      this.#identities.set(sessionId, publicIdentity);
      this.#pubkeyToSession.set(id.pubkeyHex, sessionId);
      let byStart = this.#rootsByPid.get(input.rootPid);
      if (!byStart) {
        byStart = new Map();
        this.#rootsByPid.set(input.rootPid, byStart);
      }
      byStart.set(rootStartTime, sessionId);

      return { identity: publicIdentity };
    } finally {
      seed.fill(0);
    }
  }

  /**
   * Sign `payload` strictly for the session bound to the caller's verified
   * process-tree ancestor.
   *
   * @param peer - Verified OS peer credentials of the connecting process.
   * @param payload - Payload string to sign.
   * @param options - Optional `expectedSessionId` and `mode`.
   * @returns Session-attributed Ed25519 signature envelope.
   * @task T15383
   */
  async signForPeer(
    peer: SocketPeerCredentials | null | undefined,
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
      // @sync-invariant none:input-shape signing mode allowlist validation
      throw new SigningBrokerError(
        'E_SIGNING_BAD_REQUEST',
        `E_SIGNING_BAD_REQUEST: invalid signing mode '${String(mode)}'.`,
      );
    }

    const identity = await this.resolveIdentityForPeer(peer);
    if (identity.revokedAt !== null) {
      // @sync-invariant none:local-only revoked session cannot sign
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: signing identity for session '${identity.sessionId}' has been revoked.`,
      );
    }
    if (
      options.expectedSessionId !== undefined &&
      options.expectedSessionId !== identity.sessionId
    ) {
      // @sync-invariant none:local-only session binding check prevents cross-session signing
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_MISMATCH',
        `E_SIGNING_SESSION_MISMATCH: caller's process tree is bound to session '${identity.sessionId}', not '${options.expectedSessionId}'.`,
      );
    }

    const seed = await this.#keyStore.getSeed(identity.sessionId);
    if (!seed) {
      // @sync-invariant none:local-only missing in-memory seed refuses signing
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_NOT_FOUND',
        `E_SIGNING_SESSION_NOT_FOUND: private key for session '${identity.sessionId}' is no longer present in broker memory.`,
      );
    }
    try {
      const signer = await identityFromSeed(seed);
      const bytes =
        mode === 'session-bound'
          ? canonicalSessionSigningPayload(identity.sessionId, identity.role, payload)
          : new TextEncoder().encode(payload);
      const sigBytes = await signer.sign(bytes);
      return {
        sig: bytesToHex(sigBytes),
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
   * Return the public identity bound to the caller's verified process tree.
   *
   * @param peer - Verified OS peer credentials of the connecting process.
   * @returns Public identity record.
   * @task T15383
   */
  async whoamiForPeer(
    peer: SocketPeerCredentials | null | undefined,
  ): Promise<SessionPublicIdentity> {
    const identity = await this.resolveIdentityForPeer(peer);
    if (identity.revokedAt !== null) {
      // @sync-invariant none:local-only revoked session cannot authenticate
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_REVOKED',
        `E_SIGNING_SESSION_REVOKED: signing identity for session '${identity.sessionId}' has been revoked.`,
      );
    }
    return identity;
  }

  /**
   * Revoke a session's signing identity and zeroize its private key from broker
   * memory. Permitted for the broker owner (`adminToken`), the session itself,
   * or an active `lead`/`orchestrator`/`owner` revoking a child session.
   *
   * @param targetSessionId - Optional session ID to revoke (defaults to caller's own session).
   * @param auth - Optional in-memory `adminToken` and verified OS `peer`.
   * @returns Updated public identity with `revokedAt` set.
   * @task T15383
   */
  async revokeSession(
    targetSessionId?: string,
    auth: {
      readonly adminToken?: string;
      readonly peer?: SocketPeerCredentials | null;
    } = {},
  ): Promise<SessionPublicIdentity> {
    const verifiedPeer = this.#assertPeerUid(auth.peer ?? this.#defaultPeer());
    const hasAdmin = this.#isAdminToken(auth.adminToken);
    let sessionId: string;

    if (hasAdmin) {
      if (!targetSessionId || targetSessionId.trim().length === 0) {
        // @sync-invariant none:input-shape sessionId required for admin revoke
        throw new SigningBrokerError(
          'E_SIGNING_BAD_REQUEST',
          'E_SIGNING_BAD_REQUEST: sessionId is required for admin revoke.',
        );
      }
      sessionId = targetSessionId.trim();
    } else {
      const caller = await this.resolveIdentityForPeer(verifiedPeer);
      const requested = targetSessionId?.trim() ?? caller.sessionId;
      if (requested !== caller.sessionId) {
        if (!REGISTRAR_ROLES.has(caller.role)) {
          // @sync-invariant none:local-only non-admin session cannot revoke another session
          throw new SigningBrokerError(
            'E_SIGNING_ADMIN_REQUIRED',
            `E_SIGNING_ADMIN_REQUIRED: session '${caller.sessionId}' cannot revoke session '${requested}'.`,
          );
        }
        const target = this.#identities.get(requested);
        if (!target) {
          // @sync-invariant none:local-only session existence check is device-local
          throw new SigningBrokerError(
            'E_SIGNING_SESSION_NOT_FOUND',
            `E_SIGNING_SESSION_NOT_FOUND: unknown session '${requested}'.`,
          );
        }
        // T15383: scope lead revocations strictly to the lead's OWN children
        // (matching `parentSessionId` and non-registrar child role).
        if (
          caller.role === 'lead' &&
          (target.parentSessionId !== caller.sessionId || !LEAD_CHILD_ROLES.has(target.role))
        ) {
          // @sync-invariant none:local-only lead may revoke only its own child sessions
          throw new SigningBrokerError(
            'E_SIGNING_ADMIN_REQUIRED',
            `E_SIGNING_ADMIN_REQUIRED: lead session '${caller.sessionId}' may revoke only its own child sessions, not '${requested}'.`,
          );
        }
      }
      sessionId = requested;
    }

    const existing = this.#identities.get(sessionId);
    if (!existing) {
      // @sync-invariant none:local-only session existence check is device-local
      throw new SigningBrokerError(
        'E_SIGNING_SESSION_NOT_FOUND',
        `E_SIGNING_SESSION_NOT_FOUND: unknown session '${sessionId}'.`,
      );
    }

    await this.#keyStore.deleteSeed(sessionId);
    // Keep the revoked `(rootPid, rootStartTime) -> sessionId` tombstone in
    // `#rootsByPid` so lingering child processes of a revoked worker still hit
    // the revoked root first (`E_SIGNING_SESSION_REVOKED`) and NEVER walk past
    // it to inherit an ancestor lead's identity (T15383).

    const updated: SessionPublicIdentity = {
      ...existing,
      revokedAt: existing.revokedAt ?? this.#now().toISOString(),
    };
    this.#identities.set(sessionId, updated);
    return updated;
  }

  /**
   * In-process lookup by session ID (for trusted in-process audit verifiers).
   *
   * @param sessionId - Session ID to inspect.
   * @returns Public identity metadata, or `null`.
   */
  getIdentity(sessionId: string): SessionPublicIdentity | null {
    return this.#identities.get(sessionId) ?? null;
  }

  /**
   * Authenticated socket lookup by session ID (refuses unauthenticated callers).
   *
   * @param sessionId - Session ID to look up.
   * @param auth - Verified OS `peer` and optional in-memory `adminToken`.
   * @returns Public identity metadata, or `null`.
   */
  async getIdentityForCaller(
    sessionId: string,
    auth: { readonly peer?: SocketPeerCredentials | null; readonly adminToken?: string } = {},
  ): Promise<SessionPublicIdentity | null> {
    await this.#authenticateAnyCaller(auth.peer ?? this.#defaultPeer(), auth.adminToken);
    return this.getIdentity(sessionId);
  }

  /**
   * In-process reverse lookup by 64-char hex public key.
   *
   * @param pubkeyHex - 64-char lowercase hex Ed25519 public key.
   * @returns Public identity metadata, or `null`.
   */
  lookupByPubkey(pubkeyHex: string): SessionPublicIdentity | null {
    const sessionId = this.#pubkeyToSession.get(pubkeyHex);
    if (!sessionId) return null;
    return this.#identities.get(sessionId) ?? null;
  }

  /**
   * Authenticated socket reverse lookup by public key (refuses unauthenticated
   * callers).
   *
   * @param pubkeyHex - 64-char hex Ed25519 public key.
   * @param auth - Verified OS `peer` and optional in-memory `adminToken`.
   * @returns Public identity metadata, or `null`.
   */
  async lookupByPubkeyForCaller(
    pubkeyHex: string,
    auth: { readonly peer?: SocketPeerCredentials | null; readonly adminToken?: string } = {},
  ): Promise<SessionPublicIdentity | null> {
    await this.#authenticateAnyCaller(auth.peer ?? this.#defaultPeer(), auth.adminToken);
    return this.lookupByPubkey(pubkeyHex);
  }

  /**
   * Authenticated listing of registered public identities. Refuses
   * unauthenticated callers (`E_SIGNING_UNAUTHORIZED`) so arbitrary processes
   * cannot enumerate active sessions.
   *
   * @param auth - Verified OS `peer` and optional in-memory `adminToken`.
   * @returns Read-only list of registered public identities (zero secrets).
   */
  async listIdentitiesForCaller(
    auth: { readonly peer?: SocketPeerCredentials | null; readonly adminToken?: string } = {},
  ): Promise<readonly SessionPublicIdentity[]> {
    await this.#authenticateAnyCaller(auth.peer ?? this.#defaultPeer(), auth.adminToken);
    return Array.from(this.#identities.values());
  }

  /**
   * Clear all in-memory private keys (called when shutting down the broker).
   */
  clearMemoryKeys(): void {
    if (this.#keyStore instanceof MemorySigningKeyStore) {
      this.#keyStore.clear();
    }
  }

  /**
   * Verify whether a supplied `adminToken` matches this broker's in-memory
   * owner token (used by server lifecycle ops `watchRoot` / `shutdown`).
   *
   * @param adminToken - Candidate in-memory admin token.
   * @param peer - Verified OS peer credentials.
   */
  assertAdminCaller(adminToken: string, peer: SocketPeerCredentials | null | undefined): void {
    this.#assertPeerUid(peer);
    if (!this.#isAdminToken(adminToken)) {
      // @sync-invariant none:local-only broker lifecycle ops require owner adminToken
      throw new SigningBrokerError(
        'E_SIGNING_ADMIN_REQUIRED',
        'E_SIGNING_ADMIN_REQUIRED: this broker lifecycle operation requires the broker owner adminToken.',
      );
    }
  }

  /**
   * Dispatch a single decoded RPC request frame with verified OS peer
   * credentials.
   *
   * @param req - Wire request payload.
   * @param peer - OS peer credentials observed on the accepted Unix socket.
   * @param lifecycle - Optional server lifecycle hooks (`watchRoot`, `shutdown`).
   * @returns Wire response envelope.
   */
  async handleRequest(
    req: SigningBrokerRequest,
    peer: SocketPeerCredentials | null | undefined = this.#defaultPeer(),
    lifecycle?: {
      readonly onWatchRoot?: (pid: number, startTime: string) => void;
      readonly onShutdown?: () => void;
    },
  ): Promise<SigningBrokerResponse> {
    try {
      switch (req.op) {
        case 'ping':
          return { ok: true, op: 'ping', data: { pong: true } };
        case 'register':
          return {
            ok: true,
            op: 'register',
            data: await this.registerSession(req.input, {
              adminToken: req.adminToken,
              peer,
            }),
          };
        case 'sign':
          return {
            ok: true,
            op: 'sign',
            data: await this.signForPeer(peer, req.payload, {
              expectedSessionId: req.expectedSessionId,
              mode: req.mode,
            }),
          };
        case 'whoami':
          return { ok: true, op: 'whoami', data: await this.whoamiForPeer(peer) };
        case 'revoke':
          return {
            ok: true,
            op: 'revoke',
            data: await this.revokeSession(req.sessionId, {
              adminToken: req.adminToken,
              peer,
            }),
          };
        case 'getIdentity':
          return {
            ok: true,
            op: 'getIdentity',
            data: await this.getIdentityForCaller(req.sessionId, {
              adminToken: req.adminToken,
              peer,
            }),
          };
        case 'lookupByPubkey':
          return {
            ok: true,
            op: 'lookupByPubkey',
            data: await this.lookupByPubkeyForCaller(req.pubkeyHex, {
              adminToken: req.adminToken,
              peer,
            }),
          };
        case 'listIdentities':
          return {
            ok: true,
            op: 'listIdentities',
            data: await this.listIdentitiesForCaller({
              adminToken: req.adminToken,
              peer,
            }),
          };
        case 'watchRoot': {
          this.assertAdminCaller(req.adminToken, peer);
          if (
            !Number.isInteger(req.pid) ||
            req.pid <= 0 ||
            typeof req.startTime !== 'string' ||
            req.startTime.trim().length === 0
          ) {
            // @sync-invariant none:input-shape watchRoot pid/startTime validation
            throw new SigningBrokerError(
              'E_SIGNING_BAD_REQUEST',
              'E_SIGNING_BAD_REQUEST: watchRoot requires a positive pid and non-empty startTime.',
            );
          }
          lifecycle?.onWatchRoot?.(req.pid, req.startTime.trim());
          return { ok: true, op: 'watchRoot', data: { watching: true } };
        }
        case 'shutdown': {
          this.assertAdminCaller(req.adminToken, peer);
          lifecycle?.onShutdown?.();
          return { ok: true, op: 'shutdown', data: { closing: true } };
        }
        default: {
          return {
            ok: false,
            // @sync-invariant none:input-shape broker RPC op dispatch validation
            code: 'E_SIGNING_BAD_REQUEST',
            message: `Unknown signing broker operation '${String((req as { op?: unknown }).op)}'.`,
          };
        }
      }
    } catch (err) {
      if (err instanceof SigningBrokerError) {
        return {
          ok: false,
          // @sync-invariant none:local-only broker RPC error serialization is device-local
          code: err.code,
          message: err.message,
        };
      }
      return {
        ok: false,
        // @sync-invariant none:local-only broker RPC fallback error serialization is device-local
        code: 'E_SIGNING_BAD_REQUEST',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

/**
 * Create a {@link SigningBroker} with a freshly generated in-memory
 * `adminToken` returned once to the launching orchestrator/daemon.
 *
 * @param options - Optional broker configuration.
 * @returns `{ broker, adminToken }`.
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

// ---------------------------------------------------------------------------
// Signature verification & single-session attribution
// ---------------------------------------------------------------------------

/**
 * Verify a {@link SessionSignatureEnvelope}'s Ed25519 signature over `payload`
 * without requiring private keys or registry access.
 *
 * @param payload - Original payload string that was signed.
 * @param envelope - Signature envelope produced by the broker.
 * @returns `true` if the Ed25519 signature is cryptographically valid.
 * @task T15383
 */
export async function verifySessionSignatureEnvelope(
  payload: string,
  envelope: Pick<SessionSignatureEnvelope, 'sig' | 'pub'> &
    Partial<Omit<SessionSignatureEnvelope, 'sig' | 'pub'>>,
): Promise<boolean> {
  if (!/^[0-9a-f]{128}$/.test(envelope.sig) || !/^[0-9a-f]{64}$/.test(envelope.pub)) {
    return false;
  }
  const mode = envelope.mode ?? 'raw';
  if (mode === 'session-bound' && (!envelope.sessionId || !envelope.role)) {
    return false;
  }
  const bytes =
    mode === 'session-bound'
      ? canonicalSessionSigningPayload(envelope.sessionId!, envelope.role!, payload)
      : new TextEncoder().encode(payload);
  return verifySignature(bytes, envelope.sig, envelope.pub);
}

/**
 * Cryptographically verify a signed act AND attribute it to ONE exact session
 * using a {@link SessionIdentityLookup} registry (broker or authenticated
 * client).
 *
 * @param payload - Original signed payload string.
 * @param envelope - Signature envelope attached to the audit record.
 * @param registry - Public session identity registry.
 * @param expected - Optional expected `sessionId` and/or `role`.
 * @returns Attribution result naming the single verified session or failure reason.
 * @task T15383
 */
/**
 * Enforce separation of duties: confirm that two signature envelopes were
 * produced by DIFFERENT sessions with DIFFERENT Ed25519 keys.
 *
 * @param a - First signature envelope (e.g. producer).
 * @param b - Second signature envelope (e.g. verifier / approver).
 * @returns `true` only when both `pub` and `sessionId` are distinct.
 * @task T15383
 */
export function areDistinctSigningIdentities(
  a: Pick<SessionSignatureEnvelope, 'pub' | 'sessionId'>,
  b: Pick<SessionSignatureEnvelope, 'pub' | 'sessionId'>,
): boolean {
  return a.pub !== b.pub && a.sessionId !== b.sessionId;
}

/**
 * Create an immutable read-only {@link SessionIdentityLookup} snapshot from a
 * list of public session identities (for offline audit verification).
 *
 * @param identities - Public identities exported from a broker.
 * @returns Read-only lookup adapter.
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
    getIdentity: (sessionId: string) => bySession.get(sessionId) ?? null,
    lookupByPubkey: (pubkeyHex: string) => byPubkey.get(pubkeyHex) ?? null,
  };
}

export async function attributeSignatureWithRegistry(
  payload: string,
  envelope: Pick<SessionSignatureEnvelope, 'sig' | 'pub'> &
    Partial<Omit<SessionSignatureEnvelope, 'sig' | 'pub'>>,
  registry: SessionIdentityLookup,
  expected?: string | { readonly sessionId?: string; readonly role?: SigningAgentRole },
): Promise<SignatureAttributionResult> {
  const expectedObj = typeof expected === 'string' ? { sessionId: expected } : expected;
  if (!envelope.sessionId || envelope.sessionId.trim().length === 0) {
    return {
      attributed: false,
      signatureValid: false,
      reason: 'missing_session',
      detail: 'Signature envelope is missing a bound sessionId.',
    };
  }

  const signatureValid = await verifySessionSignatureEnvelope(payload, envelope);
  if (!signatureValid) {
    return {
      attributed: false,
      signatureValid: false,
      reason: 'invalid_signature',
      detail: `Ed25519 signature verification failed for session '${envelope.sessionId}'.`,
    };
  }

  const bySession = await registry.getIdentity(envelope.sessionId);
  if (!bySession) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'unknown_session',
      detail: `Session '${envelope.sessionId}' is not registered in the signing identity registry.`,
    };
  }

  if (bySession.pubkeyHex !== envelope.pub) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'pubkey_session_mismatch',
      detail: `Public key ${envelope.pub.slice(0, 12)}… does not belong to session '${envelope.sessionId}' (expected ${bySession.pubkeyHex.slice(0, 12)}…).`,
    };
  }

  const byPubkey = await registry.lookupByPubkey(envelope.pub);
  if (!byPubkey || byPubkey.sessionId !== envelope.sessionId) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'pubkey_session_mismatch',
      detail: `Public key ${envelope.pub.slice(0, 12)}… is bound to session '${byPubkey?.sessionId ?? 'unknown'}', not '${envelope.sessionId}'.`,
    };
  }

  if (envelope.role !== undefined && bySession.role !== envelope.role) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'role_mismatch',
      detail: `Envelope claims role '${envelope.role}' but session '${envelope.sessionId}' is bound to role '${bySession.role}'.`,
    };
  }

  if (expectedObj?.sessionId && expectedObj.sessionId !== bySession.sessionId) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'session_mismatch',
      detail: `Expected act signed by session '${expectedObj.sessionId}', but signature belongs to '${bySession.sessionId}'.`,
    };
  }

  if (expectedObj?.role && expectedObj.role !== bySession.role) {
    return {
      attributed: false,
      signatureValid: true,
      reason: 'role_mismatch',
      detail: `Expected act signed by role '${expectedObj.role}', but session '${bySession.sessionId}' has role '${bySession.role}'.`,
    };
  }

  return { attributed: true, signatureValid: true, identity: bySession };
}

// ---------------------------------------------------------------------------
// Unix domain socket server + detached lifecycle
// ---------------------------------------------------------------------------

/** Default Unix domain socket path for the local signing broker. */
export function defaultSigningBrokerSocketPath(): string {
  return join(getCleoHome(), 'run', 'signing-broker', 'broker.sock');
}

/**
 * Maximum POSIX `sockaddr_un.sun_path` byte budget used when allocating
 * private signing broker socket paths (macOS limit is 104 bytes including NUL;
 * Linux limit is 108 bytes including NUL).
 */
const DEFAULT_MAX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 96 : 100;

/**
 * Options for {@link allocatePrivateBrokerSocketDir}.
 */
export interface AllocatePrivateBrokerSocketDirOptions {
  /** Override environment lookup (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Override per-user temp directory lookup (defaults to `os.tmpdir()`). */
  readonly tmpdirPath?: string;
  /** Override CLEO scratch root (defaults to `getCleoScratchRoot()`). */
  readonly scratchRoot?: string;
  /** Override shared `/tmp` fallback directory (defaults to `'/tmp'`). */
  readonly sharedTmpDir?: string;
  /** Override socket filename (defaults to `'s.sock'`). */
  readonly socketFilename?: string;
  /** Maximum UTF-8 byte length for the full socket path. */
  readonly maxSocketPathBytes?: number;
  /** Override expected POSIX UID for post-creation verification. */
  readonly expectedUid?: number;
  /** Override `lstatSync` for unit tests. */
  readonly lstatFn?: typeof lstatSync;
}

/**
 * Verify that `dir` is an existing real directory (NOT a symlink), owned by
 * the current OS user (`expectedUid`), with mode strictly `0o700`.
 *
 * Refuses symlinks (`E_KEY_SYMLINK_REFUSED`), non-directories
 * (`E_SIGNING_BAD_REQUEST`), wrong owners, and loose/unexpected modes
 * (`E_KEY_PERMISSIONS_UNSAFE`) without calling `chmod` on an unverified path.
 *
 * @param dir - Directory path that will host the signing broker Unix socket.
 * @param options - Optional UID and `lstatSync` overrides for tests.
 * @throws {SigningBrokerError} When any ownership, symlink, type, or mode check fails.
 * @task T15383
 */
export function verifyPrivateSocketDirSync(
  dir: string,
  options: { readonly expectedUid?: number; readonly lstatFn?: typeof lstatSync } = {},
): void {
  if (process.platform === 'win32') return;
  const statFn = options.lstatFn ?? lstatSync;
  const stats = statFn(dir);
  if (stats.isSymbolicLink()) {
    // @sync-invariant none:local-only refuse symlink socket directory before binding broker
    throw new SigningBrokerError(
      'E_KEY_SYMLINK_REFUSED',
      `E_KEY_SYMLINK_REFUSED: refusing to bind signing broker inside symlink directory '${dir}'.`,
    );
  }
  if (!stats.isDirectory()) {
    // @sync-invariant none:local-only refuse non-directory socket parent before binding broker
    throw new SigningBrokerError(
      'E_SIGNING_BAD_REQUEST',
      `E_SIGNING_BAD_REQUEST: signing broker socket parent '${dir}' is not a directory.`,
    );
  }
  const expectedUid = options.expectedUid ?? process.getuid?.();
  if (expectedUid !== undefined && stats.uid !== expectedUid) {
    // @sync-invariant none:local-only refuse foreign-owned socket directory before binding broker
    throw new SigningBrokerError(
      'E_KEY_PERMISSIONS_UNSAFE',
      `E_KEY_PERMISSIONS_UNSAFE: signing broker directory '${dir}' is owned by uid ${String(stats.uid)}, expected ${String(expectedUid)}.`,
    );
  }
  const actualMode = stats.mode & 0o777;
  if (actualMode !== REQUIRED_KEY_DIR_MODE) {
    // @sync-invariant none:local-only refuse socket directory with mode other than 0700
    throw new SigningBrokerError(
      'E_KEY_PERMISSIONS_UNSAFE',
      `E_KEY_PERMISSIONS_UNSAFE: signing broker directory '${dir}' has mode 0${actualMode.toString(8).padStart(3, '0')}, required 0700.`,
    );
  }
}

/**
 * Create `dir` non-recursively if absent (so a racing pre-created symlink or
 * foreign directory cannot be silently adopted), then strictly verify via
 * {@link verifyPrivateSocketDirSync} without ever calling `chmod` on an
 * unverified path.
 *
 * @internal
 */
function ensurePrivateSocketDirSync(
  dir: string,
  options: { readonly expectedUid?: number; readonly lstatFn?: typeof lstatSync } = {},
): void {
  const statFn = options.lstatFn ?? lstatSync;
  let exists = false;
  try {
    statFn(dir);
    exists = true;
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) {
      throw err;
    }
  }
  if (!exists) {
    const parent = dirname(dir);
    if (parent && parent !== dir && !existsSync(parent)) {
      mkdirSync(parent, { recursive: true, mode: REQUIRED_KEY_DIR_MODE });
    }
    // Non-recursive mkdir fails with EEXIST if another process raced to plant
    // a symlink or directory at `dir`.
    mkdirSync(dir, { mode: REQUIRED_KEY_DIR_MODE });
  }
  verifyPrivateSocketDirSync(dir, options);
}

/**
 * Allocate a fresh, unpredictable, user-private (`0o700`) directory for a
 * signing broker Unix domain socket whose full path fits within the POSIX
 * `AF_UNIX` `sun_path` limit (104 bytes on macOS, 108 bytes on Linux).
 *
 * Base-directory preference order:
 * 1. `$XDG_RUNTIME_DIR` when set, absolute, accessible, and short enough.
 * 2. Per-user private temp (`os.tmpdir()`, e.g. `/var/folders/...` on macOS).
 * 3. Core's scratch root (`getCleoScratchRoot()`).
 * 4. Shared `/tmp` ONLY as a last resort on POSIX when all earlier bases
 *    exceed `sun_path` or are unavailable.
 *
 * Every tier creates an unpredictable `mkdtempSync` directory (`O_CREAT|O_EXCL`
 * at `0o700`) and verifies it via {@link verifyPrivateSocketDirSync}. The
 * chosen `socketPath` MUST be recorded in the lead record so clients never
 * guess it.
 *
 * @param options - Optional environment/path overrides for deterministic tests.
 * @returns Newly allocated private directory and full socket path.
 * @throws {SigningBrokerError} When no candidate base can host a verified short socket dir.
 * @task T15383
 */
export function allocatePrivateBrokerSocketDir(
  options: AllocatePrivateBrokerSocketDirOptions = {},
): { readonly dir: string; readonly socketPath: string } {
  const env = options.env ?? process.env;
  const socketFilename = options.socketFilename ?? 's.sock';
  const maxBytes = options.maxSocketPathBytes ?? DEFAULT_MAX_SOCKET_PATH_BYTES;
  const prefix = 'cleo-sb-';
  // mkdtempSync appends 6 random characters to the prefix.
  const sampleSubdir = `${prefix}XXXXXX`;

  const candidates: string[] = [];
  const pushUnique = (candidate: string | undefined): void => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    if (process.platform !== 'win32' && !isAbsolute(trimmed)) return;
    if (!candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };

  // 1. $XDG_RUNTIME_DIR when set and short enough.
  pushUnique(env['XDG_RUNTIME_DIR']);
  // 2. Per-user private temp (os.tmpdir() — /var/folders/... on macOS).
  const userTmp = options.tmpdirPath ?? tmpdir(); // scratch-allowed: AF_UNIX sun_path 104/108-byte limit requires shortest per-user private temp dir
  pushUnique(userTmp);
  // 3. CLEO scratch root when distinct and short enough.
  pushUnique(options.scratchRoot ?? getCleoScratchRoot());
  // 4. Shared /tmp only as last resort on POSIX.
  if (process.platform !== 'win32') {
    pushUnique(options.sharedTmpDir ?? '/tmp');
  }

  const failures: string[] = [];
  for (const base of candidates) {
    const projected = join(base, sampleSubdir, socketFilename);
    if (process.platform !== 'win32' && Buffer.byteLength(projected, 'utf8') > maxBytes) {
      failures.push(`${base} (projected ${Buffer.byteLength(projected, 'utf8')}B > ${maxBytes}B)`);
      continue;
    }
    try {
      if (!existsSync(base)) {
        // Only auto-create CLEO's own scratch root; never fabricate $XDG_RUNTIME_DIR or /tmp.
        if (base === (options.scratchRoot ?? getCleoScratchRoot())) {
          mkdirSync(base, { recursive: true, mode: REQUIRED_KEY_DIR_MODE });
        } else {
          failures.push(`${base} (absent)`);
          continue;
        }
      }
      if (!statSync(base).isDirectory()) {
        failures.push(`${base} (not a directory)`);
        continue;
      }
      const createdDir = mkdtempSync(join(base, prefix)); // scratch-allowed: AF_UNIX sun_path 104/108-byte limit requires unpredictable 0700 socket dir
      try {
        verifyPrivateSocketDirSync(createdDir, {
          expectedUid: options.expectedUid,
          lstatFn: options.lstatFn,
        });
      } catch (verifyErr) {
        try {
          const st = lstatSync(createdDir);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            rmSync(createdDir, { recursive: true, force: true });
          }
        } catch {
          // Best-effort cleanup of rejected directory.
        }
        throw verifyErr;
      }
      const socketPath = join(createdDir, socketFilename);
      if (process.platform !== 'win32' && Buffer.byteLength(socketPath, 'utf8') > maxBytes) {
        rmSync(createdDir, { recursive: true, force: true });
        failures.push(`${base} (actual ${Buffer.byteLength(socketPath, 'utf8')}B > ${maxBytes}B)`);
        continue;
      }
      return { dir: createdDir, socketPath };
    } catch (err) {
      failures.push(`${base} (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  // @sync-invariant none:local-only broker socket directory allocation failed across all candidates
  throw new SigningBrokerError(
    'E_SIGNING_BROKER_REQUIRED',
    `E_SIGNING_BROKER_REQUIRED: unable to allocate a verified private 0700 signing broker socket directory within ${maxBytes} bytes: ${failures.join('; ')}.`,
  );
}

/**
 * Safely unlink an existing Unix socket file at `socketPath`. Refuses to
 * unlink regular files, directories, symlinks, or any non-socket path
 * (prevents arbitrary file deletion via `CLEO_SIGNING_BROKER_SOCKET`).
 *
 * @internal
 */
function unlinkExistingSocketOnly(socketPath: string): void {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(socketPath);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
  if (!stats.isSocket()) {
    // @sync-invariant none:local-only refuse to delete non-socket path before binding broker
    throw new SigningBrokerError(
      'E_SIGNING_BAD_REQUEST',
      `E_SIGNING_BAD_REQUEST: refusing to remove non-socket path '${socketPath}' before starting signing broker.`,
    );
  }
  unlinkSync(socketPath);
}

/** Options for {@link startSigningBrokerServer}. */
export interface StartSigningBrokerServerOptions extends SigningBrokerOptions {
  /** Unix socket path to bind. Defaults to `<cleoHome>/run/signing-broker/broker.sock`. */
  readonly socketPath?: string;
  /** Pre-constructed broker instance (otherwise created via {@link createSigningBroker}). */
  readonly broker?: SigningBroker;
  /**
   * Optional custom peer-credential resolver (defaults to
   * {@link resolveSocketPeerCredentials}).
   */
  readonly peerCredentialsResolver?: SocketPeerCredentialsResolver;
  /**
   * When `true`, `close()` removes the private `0o700` parent directory of
   * `socketPath` after unlinking the socket (used for per-lead private broker
   * directories). Defaults to `false`.
   */
  readonly removeDirOnClose?: boolean;
  /**
   * Optional watched root process `(pid, startTime)`. When set, the broker
   * polls this root and automatically closes + cleans up when the root exits
   * or its PID is reused with a different start time.
   */
  readonly watchRoot?: { readonly pid: number; readonly startTime: string };
  /** Poll interval in ms for root liveness watching (default 1500ms). */
  readonly watchIntervalMs?: number;
  /** Keep the server/watcher ref'd in the event loop (true for detached daemon child). */
  readonly keepEventLoopAlive?: boolean;
  /** Optional callback invoked when `watchRoot` attaches a root process. */
  readonly onWatchRootAttached?: () => void;
  /** Optional `lstatSync` override for verifying socket directory ownership/mode in tests. */
  readonly lstatFn?: typeof lstatSync;
}

/** Alias for {@link StartSigningBrokerServerOptions}. */
export type SigningBrokerServerOptions = StartSigningBrokerServerOptions;

/** Handle to a running Unix-socket signing broker server. */
export interface SigningBrokerServerHandle {
  /** Listening Unix domain socket path (`0o600` in a `0o700` directory). */
  readonly socketPath: string;
  /** In-memory broker instance (null when wrapping a separate detached OS broker child). */
  readonly broker: SigningBroker | null;
  /**
   * In-memory broker-owner admin capability token (NEVER export into any env
   * var or serialize to stdout/logs).
   */
  readonly adminToken: string;
  /** OS PID of the process hosting the signing broker. */
  readonly pid: number;
  /** Underlying `net.Server` when hosted in-process, or `null` for a detached child. */
  readonly server: Server | null;
  /**
   * Attach a root process `(pid, startTime)` whose exit automatically shuts
   * down this broker and removes its socket + private directory.
   */
  watchRoot(pid: number, startTime: string): Promise<void>;
  /**
   * Detach this handle from the launching CLI so the broker remains alive
   * while its watched lead session runs (never closes the socket!).
   */
  detach(): void;
  /** Close the broker, zeroize in-memory keys, and remove socket (+ private dir if configured). */
  close(): Promise<void>;
}

/**
 * Start a signing broker listening on a `0o600` Unix domain socket inside a
 * `0o700` directory.
 *
 * @param options - Socket path, key store, peer resolver, process-tree reader, and lifecycle options.
 * @returns Running broker server handle.
 * @task T15383
 */
export async function startSigningBrokerServer(
  options: StartSigningBrokerServerOptions = {},
): Promise<SigningBrokerServerHandle> {
  const socketPath = options.socketPath ?? defaultSigningBrokerSocketPath();
  const dir = dirname(socketPath);
  // T15383: strictly verify that the socket's parent directory is a real
  // directory (never a symlink), owned by this OS user, and mode 0700 BEFORE
  // unlinking any existing socket or calling server.listen(). Never chmod an
  // unverified existing path.
  ensurePrivateSocketDirSync(dir, {
    expectedUid: options.expectedUid,
    lstatFn: options.lstatFn,
  });

  unlinkExistingSocketOnly(socketPath);

  const created = options.broker
    ? { broker: options.broker, adminToken: options.adminToken ?? randomBytes(32).toString('hex') }
    : createSigningBroker(options);
  const { broker, adminToken } = created;
  const peerResolver = options.peerCredentialsResolver ?? resolveSocketPeerCredentials;
  const treeReader = options.processTreeReader ?? readProcessNodeInfo;
  const watchIntervalMs = options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS;

  let closed = false;
  let watchTimer: ReturnType<typeof setInterval> | null = null;

  const stopWatch = (): void => {
    if (watchTimer !== null) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  };

  let closeServer: () => Promise<void> = async () => undefined;

  const startWatchRoot = (pid: number, expectedStartTime: string): void => {
    stopWatch();
    options.onWatchRootAttached?.();
    watchTimer = setInterval(() => {
      void (async () => {
        if (closed) {
          stopWatch();
          return;
        }
        const node = await treeReader(pid);
        if (!node || node.startTime !== expectedStartTime) {
          stopWatch();
          await closeServer();
        }
      })();
    }, watchIntervalMs);
    if (!options.keepEventLoopAlive) {
      watchTimer.unref();
    }
  };

  const server = createServer((socket: Socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    const peerPromise = peerResolver(socket, socketPath).catch(() => null);

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_BROKER_REQUEST_BYTES) {
        socket.write(
          `${JSON.stringify({
            ok: false,
            // @sync-invariant none:input-shape broker frame size cap is device-local IPC
            code: 'E_SIGNING_BAD_REQUEST',
            message: 'Request exceeds maximum signing broker frame size.',
          })}\n`,
        );
        socket.end();
        return;
      }

      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          void (async () => {
            let response: SigningBrokerResponse;
            try {
              const parsed = JSON.parse(line) as SigningBrokerRequest;
              const peer = await peerPromise;
              response = await broker.handleRequest(parsed, peer, {
                onWatchRoot: (pid, startTime) => startWatchRoot(pid, startTime),
                onShutdown: () => {
                  setImmediate(() => void closeServer());
                },
              });
            } catch {
              response = {
                ok: false,
                // @sync-invariant none:input-shape malformed JSON frame on broker IPC socket
                code: 'E_SIGNING_BAD_REQUEST',
                message: 'Malformed JSON request.',
              };
            }
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify(response)}\n`);
            }
          })();
        }
        newlineIdx = buffer.indexOf('\n');
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      if (process.platform !== 'win32') {
        try {
          chmodSync(socketPath, REQUIRED_KEY_FILE_MODE);
        } catch (err) {
          reject(err);
          return;
        }
      }
      resolve();
    });
  });

  closeServer = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    stopWatch();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    broker.clearMemoryKeys();
    try {
      unlinkExistingSocketOnly(socketPath);
    } catch {
      // Already removed or absent.
    }
    if (options.removeDirOnClose) {
      try {
        const dirStats = lstatSync(dir);
        const uid = process.getuid?.();
        if (
          !dirStats.isSymbolicLink() &&
          dirStats.isDirectory() &&
          (process.platform === 'win32' || uid === undefined || dirStats.uid === uid)
        ) {
          rmSync(dir, { recursive: true, force: true });
        }
      } catch {
        // Best-effort private dir cleanup.
      }
    }
  };

  if (options.watchRoot) {
    startWatchRoot(options.watchRoot.pid, options.watchRoot.startTime);
  }

  return {
    socketPath,
    broker,
    adminToken,
    pid: process.pid,
    server,
    watchRoot: async (pid: number, startTime: string): Promise<void> => {
      startWatchRoot(pid, startTime);
    },
    detach: (): void => {
      server.unref();
      watchTimer?.unref();
    },
    close: closeServer,
  };
}

/**
 * Entry point executed inside a detached OS broker child process spawned by
 * {@link spawnDetachedSigningBroker}. Prints ONE JSON readiness line
 * `{ ok: true, pid, socketPath, adminToken }` to the parent's private pipe
 * (never to any file, env var, or argv) and stays alive until its watched
 * lead root exits or `shutdown` / `SIGTERM` arrives.
 *
 * @param socketPath - Socket path to bind inside a private `0o700` dir.
 * @param startupGraceMs - Shutdown timeout if no root binds after startup (default 60s).
 * @task T15383
 */
export async function runDetachedSigningBrokerMain(
  socketPath: string,
  startupGraceMs = 60_000,
): Promise<void> {
  let boundRoot = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const handle = await startSigningBrokerServer({
    socketPath,
    removeDirOnClose: true,
    keepEventLoopAlive: true,
    onWatchRootAttached: () => {
      boundRoot = true;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    },
  });

  graceTimer = setTimeout(() => {
    if (!boundRoot) {
      void handle.close().finally(() => process.exit(0));
    }
  }, startupGraceMs);
  graceTimer.unref();

  const onSignal = (): void => {
    if (graceTimer) clearTimeout(graceTimer);
    void handle.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  process.send?.({
    ok: true,
    pid: process.pid,
    socketPath: handle.socketPath,
    adminToken: handle.adminToken,
  });
}

/**
 * Start a signing broker that survives the launching CLI process (used for
 * `--detached` leads so the broker runs for the entire lead session and cleans
 * up its `0o600` socket + `0o700` private dir when the lead exits).
 *
 * - In built ESM (`dist/*.js`), spawns a dedicated detached OS process running
 *   {@link runDetachedSigningBrokerMain} whose `adminToken` is passed back
 *   solely over a private Node IPC channel (never stdout/env/argv/disk).
 * - In dev/vitest (`.ts` source without a compiled `.js` sibling), starts an
 *   unref-capable in-process broker with `removeDirOnClose: true` and root
 *   liveness watching so tests can exercise detached lead signing end to end.
 *
 * @param options - Socket path and optional test overrides.
 * @returns Running detached-capable broker handle.
 * @task T15383
 */
export async function spawnDetachedSigningBroker(
  options: StartSigningBrokerServerOptions & {
    readonly forceInProcess?: boolean;
  } = {},
): Promise<SigningBrokerServerHandle> {
  const socketPath = options.socketPath ?? defaultSigningBrokerSocketPath();
  const canSpawnBuiltJs =
    !options.forceInProcess &&
    !options.peerCredentialsResolver &&
    !options.processTreeReader &&
    !options.broker &&
    import.meta.url.endsWith('.js');

  if (!canSpawnBuiltJs) {
    return startSigningBrokerServer({
      ...options,
      socketPath,
      removeDirOnClose: true,
    });
  }

  const moduleUrl = import.meta.url;
  const script = `import(${JSON.stringify(moduleUrl)}).then((m) => m.runDetachedSigningBrokerMain(process.argv[1])).catch((err) => { process.send?.({ ok: false, error: String(err) }); process.exit(1); });`;
  const child = spawn(process.execPath, ['-e', script, socketPath], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });

  const ready = await new Promise<{ pid: number; socketPath: string; adminToken: string }>(
    (resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(
          new SigningBrokerError(
            // @sync-invariant none:local-only detached broker startup timeout is device-local
            'E_SIGNING_BROKER_REQUIRED',
            'Timed out waiting for detached signing broker to start.',
          ),
        );
      }, 10_000);

      child.once('message', (msg) => {
        clearTimeout(timer);
        const parsed = msg as {
          ok?: boolean;
          pid?: number;
          socketPath?: string;
          adminToken?: string;
          error?: string;
        };
        if (parsed?.ok && parsed.pid && parsed.socketPath && parsed.adminToken) {
          resolve({
            pid: parsed.pid,
            socketPath: parsed.socketPath,
            adminToken: parsed.adminToken,
          });
        } else {
          reject(
            new SigningBrokerError(
              // @sync-invariant none:local-only detached broker startup failure is device-local
              'E_SIGNING_BROKER_REQUIRED',
              parsed?.error ?? 'Detached signing broker failed to start.',
            ),
          );
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(
          new SigningBrokerError(
            // @sync-invariant none:local-only detached broker early exit is device-local
            'E_SIGNING_BROKER_REQUIRED',
            `Detached signing broker exited early with code ${String(code)}.`,
          ),
        );
      });
    },
  );

  // Disconnect the IPC channel so the parent CLI can exit cleanly while the broker stays alive.
  if (child.connected) child.disconnect();
  child.unref();

  const client = new SigningBrokerClient({
    socketPath: ready.socketPath,
    adminToken: ready.adminToken,
  });

  return {
    socketPath: ready.socketPath,
    broker: null,
    adminToken: ready.adminToken,
    pid: ready.pid,
    server: null,
    watchRoot: async (pid: number, startTime: string): Promise<void> => {
      await client.watchRoot(pid, startTime, ready.adminToken);
    },
    detach: (): void => {
      child.unref();
    },
    close: async (): Promise<void> => {
      try {
        await client.shutdown(ready.adminToken);
      } catch {
        try {
          process.kill(ready.pid, 'SIGTERM');
        } catch {
          // Already dead.
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// In-process broker registry (warm daemon / lead host keeps admin capability)
// ---------------------------------------------------------------------------

/** In-process broker handle hosted by this process (e.g. warm daemon). */
let inProcessBrokerHandle: SigningBrokerServerHandle | null = null;

/**
 * Record the signing broker hosted inside the current long-lived process
 * (such as `cleo warm` daemon) so in-process callers keep admin capability
 * strictly in RAM without ever exporting a token into `process.env`.
 *
 * @param handle - Running broker handle, or `null` on shutdown.
 * @task T15383
 */
export function setInProcessSigningBroker(handle: SigningBrokerServerHandle | null): void {
  inProcessBrokerHandle = handle;
}

/**
 * Retrieve the in-process signing broker hosted by this process (with its
 * in-memory admin capability), or `null` when none is hosted here.
 *
 * @returns Active in-process broker handle, or `null`.
 * @task T15383
 */
export function getInProcessSigningBroker(): SigningBrokerServerHandle | null {
  return inProcessBrokerHandle;
}

// ---------------------------------------------------------------------------
// Signing Broker Client (zero bearer tokens in env)
// ---------------------------------------------------------------------------

/** Options for constructing a {@link SigningBrokerClient}. */
export interface SigningBrokerClientOptions {
  /** Unix domain socket path of the running signing broker. */
  readonly socketPath: string;
  /**
   * Optional in-memory broker-owner `adminToken` (ONLY for the launching lead
   * or warm daemon in-process; NEVER read from or written to `process.env`).
   */
  readonly adminToken?: string;
  /** Per-request timeout in ms. Defaults to 10000ms. */
  readonly timeoutMs?: number;
}

/** Map from broker wire op name to its typed `data` payload. @internal */
interface BrokerResponseDataByOp {
  ping: { readonly pong: true };
  register: ProvisionedSessionIdentity;
  sign: SessionSignatureEnvelope;
  whoami: SessionPublicIdentity;
  revoke: SessionPublicIdentity;
  getIdentity: SessionPublicIdentity | null;
  lookupByPubkey: SessionPublicIdentity | null;
  listIdentities: readonly SessionPublicIdentity[];
  watchRoot: { readonly watching: true };
  shutdown: { readonly closing: true };
}

/**
 * Client for communicating with the local signing broker over its Unix domain
 * socket. Authenticates via OS kernel peer credentials + process-tree ancestry
 * (no env bearer tokens).
 *
 * @task T15383
 */
export class SigningBrokerClient implements SessionIdentityLookup {
  readonly #socketPath: string;
  readonly #adminToken: string | undefined;
  readonly #timeoutMs: number;

  /**
   * Construct a signing broker client.
   *
   * @param options - Socket path, optional in-memory adminToken, and timeout.
   */
  constructor(options: SigningBrokerClientOptions) {
    this.#socketPath = options.socketPath;
    this.#adminToken = options.adminToken;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
  }

  /** Unix domain socket path targeted by this client. */
  get socketPath(): string {
    return this.#socketPath;
  }

  /** Send one JSON-RPC request line and parse one response line. @internal */
  async #send<K extends SigningBrokerRequest['op']>(
    req: Extract<SigningBrokerRequest, { op: K }>,
  ): Promise<BrokerResponseDataByOp[K]> {
    return new Promise<BrokerResponseDataByOp[K]>((resolve, reject) => {
      const socket = createConnection(this.#socketPath);
      socket.setEncoding('utf8');
      let buffer = '';
      let settled = false;

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        fn();
      };

      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new SigningBrokerError(
              // @sync-invariant none:local-only broker IPC timeout is device-local
              'E_SIGNING_BAD_REQUEST',
              `Signing broker request '${req.op}' timed out after ${this.#timeoutMs}ms.`,
            ),
          ),
        );
      }, this.#timeoutMs);

      socket.once('error', (err) => {
        finish(() =>
          reject(
            new SigningBrokerError(
              // @sync-invariant none:local-only broker IPC socket connection error is device-local
              'E_SIGNING_BROKER_REQUIRED',
              `E_SIGNING_BROKER_REQUIRED: failed to connect to signing broker at '${this.#socketPath}': ${err.message}`,
            ),
          ),
        );
      });

      socket.once('connect', () => {
        socket.write(`${JSON.stringify(req)}\n`);
      });

      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const newlineIdx = buffer.indexOf('\n');
        if (newlineIdx === -1) return;
        const line = buffer.slice(0, newlineIdx).trim();
        try {
          const parsed = JSON.parse(line) as SigningBrokerResponse;
          if (!parsed.ok) {
            // @sync-invariant none:local-only broker RPC error propagation is device-local
            finish(() => reject(new SigningBrokerError(parsed.code, parsed.message)));
            return;
          }
          finish(() => resolve(parsed.data as BrokerResponseDataByOp[K]));
        } catch (err) {
          finish(() =>
            reject(
              new SigningBrokerError(
                // @sync-invariant none:local-only broker RPC response decode error is device-local
                'E_SIGNING_BAD_REQUEST',
                `Malformed signing broker response: ${err instanceof Error ? err.message : String(err)}`,
              ),
            ),
          );
        }
      });

      socket.once('close', () => {
        if (!settled) {
          finish(() =>
            reject(
              new SigningBrokerError(
                // @sync-invariant none:local-only broker IPC unexpected EOF is device-local
                'E_SIGNING_BAD_REQUEST',
                'Signing broker closed connection before sending a response.',
              ),
            ),
          );
        }
      });
    });
  }

  /** Check whether the signing broker socket is reachable. */
  async ping(): Promise<boolean> {
    try {
      const res = await this.#send({ op: 'ping' });
      return res.pong === true;
    } catch {
      return false;
    }
  }

  /**
   * Register a newly spawned session's root process `(rootPid, rootStartTime)`
   * on the broker. Uses either the supplied/configured in-memory `adminToken`
   * OR peer-authenticated `lead`/`orchestrator` identity.
   *
   * @param input - Session and root process metadata.
   * @param adminToken - Optional in-memory broker-owner admin token.
   */
  async registerSession(
    input: RegisterSessionIdentityInput,
    adminToken?: string,
  ): Promise<ProvisionedSessionIdentity> {
    const token = adminToken ?? this.#adminToken;
    return this.#send({
      op: 'register',
      ...(token ? { adminToken: token } : {}),
      input,
    });
  }

  /**
   * Request a signature for `payload` under the caller's verified process-tree
   * session identity.
   *
   * @param payload - Payload string to sign.
   * @param options - Optional expectedSessionId and signing mode.
   */
  async sign(payload: string, options: SignPayloadOptions = {}): Promise<SessionSignatureEnvelope> {
    return this.#send({
      op: 'sign',
      payload,
      ...(options.expectedSessionId ? { expectedSessionId: options.expectedSessionId } : {}),
      ...(options.mode ? { mode: options.mode } : {}),
    });
  }

  /** Return the public identity bound to the caller's verified process tree. */
  async whoami(): Promise<SessionPublicIdentity> {
    return this.#send({ op: 'whoami' });
  }

  /** Revoke the caller's own session or (with admin/lead auth) a target session. */
  async revokeSession(sessionId?: string, adminToken?: string): Promise<SessionPublicIdentity> {
    const token = adminToken ?? this.#adminToken;
    return this.#send({
      op: 'revoke',
      ...(token ? { adminToken: token } : {}),
      ...(sessionId ? { sessionId } : {}),
    });
  }

  /** Authenticated lookup of public identity metadata by session ID. */
  async getIdentity(sessionId: string, adminToken?: string): Promise<SessionPublicIdentity | null> {
    const token = adminToken ?? this.#adminToken;
    return this.#send({
      op: 'getIdentity',
      ...(token ? { adminToken: token } : {}),
      sessionId,
    });
  }

  /** Authenticated reverse lookup of public identity metadata by pubkey hex. */
  async lookupByPubkey(
    pubkeyHex: string,
    adminToken?: string,
  ): Promise<SessionPublicIdentity | null> {
    const token = adminToken ?? this.#adminToken;
    return this.#send({
      op: 'lookupByPubkey',
      ...(token ? { adminToken: token } : {}),
      pubkeyHex,
    });
  }

  /** Authenticated listing of all registered public session identities. */
  async listIdentities(adminToken?: string): Promise<readonly SessionPublicIdentity[]> {
    const token = adminToken ?? this.#adminToken;
    return this.#send({
      op: 'listIdentities',
      ...(token ? { adminToken: token } : {}),
    });
  }

  /** Instruct a detached broker to watch `pid` + `startTime` and close on exit. */
  async watchRoot(pid: number, startTime: string, adminToken?: string): Promise<void> {
    const token = adminToken ?? this.#adminToken;
    if (!token) {
      // @sync-invariant none:local-only watchRoot requires owner adminToken
      throw new SigningBrokerError(
        'E_SIGNING_ADMIN_REQUIRED',
        'E_SIGNING_ADMIN_REQUIRED: watchRoot requires the broker owner adminToken.',
      );
    }
    await this.#send({ op: 'watchRoot', adminToken: token, pid, startTime });
  }

  /** Request graceful shutdown of a broker owned by this adminToken. */
  async shutdown(adminToken?: string): Promise<void> {
    const token = adminToken ?? this.#adminToken;
    if (!token) {
      // @sync-invariant none:local-only shutdown requires owner adminToken
      throw new SigningBrokerError(
        'E_SIGNING_ADMIN_REQUIRED',
        'E_SIGNING_ADMIN_REQUIRED: shutdown requires the broker owner adminToken.',
      );
    }
    await this.#send({ op: 'shutdown', adminToken: token });
  }
}

/**
 * Resolve a {@link SigningBrokerClient} from the broker socket address
 * (`CLEO_SIGNING_BROKER_SOCKET`, in-process broker, or default warm daemon
 * socket when present on disk). Zero bearer tokens are ever read from env.
 *
 * @param env - Environment map (defaults to `process.env`).
 * @param options - Optional `allowDefaultSocket` fallback to `<cleoHome>/run/signing-broker/broker.sock`.
 * @returns Configured {@link SigningBrokerClient}, or `null` when no broker socket is known.
 * @task T15383
 */
export function resolveBrokerClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: { readonly allowDefaultSocket?: boolean } = {},
): SigningBrokerClient | null {
  const socketPath = env[SIGNING_BROKER_SOCKET_ENV]?.trim();
  if (socketPath) {
    return new SigningBrokerClient({ socketPath });
  }
  if (inProcessBrokerHandle && existsSync(inProcessBrokerHandle.socketPath)) {
    return new SigningBrokerClient({ socketPath: inProcessBrokerHandle.socketPath });
  }
  if (options.allowDefaultSocket) {
    const fallback = defaultSigningBrokerSocketPath();
    if (existsSync(fallback)) {
      return new SigningBrokerClient({ socketPath: fallback });
    }
  }
  return null;
}

/**
 * No-op retained for test teardown symmetry (process-tree clients hold zero
 * cached bearer tokens).
 *
 * @task T15383
 */
export function resetResolvedBrokerClients(): void {
  // Clients are stateless; identity is resolved per connection by OS peer
  // credentials + process-tree ancestry on the broker side.
}
