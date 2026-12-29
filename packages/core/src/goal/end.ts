/**
 * `cleo goal end`: give an open goal up, whoever set it and wherever it ran (T16589).
 *
 * The end is CLEO's own record in the store, with who and when. No goal file and no
 * session of a harness changes, so a run that goes on afterwards is open again.
 *
 * @module @cleocode/core/goal/end
 * @task T16589
 */

import { realpathSync } from 'node:fs';
import type { GoalRunCopy } from '@cleocode/contracts';
import {
  type EngineResult,
  engineError,
  engineSuccess,
} from '@cleocode/contracts/engine-result.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { getLogger } from '../logger.js';
import { resolveAgentIdFromEnv, resolveSessionIdFromEnv } from '../sessions/session-id.js';
import { tasksGoal } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';
import { copyGoalsNow } from './copy-stamp.js';
import { openGoals, undriven } from './current.js';
import { chooseGoal } from './resume.js';

/** The end of a goal as the store keeps it. */
export type GoalEnd = NonNullable<GoalRunCopy['ended']>;

/** Write a changed run into its row. */
// @sync-invariant none:local-only a goal's rows, and their count of changes, stay on this device
function saveRun(
  tx: Pick<NodeSQLiteDatabase, 'update'>,
  id: string,
  run: GoalRunCopy,
  more: Partial<typeof tasksGoal.$inferInsert> = {},
): void {
  tx.update(tasksGoal)
    .set({
      run,
      revision: sql`${tasksGoal.revision} + 1`,
      updatedAt: new Date().toISOString(),
      ...more,
    })
    .where(eq(tasksGoal.idempotencyKey, id))
    .run();
}

/**
 * End an open goal. One that a run still drives is refused: the runtime stops its own runs.
 *
 * @param projectRoot - Directory the caller works in.
 * @param options - The goal, its folder when two checkouts have it, and why it ends.
 * @returns Who ended it and when, or why nothing changed.
 */
export async function endGoal(
  projectRoot: string,
  options: { readonly slug: string; readonly folder?: string; readonly reason?: string },
): Promise<EngineResult<{ readonly goal: string } & GoalEnd>> {
  const root = realpathSync(projectRoot);
  const chosen = chooseGoal(await openGoals(root), root, 'end', options);
  if (!chosen.success) return chosen;
  const goal = chosen.data;
  if (undriven(goal) === undefined) {
    // @sync-invariant none:local-only the runtime owns a run that is driven; nothing is written
    return engineError(
      'E_GOAL_DRIVEN',
      `${goal.slug} was not ended: its run is ${goal.run.status}, held by ${goal.run.harness ?? 'a harness'}`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Pause it in its session, then cleo-goal archive ${goal.slug} --abort`,
      },
    );
  }
  // The end is kept beside the full text, so the goal must be stored first.
  const gap = goal.storedRevision === null ? await copyGoalsNow(goal.root) : null;
  const session = resolveSessionIdFromEnv();
  const ended: GoalEnd = {
    by: resolveAgentIdFromEnv() ?? (session ? `session ${session}` : 'somebody without a session'),
    at: Date.now(),
    reason: options.reason ?? null,
    revision: goal.run.engineRevision,
  };
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  const done = db.transaction(
    // @sync-invariant none:local-only a goal's rows stay on this device
    (tx) => {
      const row = tx
        .select({ run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`) })
        .from(tasksGoal)
        .where(eq(tasksGoal.idempotencyKey, goal.id))
        .get();
      if (!row?.run) return false;
      saveRun(tx, goal.id, { ...row.run, ended }, { status: 'abandoned', pausedReason: null });
      return true;
    },
    { behavior: 'immediate' },
  );
  if (done) return engineSuccess({ goal: goal.slug, ...ended });
  // @sync-invariant none:local-only the store does not hold the goal; nothing is written
  return engineError('E_GOAL_NOT_STORED', `${goal.slug} was not ended: ${gap ?? 'not stored'}`, {
    exitCode: ExitCode.GENERAL_ERROR,
    fix: 'cleo goal store',
  });
}

/**
 * Note that a resume named the goals ended before it, so that the next one does not.
 *
 * @param projectRoot - Project root.
 * @param before - When that resume started; a later end is still news.
 */
export async function markEndsShown(projectRoot: string, before: number): Promise<void> {
  try {
    const db = (await getDb(projectRoot)) as NodeSQLiteDatabase;
    db.transaction(
      // @sync-invariant none:local-only a goal's rows stay on this device
      (tx) => {
        const rows = tx
          .select({
            id: tasksGoal.idempotencyKey,
            run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`),
          })
          .from(tasksGoal)
          .where(and(eq(tasksGoal.status, 'abandoned'), isNotNull(tasksGoal.run)))
          .all();
        for (const { id, run } of rows)
          if (run?.ended && !run.ended.shown && run.ended.at < before)
            saveRun(tx, id, { ...run, ended: { ...run.ended, shown: true } });
      },
      { behavior: 'immediate' },
    );
  } catch (error) {
    // The next resume names them once more.
    getLogger('goal').warn({ err: error }, 'ended goals not marked as shown');
  }
}
