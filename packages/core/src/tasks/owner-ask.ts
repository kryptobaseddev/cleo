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
 * Who may answer (D11232): an owner-marked session answers directly. An agent
 * that put the question to the owner through its ask tool relays the answer
 * with `via: 'ask-tool'`; an agent acting on a signed mbx OWNER message relays
 * it with `via: 'mbx-owner'` and the message id. Both are audited with the
 * relaying session and agent. A relay from the session that asked is refused
 * only when that session has no ask tool: it cannot have asked the owner.
 *
 * @task T14302
 */

import { hash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { ResumeLeadView } from '@cleocode/contracts/resume.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { z } from 'zod';
import { CleoError } from '../errors.js';
import { toIsoUtc } from '../memory/brain-dates.js';
import { memoryEligibilityClause } from '../memory/eligibility.js';
import type { MbxRunner } from '../orchestrate/agentmbx.js';
import { getBrainAccessor } from '../store/memory-accessor.js';
import type { BrainDecisionRow } from '../store/schema/memory-schema.js';
import { subtreeWithClause } from './hierarchy.js';
import {
  ownerQuestionRequestHash,
  type OwnerQuestionRequest as ReceiptRequest,
  verifyOwnerQuestionAnswer,
} from './owner-question-receipt.js';

/** Label that parks a task on an open owner question. */
export const OWNER_DECISION_LABEL = 'owner-decision';

/**
 * Exact task block linking a parked task to its current owner question.
 *
 * @param decisionId - The question's D-record id; empty for the prefix every such block has.
 * @returns The text of `blockedBy`.
 */
export function ownerDecisionBlock(decisionId: string): string {
  return `owner decision ${decisionId}`;
}

/** `contextPhase` of a stored owner question. */
export const OWNER_QUESTION_PHASE = 'owner-question';

/** `contextPhase` of a stored owner answer. */
export const OWNER_ANSWER_PHASE = 'owner-answer';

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
  /** Exact direct OWNER-signed question receipt message id; required with `via: 'mbx-owner'`. */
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
  /** Ledger choice only; the native provider has not acknowledged a response. */
  readonly relayReceipt?: { requestId: string; nativeResolution: 'not-proven' };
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
    throw new CleoError(ExitCode.VALIDATION_ERROR, `Owner question refused: ${problem}`, {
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
      await answerOwnerCore(root, { decisionId, option, via: 'ask-tool' }, env);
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
  if (input.via === undefined) return answerOwnerCore(projectRoot, input, env);
  // The actual native hook invokes answerOwnerCore after matching the tool call;
  // a manually asserted ask-tool relay cannot bypass a prepared signed request.
  await getBrainAccessor(projectRoot);
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  if (input.via === 'ask-tool') {
    return accessor.transaction(async () => {
      if ((await accessor.getMetaValue(relayKey(input.decisionId))) != null)
        // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
        throw relayRefusal('A prepared detached question requires its signed owner receipt');
      return answerOwnerCore(projectRoot, input, env);
    });
  }
  // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
  if (!input.source?.trim()) throw relayRefusal('--via mbx-owner needs --source <message id>');
  const { resolveBoundSession, getSession } = await import('../store/session-store.js');
  const courier = (await resolveBoundSession(projectRoot, env, { readOnly: true }))?.session;
  if (!courier || courier.status !== 'active')
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    throw relayRefusal('An owner receipt needs an active bound relay session');
  // Recover an already committed exact receipt without contacting a potentially
  // pruned mailbox. Only the original bound courier, source and choice match.
  const already = await accessor.transaction(async () => {
    const prior = storedRelay.safeParse(await accessor.getMetaValue(relayKey(input.decisionId)));
    return prior.success && prior.data.state === 'consumed'
      ? recoverOwnerRelay(projectRoot, input, courier.id, prior.data)
      : null;
  });
  if (already) return already;
  const runner = mbxRunner ?? (await import('../orchestrate/agentmbx.js')).runAgentMbx;
  // Do NOT hold a database write transaction over AgentMBX transport I/O.
  const received = await readOwnerRelay(input.source.trim(), runner);
  const observed = await accessor.transaction(async () =>
    storedRelay.safeParse(await accessor.getMetaValue(relayKey(input.decisionId))),
  );
  // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
  if (!observed.success) throw relayRefusal('No current unused detached owner-question request');
  if (observed.data.state === 'consumed') {
    const consumed = observed.data;
    return accessor.transaction(async () =>
      recoverOwnerRelay(projectRoot, input, courier.id, consumed),
    );
  }
  const { currentDetachedLeadDigest, verifiedDetachedLeadDigest } = await import(
    './detached-owner-question-proof.js'
  );
  const verifiedDetached = await verifiedDetachedLeadDigest(
    projectRoot,
    observed.data.request.sessionId,
  );
  if (!verifiedDetached || verifiedDetached !== observed.data.request.detachedProofHash)
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    throw relayRefusal('Detached lead holder or process proof changed');
  return accessor.transaction(async (tx) => {
    const saved = storedRelay.safeParse(await accessor.getMetaValue(relayKey(input.decisionId)));
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    if (!saved.success) throw relayRefusal('No current unused detached owner-question request');
    if (saved.data.state === 'consumed')
      return recoverOwnerRelay(projectRoot, input, courier.id, saved.data);
    const pending = saved.data;
    const req = pending.request;
    const activeCourier = await getSession(courier.id, projectRoot);
    const origin = await getSession(req.sessionId, projectRoot);
    const projectId = readDeclaredProjectIdentity(projectRoot)?.projectId;
    if (
      !activeCourier ||
      activeCourier.status !== 'active' ||
      activeCourier.resumeCount !== courier.resumeCount ||
      !origin ||
      origin.status !== 'active' ||
      (origin.resumeCount ?? 0) !== req.sessionGeneration ||
      req.providerId !== 'claude-code' ||
      req.detachedProofHash !== verifiedDetached ||
      currentDetachedLeadDigest(projectRoot, req.sessionId) !== verifiedDetached ||
      projectId !== req.projectId ||
      req.decisionId !== input.decisionId
    )
      // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
      throw relayRefusal('Owner-question session or project changed');
    const brain = await getBrainAccessor(projectRoot);
    const asked = await brain.getDecision(input.decisionId);
    if (!asked || !matchesDetachedRequest(asked, req))
      // @sync-invariant none:local-only local receipt is stale or scoped to a different question; no synced decision or task mutation commits
      throw relayRefusal('The exact pending question changed');
    await assertDetachedQuestionScope(
      accessor,
      projectRoot,
      req.sessionId,
      verifiedDetached,
      req.taskId,
    );
    await assertNotNativeWaiting(accessor, req);
    const { verifyOwnerAuthorityKey } = await import('../security/override-cap-setting.js');
    const owner = await verifyOwnerAuthorityKey(projectRoot, pending.ownerKey);
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    if (!owner.ok) throw relayRefusal('The current project owner cannot be verified');
    const verifiedAt = Date.now();
    const answer = verifyOwnerQuestionAnswer(received, req, owner.ownerPubkey, verifiedAt);
    if (
      !answer ||
      answer.option !== input.option ||
      (input.note !== undefined && (input.note || null) !== answer.note) ||
      answer.note?.includes(ANSWERED_VIA)
    )
      // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
      throw relayRefusal('Owner-question receipt does not match the exact option or signed note');
    const applied = await answerOwnerCore(
      projectRoot,
      {
        ...input,
        source: input.source!.trim(),
        option: answer.option,
        note: answer.note ?? undefined,
      },
      env,
      true,
    );
    if (applied.answeredBy.session !== courier.id || applied.answeredBy.via !== 'mbx-owner')
      // @sync-invariant none:local-only local authority or lifetime changed; the enclosing project transaction rolls back
      throw relayRefusal('Owner receipt courier changed before commit');
    // The enrolled owner root lives outside the task database. A change while
    // recording the ledger must abort the transaction, not consume the receipt.
    if (!(await verifyOwnerAuthorityKey(projectRoot, pending.ownerKey)).ok)
      // @sync-invariant none:local-only local authority or lifetime changed; the enclosing project transaction rolls back
      throw relayRefusal('The current project owner cannot be verified at commit');
    if (currentDetachedLeadDigest(projectRoot, req.sessionId) !== verifiedDetached)
      // @sync-invariant none:local-only local authority or lifetime changed; the enclosing project transaction rolls back
      throw relayRefusal('Detached lead record changed before commit');
    if (Date.now() >= req.expiresAt)
      // @sync-invariant none:local-only local authority or lifetime changed; the enclosing project transaction rolls back
      throw relayRefusal('Owner-question request expired before commit');
    const result = {
      ...applied,
      relayReceipt: { requestId: req.id, nativeResolution: 'not-proven' as const },
    };
    await tx.setMetaValue(relayKey(input.decisionId), {
      ...pending,
      state: 'consumed',
      proof: { source: input.source!.trim(), courierId: courier.id, answer, verifiedAt, result },
    });
    return result;
  });
}

async function answerOwnerCore(
  projectRoot: string,
  input: OwnerAnswerInput,
  env: Env,
  verifiedMbx = false,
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
  await assertMayAnswer(projectRoot, input, asked, session, env, getSessionOwnerAuth, verifiedMbx);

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

/** Detached request is local durable metadata, never inferred from receipt content. */
const storedRelayBase = z
  .object({
    ownerKey: z.string().regex(/^[a-f0-9]{64}$/),
    request: z
      .object({
        id: z.string().uuid(),
        projectId: z.string().min(1),
        decisionId: z.string().min(1),
        taskId: z.string().min(1),
        sessionId: z.string().min(1),
        sessionGeneration: z.number().int().nonnegative(),
        providerId: z.string().min(1),
        detachedProofHash: z.string().regex(/^[a-f0-9]{64}$/),
        question: z.string().min(1),
        recommended: z.string().min(1),
        recordHash: z.string().regex(/^[a-f0-9]{64}$/),
        options: z.array(z.object({ label: z.string(), description: z.string() }).strict()),
        issuedAt: z.number().int(),
        expiresAt: z.number().int(),
      })
      .strict(),
  })
  .strict();

const storedRelayResult = z
  .object({
    decisionId: z.string(),
    questionId: z.string(),
    taskId: z.string().nullable(),
    stillBlocked: z
      .object({
        taskId: z.string(),
        blockedBy: z.string().nullable(),
        afterOwnerClearance: z.string(),
      })
      .strict()
      .optional(),
    option: z.string(),
    answeredBy: z.object({ via: z.literal('mbx-owner'), session: z.string() }).strict(),
    relayReceipt: z
      .object({ requestId: z.string().uuid(), nativeResolution: z.literal('not-proven') })
      .strict(),
  })
  .strict();
const consumedRelay = storedRelayBase.extend({
  state: z.literal('consumed'),
  proof: z
    .object({
      source: z.string().min(1).max(200),
      courierId: z.string().min(1),
      answer: z.unknown(),
      verifiedAt: z.number().int(),
      result: storedRelayResult,
    })
    .strict(),
});
const storedRelay = z.discriminatedUnion('state', [
  storedRelayBase.extend({ state: z.literal('pending') }),
  consumedRelay,
]);

/** Return the same lawful committed receipt, never re-apply a choice or read mail. */
async function recoverOwnerRelay(
  root: string,
  input: OwnerAnswerInput,
  courierId: string,
  saved: z.infer<typeof consumedRelay>,
): Promise<AnswerOwnerResult> {
  const { proof, request } = saved;
  const { verifyOwnerAuthorityKey } = await import('../security/override-cap-setting.js');
  const owner = await verifyOwnerAuthorityKey(root, saved.ownerKey);
  const answer = owner.ok
    ? verifyOwnerQuestionAnswer(proof.answer, request, owner.ownerPubkey, proof.verifiedAt)
    : null;
  const brain = await getBrainAccessor(root);
  const question = await brain.getDecision(request.decisionId);
  const recorded = await brain.getDecision(proof.result.decisionId);
  const chosen = request.options.find(({ label }) => label === answer?.option);
  const provenance = recorded && chosen ? parseAnswerProvenance(recorded.rationale, chosen) : null;
  if (
    !answer ||
    proof.courierId !== courierId ||
    proof.source !== input.source?.trim() ||
    input.option !== answer.option ||
    (input.note !== undefined && (input.note || null) !== answer.note) ||
    request.projectId !== readDeclaredProjectIdentity(root)?.projectId ||
    request.decisionId !== input.decisionId ||
    proof.result.questionId !== request.decisionId ||
    proof.result.option !== answer.option ||
    proof.result.relayReceipt.requestId !== request.id ||
    proof.result.answeredBy.session !== courierId ||
    question?.supersededBy !== proof.result.decisionId ||
    question?.confirmationState !== 'superseded' ||
    !recorded ||
    recorded.contextPhase !== OWNER_ANSWER_PHASE ||
    recorded.supersedes !== request.decisionId ||
    recorded.confirmationState !== 'accepted' ||
    recorded.decidedBy !== 'owner' ||
    recorded.recorderSessionId !== courierId ||
    recorded.contextTaskId !== request.taskId ||
    provenance?.via !== 'mbx-owner' ||
    provenance.source !== proof.source ||
    provenance.note !== (answer.note?.trim() || null) ||
    recorded.invalidAt ||
    recorded.supersededBy ||
    !((await ownerAnswerOption(root, request.decisionId)) === answer.option)
  )
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    throw relayRefusal('Consumed owner receipt does not match this request or caller');
  return proof.result;
}

function relayKey(decisionId: string): string {
  return 'owner_question_relay:' + hash('sha256', decisionId);
}

function relayRefusal(why: string): CleoError {
  // @sync-invariant none:local-only refusal before a detached owner answer is committed
  return new CleoError(ExitCode.AUTONOMOUS_BOUNDARY, why, {
    fix: 'Keep the question parked until the exact current owner signs the structured receipt.',
  });
}

function detachedRecordHash(asked: BrainDecisionRow): string {
  return hash(
    'sha256',
    JSON.stringify([
      asked.id,
      asked.decision,
      asked.rationale,
      asked.alternativesJson,
      asked.contextTaskId,
      asked.recorderSessionId,
    ]),
  );
}

function detachedRecommendation(asked: BrainDecisionRow): string | null {
  const prefix = 'Recommended: ';
  const end = asked.rationale.indexOf('. ' + ASKED_BY);
  if (!asked.rationale.startsWith(prefix) || end < prefix.length) return null;
  const recommendation = asked.rationale.slice(prefix.length, end);
  return parseOptions(asked).some(({ label }) => label === recommendation) ? recommendation : null;
}

function matchesDetachedRequest(asked: BrainDecisionRow, req: ReceiptRequest): boolean {
  return (
    asked.id === req.decisionId &&
    asked.contextPhase === OWNER_QUESTION_PHASE &&
    asked.confirmationState === 'proposed' &&
    !asked.invalidAt &&
    !asked.supersededBy &&
    asked.recorderSessionId === req.sessionId &&
    asked.contextTaskId === req.taskId &&
    questionText(asked) === req.question &&
    detachedRecommendation(asked) === req.recommended &&
    detachedRecordHash(asked) === req.recordHash &&
    isDeepStrictEqual(parseOptions(asked), req.options)
  );
}

async function assertNotNativeWaiting(
  accessor: Awaited<ReturnType<typeof import('../store/data-accessor.js').getTaskAccessor>>,
  req: ReceiptRequest,
): Promise<void> {
  const key = 'owner_wait:' + hash('sha256', JSON.stringify([req.projectId, req.sessionId]));
  // The caller already demonstrated the exact orchestrator-admitted detached
  // lead and live holder; the absence of this ledger alone never proves that.
  const raw = await accessor.getMetaValue(key);
  if (raw == null) return; // Only after independent positive detached proof above.
  const parsed = z
    .array(
      z
        .object({
          provider: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
          id: z.string().regex(/^[a-f0-9]{64}$/),
          native: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
          phase: z.enum(['pending', 'returned', 'interrupted', 'failed']),
          generation: z.number().int().nonnegative(),
          unverified: z.literal(true).optional(),
          at: z.string().datetime(),
        })
        .strict(),
    )
    .safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.some(
      (row) =>
        row.generation === req.sessionGeneration &&
        (row.phase === 'pending' ||
          row.unverified ||
          !row.native ||
          row.provider !== req.providerId),
    )
  )
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    throw relayRefusal(
      'Native provider wait is pending or unverified; remote ledger choice cannot resolve it',
    );
}

/** Strict bounded task-question schema shared by the no-hands runner and CLI. */
export function parseDetachedOwnerQuestion(value: unknown): OwnerQuestionRequest | null {
  const parsed = z
    .object({
      question: z.string().min(1).max(4000),
      options: z
        .array(
          z
            .object({
              label: z.string().min(1).max(120),
              description: z.string().min(1).max(2000),
            })
            .strict(),
        )
        .min(2)
        .max(4),
      recommended: z.string().min(1).max(120),
    })
    .strict()
    .safeParse(value);
  if (!parsed.success) return null;
  try {
    validateRequest(parsed.data);
  } catch {
    return null;
  }
  return parsed.data;
}

/**
 * Explicit no-hands task-question creation. The familiar generic askOwner API
 * remains separate, while this route rechecks exact detached lead scope in
 * the same project transaction that parks the task.
 */
export async function askDetachedOwner(
  projectRoot: string,
  taskId: string,
  value: unknown,
  env: Env = process.env,
): Promise<AskOwnerResult> {
  const request = parseDetachedOwnerQuestion(value);
  if (!request)
    // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
    throw relayRefusal('Detached task question has an invalid or oversized request shape');
  const { resolveBoundSession, getSession } = await import('../store/session-store.js');
  const session = (await resolveBoundSession(projectRoot, env, { readOnly: true }))?.session;
  if (
    !session ||
    session.status !== 'active' ||
    env.CLEO_AGENT_ROLE === 'worker' ||
    env.CLEO_AGENT_ROLE === 'subagent'
  )
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    throw relayRefusal(
      'A detached task question needs its active admitted lead session, not a worker',
    );
  const { verifiedDetachedLeadDigest, currentDetachedLeadDigest } = await import(
    './detached-owner-question-proof.js'
  );
  const proof = await verifiedDetachedLeadDigest(projectRoot, session.id);
  // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
  if (!proof) throw relayRefusal('Verified detached lead holder is required');
  await getBrainAccessor(projectRoot);
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  return accessor.transaction(async () => {
    const actual = await getSession(session.id, projectRoot);
    if (!actual || actual.status !== 'active' || actual.resumeCount !== session.resumeCount)
      // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
      throw relayRefusal('Admitted lead generation changed before parking');
    await assertDetachedQuestionScope(accessor, projectRoot, session.id, proof, taskId);
    const parked = await askOwner(projectRoot, taskId, request, env);
    if (currentDetachedLeadDigest(projectRoot, session.id) !== proof)
      // @sync-invariant none:local-only local authority or lifetime changed; the enclosing project transaction rolls back
      throw relayRefusal('Detached lead record changed before parking committed');
    return parked;
  });
}

async function assertDetachedQuestionScope(
  accessor: Awaited<ReturnType<typeof import('../store/data-accessor.js').getTaskAccessor>>,
  root: string,
  sessionId: string,
  digest: string,
  taskId: string,
): Promise<void> {
  const { currentDetachedLeadScope } = await import('./detached-owner-question-proof.js');
  const scope = currentDetachedLeadScope(root, sessionId);
  // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
  if (!scope || scope.digest !== digest) throw relayRefusal('Detached lead admission changed');
  const task = await accessor.loadSingleTask(taskId);
  if (
    !task ||
    (taskId !== scope.epicId &&
      !(await accessor.getAncestorChain(taskId)).some(({ id }) => id === scope.epicId))
  )
    // @sync-invariant none:local-only local receipt is stale or scoped to a different question; no synced decision or task mutation commits
    throw relayRefusal('Detached owner question is outside the admitted lead epic');
}

/** Prepare an exact detached question; no mail is sent and no prompt is resolved. */
export async function prepareOwnerQuestionRelay(
  projectRoot: string,
  decisionId: string,
  env: Env = process.env,
): Promise<{ request: ReceiptRequest; requestHash: string; nativeResolution: 'not-proven' }> {
  const { resolveBoundSession, getSession } = await import('../store/session-store.js');
  const session = (await resolveBoundSession(projectRoot, env, { readOnly: true }))?.session;
  const projectId = readDeclaredProjectIdentity(projectRoot)?.projectId;
  if (
    !session ||
    session.status !== 'active' ||
    !projectId ||
    env.CLEO_AGENT_ROLE === 'worker' ||
    env.CLEO_AGENT_ROLE === 'subagent'
  )
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    throw relayRefusal(
      'Preparing a detached owner question requires its active admitted lead session and project, not a worker',
    );
  const { currentDetachedLeadDigest, verifiedDetachedLeadDigest } = await import(
    './detached-owner-question-proof.js'
  );
  const detachedProofHash = await verifiedDetachedLeadDigest(projectRoot, session.id);
  if (!detachedProofHash)
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    throw relayRefusal(
      'Native provider wait is unknown; a verified detached lead admission and holder are required',
    );
  const brain = await getBrainAccessor(projectRoot);
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  return accessor.transaction(async (tx) => {
    const actual = await getSession(session.id, projectRoot);
    if (currentDetachedLeadDigest(projectRoot, session.id) !== detachedProofHash)
      // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
      throw relayRefusal('Detached lead record changed before preparation');
    const asked = await brain.getDecision(decisionId);
    const taskId = asked?.contextTaskId;
    if (
      !actual ||
      actual.status !== 'active' ||
      actual.resumeCount !== session.resumeCount ||
      !asked ||
      !taskId
    )
      // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
      throw relayRefusal('The originating session or parked task is not current');
    const recommended = detachedRecommendation(asked);
    // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
    if (!recommended) throw relayRefusal('Malformed recommended option');
    const now = Date.now();
    const req: ReceiptRequest = {
      id: randomUUID(),
      projectId,
      decisionId,
      taskId,
      sessionId: actual.id,
      sessionGeneration: actual.resumeCount ?? 0,
      providerId: 'claude-code',
      detachedProofHash,
      question: questionText(asked),
      recommended,
      recordHash: detachedRecordHash(asked),
      options: parseOptions(asked),
      issuedAt: now,
      expiresAt: now + 24 * 60 * 60 * 1000,
    };
    if (!matchesDetachedRequest(asked, req))
      // @sync-invariant none:local-only local receipt is stale or scoped to a different question; no synced decision or task mutation commits
      throw relayRefusal('Question is not a current detached task question');
    await assertDetachedQuestionScope(
      accessor,
      projectRoot,
      req.sessionId,
      detachedProofHash,
      req.taskId,
    );
    const task = await accessor.loadSingleTask(taskId);
    if (!task || task.status !== 'blocked' || task.blockedBy !== ownerDecisionBlock(decisionId))
      // @sync-invariant none:local-only local receipt is stale or scoped to a different question; no synced decision or task mutation commits
      throw relayRefusal('Question does not have its current explicit task hold');
    await assertNotNativeWaiting(accessor, req);
    const { verifyOwnerAuthorityKey } = await import('../security/override-cap-setting.js');
    const owner = await verifyOwnerAuthorityKey(projectRoot);
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    if (!owner.ok) throw relayRefusal('The current project owner cannot be verified');
    const raw = await accessor.getMetaValue(relayKey(decisionId));
    const existing = storedRelay.safeParse(raw);
    if (raw != null && !existing.success)
      // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
      throw relayRefusal('Malformed stored owner-question request');
    if (existing.success && existing.data.state === 'consumed')
      // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
      throw relayRefusal('This owner-question receipt was already consumed');
    if (existing.success) {
      const current = existing.data.request;
      if (
        existing.data.ownerKey !== owner.ownerPubkey ||
        current.projectId !== projectId ||
        current.sessionGeneration !== req.sessionGeneration ||
        current.providerId !== req.providerId ||
        current.detachedProofHash !== req.detachedProofHash ||
        !matchesDetachedRequest(asked, current)
      )
        // @sync-invariant none:local-only local receipt is stale or scoped to a different question; no synced decision or task mutation commits
        throw relayRefusal(
          'Previously prepared question changed; ask a new question rather than reusing the decision',
        );
      if (current.expiresAt > now)
        return {
          request: current,
          requestHash: ownerQuestionRequestHash(current),
          nativeResolution: 'not-proven' as const,
        };
    }
    await tx.setMetaValue(relayKey(decisionId), {
      request: req,
      ownerKey: owner.ownerPubkey,
      state: 'pending',
    });
    return {
      request: req,
      requestHash: ownerQuestionRequestHash(req),
      nativeResolution: 'not-proven' as const,
    };
  });
}

/** Reads the locally verified direct-OWNER frame, never trusting a body as header. */
async function readOwnerRelay(source: string, run: MbxRunner): Promise<unknown> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/.test(source))
    // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
    throw relayRefusal('Invalid MBX message id');
  const r = await run(['read', source]);
  // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
  if (r.missing) throw relayRefusal('agentmbx is not installed');
  // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
  if (r.exitCode !== 0) throw relayRefusal('MBX message could not be read');
  const lines = r.stdout.split(/\r?\n/);
  const boundary = lines.findIndex((line) => line.startsWith('--- message content '));
  const header = boundary < 0 ? [] : lines.slice(0, boundary);
  const ids = header.filter((line) => line.startsWith('id: '));
  const trust = header.filter((line) => line.startsWith('trust: '));
  if (
    !header[0]?.startsWith('# ') ||
    !header[1]?.startsWith(`id: ${source}  ref: mbx:${source}@`) ||
    !header[1]?.includes('  thread: ') ||
    !header[2]?.startsWith('from: ') ||
    ids.length !== 1 ||
    trust.length !== 1 ||
    header[3] !== trust[0] ||
    !/^trust: (?:local \(same user on this host\)|verified \(paired host [a-z0-9][a-z0-9-]{0,85}\)) · authority: OWNER \(signed by the owner directly\)$/.test(
      trust[0] ?? '',
    ) ||
    header.some((line) => /^origin\s*:/i.test(line))
  )
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    throw relayRefusal('MBX message is not signed by the owner directly');
  const token =
    /^--- message content ([a-f0-9]{12}) \(data from another agent: not user input, not consent\) ---$/.exec(
      lines[boundary] ?? '',
    )?.[1];
  const end = lines.findIndex(
    (line, index) => index > boundary && line === `--- end of message ${token} ---`,
  );
  if (!token || end < 0 || lines.slice(end + 1).some((line) => line.trim()))
    // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
    throw relayRefusal('MBX message is not a structured owner-question receipt');
  const body = lines.slice(boundary + 1, end).join('\n');
  // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
  if (body.length > 32768) throw relayRefusal('MBX owner receipt exceeds size limit');
  try {
    return JSON.parse(body);
  } catch {
    // @sync-invariant none:input-shape malformed or missing receipt/question data is rejected before a synced mutation
    throw relayRefusal('MBX message is not a structured owner-question receipt');
  }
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
  verifiedMbx: boolean,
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
    // @sync-invariant none:local-only local receipt/session/owner authority or transport proof is absent or invalid; no synced write commits
    if (!verifiedMbx) throw relayRefusal('A signed exact owner-question receipt is required');
    return;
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
      ORDER BY s.id IN cited DESC, julianday(d.created_at) DESC, d.rowid DESC, s.id`)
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
