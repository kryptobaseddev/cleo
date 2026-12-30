/**
 * The open goals that serve a task (T16683), by the link `cleo goal status --task` uses: the
 * tasks the contract of a goal names.
 *
 * @task T16683
 */

import { realpathSync } from 'node:fs';
import { type OpenGoal, openGoals } from './current.js';
import { draftedGoals } from './status.js';

/**
 * Pair each goal with the tasks its contract names. A goal set in a harness names none.
 *
 * @param goals - Open goals, of any checkout of the project.
 * @returns The same goals in the same order, each with its task ids.
 */
export async function withTasks(
  goals: readonly OpenGoal[],
): Promise<{ readonly goal: OpenGoal; readonly tasks: readonly string[] }[]> {
  const drafts = new Map<string, Awaited<ReturnType<typeof draftedGoals>>>();
  const paired: { goal: OpenGoal; tasks: readonly string[] }[] = [];
  for (const goal of goals) {
    if (!goal.inHarness && !drafts.has(goal.root))
      drafts.set(goal.root, await draftedGoals(goal.root).catch(() => []));
    const own = goal.inHarness ? [] : (drafts.get(goal.root) ?? []);
    paired.push({ goal, tasks: own.find(({ slug }) => slug === goal.slug)?.tasks ?? [] });
  }
  return paired;
}

/**
 * What a task id given instead of a goal means.
 *
 * @param projectRoot - Checkout the caller works in.
 * @param name - What was given, in either case.
 * @returns Its open goals and the drafts that never ran; `undefined` when it is no task id.
 */
export async function goalsOfTask(
  projectRoot: string,
  name: string,
): Promise<{ readonly open: OpenGoal[]; readonly drafts: string[] } | undefined> {
  if (!/^t\d+$/i.test(name)) return undefined;
  const id = name.toUpperCase();
  const root = realpathSync(projectRoot);
  const goals = await openGoals(root);
  const open = (await withTasks(goals)).filter(({ tasks }) => tasks.includes(id));
  const drafts = (await draftedGoals(root)).filter(({ tasks }) => tasks.includes(id));
  return { open: open.map(({ goal }) => goal), drafts: drafts.map(({ slug }) => slug) };
}
