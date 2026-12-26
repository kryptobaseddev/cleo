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

/** Record a complete project round trip. Idle, partial and failed runs cannot refresh it. */
export async function recordProjectSync(
  result: CloudSyncStreamResult,
  apiUrl: string,
  dbPath: string,
  replica: string,
) {
  if (
    result.scope !== 'project' ||
    !result.streamId ||
    result.status !== 'synced' ||
    result.skipped.length ||
    result.held ||
    result.conflicts ||
    result.head === null ||
    result.after !== result.head ||
    !(result.sent || result.received)
  )
    return;
  const { writeFileAtomic } = await import('../tools/fs.js');
  await writeFileAtomic({
    path: receipt(apiUrl, dbPath, result.streamId, replica),
    content: new Date().toISOString(),
  });
}

export interface ProjectSyncHint {
  text: string;
  /** Stable state and receipt time when the displayed age is relative. */
  key?: string;
  /** Spare bytes for the age to grow without changing whether the line fits. */
  ageReserve?: number;
}

/** Read local settings and the last completed transfer without connecting or changing the store. */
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
  const { killSwitchVar, readSyncFlags, SYNC_FLAGS } = await import('../store/sync/flags.js');
  const flags = readSyncFlags(db);
  const off = SYNC_FLAGS.some(
    (f) => f !== 'sync.strict' && (!flags[f] || process.env[killSwitchVar(f)] === '0'),
  );
  const dbPath = join(dirname(path), 'cleo.db');
  const file = receipt(api, dbPath, link.streamId || projectStream(link.remoteProjectId), replica);
  const at = await readFile(file, 'utf8').catch(() => '');
  const elapsed = Date.now() - Date.parse(at);
  const known = at.length === 24 && elapsed >= 0 && new Date(at).toISOString() === at;
  const minutes = String(Math.floor(elapsed / 60000));
  const age = known ? `${minutes}m ago` : 'unknown';
  const state = off ? 'Sync disabled' : 'Restore unverified';
  return {
    text: `${state}. Last transfer ${age}. Check cleo cloud status.`,
    // A JavaScript date span has at most 12 decimal digits of minutes.
    ...(known && { key: `${state}:${at}`, ageReserve: 12 - minutes.length }),
  };
}
