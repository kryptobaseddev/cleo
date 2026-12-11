/**
 * Fixture twin of the store's `queryTasks` filters for tests whose accessor
 * mock serves a fixed task list (T14682): the reads the briefing and handoff
 * now narrow in SQL are narrowed the same way here.
 *
 * @task T14682
 */

import type { TaskQueryFilters } from '@cleocode/contracts';

/** The task fields the filters read. */
interface FixtureTask {
  id: string;
  status?: string;
  parentId?: string | null;
}

/**
 * Apply `status`, `excludeStatus` (archived left out unless asked for), `ids`,
 * `descendantOf` (through non-archived tasks) and `limit` to a fixture list,
 * keeping its order.
 *
 * @param tasks - The fixture tasks.
 * @param filters - The `queryTasks` filters the code under test passed.
 * @returns The rows the store would return, and their count before `limit`.
 */
export function queryTasksFromFixture<T extends FixtureTask>(
  tasks: readonly T[],
  filters: TaskQueryFilters = {},
): { tasks: T[]; total: number } {
  const statuses = filters.status === undefined ? undefined : [filters.status].flat();
  const excluded = filters.excludeStatus === undefined ? undefined : [filters.excludeStatus].flat();
  let rows = tasks.filter((task) => {
    const status = task.status ?? 'pending';
    if (statuses) return statuses.includes(status as never);
    if (excluded) return !excluded.includes(status as never);
    return status !== 'archived';
  });
  if (filters.ids !== undefined) {
    const ids = new Set(filters.ids);
    rows = rows.filter((task) => ids.has(task.id));
  }
  if (filters.descendantOf !== undefined) {
    const live = tasks.filter((task) => task.status !== 'archived');
    const reached = new Set<string>();
    const visit = (parentId: string): void => {
      for (const task of live) {
        if (task.parentId !== parentId || reached.has(task.id)) continue;
        reached.add(task.id);
        visit(task.id);
      }
    };
    visit(filters.descendantOf);
    rows = rows.filter((task) => reached.has(task.id));
  }
  const total = rows.length;
  return { tasks: filters.limit === undefined ? rows : rows.slice(0, filters.limit), total };
}
