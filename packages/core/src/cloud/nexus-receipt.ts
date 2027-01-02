/**
 * The last answer Cleo Nexus gave about each sign-in of this home, kept locally
 * in `<cleoHome>/nexus-receipt.json` (T16860).
 *
 * A receipt is an observation: it signs nobody in and registers nothing. It
 * holds only what the server answered, never a secret.
 *
 * - **One per sign-in.** A receipt belongs to one API origin, account, device,
 *   signing key and credential. A later sign-in or rotation replaces it; two
 *   accounts, or a session and a device, never share one.
 * - **Ordered by request, not by clock.** A check takes a number before it is
 *   sent, under the file's lock. An answer never replaces that of a later
 *   request, so a refusal stays until a request sent after it succeeds.
 * - **One lock** covers each read, merge and write.
 * - No answer (offline, a timeout, a 5xx) changes no receipt, and a receipt that
 *   cannot be written never fails the command.
 *
 * @task T16860
 * @epic T15310
 */

import { accessSync, constants as fsConstants, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { atomicWriteJson } from '../store/atomic.js';
import { withLock } from '../store/lock.js';
import { type Http, NexusError, type ResponseSchema } from './http.js';
import {
  type NexusTokenStore,
  nexusOriginKey,
  type SealedNexusSession,
} from './nexus-credentials.js';
import type { NexusDeviceStore, SealedNexusDevice } from './nexus-device.js';

/** File name of the receipts, directly under the CLEO home. */
export const NEXUS_RECEIPT_FILE = 'nexus-receipt.json';

/** Format version of the file and of each receipt. */
export const NEXUS_RECEIPT_SCHEMA = 1;

const receiptSchema = z.object({
  /** API origin of the sign-in. */
  origin: z.string(),
  /** Account of the local entry; null for a session that never learned it. */
  userId: z.string().nullable(),
  /** Device of the local entry; null for a session. */
  deviceId: z.string().nullable(),
  /** Public signing key of the local entry; null for a session. */
  signingPublicKey: z.string().nullable(),
  /**
   * The stored credential the question was asked with: its id, or a session's
   * creation time. Null after a sign-out ended and the entry holds none.
   */
  credential: z.string().nullable(),
  /** Number of the request; see {@link beginNexusCheck}. */
  order: z.number().int().nonnegative(),
  /** The server's time of its answer, or this computer's when it sent none. */
  checkedAt: z.iso.datetime(),
  /** `device.state` as answered (`active`, `signed-out`, `revoked`), else null. */
  deviceState: z.string().nullable(),
  /** `device.certificateKeyVersion` as answered; null before the device is certified. */
  keyGeneration: z.number().int().nullable(),
  /** Why the server refused the credential (`details.reason` or `revokedReason`), else null. */
  refusal: z.string().nullable(),
});

const fileSchema = z.object({
  version: z.literal(NEXUS_RECEIPT_SCHEMA),
  /** The last number given to a request. */
  order: z.number().int().nonnegative(),
  receipts: z.array(receiptSchema),
});

type ReceiptFile = z.infer<typeof fileSchema>;

/** One stored server answer. */
export type NexusReceipt = z.infer<typeof receiptSchema>;

/** The local sign-in a receipt is about. */
export type NexusSignInIdentity = Pick<
  NexusReceipt,
  'origin' | 'userId' | 'deviceId' | 'signingPublicKey' | 'credential'
>;

/** Who was asked about: a device credential or a session, with the store it came from. */
export type NexusCheckedCredential =
  | { readonly store: NexusDeviceStore; readonly device: SealedNexusDevice }
  | { readonly store: NexusTokenStore; readonly session: SealedNexusSession };

/** The part of `GET /v1/whoami`, `/v1/status` and `/v1/account/me` a receipt keeps. */
const answerSchema = z.looseObject({
  serverTime: z.iso.datetime().optional().catch(undefined),
  user: z.looseObject({ id: z.string() }),
  device: z
    .looseObject({
      deviceId: z.string(),
      state: z.string(),
      signingPublicKey: z.string().nullable().catch(null).default(null),
      certificateKeyVersion: z.number().int().nullable().catch(null).default(null),
    })
    .nullable()
    .optional()
    .catch(undefined),
});

/** The routes whose answer names the caller. */
const ACCOUNT_ROUTE = /^\/v1\/(?:whoami|status|account\/me)(?:\?|$)/;

/** A missing, malformed or newer file reads as empty. */
function readReceiptFile(cleoHome: string): ReceiptFile {
  try {
    return fileSchema.parse(JSON.parse(readFileSync(join(cleoHome, NEXUS_RECEIPT_FILE), 'utf8')));
  } catch {
    return { version: NEXUS_RECEIPT_SCHEMA, order: 0, receipts: [] };
  }
}

/** Read, change and write the file under its lock; `change` returns null to write nothing. */
async function updateReceipts(
  location: string,
  change: (file: ReceiptFile) => Promise<ReceiptFile | null>,
): Promise<void> {
  if (!isAbsolute(location)) return;
  const cleoHome = dirname(location);
  // Fails at once in a read-only home instead of waiting for a lock it cannot make.
  accessSync(cleoHome, fsConstants.W_OK);
  const path = join(cleoHome, NEXUS_RECEIPT_FILE);
  await withLock(
    path,
    async () => {
      const next = await change(readReceiptFile(cleoHome));
      if (next !== null) await atomicWriteJson(path, next, { mode: 0o600 });
    },
    { retries: 6 },
  );
}

/**
 * Every receipt of a CLEO home. Read-only.
 *
 * @param cleoHome - CLEO home to read.
 * @returns The receipts, at most one per sign-in.
 */
export function readNexusReceipts(cleoHome: string): readonly NexusReceipt[] {
  return readReceiptFile(cleoHome).receipts;
}

/**
 * Take the number of an account check. Call it before the request is sent.
 *
 * @param store - The store the credential is in.
 * @returns The number, or `null` when none could be taken; then nothing is recorded.
 */
export async function beginNexusCheck(store: {
  readonly location: string;
}): Promise<number | null> {
  let order: number | null = null;
  try {
    await updateReceipts(store.location, async (file) => {
      order = file.order + 1;
      return { ...file, order };
    });
    return order;
  } catch {
    return null;
  }
}

/** Whether two receipts are about the same account on the same device, whatever the credential. */
function sameSlot(a: NexusSignInIdentity, b: NexusSignInIdentity): boolean {
  return a.origin === b.origin && a.userId === b.userId && a.deviceId === b.deviceId;
}

/**
 * Whether a receipt is about exactly this stored sign-in.
 *
 * @param a - A receipt or sign-in.
 * @param b - The other one.
 * @returns `true` for the same origin, account, device, signing key and credential.
 */
export function sameNexusSignIn(a: NexusSignInIdentity, b: NexusSignInIdentity): boolean {
  return (
    sameSlot(a, b) && a.signingPublicKey === b.signingPublicKey && a.credential === b.credential
  );
}

/** The sign-in `who` names, or null when its store holds another credential by now. */
async function storedIdentity(who: NexusCheckedCredential): Promise<NexusSignInIdentity | null> {
  if ('device' in who) {
    const { origin, userId, deviceId } = who.device;
    const credential = who.device.unseal().current?.credentialId;
    const stored = who.store
      .storedSignIns()
      .find((d) => d.origin === origin && d.userId === userId && d.deviceId === deviceId);
    return stored && credential !== undefined && stored.credentialId === credential
      ? { origin, userId, deviceId, signingPublicKey: stored.signingPublicKey, credential }
      : null;
  }
  const origin = nexusOriginKey(who.session.apiUrl);
  const credential = who.session.createdAt;
  const stored = await who.store.get(origin);
  return stored?.createdAt === credential
    ? {
        origin,
        userId: who.session.user?.id ?? null,
        deviceId: null,
        signingPublicKey: null,
        credential,
      }
    : null;
}

/** What the server said, without the sign-in it is about. */
type Observation = Omit<NexusReceipt, keyof NexusSignInIdentity | 'order'>;

/**
 * Save what the server said about `who`, unless a later request already
 * answered or the credential is no longer the stored one.
 */
async function save(
  who: NexusCheckedCredential,
  order: number | null,
  observe: (identity: NexusSignInIdentity) => Observation | null,
): Promise<void> {
  if (order === null) return;
  try {
    await updateReceipts(who.store.location, async (file) => {
      const identity = await storedIdentity(who);
      if (identity === null) return null;
      const seen = observe(identity);
      const held = file.receipts.find((r) => sameNexusSignIn(r, identity));
      // A refusal on a plain read has the number of the last check before it, so it
      // follows that check and gives way to any later one.
      if (held && (seen?.refusal ? order < held.order : order <= held.order)) return null;
      const others = file.receipts.filter((r) => !sameSlot(r, identity));
      return {
        ...file,
        receipts: seen === null ? others : [...others, { ...identity, order, ...seen }],
      };
    });
  } catch {
    // A read-only or damaged home must not fail the command that asked the server.
  }
}

/**
 * Keep what the server answered about the caller. An answer about another
 * account, device or key proves nothing about this sign-in: it is not kept, and
 * the receipt there was goes.
 *
 * @param who - The stored credential the question was asked with.
 * @param order - The request's number ({@link beginNexusCheck}).
 * @param answer - The `data` of the answer. One that names no user is ignored.
 */
export async function recordNexusAnswer(
  who: NexusCheckedCredential,
  order: number | null,
  answer: unknown,
): Promise<void> {
  const parsed = answerSchema.safeParse(answer);
  if (!parsed.success) return;
  const { serverTime, user, device } = parsed.data;
  await save(who, order, (identity) => {
    const other =
      (identity.userId !== null && user.id !== identity.userId) ||
      (device &&
        identity.deviceId !== null &&
        (device.deviceId !== identity.deviceId ||
          (device.signingPublicKey ?? identity.signingPublicKey) !== identity.signingPublicKey));
    return other
      ? null
      : {
          checkedAt: serverTime ?? new Date().toISOString(),
          deviceState: device?.state ?? null,
          keyGeneration: device?.certificateKeyVersion ?? null,
          refusal: null,
        };
  });
}

/**
 * Keep a server refusal of the stored credential: a 401 that names its reason,
 * or a 403 `device-not-enrolled`. Anything else teaches nothing about the
 * sign-in and is ignored.
 *
 * @param who - The stored credential the question was asked with.
 * @param order - The request's number ({@link beginNexusCheck}).
 * @param err - What the request threw.
 */
export async function recordNexusRefusal(
  who: NexusCheckedCredential,
  order: number | null,
  err: unknown,
): Promise<void> {
  if (!(err instanceof NexusError)) return;
  const reason = err.details?.['reason'];
  if (typeof reason !== 'string') return;
  if (err.status !== 401 && !(err.status === 403 && reason === 'device-not-enrolled')) return;
  const why = err.details?.['revokedReason'];
  await save(who, order, () => ({
    checkedAt: new Date().toISOString(),
    deviceState: null,
    keyGeneration: null,
    refusal: reason === 'credential-revoked' && typeof why === 'string' ? why : reason,
  }));
}

/**
 * Keep the end of this computer's sign-in: a sign-out the server confirmed, or
 * one for which it refused every stored credential as dead. Ignored while the
 * entry still holds any credential, such as one of a newer sign-in.
 *
 * @param store - The device store the entry is in.
 * @param origin - API origin.
 * @param userId - Nexus user id of the entry.
 * @param deviceId - The device that was signed out.
 * @param confirmed - Whether the server confirmed the sign-out itself.
 */
export async function recordNexusSignOut(
  store: NexusDeviceStore,
  origin: string,
  userId: string,
  deviceId: string,
  confirmed: boolean,
): Promise<void> {
  try {
    await updateReceipts(store.location, async (file) => {
      const entry = store
        .storedSignIns()
        .find((d) => d.origin === origin && d.userId === userId && d.deviceId === deviceId);
      if (entry === undefined || entry.holdsCredential) return null;
      const { signingPublicKey } = entry;
      const identity = { origin, userId, deviceId, signingPublicKey, credential: null };
      return {
        ...file,
        receipts: [
          ...file.receipts.filter((r) => !sameSlot(r, identity)),
          {
            ...identity,
            order: file.order,
            checkedAt: new Date().toISOString(),
            deviceState: confirmed ? 'signed-out' : null,
            keyGeneration: null,
            refusal: null,
          },
        ],
      };
    });
  } catch {
    // The sign-out itself succeeded; a receipt that cannot be written never fails it.
  }
}

/**
 * {@link Http.request} with a stored credential, keeping a receipt of what the
 * server said about it: the answer of a route that names the caller, or a
 * refusal on any route.
 *
 * @param who - The stored credential `http` carries.
 * @param http - Client holding that credential.
 * @param method - HTTP method.
 * @param path - Route.
 * @param schema - Schema of the answer.
 * @param body - JSON body, if any.
 * @returns The parsed answer.
 * @throws {NexusError} As {@link Http.request}.
 */
export async function checkedNexusRequest<T>(
  who: NexusCheckedCredential,
  http: Http,
  method: string,
  path: string,
  schema: ResponseSchema<T>,
  body?: unknown,
): Promise<T> {
  const check = ACCOUNT_ROUTE.test(path);
  // Only a check can say "accepted", so only a check needs a number of its own.
  const order = check
    ? await beginNexusCheck(who.store)
    : readReceiptFile(dirname(who.store.location)).order;
  let raw: unknown;
  const keep: ResponseSchema<T> = {
    safeParse: (data) => {
      raw = data;
      return schema.safeParse(data);
    },
  };
  let answer: T;
  try {
    answer = await http.request(method, path, keep, body);
  } catch (err) {
    await recordNexusRefusal(who, order, err);
    throw err;
  }
  if (check) await recordNexusAnswer(who, order, raw);
  return answer;
}
