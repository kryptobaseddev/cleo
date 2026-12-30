/**
 * Goal domain operations: read a project's goals over a host (T16332).
 *
 * All operations are queries. Starting, closing or approving a goal is not an
 * operation here.
 *
 * @task T16332
 */

import type {
  GoalContract,
  GoalContractIssue,
  GoalDriver,
  GoalStatusReport,
} from '../goal-contract.js';
import type {
  GoalRuntimeCriterion,
  GoalRuntimeRunStatus,
  GoalRuntimeStatus,
} from '../goal-runtime.js';

/** Project goals can be read by slug without a host session. */
export interface GoalListParams {
  /** Restrict the result to one project goal. */
  slug?: string;
}

/** A live run without session details, check output or verdicts. */
export interface ProjectGoal extends Pick<GoalDriver, 'driven' | 'lastTurnAt' | 'quietSince'> {
  /** Project-local goal name. */
  slug: string;
  /** Contract title or the slug when no display title is available. */
  title: string;
  /** Runtime state, draft, unreadable or linked when a goal contains a symlink. */
  state: string;
  /** Only counts reported for this exact run. */
  progress: { proven: number; total: number } | null;
  /** Recorded harness, when available. */
  harness: string | null;
  /** Agent that started the run, if recorded. */
  startedBy: string | null;
  /** Agent driving this run, only when the current binding identifies one. */
  holder: string | null;
}

/** Bounded view of the enrolled project's live goals. */
export interface GoalListResult {
  /** Project view schema version. */
  version: 1;
  /** Independent of the caller's session. */
  view: 'project';
  /** Matches before applying the response cap, including unreadable runs. */
  total: number;
  /** Whether more goals matched than fit. */
  truncated: boolean;
  /** Goals in slug order. */
  goals: ProjectGoal[];
}

/** Parameters for `goal.status` and `goal.progress`. */
export interface GoalReadParams {
  /** Only goals serving this task. */
  taskId?: string;
}

/** The run in `goal.status`: no judge's note on a criterion and no verdict lines. */
export interface GoalStatusRun extends Omit<GoalRuntimeStatus, 'criteria' | 'verdict'> {
  /** Every criterion and invariant. */
  readonly criteria: readonly Omit<GoalRuntimeCriterion, 'detail'>[];
  /** The last verdict; `null` before the first one. */
  readonly verdict: Omit<NonNullable<GoalRuntimeStatus['verdict']>, 'lines'> | null;
}

/**
 * Result of `goal.status`: what `cleo goal status` reports, without the check
 * output that only the local command shows. The fields are named, so that a new
 * field of the local report reaches a host only when it is added here.
 */
export interface GoalStatusResult
  extends Pick<GoalStatusReport, 'runtime' | 'install' | 'goals' | 'continuationWarning'> {
  /** The live run, else the newest finished one; `null` when there is none. */
  live: GoalStatusRun | null;
}

/** One criterion or invariant of a run, as `goal.progress` lists it. */
export interface GoalProgressCriterion {
  /** Criterion id (`C1`). */
  id: string;
  /** What must be true. */
  statement: string;
  /** `pass` when met; otherwise the runtime's state for it. */
  status: string;
  /** Whether the goal needs it. */
  essential: boolean;
  /** Whether it must hold throughout the run. */
  invariant: boolean;
}

/** The live run, else the newest finished one, without evidence and verdict text. */
export interface GoalProgressRun {
  /** Goal slug. */
  goal: string;
  /** Run id. */
  runId: string | null;
  /** Goal title. */
  title: string;
  /** Run state. */
  status: GoalRuntimeRunStatus;
  /** Why the run is in that state, when the runtime says. */
  reason: string | null;
  /** Harness driving the run; `null` when the runtime does not record it. */
  harness: string | null;
  /** CLEO tasks the goal serves; empty when its `goal.yaml` is gone. */
  tasks: string[];
  /** Turns taken. */
  turn: number;
  /** Criteria met. */
  proven: number;
  /** Criteria in total. */
  total: number;
  /** Every criterion and invariant. */
  criteria: GoalProgressCriterion[];
  /** Id of the first essential criterion not met; `null` when none is left or the run ended. */
  next: string | null;
  /** Used share of the run budget, 0 to 1. */
  budgetRatio: number;
  /** What blocks the run, when something does. */
  blocker: string | null;
  /** Last change, epoch milliseconds. */
  updatedAt: number;
}

/** Result of `goal.progress`. */
export interface GoalProgressResult {
  /** Whether the CLEO Goal runtime is installed on the host. */
  runtime: 'installed' | 'not-installed';
  /** The run, or `null` when the project (or task) has none. */
  run: GoalProgressRun | null;
  /** Why the harness cannot continue the run, or why that is unproven, and how to proceed. */
  continuationWarning?: string;
}

/** Parameters for `goal.draft.show`. */
export interface GoalDraftShowParams {
  /** Goal slug, as `goal.status` lists it. */
  slug: string;
}

/** Result of `goal.draft.show`: a drafted goal's contract. */
export interface GoalDraftShowResult {
  /** Goal slug. */
  slug: string;
  /** CLEO tasks the goal serves. */
  tasks: string[];
  /** SHA-256 of the `goal.yaml`, the lock a run started from it carries. */
  lock: string;
  /** The contract; `null` when an issue refuses it. */
  contract: GoalContract | null;
  /** Errors and warnings found in it. */
  issues: GoalContractIssue[];
}
