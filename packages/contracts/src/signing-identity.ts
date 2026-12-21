/**
 * Per-agent session signing identity and process-tree-bound signing broker
 * contracts (T15383).
 *
 * Types-only + const identifiers (arch gate 10 compliant). Every agent session
 * (owner, orchestrator, lead, worker, verifier) gets its own Ed25519 keypair
 * held strictly in memory inside a signing broker process (never as an
 * agent-readable private key file or same-user-readable keychain secret),
 * authenticated strictly by OS peer credentials and process-tree ancestry:
 *
 * 1. At spawn, the lead or orchestrator registers the spawned agent's ROOT
 *    process (`rootPid` + `rootStartTime` from `ps -o lstart=` or
 *    `/proc/<pid>/stat` field 22) with the broker.
 * 2. On every request, the broker resolves the connecting socket's exact OS
 *    peer `(pid, uid)` and walks the parent chain (`pid -> ppid -> ...`),
 *    verifying each hop's process start time, until it reaches the nearest
 *    registered root. The caller receives that root's signing identity; a
 *    caller with no registered ancestor or a recycled PID with a mismatched
 *    start time is refused.
 * 3. No bearer token is ever placed in any environment variable for identity;
 *    `CLEO_SIGNING_BROKER_SOCKET` is purely a Unix socket address.
 *
 * Honest security boundary: on a single OS user account, a separate OS user
 * per agent remains the only hard isolation guarantee against OS-level process
 * tracing/debugging. Within one OS user, process-tree-bound broker identity,
 * in-memory-only keys, start-time verification on every hop, and fail-closed
 * agent signing eliminate shared-key forgery, bearer-token theft/inheritance,
 * and silent fallback.
 *
 * @module contracts/signing-identity
 * @task T15383
 */

/**
 * Environment variable holding the Unix domain socket address of the active
 * signing broker. Carries NO secret — identity is established exclusively via
 * OS socket peer credentials and verified process-tree ancestry.
 */
export const SIGNING_BROKER_SOCKET_ENV = 'CLEO_SIGNING_BROKER_SOCKET' as const;

/**
 * Legacy bearer-token environment variable names that MUST NEVER be used for
 * identity and are scrubbed defensively from every spawned child environment
 * and JSON output so no external caller can accidentally leak them.
 */
export const SIGNING_SENSITIVE_ENV_KEYS = [
  'CLEO_SIGNING_ADMIN_TOKEN',
  'CLEO_SIGNING_TOKEN',
  'CLEO_SIGNING_BOOTSTRAP_TOKEN',
] as const;

/**
 * Domain separator prefix for session-bound Ed25519 signatures so a signature
 * over one `(sessionId, role, payload)` tuple cannot be replayed under another
 * session or role.
 */
export const SESSION_SIGNING_DOMAIN = 'cleo-session-sig:v1' as const;

/**
 * Role bound to an agent signing identity at registration / spawn time.
 */
export type SigningAgentRole = 'owner' | 'orchestrator' | 'lead' | 'worker' | 'verifier' | 'agent';

/**
 * Payload signing mode supported by the signing broker.
 *
 * - `'session-bound'` (default): signs `cleo-session-sig:v1\0<sessionId>\0<role>\0<payload>`,
 *   cryptographically binding session ID and role into the signed bytes.
 * - `'raw'`: signs raw UTF-8 `payload` bytes (used by JSONL audit lines whose
 *   canonical JSON body already contains `sessionId`).
 */
export type SigningMode = 'session-bound' | 'raw';

/**
 * Snapshot of one OS process node observed while walking a caller's parent
 * chain from peer PID toward a registered root.
 */
export interface ProcessNodeInfo {
  /** OS process ID. */
  readonly pid: number;
  /** Parent OS process ID (`0` for kernel root). */
  readonly ppid: number;
  /**
   * Canonical process start time (`ps -o lstart=` on macOS with `LC_ALL=C TZ=UTC`,
   * or `/proc/<pid>/stat` field 22 clock ticks on Linux). Checked on every hop
   * so a recycled PID can never inherit a prior process's identity.
   */
  readonly startTime: string;
  /** Optional effective OS user ID of this process when readable. */
  readonly uid?: number;
}

/**
 * OS kernel peer credentials observed on a connected Unix domain socket.
 */
export interface SocketPeerCredentials {
  /** Peer OS process ID. */
  readonly pid: number;
  /** Peer OS effective user ID. */
  readonly uid: number;
  /** Optional process start time captured alongside peer resolution. */
  readonly pidStartTime?: string | null;
}

/**
 * Public-only metadata for a registered per-session signing identity.
 *
 * Safe to expose to authenticated verifiers and auditors — carries ZERO
 * private key material and ZERO capability tokens.
 */
export interface SessionPublicIdentity {
  /** Bound CLEO session ID (one keypair per session). */
  readonly sessionId: string;
  /** Agent identifier bound at registration (e.g. `agent-t15383`). */
  readonly agentId: string;
  /** Authenticated role of the session (lead, worker, verifier, etc.). */
  readonly role: SigningAgentRole;
  /** 64-char lowercase hex Ed25519 public key unique to this session. */
  readonly pubkeyHex: string;
  /** Launching parent session ID, or `null` for root sessions. */
  readonly parentSessionId: string | null;
  /** Optional project root associated with the session. */
  readonly projectRoot: string | null;
  /** ISO-8601 UTC timestamp when the signing identity was bound. */
  readonly boundAt: string;
  /** ISO-8601 UTC timestamp when the key was revoked, or `null` while active. */
  readonly revokedAt: string | null;
  /** OS PID of the registered harness root process that owns this identity. */
  readonly rootPid: number;
  /** Process start time of `rootPid` captured at registration (guards against PID reuse). */
  readonly rootStartTime: string;
  /** OS UID permitted to sign as this identity. */
  readonly boundUid: number;
}

/**
 * Result returned to the lead/orchestrator when registering a new agent
 * session root with the signing broker. Carries zero secrets or bearer tokens.
 */
export interface ProvisionedSessionIdentity {
  /** Public identity record stored in the broker's registry. */
  readonly identity: SessionPublicIdentity;
}

/**
 * Cryptographic signature envelope produced by the signing broker for a single
 * bound agent session.
 */
export interface SessionSignatureEnvelope {
  /** 128-char lowercase hex Ed25519 signature. */
  readonly sig: string;
  /** 64-char lowercase hex Ed25519 public key of the signing session. */
  readonly pub: string;
  /** Authenticated CLEO session ID that produced this signature. */
  readonly sessionId: string;
  /** Agent identifier bound to the signing session. */
  readonly agentId: string;
  /** Authenticated role of the signing session. */
  readonly role: SigningAgentRole;
  /** Signing mode used to compute `sig`. */
  readonly mode: SigningMode;
  /** ISO-8601 UTC timestamp when the broker produced the signature. */
  readonly signedAt: string;
}

/**
 * Registration input supplied by the lead, orchestrator, or harness at spawn
 * time, binding one session identity to the launched harness root process.
 */
export interface RegisterSessionIdentityInput {
  /** Unique CLEO session ID being provisioned. */
  readonly sessionId: string;
  /** Agent handle / identifier for the session. */
  readonly agentId: string;
  /** Authenticated role of the session. */
  readonly role: SigningAgentRole;
  /** OS PID of the launched harness root process. */
  readonly rootPid: number;
  /** Canonical OS start time of `rootPid` (from `ps -o lstart=` or `/proc/<pid>/stat` field 22). */
  readonly rootStartTime: string;
  /** Launching parent session ID, or `null` for root sessions. */
  readonly parentSessionId?: string | null;
  /** Project root path associated with this session. */
  readonly projectRoot?: string | null;
}

/**
 * Typed error codes emitted by the signing broker and key-permission checks.
 */
export type SigningBrokerErrorCode =
  | 'E_SIGNING_BROKER_REQUIRED'
  | 'E_SIGNING_UNAUTHORIZED'
  | 'E_SIGNING_ADMIN_REQUIRED'
  | 'E_SIGNING_PEER_MISMATCH'
  | 'E_SIGNING_SESSION_MISMATCH'
  | 'E_SIGNING_SESSION_EXISTS'
  | 'E_SIGNING_SESSION_NOT_FOUND'
  | 'E_SIGNING_SESSION_REVOKED'
  | 'E_SIGNING_BAD_REQUEST'
  | 'E_SIGNING_KEYCHAIN_UNSUPPORTED'
  | 'E_KEY_PERMISSIONS_UNSAFE'
  | 'E_KEY_SYMLINK_REFUSED'
  | 'E_KEY_NOT_REGULAR_FILE';

/**
 * Failure reasons when attributing a signed act to a session.
 */
export type SignatureAttributionFailureReason =
  | 'invalid_signature'
  | 'missing_session'
  | 'unknown_session'
  | 'pubkey_session_mismatch'
  | 'role_mismatch'
  | 'session_mismatch';

/**
 * Outcome of verifying and attributing a signed act to one session.
 */
export type SignatureAttributionResult =
  | {
      readonly attributed: true;
      readonly signatureValid: true;
      readonly identity: SessionPublicIdentity;
    }
  | {
      readonly attributed: false;
      readonly signatureValid: boolean;
      readonly reason: SignatureAttributionFailureReason;
      readonly detail: string;
    };

/**
 * Read-only lookup interface used by audit verifiers to attribute signatures
 * to sessions without accessing private key material.
 */
export interface SessionIdentityLookup {
  /** Look up public identity metadata by session ID. */
  getIdentity(
    sessionId: string,
  ): SessionPublicIdentity | null | Promise<SessionPublicIdentity | null>;
  /** Reverse-look up public identity metadata by 64-char hex Ed25519 pubkey. */
  lookupByPubkey(
    pubkeyHex: string,
  ): SessionPublicIdentity | null | Promise<SessionPublicIdentity | null>;
}

/**
 * Wire request sent over the signing broker's Unix domain socket.
 *
 * Caller identity for `sign`, `whoami`, `revoke`, `getIdentity`,
 * `lookupByPubkey`, and `listIdentities` is established strictly by OS peer
 * credentials + verified process-tree walk — NEVER by an env bearer token.
 * `adminToken` is an optional in-memory broker-owner capability held ONLY by
 * the launching process or warm daemon (never placed in any env var).
 */
export type SigningBrokerRequest =
  | {
      readonly op: 'ping';
    }
  | {
      readonly op: 'register';
      readonly adminToken?: string;
      readonly input: RegisterSessionIdentityInput;
    }
  | {
      readonly op: 'sign';
      readonly payload: string;
      readonly expectedSessionId?: string;
      readonly mode?: SigningMode;
    }
  | {
      readonly op: 'whoami';
    }
  | {
      readonly op: 'revoke';
      readonly adminToken?: string;
      readonly sessionId?: string;
    }
  | {
      readonly op: 'getIdentity';
      readonly adminToken?: string;
      readonly sessionId: string;
    }
  | {
      readonly op: 'lookupByPubkey';
      readonly adminToken?: string;
      readonly pubkeyHex: string;
    }
  | {
      readonly op: 'listIdentities';
      readonly adminToken?: string;
    }
  | {
      readonly op: 'watchRoot';
      readonly adminToken: string;
      readonly pid: number;
      readonly startTime: string;
    }
  | {
      readonly op: 'shutdown';
      readonly adminToken: string;
    };

/**
 * Wire response returned over the signing broker's Unix domain socket.
 */
export type SigningBrokerResponse =
  | { readonly ok: true; readonly op: 'ping'; readonly data: { readonly pong: true } }
  | { readonly ok: true; readonly op: 'register'; readonly data: ProvisionedSessionIdentity }
  | { readonly ok: true; readonly op: 'sign'; readonly data: SessionSignatureEnvelope }
  | { readonly ok: true; readonly op: 'whoami'; readonly data: SessionPublicIdentity }
  | { readonly ok: true; readonly op: 'revoke'; readonly data: SessionPublicIdentity }
  | { readonly ok: true; readonly op: 'getIdentity'; readonly data: SessionPublicIdentity | null }
  | {
      readonly ok: true;
      readonly op: 'lookupByPubkey';
      readonly data: SessionPublicIdentity | null;
    }
  | {
      readonly ok: true;
      readonly op: 'listIdentities';
      readonly data: readonly SessionPublicIdentity[];
    }
  | { readonly ok: true; readonly op: 'watchRoot'; readonly data: { readonly watching: true } }
  | { readonly ok: true; readonly op: 'shutdown'; readonly data: { readonly closing: true } }
  | {
      readonly ok: false;
      readonly code: SigningBrokerErrorCode;
      readonly message: string;
    };
