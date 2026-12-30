/**
 * Append-only audit log for worktree-lifecycle commands (T9547).
 *
 * Provides {@link appendWorktreeAuditEntry} — the single chokepoint for every
 * write to `.cleo/audit/worktree-lifecycle.jsonl`. Used by:
 *
 *  - `cleo worktree prune --orphaned` (this task T9547)
 *  - `cleo worktree force-unlock <taskId>` (this task T9547)
 *  - Any future worktree-lifecycle mutation (T9548 auto-invoke, T9549 dashboard)
 *
 * Design follows the same append-only JSONL pattern as
 * `.cleo/audit/force-bypass.jsonl` (ADR-039) and
 * `.cleo/audit/contract-violations.jsonl` (T1261 PSYCHE E4):
 *
 *  - One JSON object per line, no surrounding array.
 *  - Atomic single-call `appendFileSync` keeps multi-process writes from
 *    interleaving partial lines.
 *  - `mkdirSync(..., { recursive: true })` ensures the audit directory exists
 *    on first write of a fresh project.
 *  - Errors are swallowed so audit writes never block the operation that
 *    triggered them — the action still succeeds visually even if the disk is
 *    full or the path is read-only.
 *
 * @task T9547
 * @epic T9515
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  WorktreeAutoRemoval,
  WorktreeAutoRemovals,
  WorktreeLifecycleAuditEntry,
} from '@cleocode/contracts';
import { WORKTREE_AUTO_REMOVED_FILE, WORKTREE_LIFECYCLE_AUDIT_FILE } from '@cleocode/paths';
import { getLogger } from '../logger.js';
import { assertLiveProjectRoot } from '../paths.js';
import { resolveAuditActor } from '../store/sync/write-actor.js';

const log = getLogger('worktree:audit');

export { WORKTREE_LIFECYCLE_AUDIT_FILE };

/**
 * Append a {@link WorktreeLifecycleAuditEntry} to the project's worktree
 * lifecycle audit log at `.cleo/audit/worktree-lifecycle.jsonl`.
 *
 * The function is best-effort — any error during the write is logged at
 * warn level and swallowed so the calling command (prune / force-unlock /
 * future lifecycle mutation) never fails because of an audit hiccup.
 *
 * @param projectRoot - Absolute path to the CLEO project root.
 * @param entry - The audit record to append. The `timestamp` is filled in
 *                automatically when omitted.
 * @param auditLogPathOverride - Optional override path (testing). When set,
 *                               the entry is written there instead of the
 *                               canonical `<projectRoot>/.cleo/audit/...` path.
 *
 * @example
 * ```ts
 * appendWorktreeAuditEntry('/my/project', {
 *   actor: 'cleo-prime',
 *   action: 'prune',
 *   target: '/wt/T9547',
 *   branch: 'task/T9547',
 *   taskId: 'T9547',
 *   reason: 'orphaned-merged',
 *   success: true,
 * });
 * ```
 */
export function appendWorktreeAuditEntry(
  projectRoot: string,
  entry: Omit<WorktreeLifecycleAuditEntry, 'timestamp'> & { timestamp?: string },
  auditLogPathOverride?: string,
): void {
  try {
    const filePath =
      auditLogPathOverride !== undefined
        ? auditLogPathOverride
        : join(assertLiveProjectRoot(projectRoot), WORKTREE_LIFECYCLE_AUDIT_FILE);
    mkdirSync(dirname(filePath), { recursive: true });
    const record: WorktreeLifecycleAuditEntry = {
      timestamp: entry.timestamp ?? new Date().toISOString(),
      actor: entry.actor,
      action: entry.action,
      target: entry.target,
      success: entry.success,
      ...(entry.branch !== undefined ? { branch: entry.branch } : {}),
      ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
      ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
      ...(entry.conversation !== undefined ? { conversation: entry.conversation } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
    };
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf-8' });
  } catch (err) {
    // Audit writes must never block the operation. Surface at warn so it's
    // visible during tests / debug but invisible at INFO and above.
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Failed to append worktree lifecycle audit entry',
    );
  }
}

/** Removals the lead board shows with their details; the count covers the rest. */
const AUTO_REMOVALS_SHOWN = 3;

/**
 * The worktrees CLEO removed without being asked (T16412), for the lead board.
 * The window is at least a day: a checkpoint saved minutes after a removal does
 * not prove that the lead saw it.
 *
 * @param projectRoot - Main checkout of the project.
 * @param checkpointAt - ISO time of the last lead checkpoint, when there is one.
 * @param now - Current time in ms (tests).
 * @returns The count and the newest removals, or `null` when there was none.
 */
export function readWorktreeAutoRemovals(
  projectRoot: string,
  checkpointAt: string | null,
  now = Date.now(),
): WorktreeAutoRemovals | null {
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const saved = checkpointAt === null ? Number.NaN : Date.parse(checkpointAt);
  const since = Number.isNaN(saved) ? dayAgo : Math.min(saved, dayAgo);
  let text: string;
  try {
    text = readFileSync(join(projectRoot, WORKTREE_AUTO_REMOVED_FILE), 'utf-8');
  } catch (err) {
    // An unreadable log must not take the lead's board away.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      log.warn({ err: String(err) }, 'Failed to read the automatic worktree removals');
    return null;
  }
  const removals = text.split('\n').flatMap((line): WorktreeAutoRemoval[] => {
    try {
      const row = JSON.parse(line) as WorktreeAutoRemoval;
      return Date.parse(row.at) >= since ? [row] : [];
    } catch {
      return []; // The empty last line, or a torn one; the others still count.
    }
  });
  if (removals.length === 0) return null;
  return {
    count: removals.length,
    since: new Date(since).toISOString(),
    newest: removals.slice(-AUTO_REMOVALS_SHOWN).reverse(),
    log: WORKTREE_AUTO_REMOVED_FILE,
  };
}

/**
 * Resolve the canonical actor string used in audit-log writes when the caller
 * does not supply an explicit override.
 *
 * Mirrors the resolution rule used by `pruneWorktree` in
 * `packages/core/src/spawn/branch-lock.ts` — checks `CLEO_AGENT_ID` first
 * and falls back to `'cleo'`. Centralising the rule here means there is one
 * place to update if the actor-id contract ever changes.
 *
 * @returns The resolved actor string.
 */
export function resolveWorktreeAuditActor(): string {
  return resolveAuditActor();
}
