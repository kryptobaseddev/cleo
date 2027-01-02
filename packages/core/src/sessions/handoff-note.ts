/**
 * Pure leaf helpers for detecting and parsing lead-handoff wrapper notes
 * without loading session, checkpoint, or schema modules (T15739).
 *
 * @task T15739
 */

import type { LeadQueueItem } from '@cleocode/contracts/resume.js';
import { TASK_STATUSES, type TaskStatus } from '@cleocode/contracts/status-registry.js';

const NOTE_STAMP_RE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /;
const RECEIPT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const REVISION_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DIGEST_RE = /^[a-f0-9]{64}$/;
const NONBLANK_RE = /\S/;
const TASK_STATUS_SET: ReadonlySet<string> = new Set(TASK_STATUSES);

const PR_HANDOFF_KEYS = new Set([
  'sourceTaskIds',
  'prNumber',
  'revisionSha',
  'receiptId',
  'blockers',
  'savedNextAction',
  'nextQueue',
  'savedPrQueue',
]);
const SAVED_PR_QUEUE_KEYS = new Set(['source', 'entries']);
const TASK_HANDOFF_KEYS = new Set([
  'kind',
  'sourceTaskIds',
  'taskStatus',
  'taskUpdatedAt',
  'blockers',
  'savedNextAction',
]);

/** Saved PR queue snapshot optionally attached to a PR-backed lead handoff. */
export interface ParsedSavedPrQueue {
  /** Whether the queue came from the declared queue root or a live listing. */
  source: 'declared' | 'listing';
  /** Non-empty list of `[prNumber, revisionSha, dispositionOrNull]` tuples. */
  entries: [number, string, string | null][];
}

/** Typed PR-backed lead handoff payload embedded in a continuation note. */
export interface ParsedPrLeadHandoff {
  /** Continuation root and queue source task ids. */
  sourceTaskIds: [string, string];
  /** PR number backing this checkpoint. */
  prNumber: number;
  /** Verified head commit SHA. */
  revisionSha: string;
  /** Verification receipt id. */
  receiptId: string;
  /** Recorded blockers. */
  blockers: string[];
  /** Next action saved by the lead. */
  savedNextAction: string;
  /** Subsequent PRs, including the original conditions on each. */
  nextQueue?: LeadQueueItem[];
  /** Optional saved PR queue snapshot when recorded alongside the handoff. */
  savedPrQueue?: ParsedSavedPrQueue;
}

/** Typed task-backed lead handoff payload embedded in a continuation note. */
export interface ParsedTaskLeadHandoff {
  /** Discriminator for task-backed handoffs. */
  kind: 'task';
  /** Continuation root and target task ids. */
  sourceTaskIds: [string, string];
  /** Target task status at checkpoint save time. */
  taskStatus: TaskStatus;
  /** Target task `updatedAt` timestamp at checkpoint save time. */
  taskUpdatedAt: string;
  /** Recorded blockers. */
  blockers: string[];
  /** Next action saved by the lead. */
  savedNextAction: string;
}

/** Parsed continuation note containing a valid typed lead handoff. */
export interface ParsedLeadCheckpointNote {
  /** Note count of every other open root at save time, when valid. */
  rootNotes?: Record<string, number>;
  /** Optional SHA-256 digest of the queue state. */
  queueDigest?: string;
  /** Optional SHA-256 digest of open PR heads. */
  headsDigest?: string;
  /** The save could not confirm the recorded revisions with GitHub. */
  headsUnverified?: true;
  /** Validated typed handoff payload. */
  leadHandoff: ParsedPrLeadHandoff | ParsedTaskLeadHandoff;
}

/**
 * What was known about the author of a save that no verified lead made, decided once when it is
 * written (T16164). `beside`: known not to be the lead, so it never replaces a handoff.
 * `provisional`: nobody could say who leads. `none`: the project never had an AgentMBX lead.
 */
export type HandoffSeat = 'beside' | 'provisional' | 'none';

/** Newest valid typed handoff found in a task's note history. */
export interface NewestLeadHandoffMatch {
  /** Validated typed handoff payload. */
  saved: ParsedPrLeadHandoff | ParsedTaskLeadHandoff;
  /** Raw stored note string. */
  note: string;
  /** 1-based position of the note in the task's history. */
  noteNumber: number;
  /** Optional root note counts recorded alongside the handoff. */
  rootNotes?: Record<string, number>;
  /** Its author was not verified as the lead. */
  unverified?: true;
  /** Absent on a verified save, and on an unverified one from before the class was stored. */
  seat?: HandoffSeat;
  /** The newest later save that stays beside this one (T16164). */
  newer?: NewestLeadHandoffMatch;
  /** Positions of every later save that stays beside this one, oldest first. */
  besides?: number[];
  /** The verified lead's last handoff, when unverified saves took its place. */
  lastVerified?: NewestLeadHandoffMatch;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonblankString(value: unknown): value is string {
  return typeof value === 'string' && NONBLANK_RE.test(value);
}

function parseSourceIds(value: unknown): [string, string] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [first, second] = value;
  if (!isNonblankString(first) || !isNonblankString(second)) return null;
  return [first, second];
}

function parseBlockers(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (!isNonblankString(item)) return null;
    out.push(item);
  }
  return out;
}

function parseRootNotes(value: unknown): Record<string, number> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      return undefined;
    }
    out[key] = count;
  }
  return out;
}

function hasExactKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== allowed.size) return false;
  for (const key of keys) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function hasOnlyAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function parseSavedPrQueue(value: unknown): ParsedSavedPrQueue | null {
  if (!isPlainObject(value) || !hasExactKeys(value, SAVED_PR_QUEUE_KEYS)) return null;
  const { source, entries } = value;
  if (source !== 'declared' && source !== 'listing') return null;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const parsed: [number, string, string | null][] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 3) return null;
    const [pr, rev, disp] = entry;
    if (
      typeof pr !== 'number' ||
      !Number.isSafeInteger(pr) ||
      pr <= 0 ||
      typeof rev !== 'string' ||
      !REVISION_RE.test(rev) ||
      !(disp === null || isNonblankString(disp))
    ) {
      return null;
    }
    parsed.push([pr, rev, disp]);
  }
  return { source, entries: parsed };
}

const NEXT_QUEUE_KEYS = new Set(['prNumber', 'head', 'text']);

/** Validate the same ordered prose queue on the task note and the crash copy. */
export function isLeadQueue(value: unknown): value is LeadQueueItem[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (row) =>
        isPlainObject(row) &&
        hasOnlyAllowedKeys(row, NEXT_QUEUE_KEYS) &&
        typeof row.prNumber === 'number' &&
        Number.isSafeInteger(row.prNumber) &&
        row.prNumber > 0 &&
        (row.head === undefined ||
          (typeof row.head === 'string' && /^[a-f0-9]{7,64}$/i.test(row.head))) &&
        isNonblankString(row.text),
    )
  );
}

function parseHandoffPayload(value: unknown): ParsedPrLeadHandoff | ParsedTaskLeadHandoff | null {
  if (!isPlainObject(value)) return null;
  const sourceTaskIds = parseSourceIds(value.sourceTaskIds);
  const blockers = parseBlockers(value.blockers);
  const savedNextAction = isNonblankString(value.savedNextAction) ? value.savedNextAction : null;
  if (!sourceTaskIds || !blockers || !savedNextAction) return null;

  if (
    hasOnlyAllowedKeys(value, PR_HANDOFF_KEYS) &&
    'prNumber' in value &&
    'revisionSha' in value &&
    'receiptId' in value
  ) {
    const { prNumber, revisionSha, receiptId, nextQueue, savedPrQueue: rawQueue } = value;
    if (nextQueue !== undefined && !isLeadQueue(nextQueue)) return null;
    if (
      typeof prNumber === 'number' &&
      Number.isSafeInteger(prNumber) &&
      prNumber > 0 &&
      typeof revisionSha === 'string' &&
      REVISION_RE.test(revisionSha) &&
      typeof receiptId === 'string' &&
      RECEIPT_RE.test(receiptId)
    ) {
      let savedPrQueue: ParsedSavedPrQueue | undefined;
      if (rawQueue !== undefined) {
        const parsedQueue = parseSavedPrQueue(rawQueue);
        if (!parsedQueue) return null;
        savedPrQueue = parsedQueue;
      }
      return {
        sourceTaskIds,
        prNumber,
        revisionSha,
        receiptId,
        blockers,
        savedNextAction,
        ...(nextQueue && { nextQueue }),
        ...(savedPrQueue !== undefined ? { savedPrQueue } : {}),
      };
    }
    return null;
  }

  if (hasExactKeys(value, TASK_HANDOFF_KEYS)) {
    const { kind, taskStatus, taskUpdatedAt } = value;
    if (
      kind === 'task' &&
      typeof taskStatus === 'string' &&
      TASK_STATUS_SET.has(taskStatus) &&
      isNonblankString(taskUpdatedAt)
    ) {
      return {
        kind: 'task',
        sourceTaskIds,
        taskStatus: taskStatus as TaskStatus,
        taskUpdatedAt,
        blockers,
        savedNextAction,
      };
    }
    return null;
  }

  return null;
}

/**
 * Parse a whole JSON note, optionally prefixed by the UTC stamp written by
 * `tasks.update`. Never extracts fields from prose or partial snippets.
 *
 * @param note - Raw note string from a task or update input.
 * @returns Parsed JSON value, or `null` when absent or not valid JSON.
 */
export function noteValue(note?: string): unknown {
  if (!note) return null;
  try {
    return JSON.parse(note.replace(NOTE_STAMP_RE, ''));
  } catch {
    return null;
  }
}

/**
 * Type guard for a parsed note object carrying the `leadHandoff` wrapper key,
 * regardless of whether its payload is valid.
 *
 * @param value - Parsed JSON value returned by {@link noteValue}.
 * @returns `true` when `value` is a non-null object containing `leadHandoff`.
 */
export function isHandoffValue(value: unknown): value is { leadHandoff: unknown } {
  return !!value && typeof value === 'object' && 'leadHandoff' in value;
}

/**
 * Return whether a raw note string is written as a lead handoff or retirement
 * wrapper, whether or not its contents are valid (T15639, T15739).
 *
 * @param note - Raw note string to inspect.
 * @returns `true` when the note parses as an object with a `leadHandoff` key.
 */
export function isHandoffNote(note: string): boolean {
  return isHandoffValue(noteValue(note));
}

/**
 * Whether a parsed note is marked as saved by a session that was not the verified lead
 * (T15649). Notes from before that mark count as verified.
 *
 * @param value - Parsed JSON value returned by {@link noteValue}.
 * @returns `true` only for the explicit mark.
 */
export function isUnverifiedValue(value: unknown): boolean {
  return isPlainObject(value) && value.unverified === true;
}

/**
 * Whether a parsed checkpoint note was saved under the rule that a save retires no hold (T16632).
 * One without the mark is older: what it retired stays retired.
 *
 * @param value - Parsed JSON value returned by {@link noteValue}.
 * @returns `true` only for the explicit mark.
 */
export function keepsHolds(value: unknown): boolean {
  return isPlainObject(value) && value.keepsHolds === true;
}

/** The stored class of an unverified save. Undefined for any other note, or one without a class. */
function seatOf(value: unknown): HandoffSeat | undefined {
  const seat = isPlainObject(value) && isUnverifiedValue(value) ? value.seat : undefined;
  return seat === 'beside' || seat === 'provisional' || seat === 'none' ? seat : undefined;
}

/**
 * Validate a parsed JSON value as a complete typed lead checkpoint note without
 * loading `zod`, session, or checkpoint modules (T15739).
 *
 * @param value - Parsed JSON value returned by {@link noteValue}.
 * @returns Validated checkpoint note, or `null` when malformed.
 */
export function parseLeadCheckpointValue(value: unknown): ParsedLeadCheckpointNote | null {
  if (!isPlainObject(value)) return null;
  const leadHandoff = parseHandoffPayload(value.leadHandoff);
  if (!leadHandoff) return null;
  let queueDigest: string | undefined;
  if (value.queueDigest !== undefined) {
    if (typeof value.queueDigest !== 'string' || !DIGEST_RE.test(value.queueDigest)) return null;
    queueDigest = value.queueDigest;
  }
  let headsDigest: string | undefined;
  if (value.headsDigest !== undefined) {
    if (typeof value.headsDigest !== 'string' || !DIGEST_RE.test(value.headsDigest)) return null;
    headsDigest = value.headsDigest;
  }
  if (value.headsUnverified !== undefined && value.headsUnverified !== true) return null;
  const rootNotes = parseRootNotes(value.rootNotes);
  return {
    ...(rootNotes !== undefined ? { rootNotes } : {}),
    ...(queueDigest !== undefined ? { queueDigest } : {}),
    ...(headsDigest !== undefined ? { headsDigest } : {}),
    ...(value.headsUnverified === true ? { headsUnverified: true } : {}),
    leadHandoff,
  };
}

/**
 * Parse a complete typed lead checkpoint note without reading or changing
 * project state (T15426, T15739).
 *
 * @param note - Raw note string from a task.
 * @returns Validated checkpoint note, or `null` when malformed.
 */
export function parseLeadCheckpointNote(note: string): ParsedLeadCheckpointNote | null {
  return parseLeadCheckpointValue(noteValue(note));
}

/**
 * Return the typed handoff in force among one task's notes, with its 1-based position.
 * The newest one wins, except a save that is known not to be the lead's: that one stays beside
 * the handoff before it as `newer` (T16164). So does an unverified save without a stored class
 * after a verified one. An unverified save in force carries the last verified one along.
 * A handoff must parse whole and name `taskId` as its own root, so a
 * malformed or misplaced one is treated as an ordinary note. An explicit
 * retirement (`leadHandoff: null`) ends the search: nothing older is in force
 * (T15639, T15739).
 *
 * @param taskId - Task id that must match `leadHandoff.sourceTaskIds[0]`.
 * @param notes - Ordered task note history.
 * @returns Newest matching handoff, or `null` when absent or retired.
 */
export function newestLeadHandoff(
  taskId: string,
  notes: readonly unknown[],
): NewestLeadHandoffMatch | null {
  const unverified: NewestLeadHandoffMatch[] = [];
  let verified: NewestLeadHandoffMatch | undefined;
  for (let index = notes.length - 1; index >= 0; index--) {
    const note = notes[index];
    if (typeof note !== 'string' || !note.includes('"leadHandoff"')) continue;
    const value = noteValue(note);
    if (isHandoffValue(value) && value.leadHandoff === null) break;
    const parsed = parseLeadCheckpointValue(value);
    if (parsed && parsed.leadHandoff.sourceTaskIds[0] === taskId) {
      const { leadHandoff: saved, rootNotes } = parsed;
      const found = { saved, note, noteNumber: index + 1, rootNotes };
      if (!isUnverifiedValue(value)) {
        verified = found;
        break;
      }
      unverified.unshift({ ...found, unverified: true, seat: seatOf(value) });
    }
  }
  let inForce = verified;
  let besides: NewestLeadHandoffMatch[] = [];
  for (const save of unverified) {
    const stays = save.seat ? save.seat === 'beside' : !!verified;
    if (stays && inForce && inForce.seat !== 'beside') besides.push(save);
    else [inForce, besides] = [save, []];
  }
  if (!inForce) return null;
  return {
    ...inForce,
    ...(besides.length && {
      newer: besides.at(-1),
      besides: besides.map(({ noteNumber }) => noteNumber),
    }),
    ...(inForce.unverified && verified && { lastVerified: verified }),
  };
}
