/**
 * Session-scoped signing helpers and spawn-time broker provisioning (T15383).
 *
 * Bridges the orchestrator/harness spawn path and the {@link SigningBroker}:
 *
 * - {@link provisionSpawnSigningIdentity}: invoked by the orchestrator or
 *   harness when spawning a lead, worker, or verifier session. Uses the
 *   orchestrator's `CLEO_SIGNING_ADMIN_TOKEN` to mint a fresh keypair and a
 *   single-session `CLEO_SIGNING_TOKEN` on the broker, and returns ONLY the
 *   child's own `CLEO_SIGNING_BROKER_SOCKET` and `CLEO_SIGNING_TOKEN` env
 *   vars (never the admin token, never another session's token, never a
 *   private key).
 * - {@link sanitizeChildSigningEnv}: removes `CLEO_SIGNING_ADMIN_TOKEN` and
 *   any parent `CLEO_SIGNING_TOKEN` from a child process's environment before
 *   merging the child's own signing env.
 * - {@link signPayloadForBoundSession}: signs a payload through the active
 *   broker client bound to the calling session.
 *
 * @module core/identity/session-signing
 * @task T15383
 */

import {
  type SessionPublicIdentity,
  type SessionSignatureEnvelope,
  SIGNING_ADMIN_TOKEN_ENV,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_TOKEN_ENV,
  type SigningAgentRole,
} from '@cleocode/contracts/signing-identity.js';
import {
  resolveBrokerClientFromEnv,
  SigningBrokerClient,
  SigningBrokerError,
  type SignPayloadOptions,
} from './signing-broker.js';

/**
 * Input for {@link provisionSpawnSigningIdentity}.
 */
export interface ProvisionSpawnSigningInput {
  /** Spawned session's CLEO session ID. */
  readonly sessionId: string;
  /** Spawned session's agent identifier (e.g. `agent-t15383`). */
  readonly agentId: string;
  /** Authenticated role of the spawned session (`lead`, `worker`, `verifier`, etc.). */
  readonly role: SigningAgentRole;
  /** Launching parent session ID, or `null` for root sessions. */
  readonly parentSessionId?: string | null;
  /** Project root associated with the spawn. */
  readonly projectRoot?: string | null;
  /** Optional explicit broker socket path (defaults to `env[CLEO_SIGNING_BROKER_SOCKET]`). */
  readonly socketPath?: string;
  /** Optional explicit admin token (defaults to `env[CLEO_SIGNING_ADMIN_TOKEN]`). */
  readonly adminToken?: string;
  /** Environment map to read broker config from (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Result of {@link provisionSpawnSigningIdentity} when a signing broker is active.
 */
export interface ProvisionedSpawnSigningEnv {
  /** Public identity record registered on the broker (zero secrets). */
  readonly identity: SessionPublicIdentity;
  /**
   * Environment variables to inject into ONLY the spawned child process:
   * `CLEO_SIGNING_BROKER_SOCKET` and the child's own `CLEO_SIGNING_TOKEN`.
   * Never includes `CLEO_SIGNING_ADMIN_TOKEN`.
   */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Strip broker admin credentials and any parent session token from a child
 * environment map so a spawned worker can NEVER inherit the lead's or
 * orchestrator's signing authority.
 *
 * @param env - Candidate child environment map.
 * @returns Copy of `env` with admin and parent signing tokens removed.
 * @task T15383
 */
export function sanitizeChildSigningEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key === SIGNING_ADMIN_TOKEN_ENV || key === SIGNING_TOKEN_ENV) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Register a spawned agent session with the active signing broker and return
 * the child-safe environment variables (`CLEO_SIGNING_BROKER_SOCKET` and the
 * child's own `CLEO_SIGNING_TOKEN`).
 *
 * Returns `null` when no signing broker is configured in the orchestrator's
 * environment (absent socket or admin token). If the session is already
 * registered (e.g. a reused spawn session), returns `null` without re-minting
 * or exposing another caller's token.
 *
 * @param input - Spawned session identity and optional explicit broker config.
 * @returns Public identity + child signing env, or `null` when no broker is configured.
 * @task T15383
 */
export async function provisionSpawnSigningIdentity(
  input: ProvisionSpawnSigningInput,
): Promise<ProvisionedSpawnSigningEnv | null> {
  const env = input.env ?? process.env;
  const socketPath = input.socketPath ?? env[SIGNING_BROKER_SOCKET_ENV];
  const adminToken = input.adminToken ?? env[SIGNING_ADMIN_TOKEN_ENV];
  if (!socketPath || !adminToken) {
    return null;
  }

  const client = new SigningBrokerClient({ socketPath });
  try {
    const provisioned = await client.registerSession(adminToken, {
      sessionId: input.sessionId,
      agentId: input.agentId,
      role: input.role,
      parentSessionId: input.parentSessionId ?? null,
      projectRoot: input.projectRoot ?? null,
    });
    return {
      identity: provisioned.identity,
      env: {
        [SIGNING_BROKER_SOCKET_ENV]: socketPath,
        [SIGNING_TOKEN_ENV]: provisioned.sessionToken,
      },
    };
  } catch (err) {
    if (err instanceof SigningBrokerError && err.code === 'E_SIGNING_SESSION_EXISTS') {
      return null;
    }
    throw err;
  }
}

/**
 * Sign `payload` for the currently bound session through the signing broker.
 *
 * Uses `client` when explicitly provided, otherwise resolves the broker client
 * from `CLEO_SIGNING_BROKER_SOCKET` and `CLEO_SIGNING_TOKEN`. Throws
 * {@link SigningBrokerError} (`E_SIGNING_UNAUTHORIZED`) when no broker session
 * token is available.
 *
 * @param payload - Payload string to sign.
 * @param options - Optional client, env override, expectedSessionId, and mode.
 * @returns Session-attributed Ed25519 signature envelope.
 * @task T15383
 */
export async function signPayloadForBoundSession(
  payload: string,
  options: SignPayloadOptions & {
    readonly client?: SigningBrokerClient;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<SessionSignatureEnvelope> {
  const client = options.client ?? resolveBrokerClientFromEnv(options.env);
  if (!client) {
    // @sync-invariant none:local-only broker session authentication is device-local IPC
    throw new SigningBrokerError(
      'E_SIGNING_UNAUTHORIZED',
      'E_SIGNING_UNAUTHORIZED: no active signing broker session token in environment.',
    );
  }
  return client.sign(payload, {
    expectedSessionId: options.expectedSessionId,
    mode: options.mode,
  });
}
