/**
 * What goes on with a plan (T16683): the open goal that carries it and the one next step, so
 * that a session that knows nothing finds both beside the plan.
 *
 * @task T16683
 */

import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { GoalRunCopy } from '@cleocode/contracts';
import type { CurrentPlanWork } from '@cleocode/contracts/resume.js';
import { type OpenGoal, openGoals, withStatements } from '../goal/current.js';
import { draftedGoals } from '../goal/status.js';
import { withTasks } from '../goal/task-goals.js';
import { shellQuote } from '../lib/shell-quote.js';
import { getTaskAccessor } from '../store/data-accessor.js';

/** Longest step or criterion text in a line. */
const MAX_STEP = 200;

/** A line of a save that gives the next step: "Next: …", "**Next action:** …". */
const NEXT_STEP = /(?:^|[.\s*_-])next(?:[ \t]+(?:step|action))?[*_ \t]*:[*_ \t]*(\S[^\n]*)/i;

/** An open goal and the project it belongs to, when that is another one. */
interface PlanGoal {
  readonly goal: OpenGoal;
  readonly project?: string;
}

/** The part of a plan this looks at. */
export interface PlanText {
  /** Task that owns the plan. */
  readonly taskId: string;
  /** Its document handle, when it has one. */
  readonly slug: string | null;
  /** The whole text. */
  readonly text: string;
}

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_STEP ? `${flat.slice(0, MAX_STEP - 1)}…` : flat;
};

/** Whether a text names a goal: in backticks, or after the word goal. A plain word is no name. */
function namesGoal(text: string, slug: string): boolean {
  const name = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:\`|\\bgoals?[ \\t]+)${name}(?![\\w-])`, 'i').test(text);
}

/** The first goal a text names, else the first one that serves a task it names. */
async function goalNamedIn(
  text: string,
  goals: readonly OpenGoal[],
): Promise<OpenGoal | undefined> {
  const named = goals.find(({ slug }) => namesGoal(text, slug));
  if (named || goals.length === 0) return named;
  const { savedStateLinks } = await import('../sessions/save-state.js');
  const ids = savedStateLinks(text).tasks;
  return (await withTasks(goals)).find(({ tasks }) => tasks.some((id) => ids.includes(id)))?.goal;
}

/**
 * The open goals of another project, from its goal files alone: its store is never opened here.
 */
async function goalFilesOf(project: string): Promise<OpenGoal[]> {
  const { goalFolders } = await import('../goal/copy-stamp.js');
  const { endsGoal, readRun, runCopy } = await import('../goal/run-file.js');
  const root = realpathSync(project);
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

/** A goal of another registered project the plan names together with that project. */
async function goalElsewhere(root: string, text: string): Promise<PlanGoal | undefined> {
  if (!/\bgoal/i.test(text)) return undefined;
  // "Cleo Code" and "cleocode" are the same name.
  const plain = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const said = plain(text);
  const { nexusList } = await import('../nexus/registry.js');
  for (const { name, path } of await nexusList()) {
    if (plain(name).length < 4 || !said.includes(plain(name)) || !existsSync(path)) continue;
    if (realpathSync(path) === root) continue;
    const goal = await goalFilesOf(path)
      .then((goals) => goalNamedIn(text, goals))
      .catch(() => undefined);
    if (goal) return { goal, project: name };
  }
  return undefined;
}

/**
 * The goal of a plan: the one that serves its task, else one the plan names, here first and then
 * in a project it names.
 */
async function goalOf(root: string, plan: PlanText): Promise<PlanGoal | undefined> {
  const goals = (await openGoals(root)).filter(({ inHarness }) => !inHarness);
  const serving = (await withTasks(goals)).find(({ tasks }) => tasks.includes(plan.taskId));
  if (serving) return { goal: serving.goal };
  const named = goals.find(({ slug }) => namesGoal(plan.text, slug));
  if (named) return { goal: named };
  const elsewhere = await goalElsewhere(root, plan.text).catch(() => undefined);
  if (elsewhere) return elsewhere;
  const goal = await goalNamedIn(plan.text, goals);
  return goal && { goal };
}

/** The goal in one line, with the command that continues it. */
function goalLine({ goal, project }: PlanGoal, root: string): string {
  const { slug, run } = goal;
  const proven = run.criteria.filter(({ status }) => status === 'pass').length;
  const facts = [
    run.status,
    `${proven}/${run.criteria.length}`,
    ...(run.harness ? [run.harness] : []),
    ...(project ? [`project ${project}`] : []),
  ].join(', ');
  const go = `${goal.root === root ? '' : `cd ${shellQuote(goal.root)} && `}cleo goal resume ${slug}`;
  return `${slug} (${facts}): ${go}`;
}

/** The step of the newest save about the plan, when it gives one. */
async function savedStep(
  root: string,
  plan: PlanText,
): Promise<{ readonly at: number; readonly line: string } | undefined> {
  const { listSavedStates, SAVED_STATE_KIND, savedStateRead } = await import(
    '../sessions/save-state.js'
  );
  const about = (await listSavedStates(root)).find(
    ({ kind, taskId, links, text }) =>
      kind === SAVED_STATE_KIND &&
      (taskId === plan.taskId ||
        links.tasks.includes(plan.taskId) ||
        (plan.slug !== null && text.includes(plan.slug))),
  );
  const step = about && NEXT_STEP.exec(about.text)?.[1];
  if (!about || !step) return undefined;
  const source = `saved by ${about.agent} at ${about.createdAt}: ${savedStateRead(about.id)}`;
  return { at: Date.parse(about.createdAt), line: `${oneLine(step)} (${source})` };
}

/** The first criterion that does not hold yet, of the goal or else of the plan's task. */
async function openCriterion(
  root: string,
  plan: PlanText,
  goal: OpenGoal | undefined,
  run: GoalRunCopy | undefined,
): Promise<string | undefined> {
  const first = run?.criteria.find(({ status }) => status !== 'pass');
  if (goal && first)
    return `${first.id} ${oneLine(first.statement)} (first open criterion of goal ${goal.slug})`;
  if (goal) return undefined;
  const { computeAcCoverage } = await import('../tasks/ac-coverage-gate.js');
  const coverage = await computeAcCoverage(plan.taskId, await getTaskAccessor(root));
  const open = coverage.ok ? undefined : coverage.unsatisfied[0];
  return open && `${open.alias} ${oneLine(open.text)} (first open criterion of ${plan.taskId})`;
}

/**
 * The goal that carries a plan and the one next step.
 *
 * The step of the last save about the plan counts while the goal has not moved since; otherwise
 * it is the first open criterion.
 *
 * @param projectRoot - Project root.
 * @param plan - The plan.
 * @returns What is known of both, or `undefined` when it is neither.
 */
export async function planWork(
  projectRoot: string,
  plan: PlanText,
): Promise<CurrentPlanWork | undefined> {
  const root = realpathSync(projectRoot);
  const found = await goalOf(root, plan);
  const run = found && (await withStatements(found.goal));
  const saved = await savedStep(root, plan);
  const next =
    saved && saved.at >= (run?.updatedAt ?? 0)
      ? saved.line
      : ((await openCriterion(root, plan, found?.goal, run)) ?? saved?.line);
  if (!found && !next) return undefined;
  return { ...(found && { goal: goalLine(found, root) }), ...(next && { next }) };
}

/** The tasks an open goal of this project serves. */
export async function tasksWithGoal(projectRoot: string): Promise<ReadonlySet<string>> {
  const goals = await openGoals(realpathSync(projectRoot));
  return new Set((await withTasks(goals)).flatMap(({ tasks }) => tasks));
}
