/**
 * Which tasks the sentient loop may start, and in which order.
 *
 * @module sentient/task-picker
 * @task T946
 * @task T16849
 */

import type { Task, TaskPriority, TaskType } from '@cleocode/contracts';
import { classifyReadiness } from '../orchestration/classify-readiness.js';
import { type DataAccessor, getTaskAccessor } from '../store/data-accessor.js';
import { getReadyTasks, loadReadinessDependencyLookup } from '../tasks/dependency-check.js';

/**
 * Canonical task-id shape. Mirrors `TASK_ID_PATTERN` in `tasks/id-generator.ts`. A store can hold
 * a row with another id, such as a path; it is left out, else the loop would spin on it (T12077).
 */
const PICKABLE_TASK_ID = /^T\d{3,}$/;

/**
 * Task types the loop may execute. A saga or an epic groups work and is none: a worker for it
 * cannot succeed (T12079). Without a type a row counts as a task, as `tasks.add` infers.
 */
const EXECUTABLE_TASK_TYPES: ReadonlySet<TaskType> = new Set<TaskType>(['task', 'subtask']);

/** Start order of the priorities. */
const PRIORITY_RANK: Record<TaskPriority, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** What a task waits for that no worker can settle, or `null`. */
function waitsFor(task: Task): string | null {
  if (task.waitingOn) return `waits for: ${task.waitingOn}`;
  if (task.blockedBy?.trim()) return `is blocked: ${task.blockedBy.trim()}`;
  const { triggers } = classifyReadiness(task);
  if (triggers.includes('OWNER_DECISION_REQUIRED')) return 'waits for a decision of the owner';
  return triggers.includes('RELEASE_GATE') ? 'waits for the approval of a release' : null;
}

/**
 * Why nothing under a task may be started: it, or something above it, is closed, gone or waits
 * for somebody.
 *
 * @param accessor - The project's tasks.
 * @param id - The epic or parent task.
 * @param known - Answers of this pass, so that siblings ask once.
 * @returns The reason, or `null` when work may start there.
 */
export async function whyNothingStartsUnder(
  accessor: DataAccessor,
  id: string,
  known: Map<string, string | null> = new Map(),
): Promise<string | null> {
  const answer = known.get(id);
  if (answer !== undefined) return answer;
  known.set(id, null); // A chain that leads back to itself ends here.
  const task = (await accessor.loadTasks([id], { summary: true }))[0];
  let reason: string | null;
  if (!task) reason = `${id} does not exist`;
  else if (task.status !== 'pending' && task.status !== 'active')
    reason = `${id} is ${task.status}`;
  else {
    const waits = waitsFor(task);
    if (waits) reason = `${id} ${waits}`;
    else
      reason = task.parentId ? await whyNothingStartsUnder(accessor, task.parentId, known) : null;
  }
  known.set(id, reason);
  return reason;
}

/**
 * The tasks that can be started now, in start order: by priority, then by the number of the id. A
 * task comes after its open subtasks. Left out is what waits for somebody, and everything under a
 * parent that is closed or waits.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param within - Only tasks below this epic or saga, at any depth.
 * @returns The full task records.
 */
export async function readyTasks(projectRoot: string, within?: string): Promise<Task[]> {
  const accessor = await getTaskAccessor(projectRoot);
  // The scope belongs in the query: a cut after the newest rows once hid a whole epic.
  const { tasks: open } = await accessor.queryTasks({
    status: ['pending', 'active', 'blocked'],
    summary: true,
    ...(within ? { descendantOf: within } : {}),
  });
  const parents = new Set(open.map((task) => task.parentId));
  const candidates = open.filter(
    (task) =>
      // Never `proposed`: that is work nobody has accepted yet (T946).
      task.status === 'pending' &&
      PICKABLE_TASK_ID.test(task.id) &&
      (task.type == null || EXECUTABLE_TASK_TYPES.has(task.type)) &&
      !parents.has(task.id) &&
      waitsFor(task) === null,
  );
  if (candidates.length === 0) return [];
  const known = new Map<string, string | null>();
  const ready: Task[] = [];
  for (const task of getReadyTasks(
    candidates,
    await loadReadinessDependencyLookup(candidates, accessor),
  ))
    if (!task.parentId || (await whyNothingStartsUnder(accessor, task.parentId, known)) === null)
      ready.push(task);
  const rank = (task: Task) => PRIORITY_RANK[task.priority] ?? PRIORITY_RANK.medium;
  return (await accessor.loadTasks(ready.map((task) => task.id))).sort(
    (a, b) => rank(a) - rank(b) || Number(a.id.slice(1)) - Number(b.id.slice(1)),
  );
}
