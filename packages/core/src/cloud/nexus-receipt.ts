/**
 * The last answer Cleo Nexus gave about this home's sign-in, kept locally in
 * `<cleoHome>/nexus-receipt.json` (T16860).
 *
 * Holds only what the server answered, never a secret. It is bound to the
 * credential it was asked with, so a later sign-in, rotation or sign-out makes
 * it stop counting. No answer (offline, a timeout, a 5xx) changes nothing, and
 * a receipt that cannot be written never fails the command.
 *
 * @task T16860
 * @epic T15310
 */

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { atomicWriteJson } from '../store/atomic.js';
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
  /** The server's time of its answer, or this computer's when it sent none. */
  checkedAt: z.iso.datetime(),
  /**
   * The stored credential the question was asked with: its id, or a session's creation
   * time. Null after a sign-out ended and the entry holds none.
   */
  credential: z.string().nullable(),
  /** User the server named; the local entry's for a refusal. */
  userId: z.string().nullable(),
  /** `device.state` as answered (`active`, `signed-out`, `revoked`), else null. */
  deviceState: z.string().nullable(),
  /** `device.deviceId` as answered, else null. */
  deviceId: z.string().nullable(),
  /** `device.signingPublicKey` as answered, else null. */
  signingPublicKey: z.string().nullable(),
  /** `device.certificateKeyVersion` as answered; null before the device is certified. */
  keyGeneration: z.number().int().nullable(),
  /** Why the server refused the credential (`details.reason` or `revokedReason`), else null. */
  refusal: z.string().nullable(),
});

const fileSchema = z.object({
  version: z.literal(NEXUS_RECEIPT_SCHEMA),
  receipts: z.record(z.string(), receiptSchema),
});

/** One stored server answer. */
export type NexusReceipt = z.infer<typeof receiptSchema>;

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

/**
 * Every receipt of a CLEO home by API origin. Read-only; a missing, malformed
 * or newer file reads as none.
 *
 * @param cleoHome - CLEO home to read.
 * @returns Receipts keyed by origin.
 */
export function readNexusReceipts(cleoHome: string): Readonly<Record<string, NexusReceipt>> {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(cleoHome, NEXUS_RECEIPT_FILE), 'utf8'));
    return fileSchema.parse(raw).receipts;
  } catch {
    return {};
  }
}

/** Put the receipt of `origin` beside the store file at `location`. */
async function write(location: string, origin: string, receipt: NexusReceipt): Promise<void> {
  const cleoHome = dirname(location);
  await atomicWriteJson(
    join(cleoHome, NEXUS_RECEIPT_FILE),
    {
      version: NEXUS_RECEIPT_SCHEMA,
      receipts: { ...readNexusReceipts(cleoHome), [origin]: receipt },
    },
    { mode: 0o600 },
  );
}

/** Save `receipt`, unless the credential it is about is no longer the stored one. */
async function save(
  who: NexusCheckedCredential,
  receipt: Omit<NexusReceipt, 'credential'>,
): Promise<void> {
  try {
    if (!isAbsolute(who.store.location)) return;
    let origin: string;
    let credential: string | undefined;
    if ('device' in who) {
      origin = who.device.origin;
      credential = who.device.unseal().current?.credentialId;
      // An answer for a replaced credential must not hide the newer one's receipt.
      if (!who.store.storedSignIns().some((c) => c.credentialId === credential)) return;
    } else {
      origin = nexusOriginKey(who.session.apiUrl);
      credential = who.session.createdAt;
      if ((await who.store.get(origin))?.createdAt !== credential) return;
    }
    if (credential === undefined) return;
    await write(who.store.location, origin, { ...receipt, credential });
  } catch {
    // A read-only or damaged home must not fail the command that asked the server.
  }
}

/**
 * Keep what the server answered about the caller.
 *
 * @param who - The stored credential the question was asked with.
 * @param answer - The `data` of the answer. One that names no user is ignored.
 */
export async function recordNexusAnswer(
  who: NexusCheckedCredential,
  answer: unknown,
): Promise<void> {
  const parsed = answerSchema.safeParse(answer);
  if (!parsed.success) return;
  const { serverTime, user, device } = parsed.data;
  await save(who, {
    checkedAt: serverTime ?? new Date().toISOString(),
    userId: user.id,
    deviceState: device?.state ?? null,
    deviceId: device?.deviceId ?? null,
    signingPublicKey: device?.signingPublicKey ?? null,
    keyGeneration: device?.certificateKeyVersion ?? null,
    refusal: null,
  });
}

/**
 * Keep a server refusal of the stored credential: a 401 that names its reason,
 * or a 403 `device-not-enrolled`. Anything else teaches nothing about the
 * sign-in and is ignored.
 *
 * @param who - The stored credential the question was asked with.
 * @param err - What the request threw.
 */
export async function recordNexusRefusal(who: NexusCheckedCredential, err: unknown): Promise<void> {
  if (!(err instanceof NexusError)) return;
  const reason = err.details?.['reason'];
  if (typeof reason !== 'string') return;
  if (err.status !== 401 && !(err.status === 403 && reason === 'device-not-enrolled')) return;
  const why = err.details?.['revokedReason'];
  await save(who, {
    checkedAt: new Date().toISOString(),
    userId: 'device' in who ? who.device.userId : (who.session.user?.id ?? null),
    deviceState: null,
    deviceId: 'device' in who ? who.device.deviceId : null,
    signingPublicKey: null,
    keyGeneration: null,
    refusal: reason === 'credential-revoked' && typeof why === 'string' ? why : reason,
  });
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
    const entry = store
      .storedSignIns()
      .find((d) => d.origin === origin && d.userId === userId && d.deviceId === deviceId);
    if (entry === undefined || entry.holdsCredential) return;
    await write(store.location, origin, {
      checkedAt: new Date().toISOString(),
      credential: null,
      userId,
      deviceState: confirmed ? 'signed-out' : null,
      deviceId,
      signingPublicKey: null,
      keyGeneration: null,
      refusal: null,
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
  let raw: unknown;
  const keep: ResponseSchema<T> = {
    safeParse: (data) => {
      raw = data;
      return schema.safeParse(data);
    },
  };
  try {
    const answer = await http.request(method, path, keep, body);
    if (ACCOUNT_ROUTE.test(path)) await recordNexusAnswer(who, raw);
    return answer;
  } catch (err) {
    await recordNexusRefusal(who, err);
    throw err;
  }
}
