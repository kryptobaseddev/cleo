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

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GoalKind, GoalRunCopy } from '@cleocode/contracts';
import { GOAL_RUN_STATES, RESUME_GOAL_BYTES } from '@cleocode/contracts/goal-runtime.js';
import type { ResumeGoal } from '@cleocode/contracts/resume.js';
import { sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { getLogger } from '../logger.js';
import { resolveStoreCleoDir } from '../paths.js';
import { tasksGoal, tasksGoalFile } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { goalFolders } from './copy-stamp.js';
import { archiveDirectories } from './draft-paths.js';
import { goalStalledSince, isGoalMoving } from './driver.js';
import { harnessGoals } from './harness-copy.js';
import { contractOf, endsGoal, readRun, runCopy } from './run-file.js';
import { GOAL_RUNTIME_ABSENT, readGoalTurns, resolveGoalBin } from './runtime.js';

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
  /**
   * Why the stored copy speaks and not the working files; absent when they do.
   * `interrupted`: a restore was killed half way. `not-here`: the store has no file
   * bytes either. `behind`: the files are at an earlier revision than the copy.
   */
  readonly files?: 'missing' | 'unreadable' | 'interrupted' | 'not-here' | 'behind';
  /** Engine revision of files that are `behind`. */
  readonly diskRevision?: number;
  /** Engine revision of the stored copy, `null` without one. */
  readonly storedRevision: number | null;
  /** Set for a goal of the harness itself, which has no files and no run of the runtime. */
  readonly inHarness?: true;
}

interface StoredRun {
  readonly slug: string;
  readonly runId: string;
  readonly title: string | null;
  readonly root: string;
  readonly dir: string;
  readonly run: GoalRunCopy;
  readonly over: boolean;
  readonly hasBytes: boolean;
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
    const withBytes = new Set(
      db
        .selectDistinct({ id: tasksGoalFile.goalId })
        .from(tasksGoalFile)
        .all()
        .map(({ id }) => id),
    );
    for (const { kind, title, status, run } of rows) {
      if (kind.kind !== 'contract' || kind.runId === null || run === null) continue;
      const over =
        (status !== 'active' && status !== 'paused') || kind.rootKind.endsWith('archive');
      const { slug, runId, dir } = kind;
      const id = `${slug}:${runId}`;
      const hasBytes = withBytes.has(id);
      runs.set(id, { slug, runId, title, root: kind.root, dir, run, over, hasBytes });
    }
  } catch (error) {
    getLogger('goal').warn({ err: error }, 'stored goals not read; the goal files still are');
  }
  return runs;
}

/** The goals set in a harness itself, as open goals. Without a store that can be read: none. */
async function openInHarness(root: string): Promise<(OpenGoal & { readonly over: boolean })[]> {
  try {
    if (!existsSync(join(resolveStoreCleoDir(root), 'cleo.db'))) return [];
    return (await harnessGoals(root)).map(({ id, sessionId, text, run, stored }) => ({
      slug: `${run.harness}:${sessionId.slice(0, 8)}`,
      runId: id.slice(id.lastIndexOf(':') + 1),
      title: text,
      run,
      root,
      dir: '',
      storedRevision: stored ? 0 : null,
      inHarness: true as const,
      over: endsGoal(run),
    }));
  } catch (error) {
    getLogger('goal').warn({ err: error }, 'goals set in a harness not read');
    return [];
  }
}

/** Whether a killed import left its traces: the old folder set aside, or the new one half written. */
function restoreInterrupted(
  root: string,
  dir: string,
  slug: string,
  archives: readonly string[],
): boolean {
  const names = (folder: string): string[] => (existsSync(folder) ? readdirSync(folder) : []);
  const stage = new RegExp(`^\\.goal-import-${slug}-\\d+-\\d+$`);
  const aside = new RegExp(`^${slug}-\\d+$`);
  return (
    names(dirname(dirname(join(root, dir)))).some((name) => stage.test(name)) ||
    archives.some((archive) => names(join(archive, '.replaced')).some((name) => aside.test(name)))
  );
}

/**
 * The open goals of a project, the one with the newest activity first. A draft
 * that never ran is no open goal, and neither is a run whose folder is gone once
 * a later run of the same goal exists.
 *
 * @param root - Real path of the project root.
 * @returns One entry per goal, and one per checkout that drives a run of its own.
 */
export async function openGoals(root: string): Promise<OpenGoal[]> {
  const archives = await archiveDirectories(root);
  const stored = await storedRuns(root);
  const found = await openInHarness(root);
  const onDisk = (at: string, slug: string, dir: string, archived: boolean) => {
    const run = readRun(join(at, dir));
    if (!run) return null;
    const { runId } = run;
    const row = stored.get(`${slug}:${runId}`);
    // An end the runtime only explains in its export is known from the stored copy.
    const endedBy = run.status === row?.run.status ? row.run.endedBy : null;
    const read = runCopy(run, undefined, row?.run ?? null, endedBy);
    const behind = row !== undefined && row.run.engineRevision > read.engineRevision;
    const copy = behind ? row.run : read;
    found.push({
      slug,
      runId,
      title: run.title ?? row?.title ?? null,
      run: copy,
      ...(behind && { files: 'behind' as const, diskRevision: read.engineRevision }),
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
  for (const [id, { over, hasBytes, ...row }] of stored) {
    if (seen.has(id)) continue;
    // Another checkout of the project can hold the files.
    const folder = join(row.root, row.dir);
    const there = readRun(folder);
    if (there?.runId === row.runId) {
      onDisk(row.root, row.slug, row.dir, over);
      continue;
    }
    const files =
      !there && existsSync(join(folder, 'run.json'))
        ? 'unreadable'
        : !hasBytes
          ? 'not-here'
          : restoreInterrupted(root, row.dir, row.slug, archives)
            ? 'interrupted'
            : 'missing';
    found.push({ ...row, files, storedRevision: row.run.engineRevision, over });
  }
  const replaced = ({ slug, files, run }: OpenGoal): boolean =>
    files !== undefined &&
    files !== 'behind' &&
    run.startedAt > 0 &&
    found.some((later) => later.slug === slug && later.run.startedAt > run.startedAt);
  return found
    .filter((goal) => !goal.over && !replaced(goal))
    .map(({ over: _over, ...goal }) => goal)
    .sort((a, b) => b.run.updatedAt - a.run.updatedAt);
}

const isUsedUp = ({ run }: OpenGoal): boolean =>
  run.status === 'budget_limited' || run.status === 'backstop_limited';

/** States of a run that somebody may still drive, or that wait for an answer. */
const OPEN_STATES = ['running', 'waiting', 'verifying', 'paused', 'blocked', 'needs_review'];

/** Why nobody drives a goal, or `undefined` when its run may still be driven. */
function undriven(goal: OpenGoal): string | undefined {
  const { files, run } = goal;
  if (goal.inHarness) {
    const unstored = goal.storedRevision === null ? '; not stored: cleo goal store' : '';
    return `judged by ${run.harness} itself${unstored}`;
  }
  if (files === 'behind')
    return `its files are behind: revision ${goal.diskRevision}, stored ${run.engineRevision}`;
  if (files === 'not-here') return 'readable here, its files are on another device or in a backup';
  if (files === 'interrupted') return 'a restore was interrupted, nobody drives it';
  if (files) return `stored, files ${files}, nobody drives it`;
  if (isUsedUp(goal)) return 'its run is used up, nobody drives it';
  if (run.status === 'failed') return 'its run failed, nobody drives it';
  if (run.status === 'aborted') return 'its run was aborted, nobody drives it';
  if (!OPEN_STATES.includes(run.status)) return `its run is ${run.status}, nobody drives it`;
  return undefined;
}

/** The command that continues a goal nobody drives; for an aborted one also the command that ends it. */
function continueWith({ slug, files, run, inHarness }: OpenGoal): string | undefined {
  if (inHarness) return `claude --resume ${run.harnessSessionId}`;
  const finished = run.status === 'aborted' || run.status === 'failed';
  if (files === 'missing' || files === 'interrupted')
    return finished ? undefined : `cleo goal resume ${slug}`;
  if (files) return undefined;
  return finished
    ? `cleo goal start ${slug}; to end it: cleo-goal archive ${slug}`
    : `cleo goal resume ${slug}`;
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
      status: files && files !== 'behind' ? 'files-missing' : run.status,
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
  // Only the list has the full text of a goal the runtime does not know.
  const read = goal.inHarness ? 'cleo goal status --open' : 'cleo goal status';
  const { slug, runId, title } = goal;
  const run = withStatements(goal);
  // A state this CLEO does not know leaves the goal open, and `state` names it.
  const status =
    goal.files && goal.files !== 'behind'
      ? 'files-missing'
      : (GOAL_RUN_STATES.find((known) => known === run.status) ?? 'unrecognized');

  const counts = new Map<string, number>();
  for (const { status: state } of run.criteria) counts.set(state, (counts.get(state) ?? 0) + 1);
  const stopped = undriven(goal);
  const go = stopped && continueWith(goal);
  const present = goal.inHarness || resolveGoalBin(env) !== null;
  const why = present
    ? stopped
    : stopped
      ? `${stopped}; cleo-goal is not on PATH`
      : GOAL_RUNTIME_ABSENT;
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
    go !== undefined && { continue: go },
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
