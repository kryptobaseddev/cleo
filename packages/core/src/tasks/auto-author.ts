/**
 * Record a task's author automatically when it reaches review with none (T14814 AC5).
 *
 * A review verdict is refused when its task has no recorded author ("no recorded
 * author, so an independent review cannot be proven"). That hit T14806, T14811
 * and VidaPeps T2675, because nobody ran `cleo claim` in the delivering session.
 *
 * When a PR is opened by `cleo worktree publish`, or on `cleo review request` or
 * `cleo review packet`, a task with no author gets one `task_claimed` audit row,
 * the same row a claim writes, naming the delivering session or agent. The
 * source, in order: the PR commits' `Cleo-Agent` / `Cleo-Session` trailers, the
 * task worktree lock's holder (the branch owner), then, only for
 * `review request` and `publish`, the calling session. The caller's own session
 * is never used when it is the named reviewer, and `packet` (usually run by the
 * reviewer) never uses its caller. A task that already has a proven author (a claim
 * row) is left alone; an assignee or filer alone is only presumed (T14850), so it
 * does not stop the record.
 *
 * @task T14814
 * @packageDocumentation
 */
import { computeProjectHash } from '@cleocode/paths';
import { readWorktreeTaskLock } from '@cleocode/worktree';
import { resolveBoundSession } from '../store/session-store.js';
import { normalizeReviewerName } from './review-request.js';
import {
  CLAIM_AUTHOR_ACTIONS,
  COMMIT_AGENT_TRAILER,
  COMMIT_SESSION_TRAILER,
  defaultReviewDeps,
  reviewAuthors,
} from './review-verdict.js';

/** Where the automatic author record was asked for. */
export type AuthorRecordTrigger = 'publish' | 'review-request' | 'review-packet';

/** Input of {@link ensureTaskAuthor}. */
export interface EnsureTaskAuthorInput {
  taskId: string;
  prNumber?: number;
  trigger: AuthorRecordTrigger;
  /** The reviewer a request names; the caller is never recorded when it is this agent. */
  namedReviewer?: string;
}

/** What {@link ensureTaskAuthor} did. */
export interface EnsureTaskAuthorResult {
  taskId: string;
  recorded: boolean;
  /** Why nothing was recorded, when `recorded` is false. */
  reason?: 'has-author' | 'no-source' | 'task-missing';
  source?: 'trailer' | 'branch-owner' | 'caller';
  sessionId?: string | null;
  agentId?: string | null;
}

/** Seams for tests. */
export interface EnsureTaskAuthorDeps {
  prCommitMessages(cwd: string, prNumber: number): Promise<string[] | null>;
  branchOwner(
    projectRoot: string,
    taskId: string,
  ): { sessionId: string | null; agentId: string | null } | null;
  caller(
    projectRoot: string,
    env: NodeJS.ProcessEnv,
  ): Promise<{ sessionId: string | null; agentId: string | null } | null>;
}

function trailer(messages: readonly string[], key: string): string | null {
  const line = new RegExp('^' + key + ':[ \\t]*([A-Za-z0-9._:-]+)[ \\t]*$', 'gim');
  for (const m of messages) {
    for (const hit of m.matchAll(line)) if (hit[1]) return hit[1];
  }
  return null;
}

const defaultDeps: EnsureTaskAuthorDeps = {
  prCommitMessages: (cwd, pr) => defaultReviewDeps.prCommitMessages(cwd, pr),
  branchOwner(projectRoot, taskId) {
    try {
      const lock = readWorktreeTaskLock(computeProjectHash(projectRoot), taskId);
      if (!lock || (lock.sessionId === null && lock.agentId === null)) return null;
      return { sessionId: lock.sessionId, agentId: lock.agentId };
    } catch {
      return null;
    }
  },
  async caller(projectRoot, env) {
    const bound = await resolveBoundSession(projectRoot, env);
    if (bound === null) return null;
    return {
      sessionId: bound.session.id,
      agentId: env['CLEO_AGENT_ID'] || bound.session.agentIdentifier || null,
    };
  },
};

/**
 * Record the delivering session or agent as the author of `taskId` when the task
 * has none. Never throws: a failure to record leaves the task as it was.
 */
export async function ensureTaskAuthor(
  projectRoot: string,
  input: EnsureTaskAuthorInput,
  deps: EnsureTaskAuthorDeps = defaultDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EnsureTaskAuthorResult> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const task = await accessor.loadSingleTask(input.taskId);
  if (task === null) return { taskId: input.taskId, recorded: false, reason: 'task-missing' };
  const rows = await accessor.queryAuditLog({
    taskIds: [input.taskId],
    actions: CLAIM_AUTHOR_ACTIONS,
  });
  const messages =
    input.prNumber === undefined
      ? []
      : ((await deps.prCommitMessages(projectRoot, input.prNumber).catch(() => null)) ?? []);
  // Commit trailers are left out on purpose: they name an author only while gh can
  // read the PR, so a task whose only author is a trailer still gets a durable row.
  // The assignee and filer do not count (T14850 B4): they are only a presumed
  // author, and a verdict on a presumed author is refused, so a task with only an
  // assignee still needs a proven author recorded here.
  const authors = reviewAuthors(task, rows, []);
  if (authors.sessionIds.length > 0 || authors.agentIds.length > 0) {
    return { taskId: input.taskId, recorded: false, reason: 'has-author' };
  }

  const reviewer = input.namedReviewer ? normalizeReviewerName(input.namedReviewer) : null;
  const isReviewer = (agentId: string | null | undefined): boolean =>
    reviewer !== null && typeof agentId === 'string' && normalizeReviewerName(agentId) === reviewer;

  let pick: {
    source: EnsureTaskAuthorResult['source'];
    sessionId: string | null;
    agentId: string | null;
  } | null = null;
  const tAgent = trailer(messages, COMMIT_AGENT_TRAILER);
  const tSession = trailer(messages, COMMIT_SESSION_TRAILER);
  if ((tAgent !== null || tSession !== null) && !isReviewer(tAgent)) {
    pick = { source: 'trailer', sessionId: tSession, agentId: tAgent };
  }
  if (pick === null) {
    const owner = deps.branchOwner(projectRoot, input.taskId);
    if (owner !== null && !isReviewer(owner.agentId)) pick = { source: 'branch-owner', ...owner };
  }
  // The caller is the weakest source. When the task has a presumed assignee or
  // filer (T14850), verdicts on it are refused, so recording whoever ran
  // `review request` would turn that into a proven author and let the real
  // assignee review its own work (T14887 AC3). Only the trailer or the branch
  // owner may replace a presumption.
  const presumed =
    pick === null &&
    reviewAuthors(task, rows, [], {
      createdRows: await accessor.queryAuditLog({
        taskIds: [input.taskId],
        actions: ['task_created'],
      }),
    }).fallback !== undefined;
  if (pick === null && input.trigger !== 'review-packet' && !presumed) {
    const me = await deps.caller(projectRoot, env);
    // The caller is only the author when it is not the reviewer being named.
    if (me !== null && !isReviewer(me.agentId) && !(reviewer !== null && me.agentId === null)) {
      pick = { source: 'caller', ...me };
    }
  }
  if (pick === null || (pick.sessionId === null && pick.agentId === null)) {
    return { taskId: input.taskId, recorded: false, reason: 'no-source' };
  }

  const now = new Date().toISOString();
  await accessor.appendLog({
    action: 'task_claimed',
    taskId: input.taskId,
    actor: pick.agentId ?? pick.sessionId ?? 'unknown',
    sessionId: pick.sessionId,
    timestamp: now,
    details: { mode: 'auto-author', trigger: input.trigger, source: pick.source, task: 'T14814' },
    after: { sessionId: pick.sessionId, agentId: pick.agentId },
  });
  return {
    taskId: input.taskId,
    recorded: true,
    source: pick.source,
    sessionId: pick.sessionId,
    agentId: pick.agentId,
  };
}
