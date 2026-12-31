/** Compare an immutable run's explicit proof targets with current board rows (T16670). */
import { join } from 'node:path';
import type { AcRow } from '@cleocode/contracts';
import { GOAL_AC_REF_REGEX } from '@cleocode/contracts/goal-contract-schema.js';
import { inArray } from 'drizzle-orm';
import { getTaskAccessor } from '../store/data-accessor.js';
import { parseStoreTimestamp } from '../store/row-identity.js';
import { getDb } from '../store/sqlite.js';
import { taskAcceptanceCriteriaHistory as history } from '../store/tasks-schema.js';
import { draftDirectories, GOAL_ID, readDraftFile } from './draft-paths.js';
import { parseRun } from './run-file.js';

// UUIDv7 records the original birth even when an edit reinserts a row with a new createdAt.
function birth(uid: string | null | undefined, date: string) {
  const time = uid?.[14] === '7' ? Number.parseInt(uid.replaceAll('-', '').slice(0, 12), 16) : 0;
  const stored = parseStoreTimestamp(date);
  if (!time || !stored) return time || stored || 0;
  // SQLite rounds down to seconds. Prefer the finer time in that second, otherwise the older one.
  if (!date.includes('.') && Math.floor(time / 1000) === Math.floor(stored / 1000)) return time;
  return Math.min(time, stored);
}

// Runtime status lacks the start time. Its current binding time changes at takeover.
async function runStart(root: string, slug: string, runId: string | null) {
  for (const dir of await draftDirectories(root)) {
    try {
      const run = parseRun(readDraftFile(root, join(dir, slug, 'run.json')));
      if (run.runId === runId) return run.createdAt;
    } catch {
      // The other store may hold this run.
    }
  }
  return undefined;
}

/** First old text after the start is the baseline. Later edits can restore that exact text. */
async function originals(root: string, ids: string[], start: number) {
  const db = await getDb(root);
  const first = new Map<string, { time: number; uid: string | null; text: string }>();
  for (let i = 0; i < ids.length; i += 500) {
    const edits = await db
      .select({
        id: history.acId,
        uid: history.acUid,
        at: history.recordedAt,
        event: history.uid,
        text: history.previousText,
      })
      .from(history)
      .where(inArray(history.acId, ids.slice(i, i + 500)))
      .orderBy(history.id)
      .all();
    for (const edit of edits) {
      const time = birth(edit.event, edit.at);
      if (time >= start && time < (first.get(edit.id)?.time ?? Infinity))
        first.set(edit.id, { time, uid: edit.uid, text: edit.text });
    }
  }
  return first;
}

/** Count a linked criterion once, even when multiple checks prove it with different words. */
export async function criterionChanges(
  root: string,
  slug: string,
  criteria: readonly { readonly proves?: readonly string[] }[],
  run: { startedAt?: number; runId?: string | null },
  onStoreRead?: () => void,
): Promise<string | undefined> {
  const unavailable =
    'Task criteria could not be compared. Check the linked tasks before continuing.';
  try {
    const targets = new Set<string>();
    const tasks = new Set<string>();
    for (const { proves } of criteria) {
      if (!proves?.length) continue;
      if (!Array.isArray(proves)) return unavailable;
      for (const ref of proves) {
        if (typeof ref !== 'string' || !GOAL_AC_REF_REGEX.test(ref)) return unavailable;
        targets.add(ref.split('@')[0] ?? '');
        tasks.add(ref.slice(0, ref.indexOf('#')));
      }
    }
    if (!tasks.size) return undefined;
    if (!GOAL_ID.test(slug)) return unavailable;
    const start = run.startedAt ?? (await runStart(root, slug, run.runId ?? null));
    if (!start) return unavailable;
    onStoreRead?.();
    const accessor = await getTaskAccessor(root);
    const ids = [...tasks];
    const rows: AcRow[] = accessor.getAcRowsForTasks ? await accessor.getAcRowsForTasks(ids) : [];
    if (!accessor.getAcRowsForTasks)
      for (const id of ids) rows.push(...(await accessor.getAcRows(id)));
    const byId = new Map<string, AcRow>();
    const byUid = new Map<string, AcRow>();
    for (const row of rows) {
      byId.set(`${row.taskId}#${row.id}`, row);
      byId.set(`${row.taskId}#AC${row.ordinal}`, row);
      if (row.uid) byUid.set(`${row.taskId}#${row.uid}`, row);
    }
    const before = await originals(
      root,
      [...targets].map((key) => key.slice(key.indexOf('#') + 1)),
      start,
    );
    const linked = new Set<AcRow>();
    let added = 0,
      changed = 0,
      missing = 0,
      first = '';
    for (const key of targets) {
      const task = key.slice(0, key.indexOf('#'));
      const id = key.slice(key.indexOf('#') + 1);
      const old = before.get(id);
      const row = old?.uid ? byUid.get(`${task}#${old.uid}`) : byId.get(key);
      if (!row) {
        // An ordinal cannot establish removal from an absent legacy task.
        if (id.startsWith('AC') && !(await accessor.loadSingleTask(task))) continue;
        missing++;
        first ||= key;
      } else if (!linked.has(row)) {
        linked.add(row);
        if (old && old.text !== row.text) {
          changed++;
          first ||= `${task}#AC${row.ordinal}`;
        }
      }
    }
    for (const row of rows) {
      if (!linked.has(row) && birth(row.uid, row.createdAt) > start) {
        added++;
        first ||= `${row.taskId}#AC${row.ordinal}`;
      }
    }
    if (!added && !changed && !missing) return undefined;
    return `Task criteria — ${added} unlinked, ${changed} changed, ${missing} missing (${first}). After review use cleo-goal amend ${slug} --file revised.yaml --reason "Align task criteria" (Goal 0.16+).`;
  } catch {
    // A read failure must never turn a successful takeover into a failed reply.
    return unavailable;
  }
}
