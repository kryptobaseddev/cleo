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
  /** Tasks the goal serves; their plans are its plans. */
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
  for (const ownerId of run.tasks) {
    for (const { slug, metadata } of await store.listAllInProject(projectRoot, {
      type: 'plan',
      ownerId,
    })) {
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const link = links.find(({ ref }) => ref === slug);
      if (links.length > 0 && !link) continue;
      const uid = await resolveConduitDocUid(projectRoot, slug);
      const versions = uid === null ? [] : await listConduitAttachmentVersions(projectRoot, uid);
      // A doc older than its history gets its first version at the first edit; its bytes are older.
      const dated = await Promise.all(
        versions.map(async (version) => {
          const bytes = await store.get(version.contentHash, projectRoot).catch(() => null);
          const born = bytes?.metadata.createdAt ?? version.createdAt;
          const at = born < version.createdAt ? born : version.createdAt;
          return { version, bytes, at: Date.parse(at) };
        }),
      );
      dated.sort((a, b) => a.at - b.at || a.version.versionNumber - b.version.versionNumber);
      const from =
        dated.findLast(({ version }) => version.contentHash === link?.version) ??
        dated.findLast(({ at }) => at <= run.startedAt);
      const to = dated.findLast(({ version }) => version.contentHash === metadata.sha256);
      if (!from?.bytes || !to?.bytes || from.version.contentHash === metadata.sha256) continue;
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
 * The change in one sentence, for the line of a goal.
 *
 * @param change - The change.
 * @returns Which plan, its version, the step to go on with and the command that opens it.
 */
export function planChangeText(change: PlanChange): string {
  const step = change.next === null ? '' : `; next step now: ${change.next}`;
  return `plan ${change.plan} changed at ${change.at} (version ${change.to})${step}: ${change.read}`;
}
