/**
 * Durable external-wait contract shared by CLEO and its goal runtime.
 *
 * CLEO owns persistence, evidence ancestry, lease state and resume policy. The
 * goal runtime evaluates the condition and reports an outcome. Every timestamp
 * is Unix epoch milliseconds so the descriptor can extend OpenGoal's existing
 * `RunState.wait.until` without a representation change.
 *
 * Types only; evaluation, persistence and resume orchestration live outside
 * `@cleocode/contracts`.
 *
 * @packageDocumentation
 * @module @cleocode/contracts/goal-wait
 * @task T15869
 */

/** Current durable external-wait contract version. */
export type GoalWaitContractVersion = 1;

/** Fields common to every durable external wait. */
export interface GoalWaitBase {
  /** Contract version carried by the persisted descriptor. */
  version: GoalWaitContractVersion;
  /** Stable identity of this wait, independent of the condition target. */
  waitId: string;
  /** Monotonic fence checked on every observation and resume attempt. */
  generation: number;
  /** Next epoch-millisecond instant at which the condition may be evaluated. */
  nextCheckAt: number;
  /** Optional epoch-millisecond wake deadline for timer-backed reevaluation. */
  until?: number;
  /** Human-readable reason the goal is waiting. */
  reason: string;
  /** Previous wait replaced by this descriptor, preserving its audit lineage. */
  supersedesWaitId?: string;
}

/** A wait that resumes after a timer without an external resource reference. */
export interface GoalTimerWait extends GoalWaitBase {
  /** Timer condition discriminant. */
  kind: 'timer';
}

/** A wait on a CI run, optionally requiring ancestry from a recorded commit. */
export interface GoalCiWait extends GoalWaitBase {
  /** CI condition discriminant. */
  kind: 'ci';
  /** Provider-specific CI run identity. */
  ref: string;
  /** Repository in `owner/name` form. */
  repository: string;
  /** Workflow identity used to distinguish the required check family. */
  workflow: string;
  /** Exact source revision whose run this descriptor observes. */
  headSha: string;
  /** Commit that a qualifying default-branch run must contain. */
  containsCommit?: string;
}

/** A wait for a pull request to merge or reach another recorded merge state. */
export interface GoalPrWait extends GoalWaitBase {
  /** Pull-request condition discriminant. */
  kind: 'pr';
  /** Provider-specific pull-request identity. */
  ref: string;
  /** Repository in `owner/name` form. */
  repository: string;
  /** Reviewed head revision, when the wait is bound to one. */
  headSha?: string;
  /** Merge commit retained for downstream evidence matching. */
  containsCommit?: string;
}

/** A wait on an issue state transition. */
export interface GoalIssueWait extends GoalWaitBase {
  /** Issue condition discriminant. */
  kind: 'issue';
  /** Provider-specific issue identity. */
  ref: string;
  /** Repository in `owner/name` form. */
  repository: string;
}

/** A wait on a CLEO task reaching its required non-terminal or terminal state. */
export interface GoalTaskWait extends GoalWaitBase {
  /** CLEO-task condition discriminant. */
  kind: 'task';
  /** Stable CLEO task identity. */
  ref: string;
}

/** Durable condition a goal runtime can evaluate and CLEO can resume from. */
export type GoalExternalWait =
  | GoalTimerWait
  | GoalCiWait
  | GoalPrWait
  | GoalIssueWait
  | GoalTaskWait;

/** External condition kinds supported by this contract version. */
export type GoalExternalWaitKind = GoalExternalWait['kind'];
