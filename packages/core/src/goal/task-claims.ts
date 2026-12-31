/**
 * The claims on the tasks of a goal that another session continues (T16660).
 *
 * A takeover gives the goal a new holder, while its tasks stay claimed by the old one. The claims
 * of the old goal holder move with the goal when it is proven gone, by the same audited take-over
 * as `cleo claim <id> --take-over`. Any other claim stays, and is named with its holder: that of a
 * gone worker too, because whoever takes it counts as an author of the task (decision of the lead).
 *
 * @task T16660
 */

import type { TaskClaim } from '@cleocode/contracts';
import { isSettledChild } from '@cleocode/contracts/status-registry.js';
import { judgeClaimHolder } from '../sessions/orphan-recovery.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { resolveBoundSession } from '../store/session-store.js';
import { claimClockNow, isLiveClaim } from '../store/task-claim.js';
import { taskClaim } from '../tasks/engine-wrap-ops.js';

/** A claim that stayed with the session that holds it. */
export interface KeptGoalClaim {
  /** The task. */
  readonly taskId: string;
  /** The holder: its session, and its agent when that is known. */
  readonly holder: Pick<TaskClaim, 'sessionId' | 'agentId'>;
  /** Why it did not move, in plain words. */
  readonly why: string;
  /** What the new holder of the goal does about it. */
  readonly fix: string;
}

/** What became of the claims on the tasks of a goal. */
export interface GoalClaims {
  /** Tasks whose claim the calling session holds now, with the session it came from. */
  readonly moved: readonly { readonly taskId: string; readonly from: string }[];
  /** Tasks another session still holds. */
  readonly kept: readonly KeptGoalClaim[];
  /** Why the claims could not be looked at, when that failed. The goal has moved all the same. */
  readonly unread?: string;
}

/**
 * Move the claims of the old goal holder to the calling session when that holder is gone.
 *
 * @param projectRoot - Checkout of the goal.
 * @param taskIds - The tasks the goal names.
 * @param formerHolder - CLEO session that held the goal before, or `null` when CLEO cannot tell.
 * @returns What moved and what stayed; `undefined` when no other session holds one of them.
 */
export async function moveGoalClaims(
  projectRoot: string,
  taskIds: readonly string[],
  formerHolder: string | null,
): Promise<GoalClaims | undefined> {
  if (taskIds.length === 0) return undefined;
  const accessor = await getTaskAccessor(projectRoot);
  const bound = await resolveBoundSession(projectRoot, undefined, { readOnly: true }).catch(
    () => null,
  );
  const moved: { taskId: string; from: string }[] = [];
  const kept: KeptGoalClaim[] = [];
  for (const taskId of new Set(taskIds)) {
    const task = await accessor.loadSingleTask(taskId);
    const claim = task?.claim;
    if (!claim || isSettledChild(task.status)) continue;
    if (claim.sessionId === bound?.session.id) continue;
    const { sessionId, agentId } = claim;
    const holder = { sessionId, agentId };
    const command = `cleo claim ${taskId} --take-over`;
    const judged = await judgeClaimHolder(projectRoot, claim);
    if (judged.state !== 'gone') {
      const lapsed = !isLiveClaim(claim, claimClockNow());
      const why =
        judged.state === 'live'
          ? 'its holder still works'
          : judged.state === 'waiting'
            ? 'its holder is gone, but work it started may still run'
            : `nothing proves its holder gone: ${judged.why}`;
      const from = judged.state === 'waiting' ? judged.until : lapsed ? null : claim.leaseExpiresAt;
      const fix =
        judged.state === 'live'
          ? `Ask ${agentId ?? sessionId} to release it: cleo unclaim ${taskId}`
          : from === null
            ? `When that session is gone: ${command}`
            : `From ${from}, when that session is gone: ${command}`;
      kept.push({ taskId, holder, why, fix });
      continue;
    }
    if (sessionId !== formerHolder) {
      const why = formerHolder
        ? 'its holder is gone, but did not hold the goal'
        : 'its holder is gone, but CLEO cannot tell whether it held the goal';
      kept.push({ taskId, holder, why, fix: `Whoever goes on with the task runs: ${command}` });
      continue;
    }
    const taken = await taskClaim(projectRoot, {
      taskId,
      takeOver: true,
      // Only the claim that was judged, not a newer one.
      ...(claim.epoch !== undefined && { expectedEpoch: claim.epoch }),
    });
    if (taken.success) {
      moved.push({ taskId, from: sessionId });
      continue;
    }
    const { code, message, fix = command } = taken.error;
    // Starting a session moves no claim yet, so the step after it is named too.
    const then = code === 'E_SESSION_UNBOUND' ? `. Then run: ${command}` : '';
    kept.push({ taskId, holder, why: message, fix: `${fix}${then}` });
  }
  return moved.length + kept.length > 0 ? { moved, kept } : undefined;
}
