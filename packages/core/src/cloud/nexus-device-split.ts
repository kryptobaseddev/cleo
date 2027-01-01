/**
 * Splitting a copied Cleo Nexus device: the pure state model (T16823, T14975).
 *
 * A CLEO home copied to a second computer carries the first computer's device
 * id, keys and credential. A login on either copy re-enrols that one id and
 * displaces the other copy's credential. The split gives this copy its own
 * device identity and never asks the server anything about the copied one.
 *
 * This module is INERT. Its only run-time imports are a hash function and the
 * closed code lists of `@cleocode/contracts`. It reads no file, opens no
 * socket, reads no clock and no environment: every time and every server
 * fact is an input. Nothing calls it. A later stage seals the record beside
 * the copied-device hold of the device store and performs the requests; this
 * stage defines the record, its transitions and the properties those callers
 * rely on.
 *
 * Server facts the transitions encode (read from the server source):
 *
 * - E1 (`POST /v1/devices/enroll`) is not idempotent and not ordered. The same
 *   id and keys sent twice issue two credentials, and the one that commits
 *   last revokes the other, whichever was sent first. So the answer to a
 *   send proves nothing once a second send exists: a credential is taken
 *   from the ONLY send, or from an identity the server itself stated for the
 *   attempt, never from "the last answer". Today's server cannot state that,
 *   so after a lost answer the attempt is held ({@link applyNexusDeviceSplitEvent}).
 * - E1 accepts any device-flow session of the owner at most 15 minutes old.
 *   It need not be the session an earlier send used.
 * - E2 (`GET /v1/whoami`) names the calling credential's id only to a device
 *   credential, and it changes server state (last use, a rotation
 *   predecessor's grace). A call made with the COPIED credential is therefore
 *   never asked for and never accepted as an observation.
 * - `GET /v1/devices/:deviceId` (owner session) gives key fingerprints and the
 *   current credential's issuance time, but no credential id and no
 *   generation. Without generation facts the quarantined copy is never
 *   destroyed.
 * - An owner session can sign out or revoke any device by id. No state of
 *   this model describes such a request, or any other, for the copied device
 *   ({@link nexusDeviceSplitOldDeviceRequests}).
 *
 * Secrets (the quarantined copied entry, the new private keys, the new
 * credential's token) live in private fields. `toJSON()`, `toString()`,
 * `util.inspect` and every refusal show only {@link redactNexusDeviceSplit}'s
 * view; {@link exportNexusDeviceSplit} is the one explicit path to them.
 *
 * @task T16823
 * @task T14975
 */

import { createHash } from 'node:crypto';
import {
  NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES,
  NEXUS_DEVICE_SPLIT_STATES,
  type NexusDeviceSplitEnrolFailureKind,
  type NexusDeviceSplitHoldReason,
  type NexusDeviceSplitKeyFingerprints,
  type NexusDeviceSplitNextAction,
  type NexusDeviceSplitOldDeviceRequest,
  type NexusDeviceSplitPlan,
  type NexusDeviceSplitPlanStep,
  type NexusDeviceSplitRefusal,
  type NexusDeviceSplitRefusalCode,
  type NexusDeviceSplitServerContract,
  type NexusDeviceSplitServerRefusal,
  type NexusDeviceSplitServerRefusalCode,
  type NexusDeviceSplitState,
  type NexusDeviceSplitTimestamps,
  type NexusDeviceSplitView,
} from '@cleocode/contracts/nexus-device-split.js';
import type {
  NexusDeviceCurrentCredential,
  NexusDeviceEntry,
  NexusDeviceKeys,
} from './nexus-device.js';

// ---------- limits ----------

/** How old each kind of observation may be, and how far two clocks may differ. */
export interface NexusDeviceSplitLimits {
  /** An E1 is not sent on a session this old or older (the server refuses one older than this). */
  readonly enrolSessionMaxAgeMs: number;
  /** The received error that showed the copied credential dead. */
  readonly oldCredentialObservationMaxAgeMs: number;
  /** The owner's assertion that this home is a copy. */
  readonly copyEvidenceMaxAgeMs: number;
  /** The owner's device list. */
  readonly deviceListMaxAgeMs: number;
  /** An enrolment intent status. */
  readonly intentStatusMaxAgeMs: number;
  /** An E2 answer for the new credential. */
  readonly whoamiMaxAgeMs: number;
  /** The device reads of a reconciliation. */
  readonly reconciliationMaxAgeMs: number;
  /** How far the server's clock may differ from the local one. */
  readonly serverClockSkewToleranceMs: number;
}

/** The default limits. Pass `{ limits }` to a function to narrow or widen one. */
export const NEXUS_DEVICE_SPLIT_LIMITS: NexusDeviceSplitLimits = Object.freeze({
  enrolSessionMaxAgeMs: 15 * 60_000,
  oldCredentialObservationMaxAgeMs: 5 * 60_000,
  copyEvidenceMaxAgeMs: 15 * 60_000,
  deviceListMaxAgeMs: 5 * 60_000,
  intentStatusMaxAgeMs: 2 * 60_000,
  whoamiMaxAgeMs: 2 * 60_000,
  reconciliationMaxAgeMs: 2 * 60_000,
  serverClockSkewToleranceMs: 5 * 60_000,
});

/** Options of the model's functions. */
export interface NexusDeviceSplitOptions {
  /** Limits that replace the defaults. */
  readonly limits?: Partial<NexusDeviceSplitLimits>;
}

/** Version of {@link NexusDeviceSplitPlain}. */
export const NEXUS_DEVICE_SPLIT_RECORD_VERSION = 1;

/** The literal a caller passes to assert it means to destroy the quarantined copy. */
export const NEXUS_DEVICE_SPLIT_PURGE_ASSERTION = 'destroy-quarantined-copied-credential';

// ---------- inputs ----------

/** The device file's entries, by origin then account, as the store holds them. */
export type NexusDeviceSplitDevices = Readonly<
  Record<string, Readonly<Record<string, NexusDeviceEntry>>>
>;

/**
 * The canonical slot of the account, as read under the store's lock. An
 * absent slot is its own variant; anything else that is not a verified read
 * is refused, never treated as empty.
 */
export type NexusDeviceSplitSlot =
  | {
      /** The store holds no entry for the origin and account. */
      readonly kind: 'absent';
      /** The read happened under the store's lock. */
      readonly readUnderLock: true;
    }
  | {
      /** The store holds this entry. */
      readonly kind: 'present';
      /** The read happened under the store's lock. */
      readonly readUnderLock: true;
      /** The entry, verbatim. */
      readonly entry: NexusDeviceEntry;
    };

/** What the server reports about one device to its owner's session. */
export interface NexusDeviceSplitDeviceFacts {
  /** The device id. */
  readonly deviceId: string;
  /** Its state. */
  readonly state: 'active' | 'signed-out' | 'revoked';
  /** Fingerprints of its keys. */
  readonly keys: NexusDeviceSplitKeyFingerprints;
  /** Its current credential's access, or `null` when it is not signed in. */
  readonly access: {
    /** The credential's profile. */
    readonly profile: string;
    /** The credential's scopes. */
    readonly scopes: readonly string[];
    /** The credential's server issuance time. */
    readonly signedInAt: string;
    /** When it expires if left idle. */
    readonly idleExpiresAt: string;
  } | null;
  /** The server's generation or issuance identifier, `null` when it supplies none. */
  readonly generation: string | null;
}

/**
 * What is known about the copied credential, and HOW it became known. Only
 * an error the client already received, carrying an explicit reason, lets a
 * split start.
 */
export type NexusDeviceSplitOldCredentialObservation =
  | {
      /** A 401 this home already received in ordinary use. */
      readonly source: 'received-error';
      /** When it was received. */
      readonly observedAt: string;
      /** 401 `credential-revoked`. */
      readonly kind: 'revoked';
      /** Its `revokedReason`. */
      readonly revokedReason: 'reenrolled' | 'rotated' | 'signed-out' | 'revoked';
    }
  | {
      /** A session-authenticated read of the copied device. Not sufficient alone. */
      readonly source: 'session-read';
      /** When it was read. */
      readonly observedAt: string;
      /** What the server reported. */
      readonly device: NexusDeviceSplitDeviceFacts;
    }
  | {
      /** A new call made with the copied credential. Always refused. */
      readonly source: 'probe-with-old-credential';
    }
  | {
      /** Nothing was observed. */
      readonly source: 'none';
      /** Why. */
      readonly cause:
        | 'io-error'
        | 'corrupt-read'
        | 'unsafe-read'
        | 'network-failure'
        | 'untyped-refusal';
    };

/** Trusted evidence, separate from the credential's state, that this home is a physical copy. */
export interface NexusDeviceSplitCopyEvidence {
  /** The owner explicitly asserted it. */
  readonly ownerAsserted: true;
  /** The attempt the assertion is bound to. */
  readonly attemptId: string;
  /** When the owner asserted it. */
  readonly assertedAt: string;
  /** Whether this computer's physical identity differs from the device's recorded one. */
  readonly physicalIdentity: 'mismatch' | 'unknown' | 'match';
}

/** The owner's devices, as a session-authenticated list gave them. */
export interface NexusDeviceSplitExistingDevices {
  /** How the list was obtained. */
  readonly source: 'session-device-list';
  /** When. */
  readonly observedAt: string;
  /** Every device of the account. */
  readonly devices: ReadonlyArray<{
    /** The device id. */
    readonly deviceId: string;
    /** Fingerprints of its keys. */
    readonly keys: NexusDeviceSplitKeyFingerprints;
  }>;
}

/** The compare-and-swap precondition on the copied entry. */
export interface NexusDeviceSplitExpected {
  /** The copied device id. */
  readonly oldDeviceId: string;
  /** Server id of the copied credential. */
  readonly oldCredentialId: string;
}

/** What {@link prepareNexusDeviceSplit} and {@link planNexusDeviceSplit} take. */
export interface NexusDeviceSplitPrepareInput {
  /** Local id of the attempt: 8 to 64 of `A-Z a-z 0-9 _ -`. */
  readonly attemptId: string;
  /** API origin: `https://host[:port]`, lowercase, nothing else. */
  readonly origin: string;
  /** The account's opaque id: 1 to 64 of `A-Z a-z 0-9 _ -`. */
  readonly userId: string;
  /** The account's canonical slot, read under the store's lock. */
  readonly currentSlot: NexusDeviceSplitSlot;
  /** The copied identity the caller expects to find. */
  readonly expected: NexusDeviceSplitExpected;
  /** The device id the caller independently read from the local store. */
  readonly observedLocalDeviceId: string;
  /** What is known about the copied credential, and how. */
  readonly oldCredential: NexusDeviceSplitOldCredentialObservation;
  /** Evidence that this home is a physical copy. */
  readonly copyEvidence: NexusDeviceSplitCopyEvidence;
  /** The owner's devices: the new identity must differ from every one. */
  readonly existingDevices: NexusDeviceSplitExistingDevices;
  /** The new device id, minted by the caller once. */
  readonly newDeviceId: string;
  /** The new key pairs, minted by the caller once. */
  readonly newKeys: NexusDeviceKeys;
  /** Now (ISO 8601). */
  readonly at: string;
}

/** Whether another binary version may act on the same CLEO home. Only an explicit `false` clears it. */
export interface NexusDeviceSplitMixedVersionFence {
  /** `true` when an older or newer binary may read or write this home. */
  readonly otherVersionsMayAct: boolean;
}

/** E2 made with the NEW credential. */
export interface NexusDeviceSplitWhoami {
  /** How it was obtained: a call authenticated by the new device credential. */
  readonly source: 'whoami-new-credential';
  /** When the answer arrived (local clock). */
  readonly observedAt: string;
  /** The answer's `serverTime`. */
  readonly serverTime: string;
  /** The account it named. */
  readonly user: {
    /** The account id. */
    readonly id: string;
  };
  /** The calling credential. A session caller has `credentialId: null`. */
  readonly credential: {
    /** What kind of caller the server saw. */
    readonly kind: 'device' | 'session';
    /** The credential's id. */
    readonly credentialId: string | null;
    /** Its profile. */
    readonly profile: string | null;
    /** Its scopes. */
    readonly scopes: readonly string[];
  };
  /** The calling device, `null` for a session. */
  readonly device: {
    /** The device id. */
    readonly deviceId: string;
    /** Fingerprints of its keys. */
    readonly keys: NexusDeviceSplitKeyFingerprints;
  } | null;
}

/** An authoritative reconciliation: session-authenticated device reads and a fresh E2. */
export interface NexusDeviceSplitReconciliation {
  /** How the device facts were obtained. */
  readonly source: 'session-device-detail';
  /** When they were read. */
  readonly observedAt: string;
  /** The NEW device as the server reports it. */
  readonly newDevice: NexusDeviceSplitDeviceFacts;
  /** The COPIED device as the server reports it; needed only to purge. */
  readonly oldDevice: NexusDeviceSplitDeviceFacts | null;
  /** E2 with the new credential. */
  readonly whoami: NexusDeviceSplitWhoami;
}

/** What an idempotent enrolment intent or status says about this attempt. */
export type NexusDeviceSplitIntentStatus =
  | {
      /** The server committed an enrolment for the attempt. */
      readonly kind: 'committed';
      /** When the status was read. */
      readonly observedAt: string;
      /** The attempt it is keyed by. */
      readonly attemptId: string;
      /** The device it enrolled. */
      readonly deviceId: string;
      /** Fingerprints of the keys it enrolled. */
      readonly keys: NexusDeviceSplitKeyFingerprints;
      /** The id of the credential it committed. */
      readonly credentialId: string;
      /** That credential's server issuance time. */
      readonly issuedAt: string | null;
      /** The credential itself, when the status returns it. */
      readonly credential: NexusDeviceCurrentCredential | null;
    }
  | {
      /** The server committed nothing for the attempt. */
      readonly kind: 'not-committed';
      /** When the status was read. */
      readonly observedAt: string;
      /** The attempt it is keyed by. */
      readonly attemptId: string;
    }
  | {
      /** No answer. */
      readonly kind: 'unknown';
    };

/** The outcome of one E1 for the new id. */
export type NexusDeviceSplitEnrolOutcome =
  | {
      /** E1 answered 200 or 201 with a credential. */
      readonly kind: 'issued';
      /** The device id the answer names. */
      readonly deviceId: string;
      /** The issued credential, `createdAt` being the server's issuance time. */
      readonly credential: NexusDeviceCurrentCredential;
    }
  | {
      /** A timeout, a network error or a 5xx: the server may or may not have committed. */
      readonly kind: 'unknown';
    }
  | {
      /** The server rejected the session itself; this send committed nothing. */
      readonly kind: 'session-rejected';
    }
  | {
      /** A definitive refusal of the new id. */
      readonly kind: 'refused';
      /** HTTP status, 400 to 499. */
      readonly status: number;
      /** `details.reason`; mapped to a closed code, its text is not kept. */
      readonly reason: string | null;
    };

/** The outcome of E2 with the new credential. */
export type NexusDeviceSplitVerifyOutcome =
  | {
      /** E2 answered 200. */
      readonly kind: 'confirmed';
      /** The answer. */
      readonly whoami: NexusDeviceSplitWhoami;
    }
  | {
      /** No answer, or a refusal that states no reason. */
      readonly kind: 'unconfirmed';
      /** Which. */
      readonly cause: 'no-answer' | 'untyped-refusal';
    }
  | {
      /** 401 `credential-revoked` with an explicit reason: authoritative. */
      readonly kind: 'revoked';
      /** The reason. */
      readonly revokedReason: 'reenrolled' | 'rotated' | 'signed-out' | 'revoked';
    };

/** What {@link installNexusDeviceSplit} takes. */
export interface NexusDeviceSplitInstallInput {
  /** Now. */
  readonly at: string;
  /** The account's canonical slot, read under the SAME lock the write will hold. */
  readonly currentSlot: NexusDeviceSplitSlot;
  /** The authoritative reconciliation. */
  readonly reconciliation: NexusDeviceSplitReconciliation | null;
  /** What the server can state. */
  readonly serverContract: NexusDeviceSplitServerContract;
}

/** The install event: see {@link installNexusDeviceSplit}. */
export interface NexusDeviceSplitInstallEvent extends NexusDeviceSplitInstallInput {
  /** Make the new identity the canonical one. */
  readonly type: 'install';
}

/** What a purge must prove, beside its reconciliation. */
export interface NexusDeviceSplitPurgeProof {
  /** The caller's explicit assertion: {@link NEXUS_DEVICE_SPLIT_PURGE_ASSERTION}. */
  readonly assertion: typeof NEXUS_DEVICE_SPLIT_PURGE_ASSERTION;
  /** The copied identity, compared again. */
  readonly expected: NexusDeviceSplitExpected;
}

/**
 * An event of one split attempt. Every event names the send or the
 * credential it is about, so repeating it is a no-op, and carries the time
 * it happened at.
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
      /** What the server can state. A second send needs `idempotentIntent`. */
      readonly serverContract: NexusDeviceSplitServerContract;
      /** Whether another binary version may act on this home. */
      readonly mixedVersionFence: NexusDeviceSplitMixedVersionFence;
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
      /** Reconcile an unknown E1 outcome against what the server can state. */
      readonly type: 'reconcile';
      /** Now. */
      readonly at: string;
      /** What the server can state. */
      readonly serverContract: NexusDeviceSplitServerContract;
      /** The intent status; trusted only under `idempotentIntent`. */
      readonly status: NexusDeviceSplitIntentStatus;
    }
  | {
      /** E2 with the new credential ended. */
      readonly type: 'verify';
      /** Now. */
      readonly at: string;
      /** What happened. */
      readonly outcome: NexusDeviceSplitVerifyOutcome;
    }
  | NexusDeviceSplitInstallEvent
  | {
      /** Destroy the quarantined copy. Sends nothing. */
      readonly type: 'purge';
      /** Now. */
      readonly at: string;
      /** What the server can state. A purge needs `issuanceGeneration`. */
      readonly serverContract: NexusDeviceSplitServerContract;
      /** A current reconciliation covering BOTH devices. */
      readonly reconciliation: NexusDeviceSplitReconciliation | null;
      /** The assertion and the CAS. */
      readonly proof: NexusDeviceSplitPurgeProof;
    };

/**
 * A split record as plain data, SECRETS INCLUDED: the strict schema a later
 * stage seals to disk. No other key is allowed. Never print or log one.
 */
export interface NexusDeviceSplitPlain {
  /** {@link NEXUS_DEVICE_SPLIT_RECORD_VERSION}. */
  readonly version: 1;
  /** Local id of the attempt. */
  readonly attemptId: string;
  /** Normalized API origin. */
  readonly origin: string;
  /** The account's opaque id. */
  readonly userId: string;
  /** Digest binding the attempt to its account and to both identities as prepared. */
  readonly binding: string;
  /** The copied device id (canonical lowercase). */
  readonly oldDeviceId: string;
  /** Server id of the copied credential. */
  readonly oldCredentialId: string;
  /** Fingerprints of the copied keys. */
  readonly oldKeyFingerprints: NexusDeviceSplitKeyFingerprints;
  /** The copied entry, verbatim: an opaque secret. `null` once purged. */
  readonly quarantined: NexusDeviceEntry | null;
  /** The device id read from the local store when the attempt was prepared. */
  readonly observedLocalDeviceId: string;
  /** How the copied credential was shown to be displaced. */
  readonly displaced: {
    /** The `revokedReason` received. */
    readonly reason: 'reenrolled' | 'rotated';
    /** Always an error already received, never a new call. */
    readonly source: 'received-error';
    /** When it was received. */
    readonly observedAt: string;
  };
  /** The evidence that this home is a copy. */
  readonly copyEvidence: {
    /** When the owner asserted it. */
    readonly assertedAt: string;
    /** Always a mismatch. */
    readonly physicalIdentity: 'mismatch';
  };
  /** The one new device id of this attempt. */
  readonly newDeviceId: string;
  /** The new identity's key pairs, private keys included. */
  readonly newKeys: NexusDeviceKeys;
  /** Fingerprints of the new keys. */
  readonly newKeyFingerprints: NexusDeviceSplitKeyFingerprints;
  /** The server's credential for the new id, token included; `null` until held. */
  readonly newCredential: NexusDeviceCurrentCredential | null;
  /** The credential identity an authoritative status named, if any. */
  readonly reconciled: {
    /** Its id. */
    readonly credentialId: string;
    /** Its server issuance time. */
    readonly issuedAt: string;
  } | null;
  /** The server contract last recorded; `null` before the first send. */
  readonly serverContract: NexusDeviceSplitServerContract | null;
  /** Where the attempt stands. */
  readonly state: NexusDeviceSplitState;
  /** E1 dispatches so far. */
  readonly sendCount: number;
  /** When the enrol session last used began; `null` before the first send. */
  readonly enrolSessionStartedAt: string | null;
  /** The definitive refusal, in state `refused`. */
  readonly serverRefusal: NexusDeviceSplitServerRefusal | null;
  /** Step times. */
  readonly timestamps: NexusDeviceSplitTimestamps;
}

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

// ---------- small checks ----------

const INSPECT = Symbol.for('nodejs.util.inspect.custom');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ATTEMPT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** The leaves the device store validates; repeated here so the store is not loaded. */
const KEY = /^[A-Za-z0-9+/]{43}=$/;
const CREDENTIAL = /^cnx_d1_[A-Za-z0-9_-]{43}$/;
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;
const BINDING = /^[0-9a-f]{64}$/;

const REVOKED_REASONS: readonly string[] = ['reenrolled', 'rotated', 'signed-out', 'revoked'];
const DISPLACED_REASONS: readonly string[] = ['reenrolled', 'rotated'];
const SESSION_REJECTED_403: readonly string[] = [
  'session-not-fresh',
  'device-flow-session-required',
  'session-required',
  'bearer-session-required',
];
const STATES: readonly string[] = NEXUS_DEVICE_SPLIT_STATES;
const SERVER_REFUSALS: readonly string[] = NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES;
/** States in which the record must hold the new credential. */
const HOLDS_CREDENTIAL: readonly NexusDeviceSplitState[] = [
  'issued',
  'issued-unverified',
  'verified',
  'installed',
  'purged',
];
const VERIFIED_STATES: readonly NexusDeviceSplitState[] = ['verified', 'installed', 'purged'];
const ENTRY_KEYS: readonly string[] = [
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
const CREDENTIAL_KEYS = ['createdAt', 'credentialId', 'profile', 'scopes', 'token'];
const TIMESTAMP_KEYS = [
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
const PLAIN_KEYS = [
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
const NO_REQUESTS: readonly NexusDeviceSplitOldDeviceRequest[] = Object.freeze([]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` is an object with exactly `keys` (given sorted). */
function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((key, i) => key === keys[i]);
}

/** A UUID in canonical lowercase, or `null` when `value` is not one. */
function canonicalUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lower = value.toLowerCase();
  return UUID.test(lower) ? lower : null;
}

/** `value` when it is already a canonical lowercase UUID. */
function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** `value` when it is exactly `https://host[:port]`, lowercase, with nothing else; else `null`. */
function normalOrigin(value: unknown): string | null {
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
function timeOf(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * An opaque identifier of the given shape. A device credential fits the
 * shape of an id, so anything that starts like one is refused: an id is
 * shown in diagnostics, a credential never is.
 */
function isOpaqueId(value: unknown, shape: RegExp): value is string {
  return typeof value === 'string' && shape.test(value) && !value.includes('cnx_');
}

function isSendNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isKeyPair(value: unknown): boolean {
  return (
    hasExactly(value, ['privateKey', 'publicKey']) &&
    typeof value['publicKey'] === 'string' &&
    KEY.test(value['publicKey']) &&
    typeof value['privateKey'] === 'string' &&
    KEY.test(value['privateKey'])
  );
}

function isKeys(value: unknown): value is NexusDeviceKeys {
  return (
    hasExactly(value, ['encryption', 'signing']) &&
    isKeyPair(value['encryption']) &&
    isKeyPair(value['signing'])
  );
}

/** A credential but for its issuance time: exact fields, a device token, a known profile. */
function isCredentialIdentity(value: unknown): value is NexusDeviceCurrentCredential {
  return (
    hasExactly(value, CREDENTIAL_KEYS) &&
    canonicalUuid(value['credentialId']) !== null &&
    typeof value['token'] === 'string' &&
    CREDENTIAL.test(value['token']) &&
    (value['profile'] === 'device' || value['profile'] === 'read-only') &&
    Array.isArray(value['scopes']) &&
    value['scopes'].every((scope) => typeof scope === 'string')
  );
}

function isCredential(value: unknown): value is NexusDeviceCurrentCredential {
  return isCredentialIdentity(value) && timeOf(value.createdAt) !== null;
}

function isFingerprints(value: unknown): value is NexusDeviceSplitKeyFingerprints {
  return (
    isObject(value) &&
    typeof value['signing'] === 'string' &&
    FINGERPRINT.test(value['signing']) &&
    typeof value['encryption'] === 'string' &&
    FINGERPRINT.test(value['encryption'])
  );
}

function sameFingerprints(a: unknown, b: NexusDeviceSplitKeyFingerprints): boolean {
  return isFingerprints(a) && a.signing === b.signing && a.encryption === b.encryption;
}

function isContract(value: unknown): value is NexusDeviceSplitServerContract {
  return (
    isObject(value) &&
    typeof value['idempotentIntent'] === 'boolean' &&
    typeof value['issuanceGeneration'] === 'boolean'
  );
}

function sameScopes(a: unknown, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  const left = [...a].map(String).sort();
  const right = [...b].sort();
  return left.every((scope, i) => scope === right[i]);
}

/** A value's JSON with object keys sorted, over own enumerable fields only. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? 'null';
  const fields = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${fields.join(',')}}`;
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function limitsOf(options: NexusDeviceSplitOptions | undefined): NexusDeviceSplitLimits {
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
function staleness(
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
 * A public key as the server prints it to compare devices: `SHA256:` and the
 * unpadded base64 digest of the raw key, the form ssh-keygen uses.
 *
 * @param publicKeyBase64 - A base64 32-byte public key.
 * @returns The fingerprint.
 */
export function nexusDeviceSplitKeyFingerprint(publicKeyBase64: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64'));
  return `SHA256:${digest.digest('base64').replace(/=+$/, '')}`;
}

function fingerprintsOf(keys: NexusDeviceKeys): NexusDeviceSplitKeyFingerprints {
  return {
    signing: nexusDeviceSplitKeyFingerprint(keys.signing.publicKey),
    encryption: nexusDeviceSplitKeyFingerprint(keys.encryption.publicKey),
  };
}

// ---------- the canonical slot ----------

/** The slot as a verified read, or `null` when the input is malformed or unverified. */
function readSlot(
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
function isEntry(value: unknown): value is NexusDeviceEntry {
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
function hasPendingOperation(entry: NexusDeviceEntry): boolean {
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
function casProblem(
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

// ---------- the record ----------

let construct: (plain: NexusDeviceSplitPlain) => NexusDeviceSplitRecord;
let plainOf: (record: NexusDeviceSplitRecord) => NexusDeviceSplitPlain;
let slotWrite: (entry: NexusDeviceEntry, write: boolean) => NexusDeviceSplitSlotWrite;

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

/**
 * The canonical slot an install decided: the exact entry to hold, and
 * whether it still has to be written. The entry holds the new private keys
 * and token, so it is reached only through {@link NexusDeviceSplitSlotWrite.entry};
 * printing or serialising this object shows ids only.
 */
export class NexusDeviceSplitSlotWrite {
  readonly #entry: NexusDeviceEntry;
  /** `false` when the slot already holds exactly this entry. */
  readonly write: boolean;
  /** The device id of the entry: always the attempt's new one. */
  readonly deviceId: string;
  /** The credential id of the entry. */
  readonly credentialId: string | null;

  private constructor(entry: NexusDeviceEntry, write: boolean) {
    this.#entry = deepFreeze(structuredClone(entry));
    this.write = write;
    this.deviceId = entry.deviceId;
    this.credentialId = entry.current?.credentialId ?? null;
  }

  static {
    slotWrite = (entry, write) => new NexusDeviceSplitSlotWrite(entry, write);
  }

  /** A copy of the entry to hold in the slot, SECRETS INCLUDED. */
  entry(): NexusDeviceEntry {
    return structuredClone(this.#entry);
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
function normalise(plain: NexusDeviceSplitPlain): NexusDeviceSplitPlain {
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

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function holdOf(p: NexusDeviceSplitPlain): NexusDeviceSplitHoldReason | null {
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

function nextOf(p: NexusDeviceSplitPlain): NexusDeviceSplitNextAction {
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

function viewOf(p: NexusDeviceSplitPlain): NexusDeviceSplitView {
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
function bindingOf(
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
function installedEntryOf(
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

// ---------- refusals ----------

/** Fixed text per code. Nothing is interpolated: no input can reach a message. */
const MESSAGES: Readonly<Record<NexusDeviceSplitRefusalCode, string>> = {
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

function unchanged(
  record: NexusDeviceSplitRecord,
  slot: NexusDeviceSplitSlotWrite | null = null,
): NexusDeviceSplitResult {
  return { ok: true, record, changed: false, slot };
}

function advance(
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
function recordOrNull(record: unknown): NexusDeviceSplitRecord | null {
  return record instanceof NexusDeviceSplitRecord ? record : null;
}

// ---------- prepare ----------

interface Prepared {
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
function displacedBy(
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
function checkPrepare(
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
  const newDeviceId = canonicalUuid(input.newDeviceId);
  if (
    !isOpaqueId(input.attemptId, ATTEMPT_ID) ||
    origin === null ||
    !isOpaqueId(input.userId, USER_ID) ||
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

// ---------- transitions ----------

interface Context {
  readonly now: number;
  readonly limits: NexusDeviceSplitLimits;
}

type EventOf<T extends NexusDeviceSplitEvent['type']> = Extract<
  NexusDeviceSplitEvent,
  { readonly type: T }
>;

/**
 * Why a server-issued credential cannot belong to this attempt's enrolment:
 * it has no issuance time, or one further from the local send and receipt
 * than two clocks can differ.
 */
function issuanceProblem(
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

function onSend(
  record: NexusDeviceSplitRecord,
  event: EventOf<'send'>,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const started = timeOf(event.enrolSessionStartedAt);
  if (!isSendNumber(event.sendNumber) || started === null || !isContract(event.serverContract)) {
    return refuse('invalid-input', record);
  }
  // A send already on record: a repeat.
  if (event.sendNumber <= p.sendCount) return unchanged(record);
  if (event.sendNumber !== p.sendCount + 1) return refuse('send-out-of-order', record);
  if (
    p.state !== 'prepared' &&
    p.state !== 'sent' &&
    p.state !== 'session-expired' &&
    p.state !== 'awaiting-server-contract'
  ) {
    return refuse('state-forbids', record);
  }
  // Only an explicit "no other version may act" lets anything be sent.
  const fence = event.mixedVersionFence;
  if (!isObject(fence) || fence.otherVersionsMayAct !== false) {
    return refuse('mixed-version-fence', record);
  }
  // E1 is neither idempotent nor ordered: a second send is safe only when the
  // server keeps an idempotent intent for the attempt.
  if (event.sendNumber > 1 && event.serverContract.idempotentIntent !== true) {
    return refuse('server-contract-missing', record);
  }
  // Any fresh device-flow session of the owner qualifies, not only the first one used.
  if (started > ctx.now) return refuse('time-regression', record);
  if (ctx.now - started >= ctx.limits.enrolSessionMaxAgeMs) {
    return refuse('enrol-session-expired', record);
  }
  // The new device id and keys are never touched: every send enrols the same identity.
  return advance(
    record,
    event.at,
    {
      state: 'sent',
      sendCount: event.sendNumber,
      enrolSessionStartedAt: event.enrolSessionStartedAt,
      serverContract: event.serverContract,
    },
    { firstSentAt: p.timestamps.firstSentAt ?? event.at, lastSentAt: event.at },
  );
}

function onExpireSession(
  record: NexusDeviceSplitRecord,
  event: EventOf<'expire-session'>,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  if (!isSendNumber(event.sendNumber)) return refuse('invalid-input', record);
  if (event.sendNumber > p.sendCount) return refuse('send-out-of-order', record);
  if (event.sendNumber < p.sendCount) return refuse('superseded-response', record);
  if (p.state === 'session-expired') return unchanged(record);
  if (p.state !== 'sent') return refuse('state-forbids', record);
  const started = timeOf(p.enrolSessionStartedAt);
  if (started === null) return refuse('invalid-input', record);
  if (ctx.now - started < ctx.limits.enrolSessionMaxAgeMs) {
    return refuse('enrol-session-still-fresh', record);
  }
  return advance(record, event.at, { state: 'session-expired' }, { sessionExpiredAt: event.at });
}

/**
 * The closed code for a server refusal reason. A reason outside the list
 * becomes `server-refused`; its text is not kept.
 *
 * @param reason - `details.reason` as the server gave it, or `null`.
 * @returns A code of `NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES`.
 */
export function nexusDeviceSplitServerRefusalCode(
  reason: string | null,
): NexusDeviceSplitServerRefusalCode {
  const known = NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES.find((code) => code === reason);
  return known ?? 'server-refused';
}

function onIssued(
  record: NexusDeviceSplitRecord,
  event: EventOf<'response'>,
  outcome: Extract<NexusDeviceSplitEnrolOutcome, { kind: 'issued' }>,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const credential = outcome.credential;
  if (!isCredentialIdentity(credential) || typeof outcome.deviceId !== 'string') {
    return refuse('invalid-input', record);
  }
  const credentialId = canonicalUuid(credential.credentialId);
  const held = p.newCredential;
  if (held !== null && held.credentialId === credentialId && held.token === credential.token) {
    return unchanged(record);
  }
  // An answer to an older send: a later send may have committed first or last; nothing orders them.
  if (event.sendNumber < p.sendCount) return refuse('reconciliation-required', record);
  if (p.state === 'session-expired') return refuse('enrol-session-expired', record);
  if (p.state === 'awaiting-server-contract') return refuse('reconciliation-required', record);
  if (p.state !== 'sent') return refuse('state-forbids', record);
  if (canonicalUuid(outcome.deviceId) !== p.newDeviceId) return refuse('device-mismatch', record);
  if (p.reconciled !== null) {
    // The server stated which credential it committed: only that one is taken.
    if (p.reconciled.credentialId !== credentialId)
      return refuse('reconciliation-mismatch', record);
  } else if (p.sendCount > 1) {
    // Being the answer to the LAST send proves nothing once there were two.
    return refuse('reconciliation-required', record);
  }
  const issuance = issuanceProblem(p, credential.createdAt, ctx);
  if (issuance !== null) return refuse(issuance, record);
  return advance(
    record,
    event.at,
    { state: 'issued', newCredential: { ...credential, credentialId: credentialId ?? '' } },
    { issuedAt: event.at },
  );
}

function onResponse(
  record: NexusDeviceSplitRecord,
  event: EventOf<'response'>,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const outcome = event.outcome;
  if (!isSendNumber(event.sendNumber) || !isObject(outcome)) return refuse('invalid-input', record);
  // No answer settles nothing: the attempt stays exactly where it is.
  if (outcome.kind === 'unknown') return unchanged(record);
  if (event.sendNumber > p.sendCount) return refuse('send-out-of-order', record);
  switch (outcome.kind) {
    case 'issued':
      return onIssued(record, event, outcome, ctx);
    case 'session-rejected': {
      if (event.sendNumber < p.sendCount) return refuse('superseded-response', record);
      if (p.state === 'session-expired') return unchanged(record);
      if (p.state !== 'sent') return refuse('state-forbids', record);
      return advance(
        record,
        event.at,
        { state: 'session-expired' },
        { sessionExpiredAt: event.at },
      );
    }
    case 'refused': {
      const status = outcome.status;
      const reason = outcome.reason;
      if (
        !Number.isInteger(status) ||
        status < 400 ||
        status > 499 ||
        (reason !== null && typeof reason !== 'string')
      ) {
        return refuse('invalid-input', record);
      }
      if (event.sendNumber < p.sendCount) return refuse('superseded-response', record);
      // Only a code of the closed list is kept; the server's text never is.
      const code = nexusDeviceSplitServerRefusalCode(reason);
      if (p.state === 'refused') {
        return p.serverRefusal?.status === status && p.serverRefusal.code === code
          ? unchanged(record)
          : refuse('state-forbids', record);
      }
      if (p.state !== 'sent') return refuse('state-forbids', record);
      // Definitive: the attempt ends here with its one device id. Nothing is re-minted.
      return advance(
        record,
        event.at,
        { state: 'refused', serverRefusal: { status, code } },
        { refusedAt: event.at },
      );
    }
    default:
      return refuse('invalid-input', record);
  }
}

function onCommitted(
  record: NexusDeviceSplitRecord,
  event: EventOf<'reconcile'>,
  status: Extract<NexusDeviceSplitIntentStatus, { kind: 'committed' }>,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const stale = staleness(status.observedAt, ctx.now, ctx.limits.intentStatusMaxAgeMs);
  if (stale !== null) return refuse(stale, record);
  const credentialId = canonicalUuid(status.credentialId);
  if (
    status.attemptId !== p.attemptId ||
    canonicalUuid(status.deviceId) !== p.newDeviceId ||
    !sameFingerprints(status.keys, p.newKeyFingerprints) ||
    credentialId === null ||
    (p.reconciled !== null && p.reconciled.credentialId !== credentialId)
  ) {
    return refuse('reconciliation-mismatch', record);
  }
  const issuedAt = status.issuedAt;
  if (typeof issuedAt !== 'string' || timeOf(issuedAt) === null) {
    return refuse('server-time-missing', record);
  }
  const reconciled = { credentialId, issuedAt };
  const credential = status.credential;
  if (credential === null || credential === undefined) {
    // The identity alone: an idempotent send must then return that very credential.
    return p.reconciled !== null
      ? unchanged(record)
      : advance(record, event.at, { reconciled, serverContract: event.serverContract }, {});
  }
  if (!isCredentialIdentity(credential)) return refuse('invalid-input', record);
  if (canonicalUuid(credential.credentialId) !== credentialId) {
    return refuse('reconciliation-mismatch', record);
  }
  const issuance = issuanceProblem(p, credential.createdAt, ctx);
  if (issuance !== null) return refuse(issuance, record);
  if (timeOf(credential.createdAt) !== timeOf(issuedAt)) {
    return refuse('reconciliation-mismatch', record);
  }
  return advance(
    record,
    event.at,
    {
      state: 'issued',
      reconciled,
      newCredential: { ...credential, credentialId },
      serverContract: event.serverContract,
    },
    { issuedAt: event.at },
  );
}

function onReconcile(
  record: NexusDeviceSplitRecord,
  event: EventOf<'reconcile'>,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const status = event.status;
  if (!isContract(event.serverContract) || !isObject(status))
    return refuse('invalid-input', record);
  if (status.kind !== 'committed' && status.kind !== 'not-committed' && status.kind !== 'unknown') {
    return refuse('invalid-input', record);
  }
  if (p.newCredential !== null && HOLDS_CREDENTIAL.includes(p.state)) {
    // A repeat of the status that named the credential already held.
    return status.kind === 'committed' &&
      canonicalUuid(status.credentialId) === p.newCredential.credentialId
      ? unchanged(record)
      : refuse('state-forbids', record);
  }
  if (p.state !== 'sent' && p.state !== 'awaiting-server-contract') {
    return refuse('state-forbids', record);
  }
  if (event.serverContract.idempotentIntent !== true) {
    // The server cannot state what it committed. Nothing is sent and nothing is
    // deleted: the attempt waits, whatever a status without that contract claims.
    return p.state === 'awaiting-server-contract'
      ? unchanged(record)
      : advance(
          record,
          event.at,
          { state: 'awaiting-server-contract', serverContract: event.serverContract },
          { heldAt: event.at },
        );
  }
  if (status.kind === 'unknown') return unchanged(record);
  if (status.kind === 'not-committed') {
    const stale = staleness(status.observedAt, ctx.now, ctx.limits.intentStatusMaxAgeMs);
    if (stale !== null) return refuse(stale, record);
    return status.attemptId === p.attemptId
      ? unchanged(record)
      : refuse('reconciliation-mismatch', record);
  }
  return onCommitted(record, event, status, ctx);
}

/**
 * Why an E2 answer does not verify the record's new credential, or `null`.
 * It must come from a call made by that device credential (a session caller
 * has no credential id), be fresh, carry the server's time, and name the
 * same account, device, keys, profile, scopes and exact credential id.
 */
function whoamiProblem(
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
    credential['profile'] === held.profile &&
    sameScopes(credential['scopes'], held.scopes) &&
    isObject(user) &&
    user['id'] === p.userId &&
    isObject(device) &&
    canonicalUuid(device['deviceId']) === p.newDeviceId &&
    sameFingerprints(device['keys'], p.newKeyFingerprints);
  return matches ? null : 'verification-mismatch';
}

function onVerify(
  record: NexusDeviceSplitRecord,
  event: EventOf<'verify'>,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const outcome = event.outcome;
  if (!isObject(outcome)) return refuse('invalid-input', record);
  const pending = p.state === 'issued' || p.state === 'issued-unverified';
  switch (outcome.kind) {
    case 'unconfirmed': {
      if (outcome.cause !== 'no-answer' && outcome.cause !== 'untyped-refusal') {
        return refuse('invalid-input', record);
      }
      // Not a dead end: the credential stays sealed in the record, enrolment is
      // not repeated, and a later E2 can still confirm it.
      if (p.state === 'issued') {
        return advance(
          record,
          event.at,
          { state: 'issued-unverified' },
          { unverifiedAt: event.at },
        );
      }
      return p.state === 'issued-unverified' || VERIFIED_STATES.includes(p.state)
        ? unchanged(record)
        : refuse('state-forbids', record);
    }
    case 'revoked': {
      const reason = outcome.revokedReason;
      if (typeof reason !== 'string' || !REVOKED_REASONS.includes(reason)) {
        return refuse('invalid-input', record);
      }
      const refusal = {
        status: 401,
        code: nexusDeviceSplitServerRefusalCode(`credential-revoked-${reason}`),
      };
      if (p.state === 'refused') {
        return p.serverRefusal?.status === 401 && p.serverRefusal.code === refusal.code
          ? unchanged(record)
          : refuse('state-forbids', record);
      }
      if (!pending) return refuse('state-forbids', record);
      // The server's explicit, definitive answer. Even so, nothing is deleted.
      return advance(
        record,
        event.at,
        { state: 'refused', serverRefusal: refusal },
        { refusedAt: event.at },
      );
    }
    case 'confirmed': {
      if (p.newCredential === null || !HOLDS_CREDENTIAL.includes(p.state)) {
        return refuse('state-forbids', record);
      }
      const problem = whoamiProblem(p, outcome.whoami, ctx);
      if (problem !== null) return refuse(problem, record);
      return pending
        ? advance(record, event.at, { state: 'verified' }, { verifiedAt: event.at })
        : unchanged(record);
    }
    default:
      return refuse('invalid-input', record);
  }
}

/**
 * Why a reconciliation does not establish the NEW device on the server, or
 * `null`: its id, key fingerprints, an active state, and a current credential
 * with the very issuance time, profile and scopes of the one held; plus a
 * fresh E2 by that credential.
 */
function reconciliationProblem(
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

function install(
  record: NexusDeviceSplitRecord,
  input: NexusDeviceSplitInstallInput,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  if (!isContract(input.serverContract)) return refuse('invalid-input', record);
  const credential = p.newCredential;
  if (credential === null || !VERIFIED_STATES.includes(p.state)) {
    return refuse('state-forbids', record);
  }
  const slot = readSlot(input.currentSlot);
  if (slot === null) return refuse('slot-unverified', record);
  if (slot.kind === 'absent') return refuse('account-missing', record);
  const wanted = installedEntryOf(p, credential);
  // Exactly the entry this record installs is already there: accepted, and not written.
  const alreadyThere = sameJson(slot.entry, wanted);
  if (p.state !== 'verified') {
    if (alreadyThere) return unchanged(record, slotWrite(wanted, false));
    // Anything else in the slot is newer than this record. It is never overwritten.
    return refuse(hasPendingOperation(slot.entry) ? 'pending-operation' : 'cas-mismatch', record);
  }
  if (!alreadyThere) {
    const cas = casProblem(slot.entry, p.oldDeviceId, p.oldCredentialId);
    if (cas !== null) return refuse(cas, record);
    // The same ids are not enough: the slot must still be the entry quarantined at prepare.
    if (!sameJson(slot.entry, p.quarantined)) return refuse('cas-mismatch', record);
  }
  const problem = reconciliationProblem(p, input.reconciliation, ctx);
  if (problem !== null) return refuse(problem, record);
  return advance(
    record,
    input.at,
    { state: 'installed', serverContract: input.serverContract },
    { installedAt: input.at },
    slotWrite(wanted, !alreadyThere),
  );
}

/**
 * Decide the install as ONE compare-and-swap against the canonical slot the
 * caller read under the lock it will write under. The result carries the
 * exact entry to hold, or a typed refusal.
 *
 * - From `verified`: the slot must still be, field for field, the entry
 *   quarantined at prepare (same device, credential, keys; nothing pending,
 *   retired or racing; no unknown field), and an authoritative
 *   reconciliation must show the new device and credential on the server.
 * - The slot already holding exactly the new identity (same device id,
 *   credential and keys) is accepted as a no-op: `write` is `false`.
 * - Anything else in the slot, an absent slot and an unverified read are
 *   refused. A stale record never overwrites a newer slot.
 *
 * The entry is the new identity alone: no retired, pending or race slot and
 * nothing of the copied device. Its `createdAt` is the credential's server
 * issuance time.
 *
 * @param record - The attempt.
 * @param input - The slot, the reconciliation, the server contract and the time.
 * @param options - Limits that replace the defaults.
 * @returns The record and the decided slot, or a typed refusal.
 */
export function installNexusDeviceSplit(
  record: NexusDeviceSplitRecord,
  input: NexusDeviceSplitInstallInput,
  options?: NexusDeviceSplitOptions,
): NexusDeviceSplitResult {
  try {
    const now = isObject(input) ? timeOf(input.at) : null;
    if (now === null) return refuse('invalid-input', record);
    if (now < (timeOf(plainOf(record).timestamps.updatedAt) ?? Number.POSITIVE_INFINITY)) {
      return refuse('time-regression', record);
    }
    return install(record, input, { now, limits: limitsOf(options) });
  } catch {
    return refuse('invalid-input', recordOrNull(record));
  }
}

function onPurge(
  record: NexusDeviceSplitRecord,
  event: EventOf<'purge'>,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  const proof = event.proof;
  if (!isContract(event.serverContract) || !isObject(proof)) return refuse('invalid-input', record);
  if (p.state === 'purged') return unchanged(record);
  if (p.state !== 'installed') return refuse('state-forbids', record);
  if (proof.assertion !== NEXUS_DEVICE_SPLIT_PURGE_ASSERTION) {
    return refuse('proof-insufficient', record);
  }
  const expected: Partial<NexusDeviceSplitExpected> = isObject(proof.expected)
    ? proof.expected
    : {};
  if (
    canonicalUuid(expected.oldDeviceId) !== p.oldDeviceId ||
    canonicalUuid(expected.oldCredentialId) !== p.oldCredentialId
  ) {
    return refuse('cas-mismatch', record);
  }
  // Without generation facts nothing shows that the copied device's current
  // issuance is not this copy. A sign-in time is not a generation.
  if (event.serverContract.issuanceGeneration !== true) {
    return refuse('server-contract-missing', record);
  }
  const reconciliation = event.reconciliation;
  if (!isObject(reconciliation) || !isObject(reconciliation.oldDevice)) {
    return refuse('reconciliation-required', record);
  }
  const problem = reconciliationProblem(p, reconciliation, ctx);
  if (problem !== null) return refuse(problem, record);
  const other = reconciliation.oldDevice;
  const own = reconciliation.newDevice;
  const generations = [other.generation, own.generation];
  if (!generations.every((g) => typeof g === 'string' && g.length > 0)) {
    return refuse('server-contract-missing', record);
  }
  if (
    canonicalUuid(other.deviceId) !== p.oldDeviceId ||
    !sameFingerprints(other.keys, p.oldKeyFingerprints) ||
    other.state !== 'active' ||
    !isObject(other.access) ||
    other.generation === own.generation
  ) {
    return refuse('proof-insufficient', record);
  }
  // Destroying the copy is local: no request, for any device.
  return advance(record, event.at, { state: 'purged', quarantined: null }, { purgedAt: event.at });
}

/**
 * Apply one event to a split record.
 *
 * The record only moves forward: `prepared`; then `sent`, `session-expired`
 * or `awaiting-server-contract`; then `issued` or `issued-unverified`; then
 * `verified`, `installed`, `purged`. `refused` ends it from `sent` or from an
 * issued state, on the server's definitive answer only. Repeating an
 * accepted event returns the very same record. A refusal changes nothing,
 * and this function never throws.
 *
 * What each step needs from the server:
 *
 * - A first `send` needs nothing but a fresh session and a clear version
 *   fence. A SECOND send needs `serverContract.idempotentIntent`.
 * - A `response` credential is taken from the only send, or when it is the
 *   one a `reconcile` status named. Never because it answered the last send.
 * - `reconcile` under a server with no idempotent intent holds the attempt in
 *   `awaiting-server-contract`; under one, a `committed` status names or
 *   returns the credential.
 * - `verify` needs E2 by the new DEVICE credential with its exact id. No
 *   answer holds the attempt in `issued-unverified`.
 * - `install` needs the canonical slot and a reconciliation: see
 *   {@link installNexusDeviceSplit}.
 * - `purge` needs `serverContract.issuanceGeneration`, a generation for both
 *   devices, both identities and a fresh E2. Without them the quarantined
 *   copy stays.
 *
 * No event restores the copied identity, changes the new device id or keys,
 * or yields a request for the copied device.
 *
 * @param record - The attempt.
 * @param event - What happened, or is about to be sent.
 * @param options - Limits that replace the defaults.
 * @returns The record (new when `changed`), or a typed refusal with the unchanged record.
 */
export function applyNexusDeviceSplitEvent(
  record: NexusDeviceSplitRecord,
  event: NexusDeviceSplitEvent,
  options?: NexusDeviceSplitOptions,
): NexusDeviceSplitResult {
  try {
    const known = ['send', 'expire-session', 'response', 'reconcile', 'verify', 'install', 'purge'];
    // Checked as an unknown value: the event may be anything at run time.
    const raw: unknown = event;
    if (!isObject(raw) || !known.includes(String(raw['type']))) {
      return refuse('event-unknown', recordOrNull(record));
    }
    const now = timeOf(event.at);
    if (now === null) return refuse('invalid-input', record);
    // Time never runs backwards within an attempt.
    const updated = timeOf(plainOf(record).timestamps.updatedAt);
    if (updated === null || now < updated) return refuse('time-regression', record);
    const ctx = { now, limits: limitsOf(options) };
    switch (event.type) {
      case 'send':
        return onSend(record, event, ctx);
      case 'expire-session':
        return onExpireSession(record, event, ctx);
      case 'response':
        return onResponse(record, event, ctx);
      case 'reconcile':
        return onReconcile(record, event, ctx);
      case 'verify':
        return onVerify(record, event, ctx);
      case 'install':
        return install(record, event, ctx);
      case 'purge':
        return onPurge(record, event, ctx);
      default:
        return refuse('event-unknown', record);
    }
  } catch {
    return refuse('invalid-input', recordOrNull(record));
  }
}

/**
 * Classify a failed E1 for the new id into the outcome kind to report.
 *
 * - `unknown`: no answer, a 5xx, 408 or 429: the server may have committed.
 * - `session-rejected`: a 401, or a 403 about the session: a fresh owner sign-in is needed.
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
 * The requests to make for the COPIED device, derived from a record: none, in
 * every state, across every operation of
 * `NEXUS_DEVICE_SPLIT_FORBIDDEN_OLD_DEVICE_OPERATIONS`: no enrolment, no
 * sign-out or revoke by the device itself or by an owner session, no
 * rotation, no call with its credential. Each would cut off or disturb the
 * other computer. Whatever retries pending device ends must take its list
 * for a split's old device from here.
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
 * Put a decided slot into the device entries: the account's entry becomes
 * the decided one and every other entry is returned as the same object.
 * Places nothing (returns the input itself) unless the record is installed,
 * the entries hold the account's slot, and the decision is exactly the entry
 * that record installs.
 *
 * @param devices - The device file's entries. Never edited.
 * @param record - The installed attempt.
 * @param decision - The slot {@link installNexusDeviceSplit} decided.
 * @returns The entries to hold; the input itself when nothing is placed.
 */
export function placeNexusDeviceSplitSlot(
  devices: NexusDeviceSplitDevices,
  record: NexusDeviceSplitRecord,
  decision: NexusDeviceSplitSlotWrite,
): NexusDeviceSplitDevices {
  const p = plainOf(record);
  const ofOrigin = Object.hasOwn(devices, p.origin) ? devices[p.origin] : undefined;
  if (
    (p.state !== 'installed' && p.state !== 'purged') ||
    p.newCredential === null ||
    !isObject(ofOrigin) ||
    !Object.hasOwn(ofOrigin, p.userId) ||
    !sameJson(decision.entry(), installedEntryOf(p, p.newCredential))
  ) {
    return devices;
  }
  return { ...devices, [p.origin]: { ...ofOrigin, [p.userId]: decision.entry() } };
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

// ---------- restore ----------

/** Whether `times` (nulls skipped) never decrease. */
function ordered(times: ReadonlyArray<number | null>): boolean {
  const known = times.filter((time): time is number => time !== null);
  return known.every((time, i) => i === 0 || time >= (known[i - 1] ?? time));
}

/** Whether the identity fields of a plain record are well formed and agree with each other. */
function identityHolds(plain: NexusDeviceSplitPlain): boolean {
  if (
    plain.version !== NEXUS_DEVICE_SPLIT_RECORD_VERSION ||
    !isOpaqueId(plain.attemptId, ATTEMPT_ID) ||
    normalOrigin(plain.origin) === null ||
    !isOpaqueId(plain.userId, USER_ID) ||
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
function quarantineHolds(plain: NexusDeviceSplitPlain): boolean {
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
function stateHolds(plain: NexusDeviceSplitPlain): boolean {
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
function chronologyHolds(plain: NexusDeviceSplitPlain, limits: NexusDeviceSplitLimits): boolean {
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

// ---------- dry run ----------

/** The server and home facts a plan is drawn under. */
export interface NexusDeviceSplitPlanFacts {
  /** What the server can state. */
  readonly serverContract: NexusDeviceSplitServerContract;
  /** Whether another binary version may act on this home. */
  readonly mixedVersionFence: NexusDeviceSplitMixedVersionFence;
}

const NEVER_DONE: readonly string[] = Object.freeze([
  'no enrolment, sign-out, revoke or rotation request for the copied device, by its own credential or by the owner session',
  'no call made with the copied credential',
  'no second enrolment request unless the server keeps an idempotent intent for the attempt',
  'no second new device id: the attempt has one id and one key set for good',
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
        'enrol the new device id once, with a fresh owner sign-in; if the answer is lost the attempt is held, not repeated',
      request: 'POST /v1/devices/enroll',
      deviceId: newDeviceId,
    },
    {
      step: 'reconcile',
      description:
        'read the new device as the server reports it (key fingerprints, state, the issuance time of its current credential)',
      request: 'GET /v1/devices/:deviceId',
      deviceId: newDeviceId,
    },
    {
      step: 'verify',
      description:
        'confirm, with the new device credential itself, the exact credential id, account, device, keys, profile and scopes',
      request: 'GET /v1/whoami',
      deviceId: newDeviceId,
    },
    {
      step: 'install',
      description:
        'make the new identity the stored one, as one compare-and-swap on the stored entry; the copied entry stays quarantined and nothing is sent',
      request: null,
      deviceId: null,
    },
    {
      step: 'purge',
      description:
        'optional and explicit: destroy the quarantined copy once the server shows both devices as distinct issuances; nothing is sent',
      request: null,
      deviceId: null,
    },
  ];
}

function planCaveats(contract: NexusDeviceSplitServerContract): string[] {
  const out: string[] = [];
  if (!contract.idempotentIntent) {
    out.push(
      'this server cannot state what an enrolment committed: if the one answer is lost, the attempt is held in awaiting-server-contract with nothing deleted',
    );
  }
  if (!contract.issuanceGeneration) {
    out.push(
      'this server supplies no issuance generation: the copied entry stays quarantined indefinitely',
    );
  }
  return out;
}

/**
 * Describe what a split WOULD do, without doing it: the same preconditions
 * as {@link prepareNexusDeviceSplit}, the steps in order, the one request
 * each makes (always about the new device), and where the attempt would be
 * held under the server contract given. The plan holds no secret, echoes no
 * input that failed validation, and never describes sending E1 twice.
 *
 * @param input - What a prepare would take.
 * @param facts - The server contract and the version fence.
 * @param options - Limits that replace the defaults.
 * @returns The plan; `feasible: false` with the refusal when a precondition fails.
 */
export function planNexusDeviceSplit(
  input: NexusDeviceSplitPrepareInput,
  facts: NexusDeviceSplitPlanFacts,
  options?: NexusDeviceSplitOptions,
): NexusDeviceSplitPlan {
  const infeasible = (
    code: NexusDeviceSplitRefusalCode,
    origin: string | null,
    userId: string | null,
  ): NexusDeviceSplitPlan => ({
    feasible: false,
    refusal: refusalOf(code, null),
    origin,
    userId,
    oldDeviceId: null,
    oldCredentialId: null,
    newDeviceId: null,
    steps: [],
    oldDeviceRequests: NO_REQUESTS,
    never: NEVER_DONE,
    caveats: [],
  });
  try {
    // Only values that pass validation are ever shown.
    const origin = isObject(input) ? normalOrigin(input.origin) : null;
    const userId = isObject(input) && isOpaqueId(input.userId, USER_ID) ? input.userId : null;
    const valid = origin !== null && userId !== null;
    if (!isObject(facts) || !isContract(facts.serverContract)) {
      return infeasible('invalid-input', null, null);
    }
    const checked = checkPrepare(input, limitsOf(options));
    if (typeof checked === 'string') {
      const shown = valid && checked !== 'invalid-input';
      return infeasible(checked, shown ? origin : null, shown ? userId : null);
    }
    const fence = facts.mixedVersionFence;
    if (!isObject(fence) || fence.otherVersionsMayAct !== false) {
      return infeasible('mixed-version-fence', checked.origin, checked.userId);
    }
    return {
      feasible: true,
      refusal: null,
      origin: checked.origin,
      userId: checked.userId,
      oldDeviceId: checked.oldDeviceId,
      oldCredentialId: checked.oldCredentialId,
      newDeviceId: checked.newDeviceId,
      steps: planSteps(checked.newDeviceId),
      oldDeviceRequests: NO_REQUESTS,
      never: NEVER_DONE,
      caveats: planCaveats(facts.serverContract),
    };
  } catch {
    return infeasible('invalid-input', null, null);
  }
}
