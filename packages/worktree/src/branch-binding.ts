/**
 * Task bindings of git branches (T14995, owner decision D11268).
 *
 * A branch is bound to its task in the repository's own git config:
 * `branch.<name>.cleoTask` (and `branch.<name>.cleoSession` for the session
 * that created it). Git moves a branch's config section with `git branch -m`,
 * so the binding follows a rename and a renamed branch is detectable (its name
 * and its binding disagree). The binding is recorded when the branch is created:
 * by {@link recordBranchBinding} from `createWorktree`/`cleo worktree adopt`,
 * and by CLEO's `post-checkout` hook for `git checkout -b task/T####-*`. The
 * `commit-msg` hook reads it to write the `Cleo-Task:` trailer, and
 * `cleo doctor bindings` checks it.
 *
 * @task T14995
 */

import { execGitSync } from '@cleocode/paths';
import { gitSilent } from './git.js';

/** Git config key (under `branch.<name>.`) holding the bound task id. */
export const BRANCH_TASK_CONFIG_KEY = 'cleoTask';

/** Git config key (under `branch.<name>.`) holding the session that created the branch. */
export const BRANCH_SESSION_CONFIG_KEY = 'cleoSession';

/** A task id as stored in a binding. */
const TASK_ID = /^T\d+$/;

/** A session id safe to store (the commit-msg hook's trailer rule). */
const SESSION_ID = /^[A-Za-z0-9._:-]+$/;

/** One branch's recorded binding. */
export interface BranchBindingConfig {
  /** The bound task, or null when none is recorded. */
  task: string | null;
  /** The session that created the branch, or null when none is recorded. */
  session: string | null;
}

/** The outcome of {@link recordBranchBinding}. */
export interface RecordBranchBindingResult {
  /** Whether this call wrote the task binding. */
  recorded: boolean;
  /** The task the branch was bound to before this call, or null. */
  previous: string | null;
}

/**
 * Bind `branch` to `taskId` in the repository's git config, unless it is
 * already bound. An existing binding to another task is kept, never
 * overwritten: `cleo doctor bindings` reports the disagreement and the owner
 * of the branch resolves it ({@link setBranchTask}). Never throws.
 *
 * @param gitRoot - Any directory of the repository.
 * @param branch - Branch name (`task/T14995`).
 * @param taskId - Task id (`T14995`).
 * @param sessionId - Session that created the branch, recorded only with a new binding.
 * @returns Whether it wrote, and the earlier binding.
 * @example
 * ```ts
 * recordBranchBinding('/repo', 'task/T1-x', 'T1'); // { recorded: true, previous: null }
 * ```
 */
export function recordBranchBinding(
  gitRoot: string,
  branch: string,
  taskId: string,
  sessionId?: string | null,
): RecordBranchBindingResult {
  if (!TASK_ID.test(taskId))
    return { recorded: false, previous: readBranchBinding(gitRoot, branch).task };
  // Conditional under git's config lock: binds only while nothing is recorded.
  const recorded = compareAndSetBranchTask(gitRoot, branch, null, taskId);
  const previous = recorded ? null : readBranchBinding(gitRoot, branch).task;
  if (recorded && sessionId && SESSION_ID.test(sessionId))
    gitSilent(['config', `branch.${branch}.${BRANCH_SESSION_CONFIG_KEY}`, sessionId], gitRoot);
  return { recorded, previous };
}

/**
 * Set (or with `null`, remove) the task binding of `branch`, replacing any
 * earlier one unconditionally. The doctor's repair and undo use
 * {@link compareAndSetBranchTask} instead, which never overwrites.
 *
 * @param gitRoot - Any directory of the repository.
 * @param branch - Branch name.
 * @param taskId - Task id, or null to remove the binding.
 * @returns Whether git accepted the change.
 * @example
 * ```ts
 * setBranchTask('/repo', 'feature-x', 'T2');
 * ```
 */
export function setBranchTask(gitRoot: string, branch: string, taskId: string | null): boolean {
  const key = `branch.${branch}.${BRANCH_TASK_CONFIG_KEY}`;
  if (taskId === null) return gitSilent(['config', '--unset-all', key], gitRoot);
  if (!TASK_ID.test(taskId)) return false;
  return gitSilent(['config', key, taskId], gitRoot);
}

/** Every value recorded for `branch.<branch>.cleoTask` (a multi-valued key lists each). */
function taskValues(gitRoot: string, branch: string): string[] {
  try {
    const out = String(
      execGitSync(['config', '--get-all', `branch.${branch}.${BRANCH_TASK_CONFIG_KEY}`], {
        cwd: gitRoot,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 30_000,
      }),
    );
    return out.split('\n').filter((v) => v !== '');
  } catch {
    return []; // exit 1: none recorded
  }
}

/**
 * Change the task binding of `branch` from `expected` to `next` only if it
 * still holds `expected` (null: no binding). Each git call is conditional and
 * runs under git's `config.lock`, so a binding written by someone else is never
 * overwritten: `expected` is removed with `git config --unset --fixed-value`
 * (which removes nothing unless the value equals it), `next` is added with
 * `--add`, and the result is read back. If anything but `next` alone is
 * recorded, the line this call added is withdrawn again (`--unset
 * --fixed-value`) and the call reports failure. (A one-call `--replace-all
 * --fixed-value` is no compare-and-set: git appends when the value matches
 * nothing.)
 *
 * @param gitRoot - Any directory of the repository.
 * @param branch - Branch name.
 * @param expected - The binding the change was planned against, or null for none.
 * @param next - The binding to write, or null to remove it.
 * @returns True when the binding was `expected` and is now `next`.
 * @example
 * ```ts
 * compareAndSetBranchTask('/repo', 'fix-login', null, 'T5'); // false if someone bound it first
 * ```
 */
export function compareAndSetBranchTask(
  gitRoot: string,
  branch: string,
  expected: string | null,
  next: string | null,
): boolean {
  if (expected !== null && !TASK_ID.test(expected)) return false;
  if (next !== null && !TASK_ID.test(next)) return false;
  const key = `branch.${branch}.${BRANCH_TASK_CONFIG_KEY}`;
  const holds = (value: string | null): boolean => {
    const values = taskValues(gitRoot, branch);
    return value === null ? values.length === 0 : values.length === 1 && values[0] === value;
  };
  if (expected === next) return holds(next);
  if (
    expected !== null &&
    !gitSilent(['config', '--unset', '--fixed-value', key, expected], gitRoot)
  )
    return false; // the binding is not `expected` (or is several values)
  if (next === null) return holds(null);
  if (!gitSilent(['config', '--add', key, next], gitRoot)) return false;
  if (holds(next)) return true;
  // Another binding was there (or landed between the two locked calls): withdraw ours.
  gitSilent(['config', '--unset', '--fixed-value', key, next], gitRoot);
  return false;
}

/**
 * The recorded binding of one branch.
 *
 * @param gitRoot - Any directory of the repository.
 * @param branch - Branch name.
 * @returns Its binding; nulls when none is recorded.
 * @example
 * ```ts
 * readBranchBinding('/repo', 'task/T1-x'); // { task: 'T1', session: null }
 * ```
 */
export function readBranchBinding(gitRoot: string, branch: string): BranchBindingConfig {
  return readBranchBindings(gitRoot).get(branch) ?? { task: null, session: null };
}

/**
 * Every recorded branch binding of the repository, by branch name.
 *
 * @param gitRoot - Any directory of the repository.
 * @returns Bindings by branch; empty when git has none or cannot answer.
 * @example
 * ```ts
 * readBranchBindings('/repo').get('task/T1-x')?.task; // 'T1'
 * ```
 */
export function readBranchBindings(gitRoot: string): Map<string, BranchBindingConfig> {
  const bindings = new Map<string, BranchBindingConfig>();
  let out = '';
  try {
    out = String(
      execGitSync(['config', '--null', '--get-regexp', '^branch\\..*\\.cleo(task|session)$'], {
        cwd: gitRoot,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 30_000,
      }),
    );
  } catch {
    return bindings; // exit 1: no binding recorded
  }
  // --null: "<key>\n<value>\0" per entry; the variable name is lowercased by git.
  for (const record of out.split('\0')) {
    const newline = record.indexOf('\n');
    if (newline < 0) continue;
    const key = record.slice(0, newline);
    const value = record.slice(newline + 1).trim();
    const dot = key.lastIndexOf('.');
    const branch = key.slice('branch.'.length, dot);
    const field = key.slice(dot + 1).toLowerCase();
    const entry = bindings.get(branch) ?? { task: null, session: null };
    if (field === BRANCH_TASK_CONFIG_KEY.toLowerCase() && TASK_ID.test(value)) entry.task = value;
    if (field === BRANCH_SESSION_CONFIG_KEY.toLowerCase() && SESSION_ID.test(value))
      entry.session = value;
    bindings.set(branch, entry);
  }
  return bindings;
}
