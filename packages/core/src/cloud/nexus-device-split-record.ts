/**
 * The split record: its value class, redacted view, refusals and sealed-form validation.
 *
 * Part of the pure, inert split model: see `nexus-device-split.ts`, which
 * re-exports the public surface. This file reads no file, opens no socket
 * and reads no clock.
 *
 * @task T16823
 * @task T14975
 */

import { createHash } from 'node:crypto';
import type {
  NexusDeviceSplitHoldReason,
  NexusDeviceSplitNextAction,
  NexusDeviceSplitRefusal,
  NexusDeviceSplitRefusalCode,
  NexusDeviceSplitState,
  NexusDeviceSplitTimestamps,
  NexusDeviceSplitView,
} from '@cleocode/contracts/nexus-device-split.js';
import type { NexusDeviceCurrentCredential, NexusDeviceEntry } from './nexus-device.js';
import {
  NEXUS_DEVICE_SPLIT_RECORD_VERSION,
  type NexusDeviceSplitLimits,
  type NexusDeviceSplitOptions,
  type NexusDeviceSplitPlain,
} from './nexus-device-split-types.js';
import {
  BINDING,
  casProblem,
  DISPLACED_REASONS,
  fingerprintsOf,
  HOLDS_CREDENTIAL,
  hasExactly,
  isCanonicalUuid,
  isContract,
  isCredential,
  isEntry,
  isFingerprints,
  isKeys,
  limitsOf,
  normalOrigin,
  PLAIN_KEYS,
  SERVER_REFUSALS,
  STATES,
  sameFingerprints,
  TIMESTAMP_KEYS,
  timeOf,
  VERIFIED_STATES,
} from './nexus-device-split-validation.js';

/** What a transition returns: the record (changed or not), or a typed refusal with no change. */
export type NexusDeviceSplitResult =
  | {
      /** Accepted. */
      readonly ok: true;
      /** The record: a new one when `changed`, else the very same object. */
      readonly record: NexusDeviceSplitRecord;
      /** `false` for a repeat or an outcome that settles nothing. */
      readonly changed: boolean;
      /** The decided canonical slot, for an accepted install; `null` otherwise. */
      readonly slot: NexusDeviceSplitSlotWrite | null;
    }
  | {
      /** Refused. */
      readonly ok: false;
      /** Why. */
      readonly refusal: NexusDeviceSplitRefusal;
      /** The unchanged record, or `null` when none exists yet. */
      readonly record: NexusDeviceSplitRecord | null;
    };

/** The symbol `util.inspect` looks up for a custom form. */
export const INSPECT = Symbol.for('nodejs.util.inspect.custom');

let makeRecord: (plain: NexusDeviceSplitPlain) => NexusDeviceSplitRecord;

let readRecord: (record: NexusDeviceSplitRecord) => NexusDeviceSplitPlain;

let makeSlotWrite: (decision: SlotDecision) => NexusDeviceSplitSlotWrite;
let readSlotWrite: (decided: NexusDeviceSplitSlotWrite) => SlotDecision;

/** A record over `plain`, copied, put in one field order and frozen. */
export function construct(plain: NexusDeviceSplitPlain): NexusDeviceSplitRecord {
  return makeRecord(plain);
}

/** The frozen data of a record, SECRETS INCLUDED. For the model's own files only. */
export function plainOf(record: NexusDeviceSplitRecord): NexusDeviceSplitPlain {
  return readRecord(record);
}

/** What binds a decided slot to its target, to the slot it was decided against, and to one use. */
export interface SlotDecision {
  /** The entry to hold. */
  readonly entry: NexusDeviceEntry;
  /** Whether it still has to be written. */
  readonly write: boolean;
  /** The target's origin. */
  readonly origin: string;
  /** The target's account. */
  readonly userId: string;
  /** The binding digest of the record that decided it. */
  readonly binding: string;
  /** Fingerprint of the slot content the decision was made against. */
  readonly expected: string;
  /** Fingerprint of `entry`: the slot content once the decision is applied. */
  readonly result: string;
  /** The one-use operation id. */
  readonly operationId: string;
}

/** A decided slot. */
export function slotWrite(decision: SlotDecision): NexusDeviceSplitSlotWrite {
  return makeSlotWrite(decision);
}

/** What a decided slot is bound to, SECRETS INCLUDED. For the model's own files only. */
export function decisionOf(decided: NexusDeviceSplitSlotWrite): SlotDecision {
  return readSlotWrite(decided);
}

/**
 * One split attempt: an immutable value. Its secrets sit in a private field,
 * so serialising, printing, inspecting or spreading it shows only the
 * redacted view. Create one with {@link prepareNexusDeviceSplit} or
 * {@link restoreNexusDeviceSplit}; advance it with
 * {@link applyNexusDeviceSplitEvent}.
 */
export class NexusDeviceSplitRecord {
  readonly #plain: NexusDeviceSplitPlain;

  private constructor(plain: NexusDeviceSplitPlain) {
    this.#plain = deepFreeze(normalise(plain));
  }

  static {
    makeRecord = (plain) => new NexusDeviceSplitRecord(plain);
    readRecord = (record) => record.#plain;
  }

  /** Where the attempt stands. */
  get state(): NexusDeviceSplitState {
    return this.#plain.state;
  }

  /** E1 dispatches so far. */
  get sendCount(): number {
    return this.#plain.sendCount;
  }

  /** Local id of the attempt. */
  get attemptId(): string {
    return this.#plain.attemptId;
  }

  /** The one new device id of this attempt. */
  get newDeviceId(): string {
    return this.#plain.newDeviceId;
  }

  /** Secret-free JSON form. */
  toJSON(): NexusDeviceSplitView {
    return viewOf(this.#plain);
  }

  /** Secret-free string form. */
  toString(): string {
    const p = this.#plain;
    return `NexusDeviceSplit(attempt ${p.attemptId}, ${p.state}, new device ${p.newDeviceId})`;
  }

  /** Secret-free `util.inspect` form. */
  [INSPECT](): NexusDeviceSplitView {
    return viewOf(this.#plain);
  }
}

/**
 * The canonical slot an install decided: the exact entry to hold, and
 * whether it still has to be written. The decision is bound to its target
 * (origin and account), to a fingerprint of the slot content it was decided
 * against, and to one operation id; placing it compares all three with the
 * slot as it is then. The entry holds the new private keys and token, so it
 * is reached only through {@link NexusDeviceSplitSlotWrite.entry}; printing
 * or serialising this object shows ids only.
 */
export class NexusDeviceSplitSlotWrite {
  readonly #decision: SlotDecision;
  /** `false` when the slot already held exactly this entry: nothing is to be written. */
  readonly write: boolean;
  /** The target's origin. */
  readonly origin: string;
  /** The target's account. */
  readonly userId: string;
  /** The device id of the entry: always the attempt's new one. */
  readonly deviceId: string;
  /** The credential id of the entry. */
  readonly credentialId: string | null;
  /** The one-use id of this decision: the same decision decided anew has the same id. */
  readonly operationId: string;

  private constructor(decision: SlotDecision) {
    this.#decision = deepFreeze(structuredClone(decision));
    this.write = decision.write;
    this.origin = decision.origin;
    this.userId = decision.userId;
    this.deviceId = decision.entry.deviceId;
    this.credentialId = decision.entry.current?.credentialId ?? null;
    this.operationId = decision.operationId;
  }

  static {
    makeSlotWrite = (decision) => new NexusDeviceSplitSlotWrite(decision);
    readSlotWrite = (decided) => decided.#decision;
  }

  /** A copy of the entry to hold in the slot, SECRETS INCLUDED. */
  entry(): NexusDeviceEntry {
    return structuredClone(this.#decision.entry);
  }

  /** Secret-free string form. */
  toString(): string {
    return `NexusDeviceSplitSlotWrite(device ${this.deviceId}, write ${this.write})`;
  }

  /** Secret-free `util.inspect` form. */
  [INSPECT](): string {
    return this.toString();
  }
}

/** A copy of `plain` with its own fields in one fixed order, so equal records serialise equally. */
export function normalise(plain: NexusDeviceSplitPlain): NexusDeviceSplitPlain {
  const t = plain.timestamps;
  const c = plain.newCredential;
  return structuredClone({
    version: NEXUS_DEVICE_SPLIT_RECORD_VERSION,
    attemptId: plain.attemptId,
    origin: plain.origin,
    userId: plain.userId,
    binding: plain.binding,
    oldDeviceId: plain.oldDeviceId,
    oldCredentialId: plain.oldCredentialId,
    oldKeyFingerprints: {
      signing: plain.oldKeyFingerprints.signing,
      encryption: plain.oldKeyFingerprints.encryption,
    },
    quarantined: plain.quarantined,
    observedLocalDeviceId: plain.observedLocalDeviceId,
    displaced: {
      reason: plain.displaced.reason,
      source: plain.displaced.source,
      observedAt: plain.displaced.observedAt,
    },
    copyEvidence: {
      assertedAt: plain.copyEvidence.assertedAt,
      physicalIdentity: plain.copyEvidence.physicalIdentity,
    },
    newDeviceId: plain.newDeviceId,
    newKeys: {
      encryption: {
        publicKey: plain.newKeys.encryption.publicKey,
        privateKey: plain.newKeys.encryption.privateKey,
      },
      signing: {
        publicKey: plain.newKeys.signing.publicKey,
        privateKey: plain.newKeys.signing.privateKey,
      },
    },
    newKeyFingerprints: {
      signing: plain.newKeyFingerprints.signing,
      encryption: plain.newKeyFingerprints.encryption,
    },
    newCredential: c
      ? {
          credentialId: c.credentialId,
          token: c.token,
          profile: c.profile,
          scopes: [...c.scopes],
          createdAt: c.createdAt,
        }
      : null,
    reconciled: plain.reconciled
      ? { credentialId: plain.reconciled.credentialId, issuedAt: plain.reconciled.issuedAt }
      : null,
    serverContract: plain.serverContract
      ? {
          idempotentIntent: plain.serverContract.idempotentIntent,
          issuanceGeneration: plain.serverContract.issuanceGeneration,
        }
      : null,
    state: plain.state,
    sendCount: plain.sendCount,
    enrolSessionStartedAt: plain.enrolSessionStartedAt,
    serverRefusal: plain.serverRefusal
      ? { status: plain.serverRefusal.status, code: plain.serverRefusal.code }
      : null,
    timestamps: {
      preparedAt: t.preparedAt,
      firstSentAt: t.firstSentAt,
      lastSentAt: t.lastSentAt,
      sessionExpiredAt: t.sessionExpiredAt,
      heldAt: t.heldAt,
      issuedAt: t.issuedAt,
      unverifiedAt: t.unverifiedAt,
      verifiedAt: t.verifiedAt,
      installedAt: t.installedAt,
      purgedAt: t.purgedAt,
      refusedAt: t.refusedAt,
      updatedAt: t.updatedAt,
    },
  });
}

/** Freeze `value` and everything inside it. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Why a record is held where it is, or `null`. */
export function holdOf(p: NexusDeviceSplitPlain): NexusDeviceSplitHoldReason | null {
  switch (p.state) {
    case 'sent':
      return 'enrol-outcome-unknown';
    case 'session-expired':
      return 'enrol-session-expired';
    case 'awaiting-server-contract':
      return 'server-lacks-idempotent-intent';
    case 'issued-unverified':
      return 'new-credential-unverified';
    case 'installed':
      return p.serverContract?.issuanceGeneration === true
        ? 'awaiting-purge-proof'
        : 'server-lacks-issuance-generation';
    case 'refused':
      return 'server-refused';
    default:
      return null;
  }
}

/** What the caller may do next with a record. */
export function nextOf(p: NexusDeviceSplitPlain): NexusDeviceSplitNextAction {
  switch (p.state) {
    case 'prepared':
      return 'send-enrol';
    case 'sent':
      return 'reconcile-with-server';
    case 'session-expired':
      return 'owner-sign-in';
    case 'awaiting-server-contract':
      return 'await-server-contract';
    case 'issued':
    case 'issued-unverified':
      return 'verify-credential';
    case 'verified':
      return 'install-identity';
    case 'installed':
      return holdOf(p) === 'awaiting-purge-proof' ? 'purge-when-proven' : 'keep-quarantined';
    default:
      return 'none';
  }
}

/** The secret-free view of a record's data. */
export function viewOf(p: NexusDeviceSplitPlain): NexusDeviceSplitView {
  return {
    attemptId: p.attemptId,
    origin: p.origin,
    userId: p.userId,
    oldDeviceId: p.oldDeviceId,
    oldCredentialId: p.oldCredentialId,
    observedLocalDeviceId: p.observedLocalDeviceId,
    newDeviceId: p.newDeviceId,
    newKeyFingerprints: { ...p.newKeyFingerprints },
    oldKeyFingerprints: { ...p.oldKeyFingerprints },
    newCredentialId: p.newCredential?.credentialId ?? null,
    newCredentialIssuedAt: p.newCredential?.createdAt ?? null,
    reconciledCredentialId: p.reconciled?.credentialId ?? null,
    serverContract: p.serverContract ? { ...p.serverContract } : null,
    state: p.state,
    sendCount: p.sendCount,
    enrolSessionStartedAt: p.enrolSessionStartedAt,
    displacedReason: p.displaced.reason,
    hold: holdOf(p),
    serverRefusal: p.serverRefusal ? { ...p.serverRefusal } : null,
    timestamps: { ...p.timestamps },
    quarantine: p.quarantined === null ? 'destroyed' : 'held',
    next: nextOf(p),
  };
}

/** The digest that binds an attempt to its account and to both identities as prepared. */
export function bindingOf(
  p: Pick<
    NexusDeviceSplitPlain,
    | 'attemptId'
    | 'origin'
    | 'userId'
    | 'oldDeviceId'
    | 'oldCredentialId'
    | 'oldKeyFingerprints'
    | 'newDeviceId'
    | 'newKeyFingerprints'
    | 'displaced'
    | 'timestamps'
  >,
): string {
  const parts = [
    NEXUS_DEVICE_SPLIT_RECORD_VERSION,
    p.attemptId,
    p.origin,
    p.userId,
    p.oldDeviceId,
    p.oldCredentialId,
    p.oldKeyFingerprints.signing,
    p.oldKeyFingerprints.encryption,
    p.newDeviceId,
    p.newKeyFingerprints.signing,
    p.newKeyFingerprints.encryption,
    p.displaced.reason,
    p.timestamps.preparedAt,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** The one entry an installed record holds in the canonical slot: the new identity alone. */
export function installedEntryOf(
  p: NexusDeviceSplitPlain,
  credential: NexusDeviceCurrentCredential,
): NexusDeviceEntry {
  return {
    deviceId: p.newDeviceId,
    // The server's issuance time of the credential: no local time stands in for it.
    createdAt: credential.createdAt,
    keys: structuredClone(p.newKeys),
    current: structuredClone(credential),
    pending: null,
    pendingSignOut: null,
    pendingRevoke: null,
  };
}

/** Fixed text per code. Nothing is interpolated: no input can reach a message. */
export const MESSAGES: Readonly<Record<NexusDeviceSplitRefusalCode, string>> = {
  'invalid-input': 'an id, time, key, credential, origin or account is malformed',
  'slot-unverified':
    'the canonical slot is malformed, was not read under the lock, or holds a field the split does not own',
  'account-missing': 'the device store holds no entry for this origin and account',
  'cas-mismatch':
    'the stored entry is not the expected one, or changed since the split was prepared',
  'pending-operation':
    'the stored entry holds a pending, retired, race-candidate or enrolment slot; settle it first',
  'old-credential-not-displaced':
    'the copied credential was not shown to be displaced by another enrolment',
  'observation-incomplete': 'a required observation is missing or carries no explicit reason',
  'old-credential-probe-forbidden':
    'a call made with the copied credential is never accepted as an observation',
  'copy-not-established':
    'no owner assertion bound to this attempt with a physical-identity mismatch was supplied',
  'new-identity-not-fresh': 'the new device id or a new key equals one already known',
  'observation-stale': 'an observation is older than its limit',
  'time-regression': 'a time is earlier than one it must follow',
  'state-forbids': "this event has no transition from the attempt's state",
  'send-out-of-order': 'the send number does not follow the sends on record',
  'enrol-session-expired':
    'the enrol session is too old to send or to adopt an answer; a fresh owner sign-in is needed',
  'enrol-session-still-fresh': 'the enrol session has not reached its age limit',
  'superseded-response': 'this belongs to an older send',
  'device-mismatch': 'the enrolment answer names another device id',
  'verification-mismatch':
    'the verification does not name this account, device, keys, profile, scopes and credential as a device credential',
  'reconciliation-required':
    'an authoritative server reconciliation is required and was not supplied',
  'reconciliation-mismatch':
    'the server names another attempt, device, key or credential than this one',
  'server-contract-missing':
    'the server does not supply the facts this step needs; the attempt is held',
  'mixed-version-fence': 'another binary version may act on this home; nothing is sent',
  'server-time-missing': 'the server gave no time where one is needed; none is invented',
  'proof-insufficient': 'the purge proof is incomplete or does not match this attempt',
  'record-invalid': 'the stored record failed validation and was rejected',
  'event-unknown': 'not an event of the split model',
};

/** The refusal for a code, with its fixed message. */
export function refusalOf(
  code: NexusDeviceSplitRefusalCode,
  state: NexusDeviceSplitState | null,
): NexusDeviceSplitRefusal {
  return { code, state, message: MESSAGES[code] };
}

/** A refusal result that leaves the record as it is. */
export function refuse(
  code: NexusDeviceSplitRefusalCode,
  record: NexusDeviceSplitRecord | null,
): NexusDeviceSplitResult {
  return { ok: false, refusal: refusalOf(code, record ? record.state : null), record };
}

/** An accepted result that changes nothing. */
export function unchanged(
  record: NexusDeviceSplitRecord,
  slot: NexusDeviceSplitSlotWrite | null = null,
): NexusDeviceSplitResult {
  return { ok: true, record, changed: false, slot };
}

/** An accepted result: a new record with the patch, the times and the new last-change time. */
export function advance(
  record: NexusDeviceSplitRecord,
  at: string,
  patch: Partial<Omit<NexusDeviceSplitPlain, 'timestamps'>>,
  times: Partial<NexusDeviceSplitTimestamps>,
  slot: NexusDeviceSplitSlotWrite | null = null,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const timestamps = { ...p.timestamps, ...times, updatedAt: at };
  return { ok: true, record: construct({ ...p, ...patch, timestamps }), changed: true, slot };
}

/** The record argument when it really is one (a refusal must not trust its input). */
export function recordOrNull(record: unknown): NexusDeviceSplitRecord | null {
  return record instanceof NexusDeviceSplitRecord ? record : null;
}

/**
 * The secret-free view of a record, for diagnostics and envelopes: states,
 * codes, counters, times, device and credential ids, and key fingerprints.
 * No key material and no token.
 *
 * @param record - The attempt.
 * @returns The view.
 */
export function redactNexusDeviceSplit(record: NexusDeviceSplitRecord): NexusDeviceSplitView {
  return viewOf(plainOf(record));
}

/**
 * The record as plain data WITH its secrets: the explicit path a later stage
 * seals to disk. The result is a copy; never print or log it.
 *
 * @param record - The attempt.
 * @returns A deep copy of the record's data.
 */
export function exportNexusDeviceSplit(record: NexusDeviceSplitRecord): NexusDeviceSplitPlain {
  return structuredClone(plainOf(record));
}

/**
 * The record as JSON WITH its secrets, in one fixed field order: equal
 * records give equal bytes. Never print or log it.
 *
 * @param record - The attempt.
 * @returns JSON of {@link exportNexusDeviceSplit}.
 */
export function serializeNexusDeviceSplit(record: NexusDeviceSplitRecord): string {
  return JSON.stringify(plainOf(record));
}

/** Whether `times` (nulls skipped) never decrease. */
export function ordered(times: ReadonlyArray<number | null>): boolean {
  const known = times.filter((time): time is number => time !== null);
  return known.every((time, i) => i === 0 || time >= (known[i - 1] ?? time));
}

/** Whether the identity fields of a plain record are well formed and agree with each other. */
export function identityHolds(plain: NexusDeviceSplitPlain): boolean {
  if (
    plain.version !== NEXUS_DEVICE_SPLIT_RECORD_VERSION ||
    !isCanonicalUuid(plain.attemptId) ||
    normalOrigin(plain.origin) === null ||
    !isCanonicalUuid(plain.userId) ||
    !isCanonicalUuid(plain.oldDeviceId) ||
    !isCanonicalUuid(plain.oldCredentialId) ||
    !isCanonicalUuid(plain.newDeviceId) ||
    plain.observedLocalDeviceId !== plain.oldDeviceId ||
    plain.newDeviceId === plain.oldDeviceId ||
    !isKeys(plain.newKeys) ||
    plain.newKeys.signing.publicKey === plain.newKeys.encryption.publicKey ||
    !hasExactly(plain.newKeyFingerprints, ['encryption', 'signing']) ||
    !hasExactly(plain.oldKeyFingerprints, ['encryption', 'signing']) ||
    !isFingerprints(plain.oldKeyFingerprints) ||
    // The fingerprints are those of the keys actually held.
    !sameFingerprints(plain.newKeyFingerprints, fingerprintsOf(plain.newKeys)) ||
    !hasExactly(plain.displaced, ['observedAt', 'reason', 'source']) ||
    !DISPLACED_REASONS.includes(String(plain.displaced.reason)) ||
    plain.displaced.source !== 'received-error' ||
    !hasExactly(plain.copyEvidence, ['assertedAt', 'physicalIdentity']) ||
    plain.copyEvidence.physicalIdentity !== 'mismatch' ||
    typeof plain.binding !== 'string' ||
    !BINDING.test(plain.binding)
  ) {
    return false;
  }
  // Nothing of the identities changed since prepare.
  return plain.binding === bindingOf(plain);
}

/** Whether the quarantined entry is what its state requires: the copied entry, settled, or nothing once purged. */
export function quarantineHolds(plain: NexusDeviceSplitPlain): boolean {
  const q = plain.quarantined;
  if (plain.state === 'purged') return q === null;
  if (!isEntry(q) || q.keys === null) return false;
  if (casProblem(q, plain.oldDeviceId, plain.oldCredentialId) !== null) return false;
  const copied = [
    q.keys.encryption.publicKey,
    q.keys.encryption.privateKey,
    q.keys.signing.publicKey,
    q.keys.signing.privateKey,
  ];
  const fresh = [
    plain.newKeys.encryption.publicKey,
    plain.newKeys.encryption.privateKey,
    plain.newKeys.signing.publicKey,
    plain.newKeys.signing.privateKey,
  ];
  return (
    sameFingerprints(plain.oldKeyFingerprints, fingerprintsOf(q.keys)) &&
    !fresh.some((key) => copied.includes(key))
  );
}

/** Whether state, counters, credential, refusal and contract agree. */
export function stateHolds(plain: NexusDeviceSplitPlain): boolean {
  const state = plain.state;
  if (!STATES.includes(state) || !Number.isInteger(plain.sendCount) || plain.sendCount < 0) {
    return false;
  }
  const sent = state !== 'prepared';
  const contract = plain.serverContract;
  if (
    sent !== plain.sendCount > 0 ||
    sent !== (plain.enrolSessionStartedAt !== null) ||
    sent !== (contract !== null) ||
    (contract !== null &&
      (!hasExactly(contract, ['idempotentIntent', 'issuanceGeneration']) || !isContract(contract)))
  ) {
    return false;
  }
  const credential = plain.newCredential;
  if (
    credential !== null &&
    (!isCredential(credential) || !isCanonicalUuid(credential.credentialId))
  ) {
    return false;
  }
  const mustHold = HOLDS_CREDENTIAL.includes(state);
  if (mustHold ? credential === null : credential !== null && state !== 'refused') return false;
  const reconciled = plain.reconciled;
  if (reconciled !== null) {
    if (
      !hasExactly(reconciled, ['credentialId', 'issuedAt']) ||
      !isCanonicalUuid(reconciled.credentialId) ||
      timeOf(reconciled.issuedAt) === null ||
      (credential !== null && credential.credentialId !== reconciled.credentialId)
    ) {
      return false;
    }
  }
  const refusal = plain.serverRefusal;
  if ((state === 'refused') !== (refusal !== null)) return false;
  return (
    refusal === null ||
    (hasExactly(refusal, ['code', 'status']) &&
      Number.isInteger(refusal.status) &&
      refusal.status >= 400 &&
      refusal.status <= 499 &&
      SERVER_REFUSALS.includes(String(refusal.code)))
  );
}

/** Whether every time is present where its state needs it, absent where it cannot be, and in order. */
export function chronologyHolds(
  plain: NexusDeviceSplitPlain,
  limits: NexusDeviceSplitLimits,
): boolean {
  const t = plain.timestamps;
  if (!hasExactly(t, TIMESTAMP_KEYS)) return false;
  const raw = [
    t.preparedAt,
    t.firstSentAt,
    t.lastSentAt,
    t.sessionExpiredAt,
    t.heldAt,
    t.issuedAt,
    t.unverifiedAt,
    t.verifiedAt,
    t.installedAt,
    t.purgedAt,
    t.refusedAt,
    t.updatedAt,
  ];
  if (raw.some((time) => time !== null && timeOf(time) === null)) return false;
  const [prepared, firstSent, lastSent, expired, held, issued, unverified, verified] =
    raw.map(timeOf);
  const installed = timeOf(t.installedAt);
  const purged = timeOf(t.purgedAt);
  const refused = timeOf(t.refusedAt);
  const updated = timeOf(t.updatedAt);
  const state = plain.state;
  const sent = state !== 'prepared';
  const credential = plain.newCredential;
  if (
    prepared === null ||
    updated === null ||
    sent !== (firstSent !== null) ||
    sent !== (lastSent !== null) ||
    (credential !== null) !== (issued !== null) ||
    (credential === null && unverified !== null) ||
    (state === 'issued-unverified' && unverified === null) ||
    (state === 'session-expired' && expired === null) ||
    (state === 'awaiting-server-contract' && held === null) ||
    VERIFIED_STATES.includes(state) !== (verified !== null) ||
    (state === 'installed' || state === 'purged') !== (installed !== null) ||
    (state === 'purged') !== (purged !== null) ||
    (state === 'refused') !== (refused !== null)
  ) {
    return false;
  }
  const started = timeOf(plain.enrolSessionStartedAt);
  const observed = timeOf(plain.displaced.observedAt);
  const asserted = timeOf(plain.copyEvidence.assertedAt);
  if (observed === null || asserted === null || observed > prepared || asserted > prepared) {
    return false;
  }
  if (
    !ordered([prepared, firstSent, lastSent, issued, unverified, verified, installed, purged]) ||
    !ordered([firstSent, expired]) ||
    !ordered([firstSent, held]) ||
    !ordered([firstSent, refused]) ||
    !ordered([started, lastSent]) ||
    raw.map(timeOf).some((time) => time !== null && time > updated)
  ) {
    return false;
  }
  if (credential === null) return true;
  // The server's issuance time sits within the clock-skew allowance of the enrolment.
  const createdAt = timeOf(credential.createdAt);
  const skew = limits.serverClockSkewToleranceMs;
  return (
    createdAt !== null &&
    firstSent !== null &&
    issued !== null &&
    createdAt >= firstSent - skew &&
    createdAt <= issued + skew
  );
}

/**
 * Rebuild a record from its sealed plain form, re-validating ALL of it: the
 * strict schema (no extra or missing key), state against fields, every time
 * and their order, the identities held since prepare (ids, keys and their
 * fingerprints, bound by a digest), the recorded displacement and copy
 * evidence, and the quarantined entry (the copied device and credential,
 * nothing pending). A record that fails is rejected with `record-invalid`;
 * it is never repaired. Unsealing the file belongs to the caller.
 *
 * @param plain - The record's data, secrets included.
 * @param options - Limits that replace the defaults.
 * @returns The record, or `record-invalid`.
 */
export function restoreNexusDeviceSplit(
  plain: NexusDeviceSplitPlain,
  options?: NexusDeviceSplitOptions,
): NexusDeviceSplitResult {
  try {
    const valid =
      hasExactly(plain, PLAIN_KEYS) &&
      identityHolds(plain) &&
      stateHolds(plain) &&
      quarantineHolds(plain) &&
      chronologyHolds(plain, limitsOf(options));
    if (!valid) return refuse('record-invalid', null);
    return { ok: true, record: construct(plain), changed: false, slot: null };
  } catch {
    return refuse('record-invalid', null);
  }
}
