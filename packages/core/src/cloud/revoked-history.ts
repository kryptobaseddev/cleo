/**
 * Keep the history of a signed-out device readable (T16325).
 *
 * A revoked key counts only up to the pins of a signed revocation record (cleo-nexus
 * docs/security/e2e-keys.md, "Revocation"). Without one, a new device refuses everything the lost
 * laptop wrote. This module writes that record: it verifies the revoked keys' history over every
 * stream of the account, asks, certifies this device and signs the pins it verified.
 *
 * All or nothing: pins only ever narrow, so a record that misses a stream, or stops short in one,
 * would lock that history out for good. When a stream cannot be verified to its end, nothing is written.
 *
 * @task T16325
 * @epic T12322
 */

import type { Checkpoint, RevocationPins } from '@cleocode/contracts/cloud';
import { ListCheckpointsResult } from '@cleocode/contracts/cloud';
import { nexusProjectKeysSchema } from '@cleocode/contracts/nexus-vault.js';
import { z } from 'zod';
import {
  cursorFromCheckpoint,
  initialPullCursor,
  isClientRefusal,
  Journal,
  revocationPins,
} from './journal.js';
import { createDeviceRevocation, signerKeys, type TrustedSigners } from './keys.js';
import { NexusAccountError } from './nexus-auth.js';
import { listNexusCloudDevices, listNexusCloudProjects } from './nexus-cloud.js';
import {
  connectNexusVault,
  type NexusAccountKey,
  type NexusVaultConnection,
  type NexusVaultOptions,
  nexusHomeDataKey,
  nexusProjectDataKey,
  unlockNexusAccountKey,
} from './nexus-vault-keys.js';
import { homeStream, projectStream } from './streams.js';

/** The flag that stands for the answer "yes" where no person can be asked. */
export const ACCEPT_SIGNED_OUT_FLAG = '--accept-signed-out-devices';

/** One signed-out key whose history this device verified. */
export interface SignedOutHistory {
  readonly deviceId: string;
  /** The device's name, or `null` when the server does not tell it. */
  readonly name: string | null;
  /** Last time the server saw the device, or `null`. */
  readonly lastSeenAt: string | null;
  /** Streams (the home store and projects) it wrote to. */
  readonly streams: readonly string[];
  /** Snapshots in its name that do not verify; they stay refused, also after a yes. */
  readonly refusedSnapshots: number;
}

/** Asks the person whether to accept the history; resolves `true` only on a yes. */
export type ConfirmSignedOutHistory = (found: readonly SignedOutHistory[]) => Promise<boolean>;

/** What the server's own listing says a stream holds. */
interface StreamHead {
  readonly headSeq: number;
  readonly headCheckpointId: string | null;
}

interface VerifiedStream {
  readonly streamId: string;
  readonly cursor: ReturnType<typeof initialPullCursor>;
  readonly checkpoints: readonly Checkpoint[];
  /** Listed checkpoints that do not verify. */
  readonly refused: readonly Checkpoint[];
}

/** The certified keys without a record: revoked, or replaced by a newer key of the same device. */
function pendingKeys(signers: TrustedSigners): { deviceId: string; publicKey: Uint8Array }[] {
  return [...signers.keys()].flatMap((deviceId) =>
    signerKeys(signers, deviceId)
      .filter((k) => k.pending === true)
      .map((k) => ({ deviceId, publicKey: k.publicKey })),
  );
}

/** Whether `signers`, read with `includePending`, holds a key whose history nobody accepted yet. */
export const hasPendingKeys = (signers: TrustedSigners): boolean => pendingKeys(signers).length > 0;

/**
 * Whether a restore needs history nobody accepted yet: its snapshot, or a change after it that the restore
 * applies, verifies only under a pending key. Decided by the key that made each signature, never by the
 * device an object names. The restore itself then reads with recorded trust only, so a "no" here grants
 * nothing: what the server shows later under a pending key is refused.
 *
 * @param journal - Reads the stream to restore.
 * @param signers - The account's signers, read with `includePending`.
 * @param checkpoint - The snapshot to restore, as the server lists it.
 * @param headSeq - The stream's head when the restore also applies the changes after the snapshot, else `null`.
 * @returns True when the person has to be asked first.
 */
export async function needsSignedOutHistory(
  journal: Journal,
  signers: TrustedSigners,
  checkpoint: Checkpoint,
  headSeq: number | null,
): Promise<boolean> {
  const recorded: TrustedSigners = new Map(
    [...signers.keys()].map((id) => [id, signerKeys(signers, id).filter((k) => !k.pending)]),
  );
  const verifies = (trusted: TrustedSigners) => {
    try {
      journal.verifyCheckpoint(checkpoint, trusted);
      return true;
    } catch {
      return false;
    }
  };
  if (!verifies(recorded)) return verifies(signers);
  if (headSeq === null) return false;
  let cursor = cursorFromCheckpoint(checkpoint);
  while (cursor.after < headSeq) {
    try {
      const page = await journal.pull(cursor, recorded);
      if (page.segments.length === 0) return false;
      cursor = page.cursor;
    } catch (err) {
      // Not a refusal: the network or the server failed, which says nothing about a key.
      if (!isClientRefusal(err)) throw err;
      try {
        await journal.pull(cursor, signers);
        return true;
      } catch (again) {
        if (!isClientRefusal(again)) throw again;
        // It verifies under no key of the account. The restore meets it again and says so.
        return false;
      }
    }
  }
  return false;
}

/**
 * Verify a stream from its newest trusted checkpoint to its head. Throws when any part does not verify, or
 * when the server shows less than `head`: a 404 or a cut answer is not an empty stream.
 */
async function verifyStream(
  conn: NexusVaultConnection,
  streamId: string,
  key: Buffer,
  signers: TrustedSigners,
  head: StreamHead,
): Promise<VerifiedStream> {
  const journal = new Journal({
    http: conn.http,
    streamId,
    // Reads only: this device has no replica on most of these streams.
    replicaId: '00000000-0000-7000-8000-000000000000',
    deviceId: conn.deviceId,
    signing: conn.keys.signing,
    key,
    fetch: conn.blobFetch,
  });
  const listed = await conn.find(
    `/v1/streams/${encodeURIComponent(streamId)}/checkpoints`,
    ListCheckpointsResult,
  );
  if (listed === null && (head.headSeq > 0 || head.headCheckpointId !== null))
    throw new Error('Cleo Nexus did not find it, although it lists data there');
  const all = listed?.checkpoints ?? [];
  if (
    head.headCheckpointId !== null &&
    !all.some((cp) => cp.checkpointId === head.headCheckpointId)
  )
    throw new Error('Cleo Nexus left out its newest snapshot');
  // A checkpoint that does not verify is worth nothing to anyone; the walk to the head below decides.
  const verifies = (cp: Checkpoint) => {
    try {
      journal.verifyCheckpoint(cp, signers);
      return true;
    } catch {
      return false;
    }
  };
  const checkpoints = all.filter(verifies);
  const refused = all.filter((cp) => !checkpoints.includes(cp));
  const newest = checkpoints.reduce<Checkpoint | null>(
    (best, cp) => (best === null || cp.coversSeq > best.coversSeq ? cp : best),
    null,
  );
  let cursor = newest ? cursorFromCheckpoint(newest) : initialPullCursor();
  // The listing says nobody wrote here yet.
  if (listed === null) return { streamId, cursor, checkpoints, refused };
  for (;;) {
    const page = await journal.pull(cursor, signers);
    cursor = page.cursor;
    if (cursor.after >= Math.max(page.head, head.headSeq))
      return { streamId, cursor, checkpoints, refused };
    if (page.segments.length === 0) throw new Error('Cleo Nexus left out its newest changes');
  }
}

/** The part of `GET /v1/whoami` that says whether this device is held to some projects. */
const whoamiPolicySchema = z.looseObject({
  device: z
    .looseObject({
      policy: z.looseObject({ projectIds: z.array(z.string()).nullish() }).nullish(),
    })
    .nullish(),
});

/** The part of `GET /v1/account/me` that says what the home stream holds; null while there is none. */
const homeHeadSchema = z.looseObject({
  homeStream: z
    .looseObject({ headSeq: z.number(), headCheckpointId: z.string().nullable() })
    .nullable(),
});

const NOTHING_YET: StreamHead = { headSeq: 0, headCheckpointId: null };

const refusal = (message: string, fix: string) =>
  new NexusAccountError('E_NEXUS_SIGNED_OUT_HISTORY', message, fix);

/** Every stream of the account with its key. A list the server cut short is a refusal, not a guess. */
async function accountStreams(
  conn: NexusVaultConnection,
  masterKey: Buffer,
  opts: NexusVaultOptions,
): Promise<{ streamId: string; key: Buffer; head: StreamHead }[]> {
  // A device held to some projects does not see the others, and its pins would lock them out.
  const { device } = await conn.call('GET', '/v1/whoami', whoamiPolicySchema);
  if (device?.policy?.projectIds) {
    throw refusal(
      'this device may use only some of your projects, so it cannot check everything the signed-out device wrote; nothing was changed',
      'allow it all projects in Cleo Nexus, under Devices, or run the command on a device without that limit',
    );
  }
  const listed = await listNexusCloudProjects({ ...opts, apiUrl: conn.apiUrl });
  const { truncated, projectsTruncated, pageLimitReached } = listed.paging;
  if (truncated || projectsTruncated || pageLimitReached) {
    throw refusal(
      'the list of your projects is incomplete, so the history of the signed-out device cannot be checked in all of them; nothing was changed',
      'run the command again; if it stays like this, report it',
    );
  }
  const home = await conn.call('GET', '/v1/account/me', homeHeadSchema);
  const streams = [
    {
      streamId: homeStream(conn.userId),
      key: nexusHomeDataKey(masterKey),
      head: home.homeStream ?? NOTHING_YET,
    },
  ];
  for (const { projectId, headSeq, headCheckpointId } of listed.projects) {
    const key = await nexusProjectDataKey(conn, masterKey, projectId, false);
    if (key !== null) {
      if (headSeq === undefined || headCheckpointId === undefined) {
        throw refusal(
          `Cleo Nexus does not say what project ${projectId} holds, so its history cannot be checked to the end; nothing was changed`,
          'run the command again; if it stays like this, report it',
        );
      }
      const head = { headSeq: headSeq ?? 0, headCheckpointId };
      streams.push({ streamId: projectStream(projectId), key, head });
      continue;
    }
    // Without a key of this account no device of this account ever wrote there. The server must say so
    // itself: a 404 is no answer, and a key that shows up now was missed before.
    const path = `/v1/projects/${encodeURIComponent(projectId)}/keys`;
    const said = await conn.call('GET', path, nexusProjectKeysSchema).catch(() => null);
    if (said?.keys.length !== 0) {
      throw refusal(
        `the key of project ${projectId} could not be read; nothing was changed`,
        'run the command again; if it stays like this, report it',
      );
    }
  }
  return streams;
}

/**
 * Accept the history of this account's signed-out devices, after a yes.
 *
 * Order: verify everything, show, ask, certify this device, write the records. A "no", or a stream that
 * does not verify, leaves the account as it was. A failed write can be repeated: a record that was
 * written is no longer pending, and the same record again changes nothing.
 *
 * @param conn - A vault connection.
 * @param account - The account key, read with `includePending`. Its signers never leave this function's checks.
 * @param opts - `confirm` asks the person; without it nothing is accepted. `onCheck` hears how many streams
 *   are read before that, which can take a while.
 * @returns The devices whose history was accepted; empty when there was nothing to accept.
 * @throws {NexusAccountError} `E_NEXUS_SIGNED_OUT_HISTORY` when nobody could be asked, the answer was no,
 *   or a stream could not be verified.
 */
export async function acceptSignedOutHistory(
  conn: NexusVaultConnection,
  account: NexusAccountKey,
  opts: NexusVaultOptions & {
    confirm?: ConfirmSignedOutHistory;
    onCheck?: (streams: number) => void;
  } = {},
): Promise<readonly SignedOutHistory[]> {
  const { confirm, onCheck, ...cloud } = opts;
  const pending = pendingKeys(account.signers);
  if (pending.length === 0) return [];

  const streams = await accountStreams(conn, account.masterKey, cloud);
  onCheck?.(streams.length);
  const verified: VerifiedStream[] = [];
  for (const { streamId, key, head } of streams) {
    try {
      verified.push(await verifyStream(conn, streamId, key, account.signers, head));
    } catch (err) {
      throw refusal(
        `the history of a signed-out device could not be checked in ${streamId}: ${err instanceof Error ? err.message : String(err)}; nothing was changed`,
        'run the command again; if it fails the same way, report the message: accepting a part would lock out the rest for good',
      );
    }
  }

  const wrote = pending
    .map((key) => ({ ...key, pins: revocationPins(key.deviceId, verified) }))
    .filter(
      ({ pins }) => Object.keys(pins.replicas).length + Object.keys(pins.checkpoints).length > 0,
    );
  const streamsOf = (deviceId: string) =>
    verified
      .filter(
        (s) =>
          s.checkpoints.some((cp) => cp.deviceId === deviceId) ||
          Object.values(s.cursor.replicas).some((r) => r.deviceId === deviceId),
      )
      .map((s) => s.streamId);
  if (wrote.length === 0) return [];

  const devices = new Map(
    (await listNexusCloudDevices({ ...cloud, apiUrl: conn.apiUrl, state: 'all' })).devices.map(
      (d) => [d.deviceId, d],
    ),
  );
  const found = [...new Set(wrote.map((k) => k.deviceId))].map((deviceId) => ({
    deviceId,
    name: devices.get(deviceId)?.name ?? null,
    lastSeenAt: devices.get(deviceId)?.lastSeenAt ?? null,
    streams: streamsOf(deviceId),
    refusedSnapshots: verified.flatMap((s) => s.refused).filter((cp) => cp.deviceId === deviceId)
      .length,
  }));
  const names = found.map((d) => d.name ?? d.deviceId).join(', ');
  if (confirm === undefined) {
    throw refusal(
      `this backup was written by a device that is signed out (${names}), and nobody confirmed yet that its history is yours`,
      `run the command in a terminal to be asked; or, if you know the device, run \`cleo cloud devices ${ACCEPT_SIGNED_OUT_FLAG}\` and then this command again`,
    );
  }
  if (!(await confirm(found))) {
    throw refusal(
      `the history of ${names} was not accepted; nothing was changed`,
      'run the command again when you know the device',
    );
  }

  // Only a certified, live device may set pins, so this device is certified first.
  await unlockNexusAccountKey(conn);
  for (const { deviceId, publicKey, pins } of wrote)
    await writeRecord(conn, deviceId, publicKey, pins);
  return found;
}

/**
 * `cleo cloud devices --accept-signed-out-devices`: the same for a machine that already holds the data and
 * stopped at a signed-out device's changes.
 *
 * @param opts - Connection options and `confirm`.
 * @returns The devices whose history was accepted.
 */
export async function acceptSignedOutDevices(
  opts: NexusVaultOptions & {
    confirm?: ConfirmSignedOutHistory;
    onCheck?: (streams: number) => void;
  } = {},
): Promise<readonly SignedOutHistory[]> {
  const conn = await connectNexusVault(opts);
  const account = await unlockNexusAccountKey(conn, { readOnly: true, includePending: true });
  return acceptSignedOutHistory(conn, account, opts);
}

async function writeRecord(
  conn: NexusVaultConnection,
  deviceId: string,
  signingPublicKey: Uint8Array,
  pins: RevocationPins,
): Promise<void> {
  await conn.call(
    'POST',
    `/v1/devices/${encodeURIComponent(deviceId)}/revocations`,
    z.looseObject({}),
    createDeviceRevocation({
      userId: conn.userId,
      revoked: { deviceId, signingPublicKey },
      pins,
      signer: { deviceId: conn.deviceId, signing: conn.keys.signing },
    }),
  );
}
