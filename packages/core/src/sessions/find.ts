/**
 * Lightweight session discovery — returns minimal session records.
 *
 * Unlike listSessions() which returns full Session objects, findSessions()
 * returns only the fields agents need for discovery: id, name, status,
 * timestamps, scope and any recorded agent and parent links.
 *
 * @task T5119
 * @task T1450 — normalized (projectRoot, params) signature
 */

import type { Session, SessionFindParams, SessionScope } from '@cleocode/contracts';
import type { NextDirectives } from '../mvi-helpers.js';
import { sessionListItemNext } from '../mvi-helpers.js';
import { getTaskAccessor } from '../store/data-accessor.js';

/** Minimal session record returned by findSessions(). */
export interface MinimalSessionRecord {
  id: string;
  name: string;
  parentSessionId?: string;
  agentHandle?: string;
  agentIdentifier?: string;
  status: string;
  startedAt: string;
  /** When the session ended; absent while it has not (T15479). */
  endedAt?: string;
  scope: SessionScope;
  /** Progressive disclosure directives for follow-up operations. */
  _next?: NextDirectives;
}

/**
 * @deprecated Use SessionFindParams from @cleocode/contracts instead.
 * Kept for backward compatibility with engine/cleo.ts callers.
 */
export type FindSessionsParams = SessionFindParams;

/**
 * Find sessions with minimal field projection.
 * Normalized Core signature: (projectRoot, params) → Result.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Optional filters (status, scope, query, limit)
 * @returns Array of minimal session records
 * @task T1450
 */
export async function findSessions(
  projectRoot: string,
  params?: SessionFindParams,
): Promise<MinimalSessionRecord[]> {
  const accessor = await getTaskAccessor(projectRoot);
  // T14686: discovery never needs the serialized handoff or debrief. A name/id
  // match or a specific root can be older than the first page of its scope.
  const [scopeType, scopeId] = params?.scope?.split(':') ?? [];
  const limit = params?.limit;
  const pushLimit =
    !params?.query && !scopeId && limit !== undefined && limit > 0 && Number.isSafeInteger(limit);
  // T15479: ended sessions are ranked by when they ended, so the SQL window
  // must be the newest-ended one, or a long session that ended last falls off.
  const byEnd = params?.status === 'ended';
  let sessions = await accessor.loadSessions({
    ...(params?.status ? { status: params.status as Session['status'] } : {}),
    ...(scopeType ? { scopeType } : {}),
    ...(byEnd && pushLimit
      ? { newestEnded: { limit } }
      : { newestStarted: pushLimit ? { limit } : {} }),
    lean: true,
  });

  // Filter by status
  if (params?.status) {
    sessions = sessions.filter((s) => s.status === params.status);
  }

  // Filter by scope string (e.g. "epic:T001" or "global")
  if (params?.scope) {
    sessions = sessions.filter((s) => {
      if (s.scope.type !== scopeType) return false;
      if (scopeId && s.scope.rootTaskId !== scopeId && s.scope.epicId !== scopeId) return false;
      return true;
    });
  }

  // Keep legacy name matches alongside exact agent matches. A newer row may be a child.
  if (params?.query) {
    const q = params.query.toLowerCase();
    sessions = sessions.filter(
      (s) =>
        s.id.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.agentHandle === params.query ||
        s.agentIdentifier === params.query,
    );
  }

  // Most recent first: by end time for ended sessions (a row without one
  // last), else by start time.
  const time = (iso: string | undefined): number => (iso ? new Date(iso).getTime() : -Infinity);
  sessions.sort((a, b) =>
    byEnd
      ? time(b.endedAt) - time(a.endedAt) || time(b.startedAt) - time(a.startedAt)
      : time(b.startedAt) - time(a.startedAt),
  );

  // Apply limit
  if (params?.limit && params.limit > 0) {
    sessions = sessions.slice(0, params.limit);
  }

  // Project to minimal fields
  return sessions.map(toMinimal);
}

/** Project a full Session to a MinimalSessionRecord with _next directives. */
function toMinimal(s: Session): MinimalSessionRecord {
  return {
    id: s.id,
    name: s.name,
    ...(s.parentSessionId && { parentSessionId: s.parentSessionId }),
    ...(s.agentHandle && { agentHandle: s.agentHandle }),
    ...(s.agentIdentifier &&
      s.agentIdentifier !== s.agentHandle && { agentIdentifier: s.agentIdentifier }),
    status: s.status,
    startedAt: s.startedAt,
    ...(s.endedAt ? { endedAt: s.endedAt } : {}),
    scope: s.scope,
    _next: {
      status: `cleo session status --session ${s.id}`,
      ...sessionListItemNext(s.id),
    },
  };
}
