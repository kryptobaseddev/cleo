/**
 * Durable external-wait contract shared by CLEO and its goal runtime.
 *
 * CLEO owns persistence, evidence ancestry, lease state and resume policy. The
 * OpenGoal host evaluates host-evaluated conditions and reports outcomes. Every
 * timestamp is UTC Unix epoch milliseconds so the descriptor can extend
 * OpenGoal's existing `RunState.wait.until` without a representation change.
 * Host evaluation and polling never start a model turn; only a terminal outcome
 * may resume the goal. Readers retain an unrecognized wait kind as opaque and
 * resolve it to an error outcome instead of guessing its semantics.
 *
 * Types only; evaluation, persistence and resume orchestration live outside
 * `@cleocode/contracts`.
 *
 * @packageDocumentation
 * @module @cleocode/contracts/goal-wait
 * @task T15869
 */

import type { TaskStatus } from './status-registry.js';

/** Current durable external-wait contract version. */
export type GoalWaitContractVersion = 1;

/** Backoff policy applied by the host when a wait remains unresolved. */
export interface GoalWaitCadence {
  /** Minimum delay between evaluations, in milliseconds. */
  minIntervalMs: number;
  /** Maximum delay between evaluations, in milliseconds. */
  maxIntervalMs: number;
  /** Multiplier applied to the previous delay, clamped to the configured bounds. */
  factor: number;
}

/** Durable goal run to resume when a wait reaches a terminal outcome. */
export interface GoalWaitHolder {
  /** Goal identity whose run is waiting. */
  goalSlug: string;
  /** Exact run identity under `goalSlug`, preventing resume into an older run. */
  runId: string;
  /** CLEO task identity associated with the wait. */
  taskId?: string;
  /** Agent session identity associated with the wait. */
  sessionId?: string;
}

/** Fields common to every durable external wait. */
export interface GoalWaitBase {
  /** Contract version carried by the persisted descriptor. */
  version: GoalWaitContractVersion;
  /** Stable wait identity; each `waitId` maps to exactly one holder. */
  waitId: string;
  /**
   * Per-holder compare-and-swap fence checked on every observation and resume.
   * A superseding wait continues this fence instead of restarting it.
   */
  generation: number;
  /** Holder resumed by the terminal outcome. */
  holder: GoalWaitHolder;
  /** UTC epoch-millisecond instant at which this descriptor was created. */
  createdAt: number;
  /** UTC epoch-millisecond instant of the latest evaluation, if one occurred. */
  lastCheckedAt?: number;
  /** Number of condition evaluations already persisted across restarts. */
  checks: number;
  /** Most recent non-terminal evaluation error, if one occurred. */
  lastError?: string;
  /** Next UTC epoch-millisecond instant at which the condition may be evaluated. */
  nextCheckAt: number;
  /** Optional UTC epoch-millisecond deadline after which the wait expires. */
  expiresAt?: number;
  /** Backoff bounds used by the evaluator to schedule the next check. */
  cadence: GoalWaitCadence;
  /** Maximum number of evaluations before expiry, when bounded. */
  maxChecks?: number;
  /** Evaluation owner; `host` is the default and starts no model turns. */
  evaluation: 'host' | 'model';
  /**
   * Host wakeup mechanism; only a terminal outcome starts a goal turn.
   * `event` uses the host's own source, such as AgentMBX or a provider
   * notification; this contract defines no CLEO subscription surface.
   */
  wake: 'poll' | 'event';
  /**
   * Behavior when the observed target identity differs from the recorded identity.
   * `supersede` produces a superseded outcome with a successor wait; `fail`
   * produces an error outcome.
   */
  onIdentityChange: 'supersede' | 'fail';
  /** Human-readable reason the goal is waiting. */
  reason: string;
  /** Previous wait replaced by this descriptor, preserving its audit lineage. */
  supersedesWaitId?: string;
}

/** A wait that resolves at a fixed time without an external resource reference. */
export interface GoalTimerWait extends GoalWaitBase {
  /** Timer condition discriminant. */
  kind: 'timer';
  /** UTC epoch-millisecond instant at which the timer resolves. */
  until: number;
}

/** A wait on a CI run, optionally requiring ancestry from a recorded commit. */
export interface GoalCiWait extends GoalWaitBase {
  /** CI condition discriminant. */
  kind: 'ci';
  /** Provider-specific CI run identity used before a concrete run ID exists. */
  ref: string;
  /** Concrete CI run identity, when the provider has created the run. */
  runId?: string;
  /** Repository in `owner/name` form. */
  repository: string;
  /** Workflow identity used to distinguish the required check family. */
  workflow: string;
  /** Required CI result; red CI fails a wait for `success`. */
  awaits: 'success' | 'completed';
  /** Exact source revision whose run this descriptor observes. */
  headSha: string;
  /** Commit that a qualifying default-branch run must contain. */
  containsCommit?: string;
}

/** A wait for a pull request to merge, close, or reach green checks. */
export interface GoalPrWait extends GoalWaitBase {
  /** Pull-request condition discriminant. */
  kind: 'pr';
  /** Provider-specific pull-request identity. */
  ref: string;
  /** Repository in `owner/name` form. */
  repository: string;
  /**
   * Required pull-request outcome. Closure resolves a wait for `closed` and
   * cancels waits for `merged` or `checks-green`.
   */
  awaits: 'merged' | 'closed' | 'checks-green';
  /** Reviewed head revision, when the wait is bound to one. */
  headSha?: string;
  /** Merge commit retained for downstream evidence matching. */
  containsCommit?: string;
}

/** A wait for an independent review verdict on a pull-request criterion. */
export interface GoalReviewWait extends GoalWaitBase {
  /** Review condition discriminant. */
  kind: 'review';
  /** Provider-specific pull-request identity. */
  ref: string;
  /** Repository in `owner/name` form. */
  repository: string;
  /** Acceptance-criterion alias whose review verdict is awaited. */
  acceptanceCriterion: string;
  /** Required review result; any verdict includes a refusal or changes request. */
  awaits: 'approved' | 'any-verdict';
  /** Reviewed head revision, when the wait is bound to one. */
  headSha?: string;
}

/** A wait on an issue state transition. */
export interface GoalIssueWait extends GoalWaitBase {
  /** Issue condition discriminant. */
  kind: 'issue';
  /** Provider-specific issue identity. */
  ref: string;
  /** Repository in `owner/name` form. */
  repository: string;
  /** Required issue state transition. */
  awaits: 'closed' | 'reopened';
}

/** A wait on an AgentMBX thread or message reaching its required state. */
export interface GoalMbxWait extends GoalWaitBase {
  /** AgentMBX condition discriminant. */
  kind: 'mbx';
  /** Stable AgentMBX thread or message identity. */
  ref: string;
  /** Kind of AgentMBX identity carried by `ref`. */
  refKind: 'thread' | 'message';
  /** Required AgentMBX activity. */
  awaits: 'reply' | 'ack';
}

/** A wait whose implicit target is publication of a release tag. */
export interface GoalReleaseWait extends GoalWaitBase {
  /** Release condition discriminant. */
  kind: 'release';
  /** Repository in `owner/name` form. */
  repository: string;
  /** Release tag whose publication is awaited. */
  tag: string;
}

/** A wait whose implicit target is an answered durable CLEO decision. */
export interface GoalDecisionWait extends GoalWaitBase {
  /** Decision condition discriminant. */
  kind: 'decision';
  /** Stable CLEO decision identity. */
  decisionId: string;
}

/** A wait on a named check at an exact source revision. */
export interface GoalCheckWait extends GoalWaitBase {
  /** Check condition discriminant. */
  kind: 'check';
  /** Repository in `owner/name` form. */
  repository: string;
  /** Provider check name, including checks such as merge-close. */
  checkName: string;
  /** Required check result; a failed check fails a wait for `success`. */
  awaits: 'success' | 'completed';
  /** Exact source revision whose check result is observed. */
  headSha: string;
}

/** A wait on a CLEO task reaching one of its required states. */
export interface GoalTaskWait extends GoalWaitBase {
  /** CLEO-task condition discriminant. */
  kind: 'task';
  /** Stable CLEO task identity. */
  ref: string;
  /** Nonempty target-status set that resolves the wait. */
  awaits: readonly [TaskStatus, ...TaskStatus[]];
}

/** Durable condition an OpenGoal host can evaluate and CLEO can resume from. */
export type GoalExternalWait =
  | GoalTimerWait
  | GoalCiWait
  | GoalPrWait
  | GoalReviewWait
  | GoalIssueWait
  | GoalMbxWait
  | GoalReleaseWait
  | GoalDecisionWait
  | GoalCheckWait
  | GoalTaskWait;

/** A wait as a caller records it: without a generation, the store assigns the next one. */
export type GoalWaitDescriptor<W extends GoalExternalWait = GoalExternalWait> =
  W extends GoalExternalWait ? Omit<W, 'generation'> & { generation?: number } : never;

/** External condition kinds supported by this contract version. */
export type GoalExternalWaitKind = GoalExternalWait['kind'];

/** An unrecognized descriptor retained losslessly for an error outcome. */
export interface GoalUnknownWait {
  /** Unrecognized condition discriminant. */
  kind: string;
  /** Original serialized descriptor, retained without interpreting its fields. */
  raw: string;
  /** Stable wait identity when the unrecognized descriptor carries it. */
  waitId?: string;
  /** Per-holder generation when the unrecognized descriptor carries it. */
  generation?: number;
  /** Holder to resume with the error outcome when it can be identified. */
  holder?: GoalWaitHolder;
}

interface GoalWaitOutcomeBase {
  /** Contract version carried by the persisted outcome. */
  version: GoalWaitContractVersion;
  /** Stable identity of the observed wait. */
  waitId: string;
  /** Per-holder generation observed by the evaluator. */
  generation: number;
  /** UTC epoch-millisecond instant at which the outcome was observed. */
  observedAt: number;
  /** Durable evidence references supporting the outcome. */
  evidence?: readonly string[];
}

/** Durable terminal observation recorded for a wait. */
export type GoalWaitOutcome = GoalWaitOutcomeBase &
  (
    | {
        /** Condition resolved, expired, or was cancelled as defined by its kind. */
        outcome: 'resolved' | 'expired' | 'cancelled';
      }
    | {
        /** Target identity changed and evaluation continues at a successor wait. */
        outcome: 'superseded';
        /** Replacement wait that continues the holder's generation fence. */
        successorWaitId: string;
      }
    | {
        /** Condition completed unsuccessfully, such as red CI awaiting success. */
        outcome: 'failed';
        /** Durable evidence references proving the unsuccessful result. */
        evidence: readonly string[];
      }
    | {
        /** Evaluation failed or the descriptor kind was unrecognized. */
        outcome: 'error';
        /** Terminal evaluation error. */
        error: string;
      }
  );

/**
 * Fenced request to resume a holder from a resolved durable wait.
 *
 * Resume is a compare-and-swap: the winner increments the persisted generation
 * and every competing or replayed attempt is refused.
 */
export interface GoalWaitResumeRequest {
  /** Contract version carried by the resume request. */
  version: GoalWaitContractVersion;
  /** Stable identity of the wait being resumed. */
  waitId: string;
  /** Expected per-holder generation for the compare-and-swap resume attempt. */
  generation: number;
}

/** Refusal returned when a fenced resume attempt is invalid or loses the race. */
export interface GoalWaitResumeRefusal {
  /** Machine-readable resume refusal code. */
  code:
    | 'E_WAIT_STALE_GENERATION'
    | 'E_WAIT_ALREADY_RESUMED'
    | 'E_WAIT_NOT_TERMINAL'
    | 'E_WAIT_ABANDONED';
  /** Current persisted generation after the winning resume attempt. */
  currentGeneration: number;
}
