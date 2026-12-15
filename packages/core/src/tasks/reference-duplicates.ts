/**
 * Reference-based duplicate detection for tasks (T14920).
 *
 * One pull request got three tasks because each agent filed its own: the
 * semantic duplicate check scores whole titles, and three differently worded
 * titles about one PR do not score alike. A PR number, a branch name or a
 * ticket id is an exact key, so two open tasks naming the same one are very
 * likely the same work. `cleo add` warns on such a match (never blocks), and
 * `cleo dedupe --pr <n>` lists every task naming a PR.
 *
 * @task T14920
 * @epic T14918
 */

import type { DataAccessor, Task } from '@cleocode/contracts';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';

/** The exact references a task's title or description names. */
export interface TaskReferences {
  /** Pull request numbers (`PR #12`, `PR 12`, `pull request #12`, `/pull/12`, `#12`). */
  prs: number[];
  /** Branch names with a conventional prefix (`task/T1`, `feat/x`, `fix/y`, `release/v1`). */
  branches: string[];
  /** Ticket ids shaped `ABC-123` or `SUP-2026-00042`. */
  tickets: string[];
}

/** A task that names at least one of the references searched for. */
export interface ReferenceMatch {
  /** The matching task's id. */
  taskId: string;
  /** The matching task's title. */
  title: string;
  /** The matching task's status. */
  status: Task['status'];
  /** The references this task shares with the search. */
  shared: TaskReferences;
}

/** Options for {@link findTasksNamingReferences}. */
export interface FindReferenceOptions {
  /** Project root; defaults to the resolved project. */
  cwd?: string;
  /** An open accessor to read through; one is created when absent. */
  accessor?: DataAccessor;
  /** Only tasks that are not done, cancelled or archived. */
  openOnly?: boolean;
  /** A task id to leave out (the task being written). */
  excludeId?: string;
  /** Most candidate rows read per reference; unbounded when absent. */
  limit?: number;
}

/**
 * Ticket-shaped prefixes that name documents or standards, not tickets.
 * `ADR-065` is a decision record and `UTF-8` an encoding.
 */
const NON_TICKET_PREFIXES: ReadonlySet<string> = new Set([
  'ADR',
  'ES',
  'GPT',
  'IPV',
  'ISO',
  'RFC',
  'SHA',
  'SPEC',
  'UTF',
]);

const PR_PATTERNS: readonly RegExp[] = [
  /\bPR\s*#?\s*(\d+)\b/gi,
  /\bpull request\s*#?\s*(\d+)\b/gi,
  /\/pull\/(\d+)\b/g,
  /(?<![\w&#/])#(\d{2,})\b/g,
];

const BRANCH_PATTERN =
  /(?<![\w./-])((?:feat|feature|fix|bugfix|hotfix|task|chore|release)\/[A-Za-z0-9][A-Za-z0-9._/-]*[A-Za-z0-9_])/g;

const TICKET_PATTERN = /(?<![\w-])([A-Z][A-Z0-9]{1,9})-(\d+(?:-\d+)*)(?![\w-])/g;

/**
 * Extract the PR numbers, branch names and ticket ids a piece of text names.
 *
 * @param text - A task title, description, or both joined.
 * @returns The distinct references, in first-seen order.
 */
export function extractTaskReferences(text: string): TaskReferences {
  const prs = new Set<number>();
  for (const pattern of PR_PATTERNS) {
    for (const m of text.matchAll(pattern)) prs.add(Number(m[1]));
  }
  const branches = new Set<string>();
  for (const m of text.matchAll(BRANCH_PATTERN)) branches.add(m[1] as string);
  const tickets = new Set<string>();
  for (const m of text.matchAll(TICKET_PATTERN)) {
    if (!NON_TICKET_PREFIXES.has(m[1] as string)) tickets.add(`${m[1]}-${m[2]}`);
  }
  return { prs: [...prs], branches: [...branches], tickets: [...tickets] };
}

/** True when the references hold nothing. */
export function hasReferences(refs: TaskReferences): boolean {
  return refs.prs.length + refs.branches.length + refs.tickets.length > 0;
}

function intersect(want: TaskReferences, have: TaskReferences): TaskReferences {
  return {
    prs: want.prs.filter((n) => have.prs.includes(n)),
    branches: want.branches.filter((b) => have.branches.includes(b)),
    tickets: want.tickets.filter((t) => have.tickets.includes(t)),
  };
}

/**
 * Find the tasks whose title or description names any of the given references.
 *
 * Each reference narrows the read with a text search, and the candidate rows
 * are re-parsed so only exact references match (`#12` never matches `#123`).
 *
 * @param refs - The references to look for.
 * @param options - Scope, exclusions and read bounds.
 * @returns Matching tasks ordered by id, each with the references it shares.
 */
export async function findTasksNamingReferences(
  refs: TaskReferences,
  options: FindReferenceOptions = {},
): Promise<ReferenceMatch[]> {
  if (!hasReferences(refs)) return [];
  const accessor =
    options.accessor ??
    (await (await import('../store/data-accessor.js')).getTaskAccessor(options.cwd));
  const tokens = [...refs.prs.map(String), ...refs.branches, ...refs.tickets];
  const matches = new Map<string, ReferenceMatch>();
  for (const search of tokens) {
    const { tasks } = await accessor.queryTasks({
      search,
      ...(options.openOnly ? { excludeStatus: [...TERMINAL_TASK_STATUSES] } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    for (const task of tasks) {
      if (task.id === options.excludeId || matches.has(task.id)) continue;
      const shared = intersect(
        refs,
        extractTaskReferences(`${task.title}\n${task.description ?? ''}`),
      );
      if (!hasReferences(shared)) continue;
      matches.set(task.id, { taskId: task.id, title: task.title, status: task.status, shared });
    }
  }
  return [...matches.values()].sort((a, b) =>
    a.taskId.localeCompare(b.taskId, 'en', { numeric: true }),
  );
}

function describeShared(shared: TaskReferences): string {
  return [
    ...shared.prs.map((n) => `PR #${n}`),
    ...shared.branches.map((b) => `branch ${b}`),
    ...shared.tickets.map((t) => `ticket ${t}`),
  ].join(', ');
}

/**
 * Build the `cleo add` warning naming each open task that shares a reference.
 *
 * @param matches - Open tasks sharing a reference with the new task.
 * @returns One warning line, or `null` when nothing matched.
 */
export function buildReferenceWarning(matches: readonly ReferenceMatch[]): string | null {
  if (matches.length === 0) return null;
  const listed = matches
    .map((m) => `${m.taskId} "${m.title}" (${m.status}; ${describeShared(m.shared)})`)
    .join('; ');
  const pr = matches.flatMap((m) => m.shared.prs)[0];
  const check = pr !== undefined ? ` Check with: cleo dedupe --pr ${pr}` : '';
  return `Possible duplicate: an open task already names the same PR, branch or ticket: ${listed}.${check}`;
}
