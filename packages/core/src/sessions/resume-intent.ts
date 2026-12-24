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

import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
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
import type { ResumeLeadHold, ResumeLeadHolds } from '@cleocode/contracts/resume.js';
import { getCleoPlatformPaths } from '@cleocode/paths';
import { DEADLINE_EXCEEDED, runBoundedGit, withDeadline } from '../git/bounded-git.js';
import type { MbxRunResult, MbxStuckAgent } from '../orchestrate/agentmbx.js';
import { atomicWrite } from '../store/atomic.js';
import { isSessionHold } from './handoff.js';

/** One short-lived, private PR snapshot per project. Mailbox access must be checked live. */
export function resumePrCache(projectRoot: string, scope: readonly (string | undefined)[]) {
  return resumeSnapshotCache(projectRoot, scope, 'prs');
}

function resumeSnapshotCache(
  projectRoot: string,
  scope: readonly (string | undefined)[],
  kind: 'prs' | 'stuck-agents',
) {
  const digest = (keys: readonly (string | undefined)[]) =>
    createHash('sha256').update(JSON.stringify(keys)).digest('hex');
  const file = join(getCleoPlatformPaths().cache, 'resume', digest([projectRoot, kind]) + '.json');
  const key = digest(scope);
  let capturedAt: number | undefined;
  return {
    async read<T>(decode: (data: string) => T): Promise<T | undefined> {
      try {
        const { at, value, identity } = JSON.parse(await readFile(file, 'utf8'));
        const age = Date.now() - at;
        if (
          identity === key &&
          age >= 0 &&
          age < (kind === 'prs' ? 30_000 : 10_000) &&
          typeof value === 'string'
        ) {
          const decoded = decode(value);
          if (decoded !== undefined) capturedAt = at;
          return decoded;
        }
      } catch {
        // A missing or damaged cache is a live read.
      }
      return undefined;
    },
    async write(value: string) {
      capturedAt ??= Date.now();
      await atomicWrite(file, JSON.stringify({ at: capturedAt, identity: key, value }), {
        mode: 0o600,
      }).catch(() => undefined);
    },
  };
}

/** Only the project advisory crosses processes. Never store access evidence, leases or message text. */
export async function briefingStuckAgents(projectRoot: string) {
  const { listStuckAgents, resolveAgentMbxBin, MBX_NAME } = await import(
    '../orchestrate/agentmbx.js'
  );
  if (process.env['CLEO_AGENTMBX_DISABLE'] === '1') return listStuckAgents(projectRoot);
  const scope = [
    await mbxBinaryIdentity(resolveAgentMbxBin()),
    process.env['HOME'],
    process.env['MBX_HOME'],
    process.env['MBX_HOST'],
  ];
  const cache = resumeSnapshotCache(projectRoot, scope, 'stuck-agents');
  const previous = await cache.read((raw) => {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > 100) return;
    const alerts: MbxStuckAgent[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') return;
      const { name, harness, quietMinutes, unackedMail, failedWakes, idle } = row;
      if (
        typeof name !== 'string' ||
        !MBX_NAME.test(name) ||
        typeof harness !== 'string' ||
        !/^[a-z0-9_-]{1,64}$/.test(harness) ||
        ![unackedMail, failedWakes, quietMinutes ?? 0].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        ) ||
        quietMinutes === undefined ||
        (idle !== undefined && idle !== true)
      )
        return;
      alerts.push({ name, harness, quietMinutes, unackedMail, failedWakes, ...(idle && { idle }) });
    }
    return alerts;
  });
  if (previous) return { ok: true as const, value: previous };
  const fresh = await listStuckAgents(projectRoot);
  if (fresh.ok && !fresh.partial && fresh.value.length <= 100)
    await cache.write(JSON.stringify(fresh.value));
  return fresh;
}

/** Longest intent line kept. */
export const INTENT_TEXT_MAX = 240;

/** Decisions kept per task. */
const DECISIONS_PER_TASK = 5;

/** Tasks the mbx reader searches per board page in one lease. */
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
  return latestTaskNote(notesJson)?.entry ?? null;
}

/**
 * Locate the typed lead handoff in force. A later plain note never displaces it;
 * only a newer handoff or an explicit retirement (`leadHandoff: null`) does (T15639).
 * Only a whole written wrapper counts, never an action quoted in prose.
 *
 * @param notes - Stored task note history, oldest first.
 * @returns The index of the handoff's note, or -1 when there is none or it was retired.
 */
export function savedHandoffIndex(notes: readonly unknown[]): number {
  for (let index = notes.length - 1; index >= 0; index--) {
    const raw = notes[index];
    if (typeof raw !== 'string' || !raw.includes('"leadHandoff"')) continue;
    try {
      const value: unknown = JSON.parse(raw.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /, ''));
      if (!value || typeof value !== 'object' || !('leadHandoff' in value)) continue;
      if (value.leadHandoff === null) return -1;
      if (typeof value.leadHandoff === 'object' && !Array.isArray(value.leadHandoff)) return index;
    } catch {
      // Prose that mentions the key is not a handoff.
    }
  }
  return -1;
}

/** Quoted holds per read. The total is always reported, so an unquoted one is never silent. */
const HOLDS_MAX = 3;

/** The wrapper {@link savedHandoffIndex} accepted. Its fields are still unchecked. */
type SavedHandoffNote = {
  leadHandoff: { savedNextAction?: unknown; blockers?: unknown };
  /** Note count of every other open root when the checkpoint was saved. */
  rootNotes?: Record<string, unknown> | null;
};

/** Quote from the line or sentence the shared detector flags. Null when the text holds nothing. */
function holdQuote(text: string): string | null {
  if (!isSessionHold(text)) return null;
  const parts = text.split(/(?<=[.!?;])\s+|\n+/);
  return line(parts.slice(Math.max(parts.findIndex(isSessionHold), 0)).join(' '));
}

/**
 * Holds that outrank the saved lead handoff: a STOP or HOLD in the checkpoint's own action
 * or blockers, or in a note written after it on any open anchor root.
 * Ordinary notes never clear a hold. A new handoff or a retirement does (T15608, T15639).
 *
 * @param histories - Stored note history by task ID, oldest first.
 * @param continuation - The task that carries the handoff.
 * @returns The newest holds with a total, or undefined without a saved handoff or a hold.
 */
export function handoffHolds(
  histories: ReadonlyMap<string, string>,
  continuation: string,
): ResumeLeadHolds | undefined {
  const parse = (json = '[]'): unknown[] => {
    try {
      const notes: unknown = JSON.parse(json);
      return Array.isArray(notes) ? notes : [];
    } catch {
      return [];
    }
  };
  const split = (raw: unknown) => {
    const text = typeof raw === 'string' ? raw : '';
    const stamp = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC: /.exec(text);
    return { at: isoOf(stamp?.[1]), text: text.slice(stamp?.[0].length ?? 0) };
  };
  const own = parse(histories.get(continuation));
  const saved = savedHandoffIndex(own);
  if (saved < 0) return;
  const { at: savedAt, text: wrapper } = split(own[saved]);
  const { leadHandoff, rootNotes }: SavedHandoffNote = JSON.parse(wrapper);
  const holds: ResumeLeadHold[] = [];
  const add = (taskId: string, at: string | null, index: number, source: unknown) => {
    const text = typeof source === 'string' ? holdQuote(source) : null;
    if (text) holds.push({ taskId, at, beforeNote: index + 1, text });
  };
  const blockers: unknown[] = Array.isArray(leadHandoff.blockers) ? leadHandoff.blockers : [];
  for (const source of [leadHandoff.savedNextAction, ...blockers])
    add(continuation, savedAt, saved, source);
  for (const [taskId, json] of histories) {
    const notes = parse(json);
    // Notes are append-only, so the count recorded at the save orders another root exactly.
    const seen: unknown = taskId === continuation ? saved + 1 : rootNotes?.[taskId];
    const counted = typeof seen === 'number' && seen <= notes.length;
    notes.forEach((raw, index) => {
      const { at, text } = split(raw);
      // Without a count only stamps order the roots. The same second may be later, so it holds.
      if (counted ? index < seen : !at || !savedAt || at < savedAt) return;
      add(taskId, at, index, text);
    });
  }
  if (!holds.length) return;
  holds.sort((x, y) => (y.at ?? '').localeCompare(x.at ?? '') || y.beforeNote - x.beforeNote);
  return { total: holds.length, notes: holds.slice(0, HOLDS_MAX) };
}

/**
 * Keep the original position for tasks.show, even with blank trailing entries.
 * @param notesJson - Stored task note history, oldest first.
 * @param locateCheckpoint - Include the saved handoff when later notes follow it.
 * @returns The preview and its exclusive page boundary, or null without a usable note.
 */
export function latestTaskNote(notesJson: string | null, locateCheckpoint = false) {
  let notes: unknown = [];
  try {
    notes = JSON.parse(notesJson ?? '[]');
  } catch {
    return null;
  }
  if (!Array.isArray(notes)) return null;
  const index = notes.findLastIndex((n) => typeof n === 'string' && n.trim() !== '');
  if (index < 0) return null;
  const last: string = notes[index];
  const stamped = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC: ([\s\S]*)$/.exec(last);
  const entry: ResumeIntentEntry = {
    source: 'note',
    at: stamped ? isoOf(stamped[1]) : null,
    text: line(stamped ? (stamped[2] ?? '') : last),
    ref: null,
  };
  // Use the same snapshot and positions as the current note.
  const checkpoint = locateCheckpoint ? savedHandoffIndex(notes) : -1;
  return {
    entry,
    beforeNote: index + 1,
    total: notes.length,
    last,
    ...(checkpoint >= 0 &&
      checkpoint < index && {
        checkpoint: String(notes[checkpoint]),
        checkpointBeforeNote: checkpoint + 1,
        // Bound extra allocation independently of the size of the entire note history.
        prior: index - checkpoint < 20 ? (notes.slice(checkpoint, index) as unknown[]) : undefined,
      }),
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
  const result = await runBoundedGit(
    ['log', '-1', '--format=%h%x1f%cI%x1f%s', branch.head || 'HEAD'],
    {
      cwd: branch.worktreePath,
      deadline: Date.now() + 2000,
    },
  );
  if (result.code !== 0 || result.overflowed || result.timedOut) return null;
  const [sha, at, subject] = result.stdout.trim().split('\x1f');
  return sha && subject ? { sha, at: isoOf(at), subject } : null;
}

/**
 * Read head commits for all in-flight task branches in one batched `git show`
 * call when SHAs are already known from the worktree listing, falling back to
 * {@link readHeadCommit} only for branches without a known SHA or missing from
 * the batch (T15265).
 *
 * @param projectRoot - Repository root sharing the worktree object database.
 * @param entries - Task ids with their resolved worktree branches.
 * @returns Resolved head commits by task id and whether any branch read failed.
 */
export async function readHeadCommits(
  projectRoot: string,
  entries: ReadonlyArray<{ id: string; branch: ResumeBranch }>,
): Promise<{ commits: Map<string, HeadCommit>; unavailable: boolean }> {
  const commits = new Map<string, HeadCommit>();
  if (entries.length === 0) return { commits, unavailable: false };
  const shas = [
    ...new Set(
      entries
        .map((e) => e.branch.head)
        .filter((sha): sha is string => typeof sha === 'string' && /^[0-9a-f]{7,40}$/i.test(sha)),
    ),
  ];
  const byFullSha = new Map<string, HeadCommit>();
  if (shas.length > 0) {
    const res = await runBoundedGit(
      ['show', '--no-patch', '--format=%H%x1f%h%x1f%cI%x1f%s', ...shas],
      { cwd: projectRoot, deadline: Date.now() + 2000 },
    );
    if (res.code === 0 && !res.overflowed && !res.timedOut) {
      for (const row of res.stdout.split('\n')) {
        if (!row) continue;
        const [full, short, at, subject] = row.split('\x1f');
        if (full && short && subject) byFullSha.set(full, { sha: short, at: isoOf(at), subject });
      }
    }
  }
  const missing: Array<{ id: string; branch: ResumeBranch }> = [];
  for (const entry of entries) {
    const hit = entry.branch.head ? byFullSha.get(entry.branch.head) : undefined;
    if (hit) commits.set(entry.id, hit);
    else missing.push(entry);
  }
  let unavailable = false;
  if (missing.length > 0) {
    const { runWithConcurrency } = await import('../lib/concurrency.js');
    await runWithConcurrency(missing, 6, async ({ id, branch }) => {
      const commit = await readHeadCommit(branch);
      if (commit) commits.set(id, commit);
      else unavailable = true;
    });
  }
  return { commits, unavailable };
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
    // 0.5.83 prints summaryLine even with --json. Only accept complete CLI headers.
    parsed = stdout.split(/\r?\n/).flatMap((row) => {
      const match =
        /^([0-9A-HJKMNP-TV-Z]{26}) {2}(\d{4}-\d\d-\d\dT\d\d:\d\dZ) {2}(\S+@\S+)(?: on behalf of \S+)? → \S+ {2}\[[^\]]+\] {2}(.+)$/.exec(
          row,
        );
      if (!match || !isoOf(match[2])) return [];
      const [, id, ts, from, subject] = match;
      return [{ id, ts, from, subject }];
    });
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
    .sort(
      (a, b) => (b.at ?? '').localeCompare(a.at ?? '') || (b.id ?? '').localeCompare(a.id ?? ''),
    );
  const top = hits[0];
  if (!top?.subject) return null;
  return {
    source: 'mbx',
    at: top.at,
    text: line(top.from ? `${top.from}: ${top.subject}` : top.subject),
    ref: top.id,
  };
}

/** Decode the leased task page as one unit. A missing row is not an explicit no-match. */
function decodeTaskSearch(
  stdout: string,
  tasks: readonly string[],
): Map<string, ResumeIntentEntry> | null {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('schema' in payload) ||
    payload.schema !== 'mbx.task-search/v1' ||
    !('results' in payload) ||
    !Array.isArray(payload.results) ||
    payload.results.length !== tasks.length
  )
    return null;
  const entries = new Map<string, ResumeIntentEntry>();
  for (const [index, task] of tasks.entries()) {
    const row: unknown = payload.results[index];
    if (
      !row ||
      typeof row !== 'object' ||
      !('task' in row) ||
      row.task !== task ||
      !('message' in row)
    )
      return null;
    const hit = row.message;
    if (hit === null) continue;
    if (
      !hit ||
      typeof hit !== 'object' ||
      !('id' in hit) ||
      typeof hit.id !== 'string' ||
      !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(hit.id) ||
      !('ts' in hit) ||
      typeof hit.ts !== 'string' ||
      !('subject' in hit) ||
      typeof hit.subject !== 'string' ||
      !hit.subject.trim() ||
      !('from' in hit) ||
      typeof hit.from !== 'string' ||
      !hit.from.trim()
    )
      return null;
    const at = isoOf(hit.ts);
    if (!at) return null;
    entries.set(task, {
      source: 'mbx',
      at,
      text: line(`${hit.from}: ${hit.subject}`),
      ref: hit.id,
    });
  }
  return entries;
}

/** Do not expose raw mailbox errors, which can include private details. */
function mailboxFailure(result: MbxRunResult): string {
  if (result.missing) return 'agentmbx unavailable';
  if (result.exitCode === null) return 'agentmbx search timed out';
  if (
    result.exitCode === 1 &&
    /no current identity lease|IDENTITY_NO_CALLER_LEASE/i.test(result.stderr)
  )
    return 'no current mailbox lease. Run agentmbx identity list and resume in the provider session holding the lease';
  if (result.exitCode === 5)
    return 'AgentMBX store busy. Retry cleo resume after contention clears';
  if (result.exitCode === 6)
    return 'owner grant missing or insufficient. Use the provider session holding the mailbox lease for search';
  return `agentmbx search exited ${result.exitCode}`;
}

/**
 * Short-lived (60 s) cache of whether the installed `agentmbx` binary lacks
 * `--tasks` (static CLI flag capability only; leases and messages are NEVER
 * cached and are always checked live on every resume).
 */
async function mbxBinaryIdentity(configured: string): Promise<string> {
  const pathEnv = process.env['PATH'] ?? '';
  let resolvedPath = configured;
  if (!configured.includes('/') && !configured.includes('\\')) {
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const candidate = join(dir, configured);
      try {
        const info = await stat(candidate);
        if (info.isFile()) {
          resolvedPath = candidate;
          break;
        }
      } catch {
        // continue searching PATH
      }
    }
  }
  let real = resolvedPath;
  let mtimeMs = 0;
  let size = 0;
  try {
    real = await realpath(resolvedPath);
    const info = await stat(real);
    mtimeMs = info.mtimeMs;
    size = info.size;
  } catch {
    // Keep configured path digest if binary cannot be stat'd.
  }
  return createHash('sha256')
    .update(JSON.stringify([configured, pathEnv, real, mtimeMs, size]))
    .digest('hex');
}

async function readMbxNoTasksCache(identity: string): Promise<boolean> {
  const file = join(getCleoPlatformPaths().cache, 'resume', 'mbx-tasks-cap.json');
  try {
    const { at, key, supportsTasks } = JSON.parse(await readFile(file, 'utf8'));
    const age = Date.now() - at;
    return key === identity && supportsTasks === false && age >= 0 && age < 60_000;
  } catch {
    return false;
  }
}

async function writeMbxNoTasksCache(identity: string): Promise<void> {
  const file = join(getCleoPlatformPaths().cache, 'resume', 'mbx-tasks-cap.json');
  await atomicWrite(file, JSON.stringify({ at: Date.now(), key: identity, supportsTasks: false }), {
    mode: 0o600,
  }).catch(() => undefined);
}

/** Recheck the current lease on each resume. A cached mailbox name cannot prove access. */
async function searchTaskMail(tasks: readonly string[], projectRoot: string) {
  const unavailable = (why: string) => ({
    byTask: new Map<string, ResumeIntentEntry>(),
    warning: `mbx threads: not read (${why})`,
    unavailable: true,
  });
  try {
    const { resolveAgentMbxBin, runAgentMbx, runnerOf } = await import(
      '../orchestrate/agentmbx.js'
    );
    // Keep the runner's bounded startup allowance above AgentMBX's store busy deadline.
    const run = runnerOf();
    const isRealRunner = run === runAgentMbx;
    const root = resolve(projectRoot);
    const runLegacySearch = async () => {
      // Legacy searches are lease-checked but cannot attest to project scope.
      // Probe one first so an unbound mailbox never starts nine more processes.
      if (!tasks.every((id) => /^T[0-9]{1,10}$/.test(id)))
        return unavailable('invalid task ID for legacy search');
      const search = (id: string) => run(['search', id, '--project', root, '--json']);
      const first = await search(tasks[0]!);
      if (first.exitCode !== 0) return unavailable(mailboxFailure(first));
      const byTask = new Map<string, ResumeIntentEntry>();
      const replies = [first, ...(await Promise.all(tasks.slice(1).map(search)))];
      const denied = replies.find((reply) => reply.exitCode === 1 || reply.exitCode === 6);
      if (denied) return unavailable(mailboxFailure(denied));
      for (const [i, reply] of replies.entries()) {
        if (reply.exitCode !== 0) continue;
        const entry = mbxIntentFromSearch(reply.stdout);
        if (entry) byTask.set(tasks[i]!, entry);
      }
      return {
        byTask,
        warning:
          'mbx threads: legacy search may be incomplete and cannot verify project scope. Upgrade AgentMBX for mbx.task-search/v1',
        unavailable: false,
      };
    };
    const identity = isRealRunner ? await mbxBinaryIdentity(resolveAgentMbxBin()) : null;
    if (identity && (await readMbxNoTasksCache(identity))) {
      return await runLegacySearch();
    }
    const result = await run(['search', '--tasks', tasks.join(','), '--project', root, '--json']);
    if (result.exitCode === 2 && /unknown (?:option|argument).*--tasks/i.test(result.stderr)) {
      if (identity) await writeMbxNoTasksCache(identity);
      return await runLegacySearch();
    }
    if (result.exitCode !== 0) return unavailable(mailboxFailure(result));
    const byTask = decodeTaskSearch(result.stdout, tasks);
    return byTask
      ? { byTask, warning: null, unavailable: false }
      : unavailable('invalid mbx.task-search/v1 response, check AgentMBX version');
  } catch {
    return unavailable('agentmbx search unavailable');
  }
}

/** Reads the newest mbx message citing a task; injected in tests. */
export type MbxIntentReader = (taskId: string) => Promise<ResumeIntentEntry | null>;

/**
 * Read newest visible project mail once for the in-flight tasks on this page.
 * The injected per-task reader remains available for custom integrations.
 *
 * @param ids - In-flight task ids in page order.
 * @param reader - Optional per-task reader.
 * @param projectRoot - Root of the board being resumed.
 * @returns Visible entries keyed by task, any warning, and whether the mailbox itself was unavailable.
 */
export async function readMbxIntents(
  ids: readonly string[],
  reader?: MbxIntentReader,
  projectRoot?: string,
): Promise<{
  byTask: Map<string, ResumeIntentEntry>;
  warning: string | null;
  unavailable: boolean;
}> {
  const byTask = new Map<string, ResumeIntentEntry>();
  const tasks = [...new Set(ids)].slice(0, MBX_TASKS_MAX);
  if (!tasks.length) return { byTask, warning: null, unavailable: false };
  if (!reader)
    return projectRoot
      ? searchTaskMail(tasks, projectRoot)
      : { byTask, warning: 'mbx threads: project root unavailable', unavailable: true };
  const deadline = Date.now() + 2000;
  const results = await Promise.allSettled(
    tasks.map(async (id) => withDeadline(reader(id), deadline)),
  );
  let warning: string | null = null;
  for (const [i, result] of results.entries()) {
    if (result.status === 'rejected' || result.value === DEADLINE_EXCEEDED) {
      const error = result.status === 'rejected' ? result.reason : 'deadline exceeded';
      warning ??= `mbx threads: not read (${error instanceof Error ? error.message : String(error)})`;
    } else if (result.value) byTask.set(tasks[i]!, result.value);
  }
  return { byTask, warning, unavailable: false };
}
