/**
 * `cleo cloud rotate` (E8, contract §2.5, T14873): the client mints the new
 * credential, persists it as `pending` before E8, sends only its sha256 hash,
 * promotes it on 200, drops it on 409 rotation-conflict, and keeps it on no
 * answer so the next run replays the same token.
 *
 * The API is a scripted mock that tracks which tokens it accepts, like the
 * server: E8 gives the old credential a grace window, and the new one's first
 * use ends it.
 *
 * @task T14873
 * @task T14881
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateEd25519, generateX25519 } from '../crypto.js';
import type { FetchLike } from '../http.js';
import { FileNexusTokenStore } from '../nexus-credentials.js';
import {
  applyDropPending,
  applyEnrolment,
  applyPendingRotation,
  NEXUS_DEVICE_CREDENTIAL_PATTERN,
  NexusDeviceEnrolment,
  type NexusDeviceEntry,
  NexusDeviceStore,
  type NexusDeviceTransaction,
} from '../nexus-device.js';
import { beginNexusCheck, readNexusReceipt, recordNexusAnswer } from '../nexus-receipt.js';
import {
  hashNexusDeviceCredential,
  mintNexusDeviceCredential,
  rotateNexusDeviceCredential,
} from '../nexus-rotate.js';
import { uuidv7 } from '../uuidv7.js';

const API = 'https://api.nexus.test';
const USER = '0198a1b2-0000-7000-8000-00000000000a';
const ROTATE = '/v1/devices/self/credential/rotate';

const mintToken = (): string => `cnx_d1_${randomBytes(32).toString('base64url')}`;

function enrolled(token: string): NexusDeviceEntry {
  const enc = generateX25519();
  const sig = generateEd25519();
  return applyEnrolment(
    null,
    new NexusDeviceEnrolment({
      deviceId: uuidv7(),
      keys: {
        encryption: {
          publicKey: enc.publicKey.toString('base64'),
          privateKey: enc.privateKey.toString('base64'),
        },
        signing: {
          publicKey: sig.publicKey.toString('base64'),
          privateKey: sig.privateKey.toString('base64'),
        },
      },
      credential: {
        credentialId: uuidv7(),
        token,
        profile: 'device',
        scopes: ['account:read'],
        createdAt: new Date().toISOString(),
      },
    }),
  );
}

interface Call {
  method: string;
  path: string;
  token: string;
  body: unknown;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const fail = (status: number, code: string, details?: Record<string, unknown>): Response =>
  json(status, {
    success: false,
    error: { code, message: 'no', requestId: 'r1', ...(details ? { details } : {}) },
  });

/**
 * A server model: `live` tokens are accepted; E8 records the new hash, keeps
 * the caller live (grace) and makes the new token live; the new token's first
 * use ends the grace. `mode` forces E8 failures.
 */
function mockServer(initial: string) {
  const calls: Call[] = [];
  const live = new Set([initial]);
  let rotatedTo: { hash: string; id: string; from: string } | null = null;
  let mode: 'ok' | 'network' | 'network-after-commit' | 'conflict' = 'ok';
  let whoamiMode: 'ok' | 'network' = 'ok';
  const byHash = new Map<string, string>();
  const initialId = uuidv7();
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const token = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, token, body });
    if (url.pathname === ROTATE) {
      if (mode === 'network') throw new TypeError('fetch failed');
      if (!live.has(token)) {
        return fail(401, 'E_UNAUTHENTICATED', {
          reason: 'credential-revoked',
          revokedReason: 'rotated',
        });
      }
      if (mode === 'conflict') return fail(409, 'E_CONFLICT', { reason: 'rotation-conflict' });
      const hash = (body as { newTokenHash: string }).newTokenHash;
      let replayed = false;
      if (rotatedTo !== null && rotatedTo.from === token) {
        if (rotatedTo.hash !== hash)
          return fail(409, 'E_CONFLICT', { reason: 'rotation-conflict' });
        replayed = true;
      } else {
        rotatedTo = { hash, id: uuidv7(), from: token };
        byHash.set(hash, rotatedTo.id);
      }
      if (mode === 'network-after-commit') {
        mode = 'ok';
        throw new TypeError('socket hang up');
      }
      return json(200, {
        success: true,
        data: {
          credential: {
            credentialId: rotatedTo.id,
            profile: 'device',
            scopes: ['account:read'],
            idleExpiryDays: 90,
            createdAt: new Date().toISOString(),
          },
          previousValidUntil: new Date(Date.now() + 600_000).toISOString(),
          replayed,
        },
      });
    }
    if (url.pathname === '/v1/whoami' && whoamiMode === 'network') {
      throw new TypeError('fetch failed');
    }
    // Any other route: authenticate the bearer, ending the grace on the new token's first use.
    const hash = createHash('sha256').update(token).digest('hex');
    if (byHash.has(hash) && rotatedTo !== null) {
      live.delete(rotatedTo.from);
      live.add(token);
    }
    if (!live.has(token)) return fail(401, 'E_UNAUTHENTICATED', { reason: 'invalid' });
    return json(200, {
      success: true,
      data: {
        user: { id: USER, email: 'a@example.test' },
        organizations: [],
        credential: { kind: 'device', credentialId: byHash.get(hash) ?? initialId },
        device: null,
      },
    });
  };
  return {
    fetch,
    calls,
    live,
    setMode: (m: typeof mode) => {
      mode = m;
    },
    setWhoamiMode: (m: typeof whoamiMode) => {
      whoamiMode = m;
    },
    /** The old credential's grace window ends without the new one being used. */
    endGrace: () => {
      if (rotatedTo !== null) live.delete(rotatedTo.from);
    },
  };
}

/** A device store whose writes fail while `failWrites` is set (disk full, EIO). */
class FlakyDeviceStore extends NexusDeviceStore {
  failWrites = false;

  override async update<R>(fn: (tx: NexusDeviceTransaction) => R | Promise<R>): Promise<R> {
    if (this.failWrites) throw new Error('EIO: write failed');
    return super.update(fn);
  }
}

let dir: string;
let store: FlakyDeviceStore;
let sessions: FileNexusTokenStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nexus-rotate-'));
  store = new FlakyDeviceStore(join(dir, 'home', 'nexus-device.json'));
  sessions = new FileNexusTokenStore(join(dir, 'home', 'nexus-credentials.json'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function seed(entry: NexusDeviceEntry): Promise<void> {
  await store.update((tx) => tx.set(API, USER, entry));
}

async function read(): Promise<NexusDeviceEntry | null> {
  return (await store.get(API, USER))?.unseal() ?? null;
}

function run(fetch: FetchLike) {
  return rotateNexusDeviceCredential({
    apiUrl: API,
    fetch,
    deviceStore: store,
    store: sessions,
    userId: USER,
    sleep: async () => {},
  });
}

const rotateCalls = (calls: Call[]) => calls.filter((c) => c.path === ROTATE);

describe('mint and hash', () => {
  it('mints cnx_d1_ + 43 base64url characters and hashes as the server does', () => {
    const t = mintNexusDeviceCredential();
    expect(t).toMatch(NEXUS_DEVICE_CREDENTIAL_PATTERN);
    expect(hashNexusDeviceCredential(t)).toBe(createHash('sha256').update(t).digest('hex'));
  });
});

describe('cleo cloud rotate (E8)', () => {
  it('rotates: pending before E8, only the hash sent, promoted, old credential ended', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const api = mockServer(c0);

    const r = await run(api.fetch);

    const after = await read();
    const c1 = after?.current?.token ?? '';
    expect(c1).toMatch(NEXUS_DEVICE_CREDENTIAL_PATTERN);
    expect(c1).not.toBe(c0);
    expect(after?.pending).toBeNull();
    expect(after?.current?.credentialId).toBe(r.credentialId);
    const e8 = rotateCalls(api.calls);
    expect(e8).toHaveLength(1);
    expect(e8[0]?.token).toBe(c0);
    expect(e8[0]?.body).toEqual({ newTokenHash: hashNexusDeviceCredential(c1) });
    // The new token was used once after promotion; the old one is now refused.
    expect(api.calls.at(-1)).toMatchObject({ path: '/v1/account/me', token: c1 });
    expect(api.live.has(c0)).toBe(false);
    expect(api.live.has(c1)).toBe(true);
    // T16860: that use is the receipt of the new credential.
    expect(
      readNexusReceipt(dirname(store.location), {
        origin: API,
        userId: USER,
        deviceId: after?.deviceId ?? null,
      }),
    ).toMatchObject({ credential: r.credentialId, refusal: null });
    expect(r).toMatchObject({ resumed: false, replayed: false, previousEnded: true });
    expect(r.credentialPreview).toBe(`cnx_d1_…${c1.slice(-4)}`);
    expect(JSON.stringify(r)).not.toMatch(/cnx_d1_[A-Za-z0-9_-]{5,}/);
  });

  it('replays an existing pending credential instead of minting another', async () => {
    const c0 = mintToken();
    const c1 = mintToken();
    await seed(applyPendingRotation(enrolled(c0), c1));
    const api = mockServer(c0);

    const r = await run(api.fetch);

    expect(rotateCalls(api.calls)[0]?.body).toEqual({
      newTokenHash: hashNexusDeviceCredential(c1),
    });
    expect((await read())?.current?.token).toBe(c1);
    expect(r.resumed).toBe(true);
  });

  it('409 rotation-conflict drops pending, keeps current, and throws a typed error', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const api = mockServer(c0);
    api.setMode('conflict');

    await expect(run(api.fetch)).rejects.toMatchObject({
      code: 'E_NEXUS_CREDENTIAL_COMPROMISED',
    });

    const after = await read();
    expect(after?.pending).toBeNull();
    expect(after?.current?.token).toBe(c0);
  });

  it('an interrupted rotation keeps pending and the next run replays the same token', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const api = mockServer(c0);
    api.setMode('network');

    const err = await run(api.fetch).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'E_NEXUS_UNREACHABLE' });
    expect(String((err as Error).message)).not.toMatch(/cnx_d1_[A-Za-z0-9_-]{5,}/);
    const mid = await read();
    const pending = mid?.pending?.token ?? '';
    expect(pending).toMatch(NEXUS_DEVICE_CREDENTIAL_PATTERN);
    expect(mid?.current?.token).toBe(c0);

    api.setMode('ok');
    const r = await run(api.fetch);
    expect(r.resumed).toBe(true);
    const hashes = rotateCalls(api.calls).map((c) => c.body);
    expect(new Set(hashes.map((h) => JSON.stringify(h))).size).toBe(1);
    expect((await read())?.current?.token).toBe(pending);
  });

  it('E8 is sent once (maxAttempts 1); a lost 200 is settled by trying pending first', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const api = mockServer(c0);
    api.setMode('network-after-commit');

    await expect(run(api.fetch)).rejects.toMatchObject({ code: 'E_NEXUS_UNREACHABLE' });
    expect(rotateCalls(api.calls)).toHaveLength(1);
    const pending = (await read())?.pending?.token ?? '';
    expect(pending).toMatch(NEXUS_DEVICE_CREDENTIAL_PATTERN);

    const r = await run(api.fetch);
    // The pending credential was tried first and worked: no second E8.
    expect(rotateCalls(api.calls)).toHaveLength(1);
    expect(api.calls.at(-1)).toMatchObject({ path: '/v1/whoami', token: pending });
    const after = await read();
    expect(after?.pending).toBeNull();
    expect(after?.current?.token).toBe(pending);
    expect(after?.current?.credentialId).toBe(r.credentialId);
    expect(r).toMatchObject({ resumed: true, replayed: false, previousEnded: true });
    expect(api.live.has(c0)).toBe(false);
    // T16860 AC1: this run asked the server about the new credential too.
    expect(
      readNexusReceipt(dirname(store.location), {
        origin: API,
        userId: USER,
        deviceId: after?.deviceId ?? null,
      }),
    ).toMatchObject({ credential: r.credentialId, refusal: null });
  });

  it('a rerun after the grace window promotes pending instead of failing', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const api = mockServer(c0);
    api.setMode('network-after-commit');
    await expect(run(api.fetch)).rejects.toMatchObject({ code: 'E_NEXUS_UNREACHABLE' });
    const pending = (await read())?.pending?.token ?? '';
    // Ten minutes pass: the server stops accepting c0 although c1 was never used.
    api.endGrace();

    const r = await run(api.fetch);
    expect(r.resumed).toBe(true);
    expect((await read())?.current?.token).toBe(pending);
    expect(rotateCalls(api.calls)).toHaveLength(1);
  });

  it('a 401 on a replay keeps pending when pending could not be checked', async () => {
    const c0 = mintToken();
    const c1 = mintToken();
    await seed(applyPendingRotation(enrolled(c0), c1));
    const api = mockServer(mintToken());
    api.setWhoamiMode('network');

    await expect(run(api.fetch)).rejects.toMatchObject({ code: 'E_NEXUS_ROTATION_UNCONFIRMED' });
    expect((await read())?.pending?.token).toBe(c1);
  });

  it('drops pending when the server refuses both pending and current', async () => {
    const c0 = mintToken();
    const c1 = mintToken();
    await seed(applyPendingRotation(enrolled(c0), c1));
    const api = mockServer(mintToken());

    await expect(run(api.fetch)).rejects.toMatchObject({ code: 'E_NEXUS_NOT_SIGNED_IN' });
    const after = await read();
    expect(after?.pending).toBeNull();
    expect(api.calls.map((c) => [c.path, c.token === c1])).toEqual([
      ['/v1/whoami', true],
      [ROTATE, false],
    ]);
    // T16860: the refusal of the current credential is kept, with its reason. That of the pending
    // one (`invalid`) is not: it would speak of a credential the store never called current.
    expect(
      readNexusReceipt(dirname(store.location), {
        origin: API,
        userId: USER,
        deviceId: after?.deviceId ?? null,
      }),
    ).toMatchObject({ credential: after?.current?.credentialId, refusal: 'rotated' });
  });

  it('a store write that fails before E8 sends nothing and changes nothing', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const api = mockServer(c0);
    store.failWrites = true;

    const err = await run(api.fetch).catch((e: unknown) => e);
    expect(String((err as Error).message)).toMatch(/EIO/);
    expect(rotateCalls(api.calls)).toHaveLength(0);
    store.failWrites = false;
    const after = await read();
    expect(after?.pending).toBeNull();
    expect(after?.current?.token).toBe(c0);
  });

  it('a store write that fails after E8 succeeded keeps pending, and the rerun promotes it', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const api = mockServer(c0);
    const failAfterE8: FetchLike = async (input, init) => {
      const res = await api.fetch(input, init);
      if (new URL(input).pathname === ROTATE && res.ok) store.failWrites = true;
      return res;
    };

    const err = await run(failAfterE8).catch((e: unknown) => e);
    expect(String((err as Error).message)).toMatch(/EIO/);
    expect(String((err as Error).message)).not.toMatch(/cnx_d1_[A-Za-z0-9_-]{5,}/);
    store.failWrites = false;
    const mid = await read();
    const pending = mid?.pending?.token ?? '';
    expect(pending).toMatch(NEXUS_DEVICE_CREDENTIAL_PATTERN);
    expect(mid?.current?.token).toBe(c0);

    const r = await run(api.fetch);
    expect(r.resumed).toBe(true);
    expect((await read())?.current?.token).toBe(pending);
    expect(rotateCalls(api.calls)).toHaveLength(1);
  });

  it('a 401 on a fresh rotation drops the never-sent pending credential', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const api = mockServer(mintToken());

    await expect(run(api.fetch)).rejects.toMatchObject({ code: 'E_NEXUS_NOT_SIGNED_IN' });
    expect((await read())?.pending).toBeNull();
  });

  it('an ended credential leaves its refusal instead of an older receipt; a 409, silence or success of the rotation says nothing (T16860)', async () => {
    const c0 = mintToken();
    await seed(enrolled(c0));
    const device = await store.get(API, USER);
    if (device === null) throw new Error('fixture: no device');
    const who = { store, device };
    const receipt = () =>
      readNexusReceipt(dirname(store.location), {
        origin: API,
        userId: USER,
        deviceId: device.deviceId,
      });
    await recordNexusAnswer(who, beginNexusCheck(who), { user: { id: USER } });
    const older = receipt();
    expect(older).toMatchObject({ refusal: null });

    const api = mockServer(c0);
    api.setMode('conflict');
    await expect(run(api.fetch)).rejects.toMatchObject({ code: 'E_NEXUS_CREDENTIAL_COMPROMISED' });
    expect(receipt()).toEqual(older);
    api.setMode('network');
    await expect(run(api.fetch)).rejects.toMatchObject({ code: 'E_NEXUS_UNREACHABLE' });
    expect(receipt()).toEqual(older);
    await store.update((tx) => {
      const entry = tx.get(API, USER);
      if (entry?.pending) tx.set(API, USER, applyDropPending(entry, entry.pending.token));
    });

    // The rotation goes through, but the first use of the new credential gets no answer.
    const done = mockServer(c0);
    const silentAfter: FetchLike = async (input, init) => {
      if (new URL(input).pathname === ROTATE) return done.fetch(input, init);
      throw new TypeError('fetch failed');
    };
    const ended = mockServer(mintToken());
    const before = await read();
    await expect(run(ended.fetch)).rejects.toMatchObject({ code: 'E_NEXUS_NOT_SIGNED_IN' });
    expect(receipt()).toMatchObject({
      credential: before?.current?.credentialId,
      refusal: 'rotated',
    });
    const refused = receipt();
    await run(silentAfter);
    expect(receipt()).toEqual(refused);
  });
});
