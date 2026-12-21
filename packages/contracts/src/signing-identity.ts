/**
 * Per-agent session signing identity and signing broker contracts (T15383).
 *
 * Types-only + const identifiers (arch gate 10 compliant). Every agent session
 * (owner, orchestrator, lead, worker, verifier) gets its own Ed25519 keypair
 * held inside a signing broker (never as an agent-readable private key file),
 * authenticated by an unforgeable per-session capability token minted at spawn.
 *
 * @module contracts/signing-identity
 * @task T15383
 */

/**
 * Environment variable holding the Unix domain socket path of the active
 * signing broker. Passed to spawned agents alongside their own session token.
 */
export const SIGNING_BROKER_SOCKET_ENV = 'CLEO_SIGNING_BROKER_SOCKET' as const;

/**
 * Environment variable holding the per-session capability token minted by the
 * signing broker for the current agent session. Never shared across sessions.
 */
export const SIGNING_TOKEN_ENV = 'CLEO_SIGNING_TOKEN' as const;

/**
 * Environment variable holding the orchestrator/harness admin capability token
 * used to register or revoke agent sessions on the signing broker.
 *
 * MUST NEVER be forwarded into a spawned worker's environment.
 */
export const SIGNING_ADMIN_TOKEN_ENV = 'CLEO_SIGNING_ADMIN_TOKEN' as const;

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
 * - `'raw'`: signs raw UTF-8 `payload` bytes (used by legacy JSONL audit lines
 *   whose canonical JSON body already contains `sessionId`).
 */
export type SigningMode = 'session-bound' | 'raw';

/**
 * Public-only metadata for a registered per-session signing identity.
 *
 * Safe to expose to verifiers, audit logs, and any agent process — carries
 * ZERO private key material and ZERO capability tokens.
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
}

/**
 * Result returned once to the orchestrator/harness when registering a new
 * agent session with the signing broker.
 */
export interface ProvisionedSessionIdentity {
  /** Public identity record stored in the broker's registry. */
  readonly identity: SessionPublicIdentity;
  /**
   * Single-session 256-bit capability token (64 lowercase hex chars).
   * Forward ONLY to the spawned session that owns `identity.sessionId`.
   */
  readonly sessionToken: string;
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
 * Registration input supplied by the orchestrator or harness at spawn time.
 */
export interface RegisterSessionIdentityInput {
  /** Unique CLEO session ID being provisioned. */
  readonly sessionId: string;
  /** Agent handle / identifier for the session. */
  readonly agentId: string;
  /** Authenticated role of the session. */
  readonly role: SigningAgentRole;
  /** Launching parent session ID, or `null` for root sessions. */
  readonly parentSessionId?: string | null;
  /** Project root path associated with this session. */
  readonly projectRoot?: string | null;
}

/**
 * Typed error codes emitted by the signing broker and key-permission checks.
 */
export type SigningBrokerErrorCode =
  | 'E_SIGNING_UNAUTHORIZED'
  | 'E_SIGNING_ADMIN_REQUIRED'
  | 'E_SIGNING_SESSION_MISMATCH'
  | 'E_SIGNING_SESSION_EXISTS'
  | 'E_SIGNING_SESSION_NOT_FOUND'
  | 'E_SIGNING_SESSION_REVOKED'
  | 'E_SIGNING_BAD_REQUEST'
  | 'E_KEY_PERMISSIONS_UNSAFE'
  | 'E_KEY_SYMLINK_REFUSED';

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
 */
export type SigningBrokerRequest =
  | {
      readonly op: 'ping';
    }
  | {
      readonly op: 'register';
      readonly adminToken: string;
      readonly input: RegisterSessionIdentityInput;
    }
  | {
      readonly op: 'sign';
      readonly token: string;
      readonly payload: string;
      readonly expectedSessionId?: string;
      readonly mode?: SigningMode;
    }
  | {
      readonly op: 'whoami';
      readonly token: string;
    }
  | {
      readonly op: 'revoke';
      readonly token: string;
      readonly sessionId?: string;
    }
  | {
      readonly op: 'getIdentity';
      readonly sessionId: string;
    }
  | {
      readonly op: 'lookupByPubkey';
      readonly pubkeyHex: string;
    }
  | {
      readonly op: 'listIdentities';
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
  | {
      readonly ok: false;
      readonly code: SigningBrokerErrorCode;
      readonly message: string;
    };
