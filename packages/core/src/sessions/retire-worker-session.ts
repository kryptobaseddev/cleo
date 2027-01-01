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
 * A session is never retired when it acts as a lead. The session row does not
 * store its spawn role, so a lead is recognised by what proves it: a lead
 * record names it, it spawned other sessions, or the task it was spawned for
 * (its `agent-<task>` handle) is an epic or saga.
 *
 * @module sessions/retire-worker-session
 * @task T14690
 */

import type { Session, SessionGcResult } from '@cleocode/contracts';
import type { WorkerRecord } from '../orchestrate/worker-records.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { getSession } from '../store/session-store.js';

/** Prefix of a spawned session's agent handle (`deriveAgentHandle`). */
const SPAWN_HANDLE_PREFIX = 'agent-';

/**
 * Whether a session was created by a spawn: only the spawn writes
 * `spawnedBySessionId`, so a human's session never carries it.
 *
 * @param session - The session row.
 * @returns `true` for a spawned session (worker or lead).
 */
export function isSpawnedWorkerSession(session: Pick<Session, 'spawnedBySessionId'>): boolean {
  return typeof session.spawnedBySessionId === 'string' && session.spawnedBySessionId !== '';
}

/**
 * The task named by a spawned session's `agent-<task>` handle.
 *
 * @param session - The session row.
 * @returns The task id, or `null` when the handle names none.
 */
export function spawnHandleTaskId(session: Pick<Session, 'agentHandle'>): string | null {
  const handle = session.agentHandle ?? '';
  return handle.startsWith(SPAWN_HANDLE_PREFIX)
    ? handle.slice(SPAWN_HANDLE_PREFIX.length).toUpperCase()
    : null;
}

/** The task a spawned session was allocated for: its handle's, else its current one. */
function spawnedTaskId(session: Session): string | null {
  return spawnHandleTaskId(session) ?? session.taskWork?.taskId ?? null;
}

/**
 * Drop every candidate that acts as a lead: a lead record names it, any
 * session in `all` was spawned by it, or it was spawned for an epic or saga.
 * An unreadable lead-record directory or task keeps the candidate out.
 *
 * @param projectRoot - Project root.
 * @param candidates - Spawned sessions under consideration.
 * @param all - Every session row (to find the ones a candidate spawned).
 * @returns The candidates that are plain workers.
 */
export async function excludeLeadSessions(
  projectRoot: string,
  candidates: readonly Session[],
  all: readonly Session[],
): Promise<Session[]> {
  if (candidates.length === 0) return [];
  const leads = new Set<string>();
  for (const s of all) if (s.spawnedBySessionId) leads.add(s.spawnedBySessionId);
  try {
    const { listLeadRecords } = await import('../orchestrate/lead-records.js');
    for (const record of listLeadRecords(projectRoot)) leads.add(record.cleoSessionId);
  } catch {
    return [];
  }
  const accessor = await getTaskAccessor(projectRoot);
  const workers: Session[] = [];
  for (const session of candidates) {
    if (leads.has(session.id)) continue;
    const taskId = spawnedTaskId(session);
    if (taskId) {
      try {
        const type = (await accessor.loadSingleTask(taskId))?.type;
        if (type === 'epic' || type === 'saga') continue;
      } catch {
        continue;
      }
    }
    workers.push(session);
  }
  return workers;
}

/**
 * Whether a session's Orca custody is settled (T14690): every current Orca
 * record naming it has exact resource-release proof. Orca custody outlives
 * physical exit only while a dispatch still holds its resources; a retry
 * successor reuses the same session and, until released, keeps it unsettled.
 * A session with no Orca record is settled (nothing to retain).
 *
 * @param sessionId - The session.
 * @param records - Every worker record.
 * @returns `true` when no current Orca dispatch of the session is unreleased.
 */
export function orcaCustodySettled(sessionId: string, records: readonly WorkerRecord[]): boolean {
  return records.every(
    (r) =>
      r.sessionId !== sessionId ||
      !r.execution ||
      Boolean(r.retiredAt) ||
      Boolean(r.resourceRelease),
  );
}

/**
 * Mark sessions `orphaned` and release the worktree task locks each holds.
 * The caller has already selected them; the rows are written one by one. A session
 * whose end was killed is `ended` with the note that end was given (T16281).
 *
 * @param projectRoot - Project root.
 * @param sessions - Active sessions to orphan.
 * @param now - Clock of a sweep: a session whose end may still run is kept. Omit it when
 *   the process of each session is known to be gone.
 * @returns The sessions closed, the task ids whose worktree locks were released, and the
 *   sessions left open because the note of their killed end could not be read or stored.
 */
export async function orphanSessionsAndReleaseLocks(
  projectRoot: string,
  sessions: readonly Session[],
  now?: number,
): Promise<{
  closed: string[];
  locksReleased: string[];
  unrecovered: NonNullable<SessionGcResult['unrecovered']>;
}> {
  const unrecovered: NonNullable<SessionGcResult['unrecovered']> = [];
  const closed: string[] = [];
  const locksReleased: string[] = [];
  if (sessions.length === 0) return { closed, locksReleased, unrecovered };
  const accessor = await getTaskAccessor(projectRoot);
  const { releaseSessionWorktreeLocks } = await import('../spawn/worktree-lock-holder.js');
  // T14776 AC3: a lease that expired must not free a worktree that holds unsaved work.
  const { findUnsavedTaskWork } = await import('../worktree/unsaved-gate.js');
  const keepUnsaved = (taskId: string) => findUnsavedTaskWork(projectRoot, taskId);
  const { closeWithSavedNote } = await import('./orphan-recovery.js');
  const endedAt = new Date().toISOString();
  for (const session of sessions) {
    const recovery = await closeWithSavedNote(projectRoot, session, { now });
    if (recovery === 'kept') continue;
    if (typeof recovery === 'object') {
      unrecovered.push({ sessionId: session.id, message: recovery.failed });
      continue;
    }
    if (recovery === 'none') {
      await accessor.upsertSingleSession({ ...session, status: 'orphaned', endedAt });
    }
    closed.push(session.id);
    locksReleased.push(...releaseSessionWorktreeLocks(projectRoot, session.id, { keepUnsaved }));
  }
  return { closed, locksReleased, unrecovered };
}

/**
 * Retire the session of a worker that is gone: orphan it and release its
 * worktree locks. Only an `active` or `suspended` spawned worker session is
 * touched; a lead, a human session, or one already ended is left alone.
 * Never throws: a failure must not fail the worker-exit path, and the idle
 * sweep (`cleo session gc --workers`) still catches the session later.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The worker's session, when the record names one.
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
    const all = await (await getTaskAccessor(projectRoot)).loadSessions();
    const [worker] = await excludeLeadSessions(projectRoot, [session], all);
    if (!worker) return false;
    return (await orphanSessionsAndReleaseLocks(projectRoot, [worker])).closed.length > 0;
  } catch {
    return false;
  }
}
