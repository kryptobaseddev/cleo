/**
 * Named reviewer of a PR, stored durably (T14806, charter 4b).
 *
 * The merge train used to read the reviewer from the live PR body, so deleting
 * or editing the `Reviewer:` line released the gate. A request is now an
 * audit row on the task (`review.request`): append-only, so a body edit
 * cannot undo it. Only an explicit withdrawal with a reason (another audit row)
 * removes a reviewer, and the train stores a body-named reviewer on first sight.
 *
 * @task T14806
 */

import { randomUUID } from 'node:crypto';

/** The audit action a reviewer request or withdrawal is recorded under. */
export const REVIEW_REQUEST_ACTION = 'review.request';

/** One stored request or withdrawal. */
export interface ReviewRequestRow {
  /** Row id. */
  id: string;
  /** The task. */
  taskId: string;
  /** The PR. */
  prNumber: number;
  /** The reviewer, normalised (lower case, dashes). */
  reviewer: string;
  /** `request` names the reviewer; `withdraw` removes the name again. */
  kind: 'request' | 'withdraw';
  /** Who recorded it (agent id, else session id, else `unknown`). */
  by: string;
  /** Why (required for a withdrawal). */
  reason?: string;
  /** How it got here: the CLI, or the merge train reading the PR body. */
  source: 'cli' | 'pr-body';
  /** ISO-8601 time. */
  createdAt: string;
}

/** An agent name as the gate compares it: lower case, runs of other characters as one dash. */
export function normalizeReviewerName(name: string): string {
  return name
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/^@/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Record that a PR's task waits for a named reviewer, or withdraw one.
 *
 * @param projectRoot - Project root.
 * @param input - The request.
 * @returns The stored row.
 * @throws Error when the reviewer name is empty, or a withdrawal has no reason.
 */
export async function recordReviewRequest(
  projectRoot: string,
  input: {
    taskId: string;
    prNumber: number;
    reviewer: string;
    withdraw?: boolean;
    reason?: string;
    source?: 'cli' | 'pr-body';
    by?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReviewRequestRow> {
  const reviewer = normalizeReviewerName(input.reviewer);
  if (reviewer === '') throw new Error('The reviewer name is empty.');
  const reason = input.reason?.trim();
  if (input.withdraw === true && !reason)
    throw new Error('Withdrawing a named reviewer needs --reason (it is audited).');
  const by = input.by ?? (env['CLEO_AGENT_ID'] || env['CLEO_SESSION_ID'] || 'unknown');
  const row: ReviewRequestRow = {
    id: randomUUID(),
    taskId: input.taskId,
    prNumber: input.prNumber,
    reviewer,
    kind: input.withdraw === true ? 'withdraw' : 'request',
    by,
    ...(reason ? { reason } : {}),
    source: input.source ?? 'cli',
    createdAt: new Date().toISOString(),
  };
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  await (await getTaskAccessor(projectRoot)).appendLog({
    action: REVIEW_REQUEST_ACTION,
    taskId: input.taskId,
    actor: by,
    sessionId: env['CLEO_SESSION_ID'] ?? null,
    timestamp: row.createdAt,
    details: row,
  });
  return row;
}

/**
 * The reviewers named for a PR across its tasks, replayed oldest first: a
 * request adds a name, a withdrawal removes it.
 *
 * @param projectRoot - Project root.
 * @param taskIds - The tasks the PR delivers.
 * @param prNumber - The PR.
 * @returns The normalised names still named.
 */
export async function namedReviewersFor(
  projectRoot: string,
  taskIds: readonly string[],
  prNumber: number,
): Promise<string[]> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const rows: ReviewRequestRow[] = [];
  for (const taskId of taskIds) {
    for (const entry of await accessor.queryAuditLog({
      taskIds: [taskId],
      actions: [REVIEW_REQUEST_ACTION],
    })) {
      try {
        const d = JSON.parse(entry.detailsJson ?? 'null') as Partial<ReviewRequestRow> | null;
        if (
          d &&
          d.prNumber === prNumber &&
          d.taskId === taskId &&
          typeof d.reviewer === 'string' &&
          (d.kind === 'request' || d.kind === 'withdraw') &&
          typeof d.createdAt === 'string'
        )
          rows.push(d as ReviewRequestRow);
      } catch {
        // an unreadable row names nobody
      }
    }
  }
  rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const named = new Set<string>();
  for (const r of rows) {
    if (r.kind === 'request') named.add(r.reviewer);
    else named.delete(r.reviewer);
  }
  return [...named];
}
