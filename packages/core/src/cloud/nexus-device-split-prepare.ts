/**
 * Starting a split: the preconditions and the `prepared` record.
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
import type { NexusDeviceEntry } from './nexus-device.js';
import {
  bindingOf,
  construct,
  type NexusDeviceSplitResult,
  refuse,
} from './nexus-device-split-record.js';
import {
  NEXUS_DEVICE_SPLIT_RECORD_VERSION,
  type NexusDeviceSplitExpected,
  type NexusDeviceSplitLimits,
  type NexusDeviceSplitOptions,
  type NexusDeviceSplitPrepareInput,
} from './nexus-device-split-types.js';
import {
  canonicalUuid,
  casProblem,
  fingerprintsOf,
  isCanonicalUuid,
  isFingerprints,
  isKeys,
  isObject,
  limitsOf,
  normalOrigin,
  REVOKED_REASONS,
  readSlot,
  staleness,
  timeOf,
} from './nexus-device-split-validation.js';

/** A prepare input, checked and canonical. */
export interface Prepared {
  readonly origin: string;
  readonly userId: string;
  readonly entry: NexusDeviceEntry;
  readonly oldDeviceId: string;
  readonly oldCredentialId: string;
  readonly newDeviceId: string;
  readonly oldKeyFingerprints: NexusDeviceSplitKeyFingerprints;
  readonly newKeyFingerprints: NexusDeviceSplitKeyFingerprints;
  readonly displacedReason: 'reenrolled' | 'rotated';
  readonly displacedObservedAt: string;
}

/** Why the observation of the copied credential does not allow a split, or its reason. */
export function displacedBy(
  observation: unknown,
  now: number,
  limits: NexusDeviceSplitLimits,
): NexusDeviceSplitRefusalCode | { reason: 'reenrolled' | 'rotated'; observedAt: string } {
  if (!isObject(observation)) return 'observation-incomplete';
  // A call with the copied credential changes server state: refused whatever it says.
  if (observation['source'] === 'probe-with-old-credential')
    return 'old-credential-probe-forbidden';
  if (observation['source'] !== 'received-error') return 'observation-incomplete';
  if (observation['kind'] === 'live') return 'old-credential-not-displaced';
  const reason = observation['revokedReason'];
  if (observation['kind'] !== 'revoked' || typeof reason !== 'string')
    return 'observation-incomplete';
  if (!REVOKED_REASONS.includes(reason)) return 'observation-incomplete';
  if (reason !== 'reenrolled' && reason !== 'rotated') return 'old-credential-not-displaced';
  const observedAt = observation['observedAt'];
  const stale = staleness(observedAt, now, limits.oldCredentialObservationMaxAgeMs);
  if (stale !== null || typeof observedAt !== 'string') return stale ?? 'invalid-input';
  return { reason, observedAt };
}

/** Everything a prepare needs, checked; or why the input is refused. */
export function checkPrepare(
  input: NexusDeviceSplitPrepareInput,
  limits: NexusDeviceSplitLimits,
): Prepared | NexusDeviceSplitRefusalCode {
  if (!isObject(input)) return 'invalid-input';
  const origin = normalOrigin(input.origin);
  const now = timeOf(input.at);
  const expected: Partial<NexusDeviceSplitExpected> = isObject(input.expected)
    ? input.expected
    : {};
  const oldDeviceId = canonicalUuid(expected.oldDeviceId);
  const oldCredentialId = canonicalUuid(expected.oldCredentialId);
  const observedLocal = canonicalUuid(input.observedLocalDeviceId);
  // Ids this attempt sends or keys by are taken only in the server's own form. Ids
  // that were OBSERVED (the copied device, a listed device) compare case-insensitively.
  const newDeviceId = isCanonicalUuid(input.newDeviceId) ? input.newDeviceId : null;
  if (
    !isCanonicalUuid(input.attemptId) ||
    origin === null ||
    !isCanonicalUuid(input.userId) ||
    now === null ||
    oldDeviceId === null ||
    oldCredentialId === null ||
    observedLocal === null ||
    newDeviceId === null ||
    !isKeys(input.newKeys) ||
    input.newKeys.signing.publicKey === input.newKeys.encryption.publicKey ||
    input.newKeys.signing.privateKey === input.newKeys.encryption.privateKey
  ) {
    return 'invalid-input';
  }

  // The slot: an explicit, verified read; then the compare-and-swap on it.
  const slot = readSlot(input.currentSlot);
  if (slot === null) return 'slot-unverified';
  if (slot.kind === 'absent') return 'account-missing';
  const entry = slot.entry;
  if (observedLocal !== oldDeviceId) return 'cas-mismatch';
  const cas = casProblem(entry, oldDeviceId, oldCredentialId);
  if (cas !== null) return cas;
  if (entry.keys === null) return 'slot-unverified';

  // The copied credential was displaced, as an error already received showed.
  const displaced = displacedBy(input.oldCredential, now, limits);
  if (typeof displaced === 'string') return displaced;

  // Separate evidence that this home is a physical copy.
  const evidence = input.copyEvidence;
  if (
    !isObject(evidence) ||
    evidence.ownerAsserted !== true ||
    evidence.attemptId !== input.attemptId ||
    evidence.physicalIdentity !== 'mismatch'
  ) {
    return 'copy-not-established';
  }
  const assertion = staleness(evidence.assertedAt, now, limits.copyEvidenceMaxAgeMs);
  if (assertion !== null) return assertion;

  // The new identity differs from everything seen: the copied entry and every listed device.
  const list = input.existingDevices;
  if (!isObject(list) || list.source !== 'session-device-list') return 'observation-incomplete';
  if (!Array.isArray(list.devices)) return 'invalid-input';
  const listed = staleness(list.observedAt, now, limits.deviceListMaxAgeMs);
  if (listed !== null) return listed;
  const oldKeyFingerprints = fingerprintsOf(entry.keys);
  const newKeyFingerprints = fingerprintsOf(input.newKeys);
  const knownIds = new Set([oldDeviceId]);
  const knownKeys = new Set([oldKeyFingerprints.signing, oldKeyFingerprints.encryption]);
  for (const device of list.devices) {
    const id = isObject(device) ? canonicalUuid(device.deviceId) : null;
    if (id === null || !isObject(device) || !isFingerprints(device.keys)) return 'invalid-input';
    knownIds.add(id);
    knownKeys.add(device.keys.signing);
    knownKeys.add(device.keys.encryption);
  }
  const copiedMaterial = [
    entry.keys.encryption.publicKey,
    entry.keys.encryption.privateKey,
    entry.keys.signing.publicKey,
    entry.keys.signing.privateKey,
  ];
  const newMaterial = [
    input.newKeys.encryption.publicKey,
    input.newKeys.encryption.privateKey,
    input.newKeys.signing.publicKey,
    input.newKeys.signing.privateKey,
  ];
  if (
    knownIds.has(newDeviceId) ||
    knownKeys.has(newKeyFingerprints.signing) ||
    knownKeys.has(newKeyFingerprints.encryption) ||
    newMaterial.some((key) => copiedMaterial.includes(key))
  ) {
    return 'new-identity-not-fresh';
  }
  return {
    origin,
    userId: input.userId,
    entry,
    oldDeviceId,
    oldCredentialId,
    newDeviceId,
    oldKeyFingerprints,
    newKeyFingerprints,
    displacedReason: displaced.reason,
    displacedObservedAt: displaced.observedAt,
  };
}

/**
 * Start a split: quarantine the copied entry verbatim and bind the attempt
 * to one new device id and key set. Sends nothing and changes no entry.
 *
 * Refuses, with no record, unless ALL of these hold: the slot is a verified
 * read of exactly the expected copied device and credential with nothing
 * unsettled and no unknown field; an error this home ALREADY RECEIVED showed
 * the credential revoked with the explicit reason `reenrolled` or `rotated`
 * (a missing reason, a failed read and any call made with the copied
 * credential are refused); the owner asserted, for this attempt, that the
 * home is a copy and the physical identity differs; and the new id and keys
 * equal no id or key of the copied entry or of any listed device.
 *
 * @param input - The attempt, the slot and the evidence.
 * @param options - Limits that replace the defaults.
 * @returns The `prepared` record, or a typed refusal.
 */
export function prepareNexusDeviceSplit(
  input: NexusDeviceSplitPrepareInput,
  options?: NexusDeviceSplitOptions,
): NexusDeviceSplitResult {
  try {
    const checked = checkPrepare(input, limitsOf(options));
    if (typeof checked === 'string') return refuse(checked, null);
    const core = {
      attemptId: input.attemptId,
      origin: checked.origin,
      userId: checked.userId,
      oldDeviceId: checked.oldDeviceId,
      oldCredentialId: checked.oldCredentialId,
      oldKeyFingerprints: checked.oldKeyFingerprints,
      newDeviceId: checked.newDeviceId,
      newKeyFingerprints: checked.newKeyFingerprints,
      displaced: {
        reason: checked.displacedReason,
        source: 'received-error' as const,
        observedAt: checked.displacedObservedAt,
      },
      timestamps: {
        preparedAt: input.at,
        firstSentAt: null,
        lastSentAt: null,
        sessionExpiredAt: null,
        heldAt: null,
        issuedAt: null,
        unverifiedAt: null,
        verifiedAt: null,
        installedAt: null,
        purgedAt: null,
        refusedAt: null,
        updatedAt: input.at,
      },
    };
    const record = construct({
      ...core,
      version: NEXUS_DEVICE_SPLIT_RECORD_VERSION,
      binding: bindingOf(core),
      quarantined: checked.entry,
      observedLocalDeviceId: checked.oldDeviceId,
      copyEvidence: { assertedAt: input.copyEvidence.assertedAt, physicalIdentity: 'mismatch' },
      newKeys: input.newKeys,
      newCredential: null,
      reconciled: null,
      serverContract: null,
      state: 'prepared',
      sendCount: 0,
      enrolSessionStartedAt: null,
      serverRefusal: null,
    });
    return { ok: true, record, changed: true, slot: null };
  } catch {
    return refuse('invalid-input', null);
  }
}
