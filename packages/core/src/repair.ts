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
  /** Why a repair that had rows to change did not run. */
  reason?: string;
  /** Rows a repair cleared, with the value each held, for audit and undo by hand. */
  receipt?: ReadonlyArray<{ id: string; completedAt: string }>;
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
 * @param keep - Keep the backup from every rotation, and why.
 * @returns An `applied` action naming the backup, or a `skipped` action saying
 *   why none exists; a repair must not write after a `skipped` one.
 */
async function snapshotBeforeRepair(cwd: string | undefined, keep?: string): Promise<RepairAction> {
  const none = (why: string): RepairAction => {
    const details = `No backup of the store could be taken (${why}); no repair was applied`;
    return { action: REPAIR_SNAPSHOT_ACTION, status: 'skipped', details, reason: details };
  };
  try {
    const { getProjectRoot } = await import('./paths.js');
    const { createBackup, PROJECT_STORE_BACKUP_FILE } = await import('./system/backup.js');
    const backup = await createBackup(getProjectRoot(cwd), {
      note: 'before data repairs',
      ...(keep !== undefined ? { keep } : {}),
    });
    // A backup counts only when it holds the store itself: `files` also lists
    // config.json, and a failed store copy is reported in `captureErrors` only.
    const storeError = backup.captureErrors?.find((e) => e.target === PROJECT_STORE_BACKUP_FILE);
    if (storeError) return none(storeError.error);
    if (backup.skipped !== undefined) return none(backup.skipped);
    if (!backup.files.includes(PROJECT_STORE_BACKUP_FILE)) {
      return none('the backup does not hold the store');
    }
    return {
      action: REPAIR_SNAPSHOT_ACTION,
      status: 'applied',
      details: `Backed up the store as ${backup.backupId} before the first repair (restore: cleo restore backup --id ${backup.backupId})`,
    };
  } catch (err) {
    return none(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Clear the completion time an older version of {@link repairMissingCompletedAt}
 * stamped on cancelled tasks (T16897). Explicit: never part of
 * {@link runAllRepairs}.
 *
 * A stamped time is later than the cancellation, because the repair ran after
 * it. A task completed and then cancelled has the earlier time and is kept; so
 * is a cancelled task whose two times cannot be compared (one is missing,
 * unreadable, or a date without a time). `updatedAt` is not changed.
 *
 * @param cwd - Project directory.
 * @param dryRun - Count instead of writing.
 * @returns The action: its details give the counts and the backup, which is
 *   kept from rotation; its `receipt` lists each cleared task with the time it
 *   held. A `skipped` action with a `reason` had rows to clear and no backup.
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
  const stamped = sql`${tasks.status} = 'cancelled' AND ${tasks.completedAt} IS NOT NULL AND ${tasks.cancelledAt} IS NOT NULL AND length(${tasks.completedAt}) > 10 AND length(${tasks.cancelledAt}) > 10 AND julianday(${tasks.completedAt}) > julianday(${tasks.cancelledAt})`;

  const affected = await db
    .select({ id: tasks.id, completedAt: tasks.completedAt })
    .from(tasks)
    .where(stamped);
  // Every other cancelled task with a completion time, comparable or not.
  const dated = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(sql`${tasks.status} = 'cancelled' AND ${tasks.completedAt} IS NOT NULL`);
  const keptCount = dated.length - affected.length;
  const stamps = new Set(affected.map((r) => r.completedAt)).size;
  const counts = `${affected.length} cancelled task(s) with a completion time later than their cancellation (${stamps} distinct time(s)); ${keptCount} cancelled task(s) with a completion time left alone`;

  if (affected.length === 0) {
    return { action, status: 'skipped', details: `Nothing to clear: ${counts}` };
  }
  if (dryRun) {
    return { action, status: 'preview', details: `Would clear completedAt on ${counts}` };
  }
  const snapshot = await snapshotBeforeRepair(cwd, 'before clear-false-completed-at');
  if (snapshot.status !== 'applied') {
    const details = `${snapshot.details}. Found ${counts}`;
    return { action, status: 'skipped', details, reason: details };
  }
  await db.update(tasks).set({ completedAt: null }).where(stamped);
  return {
    action,
    status: 'applied',
    details: `Cleared completedAt on ${counts}. ${snapshot.details}; it is kept from rotation`,
    receipt: affected.map((r) => ({ id: r.id, completedAt: r.completedAt ?? '' })),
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
            ? {
                ...a,
                status: 'skipped',
                details: `Not applied without a backup. ${a.details}`,
                reason: `${a.action} was not applied: ${snapshot.details}`,
              }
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
