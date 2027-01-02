/**
 * Repair functions for fixable data integrity issues — SQLite era.
 *
 * Each function performs a direct Drizzle SQL update (no in-memory TaskFile mutation).
 * Used by both `upgrade` and `validate --fix`.
 *
 * @task T4862
 */

/** A single repair action with status. */
export interface RepairAction {
  action: string;
  status: 'applied' | 'skipped' | 'preview';
  details: string;
}

/**
 * Set size='medium' on tasks that have no size value.
 * Operates directly on the SQLite tasks table.
 */
export async function repairMissingSizes(
  cwd: string | undefined,
  dryRun: boolean,
): Promise<RepairAction> {
  const { getDb } = await import('./store/sqlite.js');
  const { tasks } = await import('./store/tasks-schema.js');
  const { isNull } = await import('drizzle-orm');
  const db = await getDb(cwd);

  const affected = await db.select({ id: tasks.id }).from(tasks).where(isNull(tasks.size));

  if (affected.length === 0) {
    return {
      action: 'fix_missing_sizes',
      status: 'skipped',
      details: 'No tasks missing size field',
    };
  }

  if (dryRun) {
    return {
      action: 'fix_missing_sizes',
      status: 'preview',
      details: `Would set size='medium' for ${affected.length} task(s)`,
    };
  }

  await db.update(tasks).set({ size: 'medium' }).where(isNull(tasks.size));

  return {
    action: 'fix_missing_sizes',
    status: 'applied',
    details: `Set size='medium' for ${affected.length} task(s)`,
  };
}

/**
 * Give done tasks that have no completedAt the time of their last update, or
 * the current time when they have none. Operates directly on the SQLite tasks
 * table. The time is an estimate; the schema has no column that says so, so
 * the action's details do.
 *
 * A cancelled task is left alone (T16897): it was never completed, cancelling
 * sets `cancelledAt` only, and a completion time would count it as completed.
 */
export async function repairMissingCompletedAt(
  cwd: string | undefined,
  dryRun: boolean,
): Promise<RepairAction> {
  const { getDb } = await import('./store/sqlite.js');
  const { tasks } = await import('./store/tasks-schema.js');
  const { sql } = await import('drizzle-orm');
  const db = await getDb(cwd);

  const affected = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(sql`${tasks.status} = 'done' AND ${tasks.completedAt} IS NULL`);

  if (affected.length === 0) {
    return {
      action: 'fix_completed_at',
      status: 'skipped',
      details: 'No done tasks missing completedAt',
    };
  }

  if (dryRun) {
    return {
      action: 'fix_completed_at',
      status: 'preview',
      details: `Would set completedAt for ${affected.length} done task(s) to the time of their last change (an estimate)`,
    };
  }

  const now = new Date().toISOString();
  await db
    .update(tasks)
    .set({ completedAt: sql`COALESCE(${tasks.updatedAt}, ${now})` })
    .where(sql`${tasks.status} = 'done' AND ${tasks.completedAt} IS NULL`);

  return {
    action: 'fix_completed_at',
    status: 'applied',
    details: `Set completedAt for ${affected.length} done task(s) to the time of their last change (an estimate)`,
  };
}

/** Name of the action that reports the backup taken before a repair writes. */
export const REPAIR_SNAPSHOT_ACTION = 'repair_snapshot';

/**
 * Back up the store before a repair changes a row, through the same call
 * `cleo backup add` makes.
 *
 * @param cwd - Project directory.
 * @returns An `applied` action naming the backup, or a `skipped` action saying
 *   why none exists; a repair must not write after a `skipped` one.
 */
async function snapshotBeforeRepair(cwd: string | undefined): Promise<RepairAction> {
  try {
    const { getProjectRoot } = await import('./paths.js');
    const { createBackup } = await import('./system/backup.js');
    const backup = await createBackup(getProjectRoot(cwd), { note: 'before data repairs' });
    if (backup.skipped !== undefined || backup.files.length === 0) {
      return {
        action: REPAIR_SNAPSHOT_ACTION,
        status: 'skipped',
        details: `No backup could be taken (${backup.skipped ?? 'no file was captured'}); no repair was applied`,
      };
    }
    return {
      action: REPAIR_SNAPSHOT_ACTION,
      status: 'applied',
      details: `Backed up the store as ${backup.backupId} before the first repair (restore: cleo restore backup --id ${backup.backupId})`,
    };
  } catch (err) {
    return {
      action: REPAIR_SNAPSHOT_ACTION,
      status: 'skipped',
      details: `No backup could be taken (${err instanceof Error ? err.message : String(err)}); no repair was applied`,
    };
  }
}

/**
 * Clear the completion time an older version of {@link repairMissingCompletedAt}
 * stamped on cancelled tasks (T16897). Explicit: never part of
 * {@link runAllRepairs}.
 *
 * A stamped time is later than the cancellation, because the repair ran after
 * it. A task completed and then cancelled has the earlier time and is kept; so
 * is a cancelled task with no cancellation time, which cannot be judged.
 *
 * @param cwd - Project directory.
 * @param dryRun - Count instead of writing.
 * @returns The action, whose details are the receipt: tasks cleared, distinct
 *   stamps among them, tasks left alone, and the backup taken first.
 */
export async function repairFalseCompletedAtOnCancelled(
  cwd: string | undefined,
  dryRun: boolean,
): Promise<RepairAction> {
  const { getDb } = await import('./store/sqlite.js');
  const { tasks } = await import('./store/tasks-schema.js');
  const { sql } = await import('drizzle-orm');
  const db = await getDb(cwd);
  const action = 'clear_false_completed_at';
  const stamped = sql`${tasks.status} = 'cancelled' AND ${tasks.completedAt} IS NOT NULL AND ${tasks.cancelledAt} IS NOT NULL AND julianday(${tasks.completedAt}) > julianday(${tasks.cancelledAt})`;

  const affected = await db
    .select({ id: tasks.id, completedAt: tasks.completedAt })
    .from(tasks)
    .where(stamped);
  const kept = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      sql`${tasks.status} = 'cancelled' AND ${tasks.completedAt} IS NOT NULL AND NOT (${stamped})`,
    );
  const stamps = new Set(affected.map((r) => r.completedAt)).size;
  const counts = `${affected.length} cancelled task(s) with a completion time later than their cancellation (${stamps} distinct time(s)); ${kept.length} cancelled task(s) with a completion time left alone`;

  if (affected.length === 0) {
    return { action, status: 'skipped', details: `Nothing to clear: ${counts}` };
  }
  if (dryRun) {
    return { action, status: 'preview', details: `Would clear completedAt on ${counts}` };
  }
  const snapshot = await snapshotBeforeRepair(cwd);
  if (snapshot.status !== 'applied') {
    return { action, status: 'skipped', details: `${snapshot.details}. Found ${counts}` };
  }
  await db.update(tasks).set({ completedAt: null }).where(stamped);
  return {
    action,
    status: 'applied',
    details: `Cleared completedAt on ${counts}. ${snapshot.details}`,
  };
}

/**
 * Run all repair functions.
 * Returns all actions taken (or previewed in dry-run mode).
 *
 * Every repair is previewed first. When one would change a row, the store is
 * backed up before the first write and the backup is named in a
 * `repair_snapshot` action; without a backup no repair writes (T16897).
 *
 * Note: column-level schema repair was removed in T11527 — DDL is now owned
 * exclusively by the forward Drizzle migrations, not post-hoc `ensureColumns`.
 */
export async function runAllRepairs(
  cwd: string | undefined,
  dryRun: boolean,
): Promise<RepairAction[]> {
  const preview = [await repairMissingSizes(cwd, true), await repairMissingCompletedAt(cwd, true)];
  if (dryRun || preview.every((a) => a.status !== 'preview')) return preview;

  const snapshot = await snapshotBeforeRepair(cwd);
  if (snapshot.status !== 'applied') {
    return [
      snapshot,
      ...preview.map(
        (a): RepairAction =>
          a.status === 'preview'
            ? { ...a, status: 'skipped', details: `Not applied without a backup. ${a.details}` }
            : a,
      ),
    ];
  }
  return [
    snapshot,
    await repairMissingSizes(cwd, false),
    await repairMissingCompletedAt(cwd, false),
  ];
}
