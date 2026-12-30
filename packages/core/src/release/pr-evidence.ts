/**
 * `pr:<number>` evidence-atom validator.
 *
 * Resolves merge identity, checks and changed-file provenance via the `gh`
 * CLI. The task evidence service separately validates task scope and criteria;
 * this resolver does not establish implementation, testing or review.
 * Closes the release-verb dogfood gap (T9764): tasks that ship via the
 * standard PR + admin-merge flow previously had no zero-friction way to record
 * evidence retroactively —
 * `tool:test` re-runs the entire monorepo suite and `note:` is rejected for
 * hard gates on critical verifications.
 *
 * A PR atom counts as evidence when:
 *   1. `state === 'MERGED'` — the PR was actually shipped to main.
 *   2. `mergedAt` is non-null — defends against API races.
 *   3. Every required-workflow check has `conclusion === 'SUCCESS'` (or
 *      `'SKIPPED'`) — there are zero `FAILURE` checks among the
 *      required workflows configured by branch protection.
 *
 * Required-workflow list precedence (gh#1192 / T12104):
 *   1. `CLEO_PR_REQUIRED_WORKFLOWS` env var (operator override).
 *   2. `.cleo/project-context.json` `release.prRequiredWorkflows` (an explicit
 *      empty array means NO required workflows — gh#1104).
 *   3. The TARGET repo's branch-protection required status checks, queried
 *      via `gh api repos/{owner}/{repo}/branches/{branch}/protection/
 *      required_status_checks` and cached for 1h.
 *   4. {@link PR_REQUIRED_WORKFLOWS} built-in default (cleocode's own gates).
 *
 * Results are cached under `<projectRoot>/.cleo/cache/evidence/pr-<repo>-<num>.json`,
 * keyed on `(repo, prNumber, mergedAt)` so re-verifies skip the network round
 * trip and two repositories' PR #N never collide (T13912).
 * The branch-protection tier is cached separately at
 * `<projectRoot>/.cleo/cache/evidence/pr-required-checks-<repo>.json` (1h TTL, per repository).
 *
 * @task T9764
 * @task T12104
 * @epic T9762
 * @saga T9758
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { GhPrViewPayload } from '@cleocode/contracts';
import type {
  ProjectReleaseContext,
  RequiredCheckPin,
} from '@cleocode/contracts/project-context.js';
import type { CiScopeManifestRef } from '@cleocode/contracts/release/ci-scope-manifest.js';
import {
  ghPrViewSchema,
  PR_REQUIRED_WORKFLOWS,
  PR_REQUIRED_WORKFLOWS_CONTEXT_KEY,
  PR_REQUIRED_WORKFLOWS_ENV_VAR,
} from '@cleocode/contracts/release/evidence-atoms.js';
import { boundedExecOptions, execQuerySync, forgetGhAnswers } from '@cleocode/paths';
import {
  describeUnusableEvidenceGitRoot,
  discoveryEnv,
  E_EVIDENCE_GIT_ROOT,
  isGitWorkTree,
} from '../git/work-tree.js';
import type { EvidenceRoots } from '../tasks/evidence.js';
import {
  ciScopeGatePinKey,
  type ResolveCiScopeManifestDeps,
  readCiScopeGateDetailed,
  resolveCiScopeManifest,
  scopeManifestMatchesPin,
} from './ci-scope-manifest.js';
import {
  extractRepoOwnerAndName,
  ghQueryTimeoutMs,
  ghTimeoutReason,
  isGhCliAvailable,
  isGhTimeout,
} from './github-pr.js';

// ---------------------------------------------------------------------------
// Public result shape
// ---------------------------------------------------------------------------

/**
 * Result of resolving a `pr:<number>` atom.
 *
 * On success carries the data needed to materialise an `EvidenceAtom` of
 * `kind: 'pr'`. On failure carries a human-readable reason plus the same
 * `codeName` vocabulary used by the rest of the evidence pipeline so error
 * presentation stays uniform.
 *
 * @task T9764
 */
/**
 * What one required-check evaluation concluded when it refused (T14831):
 * 'missing' when a required check was never found, 'pending' while one has
 * not concluded, 'failed' when one concluded without success.
 */
export type RequiredChecksStatus = 'missing' | 'pending' | 'failed';

export type PrAtomResolution =
  | {
      ok: true;
      prNumber: number;
      mergeCommitSha: string;
      mergedAt: string;
      successCount: number;
      totalChecks: number;
      cacheHit: boolean;
      /** PR title and body are historical assertions used for explicit task linkage. */
      title: string;
      body: string;
      headRefName: string;
      /**
       * Final PR head commit, when known (T12634: its checks count for `ci:`
       * when its tree equals the merge commit's). Absent on cache entries
       * captured before T12634.
       */
      headRefOid?: string;
      /** Complete changed-file inventory; count mismatch is reported by contextual validation. */
      changedPaths: string[];
      changedFileCount: number;
      /**
       * Why the changed-file inventory could not be completed, when paginating
       * the PR files API failed (T12358). Present only alongside an incomplete
       * `changedPaths`; contextual validation refuses such a result.
       */
      changedFilesError?: string;
      /**
       * Verified signed-by-run CI scope-gate manifest receipt (D11295, T15241),
       * shared with `ci:` evidence so both persist the same run id and SHA-256.
       */
      scopeManifest?: CiScopeManifestRef;
    }
  | {
      ok: false;
      reason: string;
      codeName:
        | 'E_EVIDENCE_INVALID'
        | 'E_EVIDENCE_INSUFFICIENT'
        | 'E_EVIDENCE_TESTS_FAILED'
        | 'E_EVIDENCE_TOOL_FAILED'
        | 'E_EVIDENCE_GIT_ROOT';
      /**
       * T14831: the structured status of each required-check evaluation that
       * refused, in order: the PR head's, then the merge commit's when it was
       * consulted. Absent when the refusal is not about required checks.
       */
      checksStatus?: RequiredChecksStatus[];
    };

// ---------------------------------------------------------------------------
// Cache layout
// ---------------------------------------------------------------------------

/**
 * The repository a PR number belongs to, for the PR cache (T13912): the
 * execution root's `origin` as a lowercased `owner/repo` slug, else
 * `path:<sha256 prefix of the canonical root>` for a checkout with no GitHub
 * origin. Two repositories' PR #N never share a cache entry.
 *
 * @param executionRoot - The checkout `gh` runs in.
 * @returns The repository identity.
 * @task T13912
 */
export function prRepoIdentity(executionRoot: string): string {
  const slug = originRepoSlug(executionRoot);
  if (slug !== null) return slug;
  let root = executionRoot;
  try {
    root = realpathSync(executionRoot);
  } catch {
    // Not resolvable: the given spelling still names it.
  }
  return `path:${createHash('sha256').update(root).digest('hex').slice(0, 16)}`;
}

/**
 * The `owner/repo` slug of a checkout's `origin` remote on github.com (https,
 * `ssh://` or `git@github.com:` form), lowercased, or null when there is none
 * or it is another host. Ambient GIT_* is ignored.
 *
 * @param root - The checkout.
 * @task T13912
 */
export function originRepoSlug(root: string): string | null {
  let url: string;
  try {
    url = execQuerySync(
      'git',
      ['remote', 'get-url', 'origin'],
      boundedExecOptions({
        cwd: root,
        encoding: 'utf-8',
        env: discoveryEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).trim();
  } catch {
    return null;
  }
  // github.com exactly; other hosts get the path identity instead.
  const id = extractRepoOwnerAndName(url);
  return id ? `${id.owner}/${id.repo}`.toLowerCase() : null;
}

/**
 * The `gh` repository a checkout's PR queries go to (T13912, review of
 * #2428): its {@link originRepoSlug}, passed explicitly so `gh` never
 * resolves another repository (an `upstream` remote or `gh repo set-default`
 * in a fork) than the one the cache key and the `pr:<owner>/<repo>#<n>`
 * selector name. Null when origin is not on github.com; `gh` then resolves
 * the repository itself and the cache uses the checkout's path identity.
 *
 * @param cwd - The checkout `gh` runs in.
 * @returns The `owner/repo` slug, or null.
 * @task T13912
 */
function ghRepo(cwd: string): string | null {
  return originRepoSlug(cwd);
}

/** `--repo <owner/repo>` for {@link ghRepo}, or nothing when it is null. */
function repoFlag(cwd: string): string[] {
  const repo = ghRepo(cwd);
  return repo ? ['--repo', repo] : [];
}

/**
 * Filesystem location for the cached PR validation result, per repository
 * (T13912): `<projectRoot>/.cleo/cache/evidence/pr-<repo tag>-<num>.json`.
 * Entries written before T13912 (`pr-<num>.json`, no repository) are never
 * read, so they are refetched, never trusted.
 *
 * @param projectRoot - The store root holding the cache.
 * @param prNumber - The PR number.
 * @param repo - {@link prRepoIdentity} of the checkout the PR belongs to.
 * @task T9764
 * @task T13912
 */
export function prCacheEntryPath(projectRoot: string, prNumber: number, repo: string): string {
  const tag = repo.replace(/[^a-z0-9._-]+/gi, '_');
  return join(projectRoot, '.cleo', 'cache', 'evidence', `pr-${tag}-${prNumber}.json`);
}

/**
 * On-disk cache entry shape. The `key` field couples the entry to a
 * specific (prNumber, mergedAt) tuple — when GitHub re-merges (rare) or
 * the entry was captured before merge, the key changes and the cache
 * is invalidated automatically.
 *
 * @task T9764
 */
interface PrCacheEntry {
  readonly schemaVersion: 2;
  readonly title: string;
  readonly body: string;
  readonly headRefName: string;
  readonly headRefOid?: string;
  readonly changedPaths: string[];
  readonly changedFileCount: number;
  readonly key: string;
  /** {@link prRepoIdentity} of the repository the PR belongs to (T13912). */
  readonly repo: string;
  readonly prNumber: number;
  readonly mergeCommitSha: string;
  readonly mergedAt: string;
  readonly successCount: number;
  readonly totalChecks: number;
  readonly capturedAt: string;
  /** Verified signed-by-run CI scope-gate manifest receipt (D11295, T15241). */
  readonly scopeManifest?: CiScopeManifestRef;
  /**
   * Pin fingerprint of `evidence.ciScopeGate` active when this entry was cached
   * (T15241 AC4). Any change to `name`, `app`, `workflow`, `artifact`,
   * `codeRoots`, or `allowBackfill` invalidates the entry and forces
   * re-verification.
   */
  readonly scopeGatePinKey?: string;
}

function buildCacheKey(
  repo: string,
  prNumber: number,
  mergedAt: string,
  scopeGatePinKey?: string,
): string {
  const base = `pr-${repo}#${prNumber}@${mergedAt}`;
  return scopeGatePinKey !== undefined ? `${base}#scope:${scopeGatePinKey}` : base;
}

function readCacheEntry(
  projectRoot: string,
  prNumber: number,
  repo: string,
  expectedScopeGatePinKey?: string,
): PrCacheEntry | null {
  const path = prCacheEntryPath(projectRoot, prNumber, repo);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<PrCacheEntry>;
    if (parsed.schemaVersion !== 2) return null;
    if (
      typeof parsed.title !== 'string' ||
      typeof parsed.body !== 'string' ||
      typeof parsed.headRefName !== 'string'
    )
      return null;
    if (
      !Array.isArray(parsed.changedPaths) ||
      !parsed.changedPaths.every((path) => typeof path === 'string')
    )
      return null;
    if (!Number.isInteger(parsed.changedFileCount)) return null;
    // T12358: an entry captured before the files API was paginated can hold a
    // truncated first page (100 of N). Treat it as absent so the next verify
    // refetches the full inventory instead of refusing forever from cache.
    if (parsed.changedPaths.length !== parsed.changedFileCount) return null;
    if (typeof parsed.prNumber !== 'number' || parsed.prNumber !== prNumber) return null;
    if (typeof parsed.mergedAt !== 'string' || parsed.mergedAt === '') return null;
    if (typeof parsed.mergeCommitSha !== 'string' || parsed.mergeCommitSha === '') return null;
    if (typeof parsed.key !== 'string') return null;
    // T13912: an entry of another repository (or a repo-less legacy one) is a miss.
    if (parsed.repo !== repo) return null;
    // T15241 (AC4): cache key & stored pin fingerprint MUST match every pin
    // field of the active `evidence.ciScopeGate` config. Removing `ciScopeGate`
    // also invalidates any entry previously cached with a scope manifest so a
    // stale N/A decision can never outlive tightened or removed pins.
    const storedPinKey =
      typeof parsed.scopeGatePinKey === 'string' ? parsed.scopeGatePinKey : undefined;
    if (storedPinKey !== expectedScopeGatePinKey) return null;
    if (expectedScopeGatePinKey === undefined && parsed.scopeManifest !== undefined) return null;
    if (parsed.key !== buildCacheKey(repo, prNumber, parsed.mergedAt, expectedScopeGatePinKey)) {
      return null;
    }
    return parsed as PrCacheEntry;
  } catch {
    return null;
  }
}

function writeCacheEntry(projectRoot: string, entry: PrCacheEntry): void {
  const dir = join(projectRoot, '.cleo', 'cache', 'evidence');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const finalPath = prCacheEntryPath(projectRoot, entry.prNumber, entry.repo);
  const tmpPath = `${finalPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(entry, null, 2), 'utf-8');
  renameSync(tmpPath, finalPath);
}

// ---------------------------------------------------------------------------
// gh CLI wrapper (injectable for tests)
// ---------------------------------------------------------------------------

/**
 * Function signature for fetching a GitHub PR's metadata.
 *
 * Returning `null` signals a fetch failure (binary missing, auth error,
 * malformed JSON). Returning a payload that fails {@link ghPrViewSchema}
 * also yields a `E_EVIDENCE_TOOL_FAILED` outcome.
 *
 * A failure MAY carry `E_EVIDENCE_GIT_ROOT` instead, which is not a tool
 * failure at all: the working directory is not a git work tree, so `gh` could
 * never have discovered the repository it was asked about (gh#1462).
 *
 * @task T9764
 */
export type FetchGhPrPayload = (
  prNumber: number,
  cwd: string,
  /**
   * CLEO store root, for failure text only (T12308). Optional so existing
   * injected fetchers — which never shell out and never report a layout
   * failure — keep their two-parameter shape.
   */
  storeRoot?: string,
) => Promise<
  { ok: true; payload: unknown } | { ok: false; reason: string; codeName?: 'E_EVIDENCE_GIT_ROOT' }
>;

/**
 * Default `gh pr view` invocation. Calls `gh pr view <num> --json
 * state,mergedAt,mergeable,headRefOid,statusCheckRollup` via `execFileSync`
 * for parity with the rest of the release module's `gh` usage.
 *
 * @task T9764
 */
export const defaultFetchGhPrPayload: FetchGhPrPayload = async (
  prNumber: number,
  cwd: string,
  storeRoot?: string,
) => {
  // gh#1462: `gh` does its own repo discovery by walking up from its cwd. In a
  // layout where the CLEO root is a PARENT of the checkout — and nothing found
  // the child — `gh` reports "fatal: not a git repository", which surfaced as
  // E_EVIDENCE_TOOL_FAILED and read as a broken gh or an unsatisfiable atom.
  // Answer the layout question first, with a code that says so.
  if (!isGitWorkTree(cwd)) {
    return {
      ok: false,
      // T12308: name the declaration or the sibling checkouts that made the
      // layout unresolvable. Falls back to `cwd` for a direct caller that
      // supplied no store root — the two are the same in the ordinary
      // single-checkout project.
      reason: describeUnusableEvidenceGitRoot(storeRoot ?? cwd, cwd),
      codeName: E_EVIDENCE_GIT_ROOT,
    };
  }
  if (!isGhCliAvailable()) {
    return {
      ok: false,
      reason:
        `gh CLI is not available on PATH. Install GitHub CLI and run \`gh auth login\` ` +
        `before using \`pr:<number>\` evidence atoms.`,
    };
  }
  try {
    const stdout = execQuerySync(
      'gh',
      [
        'pr',
        'view',
        String(prNumber),
        ...repoFlag(cwd),
        '--json',
        'state,mergedAt,mergeable,headRefOid,mergeCommit,title,body,headRefName,files,changedFiles,statusCheckRollup',
      ],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
        timeout: ghQueryTimeoutMs(),
      }),
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `gh pr view returned non-JSON output: ${msg}` };
    }
    return { ok: true, payload: parsed };
  } catch (err) {
    if (isGhTimeout(err)) return { ok: false, reason: ghTimeoutReason(`gh pr view ${prNumber}`) };
    const stderr =
      err instanceof Error && 'stderr' in err
        ? String((err as NodeJS.ErrnoException & { stderr?: unknown }).stderr ?? err.message)
        : err instanceof Error
          ? err.message
          : String(err);
    if (/auth|login|401/i.test(stderr)) {
      return {
        ok: false,
        reason:
          `gh pr view failed — looks like \`gh\` is not authenticated. Run \`gh auth login\` ` +
          `(stderr: ${stderr.slice(0, 200)})`,
      };
    }
    if (/could not resolve.*pull request|not found|no pull requests|HTTP 404/i.test(stderr)) {
      return {
        ok: false,
        reason: `gh pr view: PR #${prNumber} not found in this repository (stderr: ${stderr.slice(0, 200)})`,
      };
    }
    return {
      ok: false,
      reason: `gh pr view failed: ${stderr.slice(0, 400)}`,
    };
  }
};

// ---------------------------------------------------------------------------
// Changed-file pagination (T12358)
// ---------------------------------------------------------------------------

/**
 * Page size requested from GitHub's PR files API — its documented maximum.
 *
 * `gh pr view --json files` returns at most this many entries, which is why a
 * PR with more changed files needs the REST endpoint paginated (T12358).
 *
 * @task T12358
 */
export const PR_FILES_PAGE_SIZE = 100;

/**
 * Upper bound on pages read from the PR files API. GitHub serves at most
 * 3000 files for one PR (30 pages of {@link PR_FILES_PAGE_SIZE}); a PR beyond
 * that cannot be fully inventoried and stays refused as incomplete.
 *
 * @task T12358
 */
export const PR_FILES_MAX_PAGES = 30;

/**
 * Function signature for fetching ONE page of a PR's changed files.
 *
 * `page` is 1-based. A successful page returns the changed paths it holds; a
 * page shorter than {@link PR_FILES_PAGE_SIZE} is the last one. A failure
 * carries a human-readable reason and leaves the inventory incomplete.
 *
 * @task T12358
 */
export type FetchGhPrFilesPage = (
  prNumber: number,
  page: number,
  cwd: string,
) => Promise<{ ok: true; paths: string[] } | { ok: false; reason: string }>;

/**
 * Default {@link FetchGhPrFilesPage}: `gh api
 * repos/{owner}/{repo}/pulls/<num>/files?per_page=100&page=<page>`, run in
 * `cwd` so `gh` resolves the repository the same way `gh pr view` does.
 *
 * @task T12358
 */
export const defaultFetchGhPrFilesPage: FetchGhPrFilesPage = async (
  prNumber: number,
  page: number,
  cwd: string,
) => {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) {
    return {
      ok: false,
      reason: `gh cannot query the PR files API from ${cwd} (no work tree or gh CLI).`,
    };
  }
  let stdout: string;
  try {
    stdout = execQuerySync(
      'gh',
      [
        'api',
        `repos/${ghRepo(cwd) ?? '{owner}/{repo}'}/pulls/${prNumber}/files?per_page=${PR_FILES_PAGE_SIZE}&page=${page}`,
      ],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
        timeout: ghQueryTimeoutMs(),
      }),
    );
  } catch (err) {
    if (isGhTimeout(err)) {
      return { ok: false, reason: ghTimeoutReason(`gh api PR #${prNumber} files page ${page}`) };
    }
    const stderr =
      err instanceof Error && 'stderr' in err
        ? String((err as NodeJS.ErrnoException & { stderr?: unknown }).stderr ?? err.message)
        : err instanceof Error
          ? err.message
          : String(err);
    return { ok: false, reason: `gh api PR files page ${page} failed: ${stderr.slice(0, 300)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `gh api PR files page ${page} returned non-JSON output: ${msg}` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: `gh api PR files page ${page} did not return an array.` };
  }
  const paths: string[] = [];
  for (const entry of parsed) {
    const filename =
      typeof entry === 'object' && entry !== null && 'filename' in entry
        ? entry.filename
        : undefined;
    if (typeof filename !== 'string' || filename === '') {
      return { ok: false, reason: `gh api PR files page ${page} has an entry without filename.` };
    }
    paths.push(filename);
  }
  return { ok: true, paths };
};

/**
 * Read a PR's COMPLETE changed-file inventory by paginating the files API.
 *
 * Stops at the first short page, once `expectedCount` paths are collected, or
 * after {@link PR_FILES_MAX_PAGES}. The result is `ok` only when exactly
 * `expectedCount` distinct paths were retrieved; a page error or a short total
 * returns `ok: false` with the paths gathered so far, so the caller keeps the
 * inventory visibly incomplete instead of treating a partial list as the diff.
 *
 * @param prNumber - PR number.
 * @param expectedCount - GitHub's reported `changedFiles` count.
 * @param cwd - Working directory for the page fetcher.
 * @param fetchPage - Page fetcher; defaults to {@link defaultFetchGhPrFilesPage}.
 * @returns The full path list, or the partial list plus the failure reason.
 *
 * @task T12358
 */
export async function collectPrChangedFiles(
  prNumber: number,
  expectedCount: number,
  cwd: string,
  fetchPage: FetchGhPrFilesPage = defaultFetchGhPrFilesPage,
): Promise<{ ok: true; paths: string[] } | { ok: false; paths: string[]; reason: string }> {
  const seen = new Set<string>();
  for (let page = 1; page <= PR_FILES_MAX_PAGES && seen.size < expectedCount; page++) {
    const result = await fetchPage(prNumber, page, cwd);
    if (!result.ok) {
      return { ok: false, paths: [...seen], reason: result.reason };
    }
    for (const path of result.paths) seen.add(path);
    if (result.paths.length < PR_FILES_PAGE_SIZE) break;
  }
  const paths = [...seen];
  if (paths.length !== expectedCount) {
    return {
      ok: false,
      paths,
      reason: `PR files API returned ${paths.length} of ${expectedCount} changed files.`,
    };
  }
  return { ok: true, paths };
}

// ---------------------------------------------------------------------------
// Required-workflow resolution
// ---------------------------------------------------------------------------

/**
 * Extract a project's declared required-workflow set from a parsed
 * `.cleo/project-context.json` object (the `release.prRequiredWorkflows` field,
 * {@link PR_REQUIRED_WORKFLOWS_CONTEXT_KEY}).
 *
 * Semantics (gh#1104):
 * - Returns `null` when the key is ABSENT or malformed (not an array) — the
 *   caller falls through to the {@link PR_REQUIRED_WORKFLOWS} default.
 * - Returns the (possibly EMPTY) array of trimmed, non-empty string entries
 *   when the key is present. An empty array is a meaningful value meaning "no
 *   required workflows" — a MERGED PR with no/empty checks then satisfies `pr:`.
 *   It MUST NOT be coerced to `null` or to the default.
 *
 * @task T12014 (gh#1104)
 */
function extractProjectContextRequiredWorkflows(
  projectContext?: Record<string, unknown> | null,
): string[] | null {
  if (typeof projectContext !== 'object' || projectContext === null) return null;
  const release = (projectContext as Record<string, unknown>).release;
  if (typeof release !== 'object' || release === null) return null;
  const declared = (release as Record<string, unknown>).prRequiredWorkflows;
  if (!Array.isArray(declared)) return null;
  // Present-but-empty is intentional: return [] (not null) so an explicit
  // "no required workflows" declaration accepts any MERGED PR.
  // T12634: an entry may be `{ name, app?, workflow? }`; its name is required
  // exactly like a bare string (the pin is read by readRequiredCheckPins).
  return declared
    .map((s) =>
      typeof s === 'string'
        ? s
        : typeof s === 'object' && s !== null && typeof (s as { name?: unknown }).name === 'string'
          ? (s as { name: string }).name
          : '',
    )
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** The app, workflow and optional event a required check must come from. */
export type RequiredCheckPinSpec = Readonly<Omit<RequiredCheckPin, 'name'>>;

/**
 * Resolve a workflow file selector to its repository path; names stay names.
 *
 * @param workflow - A workflow file path, filename or name, as `gh` accepts it.
 * @returns The repository path for a YAML file selector, else undefined.
 */
export function requiredWorkflowFile(workflow: string): string | undefined {
  if (!/\.ya?ml$/i.test(workflow)) return undefined;
  return workflow.includes('/') ? workflow : `.github/workflows/${workflow}`;
}

/**
 * Pins declared by object entries of `release.prRequiredWorkflows`
 * (`{ name, app?, workflow? }`), keyed by check name (T12634).
 *
 * @param projectContext - Parsed `.cleo/project-context.json`, or null.
 * @returns Name → pin, for entries that declare an app or workflow.
 * @task T12634
 */
export function readRequiredCheckPins(
  projectContext?: Record<string, unknown> | null,
): Record<string, RequiredCheckPinSpec> {
  const release = (projectContext as { release?: { prRequiredWorkflows?: unknown } } | null)
    ?.release;
  const declared = release?.prRequiredWorkflows;
  const pins: Record<string, RequiredCheckPinSpec> = {};
  if (!Array.isArray(declared)) return pins;
  for (const entry of declared) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { name, app, workflow, event } = entry as Partial<RequiredCheckPin>;
    if (typeof name !== 'string' || name.trim() === '') continue;
    const pin: Omit<RequiredCheckPin, 'name'> = {};
    if (typeof app === 'string' || typeof app === 'number') pin.app = app;
    if (typeof workflow === 'string' && workflow !== '') pin.workflow = workflow;
    if (event === 'pull_request' || event === 'push') pin.event = event;
    if (pin.app !== undefined || pin.workflow !== undefined || pin.event !== undefined)
      pins[name.trim()] = pin;
  }
  return pins;
}

/**
 * Resolve the list of required-workflow names for the current project.
 *
 * SYNC tiers only (most specific wins):
 * 1. `CLEO_PR_REQUIRED_WORKFLOWS` env var (comma-separated, or a JSON array;
 *    `[]` means none, T13744) — CI/operator override.
 * 2. `.cleo/project-context.json` `release.prRequiredWorkflows`
 *    ({@link PR_REQUIRED_WORKFLOWS_CONTEXT_KEY}) — committed per-project config.
 *    An explicit empty array means NO required workflows (gh#1104).
 * 3. {@link PR_REQUIRED_WORKFLOWS} default (the cleocode contract-repo gates).
 *
 * The branch-protection tier (gh#1192) requires a `gh api` round trip and
 * therefore lives in the async {@link resolveRequiredWorkflowsDetailed}; this
 * pure function is kept for callers that cannot await.
 *
 * @throws Error when the env var starts with `[` but is not a JSON array of
 *   named entries (T13744): an unreadable list is never an empty one.
 * @task T9764
 * @task T12014 (gh#1104)
 * @task T12104 (gh#1192)
 */
export function resolveRequiredWorkflows(
  env: NodeJS.ProcessEnv = process.env,
  projectContext?: Record<string, unknown> | null,
): string[] {
  const tier = resolveSyncTier(env, projectContext);
  // T13744: an unreadable env list is never an empty (accept-all) one.
  // @sync-invariant none:input-shape a malformed env value is refused before anything is read or written
  if (tier?.source.tier === 'unknown') throw new Error(tier.source.reason);
  return tier?.workflows ?? [...PR_REQUIRED_WORKFLOWS];
}

/**
 * Which tier produced the required-workflow list. Surfaced in rejection
 * messages (gh#1198) so the reader can tell immediately whether the list is
 * their own configuration or a CLEO-side assumption.
 *
 * @task T12104 (gh#1192, gh#1198)
 */
export type RequiredWorkflowsSource =
  | { readonly tier: 'env' }
  | { readonly tier: 'project-context' }
  | { readonly tier: 'branch-protection'; readonly repo: string; readonly branch: string }
  | { readonly tier: 'default' }
  /**
   * No tier could name this repository's required checks (gh#1323).
   *
   * This is a DISTINCT outcome from "no checks are required". The previous
   * behaviour fell through to {@link PR_REQUIRED_WORKFLOWS} — *cleocode's own*
   * gate names — and evaluated a foreign repository against them, producing a
   * confident refusal sourced from the wrong project. A surface that takes a
   * target must be able to say it cannot answer.
   */
  | { readonly tier: 'unknown'; readonly reason: string };

/**
 * The resolved required-workflow list plus the tier that produced it.
 *
 * @task T12104 (gh#1192, gh#1198)
 */
export interface RequiredWorkflowsResolution {
  readonly workflows: string[];
  readonly source: RequiredWorkflowsSource;
  /**
   * App pins from branch protection's `checks[].app_id` (T12634), keyed by
   * check name. Present only for the branch-protection tier.
   */
  readonly pins?: Record<string, RequiredCheckPinSpec>;
}

/**
 * Human-readable description of a {@link RequiredWorkflowsSource}, embedded
 * verbatim in rejection messages as `(source: …)`.
 *
 * @task T12104 (gh#1198)
 */
export function describeRequiredWorkflowsSource(source: RequiredWorkflowsSource): string {
  switch (source.tier) {
    case 'env':
      return `${PR_REQUIRED_WORKFLOWS_ENV_VAR} env var`;
    case 'project-context':
      return `${PR_REQUIRED_WORKFLOWS_CONTEXT_KEY} in .cleo/project-context.json`;
    case 'branch-protection':
      return `branch protection for ${source.repo}@${source.branch}`;
    case 'default':
      return 'built-in default list (cleocode gates)';
    case 'unknown':
      return `undetermined — ${source.reason}`;
  }
}

/**
 * Parse a JSON-array env value (`[]`, `["CI","Lint"]`) with the same entry
 * rules as the config key, so `[]` means no required workflows (T13744).
 * Returns `null` when the value is not meant as JSON (comma-list fallback),
 * and an error when it starts with `[` but is not an array of named entries:
 * guessing would turn a typo into `[]`, which accepts every merged PR.
 */
function parseEnvWorkflowArray(raw: string): string[] | { error: string } | null {
  if (!raw.trim().startsWith('[')) return null;
  let declared: unknown;
  try {
    declared = JSON.parse(raw);
  } catch (err) {
    return { error: `not valid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!Array.isArray(declared)) return { error: 'not a JSON array' };
  const names =
    extractProjectContextRequiredWorkflows({ release: { prRequiredWorkflows: declared } }) ?? [];
  return names.length === declared.length
    ? names
    : { error: 'an entry has no workflow name (a non-empty string, or an object with "name")' };
}

/**
 * Resolve the two SYNC tiers (env var, then project context). Returns `null`
 * when neither tier declares a list, signalling the caller to continue to the
 * async branch-protection tier and then the built-in default.
 *
 * @task T12104 (gh#1192)
 */
function resolveSyncTier(
  env: NodeJS.ProcessEnv = process.env,
  projectContext?: Record<string, unknown> | null,
): RequiredWorkflowsResolution | null {
  const raw = env[PR_REQUIRED_WORKFLOWS_ENV_VAR];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const fromJson = parseEnvWorkflowArray(raw);
    if (Array.isArray(fromJson)) return { workflows: fromJson, source: { tier: 'env' } };
    if (fromJson !== null)
      return {
        workflows: [],
        source: {
          tier: 'unknown',
          reason: `${PR_REQUIRED_WORKFLOWS_ENV_VAR}=${raw} starts with "[" but is ${fromJson.error}; set a JSON array of names, [] for none, or a comma list`,
        },
      };
    return {
      workflows: raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
      source: { tier: 'env' },
    };
  }
  const fromContext = extractProjectContextRequiredWorkflows(projectContext);
  if (fromContext !== null) {
    const declared = (projectContext?.release as ProjectReleaseContext | undefined)
      ?.prRequiredWorkflows;
    const eventScoped = declared?.some(
      (entry) => typeof entry === 'object' && entry !== null && entry.event !== undefined,
    );
    const seen = new Set<string>();
    for (const entry of declared ?? []) {
      const name =
        typeof entry === 'string'
          ? entry.trim()
          : typeof entry?.name === 'string'
            ? entry.name.trim()
            : undefined;
      if (
        (typeof entry === 'object' &&
          entry !== null &&
          entry.event !== undefined &&
          entry.event !== 'pull_request' &&
          entry.event !== 'push') ||
        (eventScoped && name !== undefined && seen.has(name))
      ) {
        return {
          workflows: [],
          source: {
            tier: 'unknown',
            reason:
              'release.prRequiredWorkflows entries need unique names and event "pull_request" or "push"',
          },
        };
      }
      if (name) seen.add(name);
    }
    return { workflows: fromContext, source: { tier: 'project-context' } };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Branch-protection tier (gh#1192)
// ---------------------------------------------------------------------------

/** Branch-protection `app_id`s as check pins (T12634). */
function appIdPins(appIds: Record<string, number>): Record<string, RequiredCheckPinSpec> {
  return Object.fromEntries(Object.entries(appIds).map(([name, app]) => [name, { app }]));
}

/**
 * Function signature for querying the TARGET repo's branch-protection
 * required status checks via the `gh` CLI. Injectable for tests, mirroring
 * {@link FetchGhPrPayload}.
 *
 * Returning `ok: false` NEVER fails the atom — the caller falls back to the
 * {@link PR_REQUIRED_WORKFLOWS} built-in default. An ok result carries the
 * repo (`owner/name`) and branch the contexts were read from so the source
 * can be named in rejection messages.
 *
 * @task T12104 (gh#1192)
 */
export type FetchGhBranchProtection = (cwd: string) => Promise<
  | {
      ok: true;
      contexts: string[];
      repo: string;
      branch: string;
      /** `checks[].app_id` per context, when branch protection names the app (T12634). */
      appIds?: Record<string, number>;
    }
  | { ok: false; reason: string }
>;

/**
 * Default {@link FetchGhBranchProtection}: reads the repo identity and
 * default branch via `gh repo view --json nameWithOwner,defaultBranchRef`
 * (falling back to `main` when the default branch cannot be determined),
 * then queries `gh api repos/{owner}/{repo}/branches/{branch}/protection/
 * required_status_checks`. Both the classic `.contexts[]` entries and the
 * newer `.checks[].context` entries are collected and de-duplicated.
 *
 * A lookup that yields ZERO contexts (protection exists but requires no
 * checks) is treated as a lookup failure and falls back to the built-in
 * default — the explicit "no required workflows" lever remains the empty
 * `release.prRequiredWorkflows` array from gh#1104.
 *
 * @task T12104 (gh#1192)
 */
export const defaultFetchGhBranchProtection: FetchGhBranchProtection = async (cwd: string) => {
  if (!isGhCliAvailable()) {
    return { ok: false, reason: 'gh CLI is not available on PATH' };
  }
  try {
    const target = ghRepo(cwd);
    const repoStdout = execQuerySync(
      'gh',
      ['repo', 'view', ...(target ? [target] : []), '--json', 'nameWithOwner,defaultBranchRef'],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
        timeout: ghQueryTimeoutMs(),
      }),
    );
    const repoInfo = JSON.parse(repoStdout) as {
      nameWithOwner?: unknown;
      defaultBranchRef?: { name?: unknown } | null;
    };
    if (typeof repoInfo.nameWithOwner !== 'string' || repoInfo.nameWithOwner === '') {
      return { ok: false, reason: 'gh repo view did not return nameWithOwner' };
    }
    const repo = repoInfo.nameWithOwner;
    const branch =
      typeof repoInfo.defaultBranchRef?.name === 'string' && repoInfo.defaultBranchRef.name !== ''
        ? repoInfo.defaultBranchRef.name
        : 'main';
    const stdout = execQuerySync(
      'gh',
      ['api', `repos/${repo}/branches/${branch}/protection/required_status_checks`],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
        timeout: ghQueryTimeoutMs(),
      }),
    );
    const parsed = JSON.parse(stdout) as { contexts?: unknown; checks?: unknown };
    const contexts = new Set<string>();
    if (Array.isArray(parsed.contexts)) {
      for (const c of parsed.contexts) {
        if (typeof c === 'string' && c.trim().length > 0) contexts.add(c.trim());
      }
    }
    const appIds: Record<string, number> = {};
    if (Array.isArray(parsed.checks)) {
      for (const c of parsed.checks) {
        if (typeof c !== 'object' || c === null) continue;
        const ctx = (c as Record<string, unknown>).context;
        if (typeof ctx === 'string' && ctx.trim().length > 0) {
          contexts.add(ctx.trim());
          const appId = (c as Record<string, unknown>).app_id;
          if (typeof appId === 'number' && appId > 0) appIds[ctx.trim()] = appId;
        }
      }
    }
    if (contexts.size === 0) {
      return {
        ok: false,
        reason: `branch protection for ${repo}@${branch} declares no required status checks`,
      };
    }
    return { ok: true, contexts: [...contexts], repo, branch, appIds };
  } catch (err) {
    const stderr =
      err instanceof Error && 'stderr' in err
        ? String((err as NodeJS.ErrnoException & { stderr?: unknown }).stderr ?? err.message)
        : err instanceof Error
          ? err.message
          : String(err);
    if (isGhTimeout(err))
      return { ok: false, reason: ghTimeoutReason('gh branch-protection lookup') };
    return { ok: false, reason: `branch-protection lookup failed: ${stderr.slice(0, 200)}` };
  }
};

/**
 * Filesystem location for the cached branch-protection required-checks list,
 * per repository (T13912): `<projectRoot>/.cleo/cache/evidence/pr-required-checks-<repo tag>.json`.
 *
 * @param projectRoot - The store root holding the cache.
 * @param repo - {@link prRepoIdentity} of the checkout `gh` runs in.
 * @task T12104 (gh#1192)
 * @task T13912
 */
export function branchProtectionCachePath(projectRoot: string, repo: string): string {
  const tag = repo.replace(/[^a-z0-9._-]+/gi, '_');
  return join(projectRoot, '.cleo', 'cache', 'evidence', `pr-required-checks-${tag}.json`);
}

/**
 * TTL for the branch-protection cache: 1 hour. Branch protection changes
 * rarely and verify runs cluster in time, so a short TTL keeps repeated
 * verifies off the API without going stale for long. The entry also records
 * the repo+branch it was read from, purely for diagnostics.
 *
 * @task T12104 (gh#1192)
 */
export const BRANCH_PROTECTION_CACHE_TTL_MS = 60 * 60 * 1000;

interface BranchProtectionCacheEntry {
  readonly schemaVersion: 1;
  /** {@link prRepoIdentity} of the checkout it was read for (T13912). */
  readonly identity?: string;
  readonly repo: string;
  readonly branch: string;
  readonly contexts: string[];
  /** T12634: `checks[].app_id` per context; absent on entries written before it. */
  readonly appIds?: Record<string, number>;
  readonly capturedAt: string;
}

function readBranchProtectionCache(
  projectRoot: string,
  identity: string,
): BranchProtectionCacheEntry | null {
  const path = branchProtectionCachePath(projectRoot, identity);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<BranchProtectionCacheEntry>;
    if (parsed.schemaVersion !== 1) return null;
    // T13912: another repository's protection (or a legacy entry) is a miss.
    if (parsed.identity !== identity) return null;
    if (typeof parsed.repo !== 'string' || parsed.repo === '') return null;
    if (typeof parsed.branch !== 'string' || parsed.branch === '') return null;
    if (!Array.isArray(parsed.contexts) || parsed.contexts.length === 0) return null;
    if (!parsed.contexts.every((c) => typeof c === 'string' && c.length > 0)) return null;
    if (typeof parsed.capturedAt !== 'string' || parsed.capturedAt === '') return null;
    const capturedMs = Date.parse(parsed.capturedAt);
    if (Number.isNaN(capturedMs)) return null;
    if (Date.now() - capturedMs > BRANCH_PROTECTION_CACHE_TTL_MS) return null;
    return parsed as BranchProtectionCacheEntry;
  } catch {
    return null;
  }
}

function writeBranchProtectionCache(projectRoot: string, entry: BranchProtectionCacheEntry): void {
  const dir = join(projectRoot, '.cleo', 'cache', 'evidence');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const finalPath = branchProtectionCachePath(projectRoot, entry.identity ?? '');
  const tmpPath = `${finalPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(entry, null, 2), 'utf-8');
  renameSync(tmpPath, finalPath);
}

/**
 * Full async required-workflow resolution (gh#1192). Precedence:
 *   1. env var → 2. project context → 3. branch protection (cached, 1h TTL)
 *   → 4. built-in default.
 *
 * The branch-protection tier is a READ-ONLY hint: any lookup failure (offline,
 * no `gh`, no branch protection, not a GitHub repo) silently falls through to
 * the built-in default — the atom never fails because the protection lookup
 * failed.
 *
 * @task T12104 (gh#1192)
 */
export async function resolveRequiredWorkflowsDetailed(
  roots: EvidenceRoots,
  opts: {
    /** Env (defaults to `process.env`). */
    readonly env?: NodeJS.ProcessEnv;
    /** Parsed `.cleo/project-context.json` (or `null`). */
    readonly projectContext?: Record<string, unknown> | null;
    /** Mock branch-protection fetcher for tests. */
    readonly fetchGhBranchProtection?: FetchGhBranchProtection;
    /** When `true`, skip the branch-protection cache read (writes still happen). */
    readonly bypassProtectionCache?: boolean;
    /** When `true`, never write the branch-protection cache (T12623 read-only planner). */
    readonly readOnly?: boolean;
  } = {},
): Promise<RequiredWorkflowsResolution> {
  // gh#1365 (T12238): caches under the store, `gh` in the repo — same split as
  // the caller. `defaultFetchGhBranchProtection` shells `gh repo view` + `gh api`.
  const { storeRoot: projectRoot, executionRoot } = roots;
  const syncTier = resolveSyncTier(opts.env ?? process.env, opts.projectContext);
  if (syncTier) return syncTier;

  const identity = prRepoIdentity(executionRoot);
  if (!opts.bypassProtectionCache) {
    const cached = readBranchProtectionCache(projectRoot, identity);
    if (cached) {
      return {
        workflows: [...cached.contexts],
        source: { tier: 'branch-protection', repo: cached.repo, branch: cached.branch },
        ...(cached.appIds ? { pins: appIdPins(cached.appIds) } : {}),
      };
    }
  }

  const fetcher = opts.fetchGhBranchProtection ?? defaultFetchGhBranchProtection;
  const fetched = await fetcher(executionRoot);
  if (fetched.ok) {
    // Best-effort cache write — never fail the resolution because the cache
    // directory was read-only or full.
    try {
      if (!opts.readOnly)
        writeBranchProtectionCache(projectRoot, {
          schemaVersion: 1,
          identity,
          repo: fetched.repo,
          branch: fetched.branch,
          contexts: fetched.contexts,
          ...(fetched.appIds ? { appIds: fetched.appIds } : {}),
          capturedAt: new Date().toISOString(),
        });
    } catch {
      /* ignore */
    }
    return {
      workflows: fetched.contexts,
      source: { tier: 'branch-protection', repo: fetched.repo, branch: fetched.branch },
      ...(fetched.appIds ? { pins: appIdPins(fetched.appIds) } : {}),
    };
  }

  // gh#1323 — do NOT fall through to `PR_REQUIRED_WORKFLOWS` here. Those are
  // CLEOCODE's gate names ('CI', 'Contracts Dep Lint'), and
  // applying them to whatever repository we happen to be pointed at is the
  // defect: in a project without them, every `pr:` atom is refused because the
  // checks it looks for belong to a different codebase. The refusal reads as
  // "your gates did not pass" when the truth is "we asked the wrong question".
  //
  // Measured on a consuming repo with GitHub Actions removed entirely: zero
  // workflow files, zero check-runs on main, and `gh pr checks` reporting
  // nothing on a PR merged minutes earlier — yet the atom still evaluated
  // against cleocode's three names and refused. 37 tasks were blocked on it.
  //
  // So return UNKNOWN and let the caller fail loudly. cleocode itself resolves
  // through the project-context tier, which is where its own list now lives —
  // a default that only one repository can satisfy is that repository's
  // configuration, not a library default.
  return {
    workflows: [],
    source: {
      tier: 'unknown',
      reason: `no required-check source for this repository (${fetched.reason})`,
    },
  };
}

// ---------------------------------------------------------------------------
// Rollup evaluation
// ---------------------------------------------------------------------------

/**
 * Collapse re-runs of one check to the run that decides it (T13506).
 *
 * The rollup lists every run of a check on the PR's head, so a check that
 * failed and was re-run green appears twice. Counting both let the stale
 * FAILURE veto the green re-run. Runs are grouped by workflow and job name;
 * the latest COMPLETED run (by `completedAt`, else `startedAt`) decides, and
 * pending runs count only when the check has no completed run. Entries without
 * a name or any timestamp are kept as-is, which is the behaviour before T13506.
 *
 * @param rollup - The PR's `statusCheckRollup`.
 * @returns The rollup with each re-run check reduced to its deciding run.
 * @task T13506
 */
export function latestCompletedRuns(
  rollup: GhPrViewPayload['statusCheckRollup'],
): GhPrViewPayload['statusCheckRollup'] {
  type Entry = GhPrViewPayload['statusCheckRollup'][number];
  const keep: Entry[] = [];
  const groups = new Map<string, Entry[]>();
  for (const check of rollup) {
    const at = check.completedAt ?? check.startedAt;
    if (!check.name || !at) {
      keep.push(check);
      continue;
    }
    const key = `${check.workflowName ?? ''}\u0000${check.name}`;
    const group = groups.get(key);
    if (group) group.push(check);
    else groups.set(key, [check]);
  }
  for (const group of groups.values()) {
    const completed = group.filter((c) => c.status === undefined || c.status === 'COMPLETED');
    if (completed.length === 0) {
      keep.push(...group);
      continue;
    }
    const time = (c: Entry): number => Date.parse(c.completedAt ?? c.startedAt ?? '') || 0;
    keep.push(completed.reduce((a, b) => (time(b) >= time(a) ? b : a)));
  }
  return keep;
}

/**
 * Inspect the `statusCheckRollup` and decide whether the required checks
 * are green.
 *
 * Required-check names from {@link PR_REQUIRED_WORKFLOWS} match against
 * EITHER the rollup entry's `workflowName` (top-level workflow like
 * `"Lockfile Check"`) OR its `name` (individual job, like `"Contracts
 * Dep Lint"` which lives under `workflowName === "CI"`). GitHub branch
 * protection lists required contexts by job name OR workflow name, and
 * the rollup may surface them at either granularity.
 *
 * ## Per-required-entry success rule
 *
 * For each entry in {@link PR_REQUIRED_WORKFLOWS}:
 *   1. At least one rollup check must match by name OR workflowName.
 *   2. At least one matching check must have `conclusion === 'SUCCESS'`.
 *   3. The match's status must be `COMPLETED` (not pending).
 *
 * Workflow-level matches (e.g. `"CI"` matches every job under CI) are
 * intentionally LENIENT: when ANY job under the workflow is `SUCCESS`,
 * the workflow counts as satisfied even if other (non-required-by-name)
 * jobs inside the same workflow are `FAILURE`. This mirrors GitHub's
 * branch-protection behavior, which gates merge on the
 * `required_status_checks[contexts]` list — administrators may merge
 * past non-required job failures, and `pr:<num>` evidence accepts that
 * reality. To enforce stricter rules, narrow the required list via the
 * {@link PR_REQUIRED_WORKFLOWS_ENV_VAR} env var to specific job names.
 *
 * A head that only had a draft run is never green (T16335): the workflow
 * reports its aggregate as `"<required> (draft…"` and no check under the
 * required name, so the draft's green lint jobs do not satisfy it.
 *
 * @internal
 * @task T9764
 * @task T12104 (gh#1198)
 * @task T16335
 */
export function evaluateRollup(
  rollup: GhPrViewPayload['statusCheckRollup'],
  requiredWorkflows: readonly string[],
  opts: {
    /**
     * Human-readable source of the required list (see
     * {@link describeRequiredWorkflowsSource}), named in the missing-workflows
     * rejection so the reader knows which tier produced it (gh#1198).
     */
    readonly requiredSource?: string;
    /** PR number, embedded in the missing-workflows rejection header. */
    readonly prNumber?: number;
  } = {},
):
  | { ok: true; successCount: number; totalChecks: number }
  | { ok: false; reason: string; checksStatus: RequiredChecksStatus } {
  const totalChecks = rollup.length;
  let successCount = 0;

  // For each required entry, track:
  //   - whether ANY rollup check matched (by name OR workflowName)
  //   - whether a matching check had conclusion=SUCCESS
  //   - whether a matching check that matched BY NAME exactly was FAILURE
  //     (job-name matches are strict; workflow-name matches are lenient)
  //   - whether a matching check is pending
  interface MatchStatus {
    seen: boolean;
    success: boolean;
    nameMatchFailure: string[];
    pending: string[];
  }
  const status = new Map<string, MatchStatus>(
    requiredWorkflows.map((r) => [
      r,
      { seen: false, success: false, nameMatchFailure: [], pending: [] },
    ]),
  );

  const names = rollup.map((check) => check.name ?? '');
  const draftOnly = new Set(
    requiredWorkflows.filter(
      (req) => !names.includes(req) && names.some((name) => name.startsWith(`${req} (draft`)),
    ),
  );

  for (const check of latestCompletedRuns(rollup)) {
    if (check.conclusion === 'SUCCESS') successCount++;
    const workflow = check.workflowName ?? '';
    const name = check.name ?? '';
    const qualifiedName = workflow && name ? `${workflow} / ${name}` : '';

    for (const req of requiredWorkflows) {
      const nameMatch = req === name || (qualifiedName !== '' && req === qualifiedName);
      const workflowMatch = req === workflow;
      if (!nameMatch && !workflowMatch) continue;
      const entry = status.get(req);
      if (!entry) continue;
      entry.seen = true;
      const isPending =
        check.status !== undefined && check.status !== 'COMPLETED' && check.status !== 'NEUTRAL';
      if (isPending) {
        entry.pending.push(qualifiedName || name || '(unnamed)');
        continue;
      }
      if (draftOnly.has(req)) continue;
      // SUCCESS or SKIPPED (conditional skip) both count as satisfying
      // the gate. SKIPPED is what GitHub Actions emits when a job's `if:`
      // condition evaluates false — that's a legitimate "this didn't
      // need to run" outcome, not a failure.
      if (check.conclusion === 'SUCCESS' || check.conclusion === 'SKIPPED') {
        entry.success = true;
      }
      if (
        nameMatch &&
        check.conclusion !== undefined &&
        check.conclusion !== null &&
        check.conclusion !== 'SUCCESS' &&
        check.conclusion !== 'SKIPPED' &&
        check.conclusion !== 'NEUTRAL'
      ) {
        // Exact-name or workflow-qualified job match with FAILURE/CANCELLED/TIMED_OUT/etc.
        // is fatal — the named gate explicitly failed and cannot be excused by a sibling
        // workflow success.
        entry.nameMatchFailure.push(req === qualifiedName ? qualifiedName : name);
      }
    }
  }

  const missing: string[] = [];
  const pending: string[] = [];
  const failures: string[] = [];

  for (const [req, entry] of status) {
    if (!entry.seen) {
      missing.push(req);
      continue;
    }
    if (entry.nameMatchFailure.length > 0) {
      failures.push(`${req} (${entry.nameMatchFailure.join(', ')})`);
      continue;
    }
    if (!entry.success) {
      if (entry.pending.length > 0) {
        pending.push(`${req} (${entry.pending.slice(0, 3).join(', ')})`);
      } else {
        failures.push(
          `${req} (${draftOnly.has(req) ? 'only a draft run, which skips the tests' : 'no SUCCESS check found'})`,
        );
      }
    }
  }

  // T15241 (AC3): failures ALWAYS win over pending and missing, and pending
  // wins over missing. A PR with one failed/cancelled/pending required check
  // plus one absent required check MUST NOT report `checksStatus: 'missing'`,
  // which would otherwise allow a docs-only scope gate to treat it as N/A.
  if (failures.length > 0) {
    return {
      ok: false,
      checksStatus: 'failed',
      reason:
        `Required PR checks failed: ${failures.slice(0, 5).join(', ')}` +
        `${failures.length > 5 ? '…' : ''}. Cannot accept pr atom — CI was not green.`,
    };
  }

  if (pending.length > 0) {
    return {
      ok: false,
      checksStatus: 'pending',
      reason:
        `Required PR checks are still pending: ${pending.slice(0, 5).join(', ')}` +
        `${pending.length > 5 ? '…' : ''}. Re-run verify after CI completes.`,
    };
  }

  if (missing.length > 0) {
    // gh#1198: print BOTH sides of the comparison plus the source of the
    // required list. The old wording ("Required workflows did not run for
    // this PR") asserted a fact about the PR and sent agents investigating a
    // green PR when the actual problem was a required list that does not
    // match the repo.
    const requiredLines = requiredWorkflows.map((req) => {
      const found = status.get(req)?.seen ?? false;
      return `    - ${req}  ${found ? 'FOUND' : 'NOT FOUND'} on this PR`;
    });
    const runLines = rollup.slice(0, 10).map((check) => {
      const label = check.name ?? check.workflowName ?? '(unnamed)';
      const outcome = check.conclusion ?? check.status ?? 'UNKNOWN';
      return `    - ${label}  ${outcome}`;
    });
    const prRef = opts.prNumber !== undefined ? `PR #${opts.prNumber}` : 'this PR';
    return {
      ok: false,
      checksStatus: 'missing',
      reason:
        `Cannot accept pr atom for ${prRef} — required gates were not found on this PR.\n\n` +
        `  required workflows (source: ${opts.requiredSource ?? 'unknown'})\n` +
        `${requiredLines.join('\n')}\n` +
        `  workflows actually run on ${prRef}\n` +
        `${runLines.length > 0 ? runLines.join('\n') : '    (none)'}` +
        `${rollup.length > 10 ? `\n    …and ${rollup.length - 10} more` : ''}\n\n` +
        `  If none of the required names exist in this repo, the required list does not\n` +
        `  match this project. Override via the ${PR_REQUIRED_WORKFLOWS_ENV_VAR} env var\n` +
        `  (comma-separated) or the \`${PR_REQUIRED_WORKFLOWS_CONTEXT_KEY}\` key in\n` +
        `  \`.cleo/project-context.json\` (an empty array means no required workflows).`,
    };
  }

  return { ok: true, successCount, totalChecks };
}

// ---------------------------------------------------------------------------
// Merge-commit checks (T13611)
// ---------------------------------------------------------------------------

/**
 * Fetches the check runs recorded on a merge commit (its default-branch push
 * run), in `statusCheckRollup` shape. Injectable for tests.
 *
 * @task T13611
 */
export type FetchGhCommitCheckRuns = (
  sha: string,
  cwd: string,
) => Promise<
  { ok: true; checks: GhPrViewPayload['statusCheckRollup'] } | { ok: false; reason: string }
>;

/**
 * Whether any latest check in `rollup` matching one of `requiredWorkflows`
 * (by exact job name, workflow name, or workflow-qualified `"<workflow> / <name>"`)
 * is still pending or concluded without `SUCCESS`/`SKIPPED`/`NEUTRAL` (T15241 AC3).
 *
 * Guards the docs-only `not-applicable` rescue so a failed or pending job under
 * a required workflow never turns into `not-applicable`, even if another job in
 * the workflow succeeded alongside a missing sibling check.
 */
function findBadRequiredCheck(
  rollup: GhPrViewPayload['statusCheckRollup'],
  requiredWorkflows: readonly string[],
): { status: 'failed' | 'pending'; label: string } | null {
  let pendingLabel: string | null = null;
  for (const check of latestCompletedRuns(rollup)) {
    const workflow = check.workflowName ?? '';
    const name = check.name ?? '';
    const qualifiedName = workflow && name ? `${workflow} / ${name}` : '';
    const matched = requiredWorkflows.some(
      (req) => req === name || req === workflow || (qualifiedName !== '' && req === qualifiedName),
    );
    if (!matched) continue;
    const label = qualifiedName || name || workflow || '(unnamed)';
    const isPending =
      check.status !== undefined && check.status !== 'COMPLETED' && check.status !== 'NEUTRAL';
    if (isPending) {
      pendingLabel ??= label;
      continue;
    }
    if (
      check.conclusion !== 'SUCCESS' &&
      check.conclusion !== 'SKIPPED' &&
      check.conclusion !== 'NEUTRAL'
    ) {
      return { status: 'failed', label };
    }
  }
  return pendingLabel !== null ? { status: 'pending', label: pendingLabel } : null;
}

/**
 * Default {@link FetchGhCommitCheckRuns}: `gh api
 * repos/{owner}/{repo}/commits/<sha>/check-runs` joined with `actions/runs`
 * so each merge-commit job keeps both its job `name` and its parent
 * `workflowName`, and zero-job queued/failed workflow runs remain visible
 * (T13611, T15241).
 *
 * @task T13611
 * @task T15241
 */
export const defaultFetchGhCommitCheckRuns: FetchGhCommitCheckRuns = async (sha, cwd) => {
  if (!isGitWorkTree(cwd) || !isGhCliAvailable()) {
    return {
      ok: false,
      reason: `gh cannot query check runs from ${cwd} (no work tree or gh CLI).`,
    };
  }
  const repo = ghRepo(cwd) ?? '{owner}/{repo}';
  let stdout: string;
  try {
    stdout = execQuerySync(
      'gh',
      [
        'api',
        '--paginate',
        `repos/${repo}/commits/${sha}/check-runs?per_page=100`,
        '--jq',
        '.check_runs[] | {name, status, conclusion, started_at, completed_at, details_url, check_suite_id: .check_suite.id, workflow_name}',
      ],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
        timeout: ghQueryTimeoutMs(),
      }),
    );
  } catch (err) {
    if (isGhTimeout(err)) return { ok: false, reason: ghTimeoutReason(`gh api ${sha} check-runs`) };
    return { ok: false, reason: `gh api check-runs for ${sha.slice(0, 12)} failed` };
  }
  const rawCheckRuns: Record<string, unknown>[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      rawCheckRuns.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      return {
        ok: false,
        reason: `gh api check-runs for ${sha.slice(0, 12)} returned malformed JSON`,
      };
    }
  }

  // Join check-runs against GitHub Actions workflow runs for `sha` so every
  // job preserves its `workflowName` (matching required workflow names like
  // "CI" and workflow-qualified names like "CI / Unit Tests"), and so workflow
  // runs with zero materialized jobs (queued, startup_failure, cancelled) can
  // never appear as missing (T15241 AC3).
  let wfStdout: string;
  try {
    wfStdout = execQuerySync(
      'gh',
      [
        'api',
        '--paginate',
        `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
        '--jq',
        '.workflow_runs[] | {id, name, check_suite_id, status, conclusion, run_started_at, updated_at}',
      ],
      boundedExecOptions({
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd,
        timeout: ghQueryTimeoutMs(),
      }),
    );
  } catch (err) {
    if (isGhTimeout(err)) {
      return { ok: false, reason: ghTimeoutReason(`gh api ${sha} actions/runs`) };
    }
    return { ok: false, reason: `gh api actions/runs for ${sha.slice(0, 12)} failed` };
  }

  interface RawWorkflowRun {
    id: number;
    name: string;
    checkSuiteId?: number;
    status: string | null;
    conclusion: string | null;
    startedAt: string | null;
    completedAt: string | null;
  }
  const workflowRuns: RawWorkflowRun[] = [];
  const wfByRunId = new Map<number, string>();
  const wfBySuiteId = new Map<number, { id: number; name: string }>();
  for (const line of wfStdout.split('\n')) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        reason: `gh api actions/runs for ${sha.slice(0, 12)} returned malformed JSON`,
      };
    }
    const items = Array.isArray(parsed['workflow_runs'])
      ? (parsed['workflow_runs'] as Record<string, unknown>[])
      : [parsed];
    for (const w of items) {
      if (typeof w !== 'object' || w === null) continue;
      const id = typeof w['id'] === 'number' ? w['id'] : 0;
      const name = typeof w['name'] === 'string' ? w['name'] : '';
      const checkSuiteId =
        typeof w['check_suite_id'] === 'number' ? w['check_suite_id'] : undefined;
      if (id > 0 && name) wfByRunId.set(id, name);
      if (checkSuiteId !== undefined && name) {
        const prev = wfBySuiteId.get(checkSuiteId);
        if (!prev || id >= prev.id) wfBySuiteId.set(checkSuiteId, { id, name });
      }
      if (name) {
        workflowRuns.push({
          id,
          name,
          ...(checkSuiteId !== undefined ? { checkSuiteId } : {}),
          status: typeof w['status'] === 'string' ? w['status'] : null,
          conclusion: typeof w['conclusion'] === 'string' ? w['conclusion'] : null,
          startedAt: typeof w['run_started_at'] === 'string' ? w['run_started_at'] : null,
          completedAt: typeof w['updated_at'] === 'string' ? w['updated_at'] : null,
        });
      }
    }
  }

  const upper = (v: unknown): string | null => (typeof v === 'string' ? v.toUpperCase() : null);
  const checks: GhPrViewPayload['statusCheckRollup'] = [];
  const matchedRunIds = new Set<number>();
  const matchedSuiteIds = new Set<number>();

  for (const run of rawCheckRuns) {
    const detailsMatch =
      typeof run['details_url'] === 'string'
        ? /\/actions\/runs\/(\d+)/.exec(run['details_url'])
        : null;
    const detailsRunId = detailsMatch ? Number(detailsMatch[1]) : undefined;
    const suiteId = typeof run['check_suite_id'] === 'number' ? run['check_suite_id'] : undefined;
    let workflowName: string | undefined;
    if (detailsRunId !== undefined && wfByRunId.has(detailsRunId)) {
      workflowName = wfByRunId.get(detailsRunId);
      matchedRunIds.add(detailsRunId);
    } else if (suiteId !== undefined && wfBySuiteId.has(suiteId)) {
      const wf = wfBySuiteId.get(suiteId);
      workflowName = wf?.name;
      if (wf && wf.id > 0) matchedRunIds.add(wf.id);
      matchedSuiteIds.add(suiteId);
    } else if (typeof run['workflow_name'] === 'string' && run['workflow_name'].length > 0) {
      workflowName = run['workflow_name'];
    }
    checks.push({
      ...(typeof run['name'] === 'string' ? { name: run['name'] } : {}),
      ...(workflowName ? { workflowName } : {}),
      status: upper(run['status']) ?? 'COMPLETED',
      conclusion: upper(run['conclusion']),
      startedAt: typeof run['started_at'] === 'string' ? run['started_at'] : null,
      completedAt: typeof run['completed_at'] === 'string' ? run['completed_at'] : null,
    });
  }

  // Emit workflow-level entries for workflow runs that had no check-run jobs
  // materialized (e.g. queued, startup_failure, or cancelled before any job
  // started) so they are judged as pending/failed rather than missing.
  for (const wf of workflowRuns) {
    const alreadyMatched =
      (wf.id > 0 && matchedRunIds.has(wf.id)) ||
      (wf.checkSuiteId !== undefined && matchedSuiteIds.has(wf.checkSuiteId));
    if (alreadyMatched) continue;
    checks.push({
      name: wf.name,
      workflowName: wf.name,
      status: upper(wf.status) ?? 'COMPLETED',
      conclusion: upper(wf.conclusion),
      startedAt: wf.startedAt,
      completedAt: wf.completedAt,
    });
  }

  return { ok: true, checks };
};

// ---------------------------------------------------------------------------
// Top-level resolver
// ---------------------------------------------------------------------------

/**
 * Options for {@link resolvePrEvidenceAtom}. Allows test injection of a
 * mock `gh` wrapper plus an env override so tests do not have to mutate
 * `process.env`.
 *
 * @task T9764
 */
export interface ResolvePrEvidenceAtomOptions {
  /** Mock `gh` wrapper for tests; defaults to {@link defaultFetchGhPrPayload}. */
  readonly fetchGhPrPayload?: FetchGhPrPayload;
  /** Env (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** When `true`, bypass cache reads (PR-result cache and branch-protection cache). Cache writes always happen. */
  readonly bypassCache?: boolean;
  /**
   * Parsed `.cleo/project-context.json` (or `null`). Tier between env and the
   * built-in default for required-workflow resolution (gh#1104). @task T12014
   */
  readonly projectContext?: Record<string, unknown> | null;
  /**
   * Mock branch-protection fetcher for tests; defaults to
   * {@link defaultFetchGhBranchProtection}. Only consulted when neither the
   * env var nor the project context declares a required-workflow list
   * (gh#1192). @task T12104
   */
  readonly fetchGhBranchProtection?: FetchGhBranchProtection;
  /**
   * Mock PR files page fetcher for tests; defaults to
   * {@link defaultFetchGhPrFilesPage}. Consulted only when `gh pr view`
   * returned fewer files than the PR's `changedFiles` count. @task T12358
   */
  readonly fetchGhPrFilesPage?: FetchGhPrFilesPage;
  /**
   * When `true`, persist nothing: neither the PR-result cache nor the
   * branch-protection cache is written. Reads still happen. Used by the
   * read-only `cleo done --plan` planner, which must leave `.cleo/` untouched.
   * @task T12623
   */
  readonly readOnly?: boolean;
  /**
   * Mock merge-commit check-run fetcher for tests; defaults to
   * {@link defaultFetchGhCommitCheckRuns}. Consulted only when the PR's own
   * rollup is not green. @task T13611
   */
  readonly fetchGhCommitCheckRuns?: FetchGhCommitCheckRuns;
  /**
   * Injectable scope-manifest fetchers for `evidence.ciScopeGate` (D11295,
   * T15241). Defaults to GitHub Actions API + `gh run download`.
   */
  readonly scopeManifestDeps?: ResolveCiScopeManifestDeps;
}

/**
 * Validate a `pr:<number>` atom end-to-end.
 *
 * Steps:
 *   1. Cache lookup — return immediately on a fresh hit.
 *   2. Fetch `gh pr view <num> --json …`.
 *   3. Schema-validate the payload.
 *   4. Reject non-merged PRs (`state !== 'MERGED'` or null `mergedAt`).
 *   5. Resolve the required-workflow list (env → project context → branch
 *      protection → built-in default; gh#1192).
 *   6. Evaluate the status-check rollup against required workflows.
 *   7. When `gh pr view` truncated the file list (>100 files), paginate the
 *      PR files API for the complete inventory (T12358).
 *   8. Persist a complete result to cache and return.
 *
 * @param prNumber - PR number (positive integer).
 * @param projectRoot - Absolute path to the project root (for cache + cwd).
 * @param opts - Optional overrides for testing.
 * @returns Validation result envelope.
 *
 * @task T9764
 * @task T12104
 */
export async function resolvePrEvidenceAtom(
  prNumber: number,
  roots: EvidenceRoots,
  opts: ResolvePrEvidenceAtomOptions = {},
): Promise<PrAtomResolution> {
  // gh#1365 (T12238). This atom needs BOTH roots and a swap would be as wrong
  // as the original single root.
  //
  //   storeRoot     — the PR-result cache and branch-protection cache, which
  //                   live under `.cleo/` and are CLEO's own records.
  //   executionRoot — the cwd handed to `gh`. `gh` performs its OWN repo
  //                   discovery by walking up from its cwd; given a store root
  //                   whose git checkout is a subdirectory, it finds no
  //                   repository before the mount point and fails with
  //                   "fatal: not a git repository". No resolver threaded
  //                   inside CLEO can reach that — only its cwd can.
  //
  // Measured in production on v2026.9.5: `cleo verify --evidence "pr:712"`
  // failed with that exact git error, and the identical command succeeded on
  // the first try with GIT_DIR/GIT_WORK_TREE set.
  const { storeRoot: projectRoot, executionRoot } = roots;
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return {
      ok: false,
      reason: `pr atom: prNumber must be a positive integer, got ${prNumber}`,
      codeName: 'E_EVIDENCE_INVALID',
    };
  }

  // Cache lookup, per repository (T13912): PR numbers are only unique per repo.
  // T15241 (AC4): validate `evidence.ciScopeGate` BEFORE consulting the cache
  // so a malformed config fails closed immediately and every pin field
  // (`name`, `app`, `workflow`, `artifact`, `codeRoots`, `allowBackfill`) keys
  // the cache lookup.
  const repo = prRepoIdentity(executionRoot);
  const scopeGateSpec = readCiScopeGateDetailed(opts.projectContext);
  if (scopeGateSpec.configured && !scopeGateSpec.ok) {
    return {
      ok: false,
      reason: `PR #${prNumber} cannot evaluate evidence.ciScopeGate: ${scopeGateSpec.reason}`,
      // @sync-invariant none:input-shape malformed ciScopeGate config is refused before any cache read or write
      codeName: 'E_EVIDENCE_INSUFFICIENT',
    };
  }
  const activeScopeGateConfig =
    scopeGateSpec.configured && scopeGateSpec.ok ? scopeGateSpec.config : null;
  const expectedScopeGatePinKey = activeScopeGateConfig
    ? ciScopeGatePinKey(activeScopeGateConfig)
    : undefined;
  if (!opts.bypassCache) {
    const cached = readCacheEntry(projectRoot, prNumber, repo, expectedScopeGatePinKey);
    const pinOk =
      cached !== null &&
      (activeScopeGateConfig === null ||
        cached.scopeManifest === undefined ||
        scopeManifestMatchesPin(cached.scopeManifest, activeScopeGateConfig));
    if (cached && pinOk) {
      return {
        ok: true,
        prNumber: cached.prNumber,
        mergeCommitSha: cached.mergeCommitSha,
        mergedAt: cached.mergedAt,
        successCount: cached.successCount,
        totalChecks: cached.totalChecks,
        cacheHit: true,
        title: cached.title,
        body: cached.body,
        headRefName: cached.headRefName,
        ...(typeof cached.headRefOid === 'string' ? { headRefOid: cached.headRefOid } : {}),
        changedPaths: cached.changedPaths,
        changedFileCount: cached.changedFileCount,
        ...(cached.scopeManifest !== undefined ? { scopeManifest: cached.scopeManifest } : {}),
      };
    }
  }

  const fetch = opts.fetchGhPrPayload ?? defaultFetchGhPrPayload;
  // T12308: the store root travels WITH the execution root so the default
  // fetcher's work-tree failure can name the declaration that was honoured or
  // the sibling checkouts that made the choice ambiguous. Deliberately passed
  // rather than checked here: an injected fetcher does not shell out to `gh`,
  // so it has no repository to discover and must keep bypassing the question
  // entirely (gh#1462's original split, and what 29 tests depend on).
  // T16533: a caller that wants a fresh read gets one within a sweep too, once per PR.
  if (opts.bypassCache) forgetGhAnswers(`"pr","view","${prNumber}"`);
  const fetched = await fetch(prNumber, executionRoot, projectRoot);
  if (!fetched.ok) {
    return {
      ok: false,
      reason: fetched.reason,
      // gh#1462: the default fetcher distinguishes "no work tree here" from
      // "the tool ran and failed"; injected fetchers keep the old code.
      codeName: fetched.codeName ?? 'E_EVIDENCE_TOOL_FAILED',
    };
  }

  const parsed = ghPrViewSchema.safeParse(fetched.payload);
  if (!parsed.success) {
    return {
      ok: false,
      reason: `gh pr view payload failed schema validation: ${parsed.error.message}`,
      codeName: 'E_EVIDENCE_TOOL_FAILED',
    };
  }

  const payload = parsed.data;

  if (payload.state !== 'MERGED') {
    return {
      ok: false,
      reason:
        `PR #${prNumber} is in state '${payload.state}' — pr atom requires state=MERGED. ` +
        `Merge the PR (or use a different atom kind) before verifying with pr:<num>.`,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
    };
  }

  if (!payload.mergedAt) {
    return {
      ok: false,
      reason: `PR #${prNumber} reports state=MERGED but mergedAt is null — possible API race.`,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
    };
  }

  const required = await resolveRequiredWorkflowsDetailed(roots, {
    env: opts.env,
    projectContext: opts.projectContext,
    fetchGhBranchProtection: opts.fetchGhBranchProtection,
    bypassProtectionCache: opts.bypassCache,
    readOnly: opts.readOnly,
  });
  // gh#1323 — an UNDETERMINED required set is not a failing one. Refuse here,
  // before the rollup is evaluated, because evaluating an empty required list
  // would silently ACCEPT every PR, and evaluating a foreign list refuses every
  // PR with `E_EVIDENCE_TESTS_FAILED` — a code that asserts the tests ran and
  // failed. Neither is true. The honest answer names what could not be
  // determined and how to declare it.
  if (required.source.tier === 'unknown') {
    return {
      ok: false,
      reason:
        `Cannot determine the required checks for this repository, so PR #${prNumber} ` +
        `cannot be accepted as evidence (${required.source.reason}).\n\n` +
        `  This is NOT a statement that the PR's checks failed — CLEO does not know ` +
        `which checks\n  this project requires, and will not guess with another ` +
        `project's gate names.\n\n` +
        `  Declare them, whichever is true:\n` +
        `    - this project requires checks: set \`${PR_REQUIRED_WORKFLOWS_CONTEXT_KEY}\` in\n` +
        `      \`.cleo/project-context.json\` to their exact names, or export ` +
        `${PR_REQUIRED_WORKFLOWS_ENV_VAR}\n` +
        `    - this project requires NONE (no CI, or none gating merges): set ` +
        `\`${PR_REQUIRED_WORKFLOWS_CONTEXT_KEY}\`\n      to an explicit empty array ` +
        `\`[]\` — a MERGED PR then satisfies the atom on its own\n` +
        `    - or configure branch protection on the default branch, which CLEO reads ` +
        `directly\n\n` +
        `  In a repository with no CI at all, \`commit:<sha>;note:<why>\` for ` +
        `\`implemented\` plus\n  \`tool:test\` / \`tool:lint\` for the rest is the ` +
        `honest path.`,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
    };
  }

  const mergeCommitSha = payload.mergeCommit?.oid;
  const rollupOptions = {
    requiredSource: describeRequiredWorkflowsSource(required.source),
    prNumber,
  };
  const pins = readRequiredCheckPins(opts.projectContext);
  const prRequired = required.workflows.filter((name) => pins[name]?.event !== 'push');
  let rollupResult = evaluateRollup(payload.statusCheckRollup, prRequired, rollupOptions);
  // T14831: keep each evaluation's structured status, so a caller can tell
  // "never found" from failed or pending without reading the joined text.
  let checksStatus: RequiredChecksStatus[] = rollupResult.ok ? [] : [rollupResult.checksStatus];
  // T13611: the PR head's last run can stay red from a stale merge ref while
  // the merged change itself passed. Every required check green on the merge
  // commit's own (default-branch push) run proves the merged code; red or
  // missing there, the refusal stands.
  let mergeChecks: GhPrViewPayload['statusCheckRollup'] = [];
  if (!rollupResult.ok && mergeCommitSha && /^[0-9a-f]{40}$/i.test(mergeCommitSha)) {
    const fetchMerge = opts.fetchGhCommitCheckRuns ?? defaultFetchGhCommitCheckRuns;
    const merged = await fetchMerge(mergeCommitSha, executionRoot);
    if (merged.ok) mergeChecks = merged.checks;
    const onMerge = merged.ok
      ? evaluateRollup(merged.checks, prRequired, rollupOptions)
      : // Unreadable merge-commit checks prove nothing either way: not "missing".
        { ok: false as const, reason: merged.reason, checksStatus: 'failed' as const };
    if (!onMerge.ok) checksStatus = [...checksStatus, onMerge.checksStatus];
    rollupResult = onMerge.ok
      ? onMerge
      : {
          ok: false,
          checksStatus: onMerge.checksStatus,
          reason: `${rollupResult.reason} The merge commit ${mergeCommitSha.slice(0, 12)} does not prove it either: ${onMerge.reason}`,
        };
  }
  const changedFileCount = payload.changedFiles ?? -1;
  let changedPaths = payload.files?.map((file) => file.path) ?? [];
  let changedFilesError: string | undefined;
  let changedPathsCollected = false;
  const ensureChangedPaths = async (): Promise<void> => {
    if (changedPathsCollected) return;
    changedPathsCollected = true;
    // T12358: `gh pr view --json files` stops at the first 100 files. When the
    // PR reports more, read the full inventory from the paginated REST API; a
    // failure keeps the larger partial list and its reason so contextual
    // validation refuses the incomplete coverage instead of guessing.
    if (changedFileCount > changedPaths.length) {
      const collected = await collectPrChangedFiles(
        prNumber,
        changedFileCount,
        executionRoot,
        opts.fetchGhPrFilesPage ?? defaultFetchGhPrFilesPage,
      );
      if (collected.ok) {
        changedPaths = collected.paths;
      } else {
        if (collected.paths.length > changedPaths.length) changedPaths = collected.paths;
        changedFilesError = collected.reason;
      }
    }
  };

  // D11295 (T15241): pinned always-running scope gate + signed-by-run manifest.
  // Only an explicit verified `not-applicable` manifest can satisfy a docs-only
  // PR whose heavy required checks were absent; failed, cancelled, pending,
  // unreadable, classifier-error, code, mixed, code-root, and workflow-edit
  // results remain strictly fail-closed.
  let scopeManifest: CiScopeManifestRef | undefined;
  if (activeScopeGateConfig !== null) {
    if (mergeCommitSha && /^[0-9a-f]{40}$/i.test(mergeCommitSha)) {
      await ensureChangedPaths();
      const pinnedWorkflows = new Set<string>([activeScopeGateConfig.workflow]);
      for (const name of required.workflows) {
        const wf = pins[name]?.workflow;
        if (wf) pinnedWorkflows.add(wf);
      }
      const mainOnly = changedPaths.some((p) => {
        const norm = p.replace(/^\.\//, '');
        return (
          norm.startsWith('.github/workflows/') ||
          [...pinnedWorkflows].some((wf) => {
            const file = requiredWorkflowFile(wf);
            return file ? norm === file : false;
          })
        );
      });
      const scopeRes = await resolveCiScopeManifest(
        {
          config: activeScopeGateConfig,
          executionRoot,
          repository: originRepoSlug(executionRoot),
          prNumber,
          ...(payload.headRefOid ? { headSha: payload.headRefOid } : {}),
          mergeCommitSha,
          changedPaths,
          ...(changedFilesError !== undefined ? { changedFilesError } : {}),
          mainOnly,
        },
        opts.scopeManifestDeps,
      );
      if (!rollupResult.ok) {
        const onlyMissing =
          checksStatus.length > 0 && checksStatus.every((status) => status === 'missing');
        const badObserved =
          findBadRequiredCheck(payload.statusCheckRollup, prRequired) ??
          findBadRequiredCheck(mergeChecks, prRequired);
        if (scopeRes.ok && scopeRes.notApplicable && onlyMissing && badObserved === null) {
          scopeManifest = scopeRes.ref;
          rollupResult = {
            ok: true,
            successCount: Math.max(1, payload.statusCheckRollup.length),
            totalChecks: Math.max(1, payload.statusCheckRollup.length),
          };
        } else {
          const scopeDetail =
            badObserved !== null
              ? `Observed ${badObserved.status} required check "${badObserved.label}" — bad or pending CI never becomes not-applicable.`
              : scopeRes.ok
                ? `Pinned scope gate "${activeScopeGateConfig.name}" (run ${scopeRes.ref.runId}) classified PR #${prNumber} as ${scopeRes.manifest.classification} (required jobs must pass).`
                : `Pinned scope gate "${activeScopeGateConfig.name}": ${scopeRes.reason}`;
          const scopeStatus: RequiredChecksStatus | null =
            badObserved !== null
              ? badObserved.status
              : !scopeRes.ok
                ? scopeRes.status === 'pending'
                  ? 'pending'
                  : scopeRes.status === 'missing'
                    ? 'missing'
                    : 'failed'
                : null;
          return {
            ok: false,
            reason: `${rollupResult.reason}\n  ${scopeDetail}`,
            // @sync-invariant none:input-shape unverified or non-applicable-ineligible scope gate fails closed before write
            codeName: 'E_EVIDENCE_TESTS_FAILED',
            checksStatus: scopeStatus ? [...checksStatus, scopeStatus] : checksStatus,
          };
        }
      } else if (scopeRes.ok) {
        scopeManifest = scopeRes.ref;
      } else if (scopeRes.status !== 'missing') {
        return {
          ok: false,
          reason: `PR #${prNumber} scope gate "${activeScopeGateConfig.name}" failed verification: ${scopeRes.reason}`,
          // @sync-invariant none:input-shape failed/mismatched/classifier-error scope gate refuses PR evidence before write
          codeName: 'E_EVIDENCE_TESTS_FAILED',
          checksStatus: [scopeRes.status === 'pending' ? 'pending' : 'failed'],
        };
      }
    }
  }

  if (!rollupResult.ok) {
    return {
      ok: false,
      reason: rollupResult.reason,
      codeName: 'E_EVIDENCE_TESTS_FAILED',
      checksStatus,
    };
  }

  if (!mergeCommitSha || !/^[0-9a-f]{40}$/i.test(mergeCommitSha)) {
    return {
      ok: false,
      codeName: 'E_EVIDENCE_INSUFFICIENT',
      reason: `PR #${prNumber} has no verified merge commit identity; its head commit cannot substitute.`,
    };
  }
  await ensureChangedPaths();
  const changes = {
    title: payload.title ?? '',
    body: payload.body ?? '',
    headRefName: payload.headRefName ?? '',
    ...(payload.headRefOid ? { headRefOid: payload.headRefOid } : {}),
    changedPaths,
    changedFileCount,
    ...(scopeManifest !== undefined ? { scopeManifest } : {}),
  };
  const entry: PrCacheEntry = {
    schemaVersion: 2,
    ...changes,
    key: buildCacheKey(repo, prNumber, payload.mergedAt, expectedScopeGatePinKey),
    repo,
    prNumber,
    mergeCommitSha,
    mergedAt: payload.mergedAt,
    successCount: rollupResult.successCount,
    totalChecks: rollupResult.totalChecks,
    capturedAt: new Date().toISOString(),
    ...(expectedScopeGatePinKey !== undefined ? { scopeGatePinKey: expectedScopeGatePinKey } : {}),
  };

  // Best-effort cache write — never fail the resolution because the cache
  // directory was read-only or full. An incomplete inventory is never cached
  // (T12358): a transient page failure must not pin the refusal.
  if (changedPaths.length === changedFileCount && !opts.readOnly) {
    try {
      writeCacheEntry(projectRoot, entry);
    } catch {
      /* ignore */
    }
  }

  return {
    ok: true,
    prNumber,
    mergeCommitSha,
    mergedAt: payload.mergedAt,
    successCount: rollupResult.successCount,
    totalChecks: rollupResult.totalChecks,
    cacheHit: false,
    ...changes,
    ...(changedFilesError !== undefined ? { changedFilesError } : {}),
  };
}
