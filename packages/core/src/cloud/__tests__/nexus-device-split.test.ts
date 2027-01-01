/**
 * The pure state model of splitting a copied Cleo Nexus device (T16823,
 * T14975). Nothing here touches the network; the one test that touches a
 * disk writes the installed entry into a NexusDeviceStore in its own temp
 * directory, to prove the store accepts the entry the model derives.
 *
 * @task T16823
 * @task T14975
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import {
  NEXUS_DEVICE_SPLIT_REFUSAL_CODES,
  NEXUS_DEVICE_SPLIT_STATES,
  type NexusDeviceSplitState,
} from '@cleocode/contracts/nexus-device-split.js';
import { describe, expect, it } from 'vitest';
import {
  guardNexusDeviceSecrets,
  type NexusDeviceCurrentCredential,
  type NexusDeviceEntry,
  type NexusDeviceKeys,
  NexusDeviceStore,
} from '../nexus-device.js';
import {
  applyNexusDeviceSplitEvent,
  classifyNexusDeviceSplitEnrolFailure,
  exportNexusDeviceSplit,
  NEXUS_DEVICE_SPLIT_ENROL_SESSION_MAX_AGE_MS,
  type NexusDeviceSplitDevices,
  type NexusDeviceSplitEvent,
  type NexusDeviceSplitPrepareInput,
  type NexusDeviceSplitPurgeProof,
  type NexusDeviceSplitRecord,
  type NexusDeviceSplitResult,
  nexusDeviceSplitCanonicalDevices,
  nexusDeviceSplitOldDeviceRequests,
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
const OLD_CRED = '0198ffff-0000-7000-8000-000000000001';
const NEW_CRED_A = '0198ffff-0000-7000-8000-00000000000a';
const NEW_CRED_B = '0198ffff-0000-7000-8000-00000000000b';
const ATTEMPT = 'attempt-0123456789abcdef';

/** A 43-character body starting with `marker`, so a leak is unmistakable. */
function canary(marker: string): string {
  return marker.padEnd(43, 'x');
}

const OLD_TOKEN = `cnx_d1_${canary('CANARYoldTOKEN')}`;
const OLD_ENC_PRIV = `${canary('CANARYoldENCpriv')}=`;
const OLD_SIG_PRIV = `${canary('CANARYoldSIGpriv')}=`;
const NEW_ENC_PRIV = `${canary('CANARYnewENCpriv')}=`;
const NEW_SIG_PRIV = `${canary('CANARYnewSIGpriv')}=`;
const NEW_TOKEN_A = `cnx_d1_${canary('CANARYnewTOKENa')}`;
const NEW_TOKEN_B = `cnx_d1_${canary('CANARYnewTOKENb')}`;
const OLD_SECRETS = [OLD_TOKEN, OLD_ENC_PRIV, OLD_SIG_PRIV];
const NEW_KEY_SECRETS = [NEW_ENC_PRIV, NEW_SIG_PRIV];
const ALL_SECRETS = [...OLD_SECRETS, ...NEW_KEY_SECRETS, NEW_TOKEN_A, NEW_TOKEN_B, 'CANARY'];

const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const at = (ms: number): string => new Date(T0 + ms).toISOString();
const LIMIT = NEXUS_DEVICE_SPLIT_ENROL_SESSION_MAX_AGE_MS;

function publicKey(marker: string): string {
  return `${marker.padEnd(43, 'P')}=`;
}

const OLD_KEYS: NexusDeviceKeys = {
  encryption: { publicKey: publicKey('oldENCpub'), privateKey: OLD_ENC_PRIV },
  signing: { publicKey: publicKey('oldSIGpub'), privateKey: OLD_SIG_PRIV },
};
const NEW_KEYS: NexusDeviceKeys = {
  encryption: { publicKey: publicKey('newENCpub'), privateKey: NEW_ENC_PRIV },
  signing: { publicKey: publicKey('newSIGpub'), privateKey: NEW_SIG_PRIV },
};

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
      createdAt: at(-3_600_000),
    },
    pending: null,
    pendingSignOut: null,
    pendingRevoke: null,
    ...extra,
  };
}

function unrelatedEntry(deviceId: string, marker: string): NexusDeviceEntry {
  return {
    deviceId,
    createdAt: at(-86_400_000),
    keys: {
      encryption: { publicKey: publicKey(`${marker}E`), privateKey: `${canary(`${marker}e`)}=` },
      signing: { publicKey: publicKey(`${marker}S`), privateKey: `${canary(`${marker}s`)}=` },
    },
    current: {
      credentialId: '0198ffff-0000-7000-8000-0000000000f1',
      token: `cnx_d1_${canary(marker)}`,
      profile: 'device',
      scopes: ['account:read'],
      createdAt: at(-3_600_000),
    },
    pending: null,
    pendingSignOut: null,
    pendingRevoke: null,
  };
}

/** The device file's entries: the copied one and two unrelated accounts. */
function devicesWith(entry: NexusDeviceEntry | null = copiedEntry()): NexusDeviceSplitDevices {
  return {
    [API]: {
      ...(entry ? { [USER]: entry } : {}),
      [USER2]: unrelatedEntry('0198a1b2-0000-7000-8000-0000000000e1', 'unrelatedSameOrigin'),
    },
    [OTHER_API]: {
      [USER]: unrelatedEntry('0198a1b2-0000-7000-8000-0000000000e2', 'unrelatedOtherOrigin'),
    },
  };
}

function prepareInput(
  extra: Partial<NexusDeviceSplitPrepareInput> = {},
): NexusDeviceSplitPrepareInput {
  return {
    attemptId: ATTEMPT,
    origin: API,
    userId: USER,
    devices: devicesWith(),
    expected: { oldDeviceId: OLD_ID, oldCredentialId: OLD_CRED },
    observedLocalDeviceId: OLD_ID,
    oldCredential: { status: 'revoked', revokedReason: 'reenrolled' },
    newDeviceId: NEW_ID,
    newKeys: structuredClone(NEW_KEYS),
    at: at(0),
    ...extra,
  };
}

function credential(id: string, token: string): NexusDeviceCurrentCredential {
  return {
    credentialId: id,
    token,
    profile: 'device',
    scopes: ['account:read', 'sync:read', 'sync:write'],
    createdAt: at(5_000),
  };
}

const SESSION_1 = at(1_000);
const send = (n: number, session = SESSION_1, when = 2_000): NexusDeviceSplitEvent => ({
  type: 'send',
  sendNumber: n,
  enrolSessionStartedAt: session,
  at: at(when),
});
const issued = (n: number, id = NEW_CRED_A, token = NEW_TOKEN_A): NexusDeviceSplitEvent => ({
  type: 'response',
  sendNumber: n,
  at: at(6_000),
  outcome: { kind: 'issued', deviceId: NEW_ID, credential: credential(id, token) },
});
const lost = (n: number): NexusDeviceSplitEvent => ({
  type: 'response',
  sendNumber: n,
  at: at(7_000),
  outcome: { kind: 'unknown' },
});
const refused409 = (n: number): NexusDeviceSplitEvent => ({
  type: 'response',
  sendNumber: n,
  at: at(6_000),
  outcome: { kind: 'refused', status: 409, reason: 'device-keys-changed' },
});
const expire = (n: number, when = 1_000 + LIMIT): NexusDeviceSplitEvent => ({
  type: 'expire-session',
  sendNumber: n,
  at: at(when),
});
const verify = (id = NEW_CRED_A): NexusDeviceSplitEvent => ({
  type: 'verify',
  at: at(8_000),
  outcome: { kind: 'confirmed', userId: USER, deviceId: NEW_ID, credentialId: id },
});
const install = (canonical: NexusDeviceEntry | null = copiedEntry()): NexusDeviceSplitEvent => ({
  type: 'install',
  at: at(9_000),
  canonical,
});
const PROOF: NexusDeviceSplitPurgeProof = {
  assertion: 'destroy-quarantined-copied-credential',
  expected: { oldDeviceId: OLD_ID, oldCredentialId: OLD_CRED },
  otherHolder: { deviceId: OLD_ID, state: 'active', signedInAt: at(-60_000) },
  ownCredentialLive: { deviceId: NEW_ID, credentialId: NEW_CRED_A },
};
const purge = (proof: NexusDeviceSplitPurgeProof = PROOF): NexusDeviceSplitEvent => ({
  type: 'purge',
  at: at(10_000),
  proof,
});

function prepared(): NexusDeviceSplitRecord {
  const result = prepareNexusDeviceSplit(prepareInput());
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

/** Apply events, keeping the record on a refusal (a replay may refuse). */
function replay(
  record: NexusDeviceSplitRecord,
  events: readonly NexusDeviceSplitEvent[],
): NexusDeviceSplitRecord {
  return events.reduce((r, e) => applyNexusDeviceSplitEvent(r, e).record ?? r, record);
}

/** The shortest accepted event sequence into each state. */
const PATHS: Readonly<Record<NexusDeviceSplitState, readonly NexusDeviceSplitEvent[]>> = {
  prepared: [],
  sent: [send(1)],
  'session-expired': [send(1), expire(1)],
  issued: [send(1), issued(1)],
  verified: [send(1), issued(1), verify()],
  installed: [send(1), issued(1), verify(), install()],
  purged: [send(1), issued(1), verify(), install(), purge()],
  refused: [send(1), refused409(1)],
};

function inState(state: NexusDeviceSplitState): NexusDeviceSplitRecord {
  const record = run(prepared(), PATHS[state]);
  expect(record.state).toBe(state);
  return record;
}

/** Every event shape the model knows, valid and not, plus garbage. */
function everyEvent(): NexusDeviceSplitEvent[] {
  const SESSION_2 = at(2_000 + LIMIT);
  return [
    send(1),
    send(2),
    send(3),
    send(0),
    send(1, at(500)),
    send(2, SESSION_2, 3_000 + LIMIT),
    send(2, SESSION_1, 5_000 + LIMIT),
    send(2, 'not-a-time'),
    issued(1),
    issued(2),
    issued(1, NEW_CRED_B, NEW_TOKEN_B),
    {
      type: 'response',
      sendNumber: 1,
      at: at(6_000),
      outcome: {
        kind: 'issued',
        deviceId: OLD_ID,
        credential: credential(NEW_CRED_A, NEW_TOKEN_A),
      },
    },
    lost(1),
    lost(2),
    refused409(1),
    refused409(2),
    {
      type: 'response',
      sendNumber: 1,
      at: at(6_000),
      outcome: { kind: 'refused', status: 403, reason: 'device-limit' },
    },
    { type: 'response', sendNumber: 1, at: at(6_000), outcome: { kind: 'session-rejected' } },
    expire(1),
    expire(2),
    expire(1, 2_000),
    verify(),
    verify(NEW_CRED_B),
    { type: 'verify', at: at(8_000), outcome: { kind: 'unknown' } },
    { type: 'verify', at: at(8_000), outcome: { kind: 'rejected' } },
    {
      type: 'verify',
      at: at(8_000),
      outcome: { kind: 'confirmed', userId: USER2, deviceId: NEW_ID, credentialId: NEW_CRED_A },
    },
    {
      type: 'verify',
      at: at(8_000),
      outcome: { kind: 'confirmed', userId: USER, deviceId: OLD_ID, credentialId: OLD_CRED },
    },
    install(),
    install(null),
    install(copiedEntry({ deviceId: NEW_ID })),
    install(
      copiedEntry({
        pendingRevoke: {
          credentials: [{ credentialId: OLD_CRED, token: OLD_TOKEN }],
          requestedAt: at(0),
        },
      }),
    ),
    purge(),
    purge({ ...PROOF, otherHolder: { ...PROOF.otherHolder, state: 'revoked' } }),
    purge({ ...PROOF, expected: { oldDeviceId: NEW_ID, oldCredentialId: OLD_CRED } }),
    // Not events of this model: there is no way back to the copied identity.
    { type: 'rollback', at: at(1) } as never,
    { type: 'abort' } as never,
    { type: 'restore-copied-identity', at: at(1) } as never,
    {} as never,
  ];
}

const RANK: Readonly<Record<NexusDeviceSplitState, number>> = {
  prepared: 0,
  sent: 1,
  'session-expired': 1,
  issued: 2,
  refused: 2,
  verified: 3,
  installed: 4,
  purged: 5,
};

/** The defined edges. `sent` to `sent` is a re-send; no other state changes in place. */
const EDGES: Readonly<Record<NexusDeviceSplitState, readonly NexusDeviceSplitState[]>> = {
  prepared: ['sent'],
  sent: ['sent', 'issued', 'session-expired', 'refused'],
  'session-expired': ['sent'],
  issued: ['verified'],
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

describe('prepareNexusDeviceSplit: quarantine and the CAS precondition', () => {
  it('prepares a record for the expected copied entry and changes no entry', () => {
    const input = prepareInput();
    const before = JSON.stringify(input.devices);
    const result = prepareNexusDeviceSplit(input);
    expect(result.ok).toBe(true);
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
      newCredentialId: null,
      state: 'prepared',
      sendCount: 0,
      enrolSessionStartedAt: null,
      displacedReason: 'reenrolled',
      quarantine: 'held',
      next: 'send-enrol',
    });
    expect(view.newPublicKeys).toEqual({
      encryption: NEW_KEYS.encryption.publicKey,
      signing: NEW_KEYS.signing.publicKey,
    });
    expect(view.timestamps.preparedAt).toBe(at(0));
    expect(JSON.stringify(input.devices)).toBe(before);
    // The canonical entries are exactly the ones passed in: nothing is written before install.
    expect(nexusDeviceSplitCanonicalDevices(result.record, input.devices)).toBe(input.devices);
  });

  it('quarantines the copied entry verbatim, even when it carries redacting guards', () => {
    const entry = guardNexusDeviceSecrets(copiedEntry());
    // The guard hides secrets from JSON.stringify: a naive copy would lose them.
    expect(JSON.stringify(entry)).not.toContain(OLD_TOKEN);
    const result = prepareNexusDeviceSplit(prepareInput({ devices: devicesWith(entry) }));
    if (!result.ok) throw new Error(result.refusal.code);
    expect(exportNexusDeviceSplit(result.record).quarantined).toEqual(copiedEntry());
  });

  it('accepts a displaced credential whose reason is reenrolled, rotated or absent', () => {
    for (const revokedReason of ['reenrolled', 'rotated', null] as const) {
      const result = prepareNexusDeviceSplit(
        prepareInput({ oldCredential: { status: 'revoked', revokedReason } }),
      );
      expect(result.ok).toBe(true);
    }
  });

  const refusals: ReadonlyArray<readonly [string, Partial<NexusDeviceSplitPrepareInput>, string]> =
    [
      [
        'another old device id',
        { expected: { oldDeviceId: NEW_ID, oldCredentialId: OLD_CRED } },
        'cas-mismatch',
      ],
      [
        'another old credential id',
        { expected: { oldDeviceId: OLD_ID, oldCredentialId: NEW_CRED_A } },
        'cas-mismatch',
      ],
      ['an observed local id that differs', { observedLocalDeviceId: NEW_ID }, 'cas-mismatch'],
      ['no entry for the account', { devices: devicesWith(null) }, 'account-missing'],
      ['no entry for the origin', { origin: 'https://nowhere.test' }, 'account-missing'],
      [
        'an entry with no current credential',
        { devices: devicesWith(copiedEntry({ current: null })) },
        'cas-mismatch',
      ],
      [
        'a pending rotation',
        {
          devices: devicesWith(
            copiedEntry({
              pending: { credentialId: null, token: NEW_TOKEN_B, createdAt: at(0) },
            }),
          ),
        },
        'pending-operation',
      ],
      [
        'a pending sign-out',
        {
          devices: devicesWith(
            copiedEntry({
              pendingSignOut: {
                credentials: [{ credentialId: OLD_CRED, token: OLD_TOKEN }],
                requestedAt: at(0),
              },
            }),
          ),
        },
        'pending-operation',
      ],
      [
        'a pending revoke',
        {
          devices: devicesWith(
            copiedEntry({
              pendingRevoke: {
                credentials: [{ credentialId: OLD_CRED, token: OLD_TOKEN }],
                requestedAt: at(0),
              },
            }),
          ),
        },
        'pending-operation',
      ],
      [
        'a retired device',
        {
          devices: devicesWith(
            copiedEntry({
              retired: [
                {
                  deviceId: '0198a1b2-0000-7000-8000-0000000000d9',
                  kind: 'sign-out',
                  credentials: [{ credentialId: null, token: NEW_TOKEN_B }],
                  requestedAt: at(0),
                },
              ],
            }),
          ),
        },
        'pending-operation',
      ],
      [
        'a race candidate',
        {
          devices: devicesWith(copiedEntry({ raceCandidate: credential(NEW_CRED_B, NEW_TOKEN_B) })),
        },
        'pending-operation',
      ],
      [
        'an enrol intent',
        {
          devices: devicesWith(
            copiedEntry({
              enrolIntent: {
                deviceId: OLD_ID,
                kind: 'login',
                owner: 'd'.repeat(32),
                startedAt: at(0),
              },
            }),
          ),
        },
        'pending-operation',
      ],
      [
        'a live copied credential',
        { oldCredential: { status: 'live' } },
        'old-credential-not-displaced',
      ],
      [
        'an unknown copied credential (timeout)',
        { oldCredential: { status: 'unknown' } },
        'old-credential-not-displaced',
      ],
      [
        'a credential ended by a sign-out',
        { oldCredential: { status: 'revoked', revokedReason: 'signed-out' } },
        'old-credential-not-displaced',
      ],
      [
        'a credential ended by a revoke',
        { oldCredential: { status: 'revoked', revokedReason: 'revoked' } },
        'old-credential-not-displaced',
      ],
      ['a new id equal to the old one', { newDeviceId: OLD_ID }, 'new-identity-not-fresh'],
      ['new keys equal to the copied keys', { newKeys: OLD_KEYS }, 'new-identity-not-fresh'],
      [
        'one copied key reused',
        { newKeys: { encryption: NEW_KEYS.encryption, signing: OLD_KEYS.signing } },
        'new-identity-not-fresh',
      ],
      ['a malformed attempt id', { attemptId: 'x' }, 'invalid-input'],
      ['a malformed new device id', { newDeviceId: 'not-a-uuid' }, 'invalid-input'],
      ['a malformed time', { at: 'yesterday' }, 'invalid-input'],
    ];

  it.each(refusals)('refuses %s with no record and no change', (_name, extra, code) => {
    const input = prepareInput(extra);
    const before = JSON.stringify(input.devices);
    const result = prepareNexusDeviceSplit(input);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal.code).toBe(code);
    expect(result.refusal.state).toBeNull();
    expect(result.record).toBeNull();
    expect(JSON.stringify(input.devices)).toBe(before);
    expectNoSecret(JSON.stringify(result));
  });
});

describe('E1 for the new id: unknown outcomes, retries and refusals', () => {
  it('a timeout or unknown result stays sent, and is the identical record', () => {
    const sent = run(prepared(), [send(1)]);
    const result = applyNexusDeviceSplitEvent(sent, lost(1));
    expect(result.ok).toBe(true);
    expect(result.record).toBe(sent);
    expect(sent.state).toBe('sent');
    expect(redactNexusDeviceSplit(sent).next).toBe('await-answer-or-resend');
  });

  it('after a lost response the RETRY credential is adopted, never the first', () => {
    // Send 1 committed on the server (credential A) but its answer was lost.
    const resent = run(prepared(), [send(1), lost(1), send(2, SESSION_1, 3_000)]);
    expect(resent.sendCount).toBe(2);
    // The late answer of send 1 turns up: the retry has displaced it on the server.
    const late = applyNexusDeviceSplitEvent(resent, issued(1, NEW_CRED_A, NEW_TOKEN_A));
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.refusal.code).toBe('superseded-response');
    expect(late.record).toBe(resent);

    const adopted = run(resent, [issued(2, NEW_CRED_B, NEW_TOKEN_B)]);
    expect(adopted.state).toBe('issued');
    expect(redactNexusDeviceSplit(adopted).newCredentialId).toBe(NEW_CRED_B);
    expect(exportNexusDeviceSplit(adopted).newCredential?.token).toBe(NEW_TOKEN_B);
    expect(serializeNexusDeviceSplit(adopted)).not.toContain(NEW_TOKEN_A);

    // Once issued, the first answer still cannot replace it.
    const after = applyNexusDeviceSplitEvent(adopted, issued(1, NEW_CRED_A, NEW_TOKEN_A));
    expect(after.ok).toBe(false);
    expect(after.record).toBe(adopted);
  });

  it('a re-send keeps the same new device id and keys, and counts', () => {
    const one = run(prepared(), [send(1)]);
    const two = run(one, [send(2, SESSION_1, 3_000)]);
    expect(two.newDeviceId).toBe(NEW_ID);
    expect(exportNexusDeviceSplit(two).newKeys).toEqual(NEW_KEYS);
    expect(redactNexusDeviceSplit(two).timestamps).toMatchObject({
      firstSentAt: at(2_000),
      lastSentAt: at(3_000),
    });
    const skipped = applyNexusDeviceSplitEvent(two, send(4));
    expect(skipped.ok).toBe(false);
    if (!skipped.ok) expect(skipped.refusal.code).toBe('send-out-of-order');
  });

  it('a 409 is a definitive refusal: it never mints a second device id and stays quarantined', () => {
    const record = run(prepared(), [send(1), refused409(1)]);
    const view = redactNexusDeviceSplit(record);
    expect(view.state).toBe('refused');
    expect(view.newDeviceId).toBe(NEW_ID);
    expect(view.serverRefusal).toEqual({ status: 409, reason: 'device-keys-changed' });
    expect(view.quarantine).toBe('held');
    expect(view.next).toBe('none');
    expect(exportNexusDeviceSplit(record).quarantined).toEqual(copiedEntry());
    for (const event of everyEvent()) {
      const result = applyNexusDeviceSplitEvent(record, event);
      expect(result.record).toBe(record);
    }
  });

  it('an answer for another device id is refused', () => {
    const sent = run(prepared(), [send(1)]);
    const result = applyNexusDeviceSplitEvent(sent, {
      type: 'response',
      sendNumber: 1,
      at: at(6_000),
      outcome: {
        kind: 'issued',
        deviceId: OLD_ID,
        credential: credential(NEW_CRED_A, NEW_TOKEN_A),
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.code).toBe('device-mismatch');
    expect(result.record).toBe(sent);
  });

  it('classifies E1 failures: unknown, session-rejected or refused', () => {
    expect(classifyNexusDeviceSplitEnrolFailure(null, null)).toBe('unknown');
    expect(classifyNexusDeviceSplitEnrolFailure(500, null)).toBe('unknown');
    expect(classifyNexusDeviceSplitEnrolFailure(503, 'whatever')).toBe('unknown');
    expect(classifyNexusDeviceSplitEnrolFailure(429, null)).toBe('unknown');
    expect(classifyNexusDeviceSplitEnrolFailure(408, null)).toBe('unknown');
    expect(classifyNexusDeviceSplitEnrolFailure(403, 'session-not-fresh')).toBe('session-rejected');
    expect(classifyNexusDeviceSplitEnrolFailure(403, 'device-flow-session-required')).toBe(
      'session-rejected',
    );
    expect(classifyNexusDeviceSplitEnrolFailure(401, 'session-used')).toBe('session-rejected');
    expect(classifyNexusDeviceSplitEnrolFailure(401, 'invalid')).toBe('session-rejected');
    expect(classifyNexusDeviceSplitEnrolFailure(401, null)).toBe('session-rejected');
    expect(classifyNexusDeviceSplitEnrolFailure(409, 'device-keys-changed')).toBe('refused');
    expect(classifyNexusDeviceSplitEnrolFailure(409, 'device-revoked')).toBe('refused');
    expect(classifyNexusDeviceSplitEnrolFailure(403, 'device-limit')).toBe('refused');
    expect(classifyNexusDeviceSplitEnrolFailure(400, 'proof-invalid')).toBe('refused');
  });
});

describe('the enrol session: fifteen minutes, then only a new owner sign-in', () => {
  it('the first send needs a fresh session', () => {
    const record = prepared();
    const old = applyNexusDeviceSplitEvent(record, send(1, SESSION_1, 1_000 + LIMIT));
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.refusal.code).toBe('enrol-session-expired');
    const future = applyNexusDeviceSplitEvent(record, send(1, at(9_000), 2_000));
    expect(future.ok).toBe(false);
    if (!future.ok) expect(future.refusal.code).toBe('invalid-input');
    expect(applyNexusDeviceSplitEvent(record, send(1, SESSION_1, LIMIT + 999)).ok).toBe(true);
  });

  it('a re-send on an aged-out session is refused with no change', () => {
    const sent = run(prepared(), [send(1)]);
    const result = applyNexusDeviceSplitEvent(sent, send(2, SESSION_1, 1_000 + LIMIT));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.code).toBe('enrol-session-expired');
    expect(result.record).toBe(sent);
  });

  it('expires only at the limit; then neither a re-send nor adopting an answer is allowed', () => {
    const sent = run(prepared(), [send(1)]);
    const early = applyNexusDeviceSplitEvent(sent, expire(1, LIMIT + 999));
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.refusal.code).toBe('enrol-session-still-fresh');

    const expired = run(sent, [expire(1)]);
    expect(expired.state).toBe('session-expired');
    expect(redactNexusDeviceSplit(expired).next).toBe('owner-sign-in');

    const resend = applyNexusDeviceSplitEvent(expired, send(2, SESSION_1, 2_000 + LIMIT));
    expect(resend.ok).toBe(false);
    if (!resend.ok) expect(resend.refusal.code).toBe('enrol-session-not-newer');
    const adopt = applyNexusDeviceSplitEvent(expired, issued(1));
    expect(adopt.ok).toBe(false);
    if (!adopt.ok) expect(adopt.refusal.code).toBe('enrol-session-expired');
    expect(resend.record).toBe(expired);
    expect(adopt.record).toBe(expired);
  });

  it('a server session rejection also lands in session-expired', () => {
    const record = run(prepared(), [
      send(1),
      { type: 'response', sendNumber: 1, at: at(6_000), outcome: { kind: 'session-rejected' } },
    ]);
    expect(record.state).toBe('session-expired');
    expect(redactNexusDeviceSplit(record).timestamps.sessionExpiredAt).toBe(at(6_000));
  });

  it('a new owner sign-in re-enters sent with the SAME new device id and keys', () => {
    const expired = run(prepared(), [send(1), expire(1)]);
    const session2 = at(60_000 + LIMIT);
    const stale = applyNexusDeviceSplitEvent(expired, send(2, session2, 60_000 + 2 * LIMIT));
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.refusal.code).toBe('enrol-session-expired');

    const again = run(expired, [send(2, session2, 61_000 + LIMIT)]);
    expect(again.state).toBe('sent');
    expect(again.sendCount).toBe(2);
    expect(again.newDeviceId).toBe(NEW_ID);
    expect(exportNexusDeviceSplit(again).newKeys).toEqual(NEW_KEYS);
    expect(redactNexusDeviceSplit(again).enrolSessionStartedAt).toBe(session2);

    const done = run(again, [issued(2, NEW_CRED_B, NEW_TOKEN_B)]);
    expect(redactNexusDeviceSplit(done).newCredentialId).toBe(NEW_CRED_B);
  });
});

describe('verify, install and purge', () => {
  it('verifies only the issued credential on the new device of the same account', () => {
    const record = inState('issued');
    const mismatches: NexusDeviceSplitEvent[] = [
      verify(NEW_CRED_B),
      {
        type: 'verify',
        at: at(8_000),
        outcome: { kind: 'confirmed', userId: USER2, deviceId: NEW_ID, credentialId: NEW_CRED_A },
      },
      {
        type: 'verify',
        at: at(8_000),
        outcome: { kind: 'confirmed', userId: USER, deviceId: OLD_ID, credentialId: NEW_CRED_A },
      },
    ];
    for (const event of mismatches) {
      const result = applyNexusDeviceSplitEvent(record, event);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.refusal.code).toBe('verification-mismatch');
      expect(result.record).toBe(record);
    }
    const unknown = applyNexusDeviceSplitEvent(record, {
      type: 'verify',
      at: at(8_000),
      outcome: { kind: 'unknown' },
    });
    expect(unknown.ok).toBe(true);
    expect(unknown.record).toBe(record);
    const rejected = applyNexusDeviceSplitEvent(record, {
      type: 'verify',
      at: at(8_000),
      outcome: { kind: 'rejected' },
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.refusal.code).toBe('issued-credential-rejected');
    expect(run(record, [verify()]).state).toBe('verified');
  });

  it('install is a CAS on the canonical entry: a changed or busy entry refuses with no change', () => {
    const record = inState('verified');
    const cases: ReadonlyArray<readonly [NexusDeviceEntry | null, string]> = [
      [null, 'account-missing'],
      [copiedEntry({ deviceId: NEW_ID }), 'cas-mismatch'],
      [copiedEntry({ current: null }), 'cas-mismatch'],
      [copiedEntry({ current: { ...credential(NEW_CRED_B, NEW_TOKEN_B) } }), 'cas-mismatch'],
      [
        copiedEntry({
          pendingSignOut: {
            credentials: [{ credentialId: OLD_CRED, token: OLD_TOKEN }],
            requestedAt: at(0),
          },
        }),
        'pending-operation',
      ],
      [copiedEntry({ raceCandidate: credential(NEW_CRED_B, NEW_TOKEN_B) }), 'pending-operation'],
    ];
    for (const [canonical, code] of cases) {
      const result = applyNexusDeviceSplitEvent(record, install(canonical));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.refusal.code).toBe(code);
      expect(result.record).toBe(record);
    }
  });

  it('the installed entry is the new identity alone: no retired slot, nothing of the old device', () => {
    const devices = devicesWith();
    const record = inState('installed');
    const after = nexusDeviceSplitCanonicalDevices(record, devices);
    const entry = after[API]?.[USER];
    expect(entry).toEqual({
      deviceId: NEW_ID,
      createdAt: at(0),
      keys: NEW_KEYS,
      current: credential(NEW_CRED_A, NEW_TOKEN_A),
      pending: null,
      pendingSignOut: null,
      pendingRevoke: null,
    });
    const text = JSON.stringify(entry);
    expect(text).not.toContain(OLD_ID);
    expect(text).not.toContain(OLD_CRED);
    expectNoSecret(text, OLD_SECRETS);
    expect(entry && 'retired' in entry).toBe(false);
    expect(redactNexusDeviceSplit(record).next).toBe('purge-when-proven');
    // The copy is still quarantined after install.
    expect(exportNexusDeviceSplit(record).quarantined).toEqual(copiedEntry());
  });

  it('the device store accepts the installed entry as written', async () => {
    const base = mkdtempSync(join(tmpdir(), 'nexus-split-'));
    try {
      const home = join(base, 'cleo-home');
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const store = new NexusDeviceStore(join(home, 'nexus-device.json'), { cleoHome: home });
      // Real key shapes: the store validates them.
      const keys: NexusDeviceKeys = {
        encryption: { publicKey: `${'A'.repeat(43)}=`, privateKey: `${'B'.repeat(43)}=` },
        signing: { publicKey: `${'C'.repeat(43)}=`, privateKey: `${'D'.repeat(43)}=` },
      };
      const token = `cnx_d1_${'t'.repeat(43)}`;
      const start = prepareNexusDeviceSplit(prepareInput({ newKeys: keys }));
      if (!start.ok) throw new Error(start.refusal.code);
      const record = run(start.record, [
        send(1),
        issued(1, NEW_CRED_A, token),
        verify(),
        install(),
      ]);
      const entry = nexusDeviceSplitCanonicalDevices(record, devicesWith())[API]?.[USER];
      if (!entry) throw new Error('no installed entry');
      await store.update((tx) => tx.set(API, USER, entry));
      const read = await store.get(API, USER);
      expect(read?.deviceId).toBe(NEW_ID);
      expect(read?.currentBearer()).toBe(token);
      expect(read?.unseal().retired ?? []).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('purge needs the caller assertion and proof that the other holder has its own credential', () => {
    const record = inState('installed');
    const bad: NexusDeviceSplitPurgeProof[] = [
      { ...PROOF, assertion: 'yes' as never },
      { ...PROOF, expected: { oldDeviceId: NEW_ID, oldCredentialId: OLD_CRED } },
      { ...PROOF, expected: { oldDeviceId: OLD_ID, oldCredentialId: NEW_CRED_A } },
      { ...PROOF, otherHolder: { ...PROOF.otherHolder, deviceId: NEW_ID } },
      { ...PROOF, otherHolder: { ...PROOF.otherHolder, state: 'revoked' } },
      // Signed in no later than the copied credential was issued: that IS the copied credential.
      { ...PROOF, otherHolder: { ...PROOF.otherHolder, signedInAt: at(-3_600_000) } },
      { ...PROOF, otherHolder: { ...PROOF.otherHolder, signedInAt: at(-7_200_000) } },
      { ...PROOF, otherHolder: { ...PROOF.otherHolder, signedInAt: 'recently' } },
      { ...PROOF, ownCredentialLive: { deviceId: OLD_ID, credentialId: NEW_CRED_A } },
      { ...PROOF, ownCredentialLive: { deviceId: NEW_ID, credentialId: OLD_CRED } },
    ];
    for (const proof of bad) {
      const result = applyNexusDeviceSplitEvent(record, purge(proof));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(['proof-insufficient', 'cas-mismatch']).toContain(result.refusal.code);
      }
      expect(result.record).toBe(record);
    }
  });

  it('purge destroys the quarantined copy and sends nothing', () => {
    const installed = inState('installed');
    expect(serializeNexusDeviceSplit(installed)).toContain(OLD_TOKEN);
    const result = applyNexusDeviceSplitEvent(installed, purge());
    if (!result.ok) throw new Error(result.refusal.code);
    const purged = result.record;
    expect(purged.state).toBe('purged');
    const plain = exportNexusDeviceSplit(purged);
    expect(plain.quarantined).toBeNull();
    expectNoSecret(serializeNexusDeviceSplit(purged), OLD_SECRETS);
    expect(redactNexusDeviceSplit(purged)).toMatchObject({
      quarantine: 'destroyed',
      next: 'none',
      oldDeviceId: OLD_ID,
    });
    expect(nexusDeviceSplitOldDeviceRequests(purged)).toEqual([]);
    // The new identity is untouched by the purge.
    expect(plain.newCredential?.token).toBe(NEW_TOKEN_A);
    expect(plain.newKeys).toEqual(NEW_KEYS);
    // Purging is not available before install.
    for (const state of ['prepared', 'sent', 'session-expired', 'issued', 'verified'] as const) {
      const early = applyNexusDeviceSplitEvent(inState(state), purge());
      expect(early.ok).toBe(false);
      if (!early.ok) expect(early.refusal.code).toBe('state-forbids');
    }
  });
});

describe('properties over every state and every event', () => {
  it('reaches every state, and the state list is complete', () => {
    expect(Object.keys(PATHS).sort()).toEqual([...NEXUS_DEVICE_SPLIT_STATES].sort());
    for (const state of NEXUS_DEVICE_SPLIT_STATES) inState(state);
  });

  it('state x event: the defined next state or a typed refusal, never a throw, never a regression', () => {
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      for (const event of everyEvent()) {
        const record = inState(state);
        const before = serializeNexusDeviceSplit(record);
        let result: NexusDeviceSplitResult;
        try {
          result = applyNexusDeviceSplitEvent(record, event);
        } catch (err) {
          throw new Error(`${state} x ${JSON.stringify(event)} threw: ${String(err)}`);
        }
        const label = `${state} x ${JSON.stringify(event).slice(0, 80)}`;
        // The input record is never mutated.
        expect(serializeNexusDeviceSplit(record), label).toBe(before);
        if (!result.ok) {
          expect(NEXUS_DEVICE_SPLIT_REFUSAL_CODES, label).toContain(result.refusal.code);
          expect(result.refusal.state, label).toBe(state);
          expect(result.record, label).toBe(record);
          expectNoSecret(JSON.stringify(result.refusal));
          continue;
        }
        const next = result.record;
        if (!result.changed) {
          expect(next, label).toBe(record);
          continue;
        }
        expect(EDGES[state], label).toContain(next.state);
        expect(RANK[next.state], label).toBeGreaterThanOrEqual(RANK[state]);
        expect(next.state, label).not.toBe('prepared');
        expect(next.sendCount, label).toBeGreaterThanOrEqual(record.sendCount);
        const a = exportNexusDeviceSplit(record);
        const b = exportNexusDeviceSplit(next);
        // One attempt, one new device id, one key set, one copied identity: for good.
        expect(b.newDeviceId, label).toBe(NEW_ID);
        expect(b.newKeys, label).toEqual(a.newKeys);
        expect(b.attemptId, label).toBe(a.attemptId);
        expect(b.oldDeviceId, label).toBe(OLD_ID);
        expect(b.oldCredentialId, label).toBe(OLD_CRED);
        expect(b.timestamps.preparedAt, label).toBe(a.timestamps.preparedAt);
        expectNoSecret(JSON.stringify(result));
      }
    }
  });

  it('every accepted transition is idempotent: repeating it returns the identical record', () => {
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      for (const event of everyEvent()) {
        const first = applyNexusDeviceSplitEvent(inState(state), event);
        if (!first.ok) continue;
        const again = applyNexusDeviceSplitEvent(first.record, event);
        expect(again.ok).toBe(true);
        expect(again.record).toBe(first.record);
        if (again.ok) expect(again.changed).toBe(false);
        expect(serializeNexusDeviceSplit(again.record ?? first.record)).toBe(
          serializeNexusDeviceSplit(first.record),
        );
      }
    }
  });

  it('preparing twice from the same input gives byte-identical records', () => {
    const a = prepareNexusDeviceSplit(prepareInput());
    const b = prepareNexusDeviceSplit(prepareInput());
    if (!a.ok || !b.ok) throw new Error('prepare refused');
    expect(serializeNexusDeviceSplit(a.record)).toBe(serializeNexusDeviceSplit(b.record));
  });

  it('replaying any prefix of a valid event sequence twice yields the same record', () => {
    const session2 = at(60_000 + LIMIT);
    const sequence: NexusDeviceSplitEvent[] = [
      send(1),
      lost(1),
      send(2, SESSION_1, 3_000),
      lost(2),
      expire(2),
      send(3, session2, 61_000 + LIMIT),
      issued(3, NEW_CRED_B, NEW_TOKEN_B),
      verify(NEW_CRED_B),
      install(),
      purge({ ...PROOF, ownCredentialLive: { deviceId: NEW_ID, credentialId: NEW_CRED_B } }),
    ];
    // The whole sequence is valid.
    expect(run(prepared(), sequence).state).toBe('purged');
    for (let length = 0; length <= sequence.length; length += 1) {
      const prefix = sequence.slice(0, length);
      const once = run(prepared(), prefix);
      const twice = replay(once, prefix);
      expect(twice).toBe(once);
      expect(serializeNexusDeviceSplit(twice)).toBe(serializeNexusDeviceSplit(once));
      // And from scratch, event by event doubled.
      const doubled = replay(
        prepared(),
        prefix.flatMap((e) => [e, e]),
      );
      expect(serializeNexusDeviceSplit(doubled)).toBe(serializeNexusDeviceSplit(once));
    }
  });

  it('there is no transition back to the copied identity, from any state', () => {
    const devices = devicesWith();
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      const record = inState(state);
      const wasInstalled = RANK[state] >= RANK.installed && state !== 'refused';
      for (const event of everyEvent()) {
        const next = applyNexusDeviceSplitEvent(record, event).record ?? record;
        const canonical = nexusDeviceSplitCanonicalDevices(next, devices);
        const slot = canonical[API]?.[USER];
        if (wasInstalled) {
          // Once installed, the canonical slot never names the copied device again.
          expect(slot?.deviceId).toBe(NEW_ID);
          expect(JSON.stringify(slot)).not.toContain(OLD_ID);
        } else if (next.state === 'installed') {
          expect(slot?.deviceId).toBe(NEW_ID);
        } else {
          // Before install the model writes nothing: the very same entries come back.
          expect(canonical).toBe(devices);
        }
        expect(next.newDeviceId).not.toBe(OLD_ID);
      }
    }
  });

  it('the requests to send for the old device are empty in EVERY state', () => {
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      const record = inState(state);
      expect(nexusDeviceSplitOldDeviceRequests(record)).toEqual([]);
      for (const event of everyEvent()) {
        const next = applyNexusDeviceSplitEvent(record, event).record ?? record;
        expect(nexusDeviceSplitOldDeviceRequests(next)).toEqual([]);
      }
    }
    // Including the records reached through a lost answer and a new sign-in.
    const long = run(prepared(), [send(1), lost(1), send(2, SESSION_1, 3_000), expire(2)]);
    expect(nexusDeviceSplitOldDeviceRequests(long)).toEqual([]);
  });

  it('an unrelated account entry passed alongside comes back byte-identical', () => {
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      const devices = devicesWith();
      const sameOrigin = devices[API]?.[USER2];
      const otherOrigin = devices[OTHER_API];
      const before = { a: JSON.stringify(sameOrigin), b: JSON.stringify(otherOrigin) };
      const whole = JSON.stringify(devices);
      const out = nexusDeviceSplitCanonicalDevices(inState(state), devices);
      expect(out[API]?.[USER2]).toBe(sameOrigin);
      expect(out[OTHER_API]).toBe(otherOrigin);
      expect(JSON.stringify(out[API]?.[USER2])).toBe(before.a);
      expect(JSON.stringify(out[OTHER_API])).toBe(before.b);
      // The input is never edited in place.
      expect(JSON.stringify(devices)).toBe(whole);
      expect(Object.keys(out).sort()).toEqual(Object.keys(devices).sort());
    }
  });
});

describe('secrets never reach a diagnostic surface', () => {
  it('toJSON, toString, inspect, spread and the redacted view hold no secret in any state', () => {
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      const record = inState(state);
      expectNoSecret(surfaces(record));
      // The view still names the attempt, so it is useful.
      expect(JSON.stringify(record)).toContain(ATTEMPT);
      expect(JSON.parse(JSON.stringify(record))).toEqual(redactNexusDeviceSplit(record));
      expect(String(record)).toContain(state);
    }
  });

  it('the canary test has teeth: the explicit export does hold the secrets', () => {
    const text = serializeNexusDeviceSplit(inState('installed'));
    for (const secret of [...OLD_SECRETS, ...NEW_KEY_SECRETS, NEW_TOKEN_A]) {
      expect(text).toContain(secret);
    }
  });

  it('no refusal, thrown or returned, quotes a secret', () => {
    const texts: string[] = [];
    const hostile = prepareNexusDeviceSplit(
      prepareInput({ attemptId: OLD_TOKEN, newDeviceId: NEW_ENC_PRIV }),
    );
    texts.push(JSON.stringify(hostile));
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      for (const event of everyEvent()) {
        const result = applyNexusDeviceSplitEvent(inState(state), event);
        texts.push(JSON.stringify(result), inspect(result, { depth: 12 }));
        if (!result.ok) texts.push(result.refusal.message);
      }
    }
    const bad = restoreNexusDeviceSplit({
      ...exportNexusDeviceSplit(inState('issued')),
      state: 'verified',
    });
    texts.push(JSON.stringify(bad), inspect(bad, { depth: 12 }));
    expectNoSecret(texts.join('\n'));
  });
});

describe('export and restore (the explicit path a later stage seals to disk)', () => {
  it('round-trips byte-identically in every state', () => {
    for (const state of NEXUS_DEVICE_SPLIT_STATES) {
      const record = inState(state);
      const restored = restoreNexusDeviceSplit(exportNexusDeviceSplit(record));
      if (!restored.ok) throw new Error(`${state}: ${restored.refusal.code}`);
      expect(serializeNexusDeviceSplit(restored.record)).toBe(serializeNexusDeviceSplit(record));
      expect(restored.record.state).toBe(state);
    }
  });

  it('an export is a copy: editing it does not change the record', () => {
    const record = inState('issued');
    const before = serializeNexusDeviceSplit(record);
    const plain = exportNexusDeviceSplit(record);
    (plain.newKeys.signing as { privateKey: string }).privateKey = 'edited';
    (plain as { state: string }).state = 'purged';
    expect(serializeNexusDeviceSplit(record)).toBe(before);
  });

  it('refuses a plain record whose fields contradict its state', () => {
    const issuedPlain = exportNexusDeviceSplit(inState('issued'));
    const cases = [
      { ...issuedPlain, newCredential: null },
      { ...issuedPlain, state: 'prepared' as const },
      { ...issuedPlain, quarantined: null },
      { ...issuedPlain, newDeviceId: OLD_ID },
      { ...issuedPlain, sendCount: 0 },
      { ...issuedPlain, state: 'elsewhere' as never },
      { ...exportNexusDeviceSplit(inState('purged')), quarantined: copiedEntry() },
    ];
    for (const plain of cases) {
      const result = restoreNexusDeviceSplit(plain);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.refusal.code).toBe('invalid-input');
    }
  });
});

describe('planNexusDeviceSplit: a dry run', () => {
  it('describes what would be done, with no secret and no request for the old device', () => {
    const input = prepareInput();
    const before = JSON.stringify(input.devices);
    const plan = planNexusDeviceSplit(input);
    expect(plan.feasible).toBe(true);
    expect(plan.refusal).toBeNull();
    expect(plan).toMatchObject({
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
      'verify',
      'install',
      'purge',
    ]);
    const requests = plan.steps.filter((s) => s.request !== null);
    expect(requests.map((s) => s.request)).toEqual(['POST /v1/devices/enroll', 'GET /v1/whoami']);
    expect(requests.every((s) => s.deviceId === NEW_ID)).toBe(true);
    expect(plan.never.length).toBeGreaterThan(0);
    expectNoSecret(JSON.stringify(plan));
    expect(JSON.stringify(input.devices)).toBe(before);
  });

  it('an infeasible plan carries the same refusal prepare would give, and no steps', () => {
    const input = prepareInput({ oldCredential: { status: 'live' } });
    const plan = planNexusDeviceSplit(input);
    const prepare = prepareNexusDeviceSplit(input);
    expect(plan.feasible).toBe(false);
    expect(plan.steps).toEqual([]);
    expect(plan.oldDeviceRequests).toEqual([]);
    expect(plan.newDeviceId).toBeNull();
    expect(prepare.ok).toBe(false);
    if (!prepare.ok) expect(plan.refusal).toEqual(prepare.refusal);
  });
});
