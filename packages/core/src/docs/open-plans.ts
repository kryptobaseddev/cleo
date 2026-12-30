/**
 * The open plans of a project or of one task, one line each (T16615), for
 * `cleo focus`, `cleo briefing` and `cleo resume`.
 *
 * @task T16615
 */

import type { OpenPlans } from '@cleocode/contracts/resume.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { inArray } from 'drizzle-orm';
import { createAttachmentStore } from '../store/attachment-store.js';
import { getDb, getNativeTasksDb } from '../store/sqlite.js';
import { tasks } from '../store/tasks-schema.js';
import { openOwnerQuestionTasks } from '../tasks/owner-ask.js';

/** Lines shown at most; `count` carries the total. */
const MAX_PLAN_LINES = 3;

/** Longest title in a line. */
const MAX_PLAN_TITLE = 80;

/** Lifecycle states of a plan nobody follows any more. */
const CLOSED_PLAN_STATES = new Set(['superseded', 'archived', 'deprecated']);

/** One open plan with what its line needs. */
export type OpenPlanRow = Awaited<ReturnType<typeof openPlanRows>>['rows'][number];

/**
 * The open plans of a project or a task, newest first, with their owner task and owner question.
 *
 * @param projectRoot - Project root.
 * @param taskId - Only this task's plans, also when the task is finished.
 * @returns The rows, the tasks that own them, and whether the owner questions could be read.
 * @task T16617
 */
export async function openPlanRows(projectRoot: string, taskId?: string) {
  const store = createAttachmentStore();
  const all = await store.listAllInProject(projectRoot, {
    type: 'plan',
    ...(taskId !== undefined && { ownerId: taskId }),
  });
  all.sort((a, b) => b.metadata.createdAt.localeCompare(a.metadata.createdAt));
  if (all.length === 0) return { rows: [], taskOf: new Map(), questionsRead: true };

  const db = await getDb(projectRoot);
  const owners = await db
    .select({ id: tasks.id, status: tasks.status, waitingOn: tasks.waitingOn })
    .from(tasks)
    .where(inArray(tasks.id, [...new Set(all.map((row) => row.ownerId))]))
    .all();
  const taskOf = new Map(owners.map((task) => [task.id, task]));
  const finished = (id: string) => {
    const status = taskOf.get(id)?.status;
    return status !== undefined && TERMINAL_TASK_STATUSES.has(status);
  };

  const named = new Set(all.flatMap((row) => (row.slug ? [row.ownerId] : [])));
  const plans = new Map<string, (typeof all)[number]>();
  const unnamed = new Set<string>();
  for (const row of all) {
    if (plans.has(row.metadata.id) || CLOSED_PLAN_STATES.has(row.lifecycleStatus)) continue;
    if (taskId === undefined && finished(row.ownerId)) continue;
    if (!row.slug) {
      // Without any slug the newest document is the task's plan.
      if (named.has(row.ownerId) || unnamed.has(row.ownerId)) continue;
      unnamed.add(row.ownerId);
    }
    plans.set(row.metadata.id, row);
  }

  const native = getNativeTasksDb(projectRoot);
  const questions = native ? openOwnerQuestionTasks(native) : null;
  const rows = [...plans.values()].map((row) => {
    const question = questions?.get(row.ownerId);
    const waits =
      row.lifecycleStatus === 'proposed' ||
      question !== undefined ||
      taskOf.get(row.ownerId)?.waitingOn === 'owner';
    return { ...row, question, waits };
  });
  return { rows, taskOf, questionsRead: questions !== null };
}

/**
 * List open plans, those that wait for the owner first, then the newest.
 *
 * A plan is open while it is not superseded, archived or deprecated and a task
 * that owns it is unfinished. It waits for the owner while it is `proposed`, or
 * while its task has an open owner question or waits on the owner. An earlier
 * revision has no slug and is not named beside the current one.
 *
 * @param projectRoot - Project root.
 * @param taskId - Only this task's plans, also when the task is finished.
 * @returns The plans, or `undefined` when there is none.
 * @example
 * ```ts
 * const plans = await readOpenPlans(root, 'T16615');
 * // plans?.lines[0] === 'Plan title (T16615, draft): cleo docs fetch plan-slug'
 * ```
 * @task T16615
 */
export async function readOpenPlans(
  projectRoot: string,
  taskId?: string,
): Promise<OpenPlans | undefined> {
  const { rows, taskOf, questionsRead } = await openPlanRows(projectRoot, taskId);
  if (rows.length === 0) return undefined;
  const store = createAttachmentStore();
  const waiting = rows.filter((row) => row.waits);

  const lines: string[] = [];
  for (const row of [...waiting, ...rows.filter((r) => !r.waits)].slice(0, MAX_PLAN_LINES)) {
    const body = await store.get(row.metadata.sha256, projectRoot).catch(() => null);
    const heading = body && /^#[ \t]+(\S.*?)[ \t\r]*$/m.exec(body.bytes.toString('utf-8'))?.[1];
    const title = heading || row.summary || row.slug || 'Plan';
    const short = title.length > MAX_PLAN_TITLE ? `${title.slice(0, MAX_PLAN_TITLE - 1)}…` : title;
    const facts = [
      ...(taskOf.has(row.ownerId) ? [row.ownerId] : []),
      row.lifecycleStatus,
      ...(row.waits ? ['waits for the owner'] : []),
      ...(row.question ? [`cleo ask show ${row.question}`] : []),
    ].join(', ');
    lines.push(`${short} (${facts}): cleo docs fetch ${row.slug ?? row.metadata.id}`);
  }
  return {
    count: rows.length,
    // An unread question list leaves the number unknown, never zero.
    waitingOnOwner: questionsRead ? waiting.length : null,
    lines,
    read: taskId ? `cleo docs list --task ${taskId} --type plan` : 'cleo docs list --type plan',
  };
}

/**
 * {@link readOpenPlans} for a view that must not fail over it: an unreadable
 * docs store gives a null count, never "no plans".
 *
 * @param projectRoot - Project root.
 * @returns The plans, `undefined` when there is none, or a null count.
 * @task T16615
 */
export async function openPlansOrUnknown(projectRoot: string): Promise<OpenPlans | undefined> {
  try {
    return await readOpenPlans(projectRoot);
  } catch {
    return { count: null, waitingOnOwner: null, lines: [], read: 'cleo docs list --type plan' };
  }
}
