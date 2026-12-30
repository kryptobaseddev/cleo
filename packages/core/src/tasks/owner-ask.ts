/**
 * `cleo ask` / `cleo ask answer` — park a task on an owner question, continue
 * with other work, and resume when the owner answers (T14302).
 *
 * - {@link askOwner} stores the question as a proposed D-record (the
 *   `hitl.request` shape: question, 2-4 options with what each does, the
 *   recommended one), then blocks the task with the `owner-decision` label.
 *   `cleo next` only picks `pending` tasks, so the asker takes the next task
 *   instead of stopping.
 * - {@link answerOwner} stores the owner's choice as an accepted D-record that
 *   supersedes the question (`decidedBy: owner`) and returns the task to
 *   `pending`. The label is the only authority for the park: a task whose label
 *   was removed by hand is refused rather than silently unblocked.
 *
 * - {@link decideRoutine} (`cleo ask --decide`, T16550) records a choice an agent
 *   makes itself, in the same question shape. It parks nothing, asks nobody and is
 *   stored as `decidedBy: agent`; no code path turns it into an owner answer.
 *
 * Who may answer (D11232): an owner-marked session answers directly. An agent
 * that put the question to the owner through its ask tool relays the answer
 * with `via: 'ask-tool'`; an agent acting on a signed mbx OWNER message relays
 * it with `via: 'mbx-owner'` and the message id. Both are audited with the
 * relaying session and agent. A relay from the session that asked is refused
 * only when that session has no ask tool: it cannot have asked the owner.
 *
 * @task T14302
 */

import { hash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { ResumeLeadView } from '@cleocode/contracts/resume.js';
import { z } from 'zod';
import { CleoError } from '../errors.js';
import { toIsoUtc } from '../memory/brain-dates.js';
import { memoryEligibilityClause } from '../memory/eligibility.js';
import type { MbxRunner } from '../orchestrate/agentmbx.js';
import { getBrainAccessor } from '../store/memory-accessor.js';
import type { BrainDecisionRow } from '../store/schema/memory-schema.js';
import { subtreeWithClause } from './hierarchy.js';

/** Label that parks a task on an open owner question. */
export const OWNER_DECISION_LABEL = 'owner-decision';

/** Exact task block linking a parked task to its current owner question. */
function ownerDecisionBlock(decisionId: string): string {
  return `owner decision ${decisionId}`;
}

/** `contextPhase` of a stored owner question. */
export const OWNER_QUESTION_PHASE = 'owner-question';

/** `contextPhase` of a stored owner answer. */
export const OWNER_ANSWER_PHASE = 'owner-answer';

/** `contextPhase` of a routine choice an agent made itself (T16550). */
export const AGENT_DECISION_PHASE = 'agent-decision';

/** Separator between an option's label and its description in `alternatives`. */
const OPTION_SEPARATOR = ' — ';

/** One selectable option of an owner question. */
export interface OwnerQuestionOption {
  /** Short label the owner selects. */
  readonly label: string;
  /** What happens if chosen, and its trade-off. */
  readonly description: string;
}

/** The `hitl.request` shape: a question, 2-4 options and the recommended one. */
export interface OwnerQuestionRequest {
  /** The question, as the owner will read it. */
  readonly question: string;
  /** 2-4 options, recommended first. */
  readonly options: readonly OwnerQuestionOption[];
  /** Label of the recommended option. */
  readonly recommended: string;
}

/** How an answer reached CLEO when the answering session is not the owner's. */
export type OwnerAnswerVia = 'ask-tool' | 'mbx-owner';

/** Input to {@link answerOwner}. */
export interface OwnerAnswerInput {
  /** The question's D-record id. */
  readonly decisionId: string;
  /** Label of the chosen option. */
  readonly option: string;
  /** Optional owner note kept with the answer. */
  readonly note?: string;
  /** Relay channel; omitted when the answering session is owner-marked. */
  readonly via?: OwnerAnswerVia;
  /** Signed mbx message id; required with `via: 'mbx-owner'`. */
  readonly source?: string;
}

/** An open owner question, as `cleo briefing` lists it. */
export interface OpenOwnerQuestion {
  /** The question's D-record id. */
  readonly decisionId: string;
  /** The parked task. */
  readonly taskId: string | null;
  /** The question text. */
  readonly question: string;
  /** Option labels, as asked. */
  readonly options: string[];
  /** When it was asked. */
  readonly askedAt: string;
}

/** An answered owner question, as `cleo briefing` lists it. */
export interface AnsweredOwnerQuestion {
  /** The answer's D-record id. */
  readonly decisionId: string;
  /** The task associated with the question, even if its block has since changed. */
  readonly taskId: string | null;
  /** The answer, as stored. */
  readonly answer: string;
  /** When it was answered. */
  readonly answeredAt: string;
}

/** Result of {@link askOwner}. */
export interface AskOwnerResult {
  /** The question's D-record id. */
  readonly decisionId: string;
  /** The parked task. */
  readonly taskId: string;
  /** What the asker does next. */
  readonly next: string;
}

/** Input to {@link decideRoutine}. */
export interface RoutineDecisionInput extends Omit<OwnerQuestionRequest, 'recommended'> {
  /** Label of the chosen option. */
  readonly option: string;
  /** Why this option. */
  readonly reason: string;
}

/** Result of {@link decideRoutine}. */
export interface RoutineDecisionResult {
  /** The D-record id. */
  readonly decisionId: string;
  /** The task it is about. */
  readonly taskId: string;
  /** The chosen option's label. */
  readonly option: string;
  /** Always an agent: the owner answers with {@link answerOwner}. */
  readonly decidedBy: 'agent';
  /** The earlier agent decision on the same question that this one replaces. */
  readonly replaces?: string;
}

/** Result of {@link answerOwner}. */
export interface AnswerOwnerResult {
  /** The answer's D-record id. */
  readonly decisionId: string;
  /** The question it answers. */
  readonly questionId: string;
  /** The resumed task, or `null` when the answer did not release a block. */
  readonly taskId: string | null;
  /** The answer was recorded but a different or unidentified hold remains. */
  readonly stillBlocked?: { taskId: string; blockedBy: string | null; afterOwnerClearance: string };
  /** The chosen option's label. */
  readonly option: string;
  /** Who the answer is attributed to and how it arrived. */
  readonly answeredBy: {
    readonly via: OwnerAnswerVia | 'owner-session';
    readonly session: string | null;
  };
}

/** Result of {@link showOwnerQuestion} (`cleo ask show`, T15597). */
export interface ShowOwnerQuestionResult {
  /** The question's D-record id. */
  readonly id: string;
  /** The task it parked, or null when it parked none. */
  readonly task: string | null;
  /** The question text. */
  readonly question: string;
  /** The options, as asked. */
  readonly options: readonly OwnerQuestionOption[];
  /** The chosen option and the owner's note; null while the question is open. */
  readonly answer: { readonly option: string; readonly note: string | null } | null;
  /**
   * Who the answer is attributed to; null while open, and null when the stored
   * answer does not say exactly how it arrived.
   */
  readonly answeredBy: 'owner' | 'agent' | null;
  /** Relay channel; null when an owner-marked session answered directly. */
  readonly via: OwnerAnswerVia | null;
  /** The `--source` of the relay (a signed mbx message id), or null. */
  readonly source: string | null;
  /** ISO 8601 time of the answer, or null while open. */
  readonly answeredAt: string | null;
  /** CLEO session that recorded the answer; null while open or recorded before T15597. */
  readonly sessionId: string | null;
  /** When and why the question was withdrawn unanswered (T16299); absent otherwise. */
  readonly withdrawn?: string;
}

/** An open question machine maintenance asked, as stored. */
export interface OpenSubjectQuestion {
  /** The question's D-record id. */
  readonly decisionId: string;
  /** ISO time it was asked. */
  readonly askedAt: string;
  /** The question text, as asked. */
  readonly question: string;
}

/** Process env shape read for the caller's session and harness. */
type Env = Readonly<Record<string, string | undefined>>;

/** Prefix of the sentence {@link withdrawOwnerQuestion} adds to a question's rationale. */
const WITHDRAWN = 'Withdrawn ';

/** Rationale sentence marking a question asked with {@link askOwnerUnparked}: it parks no task. */
const UNPARKED_MARK = 'Parks no task.';

/** Prefix of the relay line that ends an answer's rationale. */
const ANSWERED_VIA = 'Answered via ';

/** Prefix of the asking-session line in a question's rationale. */
const ASKED_BY = 'Asked by session ';

/**
 * Validate a `hitl.request`-shaped question.
 *
 * @param request - The question to validate.
 * @throws CleoError(VALIDATION_ERROR) naming the first problem.
 */
function validateRequest(request: OwnerQuestionRequest): void {
  const problem = (() => {
    const strings = [request.question, request.recommended].concat(
      request.options.flatMap((o) => [o?.label, o?.description]),
    );
    if (strings.some((v) => typeof v !== 'string')) return 'every field must be a string';
    if (request.question.trim() === '') return 'the question is empty';
    if (request.options.length < 2 || request.options.length > 4)
      return `it has ${request.options.length} options; give 2-4`;
    const labels = request.options.map((o) => o.label.trim());
    if (labels.some((l) => l === '' || l.includes(OPTION_SEPARATOR)))
      return `every option needs a label without "${OPTION_SEPARATOR}"`;
    if (new Set(labels.map((l) => l.toLowerCase())).size !== labels.length)
      return 'option labels repeat';
    if (request.options.some((o) => o.description.trim() === ''))
      return 'every option needs a description of what happens and its trade-off';
    if (!labels.includes(request.recommended.trim()))
      return `recommended "${request.recommended}" is not one of the option labels`;
    return null;
  })();
  if (problem !== null) {
    // @sync-invariant none:input-shape a malformed owner question is refused before anything is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, `Question refused: ${problem}`, {
      fix: 'Pass {"question","options":[{"label","description"}],"recommended"} with 2-4 options.',
    });
  }
}

/**
 * The ask tool of the harness this process runs in, or null (headless).
 *
 * Reads the provider rows of `TERMINAL_KEY_SOURCES`, the single table of
 * per-session harness env keys, and asks CAAMP for that provider's tool.
 *
 * @param env - Process env.
 * @returns The native ask tool's name, or null.
 */
export async function callerAskTool(env: Env = process.env): Promise<string | null> {
  const { TERMINAL_KEY_SOURCES } = await import('../sessions/terminal-identity.js');
  for (const row of TERMINAL_KEY_SOURCES) {
    if (row.kind !== 'provider' || !env[row.envVar]) continue;
    const { getProviderAskTool } = await import('@cleocode/caamp');
    const tool = getProviderAskTool(row.origin);
    if (tool.status === 'native' && tool.toolName) return tool.toolName;
  }
  return null;
}

/**
 * Store an owner question as a proposed D-record (the `hitl.request` shape).
 *
 * @param projectRoot - Project root.
 * @param subject - What the question is about, shown in its text (a task id, or e.g. `gc`).
 * @param taskId - The task the question parks, or `null` when it parks none.
 * @param request - The validated question.
 * @param env - Process env (session binding, agent id).
 * @returns The stored row.
 */
async function storeOwnerQuestion(
  projectRoot: string,
  subject: string,
  taskId: string | null,
  request: OwnerQuestionRequest,
  env: Env,
): Promise<BrainDecisionRow> {
  const { resolveBoundSessionId } = await import('../store/session-store.js');
  const session = await resolveBoundSessionId(projectRoot, env);
  const agent = env['CLEO_AGENT_ID'] ?? null;
  const askedAt = new Date().toISOString();
  const question = request.question.trim();
  const { storeDecision } = await import('../memory/decisions.js');
  const stored = await storeDecision(projectRoot, {
    type: 'process',
    // The timestamp keeps a re-asked question a new row, not an update of the old one.
    decision: `Owner question on ${subject} (${askedAt}): ${question}`,
    rationale: [
      `Recommended: ${request.recommended.trim()}.`,
      `${ASKED_BY}${session ?? 'none'}${agent ? ` (agent ${agent})` : ''}.`,
      ...(taskId === null ? [UNPARKED_MARK] : []),
    ].join(' '),
    confidence: 'medium',
    outcome: 'pending',
    alternatives: request.options.map(
      (o) => `${o.label.trim()}${OPTION_SEPARATOR}${o.description.trim()}`,
    ),
    ...(taskId !== null ? { contextTaskId: taskId } : {}),
    contextPhase: OWNER_QUESTION_PHASE,
    confirmationState: 'proposed',
    decidedBy: 'agent',
    env,
  });
  return stored;
}

/**
 * Put a question to the owner that parks no task (T15069): machine
 * maintenance such as scheduled GC asks here. It is listed by `cleo briefing`
 * with the task-parking questions and answered the same way
 * (`cleo ask answer <decisionId> --option <label>`); the caller reads the
 * answer back with {@link ownerAnswerOption}.
 *
 * @param projectRoot - Project root whose decision store holds the question.
 * @param subject - One word naming what asks (shown in the question text).
 * @param request - The question, its options and the recommended one.
 * @param env - Process env (session binding, agent id).
 * @returns The question's D-record id.
 */
export async function askOwnerUnparked(
  projectRoot: string,
  subject: string,
  request: OwnerQuestionRequest,
  env: Env = process.env,
): Promise<{ readonly decisionId: string }> {
  validateRequest(request);
  const stored = await storeOwnerQuestion(projectRoot, subject, null, request, env);
  return { decisionId: stored.id };
}

/**
 * The open questions one maintenance subject asked with {@link askOwnerUnparked}, as stored.
 *
 * @param projectRoot - Project root.
 * @param subject - The subject given when asking, e.g. `gc`.
 * @returns Each question without a recheck.
 */
export async function openQuestionsOn(
  projectRoot: string,
  subject: string,
): Promise<OpenSubjectQuestion[]> {
  return (await openQuestions(projectRoot)).flatMap((r) => {
    const asked = askedOn(r);
    return asked?.subject === subject ? [asked] : [];
  });
}

/**
 * Close an unanswered maintenance question that no longer needs an answer (T16299).
 * The record stays, with the reason in its rationale. A question that parks a task,
 * or that is already closed, is left alone, and an answer that lands meanwhile
 * keeps its link and is still read by {@link ownerAnswerOption}.
 *
 * @param projectRoot - Project root.
 * @param decisionId - The question's D-record id.
 * @param reason - Why it needs no answer.
 */
export async function withdrawOwnerQuestion(
  projectRoot: string,
  decisionId: string,
  reason: string,
): Promise<void> {
  const brain = await getBrainAccessor(projectRoot);
  const asked = await brain.getDecision(decisionId);
  if (
    asked?.contextPhase !== OWNER_QUESTION_PHASE ||
    asked.confirmationState !== 'proposed' ||
    !asked.rationale.includes(UNPARKED_MARK)
  )
    return;
  await brain.updateDecision(decisionId, {
    confirmationState: 'superseded',
    rationale: `${asked.rationale} ${WITHDRAWN}${new Date().toISOString()}: ${reason}.`,
  });
}

const emptyAskToolInput = z.object({ questions: z.tuple([]).optional() }).nullish();
const nativeQuestions = z.object({
  questions: z
    .array(
      z.object({
        question: z.string(),
        options: z.array(z.object({ label: z.string(), description: z.string() })),
      }),
    )
    .min(1)
    .max(4),
});

async function askToolContext(cwd: string, env: Env, callId?: string) {
  const { getProjectRoot } = await import('../paths.js');
  let root: string;
  try {
    root = getProjectRoot(cwd);
  } catch (error) {
    if (
      error instanceof CleoError &&
      (error.code === ExitCode.NOT_FOUND || error.code === ExitCode.CONFIG_ERROR)
    )
      return null;
    throw error;
  }
  const { resolveBoundSession, isChildSession } = await import('../store/session-store.js');
  const session = (await resolveBoundSession(root, env, { readOnly: true }))?.session;
  if (
    (session && isChildSession(session) && env.CLEO_AGENT_ROLE !== 'lead') ||
    env.CLEO_AGENT_ROLE === 'worker' ||
    env.CLEO_AGENT_ROLE === 'subagent'
  ) {
    // @sync-invariant none:local-only only a main session may put a question to the owner
    throw new CleoError(ExitCode.AUTONOMOUS_BOUNDARY, 'Subagents must relay owner questions');
  }
  if (
    !session ||
    session.status !== 'active' ||
    !env.CLAUDE_CODE_SESSION_ID ||
    (env.CLEO_SESSION_ID && env.CLEO_SESSION_ID !== session.id)
  )
    return null;
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  // A cold brain bind can require its own schema lease before BEGIN IMMEDIATE.
  if (callId) await getBrainAccessor(root);
  // Claude asks serially. A new call or resumed session invalidates the old callback.
  const key =
    'owner_ask:' + hash('sha256', JSON.stringify([session.id, env.CLAUDE_CODE_SESSION_ID]));
  const call = hash('sha256', JSON.stringify([session.resumeCount ?? 0, callId]));
  return { root, key, call, sessionId: session.id, accessor: await getTaskAccessor(root) };
}

function matchesQuestion(row: BrainDecisionRow, sessionId: string, request: OwnerQuestionRequest) {
  return (
    row.recorderSessionId === sessionId &&
    row.contextPhase === OWNER_QUESTION_PHASE &&
    row.confirmationState === 'proposed' &&
    questionText(row) === request.question &&
    isDeepStrictEqual(parseOptions(row), request.options)
  );
}

function askToolRequests({ questions }: z.infer<typeof nativeQuestions>) {
  return questions.map(({ question, options }) => ({
    question: question.trim(),
    options: options.map(({ label, description }) => ({
      label: label.trim(),
      description: description.trim(),
    })),
    recommended: options[0]?.label.trim() ?? '',
  }));
}

/**
 * Save the ordered decision IDs with the native call before display.
 * @param cwd - Project directory.
 * @param env - Native and CLEO session bindings.
 * @param callId - Provider tool invocation ID.
 * @param input - The question tool input.
 * @returns True for a park, 'empty' for a lifecycle event without questions, false if unbound.
 * @remarks The transaction reuses only exact pending questions from the same session.
 * @example
 * ```ts
 * await parkAskToolQuestions(cwd, process.env, event.tool_use_id, event.tool_input);
 * ```
 */
export async function parkAskToolQuestions(cwd: string, env: Env, callId: string, input: unknown) {
  if (emptyAskToolInput.safeParse(input).success) {
    // Even a lifecycle-only call supersedes the previous dialog's callback.
    await finishAskToolQuestions(cwd, env);
    return 'empty' as const;
  }
  const context = await askToolContext(cwd, env, callId);
  if (!context) return false;
  const { root, sessionId, accessor, key, call } = context;
  const dialog = nativeQuestions.parse(input);
  const requests = askToolRequests(dialog);
  for (const request of requests) validateRequest(request);
  // Tasks and decisions share the project connection. BEGIN IMMEDIATE covers lookup and insert.
  await accessor.transaction(async (tx) => {
    const pending = await openQuestions(root);
    const ids: string[] = [];
    for (const request of requests) {
      const matches = pending.filter((row) => matchesQuestion(row, sessionId, request));
      if (matches.length > 1) {
        // @sync-invariant none:input-shape identical task parks cannot be disambiguated by a native call
        throw new CleoError(ExitCode.VALIDATION_ERROR, 'Ambiguous owner question');
      }
      const row = matches[0] ?? (await storeOwnerQuestion(root, 'ask-tool', null, request, env));
      if (!matches.length) pending.push(row);
      ids.push(row.id);
    }
    await tx.setMetaValue(key, { call, ids, dialog: hash('sha256', JSON.stringify(dialog)) });
  });
  return true;
}

/**
 * Consume only the current call. Cancellation or an unrecognized answer leaves
 * the decision proposed. Never store the response, annotations or free text.
 * @param cwd - Project directory.
 * @param env - Native and CLEO session bindings.
 * @param callId - Provider invocation ID, omitted on an interrupt or turn boundary.
 * @param input - The original question tool input.
 * @param response - The structured return value, omitted on cancellation.
 * @returns True when every question received an exact answer.
 * @remarks Only a matching call can close the original decision through the ask-tool relay.
 * @example
 * ```ts
 * await finishAskToolQuestions(cwd, process.env, event.tool_use_id, event.tool_input, event.tool_response);
 * ```
 */
export async function finishAskToolQuestions(
  cwd: string,
  env: Env,
  callId?: string,
  input?: unknown,
  response?: unknown,
) {
  const context = await askToolContext(cwd, env, callId);
  if (!context) return false;
  const { root, sessionId, accessor, key, call } = context;
  // Ordinary Stop events should never acquire a write lock.
  if (!callId && !(await accessor.getMetaValue(key))) return false;
  return accessor.transaction(async (tx) => {
    const saved = z
      .object({ call: z.string(), ids: z.array(z.string()), dialog: z.string() })
      .safeParse(await accessor.getMetaValue(key));
    if (!saved.success || (callId && saved.data.call !== call)) return false;
    await tx.setMetaValue(key, null);
    if (!callId || !response) return false;
    const result = z.object({ answers: z.record(z.string(), z.string()) }).safeParse(response);
    const posted = nativeQuestions.safeParse(input);
    if (
      !result.success ||
      !posted.success ||
      hash('sha256', JSON.stringify(posted.data)) !== saved.data.dialog
    )
      return false;
    if (typeof response === 'object' && 'questions' in response) {
      const echoed = nativeQuestions.safeParse(response);
      if (!echoed.success || !isDeepStrictEqual(echoed.data, posted.data)) return false;
    }
    const { ids } = saved.data;
    const requests = askToolRequests(posted.data);
    if (
      ids.length !== requests.length ||
      new Set(requests.map((r) => r.question)).size !== ids.length
    )
      return false;
    const brain = await getBrainAccessor(root);
    let complete = true;
    for (const [index, request] of requests.entries()) {
      const decisionId = ids[index]!;
      const asked = await brain.getDecision(decisionId);
      const option = result.data.answers[posted.data.questions[index]!.question];
      if (
        !asked ||
        !matchesQuestion(asked, sessionId, request) ||
        !option ||
        !request.options.some((o) => o.label === option)
      ) {
        complete = false;
        continue;
      }
      await answerOwner(root, { decisionId, option, via: 'ask-tool' }, env);
    }
    return complete;
  });
}

/**
 * The option label the owner chose for a question, or `null` while it is
 * still open (or the id is not an answered owner question).
 *
 * @param projectRoot - Project root.
 * @param decisionId - The question's D-record id.
 * @returns The chosen label, or `null`.
 */
export async function ownerAnswerOption(
  projectRoot: string,
  decisionId: string,
): Promise<string | null> {
  const brain = await getBrainAccessor(projectRoot);
  const asked = await brain.getDecision(decisionId);
  if (asked === null || asked.contextPhase !== OWNER_QUESTION_PHASE || !asked.supersededBy) {
    return null;
  }
  const answer = await brain.getDecision(asked.supersededBy);
  if (answer === null || answer.contextPhase !== OWNER_ANSWER_PHASE) return null;
  const label = parseOptions(asked).find((o) =>
    answer.decision.toLowerCase().endsWith(`: ${o.label.toLowerCase()}`),
  );
  return label?.label ?? null;
}

/**
 * Park a task on an owner question (`cleo ask`).
 *
 * @param projectRoot - Project root.
 * @param taskId - The task that cannot continue without the owner.
 * @param request - The question, its options and the recommended one.
 * @param env - Process env (session binding, agent id).
 * @returns The question's D-record id and what to do next.
 */
export async function askOwner(
  projectRoot: string,
  taskId: string,
  request: OwnerQuestionRequest,
  env: Env = process.env,
): Promise<AskOwnerResult> {
  validateRequest(request);
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const task = await (await getTaskAccessor(projectRoot)).loadSingleTask(taskId);
  if (task === null || task.status === 'done' || task.status === 'cancelled') {
    // @sync-invariant none:input-shape a missing or finished task is refused before the question is stored
    throw new CleoError(
      ExitCode.NOT_FOUND,
      `Task ${taskId} ${task === null ? 'not found' : `is ${task.status}`}; only open work can wait on the owner`,
    );
  }
  const stored = await storeOwnerQuestion(projectRoot, taskId, taskId, request, env);
  const { updateTask } = await import('./update.js');
  // A task that is blocked already stays so: by an earlier question, which this one follows, or
  // by something else, whose reason an answer of the owner must not clear.
  const blocked = task.status === 'blocked';
  const other = blocked && task.blockedBy && !task.blockedBy.startsWith(ownerDecisionBlock(''));
  await updateTask(
    {
      taskId,
      ...(!blocked && { status: 'blocked' }),
      addLabels: [OWNER_DECISION_LABEL],
      ...(!other && { blockedBy: ownerDecisionBlock(stored.id) }),
    },
    projectRoot,
  );
  return {
    decisionId: stored.id,
    taskId,
    next: `${taskId} is parked until the owner answers ${stored.id}; run \`cleo next\` and continue with other work.`,
  };
}

/**
 * Record a routine choice an agent made itself (`cleo ask <taskId> --decide`, T16550).
 *
 * The task is not parked. A different choice on the same question of the same task
 * replaces the earlier one; the same choice again only updates its reason.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task the choice is about.
 * @param input - The question, its options, the choice and the reason.
 * @param env - Process env (session binding, agent id).
 * @returns The D-record id.
 */
export async function decideRoutine(
  projectRoot: string,
  taskId: string,
  input: RoutineDecisionInput,
  env: Env = process.env,
): Promise<RoutineDecisionResult> {
  const option = input.option.trim().toLowerCase();
  const chosen = input.options.find((o) => String(o?.label).trim().toLowerCase() === option);
  if (chosen === undefined || input.reason.trim() === '') {
    // @sync-invariant none:input-shape a choice without a listed option or a reason is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      chosen === undefined
        ? `"${input.option}" is not one of the options`
        : 'A decision needs the reason for it',
      { fix: 'Pass --decide "<label of one option>" and --reason "<why this one>".' },
    );
  }
  validateRequest({ ...input, recommended: chosen.label });
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  if ((await (await getTaskAccessor(projectRoot)).loadSingleTask(taskId)) === null) {
    // @sync-invariant none:input-shape a missing task is refused before the decision is stored
    throw new CleoError(ExitCode.NOT_FOUND, `Task ${taskId} not found`);
  }
  const label = chosen.label.trim();
  // The choice comes before the question, so a shortened line still shows it.
  const asked = `. Question: ${input.question.trim()}`;
  const decision = `Agent decision on ${taskId}: ${label}${asked}`;
  const earlier = (
    await (
      await getBrainAccessor(projectRoot)
    ).findDecisions({
      contextTaskId: taskId,
      confirmationState: 'accepted',
    })
  ).find(
    (r) =>
      r.contextPhase === AGENT_DECISION_PHASE &&
      r.decision.endsWith(asked) &&
      r.decision.toLowerCase() !== decision.toLowerCase(),
  );
  const { storeDecision } = await import('../memory/decisions.js');
  const stored = await storeDecision(projectRoot, {
    type: 'process',
    decision,
    rationale: input.reason,
    confidence: 'medium',
    alternatives: input.options.map(
      (o) => `${o.label.trim()}${OPTION_SEPARATOR}${o.description.trim()}`,
    ),
    contextTaskId: taskId,
    contextPhase: AGENT_DECISION_PHASE,
    confirmationState: 'accepted',
    decidedBy: 'agent',
    ...(earlier && { supersedes: earlier.id }),
    env,
  });
  return {
    decisionId: stored.id,
    taskId,
    option: label,
    decidedBy: 'agent',
    ...(earlier && { replaces: earlier.id }),
  };
}

/**
 * Record the owner's answer and resume the parked task (`cleo ask answer`).
 *
 * @param projectRoot - Project root.
 * @param input - The question id, the chosen option and how the answer arrived.
 * @param env - Process env (session binding, agent id, harness).
 * @returns The answer's D-record id and the resumed task.
 */
export async function answerOwner(
  projectRoot: string,
  input: OwnerAnswerInput,
  env: Env = process.env,
  /** Runs `agentmbx`; tests inject it. */
  mbxRunner?: MbxRunner,
): Promise<AnswerOwnerResult> {
  const brain = await getBrainAccessor(projectRoot);
  const asked = await brain.getDecision(input.decisionId);
  if (asked === null || asked.contextPhase !== OWNER_QUESTION_PHASE) {
    // @sync-invariant none:input-shape an id that is not an owner question is refused before anything is written
    throw new CleoError(ExitCode.NOT_FOUND, `${input.decisionId} is not an owner question`, {
      fix: 'Run `cleo briefing`; its openQuestions list the ids to answer.',
    });
  }
  if (asked.confirmationState !== 'proposed') {
    // @sync-invariant none:input-shape an already answered question is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `${input.decisionId} is already ${asked.confirmationState}${asked.supersededBy ? ` by ${asked.supersededBy}` : ''}`,
    );
  }
  const options = parseOptions(asked);
  const chosen = options.find((o) => o.label.toLowerCase() === input.option.trim().toLowerCase());
  if (chosen === undefined) {
    // @sync-invariant none:input-shape an option the question did not offer is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `"${input.option}" is not an option of ${input.decisionId}`,
      {
        fix: `Choose one of: ${options.map((o) => o.label).join(', ')}.`,
      },
    );
  }
  // Only a question asked with askOwnerUnparked (machine maintenance, T15069)
  // parks no task; a task question that lost its task id is still refused.
  const taskId = asked.contextTaskId ?? null;
  if (taskId === null && !asked.rationale.includes(UNPARKED_MARK)) {
    // @sync-invariant none:input-shape a question whose task is gone is refused before anything is written
    throw new CleoError(ExitCode.NOT_FOUND, `${input.decisionId} names no task to resume`);
  }

  const { resolveBoundSessionId, getSessionOwnerAuth } = await import('../store/session-store.js');
  const session = await resolveBoundSessionId(projectRoot, env);
  const agent = env['CLEO_AGENT_ID'] ?? null;
  await assertMayAnswer(
    projectRoot,
    input,
    asked,
    session,
    env,
    getSessionOwnerAuth,
    mbxRunner ?? (await import('../orchestrate/agentmbx.js')).runAgentMbx,
  );

  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const task =
    taskId === null ? null : await (await getTaskAccessor(projectRoot)).loadSingleTask(taskId);
  if (taskId !== null && task === null) {
    // @sync-invariant none:input-shape a question whose task is gone is refused before anything is written
    throw new CleoError(ExitCode.NOT_FOUND, `Task ${taskId} of ${input.decisionId} not found`);
  }
  if (task !== null && !(task.labels ?? []).some((l) => l.toLowerCase() === OWNER_DECISION_LABEL)) {
    // @sync-invariant none:input-shape a park whose label was removed by hand is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `${taskId} no longer carries the ${OWNER_DECISION_LABEL} label, so it is not parked on ${input.decisionId}`,
      {
        fix: `Check \`cleo show ${taskId}\`; ask again with \`cleo ask ${taskId}\` if the question is still open.`,
      },
    );
  }

  const via = input.via ?? 'owner-session';
  // Read back by parseAnswerProvenance: change both together.
  const relay = [
    `${ANSWERED_VIA}${via}`,
    input.source ? ` (source ${input.source})` : '',
    `, recorded by session ${session ?? 'none'}${agent ? ` (agent ${agent})` : ''}.`,
  ].join('');
  const { storeDecision } = await import('../memory/decisions.js');
  const stored = await storeDecision(projectRoot, {
    type: asked.type,
    decision: `Owner answer to ${asked.id} on ${taskId ?? 'no task'}: ${chosen.label}`,
    rationale: [`${chosen.label}: ${chosen.description}.`, input.note?.trim(), relay]
      .filter((part) => part)
      .join(' '),
    confidence: 'high',
    outcome: 'success',
    ...(taskId !== null ? { contextTaskId: taskId } : {}),
    contextPhase: OWNER_ANSWER_PHASE,
    supersedes: asked.id,
    confirmationState: 'accepted',
    decidedBy: 'owner',
    env,
  });
  // storeDecision records the supersedes link but leaves the question as it was;
  // close it here so it stops listing as open and cannot be answered twice.
  await brain.updateDecision(asked.id, {
    confirmationState: 'superseded',
    supersededBy: stored.id,
  });
  let resumed: string | null = null;
  let stillBlocked: AnswerOwnerResult['stillBlocked'];
  if (taskId !== null) {
    // A late answer still belongs in history. Only its own block can be released.
    const { getTaskAccessor } = await import('../store/data-accessor.js');
    const accessor = await getTaskAccessor(projectRoot);
    let task = await accessor.loadSingleTask(taskId);
    if (task?.status === 'blocked' && task.blockedBy === ownerDecisionBlock(asked.id)) {
      const { updateTask } = await import('./update.js');
      // Another open question on the task takes the block over (T16696).
      const other = (await openQuestions(projectRoot)).find((q) => q.contextTaskId === taskId);
      await updateTask(
        {
          taskId,
          expectedUpdatedAt: task.updatedAt ?? undefined,
          ...(other
            ? { blockedBy: ownerDecisionBlock(other.id) }
            : {
                status: 'pending' as const,
                removeLabels: [OWNER_DECISION_LABEL],
                clearBlockedBy: true,
              }),
        },
        projectRoot,
      );
      if (other) task = await accessor.loadSingleTask(taskId);
      else resumed = taskId;
    }
    if (resumed === null && task?.status === 'blocked') {
      stillBlocked = {
        taskId,
        blockedBy: task.blockedBy ?? null,
        afterOwnerClearance:
          `cleo update ${taskId} --status pending --clear-blocked-by --remove-labels ${OWNER_DECISION_LABEL}` +
          (task.updatedAt ? ` --if-match ${task.updatedAt}` : ''),
      };
    }
  }
  return {
    decisionId: stored.id,
    questionId: asked.id,
    taskId: resumed,
    ...(stillBlocked && { stillBlocked }),
    option: chosen.label,
    answeredBy: { via, session },
  };
}

/** Message ids are opaque tokens; anything else is never passed to `agentmbx`. */
const MBX_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/;

/**
 * Refuse an mbx relay whose source is not a message AgentMBX shows as owner-signed (D11232).
 *
 * Reads `agentmbx read <id>` as the calling session and looks only at the header
 * lines before the content boundary (a sender cannot forge those, T196), so a body
 * that says "authority: OWNER" proves nothing. Anything unreadable is refused.
 *
 * @param source - The mbx message id given as `--source`.
 * @param run - Runs `agentmbx`.
 */
async function assertSignedOwnerMessage(source: string, run: MbxRunner): Promise<void> {
  const refuse = (why: string): CleoError =>
    // @sync-invariant none:local-only an unverifiable mbx relay is refused before anything is written
    new CleoError(ExitCode.AUTONOMOUS_BOUNDARY, `--via mbx-owner: ${why}`, {
      fix: 'Relay only a message whose mbx header shows `authority: OWNER`, or leave the task parked for an owner-marked session.',
    });
  if (!MBX_ID.test(source))
    // @sync-invariant none:local-only an unverifiable mbx relay is refused before anything is written
    throw refuse(`--source ${JSON.stringify(source)} is not an mbx message id`);
  const r = await run(['read', source]);
  if (r.missing)
    // @sync-invariant none:local-only an unverifiable mbx relay is refused before anything is written
    throw refuse('agentmbx is not installed, so the source message cannot be verified');
  if (r.exitCode !== 0)
    // @sync-invariant none:local-only an unverifiable mbx relay is refused before anything is written
    throw refuse(
      `message ${source} could not be read (${(r.stderr.trim() || r.stdout.trim()).split('\n')[0] || 'exit ' + r.exitCode})`,
    );
  const lines = r.stdout.split('\n');
  const end = lines.findIndex((l) => l.startsWith('--- message content '));
  const header = end < 0 ? [] : lines.slice(0, end);
  const idLine = header.find((l) => l.startsWith('id: '));
  // @sync-invariant none:local-only an unverifiable mbx relay is refused before anything is written
  if (idLine?.split(/\s+/)[1] !== source) throw refuse(`agentmbx did not return message ${source}`);
  const trust = header.find((l) => l.startsWith('trust: '));
  if (trust === undefined || !/\bauthority: OWNER\b/.test(trust) || /authority: none/.test(trust))
    // @sync-invariant none:local-only an unverifiable mbx relay is refused before anything is written
    throw refuse(
      `message ${source} is not signed by the owner (its header shows no authority: OWNER)`,
    );
}

/**
 * Refuse an answer the caller may not record (D11232).
 *
 * @param projectRoot - Project root.
 * @param input - The answer being recorded.
 * @param asked - The question's D-record.
 * @param session - The answering session, or null when unbound.
 * @param env - Process env (harness detection).
 * @param getOwnerAuth - Reads a session's owner mark.
 */
async function assertMayAnswer(
  projectRoot: string,
  input: OwnerAnswerInput,
  asked: BrainDecisionRow,
  session: string | null,
  env: Env,
  getOwnerAuth: (id: string, cwd?: string) => Promise<{ token: string | null } | null>,
  runMbx: MbxRunner,
): Promise<void> {
  if (input.via === undefined) {
    const { isOwnerSessionMark } = await import('../security/owner-override-auth.js');
    const auth = session === null ? null : await getOwnerAuth(session, projectRoot);
    if (isOwnerSessionMark(auth?.token)) return;
    // @sync-invariant none:local-only the owner mark is session-local; nothing is written without it
    throw new CleoError(
      ExitCode.AUTONOMOUS_BOUNDARY,
      'Only an owner-marked session answers without --via',
      {
        fix: `Relay the owner's choice from your ask tool: cleo ask answer ${asked.id} --option "<label>" --via ask-tool`,
      },
    );
  }
  if (session === null) {
    // @sync-invariant none:local-only a relay is attributed to its session; nothing is written unbound
    throw new CleoError(ExitCode.SESSION_UNBOUND, 'A relayed owner answer needs a bound session', {
      fix: 'Bind one with `cleo session start --scope global --name "<what you are doing>"`.',
    });
  }
  if (input.via === 'mbx-owner') {
    if (!input.source?.trim()) {
      // @sync-invariant none:input-shape an mbx relay without its message id is refused before anything is written
      throw new CleoError(ExitCode.VALIDATION_ERROR, '--via mbx-owner needs --source <message id>');
    }
    await assertSignedOwnerMessage(input.source.trim(), runMbx);
  }
  const askedBy = asked.rationale.match(new RegExp(`${ASKED_BY}(\\S+?)[ .]`))?.[1];
  if (askedBy === session && (await callerAskTool(env)) === null) {
    // @sync-invariant none:local-only the asking session's ask tool is local; nothing is written without one
    throw new CleoError(
      ExitCode.AUTONOMOUS_BOUNDARY,
      `This session asked ${asked.id} and has no ask tool, so it cannot have put it to the owner`,
      {
        fix: 'Leave the task parked; the owner answers from an owner-marked session, Studio, or a signed mbx message.',
      },
    );
  }
}

/**
 * The options of a stored question, from its `alternatives`.
 *
 * @param row - The question's D-record.
 * @returns Each option's label and description.
 */
function parseOptions(row: BrainDecisionRow): OwnerQuestionOption[] {
  const raw: unknown = JSON.parse(row.alternativesJson ?? '[]');
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => {
      const at = item.indexOf(OPTION_SEPARATOR);
      return at < 0
        ? { label: item, description: '' }
        : { label: item.slice(0, at), description: item.slice(at + OPTION_SEPARATOR.length) };
    });
}

/** The question as asked, without the subject and time its D-record adds. */
function questionText(row: Pick<BrainDecisionRow, 'decision'>): string {
  return row.decision.replace(/^Owner question on \S+ \([^)]*\): /, '');
}

/** The subject, time and text of a question, from its D-record. */
function askedOn(row: {
  readonly id: string;
  readonly decision: string;
}): (OpenSubjectQuestion & { readonly subject: string }) | null {
  const m = row.decision.match(/^Owner question on (\S+) \(([^)]*)\): ([\s\S]*)$/);
  return m === null
    ? null
    : { decisionId: row.id, subject: m[1]!, askedAt: m[2]!, question: m[3]! };
}

/**
 * What a fresh look adds to an open question before it is shown (T16299).
 *
 * @param projectRoot - Project root.
 * @param row - The question's D-record.
 * @returns Text to append, empty when nothing is checked, or null when nothing it asks about is left.
 */
async function recheckNote(
  projectRoot: string,
  row: { readonly id: string; readonly decision: string },
): Promise<string | null> {
  const asked = askedOn(row);
  if (asked?.subject !== 'gc') return '';
  const { recheckGcQuestion } = await import('../gc/scheduled.js');
  return recheckGcQuestion(projectRoot, asked);
}

/** The option label in an answer's decision text. */
function answerLabel(decision: string): string {
  return decision.replace(/^Owner answer to \S+ on (?:no task|\S+): /, '');
}

/**
 * Read the note and relay line {@link answerOwner} put after the option text.
 *
 * Fails closed: the note, `--source` and agent id are free text, so a rationale
 * that names a relay more than once, or not in the exact stored form, yields
 * null instead of a guess at which one is real.
 *
 * @param rationale - The answer's rationale.
 * @param chosen - The option it chose.
 * @returns How the answer arrived, or null when the text does not say exactly.
 */
function parseAnswerProvenance(
  rationale: string,
  chosen: OwnerQuestionOption,
): { note: string | null; via: OwnerAnswerVia | null; source: string | null } | null {
  const head = `${chosen.label}: ${chosen.description}. `;
  if (!rationale.startsWith(head)) return null;
  const rest = rationale.slice(head.length);
  const at = rest.indexOf(ANSWERED_VIA);
  if (at < 0 || at !== rest.lastIndexOf(ANSWERED_VIA)) return null;
  const relay = rest
    .slice(at + ANSWERED_VIA.length)
    .match(
      /^(owner-session|ask-tool|mbx-owner)(?: \(source ([^()]+)\))?, recorded by session [^\s()]+(?: \(agent [^()]*\))?\.$/,
    );
  if (relay === null) return null;
  const via = relay[1] === 'ask-tool' || relay[1] === 'mbx-owner' ? relay[1] : null;
  const source = relay[2] ?? null;
  if (via === 'mbx-owner' && source === null) return null;
  return { note: rest.slice(0, at).trim() || null, via, source };
}

/**
 * Read an owner question and its answer (`cleo ask show`, T15597).
 *
 * The answer is the accepted D-record the question points to. An answer that
 * was itself replaced no longer counts and reads as unanswered. `answeredBy`
 * is what the row records; a relayed answer is attested only as far as its
 * `via` and `source` are checked by the reader.
 *
 * @param projectRoot - Project root.
 * @param decisionId - The question's D-record id.
 * @returns The question, its options and the answer with its provenance.
 * @throws CleoError(NOT_FOUND) when the id is not an owner question.
 */
export async function showOwnerQuestion(
  projectRoot: string,
  decisionId: string,
): Promise<ShowOwnerQuestionResult> {
  const brain = await getBrainAccessor(projectRoot);
  const asked = await brain.getDecision(decisionId);
  if (asked === null || asked.contextPhase !== OWNER_QUESTION_PHASE) {
    // @sync-invariant none:input-shape a read refuses an id that is not an owner question
    throw new CleoError(ExitCode.NOT_FOUND, `${decisionId} is not an owner question`, {
      fix: `Read any other decision with \`cleo memory decision-get ${decisionId}\`; \`cleo briefing\` lists the open questions.`,
    });
  }
  const options = parseOptions(asked);
  const row = asked.supersededBy ? await brain.getDecision(asked.supersededBy) : null;
  const current =
    row !== null &&
    row.contextPhase === OWNER_ANSWER_PHASE &&
    row.supersedes === asked.id &&
    row.confirmationState === 'accepted' &&
    !row.supersededBy &&
    !row.invalidAt;
  const label = current ? answerLabel(row.decision) : null;
  const chosen = options.find((o) => o.label === label);
  const open = { answer: null, answeredBy: null, via: null, source: null };
  const provenance =
    row !== null && chosen !== undefined ? parseAnswerProvenance(row.rationale, chosen) : null;
  const decidedBy = row?.decidedBy === 'council' ? null : (row?.decidedBy ?? null);
  const note = asked.confirmationState === 'proposed' ? await recheckNote(projectRoot, asked) : '';
  const withdrawnAt = asked.supersededBy ? -1 : asked.rationale.lastIndexOf(WITHDRAWN);
  return {
    id: asked.id,
    task: asked.contextTaskId ?? null,
    question: questionText(asked) + (note ?? ' Checked now: none of them is left.'),
    ...(asked.confirmationState === 'superseded' &&
      withdrawnAt >= 0 && { withdrawn: asked.rationale.slice(withdrawnAt) }),
    options,
    ...(chosen === undefined
      ? open
      : {
          answer: { option: chosen.label, note: provenance?.note ?? null },
          answeredBy: provenance === null ? null : decidedBy,
          via: provenance?.via ?? null,
          source: provenance?.source ?? null,
        }),
    answeredAt: row !== null && chosen !== undefined ? toIsoUtc(row.createdAt) : null,
    sessionId: row !== null && chosen !== undefined ? row.recorderSessionId : null,
  };
}

/**
 * Read only pending decision IDs for the passive lead board. A cleanup question with none of
 * its worktrees left is not pending (T16299).
 * @param db - The existing project connection, without initializing the memory domain.
 * @param projectRoot - Project root whose worktrees are looked at.
 * @returns Ordered IDs or null when the store cannot be read.
 * @remarks A null result prevents reuse of a lead cursor when question coverage is unknown.
 * @example
 * ```ts
 * const ids = await openOwnerQuestionIds(db, projectRoot);
 * ```
 */
export async function openOwnerQuestionIds(
  db: DatabaseSync,
  projectRoot: string,
): Promise<string[] | null> {
  try {
    const rows = db
      .prepare(`SELECT id, decision FROM main.brain_decisions WHERE context_phase = ?
      AND confirmation_state = 'proposed' AND decision_category != 'agent_dispatch'
      ${memoryEligibilityClause('decisions')} ORDER BY id`)
      .all(OWNER_QUESTION_PHASE)
      .map((row) => ({ id: String(row.id), decision: String(row.decision) }));
    const notes = await Promise.all(rows.map((row) => recheckNote(projectRoot, row)));
    return rows.flatMap((row, i) => (notes[i] === null ? [] : [row.id]));
  } catch {
    return null;
  }
}

/**
 * The tasks an open owner question parks, each with its questions, newest first (T16615).
 *
 * @param db - The existing project connection, without initializing the memory domain.
 * @returns Task id to its questions as asked, or null when they cannot be read.
 */
export function openOwnerQuestionTasks(
  db: DatabaseSync,
): Map<string, { readonly id: string; readonly question: string }[]> | null {
  try {
    const rows = db
      .prepare(`SELECT id, context_task_id, decision FROM main.brain_decisions WHERE context_phase = ?
      AND confirmation_state = 'proposed' AND context_task_id IS NOT NULL
      ${memoryEligibilityClause('decisions')} ORDER BY created_at DESC, id DESC`)
      .all(OWNER_QUESTION_PHASE);
    const byTask = new Map<string, { id: string; question: string }[]>();
    for (const row of rows) {
      const task = String(row.context_task_id);
      const question = questionText({ decision: String(row.decision) });
      byTask.set(task, [...(byTask.get(task) ?? []), { id: String(row.id), question }]);
    }
    return byTask;
  } catch {
    return null;
  }
}

/** Read only project decisions on the roots or named by the handoff, following replacements. */
export function leadDecisionRows(
  db: DatabaseSync,
  roots: readonly string[],
  citations: readonly string[],
  subtree = false,
) {
  // A store that has never opened the memory domain has no expiry column.
  const expires = db
    .prepare("SELECT 1 FROM pragma_table_info('brain_decisions', 'main') WHERE name = 'expired_at'")
    .get();
  const current = `AND d.confirmation_state = 'accepted' ${memoryEligibilityClause('decisions', 'd')}
    ${expires ? 'AND d.expired_at IS NULL' : ''}`;
  const scope = subtree
    ? subtreeWithClause()
    : 'WITH RECURSIVE tree(id) AS (SELECT value FROM json_each(?))';
  // UNION terminates cycles in replacement chains.
  const rows = db
    .prepare(`${scope},
      cited(id) AS (SELECT value FROM json_each(?)
        UNION SELECT d.superseded_by FROM main.brain_decisions d JOIN cited ON d.id = cited.id
          WHERE d.superseded_by IS NOT NULL AND d.decision_category != 'agent_dispatch'),
      selected(id) AS (
        SELECT id FROM cited UNION
        SELECT id FROM main.brain_decisions d WHERE d.decision_category != 'agent_dispatch'
          AND (d.context_task_id IN tree ${subtree ? 'OR d.context_epic_id IN tree' : ''})
          ${subtree ? '' : current}),
      active AS NOT MATERIALIZED (
        SELECT id, supersedes FROM main.brain_decisions d
        WHERE d.decision_category != 'agent_dispatch' ${current}),
      -- A one-sided replacement can itself be retired. Follow its successors
      -- to the live endpoint before deciding whether two instructions conflict.
      replacements(old, first, id) AS (
        SELECT a.id, b.id, b.id FROM active a JOIN main.brain_decisions b ON b.supersedes = a.id
        WHERE a.id != b.id AND b.decision_category != 'agent_dispatch'
        UNION SELECT r.old, r.first, d.superseded_by
        FROM replacements r JOIN main.brain_decisions d ON d.id = r.id
        WHERE d.superseded_by IS NOT NULL AND d.decision_category != 'agent_dispatch'),
      conflicts(old, first, newer) AS (
        SELECT r.old, r.first, r.id FROM replacements r JOIN active a ON a.id = r.id
        WHERE r.old != r.id AND (r.old IN selected OR r.id IN selected OR r.first IN selected)),
      evidence(id) AS (SELECT id FROM selected UNION SELECT old FROM conflicts
        UNION SELECT r.id FROM replacements r JOIN conflicts c ON c.old = r.old AND c.first = r.first)
      SELECT s.id, d.context_task_id, d.context_epic_id, d.decision, d.superseded_by, d.supersedes,
        CASE WHEN d.id IS NULL THEN 'unavailable'
          WHEN s.id IN (SELECT old FROM conflicts) OR s.id IN (SELECT newer FROM conflicts)
            THEN 'conflict'
          WHEN d.superseded_by IS NOT NULL OR d.confirmation_state = 'superseded' THEN 'superseded'
          WHEN d.invalid_at IS NOT NULL THEN 'withdrawn'
          ${expires ? "WHEN d.expired_at IS NOT NULL THEN 'expired'" : ''}
          ELSE d.confirmation_state END AS status
      FROM evidence s LEFT JOIN main.brain_decisions d
        ON s.id = d.id AND d.decision_category != 'agent_dispatch'
      ORDER BY s.id IN cited DESC, d.context_phase IS '${AGENT_DECISION_PHASE}', julianday(d.created_at) DESC, d.rowid DESC, s.id`)
    .all(JSON.stringify(roots), JSON.stringify(citations));
  return rows.map((row) => ({
    id: String(row.id),
    taskId: row.context_task_id == null ? null : String(row.context_task_id),
    epicId: row.context_epic_id == null ? null : String(row.context_epic_id),
    status: String(row.status),
    ...(row.supersedes != null && { supersedes: String(row.supersedes) }),
    ...(row.superseded_by != null && { supersededBy: String(row.superseded_by) }),
    text: String(row.decision ?? ''),
  }));
}

/** Decisions in force on the lead's roots or cited in its checkpoint. */
export interface RootDecisions {
  count: number | null;
  newest: { id: string; text: string }[];
  read: string;
  cited: boolean;
  conflict?: string;
  /** Bind rechecks to changes even outside the three previews. */
  digest?: string;
}

/** Keep cited guidance ahead of unrelated root decisions, including on a cold start. */
export function decisionsInForce(
  db: DatabaseSync,
  taskIds: readonly string[],
  citations: readonly string[] = [],
): RootDecisions | undefined {
  const read = 'cleo session board --lead --cursor decisions.focus';
  const cited = citations.length > 0;
  try {
    const rows = leadDecisionRows(db, taskIds, citations);
    if (!rows.length) return undefined;
    const current = rows.filter((row) => row.status === 'accepted');
    const conflict = rows.find((row) => row.status === 'conflict');
    return {
      count: current.length,
      newest: current.slice(0, 3).map(({ id, text }) => ({ id, text })),
      read,
      cited: cited || !!conflict,
      ...(conflict && { conflict: conflict.id }),
      digest: hash('sha256', JSON.stringify(rows), 'base64url'),
    };
  } catch {
    return { count: null, newest: [], read, cited };
  }
}

/** Changes a lead read lists before it only counts them, and the characters it quotes of each. */
const CHANGES_SHOWN = 3;
const CHANGE_TEXT = 160;
const quoteChange = (text: string) =>
  text.length > CHANGE_TEXT ? `${text.slice(0, CHANGE_TEXT)}…` : text;

/** What {@link decisionsChangedSince} found. */
export interface DecisionChanges {
  /** The rows a lead read lists, those the saved action may rest on first. */
  changed: NonNullable<ResumeLeadView['changedSinceSave']>;
  /** Why the saved action is not current, judged over every change. */
  outdated?: { message: string; fix: string; details: 'decision-replaced' };
}

/**
 * Keep the first rows of a change list. While any is left out, the newest decisions in force
 * name the ones they replaced.
 * @param changed - The list with its full count.
 * @param rows - How many rows to keep.
 * @returns The shorter list, its count unchanged.
 */
export function cutChanges(changed: DecisionChanges['changed'], rows: number) {
  const items = changed.items.slice(0, rows);
  return {
    count: changed.count,
    items,
    ...((changed.count ?? 0) > items.length && { more: 'cleo memory decision-find --limit 20' }),
  };
}

/**
 * Owner questions answered and decisions replaced since a lead saved its action (T16089), and
 * any replaced one the saved text cites, whenever it was replaced. The action is outdated when
 * it cites a replaced one without its successor, or when an owner question was answered since.
 * @param db - The existing project connection.
 * @param savedAt - When the action was saved, or null when unknown.
 * @param saved - The saved action and blockers.
 * @returns The changes, null-counted when unreadable, undefined for none.
 * @example
 * ```ts
 * const changes = decisionsChangedSince(db, savedAt, 'Publish as D002 says.');
 * ```
 */
export function decisionsChangedSince(
  db: DatabaseSync,
  savedAt: string | null,
  saved: string,
): DecisionChanges | undefined {
  const named = new Set<string>(saved.toUpperCase().match(/\bD\d{3,}\b/g) ?? []);
  const columns = `d.id, d.decision, d.context_phase AS phase, d.superseded_by AS next,
    datetime(COALESCE(d.invalid_at, s.created_at)) >= datetime(?) AS since
    FROM main.brain_decisions d LEFT JOIN main.brain_decisions s ON s.id = d.superseded_by`;
  try {
    const rows = db
      .prepare(`SELECT ${columns}
        WHERE d.superseded_by IS NOT NULL AND d.superseded_by != d.id
          AND (d.id IN (SELECT value FROM json_each(?))
            OR (since = 1 AND d.decision_category != 'agent_dispatch'))
        ORDER BY datetime(COALESCE(d.invalid_at, s.created_at)) DESC, d.id DESC`)
      .all(savedAt, JSON.stringify([...named]));
    const read = db.prepare(`SELECT ${columns} WHERE d.id = ?`);
    const changes = rows.flatMap((row) => {
      const id = String(row.id);
      const seen = new Set([id]);
      let last = String(row.next);
      let current = read.get(savedAt, last);
      const answered = row.phase === OWNER_QUESTION_PHASE && current?.phase === OWNER_ANSWER_PHASE;
      let since = row.since === 1;
      // A replacement may itself be replaced. Name the one in force.
      while (current?.next && !seen.has(last)) {
        seen.add(last);
        since ||= current.since === 1;
        last = String(current.next);
        current = read.get(savedAt, last);
      }
      // Citing a question whose answer still stands since before the save is a normal reference.
      if (row.phase === OWNER_QUESTION_PHASE && !since) return [];
      const known = named.has(last);
      const text = String(current?.decision ?? '');
      const answer =
        answered && current?.phase === OWNER_ANSWER_PHASE
          ? quoteChange(answerLabel(text))
          : undefined;
      const cited = named.has(id) && !known;
      const item: DecisionChanges['changed']['items'][number] = {
        id,
        ...(cited && { cited: true as const }),
        ...(answer !== undefined
          ? { answer, read: `cleo ask show ${id}` }
          : {
              supersededBy: last,
              decision: quoteChange(text),
              read: `cleo memory decision-get ${last}`,
            }),
      };
      return [{ item, rank: cited ? 0 : answered && !known ? 1 : 2 }];
    });
    if (!changes.length) return undefined;
    changes.sort((a, b) => a.rank - b.rank);
    const changed = cutChanges(
      { count: changes.length, items: changes.map(({ item }) => item) },
      CHANGES_SHOWN,
    );
    const stale = changes.filter(({ rank }) => rank < 2);
    if (!stale.length) return { changed };
    const shown = stale.slice(0, CHANGES_SHOWN);
    const value = ({ answer, supersededBy }: (typeof shown)[number]['item']) =>
      answer ?? `now ${supersededBy}`;
    const reasons = shown.map(({ item, rank }) =>
      rank === 1
        ? `An owner question was answered after this was saved: ${item.id}, ${value(item)}.`
        : item.answer === undefined
          ? `${item.id} was replaced by ${item.supersededBy}.`
          : `${item.id} was answered: ${item.answer}.`,
    );
    const rest = stale.length - shown.length;
    return {
      changed,
      outdated: {
        message: [
          ...reasons,
          ...(rest ? [`${stale.length} such changes in total.`] : []),
          'Check the action, then save again.',
        ].join(' '),
        fix: `Run ${[...shown.map(({ item }) => item.read), ...(rest && changed.more ? [changed.more] : [])].join(' and ')}. The lead then saves a new checkpoint.`,
        details: 'decision-replaced',
      },
    };
  } catch {
    return { changed: { count: null, items: [] } };
  }
}

async function openQuestions(projectRoot: string) {
  const rows = await (await getBrainAccessor(projectRoot)).findDecisions({});
  return rows.filter(
    (r) => r.contextPhase === OWNER_QUESTION_PHASE && r.confirmationState === 'proposed',
  );
}

/**
 * Owner questions still open, newest first. A cleanup question says which of its worktrees
 * are still there now, and is left out once none is (T16299).
 *
 * @param projectRoot - Project root.
 * @returns Each open question with its task and option labels.
 */
export async function listOpenOwnerQuestions(projectRoot: string): Promise<OpenOwnerQuestion[]> {
  const rows = await openQuestions(projectRoot);
  const notes = await Promise.all(rows.map((r) => recheckNote(projectRoot, r)));
  return rows.flatMap((r, i) => {
    const note = notes[i];
    if (note === null) return [];
    return [
      {
        decisionId: r.id,
        taskId: r.contextTaskId ?? null,
        question: questionText(r) + note,
        options: parseOptions(r).map((o) => o.label),
        askedAt: r.createdAt,
      },
    ];
  });
}

/**
 * Owner answers recorded after `since`, newest first.
 *
 * @param projectRoot - Project root.
 * @param since - ISO time (the last session's end); null lists none.
 * @returns Each answer with the task it resumed.
 */
export async function listOwnerAnswersSince(
  projectRoot: string,
  since: string | null,
): Promise<AnsweredOwnerQuestion[]> {
  if (since === null) return [];
  const sinceMs = Date.parse(since);
  const rows = await (await getBrainAccessor(projectRoot)).findDecisions({});
  return rows
    .filter((r) => r.contextPhase === OWNER_ANSWER_PHASE && toMs(r.createdAt) > sinceMs)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((r) => ({
      decisionId: r.id,
      taskId: r.contextTaskId ?? null,
      answer: r.decision,
      answeredAt: r.createdAt,
    }));
}

/** Milliseconds of a stored `YYYY-MM-DD HH:MM:SS` (UTC) or ISO timestamp. */
function toMs(stamp: string): number {
  return Date.parse(stamp.includes('T') ? stamp : `${stamp.replace(' ', 'T')}Z`);
}
