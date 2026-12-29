/**
 * Goal reads a host serves (T16332): the status without check output, the run's
 * progress and one drafted contract. Read-only.
 *
 * @task T16332
 */

import { realpathSync } from 'node:fs';
import type { EngineResult, GoalDraftEntry, GoalStatusReport } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type {
  GoalDraftShowResult,
  GoalProgressResult,
  GoalStatusResult,
} from '@cleocode/contracts/operations/goal';
import { getProjectRoot } from '../paths.js';
import { isStoredDraft, readDraft } from './draft-paths.js';
import { GOAL_PACKAGE } from './runtime.js';
import { draftedGoals, goalStatus } from './status.js';

/**
 * A failed read as a host gets it. The cause can name a path of the host or quote
 * a file or program output, so only `cleo goal status` on the host shows it.
 */
function refusal(
  code = 'E_VALIDATION',
  exitCode: number = ExitCode.VALIDATION_ERROR,
): EngineResult<never> {
  // @sync-invariant none:input-shape this project's goals cannot be read; nothing is written
  return engineError(code, "This project's goals cannot be read", {
    exitCode,
    fix: `On the host, run cleo goal status. If that works, install ${GOAL_PACKAGE}@latest there and unset OCGOAL_CLEO_BIN`,
  });
}

/** {@link goalStatus} without the cause of a failure or anything of a `goal.yaml` a host may not read. */
async function readStatus(
  opts: Parameters<typeof goalStatus>[0],
): Promise<EngineResult<GoalStatusReport>> {
  const status = await goalStatus(opts);
  if (!status.success) return refusal(status.error.code, status.error.exitCode);
  const root = opts?.projectRoot ?? getProjectRoot();
  const goals: GoalDraftEntry[] = [];
  try {
    for (const { slug, title, tasks, problem } of status.data.goals) {
      const shown = !problem && (await isStoredDraft(root, slug));
      goals.push(
        shown
          ? { slug, title, tasks }
          : { slug, title: null, tasks: [], problem: 'goal.yaml cannot be read' },
      );
    }
  } catch {
    return refusal();
  }
  return engineSuccess({ ...status.data, goals });
}

/**
 * {@link goalStatus} for a host: only the fields the contract lists. Left out are
 * each criterion's `detail` and the verdict's `lines`, which can quote check output,
 * the id of the harness session a run is bound to, why a draft cannot be read (it can
 * name a path or quote the file), and whatever else the runtime reports.
 * `cleo goal status` keeps them all.
 *
 * @param opts - Project root, a task to filter by, and the environment.
 * @returns The report, or a refusal without its cause.
 */
export async function hostedGoalStatus(
  opts: {
    projectRoot?: string;
    taskId?: string;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<EngineResult<GoalStatusResult>> {
  const status = await readStatus(opts);
  if (!status.success) return status;
  const { runtime, install, live, goals, continuationWarning } = status.data;
  const report = { runtime, install, goals, continuationWarning };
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
      bound: live.bound && {
        harness: live.bound.harness,
        stops: live.bound.stops,
        seen: live.bound.seen,
      },
      recovery: live.recovery && {
        reason: live.recovery.reason,
        since: live.recovery.since,
        note: live.recovery.note,
        resume: live.recovery.resume,
        abort: live.recovery.abort,
      },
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
 * @returns The progress, or a refusal without its cause.
 */
export async function goalProgress(
  opts: {
    projectRoot?: string;
    taskId?: string;
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): Promise<EngineResult<GoalProgressResult>> {
  const status = await readStatus(opts);
  if (!status.success) return status;
  const { runtime, live, goals, continuationWarning } = status.data;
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
    ...(continuationWarning !== undefined ? { continuationWarning } : {}),
  });
}

/**
 * One drafted goal's contract, by slug.
 *
 * Drafts are looked up as goal start does. The slug is matched against the goal
 * directories before it becomes part of a path, and a `goal.yaml` that links to a
 * file outside the goal stores is not read.
 *
 * @param opts - The slug and the project root.
 * @returns The contract with its lock and issues, or `E_NOT_FOUND`.
 */
export async function goalDraftShow(opts: {
  slug: string;
  projectRoot?: string;
}): Promise<EngineResult<GoalDraftShowResult>> {
  const root = realpathSync(opts.projectRoot ?? getProjectRoot());
  let entry: GoalDraftEntry | undefined;
  let text: string | undefined;
  try {
    entry = (await draftedGoals(root)).find((g) => g.slug === opts.slug);
    if (entry && (await isStoredDraft(root, entry.slug))) text = await readDraft(root, entry.slug);
  } catch {
    return refusal();
  }
  if (!entry || text === undefined) {
    // @sync-invariant none:input-shape no drafted goal has this slug; nothing is written
    return engineError('E_NOT_FOUND', `No drafted goal named '${opts.slug}'`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: 'cleo goal status',
    });
  }
  const { parseContract } = await import('./contract/parse.js');
  const { contract, issues, lock } = parseContract(text, {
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
