/**
 * Workers known only by their session (T15823).
 *
 * A harness starts a worker without a CLEO spawn, so no worker record exists. Its session is
 * bound to its linked worktree, and the worktree's branch names the task. This read joins the
 * two; it stores nothing and changes no session.
 *
 * @task T15823
 */

import type { OrchestrateSessionWorker } from '@cleocode/contracts';
import {
  isSessionProvenGone,
  listSessionBindingKeys,
  listSessions,
} from '../store/session-store.js';
import { listWorktreeBindings } from '../worktree/sentinel-index.js';

/** Prefix of a worktree terminal key. */
const WORKTREE_KEY = 'worktree:';

/**
 * The live sessions that work on a task in a linked worktree and have no worker record.
 *
 * @param projectRoot - Project root.
 * @param recorded - Session ids of the workers that have a record.
 * @returns One worker per session, newest first.
 * @task T15823
 */
export async function listSessionWorkers(
  projectRoot: string,
  recorded: ReadonlySet<string>,
): Promise<OrchestrateSessionWorker[]> {
  const sessions = (await listSessions({ active: true }, projectRoot)).filter(
    (session) => !recorded.has(session.id),
  );
  const keys = await listSessionBindingKeys(
    sessions.map((session) => session.id),
    projectRoot,
  );
  const inWorktree = sessions.flatMap((session) => {
    const key = keys.get(session.id)?.find((k) => k.kind === 'worktree')?.key;
    return key ? [{ session, worktree: key.slice(WORKTREE_KEY.length) }] : [];
  });
  if (inWorktree.length === 0) return [];
  const tasks = new Map(listWorktreeBindings(projectRoot).map((row) => [row.path, row.taskId]));
  const workers: OrchestrateSessionWorker[] = [];
  for (const { session, worktree } of inWorktree) {
    const taskId = tasks.get(worktree);
    if (!taskId || (await isSessionProvenGone(session.id, projectRoot))) continue;
    const parent = session.spawnedBySessionId || session.parentSessionId;
    workers.push({
      source: 'session',
      startedBy: session.spawnedBySessionId ? 'cleo' : 'harness',
      taskId,
      sessionId: session.id,
      // A session that names itself as its parent has an unknown one (T15649).
      parentSessionId: parent && parent !== session.id ? parent : null,
      agentId: session.agentHandle || session.agentIdentifier || null,
      provider: session.providerId || null,
      worktree,
      startedAt: session.startedAt,
      stoppedAt: null,
    });
  }
  return workers;
}
