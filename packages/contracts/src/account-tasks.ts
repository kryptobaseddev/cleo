/**
 * Account tasks: tasks that belong to no project (T16053). They live in the
 * global store and sync through the home stream, so every device of the
 * account shows the same list.
 *
 * @task T16053
 */

/** Statuses of an account task that still needs work. */
export const ACCOUNT_TASK_OPEN_STATUSES = ['pending', 'active', 'blocked'] as const;

/** Every status an account task can have. */
export const ACCOUNT_TASK_STATUSES = [...ACCOUNT_TASK_OPEN_STATUSES, 'done', 'cancelled'] as const;

/** Priorities of an account task, highest first. */
export const ACCOUNT_TASK_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const;

/** A status that still needs work. */
export type AccountTaskOpenStatus = (typeof ACCOUNT_TASK_OPEN_STATUSES)[number];

/** Any account task status. */
export type AccountTaskStatus = (typeof ACCOUNT_TASK_STATUSES)[number];

/** Priority of an account task. */
export type AccountTaskPriority = (typeof ACCOUNT_TASK_PRIORITIES)[number];

/** One task that belongs to no project. */
export interface AccountTask {
  /** UUIDv7. */
  id: string;
  /** Last eight characters of `id`, enough to name the task in a command. */
  ref: string;
  /** What has to happen. */
  title: string;
  /** Details, or null. */
  note: string | null;
  /** Current status. */
  status: AccountTaskStatus;
  /** Priority. */
  priority: AccountTaskPriority;
  /** The note or link that shows a finished task's result, or why it was cancelled. */
  outcome: string | null;
  /** ISO creation time. */
  createdAt: string;
  /** ISO time of the last change. */
  updatedAt: string;
  /** Names this exact content. An edit can expect it; every change, a synced one included, gives another. */
  version: string;
  /** ISO time it was finished or cancelled, or null. */
  closedAt: string | null;
}

/** One page of account tasks. */
export interface AccountTaskList {
  /** The tasks of this page. */
  tasks: AccountTask[];
  /** Every task that matches the filter, on all pages. */
  total: number;
}
