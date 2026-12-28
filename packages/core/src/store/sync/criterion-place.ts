/**
 * The place of a criterion on its task under sync (T16060).
 *
 * `UNIQUE(task_id, ordinal)` gives a place to one criterion, but two devices
 * can give it to two while offline. A place is therefore never a reason to
 * refuse or hold a write. The merge knows the place the newest write gave each
 * criterion; the store shows it there, or parks it off the list while a
 * criterion with a better claim has that place. A parked ordinal is negative
 * and still tells the place, so which criterion is shown where depends only on
 * the merged rows, never on the order they came in. The device that placed the
 * parked one then writes it a free place ({@link remintLostKeyCollisions}).
 *
 * @module store/sync/criterion-place
 * @task T16060
 */

import type { DatabaseSync } from 'node:sqlite';
import type { LedgerWireValue } from '@cleocode/contracts/ledger';
import { hasTable } from './schema.js';

/** The table whose rows hold a place, unique per task. */
export const CRITERIA = 'tasks_task_acceptance_criteria';

/** Parked ordinals of one place are this far apart; no task has as many criteria. */
const PARK_STEP = 1_000_000;

/**
 * The place a stored or sealed ordinal stands for: a parked one tells the place it lost.
 *
 * @param ordinal - The ordinal.
 * @returns The place.
 */
export function placeOf(ordinal: number): number {
  return ordinal < 0 ? -ordinal % PARK_STEP : ordinal;
}

/**
 * The first free parked ordinal for `place` on the task `taskId`.
 *
 * @param db - The store.
 * @param taskId - The task's display id.
 * @param place - The place lost.
 * @returns A negative ordinal no criterion of the task has.
 */
export function parkedOrdinal(db: DatabaseSync, taskId: LedgerWireValue, place: number): number {
  const taken = db.prepare(`SELECT 1 FROM main.${CRITERIA} WHERE task_id = ? AND ordinal = ?`);
  let at = -(place + PARK_STEP);
  while (taken.get(String(taskId), at) !== undefined) at -= PARK_STEP;
  return at;
}

/** A criterion as its claim on a place is judged. */
type Claim = {
  readonly uid: string;
  readonly task: string;
  readonly ordinal: number;
  /** 1 when it stands for a child task: `cleo add` placed it, no person did. */
  readonly child: number;
  readonly fp: string;
};

const CLAIM = `SELECT uid, task_id AS task, ordinal, kind = 'child_task' AS child,
  coalesce(birth_fp, '') AS fp FROM main.${CRITERIA}`;

/** Whether `a` keeps a place `b` claims too: a written criterion, then the smaller fingerprint. */
function keepsPlace(a: Claim, b: Claim): boolean {
  if (a.child !== b.child) return a.child < b.child;
  return a.fp === b.fp ? a.uid < b.uid : a.fp < b.fp;
}

/** The parked criteria. */
function parked(db: DatabaseSync): Claim[] {
  if (!hasTable(db, CRITERIA)) return [];
  return db.prepare(`${CLAIM} WHERE ordinal < 0 AND uid IS NOT NULL ORDER BY uid`).all() as Claim[];
}

/**
 * The criteria parked off their place.
 *
 * @param db - The store.
 * @returns Their uids.
 */
export function parkedCriteria(db: DatabaseSync): string[] {
  return parked(db).map((c) => c.uid);
}

/**
 * Give each place to the criterion with the best claim on it.
 *
 * @param db - The store.
 * @param seat - Writes a criterion's ordinal in an apply frame, parking who has it.
 */
export function seatCriteria(db: DatabaseSync, seat: (uid: string, ordinal: number) => void): void {
  const at = db.prepare(`${CLAIM} WHERE task_id = ? AND ordinal = ?`);
  // One turn each: a criterion a better one parks here has lost the place for good.
  for (const row of parked(db)) {
    const place = placeOf(row.ordinal);
    const holder = at.get(row.task, place) as Claim | undefined;
    if (!holder || keepsPlace(row, holder)) seat(row.uid, place);
  }
}
