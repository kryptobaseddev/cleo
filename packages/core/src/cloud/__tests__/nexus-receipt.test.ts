/**
 * The local receipt of the last Cleo Nexus answer (T16860) and how the
 * Launchpad status reads it. Fixtures only: no live call, temporary homes.
 *
 * @task T16860
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readOnboardingStatus } from '../../onboarding/status.js';
import { generateEd25519, generateX25519 } from '../crypto.js';
import type { FetchLike } from '../http.js';
import { getNexusAccountStatus } from '../nexus-auth.js';
import { listNexusCloudDevices, nexusCloudWhoami } from '../nexus-cloud.js';
import { FileNexusTokenStore } from '../nexus-credentials.js';
import { applyEnrolment, NexusDeviceEnrolment, NexusDeviceStore } from '../nexus-device.js';
import { logoutNexusDevice } from '../nexus-logout.js';
import { NEXUS_RECEIPT_FILE, readNexusReceipts, recordNexusAnswer } from '../nexus-receipt.js';

const API = 'https://api.nexus.test';
const USER = '0198a1b2-0000-7000-8000-0000000000aa';
const DEVICE = '0198a1b2-0000-7000-8000-0000000000d1';
const CREDENTIAL = '0198a1b2-0000-7000-8000-0000000000c1';
const SERVER_TIME = '2027-01-01T12:00:00.000Z';
const NOW = new Date('2027-01-01T13:00:00.000Z');

let base: string;
let home: string;
let devices: NexusDeviceStore;
let sessions: FileNexusTokenStore;
let token: string;
let signingKey: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'nexus-receipt-'));
  home = join(base, 'cleo');
  mkdirSync(home, { mode: 0o700 });
  vi.stubEnv('HOME', base);
  vi.stubEnv('CLEO_HOME', home);
  vi.stubEnv('CLEO_NEXUS_DEVICE', '1');
  devices = new NexusDeviceStore(join(home, 'nexus-device.json'), { cleoHome: home });
  sessions = new FileNexusTokenStore(join(home, 'nexus-credentials.json'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(base, { recursive: true, force: true });
});

/** Store a device credential, as a sign-in leaves it. */
async function signIn(credentialId = CREDENTIAL): Promise<void> {
  token = `cnx_d1_${randomBytes(32).toString('base64url')}`;
  const pair = (k: { publicKey: Buffer; privateKey: Buffer }) => ({
    publicKey: k.publicKey.toString('base64'),
    privateKey: k.privateKey.toString('base64'),
  });
  const keys = { encryption: pair(generateX25519()), signing: pair(generateEd25519()) };
  await devices.update((tx) => {
    const entry = tx.get(API, USER);
    signingKey = entry?.keys?.signing.publicKey ?? keys.signing.publicKey;
    tx.set(
      API,
      USER,
      applyEnrolment(
        entry,
        new NexusDeviceEnrolment({
          deviceId: DEVICE,
          keys: entry?.keys ?? keys,
          credential: {
            credentialId,
            token,
            profile: 'device',
            scopes: ['account:read', 'devices:read'],
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        }),
      ),
    );
  });
}

const ok = (data: object): Response => Response.json({ success: true, data });
const refuse = (status: number, details?: object): Response =>
  Response.json(
    {
      success: false,
      error: { code: 'E_UNAUTHENTICATED', message: 'sign in required', requestId: 'r', details },
    },
    { status },
  );

/** `GET /v1/whoami` as cleo-nexus sends it (routes/whoami.ts, services/device-view.ts). */
const whoami = (device: object = {}, user = USER): object => ({
  serverTime: SERVER_TIME,
  user: { id: user, email: 'person@example.test', name: null },
  organizations: [],
  credential: { kind: 'device', credentialId: CREDENTIAL, profile: 'device', scopes: [] },
  device: {
    deviceId: DEVICE,
    name: 'laptop',
    state: 'active',
    signingPublicKey: signingKey,
    certificateKeyVersion: 3,
    ...device,
  },
});

const answering =
  (response: () => Response): FetchLike =>
  async () =>
    response();
const ask = (response: () => Response) =>
  nexusCloudWhoami({
    apiUrl: API,
    fetch: answering(response),
    deviceStore: devices,
    store: sessions,
    userId: USER,
  });
const status = () =>
  readOnboardingStatus({ context: 'terminal', cleoHome: home, homeDir: base, now: NOW });
const receipt = () => readNexusReceipts(home).find((r) => r.origin === API);

describe('receipt of an accepted sign-in', () => {
  it('keeps what the server answered, without a secret, and status shows it with its age', async () => {
    await signIn();
    expect(await status()).toMatchObject({ account: 'unknown', accountReason: 'no_receipt' });
    await ask(() => ok(whoami()));

    expect(receipt()).toEqual({
      origin: API,
      order: 1,
      checkedAt: SERVER_TIME,
      credential: CREDENTIAL,
      userId: USER,
      deviceState: 'active',
      deviceId: DEVICE,
      signingPublicKey: signingKey,
      keyGeneration: 3,
      refusal: null,
    });
    const file = join(home, NEXUS_RECEIPT_FILE);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(token);
    expect(text).not.toContain('cnx_');
    expect(text).not.toContain('person@example.test');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const before = readdirSync(home).map((f) => [f, statSync(join(home, f)).mtimeMs]);
    expect(await status()).toMatchObject({
      account: 'signed_in',
      deviceRegistration: 'valid',
      accountReason: 'receipt',
      accountReceipt: {
        checkedAt: SERVER_TIME,
        ageSeconds: 3600,
        schema: 1,
        keyGeneration: 3,
        refusal: null,
      },
      next: null,
    });
    expect(readdirSync(home).map((f) => [f, statSync(join(home, f)).mtimeMs])).toEqual(before);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('leaves unknown what the server did not say', async () => {
    await signIn();
    await ask(() => ok(whoami({ certificateKeyVersion: null, state: 'some-new-state' })));
    expect(await status()).toMatchObject({
      account: 'signed_in',
      deviceRegistration: 'unknown',
      accountReceipt: { keyGeneration: null },
    });
  });

  it('is also written by cleo status, for a device and for a session', async () => {
    await signIn();
    await getNexusAccountStatus({
      deviceStore: devices,
      store: sessions,
      fetch: answering(() => ok(whoami())),
    });
    expect(await status()).toMatchObject({ account: 'signed_in', deviceRegistration: 'valid' });

    rmSync(join(home, 'nexus-device.json'));
    await sessions.put(API, {
      token: 'session-token',
      tokenType: 'Bearer',
      expiresAt: null,
      user: { id: USER, email: 'person@example.test' },
      organization: null,
    });
    expect((await status()).account).toBe('unknown');
    const me = { user: { id: USER, email: 'person@example.test' }, organizations: [] };
    await getNexusAccountStatus({
      deviceStore: devices,
      store: sessions,
      fetch: answering(() => ok(me)),
    });
    expect(await status()).toMatchObject({ account: 'signed_in', deviceRegistration: 'unknown' });
  });
});

describe('receipt of a refusal', () => {
  it.each([
    [{ reason: 'credential-expired' }, 'expired', 'unknown', 'sign_in_again'],
    [{ reason: 'device-signed-out' }, 'expired', 'missing', 'sign_in_again'],
    [{ reason: 'device-revoked' }, 'expired', 'missing', 'sign_in_again'],
    [{ reason: 'credential-revoked', revokedReason: 'reenrolled' }, 'expired', 'copied', undefined],
    [{ reason: 'credential-revoked', revokedReason: 'rotated' }, 'expired', 'unknown', undefined],
    [{ reason: 'account-disabled' }, 'unknown', 'unknown', undefined],
    [{ reason: 'constructor' }, 'unknown', 'unknown', undefined],
  ])('%o', async (details, account, deviceRegistration, next) => {
    await signIn();
    await ask(() => ok(whoami()));
    await expect(ask(() => refuse(401, details))).rejects.toThrow();
    const s = await status();
    expect(s).toMatchObject({ account, deviceRegistration, accountReason: 'receipt' });
    expect(s.accountReceipt?.refusal).toBe(
      'revokedReason' in details ? details.revokedReason : details.reason,
    );
    expect(s.next?.id).toBe(next);
  });

  it('is kept from any cloud read, not only from the account check', async () => {
    await signIn();
    await expect(
      listNexusCloudDevices({
        apiUrl: API,
        fetch: answering(() => refuse(401, { reason: 'device-revoked' })),
        deviceStore: devices,
        store: sessions,
        userId: USER,
      }),
    ).rejects.toThrow();
    expect(receipt()?.refusal).toBe('device-revoked');
  });

  it.each([
    ['offline', () => Promise.reject(new Error('offline'))],
    ['a server error', () => refuse(503)],
    ['a 401 without a reason', () => refuse(401)],
    ['a missing permission', () => refuse(403, { reason: 'insufficient-scope' })],
  ])('%s changes no receipt', async (_name, response) => {
    await signIn();
    await ask(() => ok(whoami()));
    const before = receipt();
    await expect(
      nexusCloudWhoami({
        apiUrl: API,
        fetch: async () => response(),
        deviceStore: devices,
        store: sessions,
        userId: USER,
      }),
    ).rejects.toThrow();
    expect(receipt()).toEqual(before);
    expect((await status()).account).toBe('signed_in');
  });
});

describe('receipt of another sign-in', () => {
  it('does not count after a new sign-in, and a late answer does not replace the newer one', async () => {
    await signIn();
    const old = await devices.get(API, USER);
    await ask(() => ok(whoami()));
    await signIn('0198a1b2-0000-7000-8000-0000000000c2');
    expect(await status()).toMatchObject({ account: 'unknown', accountReason: 'no_receipt' });

    await ask(() => ok(whoami()));
    const newer = receipt();
    if (old) await recordNexusAnswer({ store: devices, device: old }, 99, whoami());
    expect(receipt()).toEqual(newer);
  });

  it.each([
    ['another account', () => whoami({}, '0198a1b2-0000-7000-8000-0000000000ab')],
    ['another key', () => whoami({ signingPublicKey: 'another-key' })],
    ['another device', () => whoami({ deviceId: '0198a1b2-0000-7000-8000-0000000000d2' })],
  ])('does not count for %s', async (_name, answer) => {
    await signIn();
    await ask(() => ok(answer()));
    expect(await status()).toMatchObject({
      account: 'unknown',
      deviceRegistration: 'unknown',
      accountReason: 'no_receipt',
      accountReceipt: null,
    });
  });

  it.skipIf(process.platform === 'win32')('a read-only home never fails the check', async () => {
    await signIn();
    chmodSync(home, 0o500);
    try {
      await expect(ask(() => ok(whoami()))).resolves.toMatchObject({ user: { id: USER } });
    } finally {
      chmodSync(home, 0o700);
    }
    expect(receipt()).toBeUndefined();
  });
});

describe('receipt of a sign-out', () => {
  const signOut = (response: () => Response | Promise<Response>) =>
    logoutNexusDevice({
      apiUrl: API,
      fetch: async () => response(),
      deviceStore: devices,
      store: sessions,
    });

  it('asks for the account again once the server confirmed the sign-out', async () => {
    await signIn();
    await ask(() => ok(whoami()));
    await signOut(() => ok({ deviceId: DEVICE }));
    expect(receipt()).toMatchObject({ credential: null, deviceState: 'signed-out' });
    expect(await status()).toMatchObject({
      account: 'none',
      deviceRegistration: 'missing',
      accountReason: 'receipt',
      accountReceipt: { refusal: null },
      credentialStoredAt: null,
      next: { id: 'account' },
    });
    // A new sign-in on the same device is not hidden by the old sign-out.
    await signIn('0198a1b2-0000-7000-8000-0000000000c2');
    expect(await status()).toMatchObject({ account: 'unknown', next: null });
  });

  it('asks again too when the server refused every credential, without claiming a sign-out', async () => {
    await signIn();
    await signOut(() => refuse(401, { reason: 'credential-expired' }));
    expect(await status()).toMatchObject({
      account: 'none',
      deviceRegistration: 'unknown',
      next: { id: 'account' },
    });
  });

  it('stays unknown while the sign-out is not confirmed', async () => {
    await signIn();
    await signOut(() => Promise.reject(new Error('offline')));
    expect(receipt()).toBeUndefined();
    expect(await status()).toMatchObject({ account: 'unknown', next: null });
  });
});

describe('several requests and several accounts', () => {
  const OTHER = '0198a1b2-0000-7000-8000-0000000000ab';
  /** Ask with an answer that arrives only when the returned function is called. */
  const slow = (response: () => Response) => {
    let release = (): void => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let started = (): void => {};
    const sent = new Promise<void>((done) => {
      started = done;
    });
    const result = nexusCloudWhoami({
      apiUrl: API,
      fetch: async () => {
        started();
        await gate;
        return response();
      },
      deviceStore: devices,
      store: sessions,
      userId: USER,
    }).catch(() => null);
    return {
      sent,
      answer: async (): Promise<void> => {
        release();
        await result;
      },
    };
  };
  const signSessionIn = (apiUrl: string, userId: string) =>
    sessions.put(apiUrl, {
      token: `session-${userId}`,
      tokenType: 'Bearer',
      expiresAt: null,
      user: { id: userId, email: 'person@example.test' },
      organization: null,
    });

  it('loses no receipt when several are written at once', async () => {
    const origins = Array.from({ length: 6 }, (_, i) => `https://api${i}.nexus.test`);
    for (const origin of origins) await signSessionIn(origin, USER);
    const me = { user: { id: USER, email: 'person@example.test' }, organizations: [] };
    await getNexusAccountStatus({
      deviceStore: devices,
      store: sessions,
      fetch: answering(() => ok(me)),
    });
    const text = readFileSync(join(home, NEXUS_RECEIPT_FILE), 'utf8');
    expect(origins.filter((o) => !text.includes(o))).toEqual([]);
  });

  it('a slow older success does not replace a newer refusal; a later success does', async () => {
    await signIn();
    const older = slow(() => ok(whoami()));
    await older.sent;
    await expect(ask(() => refuse(401, { reason: 'account-disabled' }))).rejects.toThrow();
    await older.answer();
    expect((await status()).accountReceipt?.refusal).toBe('account-disabled');
    await ask(() => ok(whoami()));
    expect((await status()).account).toBe('signed_in');
  });

  it('a refusal on a plain read gives way only to a later check', async () => {
    await signIn();
    const list = (response: () => Response) =>
      listNexusCloudDevices({
        apiUrl: API,
        fetch: answering(response),
        deviceStore: devices,
        store: sessions,
        userId: USER,
      });
    await ask(() => ok(whoami()));
    await expect(list(() => refuse(401, { reason: 'account-disabled' }))).rejects.toThrow();
    expect(receipt()?.refusal).toBe('account-disabled');
    await ask(() => ok(whoami()));
    expect(receipt()?.refusal).toBeNull();
  });

  it('a slow older refusal does not replace a newer success', async () => {
    await signIn();
    const older = slow(() => refuse(401, { reason: 'account-disabled' }));
    await older.sent;
    await ask(() => ok(whoami()));
    await older.answer();
    expect((await status()).account).toBe('signed_in');
  });

  it('keeps a receipt per account and picks none of several', async () => {
    await signIn();
    await signSessionIn(API, OTHER);
    const me = { user: { id: OTHER, email: 'other@example.test' }, organizations: [] };
    await getNexusAccountStatus({
      deviceStore: devices,
      store: sessions,
      fetch: async (input) => ok(input.endsWith('/whoami') ? whoami() : me),
    });
    const text = readFileSync(join(home, NEXUS_RECEIPT_FILE), 'utf8');
    expect([USER, OTHER].filter((id) => !text.includes(id))).toEqual([]);
    expect(await status()).toMatchObject({
      account: 'unknown',
      deviceRegistration: 'unknown',
      accountReason: 'several_sign_ins',
      accountReceipt: null,
      next: null,
    });
  });
});
