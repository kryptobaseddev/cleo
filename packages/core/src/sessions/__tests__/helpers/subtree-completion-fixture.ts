/**
 * Fixture twin of `DataAccessor.countSubtreeCompletion` for briefing tests
 * whose accessor mock serves a fixed task list (T14453).
 *
 * @task T14453
 */

import type { DataAccessor } from '@cleocode/contracts';

/**
 * Count each root's non-archived descendants in the mock's task list, and how
 * many are done or cancelled: the store's recursive query, in memory.
 *
 * @param accessor - The mock accessor (its `queryTasks` returns the fixture).
 * @param rootIds - Epic ids to count.
 * @returns Per-root totals, every requested root included.
 */
export async function subtreeCompletionFromFixture(
  accessor: Pick<DataAccessor, 'queryTasks'>,
  rootIds: readonly string[],
): Promise<Map<string, { total: number; finished: number }>> {
  const { tasks } = await accessor.queryTasks({});
  const live = tasks.filter((task) => task.status !== 'archived');
  const counts = new Map<string, { total: number; finished: number }>();
  for (const rootId of rootIds) {
    const count = { total: 0, finished: 0 };
    const seen = new Set<string>();
    const visit = (parentId: string): void => {
      for (const task of live) {
        if (task.parentId !== parentId || seen.has(task.id)) continue;
        seen.add(task.id);
        count.total++;
        if (task.status === 'done' || task.status === 'cancelled') count.finished++;
        visit(task.id);
      }
    };
    visit(rootId);
    counts.set(rootId, count);
  }
  return counts;
}
