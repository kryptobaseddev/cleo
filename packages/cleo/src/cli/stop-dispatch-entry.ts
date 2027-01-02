/**
 * `cleo hook stop --provider <p>`: the one Stop dispatcher (T13796).
 *
 * A goal runtime (CLEO Goal's `cleo-goal tick`) and CLEO's ask-enforce both
 * want the Stop event; as two hooks they fight. This dispatcher owns the
 * event, in order goal tick → ask-enforce. A lead session also starts a detached
 * crash-checkpoint refresh without waiting for it. Stop fires at the end of EVERY
 * turn, so it never ends the CLEO session (T13913): ending there deleted the
 * terminal binding and ran the session-end snapshot work once per turn. The
 * provider's real session-end event does it instead, through
 * `cleo hook session-end` ({@link sessionEndHook}; Claude Code `SessionEnd`).
 *
 * 1. When {@link hasGoalWorkspace} finds a goal store or override,
 *    run the tick (`CLEO_GOAL_TICK_COMMAND`, else the installed CLEO Goal's
 *    `@cleocode/goal/tick` in this process (T15563), else `<bin> tick` with the
 *    bin resolved as `cleo-goal`, then its alias `ocg`) with the harness's
 *    Stop JSON, in the directory that holds the store. With no workspace, or no bin, there is no
 *    tick: the no-goal path costs nothing, and an unrelated binary never sees
 *    Stop JSON. The tick MUST write only JSON to stdout.
 * 2. `{"decision":"block","reason":…}` on its stdout: a live goal continues the
 *    turn. CLEO renders the block in the provider's protocol using only
 *    the reason. Goal safety instructions can exceed {@link MAX_REASON_CHARS}.
 * 3. `{"final":false}`: a live goal that is not finished but does not
 *    continue the turn (paused, waiting on the owner). Only a bounded
 *    `systemMessage`, when supplied, reaches the harness.
 * 4. An interrupted tick blocks at most twice in a row per session (T15445).
 *    The third interruption warns and falls through to ask-enforce (T13420),
 *    as do absent, failed and malformed ticks. Ask-enforce errors fail open.
 *
 * 5. With no other answer, side files the turn left behind go into CLEO, and
 *    the agent is told once per file (T16578).
 *
 * `CLEO_GOAL_TICK=off` skips the tick. Claude Code and Codex answer a Stop
 * hook in the same `{"decision":"block","reason"}` shape. A spawned tick runs in
 * its own process group. At the stated deadline (`CLEO_GOAL_TICK_DEADLINE_MS`),
 * the group gets SIGTERM followed by SIGKILL after a short cleanup grace. An
 * in-process tick past it is abandoned: the hook answers, then exits.
 *
 * @epic T13791
 * @task T13796
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { HookJsonValue } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { GOAL_TICK_PROVIDER_ENV } from '@cleocode/contracts/goal-runtime.js';
import type { GoalTickRun } from '@cleocode/core/goal/runtime.js';
import { killProcessGroup } from '@cleocode/core/resources/safe-signal';
import { atomicWrite } from '@cleocode/core/store/atomic.js';
import { getCleoHome, getCleoScratchRoot, getCleoStateDir } from '@cleocode/paths';

/** Harnesses `cleo hook stop` dispatches for. */
export const STOP_DISPATCH_PROVIDERS = ['claude-code', 'codex', 'kimi', 'antigravity'] as const;

/** One of {@link STOP_DISPATCH_PROVIDERS}. */
export type StopDispatchProvider = (typeof STOP_DISPATCH_PROVIDERS)[number];

/**
 * Harnesses with a real session-end event that `cleo hook session-end` serves
 * (T13913): Claude Code's `SessionEnd`. Codex has none, so a Codex session is
 * ended explicitly (`cleo session end`), never by a turn's Stop.
 */
export const SESSION_END_PROVIDERS = ['claude-code'] as const;

/** Deadline for one tick when `CLEO_GOAL_TICK_TIMEOUT_MS` is unset. */
const DEFAULT_TICK_TIMEOUT_MS = 30_000;

/** Longest tick deadline, kept well under the Stop hook's harness timeout (120 s). */
export const MAX_TICK_TIMEOUT_MS = 60_000;

/** Let the tick stop its own checks before killing stragglers. */
const TICK_KILL_GRACE_MS = 250;

/**
 * Longest the ask-enforce step may take once the tick is done (T13890): it is
 * in-process and normally instant, but nothing after the tick may stretch the
 * Stop toward the harness's own timeout.
 */
export const ASK_ENFORCE_DEADLINE_MS = 5_000;

/** Longest a turn's end may take to store its side files (T16578); the rest waits for the next. */
const SIDE_FILES_DEADLINE_MS = 5_000;

/**
 * Longest the session-end hook waits for `cleo session end` (T13890, T13893).
 * Past it the session end is left to finish in the background, detached, so a
 * harness that kills its hook sooner never cuts the session end short.
 */
export const SESSION_END_WAIT_MS = 20_000;

/** Display budget for block reasons. Never truncate a goal STOP or HOLD to meet it. */
export const MAX_REASON_CHARS = 4000;

// Leave room in Codex's ~2,500-token hook message for its own wrapper.
const CODEX_REASON_TOKENS = 2200;

/** Longest tick stdout read. */
const MAX_TICK_OUTPUT_BYTES = 1024 * 1024;

function isRecord(value: HookJsonValue): value is { readonly [key: string]: HookJsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Longest member a cut Stop payload keeps; ids and paths are far shorter. */
const MAX_KEPT_MEMBER = 4096;

/** A Stop payload as the dispatcher uses it (T16789). */
export interface StopPayload {
  /** The payload as it came, or its short complete members when it was cut or too long. */
  readonly input: string;
  /** What was left out, by name and never by content. Absent for a whole payload. */
  readonly note?: string;
  /** The session id was not in what arrived, so no goal can go on. */
  readonly lost?: boolean;
}

/** The index after the JSON string that opens at `at`, or -1 when it does not end in `text`. */
function endOfString(text: string, at: number): number {
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i + 1;
  }
  return -1;
}

/** The index after the JSON value that starts at `at`, or -1 when it does not end in `text`. */
function endOfValue(text: string, at: number): number {
  if (text[at] === '"') return endOfString(text, at);
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      i = endOfString(text, i) - 1;
      if (i < 0) return -1;
    } else if (c === '{' || c === '[') depth++;
    else if (depth === 0 && (c === ',' || c === '}')) return i;
    else if (c === '}' || c === ']') depth--;
  }
  return -1;
}

/**
 * Take a Stop payload apart that is too long, or that a read or write error cut (T16789). JSON that
 * does not parse is never taken for a whole one: its complete members are read one by one, up to
 * where the text ends. Claude Code and Codex write session, folder and transcript before the answer;
 * Kimi writes the transcript after it, so a cut can lose that.
 *
 * @param text - What arrived.
 * @param limit - Longest payload handed on whole, in bytes.
 * @returns The payload to use and what was left out.
 * @task T16789
 */
export function readStopPayload(text: string, limit: number): StopPayload {
  if (!text.trimStart().startsWith('{')) return { input: text };
  if (Buffer.byteLength(text) <= limit) {
    try {
      JSON.parse(text);
      return { input: text };
    } catch {
      // Cut on its way, or not JSON at all.
    }
  }
  const kept: Record<string, HookJsonValue> = {};
  const dropped: string[] = [];
  let at = text.indexOf('{') + 1;
  for (;;) {
    while (/[\s,]/.test(text[at] ?? '')) at++;
    const keyEnd = text[at] === '"' ? endOfString(text, at) : -1;
    if (keyEnd < 0) break;
    let from = keyEnd;
    while (/[\s:]/.test(text[from] ?? '')) from++;
    const to = endOfValue(text, from);
    try {
      const key: string = JSON.parse(text.slice(at, keyEnd));
      if (to >= 0 && to - from <= MAX_KEPT_MEMBER) {
        kept[key] = JSON.parse(text.slice(from, to)) as HookJsonValue;
      } else dropped.push(key.slice(0, 64));
    } catch {
      break;
    }
    if (to < 0) break;
    at = to;
  }
  const ids = [kept.session_id, kept.sessionId, kept.conversationId, kept.conversation_id];
  const lost = !ids.some((id) => typeof id === 'string' && id !== '');
  const left = dropped.length > 0 ? ` Left out: ${dropped.join(', ')}.` : '';
  return {
    input: JSON.stringify(kept),
    lost,
    note: `The Stop input was over 1 MiB or broke off.${left}${lost ? ' It did not name the session, so CLEO could not go on with a goal of this session. Send the agent a message to go on.' : ''}`,
  };
}

/** What the tick command did. */
export interface TickRun {
  /** Whether the child was successfully spawned. */
  readonly started: boolean;
  /** Exit status; null when it was killed or never started. */
  readonly status: number | null;
  /** Its stdout. */
  readonly stdout: string;
  /** An in-process tick that overran its deadline and is still running. */
  readonly abandoned?: boolean;
  /** A child died before the deadline, independently of the timeout handler. */
  readonly signal?: NodeJS.Signals;
}

/** Side effects of the dispatcher, injectable for tests. */
export interface StopDispatchDeps {
  /** Override the state and scratch locations for isolated tests. */
  readonly stateDir?: string;
  /** Select the harness's continuation protocol. */
  readonly provider?: StopDispatchProvider;
  /** The CLEO Goal tick command (`cleo-goal`, then `ocg`), or null when it is not installed. */
  readonly goalTick: () => Promise<string | null>;
  /** Whether a goal workspace exists for this Stop (no workspace, no tick). */
  readonly hasGoalWorkspace: (input: string) => boolean;
  /** Start copying changed goals into the store, in a process of its own (T16589). */
  readonly copyGoals?: (input: string) => Promise<boolean>;
  /** Run the tick in this process; null when the installed runtime must be spawned (T15563). */
  readonly tickInProcess?: (input: string, timeoutMs: number) => Promise<GoalTickRun | null>;
  /** Run the tick command with the Stop JSON on stdin, killed at the deadline. */
  readonly runTick: (command: string, input: string, timeoutMs: number) => Promise<TickRun>;
  /** The ask-enforce hook's stdout for this Stop (empty when it does not answer). */
  readonly askEnforce: (input: string) => Promise<string>;
  /** Take in side files (T16578); what the agent is to be told of them, else empty. */
  readonly sideFiles?: (input: string) => Promise<string>;
  /** Start a detached refresh. Only a previously queued local reminder reaches this turn. */
  readonly refreshCheckpoint?: (input: string) => undefined | Promise<string | undefined>;
  /** One diagnostic line to stderr (a deadline hit). */
  readonly warn?: (line: string) => void;
}

/** The goal runtime's verdict on one stop. */
export type TickDecision =
  | {
      readonly kind: 'block';
      readonly answer: string;
      readonly progress?: string;
      readonly recovery?: { original: string; display: string; runId: string; omitted: boolean };
    }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'hold'; readonly answer: string }
  | { readonly kind: 'final'; readonly answer?: string };

/**
 * A child that started but died without an exit status may have left a
 * verification in progress. Ignore any partial stdout in that case.
 *
 * @param run - What the tick command did.
 * @param provider - Harness protocol for a block.
 * @returns The decision.
 */
export function parseTick(run: TickRun, provider?: StopDispatchProvider): TickDecision {
  if (run.started && run.status === null) return { kind: 'interrupted' };
  const text = run.stdout.trim();
  if (run.status !== 0 || text === '') return { kind: 'final' };
  let answer: HookJsonValue;
  try {
    answer = JSON.parse(text) as HookJsonValue;
  } catch {
    return { kind: 'final' };
  }
  if (!isRecord(answer)) return { kind: 'final' };
  // Never relay arbitrary hook controls from the tick.
  if (
    (answer.decision === 'block' ||
      (provider === 'antigravity' && answer.decision === 'continue')) &&
    typeof answer.reason === 'string'
  ) {
    const continuation = goalContinuation(answer.reason);
    const reason = continuation?.reason ?? answer.reason.slice(0, MAX_REASON_CHARS);
    const progress = continuation?.progress;
    const omitted = !!continuation && 'omitted' in continuation && continuation.omitted;
    const recovery =
      continuation?.runId &&
      (omitted || (provider === 'codex' && Buffer.byteLength(reason) > CODEX_REASON_TOKENS))
        ? { original: answer.reason, display: reason, runId: continuation.runId, omitted }
        : undefined;
    return {
      kind: 'block',
      answer: blockAnswer(reason, provider),
      ...(progress && { progress }),
      ...(recovery && { recovery }),
    };
  }
  const systemMessage =
    typeof answer.systemMessage === 'string' ? answer.systemMessage.slice(0, MAX_REASON_CHARS) : '';
  const notice = systemMessage ? `${JSON.stringify({ systemMessage })}\n` : '';
  if (answer.final === false) return { kind: 'hold', answer: notice };
  return notice ? { kind: 'final', answer: notice } : { kind: 'final' };
}

function blockAnswer(reason: string, provider?: StopDispatchProvider): string {
  const answer =
    provider === 'kimi'
      ? { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: reason } }
      : { decision: provider === 'antigravity' ? 'continue' : 'block', reason };
  return `${JSON.stringify(answer)}\n`;
}

// A long run of identical marks can push the plan and the latest STOP past
// the hook limit. Only fold exact consecutive IDs with the same attribution.
function compactMarks(marks: readonly string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < marks.length; i++) {
    const current = marks[i]!;
    const match = /^([✓✗◐⚠⚖·] )([CI])([1-9]\d{0,6})( \([\w.-]+\))?$/.exec(current);
    if (!match) {
      parts.push(current);
      continue;
    }
    const [, mark, prefix, first, by = ''] = match;
    let last = Number(first);
    while (marks[i + 1] === `${mark}${prefix}${last + 1}${by}`) {
      i++;
      last++;
    }
    parts.push(last === Number(first) ? current : `${mark}${prefix}${first}–${prefix}${last}${by}`);
  }
  return parts.join('  ');
}

// Keep even a quoted STOP or HOLD inside prose, with its full line and indentation.
// Only session code decides whether a line creates a standing directive.
const protectedText = /(?:^|[^\p{L}\p{N}])(?:STOP|HOLD)(?![\p{L}\p{N}])/iu;

function overflowGoal(reason: string, totals: string, read: string, stage?: string) {
  const [header, ...body] = reason.trimEnd().split(/\r?\n/);
  body.pop(); // closing tag
  const omitted = new Set<string>(['Individual marks']);
  let field = 'Instructions';
  const lines = body.map((line) => {
    const label =
      /^(Plan|Last progress|HOST VERDICT|Reported blocker|Budget warning|Budget|Criteria|Context was compacted)(?=:| \(turn | "| omitted:|\.)/.exec(
        line,
      )?.[1];
    if (label) field = label;
    if (label === 'Budget' || protectedText.test(line) || label === 'HOST VERDICT')
      return { line, name: '' };
    const name = field === 'Criteria' ? 'Individual marks' : field;
    omitted.add(name);
    return { line, name };
  });
  const render = () =>
    [
      header,
      `STOP. Goal context omitted. ${totals} proven. Omitted: ${[...omitted].join(', ')}. ${read}`,
      ...(stage && omitted.has('Plan') ? [`Plan: ${stage} active (partial)`] : []),
      ...lines.filter(({ name }) => !omitted.has(name)).map(({ line }) => line),
      '</goal_status>',
    ].join('\n');
  // Offer space to the verdict before the restorable plan. Never cut an
  // action mid-sentence. Mandatory text alone may exceed the display budget.
  for (const name of [
    'Instructions',
    'HOST VERDICT',
    'Reported blocker',
    'Last progress',
    'Plan',
    'Budget warning',
    'Context was compacted',
  ]) {
    if (!omitted.delete(name) || render().length <= MAX_REASON_CHARS) continue;
    omitted.add(name);
    if (name === 'HOST VERDICT') {
      let room = MAX_REASON_CHARS - render().length;
      for (const entry of lines) {
        if (entry.name !== name) continue;
        room -= entry.line.length + 1;
        if (room < 0) break;
        entry.name = '';
      }
    }
  }
  // A Budget line distinguishes the tick's instructions from an arbitrary legacy preamble.
  const needsCopy =
    (omitted.has('Instructions') && /^Budget: /m.test(reason)) ||
    ['Plan', 'Last progress', 'HOST VERDICT', 'Reported blocker'].some((name) => omitted.has(name));
  return { reason: render(), omitted: needsCopy };
}

/**
 * The command that reads the goal of this continuation (T16685). Without a name it reads the
 * newest live goal, which can be that of another session; CLEO Goal names it from 0.16.1 on.
 */
function readCommand(reason: string): string {
  const slug =
    /^Goal ".* read the whole goal: `(?:ocg|cleo-goal) status --json --full ([a-z0-9][a-z0-9-]{0,63})`$/m.exec(
      reason,
    )?.[1];
  return `cleo-goal status --json${slug ? ` --full ${slug}` : ''}`;
}

// Count the original marks. Only the counters go into the timeout cache.
function goalContinuation(reason: string, pointer = '') {
  const header = /^<goal_status turn="(\d{1,12})" run="([a-f0-9]{12})">$/m.exec(reason);
  if (!header) return;
  const read = `Read ${readCommand(reason)} and confirm run ${header[2]} before acting.${pointer}`;
  if (!reason.includes('</goal_status>')) {
    // Older ticks cut the rendered text at exactly 4000 characters. Neither
    // the unseen instructions nor the counters can be inferred from a prefix.
    if (
      header.index === 0 &&
      reason.length === MAX_REASON_CHARS &&
      /^Budget: .+\r?\n(?:Budget warning: .+\r?\n)?Criteria: [✓✗◐⚠⚖·] [\w.-]+/m.test(reason)
    ) {
      const visible = reason.split(/\r?\n/).filter((line) => protectedText.test(line));
      return {
        reason: [`STOP. Goal runtime truncated the continuation. ${read}`, ...visible].join('\n'),
      };
    }
    return;
  }
  const criteria = /^Criteria: (.+)(?:\r?\nCriteria omitted: (.*))?$/m.exec(reason);
  const board = criteria?.[1];
  if (!board) return;
  const marks = board.split('  ');
  if (!marks.every((mark) => /^[✓✗◐⚠⚖·] [\w.-]+(?: \([\w.-]+\))?$/.test(mark))) return;
  let passed = marks.filter((mark) => mark.startsWith('✓')).length;
  let total = marks.length;
  // Goal 0.14.5 keeps a prefix of whole marks and reports the original
  // counts on the immediately following line. Never cache a partial count.
  if (criteria?.[2] !== undefined) {
    const counts =
      /^(\d{1,8}) criteri(?:on|a) omitted \((\d{1,8})\/(\d{1,8}) proven\) — run `cleo-goal status --json` for the full criteria list\.$/.exec(
        criteria[2],
      );
    if (!counts) return;
    const dropped = Number(counts[1]);
    const proven = Number(counts[2]);
    if (total + dropped !== Number(counts[3]) || proven < passed || proven > passed + dropped)
      return;
    total += dropped;
    passed = proven;
  }
  const plan = /^Plan: (.+)$/m.exec(reason)?.[1];
  const stage = plan
    ?.split(' · ')
    .find((step) => step.endsWith(' active'))
    ?.split(' ')[0];
  if (stage && !/^S\d{1,8}$/.test(stage)) return;
  const progress = `run ${header[2]}, turn ${header[1]}, ${passed}/${total} proven, active stage ${stage ?? 'none'}`;
  if (header.index === 0 && reason.trimEnd().endsWith('</goal_status>')) {
    const line = compactMarks(marks);
    // Alternating outcomes need not compress at all. Preserve the instructions
    // and name the full read instead of silently cutting away the plan.
    const summary = `${passed}/${total} proven. Individual marks omitted. ${read}`;
    const shown =
      reason.length - board.length + line.length <= MAX_REASON_CHARS ||
      line.length <= summary.length
        ? line
        : summary;
    reason = reason.replace(/^Criteria: .+$/m, () => `Criteria: ${shown}`);
    if (reason.length > MAX_REASON_CHARS) {
      return {
        ...overflowGoal(reason, `${passed}/${total}`, read, stage),
        progress,
        runId: header[2],
      };
    }
    return { reason, progress, runId: header[2] };
  }
  return { reason: reason.slice(0, MAX_REASON_CHARS), progress };
}

async function codexCounter() {
  try {
    const { loadTokenizer } = await import('@cleocode/core/metrics/token-service');
    return await loadTokenizer('gpt-4o');
  } catch {
    return null;
  }
}

// Goal 0.14.5 status lacks the plan and last progress. Keep the exact tick
// privately, separate from the timeout counter, with at most one copy per run.
async function goalBlock(
  decision: Extract<TickDecision, { kind: 'block' }>,
  { provider, stateDir }: StopDispatchDeps,
): Promise<string> {
  const recovery = decision.recovery;
  if (!recovery) return decision.answer;
  const { original, display, runId, omitted } = recovery;
  let counter: Awaited<ReturnType<typeof codexCounter>> = null;
  const tokens = (text: string) => counter?.(text) ?? Buffer.byteLength(text);
  const fits = (text: string) =>
    text.length <= MAX_REASON_CHARS &&
    (provider !== 'codex' || tokens(text) <= CODEX_REASON_TOKENS);
  const stop = (message: string, saved = false) => {
    const [header, ...body] = original.split(/\r?\n/);
    const boundary = body.findIndex((line) => line.startsWith('Budget: '));
    const budget = body[boundary]?.match(/^Budget: .{1,160}$/)?.[0];
    const instructions = body
      .slice(0, Math.max(0, boundary))
      .filter((line) => !protectedText.test(line))
      .join('\n');
    const missingInstructions = saved
      ? 'Omitted: Instructions. Read the full goal text.'
      : 'Omitted: Instructions. No copy was saved. Do not continue.';
    const holds = body.filter((line) => protectedText.test(line));
    const render = (kept: string[], includeInstructions: boolean) =>
      [
        header,
        `STOP. Confirm the run and turn with ${readCommand(original)} before following any instructions.`,
        instructions && (includeInstructions ? instructions : missingInstructions),
        decision.progress,
        budget,
        message,
        holds.length > kept.length && `Omitted STOP/HOLD lines: ${holds.length - kept.length}.`,
        ...kept,
        '</goal_status>',
      ]
        .filter(Boolean)
        .join('\n');
    // A failed save must preserve the wrap-up without inviting more work.
    const wrapUp =
      !saved &&
      instructions.includes('Do not start new substantive work') &&
      fits(render([], true));
    // Without a saved copy the reply is the only record. Only Codex clips long replies.
    if (provider !== 'codex') return blockAnswer(render(holds, saved || wrapUp), provider);
    const base = render([], wrapUp);
    let room = MAX_REASON_CHARS - base.length;
    let remaining = CODEX_REASON_TOKENS - tokens(base);
    // An oversized line must not crowd out later, shorter instructions.
    const priority = holds
      .map((line, index) => ({ line, index }))
      .sort((a, b) => a.line.length - b.line.length);
    const kept = priority.filter(({ line }) => {
      if (line.length + 1 > room) return false;
      const cost = tokens(line + '\n');
      if (cost > remaining) return false;
      room -= line.length + 1;
      remaining -= cost;
      return true;
    });
    const lines = kept.sort((a, b) => a.index - b.index).map(({ line }) => line);
    const expanded = render(lines, true);
    return blockAnswer(
      wrapUp || (saved && fits(expanded)) ? expanded : render(lines, false),
      provider,
    );
  };
  try {
    // A flat scratch file survives the hook process. sweepScratch expires it after one hour.
    const dir = stateDir ? resolve(stateDir, 'goals') : getCleoScratchRoot();
    const file = join(dir, `goal-${runId}.txt`);
    const pointer = `Read the matching turn before acting.\nFull goal text: ${file}`;
    if (/[\r\n]/.test(file) || Buffer.byteLength(pointer) > 1500)
      return stop(
        'Full text unavailable. Check the matching .opencode/goals/<slug>/run.json before acting.',
      );
    const inline = omitted ? goalContinuation(original, '\n' + pointer)?.reason : display;
    if (provider === 'codex' && inline && Buffer.byteLength(inline) > CODEX_REASON_TOKENS)
      counter = await codexCounter();
    const showInline = inline !== undefined && (provider !== 'codex' || fits(inline));
    if (!omitted && showInline) return decision.answer;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (
      !lstatSync(dir).isDirectory() ||
      lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
    )
      return stop('Full text not saved. The recovery path must not be a symbolic link.');
    await atomicWrite(file, original, { mode: 0o600 });
    return showInline ? blockAnswer(inline, provider) : stop(pointer, true);
  } catch {
    return stop(
      'Full text could not be saved. Check the matching .opencode/goals/<slug>/run.json before acting.',
    );
  }
}

/** Null marks a Stop that must stay idle. Undefined means the payload could not be identified. */
function tickStatePath(
  input: string,
  stateDir?: string,
  antigravity = false,
): string | null | undefined {
  try {
    const payload = JSON.parse(input) as HookJsonValue;
    if (!isRecord(payload)) return;
    let id = payload.session_id;
    if (antigravity) {
      const { terminationReason, fullyIdle } = payload;
      if (
        (terminationReason !== undefined && typeof terminationReason !== 'string') ||
        (fullyIdle !== undefined && typeof fullyIdle !== 'boolean')
      )
        return;
      if (
        payload.cwd !== undefined &&
        (typeof payload.cwd !== 'string' || !isAbsolute(payload.cwd) || payload.cwd.includes('\0'))
      )
        return;
      const ids = [id, payload.sessionId, payload.conversationId, payload.conversation_id].filter(
        (value) => value !== undefined,
      );
      if (new Set(ids).size !== 1) return;
      id = ids[0];
    }
    if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) {
      if (
        antigravity &&
        (payload.terminationReason !== 'NO_TOOL_CALL' || payload.fullyIdle !== true)
      ) {
        return null;
      }
      return join(stateDir ?? join(getCleoStateDir(), 'stop-dispatch'), id);
    }
  } catch {
    // No reliable session key.
  }
  return;
}

async function lastProgress(
  prefix: string,
  scope: string,
  decision: TickDecision,
): Promise<string> {
  try {
    const file = prefix + '.' + createHash('sha256').update(scope).digest('hex') + '.progress';
    const prior = lstatSync(file, { throwIfNoEntry: false });
    if (decision.kind === 'interrupted') {
      if (!prior?.isFile() || prior.size > 128) return '';
      const saved = readFileSync(file, 'utf8');
      return /^run [a-f0-9]{12}, turn \d{1,12}, \d{1,8}\/\d{1,8} proven, active stage (?:S\d{1,8}|none)$/.test(
        saved,
      )
        ? ` Last known ${saved}.`
        : '';
    }
    if (decision.kind === 'block' && decision.progress) {
      if (!prior) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      await atomicWrite(file, decision.progress, { mode: 0o600 });
    } else if (prior) unlinkSync(file);
  } catch {
    // The retry count and the runtime verdict are independent of the cache.
  }
  return '';
}

/** Only grant a retry if we can persist its count across separate Stop processes. */
async function recordTick(prefix: string, interrupted: boolean): Promise<boolean> {
  try {
    const file = prefix + '.count';
    const prior = lstatSync(file, { throwIfNoEntry: false });
    if (!interrupted) {
      if (prior) unlinkSync(file);
      return false;
    }
    let count = '';
    if (prior?.isFile() && prior.size === 1) {
      try {
        count = readFileSync(file, 'utf8');
      } catch {
        // An unreadable count starts a fresh retry sequence.
      }
    }
    if (prior && count !== '1') {
      unlinkSync(file);
      if (count === '2') return false;
    }
    if (!prior) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    await atomicWrite(file, count === '1' ? '2' : '1', { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Only an expired timer returns the fallback. Preserve a rejected operation's error. */
function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  fallback: T,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((done, reject) => {
    const timer = setTimeout(
      () => {
        onTimeout?.();
        done(fallback);
      },
      Math.max(1, ms),
    );
    timer.unref();
    work.then(done, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Dispatch one Stop: the goal runtime first, then ask-enforce. The CLEO
 * session is never ended here (T13913).
 *
 * @param stdin - The harness's Stop JSON.
 * @param env - Environment (`CLEO_GOAL_TICK*`; ask-enforce reads `CLEO_ASK_ENFORCE`).
 * @param deps - Tick runner and ask-enforce.
 * @returns What to print to the harness; `tickAbandoned` when an in-process
 *   tick is still running, so the caller must exit once it has printed.
 */
export async function stopDispatch(
  stdin: string,
  env: Readonly<Record<string, string | undefined>>,
  deps: StopDispatchDeps,
): Promise<{ readonly stdout: string; readonly tickAbandoned?: true }> {
  const antigravity = deps.provider === 'antigravity';
  const idle = antigravity ? '{"decision":""}\n' : '';
  const conversation = antigravity ? tickStatePath(stdin, deps.stateDir, true) : undefined;
  // Never let an unfamiliar Stop select the runtime's single unbound goal.
  if (antigravity && conversation === undefined) {
    deps.warn?.(
      '[cleo hook] Unrecognised Antigravity Stop payload. Skipping goal tick and ask-enforce.\n',
    );
    return { stdout: idle };
  }
  // Valid terminal or busy Stops still refresh the checkpoint and run ask-enforce.
  const canContinue = conversation !== null;
  let reminder: Promise<string | undefined> | undefined;
  try {
    reminder = deps.refreshCheckpoint?.(stdin)?.catch(() => undefined);
  } catch {
    // Crash recovery is best-effort and never holds or blocks the turn.
  }
  const requested = Number(env.CLEO_GOAL_TICK_TIMEOUT_MS);
  const timeout =
    Number.isFinite(requested) && requested > 0
      ? Math.min(requested, MAX_TICK_TIMEOUT_MS)
      : DEFAULT_TICK_TIMEOUT_MS;
  let run: TickRun | null = null;
  if (
    canContinue &&
    env.CLEO_GOAL_TICK?.trim().toLowerCase() !== 'off' &&
    deps.hasGoalWorkspace(stdin)
  ) {
    try {
      run = await runGoal(stdin, env.CLEO_GOAL_TICK_COMMAND?.trim(), timeout, deps);
    } catch (error) {
      const err = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      const code = err instanceof Error && 'code' in err ? `${err.code} ` : '';
      const message = err instanceof Error ? err.message : String(err);
      deps.warn?.(`[cleo hook] goal tick failed: ${code}${message}\n`);
    }
  }
  // After the tick, so that the copy holds what this turn recorded.
  await withDeadline(deps.copyGoals?.(stdin) ?? Promise.resolve(false), 250, false).catch(
    () => false,
  );
  const abandoned = run?.abandoned ? { tickAbandoned: true as const } : {};
  let notice = '';
  if (run !== null) {
    const decision = parseTick(run, deps.provider);
    const prefix = run.started && (conversation ?? tickStatePath(stdin, deps.stateDir));
    const retry = prefix && (await recordTick(prefix, decision.kind === 'interrupted'));
    const progress = prefix
      ? await lastProgress(
          prefix,
          JSON.stringify([
            deps.provider,
            stopDirectory(stdin, env, deps.provider),
            env.CLEO_GOAL_TICK_COMMAND,
          ]),
          decision,
        )
      : '';
    if (decision.kind === 'interrupted') {
      const cause = run.signal
        ? `E_GOAL_TICK_INTERRUPTED: ${run.signal}`
        : `E_GOAL_TICK_TIMEOUT: tick timed out at the ${timeout / 1000}s deadline`;
      const reason = `${cause}.${progress} Turn outcome unknown. Check cleo goal status or cleo-goal status --json for the recorded run and turn before retrying.`;
      if (retry) return { stdout: blockAnswer(reason, deps.provider), ...abandoned };
      // Installed hooks discard stderr. Keep the warning visible without another forced turn.
      notice = `${JSON.stringify({ systemMessage: reason })}\n`;
      deps.warn?.(
        `[cleo hook] ${reason} No more automatic retries. Falling through to ask-enforce.\n`,
      );
    }
    if (decision.kind === 'block') return { stdout: await goalBlock(decision, deps) };
    if (decision.kind === 'hold') {
      if (antigravity && decision.answer) deps.warn?.(decision.answer);
      return { stdout: idle || decision.answer };
    }
    if (decision.kind === 'final') notice = decision.answer ?? '';
    if (antigravity && decision.kind === 'final' && notice) deps.warn?.(notice);
  }
  const asked = await withDeadline(deps.askEnforce(stdin), ASK_ENFORCE_DEADLINE_MS, '', () =>
    deps.warn?.(
      `[cleo hook] ask-enforce gave no answer within ${ASK_ENFORCE_DEADLINE_MS} ms; treated as no block\n`,
    ),
  ).catch(() => '');
  if (canContinue && !asked && !notice && !idle && reminder) {
    const message = await withDeadline(reminder, 250, undefined);
    if (message)
      notice = `${JSON.stringify({ systemMessage: message.slice(0, MAX_REASON_CHARS) })}\n`;
  }
  // Last: a turn that has another answer leaves its files to the next one.
  if (canContinue && !asked && !notice && !idle && deps.sideFiles) {
    const left = await withDeadline(deps.sideFiles(stdin), SIDE_FILES_DEADLINE_MS, '').catch(
      () => '',
    );
    if (left) return { stdout: blockAnswer(left, deps.provider), ...abandoned };
  }
  return { stdout: canContinue ? asked || idle || notice : idle, ...abandoned };
}

/** The tick for this Stop: the configured command, else in-process, else the resolved bin. */
async function runGoal(
  input: string,
  custom: string | undefined,
  timeoutMs: number,
  deps: StopDispatchDeps,
): Promise<TickRun | null> {
  if (custom) return deps.runTick(custom, input, timeoutMs);
  const deadline = Date.now() + timeoutMs;
  const run = await deps.tickInProcess?.(input, timeoutMs);
  if (run) return { started: true, ...run, ...(run.status === null ? { abandoned: true } : {}) };
  // An older runtime uses a subprocess. Discovery has already spent part of this Stop.
  const expired: TickRun = { started: true, status: null, stdout: '' };
  if (Date.now() >= deadline) return expired;
  const command = await withDeadline(deps.goalTick(), deadline - Date.now(), undefined);
  const remaining = deadline - Date.now();
  if (command === undefined || remaining <= 0) return expired;
  return command === null ? null : deps.runTick(command, input, remaining);
}

/** Typed prefix of the warning for a session end that is not confirmed (T15648). */
export const SESSION_NOT_ENDED = 'E_SESSION_NOT_ENDED';

/**
 * `cleo hook session-end` (T13913): the provider's real session end ends the
 * CLEO session with `cleo session end --quiet` through the running CLI,
 * detached, waited for at most `waitMs` ({@link SESSION_END_WAIT_MS}), its
 * output kept off the harness's streams. A Stop never calls this.
 *
 * A refused end leaves the session and its claims active, so it warns with
 * {@link SESSION_NOT_ENDED}, the failed step and its fix (T15648).
 *
 * @param warn - Receives a diagnostic line (failed or overrunning session end).
 * @param waitMs - Longest wait (tests shorten it).
 * @returns Whether the session ended (or there was none); false when it was
 *   refused or is still running at the deadline. Never rejects.
 */
export async function sessionEndHook(
  warn: (line: string) => void,
  waitMs: number = SESSION_END_WAIT_MS,
): Promise<boolean> {
  const cli = process.argv[1];
  let dir: string | null = null;
  let fd: number | 'ignore' = 'ignore';
  let release: (dir: string) => void = () => {};
  try {
    const scratch = await import('@cleocode/core/paths.js');
    dir = scratch.allocateScratch({ owner: 'hook/session-end', purpose: 'answer' });
    fd = openSync(join(dir, 'answer.json'), 'w', 0o600);
    release = scratch.releaseScratch;
  } catch {
    // Without the answer the warning still names the exit code.
  }
  const lines: string[] = [];
  const ended = await runBounded(
    cli ? process.execPath : 'cleo',
    [...(cli ? [cli] : []), 'session', 'end', '--quiet'],
    waitMs,
    'session end',
    (line) => lines.push(line),
    SESSION_END_BENIGN_EXITS,
    fd,
  );
  if (typeof fd === 'number') closeSync(fd);
  if (!ended) {
    const answer = dir === null ? '' : refusalOf(join(dir, 'answer.json'));
    for (const line of lines) warn(line);
    warn(
      `[cleo hook] ${SESSION_NOT_ENDED}: ${answer || "the CLEO session may still be active and hold its claims. Check with 'cleo session list --status active', then run 'cleo session end --session <id>'."}\n`,
    );
  }
  if (dir !== null) release(dir);
  return ended;
}

/** The refusal in a `cleo session end` answer as one line with its fix, or '' when there is none. */
function refusalOf(path: string): string {
  try {
    const answer = JSON.parse(readFileSync(path, 'utf8')) as HookJsonValue;
    const error = isRecord(answer) ? answer.error : undefined;
    if (error === undefined || !isRecord(error) || typeof error.message !== 'string') return '';
    const fix = typeof error.fix === 'string' ? ` Fix: ${error.fix}` : '';
    const { details } = error;
    const active = details !== undefined && isRecord(details) && details.ended === false;
    const state = active ? ' The CLEO session is still active and keeps its claims.' : '';
    return `${error.message.replace(/\.$/, '')}.${state}${fix}`;
  } catch {
    return '';
  }
}

/**
 * Whether the user opted out of ask-enforce the way that removed its separate
 * Stop hook before the dispatcher: the heavy-command mode `off`
 * (`CLEO_HEAVY_COMMAND_HOOK`, else `resources.heavyCommandHook`), read at run
 * time with the same resolver the heavy-command hook uses. (`CLEO_ASK_ENFORCE
 * =off` is honoured by ask-enforce itself.)
 *
 * @param env - Environment.
 * @param cwd - Where the hook runs; the project config is found from here.
 * @param configuredMode - Reads `resources.heavyCommandHook` (tests inject).
 * @returns True when ask-enforce must be skipped.
 */
export async function askEnforceOptedOut(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  configuredMode?: (projectRoot: string) => Promise<string | undefined>,
): Promise<boolean> {
  const core = await import('@cleocode/core/resources/heavy-command.js');
  const envMode = env.CLEO_HEAVY_COMMAND_HOOK;
  const projectRoot = env.CLAUDE_PROJECT_DIR || core.heavyHookProjectRoot(cwd);
  const read = configuredMode ?? core.configuredHeavyHookMode;
  const mode = core.resolveHeavyHookMode(
    envMode,
    core.isHeavyCommandHookMode(envMode) ? undefined : await read(projectRoot),
  );
  return mode === 'off';
}

/** Start the lead's external checkpoint refresh in a detached child and return immediately. */
export function refreshLeadCheckpointDetached(
  provider: StopDispatchProvider,
  env: Readonly<Record<string, string | undefined>>,
  cwd?: string,
): void {
  const cli = process.argv[1];
  const child = spawn(
    cli ? process.execPath : 'cleo',
    [...(cli ? [cli] : []), 'hook', 'stop', '--provider', provider, '--refresh-lead-checkpoint'],
    { detached: true, stdio: 'ignore', cwd, env: { ...process.env, ...env } },
  );
  child.on('error', () => {});
  child.unref();
}

/**
 * The real side effects: the tick through the shell (the command is the
 * project's own configuration) and ask-enforce in-process.
 *
 * @param provider - Harness protocol ask-enforce answers in.
 * @param env - Environment ask-enforce reads.
 * @returns The default {@link StopDispatchDeps}.
 */
export function processStopDispatchDeps(
  provider: StopDispatchProvider,
  sourceEnv: Readonly<Record<string, string | undefined>>,
): StopDispatchDeps {
  const env: Readonly<Record<string, string | undefined>> =
    provider === 'antigravity'
      ? { ...sourceEnv, CLAUDE_PROJECT_DIR: undefined, [GOAL_TICK_PROVIDER_ENV]: provider }
      : sourceEnv;
  const warn = (line: string): void => {
    process.stderr.write(line);
  };
  // T14999: Codex's Stop hook is user-global; outside a CLEO project it does nothing.
  const outside = (input: string): boolean =>
    provider === 'codex' && !stopInsideCleoProject(input, env);
  return {
    provider,
    // Without a declared role the child reads it from the session record; a declared worker never asks.
    ...(!env.CLEO_AGENT_ROLE || env.CLEO_AGENT_ROLE === 'lead'
      ? {
          refreshCheckpoint: async (input) => {
            if (env.CLEO_AGENT_ROLE === 'lead' || stopInsideCleoProject(input, env))
              refreshLeadCheckpointDetached(
                provider,
                env,
                provider === 'antigravity' ? stopDirectory(input, env) : undefined,
              );
            if (!existsSync(join(getCleoHome(), 'run', 'lead-reminders'))) return;
            const payload: HookJsonValue = JSON.parse(input);
            const native =
              isRecord(payload) && typeof payload.session_id === 'string'
                ? payload.session_id
                : undefined;
            for (const dir of stopDirectories(input, env)) {
              if (!existsSync(join(dir, '.cleo'))) continue;
              const { takeLeadActionReminder } = await import(
                '@cleocode/core/sessions/lead-checkpoint.js'
              );
              return takeLeadActionReminder(dir, env, native);
            }
            return undefined;
          },
        }
      : {}),
    askEnforce: async (input) => {
      if (outside(input)) return '';
      const entry = await import('./ask-enforce-entry.js');
      // Most turns ask nothing: decide that before loading the config and CAAMP (T15623).
      if (!(await entry.mayBlockTurn(input, env))) return '';
      if (
        await askEnforceOptedOut(
          env,
          provider === 'antigravity' ? stopDirectory(input, env) : process.cwd(),
        )
      )
        return '';
      const lookup = await entry.caampAskToolLookup();
      const answer = await entry.askEnforceHook(provider, input, env, lookup);
      return answer.exitCode === 2 ? blockAnswer(answer.stderr.trim(), provider) : answer.stdout;
    },
    sideFiles: async (input) => {
      if (!stopInsideCleoProject(input, env)) return '';
      const { sideFilesLeft } = await import('./side-file-entry.js');
      return sideFilesLeft(provider, input, env, process.cwd());
    },
    goalTick: async () => {
      const { goalTickCommand } = await import('@cleocode/core/goal/runtime.js');
      return goalTickCommand({ ...process.env, ...env });
    },
    tickInProcess: async (input, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      const runtime = await withDeadline(
        import('@cleocode/core/goal/runtime.js'),
        timeoutMs,
        undefined,
      );
      const remaining = deadline - Date.now();
      if (!runtime || remaining <= 0) return { status: null, stdout: '' };
      return runtime.runGoalTick(input, {
        projectRoot: goalWorkspaceRoot(input, env) ?? process.cwd(),
        timeoutMs: remaining,
        provider,
        env: { ...process.env, ...env },
      });
    },
    hasGoalWorkspace: (input) => !outside(input) && hasGoalWorkspace(input, env),
    copyGoals: async (input) => {
      if (outside(input)) return false;
      const root = goalWorkspaceRoot(input, env);
      if (provider === 'claude-code' && (await notedHarnessGoal(input, env).catch(() => false)))
        return true;
      if (root === null) return false;
      const { copyChangedGoalsInBackground } = await import('@cleocode/core/goal/copy-stamp.js');
      return copyChangedGoalsInBackground(root, true);
    },
    runTick: (command, input, timeoutMs) =>
      runTickKillable(
        command,
        input,
        timeoutMs,
        provider,
        goalWorkspaceRoot(input, env) ?? undefined,
      ),
    warn,
  };
}

/**
 * `cleo session end` exits that only mean there was no session to end (a
 * session end with no bound session): expected, so they print no warning.
 */
export const SESSION_END_BENIGN_EXITS: readonly number[] = [
  ExitCode.SESSION_UNBOUND,
  ExitCode.SESSION_NOT_FOUND,
];

/**
 * Run a detached process and wait for it at most `waitMs`. A non-zero exit or
 * a spawn error gets one `warn` line with the duration. Past the wait the
 * process keeps running, unref'd, with one `warn` line. Never rejects.
 *
 * @param command - Executable.
 * @param args - Its arguments.
 * @param waitMs - Longest wait.
 * @param label - Name used in the warning.
 * @param warn - Receives the diagnostic line.
 * @param benignExits - Non-zero exit codes that are expected and get no warning.
 * @param stdout - Descriptor that receives its stdout. @defaultValue none
 * @returns On exit or at the deadline, whichever comes first: whether it ended with 0 or a benign exit.
 */
export function runBounded(
  command: string,
  args: readonly string[],
  waitMs: number,
  label: string,
  warn: (line: string) => void,
  benignExits: readonly number[] = [],
  stdout: number | 'ignore' = 'ignore',
): Promise<boolean> {
  return new Promise((done) => {
    const started = Date.now();
    let settled = false;
    const child = spawn(command, [...args], {
      detached: true,
      stdio: ['ignore', stdout, 'ignore'],
    });
    const timer = setTimeout(() => {
      settled = true;
      child.unref();
      warn(
        `[cleo hook] ${label} still running after ${Date.now() - started} ms; left to finish in the background\n`,
      );
      done(false);
    }, waitMs);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      warn(`[cleo hook] ${label} failed after ${Date.now() - started} ms: ${err.message}\n`);
      done(false);
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const ok = code !== null && (code === 0 || benignExits.includes(code));
      if (!ok) {
        warn(
          `[cleo hook] ${label} failed after ${Date.now() - started} ms (${signal ?? `exit ${code}`})\n`,
        );
      }
      done(ok);
    });
  });
}

/** The Stop's directory: `CLAUDE_PROJECT_DIR`, else the payload's `cwd`, else the process's. */
function stopDirectory(
  input: string,
  env: Readonly<Record<string, string | undefined>>,
  provider = env[GOAL_TICK_PROVIDER_ENV],
): string {
  let cwd: string | undefined;
  try {
    const payload = JSON.parse(input) as HookJsonValue;
    if (isRecord(payload) && typeof payload.cwd === 'string') cwd = payload.cwd;
  } catch {
    // No payload cwd: fall back below.
  }
  if (provider === 'antigravity') {
    const dir = resolve(cwd || process.cwd());
    return basename(dir) === '.agents' ? dirname(dir) : dir;
  }
  return resolve(env.CLAUDE_PROJECT_DIR || cwd || process.cwd());
}

/**
 * Normalize a directory path for equality comparisons across symlinks,
 * trailing separators, and case-insensitive filesystems (macOS APFS / Windows):
 * canonicalize the deepest existing ancestor via `realpathSync.native` (which
 * returns the on-disk canonical case, matching Rust `std::fs::canonicalize`),
 * then re-attach any non-existent trailing segments.
 */
function normalizeDirectoryForCompare(dir: string): string {
  let current = resolve(dir);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return missing.length === 0 ? current : join(current, ...missing.reverse());
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * The Stop directory and its parents, nearest first, below the home directory:
 * `~/.cleo` is CLEO's global home, never a project. Compares realpath-normalized
 * directories so a symlinked or trailing-slash `HOME` still stops at home (T15742).
 */
function* stopDirectories(
  input: string,
  env: Readonly<Record<string, string | undefined>>,
): Generator<string> {
  const rawHome =
    process.platform === 'win32' ? env.USERPROFILE || homedir() : env.HOME || homedir();
  const home = normalizeDirectoryForCompare(rawHome);
  for (let dir = stopDirectory(input, env); normalizeDirectoryForCompare(dir) !== home; ) {
    yield dir;
    const up = dirname(dir);
    if (up === dir) return;
    dir = up;
  }
}

/**
 * Look for the canonical or legacy goal store from the Stop directory up to
 * and including the first `.git` or `.cleo` root, below the home directory.
 * The tick validates overrides and runs in the directory returned here.
 *
 * @param input - The Stop JSON.
 * @param env - Environment.
 * @returns The directory that holds the store, or null when there is none.
 */
export function goalWorkspaceRoot(
  input: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  for (const dir of stopDirectories(input, env)) {
    if (existsSync(join(dir, '.opencode', 'goals'))) return dir;
    const cleo = join(dir, '.cleo');
    if (existsSync(cleo)) {
      return existsSync(join(cleo, 'goals')) || existsSync(join(cleo, 'goal-store.json'))
        ? dir
        : null;
    }
    if (existsSync(join(dir, '.git'))) return null;
  }
  return null;
}

/** Start the copy of a goal the owner set with `/goal`, when this session recorded one (T16589). */
async function notedHarnessGoal(
  input: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  const payload: HookJsonValue = JSON.parse(input);
  if (!isRecord(payload) || typeof payload.transcript_path !== 'string') return false;
  if (!existsSync(payload.transcript_path)) return false;
  const root = [...stopDirectories(input, env)].find((dir) => existsSync(join(dir, '.cleo')));
  if (!root) return false;
  const { noteSession } = await import('@cleocode/core/goal/harness-goal.js');
  if (!noteSession(realpathSync(root), payload.transcript_path)) return false;
  const { startGoalCopy } = await import('@cleocode/core/goal/copy-stamp.js');
  return startGoalCopy(root);
}

/**
 * Whether {@link goalWorkspaceRoot} finds a goal store for this Stop.
 *
 * @param input - The Stop JSON.
 * @param env - Environment.
 * @returns True when a goal workspace exists.
 */
export function hasGoalWorkspace(
  input: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return goalWorkspaceRoot(input, env) !== null;
}

/**
 * Whether the Stop runs inside a CLEO project: a `.cleo/` at or above its
 * directory, below the home directory (whose `.cleo/` is CLEO's global home).
 * Codex runs CLEO's Stop hook from its user-global hooks.json in every
 * directory (T14999); outside a CLEO project the dispatcher does nothing.
 *
 * @param input - The Stop JSON.
 * @param env - Environment.
 * @returns True inside a CLEO project.
 */
export function stopInsideCleoProject(
  input: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  for (const dir of stopDirectories(input, env)) {
    if (existsSync(join(dir, '.cleo'))) return true;
  }
  return false;
}

/**
 * Run a tick through the shell (the command is the project's own
 * configuration) in its own process group. Allow cleanup on SIGTERM, then
 * kill the group even if its shell exited before the checks it started.
 *
 * @param command - The tick command line.
 * @param input - The Stop JSON for its stdin.
 * @param timeoutMs - Deadline.
 * @param provider - The harness whose Stop this is, passed to the tick as
 *   {@link GOAL_TICK_PROVIDER_ENV}; the rest of the environment is inherited.
 * @param cwd - Directory the tick runs in. @defaultValue this process's
 * @returns What the tick did.
 */
export function runTickKillable(
  command: string,
  input: string,
  timeoutMs: number,
  provider?: StopDispatchProvider,
  cwd?: string,
): Promise<TickRun> {
  return new Promise<TickRun>((done, reject) => {
    let stdout = '';
    let timedOut = false;
    const deadline = Date.now() + timeoutMs;
    const child = spawn(command, {
      shell: true,
      cwd,
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
        ...(provider === undefined ? {} : { [GOAL_TICK_PROVIDER_ENV]: provider }),
        CLEO_GOAL_TICK_DEADLINE_MS: String(deadline),
      },
    });
    const started = child.pid !== undefined;
    const signal = (sig: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) killProcessGroup(child.pid, sig);
      } catch {
        // Still bound the Stop even if the group cannot be signalled.
      }
    };
    const timer = setTimeout(
      () => {
        timedOut = true;
        signal('SIGTERM');
        setTimeout(() => {
          signal('SIGKILL');
          // A grandchild that escaped the group may still hold stdout.
          child.stdout.destroy();
          child.unref();
          done({ started, status: null, stdout: '' });
        }, TICK_KILL_GRACE_MS);
      },
      Math.max(1, deadline - Date.now()),
    );
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_TICK_OUTPUT_BYTES) stdout += chunk;
    });
    child.on('close', (code, signal) => {
      if (timedOut) return;
      clearTimeout(timer);
      done({ started, status: code, stdout, ...(signal ? { signal } : {}) });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.stdin.on('error', () => {}); // a tick that never reads stdin
    child.stdin.end(input);
  });
}
