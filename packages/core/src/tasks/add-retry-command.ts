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
import { TASK_STATUSES, TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { isAllowedWorkGraphParentType } from '@cleocode/contracts/workgraph.js';
import { shellQuote } from '../lib/shell-quote.js';
import { DEFAULT_MAX_CONTENT_LENGTH } from '../security/input-sanitization.js';
import type { DataAccessor } from '../store/data-accessor.js';
import type { AddTaskOptions } from './add.js';
import { normalizeTaskId } from './id-generator.js';

export { shellQuote };

/**
 * Flag changes applied to the rebuilt command, keyed by long flag name without
 * the leading `--` (`parent`, `depends-waiver`). A string sets or replaces the
 * value, `true` adds a bare boolean flag, `null` drops the flag.
 */
export type AddRetryFlags = Readonly<Record<string, string | true | null>>;

/**
 * The options a retry command is rebuilt from: {@link AddTaskOptions} with the
 * enum flags widened to `string`, so a refusal raised before the options were
 * validated (the dispatch sanitizer, T14867) rebuilds the caller's own values.
 */
export type AddRetrySource = Omit<
  AddTaskOptions,
  'type' | 'priority' | 'status' | 'size' | 'kind' | 'scope' | 'severity'
> & {
  type?: string;
  priority?: string;
  status?: string;
  size?: string;
  kind?: string;
  scope?: string;
  severity?: string;
  /**
   * `--relates` as the CLI forwards it (T14867): not an {@link AddTaskOptions}
   * field, but carried in the dispatched params, so a retry keeps it.
   */
  relates?: ReadonlyArray<{ taskId: string; type?: string }>;
};

/**
 * The flags of an add, in the order `cleo add --help` documents them.
 *
 * @param options - The parsed add options.
 * @returns Ordered `[flag, value]` pairs; `true` is a bare boolean flag.
 */
function flagsFromOptions(options: AddRetrySource): Array<[string, string | true]> {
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
  push(
    'relates',
    options.relates
      ?.map((r) => (r.type && r.type !== 'related' ? `${r.taskId}:${r.type}` : r.taskId))
      .join(','),
  );
  if (options.addPhase) flags.push(['add-phase', true]);
  if (options.forceDuplicate) flags.push(['force-duplicate', true]);
  if (options.autoDecompose) flags.push(['auto-decompose', true]);
  // T14867: a refused dry run must retry as a dry run, never write a real task.
  if (options.dryRun) flags.push(['dry-run', true]);
  return flags;
}

/**
 * The caller's `cleo add`, refiled as a sibling of the leaf it tried to file
 * under (T12756 · T14867): under the leaf's own container (no parent when the
 * leaf has none), related to the leaf on top of the caller's own `--relates`,
 * a `subtask` filed as a `task`, and without `--auto-decompose`, which would
 * move the leaf's acceptance criteria instead.
 *
 * @param options - The parsed add options of the refused call.
 * @param leafId - The leaf task the caller tried to file under.
 * @param containerId - The leaf's own parent, or `null` when it has none.
 * @returns A runnable `cleo add …` command line.
 */
export function buildSiblingAddCommand(
  options: AddRetrySource,
  leafId: string,
  containerId: string | null,
): string {
  return buildAddRetryCommand(
    {
      ...options,
      parentSource: 'explicit',
      relates: [...(options.relates ?? []).filter((r) => r.taskId !== leafId), { taskId: leafId }],
    },
    {
      parent: containerId,
      'auto-decompose': null,
      ...(options.type === 'subtask' ? { type: 'task' } : {}),
    },
  );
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
export function buildAddRetryCommand(options: AddRetrySource, changes: AddRetryFlags = {}): string {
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

/**
 * The closest candidate to `value` by edit distance, or the first candidate
 * when nothing is close (T14867 AC3): an invalid enum value's retry names a
 * real value, so the fix is runnable as printed.
 */
export function closestValue(value: string, candidates: readonly string[]): string {
  const v = value.toLowerCase().trim();
  const distance = (a: string, b: string): number => {
    const row = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0]!;
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = row[j]!;
        row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return row[b.length]!;
  };
  let best = candidates[0] ?? '';
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const d = v.startsWith(c) || c.startsWith(v) ? 0 : distance(v, c);
    if (d < bestScore) {
      best = c;
      bestScore = d;
    }
  }
  return best;
}

/**
 * The fix for a refused task id (`--parent`, `--depends`; T14867 AC3): the
 * canonical `T###` form when the value is one written loosely (`123`, `t123`),
 * otherwise `null` and the caller looks the task up with
 * {@link idLookupCommand}.
 *
 * @param value - The id as the caller wrote it.
 * @returns The canonical id, or `null` when the value is not an id.
 */
export function canonicalTaskId(value: string): string | null {
  const id = normalizeTaskId(value);
  return id !== null && /^T\d{3,6}$/.test(id) ? id : null;
}

/**
 * `cleo find <value>`, shell-quoted: the exact command that locates the task a
 * malformed or unknown id meant (T14867 AC3).
 *
 * @param value - The id or text as the caller wrote it.
 * @returns A runnable `cleo find` command.
 */
export function idLookupCommand(value: string): string {
  return `cleo find ${shellQuote(value.trim())}`;
}

/**
 * The changes that repair the caller's `--depends` list, or a lookup command
 * when an entry is not an id at all (T14867 AC3).
 *
 * @param depends - The dependency ids as given.
 * @returns `{ changes }` to rebuild the add with, or `{ lookup }` to run first.
 */
export function repairDepends(
  depends: readonly string[],
): { changes: AddRetryFlags } | { lookup: string } {
  const fixed: string[] = [];
  for (const dep of depends) {
    const id = canonicalTaskId(dep);
    if (id === null) return { lookup: idLookupCommand(dep) };
    fixed.push(id);
  }
  return { changes: { depends: fixed.join(',') } };
}

/**
 * A runnable retry of the caller's `cleo add` for a refusal raised by the
 * dispatch sanitizer, before `addTask` runs (T14867 AC3): an invalid
 * `status`/`priority` retries with the closest valid value, over-long text
 * (title 200 characters, description and notes 64 KiB) is shortened to its
 * limit, a loosely written `--parent`/`--depends` id is canonicalised, and an
 * id that is not one at all is looked up with `cleo find`. Returns
 * `undefined` for any other refusal, which keeps its existing envelope.
 *
 * @param params - The `tasks.add` params as dispatched.
 * @param field - The refused field (`SecurityError.field`).
 * @param code - The refusal's `SecurityError.code`.
 */
export function buildSanitizerAddRetry(
  params: Record<string, unknown>,
  field: string | undefined,
  code: string | undefined,
): string | undefined {
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const list = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : str(v)?.split('|');
  const options: AddRetrySource = {
    title: str(params['title']) ?? '',
    type: str(params['type']),
    parentId: str(params['parent']),
    parentSource: params['parentSource'] === 'session-inference' ? 'session-inference' : undefined,
    priority: str(params['priority']),
    status: str(params['status']),
    size: str(params['size']),
    phase: str(params['phase']),
    description: str(params['description']),
    acceptance: list(params['acceptance']),
    depends: list(params['depends']),
    dependsWaiver: str(params['dependsWaiver']),
    labels: list(params['labels']),
    kind: str(params['kind']),
    scope: str(params['scope']),
    severity: str(params['severity']),
    notes: str(params['notes']),
    files: list(params['files']),
    position: typeof params['position'] === 'number' ? params['position'] : undefined,
    addPhase: params['addPhase'] === true,
    forceDuplicate: params['forceDuplicate'] === true,
    autoDecompose: params['autoDecompose'] === true,
    dryRun: params['dryRun'] === true,
    relates: Array.isArray(params['relates'])
      ? params['relates'].flatMap((r: unknown) =>
          typeof r === 'object' && r !== null && 'taskId' in r && typeof r.taskId === 'string'
            ? [
                {
                  taskId: r.taskId,
                  type: 'type' in r && typeof r.type === 'string' ? r.type : undefined,
                },
              ]
            : [],
        )
      : undefined,
  };
  if (field === 'status') {
    return buildAddRetryCommand(options, {
      status: closestValue(options.status ?? '', TASK_STATUSES),
    });
  }
  if (field === 'priority') {
    return buildAddRetryCommand(options, {
      priority: closestValue(options.priority ?? '', ['critical', 'high', 'medium', 'low']),
    });
  }
  if (field === 'taskId' && code === 'E_INVALID_TASK_ID') {
    // The sanitizer checks --parent and every --depends entry as a task id.
    const parent = options.parentId;
    if (parent !== undefined && parent !== null && canonicalTaskId(parent) === null) {
      return idLookupCommand(parent);
    }
    const repaired = repairDepends(options.depends ?? []);
    return 'lookup' in repaired ? repaired.lookup : buildAddRetryCommand(options, repaired.changes);
  }
  if (field === 'content' && code === 'E_CONTENT_TOO_LARGE') {
    // Title, description and notes share this refusal; shorten each one that
    // is over its limit (title 200 characters, text 64 KiB).
    const changes: Record<string, string> = {};
    if (options.title.length > 200) changes['title'] = options.title.slice(0, 200).trimEnd();
    if ((options.description?.length ?? 0) > DEFAULT_MAX_CONTENT_LENGTH) {
      changes['description'] = (options.description ?? '')
        .slice(0, DEFAULT_MAX_CONTENT_LENGTH)
        .trimEnd();
    }
    if ((options.notes?.length ?? 0) > DEFAULT_MAX_CONTENT_LENGTH) {
      changes['notes'] = (options.notes ?? '').slice(0, DEFAULT_MAX_CONTENT_LENGTH).trimEnd();
    }
    return Object.keys(changes).length > 0 ? buildAddRetryCommand(options, changes) : undefined;
  }
  return undefined;
}
