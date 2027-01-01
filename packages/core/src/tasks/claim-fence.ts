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

import type { DataAccessor, TaskClaim } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { ensureAgentSession, getSession, resolveBoundSession } from '../store/session-store.js';
import { claimAllows, claimClockNow, isLiveClaim, taskClaimedError } from '../store/task-claim.js';

/** Operations that finish a task or change its status. */
const FENCED = new Set(['complete', 'update', 'cancel', 'delete', 'bulk-move']);

type Params = Readonly<Record<string, unknown>>;

/** The tasks whose status `operation` would change; empty when the fence does not apply. */
async function fencedTasks(acc: DataAccessor, operation: string, params: Params) {
  const { taskId, taskIds, status } = params;
  if (operation === 'bulk-move') {
    if (status === undefined || !Array.isArray(taskIds)) return [];
    return taskIds.filter((id): id is string => typeof id === 'string');
  }
  if (typeof taskId !== 'string') return [];
  const cascades =
    (operation === 'cancel' && params['children'] === 'cascade') ||
    (operation === 'delete' && params['cascade'] === true);
  return cascades ? (await acc.getSubtree(taskId)).map((task) => task.id) : [taskId];
}

/** Whether the store itself compares the epoch of this write with that of the stored claim. */
const comparesEpoch = (operation: string) => operation === 'complete' || operation === 'update';

/** The caller of the command. */
interface Caller {
  readonly sessionId: string | null;
  readonly agentId: string | null;
  /** A remote caller has none of the standing of the host process that serves it. */
  readonly remote: boolean;
}

async function callerOf(projectRoot: string): Promise<Caller> {
  // T14269: an agent in a shared harness session acts as its own session.
  await ensureAgentSession(projectRoot);
  const { resolveClaimAgent } = await import('../task-work/claims.js');
  const bound = await resolveBoundSession(projectRoot);
  return {
    sessionId: bound?.session.id ?? null,
    agentId: resolveClaimAgent(bound?.session),
    remote: bound?.via === 'connection',
  };
}

/**
 * Whether the holder's own record names the caller as the session above it: the one that spawned
 * it, or the one whose harness it runs in. This differs from the rule of a claim, which reads the
 * caller's record and so must not trust a parent the caller declared; a parent named by the holder
 * gives away only the holder's own task. An agent that started again can have its earlier session
 * as its parent, and that one lost the task.
 */
async function isAboveHolder(projectRoot: string, caller: Caller, claim: TaskClaim) {
  if (caller.sessionId === null) return false;
  const holder = await getSession(claim.sessionId, projectRoot);
  if (holder?.spawnedBySessionId === caller.sessionId) return true;
  return (
    holder?.parentSessionId === caller.sessionId &&
    (caller.agentId === null || caller.agentId !== claim.agentId)
  );
}

/** What the refused caller can do; it never offers to override a live holder. */
async function nextStep(
  caller: Caller,
  held: readonly { readonly taskId: string; readonly claim: TaskClaim }[],
): Promise<string> {
  const steps = held.map(({ taskId, claim }) => {
    const who = claim.agentId ?? claim.sessionId;
    return `To go on with ${taskId}, ask ${who} to release it with cleo unclaim ${taskId}, then run cleo claim ${taskId}. If the holder is gone, or after ${claim.leaseExpiresAt}, a lead runs cleo claim ${taskId} --take-over.`;
  });
  const { ownerMarkRefusal } = await import('../security/owner-override-auth.js');
  const owner =
    caller.sessionId === null
      ? ' If you are the owner at your own terminal, run cleo session start --owner, then repeat the command.'
      : ownerMarkRefusal() === null
        ? ' If you are the owner at your own terminal, run cleo session end, then cleo session start --owner, then repeat the command.'
        : '';
  return `Stop this work and tell your coordinator who holds it. ${steps.join(' ')} Notes and evidence are still accepted.${owner}`;
}

/**
 * Check the claims before a command finishes a task or changes its status.
 *
 * Passes the holder, the session above the holder, and the owner or a recorded lead. Having
 * spawned other sessions is no standing here. An expired claim, or none, refuses nobody. With a
 * cascade one held descendant refuses the whole command.
 *
 * @param projectRoot - Project of the task.
 * @param operation - Operation of the tasks domain.
 * @param params - Its parameters.
 * @returns The `E_TASK_CLAIMED` refusal, or what to add to the parameters: for the holder, and for a
 *   task nobody works on, the epoch read here. The write compares it, so a claim in between still
 *   refuses the command.
 * @example
 * ```ts
 * const fence = await checkClaimFence(root, 'complete', { taskId: 'T1' });
 * ```
 */
export async function checkClaimFence(
  projectRoot: string,
  operation: string,
  params: Params,
): Promise<EngineResult<{ fencedEpoch?: number }>> {
  if (!FENCED.has(operation)) return engineSuccess({});
  // Only the fence sets this epoch: the key is always there, so it replaces what a caller sent.
  const passed = engineSuccess({ fencedEpoch: undefined });
  if (comparesEpoch(operation) && params['expectedEpoch'] !== undefined) return passed;
  // `--status active` is a start, which refuses another holder itself.
  if (operation === 'update' && [undefined, 'active'].includes(params['status'] as string))
    return passed;
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const now = claimClockNow();
    let caller: Caller | undefined;
    const held: { taskId: string; claim: TaskClaim }[] = [];
    for (const taskId of await fencedTasks(accessor, operation, params)) {
      const task = await accessor.loadSingleTask(taskId);
      if (!task) continue;
      const { claim } = task;
      const live = claim !== undefined && isLiveClaim(claim, now);
      if (live) caller ??= await callerOf(projectRoot);
      // The rule of a release, and of the write of a completion: the session decides, also when it
      // claimed under another agent's name.
      if (!live || !caller || claimAllows(claim, 'release', caller.sessionId, now)) {
        if (comparesEpoch(operation))
          return engineSuccess({ fencedEpoch: claim?.epoch ?? task.claimEpoch ?? 0 });
      } else if (!(await isAboveHolder(projectRoot, caller, claim))) {
        held.push({ taskId, claim });
      }
    }
    const [first] = held;
    if (!caller || !first) return passed;
    if (!caller.remote) {
      const { resolveGoalStartAuthority } = await import('../goal/start-authority.js');
      const standing = await resolveGoalStartAuthority(projectRoot, undefined, false);
      if (standing.allowed) return passed;
    }
    const { sessionId, agentId } = caller;
    const refusals = held.map(({ taskId, claim }) =>
      taskClaimedError(taskId, claim, { sessionId, agentId }, now),
    );
    // A live holder is asked, never overridden, so the override flag stays out of the answer.
    const { override: _override, ...details }: Record<string, unknown> = {
      ...refusals[0]?.details,
    };
    // @sync-invariant none:local-only refuses before any write; lease liveness is this device's coordination
    return engineError(
      'E_TASK_CLAIMED',
      `Cannot ${operation} ${params['taskId'] ?? first.taskId}; nothing was changed. ${refusals.map((r) => r.message).join(' ')}`,
      {
        exitCode: ExitCode.TASK_CLAIMED,
        fix: await nextStep(caller, held),
        details: { ...details, heldTasks: held.map(({ taskId }) => taskId) },
      },
    );
  } catch (err) {
    if (err instanceof CleoError) return cleoErrorToEngineResult(err);
    throw err;
  }
}
