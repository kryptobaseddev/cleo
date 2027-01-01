/**
 * The transitions of a split record.
 *
 * Part of the pure, inert split model: see `nexus-device-split.ts`, which
 * re-exports the public surface. This file reads no file, opens no socket
 * and reads no clock.
 *
 * @task T16823
 * @task T14975
 */

import {
  NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES,
  type NexusDeviceSplitEnrolFailureKind,
  type NexusDeviceSplitServerRefusalCode,
} from '@cleocode/contracts/nexus-device-split.js';
import {
  type Context,
  issuanceProblem,
  reconciliationProblem,
  whoamiProblem,
} from './nexus-device-split-observations.js';
import { install, installNexusDeviceSplit } from './nexus-device-split-projection.js';
import {
  advance,
  type NexusDeviceSplitRecord,
  type NexusDeviceSplitResult,
  plainOf,
  recordOrNull,
  refuse,
  unchanged,
} from './nexus-device-split-record.js';
import {
  NEXUS_DEVICE_SPLIT_PURGE_ASSERTION,
  type NexusDeviceSplitEnrolOutcome,
  type NexusDeviceSplitEvent,
  type NexusDeviceSplitExpected,
  type NexusDeviceSplitIntentStatus,
  type NexusDeviceSplitOptions,
} from './nexus-device-split-types.js';
import {
  canonicalUuid,
  HOLDS_CREDENTIAL,
  isContract,
  isCredentialIdentity,
  isObject,
  isSendNumber,
  limitsOf,
  REVOKED_REASONS,
  SESSION_REJECTED_403,
  sameFingerprints,
  staleness,
  timeOf,
  VERIFIED_STATES,
} from './nexus-device-split-validation.js';

/** The event of one type. */
export type EventOf<T extends NexusDeviceSplitEvent['type']> = Extract<
  NexusDeviceSplitEvent,
  { readonly type: T }
>;

/** The `send` transition. */
export function onSend(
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
  // Inclusive, as the server judges it: a session exactly at the limit still enrols.
  if (ctx.now - started > ctx.limits.enrolSessionMaxAgeMs) {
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

/** The `expire-session` transition. */
export function onExpireSession(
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
  if (ctx.now - started <= ctx.limits.enrolSessionMaxAgeMs) {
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

/** A `response` that carries a credential. */
export function onIssued(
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

/** The `response` transition. */
export function onResponse(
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

/** A `reconcile` whose status names a committed credential. */
export function onCommitted(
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

/** The `reconcile` transition. */
export function onReconcile(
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

/** The `verify` transition. */
export function onVerify(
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

/** The `purge` transition. */
export function onPurge(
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
