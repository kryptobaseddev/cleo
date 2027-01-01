/**
 * The claim fence on a session's own command (T16850).
 *
 * A worker whose claim was taken over must not finish the task or change its status. The fence
 * stands where a session's command enters (the tasks domain of the dispatcher), not in the store:
 * the merge sweep, the automatic close of parents, `cleo ask`, sync and imports write on nobody's
 * behalf and never pass here. Notes and evidence stay open to everybody; reviewers need them.
 *
 * @task T16850
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { type EngineResult, engineError } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { ensureAgentSession, getSession, resolveBoundSession } from '../store/session-store.js';
import { claimAllows, claimClockNow, isLiveClaim, taskClaimedError } from '../store/task-claim.js';

/** Operations that finish a task or change its status. */
const FENCED = new Set(['complete', 'update', 'cancel', 'delete', 'bulk-move']);

/** The tasks whose status `operation` would change; empty when the fence does not apply. */
function fencedTasks(operation: string, params: Readonly<Record<string, unknown>>): string[] {
  if (!FENCED.has(operation)) return [];
  // The store compares the epoch and the session of a caller that names one.
  if (params['expectedEpoch'] !== undefined) return [];
  if (operation === 'update' || operation === 'bulk-move') {
    if (params['status'] === undefined) return [];
    // `--status active` is a start, which refuses another holder itself.
    if (operation === 'update' && params['status'] === 'active') return [];
  }
  const ids = operation === 'bulk-move' ? params['taskIds'] : [params['taskId']];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * Refuse a command that finishes or moves a task another session holds.
 *
 * Passes the holder, the session that spawned it, and the owner, a lead or an orchestrator as CLEO
 * records them. A worker whose spawner took the task back is refused like any other: it claims the
 * task again first. An expired claim, or none, refuses nobody.
 *
 * @param projectRoot - Project of the task.
 * @param operation - Operation of the tasks domain.
 * @param params - Its parameters.
 * @returns The `E_TASK_CLAIMED` refusal, or `null` when the command may go on.
 * @example
 * ```ts
 * const refused = await refuseForeignClaim(root, 'complete', { taskId: 'T1' });
 * ```
 */
export async function refuseForeignClaim(
  projectRoot: string,
  operation: string,
  params: Readonly<Record<string, unknown>>,
): Promise<EngineResult<never> | null> {
  const ids = fencedTasks(operation, params);
  if (ids.length === 0) return null;
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const now = claimClockNow();
    for (const taskId of ids) {
      const claim = (await accessor.loadSingleTask(taskId))?.claim;
      if (!claim || !isLiveClaim(claim, now)) continue;
      // T14269: an agent in a shared harness session acts as its own session.
      await ensureAgentSession(projectRoot);
      const { resolveClaimAgent } = await import('../task-work/claims.js');
      const bound = await resolveBoundSession(projectRoot);
      const session = bound?.session;
      const caller = { sessionId: session?.id ?? null, agentId: resolveClaimAgent(session) };
      const spawner = (await getSession(claim.sessionId, projectRoot))?.spawnedBySessionId;
      const workers = spawner && spawner === caller.sessionId ? [claim.sessionId] : [];
      if (claimAllows(claim, 'acquire', caller.sessionId, now, workers, caller.agentId)) continue;
      // A remote caller has none of the standing of the host process that serves it.
      if (bound?.via !== 'connection') {
        const { resolveGoalStartAuthority } = await import('../goal/start-authority.js');
        if ((await resolveGoalStartAuthority(projectRoot)).allowed) return null;
      }

      const { message, details } = taskClaimedError(taskId, claim, caller, now);
      // A live holder is asked, never overridden, so the override flag stays out of the answer.
      const { override: _override, ...holder }: Record<string, unknown> = { ...details };
      const who = claim.agentId ?? claim.sessionId;
      const owner =
        caller.sessionId === null
          ? ' If you are the owner at your own terminal, run cleo session start --owner, then repeat the command.'
          : '';
      // @sync-invariant none:local-only refuses before any write; lease liveness is this device's coordination
      return engineError('E_TASK_CLAIMED', `Cannot ${operation} ${taskId}. ${message}`, {
        exitCode: ExitCode.TASK_CLAIMED,
        fix: `Stop work on ${taskId} and tell your coordinator who holds it. To go on with it, ask ${who} to release it with cleo unclaim ${taskId}, then run cleo claim ${taskId}. Notes and evidence are still accepted.${owner}`,
        details: holder,
      });
    }
    return null;
  } catch (err) {
    if (err instanceof CleoError) return cleoErrorToEngineResult(err);
    throw err;
  }
}
