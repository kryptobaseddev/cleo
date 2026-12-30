/**
 * `cleo plan start`: a goal from a plan, linked both ways (T16618).
 *
 * The goal proves the criteria of the task that owns the plan and keeps the plan in
 * `meta.plan`. It is a draft: `cleo goal start` runs it, with that command's own rules.
 *
 * @task T16618
 */

import { realpathSync } from 'node:fs';
import type { PlanStartResult } from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { copyGoalsNow } from '../goal/copy-stamp.js';
import { draftGoal, goalSlug } from '../goal/draft.js';
import { goalsOfPlan, goalTasks, type ReadGoal, readGoals } from '../goal/trace.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { checkedPlanChange, planChangeOf } from './change.js';
import { linkTo, planByRef, planLinks, planView } from './links.js';
import { readPlan } from './view.js';

/** Run states after which a plan may get another goal. */
const OVER: ReadonlySet<string> = new Set(['complete', 'aborted', 'superseded', 'failed']);

/**
 * Draft the goal of a plan, or show the one it has.
 *
 * @param projectRoot - Project root.
 * @param what - The plan as `cleo plan` takes it: its task, its slug or words that name one plan.
 * @returns The goal and the command that goes on, or why there is none.
 */
export async function startPlan(
  projectRoot: string,
  what: string,
): Promise<EngineResult<PlanStartResult>> {
  const root = realpathSync(projectRoot);
  const view = await readPlan(root, what);
  if (!view.success) return view;
  const { ref, title, taskId: task, state, waitsFor } = view.data;
  if (state === 'waiting-for-owner' || state === 'done') {
    const why = state === 'done' ? 'is done' : `waits for ${waitsFor?.what ?? 'the owner'}`;
    // @sync-invariant none:input-shape the state of the plan forbids it; nothing is written
    return engineError('E_PLAN_NOT_STARTABLE', `${title} (${ref}) ${why}`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: waitsFor?.read ?? `cleo plan ${ref}`,
    });
  }
  const plan = await planByRef(root, ref);
  if (!plan || !task) {
    // @sync-invariant none:input-shape a plan without a task has no criteria; nothing is written
    return engineError('E_PLAN_WITHOUT_TASK', `No task owns ${title} (${ref})`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `cleo plan ${ref}`,
    });
  }

  const open = async (): Promise<ReadGoal | undefined> =>
    (await goalsOfPlan(root, plan, (await readGoals(root)).goals)).find(
      ({ run }) => !OVER.has(run?.status ?? 'draft'),
    );
  const answer = async (goal: ReadGoal, created: boolean) => {
    const { slug, run, contract } = goal;
    const gap = created ? await copyGoalsNow(root) : null;
    const { change } = await checkedPlanChange(async () =>
      created
        ? null
        : planChangeOf(root, {
            tasks: goalTasks(goal),
            startedAt: run?.createdAt ?? 0,
            criteria: contract.criteria.map(({ id }) => ({
              status: run?.criteria[id]?.status ?? 'unknown',
            })),
            plans: planLinks(contract.meta),
          }),
    );
    return engineSuccess<PlanStartResult>({
      goal: slug,
      created,
      status: run?.status ?? 'draft',
      plan: planView(plan),
      ...(change && { planChange: change }),
      task,
      criteria: contract.criteria.length,
      next: run ? `cleo goal resume ${slug}` : `cleo goal start ${slug}`,
      ...(gap && { gap }),
    });
  };

  const existing = await open();
  if (existing) return answer(existing, false);
  if ((await (await getTaskAccessor(root)).getAcRows(task)).length === 0) {
    // @sync-invariant none:input-shape a goal needs criteria; nothing is written
    return engineError('E_PLAN_WITHOUT_CRITERIA', `${task} has no acceptance criteria to prove`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `cleo update ${task} --acceptance "<what must be true>"`,
    });
  }
  const drafted = await draftGoal([task], { projectRoot: root, plan: linkTo(plan, task) });
  if (drafted.success)
    return answer({ slug: drafted.data.slug, run: null, contract: drafted.data.contract }, true);
  // Two starts at once: the file is written once, and the second shows that goal.
  const other = await open();
  if (other) return answer(other, false);
  // A task has one goal folder.
  const there = (await readGoals(root)).goals.find(({ slug }) => slug === goalSlug([task]));
  if (!there) return drafted;
  const from = planLinks(there.contract.meta).map((link) => link.ref);
  // @sync-invariant none:input-shape the goal that is there stays; nothing is written
  return engineError(
    'E_PLAN_GOAL_TAKEN',
    `${task} already has goal ${there.slug} (${there.run?.status ?? 'draft'}), made from ${from.length > 0 ? `plan ${from.join(', ')}` : 'no plan'}`,
    { exitCode: ExitCode.VALIDATION_ERROR, fix: `cleo goal status --task ${task}` },
  );
}
