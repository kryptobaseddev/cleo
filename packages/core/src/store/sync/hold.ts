/**
 * The hold on a project as this store remembers it (T16381, T16382): Cleo Nexus takes no writes
 * for the project, or a restore could not learn whether it does. While the mark is there, no
 * automatic path turns push on. It says nothing about pull; the saved flags do.
 *
 * The mark describes this computer's knowledge, so it is not a file-state key: a restore drops the
 * snapshot's and asks Cleo Nexus again.
 *
 * @task T16381
 * @module store/sync/hold
 */

import type { DatabaseSync } from 'node:sqlite';
import type { SyncHold } from '@cleocode/contracts';
import { localBacklog } from './apply-intent.js';
import { isSyncFlagOn } from './flags.js';
import { ensureSyncSchema, hasTable, putSyncMeta } from './schema.js';
import { unsentSealedOps } from './segments.js';

/** `_sync_meta` key of the hold, beside `sync.disabled`; neither sets nor clears the other. */
const SYNC_HOLD_KEY = 'sync.hold';

/** Cleo Nexus's own words for its reason codes; another code is shown as it is. */
const HOLD_REASONS: ReadonlyMap<string, string> = new Map([
  ['repair', 'project repair'],
  ['first-upload', 'first upload review'],
  ['manual', 'manual pause'],
]);

/**
 * The mark of a store that could not learn whether its project is on hold.
 *
 * @returns The hold.
 */
export const unconfirmedHold = (): SyncHold => ({
  source: 'unconfirmed',
  reason: null,
  since: null,
  checkedAt: new Date().toISOString(),
});

/**
 * The hold this store remembers. Read-only.
 *
 * @param db - The store.
 * @returns The hold, or `null` when there is none. A mark that cannot be read counts as unconfirmed.
 */
export function readSyncHold(db: DatabaseSync): SyncHold | null {
  if (!hasTable(db, '_sync_meta')) return null;
  const row = db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(SYNC_HOLD_KEY) as
    | { value: string }
    | undefined;
  if (row === undefined) return null;
  try {
    const hold = JSON.parse(row.value) as SyncHold | null;
    if (hold?.source === 'server' || hold?.source === 'unconfirmed') return hold;
  } catch {
    // Damaged: fall through.
  }
  return unconfirmedHold();
}

/**
 * Remember a hold. A store that never had sync gets the bookkeeping tables first; no flag changes.
 *
 * @param db - The store.
 * @param hold - The hold.
 * @param options - `schemaRoot` (tests).
 */
export function setSyncHold(
  db: DatabaseSync,
  hold: SyncHold,
  options: { schemaRoot?: string } = {},
): void {
  if (!hasTable(db, '_sync_meta')) ensureSyncSchema(db, { root: options.schemaRoot });
  putSyncMeta(db, SYNC_HOLD_KEY, JSON.stringify(hold), hold.checkedAt);
}

/**
 * Forget the hold: Cleo Nexus says there is none, or a person turned sync on by hand.
 *
 * @param db - The store.
 */
export function clearSyncHold(db: DatabaseSync): void {
  if (!hasTable(db, '_sync_meta')) return;
  db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(SYNC_HOLD_KEY);
}

/**
 * The one line every surface shows for a hold.
 *
 * @param hold - The hold.
 * @param now - Unsent changes, and whether the store still pulls, where the caller knows them.
 * @returns The line.
 */
export function syncHoldLine(
  hold: SyncHold,
  now: { readonly unsent?: number; readonly pulling?: boolean } = {},
): string {
  if (hold.source === 'unconfirmed') {
    return 'Sync is off for this project: Cleo Nexus has not confirmed that it is released. Changes stay on this computer.';
  }
  const since = hold.since === null ? '' : ` since ${hold.since.slice(0, 10)}`;
  const reason = hold.reason === null ? '' : `: ${HOLD_REASONS.get(hold.reason) ?? hold.reason}`;
  const unsent = now.unsent
    ? ` ${now.unsent} ${now.unsent === 1 ? 'change stays' : 'changes stay'} on this computer and ${now.unsent === 1 ? 'is' : 'are'} sent when the hold ends.`
    : '';
  const pulling = now.pulling === true ? ' Changes from other devices still arrive.' : '';
  return `Sync of this project is on hold in Cleo Nexus${since}${reason}.${unsent}${pulling}`;
}

/**
 * {@link syncHoldLine} with what this store knows: its unsent changes, and whether it still pulls.
 * `cleo cloud status` counts the same. Read-only.
 *
 * @param db - The project store.
 * @param stream - Its stream.
 * @param replica - Its replica, or `null`.
 * @param hold - The hold.
 * @returns The line.
 */
export function storeHoldLine(
  db: DatabaseSync,
  stream: string,
  replica: string | null,
  hold: SyncHold,
): string {
  const outbox = hasTable(db, '_sync_txn') && hasTable(db, '_sync_segment');
  return syncHoldLine(hold, {
    ...(outbox ? { unsent: unsentSealedOps(db, stream, replica) + localBacklog(db).live } : {}),
    pulling: isSyncFlagOn(db, 'sync.pull'),
  });
}
