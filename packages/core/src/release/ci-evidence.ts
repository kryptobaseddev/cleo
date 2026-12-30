/**
 * `ci:<pr>` evidence — required CI green on a merged PR's MERGE COMMIT.
 *
 * Owner decision D11149: when every required check completed with `success`
 * on the commit a PR actually merged as, that satisfies `testsPassed` and
 * `qaPassed` for the task the PR closes. It replaces the post-merge local
 * full-suite rerun, which was the single largest override driver. Opt-in via
 * `evidence.ciSatisfies: true` in `.cleo/project-context.json`.
 *
 * Verified the way `pr:` provenance is:
 *
 *  - the PR itself goes through {@link resolvePrEvidenceAtom} (merged, a real
 *    merge-commit identity), so a `ci:` atom can never outrun `pr:`;
 *  - the required-check list comes from the SAME resolver `pr:` uses
 *    (env → `release.prRequiredWorkflows` → branch protection), and an
 *    undetermined list refuses rather than accepting vacuously;
 *  - unscoped required names retain their merge-commit judgement; an explicit
 *    `event` requires either the final PR head's `pull_request` checks or the
 *    merge commit's `push` checks. Both configured sides must pass (T14602).
 *
 * Pending, failed, cancelled, skipped and missing required checks are each
 * refused with the check's name and state.
 *
 * One substitution (T12742): when a required check's merge-commit push run
 * was only CANCELLED or SKIPPED (a concurrency group superseded it) and no
 * run on the merge commit failed, the first decisive green `push` run on a
 * later default-branch commit stands in — only when the PR head's own
 * `pull_request` run was green and nothing in between touched the PR's files
 * or a CI definition. See {@link findGreenDescendant}.
 *
 * A second (T13453): a merge commit whose own run FAILED may also be stood in
 * for, but only when every failing job had already failed on its nearest
 * decided first-parent ancestor, i.e. the PR merged into a red main and
 * introduced no failure of its own. See {@link inheritedOnMerge}.
 *
 * A third (T13809): a merge commit whose run FAILED only on the flaky-quarantine
 * budget, with every test passing, failed no test of the PR's. See
 * {@link nonTestFailuresOn}. The stand-in search also looks past later runs red
 * for that reason alone, up to {@link CI_DESCENDANT_MAX_CANDIDATES} commits.
 *
 * A fourth (T14032, owner decision D11192), for a WORKSPACE-WIDE change only
 * (one a targeted test-run cannot speak for: a lockfile, a root config): when
 * the merge commit is not green and no T12742 descendant stands in, a green
 * push run of every required check on the default branch's CURRENT head (or
 * on a commit differing from it only in documentation) that descends from the
 * merge stands in, whatever the merge's own run concluded and whatever later
 * commits touched. See {@link findGreenCurrentHead}.
 *
 * A fifth (T14434, owner decision D11241, extending D11192): the same
 * current-head run stands in for a SCOPED change too, when the merge commit's
 * red or cancelled run is not the PR's (the T12742, T13453, T13809 and T14049
 * judgements), the PR head's own CI was green, and every hunk the PR added is
 * still there at the stand-in. It runs today's CI definition: the owner
 * accepted that a later change weakening a check also releases the tasks
 * waiting behind it. A failure that is the PR's still refuses.
 *
 * A sixth (T14696, owner decision 2026-11-29): a merge commit whose run FAILED
 * only on named tests may be stood in for when a later merged PR, whose task
 * carries met non-author verdicts on that PR's head, changed each of those
 * test files and names each test by file and describe chain in that task's
 * own text or verdict reasons ({@link proveFlakeFixes}). Only a later green run that
 * includes each proving PR and passed the same test files stands in; the
 * current-head route is never opened by it. Anything else still refuses.
 *
 * @task T12634
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EvidenceAtom, EvidenceValidationContext } from '@cleocode/contracts';
import type { CiChecksConfig, CiJobRequirements } from '@cleocode/contracts/project-context.js';
import type { CiScopeManifestRef } from '@cleocode/contracts/release/ci-scope-manifest.js';
import { boundedExecOptions, execQuerySync, forgetGhAnswers } from '@cleocode/paths';
import { similarityScore } from '../docs/slug-similarity.js';
import { resolveDefaultBranch } from '../git/base-ref.js';
import { isGitWorkTree } from '../git/work-tree.js';
import type { ViewComponentPr } from '../tasks/component-pr.js';
import {
  cachedPrRefusal,
  checkPrTaskLinkage,
  type EvidenceRoots,
  isDocumentArtifact,
  linkedPrChange,
  reviewedDirectiveLinkage,
} from '../tasks/evidence.js';
import type { ReviewDeps } from '../tasks/review-verdict.js';
import {
  isScopeDocsPath,
  type ResolveCiScopeManifestDeps,
  readCiScopeGateDetailed,
  resolveCiScopeManifest,
  scopeManifestMatchesPin,
} from './ci-scope-manifest.js';
import { ghQueryTimeoutMs, isGhCliAvailable } from './github-pr.js';
import {
  describeRequiredWorkflowsSource,
  type FetchGhBranchProtection,
  originRepoSlug,
  type PrAtomResolution,
  type RequiredCheckPinSpec,
  type RequiredChecksStatus,
  readRequiredCheckPins,
  requiredWorkflowFile,
  resolvePrEvidenceAtom,
  resolveRequiredWorkflowsDetailed,
} from './pr-evidence.js';

export type { CiChecksConfig } from '@cleocode/contracts/project-context.js';

/** One check on a commit: a job (check run) or a whole workflow run. */
export interface CommitCheck {
  /** Check-run (job) name or workflow name. */
  name: string;
  /** Which GitHub object reported it. */
  source: 'check-run' | 'workflow-run';
  /** `queued` / `in_progress` / `completed` / … */
  status: string;
  /** `success` / `failure` / `skipped` / … — null until completed. */
  conclusion: string | null;
  /** The commit the check ran on. */
  headSha: string;
  /** GitHub id; a higher id is a later attempt within the same event. */
  id: number;
  /** Posting GitHub App slug (`github-actions`, …), when known. */
  appSlug?: string;
  /** Posting GitHub App id, when known. */
  appId?: number;
  /** Workflow file that produced the run, when known. */
  workflowPath?: string;
  /** Name of the workflow that produced the run, when known. */
  workflowName?: string;
  /** Triggering event (`push`, `pull_request`, …), when known. */
  event?: string;
  /** Workflow attempt (1 = first run, above 1 = a re-run), when known (T14026). */
  runAttempt?: number;
  /** ISO 8601 time the run (or this attempt of it) started, when known (T14026). */
  startedAt?: string;
  /** The workflow run a job belongs to, resolved from its check suite or per-attempt API. */
  runId?: number;
  /** ISO 8601 time the job completed, when read per attempt (T14253). */
  completedAt?: string;
}

/** One workflow of the repository: its display name and file path (T14540). */
export interface RepoWorkflow {
  /** The workflow's `name:`, which need not be unique. */
  name: string;
  /** Repository path of the workflow file, e.g. `.github/workflows/ci.yml`. */
  path: string;
}

/** A judged check: which run, on which commit, attests a required name. */
export interface JudgedCheck {
  name: string;
  conclusion: string;
  sha: string;
  app?: string;
  workflow?: string;
  event?: string;
}

/** Result of {@link evaluateMergeCommitChecks}. */
export type MergeCommitCheckResult =
  | { ok: true; checks: JudgedCheck[] }
  | { ok: false; reasons: string[] };

/** Options for {@link evaluateMergeCommitChecks}. */
export interface EvaluateMergeCommitChecksOptions {
  /** Final PR head for checks explicitly scoped to pull_request (T14602). */
  prHeadSha?: string;
  /**
   * PR head whose `pull_request` runs tested exactly the merged tree (tree
   * equal AND the merge's first parent is an ancestor of it). Its runs stand
   * in for a merge-commit run that was cancelled or never started.
   */
  treeEquivalentSha?: string;
  /** Required-name → app/workflow pin; a run from anything else never counts. */
  pins?: Record<string, RequiredCheckPinSpec>;
  /**
   * Later default-branch commit (T12742) whose `push` runs stand in for a
   * required check whose merge-commit verdict is only `cancelled`/`skipped` —
   * never for a failed, pending or missing one. The caller proves ancestry and
   * file integrity ({@link findGreenDescendant}).
   */
  descendantSha?: string;
  /**
   * The merge commit's failures were not the PR's: all inherited from its
   * base (T13453), or only the flaky-quarantine budget with every test passing
   * (T13809), or tests a later merged PR proved flaky and fixed (T14696).
   * The descendant may stand in for a FAILED required check too.
   */
  inheritedFailures?: boolean;
  /**
   * The descendant is the default branch's current head standing in for a
   * workspace-wide change (T14032): it stands in for any merge-commit verdict.
   */
  currentHead?: boolean;
}

/** One failing merge-commit job and the base run it was inherited from (T13453). */
export interface InheritedFailure {
  /** Job or workflow name. */
  name: string;
  /** The failing run on the merge commit. */
  mergeRunId: number;
  /** The first-parent ancestor whose own run of the job had already failed. */
  baseSha: string;
  /** That ancestor's failing run. */
  baseRunId: number;
}

/** First-parent ancestors searched for a decided base verdict of a failing job (T13453). */
export const CI_INHERITED_MAX_ANCESTORS = 10;

/** One first-parent commit of the default branch after a merge commit (T12742). */
export interface MainCommit {
  /** Commit SHA. */
  sha: string;
  /** Number of parents; 2+ is a merge commit. */
  parents: number;
}

/**
 * What a targeted `test-run:` report must cover, worded once for the
 * validator's refusal and for every hint that offers a targeted run (T14119),
 * so a hint never offers a route the validator refuses.
 *
 * @task T14119
 */
export const TARGETED_RUN_COVERAGE =
  'every affected package that has tests — each changed package and each package that ' +
  'depends on one, the set tool:test-affected runs';

/** Most later default-branch commits examined for a green stand-in run (T12742). */
export const CI_DESCENDANT_MAX_CANDIDATES = 20;

/** Latest committer time after the merge commit a stand-in may have (T12742): 7 days. */
export const CI_DESCENDANT_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/**
 * What a `ci:` refusal says while the current-head stand-in is still open
 * (T14032, T14434): nothing on the merge commit is the PR's to fix, and the
 * task closes once the default branch's head has green CI. The merge sweep
 * reads it to keep waiting instead of refusing.
 *
 * @task T14434
 */
export const CURRENT_HEAD_STAND_IN_OPEN =
  'a green push run of the required checks on the default branch head will stand in';

/**
 * How {@link evaluateMergeCommitChecks} names a required check that had not finished on the merge
 * commit. The merge sweep reads it: such a refusal is never final, whatever the run says since.
 *
 * @task T16533
 */
export const PENDING_ON_MERGE_COMMIT = /: pending \([^)]*\) on merge commit /;

/** Merge-commit verdicts a later green main run may stand in for (T12742). */
const SUPERSEDED_VERDICTS: ReadonlySet<string> = new Set(['cancelled', 'skipped']);

/** Conclusions that never indicate a real failure on the merge commit (T12742). */
const HARMLESS_CONCLUSIONS: ReadonlySet<string> = new Set([
  'success',
  'cancelled',
  'skipped',
  'neutral',
]);

/** A `ci:` atom resolution: the validated atom, or the refusal. */
export type CiAtomResolution =
  | { ok: true; atom: Extract<EvidenceAtom, { kind: 'ci' }> }
  | {
      ok: false;
      reason: string;
      codeName:
        | 'E_EVIDENCE_INSUFFICIENT'
        | 'E_EVIDENCE_TESTS_FAILED'
        | 'E_EVIDENCE_TOOL_FAILED'
        | 'E_EVIDENCE_INVALID'
        | 'E_EVIDENCE_GIT_ROOT'
        | 'E_EVIDENCE_CONTENT_MISMATCH'
        | 'E_EVIDENCE_CI_VACUOUS';
      /** T14831: each refused required-check evaluation's status (see pr-evidence). */
      checksStatus?: RequiredChecksStatus[];
    };

/** Injectable I/O for {@link resolveCiEvidenceAtom}. */
export interface ResolveCiEvidenceOptions {
  /** Task, gates and criteria the atom is validated for; required (like `pr:`). */
  context?: EvidenceValidationContext;
  /** PR provenance; defaults to {@link resolvePrEvidenceAtom}. */
  resolvePr?: (
    prNumber: number,
    roots: EvidenceRoots,
    reread: boolean,
  ) => Promise<PrAtomResolution>;
  /** Read the PR from GitHub, not from the cache: its text may have changed since (T16532). */
  rereadPr?: boolean;
  /** Checks reported for one commit SHA; defaults to the GitHub REST API via `gh`. */
  fetchChecks?: (
    sha: string,
    cwd: string,
  ) => Promise<{ ok: true; checks: CommitCheck[] } | { ok: false; reason: string }>;
  /**
   * The repository's workflows, to resolve a pin given as a workflow NAME to
   * its one file (T14540); defaults to the GitHub REST API via `gh`.
   */
  listWorkflows?: (
    cwd: string,
  ) => Promise<{ ok: true; workflows: RepoWorkflow[] } | { ok: false; reason: string }>;
  /** Parsed `.cleo/project-context.json`, for the required-check list and pins. */
  projectContext?: Record<string, unknown> | null;
  /** Tree SHA of a commit, or null when the object is not local; defaults to `git rev-parse`. */
  treeOf?: (sha: string, cwd: string) => string | null;
  /** Whether `ancestor` is an ancestor of `descendant`; defaults to `git merge-base --is-ancestor`. */
  isAncestor?: (ancestor: string, descendant: string, cwd: string) => boolean;
  /** First parent of a commit, or null; defaults to `git rev-parse <sha>^1`. */
  firstParentOf?: (sha: string, cwd: string) => string | null;
  /**
   * Whether a commit has landed on the default branch; defaults to
   * `origin/HEAD` (else `origin/main`, `origin/master`) when remotes exist, or
   * the local default branch in a remote-less repository (T15353), plus
   * `merge-base --is-ancestor`.
   */
  onDefaultBranch?: (sha: string, cwd: string) => { ref: string | null; landed: boolean };
  /**
   * Component PR the task is linked through (`ci:<component>@<integration>`,
   * T12671): the integration PR's CI is judged; the component supplies the link.
   */
  componentPrNumber?: number;
  /** Component PR reader; defaults to `gh pr view`. */
  viewComponentPr?: ViewComponentPr;
  /**
   * Read-only cache flag: persist nothing (the `--plan` preview).
   */
  readOnly?: boolean;
  /**
   * Injectable scope-manifest fetchers for `evidence.ciScopeGate` (D11295,
   * T15241). Shared with {@link resolvePrEvidenceAtom} so `pr:` and `ci:`
   * consume the same verified scope result.
   */
  scopeManifestDeps?: ResolveCiScopeManifestDeps;
  /**
   * First-parent commits of `ref` after `mergeSha`, oldest first, already
   * bounded to {@link CI_DESCENDANT_MAX_CANDIDATES} within
   * {@link CI_DESCENDANT_MAX_AGE_SECONDS}; null when git cannot tell (T12742).
   * Defaults to `git log --first-parent`.
   */
  listDescendants?: (mergeSha: string, ref: string, cwd: string) => string[] | null;
  /**
   * ISO 8601 commit time of the first first-parent commit of `ref` after
   * `mergeSha`, or null when there is none or git cannot tell (T14026).
   * Defaults to `git log --first-parent --ancestry-path`.
   */
  nextMainCommitAt?: (mergeSha: string, ref: string, cwd: string) => string | null;
  /**
   * First-parent commits in `from..to` whose diff against their first parent
   * touches any of `paths`; null when git cannot tell (T12742). Any hit —
   * merge or not — refuses the stand-in. Defaults to
   * `git log --first-parent -- <paths>`.
   */
  touchingCommits?: (
    from: string,
    to: string,
    paths: readonly string[],
    cwd: string,
  ) => MainCommit[] | null;
  /**
   * When later commits edited the PR's files, the first hunk the PR added
   * that is no longer present at `at` (T14119), or null when every one is.
   * Defaults to {@link missingPrHunk}.
   */
  missingPrHunk?: (
    merge: string,
    at: string,
    paths: readonly string[],
    cwd: string,
  ) => string | null;
  /**
   * Plain-text log of one Actions job (a check-run id), or null when it cannot
   * be read (T13809). Defaults to `gh api repos/{owner}/{repo}/actions/jobs/<id>/logs`.
   */
  fetchJobLog?: (jobId: number, cwd: string) => Promise<string | null>;
  /**
   * Merged-PR and verdict lookups proving a merge commit's failing tests flaky
   * and fixed by a later PR (T14696). Defaults to {@link defaultFlakeFixProof}
   * on the store root.
   */
  flakeFixProof?: FlakeFixProofDeps;
  /**
   * Messages of one Actions job's failure-level check-run annotations, or null
   * when they cannot be read (T14693). GitHub records a lost runner or a job
   * timeout there, often with no log at all. Defaults to
   * `gh api repos/{owner}/{repo}/check-runs/<id>/annotations`.
   */
  fetchJobAnnotations?: (jobId: number, cwd: string) => Promise<string[] | null>;
  /**
   * The current head of the default-branch ref (T14032); null when unknown.
   * Defaults to GitHub's branch head via `gh`, else `git rev-parse <ref>`.
   */
  defaultBranchHead?: (ref: string, cwd: string) => string | null;
  /**
   * Paths that differ between two commits, or null when git cannot tell
   * (T14032). Defaults to `git diff --name-only --no-renames`.
   */
  changedBetween?: (from: string, to: string, cwd: string) => string[] | null;
  /**
   * Why a change is workspace-wide (only a full run speaks for it), or null
   * when it is scoped (T14032). Defaults to the `test-run:` requirement rule
   * (`testRunRequirement` kind `full`).
   */
  workspaceWideReason?: (root: string, paths: readonly string[]) => Promise<string | null>;
}

/** Parsed `.cleo/project-context.json` of the store root, or null. */
function readProjectContextFile(projectRoot: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(projectRoot, '.cleo', 'project-context.json'), 'utf-8'),
    );
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether the project opted in to merge-commit CI as test/QA evidence
 * (`evidence.ciSatisfies === true`; anything else, including a missing file,
 * is `false`).
 *
 * @param projectRoot - CLEO store root.
 * @returns True only for an explicit boolean `true`.
 * @task T12634
 */
export function readCiSatisfies(projectRoot: string): boolean {
  const evidence = (
    readProjectContextFile(projectRoot) as { evidence?: { ciSatisfies?: unknown } } | null
  )?.evidence;
  return evidence?.ciSatisfies === true;
}

/**
 * The `evidence.ciSatisfies` remedy for a project that has GitHub workflows
 * but has not opted in (T13096), or null when it has, or has no workflows.
 *
 * Without the setting, `cleo complete` cannot stand a merged PR's CI in for
 * `testsPassed`/`qaPassed` (`ci:<pr>`), so a scoped run recorded before the
 * merge leaves only a full local suite. The remedy is a ready-to-paste
 * `evidence` block whose `ciChecks` are the default branch's required checks
 * ({@link resolveRequiredWorkflowsDetailed}, read-only: nothing is cached).
 *
 * @param root - The project checkout (its `.cleo/project-context.json` and `.github/workflows`).
 * @param opts - Branch-protection fetcher override (tests).
 * @returns The remedy text, or null.
 * @task T13096
 */
export async function ciSatisfiesRemedy(
  root: string,
  opts: { fetchGhBranchProtection?: FetchGhBranchProtection } = {},
): Promise<string | null> {
  if (readCiSatisfies(root)) return null;
  let workflows: string[];
  try {
    workflows = readdirSync(join(root, '.github', 'workflows')).filter((f) => /\.ya?ml$/.test(f));
  } catch {
    return null;
  }
  if (workflows.length === 0) return null;
  const required = await resolveRequiredWorkflowsDetailed(
    { storeRoot: root, executionRoot: root },
    {
      projectContext: readProjectContextFile(root),
      readOnly: true,
      ...(opts.fetchGhBranchProtection
        ? { fetchGhBranchProtection: opts.fetchGhBranchProtection }
        : {}),
    },
  );
  const checks = required.source.tier === 'unknown' ? [] : required.workflows;
  // ci:<pr> attests a gate only through its declared ciChecks list (T12634).
  const listed = checks.length > 0 ? checks : ['<required check>'];
  const block = { ciSatisfies: true, ciChecks: { tests: listed, qa: listed } };
  return (
    `This project has GitHub workflows (.github/workflows) but does not set evidence.ciSatisfies, ` +
    "so a merged PR's CI cannot stand in for testsPassed/qaPassed (ci:<pr>). Add to " +
    `.cleo/project-context.json: "evidence": ${JSON.stringify(block)}` +
    (checks.length > 0
      ? ` (required checks from ${describeRequiredWorkflowsSource(required.source)}; narrow ciChecks.tests/qa to the checks that run tests and QA).`
      : `, replacing <required check> with the required checks that run tests and QA (none were found: ${describeRequiredWorkflowsSource(required.source)}).`)
  );
}

/**
 * The checks that attest each gate (`evidence.ciChecks`, T12634).
 *
 * @param projectRoot - CLEO store root.
 * @returns `tests` → testsPassed, `qa` → qaPassed; a missing list is absent.
 * @task T12634
 */
export function readCiChecks(projectRoot: string): CiChecksConfig {
  const raw = (readProjectContextFile(projectRoot) as { evidence?: { ciChecks?: unknown } } | null)
    ?.evidence?.ciChecks;
  if (typeof raw !== 'object' || raw === null) return {};
  const list = (v: unknown): string[] | undefined =>
    Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '')
      ? (v as string[]).map((x) => x.trim())
      : undefined;
  const { tests, qa, jobs } = raw as {
    tests?: unknown;
    qa?: unknown;
    jobs?: unknown;
  };
  const jobLists =
    typeof jobs === 'object' && jobs !== null
      ? (jobs as { tests?: unknown; qa?: unknown })
      : undefined;
  const jobList = (value: unknown): CiJobRequirements | undefined => {
    const globs = list(value);
    if (globs) return globs;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    return {
      pullRequest: list('pullRequest' in value ? value.pullRequest : undefined) ?? [],
      push: list('push' in value ? value.push : undefined) ?? [],
    };
  };
  const jobTests = jobList(jobLists?.tests);
  const jobQa = jobList(jobLists?.qa);
  return {
    ...(list(tests) ? { tests: list(tests) } : {}),
    ...(list(qa) ? { qa: list(qa) } : {}),
    ...(jobTests || jobQa
      ? { jobs: { ...(jobTests ? { tests: jobTests } : {}), ...(jobQa ? { qa: jobQa } : {}) } }
      : {}),
  };
}

/**
 * The package code roots (T14260): every path under them is code for CI's
 * `code` change filter (so a template `.md` runs the unit shards) and for
 * evidence (so a filter skip never stands in for their tests). The CI filter
 * is pinned to this list by a test in `__tests__/ci-evidence.test.ts`.
 *
 * @task T14260
 */
export const PACKAGE_CODE_ROOTS: readonly string[] = ['packages/', 'crates/'];

/**
 * Top-level directories whose files are code for the `ci:` skip decision even
 * when they are Markdown or text: a `.md` under `packages/**` can be a runtime
 * template (CLEO-INJECTION.md is injected into every agent), and the CI `code`
 * path filter plus the scripts, crates and workflow filters cover these roots.
 */
const CI_CODE_ROOTS: readonly string[] = [...PACKAGE_CODE_ROOTS, 'scripts/', '.github/'];

/**
 * Stricter than `pr:`'s {@link isDocumentArtifact}: a documentation artifact
 * that lives outside every code root. Only a diff made entirely of these may
 * leave its test and typecheck jobs honestly skipped.
 *
 * @param path - Repo-relative changed path.
 * @returns True when the path cannot affect code, tests or CI.
 * @task T12634
 */
export function isCiDocumentPath(path: string): boolean {
  return isDocumentArtifact(path) && !CI_CODE_ROOTS.some((root) => path.startsWith(root));
}

/** `*`-glob to an anchored regular expression. */
function globToRegExp(glob: string): RegExp {
  return new RegExp(
    `^${glob
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  );
}

/**
 * Whether a check run's name is the job a configured glob names (T14148). A
 * matrix job's `name:` is a template (`Type Check${{ matrix.node … }}`), and a
 * job skipped before its matrix expands reports that raw template as its check
 * name; its static prefix (`Type Check`) is the job's name, so the skip counts
 * as the job's, the same job its rendered variants run as.
 *
 * @param re - The configured job glob, anchored.
 * @param name - The check run's name.
 * @returns True when the run belongs to the job.
 * @task T14148
 */
export function jobNameMatches(re: RegExp, name: string): boolean {
  if (re.test(name)) return true;
  const expression = name.indexOf('${{');
  return expression > 0 && re.test(name.slice(0, expression).trimEnd());
}

/**
 * The job runs of the newest workflow run that a configured job glob names:
 * the newest run is judged before exact names or matrix variants are chosen.
 *
 * @param glob - A job name or `*` glob from `evidence.ciChecks.jobs`.
 * @param checks - Every check reported for the commit.
 * @returns The matching check runs.
 */
export function matchingJobRuns(glob: string, checks: readonly CommitCheck[]): CommitCheck[] {
  const latestRuns = new Map<string, number>();
  for (const check of checks) {
    const runId = check.source === 'workflow-run' ? check.id : check.runId;
    if (runId !== undefined) {
      const source = jobRunSource(check);
      latestRuns.set(source, Math.max(latestRuns.get(source) ?? 0, runId));
    }
  }
  const current = checks.filter(
    (c) =>
      c.source === 'check-run' &&
      (c.runId === undefined || c.runId === latestRuns.get(jobRunSource(c))),
  );
  const re = globToRegExp(glob);
  if (glob.includes('*')) return current.filter((c) => jobNameMatches(re, c.name));
  const exact = current.filter((c) => c.name === glob);
  if (exact.length > 0) return exact;
  return current.filter((c) => jobNameMatches(re, c.name) || jobMatrixSuffixStart(re, c.name) > 0);
}

/** The configured base can contain parentheses, as can a matrix value. */
function jobMatrixSuffixStart(re: RegExp, name: string): number {
  if (!name.endsWith(')')) return -1;
  for (let at = name.indexOf(' ('); at > 0; at = name.indexOf(' (', at + 2)) {
    if (re.test(name.slice(0, at))) return at;
  }
  return -1;
}

/** Same-named jobs from different workflows, apps or events cannot replace one another. */
function jobRunSource(check: CommitCheck): string {
  return JSON.stringify([
    check.event,
    check.workflowPath ?? check.workflowName,
    check.appSlug ?? check.appId,
  ]);
}

/**
 * Judge a gate's required jobs as skipped by CI's own change filter (T14260):
 * accepted only for a diff entirely outside the {@link PACKAGE_CODE_ROOTS},
 * when each required glob either succeeded or had every latest run completed
 * `skipped` (never cancelled, failed, pending or missing) and at least one
 * was skipped. The caller has already found the required checks (the `CI`
 * aggregate) green, so the skip is CI's verdict that the change touches
 * nothing those jobs test.
 *
 * @param globs - The gate's required job globs (`evidence.ciChecks.jobs`).
 * @param changedPaths - The PR's changed paths.
 * @param checks - Every check reported for the commit.
 * @param sha - Commit being judged.
 * @param scope - The app and workflow files the jobs must come from.
 * @returns The jobs that ran and the ones the filter skipped, or why the skip does not count.
 * @task T14260
 */
export function evaluateFilterSkippedJobs(
  globs: readonly string[],
  changedPaths: readonly string[],
  checks: readonly CommitCheck[],
  sha: string,
  scope: { app?: string | number; workflows: readonly string[] },
): { ok: true; jobs: string[]; skipped: string[] } | { ok: false; reason: string } {
  if (changedPaths.length === 0) return { ok: false, reason: 'the PR has no known changed paths' };
  const code = changedPaths.find((p) => PACKAGE_CODE_ROOTS.some((root) => p.startsWith(root)));
  if (code !== undefined)
    return {
      ok: false,
      reason: `${code} is package code, so a filter skip never stands in for its tests`,
    };
  const inScope = checks.filter(
    (c) =>
      c.headSha === sha &&
      scope.workflows.some((workflow) => workflowMatch(c, workflow) === 'match') &&
      (scope.app === undefined ||
        (typeof scope.app === 'number' ? c.appId === scope.app : c.appSlug === scope.app)),
  );
  const ran: string[] = [];
  const skipped: string[] = [];
  for (const glob of globs) {
    const latest = new Map<string, CommitCheck>();
    for (const c of matchingJobRuns(glob, inScope)) {
      const key = `${c.name}\u0000${jobRunSource(c)}`;
      const prev = latest.get(key);
      if (!prev || c.id > prev.id) latest.set(key, c);
    }
    if (latest.size === 0) return { ok: false, reason: `job ${glob} is missing, not skipped` };
    const runs = [...latest.values()];
    if (runs.every((c) => c.status === 'completed' && c.conclusion === 'success')) {
      ran.push(...new Set(runs.map((c) => c.name)));
      continue;
    }
    const notSkipped = runs.find((c) => c.status !== 'completed' || c.conclusion !== 'skipped');
    if (notSkipped) {
      return {
        ok: false,
        reason: `job ${notSkipped.name} is ${notSkipped.status !== 'completed' ? notSkipped.status : notSkipped.conclusion}, not skipped by its filter`,
      };
    }
    skipped.push(...new Set(runs.map((c) => c.name)));
  }
  if (skipped.length === 0) return { ok: false, reason: 'no required job was skipped' };
  return { ok: true, jobs: ran, skipped };
}

/**
 * An {@link evaluateJobs} reason saying the job never ran on that SHA — not
 * found, skipped by a change filter, or cancelled — rather than that it ran
 * and failed (T13846).
 */
const JOB_NOT_RUN = /^job .+: (not found in .+|skipped|cancelled) on [0-9a-f]{12}$/;

/**
 * Judge job globs on one SHA: every glob must match at least one job (check
 * run) from the allowed workflows/app in its newest workflow run, and the
 * latest attempt of each matched job must be `success`; skips are refused.
 *
 * @param globs - Job-name globs for the gate.
 * @param checks - Every check reported for the commit.
 * @param sha - Commit being judged.
 * @param scope - The app and workflow files the jobs must come from.
 * @param onlyEvent - Restrict to runs of this event (the PR-head substitution).
 * @returns The judged job names, or one reason per unmet glob.
 * @task T12634
 */
export function evaluateJobs(
  globs: readonly string[],
  checks: readonly CommitCheck[],
  sha: string,
  scope: { app?: string | number; workflows: readonly string[] },
  onlyEvent?: string,
): { ok: true; jobs: string[] } | { ok: false; reasons: string[] } {
  const inScope = checks.filter(
    (c) =>
      c.headSha === sha &&
      (onlyEvent === undefined || c.event === onlyEvent) &&
      scope.workflows.some((workflow) => workflowMatch(c, workflow) === 'match') &&
      (scope.app === undefined ||
        (typeof scope.app === 'number' ? c.appId === scope.app : c.appSlug === scope.app)),
  );
  const reasons: string[] = [];
  const jobs: string[] = [];
  for (const glob of globs) {
    const matched = matchingJobRuns(glob, inScope);
    if (matched.length === 0) {
      const closest = [
        ...new Set(inScope.filter((c) => c.source === 'check-run').map((c) => c.name)),
      ]
        .map((name) => [name, similarityScore(glob, name)] as const)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([name]) => JSON.stringify(name));
      reasons.push(
        `job ${glob}: not found in ${scope.workflows.join(', ')}${closest.length ? `; closest check-run names: ${closest.join(', ')}` : '; no check-run names seen in scope'} on ${sha.slice(0, 12)}`,
      );
      continue;
    }
    const latest = new Map<string, CommitCheck>();
    for (const c of matched) {
      const key = `${c.name}\u0000${jobRunSource(c)}`;
      const prev = latest.get(key);
      if (!prev || c.id > prev.id) latest.set(key, c);
    }
    const runs = [...latest.values()];
    const bad = runs.find((c) => c.status !== 'completed' || c.conclusion !== 'success');
    if (bad) {
      reasons.push(
        `job ${bad.name}: ${bad.status !== 'completed' ? `pending (${bad.status})` : bad.conclusion} on ${sha.slice(0, 12)}`,
      );
      continue;
    }
    jobs.push(...new Set(runs.map((c) => c.name)));
  }
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, jobs };
}

/** Match a workflow file against its path, or a workflow name against its name. */
function workflowMatch(check: CommitCheck, workflow: string): 'match' | 'mismatch' | 'unknown' {
  const file = requiredWorkflowFile(workflow);
  const actual = file
    ? check.workflowPath
    : (check.workflowName ?? (check.source === 'workflow-run' ? check.name : undefined));
  return actual === undefined ? 'unknown' : actual === (file ?? workflow) ? 'match' : 'mismatch';
}

/**
 * Resolve each named check's workflow-NAME pin to the one workflow file that
 * carries that name (T14540). Workflow names are not unique, so a name pin
 * alone would let a second workflow of the same name (with a job named like
 * the check) satisfy the gate; a name shared by several workflows, or by
 * none, is refused with a fix to pin the workflow file. File pins and
 * unpinned checks are returned unchanged. Pure.
 *
 * @param pins - Required-name to app/workflow pin.
 * @param names - The required check names whose pins are judged.
 * @param workflows - Every workflow of the repository.
 * @returns The pins with each name pin replaced by its file, or the refusal.
 * @task T14540
 */
export function resolveWorkflowNamePins(
  pins: Record<string, RequiredCheckPinSpec>,
  names: readonly string[],
  workflows: readonly RepoWorkflow[],
): { ok: true; pins: Record<string, RequiredCheckPinSpec> } | { ok: false; reason: string } {
  const resolved: Record<string, RequiredCheckPinSpec> = { ...pins };
  const reasons: string[] = [];
  for (const name of names) {
    const pin = pins[name];
    if (pin?.workflow === undefined || requiredWorkflowFile(pin.workflow)) continue;
    const files = workflows.filter((w) => w.name === pin.workflow).map((w) => w.path);
    if (files.length === 1) {
      resolved[name] = { ...pin, workflow: files[0] };
      continue;
    }
    reasons.push(
      files.length === 0
        ? `check "${name}" is pinned to workflow name "${pin.workflow}", which no workflow of the repository carries`
        : `check "${name}" is pinned to workflow name "${pin.workflow}", which ${files.length} workflows carry (${files.join(', ')}), so it is ambiguous`,
    );
  }
  if (reasons.length === 0) return { ok: true, pins: resolved };
  return {
    ok: false,
    reason:
      `${reasons.join('; ')}. Fix: pin the workflow FILE in that check's release.prRequiredWorkflows entry ` +
      'in .cleo/project-context.json, e.g. { "name": "<check>", "app": "github-actions", ' +
      '"workflow": ".github/workflows/<file>.yml" }.',
  };
}

/**
 * Whether a run comes from a check's pinned app and workflow (T13017):
 * `unknown` when the response left out an identity field the pin names (a
 * check run whose workflow run was not listed yet), so the run is neither
 * counted nor reported as posted by another app.
 */
function pinMatch(
  check: CommitCheck,
  pin: RequiredCheckPinSpec | undefined,
): 'match' | 'mismatch' | 'unknown' {
  if (!pin) return 'match';
  let unknown = false;
  if (pin.app !== undefined) {
    const actual = typeof pin.app === 'number' ? check.appId : check.appSlug;
    if (actual === undefined) unknown = true;
    else if (actual !== pin.app) return 'mismatch';
  }
  if (pin.workflow !== undefined) {
    const match = workflowMatch(check, pin.workflow);
    if (match === 'unknown') unknown = true;
    else if (match === 'mismatch') return 'mismatch';
  }
  return unknown ? 'unknown' : 'match';
}

function pinMatches(check: CommitCheck, pin: RequiredCheckPinSpec | undefined): boolean {
  return (
    pinMatch(check, pin) === 'match' && (pin?.event === undefined || check.event === pin.event)
  );
}

/**
 * Whether a fetch left a required check's run without the identity its pin
 * names (T13017), so the fetch is retried before anything is judged.
 *
 * @param checks - Checks fetched for one commit.
 * @param required - Required check names.
 * @param pins - Required-name to app/workflow pin.
 * @returns True when a required run's identity is incomplete.
 * @task T13017
 */
export function hasIncompleteIdentity(
  checks: readonly CommitCheck[],
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
): boolean {
  return checks.some((c) => required.includes(c.name) && pinMatch(c, pins[c.name]) === 'unknown');
}

function describeApp(check: CommitCheck): string {
  return check.appSlug ?? (check.appId !== undefined ? `app ${check.appId}` : 'an unknown app');
}

/**
 * Judge required checks on one merge commit. Pure.
 *
 * For each required name, runs are grouped by source (job / workflow) and
 * triggering event, and within a group only the LATEST attempt counts; every
 * group on the merge commit must be `completed`/`success`. A pinned name only
 * considers runs from its pinned app/workflow. When `treeEquivalentSha` is
 * given, that commit's `pull_request` runs (and only those) stand in for an
 * unscoped merge-commit verdict. Explicit event pins require the PR head's
 * `pull_request` run or the merge/descendant's `push` run, respectively.
 *
 * @param required - Required check names.
 * @param checks - Every check reported for the commits involved.
 * @param mergeCommitSha - The merge commit being judged.
 * @param opts - Tree-equivalent PR head and pins.
 * @returns The judged checks, or one reason per unmet name.
 * @task T12634
 */
export function evaluateMergeCommitChecks(
  required: readonly string[],
  checks: readonly CommitCheck[],
  mergeCommitSha: string,
  opts: EvaluateMergeCommitChecksOptions = {},
): MergeCommitCheckResult {
  if (required.length === 0) {
    return {
      ok: false,
      reasons: ['No required checks are configured, so merge-commit CI proves nothing.'],
    };
  }
  const { treeEquivalentSha, descendantSha, pins = {} } = opts;
  const reasons: string[] = [];
  const matched: JudgedCheck[] = [];
  for (const name of required) {
    const named = checks.filter((c) => c.name === name);
    const pinned = named.filter((c) => pinMatches(c, pins[name]));
    const event = pins[name]?.event;
    if (event === 'pull_request') {
      const head = opts.prHeadSha;
      const onHead = judgeOnSha(pinned, head ?? '', event);
      if (onHead.ok && head) matched.push(judged(name, onHead.run, head));
      else
        reasons.push(
          `${name}: ${onHead.ok ? 'missing' : onHead.verdict} on PR head ${head?.slice(0, 12) ?? '(unknown)'} (pull_request)`,
        );
      continue;
    }
    const onMerge = judgeOnSha(pinned, mergeCommitSha, event);
    if (onMerge.ok) {
      matched.push(judged(name, onMerge.run, mergeCommitSha));
      continue;
    }
    if (
      event === undefined &&
      treeEquivalentSha !== undefined &&
      treeEquivalentSha !== mergeCommitSha
    ) {
      const onHead = judgeOnSha(pinned, treeEquivalentSha, 'pull_request');
      if (onHead.ok) {
        matched.push(judged(name, onHead.run, treeEquivalentSha));
        continue;
      }
    }
    // T12742: only a superseded (cancelled/skipped) merge-commit verdict may
    // be stood in for, and only by a later main commit's own push runs. A
    // check that never ran in a cancelled or skipped run of its pinned
    // workflow (T14103, T14144) is superseded.
    if (
      descendantSha !== undefined &&
      descendantSha !== mergeCommitSha &&
      (SUPERSEDED_VERDICTS.has(onMerge.verdict) ||
        (onMerge.verdict === 'missing' &&
          neverRanInSupersededRun(checks, mergeCommitSha, pins[name])) ||
        opts.currentHead === true ||
        (opts.inheritedFailures === true &&
          onMerge.verdict !== 'missing' &&
          !onMerge.verdict.startsWith('pending')))
    ) {
      const onDescendant = judgeOnSha(pinned, descendantSha, 'push');
      if (onDescendant.ok) {
        matched.push(judged(name, onDescendant.run, descendantSha));
        continue;
      }
    }
    const impostor = named.find((c) => pinMatch(c, pins[name]) === 'mismatch');
    const unidentified = named.some((c) => pinMatch(c, pins[name]) === 'unknown');
    const elsewhere = pinned.find(
      (c) =>
        c.headSha !== mergeCommitSha &&
        c.headSha !== treeEquivalentSha &&
        c.headSha !== descendantSha,
    );
    reasons.push(
      onMerge.verdict === 'missing' && unidentified && pinned.length === 0
        ? `${name}: pending (GitHub has not reported its run's app or workflow yet) on merge commit ${mergeCommitSha.slice(0, 12)}`
        : onMerge.verdict === 'missing' && impostor && pinned.length === 0
          ? `${name}: posted by ${describeApp(impostor)}${impostor.workflowPath ? ` (${impostor.workflowPath})` : ''}, not the pinned ${describePin(pins[name])}`
          : onMerge.verdict === 'missing' && elsewhere
            ? `${name}: ran on ${elsewhere.headSha.slice(0, 12)}, not the merge commit ${mergeCommitSha.slice(0, 12)}`
            : onMerge.verdict === 'missing'
              ? `${name}: not found on merge commit ${mergeCommitSha.slice(0, 12)}`
              : `${name}: ${onMerge.verdict} on merge commit ${mergeCommitSha.slice(0, 12)}`,
    );
  }
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, checks: matched };
}

function describePin(pin: RequiredCheckPinSpec | undefined): string {
  if (!pin) return 'source';
  return [
    pin.app !== undefined ? `app ${pin.app}` : '',
    pin.workflow ? `workflow ${pin.workflow}` : '',
  ]
    .filter(Boolean)
    .join(' / ');
}

function judged(name: string, run: CommitCheck, sha: string): JudgedCheck {
  return {
    name,
    conclusion: 'success',
    sha,
    ...(run.appSlug !== undefined
      ? { app: run.appSlug }
      : run.appId !== undefined
        ? { app: String(run.appId) }
        : {}),
    ...(run.workflowPath ? { workflow: run.workflowPath } : {}),
    ...(run.event ? { event: run.event } : {}),
  };
}

/**
 * Judge one required name on one SHA. Runs are grouped by (source, event) and
 * the latest attempt of each group must have completed with `success`. With
 * `onlyEvent`, only runs of that event are considered.
 */
function judgeOnSha(
  named: readonly CommitCheck[],
  sha: string,
  onlyEvent?: string,
): { ok: true; run: CommitCheck } | { ok: false; verdict: string } {
  const onSha = named.filter(
    (c) => c.headSha === sha && (onlyEvent === undefined || c.event === onlyEvent),
  );
  if (onSha.length === 0) return { ok: false, verdict: 'missing' };
  const groups = new Map<string, CommitCheck>();
  for (const c of onSha) {
    const key = `${c.source}\u0000${c.event ?? ''}`;
    const prev = groups.get(key);
    if (!prev || c.id > prev.id) groups.set(key, c);
  }
  const latest = [...groups.values()];
  const bad = latest.find((c) => c.status !== 'completed' || c.conclusion !== 'success');
  if (bad) {
    return {
      ok: false,
      verdict:
        bad.status !== 'completed' ? `pending (${bad.status})` : (bad.conclusion ?? 'unknown'),
    };
  }
  return { ok: true, run: latest.find((c) => c.source === 'workflow-run') ?? latest[0]! };
}

/** Scope of the runs that count for the required checks: their pins' apps and workflow files. */
interface PinnedScope {
  required: readonly string[];
  pins: Record<string, RequiredCheckPinSpec>;
  workflows: ReadonlySet<string>;
  apps: ReadonlySet<string | number>;
}

function pinnedScope(
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
): PinnedScope {
  const specs = required.flatMap((n) => (pins[n] ? [pins[n]!] : []));
  return {
    required,
    pins,
    workflows: new Set(specs.flatMap((p) => (p.workflow ? [p.workflow] : []))),
    apps: new Set(specs.flatMap((p) => (p.app !== undefined ? [p.app] : []))),
  };
}

/** Whether a run belongs to a required check or to a job of a pinned workflow. */
function inPinnedScope(check: CommitCheck, scope: PinnedScope): boolean {
  if (scope.required.includes(check.name) && pinMatches(check, scope.pins[check.name])) return true;
  if (![...scope.workflows].some((workflow) => workflowMatch(check, workflow) === 'match'))
    return false;
  if (scope.apps.size === 0) return true;
  return (
    (check.appSlug !== undefined && scope.apps.has(check.appSlug)) ||
    (check.appId !== undefined && scope.apps.has(check.appId))
  );
}

/** The first completed in-scope run on `sha` whose conclusion is a real failure. */
function firstRealFailure(
  checks: readonly CommitCheck[],
  sha: string,
  scope: PinnedScope,
): CommitCheck | undefined {
  return checks.find(
    (c) =>
      c.headSha === sha &&
      c.status === 'completed' &&
      !HARMLESS_CONCLUSIONS.has(c.conclusion ?? '') &&
      inPinnedScope(c, scope),
  );
}

/** Result of {@link supersededOnMerge}. */
export type SupersededOnMergeResult = { ok: true; names: string[] } | { ok: false; reason: string };

/**
 * Whether every required check left unproven on the merge commit was only
 * SUPERSEDED there (T12742): its latest merge-commit verdict is `cancelled`
 * or `skipped`, and no run of a required check or of a job in a pinned
 * workflow on the merge commit — any attempt — concluded with a failure. A
 * failed, timed-out or pending check is never superseded, nor is a missing
 * one unless its pinned workflow's run on the merge commit was cancelled or
 * skipped, so it never ran (T14103, T14144). Pure.
 *
 * @param required - Required check names.
 * @param checks - Every check fetched for the merge commit (and PR head).
 * @param mergeCommitSha - The merge commit.
 * @param opts - Tree-equivalent PR head and pins, as for {@link evaluateMergeCommitChecks}.
 * @returns The superseded names, or why a later main run may not stand in.
 * @task T12742
 */
export function supersededOnMerge(
  required: readonly string[],
  checks: readonly CommitCheck[],
  mergeCommitSha: string,
  opts: EvaluateMergeCommitChecksOptions = {},
): SupersededOnMergeResult {
  const { treeEquivalentSha, pins = {} } = opts;
  const scope = pinnedScope(required, pins);
  const failed = firstRealFailure(checks, mergeCommitSha, scope);
  if (failed) {
    return {
      ok: false,
      reason: `${failed.name}: ${failed.conclusion} on merge commit ${mergeCommitSha.slice(0, 12)} — a real failure is never stood in for by a later run`,
    };
  }
  const names: string[] = [];
  for (const name of required) {
    const pinned = checks.filter((c) => c.name === name && pinMatches(c, pins[name]));
    const onMerge = judgeOnSha(pinned, mergeCommitSha);
    if (onMerge.ok) continue;
    if (
      treeEquivalentSha !== undefined &&
      treeEquivalentSha !== mergeCommitSha &&
      judgeOnSha(pinned, treeEquivalentSha, 'pull_request').ok
    ) {
      continue;
    }
    if (
      onMerge.verdict === 'missing' &&
      neverRanInSupersededRun(checks, mergeCommitSha, pins[name])
    ) {
      names.push(name);
      continue;
    }
    if (!SUPERSEDED_VERDICTS.has(onMerge.verdict)) {
      return {
        ok: false,
        reason: `${name}: ${onMerge.verdict === 'missing' ? 'not found' : onMerge.verdict} on merge commit ${mergeCommitSha.slice(0, 12)} — only a cancelled or skipped run is stood in for by a later run`,
      };
    }
    names.push(name);
  }
  return names.length > 0
    ? { ok: true, names }
    : { ok: false, reason: 'no required check was superseded on the merge commit' };
}

/**
 * Whether a required check with no run on `sha` belongs to a pinned workflow
 * run there that was cancelled or skipped (T14103, T14144). A cancelled run
 * never starts the jobs it had not reached — a run cancelled while still
 * queued starts none — so GitHub records no check run for them: such a check
 * was superseded, not failed. A check that ran and failed is refused before
 * this is asked ({@link firstRealFailure}); one whose workflow is unpinned, or
 * whose workflow run finished any other way, stays unproven.
 */
function neverRanInSupersededRun(
  checks: readonly CommitCheck[],
  sha: string,
  pin: RequiredCheckPinSpec | undefined,
): boolean {
  if (pin?.workflow === undefined) return false;
  const runs = checks.filter(
    (c) =>
      c.headSha === sha && c.source === 'workflow-run' && c.event === 'push' && pinMatches(c, pin),
  );
  if (runs.length === 0) return false;
  const latest = runs.reduce((a, b) => (b.id > a.id ? b : a));
  return latest.status === 'completed' && SUPERSEDED_VERDICTS.has(latest.conclusion ?? '');
}

/** Latest completed run per (name, source, event) on `sha` within `scope`. */
function latestRuns(
  checks: readonly CommitCheck[],
  sha: string,
  scope: PinnedScope,
): CommitCheck[] {
  const latest = new Map<string, CommitCheck>();
  for (const c of checks) {
    if (c.headSha !== sha || !inPinnedScope(c, scope)) continue;
    const key = `${c.name}\u0000${c.source}\u0000${c.event ?? ''}`;
    const prev = latest.get(key);
    if (!prev || c.id > prev.id) latest.set(key, c);
  }
  return [...latest.values()];
}

/**
 * Why a merge-commit run did not test the merge as it was when it landed
 * (T14026): a re-run, or a start after a later default-branch commit landed.
 * Null when neither is known.
 */
function lateRun(run: CommitCheck, nextMainCommitAt: string | null): string | null {
  if ((run.runAttempt ?? 1) > 1) return `is re-run attempt ${run.runAttempt}`;
  if (run.startedAt && nextMainCommitAt && Date.parse(run.startedAt) > Date.parse(nextMainCommitAt))
    return `started at ${run.startedAt}, after a later default-branch commit landed (${nextMainCommitAt})`;
  return null;
}

/** Result of {@link inheritedOnMerge}. */
export type InheritedOnMergeResult =
  | { ok: true; names: string[]; inherited: InheritedFailure[] }
  | { ok: false; reason: string };

/**
 * Whether the merge commit's failures were all inherited from main (T13453).
 *
 * Every in-scope job whose latest run on the merge commit failed must have
 * failed on its nearest DECIDED first-parent ancestor too: the closest of up to
 * {@link CI_INHERITED_MAX_ANCESTORS} ancestors whose latest run of that job
 * completed as success or failure (cancelled, skipped and missing runs are
 * looked past). A job that passed there, or was never decided, is a failure
 * the PR may have introduced and refuses. A pending merge-commit run refuses.
 * Pure: the ancestors' checks are passed in, nearest first.
 *
 * The refusal blames the PR only when the failing run could have seen nothing
 * but the PR's change (T14026): a re-run, or a run that started after a later
 * default-branch commit landed, ran in a world that moved on since the merge
 * (rotated secrets, external services), so it still refuses but says the
 * failure may not be the PR's.
 *
 * @param required - Required check names.
 * @param checks - Checks fetched for the merge commit.
 * @param mergeCommitSha - The merge commit.
 * @param ancestors - First-parent ancestors of the merge, nearest first, with their checks.
 * @param pins - Required-name to app/workflow pin.
 * @param nextMainCommitAt - When the next default-branch commit after the merge landed, if known.
 * @param untested - Failing jobs with no failed test, a runner cancellation or a worker crash (T14049, T14074): never the PR's, so never blamed.
 * @returns The required names to stand in for and the inherited jobs, or why not.
 * @task T13453
 * @task T14026
 * @task T14049
 */
export function inheritedOnMerge(
  required: readonly string[],
  checks: readonly CommitCheck[],
  mergeCommitSha: string,
  ancestors: ReadonlyArray<{ sha: string; checks: readonly CommitCheck[] }>,
  pins: Record<string, RequiredCheckPinSpec>,
  nextMainCommitAt: string | null = null,
  untested: ReadonlySet<number> = new Set(),
): InheritedOnMergeResult {
  const scope = pinnedScope(required, pins);
  const onMerge = latestRuns(checks, mergeCommitSha, scope);
  const pending = onMerge.find((c) => c.status !== 'completed');
  if (pending) {
    return {
      ok: false,
      reason: `${pending.name}: pending on merge commit ${mergeCommitSha.slice(0, 12)}`,
    };
  }
  const failing = onMerge.filter(
    (c) => !HARMLESS_CONCLUSIONS.has(c.conclusion ?? '') && !untested.has(c.id),
  );
  if (failing.length === 0) return { ok: false, reason: 'no job failed on the merge commit' };
  const inherited: InheritedFailure[] = [];
  for (const job of failing) {
    let base: { sha: string; run: CommitCheck } | undefined;
    for (const a of ancestors.slice(0, CI_INHERITED_MAX_ANCESTORS)) {
      const run = latestRuns(a.checks, a.sha, scope).find(
        (c) =>
          c.name === job.name &&
          c.source === job.source &&
          (c.event ?? '') === (job.event ?? '') &&
          c.status === 'completed' &&
          (c.conclusion === 'success' || !HARMLESS_CONCLUSIONS.has(c.conclusion ?? '')),
      );
      if (run) {
        base = { sha: a.sha, run };
        break;
      }
    }
    if (!base) {
      return {
        ok: false,
        reason: `${job.name}: ${job.conclusion} on merge commit ${mergeCommitSha.slice(0, 12)}, and no earlier main commit decided it — the PR may have introduced it`,
      };
    }
    if (base.run.conclusion === 'success') {
      const at = `${job.name}: ${job.conclusion} on merge commit ${mergeCommitSha.slice(0, 12)} but success on its base ${base.sha.slice(0, 12)}`;
      const late = lateRun(job, nextMainCommitAt);
      return {
        ok: false,
        reason: late
          ? `${at}; the failing run ${late}, so it may have failed on something that changed after the merge (secrets, external services) rather than on the PR`
          : `${at} — the PR introduced this failure`,
      };
    }
    inherited.push({
      name: job.name,
      mergeRunId: job.id,
      baseSha: base.sha,
      baseRunId: base.run.id,
    });
  }
  const names = required.filter(
    (name) =>
      !judgeOnSha(
        checks.filter((c) => c.name === name && pinMatches(c, pins[name])),
        mergeCommitSha,
      ).ok,
  );
  return { ok: true, names, inherited };
}

/**
 * The heading `scripts/ci-flaky-quarantine.mjs` prints when it fails a main
 * run because the open quarantine exceeds its budget (T13145). It returns
 * right after the first test run, whatever that run's outcome.
 */
const QUARANTINE_BUDGET_HEADING = '### Flaky quarantine over budget';

/** Test-title form shared by vitest's ` > `-joined names and the quarantine list. */
const normTitle = (title: string): string =>
  title
    .replace(/\s*>\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The failed count in one vitest summary line (0 when it names none). */
const failedIn = (line: string): number => Number(/(\d+) failed/.exec(line)?.[1] ?? 0);

/**
 * The run's own vitest summary block in `text` (T13809): the LAST `Test Files`
 * line, preceded by a blank or test-result line and followed within four lines
 * by its `Tests`, `Start at` and `Duration` lines, with no test result or test
 * output after it. A killed run has no block of its own; a block a test echoed
 * (even a full one) is followed by more test output, or follows a child's
 * unprefixed output. Null when there is none.
 */
/** A vitest per-file result, a test's captured output, or a failure line. */
const TEST_RESULT_LINE = /^\S*\s+(?:[✓❯×✗↓]\s|stdout \||stderr \|)|\bFAIL\s{2,}/;

/** What vitest prints right before its summary: a blank (timestamp-only) or result line. */
const BEFORE_SUMMARY_LINE = /^(?:\d{4}-\d\d-\d\dT\S+Z)?\s*$|^\S*\s+[✓❯×✗↓]\s|\bFAIL\s{2,}/;

function runSummary(text: string): { failedFiles: number; failedTests: number } | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/\bTest Files\s{2,}\d/.test(lines[i] ?? '')) continue;
    // A child vitest's echoed block may follow its unprefixed output (inherited stdio).
    if (i > 0 && !BEFORE_SUMMARY_LINE.test(lines[i - 1] ?? '')) return null;
    const block = lines.slice(i + 1, i + 5);
    const tests = block.find((l) => /\bTests\s{2,}\d/.test(l));
    if (!tests || !block.some((l) => /\bStart at\s{2,}/.test(l))) return null;
    const duration = block.findIndex((l) => /\bDuration\s{2,}/.test(l));
    if (duration < 0) return null;
    // The run's own summary is its LAST vitest output: a test result or test
    // output after it means this block was echoed by a test, and the run itself
    // died before printing its own (an OOM-killed run prints no marker).
    if (lines.slice(i + 2 + duration).some((l) => TEST_RESULT_LINE.test(l))) return null;
    return { failedFiles: failedIn(lines[i] ?? ''), failedTests: failedIn(tests) };
  }
  return null;
}

/**
 * vitest's own report that a worker died or ran out of memory. A test's child
 * processes print `Killed` and signal names as ordinary output, so those are
 * not markers; a killed vitest leaves no summary block ({@link runSummary}).
 */
const RUN_DIED =
  /Worker exited unexpectedly|Worker terminated due to reaching memory limit|JavaScript heap out of memory/;

/**
 * Whether a unit-test job log shows a failure caused by the flaky-quarantine
 * budget alone (T13809). `scripts/ci-flaky-quarantine.mjs` fails a main run
 * whose quarantine is over budget right after the first test run, before it
 * applies its own rule that a quarantined test's failure never blocks. So
 * the log qualifies when the budget heading is present, no error escaped a
 * test, and every failing test of that run is one the quarantine lists (no
 * failure at all is the common case). Only the run's own summary block counts
 * ({@link runSummary}), never a summary a test echoed. Any doubt is `false`:
 * no summary block, a kill or crash marker, a failing test outside the
 * quarantine, a file that failed to load, or counts that do not add up
 * (per-file `(N tests | M failed)` lines included).
 *
 * With `unretriedTimeouts` (T14086, later runs only), a failing test whose
 * error is vitest's own "Test timed out in N ms" also qualifies: the budget
 * stopped the run before its rerun-once flake rule (T13145) could judge it,
 * so the timeout decided nothing. An assertion failure never qualifies.
 *
 * @param log - The job's plain-text log (ANSI colour codes allowed).
 * @param opts - `unretriedTimeouts`: accept unretried timeouts too.
 * @returns Whether the job failed only on the quarantine budget.
 * @task T13809
 * @task T14086
 */
export function isQuarantineBudgetOnlyLog(
  log: string,
  opts: { unretriedTimeouts?: boolean } = {},
): boolean {
  const text = log.replace(/\u001b\[[0-9;]*m/g, '');
  // The script's own verdict is the last heading, with its count line under it
  // (a test's fixture output may carry the heading too).
  const heading = text.lastIndexOf(QUARANTINE_BUDGET_HEADING);
  if (heading < 0) return false;
  if (
    !/^[^\n]*\n(?:[^\n]*\n)?[^\n]*\d+ tests are quarantined \(most \d+\)/.test(text.slice(heading))
  ) {
    return false;
  }
  const run = text.slice(0, heading);
  if (/Unhandled (Errors?|Rejection)|\bErrors\s{2,}\d/.test(run) || RUN_DIED.test(run))
    return false;
  // Only the run's own summary counts; a summary a test echoed never stands in.
  const summary = runSummary(run);
  if (summary === null) return false;
  const { failedFiles, failedTests } = summary;
  const testPath = String.raw`\S+\.(?:test|spec)\.[cm]?[jt]sx?`;
  // Every per-file `(N tests | M failed)` line must agree with the summary.
  const perFile = [
    ...run.matchAll(new RegExp(`❯\\s+(?:\\S+\\s+)?(${testPath})\\s+\\([^)]*?(\\d+) failed`, 'gm')),
  ].map((m) => ({ file: m[1] ?? '', failed: Number(m[2] ?? 0) }));
  if (perFile.reduce((a, f) => a + f.failed, 0) !== failedTests) return false;
  if (failedFiles === 0 && failedTests === 0) return true;
  const quarantined = [
    ...text.slice(heading).matchAll(new RegExp(`- \`(${testPath})\` > (.+)$`, 'gm')),
  ].map((m) => ({ file: m[1] ?? '', title: normTitle(m[2] ?? '') }));
  const failing = new Map<string, { file: string; title: string }>();
  const timedOut = new Set<string>();
  for (const m of run.matchAll(
    new RegExp(`\\bFAIL\\s{2,}(?:\\S+\\s+)?(${testPath}) > (.+)$`, 'gm'),
  )) {
    const entry = { file: m[1] ?? '', title: normTitle(m[2] ?? '') };
    const key = `${entry.file}\u0000${entry.title}`;
    failing.set(key, entry);
    // The failure's own error is the first line after its FAIL header.
    const next = run
      .slice((m.index ?? 0) + m[0].length)
      .split('\n')
      .map((l) => l.replace(/^\S*Z\s/, '').trim())
      .find((l) => l !== '');
    if (next && /^Error: Test timed out in \d+ms\b/.test(next)) timedOut.add(key);
  }
  if (failing.size !== failedTests) return false;
  if (new Set([...failing.values()].map((f) => f.file)).size !== failedFiles) return false;
  if (!perFile.every((p) => [...failing.values()].some((f) => f.file === p.file))) return false;
  return [...failing.entries()].every(
    ([key, f]) =>
      quarantined.some((q) => q.title === f.title && q.file.endsWith(f.file)) ||
      (opts.unretriedTimeouts === true && timedOut.has(key)),
  );
}

/** Result of {@link nonTestFailuresOn}. */
export type NonTestFailuresResult =
  | { ok: true; jobs: Array<{ name: string; mergeRunId: number }> }
  | { ok: false; reason: string };

/**
 * Whether every failure on a commit's CI is a non-test failure (T13809): each
 * failing job of a pinned workflow failed on the flaky-quarantine budget alone
 * ({@link isQuarantineBudgetOnlyLog}) with every test passing. The required
 * checks themselves (the aggregate job and its workflow run) only report the
 * jobs they need, so their failure follows; any cancelled or timed-out job, a
 * pending run, or an unreadable log refuses.
 *
 * @param checks - Checks fetched for `sha`.
 * @param sha - The commit judged.
 * @param required - Required check names.
 * @param pins - Required-name to app/workflow pin.
 * @param fetchJobLog - Plain-text log of one job.
 * @param cwd - Repository work tree for `gh`.
 * @param opts - `unretriedTimeouts` for a later run (T14086, {@link isQuarantineBudgetOnlyLog}).
 * @returns The quarantine-only jobs, or why the commit failed for real.
 * @task T13809
 */
export async function nonTestFailuresOn(
  checks: readonly CommitCheck[],
  sha: string,
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
  fetchJobLog: NonNullable<ResolveCiEvidenceOptions['fetchJobLog']>,
  cwd: string,
  opts: { unretriedTimeouts?: boolean } = {},
): Promise<NonTestFailuresResult> {
  const latest = latestRuns(checks, sha, pinnedScope(required, pins));
  const jobs: Array<{ name: string; mergeRunId: number }> = [];
  for (const c of latest) {
    if (c.status !== 'completed') {
      return { ok: false, reason: `${c.name}: pending on ${sha.slice(0, 12)}` };
    }
    if (c.conclusion === 'success' || c.conclusion === 'skipped') continue;
    // The required checks (the aggregate job and its workflow run) follow the jobs they need.
    if (c.source === 'workflow-run' || required.includes(c.name)) continue;
    const log = c.conclusion === 'failure' ? await fetchJobLog(c.id, cwd) : null;
    if (log === null || !isQuarantineBudgetOnlyLog(log, opts)) {
      return {
        ok: false,
        reason: `${c.name}: ${c.conclusion} on ${sha.slice(0, 12)}${log === null && c.conclusion === 'failure' ? ' (its log could not be read)' : ''} — not the flaky-quarantine budget alone`,
      };
    }
    jobs.push({ name: c.name, mergeRunId: c.id });
  }
  return jobs.length > 0
    ? { ok: true, jobs }
    : { ok: false, reason: `no job failed on ${sha.slice(0, 12)} for the quarantine budget` };
}

/**
 * The number of failing jobs of a pinned workflow on `sha` (the required
 * aggregate and workflow runs excluded) whose readable log `accepts`, or null
 * when a job is still running, a log cannot be read, or `accepts` refuses one.
 */
async function everyFailedJobLog(
  checks: readonly CommitCheck[],
  sha: string,
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
  fetchJobLog: NonNullable<ResolveCiEvidenceOptions['fetchJobLog']>,
  cwd: string,
  accepts: (log: string) => boolean,
): Promise<number | null> {
  let failed = 0;
  for (const c of latestRuns(checks, sha, pinnedScope(required, pins))) {
    if (c.source === 'workflow-run' || required.includes(c.name)) continue;
    if (c.status !== 'completed') return null;
    if (HARMLESS_CONCLUSIONS.has(c.conclusion ?? '')) continue;
    const log = await fetchJobLog(c.id, cwd);
    // An unreadable log proves nothing about the job: never skip past it.
    if (log === null || !accepts(log)) return null;
    failed++;
  }
  return failed;
}

/**
 * Whether a later commit's CI was cancelled rather than failed (T13809): its
 * pinned workflow run concluded `cancelled` (a concurrency group stopped it)
 * and every failing job's log is readable and names no failed test; a job a
 * cancel interrupted often reports `failure` with nothing failed in its log. Such a run decides nothing, as a
 * cancelled run never did (T12742).
 *
 * @param checks - Checks fetched for `sha`.
 * @param sha - The later commit.
 * @param required - Required check names.
 * @param pins - Required-name to app/workflow pin.
 * @param fetchJobLog - Plain-text log of one job.
 * @param cwd - Repository work tree for `gh`.
 * @returns Whether the run was cancelled with no test failing.
 * @task T13809
 */
export async function cancelledWithoutTestFailure(
  checks: readonly CommitCheck[],
  sha: string,
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
  fetchJobLog: NonNullable<ResolveCiEvidenceOptions['fetchJobLog']>,
  cwd: string,
): Promise<boolean> {
  const runs = latestRuns(checks, sha, pinnedScope(required, pins)).filter(
    (c) => c.source === 'workflow-run',
  );
  if (!runs.some((r) => r.conclusion === 'cancelled')) return false;
  if (runs.some((r) => r.conclusion !== 'cancelled' && r.conclusion !== 'success')) return false;
  return (
    (await everyFailedJobLog(checks, sha, required, pins, fetchJobLog, cwd, noTestFailedLog)) !==
    null
  );
}

/** Whether a job log names no failed test and no dead vitest run (T13809). */
function noTestFailedLog(log: string): boolean {
  const text = log.replace(/\u001b\[[0-9;]*m/g, '');
  return !/\bFAIL\s{2,}|\d+ failed/.test(text) && !RUN_DIED.test(text);
}

/** The errors GitHub prints when the runner, not the job, stopped a step (T14049). */
const RUNNER_CANCEL_ERROR =
  /##\[error\](?:The operation was canceled\.|The runner has received a shutdown signal\b.*)\s*$/;

/**
 * Whether a job log shows only a runner cancellation (T14049): every
 * `##[error]` line is GitHub's own "The operation was canceled." (or the
 * runner shutdown notice before it), and no test failed. GitHub then reports
 * the job, and the aggregate check that needs it, as `failure`, though
 * nothing the PR changed failed.
 *
 * @param log - The job's plain-text log (ANSI colour codes allowed).
 * @returns Whether the job failed only because its runner was cancelled.
 * @task T14049
 */
export function isRunnerCancelOnlyLog(log: string): boolean {
  const text = log.replace(/\u001b\[[0-9;]*m/g, '');
  const errors = text.split('\n').filter((line) => line.includes('##[error]'));
  return (
    errors.some((line) => /##\[error\]The operation was canceled\./.test(line)) &&
    errors.every((line) => RUNNER_CANCEL_ERROR.test(line)) &&
    noTestFailedLog(text)
  );
}

/** A vitest summary or failure line naming a failed test or file. */
const FAILED_TEST = /\bFAIL\s{2,}|\d+ failed/;

/**
 * Whether a job log shows only an unattributable vitest worker crash
 * (T14074): no test or file failed, every `Unhandled Error` vitest reports is
 * its own pool's "Worker forks emitted error" (a fork that exited
 * unexpectedly, e.g. a native addon abort), and the only `##[error]` is the
 * step's non-zero exit. Such a run never showed a test of the change failing.
 *
 * @param log - The job's plain-text log (ANSI colour codes allowed).
 * @returns Whether the job failed only on a worker crash.
 * @task T14074
 */
export function isWorkerCrashOnlyLog(log: string): boolean {
  const text = log.replace(/\u001b\[[0-9;]*m/g, '');
  const crashes = text.match(/Error: \[vitest-pool\]: Worker forks emitted error\./g)?.length ?? 0;
  const unhandled = text.match(/⎯+ Unhandled Error ⎯+/g)?.length ?? 0;
  const errors = text.split('\n').filter((line) => line.includes('##[error]'));
  return (
    crashes > 0 &&
    unhandled === crashes &&
    /Caused by: Error: Worker exited unexpectedly/.test(text) &&
    !FAILED_TEST.test(text) &&
    errors.every((line) => /##\[error\]Process completed with exit code \d+\.\s*$/.test(line))
  );
}

/** The CI infrastructure, not the job, ended a failing job (T14693). */
export type InfraFailureCause = 'runner-lost' | 'job-timeout' | 'runner-shutdown';

/** Why a failing job tested nothing of the change (T14049, T14074, T14693). */
export type UntestedFailureCause = 'runner-cancel' | 'worker-crash' | InfraFailureCause;

/**
 * Why a failing job's log shows no failed test, or `null` when it may have
 * failed on the change: a runner cancellation ({@link isRunnerCancelOnlyLog})
 * or a worker crash ({@link isWorkerCrashOnlyLog}).
 *
 * @param log - The job's plain-text log.
 * @returns The cause, or `null`.
 * @task T14074
 */
export function untestedFailureCause(log: string): UntestedFailureCause | null {
  if (isRunnerCancelOnlyLog(log)) return 'runner-cancel';
  if (isWorkerCrashOnlyLog(log)) return 'worker-crash';
  return null;
}

/** How a passed-over run names each {@link UntestedFailureCause} (T14176). */
const UNTESTED_CAUSE_TEXT: Record<UntestedFailureCause, string> = {
  'runner-cancel': 'the runner was cancelled',
  'worker-crash': 'a test worker crashed',
  'runner-lost': 'the runner lost communication with GitHub',
  'job-timeout': 'the job exceeded its maximum execution time',
  'runner-shutdown': 'the runner shut down',
};

/** GitHub's own annotations for a job the infrastructure ended (T14693). */
const INFRA_ANNOTATIONS: ReadonlyArray<readonly [InfraFailureCause, RegExp]> = [
  ['runner-lost', /^The (?:self-)?hosted runner\b.*\blost communication with the server\b/],
  ['job-timeout', /^The job\b.*\bhas exceeded the maximum execution time of\b/],
  ['runner-shutdown', /^The runner has received a shutdown signal\b/],
];

/** The {@link UntestedFailureCause}s the CI infrastructure produced (T14693). */
const INFRA_CAUSES: ReadonlySet<UntestedFailureCause> = new Set<UntestedFailureCause>([
  'runner-lost',
  'job-timeout',
  'runner-shutdown',
]);

/**
 * The names of the jobs the CI infrastructure ended (T14693): a stand-in must
 * have run each of them to success itself.
 *
 * @param untested - The merge commit's untested job failures.
 * @returns Their job names, deduplicated.
 * @task T14693
 */
export function infraClearedJobs(untested: readonly UntestedJobFailure[] | undefined): string[] {
  return [...new Set((untested ?? []).filter((j) => INFRA_CAUSES.has(j.cause)).map((j) => j.name))];
}

/** The cancellation GitHub annotates beside an infrastructure stop (T14693). */
const GITHUB_CANCEL_ANNOTATION = /^The operation was canceled\.\s*$/;

/**
 * Why the CI infrastructure, not the change, failed a job (T14693), or `null`
 * when the job may have failed on the change. Every failure-level annotation
 * must be GitHub's own: a lost runner, a job past its maximum execution time,
 * or a runner shutdown (the cancellation notice beside one is allowed), and
 * at least one must name the cause. A `timed_out` conclusion names a timeout
 * by itself. A readable log must name no failed test; a timeout needs a
 * readable log, since only its log shows that no test failed before the
 * limit. A lost or shut-down runner usually uploads no log, and decided
 * nothing, as a cancelled run did not.
 *
 * @param input - The job's conclusion, failure-level annotation messages (null: unreadable) and log (null: none).
 * @returns The infrastructure cause, or `null`.
 * @task T14693
 */
export function infraFailureCause(input: {
  conclusion: string | null;
  annotations: readonly string[] | null;
  log: string | null;
}): InfraFailureCause | null {
  const notes = (input.annotations ?? []).map((n) => n.trim());
  let cause: InfraFailureCause | null = null;
  for (const note of notes) {
    const found = INFRA_ANNOTATIONS.find(([, re]) => re.test(note))?.[0];
    if (found) cause ??= found;
    else if (!GITHUB_CANCEL_ANNOTATION.test(note)) return null;
  }
  if (cause === null && input.conclusion === 'timed_out') cause = 'job-timeout';
  if (cause === null) return null;
  if (input.log === null) return cause === 'job-timeout' ? null : cause;
  return noTestFailedLog(input.log) ? cause : null;
}

/** One failing job that tested nothing of the change, and why (T14074). */
export interface UntestedJobFailure {
  name: string;
  mergeRunId: number;
  cause: UntestedFailureCause;
}

/** A later default-branch run the stand-in search looked past, and why (T14086). */
export interface PassedOverRun {
  /** The later commit. */
  sha: string;
  /** Its failing jobs. */
  jobs: string[];
  /** Why they decided nothing. */
  reason: string;
}

/** Result of {@link untestedJobFailures}. */
export interface UntestedJobFailures {
  /** The failing jobs whose log shows no failed test, with the cause. */
  jobs: UntestedJobFailure[];
  /** Their run ids. */
  ids: ReadonlySet<number>;
  /** Every failing job of a pinned workflow is one (and at least one failed). */
  all: boolean;
}

/**
 * The failing jobs of a pinned workflow on `sha` (the required aggregate and
 * workflow runs excluded) that failed without a failed test: a runner
 * cancellation (T14049) or a worker crash (T14074), by
 * {@link untestedFailureCause}, or the CI infrastructure ending it (T14693),
 * by {@link infraFailureCause} from its annotations. A pending job, or one
 * neither its log nor its annotations clear, is never one, so `all` is then
 * false.
 *
 * @param checks - Checks fetched for `sha`.
 * @param sha - The commit judged.
 * @param required - Required check names.
 * @param pins - Required-name to app/workflow pin.
 * @param fetchJobLog - Plain-text log of one job.
 * @param cwd - Repository work tree for `gh`.
 * @param fetchJobAnnotations - Failure-level annotations of one job (T14693); omitted, none are read.
 * @returns Those jobs, and whether they are every failure.
 * @task T14049
 * @task T14074
 * @task T14693
 */
export async function untestedJobFailures(
  checks: readonly CommitCheck[],
  sha: string,
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
  fetchJobLog: NonNullable<ResolveCiEvidenceOptions['fetchJobLog']>,
  cwd: string,
  fetchJobAnnotations?: ResolveCiEvidenceOptions['fetchJobAnnotations'],
): Promise<UntestedJobFailures> {
  const jobs: UntestedJobFailure[] = [];
  let all = true;
  for (const c of latestRuns(checks, sha, pinnedScope(required, pins))) {
    if (c.source === 'workflow-run' || required.includes(c.name)) continue;
    if (c.status !== 'completed') {
      all = false;
      continue;
    }
    if (HARMLESS_CONCLUSIONS.has(c.conclusion ?? '')) continue;
    const failed = c.conclusion === 'failure' || c.conclusion === 'timed_out';
    const log = failed ? await fetchJobLog(c.id, cwd) : null;
    let cause: UntestedFailureCause | null = log === null ? null : untestedFailureCause(log);
    if (cause === null && failed && fetchJobAnnotations) {
      // T14693: a lost runner or a timeout is recorded in annotations, often with no log.
      const annotations = await fetchJobAnnotations(c.id, cwd);
      if (annotations !== null) {
        cause = infraFailureCause({ conclusion: c.conclusion ?? null, annotations, log });
      }
    }
    if (cause) jobs.push({ name: c.name, mergeRunId: c.id, cause });
    else all = false;
  }
  return { jobs, ids: new Set(jobs.map((j) => j.mergeRunId)), all: all && jobs.length > 0 };
}

/**
 * Whether a job log shows a failure in a setup step before any test ran
 * (T13809): its first `##[error]` sits in a remote action step
 * (`Run owner/action@ref`, e.g. `actions/download-artifact@v4` finding no
 * artifact), never in a `run:` script, and the log has no vitest output at
 * all. A gate script or test failure runs in a `run:` step and never matches.
 *
 * @param log - The job's plain-text log (ANSI colour codes allowed).
 * @returns Whether the job failed in an action step before any test ran.
 * @task T13809
 */
export function isSetupStepFailureLog(log: string): boolean {
  const text = log.replace(/\u001b\[[0-9;]*m/g, '');
  if (text.split('\n').some((l) => /\bRUN\s+v\d|\bTest Files\s{2,}\d|\bFAIL\s{2,}/.test(l)))
    return false;
  const step = failedStepOf(text);
  return step !== null && /^[\w.-]+\/[\w./-]+@\S+$/.test(step);
}

/**
 * The step a job failed in (T14252): the `Run …` header of the group the
 * log's first `##[error]` line belongs to, trimmed; `null` when the log names
 * no error or no step. Two runs that fail in the same step failed the same way
 * even when no test ran (a gate script, a bundle budget).
 *
 * @param log - The job's plain-text log (ANSI colour codes allowed).
 * @returns The step's command line, or `null`.
 * @task T14252
 */
export function failedStepOf(log: string): string | null {
  const lines = log.replace(/\u001b\[[0-9;]*m/g, '').split('\n');
  const error = lines.findIndex((l) => l.includes('##[error]'));
  for (let i = error - 1; i >= 0; i--) {
    const step = /##\[group\]Run (.*)$/.exec(lines[i] ?? '');
    if (step) return (step[1] ?? '').trim();
  }
  return null;
}

/** The marker the CI test step prints before it re-runs the files that failed (T13145). */
const RERUN_MARKER = /Re-running \d+ file\(s\) with failing tests/;

/**
 * The test files that failed a job and decided it (T14252), as
 * `<project>:<file>` from vitest's `FAIL  <project> <file>` lines. When the
 * job re-ran its failing files once (T13145), only the files that failed
 * again count; a first-run failure the re-run cleared never blocked the job.
 *
 * @param log - The job's plain-text log (ANSI colour codes allowed).
 * @returns The blocking test identities, sorted.
 * @task T14252
 */
export function blockingTestIds(log: string): string[] {
  const text = log.replace(/\u001b\[[0-9;]*m/g, '');
  const rerun = RERUN_MARKER.exec(text);
  const decided = rerun ? text.slice(rerun.index) : text;
  const ids = new Set<string>();
  for (const m of decided.matchAll(/\bFAIL\s{2,}(\S+)\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\b/g)) {
    ids.add(`${m[1]}:${m[2]}`);
  }
  return [...ids].sort();
}

/** One test that failed a merge-commit job (T14696). */
export interface FailingTest {
  /** The failing job's name. */
  job: string;
  /** The failing job's check-run id on the merge commit. */
  mergeRunId: number;
  /** The vitest project label printed before the file, when the run has projects. */
  project?: string;
  /** The test file as vitest printed it (relative to its project root). */
  file: string;
  /** The test's title: its describe chain and name, joined by ` > `. */
  title: string;
}

/** A failing test that a later merged, reviewer-verified PR proved flaky and fixed (T14696). */
export interface FlakeFix extends FailingTest {
  /** The PR that names the test and fixed it. */
  proofPr: number;
  /** That PR's task whose criteria carry met verdicts on the PR's head. */
  proofTask: string;
  /** The PR's merge commit on the default branch. */
  proofMergeSha: string;
}

/** A PR merged into the default branch after the merge commit (T14696). */
export interface LaterMergedPr {
  /** PR number. */
  number: number;
  /** The first-parent commit it merged as. */
  mergeCommitSha: string;
  /** Its final head, which reviewer verdicts are bound to. */
  headSha: string;
  /** PR title. */
  title: string;
  /** PR body, with its `Closes:` / `Refs:` lines. */
  body: string;
  /** Repository paths the PR changed. */
  files: string[];
}

/** I/O for the flake-fix proof (T14696); see {@link proveFlakeFixes}. */
export interface FlakeFixProofDeps {
  /** The PRs merged as these default-branch commits, oldest first; null when they cannot be read. */
  listMergedPrsAt: (shas: readonly string[], cwd: string) => Promise<LaterMergedPr[] | null>;
  /**
   * The task's own description and criteria, and the reasons of its met
   * verdicts, as one text when every criterion `acs` names carries a met
   * non-author verdict on `pr.headSha`; null when it does not (or the task
   * is unknown). Never the PR's title or body, which anyone can write.
   */
  verdictBackedTask: (
    taskId: string,
    pr: LaterMergedPr,
    acs: readonly string[],
  ) => Promise<string | null>;
}

/** Result of {@link proveFlakeFixes}. */
export type FlakeFixResult = { ok: true; fixes: FlakeFix[] } | { ok: false; reason: string };

/** `[<project>] <file> > <title>`, for a reason. */
const describeTest = (t: FailingTest): string =>
  `${t.project ? `${t.project} ` : ''}${t.file} > ${t.title}`;

/**
 * A log without GitHub's echo of its error annotations (T14696): each
 * `##[error]` line and the untimestamped lines it continues on. The echo
 * re-prints a failure's stack (` ❯ file:line`) after vitest's summary, where
 * it would read as test output ({@link runSummary}).
 */
function withoutAnnotationEcho(text: string): string {
  let echo = false;
  return text
    .split('\n')
    .filter((line) => {
      if (line.includes('##[error]')) echo = true;
      else if (/^\d{4}-\d\d-\d\dT\S+Z/.test(line)) echo = false;
      return !echo;
    })
    .join('\n');
}

/**
 * The tests that failed a job and decided it (T14696), from its log: vitest's
 * `FAIL  [<project>] <file> > <title>` lines after its re-run marker when it
 * re-ran (T13145). Null unless the log is a clean test failure: the run's own
 * summary block ({@link runSummary}) shows failed tests, no error escaped a
 * test, no worker died, and the named tests and files match its counts.
 *
 * @param log - The job's plain-text log (ANSI colour codes allowed).
 * @returns The failing tests, or null.
 * @task T14696
 */
export function failingTestsInLog(
  log: string,
): Array<{ project?: string; file: string; title: string }> | null {
  const text = withoutAnnotationEcho(log.replace(/\u001b\[[0-9;]*m/g, ''));
  if (/Unhandled (Errors?|Rejection)|\bErrors\s{2,}\d/.test(text) || RUN_DIED.test(text))
    return null;
  const summary = runSummary(text);
  if (summary === null || summary.failedTests === 0) return null;
  const rerun = RERUN_MARKER.exec(text);
  const decided = rerun ? text.slice(rerun.index) : text;
  const failing = new Map<string, { project?: string; file: string; title: string }>();
  for (const m of decided.matchAll(
    /\bFAIL\s{2,}(?:(\S+)\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?) > (.+)$/gm,
  )) {
    // The same relative path can sit in two vitest projects: the project is part of the key.
    const entry = {
      ...(m[1] ? { project: m[1] } : {}),
      file: m[2] ?? '',
      title: (m[3] ?? '').replace(/\s+/g, ' ').trim(),
    };
    failing.set(`${entry.project ?? ''}\u0000${entry.file}\u0000${entry.title}`, entry);
  }
  if (failing.size !== summary.failedTests) return null;
  const files = new Set([...failing.values()].map((f) => `${f.project ?? ''}\u0000${f.file}`));
  if (files.size !== summary.failedFiles) return null;
  return [...failing.values()];
}

/**
 * Every test that failed the merge commit's run (T14696): each failing job of
 * a pinned workflow (the required aggregate and workflow runs follow the jobs
 * they need) must have failed on named tests alone ({@link failingTestsInLog}).
 * A pending, cancelled or timed-out job, an unreadable log, or a failure that
 * is not a clean test failure refuses.
 *
 * @param checks - Checks fetched for `sha`.
 * @param sha - The merge commit.
 * @param required - Required check names.
 * @param pins - Required-name to app/workflow pin.
 * @param fetchJobLog - Plain-text log of one job.
 * @param cwd - Repository work tree for `gh`.
 * @returns The failing tests, or why the run failed otherwise.
 * @task T14696
 */
export async function failingTestsOn(
  checks: readonly CommitCheck[],
  sha: string,
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
  fetchJobLog: NonNullable<ResolveCiEvidenceOptions['fetchJobLog']>,
  cwd: string,
): Promise<{ ok: true; tests: FailingTest[] } | { ok: false; reason: string }> {
  const tests: FailingTest[] = [];
  for (const c of latestRuns(checks, sha, pinnedScope(required, pins))) {
    if (c.source === 'workflow-run' || required.includes(c.name)) continue;
    if (c.status !== 'completed') return { ok: false, reason: `${c.name}: pending` };
    if (c.conclusion === 'success' || c.conclusion === 'skipped') continue;
    const log = c.conclusion === 'failure' ? await fetchJobLog(c.id, cwd) : null;
    const failed = log === null ? null : failingTestsInLog(log);
    if (failed === null)
      return { ok: false, reason: `${c.name}: ${c.conclusion} without a clean test failure` };
    tests.push(...failed.map((t) => ({ job: c.name, mergeRunId: c.id, ...t })));
  }
  return tests.length > 0
    ? { ok: true, tests }
    : { ok: false, reason: `no test failed on ${sha.slice(0, 12)}` };
}

/** Whitespace and ` > ` separators normalised, for matching a test's title in prose. */
const normChain = (text: string): string =>
  text
    .replace(/\s*>\s*/g, ' > ')
    .replace(/\s+/g, ' ')
    .trim();

/** Whether `text` names the test: its file path and its full describe chain and name (T14696). */
function namesTest(text: string, test: FailingTest): boolean {
  const flat = normChain(text);
  return flat.includes(test.file) && flat.includes(normChain(test.title));
}

/** Whether the PR changed the test file itself (T14696). */
function changedTestFile(pr: LaterMergedPr, test: FailingTest): boolean {
  return pr.files.some((path) => path === test.file || path.endsWith(`/${test.file}`));
}

/**
 * Prove every failing test flaky and fixed by a later merged PR (T14696,
 * owner decision 2026-11-29): a PR merged into the default branch after the
 * merge commit that changed the test file itself, one of whose `Closes:` /
 * `Refs:` tasks carries met non-author verdicts for every criterion the line
 * names on the PR's head, and whose own description, criteria or met verdict
 * reasons name the test by file and full describe chain. The PR's title and
 * body never count: an unrelated PR could mention a flake it did not fix. A
 * test no such PR proves refuses.
 * The stand-in must then include each proving PR and pass the same test files
 * (checked by {@link findGreenDescendant}).
 *
 * @param failing - The merge commit's failing tests ({@link failingTestsOn}).
 * @param laterShas - First-parent default-branch commits after the merge, oldest first.
 * @param deps - Merged-PR and verdict lookups.
 * @param cwd - Repository work tree for `gh`.
 * @returns A proving PR per failing test, or the tests left unproven.
 * @task T14696
 */
export async function proveFlakeFixes(
  failing: readonly FailingTest[],
  laterShas: readonly string[],
  deps: FlakeFixProofDeps,
  cwd: string,
): Promise<FlakeFixResult> {
  const prs = laterShas.length > 0 ? await deps.listMergedPrsAt(laterShas, cwd) : [];
  if (prs === null) return { ok: false, reason: 'the PRs merged after it could not be read' };
  const { parseMergeDirectives } = await import('../tasks/merge-close.js');
  const open = [...failing];
  const fixes: FlakeFix[] = [];
  for (const pr of prs) {
    for (const line of parseMergeDirectives(pr.body).directives) {
      if (open.length === 0) break;
      const touched = open.filter((t) => changedTestFile(pr, t));
      if (touched.length === 0) continue;
      const taskText = await deps.verdictBackedTask(line.taskId, pr, line.acs);
      if (taskText === null) continue;
      for (const test of touched.filter((t) => namesTest(taskText, t))) {
        fixes.push({
          ...test,
          proofPr: pr.number,
          proofTask: line.taskId,
          proofMergeSha: pr.mergeCommitSha,
        });
        open.splice(open.indexOf(test), 1);
      }
    }
  }
  return open.length === 0
    ? { ok: true, fixes }
    : {
        ok: false,
        reason:
          `no later merged PR changed ${open.map(describeTest).join(', ')} with a task that names ` +
          'the test and has met reviewer verdicts, so it is not shown flaky and fixed',
      };
}

/**
 * Why a stand-in does not show each flake fixed (T14696), or null when it
 * does: the stand-in's latest run of the job that failed must have succeeded
 * and its log must show the test file passing.
 */
async function flakeFixNotShown(
  checks: readonly CommitCheck[],
  sha: string,
  fixes: readonly FlakeFix[],
  scope: PinnedScope,
  fetchJobLog: NonNullable<ResolveCiEvidenceOptions['fetchJobLog']>,
  cwd: string,
): Promise<string | null> {
  const runs = latestRuns(checks, sha, scope);
  for (const fix of fixes) {
    const run = runs.find((c) => c.name === fix.job && c.source === 'check-run');
    const log = run?.conclusion === 'success' ? await fetchJobLog(run.id, cwd) : null;
    const esc = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Keyed on the project too: the same relative path in another project is another file.
    const project = fix.project ? `${esc(fix.project)}\\s+` : '';
    const passed =
      log !== null &&
      new RegExp(`✓\\s+${project}${esc(fix.file)}\\s`).test(log.replace(/\u001b\[[0-9;]*m/g, ''));
    if (!passed)
      return (
        `${describeTest(fix).split(' > ')[0]} did not pass in ${fix.job} on ${sha.slice(0, 12)}, ` +
        `so it does not show the flake PR #${fix.proofPr} fixed as fixed`
      );
  }
  return null;
}

/** Pages of a PR's changed files read (100 each; GitHub lists at most 3000). */
const PR_FILES_MAX_PAGES = 30;

/**
 * The default {@link FlakeFixProofDeps} (T14696): merged PRs and their changed
 * files via `gh api` (`commits/<sha>/pulls`, `pulls/<n>/files`), verdicts and
 * task text from the store at `storeRoot`.
 *
 * @param storeRoot - Project root holding the task store.
 * @param gh - One read-only `gh api` GET, null on failure; defaults to `gh api`.
 * @param opts - `readOnly`: a carried verdict is read without writing its audit row (T14908);
 *   `review`: the GitHub and git access the carry uses (tests inject one).
 * @returns The lookups.
 * @task T14696
 */
export function defaultFlakeFixProof(
  storeRoot: string,
  gh: (path: string, cwd: string) => unknown = ghApi,
  opts: { readOnly?: boolean; review?: ReviewDeps } = {},
): FlakeFixProofDeps {
  /** Every changed path of a PR, or null when a page cannot be read. */
  const changedFiles = (prNumber: number, cwd: string): string[] | null => {
    const files: string[] = [];
    for (let page = 1; page <= PR_FILES_MAX_PAGES; page++) {
      const rows = gh(
        `repos/{owner}/{repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
        cwd,
      );
      if (!Array.isArray(rows)) return null;
      for (const row of rows as Array<Record<string, unknown>>)
        if (typeof row.filename === 'string') files.push(row.filename);
      if (rows.length < 100) return files;
    }
    return files;
  };
  return {
    async listMergedPrsAt(shas, cwd) {
      const prs: LaterMergedPr[] = [];
      for (const sha of shas) {
        // T14966: an empty or partial sha is no PR's merge commit; never send it to gh.
        if (!/^[0-9a-f]{40}$/.test(sha)) continue;
        const pulls = gh(`repos/{owner}/{repo}/commits/${sha}/pulls`, cwd);
        if (!Array.isArray(pulls)) return null;
        for (const p of pulls as Array<Record<string, unknown>>) {
          const head = p.head as { sha?: unknown } | undefined;
          if (p.merge_commit_sha !== sha || typeof p.merged_at !== 'string') continue;
          if (typeof p.number !== 'number' || typeof head?.sha !== 'string') continue;
          const files = changedFiles(p.number, cwd);
          if (files === null) return null;
          prs.push({
            number: p.number,
            mergeCommitSha: sha,
            headSha: head.sha,
            title: typeof p.title === 'string' ? p.title : '',
            body: typeof p.body === 'string' ? p.body : '',
            files,
          });
        }
      }
      return prs;
    },
    async verdictBackedTask(taskId, pr, acs) {
      const { unverifiedCriteria } = await import('../tasks/merge-close.js');
      const { currentAcTexts, defaultReviewDeps, reviewVerdictsCarriedTo } = await import(
        '../tasks/review-verdict.js'
      );
      const { getTaskAccessor } = await import('../store/data-accessor.js');
      const task = await (await getTaskAccessor(storeRoot)).loadSingleTask(taskId);
      if (!task) return null;
      // T14908: a verdict on an older head counts when the PR's net diff is unchanged; a
      // read-only validation writes no audit row for the carry.
      const verdicts = await reviewVerdictsCarriedTo(
        storeRoot,
        taskId,
        pr.number,
        pr.headSha,
        opts.review ?? defaultReviewDeps,
        { record: opts.readOnly !== true },
      );
      const gaps = await unverifiedCriteria(
        verdicts,
        acs,
        pr.headSha,
        await currentAcTexts(storeRoot, taskId),
      );
      if (gaps.length > 0) return null;
      const criteria = (task.acceptance ?? []).map((ac) =>
        typeof ac === 'string' ? ac : ac.description,
      );
      const reasons = verdicts
        .filter((v) => v.verdict === 'met' && v.headSha === pr.headSha && acs.includes(v.ac))
        .map((v) => v.reason);
      return [task.description ?? '', ...criteria, ...reasons].join('\n');
    },
  };
}

/**
 * Whether a later commit's CI failed before any test ran (T13809): every
 * failing job's log is readable and failed in a setup action step
 * ({@link isSetupStepFailureLog}), as when each unit-test shard finds no build
 * artifact. Such a run tested nothing, so it decides nothing.
 *
 * @param checks - Checks fetched for `sha`.
 * @param sha - The later commit.
 * @param required - Required check names.
 * @param pins - Required-name to app/workflow pin.
 * @param fetchJobLog - Plain-text log of one job.
 * @param cwd - Repository work tree for `gh`.
 * @returns Whether every failing job failed before running a test.
 * @task T13809
 */
export async function failedBeforeAnyTest(
  checks: readonly CommitCheck[],
  sha: string,
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
  fetchJobLog: NonNullable<ResolveCiEvidenceOptions['fetchJobLog']>,
  cwd: string,
): Promise<boolean> {
  const failed = await everyFailedJobLog(
    checks,
    sha,
    required,
    pins,
    fetchJobLog,
    cwd,
    isSetupStepFailureLog,
  );
  return failed !== null && failed > 0;
}

/** Inputs of {@link findGreenDescendant}. */
export interface FindGreenDescendantInput {
  /** Required check names. */
  required: readonly string[];
  /** Explicit PR-head checks; push-only names do not need PR runs (T14602). */
  prRequired?: readonly string[];
  /** Checks already fetched for the merge commit (and a tree-equivalent PR head). */
  checks: readonly CommitCheck[];
  /** The merge commit. */
  mergeCommitSha: string;
  /** Tree-equivalent PR head, when one was proven. */
  treeEquivalentSha?: string;
  /** Required-name → app/workflow pin. */
  pins: Record<string, RequiredCheckPinSpec>;
  /** The PR's changed paths; no commit in the descendant range may touch them. */
  changedPaths: readonly string[];
  /**
   * The PR's final head (`headRefOid`). Its latest `pull_request` runs must be
   * green for every superseded unscoped check and every `prRequired` check:
   * a later main run never vouches for a PR that was not itself green.
   */
  prHeadSha?: string;
  /**
   * The PR edited a pinned workflow, so its own `pull_request` runs prove
   * nothing (they ran the PR's edited workflow) and are not consulted: only
   * default-branch `push` runs attest it (T13174).
   */
  mainOnly?: boolean;
  /** Default-branch ref (`origin/main`). */
  ref: string;
  /** Repository work tree. */
  cwd: string;
  /** Checks for one SHA. */
  fetchChecks: NonNullable<ResolveCiEvidenceOptions['fetchChecks']>;
  /** Later first-parent commits of `ref`, oldest first, bounded. */
  listDescendants: NonNullable<ResolveCiEvidenceOptions['listDescendants']>;
  /** First-parent commits in a range touching paths. */
  touchingCommits: NonNullable<ResolveCiEvidenceOptions['touchingCommits']>;
  /** First PR hunk missing at a later commit (T14119). */
  missingPrHunk: NonNullable<ResolveCiEvidenceOptions['missingPrHunk']>;
  /** Ancestry test. */
  isAncestor: NonNullable<ResolveCiEvidenceOptions['isAncestor']>;
  /** First parent of a commit (T13453: the inherited-failure walk); absent = never inherit. */
  firstParentOf?: NonNullable<ResolveCiEvidenceOptions['firstParentOf']>;
  /** Log of one job (T13809: the quarantine-budget check); absent = never classify. */
  fetchJobLog?: NonNullable<ResolveCiEvidenceOptions['fetchJobLog']>;
  /** Proof that a failing test was a flake a later PR fixed (T14696); absent = never. */
  flakeFixProof?: FlakeFixProofDeps;
  /** Annotations of one job (T14693: a lost runner or timeout); absent = never read. */
  fetchJobAnnotations?: NonNullable<ResolveCiEvidenceOptions['fetchJobAnnotations']>;
  /** When the next default-branch commit after the merge landed (T14026); absent = unknown. */
  nextMainCommitAt?: NonNullable<ResolveCiEvidenceOptions['nextMainCommitAt']>;
  /**
   * Job globs a code task's gates need (T13846), with the workflows they must
   * come from. A candidate whose required checks are green but whose push run
   * never ran these jobs (a change filter skipped them, or the run was
   * cancelled before them) decides nothing and the walk moves on; a job that
   * failed there refuses, and a pending one waits.
   */
  jobs?: ReadonlyArray<{ globs: readonly string[]; scope: JobScope }>;
}

/** The app and workflow files a gate's jobs must come from. */
export interface JobScope {
  app?: string | number;
  workflows: readonly string[];
}

/**
 * The job globs and scope of each gate (T13846), as the job check below the
 * required-check judgement reads them; a gate with no globs or no pinned
 * workflow is left out here and refused there.
 */
function gateJobSpecs(
  gateLists: ReadonlyArray<{ key: 'tests' | 'qa'; list?: readonly string[] }>,
  jobs: CiChecksConfig['jobs'],
  pins: Record<string, RequiredCheckPinSpec>,
): Array<{ globs: readonly string[]; scope: JobScope }> {
  return gateLists.flatMap((g) => {
    const configured = jobs?.[g.key];
    const globs = Array.isArray(configured) ? configured : configured?.push;
    const workflows = (g.list ?? []).flatMap((n) =>
      pins[n]?.workflow ? [pins[n]!.workflow!] : [],
    );
    const app = (g.list ?? []).map((n) => pins[n]?.app).find((a) => a !== undefined);
    if (!globs || globs.length === 0 || workflows.length === 0) return [];
    return [{ globs, scope: { ...(app !== undefined ? { app } : {}), workflows } }];
  });
}

/** Result of {@link findGreenDescendant}. */
export type FindGreenDescendantResult =
  | {
      ok: true;
      /** The stand-in commit. */
      sha: string;
      /** Checks fetched for the stand-in and for the PR head. */
      checks: CommitCheck[];
      /** `<merge>..<sha>`, proven to leave the PR's files and CI definitions untouched. */
      range: string;
      /**
       * The PR head whose `pull_request` runs were green for every superseded
       * check; absent in `mainOnly` mode, where PR runs are not consulted.
       */
      prHeadSha?: string;
      /** The merge commit's inherited failures, when it FAILED rather than being superseded (T13453). */
      inherited?: InheritedFailure[];
      /** The merge commit's jobs that failed on the flaky-quarantine budget alone (T13809). */
      nonTest?: Array<{ name: string; mergeRunId: number }>;
      /** The merge commit's failures tested nothing: runner cancellations or worker crashes (T14049, T14074). */
      untested?: UntestedJobFailure[];
      /** The merge commit's failing tests a later merged PR proved flaky and fixed (T14696). */
      flakeFixed?: FlakeFix[];
      /** Later runs the search looked past, and why (T14086). */
      passedOver?: PassedOverRun[];
      /**
       * What was proven before the walk (T14434), for the caller whose
       * re-judgement with this stand-in still fails (a required check that
       * never ran on the merge commit): the current-head stand-in may be tried.
       * Absent for a flake fix (T14696), which only a stand-in that passed the
       * fixed test files closes.
       */
      cleared?: ClearedMerge;
    }
  | {
      ok: false;
      reason: string;
      /**
       * Set when only the walk refused (T14434): the merge commit's run is not
       * the PR's failure and the PR head's own CI was green, so the
       * current-head stand-in may still be tried.
       */
      cleared?: ClearedMerge;
    };

/**
 * A merge commit whose red or cancelled run is not the PR's, with a green PR
 * head: what {@link findGreenDescendant} proved before it walked (T14434).
 */
export interface ClearedMerge {
  /** The PR head whose `pull_request` runs were green; absent in `mainOnly` mode. */
  prHeadSha?: string;
  /** Checks fetched for that head. */
  headChecks: CommitCheck[];
  /** The merge commit's inherited failures (T13453). */
  inherited?: InheritedFailure[];
  /** The merge commit's quarantine-budget failures (T13809). */
  nonTest?: Array<{ name: string; mergeRunId: number }>;
  /** The merge commit's failures that tested nothing (T14049, T14074). */
  untested?: UntestedJobFailure[];
}

/**
 * CI-definition paths no commit in a descendant range may touch (T12742): the
 * pinned workflow file of every required check, local composite actions, and
 * the whole workflows directory when a required check has no pinned workflow
 * file (its runs could then come from any of them).
 */
function ciDefinitionPaths(
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
): string[] {
  const paths = new Set<string>();
  for (const name of required)
    paths.add(requiredWorkflowFile(pins[name]?.workflow ?? '') ?? '.github/workflows');
  paths.add('.github/actions');
  return [...paths];
}

/**
 * Find a later default-branch commit whose green `push` CI stands in for a
 * merge-commit run that a concurrency group cancelled (T12742).
 *
 * The stand-in's CI tested the DESCENDANT's tree, not the merge tree. It is
 * accepted only when that difference cannot matter to the PR:
 *  - the merge commit must be superseded, not failed ({@link supersededOnMerge}),
 *    unless its failures were inherited from main ({@link inheritedOnMerge}),
 *    were only the flaky-quarantine budget ({@link nonTestFailuresOn}, T13809),
 *    or were tests a later merged PR proved flaky and fixed
 *    ({@link proveFlakeFixes}, T14696): then only a candidate that includes
 *    every proving PR and passed the same test files stands in;
 *  - the PR's own final head (`prHeadSha`) must have a green latest
 *    `pull_request` run for every superseded check — a later fix on main
 *    never rescues a broken PR;
 *  - candidates are the first {@link CI_DESCENDANT_MAX_CANDIDATES} first-parent
 *    commits of `ref` within {@link CI_DESCENDANT_MAX_AGE_SECONDS} of the
 *    merge, each a proven descendant (`git merge-base --is-ancestor`);
 *  - NO commit in `merge..candidate` — merge commits included — may touch the
 *    PR's changed paths or a CI definition ({@link ciDefinitionPaths}): a
 *    later merge could otherwise fix the PR's code or weaken the workflow
 *    that judged it (drop steps or filters, add `continue-on-error`);
 *  - the FIRST candidate with a decisive verdict decides: every superseded
 *    check green on its own `push` runs accepts it, a failure on it (or any
 *    failed job of a pinned workflow) refuses, and a PENDING run refuses with
 *    "wait for <sha>" — a later green run is never shopped for past one that
 *    is red or may still go red. Only cancelled, skipped and missing
 *    (never-started) runs, a run red only for the flaky-quarantine budget
 *    (T13809), and a run whose every failing job tested nothing — its runner
 *    was cancelled or a test worker crashed, no test failed (T14176) — move
 *    on to the next candidate.
 *
 * @param input - Merge-commit checks, pins, changed paths, PR head and injected I/O.
 * @returns The stand-in SHA, its checks and proven range, or the refusal reason.
 * @task T12742
 */
export async function findGreenDescendant(
  input: FindGreenDescendantInput,
): Promise<FindGreenDescendantResult> {
  const { required, mergeCommitSha: merge, pins, cwd } = input;
  let superseded: { ok: true; names: string[] } | { ok: false; reason: string } = supersededOnMerge(
    required,
    input.checks,
    merge,
    {
      ...(input.treeEquivalentSha ? { treeEquivalentSha: input.treeEquivalentSha } : {}),
      pins,
    },
  );
  let inherited: InheritedFailure[] | undefined;
  let nonTest: Array<{ name: string; mergeRunId: number }> | undefined;
  let untested: UntestedJobFailure[] | undefined;
  let untestedIds: ReadonlySet<number> = new Set();
  const unproven = (): string[] =>
    required.filter(
      (name) =>
        !judgeOnSha(
          input.checks.filter((c) => c.name === name && pinMatches(c, pins[name])),
          merge,
        ).ok,
    );
  if (!superseded.ok && input.fetchJobLog) {
    // T14049, T14074: a job that failed with no failed test (a runner
    // cancellation, or a vitest worker crash) decided nothing, though GitHub
    // reports it and the aggregate as `failure`: it is superseded, as a
    // cancelled run is. A job with any failed test never is.
    const found = await untestedJobFailures(
      input.checks,
      merge,
      required,
      pins,
      input.fetchJobLog,
      cwd,
      input.fetchJobAnnotations,
    );
    untestedIds = found.ids;
    if (found.all) {
      untested = found.jobs;
      superseded = { ok: true, names: unproven() };
    }
  }
  if (!superseded.ok && input.fetchJobLog) {
    // T13809: a merge-commit run red only because main's flaky quarantine was
    // over budget (every test passed) failed no test of the PR's.
    const result = await nonTestFailuresOn(
      input.checks,
      merge,
      required,
      pins,
      input.fetchJobLog,
      cwd,
    );
    if (result.ok) {
      nonTest = result.jobs;
      superseded = { ok: true, names: unproven() };
    }
  }
  if (!superseded.ok && input.firstParentOf) {
    // T13453: a real failure may still be main's, inherited by a PR that
    // merged into a red main. Walk the first-parent ancestors for each
    // failing job's nearest decided verdict.
    const ancestors: Array<{ sha: string; checks: CommitCheck[] }> = [];
    let at: string | null = merge;
    for (let n = 0; n < CI_INHERITED_MAX_ANCESTORS; n++) {
      at = at ? input.firstParentOf(at, cwd) : null;
      if (!at) break;
      const fetched = await input.fetchChecks(at, cwd);
      if (!fetched.ok) break;
      ancestors.push({ sha: at, checks: fetched.checks });
    }
    const result = inheritedOnMerge(
      required,
      input.checks,
      merge,
      ancestors,
      pins,
      input.nextMainCommitAt?.(merge, input.ref, cwd) ?? null,
      untestedIds,
    );
    if (result.ok) {
      superseded = { ok: true, names: result.names };
      inherited = result.inherited;
    } else {
      superseded = {
        ok: false,
        reason: `${superseded.reason}; not inherited from main: ${result.reason}`,
      };
    }
  }
  let flakeFixed: FlakeFix[] | undefined;
  if (!superseded.ok && input.fetchJobLog && input.flakeFixProof) {
    // T14696: every failing test may be a flake that a later merged PR,
    // verified by a non-author reviewer, named and fixed.
    const failing = await failingTestsOn(
      input.checks,
      merge,
      required,
      pins,
      input.fetchJobLog,
      cwd,
    );
    if (failing.ok) {
      const later = (input.listDescendants(merge, input.ref, cwd) ?? []).filter(
        (sha) => sha !== merge && input.isAncestor(merge, sha, cwd),
      );
      const proved = await proveFlakeFixes(failing.tests, later, input.flakeFixProof, cwd);
      if (proved.ok) {
        flakeFixed = proved.fixes;
        superseded = { ok: true, names: unproven() };
      } else {
        superseded = {
          ok: false,
          reason: `${superseded.reason}; not a proven flake: ${proved.reason}`,
        };
      }
    }
  }
  if (!superseded.ok) return superseded;
  const supersededNames = superseded.names;
  if (input.changedPaths.length === 0) {
    return { ok: false, reason: 'the PR has no known changed paths to follow onto a later commit' };
  }
  const head = input.mainOnly ? undefined : input.prHeadSha;
  let headChecks: CommitCheck[] = [];
  if (!input.mainOnly) {
    if (!head || !/^[0-9a-f]{40}$/.test(head)) {
      return {
        ok: false,
        reason: "the PR's final head is unknown, so its own pull_request CI cannot be shown green",
      };
    }
    const onHead = await input.fetchChecks(head, cwd);
    if (!onHead.ok) return { ok: false, reason: onHead.reason };
    headChecks = onHead.checks;
  }
  const headRequired =
    input.prRequired === undefined
      ? supersededNames
      : [...input.prRequired, ...supersededNames.filter((name) => pins[name]?.event === undefined)];
  const redHead = head ? notGreenOnPrHead(headRequired, headChecks, head, pins) : null;
  if (redHead !== null) {
    return {
      ok: false,
      reason: `${redHead} — a later main run never stands in for a PR whose own CI was not green`,
    };
  }
  // T14434: from here only the walk can refuse; what was proven above lets the
  // caller try the current-head stand-in.
  const cleared: ClearedMerge = {
    ...(head ? { prHeadSha: head } : {}),
    headChecks,
    ...(inherited ? { inherited } : {}),
    ...(nonTest ? { nonTest } : {}),
    ...(untested ? { untested } : {}),
  };
  // T14696: a flake fix closes only through a stand-in that passed the fixed files.
  const refuse = (reason: string): FindGreenDescendantResult =>
    flakeFixed ? { ok: false, reason } : { ok: false, reason, cleared };
  const candidates = input.listDescendants(merge, input.ref, cwd);
  if (candidates === null) {
    return refuse(`cannot list commits on ${input.ref} after ${merge.slice(0, 12)}`);
  }
  const scope = pinnedScope(required, pins);
  const ciPaths = ciDefinitionPaths([...required, ...(input.prRequired ?? [])], pins);
  const guarded: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["the PR's files", input.changedPaths],
    [`a CI definition (${ciPaths.join(', ')})`, ciPaths],
  ];
  const passedOver: PassedOverRun[] = [];
  let lastUndecided: string | undefined;
  for (const sha of candidates.slice(0, CI_DESCENDANT_MAX_CANDIDATES)) {
    if (sha === merge || !input.isAncestor(merge, sha, cwd)) continue;
    // T14696: a run before a proving PR merged never tested its fix.
    if (
      flakeFixed?.some(
        (f) => f.proofMergeSha !== sha && !input.isAncestor(f.proofMergeSha, sha, cwd),
      )
    )
      continue;
    const range = `${merge.slice(0, 12)}..${sha.slice(0, 12)}`;
    for (const [what, paths] of guarded) {
      const touching = input.touchingCommits(merge, sha, paths, cwd);
      if (touching === null) return refuse(`cannot read history ${range}`);
      const first = touching[0];
      if (!first) continue;
      const by = `${first.parents > 1 ? 'merge' : 'commit'} ${first.sha.slice(0, 12)}`;
      if (paths !== input.changedPaths) {
        return refuse(
          `${what} changed on ${input.ref} by ${by} in ${range}, so a later run no longer tests what the PR merged`,
        );
      }
      // T14119: later edits elsewhere in the PR's files leave its change
      // standing; the run still tests it while every hunk it added is there.
      const missing = input.missingPrHunk(merge, sha, paths, cwd);
      if (missing !== null) {
        return refuse(
          `the PR's change is no longer intact at ${sha.slice(0, 12)}: ${missing} (the PR's files ` +
            `changed on ${input.ref} from ${by} in ${range}), so a later run no longer tests what ` +
            'the PR merged. Prove testsPassed on a main HEAD with tool:test-affected, or a ' +
            `test-run there covering ${TARGETED_RUN_COVERAGE}`,
        );
      }
    }
    const fetched = await input.fetchChecks(sha, cwd);
    if (!fetched.ok) return refuse(fetched.reason);
    const failedJob = firstRealFailure(fetched.checks, sha, scope);
    if (failedJob && input.fetchJobLog) {
      // T13809: a later run red only for the quarantine budget, cancelled with
      // no test failing, or failed before any test ran decides nothing; look on.
      // Any other failure still refuses: a green run is never shopped for past a real one.
      // T14086: in such a run, a test that only timed out was never retried, so
      // it decided nothing either; an assertion failure still refuses.
      const quarantineOnly = await nonTestFailuresOn(
        fetched.checks,
        sha,
        required,
        pins,
        input.fetchJobLog,
        cwd,
        { unretriedTimeouts: true },
      );
      if (quarantineOnly.ok) {
        passedOver.push({
          sha,
          jobs: quarantineOnly.jobs.map((j) => j.name),
          reason: 'the flaky-quarantine budget stopped the run before its flake rerun',
        });
        continue;
      }
      if (
        await cancelledWithoutTestFailure(
          fetched.checks,
          sha,
          required,
          pins,
          input.fetchJobLog,
          cwd,
        )
      ) {
        continue;
      }
      if (await failedBeforeAnyTest(fetched.checks, sha, required, pins, input.fetchJobLog, cwd)) {
        continue;
      }
      // T14176: a run whose every failing job tested nothing (its runner was
      // cancelled, or a test worker crashed with no test failed) cannot show
      // the PR failing either; look on, recording it. A failed test still refuses.
      const untestedHere = await untestedJobFailures(
        fetched.checks,
        sha,
        required,
        pins,
        input.fetchJobLog,
        cwd,
        input.fetchJobAnnotations,
      );
      if (untestedHere.all) {
        passedOver.push({
          sha,
          jobs: untestedHere.jobs.map((j) => j.name),
          reason: `its failing jobs ran no test to completion (${[
            ...new Set(untestedHere.jobs.map((j) => UNTESTED_CAUSE_TEXT[j.cause])),
          ].join(', ')})`,
        });
        continue;
      }
    }
    if (failedJob) {
      return refuse(
        `${failedJob.name}: ${failedJob.conclusion} on later ${input.ref} commit ${sha.slice(0, 12)}`,
      );
    }
    const verdict = judgeStandIn(
      fetched.checks,
      sha,
      supersededNames,
      pins,
      input.jobs,
      input.ref,
      infraClearedJobs(untested),
    );
    if ('undecided' in verdict) {
      lastUndecided ??= `${sha.slice(0, 12)}: ${verdict.undecided}`;
      continue;
    }
    if (!verdict.ok) return refuse(verdict.reason);
    if (flakeFixed && input.fetchJobLog) {
      const notShown = await flakeFixNotShown(
        fetched.checks,
        sha,
        flakeFixed,
        scope,
        input.fetchJobLog,
        cwd,
      );
      // T14696: a run that skipped the job or the file decides nothing; look on.
      if (notShown !== null) {
        lastUndecided ??= `${sha.slice(0, 12)}: ${notShown}`;
        continue;
      }
    }
    return {
      ok: true,
      sha,
      checks: [...fetched.checks, ...headChecks],
      range: `${merge}..${sha}`,
      ...(head ? { prHeadSha: head } : {}),
      ...(inherited ? { inherited } : {}),
      ...(nonTest ? { nonTest } : {}),
      ...(untested ? { untested } : {}),
      ...(flakeFixed ? { flakeFixed } : { cleared }),
      ...(passedOver.length > 0 ? { passedOver } : {}),
    };
  }
  return refuse(
    `no later ${input.ref} commit (first ${CI_DESCENDANT_MAX_CANDIDATES} within 7 days) has a completed push run of ${supersededNames.join(', ')}` +
      (lastUndecided ? ` that ran the gates' jobs (first one passed over: ${lastUndecided})` : ''),
  );
}

/**
 * The first of `names` whose latest `pull_request` run on the PR head is not
 * green, described; null when every one is (T12742, T14434).
 */
function notGreenOnPrHead(
  names: readonly string[],
  headChecks: readonly CommitCheck[],
  head: string,
  pins: Record<string, RequiredCheckPinSpec>,
): string | null {
  for (const name of names) {
    const pinned = headChecks.filter((c) => c.name === name && pinMatches(c, pins[name]));
    const verdict = judgeOnSha(pinned, head, 'pull_request');
    if (!verdict.ok) {
      return `${name}: ${verdict.verdict === 'missing' ? 'no pull_request run' : verdict.verdict} on PR head ${head.slice(0, 12)}`;
    }
  }
  return null;
}

/**
 * Judge one later default-branch commit's own `push` runs as a stand-in
 * (T12742, T14032): every named check green, and the gates' jobs run and
 * green (T13846). A pending run refuses with "wait"; a failed one refuses —
 * a green run is never shopped for past one that is red or may still go red.
 * Cancelled, skipped and missing (never-started) runs leave it undecided, so
 * the caller looks at the next candidate; the undecided verdict says why, and
 * whether CI's own change filter skipped the gates' jobs (T14177).
 */
function judgeStandIn(
  checks: readonly CommitCheck[],
  sha: string,
  names: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
  jobs: FindGreenDescendantInput['jobs'],
  ref: string,
  rerun: readonly string[] = [],
): { ok: true } | { ok: false; reason: string } | Undecided {
  let neverStarted = false;
  // T14893: every required name and gate job is scanned before an undecided
  // verdict is returned, so a cancelled check listed first never hides a
  // failed or pending one listed later. `unproven` collects what decided
  // nothing; `allSuperseded` stays true only while each of those was
  // cancelled or skipped (never missing or not found).
  const unproven: string[] = [];
  let allSuperseded = true;
  for (const name of names) {
    const pinned = checks.filter((c) => c.name === name && pinMatches(c, pins[name]));
    const verdict = judgeOnSha(pinned, sha, 'push');
    if (verdict.ok) continue;
    if (verdict.verdict.startsWith('pending')) {
      return {
        ok: false,
        reason: `${name}: ${verdict.verdict} on later ${ref} commit ${sha.slice(0, 12)} — wait for ${sha.slice(0, 12)} to finish, then verify again`,
      };
    }
    if (verdict.verdict === 'missing' || SUPERSEDED_VERDICTS.has(verdict.verdict)) {
      unproven.push(
        `${name}: ${verdict.verdict === 'missing' ? 'no push run' : verdict.verdict} on ${sha.slice(0, 12)}`,
      );
      if (!SUPERSEDED_VERDICTS.has(verdict.verdict)) allSuperseded = false;
      if (verdict.verdict === 'missing') neverStarted = true;
      continue;
    }
    return {
      ok: false,
      reason: `${name}: ${verdict.verdict} on later ${ref} commit ${sha.slice(0, 12)}`,
    };
  }
  // T13846: the gates' own jobs must have run on the stand-in too.
  const notRun: string[] = [];
  for (const job of jobs ?? []) {
    const onSha = evaluateJobs(job.globs, checks, sha, job.scope, 'push');
    if (onSha.ok) continue;
    const pending = onSha.reasons.find((r) => r.includes(': pending ('));
    if (pending) {
      return {
        ok: false,
        reason: `${pending} — wait for ${sha.slice(0, 12)} to finish, then verify again`,
      };
    }
    const decisive = onSha.reasons.find((r) => !JOB_NOT_RUN.test(r));
    if (decisive) return { ok: false, reason: `${decisive} (later ${ref} commit)` };
    notRun.push(...onSha.reasons);
    // Only a gate job that was itself cancelled or skipped is superseded; a
    // job not found never ran, so it may still start (T14893).
    if (!onSha.reasons.every((r) => /: (cancelled|skipped) on [0-9a-f]{12}$/.test(r))) {
      allSuperseded = false;
    }
  }
  // T14693: a job the infrastructure ended on the merge commit decided
  // nothing, so the stand-in must have run that same job to success itself; a
  // filter-skipped job there never re-ran what may have hung on the PR.
  const rerunUndecided: string[] = [];
  const scope = pinnedScope(names, pins);
  for (const name of rerun) {
    const runs = latestRuns(checks, sha, scope).filter(
      (c) => c.name === name && c.source !== 'workflow-run' && (c.event ?? 'push') === 'push',
    );
    if (runs.some((c) => c.status !== 'completed')) {
      return {
        ok: false,
        reason: `${name}: pending on later ${ref} commit ${sha.slice(0, 12)} — wait for ${sha.slice(0, 12)} to finish, then verify again`,
      };
    }
    if (runs.length === 0 || !runs.every((c) => c.conclusion === 'success')) {
      const seen = runs.find((c) => c.conclusion !== 'success')?.conclusion ?? 'no push run';
      rerunUndecided.push(
        `${name}, which the infrastructure ended on the merge commit, did not run to success (${seen} on ${sha.slice(0, 12)})`,
      );
      if (seen !== 'cancelled' && seen !== 'skipped') allSuperseded = false;
    }
  }
  if (unproven.length === 0 && rerunUndecided.length === 0 && notRun.length === 0) {
    return { ok: true };
  }
  if (unproven.length > 0 || rerunUndecided.length > 0) {
    const parts = [...unproven, ...rerunUndecided];
    if (notRun.length > 0) parts.push(`the gates' jobs did not run (${notRun.join('; ')})`);
    return {
      undecided: parts.join('; '),
      filterSkipped: false,
      neverRan: neverStarted,
      superseded: allSuperseded,
    };
  }
  return {
    undecided: `its required checks are green but the gates' jobs did not run (${notRun.join('; ')})`,
    // A push run's change filter diffs against the previous head, so a job it
    // skipped is CI's own verdict that this commit changed nothing it tests.
    filterSkipped: notRun.every((r) => r.endsWith(`: skipped on ${sha.slice(0, 12)}`)),
    neverRan: false,
    superseded: allSuperseded,
  };
}

/**
 * Why a stand-in candidate decided nothing (T14177): a required check
 * cancelled, skipped or never started, or the gates' jobs not run.
 */
interface Undecided {
  /** The reason, naming the checks or jobs. */
  undecided: string;
  /**
   * Every required check is green and every missing gate job was SKIPPED (by
   * CI's change filter), never cancelled or absent.
   */
  filterSkipped: boolean;
  /** A required check has no push run yet: it may still start. */
  neverRan: boolean;
  /**
   * T14893: every required check and gate job that decided nothing was
   * cancelled or skipped (a later merge superseded it); none is missing,
   * not found, failed or pending.
   */
  superseded: boolean;
}

/** Inputs of {@link findGreenCurrentHead}. */
export interface FindGreenCurrentHeadInput {
  /** Required check names; every one must be green on the stand-in's push runs. */
  required: readonly string[];
  /** The merge commit. */
  mergeCommitSha: string;
  /** Required-name → app/workflow pin. */
  pins: Record<string, RequiredCheckPinSpec>;
  /** Job globs the gates need, as for {@link findGreenDescendant} (T13846). */
  jobs?: FindGreenDescendantInput['jobs'];
  /** Jobs the infrastructure ended on the merge commit; each must succeed on the stand-in (T14693). */
  rerunJobs?: readonly string[];
  /** Default-branch ref (`origin/main`). */
  ref: string;
  /** Repository work tree. */
  cwd: string;
  /** Checks for one SHA. */
  fetchChecks: NonNullable<ResolveCiEvidenceOptions['fetchChecks']>;
  /** The default branch's current head. */
  defaultBranchHead: NonNullable<ResolveCiEvidenceOptions['defaultBranchHead']>;
  /** Paths that differ between two commits. */
  changedBetween: NonNullable<ResolveCiEvidenceOptions['changedBetween']>;
  /** First parent of a commit. */
  firstParentOf: NonNullable<ResolveCiEvidenceOptions['firstParentOf']>;
  /** Ancestry test. */
  isAncestor: NonNullable<ResolveCiEvidenceOptions['isAncestor']>;
}

/** Result of {@link findGreenCurrentHead}. */
export type FindGreenCurrentHeadResult =
  | {
      ok: true;
      /** The commit whose push CI stands in: HEAD, or one differing from it only in documentation. */
      sha: string;
      /** Checks fetched for it. */
      checks: CommitCheck[];
      /** `<merge>..<sha>`. */
      range: string;
      /** The default branch's head at verify time. */
      head: string;
    }
  | { ok: false; reason: string };

/**
 * Find the green required-CI push run on the default branch's CURRENT head
 * that stands in for a workspace-wide change's merge-commit CI (T14032, owner
 * decision D11192). A workspace-wide change (a lockfile, a root config, a CI
 * definition) only a full run speaks for; when its merge-commit run was red
 * for a reason that is not the change (a secrets job failing on a re-run) and
 * later commits touched its files, {@link findGreenDescendant} refuses, yet a
 * full green CI on today's HEAD tests the merged change as it is now — the
 * same reasoning as the targeted test-run stand-in (T13673), which also
 * allows later edits.
 *
 * Candidates are HEAD, then its first parents while they differ from HEAD only
 * in documentation ({@link isCiDocumentPath}, the T13784 rule: nothing a test
 * reads moved), or while every commit stepped past had green required checks
 * and its gates' jobs skipped by CI's own change filter (T14177: the filter
 * judged its change untested), up to {@link CI_DESCENDANT_MAX_CANDIDATES}. Each must descend
 * from the merge commit. The first decisive verdict decides, as in
 * {@link findGreenDescendant}: every required check green on its own `push`
 * runs (and the gates' jobs run, T13846) accepts; a failed or pending one
 * refuses; cancelled, skipped or missing runs move to the parent.
 *
 * The same run stands in for a scoped change (T14434, owner decision D11241)
 * once the caller has shown the merge commit's failure is not the PR's, the PR
 * head's own CI was green and the PR's hunks are intact at the stand-in.
 *
 * @param input - Required checks, pins, merge commit and injected I/O.
 * @returns The stand-in commit, its checks and the head, or the refusal reason.
 * @task T14032
 */
export async function findGreenCurrentHead(
  input: FindGreenCurrentHeadInput,
): Promise<FindGreenCurrentHeadResult> {
  const { mergeCommitSha: merge, ref, cwd } = input;
  const head = input.defaultBranchHead(ref, cwd);
  if (!head) return { ok: false, reason: `cannot read the current head of ${ref}` };
  if (head === merge) {
    return {
      ok: false,
      reason: `${ref} HEAD ${head.slice(0, 12)} is the merge commit itself, so no later push run exists yet`,
    };
  }
  let sha: string | null = head;
  // T14177: the first commit stepped past whose run decided nothing for a
  // reason other than CI's change filter skipping the gates' jobs.
  let blocking: { sha: string; why: Undecided } | undefined;
  let headWhy: Undecided | undefined;
  for (let n = 0; n < CI_DESCENDANT_MAX_CANDIDATES && sha; n++) {
    const at = sha === head ? `${ref} HEAD ${head.slice(0, 12)}` : `${sha.slice(0, 12)}`;
    if (sha === merge || !input.isAncestor(merge, sha, cwd)) {
      return {
        ok: false,
        reason:
          sha === head
            ? `${at} does not descend from merge commit ${merge.slice(0, 12)} here (git fetch origin, then verify again)`
            : `no push run between merge commit ${merge.slice(0, 12)} and ${ref} HEAD ${head.slice(0, 12)} decided the required checks`,
      };
    }
    if (sha !== head) {
      const moved = input.changedBetween(sha, head, cwd);
      if (moved === null) {
        return { ok: false, reason: `cannot diff ${sha.slice(0, 12)}..${head.slice(0, 12)}` };
      }
      const testInput = moved.find((p) => !isCiDocumentPath(p));
      // Every commit stepped past had its gates' jobs skipped by CI's own
      // change filter, so nothing it changed is a test input (T14177).
      // T14893: a commit stepped past whose run was cancelled or skipped (a
      // later merge superseded it) decided nothing and cannot go red, so an
      // earlier green descendant still stands in even when the commits after
      // it changed test inputs. A commit whose run has not started or is
      // pending still blocks, as before.
      if (testInput && blocking) {
        const range = `${sha.slice(0, 12)}..${head.slice(0, 12)} changes ${testInput}, so an earlier run does not test HEAD${headSkipped(head, headWhy)}`;
        return {
          ok: false,
          reason:
            blocking.sha === head && headWhy?.neverRan
              ? `${ref} HEAD ${head.slice(0, 12)} has no completed push run of the required checks (${headWhy.undecided}), and ${range} — wait for HEAD's push CI to finish, then verify again`
              : `${ref} commit ${blocking.sha.slice(0, 12)} decided nothing: ${blocking.why.undecided}; ${range}. ` +
                `Prove testsPassed on ${ref} HEAD with tool:test-affected, or a test-run there covering ${TARGETED_RUN_COVERAGE}`,
        };
      }
    }
    const fetched = await input.fetchChecks(sha, cwd);
    if (!fetched.ok) return { ok: false, reason: fetched.reason };
    const verdict = judgeStandIn(
      fetched.checks,
      sha,
      input.required,
      input.pins,
      input.jobs,
      ref,
      input.rerunJobs,
    );
    if (!('undecided' in verdict)) {
      if (!verdict.ok) return verdict;
      return { ok: true, sha, checks: fetched.checks, range: `${merge}..${sha}`, head };
    }
    if (sha === head) headWhy = verdict;
    // T14893: a superseded commit (every undecided check or job cancelled or
    // skipped) does not block an earlier green descendant. Any other
    // undecided commit stepped past blocks, whichever one it is.
    if (!verdict.filterSkipped && !verdict.superseded) blocking ??= { sha, why: verdict };
    sha = input.firstParentOf(sha, cwd);
  }
  return {
    ok: false,
    reason: `no commit within ${CI_DESCENDANT_MAX_CANDIDATES} first parents of ${ref} HEAD ${head.slice(0, 12)} has a completed push run of ${input.required.join(', ')} that ran the gates' jobs${headSkipped(head, headWhy)}`,
  };
}

/**
 * The note a current-HEAD refusal adds when HEAD's own run is complete but
 * its gates' jobs were skipped (T14177): waiting for HEAD cannot help.
 */
function headSkipped(head: string, why: Undecided | undefined): string {
  return why?.filterSkipped
    ? ` (HEAD ${head.slice(0, 12)}'s push run is complete and ${why.undecided}, so waiting for it will not help)`
    : '';
}

/**
 * Default {@link ResolveCiEvidenceOptions.listDescendants} (T12742): the
 * first-parent commits of `ref` that descend from `mergeSha`, oldest first,
 * bounded to {@link CI_DESCENDANT_MAX_CANDIDATES} committed within
 * {@link CI_DESCENDANT_MAX_AGE_SECONDS} of the merge commit.
 *
 * @param mergeSha - The merge commit.
 * @param ref - Default-branch ref (`origin/main`).
 * @param cwd - Repository work tree.
 * @returns Candidate SHAs, or null when git cannot read them.
 * @task T12742
 */
export function listMainDescendants(mergeSha: string, ref: string, cwd: string): string[] | null {
  const mergedAt = Number(gitRead(cwd, ['log', '-1', '--format=%ct', mergeSha]));
  if (!Number.isFinite(mergedAt) || mergedAt <= 0) return null;
  const out = gitRead(cwd, [
    'log',
    '--first-parent',
    '--ancestry-path',
    '--reverse',
    '--format=%H %ct',
    `${mergeSha}..${ref}`,
  ]);
  if (out === null) return null;
  return out
    .split('\n')
    .map((line) => line.trim().split(' '))
    .filter(
      ([sha, ct]) =>
        sha !== undefined &&
        /^[0-9a-f]{40}$/.test(sha) &&
        Number(ct) <= mergedAt + CI_DESCENDANT_MAX_AGE_SECONDS,
    )
    .map(([sha]) => sha!)
    .slice(0, CI_DESCENDANT_MAX_CANDIDATES);
}

/**
 * Default {@link ResolveCiEvidenceOptions.touchingCommits} (T12742): the
 * first-parent commits in `from..to` that changed any of `paths`. With
 * `--first-parent`, git judges each commit's path-limited change against its
 * first parent only, so a merge that brought another PR's edit is listed as
 * a merge, and a direct (non-merge) commit as a non-merge.
 *
 * @param from - Exclusive start (the merge commit).
 * @param to - Inclusive end (the candidate).
 * @param paths - The PR's changed paths.
 * @param cwd - Repository work tree.
 * @returns The touching commits with their parent counts, or null on a git error.
 * @task T12742
 */
export function listPathTouchingMainCommits(
  from: string,
  to: string,
  paths: readonly string[],
  cwd: string,
): MainCommit[] | null {
  const out = gitRead(cwd, [
    'log',
    '--first-parent',
    '--format=%H %P',
    `${from}..${to}`,
    '--',
    ...paths,
  ]);
  if (out === null) return null;
  return out
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [sha, ...parents] = line.trim().split(/\s+/);
      return { sha: sha!, parents: parents.length };
    });
}

/**
 * Default {@link ResolveCiEvidenceOptions.missingPrHunk} (T14119): the first
 * hunk the PR added (`git diff -U0 <merge>^1 <merge>`) whose added lines no
 * longer appear, contiguous and in order, in that file at `at`. A binary file
 * counts as missing once its blob differs. Lines the PR removed are not
 * checked: a later commit cannot un-test a deletion. A git error is reported
 * as missing, never as present.
 *
 * @param merge - The PR's merge commit (its first parent is the base).
 * @param at - The later commit whose run would stand in.
 * @param paths - The PR's changed paths.
 * @param cwd - Repository work tree.
 * @returns The missing hunk, described, or null when every hunk is present.
 * @task T14119
 */
export function missingPrHunk(
  merge: string,
  at: string,
  paths: readonly string[],
  cwd: string,
): string | null {
  const read = (args: readonly string[]): string | null => {
    try {
      return execQuerySync(
        'git',
        args,
        boundedExecOptions({
          cwd,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
          maxBuffer: 64 * 1024 * 1024,
        }),
      );
    } catch {
      return null;
    }
  };
  const diff = read([
    'diff',
    '-U0',
    '--no-renames',
    '--no-color',
    '--no-ext-diff',
    `${merge}^1`,
    merge,
    '--',
    ...paths,
  ]);
  if (diff === null) return `the PR's diff (${merge.slice(0, 12)}) cannot be read`;
  const files = new Map<string, string[] | null>();
  const linesAt = (path: string): string[] | null => {
    if (!files.has(path)) files.set(path, read(['show', `${at}:${path}`])?.split('\n') ?? null);
    return files.get(path) ?? null;
  };
  const hunks: Array<{ path: string; header: string; added: string[] }> = [];
  let path: string | null = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) path = null;
    else if (line.startsWith('+++ ')) path = line === '+++ /dev/null' ? null : line.slice(6);
    else if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
      const bin = /^Binary files (?:a\/(.+)|\/dev\/null) and (?:b\/(.+)|\/dev\/null) differ$/.exec(
        line,
      );
      const target = bin?.[2];
      if (
        target &&
        read(['rev-parse', `${merge}:${target}`]) !== read(['rev-parse', `${at}:${target}`])
      )
        return `binary file ${target} differs from the PR's version`;
    } else if (line.startsWith('@@') && path !== null)
      hunks.push({ path, header: line.replace(/^(@@ [^@]* @@).*$/, '$1'), added: [] });
    else if (line.startsWith('+') && path !== null) hunks.at(-1)?.added.push(line.slice(1));
  }
  for (const { path: file, header, added } of hunks) {
    if (added.length === 0) continue;
    const lines = linesAt(file);
    const at0 = lines === null ? -1 : indexOfRun(lines, added);
    if (at0 < 0) {
      const first = added.find((l) => l.trim() !== '') ?? added[0] ?? '';
      const quoted = first.trim().length > 60 ? `${first.trim().slice(0, 57)}...` : first.trim();
      return `hunk ${file} ${header} ("${quoted}") ${lines === null ? 'is gone with its file' : 'was rewritten or removed'}`;
    }
  }
  return null;
}

/** Index of the first contiguous occurrence of `run` in `lines`, or -1. */
function indexOfRun(lines: readonly string[], run: readonly string[]): number {
  outer: for (let i = 0; i + run.length <= lines.length; i++) {
    for (let j = 0; j < run.length; j++) if (lines[i + j] !== run[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * The newest first-parent commits of the default branch that contain
 * `mergeSha`, newest first (T16394).
 *
 * @param mergeSha - The merge commit; never listed itself.
 * @param limit - Most commits to return.
 * @param cwd - Repository work tree.
 * @returns Commit SHAs; empty when the merge is not on the default branch or git cannot tell.
 * @task T16394
 */
export function newestMainDescendants(mergeSha: string, limit: number, cwd: string): string[] {
  const { ref, landed } = defaultOnDefaultBranch(mergeSha, cwd);
  if (ref === null || !landed) return [];
  const range = `${mergeSha}..${ref}`;
  const args = ['log', '--first-parent', '--ancestry-path', `-${limit}`, '--format=%H', range];
  return (gitRead(cwd, args) ?? '').split('\n').filter((sha) => /^[0-9a-f]{40}$/.test(sha));
}

/**
 * Whether `sha` is a commit of the default branch itself: one a push put there, not one that a
 * merge only brought in (T15622).
 *
 * @param sha - The full commit SHA.
 * @param cwd - Repository work tree.
 * @returns `false` also when git or the default branch cannot be read.
 * @task T15622
 */
export function isDefaultBranchCommit(sha: string, cwd: string): boolean {
  const { ref, landed } = defaultOnDefaultBranch(sha, cwd);
  if (ref === null || !landed) return false;
  // Walked from the tip along first parents, the oldest commit after `sha` has it as first parent.
  const walked = gitRead(cwd, ['rev-list', '--first-parent', '--parents', `${sha}..${ref}`]);
  return walked === '' || walked?.split('\n').at(-1)?.split(' ')[1] === sha;
}

/** Default {@link ResolveCiEvidenceOptions.treeOf}: `git rev-parse <sha>^{tree}`. */
function defaultTreeOf(sha: string, cwd: string): string | null {
  return gitRead(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`]);
}

function defaultIsAncestor(ancestor: string, descendant: string, cwd: string): boolean {
  return gitRead(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]) !== null;
}

function defaultOnDefaultBranch(sha: string, cwd: string): { ref: string | null; landed: boolean } {
  // T15353: a local-only repository (zero remotes) checks ancestry on its local
  // default branch without calling `gh`. Repos with any remote keep the forge
  // check and never silently fall back to local.
  const resolved = resolveDefaultBranch(cwd);
  if (resolved.kind === 'local' && !resolved.unborn) {
    return { ref: resolved.ref, landed: defaultIsAncestor(sha, resolved.ref, cwd) };
  }
  // The forge is authoritative; a local origin/HEAD can be stale or unset.
  const fromGh = ghDefaultBranch(cwd);
  const ref = fromGh ? `origin/${fromGh}` : resolved.kind === 'origin' ? resolved.ref : null;
  if (ref === null) return { ref: null, landed: false };
  return { ref, landed: defaultIsAncestor(sha, ref, cwd) };
}

/**
 * Default branch name from `gh repo view --json defaultBranchRef`.
 *
 * @param cwd - Repository `gh` runs in.
 * @returns The branch name, or null when `gh` is unavailable, failed, or
 *   answered something that is not a branch name.
 * @task T12959
 */
export function ghDefaultBranch(cwd: string): string | null {
  if (!isGhCliAvailable()) return null;
  try {
    const name = execQuerySync(
      'gh',
      ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'],
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: ghQueryTimeoutMs(),
      }),
    ).trim();
    return /^[A-Za-z0-9._/-]+$/.test(name) ? name : null;
  } catch {
    return null;
  }
}

/** Default {@link ResolveCiEvidenceOptions.nextMainCommitAt} (T14026). */
function defaultNextMainCommitAt(mergeSha: string, ref: string, cwd: string): string | null {
  const out = gitRead(cwd, [
    'log',
    '--first-parent',
    '--ancestry-path',
    '--reverse',
    '--format=%cI',
    `${mergeSha}..${ref}`,
  ]);
  return out?.split('\n')[0] || null;
}

/**
 * Default {@link ResolveCiEvidenceOptions.defaultBranchHead} (T14032): the
 * branch head GitHub reports, so a stale local ref never passes for the
 * current one; `git rev-parse <ref>` only when `gh` cannot answer.
 */
function defaultBranchHeadOf(ref: string, cwd: string): string | null {
  const branch = ref.replace(/^origin\//, '');
  if (isGitWorkTree(cwd) && isGhCliAvailable()) {
    const commit = ghApi(`repos/{owner}/{repo}/commits/${encodeURIComponent(branch)}`, cwd);
    if (
      typeof commit === 'object' &&
      commit !== null &&
      'sha' in commit &&
      typeof commit.sha === 'string' &&
      /^[0-9a-f]{40}$/.test(commit.sha)
    ) {
      return commit.sha;
    }
  }
  return gitRead(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

/** Default {@link ResolveCiEvidenceOptions.changedBetween} (T14032). */
function defaultChangedBetween(from: string, to: string, cwd: string): string[] | null {
  const out = gitRead(cwd, ['diff', '--name-only', '--no-renames', from, to]);
  return out === null ? null : out.split('\n').filter(Boolean);
}

/** Default {@link ResolveCiEvidenceOptions.workspaceWideReason}: the `test-run:` rule (T14032). */
async function defaultWorkspaceWideReason(
  root: string,
  paths: readonly string[],
): Promise<string | null> {
  const { testRunRequirement } = await import('../tasks/test-run-binding.js');
  const need = testRunRequirement(root, paths);
  return need.kind === 'full' ? need.reason : null;
}

/** The first parent of `sha` in `cwd`'s git, or `null` when unknown. */
export function defaultFirstParentOf(sha: string, cwd: string): string | null {
  return gitRead(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^1`]);
}

function gitRead(cwd: string, args: readonly string[]): string | null {
  try {
    return execQuerySync(
      'git',
      args,
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
  } catch {
    return null;
  }
}

/** Run one read-only `gh api` GET; `null` on failure. */
function ghApi(path: string, cwd: string): unknown {
  try {
    return JSON.parse(
      execQuerySync(
        'gh',
        ['api', path],
        boundedExecOptions({
          cwd,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 32 * 1024 * 1024,
          timeout: ghQueryTimeoutMs(),
        }),
      ),
    );
  } catch {
    return null;
  }
}

/** Pages {@link listAllWorkflows} reads before it gives up as incomplete. */
const WORKFLOW_LIST_MAX_PAGES = 50;

/**
 * Read EVERY page of the repository's workflow list (T14540). The listing
 * fails closed: an unreadable page, a page cap reached before the last page,
 * or fewer workflows than `total_count` reports is a failure, never a partial
 * success, since a duplicate name on an unread page would escape the
 * ambiguity check of {@link resolveWorkflowNamePins}.
 *
 * @param fetchPage - One `actions/workflows` page (100 per page), or null when it failed.
 * @returns The workflows' names and paths, or why the listing is incomplete.
 * @task T14540
 */
export async function listAllWorkflows(
  fetchPage: (
    page: number,
  ) => Promise<{ total_count?: number; workflows?: Array<Record<string, unknown>> } | null>,
): Promise<{ ok: true; workflows: RepoWorkflow[] } | { ok: false; reason: string }> {
  const workflows: RepoWorkflow[] = [];
  let read = 0;
  for (let page = 1; page <= WORKFLOW_LIST_MAX_PAGES; page++) {
    const body = await fetchPage(page);
    if (body === null) return { ok: false, reason: `gh api actions/workflows page ${page} failed` };
    const listed = body.workflows ?? [];
    read += listed.length;
    for (const w of listed) {
      if (typeof w.name !== 'string' || typeof w.path !== 'string')
        return {
          ok: false,
          reason: `gh api actions/workflows page ${page} lists a workflow without a name or path`,
        };
      workflows.push({ name: w.name, path: w.path });
    }
    if (listed.length < 100) {
      if (typeof body.total_count === 'number' && read < body.total_count)
        return {
          ok: false,
          reason: `gh api actions/workflows listed ${read} of ${body.total_count} workflows`,
        };
      return { ok: true, workflows };
    }
  }
  return {
    ok: false,
    reason: `gh api actions/workflows has more than ${WORKFLOW_LIST_MAX_PAGES} pages; the listing is incomplete`,
  };
}

/**
 * Default {@link ResolveCiEvidenceOptions.listWorkflows}: every workflow of
 * the repository via `gh api` (T14540), through {@link listAllWorkflows}.
 *
 * @param cwd - A work tree of the repository.
 * @returns The workflows' names and paths, or why they could not all be listed.
 * @task T14540
 */
export async function defaultListWorkflows(
  cwd: string,
): Promise<{ ok: true; workflows: RepoWorkflow[] } | { ok: false; reason: string }> {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) {
    return { ok: false, reason: `gh cannot list workflows from ${cwd} (no work tree or gh CLI).` };
  }
  return listAllWorkflows(
    async (page) =>
      ghApi(`repos/{owner}/{repo}/actions/workflows?per_page=100&page=${page}`, cwd) as {
        total_count?: number;
        workflows?: Array<Record<string, unknown>>;
      } | null,
  );
}

/** Default {@link ResolveCiEvidenceOptions.fetchJobLog}: the job's plain-text log via `gh` (T13809). */
export async function defaultFetchJobLog(jobId: number, cwd: string): Promise<string | null> {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) return null;
  try {
    // Job logs carry ANSI colour; gh refuses to print them without the flag.
    const args = [
      'api',
      '--allow-escape-sequences',
      `repos/{owner}/{repo}/actions/jobs/${jobId}/logs`,
    ];
    return execQuerySync(
      'gh',
      args,
      boundedExecOptions({
        cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
        timeout: ghQueryTimeoutMs(),
      }),
    );
  } catch {
    return null;
  }
}

/**
 * Default {@link ResolveCiEvidenceOptions.fetchJobAnnotations}: the messages
 * of a job's failure-level check-run annotations via `gh` (T14693), or null
 * when they cannot be read.
 *
 * @param jobId - The job's check-run id.
 * @param cwd - Repository work tree for `gh`.
 * @returns The failure-level annotation messages, or null.
 * @task T14693
 */
export async function defaultFetchJobAnnotations(
  jobId: number,
  cwd: string,
): Promise<string[] | null> {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) return null;
  const rows = ghApi(`repos/{owner}/{repo}/check-runs/${jobId}/annotations?per_page=100`, cwd);
  // A full page may hide more annotations; fail closed rather than miss one.
  if (!Array.isArray(rows) || rows.length >= 100) return null;
  const messages: string[] = [];
  for (const row of rows as Array<Record<string, unknown>>) {
    if (row.annotation_level !== 'failure') continue;
    if (typeof row.message !== 'string') return null;
    messages.push(row.message);
  }
  return messages;
}

/**
 * Fetch once more when a required check's run came back without the identity
 * its pin names (T13017): GitHub lists a job before its workflow run, and a
 * run judged from that response would read as another app's. A run still
 * incomplete after the retry is judged pending, never as a mismatch.
 *
 * @param fetchChecks - The underlying check fetch.
 * @param required - Required check names.
 * @param pins - Required-name to app/workflow pin.
 * @returns The same fetch, retried once on incomplete identity.
 * @task T13017
 */
export function refetchIncompleteIdentity(
  fetchChecks: NonNullable<ResolveCiEvidenceOptions['fetchChecks']>,
  required: readonly string[],
  pins: Record<string, RequiredCheckPinSpec>,
): NonNullable<ResolveCiEvidenceOptions['fetchChecks']> {
  return async (sha, cwd) => {
    const first = await fetchChecks(sha, cwd);
    if (!first.ok || !hasIncompleteIdentity(first.checks, required, pins)) return first;
    // T16533: within a sweep the second question must reach GitHub, not the shared answer.
    forgetGhAnswers(sha);
    return fetchChecks(sha, cwd);
  };
}

/**
 * Drop runs a schedule started from every fetch (T13623). A nightly run that
 * happens to land on a merge commit tests main at that hour, not the merge:
 * only the merge commit's push run, a tree-equal PR head's pull_request run or
 * a later main commit's push run (T12742) decides the verdict.
 *
 * @param fetchChecks - The underlying check fetch.
 * @returns The same fetch, minus `schedule` runs and their check runs.
 * @task T13623
 */
export function withoutScheduledRuns(
  fetchChecks: NonNullable<ResolveCiEvidenceOptions['fetchChecks']>,
): NonNullable<ResolveCiEvidenceOptions['fetchChecks']> {
  return async (sha, cwd) => {
    const fetched = await fetchChecks(sha, cwd);
    return fetched.ok
      ? { ok: true, checks: fetched.checks.filter((c) => c.event !== 'schedule') }
      : fetched;
  };
}

/**
 * Default {@link ResolveCiEvidenceOptions.fetchChecks}: check runs + workflow
 * runs for a SHA. Workflow runs carry their event, file and name; a check
 * run inherits them from the workflow run of its check suite.
 */
export async function defaultFetchChecks(
  sha: string,
  cwd: string,
): Promise<{ ok: true; checks: CommitCheck[] } | { ok: false; reason: string }> {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) {
    return { ok: false, reason: `gh cannot query checks from ${cwd} (no work tree or gh CLI).` };
  }
  const wf = ghApi(`repos/{owner}/{repo}/actions/runs?head_sha=${sha}&per_page=100`, cwd) as {
    workflow_runs?: Array<Record<string, unknown>>;
  } | null;
  if (wf === null) return { ok: false, reason: `gh api workflow runs for ${sha} failed` };
  const checks: CommitCheck[] = [];
  const bySuite = new Map<
    number,
    Pick<
      CommitCheck,
      'event' | 'workflowPath' | 'workflowName' | 'runId' | 'runAttempt' | 'startedAt'
    >
  >();
  for (const r of wf.workflow_runs ?? []) {
    const event = typeof r.event === 'string' ? r.event : undefined;
    const path = typeof r.path === 'string' ? r.path.replace(/@.*$/, '') : undefined;
    const workflowName = typeof r.name === 'string' ? r.name : undefined;
    const attempt = typeof r.run_attempt === 'number' ? r.run_attempt : undefined;
    const startedAt = typeof r.run_started_at === 'string' ? r.run_started_at : undefined;
    const runId = Number(r.id ?? 0);
    if (typeof r.check_suite_id === 'number')
      bySuite.set(r.check_suite_id, {
        event,
        workflowPath: path,
        workflowName,
        runId,
        runAttempt: attempt,
        startedAt,
      });
    checks.push({
      name: String(r.name ?? ''),
      source: 'workflow-run',
      status: String(r.status ?? ''),
      conclusion: typeof r.conclusion === 'string' ? r.conclusion : null,
      headSha: String(r.head_sha ?? ''),
      id: runId,
      appSlug: 'github-actions',
      ...(path ? { workflowPath: path } : {}),
      ...(workflowName ? { workflowName } : {}),
      ...(event ? { event } : {}),
      ...(attempt !== undefined ? { runAttempt: attempt } : {}),
      ...(startedAt ? { startedAt } : {}),
    });
  }
  for (let page = 1; page <= 10; page++) {
    const body = ghApi(
      `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100&page=${page}`,
      cwd,
    ) as { check_runs?: Array<Record<string, unknown>> } | null;
    if (body === null) return { ok: false, reason: `gh api check-runs for ${sha} failed` };
    const runs = body.check_runs ?? [];
    for (const r of runs) {
      const app = r.app as { id?: unknown; slug?: unknown } | null | undefined;
      const suite = (r.check_suite as { id?: unknown } | null | undefined)?.id;
      const origin = typeof suite === 'number' ? bySuite.get(suite) : undefined;
      const startedAt = typeof r.started_at === 'string' ? r.started_at : undefined;
      // A job started before its workflow's latest attempt belongs to an earlier one.
      const attempt =
        origin?.runAttempt !== undefined &&
        startedAt &&
        origin.startedAt &&
        Date.parse(startedAt) >= Date.parse(origin.startedAt)
          ? origin.runAttempt
          : undefined;
      checks.push({
        name: String(r.name ?? ''),
        source: 'check-run',
        status: String(r.status ?? ''),
        conclusion: typeof r.conclusion === 'string' ? r.conclusion : null,
        headSha: String(r.head_sha ?? ''),
        id: Number(r.id ?? 0),
        ...(typeof app?.slug === 'string' ? { appSlug: app.slug } : {}),
        ...(typeof app?.id === 'number' ? { appId: app.id } : {}),
        ...(origin?.workflowPath ? { workflowPath: origin.workflowPath } : {}),
        ...(origin?.workflowName ? { workflowName: origin.workflowName } : {}),
        ...(origin?.event ? { event: origin.event } : {}),
        ...(origin?.runId !== undefined ? { runId: origin.runId } : {}),
        ...(attempt !== undefined ? { runAttempt: attempt } : {}),
        ...(startedAt ? { startedAt } : {}),
      });
    }
    if (runs.length < 100) break;
  }
  return { ok: true, checks };
}

/**
 * Every attempt's jobs of the GitHub Actions `event` runs on `sha` (T14253):
 * `commits/<sha>/check-runs` keeps only each job's latest attempt, so a
 * rerun would replace the evidence; `actions/runs/<id>/attempts/<n>/jobs`
 * keeps each attempt, with its run id, attempt number and times.
 *
 * @param sha - The commit.
 * @param cwd - Repository work tree for `gh`.
 * @param event - The triggering event (`push` for main).
 * @returns The jobs of every attempt, or why they could not be read.
 * @task T14253
 */
export async function defaultFetchRunAttemptJobs(
  sha: string,
  cwd: string,
  event = 'push',
): Promise<{ ok: true; checks: CommitCheck[] } | { ok: false; reason: string }> {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) {
    return { ok: false, reason: `gh cannot query runs from ${cwd} (no work tree or gh CLI).` };
  }
  const wf = ghApi(
    `repos/{owner}/{repo}/actions/runs?head_sha=${sha}&event=${event}&per_page=100`,
    cwd,
  ) as { workflow_runs?: Array<Record<string, unknown>> } | null;
  if (wf === null) return { ok: false, reason: `gh api workflow runs for ${sha} failed` };
  const checks: CommitCheck[] = [];
  for (const run of wf.workflow_runs ?? []) {
    const runId = Number(run.id ?? 0);
    const attempts = typeof run.run_attempt === 'number' ? run.run_attempt : 1;
    const path = typeof run.path === 'string' ? run.path.replace(/@.*$/, '') : undefined;
    const workflowName = typeof run.name === 'string' ? run.name : undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      for (let page = 1; page <= 5; page++) {
        const body = ghApi(
          `repos/{owner}/{repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
          cwd,
        ) as { jobs?: Array<Record<string, unknown>> } | null;
        if (body === null)
          return { ok: false, reason: `gh api jobs of run ${runId} attempt ${attempt} failed` };
        const jobs = body.jobs ?? [];
        for (const j of jobs) {
          checks.push({
            name: String(j.name ?? ''),
            source: 'check-run',
            status: String(j.status ?? ''),
            conclusion: typeof j.conclusion === 'string' ? j.conclusion : null,
            headSha: String(j.head_sha ?? sha),
            id: Number(j.id ?? 0),
            appSlug: 'github-actions',
            event,
            runId,
            runAttempt: typeof j.run_attempt === 'number' ? j.run_attempt : attempt,
            ...(path ? { workflowPath: path } : {}),
            ...(workflowName ? { workflowName } : {}),
            ...(typeof j.started_at === 'string' ? { startedAt: j.started_at } : {}),
            ...(typeof j.completed_at === 'string' ? { completedAt: j.completed_at } : {}),
          });
        }
        if (jobs.length < 100) break;
      }
    }
  }
  return { ok: true, checks };
}

/**
 * Re-check, at `cleo complete`, a `ci:` atom that leaned on a later main
 * commit (T12742). A completed conclusion is NOT immutable: a GitHub re-run
 * adds a newer attempt that can go red. Every check judged on the
 * descendant is re-fetched and its latest `push` attempt (same app and
 * workflow) must still be `success`; each such check's latest
 * `pull_request` attempt on the recorded PR head must be too; for a
 * `currentHead` atom (T14434) every required check on that head must be.
 * Atoms without `descendantSha` pass untouched.
 *
 * @param atom - The recorded `ci:` atom.
 * @param cwd - Repository work tree for `gh`.
 * @param fetchChecks - Checks for one SHA; defaults to the GitHub REST API.
 * @returns Ok, or why the stand-in no longer holds.
 * @task T12742
 */
export async function recheckCiDescendantAtom(
  atom: Extract<EvidenceAtom, { kind: 'ci' }>,
  cwd: string,
  fetchChecks: NonNullable<ResolveCiEvidenceOptions['fetchChecks']> = defaultFetchChecks,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const descendant = atom.descendantSha;
  if (!descendant) return { ok: true };
  const head = atom.descendantPrHeadSha;
  // T14032: a workspace-wide current-HEAD stand-in consulted main's push runs only.
  if (!head && !atom.mainOnly && !atom.workspaceWide) {
    return {
      ok: false,
      reason: `ci:${atom.prNumber} leans on ${descendant.slice(0, 12)} but records no PR head; verify again`,
    };
  }
  const stoodIn = atom.checks.filter((c) => c.sha === descendant);
  const sameSource = (run: CommitCheck, c: (typeof stoodIn)[number]): boolean =>
    run.name === c.name &&
    (c.app === undefined || run.appSlug === c.app || String(run.appId) === c.app) &&
    (c.workflow === undefined || run.workflowPath === c.workflow);
  // T13174: a main-only atom never consulted the PR's own runs.
  const targets: ReadonlyArray<readonly [string, 'push' | 'pull_request']> = head
    ? [
        [descendant, 'push'],
        [head, 'pull_request'],
      ]
    : [[descendant, 'push']];
  for (const [sha, event] of targets) {
    const fetched = await fetchChecks(sha, cwd);
    if (!fetched.ok) {
      return {
        ok: false,
        reason: `cannot re-check ci:${atom.prNumber} on ${sha.slice(0, 12)}: ${fetched.reason}`,
      };
    }
    // T14434: a current-head atom rests on every required check of the PR
    // head, not only on those the head run stood in for.
    const required =
      event === 'push'
        ? stoodIn
        : atom.pullRequestChecks !== undefined
          ? atom.checks.filter((c) => atom.pullRequestChecks?.includes(c.name))
          : atom.currentHead
            ? atom.checks
            : stoodIn;
    for (const c of required) {
      const verdict = judgeOnSha(
        fetched.checks.filter((run) => sameSource(run, c)),
        sha,
        event,
      );
      if (!verdict.ok) {
        return {
          ok: false,
          reason: `${c.name}: now ${verdict.verdict} (${event}) on ${sha.slice(0, 12)} — ci:${atom.prNumber} no longer holds; verify again`,
        };
      }
    }
  }
  // T13453: an inherited failure must still be a failure on the base it came
  // from; a base re-run that went green means the PR may have introduced it.
  for (const job of atom.inheritedFailures ?? []) {
    const fetched = await fetchChecks(job.baseSha, cwd);
    if (!fetched.ok) {
      return {
        ok: false,
        reason: `cannot re-check ci:${atom.prNumber} on base ${job.baseSha.slice(0, 12)}: ${fetched.reason}`,
      };
    }
    const latest = fetched.checks
      .filter((r) => r.name === job.name && r.headSha === job.baseSha && r.id >= job.baseRunId)
      .sort((x, y) => y.id - x.id)[0];
    if (latest?.conclusion === 'success') {
      return {
        ok: false,
        reason: `${job.name}: now success on base ${job.baseSha.slice(0, 12)}, so the merge commit's failure was not inherited — ci:${atom.prNumber} no longer holds; verify again`,
      };
    }
  }
  return { ok: true };
}

/**
 * Validate a `ci:<pr>` atom end to end.
 *
 * @param prNumber - The merged PR.
 * @param roots - Store root (config, caches) and execution root (`gh` cwd).
 * @param opts - Injectable PR resolution and check fetching.
 * @returns The validated atom, or a refusal naming every unmet check.
 * @example
 * ```ts
 * const r = await resolveCiEvidenceAtom(357, { storeRoot, executionRoot });
 * ```
 * @task T12634
 */
export async function resolveCiEvidenceAtom(
  prNumber: number,
  roots: EvidenceRoots,
  opts: ResolveCiEvidenceOptions = {},
): Promise<CiAtomResolution> {
  if (!readCiSatisfies(roots.storeRoot)) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason:
        'ci:<pr> evidence is disabled for this project (evidence.ciSatisfies is not true). Set "evidence": { "ciSatisfies": true } in ' +
        ".cleo/project-context.json to accept required CI on a merged PR's merge commit for " +
        'testsPassed and qaPassed (D11149), or record tool:test / tool:lint results instead.',
    };
  }
  const context = opts.context;
  if (!context) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: 'CI evidence requires current task, gate and acceptance-criterion context.',
    };
  }
  // T12634: which checks attest which gate is declared, never inferred.
  const ciChecks = readCiChecks(roots.storeRoot);
  const gateLists = context.gates
    .filter((g): g is 'testsPassed' | 'qaPassed' => g === 'testsPassed' || g === 'qaPassed')
    .map((g) => ({
      gate: g,
      key: g === 'testsPassed' ? ('tests' as const) : ('qa' as const),
      list: ciChecks[g === 'testsPassed' ? 'tests' : 'qa'],
    }));
  if (gateLists.length === 0) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INVALID',
      reason: `ci:${prNumber} attests only testsPassed and qaPassed, not ${context.gates.join(', ')}.`,
    };
  }
  const unconfigured = gateLists.filter((g) => !g.list || g.list.length === 0);
  if (unconfigured.length > 0) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason:
        `ci:${prNumber} cannot attest ${unconfigured.map((g) => g.gate).join(', ')}: set ` +
        unconfigured.map((g) => `evidence.ciChecks.${g.key}`).join(' and ') +
        ' in .cleo/project-context.json to the required checks that prove it.',
    };
  }

  const projectContext = opts.projectContext ?? readProjectContextFile(roots.storeRoot);
  const readOnly = opts.readOnly === true;
  const scopeGateSpec = readCiScopeGateDetailed(projectContext);
  if (scopeGateSpec.configured && !scopeGateSpec.ok) {
    // @sync-invariant none:input-shape malformed ciScopeGate config is refused before any write
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: `ci:${prNumber} cannot evaluate evidence.ciScopeGate: ${scopeGateSpec.reason}`,
    };
  }
  const scopeGateConfig =
    scopeGateSpec.configured && scopeGateSpec.ok ? scopeGateSpec.config : null;
  const pr = await (
    opts.resolvePr ??
    ((n, r, reread) =>
      resolvePrEvidenceAtom(n, r, {
        projectContext,
        readOnly,
        bypassCache: reread,
        ...(opts.scopeManifestDeps ? { scopeManifestDeps: opts.scopeManifestDeps } : {}),
      }))
  )(prNumber, roots, opts.rereadPr === true);
  if (!pr.ok)
    return {
      ok: false,
      reason: pr.reason,
      codeName: pr.codeName,
      ...(pr.checksStatus ? { checksStatus: pr.checksStatus } : {}),
    };
  // T12634: the same task linkage `pr:` enforces — never any merged PR for any
  // task. T12671: through the component PR when the atom names one.
  const linked = await linkedPrChange(
    prNumber,
    pr,
    roots,
    opts.componentPrNumber,
    opts.viewComponentPr,
    context.task.id,
  );
  if (!linked.ok) {
    return {
      ok: false,
      reason: linked.reason,
      codeName:
        linked.codeName === 'E_EVIDENCE_CONTENT_MISMATCH'
          ? 'E_EVIDENCE_CONTENT_MISMATCH'
          : 'E_EVIDENCE_INSUFFICIENT',
    };
  }
  // T14259: on the merge sweep's path, the Closes:/Refs: line and the
  // non-author verdicts are the linkage.
  const reviewed =
    context.reviewedLinkage === true &&
    (await reviewedDirectiveLinkage(
      prNumber,
      pr.body,
      pr.headRefOid,
      roots.storeRoot,
      context.task.id,
      undefined,
      // T14908: a read-only resolution writes no carry audit row.
      { record: !readOnly },
    ));
  const unlinked = checkPrTaskLinkage(linked.prNumber, linked.pr, context, pr.mergedAt, reviewed);
  // T16532: a cached copy never has the last word on the PR's text.
  let reason = unlinked?.reason ?? '';
  if (unlinked && pr.cacheHit && !opts.rereadPr) {
    const fresh = await resolveCiEvidenceAtom(prNumber, roots, { ...opts, rereadPr: true });
    if (fresh.ok || fresh.codeName !== 'E_EVIDENCE_TOOL_FAILED') return fresh;
    reason = cachedPrRefusal(reason, prNumber, fresh.reason);
  }
  if (unlinked) {
    return {
      ok: false,
      reason,
      codeName:
        unlinked.codeName === 'E_EVIDENCE_CONTENT_MISMATCH'
          ? 'E_EVIDENCE_CONTENT_MISMATCH'
          : 'E_EVIDENCE_INSUFFICIENT',
    };
  }

  // The work must have LANDED on the default branch: a PR merged into an
  // integration branch counts once that branch reached the default branch
  // (its merge commit is then an ancestor), and never before.
  const onDefault = (opts.onDefaultBranch ?? defaultOnDefaultBranch)(
    pr.mergeCommitSha,
    roots.executionRoot,
  );
  if (onDefault.ref === null) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: `Cannot determine origin's default branch in ${roots.executionRoot}, so ci:${prNumber} cannot show the work landed (git remote set-head origin --auto).`,
    };
  }
  if (!onDefault.landed) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: `PR #${prNumber}'s merge commit ${pr.mergeCommitSha.slice(0, 12)} is not on ${onDefault.ref}: the work has not landed on the default branch (git fetch origin, or wait until its integration branch merges).`,
    };
  }

  const required = await resolveRequiredWorkflowsDetailed(roots, { projectContext, readOnly });
  if (required.source.tier === 'unknown') {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: `Cannot determine the required checks (${required.source.reason}); ci:${prNumber} cannot be judged.`,
    };
  }
  // T13757: no required check means CI vouches for nothing, whatever
  // evidence.ciSatisfies says; never accept that as a test or QA result.
  if (required.workflows.length === 0) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_CI_VACUOUS',
      reason:
        `ci:${prNumber} would vouch for zero checks: the required-workflow set (${describeRequiredWorkflowsSource(required.source)}) is empty, ` +
        'so merged CI proves nothing about this change. Record a targeted result instead: test-run:<report> or ' +
        'tool:test-affected for testsPassed, qa-run:<receipt> or tool:lint;tool:typecheck for qaPassed ' +
        '(tool:config-schema for a change to CLEO config only), or declare the required checks in release.prRequiredWorkflows.',
    };
  }
  const outside = gateLists.flatMap((g) =>
    (g.list ?? []).filter((n) => !required.workflows.includes(n)).map((n) => `${g.key}:${n}`),
  );
  if (outside.length > 0) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: `evidence.ciChecks names checks that are not required (${outside.join(', ')}); required: ${required.workflows.join(', ')}.`,
    };
  }
  // Pins: branch protection's app ids when that tier supplied the list,
  // otherwise object entries of release.prRequiredWorkflows.
  let pins = required.pins ?? readRequiredCheckPins(projectContext);
  // Round 2 (MEDIUM): a check that attests a gate must be pinned to the app
  // that posts it — an unpinned name would match a run from any app.
  const mapped = [...new Set(gateLists.flatMap((g) => g.list ?? []))];
  const unpinned = required.workflows.filter(
    (name) =>
      (mapped.includes(name) || pins[name]?.event !== undefined) && pins[name]?.app === undefined,
  );
  if (unpinned.length > 0) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason:
        `ci:${prNumber} cannot trust unpinned check(s) ${unpinned.join(', ')}: declare each in ` +
        'release.prRequiredWorkflows as { "name": "<check>", "app": "<app slug or id>", ' +
        '"workflow": ".github/workflows/<file>.yml" } (or pin it in branch protection).',
    };
  }
  // T14540: a workflow-NAME pin counts only when exactly one workflow carries
  // that name; it is then judged as a pin to that workflow's file.
  if (
    required.workflows.some((name) => {
      const workflow = pins[name]?.workflow;
      return workflow !== undefined && !requiredWorkflowFile(workflow);
    })
  ) {
    const listed = await (opts.listWorkflows ?? defaultListWorkflows)(roots.executionRoot);
    if (!listed.ok) return { ok: false, reason: listed.reason, codeName: 'E_EVIDENCE_TOOL_FAILED' };
    const byFile = resolveWorkflowNamePins(pins, required.workflows, listed.workflows);
    if (!byFile.ok) {
      return {
        ok: false,
        codeName: 'E_EVIDENCE_INSUFFICIENT',
        reason: `ci:${prNumber} cannot trust a workflow-name pin: ${byFile.reason}`,
      };
    }
    pins = byFile.pins;
  }
  // Round 2: a pull_request run executes the PR's OWN edited workflow, so a PR
  // that touches a pinned workflow file cannot vouch for itself. T13174: it is
  // attested by default-branch `push` runs only — the merge commit's, or a
  // later main commit's under the T12742 rule — which run the workflow as it
  // stands on main after review. Its PR runs are never consulted.
  const eventChecks = required.workflows.some((name) => pins[name]?.event !== undefined);
  const pinnedWorkflows = [
    ...new Set([
      ...(eventChecks ? required.workflows : mapped).flatMap((name) =>
        pins[name]?.workflow ? [pins[name]!.workflow!] : [],
      ),
      ...(scopeGateConfig ? [scopeGateConfig.workflow] : []),
    ]),
  ];
  const editedWorkflows = pr.changedPaths.filter((path) =>
    pinnedWorkflows.some((workflow) => {
      const file = requiredWorkflowFile(workflow);
      return file ? path === file : path.startsWith('.github/workflows/');
    }),
  );
  const mainOnly = editedWorkflows.length > 0;
  const prRequired = required.workflows.filter((name) => pins[name]?.event === 'pull_request');
  const pushRequired = required.workflows.filter((name) => pins[name]?.event !== 'pull_request');
  if (
    eventChecks &&
    ((!mainOnly && prRequired.length === 0) ||
      !pushRequired.some((name) => pins[name]?.event === 'push'))
  ) {
    const missingEvent = !pushRequired.some((name) => pins[name]?.event === 'push')
      ? 'push'
      : 'pull_request';
    // @sync-invariant none:input-shape event-scoped CI configuration must declare both sides
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason:
        `ci:${prNumber}: release.prRequiredWorkflows[].event is missing a "${missingEvent}" required check; ` +
        'both "pull_request" and "push" entries are needed (workflow edits require only "push"). ' +
        `Fix: add the missing ${missingEvent} entry in .cleo/project-context.json, e.g. ` +
        `{ "name": "${missingEvent === 'push' ? 'Main full suite' : 'PR checks'}", "app": "github-actions", ` +
        `"workflow": ".github/workflows/ci.yml", "event": "${missingEvent}" }; keep the other event entry.`,
    };
  }
  const judgedRequired = mainOnly ? pushRequired : required.workflows;

  const fetchChecks = refetchIncompleteIdentity(
    withoutScheduledRuns(opts.fetchChecks ?? defaultFetchChecks),
    required.workflows,
    pins,
  );
  const fetched = await fetchChecks(pr.mergeCommitSha, roots.executionRoot);
  if (!fetched.ok) return { ok: false, reason: fetched.reason, codeName: 'E_EVIDENCE_TOOL_FAILED' };

  // T12634 (review): a pull_request run on head H tested merge(H, base-at-run).
  // Tree equality alone is unsound — base can gain X, CI tests H+X, then base
  // reverts X and the merge still equals H's tree. Requiring the merge's
  // first parent to be an ANCESTOR of H closes it: base only advances, so
  // every base-at-run was already in H and the tested merge IS H. GitHub
  // deletes refs/pull/<n>/merge after merge, so H stands in for it.
  const cwd = roots.executionRoot;
  const treeOf = opts.treeOf ?? defaultTreeOf;
  const mergeTree = treeOf(pr.mergeCommitSha, cwd);
  const head = pr.headRefOid;
  const headTree = head ? treeOf(head, cwd) : null;
  const parent = (opts.firstParentOf ?? defaultFirstParentOf)(pr.mergeCommitSha, cwd);
  const treeEqualHead =
    !mainOnly &&
    head &&
    mergeTree !== null &&
    headTree !== null &&
    headTree === mergeTree &&
    parent !== null &&
    (opts.isAncestor ?? defaultIsAncestor)(parent, head, cwd)
      ? head
      : undefined;
  let checks = fetched.checks;
  const eventJobKeys = gateLists.flatMap((g) => {
    const jobs = ciChecks.jobs?.[g.key];
    return jobs && !Array.isArray(jobs) ? [`evidence.ciChecks.jobs.${g.key}`] : [];
  });
  let headChecksUnreadable = false;
  if (
    !mainOnly &&
    head &&
    head !== pr.mergeCommitSha &&
    (treeEqualHead || eventJobKeys.length > 0 || prRequired.length > 0)
  ) {
    const onHead = await fetchChecks(head, cwd);
    if (onHead.ok) checks = [...checks, ...onHead.checks];
    else headChecksUnreadable = true;
  }

  // D11295 (T15241): reuse the verified scope manifest already resolved by pr:
  // ONLY when its pin fingerprint still matches every pin field (`name`, `app`,
  // `workflow`, `artifact`, `codeRoots`, `allowBackfill`) of the current
  // `evidence.ciScopeGate` config; otherwise re-verify so tightened pins cannot
  // be bypassed by a stale cached or injected N/A receipt (AC4).
  let scopeManifest: CiScopeManifestRef | undefined =
    scopeGateConfig !== null &&
    pr.scopeManifest !== undefined &&
    scopeManifestMatchesPin(pr.scopeManifest, scopeGateConfig)
      ? pr.scopeManifest
      : undefined;
  if (scopeGateConfig && !scopeManifest) {
    const scopeRes = await resolveCiScopeManifest(
      {
        config: scopeGateConfig,
        executionRoot: cwd,
        repository: originRepoSlug(cwd),
        prNumber,
        ...(head ? { headSha: head } : {}),
        mergeCommitSha: pr.mergeCommitSha,
        changedPaths: pr.changedPaths,
        ...(pr.changedFilesError !== undefined ? { changedFilesError: pr.changedFilesError } : {}),
        mainOnly,
      },
      opts.scopeManifestDeps,
    );
    if (scopeRes.ok) {
      scopeManifest = scopeRes.ref;
    } else if (scopeRes.status !== 'missing') {
      // @sync-invariant none:input-shape failed/untrusted/unreadable/classifier-error scope gate fails closed before write
      return {
        ok: false,
        codeName: 'E_EVIDENCE_TESTS_FAILED',
        reason: `ci:${prNumber} scope gate "${scopeGateConfig.name}" failed verification: ${scopeRes.reason}`,
      };
    }
  }

  const docsOnlyDiff =
    pr.changedPaths.length > 0 &&
    pr.changedPaths.every((p) => isScopeDocsPath(p, scopeGateConfig?.codeRoots));
  const jobSpecs = docsOnlyDiff ? [] : gateJobSpecs(gateLists, ciChecks.jobs, pins);
  const pushUnmet =
    !docsOnlyDiff &&
    gateJobSpecs(
      gateLists.filter((g) => {
        const jobs = ciChecks.jobs?.[g.key];
        return jobs && !Array.isArray(jobs);
      }),
      ciChecks.jobs,
      pins,
    ).some((job) => !evaluateJobs(job.globs, checks, pr.mergeCommitSha, job.scope, 'push').ok);
  // The push stand-in search must see superseded merge checks despite an equal PR tree.
  const checkHead = pushUnmet ? undefined : treeEqualHead;
  let judgedChecks = evaluateMergeCommitChecks(judgedRequired, checks, pr.mergeCommitSha, {
    ...(treeEqualHead ? { treeEquivalentSha: treeEqualHead } : {}),
    ...(head && !mainOnly ? { prHeadSha: head } : {}),
    pins,
  });

  // D11295 (T15241): explicit `not-applicable` verdict from the verified
  // pinned scope gate for docs-only diffs outside every code root (never for
  // code, mixed, code-root, workflow-editing, or failed/cancelled/pending/unreadable runs).
  if (
    !judgedChecks.ok &&
    !headChecksUnreadable &&
    scopeGateConfig &&
    scopeManifest &&
    scopeManifest.classification === 'docs-only' &&
    !mainOnly &&
    docsOnlyDiff &&
    gateLists.every((g) => scopeManifest.gateVerdicts[g.gate] === 'not-applicable')
  ) {
    const observedBadRequired = checks.some((c) => {
      const qualified = c.workflowName && c.name ? `${c.workflowName} / ${c.name}` : undefined;
      const matchedReq = judgedRequired.find(
        (req) =>
          (req === c.name ||
            req === c.workflowName ||
            (qualified !== undefined && req === qualified)) &&
          pinMatch(c, pins[req]) !== 'mismatch',
      );
      if (!matchedReq) return false;
      if (c.headSha !== pr.mergeCommitSha && c.headSha !== head) return false;
      if (c.status.toLowerCase() !== 'completed') return true;
      const conc = (c.conclusion ?? '').toLowerCase();
      return conc !== 'success' && conc !== 'skipped' && conc !== 'neutral';
    });
    if (!observedBadRequired) {
      const gateChecks: { testsPassed?: string[]; qaPassed?: string[] } = {};
      for (const g of gateLists) gateChecks[g.gate] = [scopeGateConfig.name];
      return {
        ok: true,
        atom: {
          kind: 'ci',
          prNumber,
          mergeCommitSha: pr.mergeCommitSha,
          checks: [
            {
              name: scopeGateConfig.name,
              conclusion: 'not-applicable',
              sha: pr.mergeCommitSha,
              app: scopeManifest.app,
              workflow: scopeManifest.workflow,
              event: scopeManifest.event,
            },
          ],
          ...(mergeTree !== null ? { testedTree: mergeTree } : {}),
          scopeManifest,
          requiredSource: required.source.tier,
          taskId: context.task.id,
          gateChecks,
          ...(opts.componentPrNumber !== undefined
            ? { componentPrNumber: opts.componentPrNumber }
            : {}),
        },
      };
    }
  }
  // T12742: a merge-commit push run cancelled by a concurrency group (merges
  // landing back to back) may be stood in for by the first decisive green push
  // run on a later default-branch commit — only when the PR head's own
  // pull_request CI was green and nothing in between touched the PR's files
  // or a CI definition. That run proves the DESCENDANT's tree, not the merge's.
  let descendant:
    | {
        sha: string;
        range: string;
        prHeadSha?: string;
        inherited?: InheritedFailure[];
        nonTest?: Array<{ name: string; mergeRunId: number }>;
        untested?: UntestedJobFailure[];
        flakeFixed?: FlakeFix[];
        passedOver?: PassedOverRun[];
      }
    | undefined;
  let descendantReason: string | undefined;
  // T14434: set when only the walk refused, so the current-head run may stand in.
  let cleared: ClearedMerge | undefined;
  // T13846: a code task's gates need their jobs to have run, so the stand-in
  // must be a later main run where they did — not merely the first one whose
  // required checks are green (a scripts-only merge skips the test jobs).
  if ((!judgedChecks.ok || pushUnmet) && onDefault.ref !== null) {
    const found = await findGreenDescendant({
      ...(jobSpecs.length > 0 ? { jobs: jobSpecs } : {}),
      required: pushRequired,
      ...(eventChecks ? { prRequired } : {}),
      checks,
      mergeCommitSha: pr.mergeCommitSha,
      ...(checkHead ? { treeEquivalentSha: checkHead } : {}),
      pins,
      changedPaths: pr.changedPaths,
      ...(pr.headRefOid ? { prHeadSha: pr.headRefOid } : {}),
      ...(mainOnly ? { mainOnly: true } : {}),
      ref: onDefault.ref,
      cwd,
      fetchChecks,
      listDescendants: opts.listDescendants ?? listMainDescendants,
      touchingCommits: opts.touchingCommits ?? listPathTouchingMainCommits,
      missingPrHunk: opts.missingPrHunk ?? missingPrHunk,
      isAncestor: opts.isAncestor ?? defaultIsAncestor,
      firstParentOf: opts.firstParentOf ?? defaultFirstParentOf,
      fetchJobLog: opts.fetchJobLog ?? defaultFetchJobLog,
      fetchJobAnnotations: opts.fetchJobAnnotations ?? defaultFetchJobAnnotations,
      flakeFixProof:
        opts.flakeFixProof ?? defaultFlakeFixProof(roots.storeRoot, ghApi, { readOnly }),
      nextMainCommitAt: opts.nextMainCommitAt ?? defaultNextMainCommitAt,
    });
    if (found.ok) {
      const withDescendant = [...checks, ...found.checks];
      const rejudged = evaluateMergeCommitChecks(
        judgedRequired,
        withDescendant,
        pr.mergeCommitSha,
        {
          ...(checkHead ? { treeEquivalentSha: checkHead } : {}),
          ...(head && !mainOnly ? { prHeadSha: head } : {}),
          pins,
          descendantSha: found.sha,
          ...(found.inherited || found.nonTest || found.untested || found.flakeFixed
            ? { inheritedFailures: true }
            : {}),
        },
      );
      if (rejudged.ok) {
        checks = withDescendant;
        judgedChecks = rejudged;
        descendant = {
          sha: found.sha,
          range: found.range,
          ...(found.prHeadSha ? { prHeadSha: found.prHeadSha } : {}),
          ...(found.inherited ? { inherited: found.inherited } : {}),
          ...(found.nonTest ? { nonTest: found.nonTest } : {}),
          ...(found.untested ? { untested: found.untested } : {}),
          ...(found.flakeFixed ? { flakeFixed: found.flakeFixed } : {}),
          ...(found.passedOver ? { passedOver: found.passedOver } : {}),
        };
      } else {
        descendantReason = `later commit ${found.sha.slice(0, 12)} was green, but re-judging with it still fails: ${rejudged.reasons.join('; ')}`;
        cleared = found.cleared;
      }
    } else {
      descendantReason = found.reason;
      cleared = found.cleared;
    }
  }
  // T14032 (owner decision D11192): a workspace-wide change, which only a full
  // run speaks for, is stood in for by a green push run of every required
  // check on the default branch's current head, descending from the merge,
  // whatever the merge's own run concluded and whatever later commits touched:
  // that run tested the merged change as it is now (as the T13673 test-run
  // stand-in does).
  // T14434 (owner decision D11241, extending D11192): the same run stands in
  // for a scoped change too, when the walk above showed the merge commit's
  // failure is not the PR's and the PR head's own CI was green (`cleared`),
  // and every hunk the PR added is still there at the stand-in.
  let workspaceWide: string | undefined;
  let currentHead = false;
  let currentHeadReason: string | undefined;
  // Whether a later green head can still close this: the route applies and only its run is missing.
  let standInOpen = false;
  if (!judgedChecks.ok && onDefault.ref !== null) {
    const wide = docsOnlyDiff
      ? null
      : await (opts.workspaceWideReason ?? defaultWorkspaceWideReason)(cwd, pr.changedPaths);
    // D11241 asks that the PR head's own required CI was green: every required
    // check there, not only those the walk stood in for. A main-only PR has no
    // PR-head run to consult (T13174), so it never takes the scoped route.
    const scopedHead = wide === null ? cleared?.prHeadSha : undefined;
    const scoped = cleared && scopedHead ? { ...cleared, prHeadSha: scopedHead } : undefined;
    const redHead = scoped
      ? notGreenOnPrHead(
          required.workflows.filter((name) => pins[name]?.event !== 'push'),
          scoped.headChecks,
          scoped.prHeadSha,
          pins,
        )
      : null;
    const scopedLead = `the merge commit's run is not the PR's failure, so a green push run of the required checks on the current ${onDefault.ref} HEAD would stand in (D11241), but `;
    if (redHead !== null) {
      currentHeadReason = `${scopedLead}${redHead}: the PR head's own required CI was not green`;
    } else if (wide !== null || scoped) {
      const found = await findGreenCurrentHead({
        ...(jobSpecs.length > 0 ? { jobs: jobSpecs } : {}),
        required: pushRequired,
        ...(cleared?.untested ? { rerunJobs: infraClearedJobs(cleared.untested) } : {}),
        mergeCommitSha: pr.mergeCommitSha,
        pins,
        ref: onDefault.ref,
        cwd,
        fetchChecks,
        defaultBranchHead: opts.defaultBranchHead ?? defaultBranchHeadOf,
        changedBetween: opts.changedBetween ?? defaultChangedBetween,
        firstParentOf: opts.firstParentOf ?? defaultFirstParentOf,
        isAncestor: opts.isAncestor ?? defaultIsAncestor,
      });
      // The run that is accepted can sit on a parent of the tip (the tip
      // differs from it only in documentation, or CI's filter skipped it): the
      // PR's hunks must be intact at both.
      let missing: { at: string; hunk: string } | null = null;
      for (const at of found.ok && scoped ? new Set([found.sha, found.head]) : []) {
        const hunk = (opts.missingPrHunk ?? missingPrHunk)(
          pr.mergeCommitSha,
          at,
          pr.changedPaths,
          cwd,
        );
        if (hunk !== null) {
          missing = { at, hunk };
          break;
        }
      }
      const withHead = found.ok
        ? [...checks, ...found.checks, ...(scoped?.headChecks ?? [])]
        : checks;
      const rejudged =
        found.ok && missing === null
          ? evaluateMergeCommitChecks(judgedRequired, withHead, pr.mergeCommitSha, {
              ...(checkHead ? { treeEquivalentSha: checkHead } : {}),
              ...(head && !mainOnly ? { prHeadSha: head } : {}),
              pins,
              descendantSha: found.sha,
              currentHead: true,
            })
          : null;
      if (found.ok && rejudged?.ok) {
        checks = withHead;
        judgedChecks = rejudged;
        descendant = {
          sha: found.sha,
          range: found.range,
          ...(scoped?.prHeadSha || (eventChecks && !mainOnly && head)
            ? { prHeadSha: scoped?.prHeadSha ?? head }
            : {}),
          ...(scoped?.inherited ? { inherited: scoped.inherited } : {}),
          ...(scoped?.nonTest ? { nonTest: scoped.nonTest } : {}),
          ...(scoped?.untested ? { untested: scoped.untested } : {}),
        };
        if (wide !== null) workspaceWide = wide;
        else currentHead = true;
      } else {
        standInOpen = !found.ok;
        const why = !found.ok
          ? found.reason
          : missing !== null
            ? `the PR's change is no longer intact at ${missing.at.slice(0, 12)}: ${missing.hunk}`
            : `${found.sha.slice(0, 12)} was green, but re-judging with it still fails: ${rejudged && !rejudged.ok ? rejudged.reasons.join('; ') : ''}`;
        currentHeadReason =
          (wide !== null
            ? `the change is workspace-wide (${wide}), so a green push run of the required checks on the current ${onDefault.ref} HEAD would stand in (T14032), but `
            : scopedLead) + why;
      }
    }
  }
  if (!judgedChecks.ok) {
    // T14434: a check "not found" beside one that finished red never ran, so
    // only an unfinished run, or no run at all, is worth waiting for.
    const waiting =
      judgedChecks.reasons.some((r) => r.includes('pending')) ||
      judgedChecks.reasons.every((r) => /pending|not found|missing/.test(r));
    // T14434: name what still closes the task, never the atom just refused.
    const targeted = gateLists
      .map((g) =>
        g.gate === 'testsPassed'
          ? `a test-run covering ${TARGETED_RUN_COVERAGE}, for testsPassed`
          : "a qa-run of typecheck and lint over the change's roots (or tool:lint;tool:typecheck) for qaPassed",
      )
      .join(' and ');
    const next = waiting
      ? ''
      : standInOpen
        ? ` Next: ${CURRENT_HEAD_STAND_IN_OPEN}; verify again once ${onDefault.ref} HEAD's CI is green.`
        : ` Next: no later run stands in for it; on ${onDefault.ref} after the merge, record ${targeted}.`;
    const merge12 = pr.mergeCommitSha.slice(0, 12);
    // T14042: the decisive reason and the next step lead; the detail follows,
    // so a truncated refusal still says what to do.
    const lead = mainOnly
      ? `PR #${prNumber} edits the pinned workflow ${editedWorkflows.join(', ')}, so only main's push CI attests it (T13174)` +
        (waiting
          ? `: wait for the push run on ${merge12} (or a later main commit) to finish, then verify again. No local run is needed.`
          : `, and it is not green: ${judgedChecks.reasons[0]}.`)
      : `Required CI on PR #${prNumber}'s merge commit ${merge12} is not green: ${judgedChecks.reasons[0]}` +
        (waiting ? '; wait for it to finish, then verify again.' : '.');
    return {
      ok: false,
      codeName: 'E_EVIDENCE_TESTS_FAILED',
      reason:
        `${lead}${next}\n  Required checks (source: ${describeRequiredWorkflowsSource(required.source)}):\n  - ${judgedChecks.reasons.join('\n  - ')}` +
        (descendantReason ? `\n  No later main run stands in: ${descendantReason}` : '') +
        (currentHeadReason ? `\n  No current-HEAD run stands in: ${currentHeadReason}` : '') +
        '\n  When PR and main checks differ, set release.prRequiredWorkflows[].event to "pull_request" or "push" for each check.' +
        (eventChecks
          ? '\n  Event pins apply to check runs only; commit statuses carry no triggering event, so a status-only event pin is refused. Use a check run reporting the pinned event.' +
            '\n  A cancelled merge run is refused unless a qualifying descendant exists under the T12742 descendant rule (or the applicable current-HEAD rule).'
          : '') +
        (eventJobKeys.length
          ? `\n  Check the per-event job requirements: ${eventJobKeys.map((key) => `${key}.pullRequest and ${key}.push`).join('; ')}.`
          : ''),
    };
  }
  // Round 2 (skipped tests): the aggregate counts skipped jobs as a pass. For a
  // CODE task every configured job glob must have actually run and succeeded
  // in the pinned workflows; a docs/research task keeps the honest skip.
  // A PR whose whole diff is documentation had nothing for the test and
  // typecheck jobs to run on — the same judgement `pr:` makes when it refuses a
  // docs-only PR as a code task's implementation — so its skip is honest too.
  // Round 3: the DIFF alone decides — a task label is agent-editable
  // (`cleo update --labels docs`) and must never excuse skipped jobs.
  const isCode = !docsOnlyDiff;
  const jobsByGate: Record<string, string[]> = {};
  const filterSkipped: { testsPassed?: string[]; qaPassed?: string[] } = {};
  const fetchJobLog = opts.fetchJobLog ?? defaultFetchJobLog;
  let mergeNonTest: NonTestFailuresResult | undefined;
  if (isCode) {
    for (const g of gateLists) {
      const configured = ciChecks.jobs?.[g.key];
      const byEvent = configured && !Array.isArray(configured) ? configured : undefined;
      const globs = Array.isArray(configured) ? configured : byEvent?.push;
      const configKey = `evidence.ciChecks.jobs.${g.key}`;
      if (!globs?.length || (byEvent && !mainOnly && !byEvent.pullRequest.length)) {
        return {
          ok: false,
          codeName: 'E_EVIDENCE_INSUFFICIENT',
          reason:
            `ci:${prNumber} cannot attest ${g.gate} for code task ${context.task.id}: set ` +
            `${configKey}${byEvent ? (!globs?.length ? '.push' : '.pullRequest') : ''} to the job names that must run (e.g. "Unit Tests*"). ` +
            `When PR and main jobs differ, set ${configKey}.pullRequest and ${configKey}.push separately.`,
        };
      }
      const scopeWorkflows = (g.list ?? []).flatMap((n) =>
        pins[n]?.workflow ? [pins[n]!.workflow!] : [],
      );
      const app = (g.list ?? []).map((n) => pins[n]?.app).find((a) => a !== undefined);
      if (scopeWorkflows.length === 0) {
        return {
          ok: false,
          codeName: 'E_EVIDENCE_INSUFFICIENT',
          reason: `ci:${prNumber}: no workflow file is pinned for ${g.gate}'s checks, so its jobs cannot be scoped; add "workflow" to their release.prRequiredWorkflows entries.`,
        };
      }
      const scope = { ...(app !== undefined ? { app } : {}), workflows: scopeWorkflows };
      let judgedJobs = evaluateJobs(
        globs,
        checks,
        pr.mergeCommitSha,
        scope,
        byEvent ? 'push' : undefined,
      );
      if (!judgedJobs.ok) {
        // T13809: a job red only on the quarantine budget ran every test and
        // they all passed; for this gate it ran and succeeded.
        mergeNonTest ??= descendant?.nonTest
          ? { ok: true, jobs: descendant.nonTest }
          : await nonTestFailuresOn(
              checks,
              pr.mergeCommitSha,
              required.workflows,
              pins,
              fetchJobLog,
              cwd,
            );
        if (mergeNonTest.ok) {
          const passed = new Set(mergeNonTest.jobs.map((j) => j.mergeRunId));
          const asRun = checks.map((c) => (passed.has(c.id) ? { ...c, conclusion: 'success' } : c));
          const onMerge = evaluateJobs(
            globs,
            asRun,
            pr.mergeCommitSha,
            scope,
            byEvent ? 'push' : undefined,
          );
          if (onMerge.ok) judgedJobs = onMerge;
        }
      }
      if (!judgedJobs.ok && treeEqualHead && !mainOnly && !byEvent) {
        const onHead = evaluateJobs(globs, checks, treeEqualHead, scope, 'pull_request');
        if (onHead.ok) judgedJobs = onHead;
      }
      if (!judgedJobs.ok && descendant) {
        // T12742: the stand-in's jobs, and the PR head's own pull_request jobs.
        const onDescendant = evaluateJobs(globs, checks, descendant.sha, scope, 'push');
        if (byEvent || !descendant.prHeadSha) {
          // Per-event head jobs are checked below; main-only never consults them.
          if (onDescendant.ok) judgedJobs = onDescendant;
        } else {
          const onPrHead = evaluateJobs(globs, checks, descendant.prHeadSha, scope, 'pull_request');
          if (onDescendant.ok && onPrHead.ok) judgedJobs = onDescendant;
          else if (!onPrHead.ok) judgedJobs = onPrHead;
        }
      }
      // T14260: required jobs CI's own change filter skipped, on a diff
      // outside the package code roots, with the required checks green.
      let skipNote = '';
      if (!judgedJobs.ok) {
        const skip = evaluateFilterSkippedJobs(
          globs,
          pr.changedPaths,
          byEvent ? checks.filter((c) => c.event === 'push') : checks,
          descendant?.sha ?? pr.mergeCommitSha,
          scope,
        );
        if (skip.ok) {
          judgedJobs = { ok: true, jobs: skip.jobs };
          filterSkipped[g.gate] = skip.skipped;
        } else skipNote = `\n  A filter skip does not stand in: ${skip.reason}`;
      }
      let failedKey = byEvent ? `${configKey}.push` : configKey;
      if (byEvent && !mainOnly) {
        const onPrHead = evaluateJobs(
          byEvent.pullRequest,
          checks,
          head ?? '',
          scope,
          'pull_request',
        );
        if (!onPrHead.ok) {
          judgedJobs = onPrHead;
          failedKey = `${configKey}.pullRequest`;
        } else if (judgedJobs.ok) {
          judgedJobs = { ok: true, jobs: [...onPrHead.jobs, ...judgedJobs.jobs] };
        }
      }
      if (!judgedJobs.ok) {
        const pendingPush =
          byEvent &&
          failedKey.endsWith('.push') &&
          (g.list ?? []).some((name) => {
            const verdict = judgeOnSha(
              checks.filter((c) => c.name === name && pinMatches(c, pins[name])),
              descendant?.sha ?? pr.mergeCommitSha,
              'push',
            );
            return !verdict.ok && verdict.verdict.startsWith('pending');
          });
        return {
          ok: false,
          codeName: 'E_EVIDENCE_TESTS_FAILED',
          reason:
            `${g.gate} for code task ${context.task.id} needs its jobs to have run on PR #${prNumber}:\n  - ` +
            judgedJobs.reasons.join('\n  - ') +
            skipNote +
            `\n  Check ${failedKey}.` +
            (byEvent && (pendingPush || judgedJobs.reasons.some((r) => r.includes(': pending (')))
              ? `\n  The ${failedKey.endsWith('.pullRequest') ? 'PR-head pull_request' : 'main push'} run is pending; wait for it to finish, then verify again.`
              : '') +
            (!byEvent
              ? ` When PR and main jobs differ, set ${configKey}.pullRequest and ${configKey}.push separately.`
              : ''),
        };
      }
      jobsByGate[g.gate] = judgedJobs.jobs;
    }
  }
  const gateChecks: { testsPassed?: string[]; qaPassed?: string[] } = {};
  for (const g of gateLists)
    gateChecks[g.gate] = [
      ...(g.list ?? []).filter((name) => !mainOnly || pins[name]?.event !== 'pull_request'),
      ...(jobsByGate[g.gate] ?? []),
    ];
  return {
    ok: true,
    atom: {
      kind: 'ci',
      prNumber,
      mergeCommitSha: pr.mergeCommitSha,
      checks: judgedChecks.checks,
      ...(eventChecks && !mainOnly
        ? {
            pullRequestChecks: [
              ...prRequired,
              ...judgedChecks.checks
                .filter(
                  (c) =>
                    pins[c.name]?.event === undefined &&
                    (currentHead || (!workspaceWide && c.sha === descendant?.sha)),
                )
                .map((c) => c.name),
            ],
          }
        : {}),
      ...(mergeTree !== null ? { testedTree: mergeTree } : {}),
      ...(descendant
        ? {
            descendantSha: descendant.sha,
            descendantRange: descendant.range,
            ...(descendant.prHeadSha ? { descendantPrHeadSha: descendant.prHeadSha } : {}),
            ...(descendant.inherited ? { inheritedFailures: descendant.inherited } : {}),
            ...(descendant.nonTest ? { nonTestFailures: descendant.nonTest } : {}),
            ...(descendant.untested ? { untestedFailures: descendant.untested } : {}),
            ...(descendant.flakeFixed
              ? {
                  flakeFixedFailures: descendant.flakeFixed.map((f) => ({
                    name: f.job,
                    mergeRunId: f.mergeRunId,
                    ...(f.project ? { project: f.project } : {}),
                    file: f.file,
                    test: f.title,
                    proofPr: f.proofPr,
                    proofTask: f.proofTask,
                    proofMergeSha: f.proofMergeSha,
                  })),
                }
              : {}),
            ...(descendant.passedOver ? { passedOverRuns: descendant.passedOver } : {}),
          }
        : {}),
      ...(workspaceWide ? { workspaceWide } : {}),
      ...(currentHead ? { currentHead: true } : {}),
      ...(mainOnly ? { mainOnly: true } : {}),
      ...(Object.keys(filterSkipped).length > 0 ? { filterSkippedJobs: filterSkipped } : {}),
      ...(scopeManifest !== undefined ? { scopeManifest } : {}),
      requiredSource: required.source.tier,
      taskId: context.task.id,
      gateChecks,
      ...(opts.componentPrNumber !== undefined
        ? { componentPrNumber: opts.componentPrNumber }
        : {}),
    },
  };
}
