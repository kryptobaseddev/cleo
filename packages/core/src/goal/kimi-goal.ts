/**
 * Goals the owner set with `/goal` in Kimi, read from its session files (T16664).
 *
 * Kimi writes a line when a goal is set, changed or cleared. Only the first one has the
 * text, so a session is read from its start once, and from there on what was added. Only
 * goal lines are read, and nothing else of a session.
 *
 * @module @cleocode/core/goal/kimi-goal
 * @task T16664
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { GoalRunCopy } from '@cleocode/contracts';
import { kimiHomes } from '../paths.js';
import { type HarnessGoal, loadMarks, markRead, readRecords } from './harness-goal.js';
import { placeOf } from './harness-place.js';

type Env = Readonly<Record<string, string | undefined>>;

const MARKS = 'kimi-goals.json';

/** shortcut: a session that wrote nothing for a week, and was never read, is left out; raise it when one is missed. */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** Most unread bytes of one session that a list reads at once; a copy reads them all. */
export const KIMI_READ_BYTES = 256 * 1024 * 1024;

/** One goal line of a Kimi session. */
export interface KimiRecord {
  readonly event: 'create' | 'update' | 'clear';
  /** Epoch milliseconds. */
  readonly at: number;
  /** The owner's full text, with the completion criterion when one was given. */
  readonly text?: string;
  /** Kimi's own state. */
  readonly status?: string;
  /** Why it stopped. */
  readonly reason?: string;
  readonly turns?: number;
  readonly tokens?: number;
  readonly milliseconds?: number;
  readonly limits?: {
    readonly turns?: number;
    readonly tokens?: number;
    readonly milliseconds?: number;
  };
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** One line of a session file as a goal record, or `null` for anything else. */
function kimiRecord(line: string): KimiRecord | null {
  try {
    const row = JSON.parse(line);
    // Text that only quotes such a line is inside another type of line.
    const event = ['create', 'update', 'clear'].find((name) => row.type === `goal.${name}`);
    if (!event) return null;
    const objective = text(row.objective);
    const criterion = text(row.completionCriterion);
    const { turnBudget, tokenBudget, wallClockBudgetMs } = row.budgetLimits ?? {};
    return {
      event: event as KimiRecord['event'],
      at: count(row.time) ?? 0,
      text: objective && criterion ? `${objective}\n\nComplete when: ${criterion}` : objective,
      status: text(row.status),
      reason: text(row.reason),
      turns: count(row.turnsUsed),
      tokens: count(row.tokensUsed),
      milliseconds: count(row.wallClockMs),
      ...(row.budgetLimits && {
        limits: {
          turns: count(turnBudget),
          tokens: count(tokenBudget),
          milliseconds: count(wallClockBudgetMs),
        },
      }),
    };
  } catch {
    return null;
  }
}

/** The session files of a project, by session: Kimi lists every session with its folder. */
function sessionsOf(root: string, home: string): Map<string, string> {
  const files = new Map<string, string>();
  const index = join(home, 'session_index.jsonl');
  if (!existsSync(index)) return files;
  const places = new Map<string, readonly string[]>();
  for (const line of readFileSync(index, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // Kimi is just writing this line.
    }
    const id = text(row['sessionId']);
    if (!id) continue;
    if (row['deleted']) {
      files.delete(id);
      continue;
    }
    files.set(id, join(text(row['sessionDir']) ?? '', 'agents', 'main', 'wire.jsonl'));
    places.set(
      id,
      [text(row['projectRoot']), text(row['workDir'])].flatMap((path) => path ?? []),
    );
  }
  const read = loadMarks(root, MARKS).read;
  for (const [id, file] of files) {
    // Times first: most sessions of a long list are old ones of other projects.
    const at = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const known = read[file] !== undefined;
    const own = () =>
      places.get(id)?.some((cwd) => placeOf(root, { cwd, origin: null }) === true) === true;
    if (at === 0 || (!known && (at < Date.now() - RECENT_MS || !own()))) files.delete(id);
  }
  return files;
}

/** What Kimi recorded for a project that the store has not seen. */
export interface UnreadKimiGoals {
  /** One entry per session with new goal records. Without records it must be read by a copy. */
  readonly sessions: readonly {
    readonly sessionId: string;
    readonly path: string;
    readonly records: readonly KimiRecord[];
    /** Offset read up to. */
    readonly end: number;
  }[];
  /** One line for the owner when something was not read, else `null`. */
  readonly problem: string | null;
}

/**
 * The goal records of Kimi that the store has not seen. Never throws: what cannot be read
 * is said in `problem`. A session without new goal records is marked as read.
 *
 * @param root - Real path of the project root.
 * @param store - The store file; what another one holds counts as unread.
 * @param whole - Read all that is unread, however much it is.
 * @param env - Environment that says where Kimi keeps its files.
 * @param limit - Most of one session that is read when `whole` is not set.
 * @returns What is new.
 */
export function unreadKimiGoals(
  root: string,
  store: string,
  whole = false,
  env: Env = process.env,
  limit = KIMI_READ_BYTES,
): UnreadKimiGoals {
  const sessions: UnreadKimiGoals['sessions'][number][] = [];
  const problems: string[] = [];
  const attempt = (read: () => void): void => {
    try {
      read();
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  };
  const marks = loadMarks(root, MARKS);
  for (const home of kimiHomes(root, env))
    attempt(() => {
      for (const [sessionId, path] of sessionsOf(root, home))
        attempt(() => {
          const { size } = statSync(path);
          const seen = marks.store === store ? (marks.read[path] ?? 0) : 0;
          const from = seen > size ? 0 : seen;
          if (from === size) return;
          if (!whole && size - from > limit) {
            problems.push(`${path} has ${size - from} unread bytes, the next copy reads them`);
            sessions.push({ sessionId, path, records: [], end: from });
            return;
          }
          const { records, end } = readRecords(path, from, '{"type":"goal.', kimiRecord);
          if (records.length > 0) sessions.push({ sessionId, path, records, end });
          else if (end !== seen) markKimiRead(root, path, end, store);
        });
    });
  return {
    sessions,
    problem: problems.length > 0 ? `Kimi goals could not be read: ${problems.join('; ')}` : null,
  };
}

/**
 * Record how far a session file of Kimi was read. Call it only after the commit.
 *
 * @param root - Real path of the project root.
 * @param path - The session file.
 * @param end - Offset read up to.
 * @param store - The store file that holds what was read.
 */
export function markKimiRead(root: string, path: string, end: number, store: string): void {
  markRead(root, path, end, store, MARKS);
}

/**
 * When a Kimi session last wrote anything: its session file grows during a long turn.
 *
 * @param root - Real path of the project root.
 * @param sessionId - The Kimi session.
 * @returns Epoch milliseconds, 0 when its file is not known or gone.
 */
export function kimiActiveAt(root: string, sessionId: string): number {
  const end = join(sessionId, 'agents', 'main', 'wire.jsonl');
  return Math.max(
    0,
    ...Object.keys(loadMarks(root, MARKS).read)
      .filter((path) => path.endsWith(end))
      .map((path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0),
  );
}

/** Kimi writes the clear of the old goal and the new goal in one step. */
const REPLACED_MS = 1000;

/**
 * The goals of one Kimi session after its records. A session has one goal at a time.
 * Reading the same records twice changes nothing.
 *
 * Kimi clears a goal itself once it is complete. One that is cleared before that stays
 * open until somebody ends it, as with the other harnesses: the line does not say by whom.
 * `cleo goal end` holds until the owner sets the goal again.
 *
 * @param sessionId - The Kimi session.
 * @param records - Its goal records, oldest first.
 * @param before - Its goals as the store holds them.
 * @returns Every goal of the session.
 */
export function kimiGoalsAfter(
  sessionId: string,
  records: readonly KimiRecord[],
  before: readonly HarnessGoal[] = [],
): HarnessGoal[] {
  const goals = new Map(before.map((goal) => [goal.id, goal]));
  const over = ['complete', 'superseded', 'aborted'];
  let current: string | undefined = [...before]
    .filter(({ run }) => !over.includes(run.status))
    .sort((a, b) => b.run.startedAt - a.run.startedAt)[0]?.id;
  let cleared: { readonly id: string; readonly at: number } | undefined;
  const change = (id: string, run: Partial<GoalRunCopy>): void => {
    const goal = goals.get(id);
    if (goal) goals.set(id, { ...goal, run: { ...goal.run, ...run } });
  };
  for (const record of records) {
    const { event, at } = record;
    if (event === 'create' && record.text) {
      const digest = createHash('sha256').update(record.text).digest('hex').slice(0, 12);
      const id = `kimi:${sessionId}:${digest}`;
      const old: string | undefined =
        cleared && at - cleared.at < REPLACED_MS ? cleared.id : current;
      if (old && old !== id) change(old, { status: 'superseded', endedBy: null });
      const ended = goals.get(id)?.run.ended;
      goals.set(id, {
        id,
        sessionId,
        text: record.text,
        run: {
          status: 'running',
          engineRevision: 0,
          turn: 0,
          harness: 'kimi',
          harnessSessionId: sessionId,
          criteria: [],
          next: null,
          startedAt: at,
          updatedAt: at,
          endedBy: null,
          usage: { tokenBudget: null, tokensUsed: 0, secondsUsed: 0 },
          ...(ended && at <= ended.at && { ended }),
        },
      });
      current = id;
      cleared = undefined;
    } else if (current) {
      const run = goals.get(current)?.run;
      if (!run) continue;
      if (event === 'clear') {
        if (run.status !== 'complete') {
          change(current, { status: 'aborted', endedBy: 'unknown', updatedAt: at });
          cleared = { id: current, at };
        }
        current = undefined;
        continue;
      }
      const { status, reason, limits, turns, tokens, milliseconds } = record;
      const used = run.usage ?? { tokenBudget: null, tokensUsed: 0, secondsUsed: 0 };
      change(current, {
        ...(status && {
          status: status === 'active' ? 'running' : status,
          next: status === 'active' ? null : (reason ?? null),
        }),
        turn: turns ?? run.turn,
        updatedAt: at,
        usage: {
          ...used,
          tokensUsed: tokens ?? used.tokensUsed,
          ...(milliseconds !== undefined && { secondsUsed: Math.round(milliseconds / 1000) }),
          ...(limits?.tokens !== undefined && { tokenBudget: limits.tokens }),
          ...(limits?.turns !== undefined && { turnBudget: limits.turns }),
          ...(limits?.milliseconds !== undefined && {
            secondsBudget: Math.round(limits.milliseconds / 1000),
          }),
        },
      });
    }
  }
  return [...goals.values()];
}
