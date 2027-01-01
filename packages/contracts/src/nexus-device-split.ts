/**
 * Splitting a copied Cleo Nexus device: the shared result, refusal and
 * diagnostic types of the pure state model in
 * `packages/core/src/cloud/nexus-device-split.ts`.
 *
 * A CLEO home copied to a second computer carries the first computer's
 * device id, keys and credential. The split gives the copy its own device
 * identity without ever sending a request for the copied one. These types
 * describe what the model reports; none of them can hold a secret.
 *
 * This file is types + const data only (arch gate 10).
 *
 * @task T16823
 * @task T14975
 */

/**
 * States of one split attempt.
 *
 * - `prepared`: the copied entry is quarantined and a new id and keys are minted; nothing sent.
 * - `sent`: E1 for the NEW id was dispatched; its outcome is unknown.
 * - `session-expired`: sent, outcome unknown, and the enrol session is too old or was
 *   rejected: nothing is sent and no answer is adopted until a fresh owner sign-in.
 * - `awaiting-server-contract`: sent, outcome unknown, and the server cannot state what it
 *   committed for this attempt (no idempotent enrolment intent or status). Held: nothing is
 *   deleted and E1 is not sent a second time, because that would issue a new credential and
 *   revoke the one the lost answer carried.
 * - `issued`: the server's credential for the new id is held (the answer to the only send,
 *   or the one an authoritative status named).
 * - `issued-unverified`: E2 could not confirm that credential. Held: the credential is kept,
 *   enrolment is not repeated, and a later E2 can still confirm it.
 * - `verified`: E2 confirmed that credential, device and account.
 * - `installed`: the new identity is the canonical one; the copied entry stays quarantined.
 * - `purged`: the quarantined copied credential was destroyed. Terminal.
 * - `refused`: the server definitively refused; everything stays as it is. Terminal.
 */
export const NEXUS_DEVICE_SPLIT_STATES = [
  'prepared',
  'sent',
  'session-expired',
  'awaiting-server-contract',
  'issued',
  'issued-unverified',
  'verified',
  'installed',
  'purged',
  'refused',
] as const;

/** One state of a split attempt. */
export type NexusDeviceSplitState = (typeof NEXUS_DEVICE_SPLIT_STATES)[number];

/**
 * Why the model refused an input or an event: a closed list. A refusal never
 * changes the record, and its message is fixed text that quotes no input.
 *
 * - `invalid-input`: a malformed id, time, key, credential, origin or account.
 * - `slot-unverified`: the canonical slot input is malformed, was not read under the lock,
 *   or holds a field the model does not own.
 * - `account-missing`: the canonical slot is absent.
 * - `cas-mismatch`: the slot is not the expected copied device and credential, or changed.
 * - `pending-operation`: the slot holds a pending, retired, race-candidate or intent entry.
 * - `old-credential-not-displaced`: the copied credential is live, or was ended on purpose.
 * - `observation-incomplete`: nothing authoritative was observed (an I/O error, a corrupt or
 *   unsafe read, a network failure, a 401 with no reason, a missing device list).
 * - `old-credential-probe-forbidden`: the observation came from a live call made with the
 *   copied credential; such a call has side effects on the server and is never accepted.
 * - `copy-not-established`: no owner assertion bound to this attempt, or the physical
 *   identity is not shown to differ.
 * - `new-identity-not-fresh`: the new id or a new key equals one already seen anywhere.
 * - `observation-stale`: an observation is older than its limit.
 * - `time-regression`: a time is earlier than one it must follow.
 * - `state-forbids`: the event has no transition from the record's state.
 * - `send-out-of-order`: the send number does not follow the sends on record.
 * - `enrol-session-expired`: the enrol session is at or past its age limit.
 * - `enrol-session-still-fresh`: the session has not reached its age limit.
 * - `superseded-response`: the event belongs to an older send.
 * - `device-mismatch`: E1 answered for another device id.
 * - `verification-mismatch`: E2 named another account, device, key, profile, scope set or
 *   credential, or was not made by a device credential.
 * - `reconciliation-required`: the step needs an authoritative server reconciliation that
 *   was not supplied.
 * - `reconciliation-mismatch`: the server's facts name another attempt, device, key or credential.
 * - `server-contract-missing`: the server lacks the contract the step needs (an idempotent
 *   enrolment intent for a second send; issuance generations for a purge).
 * - `mixed-version-fence`: another binary version may act on the same CLEO home.
 * - `server-time-missing`: the server gave no time where one is needed; none is invented.
 * - `proof-insufficient`: the purge proof is incomplete or does not match the record.
 * - `record-invalid`: a sealed record failed validation; it is rejected, never repaired.
 * - `event-unknown`: not an event of this model.
 */
export const NEXUS_DEVICE_SPLIT_REFUSAL_CODES = [
  'invalid-input',
  'slot-unverified',
  'account-missing',
  'cas-mismatch',
  'pending-operation',
  'old-credential-not-displaced',
  'observation-incomplete',
  'old-credential-probe-forbidden',
  'copy-not-established',
  'new-identity-not-fresh',
  'observation-stale',
  'time-regression',
  'state-forbids',
  'send-out-of-order',
  'enrol-session-expired',
  'enrol-session-still-fresh',
  'superseded-response',
  'device-mismatch',
  'verification-mismatch',
  'reconciliation-required',
  'reconciliation-mismatch',
  'server-contract-missing',
  'mixed-version-fence',
  'server-time-missing',
  'proof-insufficient',
  'record-invalid',
  'event-unknown',
] as const;

/** One refusal code of the split model. */
export type NexusDeviceSplitRefusalCode = (typeof NEXUS_DEVICE_SPLIT_REFUSAL_CODES)[number];

/** A typed refusal. The message is fixed text per code: it never quotes an input. */
export interface NexusDeviceSplitRefusal {
  /** The stable code. */
  readonly code: NexusDeviceSplitRefusalCode;
  /** The record's state when it refused, or `null` when no record exists yet. */
  readonly state: NexusDeviceSplitState | null;
  /** Fixed, secret-free text for the code. */
  readonly message: string;
}

/**
 * The server's definitive refusals, as codes: a closed list. Any reason the
 * server gives that is not here is recorded as `server-refused`, and its text
 * is not kept anywhere.
 */
export const NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES = [
  'device-keys-changed',
  'device-other-account',
  'device-revoked',
  'device-id-taken',
  'device-limit',
  'proof-invalid',
  'credential-revoked-reenrolled',
  'credential-revoked-rotated',
  'credential-revoked-signed-out',
  'credential-revoked-revoked',
  'server-refused',
] as const;

/** One server refusal code. */
export type NexusDeviceSplitServerRefusalCode =
  (typeof NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES)[number];

/** A definitive server refusal, as recorded: a status and a code, never free text. */
export interface NexusDeviceSplitServerRefusal {
  /** HTTP status (400 to 499). */
  readonly status: number;
  /** The code. */
  readonly code: NexusDeviceSplitServerRefusalCode;
}

/**
 * Every scope a device credential can carry (the device contract's
 * `DeviceScope`). A scope list is compared as a strict array of these
 * strings: nothing else is a scope and nothing is coerced into one.
 */
export const NEXUS_DEVICE_SPLIT_KNOWN_SCOPES = [
  'account:read',
  'devices:read',
  'projects:read',
  'projects:write',
  'sync:read',
  'sync:write',
  'keys:read',
  'keys:write',
] as const;

/** What the caller may do next with a record. */
export const NEXUS_DEVICE_SPLIT_NEXT_ACTIONS = [
  'send-enrol',
  'reconcile-with-server',
  'owner-sign-in',
  'await-server-contract',
  'verify-credential',
  'install-identity',
  'purge-when-proven',
  'keep-quarantined',
  'none',
] as const;

/** One next action. */
export type NexusDeviceSplitNextAction = (typeof NEXUS_DEVICE_SPLIT_NEXT_ACTIONS)[number];

/**
 * Why a record is being held where it is.
 *
 * - `enrol-outcome-unknown`: E1 was sent and no authoritative outcome is known.
 * - `enrol-session-expired`: a fresh owner sign-in is needed.
 * - `server-lacks-idempotent-intent`: the server cannot state what it committed.
 * - `new-credential-unverified`: E2 has not confirmed the new credential.
 * - `awaiting-purge-proof`: installed; the quarantined copy waits for a full purge proof.
 * - `server-lacks-issuance-generation`: installed; the server supplies no generation facts,
 *   so the quarantined copy stays quarantined indefinitely.
 * - `server-refused`: the server's definitive refusal ended the attempt.
 */
export const NEXUS_DEVICE_SPLIT_HOLD_REASONS = [
  'enrol-outcome-unknown',
  'enrol-session-expired',
  'server-lacks-idempotent-intent',
  'new-credential-unverified',
  'awaiting-purge-proof',
  'server-lacks-issuance-generation',
  'server-refused',
] as const;

/** One hold reason. */
export type NexusDeviceSplitHoldReason = (typeof NEXUS_DEVICE_SPLIT_HOLD_REASONS)[number];

/** How an E1 failure for the new id is classified. */
export const NEXUS_DEVICE_SPLIT_ENROL_FAILURE_KINDS = [
  'unknown',
  'session-rejected',
  'refused',
] as const;

/** One E1 failure class. */
export type NexusDeviceSplitEnrolFailureKind =
  (typeof NEXUS_DEVICE_SPLIT_ENROL_FAILURE_KINDS)[number];

/**
 * Every operation that could act on the COPIED device or its credential: a
 * closed list of what a split never does. The two `session-*` routes need
 * only the owner session a split holds while it enrols, so they are listed
 * beside the device's own routes.
 */
export const NEXUS_DEVICE_SPLIT_FORBIDDEN_OLD_DEVICE_OPERATIONS = [
  { operation: 'enrol', method: 'POST', path: '/v1/devices/enroll' },
  { operation: 'device-self-sign-out', method: 'POST', path: '/v1/devices/self/sign-out' },
  { operation: 'device-self-revoke', method: 'DELETE', path: '/v1/devices/self' },
  { operation: 'device-self-rotate', method: 'POST', path: '/v1/devices/self/credential/rotate' },
  { operation: 'session-sign-out-device', method: 'POST', path: '/v1/devices/:deviceId/sign-out' },
  { operation: 'session-revoke-device', method: 'DELETE', path: '/v1/devices/:deviceId' },
  { operation: 'probe-with-old-credential', method: 'GET', path: '/v1/whoami' },
] as const;

/** One operation a split never performs on the copied device. */
export type NexusDeviceSplitForbiddenOldDeviceOperation =
  (typeof NEXUS_DEVICE_SPLIT_FORBIDDEN_OLD_DEVICE_OPERATIONS)[number]['operation'];

/**
 * A request for the copied (old) device. The split model derives none, in
 * any state: the list it returns is always empty.
 */
export interface NexusDeviceSplitOldDeviceRequest {
  /** The copied device id. */
  readonly deviceId: string;
  /** What would be asked of the server. */
  readonly operation: NexusDeviceSplitForbiddenOldDeviceOperation;
}

/**
 * What the server can state, as the caller established it. Today's production
 * server has neither.
 */
export interface NexusDeviceSplitServerContract {
  /**
   * The server keeps an idempotent enrolment intent or status keyed by the
   * attempt id, and can state the credential it committed for it.
   */
  readonly idempotentIntent: boolean;
  /** The server supplies a generation or issuance identifier per device. */
  readonly issuanceGeneration: boolean;
}

/** A device's two key fingerprints as the server reports them (`SHA256:` strings). */
export interface NexusDeviceSplitKeyFingerprints {
  /** Fingerprint of the Ed25519 signing key. */
  readonly signing: string;
  /** Fingerprint of the X25519 encryption key. */
  readonly encryption: string;
}

/** When each step of the attempt happened (ISO 8601, local clock), `null` until it does. */
export interface NexusDeviceSplitTimestamps {
  /** The copy was quarantined and the new identity minted. */
  readonly preparedAt: string;
  /** The first E1 dispatch. */
  readonly firstSentAt: string | null;
  /** The latest E1 dispatch. */
  readonly lastSentAt: string | null;
  /** The enrol session expired or was rejected (latest time). */
  readonly sessionExpiredAt: string | null;
  /** The attempt was held for a missing server contract. */
  readonly heldAt: string | null;
  /** The credential was recorded locally (its server issuance time is the credential's own). */
  readonly issuedAt: string | null;
  /** E2 first failed to confirm it. */
  readonly unverifiedAt: string | null;
  /** E2 confirmed it. */
  readonly verifiedAt: string | null;
  /** The new identity became canonical. */
  readonly installedAt: string | null;
  /** The quarantined copy was destroyed. */
  readonly purgedAt: string | null;
  /** The server definitively refused. */
  readonly refusedAt: string | null;
  /** The record last changed. */
  readonly updatedAt: string;
}

/**
 * Secret-free view of a split record: what `toJSON()`, `toString()` and any
 * diagnostic show. It holds states, codes, counters, times and identifiers
 * that are not secrets: device ids and credential ids in full (they are
 * server row ids that authenticate nothing, and an operator compares them
 * with the fleet list), and key FINGERPRINTS. It never holds key material,
 * public or private, nor a token.
 */
export interface NexusDeviceSplitView {
  /** The attempt's id (client-side only). */
  readonly attemptId: string;
  /** Normalized API origin of the account. */
  readonly origin: string;
  /** The account's opaque id. */
  readonly userId: string;
  /** The copied device id; never the subject of a request. */
  readonly oldDeviceId: string;
  /** Server id of the copied credential. */
  readonly oldCredentialId: string;
  /** The device id read from the local store when the attempt was prepared. */
  readonly observedLocalDeviceId: string;
  /** The one new device id of this attempt. */
  readonly newDeviceId: string;
  /** Fingerprints of the new identity's keys. */
  readonly newKeyFingerprints: NexusDeviceSplitKeyFingerprints;
  /** Fingerprints of the copied identity's keys. */
  readonly oldKeyFingerprints: NexusDeviceSplitKeyFingerprints;
  /** Server id of the new credential, once held. */
  readonly newCredentialId: string | null;
  /** Server issuance time of the new credential, once held. */
  readonly newCredentialIssuedAt: string | null;
  /** The credential id an authoritative status named for this attempt, if any. */
  readonly reconciledCredentialId: string | null;
  /** The server contract last recorded, `null` before the first send. */
  readonly serverContract: NexusDeviceSplitServerContract | null;
  /** Where the attempt stands. */
  readonly state: NexusDeviceSplitState;
  /** E1 dispatches so far. */
  readonly sendCount: number;
  /** When the enrol session last used began, `null` before the first send. */
  readonly enrolSessionStartedAt: string | null;
  /** `revokedReason` of the 401 the copied credential received: `reenrolled` or `rotated`. */
  readonly displacedReason: 'reenrolled' | 'rotated';
  /** Why the record is held where it is, `null` when it is not held. */
  readonly hold: NexusDeviceSplitHoldReason | null;
  /** The definitive refusal, in state `refused`. */
  readonly serverRefusal: NexusDeviceSplitServerRefusal | null;
  /** Step times. */
  readonly timestamps: NexusDeviceSplitTimestamps;
  /** Whether the quarantined copy still exists. Its content is never shown. */
  readonly quarantine: 'held' | 'destroyed';
  /** What the caller may do next. */
  readonly next: NexusDeviceSplitNextAction;
}

/** One step of a dry-run plan. */
export interface NexusDeviceSplitPlanStep {
  /** Stable step name. */
  readonly step: 'quarantine' | 'enrol-new-device' | 'reconcile' | 'verify' | 'install' | 'purge';
  /** What the step does, in words. */
  readonly description: string;
  /** The one request the step sends, or `null` for a local step. */
  readonly request: string | null;
  /** The device id that request is about (always the new one), or `null` for a local step. */
  readonly deviceId: string | null;
}

/** What a split WOULD do, without secrets and without doing it. */
export interface NexusDeviceSplitPlan {
  /** Whether the preconditions hold. */
  readonly feasible: boolean;
  /** Why not, when they do not. */
  readonly refusal: NexusDeviceSplitRefusal | null;
  /** Normalized API origin, or `null` when the input's origin is not valid. */
  readonly origin: string | null;
  /** The account's id, or `null` when the input's is not valid. */
  readonly userId: string | null;
  /** The copied device id, `null` when the plan is not feasible. */
  readonly oldDeviceId: string | null;
  /** The copied credential's server id, `null` when the plan is not feasible. */
  readonly oldCredentialId: string | null;
  /** The new device id the attempt would enrol, `null` when the plan is not feasible. */
  readonly newDeviceId: string | null;
  /** The steps, in order; empty when the plan is not feasible. */
  readonly steps: readonly NexusDeviceSplitPlanStep[];
  /** Requests for the copied device id: always empty. */
  readonly oldDeviceRequests: readonly NexusDeviceSplitOldDeviceRequest[];
  /** What the split never does, stated for the operator. */
  readonly never: readonly string[];
  /** Where the attempt would be held under the server contract given, in words. */
  readonly caveats: readonly string[];
}
