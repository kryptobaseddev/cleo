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
