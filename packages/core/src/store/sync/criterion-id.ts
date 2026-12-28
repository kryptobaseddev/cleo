/**
 * The local id of an acceptance criterion under sync (T16294).
 *
 * An id is derived from the task and the criterion's content ({@link buildAcRowId}).
 * An edit gives the criterion a new one, but its op names no id: the id is the
 * row's local key, not a value. So every device derives it again, and an id a
 * later criterion took meanwhile is free when that one applies.
 *
 * @module store/sync/criterion-id
 * @task T16294
 */

import type { DatabaseSync } from 'node:sqlite';
import type { LedgerWireValue } from '@cleocode/contracts/ledger';
import { buildAcRowId } from '../../tasks/ac-identity.js';
import { CRITERIA } from '../row-identity-registry.js';

/** What a criterion's id is derived from; `task` is the task's display id. */
export interface CriterionContent {
  readonly task: LedgerWireValue | undefined;
  readonly kind: LedgerWireValue | undefined;
  readonly text: LedgerWireValue | undefined;
  readonly source: LedgerWireValue | undefined;
}

/** A stored criterion. */
export type StoredCriterion = {
  readonly uid: string | null;
  readonly id: string;
  readonly task: string;
  readonly kind: string;
  readonly text: string;
  readonly source: string | null;
};

/** Reads a {@link StoredCriterion}; a WHERE clause follows. */
export const CRITERION_SQL = `SELECT uid, id, task_id AS task, kind, text, source_key AS source FROM main.${CRITERIA}`;

/** The id its content gives a criterion. */
export function criterionId(c: CriterionContent): string {
  return buildAcRowId(String(c.task), String((c.kind === 'text' ? c.text : c.source) ?? ''));
}

/**
 * The criterion that still holds `id` although its content no longer gives it,
 * while the content of the criterion `uid` does: a device that applied the edit
 * before it derived ids kept the old one.
 *
 * @param db - The store.
 * @param uid - The criterion that takes `id`.
 * @param id - The id it takes.
 * @param content - Its content.
 * @returns The holder that must give the id up, or null.
 */
export function staleIdHolder(
  db: DatabaseSync,
  uid: string,
  id: string,
  content: CriterionContent,
): (StoredCriterion & { readonly uid: string }) | null {
  if (criterionId(content) !== id) return null;
  const holder = db.prepare(`${CRITERION_SQL} WHERE id = ?`).get(id) as StoredCriterion | undefined;
  if (!holder?.uid || holder.uid === uid || criterionId(holder) === id) return null;
  return { ...holder, uid: holder.uid };
}
