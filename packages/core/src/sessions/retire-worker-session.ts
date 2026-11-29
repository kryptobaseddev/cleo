/**
 * Retire a spawned worker's CLEO session once its worker is gone (T14690).
 *
 * A worker that exits without `cleo session end` leaves its session `active`,
 * and the worktree task lock it holds then never reads as dead: the lock's
 * owner pid is the long-lived lead harness. Marking the session `orphaned`
 * (the status the idle sweep sets) and releasing its worktree locks frees the
 * worktree. No backup snapshot is taken: that belongs to an explicit
 * `session end`, and one per retired session would rotate every historical
 * snapshot out.
 *
 * @module sessions/retire-worker-session
 * @task T14690
 */

import type { Session } from '@cleocode/contracts';
import { getTaskAccessor } from '../store/data-accessor.js';
import { getSession } from '../store/session-store.js';

/**
 * Whether a session was created by a spawn for a worker: only the spawn writes
 * `spawnedBySessionId`, so a lead's or a human's session never carries it.
 *
 * @param session - The session row.
 * @returns `true` for a spawned worker session.
 */
export function isSpawnedWorkerSession(session: Pick<Session, 'spawnedBySessionId'>): boolean {
  return typeof session.spawnedBySessionId === 'string' && session.spawnedBySessionId !== '';
}

/**
 * Mark sessions `orphaned` and release the worktree task locks each holds.
 * The caller has already selected them; the rows are written one by one.
 *
 * @param projectRoot - Project root.
 * @param sessions - Active sessions to orphan.
 * @returns The task ids whose worktree locks were released.
 */
export async function orphanSessionsAndReleaseLocks(
  projectRoot: string,
  sessions: readonly Session[],
): Promise<string[]> {
  if (sessions.length === 0) return [];
  const accessor = await getTaskAccessor(projectRoot);
  const { releaseSessionWorktreeLocks } = await import('../spawn/worktree-lock-holder.js');
  const released: string[] = [];
  const endedAt = new Date().toISOString();
  for (const session of sessions) {
    await accessor.upsertSingleSession({ ...session, status: 'orphaned', endedAt });
    released.push(...releaseSessionWorktreeLocks(projectRoot, session.id));
  }
  return released;
}

/**
 * Retire the session of a worker that just exited: orphan it and release its
 * worktree locks. Only an `active` or `suspended` spawned worker session is
 * touched; a lead or human session, or one already ended, is left alone.
 * Never throws: a failure must not fail the worker-exit path, and the idle
 * sweep (`cleo session gc --workers`) still catches the session later.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The exited worker's session, when the record names one.
 * @returns `true` when the session was retired.
 */
export async function retireSpawnedWorkerSession(
  projectRoot: string,
  sessionId: string | null,
): Promise<boolean> {
  if (!sessionId) return false;
  try {
    const session = await getSession(sessionId, projectRoot);
    if (
      !session ||
      (session.status !== 'active' && session.status !== 'suspended') ||
      !isSpawnedWorkerSession(session)
    ) {
      return false;
    }
    await orphanSessionsAndReleaseLocks(projectRoot, [session]);
    return true;
  } catch {
    return false;
  }
}
