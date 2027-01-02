/**
 * The persistent off switch for the change journal (T14905).
 *
 * The kill switches (`CLEO_SYNC_<FLAG>=0`, {@link killSwitchVar}) stop a flag in one
 * process only. A store that is logged in with its flags saved on needed a revert
 * release to stop syncing; {@link disableSyncFlags} flips the saved flags instead.
 *
 * Capture stays on: its triggers keep recording local changes, so turning sync back
 * on (`cleo sync enable push`) loses nothing. Nothing is installed or dropped here.
 *
 * @task T14905
 * @module store/sync/disable
 */

import type { DatabaseSync } from 'node:sqlite';
import type { CloudSyncDisabled } from '@cleocode/contracts';
import { readSyncFlags, type SyncFlag, type SyncFlagState, setSyncFlag } from './flags.js';
import { ensureSyncSchema, putSyncMeta } from './schema.js';

/** The flags a disable turns off, in the order it flips them: the readers and senders first, then the sealer. */
export const SYNC_DISABLE_FLAGS: readonly SyncFlag[] = [
  'sync.strict',
  'sync.pull',
  'sync.push',
  'sync.seal',
];

/** The flags a re-enable of an already-cut store turns back on (capture was never turned off). */
export const SYNC_REENABLE_FLAGS: readonly SyncFlag[] = ['sync.seal', 'sync.push', 'sync.pull'];

/** What a disable or a re-enable did to one store's saved flags. */
export interface SyncFlagChange {
  /** The flags whose saved value changed. */
  changed: SyncFlag[];
  /** The saved flags afterwards. */
  flags: SyncFlagState;
}

/**
 * Turn saved sync flags off. Idempotent; a store that never had sync is left untouched.
 *
 * @param db - The store.
 * @param which - The flags to turn off; defaults to {@link SYNC_DISABLE_FLAGS}.
 * @returns The flags that changed and the saved flags afterwards.
 */
export function disableSyncFlags(
  db: DatabaseSync,
  which: readonly SyncFlag[] = SYNC_DISABLE_FLAGS,
): SyncFlagChange {
  const changed: SyncFlag[] = [];
  for (const flag of which) {
    if (flag === 'sync.capture') continue;
    if (setSyncFlag(db, flag, false)) changed.push(flag);
  }
  return { changed, flags: readSyncFlags(db) };
}

/**
 * Turn the flags of a cut store back on after {@link disableSyncFlags}: seal, push, pull.
 *
 * @param db - The store.
 * @returns The flags that changed and the saved flags afterwards.
 */
export function reenableSyncFlags(db: DatabaseSync): SyncFlagChange {
  const changed: SyncFlag[] = [];
  for (const flag of SYNC_REENABLE_FLAGS) {
    if (setSyncFlag(db, flag, true)) changed.push(flag);
  }
  return { changed, flags: readSyncFlags(db) };
}

/**
 * The stored marker that cleo sync disable leaves (T14905 follow-up). Automatic callers
 * (login, cloud restore) turn sync on for a store that was never disabled; this marker tells
 * them the operator turned it off on purpose, so they leave it off. cleo sync enable push
 * clears it.
 */
export const SYNC_DISABLED_KEY = 'sync.disabled';

/** Who turned sync off and why, as JSON beside {@link SYNC_DISABLED_KEY}, whose value older CLEOs compare (T16333). */
const SYNC_DISABLED_BY_KEY = 'sync.disabled_by';

function hasSyncMeta(db: DatabaseSync): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_sync_meta'").get() !==
    undefined
  );
}

/**
 * Record that the operator disabled sync on this store. A store that never had sync gets the
 * sync bookkeeping tables first (no flag is turned on), so the marker holds before a first cut too.
 *
 * @param db - The store.
 * @param options - `schemaRoot` (tests), `now`, and who turned it off and why (T16333).
 */
export function markSyncDisabled(
  db: DatabaseSync,
  options: { schemaRoot?: string; now?: Date } & Partial<Omit<CloudSyncDisabled, 'at'>> = {},
): void {
  if (!hasSyncMeta(db)) ensureSyncSchema(db, { root: options.schemaRoot, now: options.now });
  const at = (options.now ?? new Date()).toISOString();
  const { by = null, sessionId = null, reason = null } = options;
  putSyncMeta(db, SYNC_DISABLED_BY_KEY, JSON.stringify({ by, sessionId, reason }), at);
  putSyncMeta(db, SYNC_DISABLED_KEY, '1', at);
}

/** Forget the operator's disable (an explicit cleo sync enable push). */
export function clearSyncDisabled(db: DatabaseSync): void {
  if (!hasSyncMeta(db)) return;
  db.prepare('DELETE FROM _sync_meta WHERE key IN (?, ?)').run(
    SYNC_DISABLED_KEY,
    SYNC_DISABLED_BY_KEY,
  );
}

/** Whether the operator disabled sync on this store with cleo sync disable. */
export function isSyncDisabledByOperator(db: DatabaseSync): boolean {
  return disableMark(db) !== null;
}

function disableMark(db: DatabaseSync): CloudSyncDisabled | null {
  if (!hasSyncMeta(db)) return null;
  const get = db.prepare('SELECT value, updated_at AS at FROM _sync_meta WHERE key = ?');
  const mark = get.get(SYNC_DISABLED_KEY) as { value: string; at: string } | undefined;
  if (mark?.value !== '1') return null;
  const who = get.get(SYNC_DISABLED_BY_KEY) as { value: string; at: string } | undefined;
  // An older CLEO renews only the mark: who and why then belong to an earlier disable.
  if (who === undefined || who.at !== mark.at) {
    return { at: mark.at, by: null, sessionId: null, reason: null };
  }
  const { by, sessionId, reason } = JSON.parse(who.value) as Omit<CloudSyncDisabled, 'at'>;
  return { at: mark.at, by, sessionId, reason };
}

/**
 * Who turned this store's sync off on purpose, when and why (T16333). Read-only.
 *
 * @param db - The store.
 * @returns The record while push or pull is off, or null when sync was not turned off on purpose.
 */
export function readSyncDisabled(db: DatabaseSync): CloudSyncDisabled | null {
  const flags = readSyncFlags(db);
  return flags['sync.push'] && flags['sync.pull'] ? null : disableMark(db);
}

/**
 * What to do about a store whose sync was turned off on purpose (T16333): never a command that turns
 * it on, and with received changes or conflicts waiting, the look and the dry run first.
 *
 * @param o - The record, the scope, the received transactions not applied and the open conflicts.
 * @returns The advice.
 */
export function syncOffAdvice(o: {
  readonly disabled: CloudSyncDisabled;
  readonly scope: 'project' | 'global';
  readonly waiting: number;
  readonly openConflicts: number;
}): string {
  const g = o.scope === 'global' ? ' --scope global' : '';
  const retry =
    o.scope === 'project' ? ' and `cleo cloud conflicts retry` (a dry run without --apply)' : '';
  const first =
    o.waiting + o.openConflicts === 0
      ? ''
      : ` First look without changing anything: \`cleo cloud conflicts${g}\`${retry}. ${o.waiting} received change(s) wait and ${o.openConflicts} conflict(s) are open; with sync on, the next sync applies what waits.`;
  return `${describeSyncDisabled(o.disabled)}. Leave it off until whoever turned it off agrees.${first}`;
}

/**
 * One clause naming who turned sync off, when and why (T16333).
 *
 * @param d - The record.
 * @returns e.g. `sync was turned off on purpose by a (session s) at <time>: <reason>`.
 */
export function describeSyncDisabled(d: CloudSyncDisabled): string {
  const by = d.by === null ? '' : ` by ${d.by}`;
  const session = d.sessionId === null ? '' : ` (session ${d.sessionId})`;
  return `sync was turned off on purpose${by}${session} at ${d.at}${d.reason === null ? ', no reason recorded' : `: ${d.reason}`}`;
}
