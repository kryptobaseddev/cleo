/**
 * What belongs to a task, a criterion, a goal or a plan, both ways, in one read (T16618).
 *
 * A view over links that are stored elsewhere: the tasks and criteria a contract names, the plan
 * in its `meta.plan`, and what a split or combine left (`meta.origin` of the contract, `became`
 * of the run). Every id is one of this project. A task number in a plan's text is no link (T16629).
 *
 * @task T16618
 */

import { existsSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import type {
  AcRow,
  GoalContract,
  GoalKind,
  GoalPlanView,
  TracedGoal,
  TracedTask,
  TraceResult,
} from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { z } from 'zod';
import { goalCheckouts, resolveStoreCleoDir } from '../paths.js';
import { type CurrentPlan, planByRef, planLinks, plansOfTask, planView } from '../plan/links.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { tasksGoal } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { goalFolders } from './copy-stamp.js';
import { storedBody } from './current.js';
import { contractIn, contractOf, parseRun, type RunFile, readRun } from './run-file.js';

/** Criteria listed per goal or task; the rest is counted. */
const MAX_CRITERIA = 60;

/** Longest criterion text in a trace. */
const MAX_TEXT = 160;

/** What a split or combine writes into a contract, from CLEO Goal 0.16 on. */
const originList = z
  .array(z.object({ goal: z.string(), run: z.string(), criterion: z.string(), as: z.string() }))
  .catch([]);

/** Where one criterion of a contract stood before a split or combine. */
type Origin = z.infer<typeof originList>[number];

/** One goal of the project with its contract, open or not. */
export interface ReadGoal {
  readonly slug: string;
  readonly run: RunFile | null;
  readonly contract: GoalContract;
  /** Only the copy in the CLEO store is left. */
  readonly stored?: true;
}

const keyOf = (slug: string, runId: string | null | undefined): string => `${slug}/${runId ?? ''}`;

/** The tasks a goal serves: those it names and those its criteria prove. */
export const goalTasks = ({ contract }: Pick<ReadGoal, 'contract'>): string[] => [
  ...new Set([
    ...(contract.cleo?.tasks ?? []).map(({ id }) => id),
    ...contract.criteria.flatMap(({ proves }) =>
      (proves ?? []).map((at) => at.split('#')[0] ?? at),
    ),
  ]),
];

/**
 * Every goal of a project: drafts, runs and archived ones of all its checkouts, and those only
 * the CLEO store still has.
 *
 * @param projectRoot - Project root.
 * @returns The goals, and the names of those whose contract cannot be read.
 */
export async function readGoals(
  projectRoot: string,
): Promise<{ goals: ReadGoal[]; unread: string[] }> {
  const root = realpathSync(projectRoot);
  const goals = new Map<string, ReadGoal>();
  const unread = new Set<string>();
  const add = (slug: string, run: RunFile | null, contract?: GoalContract, stored?: true) => {
    if (contract)
      goals.set(keyOf(slug, run?.runId), { slug, run, contract, ...(stored && { stored }) });
    else unread.add(slug);
  };
  for (const checkout of new Set([root, ...goalCheckouts(root).map((dir) => realpathSync(dir))])) {
    for (const { slug, dir } of await goalFolders(checkout)) {
      const folder = join(checkout, dir);
      const run = readRun(folder);
      if (goals.has(keyOf(slug, run?.runId))) continue;
      const read = await contractIn(checkout, slug, folder, run).catch(() => undefined);
      add(slug, run, read?.contract);
    }
  }
  if (!existsSync(join(resolveStoreCleoDir(root), 'cleo.db')))
    return { goals: [...goals.values()], unread: [...unread] };
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  const rows = db
    .select({ id: tasksGoal.idempotencyKey, kind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`) })
    .from(tasksGoal)
    .all();
  for (const { id, kind } of rows) {
    if (kind.kind !== 'contract' || goals.has(keyOf(kind.slug, kind.runId))) continue;
    // A draft that was started or changed is the goal in the folder, not a second one.
    if (kind.runId === null && [...goals.values()].some(({ slug }) => slug === kind.slug)) continue;
    const text = (path: string) => storedBody(db, id, path).toString('utf8') || undefined;
    try {
      const run = kind.runId === null ? null : parseRun(text('run.json') ?? '');
      add(kind.slug, run, (await contractOf(root, kind.slug, run, text))?.contract, true);
    } catch {
      unread.add(kind.slug);
    }
  }
  return { goals: [...goals.values()], unread: [...unread] };
}

/** Whether a goal belongs to a plan: made from it, or, when it names no plan, by the owner task. */
export async function goalsOfPlan(
  projectRoot: string,
  plan: CurrentPlan,
  goals: readonly ReadGoal[],
): Promise<ReadGoal[]> {
  const mine: ReadGoal[] = [];
  for (const goal of goals) {
    const links = planLinks(goal.contract.meta);
    if (links.length === 0) {
      if (goalTasks(goal).some((id) => plan.tasks.includes(id))) mine.push(goal);
      continue;
    }
    for (const { ref } of links) {
      // A plan that was renamed since still answers to the name the goal has.
      if (ref !== plan.ref && (await planByRef(projectRoot, ref))?.ref !== plan.ref) continue;
      mine.push(goal);
      break;
    }
  }
  return mine;
}

/** The goals a set of goals came from or became, over any number of splits and combines. */
function withRelatives(start: readonly ReadGoal[], all: readonly ReadGoal[]): ReadGoal[] {
  const found = new Set(start);
  for (const goal of found) {
    const links = [
      ...originList.parse(goal.contract.meta.origin ?? []),
      ...(goal.run?.became ?? []),
    ];
    for (const other of all)
      if (links.some((link) => link.goal === other.slug && link.run === other.run?.runId))
        found.add(other);
  }
  return [...found];
}

/** The criteria that stand in a goal now; a moved one stands in the goal it went to. */
function standing({ contract, run }: ReadGoal) {
  const gone = new Set((run?.became ?? []).flatMap(({ criteria }) => Object.keys(criteria)));
  return [...contract.criteria, ...contract.invariants].filter(({ id }) => !gone.has(id));
}

/** Where a criterion stood before, the first place first. */
function cameFrom(goal: ReadGoal, criterion: string, all: readonly ReadGoal[]): string[] {
  const places: string[] = [];
  let [at, id]: [ReadGoal | undefined, string] = [goal, criterion];
  while (at) {
    // Typed, because the next `at` is read from it.
    const origin: Origin | undefined = originList
      .parse(at.contract.meta.origin ?? [])
      .find(({ as }) => as === id);
    if (!origin || places.includes(`${origin.goal}#${origin.criterion}`)) break;
    places.unshift(`${origin.goal}#${origin.criterion}`);
    id = origin.criterion;
    at = all.find(({ slug, run }) => slug === origin.goal && run?.runId === origin.run);
  }
  return places;
}

const notFound = (what: string): EngineResult<TraceResult> =>
  // @sync-invariant none:input-shape nothing here has this name; nothing is written
  engineError('E_NOT_FOUND', `No task, criterion, goal or plan ${what} in this project`, {
    exitCode: ExitCode.NOT_FOUND,
    fix: `cleo find "${what.split('#')[0]}"`,
  });

/**
 * Everything that belongs to one task (`T12`), criterion (`T12#AC1`), goal (`ship-a`),
 * criterion of a goal (`ship-a#C2`) or plan (its slug or document id).
 *
 * @param projectRoot - Project root.
 * @param what - The id. `t12` is a goal of that name, else the task.
 * @returns The tasks, goals and plans around it, or `E_NOT_FOUND`.
 */
export async function trace(projectRoot: string, what: string): Promise<EngineResult<TraceResult>> {
  const accessor = await getTaskAccessor(projectRoot);
  const { goals: all, unread } = await readGoals(projectRoot);
  const [name = '', part] = what.trim().split('#');
  const rowsOf = new Map<string, AcRow[]>();
  const rows = async (id: string): Promise<AcRow[]> => {
    const known = rowsOf.get(id) ?? (await accessor.getAcRows(id));
    rowsOf.set(id, known);
    return known;
  };
  /** `T12#AC1` for every form a contract may store. */
  const alias = async (at: string): Promise<string> => {
    const [id = '', criterion = ''] = at.split('#');
    const row = (await rows(id)).find((one) => one.id === criterion);
    return row ? `${id}#AC${row.ordinal}` : (at.split('@')[0] ?? at);
  };

  const plans = new Map<string, CurrentPlan>();
  const gonePlans = new Map<string, GoalPlanView>();
  const taskIds = new Set<string>();
  let asked: TraceResult['asked'];
  let goals: ReadGoal[];
  /** Keeps only what was asked for, when that is one criterion. */
  let only: { task?: string; goal?: string } = {};

  const goalsNamed = all.filter(({ slug }) => slug === name);
  const taskId = /^t\d+$/i.test(name) && goalsNamed.length === 0 ? name.toUpperCase() : null;
  if (taskId) {
    if (!(await accessor.loadSingleTask(taskId))) return notFound(what);
    taskIds.add(taskId);
    goals = all.filter((goal) => goalTasks(goal).includes(taskId));
    if (part) {
      const at = await alias(`${taskId}#${part.replace(/^ac/i, 'AC')}`);
      if (!(await rows(taskId)).some(({ ordinal }) => at === `${taskId}#AC${ordinal}`))
        return notFound(what);
      asked = { kind: 'criterion', id: at };
      only = { task: at };
      const proving: ReadGoal[] = [];
      for (const goal of goals) {
        const refs = await Promise.all(
          goal.contract.criteria.flatMap((c) => c.proves ?? []).map(alias),
        );
        if (refs.includes(at)) proving.push(goal);
      }
      goals = proving;
    } else asked = { kind: 'task', id: taskId };
    for (const plan of await plansOfTask(projectRoot, taskId)) {
      plans.set(plan.ref, plan);
      if (!part) goals.push(...(await goalsOfPlan(projectRoot, plan, all)));
    }
  } else if (goalsNamed.length > 0) {
    goals = goalsNamed;
    asked = { kind: part ? 'goal-criterion' : 'goal', id: part ? `${name}#${part}` : name };
    if (part) {
      only = { goal: part };
      if (
        !goals.some(({ contract }) =>
          [...contract.criteria, ...contract.invariants].some(({ id }) => id === part),
        )
      )
        return notFound(what);
    }
  } else {
    const plan = part ? null : await planByRef(projectRoot, name);
    if (!plan) return notFound(what);
    plans.set(plan.ref, plan);
    asked = { kind: 'plan', id: plan.ref };
    for (const id of plan.tasks) taskIds.add(id);
    goals = await goalsOfPlan(projectRoot, plan, all);
  }
  goals = withRelatives(goals, all);

  const traced: TracedGoal[] = [];
  const provers = new Map<string, { at: string; status: string }[]>();
  for (const goal of goals) {
    const { slug, run, contract, stored } = goal;
    for (const id of goalTasks(goal)) taskIds.add(id);
    const links = planLinks(contract.meta);
    const refs = new Set<string>();
    for (const link of links) {
      const plan = await planByRef(projectRoot, link.ref);
      refs.add(plan?.ref ?? link.ref);
      if (plan) plans.set(plan.ref, plan);
      else
        gonePlans.set(link.ref, {
          ref: link.ref,
          title: link.title,
          tasks: [link.task],
          state: null,
          read: `cleo plan ${link.ref}`,
        });
    }
    if (links.length === 0)
      for (const id of goalTasks(goal))
        for (const plan of await plansOfTask(projectRoot, id)) {
          refs.add(plan.ref);
          plans.set(plan.ref, plan);
        }
    const criteria: TracedGoal['criteria'] = [];
    for (const { id, proves = [] } of standing(goal)) {
      const status = run?.criteria[id]?.status ?? 'unknown';
      const proven = await Promise.all(proves.map(alias));
      for (const at of proven)
        provers.set(at, [...(provers.get(at) ?? []), { at: `${slug}#${id}`, status }]);
      const before = cameFrom(goal, id, all);
      const wanted =
        (only.task === undefined || proven.includes(only.task)) &&
        (only.goal === undefined ||
          (slug === name && id === only.goal) ||
          before.includes(`${name}#${only.goal}`));
      if (wanted)
        criteria.push({
          id,
          status,
          proves: proven,
          ...(before.length > 0 && { cameFrom: before }),
        });
    }
    traced.push({
      goal: slug,
      runId: run?.runId ?? null,
      title: contract.title,
      status: run?.status ?? 'draft',
      tasks: goalTasks(goal),
      plans: [...refs],
      from: [...new Set(originList.parse(contract.meta.origin ?? []).map((origin) => origin.goal))],
      became: [...new Set((run?.became ?? []).map((move) => move.goal))],
      criteria: criteria.slice(0, MAX_CRITERIA),
      ...(criteria.length > MAX_CRITERIA && { more: criteria.length - MAX_CRITERIA }),
      ...(stored && { stored }),
    });
  }

  const proved = new Set(
    traced.flatMap(({ criteria }) => criteria.flatMap(({ proves }) => proves)),
  );
  const tasks: TracedTask[] = [];
  for (const id of taskIds) {
    const task = await accessor.loadSingleTask(id);
    const criteria = (await rows(id))
      .map(({ ordinal, text }) => ({ id: `AC${ordinal}`, text }))
      .filter(({ id: ac }) =>
        only.task ? `${id}#${ac}` === only.task : !only.goal || proved.has(`${id}#${ac}`),
      )
      .map(({ id: ac, text }) => ({
        id: ac,
        text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text,
        provedBy: provers.get(`${id}#${ac}`) ?? [],
      }));
    tasks.push({
      id,
      title: task?.title ?? null,
      status: task?.status ?? null,
      parent: task?.parentId ?? null,
      criteria: criteria.slice(0, MAX_CRITERIA),
      ...(criteria.length > MAX_CRITERIA && { more: criteria.length - MAX_CRITERIA }),
    });
  }
  const views = [...[...plans.values()].map((plan) => planView(plan)), ...gonePlans.values()];
  return engineSuccess({
    project: readDeclaredProjectIdentity(projectRoot)?.name ?? basename(projectRoot),
    asked,
    tasks,
    goals: traced,
    plans: views.map((view) => ({
      ...view,
      goals: traced.filter((goal) => goal.plans.includes(view.ref)).map(({ goal }) => goal),
    })),
    ...(unread.length > 0 && { unread }),
  });
}
