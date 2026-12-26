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
 * ## Silent link and Nexus presence (T15015, owner D11271/D11275)
 *
 * {@link ensureAgentMbxLinked} repairs a signed-in host whose AgentMBX was
 * never linked (a sign-in from before T14917): it runs on `cleo login`,
 * `cleo doctor --fix` and, at most once an hour (`AGENTMBX_LINK_REFRESH_INTERVAL_MS` in `agentmbx-link-refresh.ts`),
 * in a detached child of any `cleo` call (`agentmbx-link-refresh.ts`). It
 * does two steps, each skipped when already done:
 *
 * 1. Account: the assertion link above, when `cloud.account` of
 *    `agentmbx status --json --schema mbx.status/v2` is null. agentmbx-cloud
 *    trusts only the production Nexus key set, so this step is skipped with
 *    a reason on any other origin (staging trial, agentmbx-lead mbx
 *    01MA2XTGQMZZT3WHP1CQGFVNPP).
 * 2. Presence: when `agentmbx nexus status --json` is not linked to this
 *    origin, a host enrolment is created on the **Nexus API origin**
 *    (`POST {@link NEXUS_HOST_ENROLMENTS_PATH}` with the device credential,
 *    body `{host_name, platform, ed25519_pub, x25519_pub}`; the server
 *    defaults `project_ids` to the org relay slug), then
 *    `agentmbx nexus link --enrolment <id> --api-url <origin>` runs with the
 *    API origin only (e.g. `https://api.cleocode.dev`,
 *    `https://api.staging.cleocode.dev`). This enrolment host was agreed with
 *    agentmbx-lead (mbx 01MA1AAVTXJH5ZJT20JF68A1P5, agentmbx T827). A Nexus
 *    that answers 404 or 405 does not accept device-credential enrolments
 *    yet (`route not found`): the step is skipped with a warning until it is
 *    deployed. A 404 `organization not found` (no personal organization) is a
 *    failure. A 409 `host-already-enrolled` names the existing enrolment in
 *    `details.enrolmentId`, and the host links to it, so a link that failed
 *    after its enrolment, or a host a session enrolled, recovers next run.
 *
 * Every skipped or failed step carries its reason and the repair
 * {@link AGENTMBX_LINK_FIX}, and the last attempt's reasons are recorded under
 * the CLEO home; `cleo cloud status` and `cleo doctor` show both
 * (`agentmbx-link-status.ts`, a light module the doctor report can load).
 *
 * @task T14917
 * @task T15015
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { NexusAgentMbxLinkResult, NexusAgentMbxPresenceResult } from '@cleocode/contracts';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { z } from 'zod';
import {
  linkAgentMbxFromCleo,
  linkAgentMbxNexus,
  type MbxRunner,
  readAgentMbxAccountState,
  readAgentMbxHostJwk,
  readAgentMbxNexusStatus,
} from '../orchestrate/agentmbx.js';
import { getCleoHome } from '../paths.js';
import {
  AGENTMBX_LINK_FIX,
  AGENTMBX_LINK_LAST_FILE,
  type AgentMbxLastAttempt,
} from './agentmbx-link-status.js';
import { type FetchLike, Http, NexusError } from './http.js';
import { NexusAccountError, resolveNexusApiUrl } from './nexus-auth.js';
import { isNexusDeviceEnabled } from './nexus-device.js';
import { ensureNexusDeviceCredential, type NexusDeviceFlowOptions } from './nexus-enrol.js';

/** The Nexus endpoint that issues a device assertion for another audience. */
export const NEXUS_IDENTITY_ASSERTION_PATH = '/v1/devices/self/identity-assertion';

/** The only audience CLEO asks for: AgentMBX's cloud. */
export const AGENTMBX_CLOUD_AUDIENCE = 'agentmbx-cloud';

/** Timeout of the assertion request. */
export const NEXUS_IDENTITY_ASSERTION_TIMEOUT_MS = 15_000;

/** The Nexus endpoint that creates a host enrolment with the device credential (T15015). */
export const NEXUS_HOST_ENROLMENTS_PATH = '/v1/host/enrolments';

/** Options for {@link linkAgentMbxAfterLogin} and {@link ensureAgentMbxLinked}. */
export interface NexusAgentMbxLinkOptions extends NexusDeviceFlowOptions {
  /** The agentmbx process runner (tests). */
  runner?: MbxRunner;
  /** Timeout of each Nexus request; default {@link NEXUS_IDENTITY_ASSERTION_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * Origins whose assertions agentmbx-cloud accepts; default the production
   * Nexus only ({@link NEXUS_DEFAULT_API_URL}). Elsewhere the account step is skipped.
   */
  assertionOrigins?: readonly string[];
  /** The `platform` sent with a host enrolment; default `process.platform`. */
  platform?: string;
  /** Where {@link ensureAgentMbxLinked} records its last attempt; default `<cleoHome>/agentmbx-link-last.json`. */
  lastAttemptFile?: string;
}

/** The part of the assertion answer the client reads: one compact JWS. */
const assertionAnswerSchema = z.looseObject({
  assertion: z
    .string()
    .max(8192)
    .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
});

/** The part of the host-enrolment answer the client reads: the enrolment id. */
const enrolmentAnswerSchema = z
  .looseObject({
    enrolment_id: z.string().min(1).max(128).optional(),
    id: z.string().min(1).max(128).optional(),
  })
  .refine((a) => a.enrolment_id !== undefined || a.id !== undefined, 'no enrolment id');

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

/** A fetch with the request timeout applied. */
function timedFetch(opts: NexusAgentMbxLinkOptions): FetchLike {
  const base: FetchLike =
    opts.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? NEXUS_IDENTITY_ASSERTION_TIMEOUT_MS;
  return (input, init) => base(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/** The device bearer for the origin, or `null` when not signed in there. */
async function deviceBearer(
  opts: NexusAgentMbxLinkOptions,
  apiUrl: string,
): Promise<string | null> {
  try {
    const handle = await ensureNexusDeviceCredential({ ...opts, apiUrl });
    return handle.device.currentBearer();
  } catch (err) {
    if (err instanceof NexusAccountError && err.code === 'E_NEXUS_NOT_SIGNED_IN') return null;
    throw err;
  }
}

/** The account step: assertion from Nexus, handed to `agentmbx login --from-cleo`. */
async function linkAccount(
  opts: NexusAgentMbxLinkOptions,
  apiUrl: string,
  bearer: string,
): Promise<NexusAgentMbxLinkResult> {
  const origins = opts.assertionOrigins ?? [NEXUS_DEFAULT_API_URL];
  if (!origins.includes(apiUrl)) {
    return outcome(
      'skipped',
      `agentmbx-cloud accepts assertions from the production Cleo Nexus (${NEXUS_DEFAULT_API_URL}) only, not ${apiUrl}`,
    );
  }
  const jwk = await readAgentMbxHostJwk(opts.runner);
  if (!jwk.ok) return outcome('skipped', jwk.warning);
  let assertion: string;
  try {
    const http = new Http({
      baseUrl: apiUrl,
      token: bearer,
      fetch: timedFetch(opts),
      maxAttempts: 1,
    });
    const answer = await http.request(
      'POST',
      NEXUS_IDENTITY_ASSERTION_PATH,
      assertionAnswerSchema,
      {
        audience: AGENTMBX_CLOUD_AUDIENCE,
        host_jwk: jwk.value,
      },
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
}

/**
 * The enrolment id of a 409 `host-already-enrolled` answer: Nexus refuses a
 * second enrolment of a key already active or pending in the organization and
 * names the existing one in `details.enrolmentId`.
 */
function alreadyEnrolledId(err: unknown): string | null {
  if (!(err instanceof NexusError) || err.status !== 409) return null;
  const d = err.details;
  if (d?.['reason'] !== 'host-already-enrolled') return null;
  const id = d['enrolmentId'];
  return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : null;
}

/** Standard padded base64 of a base64url key, as the enrolment grant carries it. */
function standardBase64(b64url: string): string {
  return Buffer.from(b64url, 'base64url').toString('base64');
}

/** A presence result. */
function presenceOf(
  state: NexusAgentMbxPresenceResult['state'],
  reason: string | null,
  enrolmentId: string | null = null,
): NexusAgentMbxPresenceResult {
  return { state, reason, enrolmentId };
}

/**
 * The presence step: a Nexus host enrolment made with the device credential,
 * then `agentmbx nexus link`. Skipped when presence already goes to this origin.
 */
async function linkPresence(
  opts: NexusAgentMbxLinkOptions,
  apiUrl: string,
  bearer: string,
): Promise<NexusAgentMbxPresenceResult> {
  const status = await readAgentMbxNexusStatus(opts.runner);
  if (!status.ok) return presenceOf('skipped', status.warning);
  const s = status.value;
  if (s.linked && s.apiUrl === apiUrl) return presenceOf('linked', null, s.enrolmentId);
  let enrolmentId: string;
  try {
    const http = new Http({
      baseUrl: apiUrl,
      token: bearer,
      fetch: timedFetch(opts),
      maxAttempts: 1,
    });
    const answer = await http.request('POST', NEXUS_HOST_ENROLMENTS_PATH, enrolmentAnswerSchema, {
      host_name: s.hostName,
      platform: opts.platform ?? process.platform,
      ed25519_pub: standardBase64(s.ed25519Pub),
      x25519_pub: standardBase64(s.x25519Pub),
    });
    enrolmentId = answer.enrolment_id ?? answer.id ?? '';
  } catch (err) {
    const existing = alreadyEnrolledId(err);
    if (existing !== null) {
      // Enrolled earlier (a session, or a run whose link step failed): link to it.
      enrolmentId = existing;
    } else if (
      err instanceof NexusError &&
      err.status === 404 &&
      err.serverMessage === 'organization not found'
    ) {
      return presenceOf(
        'failed',
        `your Cleo Nexus account has no personal organization to enrol this host into (${describeNexusFailure(err)})`,
      );
    } else if (err instanceof NexusError && (err.status === 404 || err.status === 405)) {
      return presenceOf(
        'skipped',
        `Cleo Nexus at ${apiUrl} does not accept device-credential host enrolments yet`,
      );
    } else {
      return presenceOf(
        'failed',
        `Cleo Nexus refused the host enrolment (${describeNexusFailure(err)})`,
      );
    }
  }
  const linked = await linkAgentMbxNexus(enrolmentId, apiUrl, opts.runner);
  return linked.ok ? presenceOf('linked', null, enrolmentId) : presenceOf('failed', linked.warning);
}

/**
 * Link this host's AgentMBX to the Cleo Nexus account just signed in (the
 * account step only; {@link ensureAgentMbxLinked} adds presence).
 *
 * @param opts - API URL, device store and test overrides (fetch, runner).
 * @returns `linked`, `skipped` (no agentmbx, device credentials off, a Nexus
 *   without the assertion endpoint, a non-production origin) or `failed`
 *   with the reason; never throws.
 */
export async function linkAgentMbxAfterLogin(
  opts: NexusAgentMbxLinkOptions = {},
): Promise<NexusAgentMbxLinkResult> {
  try {
    if (!isNexusDeviceEnabled()) {
      return outcome('skipped', 'device credentials are off (CLEO_NEXUS_DEVICE=0)');
    }
    const apiUrl = resolveNexusApiUrl(opts.apiUrl);
    const bearer = await deviceBearer(opts, apiUrl);
    if (bearer === null) return outcome('skipped', `not signed in to Cleo Nexus at ${apiUrl}`);
    return await linkAccount(opts, apiUrl, bearer);
  } catch (err) {
    return outcome('failed', describeNexusFailure(err));
  }
}

/**
 * Record why this attempt did not link, for `cleo doctor` and
 * `cleo cloud status` ({@link readAgentMbxLastAttempt}). Best effort.
 */
function recordLastAttempt(opts: NexusAgentMbxLinkOptions, r: NexusAgentMbxLinkResult): void {
  try {
    const file = opts.lastAttemptFile ?? join(getCleoHome(), AGENTMBX_LINK_LAST_FILE);
    mkdirSync(dirname(file), { recursive: true });
    const record: AgentMbxLastAttempt = {
      at: new Date().toISOString(),
      account: r.state === 'linked' ? null : r.reason,
      presence: r.presence && r.presence.state !== 'linked' ? r.presence.reason : null,
    };
    writeFileSync(file, `${JSON.stringify(record)}\n`);
  } catch {
    // A record that cannot be written only loses the doctor's detail.
  }
}

/**
 * Make a signed-in host's AgentMBX linked: the account step when
 * `cloud.account` is not set, then the Nexus presence step when presence does
 * not go to this origin. Idempotent; each step already done is reported
 * `linked` without a request. Runs on `cleo login`, `cleo doctor --fix` and
 * the background refresh of a `cleo` call; no owner command, no browser.
 *
 * @param opts - API URL, device store and test overrides (fetch, runner).
 * @returns The account outcome with `presence` (when tried) and `fix` (when a
 *   step was skipped or failed); never throws.
 * @task T15015
 */
export async function ensureAgentMbxLinked(
  opts: NexusAgentMbxLinkOptions = {},
): Promise<NexusAgentMbxLinkResult> {
  const withFix = (r: NexusAgentMbxLinkResult): NexusAgentMbxLinkResult => {
    const done =
      r.state === 'linked' && (r.presence === undefined || r.presence.state === 'linked');
    recordLastAttempt(opts, r);
    return done ? r : { ...r, fix: AGENTMBX_LINK_FIX };
  };
  try {
    if (!isNexusDeviceEnabled()) {
      return withFix(outcome('skipped', 'device credentials are off (CLEO_NEXUS_DEVICE=0)'));
    }
    const account = await readAgentMbxAccountState(opts.runner);
    if (!account.ok && account.missing) return withFix(outcome('skipped', account.warning));
    const apiUrl = resolveNexusApiUrl(opts.apiUrl);
    const bearer = await deviceBearer(opts, apiUrl);
    if (bearer === null) {
      return withFix(outcome('skipped', `not signed in to Cleo Nexus at ${apiUrl}`));
    }
    // An unreadable account state (an older agentmbx) is tried, never assumed linked.
    const accountResult =
      account.ok && account.value === 'linked'
        ? outcome('linked', null)
        : await linkAccount(opts, apiUrl, bearer);
    const presence = await linkPresence(opts, apiUrl, bearer);
    return withFix({ ...accountResult, presence });
  } catch (err) {
    return withFix(outcome('failed', describeNexusFailure(err)));
  }
}
