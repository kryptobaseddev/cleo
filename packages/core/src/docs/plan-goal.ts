/**
 * Plans and the goals made from them (T16618).
 *
 * A goal keeps the plan it was made from in `meta.plan` of its contract. That is the only
 * stored link. A goal without one belongs to a plan through the task that owns the plan.
 * A task number a plan only mentions is no link: it may belong to another project (T16629).
 *
 * @task T16618
 */

import type { GoalContract, GoalPlanLink, GoalPlanView } from '@cleocode/contracts';
import { z } from 'zod';
import { createAttachmentStore } from '../store/attachment-store.js';
import { CLOSED_PLAN_STATES, currentPlanRows } from './open-plans.js';

const TASK_ID = /^T\d+$/;

const planLink = z.object({
  ref: z.string().min(1),
  version: z.string(),
  task: z.string(),
  title: z.string(),
});

/** A plan as it is now. */
export interface CurrentPlan {
  /** Its slug, or its document id when it has none. */
  readonly ref: string;
  /** SHA-256 of its text. */
  readonly version: string;
  /** Its first heading, else its summary or name. */
  readonly title: string;
  /** Its lifecycle state. */
  readonly state: string;
  /** Tasks that own it. */
  readonly tasks: readonly string[];
}

/**
 * The plans a contract names in `meta.plan`.
 *
 * @param meta - `meta` of a goal/v1 contract, as parsed.
 * @returns One link per plan; what is not a link is left out.
 */
export function planLinks(meta: { readonly plan?: unknown } | null | undefined): GoalPlanLink[] {
  const plan = meta?.plan;
  return (Array.isArray(plan) ? plan : [plan]).flatMap((one) => planLink.safeParse(one).data ?? []);
}

/**
 * One plan by its slug, also a former one, or its document id.
 *
 * @param projectRoot - Project root.
 * @param ref - The slug or id.
 * @returns The plan as it is now, or `null` when the project has no such plan.
 */
export async function planByRef(projectRoot: string, ref: string): Promise<CurrentPlan | null> {
  const store = createAttachmentStore();
  const named = await store.findBySlug(ref, projectRoot);
  const rows = named ? [] : await store.listAllInProject(projectRoot, { type: 'plan' });
  const unnamed = rows.find(({ metadata }) => metadata.id === ref);
  const found = named ?? unnamed;
  if (found?.type !== 'plan') return null;
  const { metadata, slug, summary, lifecycleStatus: state } = found;
  const refs = await store.listRefs(metadata.id, projectRoot);
  const body = await store.get(metadata.sha256, projectRoot).catch(() => null);
  const heading = body && /^#[ \t]+(\S.*?)[ \t\r]*$/m.exec(body.bytes.toString('utf-8'))?.[1];
  return {
    ref: slug ?? metadata.id,
    version: metadata.sha256,
    title: heading || summary || slug || 'Plan',
    state,
    tasks: refs.flatMap(({ ownerType, ownerId }) =>
      ownerType === 'task' && TASK_ID.test(ownerId) ? [ownerId] : [],
    ),
  };
}

/**
 * The current plans a task owns, the newest first. Superseded, archived and older ones are left out.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @returns The plans; empty when it has none.
 */
export async function plansOfTask(projectRoot: string, taskId: string): Promise<CurrentPlan[]> {
  const filter = { type: 'plan', ownerId: taskId };
  const all = await createAttachmentStore().listAllInProject(projectRoot, filter);
  const plans: CurrentPlan[] = [];
  for (const { slug, metadata } of currentPlanRows(all)) {
    const plan = await planByRef(projectRoot, slug ?? metadata.id);
    if (plan) plans.push(plan);
  }
  return plans;
}

/** The link a goal made from this plan now would keep. */
export const linkTo = (plan: CurrentPlan, task: string): GoalPlanLink => ({
  ref: plan.ref,
  version: plan.version,
  task,
  title: plan.title,
});

/** A plan as a goal or task names it. */
export function planView(plan: CurrentPlan, link?: GoalPlanLink): GoalPlanView {
  const { ref, title, tasks, state, version } = plan;
  return {
    ref,
    title,
    tasks: [...tasks],
    state,
    read: `cleo docs fetch ${ref}`,
    ...(link && link.version !== version && { changed: true }),
  };
}

/** Whether a goal may be made from a plan: nobody follows a closed one, and a proposed one waits. */
export const isStartable = ({ state }: CurrentPlan): boolean =>
  state !== 'proposed' && !CLOSED_PLAN_STATES.has(state);

/**
 * The plans of a goal: those it was made from, else those of its tasks.
 *
 * @param projectRoot - Project root.
 * @param contract - The goal's contract.
 * @returns The plans. One whose document is gone keeps the title the goal has, with state `null`.
 */
export async function plansOfGoal(
  projectRoot: string,
  contract: Pick<GoalContract, 'meta' | 'cleo'>,
): Promise<GoalPlanView[]> {
  const links = planLinks(contract.meta);
  if (links.length === 0) {
    const plans = new Map<string, GoalPlanView>();
    for (const { id } of contract.cleo?.tasks ?? [])
      for (const plan of await plansOfTask(projectRoot, id)) plans.set(plan.ref, planView(plan));
    return [...plans.values()];
  }
  return Promise.all(
    links.map(async (link) => {
      const plan = await planByRef(projectRoot, link.ref);
      if (plan) return planView(plan, link);
      const { ref, title, task } = link;
      return { ref, title, tasks: [task], state: null, read: `cleo docs fetch ${ref}` };
    }),
  );
}
