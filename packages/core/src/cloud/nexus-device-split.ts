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
 * What this model is NOT yet bound to. It is an INERT model: nothing calls it.
 * `idempotentIntent`, `issuanceGeneration` and the mixed-version fence are
 * plain values the CALLER supplies; there is no signed server binding behind
 * them yet, so each must stay false (the fence: not cleared) until the frozen
 * server contract (revision 5) is implemented. An intent status carries no
 * signed owner, origin, revision or generation binding either. A purge cannot
 * succeed against today's server and must not be wired. "Verified" means
 * verified against the modelled shape; parity with the wire is provided only
 * through the key adapter (`nexusDeviceSplitKeyFingerprint`,
 * `nexusDeviceSplitWhoamiKeyFingerprints`). Sealed storage and the provenance
 * of a restored record belong to a separate later module.
 *
 * Secrets (the quarantined copied entry, the new private keys, the new
 * credential's token) live in private fields. `toJSON()`, `toString()`,
 * `util.inspect` and every refusal show only {@link redactNexusDeviceSplit}'s
 * view; {@link exportNexusDeviceSplit} is the one explicit path to them.
 *
 * @task T16823
 * @task T14975
 */

export { nexusDeviceSplitWhoamiKeyFingerprints } from './nexus-device-split-observations.js';
export { prepareNexusDeviceSplit } from './nexus-device-split-prepare.js';
export {
  installNexusDeviceSplit,
  type NexusDeviceSplitPlacement,
  nexusDeviceSplitOldDeviceRequests,
  placeNexusDeviceSplitSlot,
  planNexusDeviceSplit,
} from './nexus-device-split-projection.js';
export {
  exportNexusDeviceSplit,
  NexusDeviceSplitRecord,
  type NexusDeviceSplitResult,
  NexusDeviceSplitSlotWrite,
  redactNexusDeviceSplit,
  restoreNexusDeviceSplit,
  serializeNexusDeviceSplit,
} from './nexus-device-split-record.js';
export {
  applyNexusDeviceSplitEvent,
  classifyNexusDeviceSplitEnrolFailure,
  nexusDeviceSplitServerRefusalCode,
} from './nexus-device-split-state.js';
export {
  NEXUS_DEVICE_SPLIT_LIMITS,
  NEXUS_DEVICE_SPLIT_PURGE_ASSERTION,
  NEXUS_DEVICE_SPLIT_RECORD_VERSION,
  type NexusDeviceSplitCopyEvidence,
  type NexusDeviceSplitDeviceFacts,
  type NexusDeviceSplitDevices,
  type NexusDeviceSplitEnrolOutcome,
  type NexusDeviceSplitEvent,
  type NexusDeviceSplitExistingDevices,
  type NexusDeviceSplitExpected,
  type NexusDeviceSplitInstallEvent,
  type NexusDeviceSplitInstallInput,
  type NexusDeviceSplitIntentStatus,
  type NexusDeviceSplitLimits,
  type NexusDeviceSplitMixedVersionFence,
  type NexusDeviceSplitOldCredentialObservation,
  type NexusDeviceSplitOptions,
  type NexusDeviceSplitPlain,
  type NexusDeviceSplitPlanFacts,
  type NexusDeviceSplitPrepareInput,
  type NexusDeviceSplitPurgeProof,
  type NexusDeviceSplitReconciliation,
  type NexusDeviceSplitSlot,
  type NexusDeviceSplitVerifyOutcome,
  type NexusDeviceSplitWhoami,
} from './nexus-device-split-types.js';
export { nexusDeviceSplitKeyFingerprint } from './nexus-device-split-validation.js';
