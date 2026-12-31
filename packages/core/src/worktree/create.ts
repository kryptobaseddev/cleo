/**
 * `cleo worktree create <task>` (T16743): the one command for a worktree made
 * by hand. It goes through the engine the spawn uses, so the worktree lies at
 * the one known place and is recorded with its task, maker, purpose and state;
 * a plain `git worktree add` puts it anywhere and records at best its caller.
 *
 * @task T16743
 */

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CreateTaskWorktreeOpts,
  CreateTaskWorktreeResult,
  EngineResult,
} from '@cleocode/contracts';
import { BRANCH_LOCK_ERROR_CODES } from '@cleocode/contracts/branch-lock.js';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { clearQueryCache, computeProjectHash } from '@cleocode/paths';
import {
  addWorktreeToSentinelIndex,
  appendWorktreeAuditLog,
  createWorktree,
  E_WORKTREE_HALF_MADE,
  finishHalfMadeWorktree,
  getGitRoot,
  gitSync,
  halfMadeError,
  type LocatedWorktree,
  listRegisteredWorktrees,
  readRecordedWorktreeBase,
  readWorktreeTaskLock,
  workerInstallCommand,
} from '@cleocode/worktree';
import { resolveBaseRef } from '../git/base-ref.js';
import { resolveSpawnLockHolder } from '../spawn/worktree-lock-holder.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { fetchOriginDefault } from '../tasks/change-set.js';
import { taskIdFromBranch, taskIdFromWorktreeDir } from './sentinel-index.js';

type Base = NonNullable<CreateTaskWorktreeResult['base']>;

/** Trimmed stdout of a git command, or `null` when it fails. */
function ask(root: string, ...args: string[]): string | null {
  try {
    return gitSync(args, root);
  } catch {
    return null;
  }
}

/** The commit a ref names, with its date; `null` when it names none. */
function baseOf(root: string, ref: string, fetched: boolean): Base | null {
  if (ref.startsWith('-')) return null;
  const [commit, committedAt] = (
    ask(root, 'show', '-s', '--format=%H %cI', `${ref}^{commit}`) ?? ''
  ).split(' ');
  return commit && committedAt ? { ref, commit, committedAt, fetched } : null;
}

/**
 * Where a worktree starts when nobody names a base: the default branch of the
 * remote, fetched now. HEAD of the main checkout may be any branch and weeks
 * old. Without a remote or an answer it is what this computer has, and `note`
 * says which commit that is and how old.
 */
function defaultBase(root: string): { base: Base; note?: string } | null {
  const remote = ask(root, 'remote', 'get-url', 'origin') !== null;
  const fetched = remote && fetchOriginDefault(root);
  clearQueryCache();
  const ref = resolveBaseRef(root);
  const base = ref === null ? null : baseOf(root, ref, fetched);
  if (base === null) return null;
  if (fetched) return { base };
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(base.committedAt)) / 86_400_000));
  return {
    base,
    note:
      `The default branch was not fetched (${remote ? 'the remote did not answer' : 'there is no remote'}); ` +
      `the worktree starts from ${base.ref} at ${base.commit.slice(0, 10)}, ${days} day${days === 1 ? '' : 's'} old.`,
  };
}

/** What a branch left from before holds, against where a new worktree would start. */
function leftBranchNote(root: string, kept: Base): string {
  const found = defaultBase(root);
  const start = found?.base;
  const count = (range: string): string | null => ask(root, 'rev-list', '--count', range);
  const own = start ? count(`${start.commit}..${kept.commit}`) : null;
  const behind = start ? count(`${kept.commit}..${start.commit}`) : null;
  return (
    `The branch ${kept.ref} was there before, at ${kept.commit.slice(0, 10)}` +
    (start && own !== null && behind !== null
      ? `: ${own} commit(s) of its own, ${behind} behind ${start.ref}` +
        (start.fetched ? '' : ' (not fetched now, so this may be out of date)')
      : '') +
    '. The worktree shows it as it is; nothing was rebased or dropped.'
  );
}

/** The answer for a task that has a worktree already. Changes nothing. */
function existingWorktree(
  opts: CreateTaskWorktreeOpts,
  root: string,
  existing: LocatedWorktree,
): EngineResult<CreateTaskWorktreeResult> {
  const { projectRoot, taskId, baseRef } = opts;
  let note: string | undefined;
  if (baseRef !== undefined) {
    const asked = baseOf(root, baseRef, false);
    if (asked === null) return invalidBase(baseRef);
    const recorded = readRecordedWorktreeBase(projectRoot, taskId, existing.path);
    const same =
      recorded !== null
        ? recorded === asked.commit
        : ask(existing.path, 'merge-base', '--is-ancestor', asked.commit, 'HEAD') !== null;
    if (!same)
      note =
        `This worktree has another base${recorded === null ? '' : ` (${recorded.slice(0, 10)})`} ` +
        `than the one asked for, ${baseRef} (${asked.commit.slice(0, 10)}). Nothing was changed.`;
  }
  const lock = readWorktreeTaskLock(computeProjectHash(projectRoot), taskId);
  return engineSuccess({
    taskId,
    path: existing.path,
    branch: existing.branch,
    created: false,
    ...(lock ? { holder: { agentId: lock.agentId, sessionId: lock.sessionId } } : {}),
    ...(note !== undefined ? { note } : {}),
  });
}

function invalidBase(ref: string): EngineResult<CreateTaskWorktreeResult> {
  // @sync-invariant none:input-shape the ref names no commit; nothing is written
  return engineError(
    BRANCH_LOCK_ERROR_CODES.E_WORKTREE_BASE_INVALID,
    `Base "${ref}" names no commit in this repository. Nothing was created.`,
    { fix: 'git fetch origin' },
  );
}

/** A half-made worktree as an error of this operation. */
function halfMade(error: unknown): EngineResult<CreateTaskWorktreeResult> {
  const { fix, alternatives } = error as {
    fix?: string;
    alternatives?: Array<{ action: string; command: string }>;
  };
  // @sync-invariant none:local-only a worktree on this computer is incomplete; no synced row is written
  return engineError(E_WORKTREE_HALF_MADE, error instanceof Error ? error.message : String(error), {
    ...(fix ? { fix } : {}),
    ...(alternatives ? { alternatives } : {}),
  });
}

/** Record a finished worktree like a created one; its creation was cut off before that. */
function recordFinished(
  opts: CreateTaskWorktreeOpts,
  root: string,
  { path, branch }: LocatedWorktree,
  gone: readonly string[],
): CreateTaskWorktreeResult {
  const { projectRoot, taskId, purpose } = opts;
  const info = join('.cleo', 'project-info.json');
  if (existsSync(join(projectRoot, info)) && !existsSync(join(path, info))) {
    mkdirSync(join(path, '.cleo'), { recursive: true });
    copyFileSync(join(projectRoot, info), join(path, info));
  }
  const base = baseOf(path, 'HEAD', false);
  appendWorktreeAuditLog(projectRoot, {
    action: 'create',
    xdgPath: path,
    taskId,
    ...(branch !== null ? { branch } : {}),
    reason: 'finished',
    ...(purpose !== undefined ? { purpose } : {}),
    ...(base ? { baseSha: base.commit } : {}),
    success: true,
  });
  if (branch !== null)
    addWorktreeToSentinelIndex(root, taskId, { path, branch, createdAt: new Date().toISOString() });
  return {
    taskId,
    path,
    branch,
    created: true,
    ...(base ? { base } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
    note:
      'The worktree is complete now. Files named in .worktreeinclude were not copied.' +
      (gone.length > 0
        ? ` Deleted before and written again: ${gone.slice(0, 10).join(', ')}${gone.length > 10 ? ', …' : ''}.`
        : ''),
    ...(existsSync(join(path, 'pnpm-lock.yaml'))
      ? { installCommand: workerInstallCommand(path) }
      : {}),
  };
}

/**
 * Create the worktree and branch of a task, or name the one it has already.
 *
 * Dependencies are not installed: the result names the command. The worktree
 * gets no git lock, so it goes with its merged task like any finished one.
 *
 * @param opts - Project root, task, and optionally the base, the purpose and `finish`.
 * @returns Path, branch and start, and whether this call created them; an error for an
 *   unknown task, a base that names no commit, or a half-made worktree.
 * @example
 * ```ts
 * const r = await createTaskWorktree({ projectRoot, taskId: 'T16743', purpose: 'fix' });
 * if (r.success) console.log(r.data.path, r.data.created);
 * ```
 * @task T16743
 */
export async function createTaskWorktree(
  opts: CreateTaskWorktreeOpts,
): Promise<EngineResult<CreateTaskWorktreeResult>> {
  const { projectRoot, taskId } = opts;
  if (!(await (await getTaskAccessor(projectRoot)).taskExists(taskId)))
    // @sync-invariant none:input-shape no such task; nothing is written
    return engineError('E_NOT_FOUND', `No task ${taskId} in this project; nothing was created.`, {
      fix: `cleo find "${taskId}" --all`,
    });

  const root = getGitRoot(projectRoot);
  // Git's first entry is the primary checkout, which is nobody's task worktree.
  const existing = listRegisteredWorktrees(projectRoot)
    .slice(1)
    .find(
      (wt) =>
        (wt.halfMade || existsSync(wt.path)) &&
        ((wt.branch === null ? null : taskIdFromBranch(wt.branch)) ??
          taskIdFromWorktreeDir(wt.path)) === taskId,
    );
  if (existing?.halfMade) {
    let gone: string[];
    try {
      // @sync-invariant none:local-only a worktree on this computer is incomplete; no synced row is written
      if (!opts.finish) throw halfMadeError(existing.path, taskId);
      gone = finishHalfMadeWorktree(root, existing.path, taskId);
    } catch (error) {
      return halfMade(error);
    }
    return engineSuccess(recordFinished(opts, root, existing, gone));
  }
  if (existing !== undefined) return existingWorktree(opts, root, existing);

  // A branch from before is attached as it is: its commits may be somebody's work.
  const kept = opts.baseRef === undefined ? baseOf(root, `task/${taskId}`, false) : null;
  const start =
    kept !== null
      ? { base: kept, note: leftBranchNote(root, kept) }
      : opts.baseRef !== undefined
        ? { base: baseOf(root, opts.baseRef, false) }
        : defaultBase(root);
  if (!start?.base) return invalidBase(opts.baseRef ?? 'the default branch');

  const made = await createWorktree(projectRoot, {
    taskId,
    holder: resolveSpawnLockHolder({
      sessionId: process.env['CLEO_SESSION_ID'] ?? null,
      agentId: process.env['CLEO_AGENT_ID'] ?? null,
    }),
    lockWorktree: false,
    skipInstall: true,
    ...(kept === null ? { baseRef: start.base.commit } : { attachBranch: true }),
    ...(opts.purpose !== undefined ? { purpose: opts.purpose } : {}),
  });
  return engineSuccess({
    taskId,
    path: made.path,
    branch: made.branch,
    created: true,
    base: start.base,
    ...(made.reused ? { branchReused: true as const } : {}),
    ...('note' in start && start.note !== undefined ? { note: start.note } : {}),
    ...(opts.purpose !== undefined ? { purpose: opts.purpose } : {}),
    ...(made.install?.command ? { installCommand: made.install.command } : {}),
  });
}
