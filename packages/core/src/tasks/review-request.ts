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
import type { ReviewDeps } from './review-verdict.js';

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
  /**
   * The bound session that ran `cleo review request` (T15055), resolved like a reviewer's,
   * never read from a caller-set field. Only a request with a requester that is not an
   * author lets the named reviewer record verdicts without a dispatch.
   */
  requesterSessionId?: string;
  /** The requester's agent (its session handle), with {@link requesterSessionId}. */
  requesterAgentId?: string;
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
  if (reviewer === '')
    // @sync-invariant none:input-shape an empty reviewer name is refused before anything is written
    throw new Error('The reviewer name is empty.');
  const reason = input.reason?.trim();
  if (input.withdraw === true && !reason)
    // @sync-invariant none:input-shape a withdrawal without a reason is refused before anything is written
    throw new Error('Withdrawing a named reviewer needs --reason (it is audited).');
  // T15055: an author may not name the reviewer of its own task.
  const requester =
    input.withdraw !== true && input.source !== 'pr-body'
      ? await assertRequesterNotAuthor(projectRoot, [input.taskId], env, {
          prNumber: input.prNumber,
        })
      : null;
  // A PR body naming the author is judged (and held) by the gates; only a deliberate
  // request refuses at once. All agents share one gh login, so compare agent names.
  if (input.withdraw !== true && input.source !== 'pr-body') {
    const authors = await authorKeysFor(projectRoot, [input.taskId]);
    if (authors.includes(reviewerKey(reviewer)))
      // @sync-invariant none:input-shape a self-review request is refused before anything is written
      throw new Error(
        `${reviewer} is an author of ${input.taskId} (a claim holder or its assignee); name a different agent to review it.`,
      );
  }
  const { checkedEnvSessionId } = await import('../store/session-store.js');
  const sessionId = await checkedEnvSessionId(projectRoot, env);
  const by = input.by ?? (env['CLEO_AGENT_ID'] || sessionId || 'unknown');
  const row: ReviewRequestRow = {
    id: randomUUID(),
    taskId: input.taskId,
    prNumber: input.prNumber,
    reviewer,
    kind: input.withdraw === true ? 'withdraw' : 'request',
    by,
    ...(reason ? { reason } : {}),
    source: input.source ?? 'cli',
    ...(requester
      ? { requesterSessionId: requester.sessionId, requesterAgentId: requester.agentId }
      : {}),
    createdAt: new Date().toISOString(),
  };
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  await (await getTaskAccessor(projectRoot)).appendLog({
    action: REVIEW_REQUEST_ACTION,
    taskId: input.taskId,
    actor: by,
    sessionId,
    timestamp: row.createdAt,
    details: row,
  });
  return row;
}

/**
 * The caller of `cleo review request` (T15055): its bound session and agent, resolved as a
 * reviewer's are, or null when it has none (an unbound request still names the reviewer for
 * the merge gates but lets it record nothing without a dispatch).
 *
 * @param projectRoot - Project root.
 * @param taskIds - Every task the request names.
 * @param env - The caller's environment.
 * @param pr - The PR, so a dispatch marker (T15055) is judged against its commits; without
 *   it, or when they cannot be read, a dispatcher stays an author.
 * @returns The requester, or null when unbound.
 * @throws Error when the requester is an author (claim, hand-off, take-over or assignee) of any named task.
 */
export async function assertRequesterNotAuthor(
  projectRoot: string,
  taskIds: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  pr?: { prNumber: number; deps?: Pick<ReviewDeps, 'prCommitMessages' | 'prCommitsFrom'> },
): Promise<{ sessionId: string; agentId: string } | null> {
  const {
    CLAIM_AUTHOR_ACTIONS,
    clearedDispatchHeads,
    defaultReviewDeps,
    resolveReviewer,
    reviewAuthors,
    reviewerIsAuthor,
  } = await import('./review-verdict.js');
  const { TASK_CLAIM_DISPATCH_ACTION } = await import('../store/task-claim.js');
  let requester: { sessionId: string; agentId: string } | null;
  try {
    requester = await resolveReviewer(projectRoot, env);
  } catch {
    return null;
  }
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  for (const taskId of taskIds) {
    const task = await accessor.loadSingleTask(taskId);
    if (task === null) continue;
    const rows = await accessor.queryAuditLog({ taskIds: [taskId], actions: CLAIM_AUTHOR_ACTIONS });
    let messages: readonly string[] = [];
    let cleared: ReadonlySet<string> | null = null;
    if (pr !== undefined && rows.some((row) => row.action === TASK_CLAIM_DISPATCH_ACTION)) {
      const deps = pr.deps ?? defaultReviewDeps;
      messages = (await deps.prCommitMessages(projectRoot, pr.prNumber).catch(() => null)) ?? [];
      cleared = await clearedDispatchHeads(projectRoot, pr.prNumber, rows, deps);
    }
    const authors = reviewAuthors(task, rows, messages, undefined, cleared);
    if (typeof task.assignee === 'string' && task.assignee !== '')
      authors.agentIds.push(task.assignee);
    if (reviewerIsAuthor(authors, requester))
      // @sync-invariant none:input-shape an author naming the reviewer of its own task is refused before anything is written
      throw new Error(
        `The requester (session ${requester.sessionId}, agent ${requester.agentId}) is an author of ${taskId}; a reviewer is named by someone who did not author the task.`,
      );
  }
  return requester;
}

/**
 * The stored request and withdrawal rows of a PR across its tasks, oldest first (T15055).
 *
 * @param projectRoot - Project root.
 * @param taskIds - The tasks the PR delivers.
 * @param prNumber - The PR.
 */
export async function reviewRequestRowsFor(
  projectRoot: string,
  taskIds: readonly string[],
  prNumber: number,
): Promise<ReviewRequestRow[]> {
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
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * The agents that authored the tasks (T14806 review): claim holders and their
 * hand-offs, the PR's `Cleo-Agent:` commit trailers (when given), and the task
 * assignee. Matched by {@link reviewerKey}, because every agent shares one gh login.
 *
 * @param projectRoot - Project root.
 * @param taskIds - The tasks the PR delivers.
 * @param commitMessages - The PR's commit messages, when known.
 * @returns The distinct keys of the author agents.
 */
export async function authorKeysFor(
  projectRoot: string,
  taskIds: readonly string[],
  commitMessages: readonly string[] = [],
): Promise<string[]> {
  const { CLAIM_AUTHOR_ACTIONS, reviewAuthors } = await import('./review-verdict.js');
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const keys = new Set<string>();
  for (const taskId of taskIds) {
    const task = await accessor.loadSingleTask(taskId);
    if (task === null) continue;
    const rows = await accessor.queryAuditLog({ taskIds: [taskId], actions: CLAIM_AUTHOR_ACTIONS });
    for (const agent of reviewAuthors(task, rows, commitMessages).agentIds)
      keys.add(reviewerKey(agent));
    if (typeof task.assignee === 'string' && task.assignee !== '')
      keys.add(reviewerKey(task.assignee));
  }
  keys.delete('');
  return [...keys];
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
  return (await reviewerStateFor(projectRoot, taskIds, prNumber)).named;
}

/**
 * A name as the gate matches it: {@link normalizeReviewerName} without its
 * dashes, so `AxiomDev`, `Axiom Dev` and `axiom-dev` are one reviewer.
 */
export function reviewerKey(name: string): string {
  // T14850 B5: a trailing `@host` is the machine, not the agent (`cleo-dev@mac-mini` is `cleo-dev`).
  const trimmed = name.trim();
  const at = trimmed.indexOf('@');
  const base = at > 0 ? trimmed.slice(0, at) : trimmed;
  return normalizeReviewerName(base).replace(/-/g, '');
}

/**
 * Who the PR waits for: the stored names, plus the body's names that were not
 * withdrawn (a withdrawal wins over the body line), compared by
 * {@link reviewerKey}. `fresh` are body names to store now.
 *
 * @param bodyNamed - Names the PR body gives.
 * @param stored - Names stored and not withdrawn.
 * @param withdrawn - Names whose latest stored row is a withdrawal.
 */
export function resolveNamedReviewers(
  bodyNamed: readonly string[],
  stored: readonly string[],
  withdrawn: readonly string[],
): { named: string[]; fresh: string[] } {
  const gone = new Set(withdrawn.map(reviewerKey));
  const seen = new Set<string>();
  const named: string[] = [];
  const fresh: string[] = [];
  for (const n of stored) {
    const k = reviewerKey(n);
    if (k === '' || seen.has(k)) continue;
    seen.add(k);
    named.push(n);
  }
  for (const n of bodyNamed) {
    const k = reviewerKey(n);
    if (k === '' || seen.has(k) || gone.has(k)) continue;
    seen.add(k);
    named.push(n);
    fresh.push(n);
  }
  return { named, fresh };
}

/**
 * The stored state of a PR's reviewers across its tasks, replayed oldest
 * first: named (latest row a request) and withdrawn (latest row a withdrawal).
 */
export async function reviewerStateFor(
  projectRoot: string,
  taskIds: readonly string[],
  prNumber: number,
): Promise<{ named: string[]; withdrawn: string[] }> {
  const rows = await reviewRequestRowsFor(projectRoot, taskIds, prNumber);
  const latest = new Map<string, ReviewRequestRow>();
  for (const r of rows) latest.set(reviewerKey(r.reviewer), r);
  const named: string[] = [];
  const withdrawn: string[] = [];
  for (const r of latest.values()) (r.kind === 'request' ? named : withdrawn).push(r.reviewer);
  return { named, withdrawn };
}
