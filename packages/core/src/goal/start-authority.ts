/**
 * Who may start a goal (T15448, global decision D001): the owner, an
 * orchestrator or a lead, on every OS and with no human step. A worker may only
 * request one.
 *
 * The role comes from what CLEO already records: the owner's session mark, lead
 * records and the spawn edge only a spawn writes. A spawned session is a worker
 * unless its spawner made it a lead, so neither `CLEO_AGENT_ROLE` nor spawning a
 * child promotes it. This is a guardrail with an audit trail, not a
 * cryptographic boundary: until agents have their own keys (T15383), a process
 * can still name another session.
 */
import type { GoalStartProvenance, Session } from '@cleocode/contracts';
import { listLeadRecords } from '../orchestrate/lead-records.js';
import { isOwnerSessionMark } from '../security/owner-override-auth.js';
import { isSpawnedWorkerSession, spawnHandleTaskId } from '../sessions/retire-worker-session.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { getSession, getSessionOwnerAuth, resolveBoundSession } from '../store/session-store.js';

/** The recorded standing of a session that may start a goal. */
export type GoalStartAuthority = Pick<GoalStartProvenance, 'actor' | 'onBehalfOf' | 'delegation'>;

/** What {@link resolveGoalStartAuthority} decided. */
export type GoalStartDecision =
  | { readonly allowed: true; readonly authority: GoalStartAuthority }
  | {
      readonly allowed: false;
      readonly reason: 'worker' | 'unbound' | 'unknown';
      readonly sessionId: string | null;
      readonly taskId: string | null;
    };

const OWNER = { sessionId: null, role: 'owner' } as const;

/** Read a session's authority from recorded data, following its spawners up to a root session. */
async function recordedAuthority(
  root: string,
  session: Session,
  adopted: boolean,
  seen: ReadonlySet<string> = new Set(),
): Promise<GoalStartAuthority | null> {
  if (seen.has(session.id)) return null;
  const spawned = isSpawnedWorkerSession(session);
  const record = listLeadRecords(root).find((r) => r.cleoSessionId === session.id);
  const actor = { sessionId: session.id, role: 'lead' } as const;

  if (spawned) {
    let epicId = record?.epicId ?? null;
    if (epicId === null) {
      const taskId = spawnHandleTaskId(session);
      const task = taskId ? await (await getTaskAccessor(root)).loadSingleTask(taskId) : null;
      if (task?.type !== 'epic' && task?.type !== 'saga') return null;
      epicId = task.id;
    }
    // A lead's authority is its spawner's: a worker cannot appoint one.
    const spawner = await getSession(session.spawnedBySessionId ?? '', root);
    const from =
      spawner && (await recordedAuthority(root, spawner, false, new Set([...seen, session.id])));
    if (!from) return null;
    return {
      actor,
      onBehalfOf: from.actor,
      delegation: { kind: record ? 'lead-record' : 'epic-spawn', epicId },
    };
  }

  if (record)
    return {
      actor,
      onBehalfOf: OWNER,
      delegation: { kind: 'lead-record', epicId: record.epicId },
    };
  // A session that names a parent no spawn recorded is somebody's child, not a root.
  if (session.parentSessionId) return null;
  // An agent that only adopted the owner's tab is not the owner.
  if (!adopted && isOwnerSessionMark((await getSessionOwnerAuth(session.id, root))?.token))
    return {
      actor: { sessionId: session.id, role: 'owner' },
      onBehalfOf: OWNER,
      delegation: { kind: 'owner-session', epicId: null },
    };
  const sessions = await (await getTaskAccessor(root)).loadSessions({
    newestStarted: {},
    lean: true,
  });
  return sessions.some((s) => s.spawnedBySessionId === session.id)
    ? {
        actor: { sessionId: session.id, role: 'orchestrator' },
        onBehalfOf: OWNER,
        delegation: { kind: 'spawned-sessions', epicId: null },
      }
    : null;
}

/**
 * Decide whether the calling session may start a goal, and under whose delegation.
 *
 * @param projectRoot - Project whose session store and lead records are read.
 * @returns The authority to record, or why there is none.
 */
export async function resolveGoalStartAuthority(projectRoot: string): Promise<GoalStartDecision> {
  const bound = await resolveBoundSession(projectRoot, undefined, { readOnly: true });
  if (!bound || bound.session.status !== 'active')
    return {
      allowed: false,
      reason: 'unbound',
      sessionId: bound?.session.id ?? null,
      taskId: null,
    };
  const { session } = bound;
  const refused = { sessionId: session.id, taskId: session.taskWork?.taskId ?? null };
  const role = process.env['CLEO_AGENT_ROLE']?.trim();
  // A process inside a lead's session that says it is a worker is one.
  if (role === 'worker' || role === 'subagent')
    return { allowed: false, reason: 'worker', ...refused };

  const authority = await recordedAuthority(projectRoot, session, bound.adopted === true);
  if (authority) return { allowed: true, authority };
  if (isSpawnedWorkerSession(session) || session.parentSessionId)
    return { allowed: false, reason: 'worker', ...refused };
  if (role === 'lead' || role === 'orchestrator')
    return {
      allowed: true,
      authority: {
        actor: { sessionId: session.id, role },
        onBehalfOf: OWNER,
        delegation: { kind: 'agent-role', epicId: null },
      },
    };
  return { allowed: false, reason: 'unknown', ...refused };
}
