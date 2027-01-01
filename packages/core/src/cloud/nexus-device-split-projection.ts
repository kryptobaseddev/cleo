import type {
  NexusDeviceSplitOldDeviceRequest,
  NexusDeviceSplitPlan,
  NexusDeviceSplitPlanStep,
  NexusDeviceSplitRefusalCode,
  NexusDeviceSplitServerContract,
} from '@cleocode/contracts/nexus-device-split.js';
import { type Context, reconciliationProblem } from './nexus-device-split-observations.js';
import { checkPrepare, prepareNexusDeviceSplit } from './nexus-device-split-prepare.js';
import {
  advance,
  installedEntryOf,
  type NexusDeviceSplitRecord,
  type NexusDeviceSplitResult,
  type NexusDeviceSplitSlotWrite,
  plainOf,
  recordOrNull,
  refusalOf,
  refuse,
  slotWrite,
  unchanged,
} from './nexus-device-split-record.js';
import type {
  NexusDeviceSplitDevices,
  NexusDeviceSplitInstallInput,
  NexusDeviceSplitOptions,
  NexusDeviceSplitPlanFacts,
  NexusDeviceSplitPrepareInput,
} from './nexus-device-split-types.js';
import {
  casProblem,
  hasPendingOperation,
  isCanonicalUuid,
  isContract,
  isObject,
  limitsOf,
  NO_REQUESTS,
  normalOrigin,
  readSlot,
  sameJson,
  timeOf,
  VERIFIED_STATES,
} from './nexus-device-split-validation.js';

/** The install compare-and-swap, with the time already checked. */
export function install(
  record: NexusDeviceSplitRecord,
  input: NexusDeviceSplitInstallInput,
  ctx: Context,
): NexusDeviceSplitResult {
  const p = plainOf(record);
  if (!isContract(input.serverContract)) return refuse('invalid-input', record);
  // Both the slot and the state are judged on every call, in this order:
  // 1 a slot that is not a verified read, or is absent; 2 a state with nothing
  // to install; 3 the slot's content; 4 the reconciliation. Every one of them
  // is a refusal, and a refusal never carries an entry to write.
  const slot = readSlot(input.currentSlot);
  if (slot === null) return refuse('slot-unverified', record);
  if (slot.kind === 'absent') return refuse('account-missing', record);
  const credential = p.newCredential;
  if (credential === null || !VERIFIED_STATES.includes(p.state)) {
    return refuse('state-forbids', record);
  }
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

/** What a split never does, in words. */
export const NEVER_DONE: readonly string[] = Object.freeze([
  'no enrolment, sign-out, revoke or rotation request for the copied device, by its own credential or by the owner session',
  'no call made with the copied credential',
  'no second enrolment request unless the server keeps an idempotent intent for the attempt',
  'no second new device id: the attempt has one id and one key set for good',
  'no return to the copied identity once the new one is installed',
  'no project link, push, pull, restore or mailbox change',
]);

/** The steps of a feasible plan. */
export function planSteps(newDeviceId: string): NexusDeviceSplitPlanStep[] {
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

/** Where the attempt would be held under a server contract. */
export function planCaveats(contract: NexusDeviceSplitServerContract): string[] {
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
    const userId = isObject(input) && isCanonicalUuid(input.userId) ? input.userId : null;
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
