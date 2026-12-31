/**
 * Worktree creation operation for @cleocode/worktree.
 *
 * Creates a git worktree at the canonical XDG path per D029:
 *   `~/.local/share/cleo/worktrees/<projectHash>/<taskId>/`
 *
 * Also:
 *   - Applies git worktree lock to prevent accidental pruning.
 *   - Runs declarative `post-create` hooks (D030 native lift).
 *   - Applies `.cleo/worktree-include` patterns (D030 native lift).
 *   - Constructs the agent env-var block and prompt preamble.
 *
 * @task T1161
 */

import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CreateWorktreeFailure,
  CreateWorktreeOptions,
  CreateWorktreeResult,
  DestroyWorktreeResult,
  WorktreeHook,
  WorktreeInstallOutcome,
  WorktreeLockAcquisition,
} from '@cleocode/contracts';

/**
 * Extended result type including the bootstrap field.
 *
 * Creation always supplies the canonical bootstrap result.
 */
interface CreateWorktreeResultWithBootstrap extends CreateWorktreeResult {
  bootstrap: NonNullable<CreateWorktreeResult['bootstrap']>;
  /** Glob patterns actually excluded via sparse-checkout (T9226). */
  appliedExcludePatterns: string[];
  /**
   * The sparse-checkout scope applied to the worktree (T9807), or `null` when
   * no scope was requested or the operation failed.
   */
  appliedScope: string | null;
}

import { BRANCH_LOCK_ERROR_CODES } from '@cleocode/contracts/branch-lock.js';
import {
  getCleoWorktreesRoot,
  getNoindexWorktreesBase,
  pathEnvKey,
  prependPathEntry,
} from '@cleocode/paths';
import {
  countUnmergedCommits,
  getGitRoot,
  gitSilent,
  gitSync,
  resolveHeadRef,
  unregisterMissingWorktree,
} from './git.js';
import { computeProjectHash, resolveTaskWorktreePath } from './paths.js';
import {
  addWorktreeToSentinelIndex,
  appendWorktreeAuditLog,
  readRecordedWorktreeBase,
  removeWorktreeFromSentinelIndex,
} from './worktree-audit.js';
import { disposeOwnedWorktree } from './worktree-dispose.js';
import { acquireWorktreeTaskLock, releaseWorktreeTaskLock } from './worktree-lock.js';
import { assertNoWorktreeConfigLeak, ensureWorktreeBuildReady } from './worktree-preflight.js';

/**
 * Assert that targetPath is a place CLEO may put a worktree. Throws
 * E_WT_LOCATION_FORBIDDEN if not.
 *
 * T14803 (2026-12-10, CLEO owner decision superseding the D009 root): new
 * worktrees go only under ~/Worktrees.noindex/<project>/ (see
 * getNoindexWorktreesBase). A worktree that already exists in the legacy root
 * '<cleoHome>/worktrees/<hash>/' is still accepted, so a re-spawn reuses it;
 * nothing is moved. As under D009 there is no escape hatch.
 *
 * @param targetPath - Absolute path that will be passed to git worktree add.
 * @throws Error with code E_WT_LOCATION_FORBIDDEN when outside both rules.
 *
 * @task T9809
 * @task T14300
 * @task T14803
 */
export function assertCanonicalWorktreeLocation(targetPath: string): void {
  const withSlash = (p: string): string => {
    const fwd = p.replaceAll('\\', '/');
    return fwd.endsWith('/') ? fwd : fwd + '/';
  };
  const normalTarget = targetPath.replaceAll('\\', '/');
  const newBase = getNoindexWorktreesBase();
  const legacyRoot = getCleoWorktreesRoot();
  // Prefix checks end in a separator so a sibling such as
  // Worktrees.noindex-other/ never matches.
  if (normalTarget.startsWith(withSlash(newBase))) return;
  if (normalTarget.startsWith(withSlash(legacyRoot)) && existsSync(targetPath)) return;
  throw Object.assign(
    new Error(
      'E_WT_LOCATION_FORBIDDEN: worktree path "' +
        targetPath +
        '" is outside the worktree root "' +
        newBase +
        '" on this machine. New worktrees MUST live under ' +
        withSlash(newBase) +
        '<project>/<taskId>/ (T14803, superseding the D009 root). There is no override.',
    ),
    {
      code: 'E_WT_LOCATION_FORBIDDEN',
      targetPath,
      canonicalRoot: newBase,
      fix:
        'Create the worktree under ' +
        withSlash(newBase) +
        '<project>/<taskId>/ (the computed root on this machine), not at "' +
        targetPath +
        '".',
    },
  );
}

import { halfMadeError } from './worktree-half-made.js';
import { runProjectWorktreeHooks, runWorktreeHooks } from './worktree-hooks.js';
import { applyIncludePatterns, loadWorktreeIncludePatterns } from './worktree-include.js';
import { locateTaskWorktree } from './worktree-locate.js';
import {
  configureWorktreePnpmStore,
  installWorktreeDependencies,
  isNpmrcTracked,
  workerInstallCommand,
} from './worktree-pnpm.js';
import { ensureProjectWorktreeRoot } from './worktree-root.js';

export { workerInstallCommand };

/**
 * Apply the T9226 spawn-clone-exclude filter to a newly created worktree.
 *
 * Enables git sparse-checkout in no-cone mode so individual file globs can
 * be excluded. Failures are silently swallowed.
 *
 * @task T9226
 */
function applySpawnCloneExcludeFilter(
  worktreePath: string,
  excludePatterns: readonly string[],
): string[] {
  if (excludePatterns.length === 0) return [];
  try {
    const rules = ['/*', '/**', ...excludePatterns.map((p) => `!${p}`)];
    gitSilent(['sparse-checkout', 'init', '--no-cone'], worktreePath);
    gitSilent(['sparse-checkout', 'set', '--no-cone', ...rules], worktreePath);
    return [...excludePatterns];
  } catch {
    return [];
  }
}

/**
 * Apply T9807 cone-mode sparse-checkout to limit the worktree to a scope
 * directory prefix (e.g. `packages/cleo`).
 *
 * Uses `git sparse-checkout init --cone` followed by
 * `git sparse-checkout set <scope>` — cone mode gives the fastest checkout
 * performance by working at directory granularity instead of arbitrary globs.
 *
 * Failures are silently swallowed — the worktree stays in full-checkout mode
 * when the operation is not supported by the installed git version.
 *
 * @param worktreePath - Absolute path to the newly created worktree.
 * @param scope - Directory prefix to check out (e.g. `packages/cleo`).
 * @returns The applied scope string, or `null` when the operation failed.
 *
 * @task T9807
 */
function applySpawnScope(worktreePath: string, scope: string): string | null {
  if (!scope.trim()) return null;
  try {
    gitSilent(['sparse-checkout', 'init', '--cone'], worktreePath);
    gitSilent(['sparse-checkout', 'set', scope.trim()], worktreePath);
    return scope.trim();
  } catch {
    return null;
  }
}

/**
 * POSIX single-quote one shell word: wrap it in `'...'` and rewrite each
 * embedded `'` as `'\''`. The result is one literal word for any input — no
 * word splitting, parameter, command or glob expansion — so a copy-pasted
 * `cd` into a worktree under `Application Support` parses (T12528).
 *
 * @param value - Raw path.
 * @returns The single-quoted shell word.
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Parse `git worktree list --porcelain` into one record per worktree.
 *
 * @param gitRoot - Repository root.
 * @returns Entries with their realpath-normalised path and `locked` flag.
 */
function listRegisteredWorktrees(gitRoot: string): Array<{ path: string; locked: boolean }> {
  let out: string;
  try {
    out = gitSync(['worktree', 'list', '--porcelain'], gitRoot);
  } catch {
    return [];
  }
  const entries: Array<{ path: string; locked: boolean }> = [];
  for (const block of out.split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const head = lines.find((l) => l.startsWith('worktree '));
    if (!head) continue;
    entries.push({
      path: realpathOrSelf(head.slice('worktree '.length)),
      locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
    });
  }
  return entries;
}

/** `realpathSync` that falls back to the input for a missing path. */
function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * True when `worktreePath` is a worktree git knows about in `gitRoot`
 * (T12506: the only kind of existing directory `createWorktree` re-attaches).
 */
function isRegisteredWorktree(gitRoot: string, worktreePath: string): boolean {
  const target = realpathOrSelf(worktreePath);
  return listRegisteredWorktrees(gitRoot).some((e) => e.path === target);
}

/** True when git already holds a `git worktree lock` on `worktreePath`. */
function isGitLockedWorktree(gitRoot: string, worktreePath: string): boolean {
  const target = realpathOrSelf(worktreePath);
  return listRegisteredWorktrees(gitRoot).some((e) => e.path === target && e.locked);
}

/**
 * Free the branch NAME `branch` so it can be recreated, without losing any
 * commit that is not on the mainline (T12506).
 *
 * - Branch fully merged into the mainline → `git branch -D` (nothing is lost).
 * - Otherwise → `git branch -m` to `cleo/preserved/<branch>/<utc-stamp>-<random>`.
 *   The random suffix keeps two resets in the same second from colliding. A
 *   failed rename THROWS — it never falls through to `branch -D`.
 *
 * @throws Error when the branch name could not be freed (the caller must not proceed).
 */
function discardBranchName(gitRoot: string, branch: string, fallbackRef: string): void {
  if (countUnmergedCommits(gitRoot, branch, [fallbackRef]) === 0) {
    gitSync(['branch', '-D', branch], gitRoot);
    return;
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, 'Z');
  const preserved = `cleo/preserved/${branch}/${stamp}-${randomBytes(4).toString('hex')}`;
  gitSync(['branch', '-m', branch, preserved], gitRoot);
  process.stderr.write(
    `[worktree] preserved unmerged history of ${branch} as ${preserved} (never deleted)\n`,
  );
}

/**
 * Run the dependency install for a fresh worktree (T9938 / T11489), recording
 * the paths in `copiedPaths` / `failedPaths` for the bootstrap envelope.
 */
function runWorktreeInstall(
  worktreePath: string,
  gitRoot: string,
  appliedPatterns: readonly { pattern: string }[],
  copiedPaths: string[],
  failedPaths: string[],
): WorktreeInstallOutcome {
  // Both install paths use the worktree's own store: point its .npmrc there and
  // exclude the store from git before pnpm creates it (T13542).
  configureWorktreePnpmStore(worktreePath);
  if (appliedPatterns.some((p) => p.pattern === 'pnpm-lock.yaml')) {
    if (installWorktreeDependencies(worktreePath, gitRoot)) {
      copiedPaths.push('node_modules/ (pnpm install)');
      return { status: 'installed' };
    }
    failedPaths.push('pnpm install');
    return {
      status: 'failed',
      reason: 'pnpm install failed',
      command: workerInstallCommand(worktreePath),
    };
  }
  // T11489 — DHQ-019: guarantee build-ready even when .worktreeinclude does not list pnpm-lock.yaml.
  const status = ensureWorktreeBuildReady(worktreePath, gitRoot);
  if (status.action === 'installed') {
    copiedPaths.push('node_modules/ (pnpm install — auto build-ready)');
    return { status: 'installed' };
  }
  if (status.action === 'install-failed') {
    failedPaths.push(`pnpm install (auto build-ready): ${status.error ?? 'unknown'}`);
    return {
      status: 'failed',
      reason: status.error ?? 'pnpm install failed',
      command: workerInstallCommand(worktreePath),
    };
  }
  return { status: 'not-needed', reason: status.action };
}

/**
 * Resolve an explicit spawn base to a commit sha (T14027).
 *
 * @param gitRoot - Repository root.
 * @param ref - The ref the caller named (branch, tag, sha, ...).
 * @returns The full commit sha.
 * @throws `E_WORKTREE_BASE_INVALID` when the ref does not name a commit.
 */
function resolveBaseCommit(gitRoot: string, ref: string): string {
  const sha = ref.startsWith('-') ? null : tryRevParse(gitRoot, `${ref}^{commit}`);
  if (sha) return sha;
  throw Object.assign(
    new Error(
      `${BRANCH_LOCK_ERROR_CODES.E_WORKTREE_BASE_INVALID}: base "${ref}" does not resolve to a ` +
        `commit in ${gitRoot}. Nothing was created; fetch the ref or pass an existing branch, tag or sha.`,
    ),
    { code: BRANCH_LOCK_ERROR_CODES.E_WORKTREE_BASE_INVALID, baseRef: ref },
  );
}

/** `git rev-parse --verify` a ref, or `null` when it does not resolve. */
function tryRevParse(gitRoot: string, ref: string): string | null {
  try {
    return gitSync(['rev-parse', '--verify', '--quiet', ref], gitRoot) || null;
  } catch {
    return null;
  }
}

/**
 * Refuse to reuse a task's existing worktree or branch under an explicit base
 * it was not cut from (T14027). Its base is the `baseSha` recorded when it was
 * created; without a record, the requested base must at least be in its
 * history. A refusal leaves it untouched: it is never rebased, reset or
 * removed (T12506).
 *
 * @param projectRoot - Project root (the audit log).
 * @param taskId - Task whose worktree or branch exists.
 * @param ctx - Provisioning context (`explicitBaseSha` null: no check).
 * @param tip - Commit the existing worktree or branch points at.
 * @throws `E_WORKTREE_BASE_MISMATCH` when the bases differ.
 */
function assertExistingBase(
  projectRoot: string,
  taskId: string,
  ctx: ProvisionContext,
  tip: string,
): void {
  const requested = ctx.explicitBaseSha;
  if (requested === null) return;
  const recorded = readRecordedWorktreeBase(projectRoot, taskId, ctx.worktreePath);
  const contained = gitSilent(['merge-base', '--is-ancestor', requested, tip], ctx.gitRoot);
  if (contained && (recorded === null || recorded === requested)) return;
  throw Object.assign(
    new Error(
      `${BRANCH_LOCK_ERROR_CODES.E_WORKTREE_BASE_MISMATCH}: ${ctx.branch} already exists ` +
        `(at ${tip}${recorded ? `, created from ${recorded}` : ''}) and is not based on ${requested}. ` +
        `It was left untouched. Spawn without --base to reuse it, or integrate it yourself first.`,
    ),
    {
      code: BRANCH_LOCK_ERROR_CODES.E_WORKTREE_BASE_MISMATCH,
      requestedBase: requested,
      recordedBase: recorded,
      tip,
    },
  );
}

/**
 * The environment an agent spawned into a task worktree runs with: the
 * isolation keys its spawn prompt exports, plus the git shim on `PATH` when
 * the caller installed it. One builder for a fresh worktree and a resumed one
 * (T14126: `--resume` returned none of these).
 *
 * @param worktreePath - Absolute worktree path.
 * @param branch - The task branch (`task/<id>`).
 * @param projectHash - The owning project's hash.
 * @param gitShim - The installed git shim, when there is one.
 * @returns The variables; identity keys (`CLEO_SESSION_ID`, `CLEO_AGENT_ID`) are the caller's.
 * @task T14126
 */
export function buildWorktreeEnvVars(
  worktreePath: string,
  branch: string,
  projectHash: string,
  gitShim?: CreateWorktreeOptions['gitShim'],
): Record<string, string> {
  const pathKey = pathEnvKey();
  // T13522: advertise strict protection only when the caller installed the shim.
  const shimActive = gitShim?.installed === true;
  return {
    CLEO_AGENT_ROLE: 'worker',
    CLEO_AGENT_CWD: worktreePath,
    CLEO_WORKTREE_ROOT: worktreePath,
    CLEO_WORKTREE_BRANCH: branch,
    CLEO_PROJECT_HASH: projectHash,
    CLEO_BRANCH_PROTECTION: shimActive ? 'strict' : 'unavailable',
    ...(shimActive && gitShim
      ? {
          CLEO_SHIM_MARKER: '.cleo/bin/git-shim',
          // Platform delimiter: ':' would fuse the shim dir with the first real
          // Windows PATH entry and lose both (T12605).
          [pathKey]: prependPathEntry(gitShim.dir, process.env[pathKey]),
        }
      : {}),
  };
}

/**
 * Create a git worktree for an agent task.
 *
 * Steps:
 * 1. Resolve paths and project hash from the project root.
 * 2. Remove stale worktree at the same path if it exists (dirty worktrees are preserved).
 * 3. If `task/<taskId>` branch already exists (leftover from a prior aborted
 *    spawn), attach to it via `git worktree add <path> <branch>` (no `-b`).
 *    Otherwise create a new branch via `git worktree add -b <branch> <path> <baseRef>`.
 * 4. Optionally apply `git worktree lock` to prevent pruning.
 * 5. Run declarative `post-create` hooks.
 * 6. Apply `.worktreeinclude` (or legacy `.cleo/worktree-include`) glob patterns —
 *    real ignore::gitignore matching is delegated to `@cleocode/worktree-napi`.
 * 7. NO hardcoded bootstrap copy (T9982). Projects that need node_modules /
 *    packages/* /dist mirrored into the worktree MUST declare them in
 *    `.worktreeinclude` — the multi-language native include file.
 * 8. Run declarative `post-start` hooks.
 * 9. Build and return the {@link CreateWorktreeResult}.
 *
 * Branch-reuse semantics: when a prior spawn aborted after creating the branch
 * but before the worker committed anything, the branch still points to
 * `baseRef`. Reattaching is safe — the worker continues from a clean state.
 * The returned result includes {@link CreateWorktreeResult.reused} so callers
 * can distinguish between a fresh branch and a reattached one if needed.
 *
 * @param projectRoot - Absolute path to the project root directory.
 * @param options - Options controlling the worktree creation.
 * @returns The created worktree result with env vars and preamble.
 * @throws Error if git worktree add fails. Every rethrown error carries
 *   {@link CreateWorktreeFailure}: a worktree this call created is already
 *   removed, under the per-task lock, and the outcome is in `cleanup` (T14407).
 *
 * @task T1161
 * @task T1878
 */
export async function createWorktree(
  projectRoot: string,
  options: CreateWorktreeOptions,
): Promise<CreateWorktreeResultWithBootstrap> {
  const { taskId, hooks = [], lockWorktree = true } = options;
  const applyInclude = options.applyIncludePatterns !== false;

  const gitRoot = getGitRoot(projectRoot);
  const projectHash = computeProjectHash(projectRoot);
  // T14803: new worktrees live under ~/Worktrees.noindex/<project>/; creating
  // the root writes .metadata_never_index and runs tmutil addexclusion on
  // macOS (fail-open). Existing legacy worktrees stay where they are.
  const worktreeRoot = ensureProjectWorktreeRoot(projectRoot).root;
  mkdirSync(worktreeRoot, { recursive: true });

  const branch = options.branchName ?? `task/${taskId}`;
  // T14027: an explicit base is resolved to a commit before anything is
  // touched, and the branch is created from that sha, so a ref that moves
  // mid-spawn cannot change what the worker starts from.
  const explicitBaseSha =
    options.baseRef !== undefined ? resolveBaseCommit(gitRoot, options.baseRef) : null;
  const baseRef = explicitBaseSha ?? resolveHeadRef(gitRoot);
  const worktreePath = resolveTaskWorktreePath(projectHash, taskId);

  // AC1 / T9809: reject any path outside the canonical XDG worktrees root.
  // This check runs BEFORE any filesystem mutation so the error is always clean.
  // T14803 supersedes the D009 root: the ban stays absolute, the root moved.
  assertCanonicalWorktreeLocation(worktreePath);

  // T11489 — DHQ-037/019: detect and auto-heal a leaked core.worktree key in
  // .git/config BEFORE any git worktree add. A stale `.claude/worktrees/<id>/`
  // pointer can leave core.worktree set to a deleted path, causing every
  // subsequent git worktree add to fail with the cryptic "must be run in a
  // work tree" error. This call is idempotent — when no leak is present it
  // returns immediately with no side-effects.
  assertNoWorktreeConfigLeak(gitRoot);

  // T12506 — take the per-task lock BEFORE touching the worktree or branch.
  // Two concurrent spawns of one task used to both pass the check-then-act
  // below; the loser force-removed the winner's live worktree. A live holder
  // now gets E_WORKTREE_LOCKED naming it; a provably dead or stale holder's
  // lock is reclaimed.
  const lock = acquireWorktreeTaskLock({
    projectHash,
    taskId,
    ...(options.holder ? { holder: options.holder } : {}),
    ...(options.sessionProbe ? { sessionProbe: options.sessionProbe } : {}),
    ...(options.lockTtlMs !== undefined ? { ttlMs: options.lockTtlMs } : {}),
  });
  const ctx: ProvisionContext = {
    gitRoot,
    projectHash,
    branch,
    baseRef,
    explicitBaseSha,
    worktreePath,
    hooks,
    lockWorktree,
    applyInclude,
    lock,
    freshWorktreeCreated: false,
  };
  try {
    return await provisionUnderLock(projectRoot, options, ctx);
  } catch (err) {
    // T12506: only a worktree THIS call created may go; any other failure left
    // a pre-existing (possibly live) worktree that must never be destroyed.
    // T14407: it is removed here, before the lock is released. Afterwards a
    // concurrent re-spawn may own the path, so no caller may clean up.
    const failure: CreateWorktreeFailure = { freshWorktreeCreated: ctx.freshWorktreeCreated };
    if (ctx.freshWorktreeCreated) {
      try {
        failure.cleanup = removeFailedProvision(projectRoot, taskId, ctx);
      } catch (cleanupErr) {
        failure.cleanup = {
          taskId,
          worktreeRemoved: false,
          branchDeleted: false,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        };
      }
    }
    releaseWorktreeTaskLock(projectHash, taskId, lock.record.token);
    if (err !== null && typeof err === 'object') Object.assign(err, failure);
    throw err;
  }
}

/**
 * Remove the worktree a failed {@link createWorktree} call created (T14407).
 *
 * It removes exactly `ctx.worktreePath` and `ctx.branch`, never whatever
 * checkout of the task git lists first, through {@link disposeOwnedWorktree}:
 * only while `ctx.lock` still holds the task lock, checked and removed under
 * the lock's mutex (T14489). A same-holder re-spawn that re-entered replaced
 * the token and owns the worktree now, so it is kept. So is one that
 * `worktree.holdRemoval` or unsaved work keeps (T16591).
 *
 * @internal
 */
function removeFailedProvision(
  projectRoot: string,
  taskId: string,
  ctx: ProvisionContext,
): DestroyWorktreeResult {
  const { gitRoot, projectHash, worktreePath, branch, lock } = ctx;
  const reason = 'failed-provision-cleanup';
  const result: DestroyWorktreeResult = {
    taskId,
    worktreeRemoved: false,
    branchDeleted: false,
  };
  // T14489: the token check, path and branch match and removal all run under
  // the lock's mutex, so no re-entered or successor lock loses its worktree.
  const owned = disposeOwnedWorktree({
    projectHash,
    taskId,
    worktreePath,
    branch,
    lockToken: lock.record.token,
    gitRoot,
    projectRoot,
    reason,
  });
  const { disposal } = owned;
  if (disposal?.kept) result.kept = disposal.kept;
  if (disposal) result.dirty = disposal.unpreserved !== undefined;
  if (owned.outcome !== 'removed') {
    result.error = `Worktree kept: ${worktreePath} (branch ${branch}): ${owned.reason}`;
    // Said here, once for every caller: some go on without isolation (T16591).
    process.stderr.write(`[worktree] ${taskId}: provisioning failed. ${result.error}\n`);
  } else {
    result.worktreeRemoved = true;
    unregisterMissingWorktree(gitRoot, worktreePath);
    try {
      const exists = gitSync(['branch', '--list', branch], gitRoot).trim() !== '';
      const unmerged = exists ? countUnmergedCommits(gitRoot, branch, ['HEAD']) : 0;
      if (unmerged > 0) {
        result.error = `Branch '${branch}' kept: ${unmerged} commit(s) are on neither origin/main nor HEAD.`;
      } else if (exists) {
        gitSync(['branch', '-D', branch], gitRoot);
        result.branchDeleted = true;
      }
    } catch (err) {
      result.error = `Failed to delete branch: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  appendWorktreeAuditLog(projectRoot, {
    action: 'destroy',
    xdgPath: worktreePath,
    taskId,
    branch,
    reason,
    success: result.worktreeRemoved && result.error === undefined,
    ...(result.error !== undefined ? { error: result.error } : {}),
  });
  if (result.worktreeRemoved) removeWorktreeFromSentinelIndex(gitRoot, taskId);
  return result;
}

/** Resolved inputs shared by {@link createWorktree} and {@link provisionUnderLock}. */
interface ProvisionContext {
  gitRoot: string;
  projectHash: string;
  branch: string;
  baseRef: string;
  /** The commit an explicit `options.baseRef` resolved to; `null` for the HEAD default (T14027). */
  explicitBaseSha: string | null;
  worktreePath: string;
  hooks: WorktreeHook[];
  lockWorktree: boolean;
  applyInclude: boolean;
  lock: WorktreeLockAcquisition;
  /** Set once `git worktree add` created the directory in THIS call. */
  freshWorktreeCreated: boolean;
}

/**
 * Everything `createWorktree` does once the per-task lock is held.
 *
 * T12506 invariants:
 * - An existing worktree directory is NEVER force-removed. When it is a
 *   registered worktree of this repository it is re-attached as-is
 *   (`reused: true`) — no checkout, include copy, hook or install touches
 *   its files, because its previous (now dead or stale) holder may have left
 *   uncommitted, gitignored or unmerged work in it.
 * - A task branch that carries commits not on the mainline (`origin/main`,
 *   else `baseRef`) is never `branch -D`'d; `forceReset` renames it to a
 *   `cleo/preserved/...` ref instead.
 *
 * @internal
 */
async function provisionUnderLock(
  projectRoot: string,
  options: CreateWorktreeOptions,
  ctx: ProvisionContext,
): Promise<CreateWorktreeResultWithBootstrap> {
  const { taskId } = options;
  const { gitRoot, projectHash, branch, baseRef, worktreePath, hooks, lockWorktree, lock } = ctx;
  const { applyInclude } = ctx;

  let reused: boolean;
  let reattached = false;
  if (existsSync(worktreePath)) {
    if (!isRegisteredWorktree(gitRoot, worktreePath)) {
      throw Object.assign(
        new Error(
          `${BRANCH_LOCK_ERROR_CODES.E_WORKTREE_INVALID}: "${worktreePath}" exists but is not a ` +
            `registered git worktree of ${gitRoot}. It is left untouched because it may hold ` +
            `agent work; inspect it, move it aside, then re-run the spawn.`,
        ),
        { code: BRANCH_LOCK_ERROR_CODES.E_WORKTREE_INVALID, worktreePath },
      );
    }
    // T16743: one that a kill left incomplete is never handed on as good.
    if (locateTaskWorktree(gitRoot, taskId)?.halfMade) throw halfMadeError(worktreePath, taskId);
    assertExistingBase(projectRoot, taskId, ctx, gitSync(['rev-parse', 'HEAD'], worktreePath));
    process.stderr.write(
      `[worktree] re-attaching existing worktree at ${worktreePath} (lock ${lock.status}` +
        `${lock.reclaimReason ? `: previous holder ${lock.reclaimReason}` : ''}); nothing removed\n`,
    );
    reused = true;
    reattached = true;
  } else {
    // Check whether the branch already exists without a worktree directory.
    // This happens when a prior spawn created the branch but the worktree
    // directory was cleaned up (e.g. aborted after `git worktree add` but
    // before the agent ran). Attaching to the existing branch avoids the
    // "branch already exists" error from `git worktree add -b`.
    // `git branch --list <branch>` exits 0 regardless; non-empty output means
    // the branch exists.
    const branchExists = gitSync(['branch', '--list', branch], gitRoot).trim() !== '';

    if (branchExists) {
      assertExistingBase(projectRoot, taskId, ctx, gitSync(['rev-parse', branch], gitRoot));
      // T1927: detect orphan history — commits on task/<taskId> that are not
      // reachable from baseRef. Merging such a branch would import garbage
      // history into the integration base.
      const orphanLog = options.attachBranch
        ? ''
        : gitSync(['log', '--format=%H', `${baseRef}..${branch}`], gitRoot).trim();
      const orphanCommits = orphanLog
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      if (orphanCommits.length > 0) {
        if (options.forceReset) {
          // T12506: never `branch -D` history that is not on the mainline —
          // move it aside to a preserved ref, then recreate from baseRef.
          discardBranchName(gitRoot, branch, baseRef);
          gitSync(['worktree', 'add', '-b', branch, worktreePath, baseRef], gitRoot);
          ctx.freshWorktreeCreated = true;
          reused = false;
        } else {
          throw Object.assign(
            new Error(
              `${BRANCH_LOCK_ERROR_CODES.E_DIRTY_BRANCH}: branch "${branch}" has ` +
                `${orphanCommits.length} commit(s) not reachable from "${baseRef}". ` +
                `This indicates orphan history from a test fixture or prior session. ` +
                `Inspect the branch, or pass { forceReset: true } to createWorktree to move ` +
                `it aside to a preserved ref and start fresh.`,
            ),
            { code: BRANCH_LOCK_ERROR_CODES.E_DIRTY_BRANCH, orphanCommits },
          );
        }
      } else {
        // Branch exists but is clean (points to baseRef or an ancestor) — safe to reuse.
        gitSync(['worktree', 'add', worktreePath, branch], gitRoot);
        ctx.freshWorktreeCreated = true;
        reused = true;
      }
    } else {
      // Create the worktree with a new branch.
      gitSync(['worktree', 'add', '-b', branch, worktreePath, baseRef], gitRoot);
      ctx.freshWorktreeCreated = true;
      reused = false;
    }
  }

  // Apply git worktree lock to prevent accidental pruning.
  let locked = reattached && isGitLockedWorktree(gitRoot, worktreePath);
  if (lockWorktree && !locked) {
    // Try with --reason (git >= 2.37), fall back without.
    if (
      gitSilent(['worktree', 'lock', '--reason', `cleo-agent-${taskId}`, worktreePath], gitRoot)
    ) {
      locked = true;
    } else if (gitSilent(['worktree', 'lock', worktreePath], gitRoot)) {
      locked = true;
    }
  }

  // T14995: bind the branch to its task at creation (git config, kept across
  // a rename); an existing binding to another task is kept for the doctor.
  // Lazy: keeps the module out of the CLI startup graph (arch gate 39).
  const { recordBranchBinding } = await import('./branch-binding.js');
  const binding = recordBranchBinding(gitRoot, branch, taskId);
  if (binding.previous !== null && binding.previous !== taskId)
    process.stderr.write(
      `[worktree] ${branch} stays bound to ${binding.previous}, not ${taskId}; see cleo doctor bindings\n`,
    );

  const createdAt = new Date().toISOString();

  // T9226 — spawn-clone-exclude filter: hide files matching the exclude
  // patterns from the worktree via sparse-checkout. Best-effort.
  const excludePatterns = options.spawnCloneExclude ?? [];
  // T12506: a re-attached worktree is left exactly as its holder left it —
  // no sparse-checkout, hooks, include copies or installs touch its files.
  const appliedExcludePatterns =
    !reattached && excludePatterns.length > 0
      ? applySpawnCloneExcludeFilter(worktreePath, excludePatterns)
      : [];

  // T9807 — spawn scope: limit the worktree to a directory prefix via cone-mode
  // sparse-checkout (e.g. `packages/cleo` for a CLI-only task). Best-effort;
  // falls back to full checkout when the operation fails or is not supported.
  // Only applied when no exclude-patterns sparse-checkout is already active to
  // avoid conflicting sparse-checkout modes.
  const spawnScope = options.spawnScope ?? null;
  const appliedScope =
    !reattached && spawnScope && appliedExcludePatterns.length === 0
      ? applySpawnScope(worktreePath, spawnScope)
      : null;

  // Run post-create hooks before returning the handle.
  const postCreateProjectHookResults = reattached
    ? []
    : await runProjectWorktreeHooks(
        options.projectHookExecutor,
        hooks,
        'post-create',
        worktreePath,
        taskId,
      );
  const postCreateHookResults = reattached
    ? []
    : await runWorktreeHooks(hooks, 'post-create', worktreePath);

  // Apply .worktreeinclude (or legacy .cleo/worktree-include) patterns.
  // The matcher in @cleocode/worktree-napi uses real ignore::gitignore
  // semantics — the prior existsSync-on-literal-pattern bug is gone.
  //
  // T9982 — REMOVED: hardcoded ['node_modules', 'packages/*/dist'] copy block.
  // Projects MUST declare the paths they want mirrored into worktrees via
  // .worktreeinclude. The default with no file is: copy nothing. This avoids
  // the pnpm-monorepo-only 1.9 GB / 69k-file blast radius the hardcoded list
  // imposed on every spawn (the 60s timeout root cause).
  let appliedPatterns: ReturnType<typeof applyIncludePatterns> = [];
  if (applyInclude && !reattached) {
    const patterns = loadWorktreeIncludePatterns(projectRoot);
    appliedPatterns = applyIncludePatterns(patterns, projectRoot, worktreePath);
  }

  // T11033 — Copy project-info.json from parent project .cleo/ into the worktree
  // .cleo/ so worktrees can resolve their parent projectId without walking up
  // to the parent project root (which may not be accessible from containerized
  // builds or when the XDG worktree path is outside the parent repo tree).
  const parentProjectInfoPath = join(projectRoot, '.cleo', 'project-info.json');
  if (!reattached && existsSync(parentProjectInfoPath)) {
    const worktreeCleoDir = join(worktreePath, '.cleo');
    mkdirSync(worktreeCleoDir, { recursive: true });
    const worktreeProjectInfoPath = join(worktreeCleoDir, 'project-info.json');
    copyFileSync(parentProjectInfoPath, worktreeProjectInfoPath);

    // T11035 — Verify worktree identity: project-info.json projectId matches parent.
    // Read back both files and compare the projectId field. If they don't match,
    // the spawn is invalid and the worktree must be unwound.
    try {
      const parentInfo = JSON.parse(readFileSync(parentProjectInfoPath, 'utf-8')) as Record<
        string,
        unknown
      >;
      const worktreeInfo = JSON.parse(readFileSync(worktreeProjectInfoPath, 'utf-8')) as Record<
        string,
        unknown
      >;
      const parentProjectId = typeof parentInfo.projectId === 'string' ? parentInfo.projectId : '';
      const worktreeProjectId =
        typeof worktreeInfo.projectId === 'string' ? worktreeInfo.projectId : '';

      if (parentProjectId && parentProjectId !== worktreeProjectId) {
        // Identity mismatch — the worktree doesn't belong to this project.
        // `createWorktree` unwinds it under the task lock (T16591). The wrong copy goes
        // first: it is CLEO's own, would count as unsaved work, and a retry must not trust it.
        rmSync(worktreeProjectInfoPath, { force: true });
        throw Object.assign(
          new Error(
            `E_WT_IDENTITY_MISMATCH: worktree projectId "${worktreeProjectId}" ` +
              `does not match parent projectId "${parentProjectId}". ` +
              `The worktree .cleo/project-info.json is corrupt or copied from a different project. ` +
              `In the parent project run cleo doctor project-identity --resolve --dry-run, then cleo doctor project-identity --resolve. If this worktree was kept, look at it and run cleo worktree destroy ${taskId}. Then create it again.`,
          ),
          {
            code: 'E_WT_IDENTITY_MISMATCH',
            parentProjectId,
            worktreeProjectId,
            fix: 'cleo doctor project-identity --resolve',
          },
        );
      }
    } catch (err: unknown) {
      if (
        err &&
        typeof err === 'object' &&
        (err as { code?: string }).code === 'E_WT_IDENTITY_MISMATCH'
      ) {
        throw err;
      }
      // JSON parse or read errors are non-fatal — the copy succeeded at the
      // filesystem level and the consumer can still read it.
    }
  }

  // Bootstrap fields preserved for envelope compatibility
  // include-pattern symlink phase above. The copy-on-write hot path is no
  // longer auto-invoked from createWorktree; callers that need explicit
  // copying should call copyPathsWithReflock directly.
  const copiedPaths: string[] = [];
  const failedPaths: string[] = [];

  // T9938 — Install dependencies with serialized pnpm lock to prevent
  // @@-prefixed doubled-directory corruption in .pnpm/ when multiple
  // worktrees are provisioned concurrently. Uses per-worktree pnpm store
  // (.pnpm-store/) for full isolation.
  //
  // T13524 — the install is heavy work: it runs only once the caller's
  // `admitInstall` grants a slot in the machine-wide queue, is deferred to the
  // worker when the budget is busy, and is skipped under `skipInstall`.
  let install: WorktreeInstallOutcome;
  if (reattached) {
    // T12506: never install into (or otherwise mutate) a re-attached worktree.
    install = { status: 'not-needed', reason: 're-attached worktree' };
  } else if (
    !existsSync(join(worktreePath, 'pnpm-lock.yaml')) ||
    existsSync(join(worktreePath, 'node_modules'))
  ) {
    install = {
      status: 'not-needed',
      reason: 'no pnpm-lock.yaml, or node_modules already present',
    };
  } else if (options.skipInstall) {
    configureWorktreePnpmStore(worktreePath);
    install = {
      status: 'skipped',
      reason: '--no-install',
      command: workerInstallCommand(worktreePath),
    };
  } else {
    const release = options.admitInstall ? await options.admitInstall() : async () => {};
    if (release === null) {
      configureWorktreePnpmStore(worktreePath);
      install = {
        status: 'deferred',
        reason: 'the machine-wide heavy-work budget is busy; install deferred to the worker',
        command: workerInstallCommand(worktreePath),
      };
    } else {
      try {
        install = runWorktreeInstall(
          worktreePath,
          gitRoot,
          appliedPatterns,
          copiedPaths,
          failedPaths,
        );
      } finally {
        await release();
      }
    }
  }

  // Run post-start hooks after copy-on-write bootstrap.
  const postStartProjectHookResults = reattached
    ? []
    : await runProjectWorktreeHooks(
        options.projectHookExecutor,
        hooks,
        'post-start',
        worktreePath,
        taskId,
      );
  const postStartHookResults = reattached
    ? []
    : await runWorktreeHooks(hooks, 'post-start', worktreePath);

  const envVars = buildWorktreeEnvVars(worktreePath, branch, projectHash, options.gitShim);

  // Build the preamble text for agent context isolation (per acceptance criterion).
  const npmrcTracked = install.status === 'installed' && isNpmrcTracked(worktreePath);
  const preamble = [
    '## BRANCH ISOLATION PROTOCOL (MANDATORY)',
    '',
    `CLEO_AGENT_CWD=${worktreePath}`,
    '',
    `FIRST ACTION: cd ${shellQuote(worktreePath)}`,
    '',
    `You are working on branch: ${branch}`,
    'You MUST NOT run any of these git commands:',
    '  git checkout, git switch, git branch -b/-D, git reset --hard,',
    '  git worktree add/remove, git rebase, git stash pop, git push --force',
    '',
    envVars['CLEO_BRANCH_PROTECTION'] === 'strict'
      ? 'A git shim is active on your PATH that will exit 77 if you attempt these, or a push to main.'
      : 'No git shim could be installed for this worktree: these rules are NOT enforced, so follow them yourself.',
    `Your working directory is: ${worktreePath}`,
    `You are authorized only within \`${worktreePath}\``,
    'All your commits must land on YOUR branch only.',
    '',
    // T13524: tell the worker to install when provisioning did not.
    ...(install.command
      ? [
          `Dependencies were NOT installed (${install.status}: ${install.reason ?? ''}).`,
          `Before building or testing, run: ${install.command}`,
          `Pass the same --store-dir to any other pnpm install/add here (this worktree has its own pnpm store).`,
          '',
        ]
      : npmrcTracked && install.status === 'installed'
        ? [
            // T13541: a tracked .npmrc cannot name this worktree's store.
            `This repo tracks .npmrc, so it cannot name this worktree's pnpm store: pass --store-dir ${shellQuote(join(worktreePath, '.pnpm-store'))} to any later pnpm install/add.`,
            '',
          ]
        : []),
  ].join('\n');

  // T9805 AC3: Append audit log entry for every worktree creation.
  // T14027: a created branch records the commit it was cut from; a reused one
  // records the explicit base it was checked against.
  const baseSha = reused
    ? ctx.explicitBaseSha
    : (ctx.explicitBaseSha ?? tryRevParse(gitRoot, baseRef));
  appendWorktreeAuditLog(projectRoot, {
    action: reused ? 'adopt' : 'create',
    xdgPath: worktreePath,
    taskId,
    branch,
    reason: reattached ? 'worktree-reattach' : reused ? 'branch-reuse' : 'spawn',
    ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
    ...(options.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
    ...(baseSha ? { baseSha } : {}),
    success: true,
  });

  // T9805 D009: Register this worktree in the sentinel index.
  addWorktreeToSentinelIndex(gitRoot, taskId, { path: worktreePath, branch, createdAt });

  return {
    path: worktreePath,
    branch,
    baseRef,
    taskId,
    projectHash,
    createdAt,
    locked,
    reused,
    lock,
    envVars,
    preamble,
    hookResults: postCreateHookResults,
    projectHookResults: postCreateProjectHookResults,
    appliedPatterns,
    appliedExcludePatterns,
    appliedScope,
    bootstrap: {
      copiedPaths,
      failedPaths,
      hookResults: postStartHookResults,
      projectHookResults: postStartProjectHookResults,
    },
    install,
  };
}
