/**
 * Every STOP and HOLD the task notes carry, and what retired each one (T15688, T15717).
 *
 * The notes are the record: they are append-only, so replaying them in order says which holds
 * still stand. Nothing is indexed, so no crash or older store can leave a hold out. A routine
 * note never retires one. Only these do:
 * - a typed checkpoint its author saved as the verified lead, on its own root alone;
 * - `cleo session directive retire <task>#<note>`, for that one note.
 *
 * Code placed in `packages/core/` per Package-Boundary Check — verified against AGENTS.md.
 *
 * @task T15688
 * @task T15717
 * @epic T15641
 */
import { hash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isSessionHold } from './handoff.js';
import { isHandoffValue, noteValue, parseLeadCheckpointValue, splitNote } from './handoff-note.js';
import { isoOf } from './resume-intent.js';
import { unshownHolds } from './resume-lead-view.js';

/** The line that stands with every unretired hold the saved action does not name. */
export const HOLD_CHECK =
  'Not retired. Check that none covers this action. All: cleo session directive list';
/** {@link HOLD_CHECK} where bytes are short, after the count. */
export const HOLD_CHECK_BRIEF = 'open: cleo session directive list';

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
   * their order, so retiring the first never retires a later one. Absent when a saved
   * checkpoint carries the hold: only another checkpoint or `--retire-handoff` ends that.
   */
  key?: string;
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
  /** In the order they were retired, except command retirements, which sit at their own note. */
  retired: RetiredTaskHold[];
  /** The last checkpoint a verified lead saved, or the last withdrawal, and the time of the one before. */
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

/**
 * Replay one task's notes.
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
      // A hold the checkpoint repeats is kept: its copy there stands from now on.
      const dropped = standing.filter((hold) => unshownHolds([hold.text], fields) > 0);
      // Only the verified lead's own save retires (T15649 marks every other one).
      const lead = !('unverified' in typed && typed.unverified === true);
      if (lead) {
        leadAct = { noteNumber, at, ...(leadAct && { previousAt: leadAct.at }) };
        for (const hold of dropped)
          retired.push({
            ...hold,
            retirement: { at, noteNumber, digest, reason: 'Not kept by a new checkpoint' },
          });
      }
      standing = lead ? [] : dropped;
      for (const text of fields.filter(isSessionHold))
        standing.push({ taskId, noteNumber, at, text, digest });
      continue;
    }
    let { at, text } = splitNote(note, isoOf);
    const digest = noteDigest(taskId, note);
    if (typed?.leadHandoff === null) {
      // `--retire-handoff` withdraws what the checkpoint itself said, never a plain note.
      leadAct = { noteNumber, at, ...(leadAct && { previousAt: leadAct.at }) };
      const withdrawn = standing.filter((hold) => !hold.key);
      standing = standing.filter((hold) => hold.key);
      const reason = 'Its checkpoint was withdrawn with --retire-handoff';
      for (const hold of withdrawn)
        retired.push({ ...hold, retirement: { at, noteNumber, digest, withdrawn: true, reason } });
      text = 'note' in typed && typeof typed.note === 'string' ? typed.note : '';
    }
    if (!isSessionHold(text)) continue;
    const occurrence = (seen.get(digest) ?? 0) + 1;
    seen.set(digest, occurrence);
    const key = `note:${digest}:${occurrence}`;
    const hold = { taskId, noteNumber, at, text, digest, key };
    const retirement = retirements.get(key);
    if (retirement) retired.push({ ...hold, retirement });
    else standing.push(hold);
  }
  return { standing, retired, ...(leadAct && { leadAct }), unreadable, notes };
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
