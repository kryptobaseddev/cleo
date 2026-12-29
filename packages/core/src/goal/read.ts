/**
 * Goal reads a host serves (T16332): the status without check output, the run's
 * progress and one drafted contract. Read-only.
 *
 * @task T16332
 */

import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { EngineResult } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  GoalDraftShowResult,
  GoalListParams,
  GoalListResult,
  GoalProgressResult,
  GoalStatusResult,
} from '@cleocode/contracts/operations/goal';
import { getProjectRoot } from '../paths.js';
import { projectGoalReader } from './runtime.js';
import { draftedGoals, goalContractPath, goalStatus } from './status.js';

const PROJECT_LIMIT = 25;
const goalId = /^[a-z0-9][a-z0-9-]*$/;
// The runtime also reads projects created by other harnesses. Reject unknown state text.
const liveStates = new Set([
  'running',
  'waiting',
  'verifying',
  'paused',
  'blocked',
  'needs_review',
  'budget_limited',
  'backstop_limited',
]);

// Enumerate names only. The installed goal runtime owns state and precedence across layouts.
function projectFolders(root: string) {
  const config = join(root, '.cleo/goal-store.json');
  let active = '.cleo/goals';
  if (lstatSync(config, { throwIfNoEntry: false })) {
    if (realpathSync(config) !== config) throw Error('Linked goal settings');
    const settings = JSON.parse(readFileSync(config, 'utf8'));
    if (settings.goalsDir !== undefined) active = settings.goalsDir.trim();
  }
  if (
    !active ||
    isAbsolute(active) ||
    active.split(/[\\/]/).some((s) => ['..', '.git', 'node_modules'].includes(s))
  )
    throw Error('Invalid goal store');
  const folders = new Map<string, string>();
  for (const dir of new Set([join(root, active), join(root, '.opencode/goals')])) {
    if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
    if (dir === root || realpathSync(dir) !== dir) throw Error('Linked goal store');
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.isSymbolicLink()) throw Error('Linked goal directory');
      if (!item.isDirectory() || !goalId.test(item.name)) continue;
      const folder = join(dir, item.name);
      const files = readdirSync(folder, { withFileTypes: true });
      if (files.some((file) => file.isSymbolicLink())) throw Error('Linked goal file');
      // A draft has no live run. Asking for its status would also search the archive.
      if (!folders.has(item.name) && files.some((file) => file.name === 'run.json'))
        folders.set(item.name, folder);
    }
  }
  return folders;
}

// A project read must never start a CLI or ask the host session for its task rollup.
const skipRollup = {
  task: () => null,
  children: () => null,
  sagaMembers: () => null,
  rollup: () => null,
};

/** List live goals in one project without a session, evidence, paths or command output. */
export async function listProjectGoals(
  opts: GoalListParams & {
    projectRoot?: string;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<EngineResult<GoalListResult>> {
  const missing = () =>
    engineError<GoalListResult>('E_NOT_FOUND', 'No such goal in this project', {
      exitCode: ExitCode.NOT_FOUND,
    });
  if (opts.slug !== undefined && !goalId.test(opts.slug)) return missing();
  try {
    const root = realpathSync(opts.projectRoot ?? getProjectRoot());
    const folders = projectFolders(root);
    if (opts.slug !== undefined && !folders.has(opts.slug)) return missing();
    const read = await projectGoalReader(opts.env);
    if (!read)
      return engineError(
        'E_GOAL_RUNTIME_MISSING',
        'Project goals require the in-process goal runtime',
        { exitCode: ExitCode.DEPENDENCY_ERROR },
      );
    const live = await read(root, { env: {}, cleo: skipRollup });
    if (live.schemaVersion !== 1) throw Error('Incompatible goal runtime');
    const goals: GoalListResult['goals'] = [];
    let total = 0;
    for (const slug of opts.slug === undefined ? [...folders.keys()].sort() : [opts.slug]) {
      const row = await read(root, { slug, env: {} });
      if (row.schema !== 'open-goal.status/v1' || row.slug !== slug)
        throw Error('Inconsistent goal status');
      if (row.state === 'finished') continue;
      if (row.state !== 'live' || !row.status || !liveStates.has(row.status) || !row.runId)
        throw Error('Invalid run state');
      total++;
      if (goals.length >= PROJECT_LIMIT) continue;
      const selected =
        live.goal === slug && live.runId === row.runId && live.updatedAt === row.updatedAt;
      let title = selected ? live.title : null;
      if (!title) {
        const path = join(folders.get(slug)!, 'goal.yaml');
        if (lstatSync(path, { throwIfNoEntry: false })) {
          const { parse } = await import('yaml');
          title = parse(readFileSync(path, 'utf8'))?.title;
        }
      }
      const agent = row.provenance?.agent;
      goals.push({
        slug,
        title:
          typeof title === 'string' && title.length <= 80 && !/[\\/\r\n|;$&]/.test(title)
            ? title
            : slug,
        state: row.status,
        progress: selected ? { proven: live.proven, total: live.total } : null,
        harness:
          typeof row.harness === 'string' && /^[\w.-]{1,64}$/.test(row.harness)
            ? row.harness
            : null,
        agent:
          typeof agent === 'string' && /^[\w.@-]{1,96}$/.test(agent) && !agent.startsWith('ses_')
            ? agent
            : null,
      });
    }
    return engineSuccess<GoalListResult>({
      view: 'project',
      total,
      truncated: total > goals.length,
      goals,
    });
  } catch {
    return engineError('E_GOAL_RUNTIME_FAILED', 'The project goal store could not be read', {
      exitCode: ExitCode.DEPENDENCY_ERROR,
    });
  }
}

/**
 * {@link goalStatus} for a host: only the fields the contract lists. Left out are
 * each criterion's `detail` and the verdict's `lines`, which can quote check output,
 * and whatever else the runtime reports, such as the harness session a run is bound
 * to. `cleo goal status` keeps them all.
 *
 * @param opts - Project root, a task to filter by, and the environment.
 * @returns The report, or the runtime's refusal.
 */
export async function hostedGoalStatus(
  opts: {
    projectRoot?: string;
    taskId?: string;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<EngineResult<GoalStatusResult>> {
  const status = await goalStatus(opts);
  if (!status.success) return status;
  const { live, ...report } = status.data;
  if (!live) return engineSuccess({ ...report, live });
  return engineSuccess({
    ...report,
    live: {
      schemaVersion: live.schemaVersion,
      goal: live.goal,
      runId: live.runId,
      title: live.title,
      status: live.status,
      harness: live.harness,
      refusal: live.refusal,
      priority: live.priority,
      turn: live.turn,
      reason: live.reason,
      criteria: live.criteria.map(({ id, statement, status, essential, invariant, by }) => ({
        id,
        statement,
        status,
        essential,
        invariant,
        by,
      })),
      proven: live.proven,
      total: live.total,
      budget: live.budget,
      verdict: live.verdict && { passed: live.verdict.passed, turn: live.verdict.turn },
      blocker: live.blocker,
      updatedAt: live.updatedAt,
    },
  });
}

/** Run states with no next step. */
const ENDED: readonly string[] = ['complete', 'failed', 'aborted', 'superseded'];

/**
 * The run {@link goalStatus} reports, cut to its progress: the tasks it serves,
 * each criterion's state and the first one still open.
 *
 * @param opts - Project root, a task to filter by, and the environment.
 * @returns The progress, or the runtime's refusal.
 */
export async function goalProgress(
  opts: {
    projectRoot?: string;
    taskId?: string;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<EngineResult<GoalProgressResult>> {
  const status = await goalStatus(opts);
  if (!status.success) return status;
  const { runtime, live, goals } = status.data;
  if (!live?.goal) return engineSuccess({ runtime, run: null });
  const open = ENDED.includes(live.status)
    ? undefined
    : live.criteria.find((c) => c.essential && c.status !== 'pass');
  return engineSuccess({
    runtime,
    run: {
      goal: live.goal,
      runId: live.runId,
      title: live.title,
      status: live.status,
      reason: live.reason,
      harness: live.harness?.name ?? null,
      tasks: goals.find((g) => g.slug === live.goal)?.tasks ?? [],
      turn: live.turn,
      proven: live.proven,
      total: live.total,
      criteria: live.criteria.map(({ id, statement, status, essential, invariant }) => ({
        id,
        statement,
        status,
        essential,
        invariant,
      })),
      next: open?.id ?? null,
      budgetRatio: live.budget.ratio,
      blocker: live.blocker?.reason ?? null,
      updatedAt: live.updatedAt,
    },
  });
}

/**
 * One drafted goal's contract, by slug.
 *
 * The slug is matched against the goal directories, never joined into a path,
 * and a `goal.yaml` linked from outside `.opencode/goals` is not read.
 *
 * @param opts - The slug and the project root.
 * @returns The contract with its lock and issues, or `E_NOT_FOUND`.
 */
export async function goalDraftShow(opts: {
  slug: string;
  projectRoot?: string;
}): Promise<EngineResult<GoalDraftShowResult>> {
  const root = realpathSync(opts.projectRoot ?? getProjectRoot());
  const entry = (await draftedGoals(root)).find((g) => g.slug === opts.slug);
  const path = entry && goalContractPath(root, entry.slug);
  if (!entry || !path) {
    // @sync-invariant none:input-shape no drafted goal has this slug; nothing is written
    return engineError('E_NOT_FOUND', `No drafted goal named '${opts.slug}'`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: 'cleo goal status',
    });
  }
  const { parseContract } = await import('./contract/parse.js');
  const { contract, issues, lock } = parseContract(readFileSync(path, 'utf8'), {
    slug: entry.slug,
    projectRoot: root,
  });
  return engineSuccess({
    slug: entry.slug,
    tasks: entry.tasks,
    lock,
    contract: contract ?? null,
    issues,
  });
}
