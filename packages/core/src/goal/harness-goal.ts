/**
 * Goals the owner set with `/goal` in Claude Code, read from its session files (T16589).
 *
 * Claude Code records each goal with its full text when it is set, judged, cleared or
 * met. Only those records are read, and nothing else of a session. The end-of-turn hook
 * asks this on every turn, so it loads neither store nor runtime.
 *
 * @module @cleocode/core/goal/harness-goal
 * @task T16589
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { GoalRunCopy } from '@cleocode/contracts';
import { claudeSessionFolder } from '../paths.js';

type Env = Readonly<Record<string, string | undefined>>;

const CHUNK_BYTES = 4 * 1024 * 1024;
/** Most of one session file that a hook or a read looks at. Every judged turn repeats the goal. */
const TAIL_BYTES = 4 * CHUNK_BYTES;
/** shortcut: a session file the end-of-turn hook never saw counts for a week; raise it when one is missed. */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** What Claude Code recorded about a goal at one moment. */
export interface GoalRecordLine {
  /** The owner's full text. */
  readonly text: string;
  /** `set`, `open` after a turn that did not meet it, `met`, or `cleared` with `/goal clear`. */
  readonly event: 'set' | 'open' | 'met' | 'cleared';
  /** Why the harness judged so. */
  readonly reason: string | null;
  /** Judged turns, once the harness gives them. */
  readonly turns: number | null;
  /** Epoch milliseconds. */
  readonly at: number;
}

/** One goal of a harness session, in the state its records leave it. */
export interface HarnessGoal {
  /** Id of its row in the store. */
  readonly id: string;
  /** Harness session it was set in. */
  readonly sessionId: string;
  /** The owner's full text. */
  readonly text: string;
  /** Its state as a run copy: there is no run of the goal runtime. */
  readonly run: GoalRunCopy;
}

/** One session file with goal records the store has not seen, or with more unread than was looked at. */
export interface UnreadGoals {
  /** The session file. */
  readonly path: string;
  /** The harness session. */
  readonly sessionId: string;
  /** Its unread goal records, oldest first. Empty when only the end of the file was read. */
  readonly records: readonly GoalRecordLine[];
}

/** How far each session file was read, for one store file. */
interface ReadMarks {
  readonly store: string;
  readonly read: Readonly<Record<string, number>>;
}

const marksFile = (root: string): string => join(root, '.cleo', 'cache', 'harness-goals.json');

function loadMarks(root: string): ReadMarks {
  try {
    const saved: Partial<ReadMarks> = JSON.parse(readFileSync(marksFile(root), 'utf8'));
    return { store: saved.store ?? '', read: saved.read ?? {} };
  } catch {
    return { store: '', read: {} };
  }
}

/**
 * Record how far a session file was read. A lost entry only means that it is read again.
 *
 * @param root - Project root.
 * @param path - The session file.
 * @param offset - Bytes read.
 * @param store - The store file that holds what was read; without one, the recorded one stays.
 */
export function markRead(root: string, path: string, offset: number, store?: string): void {
  const marks = loadMarks(root);
  const kept = Object.entries(marks.read).filter(([file]) => existsSync(file));
  const same = store === undefined || store === marks.store;
  // Into another store file, nothing was read yet.
  const read = Object.fromEntries(kept.map(([file, at]) => [file, same ? at : 0]));
  const file = marksFile(root);
  mkdirSync(dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.tmp`;
  writeFileSync(
    pending,
    JSON.stringify({ store: store ?? marks.store, read: { ...read, [path]: offset } }),
  );
  renameSync(pending, file);
}

/** One line of a session file as a goal record, or `null` for anything else. */
function goalRecord(line: string): GoalRecordLine | null {
  try {
    const { type, timestamp, attachment } = JSON.parse(line);
    // Text that only quotes such a record is inside another type of record.
    if (type !== 'attachment' || attachment?.type !== 'goal_status') return null;
    const { condition, met, sentinel, reason, iterations } = attachment;
    if (typeof condition !== 'string' || typeof met !== 'boolean') return null;
    // A sentinel marks a command of the owner, not a verdict: met with it means cleared.
    const event = sentinel === true ? (met ? 'cleared' : 'set') : met ? 'met' : 'open';
    return {
      text: condition,
      event,
      reason: typeof reason === 'string' ? reason : null,
      turns: Number.isSafeInteger(iterations) ? iterations : null,
      at: Date.parse(timestamp) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * The goal records of a session file from an offset on. Session files can exceed a
 * gigabyte, so it is read in parts, and only lines that can be a goal record are parsed.
 *
 * @param path - The session file.
 * @param from - Offset to start at.
 * @returns The records, and the offset after the last whole line.
 */
export function readGoalRecords(
  path: string,
  from: number,
): { readonly records: readonly GoalRecordLine[]; readonly end: number } {
  const records: GoalRecordLine[] = [];
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    let at = from > size ? 0 : from;
    let carry = Buffer.alloc(0);
    while (at < size) {
      const part = Buffer.alloc(Math.min(CHUNK_BYTES, size - at));
      const got = readSync(fd, part, 0, part.length, at);
      if (got === 0) break;
      at += got;
      const data = Buffer.concat([carry, part.subarray(0, got)]);
      const last = data.lastIndexOf(10);
      carry = data.subarray(last + 1);
      let hit = last < 0 ? -1 : data.indexOf('"goal_status"');
      while (hit >= 0 && hit < last) {
        const end = data.indexOf(10, hit);
        const record = goalRecord(data.toString('utf8', data.lastIndexOf(10, hit) + 1, end));
        if (record) records.push(record);
        hit = data.indexOf('"goal_status"', end);
      }
    }
    return { records, end: at - carry.length };
  } finally {
    closeSync(fd);
  }
}

/**
 * The last records a session file has after an offset, from a bounded part of it.
 * `skipped` when none is in that part and unread lines stand before it.
 */
function readTail(
  path: string,
  offset: number,
  limit: number,
): ReturnType<typeof readGoalRecords> & { readonly skipped: boolean } {
  const { size } = statSync(path);
  if (offset === size) return { records: [], end: size, skipped: false };
  const start = offset > size ? 0 : offset;
  const read = readGoalRecords(path, Math.max(start, size - limit));
  return { ...read, skipped: read.records.length === 0 && size - limit > start };
}

/**
 * Note that a session file grew, at the end of a turn.
 *
 * @param root - Project root.
 * @param path - The session file the harness named.
 * @param limit - Most of its end that is read here.
 * @returns Whether it holds goal records the store has not seen, or may hold some.
 */
export function noteSession(root: string, path: string, limit = TAIL_BYTES): boolean {
  if (!path.endsWith('.jsonl') || !existsSync(path)) return false;
  const known = loadMarks(root).read[path];
  const { records, end, skipped } = readTail(path, known ?? 0, limit);
  if (records.length === 0 && !skipped) {
    if (end !== known) markRead(root, path, end);
    return false;
  }
  // The copy finds the file by its entry here, wherever the harness keeps it.
  if (known === undefined) markRead(root, path, 0);
  return true;
}

/** The session files of a project: those a turn end named, and the recent ones in Claude Code's folder. */
function sessionFiles(root: string, env: Env): string[] {
  const folder = claudeSessionFolder(root, env);
  const recent = existsSync(folder)
    ? readdirSync(folder)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => join(folder, name))
        .filter((path) => statSync(path).mtimeMs > Date.now() - RECENT_MS)
    : [];
  return [...new Set([...Object.keys(loadMarks(root).read), ...recent])].filter((path) =>
    existsSync(path),
  );
}

/**
 * The session files with goal records the store has not seen. A file without any is
 * marked as read, but never past lines nobody looked at.
 *
 * @param root - Project root.
 * @param store - The store file; what another one holds counts as unread.
 * @param whole - Read all that is unread, not only the end of each file.
 * @param env - Environment that says where Claude Code keeps its files.
 * @param limit - Most of the end of a file that is read when `whole` is not set.
 * @returns One entry per session file with such records, or that must be read whole, with the offset read up to.
 */
export function unreadGoals(
  root: string,
  store: string,
  whole = false,
  env: Env = process.env,
  limit = TAIL_BYTES,
): (UnreadGoals & { readonly end: number })[] {
  const marks = loadMarks(root);
  return sessionFiles(root, env).flatMap((path) => {
    const offset = marks.store === store ? (marks.read[path] ?? 0) : 0;
    const tail = readTail(path, offset, limit);
    if (tail.records.length === 0 && !tail.skipped) {
      if (tail.end !== offset) markRead(root, path, tail.end, store);
      return [];
    }
    const { records, end } = whole ? readGoalRecords(path, offset) : tail;
    return [{ path, sessionId: basename(path, '.jsonl'), records, end }];
  });
}

/**
 * When a session last wrote anything. A long turn writes no goal record, but its file grows.
 *
 * @param root - Project root.
 * @param sessionId - The harness session.
 * @param env - Environment that says where Claude Code keeps its files.
 * @returns Epoch milliseconds, 0 when its file is not found.
 */
export function sessionActiveAt(root: string, sessionId: string, env: Env = process.env): number {
  const name = `${sessionId}.jsonl`;
  const paths = Object.keys(loadMarks(root).read).filter((path) => basename(path) === name);
  return Math.max(
    0,
    ...[...paths, join(claudeSessionFolder(root, env), name)].map(
      (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    ),
  );
}

/**
 * The goals of one session after its records. A session has one goal at a time: a new
 * one replaces the one before. Reading the same records twice changes nothing.
 *
 * `/goal clear` ends the loop of the harness and not the goal: a program that owns the
 * session can send it too, so the record does not say by whom. A goal ended with
 * `cleo goal end` is open again when its session sets it again later.
 *
 * @param sessionId - The harness session.
 * @param records - Its goal records, oldest first.
 * @param before - Its goals as the store holds them.
 * @returns Every goal of the session.
 */
export function goalsAfter(
  sessionId: string,
  records: readonly GoalRecordLine[],
  before: readonly HarnessGoal[] = [],
): HarnessGoal[] {
  const goals = new Map(before.map((goal) => [goal.id, goal]));
  for (const { text, event, reason, turns, at } of records) {
    const digest = createHash('sha256').update(text).digest('hex').slice(0, 12);
    const id = `claude:${sessionId}:${digest}`;
    const held = goals.get(id)?.run;
    const open = event === 'set' || event === 'open';
    if (open)
      for (const [other, goal] of goals)
        if (other !== id && ['running', 'aborted'].includes(goal.run.status))
          goals.set(other, { ...goal, run: { ...goal.run, status: 'superseded' } });
    goals.set(id, {
      id,
      sessionId,
      text,
      run: {
        status: open ? 'running' : event === 'met' ? 'complete' : 'aborted',
        engineRevision: 0,
        turn: turns ?? held?.turn ?? 0,
        harness: 'claude',
        harnessSessionId: sessionId,
        criteria: [],
        next: open ? (reason ?? held?.next ?? null) : null,
        startedAt: Math.min(held?.startedAt ?? at, at),
        updatedAt: at,
        endedBy: event === 'cleared' ? 'unknown' : null,
        ...(held?.ended && !(event === 'set' && at > held.ended.at) && { ended: held.ended }),
      },
    });
  }
  return [...goals.values()];
}
