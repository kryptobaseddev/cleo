/**
 * Validate / Check Domain Operations
 *
 * T982 extension: Added new types for gate, archive, coherence, compliance-sync,
 * grade, canon, workflow-compliance, verify-explain, and all protocol subtypes.
 */

import type { ReviewJudgement, ReviewPacket, ReviewVerdict } from '../review-verdict.js';

export type ValidationSeverity = 'error' | 'warning' | 'info';

export interface ValidationViolation {
  rule: string;
  severity: ValidationSeverity;
  message: string;
  field?: string;
  value?: unknown;
  expected?: unknown;
  line?: number;
}

export interface ComplianceMetrics {
  total: number;
  passed: number;
  failed: number;
  score: number;
  byProtocol: Record<string, { passed: number; failed: number }>;
  bySeverity: Record<ValidationSeverity, number>;
}

export interface ValidateSchemaParams {
  fileType?: 'todo' | 'config' | 'archive' | 'log' | 'manifest';
  filePath?: string;
  type?: string;
  data?: unknown;
}
export interface ValidateSchemaResult {
  valid: boolean;
  schemaVersion: string;
  violations: ValidationViolation[];
}

export interface ValidateProtocolBaseParams {
  mode?: 'task' | 'manifest';
  taskId?: string;
  manifestFile?: string;
  strict?: boolean;
}

export interface ValidateProtocolParams extends ValidateProtocolBaseParams {
  protocolType?: string;
  votingMatrixFile?: string;
  epicId?: string;
  specFile?: string;
  hasCodeChanges?: boolean;
  adrContent?: string;
  status?: 'proposed' | 'accepted' | 'superseded' | 'deprecated';
  hitlReviewed?: boolean;
  downstreamFlagged?: boolean;
  persistedInDb?: boolean;
  specMatchConfirmed?: boolean;
  testSuitePassed?: boolean;
  protocolComplianceChecked?: boolean;
  framework?: string;
  testsRun?: number;
  testsPassed?: number;
  testsFailed?: number;
  coveragePercent?: number;
  coverageThreshold?: number;
  ivtLoopConverged?: boolean;
  ivtLoopIterations?: number;
  version?: string;
  hasChangelog?: boolean;
  artifactType?: string;
  buildPassed?: boolean;
  hasAttestation?: boolean;
  hasSbom?: boolean;
}

export interface ValidateProtocolResult {
  taskId: string;
  protocol: string;
  passed: boolean;
  score: number;
  violations: ValidationViolation[];
  requirements: { total: number; met: number; failed: number };
}

export interface ValidateTaskParams {
  taskId: string;
  checkMode?: 'basic' | 'strict' | 'anti-hallucination';
}
export interface ValidateTaskResult {
  taskId: string;
  valid: boolean;
  violations: ValidationViolation[];
  checks: {
    idUniqueness: boolean;
    titleDescriptionDifferent: boolean;
    validStatus: boolean;
    noFutureTimestamps: boolean;
    noDuplicateDescription: boolean;
  };
}

export interface ValidateManifestParams {
  entry?: string;
  taskId?: string;
}
export interface ValidateManifestResult {
  valid: boolean;
  entry: { id: string; file: string; exists: boolean };
  violations: ValidationViolation[];
}

export interface ValidateOutputParams {
  taskId?: string;
  filePath: string;
}
export interface ValidateOutputResult {
  taskId: string;
  filePath: string;
  valid: boolean;
  checks: {
    fileExists: boolean;
    hasTaskHeader: boolean;
    hasStatus: boolean;
    hasSummary: boolean;
    linkedToTask: boolean;
  };
  violations: ValidationViolation[];
}

export interface ValidateComplianceSummaryParams {
  scope?: string;
  since?: string;
  detail?: boolean;
  limit?: number;
  type?: string;
  taskId?: string;
  days?: number;
  global?: unknown;
}
export type ValidateComplianceSummaryResult = ComplianceMetrics;

export interface ValidateComplianceViolationsParams {
  severity?: ValidationSeverity;
  protocol?: string;
}
export interface ValidateComplianceViolationsResult {
  violations: Array<ValidationViolation & { taskId: string; protocol: string; timestamp: string }>;
  total: number;
}

export interface ValidateTestStatusParams {
  taskId?: string;
  format?: string;
}
export interface ValidateTestStatusResult {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  passRate: number;
  byTask?: Record<string, { passed: number; failed: number }>;
}

export interface ValidateTestCoverageParams {
  taskId?: string;
}
export interface ValidateTestCoverageResult {
  lineCoverage: number;
  branchCoverage: number;
  functionCoverage: number;
  statementCoverage: number;
  threshold: number;
  meetsThreshold: boolean;
}

export interface ValidateCoherenceParams {
  taskId?: string;
}
export interface ValidateCoherenceResult {
  passed: boolean;
  issues: string[];
  warnings: string[];
}

/**
 * Result of `check.gate.run` — typed gates executed, nothing persisted.
 *
 * Structurally the core preview payload; declared here so the dispatch layer
 * narrows it without importing from core.
 *
 * @task T12308
 */
export interface ValidateGateRunResult {
  /** Task whose typed gates were run. */
  taskId: string;
  /** Number of typed gates found on the acceptance array. */
  gateCount: number;
  /** One result per typed gate, in acceptance-array order. */
  results: unknown[];
  /** True when no gate returned `fail` or `error`. */
  passed: boolean;
  /** Always false — `--run` observes, `--evidence` attests. */
  persisted: false;
  /**
   * Whether each result was cached for a later `--no-run` or attesting write
   * (T13512), and why not when it was not. A cached pass is keyed on `head`,
   * the dirty-tree fingerprint, the cwd and the gate's inputs, so a write after
   * any of those changes misses it.
   */
  cache?: {
    /** HEAD the passes were cached under, or null outside a git checkout. */
    head: string | null;
    /**
     * One entry per result, in `results` order. A gate that runs in a declared
     * evidence repository (`repo`, T14078) names it and the HEAD its pass is
     * keyed under there.
     */
    entries: Array<{
      index: number;
      req?: string;
      cached: boolean;
      reason?: string;
      /** How to repair a refused input before running the gate again. */
      fix?: string;
      repo?: string;
      head?: string | null;
    }>;
  };
  /** Present when the task carries no typed gates. */
  note?: string;
}

export interface ValidateGateParams {
  taskId: string;
  gate?: string;
  value?: boolean;
  agent?: string;
  all?: boolean;
  reset?: boolean;
  evidence?: string;
  sessionId?: string;
  /**
   * Acknowledge that the same evidence atom is being applied to more than 3
   * distinct tasks in this session (T1502 / P0-6).  Without this flag,
   * such reuse triggers a warning (or a hard reject in strict mode when
   * `CLEO_STRICT_EVIDENCE=1`).
   */
  sharedEvidence?: boolean;
  /**
   * `--no-run` (T12621): serve typed gates from the result cache and execute
   * none; a gate without a fresh cached pass refuses with `E_GATE_NOT_CACHED`.
   */
  noRun?: boolean;
  /**
   * `--run-typed` (T13521): execute uncached typed gates during this write.
   * Without it a write reads cached passes only (owner decision).
   */
  runTyped?: boolean;
  /**
   * `cleo verify --run --req A,B` (T13486): run and cache only the typed gates
   * with these REQ-IDs (comma-separated); the others are not run.
   */
  req?: string;
  /**
   * `cleo verify --criterion` (T14199): record a per-criterion receipt from
   * `evidence` (one `satisfies:` plus a `decision:` or stored-document
   * `files:` atom) instead of a gate. Exclusive with `gate`, `all` and `reset`.
   */
  criterion?: boolean;
}
export interface ValidateGateResult {
  taskId: string;
  gates: Record<string, boolean>;
  passed: boolean;
  round: number;
}

export interface ValidateVerifyExplainParams {
  taskId: string;
}
export interface ValidateVerifyExplainResult {
  taskId: string;
  title?: string;
  status?: string;
  passed: boolean;
  round: number;
  gates: Record<string, boolean>;
  evidence: Record<string, unknown[]>;
  requiredGates: string[];
  missingGates: string[];
  explanation: string;
}

export type ArchiveReportTypeAlias =
  | 'summary'
  | 'by-phase'
  | 'by-label'
  | 'by-priority'
  | 'cycle-times'
  | 'trends';

export interface ValidateArchiveStatsParams {
  period?: number;
  report?: ArchiveReportTypeAlias;
  since?: string;
  until?: string;
}
export type ValidateArchiveStatsResult = Record<string, unknown>;

export interface ValidateGradeParams {
  sessionId: string;
}
export type ValidateGradeResult = Record<string, unknown>;

export interface ValidateGradeListParams {
  sessionId?: string;
  limit?: number;
  offset?: number;
}
export interface ValidateGradeListResult {
  grades: unknown[];
  total: number;
  filtered: number;
}

export interface ValidateCanonParams {
  taskId?: string;
}
export interface ValidateCanonResult {
  passed: boolean;
  violations: unknown[];
  assertions: Array<{ passed: boolean }>;
}

/**
 * Params for `check.canon.docs` — the T9796 docs-routing CI gate.
 *
 * `baseRef` defaults to `origin/main` and is overridden in CI to
 * `origin/${{ github.base_ref }}` so PRs targeting any branch work.
 * `candidateFiles` is a test seam — when supplied, bypasses `git diff`
 * and treats the list as the candidate set.
 *
 * @task T9796 — E-DOCS-CANON-LOCKDOWN
 */
export interface ValidateCanonDocsParams {
  baseRef?: string;
  candidateFiles?: ReadonlyArray<string>;
}

/**
 * Result envelope returned by `check.canon.docs`.
 *
 * @task T9796
 */
export interface ValidateCanonDocsResult {
  passed: boolean;
  baseRef: string;
  scanned: number;
  violations: ReadonlyArray<{
    file: string;
    kind: string;
    matchedPath: string;
    fix: string;
  }>;
  mode: 'enforced' | 'no-canon';
}

export interface ValidateWorkflowComplianceParams {
  since?: string;
}
export type ValidateWorkflowComplianceResult = Record<string, unknown>;

export interface ValidateComplianceRecordParams {
  taskId: string;
  result: string;
  protocol?: string;
  violations?: Array<{ code: string; message: string; severity: 'error' | 'warning' }>;
}
export interface ValidateComplianceRecordResult {
  taskId: string;
  recorded: string;
  metrics: ComplianceMetrics;
}

export interface ValidateTestRunParams {
  scope?: string;
  pattern?: string;
  parallel?: boolean;
}
export interface ValidateTestRunResult {
  status: ValidateTestStatusResult;
  coverage: ValidateTestCoverageResult;
  duration: string;
  output?: string;
}

export interface ValidateComplianceSyncParams {
  force?: boolean;
}
export type ValidateComplianceSyncResult = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Typed operation record (Wave D adapter — T975)
// ---------------------------------------------------------------------------

/**
 * Params for check.review.packet: the review packet for one task on a PR (T14879).
 *
 * @task T14879
 */
export interface CheckReviewPacketParams {
  /** The PR number. */
  prNumber: number;
  /** The task whose criteria are judged. */
  taskId: string;
}

/**
 * Params for check.review.check: each criterion's review state on the PR head (T14879).
 *
 * @task T14879
 */
export interface CheckReviewCheckParams {
  /** The PR number. */
  prNumber: number;
  /** Task ids, comma-separated. */
  taskIds: string;
  /** Only these criteria, comma-separated (default: the PR's Closes: line, else all). */
  acs?: string;
}

/** Result of check.review.check (T14879). */
export interface CheckReviewCheckResult {
  /** The PR number. */
  prNumber: number;
  /** True when every claimed criterion has a met verdict on the current head. */
  ready: boolean;
  /** One judgement per task. */
  checks: Array<ReviewJudgement & { taskId: string }>;
}

/**
 * Params for check.review.verdict: record the caller's verdict on one criterion,
 * under the caller's own session and bound to the PR head (T14879).
 *
 * @task T14879
 */
export interface CheckReviewVerdictParams {
  /** The PR number. */
  prNumber: number;
  /** The task. */
  taskId: string;
  /** The criterion alias (AC1, AC2, ...). */
  ac: string;
  /** Whether the diff implements the criterion. */
  verdict: 'met' | 'unmet';
  /** What in the diff does or does not implement it. */
  reason: string;
  /** packetSha256 of the packet reviewed. */
  packetSha256: string;
  /** With met: the id of the earlier unmet verdict on this head it answers. */
  answers?: string;
  /** Record a shadow verdict that never counts toward a merge. */
  shadow?: boolean;
  /**
   * The reviewing agent's id. Over cleo-rpc this is the authenticated caller's
   * label, so the verdict is attributed to the remote caller and never to the
   * host process's `CLEO_AGENT_ID`.
   */
  agent?: string;
  /** Reject the verdict when the retained claim generation differs (task/v1 fencing). */
  expectedEpoch?: number;
}

/** A counted verdict may be durable while GitHub still shows the previous review. */
export interface ReviewRefreshReceipt {
  /** A detached or coalesced refresh is pending until independently confirmed. */
  status: 'pending' | 'skipped';
  /** Why no new child started, when applicable. */
  reason?: string;
  /** Recheck just this PR if the status stays stale. */
  fix: string;
}

/**
 * Typed operation record for the check domain.
 *
 * Maps each operation name (as dispatched by the registry — no domain prefix)
 * to its `[Params, Result]` tuple. Used by `TypedDomainHandler<CheckOps>`
 * in the dispatch layer to provide compile-time narrowing of params.
 *
 * @task T1423 — check typed narrowing (T975 follow-on)
 */
export type CheckOps = {
  readonly schema: readonly [ValidateSchemaParams, ValidateSchemaResult];
  readonly task: readonly [ValidateTaskParams, ValidateTaskResult];
  readonly manifest: readonly [ValidateManifestParams, ValidateManifestResult];
  readonly output: readonly [ValidateOutputParams, ValidateOutputResult];
  readonly 'compliance.summary': readonly [
    ValidateComplianceSummaryParams,
    ValidateComplianceSummaryResult,
  ];
  readonly 'compliance.record': readonly [
    ValidateComplianceRecordParams,
    ValidateComplianceRecordResult,
  ];
  readonly 'compliance.sync': readonly [ValidateComplianceSyncParams, ValidateComplianceSyncResult];
  readonly test: readonly [ValidateTestStatusParams, ValidateTestStatusResult];
  readonly 'test.run': readonly [ValidateTestRunParams, ValidateTestRunResult];
  readonly 'test.coverage': readonly [ValidateTestCoverageParams, ValidateTestCoverageResult];
  readonly coherence: readonly [ValidateCoherenceParams, ValidateCoherenceResult];
  readonly 'gate.status': readonly [ValidateGateParams, ValidateGateResult];
  readonly 'gate.set': readonly [ValidateGateParams, ValidateGateResult];
  readonly 'gate.run': readonly [ValidateGateParams, ValidateGateRunResult];
  readonly 'verify.explain': readonly [ValidateVerifyExplainParams, ValidateVerifyExplainResult];
  readonly 'archive.stats': readonly [ValidateArchiveStatsParams, ValidateArchiveStatsResult];
  readonly grade: readonly [ValidateGradeParams, ValidateGradeResult];
  readonly 'grade.list': readonly [ValidateGradeListParams, ValidateGradeListResult];
  readonly canon: readonly [ValidateCanonParams, ValidateCanonResult];
  readonly 'canon.docs': readonly [ValidateCanonDocsParams, ValidateCanonDocsResult];
  readonly 'workflow.compliance': readonly [
    ValidateWorkflowComplianceParams,
    ValidateWorkflowComplianceResult,
  ];
  readonly protocol: readonly [ValidateProtocolParams, ValidateProtocolResult];
  readonly 'review.packet': readonly [CheckReviewPacketParams, ReviewPacket];
  readonly 'review.check': readonly [CheckReviewCheckParams, CheckReviewCheckResult];
  readonly 'review.verdict': readonly [
    CheckReviewVerdictParams,
    ReviewVerdict & { mergeClose?: ReviewRefreshReceipt },
  ];
};
