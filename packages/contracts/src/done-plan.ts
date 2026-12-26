/**
 * Contracts for the read-only `cleo done --plan` evidence planner.
 *
 * The planner derives, without executing a tool or writing a row, the
 * evidence `cleo done` would record for each required verification gate:
 * the implemented change set and where it came from, the tool runs and
 * whether each already has a fresh cached result, which acceptance criteria
 * map to evidence deterministically, and the blockers in the order an agent
 * must clear them.
 *
 * Spec: `verify-streamlined-design` §3.2 and §7 step 1-2.
 *
 * @task T12623
 * @task T12624
 */

import type { WorktreeIntegrationPlan } from './branch-lock.js';
import type { ClosureWaiver, VerificationGate } from './task.js';

/**
 * Where a task's implemented change set was found, first match wins.
 *
 * - `pr` — a merged PR that cites the task; files read from its merge commit.
 * - `branch` — the unmerged task branch diffed against its merge-base with
 *   origin's default branch.
 * - `docs` — attached documents and linked decisions of a research, spike or
 *   documentation task.
 * - `commit` — an explicit commit (`cleo done --commit <sha>`, T13799) that
 *   landed on the default branch; files read from its first-parent diff.
 * - `none` — nothing references the task yet.
 */
export type ChangeSetSource = 'pr' | 'branch' | 'docs' | 'commit' | 'none';

/**
 * How the repository the change set was read from was chosen.
 *
 * - `declared` — `CLEO_EVIDENCE_GIT_ROOT`, `GIT_WORK_TREE` or
 *   `evidence.gitRoot`; outranks every inference.
 * - `invocation-worktree` — the caller's own worktree of this project.
 * - `task-worktree` — the task's registered worktree, used when invoked from
 *   the main checkout.
 * - `store` — the CLEO store root or its single child checkout.
 */
export type ChangeSetRootSource = 'declared' | 'invocation-worktree' | 'task-worktree' | 'store';

/** One concrete, runnable next step. */
export interface DoneNextStep {
  /** Shell command the agent runs next. */
  command: string;
  /** Why this step clears the blocker. */
  why: string;
}

/**
 * Blocker vocabulary, in the order the planner reports them.
 *
 * @see DONE_PLAN_BLOCKER_ORDER in core for the ranking.
 */
export type DonePlanBlockerCode =
  | 'git-root'
  | 'dirty-tree'
  | 'no-change-set'
  | 'pr-ambiguous'
  | 'pr-unverified'
  | 'pr-stacked'
  | 'pr-reverted'
  | 'merge-commit-missing'
  | 'decision-missing'
  | 'tool-unresolved'
  | 'tool-failed'
  | 'typed-gate-failed'
  | 'typed-gate-not-run'
  | 'test-run-needed'
  | 'qa-run-needed'
  | 'ac-mapping-needed'
  | 'manual-gate'
  /** A required gate is not passed and `cleo done` cannot derive its evidence (T14036). */
  | 'gate-not-derivable'
  /** A `depends` edge points at a task that is not terminal; complete refuses (T14036). */
  | 'dependency-unresolved'
  | 'epic-rollup'
  /**
   * A cancelled child of the task needs an audited
   * `--waive-cancelled-children "<reason>"` (or a done replacement) before the
   * parent closes; the rollup itself counts it as settled (T14426, T14266).
   */
  | 'cancelled-child-waiver'
  | 'run-from-worktree'
  | 'checkout-required'
  | 'evidence-refused'
  /** Local evidence needs a current, independent met verdict on every criterion. */
  | 'review-required'
  | 'completion-refused';

/** A reason `cleo done` would stop, with exactly one next step. */
export interface DonePlanBlocker {
  /** Stable machine code. */
  code: DonePlanBlockerCode;
  /** Human-readable statement of what is missing. */
  message: string;
  /** The one next step that clears it. */
  next: DoneNextStep;
  /** Original evidence error code when the blocker wraps a validator refusal. */
  cause?: string;
  /** The verification gate the blocker holds back, when it is one gate's (T13795). */
  gate?: VerificationGate;
}

/** A merged PR that cites the task. */
export interface ChangeSetPrCandidate {
  /** PR number. */
  prNumber: number;
  /** PR title. */
  title: string;
  /** Head branch the PR merged from. */
  headRefName: string;
}

/** A document attached to a research, spike or documentation task. */
export interface ChangeSetDoc {
  /** Attachment or blob identifier. */
  id: string;
  /** Stable slug, when the doc has one. */
  slug: string | null;
  /** Store-relative path of the bytes the `files:` atom will hash. */
  path: string;
}

/**
 * The implemented change set derived for one task.
 *
 * `implementedEvidence` is the atom string the existing ADR-051 validators
 * receive unchanged; there is no second validation path.
 */
export interface TaskChangeSet {
  /** Where the change set came from. */
  source: ChangeSetSource;
  /** Absolute path of the repository every git and gh call ran in. */
  executionRoot: string;
  /** Why {@link executionRoot} was chosen. */
  rootSource: ChangeSetRootSource;
  /**
   * Component PR whose change the (integration) `prNumber` landed on the
   * default branch (T12671). Evidence is then `pr:<component>@<prNumber>`.
   */
  componentPrNumber?: number;
  /** Merged PR number (`source === 'pr'`). */
  prNumber?: number;
  /** Final PR head used to check independent verdicts, distinct from the merge commit. */
  prHeadSha?: string;
  /**
   * Verified merge commit the files were read from (`source === 'pr'`). For a
   * stacked PR this is the BASE PR's merge into the default branch.
   */
  mergeCommitSha?: string;
  /**
   * Set when the task's PR merged into another branch (a stacked PR) and the
   * task is attributed to that branch's own PR once it reached the default
   * branch.
   */
  stackedOn?: { baseRef: string; basePrNumber?: number };
  /** Branch tip commit (`source === 'branch'`), or the explicit commit (`source === 'commit'`). */
  commitSha?: string;
  /** Ref that was diffed (`HEAD` or `task/<id>`), for `source === 'branch'`. */
  headRef?: string;
  /** Default branch ref the merge-base or ancestry was taken against (`origin/main` or local `main`). */
  baseRef?: string;
  /** Whether {@link baseRef} resolved from `origin` or a local-only repository (T15353). */
  baseRefMode?: DefaultBranchMode;
  /** Human-readable reason explaining how {@link baseRef} was resolved (T15353). */
  baseRefReason?: string;
  /** Merge-base commit between {@link baseRef} and {@link headRef}. */
  mergeBase?: string;
  /** Repo-relative paths that still exist in the change set (the `files:` atom). */
  files: string[];
  /** Repo-relative paths the change set deleted; listed in the receipt, never in `files:`. */
  deletedFiles: string[];
  /** Attached docs (`source === 'docs'`). */
  docs: ChangeSetDoc[];
  /** Decision IDs linked to the task (`source === 'docs'`). */
  decisions: string[];
  /** Every merged PR that cited the task, before disambiguation. */
  candidates: ChangeSetPrCandidate[];
  /**
   * D11151: the task's OTHER own-branch PRs when it shipped across several,
   * oldest first. Each is recorded as its own `implemented` attempt before the
   * primary (latest) PR, which is what the stored gate evidence ends up citing.
   */
  additionalPrs?: Array<{
    prNumber: number;
    mergeCommitSha?: string;
    files: string[];
    deletedFiles: string[];
    implementedEvidence: string | null;
  }>;
  /** Planned `implemented` atoms (without `satisfies:`), or null when none derive. */
  implementedEvidence: string | null;
  /** Blockers found while deriving the change set. */
  blockers: DonePlanBlocker[];
  /** Non-blocking observations, e.g. PR discovery that could not reach `gh`. */
  warnings: string[];
  /**
   * The merged-PR lookup failed (e.g. `gh` unavailable), so a non-PR change set
   * does not prove the change is unmerged (T12656).
   */
  prDiscoveryFailed?: boolean;
  /**
   * Whether the task's PR has merged to the default branch, as the PR lookup
   * found it — independent of `source` (T12656 review): a merged PR whose
   * `pr:` check was refused still falls back to the task branch, and the
   * branch outlives a squash merge. Absent when no PR was examined.
   */
  mergeState?: ChangeSetMergeState;
}

/** Whether a task's change has merged to the default branch. */
export type ChangeSetMergeState = 'merged' | 'unmerged' | 'unknown';

/** Whether a default branch ref came from `origin` or a local-only repository (T15353). */
export type DefaultBranchMode = 'origin' | 'local';

/**
 * Local-ancestry completion mode recorded when a no-remote git repository
 * proves default-branch ancestry locally without a remote merge-status lookup (T15353).
 */
export interface LocalAncestryMode {
  /** Always `'local-ancestry'` when resolved in a remote-less git repository. */
  mode: 'local-ancestry';
  /** Local default branch used for ancestry and change-set resolution (e.g. `'main'`). */
  defaultBranch: string;
  /** Why {@link defaultBranch} was chosen (e.g. from `init.defaultBranch` or existing `main`). */
  reason: string;
  /** Local merge or landing commit on {@link defaultBranch}, when the change landed. */
  mergeCommitSha?: string;
}

/** Planned state of one verification gate. */
export interface DonePlanGate {
  /** Gate name. */
  gate: VerificationGate;
  /** Whether the project's verification policy requires it. */
  required: boolean;
  /** Whether the task already has the gate recorded as passed. */
  passed: boolean;
  /** Planned `--evidence` string (with `satisfies:`), or null when nothing is planned. */
  evidence: string | null;
}

/**
 * Cache state of a tool run the plan needs.
 *
 * - `fresh-pass` / `fresh-fail` — an ADR-061 cache entry exists for the
 *   current HEAD, dirty fingerprint and execution root.
 * - `miss` — `cleo done` would run the tool.
 * - `not-applicable` — the resolver says the tool does not apply here.
 * - `unresolved` — no command resolves for the tool.
 */
export type DonePlanToolCacheState =
  | 'fresh-pass'
  | 'fresh-fail'
  | 'miss'
  | 'not-applicable'
  | 'unresolved';

/** One tool run a gate needs. The planner never executes it. */
export interface DonePlanToolRun {
  /** Canonical tool name used in the `tool:` atom. */
  tool: string;
  /** Gate the result satisfies. */
  gate: VerificationGate;
  /** Resolved command line, or null when unresolved. */
  command: string | null;
  /** Resolver source (`project-context`, `language-default`, …). */
  source: string | null;
  /** Cache state for the current tree. */
  cache: DonePlanToolCacheState;
  /** Cached exit code, when an entry exists. */
  exitCode?: number;
  /** When the cached result was captured. */
  capturedAt?: string;
  /** Resolver refusal reason, when unresolved or not applicable. */
  reason?: string;
}

/** Stored result of a typed acceptance gate. The planner never runs it. */
export interface DonePlanTypedGate {
  /** Criterion alias (`AC<n>`). */
  alias: string;
  /** Typed gate kind. */
  kind: string;
  /** Requirement id, when the gate declares one. */
  req?: string;
  /**
   * Latest stored result; `not-run` when none is stored, or when a stored pass
   * would not stand. `cached` (T14138): nothing is stored, but the evidence
   * cache holds a pass for this tree and environment (from `cleo verify
   * --run`), which the next evidence write binds without running the gate.
   */
  status: 'pass' | 'fail' | 'not-run' | 'cached';
  /** When the cached pass was recorded (`cached` only). */
  cachedAt?: string;
  /**
   * Why a `not-run` gate's cache entry did not match: the key part that moved
   * since the last cached pass (HEAD, dirty fingerprint, tree, inputs or
   * environment), when a recent entry explains it (T14138).
   */
  cacheMiss?: string;
  /**
   * Why a `not-run` gate cannot proceed: the refusal `cleo complete` would
   * raise for a stored pass from this tree and environment (T14063), or why
   * `probeTypedGateCache` reported the gate's cache unavailable (T15860).
   */
  reason?: string;
  /**
   * Command that re-binds a refused stored pass without re-running the test
   * suite (T14063), or remediation guidance when a gate's inputs cannot be
   * captured (T15860).
   */
  fix?: string;
  /**
   * The gate is advisory: it never blocks `cleo done` or the merge sweep, and
   * the plan only reports its status (T14484).
   */
  advisory?: boolean;
  /**
   * How the merge commit's green CI proved this `pass` (T14484): the merge
   * sweep, with `evidence.ciSatisfies` on, found the gate's test file passing
   * in the vitest results artifact of a test job that succeeded on the merge
   * commit. No local run is owed.
   */
  ci?: string;
}

/**
 * Why an acceptance criterion is (or is not) linked automatically.
 *
 * - `typed-gate` — the criterion is a typed gate with a stored passing result.
 * - `files-in-diff` — every repo path the criterion names is in the change set.
 * - `agent` — the agent named it with `--satisfies`.
 * - `recorded` — already linked by gate evidence the task has recorded.
 * - `none` — no deterministic coverage; the agent must answer.
 */
export type DonePlanAcBasis = 'typed-gate' | 'files-in-diff' | 'agent' | 'recorded' | 'none';

/** Mapping of one acceptance criterion to gate evidence. */
export interface DonePlanAcMapping {
  /** Criterion alias (`AC<n>`). */
  alias: string;
  /** Canonical criterion UUID. */
  id: string;
  /** Criterion text. */
  text: string;
  /** Whether the criterion is linked, by any {@link DonePlanAcBasis} other than `none`. */
  mapped: boolean;
  /** Gates whose planned evidence carries `satisfies:` for this criterion. */
  gates: VerificationGate[];
  /** Why it is or is not linked. */
  basis: DonePlanAcBasis;
  /** Repo paths the criterion names (for `files-in-diff` and its misses). */
  files?: string[];
}

/**
 * Result of `deriveTaskEvidence` / `cleo done <id> --plan`.
 *
 * Read-only by construction: the planner records nothing and executes no tool
 * or typed gate. `commands` are the calls `cleo done` would issue, spelled as
 * the existing verbs so every one is runnable today.
 */
export interface DonePlan {
  /** Task the plan is for. */
  taskId: string;
  /** Directory the commands must run from (the change set's execution root). */
  runFrom: string;
  /** The derived change set. */
  changeSet: TaskChangeSet;
  /** Every evidence gate the plan covers, required or already passed. */
  gates: DonePlanGate[];
  /** Tool runs the required gates need. */
  toolRuns: DonePlanToolRun[];
  /** Typed acceptance gates and their stored results. */
  typedGates: DonePlanTypedGate[];
  /** Per-criterion mapping. */
  acMapping: DonePlanAcMapping[];
  /** Aliases of criteria that need `--satisfies` from the agent. */
  needsSatisfies: string[];
  /** Blockers, ordered: the first is the one to clear first. */
  blockers: DonePlanBlocker[];
  /** Closure waivers on the task (T14812); each cleared its blocker. */
  waivers?: ClosureWaiver[];
  /**
   * D11151: `implemented` evidence (with its criterion links) for each of the
   * task's earlier own-branch PRs, recorded as separate attempts before the
   * primary gate write.
   */
  additionalImplemented?: string[];
  /** Runnable commands, in order, that record the gates and complete the task. */
  commands: string[];
  /** True when no blocker remains and `commands` would succeed as planned. */
  ready: boolean;
  /**
   * Why the plan is not ready when no blocker says so (T14095): the task is
   * already done, or there is no command to run. A plan with `ready: false`
   * always carries a blocker or this reason.
   */
  readyReason?: string;
  /** The single next step: the first blocker's, or the first command. */
  next: DoneNextStep | null;
  /**
   * What completion will do with the task's worktree branch (T14053), decided
   * by the same function `cleo complete` runs, from local refs only.
   */
  integration?: WorktreeIntegrationPlan;
  /**
   * Untracked files the change's evidence leaves out (T14125): scope is the
   * task's commits against the base plus uncommitted tracked edits (staged
   * and `git add -N` files included), never a stray file in the checkout.
   */
  untrackedSetAside?: string[];
}

/** One tool `cleo done` ran (or reused from the ADR-061 cache) before recording. */
export interface DoneToolResult {
  /** Canonical tool name. */
  tool: string;
  /** Gate the result satisfies. */
  gate: VerificationGate;
  /** Exit code of the run. */
  exitCode: number | null;
  /** Whether the result came from the ADR-061 cache. */
  cacheHit: boolean;
  /** Wall-clock duration of the run (0 for a cache hit). */
  durationMs: number;
}

/**
 * Successful `cleo done` / `cleo verify --auto` write: every required gate the
 * task lacked, recorded in one transaction through the existing validators.
 * Completion (for `cleo done`) is reported by the caller alongside it.
 */
export interface DoneRecordResult {
  /** Task the gates were recorded for. */
  taskId: string;
  /** Gates this call recorded, in gate order. */
  recordedGates: VerificationGate[];
  /** Required gates that were already passed and left untouched. */
  alreadyPassed: VerificationGate[];
  /** Tool runs performed or reused before the write. */
  toolResults: DoneToolResult[];
  /** Typed acceptance gates executed before the write (0 when the task has none). */
  typedGateCount: number;
  /** Whether all required gates are now passed. */
  verificationPassed: boolean;
  /** The plan the write was derived from. */
  plan: DonePlan;
}

/** Details of an `E_DONE_BLOCKED` failure: one blocker, one next step. */
export interface DoneBlockedDetails {
  /** The blocker that stopped `cleo done`. */
  blocker: DonePlanBlockerCode;
  /** Original error code (e.g. `E_EVIDENCE_TOOL_FAILED`), when one exists. */
  cause?: string;
  /** The one next step. */
  next: DoneNextStep;
  /** Gates already recorded before a completion refusal (empty otherwise). */
  recordedGates: VerificationGate[];
  /** The plan, for tooling. */
  plan: DonePlan;
}

/** A test file a covering test-run report must run, and why. */
export interface OwedTestFile {
  /** Repo-relative test file. */
  file: string;
  /** Why the binding requires it. */
  reason: string;
}

/** An affected package a covering report must run at least one test file of. */
export interface OwedTestPackage {
  /** Workspace package name. */
  name: string;
  /** Changed itself, or depends on a changed package. */
  reason: 'changed' | 'depends on a changed package';
  /** Test files of this package the change adds or edits (the natural choice). */
  changedTestFiles: string[];
}

/**
 * The tests a task's change owes, as the `test-run:` binding and
 * `cleo done --plan` enforce them (T13795).
 *
 * - `targeted`: a passing report of every `files` entry plus at least one test
 *   file of every `packages` entry binds (config files and typecheck-only
 *   dependents are owed their own results).
 * - `full`: the change is workspace-wide; only `tool:test` (or `ci:<pr>`) binds.
 * - `none`: no changed path to judge (no origin default branch, or no change).
 */
export interface TaskTestPlan {
  /** Changed paths judged, or null when none could be read. */
  changedPaths: string[] | null;
  /** How the change can be tested. */
  scope: 'targeted' | 'full' | 'none';
  /** Why only a full run binds (`scope === 'full'`). */
  reason?: string;
  /** Exact test files a covering report must run. */
  files: OwedTestFile[];
  /** Packages a covering report must run at least one test file of. */
  packages: OwedTestPackage[];
  /** Affected packages with no test file at all. */
  untestedPackages: string[];
  /** CLEO config files the change edits, owed `tool:config-schema` instead of a test. */
  configPaths: string[];
  /** Typecheck-only dependent package dirs, owed a typecheck instead of a test. */
  typecheckDirs: string[];
  /**
   * Whether the change has merged. A merged change is judged as `cleo complete`
   * judges it: the task's own part of the landed change, and every test file it
   * adds or edits owed by a test-run recorded on the default branch.
   */
  merged: boolean;
  /** Whether the task already holds a standing testsPassed gate. */
  gatePassed: boolean;
  /** The testsPassed tool runs `cleo done` would use. */
  toolRuns: DonePlanToolRun[];
  /** The testsPassed blockers `cleo done --plan` reports. */
  blockers: DonePlanBlocker[];
}

/** Result of `cleo tasks changeset <id> [--test-plan]` (T13795). */
export interface TaskChangeSetReport {
  /** Task id. */
  taskId: string;
  /** The change set `cleo done` derives. */
  changeSet: TaskChangeSet;
  /** Commits of the change, oldest first. */
  commits: string[];
  /** The tests owed (with `--test-plan`). */
  testPlan?: TaskTestPlan;
}
