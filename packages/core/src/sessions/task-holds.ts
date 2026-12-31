/**
 * Every STOP and HOLD the task notes carry, and what retired each one (T15688, T15717).
 *
 * The notes are the record: they are append-only, so replaying them in order says which holds
 * still stand. Nothing is indexed, so no crash or older store can leave a hold out. A routine
 * note never retires one, and neither does a checkpoint (T16632). Only these do:
 * - `cleo session directive retire <task>#<note>`, for that one hold and with a reason;
 * - a checkpoint or `--retire-handoff` from before T16632, which is history and stays as it was.
 *   Now a checkpoint leaves every hold standing, and a handoff that carries one is not withdrawn.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T15688
 * @task T15717
 * @task T16632
 * @epic T15641
 */
import { hash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { HOLD_CHECK_BRIEF } from '../dispatch/mvi-projection.js';
import { subtreeWithClause } from '../tasks/hierarchy.js';
import { holdExcerpts, isSessionHold, splitNote } from './handoff.js';
import {
  isHandoffValue,
  isUnverifiedValue,
  keepsHolds,
  noteValue,
  parseLeadCheckpointValue,
} from './handoff-note.js';
import { isoOf } from './resume-intent.js';

export { HOLD_CHECK_BRIEF };

/** The line that stands with every unretired hold the saved action does not name. */
export const HOLD_CHECK = `Not retired. Check all pages before acting. ${HOLD_CHECK_BRIEF}`;

/** A STOP or HOLD in one stored task note. */
export interface TaskHold {
  taskId: string;
  /** 1-based position among the task's notes. */
  noteNumber: number;
  /** When it was written (ISO-8601); null when the note has no valid stamp. */
  at: string | null;
  text: string;
  /** {@link noteDigest} of the whole stored note. */
  digest: string;
  /**
   * What a retirement of this one note names. Two notes with one text and one stamp differ by
   * their order, so retiring the first never retires a later one. In a checkpoint, each of its
   * texts has its own.
   */
  key: string;
  /** Which text of a saved checkpoint gave it, from 1: the action, then each blocker, then the queue. */
  field?: number;
  /** The verified lead's last checkpoint that repeats it. The hold keeps its own note and author. */
  keptBy?: number;
  /** An unverified save carries it, so a reader is told whose it is (T16164). */
  unverified?: true;
  /** Who saved an unverified one. Filled in by the reader that shows it. */
  author?: string;
}

/**
 * The id `cleo session directive retire` takes. One checkpoint can carry several holds, so there
 * the number of its text follows the number of the note.
 *
 * @param hold - The hold.
 * @returns `<taskId>#<note>`, or `<taskId>#<note>.<text>` in a checkpoint.
 */
export function holdId({
  taskId,
  noteNumber,
  field,
}: Omit<TaskHold, 'at' | 'text' | 'digest' | 'key'>) {
  return `${taskId}#${noteNumber}${field ? `.${field}` : ''}`;
}

/**
 * Whether a hold names the owner or a decision (T16632). No field says whose a hold is, so in
 * doubt it is the owner's: that costs a reason that names what ends it, never a lost instruction.
 *
 * @param text - The whole text that holds it.
 * @returns `true` when it does.
 */
export function isOwnerHold(text: string): boolean {
  return /\bowner\b|\bD\d+\b/iu.test(text);
}

/** The same holds with those of the owner first, each part in the order given. */
export function ownerFirst<T extends { text: string }>(holds: readonly T[]): T[] {
  return [
    ...holds.filter(({ text }) => isOwnerHold(text)),
    ...holds.filter(({ text }) => !isOwnerHold(text)),
  ];
}

/** A text a view prints, and the task note it prints when it is one. */
export interface ShownText {
  text?: string;
  taskId?: string;
  noteNumber?: number;
}

/** Each STOP or HOLD of a text on one line, to compare whole instructions. */
function instructions(text: string): string[] {
  return holdExcerpts(text).map((hold) => hold.replace(/\s+/gu, ' ').trim());
}

/**
 * How many STOPs and HOLDs no shown text carries in full (T15916). A text carries one when it
 * prints the note the hold is in, or gives the whole instruction as a hold itself. A sentence
 * that only quotes the words does not (T15688).
 *
 * @param holds - The holds, each with its source note when a task carries it.
 * @param shown - What the view prints.
 * @returns The count.
 */
export function unshownHolds(
  holds: readonly (Pick<TaskHold, 'text'> & Partial<TaskHold>)[],
  shown: readonly ShownText[],
): number {
  const given = new Set(shown.flatMap(({ text = '' }) => instructions(text)));
  const printed = new Map<string, string>();
  for (const { taskId, noteNumber, text } of shown) {
    if (!taskId || !noteNumber || !text) continue;
    const id = `${taskId}#${noteNumber}`;
    printed.set(id, `${printed.get(id) ?? ''}\n${text.replace(/\s+/gu, ' ')}`);
  }
  let count = 0;
  for (const { taskId, noteNumber, keptBy, text } of holds) {
    const notes = [noteNumber, keptBy].map((note) => printed.get(`${taskId}#${note}`));
    for (const hold of instructions(text))
      if (!given.has(hold) && !notes.some((note) => note?.includes(hold))) count++;
  }
  return count;
}

/** Who or what retired a hold, when and why. */
export interface HoldRetirement {
  at: string | null;
  /** The checkpoint note that retired it, else a command did. */
  noteNumber?: number;
  /** Digest of that checkpoint note, which names its author. */
  digest?: string;
  /** `--retire-handoff` withdrew the checkpoint that carried it. */
  withdrawn?: true;
  reason: string;
  agent?: string | null;
  sessionId?: string | null;
}

/** A hold that no longer stands. */
export type RetiredTaskHold = TaskHold & { retirement: HoldRetirement };

/** One task's notes replayed in order. */
export interface TaskHoldHistory {
  /** Oldest first. */
  standing: TaskHold[];
  /** In the order they were retired. */
  retired: RetiredTaskHold[];
  /** The last checkpoint a verified lead saved, or its last withdrawal, and the time of the one before. */
  leadAct?: { noteNumber: number; at: string | null; previousAt?: string | null };
  /** The list is not one, or some entries are not text, so what they said is unknown. */
  unreadable: boolean;
  /** The parsed list that was replayed. Empty when it is not one. */
  notes: readonly unknown[];
}

/**
 * Identify a stored note, stamp included.
 *
 * @param taskId - Task that carries it.
 * @param note - The whole stored note.
 * @returns A SHA-256 hex digest.
 */
export function noteDigest(taskId: string, note: string): string {
  return hash('sha256', JSON.stringify([taskId, note]), 'hex');
}

/** The stored note list, or null for anything else. */
function storedList(stored: unknown): readonly unknown[] | null {
  let list = stored;
  if (typeof stored === 'string') {
    try {
      list = JSON.parse(stored);
    } catch {
      return null;
    }
  }
  return Array.isArray(list) ? list : null;
}

/** Whether a command retired a hold before a note was written. Unknown or equal seconds count as before. */
function retiredBefore(retirement: HoldRetirement, at: string | null): boolean {
  return !at || !retirement.at || retirement.at.slice(0, 19) <= at.slice(0, 19);
}

/**
 * Replay one task's notes.
 *
 * Every hold that stood before a note either still stands after it, with its own note, key and
 * author, or is in `retired` with what retired it.
 *
 * @param taskId - The task.
 * @param stored - Its `notes_json` value as stored, or the parsed list, oldest first. Only a
 *   list says anything: every writer stores `[]` for a task without notes, so null, undefined
 *   and malformed JSON are unreadable, never "no holds".
 * @param retirements - Command retirements by {@link TaskHold.key}.
 * @returns What stands, what was retired, and whether any entry could not be read.
 */
export function replayTaskHolds(
  taskId: string,
  stored: unknown,
  retirements: ReadonlyMap<string, HoldRetirement> = new Map(),
): TaskHoldHistory {
  let standing: TaskHold[] = [];
  const retired: RetiredTaskHold[] = [];
  const seen = new Map<string, number>();
  const settle = (when: (retirement: HoldRetirement) => boolean) => {
    standing = standing.filter((hold) => {
      const retirement = retirements.get(hold.key);
      if (!retirement || !when(retirement)) return true;
      retired.push({ ...hold, retirement });
      return false;
    });
  };
  let leadAct: TaskHoldHistory['leadAct'];
  const list = storedList(stored);
  const notes = list ?? [];
  let unreadable = !list;
  for (const [index, note] of notes.entries()) {
    if (typeof note !== 'string') {
      unreadable = true;
      continue;
    }
    const noteNumber = index + 1;
    const value = note.includes('"leadHandoff"') ? noteValue(note) : undefined;
    const typed = isHandoffValue(value) ? value : undefined;
    const parsed = typed ? parseLeadCheckpointValue(typed) : null;
    if (typed && parsed?.leadHandoff.sourceTaskIds[0] === taskId) {
      const { leadHandoff: saved } = parsed;
      const { at } = splitNote(note, isoOf);
      const digest = noteDigest(taskId, note);
      // Read the checkpoint's own fields, never its JSON as prose.
      const fields = [
        saved.savedNextAction,
        ...saved.blockers,
        ...('nextQueue' in saved ? (saved.nextQueue?.map((row) => row.text) ?? []) : []),
      ];
      settle((retirement) => retiredBefore(retirement, at));
      // A save names a hold by giving the whole instruction as a hold, never by mentioning it.
      // One it does not name stands all the same (T16632). Before that rule the verified lead's
      // own save retired it (T15649 marks every other one), and that history stays.
      if (!isUnverifiedValue(typed)) {
        leadAct = { noteNumber, at, ...(leadAct && { previousAt: leadAct.at }) };
        const given = new Set(fields.flatMap(instructions));
        const before = standing;
        standing = [];
        for (const hold of before)
          if (instructions(hold.text).every((text) => given.has(text)))
            standing.push({ ...hold, keptBy: noteNumber });
          else if (keepsHolds(typed)) standing.push(hold);
          else
            retired.push({
              ...hold,
              retirement: { at, noteNumber, digest, reason: 'Not kept by a new checkpoint' },
            });
      }
      // What already stands is not added a second time.
      const stands = new Set(standing.flatMap((hold) => instructions(hold.text)));
      for (const [i, text] of fields.entries()) {
        const added = instructions(text);
        if (added.every((hold) => stands.has(hold))) continue;
        for (const hold of added) stands.add(hold);
        standing.push({
          taskId,
          noteNumber,
          at,
          text,
          digest,
          key: `note:${digest}:${i + 1}`,
          field: i + 1,
          ...(isUnverifiedValue(typed) && { unverified: true as const }),
        });
      }
      continue;
    }
    let { at, text } = splitNote(note, isoOf);
    const digest = noteDigest(taskId, note);
    if (typed?.leadHandoff === null) {
      // What a command ended before keeps its own reason, author and time.
      settle((retirement) => retiredBefore(retirement, at));
      // `--retire-handoff` withdraws what the checkpoint itself said, never a plain note.
      if (!isUnverifiedValue(typed))
        leadAct = { noteNumber, at, ...(leadAct && { previousAt: leadAct.at }) };
      const withdrawn = standing.filter((hold) => hold.field);
      standing = standing.filter((hold) => !hold.field);
      const reason = 'Its checkpoint was withdrawn with --retire-handoff';
      for (const hold of withdrawn)
        retired.push({ ...hold, retirement: { at, noteNumber, digest, withdrawn: true, reason } });
      text = 'note' in typed && typeof typed.note === 'string' ? typed.note : '';
    }
    if (!isSessionHold(text)) continue;
    const occurrence = (seen.get(digest) ?? 0) + 1;
    seen.set(digest, occurrence);
    const key = `note:${digest}:${occurrence}`;
    standing.push({ taskId, noteNumber, at, text, digest, key });
  }
  settle(() => true);
  return { standing, retired, ...(leadAct && { leadAct }), unreadable, notes };
}

/**
 * Every other task whose notes may hold a STOP or HOLD or cannot be read. One query decides
 * which notes are worth parsing.
 *
 * @param db - The project store.
 * @param rootIds - The declared roots. They are not returned themselves.
 * @returns Each task with its stored notes. `below` when it is open and under a root, at any depth.
 */
export function readOtherNotes(
  db: Pick<DatabaseSync, 'prepare'>,
  rootIds: readonly string[],
): { taskId: string; status: string; notes: unknown; below: boolean }[] {
  return db
    .prepare(
      `${subtreeWithClause()}
       SELECT t.id, t.status, t.notes_json, t.status NOT IN ('done', 'cancelled', 'archived')
           AND t.id IN (SELECT id FROM tree) AS below
       FROM tasks_tasks t
       WHERE t.id NOT IN (SELECT value FROM json_each(?))
         AND (t.notes_json IS NULL OR t.notes_json LIKE '%stop%' OR t.notes_json LIKE '%hold%'
           OR CASE WHEN json_valid(t.notes_json) THEN json_type(t.notes_json) <> 'array'
                OR EXISTS (SELECT 1 FROM json_each(t.notes_json) WHERE type <> 'text')
              ELSE 1 END)`,
    )
    .all(JSON.stringify(rootIds), JSON.stringify(rootIds))
    .map((row) => ({
      taskId: String(row['id']),
      status: String(row['status']),
      notes: row['notes_json'],
      below: row['below'] === 1,
    }));
}

/**
 * Say that holds stand on tasks that are neither the lead's nor open below a root: closed, moved
 * away, or below the source only. They never change the state of the saved action.
 *
 * @param count - Their holds.
 * @param unreadable - Those tasks whose notes cannot be read.
 * @returns One line with the counts and the command that lists them, and the same where bytes are
 *   short. Undefined without any.
 */
export function outsideHoldsLine(
  count: number,
  unreadable: number,
): { text: string; brief: string } | undefined {
  if (!count && !unreadable) return undefined;
  const unread = unreadable ? `, notes of ${unreadable} task(s) unreadable` : '';
  const read = unreadable ? 'cleo session directive list' : 'cleo session board --cursor rules.all';
  return {
    text: `${count} STOP or HOLD outside the lead's roots${unread}. All: ${read}`,
    brief: `${count} outside${unreadable ? `, ${unreadable} unreadable` : ''}: ${read}`,
  };
}

/**
 * Say whose notes could not be read. The list stays short: a store may have hundreds.
 *
 * @param taskIds - Those tasks.
 * @returns The first ids with how many more there are, and one sentence with the count and the
 *   command that names them all. Undefined when every note was read.
 */
export function unreadNotes(taskIds: readonly string[]) {
  const count = taskIds.length;
  if (!count) return undefined;
  const tasks = count > 4 ? [...taskIds.slice(0, 3), `+${count - 3} more`] : [...taskIds];
  return {
    tasks,
    text: `Notes of ${count} task(s) cannot be read: ${tasks.join(', ')}. Holds unknown. All: cleo session directive list.`,
  };
}

/**
 * The lead's saved handoff and the tasks its next action is about: those it names, the linked
 * task of a task checkpoint, and every task linked to a PR it names. They are often no root.
 *
 * @param db - The project store.
 * @param continuation - The lead's task.
 * @param notes - Its notes, oldest first.
 * @returns The handoff in force, if any, and the task ids.
 */
export async function readLeadAction(
  db: Pick<DatabaseSync, 'prepare'>,
  continuation: string,
  notes: readonly unknown[],
) {
  const { newestLeadHandoff, actionReferences } = await import('./resume-lead.js');
  const { tasksLinkedToPrs } = await import('../tasks/pr-link.js');
  const found = newestLeadHandoff(continuation, notes);
  const saved = found?.saved;
  const last = notes.findLast((note) => typeof note === 'string' && note.trim());
  // Without a handoff the newest note is all that says what comes next.
  const action = saved?.savedNextAction ?? (typeof last === 'string' ? last : '');
  const prs = [
    ...(actionReferences(action) ?? []),
    ...(saved && 'prNumber' in saved ? [saved.prNumber] : []),
  ];
  const taskIds = new Set([
    ...(action.match(/\bT\d+\b/g) ?? []),
    ...(saved && 'kind' in saved ? [saved.sourceTaskIds[1]] : []),
    ...(prs.length ? tasksLinkedToPrs(db, prs) : []),
  ]);
  return { found, taskIds: [...taskIds] };
}

/**
 * Name who wrote a note or a retirement.
 *
 * @param by - The recorded agent and session.
 * @returns Both when known, else that nobody was recorded.
 */
export function authorName(
  by: { agent?: string | null; sessionId?: string | null } | undefined,
): string {
  return [by?.agent, by?.sessionId].filter(Boolean).join(', ') || 'author not recorded';
}

/**
 * Say what retired a hold: the act, its author, its time and its reason.
 *
 * @param retirement - From {@link replayTaskHolds}.
 * @param author - Who wrote the checkpoint, when a checkpoint retired it.
 * @returns One line.
 */
export function retiredBy(
  { noteNumber, at, reason, agent, sessionId }: HoldRetirement,
  author?: { agent?: string | null; sessionId?: string | null },
): string {
  const act = noteNumber ? `checkpoint note ${noteNumber}` : 'cleo session directive retire';
  const who = authorName(noteNumber ? author : { agent, sessionId });
  return `${act} (${who}) at ${at ?? 'an unrecorded time'}: ${reason}`;
}
