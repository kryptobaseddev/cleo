/**
 * Task type definitions matching todo.schema.json (v2.10.0).
 *
 * Consolidates types from src/types/task.ts and packages/contracts/src/task-types.ts.
 *
 * ## Type Safety Design
 *
 * - {@link Task} represents a fully-materialized task as stored in the database.
 *   Fields that CLEO's anti-hallucination rules require at runtime are marked as
 *   required (non-optional) so the type system enforces what the business rules demand.
 *
 * - {@link TaskCreate} represents the input for creating a new task. Only fields the
 *   caller MUST supply are required; everything else has sensible defaults applied
 *   by the `addTask` function.
 *
 * - {@link CompletedTask} and {@link CancelledTask} are discriminated union types
 *   that narrow `Task` for status-specific contexts where additional fields become
 *   required (e.g., `completedAt` is required when `status = 'done'`).
 *
 * @epic T4454
 * @task T4456
 */

import type { AcceptanceGate, AcceptanceGateResult } from './acceptance-gate.js';
import type { AcRow } from './data-accessor.js';
import type { CiScopeManifestRef } from './release/ci-scope-manifest.js';
import type { HeavyToolResourcePlan } from './resource-governor.js';
import type { SigningMode } from './signing-identity.js';
import type { CancellationKind, TaskStatus } from './status-registry.js';

export type { TaskStatus };

/**
 * A single acceptance criterion — either a free-text string (legacy) or a
 * structured {@link AcceptanceGate} (machine-verifiable).
 *
 * Mixed arrays of these were historically stored as JSON in the
 * `acceptance_json` column. T10574 deprecates that column for completion:
 * post-migration completion/readiness/AC-coverage logic must use canonical
 * `task_acceptance_criteria` rows and `evidence_ac_bindings` instead.
 * `acceptance_json` remains only for legacy import/backfill compatibility
 * until all display fallbacks and historical fixtures have been removed.
 *
 * @epic T760
 * @task T780
 * @task T800
 */
export type AcceptanceItem = string | AcceptanceGate;

/** Task priority levels. */
export type TaskPriority = 'critical' | 'high' | 'medium' | 'low';

/**
 * Task type in hierarchy.
 *
 * Per ADR-083 §2.5, `'saga'` is a first-class tier discriminator above
 * Epic — a Saga groups N Epics across multiple releases. Hierarchy is now
 * Saga (depth 0) → Epic (1) → Task (2) → Subtask (3), with `maxDepth=3`
 * preserved under each Saga member.
 *
 * @adr ADR-083 §2.5
 * @saga T10326
 * @task T10328
 */
export type TaskType = 'saga' | 'epic' | 'task' | 'subtask';

/**
 * Task kind axis — orthogonal to {@link TaskType}, describes the intent of work.
 * Defaults to `'work'` for backward compatibility.
 *
 * Note: DB column is named `role` (rename deferred per T9067 — CHECK constraint).
 * All TypeScript consumers use `kind`; the SQL-layer alias is handled in tasks-schema.ts.
 *
 * @task T944
 * @task T9072
 */
export type TaskKind = 'work' | 'research' | 'experiment' | 'bug' | 'spike' | 'release';

/** Provenance of a stored pipeline stage; legacy rows without evidence are unknown. */
export type TaskPipelineStageSource = 'explicit' | 'inherited' | 'default' | 'unknown';

/**
 * Task scope axis — granularity of work. Orthogonal to {@link TaskType} and
 * {@link TaskKind}. Defaults to `'feature'`.
 *
 * Legacy type → scope mapping on backfill:
 * - `type='epic'`    → `scope='project'`
 * - `type='task'`    → `scope='feature'`
 * - `type='subtask'` → `scope='unit'`
 *
 * @task T944
 */
export type TaskScope = 'project' | 'feature' | 'unit';

/**
 * Severity axis. Orthogonal to {@link TaskKind}; valid severities may be set
 * on work/research/experiment/bug/spike/release tasks alike. The DB CHECK
 * constraint only validates membership in P0-P3.
 *
 * OWNER-WRITE-ONLY: severity is intended to be set through owner-authenticated
 * paths only. This prevents a prompt-injection exploit where a compromised
 * Tier 3 agent could downgrade a P0 bug to P3 to force-ship.
 *
 * @task T944
 * @task T10089
 */
export type TaskSeverity = 'P0' | 'P1' | 'P2' | 'P3';

/** Task size (scope, NOT time). */
export type TaskSize = 'small' | 'medium' | 'large';

/** What an open task is waiting on (T14921); one of `TASK_WAITING_ON`. */
export type TaskWaitingOn = 'owner' | 'person' | 'pr' | 'lab' | 'ci';

/** Epic lifecycle states. */
export type EpicLifecycle = 'backlog' | 'planning' | 'active' | 'review' | 'released' | 'archived';

/** Task origin (provenance). T1899: added production/test-fixture/imported/migrated. */
export type TaskOrigin =
  | 'production'
  | 'test-fixture'
  | 'imported'
  | 'migrated'
  | 'internal'
  | 'bug-report'
  | 'feature-request'
  | 'security'
  | 'technical-debt'
  | 'dependency'
  | 'regression';

/** Canonical origin values for the T1899 CHECK constraint. */
export const TASK_ORIGIN_CANONICAL = [
  'production',
  'test-fixture',
  'imported',
  'migrated',
] as const satisfies readonly TaskOrigin[];

/** Whether an origin value is a test-fixture (should be excluded from live briefing). */
export function isTestFixtureOrigin(origin: string | null | undefined): boolean {
  return origin === 'test-fixture';
}

/** Verification agent types. */
export type VerificationAgent =
  | 'planner'
  | 'coder'
  | 'testing'
  | 'qa'
  | 'cleanup'
  | 'security'
  | 'docs';

/**
 * The only blockers a closure waiver may clear (T14812): a PR the evidence
 * check cannot verify, and criteria with no evidence link. No other gate, and
 * no project-wide switch, can be waived this way.
 */
export const CLOSURE_WAIVER_GATES = ['pr-unverified', 'ac-mapping-needed'] as const;

/** A blocker a closure waiver may clear. */
export type ClosureWaiverGate = (typeof CLOSURE_WAIVER_GATES)[number];

/** Shortest reason a closure waiver accepts, after trimming. */
export const CLOSURE_WAIVER_MIN_REASON = 20;

/**
 * An approved closure waiver (T14812), recorded by
 * `cleo verify <id> --waive <gate> --approved-by <name> --reason "<text>"`.
 * The task still closes through `cleo complete`; the record marks it as
 * closed-by-waiver. It is never evidence that the work was implemented.
 */
export interface ClosureWaiver {
  /** Waiver id, the `waiver:<id>` evidence atom. */
  id: string;
  /** The blocker waived. */
  gate: ClosureWaiverGate;
  /** Who approved the waiver. */
  approvedBy: string;
  /** Why, in the approver's words. */
  reason: string;
  /** Who recorded it. */
  recordedBy: string;
  /** ISO 8601 time it was recorded. */
  recordedAt: string;
  /** The merged PR the waiver was judged against (`cleo verify --waive --pr`, T14820). */
  prNumber?: number;
}

/** Verification gate names. */
export type VerificationGate =
  | 'implemented'
  | 'testsPassed'
  | 'qaPassed'
  | 'cleanupDone'
  | 'securityPassed'
  | 'documented'
  /**
   * IVTR Breaking-Change Gate — blocks completion when task touches symbols
   * with CRITICAL nexus impact risk. Opt-in via `CLEO_NEXUS_IMPACT_GATE=1`.
   *
   * @task T1073
   * @epic T1042
   */
  | 'nexusImpact';

/**
 * The part of a verified `pr:` atom that anchors `files:` bytes: its merge
 * commit, when it merged, and what it changed (T12848).
 */
export interface EvidenceMergeAnchor {
  /** Merge commit SHA whose tree holds the PR's artifact bytes. */
  mergeCommitSha: string;
  /** ISO 8601 merge timestamp; the latest merge wins when several PRs changed a path. */
  mergedAt: string;
  /** Paths the PR changed. */
  changedPaths?: readonly string[];
  /** Paths the PR deleted: absent from its merge tree, so never `files:` artifacts (T14030). */
  deletedPaths?: readonly string[];
  /** The PR's number, named when a `files:` path it deleted is refused (T14030). */
  prNumber?: number;
}

/** Task and criterion scope used while validating evidence, independent of PR metadata. */
export interface EvidenceValidationContext {
  /** Canonical current task intent; prose is never interpreted as a file declaration. */
  task: Pick<Task, 'id' | 'kind' | 'labels' | 'files' | 'acceptance' | 'verification'>;
  /** Gates requested by this verification operation. */
  gates: readonly VerificationGate[];
  /** Canonical criteria read for this verification operation. */
  criteria: ReadonlyArray<Pick<AcRow, 'id' | 'text' | 'updatedAt'>>;
  /**
   * Verified PR merge whose immutable artifact bytes must be inspected.
   *
   * @deprecated Since T12848 no caller sets it: a single SHA cannot anchor a
   * write with several `pr:` atoms. Use {@link EvidenceValidationContext.artifactPrs},
   * which anchors each `files:` path at the merge of the PR that changed it.
   * Still honoured when `artifactPrs` is absent.
   */
  artifactCommitSha?: string;
  /**
   * Every verified PR in the evidence write (T12848). When non-empty, each
   * `files:` path is inspected at the merge commit of the PR that changed it,
   * so several `pr:` atoms in one write each anchor their own artifacts.
   * Takes precedence over {@link EvidenceValidationContext.artifactCommitSha}.
   */
  artifactPrs?: ReadonlyArray<EvidenceMergeAnchor>;
  /**
   * Every `test-run:` path in the evidence write (T14031). A report's coverage
   * of the change is judged over the test files all of them passed, so a
   * vitest report and a Playwright report together cover unit and e2e files;
   * each report is still validated on its own.
   */
  testRunPaths?: readonly string[];
  /**
   * The task's criteria this write names with `satisfies:<task>#AC…` (T14094),
   * with their `AC<n>` alias. A merged PR of another task links to this task
   * only through them: each must name the files the PR changed, and none may
   * have been written or edited after the PR merged (`createdAt` and
   * `updatedAt`: an edit gives a criterion a new row). Both are UTC ISO-8601
   * with a zone, normalised by the writer from the store's zoneless text.
   */
  creditedCriteria?: ReadonlyArray<
    Pick<AcRow, 'id' | 'text' | 'createdAt' | 'updatedAt'> & { alias: string }
  >;
  /**
   * The merge sweep records this write from a PR's `Closes:`/`Refs:` line
   * (T14259). A `pr:` atom then links to the task when that PR's body names
   * it on such a line and a non-author `met` verdict covers every criterion
   * the line names on the PR head, whatever the PR's title or declared files
   * say. Only the sweep sets it; `cleo done --pr` keeps the older checks.
   */
  reviewedLinkage?: boolean;
  /**
   * Validate without persisting anything: `pr:`/`ci:` lookups write neither
   * the PR-result cache nor the branch-protection cache (T12671 review — the
   * `cleo done --plan` preview must leave `.cleo/` untouched).
   */
  readOnly?: boolean;
}

/** Explicit criterion link to inspected artifacts and validated results in one gate receipt. */
export interface CriterionEvidenceLink {
  /** Canonical criterion identity and exact text hash at verification time. */
  criterionId: string;
  criterionHash: string;
  /** Inspected changed artifacts; correspondence is asserted by the foreground caller. */
  artifactPaths: string[];
  /** Indices of actual validated result atoms in the containing gate's atoms array. */
  resultAtomIndices: number[];
  /**
   * How the `implemented` link is supported (T12689): `files` when a path the
   * criterion names is among the inspected artifacts; `self-attested` when the
   * criterion names no path in them, so the link rests on the agent's claim.
   * Paths parsed from criterion text are advisory (T12118), so this flags
   * rather than refuses. Absent on other gates and on older receipts.
   */
  basis?: 'files' | 'self-attested';
}

/** Verification failure log entry. */
export interface VerificationFailure {
  /** Verification round number when the failure occurred. */
  round: number;
  /** Agent that performed the verification and reported the failure. */
  agent: string;
  /** Human-readable description of why verification failed. */
  reason: string;
  /** ISO 8601 timestamp of when the failure was recorded. */
  timestamp: string;
}

/**
 * A single piece of evidence backing a verification gate.
 *
 * Evidence is validated at `cleo verify` write time (commits reachable, files
 * exist with matching sha256, tests pass, tools exit 0) and re-validated at
 * `cleo complete` time to catch post-verify tampering.
 *
 * @task T832
 * @adr ADR-051
 */
export type EvidenceAtom =
  | { kind: 'commit'; sha: string; shortSha: string }
  | {
      kind: 'files';
      files: Array<{
        /** Path exactly as supplied in the evidence string. */
        path: string;
        sha256: string;
        /**
         * Absolute path of the on-disk file that was hashed at verify time
         * (T12476). Re-validation reads THIS file, whatever directory
         * `cleo complete` runs from — a relative `path` would otherwise be
         * re-resolved against the completing process's tree and could hash a
         * different copy. Absent when the bytes came from git, and on atoms
         * recorded before T12476.
         *
         * DEVICE-LOCAL: an absolute path on the device that ran `cleo verify`.
         * It MUST NOT be synced or interpreted cross-device; it identifies a
         * project by path, not by `project_id` (ADR-094). Another device must
         * treat it as absent: re-validation then rebases it through a
         * recorded root or falls back to `path`, and the sha256 still decides.
         */
        resolvedPath?: string;
        /**
         * Merge commits of earlier `pr:` atoms in the same write whose own
         * hunks these bytes still carry (T14025). The file is read at the
         * latest cited PR that changed it; an earlier PR it also proves is
         * listed here, so a later edit elsewhere in the file does not leave
         * that PR unproven. Absent when the file proves no earlier PR.
         */
        carries?: string[];
      }>;
    }
  | {
      kind: 'test-run';
      path: string;
      sha256: string;
      /**
       * Absolute path of the report that was hashed at verify time (T12476).
       * Re-validation reads this file regardless of cwd. Absent on atoms
       * recorded before T12476.
       *
       * DEVICE-LOCAL: an absolute path on the verifying device. It MUST NOT
       * be synced or interpreted cross-device (ADR-094: identity is
       * `project_id`, not a path).
       */
      resolvedPath?: string;
      passCount: number;
      failCount: number;
      skipCount: number;
      /**
       * HEAD of the checkout the report was bound to at verify time (T12965):
       * the task's change-set root (its worktree when one is registered), the
       * root `cleo done` and `cleo complete` recompute the tree in. Absent when
       * that root is not a git checkout, and on atoms recorded before T12965.
       */
      headSha?: string;
      /**
       * Git tree of that checkout at verify time, as the tool cache computes
       * it (T12958): HEAD's tree with every uncommitted, not-ignored change
       * applied (T12965). `cleo complete` refuses the atom once the tree no
       * longer matches, unless `ci:<pr>` or a full tool run carries the gate.
       */
      treeHash?: string;
      /**
       * HEAD as of the run, when it differs from `headSha` because commits
       * landed on origin's default branch after the run (T13784). Those
       * commits stand only while they touch none of the change's files, the
       * test files the report ran, or the shared test configs.
       */
      runHeadSha?: string;
      /** Test files the report covered, relative to the bound checkout (capped, T12965). */
      testFiles?: string[];
      /** Total test files the report covered; exceeds `testFiles.length` when capped. */
      testFileCount?: number;
      /**
       * Affected packages (changed, or depending on a changed one) with no
       * test file, so no report could cover them — recorded like
       * `tool:test-affected`'s `untestedPackages` (T12965 review).
       */
      untestedPackages?: string[];
      /** Changed CLEO config this result leaves to `tool:config-schema` in the same gate write (T13778). */
      configPaths?: string[];
      /**
       * Dependents of a declared generated package this report left to a
       * typecheck (T13783): a `tool:typecheck` or a qa-run typecheck receipt
       * covering them must be in the same gate write.
       */
      typecheckDirs?: string[];
      /**
       * Tracked files matching `evidence.runtimePaths` whose working-tree
       * edits the tree hash left out (T13554).
       */
      runtimeExcluded?: string[];
      /**
       * Untracked files the binding did not judge as this change (T14000,
       * T14125): anything not committed or staged, such as another agent's
       * work in a shared checkout. The tree hash includes them, so `cleo complete`
       * and the superseded check refuse this atom as stale once any of them
       * is tracked (committed into the change): the run never covered it.
       */
      untrackedSetAside?: string[];
    }
  | {
      /**
       * A native typecheck or lint run's receipt (T13427), bound like
       * `test-run:` — fresh, covering every changed code path, tree-pinned.
       */
      kind: 'qa-run';
      path: string;
      sha256: string;
      /** Absolute path of the receipt hashed at verify time. DEVICE-LOCAL, as for `test-run`. */
      resolvedPath?: string;
      /** Which check the receipt records. */
      check: 'typecheck' | 'lint';
      /** The argv that ran. */
      command: string[];
      /** Root-relative paths the run covered (`''` = the whole root). */
      roots: string[];
      /** Tool name and version, when the receipt states them. */
      toolName?: string;
      toolVersion?: string;
      /** HEAD of the bound checkout at verify time (as for `test-run`). */
      headSha?: string;
      /** Tool-cache tree hash at verify time; `cleo complete` refuses the atom once it moves. */
      treeHash?: string;
      /** Tracked `evidence.runtimePaths` files the tree hash left out (T13554). */
      runtimeExcluded?: string[];
      /** Changed code paths this receipt's roots leave uncovered; judged with its kind's other receipts (T13580). */
      uncovered?: string[];
      /** Dependent packages this receipt's roots leave uncovered (T13580). */
      uncoveredPackages?: string[];
      /** Changed CLEO config this result leaves to `tool:config-schema` in the same gate write (T13778). */
      configPaths?: string[];
      /** The change it checked is non-code only, so no typecheck is owed (T13745). */
      nonCodeChange?: boolean;
      /** Untracked files set aside at bind time, as for `test-run` (T14000). */
      untrackedSetAside?: string[];
      /**
       * The changed paths each check reads, judged at bind time (T14089): a
       * check with none is not owed (a `.mjs`-only change owes no typecheck).
       * Absent on receipts bound before T14089, or when nothing was judged:
       * then both checks are owed.
       */
      owedChecks?: { typecheck: string[]; lint: string[] };
    }
  | {
      kind: 'tool';
      tool: string;
      exitCode: number;
      stdoutTail?: string;
      /**
       * The project has no such toolchain, so the gate is satisfied by absence
       * rather than by a run (T12083).
       *
       * Recorded explicitly so the audit trail never implies a tool ran that
       * did not. Only ever set for a GUESSED language default — a command
       * declared in `project-context.json` is always executed — or for a
       * `tool:test` over a non-code-only change (`nonCodeChange`).
       */
      notApplicable?: boolean;
      /** Why the tool was judged inapplicable. Present iff `notApplicable`. */
      reason?: string;
      /**
       * Inapplicable because the change is non-code only, not because the
       * project lacks the toolchain, so it stands for a code task (T13745).
       */
      nonCodeChange?: boolean;
      /**
       * `tool:config-schema` (T13758): the CLEO-owned config files this run
       * validated against their CLEO schema. Pinned to `treeHash`, like a
       * qa-run receipt: a moved tree voids it.
       */
      configSchema?: string[];
      /**
       * `tool:config-schema` on a change that also touches other paths (T13778):
       * those paths, which another result in the same gate write must cover.
       */
      otherPaths?: string[];
      /**
       * `tool:config-schema` judged an already-merged change (T13781): the
       * `commit:`/`pr:` merge commit whose config files it validated, in place
       * of a tree pin.
       */
      configSchemaCommit?: string;
      /**
       * `affected`: the run covered only the packages the branch diff touches
       * plus their dependents (D11150, T12635). It satisfies testsPassed before
       * merge; merged CI (`ci:`) or a full `tool:test` supersedes it.
       *
       * `full`: a scope-aware `tool:test` ran the whole suite (T12959) —
       * no affected template is declared, the project opted out
       * (`testing.preferAffected: false`), the change has merged, or the
       * affected planner refused; `scopeReason` says which when known.
       */
      scope?: 'affected' | 'full';
      /**
       * With `scope: 'full'`: why a scope-aware `tool:test` ran the full suite.
       * With `scope: 'affected'`: what the scope rests on — dependents come
       * only from declared workspace package dependencies (T12959).
       */
      scopeReason?: string;
      /** The packages the affected run covered (with `scope: 'affected'`). */
      affectedPackages?: string[];
      /** The test projects the affected run actually selected (incl. non-package projects). */
      affectedProjects?: string[];
      /** Test files outside every package the affected run named (T13754). */
      affectedTestFiles?: string[];
      /** Affected DEPENDENT packages with no test project (a changed one refuses the scope). */
      untestedPackages?: string[];
      /** Changed CLEO config this result leaves to `tool:config-schema` in the same gate write (T13778). */
      configPaths?: string[];
      /**
       * Untracked files a scoped `tool:test`/`tool:test-affected` result did
       * not judge as this change (T14125), as on a test-run atom: `cleo
       * complete` refuses the result once any of them is tracked.
       */
      untrackedSetAside?: string[];
      /**
       * Test files that failed and then passed on their single retry
       * (T12961). The run counts as a pass; this marks it as a FLAKY pass so
       * it stays visible instead of reading as a clean one.
       */
      flaky?: string[];
      /**
       * Git tree of the source the run measured (T12958): HEAD's tree with
       * every uncommitted, not-ignored change applied.
       */
      treeHash?: string;
      /**
       * HEAD of the checkout the run measured (T13003). With `treeHash` it lets
       * verify and complete refuse a run whose checkout lacks the task's
       * implemented commits. Absent on atoms recorded before T13003.
       */
      headSha?: string;
      /** `true` when the result was served from the tool cache (no spawn). */
      cacheHit?: boolean;
      /**
       * The heap, worker count and workspace concurrency a memory-bound tool
       * (`test`, `build`, `typecheck`, `lint`) was spawned with, and why
       * (T13122, T13123) — including any inherited `NODE_OPTIONS` heap or
       * worker count that was clamped to the budget. Absent for other tools.
       */
      resources?: HeavyToolResourcePlan;
    }
  | { kind: 'url'; url: string }
  | { kind: 'note'; note: string }
  | { kind: 'override'; reason: string }
  | {
      /**
       * LOC-drop atom — proves that a migrated engine file shed at least a
       * configurable percentage of lines.  Required for `implemented` gate
       * when the task carries the `engine-migration` label.
       *
       * Format: `loc-drop:<from>:<to>`  (both values are line counts ≥ 0)
       *
       * @task T1604
       */
      kind: 'loc-drop';
      /** Line count before migration (wc -l of original file). */
      fromLines: number;
      /** Line count after migration (wc -l of migrated file). */
      toLines: number;
      /** Actual percentage reduction, rounded to two decimal places. */
      reductionPct: number;
    }
  | {
      /**
       * Callsite-coverage atom — proves that an exported symbol has ≥1
       * production callsite outside its own source file, test files, and
       * dist directories.  Required for the `implemented` gate whenever the
       * task carries the `callsite-coverage` label.  Catches the T1601
       * pattern where a function is shipped but never wired into production.
       *
       * Format: `callsite-coverage:<symbolName>:<relativeSourcePath>`
       *
       * - `symbolName` — The exported identifier (function, class, constant)
       *   to search for.
       * - `relativeSourcePath` — Source path relative to project root
       *   (excluded from the grep search so the definition itself is not
       *   counted as a callsite).
       *
       * @task T1605
       */
      kind: 'callsite-coverage';
      /** Exported identifier that must appear in a production callsite. */
      symbolName: string;
      /**
       * Source file path relative to project root (definition file, excluded
       * from callsite search).
       */
      relativeSourcePath: string;
      /** Number of production callsite hits found by ripgrep. */
      hitCount: number;
    }
  | {
      /**
       * Decision atom — proves a decision-only task by referencing the
       * brain_decisions row that IS the canonical artifact.
       *
       * Eliminates the need for `CLEO_OWNER_OVERRIDE` on decision-only
       * completion paths (owner directive 2026-05-05 "overrides are a crutch").
       *
       * Used alongside `files:` pointing to a research note to satisfy the
       * `implemented` gate for tasks where the deliverable is a recorded
       * decision rather than a code change.
       *
       * Format: `decision:<D-id>` (e.g. `decision:D-arch-001`)
       *
       * Validation: CLEO checks the `brain_decisions` row exists with
       * `confirmation_state` in (`accepted`, `proposed`).
       *
       * @task T1875
       * @epic T1824
       */
      kind: 'decision';
      /**
       * The canonical decision ID from `brain_decisions.id`
       * (e.g. `"D-arch-001"`, `"AGT-abc123"`).
       */
      decisionId: string;
    }
  | {
      /**
       * Merged-PR provenance. Implementation additionally requires inspected
       * changed artifacts and task/criterion linkage. Test and review gates
       * require their own result atoms; merge status cannot satisfy them.
       */
      kind: 'pr';
      /** PR number (positive integer). */
      prNumber: number;
      /** Merge commit SHA (full 40-char hex) — captured at validate time. */
      mergeCommitSha: string;
      /**
       * The PR's final head commit, when GitHub reported it (T14004). A run
       * bound on this head (or a descendant) tested the PR's work, even when
       * a squash merge left the merge commit unrelated to it. Absent on atoms
       * recorded before T14004 and on component PRs.
       */
      headSha?: string;
      /** ISO 8601 timestamp when the PR was merged. */
      mergedAt: string;
      /** Number of `SUCCESS` checks across all required workflows. */
      successCount: number;
      /** Total number of checks evaluated in the rollup. */
      totalChecks: number;
      /**
       * Changed-file inventory retained for task-scope checks and display. With
       * `componentPrNumber`, the component PR's files that survive in this
       * PR's merge commit — never the whole integration PR.
       */
      changedPaths?: string[];
      /** Explicit task relationship established when this atom was accepted. */
      taskId?: string;
      /** The validated PR body named this task in a Closes or Refs directive. */
      citesTask?: true;
      /** `owner/repo` the atom named (`pr:<owner>/<repo>#<n>`, T13912), lowercased. */
      repo?: string;
      /**
       * Component PR this (integration) PR landed on the default branch
       * (T12671): the task is linked through it and its files are the change.
       */
      componentPrNumber?: number;
      /**
       * Paths the (component) PR deleted that stay deleted in the landing
       * commit (T12689). A deletion has no bytes to hash, so a PR whose every
       * change is a deletion implements with `pr:` + `note:` instead of `files:`.
       */
      deletedPaths?: string[];
      /**
       * Paths a PR merged directly into its base deleted that exist again at
       * HEAD (T14024): a `note:` listing one is refused by name.
       */
      restoredPaths?: string[];
      /**
       * Verified signed-by-run CI scope manifest consumed by `pr:` and `ci:`
       * (D11295, T15241), persisting its workflow run id and manifest SHA-256.
       */
      scopeManifest?: CiScopeManifestRef;
    }
  | {
      /**
       * Merge-commit CI result (owner decision D11149): every required check
       * completed with `success` on the merged PR's actual merge commit.
       * Satisfies `testsPassed` / `qaPassed` only when the project sets
       * `evidence.ciSatisfies: true`.
       *
       * @task T12634
       */
      kind: 'ci';
      /** PR number (positive integer). */
      prNumber: number;
      /** `owner/repo` the atom named (`ci:<owner>/<repo>#<n>`, T13912), lowercased. */
      repo?: string;
      /** Merge commit SHA (full 40-char hex) the checks ran on. */
      mergeCommitSha: string;
      /**
       * The required checks, their conclusions and the commit each was judged
       * on: the merge commit itself, or (T12634) the final PR head when its
       * tree is identical to the merge commit's.
       */
      checks: Array<{
        name: string;
        conclusion: string;
        sha: string;
        /** GitHub App that posted the judged run (slug, else id). */
        app?: string;
        /** Workflow file of the judged run, when known. */
        workflow?: string;
        /** Event of the judged run (`push`, `pull_request`, …), when known. */
        event?: string;
      }>;
      /** Tree of the merge commit — the content every check judged on it (or on a tree-equal PR head) tested. */
      testedTree?: string;
      /**
       * Later default-branch commit whose green `push` runs stood in for a
       * required check the merge commit's own run only had cancelled or
       * skipped (T12742). Its CI tested the DESCENDANT's tree, not the merge
       * tree: it descends from the merge commit, and no commit in
       * `descendantRange` — merge or not — touched the PR's changed files or a
       * pinned CI workflow. Checks judged there record it as their `sha`.
       */
      descendantSha?: string;
      /**
       * `<mergeCommitSha>..<descendantSha>`: the first-parent range proven to
       * leave the PR's files and the pinned workflows untouched (T12742).
       */
      descendantRange?: string;
      /**
       * Final PR head whose latest `pull_request` runs were green for every
       * check the descendant stood in for (T12742); a descendant never
       * vouches for a PR that was not itself green.
       */
      descendantPrHeadSha?: string;
      /** Required PR-head check names when pull_request and push requirements differ (T14602). */
      pullRequestChecks?: string[];
      /**
       * The merge commit's own run FAILED, but every failing job had already
       * failed on its nearest decided first-parent ancestor: the PR inherited
       * main's breakage and introduced none (T13453). `descendantSha` is then
       * the later green main run standing in. Each job records the failing
       * merge-commit run and the base run it inherited from.
       */
      inheritedFailures?: Array<{
        name: string;
        mergeRunId: number;
        baseSha: string;
        baseRunId: number;
      }>;
      /**
       * The merge commit's own run FAILED, but only on the flaky-quarantine
       * budget: every failing job's tests all passed (T13809). `descendantSha`
       * is the later green main run standing in. Each job records its failing
       * merge-commit run.
       */
      nonTestFailures?: Array<{ name: string; mergeRunId: number }>;
      /**
       * The merge commit's own run FAILED on tests, but each failing test
       * file was changed by a later merged PR whose task carries met reviewer
       * verdicts on that PR's head and whose own text names the test by file
       * and describe chain: the PR proved the test flaky and fixed it
       * (T14696). `descendantSha` is a later green main run that includes
       * that PR and passed the same test files. Each entry records the failing
       * job's merge-commit run, the test (with its vitest project, when the
       * run had projects) and the proving PR.
       */
      flakeFixedFailures?: Array<{
        name: string;
        mergeRunId: number;
        project?: string;
        file: string;
        test: string;
        proofPr: number;
        proofTask: string;
        proofMergeSha: string;
      }>;
      /**
       * The merge commit's own run FAILED, but every failing job failed with
       * no failed test: its runner was cancelled (T14049), a vitest worker
       * crashed (T14074), or the CI infrastructure ended it (T14693: the
       * runner lost communication, the job exceeded its maximum execution
       * time, or the runner shut down). `descendantSha` is the later green
       * main run standing in. Each job records its failing merge-commit run
       * and the cause.
       */
      untestedFailures?: Array<{
        name: string;
        mergeRunId: number;
        cause: 'runner-cancel' | 'worker-crash' | 'runner-lost' | 'job-timeout' | 'runner-shutdown';
      }>;
      /**
       * Later default-branch runs the stand-in search looked past before
       * `descendantSha`, and why (T14086): the flaky-quarantine budget stopped
       * them before their flake rerun, so a quarantined failure or a test that
       * only timed out decided nothing.
       */
      passedOverRuns?: Array<{ sha: string; jobs: string[]; reason: string }>;
      /**
       * The PR edited a pinned workflow, so only default-branch `push` runs
       * attested it; its own `pull_request` runs (which ran the edited
       * workflow) were never consulted, and none is re-checked (T13174).
       */
      mainOnly?: boolean;
      /**
       * Why the change is workspace-wide (T14032): only a full run speaks for
       * it, and `descendantSha` is the default branch's head at verify time
       * (or a commit differing from it only in documentation), descending
       * from the merge, whose green `push` runs of every required check stood
       * in whatever the merge commit's own run concluded. Only those push
       * runs are re-checked.
       */
      workspaceWide?: string;
      /**
       * `descendantSha` is the default branch's head at verify time standing
       * in for a SCOPED change (T14434, owner decision D11241): the merge
       * commit's red or cancelled run was not the PR's, every required check
       * was green on the PR head (`descendantPrHeadSha`), and every hunk the
       * PR added was still there at `descendantSha` and at the head it was
       * read from. Unlike the T12742 stand-in,
       * `descendantRange` may hold commits that touched the PR's files or a
       * CI definition.
       */
      currentHead?: boolean;
      /** Task the PR was verified to be linked to (T12634). */
      taskId?: string;
      /** Component PR the task is linked through; its CI ran as this integration PR's (T12671). */
      componentPrNumber?: number;
      /** Which configured checks attest each gate (`evidence.ciChecks`). */
      gateChecks?: { testsPassed?: string[]; qaPassed?: string[] };
      /**
       * Required jobs CI's own change filter skipped, per gate (T14260): the
       * diff touched nothing under the package code roots and the required
       * checks were green, so the skip is CI's verdict that the change
       * touches nothing those jobs test.
       */
      filterSkippedJobs?: { testsPassed?: string[]; qaPassed?: string[] };
      /**
       * Verified signed-by-run CI scope manifest consumed alongside `pr:`
       * (D11295, T15241), persisting its workflow run id and manifest SHA-256.
       */
      scopeManifest?: CiScopeManifestRef;
      /** Where the required-check list came from (env, project context, branch protection). */
      requiredSource: string;
    }
  | {
      /**
       * A green run of `.github/workflows/repeat-run.yml` (T14149): one test
       * file run `runs` times on the default branch, every run passing. Read
       * from GitHub (workflow, event, branch, latest attempt) and cross-checked
       * against the run's uploaded report. `headSha` must contain the task's
       * implemented commits; the test file must be one the task changed or one a
       * linked criterion names. It links criteria; it does not satisfy
       * `testsPassed` on its own.
       *
       * T14927: with `event: 'push'` it is instead a green push run, on the
       * default branch, of a workflow the task changed (`test` names that
       * workflow file and `runs` is 1); for a workflow-only change, push runs
       * of every changed workflow satisfy `testsPassed`.
       *
       * @task T14149
       * @task T14927
       */
      kind: 'ci-run';
      /** GitHub Actions run id. */
      runId: number;
      /** Commit the run tested (the run's `head_sha` on the default branch). */
      headSha: string;
      /** Repo-relative test file the run repeated (a push run: its workflow file). */
      test: string;
      /** How many consecutive runs passed (a push run: 1). */
      runs: number;
      /** Run attempt that was judged (the latest). */
      attempt: number;
      /** Workflow file of the run. */
      workflow: string;
      /** `push` for a default-branch push run of a changed workflow (T14927); absent for a repeat-run. */
      event?: 'push';
      /**
       * A push run: every path the task's implemented commits or PR changed,
       * read from git or GitHub at verify time, all workflow files (T14927).
       */
      changedPaths?: string[];
      /** Task the atom was verified for. */
      taskId?: string;
    }
  | {
      /**
       * Probed deployment (T14083, owner decision on option (a)): at verify
       * time CLEO ran a bounded GET of `probeUrl`, it returned 2xx and named
       * the deployed SHA in its body or an `X-Commit` / `X-Version` header.
       * `headSha` must contain the task's implemented commits (ancestor or
       * patch-equivalent); `cleo complete` re-checks only that, never the probe.
       * Satisfies only the gates in `satisfiesGates`, the project's
       * `evidence.deploySatisfies` at verify time.
       *
       * @task T14083
       */
      kind: 'deploy';
      /** Provider name as given (`railway`, `fly`, …); recorded, not verified. */
      provider: string;
      /** Provider deployment id as given; recorded, not verified. */
      deploymentId: string;
      /** The deployed commit, resolved to its full SHA. */
      headSha: string;
      /** The URL that was probed. */
      probeUrl: string;
      /** The probe's result. */
      probe: {
        /** HTTP status (2xx). */
        status: number;
        /** ISO 8601 time the probe completed. */
        probedAt: string;
        /** sha256 of the (bounded) response body read. */
        bodySha256: string;
        /** Where the SHA was named: `x-commit`, `x-version` or `body`. */
        shaSource: 'x-commit' | 'x-version' | 'body';
      };
      /** The gates this atom satisfies (`evidence.deploySatisfies` at verify time). */
      satisfiesGates: VerificationGate[];
      /**
       * The provider's own word on the deployment (T14091): `verified: true`
       * when its API confirmed the deployment is live and was built from
       * `headSha`; `verified: false` (with why) when no adapter or credential
       * let CLEO ask, and only the probe stands. Absent on atoms before T14091.
       */
      providerCheck?:
        | { verified: true; status: string; commitSha: string; checkedAt: string }
        | { verified: false; reason: string };
      /** Task the atom was verified for. */
      taskId?: string;
    }
  | {
      /**
       * Satisfies atom — cross-task acceptance-criterion binding per
       * ADR-079-r2.
       *
       * Carries the parsed form (one of `targetAcId` UUID or
       * `targetAcAlias` `AC<digits>` will be populated; optional
       * `versionPin` captures the target AC's `updated_at` at mint time)
       * plus the validator-canonical `resolvedAcUuid` populated by the
       * T10507 5-check pipeline (target exists, not terminal, AC exists,
       * same-saga scope). T10506 only ships the parser — the validated
       * form is reserved here so consumers of `EvidenceAtom` (sentinel
       * tables, gate-checkers, audit logs) can pattern-match on
       * `kind === 'satisfies'` from day one.
       *
       * Format: `satisfies:<task-id>#<ac-id>[@<version-pin>]`
       *   - `satisfies:T1234#a1b2c3d4-5e6f-4890-abcd-ef1234567890` (UUID)
       *   - `satisfies:T1234#AC2`                                  (alias)
       *   - `satisfies:T1234#AC2@20260524223045`                   (pin)
       *
       * @task T10506
       * @adr ADR-079-r2
       */
      kind: 'satisfies';
      /** Target task ID — `T<1-7 digits>` per ADR-079-r2 §2.1. */
      targetTaskId: string;
      /** Lowercase UUIDv4/v5 — populated for canonical form; undefined for alias form. */
      targetAcId?: string;
      /** `AC<1-4 digits>` alias — populated for alias form; undefined for UUID form. */
      targetAcAlias?: string;
      /** Optional `@<YYYYMMDDhhmmss>` pin captured at mint time. */
      versionPin?: string;
      /**
       * Canonical UUID resolved by the T10507 validator from `targetAcId`
       * (already canonical) or by looking up `(targetTaskId, alias-ordinal)`.
       * Reserved here for forward compatibility; undefined under T10506.
       */
      resolvedAcUuid?: string;
    };

/**
 * Evidence backing a single verification gate.
 *
 * @task T832
 * @adr ADR-051
 */
export interface GateEvidence {
  /** One or more evidence atoms supporting this gate. */
  atoms: EvidenceAtom[];
  /** Task and gate scope captured alongside explicitly linked criterion evidence. */
  scope?: {
    taskId: string;
    gate: VerificationGate;
    classification: 'code' | 'documentation' | 'research';
    criteria: CriterionEvidenceLink[];
  };
  /** ISO 8601 timestamp of when evidence was captured. */
  capturedAt: string;
  /** Agent identifier that captured the evidence. */
  capturedBy: string;
  /**
   * True when CLEO_OWNER_OVERRIDE was used to bypass evidence validation.
   * Override evidence MUST NOT be re-validated at complete time.
   * @defaultValue undefined (false)
   */
  override?: boolean;
  /** Reason given for an override (`CLEO_OWNER_OVERRIDE_REASON` env). */
  overrideReason?: string;
  /**
   * Why a scoped run recorded after the merge stands in for this gate where
   * the change alone would have needed a whole-suite run (T14163). Written by
   * `cleo complete` when it accepts the stand-in, so the reason outlives the
   * command's output.
   */
  standIn?: GateStandIn;
}

/**
 * A recorded stand-in or local-ancestry completion proof written onto
 * `verification.evidence.testsPassed.standIn` by `cleo complete` so the
 * reason outlives the command's output (T14163, T15353).
 */
export type GateStandIn =
  | {
      /** Manifest-only workspace change scoped by its merge's lockfile importers (T14163). */
      kind: 'manifest-scoped';
      /** The merge commit whose lockfile diff was read. */
      mergeCommit: string;
      /** Lockfile importers the merge changed; `.` is the root, every package. */
      importers: string[];
      /** ISO 8601 time `cleo complete` recorded it. */
      recordedAt: string;
    }
  | {
      /** Local-only repository completed with local default-branch ancestry (T15353). */
      kind: 'local-ancestry';
      /** Local default branch used to prove ancestry (e.g. `'main'`). */
      defaultBranch: string;
      /** Why {@link defaultBranch} was chosen. */
      reason: string;
      /** Local merge or landing commit on {@link defaultBranch}, when landed. */
      mergeCommit?: string;
      /** ISO 8601 time `cleo complete` recorded it. */
      recordedAt: string;
    };

/** Task verification state. */
export interface TaskVerification {
  /** Explicitly verified acceptance results; only current authenticated bindings support completion. */
  gateResults?: AcceptanceGateResult[];
  /** Whether all required verification gates have passed. */
  passed: boolean;
  /** Current verification round number (starts at 1). */
  round: number;
  /** Gate pass/fail/pending status for each verification gate. */
  gates: Partial<Record<VerificationGate, boolean | null>>;
  /**
   * Evidence backing each gate.  Populated by `cleo verify --evidence …` and
   * re-validated at `cleo complete` time (T832 / ADR-051).
   * @defaultValue undefined
   */
  evidence?: Partial<Record<VerificationGate, GateEvidence>>;
  /** The last agent that performed a verification check, or `null`. */
  lastAgent: VerificationAgent | null;
  /** ISO 8601 timestamp of the most recent verification update, or `null`. */
  lastUpdated: string | null;
  /** Ordered log of all verification failures across rounds. */
  failureLog: VerificationFailure[];
  /**
   * ISO timestamp set when verification was first initialized on task creation (T061).
   * @defaultValue undefined
   */
  initializedAt?: string | null;
  /**
   * Approved closure waivers (T14812). A task with any is closed by waiver:
   * `cleo show` and `cleo verify` list them.
   */
  closedByWaiver?: ClosureWaiver[];
  /**
   * Per-gate cryptographic attestation class recorded on each gate write
   * (T15383). Visible in `cleo show <id> --full` under `verification.attestation`.
   * An `'unattested'` write carries no signature and no session attribution and
   * is never counted as a signed agent act.
   */
  attestation?: Partial<
    Record<VerificationGate, 'broker-attested' | 'owner-approved' | 'unattested'>
  >;
}

/** Task provenance tracking. */
export interface TaskProvenance {
  /** Agent or user that created this task, or `null` if unknown. */
  createdBy: string | null;
  /** Agent or user that last modified this task, or `null` if unknown. */
  modifiedBy: string | null;
  /** Session ID during which this task was created, or `null`. */
  sessionId: string | null;
}

/** A single task relation entry. */
export interface TaskRelation {
  /** ID of the related task. */
  taskId: string;
  /** Relation type (e.g. `"blocks"`, `"related-to"`, `"duplicates"`). */
  type: string;
  /**
   * Optional reason explaining the relationship.
   * @defaultValue undefined
   */
  reason?: string;
}

/**
 * A single CLEO task as stored in the database.
 *
 * Fields marked as required are enforced by CLEO's anti-hallucination validation
 * at runtime. Making them required here ensures the type system catches violations
 * at compile time rather than deferring to runtime checks.
 */
export interface Task {
  /** Unique task identifier. Must match pattern `T\d{3,}` (e.g., T001, T5800). */
  id: string;

  /** Human-readable task title. Required, max 120 characters. */
  title: string;

  /**
   * Task description. **Required** — CLEO's anti-hallucination rules reject tasks
   * without a description, and require it to differ from the title.
   */
  description: string;

  /** Current task status. Must be a valid {@link TaskStatus} enum value. */
  status: TaskStatus;

  /** Task priority level. Defaults to `'medium'` on creation. */
  priority: TaskPriority;

  /** Task type in hierarchy. Inferred from parent context if not specified. @defaultValue undefined */
  type?: TaskType;

  /**
   * Task kind axis — intent of work, orthogonal to {@link type}.
   * Defaults to `'work'` at the DB level. DB column is named `role` (T9067 deferral).
   * @defaultValue 'work'
   * @task T944
   * @task T9072
   */
  kind?: TaskKind;

  /**
   * Task scope axis — granularity of work, orthogonal to {@link type} and
   * {@link kind}. Defaults to `'feature'` at the DB level. @defaultValue 'feature'
   * @task T944
   */
  scope?: TaskScope;

  /**
   * Severity axis. Valid for any {@link kind}. OWNER-WRITE-ONLY.
   * @defaultValue undefined
   * @task T944
   */
  severity?: TaskSeverity | null;

  /**
   * Who or what the task is waiting on (T14921): owner, person, pr, lab or ci.
   * `cleo resume` groups the board by it.
   * @defaultValue undefined
   */
  waitingOn?: TaskWaitingOn | null;

  /**
   * The party or condition that ends the wait (T14997), e.g. `kimi-dev replies`.
   * @defaultValue undefined
   */
  waitingFor?: string | null;

  /**
   * When to look at the wait again, ISO-8601 (T14997).
   * @defaultValue undefined
   */
  waitingUntil?: string | null;

  /** ID of the parent task. `null` for root-level tasks. @defaultValue undefined */
  parentId?: string | null;

  /** Sort position within sibling scope. @defaultValue undefined */
  position?: number | null;

  /** Optimistic concurrency version for position changes. @defaultValue undefined */
  positionVersion?: number;

  /** Relative scope sizing (small/medium/large). NOT a time estimate. @defaultValue undefined */
  size?: TaskSize | null;

  /** Phase slug this task belongs to. @defaultValue undefined */
  phase?: string;

  /** File paths associated with this task. @defaultValue undefined */
  files?: string[];

  /**
   * Mixed acceptance criteria — free-text strings (legacy) and/or structured
   * {@link AcceptanceGate} objects (machine-verifiable).
   *
   * @epic T760
   * @task T780
   * @defaultValue undefined
   */
  acceptance?: AcceptanceItem[];

  /** IDs of tasks this task depends on. @defaultValue undefined */
  depends?: string[];

  /** Related task entries (non-dependency relationships). @defaultValue undefined */
  relates?: TaskRelation[];

  /** Gate status map (implemented/testsPassed/qaPassed). @defaultValue undefined */
  gates?: Record<string, boolean>;

  /** Epic lifecycle state. Only meaningful when `type = 'epic'`. @defaultValue undefined */
  epicLifecycle?: EpicLifecycle | null;

  /** When true, epic will not auto-complete when all children are done. @defaultValue undefined */
  noAutoComplete?: boolean | null;

  /** Reason the task is blocked (free-form text). @defaultValue undefined */
  blockedBy?: string;

  /** Timestamped notes appended during task lifecycle. @defaultValue undefined */
  notes?: string[];

  /** Classification labels for filtering and grouping. @defaultValue undefined */
  labels?: string[];

  /** Task origin/provenance category. @defaultValue undefined */
  origin?: TaskOrigin | null;

  /** ISO 8601 timestamp of task creation. Must not be in the future. */
  createdAt: string;

  /** ISO 8601 timestamp of last update. Set automatically on mutation. @defaultValue undefined */
  updatedAt?: string | null;

  /**
   * ISO 8601 timestamp of task completion. Set when `status` transitions to `'done'`.
   * See {@link CompletedTask} for the status-narrowed type where this is required.
   *
   * @defaultValue undefined
   */
  completedAt?: string;

  /**
   * ISO 8601 timestamp of task cancellation. Set when `status` transitions to `'cancelled'`.
   * See {@link CancelledTask} for the status-narrowed type where this is required.
   *
   * @defaultValue undefined
   */
  cancelledAt?: string;

  /**
   * Reason for cancellation. Required when `status = 'cancelled'`.
   * See {@link CancelledTask} for the status-narrowed type where this is required.
   *
   * @defaultValue undefined
   */
  cancellationReason?: string;

  /**
   * Why the task was cancelled (T14267). `superseded` / `duplicate` name a
   * {@link Task.replacedBy}; a done replacement covers the child in a parent
   * rollup with no waiver.
   *
   * @defaultValue undefined
   */
  cancellationKind?: CancellationKind;

  /**
   * The task that replaced this cancelled one (T14267). A task reference: it
   * follows a display-id re-mint like `parentId`.
   *
   * @defaultValue undefined
   */
  replacedBy?: string;

  /** Verification pipeline state. @defaultValue undefined */
  verification?: TaskVerification | null;

  /** Provenance tracking (who created/modified, which session). @defaultValue undefined */
  provenance?: TaskProvenance | null;

  /**
   * RCASD-IVTR+C pipeline stage this task is associated with.
   *
   * Valid values: research, consensus, architecture_decision, specification,
   * decomposition, implementation, validation, testing, release, contribution.
   *
   * Auto-assigned on creation; only moves forward through stages.
   * @task T060
   * @defaultValue undefined
   */
  pipelineStage?: string | null;

  /**
   * First-class human / owner assignee (`cleo assignee`, Studio boards).
   * Separate from the agent work lease in {@link Task.claim}: `cleo start`,
   * `cleo claim` and spawn never write it (T12502). @defaultValue undefined
   */
  assignee?: string | null;

  /**
   * The agent work lease held on this task, when one is recorded (T12502).
   * Absent when the task is unclaimed. Distinct from the human
   * {@link Task.assignee}. Read-only on the task object: full-row writes
   * never carry it, only the claim chokepoint changes it.
   * @defaultValue undefined
   */
  claim?: TaskClaim;

  /** Last claim generation, retained after release for monotonic re-claims. */
  claimEpoch?: number;

  /**
   * Abort reason when a worker was stopped due to runaway detection (T1658).
   *
   * Set by the sentient monitor when a worker exceeds its size-based budget
   * (`small` ≥ 30 min, `medium` ≥ 2 h, `large` ≥ 4 h). The field is
   * informational — callers may surface it in `cleo sentient monitor` output.
   *
   * @task T1658
   * @defaultValue undefined
   */
  abortReason?: string | null;
}

// ---------------------------------------------------------------------------
// Input types for task creation
// ---------------------------------------------------------------------------

/**
 * Input type for creating a new task via `addTask()`.
 *
 * Only the fields the caller MUST provide are required. All other fields
 * have sensible defaults applied by the creation logic:
 * - `status` defaults to `'pending'`
 * - `priority` defaults to `'medium'`
 * - `type` is inferred from parent context
 * - `size` defaults to `'medium'`
 */
export interface TaskCreate {
  /** Human-readable task title. Required, max 120 characters. */
  title: string;

  /**
   * Task description. **Required** — CLEO's anti-hallucination rules reject tasks
   * without a description, and require it to differ from the title.
   */
  description: string;

  /** Initial status. Defaults to `'pending'`. @defaultValue 'pending' */
  status?: TaskStatus;

  /** Priority level. Defaults to `'medium'`. @defaultValue 'medium' */
  priority?: TaskPriority;

  /** Task type. Inferred from parent context if not specified. @defaultValue undefined */
  type?: TaskType;

  /**
   * Task kind — intent of work. Defaults to `'work'` at the DB level.
   * DB column is named `role` (T9067 deferral).
   * @defaultValue 'work'
   * @task T944
   * @task T9072
   */
  kind?: TaskKind;

  /**
   * Task scope — granularity of work. Defaults to `'feature'` at the DB level.
   * @defaultValue 'feature'
   * @task T944
   */
  scope?: TaskScope;

  /**
   * Severity axis (OWNER-WRITE-ONLY). Valid for any `kind`.
   * @defaultValue undefined
   * @task T944
   */
  severity?: TaskSeverity | null;

  /** Who or what the task is waiting on (T14921). @defaultValue undefined */
  waitingOn?: TaskWaitingOn | null;

  /** Parent task ID for hierarchy placement. @defaultValue undefined */
  parentId?: string | null;

  /** Relative scope sizing. Defaults to `'medium'`. @defaultValue 'medium' */
  size?: TaskSize;

  /** Phase slug to assign. Inherited from project.currentPhase if not specified. @defaultValue undefined */
  phase?: string;

  /** Classification labels. @defaultValue undefined */
  labels?: string[];

  /** File paths associated with this task. @defaultValue undefined */
  files?: string[];

  /** Acceptance criteria (string or AcceptanceGate objects). @defaultValue undefined */
  acceptance?: AcceptanceItem[];

  /** IDs of tasks this task depends on. @defaultValue undefined */
  depends?: string[];

  /** Initial note to attach. @defaultValue undefined */
  notes?: string;

  /** Sort position. Auto-calculated if not specified. @defaultValue undefined */
  position?: number;
}

// ---------------------------------------------------------------------------
// Status-narrowed types (discriminated unions)
// ---------------------------------------------------------------------------

/**
 * A task with `status = 'done'`. Narrows {@link Task} to require `completedAt`.
 *
 * Use this type when you need to guarantee a completed task has its completion
 * timestamp — for example, in cycle-time calculations or archive operations.
 */
export type CompletedTask = Task & {
  /** Discriminant: status is always `'done'` for a completed task. */
  status: 'done';
  /** ISO 8601 timestamp of completion. Required for done tasks. */
  completedAt: string;
};

/**
 * A task with `status = 'cancelled'`. Narrows {@link Task} to require
 * `cancelledAt` and `cancellationReason`.
 *
 * Use this type when processing cancelled tasks where the cancellation
 * metadata is guaranteed to be present.
 */
export type CancelledTask = Task & {
  /** Discriminant: status is always `'cancelled'` for a cancelled task. */
  status: 'cancelled';
  /** ISO 8601 timestamp of cancellation. Required for cancelled tasks. */
  cancelledAt: string;
  /** Reason for cancellation. Required for cancelled tasks (min 5 chars). */
  cancellationReason: string;
};

/**
 * Severity assertion signed with the project identity.
 *
 * Explicit severity changes through CLI, params, or SDK receive signed
 * assertions bound to the actual task ID in the same transaction as the task
 * audit. Standalone legacy JSONL assertions remain historical evidence and
 * do not establish that a task mutation committed. Sorted-key serialization
 * lets verifiers reconstruct the signed payload.
 *
 * Renamed from the earlier `BugSeverityAttestation` (which was scoped only to
 * `cleo bug`).  The new name reflects that severity attestation is a
 * system-wide primitive usable by any task type (bug, feature, spike, etc.)
 * that carries a `--severity` flag.
 *
 * @task T9071
 * @adr ADR-054 (draft)
 */
export interface SeverityAttestation {
  /** ISO 8601 timestamp of the attestation. */
  timestamp: string;
  /** Task title at attestation time. */
  title: string;
  /** Severity level asserted by the signer (P0–P3). */
  severity: string;
  /** Optional epic the task is filed under. @defaultValue undefined */
  epic?: string;
  /** Optional pre-assigned task ID (if known at attestation time). @defaultValue undefined */
  taskId?: string;
  /** Signer's Ed25519 public key (hex, 64 hex characters). */
  signerPub: string;
}

/** Signed severity assertion; task audit persistence establishes commit provenance. */
export interface SignedSeverityAttestation extends SeverityAttestation {
  /** Ed25519 signature of the canonical assertion, excluding this signature field. */
  _sig: {
    /** Hex-encoded signature. */
    sig: string;
    /** Hex-encoded signing public key, matching signerPub. */
    pub: string;
    /** Bound session identifier attributed by the signing broker (T15383). */
    sessionId?: string;
    /** Bound agent identifier attributed by the signing broker (T15383). */
    agentId?: string;
    /** Bound agent role attributed by the signing broker (T15383). */
    role?: string;
    /** Signing mode used by the broker (`raw` for legacy canonical-JSON verification). */
    mode?: SigningMode;
    /** ISO-8601 timestamp when the broker produced the signature. */
    signedAt?: string;
  };
}

/** Phase status. */
export type PhaseStatus = 'pending' | 'active' | 'completed';

/** Phase definition. */
export interface Phase {
  /** Sort order of this phase in the project lifecycle. */
  order: number;
  /** Human-readable phase name. */
  name: string;
  /** Phase description. @defaultValue undefined */
  description?: string;
  /** Current phase lifecycle status. */
  status: PhaseStatus;
  /** ISO 8601 timestamp of when the phase started. @defaultValue undefined */
  startedAt?: string | null;
  /** ISO 8601 timestamp of when the phase completed. @defaultValue undefined */
  completedAt?: string | null;
}

/** Phase transition record. */
export interface PhaseTransition {
  /** Slug of the phase that transitioned. */
  phase: string;
  /** Type of transition that occurred. */
  transitionType: 'started' | 'completed' | 'rollback';
  /** ISO 8601 timestamp of the transition. */
  timestamp: string;
  /** Number of tasks in the phase at transition time. */
  taskCount: number;
  /** Previous phase slug for rollback transitions. @defaultValue undefined */
  fromPhase?: string | null;
  /** Optional reason for the transition. @defaultValue undefined */
  reason?: string;
}

/** Release status. */
export type ReleaseStatus = 'planned' | 'active' | 'released';

/** Release definition. */
export interface Release {
  /** Semantic version string (e.g. `"v2026.4.0"`). */
  version: string;
  /** Current release lifecycle status. */
  status: ReleaseStatus;
  /** Target release date in ISO 8601. @defaultValue undefined */
  targetDate?: string | null;
  /** Actual release date in ISO 8601. @defaultValue undefined */
  releasedAt?: string | null;
  /** Task IDs included in this release. */
  tasks: string[];
  /** Release notes text. @defaultValue undefined */
  notes?: string | null;
  /** Generated changelog content. @defaultValue undefined */
  changelog?: string | null;
}

/** Project metadata. */
export interface ProjectMeta {
  /** Project name from `.cleo/project-context.json`. */
  name: string;
  /** Slug of the currently active phase. @defaultValue undefined */
  currentPhase?: string | null;
  /** Phase definitions keyed by slug. */
  phases: Record<string, Phase>;
  /** Ordered history of phase transitions. @defaultValue undefined */
  phaseHistory?: PhaseTransition[];
  /** Release definitions for the project. @defaultValue undefined */
  releases?: Release[];
}

/** File metadata (_meta block). */
export interface FileMeta {
  /** Schema version of the task data file. */
  schemaVersion: string;
  /** Spec version for forward compatibility. @defaultValue undefined */
  specVersion?: string;
  /** Integrity checksum of the data file. */
  checksum: string;
  /** Configuration version used when the file was last written. */
  configVersion: string;
  /** ID of the last session that modified this file. @defaultValue undefined */
  lastSessionId?: string | null;
  /** ID of the currently active session. @defaultValue undefined */
  activeSession?: string | null;
  /** Number of active sessions at last write. @defaultValue undefined */
  activeSessionCount?: number;
  /** Path to the sessions storage file. @defaultValue undefined */
  sessionsFile?: string | null;
  /** Monotonically increasing file generation counter. @defaultValue undefined */
  generation?: number;
}

/** Session note in taskWork block. */
export interface SessionNote {
  /** Note text content. */
  note: string;
  /** ISO 8601 timestamp of when the note was recorded. */
  timestamp: string;
  /** Conversation ID for multi-turn context. @defaultValue undefined */
  conversationId?: string | null;
  /** Agent that recorded this note. @defaultValue undefined */
  agent?: string | null;
}

/** Task work state. */
export interface TaskWorkState {
  /** ID of the task currently being worked on. @defaultValue undefined */
  currentTask?: string | null;
  /** Slug of the current project phase. @defaultValue undefined */
  currentPhase?: string | null;
  /** ISO 8601 timestamp until which work is blocked. @defaultValue undefined */
  blockedUntil?: string | null;
  /** Most recent session note (legacy, use sessionNotes). @defaultValue undefined */
  sessionNote?: string | null;
  /** Ordered list of session notes. @defaultValue undefined */
  sessionNotes?: SessionNote[];
  /** Suggested next action for the agent. @defaultValue undefined */
  nextAction?: string | null;
  /** ID of the primary session managing this work state. @defaultValue undefined */
  primarySession?: string | null;
}

/**
 * A leased agent claim on a task (T12502 · epic T12497).
 *
 * Taken by `cleo start`, `cleo claim` and spawn with a compare-and-set in the
 * same write transaction; renewed by the holder session's activity or
 * `cleo claim <id> --renew`; released by `cleo stop`, completion,
 * cancellation, archive and the holder session ending. A claim whose
 * `leaseExpiresAt` has passed stays recorded until another session takes it
 * over explicitly (`--take-over`, audited).
 *
 * @task T12502
 */
export interface TaskClaim {
  /** Session holding the lease. */
  sessionId: string;
  /** Agent identity of the holder (`CLEO_AGENT_ID` / spawn handle), or `null`. */
  agentId: string | null;
  /** ISO-8601 UTC instant the lease was taken. */
  claimedAt: string;
  /** ISO-8601 UTC instant the lease lapses unless renewed. */
  leaseExpiresAt: string;
  /** Monotonic claim generation; zero for claims written before task/v1 epochs. */
  epoch?: number;
}
