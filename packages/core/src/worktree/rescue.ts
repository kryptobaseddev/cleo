/**
 * Rescue a merged task's unsaved work before its worktree is removed
 * (T14803, charter 4b auto-cleanup, 2026-12-10).
 *
 * The Mac mini ran out of memory and disk because nothing cleaned up merged
 * worktrees, and the manual sweeps that followed had to rescue unsaved work by
 * hand first. {@link rescueUnsavedWork} is that rescue as one step:
 *
 * 1. uncommitted changes to TRACKED files are committed (git add -u, never
 *    git add -A). The commit runs the project's pre-commit hooks (never
 *    --no-verify, charter 4b), bounded by CLEO_RESCUE_HOOK_TIMEOUT seconds
 *    (default 30); a hook that fails or times out stops the rescue, the worktree
 *    is kept and the reason is reported, never skipped. An untracked file that .gitignore does not cover is never committed
 *    or pushed: a secret pushed to GitHub cannot be taken back, and a file-name
 *    list always misses something. Such a worktree is kept and its paths
 *    (never the contents) are reported (Chief of Staff Dev, 2026-12-10);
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

/** Seconds a rescue commit (its pre-commit hooks) may run: CLEO_RESCUE_HOOK_TIMEOUT, default 30. */
export function rescueHookTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const secs = Number.parseInt(env['CLEO_RESCUE_HOOK_TIMEOUT'] ?? '', 10);
  return (Number.isFinite(secs) && secs > 0 ? secs : 30) * 1000;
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
  /** Timeout for the rescue commit and its pre-commit hooks; default {@link rescueHookTimeoutMs}. */
  commitTimeoutMs?: number;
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
  /** Uncommitted paths of tracked files found. */
  dirtyFiles: string[];
  /** Set when the project pre-push hook did not gate the rescue push (it timed out or failed). */
  hookNote?: string;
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

/** Most paths named in a refusal. */
const MAX_REPORTED_PATHS = 20;

function refuseNewFiles(paths: string[], taskId: string): never {
  const shown = paths.slice(0, MAX_REPORTED_PATHS).join(', ');
  const more =
    paths.length > MAX_REPORTED_PATHS ? ' (+' + (paths.length - MAX_REPORTED_PATHS) + ' more)' : '';
  // @sync-invariant none:local-only reads git status in a worktree, no task-store write
  throw new PublishError(
    'E_RESCUE_UNTRACKED',
    'rescue refused for ' +
      taskId +
      ': ' +
      paths.length +
      ' untracked file(s) not covered by .gitignore, never auto-pushed: ' +
      shown +
      more +
      '. Nothing was committed or pushed (file contents were not read).',
    'The worktree was kept. Review those files: add them to .gitignore, delete them, or commit them yourself; then run cleo worktree sweep-merged again.',
  );
}

/**
 * Commit and push a worktree's unsaved work to rescue/<lane>/<task>.
 *
 * @param opts - Options.
 * @returns What was found and done.
 * @throws {PublishError} E_RESCUE_UNTRACKED when the worktree holds an untracked
 *   file .gitignore does not cover; E_RESCUE_FAILED when git cannot read the
 *   worktree, the rescue commit fails, or the push fails or times out. Nothing is
 *   removed then.
 */
export function rescueUnsavedWork(opts: RescueOpts): RescueResult {
  const deps = opts.deps ?? defaultPublishDeps;
  const timeoutMs = opts.timeoutMs ?? PUBLISH_TIMEOUT_MS;
  const commitTimeoutMs = opts.commitTimeoutMs ?? rescueHookTimeoutMs();
  const cwd = opts.worktreePath;
  const quiet: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const status = deps.git(cwd, ['status', '--porcelain', '-uall'], quiet, timeoutMs);
  if (status.code !== 0) fail('git cannot read ' + cwd + ': ' + status.stderr.trim(), opts.taskId);
  const entries = status.stdout.split(/\r?\n/).filter((l) => l.length > 3);
  // Untracked (??) and index-added (A) files are new to git: never auto-pushed.
  const newFiles = entries
    .filter((l) => l.startsWith('??') || l[0] === 'A' || l[1] === 'A')
    .map((l) => l.slice(3));
  if (newFiles.length > 0) refuseNewFiles(newFiles, opts.taskId);
  const dirtyFiles = entries.map((l) => l.slice(3));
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
    // Tracked files only: git add -u never stages an untracked file.
    const add = deps.git(cwd, ['add', '-u'], quiet, timeoutMs);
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
        '-q',
        '-m',
        'rescue(' + opts.taskId + '): unsaved work kept by merge cleanup',
      ],
      quiet,
      commitTimeoutMs,
    );
    if (commit.code === null)
      fail(
        'rescue commit timed out after ' +
          Math.round(commitTimeoutMs / 1000) +
          's in ' +
          cwd +
          ' (a pre-commit hook is slow; raise CLEO_RESCUE_HOOK_TIMEOUT or fix the hook); the worktree is kept.' +
          ' The killed commit may leave .git/index.lock behind and the tracked changes staged by git add -u;' +
          ' remove a stale index.lock before committing there.',
        opts.taskId,
      );
    if (commit.code !== 0)
      fail(
        'rescue commit failed in ' +
          cwd +
          ' (a pre-commit hook may have refused it; the worktree is kept): ' +
          (commit.stderr.trim().split(/\r?\n/).slice(-3).join(' ') || 'git exited ' + commit.code),
        opts.taskId,
      );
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
  const hookNote = /pre-push: WARNING/.test(pushed.stderr)
    ? 'the project pre-push hook did not gate this rescue push (see the cleo pre-push warning)'
    : undefined;
  return {
    status: 'rescued',
    branch: target,
    committed,
    dirtyFiles,
    unpushedCommits,
    ...(hookNote ? { hookNote } : {}),
  };
}
