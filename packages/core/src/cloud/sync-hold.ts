/**
 * What Cleo Nexus says about a hold on a project (T471 there), and how this computer remembers it
 * (T16381, T16382). The mark and its one line are in `store/sync/hold.ts`.
 *
 * @task T16382
 * @module cloud/sync-hold
 */

import type { DatabaseSync } from 'node:sqlite';
import type { NexusCloudStatus, NexusSyncHold, SyncHold } from '@cleocode/contracts';
import { clearSyncHold, readSyncHold, setSyncHold } from '../store/sync/hold.js';
import { NexusError } from './http.js';
import { safeNexusProjectName } from './nexus-project-names.js';

/** Warning code: the project is on hold, or a restore could not learn whether it is (T16381). */
export const W_SYNC_HELD = 'W_SYNC_HELD';

/**
 * An answer about a hold: `null` when the project never had one, `undefined` when the server does
 * not know holds (an older one), `'unanswered'` when it could not be asked, its answer about the hold
 * cannot be read, or it does not show this account the project (its `null` then means nothing).
 */
export type SyncHoldAnswer = NexusSyncHold | null | undefined | 'unanswered';

/**
 * The mark of a hold Cleo Nexus reported.
 *
 * @param answer - Its reason and date.
 * @returns The mark.
 */
export const serverHold = (answer: Pick<NexusSyncHold, 'reason' | 'since'>): SyncHold => ({
  source: 'server',
  reason: safeNexusProjectName(answer.reason),
  since: answer.since,
  checkedAt: new Date().toISOString(),
});

/**
 * What a status answer says about a hold on the project it was asked for.
 *
 * @param status - The answer, or `null` from a server without the status route.
 * @returns The answer about the hold.
 */
export function syncHoldAnswer(status: NexusCloudStatus | null): SyncHoldAnswer {
  if (status === null) return undefined;
  if (status.project?.registered !== true) return 'unanswered';
  const { syncHold } = status.project;
  return syncHold === 'unreadable' ? 'unanswered' : syncHold;
}

/**
 * The hold in force: what Cleo Nexus says, or what this computer remembers when it says nothing.
 *
 * @param answer - The answer about the hold.
 * @param remembered - The store's mark.
 * @returns The hold, or `null`.
 */
export function holdInForce(answer: SyncHoldAnswer, remembered: SyncHold | null): SyncHold | null {
  if (answer === undefined || answer === 'unanswered') return remembered;
  return answer?.held === true ? serverHold(answer) : null;
}

/**
 * {@link holdInForce} for a store, which remembers it from then on.
 *
 * @param db - The project store.
 * @param answer - The answer about the hold.
 * @returns The hold, or `null`.
 */
export function rememberSyncHold(db: DatabaseSync, answer: SyncHoldAnswer): SyncHold | null {
  const remembered = readSyncHold(db);
  const hold = holdInForce(answer, remembered);
  if (hold === null) {
    if (remembered !== null) clearSyncHold(db);
  } else if (hold !== remembered) setSyncHold(db, hold);
  return hold;
}

/**
 * The hold behind a refused write: Cleo Nexus answers 403 with `details.reason` `sync-held`.
 *
 * @param err - What the write threw.
 * @returns The hold, or `null` for any other failure.
 */
export function syncHeldRefusal(err: unknown): SyncHold | null {
  if (!(err instanceof NexusError) || err.status !== 403) return null;
  const { reason, holdReason, since } = err.details ?? {};
  if (reason !== 'sync-held') return null;
  return serverHold({
    reason: typeof holdReason === 'string' ? holdReason : null,
    since: typeof since === 'string' && Number.isFinite(Date.parse(since)) ? since : null,
  });
}
