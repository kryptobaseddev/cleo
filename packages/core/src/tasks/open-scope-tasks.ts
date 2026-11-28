/**
 * Read the open (non-terminal) tasks of a session scope without loading every
 * task row (T14680).
 *
 * `queryTasks({})` materialises the whole task table; on a store with
 * thousands of tasks that is the largest allocation left on the session end
 * path after its write commits. Callers that only rank, or list, the work
 * still open in a scope read it through this one query instead.
 *
 * @task T14680
 */

import type { DataAccessor, SessionScope, Task } from '@cleocode/contracts';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';

/** Terminal statuses, excluded in SQL. */
const TERMINAL = [...TERMINAL_TASK_STATUSES];

/** `queryTasks`' default order: position ascending (nulls first), then createdAt ascending. */
function byPositionThenCreated(a: Task, b: Task): number {
  const pa = a.position ?? null;
  const pb = b.position ?? null;
  if (pa !== pb) {
    if (pa === null) return -1;
    if (pb === null) return 1;
    return pa - pb;
  }
  return (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
}

/**
 * Load the non-terminal tasks in a session scope.
 *
 * A global scope, or one with no root, reads every non-terminal task in SQL.
 * A rooted scope reads the root's subtree plus its `explicitTaskIds` and keeps
 * the non-terminal ones. Rows come back in `queryTasks`' default order.
 *
 * @param accessor - Task store.
 * @param scope - Session scope; undefined means global.
 * @returns Non-terminal tasks within the scope.
 * @example
 * ```ts
 * const open = await loadOpenScopeTasks(accessor, session.scope);
 * ```
 */
export async function loadOpenScopeTasks(
  accessor: Pick<DataAccessor, 'queryTasks' | 'getSubtree' | 'loadTasks'>,
  scope: Pick<SessionScope, 'type' | 'rootTaskId' | 'epicId' | 'explicitTaskIds'> | undefined,
): Promise<Task[]> {
  const rootId = scope && scope.type !== 'global' ? (scope.rootTaskId ?? scope.epicId) : undefined;
  if (!rootId) return (await accessor.queryTasks({ excludeStatus: TERMINAL })).tasks;

  const byId = new Map((await accessor.getSubtree(rootId)).map((t) => [t.id, t]));
  const extra = (scope?.explicitTaskIds ?? []).filter((id) => !byId.has(id));
  if (extra.length > 0) for (const t of await accessor.loadTasks(extra)) byId.set(t.id, t);
  return [...byId.values()]
    .filter((t) => !TERMINAL_TASK_STATUSES.has(t.status))
    .sort(byPositionThenCreated);
}
