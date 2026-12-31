/**
 * Merge closes tasks (T14101, owner decision D11209): the contract of the
 * post-merge sweep that records a merged PR's evidence on the tasks its body
 * names and completes them, with no agent step.
 *
 * A PR body names tasks one per line:
 *
 * - `Closes: T#### AC1,AC2` binds those criteria and completes the task once
 *   the criteria every merged PR bound cover all of the task's criteria.
 * - `Refs: T#### AC1` binds those criteria from a PR that delivers part of a
 *   task, and leaves it open.
 *
 * @task T14101
 */

import type { MergedCleanupResult } from './operations/worktree.js';
import type { ReviewCarry } from './review-verdict.js';

/** One `Closes:` / `Refs:` line of a PR body. */
export interface MergeDirective {
  /** `closes` completes the task; `refs` only binds criteria. */
  kind: 'closes' | 'refs';
  /** The task the line names. */
  taskId: string;
  /** Criterion aliases (`AC1`, …) the PR delivers, in the order written. */
  acs: string[];
}

/**
 * What a merged PR says, judged without a task store (the CI job's receipt):
 * its lines, whether its required checks were green on its exact head, and
 * why it closes nothing when it does not.
 */
export interface MergeReceipt {
  /** PR number. */
  prNumber: number;
  /** The merge commit, or null when GitHub reports none. */
  mergeSha: string | null;
  /** The PR's final head. */
  headSha: string | null;
  /** The parsed lines. */
  directives: MergeDirective[];
  /** Malformed `Closes:` / `Refs:` lines, each with the fix. */
  errors: string[];
  /** Whether every required check passed on the PR's head. */
  ciGreen: boolean;
  /** Why CI does not count as green, when it does not. */
  ciReason?: string;
  /** Why the PR closes nothing at all, when it closes nothing. */
  closesNothing?: string;
}

/** What the sweep did, or would do under `dryRun`, for one task of one PR. */
export interface MergeTaskOutcome {
  /** The task. */
  taskId: string;
  /**
   * `closed`: evidence recorded and the task completed. `bound`: a `Refs:`
   * line's criteria recorded, the task left open. `already`: an earlier sweep
   * handled this PR for the task, or the task was already done. `refused`:
   * nothing recorded; `reason` says why. `waiting`: the merge commit's own CI
   * run was cancelled, skipped or has not finished and nothing stands in yet;
   * the PR is re-judged every sweep. `unmapped`: the task is not in this
   * store, a mapping error (the PR may be another project's); nothing is
   * recorded and nothing is posted on the PR (T14711).
   */
  action: 'closed' | 'bound' | 'already' | 'refused' | 'waiting' | 'unmapped';
  /** The criteria the line named. */
  acs: string[];
  /**
   * Why, for `refused` and `already`; for a dry run of an open PR, what would
   * happen; for `closed`, how a later run stood in for a merge commit whose
   * failing tests a later PR proved flaky and fixed, naming that PR (T14696).
   */
  reason?: string;
  /**
   * Every verdict on the PR's head that was recorded on an older head with the same net diff
   * (T14908), in the order recorded: criterion, original head, new head and patch-id.
   */
  carried?: ReviewCarry[];
}

/** The sweep's result for one merged PR. */
export interface MergePrOutcome {
  /** PR number. */
  prNumber: number;
  /** Its merge commit. */
  mergeSha: string | null;
  /** One entry per task the PR names. */
  outcomes: MergeTaskOutcome[];
  /** Why nothing was attempted for this PR (no lines, malformed lines, CI not green). */
  closesNothing?: string;
  /**
   * The PR's attribution receipt, listed beside the outcome (T14252, SHADOW:
   * it changes no outcome); every merged PR gets one, task or not. Absent
   * while the merge's CI is still running.
   */
  attribution?: Pick<MergeAttributionReceipt, 'verdict' | 'claim' | 'reason'>;
}

/**
 * What a merged PR's merge-commit CI shows about the PR itself (T14252), from
 * a test-level first-parent differential: a failure the first parent's run
 * also shows is `disjoint`; one new at the merge is `pr-caused` (or
 * `combination` when the PR head's own run passed that job); a merge whose
 * runs were only cancelled or skipped is `superseded`; a budget tripwire the
 * PR crossed (bundle size, gate-39 module counts, `gen:sdk` drift) over a
 * passing parent is `budget-crossed`; a flaky-quarantine-budget-only failure
 * is `main-health`, never attributed to the merging PR (D11225); no parent
 * observation is `unknown`, never a guess.
 */
export type MergeAttributionVerdict =
  | 'clean'
  | 'superseded'
  | 'disjoint'
  | 'pr-caused'
  | 'combination'
  | 'budget-crossed'
  | 'main-health'
  | 'unknown';

/** One failing merge-commit job and how it was attributed (T14252). */
export interface MergeAttributionFailure {
  /** Job (check run) name. */
  job: string;
  /** Test identities (`<project>:<file>`) that failed it and decided it. */
  tests: string[];
  /**
   * Non-test cause: `flaky-quarantine-budget`, `runner-cancel`, `worker-crash`,
   * `runner-lost`, `job-timeout`, `runner-shutdown` (T14693), `setup`, or
   * `step:<command>`.
   */
  cause: string | null;
  /** This job's verdict. */
  verdict: MergeAttributionVerdict;
  /** Why, naming the parent observation. */
  reason: string;
}

/**
 * The later main run that resolved an `unknown` receipt (T14255): every
 * undecided job passed, without a rerun, on a main commit that contains the
 * change.
 */
export interface MergeAttributionResolution {
  /** What it proves. */
  claim: 'holds-on-main';
  /** The later main commit. */
  sha: string;
  /** How that commit contains the change: it descends from the merge, or carries the same patch. */
  via: 'ancestry' | 'patch-id';
  /** The run attempts judged on it. */
  runs: MergeAttributionRunPin[];
}

/**
 * One workflow run attempt a receipt was judged on (T14253): GitHub keeps
 * only each job's latest attempt on a commit, so the receipt pins which
 * attempt it read and when it completed.
 */
export interface MergeAttributionRunPin {
  /** The workflow run id. */
  runId: number;
  /** Its attempt (1 = the first run, above 1 = a rerun). */
  attempt: number;
  /** When the attempt's last judged job completed, when known. */
  completedAt: string | null;
}

/**
 * The attribution receipt of one merged PR (T14252): computed once per
 * (PR, resolved merge sha) and kept in `.cleo/audit/merge-attribution.jsonl`
 * (a `merge_attribution` audit row on the PR's task points at it). In
 * SHADOW mode (D11224) it is recorded beside the sweep's outcome and changes
 * no closure.
 */
export interface MergeAttributionReceipt {
  /** PR number. */
  prNumber: number;
  /** The PR head the receipt judged. */
  headSha: string | null;
  /** The merge commit. */
  mergeSha: string;
  /** How the merge sha was resolved. */
  resolvedFrom: 'merge-commit';
  /** The merge's first parent, the differential's baseline. */
  parentSha: string | null;
  /**
   * The merge run attempts judged (T14253): each job at its first attempt,
   * unless a later attempt on the same sha passed it.
   */
  mergeRuns: MergeAttributionRunPin[];
  /** The parent run attempts compared: those that had started when the merge job ran (T14253). */
  parentRuns: MergeAttributionRunPin[];
  /** Failing merge-commit jobs, each attributed. */
  failures: MergeAttributionFailure[];
  /**
   * The open `main-over-budget` fix task per budget the PR crossed, filed or
   * found (T14254); absent when it crossed none.
   */
  budgetTasks?: string[];
  /** Why a crossed budget got no fix task (the PR names no task under an epic). */
  budgetTaskSkipped?: string;
  /**
   * How an `unknown` receipt was later resolved (T14255): a completed green
   * run of its undecided jobs on a later main commit containing the change.
   * The verdict stays `unknown`; it never closes a task by itself.
   */
  resolution?: MergeAttributionResolution;
  /** The last later main commit inspected without such a run; the next look starts after it. */
  unresolvedThrough?: string;
  /** The PR's verdict: the most serious of its jobs'. */
  verdict: MergeAttributionVerdict;
  /** What the verdict proves: the change holds on main, or only the head was tested, or nothing. */
  claim: 'holds-on-main' | 'green-at-head' | 'none';
  /** One line naming the deciding job and observation. */
  reason: string;
  /** The rule's version, so a later rule never reads an older receipt as its own. */
  ruleVersion: number;
}

/** Options of `sweepMergedClosures`. */
export interface MergeSweepOptions {
  /** Report what would be recorded; write, complete and comment nothing. */
  dryRun?: boolean;
  /** Ignore the throttle (`cleo release` always passes it). */
  force?: boolean;
  /** Only PRs merged at or after this ISO time (default: the last sweep's high-water mark). */
  since?: string;
  /** Only these PRs (implies `force`). An open PR gets its `cleo/merge-close` status refreshed; a merged one is applied. */
  prNumbers?: number[];
  /**
   * When another sweep holds the lock, retry for up to this many ms instead of giving up (T14817).
   * A recorded verdict's refresh sets it, so the refresh is never dropped.
   */
  waitForLockMs?: number;
  /**
   * The waiting place `claimMergeRefresh` gave this one-PR refresh (T16493). The refresh gives it
   * up once it holds the sweep lock, before it reads a verdict.
   */
  refreshToken?: string;
  /**
   * Post the open PR's `cleo/merge-close` status even when the posted-status cache says it is
   * current (`cleo merge-close --pr N`, T14878). Under `dryRun` the PR is judged, nothing posted.
   */
  forceStatus?: boolean;
}

/** What the sweep did with open `macos-regression` issues (T14104). */
export interface MacosRegressionSync {
  /** Tasks created for newly seen issues (under `dryRun`: issue URLs that would get one). */
  created: string[];
  /** Issue URLs closed because their task is done. */
  closedIssues: string[];
  /** Why the issues were not read. */
  skippedReason?: string;
}

/** The newest release's provenance reconcile, run by the sweep (T14102). */
export interface MergeSweepReconcile {
  /** The release version, or null when there is none. */
  version: string | null;
  /** What happened. */
  action: 'reconciled' | 'already' | 'unpublished' | 'none' | 'failed';
  /** Why, when it did not reconcile. */
  reason?: string;
}

/** The other upkeep one sweep runs after the closures, inside the same claim. */
export interface MergeSweepHooks {
  /** Task ids flagged `docs-update` for docs a merged change left stale (T14111). */
  docsRot?: string[];
  /** `macos-regression` issues turned into tasks, and closed when their task is done (T14104). */
  macosRegression?: MacosRegressionSync;
  /** The newest release's reconcile (T14102); skipped under `dryRun`. */
  reconcile?: MergeSweepReconcile;
  /**
   * Worktrees, branches and nested copies merged work left behind, removed
   * per applied PR (T14142). On by default; `CLEO_MERGE_SWEEP_CLEANUP=0` turns
   * off this merge-sweep step only, and CI never runs it. Closing a task still
   * removes its worktree; `worktree.holdRemoval` stops every automatic removal.
   */
  cleanup?: MergedCleanupResult[];
  /**
   * Worker process groups (or pids) signalled for the tasks a merged PR closed
   * (T14805): the same per-task worker stop `cleo complete` runs.
   */
  workersEnded?: number[];
  /**
   * One receipt per task a merged PR retired (T15063): its worker stopped, its
   * worker sessions ended and its worktree disposed. Under `dryRun` the plan,
   * with nothing signalled, ended or removed.
   */
  lifecycle?: MergeLifecycleReceipt[];
}

/**
 * What the merge sweep did when a merged PR finished a task (T15063): the end
 * of the task's worker, sessions and worktree. Stored as a `merge_lifecycle`
 * audit row per (PR, task) once every step completed (never under `dryRun`); a
 * stored receipt is never redone.
 */
export interface MergeLifecycleReceipt {
  /** The merged PR. */
  prNumber: number;
  /** The task it finished. */
  taskId: string;
  /** True when this is a plan: nothing was signalled, ended or removed. */
  dryRun: boolean;
  /** Worker process groups (or pids) signalled, each proven the task's own worker. */
  workersSignalled: number[];
  /** Spawned worker sessions of the task that were ended (never a lead's, a human's or the caller's). */
  sessionsEnded: string[];
  /** The task's worktree: removed (via `disposeWorktree`), or kept and why. Absent when none was found. */
  worktree?: { path: string; removed: boolean; reason: string };
  /** Why worktree cleanup did not run (opted out, CI, or it failed). */
  cleanupSkipped?: string;
  /**
   * Steps that failed, or a worktree that was kept (T15063). No receipt is
   * stored for such a task; the next sweep that reads the PR retries it.
   */
  pending?: string[];
}

/** Details of a stale merge-sweep lock reclaimed when starting a sweep (T14616). */
export interface MergeSweepReclaimedLock {
  /** Previous holder PID recorded in the lock, or `null` when unrecognized. */
  pid: number | null;
  /** Previous holder host recorded in the lock, or `null` when absent. */
  host: string | null;
  /** Why the previous lock was reclaimed. */
  reason: 'pid-dead' | 'pid-reused' | 'stale-heartbeat';
  /** Age of the reclaimed lock in milliseconds at reclaim time. */
  ageMs: number;
}

/** Result of `sweepMergedClosures` / `cleo done --from-merge`. */
export interface MergeSweepResult {
  /** False when the sweep did not run: throttled, `gh` unavailable, or offline. */
  swept: boolean;
  /** Why it did not run. */
  skippedReason?: string;
  /**
   * Stale merge-sweep lock reclaimed when this sweep acquired `.cleo/merge-sweep.lock`
   * (T14616): dead holder PID, recycled PID (mismatched process start time), or expired
   * heartbeat backstop. Omitted when the lock was uncontested.
   */
  reclaimedLock?: MergeSweepReclaimedLock;
  /** Whether this was a dry run. */
  dryRun: boolean;
  /** Each merged PR considered, oldest merge first. */
  prs: MergePrOutcome[];
  /** Tasks completed (under `dryRun`: that would be). */
  closed: string[];
  /** Tasks with criteria bound by `Refs:`, left open. */
  bound: string[];
  /** Tasks nothing was recorded for, with the reason. */
  refused: Array<{ taskId: string; prNumber: number; reason: string }>;
  /** Task outcomes waiting on their merge commit's CI (re-judged every sweep). */
  waiting: number;
  /** Cancelled or skipped merge-commit CI runs this sweep reran (once per merge commit, ever). */
  reran: number;
  /**
   * Set when more PRs merged than one sweep's page budget reads: `read` PRs
   * were processed, and those merged in `[unreadSince, unreadBefore]` are read
   * first by the next sweep (never skipped).
   */
  truncated?: { read: number; unreadSince: string; unreadBefore: string };
  /**
   * The pre-merge check of open PRs carrying Closes:/Refs: lines (T14122):
   * the `cleo/merge-close` status each head got, and why when it failed.
   */
  openChecks?: Array<{
    prNumber: number;
    headSha: string;
    /**
     * `unmapped`: no named task is in this store, so no verdict was posted;
     * a status this store posted earlier on the PR is superseded by a
     * neutral `pending` one, never left standing (T14711).
     * `pending`: a named criterion or reviewer still waits for a verdict on
     * this head; `failure` is reserved for a refused or unmet criterion, so a
     * merge watcher can treat it as a real red (T15041).
     */
    state: 'success' | 'failure' | 'pending' | 'unmapped';
    description: string;
    /** Named task ids this store does not hold: a mapping note, never a failure (T14711). */
    unmapped?: string[];
  }>;
  /** The upkeep run in the same sweep, when any ran. */
  hooks?: MergeSweepHooks;
  /**
   * Targeted PRs whose `cleo/merge-close` refresh was skipped or failed, with why (T14878).
   * Each is also a line of the project's `.cleo/logs/merge-close-refresh.jsonl` (not under `dryRun`).
   */
  refreshSkips?: Array<{ prNumber: number; reason: string }>;
}

/** What `cleo merge-close --pr N` refreshed, or why nothing was (T14878). */
export type MergeCloseRefreshResult =
  | {
      /** The open PR's status was judged (and, unless `dryRun`, posted on its head). */
      refreshed: true;
      prNumber: number;
      /** Whether this was a dry run (judged, nothing posted). */
      dryRun: boolean;
      /** The open PR's check: state, description and head. */
      openCheck?: NonNullable<MergeSweepResult['openChecks']>[number];
      /** The merged PR's applied outcome. */
      merged?: MergePrOutcome;
      /** Stale merge-sweep lock reclaimed before this refresh ran, if any (T14616). */
      reclaimedLock?: MergeSweepReclaimedLock;
    }
  | {
      /** Nothing was refreshed. */
      refreshed: false;
      prNumber: number;
      /** Why. */
      reason: string;
      /** The command or step that fixes it. */
      fix: string;
    };
