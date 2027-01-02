/**
 * The last answer Cleo Nexus gave about each sign-in of this home, kept locally
 * under `<cleoHome>/nexus-receipts/` (T16860).
 *
 * A receipt is an observation: it signs nobody in and registers nothing. It
 * holds only what the server answered, never a secret.
 *
 * - **One folder per sign-in** (API origin, account, device). Different sign-ins
 *   never wait for each other.
 * - **Ordered by request, not by clock, and without a lock.** A request claims
 *   the next number before it is sent, by creating `<n>.wait`, which only one
 *   process can do. Its answer is written into that file, which then becomes
 *   `<n>.json`. The highest `.json` counts, and it removes everything below it.
 *   So an answer never replaces that of a later request, and a request whose
 *   number is gone (overtaken, or the folder was lost) records nothing. A killed
 *   process leaves one `.wait` file that blocks nobody.
 * - No answer (offline, a timeout, a 5xx) changes no receipt, and a receipt that
 *   cannot be written never fails the command.
 *
 * @task T16860
 * @epic T15310
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { getMachineKeyPath } from '../crypto/credentials.js';
import { type Http, NexusError, type ResponseSchema } from './http.js';
import {
  type NexusTokenStore,
  nexusOriginKey,
  type SealedNexusSession,
} from './nexus-credentials.js';
import type { NexusDeviceStore, SealedNexusDevice } from './nexus-device.js';

/** Folder of the receipts, directly under the CLEO home. */
export const NEXUS_RECEIPT_DIR = 'nexus-receipts';

/** Format version of each receipt. */
export const NEXUS_RECEIPT_SCHEMA = 1;

/** How often a number is tried for; each miss means another process got one. */
const CLAIM_ATTEMPTS = 500;

const receiptSchema = z.object({
  version: z.literal(NEXUS_RECEIPT_SCHEMA),
  /**
   * The stored credential the question was asked with: its id, or a session's
   * creation time. Null after a sign-out ended and the entry holds none.
   */
  credential: z.string().nullable(),
  /** Public signing key of the local entry; null for a session. */
  signingPublicKey: z.string().nullable(),
  /** {@link nexusKeyMark} of the home that asked; null for a session. */
  keyMark: z.string().nullable(),
  /** The server's time of its answer, or this computer's when it sent none. */
  checkedAt: z.iso.datetime(),
  /** `device.state` as answered (`active`, `signed-out`, `revoked`), else null. */
  deviceState: z.string().nullable(),
  /** `device.certificateKeyVersion` as answered; null before the device is certified. */
  keyGeneration: z.number().int().nullable(),
  /** Why the server refused the credential (`details.reason` or `revokedReason`), else null. */
  refusal: z.string().nullable(),
});

/** One stored server answer. */
export type NexusReceipt = z.infer<typeof receiptSchema>;

/** The sign-in a folder of receipts belongs to. */
export interface NexusSignInSlot {
  /** API origin. */
  readonly origin: string;
  /** Account of the local entry; null for a session that never learned it. */
  readonly userId: string | null;
  /** Device of the local entry; null for a session. */
  readonly deviceId: string | null;
}

/** Who was asked about: a device credential or a session, with the store it came from. */
export type NexusCheckedCredential =
  | { readonly store: NexusDeviceStore; readonly device: SealedNexusDevice }
  | { readonly store: NexusTokenStore; readonly session: SealedNexusSession };

/** A claimed number; see {@link beginNexusCheck}. */
export interface NexusCheck {
  /** Folder of the sign-in. */
  readonly dir: string;
  /** The number. */
  readonly order: number;
  /** Written into the `.wait` file, so a number taken again after a loss is not ours. */
  readonly nonce: string;
}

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

/** A short word a server uses for a state or reason, such as `credential-expired`. */
const CODE = /^(?=.{1,40}$)[a-z]+(?:-[a-z]+)*$/;

/**
 * A mark of the key material that seals this home's device entries: a one-way
 * hash, so a copy of the files without the same machine key is noticed. Reads
 * two files and writes nothing.
 *
 * @param cleoHome - CLEO home to read.
 * @returns The mark, or `null` when the material is missing or unreadable.
 */
export function nexusKeyMark(cleoHome: string): string | null {
  try {
    return createHash('sha256')
      .update('cleo:nexus-receipt:v1\0')
      .update(readFileSync(getMachineKeyPath(cleoHome)))
      .update(readFileSync(join(cleoHome, 'global-salt')))
      .digest('hex');
  } catch {
    return null;
  }
}

function slotDir(cleoHome: string, { origin, userId, deviceId }: NexusSignInSlot): string {
  const name = createHash('sha256')
    .update(JSON.stringify([origin, userId, deviceId]))
    .digest('hex')
    .slice(0, 32);
  return join(cleoHome, NEXUS_RECEIPT_DIR, name);
}

/** The numbered files of a folder, highest first. Throws when it does not exist. */
function numbered(dir: string): Array<{ order: number; name: string; done: boolean }> {
  return readdirSync(dir)
    .flatMap((name) => {
      const m = /^(\d{1,15})\.(json|wait)$/.exec(name);
      return m ? [{ order: Number(m[1]), name, done: m[2] === 'json' }] : [];
    })
    .sort((a, b) => b.order - a.order);
}

function remove(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or the home is read-only.
  }
}

/** Claim the next number of a folder. Throws in a read-only home. */
function claim(dir: string): NexusCheck | null {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const nonce = randomUUID();
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
    const order = (numbered(dir)[0]?.order ?? 0) + 1;
    const path = join(dir, `${order}.wait`);
    try {
      writeFileSync(path, nonce, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'EEXIST') continue;
      throw err;
    }
    // A listing that was overtaken can give a number that is finished with; a higher one
    // that still waits began after this call did, so it does not matter.
    if (!numbered(dir).some((f) => f.done && f.order >= order)) return { dir, order, nonce };
    remove(path);
  }
  return null;
}

/** Turn a claimed number into a receipt; `null` stands for "nothing is known". */
function finish(check: NexusCheck, receipt: NexusReceipt | null): void {
  const waiting = join(check.dir, `${check.order}.wait`);
  let fd: number | undefined;
  try {
    // `r+` never creates: a number that was overtaken or lost stays gone.
    fd = openSync(waiting, 'r+');
    if (readFileSync(fd, 'utf8') !== check.nonce) return;
    // Longer than the nonce it overwrites.
    writeSync(fd, `${JSON.stringify({ receipt }).padEnd(check.nonce.length)}\n`, 0);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  renameSync(waiting, join(check.dir, `${check.order}.json`));
  const files = numbered(check.dir);
  const last = files.find((f) => f.done)?.order ?? 0;
  for (const f of files) if (f.order < last) remove(join(check.dir, f.name));
}

/** Give a number back after a request that taught nothing. */
function release(check: NexusCheck | null): void {
  if (check !== null) remove(join(check.dir, `${check.order}.wait`));
}

/**
 * The receipt of one sign-in. Read-only.
 *
 * @param cleoHome - CLEO home to read.
 * @param slot - The sign-in.
 * @returns The latest answer with its number, or `null` when there is none, the last
 *   one was about somebody else, or the file is damaged.
 */
export function readNexusReceipt(
  cleoHome: string,
  slot: NexusSignInSlot,
): (NexusReceipt & { readonly order: number }) | null {
  const dir = slotDir(cleoHome, slot);
  // A newer receipt can remove the file between the listing and the read.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const last = numbered(dir).find((f) => f.done);
      if (last === undefined) return null;
      const raw: unknown = JSON.parse(readFileSync(join(dir, last.name), 'utf8'));
      const { receipt } = z.object({ receipt: receiptSchema.nullable() }).parse(raw);
      return receipt && { ...receipt, order: last.order };
    } catch (err) {
      if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) return null;
    }
  }
  return null;
}

function slotOf(who: NexusCheckedCredential): NexusSignInSlot {
  return 'device' in who
    ? { origin: who.device.origin, userId: who.device.userId, deviceId: who.device.deviceId }
    : {
        origin: nexusOriginKey(who.session.apiUrl),
        userId: who.session.user?.id ?? null,
        deviceId: null,
      };
}

/**
 * Claim the number of a request. Call it before the request is sent, and pass
 * the result to {@link recordNexusAnswer} or {@link recordNexusRefusal} after it.
 *
 * @param who - The stored credential the request carries.
 * @returns The claim, or `null` when none could be made; then nothing is recorded.
 */
export function beginNexusCheck(who: NexusCheckedCredential): NexusCheck | null {
  try {
    if (!isAbsolute(who.store.location)) return null;
    return claim(slotDir(dirname(who.store.location), slotOf(who)));
  } catch {
    return null;
  }
}

/** What identifies the credential `who` names, or null when its store holds another by now. */
async function storedCredential(
  who: NexusCheckedCredential,
): Promise<Pick<NexusReceipt, 'credential' | 'signingPublicKey' | 'keyMark'> | null> {
  if ('device' in who) {
    const { origin, userId, deviceId } = who.device;
    const credential = who.device.unseal().current?.credentialId;
    const stored = who.store
      .storedSignIns()
      .find((d) => d.origin === origin && d.userId === userId && d.deviceId === deviceId);
    return stored && credential !== undefined && stored.credentialId === credential
      ? {
          credential,
          signingPublicKey: stored.signingPublicKey,
          keyMark: nexusKeyMark(dirname(who.store.location)),
        }
      : null;
  }
  const credential = who.session.createdAt;
  const stored = await who.store.get(nexusOriginKey(who.session.apiUrl));
  return stored?.createdAt === credential
    ? { credential, signingPublicKey: null, keyMark: null }
    : null;
}

/** A state or reason as the server sent it, or `other` for anything that is not a plain code. */
function codeOf(who: NexusCheckedCredential, value: string): string {
  const bearer = 'device' in who ? who.device.currentBearer() : who.session.bearer();
  return CODE.test(value) && !bearer?.includes(value) ? value : 'other';
}

/** What the server said, without the credential it is about. */
type Observation = Pick<NexusReceipt, 'checkedAt' | 'deviceState' | 'keyGeneration' | 'refusal'>;

async function save(
  who: NexusCheckedCredential,
  check: NexusCheck | null,
  seen: Observation | null,
): Promise<void> {
  if (check === null) return;
  try {
    const credential = await storedCredential(who);
    if (credential === null) release(check);
    else finish(check, seen && { version: NEXUS_RECEIPT_SCHEMA, ...credential, ...seen });
  } catch {
    // Overtaken, a lost folder or a damaged home must not fail the command that asked.
  }
}

/**
 * Keep what the server answered about the caller. An answer about another
 * account, device or key proves nothing about this sign-in: under its number
 * only "nothing is known" is kept.
 *
 * @param who - The stored credential the question was asked with.
 * @param check - The request's claim ({@link beginNexusCheck}).
 * @param answer - The `data` of the answer. One that names no user is ignored.
 */
export async function recordNexusAnswer(
  who: NexusCheckedCredential,
  check: NexusCheck | null,
  answer: unknown,
): Promise<void> {
  const parsed = answerSchema.safeParse(answer);
  if (!parsed.success) {
    release(check);
    return;
  }
  const { serverTime, user, device } = parsed.data;
  const { userId } = slotOf(who);
  const key = 'device' in who ? (who.device.unseal().keys?.signing.publicKey ?? null) : null;
  const other =
    (userId !== null && user.id !== userId) ||
    ('device' in who &&
      device &&
      (device.deviceId !== who.device.deviceId || (device.signingPublicKey ?? key) !== key));
  await save(
    who,
    check,
    other
      ? null
      : {
          checkedAt: serverTime ?? new Date().toISOString(),
          deviceState: device ? codeOf(who, device.state) : null,
          keyGeneration: device?.certificateKeyVersion ?? null,
          refusal: null,
        },
  );
}

/**
 * Keep a server refusal of the stored credential: a 401 that names its reason,
 * or a 403 `device-not-enrolled`. Anything else teaches nothing about the
 * sign-in and is ignored.
 *
 * @param who - The stored credential the question was asked with.
 * @param check - The request's claim ({@link beginNexusCheck}).
 * @param err - What the request threw.
 */
export async function recordNexusRefusal(
  who: NexusCheckedCredential,
  check: NexusCheck | null,
  err: unknown,
): Promise<void> {
  const details = err instanceof NexusError ? err.details : undefined;
  const reason = details?.['reason'];
  const status = err instanceof NexusError ? err.status : 0;
  if (
    typeof reason !== 'string' ||
    (status !== 401 && !(status === 403 && reason === 'device-not-enrolled'))
  ) {
    release(check);
    return;
  }
  const why = details?.['revokedReason'];
  await save(who, check, {
    checkedAt: new Date().toISOString(),
    deviceState: null,
    keyGeneration: null,
    refusal: codeOf(who, reason === 'credential-revoked' && typeof why === 'string' ? why : reason),
  });
}

/**
 * Keep the end of this computer's sign-in: a sign-out the server confirmed, or
 * one for which it refused every stored credential as dead. Ignored while the
 * entry still holds any credential, such as one of a newer sign-in.
 *
 * @param store - The device store the entry is in.
 * @param slot - The signed-out entry.
 * @param confirmed - Whether the server confirmed the sign-out itself.
 */
export function recordNexusSignOut(
  store: NexusDeviceStore,
  slot: NexusSignInSlot,
  confirmed: boolean,
): void {
  try {
    const entry = store
      .storedSignIns()
      .find(
        (d) => d.origin === slot.origin && d.userId === slot.userId && d.deviceId === slot.deviceId,
      );
    if (entry === undefined || entry.holdsCredential) return;
    const cleoHome = dirname(store.location);
    const check = claim(slotDir(cleoHome, slot));
    if (check === null) return;
    finish(check, {
      version: NEXUS_RECEIPT_SCHEMA,
      credential: null,
      signingPublicKey: entry.signingPublicKey,
      keyMark: nexusKeyMark(cleoHome),
      checkedAt: new Date().toISOString(),
      deviceState: confirmed ? 'signed-out' : null,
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
  const check = beginNexusCheck(who);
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
    await recordNexusRefusal(who, check, err);
    throw err;
  }
  if (ACCOUNT_ROUTE.test(path)) await recordNexusAnswer(who, check, raw);
  else release(check);
  return answer;
}
