/**
 * Shared signed-by-run CI scope-gate manifest resolver and verifier
 * (D11295, T15241).
 *
 * Consumed by both `pr-evidence.ts` and `ci-evidence.ts` (and `merge-close.ts`)
 * so PR provenance, merge-commit CI, and the merge sweep share ONE verified
 * scope result and persist its workflow run id and manifest SHA-256 digest.
 *
 * Safety invariants:
 * - Only a completed `success` run posted by the pinned app and pinned workflow
 *   file can issue a `not-applicable` verdict.
 * - Missing, failed, cancelled, pending, unreadable, or classifier-error
 *   results NEVER become `not-applicable`.
 * - A code diff, mixed diff, Markdown file under any code root (`packages/`,
 *   `crates/`, `scripts/`, `.github/`, or configured `codeRoots`), or
 *   workflow-editing PR can NEVER become `not-applicable`.
 * - Workflow-editing PRs keep default-branch `push`-only trust.
 * - Historical pre-scope-gate merged PRs may be attested ONLY by a pinned
 *   `workflow_dispatch` backfill run executed on the repository's default
 *   branch whose manifest binds the exact PR number, merge SHA, changed paths,
 *   and default-branch workflow definition SHA.
 *
 * @task T15241
 * @epic T15238
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CiScopeGateConfig } from '@cleocode/contracts/project-context.js';
import {
  CI_SCOPE_MANIFEST_DEFAULT_ARTIFACT,
  CI_SCOPE_MANIFEST_FILENAME,
  type CiScopeClassification,
  type CiScopeGateVerdict,
  type CiScopeManifest,
  type CiScopeManifestRef,
  type CiScopeTriggerEvent,
  ciScopeManifestSchema,
} from '@cleocode/contracts/release/ci-scope-manifest.js';
import { boundedExecOptions, execQuerySync } from '@cleocode/paths';
import { discoveryEnv, isGitWorkTree } from '../git/work-tree.js';
import { allocateScratch, releaseScratch } from '../paths.js';
import { isDocumentArtifact } from '../tasks/gate-notes.js';
import { extractRepoOwnerAndName, ghQueryTimeoutMs, isGhCliAvailable } from './github-pr.js';

/** Strict workflow file path regex matching `.github/workflows/<name>.yml|yaml`. */
const SCOPE_WORKFLOW_FILE_REGEX = /^\.github\/workflows\/[^/]+\.ya?ml$/;

/**
 * Built-in code roots whose files are ALWAYS code for CI scope classification
 * even when they carry documentation extensions (e.g. runtime templates under
 * `packages/` or workflow docs under `.github/`). Matches `CI_CODE_ROOTS` in
 * `ci-evidence.ts`.
 */
export const SCOPE_BUILTIN_CODE_ROOTS: readonly string[] = Object.freeze([
  'packages/',
  'crates/',
  'scripts/',
  '.github/',
]);

/** Most recent `workflow_dispatch` runs inspected for a historical-SHA backfill. */
const MAX_BACKFILL_RUNS_SCANNED = 20;

/** GitHub.com numeric app id for the built-in `github-actions` app (matches `cut.ts`). */
export const GITHUB_ACTIONS_APP_ID = 15368;

/** One scope-gate check/workflow run observed on GitHub. */
export interface ScopeRunRecord {
  /** GitHub Actions workflow run id (used to download the manifest artifact). */
  readonly runId: number;
  /** Check-run (job) name of the scope gate. */
  readonly checkName: string;
  /** Posting GitHub App slug (e.g. `github-actions`), when known. */
  readonly appSlug?: string;
  /** Posting GitHub App numeric id, when known. */
  readonly appId?: number;
  /** Workflow file path (e.g. `.github/workflows/ci-scope-gate.yml`), when known. */
  readonly workflowPath?: string;
  /** Triggering GitHub event (`pull_request`, `push`, `workflow_dispatch`, …). */
  readonly event?: string;
  /** Branch the workflow ran on (required to equal `defaultBranch` for backfill). */
  readonly headBranch?: string;
  /** Repository's default branch (e.g. `main`), when known. */
  readonly defaultBranch?: string;
  /** Commit SHA the workflow run executed against. */
  readonly headSha: string;
  /** Check/run status (`queued`, `in_progress`, `completed`, …). */
  readonly status: string;
  /** Check/run conclusion (`success`, `failure`, `cancelled`, …), or null while running. */
  readonly conclusion: string | null;
  /** Workflow run attempt number (1 = first attempt). */
  readonly attempt?: number;
  /** Workflow display title (used to prioritize matching backfill candidates). */
  readonly displayTitle?: string;
}

/** Result of reading `evidence.ciScopeGate` from `.cleo/project-context.json`. */
export type ReadCiScopeGateResult =
  | { readonly configured: false }
  | { readonly configured: true; readonly ok: true; readonly config: CiScopeGateConfig }
  | { readonly configured: true; readonly ok: false; readonly reason: string };

/** Failure status categories returned when scope manifest verification refuses. */
export type CiScopeFailureStatus =
  | 'missing'
  | 'pending'
  | 'failed'
  | 'cancelled'
  | 'untrusted'
  | 'unreadable'
  | 'classifier-error'
  | 'mismatch'
  | 'policy-violation';

/** Result of verifying a scope-gate run and its uploaded manifest. */
export type CiScopeVerificationResult =
  | {
      readonly ok: true;
      readonly manifest: CiScopeManifest;
      readonly ref: CiScopeManifestRef;
      /**
       * True ONLY when the verified manifest classifies the diff as `docs-only`,
       * selects zero heavy jobs, marks `testsPassed` and `qaPassed` as
       * `not-applicable`, and CLEO independently confirms every changed path is
       * documentation outside all code roots and workflow files.
       */
      readonly notApplicable: boolean;
    }
  | {
      readonly ok: false;
      readonly status: CiScopeFailureStatus;
      readonly reason: string;
    };

/** Expected authoritative PR/commit facts that a scope manifest MUST bind. */
export interface ExpectedScopeBinding {
  /** Lowercased `owner/repo` slug when known (null for non-GitHub checkouts). */
  readonly repository: string | null;
  /** PR number being judged. */
  readonly prNumber: number;
  /** Final PR head SHA, when known. */
  readonly headSha?: string;
  /** Merge commit SHA (40-char hex). */
  readonly mergeCommitSha: string;
  /** Expected base SHA (merge first parent or PR base), when known. */
  readonly baseSha?: string | null;
  /** Complete changed-file paths from GitHub. */
  readonly changedPaths: readonly string[];
  /** Present when changed-file pagination failed (forces refusal). */
  readonly changedFilesError?: string;
  /** Expected workflow definition blob SHA or SHA-256 at the run's ref, when readable. */
  readonly workflowDefinitionSha?: string | null;
  /** True when the PR touches any pinned workflow file (enforces push-only trust). */
  readonly mainOnly: boolean;
  /** True when verifying a historical-SHA `workflow_dispatch` backfill run. */
  readonly isBackfill: boolean;
}

/** Result of fetching raw manifest bytes for a workflow run. */
export type FetchScopeManifestBytesResult =
  | { readonly ok: true; readonly rawBytes: Buffer }
  | { readonly ok: false; readonly reason: string };

/** Injectable I/O dependencies for {@link resolveCiScopeManifest}. */
export interface ResolveCiScopeManifestDeps {
  /** Fetch scope check runs for a commit SHA (`mergeCommitSha` or `headSha`). */
  readonly fetchCommitScopeRuns?: (
    sha: string,
    config: CiScopeGateConfig,
    cwd: string,
  ) => Promise<{ ok: true; runs: ScopeRunRecord[] } | { ok: false; reason: string }>;
  /** Fetch recent `workflow_dispatch` runs of the pinned scope workflow on the default branch. */
  readonly fetchBackfillRuns?: (
    config: CiScopeGateConfig,
    cwd: string,
  ) => Promise<{ ok: true; runs: ScopeRunRecord[] } | { ok: false; reason: string }>;
  /** Fetch the raw `ci-scope-manifest.json` bytes uploaded by `runId`. */
  readonly fetchManifestBytes?: (
    runId: number,
    artifactName: string,
    cwd: string,
  ) => Promise<FetchScopeManifestBytesResult>;
  /** Read the git blob SHA of `workflowPath` at `commitSha` for definition-SHA cross-checking. */
  readonly readWorkflowDefinitionSha?: (
    commitSha: string,
    workflowPath: string,
    cwd: string,
  ) => string | null;
  /** Read the first parent of `mergeCommitSha` for base-SHA cross-checking. */
  readonly readFirstParentSha?: (mergeCommitSha: string, cwd: string) => string | null;
}

/** Input to {@link resolveCiScopeManifest}. */
export interface ResolveCiScopeManifestInput {
  /** Validated scope-gate config from `evidence.ciScopeGate`. */
  readonly config: CiScopeGateConfig;
  /** Execution checkout root for `gh` and `git`. */
  readonly executionRoot: string;
  /** Lowercased `owner/repo` slug when known. */
  readonly repository: string | null;
  /** PR number. */
  readonly prNumber: number;
  /** PR head SHA, when known. */
  readonly headSha?: string;
  /** Merge commit SHA (40-char hex). */
  readonly mergeCommitSha: string;
  /** Complete changed-file inventory for the PR. */
  readonly changedPaths: readonly string[];
  /** Set when changed-file pagination failed. */
  readonly changedFilesError?: string;
  /** True when the PR edits any pinned workflow file. */
  readonly mainOnly: boolean;
}

/**
 * Parse and validate `evidence.ciScopeGate` from a parsed
 * `.cleo/project-context.json` object.
 *
 * Returns `{ configured: false }` when the key is absent. When present, EVERY
 * required pin (`name`, `app`, `workflow`) MUST be valid; a partially pinned
 * or malformed declaration returns `{ configured: true, ok: false, reason }`
 * so callers fail closed instead of trusting an unpinned check.
 *
 * @param projectContext - Parsed `.cleo/project-context.json`, or null.
 * @returns Structured configuration result.
 * @task T15241
 */
export function readCiScopeGateDetailed(
  projectContext?: Record<string, unknown> | null,
): ReadCiScopeGateResult {
  if (typeof projectContext !== 'object' || projectContext === null) return { configured: false };
  const evidence = projectContext.evidence;
  if (typeof evidence !== 'object' || evidence === null) return { configured: false };
  const raw = (evidence as Record<string, unknown>).ciScopeGate;
  if (raw === undefined || raw === null) return { configured: false };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      configured: true,
      ok: false,
      reason: 'evidence.ciScopeGate must be an object with pinned { name, app, workflow } fields.',
    };
  }
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const app =
    typeof obj.app === 'string' && obj.app.trim() !== ''
      ? obj.app.trim()
      : typeof obj.app === 'number' && Number.isInteger(obj.app) && obj.app > 0
        ? obj.app
        : null;
  const workflow = typeof obj.workflow === 'string' ? obj.workflow.trim() : '';
  if (!name) {
    return {
      configured: true,
      ok: false,
      reason: 'evidence.ciScopeGate.name must be a non-empty check name.',
    };
  }
  if (app === null) {
    return {
      configured: true,
      ok: false,
      reason:
        'evidence.ciScopeGate.app must pin the GitHub App slug (e.g. "github-actions") or positive numeric app id.',
    };
  }
  if (!SCOPE_WORKFLOW_FILE_REGEX.test(workflow)) {
    return {
      configured: true,
      ok: false,
      reason:
        'evidence.ciScopeGate.workflow must pin a workflow file path (e.g. ".github/workflows/ci-scope-gate.yml").',
    };
  }
  const artifact =
    typeof obj.artifact === 'string' && obj.artifact.trim() !== ''
      ? obj.artifact.trim()
      : CI_SCOPE_MANIFEST_DEFAULT_ARTIFACT;
  let codeRoots: string[] | undefined;
  if (obj.codeRoots !== undefined) {
    if (
      !Array.isArray(obj.codeRoots) ||
      !obj.codeRoots.every((r) => typeof r === 'string' && r.trim() !== '')
    ) {
      return {
        configured: true,
        ok: false,
        reason: 'evidence.ciScopeGate.codeRoots must be an array of non-empty directory prefixes.',
      };
    }
    codeRoots = (obj.codeRoots as string[]).map((r) => normalizePrefix(r));
  }
  const allowBackfill = typeof obj.allowBackfill === 'boolean' ? obj.allowBackfill : true;
  return {
    configured: true,
    ok: true,
    config: {
      name,
      app,
      workflow,
      artifact,
      ...(codeRoots ? { codeRoots } : {}),
      allowBackfill,
    },
  };
}

/**
 * Convenience reader returning the validated {@link CiScopeGateConfig} or `null`
 * when absent or invalid. Prefer {@link readCiScopeGateDetailed} on validation
 * paths so misconfigurations fail closed with an explanation.
 *
 * @param projectContext - Parsed `.cleo/project-context.json`, or null.
 * @returns Validated config or null.
 * @task T15241
 */
export function readCiScopeGate(
  projectContext?: Record<string, unknown> | null,
): CiScopeGateConfig | null {
  const res = readCiScopeGateDetailed(projectContext);
  return res.configured && res.ok ? res.config : null;
}

/** Normalize a directory prefix to a slash-terminated repo-relative form. */
function normalizePrefix(prefix: string): string {
  const cleaned = prefix.trim().replace(/^\.\//, '');
  return cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
}

/** Normalize a repo-relative changed path (strip leading `./`). */
function normalizeChangedPath(path: string): string {
  return path.trim().replace(/^\.\//, '');
}

/** Strip `@<ref>` suffix from a GitHub Actions workflow path. */
function stripWorkflowRef(path: string): string {
  return path.replace(/@.*$/, '');
}

/**
 * Whether a changed path qualifies as pure documentation outside all built-in
 * and project-configured code roots (T15241).
 *
 * Never relaxes {@link isDocumentArtifact} or {@link SCOPE_BUILTIN_CODE_ROOTS}:
 * Markdown under `packages/`, `crates/`, `scripts/`, `.github/`, or any extra
 * `codeRoots` entry ALWAYS evaluates false (treated as code).
 *
 * @param path - Repo-relative changed path.
 * @param extraCodeRoots - Optional project-configured additional code-root prefixes.
 * @returns True only when the path is pure documentation outside every code root.
 * @task T15241
 */
export function isScopeDocsPath(path: string, extraCodeRoots?: readonly string[]): boolean {
  const normalized = normalizeChangedPath(path);
  if (!normalized || !isDocumentArtifact(normalized)) return false;
  if (SCOPE_BUILTIN_CODE_ROOTS.some((root) => normalized.startsWith(root))) return false;
  if (extraCodeRoots?.some((root) => normalized.startsWith(normalizePrefix(root)))) return false;
  return true;
}

/**
 * Classify a PR or commit's changed paths using the canonical scope-gate rules
 * (T15241). Used both in tests and as the reference classifier matching
 * `packages/core/templates/github/workflows/ci-scope-gate.yml.tmpl`.
 *
 * @param changedPaths - Repo-relative changed paths from the diff.
 * @param opts - Optional extra code roots and default heavy jobs.
 * @returns Canonical classification, selected jobs, gate verdicts, and reasons.
 * @task T15241
 */
export function classifyScopePaths(
  changedPaths: readonly string[],
  opts: {
    readonly codeRoots?: readonly string[];
    readonly defaultJobs?: readonly string[];
  } = {},
): {
  readonly classification: CiScopeClassification;
  readonly selectedJobs: string[];
  readonly gateVerdicts: {
    readonly implemented: CiScopeGateVerdict;
    readonly testsPassed: CiScopeGateVerdict;
    readonly qaPassed: CiScopeGateVerdict;
  };
  readonly reasons: string[];
} {
  const normalized = [...new Set(changedPaths.map(normalizeChangedPath).filter(Boolean))].sort();
  if (normalized.length === 0) {
    return {
      classification: 'unknown',
      selectedJobs: [],
      gateVerdicts: {
        implemented: 'unknown',
        testsPassed: 'unknown',
        qaPassed: 'unknown',
      },
      reasons: ['No changed paths were found; refusing to assume not-applicable.'],
    };
  }
  const docPaths: string[] = [];
  const codePaths: string[] = [];
  for (const path of normalized) {
    if (isScopeDocsPath(path, opts.codeRoots)) docPaths.push(path);
    else codePaths.push(path);
  }
  if (codePaths.length === 0) {
    return {
      classification: 'docs-only',
      selectedJobs: [],
      gateVerdicts: {
        implemented: 'required',
        testsPassed: 'not-applicable',
        qaPassed: 'not-applicable',
      },
      reasons: [
        `All ${docPaths.length} changed path(s) are documentation outside code and workflow roots; heavy test/QA jobs are not applicable.`,
      ],
    };
  }
  const selectedJobs = [...(opts.defaultJobs ?? ['check'])];
  const classification: CiScopeClassification = docPaths.length > 0 ? 'mixed' : 'code';
  return {
    classification,
    selectedJobs,
    gateVerdicts: {
      implemented: 'required',
      testsPassed: 'required',
      qaPassed: 'required',
    },
    reasons: [
      classification === 'mixed'
        ? `Mixed diff (${codePaths.length} code/config/workflow path(s) and ${docPaths.length} doc path(s)); full declared jobs are required.`
        : `Code/config/workflow diff (${codePaths.length} path(s)); full declared jobs are required.`,
    ],
  };
}

/** Check whether a run's app identity matches the configured pin. */
function runMatchesApp(run: ScopeRunRecord, expectedApp: string | number): boolean {
  if (typeof expectedApp === 'number') return run.appId === expectedApp;
  return run.appSlug === expectedApp;
}

/** Format the pinned app label persisted in {@link CiScopeManifestRef}. */
function formatRunApp(run: ScopeRunRecord, fallback: string | number): string {
  if (run.appSlug) return run.appSlug;
  if (run.appId !== undefined) return String(run.appId);
  return String(fallback);
}

/** Compute the lowercase SHA-256 hex digest of raw manifest bytes. */
export function computeScopeManifestSha256(rawBytes: Buffer | string): string {
  return createHash('sha256').update(rawBytes).digest('hex');
}

/**
 * Compute a deterministic SHA-256 fingerprint of every pin field in
 * {@link CiScopeGateConfig} (`name`, `app`, `workflow`, `artifact`,
 * `codeRoots`, `allowBackfill`).
 *
 * Keying PR evidence cache entries and verified {@link CiScopeManifestRef}
 * receipts on this fingerprint guarantees that tightening or altering ANY pin
 * field forces re-verification instead of reusing a stale `not-applicable`
 * decision (T15241 AC4).
 *
 * @param config - Validated scope-gate configuration.
 * @returns Lowercase SHA-256 hex digest of the canonical pin tuple.
 * @task T15241
 */
export function ciScopeGatePinKey(config: CiScopeGateConfig): string {
  const codeRoots = [...new Set((config.codeRoots ?? []).map(normalizePrefix))].sort();
  const canonical = JSON.stringify({
    name: config.name.trim(),
    app: typeof config.app === 'number' ? { id: config.app } : { slug: config.app.trim() },
    workflow: config.workflow.trim(),
    artifact: (config.artifact ?? CI_SCOPE_MANIFEST_DEFAULT_ARTIFACT).trim(),
    codeRoots,
    allowBackfill: config.allowBackfill !== false,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Whether a previously verified {@link CiScopeManifestRef} still matches every
 * pin field of `config` (`name`, `app`, `workflow`, `artifact`, `codeRoots`,
 * `allowBackfill`). A receipt missing `pinKey` or failing any pin check
 * returns `false` so callers re-verify under the current config (T15241 AC4).
 *
 * @param ref - Previously verified scope manifest receipt.
 * @param config - Current validated scope-gate configuration.
 * @returns True only when every pin matches.
 * @task T15241
 */
export function scopeManifestMatchesPin(
  ref: CiScopeManifestRef,
  config: CiScopeGateConfig,
): boolean {
  if (ref.pinKey !== ciScopeGatePinKey(config)) return false;
  if (ref.workflow !== config.workflow) return false;
  if (ref.name !== undefined && ref.name !== config.name) return false;
  if (ref.backfill === true && config.allowBackfill === false) return false;
  return true;
}

/**
 * Pure verification of a pinned scope-gate run and its uploaded manifest bytes
 * against authoritative PR and commit facts (D11295, T15241).
 *
 * Enforces:
 * 1. Pinned check name, GitHub App, workflow file, and trusted triggering event
 *    (plus default-branch enforcement for `workflow_dispatch` backfill and
 *    `push`-only enforcement for workflow-editing PRs).
 * 2. Completed `success` conclusion — pending, failed, and cancelled runs never
 *    become `not-applicable`.
 * 3. Strict JSON + Zod schema validation — unreadable/malformed manifests fail.
 * 4. Explicit classifier-error rejection — `classifierError`, `unknown`
 *    classification, or `unknown` gate verdicts fail closed.
 * 5. Cryptographic/exact binding of repository, PR number, commit SHAs,
 *    workflow definition SHA, and exact changed-path set.
 * 6. Independent CLEO policy check — code diffs, mixed diffs, Markdown under
 *    code roots, and workflow-editing PRs can NEVER be marked `not-applicable`.
 *
 * @param config - Pinned scope-gate configuration.
 * @param run - Observed scope check / workflow run record.
 * @param rawBytes - Raw bytes of `ci-scope-manifest.json` downloaded from `run.runId`.
 * @param expected - Authoritative PR/commit facts to bind against.
 * @returns Verified manifest + compact ref + `notApplicable` flag, or a typed refusal.
 * @task T15241
 */
export function verifyCiScopeManifest(
  config: CiScopeGateConfig,
  run: ScopeRunRecord,
  rawBytes: Buffer,
  expected: ExpectedScopeBinding,
): CiScopeVerificationResult {
  if (run.checkName !== config.name) {
    return {
      ok: false,
      status: 'untrusted',
      reason: `Scope check "${run.checkName}" does not match pinned scope gate "${config.name}".`,
    };
  }
  if (!runMatchesApp(run, config.app)) {
    return {
      ok: false,
      status: 'untrusted',
      reason: `Scope gate "${config.name}" was posted by ${run.appSlug ?? run.appId ?? 'unknown app'}, not pinned app ${config.app}.`,
    };
  }
  const runWorkflow = run.workflowPath ? stripWorkflowRef(run.workflowPath) : '';
  if (runWorkflow !== config.workflow) {
    return {
      ok: false,
      status: 'untrusted',
      reason: `Scope gate "${config.name}" ran from workflow "${runWorkflow || '(unknown)'}", not pinned "${config.workflow}".`,
    };
  }

  // Run completion & conclusion checks — pending, cancelled, and failed runs
  // NEVER become not-applicable.
  const statusLower = run.status.toLowerCase();
  if (statusLower !== 'completed') {
    return {
      ok: false,
      status: 'pending',
      reason: `Scope gate "${config.name}" (run ${run.runId}) is still ${run.status}; wait for it to complete.`,
    };
  }
  const conclusionLower = (run.conclusion ?? '').toLowerCase();
  if (conclusionLower === 'cancelled') {
    return {
      ok: false,
      status: 'cancelled',
      reason: `Scope gate "${config.name}" (run ${run.runId}) was cancelled; cancelled checks never become not-applicable.`,
    };
  }
  if (conclusionLower !== 'success') {
    return {
      ok: false,
      status: 'failed',
      reason: `Scope gate "${config.name}" (run ${run.runId}) concluded "${run.conclusion ?? 'none'}", not success; failed checks never become not-applicable.`,
    };
  }

  // Event & trust-boundary rules (workflow edits keep push-only; backfill MUST
  // run via workflow_dispatch on the default branch).
  const event = run.event;
  if (expected.isBackfill) {
    if (config.allowBackfill === false) {
      return {
        ok: false,
        status: 'untrusted',
        reason: `Scope gate "${config.name}" disallows workflow_dispatch historical backfill (allowBackfill=false).`,
      };
    }
    if (event !== 'workflow_dispatch') {
      return {
        ok: false,
        status: 'untrusted',
        reason: `Historical scope backfill run ${run.runId} used event "${event ?? 'unknown'}", not workflow_dispatch.`,
      };
    }
    if (!run.defaultBranch || run.headBranch !== run.defaultBranch) {
      return {
        ok: false,
        status: 'untrusted',
        reason: `Historical scope backfill run ${run.runId} ran on branch "${run.headBranch ?? '(unknown)'}", not default branch "${run.defaultBranch ?? '(unknown)'}".`,
      };
    }
  } else if (expected.mainOnly) {
    if (event !== 'push' || run.headSha !== expected.mergeCommitSha) {
      return {
        ok: false,
        status: 'untrusted',
        reason: `PR #${expected.prNumber} edits a pinned workflow file; only a default-branch push scope run on merge commit ${expected.mergeCommitSha.slice(0, 12)} is trusted.`,
      };
    }
  } else if (event === 'push') {
    if (run.headSha !== expected.mergeCommitSha) {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Push scope run ${run.runId} ran on ${run.headSha.slice(0, 12)}, not merge commit ${expected.mergeCommitSha.slice(0, 12)}.`,
      };
    }
  } else if (event === 'pull_request') {
    if (!expected.headSha || run.headSha !== expected.headSha) {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Pull-request scope run ${run.runId} ran on ${run.headSha.slice(0, 12)}, not PR head ${expected.headSha?.slice(0, 12) ?? '(unknown)'}.`,
      };
    }
  } else {
    return {
      ok: false,
      status: 'untrusted',
      reason: `Scope run ${run.runId} used untrusted event "${event ?? 'unknown'}".`,
    };
  }

  // Parse & schema-validate the uploaded manifest bytes.
  const manifestSha256 = computeScopeManifestSha256(rawBytes);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBytes.toString('utf-8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 'unreadable',
      reason: `Scope manifest from run ${run.runId} is not valid JSON: ${msg}`,
    };
  }
  const parsed = ciScopeManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      status: 'unreadable',
      reason: `Scope manifest from run ${run.runId} failed schema validation: ${parsed.error.message}`,
    };
  }
  const manifest: CiScopeManifest = parsed.data;

  // Classifier errors and unknown verdicts are strictly fail-closed.
  if (
    (typeof manifest.classifierError === 'string' && manifest.classifierError.trim() !== '') ||
    manifest.classification === 'unknown' ||
    manifest.gateVerdicts.testsPassed === 'unknown' ||
    manifest.gateVerdicts.qaPassed === 'unknown'
  ) {
    return {
      ok: false,
      status: 'classifier-error',
      reason:
        `Scope gate classifier reported an error or unknown verdict on run ${run.runId}` +
        (manifest.classifierError
          ? `: ${manifest.classifierError}`
          : '; unknown results never become not-applicable.'),
    };
  }

  // Refuse incomplete PR changed-file inventory.
  if (expected.changedFilesError) {
    return {
      ok: false,
      status: 'unreadable',
      reason: `Cannot verify scope manifest for PR #${expected.prNumber}: PR changed-file inventory is incomplete (${expected.changedFilesError}).`,
    };
  }

  // Repository, PR, workflow path, and workflow definition SHA bindings.
  if (
    expected.repository !== null &&
    manifest.repository.toLowerCase() !== expected.repository.toLowerCase()
  ) {
    return {
      ok: false,
      status: 'mismatch',
      reason: `Scope manifest from run ${run.runId} binds repository "${manifest.repository}", not "${expected.repository}".`,
    };
  }
  if (manifest.prNumber !== expected.prNumber) {
    return {
      ok: false,
      status: 'mismatch',
      reason: `Scope manifest from run ${run.runId} binds PR #${manifest.prNumber ?? 'null'}, not PR #${expected.prNumber}.`,
    };
  }
  if (manifest.workflowPath !== config.workflow) {
    return {
      ok: false,
      status: 'mismatch',
      reason: `Scope manifest from run ${run.runId} binds workflow "${manifest.workflowPath}", not pinned "${config.workflow}".`,
    };
  }
  if (
    expected.workflowDefinitionSha &&
    manifest.workflowDefinitionSha.toLowerCase() !== expected.workflowDefinitionSha.toLowerCase()
  ) {
    return {
      ok: false,
      status: 'mismatch',
      reason:
        `Scope manifest from run ${run.runId} binds workflow definition SHA ${manifest.workflowDefinitionSha.slice(0, 12)}, ` +
        `which does not match ${config.workflow} at ${run.headSha.slice(0, 12)} (${expected.workflowDefinitionSha.slice(0, 12)}).`,
    };
  }

  // Event & commit SHA bindings inside the manifest.
  if (expected.isBackfill) {
    if (manifest.backfill !== true || manifest.event !== 'workflow_dispatch') {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Historical backfill run ${run.runId} manifest must set backfill=true and event="workflow_dispatch".`,
      };
    }
    if (manifest.mergeSha !== expected.mergeCommitSha) {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Backfill scope manifest from run ${run.runId} binds mergeSha ${manifest.mergeSha ?? 'null'}, not ${expected.mergeCommitSha}.`,
      };
    }
    if (
      expected.headSha &&
      manifest.headSha !== expected.headSha &&
      manifest.headSha !== expected.mergeCommitSha
    ) {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Backfill scope manifest from run ${run.runId} binds headSha ${manifest.headSha}, not PR head ${expected.headSha} or merge ${expected.mergeCommitSha}.`,
      };
    }
  } else if (event === 'push') {
    if (manifest.event !== 'push' || manifest.mergeSha !== expected.mergeCommitSha) {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Push scope manifest from run ${run.runId} does not bind event="push" and mergeSha ${expected.mergeCommitSha}.`,
      };
    }
    if (
      expected.headSha &&
      manifest.headSha !== expected.headSha &&
      manifest.headSha !== expected.mergeCommitSha
    ) {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Push scope manifest from run ${run.runId} binds headSha ${manifest.headSha}, not PR head ${expected.headSha} or merge ${expected.mergeCommitSha}.`,
      };
    }
  } else {
    if (
      manifest.event !== 'pull_request' ||
      !expected.headSha ||
      manifest.headSha !== expected.headSha
    ) {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Pull-request scope manifest from run ${run.runId} does not bind event="pull_request" and headSha ${expected.headSha ?? '(unknown)'}.`,
      };
    }
    if (manifest.mergeSha !== null && manifest.mergeSha !== expected.mergeCommitSha) {
      return {
        ok: false,
        status: 'mismatch',
        reason: `Pull-request scope manifest from run ${run.runId} binds mergeSha ${manifest.mergeSha}, not ${expected.mergeCommitSha}.`,
      };
    }
  }

  if (expected.baseSha && manifest.baseSha !== expected.baseSha) {
    return {
      ok: false,
      status: 'mismatch',
      reason: `Scope manifest from run ${run.runId} binds baseSha ${manifest.baseSha.slice(0, 12)}, not ${expected.baseSha.slice(0, 12)}.`,
    };
  }

  // Exact changed-paths set equality.
  const manifestPaths = [...new Set(manifest.changedPaths.map(normalizeChangedPath))].sort();
  const expectedPaths = [...new Set(expected.changedPaths.map(normalizeChangedPath))].sort();
  if (
    expectedPaths.length === 0 ||
    manifestPaths.length !== expectedPaths.length ||
    manifestPaths.some((p, i) => p !== expectedPaths[i])
  ) {
    return {
      ok: false,
      status: 'mismatch',
      reason:
        `Scope manifest from run ${run.runId} changedPaths (${manifestPaths.length} file(s)) ` +
        `do not match PR #${expected.prNumber}'s changed paths (${expectedPaths.length} file(s)).`,
    };
  }

  // Independent CLEO code-root & workflow-edit invariant enforcement (AC3/AC4).
  const claimsNotApplicable =
    manifest.classification === 'docs-only' ||
    manifest.gateVerdicts.testsPassed === 'not-applicable' ||
    manifest.gateVerdicts.qaPassed === 'not-applicable';
  const allDocsOutsideCodeRoots = expectedPaths.every((p) => isScopeDocsPath(p, config.codeRoots));

  if (claimsNotApplicable) {
    if (expected.mainOnly) {
      return {
        ok: false,
        status: 'policy-violation',
        reason: `PR #${expected.prNumber} edits a pinned workflow file; scope manifest from run ${run.runId} cannot mark it not-applicable.`,
      };
    }
    if (!allDocsOutsideCodeRoots) {
      const nonDoc = expectedPaths.find((p) => !isScopeDocsPath(p, config.codeRoots));
      return {
        ok: false,
        status: 'policy-violation',
        reason:
          `Scope manifest from run ${run.runId} marked PR #${expected.prNumber} not-applicable, ` +
          `but "${nonDoc}" is code or under a protected code/workflow root.`,
      };
    }
  }

  if (manifest.selectedJobs.length > 0 && claimsNotApplicable) {
    if (
      manifest.gateVerdicts.testsPassed === 'not-applicable' ||
      manifest.gateVerdicts.qaPassed === 'not-applicable'
    ) {
      return {
        ok: false,
        status: 'policy-violation',
        reason:
          `Scope manifest from run ${run.runId} is inconsistent: selectedJobs is non-empty ` +
          `(${manifest.selectedJobs.join(', ')}) while marking a gate not-applicable.`,
      };
    }
  }

  const notApplicable =
    manifest.classification === 'docs-only' &&
    manifest.selectedJobs.length === 0 &&
    manifest.gateVerdicts.testsPassed === 'not-applicable' &&
    manifest.gateVerdicts.qaPassed === 'not-applicable' &&
    !expected.mainOnly &&
    allDocsOutsideCodeRoots;

  const refEvent: CiScopeTriggerEvent = manifest.event;
  const ref: CiScopeManifestRef = {
    runId: run.runId,
    manifestSha256,
    name: config.name,
    workflow: config.workflow,
    app: formatRunApp(run, config.app),
    event: refEvent,
    classification: manifest.classification,
    gateVerdicts: {
      testsPassed: manifest.gateVerdicts.testsPassed,
      qaPassed: manifest.gateVerdicts.qaPassed,
    },
    workflowDefinitionSha: manifest.workflowDefinitionSha,
    ...(expected.isBackfill ? { backfill: true } : {}),
    pinKey: ciScopeGatePinKey(config),
  };

  return { ok: true, manifest, ref, notApplicable };
}

// ---------------------------------------------------------------------------
// Default GitHub / git I/O for scope manifest resolution
// ---------------------------------------------------------------------------

/** Read the origin `owner/repo` slug of `cwd`, or null when unavailable. */
function repoSlugForGh(cwd: string): string | null {
  try {
    const url = execFileSync(
      'git',
      ['remote', 'get-url', 'origin'],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        env: discoveryEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
    const id = extractRepoOwnerAndName(url);
    return id ? `${id.owner}/${id.repo}`.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Run `gh api` and parse JSON output; returns null on failure. */
function ghApiJson(
  endpoint: string,
  cwd: string,
): { ok: true; data: unknown } | { ok: false; reason: string } {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) {
    return {
      ok: false,
      reason: `gh cannot query ${endpoint} from ${cwd} (no work tree or gh CLI).`,
    };
  }
  const repo = repoSlugForGh(cwd);
  const path = endpoint.replace('{repo}', repo ?? '{owner}/{repo}');
  try {
    const stdout = execQuerySync(
      'gh',
      ['api', path],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: ghQueryTimeoutMs(),
      }),
    );
    return { ok: true, data: JSON.parse(stdout) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `gh api ${path} failed: ${msg.slice(0, 300)}` };
  }
}

/**
 * Default commit scope-run fetcher: reads check runs on `sha` matching
 * `config.name` and joins each to its GitHub Actions workflow run record so
 * `runId`, `workflowPath`, `event`, `headBranch`, and `defaultBranch` are
 * authoritative from GitHub.
 */
export async function defaultFetchCommitScopeRuns(
  sha: string,
  config: CiScopeGateConfig,
  cwd: string,
): Promise<{ ok: true; runs: ScopeRunRecord[] } | { ok: false; reason: string }> {
  const checksRes = ghApiJson(`repos/{repo}/commits/${sha}/check-runs?per_page=100`, cwd);
  if (!checksRes.ok) return checksRes;
  const rawRuns =
    typeof checksRes.data === 'object' &&
    checksRes.data !== null &&
    Array.isArray((checksRes.data as { check_runs?: unknown }).check_runs)
      ? (checksRes.data as { check_runs: unknown[] }).check_runs
      : [];
  const named = rawRuns.filter(
    (r): r is Record<string, unknown> =>
      typeof r === 'object' && r !== null && (r as { name?: unknown }).name === config.name,
  );
  if (named.length === 0) return { ok: true, runs: [] };

  // Also fetch workflow runs on this SHA so we can join check-runs to workflow path + event + runId.
  const wfRes = ghApiJson(`repos/{repo}/actions/runs?head_sha=${sha}&per_page=100`, cwd);
  const wfBySuiteId = new Map<number, Record<string, unknown>>();
  if (
    wfRes.ok &&
    typeof wfRes.data === 'object' &&
    wfRes.data !== null &&
    Array.isArray((wfRes.data as { workflow_runs?: unknown }).workflow_runs)
  ) {
    for (const wf of (wfRes.data as { workflow_runs: unknown[] }).workflow_runs) {
      if (typeof wf !== 'object' || wf === null) continue;
      const w = wf as Record<string, unknown>;
      if (typeof w.check_suite_id === 'number') {
        const prev = wfBySuiteId.get(w.check_suite_id);
        const prevId = typeof prev?.id === 'number' ? prev.id : 0;
        if (typeof w.id === 'number' && w.id >= prevId) wfBySuiteId.set(w.check_suite_id, w);
      }
    }
  }

  const results: ScopeRunRecord[] = [];
  for (const check of named) {
    const app =
      typeof check.app === 'object' && check.app !== null
        ? (check.app as { slug?: unknown; id?: unknown })
        : undefined;
    const suiteId =
      typeof check.check_suite === 'object' &&
      check.check_suite !== null &&
      typeof (check.check_suite as { id?: unknown }).id === 'number'
        ? (check.check_suite as { id: number }).id
        : undefined;
    const wf = suiteId !== undefined ? wfBySuiteId.get(suiteId) : undefined;
    const detailsRunId =
      typeof check.details_url === 'string'
        ? /\/actions\/runs\/(\d+)/.exec(check.details_url)?.[1]
        : undefined;
    const runId =
      typeof wf?.id === 'number'
        ? wf.id
        : detailsRunId !== undefined
          ? Number(detailsRunId)
          : typeof check.id === 'number'
            ? check.id
            : 0;
    const repoObj =
      typeof wf?.repository === 'object' && wf.repository !== null
        ? (wf.repository as { default_branch?: unknown })
        : undefined;
    results.push({
      runId,
      checkName: config.name,
      ...(typeof app?.slug === 'string' ? { appSlug: app.slug } : {}),
      ...(typeof app?.id === 'number' ? { appId: app.id } : {}),
      ...(typeof wf?.path === 'string' ? { workflowPath: wf.path } : {}),
      ...(typeof wf?.event === 'string' ? { event: wf.event } : {}),
      ...(typeof wf?.head_branch === 'string' ? { headBranch: wf.head_branch } : {}),
      ...(typeof repoObj?.default_branch === 'string'
        ? { defaultBranch: repoObj.default_branch }
        : {}),
      headSha: typeof check.head_sha === 'string' ? check.head_sha : sha,
      status: typeof check.status === 'string' ? check.status : 'unknown',
      conclusion: typeof check.conclusion === 'string' ? check.conclusion : null,
      ...(typeof wf?.run_attempt === 'number' ? { attempt: wf.run_attempt } : {}),
      ...(typeof wf?.display_title === 'string' ? { displayTitle: wf.display_title } : {}),
    });
  }
  return { ok: true, runs: results };
}

/**
 * Default historical-SHA backfill run fetcher: queries recent
 * `workflow_dispatch` runs of `config.workflow` from GitHub Actions.
 */
export async function defaultFetchBackfillRuns(
  config: CiScopeGateConfig,
  cwd: string,
): Promise<{ ok: true; runs: ScopeRunRecord[] } | { ok: false; reason: string }> {
  const workflowFile = config.workflow.split('/').pop() ?? config.workflow;
  const wfRes = ghApiJson(
    `repos/{repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&per_page=${MAX_BACKFILL_RUNS_SCANNED}`,
    cwd,
  );
  if (!wfRes.ok) return wfRes;
  const raw =
    typeof wfRes.data === 'object' &&
    wfRes.data !== null &&
    Array.isArray((wfRes.data as { workflow_runs?: unknown }).workflow_runs)
      ? (wfRes.data as { workflow_runs: unknown[] }).workflow_runs
      : [];
  const suiteAppCache = new Map<number, { slug?: string; id?: number } | null>();
  const runs: ScopeRunRecord[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const w = item as Record<string, unknown>;
    if (typeof w.id !== 'number' || typeof w.head_sha !== 'string') continue;
    const repoObj =
      typeof w.repository === 'object' && w.repository !== null
        ? (w.repository as { default_branch?: unknown })
        : undefined;
    const wApp =
      typeof w.app === 'object' && w.app !== null
        ? (w.app as { slug?: unknown; id?: unknown })
        : undefined;
    let appSlug = typeof wApp?.slug === 'string' ? wApp.slug : 'github-actions';
    let appId = typeof wApp?.id === 'number' ? wApp.id : undefined;
    if (
      appId === undefined &&
      typeof config.app === 'number' &&
      config.app !== GITHUB_ACTIONS_APP_ID &&
      typeof w.check_suite_id === 'number'
    ) {
      let cached = suiteAppCache.get(w.check_suite_id);
      if (cached === undefined) {
        const suiteRes = ghApiJson(`repos/{repo}/check-suites/${w.check_suite_id}`, cwd);
        if (suiteRes.ok && typeof suiteRes.data === 'object' && suiteRes.data !== null) {
          const suiteApp = (suiteRes.data as { app?: unknown }).app;
          if (typeof suiteApp === 'object' && suiteApp !== null) {
            const a = suiteApp as { slug?: unknown; id?: unknown };
            cached = {
              ...(typeof a.slug === 'string' ? { slug: a.slug } : {}),
              ...(typeof a.id === 'number' ? { id: a.id } : {}),
            };
          } else {
            cached = null;
          }
        } else {
          cached = null;
        }
        suiteAppCache.set(w.check_suite_id, cached);
      }
      if (cached?.id !== undefined) appId = cached.id;
      if (cached?.slug !== undefined) appSlug = cached.slug;
    }
    if (appId === undefined) appId = GITHUB_ACTIONS_APP_ID;
    runs.push({
      runId: w.id,
      checkName: config.name,
      // GitHub Actions workflow runs are always posted by the `github-actions` app
      // (numeric app id 15368 on github.com, or the check-suite's app id on GHES).
      appSlug,
      appId,
      ...(typeof w.path === 'string' ? { workflowPath: w.path } : {}),
      ...(typeof w.event === 'string' ? { event: w.event } : {}),
      ...(typeof w.head_branch === 'string' ? { headBranch: w.head_branch } : {}),
      ...(typeof repoObj?.default_branch === 'string'
        ? { defaultBranch: repoObj.default_branch }
        : {}),
      headSha: w.head_sha,
      status: typeof w.status === 'string' ? w.status : 'unknown',
      conclusion: typeof w.conclusion === 'string' ? w.conclusion : null,
      ...(typeof w.run_attempt === 'number' ? { attempt: w.run_attempt } : {}),
      ...(typeof w.display_title === 'string' ? { displayTitle: w.display_title } : {}),
    });
  }
  return { ok: true, runs };
}

/**
 * Default manifest artifact fetcher: downloads `artifactName` from `runId` via
 * `gh run download` into an allocated scratch directory and reads
 * `ci-scope-manifest.json` bytes.
 */
export async function defaultFetchScopeManifestBytes(
  runId: number,
  artifactName: string,
  cwd: string,
): Promise<FetchScopeManifestBytesResult> {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) {
    return {
      ok: false,
      reason: `gh cannot download scope manifest artifact "${artifactName}" for run ${runId} from ${cwd}.`,
    };
  }
  const repo = repoSlugForGh(cwd);
  const repoArgs = repo ? ['--repo', repo] : [];
  const args = ['run', 'download', String(runId), ...repoArgs, '-n', artifactName];
  const options = { cwd, timeout: ghQueryTimeoutMs() };
  /** The manifest as base64, or '' when the artifact holds none. */
  const download = (): string => {
    const dir = allocateScratch({ owner: 'release/ci-scope-manifest', purpose: 'scope-manifest' });
    try {
      execFileSync('gh', [...args, '-D', dir], boundedExecOptions({ ...options, stdio: 'ignore' }));
      const file = join(dir, CI_SCOPE_MANIFEST_FILENAME);
      return existsSync(file) ? readFileSync(file, 'base64') : '';
    } finally {
      releaseScratch(dir);
    }
  };
  try {
    // T16533: every gate of every task of a PR reads this file; one sweep downloads it once.
    const encoded = execQuerySync(
      'gh',
      args,
      boundedExecOptions({ ...options, encoding: 'utf-8' }),
      download,
    );
    if (encoded === '') {
      return {
        ok: false,
        reason: `Scope artifact "${artifactName}" from run ${runId} did not contain ${CI_SCOPE_MANIFEST_FILENAME}.`,
      };
    }
    return { ok: true, rawBytes: Buffer.from(encoded, 'base64') };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      reason: `Failed to download scope artifact "${artifactName}" from run ${runId}: ${msg.slice(0, 240)}`,
    };
  }
}

/** Default git reader returning the git blob SHA of `workflowPath` at `commitSha`, or null. */
export function defaultReadWorkflowDefinitionSha(
  commitSha: string,
  workflowPath: string,
  cwd: string,
): string | null {
  try {
    const out = execFileSync(
      'git',
      ['rev-parse', `${commitSha}:${workflowPath}`],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        env: discoveryEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** Default git reader returning the first parent SHA of `mergeCommitSha`, or null. */
export function defaultReadFirstParentSha(mergeCommitSha: string, cwd: string): string | null {
  try {
    const out = execFileSync(
      'git',
      ['rev-parse', `${mergeCommitSha}^1`],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        env: discoveryEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
    return /^[0-9a-f]{40}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** Pick the latest run record from a list (highest runId, then highest attempt). */
function pickLatestRun(runs: readonly ScopeRunRecord[]): ScopeRunRecord | undefined {
  return [...runs].sort((a, b) => b.runId - a.runId || (b.attempt ?? 1) - (a.attempt ?? 1))[0];
}

/** Select the best candidate run for one commit SHA: pinned matches first, else impostor. */
function selectCommitScopeRun(
  runs: readonly ScopeRunRecord[],
  config: CiScopeGateConfig,
): ScopeRunRecord | undefined {
  const trusted = runs.filter(
    (r) =>
      r.checkName === config.name &&
      runMatchesApp(r, config.app) &&
      (r.workflowPath ? stripWorkflowRef(r.workflowPath) === config.workflow : false),
  );
  if (trusted.length > 0) return pickLatestRun(trusted);
  const named = runs.filter((r) => r.checkName === config.name);
  return pickLatestRun(named);
}

/**
 * Resolve and verify the pinned CI scope-gate manifest for a merged PR
 * (D11295, T15241).
 *
 * Resolution order:
 * 1. Pinned scope check on `mergeCommitSha` (`push` run).
 * 2. When `!mainOnly` and `headSha` is known, pinned scope check on `headSha`
 *    (`pull_request` run).
 * 3. When no run exists on either commit and `config.allowBackfill !== false`
 *    and `!mainOnly`, pinned `workflow_dispatch` historical-SHA backfill run on
 *    the default branch whose manifest binds `prNumber` and `mergeCommitSha`.
 *
 * Any missing, pending, failed, cancelled, untrusted, unreadable, mismatched,
 * policy-violating, or classifier-error result fails closed with a typed status.
 *
 * @param input - Scope gate configuration, checkout root, and PR/commit facts.
 * @param deps - Optional injectable I/O for deterministic tests.
 * @returns Verified scope result or fail-closed refusal.
 * @task T15241
 */
export async function resolveCiScopeManifest(
  input: ResolveCiScopeManifestInput,
  deps: ResolveCiScopeManifestDeps = {},
): Promise<CiScopeVerificationResult> {
  const { config, executionRoot } = input;
  const artifactName = config.artifact ?? CI_SCOPE_MANIFEST_DEFAULT_ARTIFACT;
  const fetchCommitRuns = deps.fetchCommitScopeRuns ?? defaultFetchCommitScopeRuns;
  const fetchManifest = deps.fetchManifestBytes ?? defaultFetchScopeManifestBytes;
  const readWfSha = deps.readWorkflowDefinitionSha ?? defaultReadWorkflowDefinitionSha;
  const readFirstParent = deps.readFirstParentSha ?? defaultReadFirstParentSha;

  const verifyRun = async (
    run: ScopeRunRecord,
    isBackfill: boolean,
  ): Promise<CiScopeVerificationResult> => {
    // Fast-fail run trust/completion checks before downloading artifacts.
    if (run.checkName !== config.name || !runMatchesApp(run, config.app)) {
      return verifyCiScopeManifest(config, run, Buffer.alloc(0), {
        repository: input.repository,
        prNumber: input.prNumber,
        headSha: input.headSha,
        mergeCommitSha: input.mergeCommitSha,
        changedPaths: input.changedPaths,
        changedFilesError: input.changedFilesError,
        mainOnly: input.mainOnly,
        isBackfill,
      });
    }
    const statusLower = run.status.toLowerCase();
    const conclusionLower = (run.conclusion ?? '').toLowerCase();
    if (statusLower !== 'completed' || conclusionLower !== 'success') {
      return verifyCiScopeManifest(config, run, Buffer.alloc(0), {
        repository: input.repository,
        prNumber: input.prNumber,
        headSha: input.headSha,
        mergeCommitSha: input.mergeCommitSha,
        changedPaths: input.changedPaths,
        changedFilesError: input.changedFilesError,
        mainOnly: input.mainOnly,
        isBackfill,
      });
    }

    const bytes = await fetchManifest(run.runId, artifactName, executionRoot);
    if (!bytes.ok) {
      return {
        ok: false,
        status: 'unreadable',
        reason: bytes.reason,
      };
    }

    const wfDefSha = readWfSha(run.headSha, config.workflow, executionRoot);
    const baseSha =
      run.event === 'push' || isBackfill
        ? readFirstParent(input.mergeCommitSha, executionRoot)
        : null;

    return verifyCiScopeManifest(config, run, bytes.rawBytes, {
      repository: input.repository,
      prNumber: input.prNumber,
      headSha: input.headSha,
      mergeCommitSha: input.mergeCommitSha,
      baseSha,
      changedPaths: input.changedPaths,
      changedFilesError: input.changedFilesError,
      workflowDefinitionSha: wfDefSha,
      mainOnly: input.mainOnly,
      isBackfill,
    });
  };

  // 1. Check the merge commit's own runs first (authoritative for push & mainOnly).
  const onMerge = await fetchCommitRuns(input.mergeCommitSha, config, executionRoot);
  if (!onMerge.ok) {
    return { ok: false, status: 'unreadable', reason: onMerge.reason };
  }
  const mergeRun = selectCommitScopeRun(
    onMerge.runs.filter((r) => r.event === undefined || r.event === 'push'),
    config,
  );
  if (mergeRun) return verifyRun(mergeRun, false);

  // 2. When the PR did not edit a pinned workflow, check the PR head's pull_request run.
  if (!input.mainOnly && input.headSha && input.headSha !== input.mergeCommitSha) {
    const onHead = await fetchCommitRuns(input.headSha, config, executionRoot);
    if (!onHead.ok) {
      return { ok: false, status: 'unreadable', reason: onHead.reason };
    }
    const headRun = selectCommitScopeRun(
      onHead.runs.filter((r) => r.event === undefined || r.event === 'pull_request'),
      config,
    );
    if (headRun) return verifyRun(headRun, false);
  }

  // 3. Historical-SHA backfill via pinned workflow_dispatch on default branch.
  if (!input.mainOnly && config.allowBackfill !== false) {
    const fetchBackfill = deps.fetchBackfillRuns ?? defaultFetchBackfillRuns;
    const backfillRes = await fetchBackfill(config, executionRoot);
    if (!backfillRes.ok) {
      return { ok: false, status: 'unreadable', reason: backfillRes.reason };
    }
    const mergePrefix = input.mergeCommitSha.slice(0, 12).toLowerCase();
    const prToken = `#${input.prNumber}`;
    const sorted = [...backfillRes.runs]
      .filter(
        (r) =>
          r.event === 'workflow_dispatch' &&
          (r.workflowPath ? stripWorkflowRef(r.workflowPath) === config.workflow : false),
      )
      .sort((a, b) => {
        const aHint =
          a.displayTitle?.toLowerCase().includes(mergePrefix) || a.displayTitle?.includes(prToken)
            ? 1
            : 0;
        const bHint =
          b.displayTitle?.toLowerCase().includes(mergePrefix) || b.displayTitle?.includes(prToken)
            ? 1
            : 0;
        return bHint - aHint || b.runId - a.runId;
      })
      .slice(0, MAX_BACKFILL_RUNS_SCANNED);

    for (const candidate of sorted) {
      const hintsThisPr =
        candidate.displayTitle?.toLowerCase().includes(mergePrefix) ||
        candidate.displayTitle?.includes(prToken);
      if (
        candidate.status.toLowerCase() !== 'completed' ||
        candidate.conclusion?.toLowerCase() !== 'success'
      ) {
        // Only treat an incomplete/failed backfill run as a failure for THIS PR
        // when its display title explicitly names this PR or merge SHA.
        if (hintsThisPr) return verifyRun(candidate, true);
        continue;
      }
      const bytes = await fetchManifest(candidate.runId, artifactName, executionRoot);
      if (!bytes.ok) {
        if (hintsThisPr) return { ok: false, status: 'unreadable', reason: bytes.reason };
        continue;
      }
      // Peek cheaply to see if this backfill manifest targets a different PR/merge SHA.
      let rawObj: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(bytes.rawBytes.toString('utf-8')) as unknown;
        if (typeof parsed === 'object' && parsed !== null) {
          rawObj = parsed as Record<string, unknown>;
        }
      } catch {
        if (hintsThisPr) {
          return {
            ok: false,
            status: 'unreadable',
            reason: `Backfill scope manifest from run ${candidate.runId} is not valid JSON.`,
          };
        }
        continue;
      }
      const targetsThisPr =
        rawObj !== null &&
        (rawObj.prNumber === input.prNumber || rawObj.mergeSha === input.mergeCommitSha);
      if (!targetsThisPr && !hintsThisPr) continue;

      const wfDefSha = readWfSha(candidate.headSha, config.workflow, executionRoot);
      const baseSha = readFirstParent(input.mergeCommitSha, executionRoot);
      return verifyCiScopeManifest(config, candidate, bytes.rawBytes, {
        repository: input.repository,
        prNumber: input.prNumber,
        headSha: input.headSha,
        mergeCommitSha: input.mergeCommitSha,
        baseSha,
        changedPaths: input.changedPaths,
        changedFilesError: input.changedFilesError,
        workflowDefinitionSha: wfDefSha,
        mainOnly: input.mainOnly,
        isBackfill: true,
      });
    }
  }

  return {
    ok: false,
    status: 'missing',
    reason:
      `Pinned scope gate "${config.name}" (${config.workflow}) did not run on PR #${input.prNumber} ` +
      `or merge commit ${input.mergeCommitSha.slice(0, 12)}; missing checks never become not-applicable.`,
  };
}
