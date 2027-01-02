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

/** Git config key (under `branch.<name>.`) the post-checkout hook records the creating agent's name in (T16296). */
export const BRANCH_AGENT_CONFIG_KEY = 'cleoAgent';

/** Git config key (under `branch.<name>.`) for the creating harness conversation, `<harness>:<id>` (T16296). */
export const BRANCH_CONVERSATION_CONFIG_KEY = 'cleoConversation';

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
  /** The agent that created the branch, when recorded (T16296). */
  agent?: string;
  /** The harness conversation that created the branch, `<harness>:<id>`, when recorded (T16296). */
  conversation?: string;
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

/** Block this thread for `ms` (a retry backoff in synchronous git code). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether `values` is one or more lines, every one `value`. */
function allEqual(values: readonly string[], value: string): boolean {
  return values.length > 0 && values.every((v) => v === value);
}

/**
 * Change the task binding of `branch` from `expected` to `next` only if it
 * still holds `expected` (null: no binding). Each git call is conditional and
 * runs under git's `config.lock`, so a binding written by someone else is never
 * overwritten:
 *
 * - Already `next` (say `post-checkout` bound it before `createWorktree`
 *   records it): success with no write; duplicate `next` lines left by
 *   earlier versions are collapsed into one (`--replace-all --fixed-value`).
 * - Otherwise `expected` is removed with `--unset-all --fixed-value` (which
 *   removes nothing unless the value equals it), `next` is added with
 *   `--add`, and the result is read back. A lost race withdraws exactly the
 *   one line this call added; another writer's value is kept.
 * - If `--add` fails after the removal (a held `config.lock`: the race
 *   itself), `expected` is restored, retrying while the lock is held, unless
 *   another writer recorded a binding in the meantime.
 *
 * (A one-call `--replace-all --fixed-value` is no compare-and-set: git
 * appends when the value matches nothing.)
 *
 * @param gitRoot - Any directory of the repository.
 * @param branch - Branch name.
 * @param expected - The binding the change was planned against, or null for none.
 * @param next - The binding to write, or null to remove it.
 * @returns True when the binding is now `next` alone (written, or already so).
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
  const collapse = (value: string): boolean =>
    gitSilent(['config', '--replace-all', '--fixed-value', key, value, value], gitRoot);
  const holds = (value: string | null): boolean => {
    const values = taskValues(gitRoot, branch);
    return value === null ? values.length === 0 : values.length === 1 && values[0] === value;
  };
  const current = taskValues(gitRoot, branch);
  if (next === null ? current.length === 0 : allEqual(current, next)) {
    if (next !== null && current.length > 1) collapse(next);
    return holds(next);
  }
  if (expected === null ? current.length > 0 : !allEqual(current, expected)) return false;
  if (
    expected !== null &&
    !gitSilent(['config', '--unset-all', '--fixed-value', key, expected], gitRoot)
  )
    return false; // changed since it was read
  if (next === null) return holds(null);
  if (!gitSilent(['config', '--add', key, next], gitRoot)) {
    if (expected !== null) restoreBinding(gitRoot, key, branch, expected);
    return false;
  }
  const after = taskValues(gitRoot, branch);
  if (allEqual(after, next)) {
    if (after.length > 1) collapse(next); // another writer bound the same task
    return holds(next);
  }
  // Another binding landed between the locked calls: withdraw exactly our line.
  if (after.filter((v) => v === next).length === 1)
    gitSilent(['config', '--unset', '--fixed-value', key, next], gitRoot);
  else collapse(next); // ours plus another writer's identical line: keep one
  return false;
}

/** Put `value` back after a failed write removed it, unless another binding was written since. */
function restoreBinding(gitRoot: string, key: string, branch: string, value: string): void {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (taskValues(gitRoot, branch).length > 0) return;
    if (gitSilent(['config', '--add', key, value], gitRoot)) return;
    pause(100); // config.lock is held; git config fails at once rather than waiting
  }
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
  let out = '';
  try {
    out = String(
      execGitSync(
        [
          'config',
          '--null',
          '--get-regexp',
          '^branch\\..*\\.cleo(task|session|agent|conversation)$',
        ],
        {
          cwd: gitRoot,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 30_000,
        },
      ),
    );
  } catch {
    return new Map(); // exit 1: no binding recorded
  }
  return parseBranchBindings(out);
}

/**
 * Decode branch bindings from NUL-terminated Git config records, ignoring other keys.
 *
 * @remarks
 * The inventory can request bindings and filter drivers in the same config probe.
 *
 * @param out - Output of git config --null --get-regexp.
 * @returns Validated task and session bindings by branch.
 * @example
 * ```ts
 * parseBranchBindings('branch.topic.cleotask\nT123\0').get('topic')?.task;
 * ```
 */
export function parseBranchBindings(out: string): Map<string, BranchBindingConfig> {
  const bindings = new Map<string, BranchBindingConfig>();
  // --null: "<key>\n<value>\0" per entry; the variable name is lowercased by git.
  for (const record of out.split('\0')) {
    const newline = record.indexOf('\n');
    if (newline < 0) continue;
    const key = record.slice(0, newline);
    if (!key.startsWith('branch.')) continue;
    const value = record.slice(newline + 1).trim();
    const dot = key.lastIndexOf('.');
    const branch = key.slice('branch.'.length, dot);
    const field = key.slice(dot + 1).toLowerCase();
    const entry = bindings.get(branch) ?? { task: null, session: null };
    if (field === BRANCH_TASK_CONFIG_KEY.toLowerCase() && TASK_ID.test(value)) entry.task = value;
    if (field === BRANCH_SESSION_CONFIG_KEY.toLowerCase() && SESSION_ID.test(value))
      entry.session = value;
    if (field === BRANCH_AGENT_CONFIG_KEY.toLowerCase() && value !== '') entry.agent = value;
    if (field === BRANCH_CONVERSATION_CONFIG_KEY.toLowerCase() && value !== '')
      entry.conversation = value;
    bindings.set(branch, entry);
  }
  return bindings;
}
