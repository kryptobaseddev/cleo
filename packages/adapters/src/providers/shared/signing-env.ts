/**
 * Child-process signing-token hygiene for every provider spawn adapter (T15383).
 *
 * Strips EVERY parent signing secret (`CLEO_SIGNING_ADMIN_TOKEN`,
 * `CLEO_SIGNING_TOKEN`, `CLEO_SIGNING_BOOTSTRAP_TOKEN`) from `baseEnv` BEFORE
 * applying explicit per-child overrides so a spawned agent NEVER inherits its
 * parent's or orchestrator's signing authority — even when `childOverrides` is
 * empty or omits signing variables.
 *
 * @module adapters/providers/shared/signing-env
 * @task T15383
 */

import { SIGNING_SENSITIVE_ENV_KEYS } from '@cleocode/contracts/signing-identity.js';

const SENSITIVE_SIGNING_KEYS: ReadonlySet<string> = new Set(SIGNING_SENSITIVE_ENV_KEYS);

/**
 * Return a copy of `env` with every signing secret variable removed.
 *
 * @param env - Candidate environment map.
 * @returns Sanitized environment map with zero signing secrets.
 * @task T15383
 */
export function stripSigningSecrets(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SENSITIVE_SIGNING_KEYS.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Merge a parent process environment with explicit per-child overrides while
 * guaranteeing that NO parent signing secret (`CLEO_SIGNING_ADMIN_TOKEN`,
 * `CLEO_SIGNING_TOKEN`, `CLEO_SIGNING_BOOTSTRAP_TOKEN`) is inherited by the
 * child.
 *
 * Empty-string values for sensitive keys in `childOverrides` are explicitly
 * dropped rather than exported.
 *
 * @param baseEnv - Parent environment (typically `process.env`).
 * @param childOverrides - Explicit per-child overrides (containing at most the child's own freshly minted bootstrap token).
 * @returns Sanitized child environment safe to pass to `child_process.spawn`.
 * @task T15383
 */
export function mergeSanitizedChildEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  childOverrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const merged = stripSigningSecrets(baseEnv);
  if (!childOverrides) return merged;
  for (const [key, value] of Object.entries(childOverrides)) {
    if (value === undefined) continue;
    // T15383: never inject any bearer signing token into child environments;
    // identity is strictly process-tree-bound via CLEO_SIGNING_BROKER_SOCKET.
    if (SENSITIVE_SIGNING_KEYS.has(key)) {
      delete merged[key];
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

/** Signing-secret env var names that shells / terminals MUST unset for children. */
export const SIGNING_UNSET_ENV_KEYS: readonly string[] = SIGNING_SENSITIVE_ENV_KEYS;
