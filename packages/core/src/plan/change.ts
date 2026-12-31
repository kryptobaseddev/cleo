/**
 * Whether the plan of a running goal was edited after the goal started (T16617, proof table row
 * R4). Read-only: the goal, its criteria and its proofs stay as they are.
 *
 * Every import is loaded on demand: `cleo show` and `cleo goal status` ask this only for a task
 * with a plan, and their start-up graph has no room (gate 39).
 *
 * @task T16617
 */

import type { GoalPlanLink, PlanChange } from '@cleocode/contracts';

/** What is needed of a goal run. */
export interface PlannedRun {
  /** Tasks the goal serves; their plans and those of the tasks above them are its plans. */
  readonly tasks: readonly string[];
  /** Start of the run, epoch milliseconds. */
  readonly startedAt: number;
  /** Its criteria in order. */
  readonly criteria: readonly { readonly status: string }[];
  /** The plans its goal was made from, each with that version; then only they count (T16618). */
  readonly plans?: readonly GoalPlanLink[];
}

/**
 * Compare each plan of a goal with the version the goal was made from. A goal that names no plan has
 * those of its tasks, compared with the version that was current when its run started.
 *
 * @param projectRoot - Project root.
 * @param run - The run.
 * @returns The newest change, or null when no plan was edited since.
 */
export async function planChangeOf(
  projectRoot: string,
  run: PlannedRun,
): Promise<PlanChange | null> {
  const links = run.plans ?? [];
  if (run.tasks.length === 0 || (run.startedAt <= 0 && links.length === 0)) return null;
  const { createAttachmentStore } = await import('../store/attachment-store.js');
  const { listConduitAttachmentVersions, resolveConduitDocUid } = await import(
    '../store/conduit-doc-history.js'
  );
  const store = createAttachmentStore();
  const changes: PlanChange[] = [];
  const seen = new Set<string>();
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const owners = new Set(run.tasks);
  for (const id of run.tasks) {
    const parent = (await accessor.loadSingleTask(id))?.parentId;
    if (parent) owners.add(parent);
  }
  for (const ownerId of owners) {
    for (const row of await store.listAllInProject(projectRoot, {
      type: 'plan',
      ownerId,
    })) {
      const { slug } = row;
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const link = links.find(({ ref }) => ref === slug);
      if (links.length > 0 && !link) continue;
      const uid = await resolveConduitDocUid(projectRoot, slug);
      const versions = uid === null ? [] : await listConduitAttachmentVersions(projectRoot, uid);
      versions.sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || a.versionNumber - b.versionNumber,
      );
      // A doc older than its history gets its first version at the first edit; its bytes are older.
      const dated = await Promise.all(
        versions.map(async (version, index) => {
          const bytes = await store.get(version.contentHash, projectRoot).catch(() => null);
          const born = index === 0 ? bytes?.metadata.createdAt : undefined;
          const at = born && born < version.createdAt ? born : version.createdAt;
          return { version, bytes, at: Date.parse(at) };
        }),
      );
      const { planSha } = await import('../docs/open-plans.js');
      const sha256 = await planSha(projectRoot, row);
      const from =
        dated.findLast(({ version }) => version.contentHash === link?.version) ??
        dated.findLast(({ at }) => at <= run.startedAt);
      const to = dated.findLast(({ version }) => version.contentHash === sha256);
      if (!from || !to || from.version.contentHash === sha256) continue;
      if (!from.bytes || !to.bytes)
        // @sync-invariant none:input-shape a read that cannot compare; nothing is written
        throw new Error(`a version of plan ${slug} has no text here`);
      const { nextStepAfterEdit, planSteps } = await import('./steps.js');
      changes.push({
        plan: slug,
        from: from.version.uid ?? from.version.id,
        to: to.version.uid ?? to.version.id,
        at: to.version.createdAt,
        next: nextStepAfterEdit(
          planSteps(from.bytes.bytes.toString('utf8')),
          planSteps(to.bytes.bytes.toString('utf8')),
          run.criteria.map(({ status }) => ({ proven: status === 'pass' })),
        ),
        read: `cleo plan ${slug}`,
      });
    }
  }
  return changes.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
}

/**
 * {@link planChangeOf} for the open goals that serve a task.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task.
 * @returns The newest change, or null without an open goal or an edit.
 */
export async function taskPlanChange(
  projectRoot: string,
  taskId: string,
): Promise<PlanChange | null> {
  const { realpathSync } = await import('node:fs');
  const { draftedGoals } = await import('../goal/status.js');
  const root = realpathSync(projectRoot);
  const drafts = (await draftedGoals(root)).filter((goal) => goal.tasks.includes(taskId));
  if (drafts.length === 0) return null;
  const { openGoals } = await import('../goal/current.js');
  const open = await openGoals(root);
  const changes: PlanChange[] = [];
  for (const { slug, tasks, plans } of drafts) {
    const run = open.find((goal) => goal.slug === slug && !goal.inHarness)?.run;
    const change = run && (await planChangeOf(root, { ...run, tasks, plans }));
    if (change) changes.push(change);
  }
  return changes.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
}

/**
 * Run a check for an edited plan. One that cannot be read is said, never taken for "no change".
 *
 * @param check - {@link planChangeOf} or {@link taskPlanChange}.
 * @returns The change, null without one, or the reason it was not checked.
 */
export async function checkedPlanChange(
  check: () => Promise<PlanChange | null>,
): Promise<{ change: PlanChange | null; unread?: string }> {
  try {
    return { change: await check() };
  } catch (error) {
    const unread = error instanceof Error ? error.message : String(error);
    const { pushWarning } = await import('../output.js');
    pushWarning({
      // @sync-invariant none:input-shape a note on a read; it refuses nothing
      code: 'W_PLAN_NOT_CHECKED',
      message: `Not checked whether the plan changed since the goal started: ${unread}`,
    });
    return { change: null, unread };
  }
}
