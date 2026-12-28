/**
 * `account_tasks`: tasks that belong to no project (T16053).
 *
 * Global scope, synced through the home stream. The rules live in
 * `tasks/account-tasks.ts`; contracts in `@cleocode/contracts/account-tasks.js`.
 *
 * @task T16053
 */

import {
  ACCOUNT_TASK_PRIORITIES,
  ACCOUNT_TASK_STATUSES,
} from '@cleocode/contracts/account-tasks.js';
import { sql } from 'drizzle-orm';
import { index, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * `account_tasks`: one row per task.
 *
 * @task T16053
 */
export const accountTasks = sqliteTable(
  'account_tasks',
  {
    /** UUIDv7 primary key, so two devices never mint the same id. */
    id: text('id').primaryKey(),
    /** What has to happen. */
    title: text('title').notNull(),
    /** Details. */
    note: text('note'),
    /** One of `ACCOUNT_TASK_STATUSES`. */
    status: text('status', { enum: ACCOUNT_TASK_STATUSES }).notNull().default('pending'),
    /** One of `ACCOUNT_TASK_PRIORITIES`. */
    priority: text('priority', { enum: ACCOUNT_TASK_PRIORITIES }).notNull().default('medium'),
    /** Result note or link of a finished task, or the reason it was cancelled. */
    outcome: text('outcome'),
    /** ISO creation time. */
    createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
    /** ISO time of the last change; the version an edit can expect. */
    updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
    /** ISO time it was finished or cancelled. */
    closedAt: text('closed_at'),
    /** Row uid over the id, filled at open or by the uid trigger. */
    uid: text('uid'),
  },
  (table) => [
    uniqueIndex('uq_account_tasks_uid').on(table.uid),
    index('idx_account_tasks_status').on(table.status),
  ],
);
