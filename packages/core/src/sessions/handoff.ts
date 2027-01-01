/**
 * Session handoff computation and persistence.
 *
 * Creates structured handoff data when a session ends, containing:
 * - Last focused task
 * - Tasks completed and created
 * - Decisions recorded
 * - Next suggested tasks
 * - Open blockers and bugs
 * - Human override notes
 *
 * @task T4915
 * @epic T4914
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  KnowledgeCoverage,
  ProjectHandoff,
  ProjectHandoffWorkstream,
  ScoreTaskContext,
  Session,
  SessionContinuation,
  SessionEndInputs,
  SessionEndResult,
  SessionHandoffShowParams,
  Task,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { ActionPrStatus } from '@cleocode/contracts/resume.js';
import { retainedActionReceipt } from '../dispatch/mvi-projection.js';
import { CleoError } from '../errors.js';
import { getLogger } from '../logger.js';
import { assessKnowledgeCoverage } from '../nexus/knowledge.js';
import { trackBackgroundOp } from '../store/background-ops.js';
import { type DataAccessor, getTaskAccessor } from '../store/data-accessor.js';
import {
  findNewestEndedSession,
  insertHandoffEntry,
  readSessionHoldCandidates,
} from '../store/session-store.js';
import { rankTasks } from '../task-tools/score-task-priority.js';
import { loadOpenScopeTasks, loadRankingContext } from '../tasks/task-next.js';
import { getDecisionLog } from './decisions.js';

const execFileAsync = promisify(execFile);

/**
 * Handoff data schema - structured state for session transition.
 */
export interface HandoffData {
  /** CLEO derived the steps and task status from an automatic closure. */
  generatedContinuation?: true;
  /** The end that gave this handoff was killed; a sweep closed the session with it at this time (T16281). */
  interruptedEnd?: { closedAt: string };
  /** Historical only. These tasks may now be blocked, completed or held by a new session. */
  claimedTaskIdsAtEnd?: string[];
  /** Assessment captured with this handoff; later corrections are presented separately. */
  knowledgeCoverage?: KnowledgeCoverage;
  /** Last task being worked on */
  lastTask: string | null;
  /** Tasks completed in session */
  tasksCompleted: string[];
  /** Tasks created in session */
  tasksCreated: string[];
  /** Count of decisions recorded */
  decisionsRecorded: number;
  /** Top-3 from tasks.next */
  nextSuggested: string[];
  /** Tasks with blockers */
  openBlockers: string[];
  /** Open bugs */
  openBugs: string[];
  /**
   * Human override note. **Always present** — `null` when none was recorded.
   *
   * GH #1277: this was `note?: string`, assigned only when a note existed, so
   * a handoff that recorded no note omitted the key and read as a complete
   * handoff. Absence and emptiness must not be the same byte sequence.
   */
  note: string | null;
  /**
   * Length of {@link note} in characters, `0` when none was recorded.
   *
   * Lets a consumer distinguish "no note" from "note withheld by a projection"
   * without carrying the note itself.
   */
  noteChars: number;
  /**
   * Human override next action. **Always present** — `null` when none was set.
   *
   * GH #1277: carried the identical defect to {@link note} — assigned only
   * under `if (options.nextAction)`, so both "none set" and "set to an empty
   * string" collapsed into an absent key. Fixed in the same change, because a
   * `requireKeys` rule that guards `note` while its twin sits beside it
   * knowingly under-covers the object it names.
   */
  nextAction: string | null;
  /** On read, saved actions carry no verified PR state. */
  actionPrStatus?: ActionPrStatus;
  /**
   * Length of {@link nextAction} in characters, `0` when none was set.
   *
   * Same purpose as {@link noteChars}: separates "not set" from "withheld by a
   * projection" without carrying the value.
   */
  nextActionChars: number;
  /** Preserve the clipping disclosure alongside the saved action. */
  nextActionTruncation?: SessionEndResult['nextActionTruncation'];
  /**
   * Structured continuation the agent gave at session end (T14959), `null`
   * when it gave none. Absent only on handoffs written before T14959.
   */
  continuation?: SessionContinuation | null;
}

/**
 * Options for computing handoff data.
 */
export interface ComputeHandoffOptions {
  sessionId: string;
  /** Optional human note override */
  note?: string;
  /** Optional human next action override */
  nextAction?: string;
  /** Optional structured continuation (T14959); normalized before it is stored. */
  continuation?: Partial<SessionContinuation>;
}

/** Most items kept per continuation list. */
export const CONTINUATION_MAX_ITEMS = 50;

/** Most characters kept per continuation item. */
export const CONTINUATION_MAX_CHARS = 500;

/** The continuation lists, in display order. */
export const CONTINUATION_KEYS: readonly (keyof SessionContinuation)[] = [
  'changedWork',
  'nextActions',
  'blockers',
  'branches',
  'worktrees',
  'prHeads',
  'refs',
];

/** Reject explicit instructions that normalization would silently discard before ending a session. */
export function continuationInputError(input: Partial<SessionContinuation>): string | null {
  for (const key of CONTINUATION_KEYS) {
    const items = input[key];
    if (items === undefined) continue;
    if (!Array.isArray(items)) return `${key} must be a list of strings.`;
    const seen = new Set<string>();
    for (const item of items) {
      if (typeof item !== 'string') return `${key} must contain only strings.`;
      const text = item.trim();
      if (!text) continue;
      // Next actions have a per-step truncation receipt. No other field has one.
      if (key !== 'nextActions' && text.length > CONTINUATION_MAX_CHARS)
        return `${key} contains an item longer than ${CONTINUATION_MAX_CHARS} characters.`;
      seen.add(text);
      if (seen.size > CONTINUATION_MAX_ITEMS)
        return `${key} contains more than ${CONTINUATION_MAX_ITEMS} distinct items.`;
    }
  }
  return null;
}

/**
 * Normalize a structured session continuation (T14959): trim each item, drop
 * empty and repeated ones, and bound every list ({@link CONTINUATION_MAX_ITEMS}
 * items of {@link CONTINUATION_MAX_CHARS} characters) so a handoff row stays small.
 *
 * @param input - The continuation as given; any list may be missing.
 * @returns The continuation with every list present, or `null` when all are empty.
 * @example
 * ```ts
 * normalizeContinuation({ nextActions: [' rerun CI ', 'rerun CI'] });
 * // { changedWork: [], nextActions: ['rerun CI'], blockers: [], ... }
 * ```
 */
export function normalizeContinuation(
  input: Partial<SessionContinuation> | null | undefined,
  clipped?: { step: number; originalChars: number }[],
  storedSteps = false,
): SessionContinuation | null {
  if (!input) return null;
  const clean = (items: unknown, actions = false): string[] => {
    if (!Array.isArray(items)) return [];
    const kept: string[] = [];
    const originals = new Set<string>();
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const original = item.trim();
      const text = original.slice(0, CONTINUATION_MAX_CHARS);
      // Only originals identify duplicates. Distinct stored actions can now
      // have identical prefixes, so their positions must survive a reread.
      if (!text || (!(actions && storedSteps) && originals.has(actions ? original : text)))
        continue;
      originals.add(actions ? original : text);
      kept.push(text);
      if (actions && original.length > text.length)
        clipped?.push({ step: kept.length, originalChars: original.length });
      if (kept.length === CONTINUATION_MAX_ITEMS) break;
    }
    return kept;
  };
  const out: SessionContinuation = {
    changedWork: clean(input.changedWork),
    nextActions: clean(input.nextActions, true),
    blockers: clean(input.blockers),
    branches: clean(input.branches),
    worktrees: clean(input.worktrees),
    prHeads: clean(input.prHeads),
    refs: clean(input.refs),
  };
  return CONTINUATION_KEYS.some((key) => out[key].length > 0) ? out : null;
}

/**
 * Compute handoff data for a session.
 * Gathers all session statistics and auto-computes structured state.
 */
export async function computeHandoff(
  projectRoot: string,
  options: ComputeHandoffOptions,
): Promise<HandoffData> {
  const accessor = await getTaskAccessor(projectRoot);

  // Load the one session (T14680: never the whole table)
  const sessions = await accessor.loadSessions({ id: options.sessionId });

  const session = sessions.find((s) => s.id === options.sessionId);
  if (!session) {
    throw new CleoError(ExitCode.SESSION_NOT_FOUND, `Session '${options.sessionId}' not found`);
  }

  // T14680: only the open tasks in the session's scope, never every task row.
  // Every handoff field below reads only non-terminal in-scope tasks, and the
  // ranking loads any dependency outside this set by id.
  const { tasks } = await loadOpenScopeTasks(accessor, session.scope);
  // Ranking leverage counts open dependents store-wide, as it did over every
  // row (terminal rows never counted), so a scoped session ranks against all
  // open tasks; a global one already holds them.
  const rankingPopulation =
    tasks.length > 0 &&
    session.scope.type !== 'global' &&
    (session.scope.rootTaskId ?? session.scope.epicId)
      ? (await loadOpenScopeTasks(accessor, undefined)).tasks
      : tasks;

  // Get decisions recorded during this session
  const decisions = await getDecisionLog(projectRoot, { sessionId: options.sessionId });

  // Compute handoff data
  const lastTaskId = session.taskWork?.taskId ?? null;
  const claims = session.stats?.claimsAtEnd;
  const { compactKnowledgeCoverage } = await import('../doctor/knowledge-summary.js');
  const clipped: { step: number; originalChars: number }[] = [];
  const continuation = normalizeContinuation(options.continuation, clipped);
  const first = clipped[0];
  const nextAction = continuation?.nextActions[0] ?? options.nextAction ?? null;
  const handoff: HandoffData = {
    // Compact, as every other caller stores it: the full report put 2.5 MB in
    // each handoff of a project with a large index (T15476).
    knowledgeCoverage: compactKnowledgeCoverage(await assessKnowledgeCoverage(projectRoot)),
    lastTask: lastTaskId,
    ...((session.status === 'ended' || session.status === 'orphaned') &&
      claims &&
      claims.endedAt === session.endedAt &&
      claims.taskIds?.length && { claimedTaskIdsAtEnd: claims.taskIds }),
    tasksCompleted: session.tasksCompleted ?? [],
    tasksCreated: session.tasksCreated ?? [],
    decisionsRecorded: decisions.length,
    nextSuggested: computeNextSuggested(
      tasks,
      (await loadRankingContext(accessor, rankingPopulation, { cwd: projectRoot })).ctx,
    ),
    openBlockers: tasks.filter((t) => t.status === 'blocked').map((t) => t.id),
    openBugs: tasks.filter((t) => (t.labels ?? []).includes('bug')).map((t) => t.id),
    // GH #1277 — emitted unconditionally. `null` is a recorded answer; an
    // absent key is not, and `cleanHandoff` strips the empty arrays around it
    // so the remainder reads as a complete handoff either way.
    note: options.note ?? null,
    noteChars: options.note?.length ?? 0,
    nextAction,
    nextActionChars: nextAction?.length ?? 0,
    ...(first && {
      nextActionTruncation: {
        truncated: true,
        ...first,
        count: clipped.length,
        steps: clipped,
        limit: CONTINUATION_MAX_CHARS,
        warning: `Shortened ${clipped.length} action(s). Step ${first.step} went from ${first.originalChars} to ${CONTINUATION_MAX_CHARS} characters. Verify the originals before acting.`,
      },
    }),
    // T14959: emitted unconditionally, like `note`; null when none was given.
    continuation,
  };

  return historicalAction(handoff);
}

/**
 * Compute top-3 next suggested tasks: the open in-scope tasks
 * ({@link loadOpenScopeTasks}), in THE comparator's order (D11161, T12692).
 */
function computeNextSuggested(openTasks: Task[], ranking: ScoreTaskContext): string[] {
  // T12692: THE comparator (D11161) — band, severity, tiebreak, createdAt, id.
  return rankTasks(openTasks, ranking)
    .map((r) => r.task.id)
    .slice(0, 3);
}

/**
 * Persist handoff data to a session (write-once, append-only).
 *
 * Writes the handoff JSON into `session_handoff_entries` via an INSERT.
 * The table enforces write-once semantics at the SQL level:
 *   - `insertHandoffEntry` rejects a second row for a session (T13777).
 *   - A BEFORE UPDATE trigger makes rows physically immutable.
 *   - An AFTER INSERT trigger mirrors the value to `sessions.handoff_json`
 *     so all existing read paths continue to work without modification.
 *
 * Throws `CleoError(SESSION_NOT_FOUND)` when the session does not exist.
 * Throws `CleoError(HANDOFF_ALREADY_PERSISTED)` when a handoff was already
 * written for this session.
 *
 * @task T1609
 */
export async function persistHandoff(
  projectRoot: string,
  sessionId: string,
  handoff: HandoffData,
): Promise<void> {
  const accessor = await getTaskAccessor(projectRoot);
  const sessions = await accessor.loadSessions({ id: sessionId });

  // Verify session exists before attempting the INSERT.
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) {
    throw new CleoError(ExitCode.SESSION_NOT_FOUND, `Session '${sessionId}' not found`);
  }

  // T15642: a STOP or HOLD written only here must outlive this handoff. First, so a
  // session that ended before (its write-once entry exists) still records a new one.
  // Failure never blocks the handoff, which carries the same text.
  try {
    const { captureSessionHolds } = await import('../store/lead-directives.js');
    await captureSessionHolds(projectRoot, sessionId, handoff);
  } catch (err) {
    getLogger('handoff').warn(
      { err, sessionId },
      'STOP or HOLD not recorded as a standing directive; it remains in the session handoff',
    );
  }

  const handoffJson = JSON.stringify(handoff);

  try {
    // INSERT into session_handoff_entries.
    // The AFTER INSERT trigger mirrors the value into sessions.handoff_json.
    await insertHandoffEntry(sessionId, handoffJson, projectRoot);
  } catch (err: unknown) {
    // Translate the UNIQUE constraint violation into a domain error so callers
    // don't have to inspect raw SQLite error messages.
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('UNIQUE constraint failed')) {
      throw new CleoError(
        ExitCode.ALREADY_EXISTS,
        `Handoff already persisted for session '${sessionId}'. ` +
          'session_handoff_entries is write-once (T1609).',
      );
    }
    throw err;
  }

  // T11639: best-effort refresh the GLOBAL session_manifest on handoff (a session-
  // state event). Re-reads the authoritative project row → re-projects the mirror.
  // Swallows all errors — a mirror failure NEVER fails handoff persistence (AC3).
  // Fire-and-forget.
  // Tracked (T13630): teardown settles it on the open handles; a failure is
  // recorded in the background ledger instead of being swallowed.
  trackBackgroundOp(() =>
    import('./session-manifest-mirror.js').then(({ reconcileSessionManifestOnStart }) =>
      reconcileSessionManifestOnStart(projectRoot, sessionId),
    ),
  );
}

/**
 * Get handoff data for a session.
 */
export async function getHandoff(
  projectRoot: string,
  sessionId: string,
): Promise<HandoffData | null> {
  const accessor = await getTaskAccessor(projectRoot);
  // T14681: read the one row, never the whole table.
  const sessions = await accessor.loadSessions({ id: sessionId });

  // Find session
  const session = sessions.find((s) => s.id === sessionId);

  if (!session) return null;

  // Try to get handoff from handoffJson property
  if (typeof session.handoffJson === 'string') {
    try {
      return historicalAction(JSON.parse(session.handoffJson) as HandoffData);
    } catch {
      // Fall through to null
    }
  }

  return null;
}

/** Status is read-time evidence. Never replay a prior or user-supplied verdict. */
export function historicalAction(handoff: HandoffData): HandoffData {
  delete handoff.actionPrStatus;
  if (handoff.nextActionTruncation) {
    const receipt = retainedActionReceipt(
      handoff.nextActionTruncation,
      handoff.continuation?.nextActions,
    );
    if (receipt) handoff.nextActionTruncation = receipt;
    // An ambiguous input position remains source evidence. The preview cannot
    // attribute it to one action, so it warns on all plausible cutoffs.
  }
  if (handoff.nextAction || handoff.continuation?.nextActions?.length)
    handoff.actionPrStatus = 'unknown';
  return handoff;
}

/** Parse a fresh copy, keeping historical debrief fields and clearing stale PR evidence. */
export function parseHistoricalDebrief(json: string): DebriefData {
  const debrief = JSON.parse(json) as DebriefData;
  if (debrief?.handoff) historicalAction(debrief.handoff);
  return debrief;
}

/** The handoff an ended session carries: its handoffJson, else its debrief's handoff. */
export function readSessionHandoff(session: Session): HandoffData | null {
  if (typeof session.handoffJson === 'string') {
    try {
      return historicalAction(JSON.parse(session.handoffJson) as HandoffData);
    } catch {
      // Skip invalid handoff data
    }
  }
  return readDebriefHandoff(session);
}

/**
 * {@link readSessionHandoff} without the coverage report, which no window reader
 * uses. Handoffs written before T15476 hold the full report as their first key,
 * megabytes each. An unescaped `"key":` never occurs inside a JSON string, so the
 * last `,"lastTask":` is the top-level key that follows it.
 */
function readWindowHandoff(session: Session): HandoffData | null {
  const json = session.handoffJson;
  if (typeof json === 'string' && json.startsWith('{"knowledgeCoverage":{')) {
    const next = json.lastIndexOf(',"lastTask":');
    if (next !== -1) {
      return readSessionHandoff({ ...session, handoffJson: `{${json.slice(next + 1)}` });
    }
  }
  return readSessionHandoff(session);
}

/** The nested handoff in a legacy debrief (T4959), if readable. @internal */
export function readDebriefHandoff(session: Session): HandoffData | null {
  if (typeof session.debriefJson === 'string') {
    try {
      return parseHistoricalDebrief(session.debriefJson)?.handoff ?? null;
    } catch {
      // Skip invalid debrief data
    }
  }
  return null;
}

/**
 * Get handoff data for the most recent ended session.
 * Filters by scope if provided. Pages through ended sessions (T14453) instead
 * of loading the whole table.
 */
export async function getLastHandoff(
  projectRoot: string,
  scope?: { type: string; epicId?: string; rootTaskId?: string },
  window?: HandoffWindow,
): Promise<{ sessionId: string; handoff: HandoffData } | null> {
  const scopeRootId = scope?.epicId ?? scope?.rootTaskId;
  const inScope = (s: Session): boolean => {
    if (!scope) return true;
    if (scope.type === 'global') return s.scope.type === 'global';
    // Match against both epicId and rootTaskId for cross-layer compatibility
    return s.scope.type === scope.type && (s.scope.rootTaskId ?? s.scope.epicId) === scopeRootId;
  };
  // The window is the newest ended sessions in this same order, so its first
  // match is the answer; a window that is not full holds every candidate.
  const recent = window?.rows.find((row) => row.handoff && inScope(row.session));
  const handoff = recent && readSessionHandoff(recent.session);
  if (recent && handoff) return { sessionId: recent.session.id, handoff };
  if (window && !window.full) return null;
  return findNewestEndedSession(
    await getTaskAccessor(projectRoot),
    { withHandoff: true, ...(scope ? { scopeType: scope.type } : {}) },
    (s) => {
      const handoff = inScope(s) ? readSessionHandoff(s) : null;
      return handoff ? { sessionId: s.id, handoff } : null;
    },
  );
}

/** Ended sessions with a handoff that {@link getProjectHandoff} reads. */
export const PROJECT_HANDOFF_SESSION_WINDOW = 50;

/** Workstreams {@link getProjectHandoff} returns at most. */
const PROJECT_HANDOFF_MAX_WORKSTREAMS = 20;

/**
 * The primary key for a handoff (T14958): the epic or root
 * task a scoped session worked under, else the task its handoff last focused,
 * else the session alone. Never the agent: actor names are provenance.
 */
function workstreamKey(session: Session, handoff: HandoffData): string {
  const root =
    session.scope.type !== 'global'
      ? (session.scope.rootTaskId ?? session.scope.epicId)
      : undefined;
  if (root) return `epic:${root}`;
  if (handoff.lastTask) return `task:${handoff.lastTask}`;
  return `session:${session.id}`;
}

type HandoffEvidence = {
  generatedContinuation?: true;
  epicId?: string;
  lastTask?: string | null;
  note?: string | null;
  continuation?: SessionContinuation | null;
  nextAction?: string | null;
};

function written(row: HandoffEvidence) {
  if (row.note?.trim()) return true;
  return (
    !row.generatedContinuation &&
    !!(
      row.nextAction?.trim() ||
      row.continuation?.nextActions.length ||
      row.continuation?.blockers.length
    )
  );
}

// All hold readers use this one rule. Only consider a directive at a line
// or sentence boundary. Preserve the original text, including its markup.
/** The index parity test exercises every recognizer marker on both JSON paths. */
export const SESSION_HOLD_MARKERS = ['STOP', 'HOLD'] as const;
const directive = new RegExp(
  String.raw`^((?:[\t\p{Zs}*#>_+•☐"'“‘([-]|\u200d|\ufe0f|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\[[\t\p{Zs}]\]|\d+[.)]|\d\ufe0f?\u20e3)*)(${SESSION_HOLD_MARKERS.join('|')})_{0,2}(?![\p{L}\p{N}_])`,
  'iu',
);
const stopNoun = /^[\t\p{Zs}-]+(?:gaps?|loss(?:es)?)\b/iu;
const holdNoun = /^[\t\p{Zs}-]+music\b/iu;
// A period inside a version, path or decimal does not end an instruction.
const sentenceEnd = /[.!?](?=\s|$)|[\r\n\u2028\u2029]/u;
const releaseCondition = /\b(?:until|pending|awaiting|unless)\b/iu;

/** What {@link markRecoveredEnd} writes before a text, or its short form in a cut line. @internal */
export const recoveredMark = /^\s*\[recovered(?: from \S+, end interrupted \S+)?\]/u;

function isHoldSentence(marked: string): boolean {
  const sentence = marked.replace(recoveredMark, '');
  const match = directive.exec(sentence);
  if (!match) return false;
  const prefix = match[1]!;
  const word = match[2]!;
  const rest = sentence.slice(match[0].length);
  // List markers are decoration, never a reason to classify the line.
  // Only punctuation paired with the keyword makes it explicit.
  if (
    /^(?:\*\*)?[\t\p{Zs}]*:/u.test(rest) ||
    (prefix.endsWith('[') && rest.startsWith(']')) ||
    (prefix.endsWith('(') && rest.startsWith(')')) ||
    (/["'“‘]$/u.test(prefix) && /^["'”’]/u.test(rest))
  )
    return true;

  // Stop-gap, stop-loss and hold music are nouns even in uppercase.
  if ((word.toUpperCase() === 'HOLD' ? holdNoun : stopNoun).test(rest)) return false;
  if (word === word.toUpperCase()) return true;
  return (
    (word === 'Stop' || word === 'Hold') &&
    (/^[\t\p{Zs}]+all\b/iu.test(rest) || releaseCondition.test(rest))
  );
}

const noteStamp = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /;

/**
 * A stored task note split from the stamp `tasks.update` wrote.
 *
 * @param note - The whole stored note.
 * @param isoOf - Reads the stamp; pass one that returns null when the time is not needed.
 * @returns The time and the text after it.
 */
export function splitNote(
  note: string,
  isoOf: (stamp?: string) => string | null,
): { at: string | null; text: string } {
  const stamp = noteStamp.exec(note)?.[0] ?? '';
  return { at: isoOf(stamp.slice(0, 19) || undefined), text: note.slice(stamp.length) };
}

/**
 * Bytes the current directives may take in a lead read. It decides what that read shows,
 * never what may be recorded: an add is not refused for size.
 */
export const DIRECTIVE_BUDGET_BYTES = 2048;

/** Recognize explicit markers, capitalized commands and conditional instructions. @internal */
export function isSessionHold(text: string): boolean {
  return text.split(sentenceEnd).some(isHoldSentence);
}

const lineEnd = /\r\n|[\r\n\u2028\u2029]/u;
const bareMarker = /^[^\p{L}\p{N}]*(?:STOP|HOLD)[^\p{L}\p{N}]*$/iu;
const listItem = /^\s*(?:[-*+•☐]|\d+[.)])\s|^\s+\S/u;

/**
 * Every STOP or HOLD of a text, each from the sentence {@link isSessionHold} accepts (T15916).
 * It runs to the end of its line or the next hold. The next line belongs to it too when the
 * marker stands alone, the line is unfinished, or a list follows.
 * @internal
 */
export function holdExcerpts(text: string): string[] {
  const starts: number[] = [];
  let from = 0;
  for (const sentence of text.split(sentenceEnd)) {
    if (isHoldSentence(sentence)) starts.push(from);
    // Every separator is one code unit.
    from += sentence.length + 1;
  }
  return starts.map((start, i) => {
    const [first = '', ...rest] = text
      .slice(start, starts[i + 1])
      .trim()
      .split(lineEnd);
    const kept = [first];
    let last = first;
    for (const line of rest) {
      const open = bareMarker.test(last.replace(recoveredMark, '')) || /:[*_]*\s*$/u.test(last);
      if (!line.trim()) {
        if (!open) break;
        continue;
      }
      if (!open && /[.!?][^\p{L}\p{N}]*$/u.test(last) && !listItem.test(line)) break;
      kept.push(line);
      last = line;
    }
    return kept.join('\n').trimEnd();
  });
}

/**
 * Say in the instructions of an interrupted end which session gave them and when, so that
 * nobody takes them for a newer order (T16277). The note starts with it, and each STOP or
 * HOLD carries it, so a directive or an excerpt taken from the text keeps it. A text that
 * already has a mark keeps that one: a resumed session may end again with a recovered note.
 *
 * @param inputs - The instructions as given.
 * @param sessionId - The session that gave them.
 * @param savedAt - When, ISO-8601.
 * @returns The marked instructions, always with a note.
 * @task T16277
 */
export function markRecoveredEnd(
  inputs: SessionEndInputs,
  sessionId: string,
  savedAt: string,
): SessionEndInputs {
  // To the minute: short lead reads cut each hold.
  const mark = `[recovered from ${sessionId}, end interrupted ${savedAt.slice(0, 16)}Z]`;
  const markHolds = (text: string): string => {
    let out = '';
    let from = 0;
    for (const sentence of text.split(sentenceEnd)) {
      out +=
        isHoldSentence(sentence) && !recoveredMark.test(sentence)
          ? sentence.replace(/^\s*/u, (space) => `${space}${mark} `)
          : sentence;
      // Every separator is one code unit.
      out += text.charAt(from + sentence.length);
      from += sentence.length + 1;
    }
    return out;
  };
  const note = markHolds((inputs.note ?? '').trim());
  const { nextAction, continuation } = inputs;
  return {
    note: recoveredMark.test(note) ? note : `${mark} ${note}`.trim(),
    ...(nextAction && { nextAction: markHolds(nextAction) }),
    ...(continuation && {
      continuation: {
        ...continuation,
        ...(continuation.nextActions && { nextActions: continuation.nextActions.map(markHolds) }),
        ...(continuation.blockers && { blockers: continuation.blockers.map(markHolds) }),
      },
    }),
  };
}

function evidenceClass(row: HandoffEvidence) {
  if (
    (!row.generatedContinuation && row.continuation?.blockers.length) ||
    isSessionHold(row.note ?? '')
  )
    return 'holds';
  return written(row) ? 'instructions' : 'activity';
}

/** Keep each scope's newest stop, then each newest instruction, before repeat holds. @internal */
export function prioritizeHandoffs<T extends HandoffEvidence>(
  rows: T[],
  limit: number,
  latestPr?: T,
) {
  const holds = new Map<string, T>();
  const projectHolds = new Map<string, T>();
  const instructions = new Map<string, T>();
  for (const row of rows) {
    if (!written(row)) continue;
    const key = row.epicId
      ? 'epic:' + row.epicId
      : row.lastTask
        ? 'task:' + row.lastTask
        : 'global';
    // A last task is incidental for an unscoped stop. Preserve distinct
    // written instructions, including blocker-only stops on the same task.
    const isHold = evidenceClass(row) === 'holds';
    if (!row.epicId && isHold) {
      const signature = JSON.stringify([row.note?.trim(), row.continuation?.blockers]);
      if (!projectHolds.has(signature)) projectHolds.set(signature, row);
    }
    const latest = isHold ? holds : instructions;
    if (!latest.has(key)) latest.set(key, row);
  }
  // Cover each affected scope before a burst of repeated holds from any one.
  const priority = new Map<T, number>();
  // If distinct project holds overflow the view, reserve a single slot
  // for the newest ordinary note. A hold on the same task does not turn
  // that note into a structured next action.
  let reserveNote = projectHolds.size > limit;
  for (const row of instructions.values()) {
    const plainNote = !row.nextAction && !row.continuation?.nextActions.length;
    priority.set(row, projectHolds.size && plainNote && !reserveNote ? 3 : 1);
    if (plainNote) reserveNote = false;
  }
  for (const row of projectHolds.values()) priority.set(row, 2);
  for (const row of holds.values()) priority.set(row, 0);
  const rank = { holds: 4, instructions: 5, activity: 6 };
  // In recent continuity, one explicitly saved PR head competes by recency
  // with repeat notes. Never promote automatic snapshots or demote a hold.
  if (latestPr && !written(latestPr)) priority.set(latestPr, rank.instructions);
  const order = (row: T) => priority.get(row) ?? rank[evidenceClass(row)];
  return rows.sort((a, b) => order(a) - order(b));
}

/** Record exactly which part of the bounded handoff was withheld. @internal */
export function handoffCuts(
  rows: ProjectHandoffWorkstream[],
  selected: ProjectHandoffWorkstream[],
  prior?: ProjectHandoff['cut'],
) {
  if (rows.length === selected.length) return prior;
  const kept = new Set(selected.map((row) => row.sessionId));
  const cut = { holds: 0, instructions: 0, activity: 0, ...prior };
  for (const row of rows) if (!kept.has(row.sessionId)) cut[evidenceClass(row)]++;
  return cut;
}

/**
 * Fill a bounded handoff from newest-first rows. Keep concrete work ahead of
 * anonymous snapshots of the same suggestions and blockers. Repeated automatic
 * activity yields to independent work. Keep the selected rows in time order.
 *
 * @param rows - The newest handoff per workstream, newest first.
 * @param limit - Maximum rows to retain.
 * @param view - The full section fills spare slots with original snapshots.
 * @param latestPrSessionId - Most recent explicit PR evidence from the shared window.
 * @returns Original, unmodified rows in chronological order, newest first.
 * @internal
 */
export function selectHandoffWorkstreams(
  rows: ProjectHandoffWorkstream[],
  limit: number,
  view: 'full' | 'resume',
  latestPrSessionId?: string,
): ProjectHandoffWorkstream[] {
  if (view === 'full' && rows.length <= limit) return rows;
  const work: ProjectHandoffWorkstream[] = [];
  const activity = new Map<string, ProjectHandoffWorkstream>();
  const counts = new Map<ProjectHandoffWorkstream, number>();
  const snapshots: ProjectHandoffWorkstream[] = [];
  for (const row of rows) {
    if (row.recoveredActivity) {
      const key = JSON.stringify([row.continuation, row.nextSuggested, row.openBlockers]);
      const first = activity.get(key);
      if (first) counts.set(first, (counts.get(first) ?? 1) + 1);
      else activity.set(key, row);
      continue;
    }
    if (
      row.key.startsWith('session:') &&
      !row.note?.trim() &&
      !row.nextAction?.trim() &&
      !row.continuation &&
      !row.claimedTaskIdsAtEnd?.length &&
      !row.tasksCompleted.length
    ) {
      snapshots.push(row);
    } else {
      work.push(row);
    }
  }
  // A list of changes alone must not evict an older instruction or hold.
  if (work.length > limit) {
    prioritizeHandoffs(
      work,
      limit,
      work.find((row) => row.sessionId === latestPrSessionId),
    );
    // The single-slot preview must still disclose a structured stop.
    if (limit === 1)
      work.sort(
        (a, b) =>
          Number(!b.generatedContinuation && !!b.continuation?.blockers.length) -
          Number(!a.generatedContinuation && !!a.continuation?.blockers.length),
      );
  }
  const selected = new Set(work.slice(0, limit));
  for (const row of activity.values()) {
    if (selected.size === limit) break;
    selected.add(row);
  }
  if (selected.size < limit && snapshots.length) {
    // Order matters: [T1, T2] and [T2, T1] suggest different starting points.
    const signature = (row: ProjectHandoffWorkstream) =>
      JSON.stringify([row.nextSuggested, row.openBlockers]);
    const seen = new Set([...selected].map(signature));
    for (const row of snapshots) {
      const key = signature(row);
      if (seen.has(key)) continue;
      seen.add(key);
      selected.add(row);
      if (selected.size === limit) break;
    }
  }
  if (view === 'full' && selected.size < limit) {
    for (const row of rows) {
      if (selected.size === limit) break;
      selected.add(row);
    }
  }
  return rows
    .filter((row) => selected.has(row))
    .map((row) => {
      const copies = counts.get(row);
      return view === 'resume' && copies ? { ...row, copies } : row;
    });
}

/**
 * The project handoff aggregated across sessions (T14958).
 *
 * Reads the newest {@link PROJECT_HANDOFF_SESSION_WINDOW} ended sessions that
 * carry a handoff, in one bounded keyset page, and keeps the newest handoff
 * of each workstream. Ending a worker replaces only its own workstream's
 * entry. At the workstream cap, scoped work, notes, next actions and completions
 * take precedence over repeated unscoped snapshots. The retained rows stay newest first.
 * No session id, agent name or scope is needed to read it.
 *
 * @param projectRoot - Project root.
 * @param includeHistory - Preserve every unranked row of the inspected window for an explicit full read.
 * @param window - An already-read {@link readHandoffWindow}, so one briefing reads it once.
 * @returns Workstreams newest first, with merged next tasks and blockers.
 * @example
 * ```ts
 * const { workstreams } = await getProjectHandoff(root);
 * ```
 */
export async function getProjectHandoff(
  projectRoot: string,
  window?: HandoffWindow,
  includeHistory = false,
): Promise<ProjectHandoff> {
  const accessor = await getTaskAccessor(projectRoot);
  return aggregateProjectHandoff(
    accessor,
    window ?? (await readHandoffWindow(accessor)),
    includeHistory,
  );
}

/**
 * The newest ended sessions with a handoff, parsed once ({@link readHandoffWindow}).
 * @internal
 */
export type HandoffWindow = Awaited<ReturnType<typeof readHandoffWindow>>;

/**
 * Read exact, dated historical evidence only. Each page is a separate
 * inspection, never authority to act. Task directive retirement belongs to
 * the directive store. These session observations do not override it.
 * The lead board passes `recorded` to leave out what a directive already
 * carries, retired ones included (T15642). An explicit history read never does.
 * @internal
 */
export async function readSessionHoldPage(
  projectRoot: string,
  cursor = 'holds.first',
  recorded?: Awaited<ReturnType<typeof import('../store/lead-directives.js').readRecordedHolds>>,
) {
  const accessor = await getTaskAccessor(projectRoot);
  let before: { endedAt: string; id: string } | undefined;
  if (cursor !== 'holds.first') {
    if (!/^holds\.[\w-]{1,1024}$/.test(cursor)) return null;
    const id = Buffer.from(cursor.slice(6), 'base64url').toString('utf8');
    if (!id || Buffer.from(id).toString('base64url') !== cursor.slice(6)) return null;
    const [prior] = await accessor.loadSessions({ id });
    if (!prior?.endedAt || prior.status !== 'ended' || prior.id !== id) return null;
    before = { endedAt: prior.endedAt, id };
  }
  const inspect = (session: Session) => {
    // Inspect both raw sources. The normal summary clips long legacy blockers.
    const parsed = session.handoffJson
      ? readSessionHandoff({ ...session, debriefJson: undefined })
      : null;
    const primary = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    let fallback: HandoffData | undefined;
    let unreadable = session.handoffJson != null && !primary;
    if (session.debriefJson != null) {
      try {
        const debrief = parseHistoricalDebrief(session.debriefJson);
        if (!debrief || typeof debrief !== 'object' || Array.isArray(debrief)) unreadable = true;
        else if (debrief.handoff !== undefined) {
          if (
            !debrief.handoff ||
            typeof debrief.handoff !== 'object' ||
            Array.isArray(debrief.handoff)
          )
            unreadable = true;
          else fallback = debrief.handoff;
        }
      } catch {
        unreadable = true;
      }
    }
    const notes = new Set<string>();
    const blockers = new Set<string>();
    const ended = { id: session.id, endedAt: session.endedAt! };
    const open = (text: string, item: boolean) => !recorded?.(ended, text, item);
    for (const source of [primary, fallback]) {
      if (!source) continue;
      if (typeof source.note === 'string' && isSessionHold(source.note) && open(source.note, false))
        notes.add(source.note);
      if (
        ('generatedContinuation' in source && source.generatedContinuation) ||
        ('orphan' in source && source.orphan)
      )
        continue;
      const actions = source.continuation?.nextActions;
      for (const text of [source.nextAction, ...(Array.isArray(actions) ? actions : [])])
        if (typeof text === 'string' && isSessionHold(text) && open(text, true)) notes.add(text);
      const raw = source.continuation?.blockers;
      if (Array.isArray(raw))
        for (const item of raw)
          if (typeof item === 'string' && item.trim() && open(item, true)) blockers.add(item);
    }
    if (!unreadable && !notes.size && !blockers.size) return [];
    return [
      {
        sessionId: session.id,
        endedAt: session.endedAt!,
        ...(unreadable && { unreadable: true }),
        ...(notes.size > 0 && { note: [...notes].join('\n') }),
        ...(blockers.size > 0 && { blockers: [...blockers] }),
      },
    ];
  };
  const size = PROJECT_HANDOFF_SESSION_WINDOW;
  // Bound pages by evidence. Only the passive board filters recorded holds.
  const candidates = readSessionHoldCandidates(projectRoot, size + 1, inspect, before);
  // If the index is unavailable, leave the board incomplete and keep its
  // explicit recovery command working via the original raw session window.
  const matches = recorded ? await candidates : await candidates.catch(() => null);
  let holds: ReturnType<typeof inspect>;
  let last: { id: string; endedAt: string } | undefined;
  if (matches) {
    holds = matches.slice(0, size);
    const boundary = holds.at(-1);
    if (matches.length > size && boundary)
      last = { id: boundary.sessionId, endedAt: boundary.endedAt };
  } else {
    const page = await accessor.loadSessions({
      status: 'ended',
      withHandoff: true,
      newestEnded: { limit: size + 1, ...(before && { before }) },
    });
    holds = page.slice(0, size).flatMap(inspect);
    const boundary = page[size - 1];
    if (page.length > size && boundary) last = { id: boundary.id, endedAt: boundary.endedAt! };
  }
  const nextCursor = last ? 'holds.' + Buffer.from(last.id).toString('base64url') : null;
  return {
    holds,
    nextCursor,
    ...(last && {
      next: 'cleo session board --lead --cursor ' + nextCursor,
      // A hold older than this page must not vanish unmarked (T15642).
      unscannedSessions: await accessor.countSessions({
        status: 'ended',
        withHandoff: true,
        newestEnded: { limit: 0, before: { endedAt: last.endedAt!, id: last.id } },
      }),
    }),
    authority: 'evidence-only' as const,
  };
}

/**
 * Read the recent handoffs once for the project map and the resume note preview.
 * @internal
 */
export async function readHandoffWindow(accessor: DataAccessor) {
  const page = await accessor.loadSessions({
    status: 'ended',
    withHandoff: true,
    newestEnded: { limit: PROJECT_HANDOFF_SESSION_WINDOW },
  });
  const storedContinuation = (source: HandoffData | null) =>
    normalizeContinuation(
      source?.continuation,
      undefined,
      Array.isArray(source?.nextActionTruncation?.steps),
    );
  const sessions = page
    .filter((s) => s.status === 'ended' && s.endedAt)
    .sort(
      (a, b) =>
        new Date(b.endedAt!).getTime() - new Date(a.endedAt!).getTime() ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );
  const window = {
    full: page.length >= PROJECT_HANDOFF_SESSION_WINDOW,
    rows: sessions.map((session) => {
      const handoff = readWindowHandoff(session);
      const note = typeof handoff?.note === 'string' && handoff.note.trim() ? handoff.note : null;
      const continuation = storedContinuation(handoff);
      // A partial primary handoff can coexist with richer debrief fields.
      const fallback =
        session.handoffJson && (!note || !continuation) ? readDebriefHandoff(session) : null;
      const written =
        note ?? (typeof fallback?.note === 'string' && fallback.note.trim() ? fallback.note : null);
      const saved = continuation ?? storedContinuation(fallback);
      // Preserve unmarked historical instructions. Only the source that
      // supplied this continuation can identify a generated recovery.
      const generatedContinuation =
        (continuation ? handoff : fallback)?.generatedContinuation === true && !!saved;
      // Receipt positions refer only to the stored list that supplied the actions.
      const nextActionTruncation =
        !continuation && saved?.nextActions.length
          ? fallback?.nextActionTruncation
          : handoff?.nextActionTruncation;
      const hint =
        typeof handoff?.nextAction === 'string' && handoff.nextAction.trim()
          ? handoff.nextAction
          : null;
      // Never classify a writer's text by a task-like phrase in changedWork.
      const marker =
        handoff && typeof handoff === 'object' && 'orphan' in handoff ? handoff.orphan : null;
      const automatic = Boolean(
        marker &&
          typeof marker === 'object' &&
          'reason' in marker &&
          marker.reason === 'harness-gone' &&
          'closedAt' in marker &&
          marker.closedAt === session.endedAt &&
          'claims' in marker &&
          Array.isArray(marker.claims) &&
          !marker.claims.length &&
          !session.agentIdentifier &&
          !session.agentHandle &&
          !written &&
          !hint &&
          !handoff?.tasksCompleted?.length &&
          !handoff?.tasksCreated?.length &&
          !handoff?.decisionsRecorded &&
          !saved?.nextActions.length &&
          !saved?.blockers.length,
      );
      const recoveredActivity = Boolean(
        automatic &&
          session.scope.type === 'global' &&
          !handoff?.lastTask &&
          saved?.changedWork.length &&
          CONTINUATION_KEYS.every((k) => k === 'changedWork' || !saved[k].length),
      );
      return {
        session,
        handoff,
        nextActionTruncation,
        note: written,
        generatedContinuation,
        continuation: saved,
        hint,
        recoveredActivity,
      };
    }),
  };
  // All three previews rank the same explicit PR evidence, even after
  // grouping sessions into workstreams. Automatic closures are not writers.
  const latestPr = window.rows.find(
    ({ continuation, handoff }) =>
      continuation?.prHeads.length &&
      !(handoff && typeof handoff === 'object' && 'orphan' in handoff),
  );
  return { ...window, latestPrSessionId: latestPr?.session.id };
}

/**
 * Group the shared window by workstream. A failed overflow probe must not
 * discard the note preview, which only needs the first page.
 * @internal
 */
export async function aggregateProjectHandoff(
  accessor: DataAccessor,
  { full, rows, latestPrSessionId }: HandoffWindow,
  includeHistory = false,
): Promise<ProjectHandoff> {
  // A full window probes one row past it (keyset), so no read exceeds the
  // window (T14453 bounded slices) and truncation is still exact.
  const oldest = rows.at(-1)?.session;
  const truncated =
    full && oldest?.endedAt
      ? (
          await accessor.loadSessions({
            status: 'ended',
            withHandoff: true,
            newestEnded: { limit: 1, before: { endedAt: oldest.endedAt, id: oldest.id } },
          })
        ).length > 0
      : false;
  const history: ProjectHandoffWorkstream[] = [];
  const agents = new Map<string, boolean>();
  for (const {
    session,
    handoff,
    note,
    continuation,
    hint,
    recoveredActivity,
    generatedContinuation,
    nextActionTruncation,
  } of rows) {
    if (!handoff) continue;
    const key = workstreamKey(session, handoff);
    const nextAction = hint ?? continuation?.nextActions[0] ?? null;
    agents.set(session.id, Boolean(session.agentIdentifier || session.agentHandle));
    history.push({
      key,
      ...(key.startsWith('epic:') && { epicId: key.slice(5) }),
      sessionId: session.id,
      agent: session.agentIdentifier ?? null,
      endedAt: session.endedAt!,
      lastTask: handoff.lastTask ?? null,
      ...(handoff.claimedTaskIdsAtEnd?.length && {
        claimedTaskIdsAtEnd: handoff.claimedTaskIdsAtEnd,
      }),
      note,
      nextAction,
      ...(nextAction && { actionPrStatus: 'unknown' as const }),
      ...(nextActionTruncation && { nextActionTruncation }),
      ...(continuation ? { continuation } : {}),
      ...(recoveredActivity ? { recoveredActivity: true as const } : {}),
      ...(generatedContinuation && { generatedContinuation: true }),
      nextSuggested: handoff.nextSuggested ?? [],
      openBlockers: handoff.openBlockers ?? [],
      tasksCompleted: handoff.tasksCompleted ?? [],
    });
  }
  // Keep the original history in time order. Choose the representative of each
  // key independently, so an activity-only end cannot displace an instruction.
  // A deliberate completion is a state change even when it contains no prose.
  const byKey = new Map<string, ProjectHandoffWorkstream>();
  const activityOnly = (row: ProjectHandoffWorkstream) =>
    Number(!row.tasksCompleted.length && evidenceClass(row) === 'activity');
  for (const row of [...history].sort((a, b) => activityOnly(a) - activityOnly(b))) {
    const head = byKey.get(row.key);
    if (!head) byKey.set(row.key, row);
    else if (
      head.sessionId !== row.sessionId &&
      (row.continuation ||
        row.claimedTaskIdsAtEnd?.length ||
        row.endedAt > head.endedAt ||
        (evidenceClass(head) === 'holds' && evidenceClass(row) === 'instructions') ||
        row.nextAction ||
        evidenceClass(row) === 'holds' ||
        (row.key.startsWith('task:') && agents.get(head.sessionId) && agents.get(row.sessionId)))
    ) {
      const key = 'session:' + row.sessionId;
      // Keep the first (newest) revision if the accessor replays this session.
      if (!byKey.has(key)) byKey.set(key, { ...row, key });
    }
  }
  const ordered = [...byKey.values()].sort(
    (a, b) =>
      Date.parse(b.endedAt) - Date.parse(a.endedAt) ||
      (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0),
  );
  const workstreams = selectHandoffWorkstreams(
    ordered,
    PROJECT_HANDOFF_MAX_WORKSTREAMS,
    'full',
    latestPrSessionId,
  );
  const cut = handoffCuts(ordered, workstreams);
  const sessionsRead = history.length;
  const union = (pick: (w: ProjectHandoffWorkstream) => string[]): string[] => [
    ...new Set(workstreams.flatMap(pick)),
  ];
  return {
    workstreams,
    nextSuggested: union((w) => w.nextSuggested),
    openBlockers: union((w) => w.openBlockers),
    sessionsRead,
    ...(sessionsRead > byKey.size && { superseded: sessionsRead - byKey.size }),
    ...(includeHistory && { history }),
    ...(cut && { cut, full: 'cleo briefing inject --section projectHandoff --full' }),
    truncated: truncated || !!cut,
  };
}

// =============================================================================
// RICH DEBRIEF (T4959)
// =============================================================================

/**
 * Git state snapshot captured at session end.
 */
export interface GitState {
  branch: string;
  commitCount: number;
  lastCommitHash: string | null;
  uncommittedChanges: boolean;
}

/**
 * Decision summary for debrief output.
 */
export interface DebriefDecision {
  id: string;
  decision: string;
  rationale: string;
  taskId: string;
}

/**
 * Rich debrief data — superset of HandoffData.
 * Captures comprehensive session state for cross-conversation continuity.
 *
 * @epic T4959
 */
export interface DebriefData {
  /** Standard handoff data (backward compat). */
  handoff: HandoffData;
  /** Session that produced this debrief. */
  sessionId: string;
  /** Agent/conversation identifier (if known). */
  agentIdentifier: string | null;
  /** Session start time. */
  startedAt: string;
  /** Session end time. */
  endedAt: string;
  /** Duration in minutes. */
  durationMinutes: number;
  /** Decisions made during the session. */
  decisions: DebriefDecision[];
  /** Git state at session end (best-effort). */
  gitState: GitState | null;
  /** Position in the session chain (1-based). */
  chainPosition: number;
  /** Total length of the session chain. */
  chainLength: number;
}

/**
 * Options for computing debrief data.
 */
export interface ComputeDebriefOptions extends ComputeHandoffOptions {
  /** Agent/conversation identifier. */
  agentIdentifier?: string | null;
  /** Session start time. */
  startedAt?: string;
  /** Session end time. */
  endedAt?: string;
}

/**
 * Compute rich debrief data for a session.
 * Builds on computeHandoff() and adds decisions, git state, chain position.
 *
 * @epic T4959
 */
export async function computeDebrief(
  projectRoot: string,
  options: ComputeDebriefOptions,
): Promise<DebriefData> {
  // Start with the standard handoff
  const handoff = await computeHandoff(projectRoot, options);

  // Load decisions
  const decisions = await getDecisionLog(projectRoot, { sessionId: options.sessionId });
  const debriefDecisions: DebriefDecision[] = decisions.map((d) => ({
    id: d.id,
    decision: d.decision,
    rationale: d.rationale,
    taskId: d.taskId,
  }));

  // Capture git state (best-effort)
  const gitState = await captureGitState(projectRoot);

  // Compute chain position
  const { position, length } = await computeChainPosition(projectRoot, options.sessionId);

  const now = new Date().toISOString();
  const startedAt = options.startedAt ?? now;
  const endedAt = options.endedAt ?? now;
  const durationMinutes = Math.round(
    (new Date(endedAt).getTime() - new Date(startedAt).getTime()) / 60000,
  );

  return {
    handoff,
    sessionId: options.sessionId,
    agentIdentifier: options.agentIdentifier ?? null,
    startedAt,
    endedAt,
    durationMinutes,
    decisions: debriefDecisions,
    gitState,
    chainPosition: position,
    chainLength: length,
  };
}

/**
 * Capture git state via safe shell execution.
 * Returns null on any failure (no git, not a repo, etc.).
 */
async function captureGitState(projectRoot: string): Promise<GitState | null> {
  try {
    const execOpts = { cwd: projectRoot, timeout: 5000 };

    // Get current branch
    const { stdout: branch } = await execFileAsync(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      execOpts,
    );

    // Get commit count on current branch
    const { stdout: countStr } = await execFileAsync(
      'git',
      ['rev-list', '--count', 'HEAD'],
      execOpts,
    );

    // Get last commit hash
    const { stdout: hash } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], execOpts);

    // Check for uncommitted changes
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], execOpts);

    return {
      branch: branch.trim(),
      commitCount: parseInt(countStr.trim(), 10) || 0,
      lastCommitHash: hash.trim() || null,
      uncommittedChanges: statusOut.trim().length > 0,
    };
  } catch {
    return null;
  }
}

/**
 * Compute chain position by walking the previousSessionId links.
 */
async function computeChainPosition(
  projectRoot: string,
  sessionId: string,
): Promise<{ position: number; length: number }> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    // T14680: read each chain link by id, never the whole table.
    const getSession = async (id: string): Promise<Session | undefined> =>
      (await accessor.loadSessions({ id })).find((s) => s.id === id);

    // Walk backward to find chain start
    let current = sessionId;
    let position = 1;
    const visited = new Set<string>();
    const startSession = await getSession(sessionId);
    let session = startSession;
    while (true) {
      visited.add(current);
      if (!session?.previousSessionId || visited.has(session.previousSessionId)) break;
      current = session.previousSessionId;
      position++;
      session = await getSession(current);
    }

    // Walk forward from chain start to count total length
    let length = position;
    let fwd = startSession?.nextSessionId;
    while (fwd && !visited.has(fwd)) {
      visited.add(fwd);
      length++;
      const s = await getSession(fwd);
      fwd = s?.nextSessionId ?? undefined;
    }

    return { position, length };
  } catch {
    return { position: 1, length: 1 };
  }
}

/**
 * Normalized Core entry point for session.handoff.show dispatch op.
 * Converts the wire-format scope string to the internal scope object,
 * then delegates to getLastHandoff.
 * @task T1450
 */
export async function sessionHandoffShow(
  projectRoot: string,
  params: SessionHandoffShowParams,
): Promise<{ sessionId: string; handoff: HandoffData } | null> {
  let scope: { type: string; epicId?: string } | undefined;
  if (params.scope) {
    if (params.scope === 'global') {
      scope = { type: 'global' };
    } else if (params.scope.startsWith('epic:')) {
      scope = { type: 'epic', epicId: params.scope.replace('epic:', '') };
    }
  }
  return getLastHandoff(projectRoot, scope);
}
