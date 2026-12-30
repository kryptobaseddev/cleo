/**
 * CLEO goal record contracts.
 *
 * CLEO owns the goal protocol and CLEO Goal is the goal runtime (owner
 * decision 2026-10-16, epic T13791, ADR-097 `adr-097-goal-protocol-ocg-runtime`). The
 * protocol's portable shapes (goal/v1 contract, task link, outcome) live in
 * `./goal-contract.ts`. This module keeps the DB-persisted per-agent goal
 * record ({@link GoalRecord}) and its status and kind unions. CLEO's own
 * turn-budgeted goal loop (judge, continuation builder, Stop-hook advance) was
 * retired in T13797, with its judge and continuation contracts.
 *
 * @packageDocumentation
 * @module @cleocode/contracts/goal
 *
 * @epic T11290 EP-CLEO-GOAL-SYSTEM
 * @task T11376
 * @task T13797
 * @saga T11283 SG-COGNITIVE-SUBSTRATE
 */

/**
 * Canonical task-id shape recognized by a {@link TaskCompletionGoal}.
 *
 * Mirrors the ADR-079-r2 `SATISFIES_TASK_ID_REGEX` / evidence-atom task-id
 * grammar (`T` + 1–7 digits). Exported so the store, judge, and CLI layers
 * validate target ids against ONE pattern rather than re-deriving it.
 *
 * @public
 */
export const GOAL_TARGET_TASK_ID_REGEX = /^T[0-9]{1,7}$/;

/**
 * Lifecycle status of a {@link GoalRecord}.
 *
 * Transitions are owned by the turn-budgeted loop (`advanceGoal`):
 * - `active`     — the goal is being pursued; the loop consumes turns.
 * - `paused`     — auto-paused after a judge/parse failure (Hermes pattern);
 *   carries a {@link GoalRecord.pausedReason}. No turns are consumed while
 *   paused; a human/agent must resume.
 * - `satisfied`  — the judge returned `ok: true` (evidence-backed for task
 *   goals, LLM-confirmed for fuzzy goals). Terminal.
 * - `abandoned`  — the turn budget was exhausted before satisfaction. Terminal.
 * - `impossible` — the judge proved the goal can never be satisfied
 *   (e.g. the target task was cancelled/deleted). Terminal; no further turns.
 *
 * @public
 */
export type GoalStatus = 'active' | 'paused' | 'satisfied' | 'abandoned' | 'impossible';

/**
 * The set of all {@link GoalStatus} values, in lifecycle order.
 *
 * Use for runtime validation (`GOAL_STATUSES.includes(x)`) and to drive
 * exhaustive switch checks without hand-maintaining a parallel array.
 *
 * @public
 */
export const GOAL_STATUSES: readonly GoalStatus[] = Object.freeze([
  'active',
  'paused',
  'satisfied',
  'abandoned',
  'impossible',
]);

/**
 * Discriminant tag for the {@link GoalKind} union.
 *
 * @public
 */
export type GoalKindTag = 'task-completion' | 'fuzzy' | 'contract' | 'harness';

/**
 * A goal whose satisfaction is decided by the **evidence-gate-aware** judge.
 *
 * The judge resolves `targetTaskId`'s actual status and re-uses the ADR-051
 * evidence path — NEVER transcript text. This is CLEO's core differentiator
 * over Claude-Code and Hermes.
 *
 * @public
 */
export interface TaskCompletionGoal {
  /** Discriminant: judged via task status + evidence atoms (ADR-051). */
  readonly kind: 'task-completion';
  /**
   * The task to complete. MUST match {@link GOAL_TARGET_TASK_ID_REGEX}
   * (`T` + 1–7 digits). The judge loads this task and inspects its real
   * `status` and gate evidence.
   */
  readonly targetTaskId: string;
}

/**
 * A goal with no machine-checkable completion artifact — satisfaction is
 * decided by an LLM judge as a fallback.
 *
 * The fuzzy path NEVER touches the evidence infrastructure; it exists only for
 * intents that cannot be reduced to a task + gates (e.g. "explore the auth
 * module and summarize the risks").
 *
 * @public
 */
export interface FuzzyGoal {
  /** Discriminant: judged by the fallback LLM judge (no evidence path). */
  readonly kind: 'fuzzy';
}

/**
 * A goal/v1 contract the goal runtime runs. CLEO keeps a full copy of its files
 * (T16589); the runtime decides its criteria.
 *
 * @public
 */
export interface ContractGoal {
  /** Discriminant: run and verified by the goal runtime. */
  readonly kind: 'contract';
  /** The goal's name, which is its folder. */
  readonly slug: string;
  /** The run, or `null` for a contract that was never started. */
  readonly runId: string | null;
  /** Tasks the contract names or proves. */
  readonly tasks: readonly string[];
  /** Checkout that holds the folder, absolute: every worktree has its own, the store is shared. */
  readonly root: string;
  /** Goal folder from `root`, as the runtime exported it. */
  readonly dir: string;
  /** Which of the runtime's stores the folder is in, such as `canonical`. */
  readonly rootKind: string;
}

/**
 * A goal the owner set inside a harness, such as `/goal` in Claude Code (T16589).
 *
 * @public
 */
export interface HarnessSetGoal {
  /** Discriminant: judged by the harness itself. */
  readonly kind: 'harness';
  /** Harness that holds the goal. */
  readonly harness: string;
  /** Harness session it was set in. */
  readonly harnessSessionId: string;
}

/**
 * What decides a goal: evidence ({@link TaskCompletionGoal}), an LLM
 * ({@link FuzzyGoal}), the goal runtime ({@link ContractGoal}) or a harness
 * ({@link HarnessSetGoal}).
 *
 * @public
 */
export type GoalKind = TaskCompletionGoal | FuzzyGoal | ContractGoal | HarnessSetGoal;

/**
 * A run as its engine last recorded it, kept beside the copied files so that
 * a read needs no file and no runtime (T16589).
 *
 * @public
 */
export interface GoalRunCopy {
  /** The engine's own state, such as `running`; `draft` before the first start. */
  readonly status: string;
  /** Why the run stopped, in the engine's words; absent while it goes on (T16651). */
  readonly reason?: string;
  /** The engine's generation of the run; a copy never goes back to a lower one. */
  readonly engineRevision: number;
  /** Turns taken. */
  readonly turn: number;
  /** Harness that drives the run, or `null` when none is recorded. */
  readonly harness: string | null;
  /** Harness session the run is bound to. */
  readonly harnessSessionId: string | null;
  /** Every criterion in contract order. */
  readonly criteria: readonly {
    readonly id: string;
    readonly statement: string;
    readonly status: string;
    /** Locked AC targets, also when only the stored run survives. */
    readonly proves?: readonly string[];
  }[];
  /** The next step the worker recorded. */
  readonly next: string | null;
  /**
   * Who ended the run, as the runtime's export says; `null` while it is open or when
   * the runtime does not say. Only `owner` gives a goal up; else an aborted goal stays open.
   */
  readonly endedBy: string | null;
  /**
   * Set by `cleo goal end`: who gave the goal up and when, and the revision of the run
   * then. A run that goes on after it is open again. `shown` once a resume named the end.
   */
  readonly ended?: {
    readonly by: string;
    readonly at: number;
    readonly reason: string | null;
    readonly revision: number;
    readonly shown?: true;
    /** The goal that goes on with this one, when it was moved to CLEO Goal (T16662). */
    readonly continuedBy?: string;
  };
  /** What a goal set in Codex or Kimi may use and has used (T16652, T16664). */
  readonly usage?: {
    /** Most tokens, `null` without a limit. */
    readonly tokenBudget: number | null;
    readonly tokensUsed: number;
    readonly secondsUsed: number;
    /** Most turns, when Kimi has such a limit. */
    readonly turnBudget?: number;
    /** Most seconds, when Kimi has such a limit. */
    readonly secondsBudget?: number;
  };
  /** Goals its criteria stood in first, when a split or combine brought them here (T16624). */
  readonly from?: readonly string[];
  /** Goals its criteria moved to by a split or combine. `cleo-goal trace` names each one. */
  readonly became?: readonly string[];
  /** When the run started, epoch milliseconds; the newest run of a goal is its current one. */
  readonly startedAt: number;
  /** When the engine last wrote the run, epoch milliseconds. */
  readonly updatedAt: number;
}

/**
 * One file of a goal folder, as the stored copy lists it (T16589).
 *
 * @public
 */
export interface GoalFileCopy {
  /** Path inside the goal folder, with forward slashes. */
  readonly path: string;
  /** Size of the whole file. */
  readonly bytes: number;
  /** SHA-256 of the whole file. */
  readonly sha256: string;
  /** How many `tasks_goal_file` rows hold it; 0 for an empty file. */
  readonly parts: number;
  /** Target of a link. The link is kept, never what it points to. */
  readonly symlink?: string;
  /** Set when the file was too large to copy: the store knows its size and hash, not its bytes. */
  readonly omitted?: true;
  /**
   * Path of the file this is another version of. The store keeps both when a file
   * on disk would have replaced a fuller or a locked one.
   */
  readonly variantOf?: string;
}

/**
 * A DB-persisted, per-agent goal record (survives process restart).
 *
 * Persisted in `tasks.db` under the `tasks_goal` table (Pattern A — single file
 * per scope + domain-prefixed table). Keyed per agent by the resolved
 * `sessionId` + `agentId` from E0 (`resolveSessionIdFromEnv` /
 * `resolveAgentIdFromEnv`) so two concurrent agents never collide on one global
 * row — the session-bleed class this saga exists to kill.
 *
 * @public
 */
export interface GoalRecord {
  /**
   * Stable, content-independent goal id (the idempotency key / primary key in
   * the store). Generated by the store on create.
   */
  readonly id: string;
  /**
   * Resolved session id that owns this goal (from `resolveSessionIdFromEnv`).
   * `null` only for the global-scope / no-session case.
   */
  readonly sessionId: string | null;
  /**
   * Resolved agent handle that owns this goal (from `resolveAgentIdFromEnv`).
   * `null` when spawn did not inject an agent identity.
   */
  readonly agentId: string | null;
  /**
   * Parent goal id when this is a sub-goal, else `null`. Sub-goals let an agent
   * decompose a large intent without losing the turn budget of the parent.
   */
  readonly parentGoalId: string | null;
  /**
   * The kind discriminator + its payload (target task id for task goals).
   * Drives whether the judge takes the evidence path or the LLM-fallback path.
   */
  readonly goalKind: GoalKind;
  /** Human-readable statement of what the agent is trying to achieve. */
  readonly intent: string;
  /**
   * Outstanding, append-only acceptance criteria. The continuation builder
   * embeds these so the agent knows what remains. Append via
   * `appendCriteria` — never mutated in place.
   */
  readonly criteria: readonly string[];
  /** Current lifecycle status. */
  readonly status: GoalStatus;
  /**
   * Maximum number of turns the loop may consume before the goal is abandoned.
   * A hard cap that bounds runaway loops (the protection Claude-Code lacks).
   */
  readonly turnBudget: number;
  /** Turns consumed so far. Never exceeds {@link turnBudget}. */
  readonly turnsUsed: number;
  /**
   * Why the goal was auto-paused, when `status === 'paused'`. `null` otherwise.
   * Set on judge/parse failure so the resume path can surface the cause.
   */
  readonly pausedReason: string | null;
  /**
   * The most recent judge verdict, persisted with the record. `null` before
   * the first judge.
   */
  readonly lastVerdict: GoalJudgeVerdict | null;
  /** Short name for people, when the goal has one. */
  readonly title: string | null;
  /** The run as its engine last recorded it; `null` for a goal without an engine. */
  readonly run: GoalRunCopy | null;
  /** The files this copy holds. */
  readonly files: readonly GoalFileCopy[];
  /** Raised by one with every change of the stored copy. */
  readonly revision: number;
  /** ISO-8601 creation timestamp. */
  readonly createdAt: string;
  /** ISO-8601 last-update timestamp. */
  readonly updatedAt: string;
}

/**
 * The verdict returned by every judge path — evidence-gate-aware OR LLM
 * fallback — for a single goal evaluation.
 *
 * The shape is uniform across both paths (the loop never branches on which
 * judge produced it):
 * - `ok`         — the goal is satisfied right now.
 * - `reason`     — human-readable explanation (embedded into the continuation
 *   nudge so the agent knows WHY it must continue, or why it succeeded).
 * - `impossible` — the goal can NEVER be satisfied (e.g. target task cancelled);
 *   the loop transitions the goal to `impossible` and stops consuming turns.
 *   `impossible` implies `ok === false`.
 * - `evidence`   — optional list of evidence-atom strings (ADR-051) the
 *   evidence judge consulted, for audit/telemetry. Absent on the LLM path.
 *
 * @public
 */
export interface GoalJudgeVerdict {
  /** True when the goal is satisfied. Mutually exclusive with `impossible`. */
  readonly ok: boolean;
  /** Human-readable explanation of the verdict (for the continuation nudge). */
  readonly reason: string;
  /** True when the goal can never be satisfied (terminal `impossible`). */
  readonly impossible: boolean;
  /**
   * Evidence-atom strings the evidence judge inspected (ADR-051). Present only
   * on the task-completion path; omitted by the LLM fallback.
   */
  readonly evidence?: readonly string[];
}

/**
 * Test whether a string is a valid goal target task id (`T` + 1–7 digits).
 *
 * @param value - Candidate task id.
 * @returns `true` when `value` matches {@link GOAL_TARGET_TASK_ID_REGEX}.
 * @public
 */
export function isValidGoalTargetTaskId(value: string): boolean {
  return GOAL_TARGET_TASK_ID_REGEX.test(value);
}
