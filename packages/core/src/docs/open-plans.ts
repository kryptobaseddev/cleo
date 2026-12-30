/**
 * The open plans of a project or of one task, one line each (T16615), for
 * `cleo focus`, `cleo briefing` and `cleo resume`.
 *
 * @task T16615
 */

import type { OpenPlans } from '@cleocode/contracts/resume.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { inArray } from 'drizzle-orm';
import { mayHaveGoals } from '../paths.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import { getDb, getNativeTasksDb } from '../store/sqlite.js';
import { tasks } from '../store/tasks-schema.js';
import { openOwnerQuestionTasks } from '../tasks/owner-ask.js';

/** Lines shown at most; `count` carries the total. */
const MAX_PLAN_LINES = 3;

/** Longest title in a line. */
const MAX_PLAN_TITLE = 80;

/** Longest question in a line. */
const MAX_PLAN_QUESTION = 100;

/** Lifecycle states of a plan nobody follows any more. */
const CLOSED_PLAN_STATES = new Set(['superseded', 'archived', 'deprecated']);

/** A text in one line, cut after so many characters. */
function cut(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * List open plans: those whose task has an open goal, then those that wait for the owner, then
 * the newest. The first one comes with its goal and the next step (T16683).
 *
 * A plan is open while it is not superseded, archived or deprecated and a task
 * that owns it is unfinished. It waits for the owner while it is `proposed`, or while an open
 * owner question asks about it: by its handle or title, or as "the plan" of a task that has one
 * only. Any other question of the task is named as the task's (T16683). An earlier revision has
 * no slug and is not named beside the current one.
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
  const store = createAttachmentStore();
  const all = await store.listAllInProject(projectRoot, {
    type: 'plan',
    ...(taskId !== undefined && { ownerId: taskId }),
  });
  all.sort((a, b) => b.metadata.createdAt.localeCompare(a.metadata.createdAt));
  if (all.length === 0) return undefined;

  const db = await getDb(projectRoot);
  const owners = await db
    .select({ id: tasks.id, status: tasks.status })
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
  if (plans.size === 0) return undefined;

  const native = getNativeTasksDb(projectRoot);
  const questions = native ? openOwnerQuestionTasks(native) : null;
  const perTask = new Map<string, number>();
  for (const row of plans.values()) perTask.set(row.ownerId, (perTask.get(row.ownerId) ?? 0) + 1);
  const withGoal = mayHaveGoals(projectRoot)
    ? await import('./plan-work.js')
        .then(({ tasksWithGoal }) => tasksWithGoal(projectRoot))
        .catch(() => new Set<string>())
    : new Set<string>();
  const textOf = async (row: (typeof all)[number]): Promise<string> => {
    const body = await store.get(row.metadata.sha256, projectRoot).catch(() => null);
    return body ? body.bytes.toString('utf-8') : '';
  };
  const headingOf = (text: string) => /^#[ \t]+(\S.*?)[ \t\r]*$/m.exec(text)?.[1];

  const rows = await Promise.all(
    [...plans.values()].map(async (row) => {
      const asked = questions?.get(row.ownerId) ?? [];
      // The text is read here only where a question may name its title.
      const title = asked.length > 0 ? headingOf(await textOf(row)) : undefined;
      // One plain word, like "release", also stands in questions about anything else.
      const names = [row.slug, row.metadata.id, title].flatMap((name) =>
        name && /[\s-]/.test(name) ? [name.toLowerCase()] : [],
      );
      const about = asked.find(({ question }) => {
        const said = question.toLowerCase();
        return (
          names.some((name) => said.includes(name)) ||
          (perTask.get(row.ownerId) === 1 && /\b(?:this|the) plan\b/.test(said))
        );
      });
      const waits = row.lifecycleStatus === 'proposed' || about !== undefined;
      return { ...row, about, other: about ? undefined : asked[0], waits };
    }),
  );
  const waiting = rows.filter((row) => row.waits);
  const rank = (row: (typeof rows)[number]) => (withGoal.has(row.ownerId) ? 0 : row.waits ? 1 : 2);
  const shown = [...rows].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_PLAN_LINES);

  const lines: string[] = [];
  let current: OpenPlans['current'];
  for (const row of shown) {
    const text = await textOf(row);
    const title = headingOf(text) || row.summary || row.slug || 'Plan';
    const facts = [
      ...(taskOf.has(row.ownerId) ? [row.ownerId] : []),
      row.lifecycleStatus,
      ...(row.about
        ? [
            `waits for the owner: "${cut(row.about.question, MAX_PLAN_QUESTION)}" cleo ask show ${row.about.id}`,
          ]
        : row.waits
          ? ['waits for the owner to accept it']
          : []),
      ...(row.other ? [`its task has another question: cleo ask show ${row.other.id}`] : []),
    ].join(', ');
    lines.push(
      `${cut(title, MAX_PLAN_TITLE)} (${facts}): cleo docs fetch ${row.slug ?? row.metadata.id}`,
    );
    if (lines.length > 1) continue;
    // Best-effort: the plan itself is worth more than what goes on with it.
    current = await import('./plan-work.js')
      .then(({ planWork }) =>
        planWork(projectRoot, { taskId: row.ownerId, slug: row.slug ?? null, text }),
      )
      .catch(() => undefined);
  }
  return {
    count: rows.length,
    // An unread question list leaves the number unknown, never zero.
    waitingOnOwner: questions === null ? null : waiting.length,
    ...(current && { current }),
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
