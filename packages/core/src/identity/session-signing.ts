/**
 * Session-scoped signing helpers and spawn-time broker provisioning (T15383).
 *
 * Bridges the orchestrator/harness spawn path and the {@link SigningBroker}:
 *
 * - {@link sanitizeChildSigningEnv}: removes every signing-secret variable
 *   (`CLEO_SIGNING_ADMIN_TOKEN`, `CLEO_SIGNING_TOKEN`,
 *   `CLEO_SIGNING_BOOTSTRAP_TOKEN`) from an environment map.
 * - {@link mergeSanitizedChildSigningEnv}: builds a child process environment
 *   by scrubbing all parent signing secrets BEFORE applying the child's own
 *   overrides — guarantees a child NEVER inherits a parent or admin token even
 *   when no broker is running or registration returns `null`.
 * - {@link provisionSpawnSigningIdentity}: uses the orchestrator's
 *   `CLEO_SIGNING_ADMIN_TOKEN` to mint a fresh in-memory keypair and a
 *   single-use, short-lived `CLEO_SIGNING_BOOTSTRAP_TOKEN` on the broker, and
 *   returns ONLY `{ CLEO_SIGNING_BROKER_SOCKET, CLEO_SIGNING_BOOTSTRAP_TOKEN }`
 *   for direct process env injection (NEVER for JSON stdout, argv, or logs).
 * - {@link signPayloadForBoundSession}: signs a payload through the active
 *   broker client bound to the calling session (failing closed with
 *   `E_SIGNING_BROKER_REQUIRED` when absent).
 *
 * @module core/identity/session-signing
 * @task T15383
 */

import {
  type SessionPublicIdentity,
  type SessionSignatureEnvelope,
  SIGNING_ADMIN_TOKEN_ENV,
  SIGNING_BOOTSTRAP_TOKEN_ENV,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_SENSITIVE_ENV_KEYS,
  type SigningAgentRole,
} from '@cleocode/contracts/signing-identity.js';
import {
  resolveBrokerClientFromEnv,
  SigningBrokerClient,
  SigningBrokerError,
  type SignPayloadOptions,
} from './signing-broker.js';

const SENSITIVE_KEY_SET: ReadonlySet<string> = new Set(SIGNING_SENSITIVE_ENV_KEYS);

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
  /** Optional override for the single-use bootstrap token TTL in ms. */
  readonly bootstrapTtlMs?: number;
  /** Optional override for the exchanged session token TTL in ms. */
  readonly sessionTokenTtlMs?: number;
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
   * `CLEO_SIGNING_BROKER_SOCKET` and the child's own single-use
   * `CLEO_SIGNING_BOOTSTRAP_TOKEN`. Never includes `CLEO_SIGNING_ADMIN_TOKEN`,
   * and MUST NOT be serialized into CLI JSON output, argv, or logs.
   */
  readonly env: Readonly<Record<string, string>>;
  /** ISO-8601 UTC expiry timestamp of the single-use bootstrap token. */
  readonly bootstrapExpiresAt: string;
}

/**
 * Strip EVERY signing-secret variable (`CLEO_SIGNING_ADMIN_TOKEN`,
 * `CLEO_SIGNING_TOKEN`, `CLEO_SIGNING_BOOTSTRAP_TOKEN`) from an environment
 * map so a spawned worker or JSON output can NEVER inherit or leak a parent
 * or admin signing token.
 *
 * @param env - Candidate environment map.
 * @returns Copy of `env` with all signing secrets removed.
 * @task T15383
 */
export function sanitizeChildSigningEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SENSITIVE_KEY_SET.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Build a child process environment by stripping every parent signing secret
 * from `baseEnv` FIRST and then applying `childOverrides`.
 *
 * Explicit empty-string values for sensitive keys in `childOverrides` are
 * omitted rather than propagated as empty env vars.
 *
 * @param baseEnv - Parent process environment (typically `process.env`).
 * @param childOverrides - Explicit per-child env overrides (including only the child's own bootstrap token if freshly minted).
 * @returns Sanitized environment safe to pass to `child_process.spawn`.
 * @task T15383
 */
export function mergeSanitizedChildSigningEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  childOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const merged = sanitizeChildSigningEnv(baseEnv);
  if (!childOverrides) return merged;
  for (const [key, value] of Object.entries(childOverrides)) {
    if (value === undefined) continue;
    if (SENSITIVE_KEY_SET.has(key) && value === '') {
      delete merged[key];
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Register a spawned agent session with the active signing broker and return
 * the child-safe environment variables (`CLEO_SIGNING_BROKER_SOCKET` and the
 * child's own single-use `CLEO_SIGNING_BOOTSTRAP_TOKEN`).
 *
 * Returns `null` when no signing broker is configured in the orchestrator's
 * environment (absent socket or admin token) or when the session is already
 * registered (`E_SIGNING_SESSION_EXISTS`). Callers MUST STILL scrub parent
 * signing secrets via {@link sanitizeChildSigningEnv} even when this returns
 * `null`.
 *
 * @param input - Spawned session identity and optional explicit broker config.
 * @returns Public identity + child signing env, or `null` when not provisioned.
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
      ...(input.bootstrapTtlMs !== undefined ? { bootstrapTtlMs: input.bootstrapTtlMs } : {}),
      ...(input.sessionTokenTtlMs !== undefined
        ? { sessionTokenTtlMs: input.sessionTokenTtlMs }
        : {}),
    });
    return {
      identity: provisioned.identity,
      env: {
        [SIGNING_BROKER_SOCKET_ENV]: socketPath,
        [SIGNING_BOOTSTRAP_TOKEN_ENV]: provisioned.bootstrapToken,
      },
      bootstrapExpiresAt: provisioned.bootstrapExpiresAt,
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
 * Fails closed with `E_SIGNING_BROKER_REQUIRED` when no signing broker is
 * configured — never falls back to the shared `.cleo/keys/cleo-identity.json`
 * project key.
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
    readonly env?: Record<string, string | undefined>;
  } = {},
): Promise<SessionSignatureEnvelope> {
  const client = options.client ?? resolveBrokerClientFromEnv(options.env);
  if (!client) {
    // @sync-invariant none:local-only fail-closed broker check is device-local IPC
    throw new SigningBrokerError(
      'E_SIGNING_BROKER_REQUIRED',
      'E_SIGNING_BROKER_REQUIRED: refusing to sign without an active signing broker; never falling back to the shared project key. Fix: start the signing broker (cleo orchestrate lead / warm daemon / startSigningBrokerServer) and authenticate this session via CLEO_SIGNING_BROKER_SOCKET and CLEO_SIGNING_BOOTSTRAP_TOKEN.',
    );
  }
  return client.sign(payload, {
    expectedSessionId: options.expectedSessionId,
    mode: options.mode,
  });
}
