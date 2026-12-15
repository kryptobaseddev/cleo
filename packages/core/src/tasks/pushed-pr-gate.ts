/**
 * Pushed-and-PR gate (T14875): `cleo done` / `cleo complete` refuse a task whose
 * code exists only on this machine.
 *
 * On 2026-12-10 workers marked tasks done with commits that were never pushed,
 * and the work was lost. A task with code (a branch named for the task, with
 * commits beyond the remote default branch) can be closed only when:
 *
 * 1. every commit of that branch is on a remote (AC1), and
 * 2. the branch has an open or merged PR (AC2).
 *
 * Work whose changes already sit on the remote default branch (merged, or
 * squash-merged and the branch deleted) passes without a PR lookup. A task with
 * no branch and no worktree (docs, research, decisions), a project without an
 * `origin` remote, and a directory outside git are not judged at all.
 *
 * The commit check reads local refs only (offline-safe; it never fetches). The
 * PR lookup asks `gh`; when gh is missing, unauthenticated or offline the
 * result is `unknown` with the reason, which refuses like a failure: an
 * unproven PR is never a pass.
 *
 * `cleo done --from-merge` closes through the merge sweep (`taskComplete`), not
 * through {@link requirePushedWithPr}, so merge-backed closure is unaffected.
 *
 * @task T14875
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { shellQuote } from '../lib/shell-quote.js';
import { defaultPublishDeps, type PublishDeps, redactSecrets } from '../worktree/publish.js';

/** Timeout for each git and gh call the gate makes, milliseconds. */
export const PUSHED_PR_GATE_TIMEOUT_MS = 20_000;

/** The gate's verdict on one task. */
export type PushedPrStatus = 'not-applicable' | 'pass' | 'unpushed' | 'no-pr' | 'unknown';

/** What {@link assessPushedPr} found. */
export interface PushedPrAssessment {
  /** The verdict. Only `not-applicable` and `pass` allow completion. */
  status: PushedPrStatus;
  /** Why, in one sentence. */
  reason: string;
  /** The task branch judged, when one was found. */
  branch?: string;
  /** Where the branch is checked out (its worktree), else the repository root. */
  cwd?: string;
  /** Commits of the branch on no remote (status `unpushed`). */
  unpushed?: number;
  /** The open or merged PR that holds the branch (status `pass`). */
  pr?: { number: number; state: string; url: string };
}

/** Options for {@link assessPushedPr}. */
export interface PushedPrGateOpts {
  /** git and gh seams (tests); defaults to the real processes publish uses. */
  deps?: Pick<PublishDeps, 'git' | 'gh' | 'ghPath'>;
  /** Timeout per git and gh call. */
  timeoutMs?: number;
}

/** Branches that are never a task branch. */
const SHARED_BRANCHES = new Set(['main', 'master', 'develop', 'development', 'HEAD']);

/** Env for read-only git calls: no prompt, no optional locks. */
const QUIET: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

/** True when `branch` is named for `taskId` (`task/T1`, `fix/T1-slug`, `T1`), never `T12` for `T1`. */
function namedFor(branch: string, taskId: string): boolean {
  const id = taskId.toLowerCase();
  return branch
    .toLowerCase()
    .split('/')
    .some((seg) => seg === id || seg.startsWith(id + '-') || seg.startsWith(id + '_'));
}

/**
 * Judge whether a task's code is pushed and held by a PR.
 *
 * @param projectRoot - The project (any directory inside its git checkout).
 * @param taskId - The task being closed.
 * @param opts - Seams and timeout.
 * @returns The verdict, the branch judged and the reason.
 * @example
 * ~~~ts
 * assessPushedPr('/repo', 'T42').status; // 'not-applicable' for a docs task with no branch
 * ~~~
 */
export function assessPushedPr(
  projectRoot: string,
  taskId: string,
  opts: PushedPrGateOpts = {},
): PushedPrAssessment {
  const deps = opts.deps ?? defaultPublishDeps;
  const timeoutMs = opts.timeoutMs ?? PUSHED_PR_GATE_TIMEOUT_MS;
  const git = (cwd: string, args: string[]): string | null => {
    const out = deps.git(cwd, args, QUIET, timeoutMs);
    return out.code === 0 ? out.stdout.trim() : null;
  };

  const root = git(projectRoot, ['rev-parse', '--show-toplevel']);
  if (root === null) return { status: 'not-applicable', reason: 'not inside a git checkout' };
  if (git(root, ['remote', 'get-url', 'origin']) === null)
    return { status: 'not-applicable', reason: 'no origin remote to push to' };

  const branches = (git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']) ?? '')
    .split('\n')
    .map((b) => b.trim())
    .filter((b) => b.length > 0 && !SHARED_BRANCHES.has(b) && namedFor(b, taskId));
  if (branches.length === 0)
    return { status: 'not-applicable', reason: `no branch named for ${taskId}` };
  // The CLEO convention first, then the rest in ref order.
  const canonical = branches.find((b) =>
    b.toLowerCase().startsWith(`task/${taskId.toLowerCase()}`),
  );
  const branch = canonical ?? branches[0]!;

  // Where the branch is checked out: the push command runs there.
  let cwd = root;
  // Read-only: any checkout of the branch, including worktrees CLEO did not create
  // (listWorktrees sees only CLEO-managed ones).
  const listed = git(root, ['worktree', 'list', '--porcelain']) ?? ''; // raw-git-worktree-ok: read-only lookup of where the task branch is checked out, CLEO-managed or not
  let path: string | null = null;
  for (const line of listed.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && path !== null) cwd = path;
  }

  const remoteDefault = defaultRemoteBranch(git, root);
  const ref = `refs/heads/${branch}`;
  const ahead = git(root, [
    'rev-list',
    '--count',
    ref,
    '--not',
    ...(remoteDefault ? [remoteDefault] : ['--remotes']),
  ]);
  if (ahead === null)
    return {
      status: 'unknown',
      branch,
      cwd,
      reason: `git could not count the commits of ${branch}`,
    };
  if (Number.parseInt(ahead, 10) === 0)
    return {
      status: 'not-applicable',
      branch,
      cwd,
      reason: `${branch} has no commits beyond ${remoteDefault ?? 'the remotes'}`,
    };

  if (remoteDefault && landedOn(git, root, ref, remoteDefault))
    return { status: 'pass', branch, cwd, reason: `${branch}'s changes are on ${remoteDefault}` };

  const unpushedOut = git(root, ['rev-list', '--count', ref, '--not', '--remotes']);
  const unpushed = unpushedOut === null ? Number.NaN : Number.parseInt(unpushedOut, 10);
  if (Number.isNaN(unpushed))
    return {
      status: 'unknown',
      branch,
      cwd,
      reason: `git could not count unpushed commits of ${branch}`,
    };
  if (unpushed > 0)
    return {
      status: 'unpushed',
      branch,
      cwd,
      unpushed,
      reason: `${branch} has ${unpushed} commit(s) on no remote`,
    };

  if (deps.ghPath() === null)
    return {
      status: 'unknown',
      branch,
      cwd,
      reason: 'gh is not installed, so no PR can be confirmed',
    };
  // The PR's head may be the upstream name (a local task/T1 pushed as fix/T1-x),
  // so look it up by the upstream branch, the local name, then the tip commit.
  const upstream = git(root, ['config', '--get', `branch.${branch}.merge`])?.replace(
    /^refs\/heads\//,
    '',
  );
  const tip = git(root, ['rev-parse', '--verify', '--quiet', ref]);
  const queries: string[][] = [...new Set([upstream, branch].filter((h): h is string => !!h))].map(
    (head) => ['--head', head],
  );
  if (tip) queries.push(['--search', tip]);
  for (const query of queries) {
    const found = findHeldPr(deps, cwd, query, timeoutMs);
    if (found.kind === 'error') return { status: 'unknown', branch, cwd, reason: found.reason };
    if (found.kind === 'held')
      return {
        status: 'pass',
        branch,
        cwd,
        reason: `${branch} is held by PR #${found.pr.number} (${found.pr.state})`,
        pr: found.pr,
      };
  }
  return { status: 'no-pr', branch, cwd, reason: `${branch} has no open or merged PR` };
}

/** One `gh pr list` lookup: the open or merged PR it finds, none, or why it failed. */
function findHeldPr(
  deps: Pick<PublishDeps, 'gh'>,
  cwd: string,
  query: string[],
  timeoutMs: number,
):
  | { kind: 'held'; pr: { number: number; state: string; url: string } }
  | { kind: 'none' }
  | { kind: 'error'; reason: string } {
  const listed = deps.gh(
    cwd,
    ['pr', 'list', ...query, '--state', 'all', '--json', 'number,state,url', '--limit', '20'],
    timeoutMs,
  );
  if (listed.code !== 0) {
    const why = redactSecrets(listed.stderr || listed.stdout)
      .split('\n')[0]
      ?.trim();
    return {
      kind: 'error',
      reason: `gh pr list failed${listed.code === null ? ' (timed out)' : ''}: ${why || 'no output'}`,
    };
  }
  let rows: { number?: number; state?: string; url?: string }[];
  try {
    rows = JSON.parse(listed.stdout || '[]') as typeof rows;
  } catch {
    return { kind: 'error', reason: 'gh pr list returned output that is not JSON' };
  }
  const held = rows.find((r) => r.state === 'OPEN' || r.state === 'MERGED');
  if (held && typeof held.number === 'number')
    return {
      kind: 'held',
      pr: { number: held.number, state: held.state ?? '', url: held.url ?? '' },
    };
  return { kind: 'none' };
}

/** origin's default branch as a remote-tracking ref (origin/HEAD, else origin/main or origin/master). */
function defaultRemoteBranch(
  git: (cwd: string, args: string[]) => string | null,
  root: string,
): string | null {
  const head = git(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (head && git(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${head}`]) !== null)
    return head;
  for (const c of ['origin/main', 'origin/master'])
    if (git(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${c}`]) !== null) return c;
  return null;
}

/** True when every file `ref` changed since it left `upstream` has the same content there (squash-merged). */
function landedOn(
  git: (cwd: string, args: string[]) => string | null,
  root: string,
  ref: string,
  upstream: string,
): boolean {
  const base = git(root, ['merge-base', upstream, ref]);
  if (!base) return false;
  const changed = git(root, ['diff', '--name-only', base, ref]);
  if (changed === null || changed === '') return false;
  return git(root, ['diff', '--quiet', upstream, ref, '--', ...changed.split('\n')]) !== null;
}

/**
 * Refuse closing a task whose code is unpushed or has no open or merged PR
 * (T14875 AC1, AC2). Unknown (gh missing, offline) refuses too, with the reason.
 *
 * @param projectRoot - The project.
 * @param taskId - The task being closed.
 * @param opts - Seams and timeout.
 * @throws {CleoError} `E_TASK_UNPUSHED`, `E_TASK_NO_PR` or `E_TASK_PR_UNKNOWN`, each with the fix.
 */
export function requirePushedWithPr(
  projectRoot: string,
  taskId: string,
  opts: PushedPrGateOpts = {},
): void {
  const found = assessPushedPr(projectRoot, taskId, opts);
  if (found.status === 'pass' || found.status === 'not-applicable') return;
  const branch = found.branch ?? `task/${taskId}`;
  const cwd = found.cwd ?? projectRoot;
  // Quoted: CLEO worktree roots sit under `Application Support` on macOS.
  const qCwd = shellQuote(cwd);
  const qBranch = shellQuote(branch);
  const push = `git -C ${qCwd} push -u origin ${qBranch}`;
  const publish = `cleo worktree publish ${taskId} --path ${qCwd}`;
  const prCreate = `gh pr create --head ${qBranch} --fill`;
  const details = {
    field: 'branch',
    taskId,
    branch,
    worktree: cwd,
    status: found.status,
    reason: found.reason,
  };
  if (found.status === 'unpushed')
    // @sync-invariant none:local-only git and gh reads before the close; no task-store write
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Refusing to close ${taskId}: ${found.reason}; local-only work is lost when the machine or worktree goes.`,
      {
        codeName: 'E_TASK_UNPUSHED',
        fix: `Push it: ${push} (or, on a task/T#### branch, ${publish}), open its PR with ${prCreate}, then re-run the close.`,
        details,
      },
    );
  if (found.status === 'no-pr')
    // @sync-invariant none:local-only git and gh reads before the close; no task-store write
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Refusing to close ${taskId}: ${found.reason}; code is closed through a PR.`,
      {
        codeName: 'E_TASK_NO_PR',
        fix: `Open its PR: ${prCreate} (run in ${qCwd}), or ${publish}; then re-run the close.`,
        details,
      },
    );
  // @sync-invariant none:local-only git and gh reads before the close; no task-store write
  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    `Refusing to close ${taskId}: cannot confirm ${branch} is held by an open or merged PR (${found.reason}).`,
    {
      codeName: 'E_TASK_PR_UNKNOWN',
      fix: `Check gh (gh auth status) and the network, then re-run the close; if no PR exists, open one: ${prCreate} (run in ${qCwd}).`,
      details,
    },
  );
}
