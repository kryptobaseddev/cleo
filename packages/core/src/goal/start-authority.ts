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
  isParentOver,
  listProviderSessions,
  readProviderBinding,
  resolveBoundSession,
  sessionLastSeenMs,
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
      readonly reason: 'worker' | 'unbound' | 'adopted' | 'implicit' | 'undeclared' | 'unknown';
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
  isOwnRoot = false,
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
  if (session.parentSessionId && !isOwnRoot) return null;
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

/** Whether a spawned session is anywhere above this one: a worker's successor stays a worker (T15825). */
async function hasSpawnedAncestor(root: string, session: Session): Promise<boolean> {
  const seen = new Set([session.id]);
  let id = session.parentSessionId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const parent = await getSession(id, root);
    if (parent && isSpawnedWorkerSession(parent)) return true;
    id = parent?.parentSessionId;
  }
  return false;
}

/**
 * Whether the session holds the project office (T15825), for a project whose lead
 * AgentMBX does not name. The office names an agent, so only the handle recorded with
 * `--agent` counts, never the `CLEO_AGENT_ID` fallback, and no other live session may
 * share that name or this harness.
 */
async function holdsProjectOffice(root: string, session: Session): Promise<boolean> {
  const agent = session.agentHandle;
  if (!agent) return false;
  const { currentOfficeProjectId, openOfficeStore, parseOfficeScope, showOffice } = await import(
    '../agents/office.js'
  );
  const projectId = await currentOfficeProjectId(root);
  if (!projectId) return false;
  const scope = parseOfficeScope('project', projectId);
  const { office } = showOffice(await openOfficeStore(), scope, { eventLimit: 1 });
  // A lapsed office keeps its holder's name, but the designation behind it has expired.
  if (office.state !== 'held' || office.holder !== agent) return false;
  // A current designation is the owner's own record, so it suffices once AgentMBX answers that
  // it has no lead, or that its lead's term ended. A live or stale lead contests the seat, and
  // no answer (unreachable, or disabled by the caller's own environment) is not a vacancy.
  const { observeLead } = await import('../sessions/resume-lead.js');
  const lead = await observeLead(root, projectId);
  const vacant =
    lead.state === 'unknown'
      ? lead.reason === 'no-local-record'
      : lead.state === 'expired' || lead.state === 'revoked';
  if (!vacant) return false;
  const { harnessDoubt } = await import('../sessions/lead-checkpoint.js');
  if (await harnessDoubt(root, session, agent)) return false;
  const { duplicateSessions } = await import('../sessions/role-guard.js');
  const { duplicateSessions: copies = [] } = await duplicateSessions(root, true);
  return !copies.some((c) => c.role === `agent:${agent}`);
}

/**
 * Whether the caller is the agent of a harness conversation no spawn recorded, acting in a
 * session of that conversation (T16228). The harness itself tells its native subagents apart,
 * so neither an implicit start nor a parent session leaves doubt. A harness without that
 * evidence, such as Claude Code, never passes.
 */
async function ownsConversation(root: string, session: Session): Promise<boolean> {
  const key = resolveTerminalKeys().find((k) => k.kind === 'provider');
  const source = TERMINAL_KEY_SOURCES.find((s) => s.envVar === key?.source);
  if (!key || !source?.rootEnvVar) return false;
  if (process.env[source.rootEnvVar]?.trim() !== key.key.slice(`env:${key.source}=`.length))
    return false;
  const ids = new Set(await listProviderSessions(key.key, root));
  if (!ids.has(session.id)) return false;
  // A worker's conversation stays a worker's, whatever session it opens next.
  for (const id of ids) {
    const other = await getSession(id, root);
    if (other && isSpawnedWorkerSession(other)) return false;
  }
  return !isSpawnedWorkerSession(session) && !(await hasSpawnedAncestor(root, session));
}

/** Where a refused worker sends its request (T16228). */
export interface GoalRequestRoute {
  /** A task that exists: the worker's own, else the goal's, else that of a session above it. */
  readonly taskId: string | null;
  /** The live session that may start the goal or delegate it. */
  readonly lead: { readonly sessionId: string; readonly agent: string | null } | null;
}

/**
 * The task and the lead for a worker's goal request.
 *
 * @param root - Project whose sessions and tasks are read.
 * @param sessionId - The refused session.
 * @param goalTasks - Tasks the goal links.
 * @returns The first real task and the nearest live session above it with authority.
 */
export async function goalRequestRoute(
  root: string,
  sessionId: string,
  goalTasks: readonly string[],
): Promise<GoalRequestRoute> {
  const own = await getSession(sessionId, root);
  const seen = new Set<string>();
  const tasks: (string | null | undefined)[] = [];
  let lead: Session | null = null;
  for (let at = own; at && !seen.has(at.id) && !lead; ) {
    seen.add(at.id);
    tasks.push(at.taskWork?.taskId, spawnHandleTaskId(at));
    if (at === own) tasks.push(...goalTasks);
    const above = at.spawnedBySessionId || at.parentSessionId;
    if (at.status === 'active' && ((await recordedAuthority(root, at)) || (at !== own && !above)))
      lead = at;
    at = above ? await getSession(above, root) : null;
  }
  const accessor = await getTaskAccessor(root);
  let taskId: string | null = null;
  for (const id of tasks) if (id && !taskId && (await accessor.loadSingleTask(id))) taskId = id;
  return {
    taskId,
    lead: lead && { sessionId: lead.id, agent: lead.agentHandle || lead.agentIdentifier || null },
  };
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

/** Project records for a harness session, including agent-qualified bindings. */
async function goalSessions(root: string, target: string, harness?: string) {
  const active: { provider: string; session: Session }[] = [];
  // An agent-qualified key is not a harness session id.
  if (!target || target.includes('|')) return active;
  const match = harness ? (await import('./start-wiring.js')).goalHarnessOf : null;
  const leads = listLeadRecords(root).filter((r) => r.providerSessionId === target);
  for (const source of TERMINAL_KEY_SOURCES) {
    if (source.kind !== 'provider' || (match && match(source.origin) !== harness)) continue;
    const sessions = [
      ...leads.filter((r) => r.providerCli === source.mailboxCli).map((r) => r.cleoSessionId),
      ...(await listProviderSessions(`env:${source.envVar}=${target}`, root)),
    ];
    for (const id of new Set(sessions)) {
      const session = await getSession(id, root);
      if (session?.status === 'active') active.push({ provider: source.origin, session });
    }
  }
  return active;
}

/** The provider of a delegated start, only when all active sessions agree. */
export async function delegatedGoalProvider(
  root: string,
  target: string,
): Promise<string | undefined> {
  const providers = new Set((await goalSessions(root, target)).map((row) => row.provider));
  const [provider] = providers;
  return providers.size === 1 ? provider : undefined;
}

/** Only an unambiguous, active project binding can name the driver of a hosted goal. */
export async function goalHolder(
  root: string,
  harness: string,
  target: string,
): Promise<string | null> {
  const matches = await goalSessions(root, target, harness);
  return matches.length === 1 ? (matches[0]?.session.agentHandle ?? null) : null;
}

/**
 * The CLEO session of the harness session that held a goal, gone or not (T16660). A session of
 * an agent that only shared the harness is not the holder, so an agent-qualified binding never
 * answers here.
 *
 * @param root - Project whose sessions and lead records are read.
 * @param harness - The harness, as the goal runtime names it.
 * @param target - Its session id.
 * @returns The session, or `null` when none or several are recorded.
 */
export async function formerGoalHolder(
  root: string,
  harness: string,
  target: string,
): Promise<string | null> {
  if (!target || target.includes('|')) return null;
  const { goalHarnessOf } = await import('./start-wiring.js');
  const found = new Set<string>();
  for (const source of TERMINAL_KEY_SOURCES) {
    if (source.kind !== 'provider' || goalHarnessOf(source.origin) !== harness) continue;
    for (const lead of listLeadRecords(root))
      if (lead.providerSessionId === target && lead.providerCli === source.mailboxCli)
        found.add(lead.cleoSessionId);
    const bound = await readProviderBinding(`env:${source.envVar}=${target}`, root);
    if (bound) found.add(bound);
  }
  const [only] = found;
  return found.size === 1 && only !== undefined ? only : null;
}

/**
 * When the harness session that holds a goal last did anything in CLEO (T16686). A turn that ends
 * without a Stop leaves no other trace here.
 *
 * @param root - Project whose sessions are read.
 * @param harness - The harness, as the goal runtime names it.
 * @param target - Its session id.
 * @returns Epoch milliseconds, or `null` when no open session is known for it.
 */
export async function goalHolderSeenAt(
  root: string,
  harness: string,
  target: string,
): Promise<number | null> {
  const id = await formerGoalHolder(root, harness, target);
  const session = id ? await getSession(id, root) : null;
  if (session?.status !== 'active') return null;
  const at = sessionLastSeenMs(session);
  return Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * The shell command that records which harness `target` runs in. It acts only where `target`
 * is the one harness session id exported, so no other conversation can bind itself instead.
 */
export function recordHarnessCommand(target: string): string {
  const ids = TERMINAL_KEY_SOURCES.filter((s) => s.kind === 'provider').map((s) => `$${s.envVar}`);
  const quoted = `'${target.replaceAll("'", `'\\''`)}'`;
  return `[ "${ids.join('')}" = ${quoted} ] && env -u CLEO_SESSION_ID cleo session resume "$CLEO_SESSION_ID"`;
}

/**
 * Decide whether the calling session may start a goal, and under whose delegation.
 *
 * @param projectRoot - Project whose session store and lead records are read.
 * @param target - Harness session the goal is meant for; the caller's own when omitted.
 * @returns The authority to record, or why there is none.
 */
export async function resolveGoalStartAuthority(
  projectRoot: string,
  target?: string,
): Promise<GoalStartDecision> {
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

  // T16745: opened again, the conversation has nobody left above it that no spawn recorded.
  const isOwnRoot =
    (await isParentOver(session, projectRoot)) && !(await hasSpawnedAncestor(projectRoot, session));
  const child = isChildSession(session) && !isOwnRoot;
  // T16228: such a session counts as a root one, but only for its own conversation.
  const owns =
    (child || isImplicitSession(session)) &&
    (target === undefined || target === harnessSessionId) &&
    (await ownsConversation(projectRoot, session));
  // T15649: any process in the harness may have made CLEO start it, so it proves no role.
  if (isImplicitSession(session) && !owns)
    return { allowed: false, reason: 'implicit', ...refused };

  const authority = await recordedAuthority(projectRoot, session, undefined, isOwnRoot);
  if (authority) return { allowed: true, authority, harnessSessionId, provider };
  const { harnessDoubt, isLeadSession } = await import('../sessions/lead-checkpoint.js');
  // A declared role is inherited by every child process, so it counts only in a harness no
  // other live session shares.
  if (
    (role === 'lead' || role === 'orchestrator') &&
    (owns || (!child && !(await harnessDoubt(projectRoot, session))))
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
    !(await hasSpawnedAncestor(projectRoot, session)) &&
    ((await isLeadSession(projectRoot, session)) ||
      (await holdsProjectOffice(projectRoot, session)))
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
  return {
    allowed: false,
    reason: owns ? 'undeclared' : child ? 'worker' : 'unknown',
    ...refused,
  };
}
