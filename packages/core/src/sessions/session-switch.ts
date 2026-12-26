/**
 * Switch to a different session.
 *
 * @task T4782
 * @epic T4654
 */

import type { Session, TaskWorkState } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { resolveBoundSession } from '../store/session-store.js';
import { runWithWriteActorOp } from '../store/sync/write-actor.js';
import { readFocusState, writeFocusState } from './focus-state-store.js';

/**
 * Switch to a different session.
 * Suspends the current active session and activates the target.
 * Throws if session not found or archived.
 */
export async function switchSession(projectRoot: string, sessionId: string): Promise<Session> {
  const accessor = await getTaskAccessor(projectRoot);

  const sessions = await accessor.loadSessions();

  // Find target session
  const targetSession = sessions.find((s) => s.id === sessionId);

  if (!targetSession) {
    throw new CleoError(ExitCode.SESSION_NOT_FOUND, `Session '${sessionId}' not found`);
  }

  if ((targetSession.status as string) === 'archived') {
    throw new CleoError(
      ExitCode.SESSION_NOT_FOUND,
      `Session '${sessionId}' is archived and cannot be switched to`,
    );
  }

  const { assertSessionHolder } = await import('./role-guard.js');
  await assertSessionHolder(projectRoot, sessionId);
  const now = new Date().toISOString();

  // Suspend the CALLER's current session (if different from target). T11640 —
  // identity resolution (connection-handle → CLEO_SESSION_ID → most-recent-
  // active) so a switch suspends the agent's OWN session, not whoever wrote the
  // DB last. T12500 — bound tiers only: an unbound caller suspends NOTHING
  // rather than the newest active row, which is another agent's session.
  const currentActive = (await resolveBoundSession(projectRoot))?.session ?? null;
  if (currentActive && currentActive.status === 'active' && currentActive.id !== sessionId) {
    currentActive.status = 'suspended';
    Object.assign(currentActive, { suspendedAt: now });
    if (currentActive.stats) {
      currentActive.stats.suspendCount = (currentActive.stats.suspendCount || 0) + 1;
    }
    await accessor.upsertSingleSession(currentActive);
  }

  // Activate the target session
  targetSession.status = 'active';
  Object.assign(targetSession, { suspendedAt: null });
  targetSession.endedAt = undefined;
  targetSession.resumeCount = (targetSession.resumeCount || 0) + 1;

  // T11345 — update the TARGET session's per-session focus_state (keyed by the
  // session being switched TO), not the global key.
  if (targetSession.taskWork?.taskId) {
    const focus = (await readFocusState(accessor, sessionId)) ?? ({} as TaskWorkState);
    focus.currentTask = targetSession.taskWork.taskId;
    await writeFocusState(accessor, sessionId, focus);
  }

  // Reactivating an ended or orphaned session leaves a terminal status
  // (T12940): its transaction names the command, so receivers accept it.
  await runWithWriteActorOp('session.switch', () => accessor.upsertSingleSession(targetSession));

  return targetSession;
}
