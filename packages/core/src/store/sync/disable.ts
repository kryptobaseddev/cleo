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
 * @param options - `schemaRoot` (tests) and `now`.
 */
export function markSyncDisabled(
  db: DatabaseSync,
  options: { schemaRoot?: string; now?: Date } = {},
): void {
  if (!hasSyncMeta(db)) ensureSyncSchema(db, { root: options.schemaRoot, now: options.now });
  putSyncMeta(db, SYNC_DISABLED_KEY, '1', (options.now ?? new Date()).toISOString());
}

/** Forget the operator's disable (an explicit cleo sync enable push). */
export function clearSyncDisabled(db: DatabaseSync): void {
  if (!hasSyncMeta(db)) return;
  db.prepare('DELETE FROM _sync_meta WHERE key = ?').run(SYNC_DISABLED_KEY);
}

/** Whether the operator disabled sync on this store with cleo sync disable. */
export function isSyncDisabledByOperator(db: DatabaseSync): boolean {
  if (!hasSyncMeta(db)) return false;
  const row = db.prepare('SELECT value FROM _sync_meta WHERE key = ?').get(SYNC_DISABLED_KEY) as
    | { value: string }
    | undefined;
  return row?.value === '1';
}
