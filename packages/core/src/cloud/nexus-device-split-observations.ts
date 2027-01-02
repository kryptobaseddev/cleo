/**
 * Server observations of the new device: issuance time, E2 and reconciliation.
 *
 * Part of the pure, inert split model: see `nexus-device-split.ts`, which
 * re-exports the public surface. This file reads no file, opens no socket
 * and reads no clock.
 *
 * @task T16823
 * @task T14975
 */

import type {
  NexusDeviceSplitKeyFingerprints,
  NexusDeviceSplitRefusalCode,
} from '@cleocode/contracts/nexus-device-split.js';
import type {
  NexusDeviceSplitLimits,
  NexusDeviceSplitPlain,
  NexusDeviceSplitWhoami,
} from './nexus-device-split-types.js';
import {
  canonicalUuid,
  isObject,
  nexusDeviceSplitKeyFingerprint,
  sameFingerprints,
  sameScopes,
  staleness,
  timeOf,
} from './nexus-device-split-validation.js';

/** The injected time and limits of one transition. */
export interface Context {
  readonly now: number;
  readonly limits: NexusDeviceSplitLimits;
}

/**
 * Why a server-issued credential cannot belong to this attempt's enrolment:
 * it has no issuance time, or one further from the local send and receipt
 * than two clocks can differ.
 */
export function issuanceProblem(
  p: NexusDeviceSplitPlain,
  createdAt: unknown,
  ctx: Context,
): NexusDeviceSplitRefusalCode | null {
  const issued = timeOf(createdAt);
  if (issued === null) return 'server-time-missing';
  const firstSent = timeOf(p.timestamps.firstSentAt);
  const skew = ctx.limits.serverClockSkewToleranceMs;
  if (firstSent === null || issued < firstSent - skew || issued > ctx.now + skew) {
    return 'time-regression';
  }
  return null;
}

/**
 * The wire adapter for the device E2 returns: its two RAW public keys
 * (`signingPublicKey`, `encryptionPublicKey`, flat, base64), each decoded
 * strictly and turned into the fingerprint form the rest of the model
 * compares. Nothing else of the device is read here.
 *
 * @param device - The `device` of a whoami answer.
 * @returns The two fingerprints, or `null` when either key is missing or is not a canonical 32-byte key.
 */
export function nexusDeviceSplitWhoamiKeyFingerprints(
  device: NexusDeviceSplitWhoami['device'] | Readonly<Record<string, unknown>>,
): NexusDeviceSplitKeyFingerprints | null {
  const raw: unknown = device;
  if (!isObject(raw)) return null;
  const signing = raw['signingPublicKey'];
  const encryption = raw['encryptionPublicKey'];
  if (typeof signing !== 'string' || typeof encryption !== 'string') return null;
  const fingerprints = {
    signing: nexusDeviceSplitKeyFingerprint(signing),
    encryption: nexusDeviceSplitKeyFingerprint(encryption),
  };
  return fingerprints.signing === null || fingerprints.encryption === null
    ? null
    : { signing: fingerprints.signing, encryption: fingerprints.encryption };
}

/**
 * Why an E2 answer does not verify the record's new credential, or `null`.
 * It must come from a call made by that device credential (a session caller
 * has no credential id), be fresh, carry the server's time, and name the
 * same account, the exact credential id with its issuance time, profile and
 * scopes, and the calling device: active, `current`, with the same id and the
 * same two PUBLIC keys this home holds. The keys compared are the raw ones
 * E2 returns under the new credential's own authentication, passed through
 * {@link nexusDeviceSplitWhoamiKeyFingerprints}; nothing obtained with the
 * copied credential is used here.
 */
export function whoamiProblem(
  p: NexusDeviceSplitPlain,
  whoami: unknown,
  ctx: Context,
): NexusDeviceSplitRefusalCode | null {
  const held = p.newCredential;
  if (held === null) return 'state-forbids';
  if (!isObject(whoami) || whoami['source'] !== 'whoami-new-credential') {
    return 'verification-mismatch';
  }
  const serverTime = timeOf(whoami['serverTime']);
  if (serverTime === null) return 'server-time-missing';
  const stale = staleness(whoami['observedAt'], ctx.now, ctx.limits.whoamiMaxAgeMs);
  if (stale !== null) return stale;
  // Both are the server's clock: it cannot answer for a credential before issuing it.
  const issued = timeOf(held.createdAt);
  if (issued === null || serverTime < issued) return 'time-regression';
  const credential = whoami['credential'];
  const user = whoami['user'];
  const device = whoami['device'];
  const matches =
    isObject(credential) &&
    credential['kind'] === 'device' &&
    canonicalUuid(credential['credentialId']) === held.credentialId &&
    timeOf(credential['createdAt']) === issued &&
    credential['profile'] === held.profile &&
    sameScopes(credential['scopes'], held.scopes) &&
    isObject(user) &&
    user['id'] === p.userId &&
    isObject(device) &&
    canonicalUuid(device['deviceId']) === p.newDeviceId &&
    device['state'] === 'active' &&
    device['current'] === true &&
    device['profile'] === held.profile &&
    sameFingerprints(nexusDeviceSplitWhoamiKeyFingerprints(device), p.newKeyFingerprints);
  return matches ? null : 'verification-mismatch';
}

/**
 * Why a reconciliation does not establish the NEW device on the server, or
 * `null`. The key fingerprints compared here come from the explicit,
 * session-authenticated detail read (`GET /v1/devices/:deviceId`) on one
 * side and from the keys this home holds on the other; the E2 half is
 * checked by {@link whoamiProblem}. It needs the device's
 * id, key fingerprints, an active state, and a current credential
 * with the very issuance time, profile and scopes of the one held; plus a
 * fresh E2 by that credential.
 */
export function reconciliationProblem(
  p: NexusDeviceSplitPlain,
  reconciliation: unknown,
  ctx: Context,
): NexusDeviceSplitRefusalCode | null {
  const held = p.newCredential;
  if (held === null) return 'state-forbids';
  const facts = isObject(reconciliation) ? reconciliation : {};
  const device = facts['newDevice'];
  if (
    facts['source'] !== 'session-device-detail' ||
    !isObject(device) ||
    !isObject(facts['whoami'])
  ) {
    return 'reconciliation-required';
  }
  const stale = staleness(facts['observedAt'], ctx.now, ctx.limits.reconciliationMaxAgeMs);
  if (stale !== null) return stale;
  const access = device['access'];
  const signedInAt = isObject(access) ? timeOf(access['signedInAt']) : null;
  if (
    canonicalUuid(device['deviceId']) !== p.newDeviceId ||
    device['state'] !== 'active' ||
    !sameFingerprints(device['keys'], p.newKeyFingerprints) ||
    !isObject(access) ||
    signedInAt === null ||
    signedInAt !== timeOf(held.createdAt) ||
    access['profile'] !== held.profile ||
    !sameScopes(access['scopes'], held.scopes)
  ) {
    return 'reconciliation-mismatch';
  }
  const whoami = whoamiProblem(p, facts['whoami'], ctx);
  return whoami === 'verification-mismatch' ? 'reconciliation-mismatch' : whoami;
}
