/**
 * Locate a task's worktree by asking git, not by recomputing a path (T12086).
 *
 * ## Why this exists
 *
 * `destroyWorktree` derived everything by convention:
 *
 * ```ts
 * const worktreePath = resolveTaskWorktreePath(computeProjectHash(projectRoot), taskId);
 * const branch = `task/${taskId}`;
 * ```
 *
 * Both assumptions fail in the field, and both fail **silently reporting
 * success**:
 *
 * 1. **The path.** `computeProjectHash` produces the CURRENT hash scheme. A
 *    worktree provisioned under an earlier scheme lives at a different
 *    directory, so `existsSync(worktreePath)` is false and the code takes its
 *    `else` branch — `worktreeRemoved = true // already gone` — for a worktree
 *    that is still registered and still on disk. Measured 2026-08-06: 23
 *    worktrees under `…/worktrees/L21udC9wcm9qZWN0cy9jbGVvY29kZQ/` all reported
 *    `worktreeRemoved: true` and none were touched.
 *
 * 2. **The branch.** Real branches carry a slug — `task/T11248-cleo-exodus`,
 *    not `task/T11248`. `git branch --list task/T11248` matches nothing, the
 *    delete is skipped, and `branchDeleted = true` is returned anyway.
 *
 * The cost of a cleanup verb that claims success without acting is not one bad
 * call — it is that nobody notices the mess growing. 42 worktrees accumulated
 * behind exactly this.
 *
 * ## The rule
 *
 * `git worktree list --porcelain` is the authoritative registry of what exists
 * and which branch each entry has checked out. Ask it. Fall back to the
 * computed path only when git knows nothing, and then say so.
 *
 * @task T12086
 */

import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_GIT_TIMEOUT_MS, getGitRoot, gitSilent, gitSync } from './git.js';

/** A worktree as git itself reports it. */
export interface LocatedWorktree {
  /** Absolute path git has registered. */
  readonly path: string;
  /** Branch checked out there, or `null` when detached. */
  readonly branch: string | null;
  /** Whether git holds a lock on this entry. */
  readonly locked: boolean;
  /** The worktree's own HEAD commit (porcelain `HEAD <sha>`), when git reports one (T14236). */
  readonly head?: string;
  /**
   * Present (true) while git still holds the lock it takes for `git worktree
   * add`: the worktree is being made, or its making was cut off (T16743).
   */
  readonly halfMade?: true;
  /** Present (true) only for a bare repository entry: no working tree, no branch (T10866). */
  readonly bare?: true;
}

/**
 * Parse `git worktree list --porcelain` into structured entries.
 *
 * The porcelain format is a blank-line-separated series of records:
 * `worktree <path>`, then optional `HEAD <sha>`, `branch <ref>`, `locked`,
 * `bare`, `detached`.
 *
 * @param raw - stdout of `git worktree list --porcelain`.
 * @returns one entry per registered worktree, in git's order.
 *
 * @task T12086
 */
export function parseWorktreePorcelain(raw: string): LocatedWorktree[] {
  const out: LocatedWorktree[] = [];
  let path: string | null = null;
  let branch: string | null = null;
  let locked = false;
  let bare = false;
  let halfMade = false;
  let head: string | null = null;

  /** Flush the record under construction, if any. */
  const flush = (): void => {
    if (path !== null)
      out.push({
        path,
        branch,
        locked,
        ...(head ? { head } : {}),
        ...(halfMade ? { halfMade: true as const } : {}),
        ...(bare ? { bare: true as const } : {}),
      });
    path = null;
    branch = null;
    locked = false;
    bare = false;
    halfMade = false;
    head = null;
  };

  for (const line of raw.split('\n')) {
    const trimmed = line.trimEnd();
    if (trimmed === '') {
      flush();
      continue;
    }
    if (trimmed.startsWith('worktree ')) {
      flush();
      path = trimmed.slice('worktree '.length);
    } else if (trimmed.startsWith('HEAD ')) {
      head = trimmed.slice('HEAD '.length);
    } else if (trimmed.startsWith('branch ')) {
      branch = trimmed.slice('branch '.length).replace(/^refs\/heads\//, '');
    } else if (trimmed === 'locked' || trimmed.startsWith('locked ')) {
      locked = true;
      halfMade = trimmed === 'locked initializing';
    } else if (trimmed === 'bare') {
      bare = true;
    }
  }
  flush();
  return out;
}

/**
 * List every worktree git has registered for this repository.
 *
 * Never throws — an unreadable registry yields an empty list, which callers
 * treat as "git knows nothing", NOT as "nothing exists".
 *
 * @param projectRoot - any path inside the repository.
 * @returns registered worktrees.
 *
 * @task T12086
 */
export function listRegisteredWorktrees(projectRoot: string): LocatedWorktree[] {
  try {
    return readWorktreePorcelain(getGitRoot(projectRoot));
  } catch {
    return [];
  }
}

/** Registry query shared by the synchronous reader and hardened asynchronous probes. */
export const WORKTREE_LIST_ARGS = ['worktree', 'list', '--porcelain'] as const;

/**
 * Read git's worktree registry for the repository containing `cwd`.
 *
 * Unlike {@link listRegisteredWorktrees} this throws when git fails, for
 * callers that must tell "git could not answer" apart from "no worktrees"
 * (core's `cleo worktree list`, T10866). Exported on the light
 * `@cleocode/worktree/worktree-locate.js` subpath so sync callers on the CLI
 * startup path need not load the package barrel.
 *
 * @param cwd - any path inside the repository.
 * @returns registered worktrees, in git's order.
 * @throws Error when `git worktree list --porcelain` fails.
 *
 * @task T10866
 */
export function readWorktreePorcelain(cwd: string): LocatedWorktree[] {
  return parseWorktreePorcelain(gitSync([...WORKTREE_LIST_ARGS], cwd));
}

/**
 * Find the registered worktree belonging to `taskId`.
 *
 * Matching is on the path's final segment, which is the canonical layout
 * (`…/worktrees/<projectHash>/<taskId>`) regardless of which hash scheme
 * produced the parent directory — that is exactly the drift a recomputed path
 * cannot survive.
 *
 * @param projectRoot - any path inside the repository.
 * @param taskId - task whose worktree to find (e.g. `T11248`).
 * @returns the entry, or `null` when git has no worktree for this task.
 *
 * @example
 * ```ts
 * const wt = locateTaskWorktree('/repo', 'T11248');
 * // → { path: '…/worktrees/L21udC…/T11248', branch: 'task/T11248-cleo-exodus', locked: true }
 * ```
 *
 * @task T12086
 */
export function locateTaskWorktree(projectRoot: string, taskId: string): LocatedWorktree | null {
  const wanted = taskId.trim();
  if (wanted === '') return null;

  for (const entry of listRegisteredWorktrees(projectRoot)) {
    const segments = entry.path.split(/[/\\]/).filter((s) => s !== '');
    const last = segments[segments.length - 1];
    if (last === wanted) return entry;
  }
  return null;
}

// ---------------------------------------------------------------------------
// A worktree whose `git worktree add` was cut off (T16743). Git locks it with
// the reason "initializing" until the checkout is complete, so a kill leaves an
// entry that is registered, on its branch, and not usable. It is here and not in
// a module of its own because of the start-up limits (arch gate 39).
// ---------------------------------------------------------------------------

/** Error code for a worktree that is being made or was cut off. */
export const E_WORKTREE_HALF_MADE = 'E_WORKTREE_HALF_MADE';

/** Git's admin folder of the worktree at `path`, or `null` when its gitlink is not there yet. */
function adminDir(path: string): string | null {
  try {
    const link = /^gitdir: (.+)$/m.exec(readFileSync(join(path, '.git'), 'utf-8'))?.[1];
    return link === undefined ? null : resolve(path, link.trim());
  } catch {
    return null;
  }
}

/** Milliseconds since git began to make the worktree, or `null` when that cannot be read. */
function madeSinceMs(path: string): number | null {
  const admin = adminDir(path);
  if (admin === null) return null;
  try {
    return Date.now() - statSync(join(admin, 'locked')).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * The refusal for a half-made worktree: what it is, and how to finish or remove it.
 *
 * @param path - The worktree git has registered.
 * @param taskId - Its task.
 * @returns An error with `code`, `fix` and `alternatives`.
 */
export function halfMadeError(path: string, taskId: string): Error {
  return Object.assign(
    new Error(
      `${E_WORKTREE_HALF_MADE}: the worktree of ${taskId} at ${path} is not complete: it is being made ` +
        'right now, or its making was cut off. Nothing was changed.',
    ),
    {
      code: E_WORKTREE_HALF_MADE,
      fix: `cleo worktree create ${taskId} --finish`,
      alternatives: [
        { action: 'finish it', command: `cleo worktree create ${taskId} --finish` },
        {
          action: 'remove it with everything in it, edits too',
          command: `git worktree remove -f -f '${path}'`,
        },
      ],
    },
  );
}

/**
 * Complete the checkout of a half-made worktree and take git's lock away.
 * Only files that are missing are written. The kill may have come after the
 * checkout, and somebody may work in the folder since: while a tracked file
 * differs, or a change is staged, it is refused and the files are named.
 * Refused while the `git worktree add` may still run: CLEO stops that command
 * after {@link DEFAULT_GIT_TIMEOUT_MS}.
 *
 * @param gitRoot - Repository root.
 * @param path - The worktree.
 * @param taskId - Its task.
 * @returns Tracked files that were gone although the checkout had been complete, now written again.
 * @throws The {@link halfMadeError} when it may still be in the making or cannot be completed.
 */
export function finishHalfMadeWorktree(gitRoot: string, path: string, taskId: string): string[] {
  const age = madeSinceMs(path);
  if (age === null || age <= DEFAULT_GIT_TIMEOUT_MS) {
    const error = halfMadeError(path, taskId);
    error.message +=
      age === null
        ? ' It broke off too early to be finished: remove it, then create it again.'
        : ` It was begun ${Math.round(age / 1000)} s ago; try again after ${DEFAULT_GIT_TIMEOUT_MS / 1000} s.`;
    throw error;
  }
  let edited: string;
  let gone: string[] = [];
  try {
    const admin = adminDir(path);
    if (admin !== null && !existsSync(join(admin, 'index'))) {
      // The cut-off checkout never wrote its index; a lock beside it is its own.
      rmSync(join(admin, 'index.lock'), { force: true });
      gitSync(['read-tree', 'HEAD'], path);
    } else {
      gone = gitSync(['ls-files', '--deleted'], path).split('\n').filter(Boolean);
    }
    // Without -f a file that is there stays as it is; git then exits with an error.
    gitSilent(['checkout-index', '--all', '--quiet', '--index'], path);
    edited = gitSync(['status', '--porcelain', '--untracked-files=no'], path);
    if (edited === '') gitSync(['worktree', 'unlock', path], gitRoot);
  } catch (err) {
    const error = halfMadeError(path, taskId);
    error.message += ` It could not be finished: ${err instanceof Error ? err.message : String(err)}`;
    throw error;
  }
  if (edited !== '') {
    const error = halfMadeError(path, taskId);
    const files = edited.split('\n');
    error.message =
      `${E_WORKTREE_HALF_MADE}: ${files.length} file(s) in the half-made worktree of ${taskId} differ from the commit, ` +
      `at ${path}: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''}. Missing files were ` +
      'filled in' +
      `${gone.length > 0 ? ` (${gone.slice(0, 10).join(', ')}${gone.length > 10 ? ', …' : ''})` : ''}; ` +
      'nothing was overwritten. Each is either work of somebody or a file the kill cut off. Compare with ' +
      '`git diff` there: commit work, take a cut-off file from the commit with `git checkout -- <file>`, then finish again.';
    throw error;
  }
  return gone;
}
