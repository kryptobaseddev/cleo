/**
 * Input parsing, canonical forms, equality and freshness checks of the split model.
 *
 * Part of the pure, inert split model: see `nexus-device-split.ts`, which
 * re-exports the public surface. This file reads no file, opens no socket
 * and reads no clock.
 *
 * @task T16823
 * @task T14975
 */

import { createHash } from 'node:crypto';
import {
  NEXUS_DEVICE_SPLIT_KNOWN_SCOPES,
  NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES,
  NEXUS_DEVICE_SPLIT_STATES,
  type NexusDeviceSplitKeyFingerprints,
  type NexusDeviceSplitOldDeviceRequest,
  type NexusDeviceSplitRefusalCode,
  type NexusDeviceSplitServerContract,
  type NexusDeviceSplitState,
} from '@cleocode/contracts/nexus-device-split.js';
import type {
  NexusDeviceCurrentCredential,
  NexusDeviceEntry,
  NexusDeviceKeys,
} from './nexus-device.js';
import {
  NEXUS_DEVICE_SPLIT_LIMITS,
  type NexusDeviceSplitLimits,
  type NexusDeviceSplitOptions,
} from './nexus-device-split-types.js';

/**
 * An id as the server takes one: its `DeviceId` schema is this exact shape,
 * lowercase hex with no version or variant constraint. Account ids and
 * credential ids are UUIDs the server mints in the same form.
 */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An ISO 8601 time. */
export const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** The leaves the device store validates; repeated here so the store is not loaded. */
export const KEY = /^[A-Za-z0-9+/]{43}=$/;

/** A device credential token. */
export const CREDENTIAL = /^cnx_d1_[A-Za-z0-9_-]{43}$/;

/** A key fingerprint as the server prints it. */
export const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

/** A binding digest. */
export const BINDING = /^[0-9a-f]{64}$/;

/** Every `revokedReason` of a 401 `credential-revoked`. */
export const REVOKED_REASONS: readonly string[] = [
  'reenrolled',
  'rotated',
  'signed-out',
  'revoked',
];

/** The reasons that show a credential displaced by another enrolment or rotation. */
export const DISPLACED_REASONS: readonly string[] = ['reenrolled', 'rotated'];

/** 403 reasons that reject the enrol session itself. */
export const SESSION_REJECTED_403: readonly string[] = [
  'session-not-fresh',
  'device-flow-session-required',
  'session-required',
  'bearer-session-required',
];

/** The known scopes, as plain strings. */
export const KNOWN_SCOPES: readonly string[] = NEXUS_DEVICE_SPLIT_KNOWN_SCOPES;

/** The states, as plain strings. */
export const STATES: readonly string[] = NEXUS_DEVICE_SPLIT_STATES;

/** The server refusal codes, as plain strings. */
export const SERVER_REFUSALS: readonly string[] = NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES;

/** States in which the record must hold the new credential. */
export const HOLDS_CREDENTIAL: readonly NexusDeviceSplitState[] = [
  'issued',
  'issued-unverified',
  'verified',
  'installed',
  'purged',
];

/** States at or past `verified`. */
export const VERIFIED_STATES: readonly NexusDeviceSplitState[] = [
  'verified',
  'installed',
  'purged',
];

/** The fields of a device entry this model owns. */
export const ENTRY_KEYS: readonly string[] = [
  'deviceId',
  'createdAt',
  'keys',
  'current',
  'pending',
  'pendingSignOut',
  'pendingRevoke',
  'retired',
  'raceCandidate',
  'enrolIntent',
];

/** The fields of a credential, sorted. */
export const CREDENTIAL_KEYS = ['createdAt', 'credentialId', 'profile', 'scopes', 'token'];

/** The fields of the step times, sorted. */
export const TIMESTAMP_KEYS = [
  'firstSentAt',
  'heldAt',
  'installedAt',
  'issuedAt',
  'lastSentAt',
  'preparedAt',
  'purgedAt',
  'refusedAt',
  'sessionExpiredAt',
  'unverifiedAt',
  'updatedAt',
  'verifiedAt',
];

/** The fields of a sealed record, sorted. */
export const PLAIN_KEYS = [
  'attemptId',
  'binding',
  'copyEvidence',
  'displaced',
  'enrolSessionStartedAt',
  'newCredential',
  'newDeviceId',
  'newKeyFingerprints',
  'newKeys',
  'observedLocalDeviceId',
  'oldCredentialId',
  'oldDeviceId',
  'oldKeyFingerprints',
  'origin',
  'quarantined',
  'reconciled',
  'sendCount',
  'serverContract',
  'serverRefusal',
  'state',
  'timestamps',
  'userId',
  'version',
];

/** The one list of requests for the copied device: empty. */
export const NO_REQUESTS: readonly NexusDeviceSplitOldDeviceRequest[] = Object.freeze([]);

/** Whether `value` is a plain object (not an array, not `null`). */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is an object with exactly `keys` (given sorted). */
export function hasExactly(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, i) => key === keys[i]);
}

/** A UUID in canonical lowercase, or `null` when `value` is not one. */
export function canonicalUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  return UUID.test(lower) ? lower : null;
}

/** `value` when it is already a canonical lowercase UUID. */
export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** `value` when it is exactly `https://host[:port]`, lowercase, with nothing else; else `null`. */
export function normalOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const plain = url.protocol === 'https:' && url.username === '' && url.password === '';
    return plain && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

/** Milliseconds of an ISO 8601 time, or `null` when it is not one. */
export function timeOf(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Whether `value` is a send number: an integer from 1. */
export function isSendNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** Whether `value` is exactly one base64 key pair. */
export function isKeyPair(value: unknown): boolean {
  return (
    hasExactly(value, ['privateKey', 'publicKey']) &&
    keyBytes(value['publicKey']) !== null &&
    keyBytes(value['privateKey']) !== null
  );
}

/**
 * The 32 bytes of a key, or `null`. A key is taken only in its canonical
 * form: standard base64 with its one padding character, which decodes to
 * exactly 32 bytes and encodes back to the very same text. A shape check
 * alone would pass text whose spare bits are set.
 */
export function keyBytes(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !KEY.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value ? bytes : null;
}

/** Whether `value` is an array of known scope strings, each at most once. */
export function isScopes(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((scope) => typeof scope === 'string' && KNOWN_SCOPES.includes(scope)) &&
    new Set(value).size === value.length
  );
}

/** Whether `value` is exactly the two key pairs of a device. */
export function isKeys(value: unknown): value is NexusDeviceKeys {
  return (
    hasExactly(value, ['encryption', 'signing']) &&
    isKeyPair(value['encryption']) &&
    isKeyPair(value['signing'])
  );
}

/** A credential but for its issuance time: exact fields, a device token, a known profile. */
export function isCredentialIdentity(value: unknown): value is NexusDeviceCurrentCredential {
  return (
    hasExactly(value, CREDENTIAL_KEYS) &&
    canonicalUuid(value['credentialId']) !== null &&
    typeof value['token'] === 'string' &&
    CREDENTIAL.test(value['token']) &&
    (value['profile'] === 'device' || value['profile'] === 'read-only') &&
    isScopes(value['scopes'])
  );
}

/** Whether `value` is a credential with a server issuance time. */
export function isCredential(value: unknown): value is NexusDeviceCurrentCredential {
  return isCredentialIdentity(value) && timeOf(value.createdAt) !== null;
}

/** Whether `value` holds two well-formed key fingerprints. */
export function isFingerprints(value: unknown): value is NexusDeviceSplitKeyFingerprints {
  return (
    isObject(value) &&
    typeof value['signing'] === 'string' &&
    FINGERPRINT.test(value['signing']) &&
    typeof value['encryption'] === 'string' &&
    FINGERPRINT.test(value['encryption'])
  );
}

/** Whether `a` is the same two fingerprints as `b`. */
export function sameFingerprints(a: unknown, b: NexusDeviceSplitKeyFingerprints): boolean {
  return isFingerprints(a) && a.signing === b.signing && a.encryption === b.encryption;
}

/** Whether `value` states both server-contract facts. */
export function isContract(value: unknown): value is NexusDeviceSplitServerContract {
  return (
    isObject(value) &&
    typeof value['idempotentIntent'] === 'boolean' &&
    typeof value['issuanceGeneration'] === 'boolean'
  );
}

/** Whether `a` is the same set of scopes as `b`, in any order. */
export function sameScopes(a: unknown, b: readonly string[]): boolean {
  // A strict array of known strings on both sides: nothing is coerced.
  if (!isScopes(a) || !isScopes(b) || a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((scope, i) => scope === right[i]);
}

/** A value's JSON with object keys sorted, over own enumerable fields only. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? 'null';
  const fields = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${fields.join(',')}}`;
}

/** Whether two values are equal field for field, whatever their key order. */
export function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/** The limits in force: the defaults, with any valid override. */
export function limitsOf(options: NexusDeviceSplitOptions | undefined): NexusDeviceSplitLimits {
  const given: Partial<NexusDeviceSplitLimits> =
    isObject(options) && isObject(options.limits) ? options.limits : {};
  const pick = (key: keyof NexusDeviceSplitLimits): number => {
    const value = given[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value
      : NEXUS_DEVICE_SPLIT_LIMITS[key];
  };
  return {
    enrolSessionMaxAgeMs: pick('enrolSessionMaxAgeMs'),
    oldCredentialObservationMaxAgeMs: pick('oldCredentialObservationMaxAgeMs'),
    copyEvidenceMaxAgeMs: pick('copyEvidenceMaxAgeMs'),
    deviceListMaxAgeMs: pick('deviceListMaxAgeMs'),
    intentStatusMaxAgeMs: pick('intentStatusMaxAgeMs'),
    whoamiMaxAgeMs: pick('whoamiMaxAgeMs'),
    reconciliationMaxAgeMs: pick('reconciliationMaxAgeMs'),
    serverClockSkewToleranceMs: pick('serverClockSkewToleranceMs'),
  };
}

/** Why an observation made at `observedAt` cannot be used at `now`, or `null`. */
export function staleness(
  observedAt: unknown,
  now: number,
  maxAgeMs: number,
): NexusDeviceSplitRefusalCode | null {
  const observed = timeOf(observedAt);
  if (observed === null) return 'invalid-input';
  if (observed > now) return 'time-regression';
  return now - observed > maxAgeMs ? 'observation-stale' : null;
}

/**
 * The wire adapter for a public key: the raw base64 key as the server sends
 * or stores it, turned into the fingerprint the server prints to compare
 * devices. The key is decoded strictly (canonical standard base64, exactly
 * 32 bytes), and the fingerprint is `SHA256:` and the unpadded base64 SHA-256
 * of those bytes, the form ssh-keygen uses (the server's `keyFingerprint`).
 *
 * @param publicKeyBase64 - A raw public key.
 * @returns The fingerprint, or `null` when the input is not a canonical 32-byte key.
 */
export function nexusDeviceSplitKeyFingerprint(publicKeyBase64: string): string | null {
  const bytes = keyBytes(publicKeyBase64);
  if (bytes === null) return null;
  return `SHA256:${createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '')}`;
}

/** The two fingerprints of a device's keys; a key that is not one gives a text no fingerprint equals. */
export function fingerprintsOf(keys: NexusDeviceKeys): NexusDeviceSplitKeyFingerprints {
  return {
    signing: nexusDeviceSplitKeyFingerprint(keys.signing.publicKey) ?? 'invalid',
    encryption: nexusDeviceSplitKeyFingerprint(keys.encryption.publicKey) ?? 'invalid',
  };
}

/**
 * The fingerprint of a slot's whole content: SHA-256 (hex) of the entry's
 * canonical JSON (own fields, keys sorted), so the device id, the credential
 * id and token, the keys and every other field all count.
 */
export function slotFingerprint(entry: NexusDeviceEntry): string {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
}

/** The slot as a verified read, or `null` when the input is malformed or unverified. */
export function readSlot(
  slot: unknown,
):
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly entry: NexusDeviceEntry }
  | null {
  if (!isObject(slot) || slot['readUnderLock'] !== true) return null;
  if (slot['kind'] === 'absent')
    return hasExactly(slot, ['kind', 'readUnderLock']) ? { kind: 'absent' } : null;
  const entry = slot['entry'];
  if (slot['kind'] !== 'present' || !isEntry(entry)) return null;
  return { kind: 'present', entry };
}

/** Whether `value` is an entry made only of fields this model owns, with keys and a well-formed credential. */
export function isEntry(value: unknown): value is NexusDeviceEntry {
  if (!isObject(value) || !Object.keys(value).every((key) => ENTRY_KEYS.includes(key)))
    return false;
  return (
    canonicalUuid(value['deviceId']) !== null &&
    timeOf(value['createdAt']) !== null &&
    isKeys(value['keys']) &&
    (value['current'] === null || isCredential(value['current']))
  );
}

/** Any slot that means an operation on the entry is unsettled (as the store's hold judges it). */
export function hasPendingOperation(entry: NexusDeviceEntry): boolean {
  return (
    (entry.pending ?? null) !== null ||
    (entry.pendingSignOut ?? null) !== null ||
    (entry.pendingRevoke ?? null) !== null ||
    (entry.retired ?? []).length > 0 ||
    (entry.raceCandidate ?? null) !== null ||
    (entry.enrolIntent ?? null) !== null
  );
}

/** The CAS on a verified entry: the expected device and credential, and nothing unsettled. */
export function casProblem(
  entry: NexusDeviceEntry,
  oldDeviceId: string,
  oldCredentialId: string,
): NexusDeviceSplitRefusalCode | null {
  if (canonicalUuid(entry.deviceId) !== oldDeviceId) return 'cas-mismatch';
  if (entry.current === null || canonicalUuid(entry.current.credentialId) !== oldCredentialId) {
    return 'cas-mismatch';
  }
  return hasPendingOperation(entry) ? 'pending-operation' : null;
}
