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
import {
  isStartable,
  linkTo,
  planByRef,
  planLinks,
  plansOfTask,
  planView,
} from '../docs/plan-goal.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { copyGoalsNow } from './copy-stamp.js';
import { draftGoal } from './draft.js';
import { goalsOfPlan, goalTasks, type ReadGoal, readGoals } from './trace.js';

/** Run states after which a plan may get another goal. */
const OVER: ReadonlySet<string> = new Set(['complete', 'aborted', 'superseded', 'failed']);

/**
 * Draft the goal of a plan, or show the one it has.
 *
 * @param projectRoot - Project root.
 * @param what - A task that owns one plan, or the plan's slug or document id.
 * @returns The goal and the command that goes on, or why there is none.
 */
export async function startPlan(
  projectRoot: string,
  what: string,
): Promise<EngineResult<PlanStartResult>> {
  const root = realpathSync(projectRoot);
  const asked = /^t\d+$/i.test(what) ? what.toUpperCase() : null;
  const named = asked ? null : await planByRef(root, what);
  const found = asked ? await plansOfTask(root, asked) : named ? [named] : [];
  const [plan] = found;
  if (!plan) {
    // @sync-invariant none:input-shape no such plan; nothing is written
    return engineError('E_NOT_FOUND', asked ? `${asked} has no plan` : `No plan ${what}`, {
      exitCode: ExitCode.NOT_FOUND,
      fix: asked ? `cleo goal draft ${asked}` : `cleo docs query "${what}" --type plan`,
    });
  }
  if (found.length > 1) {
    // @sync-invariant none:input-shape the caller names one plan; nothing is written
    return engineError(
      'E_PLAN_AMBIGUOUS',
      `${asked} has several plans: ${found.map(({ title, ref }) => `${title} (${ref})`).join(', ')}`,
      { exitCode: ExitCode.VALIDATION_ERROR, fix: `cleo plan start ${plan.ref}` },
    );
  }
  if (!isStartable(plan)) {
    const waits = plan.state === 'proposed';
    // @sync-invariant none:input-shape the state of the plan forbids it; nothing is written
    return engineError(
      'E_PLAN_NOT_STARTABLE',
      waits
        ? `${plan.title} (${plan.ref}) is proposed and waits for the owner's yes`
        : `${plan.title} (${plan.ref}) is ${plan.state}`,
      { exitCode: ExitCode.VALIDATION_ERROR, fix: `cleo docs fetch ${plan.ref}` },
    );
  }
  const task = asked ?? plan.tasks[0];
  if (!task) {
    // @sync-invariant none:input-shape a plan without a task has no criteria; nothing is written
    return engineError('E_PLAN_WITHOUT_TASK', `No task owns ${plan.title} (${plan.ref})`, {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: `cleo docs fetch ${plan.ref}`,
    });
  }

  const open = async (): Promise<ReadGoal | undefined> =>
    (await goalsOfPlan(root, plan, (await readGoals(root)).goals)).find(
      ({ run }) => !OVER.has(run?.status ?? 'draft'),
    );
  const answer = async (goal: ReadGoal, created: boolean) => {
    const { slug, run, contract } = goal;
    const gap = created ? await copyGoalsNow(root) : null;
    const made = planLinks(contract.meta).find(({ ref }) => ref === plan.ref);
    return engineSuccess<PlanStartResult>({
      goal: slug,
      created,
      status: run?.status ?? 'draft',
      plan: planView(plan, made),
      task: goalTasks(goal).includes(task) ? task : (goalTasks(goal)[0] ?? task),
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
  return other ? answer(other, false) : drafted;
}
