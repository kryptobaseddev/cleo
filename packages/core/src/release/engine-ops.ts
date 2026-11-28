/**
 * Release engine operations — business logic layer.
 *
 * Contains all release domain logic migrated from
 * `packages/cleo/src/dispatch/engines/release-engine.ts` (ENG-MIG-5 / T1572).
 *
 * Each exported function returns `EngineResult` and is importable from
 * `@cleocode/core/internal` so the CLI dispatch layer can call them without
 * any intermediate engine file.
 *
 * Functions that require git CLI interaction (push, tag, commit, rollback-full,
 * changelog-since, ship) use `execFileSync` from `node:child_process` — the
 * same pattern already present in `release-manifest.ts`.
 *
 * @task T1572 — ENG-MIG-5
 * @epic T1566
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { boundedExecOptions, execGitSync } from '@cleocode/paths';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { discoveryEnv } from '../git/work-tree.js';
import { getLogger } from '../logger.js';
import { getProjectRoot } from '../paths.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { isGhCliAvailable } from './github-pr.js';
import { getReleaseBranchConfig, loadReleaseConfig } from './release-config.js';
import {
  cancelRelease,
  commitRelease,
  listReleases,
  markReleasePushed,
  prepareRelease,
  pushRelease,
  type ReleaseListOptions,
  type ReleaseTaskRecord,
  rollbackRelease,
  runReleaseGates,
  showRelease,
  tagRelease,
} from './release-manifest.js';

const log = getLogger('release');

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

/**
 * Run a `git` invocation that retries on `.git/index.lock` contention.
 *
 * Some developer environments (IDE indexers, shell prompts, status-line
 * scripts) race against the release engine's git operations and momentarily
 * hold the index lock, causing git to fail with
 * `fatal: Unable to create '.git/index.lock': File exists`. This helper
 * detects that signature, waits with backoff and retries up to `maxRetries`.
 * It never deletes a lock another process holds (T14676).
 *
 * The run goes through `execGitSync`, so a timed-out write gets SIGTERM, a
 * grace period, then SIGKILL, and git removes its own lock. A timeout is
 * never retried. When a lock is still there after one, it is removed only
 * when this run provably created it (absent when the run started, modified
 * after); otherwise it is left and the timeout error names it.
 *
 * @param args Arguments for `git` (e.g. `['add', 'CHANGELOG.md']`).
 * @param opts Options passed to `execFileSync` (cwd, encoding, stdio…).
 * @param maxRetries How many times to retry on a lock conflict (default 6).
 * @returns The output of the successful invocation.
 * @throws The last error from `execFileSync` if all retries are exhausted.
 */
/**
 * @internal Exported for unit testing only. Not part of the public API.
 */
export function runGitWithLockRetry(
  args: readonly string[],
  opts: Parameters<typeof execFileSync>[2],
  maxRetries = 6,
): string {
  const lockErrorPattern = /Unable to create '.+\.git\/index\.lock': File exists/;
  // Exponential backoff: 100ms, 250ms, 500ms, 1s, 2s, 4s → ~7.85s total.
  // Tuned to survive concurrent prompt-status scripts and the cleo sentient
  // daemon's git calls which typically hold the index lock for 100-300ms.
  const backoffSchedule = [100, 250, 500, 1000, 2000, 4000] as const;

  // Ensure a supervisor timeout is always set. Callers may omit it, but we
  // must never allow a hung git child process to wedge the parent forever.
  // Default: 60s. Callers that pass an explicit timeout in opts take precedence.
  // T14189: without an explicit env, git acts on `cwd`'s repository, never an
  // inherited hook index or GIT_DIR (this helper also stages and commits).
  const withEnv: Parameters<typeof execFileSync>[2] =
    typeof opts === 'object' && opts !== null
      ? 'env' in opts && opts.env !== undefined
        ? opts
        : { ...opts, env: discoveryEnv() }
      : { env: discoveryEnv() };
  const effectiveOpts: Parameters<typeof execFileSync>[2] =
    typeof withEnv === 'object' && withEnv !== null && 'timeout' in withEnv
      ? withEnv
      : { ...withEnv, timeout: 60_000 };

  // Extract cwd once — the lock path a timed-out run may have left.
  const cwdStr =
    typeof effectiveOpts === 'object' && effectiveOpts !== null && 'cwd' in effectiveOpts
      ? String((effectiveOpts as { cwd?: unknown }).cwd ?? '')
      : '';
  const lockPath = cwdStr ? join(cwdStr, '.git', 'index.lock') : '';

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const startedAt = Date.now();
    const lockedAtStart = lockPath !== '' && existsSync(lockPath);
    try {
      return String(execGitSync(args, effectiveOpts));
    } catch (err: unknown) {
      lastErr = err;
      const errCode = (err as NodeJS.ErrnoException).code ?? '';
      const stderr =
        err instanceof Error && 'stderr' in err
          ? String((err as NodeJS.ErrnoException & { stderr?: string }).stderr ?? '')
          : err instanceof Error
            ? err.message
            : String(err);

      // A deadline: Node sets code ETIMEDOUT, and execGitSync sets it when its
      // SIGTERM-then-SIGKILL supervisor timed git out. Never retried.
      const isTimeout =
        errCode === 'ETIMEDOUT' ||
        (err instanceof Error && err.message.includes('spawnSync git ETIMEDOUT')) ||
        (err instanceof Error && err.message.includes('Command timed out')) ||
        (err instanceof Error && (err as { killed?: boolean }).killed === true);

      if (isTimeout) {
        const cmd = `git ${args.join(' ')}`;
        const timeoutMs =
          typeof effectiveOpts === 'object' && effectiveOpts !== null && 'timeout' in effectiveOpts
            ? ((effectiveOpts as { timeout?: number }).timeout ?? 60_000)
            : 60_000;
        const timeoutSec = Math.round(timeoutMs / 1000);
        const lockNote = releaseTimedOutLock(lockPath, lockedAtStart, startedAt);
        throw new Error(`git timeout after ${timeoutSec}s: ${cmd}${lockNote}`);
      }

      // Only retry on the lock-contention signature. The lock belongs to
      // another process (it blocked this one), so it is never deleted here.
      if (!lockErrorPattern.test(stderr) || attempt === maxRetries) {
        throw err;
      }

      const backoffMs = backoffSchedule[attempt] ?? 4000;
      log.warn(
        { attempt: attempt + 1, maxRetries, args: args.join(' '), backoffMs },
        `  ! Transient git lock conflict — retrying in ${backoffMs}ms`,
      );
      // Synchronous sleep via Atomics.wait — zero-dep, no setTimeout.
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, backoffMs);
    }
  }
  throw lastErr ?? new Error('runGitWithLockRetry exhausted retries');
}

/**
 * After a timed-out git run, remove `.git/index.lock` only when that run
 * provably created it: absent when the run started and modified after the
 * start. A lock that predates the run, or one this check cannot read, is left
 * for its owner (T14676).
 *
 * @param lockPath - `<cwd>/.git/index.lock`, or `''` when there is no cwd.
 * @param lockedAtStart - Whether the lock existed when the run started.
 * @param startedAt - The run's start, epoch ms.
 * @returns A suffix for the timeout error naming what happened to the lock, or `''`.
 * @task T14676
 */
function releaseTimedOutLock(lockPath: string, lockedAtStart: boolean, startedAt: number): string {
  if (lockPath === '') return '';
  const stat = statSync(lockPath, { throwIfNoEntry: false });
  if (stat === undefined) return '';
  if (lockedAtStart || stat.mtimeMs < startedAt) {
    return `; left ${lockPath} in place: it predates this run, so another git process owns it`;
  }
  try {
    // fs, not `rm -f`: there is no rm on Windows (T12604).
    rmSync(lockPath, { force: true });
    return `; removed ${lockPath}, left by the killed git`;
  } catch {
    return `; could not remove ${lockPath}, left by the killed git`;
  }
}

/**
 * Result returned by {@link pollPrMerged} on success.
 */
export interface PollPrMergedResult {
  /** The canonical merge commit OID returned by GitHub (40-char hex). */
  mergeCommitOid: string;
}

/**
 * Poll `gh pr view <prUrl> --json state,mergeCommit` until the PR reaches
 * `state === "MERGED"` with a non-empty `mergeCommit.oid`, then return
 * the merge-commit OID.
 *
 * This prevents the tag-after-merge race where `git rev-parse HEAD` is
 * called before GitHub has landed the merge commit on the target branch
 * (T9504).
 *
 * @param prUrl     The GitHub PR URL (or `owner/repo#number` form).
 * @param opts      Polling options.
 * @param opts.pollIntervalMs  Delay between polls. Default: 5 000.
 * @param opts.timeoutMs       Total wait budget. Default: 300 000.
 * @param opts.cwd             Working directory for `gh` invocation.
 * @returns `{ mergeCommitOid }` on success, `null` on timeout.
 *
 * @task T9504
 */
export function pollPrMerged(
  prUrl: string,
  opts: { pollIntervalMs?: number; timeoutMs?: number; cwd?: string } = {},
): PollPrMergedResult | null {
  const pollIntervalMs = opts.pollIntervalMs ?? 5_000;
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const execOpts = {
    cwd: opts.cwd,
    encoding: 'utf-8' as const,
    stdio: 'pipe' as const,
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let raw: string;
    try {
      raw = execFileSync(
        'gh',
        ['pr', 'view', prUrl, '--json', 'state,mergeCommit'],
        boundedExecOptions(execOpts),
      ) as unknown as string;
    } catch {
      // Transient gh CLI error — keep polling
      raw = '';
    }

    if (raw) {
      let parsed: { state?: string; mergeCommit?: { oid?: string } | null };
      try {
        parsed = JSON.parse(raw) as { state?: string; mergeCommit?: { oid?: string } | null };
      } catch {
        parsed = {};
      }

      if (parsed.state === 'MERGED' && parsed.mergeCommit?.oid) {
        return { mergeCommitOid: parsed.mergeCommit.oid };
      }
    }

    // Synchronous sleep between polls — keeps the release engine single-threaded.
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const sleepMs = Math.min(pollIntervalMs, remaining);
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, sleepMs);
  }

  return null;
}

/**
 * Detect whether the current execution context is an AI agent.
 * Checks for CLEO_SESSION_ID or CLAUDE_AGENT_TYPE environment variables.
 *
 * @task T4279
 */
function isAgentContext(): boolean {
  return !!(process.env['CLEO_SESSION_ID'] || process.env['CLAUDE_AGENT_TYPE']);
}

/**
 * Verify that a release manifest entry exists for the given version.
 * Used as a protocol guard to ensure agents go through the proper
 * release.ship workflow rather than calling release.push directly.
 *
 * @task T4279
 */
async function hasManifestEntry(version: string, projectRoot?: string): Promise<boolean> {
  try {
    await showRelease(version, projectRoot);
    return true;
  } catch {
    return false;
  }
}

/**
 * Load tasks via DataAccessor (SQLite).
 */
async function loadTasks(projectRoot?: string): Promise<ReleaseTaskRecord[]> {
  const root = getProjectRoot(projectRoot);
  try {
    const accessor = await getTaskAccessor(root);
    const result = await accessor.queryTasks({});
    return (result?.tasks as ReleaseTaskRecord[]) ?? [];
  } catch (error: unknown) {
    throw new Error(`Failed to load task data: ${(error as Error).message}`);
  }
}

/**
 * release.prepare — Prepare a release.
 *
 * @task T4788
 */
export async function releasePrepare(
  version: string,
  tasks?: string[],
  notes?: string,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const data = await prepareRelease(
      version,
      tasks,
      notes,
      () => loadTasks(projectRoot),
      projectRoot,
    );
    return { success: true, data };
  } catch (err: unknown) {
    const message = (err as Error).message;
    let code = 'E_RELEASE_PREPARE_FAILED';
    if (message.includes('required')) code = 'E_INVALID_INPUT';
    else if (message.includes('Invalid version')) code = 'E_INVALID_VERSION';
    else if (message.includes('already exists')) code = 'E_VERSION_EXISTS';
    return engineError(code, message);
  }
}

/**
 * release.list — List all releases (query operation via data read).
 *
 * @task T4788
 */
export async function releaseList(
  optionsOrProjectRoot?: ReleaseListOptions | string,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const options =
      typeof optionsOrProjectRoot === 'string' || optionsOrProjectRoot === undefined
        ? {}
        : optionsOrProjectRoot;
    const effectiveProjectRoot =
      typeof optionsOrProjectRoot === 'string' ? optionsOrProjectRoot : projectRoot;
    const data = await listReleases(options, effectiveProjectRoot);
    return {
      success: true,
      data: {
        releases: data.releases,
        total: data.total,
        filtered: data.filtered,
        latest: data.latest,
      },
      page: data.page,
    };
  } catch (err: unknown) {
    return engineError('E_LIST_FAILED', (err as Error).message);
  }
}

/**
 * release.show — Show release details (query operation via data read).
 *
 * @task T4788
 */
export async function releaseShow(version: string, projectRoot?: string): Promise<EngineResult> {
  try {
    const data = await showRelease(version, projectRoot);
    return { success: true, data };
  } catch (err: unknown) {
    const message = (err as Error).message;
    const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_SHOW_FAILED';
    return engineError(code, message);
  }
}

/**
 * release.commit — Mark release as committed (metadata only).
 *
 * @task T4788
 */
export async function releaseCommit(version: string, projectRoot?: string): Promise<EngineResult> {
  try {
    const data = await commitRelease(version, projectRoot);
    return { success: true, data };
  } catch (err: unknown) {
    const message = (err as Error).message;
    let code = 'E_COMMIT_FAILED';
    if (message.includes('not found')) code = 'E_NOT_FOUND';
    else if (message.includes('expected')) code = 'E_INVALID_STATE';
    return engineError(code, message);
  }
}

/**
 * release.tag — Mark release as tagged (metadata only).
 *
 * @task T4788
 */
export async function releaseTag(version: string, projectRoot?: string): Promise<EngineResult> {
  try {
    const data = await tagRelease(version, projectRoot);
    return { success: true, data };
  } catch (err: unknown) {
    const message = (err as Error).message;
    const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_TAG_FAILED';
    return engineError(code, message);
  }
}

/**
 * release.gates.run — Run release gates (validation checks).
 *
 * @task T4788
 */
export async function releaseGatesRun(
  version: string,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const data = await runReleaseGates(version, () => loadTasks(projectRoot), projectRoot);
    return { success: true, data };
  } catch (err: unknown) {
    const message = (err as Error).message;
    const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_GATES_FAILED';
    return engineError(code, message);
  }
}

/**
 * release.rollback — Rollback a release.
 *
 * @task T4788
 */
export async function releaseRollback(
  version: string,
  reason?: string,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const data = await rollbackRelease(version, reason, projectRoot);
    return { success: true, data };
  } catch (err: unknown) {
    const message = (err as Error).message;
    const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_ROLLBACK_FAILED';
    return engineError(code, message);
  }
}

/**
 * release.rollback.full — Full rollback: delete git tag, revert commit,
 * remove release record from DB, and optionally unpublish from npm.
 *
 * Sequence:
 *   1. Delete remote git tag (if pushed)
 *   2. Delete local git tag
 *   3. Revert the release commit (creates a new revert commit)
 *   4. Remove/flip release record in DB to 'rolled_back'
 *   5. (Optional) npm deprecate if npm registry is configured
 *
 * @task T820 RELEASE-05
 */
export async function releaseRollbackFull(
  version: string,
  options: { reason?: string; force?: boolean; unpublish?: boolean },
  projectRoot?: string,
): Promise<EngineResult> {
  if (!version) {
    return engineError('E_INVALID_INPUT', 'version is required');
  }

  const cwd = getProjectRoot(projectRoot);
  const gitTag = `v${version.replace(/^v/, '')}`;
  const reason = options.reason ?? 'Rollback via cleo release rollback';
  const gitCwd = {
    cwd,
    encoding: 'utf-8' as const,
    stdio: 'pipe' as const,
    timeout: 60_000,
  };
  const steps: string[] = [];

  try {
    // Step 1: Delete remote git tag (best-effort; may not exist if push failed)
    try {
      execGitSync(['push', 'origin', `--delete`, gitTag], gitCwd);
      steps.push(`Deleted remote tag ${gitTag}`);
    } catch (err: unknown) {
      const msg =
        (err as { stderr?: string; message?: string }).stderr ??
        (err as { message?: string }).message ??
        '';
      if (msg.includes('remote ref does not exist') || msg.includes('error: unable to delete')) {
        steps.push(`Remote tag ${gitTag} not found — skipping remote delete`);
      } else {
        steps.push(`Warning: could not delete remote tag ${gitTag}: ${msg.slice(0, 200)}`);
      }
    }

    // Step 2: Delete local git tag
    try {
      execGitSync(['tag', '-d', gitTag], gitCwd);
      steps.push(`Deleted local tag ${gitTag}`);
    } catch (err: unknown) {
      const msg =
        (err as { stderr?: string; message?: string }).stderr ??
        (err as { message?: string }).message ??
        '';
      steps.push(`Warning: could not delete local tag ${gitTag}: ${msg.slice(0, 200)}`);
    }

    // Step 3: Revert the release commit (find the most recent commit with our message)
    let revertSha: string | undefined;
    try {
      const logOut = execFileSync(
        'git',
        ['log', '--oneline', '--grep', `release: ship v${version}`, '-1'],
        boundedExecOptions(gitCwd),
      )
        .toString()
        .trim();

      if (logOut) {
        revertSha = logOut.split(' ')[0];
        execGitSync(['revert', '--no-edit', revertSha!], gitCwd);
        steps.push(`Reverted release commit ${revertSha}`);
      } else {
        steps.push(`No release commit found for ${version} — skipping revert`);
      }
    } catch (err: unknown) {
      const msg =
        (err as { stderr?: string; message?: string }).stderr ??
        (err as { message?: string }).message ??
        '';
      steps.push(`Warning: could not revert release commit: ${msg.slice(0, 200)}`);
    }

    // Step 4: Mark release as rolled_back in DB
    const dbResult = await rollbackRelease(version, reason, projectRoot);
    steps.push(
      `Marked release ${dbResult.version} as rolled_back in DB (was: ${dbResult.previousStatus})`,
    );

    // Step 5: Optional npm deprecate (best-effort, non-blocking)
    if (options.unpublish) {
      try {
        const config = loadReleaseConfig(cwd);
        if (config.registries?.includes('npm')) {
          const pkgJson = JSON.parse(readFileSync(`${cwd}/package.json`, 'utf-8')) as {
            name?: string;
          };
          const pkgName = pkgJson.name;
          if (pkgName) {
            execFileSync('npm', ['deprecate', `${pkgName}@${version}`, `Rolled back: ${reason}`], {
              cwd,
              encoding: 'utf-8',
              stdio: 'pipe',
            });
            steps.push(`npm deprecated ${pkgName}@${version}`);
          }
        }
      } catch (err: unknown) {
        const msg = (err as { message?: string }).message ?? String(err);
        steps.push(`Warning: npm deprecate failed (non-blocking): ${msg.slice(0, 200)}`);
      }
    }

    return {
      success: true,
      data: {
        version: dbResult.version,
        previousStatus: dbResult.previousStatus,
        status: dbResult.status,
        reason,
        gitTag,
        revertSha,
        steps,
      },
    };
  } catch (err: unknown) {
    const message = (err as Error).message;
    const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_ROLLBACK_FAILED';
    return engineError(code, message);
  }
}

/**
 * release.cancel — Cancel and remove a release in draft or prepared state.
 *
 * @task T5602
 */
export async function releaseCancel(version: string, projectRoot?: string): Promise<EngineResult> {
  if (!version) {
    return engineError('E_INVALID_INPUT', 'version is required');
  }
  try {
    const result = await cancelRelease(version, projectRoot);
    if (!result.success) {
      const code = result.message.includes('not found') ? 'E_NOT_FOUND' : 'E_INVALID_STATE';
      return engineError(code, result.message);
    }
    return { success: true, data: result };
  } catch (err: unknown) {
    const message = (err as Error).message;
    const code = message.includes('not found') ? 'E_NOT_FOUND' : 'E_CANCEL_FAILED';
    return engineError(code, message);
  }
}

/**
 * release.push — Push release to remote via git.
 *
 * Uses execFileSync (no shell) for safety. Respects config.release.push policy.
 *
 * Agent protocol guard (T4279): When running in agent context
 * (detected via CLEO_SESSION_ID or CLAUDE_AGENT_TYPE env vars),
 * requires a release manifest entry for the version. This ensures
 * agents go through the proper release.ship workflow rather than
 * calling release.push directly, maintaining provenance tracking.
 *
 * @task T4788
 * @task T4276
 * @task T4279
 */
export async function releasePush(
  version: string,
  remote?: string,
  projectRoot?: string,
  opts?: { explicitPush?: boolean },
): Promise<EngineResult> {
  // Agent protocol guard: require manifest entry when in agent context
  if (isAgentContext()) {
    const hasEntry = await hasManifestEntry(version, projectRoot);
    if (!hasEntry) {
      return engineError(
        'E_PROTOCOL_RELEASE',
        `Agent protocol violation: no release manifest entry for '${version}'. ` +
          'Use the canonical `cleo release plan` + `cleo release open` flow to ensure provenance tracking. ' +
          'Direct release.push is not allowed in agent context without a manifest entry.',
        {
          exitCode: 66,
          fix: `cleo release plan ${version} --epic T#### && cleo release open ${version}`,
          alternatives: [
            {
              action: 'Use canonical release flow',
              command: `cleo release plan ${version} --epic T#### && cleo release open ${version}`,
            },
          ],
        },
      );
    }
  }

  try {
    const result = await pushRelease(version, remote, projectRoot, opts);
    // Capture commit SHA for provenance and update the manifest
    let commitSha: string | undefined;
    try {
      commitSha = execFileSync(
        'git',
        ['rev-parse', 'HEAD'],
        boundedExecOptions({
          cwd: getProjectRoot(projectRoot),
          encoding: 'utf-8',
          stdio: 'pipe',
          timeout: 60_000,
        }),
      )
        .toString()
        .trim();
    } catch {
      // Non-fatal: provenance capture is best-effort
    }
    const gitTag = `v${result.version.replace(/^v/, '')}`;
    await markReleasePushed(result.version, result.pushedAt, projectRoot, { commitSha, gitTag });
    return { success: true, data: result };
  } catch (err: unknown) {
    const execError = err as { status?: number; stderr?: string; message?: string };
    const message = (execError.stderr ?? execError.message ?? '').slice(0, 500);
    // Distinguish config policy errors from git errors
    if (
      execError.message?.includes('disabled by config') ||
      execError.message?.includes('not in allowed branches') ||
      execError.message?.includes('not clean')
    ) {
      return engineError('E_VALIDATION', message);
    }
    return engineError('E_GENERAL', `Git push failed: ${message}`, {
      details: { exitCode: execError.status },
    });
  }
}

// ---------------------------------------------------------------------------
// release.pr-status — manual CI poll for an in-progress release PR (T9095)
// ---------------------------------------------------------------------------

/** A single CI check status entry returned by release.pr-status. */
export interface PRCheckStatus {
  /** Check name (e.g. 'build', 'test'). */
  name: string;
  /** GitHub check run status: 'QUEUED' | 'IN_PROGRESS' | 'COMPLETED'. */
  status: string;
  /** GitHub check run conclusion: 'SUCCESS' | 'FAILURE' | 'CANCELLED' | null. */
  conclusion: string | null;
}

/** Result shape for release.pr-status. */
export interface PRStatusResult {
  /** The version queried. */
  version: string;
  /** The release branch name (e.g. release/v2026.5.43). */
  releaseBranch: string;
  /** The PR URL resolved from the release branch. */
  prUrl: string | null;
  /** All CI check statuses from gh pr checks. */
  checks: PRCheckStatus[];
  /** Whether all checks have completed successfully. */
  allPassed: boolean;
  /** Whether any check has failed or been cancelled. */
  anyFailed: boolean;
}

/**
 * release.pr-status — Resolve the open PR for a release branch and return
 * the current CI check statuses.
 *
 * Provides a way to manually poll after `release ship` is interrupted or
 * times out waiting for CI.
 *
 * @param version     - Release version (with or without leading 'v').
 * @param projectRoot - Optional working directory.
 * @returns EngineResult with PRStatusResult.
 *
 * @task T9095
 */
export async function releasePrStatus(
  version: string,
  projectRoot?: string,
): Promise<EngineResult<PRStatusResult>> {
  if (!version) {
    return engineError('E_INVALID_INPUT', 'version is required');
  }

  const cwd = getProjectRoot(projectRoot);

  if (!isGhCliAvailable()) {
    return engineError(
      'E_GENERAL',
      'gh CLI is not available. Install it from https://cli.github.com.',
    );
  }

  const cfg = loadReleaseConfig(cwd);
  const branchCfg = getReleaseBranchConfig(cfg, cwd);
  const cleanVersion = version.replace(/^v/, '');
  const releaseBranch = `${branchCfg.releaseBranchPrefix}v${cleanVersion}`;

  let prUrl: string | null = null;
  try {
    const viewResult = spawnSync(
      'gh',
      ['pr', 'view', releaseBranch, '--json', 'url', '--jq', '.url'],
      boundedExecOptions({ cwd, encoding: 'utf-8', timeout: 15_000 }),
    );
    if (viewResult.status === 0 && viewResult.stdout.trim()) {
      prUrl = viewResult.stdout.trim();
    }
  } catch {
    // Non-fatal
  }

  if (!prUrl) {
    return engineError(
      'E_NOT_FOUND',
      `No open PR found for release branch '${releaseBranch}'. Verify the branch exists on the remote or the PR has not been merged/closed.`,
    );
  }

  let checks: PRCheckStatus[] = [];
  try {
    const checksResult = spawnSync(
      'gh',
      ['pr', 'checks', prUrl, '--json', 'name,status,conclusion'],
      boundedExecOptions({ cwd, encoding: 'utf-8', timeout: 30_000 }),
    );
    if (checksResult.status === 0 && checksResult.stdout) {
      const raw = JSON.parse(checksResult.stdout) as Array<{
        name: string;
        status: string;
        conclusion: string | null;
      }>;
      checks = raw.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion }));
    }
  } catch {
    // Non-fatal — return empty checks
  }

  const allPassed =
    checks.length > 0 &&
    checks.every((c) => c.status === 'COMPLETED' && c.conclusion === 'SUCCESS');
  const anyFailed = checks.some((c) => c.conclusion === 'FAILURE' || c.conclusion === 'CANCELLED');

  return engineSuccess<PRStatusResult>({
    version: cleanVersion,
    releaseBranch,
    prUrl,
    checks,
    allPassed,
    anyFailed,
  });
}
