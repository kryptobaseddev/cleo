/**
 * Session-scoped signing helpers and spawn-time root process registration
 * (T15383).
 *
 * Bridges the orchestrator/harness spawn path and the {@link SigningBroker}
 * using OS process-tree identity binding — ZERO bearer tokens in env:
 *
 * - {@link sanitizeChildSigningEnv}: defensively removes any legacy bearer
 *   token env vars (`CLEO_SIGNING_ADMIN_TOKEN`, `CLEO_SIGNING_TOKEN`,
 *   `CLEO_SIGNING_BOOTSTRAP_TOKEN`) from an environment map.
 * - {@link mergeSanitizedChildSigningEnv}: builds a child process environment
 *   by scrubbing legacy signing-secret env vars FIRST and optionally injecting
 *   ONLY `CLEO_SIGNING_BROKER_SOCKET` (an address, never a secret).
 * - {@link registerSpawnSigningRoot}: registers a freshly spawned harness root
 *   process `(rootPid, rootStartTime)` on the active signing broker (using
 *   either the broker owner's in-memory `adminToken` OR peer-authenticated
 *   `lead`/`orchestrator` ancestry — zero tokens in env!).
 * - {@link signPayloadForBoundSession}: signs a payload through the active
 *   broker bound to the calling process tree (failing closed with
 *   `E_SIGNING_BROKER_REQUIRED` when no broker is reachable).
 *
 * @module core/identity/session-signing
 * @task T15383
 */

import {
  type SessionPublicIdentity,
  type SessionSignatureEnvelope,
  SIGNING_BROKER_SOCKET_ENV,
  SIGNING_SENSITIVE_ENV_KEYS,
  type SigningAgentRole,
} from '@cleocode/contracts/signing-identity.js';
import { type ProcessTreeReader, readProcessStartTimeForBroker } from './peer-credentials.js';
import {
  getInProcessSigningBroker,
  resolveBrokerClientFromEnv,
  SigningBrokerClient,
  SigningBrokerError,
  type SignPayloadOptions,
} from './signing-broker.js';

const SENSITIVE_KEY_SET: ReadonlySet<string> = new Set(SIGNING_SENSITIVE_ENV_KEYS);

/**
 * Input for {@link registerSpawnSigningRoot}.
 */
export interface RegisterSpawnSigningRootInput {
  /** Spawned session's CLEO session ID. */
  readonly sessionId: string;
  /** Spawned session's agent identifier (e.g. `agent-t15383`). */
  readonly agentId: string;
  /** Authenticated role of the spawned session (`lead`, `worker`, `verifier`, etc.). */
  readonly role: SigningAgentRole;
  /** OS PID of the launched harness root process. */
  readonly rootPid: number;
  /**
   * Optional pre-read canonical start time of `rootPid`. When omitted, read
   * via {@link readProcessStartTimeForBroker}.
   */
  readonly rootStartTime?: string | null;
  /** Launching parent session ID, or `null` for root sessions. */
  readonly parentSessionId?: string | null;
  /** Project root associated with the spawn. */
  readonly projectRoot?: string | null;
  /** Optional explicit broker socket path (defaults to env or in-process broker). */
  readonly socketPath?: string;
  /**
   * Optional in-memory broker-owner `adminToken` (ONLY for the launching lead
   * host or warm daemon; NEVER read from `process.env`).
   */
  readonly adminToken?: string;
  /** Optional custom process-tree reader (for deterministic tests). */
  readonly processTreeReader?: ProcessTreeReader;
  /** Environment map to read `CLEO_SIGNING_BROKER_SOCKET` from (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Result of {@link registerSpawnSigningRoot} when a signing broker is active.
 */
export interface RegisteredSpawnSigningRoot {
  /** Public identity record registered on the broker (zero secrets). */
  readonly identity: SessionPublicIdentity;
  /**
   * Child environment containing ONLY `CLEO_SIGNING_BROKER_SOCKET` (an
   * address, never a bearer token).
   */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Strip EVERY legacy signing-secret variable (`CLEO_SIGNING_ADMIN_TOKEN`,
 * `CLEO_SIGNING_TOKEN`, `CLEO_SIGNING_BOOTSTRAP_TOKEN`) from an environment
 * map so no spawned worker or JSON output can ever carry or inherit a bearer
 * token.
 *
 * @param env - Candidate environment map.
 * @returns Copy of `env` with all legacy signing-secret keys removed.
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
 * Build a child process environment by stripping every legacy signing-secret
 * variable from `baseEnv` FIRST and then applying `childOverrides`.
 *
 * Explicit empty-string values for sensitive keys in `childOverrides` are
 * omitted rather than propagated as empty env vars.
 *
 * @param baseEnv - Parent process environment (typically `process.env`).
 * @param childOverrides - Explicit per-child env overrides (at most `CLEO_SIGNING_BROKER_SOCKET`, zero bearer tokens).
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
    if (SENSITIVE_KEY_SET.has(key)) {
      delete merged[key];
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/**
 * Register a spawned agent's root OS process `(rootPid, rootStartTime)` with
 * the active signing broker.
 *
 * Returns `null` when no signing broker socket is active or when the session
 * or root process is already registered (`E_SIGNING_SESSION_EXISTS`). Never
 * reads or emits any bearer token in env.
 *
 * @param input - Spawned session + root process identity and optional explicit broker handle.
 * @returns Public identity + socket-address-only env, or `null` when not registered.
 * @task T15383
 */
export async function registerSpawnSigningRoot(
  input: RegisterSpawnSigningRootInput,
): Promise<RegisteredSpawnSigningRoot | null> {
  const env = input.env ?? process.env;
  const inProcess = getInProcessSigningBroker();
  const socketPath =
    input.socketPath ?? env[SIGNING_BROKER_SOCKET_ENV]?.trim() ?? inProcess?.socketPath;
  if (!socketPath) {
    return null;
  }
  const adminToken =
    input.adminToken ??
    (inProcess && inProcess.socketPath === socketPath ? inProcess.adminToken : undefined);

  const rootStartTime =
    input.rootStartTime ??
    (await readProcessStartTimeForBroker(input.rootPid, input.processTreeReader));
  if (!rootStartTime) {
    // @sync-invariant none:local-only refuse weak PID-only registration when start time is unreadable
    throw new SigningBrokerError(
      'E_SIGNING_PEER_MISMATCH',
      `E_SIGNING_PEER_MISMATCH: could not read canonical process start time for spawned root pid=${input.rootPid}; refusing to register weak PID-only identity.`,
    );
  }

  const client = new SigningBrokerClient({ socketPath, adminToken });
  const provisioned = await client.registerSession(
    {
      sessionId: input.sessionId,
      agentId: input.agentId,
      role: input.role,
      rootPid: input.rootPid,
      rootStartTime,
      parentSessionId: input.parentSessionId ?? null,
      projectRoot: input.projectRoot ?? null,
    },
    adminToken,
  );
  return {
    identity: provisioned.identity,
    env: {
      [SIGNING_BROKER_SOCKET_ENV]: socketPath,
    },
  };
}

/**
 * Sign `payload` for the currently bound process tree through the signing
 * broker.
 *
 * Fails closed with `E_SIGNING_BROKER_REQUIRED` when no signing broker socket
 * is configured — never falls back to the shared `.cleo/keys/cleo-identity.json`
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
      'E_SIGNING_BROKER_REQUIRED: refusing to sign without an active signing broker; never falling back to the shared project key. Fix: start the signing broker (cleo orchestrate lead / warm daemon / startSigningBrokerServer) and export CLEO_SIGNING_BROKER_SOCKET.',
    );
  }
  return client.sign(payload, {
    expectedSessionId: options.expectedSessionId,
    mode: options.mode,
  });
}
