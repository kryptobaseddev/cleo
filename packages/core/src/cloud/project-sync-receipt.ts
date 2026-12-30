/** Machine-local evidence for the lead. A global sync cannot cover a project. */
import { hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CloudSyncStreamResult } from '@cleocode/contracts';
import { NEXUS_DEFAULT_API_URL } from '@cleocode/contracts/nexus-account.js';
import { getCleoHome } from '../paths.js';
import { nexusLinkPath, readNexusProjectLink } from './nexus-link-file.js';

function receipt(apiUrl: string, dbPath: string, stream: string, replica: string) {
  const key = JSON.stringify([new URL(apiUrl).origin, resolve(dbPath), stream, replica]);
  return join(getCleoHome(), 'cache', 'project-sync', hash('sha256', key));
}

/** Record only complete project round trips, including idle checks that reached the head. */
export async function recordProjectSync(
  result: CloudSyncStreamResult,
  apiUrl: string,
  dbPath: string,
  replica: string,
): Promise<void> {
  if (
    result.scope !== 'project' ||
    !result.streamId ||
    result.status !== 'synced' ||
    result.skipped.length ||
    result.held ||
    result.conflicts ||
    result.head === null ||
    result.after !== result.head
  )
    return;
  const { writeFileAtomic } = await import('../tools/fs.js');
  // Keep the legacy transfer stamp intact even when an idle check finishes concurrently.
  const file = receipt(apiUrl, dbPath, result.streamId, replica);
  await writeFileAtomic({
    path: result.sent || result.received ? file : `${file}.idle`,
    content: new Date().toISOString(),
  });
}

/** Local sync evidence for a bounded lead view. A sync cannot prove a restore. */
export interface ProjectSyncHint {
  text: string;
  /** Stable state and receipt time when the displayed age is relative. */
  key?: string;
  /** Spare bytes for the age to grow without changing whether the line fits. */
  ageReserve?: number;
}

/** Read local sync and transfer evidence without connecting or changing the store. */
export async function projectSyncHint(root: string, db: DatabaseSync): Promise<ProjectSyncHint> {
  // Match the origin without loading sign-in, network or sync operations at startup.
  const path = nexusLinkPath(root);
  if (!existsSync(path)) return { text: 'Not linked to Nexus. Off-machine recovery unverified.' };
  const api = new URL(process.env['CLEO_NEXUS_API_URL'] ?? NEXUS_DEFAULT_API_URL).origin;
  const link = readNexusProjectLink(root, api);
  if (!link) return { text: 'No link for this server. Check cleo cloud status.' };
  const { activeReplica } = await import('../store/sync/replica.js');
  const replica = activeReplica(db, 'project')?.replicaId;
  if (!replica || link.replicaId !== replica)
    return { text: 'Replica mismatch. Check cleo cloud status.' };
  const { projectStream } = await import('./streams.js');
  const stream = link.streamId || projectStream(link.remoteProjectId);
  const { readSyncHold, storeHoldLine } = await import('../store/sync/hold.js');
  const hold = readSyncHold(db);
  // T16382: the same line as cloud sync and cloud status. Its count may grow between two reads.
  if (hold !== null)
    return {
      text: storeHoldLine(db, stream, replica, hold),
      key: `held:${hold.source}:${hold.reason}:${hold.since}`,
      ageReserve: 12,
    };
  const { killSwitchVar, readSyncFlags, SYNC_FLAGS } = await import('../store/sync/flags.js');
  const flags = readSyncFlags(db);
  const off = SYNC_FLAGS.some(
    (f) => f !== 'sync.strict' && (!flags[f] || process.env[killSwitchVar(f)] === '0'),
  );
  const dbPath = join(dirname(path), 'cleo.db');
  const file = receipt(api, dbPath, stream, replica);
  const [transfer, idle] = await Promise.all(
    [file, `${file}.idle`].map((path) => readFile(path, 'utf8').catch(() => '')),
  );
  const now = Date.now();
  const age = (stamp = '') => {
    const elapsed = now - Date.parse(stamp);
    if (stamp.length !== 24 || !(elapsed >= 0) || new Date(stamp).toISOString() !== stamp)
      return { at: '', text: 'unknown', reserve: 0 };
    const minutes = String(Math.floor(elapsed / 60000));
    // A JavaScript date span has at most 12 decimal digits of minutes.
    return { at: stamp, text: `${minutes}m ago`, reserve: 12 - minutes.length };
  };
  const moved = age(transfer);
  const checked = age(idle);
  const synced = checked.at > moved.at ? checked : moved;
  const state = off ? 'Sync disabled' : 'Restore unverified';
  return {
    text: `${state}. Last sync ${synced.text}. Last transfer ${moved.text}. Check cleo cloud status.`,
    ...(synced.at && {
      key: `${state}:${synced.at}:${moved.at}`,
      ageReserve: synced.reserve + moved.reserve,
    }),
  };
}
