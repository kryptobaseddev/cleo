/**
 * Saved gate (T14776): unclaim, complete and a worker's lease expiry must not walk away
 * from work that exists only on this machine.
 *
 * A task's worktree is unsaved when it holds commits no remote ref has (a local main does
 * not count, T14776 AC1) or tracked files with uncommitted changes. A project with no
 * origin remote has nothing to push to, so the gate never applies there (AC4).
 *
 * Commits whose every change is already on the remote default branch count as saved, so
 * a branch squash-merged on GitHub and deleted there does not block its task.
 *
 * @task T14776
 * @epic T14768
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { locateTaskWorktree, unpreservedCommits } from '@cleocode/worktree';
import { CleoError } from '../errors.js';
import { discoveryEnv } from '../git/work-tree.js';
import { appendWorktreeAuditEntry, resolveWorktreeAuditActor } from './audit.js';

/** Unsaved work found in a task's worktree. */
export interface UnsavedTaskWork {
  taskId: string;
  /** The task worktree. */
  path: string;
  /** Why it is unsaved: unpushed commits, dirty tracked files, or both. */
  reasons: string[];
}

/** Shortest accepted reason for `--abandon-local`. */
export const ABANDON_LOCAL_MIN_REASON = 10;

/** The stable code name of a refusal for unsaved work. */
export const E_UNSAVED_WORK = 'E_UNSAVED_WORK';

function gitOut(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
      encoding: 'utf-8',
      env: discoveryEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    }).trimEnd();
  } catch {
    return null;
  }
}

/** The remote default branch (origin/HEAD, else origin/main or origin/master), or null. */
function remoteDefault(cwd: string): string | null {
  const head = gitOut(cwd, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (head && gitOut(cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/' + head]))
    return head;
  for (const c of ['origin/main', 'origin/master']) {
    if (gitOut(cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/' + c])) return c;
  }
  return null;
}

/**
 * True when every file the branch changed since it left the remote default branch has the
 * same content there now: the work landed (for example squash-merged), so nothing is lost.
 */
function landedOnRemoteDefault(path: string): boolean {
  const upstream = remoteDefault(path);
  if (!upstream) return false;
  const base = gitOut(path, ['merge-base', upstream, 'HEAD']);
  if (!base) return false;
  const changed = gitOut(path, ['diff', '--name-only', base, 'HEAD']);
  if (changed === null) return false;
  if (changed === '') return true;
  const files = changed.split('\n');
  return gitOut(path, ['diff', '--quiet', upstream, 'HEAD', '--', ...files]) !== null;
}

/**
 * Find unsaved work in a task's worktree.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @returns The unsaved work, or null when there is none, no worktree, or no origin remote.
 */
export function findUnsavedTaskWork(projectRoot: string, taskId: string): UnsavedTaskWork | null {
  if (gitOut(projectRoot, ['remote', 'get-url', 'origin']) === null) return null;
  let located: ReturnType<typeof locateTaskWorktree>;
  try {
    located = locateTaskWorktree(projectRoot, taskId);
  } catch {
    return null;
  }
  if (!located || !existsSync(located.path)) return null;
  const path = located.path;
  const reasons: string[] = [];
  const commits = unpreservedCommits(path, undefined, { requirePushed: true });
  if (commits !== null && !landedOnRemoteDefault(path)) reasons.push(commits);
  const dirty = gitOut(path, ['status', '--porcelain', '--untracked-files=no']);
  if (dirty === null)
    reasons.push('git status failed in the worktree, so it cannot be proven clean');
  else if (dirty !== '') {
    reasons.push(dirty.split('\n').length + ' tracked file(s) with uncommitted changes');
  }
  return reasons.length === 0 ? null : { taskId, path, reasons };
}

/** How the caller may override the gate. */
export interface AbandonLocal {
  /** `--abandon-local` was passed. */
  abandon?: boolean;
  /** Why the local work may be left behind (at least {@link ABANDON_LOCAL_MIN_REASON} characters). */
  reason?: string;
}

/**
 * Refuse `op` when the task's worktree holds unsaved work, unless the caller passed
 * `--abandon-local --reason`, which is allowed and audited (T14776 AC2).
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @param op - The command being refused, for the message (`unclaim`, `complete`).
 * @param override - The caller's `--abandon-local` and reason.
 * @throws CleoError E_UNSAVED_WORK when unsaved and not overridden, or E_VALIDATION when the
 *   override has no usable reason.
 */
export function requireSavedTaskWork(
  projectRoot: string,
  taskId: string,
  op: string,
  override: AbandonLocal = {},
): void {
  const unsaved = findUnsavedTaskWork(projectRoot, taskId);
  if (override.abandon === true) {
    const reason = override.reason?.trim() ?? '';
    if (reason.length < ABANDON_LOCAL_MIN_REASON) {
      // @sync-invariant none:input-shape saved gate refuses before any write; the worktree is local
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        '--abandon-local needs --reason with at least ' + ABANDON_LOCAL_MIN_REASON + ' characters',
        {
          fix:
            'cleo ' +
            op +
            ' ' +
            taskId +
            ' --abandon-local --reason "<why this local work may be lost>"',
        },
      );
    }
    if (unsaved) {
      appendWorktreeAuditEntry(projectRoot, {
        actor: resolveWorktreeAuditActor(),
        action: 'abandon-local',
        target: unsaved.path,
        taskId,
        reason: op + ': ' + reason + ' (unsaved: ' + unsaved.reasons.join('; ') + ')',
        success: true,
      });
    }
    return;
  }
  if (!unsaved) return;
  // @sync-invariant none:input-shape saved gate refuses before any write; the worktree is local
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    'Refusing to ' +
      op +
      ' ' +
      taskId +
      ': its worktree ' +
      unsaved.path +
      ' has unsaved work (' +
      unsaved.reasons.join('; ') +
      ')',
    {
      codeName: E_UNSAVED_WORK,
      fix:
        'Save it first: commit, then cleo worktree publish ' +
        taskId +
        '. To leave it behind on purpose: cleo ' +
        op +
        ' ' +
        taskId +
        ' --abandon-local --reason "<why>" (audited)',
      details: { taskId, worktree: unsaved.path, reasons: unsaved.reasons } as never,
    },
  );
}
