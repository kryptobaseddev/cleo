/**
 * `cleo cloud repair start|finish` (T16391): keep every other computer from writing to a project
 * while this one repairs its data, then upload the repaired store and let the others go on.
 *
 * The hold id is a secret between this computer and Cleo Nexus. It is kept in a file only this user
 * can read, under the cache, which no snapshot, backup or export carries.
 *
 * @task T16391
 * @module cloud/nexus-repair-hold
 */

import { hash, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { CloudRepairResult, NexusSyncHold } from '@cleocode/contracts';
import { nexusCloudStatusSchema, nexusSyncHoldSchema } from '@cleocode/contracts/nexus-cloud.js';
import { z } from 'zod';
import { getCleoHome, resolveOrCwd } from '../paths.js';
import { syncHoldLine } from '../store/sync/hold.js';
import { writeFileAtomic } from '../tools/fs.js';
import { NexusError } from './http.js';
import { NexusAccountError } from './nexus-auth.js';
import { nexusQueryPath } from './nexus-cloud.js';
import { nexusApiErrorToAccountError } from './nexus-enrol.js';
import { readNexusProjectLink } from './nexus-link-file.js';
import {
  isStreamHeadCheckpoint,
  type NexusVaultCommandOptions,
  pushNexusVault,
} from './nexus-vault.js';
import { connectNexusVault, type NexusVaultConnection } from './nexus-vault-keys.js';
import { RepairUpload } from './repair-upload.js';
import { serverHold } from './sync-hold.js';

/** What this computer keeps of its repair. */
const savedRepairSchema = z.object({
  holdId: z.uuid(),
  /** The hold's date as Cleo Nexus answered it; `null` while no answer arrived. */
  since: z.string().nullable(),
  /** The repaired state is confirmed on Cleo Nexus; only the release is left. */
  uploaded: z.string().nullable(),
  deviceId: z.string(),
  storeRoot: z.string(),
});
type SavedRepair = z.infer<typeof savedRepairSchema>;

const patchedProjectSchema = z.looseObject({
  project: z.looseObject({ syncHold: nexusSyncHoldSchema }),
});

/** Options of {@link startCloudRepair} and {@link finishCloudRepair}. */
export type CloudRepairOptions = Omit<NexusVaultCommandOptions, 'scope'> & {
  /** Push the journal although `sync.push` is unreleased (tests only). Never set from user input. */
  readonly allowUnreleased?: boolean;
};

interface Repair {
  readonly conn: NexusVaultConnection;
  readonly projectId: string;
  readonly storeRoot: string;
  readonly file: string;
  readonly saved: SavedRepair | null;
}

const refused = (message: string, fix: string): NexusAccountError =>
  new NexusAccountError('E_NEXUS_SYNC_REFUSED', message, fix);

async function openRepair(opts: CloudRepairOptions): Promise<Repair> {
  const conn = await connectNexusVault(opts);
  const storeRoot = resolve(resolveOrCwd(opts.projectRoot));
  const link = readNexusProjectLink(storeRoot, conn.apiUrl);
  if (link === null) {
    throw new NexusAccountError(
      'E_NEXUS_VAULT_NOT_LINKED',
      'this project is not linked to Cleo Nexus',
      'run `cleo project link`',
    );
  }
  const projectId = link.remoteProjectId;
  const key = hash('sha256', JSON.stringify([new URL(conn.apiUrl).origin, projectId]));
  const file = join(getCleoHome(), 'cache', 'repair-hold', `${key}.json`);
  let text: string | null = null;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err;
  }
  let saved: SavedRepair | null = null;
  if (text !== null) {
    try {
      saved = savedRepairSchema.parse(JSON.parse(text));
    } catch {
      // The content stays out of the message: it may hold the id.
      throw refused(
        `this computer's record of its repair cannot be read (${file})`,
        'end the hold in Cleo Nexus on the page of the project, remove that file, then run `cleo cloud repair start`',
      );
    }
    if (saved.deviceId !== conn.deviceId || saved.storeRoot !== storeRoot) {
      throw refused(
        `a repair of this project was started from ${saved.storeRoot}${saved.deviceId === conn.deviceId ? '' : ' under another sign-in'}`,
        'finish it there',
      );
    }
  }
  return { conn, projectId, storeRoot, file, saved };
}

const save = async (r: Repair, saved: SavedRepair): Promise<void> => {
  await writeFileAtomic({ path: r.file, content: `${JSON.stringify(saved)}\n`, mode: 0o600 });
};

const statusOf = (r: Repair) =>
  r.conn.find(nexusQueryPath('/v1/status', { projectId: r.projectId }), nexusCloudStatusSchema);

/** Change the hold; a conflict answers its reason, every other failure throws. */
async function patchHold(
  r: Repair,
  syncHold: Readonly<Record<string, unknown>>,
): Promise<NexusSyncHold | 'sync-held' | 'sync-hold-changed'> {
  try {
    const path = `/v1/projects/${encodeURIComponent(r.projectId)}`;
    return (await r.conn.raw('PATCH', path, patchedProjectSchema, { syncHold })).project.syncHold;
  } catch (err) {
    const reason = err instanceof NexusError && err.status === 409 ? err.details?.['reason'] : null;
    if (reason === 'sync-held' || reason === 'sync-hold-changed') return reason;
    throw nexusApiErrorToAccountError(err);
  }
}

/**
 * Put the project on hold for a repair on this computer. Every other computer, and the ordinary sync
 * of this one, keeps its changes until {@link finishCloudRepair}. A lost answer is asked again with
 * the same id on the next run.
 *
 * @param opts - The project root and overrides.
 * @returns The hold.
 * @throws {NexusAccountError} `E_NEXUS_SYNC_REFUSED` when the server does not enforce holds or the
 *   project is already on hold, `E_NEXUS_VAULT_NOT_LINKED`, or a mapped API error.
 */
export async function startCloudRepair(opts: CloudRepairOptions = {}): Promise<CloudRepairResult> {
  const r = await openRepair(opts);
  const project = (await statusOf(r))?.project;
  // A hold that is only shown would not keep the others out.
  if (project?.syncHoldEnforced !== true) {
    throw refused(
      'Cleo Nexus does not say that it enforces holds, so other computers could write during the repair',
      'nothing was changed; the repair needs a Cleo Nexus server that enforces holds',
    );
  }
  const now = project.syncHold && project.syncHold !== 'unreadable' ? project.syncHold : null;
  const result = (status: 'started' | 'already', since: string): CloudRepairResult => ({
    apiUrl: r.conn.apiUrl,
    projectId: r.projectId,
    status,
    since,
    checkpointId: null,
    warnings: [...r.conn.warnings],
  });
  let saved = r.saved;
  if (saved?.since) {
    if (now?.held === true && now.since === saved.since) return result('already', saved.since);
    // That repair is over. Its id is used up.
    saved = null;
  }
  if (saved === null) {
    if (now?.held === true) {
      throw refused(syncHoldLine(serverHold(now)), 'the repair can start when that hold has ended');
    }
    saved = {
      holdId: randomUUID(),
      since: null,
      uploaded: null,
      deviceId: r.conn.deviceId,
      storeRoot: r.storeRoot,
    };
    // Before it is sent: a lost answer must not leave a hold nobody has the id of.
    await save(r, saved);
  }
  const hold = await patchHold(r, { held: true, reason: 'repair', holdId: saved.holdId });
  if (hold === 'sync-held') {
    throw refused(
      'another hold on this project was set first',
      'see it with `cleo cloud status`; the repair can start when it has ended',
    );
  }
  if (hold === 'sync-hold-changed' || hold.since === null) {
    await rm(r.file, { force: true });
    throw refused(
      'the hold of an earlier try has already ended',
      'run `cleo cloud repair start` to set a new one',
    );
  }
  await save(r, { ...saved, since: hold.since });
  return result('started', hold.since);
}

/**
 * Upload the repaired store under this computer's hold, make sure Cleo Nexus has it, then end the
 * hold. Any failure leaves the hold in force and may be run again.
 *
 * @param opts - The project root and overrides.
 * @returns The confirmed snapshot.
 * @throws {NexusAccountError} `E_NEXUS_SYNC_REFUSED` when no repair was started here or its hold is
 *   not in force, or whatever stopped the upload.
 */
export async function finishCloudRepair(opts: CloudRepairOptions = {}): Promise<CloudRepairResult> {
  const r = await openRepair(opts);
  const { saved } = r;
  if (!saved?.since) {
    throw refused(
      'no repair of this project was started on this computer',
      'run `cleo cloud repair start` before you change anything',
    );
  }
  const { since } = saved;
  let checkpointId = saved.uploaded;
  if (checkpointId === null) {
    const repair = new RepairUpload(saved.holdId, since);
    repair.assertHeld(await statusOf(r));
    const pushed = await pushNexusVault({ ...opts, scope: 'project', repair });
    r.conn.warnings.push(...pushed.warnings);
    checkpointId = pushed.snapshot?.checkpointId ?? null;
    // Its own answer is not enough: ask what the stream now starts from.
    if (
      checkpointId === null ||
      !(await isStreamHeadCheckpoint(r.conn, pushed.streamId, checkpointId))
    ) {
      throw refused(
        'Cleo Nexus does not show the uploaded snapshot as the newest one',
        'the hold stays; run `cleo cloud repair finish` again',
      );
    }
    await save(r, { ...saved, uploaded: checkpointId });
  }
  const released = await patchHold(r, { held: false, since });
  await rm(r.file, { force: true });
  if (typeof released === 'string') {
    // Someone ended this hold and set another. It is not ours to end.
    r.conn.warnings.push({
      code: 'W_SYNC_HOLD_REPLACED',
      message:
        'the repaired state is uploaded, but the project is under a new hold, which stays; see `cleo cloud status`',
    });
  }
  return {
    apiUrl: r.conn.apiUrl,
    projectId: r.projectId,
    status: 'finished',
    since,
    checkpointId,
    warnings: [...r.conn.warnings],
  };
}
