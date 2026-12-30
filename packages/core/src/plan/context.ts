/**
 * The goal of a plan and its one next step (T16683), so that a session that knows nothing finds
 * both beside the plan.
 *
 * @task T16683
 */

import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { PlanGoal, PlanNext } from '@cleocode/contracts/plan.js';
import {
  continueWith,
  type OpenGoal,
  openGoals,
  undriven,
  withStatements,
} from '../goal/current.js';
import { draftedGoals } from '../goal/status.js';
import { withTasks } from '../goal/task-goals.js';
import { shellQuote } from '../lib/shell-quote.js';
import { isForThisComputer } from '../sessions/connection-session-handle.js';
import { getTaskAccessor } from '../store/data-accessor.js';

/** Longest step or criterion text in a line. */
const MAX_STEP = 200;

/** A line of a save that gives the next step: "Next: …", "**Next action:** …". */
const NEXT_STEP = /(?:^|[.\s*_-])next(?:[ \t]+(?:step|action))?[*_ \t]*:[*_ \t]*(\S[^\n]*)/i;

/** The part of a plan this looks at. */
export interface PlanText {
  /** Task that owns the plan. */
  readonly taskId: string;
  /** Its document handle, when it has one. */
  readonly slug: string | null;
  /** The whole text. */
  readonly text: string;
}

/** The goal of a plan as found: {@link PlanGoal} to show, the rest to read the next step from. */
export interface FoundPlanGoal extends PlanGoal {
  readonly found: OpenGoal;
}

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_STEP ? `${flat.slice(0, MAX_STEP - 1)}…` : flat;
};

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A goal command up to the goal or task it names, like `cleo goal status --task `. */
const GOAL_COMMAND = String.raw`\bcleo[ -]goal[ \t]+[a-z]+[ \t]+(?:--[a-z-]+[ \t=]+)*`;

/**
 * Whether a text names a goal: in backticks, after the word goal, or in a goal command. A plain
 * word is no name.
 */
const namesGoal = (text: string, slug: string): boolean =>
  new RegExp(`(?:\`|\\bgoals?[ \\t]+|${GOAL_COMMAND})${literal(slug)}(?![\\w-])`, 'i').test(text);

/** The tasks a text names inside a goal command. */
const commandTasks = (text: string): string[] =>
  [...text.matchAll(new RegExp(`${GOAL_COMMAND}(t\\d+)(?![\\w-])`, 'gi'))].map(
    (match) => match[1]?.toUpperCase() ?? '',
  );

/** Whether a goal has a run that somebody can go on with as it is. */
const goesOn = ({ inHarness, files, run }: OpenGoal): boolean =>
  !inHarness &&
  (files === undefined || files === 'missing') &&
  run.status !== 'aborted' &&
  run.status !== 'failed';

/** The open goals of another project, from its goal files alone: its store is never opened. */
async function goalFilesOf(root: string): Promise<OpenGoal[]> {
  const { goalFolders } = await import('../goal/copy-stamp.js');
  const { endsGoal, readRun, runCopy } = await import('../goal/run-file.js');
  const live = new Set((await draftedGoals(root)).map(({ slug }) => slug));
  const goals: OpenGoal[] = [];
  for (const { slug, dir } of await goalFolders(root)) {
    const file = live.has(slug) && !dir.includes('goals-archive') ? readRun(join(root, dir)) : null;
    if (!file) continue;
    const run = runCopy(file, undefined, null, null);
    if (endsGoal(run)) continue;
    const { runId, title = null } = file;
    goals.push({
      id: `${slug}:${runId}`,
      slug,
      runId,
      title,
      run,
      root,
      dir,
      storedRevision: null,
    });
  }
  return goals.sort((a, b) => b.run.startedAt - a.run.startedAt);
}

/** Every other registered project of this computer that is there. */
async function otherProjects(root: string): Promise<{ name: string; root: string }[]> {
  const { nexusList } = await import('../nexus/registry.js');
  return (await nexusList())
    .filter(({ path }) => existsSync(path))
    .map(({ name, path }) => ({ name, root: realpathSync(path) }))
    .filter((project) => project.root !== root);
}

/**
 * A goal the plan names in another project it names. Task numbers repeat across projects, so a
 * number counts only when it is written with its project, like `name:T12`, or stands in a goal
 * command whose line names the project, or when this project has no such task and one project alone
 * has a goal for it.
 */
async function goalElsewhere(
  root: string,
  text: string,
): Promise<{ readonly goal: OpenGoal; readonly project: string } | undefined> {
  const accessor = await getTaskAccessor(root);
  const foreign: string[] = [];
  for (const id of commandTasks(text)) if (!(await accessor.loadSingleTask(id))) foreign.push(id);
  const byNumber: { goal: OpenGoal; project: string }[] = [];
  for (const { name, root: there } of await otherProjects(root)) {
    // "Cleo Code" and "cleocode" are one name, "lease" in "release" is none.
    const letters = [...name.toLowerCase().replace(/[^a-z0-9]/g, '')];
    const named = [
      `${literal(there)}(?![\\w-])`,
      ...(letters.length < 4 ? [] : [`(?<![a-z0-9])${letters.join('[ _-]?')}(?![a-z0-9])`]),
    ].join('|');
    const names = (part: string): boolean => new RegExp(named, 'i').test(part);
    if (!names(text)) continue;
    const goals = await goalFilesOf(there).catch(() => []);
    const own = new RegExp(`(?<![\\w-])${literal(name)}:(T\\d+)`, 'gi');
    const ids = [
      ...[...text.matchAll(own)].map((match) => match[1]?.toUpperCase()),
      ...commandTasks(text.split('\n').filter(names).join('\n')),
    ];
    const paired = await withTasks(goals);
    const goal =
      goals.find(({ slug }) => namesGoal(text, slug)) ??
      paired.find(({ tasks }) => tasks.some((id) => ids.includes(id)))?.goal;
    if (goal) return { goal, project: name };
    const numbered = paired.find(({ tasks }) => tasks.some((id) => foreign.includes(id)))?.goal;
    if (numbered) byNumber.push({ goal: numbered, project: name });
  }
  return byNumber.length === 1 ? byNumber[0] : undefined;
}

/**
 * The goal of a plan: the one made from it, else one that serves its task, else one its text names, by its name or in a
 * goal command with a task. A task the text only mentions is no link. Only then, and never for a
 * caller of another computer, a goal of another project.
 *
 * @param projectRoot - Project root.
 * @param plan - The plan.
 * @returns The goal with the command that goes on with it, or `null`.
 */
export async function planGoal(projectRoot: string, plan: PlanText): Promise<FoundPlanGoal | null> {
  const root = realpathSync(projectRoot);
  const all = (await openGoals(root)).filter(({ inHarness }) => !inHarness);
  // One that can go on stands before one that stopped short.
  const goals = [...all.filter(goesOn), ...all.filter((goal) => !goesOn(goal))];
  const served = await withTasks(goals);
  // The plan a goal was made from is the one stored link; such a goal is no other plan's (T16618).
  const made = served.find(({ plans }) => plans.some(({ ref }) => ref === plan.slug))?.goal;
  const serving = (ids: readonly string[]) =>
    served.find(({ plans, tasks }) => plans.length === 0 && tasks.some((id) => ids.includes(id)))
      ?.goal;
  const own =
    made ??
    serving([plan.taskId]) ??
    goals.find(({ slug }) => namesGoal(plan.text, slug)) ??
    serving(commandTasks(plan.text));
  const elsewhere =
    own || !isForThisComputer() || !/\bgoal/i.test(plan.text)
      ? undefined
      : await goalElsewhere(root, plan.text).catch(() => undefined);
  const goal = own ?? elsewhere?.goal;
  if (!goal) return null;
  const go = continueWith(goal, goal.root);
  const there = goal.root === root ? '' : `cd ${shellQuote(goal.root)} && `;
  return {
    slug: goal.slug,
    status: goal.run.status,
    ...(elsewhere && { project: elsewhere.project }),
    continue: go ? `${there}${go}` : (undriven(goal) ?? 'cleo goal status --open'),
    found: goal,
  };
}

/** The step of the newest save about the plan. A save that gives none hides no older one. */
async function savedStep(
  root: string,
  plan: PlanText,
): Promise<{ readonly at: number; readonly next: PlanNext } | undefined> {
  const { listSavedStates, SAVED_STATE_KIND } = await import('../sessions/save-state.js');
  for (const { id, kind, taskId, links, text, createdAt } of await listSavedStates(root)) {
    if (kind !== SAVED_STATE_KIND) continue;
    const about =
      taskId === plan.taskId ||
      links.tasks.includes(plan.taskId) ||
      (plan.slug !== null && text.includes(plan.slug));
    const step = about && NEXT_STEP.exec(text)?.[1];
    if (step)
      return { at: Date.parse(createdAt), next: { text: oneLine(step), source: 'save', ref: id } };
  }
  return undefined;
}

/**
 * The one next step of a plan: that of its newest text when it was edited during its goal, else
 * that of the last save about it while its goal has not moved since, otherwise the first criterion that does not hold, of the goal or else of the task.
 *
 * @param projectRoot - Project root.
 * @param plan - The plan.
 * @param goal - Its goal, from {@link planGoal}.
 * @returns The step with its source, or `null` when none is known.
 */
export async function planNext(
  projectRoot: string,
  plan: PlanText,
  goal: FoundPlanGoal | null,
): Promise<PlanNext | null> {
  const root = realpathSync(projectRoot);
  const run = goal && (await withStatements(goal.found));
  const saved = await savedStep(root, plan);
  // An edit of the plan is newer than the criteria its goal has, and than a save before it (T16617).
  const { planChangeOf } = await import('./change.js');
  const change =
    run && goal?.found.root === root
      ? await planChangeOf(root, {
          ...run,
          tasks: [plan.taskId],
          plans: (await withTasks([goal.found]))[0]?.plans,
        }).catch(() => null)
      : null;
  if (change?.next && !(saved && saved.at >= Date.parse(change.at)))
    return { text: oneLine(change.next), source: 'plan-change', ref: change.to };
  if (saved && saved.at >= (run?.updatedAt ?? 0)) return saved.next;
  if (run) {
    const open = run.criteria.find(({ status }) => status !== 'pass');
    return open
      ? { text: oneLine(open.statement), source: 'criterion', ref: open.id }
      : (saved?.next ?? null);
  }
  const { computeAcCoverage } = await import('../tasks/ac-coverage-gate.js');
  const coverage = await computeAcCoverage(plan.taskId, await getTaskAccessor(root));
  const open = coverage.ok ? undefined : coverage.unsatisfied[0];
  return open ? { text: oneLine(open.text), source: 'criterion', ref: open.alias } : null;
}

/** The tasks served by a goal of this project that somebody can go on with. */
export async function tasksWithGoal(projectRoot: string): Promise<ReadonlySet<string>> {
  const goals = (await openGoals(realpathSync(projectRoot))).filter(goesOn);
  return new Set((await withTasks(goals)).flatMap(({ tasks }) => tasks));
}

/**
 * The projects of this computer, other than this one, with a goal for a task id. Local only.
 *
 * @param projectRoot - Project root.
 * @param taskId - The id.
 * @returns Each project with its goals and the command that shows them.
 */
export async function projectsWithGoalFor(
  projectRoot: string,
  taskId: string,
): Promise<{ project: string; goals: string[]; read: string }[]> {
  const id = taskId.toUpperCase();
  const found: { project: string; goals: string[]; read: string }[] = [];
  for (const { name, root } of await otherProjects(realpathSync(projectRoot))) {
    const drafts = await draftedGoals(root).catch(() => []);
    const goals = drafts.filter(({ tasks }) => tasks.includes(id)).map(({ slug }) => slug);
    const read = `cd ${shellQuote(root)} && cleo goal status --task ${id}`;
    if (goals.length > 0) found.push({ project: name, goals, read });
  }
  return found;
}
