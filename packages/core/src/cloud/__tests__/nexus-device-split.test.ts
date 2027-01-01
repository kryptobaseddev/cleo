/**
 * The pure state model of splitting a copied Cleo Nexus device (T16823,
 * T14975). Nothing here touches the network or the real home. Two tests
 * touch a disk: one reads the model's own source text to pin its imports,
 * one writes the installed entry into a NexusDeviceStore in a synthetic
 * private directory under the test's temp dir.
 *
 * @task T16823
 * @task T14975
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import {
  NEXUS_DEVICE_SPLIT_FORBIDDEN_OLD_DEVICE_OPERATIONS,
  NEXUS_DEVICE_SPLIT_KNOWN_SCOPES,
  NEXUS_DEVICE_SPLIT_REFUSAL_CODES,
  NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES,
  NEXUS_DEVICE_SPLIT_STATES,
  type NexusDeviceSplitKeyFingerprints,
  type NexusDeviceSplitServerContract,
  type NexusDeviceSplitState,
} from '@cleocode/contracts/nexus-device-split.js';
import { describe, expect, it } from 'vitest';
import {
  guardNexusDeviceSecrets,
  NEXUS_DEVICE_SCOPES,
  type NexusDeviceCurrentCredential,
  type NexusDeviceEntry,
  type NexusDeviceKeys,
  NexusDeviceStore,
} from '../nexus-device.js';
import {
  applyNexusDeviceSplitEvent,
  classifyNexusDeviceSplitEnrolFailure,
  exportNexusDeviceSplit,
  installNexusDeviceSplit,
  NEXUS_DEVICE_SPLIT_LIMITS,
  type NexusDeviceSplitDeviceFacts,
  type NexusDeviceSplitDevices,
  type NexusDeviceSplitEvent,
  type NexusDeviceSplitIntentStatus,
  type NexusDeviceSplitPlain,
  type NexusDeviceSplitPlanFacts,
  type NexusDeviceSplitPrepareInput,
  type NexusDeviceSplitReconciliation,
  type NexusDeviceSplitRecord,
  type NexusDeviceSplitResult,
  type NexusDeviceSplitSlot,
  type NexusDeviceSplitWhoami,
  nexusDeviceSplitKeyFingerprint,
  nexusDeviceSplitOldDeviceRequests,
  nexusDeviceSplitServerRefusalCode,
  nexusDeviceSplitWhoamiKeyFingerprints,
  placeNexusDeviceSplitSlot,
  planNexusDeviceSplit,
  prepareNexusDeviceSplit,
  redactNexusDeviceSplit,
  restoreNexusDeviceSplit,
  serializeNexusDeviceSplit,
} from '../nexus-device-split.js';

const API = 'https://api.nexus.test';
const OTHER_API = 'https://other.nexus.test';
const USER = '0198a1b2-0000-7000-8000-0000000000aa';
const USER2 = '0198a1b2-0000-7000-8000-0000000000bb';
const OLD_ID = '0198a1b2-0000-7000-8000-00000000c0de';
const NEW_ID = '0198a1b2-0000-7000-8000-00000000f4e5';
const THIRD_ID = '0198a1b2-0000-7000-8000-00000000abcd';
const OLD_CRED = '0198ffff-0000-7000-8000-000000000001';
const NEW_CRED_A = '0198ffff-0000-7000-8000-00000000000a';
const NEW_CRED_B = '0198ffff-0000-7000-8000-00000000000b';
/** The attempt's id: a lowercase UUID, like every id the server takes. */
const ATTEMPT = '0198a1b2-0000-7000-8000-00000a77e3b1';
const OTHER_ATTEMPT = '0198a1b2-0000-7000-8000-00000a77e3b2';

/** A 43-character body starting with `marker`, so a leak is unmistakable. */
function canary(marker: string): string {
  return marker.padEnd(43, 'x');
}

const OLD_TOKEN = `cnx_d1_${canary('CANARYoldTOKEN')}`;
/**
 * A canonical base64 32-byte key starting with `marker`: 43 characters whose
 * last one leaves the two spare bits zero, then the padding.
 */
function keyCanary(marker: string, fill = 'x'): string {
  return `${marker.padEnd(42, fill)}w=`;
}

const OLD_ENC_PRIV = keyCanary('CANARYoldENCpriv');
const OLD_SIG_PRIV = keyCanary('CANARYoldSIGpriv');
const NEW_ENC_PRIV = keyCanary('CANARYnewENCpriv');
const NEW_SIG_PRIV = keyCanary('CANARYnewSIGpriv');
const NEW_TOKEN_A = `cnx_d1_${canary('CANARYnewTOKENa')}`;
const NEW_TOKEN_B = `cnx_d1_${canary('CANARYnewTOKENb')}`;
const OLD_SECRETS = [OLD_TOKEN, OLD_ENC_PRIV, OLD_SIG_PRIV];
const NEW_KEY_SECRETS = [NEW_ENC_PRIV, NEW_SIG_PRIV];
const ALL_SECRETS = [...OLD_SECRETS, ...NEW_KEY_SECRETS, NEW_TOKEN_A, NEW_TOKEN_B, 'CANARY'];

const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const at = (ms: number): string => new Date(T0 + ms).toISOString();
const LIMITS = NEXUS_DEVICE_SPLIT_LIMITS;
const LIMIT = LIMITS.enrolSessionMaxAgeMs;
const SKEW = LIMITS.serverClockSkewToleranceMs;

function publicKey(marker: string): string {
  return keyCanary(marker, 'P');
}

const OLD_KEYS: NexusDeviceKeys = {
  encryption: { publicKey: publicKey('oldENCpub'), privateKey: OLD_ENC_PRIV },
  signing: { publicKey: publicKey('oldSIGpub'), privateKey: OLD_SIG_PRIV },
};
const NEW_KEYS: NexusDeviceKeys = {
  encryption: { publicKey: publicKey('newENCpub'), privateKey: NEW_ENC_PRIV },
  signing: { publicKey: publicKey('newSIGpub'), privateKey: NEW_SIG_PRIV },
};
const THIRD_KEYS: NexusDeviceKeys = {
  encryption: { publicKey: publicKey('thirdENCpub'), privateKey: keyCanary('thirdENCpriv') },
  signing: { publicKey: publicKey('thirdSIGpub'), privateKey: keyCanary('thirdSIGpriv') },
};

function fingerprint(publicKey: string): string {
  const value = nexusDeviceSplitKeyFingerprint(publicKey);
  if (value === null) throw new Error('not a canonical key');
  return value;
}

function fingerprints(keys: NexusDeviceKeys): NexusDeviceSplitKeyFingerprints {
  return {
    signing: fingerprint(keys.signing.publicKey),
    encryption: fingerprint(keys.encryption.publicKey),
  };
}
const OLD_FP = fingerprints(OLD_KEYS);
const NEW_FP = fingerprints(NEW_KEYS);
const THIRD_FP = fingerprints(THIRD_KEYS);

const SCOPES: NexusDeviceCurrentCredential['scopes'] = ['account:read', 'sync:read', 'sync:write'];
/** Server issuance time of the copied credential. */
const OLD_ISSUED = at(-3_600_000);
/** Server issuance time of the new credential. */
const NEW_ISSUED = at(3_500);

function copiedEntry(extra: Partial<NexusDeviceEntry> = {}): NexusDeviceEntry {
  return {
    deviceId: OLD_ID,
    createdAt: at(-86_400_000),
    keys: structuredClone(OLD_KEYS),
    current: {
      credentialId: OLD_CRED,
      token: OLD_TOKEN,
      profile: 'device',
      scopes: ['account:read', 'sync:read'],
      createdAt: OLD_ISSUED,
    },
    pending: null,
    pendingSignOut: null,
    pendingRevoke: null,
    ...extra,
  };
}

const present = (entry: NexusDeviceEntry = copiedEntry()): NexusDeviceSplitSlot => ({
  kind: 'present',
  readUnderLock: true,
  entry,
});
const ABSENT: NexusDeviceSplitSlot = { kind: 'absent', readUnderLock: true };

const TODAY: NexusDeviceSplitServerContract = {
  idempotentIntent: false,
  issuanceGeneration: false,
};
const FULL: NexusDeviceSplitServerContract = { idempotentIntent: true, issuanceGeneration: true };
const FENCE_OK = { otherVersionsMayAct: false } as const;

function prepareInput(
  extra: Partial<NexusDeviceSplitPrepareInput> = {},
): NexusDeviceSplitPrepareInput {
  return {
    attemptId: ATTEMPT,
    origin: API,
    userId: USER,
    currentSlot: present(),
    expected: { oldDeviceId: OLD_ID, oldCredentialId: OLD_CRED },
    observedLocalDeviceId: OLD_ID,
    oldCredential: {
      source: 'received-error',
      observedAt: at(-60_000),
      kind: 'revoked',
      revokedReason: 'reenrolled',
    },
    copyEvidence: {
      ownerAsserted: true,
      attemptId: ATTEMPT,
      assertedAt: at(-30_000),
      physicalIdentity: 'mismatch',
    },
    existingDevices: {
      source: 'session-device-list',
      observedAt: at(-20_000),
      devices: [
        { deviceId: OLD_ID, keys: OLD_FP },
        { deviceId: THIRD_ID, keys: THIRD_FP },
      ],
    },
    newDeviceId: NEW_ID,
    newKeys: structuredClone(NEW_KEYS),
    at: at(0),
    ...extra,
  };
}

function credential(id = NEW_CRED_A, token = NEW_TOKEN_A): NexusDeviceCurrentCredential {
  return { credentialId: id, token, profile: 'device', scopes: [...SCOPES], createdAt: NEW_ISSUED };
}

const SESSION_1 = at(1_000);

/** The calling device as E2 reports it: its PUBLIC keys, its state, and that it is the caller. */
function whoamiDevice(
  extra: Partial<NonNullable<NexusDeviceSplitWhoami['device']>> = {},
): NonNullable<NexusDeviceSplitWhoami['device']> {
  return {
    deviceId: NEW_ID,
    signingPublicKey: NEW_KEYS.signing.publicKey,
    encryptionPublicKey: NEW_KEYS.encryption.publicKey,
    state: 'active',
    profile: 'device',
    current: true,
    ...extra,
  };
}

/** E2 made with the NEW credential shortly before `when`. */
function whoamiAt(when: number, credentialId = NEW_CRED_A): NexusDeviceSplitWhoami {
  return {
    source: 'whoami-new-credential',
    observedAt: at(when - 500),
    serverTime: at(when - 600),
    user: { id: USER },
    credential: {
      kind: 'device',
      credentialId,
      profile: 'device',
      scopes: [...SCOPES],
      createdAt: NEW_ISSUED,
    },
    device: whoamiDevice(),
  };
}

function newFacts(extra: Partial<NexusDeviceSplitDeviceFacts> = {}): NexusDeviceSplitDeviceFacts {
  return {
    deviceId: NEW_ID,
    state: 'active',
    keys: NEW_FP,
    access: {
      profile: 'device',
      scopes: [...SCOPES],
      signedInAt: NEW_ISSUED,
      idleExpiresAt: at(90 * 86_400_000),
    },
    generation: 'gen-new-1',
    ...extra,
  };
}

function oldFacts(extra: Partial<NexusDeviceSplitDeviceFacts> = {}): NexusDeviceSplitDeviceFacts {
  return {
    deviceId: OLD_ID,
    state: 'active',
    keys: OLD_FP,
    access: {
      profile: 'device',
      scopes: ['account:read', 'sync:read'],
      signedInAt: at(-600_000),
      idleExpiresAt: at(80 * 86_400_000),
    },
    generation: 'gen-old-7',
    ...extra,
  };
}

/** Session-authenticated device reads plus E2 with the new credential, shortly before `when`. */
function recon(
  when: number,
  extra: Partial<NexusDeviceSplitReconciliation> = {},
): NexusDeviceSplitReconciliation {
  return {
    source: 'session-device-detail',
    observedAt: at(when - 400),
    newDevice: newFacts(),
    oldDevice: oldFacts(),
    whoami: whoamiAt(when),
    ...extra,
  };
}

function committed(
  when: number,
  extra: Partial<Extract<NexusDeviceSplitIntentStatus, { kind: 'committed' }>> = {},
): NexusDeviceSplitIntentStatus {
  return {
    kind: 'committed',
    observedAt: at(when - 300),
    attemptId: ATTEMPT,
    deviceId: NEW_ID,
    keys: NEW_FP,
    credentialId: NEW_CRED_A,
    issuedAt: NEW_ISSUED,
    credential: null,
    ...extra,
  };
}

/** Event builders. Every time is an offset from T0; defaults follow one monotonic story. */
const ev = {
  send: (
    n: number,
    when = 2_000,
    session = SESSION_1,
    serverContract: NexusDeviceSplitServerContract = FULL,
    mixedVersionFence: { otherVersionsMayAct: boolean } = FENCE_OK,
  ): NexusDeviceSplitEvent => ({
    type: 'send',
    sendNumber: n,
    enrolSessionStartedAt: session,
    at: at(when),
    serverContract,
    mixedVersionFence,
  }),
  lost: (n: number, when = 3_000): NexusDeviceSplitEvent => ({
    type: 'response',
    sendNumber: n,
    at: at(when),
    outcome: { kind: 'unknown' },
  }),
  issued: (n: number, when = 4_000, cred = credential()): NexusDeviceSplitEvent => ({
    type: 'response',
    sendNumber: n,
    at: at(when),
    outcome: { kind: 'issued', deviceId: NEW_ID, credential: cred },
  }),
  refused: (
    n: number,
    when = 4_000,
    reason: string | null = 'device-keys-changed',
  ): NexusDeviceSplitEvent => ({
    type: 'response',
    sendNumber: n,
    at: at(when),
    outcome: { kind: 'refused', status: 409, reason },
  }),
  sessionRejected: (n: number, when = 4_000): NexusDeviceSplitEvent => ({
    type: 'response',
    sendNumber: n,
    at: at(when),
    outcome: { kind: 'session-rejected' },
  }),
  expire: (n: number, when = 1_001 + LIMIT): NexusDeviceSplitEvent => ({
    type: 'expire-session',
    sendNumber: n,
    at: at(when),
  }),
  reconcile: (
    when: number,
    serverContract: NexusDeviceSplitServerContract,
    status: NexusDeviceSplitIntentStatus = { kind: 'unknown' },
  ): NexusDeviceSplitEvent => ({ type: 'reconcile', at: at(when), serverContract, status }),
  verify: (
    when = 6_000,
    whoami: NexusDeviceSplitWhoami = whoamiAt(when),
  ): NexusDeviceSplitEvent => ({
    type: 'verify',
    at: at(when),
    outcome: { kind: 'confirmed', whoami },
  }),
  unconfirmed: (
    when = 6_000,
    cause: 'no-answer' | 'untyped-refusal' = 'no-answer',
  ): NexusDeviceSplitEvent => ({
    type: 'verify',
    at: at(when),
    outcome: { kind: 'unconfirmed', cause },
  }),
  revoked: (
    when = 6_000,
    revokedReason: 'reenrolled' | 'rotated' = 'reenrolled',
  ): NexusDeviceSplitEvent => ({
    type: 'verify',
    at: at(when),
    outcome: { kind: 'revoked', revokedReason },
  }),
  install: (
    when = 8_000,
    currentSlot: NexusDeviceSplitSlot = present(),
    reconciliation: NexusDeviceSplitReconciliation | null = recon(when),
    serverContract: NexusDeviceSplitServerContract = FULL,
  ): NexusDeviceSplitEvent => ({
    type: 'install',
    at: at(when),
    currentSlot,
    reconciliation,
    serverContract,
  }),
  purge: (
    when = 10_000,
    reconciliation: NexusDeviceSplitReconciliation | null = recon(when),
    serverContract: NexusDeviceSplitServerContract = FULL,
    assertion = 'destroy-quarantined-copied-credential',
    expected = { oldDeviceId: OLD_ID, oldCredentialId: OLD_CRED },
  ): NexusDeviceSplitEvent => ({
    type: 'purge',
    at: at(when),
    serverContract,
    reconciliation,
    proof: { assertion: assertion as 'destroy-quarantined-copied-credential', expected },
  }),
};

function prepared(extra: Partial<NexusDeviceSplitPrepareInput> = {}): NexusDeviceSplitRecord {
  const result = prepareNexusDeviceSplit(prepareInput(extra));
  if (!result.ok) throw new Error(`prepare refused: ${result.refusal.code}`);
  return result.record;
}

/** Apply events that must all be accepted. */
function run(
  record: NexusDeviceSplitRecord,
  events: readonly NexusDeviceSplitEvent[],
): NexusDeviceSplitRecord {
  let current = record;
  for (const event of events) {
    const result = applyNexusDeviceSplitEvent(current, event);
    if (!result.ok) throw new Error(`${event.type} refused: ${result.refusal.code}`);
    current = result.record;
  }
  return current;
}

function code(result: NexusDeviceSplitResult): string {
  return result.ok ? 'ok' : result.refusal.code;
}

/** An accepted event sequence into each state. */
const PATHS: Readonly<Record<NexusDeviceSplitState, readonly NexusDeviceSplitEvent[]>> = {
  prepared: [],
  sent: [ev.send(1)],
  'session-expired': [ev.send(1), ev.expire(1)],
  'awaiting-server-contract': [ev.send(1), ev.lost(1), ev.reconcile(3_500, TODAY)],
  issued: [ev.send(1), ev.issued(1)],
  'issued-unverified': [ev.send(1), ev.issued(1), ev.unconfirmed()],
  verified: [ev.send(1), ev.issued(1), ev.verify()],
  installed: [ev.send(1), ev.issued(1), ev.verify(), ev.install()],
  purged: [ev.send(1), ev.issued(1), ev.verify(), ev.install(), ev.purge()],
  refused: [ev.send(1), ev.refused(1)],
};

function inState(state: NexusDeviceSplitState): NexusDeviceSplitRecord {
  const record = run(prepared(), PATHS[state]);
  expect(record.state).toBe(state);
  return record;
}

/** The entry an installed record puts in the canonical slot. */
function installedEntry(cred = credential()): NexusDeviceEntry {
  return {
    deviceId: NEW_ID,
    createdAt: cred.createdAt,
    keys: NEW_KEYS,
    current: cred,
    pending: null,
    pendingSignOut: null,
    pendingRevoke: null,
  };
}

/** Milliseconds after T0 at which the record last changed. */
function clockOf(record: NexusDeviceSplitRecord): number {
  return Date.parse(redactNexusDeviceSplit(record).timestamps.updatedAt) - T0;
}

/**
 * Every event shape the model knows, valid and not, plus garbage, all timed
 * at or after `b` so a late state is not refused for its clock alone.
 */
function everyEvent(b: number): NexusDeviceSplitEvent[] {
  // Late enough that the server's clock has passed the new credential's issuance time.
  const t = b + 10_000;
  const session2 = at(b + 500);
  return [
    ev.send(1, t),
    ev.send(2, t),
    ev.send(2, t, SESSION_1, TODAY),
    ev.send(2, t, session2, FULL),
    ev.send(2, t, session2, TODAY),
    ev.send(2, t, session2, FULL, { otherVersionsMayAct: true }),
    ev.send(1, t, SESSION_1, FULL, { otherVersionsMayAct: true }),
    ev.send(3, t),
    ev.send(3, t, session2, TODAY),
    ev.send(0, t),
    ev.send(2, t, 'not-a-time'),
    ev.send(1, b - 5_000),
    ev.lost(1, t),
    ev.lost(2, t),
    ev.issued(1, t),
    ev.issued(2, t),
    ev.issued(1, t, credential(NEW_CRED_B, NEW_TOKEN_B)),
    ev.issued(2, t, credential(NEW_CRED_B, NEW_TOKEN_B)),
    ev.issued(1, t, { ...credential(), createdAt: 'no-server-time' }),
    {
      type: 'response',
      sendNumber: 1,
      at: at(t),
      outcome: { kind: 'issued', deviceId: OLD_ID, credential: credential() },
    },
    ev.refused(1, t),
    ev.refused(2, t),
    ev.refused(1, t, `leak ${OLD_TOKEN}`),
    ev.sessionRejected(1, t),
    ev.expire(1, t),
    ev.expire(1, t + LIMIT),
    ev.expire(2, t + LIMIT),
    ev.reconcile(t, TODAY),
    ev.reconcile(t, FULL),
    ev.reconcile(t, FULL, committed(t)),
    ev.reconcile(t, FULL, committed(t, { credential: credential() })),
    ev.reconcile(t, FULL, committed(t, { credentialId: NEW_CRED_B })),
    ev.reconcile(t, FULL, committed(t, { deviceId: OLD_ID })),
    ev.reconcile(t, FULL, committed(t, { keys: OLD_FP })),
    ev.reconcile(t, FULL, committed(t, { attemptId: OTHER_ATTEMPT })),
    ev.reconcile(t, FULL, committed(t, { issuedAt: null })),
    ev.reconcile(t, FULL, { kind: 'not-committed', attemptId: ATTEMPT, observedAt: at(t - 100) }),
    ev.reconcile(t, TODAY, committed(t, { credential: credential() })),
    ev.verify(t),
    ev.verify(t, whoamiAt(t, NEW_CRED_B)),
    ev.verify(t, { ...whoamiAt(t), user: { id: USER2 } }),
    ev.verify(t, {
      ...whoamiAt(t),
      credential: {
        kind: 'session',
        credentialId: null,
        profile: null,
        scopes: [...SCOPES],
        createdAt: null,
      },
    }),
    ev.verify(t, { ...whoamiAt(t), observedAt: at(t - 3_600_000) }),
    ev.unconfirmed(t),
    ev.unconfirmed(t, 'untyped-refusal'),
    ev.revoked(t),
    ev.revoked(t, 'rotated'),
    ev.install(t),
    ev.install(t, present(), null),
    ev.install(t, ABSENT),
    ev.install(t, present(installedEntry())),
    ev.install(t, present(installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B)))),
    ev.install(t, present(copiedEntry({ deviceId: THIRD_ID }))),
    ev.install(t, { kind: 'present', readUnderLock: false as never, entry: copiedEntry() }),
    ev.install(t, present(), recon(t, { newDevice: newFacts({ keys: OLD_FP }) })),
    ev.install(t, present(), recon(t, { whoami: whoamiAt(t, NEW_CRED_B) })),
    ev.purge(t),
    ev.purge(t, recon(t), TODAY),
    ev.purge(t, null),
    ev.purge(t, recon(t, { oldDevice: oldFacts({ generation: null }) })),
    ev.purge(t, recon(t), FULL, 'yes'),
    ev.purge(t, recon(t), FULL, undefined, { oldDeviceId: NEW_ID, oldCredentialId: OLD_CRED }),
    // Not events of this model: there is no way back to the copied identity.
    { type: 'rollback', at: at(t) } as never,
    { type: 'abort' } as never,
    { type: 'restore-copied-identity', at: at(t) } as never,
    { type: 'resend', at: at(t) } as never,
    {} as never,
  ];
}

const RANK: Readonly<Record<NexusDeviceSplitState, number>> = {
  prepared: 0,
  sent: 1,
  'session-expired': 1,
  'awaiting-server-contract': 1,
  issued: 2,
  'issued-unverified': 2,
  refused: 2,
  verified: 3,
  installed: 4,
  purged: 5,
};

/**
 * The defined edges. `sent` and `awaiting-server-contract` may also change
 * in place (an idempotent further send under a server contract; a reconciled
 * credential id recorded); no other state does.
 */
const EDGES: Readonly<Record<NexusDeviceSplitState, readonly NexusDeviceSplitState[]>> = {
  prepared: ['sent'],
  sent: ['sent', 'issued', 'session-expired', 'awaiting-server-contract', 'refused'],
  'session-expired': ['sent'],
  'awaiting-server-contract': ['awaiting-server-contract', 'sent', 'issued'],
  issued: ['verified', 'issued-unverified', 'refused'],
  'issued-unverified': ['verified', 'refused'],
  verified: ['installed'],
  installed: ['purged'],
  purged: [],
  refused: [],
};

function expectNoSecret(text: string, secrets: readonly string[] = ALL_SECRETS): void {
  for (const secret of secrets) expect(text).not.toContain(secret);
}

/** Every secret-free surface of a record, as one string. */
function surfaces(record: NexusDeviceSplitRecord): string {
  return [
    JSON.stringify(record),
    JSON.stringify({ nested: [record] }),
    String(record),
    `${record}`,
    record.toString(),
    inspect(record, { depth: 12, showHidden: true, getters: true }),
    JSON.stringify(redactNexusDeviceSplit(record)),
    Object.keys(record).join(','),
    JSON.stringify(Object.entries(record)),
    JSON.stringify({ ...record }),
  ].join('\n');
}

interface WalkEdge {
  readonly from: NexusDeviceSplitRecord;
  readonly event: NexusDeviceSplitEvent;
  readonly result: NexusDeviceSplitResult;
}

/**
 * Every record reachable from `prepared` through the event catalogue. The
 * catalogue is finite and records are deduplicated by their serialised form
 * with the clock masked, so the walk ends.
 */
function explore(): {
  readonly nodes: readonly NexusDeviceSplitRecord[];
  readonly edges: readonly WalkEdge[];
} {
  const start = prepared();
  const shapeOf = (record: NexusDeviceSplitRecord): string =>
    serializeNexusDeviceSplit(record).replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, 'T');
  const seen = new Set([shapeOf(start)]);
  const nodes = [start];
  const edges: WalkEdge[] = [];
  for (let i = 0; i < nodes.length && nodes.length < 4_000; i += 1) {
    const from = nodes[i];
    if (!from) break;
    for (const event of everyEvent(clockOf(from))) {
      const result = applyNexusDeviceSplitEvent(from, event);
      edges.push({ from, event, result });
      if (!result.ok || !result.changed) continue;
      const shape = shapeOf(result.record);
      if (seen.has(shape)) continue;
      seen.add(shape);
      nodes.push(result.record);
    }
  }
  return { nodes, edges };
}

let walk: ReturnType<typeof explore> | null = null;
function theWalk(): ReturnType<typeof explore> {
  walk ??= explore();
  return walk;
}

describe('the module is inert', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const cloud = join(here, '..');
  /** The model and every file it is split into. */
  const files = readdirSync(cloud).filter((name) =>
    /^nexus-device-split(-[a-z]+)?\.ts$/.test(name),
  );
  const contracts = readFileSync(
    join(here, '..', '..', '..', '..', 'contracts', 'src', 'nexus-device-split.ts'),
    'utf-8',
  );

  it('every file of the model imports only a hash, the contracts const data, device-store TYPES and its own siblings', () => {
    expect(files).toContain('nexus-device-split.ts');
    const seen = new Set<string>();
    for (const file of files) {
      const source = readFileSync(join(cloud, file), 'utf-8');
      const statements = [
        ...source.matchAll(/^(?:import|export) (type )?[^;]*? from '([^']+)';/gms),
        ...source.matchAll(/^import ()'([^']+)';/gm),
      ];
      for (const [, typeOnly, specifier] of statements) {
        const sibling = /^\.\/nexus-device-split(-[a-z]+)?\.js$/.test(specifier ?? '');
        const allowed =
          sibling ||
          specifier === 'node:crypto' ||
          specifier === '@cleocode/contracts/nexus-device-split.js' ||
          // The device store is reached for its types only: it is never loaded.
          (specifier === './nexus-device.js' && Boolean(typeOnly));
        expect(allowed, `${file} imports ${specifier}`).toBe(true);
        if (!sibling) seen.add(specifier ?? '');
      }
      expect(source, file).not.toMatch(/\bimport\s*\(/);
      expect(source, file).not.toMatch(/\brequire\s*\(/);
      for (const banned of [
        'node:fs',
        'node:net',
        'node:http',
        'node:https',
        'node:child_process',
        'nexus-enrol',
        'nexus-logout',
        'fetch(',
        'process.env',
        'Date.now',
        'new Date()',
      ]) {
        expect(source, `${file}: ${banned}`).not.toContain(banned);
      }
    }
    expect([...seen].sort()).toEqual([
      './nexus-device.js',
      '@cleocode/contracts/nexus-device-split.js',
      'node:crypto',
    ]);
  });

  it('the contracts file is types and const data only: it imports nothing', () => {
    expect(contracts).not.toMatch(/^import /m);
    expect(contracts).not.toMatch(/^export (async )?function /m);
    expect(contracts).not.toMatch(/^export class /m);
  });

  it('fingerprints are SHA256: and unpadded base64 of the raw public key, as the server prints them', () => {
    const key = NEW_KEYS.signing.publicKey;
    const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64');
    expect(fingerprint(key)).toBe(`SHA256:${digest.replace(/=+$/, '')}`);
    expect(NEW_FP.signing).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });
});

describe('prepareNexusDeviceSplit: quarantine and its preconditions', () => {
  it('prepares a record for the expected copied entry', () => {
    const input = prepareInput();
    const before = JSON.stringify(input);
    const result = prepareNexusDeviceSplit(input);
    expect(code(result)).toBe('ok');
    if (!result.ok) return;
    expect(result.changed).toBe(true);
    const view = redactNexusDeviceSplit(result.record);
    expect(view).toMatchObject({
      attemptId: ATTEMPT,
      origin: API,
      userId: USER,
      oldDeviceId: OLD_ID,
      oldCredentialId: OLD_CRED,
      observedLocalDeviceId: OLD_ID,
      newDeviceId: NEW_ID,
      newKeyFingerprints: NEW_FP,
      oldKeyFingerprints: OLD_FP,
      newCredentialId: null,
      newCredentialIssuedAt: null,
      reconciledCredentialId: null,
      serverContract: null,
      state: 'prepared',
      sendCount: 0,
      enrolSessionStartedAt: null,
      displacedReason: 'reenrolled',
      hold: null,
      quarantine: 'held',
      next: 'send-enrol',
    });
    expect(view.timestamps.preparedAt).toBe(at(0));
    expect(view.timestamps.updatedAt).toBe(at(0));
    expect(JSON.stringify(input)).toBe(before);
  });

  it('quarantines the copied entry verbatim, even when it carries redacting guards', () => {
    const entry = guardNexusDeviceSecrets(copiedEntry());
    // The guard hides secrets from JSON.stringify: a naive copy would lose them.
    expect(JSON.stringify(entry)).not.toContain(OLD_TOKEN);
    const record = prepared({ currentSlot: present(entry) });
    expect(exportNexusDeviceSplit(record).quarantined).toEqual(copiedEntry());
  });

  it('accepts only a credential an error ALREADY RECEIVED showed dead with an explicit reason', () => {
    for (const revokedReason of ['reenrolled', 'rotated'] as const) {
      const result = prepareNexusDeviceSplit(
        prepareInput({
          oldCredential: {
            source: 'received-error',
            observedAt: at(-60_000),
            kind: 'revoked',
            revokedReason,
          },
        }),
      );
      expect(code(result)).toBe('ok');
      if (result.ok) {
        expect(redactNexusDeviceSplit(result.record).displacedReason).toBe(revokedReason);
      }
    }
  });

  type Case = readonly [string, Partial<NexusDeviceSplitPrepareInput> | null, string];
  type Old = NexusDeviceSplitPrepareInput['oldCredential'];
  const observed = (extra: object): Partial<NexusDeviceSplitPrepareInput> => ({
    oldCredential: {
      source: 'received-error',
      observedAt: at(-60_000),
      kind: 'revoked',
      revokedReason: 'reenrolled',
      ...extra,
    } as Old,
  });
  const none = (cause: string): Partial<NexusDeviceSplitPrepareInput> => ({
    oldCredential: { source: 'none', cause } as Old,
  });
  const evidence = (extra: object): Partial<NexusDeviceSplitPrepareInput> => ({
    copyEvidence: {
      ownerAsserted: true,
      attemptId: ATTEMPT,
      assertedAt: at(-30_000),
      physicalIdentity: 'mismatch',
      ...extra,
    } as NexusDeviceSplitPrepareInput['copyEvidence'],
  });
  const listed = (
    devices: NexusDeviceSplitPrepareInput['existingDevices']['devices'],
  ): Partial<NexusDeviceSplitPrepareInput> => ({
    existingDevices: { source: 'session-device-list', observedAt: at(-20_000), devices },
  });
  const slot = (extra: Partial<NexusDeviceEntry>): Partial<NexusDeviceSplitPrepareInput> => ({
    currentSlot: present(copiedEntry(extra)),
  });
  const ended = {
    credentials: [{ credentialId: OLD_CRED, token: OLD_TOKEN }],
    requestedAt: at(-10),
  };

  const refusals: readonly Case[] = [
    // The compare-and-swap on the slot.
    [
      'another old device id',
      { expected: { oldDeviceId: THIRD_ID, oldCredentialId: OLD_CRED } },
      'cas-mismatch',
    ],
    [
      'another old credential id',
      { expected: { oldDeviceId: OLD_ID, oldCredentialId: NEW_CRED_A } },
      'cas-mismatch',
    ],
    ['an observed local id that differs', { observedLocalDeviceId: THIRD_ID }, 'cas-mismatch'],
    ['an absent slot', { currentSlot: ABSENT }, 'account-missing'],
    ['a slot with no current credential', slot({ current: null }), 'cas-mismatch'],
    ['a slot with no keys', slot({ keys: null }), 'slot-unverified'],
    [
      'a slot not read under the lock',
      { currentSlot: { kind: 'present', readUnderLock: false as never, entry: copiedEntry() } },
      'slot-unverified',
    ],
    [
      'a malformed slot',
      { currentSlot: { kind: 'present', readUnderLock: true } as never },
      'slot-unverified',
    ],
    ['a missing slot input', { currentSlot: undefined as never }, 'slot-unverified'],
    ['an empty map in place of a slot', { currentSlot: {} as never }, 'slot-unverified'],
    [
      'a slot with a field the model does not own',
      { currentSlot: present({ ...copiedEntry(), futureField: 'x' }) },
      'slot-unverified',
    ],
    [
      'a slot whose credential has an unknown field',
      slot({ current: { ...credential(OLD_CRED, OLD_TOKEN), extra: 1 } }),
      'slot-unverified',
    ],
    [
      'a pending rotation',
      slot({ pending: { credentialId: null, token: NEW_TOKEN_B, createdAt: at(-10) } }),
      'pending-operation',
    ],
    ['a pending sign-out', slot({ pendingSignOut: ended }), 'pending-operation'],
    ['a pending revoke', slot({ pendingRevoke: ended }), 'pending-operation'],
    [
      'a retired device',
      slot({
        retired: [
          {
            deviceId: THIRD_ID,
            kind: 'sign-out',
            credentials: [{ credentialId: null, token: NEW_TOKEN_B }],
            requestedAt: at(-10),
          },
        ],
      }),
      'pending-operation',
    ],
    [
      'a race candidate',
      slot({ raceCandidate: credential(NEW_CRED_B, NEW_TOKEN_B) }),
      'pending-operation',
    ],
    [
      'an enrol intent',
      slot({
        enrolIntent: {
          deviceId: OLD_ID,
          kind: 'login',
          owner: 'd'.repeat(32),
          startedAt: at(-10),
        },
      }),
      'pending-operation',
    ],
    // What was observed about the copied credential, and how.
    [
      'a live copied credential',
      {
        oldCredential: { source: 'received-error', observedAt: at(-60_000), kind: 'live' } as never,
      },
      'old-credential-not-displaced',
    ],
    [
      'a credential ended by a sign-out',
      observed({ revokedReason: 'signed-out' }),
      'old-credential-not-displaced',
    ],
    [
      'a credential ended by a revoke',
      observed({ revokedReason: 'revoked' }),
      'old-credential-not-displaced',
    ],
    ['a 401 with NO reason', observed({ revokedReason: null }), 'observation-incomplete'],
    [
      'a reason outside the contract',
      observed({ revokedReason: 'mystery' }),
      'observation-incomplete',
    ],
    ['no observation: I/O error', none('io-error'), 'observation-incomplete'],
    ['no observation: corrupt read', none('corrupt-read'), 'observation-incomplete'],
    ['no observation: unsafe read', none('unsafe-read'), 'observation-incomplete'],
    ['no observation: network failure', none('network-failure'), 'observation-incomplete'],
    ['no observation: untyped 401', none('untyped-refusal'), 'observation-incomplete'],
    [
      'a session read alone (no explicit reason)',
      {
        oldCredential: { source: 'session-read', observedAt: at(-60_000), device: oldFacts() },
      },
      'observation-incomplete',
    ],
    ['a missing observation', { oldCredential: undefined as never }, 'observation-incomplete'],
    [
      'a LIVE PROBE made with the copied credential',
      observed({ source: 'probe-with-old-credential' }),
      'old-credential-probe-forbidden',
    ],
    [
      'a probe with the copied credential that answered 200',
      {
        oldCredential: {
          source: 'probe-with-old-credential',
          observedAt: at(-60_000),
          kind: 'live',
        } as Old,
      },
      'old-credential-probe-forbidden',
    ],
    [
      'an observation older than its limit',
      observed({ observedAt: at(-LIMITS.oldCredentialObservationMaxAgeMs - 1) }),
      'observation-stale',
    ],
    ['an observation from the future', observed({ observedAt: at(1) }), 'time-regression'],
    // That this home is a physical copy.
    ['no owner assertion', evidence({ ownerAsserted: false }), 'copy-not-established'],
    [
      'an owner assertion for another attempt',
      evidence({ attemptId: OTHER_ATTEMPT }),
      'copy-not-established',
    ],
    [
      'a physical identity that matches',
      evidence({ physicalIdentity: 'match' }),
      'copy-not-established',
    ],
    [
      'an unknown physical identity',
      evidence({ physicalIdentity: 'unknown' }),
      'copy-not-established',
    ],
    ['missing copy evidence', { copyEvidence: undefined as never }, 'copy-not-established'],
    [
      'a stale owner assertion',
      evidence({ assertedAt: at(-LIMITS.copyEvidenceMaxAgeMs - 1) }),
      'observation-stale',
    ],
    ['an owner assertion from the future', evidence({ assertedAt: at(1) }), 'time-regression'],
    // The new identity must be new against everything seen.
    ['a new id equal to the old one', { newDeviceId: OLD_ID }, 'new-identity-not-fresh'],
    // E1 takes a lowercase UUID and nothing else: an uppercase spelling is not a second identity.
    [
      'the old id in UPPERCASE as the new id',
      { newDeviceId: OLD_ID.toUpperCase() },
      'invalid-input',
    ],
    ['a new id in uppercase', { newDeviceId: NEW_ID.toUpperCase() }, 'invalid-input'],
    ['a new id in braces', { newDeviceId: `{${NEW_ID}}` }, 'invalid-input'],
    ['a new id without hyphens', { newDeviceId: NEW_ID.replaceAll('-', '') }, 'invalid-input'],
    [
      'an unrelated existing device id as the new id',
      { newDeviceId: THIRD_ID },
      'new-identity-not-fresh',
    ],
    [
      'an unrelated existing device id in uppercase',
      { newDeviceId: THIRD_ID.toUpperCase() },
      'invalid-input',
    ],
    [
      'an unrelated device listed in UPPERCASE, as the new id',
      {
        existingDevices: {
          source: 'session-device-list',
          observedAt: at(-20_000),
          devices: [{ deviceId: NEW_ID.toUpperCase(), keys: THIRD_FP }],
        },
      },
      'new-identity-not-fresh',
    ],
    ['new keys equal to the copied keys', { newKeys: OLD_KEYS }, 'new-identity-not-fresh'],
    [
      'one copied key reused',
      { newKeys: { encryption: NEW_KEYS.encryption, signing: OLD_KEYS.signing } },
      'new-identity-not-fresh',
    ],
    ['the keys of another listed device', { newKeys: THIRD_KEYS }, 'new-identity-not-fresh'],
    [
      'one key of another listed device',
      { newKeys: { encryption: THIRD_KEYS.encryption, signing: NEW_KEYS.signing } },
      'new-identity-not-fresh',
    ],
    [
      'a new key listed under the other role',
      listed([
        {
          deviceId: THIRD_ID,
          keys: { signing: NEW_FP.encryption, encryption: THIRD_FP.encryption },
        },
      ]),
      'new-identity-not-fresh',
    ],
    [
      'the same key for signing and encryption',
      { newKeys: { encryption: NEW_KEYS.signing, signing: NEW_KEYS.signing } },
      'invalid-input',
    ],
    ['a missing device list', { existingDevices: undefined as never }, 'observation-incomplete'],
    [
      'a device list from an unknown source',
      { existingDevices: { source: 'guess' as never, observedAt: at(-1), devices: [] } },
      'observation-incomplete',
    ],
    [
      'a stale device list',
      {
        existingDevices: {
          source: 'session-device-list',
          observedAt: at(-LIMITS.deviceListMaxAgeMs - 1),
          devices: [],
        },
      },
      'observation-stale',
    ],
    ['a malformed listed device', listed([{ deviceId: 'nope', keys: THIRD_FP }]), 'invalid-input'],
    // Malformed input.
    ['a malformed attempt id', { attemptId: 'x' }, 'invalid-input'],
    ['a malformed new device id', { newDeviceId: 'not-a-uuid' }, 'invalid-input'],
    ['a malformed time', { at: 'yesterday' }, 'invalid-input'],
    [
      'malformed keys',
      {
        newKeys: {
          encryption: { publicKey: 'short', privateKey: 'short' },
          signing: NEW_KEYS.signing,
        },
      },
      'invalid-input',
    ],
    [
      'keys with a field missing',
      { newKeys: { encryption: NEW_KEYS.encryption } as never },
      'invalid-input',
    ],
    ['keys that are not an object', { newKeys: 'keys' as never }, 'invalid-input'],
    ['an origin with a path', { origin: `${API}/v1` }, 'invalid-input'],
    ['an origin with a trailing slash', { origin: `${API}/` }, 'invalid-input'],
    ['an origin with a query', { origin: `${API}?a=1` }, 'invalid-input'],
    [
      'an origin with userinfo',
      { origin: 'https://user:CANARYpass@api.nexus.test' },
      'invalid-input',
    ],
    ['an origin in uppercase', { origin: 'https://API.NEXUS.TEST' }, 'invalid-input'],
    ['an http origin', { origin: 'http://api.nexus.test' }, 'invalid-input'],
    ['an origin that is not a URL', { origin: 'CANARY not a url' }, 'invalid-input'],
    ['a user id with other characters', { userId: 'user CANARY <x>' }, 'invalid-input'],
    ['a user id shaped like a device credential', { userId: OLD_TOKEN }, 'invalid-input'],
    ['an attempt id shaped like a device credential', { attemptId: NEW_TOKEN_A }, 'invalid-input'],
    ['an empty user id', { userId: '' }, 'invalid-input'],
    ['an input that is not an object', null, 'invalid-input'],
  ];

  it.each(refusals)('refuses %s with no record and no change', (_name, extra, expected) => {
    const input = extra === null ? (null as never) : prepareInput(extra);
    const before = JSON.stringify(input);
    const result = prepareNexusDeviceSplit(input);
    expect(code(result)).toBe(expected);
    if (result.ok) return;
    expect(result.refusal.state).toBeNull();
    expect(result.record).toBeNull();
    expect(JSON.stringify(input)).toBe(before);
    expectNoSecret(JSON.stringify(result));
    expectNoSecret(inspect(result, { depth: 12 }));
  });

  it('an origin with a port is a normalized origin', () => {
    const record = prepared({ origin: 'https://api.nexus.test:8443' });
    expect(redactNexusDeviceSplit(record).origin).toBe('https://api.nexus.test:8443');
  });

  it('the id format is the server’s: any version, lowercase hex, nothing around it', () => {
    // No version or variant is required: the server's DeviceId schema is a plain UUID shape.
    for (const newDeviceId of [
      '00000000-0000-0000-0000-000000000001',
      'ffffffff-ffff-4fff-bfff-ffffffffffff',
      '0198a1b2-0000-1000-0000-00000000f4e5',
    ]) {
      expect(code(prepareNexusDeviceSplit(prepareInput({ newDeviceId })))).toBe('ok');
    }
    // The account id and the attempt id are UUIDs too: anything else is not an id.
    for (const extra of [
      { userId: 'user_123' },
      { userId: USER.toUpperCase() },
      { attemptId: 'attempt-0123456789abcdef' },
      { attemptId: ATTEMPT.toUpperCase() },
    ]) {
      expect(code(prepareNexusDeviceSplit(prepareInput(extra)))).toBe('invalid-input');
    }
  });

  it('observed ids compare as canonical lowercase, so an uppercase spelling is the same device', () => {
    const record = prepared({
      expected: { oldDeviceId: OLD_ID.toUpperCase(), oldCredentialId: OLD_CRED.toUpperCase() },
      observedLocalDeviceId: OLD_ID.toUpperCase(),
    });
    expect(redactNexusDeviceSplit(record)).toMatchObject({
      oldDeviceId: OLD_ID,
      oldCredentialId: OLD_CRED,
      observedLocalDeviceId: OLD_ID,
      newDeviceId: NEW_ID,
    });
  });

  it('the freshness limits are injectable', () => {
    const input = prepareInput();
    const tight = prepareNexusDeviceSplit(input, { limits: { copyEvidenceMaxAgeMs: 10_000 } });
    expect(code(tight)).toBe('observation-stale');
    const exact = prepareNexusDeviceSplit(input, { limits: { copyEvidenceMaxAgeMs: 30_000 } });
    expect(code(exact)).toBe('ok');
  });
});

describe('E1 for the new id: one send, then reconciliation or a hold', () => {
  it('the answer to the ONLY send is taken, with the server issuance time of its credential', () => {
    const record = run(prepared(), [ev.send(1), ev.issued(1)]);
    const view = redactNexusDeviceSplit(record);
    expect(view).toMatchObject({
      state: 'issued',
      newCredentialId: NEW_CRED_A,
      newCredentialIssuedAt: NEW_ISSUED,
      next: 'verify-credential',
    });
    expect(view.timestamps.issuedAt).toBe(at(4_000));
  });

  it('a credential with no server issuance time is not taken: the attempt holds, nothing is invented', () => {
    const sent = run(prepared(), [ev.send(1)]);
    for (const createdAt of ['', 'soon', undefined]) {
      const result = applyNexusDeviceSplitEvent(
        sent,
        ev.issued(1, 4_000, { ...credential(), createdAt } as never),
      );
      expect(code(result)).toBe('server-time-missing');
      expect(result.record).toBe(sent);
    }
  });

  it('a timeout or unknown result stays sent, and is the identical record', () => {
    const sent = run(prepared(), [ev.send(1)]);
    const result = applyNexusDeviceSplitEvent(sent, ev.lost(1));
    expect(result.ok).toBe(true);
    expect(result.record).toBe(sent);
    expect(redactNexusDeviceSplit(sent)).toMatchObject({
      state: 'sent',
      hold: 'enrol-outcome-unknown',
      next: 'reconcile-with-server',
    });
  });

  it("under today's server a lost answer is never followed by another send: the attempt is held, recoverably", () => {
    const sent = run(prepared(), [ev.send(1, 2_000, SESSION_1, TODAY), ev.lost(1)]);
    // E1 would issue a new credential and revoke the one the lost answer carried.
    const second = applyNexusDeviceSplitEvent(sent, ev.send(2, 3_200, SESSION_1, TODAY));
    expect(code(second)).toBe('server-contract-missing');
    expect(second.record).toBe(sent);

    const held = run(sent, [ev.reconcile(3_500, TODAY)]);
    const view = redactNexusDeviceSplit(held);
    expect(view).toMatchObject({
      state: 'awaiting-server-contract',
      hold: 'server-lacks-idempotent-intent',
      next: 'await-server-contract',
      sendCount: 1,
      newDeviceId: NEW_ID,
      quarantine: 'held',
      serverContract: TODAY,
    });
    expect(view.timestamps.heldAt).toBe(at(3_500));
    // Nothing was deleted.
    const plain = exportNexusDeviceSplit(held);
    expect(plain.quarantined).toEqual(copiedEntry());
    expect(plain.newKeys).toEqual(NEW_KEYS);
    // Still no further send, no adoption of a late answer, and no trust in a status without the contract.
    const again = applyNexusDeviceSplitEvent(held, ev.send(2, 4_000, SESSION_1, TODAY));
    expect(code(again)).toBe('server-contract-missing');
    expect(code(applyNexusDeviceSplitEvent(held, ev.issued(1, 4_000)))).toBe(
      'reconciliation-required',
    );
    const untrusted = applyNexusDeviceSplitEvent(
      held,
      ev.reconcile(4_000, TODAY, committed(4_000, { credential: credential() })),
    );
    expect(untrusted.record).toBe(held);
  });

  it('the hold is recoverable once the server can state what it committed', () => {
    const held = inState('awaiting-server-contract');
    // An authoritative status that returns the committed credential itself.
    const direct = run(held, [
      ev.reconcile(5_000, FULL, committed(5_000, { credential: credential() })),
    ]);
    expect(redactNexusDeviceSplit(direct)).toMatchObject({
      state: 'issued',
      newCredentialId: NEW_CRED_A,
      reconciledCredentialId: NEW_CRED_A,
      newCredentialIssuedAt: NEW_ISSUED,
    });
    // Or a status naming only its identity, then an idempotent send that must return that very one.
    const named = run(held, [ev.reconcile(5_000, FULL, committed(5_000))]);
    expect(redactNexusDeviceSplit(named)).toMatchObject({
      state: 'awaiting-server-contract',
      reconciledCredentialId: NEW_CRED_A,
    });
    const second = run(named, [ev.send(2, 6_000, SESSION_1, FULL)]);
    expect(second.state).toBe('sent');
    const other = applyNexusDeviceSplitEvent(
      second,
      ev.issued(2, 7_000, credential(NEW_CRED_B, NEW_TOKEN_B)),
    );
    expect(code(other)).toBe('reconciliation-mismatch');
    expect(run(second, [ev.issued(2, 7_000)]).state).toBe('issued');
  });

  it('no answer is adopted just because it is the last one: after a second send only a reconciled identity is taken', () => {
    const second = run(prepared(), [ev.send(1), ev.lost(1), ev.send(2, 3_200, SESSION_1, FULL)]);
    expect(second.sendCount).toBe(2);
    for (const event of [
      ev.issued(2, 4_000, credential(NEW_CRED_B, NEW_TOKEN_B)),
      ev.issued(2, 4_000),
      ev.issued(1, 4_000),
    ]) {
      const result = applyNexusDeviceSplitEvent(second, event);
      expect(code(result)).toBe('reconciliation-required');
      expect(result.record).toBe(second);
    }
  });

  it('a status for another attempt, device, key or credential is a mismatch', () => {
    const sent = run(prepared(), [ev.send(1), ev.lost(1)]);
    const wrong = [
      committed(3_500, { attemptId: OTHER_ATTEMPT }),
      committed(3_500, { deviceId: OLD_ID }),
      committed(3_500, { deviceId: THIRD_ID }),
      committed(3_500, { keys: OLD_FP }),
      committed(3_500, { keys: { ...NEW_FP, signing: THIRD_FP.signing } }),
      committed(3_500, { credentialId: NEW_CRED_B, credential: credential() }),
    ];
    for (const status of wrong) {
      const result = applyNexusDeviceSplitEvent(sent, ev.reconcile(3_500, FULL, status));
      expect(code(result)).toBe('reconciliation-mismatch');
      expect(result.record).toBe(sent);
    }
    const timeless = ev.reconcile(3_500, FULL, committed(3_500, { issuedAt: null }));
    expect(code(applyNexusDeviceSplitEvent(sent, timeless))).toBe('server-time-missing');
    const old = ev.reconcile(3_500, FULL, committed(3_500, { observedAt: at(3_500 - 600_000) }));
    expect(code(applyNexusDeviceSplitEvent(sent, old))).toBe('observation-stale');
    // A second status naming another credential contradicts the first.
    const named = run(sent, [ev.reconcile(3_500, FULL, committed(3_500))]);
    const other = ev.reconcile(3_600, FULL, committed(3_600, { credentialId: NEW_CRED_B }));
    expect(code(applyNexusDeviceSplitEvent(named, other))).toBe('reconciliation-mismatch');
  });

  it('a mixed-version fence refuses every transition that would send', () => {
    const fence = { otherVersionsMayAct: true };
    const first = applyNexusDeviceSplitEvent(prepared(), ev.send(1, 2_000, SESSION_1, FULL, fence));
    expect(code(first)).toBe('mixed-version-fence');
    const sent = run(prepared(), [ev.send(1)]);
    const second = applyNexusDeviceSplitEvent(sent, ev.send(2, 3_000, SESSION_1, FULL, fence));
    expect(code(second)).toBe('mixed-version-fence');
    // An unstated fence is not a clear one.
    const unstated = ev.send(1, 2_000, SESSION_1, FULL, {} as never);
    expect(code(applyNexusDeviceSplitEvent(prepared(), unstated))).toBe('mixed-version-fence');
  });

  it('a 409 is a definitive refusal: it never mints a second device id and stays quarantined', () => {
    const record = run(prepared(), [ev.send(1), ev.refused(1)]);
    const view = redactNexusDeviceSplit(record);
    expect(view).toMatchObject({
      state: 'refused',
      newDeviceId: NEW_ID,
      serverRefusal: { status: 409, code: 'device-keys-changed' },
      quarantine: 'held',
      hold: 'server-refused',
      next: 'none',
    });
    expect(exportNexusDeviceSplit(record).quarantined).toEqual(copiedEntry());
    for (const event of everyEvent(clockOf(record))) {
      expect(applyNexusDeviceSplitEvent(record, event).record).toBe(record);
    }
  });

  it('a refusal reason is a code from a closed list; any other text is dropped', () => {
    expect(nexusDeviceSplitServerRefusalCode('device-keys-changed')).toBe('device-keys-changed');
    expect(nexusDeviceSplitServerRefusalCode(`free text ${OLD_TOKEN}`)).toBe('server-refused');
    expect(nexusDeviceSplitServerRefusalCode(null)).toBe('server-refused');
    expect(NEXUS_DEVICE_SPLIT_SERVER_REFUSAL_CODES).toContain('server-refused');
    const record = run(prepared(), [
      ev.send(1),
      ev.refused(1, 4_000, `zzFREETEXTzz ${OLD_TOKEN} CANARYreason`),
    ]);
    expect(redactNexusDeviceSplit(record).serverRefusal).toEqual({
      status: 409,
      code: 'server-refused',
    });
    expectNoSecret(surfaces(record));
    // Not even the sealed form keeps the text.
    expect(serializeNexusDeviceSplit(record)).not.toContain('zzFREETEXTzz');
    expect(serializeNexusDeviceSplit(record)).not.toContain('CANARYreason');
  });

  it('an answer for another device id is refused', () => {
    const sent = run(prepared(), [ev.send(1)]);
    const result = applyNexusDeviceSplitEvent(sent, {
      type: 'response',
      sendNumber: 1,
      at: at(4_000),
      outcome: { kind: 'issued', deviceId: OLD_ID, credential: credential() },
    });
    expect(code(result)).toBe('device-mismatch');
    expect(result.record).toBe(sent);
  });

  it('classifies E1 failures: unknown, session-rejected or refused', () => {
    const k = classifyNexusDeviceSplitEnrolFailure;
    expect([k(null, null), k(500, null), k(503, 'x'), k(429, null), k(408, null)]).toEqual(
      Array(5).fill('unknown'),
    );
    expect([
      k(403, 'session-not-fresh'),
      k(403, 'device-flow-session-required'),
      k(403, 'session-required'),
      k(403, 'bearer-session-required'),
      k(401, 'session-used'),
      k(401, null),
    ]).toEqual(Array(6).fill('session-rejected'));
    expect([
      k(409, 'device-keys-changed'),
      k(409, 'device-revoked'),
      k(403, 'device-limit'),
      k(400, 'proof-invalid'),
    ]).toEqual(Array(4).fill('refused'));
  });
});

describe('the enrol session: any fresh owner device-flow session, fifteen minutes', () => {
  it('the first send needs a fresh session', () => {
    const record = prepared();
    expect(code(applyNexusDeviceSplitEvent(record, ev.send(1, 1_001 + LIMIT)))).toBe(
      'enrol-session-expired',
    );
    expect(code(applyNexusDeviceSplitEvent(record, ev.send(1, 2_000, at(9_000))))).toBe(
      'time-regression',
    );
    expect(code(applyNexusDeviceSplitEvent(record, ev.send(1, LIMIT + 999)))).toBe('ok');
  });

  it('the boundary is the server’s: a session exactly 15 minutes old still enrols, one millisecond more does not', () => {
    expect(LIMIT).toBe(15 * 60_000);
    const send = (ageMs: number): string =>
      code(applyNexusDeviceSplitEvent(prepared(), ev.send(1, 1_000 + ageMs)));
    // 14:59.999, 15:00.000 and 15:00.001 after the session began.
    expect(send(LIMIT - 1)).toBe('ok');
    expect(send(LIMIT)).toBe('ok');
    expect(send(LIMIT + 1)).toBe('enrol-session-expired');
    // The session is not "expired" either until it is older than the limit.
    const sent = run(prepared(), [ev.send(1)]);
    const expire = (ageMs: number): string =>
      code(applyNexusDeviceSplitEvent(sent, ev.expire(1, 1_000 + ageMs)));
    expect(expire(LIMIT - 1)).toBe('enrol-session-still-fresh');
    expect(expire(LIMIT)).toBe('enrol-session-still-fresh');
    expect(expire(LIMIT + 1)).toBe('ok');
    // A second send under an idempotent server follows the same boundary.
    const second = (ageMs: number): string =>
      code(applyNexusDeviceSplitEvent(sent, ev.send(2, 1_000 + ageMs, SESSION_1, FULL)));
    expect([second(LIMIT - 1), second(LIMIT), second(LIMIT + 1)]).toEqual([
      'ok',
      'ok',
      'enrol-session-expired',
    ]);
  });

  it('expires only past the limit; then neither a send on that session nor adopting an answer is allowed', () => {
    const sent = run(prepared(), [ev.send(1)]);
    expect(code(applyNexusDeviceSplitEvent(sent, ev.expire(1, LIMIT + 999)))).toBe(
      'enrol-session-still-fresh',
    );
    const expired = run(sent, [ev.expire(1)]);
    expect(redactNexusDeviceSplit(expired)).toMatchObject({
      state: 'session-expired',
      hold: 'enrol-session-expired',
      next: 'owner-sign-in',
    });
    const stale = applyNexusDeviceSplitEvent(expired, ev.send(2, 2_000 + LIMIT, SESSION_1, FULL));
    expect(code(stale)).toBe('enrol-session-expired');
    const adopt = applyNexusDeviceSplitEvent(expired, ev.issued(1, 2_000 + LIMIT));
    expect(code(adopt)).toBe('enrol-session-expired');
    expect(stale.record).toBe(expired);
    expect(adopt.record).toBe(expired);
  });

  it('a server session rejection also lands in session-expired', () => {
    const record = run(prepared(), [ev.send(1), ev.sessionRejected(1)]);
    expect(record.state).toBe('session-expired');
    expect(redactNexusDeviceSplit(record).timestamps.sessionExpiredAt).toBe(at(4_000));
  });

  it('a fresh owner sign-in continues with the SAME id and keys, but only under an idempotent server', () => {
    const expired = run(prepared(), [ev.send(1), ev.expire(1)]);
    const session2 = at(60_000 + LIMIT);
    const today = ev.send(2, 61_000 + LIMIT, session2, TODAY);
    expect(code(applyNexusDeviceSplitEvent(expired, today))).toBe('server-contract-missing');
    const aged = ev.send(2, 60_001 + 2 * LIMIT, session2, FULL);
    expect(code(applyNexusDeviceSplitEvent(expired, aged))).toBe('enrol-session-expired');
    const again = run(expired, [ev.send(2, 61_000 + LIMIT, session2, FULL)]);
    expect(redactNexusDeviceSplit(again)).toMatchObject({
      state: 'sent',
      sendCount: 2,
      newDeviceId: NEW_ID,
      newKeyFingerprints: NEW_FP,
      enrolSessionStartedAt: session2,
    });
    expect(exportNexusDeviceSplit(again).newKeys).toEqual(NEW_KEYS);
  });

  it('it need not be the original session, nor a later one: any session that is fresh qualifies', () => {
    const sent = run(prepared(), [ev.send(1)]);
    // A different session that began BEFORE the one on record, and is still fresh.
    const earlier = run(sent, [ev.send(2, 3_000, at(500), FULL)]);
    expect(redactNexusDeviceSplit(earlier)).toMatchObject({
      sendCount: 2,
      enrolSessionStartedAt: at(500),
    });
  });
});

describe('verify: E2 with the new credential', () => {
  it('needs a device-kind credential with the exact id, and the same user, device, keys, profile and scopes', () => {
    const record = inState('issued');
    const w = whoamiAt(6_000);
    const mismatches: NexusDeviceSplitWhoami[] = [
      whoamiAt(6_000, NEW_CRED_B),
      // A session caller has no credential id: it cannot verify a device credential.
      {
        ...w,
        credential: {
          kind: 'session',
          credentialId: null,
          profile: null,
          scopes: [...SCOPES],
          createdAt: null,
        },
      },
      { ...w, credential: { ...w.credential, kind: 'session' } },
      { ...w, credential: { ...w.credential, kind: 'oauth' } },
      // The credential row the server answered for was issued at another time: not the one held.
      { ...w, credential: { ...w.credential, createdAt: at(3_501) } },
      { ...w, credential: { ...w.credential, createdAt: null } },
      { ...w, user: { id: USER2 } },
      { ...w, device: null },
      { ...w, device: whoamiDevice({ deviceId: OLD_ID }) },
      // The keys E2 reports are the device's authenticated public keys: they must be the ones held.
      { ...w, device: whoamiDevice({ signingPublicKey: OLD_KEYS.signing.publicKey }) },
      { ...w, device: whoamiDevice({ encryptionPublicKey: THIRD_KEYS.encryption.publicKey }) },
      { ...w, device: whoamiDevice({ state: 'signed-out' }) },
      { ...w, device: whoamiDevice({ state: 'revoked' }) },
      { ...w, device: whoamiDevice({ profile: 'read-only' }) },
      { ...w, device: whoamiDevice({ profile: null }) },
      // Not the device that made the call.
      { ...w, device: whoamiDevice({ current: false }) },
      { ...w, credential: { ...w.credential, profile: 'read-only' } },
      { ...w, credential: { ...w.credential, scopes: ['account:read'] } },
      { ...w, credential: { ...w.credential, scopes: [...SCOPES, 'keys:write'] } },
      { ...w, source: 'whoami-session' as never },
    ];
    for (const whoami of mismatches) {
      const result = applyNexusDeviceSplitEvent(record, ev.verify(6_000, whoami));
      expect(code(result)).toBe('verification-mismatch');
      expect(result.record).toBe(record);
    }
    const verify = (whoami: NexusDeviceSplitWhoami): string =>
      code(applyNexusDeviceSplitEvent(record, ev.verify(6_000, whoami)));
    expect(verify({ ...w, serverTime: null as never })).toBe('server-time-missing');
    expect(verify({ ...w, observedAt: at(6_000 - LIMITS.whoamiMaxAgeMs - 1) })).toBe(
      'observation-stale',
    );
    expect(verify({ ...w, observedAt: at(6_001) })).toBe('time-regression');
    // The server cannot have answered for a credential before it issued it.
    expect(verify({ ...w, serverTime: at(3_000) })).toBe('time-regression');
    // Scope order is not meaning.
    const reordered = { ...w, credential: { ...w.credential, scopes: [...SCOPES].reverse() } };
    expect(run(record, [ev.verify(6_000, reordered)]).state).toBe('verified');
  });

  it('an unconfirmed E2 is held, not refused: the credential is kept and enrolment is not sent again', () => {
    const issued = inState('issued');
    for (const cause of ['no-answer', 'untyped-refusal'] as const) {
      const result = applyNexusDeviceSplitEvent(issued, ev.unconfirmed(6_000, cause));
      expect(code(result)).toBe('ok');
      if (!result.ok) continue;
      const held = result.record;
      expect(redactNexusDeviceSplit(held)).toMatchObject({
        state: 'issued-unverified',
        hold: 'new-credential-unverified',
        next: 'verify-credential',
        newCredentialId: NEW_CRED_A,
        quarantine: 'held',
      });
      const plain = exportNexusDeviceSplit(held);
      expect(plain.newCredential?.token).toBe(NEW_TOKEN_A);
      expect(plain.quarantined).toEqual(copiedEntry());
      // It does not send enrolment again, whatever the server contract.
      const send = applyNexusDeviceSplitEvent(held, ev.send(2, 7_000, SESSION_1, FULL));
      expect(code(send)).toBe('state-forbids');
      // Another miss changes nothing.
      expect(applyNexusDeviceSplitEvent(held, ev.unconfirmed(7_000)).record).toBe(held);
      // A later E2 confirms it.
      expect(run(held, [ev.verify(7_000)]).state).toBe('verified');
    }
  });

  it('only an explicit, authoritative revocation ends it', () => {
    for (const state of ['issued', 'issued-unverified'] as const) {
      const record = inState(state);
      const ended = run(record, [ev.revoked(7_000, 'rotated')]);
      expect(redactNexusDeviceSplit(ended)).toMatchObject({
        state: 'refused',
        serverRefusal: { status: 401, code: 'credential-revoked-rotated' },
        quarantine: 'held',
      });
      // Nothing is deleted even then.
      expect(exportNexusDeviceSplit(ended).newCredential?.credentialId).toBe(NEW_CRED_A);
      const untyped = applyNexusDeviceSplitEvent(record, {
        type: 'verify',
        at: at(7_000),
        outcome: { kind: 'revoked', revokedReason: null as never },
      });
      expect(code(untyped)).toBe('invalid-input');
    }
  });
});

describe('install: one compare-and-swap against the current canonical slot', () => {
  const installInput = (when = 8_000, currentSlot: NexusDeviceSplitSlot = present()) => ({
    at: at(when),
    currentSlot,
    reconciliation: recon(when),
    serverContract: FULL,
  });

  it('writes the new identity alone, dated by the server issuance time of its credential', () => {
    const verified = inState('verified');
    const result = installNexusDeviceSplit(verified, installInput());
    if (!result.ok) throw new Error(result.refusal.code);
    expect(result.record.state).toBe('installed');
    expect(result.slot?.write).toBe(true);
    const entry = result.slot?.entry();
    expect(entry).toEqual(installedEntry());
    // The server's time, never the local time the attempt was prepared.
    expect(entry?.createdAt).toBe(NEW_ISSUED);
    expect(entry?.createdAt).not.toBe(redactNexusDeviceSplit(verified).timestamps.preparedAt);
    const text = JSON.stringify(entry);
    expect(text).not.toContain(OLD_ID);
    expect(text).not.toContain(OLD_CRED);
    expectNoSecret(text, OLD_SECRETS);
    expect(entry && 'retired' in entry).toBe(false);
    // The decision itself is safe to print; the entry is reached only through entry().
    expectNoSecret(JSON.stringify(result));
    expectNoSecret(inspect(result, { depth: 12 }));
    expectNoSecret(String(result.slot));
    // The copy is still quarantined after install.
    expect(exportNexusDeviceSplit(result.record).quarantined).toEqual(copiedEntry());
  });

  it('refuses when the slot changed since prepare, is unsafe, absent or unverified', () => {
    const record = inState('verified');
    const sameIdsOtherToken = {
      ...credential(OLD_CRED, NEW_TOKEN_B),
      scopes: ['account:read', 'sync:read'] as NexusDeviceCurrentCredential['scopes'],
      createdAt: OLD_ISSUED,
    };
    const ended = {
      credentials: [{ credentialId: OLD_CRED, token: OLD_TOKEN }],
      requestedAt: at(0),
    };
    const retired = {
      deviceId: THIRD_ID,
      kind: 'revoke' as const,
      credentials: [{ credentialId: null, token: NEW_TOKEN_B }],
      requestedAt: at(0),
    };
    const cases: ReadonlyArray<readonly [string, NexusDeviceSplitSlot, string]> = [
      ['absent', ABSENT, 'account-missing'],
      [
        'another device (swapped between verify and install)',
        present(copiedEntry({ deviceId: THIRD_ID })),
        'cas-mismatch',
      ],
      ['no credential', present(copiedEntry({ current: null })), 'cas-mismatch'],
      [
        'another credential on the old device',
        present(copiedEntry({ current: credential(NEW_CRED_B, NEW_TOKEN_B) })),
        'cas-mismatch',
      ],
      [
        'the same ids but other key material',
        present(copiedEntry({ keys: THIRD_KEYS })),
        'cas-mismatch',
      ],
      [
        'the same ids but another token',
        present(copiedEntry({ current: sameIdsOtherToken })),
        'cas-mismatch',
      ],
      ['a pending sign-out', present(copiedEntry({ pendingSignOut: ended })), 'pending-operation'],
      [
        'a race candidate',
        present(copiedEntry({ raceCandidate: credential(NEW_CRED_B, NEW_TOKEN_B) })),
        'pending-operation',
      ],
      ['a retired device', present(copiedEntry({ retired: [retired] })), 'pending-operation'],
      ['an unknown field', present({ ...copiedEntry(), surprise: true }), 'slot-unverified'],
      [
        'not read under the lock',
        { kind: 'present', readUnderLock: false as never, entry: copiedEntry() },
        'slot-unverified',
      ],
      ['an empty map', {} as never, 'slot-unverified'],
      [
        'malformed',
        { kind: 'present', readUnderLock: true, entry: 'x' } as never,
        'slot-unverified',
      ],
      ['missing', null as never, 'slot-unverified'],
      [
        'a newer identity in the slot',
        present(installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B))),
        'cas-mismatch',
      ],
    ];
    for (const [name, currentSlot, expected] of cases) {
      const result = applyNexusDeviceSplitEvent(record, ev.install(8_000, currentSlot));
      expect(code(result), name).toBe(expected);
      expect(result.record, name).toBe(record);
    }
  });

  it('fails closed on BOTH the state and the slot, in one documented order', () => {
    // 1 an unverified or absent slot, 2 a wrong state, 3 the slot's content, 4 the reconciliation.
    const stale = present(installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B)));
    const unverified = { kind: 'present', readUnderLock: false, entry: copiedEntry() } as never;
    const wrongStates = NEXUS_DEVICE_SPLIT_STATES.filter(
      (state) => !['verified', 'installed', 'purged'].includes(state),
    );
    expect(wrongStates).toHaveLength(7);
    for (const state of wrongStates) {
      const record = inState(state);
      const when = clockOf(record) + 10_000;
      const attempt = (currentSlot: NexusDeviceSplitSlot): NexusDeviceSplitResult =>
        installNexusDeviceSplit(record, {
          at: at(when),
          currentSlot,
          reconciliation: recon(when),
          serverContract: FULL,
        });
      const outcomes: ReadonlyArray<readonly [string, NexusDeviceSplitSlot, string]> = [
        // A wrong state with a GOOD slot: the very entry quarantined at prepare.
        ['good slot', present(), 'state-forbids'],
        // A wrong state with a STALE slot: the state outranks a well-formed slot's content.
        ['stale slot', stale, 'state-forbids'],
        ['slot of another device', present(copiedEntry({ deviceId: THIRD_ID })), 'state-forbids'],
        // A slot that is not a verified read is refused as such, whatever the state.
        ['unverified slot', unverified, 'slot-unverified'],
        ['malformed slot', {} as never, 'slot-unverified'],
        ['absent slot', ABSENT, 'account-missing'],
      ];
      for (const [name, currentSlot, expected] of outcomes) {
        const result = attempt(currentSlot);
        expect(code(result), `${state}: ${name}`).toBe(expected);
        // Never a write description.
        expect('slot' in result, `${state}: ${name}`).toBe(false);
        expect(result.record, `${state}: ${name}`).toBe(record);
      }
    }
    // The right state with a stale slot refuses on the slot.
    for (const state of ['verified', 'installed', 'purged'] as const) {
      const record = inState(state);
      const when = clockOf(record) + 10_000;
      const result = installNexusDeviceSplit(record, {
        at: at(when),
        currentSlot: stale,
        reconciliation: recon(when),
        serverContract: FULL,
      });
      expect(code(result), state).toBe('cas-mismatch');
      expect('slot' in result, state).toBe(false);
    }
    // And a stale slot outranks a missing reconciliation: the slot is judged first.
    const verified = inState('verified');
    const both = installNexusDeviceSplit(verified, {
      at: at(8_000),
      currentSlot: stale,
      reconciliation: null,
      serverContract: FULL,
    });
    expect(code(both)).toBe('cas-mismatch');
  });

  it('no projection is produced from a stale record', () => {
    const devices: NexusDeviceSplitDevices = {
      [API]: { [USER]: installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B)) },
    };
    const fresh = installNexusDeviceSplit(inState('verified'), {
      at: at(8_000),
      currentSlot: present(),
      reconciliation: recon(8_000),
      serverContract: FULL,
    });
    if (!fresh.ok || !fresh.slot) throw new Error(code(fresh));
    // A decision made for another attempt's record places nothing.
    const otherAttempt = run(
      prepared({
        attemptId: OTHER_ATTEMPT,
        copyEvidence: {
          ownerAsserted: true,
          attemptId: OTHER_ATTEMPT,
          assertedAt: at(-30_000),
          physicalIdentity: 'mismatch',
        },
        newDeviceId: THIRD_ID,
        existingDevices: { source: 'session-device-list', observedAt: at(-20_000), devices: [] },
      }),
      [ev.send(1)],
    );
    const slotNow = present(installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B)));
    const other = placeNexusDeviceSplitSlot(devices, otherAttempt, fresh.slot, slotNow);
    expect(other.ok).toBe(false);
    expect(other.devices).toBe(devices);
    // Nor does a record that never reached install, in any state.
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      if (state === 'installed' || state === 'purged') continue;
      const placed = placeNexusDeviceSplitSlot(devices, inState(state), fresh.slot, slotNow);
      expect(placed.ok, state).toBe(false);
      expect(placed.devices, state).toBe(devices);
    }
    // A stale installed record gets no decision at all against the newer slot.
    const stale = installNexusDeviceSplit(inState('installed'), {
      at: at(9_000),
      currentSlot: present(installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B))),
      reconciliation: recon(9_000),
      serverContract: FULL,
    });
    expect(stale.ok).toBe(false);
    expect('slot' in stale).toBe(false);
  });

  it('a stale installed record never overwrites a newer slot', () => {
    const installed = inState('installed');
    const newer = [
      present(installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B))),
      present({ ...installedEntry(), deviceId: THIRD_ID }),
      present({ ...installedEntry(), keys: THIRD_KEYS }),
      present({
        ...installedEntry(),
        pending: { credentialId: null, token: NEW_TOKEN_B, createdAt: at(9_000) },
      }),
      present(copiedEntry()),
      ABSENT,
    ];
    for (const currentSlot of newer) {
      const result = installNexusDeviceSplit(installed, installInput(9_000, currentSlot));
      expect(result.ok).toBe(false);
      expect(['cas-mismatch', 'account-missing', 'pending-operation']).toContain(code(result));
      expect(result.record).toBe(installed);
      if (!result.ok) expect('slot' in result).toBe(false);
    }
  });

  it('a replayed install on the identical slot is a no-op with byte-identical output', () => {
    const verified = inState('verified');
    const first = installNexusDeviceSplit(verified, installInput());
    if (!first.ok || !first.slot) throw new Error('install refused');
    const written = first.slot.entry();
    const again = installNexusDeviceSplit(first.record, installInput(8_500, present(written)));
    if (!again.ok || !again.slot) throw new Error('replay refused');
    expect(again.changed).toBe(false);
    expect(again.record).toBe(first.record);
    expect(again.slot.write).toBe(false);
    expect(JSON.stringify(again.slot.entry())).toBe(JSON.stringify(written));
    expect(serializeNexusDeviceSplit(again.record)).toBe(serializeNexusDeviceSplit(first.record));
    // The slot was written but the record was not yet saved (a crash): the same result is accepted.
    const recovered = installNexusDeviceSplit(verified, installInput(8_500, present(written)));
    if (!recovered.ok || !recovered.slot) throw new Error('recovery refused');
    expect(recovered.record.state).toBe('installed');
    expect(recovered.slot.write).toBe(false);
  });

  it('needs an authoritative reconciliation: the server’s view of the new device and a fresh E2', () => {
    const record = inState('verified');
    const r = recon(8_000);
    const access = newFacts().access;
    if (!access) throw new Error('no access');
    const cases: ReadonlyArray<readonly [NexusDeviceSplitReconciliation | null, string]> = [
      [null, 'reconciliation-required'],
      [{ ...r, source: 'local-guess' as never }, 'reconciliation-required'],
      [{ ...r, newDevice: null as never }, 'reconciliation-required'],
      [{ ...r, whoami: null as never }, 'reconciliation-required'],
      [{ ...r, newDevice: newFacts({ deviceId: THIRD_ID }) }, 'reconciliation-mismatch'],
      [{ ...r, newDevice: newFacts({ keys: OLD_FP }) }, 'reconciliation-mismatch'],
      [{ ...r, newDevice: newFacts({ state: 'revoked' }) }, 'reconciliation-mismatch'],
      [{ ...r, newDevice: newFacts({ state: 'signed-out' }) }, 'reconciliation-mismatch'],
      [{ ...r, newDevice: newFacts({ access: null }) }, 'reconciliation-mismatch'],
      // Signed in at another time: the device's current credential is not the one this record holds.
      [
        { ...r, newDevice: newFacts({ access: { ...access, signedInAt: at(5_000) } }) },
        'reconciliation-mismatch',
      ],
      [
        { ...r, newDevice: newFacts({ access: { ...access, profile: 'read-only' } }) },
        'reconciliation-mismatch',
      ],
      [
        { ...r, newDevice: newFacts({ access: { ...access, scopes: ['account:read'] } }) },
        'reconciliation-mismatch',
      ],
      [{ ...r, whoami: whoamiAt(8_000, NEW_CRED_B) }, 'reconciliation-mismatch'],
      [{ ...r, observedAt: at(8_000 - LIMITS.reconciliationMaxAgeMs - 1) }, 'observation-stale'],
      [{ ...r, observedAt: at(8_001) }, 'time-regression'],
      [
        { ...r, whoami: { ...whoamiAt(8_000), observedAt: at(8_000 - 3_600_000) } },
        'observation-stale',
      ],
    ];
    for (const [reconciliation, expected] of cases) {
      const event = ev.install(8_000, present(), reconciliation);
      const result = applyNexusDeviceSplitEvent(record, event);
      expect(code(result)).toBe(expected);
      expect(result.record).toBe(record);
    }
  });

  it('the device store accepts the installed entry as written (a synthetic private home in a temp dir)', async () => {
    const base = mkdtempSync(join(tmpdir(), 'nexus-split-'));
    try {
      const home = join(base, 'cleo-home');
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const store = new NexusDeviceStore(join(home, 'nexus-device.json'), { cleoHome: home });
      // Real key shapes: the store validates them.
      const keys: NexusDeviceKeys = {
        encryption: { publicKey: keyCanary('A', 'A'), privateKey: keyCanary('B', 'B') },
        signing: { publicKey: keyCanary('C', 'C'), privateKey: keyCanary('D', 'D') },
      };
      const fp = fingerprints(keys);
      const cred = credential(NEW_CRED_A, `cnx_d1_${'t'.repeat(43)}`);
      const device = whoamiDevice({
        signingPublicKey: keys.signing.publicKey,
        encryptionPublicKey: keys.encryption.publicKey,
      });
      const verified = run(prepared({ newKeys: keys }), [
        ev.send(1),
        ev.issued(1, 4_000, cred),
        ev.verify(6_000, { ...whoamiAt(6_000), device }),
      ]);
      const result = installNexusDeviceSplit(verified, {
        at: at(8_000),
        currentSlot: present(),
        reconciliation: recon(8_000, {
          newDevice: newFacts({ keys: fp }),
          whoami: { ...whoamiAt(8_000), device },
        }),
        serverContract: TODAY,
      });
      if (!result.ok || !result.slot) throw new Error(code(result));
      const entry = result.slot.entry();
      await store.update((tx) => tx.set(API, USER, entry));
      const read = await store.get(API, USER);
      expect(read?.deviceId).toBe(NEW_ID);
      expect(read?.currentBearer()).toBe(cred.token);
      expect(read?.unseal().retired ?? []).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('placing the decided slot leaves every unrelated account entry byte-identical', () => {
    const unrelated = (id: string): NexusDeviceEntry => ({ ...copiedEntry(), deviceId: id });
    const devices: NexusDeviceSplitDevices = {
      [API]: { [USER]: copiedEntry(), [USER2]: unrelated(THIRD_ID) },
      [OTHER_API]: { [USER]: unrelated('0198a1b2-0000-7000-8000-0000000000e2') },
    };
    const whole = JSON.stringify(devices);
    const sameOrigin = devices[API]?.[USER2];
    const otherOrigin = devices[OTHER_API];
    const result = installNexusDeviceSplit(inState('verified'), installInput());
    if (!result.ok || !result.slot) throw new Error(code(result));
    const placed = placeNexusDeviceSplitSlot(devices, result.record, result.slot, present());
    if (!placed.ok) throw new Error(placed.refusal.code);
    expect(placed.changed).toBe(true);
    expect(placed.operationId).toBe(result.slot.operationId);
    const out = placed.devices;
    expect(out[API]?.[USER]).toEqual(installedEntry());
    expect(out[API]?.[USER2]).toBe(sameOrigin);
    expect(out[OTHER_API]).toBe(otherOrigin);
    expect(JSON.stringify(out[API]?.[USER2])).toBe(JSON.stringify(sameOrigin));
    expect(Object.keys(out)).toEqual(Object.keys(devices));
    // The input is never edited in place.
    expect(JSON.stringify(devices)).toBe(whole);
    // The placement itself is safe to print.
    expectNoSecret(JSON.stringify({ ...placed, devices: null }));
  });
});

describe('placement: the decided slot is bound to its target, to the slot it expects and to one use', () => {
  const decide = (): {
    record: NexusDeviceSplitRecord;
    decision: NonNullable<Extract<NexusDeviceSplitResult, { ok: true }>['slot']>;
  } => {
    const result = installNexusDeviceSplit(inState('verified'), {
      at: at(8_000),
      currentSlot: present(),
      reconciliation: recon(8_000),
      serverContract: FULL,
    });
    if (!result.ok || !result.slot) throw new Error(code(result));
    return { record: result.record, decision: result.slot };
  };
  const store = (entry: NexusDeviceEntry | null): NexusDeviceSplitDevices => ({
    [API]: {
      ...(entry ? { [USER]: entry } : {}),
      [USER2]: { ...copiedEntry(), deviceId: THIRD_ID },
    },
  });
  /** A refusal that leaves the very same store. */
  function refused(
    devices: NexusDeviceSplitDevices,
    placed: ReturnType<typeof placeNexusDeviceSplitSlot>,
    expected: string,
    label: string,
  ): void {
    const before = JSON.stringify(devices);
    expect(placed.ok ? 'ok' : placed.refusal.code, label).toBe(expected);
    expect(placed.devices, label).toBe(devices);
    expect(JSON.stringify(placed.devices), label).toBe(before);
    expectNoSecret(JSON.stringify(placed.ok ? null : placed.refusal));
  }

  it('the decision names its target, an operation id and nothing secret', () => {
    const { record, decision } = decide();
    expect(decision).toMatchObject({
      write: true,
      origin: API,
      userId: USER,
      deviceId: NEW_ID,
      credentialId: NEW_CRED_A,
    });
    expect(decision.operationId).toMatch(/^[0-9a-f]{64}$/);
    // The same decision decided anew, even later, is the same operation: it is keyed by its
    // content (record, target, the slot expected and the slot that results), not by the clock.
    expect(decide().decision.operationId).toBe(decision.operationId);
    const verified = inState('verified');
    const later = installNexusDeviceSplit(verified, {
      at: at(8_001),
      currentSlot: present(),
      reconciliation: recon(8_001),
      serverContract: FULL,
    });
    expect(later.ok && later.slot?.operationId).toBe(decision.operationId);
    // A decision made against another slot content is another operation.
    const against = installNexusDeviceSplit(verified, {
      at: at(8_001),
      currentSlot: present(installedEntry()),
      reconciliation: recon(8_001),
      serverContract: FULL,
    });
    expect(against.ok && against.slot?.operationId).toMatch(/^[0-9a-f]{64}$/);
    expect(against.ok && against.slot?.operationId).not.toBe(decision.operationId);
    expectNoSecret(JSON.stringify(decision));
    expectNoSecret(inspect(decision, { depth: 12, showHidden: true }));
    expectNoSecret(String(decision));
    expect(record.state).toBe('installed');
  });

  it('a delayed install after a newer local login replaced the slot is refused, slot unchanged', () => {
    const { record, decision } = decide();
    // A successor login re-enrolled the COPIED device: same id, a newer credential.
    const successor = copiedEntry({ current: credential(NEW_CRED_B, NEW_TOKEN_B) });
    const devices = store(successor);
    const placed = placeNexusDeviceSplitSlot(devices, record, decision, present(successor));
    refused(devices, placed, 'cas-mismatch', 'newer login');
    expect(devices[API]?.[USER]).toBe(successor);
    // Or a login that minted a different identity altogether.
    const other = { ...installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B)), deviceId: THIRD_ID };
    const devices2 = store(other);
    refused(
      devices2,
      placeNexusDeviceSplitSlot(devices2, record, decision, present(other)),
      'cas-mismatch',
      'another identity',
    );
  });

  it('a replayed install after a rotation is refused', () => {
    const { record, decision } = decide();
    const devices = store(copiedEntry());
    const first = placeNexusDeviceSplitSlot(devices, record, decision, present());
    if (!first.ok) throw new Error(first.refusal.code);
    // The new identity then rotated its credential: the slot moved on.
    const rotated = installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B));
    const after = store(rotated);
    refused(
      after,
      placeNexusDeviceSplitSlot(after, record, decision, present(rotated)),
      'cas-mismatch',
      'after rotation',
    );
    // A rotation still in flight is a pending slot.
    const rotating = {
      ...installedEntry(),
      pending: { credentialId: null, token: NEW_TOKEN_B, createdAt: at(9_000) },
    };
    const during = store(rotating);
    refused(
      during,
      placeNexusDeviceSplitSlot(during, record, decision, present(rotating)),
      'pending-operation',
      'during rotation',
    );
  });

  it('a write:false decision never touches the store', () => {
    const verified = inState('verified');
    const written = installedEntry();
    const result = installNexusDeviceSplit(verified, {
      at: at(8_000),
      currentSlot: present(written),
      reconciliation: recon(8_000),
      serverContract: FULL,
    });
    if (!result.ok || !result.slot) throw new Error(code(result));
    expect(result.slot.write).toBe(false);
    const devices = store(written);
    const whole = JSON.stringify(devices);
    const placed = placeNexusDeviceSplitSlot(devices, result.record, result.slot, present(written));
    if (!placed.ok) throw new Error(placed.refusal.code);
    expect(placed.changed).toBe(false);
    expect(placed.devices).toBe(devices);
    expect(JSON.stringify(placed.devices)).toBe(whole);
    // And it writes nothing over anything else either: not the copy, not a successor.
    for (const entry of [copiedEntry(), installedEntry(credential(NEW_CRED_B, NEW_TOKEN_B))]) {
      const others = store(entry);
      refused(
        others,
        placeNexusDeviceSplitSlot(others, result.record, result.slot, present(entry)),
        'cas-mismatch',
        'write:false over another slot',
      );
    }
  });

  it('an exact already-applied replay is a no-op; it is one-use', () => {
    const { record, decision } = decide();
    const devices = store(copiedEntry());
    const first = placeNexusDeviceSplitSlot(devices, record, decision, present());
    if (!first.ok) throw new Error(first.refusal.code);
    expect(first.changed).toBe(true);
    const applied = first.devices;
    const slotNow = present(applied[API]?.[USER]);
    const again = placeNexusDeviceSplitSlot(applied, record, decision, slotNow);
    if (!again.ok) throw new Error(again.refusal.code);
    expect(again.changed).toBe(false);
    expect(again.devices).toBe(applied);
    expect(again.operationId).toBe(first.operationId);
    expect(JSON.stringify(again.devices)).toBe(JSON.stringify(applied));
  });

  it('a decision for a different origin, account, attempt or slot is refused', () => {
    const { record, decision } = decide();
    // The slot of another account on the same origin, and of the same account elsewhere.
    const elsewhere: NexusDeviceSplitDevices = {
      [API]: { [USER2]: copiedEntry() },
      [OTHER_API]: { [USER]: copiedEntry() },
    };
    refused(
      elsewhere,
      placeNexusDeviceSplitSlot(elsewhere, record, decision, present()),
      'slot-unverified',
      'the store does not hold the target slot',
    );
    // Another attempt's installed record, for another account.
    const input = prepareInput({ userId: USER2 });
    const started = prepareNexusDeviceSplit(input);
    if (!started.ok) throw new Error(started.refusal.code);
    const otherRecord = run(started.record, [
      ev.send(1),
      ev.issued(1),
      ev.verify(6_000, { ...whoamiAt(6_000), user: { id: USER2 } }),
      ev.install(
        8_000,
        present(),
        recon(8_000, { whoami: { ...whoamiAt(8_000), user: { id: USER2 } } }),
      ),
    ]);
    expect(otherRecord.state).toBe('installed');
    const devices = store(copiedEntry());
    refused(
      devices,
      placeNexusDeviceSplitSlot(devices, otherRecord, decision, present()),
      'cas-mismatch',
      'another account and attempt',
    );
    // Another attempt for the SAME account that ended with the same identity: only the
    // record's binding tells its decisions from this one's.
    const twinStart = prepareNexusDeviceSplit(
      prepareInput({
        attemptId: OTHER_ATTEMPT,
        copyEvidence: {
          ownerAsserted: true,
          attemptId: OTHER_ATTEMPT,
          assertedAt: at(-30_000),
          physicalIdentity: 'mismatch',
        },
      }),
    );
    if (!twinStart.ok) throw new Error(twinStart.refusal.code);
    const twin = run(twinStart.record, [ev.send(1), ev.issued(1), ev.verify(), ev.install()]);
    expect(twin.state).toBe('installed');
    refused(
      devices,
      placeNexusDeviceSplitSlot(devices, twin, decision, present()),
      'cas-mismatch',
      'another attempt of the same account',
    );
    // A forged or foreign decision object.
    for (const forged of [null, {}, { write: true, entry: () => installedEntry() }]) {
      refused(
        devices,
        placeNexusDeviceSplitSlot(devices, record, forged as never, present()),
        'invalid-input',
        'forged decision',
      );
    }
  });

  it('a slot mutated between decide and place is refused, as is an absent, pending, unverified or unsafe one', () => {
    const { record, decision } = decide();
    const ended = {
      credentials: [{ credentialId: OLD_CRED, token: OLD_TOKEN }],
      requestedAt: at(8_100),
    };
    const cases: ReadonlyArray<
      readonly [string, NexusDeviceEntry | null, NexusDeviceSplitSlot, string]
    > = [
      [
        'keys changed',
        copiedEntry({ keys: THIRD_KEYS }),
        present(copiedEntry({ keys: THIRD_KEYS })),
        'cas-mismatch',
      ],
      [
        'created time changed',
        copiedEntry({ createdAt: at(1) }),
        present(copiedEntry({ createdAt: at(1) })),
        'cas-mismatch',
      ],
      [
        'a sign-out began',
        copiedEntry({ pendingSignOut: ended }),
        present(copiedEntry({ pendingSignOut: ended })),
        'pending-operation',
      ],
      [
        'a revoke began',
        copiedEntry({ pendingRevoke: ended }),
        present(copiedEntry({ pendingRevoke: ended })),
        'pending-operation',
      ],
      ['absent', null, ABSENT, 'account-missing'],
      [
        'the store and the read disagree',
        copiedEntry(),
        present(copiedEntry({ createdAt: at(1) })),
        'slot-unverified',
      ],
      ['the store lost the slot', null, present(), 'slot-unverified'],
      [
        'not read under the lock',
        copiedEntry(),
        { kind: 'present', readUnderLock: false as never, entry: copiedEntry() },
        'slot-unverified',
      ],
      [
        'an unknown field',
        { ...copiedEntry(), surprise: 1 },
        present({ ...copiedEntry(), surprise: 1 }),
        'slot-unverified',
      ],
      ['no slot read at all', copiedEntry(), undefined as never, 'slot-unverified'],
    ];
    for (const [name, inStore, slot, expected] of cases) {
      const devices = store(inStore);
      refused(devices, placeNexusDeviceSplitSlot(devices, record, decision, slot), expected, name);
    }
  });
});

describe('wire parity: E2 keys, scopes and the fingerprint adapter', () => {
  it('derives a fingerprint only from a canonical base64 32-byte key', () => {
    const key = NEW_KEYS.signing.publicKey;
    expect(nexusDeviceSplitKeyFingerprint(key)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    const thirtyOne = Buffer.alloc(31, 7).toString('base64');
    const thirtyThree = Buffer.alloc(33, 7).toString('base64');
    const malformed: unknown[] = [
      '',
      'not base64 at all',
      key.slice(0, -1), // the padding missing
      `${key}=`, // padded twice
      `${key.slice(0, 42)}x=`, // spare bits set: not the canonical encoding
      key.replace(/.$/, '-'), // base64url padding character
      key.replaceAll('/', '_').replaceAll('+', '-').slice(0, -1), // base64url
      ` ${key}`,
      `${key}\n`,
      thirtyOne,
      thirtyThree,
      Buffer.alloc(64, 7).toString('base64'),
      null,
      undefined,
      42,
      { publicKey: key },
    ];
    for (const value of malformed) {
      expect(nexusDeviceSplitKeyFingerprint(value as never), String(value)).toBeNull();
    }
    const adapter = nexusDeviceSplitWhoamiKeyFingerprints;
    expect(adapter(whoamiDevice())).toEqual(NEW_FP);
    expect(adapter(whoamiDevice({ signingPublicKey: thirtyOne }))).toBeNull();
    expect(adapter(whoamiDevice({ encryptionPublicKey: `${key}=` }))).toBeNull();
    expect(adapter(null)).toBeNull();
    expect(adapter({ signingPublicKey: key } as never)).toBeNull();
  });

  it('E2 with a malformed, wrongly padded or wrong-length key does not verify', () => {
    const record = inState('issued');
    const w = whoamiAt(6_000);
    const good = NEW_KEYS.signing.publicKey;
    for (const signingPublicKey of [
      good.slice(0, -1),
      `${good}=`,
      `${good.slice(0, 42)}x=`,
      Buffer.alloc(31, 7).toString('base64'),
      Buffer.alloc(33, 7).toString('base64'),
      '',
      null as never,
    ]) {
      const whoami = { ...w, device: whoamiDevice({ signingPublicKey }) };
      const result = applyNexusDeviceSplitEvent(record, ev.verify(6_000, whoami));
      expect(code(result)).toBe('verification-mismatch');
      expect(result.record).toBe(record);
    }
  });

  it('keys are validated by decoding: a 43-character string that is not a canonical 32-byte key is no key', () => {
    const bad = `${'CANARYbadKEY'.padEnd(42, 'x')}x=`;
    const inputs: Partial<NexusDeviceSplitPrepareInput>[] = [
      { newKeys: { ...NEW_KEYS, signing: { ...NEW_KEYS.signing, publicKey: bad } } },
      { newKeys: { ...NEW_KEYS, signing: { ...NEW_KEYS.signing, privateKey: bad } } },
      { newKeys: { ...NEW_KEYS, encryption: { ...NEW_KEYS.encryption, publicKey: bad } } },
    ];
    for (const extra of inputs) {
      expect(code(prepareNexusDeviceSplit(prepareInput(extra)))).toBe('invalid-input');
    }
    const slotKeys = { ...OLD_KEYS, signing: { ...OLD_KEYS.signing, publicKey: bad } };
    expect(
      code(
        prepareNexusDeviceSplit(
          prepareInput({ currentSlot: present(copiedEntry({ keys: slotKeys })) }),
        ),
      ),
    ).toBe('slot-unverified');
  });

  it('scopes are a strict array of known strings: nothing is coerced', () => {
    expect([...NEXUS_DEVICE_SPLIT_KNOWN_SCOPES]).toEqual([...NEXUS_DEVICE_SCOPES]);
    const record = inState('issued');
    const w = whoamiAt(6_000);
    const lookalike = { toString: () => 'account:read' };
    const wrong: unknown[] = [
      'account:read,sync:read,sync:write',
      [lookalike, 'sync:read', 'sync:write'],
      ['account:read', 'sync:read', 'sync:write', 'sync:write'],
      ['account:read', 'sync:read', 'everything:write'],
      [['account:read'], 'sync:read', 'sync:write'],
      { 0: 'account:read', 1: 'sync:read', 2: 'sync:write', length: 3 },
      null,
    ];
    for (const scopes of wrong) {
      const whoami = { ...w, credential: { ...w.credential, scopes: scopes as never } };
      const result = applyNexusDeviceSplitEvent(record, ev.verify(6_000, whoami));
      expect(code(result), JSON.stringify(scopes)).toBe('verification-mismatch');
    }
    // A credential with a scope outside the contract is not taken at all.
    const sent = run(prepared(), [ev.send(1)]);
    for (const scopes of [['account:read', 'everything:write'], [lookalike], 'account:read']) {
      const event = ev.issued(1, 4_000, { ...credential(), scopes: scopes as never });
      expect(code(applyNexusDeviceSplitEvent(sent, event))).toBe('invalid-input');
    }
  });

  it('the headers say plainly what is not yet bound to the server', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of ['nexus-device-split.ts', 'nexus-device-split-types.ts']) {
      const source = readFileSync(join(here, '..', file), 'utf-8').replace(/\s*\n \* /g, ' ');
      for (const phrase of [
        'INERT',
        'no signed server binding',
        'must stay false',
        'server contract (revision 5)',
        'purge cannot succeed against today',
        'must not be wired',
        'verified against the modelled shape',
        'a separate later module',
      ]) {
        expect(source, `${file}: ${phrase}`).toContain(phrase);
      }
    }
  });
});

describe('purge: destroy the quarantined copy, send nothing', () => {
  it("under today's server there are no generation facts: the copy stays quarantined, and the state says why", () => {
    const installed = run(inState('verified'), [ev.install(8_000, present(), recon(8_000), TODAY)]);
    expect(redactNexusDeviceSplit(installed)).toMatchObject({
      state: 'installed',
      hold: 'server-lacks-issuance-generation',
      next: 'keep-quarantined',
      quarantine: 'held',
    });
    for (const event of [
      ev.purge(10_000, recon(10_000), TODAY),
      ev.purge(10_000, recon(10_000, { oldDevice: oldFacts({ generation: null }) }), FULL),
      ev.purge(10_000, recon(10_000, { newDevice: newFacts({ generation: null }) }), FULL),
      ev.purge(10_000, recon(10_000, { oldDevice: oldFacts({ generation: '' }) }), FULL),
    ]) {
      const result = applyNexusDeviceSplitEvent(installed, event);
      expect(code(result)).toBe('server-contract-missing');
      expect(result.record).toBe(installed);
    }
    expect(exportNexusDeviceSplit(installed).quarantined).toEqual(copiedEntry());
  });

  it('needs both devices’ authoritative identity and generation, the exact verified credential, a current reconciliation and the caller assertion', () => {
    const record = inState('installed');
    expect(redactNexusDeviceSplit(record)).toMatchObject({
      hold: 'awaiting-purge-proof',
      next: 'purge-when-proven',
    });
    const r = recon(10_000);
    const expectedOther = { oldDeviceId: THIRD_ID, oldCredentialId: OLD_CRED };
    const expectedCred = { oldDeviceId: OLD_ID, oldCredentialId: NEW_CRED_A };
    const cases: ReadonlyArray<readonly [NexusDeviceSplitEvent, string]> = [
      [ev.purge(10_000, r, FULL, 'yes'), 'proof-insufficient'],
      [ev.purge(10_000, r, FULL, undefined, expectedOther), 'cas-mismatch'],
      [ev.purge(10_000, r, FULL, undefined, expectedCred), 'cas-mismatch'],
      [ev.purge(10_000, null), 'reconciliation-required'],
      [ev.purge(10_000, { ...r, oldDevice: null }), 'reconciliation-required'],
      [
        ev.purge(10_000, { ...r, oldDevice: oldFacts({ deviceId: THIRD_ID }) }),
        'proof-insufficient',
      ],
      [ev.purge(10_000, { ...r, oldDevice: oldFacts({ keys: THIRD_FP }) }), 'proof-insufficient'],
      [ev.purge(10_000, { ...r, oldDevice: oldFacts({ state: 'revoked' }) }), 'proof-insufficient'],
      [ev.purge(10_000, { ...r, oldDevice: oldFacts({ access: null }) }), 'proof-insufficient'],
      // One generation for both: the two devices are not shown to be distinct issuances.
      [
        ev.purge(10_000, { ...r, oldDevice: oldFacts({ generation: 'gen-new-1' }) }),
        'proof-insufficient',
      ],
      [
        ev.purge(10_000, { ...r, newDevice: newFacts({ keys: OLD_FP }) }),
        'reconciliation-mismatch',
      ],
      [ev.purge(10_000, { ...r, whoami: whoamiAt(10_000, NEW_CRED_B) }), 'reconciliation-mismatch'],
      [ev.purge(10_000, { ...r, observedAt: at(10_000 - 600_000) }), 'observation-stale'],
    ];
    for (const [event, expected] of cases) {
      const result = applyNexusDeviceSplitEvent(record, event);
      expect(code(result)).toBe(expected);
      expect(result.record).toBe(record);
    }
  });

  it('a later sign-in time alone proves nothing: timestamps do not stand in for generations', () => {
    const record = inState('installed');
    const access = oldFacts().access;
    if (!access) throw new Error('no access');
    const later = recon(10_000, {
      oldDevice: oldFacts({ generation: null, access: { ...access, signedInAt: at(9_000) } }),
    });
    expect(code(applyNexusDeviceSplitEvent(record, ev.purge(10_000, later)))).toBe(
      'server-contract-missing',
    );
  });

  it('destroys the copy and sends nothing', () => {
    const installed = inState('installed');
    expect(serializeNexusDeviceSplit(installed)).toContain(OLD_TOKEN);
    const purged = run(installed, [ev.purge()]);
    const plain = exportNexusDeviceSplit(purged);
    expect(plain.quarantined).toBeNull();
    expectNoSecret(serializeNexusDeviceSplit(purged), OLD_SECRETS);
    expect(redactNexusDeviceSplit(purged)).toMatchObject({
      state: 'purged',
      quarantine: 'destroyed',
      hold: null,
      next: 'none',
      oldDeviceId: OLD_ID,
    });
    expect(nexusDeviceSplitOldDeviceRequests(purged)).toEqual([]);
    expect(plain.newCredential?.token).toBe(NEW_TOKEN_A);
    expect(plain.newKeys).toEqual(NEW_KEYS);
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      if (state === 'installed' || state === 'purged') continue;
      const record = inState(state);
      const early = applyNexusDeviceSplitEvent(record, ev.purge(clockOf(record) + 20_000));
      expect(code(early)).toBe('state-forbids');
    }
  });
});

describe('chronology: time never runs backwards and observations are fresh', () => {
  it('an event earlier than the record’s last change is refused, in every state', () => {
    const known = ['send', 'expire-session', 'response', 'reconcile', 'verify', 'install', 'purge'];
    let checked = 0;
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      if (state === 'prepared') continue;
      const record = inState(state);
      const clock = T0 + clockOf(record);
      for (const event of everyEvent(clockOf(record) - 20_000)) {
        if (!known.includes(event?.type) || !(Date.parse(event.at) < clock)) continue;
        checked += 1;
        const result = applyNexusDeviceSplitEvent(record, event);
        expect(['time-regression', 'invalid-input'], `${state} ${event.type}`).toContain(
          code(result),
        );
        expect(result.record).toBe(record);
      }
    }
    expect(checked).toBeGreaterThan(200);
  });

  it('time running backwards between observations refuses each step', () => {
    const sent = run(prepared(), [ev.send(1)]);
    expect(code(applyNexusDeviceSplitEvent(sent, ev.issued(1, 1_999)))).toBe('time-regression');
    expect(code(applyNexusDeviceSplitEvent(sent, ev.lost(1, 1_000)))).toBe('time-regression');
    const issued = run(sent, [ev.issued(1)]);
    expect(code(applyNexusDeviceSplitEvent(issued, ev.verify(3_999)))).toBe('time-regression');
    const verified = run(issued, [ev.verify()]);
    expect(code(applyNexusDeviceSplitEvent(verified, ev.install(5_999)))).toBe('time-regression');
    const installed = run(verified, [ev.install()]);
    expect(code(applyNexusDeviceSplitEvent(installed, ev.purge(7_999)))).toBe('time-regression');
    // A credential the server dates well before the send that asked for it, or well after its answer
    // arrived: beyond the clock-skew allowance, the two clocks cannot be describing one enrolment.
    for (const createdAt of [at(2_000 - SKEW - 1), at(4_000 + SKEW + 1)]) {
      const event = ev.issued(1, 4_000, { ...credential(), createdAt });
      expect(code(applyNexusDeviceSplitEvent(sent, event))).toBe('time-regression');
    }
    for (const createdAt of [at(2_000 - SKEW), at(4_000 + SKEW)]) {
      const event = ev.issued(1, 4_000, { ...credential(), createdAt });
      expect(code(applyNexusDeviceSplitEvent(sent, event))).toBe('ok');
    }
  });

  it('a stale observation refuses, and each limit is injectable', () => {
    const issued = inState('issued');
    const w = { ...whoamiAt(6_000), observedAt: at(6_000 - 60_000) };
    expect(code(applyNexusDeviceSplitEvent(issued, ev.verify(6_000, w)))).toBe('ok');
    const tight = applyNexusDeviceSplitEvent(issued, ev.verify(6_000, w), {
      limits: { whoamiMaxAgeMs: 59_999 },
    });
    expect(code(tight)).toBe('observation-stale');
    const sent = run(prepared(), [ev.send(1)]);
    const aged = applyNexusDeviceSplitEvent(sent, ev.send(2, 100_000, SESSION_1, FULL), {
      limits: { enrolSessionMaxAgeMs: 50_000 },
    });
    expect(code(aged)).toBe('enrol-session-expired');
  });
});

describe('properties over every reachable record and every event', () => {
  it('reaches every state, and the state list is complete', () => {
    expect(Object.keys(PATHS).sort()).toEqual([...NEXUS_DEVICE_SPLIT_STATES].sort());
    expect(Object.keys(EDGES).sort()).toEqual([...NEXUS_DEVICE_SPLIT_STATES].sort());
    for (const state of NEXUS_DEVICE_SPLIT_STATES) inState(state);
    const { nodes, edges } = theWalk();
    const walked = new Set(nodes.map((n) => n.state));
    expect([...walked].sort()).toEqual([...NEXUS_DEVICE_SPLIT_STATES].sort());
    expect(nodes.length).toBeLessThan(4_000);
    expect(edges.length).toBeGreaterThan(500);
  });

  it('state x event: the defined next state or a typed refusal, never a throw, never a regression', () => {
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      const record = inState(state);
      const before = serializeNexusDeviceSplit(record);
      for (const event of everyEvent(clockOf(record))) {
        let result: NexusDeviceSplitResult;
        try {
          result = applyNexusDeviceSplitEvent(record, event);
        } catch (err) {
          throw new Error(`${state} x ${JSON.stringify(event)} threw: ${String(err)}`);
        }
        const label = `${state} x ${JSON.stringify(event).slice(0, 90)}`;
        // The input record is never mutated.
        expect(serializeNexusDeviceSplit(record), label).toBe(before);
        if (!result.ok) {
          expect(NEXUS_DEVICE_SPLIT_REFUSAL_CODES, label).toContain(result.refusal.code);
          expect(result.refusal.state, label).toBe(state);
          expect(result.record, label).toBe(record);
          continue;
        }
        if (!result.changed) {
          expect(result.record, label).toBe(record);
          continue;
        }
        expect(EDGES[state], label).toContain(result.record.state);
      }
    }
  });

  it('every edge of the walk keeps the invariants', () => {
    for (const { from, event, result } of theWalk().edges) {
      const label = `${from.state} x ${JSON.stringify(event).slice(0, 90)}`;
      expectNoSecret(JSON.stringify(result));
      if (!result.ok) {
        expect(result.record, label).toBe(from);
        expectNoSecret(result.refusal.message);
        continue;
      }
      const next = result.record;
      if (!result.changed) {
        expect(next, label).toBe(from);
        continue;
      }
      expect(EDGES[from.state], label).toContain(next.state);
      expect(RANK[next.state], label).toBeGreaterThanOrEqual(RANK[from.state]);
      expect(next.state, label).not.toBe('prepared');
      const a = exportNexusDeviceSplit(from);
      const b = exportNexusDeviceSplit(next);
      // One attempt, one new device id, one key set, one copied identity: for good.
      expect(b.newDeviceId, label).toBe(NEW_ID);
      expect(b.newKeys, label).toEqual(a.newKeys);
      expect(b.newKeyFingerprints, label).toEqual(NEW_FP);
      expect(b.attemptId, label).toBe(ATTEMPT);
      expect(b.oldDeviceId, label).toBe(OLD_ID);
      expect(b.oldCredentialId, label).toBe(OLD_CRED);
      expect(b.binding, label).toBe(a.binding);
      expect(b.timestamps.preparedAt, label).toBe(a.timestamps.preparedAt);
      expect(b.sendCount, label).toBeGreaterThanOrEqual(a.sendCount);
      expect(Date.parse(b.timestamps.updatedAt), label).toBeGreaterThanOrEqual(
        Date.parse(a.timestamps.updatedAt),
      );
      // A held credential is never swapped for another.
      if (a.newCredential) expect(b.newCredential, label).toEqual(a.newCredential);
      // Nothing is deleted except by the purge.
      if (next.state !== 'purged') expect(b.quarantined, label).toEqual(a.quarantined);
      // Every record the walk reaches restores to itself.
      expect(code(restoreNexusDeviceSplit(b)), label).toBe('ok');
    }
  });

  it('no path reaches installed without an authoritative reconciliation input', () => {
    let installs = 0;
    for (const { from, event, result } of theWalk().edges) {
      if (!result.ok || !result.changed || result.record.state !== 'installed') continue;
      installs += 1;
      expect(from.state).toBe('verified');
      expect(event.type).toBe('install');
      if (event.type !== 'install') continue;
      expect(event.reconciliation).not.toBeNull();
      expect(event.reconciliation?.source).toBe('session-device-detail');
      expect(event.reconciliation?.newDevice.keys).toEqual(NEW_FP);
      expect(event.reconciliation?.whoami.credential.kind).toBe('device');
      expect(event.reconciliation?.whoami.credential.credentialId).toBe(
        redactNexusDeviceSplit(from).newCredentialId,
      );
      expect(event.currentSlot.kind).toBe('present');
    }
    expect(installs).toBeGreaterThan(0);
  });

  it('no path ever yields a second send while the server has no idempotent intent', () => {
    const { nodes, edges } = theWalk();
    let further = 0;
    for (const { from, event, result } of edges) {
      if (!result.ok || !result.changed) continue;
      if (result.record.sendCount <= from.sendCount) continue;
      expect(event.type).toBe('send');
      if (event.type !== 'send') continue;
      expect(event.mixedVersionFence.otherVersionsMayAct).toBe(false);
      if (result.record.sendCount > 1) {
        further += 1;
        expect(event.serverContract.idempotentIntent).toBe(true);
      }
    }
    // The walk does exercise further sends, so the property is not vacuous.
    expect(further).toBeGreaterThan(0);
    for (const node of nodes) {
      const t = clockOf(node) + 10_000;
      for (const n of [2, 3, 4]) {
        for (const session of [SESSION_1, at(clockOf(node) + 500)]) {
          const result = applyNexusDeviceSplitEvent(node, ev.send(n, t, session, TODAY));
          expect(result.record?.sendCount).toBe(node.sendCount);
        }
      }
    }
  });

  it('a credential is only ever taken from the one send or from a reconciled identity', () => {
    for (const { from, event, result } of theWalk().edges) {
      if (!result.ok || !result.changed) continue;
      const before = redactNexusDeviceSplit(from);
      const after = redactNexusDeviceSplit(result.record);
      if (before.newCredentialId !== null || after.newCredentialId === null) continue;
      if (event.type === 'response') {
        const only = from.sendCount === 1 && before.reconciledCredentialId === null;
        expect(only || before.reconciledCredentialId === after.newCredentialId).toBe(true);
      } else {
        expect(event.type).toBe('reconcile');
        if (event.type === 'reconcile') expect(event.serverContract.idempotentIntent).toBe(true);
      }
    }
  });

  it('every accepted transition is idempotent: repeating it returns the identical record', () => {
    for (const { event, result } of theWalk().edges) {
      if (!result.ok) continue;
      // The slot an install wrote is the slot its repeat reads.
      const repeat: NexusDeviceSplitEvent =
        event.type === 'install' && result.slot
          ? { ...event, currentSlot: present(result.slot.entry()) }
          : event;
      const again = applyNexusDeviceSplitEvent(result.record, repeat);
      expect(code(again)).toBe('ok');
      expect(again.record).toBe(result.record);
      if (again.ok) expect(again.changed).toBe(false);
    }
  });

  it('preparing twice from the same input gives byte-identical records', () => {
    expect(serializeNexusDeviceSplit(prepared())).toBe(serializeNexusDeviceSplit(prepared()));
  });

  it('replaying any prefix of a valid event sequence twice yields the same record', () => {
    const session2 = at(60_000 + LIMIT);
    const sequence: NexusDeviceSplitEvent[] = [
      ev.send(1),
      ev.lost(1),
      ev.send(2, 3_200, SESSION_1, FULL),
      ev.lost(2, 3_300),
      ev.expire(2),
      ev.send(3, 61_000 + LIMIT, session2, FULL),
      ev.reconcile(62_000 + LIMIT, FULL, committed(62_000 + LIMIT, { credentialId: NEW_CRED_B })),
      ev.issued(3, 63_000 + LIMIT, credential(NEW_CRED_B, NEW_TOKEN_B)),
      ev.unconfirmed(64_000 + LIMIT),
      ev.verify(65_000 + LIMIT, whoamiAt(65_000 + LIMIT, NEW_CRED_B)),
    ];
    expect(run(prepared(), sequence).state).toBe('verified');
    const replay = (
      record: NexusDeviceSplitRecord,
      events: readonly NexusDeviceSplitEvent[],
    ): NexusDeviceSplitRecord =>
      events.reduce((r, e) => applyNexusDeviceSplitEvent(r, e).record ?? r, record);
    for (let length = 0; length <= sequence.length; length += 1) {
      const prefix = sequence.slice(0, length);
      const once = run(prepared(), prefix);
      expect(replay(once, prefix)).toBe(once);
      const doubled = replay(
        prepared(),
        prefix.flatMap((e) => [e, e]),
      );
      expect(serializeNexusDeviceSplit(doubled)).toBe(serializeNexusDeviceSplit(once));
    }
  });

  it('there is no transition back to the copied identity, from any record', () => {
    for (const { from, result } of theWalk().edges) {
      const next = result.record ?? from;
      expect(next.newDeviceId).toBe(NEW_ID);
      if (result.ok && result.slot) {
        // The only slot the model ever decides is the new identity.
        const entry = result.slot.entry();
        expect(entry.deviceId).toBe(NEW_ID);
        expect(JSON.stringify(entry)).not.toContain(OLD_ID);
        expectNoSecret(JSON.stringify(entry), OLD_SECRETS);
      }
      if (RANK[from.state] >= RANK.installed) {
        expect(RANK[next.state]).toBeGreaterThanOrEqual(RANK.installed);
      }
    }
  });

  it('the requests for the old device are empty in EVERY state, across every endpoint that could touch it', () => {
    const operations = NEXUS_DEVICE_SPLIT_FORBIDDEN_OLD_DEVICE_OPERATIONS.map((o) => o.operation);
    expect(operations.sort()).toEqual(
      [
        'device-self-revoke',
        'device-self-rotate',
        'device-self-sign-out',
        'enrol',
        'probe-with-old-credential',
        'session-revoke-device',
        'session-sign-out-device',
      ].sort(),
    );
    const routes = NEXUS_DEVICE_SPLIT_FORBIDDEN_OLD_DEVICE_OPERATIONS.map(
      (o) => `${o.method} ${o.path}`,
    );
    expect(routes).toContain('POST /v1/devices/self/sign-out');
    expect(routes).toContain('DELETE /v1/devices/self');
    expect(routes).toContain('POST /v1/devices/:deviceId/sign-out');
    expect(routes).toContain('DELETE /v1/devices/:deviceId');
    const { nodes, edges } = theWalk();
    const records = [
      ...NEXUS_DEVICE_SPLIT_STATES.map(inState),
      ...nodes,
      ...edges.flatMap((e) => (e.result.record ? [e.result.record] : [])),
    ];
    for (const record of records) {
      const requests = nexusDeviceSplitOldDeviceRequests(record);
      expect(requests).toEqual([]);
      for (const operation of operations) {
        expect(requests.some((r) => r.operation === operation)).toBe(false);
      }
    }
    // The dry run describes none either: no step is about the old device, and none ends a device.
    for (const serverContract of [TODAY, FULL]) {
      const plan = planNexusDeviceSplit(prepareInput(), {
        serverContract,
        mixedVersionFence: FENCE_OK,
      });
      expect(plan.oldDeviceRequests).toEqual([]);
      for (const step of plan.steps) {
        expect(step.deviceId === null || step.deviceId === NEW_ID).toBe(true);
        expect(step.request ?? '').not.toMatch(/sign-out|DELETE|rotate/);
      }
    }
  });
});

describe('secrets never reach a diagnostic surface', () => {
  it('toJSON, toString, inspect, spread and the redacted view hold no secret in any reachable record', () => {
    for (const node of theWalk().nodes) expectNoSecret(surfaces(node));
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      const record = inState(state);
      expect(JSON.stringify(record)).toContain(ATTEMPT);
      expect(JSON.parse(JSON.stringify(record))).toEqual(redactNexusDeviceSplit(record));
      expect(String(record)).toContain(state);
    }
  });

  it('the view exposes ids, fingerprints, codes, states and times: no key, no token', () => {
    const view = redactNexusDeviceSplit(inState('installed'));
    expect(Object.keys(view).sort()).toEqual(
      [
        'attemptId',
        'displacedReason',
        'enrolSessionStartedAt',
        'hold',
        'newCredentialId',
        'newCredentialIssuedAt',
        'newDeviceId',
        'newKeyFingerprints',
        'next',
        'observedLocalDeviceId',
        'oldCredentialId',
        'oldDeviceId',
        'oldKeyFingerprints',
        'origin',
        'quarantine',
        'reconciledCredentialId',
        'sendCount',
        'serverContract',
        'serverRefusal',
        'state',
        'timestamps',
        'userId',
      ].sort(),
    );
    const text = JSON.stringify(view);
    // Not even public key material: fingerprints are enough to compare devices.
    for (const keys of [OLD_KEYS, NEW_KEYS]) {
      expect(text).not.toContain(keys.signing.publicKey);
      expect(text).not.toContain(keys.encryption.publicKey);
    }
  });

  it('the canary test has teeth: the explicit export does hold the secrets', () => {
    const text = serializeNexusDeviceSplit(inState('installed'));
    for (const secret of [...OLD_SECRETS, ...NEW_KEY_SECRETS, NEW_TOKEN_A]) {
      expect(text).toContain(secret);
    }
  });

  it('a canary planted in a refusal reason, an origin, a user field or an extra key never surfaces', () => {
    const texts: string[] = [];
    const push = (value: unknown): void => {
      texts.push(JSON.stringify(value) ?? '', inspect(value, { depth: 12 }), String(value));
    };
    const facts = { serverContract: TODAY, mixedVersionFence: FENCE_OK };
    const hostile: Partial<NexusDeviceSplitPrepareInput>[] = [
      { origin: `https://u:${OLD_TOKEN}@api.nexus.test` },
      { origin: `https://api.nexus.test/${OLD_TOKEN}` },
      { userId: OLD_TOKEN },
      { userId: `x CANARY ${NEW_SIG_PRIV}` },
      { attemptId: `CANARY ${OLD_TOKEN}` },
      { newDeviceId: NEW_ENC_PRIV },
      { currentSlot: present({ ...copiedEntry(), note: `CANARY ${OLD_TOKEN}` }) },
    ];
    for (const extra of hostile) {
      const input = prepareInput(extra);
      const result = prepareNexusDeviceSplit(input);
      expect(result.ok).toBe(false);
      push(result);
      push(planNexusDeviceSplit(input, facts));
    }
    // An extra key on otherwise valid input is not carried into the record at all.
    const withExtra = { ...prepareInput(), extraKey: 'zzEXTRAzz CANARYextra' };
    const extra = prepareNexusDeviceSplit(withExtra);
    if (!extra.ok) throw new Error(extra.refusal.code);
    texts.push(surfaces(extra.record));
    expect(serializeNexusDeviceSplit(extra.record)).not.toContain('zzEXTRAzz');
    push(planNexusDeviceSplit(withExtra, facts));
    for (const { result } of theWalk().edges) {
      if (!result.ok) texts.push(result.refusal.message, JSON.stringify(result.refusal));
    }
    const plain = exportNexusDeviceSplit(inState('issued'));
    for (const tampered of [
      { ...plain, state: 'verified' as const },
      { ...plain, extraKey: `CANARY ${OLD_TOKEN}` },
      { ...plain, origin: `https://u:${OLD_TOKEN}@api.nexus.test` },
    ]) {
      push(restoreNexusDeviceSplit(tampered as NexusDeviceSplitPlain));
    }
    expectNoSecret(texts.join('\n'));
  });

  it('the model never throws on hostile input, so no thrown message can quote one', () => {
    const record = inState('sent');
    const facts = { serverContract: TODAY, mixedVersionFence: FENCE_OK };
    const garbage = [
      null,
      undefined,
      1,
      'x',
      [],
      { type: 'send' },
      { type: 'response', outcome: OLD_TOKEN },
      { type: 'install', at: at(9_000) },
      { type: 'purge', at: at(9_000), proof: OLD_TOKEN },
    ];
    for (const value of garbage) {
      expect(() => applyNexusDeviceSplitEvent(record, value as never)).not.toThrow();
      expect(() => prepareNexusDeviceSplit(value as never)).not.toThrow();
      expect(() => restoreNexusDeviceSplit(value as never)).not.toThrow();
      expect(() => planNexusDeviceSplit(value as never, facts)).not.toThrow();
      expect(() => planNexusDeviceSplit(prepareInput(), value as never)).not.toThrow();
      expect(() => installNexusDeviceSplit(record, value as never)).not.toThrow();
      expect(() => applyNexusDeviceSplitEvent(value as never, ev.send(1))).not.toThrow();
    }
  });
});

describe('export and restore: the sealed form is re-validated whole, never repaired', () => {
  it('round-trips byte-identically in every reachable record', () => {
    for (const node of theWalk().nodes) {
      const restored = restoreNexusDeviceSplit(exportNexusDeviceSplit(node));
      if (!restored.ok) throw new Error(`${node.state}: ${restored.refusal.code}`);
      expect(serializeNexusDeviceSplit(restored.record)).toBe(serializeNexusDeviceSplit(node));
    }
    // From JSON text too, whatever the key order.
    const record = inState('installed');
    const parsed = JSON.parse(serializeNexusDeviceSplit(record)) as NexusDeviceSplitPlain;
    const shuffled = Object.fromEntries(Object.entries(parsed).reverse());
    const restored = restoreNexusDeviceSplit(shuffled as never);
    if (!restored.ok) throw new Error(restored.refusal.code);
    expect(serializeNexusDeviceSplit(restored.record)).toBe(serializeNexusDeviceSplit(record));
  });

  it('an export is a copy: editing it does not change the record', () => {
    const record = inState('issued');
    const before = serializeNexusDeviceSplit(record);
    const plain = exportNexusDeviceSplit(record);
    (plain.newKeys.signing as { privateKey: string }).privateKey = 'edited';
    (plain as { state: string }).state = 'purged';
    expect(serializeNexusDeviceSplit(record)).toBe(before);
  });

  it('rejects a tampered record with a typed error', () => {
    const issued = exportNexusDeviceSplit(inState('issued'));
    const installed = exportNexusDeviceSplit(inState('installed'));
    const purged = exportNexusDeviceSplit(inState('purged'));
    const refused = exportNexusDeviceSplit(inState('refused'));
    const t = issued.timestamps;
    const q = copiedEntry();
    const ended = {
      credentials: [{ credentialId: OLD_CRED, token: OLD_TOKEN }],
      requestedAt: at(0),
    };
    const without = (key: string): object =>
      Object.fromEntries(Object.entries(issued).filter(([k]) => k !== key));
    const cases: ReadonlyArray<readonly [string, object | string]> = [
      // State that does not match its fields.
      ['a state without its credential', { ...issued, newCredential: null }],
      ['an earlier state with later fields', { ...issued, state: 'prepared' }],
      ['a later state without its times', { ...issued, state: 'verified' }],
      ['a state outside the list', { ...issued, state: 'elsewhere' }],
      ['no sends in a sent state', { ...issued, sendCount: 0 }],
      [
        'a refusal in a state that is not refused',
        { ...issued, serverRefusal: { status: 409, code: 'server-refused' } },
      ],
      [
        'a refusal code outside the closed list',
        { ...refused, serverRefusal: { status: 409, code: 'CANARY free text' } },
      ],
      // Swapped or changed identities.
      [
        'old and new device ids swapped',
        { ...issued, oldDeviceId: issued.newDeviceId, newDeviceId: issued.oldDeviceId },
      ],
      ['the new device id replaced', { ...issued, newDeviceId: THIRD_ID }],
      ['the new device id equal to the old', { ...issued, newDeviceId: OLD_ID }],
      ['the old device id replaced', { ...issued, oldDeviceId: THIRD_ID }],
      ['the old credential id replaced', { ...issued, oldCredentialId: NEW_CRED_B }],
      ['the attempt id replaced', { ...issued, attemptId: OTHER_ATTEMPT }],
      ['the account replaced', { ...issued, userId: USER2 }],
      ['the origin replaced', { ...issued, origin: OTHER_API }],
      ['an id in uppercase', { ...issued, newDeviceId: NEW_ID.toUpperCase() }],
      ['the new keys replaced', { ...issued, newKeys: THIRD_KEYS }],
      ['the new keys missing', { ...issued, newKeys: null }],
      [
        'one new private key missing',
        {
          ...issued,
          newKeys: { ...NEW_KEYS, signing: { publicKey: NEW_KEYS.signing.publicKey } },
        },
      ],
      [
        'the new keys equal to the copied keys',
        { ...issued, newKeys: OLD_KEYS, newKeyFingerprints: OLD_FP },
      ],
      [
        'new fingerprints that are not of the new keys',
        { ...issued, newKeyFingerprints: THIRD_FP },
      ],
      [
        'old fingerprints that are not of the quarantined keys',
        { ...issued, oldKeyFingerprints: THIRD_FP },
      ],
      ['a binding that is not this record’s', { ...issued, binding: 'f'.repeat(64) }],
      [
        'a credential for a reconciled id it does not match',
        { ...issued, reconciled: { credentialId: NEW_CRED_B, issuedAt: NEW_ISSUED } },
      ],
      // The quarantine.
      ['the quarantine missing before a purge', { ...issued, quarantined: null }],
      ['a quarantine after a purge', { ...purged, quarantined: q }],
      ['a quarantine of another device', { ...issued, quarantined: { ...q, deviceId: THIRD_ID } }],
      [
        'a quarantine with another credential',
        { ...issued, quarantined: { ...q, current: { ...q.current, credentialId: NEW_CRED_B } } },
      ],
      [
        'a quarantine with a pending rotation',
        {
          ...issued,
          quarantined: {
            ...q,
            pending: { credentialId: null, token: NEW_TOKEN_B, createdAt: at(0) },
          },
        },
      ],
      [
        'a quarantine with a pending revoke',
        { ...issued, quarantined: { ...q, pendingRevoke: ended } },
      ],
      [
        'a quarantine with a race candidate',
        { ...issued, quarantined: { ...q, raceCandidate: credential(NEW_CRED_B, NEW_TOKEN_B) } },
      ],
      [
        'a quarantine with no current credential',
        { ...issued, quarantined: { ...q, current: null } },
      ],
      ['a quarantine with no keys', { ...issued, quarantined: { ...q, keys: null } }],
      ['a quarantine that is not an entry', { ...issued, quarantined: 'entry' }],
      ['a quarantine with an unknown field', { ...issued, quarantined: { ...q, surprise: 1 } }],
      // What was recorded at prepare.
      [
        'a displaced reason outside the contract',
        { ...issued, displaced: { ...issued.displaced, reason: 'signed-out' } },
      ],
      [
        'a displaced source that was a probe',
        { ...issued, displaced: { ...issued.displaced, source: 'probe-with-old-credential' } },
      ],
      [
        'a copy evidence that matches',
        { ...issued, copyEvidence: { ...issued.copyEvidence, physicalIdentity: 'match' } },
      ],
      // Reordered times.
      [
        'sent before it was prepared',
        { ...issued, timestamps: { ...t, firstSentAt: at(-1), lastSentAt: at(-1) } },
      ],
      ['issued before it was sent', { ...issued, timestamps: { ...t, issuedAt: at(1_500) } }],
      ['changed after its last change', { ...issued, timestamps: { ...t, updatedAt: at(3_000) } }],
      [
        'installed before it was verified',
        { ...installed, timestamps: { ...installed.timestamps, installedAt: at(5_000) } },
      ],
      ['a time that is not a time', { ...issued, timestamps: { ...t, issuedAt: 'then' } }],
      [
        'a credential dated far after it was recorded',
        {
          ...issued,
          newCredential: { ...issued.newCredential, createdAt: at(4_000 + SKEW + 1) },
        },
      ],
      [
        'a credential with no server issuance time',
        { ...issued, newCredential: { ...issued.newCredential, createdAt: null } },
      ],
      ['a session that began after the send', { ...issued, enrolSessionStartedAt: at(2_001) }],
      // The strict schema.
      ['an extra key', { ...issued, extraKey: 1 }],
      ['an extra key in the times', { ...issued, timestamps: { ...t, extra: at(0) } }],
      [
        'an extra key in the credential',
        { ...issued, newCredential: { ...issued.newCredential, extra: 1 } },
      ],
      ['a missing key', without('displaced')],
      ['another version', { ...issued, version: 2 }],
      ['an origin that is not normalized', { ...issued, origin: `${API}/` }],
      ['not an object', 'record'],
    ];
    for (const [name, plain] of cases) {
      const result = restoreNexusDeviceSplit(plain as never);
      expect(code(result), name).toBe('record-invalid');
      if (!result.ok) {
        expect(result.record, name).toBeNull();
        expectNoSecret(JSON.stringify(result));
      }
    }
  });
});

describe('planNexusDeviceSplit: a dry run', () => {
  const facts = (extra: Partial<NexusDeviceSplitPlanFacts> = {}): NexusDeviceSplitPlanFacts => ({
    serverContract: TODAY,
    mixedVersionFence: FENCE_OK,
    ...extra,
  });

  it('describes what would be done, with no secret, no second send and no request for the old device', () => {
    const input = prepareInput();
    const before = JSON.stringify(input);
    const plan = planNexusDeviceSplit(input, facts());
    expect(plan).toMatchObject({
      feasible: true,
      refusal: null,
      origin: API,
      userId: USER,
      oldDeviceId: OLD_ID,
      oldCredentialId: OLD_CRED,
      newDeviceId: NEW_ID,
      oldDeviceRequests: [],
    });
    expect(plan.steps.map((s) => s.step)).toEqual([
      'quarantine',
      'enrol-new-device',
      'reconcile',
      'verify',
      'install',
      'purge',
    ]);
    const requests = plan.steps.filter((s) => s.request !== null);
    expect(requests.map((s) => s.request)).toEqual([
      'POST /v1/devices/enroll',
      'GET /v1/devices/:deviceId',
      'GET /v1/whoami',
    ]);
    expect(requests.every((s) => s.deviceId === NEW_ID)).toBe(true);
    expect(plan.never.length).toBeGreaterThan(0);
    const text = JSON.stringify(plan);
    expectNoSecret(text);
    // The plan never describes sending E1 a second time.
    expect(text).not.toMatch(/re-?sen[dt]|retr(y|ied|ies)|\bagain\b/i);
    expect(text).toContain('held');
    expect(JSON.stringify(input)).toBe(before);
  });

  it("names the holds today's server implies, and none under a full contract", () => {
    const today = planNexusDeviceSplit(prepareInput(), facts());
    expect(today.caveats.join(' ')).toMatch(/awaiting-server-contract/);
    expect(today.caveats.join(' ')).toMatch(/quarantined/);
    const full = planNexusDeviceSplit(prepareInput(), facts({ serverContract: FULL }));
    expect(full.caveats).toEqual([]);
  });

  it('an infeasible plan carries the refusal prepare would give, no steps and no unverified text', () => {
    const cases: Partial<NexusDeviceSplitPrepareInput>[] = [
      {
        copyEvidence: {
          ownerAsserted: true,
          attemptId: ATTEMPT,
          assertedAt: at(-1),
          physicalIdentity: 'match',
        },
      },
      { origin: `https://u:${OLD_TOKEN}@api.nexus.test/x` },
      { origin: 'https://API.NEXUS.TEST' },
      { userId: `CANARY ${OLD_TOKEN}` },
      { newDeviceId: OLD_ID.toUpperCase() },
    ];
    for (const extra of cases) {
      const input = prepareInput(extra);
      const plan = planNexusDeviceSplit(input, facts());
      const prepare = prepareNexusDeviceSplit(input);
      expect(plan.feasible).toBe(false);
      expect(plan.steps).toEqual([]);
      expect(plan.oldDeviceRequests).toEqual([]);
      expect(plan.newDeviceId).toBeNull();
      expect(plan.oldDeviceId).toBeNull();
      expect(prepare.ok).toBe(false);
      if (!prepare.ok) expect(plan.refusal).toEqual(prepare.refusal);
      if (plan.refusal?.code === 'invalid-input') {
        // Invalid text is never echoed.
        expect(plan.origin).toBeNull();
        expect(plan.userId).toBeNull();
      } else {
        expect(plan.origin).toBe(API);
        expect(plan.userId).toBe(USER);
      }
      expectNoSecret(JSON.stringify(plan));
    }
  });

  it('a mixed-version fence or an unstated server contract makes the plan infeasible', () => {
    const fenced = planNexusDeviceSplit(
      prepareInput(),
      facts({ mixedVersionFence: { otherVersionsMayAct: true } }),
    );
    expect(fenced.feasible).toBe(false);
    expect(fenced.refusal?.code).toBe('mixed-version-fence');
    const unstated = planNexusDeviceSplit(prepareInput(), { serverContract: null } as never);
    expect(unstated.feasible).toBe(false);
    expect(unstated.refusal?.code).toBe('invalid-input');
  });
});
