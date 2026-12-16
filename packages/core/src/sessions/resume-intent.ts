/**
 * Intent as a byproduct of normal work (T14997 · D11268).
 *
 * `cleo resume` shows, per in-flight task, what its workers last said they
 * were doing or deciding, read from what they already write: task notes,
 * the task branch's head commit, linked PR bodies, review verdicts, owner
 * questions, linked decisions and AgentMBX threads. Nobody writes a handoff
 * for it, so a crash or a forgotten `session end` loses nothing.
 *
 * Every reader here is bounded to the board page and fails soft: a source
 * that cannot be read contributes nothing (the board names it in warnings).
 *
 * @task T14997
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  LinkedPr,
  ResumeBranch,
  ResumeIntent,
  ResumeIntentEntry,
  ResumeOwnerItem,
  ResumeTaskDecision,
  ResumeWait,
  TaskWaitingOn,
} from '@cleocode/contracts';

const execFileAsync = promisify(execFile);

/** Longest intent line kept. */
export const INTENT_TEXT_MAX = 240;

/** Decisions kept per task. */
const DECISIONS_PER_TASK = 5;

/** Tasks the mbx reader searches per board page (one agentmbx call each). */
export const MBX_TASKS_MAX = 10;

/** One line, collapsed and cut to {@link INTENT_TEXT_MAX}. */
function line(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > INTENT_TEXT_MAX ? `${flat.slice(0, INTENT_TEXT_MAX - 1)}…` : flat;
}

/** A stored `YYYY-MM-DD HH:MM:SS` (UTC) or ISO stamp as ISO-8601; null when unreadable. */
export function isoOf(stamp: string | null | undefined): string | null {
  if (!stamp) return null;
  const ms = Date.parse(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp) ? `${stamp.replace(' ', 'T')}Z` : stamp,
  );
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * The newest task note (`cleo update --note` stores `YYYY-MM-DD HH:MM:SS UTC: text`).
 *
 * @param notesJson - The task's stored notes array.
 * @returns The note entry, or null when the task has none.
 */
export function noteIntent(notesJson: string | null): ResumeIntentEntry | null {
  let notes: unknown = [];
  try {
    notes = JSON.parse(notesJson ?? '[]');
  } catch {
    return null;
  }
  if (!Array.isArray(notes)) return null;
  const last = [...notes]
    .reverse()
    .find((n): n is string => typeof n === 'string' && n.trim() !== '');
  if (!last) return null;
  const stamped = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC: ([\s\S]*)$/.exec(last);
  return {
    source: 'note',
    at: stamped ? isoOf(stamped[1]) : null,
    text: line(stamped ? (stamped[2] ?? '') : last),
    ref: null,
  };
}

/** PR body lines that are machinery, not intent. */
const PR_MACHINERY =
  /^(#|<!--|>|\||-{3,}|closes:|refs:|reviewer:|merge-after:|ledger:|co-authored-by:|🤖|https?:\/\/)/i;

/**
 * The summary line of a PR body: its first line of prose, skipping headings,
 * directives (`Closes:`, `Refs:`, `Reviewer:`), quotes, tables and links.
 *
 * @param body - The PR body.
 * @returns The line, or null when the body has no prose.
 */
export function prBodySummary(body: string): string | null {
  for (const raw of body.split(/\r?\n/)) {
    const text = raw.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').trim();
    if (text !== '' && !PR_MACHINERY.test(text)) return line(text);
  }
  return null;
}

/** The head commit of a task branch, as `git log -1` reads it. */
export interface HeadCommit {
  /** Short sha. */
  sha: string;
  /** Committer date, ISO-8601. */
  at: string | null;
  /** Subject line. */
  subject: string;
}

/**
 * Read the head commit of a task's worktree branch.
 *
 * @param branch - The task's worktree branch.
 * @returns The commit, or null when git cannot read it.
 */
export async function readHeadCommit(branch: ResumeBranch): Promise<HeadCommit | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', branch.worktreePath, 'log', '-1', '--format=%h%x1f%cI%x1f%s', branch.head || 'HEAD'],
      { timeout: 3_000 },
    );
    const [sha, at, subject] = stdout.trim().split('\x1f');
    return sha && subject ? { sha, at: isoOf(at), subject } : null;
  } catch {
    return null;
  }
}

/** Everything the intent of one task is built from. */
export interface IntentInputs {
  /** The task's stored notes array. */
  notesJson: string | null;
  /** Its branch head commit, when read. */
  commit: HeadCommit | null;
  /** Its linked PRs (verdicts included). */
  linkedPrs: readonly LinkedPr[];
  /** Bodies of PRs that name it, by PR number, with when they were read. */
  prBodies: ReadonlyArray<{ number: number; body: string; at: string | null }>;
  /** The open owner question it is parked on. */
  ownerQuestion: ResumeOwnerItem | null;
  /** Decisions linked to it, newest first. */
  decisions: readonly ResumeTaskDecision[];
  /** Its newest mbx message, when read. */
  mbx: ResumeIntentEntry | null;
}

/** Newest first; an entry with no time sorts last. */
function byNewest(a: ResumeIntentEntry, b: ResumeIntentEntry): number {
  return (b.at ?? '').localeCompare(a.at ?? '');
}

/**
 * Build a task's intent: the newest entry of each source, newest first.
 *
 * @param inputs - What the sources read for the task.
 * @returns The intent; `latest` is null when no source said anything.
 * @example
 * ```ts
 * buildIntent({ notesJson: '["2026-12-16 20:00:00 UTC: rebasing #3199"]', commit: null,
 *   linkedPrs: [], prBodies: [], ownerQuestion: null, decisions: [], mbx: null });
 * // { latest: { source: 'note', text: 'rebasing #3199', ... }, sources: [...] }
 * ```
 */
export function buildIntent(inputs: IntentInputs): ResumeIntent {
  const entries: ResumeIntentEntry[] = [];
  const note = noteIntent(inputs.notesJson);
  if (note) entries.push(note);
  if (inputs.commit)
    entries.push({
      source: 'commit',
      at: inputs.commit.at,
      text: line(inputs.commit.subject),
      ref: inputs.commit.sha,
    });
  const pr = inputs.prBodies
    .map((p) => ({ p, summary: prBodySummary(p.body) }))
    .filter(
      (x): x is { p: (typeof inputs.prBodies)[number]; summary: string } => x.summary !== null,
    )
    .sort((a, b) => (b.p.at ?? '').localeCompare(a.p.at ?? ''))[0];
  if (pr) entries.push({ source: 'pr', at: pr.p.at, text: pr.summary, ref: `#${pr.p.number}` });
  const verdict = inputs.linkedPrs
    .flatMap((p) => p.verdicts.map((v) => ({ p, v })))
    .sort((a, b) => b.v.createdAt.localeCompare(a.v.createdAt))[0];
  if (verdict)
    entries.push({
      source: 'verdict',
      at: isoOf(verdict.v.createdAt),
      text: line(
        `${verdict.v.ac} ${verdict.v.verdict} on #${verdict.p.prNumber} by ${verdict.v.reviewer.agentId ?? verdict.v.reviewer.sessionId}${verdict.v.stale ? ' (stale head)' : ''}`,
      ),
      ref: verdict.v.id,
    });
  if (inputs.ownerQuestion)
    entries.push({
      source: 'ask',
      at: isoOf(inputs.ownerQuestion.askedAt),
      text: line(inputs.ownerQuestion.question),
      ref: inputs.ownerQuestion.decisionId,
    });
  const decision = inputs.decisions[0];
  if (decision)
    entries.push({
      source: 'decision',
      at: decision.at,
      text: line(
        decision.rationale
          ? `${decision.decision} (why: ${decision.rationale})`
          : decision.decision,
      ),
      ref: decision.id,
    });
  if (inputs.mbx) entries.push(inputs.mbx);
  const sources = entries.sort(byNewest);
  return { latest: sources[0] ?? null, sources };
}

/**
 * The structured wait of a task (T14997).
 *
 * @param on - Its stored waiting-on value.
 * @param waitingFor - The party or condition that ends the wait.
 * @param waitingUntil - When to look again (ISO-8601).
 * @param now - The board clock (ISO-8601).
 * @returns The wait, or null when the task waits on nothing.
 */
export function waitOf(
  on: TaskWaitingOn | null,
  waitingFor: string | null,
  waitingUntil: string | null,
  now: string,
): ResumeWait | null {
  if (on === null) return null;
  return {
    on,
    for: waitingFor,
    until: waitingUntil,
    due: waitingUntil !== null && waitingUntil <= now,
  };
}

/**
 * Decisions linked to each task (`context_task_id`), newest first: owner
 * answers, owner fences and agent decisions with their reasons.
 *
 * @param projectRoot - Project root.
 * @param ids - The page's task ids.
 * @returns At most 5 decisions per task.
 */
export async function readTaskDecisions(
  projectRoot: string,
  ids: readonly string[],
): Promise<Map<string, ResumeTaskDecision[]>> {
  const out = new Map<string, ResumeTaskDecision[]>();
  if (ids.length === 0) return out;
  const { getBrainAccessor } = await import('../store/memory-accessor.js');
  const brain = await getBrainAccessor(projectRoot);
  for (const id of ids) {
    const rows = await brain.findDecisions({ contextTaskId: id, limit: DECISIONS_PER_TASK });
    if (rows.length === 0) continue;
    out.set(
      id,
      rows.map((row) => ({
        id: row.id,
        decision: line(row.decision),
        rationale: row.rationale ? line(row.rationale) : null,
        decidedBy: row.decidedBy ?? null,
        state: row.confirmationState ?? null,
        at: isoOf(row.createdAt) ?? row.createdAt,
      })),
    );
  }
  return out;
}

/** One message object as `agentmbx search --json` may print it. */
type MbxHit = Record<string, unknown>;

/** The first string field among `keys`. */
function field(hit: MbxHit, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = hit[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

/**
 * The newest message an `agentmbx search --json` result holds, as an intent entry.
 *
 * @param stdout - The command's stdout.
 * @returns The entry, or null when the output holds no message.
 */
export function mbxIntentFromSearch(stdout: string): ResumeIntentEntry | null {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const container = parsed as { messages?: unknown; results?: unknown } | null;
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(container?.messages)
      ? container.messages
      : Array.isArray(container?.results)
        ? container.results
        : [];
  const hits = list
    .filter((h): h is MbxHit => typeof h === 'object' && h !== null)
    .map((h) => ({
      id: field(h, ['id', 'message_id', 'messageId']),
      at: isoOf(field(h, ['created_at', 'createdAt', 'sent_at', 'sentAt', 'ts', 'timestamp'])),
      from: field(h, ['from', 'sender']),
      subject: field(h, ['subject', 'snippet', 'title']),
    }))
    .filter((h) => h.subject !== null)
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  const top = hits[0];
  if (!top?.subject) return null;
  return {
    source: 'mbx',
    at: top.at,
    text: line(top.from ? `${top.from}: ${top.subject}` : top.subject),
    ref: top.id,
  };
}

/** Reads the newest mbx message citing a task; injected in tests. */
export type MbxIntentReader = (taskId: string) => Promise<ResumeIntentEntry | null>;

/**
 * Read the newest AgentMBX message citing each task, through the caller's own
 * mailbox (`agentmbx search <id> --json`). Mailbox reads need the caller's
 * lease: the first failure stops the reads and is returned as a warning, so a
 * caller with no mailbox pays one call, not one per task.
 *
 * @param ids - In-flight task ids, at most {@link MBX_TASKS_MAX} are read.
 * @param reader - Replaces the agentmbx call (tests).
 * @returns The entries by task, and a warning when mbx could not be read.
 */
export async function readMbxIntents(
  ids: readonly string[],
  reader?: MbxIntentReader,
): Promise<{ byTask: Map<string, ResumeIntentEntry>; warning: string | null }> {
  const byTask = new Map<string, ResumeIntentEntry>();
  const read: MbxIntentReader =
    reader ??
    (async (taskId) => {
      const { runnerOf } = await import('../orchestrate/agentmbx.js');
      const result = await runnerOf()(['search', taskId, '--json']);
      if (result.missing) return null; // no agentmbx here: nothing to read
      if (result.exitCode !== 0)
        // @sync-invariant none:local-only a failed read of the caller's mailbox writes nothing
        throw new Error(
          (result.stderr || result.stdout).split('\n')[0]?.trim() || 'agentmbx search failed',
        );
      return mbxIntentFromSearch(result.stdout);
    });
  for (const id of ids.slice(0, MBX_TASKS_MAX)) {
    try {
      const entry = await read(id);
      if (entry) byTask.set(id, entry);
    } catch (error) {
      return {
        byTask,
        warning: `mbx threads: not read (${error instanceof Error ? error.message : String(error)})`,
      };
    }
  }
  return { byTask, warning: null };
}
