/**
 * Cleo Nexus device credential rotation: `cleo cloud rotate` (cleo-nexus
 * device contract §2.5, E8 `POST /v1/devices/self/credential/rotate`, T14873).
 *
 * The client mints the new credential and sends only its hash, so a lost
 * response never locks the device out:
 *
 * 1. Under the store lock, an existing `pending` credential (an interrupted
 *    earlier run) is replayed; otherwise a new `cnx_d1_` token (32 random
 *    bytes, base64url) is minted and persisted as `pending`
 *    ({@link applyPendingRotation}). The lock is released before any call.
 * 2. E8 is sent with the current credential and `newTokenHash`, the sha256
 *    hex of the new token, exactly as the server hashes it.
 * 3. On 200 (fresh or `replayed`), `pending` is promoted to `current` with the
 *    returned credential id ({@link applyPromotePending}, compare-and-swap),
 *    then the new credential is used once (`GET /v1/account/me`), which ends
 *    the old credential's grace window on the server.
 * 4. On 409 `rotation-conflict`, `pending` is dropped and
 *    `E_NEXUS_ROTATION_CONFLICT` is thrown: another copy of this credential
 *    rotated it.
 * 5. On no answer (network, timeout, 5xx, 429), `pending` is kept, so the
 *    next run replays the same token.
 *
 * No function here logs, and no result or error carries a token.
 *
 * @task T14873
 */

import { createHash, randomBytes } from 'node:crypto';
import type { NexusDeviceRotateResult } from '@cleocode/contracts';
import { nexusAccountMeSchema } from '@cleocode/contracts/nexus-account.js';
import { z } from 'zod';
import { type FetchLike, Http, NexusError } from './http.js';
import { NexusAccountError, resolveNexusApiUrl } from './nexus-auth.js';
import {
  applyDropPending,
  applyPendingRotation,
  applyPromotePending,
  maskNexusDeviceCredential,
  NexusDeviceStore,
} from './nexus-device.js';
import { ensureNexusDeviceCredential, type NexusDeviceFlowOptions } from './nexus-enrol.js';

/** Options for {@link rotateNexusDeviceCredential}. */
export interface NexusDeviceRotateOptions extends NexusDeviceFlowOptions {
  /** The Nexus user whose credential to rotate; default: the only one on the origin. */
  userId?: string;
  /** Attempts for E8 on a network error, 5xx or 429 (E8 is replay-safe). Default 2. */
  maxAttempts?: number;
  /** Random source for the new token (tests). */
  random?: (size: number) => Buffer;
}

/**
 * Mint a device credential: `cnx_d1_` plus 32 random bytes as base64url (43 characters).
 *
 * @param random - Random source.
 * @returns The plaintext token. Never log it.
 */
export function mintNexusDeviceCredential(random: (size: number) => Buffer = randomBytes): string {
  return `cnx_d1_${random(32).toString('base64url')}`;
}

/**
 * The hash E8 expects for a new credential: sha256 hex of the token, the same
 * function the server stores (`hashDeviceCredential`).
 *
 * @param token - Plaintext credential.
 * @returns 64 lowercase hex characters.
 */
export function hashNexusDeviceCredential(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The subset of the E8 answer the client reads. */
const rotateAnswerSchema = z.looseObject({
  credential: z.looseObject({ credentialId: z.string().uuid() }),
  previousValidUntil: z.string(),
  replayed: z.boolean(),
});

/** What the locked prepare step read or wrote. Holds tokens: never print it. */
interface Prepared {
  readonly deviceId: string;
  readonly currentToken: string;
  readonly newToken: string;
  readonly resumed: boolean;
}

/**
 * Rotate this machine's Cleo Nexus device credential through E8.
 *
 * @param opts - API URL, account, stores and test overrides.
 * @returns The new credential id and masked previews; never a token.
 * @throws {NexusAccountError} `E_NEXUS_NOT_SIGNED_IN` without a credential,
 *   `E_NEXUS_ROTATION_CONFLICT` on 409 (pending dropped),
 *   `E_NEXUS_UNREACHABLE` when E8 got no answer (pending kept for a replay),
 *   `E_NEXUS_ROTATION_UNCONFIRMED` when the current credential is refused
 *   after an earlier run may have rotated it (pending kept).
 */
export async function rotateNexusDeviceCredential(
  opts: NexusDeviceRotateOptions = {},
): Promise<NexusDeviceRotateResult> {
  const apiUrl = resolveNexusApiUrl(opts.apiUrl);
  const devices = opts.deviceStore ?? new NexusDeviceStore();
  const fetch: FetchLike =
    opts.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
  const now = opts.now ?? (() => new Date());
  const handle = await ensureNexusDeviceCredential({ ...opts, apiUrl, deviceStore: devices });
  const userId = handle.device.userId;
  const warnings = [...handle.warnings];
  const notSignedIn = (): NexusAccountError =>
    new NexusAccountError(
      'E_NEXUS_NOT_SIGNED_IN',
      `not signed in to Cleo Nexus at ${apiUrl}`,
      'run `cleo login nexus`',
    );

  // 1. Persist (or find) the pending credential under the lock; no call inside it.
  const prepared = await devices.update((tx): Prepared | null => {
    const entry = tx.get(apiUrl, userId);
    if (entry?.current == null) return null;
    if (entry.pending) {
      return {
        deviceId: entry.deviceId,
        currentToken: entry.current.token,
        newToken: entry.pending.token,
        resumed: true,
      };
    }
    const newToken = mintNexusDeviceCredential(opts.random);
    tx.set(apiUrl, userId, applyPendingRotation(entry, newToken, now()));
    return {
      deviceId: entry.deviceId,
      currentToken: entry.current.token,
      newToken,
      resumed: false,
    };
  });
  if (prepared === null) throw notSignedIn();
  const { newToken, currentToken } = prepared;

  const dropPending = () =>
    devices.update((tx) => {
      const entry = tx.get(apiUrl, userId);
      if (entry !== null) tx.set(apiUrl, userId, applyDropPending(entry, newToken));
    });

  // 2. E8 with the current credential and the new token's hash.
  let answer: z.infer<typeof rotateAnswerSchema>;
  try {
    const http = new Http({
      baseUrl: apiUrl,
      token: currentToken,
      fetch,
      maxAttempts: opts.maxAttempts ?? 2,
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
    answer = await http.request('POST', '/v1/devices/self/credential/rotate', rotateAnswerSchema, {
      newTokenHash: hashNexusDeviceCredential(newToken),
    });
  } catch (err) {
    if (err instanceof NexusError && err.status === 409) {
      await dropPending();
      throw new NexusAccountError(
        'E_NEXUS_ROTATION_CONFLICT',
        `Cleo Nexus refused the rotation of device ${prepared.deviceId}: this credential was already rotated to another token (rotation-conflict), so another copy of it exists; the new credential was discarded`,
        `revoke device ${prepared.deviceId} on cleocode.dev (Devices), then run \`cleo login nexus\``,
      );
    }
    if (err instanceof NexusError && err.status === 401) {
      // A fresh token the server never saw can go; a replayed one may be the
      // device's only live credential (an earlier run's lost 200), so it stays.
      if (!prepared.resumed) {
        await dropPending();
        throw notSignedIn();
      }
      throw new NexusAccountError(
        'E_NEXUS_ROTATION_UNCONFIRMED',
        `the current credential of device ${prepared.deviceId} is no longer accepted (${err.code}) and the rotation an earlier run started cannot be confirmed; the pending credential was kept`,
        'run `cleo logout nexus`, then `cleo login nexus`',
      );
    }
    const detail =
      err instanceof NexusError
        ? err.code === 'E_NETWORK'
          ? 'no answer'
          : `HTTP ${err.status} ${err.code}`
        : err instanceof Error
          ? err.message
          : String(err);
    throw new NexusAccountError(
      'E_NEXUS_UNREACHABLE',
      `the rotation of device ${prepared.deviceId} was not confirmed by Cleo Nexus (${detail}); the new credential was kept as pending`,
      'run `cleo cloud rotate` again; it replays the same pending credential',
    );
  }

  // 3. Promote pending to current (CAS on the token).
  const promoted = await devices.update((tx) => {
    const entry = tx.get(apiUrl, userId);
    if (entry === null) return false;
    const next = applyPromotePending(entry, newToken, answer.credential.credentialId);
    if (next === entry) return false;
    tx.set(apiUrl, userId, next);
    return true;
  });
  if (!promoted) {
    warnings.push(
      'the local device entry changed while the rotation was in flight (a login or logout?); the new credential was not stored as current',
    );
  }

  // 4. Use the new credential once, which ends the old one's grace window.
  let previousEnded = false;
  if (promoted) {
    try {
      const http = new Http({ baseUrl: apiUrl, token: newToken, fetch, maxAttempts: 2 });
      await http.request('GET', '/v1/account/me', nexusAccountMeSchema);
      previousEnded = true;
    } catch (err) {
      const detail = err instanceof NexusError ? `HTTP ${err.status} ${err.code}` : 'no answer';
      warnings.push(
        `the new credential is stored but its first use failed (${detail}); the old credential stays valid until ${answer.previousValidUntil} at the latest`,
      );
    }
  }

  return {
    apiUrl,
    userId,
    deviceId: prepared.deviceId,
    credentialId: answer.credential.credentialId,
    credentialPreview: maskNexusDeviceCredential(newToken),
    previousPreview: maskNexusDeviceCredential(currentToken),
    resumed: prepared.resumed,
    replayed: answer.replayed,
    previousEnded,
    previousValidUntil: answer.previousValidUntil,
    warnings,
  };
}
