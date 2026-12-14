/**
 * `cleo release open` — Phase 3 verb of the new release pipeline.
 *
 * Consumes the plan file at `.cleo/release/<version>.plan.json` (written by
 * {@link releasePlan} in T9525) and dispatches the `release-prepare.yml`
 * GitHub Actions workflow via `gh workflow run`. UPDATEs the `releases`
 * row's `status` to `pr-opened` and persists the resolved workflow run URL
 * into `releases.workflow_run_url`.
 *
 * This verb is **side-effectful** — it shells out to `gh` and writes one
 * row to the `releases` table. It does NOT push commits, mutate any
 * source files, or invoke npm/cargo publish.
 *
 * Implements SPEC-T9345 §4.3 (R-050 through R-071):
 *
 *   - R-050 .. R-053 — pre-condition gates (plan exists, releases status,
 *     gh auth, workflow file).
 *   - R-060 .. R-062 — side effects (gh workflow run + DB update; optional
 *     plan-commit when `--commit-plan` is supplied).
 *   - R-070 .. R-071 — post-conditions (status='pr-opened', workflow_run_url
 *     is a valid gh run URL).
 *
 * All `gh` and `git` subprocesses run with a 60s timeout per task rules,
 * except the `--watch` wait, bounded by {@link RELEASE_WATCH_TIMEOUT_MS}.
 *
 * @task T9530
 * @epic T9494
 * @adr ADR-T9345
 * @spec .cleo/rcasd/T9345/research/SPEC-T9345-release-pipeline-v2.md §4.3
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineResult } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import {
  E_GH_NOT_AUTHENTICATED,
  E_INVALID_STATE,
  E_PLAN_NOT_FOUND,
  E_RELEASE_PLAN_INVALID,
  E_RELEASE_SMOKE_MISSING,
  E_WORKFLOW_NOT_FOUND,
  ExitCode,
} from '@cleocode/contracts/exit-codes.js';
import { safeParseReleasePlan } from '@cleocode/contracts/release/plan.js';
import { boundedExecOptions } from '@cleocode/paths';
import { and, eq, notInArray } from 'drizzle-orm';
import { getLogger } from '../logger.js';
import { getProjectRoot } from '../paths.js';
import { RELEASE_STATUSES } from '../store/schema/provenance/releases.js';
import { getDb } from '../store/sqlite.js';
import { RELEASE_ABSORBING_STATUSES } from '../store/sync/merge/rules.js';
import { releases } from '../store/tasks-schema.js';
import { runGitWithLockRetry } from './engine-ops.js';
import {
  decidePreflightSkips,
  PREFLIGHT_IN_FLIGHT_WAIT_MS,
  type PreflightSkipDecision,
  retargetPreflightSkips,
} from './preflight-skip.js';
import { releaseSmokeCheck, releaseSmokeFix } from './smoke-receipt.js';

const log = getLogger('release:open');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default subprocess timeout for git/gh calls (60s per task rules). */
const SUBPROCESS_TIMEOUT_MS = 60_000;

/**
 * Default bound on `gh run watch` under `--watch` (T14684): 120 minutes.
 *
 * The 60s subprocess default SIGKILLed every watch of a healthy release.
 * `release-prepare.yml`'s longest job chain is 93 minutes of job timeouts
 * (dispatch-preconditions 3 + preflight-test 60 + prepare 20 +
 * cleanup-on-failure 10); the rest is runner-queue margin. A hung watch is
 * still killed at this bound.
 */
export const RELEASE_WATCH_TIMEOUT_MS = 120 * 60_000;

/** Relative location of the plan file. */
const PLAN_DIR_REL = '.cleo/release';

/** Relative location of the dispatched workflow file. */
const WORKFLOW_DIR_REL = '.github/workflows';

/** Default workflow file name dispatched by `cleo release open`. */
export const DEFAULT_OPEN_WORKFLOW = 'release-prepare.yml' as const;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Options accepted by {@link releaseOpen}.
 *
 * @task T9530
 */
export interface ReleaseOpenOptions {
  /** The release version, e.g. `v2026.6.0`. Required positional input. */
  version: string;
  /** Workflow file name to dispatch. Defaults to `release-prepare.yml`. */
  workflow?: string;
  /** When true, poll `gh run watch` until the run reaches a terminal state. */
  watch?: boolean;
  /**
   * Bound on the `--watch` wait in milliseconds. Defaults to
   * {@link RELEASE_WATCH_TIMEOUT_MS}; size it to the dispatched workflow.
   */
  watchTimeoutMs?: number;
  /**
   * When true, commit the plan file to the active branch before dispatching.
   *
   * T12092: the claim this doc used to carry — "the workflow can re-derive the
   * plan from `releases` + tasks.db" — is false. `.cleo/cleo.db` is gitignored
   * (ADR-013 §9), so a runner has no task store and `cleo release plan` cannot
   * run there. Committing the plan is the only way a task- or epic-scoped
   * release can be planned.
   *
   * gh#1375: committing is necessary and NOT sufficient. The plan has to reach
   * the branch `workflow_dispatch` checks out, and this module never pushes —
   * so `releaseOpen` verifies the plan's presence and content on that remote
   * ref and refuses before dispatching rather than after a full preflight.
   */
  commitPlan?: boolean;
  /**
   * Epic task ID forwarded to the workflow's `epic` input (T12089).
   *
   * The workflow regenerates the plan when no `plan-blob-sha256` is supplied,
   * and `cleo release plan` REQUIRES a scope — so without this (or
   * {@link tasks}) the dispatched run dies at "Prepare bump-PR" after a full
   * green preflight.
   */
  epic?: string;
  /**
   * Comma-separated task IDs forwarded to the workflow's `tasks` input (T12089).
   *
   * Use for a task-scoped release, where an epic would drag in sibling tasks
   * that legitimately have no evidence yet and fail the plan with
   * `E_EVIDENCE_INSUFFICIENT`.
   */
  tasks?: string;
  /**
   * T13825: dispatch `release-prepare` on this branch instead of the default
   * branch — the single release PR's `release/plan-<version>` branch, which
   * holds the plan and CHANGELOG.md in one commit on top of the default
   * branch's HEAD. The workflow cuts `release/<version>` from it, so the bump
   * PR carries the plan too. Implies no local plan commit; the plan must
   * already be on `origin/<ref>` with the local plan's exact bytes. Preflight
   * skips carry over only when the branch adds release-plan files alone
   * ({@link retargetPreflightSkips}).
   */
  ref?: string;
  /**
   * Project root override. Defaults to the canonical project root resolved
   * via {@link getProjectRoot} (walks up from `process.cwd()` for monorepo
   * subdir invocations; honours `CLEO_ROOT` / `CLEO_PROJECT_ROOT`).
   *
   * @task T9583
   */
  projectRoot?: string;
}

/**
 * Data payload returned by {@link releaseOpen} on success.
 *
 * @task T9530
 */
export interface ReleaseOpenResult {
  /** The version dispatched (matches input). */
  version: string;
  /** The GitHub Actions run URL recorded into `releases.workflow_run_url`. */
  workflowRunUrl: string;
  /** True iff `--watch` was supplied (caller waited for the run). */
  watching: boolean;
  /** True iff this invocation was a no-op because status was already `pr-opened`. */
  idempotent?: boolean;
  /**
   * The run already recorded for this version, when there was one (T14077):
   * its status and conclusion as GitHub reports them, and whether this call
   * dispatched a new run because it failed or was cancelled.
   */
  priorRun?: PriorReleaseRun;
  /**
   * Plan file sha256. Forwarded as the workflow's `plan-blob-sha256` input
   * once the same bytes are verified on the dispatch branch (T12092, T13050);
   * a dispatch never goes out without it.
   */
  planBlobSha256: string;
  /**
   * Which `release-prepare` preflight test suites this dispatch asked the
   * workflow to skip, the commit that decision was verified against, and why.
   * Absent on an idempotent no-op (nothing was dispatched).
   */
  preflight?: PreflightSkipDecision;
}

/**
 * The release-prepare run already recorded for a version (T14077).
 *
 * @task T14077
 */
export interface PriorReleaseRun {
  /** The recorded `workflow_run_url`. */
  url: string;
  /** `queued`, `in_progress`, `completed`, …; `null` when GitHub could not be asked. */
  status: string | null;
  /** `success`, `failure`, `cancelled`, …; `null` while running or when unknown. */
  conclusion: string | null;
  /** Whether this call dispatched a new run because the recorded one failed or was cancelled. */
  redispatched: boolean;
}

/** Conclusions of a finished run that a re-invocation dispatches again (T14077). */
const REDISPATCH_CONCLUSIONS: ReadonlySet<string> = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'startup_failure',
]);

// ---------------------------------------------------------------------------
// Helpers — subprocess wrappers (mockable in tests)
// ---------------------------------------------------------------------------

/**
 * Internal handle to subprocess runners. Public via {@link __test__} so unit
 * tests can swap out the real `gh` / `git` callers without `vi.mock` plumbing.
 *
 * @internal
 */
export interface ReleaseOpenRunner {
  /**
   * Run `gh <args>` and return trimmed stdout. Throws on non-zero exit or when
   * `timeoutMs` (default 60s) elapses.
   */
  runGh: (args: readonly string[], cwd: string, timeoutMs?: number) => string;
  /** Test whether `gh auth status` exits 0. Returns the boolean directly. */
  checkGhAuth: (cwd: string) => boolean;
}

/**
 * Default runner — invokes the real `gh` binary on PATH with a 60s timeout.
 *
 * @internal
 */
function makeDefaultRunner(): ReleaseOpenRunner {
  return {
    runGh: (args, cwd, timeoutMs) =>
      execFileSync(
        'gh',
        [...args],
        boundedExecOptions({
          cwd,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: timeoutMs ?? SUBPROCESS_TIMEOUT_MS,
          maxBuffer: 16 * 1024 * 1024,
        }),
      ).trim(),
    checkGhAuth: (cwd) => {
      try {
        execFileSync(
          'gh',
          ['auth', 'status'],
          boundedExecOptions({
            cwd,
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: SUBPROCESS_TIMEOUT_MS,
          }),
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers — pre-condition validators
// ---------------------------------------------------------------------------

/**
 * R-050: load and validate the plan file at
 * `.cleo/release/<version>.plan.json`.
 *
 * Returns the raw JSON body (for sha256 hashing) AND the parsed plan, or an
 * `E_PLAN_NOT_FOUND` / `E_RELEASE_PLAN_INVALID` envelope on failure.
 *
 * @internal
 */
function loadPlanForOpen(
  version: string,
  projectRoot: string,
): EngineResult<{ rawBody: string; planPath: string }> {
  const planPath = join(projectRoot, PLAN_DIR_REL, `${version}.plan.json`);
  if (!existsSync(planPath)) {
    return engineError<{ rawBody: string; planPath: string }>(
      E_PLAN_NOT_FOUND,
      `Release plan not found at ${planPath}`,
      {
        exitCode: ExitCode.NOT_FOUND,
        fix: `cleo release plan ${version} --epic <id>`,
        details: { planPath, version },
      },
    );
  }
  let rawBody: string;
  try {
    rawBody = readFileSync(planPath, 'utf-8');
  } catch (err) {
    return engineError<{ rawBody: string; planPath: string }>(
      E_RELEASE_PLAN_INVALID,
      `Failed to read plan at ${planPath}: ${err instanceof Error ? err.message : String(err)}`,
      {
        exitCode: ExitCode.FILE_ERROR,
        fix: 'Inspect the plan file permissions and re-run',
        details: { planPath },
      },
    );
  }
  return validatePlanBody(rawBody, planPath, planPath, version);
}

/**
 * Parse and schema-validate a plan body read from `source` (the local file, or
 * the dispatch branch's copy: T13050).
 *
 * @internal
 */
function validatePlanBody(
  rawBody: string,
  planPath: string,
  source: string,
  version: string,
): EngineResult<{ rawBody: string; planPath: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch (err) {
    return engineError<{ rawBody: string; planPath: string }>(
      E_RELEASE_PLAN_INVALID,
      `Plan file at ${source} is not valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Re-run cleo release plan ${version} --epic <id>`,
        details: { planPath: source },
      },
    );
  }
  const validation = safeParseReleasePlan(parsed);
  if (!validation.success) {
    return engineError<{ rawBody: string; planPath: string }>(
      E_RELEASE_PLAN_INVALID,
      `Plan schema validation failed for ${source}`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Re-run cleo release plan ${version} --epic <id>`,
        details: { planPath: source, issues: validation.error.issues },
      },
    );
  }
  return engineSuccess({ rawBody, planPath });
}

/**
 * R-053: assert the workflow file exists under `.github/workflows/`.
 *
 * @internal
 */
function assertWorkflowFile(
  workflow: string,
  projectRoot: string,
): EngineResult<{ workflowPath: string }> {
  const workflowPath = join(projectRoot, WORKFLOW_DIR_REL, workflow);
  if (!existsSync(workflowPath)) {
    return engineError<{ workflowPath: string }>(
      E_WORKFLOW_NOT_FOUND,
      `Workflow file '${workflow}' not found at ${workflowPath}`,
      {
        exitCode: ExitCode.NOT_FOUND,
        fix: `Ensure '${workflow}' is committed to ${WORKFLOW_DIR_REL}/`,
        details: { workflow, workflowPath },
      },
    );
  }
  return engineSuccess({ workflowPath });
}

// ---------------------------------------------------------------------------
// Helpers — workflow dispatch + run URL resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the most recent workflow run URL for the given workflow file after
 * dispatch. Returns the URL string or `null` if `gh run list` yields nothing.
 *
 * Polls up to {@link maxAttempts} times because `gh workflow run` returns
 * BEFORE the run is registered in `gh run list` (the API has a small lag).
 *
 * @internal
 */
function resolveLatestRunUrl(
  workflow: string,
  cwd: string,
  runner: ReleaseOpenRunner,
  maxAttempts = 5,
): string | null {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const raw = runner.runGh(
        ['run', 'list', '--workflow', workflow, '--limit', '1', '--json', 'url,databaseId,status'],
        cwd,
      );
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const first = parsed[0];
        if (
          first !== null &&
          typeof first === 'object' &&
          'url' in first &&
          typeof first.url === 'string' &&
          first.url.length > 0
        ) {
          return first.url;
        }
      }
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err), attempt, workflow },
        'gh run list attempt failed; retrying',
      );
    }
    // Bounded backoff — total worst case ~1.5s across all attempts.
    if (attempt < maxAttempts - 1) {
      const waitMs = 100 * 2 ** attempt;
      const end = Date.now() + waitMs;
      while (Date.now() < end) {
        /* tight wait — synchronous to keep this function callable in non-async contexts */
      }
    }
  }
  return null;
}

/**
 * The status and conclusion of a recorded run (T14077), from
 * `gh run view <id> --json status,conclusion`; `null` when the URL names no
 * run id or GitHub cannot be asked (then the caller stays idempotent).
 *
 * @internal
 */
function readRunState(
  url: string,
  cwd: string,
  runner: ReleaseOpenRunner,
): { status: string | null; conclusion: string | null } | null {
  const id = /\/actions\/runs\/(\d+)/.exec(url)?.[1];
  if (id === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(
      runner.runGh(['run', 'view', id, '--json', 'status,conclusion'], cwd, 15_000),
    );
    if (parsed === null || typeof parsed !== 'object') return null;
    const field = (name: string): string | null => {
      const v = (parsed as Record<string, unknown>)[name];
      return typeof v === 'string' && v.length > 0 ? v : null;
    };
    return { status: field('status'), conclusion: field('conclusion') };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Helpers — DB UPDATE
// ---------------------------------------------------------------------------

/**
 * UPDATE the `releases` row to `status='pr-opened'` and persist the
 * resolved workflow run URL (R-061 + R-070 + R-071).
 *
 * @internal
 */
async function updateReleaseRow(
  version: string,
  workflowRunUrl: string,
  projectRoot: string,
): Promise<void> {
  const db = await getDb(projectRoot);
  await db
    .update(releases)
    .set({
      status: 'pr-opened',
      workflowRunUrl,
      prOpenedAt: new Date().toISOString(),
    })
    // T13619: never move a shipped row back to pr-opened, even if it shipped
    // (or a peer's shipped status was applied) after the planned check above.
    .where(
      and(
        eq(releases.version, version),
        notInArray(
          releases.status,
          RELEASE_STATUSES.filter((s) => RELEASE_ABSORBING_STATUSES.includes(s)),
        ),
      ),
    )
    .run();
}

/**
 * Read the current status + workflow_run_url of the releases row for a version.
 *
 * @internal
 */
async function readReleaseStatus(
  version: string,
  projectRoot: string,
): Promise<{ status: string; workflowRunUrl: string | null } | null> {
  const db = await getDb(projectRoot);
  const rows = await db
    .select({ status: releases.status, workflowRunUrl: releases.workflowRunUrl })
    .from(releases)
    .where(eq(releases.version, version))
    .all();
  const row = rows[0];
  if (!row) return null;
  return { status: row.status, workflowRunUrl: row.workflowRunUrl };
}

// ---------------------------------------------------------------------------
// Helpers — plan commit (--commit-plan)
// ---------------------------------------------------------------------------

/**
 * R-062: commit the plan file to the active branch when `--commit-plan` is
 * supplied.
 *
 * T12092: the old doc claimed "the workflow can re-derive the plan envelope
 * from `releases` + tasks.db without it". It cannot. `.cleo/tasks.db` is
 * deliberately gitignored (ADR-013 §9 — committing it is the T5158 data-loss
 * vector), so a CI runner has NO task database and `cleo release plan --tasks
 * …` exits 4 (`E_NOT_FOUND`) there. Committing the plan is therefore the ONLY
 * way a task- or epic-scoped release can be planned, not an optional extra.
 *
 * The plan lives under `.cleo/`, which is gitignored, so staging REQUIRES
 * `-f`. Without it `git add` refuses the path and this function committed
 * nothing while reporting success.
 *
 * @internal
 */
function toRepoRelative(planPath: string, projectRoot: string): string {
  return planPath.startsWith(projectRoot)
    ? planPath.slice(projectRoot.length).replace(/^\/+/, '')
    : planPath;
}

/**
 * Resolve the branch `workflow_dispatch` will check out.
 *
 * A `workflow_dispatch` with no explicit ref runs against the repository's
 * DEFAULT branch, so that — not the caller's current branch — is where the
 * plan file has to be. Prefer GitHub's own answer; fall back to the local
 * `origin/HEAD` symref when `gh` cannot answer.
 *
 * @internal
 */
function resolveDispatchBranch(runner: ReleaseOpenRunner, projectRoot: string): string | null {
  try {
    const name = runner
      .runGh(
        ['repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'],
        projectRoot,
      )
      .trim();
    if (name !== '') return name;
  } catch {
    // fall through to the local symref
  }
  try {
    const ref = runGitWithLockRetry(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: SUBPROCESS_TIMEOUT_MS,
    }).trim();
    return ref.startsWith('origin/') ? ref.slice('origin/'.length) : ref || null;
  } catch {
    return null;
  }
}

/**
 * gh#1375: read the plan blob as it exists on the remote dispatch branch.
 *
 * Returns `null` when the path is absent there — which is the state a local
 * `--commit-plan` leaves behind, because `commitPlanFile` commits and there is
 * no push anywhere in this module.
 *
 * @internal
 */
function readPlanBlobOnRemote(relPath: string, projectRoot: string, branch: string): Buffer | null {
  try {
    runGitWithLockRetry(['fetch', '--quiet', 'origin', branch], {
      cwd: projectRoot,
      stdio: 'pipe',
      timeout: SUBPROCESS_TIMEOUT_MS,
    });
  } catch {
    // A failed fetch leaves the remote-tracking ref stale rather than absent;
    // the cat-file below still answers, just against older data. Reporting
    // "absent" from a stale ref is the safe direction — it refuses, it does
    // not dispatch.
  }
  try {
    // No `encoding`, so this is the raw blob: the workflow hashes bytes.
    return execFileSync(
      'git',
      ['cat-file', 'blob', `origin/${branch}:${relPath}`],
      boundedExecOptions({
        cwd: projectRoot,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: SUBPROCESS_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch {
    return null;
  }
}

function commitPlanFile(planPath: string, version: string, projectRoot: string): void {
  // Stage the plan file. Use a relative path so git accepts it inside the worktree.
  const relPath = toRepoRelative(planPath, projectRoot);
  // `-f`: the plan lives under the gitignored `.cleo/`, so a plain `git add`
  // refuses it ("use -f if you really want to add them") and the commit below
  // would then have nothing staged.
  runGitWithLockRetry(['add', '-f', relPath], {
    cwd: projectRoot,
    encoding: 'utf-8',
    stdio: 'pipe',
    timeout: SUBPROCESS_TIMEOUT_MS,
  });
  runGitWithLockRetry(
    ['commit', '-m', `chore(release): attach plan for ${version}`, '--', relPath],
    {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      timeout: SUBPROCESS_TIMEOUT_MS,
    },
  );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Dispatch the `release-prepare.yml` workflow for the given version and
 * UPDATE the `releases` row to `status='pr-opened'`.
 *
 * Idempotency: if the row is ALREADY at `status='pr-opened'` AND has a
 * non-null `workflow_run_url`, the verb is a no-op modulo `meta.idempotent=true`
 * (returns the existing URL without re-dispatching) while that run is queued,
 * running or succeeded. When the recorded run finished with `failure`,
 * `cancelled`, `timed_out` or `startup_failure`, it dispatches again (T14077).
 * Either way `priorRun` reports the recorded run's status and conclusion.
 *
 * @example
 * ```ts
 * const result = await releaseOpen({ version: 'v2026.6.0' });
 * if (result.success) {
 *   console.log(`Dispatched: ${result.data.workflowRunUrl}`);
 * }
 * ```
 *
 * @task T9530
 */
export async function releaseOpen(
  opts: ReleaseOpenOptions,
  runnerOverride?: ReleaseOpenRunner,
): Promise<EngineResult<ReleaseOpenResult>> {
  const projectRoot = getProjectRoot(opts.projectRoot);
  const workflow = opts.workflow ?? DEFAULT_OPEN_WORKFLOW;
  const watch = opts.watch === true;
  // T12309: the workflow's regenerate branch cannot work for a task- or
  // epic-scoped release. It runs `cleo release plan --tasks …` ON THE RUNNER,
  // and the task store (`.cleo/cleo.db`) is deliberately untracked — ADR-013 §9
  // Runtime Data Safety — so the checkout has zero tasks and the command exits
  // `E_NOT_FOUND: One or more --tasks IDs were not found`. It does so at
  // "Prepare bump-PR", i.e. AFTER lint, typecheck, both test shards and build
  // have all gone green, so the entire cost of an impossible dispatch is paid
  // before the impossibility is visible.
  //
  // The committed-plan branch is the one that can succeed, so it is now the
  // default. `--no-commit-plan` remains for a caller who has arranged the plan
  // some other way; it is opt-OUT of the working path rather than opt-in.
  const ref = opts.ref !== undefined && opts.ref !== '' ? opts.ref : undefined;
  // T13825: a plan branch already carries the plan; a local commit would only
  // strand it on whatever branch this checkout has.
  const commitPlan = ref === undefined && opts.commitPlan !== false;
  const runner: ReleaseOpenRunner = runnerOverride ?? makeDefaultRunner();

  // ── R-050: plan file must exist + parse + schema-validate ─────────────
  // T13050: `--no-commit-plan` dispatches the plan already on the dispatch
  // branch (merged through a plan PR), so a checkout that has not pulled it
  // reads that copy instead of refusing; the guard below still checks it.
  let planLoad = loadPlanForOpen(opts.version, projectRoot);
  let dispatchBranch: string | null = ref ?? null;
  /** The dispatch branch's plan bytes, when the fallback read them (reused by the guard). */
  let remotePlan: Buffer | null = null;
  if (!planLoad.success && !commitPlan && planLoad.error.code === E_PLAN_NOT_FOUND) {
    dispatchBranch ??= resolveDispatchBranch(runner, projectRoot);
    const relPath = `${PLAN_DIR_REL}/${opts.version}.plan.json`;
    const remote =
      dispatchBranch === null ? null : readPlanBlobOnRemote(relPath, projectRoot, dispatchBranch);
    if (remote !== null) {
      remotePlan = remote;
      planLoad = validatePlanBody(
        remote.toString('utf-8'),
        join(projectRoot, relPath),
        `origin/${dispatchBranch}:${relPath}`,
        opts.version,
      );
    }
  }
  if (!planLoad.success) {
    return engineError<ReleaseOpenResult>(planLoad.error.code, planLoad.error.message, {
      exitCode: planLoad.error.exitCode,
      fix: planLoad.error.fix,
      details: planLoad.error.details,
    });
  }
  const { rawBody, planPath } = planLoad.data;
  // The workflow hashes the file's bytes: hash those whenever we hold them.
  const planBlobSha256 = createHash('sha256')
    .update(remotePlan ?? rawBody)
    .digest('hex');

  // ── R-051: releases.status MUST be 'planned' (or already pr-opened ⇒ idempotent) ──
  const current = await readReleaseStatus(opts.version, projectRoot);
  if (!current) {
    return engineError<ReleaseOpenResult>(
      E_INVALID_STATE,
      `No releases row for version '${opts.version}'; run cleo release plan first`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `cleo release plan ${opts.version} --epic <id>`,
        details: {
          version: opts.version,
          currentStatus: null,
          expectedStatus: ['planned'],
        },
      },
    );
  }

  // Idempotency short-circuit: already opened, unless the recorded run failed
  // or was cancelled (T14077): then it is dispatched again.
  let priorRun: PriorReleaseRun | undefined;
  if (current.status === 'pr-opened' && current.workflowRunUrl) {
    const state = readRunState(current.workflowRunUrl, projectRoot, runner);
    const failed =
      state?.status === 'completed' &&
      state.conclusion !== null &&
      REDISPATCH_CONCLUSIONS.has(state.conclusion);
    priorRun = {
      url: current.workflowRunUrl,
      status: state?.status ?? null,
      conclusion: state?.conclusion ?? null,
      redispatched: failed,
    };
    if (!failed) {
      log.info(
        { version: opts.version, priorRun },
        'release.open: idempotent re-invocation; status already pr-opened',
      );
      return engineSuccess<ReleaseOpenResult>({
        version: opts.version,
        workflowRunUrl: current.workflowRunUrl,
        watching: false,
        idempotent: true,
        planBlobSha256,
        priorRun,
      });
    }
    log.warn(
      { version: opts.version, priorRun },
      `release.open: the recorded run concluded ${priorRun.conclusion}; dispatching again`,
    );
  }

  if (current.status !== 'planned' && priorRun?.redispatched !== true) {
    return engineError<ReleaseOpenResult>(
      E_INVALID_STATE,
      `releases.status for '${opts.version}' is '${current.status}'; expected 'planned'`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix:
          current.status === 'pr-merged' || current.status === 'published'
            ? `Use cleo release reconcile ${opts.version} for the post-publish flow`
            : `Reset the release with cleo release cancel ${opts.version} OR start a fresh plan`,
        details: {
          version: opts.version,
          currentStatus: current.status,
          expectedStatus: ['planned'],
        },
      },
    );
  }

  // ── R-053: workflow file must exist ───────────────────────────────────
  const workflowCheck = assertWorkflowFile(workflow, projectRoot);
  if (!workflowCheck.success) {
    return engineError<ReleaseOpenResult>(workflowCheck.error.code, workflowCheck.error.message, {
      exitCode: workflowCheck.error.exitCode,
      fix: workflowCheck.error.fix,
      details: workflowCheck.error.details,
    });
  }

  // ── R-052: gh auth must succeed ───────────────────────────────────────
  if (!runner.checkGhAuth(projectRoot)) {
    return engineError<ReleaseOpenResult>(
      E_GH_NOT_AUTHENTICATED,
      'GitHub CLI is not authenticated (gh auth status exited non-zero)',
      {
        exitCode: ExitCode.DEPENDENCY_ERROR,
        fix: "Run 'gh auth login' to authenticate",
        details: { hostname: 'github.com' },
      },
    );
  }

  // ── T14250: a stable release needs a passing real-store smoke of the head
  // the workflow checks out; this fallback path is no bypass of `cut`'s gate.
  if (!opts.version.includes('-')) {
    const branch = ref ?? dispatchBranch ?? resolveDispatchBranch(runner, projectRoot);
    let head = '';
    try {
      head =
        branch === null
          ? ''
          : runner
              .runGh(
                ['api', `repos/{owner}/{repo}/git/ref/heads/${branch}`, '--jq', '.object.sha'],
                projectRoot,
                15_000,
              )
              .trim();
    } catch {
      // handled below: an unresolved head cannot be matched to a receipt
    }
    const smoke = /^[0-9a-f]{40}$/.test(head)
      ? releaseSmokeCheck([projectRoot], head)
      : {
          receipt: '',
          problem: `could not resolve the head of ${branch ?? 'the dispatch branch'}`,
        };
    if (smoke.problem !== null) {
      return engineError<ReleaseOpenResult>(
        E_RELEASE_SMOKE_MISSING,
        `The release smoke does not clear ${opts.version}: ${smoke.problem}`,
        {
          exitCode: ExitCode.VALIDATION_ERROR,
          fix: head === '' ? 'gh auth status; then re-run' : releaseSmokeFix(head),
          details: { version: opts.version, branch, head, smoke },
        },
      );
    }
  }

  // ── R-062 (optional): commit the plan file to the active branch ───────
  if (commitPlan) {
    try {
      commitPlanFile(planPath, opts.version, projectRoot);
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'commit-plan failed; continuing without staged plan',
      );
    }
  }

  // ── R-060 / T10105 / T12089: dispatch the workflow ────────────────────
  // Canonical input schema for `release-prepare.yml workflow_dispatch.inputs`:
  //   - `version` (string, required) — CalVer release version with v-prefix
  //   - `epic`  (string, optional)   — plan scope
  //   - `tasks` (string, optional)   — plan scope (comma-separated)
  //
  // T12089: sending ONLY `version` made every release fail. With no
  // `plan-blob-sha256` the workflow regenerates the plan, and `cleo release
  // plan` requires `--saga | --epic | --tasks`, so it exited 2 at "Prepare
  // bump-PR" — after lint, typecheck, both test shards and build had all
  // passed. The scope must ride along.
  //
  // `plan-blob-sha256` is still NOT forwarded: the verify branch needs the plan
  // FILE present in the workflow checkout, and `.cleo/` is gitignored, so the
  // hash alone cannot be validated there. Use `--commit-plan` for that path.
  //
  // Keep this `--field` set in lockstep with the YAML inputs declaration and
  // the `release-open-field-schema.test.ts` parity check.
  const dispatchFields = ['--field', `version=${opts.version}`];
  // T12092 / T13050: the plan hash is forwarded once the plan FILE is verified
  // on the ref the workflow checks out. The workflow's verify branch reads it
  // from its checkout, and `.cleo/` is gitignored, so it is there only when it
  // was committed AND reached that ref: by `--commit-plan` plus a push, or by
  // a merged plan PR (`--no-commit-plan`). Without the hash the workflow
  // regenerates the plan, which cannot work on a runner (T12309): v2026.10.2
  // died at "No release scope supplied", and v2026.10.3 was dispatched by hand,
  // dropping the preflight skips and re-running the whole suite.
  {
    // gh#1375: committing is NECESSARY and NOT SUFFICIENT. `commitPlanFile`
    // runs `git add -f` and `git commit` and nothing else — there is no push
    // anywhere in this module — so the plan sits in a LOCAL commit while the
    // workflow checks out the remote default branch and reports
    //   ::error::Plan file .cleo/release/<v>.plan.json not found
    // after lint, typecheck, both test shards and build have already run. The
    // whole cost of the mistake is paid before the mistake is visible.
    //
    // So verify the claim the dispatch depends on — the plan file is present,
    // with THIS content, on the ref the workflow will read — rather than the
    // proxy for it (that a commit command exited 0). The two differ exactly in
    // the case that has been failing.
    const relPath = toRepoRelative(planPath, projectRoot);
    dispatchBranch ??= resolveDispatchBranch(runner, projectRoot);
    if (dispatchBranch === null) {
      return engineError<ReleaseOpenResult>(
        E_INVALID_STATE,
        'Cannot determine the default branch that workflow_dispatch will check out, so ' +
          `the presence of ${relPath} there cannot be verified`,
        {
          exitCode: ExitCode.VALIDATION_ERROR,
          fix: "Check 'gh repo view --json defaultBranchRef' and that 'origin' is configured",
          details: { version: opts.version, planPath: relPath },
        },
      );
    }
    // The fallback's read is reused: a push landing between two reads would
    // otherwise surface as a confusing mismatch (T13140 review).
    const remoteBlob = remotePlan ?? readPlanBlobOnRemote(relPath, projectRoot, dispatchBranch);
    if (remoteBlob === null) {
      return engineError<ReleaseOpenResult>(
        E_INVALID_STATE,
        commitPlan
          ? `--commit-plan committed ${relPath} locally, but it is absent from ` +
              `origin/${dispatchBranch} — the ref workflow_dispatch checks out. The dispatch ` +
              'would fail its plan-verify step after a full preflight.'
          : `--no-commit-plan dispatches the plan already on origin/${dispatchBranch} — the ref ` +
              `workflow_dispatch checks out — and ${relPath} is absent there. Without it the ` +
              'workflow regenerates the plan, which cannot work on a runner.',
        {
          exitCode: ExitCode.VALIDATION_ERROR,
          fix: commitPlan
            ? `Get the plan commit onto ${dispatchBranch} first — open a PR carrying ${relPath}, ` +
              `or push the branch that holds it — then re-run 'cleo release open ${opts.version}'.`
            : `Merge the release-plan PR carrying ${relPath} into ${dispatchBranch}, then re-run ` +
              `'cleo release open ${opts.version} --no-commit-plan'.`,
          details: {
            version: opts.version,
            planPath: relPath,
            dispatchBranch,
            planBlobSha256,
          },
        },
      );
    }
    const remoteSha256 = createHash('sha256').update(remoteBlob).digest('hex');
    if (remoteSha256 !== planBlobSha256) {
      return engineError<ReleaseOpenResult>(
        E_INVALID_STATE,
        `${relPath} on origin/${dispatchBranch} does not match the local plan ` +
          `(remote sha256 ${remoteSha256}, local ${planBlobSha256}). The workflow would ` +
          'verify the remote copy and reject the hash this command is about to send.',
        {
          exitCode: ExitCode.VALIDATION_ERROR,
          fix:
            `Push the current plan to ${dispatchBranch} (or re-run 'cleo release plan ` +
            `${opts.version}' if the remote copy is the newer one), then re-run this command.`,
          details: {
            version: opts.version,
            planPath: relPath,
            dispatchBranch,
            localSha256: planBlobSha256,
            remoteSha256,
          },
        },
      );
    }
    dispatchFields.push('--field', `plan-blob-sha256=${planBlobSha256}`);
  }
  if (opts.epic !== undefined && opts.epic !== '') {
    dispatchFields.push('--field', `epic=${opts.epic}`);
  }
  if (opts.tasks !== undefined && opts.tasks !== '') {
    dispatchFields.push('--field', `tasks=${opts.tasks}`);
  }

  // Skip preflight test suites whose result GitHub already holds for the
  // commit the workflow will check out (main's HEAD): the Linux shards when
  // main's push CI for that SHA is green. release-prepare runs no macOS
  // shards (T14104). The SHA rides along as `verified-sha`,
  // and the workflow ignores every skip if it checks out a different commit.
  // A push run still in flight is waited for (bounded, T13823); any other
  // doubt (gh error, timeout, a run still unfinished) means the tests run.
  // The run that proved the Linux shards rides along as `reused-ci-run`, and
  // the workflow re-verifies it before skipping.
  // T13825: with a plan branch, the decision is made for the default branch
  // (where main CI ran) and carried over only if the branch adds plan files alone.
  const preflightBranch =
    ref === undefined
      ? (dispatchBranch ?? resolveDispatchBranch(runner, projectRoot))
      : resolveDispatchBranch(runner, projectRoot);
  let preflight: PreflightSkipDecision =
    preflightBranch === null
      ? {
          verifiedSha: null,
          skipTests: false,
          testedSha: null,
          testedRunId: null,
          reason: 'Could not determine the dispatch branch; running every preflight suite.',
        }
      : decidePreflightSkips(
          (args, cwd, timeoutMs) => runner.runGh(args, cwd, timeoutMs),
          projectRoot,
          preflightBranch,
          { inFlightWaitMs: PREFLIGHT_IN_FLIGHT_WAIT_MS },
        );
  if (ref !== undefined) {
    const runGh = (args: readonly string[], cwd: string, timeoutMs: number): string =>
      runner.runGh(args, cwd, timeoutMs);
    let refSha = '';
    try {
      refSha = runGh(
        ['api', `repos/{owner}/{repo}/commits/${ref}`, '--jq', '.sha'],
        projectRoot,
        15_000,
      ).trim();
    } catch {
      // handled below: an unresolved ref dispatches with every suite running
    }
    preflight = /^[0-9a-f]{40}$/.test(refSha)
      ? retargetPreflightSkips(preflight, runGh, projectRoot, ref, refSha)
      : {
          verifiedSha: null,
          skipTests: false,
          testedSha: null,
          testedRunId: null,
          reason: `Could not resolve the HEAD of ${ref}; running every preflight suite.`,
        };
  }
  if (preflight.verifiedSha !== null) {
    if (preflight.skipTests && preflight.testedRunId !== null) {
      dispatchFields.push('--field', 'skip-tests=true');
      dispatchFields.push('--field', `reused-ci-run=${preflight.testedRunId}`);
    }
    dispatchFields.push('--field', `verified-sha=${preflight.verifiedSha}`);
    dispatchFields.push('--field', `skip-reason=${preflight.reason}`);
  }
  log.info({ version: opts.version, preflight }, 'release.open: preflight test decision');

  try {
    runner.runGh(
      [
        'workflow',
        'run',
        workflow,
        ...(ref === undefined ? [] : ['--ref', ref]),
        ...dispatchFields,
      ],
      projectRoot,
    );
  } catch (err) {
    return engineError<ReleaseOpenResult>(
      E_GH_NOT_AUTHENTICATED,
      `gh workflow run failed: ${err instanceof Error ? err.message : String(err)}`,
      {
        exitCode: ExitCode.DEPENDENCY_ERROR,
        fix: "Check 'gh workflow list' and ensure the workflow is enabled on this repo",
        details: { workflow, version: opts.version },
      },
    );
  }

  // Resolve the run URL via `gh run list`. May lag for a few hundred ms.
  const runUrl = resolveLatestRunUrl(workflow, projectRoot, runner);
  if (!runUrl) {
    return engineError<ReleaseOpenResult>(
      E_GH_NOT_AUTHENTICATED,
      'Workflow dispatched but no run URL surfaced from gh run list',
      {
        exitCode: ExitCode.DEPENDENCY_ERROR,
        fix: 'Check the Actions tab on GitHub; the dispatch succeeded but URL resolution failed',
        details: { workflow, version: opts.version },
      },
    );
  }

  // ── R-061 / R-070 / R-071: UPDATE releases row ────────────────────────
  await updateReleaseRow(opts.version, runUrl, projectRoot);

  // ── Optional --watch: invoke gh run watch ─────────────────────────────
  if (watch) {
    try {
      // Best-effort poll — non-fatal if the run terminates before we ask.
      // Bounded by the workflow's own length, never the 60s default (T14684).
      runner.runGh(
        ['run', 'watch', '--exit-status', runUrl],
        projectRoot,
        opts.watchTimeoutMs ?? RELEASE_WATCH_TIMEOUT_MS,
      );
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err), runUrl },
        'gh run watch exited non-zero; workflow may have failed',
      );
    }
  }

  return engineSuccess<ReleaseOpenResult>({
    version: opts.version,
    workflowRunUrl: runUrl,
    watching: watch,
    planBlobSha256,
    preflight,
    ...(priorRun !== undefined ? { priorRun } : {}),
  });
}

// ---------------------------------------------------------------------------
// Internal exports — testing only
// ---------------------------------------------------------------------------

/**
 * Internal helpers exposed for unit testing. NOT part of the public API.
 *
 * @internal
 */
export const __test__ = {
  assertWorkflowFile,
  commitPlanFile,
  loadPlanForOpen,
  makeDefaultRunner,
  readReleaseStatus,
  resolveLatestRunUrl,
  updateReleaseRow,
};
