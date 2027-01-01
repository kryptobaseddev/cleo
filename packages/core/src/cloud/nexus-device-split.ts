/**
 * Splitting a copied Cleo Nexus device: the pure state model (T16823, T14975).
 *
 * A CLEO home copied to a second computer carries the first computer's device
 * id, keys and credential. A login on either copy re-enrols that one id and
 * displaces the other copy's credential. The split gives this copy its own
 * device identity and never sends a request for the copied one.
 *
 * This module is INERT. It has no runtime import, reads no file, opens no
 * socket and reads no clock: every time is an input. Nothing calls it yet. A
 * later stage seals the record beside the copied-device hold of
 * `nexus-device.ts` and drives the requests; this stage defines the record,
 * its transitions and the properties those callers rely on.
 *
 * Server facts the transitions encode:
 *
 * - E1 (`POST /v1/devices/enroll`) is not idempotent. Re-sending the same new
 *   id with the same keys issues a NEW credential and revokes the earlier one.
 *   After a lost answer, only the latest send's credential can be live, so an
 *   answer to an older send is refused ({@link applyNexusDeviceSplitEvent}).
 * - A re-send needs the same device-flow session, younger than
 *   {@link NEXUS_DEVICE_SPLIT_ENROL_SESSION_MAX_AGE_MS}. Past that, only a new
 *   owner sign-in continues, with the same new id and keys.
 * - The server keeps no attempt identity: `attemptId` is local only.
 * - Different keys for an existing id answer 409. No answer of any kind makes
 *   this model mint a second new device id.
 * - A sign-out or revoke of the copied id is device-wide and would cut off the
 *   other computer: {@link nexusDeviceSplitOldDeviceRequests} is empty in
 *   every state.
 *
 * Secrets (the quarantined copied entry, the new private keys, the new
 * credential's token) live in a private field of {@link NexusDeviceSplitRecord}.
 * `toJSON()`, `toString()`, `util.inspect` and every refusal show only
 * {@link redactNexusDeviceSplit}'s view. {@link exportNexusDeviceSplit} is the
 * one explicit path to them.
 *
 * @task T16823
 * @task T14975
 */

import type { NEXUS_REVOKED_REASONS } from '@cleocode/contracts/nexus-cloud.js';
import type {
  NexusDeviceSplitEnrolFailureKind,
  NexusDeviceSplitNextAction,
  NexusDeviceSplitOldDeviceRequest,
  NexusDeviceSplitPlan,
  NexusDeviceSplitPlanStep,
  NexusDeviceSplitRefusal,
  NexusDeviceSplitRefusalCode,
  NexusDeviceSplitServerRefusal,
  NexusDeviceSplitState,
  NexusDeviceSplitTimestamps,
  NexusDeviceSplitView,
} from '@cleocode/contracts/nexus-device-split.js';
import type {
  NexusDeviceCurrentCredential,
  NexusDeviceEntry,
  NexusDeviceKeys,
} from './nexus-device.js';

/** An E1 needs a device-flow session younger than this (15 minutes). */
export const NEXUS_DEVICE_SPLIT_ENROL_SESSION_MAX_AGE_MS = 15 * 60_000;

/** Version of {@link NexusDeviceSplitPlain}. */
export const NEXUS_DEVICE_SPLIT_RECORD_VERSION = 1;

/** The literal a caller passes to assert it means to destroy the quarantined copy. */
export const NEXUS_DEVICE_SPLIT_PURGE_ASSERTION = 'destroy-quarantined-copied-credential';

/** `revokedReason` of a 401 `credential-revoked`, or `null` when the server gave none. */
export type NexusDeviceSplitRevokedReason = (typeof NEXUS_REVOKED_REASONS)[number] | null;

/** The device file's entries, by origin then account, as the store holds them. */
export type NexusDeviceSplitDevices = Readonly<
  Record<string, Readonly<Record<string, NexusDeviceEntry>>>
>;

/** What E2 said about the copied credential before the split was prepared. */
export type NexusDeviceSplitOldCredentialProbe =
  | {
      /** 401 `credential-revoked`. */
      readonly status: 'revoked';
      /** Its `revokedReason`. */
      readonly revokedReason: NexusDeviceSplitRevokedReason;
    }
  | {
      /** E2 answered 200: the copied credential is the live one. */
      readonly status: 'live';
    }
  | {
      /** A timeout, a 5xx or any answer that does not settle it. */
      readonly status: 'unknown';
    };

/** The compare-and-swap precondition on the copied entry. */
export interface NexusDeviceSplitExpected {
  /** The copied device id. */
  readonly oldDeviceId: string;
  /** Server id of the copied credential. */
  readonly oldCredentialId: string;
}

/**
 * A split record as plain data, SECRETS INCLUDED: the schema a later stage
 * seals to disk. Never print or log one.
 */
export interface NexusDeviceSplitPlain {
  /** {@link NEXUS_DEVICE_SPLIT_RECORD_VERSION}. */
  readonly version: 1;
  /** Local id of the attempt; the server ignores it. */
  readonly attemptId: string;
  /** API origin of the account. */
  readonly origin: string;
  /** The account. */
  readonly userId: string;
  /** The copied device id. */
  readonly oldDeviceId: string;
  /** Server id of the copied credential. */
  readonly oldCredentialId: string;
  /** The copied entry, verbatim: an opaque secret. `null` once purged. */
  readonly quarantined: NexusDeviceEntry | null;
  /** The device id read from the local store when the attempt was prepared. */
  readonly observedLocalDeviceId: string;
  /** The one new device id of this attempt. */
  readonly newDeviceId: string;
  /** The new identity's key pairs, private keys included. */
  readonly newKeys: NexusDeviceKeys;
  /** The credential E1 issued for the new id, token included; `null` until issued. */
  readonly newCredential: NexusDeviceCurrentCredential | null;
  /** Where the attempt stands. */
  readonly state: NexusDeviceSplitState;
  /** E1 dispatches so far. */
  readonly sendCount: number;
  /** When the enrol session in use began; `null` before the first send. */
  readonly enrolSessionStartedAt: string | null;
  /** `revokedReason` of the copied credential's 401. */
  readonly displacedReason: NexusDeviceSplitRevokedReason;
  /** The definitive refusal, in state `refused`. */
  readonly serverRefusal: NexusDeviceSplitServerRefusal | null;
  /** Step times. */
  readonly timestamps: NexusDeviceSplitTimestamps;
}

/** What {@link prepareNexusDeviceSplit} and {@link planNexusDeviceSplit} take. */
export interface NexusDeviceSplitPrepareInput {
  /** Local id of the attempt: 8 to 64 of `A-Z a-z 0-9 _ -`. */
  readonly attemptId: string;
  /** API origin of the account. */
  readonly origin: string;
  /** The account. */
  readonly userId: string;
  /** The device file's entries, read under the store's lock. Never changed. */
  readonly devices: NexusDeviceSplitDevices;
  /** The copied identity the caller expects to find. */
  readonly expected: NexusDeviceSplitExpected;
  /** The device id the caller independently read from the local store. */
  readonly observedLocalDeviceId: string;
  /** What E2 said about the copied credential. */
  readonly oldCredential: NexusDeviceSplitOldCredentialProbe;
  /** The new device id, minted by the caller once. */
  readonly newDeviceId: string;
  /** The new key pairs, minted by the caller once. */
  readonly newKeys: NexusDeviceKeys;
  /** Now (ISO 8601). */
  readonly at: string;
}

/** The outcome of one E1 for the new id. */
export type NexusDeviceSplitEnrolOutcome =
  | {
      /** E1 answered 200 or 201 with a credential. */
      readonly kind: 'issued';
      /** The device id the answer names. */
      readonly deviceId: string;
      /** The issued credential. */
      readonly credential: NexusDeviceCurrentCredential;
    }
  | {
      /** A timeout, a network error or a 5xx: the server may or may not have committed. */
      readonly kind: 'unknown';
    }
  | {
      /** The server rejected the session itself; nothing was committed by this send. */
      readonly kind: 'session-rejected';
    }
  | {
      /** A definitive refusal of the new id (a 409, a device limit, a bad proof). */
      readonly kind: 'refused';
      /** HTTP status. */
      readonly status: number;
      /** `details.reason`, or `null`. */
      readonly reason: string | null;
    };

/** The outcome of E2 with the new credential. */
export type NexusDeviceSplitVerifyOutcome =
  | {
      /** E2 answered 200. */
      readonly kind: 'confirmed';
      /** The account E2 named. */
      readonly userId: string;
      /** The device E2 named. */
      readonly deviceId: string;
      /** The calling credential's id. */
      readonly credentialId: string;
    }
  | {
      /** No answer that settles it. */
      readonly kind: 'unknown';
    }
  | {
      /** E2 refused the credential. */
      readonly kind: 'rejected';
    };

/** What a purge must prove before the quarantined copy is destroyed. */
export interface NexusDeviceSplitPurgeProof {
  /** The caller's explicit assertion: {@link NEXUS_DEVICE_SPLIT_PURGE_ASSERTION}. */
  readonly assertion: typeof NEXUS_DEVICE_SPLIT_PURGE_ASSERTION;
  /** The copied identity, compared again. */
  readonly expected: NexusDeviceSplitExpected;
  /**
   * A session-authenticated lookup of the COPIED device id, made after
   * install: it must be active and signed in later than the quarantined
   * credential was issued, so its holder has a credential of its own.
   */
  readonly otherHolder: {
    /** The device id looked up. */
    readonly deviceId: string;
    /** Its state on the server. */
    readonly state: 'active' | 'revoked';
    /** Time of its latest enrolment (ISO 8601). */
    readonly signedInAt: string;
  };
  /** E2 with the NEW credential, made after install. */
  readonly ownCredentialLive: {
    /** The device E2 named. */
    readonly deviceId: string;
    /** The calling credential's id. */
    readonly credentialId: string;
  };
}

/**
 * An event of one split attempt. Every event after `prepared` names the send
 * or the credential it is about, so repeating it is a no-op.
 */
export type NexusDeviceSplitEvent =
  | {
      /** E1 for the new id is about to be dispatched; record this BEFORE sending. */
      readonly type: 'send';
      /** 1 for the first dispatch, then one more each time. */
      readonly sendNumber: number;
      /** When the device-flow session used for this dispatch began. */
      readonly enrolSessionStartedAt: string;
      /** Now. */
      readonly at: string;
    }
  | {
      /** The enrol session of the latest send reached its age limit with no answer. */
      readonly type: 'expire-session';
      /** The latest send. */
      readonly sendNumber: number;
      /** Now. */
      readonly at: string;
    }
  | {
      /** E1 ended. */
      readonly type: 'response';
      /** The send this outcome belongs to. */
      readonly sendNumber: number;
      /** Now. */
      readonly at: string;
      /** What happened. */
      readonly outcome: NexusDeviceSplitEnrolOutcome;
    }
  | {
      /** E2 with the new credential ended. */
      readonly type: 'verify';
      /** Now. */
      readonly at: string;
      /** What happened. */
      readonly outcome: NexusDeviceSplitVerifyOutcome;
    }
  | {
      /** Make the new identity the canonical one. */
      readonly type: 'install';
      /** Now. */
      readonly at: string;
      /** The canonical entry of the account as read under the lock, for the CAS. */
      readonly canonical: NexusDeviceEntry | null;
    }
  | {
      /** Destroy the quarantined copy. Sends nothing. */
      readonly type: 'purge';
      /** Now. */
      readonly at: string;
      /** The proof. */
      readonly proof: NexusDeviceSplitPurgeProof;
    };

/** What a transition returns: the record (changed or not), or a typed refusal with no change. */
export type NexusDeviceSplitResult =
  | {
      /** Accepted. */
      readonly ok: true;
      /** The record: a new one when `changed`, else the very same object. */
      readonly record: NexusDeviceSplitRecord;
      /** `false` for a repeat or an outcome that settles nothing. */
      readonly changed: boolean;
    }
  | {
      /** Refused. */
      readonly ok: false;
      /** Why. */
      readonly refusal: NexusDeviceSplitRefusal;
      /** The unchanged record, or `null` when none exists yet. */
      readonly record: NexusDeviceSplitRecord | null;
    };

// ---------- the record ----------

const INSPECT = Symbol.for('nodejs.util.inspect.custom');

let construct: (plain: NexusDeviceSplitPlain) => NexusDeviceSplitRecord;
let plainOf: (record: NexusDeviceSplitRecord) => NexusDeviceSplitPlain;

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
    construct = (plain) => new NexusDeviceSplitRecord(plain);
    plainOf = (record) => record.#plain;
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

/** A copy of `plain` with its own fields in one fixed order, so equal records serialise equally. */
function normalise(plain: NexusDeviceSplitPlain): NexusDeviceSplitPlain {
  const t = plain.timestamps;
  return structuredClone({
    version: NEXUS_DEVICE_SPLIT_RECORD_VERSION,
    attemptId: plain.attemptId,
    origin: plain.origin,
    userId: plain.userId,
    oldDeviceId: plain.oldDeviceId,
    oldCredentialId: plain.oldCredentialId,
    quarantined: plain.quarantined,
    observedLocalDeviceId: plain.observedLocalDeviceId,
    newDeviceId: plain.newDeviceId,
    newKeys: plain.newKeys,
    newCredential: plain.newCredential,
    state: plain.state,
    sendCount: plain.sendCount,
    enrolSessionStartedAt: plain.enrolSessionStartedAt,
    displacedReason: plain.displacedReason,
    serverRefusal: plain.serverRefusal
      ? { status: plain.serverRefusal.status, reason: plain.serverRefusal.reason }
      : null,
    timestamps: {
      preparedAt: t.preparedAt,
      firstSentAt: t.firstSentAt,
      lastSentAt: t.lastSentAt,
      sessionExpiredAt: t.sessionExpiredAt,
      issuedAt: t.issuedAt,
      verifiedAt: t.verifiedAt,
      installedAt: t.installedAt,
      purgedAt: t.purgedAt,
      refusedAt: t.refusedAt,
    },
  });
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const NEXT: Readonly<Record<NexusDeviceSplitState, NexusDeviceSplitNextAction>> = {
  prepared: 'send-enrol',
  sent: 'await-answer-or-resend',
  'session-expired': 'owner-sign-in',
  issued: 'verify-credential',
  verified: 'install-identity',
  installed: 'purge-when-proven',
  purged: 'none',
  refused: 'none',
};

function viewOf(p: NexusDeviceSplitPlain): NexusDeviceSplitView {
  return {
    attemptId: p.attemptId,
    origin: p.origin,
    userId: p.userId,
    oldDeviceId: p.oldDeviceId,
    oldCredentialId: p.oldCredentialId,
    observedLocalDeviceId: p.observedLocalDeviceId,
    newDeviceId: p.newDeviceId,
    newPublicKeys: {
      encryption: p.newKeys.encryption.publicKey,
      signing: p.newKeys.signing.publicKey,
    },
    newCredentialId: p.newCredential?.credentialId ?? null,
    state: p.state,
    sendCount: p.sendCount,
    enrolSessionStartedAt: p.enrolSessionStartedAt,
    displacedReason: p.displacedReason,
    serverRefusal: p.serverRefusal ? { ...p.serverRefusal } : null,
    timestamps: { ...p.timestamps },
    quarantine: p.quarantined === null ? 'destroyed' : 'held',
    next: NEXT[p.state],
  };
}

// ---------- refusals and input checks ----------

/** Fixed text per code. Nothing is interpolated: no input can reach a message. */
const MESSAGES: Readonly<Record<NexusDeviceSplitRefusalCode, string>> = {
  'invalid-input': 'an id, time, key or credential is malformed',
  'account-missing': 'the device store holds no entry for this origin and account',
  'cas-mismatch': 'the stored entry is not the expected copied device and credential',
  'pending-operation':
    'the copied entry holds a pending, retired, race-candidate or enrolment slot; settle it first',
  'old-credential-not-displaced':
    'the copied credential was not shown to be displaced by another enrolment',
  'new-identity-not-fresh': 'the new device id or keys repeat the copied identity',
  'state-forbids': "this event has no transition from the attempt's state",
  'send-out-of-order': 'the send number does not follow the sends on record',
  'enrol-session-expired':
    'the enrol session is too old to send or to adopt an answer; a new owner sign-in is needed',
  'enrol-session-not-newer': 'a new owner sign-in must start after the session on record',
  'enrol-session-still-fresh': 'the enrol session has not reached its age limit',
  'superseded-response':
    'this belongs to an older send; a later send may have displaced its credential',
  'device-mismatch': 'the enrolment answer names another device id',
  'verification-mismatch': 'the verification names another account, device or credential',
  'issued-credential-rejected': 'the server refused the issued credential',
  'proof-insufficient':
    'the purge proof does not show the other holder on its own credential and this device on its new one',
  'event-unknown': 'not an event of the split model',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ATTEMPT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** The same leaves `nexus-device.ts` validates; repeated so this module imports nothing at run time. */
const KEY = /^[A-Za-z0-9+/]{43}=$/;
const CREDENTIAL = /^cnx_d1_[A-Za-z0-9_-]{43}$/;
const DISPLACED_REASONS: readonly NexusDeviceSplitRevokedReason[] = ['reenrolled', 'rotated', null];
const SESSION_REJECTED_403: readonly string[] = [
  'session-not-fresh',
  'device-flow-session-required',
  'session-required',
  'bearer-session-required',
];
const STATE_LIST: readonly NexusDeviceSplitState[] = [
  'prepared',
  'sent',
  'session-expired',
  'issued',
  'verified',
  'installed',
  'purged',
  'refused',
];
const HOLDS_CREDENTIAL: readonly NexusDeviceSplitState[] = [
  'issued',
  'verified',
  'installed',
  'purged',
];
const NO_REQUESTS: readonly NexusDeviceSplitOldDeviceRequest[] = Object.freeze([]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Milliseconds of an ISO 8601 time, or `null` when it is not one. */
function timeOf(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isSendNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isKeys(value: unknown): value is NexusDeviceKeys {
  if (!isObject(value)) return false;
  return [value['encryption'], value['signing']].every(
    (pair) =>
      isObject(pair) &&
      typeof pair['publicKey'] === 'string' &&
      KEY.test(pair['publicKey']) &&
      typeof pair['privateKey'] === 'string' &&
      KEY.test(pair['privateKey']),
  );
}

function isCredential(value: unknown): value is NexusDeviceCurrentCredential {
  return (
    isObject(value) &&
    isUuid(value['credentialId']) &&
    typeof value['token'] === 'string' &&
    CREDENTIAL.test(value['token']) &&
    (value['profile'] === 'device' || value['profile'] === 'read-only') &&
    Array.isArray(value['scopes']) &&
    value['scopes'].every((s) => typeof s === 'string') &&
    timeOf(value['createdAt']) !== null
  );
}

/** Any slot that means an operation on the entry is unsettled (as the hold of `nexus-device.ts` judges it). */
function hasPendingOperation(entry: NexusDeviceEntry): boolean {
  return (
    entry.pending !== null ||
    entry.pendingSignOut !== null ||
    entry.pendingRevoke !== null ||
    (entry.retired ?? []).length > 0 ||
    entry.raceCandidate != null ||
    entry.enrolIntent != null
  );
}

/** The CAS on an entry: the expected device and credential, and no unsettled slot. */
function casRefusal(
  entry: NexusDeviceEntry | null | undefined,
  expected: NexusDeviceSplitExpected,
): NexusDeviceSplitRefusalCode | null {
  if (!isObject(entry)) return 'account-missing';
  if (entry.deviceId !== expected.oldDeviceId) return 'cas-mismatch';
  if (!isObject(entry.current) || entry.current.credentialId !== expected.oldCredentialId) {
    return 'cas-mismatch';
  }
  return hasPendingOperation(entry) ? 'pending-operation' : null;
}

function refusalOf(
  code: NexusDeviceSplitRefusalCode,
  state: NexusDeviceSplitState | null,
): NexusDeviceSplitRefusal {
  return { code, state, message: MESSAGES[code] };
}

function refuse(
  code: NexusDeviceSplitRefusalCode,
  record: NexusDeviceSplitRecord | null,
): NexusDeviceSplitResult {
  return { ok: false, refusal: refusalOf(code, record ? record.state : null), record };
}

function unchanged(record: NexusDeviceSplitRecord): NexusDeviceSplitResult {
  return { ok: true, record, changed: false };
}

function advance(
  record: NexusDeviceSplitRecord,
  patch: Partial<Omit<NexusDeviceSplitPlain, 'timestamps'>>,
  times: Partial<NexusDeviceSplitTimestamps>,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  return {
    ok: true,
    record: construct({ ...p, ...patch, timestamps: { ...p.timestamps, ...times } }),
    changed: true,
  };
}

// ---------- prepare ----------

/** The copied entry of a prepare input, or why the input is refused. */
function checkPrepare(
  input: NexusDeviceSplitPrepareInput,
): { readonly entry: NexusDeviceEntry } | NexusDeviceSplitRefusalCode {
  if (
    !isObject(input) ||
    typeof input.attemptId !== 'string' ||
    !ATTEMPT_ID.test(input.attemptId) ||
    !isText(input.origin) ||
    !isText(input.userId) ||
    !isObject(input.devices) ||
    !isObject(input.expected) ||
    !isUuid(input.expected.oldDeviceId) ||
    !isUuid(input.expected.oldCredentialId) ||
    !isUuid(input.observedLocalDeviceId) ||
    !isObject(input.oldCredential) ||
    !isUuid(input.newDeviceId) ||
    !isKeys(input.newKeys) ||
    timeOf(input.at) === null
  ) {
    return 'invalid-input';
  }
  const ofOrigin = Object.hasOwn(input.devices, input.origin)
    ? input.devices[input.origin]
    : undefined;
  const entry =
    isObject(ofOrigin) && Object.hasOwn(ofOrigin, input.userId)
      ? ofOrigin[input.userId]
      : undefined;
  if (!isObject(entry)) return 'account-missing';
  if (input.observedLocalDeviceId !== input.expected.oldDeviceId) return 'cas-mismatch';
  const cas = casRefusal(entry, input.expected);
  if (cas !== null) return cas;
  const probe = input.oldCredential;
  if (probe.status !== 'revoked' || !DISPLACED_REASONS.includes(probe.revokedReason)) {
    return 'old-credential-not-displaced';
  }
  if (input.newDeviceId === entry.deviceId) return 'new-identity-not-fresh';
  const copied = entry.keys
    ? [
        entry.keys.encryption.publicKey,
        entry.keys.encryption.privateKey,
        entry.keys.signing.publicKey,
        entry.keys.signing.privateKey,
      ]
    : [];
  const fresh = [
    input.newKeys.encryption.publicKey,
    input.newKeys.encryption.privateKey,
    input.newKeys.signing.publicKey,
    input.newKeys.signing.privateKey,
  ];
  if (fresh.some((key) => copied.includes(key))) return 'new-identity-not-fresh';
  return { entry };
}

/**
 * Start a split: quarantine the copied entry verbatim and bind the attempt
 * to one new device id and key set. Sends nothing and changes no entry.
 *
 * Refuses, with no record, unless the entry is exactly the expected copied
 * device and credential, holds no pending, retired, race-candidate or intent
 * slot, its credential was displaced (401 `credential-revoked` with reason
 * `reenrolled`, `rotated` or none), and the new id and keys are fresh.
 *
 * @param input - The attempt, the device entries and the evidence.
 * @returns The `prepared` record, or a typed refusal.
 */
export function prepareNexusDeviceSplit(
  input: NexusDeviceSplitPrepareInput,
): NexusDeviceSplitResult {
  try {
    const checked = checkPrepare(input);
    if (typeof checked === 'string') return refuse(checked, null);
    const probe = input.oldCredential;
    const record = construct({
      version: NEXUS_DEVICE_SPLIT_RECORD_VERSION,
      attemptId: input.attemptId,
      origin: input.origin,
      userId: input.userId,
      oldDeviceId: input.expected.oldDeviceId,
      oldCredentialId: input.expected.oldCredentialId,
      quarantined: checked.entry,
      observedLocalDeviceId: input.observedLocalDeviceId,
      newDeviceId: input.newDeviceId,
      newKeys: input.newKeys,
      newCredential: null,
      state: 'prepared',
      sendCount: 0,
      enrolSessionStartedAt: null,
      displacedReason: probe.status === 'revoked' ? probe.revokedReason : null,
      serverRefusal: null,
      timestamps: {
        preparedAt: input.at,
        firstSentAt: null,
        lastSentAt: null,
        sessionExpiredAt: null,
        issuedAt: null,
        verifiedAt: null,
        installedAt: null,
        purgedAt: null,
        refusedAt: null,
      },
    });
    return { ok: true, record, changed: true };
  } catch {
    return refuse('invalid-input', null);
  }
}

// ---------- transitions ----------

type EventOf<T extends NexusDeviceSplitEvent['type']> = Extract<
  NexusDeviceSplitEvent,
  { readonly type: T }
>;

function onSend(record: NexusDeviceSplitRecord, event: EventOf<'send'>): NexusDeviceSplitResult {
  const p = plainOf(record);
  const now = timeOf(event.at);
  const started = timeOf(event.enrolSessionStartedAt);
  if (!isSendNumber(event.sendNumber) || now === null || started === null) {
    return refuse('invalid-input', record);
  }
  // A send already on record: a repeat.
  if (event.sendNumber <= p.sendCount) return unchanged(record);
  if (event.sendNumber !== p.sendCount + 1) return refuse('send-out-of-order', record);
  if (p.state !== 'prepared' && p.state !== 'sent' && p.state !== 'session-expired') {
    return refuse('state-forbids', record);
  }
  if (now < started) return refuse('invalid-input', record);
  const onRecord = timeOf(p.enrolSessionStartedAt);
  if (onRecord !== null) {
    const sameSession = event.enrolSessionStartedAt === p.enrolSessionStartedAt;
    // After an expiry only a NEW sign-in continues; a different session must be a later one.
    if (sameSession ? p.state === 'session-expired' : started <= onRecord) {
      return refuse('enrol-session-not-newer', record);
    }
  }
  if (now - started >= NEXUS_DEVICE_SPLIT_ENROL_SESSION_MAX_AGE_MS) {
    return refuse('enrol-session-expired', record);
  }
  // The new device id and keys are never touched: every send enrols the same identity.
  return advance(
    record,
    {
      state: 'sent',
      sendCount: event.sendNumber,
      enrolSessionStartedAt: event.enrolSessionStartedAt,
    },
    { firstSentAt: p.timestamps.firstSentAt ?? event.at, lastSentAt: event.at },
  );
}

function onExpireSession(
  record: NexusDeviceSplitRecord,
  event: EventOf<'expire-session'>,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const now = timeOf(event.at);
  if (!isSendNumber(event.sendNumber) || now === null) return refuse('invalid-input', record);
  if (event.sendNumber > p.sendCount) return refuse('send-out-of-order', record);
  if (event.sendNumber < p.sendCount) return refuse('superseded-response', record);
  if (p.state === 'session-expired') return unchanged(record);
  if (p.state !== 'sent') return refuse('state-forbids', record);
  const started = timeOf(p.enrolSessionStartedAt);
  if (started === null) return refuse('invalid-input', record);
  if (now - started < NEXUS_DEVICE_SPLIT_ENROL_SESSION_MAX_AGE_MS) {
    return refuse('enrol-session-still-fresh', record);
  }
  return advance(record, { state: 'session-expired' }, { sessionExpiredAt: event.at });
}

function onResponse(
  record: NexusDeviceSplitRecord,
  event: EventOf<'response'>,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const outcome = event.outcome;
  if (!isSendNumber(event.sendNumber) || timeOf(event.at) === null || !isObject(outcome)) {
    return refuse('invalid-input', record);
  }
  // No answer settles nothing: the attempt stays exactly where it is.
  if (outcome.kind === 'unknown') return unchanged(record);
  if (event.sendNumber > p.sendCount) return refuse('send-out-of-order', record);
  // E1 is not idempotent: a later send may have displaced what an older one issued.
  if (event.sendNumber < p.sendCount) return refuse('superseded-response', record);
  switch (outcome.kind) {
    case 'issued': {
      if (!isCredential(outcome.credential) || typeof outcome.deviceId !== 'string') {
        return refuse('invalid-input', record);
      }
      if (p.state === 'session-expired') return refuse('enrol-session-expired', record);
      if (p.state !== 'sent') {
        const held = p.newCredential;
        return held !== null &&
          held.credentialId === outcome.credential.credentialId &&
          held.token === outcome.credential.token
          ? unchanged(record)
          : refuse('state-forbids', record);
      }
      if (outcome.deviceId !== p.newDeviceId) return refuse('device-mismatch', record);
      return advance(
        record,
        { state: 'issued', newCredential: outcome.credential },
        { issuedAt: event.at },
      );
    }
    case 'session-rejected': {
      if (p.state === 'session-expired') return unchanged(record);
      if (p.state !== 'sent') return refuse('state-forbids', record);
      return advance(record, { state: 'session-expired' }, { sessionExpiredAt: event.at });
    }
    case 'refused': {
      const reason = outcome.reason;
      if (!Number.isInteger(outcome.status) || (reason !== null && typeof reason !== 'string')) {
        return refuse('invalid-input', record);
      }
      if (p.state === 'refused') {
        return p.serverRefusal?.status === outcome.status && p.serverRefusal.reason === reason
          ? unchanged(record)
          : refuse('state-forbids', record);
      }
      if (p.state !== 'sent') return refuse('state-forbids', record);
      // Definitive: the attempt ends here with its one device id. Nothing is re-minted.
      return advance(
        record,
        { state: 'refused', serverRefusal: { status: outcome.status, reason } },
        { refusedAt: event.at },
      );
    }
    default:
      return refuse('invalid-input', record);
  }
}

function onVerify(
  record: NexusDeviceSplitRecord,
  event: EventOf<'verify'>,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const outcome = event.outcome;
  if (timeOf(event.at) === null || !isObject(outcome)) return refuse('invalid-input', record);
  if (outcome.kind === 'unknown') return unchanged(record);
  if (outcome.kind === 'rejected') {
    return refuse(p.state === 'issued' ? 'issued-credential-rejected' : 'state-forbids', record);
  }
  if (outcome.kind !== 'confirmed') return refuse('invalid-input', record);
  if (p.newCredential === null || !HOLDS_CREDENTIAL.includes(p.state)) {
    return refuse('state-forbids', record);
  }
  if (
    outcome.userId !== p.userId ||
    outcome.deviceId !== p.newDeviceId ||
    outcome.credentialId !== p.newCredential.credentialId
  ) {
    return refuse('verification-mismatch', record);
  }
  if (p.state !== 'issued') return unchanged(record);
  return advance(record, { state: 'verified' }, { verifiedAt: event.at });
}

function onInstall(
  record: NexusDeviceSplitRecord,
  event: EventOf<'install'>,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  if (timeOf(event.at) === null) return refuse('invalid-input', record);
  if (p.state === 'installed' || p.state === 'purged') return unchanged(record);
  if (p.state !== 'verified') return refuse('state-forbids', record);
  const cas = casRefusal(event.canonical, {
    oldDeviceId: p.oldDeviceId,
    oldCredentialId: p.oldCredentialId,
  });
  if (cas !== null) return refuse(cas, record);
  return advance(record, { state: 'installed' }, { installedAt: event.at });
}

function onPurge(record: NexusDeviceSplitRecord, event: EventOf<'purge'>): NexusDeviceSplitResult {
  const p = plainOf(record);
  const proof = event.proof;
  if (timeOf(event.at) === null || !isObject(proof)) return refuse('invalid-input', record);
  if (p.state === 'purged') return unchanged(record);
  if (p.state !== 'installed') return refuse('state-forbids', record);
  if (proof.assertion !== NEXUS_DEVICE_SPLIT_PURGE_ASSERTION) {
    return refuse('proof-insufficient', record);
  }
  if (
    !isObject(proof.expected) ||
    proof.expected.oldDeviceId !== p.oldDeviceId ||
    proof.expected.oldCredentialId !== p.oldCredentialId
  ) {
    return refuse('cas-mismatch', record);
  }
  const other = proof.otherHolder;
  const own = proof.ownCredentialLive;
  const copiedIssuedAt = timeOf(p.quarantined?.current?.createdAt);
  const otherSignedInAt = isObject(other) ? timeOf(other.signedInAt) : null;
  if (
    !isObject(other) ||
    !isObject(own) ||
    p.newCredential === null ||
    copiedIssuedAt === null ||
    otherSignedInAt === null ||
    other.deviceId !== p.oldDeviceId ||
    other.state !== 'active' ||
    // A later enrolment of the copied id: its holder has a credential that is not this copy.
    otherSignedInAt <= copiedIssuedAt ||
    own.deviceId !== p.newDeviceId ||
    own.credentialId !== p.newCredential.credentialId
  ) {
    return refuse('proof-insufficient', record);
  }
  // Destroying the copy is local: no request, for any device.
  return advance(record, { state: 'purged', quarantined: null }, { purgedAt: event.at });
}

/**
 * Apply one event to a split record.
 *
 * Every transition is monotonic and idempotent: the record only moves
 * forward (`prepared`, `sent` or `session-expired`, `issued`, `verified`,
 * `installed`, `purged`; or `refused` from `sent`), and repeating an accepted
 * event returns the very same record. A new owner sign-in moves
 * `session-expired` back to `sent` with the same new device id and keys. No
 * event restores the copied identity, changes the new device id or keys, or
 * produces a request for the copied device. A refusal changes nothing. This
 * function never throws.
 *
 * @param record - The attempt.
 * @param event - What happened, or is about to be sent.
 * @returns The record (new when `changed`), or a typed refusal with the unchanged record.
 */
export function applyNexusDeviceSplitEvent(
  record: NexusDeviceSplitRecord,
  event: NexusDeviceSplitEvent,
): NexusDeviceSplitResult {
  try {
    if (!isObject(event)) return refuse('event-unknown', record);
    switch (event.type) {
      case 'send':
        return onSend(record, event);
      case 'expire-session':
        return onExpireSession(record, event);
      case 'response':
        return onResponse(record, event);
      case 'verify':
        return onVerify(record, event);
      case 'install':
        return onInstall(record, event);
      case 'purge':
        return onPurge(record, event);
      default:
        return refuse('event-unknown', record);
    }
  } catch {
    return refuse('invalid-input', record);
  }
}

/**
 * Classify a failed E1 for the new id into the outcome kind to report.
 *
 * - `unknown`: no answer, a 5xx, 408 or 429: the server may have committed.
 * - `session-rejected`: a 401, or a 403 about the session: a new owner sign-in is needed.
 * - `refused`: any other 4xx (a 409, a device limit, a bad proof): definitive.
 *
 * @param status - HTTP status, or `null` for a transport failure.
 * @param reason - `details.reason`, or `null`.
 * @returns The outcome kind.
 */
export function classifyNexusDeviceSplitEnrolFailure(
  status: number | null,
  reason: string | null,
): NexusDeviceSplitEnrolFailureKind {
  if (status === null || status >= 500 || status === 408 || status === 429) return 'unknown';
  if (status === 401) return 'session-rejected';
  if (status === 403 && reason !== null && SESSION_REJECTED_403.includes(reason)) {
    return 'session-rejected';
  }
  return status >= 400 ? 'refused' : 'unknown';
}

// ---------- what callers derive from a record ----------

/**
 * The requests to send for the COPIED device, derived from a record: none, in
 * every state. A sign-out or revoke of that id is device-wide and would cut
 * off the other computer, and an E1 for it would displace that computer's
 * credential. Whatever retries pending device ends must take its list for a
 * split's old device from here.
 *
 * @param _record - The attempt, in any state.
 * @returns An empty list.
 */
export function nexusDeviceSplitOldDeviceRequests(
  _record: NexusDeviceSplitRecord,
): readonly NexusDeviceSplitOldDeviceRequest[] {
  return NO_REQUESTS;
}

/**
 * The canonical device entries a record implies. Before `installed` they are
 * the entries passed in (the same object: nothing is written). From
 * `installed` on, the account's slot holds the new identity alone: its id,
 * keys and credential, with no retired, pending or race slot and nothing of
 * the copied device. Every other entry is returned as the same object.
 *
 * @param record - The attempt.
 * @param devices - The device file's entries. Never edited.
 * @returns The entries to hold; the input itself when nothing changes.
 */
export function nexusDeviceSplitCanonicalDevices(
  record: NexusDeviceSplitRecord,
  devices: NexusDeviceSplitDevices,
): NexusDeviceSplitDevices {
  const p = plainOf(record);
  if ((p.state !== 'installed' && p.state !== 'purged') || p.newCredential === null) {
    return devices;
  }
  const entry: NexusDeviceEntry = {
    deviceId: p.newDeviceId,
    createdAt: p.timestamps.preparedAt,
    keys: structuredClone(p.newKeys),
    current: structuredClone(p.newCredential),
    pending: null,
    pendingSignOut: null,
    pendingRevoke: null,
  };
  return { ...devices, [p.origin]: { ...devices[p.origin], [p.userId]: entry } };
}

/**
 * The secret-free view of a record, for diagnostics and envelopes.
 *
 * @param record - The attempt.
 * @returns Ids, public keys, counters and times only.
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

/** Whether a plain record's fields agree with each other and with its state. */
function isConsistent(plain: NexusDeviceSplitPlain): boolean {
  if (!isObject(plain) || !isObject(plain.timestamps)) return false;
  const t = plain.timestamps;
  const state = plain.state;
  if (
    plain.version !== NEXUS_DEVICE_SPLIT_RECORD_VERSION ||
    !STATE_LIST.includes(state) ||
    typeof plain.attemptId !== 'string' ||
    !ATTEMPT_ID.test(plain.attemptId) ||
    !isText(plain.origin) ||
    !isText(plain.userId) ||
    !isUuid(plain.oldDeviceId) ||
    !isUuid(plain.oldCredentialId) ||
    !isUuid(plain.observedLocalDeviceId) ||
    !isUuid(plain.newDeviceId) ||
    plain.newDeviceId === plain.oldDeviceId ||
    !isKeys(plain.newKeys) ||
    !Number.isInteger(plain.sendCount) ||
    plain.sendCount < 0 ||
    timeOf(t.preparedAt) === null
  ) {
    return false;
  }
  const times = [
    t.firstSentAt,
    t.lastSentAt,
    t.sessionExpiredAt,
    t.issuedAt,
    t.verifiedAt,
    t.installedAt,
    t.purgedAt,
    t.refusedAt,
    plain.enrolSessionStartedAt,
  ];
  if (times.some((time) => time !== null && timeOf(time) === null)) return false;
  const q = plain.quarantined;
  if (state === 'purged' ? q !== null : !isObject(q)) return false;
  if (
    q !== null &&
    (q.deviceId !== plain.oldDeviceId || q.current?.credentialId !== plain.oldCredentialId)
  ) {
    return false;
  }
  const sent = state !== 'prepared';
  if (sent !== plain.sendCount > 0 || sent !== (plain.enrolSessionStartedAt !== null)) {
    return false;
  }
  if (sent !== (t.firstSentAt !== null) || sent !== (t.lastSentAt !== null)) return false;
  const holds = HOLDS_CREDENTIAL.includes(state);
  if (holds !== (plain.newCredential !== null) || holds !== (t.issuedAt !== null)) return false;
  if (plain.newCredential !== null && !isCredential(plain.newCredential)) return false;
  const refused = state === 'refused';
  if (refused !== (plain.serverRefusal !== null) || refused !== (t.refusedAt !== null)) {
    return false;
  }
  if (state === 'session-expired' && t.sessionExpiredAt === null) return false;
  const verified = state === 'verified' || state === 'installed' || state === 'purged';
  const installed = state === 'installed' || state === 'purged';
  return (
    verified === (t.verifiedAt !== null) &&
    installed === (t.installedAt !== null) &&
    (state === 'purged') === (t.purgedAt !== null)
  );
}

/**
 * Rebuild a record from plain data (as {@link exportNexusDeviceSplit} gave
 * it). Refuses data whose fields contradict its state; the refusal quotes
 * nothing. Unsealing and schema validation of the file belong to the caller.
 *
 * @param plain - The record's data, secrets included.
 * @returns The record, or `invalid-input`.
 */
export function restoreNexusDeviceSplit(plain: NexusDeviceSplitPlain): NexusDeviceSplitResult {
  try {
    if (!isConsistent(plain)) return refuse('invalid-input', null);
    return { ok: true, record: construct(plain), changed: false };
  } catch {
    return refuse('invalid-input', null);
  }
}

// ---------- dry run ----------

const NEVER_DONE: readonly string[] = Object.freeze([
  'no sign-out, revoke or enrolment request for the copied device id',
  'no second new device id: every retry enrols the same one with the same keys',
  'no return to the copied identity once the new one is installed',
  'no project link, push, pull, restore or mailbox change',
]);

function planSteps(newDeviceId: string): NexusDeviceSplitPlanStep[] {
  return [
    {
      step: 'quarantine',
      description:
        'keep the copied device entry, sealed and untouched, and record the new device id and keys',
      request: null,
      deviceId: null,
    },
    {
      step: 'enrol-new-device',
      description:
        'enrol the new device id with a fresh owner sign-in; a lost answer is retried with the same id and keys within 15 minutes, and the retry credential is the one kept',
      request: 'POST /v1/devices/enroll',
      deviceId: newDeviceId,
    },
    {
      step: 'verify',
      description: 'confirm the new credential, device and account',
      request: 'GET /v1/whoami',
      deviceId: newDeviceId,
    },
    {
      step: 'install',
      description:
        'make the new identity the stored one; the copied entry stays quarantined and nothing is sent',
      request: null,
      deviceId: null,
    },
    {
      step: 'purge',
      description:
        'optional and explicit: destroy the quarantined copy once the other computer is shown to hold its own credential; nothing is sent',
      request: null,
      deviceId: null,
    },
  ];
}

/**
 * Describe what a split WOULD do, without doing it: the same preconditions
 * as {@link prepareNexusDeviceSplit}, the steps in order, and the requests
 * each would send. The plan holds no secret and changes nothing.
 *
 * @param input - What a prepare would take.
 * @returns The plan; `feasible: false` with the refusal when a precondition fails.
 */
export function planNexusDeviceSplit(input: NexusDeviceSplitPrepareInput): NexusDeviceSplitPlan {
  let checked: ReturnType<typeof checkPrepare>;
  try {
    checked = checkPrepare(input);
  } catch {
    checked = 'invalid-input';
  }
  const origin = isObject(input) && typeof input.origin === 'string' ? input.origin : '';
  const userId = isObject(input) && typeof input.userId === 'string' ? input.userId : '';
  if (typeof checked === 'string') {
    return {
      feasible: false,
      refusal: refusalOf(checked, null),
      origin,
      userId,
      oldDeviceId: null,
      oldCredentialId: null,
      newDeviceId: null,
      steps: [],
      oldDeviceRequests: NO_REQUESTS,
      never: NEVER_DONE,
    };
  }
  return {
    feasible: true,
    refusal: null,
    origin,
    userId,
    oldDeviceId: input.expected.oldDeviceId,
    oldCredentialId: input.expected.oldCredentialId,
    newDeviceId: input.newDeviceId,
    steps: planSteps(input.newDeviceId),
    oldDeviceRequests: NO_REQUESTS,
    never: NEVER_DONE,
  };
}
