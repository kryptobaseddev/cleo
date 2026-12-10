/**
 * Rescue a merged task's unsaved work before its worktree is removed
 * (T14803, charter 4b auto-cleanup, 2026-12-10).
 *
 * The Mac mini ran out of memory and disk because nothing cleaned up merged
 * worktrees, and the manual sweeps that followed had to rescue unsaved work by
 * hand first. {@link rescueUnsavedWork} is that rescue as one step:
 *
 * 1. uncommitted tracked and untracked (non-ignored) changes are committed,
 *    hooks skipped, so a merge-time cleanup never runs a project's lint;
 * 2. every commit on no remote is pushed to rescue/<lane>/<task> with the
 *    publish recipe (no prompt, gh credential helper per command, timeout,
 *    never force; a diverged rescue branch gets a sha-suffixed name);
 * 3. the caller removes the worktree only when this returns. A failed push
 *    throws, and the worktree stays.
 *
 * @task T14803
 */

import {
  defaultPublishDeps,
  ghCredentialArgs,
  PUBLISH_PUSH_ENV,
  PUBLISH_TIMEOUT_MS,
  PublishError,
  type PublishRun,
} from './publish.js';

/** Process seams (tests use a fake git). */
export interface RescueDeps {
  /** Run git in cwd with extra env, bounded by timeoutMs. */
  git(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): PublishRun;
  /** Absolute gh path, or null for gh on PATH. */
  ghPath(): string | null;
}

/** Options for {@link rescueUnsavedWork}. */
export interface RescueOpts {
  /** The task worktree. */
  worktreePath: string;
  /** The task. */
  taskId: string;
  /** The lane (project) name used in the rescue branch. */
  lane: string;
  /** Report what would be rescued; commit and push nothing. */
  dryRun?: boolean;
  /** Timeout per git call. */
  timeoutMs?: number;
  /** Process seams. */
  deps?: RescueDeps;
}

/** What {@link rescueUnsavedWork} found or did. */
export interface RescueResult {
  /**
   * - clean: nothing uncommitted and every commit already on a remote;
   * - rescued: unsaved work was committed and/or pushed to {@link branch};
   * - would-rescue: dry run, unsaved work found.
   */
  status: 'clean' | 'rescued' | 'would-rescue';
  /** Rescue branch, when work was (or would be) pushed. */
  branch?: string;
  /** Whether uncommitted changes were (or would be) committed. */
  committed: boolean;
  /** Uncommitted paths found. */
  dirtyFiles: string[];
  /** Commits on no remote before the push (after the rescue commit). */
  unpushedCommits: number;
}

/** A branch-safe lane slug. */
export function laneSlug(lane: string): string {
  const slug = lane
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return slug.length > 0 ? slug : 'project';
}

/**
 * The rescue branch for a task.
 *
 * @param lane - Lane or project name.
 * @param taskId - Task id.
 * @returns rescue/<lane>/<taskId>.
 */
export function rescueBranchName(lane: string, taskId: string): string {
  return 'rescue/' + laneSlug(lane) + '/' + taskId.toUpperCase();
}

function fail(message: string, taskId: string): never {
  // @sync-invariant none:local-only git commit/push in a worktree, no task-store write
  throw new PublishError(
    'E_RESCUE_FAILED',
    message,
    'The worktree was kept. Check gh auth status and run cleo worktree sweep-merged again for ' +
      taskId +
      '.',
  );
}

/**
 * Commit and push a worktree's unsaved work to rescue/<lane>/<task>.
 *
 * @param opts - Options.
 * @returns What was found and done.
 * @throws {PublishError} E_RESCUE_FAILED when git cannot read the worktree, the
 *   rescue commit fails, or the push fails or times out; nothing is removed then.
 */
export function rescueUnsavedWork(opts: RescueOpts): RescueResult {
  const deps = opts.deps ?? defaultPublishDeps;
  const timeoutMs = opts.timeoutMs ?? PUBLISH_TIMEOUT_MS;
  const cwd = opts.worktreePath;
  const quiet: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const status = deps.git(cwd, ['status', '--porcelain', '-uall'], quiet, timeoutMs);
  if (status.code !== 0) fail('git cannot read ' + cwd + ': ' + status.stderr.trim(), opts.taskId);
  const dirtyFiles = status.stdout
    .split(/\r?\n/)
    .filter((l) => l.length > 3)
    .map((l) => l.slice(3));
  const branch = rescueBranchName(opts.lane, opts.taskId);
  const count = (): number => {
    const out = deps.git(
      cwd,
      ['rev-list', '--count', 'HEAD', '--not', '--remotes'],
      quiet,
      timeoutMs,
    );
    if (out.code !== 0) fail('cannot count unpushed commits in ' + cwd, opts.taskId);
    return Number.parseInt(out.stdout.trim(), 10) || 0;
  };

  if (opts.dryRun === true) {
    const unpushedCommits = count();
    const unsaved = dirtyFiles.length > 0 || unpushedCommits > 0;
    return {
      status: unsaved ? 'would-rescue' : 'clean',
      ...(unsaved ? { branch } : {}),
      committed: dirtyFiles.length > 0,
      dirtyFiles,
      unpushedCommits,
    };
  }

  let committed = false;
  if (dirtyFiles.length > 0) {
    const add = deps.git(cwd, ['add', '-A'], quiet, timeoutMs);
    if (add.code !== 0) fail('git add failed in ' + cwd + ': ' + add.stderr.trim(), opts.taskId);
    const ident = deps.git(cwd, ['config', 'user.email'], quiet, timeoutMs);
    const who =
      ident.code === 0 && ident.stdout.trim().length > 0
        ? []
        : ['-c', 'user.name=CLEO rescue', '-c', 'user.email=cleo-rescue@localhost'];
    const commit = deps.git(
      cwd,
      [
        ...who,
        'commit',
        '--no-verify',
        '-q',
        '-m',
        'rescue(' + opts.taskId + '): unsaved work kept by merge cleanup',
      ],
      quiet,
      timeoutMs,
    );
    if (commit.code !== 0)
      fail('rescue commit failed in ' + cwd + ': ' + commit.stderr.trim(), opts.taskId);
    committed = true;
  }

  const unpushedCommits = count();
  if (unpushedCommits === 0)
    return { status: committed ? 'rescued' : 'clean', committed, dirtyFiles, unpushedCommits };

  const push = (target: string): PublishRun =>
    deps.git(
      cwd,
      [...ghCredentialArgs(deps.ghPath()), 'push', 'origin', 'HEAD:refs/heads/' + target],
      PUBLISH_PUSH_ENV,
      timeoutMs,
    );
  let target = branch;
  let pushed = push(target);
  if (pushed.code !== 0 && /non-fast-forward|rejected|fetch first/i.test(pushed.stderr)) {
    // An earlier rescue of the same task diverged: keep both, never force.
    const sha = deps.git(cwd, ['rev-parse', '--short=10', 'HEAD'], quiet, timeoutMs).stdout.trim();
    target = branch + '-' + (sha || 'x');
    pushed = push(target);
  }
  if (pushed.code !== 0) {
    const why =
      pushed.code === null
        ? 'timed out after ' + Math.round(timeoutMs / 1000) + 's'
        : pushed.stderr.trim().split(/\r?\n/).slice(-1)[0];
    fail(
      'rescue push of ' + unpushedCommits + ' commit(s) to ' + target + ' failed (' + why + ')',
      opts.taskId,
    );
  }
  return { status: 'rescued', branch: target, committed, dirtyFiles, unpushedCommits };
}
