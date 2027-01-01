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
 * - `sent`: E1 for the NEW id was dispatched at least once; its outcome is unknown.
 * - `session-expired`: sent, outcome unknown, and the enrol session is too old or was
 *   rejected: neither a re-send nor adopting an answer is allowed until a new owner sign-in.
 * - `issued`: the latest E1 answered with a credential for the new id.
 * - `verified`: E2 confirmed that credential, device and account.
 * - `installed`: the new identity is the canonical one; the copied entry stays quarantined.
 * - `purged`: the quarantined copied credential was destroyed. Terminal.
 * - `refused`: the server definitively refused the new id; the copy stays quarantined. Terminal.
 */
export const NEXUS_DEVICE_SPLIT_STATES = [
  'prepared',
  'sent',
  'session-expired',
  'issued',
  'verified',
  'installed',
  'purged',
  'refused',
] as const;

/** One state of a split attempt. */
export type NexusDeviceSplitState = (typeof NEXUS_DEVICE_SPLIT_STATES)[number];

/**
 * Why the model refused an input or an event. A refusal never changes the
 * record.
 *
 * - `invalid-input`: a malformed id, time, key or credential.
 * - `account-missing`: no entry for the origin and account.
 * - `cas-mismatch`: the entry is not the expected old device id and credential id.
 * - `pending-operation`: the copied entry holds a pending, retired, race-candidate or intent slot.
 * - `old-credential-not-displaced`: the copied credential is live, unknown, or was ended on purpose.
 * - `new-identity-not-fresh`: the new id or keys repeat the copied ones.
 * - `state-forbids`: the event has no transition from the record's state.
 * - `send-out-of-order`: the send number skips ahead.
 * - `enrol-session-expired`: the enrol session is at or past its age limit.
 * - `enrol-session-not-newer`: a new sign-in must start after the session on record.
 * - `enrol-session-still-fresh`: the session has not reached its age limit.
 * - `superseded-response`: the answer belongs to an older send; a later send may have displaced it.
 * - `device-mismatch`: E1 answered for another device id.
 * - `verification-mismatch`: E2 named another account, device or credential.
 * - `issued-credential-rejected`: E2 refused the issued credential.
 * - `proof-insufficient`: the purge proof does not show the other holder on its own credential.
 * - `event-unknown`: not an event of this model.
 */
export const NEXUS_DEVICE_SPLIT_REFUSAL_CODES = [
  'invalid-input',
  'account-missing',
  'cas-mismatch',
  'pending-operation',
  'old-credential-not-displaced',
  'new-identity-not-fresh',
  'state-forbids',
  'send-out-of-order',
  'enrol-session-expired',
  'enrol-session-not-newer',
  'enrol-session-still-fresh',
  'superseded-response',
  'device-mismatch',
  'verification-mismatch',
  'issued-credential-rejected',
  'proof-insufficient',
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

/** What the caller may do next with a record. */
export const NEXUS_DEVICE_SPLIT_NEXT_ACTIONS = [
  'send-enrol',
  'await-answer-or-resend',
  'owner-sign-in',
  'verify-credential',
  'install-identity',
  'purge-when-proven',
  'none',
] as const;

/** One next action. */
export type NexusDeviceSplitNextAction = (typeof NEXUS_DEVICE_SPLIT_NEXT_ACTIONS)[number];

/** How the server classified an E1 failure for the new id. */
export const NEXUS_DEVICE_SPLIT_ENROL_FAILURE_KINDS = [
  'unknown',
  'session-rejected',
  'refused',
] as const;

/** One E1 failure class. */
export type NexusDeviceSplitEnrolFailureKind =
  (typeof NEXUS_DEVICE_SPLIT_ENROL_FAILURE_KINDS)[number];

/** A definitive server refusal, as recorded. */
export interface NexusDeviceSplitServerRefusal {
  /** HTTP status. */
  readonly status: number;
  /** `details.reason`, or `null` when the server gave none. */
  readonly reason: string | null;
}

/** When each step of the attempt happened (ISO 8601), `null` until it does. */
export interface NexusDeviceSplitTimestamps {
  /** The copy was quarantined and the new identity minted. */
  readonly preparedAt: string;
  /** The first E1 dispatch. */
  readonly firstSentAt: string | null;
  /** The latest E1 dispatch. */
  readonly lastSentAt: string | null;
  /** The enrol session expired or was rejected (latest time). */
  readonly sessionExpiredAt: string | null;
  /** E1 answered with a credential. */
  readonly issuedAt: string | null;
  /** E2 confirmed it. */
  readonly verifiedAt: string | null;
  /** The new identity became canonical. */
  readonly installedAt: string | null;
  /** The quarantined copy was destroyed. */
  readonly purgedAt: string | null;
  /** The server definitively refused. */
  readonly refusedAt: string | null;
}

/** The public half of a device's two key pairs (base64). */
export interface NexusDeviceSplitPublicKeys {
  /** X25519 public key. */
  readonly encryption: string;
  /** Ed25519 public key. */
  readonly signing: string;
}

/**
 * Secret-free view of a split record: what `toJSON()`, `toString()` and any
 * diagnostic show. It holds ids, public keys, counters and times only.
 */
export interface NexusDeviceSplitView {
  /** The attempt's id (client-side only: the server ignores it). */
  readonly attemptId: string;
  /** API origin of the account. */
  readonly origin: string;
  /** The account. */
  readonly userId: string;
  /** The copied device id; never sent anywhere by this model. */
  readonly oldDeviceId: string;
  /** Server id of the copied credential. */
  readonly oldCredentialId: string;
  /** The device id read from the local store when the attempt was prepared. */
  readonly observedLocalDeviceId: string;
  /** The one new device id of this attempt. */
  readonly newDeviceId: string;
  /** Public keys of the new identity. */
  readonly newPublicKeys: NexusDeviceSplitPublicKeys;
  /** Server id of the new credential, once issued. */
  readonly newCredentialId: string | null;
  /** Where the attempt stands. */
  readonly state: NexusDeviceSplitState;
  /** E1 dispatches so far. */
  readonly sendCount: number;
  /** When the enrol session in use began, `null` before the first send. */
  readonly enrolSessionStartedAt: string | null;
  /** `revokedReason` of the copied credential's 401, `null` when absent. */
  readonly displacedReason: string | null;
  /** The definitive refusal, in state `refused`. */
  readonly serverRefusal: NexusDeviceSplitServerRefusal | null;
  /** Step times. */
  readonly timestamps: NexusDeviceSplitTimestamps;
  /** Whether the quarantined copy still exists. Its content is never shown. */
  readonly quarantine: 'held' | 'destroyed';
  /** What the caller may do next. */
  readonly next: NexusDeviceSplitNextAction;
}

/**
 * A request for the copied (old) device id. The split model derives none, in
 * any state: the list it returns is always empty.
 */
export interface NexusDeviceSplitOldDeviceRequest {
  /** The copied device id. */
  readonly deviceId: string;
  /** What would be asked of the server. */
  readonly action: 'sign-out' | 'revoke' | 'enrol';
}

/** One step of a dry-run plan. */
export interface NexusDeviceSplitPlanStep {
  /** Stable step name. */
  readonly step: 'quarantine' | 'enrol-new-device' | 'verify' | 'install' | 'purge';
  /** What the step does, in words. */
  readonly description: string;
  /** The one request the step sends, or `null` for a local step. */
  readonly request: string | null;
  /** The device id that request is about, or `null` for a local step. */
  readonly deviceId: string | null;
}

/** What a split WOULD do, without secrets and without doing it. */
export interface NexusDeviceSplitPlan {
  /** Whether the preconditions hold. */
  readonly feasible: boolean;
  /** Why not, when they do not. */
  readonly refusal: NexusDeviceSplitRefusal | null;
  /** API origin. */
  readonly origin: string;
  /** The account. */
  readonly userId: string;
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
}
