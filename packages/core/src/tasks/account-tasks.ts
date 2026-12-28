/**
 * Account tasks: tasks that belong to no project (T16053).
 *
 * They live in `account_tasks` of the global store, so they work from any
 * directory. Every write runs in a capture frame, so the home stream carries it
 * to the account's other devices. A project task never lands here and an account
 * task never lands in a project: the two share no code path.
 *
 * @task T16053
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  ACCOUNT_TASK_OPEN_STATUSES,
  ACCOUNT_TASK_PRIORITIES,
  ACCOUNT_TASK_STATUSES,
  type AccountTask,
  type AccountTaskList,
  type AccountTaskOpenStatus,
  type AccountTaskPriority,
  type AccountTaskStatus,
} from '@cleocode/contracts/account-tasks.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { asc, count, eq, inArray, like, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { uuidv7 } from '../cloud/uuidv7.js';
import { CleoError } from '../errors.js';
import { globalNativeDb } from '../memory/global-brain.js';
import { inGlobalCaptureFrame } from '../store/memory-accessor.js';
import { accountTasks } from '../store/schema/cleo-global/account-tasks.js';
import { nextTaskVersion } from '../store/task-version.js';

/** Longest title, the same as a project task's. */
const TITLE_MAX = 200;
/** Longest note or outcome. */
const TEXT_MAX = 4000;
/** Tasks on one page unless the caller says otherwise. */
const PAGE = 20;
/** Characters of the id that name a task in a command. */
const REF_LENGTH = 8;

type Row = typeof accountTasks.$inferSelect;

const toTask = (row: Row): AccountTask => ({
  id: row.id,
  ref: row.id.slice(-REF_LENGTH),
  title: row.title,
  note: row.note,
  status: row.status,
  priority: row.priority,
  outcome: row.outcome,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  closedAt: row.closedAt,
});

function invalid(message: string, fix: string): CleoError {
  return new CleoError(ExitCode.VALIDATION_ERROR, message, { fix });
}

/** Trimmed text within its limit; an empty value is refused when it is required. */
function text(name: string, value: string, max: number, required: boolean): string {
  const trimmed = value.trim();
  if (required && trimmed === '')
    // @sync-invariant none:input-shape a missing text is refused before any read or write
    throw invalid(`The ${name} is empty.`, `Pass a ${name}.`);
  if (trimmed.length > max)
    // @sync-invariant none:input-shape a length limit on the caller's text, checked before any write
    throw invalid(
      `The ${name} has ${trimmed.length} characters; the limit is ${max}.`,
      `Shorten the ${name}.`,
    );
  return trimmed;
}

/** A value from a fixed list, or a refusal that names the list. */
function oneOf<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((candidate) => candidate === value);
  if (found === undefined)
    // @sync-invariant none:input-shape an unknown value is refused before any read or write
    throw invalid(`"${value}" is not a ${name}.`, `Use one of: ${allowed.join(', ')}.`);
  return found;
}

/** The one task that `ref` names: a full id, or at least six characters of its end. */
function resolve(native: DatabaseSync, ref: string): Row {
  const wanted = ref.trim().toLowerCase();
  const rows = /^[0-9a-f-]{6,36}$/.test(wanted)
    ? drizzle({ client: native })
        .select()
        .from(accountTasks)
        .where(like(accountTasks.id, `%${wanted}`))
        .limit(2)
        .all()
    : [];
  const [row] = rows;
  if (rows.length > 1)
    // @sync-invariant none:input-shape an ambiguous reference names no row to write
    throw invalid(`"${ref}" matches more than one account task.`, 'Use the full id.');
  if (row === undefined)
    // @sync-invariant none:input-shape a reference that names no row has nothing to write
    throw new CleoError(ExitCode.NOT_FOUND, `There is no account task "${ref}".`, {
      fix: 'cleo account-task list --all',
    });
  return row;
}

/** Options of {@link listAccountTasks}. */
export interface ListAccountTasksOptions {
  /** Only this status. Without it, open tasks. */
  status?: string;
  /** Every status. */
  all?: boolean;
  /** Tasks on this page; 0 returns every match. Default 20. */
  limit?: number;
  /** Matches to skip. */
  offset?: number;
}

/**
 * List account tasks, most important first, with the number of all matches.
 *
 * @param options - Status filter and page.
 * @returns The page and the total over all pages.
 */
export async function listAccountTasks(
  options: ListAccountTasksOptions = {},
): Promise<AccountTaskList> {
  const { limit = PAGE, offset = 0 } = options;
  for (const [name, value] of [
    ['limit', limit],
    ['offset', offset],
  ] as const)
    if (!Number.isSafeInteger(value) || value < 0)
      // @sync-invariant none:input-shape a read refuses a bad page number
      throw invalid(`The ${name} must be a whole number, 0 or more.`, `Pass --${name} 20.`);
  const statuses: readonly AccountTaskStatus[] =
    options.status !== undefined
      ? [oneOf('status', options.status, ACCOUNT_TASK_STATUSES)]
      : options.all
        ? ACCOUNT_TASK_STATUSES
        : ACCOUNT_TASK_OPEN_STATUSES;
  const db = drizzle({ client: await globalNativeDb() });
  const where = inArray(accountTasks.status, [...statuses]);
  const rank = sql`CASE ${accountTasks.priority} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END`;
  const rows = db
    .select()
    .from(accountTasks)
    .where(where)
    .orderBy(rank, asc(accountTasks.createdAt), asc(accountTasks.id))
    .limit(limit === 0 ? -1 : limit)
    .offset(offset)
    .all();
  const total = db.select({ n: count() }).from(accountTasks).where(where).get()?.n ?? 0;
  return { tasks: rows.map(toTask), total };
}

/**
 * Read one account task.
 *
 * @param ref - Its id, or at least the last six characters of it.
 * @returns The task.
 */
export async function showAccountTask(ref: string): Promise<AccountTask> {
  return toTask(resolve(await globalNativeDb(), ref));
}

/** Fields of {@link addAccountTask}. */
export interface AddAccountTaskInput {
  /** What has to happen. */
  title: string;
  /** Details. */
  note?: string;
  /** Default `medium`. */
  priority?: string;
}

/**
 * Create an account task.
 *
 * @param input - Title, and optionally a note and a priority.
 * @returns The new task.
 */
export async function addAccountTask(input: AddAccountTaskInput): Promise<AccountTask> {
  const now = new Date().toISOString();
  const values = {
    id: uuidv7(),
    title: text('title', input.title, TITLE_MAX, true),
    note: text('note', input.note ?? '', TEXT_MAX, false) || null,
    priority: oneOf('priority', input.priority ?? 'medium', ACCOUNT_TASK_PRIORITIES),
    createdAt: now,
    updatedAt: now,
  };
  return inGlobalCaptureFrame((native) =>
    toTask(drizzle({ client: native }).insert(accountTasks).values(values).returning().get()),
  );
}

/** Columns a change may set. */
type Change = Partial<
  Pick<Row, 'title' | 'note' | 'priority' | 'status' | 'outcome'> & { closedAt: string | null }
>;

/** Apply `change` to one task, unless it moved on since `expected`. */
function write(
  ref: string,
  expected: string | undefined,
  change: (current: Row, now: string) => Change,
): Promise<AccountTask> {
  return inGlobalCaptureFrame((native) => {
    const current = resolve(native, ref);
    if (expected !== undefined && expected !== current.updatedAt)
      // @sync-invariant none:input-shape a compare-and-set on the caller's own read; a synced row is never refused by it
      throw new CleoError(
        ExitCode.VERSION_CONFLICT,
        `Account task ${toTask(current).ref} changed since it was read (expected version ${expected}, current ${current.updatedAt}).`,
        {
          fix: `Read it again (cleo account-task show ${toTask(current).ref}), then retry with --if-match ${current.updatedAt}`,
          details: { field: 'updatedAt', expected, actual: current.updatedAt },
        },
      );
    const updatedAt = nextTaskVersion(current);
    return toTask(
      drizzle({ client: native })
        .update(accountTasks)
        .set({ ...change(current, updatedAt), updatedAt })
        .where(eq(accountTasks.id, current.id))
        .returning()
        .get(),
    );
  });
}

/** Fields of {@link updateAccountTask}. */
export interface UpdateAccountTaskInput {
  /** New title. */
  title?: string;
  /** New note; an empty text removes it. */
  note?: string;
  /** New priority. */
  priority?: string;
  /** `pending`, `active` or `blocked`. On a closed task this opens it again. */
  status?: string;
  /** The `updatedAt` the caller read. A newer row is refused. */
  expectedUpdatedAt?: string;
}

/**
 * Change an account task that stays open, or open a closed one again.
 *
 * @param ref - Its id, or at least the last six characters of it.
 * @param input - The fields to change.
 * @returns The task after the change.
 */
export async function updateAccountTask(
  ref: string,
  input: UpdateAccountTaskInput,
): Promise<AccountTask> {
  const change: Change = {};
  if (input.title !== undefined) change.title = text('title', input.title, TITLE_MAX, true);
  if (input.note !== undefined) change.note = text('note', input.note, TEXT_MAX, false) || null;
  if (input.priority !== undefined)
    change.priority = oneOf<AccountTaskPriority>(
      'priority',
      input.priority,
      ACCOUNT_TASK_PRIORITIES,
    );
  if (input.status !== undefined) {
    if (input.status === 'done' || input.status === 'cancelled')
      // @sync-invariant none:input-shape closing has its own command, which asks for the outcome
      throw invalid(
        'An update cannot close a task.',
        'Use cleo account-task complete or cleo account-task cancel.',
      );
    change.status = oneOf<AccountTaskOpenStatus>(
      'status',
      input.status,
      ACCOUNT_TASK_OPEN_STATUSES,
    );
    change.outcome = null;
    change.closedAt = null;
  }
  if (Object.keys(change).length === 0)
    // @sync-invariant none:input-shape an update without a field writes nothing
    throw invalid('There is nothing to change.', 'Pass --title, --note, --priority or --status.');
  return write(ref, input.expectedUpdatedAt, () => change);
}

/** Fields of {@link completeAccountTask} and {@link cancelAccountTask}. */
export interface CloseAccountTaskInput {
  /** The result as a note or link, or why it was cancelled. */
  outcome: string;
  /** The `updatedAt` the caller read. A newer row is refused. */
  expectedUpdatedAt?: string;
}

/** Close an open task with its outcome. */
async function close(
  ref: string,
  status: 'done' | 'cancelled',
  input: CloseAccountTaskInput,
): Promise<AccountTask> {
  const outcome = text(status === 'done' ? 'result' : 'reason', input.outcome, TEXT_MAX, true);
  return write(ref, input.expectedUpdatedAt, (current, now) => {
    if (current.status === 'done' || current.status === 'cancelled')
      // @sync-invariant none:input-shape a local command refusal; a synced close is merged, not refused
      throw invalid(
        `This task is already ${current.status}.`,
        `To open it again: cleo account-task update ${toTask(current).ref} --status pending`,
      );
    return { status, outcome, closedAt: now };
  });
}

/**
 * Finish an account task. No repository gate applies: the task has no project,
 * so its proof is the note or link given here.
 *
 * @param ref - Its id, or at least the last six characters of it.
 * @param input - The result, required.
 * @returns The finished task.
 */
export async function completeAccountTask(
  ref: string,
  input: CloseAccountTaskInput,
): Promise<AccountTask> {
  return close(ref, 'done', input);
}

/**
 * Cancel an account task.
 *
 * @param ref - Its id, or at least the last six characters of it.
 * @param input - The reason, required.
 * @returns The cancelled task.
 */
export async function cancelAccountTask(
  ref: string,
  input: CloseAccountTaskInput,
): Promise<AccountTask> {
  return close(ref, 'cancelled', input);
}
