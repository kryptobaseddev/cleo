/**
 * The local receipt of the last Cleo Nexus answer (T16860) and how the
 * Launchpad status reads it. Fixtures only: no live call, temporary homes.
 *
 * @task T16860
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readOnboardingStatus } from '../../onboarding/status.js';
import { generateEd25519, generateX25519 } from '../crypto.js';
import type { FetchLike } from '../http.js';
import { getNexusAccountStatus } from '../nexus-auth.js';
import { listNexusCloudDevices, nexusCloudWhoami } from '../nexus-cloud.js';
import { FileNexusTokenStore } from '../nexus-credentials.js';
import { applyEnrolment, NexusDeviceEnrolment, NexusDeviceStore } from '../nexus-device.js';
import { upgradeNexusSession } from '../nexus-enrol.js';
import { logoutNexusDevice } from '../nexus-logout.js';
import {
  beginNexusCheck,
  NEXUS_RECEIPT_DIR,
  nexusKeyMark,
  readNexusReceipt,
  recordNexusAnswer,
} from '../nexus-receipt.js';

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
const receipt = () =>
  readNexusReceipt(home, { origin: API, userId: USER, deviceId: DEVICE }) ?? undefined;
/** Every file under the receipts folder, as `<folder>/<file>`. */
const receiptFiles = (): string[] =>
  (readdirSync(join(home, NEXUS_RECEIPT_DIR), { recursive: true }) as string[]).filter((f) =>
    f.includes('.'),
  );

describe('receipt of an accepted sign-in', () => {
  it('keeps what the server answered, without a secret, and status shows it with its age', async () => {
    await signIn();
    expect(await status()).toMatchObject({ account: 'unknown', accountReason: 'no_receipt' });
    await ask(() => ok(whoami()));

    expect(receipt()).toEqual({
      version: 1,
      order: 1,
      credential: CREDENTIAL,
      signingPublicKey: signingKey,
      keyMark: nexusKeyMark(home),
      checkedAt: SERVER_TIME,
      deviceState: 'active',
      keyGeneration: 3,
      refusal: null,
    });
    const file = join(home, NEXUS_RECEIPT_DIR, receiptFiles()[0] ?? '');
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

describe('receipt of an old session that names no user', () => {
  it('keeps the refusal that ends its upgrade', async () => {
    await sessions.put(API, {
      token: 'session-token',
      tokenType: 'Bearer',
      expiresAt: null,
      user: null,
      organization: null,
    });
    await expect(
      upgradeNexusSession({
        apiUrl: API,
        fetch: answering(() => refuse(401, { reason: 'credential-expired' })),
        deviceStore: devices,
        store: sessions,
      }),
    ).rejects.toMatchObject({ code: 'E_NEXUS_SESSION_EXPIRED' });
    expect(readNexusReceipt(home, { origin: API, userId: null, deviceId: null })?.refusal).toBe(
      'credential-expired',
    );
    expect((await status()).account).toBe('expired');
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
    if (old) {
      const who = { store: devices, device: old };
      await recordNexusAnswer(who, beginNexusCheck(who), whoami());
    }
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
    expect(
      origins.filter((origin) => !readNexusReceipt(home, { origin, userId: USER, deviceId: null })),
    ).toEqual([]);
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
    expect(receipt()).toBeDefined();
    expect(readNexusReceipt(home, { origin: API, userId: OTHER, deviceId: null })).not.toBeNull();
    expect(await status()).toMatchObject({
      account: 'unknown',
      deviceRegistration: 'unknown',
      accountReason: 'several_sign_ins',
      accountReceipt: null,
      next: null,
    });
  });

  it('a slow older success stays out after an answer about somebody else cleared the receipt', async () => {
    await signIn();
    const older = slow(() => ok(whoami()));
    await older.sent;
    await ask(() => ok(whoami({}, OTHER)));
    await older.answer();
    expect(await status()).toMatchObject({ account: 'unknown', accountReason: 'no_receipt' });
  });

  it.each([
    ['lost', () => rmSync(join(home, NEXUS_RECEIPT_DIR), { recursive: true })],
    [
      'damaged',
      () => {
        for (const f of receiptFiles()) {
          if (f.endsWith('.json')) writeFileSync(join(home, NEXUS_RECEIPT_DIR, f), '{"rec');
        }
      },
    ],
  ])('a slow older success stays out after the receipts were %s', async (_name, harm) => {
    await signIn();
    for (let i = 0; i < 3; i++) await ask(() => ok(whoami()));
    const older = slow(() => ok(whoami()));
    await older.sent;
    const refuseNow = () =>
      expect(ask(() => refuse(401, { reason: 'device-revoked' }))).rejects.toThrow();
    await refuseNow();
    harm();
    expect((await status()).account).toBe('unknown');
    await refuseNow();
    await older.answer();
    expect(await status()).toMatchObject({ account: 'expired', deviceRegistration: 'missing' });
  });

  it('a request that was killed blocks nobody, and its file goes with the next answer', async () => {
    await signIn();
    const device = await devices.get(API, USER);
    if (device) beginNexusCheck({ store: devices, device });
    expect(receiptFiles()).toHaveLength(1);
    const before = performance.now();
    await ask(() => ok(whoami()));
    expect(performance.now() - before).toBeLessThan(1000);
    expect(receiptFiles()).toHaveLength(1);
    expect((await status()).account).toBe('signed_in');
  });

  it('a request that taught nothing leaves no file', async () => {
    await signIn();
    await expect(ask(() => refuse(503))).rejects.toThrow();
    expect(receiptFiles()).toEqual([]);
  });
});

describe('a receipt this home cannot stand behind', () => {
  it.each([
    ['missing', () => rmSync(join(home, 'machine-key'))],
    ['different', () => writeFileSync(join(home, 'machine-key'), randomBytes(32), { mode: 0o600 })],
  ])('says unknown with a %s machine key', async (_name, change) => {
    await signIn();
    await ask(() => ok(whoami()));
    change();
    const s = await status();
    expect(s).toMatchObject({
      account: 'unknown',
      deviceRegistration: 'unknown',
      accountReason: 'store_unreadable',
      accountReceipt: null,
      next: null,
    });
    expect(s.warnings).toHaveLength(1);
  });

  it('says expired for a session past its own end', async () => {
    const put = (expiresAt: string) =>
      sessions.put(API, {
        token: 'session-token',
        tokenType: 'Bearer',
        expiresAt,
        user: { id: USER, email: 'person@example.test' },
        organization: null,
      });
    const check = () =>
      getNexusAccountStatus({
        deviceStore: devices,
        store: sessions,
        fetch: answering(() => ok({ user: { id: USER, email: 'person@example.test' } })),
      });
    await put('2027-01-01T13:00:01.000Z');
    await check();
    expect((await status()).account).toBe('signed_in');
    await put('2026-12-30T13:00:00.000Z');
    await check();
    expect(await status()).toMatchObject({ account: 'expired', next: { id: 'sign_in_again' } });
  });

  it.each([
    ['a token', () => token],
    ['a part of the token', () => token.slice(-12)],
    ['a long text', () => 'a'.repeat(41)],
    ['free text', () => 'Sign in again, please'],
  ])('never keeps %s as a reason or state', async (_name, text) => {
    await signIn();
    await expect(ask(() => refuse(401, { reason: text() }))).rejects.toThrow();
    expect(receipt()?.refusal).toBe('other');
    await ask(() => ok(whoami({ state: text() })));
    expect(receipt()?.deviceState).toBe('other');
  });
});

/** Real processes, through the built module: run this file ten times to see a race. */
describe('several processes', () => {
  const CORE = resolve(import.meta.dirname, '..', '..', '..', 'dist', 'cloud');

  it('every check gets a number of its own, and the last one counts', async () => {
    await signIn();
    const script = `
      const [dist, home, api, user, id] = process.argv.slice(1);
      const { NexusDeviceStore } = await import(dist + '/nexus-device.js');
      const receipts = await import(dist + '/nexus-receipt.js');
      const store = new NexusDeviceStore(home + '/nexus-device.json', { cleoHome: home });
      const who = { store, device: await store.get(api, user) };
      console.log('ready');
      await new Promise((go) => process.stdin.once('data', go));
      const done = [];
      const took = [];
      for (let i = 0; i < 10; i++) {
        const before = performance.now();
        const check = receipts.beginNexusCheck(who);
        const generation = Number(id) * 100 + i;
        await receipts.recordNexusAnswer(who, check, {
          user: { id: user },
          device: { deviceId: who.device.deviceId, state: 'active', certificateKeyVersion: generation },
        });
        took.push(performance.now() - before);
        done.push([check?.order ?? null, generation]);
      }
      process.stdout.write(JSON.stringify({ done, took }));
      process.exit(0);
    `;
    const children = Array.from({ length: 8 }, (_, id) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', script, CORE, home, API, USER, String(id)],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      );
      let out = '';
      const ready = new Promise<void>((go) => {
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString();
          if (out.includes('ready\n')) go();
        });
      });
      const end = new Promise<string>((go) => {
        child.on('close', () => go(out.slice(out.indexOf('\n') + 1)));
      });
      return { child, ready, end };
    });
    await Promise.all(children.map((c) => c.ready));
    for (const c of children) c.child.stdin.write('go\n');
    const results = (await Promise.all(children.map((c) => c.end))).map(
      (text) => JSON.parse(text) as { done: Array<[number | null, number]>; took: number[] },
    );

    const done = results.flatMap((r) => r.done);
    expect(done).toHaveLength(80);
    expect(done.filter(([order]) => order === null)).toEqual([]);
    expect(new Set(done.map(([order]) => order)).size).toBe(80);
    const [order, generation] = done.reduce((a, b) => ((b[0] ?? 0) > (a[0] ?? 0) ? b : a));
    expect(receipt()).toMatchObject({ order, keyGeneration: generation });
    expect(receiptFiles()).toHaveLength(1);
    // 19 of 20 checks, so that one pause of a busy machine does not fail the test.
    const took = results.flatMap((r) => r.took).sort((a, b) => a - b);
    expect(took[75]).toBeLessThan(200);
  }, 60_000);
});
