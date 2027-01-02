/**
 * What to say while the undo a store keeps fills its budget (journal spec §3.5
 * Rule 2, D5; T16418): which changes wait, why, and the one command that helps.
 * Status, `cleo doctor sync-journal` and the sync itself say the same line.
 *
 * @task T16418
 * @module store/sync/undo-waiting
 */

import type {
  CloudStatusUndoBudget,
  CloudStatusUndoWaiting,
  CloudSyncDisabled,
} from '@cleocode/contracts';
import { describeSyncDisabled } from './disable.js';

/** What decides why a store's changes wait ({@link undoWaiting}). */
export interface UndoWaitingFacts {
  /** Local changes not sent yet, or null when unknown. */
  readonly changes: number | null;
  readonly pushOn: boolean;
  readonly disabled: CloudSyncDisabled | null;
  readonly reconcilePending: boolean;
  /** Why the last apply of received changes failed, or null. */
  readonly applyError: string | null;
  /** The failure of this device's last automatic sync (of any project), or null. */
  readonly lastFailure: {
    readonly at: string;
    readonly code: string;
    readonly message: string;
  } | null;
}

/**
 * Why a store's changes wait, and what to run. Never advice to give the store a
 * new replica id: that frees nothing and lets older edits beat newer ones.
 *
 * @param f - The local facts.
 * @returns The changes waiting, the reason and the command (null while sync is off on purpose).
 */
export function undoWaiting(f: UndoWaitingFacts): CloudStatusUndoWaiting {
  const sync = 'cleo cloud sync';
  const say = (reason: string, command: string | null = sync): CloudStatusUndoWaiting => ({
    changes: f.changes,
    reason,
    command,
  });
  if (f.disabled !== null) {
    return say(
      `${describeSyncDisabled(f.disabled)}; leave it off until whoever turned it off agrees`,
      null,
    );
  }
  if (!f.pushOn) return say('push is off in this store', 'cleo sync enable push');
  if (f.reconcilePending) return say('this copy was not compared with the stream yet');
  if (f.applyError !== null) return say(`received changes could not be applied: ${f.applyError}`);
  if (f.lastFailure !== null) {
    const { at, code, message } = f.lastFailure;
    return say(
      code === 'E_NEXUS_UNREACHABLE'
        ? `Nexus could not be reached at ${at}`
        : `the last automatic sync on this device failed at ${at} (${code}: ${message})`,
    );
  }
  return say(f.changes === 0 ? 'they were sent and not confirmed yet' : 'they were not sent yet');
}

const mib = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

/**
 * The warning for a store whose undo is at 80% of its budget or above.
 *
 * @param u - The undo budget as status reports it.
 * @returns One line, or null below the warning level.
 */
export function describeUndoBudget(u: CloudStatusUndoBudget): string | null {
  if (u.state === 'ok') return null;
  const { changes = null, reason = null, command = null } = u.waiting ?? {};
  const who = changes
    ? `${changes} local change(s) wait to be sent`
    : 'local changes wait for sync';
  const since = u.exceededAt === null ? '' : `, full since ${u.exceededAt}`;
  return (
    `${who} and their undo takes ${mib(u.bytes)} of ${mib(u.budget)} (${Math.round((u.bytes / u.budget) * 100)}%${since})` +
    `${reason === null ? '' : `: ${reason}`}. Nothing is dropped and work here goes on` +
    `${command === null ? '' : `; run \`${command}\``}`
  );
}
