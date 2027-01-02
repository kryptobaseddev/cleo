/**
 * Open sync conflicts, told where somebody works (T16876, T16877): on the task
 * they look at, and in the briefing. `cleo cloud conflicts` shows them all.
 *
 * Read-only, and local: no request leaves the machine, so a device is named by
 * its id.
 *
 * @module store/sync/entry-conflicts
 * @task T16876
 */

import type { DatabaseSync } from 'node:sqlite';
import { BIRTH_FP_COLUMN, UID_COLUMN } from '../row-identity-registry.js';
import {
  type ConflictRecord,
  conflictCounts,
  conflictDetail,
  isDeleteConflict,
  listConflicts,
  receivedDelete,
} from './conflicts.js';
import { parseHlc } from './hlc.js';
import { hasTable } from './schema.js';

const TASKS = 'tasks_tasks';
/** Longest value shown in a line. */
const SHOWN = 80;
/** Most entries the briefing names one by one. */
const NAMED = 3;

const value = (v: unknown): string => {
  if (v === null || v === undefined) return '(empty)';
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  return `"${text.length > SHOWN ? `${text.slice(0, SHOWN)}...` : text}"`;
};

const when = (hlc: string | null): string =>
  hlc === null ? 'time not known' : new Date(parseHlc(hlc).phys).toISOString();

/** One conflict as a line: both values, when and where each was written, and the way on. */
function line(db: DatabaseSync, c: ConflictRecord): string {
  const d = conflictDetail(db, 'project', c);
  const shown = d.fields.filter((f) => f.column !== UID_COLUMN && f.column !== BIRTH_FP_COLUMN);
  const there = d.deviceId ? `device ${d.deviceId}` : 'another device';
  if (isDeleteConflict(c)) {
    const [edited, deleted] =
      c.kind === 'delete-vs-edit' ? [c.localHlc, c.opHlc] : [c.opHlc, c.localHlc];
    const mineDeleted = c.kind === 'edit-vs-delete';
    const edits = shown.map((f) => `${f.column}: ${value(mineDeleted ? f.theirs : f.mine)}`);
    return (
      `deleted ${when(deleted)} while it was edited ${when(edited)} (the incoming one is from ${there}); ` +
      `the edit is kept: ${edits.join(', ')}. Bring the entry back: cleo cloud conflicts restore ${c.id}. ` +
      `Leave it deleted: cleo cloud conflicts resolve ${c.id}`
    );
  }
  const fields = shown.map((f) =>
    f.withheld
      ? `${f.column}: secret, not shown`
      : `${f.column}: here ${value(f.mine)} (${when(c.localHlc)}), there ${value(f.theirs)} (${when(c.opHlc)}, ${there})`,
  );
  return (
    `${fields.join('; ')}; ${c.resolution === 'incoming-applied' ? 'the one from there stands' : 'the one from here stands'}. ` +
    `Settle it: cleo cloud conflicts resolve ${c.id} --keep mine|theirs`
  );
}

/** The open conflicts of a task's row, oldest first. */
function ofTask(db: DatabaseSync, taskId: string): ConflictRecord[] {
  const row = db.prepare(`SELECT uid FROM main.${TASKS} WHERE id = ?`).get(taskId) as
    | { uid: string | null }
    | undefined;
  const open = listConflicts(db, { open: true }).filter((c) => c.table === TASKS);
  if (row?.uid) return open.filter((c) => c.uid === row.uid);
  return open.filter((c) => isDeleteConflict(c) && deletedEntry(db, c)?.id === taskId);
}

/** The id and title of a deleted row, from the delete that came in. */
function deletedEntry(
  db: DatabaseSync,
  c: ConflictRecord,
): { readonly id: string | null; readonly title: string | null } | null {
  const before = receivedDelete(db, c)?.op.b;
  if (!before) return null;
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return { id: text(before.id) ?? text(before.slug), title: text(before.title) };
}

/**
 * The open conflicts of one task, as lines for the person who looks at it. A
 * task deleted elsewhere is found by the id it had.
 *
 * @param db - The project store.
 * @param taskId - The task.
 * @returns One line per conflict, none when there is none.
 */
export function taskConflictLines(db: DatabaseSync, taskId: string): string[] {
  if (!hasTable(db, '_sync_conflict')) return [];
  return ofTask(db, taskId).map((c) => line(db, c));
}

/**
 * What the briefing says about open conflicts: how many there are, each on the
 * current task, and the entries deleted while somebody edited them.
 *
 * @param db - The project store.
 * @param currentTask - The focused task, if any.
 * @returns The lines, none when nothing is open.
 */
export function briefingConflictLines(db: DatabaseSync, currentTask: string | null): string[] {
  if (!hasTable(db, '_sync_conflict')) return [];
  const { open } = conflictCounts(db);
  if (open === 0) return [];
  const mine = currentTask === null ? [] : ofTask(db, currentTask);
  const shown = new Set(mine.map((c) => c.id));
  const deleted = new Map<string, ConflictRecord>();
  for (const c of listConflicts(db, { open: true })) {
    if (isDeleteConflict(c) && !shown.has(c.id)) deleted.set(`${c.table}\u0000${c.uid}`, c);
  }
  const named = [...deleted.values()].slice(-NAMED);
  return [
    `${open} sync conflict(s) are open: both values are kept. See cleo cloud conflicts.`,
    ...mine.map((c) => `${currentTask}: ${line(db, c)}`),
    ...named.map((c) => {
      const e = deletedEntry(db, c);
      const name = e?.id ? `${e.id}${e.title ? ` "${e.title}"` : ''}` : `${c.table} ${c.uid}`;
      return `${name} was deleted on one computer while it was edited on another. Bring it back with the edit: cleo cloud conflicts restore ${c.id}. Leave it deleted: cleo cloud conflicts resolve ${c.id}.`;
    }),
    ...(deleted.size > named.length
      ? [`${deleted.size - named.length} more deleted entries have an edit that is kept.`]
      : []),
  ];
}
