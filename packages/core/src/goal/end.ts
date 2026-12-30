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
import { TERMINAL_KEY_SOURCES } from '../sessions/terminal-identity.js';
import { tasksGoal } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { resolveBoundSession } from '../store/session-store.js';
import { getDb } from '../store/sqlite.js';
import { copyGoalsNow } from './copy-stamp.js';
import { openGoals, undriven } from './current.js';
import { GOAL_QUIET_MS, isGoalMoving } from './driver.js';
import { chooseGoal } from './resume.js';
import { goalStatusOf, minuteOf } from './run-file.js';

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

/** The CLEO session of the caller, as its harness binds it too; else the harness session. */
async function callerSession(root: string): Promise<string> {
  const bound = await resolveBoundSession(root, undefined, { readOnly: true }).catch(() => null);
  const id = bound?.session.id ?? resolveSessionIdFromEnv();
  if (id) return `session ${id}`;
  const harness = TERMINAL_KEY_SOURCES.find(
    ({ kind, envVar }) => kind === 'provider' && process.env[envVar],
  );
  return harness
    ? `${harness.origin} session ${process.env[harness.envVar]}`
    : 'somebody without a session';
}

/** Who asks, as the store records it. */
export const callerName = async (root: string): Promise<string> =>
  resolveAgentIdFromEnv() ?? (await callerSession(root));

/**
 * End an open goal. One that a run still drives is refused: the runtime stops its own runs.
 * A run that goes on afterwards opens its goal again.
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
  // A paused, blocked or quiet run takes no turn by itself. One that waits is woken.
  const { status, updatedAt } = goal.run;
  const moves =
    status === 'waiting' || (isGoalMoving(status) && Date.now() - updatedAt < GOAL_QUIET_MS);
  if (undriven(goal) === undefined && moves) {
    // @sync-invariant none:local-only the runtime owns a run that is driven; nothing is written
    return engineError(
      'E_GOAL_DRIVEN',
      `${goal.slug} was not ended: its run is ${status}, held by ${goal.run.harness ?? 'a harness'}, last active ${minuteOf(updatedAt)}`,
      {
        exitCode: ExitCode.VALIDATION_ERROR,
        fix: `Stop its session first. A running goal can be ended once it was quiet for ${GOAL_QUIET_MS / 60_000} minutes, a paused one at once.`,
      },
    );
  }
  // The end is kept beside the full text, so the goal must be stored first.
  const gap = goal.storedRevision === null ? await copyGoalsNow(goal.root) : null;
  const ended: GoalEnd = {
    by: await callerName(root),
    at: Date.now(),
    reason: options.reason ?? null,
    revision: goal.run.engineRevision,
  };
  if (await closeGoal(root, goal.id, ended)) return engineSuccess({ goal: goal.slug, ...ended });
  // @sync-invariant none:local-only the store does not hold the goal; nothing is written
  return engineError('E_GOAL_NOT_STORED', `${goal.slug} was not ended: ${gap ?? 'not stored'}`, {
    exitCode: ExitCode.GENERAL_ERROR,
    fix: 'cleo goal store',
  });
}

/**
 * Write the end of a goal into its row.
 *
 * @param root - Any checkout of the project.
 * @param id - The row.
 * @param ended - Who ended it, when and why.
 * @returns `false` when the store does not hold the goal.
 */
export async function closeGoal(root: string, id: string, ended: GoalEnd): Promise<boolean> {
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  return db.transaction(
    // @sync-invariant none:local-only a goal's rows stay on this device
    (tx) => {
      const row = tx
        .select({ run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`) })
        .from(tasksGoal)
        .where(eq(tasksGoal.idempotencyKey, id))
        .get();
      if (!row?.run) return false;
      saveRun(tx, id, { ...row.run, ended }, { status: 'abandoned', pausedReason: null });
      return true;
    },
    { behavior: 'immediate' },
  );
}

/**
 * Take the end of a goal back: the owner set the same words again, and its run can go on.
 *
 * @param root - Any checkout of the project.
 * @param id - The row.
 * @returns `false` when the store does not hold the goal.
 */
export async function reopenGoal(root: string, id: string): Promise<boolean> {
  const db = (await getDb(root)) as NodeSQLiteDatabase;
  return db.transaction(
    // @sync-invariant none:local-only a goal's rows stay on this device
    (tx) => {
      const row = tx
        .select({ run: jsonbText<GoalRunCopy | null>(sql`${tasksGoal.run}`) })
        .from(tasksGoal)
        .where(eq(tasksGoal.idempotencyKey, id))
        .get();
      if (!row?.run) return false;
      // Another caller may have taken the end back a moment before.
      if (!row.run.ended) return true;
      const { ended: _ended, ...run } = row.run;
      const status = goalStatusOf(run);
      saveRun(tx, id, run, { status, pausedReason: status === 'paused' ? run.status : null });
      return true;
    },
    { behavior: 'immediate' },
  );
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
