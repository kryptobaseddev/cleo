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
import { type GoalWithTasks, withTasks } from '../goal/task-goals.js';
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

/**
 * The plan names a goal of another project. It is no goal of this plan: who follows its command or
 * its next step works in the wrong project (T16858).
 */
export interface GoalElsewhere {
  /** Names the goal and its project, or that none is open there. Never a command. */
  readonly elsewhere: string;
}

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_STEP ? `${flat.slice(0, MAX_STEP - 1)}…` : flat;
};

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A goal command up to the goal or task it names, like `cleo goal status --task `. */
const GOAL_COMMAND = String.raw`\bcleo[ -]goal[ \t]+[a-z]+[ \t]+(?:(?:--[a-z-]+[ \t]+)*--(?:task|slug|text|finish)[ \t=]+)?`;

/**
 * Whether a text names a goal: in backticks, after the word goal, or in a goal command. A plain
 * word is no name.
 */
const namesGoal = (text: string, slug: string): boolean =>
  new RegExp(`(?:\`|\\bgoals?[ \\t]+|${GOAL_COMMAND})${literal(slug)}(?![\\w-])`, 'i').test(text);

/** A whole goal command, with what it names. */
const ANY_GOAL_COMMAND = new RegExp(`${GOAL_COMMAND}\\w[\\w-]*`, 'gi');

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

/** Another project of this computer that a plan names. */
interface NamedProject {
  readonly name: string;
  readonly root: string;
  readonly goals: readonly GoalWithTasks[];
  /** Whether a line mentions it anywhere outside a goal command. */
  readonly isOn: (line: string) => boolean;
  /**
   * Whether a line points to it, so that its commands are for that project: by its folder, or as
   * `in project <name>`, `<name>:` or `<name>:T12`. A name can be a common word, like `cleo`.
   */
  readonly owns: (line: string) => boolean;
}

/** The other projects a text names, by name or by folder. */
async function projectsNamed(root: string, text: string): Promise<NamedProject[]> {
  const others = await otherProjects(root);
  const roots = [root, ...others.map((other) => other.root)];
  const folder = (path: string): RegExp => new RegExp(`${literal(path)}(?![\\w-])`, 'i');
  // The folder of a project inside another one names the inner project only.
  const hasFolder = (line: string, path: string): boolean =>
    folder(path).test(
      roots
        .filter((other) => other.startsWith(`${path}/`))
        .reduce((rest, inner) => rest.replaceAll(inner, ''), line),
    );
  const named: NamedProject[] = [];
  for (const { name, root: there } of others) {
    // "Cleo Code" and "cleocode" are one name, "lease" in "release" is none.
    const letters = [...name.toLowerCase().replace(/[^a-z0-9]/g, '')];
    const called = letters.length < 4 ? undefined : `(?<![a-z0-9])${letters.join('[ _-]?')}`;
    const forms = called
      ? [
          `\\bin project ["'\`]?${called}(?![a-z0-9])`,
          `${called}:T\\d`,
          // "Project:" at the start of a line is a word, also when a project has that name.
          ...(letters.join('') === 'project'
            ? []
            : [`^[\\s>*#\\d.)-]*(?:(?:in|for)[ \\t]+)?["'\`*]*${called}["'\`*]*[ \\t]*:`]),
        ]
      : [];
    const matches = (pattern: string, line: string): boolean =>
      new RegExp(pattern, 'i').test(line.replace(ANY_GOAL_COMMAND, ''));
    const isOn = (line: string): boolean =>
      hasFolder(line, there) || (called !== undefined && matches(`${called}(?![a-z0-9])`, line));
    const owns = (line: string): boolean =>
      !hasFolder(line, root) &&
      (hasFolder(line, there) || forms.some((form) => matches(form, line)));
    if (!text.split('\n').some((line) => isOn(line) || owns(line))) continue;
    const goals = await withTasks(await goalFilesOf(there).catch(() => []));
    named.push({ name, root: there, goals, isOn, owns });
  }
  return named;
}

const byTask = (
  goals: readonly GoalWithTasks[],
  ids: readonly (string | undefined)[],
): OpenGoal | undefined => goals.find(({ tasks }) => tasks.some((id) => ids.includes(id)))?.goal;

const byName = (goals: readonly GoalWithTasks[], text: string): OpenGoal | undefined =>
  goals.find(({ goal }) => namesGoal(text, goal.slug))?.goal;

/** The goal of another project that a line of that project names. */
function goalOnItsLine(
  lines: readonly string[],
  projects: readonly NamedProject[],
  by: 'owns' | 'isOn',
) {
  for (const { name, goals, [by]: isIts } of projects) {
    const text = lines.filter(isIts).join('\n');
    const own = new RegExp(`(?<![\\w-])${literal(name)}:(T\\d+)`, 'gi');
    const ids = [...text.matchAll(own)].map((match) => match[1]?.toUpperCase());
    const goal = byName(goals, text) ?? byTask(goals, [...ids, ...commandTasks(text)]);
    if (goal) return { goal, project: name };
  }
  return undefined;
}

/**
 * The goal of another project that a line without a project names. Task numbers repeat across
 * projects, so a number counts only when this project has no such task and one project alone has a
 * goal for it.
 */
async function goalOnOtherLine(root: string, text: string, projects: readonly NamedProject[]) {
  for (const { name, goals } of projects) {
    const goal = byName(goals, text);
    if (goal) return { goal, project: name };
  }
  const accessor = await getTaskAccessor(root);
  const foreign: string[] = [];
  for (const id of commandTasks(text)) if (!(await accessor.loadSingleTask(id))) foreign.push(id);
  const found = projects.flatMap(({ name, goals }) => {
    const goal = byTask(goals, foreign);
    return goal ? [{ goal, project: name }] : [];
  });
  return found.length === 1 ? found[0] : undefined;
}

/**
 * The goal of a plan: the one made from it, else one that serves its task, else one its text names, by its name or in a
 * goal command with a task. A task the text only mentions is no link. Only then, and never for a
 * caller of another computer, a goal of another project, which is only named. A line that names another project speaks
 * of the goals there.
 *
 * @param projectRoot - Project root.
 * @param plan - The plan.
 * @returns The goal of this project with the command that goes on with it, what the plan names elsewhere, or `null`.
 */
export async function planGoal(
  projectRoot: string,
  plan: PlanText,
): Promise<FoundPlanGoal | GoalElsewhere | null> {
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
  const linked = made ?? serving([plan.taskId]);
  const projects =
    linked || !/\bgoal/i.test(plan.text)
      ? []
      : await projectsNamed(root, plan.text).catch(() => []);
  const lines = plan.text.split('\n');
  const there = goalOnItsLine(lines, projects, 'owns');
  if (there && !isForThisComputer()) return null;
  // A line that points to another project speaks of the goals there. Any other one is ours first.
  const ours = lines.filter((line) => !projects.some(({ owns }) => owns(line)));
  const free = ours.join('\n');
  const own =
    linked ??
    (there
      ? undefined
      : (goals.find(({ slug }) => namesGoal(free, slug)) ?? serving(commandTasks(free))));
  const elsewhere =
    there ??
    (own || !isForThisComputer()
      ? undefined
      : (goalOnItsLine(ours, projects, 'isOn') ??
        (await goalOnOtherLine(root, free, projects).catch(() => undefined))));
  if (!own) {
    // Only its files are read there, so an end recorded in that store is not known here.
    if (elsewhere)
      return {
        elsewhere: `goal ${elsewhere.goal.slug} in project ${elsewhere.project} (${elsewhere.goal.run.status}, as its files say), not work of this project`,
      };
    // No other goal stands in for the one a command names in its project.
    const asked = lines.filter((line) => line.replace(ANY_GOAL_COMMAND, '') !== line);
    const project = isForThisComputer() && projects.find(({ owns }) => asked.some(owns));
    return project
      ? { elsewhere: `a goal in project ${project.name} that is not open there` }
      : null;
  }
  const go = continueWith(own, own.root);
  const folder = own.root === root ? '' : `cd ${shellQuote(own.root)} && `;
  return {
    slug: own.slug,
    status: own.run.status,
    continue: go ? `${folder}${go}` : (undriven(own) ?? 'cleo goal status --open'),
    found: own,
  };
}

const HOUR = 3_600_000;

/** How old a save is. Nobody takes back a step that was done, so an old one may be overtaken (T16858). */
function ageOf(at: number): string {
  const hours = Math.max(0, Date.now() - at) / HOUR;
  const count = (n: number, unit: string) => `saved ${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (hours < 1) return 'saved within the last hour';
  if (hours <= 24) return count(Math.floor(hours), 'hour');
  return `${count(Math.floor(hours / 24), 'day')}, check first whether it is done`;
}

/**
 * The step of the newest save about the plan. A save that gives none hides no older one, and one
 * that came from another project gives a step of the agent there, not of this plan (T16858).
 */
async function savedStep(
  root: string,
  plan: PlanText,
): Promise<{ readonly at: number; readonly next: PlanNext } | undefined> {
  const { isFromElsewhere, listSavedStates, SAVED_STATE_KIND } = await import(
    '../sessions/save-state.js'
  );
  for (const save of await listSavedStates(root)) {
    const { id, kind, taskId, links, text, createdAt } = save;
    if (kind !== SAVED_STATE_KIND || isFromElsewhere(save)) continue;
    const about =
      taskId === plan.taskId ||
      links.tasks.includes(plan.taskId) ||
      (plan.slug !== null && text.includes(plan.slug));
    const step = about && NEXT_STEP.exec(text)?.[1];
    if (step) {
      const at = Date.parse(createdAt);
      return { at, next: { text: oneLine(step), source: 'save', ref: id, age: ageOf(at) } };
    }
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
