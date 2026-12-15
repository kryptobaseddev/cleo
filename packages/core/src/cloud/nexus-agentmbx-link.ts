/**
 * `cleo login` as the single AgentMBX sign-in (T14917; AgentMBX D048/T799).
 *
 * After a Cleo Nexus sign-in, {@link linkAgentMbxAfterLogin} links this
 * host's AgentMBX to the same account:
 *
 * 1. `agentmbx login --print-host-jwk` reads this host's AgentMBX public key.
 * 2. `POST {@link NEXUS_IDENTITY_ASSERTION_PATH}` with the device credential
 *    and `{ audience: "agentmbx-cloud", host_jwk }` asks Cleo Nexus for a
 *    short-lived EdDSA device assertion (compact JWS, `typ cleo-id+jwt`,
 *    `aud agentmbx-cloud`, `exp - iat <= 300 s`, `cnf.jkt` = the RFC 7638
 *    thumbprint of that key), verifiable offline against
 *    `/.well-known/nexus-identity-keys.json`.
 * 3. `agentmbx login --from-cleo` gets `{"assertion": "<jws>"}` on stdin,
 *    never in argv, and agentmbx-cloud verifies it.
 *
 * The opaque `cnx_d1_` device credential goes to Cleo Nexus only: the
 * AgentMBX child sees the assertion and nothing else, so agentmbx-cloud never
 * receives the credential. Nothing here throws, and a failure never fails
 * the sign-in: the result says what happened.
 *
 * @task T14917
 */

import type { NexusAgentMbxLinkResult } from '@cleocode/contracts';
import { z } from 'zod';
import {
  linkAgentMbxFromCleo,
  type MbxRunner,
  readAgentMbxHostJwk,
} from '../orchestrate/agentmbx.js';
import { type FetchLike, Http, NexusError } from './http.js';
import { resolveNexusApiUrl } from './nexus-auth.js';
import { isNexusDeviceEnabled } from './nexus-device.js';
import { ensureNexusDeviceCredential, type NexusDeviceFlowOptions } from './nexus-enrol.js';

/** The Nexus endpoint that issues a device assertion for another audience. */
export const NEXUS_IDENTITY_ASSERTION_PATH = '/v1/devices/self/identity-assertion';

/** The only audience CLEO asks for: AgentMBX's cloud. */
export const AGENTMBX_CLOUD_AUDIENCE = 'agentmbx-cloud';

/** Timeout of the assertion request. */
export const NEXUS_IDENTITY_ASSERTION_TIMEOUT_MS = 15_000;

/** Options for {@link linkAgentMbxAfterLogin}. */
export interface NexusAgentMbxLinkOptions extends NexusDeviceFlowOptions {
  /** The agentmbx process runner (tests). */
  runner?: MbxRunner;
  /** Timeout of the assertion request; default {@link NEXUS_IDENTITY_ASSERTION_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** The part of the assertion answer the client reads: one compact JWS. */
const assertionAnswerSchema = z.looseObject({
  assertion: z
    .string()
    .max(8192)
    .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
});

/** A result with no host id. */
function outcome(
  state: NexusAgentMbxLinkResult['state'],
  reason: string | null,
): NexusAgentMbxLinkResult {
  return { state, reason, hostId: null };
}

/** A Nexus failure as one line, never carrying the request's credential. */
function describeNexusFailure(err: unknown): string {
  if (err instanceof NexusError) {
    return err.code === 'E_NETWORK' ? 'no answer' : `HTTP ${err.status} ${err.code}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Link this host's AgentMBX to the Cleo Nexus account just signed in.
 *
 * @param opts - API URL, device store and test overrides (fetch, runner).
 * @returns `linked`, `skipped` (no agentmbx, device credentials off, a Nexus
 *   without the assertion endpoint) or `failed` with the reason; never throws.
 */
export async function linkAgentMbxAfterLogin(
  opts: NexusAgentMbxLinkOptions = {},
): Promise<NexusAgentMbxLinkResult> {
  try {
    if (!isNexusDeviceEnabled()) {
      return outcome('skipped', 'device credentials are off (CLEO_NEXUS_DEVICE=0)');
    }
    const jwk = await readAgentMbxHostJwk(opts.runner);
    if (!jwk.ok) return outcome('skipped', jwk.warning);

    const apiUrl = resolveNexusApiUrl(opts.apiUrl);
    const handle = await ensureNexusDeviceCredential({ ...opts, apiUrl });
    const bearer = handle.device.currentBearer();
    if (bearer === null) return outcome('skipped', `not signed in to Cleo Nexus at ${apiUrl}`);

    const base: FetchLike =
      opts.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
    const timeoutMs = opts.timeoutMs ?? NEXUS_IDENTITY_ASSERTION_TIMEOUT_MS;
    const timed: FetchLike = (input, init) =>
      base(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    let assertion: string;
    try {
      const http = new Http({ baseUrl: apiUrl, token: bearer, fetch: timed, maxAttempts: 1 });
      const answer = await http.request(
        'POST',
        NEXUS_IDENTITY_ASSERTION_PATH,
        assertionAnswerSchema,
        { audience: AGENTMBX_CLOUD_AUDIENCE, host_jwk: jwk.value },
      );
      assertion = answer.assertion;
    } catch (err) {
      if (err instanceof NexusError && err.status === 404) {
        return outcome('skipped', `Cleo Nexus at ${apiUrl} does not issue AgentMBX assertions yet`);
      }
      return outcome(
        'failed',
        `Cleo Nexus gave no AgentMBX assertion (${describeNexusFailure(err)})`,
      );
    }

    const linked = await linkAgentMbxFromCleo(assertion, opts.runner);
    return linked.ok
      ? { state: 'linked', reason: null, hostId: linked.hostId }
      : outcome('failed', linked.warning);
  } catch (err) {
    return outcome('failed', describeNexusFailure(err));
  }
}
