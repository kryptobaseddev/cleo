/**
 * Who may start a goal (T15448, global decision D001): the owner, an
 * orchestrator or a lead, on every OS and with no human step. A worker may only
 * request one.
 *
 * The role comes from what CLEO already records: the owner's session mark, lead
 * records, the spawn edge only a spawn writes, and the project lead seat
 * (AgentMBX's live lead, else the project office). A spawned session is a worker
 * unless its spawner made it a lead, so neither `CLEO_AGENT_ROLE` nor spawning a
 * child promotes it. This is a guardrail with an audit trail, not a
 * cryptographic boundary: until agents have their own keys (T15383), a process
 * can still name another session.
 */
import type { GoalStartProvenance, Session } from '@cleocode/contracts';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { listLeadRecords } from '../orchestrate/lead-records.js';
import { isOwnerSessionMark } from '../security/owner-override-auth.js';
import { isSpawnedWorkerSession, spawnHandleTaskId } from '../sessions/retire-worker-session.js';
import { resolveTerminalKeys, TERMINAL_KEY_SOURCES } from '../sessions/terminal-identity.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  getSession,
  getSessionOwnerAuth,
  isChildSession,
  isImplicitSession,
  readProviderBinding,
  resolveBoundSession,
} from '../store/session-store.js';

/** The recorded standing of a session that may start a goal. */
export type GoalStartAuthority = Pick<GoalStartProvenance, 'actor' | 'onBehalfOf' | 'delegation'>;

/** What {@link resolveGoalStartAuthority} decided. */
export type GoalStartDecision =
  | {
      readonly allowed: true;
      readonly authority: GoalStartAuthority;
      /** The caller's harness session, which the runtime ties the goal to; `null` when unknown. */
      readonly harnessSessionId: string | null;
      /** Dispatcher provider for this same session, when known. */
      readonly provider: string | undefined;
    }
  | {
      readonly allowed: false;
      readonly reason: 'worker' | 'unbound' | 'adopted' | 'implicit' | 'unknown';
      readonly sessionId: string | null;
      readonly taskId: string | null;
      readonly harnessSessionId: string | null;
    };

const OWNER = { sessionId: null, role: 'owner' } as const;

/** Read a session's authority from recorded data, following its spawners up to a root session. */
async function recordedAuthority(
  root: string,
  session: Session,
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
    // A lead's authority is its spawner's: a worker cannot appoint one, and it ends with the spawner.
    const spawner = await getSession(session.spawnedBySessionId ?? '', root);
    const from =
      spawner?.status === 'active' &&
      (await recordedAuthority(root, spawner, new Set([...seen, session.id])));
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
  if (isOwnerSessionMark((await getSessionOwnerAuth(session.id, root))?.token))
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
 * Whether the session holds the project office (T15825), for a project whose lead
 * AgentMBX does not name. A live AgentMBX lead always wins. The office names an agent,
 * so only the handle recorded with `--agent` counts, never the `CLEO_AGENT_ID`
 * fallback, and no other live session may share that name or this harness. A lead that
 * restarted under its name keeps the seat; a spawned session or a live session's child does not.
 */
async function holdsProjectOffice(root: string, session: Session): Promise<boolean> {
  const agent = session.agentHandle;
  if (!agent) return false;
  const { readSessionSeat } = await import('../sessions/session-end-release.js');
  if ((await readSessionSeat(root, agent)) === null) return false;
  const { observeLeadSeat } = await import('../sessions/resume-lead.js');
  const projectId = readDeclaredProjectIdentity(root)?.projectId ?? null;
  if ((await observeLeadSeat(root, projectId)).incumbent.state === 'live') return false;
  const { harnessDoubt } = await import('../sessions/lead-checkpoint.js');
  if (await harnessDoubt(root, session, agent)) return false;
  const { duplicateSessions } = await import('../sessions/role-guard.js');
  const { duplicateSessions: copies = [] } = await duplicateSessions(root, true);
  return !copies.some((c) => c.role === `agent:${agent}`);
}

/** Take the session id and its provider from the same lead record or terminal key. */
function harnessSessionOf(root: string, sessionId: string | null) {
  const record = listLeadRecords(root).find((r) => r.cleoSessionId === sessionId);
  if (record)
    return {
      harnessSessionId: record.providerSessionId,
      provider: TERMINAL_KEY_SOURCES.find((s) => s.mailboxCli === record.providerCli)?.origin,
    };
  const key = resolveTerminalKeys().find((k) => k.kind === 'provider');
  return {
    harnessSessionId: key ? key.key.slice(`env:${key.source}=`.length) : null,
    provider: TERMINAL_KEY_SOURCES.find((s) => s.envVar === key?.source)?.origin,
  };
}

/** Resolve an explicit delegation only from an unambiguous active project binding. */
export async function delegatedGoalProvider(
  root: string,
  target: string,
): Promise<string | undefined> {
  // An agent-qualified key is not a harness session id.
  if (target.includes('|')) return;
  let provider: string | undefined;
  for (const source of TERMINAL_KEY_SOURCES) {
    if (source.kind !== 'provider') continue;
    const owner = await readProviderBinding(`env:${source.envVar}=${target}`, root);
    if (!owner || (await getSession(owner, root))?.status !== 'active') continue;
    if (provider) return;
    provider = source.origin;
  }
  return provider;
}

/**
 * Decide whether the calling session may start a goal, and under whose delegation.
 *
 * @param projectRoot - Project whose session store and lead records are read.
 * @returns The authority to record, or why there is none.
 */
export async function resolveGoalStartAuthority(projectRoot: string): Promise<GoalStartDecision> {
  const bound = await resolveBoundSession(projectRoot, undefined, { readOnly: true });
  // An adopted session's lead record names someone else's harness session.
  const { harnessSessionId, provider } = harnessSessionOf(
    projectRoot,
    bound && !bound.adopted ? bound.session.id : null,
  );
  if (!bound || bound.session.status !== 'active')
    return {
      allowed: false,
      reason: 'unbound',
      sessionId: bound?.session.id ?? null,
      taskId: null,
      harnessSessionId,
    };
  const { session } = bound;
  const refused = {
    sessionId: session.id,
    taskId: session.taskWork?.taskId ?? null,
    harnessSessionId,
  };
  const role = process.env['CLEO_AGENT_ROLE']?.trim();
  // A process inside a lead's session that says it is a worker is one.
  if (role === 'worker' || role === 'subagent')
    return { allowed: false, reason: 'worker', ...refused };

  // An agent that only adopted a human's tab has none of that session's standing.
  if (bound.adopted) return { allowed: false, reason: 'adopted', ...refused };

  // T15649: any process in the harness may have made CLEO start it, so it proves no role.
  if (isImplicitSession(session)) return { allowed: false, reason: 'implicit', ...refused };

  const authority = await recordedAuthority(projectRoot, session);
  if (authority) return { allowed: true, authority, harnessSessionId, provider };
  const { harnessDoubt, isLeadSession } = await import('../sessions/lead-checkpoint.js');
  const child = isChildSession(session);
  // A declared role is inherited by every child process, so it counts only in a harness no
  // other live session shares.
  if (
    (role === 'lead' || role === 'orchestrator') &&
    !child &&
    !(await harnessDoubt(projectRoot, session))
  )
    return {
      allowed: true,
      harnessSessionId,
      provider,
      authority: {
        actor: { sessionId: session.id, role },
        onBehalfOf: OWNER,
        delegation: { kind: 'agent-role', epicId: null },
      },
    };
  if (
    (await isLeadSession(projectRoot, session)) ||
    (await holdsProjectOffice(projectRoot, session))
  )
    return {
      allowed: true,
      harnessSessionId,
      provider,
      authority: {
        actor: { sessionId: session.id, role: 'lead' },
        onBehalfOf: OWNER,
        delegation: { kind: 'project-lead', epicId: null },
      },
    };
  return { allowed: false, reason: child ? 'worker' : 'unknown', ...refused };
}
