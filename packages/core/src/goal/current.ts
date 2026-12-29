/**
 * The goals of a project that are still open, and the one to show first (T16589).
 *
 * A goal and its run are two things: a goal stays current until it is met, given up
 * or replaced, also when its run is used up. The working files decide the state of
 * a run; the stored copy speaks only where they are gone.
 *
 * @module @cleocode/core/goal/current
 * @task T16589
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GoalKind, GoalRunCopy } from '@cleocode/contracts';
import { GOAL_RUN_STATES, RESUME_GOAL_BYTES } from '@cleocode/contracts/goal-runtime.js';
import type { ResumeGoal } from '@cleocode/contracts/resume.js';
import { sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { getLogger } from '../logger.js';
import { resolveStoreCleoDir } from '../paths.js';
import { tasksGoal } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { goalFolders } from './copy-stamp.js';
import { archiveDirectories } from './draft-paths.js';
import { goalStalledSince, isGoalMoving } from './driver.js';
import { contractOf, endsGoal, readRun, runCopy } from './run-file.js';
import { readGoalTurns } from './runtime.js';

/** A goal that is not met, given up or replaced, with its newest run. */
export interface OpenGoal {
  /** The goal's id. */
  readonly slug: string;
  /** Its newest run. */
  readonly runId: string;
  /** Its title. */
  readonly title: string | null;
  /** The run: from the working files, or from the store when they are gone. */
  readonly run: GoalRunCopy;
  /** Checkout that holds, or held, the files. */
  readonly root: string;
  /** Goal folder from `root`. */
  readonly dir: string;
  /** Why only the stored copy speaks; absent when the working files do. */
  readonly files?: 'missing' | 'unreadable';
  /** Engine revision of the stored copy, `null` without one. */
  readonly storedRevision: number | null;
}

interface StoredRun {
  readonly slug: string;
  readonly runId: string;
  readonly title: string | null;
  readonly root: string;
  readonly dir: string;
  readonly run: GoalRunCopy;
  readonly over: boolean;
}

/** Every stored run by goal and run id. Without a store, or with one that cannot be read: none. */
async function storedRuns(root: string): Promise<ReadonlyMap<string, StoredRun>> {
  const runs = new Map<string, StoredRun>();
  try {
    if (!existsSync(join(resolveStoreCleoDir(root), 'cleo.db'))) return runs;
    const db = (await getDb(root)) as NodeSQLiteDatabase;
    const rows = db
      .select({
        kind: jsonbText<GoalKind>(sql`${tasksGoal.goalKind}`),
        title: tasksGoal.title,
        status: tasksGoal.status,
        run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
      })
      .from(tasksGoal)
      .all();
    for (const { kind, title, status, run } of rows) {
      if (kind.kind !== 'contract' || kind.runId === null || run === null) continue;
      const over =
        (status !== 'active' && status !== 'paused') || kind.rootKind.endsWith('archive');
      const { slug, runId, dir } = kind;
      runs.set(`${slug}:${runId}`, { slug, runId, title, root: kind.root, dir, run, over });
    }
  } catch (error) {
    getLogger('goal').warn({ err: error }, 'stored goals not read; the goal files still are');
  }
  return runs;
}

/**
 * The open goals of a project, the one with the newest activity first. A draft
 * that never ran is no open goal, and neither is an earlier run of the same goal.
 *
 * @param root - Real path of the project root.
 * @returns One entry per goal.
 */
export async function openGoals(root: string): Promise<OpenGoal[]> {
  const archives = await archiveDirectories(root);
  const stored = await storedRuns(root);
  const newest = new Map<string, OpenGoal & { readonly over: boolean }>();
  const add = (goal: OpenGoal & { readonly over: boolean }): void => {
    const held = newest.get(goal.slug);
    if (!held || held.run.startedAt < goal.run.startedAt) newest.set(goal.slug, goal);
  };
  const onDisk = (at: string, slug: string, dir: string, archived: boolean) => {
    const run = readRun(join(at, dir));
    if (!run) return null;
    const { runId } = run;
    const row = stored.get(`${slug}:${runId}`);
    // An end the runtime only explains in its export is known from the stored copy.
    const endedBy = run.status === row?.run.status ? row.run.endedBy : null;
    const copy = runCopy(run, undefined, row?.run ?? null, endedBy);
    add({
      slug,
      runId,
      title: run.title ?? row?.title ?? null,
      run: copy,
      root: at,
      dir,
      storedRevision: row?.run.engineRevision ?? null,
      over: archived || endsGoal(copy),
    });
    return `${slug}:${runId}`;
  };
  const seen = new Set<string | null>();
  for (const { slug, dir } of await goalFolders(root))
    seen.add(onDisk(root, slug, dir, archives.includes(dirname(join(root, dir)))));
  for (const [id, { over, ...row }] of stored) {
    if (seen.has(id)) continue;
    // Another checkout of the project can hold the files.
    const folder = join(row.root, row.dir);
    const there = readRun(folder);
    if (there?.runId === row.runId) {
      onDisk(row.root, row.slug, row.dir, over);
      continue;
    }
    const files = !there && existsSync(join(folder, 'run.json')) ? 'unreadable' : 'missing';
    add({ ...row, files, storedRevision: row.run.engineRevision, over });
  }
  return [...newest.values()]
    .filter(({ over }) => !over)
    .map(({ over: _over, ...goal }) => goal)
    .sort((a, b) => b.run.updatedAt - a.run.updatedAt);
}

const isUsedUp = ({ run }: OpenGoal): boolean =>
  run.status === 'budget_limited' || run.status === 'backstop_limited';

/** Why nobody drives a goal, or `undefined` when its run may still be driven. */
function undriven(goal: OpenGoal): string | undefined {
  if (goal.files) return `stored, files ${goal.files}, nobody drives it`;
  if (isUsedUp(goal)) return 'its run is used up, nobody drives it';
  if (goal.run.status === 'failed') return 'its run failed, nobody drives it';
  if (goal.run.status === 'aborted') return 'its session was deleted, nobody drives it';
  return undefined;
}

/** The other open goals in a few words, with the command that lists them. */
function countOthers(others: readonly OpenGoal[]): string | undefined {
  const [first] = others;
  if (!first) return undefined;
  const usedUp = others.filter(isUsedUp).length;
  const [goals, runs] =
    others.length === 1
      ? ['goal', 'run used up']
      : ['goals', `${usedUp} run${usedUp === 1 ? '' : 's'} used up`];
  return `${others.length} other open ${goals}${usedUp ? `, ${runs}` : ''}: cleo goal status --open`;
}

/** Criterion texts for a run the store does not hold yet, from its own locked contract. */
function withStatements(goal: OpenGoal): GoalRunCopy {
  if (goal.files || goal.run.criteria.every(({ statement }) => statement)) return goal.run;
  const folder = join(goal.root, goal.dir);
  const run = readRun(folder);
  const contract = contractOf(goal.root, goal.slug, run, (path) => {
    const file = join(folder, path);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  });
  return contract ? runCopy(run, contract, null, goal.run.endedBy) : goal.run;
}

/** One open goal as `cleo goal status --open` lists it. */
export interface OpenGoalRow {
  /** The goal's id. */
  readonly goal: string;
  /** Its newest run. */
  readonly runId: string;
  /** Its title. */
  readonly title: string | null;
  /** The runtime's state of the run, or `files-missing` when only the stored copy is left. */
  readonly status: string;
  /** Why nobody drives it, when that is so. */
  readonly state?: string;
  /** Harness that holds the run. */
  readonly harness: string | null;
  /** Criteria that hold. */
  readonly proven: number;
  /** Criteria in all. */
  readonly total: number;
  /** Last activity, epoch milliseconds. */
  readonly updatedAt: number;
  /** Checkout that holds, or held, its files. */
  readonly root: string;
}

/**
 * Every open goal of a project, the one with the newest activity first.
 *
 * @param projectRoot - Project root.
 * @returns One row per goal.
 */
export async function listOpenGoals(projectRoot: string): Promise<OpenGoalRow[]> {
  return (await openGoals(realpathSync(projectRoot))).map((goal) => {
    const { slug, runId, title, run, root, files } = goal;
    const state = undriven(goal);
    return {
      goal: slug,
      runId,
      title,
      status: files ? 'files-missing' : run.status,
      ...(state !== undefined && { state }),
      harness: run.harness,
      proven: run.criteria.filter(({ status }) => status === 'pass').length,
      total: run.criteria.length,
      updatedAt: run.updatedAt,
      root,
    };
  });
}

type ShownGoal = Extract<ResumeGoal, { runId: string }>;

/**
 * The current goal as briefing and resume show it, within their byte limit. What
 * does not fit is left out whole, the least needed part first.
 *
 * @param root - Real path of the project root.
 * @param env - Environment for the runtime lookup.
 * @returns The goal, or `null` when none is open.
 */
export async function currentGoal(
  root: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ResumeGoal | null> {
  const [goal, ...rest] = await openGoals(root);
  if (!goal) return null;
  const read = 'cleo goal status';
  const { slug, runId, title } = goal;
  const run = withStatements(goal);
  const status = goal.files
    ? 'files-missing'
    : GOAL_RUN_STATES.find((known) => known === run.status);
  if (!status) return { status: 'unknown', read };

  const counts = new Map<string, number>();
  for (const { status: state } of run.criteria) counts.set(state, (counts.get(state) ?? 0) + 1);
  const why = undriven(goal);
  const ended = status === 'failed' || status === 'aborted';
  const first = ended ? undefined : run.criteria.find((row) => row.status !== 'pass');
  const next = first && { id: first.id, status: first.status };
  const others = countOthers(rest);
  const stalledSince =
    !why && isGoalMoving(run.status)
      ? goalStalledSince(run.status, await readGoalTurns(goal.root, slug, runId, env, 500))
      : null;

  let shown: ShownGoal = {
    status,
    goal: slug,
    runId,
    proven: counts.get('pass') ?? 0,
    total: run.criteria.length,
    counts: Object.fromEntries(counts),
    updatedAt: run.updatedAt,
    read,
  };
  const fits = (candidate: ShownGoal): boolean =>
    Buffer.byteLength(JSON.stringify(candidate)) <= RESUME_GOAL_BYTES;
  if (!fits(shown)) return { status: 'unknown', read };
  // In order of need. A prefix of the criteria would hide unproven work: all of them or none.
  const parts: (Partial<ShownGoal> | false | undefined)[] = [
    why !== undefined && { state: why },
    why !== undefined &&
      goal.files !== 'unreadable' && {
        continue: `cleo goal ${ended ? 'start' : 'resume'} ${slug}`,
      },
    title !== null && { title },
    next && { next },
    run.harness !== null && { harness: run.harness },
    stalledSince !== null && { stalledSince },
    others !== undefined && { others },
    next && !!first?.statement && { next: { ...next, statement: first.statement } },
    !ended && run.next !== null && { step: run.next },
    { byCriterion: Object.fromEntries(run.criteria.map((row) => [row.id, row.status])) },
    { selection: ended ? 'latest-finished' : why ? 'latest-open' : 'latest-live' },
  ];
  for (const part of parts) {
    const candidate = part ? { ...shown, ...part } : shown;
    if (fits(candidate)) shown = candidate;
  }
  return shown;
}
