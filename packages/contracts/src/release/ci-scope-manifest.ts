/**
 * Signed-by-run CI scope-gate manifest contract (D11295, T15241).
 *
 * A pinned always-running scope job (or its `workflow_dispatch` historical-SHA
 * backfill entry point on the default branch) classifies a PR or merge commit's
 * changed paths and uploads this manifest as a workflow-run artifact.
 *
 * CLEO's `pr:` and `ci:` evidence validators consume the same verified scope
 * manifest and persist its run id and SHA-256 digest on both atoms. Only a
 * completed `success` run posted by the pinned app and workflow whose manifest
 * binds repository, PR, SHAs, workflow definition SHA, and exact changed paths
 * may mark `testsPassed` and `qaPassed` as `not-applicable` for documentation-
 * only diffs outside every code root. Missing, failed, cancelled, pending,
 * unreadable, or classifier-error results never become `not-applicable`.
 *
 * @task T15241
 * @epic T15238
 */

import { z } from 'zod';

/** Schema version emitted by the canonical CI scope-gate manifest. */
export const CI_SCOPE_MANIFEST_SCHEMA_VERSION = '1' as const;

/** Default GitHub Actions artifact name uploaded by the scope gate job. */
export const CI_SCOPE_MANIFEST_DEFAULT_ARTIFACT = 'ci-scope-manifest' as const;

/** Canonical JSON filename inside the uploaded scope-gate artifact. */
export const CI_SCOPE_MANIFEST_FILENAME = 'ci-scope-manifest.json' as const;

/** Strict 40-character lowercase or uppercase hex git SHA. */
const GIT_SHA_REGEX = /^[0-9a-f]{40}$/i;

/** Git blob SHA (40 hex) or SHA-256 digest (64 hex) of the workflow definition file. */
const WORKFLOW_DEF_SHA_REGEX = /^([0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Lowercased or mixed-case GitHub `owner/repo` slug. */
const REPOSITORY_SLUG_REGEX = /^[a-z0-9._-]+\/[a-z0-9._-]+$/i;

/** Workflow file path under `.github/workflows/`. */
const WORKFLOW_PATH_REGEX = /^\.github\/workflows\/[^/]+\.ya?ml$/;

/**
 * Diff classification emitted by the always-running scope gate.
 *
 * - `docs-only`: every changed path is documentation outside all code roots
 *   and outside `.github/workflows/`.
 * - `code`: changed paths touch code, tests, scripts, or workflows.
 * - `mixed`: changed paths touch both documentation and code/config/workflows.
 * - `unknown`: classifier failed or could not determine scope (fail-closed).
 */
export type CiScopeClassification = 'docs-only' | 'code' | 'mixed' | 'unknown';

/** Zod schema for {@link CiScopeClassification}. */
export const ciScopeClassificationSchema = z.enum(['docs-only', 'code', 'mixed', 'unknown']);

/**
 * Explicit gate verdict emitted by the scope gate for one verification gate.
 *
 * - `required`: the gate's declared jobs must run and succeed.
 * - `not-applicable`: heavy jobs do not apply to this diff (valid only for
 *   verified `docs-only` diffs outside all code roots).
 * - `unknown`: the scope gate could not determine applicability (fail-closed).
 */
export type CiScopeGateVerdict = 'required' | 'not-applicable' | 'unknown';

/** Zod schema for {@link CiScopeGateVerdict}. */
export const ciScopeGateVerdictSchema = z.enum(['required', 'not-applicable', 'unknown']);

/** Triggering event that produced a verified scope-gate manifest. */
export type CiScopeTriggerEvent = 'pull_request' | 'push' | 'workflow_dispatch';

/** Zod schema for {@link CiScopeTriggerEvent}. */
export const ciScopeTriggerEventSchema = z.enum(['pull_request', 'push', 'workflow_dispatch']);

/** Per-gate verdicts bound inside a {@link CiScopeManifest}. */
export interface CiScopeGateVerdicts {
  /** Optional verdict for `implemented` (typically `required`). */
  readonly implemented?: CiScopeGateVerdict;
  /** Verdict for `testsPassed`. */
  readonly testsPassed: CiScopeGateVerdict;
  /** Verdict for `qaPassed`. */
  readonly qaPassed: CiScopeGateVerdict;
}

/** Zod schema for {@link CiScopeGateVerdicts}. */
export const ciScopeGateVerdictsSchema = z.object({
  implemented: ciScopeGateVerdictSchema.optional(),
  testsPassed: ciScopeGateVerdictSchema,
  qaPassed: ciScopeGateVerdictSchema,
});

/**
 * Signed-by-run scope manifest emitted by an app/workflow-pinned always-running
 * CI scope gate (D11295, T15241).
 */
export interface CiScopeManifest {
  /** Manifest schema version (`'1'`). */
  readonly schemaVersion: typeof CI_SCOPE_MANIFEST_SCHEMA_VERSION;
  /** GitHub `owner/repo` slug of the repository where the scope check ran. */
  readonly repository: string;
  /** Pull request number being classified, or `null` for non-PR push runs. */
  readonly prNumber: number | null;
  /** Triggering GitHub Actions event (`pull_request`, `push`, or `workflow_dispatch`). */
  readonly event: CiScopeTriggerEvent;
  /** Base commit SHA (PR base or merge commit's first parent). */
  readonly baseSha: string;
  /** PR head commit SHA (or merge commit SHA when head equals merge). */
  readonly headSha: string;
  /** Merge commit SHA when judging a merged commit or backfill; `null` on pre-merge PR runs. */
  readonly mergeSha: string | null;
  /** Repository-relative workflow file path that executed the scope gate. */
  readonly workflowPath: string;
  /** Git blob SHA (40 hex) or SHA-256 (64 hex) of `workflowPath` at the run's ref. */
  readonly workflowDefinitionSha: string;
  /** Complete list of repo-relative changed paths classified by the scope gate. */
  readonly changedPaths: readonly string[];
  /** Classified diff scope (`docs-only`, `code`, `mixed`, or `unknown`). */
  readonly classification: CiScopeClassification;
  /** Required heavy jobs selected to run for this diff (`[]` only for `docs-only`). */
  readonly selectedJobs: readonly string[];
  /** Explicit per-gate verdicts issued by the scope gate. */
  readonly gateVerdicts: CiScopeGateVerdicts;
  /** Human-readable reasons justifying the classification and gate verdicts. */
  readonly reasons: readonly string[];
  /** Non-null classifier error message when classification failed (forces fail-closed). */
  readonly classifierError?: string | null;
  /** True when emitted by the `workflow_dispatch` historical-SHA backfill entry point. */
  readonly backfill?: boolean;
}

/** Zod schema validating a raw {@link CiScopeManifest} payload. */
export const ciScopeManifestSchema = z.object({
  schemaVersion: z.literal(CI_SCOPE_MANIFEST_SCHEMA_VERSION),
  repository: z.string().regex(REPOSITORY_SLUG_REGEX, 'repository must be owner/repo'),
  prNumber: z.number().int().positive().nullable(),
  event: ciScopeTriggerEventSchema,
  baseSha: z.string().regex(GIT_SHA_REGEX, 'baseSha must be a 40-char hex git SHA'),
  headSha: z.string().regex(GIT_SHA_REGEX, 'headSha must be a 40-char hex git SHA'),
  mergeSha: z.string().regex(GIT_SHA_REGEX, 'mergeSha must be a 40-char hex git SHA').nullable(),
  workflowPath: z
    .string()
    .regex(WORKFLOW_PATH_REGEX, 'workflowPath must be .github/workflows/<file>.yml'),
  workflowDefinitionSha: z
    .string()
    .regex(WORKFLOW_DEF_SHA_REGEX, 'workflowDefinitionSha must be a 40-char or 64-char hex digest'),
  changedPaths: z.array(z.string().min(1)),
  classification: ciScopeClassificationSchema,
  selectedJobs: z.array(z.string().min(1)),
  gateVerdicts: ciScopeGateVerdictsSchema,
  reasons: z.array(z.string().min(1)).min(1),
  classifierError: z.string().nullable().optional(),
  backfill: z.boolean().optional(),
});

/**
 * Compact verified scope-manifest receipt persisted on `pr:` and `ci:` evidence
 * atoms (T15241 AC4).
 */
export interface CiScopeManifestRef {
  /** GitHub Actions workflow run id that produced and uploaded the manifest. */
  readonly runId: number;
  /** Lowercase SHA-256 hex digest of the raw manifest payload bytes. */
  readonly manifestSha256: string;
  /** Pinned check-run name of the scope gate that produced the manifest. */
  readonly name?: string;
  /** Pinned workflow file path that produced the run. */
  readonly workflow: string;
  /** Pinned GitHub App (slug or numeric id string) that posted the check. */
  readonly app: string;
  /** Triggering event (`pull_request`, `push`, or `workflow_dispatch`). */
  readonly event: CiScopeTriggerEvent;
  /** Verified diff classification from the manifest. */
  readonly classification: CiScopeClassification;
  /** Verified gate verdicts from the manifest. */
  readonly gateVerdicts: {
    readonly testsPassed: CiScopeGateVerdict;
    readonly qaPassed: CiScopeGateVerdict;
  };
  /** Workflow definition SHA bound inside the verified manifest. */
  readonly workflowDefinitionSha: string;
  /** True when the manifest was produced by a historical-SHA `workflow_dispatch` backfill. */
  readonly backfill?: boolean;
  /**
   * SHA-256 fingerprint of the full {@link CiScopeGateConfig} pin tuple
   * (`name`, `app`, `workflow`, `artifact`, `codeRoots`, `allowBackfill`)
   * verified when producing this receipt (T15241 AC4).
   */
  readonly pinKey?: string;
}
