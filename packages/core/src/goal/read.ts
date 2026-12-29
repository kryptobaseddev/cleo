/**
 * Goal reads a host serves besides `cleo goal status` (T16332): the run's
 * progress and one drafted contract. Read-only.
 *
 * @task T16332
 */

import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineResult } from '@cleocode/contracts';
import { engineError, engineSuccess } from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { GoalDraftShowResult, GoalProgressResult } from '@cleocode/contracts/operations/goal';
import { isWithin } from '../nexus/stored-roots.js';
import { getProjectRoot } from '../paths.js';
import { draftedGoals, goalStatus } from './status.js';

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
 * and a `goal.yaml` linked from outside the project is not read.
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
  const path = entry && realpathSync(join(root, '.opencode', 'goals', entry.slug, 'goal.yaml'));
  if (!entry || !path || !isWithin(root, path)) {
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
