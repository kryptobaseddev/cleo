/**
 * Rebuild a refused `cleo add` as the runnable command that fixes it (T14870).
 *
 * A refusal used to say what was wrong and leave the caller to work out the
 * flag. Agents guessed and retried. Each `cleo add` refusal now carries the
 * caller's own command, rebuilt from the parsed add options and shell-quoted,
 * with only the missing flag added or changed.
 *
 * @task T14870
 */

import type { TaskType } from '@cleocode/contracts';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { isAllowedWorkGraphParentType } from '@cleocode/contracts/workgraph.js';
import { shellQuote } from '../lib/shell-quote.js';
import type { DataAccessor } from '../store/data-accessor.js';
import type { AddTaskOptions } from './add.js';

/**
 * Flag changes applied to the rebuilt command, keyed by long flag name without
 * the leading `--` (`parent`, `depends-waiver`). A string sets or replaces the
 * value, `true` adds a bare boolean flag, `null` drops the flag.
 */
export type AddRetryFlags = Readonly<Record<string, string | true | null>>;

/**
 * The flags of an add, in the order `cleo add --help` documents them.
 *
 * @param options - The parsed add options.
 * @returns Ordered `[flag, value]` pairs; `true` is a bare boolean flag.
 */
function flagsFromOptions(options: AddTaskOptions): Array<[string, string | true]> {
  const flags: Array<[string, string | true]> = [['title', options.title]];
  const push = (flag: string, value: string | undefined): void => {
    if (value !== undefined && value !== '') flags.push([flag, value]);
  };
  push('type', options.type);
  // An inherited parent was never part of the caller's command; the retry
  // re-infers it the same way.
  if (options.parentSource !== 'session-inference') push('parent', options.parentId ?? undefined);
  push('priority', options.priority);
  push('status', options.status);
  push('size', options.size);
  push('phase', options.phase);
  push('kind', options.kind);
  push('scope', options.scope);
  push('severity', options.severity);
  push('description', options.description);
  const acceptance = options.acceptance ?? [];
  if (acceptance.some((criterion) => criterion.includes('|'))) {
    // A criterion holding a pipe would split if joined; give each its own flag.
    for (const criterion of acceptance) flags.push(['acceptance', criterion]);
  } else {
    push('acceptance', acceptance.join('|'));
  }
  push('depends', options.depends?.join(','));
  push('depends-waiver', options.dependsWaiver);
  push('files', options.files?.join(','));
  push('labels', options.labels?.join(','));
  push('notes', options.notes);
  push('position', options.position === undefined ? undefined : String(options.position));
  if (options.addPhase) flags.push(['add-phase', true]);
  if (options.forceDuplicate) flags.push(['force-duplicate', true]);
  return flags;
}

/**
 * Rebuild the caller's `cleo add` from its parsed options, with flags changed.
 *
 * Every value is shell-quoted, so a title with spaces or quotes reads back
 * exactly when pasted. A changed flag keeps its place; a new one is appended.
 *
 * @param options - The parsed add options of the refused call.
 * @param changes - Flags to set, add or drop (see {@link AddRetryFlags}).
 * @returns A runnable `cleo add …` command line.
 * @example
 * ```ts
 * buildAddRetryCommand({ title: 'Fix login', priority: 'critical' }, { depends: 'T123' });
 * // cleo add --title 'Fix login' --priority critical --depends T123
 * ```
 */
export function buildAddRetryCommand(options: AddTaskOptions, changes: AddRetryFlags = {}): string {
  const flags = flagsFromOptions(options);
  const out: Array<[string, string | true]> = [];
  for (const [flag, value] of flags) {
    if (!(flag in changes)) {
      out.push([flag, value]);
      continue;
    }
    const change = changes[flag];
    // A repeated flag (acceptance) is replaced once, at its first position.
    if (change !== null && change !== undefined && !out.some(([f]) => f === flag)) {
      out.push([flag, change]);
    }
  }
  for (const [flag, change] of Object.entries(changes)) {
    if (change !== null && !flags.some(([f]) => f === flag)) out.push([flag, change]);
  }
  const words = out.map(([flag, value]) =>
    value === true ? `--${flag}` : `--${flag} ${shellQuote(value)}`,
  );
  return ['cleo add', ...words].join(' ');
}

/** A task that can legally hold the type being added. */
export interface ParentCandidate {
  /** Task id to pass to `--parent`. */
  id: string;
  /** Task title, so the caller can pick the right one. */
  title: string;
  /** Task type (the containment tier). */
  type: TaskType;
  /** Why it was offered: the session's focus, an ancestor of it, or recent work. */
  reason: 'focus' | 'focus-ancestor' | 'recent';
}

/**
 * Up to `limit` open tasks that can hold a new `childType`: the session's focus
 * task and its ancestors first, then the most recently updated tasks of an
 * accepted parent type. Best effort: a failed lookup yields no candidates,
 * never a different refusal.
 *
 * @param childType - The type of the task being added.
 * @param accessor - Task store.
 * @param cwd - Project root, for the session's focus pointer.
 * @param limit - Maximum candidates to return.
 * @returns Candidates, focus-related first, without duplicates.
 */
export async function findParentCandidates(
  childType: TaskType,
  accessor: DataAccessor,
  cwd: string | undefined,
  limit = 3,
): Promise<ParentCandidate[]> {
  const parentTypes = (['saga', 'epic', 'task'] as const).filter((t) =>
    isAllowedWorkGraphParentType(childType, t),
  );
  if (parentTypes.length === 0) return [];
  const terminal: ReadonlySet<string> = TERMINAL_TASK_STATUSES;
  const found: ParentCandidate[] = [];
  const offer = (
    task: { id: string; title: string; type?: TaskType; status: string },
    reason: ParentCandidate['reason'],
  ): void => {
    const type = task.type ?? 'task';
    if (found.length >= limit || terminal.has(task.status)) return;
    if (!isAllowedWorkGraphParentType(childType, type)) return;
    if (found.some((c) => c.id === task.id)) return;
    found.push({ id: task.id, title: task.title, type, reason });
  };

  try {
    const { currentTask } = await import('../task-work/current.js');
    const focusId = (await currentTask(cwd, accessor)).currentTask;
    if (focusId) {
      const focus = await accessor.loadSingleTask(focusId);
      if (focus) offer(focus, 'focus');
      const ancestors = await accessor.getAncestorChain(focusId);
      // Ordered root → immediate parent: offer the nearest container first.
      for (const ancestor of [...ancestors].reverse()) offer(ancestor, 'focus-ancestor');
    }
  } catch {
    // No session or focus pointer: fall through to recent work.
  }

  try {
    for (const type of parentTypes) {
      if (found.length >= limit) break;
      const { tasks } = await accessor.queryTasks({
        type,
        excludeStatus: [...TERMINAL_TASK_STATUSES],
        orderBy: 'updatedAt',
        summary: true,
        limit,
      });
      for (const task of tasks) offer(task, 'recent');
    }
  } catch {
    // A failed lookup leaves the placeholder fix; the refusal itself stands.
  }
  return found;
}
