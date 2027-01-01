/**
 * SQLite-backed session store operations.
 *
 * CRUD operations for sessions and task work tracking backed by cleo.db.
 * Every entry captures project ownership before awaiting; global mirrors and
 * detached producers retain their independent lifecycle contracts.
 *
 * @epic T4454
 * @task W1-T4
 * @task T1609 insertHandoffEntry — write-once INSERT path for handoff data
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type {
  DataAccessor,
  Session,
  SessionEndInputs,
  SessionEndSaved,
  SessionLoadFilter,
  SessionStatusResult,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { boundedExecOptions } from '@cleocode/paths';
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notLike,
  or,
  sql,
} from 'drizzle-orm';
import { CleoError } from '../errors.js';
import {
  captureProjectScope,
  getProjectRoot,
  type WorktreeScope,
  worktreeScope,
} from '../project-scope.js';
import {
  getCurrentConnectionSessionId,
  isServingConnection,
} from '../sessions/connection-session-handle.js';
import type { HandoffData } from '../sessions/handoff.js';
import {
  generateSessionId,
  noteCallerSession,
  resolveSessionIdFromEnv,
  SESSION_ENV_KEY_PRECEDENCE,
} from '../sessions/session-id.js';
import {
  bindingProcess,
  callerAgent,
  conversationKey,
  harnessAbove,
  isBindingProcessLive,
  isResumableProviderKey,
  isScriptOf,
  KNOWN_HARNESSES,
  movedOn,
  namesNoAgent,
  parentTerminalKeys,
  readProcessEntry,
  resolveTerminalKeys,
  TERMINAL_KEY_SOURCES,
  type TerminalKey,
  type TerminalKeyKind,
  unreadAncestor,
  worktreeKeyFor,
} from '../sessions/terminal-identity.js';
import { rowToSession } from './converters.js';
import { noteSessionStatusWritten, sessionStatsAtEnd } from './db-helpers.js';
import { loadNodeSqliteDrizzle } from './drizzle-node-sqlite.js';
import { assertExodusWriteSafe } from './dual-scope-db.js';
import { openCleoDbSnapshot } from './open-cleo-db.js';
import { probePidLiveness } from './pid-alive.js';
import type { tasksAgentInstances } from './schema/cleo-project/runtime.js';
import { SESSION_HOLD_CANDIDATE } from './schema/cleo-project/tasks-core.js';
import { sessionTerminalBindings } from './session-binding-schema.js';
import { getDb, getDbPath, getNativeTasksDb } from './sqlite.js';
import { taskClaimLeaseMs, unownedThresholdMs } from './task-claim.js';
import * as schema from './tasks-schema.js';
import { runHeartbeatWrite } from './with-retry.js';
import { assertStorePathIsNotWorktreeResident } from './worktree-isolation-guard.js';
import { containerStartMs, processPlace } from './writer-lease.js';

// === CRUD OPERATIONS ===

/**
 * Read committed executor rows including the WAL, without migrations or recovery.
 * @param cwd - Project root.
 * @param openSessionId - Limit a session end to its own open executors. A board needs all rows.
 * @returns Executor rows for the worker metadata validator.
 */
export async function readExecutorSnapshot(
  cwd?: string,
  openSessionId?: string,
): Promise<(typeof tasksAgentInstances.$inferSelect)[]> {
  // Loaded here: a static import would add this schema to every command that opens the store.
  const { tasksAgentInstances: t } = await import('./schema/cleo-project/runtime.js');
  const path = getDbPath(cwd);
  assertStorePathIsNotWorktreeResident('tasks', path);
  const snapshot = openCleoDbSnapshot(path, { readOnly: true, applyPragmas: false });
  try {
    const db = loadNodeSqliteDrizzle()({ client: snapshot.db });
    const executor = eq(t.agentType, 'executor');
    return db
      .select()
      .from(t)
      .where(
        openSessionId === undefined
          ? executor
          : and(eq(t.sessionId, openSessionId), executor, isNull(t.stoppedAt)),
      )
      .all();
  } finally {
    snapshot.close();
  }
}

/**
 * Page the partial index in a single snapshot. A candidate can be ordinary
 * prose or a retired instruction. Only rows accepted by inspect consume a slot.
 * Keep one batch of sessions in memory and stop at the first overflow match.
 */
export async function readSessionHoldCandidates<T>(
  projectRoot: string,
  limit: number,
  inspect: (session: Session) => T[],
  startBefore?: { endedAt: string; id: string },
): Promise<T[]> {
  const db = await getDb(projectRoot);
  const t = schema.sessions;
  return db.transaction((tx) => {
    const matches: T[] = [];
    let before = startBefore;
    while (matches.length < limit) {
      const seek = before ? sql`AND (ended_at, id) < (${before.endedAt}, ${before.id})` : sql``;
      const ids = sql`(SELECT id FROM main.tasks_sessions INDEXED BY idx_tasks_sessions_hold_candidates
        WHERE status = 'ended' AND ended_at IS NOT NULL AND ${sql.raw(SESSION_HOLD_CANDIDATE)}
        ${seek} ORDER BY ended_at DESC, id DESC LIMIT ${limit})`;
      const rows = tx
        .select()
        .from(t)
        .where(inArray(t.id, ids))
        .orderBy(desc(t.endedAt), desc(t.id))
        .all();
      for (const row of rows) {
        matches.push(...inspect(rowToSession(row)));
        if (matches.length === limit) return matches;
      }
      const last = rows.at(-1);
      if (!last || rows.length < limit) break;
      before = { endedAt: last.endedAt!, id: last.id };
    }
    return matches;
  });
}

/**
 * Run a session write, with the reads it decides on, in its turn on the shared
 * connection (T15876): outside it, another caller's open start would take the write
 * into its transaction and undo it on refusal. Creates no store.
 */
async function inSessionTurn<T>(scope: WorktreeScope, work: () => Promise<T>): Promise<T> {
  return worktreeScope.run(scope, async () => {
    if (!existsSync(getDbPath(scope.worktreeRoot))) return work();
    await getDb(scope.worktreeRoot);
    const native = getNativeTasksDb(scope.worktreeRoot);
    if (!native) return work();
    const { inWriteTurn } = await import('./sqlite-data-accessor.js');
    return inWriteTurn(native, work);
  });
}

/** Create a new session. */
export async function createSession(session: Session, cwd?: string): Promise<Session> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    // T13167: a store that still owes its legacy migration (deferred or aborted
    // exodus-on-open) refuses with the typed error and remedy.
    const native = getNativeTasksDb(scope.worktreeRoot);
    if (native) await assertExodusWriteSafe(native);
    // Review-2253 round 3: the first session this build starts clears legacy owner HMAC tokens.
    clearLegacyOwnerTokens(db);
    const tw = session.taskWork;
    db.insert(schema.sessions)
      .values({
        id: session.id,
        name: session.name,
        status: session.status,
        scopeJson: JSON.stringify(session.scope),
        currentTask: tw?.taskId,
        taskStartedAt: tw?.setAt,
        agent: session.agent,
        agentHandle: session.agentHandle,
        agentIdentifier: session.agentIdentifier,
        notesJson: session.notes ? JSON.stringify(session.notes) : '[]',
        tasksCompletedJson: session.tasksCompleted ? JSON.stringify(session.tasksCompleted) : '[]',
        tasksCreatedJson: session.tasksCreated ? JSON.stringify(session.tasksCreated) : '[]',
        startedAt: session.startedAt,
        lastActivity: session.lastActivity,
        endedAt: session.endedAt,
        // Fork-tree parent edge (T11639) — sourced from CLEO_PARENT_SESSION_ID at start.
        parentSessionId: session.parentSessionId ?? null,
      })
      .run();

    return session;
  });
}

/**
 * Project committed task counts only on single-session reads. The session index
 * bounds the aggregate. Dispatch attempts can be dry runs or name a parent.
 * Older writers did not always attribute mutations, and audit rows can expire.
 */
export async function withSessionTaskCounts(root: string, session: Session): Promise<Session> {
  const saved = session.stats;
  const a = schema.auditLog;
  try {
    const db = await getDb(root);
    const counts = db
      .select({
        created: sql<number>`count(distinct case when ${a.action} = 'task_created' then ${a.taskId} end)`,
        completed: sql<number>`count(distinct case when ${a.action} = 'task_completed' then ${a.taskId} end)`,
        updated: sql<number>`count(case when ${a.action} = 'task_updated' then 1 end)`,
      })
      .from(a)
      .where(and(eq(a.sessionId, session.id), isNull(a.operation), isNull(a.success)))
      .get();
    return {
      ...session,
      stats: {
        focusChanges: 0,
        totalActiveMinutes: 0,
        suspendCount: 0,
        ...saved,
        tasksCreated: Math.max(
          saved?.tasksCreated ?? 0,
          session.tasksCreated?.length ?? 0,
          counts?.created ?? 0,
        ),
        tasksCompleted: Math.max(
          saved?.tasksCompleted ?? 0,
          session.tasksCompleted?.length ?? 0,
          counts?.completed ?? 0,
        ),
        tasksUpdated: Math.max(saved?.tasksUpdated ?? 0, counts?.updated ?? 0),
        taskCountCoverage: 'lower-bound',
      },
    };
  } catch {
    // Progress is optional. Keep the session and its end snapshot readable.
    return saved ? { ...session, stats: { ...saved, taskCountCoverage: 'unavailable' } } : session;
  }
}

/** Get a session by ID. */
export async function getSession(sessionId: string, cwd?: string): Promise<Session | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const rows = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .all();

    if (rows.length === 0) return null;
    return rowToSession(rows[0]!);
  });
}

/**
 * A session's name and its T1118 owner-auth token (`cleo session start
 * --owner-auth`), which {@link getSession} does not project. The token is
 * `HMAC(password, name)`; null when the session was started without one.
 *
 * @param sessionId - Session to read.
 * @param cwd - Project root.
 * @returns The name and token, or null when the session does not exist.
 * @task T13787
 */
export async function getSessionOwnerAuth(
  sessionId: string,
  cwd?: string,
): Promise<{ name: string | null; token: string | null } | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const rows = await db
      .select({ name: schema.sessions.name, token: schema.sessions.ownerAuthToken })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .all();
    const row = rows[0];
    return row ? { name: row.name ?? null, token: row.token ?? null } : null;
  });
}

/** The `WHERE` clause for a legacy `HMAC(password, name)` owner token (neither a scrypt verifier nor the owner mark). */
const LEGACY_OWNER_TOKEN = and(
  isNotNull(schema.sessions.ownerAuthToken),
  notLike(schema.sessions.ownerAuthToken, 'scrypt$v1$%'),
  notLike(schema.sessions.ownerAuthToken, 'owner-mark$v1%'),
);

/**
 * Clear every legacy `HMAC(password, name)` owner token (review-2253 round 3):
 * each is a ~1M guesses/s offline oracle for the owner password. Run on every
 * session start and owner credential write, so a store is cleaned the first
 * time this build starts a session in it.
 */
function clearLegacyOwnerTokens(db: Awaited<ReturnType<typeof getDb>>): void {
  db.update(schema.sessions).set({ ownerAuthToken: null }).where(LEGACY_OWNER_TOKEN).run();
}

/**
 * How many sessions still hold a legacy `HMAC(password, name)` owner token,
 * for `cleo doctor` (review-2253 round 3).
 *
 * @param cwd - Project root.
 * @returns The count.
 * @task T13787
 */
export async function countLegacyOwnerTokens(cwd?: string): Promise<number> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const rows = await db
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(LEGACY_OWNER_TOKEN)
      .all();
    return rows.length;
  });
}

/**
 * Record a session's owner credential: the `--owner` mark (T13790), the
 * `--owner-auth` scrypt verifier (T13787), or both. Only the interactive
 * session start writes it; no env var or spawn path does.
 *
 * The owner mark is refused here, in the core write path, unless this process
 * has an interactive terminal and no `CLEO_AGENT_ROLE` (`ownerMarkRefusal`),
 * so an in-process caller of `session.start` cannot plant it. Writing a
 * credential also clears every legacy `HMAC(password, name)` token left by
 * sessions started before T13787: those are a cheap offline oracle for the
 * owner password.
 *
 * @param sessionId - Session to mark.
 * @param token - `OWNER_SESSION_MARK`, a `createOwnerAuthVerifier` record, or
 *   `<mark>|<verifier>`.
 * @param cwd - Project root.
 * @throws CleoError when the owner mark is refused.
 * @task T1118
 * @task T13787
 * @task T13790
 */
export async function setSessionOwnerAuthToken(
  sessionId: string,
  token: string,
  cwd?: string,
): Promise<void> {
  const { isOwnerSessionMark, ownerMarkRefusal } = await import(
    '../security/owner-override-auth.js'
  );
  if (isOwnerSessionMark(token)) {
    const refusal = ownerMarkRefusal();
    // @sync-invariant none:local-only the owner mark is refused before anything is written
    if (refusal) throw new CleoError(ExitCode.VALIDATION_ERROR, refusal);
  }
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  await inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    clearLegacyOwnerTokens(db);
    db.update(schema.sessions)
      .set({ ownerAuthToken: token })
      .where(eq(schema.sessions.id, sessionId))
      .run();
  });
}

/**
 * Link two persisted sessions once. A concurrent start that loses the link
 * keeps its independent session and never inherits the predecessor's claims.
 */
export async function linkSessionSuccessor(
  previousId: string,
  nextId: string,
  root: string,
): Promise<boolean> {
  const db = await getDb(root);
  const t = schema.sessions;
  const link = () => {
    // Older starts could write only one direction of the chain.
    if (db.select({ id: t.id }).from(t).where(eq(t.previousSessionId, previousId)).get())
      return false;
    const next = db.select({ previous: t.previousSessionId }).from(t).where(eq(t.id, nextId)).get();
    if (!next || next.previous) return false;
    const linked = db
      .update(t)
      .set({ nextSessionId: nextId })
      .where(and(eq(t.id, previousId), eq(t.status, 'ended'), isNull(t.nextSessionId)))
      .run();
    if (!linked.changes) return false;
    db.update(t).set({ previousSessionId: previousId }).where(eq(t.id, nextId)).run();
    return true;
  };
  return inSessionTurn(captureProjectScope(root, worktreeScope.getStore()), async () =>
    getNativeTasksDb(root)?.isTransaction
      ? link()
      : db.transaction(link, { behavior: 'immediate' }),
  );
}

/** Update a session. */
export async function updateSession(
  sessionId: string,
  updates: Omit<Partial<Session>, 'endedAt'> & {
    endedAt?: string | null;
    ownerAuthToken?: string | null;
  },
  cwd?: string,
): Promise<Session | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const existing = await getSession(sessionId, scope.worktreeRoot);
    if (!existing) return null;

    const updateRow: Record<string, unknown> = {};

    if (updates.name !== undefined) updateRow.name = updates.name;
    if (updates.status !== undefined) updateRow.status = updates.status;
    if (updates.scope !== undefined) updateRow.scopeJson = JSON.stringify(updates.scope);
    if (updates.endedAt !== undefined) updateRow.endedAt = updates.endedAt;
    if (updates.ownerAuthToken !== undefined) updateRow.ownerAuthToken = updates.ownerAuthToken;
    if (updates.agent !== undefined) updateRow.agent = updates.agent;
    if (updates.notes !== undefined) updateRow.notesJson = JSON.stringify(updates.notes);
    if (updates.tasksCompleted !== undefined)
      updateRow.tasksCompletedJson = JSON.stringify(updates.tasksCompleted);
    if (updates.tasksCreated !== undefined)
      updateRow.tasksCreatedJson = JSON.stringify(updates.tasksCreated);
    // Session chain fields (T4959)
    if (updates.previousSessionId !== undefined)
      updateRow.previousSessionId = updates.previousSessionId;
    if (updates.nextSessionId !== undefined) updateRow.nextSessionId = updates.nextSessionId;
    // Fork-tree parent edge (T11639)
    if (updates.parentSessionId !== undefined) updateRow.parentSessionId = updates.parentSessionId;
    if (updates.agentIdentifier !== undefined) updateRow.agentIdentifier = updates.agentIdentifier;
    // T14372: a dispatched reviewer's session names its agent, so it never blocks a session start.
    if (updates.agentHandle !== undefined) updateRow.agentHandle = updates.agentHandle;
    if (updates.handoffConsumedAt !== undefined)
      updateRow.handoffConsumedAt = updates.handoffConsumedAt;
    if (updates.handoffConsumedBy !== undefined)
      updateRow.handoffConsumedBy = updates.handoffConsumedBy;
    if (updates.debriefJson !== undefined) updateRow.debriefJson = updates.debriefJson;
    if (updates.handoffJson !== undefined) updateRow.handoffJson = updates.handoffJson;

    if (updates.status === 'ended' || updates.status === 'orphaned') {
      // Reserve the writer before reading claims. A deferred read transaction
      // cannot wait for a competing WAL writer when upgraded to a write.
      const release = (tx: Pick<typeof db, 'select' | 'update'>) => {
        const endedAt =
          updates.endedAt === undefined ? existing.endedAt : (updates.endedAt ?? undefined);
        const stats = sessionStatsAtEnd(tx, { ...existing, ...updates, endedAt });
        if (stats?.claimsAtEnd) updateRow.statsJson = JSON.stringify(stats);
        tx.update(schema.sessions).set(updateRow).where(eq(schema.sessions.id, sessionId)).run();
      };
      if (getNativeTasksDb(scope.worktreeRoot)?.isTransaction) release(db);
      else db.transaction(release, { behavior: 'immediate' });
    } else {
      db.update(schema.sessions).set(updateRow).where(eq(schema.sessions.id, sessionId)).run();
    }
    // T14133/T14151: a session that ended gives back its spawn's agent-session
    // lease, after its write commits (now, outside a transaction).
    if (updates.status !== undefined) {
      await noteSessionStatusWritten(
        getNativeTasksDb(scope.worktreeRoot),
        sessionId,
        updates.status,
      );
    }

    return getSession(sessionId, scope.worktreeRoot);
  });
}

/**
 * Record the orchestrator session that spawned `sessionId` (T12502).
 *
 * This is the ONLY writer of `tasks_sessions.spawned_by_session_id` — the
 * trusted spawn edge the task-claim chokepoint uses to let a spawn family
 * pass a live lease between its members. It is write-once: an edge already
 * recorded is never replaced, so a later caller cannot re-parent a session
 * into its own family.
 *
 * @param sessionId - The spawned session.
 * @param spawnerSessionId - The orchestrator session performing the spawn.
 * @param cwd - Project root.
 * @returns `true` when the edge was recorded now, or already names `spawnerSessionId`.
 * @example
 * ```ts
 * await setSessionSpawnedBy(child.sessionId, orchestrator.id, projectRoot);
 * ```
 * @task T12502
 */
export async function setSessionSpawnedBy(
  sessionId: string,
  spawnerSessionId: string,
  cwd?: string,
): Promise<boolean> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    await db
      .update(schema.sessions)
      .set({ spawnedBySessionId: spawnerSessionId })
      .where(and(eq(schema.sessions.id, sessionId), isNull(schema.sessions.spawnedBySessionId)))
      .run();
    const [row] = await db
      .select({ spawnedBy: schema.sessions.spawnedBySessionId })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .limit(1)
      .all();
    return row?.spawnedBy === spawnerSessionId;
  });
}

/**
 * Record the CLEO-INJECTION version `sessionId` acknowledged (T14327).
 *
 * The only writer of `tasks_sessions.injection_version`: `cleo briefing`
 * calls it for the bound session. Writes only when the value changes, so a
 * repeated briefing at the same version leaves the row untouched.
 *
 * @param sessionId - The session that ran the briefing.
 * @param version - The installed template's version (e.g. `2.25.5`).
 * @param cwd - Project root.
 * @returns `true` when the row now holds `version`.
 * @example
 * ```ts
 * await setSessionInjectionVersion(session.id, '2.25.5', projectRoot);
 * ```
 * @task T14327
 */
export async function setSessionInjectionVersion(
  sessionId: string,
  version: string,
  cwd?: string,
): Promise<boolean> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    await db
      .update(schema.sessions)
      .set({ injectionVersion: version })
      .where(
        and(
          eq(schema.sessions.id, sessionId),
          or(
            isNull(schema.sessions.injectionVersion),
            ne(schema.sessions.injectionVersion, version),
          ),
        ),
      )
      .run();
    const [row] = await db
      .select({ version: schema.sessions.injectionVersion })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .limit(1)
      .all();
    return row?.version === version;
  });
}

/**
 * Insert a handoff entry for a session (write-once, append-only).
 *
 * The underlying `session_handoff_entries` table enforces:
 *   - One handoff per session, checked in the insert's transaction (the
 *     DDL has no UNIQUE on `session_id`, T13777).
 *   - BEFORE UPDATE trigger — rows are immutable after insertion.
 *   - AFTER INSERT trigger — mirrors value to `sessions.handoff_json`
 *     so existing read paths continue to work without change.
 *
 * Throws `CleoError(ALREADY_EXISTS)` if a handoff already exists for this
 * session. The store's DDL has no UNIQUE on `session_id` (T13777), so the
 * check and the insert share one transaction.
 *
 * @param sessionId - The session that is being handed off.
 * @param handoffJson - Serialised HandoffData or DebriefData JSON string.
 * @param cwd - Optional working directory (resolves tasks.db location).
 * @param mode - Use locked only inside the orphan close transaction.
 * @task T1609
 */
export async function insertHandoffEntry(
  sessionId: string,
  handoffJson: string,
  cwd?: string,
  mode: 'standalone' | 'locked' = 'standalone',
): Promise<void> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    // The DDL has no UNIQUE on session_id (T13777): this check is the guard. It takes the
    // write lock first, so a second process sees the first one's row, not a busy error (T15912).
    const insert = (tx: Pick<typeof db, 'select' | 'insert'>) => {
      const existing = tx
        .select({ id: schema.sessionHandoffEntries.id })
        .from(schema.sessionHandoffEntries)
        .where(eq(schema.sessionHandoffEntries.sessionId, sessionId))
        .get();
      if (existing) {
        // @sync-invariant session.handoff.append-only a second handoff for a session is refused before any write
        throw new CleoError(
          ExitCode.ALREADY_EXISTS,
          `Handoff already persisted for session '${sessionId}'. ` +
            'session_handoff_entries is write-once (T1609).',
        );
      }
      tx.insert(schema.sessionHandoffEntries).values({ sessionId, handoffJson }).run();
    };
    if (mode === 'standalone') db.transaction(insert, { behavior: 'immediate' });
    else {
      if (!getNativeTasksDb(scope.worktreeRoot)?.isTransaction)
        // @sync-invariant none:input-shape a locked insert outside a transaction is a caller error
        throw new Error('A locked handoff requires the caller’s write transaction');
      insert(db);
    }
  });
}

/** `tasks_schema_meta` key of what a session end saves before it commits (T15648). */
export function savedSessionEndKey(sessionId: string): string {
  return `session_end:${sessionId}`;
}

/** Whether an end was given any instructions (the CLI passes empty lists for none). */
export function hasEndInputs(inputs: SessionEndInputs): boolean {
  return Boolean(
    inputs.note?.trim() ||
      inputs.nextAction?.trim() ||
      Object.values(inputs.continuation ?? {}).some(
        (values) => Array.isArray(values) && values.some((v) => typeof v === 'string' && v.trim()),
      ),
  );
}

/** The instructions of an end that was killed before it committed (T16277). */
export interface UncommittedSessionEnd {
  inputs: SessionEndInputs;
  /** When they were given; for an older record, the session's last sign of life. */
  savedAt: string;
  /** The saved row as stored, to notice that another end replaced it. */
  json: string;
}

/**
 * Read the instructions a session saved in an end that never committed (T16277).
 *
 * @param session - The session, still active.
 * @param cwd - Project root.
 * @returns The instructions, or `null` when it saved none or logged a newer handoff
 *   that carries instructions of its own.
 * @task T16277
 */
export async function readUncommittedEnd(
  session: Pick<Session, 'id' | 'startedAt' | 'lastActivity'>,
  cwd?: string,
): Promise<UncommittedSessionEnd | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const row = db
      .select({ json: schema.schemaMeta.value })
      .from(schema.schemaMeta)
      .where(eq(schema.schemaMeta.key, savedSessionEndKey(session.id)))
      .get();
    if (!row) return null;
    const saved: SessionEndSaved & { debrief?: { endedAt?: string } } = JSON.parse(row.json);
    if (!hasEndInputs(saved.inputs)) return null;
    const savedAt =
      saved.savedAt ?? saved.debrief?.endedAt ?? session.lastActivity ?? session.startedAt;
    const entries = schema.sessionHandoffEntries;
    const newer = db
      .select({ handoffJson: entries.handoffJson })
      .from(entries)
      .where(
        and(
          eq(entries.sessionId, session.id),
          sql`julianday(${entries.createdAt}) > julianday(${savedAt})`,
        ),
      )
      .get();
    if (newer) {
      const { generatedContinuation, note, nextAction, continuation }: Partial<HandoffData> =
        JSON.parse(newer.handoffJson);
      const own = generatedContinuation
        ? {}
        : { nextAction: nextAction ?? undefined, continuation: continuation ?? undefined };
      if (hasEndInputs({ note: note ?? undefined, ...own })) return null;
    }
    return { inputs: saved.inputs, savedAt, json: row.json };
  });
}

type SessionDb = Awaited<ReturnType<typeof getDb>>;

/** Log a session's handoff unless it has one: the log is write-once per session (T1609). */
function logFirstHandoff(db: SessionDb, sessionId: string, handoffJson: string): void {
  const entries = schema.sessionHandoffEntries;
  const logged = db
    .select({ id: entries.id })
    .from(entries)
    .where(eq(entries.sessionId, sessionId))
    .get();
  if (!logged) db.insert(entries).values({ sessionId, handoffJson }).run();
}

/**
 * Store the handoff of an end that was killed before it committed, in the
 * caller's open write transaction (T16277). As in {@link commitSessionEnd} its
 * holds become standing directives and the saved copy goes, so it is used once.
 *
 * @param sessionId - The session being closed.
 * @param inputs - The instructions the end was given, marked by `markRecoveredEnd`.
 * @param handoffJson - The handoff that carries them.
 * @param cwd - Project root.
 * @task T16277
 */
export async function commitUncommittedEnd(
  sessionId: string,
  inputs: SessionEndInputs,
  handoffJson: string,
  cwd?: string,
): Promise<void> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    if (!getNativeTasksDb(scope.worktreeRoot)?.isTransaction)
      // @sync-invariant none:input-shape a commit outside a transaction is a caller error
      throw new Error('An uncommitted end requires the caller’s write transaction');
    logFirstHandoff(db, sessionId, handoffJson);
    db.update(schema.sessions).set({ handoffJson }).where(eq(schema.sessions.id, sessionId)).run();
    try {
      const { captureSessionHolds } = await import('./lead-directives.js');
      await captureSessionHolds(scope.worktreeRoot, sessionId, inputs, db);
    } catch {
      // The handoff carries the same text, and a lead read scans it for holds no directive has.
    }
    db.delete(schema.schemaMeta)
      .where(eq(schema.schemaMeta.key, savedSessionEndKey(sessionId)))
      .run();
  });
}

/** What {@link commitSessionEnd} writes. */
export interface SessionEndCommit {
  /** End time, ISO-8601. */
  endedAt: string;
  /** `tasks_schema_meta` key of the content saved before the end; removed by the commit. */
  savedKey: string;
  /**
   * The end was allowed only because the session, recorded in another place, was silent and held no
   * lease (T16749). The commit judges that again: it may have worked or taken a lease since.
   */
  elsewhere?: boolean;
  /** Serialise the handoff and debrief once the claims this end releases are known. */
  serialize(claimedTaskIds: string[]): { handoffJson: string; debriefJson: string };
}

/** What an end wrote, for {@link readSessionEnd} to be compared with. */
export interface SessionEndCommitted {
  handoffJson: string;
  debriefJson: string;
  /** Tasks whose claims the end released. */
  claimedTaskIds: string[];
  /** Why a STOP or HOLD in the handoff was not recorded as a standing directive (T15642). */
  captureFailure?: string;
}

/**
 * End a session in the caller's open write transaction (T15648): handoff,
 * debrief, status, end time and claim release commit together or not at all.
 *
 * Only the named columns are written, so a newer value of any other column is
 * kept. The handoff log is write-once per session (T1609): a session that
 * ended, resumed and ends again keeps its first entry there, and its new
 * handoff goes in `handoff_json` and the debrief, which every reader uses.
 *
 * A STOP or HOLD in the handoff becomes a standing directive in the same transaction
 * (T15642). Failing that never keeps a session open: the handoff carries the same text,
 * and a lead read scans it for holds no directive has.
 *
 * @param sessionId - The session to end.
 * @param end - End time, saved-content key and serializer.
 * @param cwd - Project root.
 * @returns The exact JSON written and the claims released.
 * @throws {CleoError} When the session is no longer active, or a claim survived.
 * @task T15648
 */
export async function commitSessionEnd(
  sessionId: string,
  end: SessionEndCommit,
  cwd?: string,
): Promise<SessionEndCommitted> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const session = await getSession(sessionId, scope.worktreeRoot);
    if (session?.status !== 'active') {
      // @sync-invariant session.status.terminal a session another writer already ended is not ended again
      throw new CleoError(
        ExitCode.SESSION_NOT_FOUND,
        `Session '${sessionId}' is ${session?.status ?? 'gone'}, no longer active`,
        { fix: `cleo session show ${sessionId}` },
      );
    }
    if (end.elsewhere && !(await mayCloseElsewhere(session, scope.worktreeRoot))) {
      // @sync-invariant none:local-only the session works on; the transaction writes nothing
      throw new CleoError(
        ExitCode.SESSION_UNBOUND,
        `Session '${sessionId}' showed a sign of life since this end began`,
        {
          fix: `${await elsewhereAdvice(session, scope.worktreeRoot)}Look at it with 'cleo session show ${sessionId}'.`,
        },
      );
    }
    const claimed = () =>
      db
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.claimedBySession, sessionId))
        .orderBy(schema.tasks.id)
        .all()
        .map((row) => row.id);
    const claimedTaskIds = claimed();
    const stats = sessionStatsAtEnd(db, { ...session, status: 'ended', endedAt: end.endedAt });
    const json = end.serialize(claimedTaskIds);
    logFirstHandoff(db, sessionId, json.handoffJson);
    db.update(schema.sessions)
      .set({
        ...json,
        status: 'ended',
        endedAt: end.endedAt,
        ...(stats ? { statsJson: JSON.stringify(stats) } : {}),
      })
      .where(eq(schema.sessions.id, sessionId))
      .run();
    // The release is a trigger on the status write. Suspended, it would leave them held.
    const kept = claimed();
    if (kept.length > 0) {
      // @sync-invariant none:local-only claims are device-local leases; the end rolls back with them held
      throw new CleoError(
        ExitCode.GENERAL_ERROR,
        `claims on ${kept.join(', ')} were not released`,
        { fix: `cleo session end --session ${sessionId}` },
      );
    }
    let captureFailure: string | undefined;
    try {
      const { captureSessionHolds } = await import('./lead-directives.js');
      await captureSessionHolds(scope.worktreeRoot, sessionId, JSON.parse(json.handoffJson), db);
    } catch (err) {
      captureFailure = err instanceof Error ? err.message : String(err);
    }
    db.delete(schema.schemaMeta)
      .where(inArray(schema.schemaMeta.key, [end.savedKey, silentHoldersKey(sessionId)]))
      .run();
    await noteSessionStatusWritten(getNativeTasksDb(scope.worktreeRoot), sessionId, 'ended');
    return { ...json, claimedTaskIds, ...(captureFailure && { captureFailure }) };
  });
}

/** One session as committed, read by {@link readSessionEnd}. */
export interface SessionEndOnDisk {
  status: string | null;
  handoffJson: string | null;
  debriefJson: string | null;
  /** Tasks this session still claims. */
  claims: number;
  /** The content saved before the end, as raw JSON. */
  savedJson: string | null;
  /** Process that read this; never the one that wrote it. */
  readerPid: number;
}

/** What {@link readSessionEnd} runs in its own process: argv is database, session id, saved key. */
const READ_SESSION_END = `
const { DatabaseSync } = require('node:sqlite');
const [path, sessionId, savedKey] = process.argv.slice(1);
const db = new DatabaseSync(path, { readOnly: true });
const row = db.prepare(\`SELECT s.status AS status, s.handoff_json AS handoffJson, s.debrief_json AS debriefJson,
  (SELECT count(*) FROM main.tasks_tasks t WHERE t.claimed_by_session = s.id) AS claims,
  (SELECT m.value FROM main.tasks_schema_meta m WHERE m.key = ?) AS savedJson
  FROM main.tasks_sessions s WHERE s.id = ?\`).get(savedKey, sessionId);
db.close();
process.stdout.write(JSON.stringify({ ...row, readerPid: process.pid }));
`;

/**
 * Read a session's end back in a FRESH process (T15648), so the answer is what
 * a successor will read: committed state only, with nothing shared with the
 * process that wrote it.
 *
 * @param sessionId - The session.
 * @param savedKey - `tasks_schema_meta` key of the content saved before the end.
 * @param cwd - Project root.
 * @returns The committed state.
 * @throws When the reader fails or the session has no row.
 * @task T15648
 */
export function readSessionEnd(
  sessionId: string,
  savedKey: string,
  cwd?: string,
): SessionEndOnDisk {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  const out = execFileSync(
    process.execPath,
    ['-e', READ_SESSION_END, getDbPath(scope.worktreeRoot), sessionId, savedKey],
    boundedExecOptions({
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      // A clean environment: no NODE_OPTIONS preload of the caller runs in the reader.
      env: { PATH: process.env['PATH'], SystemRoot: process.env['SystemRoot'] },
    }),
  );
  const row: Partial<SessionEndOnDisk> = JSON.parse(out);
  return {
    status: row.status ?? null,
    handoffJson: row.handoffJson ?? null,
    debriefJson: row.debriefJson ?? null,
    claims: row.claims ?? 0,
    savedJson: row.savedJson ?? null,
    readerPid: row.readerPid ?? process.pid,
  };
}

/**
 * The sessions a conversation is recorded for, by any key: its own, an agent's or a process's
 * (T16760). One that a start bound only by agent and process has no provider row.
 *
 * @param key - The conversation's provider key.
 * @param cwd - Working directory for DB resolution.
 * @returns Session ids, each once.
 * @task T16760
 */
export async function sessionsOfConversation(key: string, cwd?: string): Promise<string[]> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const t = sessionTerminalBindings;
    const rows = (await getDb(scope.worktreeRoot))
      .select({ key: t.bindingKey, sessionId: t.sessionId })
      .from(t)
      .where(sql`instr(${t.bindingKey}, ${key}) > 0`)
      .all();
    return [
      ...new Set(rows.filter((row) => conversationKey([row]) === key).map((row) => row.sessionId)),
    ];
  });
}

/**
 * The session a provider key is recorded to (T15648), whatever its status.
 *
 * @param key - The provider's binding key.
 * @param cwd - Project root.
 * @returns The session id, or `null` when the key is unbound.
 * @task T15648
 */
export async function readProviderBinding(key: string, cwd?: string): Promise<string | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const row = db
      .select({ sessionId: sessionTerminalBindings.sessionId })
      .from(sessionTerminalBindings)
      .where(eq(sessionTerminalBindings.bindingKey, key))
      .get();
    return row?.sessionId ?? null;
  });
}

/**
 * Every session recorded to a provider key, whatever its status (T15908): the key's own
 * row, and the qualified `<key>|agent:<id>` rows of agents that share the harness.
 *
 * @param key - The provider's binding key.
 * @param cwd - Project root.
 * @returns The session ids.
 * @task T15908
 */
export async function listProviderSessions(key: string, cwd?: string): Promise<string[]> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const { bindingKey, sessionId } = sessionTerminalBindings;
    const prefix = `${key}|`;
    return db
      .select({ sessionId })
      .from(sessionTerminalBindings)
      .where(or(eq(bindingKey, key), sql`substr(${bindingKey}, 1, length(${prefix})) = ${prefix}`))
      .all()
      .map((row) => row.sessionId);
  });
}

/**
 * Every terminal key recorded to a session (T15648).
 *
 * @param sessionId - The session.
 * @param cwd - Project root.
 * @returns The keys and their kinds.
 * @task T15648
 */
export async function listSessionBindings(
  sessionId: string,
  cwd?: string,
): Promise<{ key: string; kind: string }[]> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    return db
      .select({ key: sessionTerminalBindings.bindingKey, kind: sessionTerminalBindings.keyKind })
      .from(sessionTerminalBindings)
      .where(eq(sessionTerminalBindings.sessionId, sessionId))
      .all();
  });
}

/** List sessions with optional filters. */
export async function listSessions(
  filters?: {
    active?: boolean;
    limit?: number;
  },
  cwd?: string,
): Promise<Session[]> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);

    const conditions = [];
    if (filters?.active) {
      conditions.push(eq(schema.sessions.status, 'active'));
    }

    const query = db
      .select()
      .from(schema.sessions)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(schema.sessions.startedAt));

    const rows = filters?.limit ? await query.limit(filters.limit).all() : await query.all();
    return rows.map(rowToSession);
  });
}

/** Ended sessions read per page by {@link findNewestEndedSession}. */
const ENDED_SESSION_PAGE_SIZE = 50;

/**
 * Page through ended sessions, newest `endedAt` first, and return the first
 * result `match` yields (T14453).
 *
 * Reads {@link ENDED_SESSION_PAGE_SIZE} rows at a time, so memory stays bounded
 * however many sessions the store holds. Each page is filtered and sorted here
 * as well, so an accessor that ignores the filter still gives the same answer.
 * @param accessor - Session source.
 * @param filter - Extra SQL narrowing (scope type, handoff presence).
 * @param match - Returns a value for an accepted session, or null to keep looking.
 * @returns The first accepted value, or null when no ended session matches.
 * @example
 * ```ts
 * const id = await findNewestEndedSession(accessor, { scopeType: 'global' }, (s) => s.id);
 * ```
 */
export async function findNewestEndedSession<T>(
  accessor: Pick<DataAccessor, 'loadSessions'>,
  filter: Pick<SessionLoadFilter, 'scopeType' | 'withHandoff'>,
  match: (session: Session) => T | null,
): Promise<T | null> {
  const seen = new Set<string>();
  let before: { endedAt: string; id: string } | undefined;
  for (;;) {
    const page = await accessor.loadSessions({
      ...filter,
      status: 'ended',
      newestEnded: { limit: ENDED_SESSION_PAGE_SIZE, ...(before ? { before } : {}) },
    });
    const ordered = page
      .filter((s) => s.status === 'ended' && s.endedAt && !seen.has(s.id))
      .sort(
        (a, b) =>
          new Date(b.endedAt!).getTime() - new Date(a.endedAt!).getTime() ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
    for (const session of ordered) {
      seen.add(session.id);
      const result = match(session);
      if (result !== null) return result;
    }
    // Keyset cursor: the page's last row in the store's (endedAt, id) order.
    const last = page.at(-1);
    if (page.length < ENDED_SESSION_PAGE_SIZE || ordered.length === 0 || !last?.endedAt)
      return null;
    before = { endedAt: last.endedAt, id: last.id };
  }
}

/** End a session. */
export async function endSession(
  sessionId: string,
  note?: string,
  cwd?: string,
): Promise<Session | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const session = await getSession(sessionId, scope.worktreeRoot);
    if (!session || session.status === 'ended') return session;

    const updates: Partial<Session> = {
      status: 'ended',
      endedAt: new Date().toISOString(),
    };

    if (note) {
      const notes = session.notes ?? [];
      notes.push(note);
      updates.notes = notes;
    }

    return updateSession(sessionId, updates, scope.worktreeRoot);
  });
}

// === TASK WORK OPERATIONS ===

/** Start working on a task within a session. */
export async function startTask(sessionId: string, taskId: string, cwd?: string): Promise<void> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const now = new Date().toISOString();

    // Clear previous work history entry (set clearedAt)
    db.update(schema.taskWorkHistory)
      .set({ clearedAt: now })
      .where(
        and(
          eq(schema.taskWorkHistory.sessionId, sessionId),
          isNull(schema.taskWorkHistory.clearedAt),
        ),
      )
      .run();

    // Record new task work in history
    db.insert(schema.taskWorkHistory).values({ sessionId, taskId, setAt: now }).run();

    // Update session's current task
    db.update(schema.sessions)
      .set({ currentTask: taskId, taskStartedAt: now })
      .where(eq(schema.sessions.id, sessionId))
      .run();
  });
}

/** Get current task for a session. */
export async function getCurrentTask(
  sessionId: string,
  cwd?: string,
): Promise<{ taskId: string | null; since: string | null }> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const rows = await db
      .select({
        currentTask: schema.sessions.currentTask,
        taskStartedAt: schema.sessions.taskStartedAt,
      })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .all();

    if (rows.length === 0) return { taskId: null, since: null };
    return { taskId: rows[0]!.currentTask, since: rows[0]!.taskStartedAt };
  });
}

/** Stop working on the current task for a session. */
export async function stopTask(sessionId: string, cwd?: string): Promise<void> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const now = new Date().toISOString();

    // Close current work history entry
    db.update(schema.taskWorkHistory)
      .set({ clearedAt: now })
      .where(
        and(
          eq(schema.taskWorkHistory.sessionId, sessionId),
          isNull(schema.taskWorkHistory.clearedAt),
        ),
      )
      .run();

    // Clear session's current task
    db.update(schema.sessions)
      .set({ currentTask: null, taskStartedAt: null })
      .where(eq(schema.sessions.id, sessionId))
      .run();
  });
}

/** Get work history for a session. */
export async function workHistory(
  sessionId: string,
  limit: number = 50,
  cwd?: string,
): Promise<Array<{ taskId: string; setAt: string; clearedAt: string | null }>> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const rows = await db
      .select()
      .from(schema.taskWorkHistory)
      .where(eq(schema.taskWorkHistory.sessionId, sessionId))
      .orderBy(desc(schema.taskWorkHistory.setAt), desc(schema.taskWorkHistory.id))
      .limit(limit)
      .all();

    return rows.map((r) => ({
      taskId: r.taskId,
      setAt: r.setAt,
      clearedAt: r.clearedAt,
    }));
  });
}

// === SESSION LIFECYCLE ===

/**
 * Get the currently active session — the most-recent `status='active'` row.
 *
 * @internal LEGACY single-process TTY fallback ONLY (T11640 · Epic T11638).
 *
 * This resolves "whoever wrote an active session to the DB most recently",
 * which is the WRONG identity in any multi-tenant context: under the warm
 * daemon (many concurrent connections) and under multi-agent spawn isolation
 * (many worktrees writing the same DB) it collapses every caller's identity
 * onto the last writer, causing session-bleed and memory scope-leakage.
 *
 * Identity-meaning callers — anything that means "the session of whoever is
 * calling THIS request" — MUST use {@link resolveCurrentSession} /
 * {@link resolveCurrentSessionId}, which resolve, in order:
 *   1. the daemon connection handle ({@link getCurrentConnectionSessionId}),
 *   2. the env-named session (`CLEO_SESSION_ID`, via
 *      {@link resolveSessionIdFromEnv}),
 *   3. the terminal binding, if it belongs to this caller.
 *
 * `getActiveSession` is only for
 * SCAN-meaning callers (e.g. "is there any active session at all?",
 * the data-accessor pass-throughs). The
 * `lint-no-bare-get-active-session.mjs` gate bans NEW bare callsites so the
 * identity-vs-scan split cannot silently regress — annotate a justified scan
 * callsite with a trailing `// get-active-session-allowed: <reason>`.
 *
 * @param cwd - Working directory for DB resolution.
 * @returns The most-recent active session, or `null`.
 */
export async function getActiveSession(cwd?: string): Promise<Session | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const rows = await db
      .select()
      .from(schema.sessions)
      .where(eq(schema.sessions.status, 'active'))
      .orderBy(desc(schema.sessions.startedAt))
      .limit(1)
      .all();

    if (rows.length === 0) return null;
    return rowToSession(rows[0]!);
  });
}

// === TERMINAL BINDINGS (T12499) ===

/** The calling terminal's identity keys split by what they identify (T12500). */
interface TerminalKeyTiers {
  /**
   * One agent inside a shared harness session: the provider key qualified by
   * `CLEO_AGENT_ID` (T14269).
   */
  readonly agent: TerminalKey | undefined;
  /**
   * The linked git worktree the caller runs in (T14869): one agent's
   * checkout, so it outranks the provider key its teammates share.
   */
  readonly worktree: TerminalKey | undefined;
  /** Agent-harness process (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, …). */
  readonly provider: TerminalKey | undefined;
  /**
   * One agent below the tab (T12864: a known harness or a `CLEO_AGENT_ID` agent),
   * else the multiplexer pane (`TMUX_PANE`, `ZELLIJ_PANE_ID`, `WEZTERM_PANE`).
   */
  readonly pane: TerminalKey | undefined;
  /**
   * Terminal tab (`TERM_SESSION_ID`, `ITERM_SESSION_ID`, `WT_SESSION`, …), a CI job
   * or ssh login, or the harness-ancestor fallback (T12864).
   */
  readonly tab: TerminalKey | undefined;
  /**
   * The harness process an agent / provider key runs under, scoped to that key
   * (T14741): bound beside it so `session end --stale` can prove it gone.
   */
  readonly harnessProcess: TerminalKey | undefined;
}

/**
 * Split identity keys (most specific first) into provider / pane / tab tiers.
 *
 * @param keys - Keys from {@link resolveTerminalKeys}.
 * @returns The first key of each tier.
 */
function splitTerminalKeys(keys: readonly TerminalKey[]): TerminalKeyTiers {
  const agent = keys.find((k) => k.kind === 'agent');
  const provider = keys.find((k) => k.kind === 'provider');
  const owner = agent ?? provider;
  // T14741: a harness key scoped to the agent / provider key is its process
  // record, not an identity tier.
  const isProcessRecord = (k: TerminalKey): boolean =>
    owner !== undefined && k.kind === 'harness' && bindingProcess(k.key)?.under === owner.key;
  return {
    agent,
    worktree: keys.find((k) => k.kind === 'worktree'),
    provider,
    // A harness / CLEO_AGENT_ID agent (T12864) is more specific than a pane.
    pane:
      keys.find((k) => k.kind === 'harness' && !isProcessRecord(k)) ??
      keys.find((k) => k.kind === 'multiplexer'),
    tab: keys.find((k) => k.kind === 'terminal' || k.kind === 'process' || k.kind === 'ppid'),
    harnessProcess: keys.find(isProcessRecord),
  };
}

/** The key of one named agent: qualified by its name, or its `#agent=` process anchor. */
function ownAgentKey(keys: readonly TerminalKey[]): TerminalKey | undefined {
  return (
    keys.find((k) => k.kind === 'agent') ??
    keys.find((k) => k.kind === 'harness' && k.key.includes('#agent='))
  );
}

/** One stored binding row, as read for resolution (T12500). */
interface BindingRow {
  readonly sessionId: string;
  readonly boundByProvider: boolean;
  readonly keySource: string;
}

/**
 * `key_source` of an agent key whose caller started the session under another `--agent` name
 * (T15876). Written only by {@link bindStartedSession}; no earlier release wrote it.
 */
const STARTED_UNDER_OTHER_NAME = 'session-start';

/**
 * Mark on a conversation key whose start, resume or switch checked for an earlier holder
 * (T15876). A row without one may have been taken from a live lead by an older release.
 * Stored in `key_source` as `<mark>:<session id>`, so it says nothing once the row moves.
 */
const CONVERSATION_CHECKED = 'conversation-checked';

/** Mark on a conversation a named start took from a session CLEO had started itself. */
const CONVERSATION_FOLLOWED = 'conversation-followed';

/** Mark on a new conversation a named start took while an earlier crashed session waits. */
const CONVERSATION_AFTER_CRASH = 'conversation-after-crash';

/** The start named its agent only by `--agent`: nothing in the conversation says who calls later. */
const CONVERSATION_NAMED = 'conversation-named';

/** `key_source` of a process key. The place it was recorded in follows an `@` (T16749). */
const PROCESS_SOURCE = 'process';

/**
 * Where the process of a stored key was recorded: `here`, `elsewhere`, or `unrecorded` for a row
 * of an earlier release. When this place cannot be told, a recorded one is `elsewhere`.
 *
 * @param source - The row's `key_source`.
 * @returns The place, seen from this process.
 * @task T16749
 */
export function bindingPlace(source: string): 'here' | 'elsewhere' | 'unrecorded' {
  const place = /@(.+)$/.exec(source)?.[1];
  if (!place) return 'unrecorded';
  return place === processPlace() ? 'here' : 'elsewhere';
}

/**
 * Judge a session whose process was recorded in another place (T16749). Nothing here can prove its
 * end, and a rebuilt container never comes back to say so. It gives way to a new session of its
 * name once it was silent for {@link SESSION_LIVE_TTL_MS}, or, when only containers recorded it,
 * since before this container started. Closing it waits for the day and for its last lease: a
 * queued `cleo run` renews a lease without any other sign of life.
 *
 * @param session - The session.
 * @param root - Project root.
 * @returns `null` when no process of it was recorded elsewhere or one runs here; else since when
 *   (epoch ms, possibly in the future) it gives way, and from when it may be closed.
 * @task T16749
 */
export async function silentElsewhere(
  session: Pick<Session, 'id' | 'startedAt' | 'lastActivity'>,
  root: string,
): Promise<{ from: number; closes: number } | null> {
  const processes = (
    (await listSessionBindingKeys([session.id], root)).get(session.id) ?? []
  ).filter((k) => bindingProcess(k.key));
  const away = processes.filter((k) => bindingPlace(k.source) === 'elsewhere');
  if (away.length === 0) return null;
  if (processes.some((k) => isBindingProcessLive(k.key))) return null;
  const seen = sessionLastSeenMs(session);
  const expiry = seen + SESSION_LIVE_TTL_MS;
  // Only the place of a container has a dot: boot and pid namespace.
  const started = away.every((k) => /@.+\./.test(k.source)) ? containerStartMs() : null;
  const t = schema.tasks;
  const lease = (await getDb(root))
    .select({ until: sql<string | null>`max(${t.leaseExpiresAt})` })
    .from(t)
    .where(eq(t.claimedBySession, session.id))
    .get()?.until;
  return {
    from: started !== null && seen < started - 5000 ? Math.min(started, expiry) : expiry,
    closes: Math.max(expiry, lease ? Date.parse(lease) : 0),
  };
}

/**
 * What an agent can do about a session of its name that was recorded in another place (T16749).
 *
 * @param session - The session in the way.
 * @param root - Project root.
 * @returns The advice, or '' when the session was not recorded elsewhere.
 * @task T16749
 */
export async function elsewhereAdvice(session: Session, root: string): Promise<string> {
  const away = await silentElsewhere(session, root);
  if (!away) return '';
  const { shellQuote } = await import('../lib/shell-quote.js');
  const name = session.agentIdentifier || session.agentHandle;
  const as = name ? `CLEO_AGENT_ID=${shellQuote(name)} ` : '';
  const at = (ms: number) => new Date(ms).toISOString();
  return `${session.id} was recorded in another container or on another computer, so CLEO cannot check it here. Continue it there. If that place is gone, '${as}cleo session end --session ${session.id}' closes it from ${at(away.closes)} on, a day after its last sign of life and once no lease of its tasks runs. A session of the same name may start beside it from ${at(away.from)} on. `;
}

/** The `key_source` to store for a key: with the place, when the key names a process. */
function storedSource(key: TerminalKey, source: string = key.source): string {
  if (source.includes('@') || bindingProcess(key.key) === null) return source;
  const place = processPlace();
  return place ? `${source}@${place}` : source;
}

/**
 * Read one binding row by key (T12500).
 *
 * @param db - Project DB handle.
 * @param key - Identity key.
 * @returns The row, or `undefined` when the key is unbound.
 */
async function readBinding(
  db: Awaited<ReturnType<typeof getDb>>,
  key: TerminalKey,
): Promise<BindingRow | undefined> {
  const rows = await db
    .select({
      sessionId: sessionTerminalBindings.sessionId,
      boundByProvider: sessionTerminalBindings.boundByProvider,
      keySource: sessionTerminalBindings.keySource,
    })
    .from(sessionTerminalBindings)
    .where(eq(sessionTerminalBindings.bindingKey, key.key))
    .limit(1)
    .all();
  return rows[0];
}

/**
 * Upsert one binding row (T12499 · T12500).
 *
 * @param db - Project DB handle.
 * @param key - Identity key.
 * @param sessionId - Bound session.
 * @param boundByProvider - See `session_terminal_bindings.bound_by_provider`.
 */
function upsertBinding(
  db: Awaited<ReturnType<typeof getDb>>,
  key: TerminalKey,
  sessionId: string,
  boundByProvider: boolean,
): void {
  const boundAt = new Date().toISOString();
  const source = storedSource(key);
  db.insert(sessionTerminalBindings)
    .values({
      bindingKey: key.key,
      keySource: source,
      keyKind: key.kind,
      sessionId,
      boundByProvider,
      boundAt,
    })
    .onConflictDoUpdate({
      target: sessionTerminalBindings.bindingKey,
      set: {
        // Rebinding the same session keeps STARTED_UNDER_OTHER_NAME, but adds a missing place.
        keySource: sql`CASE WHEN ${sessionTerminalBindings.sessionId} = ${sessionId} AND ${sessionTerminalBindings.keySource} <> ${PROCESS_SOURCE} THEN ${sessionTerminalBindings.keySource} ELSE ${source} END`,
        keyKind: key.kind,
        sessionId,
        boundByProvider,
        boundAt,
      },
    })
    .run();
  if (key.kind !== 'harness') return;
  // The process recorded first holds. Once it is dead, the next one accepted takes its place,
  // ahead of the copies an older release refused but still recorded (T15997).
  const holder = firstProcess(db, sessionId);
  if (!holder || sameProcess(holder, key.key) || isBindingProcessLive(holder)) return;
  const t = sessionTerminalBindings;
  db.run(
    sql`UPDATE ${t} SET rowid = (SELECT min(rowid) - 1 FROM ${t}) WHERE ${t.bindingKey} = ${key.key}`,
  );
}

/** Whether two harness keys name one process, whatever agent or conversation they add. */
const sameProcess = (a: string, b: string): boolean => a.split(/[#|]/)[0] === b.split(/[#|]/)[0];

/**
 * The recorded process that holds a session: the first one (T15997). To a caller that gives an agent
 * name but no conversation and is not on record itself, the first one that still runs: only a name
 * would let it past a lead that v2026.12.19 recorded beside a dead process (T16018).
 *
 * @param recorded - Stored binding keys, first recorded first.
 * @param keys - The caller's identity keys; none for the first process whoever asks.
 * @returns The holder's key, or undefined when no process is on record.
 * @task T16018
 */
export function holdingProcess(
  recorded: readonly string[],
  keys: readonly TerminalKey[] = [],
): string | undefined {
  const processes = recorded.filter((key) => bindingProcess(key));
  const caller = keys.find((k) => k.key.startsWith('harness:'))?.key;
  const byNameOnly =
    caller &&
    callerAgent(keys) &&
    !keys.some((k) => k.kind === 'provider') &&
    !processes.some((key) => sameProcess(key, caller));
  return (byNameOnly && processes.find((key) => isBindingProcessLive(key))) || processes[0];
}

/** The {@link holdingProcess} of a stored session. */
function firstProcess(
  db: Awaited<ReturnType<typeof getDb>>,
  sessionId: string,
  keys?: readonly TerminalKey[],
): string | undefined {
  const t = sessionTerminalBindings;
  const rows = db
    .select({ key: t.bindingKey })
    .from(t)
    .where(and(eq(t.sessionId, sessionId), eq(t.keyKind, 'harness')))
    .orderBy(sql`rowid`)
    .all();
  return holdingProcess(
    rows.map((row) => row.key),
    keys,
  );
}

/** The live session other than `sessionId` that `key` names; one proven gone holds nothing. */
async function otherLiveHolder(
  db: Awaited<ReturnType<typeof getDb>>,
  key: TerminalKey,
  sessionId: string,
  root: string,
): Promise<Session | null> {
  const row = await readBinding(db, key);
  if (!row || row.sessionId === sessionId) return null;
  return (await isSessionProvenGone(row.sessionId, root)) ? null : getSession(row.sessionId, root);
}

/** The tasks a session holds under a lease that has not expired. */
async function leasedTasks(
  db: Awaited<ReturnType<typeof getDb>>,
  sessionId: string,
): Promise<string[]> {
  const t = schema.tasks;
  const rows = await db
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.claimedBySession, sessionId), gt(t.leaseExpiresAt, new Date().toISOString())))
    .orderBy(t.id)
    .all();
  return rows.map((row) => row.id);
}

/** A live session with a prior right to a conversation, and the tasks it holds (T15876). */
interface ConversationHolder {
  readonly session: Session;
  readonly tasks: readonly string[];
  /** `false`: CLEO started it implicitly and it holds no task, so a named start may follow it. */
  readonly keeps: boolean;
}

async function conversationHolder(
  db: Awaited<ReturnType<typeof getDb>>,
  session: Session,
): Promise<ConversationHolder> {
  const tasks = await leasedTasks(db, session.id);
  return { session, tasks, keeps: tasks.length > 0 || !isImplicitSession(session) };
}

/**
 * The active session a plain call from here acts in through its conversation. One whose harness
 * died still counts when this caller would resume it: its lead may not have run a command yet.
 */
async function currentHolder(
  db: Awaited<ReturnType<typeof getDb>>,
  keys: readonly TerminalKey[],
  sessionId: string,
  root: string,
): Promise<ConversationHolder | null> {
  const { agent, worktree, provider, harnessProcess } = splitTerminalKeys(keys);
  if (agent || !provider) return null;
  // In a linked worktree the worktree key decides; a teammate's shared key never moves there.
  const id = (await readBinding(db, worktree ?? provider))?.sessionId;
  const holder = id && id !== sessionId ? await getSession(id, root) : null;
  if (holder?.status !== 'active') return null;
  if (!(await boundConversations(holder.id, root)).includes(provider.key)) return null;
  const { verdict } = await crashResumeOf(root, db, holder.id, provider, harnessProcess, worktree);
  return verdict === 'mismatch' ? null : conversationHolder(db, holder);
}

/**
 * The live sessions an older release moved this conversation away from when `session` started,
 * oldest first (T15649 kept a row for each).
 */
async function earlierHolders(
  db: Awaited<ReturnType<typeof getDb>>,
  provider: TerminalKey,
  session: Session,
  root: string,
): Promise<ConversationHolder[]> {
  const t = sessionTerminalBindings;
  const prefix = `${provider.key}|session:`;
  const rows = await db
    .select({ id: t.sessionId })
    .from(t)
    .where(and(eq(t.boundByProvider, true), sql`instr(${t.bindingKey}, ${prefix}) = 1`))
    .all();
  const found: ConversationHolder[] = [];
  for (const { id } of rows) {
    const other = id === session.id ? null : await getSession(id, root);
    if (other?.status !== 'active' || other.startedAt >= session.startedAt) continue;
    const holder = await conversationHolder(db, other);
    // A teammate in its own worktree leaves the same row without ever holding the conversation.
    const keys = (await listSessionBindingKeys([id], root)).get(id) ?? [];
    found.push(keys.some((k) => k.kind === 'worktree') ? { ...holder, keeps: false } : holder);
  }
  return found.sort((a, b) => a.session.startedAt.localeCompare(b.session.startedAt));
}

/**
 * Earlier sessions of the last day whose harness is proven dead and that nobody resumed, oldest
 * first: the agent of a new conversation may be one of them (T15876). Live sessions' children, teammates in
 * another worktree and idle implicit sessions are left out.
 */
async function crashedSessions(
  db: Awaited<ReturnType<typeof getDb>>,
  session: Pick<Session, 'startedAt'>,
  root: string,
  worktree: TerminalKey | undefined,
): Promise<ConversationHolder[]> {
  const t = schema.sessions;
  const rows = await db
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.status, 'active'), lt(t.startedAt, session.startedAt)))
    .orderBy(t.startedAt)
    .all();
  const found: ConversationHolder[] = [];
  for (const { id } of rows) {
    const other = await getSession(id, root);
    if (!other || other.spawnedBySessionId || (await hasLiveParent(other, root))) continue;
    if (sessionLastSeenMs(other) <= Date.now() - SESSION_LIVE_TTL_MS) continue;
    if (!(await isLeftBehind(id, root, resolveTerminalKeys()))) continue;
    const keys = (await listSessionBindingKeys([id], root)).get(id) ?? [];
    if (keys.find((k) => k.kind === 'worktree')?.key !== worktree?.key) continue;
    const holder = await conversationHolder(db, other);
    if (holder.keeps) found.push(holder);
  }
  // The lead comes first: its workers crashed with it.
  const leads = found.filter((h) => !isChildSession(h.session));
  return leads.length > 0 ? leads : found;
}

/** A session as a message names it: its id, its agent and the tasks it holds. */
function describeHolder({ session, tasks }: Pick<ConversationHolder, 'session' | 'tasks'>): string {
  const name = session.agentIdentifier || session.agentHandle;
  const who = name
    ? `agent '${name}'`
    : isImplicitSession(session)
      ? 'started automatically'
      : 'no agent name';
  return `${session.id} (${who}${tasks.length > 0 ? `, holds ${tasks.join(', ')}` : ''})`;
}

/**
 * Report, or for a write refuse or name, a conversation that an older release may have bound to
 * the wrong session (T15876). Call it before anything is written.
 */
async function checkConversation(
  db: Awaited<ReturnType<typeof getDb>>,
  provider: TerminalKey,
  session: Session,
  root: string,
  keySource: string,
  options: SessionResolveOptions,
  worktree?: TerminalKey,
): Promise<void> {
  const suffix = `:${session.id}`;
  const mark = keySource.endsWith(suffix) ? keySource.slice(0, -suffix.length) : null;
  if (mark === CONVERSATION_CHECKED) return;
  if (!options.writeOperation && !options.reportDispute) return;
  const earlier = await earlierHolders(db, provider, session, root);
  const rivals = mark ? [] : earlier.filter((h) => h.keeps);
  const name = session.agentIdentifier || session.agentHandle;
  const { pushWarning } = await import('../output.js');
  if (rivals.length > 0) {
    const { shellQuote } = await import('../lib/shell-quote.js');
    const self = { session, tasks: await leasedTasks(db, session.id) };
    const reason = `This conversation is bound to session ${describeHolder(self)}, but ${rivals.map(describeHolder).join(' and ')} had it first and is still active, so CLEO cannot tell which one you are.`;
    const fix = `${rivals.map((h) => `To act as ${h.session.id}, run 'cleo session resume ${h.session.id}'.`).join(' ')} To act as ${session.id}, put 'export ${name ? `CLEO_AGENT_ID=${shellQuote(name)} ` : ''}CLEO_SESSION_ID=${session.id}' before every cleo command.`;
    if (options.writeOperation)
      refuseUnbound(options.writeOperation, `Cannot ${options.writeOperation}: ${reason}`, fix);
    // @sync-invariant none:local-only a read only reports the machine-local binding in dispute
    pushWarning({ code: 'W_SESSION_DISPUTED', message: `${reason} ${fix}` });
  } else if (options.writeOperation && (name || mark === CONVERSATION_AFTER_CRASH)) {
    const known =
      earlier.length > 0
        ? earlier.slice(-1)
        : (await crashedSessions(db, session, root, worktree)).slice(-3).reverse();
    // A caller in the session's own worktree is told only of a crashed lead.
    if (worktree && known.length === 0) return;
    const back =
      known.length > 0
        ? known
            .map((h) => `'cleo session resume ${h.session.id}' to act as ${describeHolder(h)}`)
            .join(', or ')
        : `'cleo session list --status active' and resume your own session by its id. With no session of your own there, ${(await startOwnSession()).replace(/\.$/, '')}`;
    pushWarning({
      // @sync-invariant none:local-only the write runs; the line names who it is attributed to
      code: 'W_SESSION_ACTING',
      message: `Acting ${name ? `as agent '${name}' in` : 'without an agent name in new'} session ${session.id}. If that is not you, run ${back}.`,
    });
  }
}

/**
 * Write a binding only when its current owner is `expected` (`null`: no
 * row), in one statement (T14996).
 *
 * @returns Whether the row now names `sessionId` by this write.
 */
function casBinding(
  db: Awaited<ReturnType<typeof getDb>>,
  key: TerminalKey,
  sessionId: string,
  expected: string | null,
  boundByProvider: boolean,
): boolean {
  const boundAt = new Date().toISOString();
  const values = {
    keySource: storedSource(key),
    keyKind: key.kind,
    sessionId,
    boundByProvider,
    boundAt,
  };
  if (expected === null) {
    return (
      Number(
        db
          .insert(sessionTerminalBindings)
          .values({ bindingKey: key.key, ...values })
          .onConflictDoNothing({ target: sessionTerminalBindings.bindingKey })
          .run().changes,
      ) === 1
    );
  }
  return (
    Number(
      db
        .update(sessionTerminalBindings)
        .set(values)
        .where(
          and(
            eq(sessionTerminalBindings.bindingKey, key.key),
            eq(sessionTerminalBindings.sessionId, expected),
          ),
        )
        .run().changes,
    ) === 1
  );
}

/**
 * Bind a session CLEO just started implicitly to the caller's keys (T14996),
 * as one compare-and-set per key under one `BEGIN IMMEDIATE`. A key another
 * session owns is taken only when that owner is proven gone, and only from
 * that owner; a key a live or unknown-liveness session owns is never taken.
 * The first key of the plan (the caller's most specific free key) decides the
 * race: when another session took it first, nothing is written and `null`
 * is returned, so a concurrent start in another process loses cleanly.
 *
 * @param sessionId - The implicitly started session.
 * @param cwd - Working directory for DB resolution.
 * @param keys - The caller's identity keys, most specific first.
 * @param isLive - Process-key liveness probe (tests).
 * @returns The keys bound, or `null` when another session won the caller's binding scope.
 * @task T14996
 */
export async function claimTerminalForSession(
  sessionId: string,
  cwd: string | undefined,
  keys: readonly TerminalKey[],
  isLive: (key: string) => boolean = isBindingProcessLive,
): Promise<TerminalKey[] | null> {
  const { worktree, provider, pane, tab, harnessProcess } = splitTerminalKeys(keys);
  const candidates = [worktree, provider, pane, pane ? undefined : tab, harnessProcess].filter(
    (k): k is TerminalKey => k !== undefined,
  );
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const plan: Array<{ key: TerminalKey; expected: string | null }> = [];
    const session = provider && (await getSession(sessionId, scope.worktreeRoot));
    const mark = `${CONVERSATION_AFTER_CRASH}:${sessionId}`;
    const waiting =
      session && (await crashedSessions(db, session, scope.worktreeRoot, worktree)).length > 0;
    for (const candidate of candidates) {
      const key = waiting && candidate === provider ? { ...candidate, source: mark } : candidate;
      const owner = (await readBinding(db, key))?.sessionId ?? null;
      if (owner === sessionId) continue;
      if (owner !== null && !(await isSessionProvenGone(owner, scope.worktreeRoot, isLive))) {
        continue;
      }
      // T16711: after a restart the lead's recorded process is dead until its next command. A
      // helper in another worktree has that key, so it leaves the shared conversation alone.
      if (
        owner !== null &&
        worktree &&
        candidate === provider &&
        (await getSession(owner, scope.worktreeRoot))?.status === 'active' &&
        !(await listSessionBindingKeys([owner], scope.worktreeRoot))
          .get(owner)
          ?.some((k) => k.key === worktree.key)
      )
        continue;
      plan.push({ key, expected: owner });
    }
    if (plan.length === 0) return [];
    const native = getNativeTasksDb(scope.worktreeRoot);
    const own = native !== null && !native.isTransaction;
    if (own) native.prepare('BEGIN IMMEDIATE').run();
    try {
      const bound: TerminalKey[] = [];
      for (const [index, { key, expected }] of plan.entries()) {
        if (casBinding(db, key, sessionId, expected, provider !== undefined)) {
          bound.push(key);
        } else if (index === 0) {
          if (own) native.prepare('ROLLBACK').run();
          return null;
        }
      }
      if (own) native.prepare('COMMIT').run();
      // Name the earlier session on this first write already: `/clear` left it behind (T15876).
      if (waiting && bound.some((key) => key.source === mark))
        await checkConversation(
          db,
          provider,
          session,
          scope.worktreeRoot,
          mark,
          { writeOperation: 'write' },
          worktree,
        );
      return bound;
    } catch (err) {
      if (own && native.isTransaction) native.prepare('ROLLBACK').run();
      throw err;
    }
  });
}

/**
 * Bind the calling terminal to a session (T12499 · T12500 · epic T12497).
 *
 * Keys are bound per tier ({@link resolveTerminalKeys} → provider / pane / tab):
 *
 * - the **provider** key (an agent process — `CLAUDE_CODE_SESSION_ID`, …), when present;
 * - the **pane** key (`TMUX_PANE`, …), when present;
 * - the **tab** key (`TERM_SESSION_ID`, …, or the harness-ancestor fallback) only when there
 *   is NO pane key — a pane is its own identity and never shares its tab's.
 *
 * Every row records `bound_by_provider` = "a provider key was present". That is
 * what lets an agent in a tab adopt a session a HUMAN started in that tab while
 * two agents that each started their own session stay isolated (see
 * {@link resolveTerminalBoundSession}).
 *
 * Refuses to bind a session id that has no row. Re-binding a key moves it to
 * the newer session.
 *
 * @param sessionId - The session the terminal just started, resumed or switched to.
 * @param cwd - Working directory for DB resolution.
 * @param keys - Identity keys, most specific first (defaults to the live terminal's).
 * @returns The keys that were bound.
 * @task T12499
 * @task T12500
 */
export async function bindTerminalToSession(
  sessionId: string,
  cwd?: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
): Promise<TerminalKey[]> {
  const { agent, worktree, provider, pane, tab, harnessProcess } = splitTerminalKeys(keys);
  // T14269: an agent inside a shared harness session binds only its own
  // agent key; the shared provider key and the coarse keys stay with the
  // session they name (the lead's, or the human's). T14741: the harness
  // process scoped to the agent / provider key is bound with it. T14869: the
  // caller's linked worktree is bound too.
  const candidates = (
    agent
      ? [agent, worktree, harnessProcess]
      : [worktree, provider, pane, pane ? undefined : tab, harnessProcess]
  ).filter((k): k is TerminalKey => k !== undefined);
  if (candidates.length === 0) return [];
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const session = await getSession(sessionId, scope.worktreeRoot);
    if (!session) return [];
    const db = await getDb(scope.worktreeRoot);
    const bound: TerminalKey[] = [];
    for (const key of candidates) {
      // T15876: a named agent resolves by its own key, so it never takes the worktree
      // from the live session (its lead's) that worktree names.
      if (
        agent &&
        key === worktree &&
        (await otherLiveHolder(db, key, sessionId, scope.worktreeRoot))
      )
        continue;
      // T14869: a caller in its own worktree is identified by it, so the keys
      // it shares with teammates (provider id, pane, tab) never move off
      // another live session; they are bound only when free.
      if (worktree && key !== worktree && key !== agent) {
        const existing = await readBinding(db, key);
        if (existing && existing.sessionId !== sessionId) {
          const held = await getSession(existing.sessionId, scope.worktreeRoot);
          if (held?.status === 'active') {
            // Keep proof of this worktree's conversation without taking the shared key.
            if (key === provider)
              upsertBinding(
                db,
                { ...key, key: `${key.key}|session:${sessionId}` },
                sessionId,
                true,
              );
            continue;
          }
        }
      }
      // T12500 (round 3): an agent must never take over the HUMAN's pane/tab.
      // When a provider key is present, a coarse row that a human wrote
      // (`bound_by_provider = 0`) and that still names a live session stays
      // put — only the agent's own provider key moves to the new session.
      if (provider && key !== provider && key !== agent && key !== worktree) {
        const existing = await readBinding(db, key);
        if (existing && !existing.boundByProvider && existing.sessionId !== sessionId) {
          const held = await getSession(existing.sessionId, scope.worktreeRoot);
          if (held?.status === 'active') continue;
        }
      }
      if (key === provider) {
        // T15649: the key moves, so the session it named keeps a row of its own. No caller
        // resolves by that row; it proves who shares this harness, and goes when its session ends.
        const last = await readBinding(db, key);
        if (last && last.sessionId !== sessionId)
          upsertBinding(
            db,
            { ...key, key: `${key.key}|session:${last.sessionId}` },
            last.sessionId,
            last.boundByProvider,
          );
      }
      upsertBinding(db, key, sessionId, provider !== undefined);
      bound.push(key);
    }
    return bound;
  });
}

/**
 * Bind the calling terminal to a session it just started, resumed or switched
 * to (T12499 · T12500). Best-effort: a binding failure never fails the
 * lifecycle command.
 *
 * Skipped only when the process already carries an env session id that NAMES
 * AN ACTIVE SESSION (e.g. a spawned worker's `CLEO_SESSION_ID`): that identity
 * already governs the process, and binding would let a worker sharing its
 * harness's `CLAUDE_CODE_SESSION_ID` overwrite the orchestrator's binding. A
 * harness that exports `CLAUDE_SESSION_ID` / `AIDER_SESSION_ID` holding a
 * non-CLEO id still binds — otherwise every later mutation from it would be
 * refused with `E_SESSION_UNBOUND`.
 *
 * @param sessionId - The started / resumed / switched-to session.
 * @param cwd - Working directory for DB resolution.
 * @returns `true` when at least one binding row was written.
 * @task T12500
 */
export async function bindCallingTerminal(sessionId: string, cwd?: string): Promise<boolean> {
  return (await bindCallingTerminalKinds(sessionId, cwd)).length > 0;
}

/**
 * {@link bindCallingTerminal}, reporting WHAT was bound (T14869): the kinds of
 * the keys now naming the session (`worktree`, `provider`, `terminal`, …),
 * once each, most specific first. Empty when nothing identifies the caller,
 * an active env session governs it, or the binding failed: only then does the
 * caller need `CLEO_SESSION_ID` to reach the session.
 *
 * @param sessionId - The started / resumed / switched-to session.
 * @param cwd - Working directory for DB resolution.
 * @param keys - Identity keys, most specific first (defaults to the live terminal's).
 * @param conversationMark - What the caller found out about the conversation's holder.
 * @returns Bound key kinds, most specific first.
 * @task T14869
 */
export async function bindCallingTerminalKinds(
  sessionId: string,
  cwd?: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
  conversationMark = CONVERSATION_CHECKED,
): Promise<TerminalKeyKind[]> {
  try {
    const envId = resolveSessionIdFromEnv();
    // T12530 review: only an ACTIVE env session governs the process. An env id
    // naming an ended row must not stop the new session from being bound —
    // unbound, it would block every terminal's start as unclaimed.
    if (envId !== null && (await getSession(envId, cwd))?.status === 'active') return [];
    const bound = await bindTerminalToSession(sessionId, cwd, keys);
    const conversation = bound.find((k) => k.kind === 'provider');
    if (conversation) {
      const t = sessionTerminalBindings;
      (await getDb(cwd))
        .update(t)
        .set({ keySource: `${conversationMark}:${sessionId}` })
        .where(and(eq(t.bindingKey, conversation.key), eq(t.sessionId, sessionId)))
        .run();
    }
    return [...new Set(bound.map((k) => k.kind))];
  } catch {
    // Best-effort — without a binding, mutations from this terminal are
    // refused with E_SESSION_UNBOUND until it binds another way.
    return [];
  }
}

/**
 * Bind the session a `session start` just inserted (T15876). Call it inside the
 * transaction that inserted the row: a refusal rolls the whole start back.
 *
 * Two agents that share a conversation and a `CLEO_AGENT_ID` share one agent key, and
 * CLEO cannot tell their calls apart. So a start never takes that key from another live
 * session, and one named differently from `CLEO_AGENT_ID` must end up holding it, or its
 * own caller could not resolve it.
 *
 * A start never takes the conversation from another live session either: the new session gets
 * its own agent key in it, and a warning says how the caller names itself.
 *
 * @param sessionId - The inserted session.
 * @param root - Project root.
 * @param name - The agent name the session was started under.
 * @param silent - Sessions of that name without a sign of life, which hold no key against it (T16742).
 * @returns Bound key kinds, most specific first.
 * @throws CleoError `E_SESSION_CONFLICT` naming both identities and the command to run.
 * @task T15876
 */
export async function bindStartedSession(
  sessionId: string,
  root: string,
  name: string | null,
  silent: SilentHolders = new Map(),
): Promise<TerminalKeyKind[]> {
  const db = await getDb(root);
  let keys: readonly TerminalKey[] = resolveTerminalKeys();
  const found = await currentHolder(db, keys, sessionId, root);
  const current = found && isStillSilent(silent, found.session) ? null : found;
  const provider = keys.find((k) => k.kind === 'provider');
  const own = name?.trim();
  if (current?.keeps && provider && own) {
    // The keys this caller gets once it exports the name, with the process that proves its end.
    const agent = { ...provider, key: `${provider.key}|agent:${own}`, kind: 'agent' } as const;
    const scoped = (k: TerminalKey): TerminalKey =>
      k.kind === 'harness' && bindingProcess(k.key)?.under === provider.key
        ? { ...k, key: `${k.key.slice(0, -provider.key.length - 1)}#agent=${own}|${agent.key}` }
        : k;
    keys = [agent, ...keys.map(scoped)];
  }
  const key = ownAgentKey(keys);
  const other = key ? await otherLiveHolder(db, key, sessionId, root) : null;
  const holder = other && isStillSilent(silent, other) ? null : other;
  // While serving a connection the keys are the host's: leave a held one alone.
  if (isServingConnection())
    return holder || current ? [] : bindCallingTerminalKinds(sessionId, root);
  const caller = process.env['CLEO_AGENT_ID']?.trim();
  const crossed = Boolean(caller && name && name !== caller);
  if (!holder) {
    let mark = current ? CONVERSATION_FOLLOWED : CONVERSATION_CHECKED;
    if (!current && !key && provider && own) {
      mark = CONVERSATION_NAMED;
      const session = await getSession(sessionId, root);
      const worktree = keys.find((k) => k.kind === 'worktree');
      if (session && (await crashedSessions(db, session, root, worktree)).length > 0)
        mark = CONVERSATION_AFTER_CRASH;
    }
    const bound = await bindCallingTerminalKinds(sessionId, root, keys, mark);
    if (current && own && bound.length > 0) await reportKeptConversation(sessionId, own, current);
    if (!crossed) return bound;
    const t = sessionTerminalBindings;
    const marked =
      key &&
      db
        .update(t)
        .set({ keySource: storedSource(key, STARTED_UNDER_OTHER_NAME) })
        .where(and(eq(t.bindingKey, key.key), eq(t.sessionId, sessionId)))
        .run();
    if (marked && Number(marked.changes) === 1) return bound;
  }
  const start = `As a separate agent, ${await startOwnSession(crossed ? name : null)}`;
  // @sync-invariant none:local-only Terminal bindings are machine-local; a held agent key stops a start here only.
  throw new CleoError(
    ExitCode.SESSION_EXISTS,
    holder
      ? `CLEO_AGENT_ID=${caller ?? own} already has an active session (${holder.id}, agent '${holder.agentIdentifier || holder.agentHandle || caller || own}'); starting '${name ?? caller}' under the same CLEO_AGENT_ID would take over its binding.`
      : `A session named '${name}' could not be bound to CLEO_AGENT_ID=${caller}, so this caller could not use it.`,
    {
      codeName: 'E_SESSION_CONFLICT',
      fix: holder
        ? `${start} ${await closeCopy(holder.id, root)}If ${holder.id} is your own, keep working in it, or run 'cleo session end' before starting another.`
        : start,
      details: {
        field: 'CLEO_AGENT_ID',
        callerAgent: caller ?? null,
        requestedAgent: name,
        ...(holder && { activeSessionId: holder.id }),
      },
    },
  );
}

/** Say in a start's answer who has the conversation now, and the command for each way on. */
async function reportKeptConversation(
  sessionId: string,
  name: string,
  current: ConversationHolder,
): Promise<void> {
  const { pushWarning } = await import('../output.js');
  const { shellQuote } = await import('../lib/shell-quote.js');
  const other = describeHolder(current);
  const back = `run 'cleo session resume ${current.session.id}'`;
  pushWarning({
    // @sync-invariant none:local-only the start succeeds; the line names who has the local conversation
    code: 'W_SESSION_CONVERSATION',
    message: current.keeps
      ? `Session ${sessionId} started, but this conversation stays with ${other}, so a plain cleo command acts as that session. To work as '${name}', put 'export CLEO_AGENT_ID=${shellQuote(name)}' before every cleo command. To stay in ${current.session.id}, ${back}.`
      : `Session ${sessionId} (agent '${name}') took this conversation over from ${other}. If that session is yours, ${back}.`,
  });
}

/**
 * Bind the caller's linked worktree to `sessionId` when that worktree names no
 * live session yet (T14869): a claim made under `CLEO_SESSION_ID` (or any
 * bound tier) from a worktree teaches the worktree its session, so later calls
 * from it need no env. Never moves a worktree off another live session.
 * Best-effort.
 *
 * @param sessionId - The claimant's session.
 * @param cwd - Project root for DB resolution.
 * @param keys - Identity keys (defaults to the live caller's).
 * @returns `true` when the binding row was written.
 * @task T14869
 */
export async function bindCallerWorktreeIfFree(
  sessionId: string,
  cwd?: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
): Promise<boolean> {
  const { worktree } = splitTerminalKeys(keys);
  if (!worktree) return false;
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  try {
    return await inSessionTurn(scope, async () => {
      if ((await getSession(sessionId, scope.worktreeRoot))?.status !== 'active') return false;
      const db = await getDb(scope.worktreeRoot);
      const existing = await readBinding(db, worktree);
      if (existing?.sessionId === sessionId) return false;
      if (
        existing &&
        (await getSession(existing.sessionId, scope.worktreeRoot))?.status === 'active'
      )
        return false;
      upsertBinding(db, worktree, sessionId, true);
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * Bind a linked git worktree to the session that will work in it (T14869):
 * the spawn of a CLEO worker knows both, so the worker's `cleo` calls from
 * that worktree resolve its session before it runs any command, with no
 * `CLEO_SESSION_ID` on each call. Refuses a path that is not a linked
 * worktree, and a session that has no row or is not active.
 *
 * @param worktreePath - The worker's worktree root.
 * @param sessionId - The worker's own session.
 * @param cwd - Project root for DB resolution.
 * @returns `true` when the binding row was written.
 * @task T14869
 */
export async function bindWorktreeToSession(
  worktreePath: string,
  sessionId: string,
  cwd?: string,
): Promise<boolean> {
  const key = worktreeKeyFor(worktreePath);
  if (!key) return false;
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    if ((await getSession(sessionId, scope.worktreeRoot))?.status !== 'active') return false;
    upsertBinding(await getDb(scope.worktreeRoot), key, sessionId, true);
    return true;
  });
}

/** A terminal-bound session and whether this caller only ADOPTED it (T12500). */
export interface TerminalBinding {
  /** Evidence used to rebind after the original terminal keys disappeared. */
  readonly bindingSource?: SessionStatusResult['bindingSource'];
  /** The bound active session. */
  readonly session: Session;
  /**
   * `true` when an agent (provider-keyed caller) reached a session a HUMAN
   * started in its pane/tab, instead of one it started or resumed itself. An
   * adopter may act in the session (attribution, focus) but may not END it
   * without naming it explicitly (`--session <id>`).
   */
  readonly adopted: boolean;
}

/** The program of a `harness:<program>:<pid>@<start>` key, or `null`. */
function harnessProgram(key: string): string | null {
  return /^harness:([^:]+):/.exec(key)?.[1] ?? null;
}

/** How a provider-bound session relates to the harness now resolving it (T14996). */
interface CrashResumeCheck {
  /** `own`: nothing to recover; `resume`: same conversation after a crash; `mismatch`: a reused id. */
  verdict: 'own' | 'resume' | 'mismatch';
  /** The dead harness processes the session recorded (the proof of death). */
  dead: string[];
}

/**
 * Judge a provider binding against the caller's harness (T14996). While the
 * session is not proven gone (a recorded harness still runs, or it recorded
 * none), the binding is the caller's own. Once every harness process it
 * recorded is dead, the caller is a `resume` only when the provider is
 * resumable ({@link isResumableProviderKey}) and the caller runs the same
 * harness program in the same worktree (or none, on both sides). Anything
 * else (another worktree or harness kind, a non-resumable provider, or a
 * caller with no harness record, whose birth cannot be compared) does not
 * match: it takes the new-session-plus-explicit-adopt path.
 */
async function crashResumeOf(
  root: string,
  db: Awaited<ReturnType<typeof getDb>>,
  sessionId: string,
  provider: TerminalKey,
  harnessProcess: TerminalKey | undefined,
  worktree: TerminalKey | undefined,
): Promise<CrashResumeCheck> {
  if (harnessProcess && (await readBinding(db, harnessProcess))?.sessionId === sessionId) {
    return { verdict: 'own', dead: [] };
  }
  if (!(await isSessionProvenGone(sessionId, root))) return { verdict: 'own', dead: [] };
  if (!harnessProcess || !isResumableProviderKey(provider))
    return { verdict: 'mismatch', dead: [] };
  const keys = (await listSessionBindingKeys([sessionId], root)).get(sessionId) ?? [];
  const dead = keys.filter((k) => bindingProcess(k.key) !== null).map((k) => k.key);
  const programs = new Set(keys.map((k) => harnessProgram(k.key)).filter((p) => p !== null));
  const sameKind = programs.has(harnessProgram(harnessProcess.key) ?? '');
  const recordedTree = keys.find((k) => k.kind === 'worktree')?.key ?? null;
  const sameTree = recordedTree === (worktree?.key ?? null);
  return { verdict: sameKind && sameTree ? 'resume' : 'mismatch', dead };
}

/** Notices of crash resumes this process made, surfaced once by the caller (T14996). */
const crashResumeNotices: string[] = [];

/**
 * Take (and clear) the notices of sessions this process resumed after a crash
 * (T14996), e.g. `resumed session X after crash; claims A, B kept`. The CLI
 * reports each once, like `W_SESSION_CONTINUED`.
 *
 * @returns The pending notices, oldest first.
 * @task T14996
 */
export function takeCrashResumeNotices(): string[] {
  return crashResumeNotices.splice(0);
}

/**
 * Write the recovery receipt of a crash resume (T14996): an audit row
 * `session_crash_resumed` with the dead harness processes (the proof), the
 * claims the session still holds (they stay: it is the same agent), the new
 * harness and the binding generation (one more than the session's earlier
 * resumes). Queues the once-only notice.
 */
async function recordCrashResume(
  root: string,
  sessionId: string,
  check: CrashResumeCheck,
  harnessProcess: TerminalKey | undefined,
  source?: SessionStatusResult['bindingSource'],
): Promise<void> {
  const db = await getDb(root);
  const claims = (
    await db
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(eq(schema.tasks.claimedBySession, sessionId))
      .all()
  )
    .map((r) => r.id)
    .sort();
  const earlier = await db
    .select({ id: schema.auditLog.id })
    .from(schema.auditLog)
    .where(
      and(
        eq(schema.auditLog.action, 'session_crash_resumed'),
        eq(schema.auditLog.sessionId, sessionId),
      ),
    )
    .all();
  const { getTaskAccessor } = await import('./data-accessor.js');
  await (await getTaskAccessor(root)).appendLog({
    action: 'session_crash_resumed',
    domain: 'session',
    taskId: claims[0] ?? 'system',
    actor: sessionId,
    sessionId,
    timestamp: new Date().toISOString(),
    details: {
      generation: earlier.length + 1,
      ...(source && { bindingSource: source }),
      previousHarness: check.dead,
      proof: 'every harness process the session recorded is gone (pid dead or start time changed)',
      harness: harnessProcess?.key ?? null,
      claims,
    },
  });
  crashResumeNotices.push(
    `resumed session ${sessionId} after crash${source ? ` via ${source}` : ''}; ${claims.length > 0 ? `claims ${claims.join(', ')} kept` : 'no claims held'}`,
  );
}

/** Whether two spellings name one agent, by the rule reviews already use (`Reviewer-One`). */
async function sameAgent(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  // Loaded on a difference only: every store-opening command would otherwise pay for it.
  const { identityKey } = await import('../tasks/review-verdict.js');
  return identityKey(a) === identityKey(b);
}

/** Whether nothing runs the session any more, or only this process did, before `/clear`. */
async function isLeftBehind(
  id: string,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  const t = sessionTerminalBindings;
  const rows = (await getDb(root))
    .select({ key: t.bindingKey })
    .from(t)
    .where(and(eq(t.sessionId, id), eq(t.keyKind, 'harness')))
    .orderBy(sql`rowid`)
    .all();
  // Of several live processes the one recorded first holds: older releases also recorded a copy
  // they then refused (T15997).
  const holder = rows.find((row) => isBindingProcessLive(row.key))?.key;
  const mine = holder && movedOn(holder, keys) ? bindingProcess(holder)?.pid : undefined;
  return isSessionProvenGone(
    id,
    root,
    (key) =>
      !movedOn(key, keys) &&
      (mine === undefined || bindingProcess(key)?.pid === mine) &&
      isBindingProcessLive(key),
  );
}

/** Whether a session other than those this process left behind by `/clear` was active lately. */
async function hasActivePeer(root: string, keys: readonly TerminalKey[]): Promise<boolean> {
  if (!(await hasActiveSession(root))) return false;
  const rows = (await getDb(root))
    .select({ key: sessionTerminalBindings.bindingKey, id: sessionTerminalBindings.sessionId })
    .from(sessionTerminalBindings)
    .where(eq(sessionTerminalBindings.keyKind, 'harness'))
    .all();
  const left = new Set(rows.filter((row) => movedOn(row.key, keys)).map((row) => row.id));
  if (left.size === 0) return true;
  const t = schema.sessions;
  const active = (await getDb(root))
    .select({ id: t.id, startedAt: t.startedAt, lastActivity: t.lastActivity })
    .from(t)
    .where(eq(t.status, 'active'))
    .all();
  for (const row of active) {
    if (sessionLastSeenMs(row) < Date.now() - SESSION_LIVE_TTL_MS) continue;
    if (!left.has(row.id) || !(await isLeftBehind(row.id, root, keys))) return true;
  }
  return false;
}

/** Whether the agent name the caller gives, if any, is the session's. */
async function matchesAgent(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
  agentId = callerAgent(keys),
): Promise<boolean> {
  const name = session.agentIdentifier || session.agentHandle;
  if (!agentId || !name || (await sameAgent(name, agentId))) return true;
  // Only the row `bindStartedSession` marked proves this caller started it under that name.
  const own = ownAgentKey(keys);
  const row = own && (await readBinding(await getDb(root), own));
  return row?.sessionId === session.id && row.keySource.split('@')[0] === STARTED_UNDER_OTHER_NAME;
}

/** A stronger identity can corroborate a binding but cannot contradict it. */
async function matchesCaller(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
  agentId = callerAgent(keys),
): Promise<boolean> {
  if (!(await matchesAgent(session, root, keys, agentId))) return false;
  const provider = keys.find((k) => k.kind === 'provider');
  if (!provider) return true;
  if ((await boundConversations(session.id, root)).every((key) => key === provider.key))
    return true;
  // `/clear` changes the conversation, not the exported id: naming the session from a process it
  // recorded proves the caller. A child that inherited the id elsewhere has another process.
  if (resolveSessionIdFromEnv() === session.id) {
    const process = keys.find((k) => k.key.startsWith('harness:'))?.key;
    const stored = (await listSessionBindingKeys([session.id], root)).get(session.id) ?? [];
    if (process && stored.some((k) => sameProcess(k.key, process))) return true;
    if (!process && stored.some((k) => isScriptOf(k.key, keys, session.id))) return true;
    if (!process || stored.some((k) => bindingProcess(k.key))) return false;
  }
  return isOneOfItsConversations(session.id, root, keys);
}

/**
 * A start by v2026.12.19 bound its conversation right after it created the session. Short, because
 * the caller's own row gets a new time with each resume: a helper that resumed within this time
 * would then look like the one that started it. A slower start is refused with the way back.
 */
const START_BIND_MS = 5_000;

/**
 * The conversation that started a session, by the time it was bound (T16259). Helpers that resumed
 * it are on record like the lead, and a key keeps its row when it moves, so the order of the rows
 * proves nothing. Undefined when the first one on record came later than the start.
 */
async function startingConversation(session: Session, root: string): Promise<string | undefined> {
  const t = sessionTerminalBindings;
  const first = (await getDb(root))
    .select({ key: t.bindingKey, at: t.boundAt })
    .from(t)
    .where(and(eq(t.sessionId, session.id), eq(t.boundByProvider, true)))
    .orderBy(t.boundAt)
    .all()
    .find((row) => conversationKey([row]));
  if (!first || Date.parse(first.at) - Date.parse(session.startedAt) > START_BIND_MS)
    return undefined;
  return conversationKey([first]);
}

/**
 * A resume by v2026.12.19 kept the dead conversation beside the caller's own: each of them is the
 * session's, in this process or a restarted one, until another process runs it (T15876). It also
 * stored a named agent without a process: with none on record at all, only the conversation that
 * started the session is its agent's, and the others may be helpers (T16259).
 */
async function isOneOfItsConversations(
  id: string,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  const provider = keys.find((k) => k.kind === 'provider');
  const process = keys.find((k) => k.key.startsWith('harness:'))?.key;
  const stored = (await listSessionBindingKeys([id], root)).get(id) ?? [];
  if (!provider) return false;
  if (!stored.some((k) => bindingProcess(k.key))) {
    const session = process && (await getSession(id, root));
    return !!session && (await startingConversation(session, root)) === provider.key;
  }
  return (
    stored.some((k) => bindingProcess(k.key) && conversationKey([k]) === provider.key) &&
    !stored.some((k) => !(process && sameProcess(k.key, process)) && isBindingProcessLive(k.key))
  );
}

/** Whether a recorded process still runs. A start time nobody can read proves neither. */
function processState(key: string): 'alive' | 'gone' | 'unknown' {
  const proc = bindingProcess(key);
  const probe = proc ? probePidLiveness(proc.pid) : 'unknown';
  if (!proc || probe !== 'alive') return probe;
  const entry = readProcessEntry(proc.pid);
  if (!entry) return 'unknown';
  return entry.startedAt === proc.startedAt ? 'alive' : 'gone';
}

/**
 * Record the harness process of a caller that acts in a session by `CLEO_SESSION_ID` alone
 * (T15922). A worker restarted that way would otherwise be judged by its dead process and lose its
 * claim while it runs.
 *
 * Only proof makes room: when every harness process on record is dead, the caller takes their
 * place. Beside a live one, or one that nothing proves dead, nothing is written, so the caller
 * never pushes the process on record out.
 */
async function recordActingProcess(
  sessionId: string,
  root: string,
  keys: readonly TerminalKey[],
): Promise<void> {
  const { provider, harnessProcess, pane } = splitTerminalKeys(keys);
  const caller = harnessProcess ?? (pane?.kind === 'harness' ? pane : undefined);
  const process = caller?.key.split(/[#|]/)[0];
  if (!caller || !process) return;
  const session = await getSession(sessionId, root);
  const db = await getDb(root);
  const named = Boolean(session?.agentIdentifier || session?.agentHandle);
  /** Of a session with an agent name, the other process that was recorded first (T15997). */
  const holder = (): string | undefined => {
    const first = named ? firstProcess(db, sessionId, keys) : undefined;
    return first && !sameProcess(first, process) ? first : undefined;
  };
  const others = async (): Promise<TerminalKey[] | null> => {
    const stored = (await listSessionBindingKeys([sessionId], root)).get(sessionId) ?? [];
    return stored.some((k) => sameProcess(k.key, process)) && !holder() ? null : stored;
  };
  // Nearly every write stops here, without a transaction.
  if (!(await others())) return;
  const { getTaskAccessor } = await import('./data-accessor.js');
  await (await getTaskAccessor(root)).transaction(async () => {
    const stored = await others();
    if (!stored) return;
    const states = stored
      .filter((k) => bindingProcess(k.key) !== null)
      .map((k) => ({ ...k, state: processState(k.key) }));
    // An unnamed session keeps a holder that recorded no process; of a named one it holds nothing.
    if (stored.length > 0 && states.length === 0 && !named) return;
    // Once the first recorded process of a named session is dead, the others are copies that an
    // older release refused: the first caller to get here takes its place.
    const first = holder();
    if (first && processState(first) !== 'gone') return;
    // A live process keeps its record; the role guard refuses a second copy of a named session.
    if (
      !first &&
      states.some((k) => k.state === 'unknown' || (k.kind === 'harness' && k.state === 'alive'))
    )
      return;
    // The conversation is named only when the session has it already: this records a process,
    // not a new owner.
    const known = provider && (await boundConversations(sessionId, root)).includes(provider.key);
    // v2026.12.19 stored a named agent without its process. Under that agent's row the process also
    // proves its death (T16097).
    const agentRow =
      provider && stored.find((k) => k.key.startsWith(`${provider.key}|agent:`))?.key;
    const tag = agentRow ? `#agent=${agentRow.split('|agent:')[1]}` : '';
    const suffix = agentRow
      ? `|${agentRow}`
      : `${known ? `|${provider.key}` : ''}|session:${sessionId}`;
    const t = sessionTerminalBindings;
    const key = `${process}${tag}${suffix}`;
    const replaced = states
      .filter((k) => k.kind === 'harness' && k.key === `${k.key.split('|')[0]}${suffix}`)
      .map((k) => k.key)
      .filter((old) => old !== key);
    // First the new row: it takes the dead holder's place only while that one is on record.
    upsertBinding(db, { ...caller, key }, sessionId, true);
    if (replaced.length > 0) db.delete(t).where(inArray(t.bindingKey, replaced)).run();
  });
}

/**
 * Whether the caller's conversation is on record without a process beside the one that started the
 * session and has run it since: a helper that v2026.12.19 stored. The end of the lead's process does
 * not make it the lead; only an explicit resume does (T16259).
 */
async function isRecordedHelper(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  const provider = keys.find((k) => k.kind === 'provider')?.key;
  const stored = (await listSessionBindingKeys([session.id], root)).get(session.id) ?? [];
  const own = stored.filter((k) => conversationKey([k]) === provider);
  if (!provider || own.length === 0 || own.some((k) => bindingProcess(k.key))) return false;
  const first = await startingConversation(session, root);
  return stored.some((k) => bindingProcess(k.key) && conversationKey([k]) === first);
}

/**
 * Whether the session changes hands, so that its exported id alone is no proof (T16276). A helper
 * inherits the id and the name, so once the program that ran a named session is gone, a caller CLEO
 * has not seen there takes it over only with an explicit `cleo session resume`.
 *
 * Never for a script without an agent program (one that gives an agent name: in a session that only
 * such scripts ran), a session nobody ran yet (a spawned worker's first write), the program or
 * conversation on record, or a session without a name whose caller gives none.
 */
async function needsHandover(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  if (session.status !== 'active') return false;
  if (!session.agentIdentifier && !session.agentHandle && !callerAgent(keys)) return false;
  const provider = keys.find((k) => k.kind === 'provider')?.key;
  const process = keys.find((k) => k.key.startsWith('harness:'))?.key;
  if (!provider && !process) return false;
  const stored = (await listSessionBindingKeys([session.id], root)).get(session.id) ?? [];
  if (process && stored.some((k) => sameProcess(k.key, process))) return false;
  const conversations = await boundConversations(session.id, root);
  if (stored.some((k) => bindingProcess(k.key))) {
    if (provider && conversations.includes(provider)) return false;
    if (!(await isLeftBehind(session.id, root, keys))) return false;
    // Scripts without an agent program: each is a new process, and no conversation ran the session.
    if (!provider) return ![...keys, ...stored].every(namesNoAgent);
    // The recorded lead also goes on in its second session, by the id alone. A session of its own
    // without the seat proves nothing: a helper that inherited the id has one too.
    const own = await ownBesideNamed(session, root, keys);
    const { leadSeatSession } = await import('../sessions/role-guard.js');
    if (own && own.id === (await leadSeatSession(root))) return false;
    return !(await isDetachedScript(session.id, root, keys));
  }
  if (conversations.length === 0 || !process) return false;
  if (!provider) return true;
  // v2026.12.19 recorded a helper's resume like a start: a later one is not the conversation that
  // started the session. Later releases mark the row they checked.
  const checked = stored.some((k) => k.source.startsWith('conversation-'));
  return (
    !checked &&
    conversations.every((key) => key === provider) &&
    (await startingConversation(session, root)) !== provider
  );
}

/**
 * Whether AgentMBX names the caller's own conversation as the live holder of the mailbox of
 * `agent`. False when it is absent, fails, or the holder's process is gone (T16276).
 */
async function holdsMailbox(root: string, agent: string, provider: string): Promise<boolean> {
  if (process.env['CLEO_AGENTMBX_DISABLE'] === '1') return false;
  const { listMailboxHolders } = await import('../orchestrate/agentmbx.js');
  const holders = await listMailboxHolders(root);
  return (
    holders.ok &&
    holders.value.some(
      (holder) =>
        holder.name === agent &&
        mailboxConversation(holder) === provider &&
        (holder.pid === undefined || probePidLiveness(holder.pid) !== 'gone'),
    )
  );
}

/** The conversation key of a mailbox holder. */
function mailboxConversation(holder: { cli: string; session: string }): string {
  const source = TERMINAL_KEY_SOURCES.find((s) => s.mailboxCli === holder.cli)?.envVar;
  return `env:${source}=${holder.session}`;
}

/**
 * Whether the caller is the live agent the session belongs to: AgentMBX names the caller's own
 * conversation as the holder of the lead seat, or of the mailbox with the session's agent name. An
 * inherited id gives a worker neither. The write then records it, as a resume does (T16276).
 *
 * The mailbox counts only for a session with a name. Releases that stored the lead without a name
 * left other ties: its checkpoint, or the child session that its own name started from it. No answer
 * from AgentMBX proves nothing.
 */
async function continuesAsSeatHolder(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
  options: SessionResolveOptions,
): Promise<boolean> {
  const { CLEO_AGENT_ID, CLEO_AGENT_ROLE: role } = process.env;
  const agent = CLEO_AGENT_ID?.trim();
  if (!agent || !options.writeOperation || options.readOnly || options.skipRestart) return false;
  if (role === 'worker' || role === 'subagent') return false;
  if (session.status !== 'active' || isChildSession(session)) return false;
  const conversation = keys.find((k) => k.kind === 'provider')?.key;
  if (!conversation) return false;
  if (!(await hasNoProcess(session.id, root)) && !(await isLeftBehind(session.id, root, keys)))
    return false;
  const name = session.agentIdentifier || session.agentHandle;
  if (name) {
    if (!(await sameAgent(name, agent))) return false;
  } else if (
    (await (await import('../sessions/role-guard.js')).leadSeatAgent(root, session.id)) !== agent
  ) {
    const t = schema.sessions;
    const child = and(eq(t.parentSessionId, session.id), eq(t.agentHandle, agent));
    if (!(await getDb(root)).select({ id: t.id }).from(t).where(child).limit(1).get()) return false;
  }
  const { readDeclaredProjectIdentity } = await import('@cleocode/paths');
  const projectId = readDeclaredProjectIdentity(root)?.projectId;
  const { observeLeadSeat } = await import('../sessions/resume-lead.js');
  // Both at once: a slow AgentMBX delays the refusal by one time limit, not two.
  const [lead, mailbox] = await Promise.all([
    projectId ? observeLeadSeat(root, projectId) : null,
    name ? holdsMailbox(root, agent, conversation) : false,
  ]);
  const incumbent = lead?.held && 'head' in lead.incumbent ? lead.incumbent : null;
  const seat = incumbent?.head
    ? { seat: `${incumbent.head.agent}@${incumbent.head.host}`, epoch: incumbent.epoch }
    : mailbox && { mailbox: agent };
  if (!seat) return false;
  const tasks = await (await import('./data-accessor.js')).getTaskAccessor(root);
  const { resumeAsHolder } = await import('../sessions/role-guard.js');
  // In the transaction that records the caller: a refusal there leaves no row behind.
  const audit = async () =>
    tasks.appendLog({
      action: 'seat' in seat ? 'session_lead_seat_resumed' : 'session_mailbox_resumed',
      domain: 'session',
      taskId: 'system',
      actor: session.id,
      sessionId: session.id,
      timestamp: new Date().toISOString(),
      details: {
        ...seat,
        previousConversations: await boundConversations(session.id, root),
        conversation,
      },
    });
  await resumeAsHolder(root, tasks, session.id, audit, true);
  return true;
}

/**
 * Whether a caller in a NEW conversation may act in the session its `CLEO_SESSION_ID` names
 * (T15876). The messages of CLEO name that variable as the way back, and scripts rely on it.
 *
 * Every recorded process proven dead: the first write continues the session as an explicit
 * resume does, and says so once, so a stale exported id is noticed. Still running: only a session
 * without an agent name, as before, and the record stays. Not checkable: no.
 */
async function namedFromNewConversation(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
  options: SessionResolveOptions,
): Promise<boolean> {
  // A hook or an inspection never acts for a conversation that has not written yet.
  if (session.status !== 'active' || options.skipRestart) return false;
  if (await isRecordedHelper(session, root, keys)) return false;
  if (await mayContinueCrashed(session, root, keys)) {
    if (!options.writeOperation || options.readOnly) return true;
    const tasks = await leasedTasks(await getDb(root), session.id);
    const { getTaskAccessor } = await import('./data-accessor.js');
    const { resumeAsHolder } = await import('../sessions/role-guard.js');
    await resumeAsHolder(root, await getTaskAccessor(root), session.id);
    const { pushWarning } = await import('../output.js');
    pushWarning({
      // @sync-invariant none:local-only the write runs; the line names who it is attributed to
      code: 'W_SESSION_ACTING',
      message: `CLEO_SESSION_ID names session ${describeHolder({ session, tasks })}. Its earlier process is gone, so this conversation continues it. If that is not you, ${await startOwnSession()}`,
    });
    return true;
  }
  if (await ownBesideNamed(session, root, keys)) {
    const stored = (await listSessionBindingKeys([session.id], root)).get(session.id) ?? [];
    const process = keys.find((k) => k.key.startsWith('harness:'))?.key;
    // Its own process is on record, or it is a detached script of the recorded conversation.
    if (process) return stored.some((k) => sameProcess(k.key, process));
    return isDetachedScript(session.id, root, keys);
  }
  if (session.agentIdentifier || session.agentHandle || callerAgent(keys)) return false;
  return (
    (await hasNoProcess(session.id, root)) ||
    (await sessionsHeldByBindings([session.id], root)).get(session.id) === 'live-harness'
  );
}

/**
 * Whether the caller is a script that outlived its shell: it exports the session's id and its
 * recorded conversation, and no agent runs above it (T15876). A process that acted by the id alone
 * is recorded without a conversation: then the one it has in another session counts.
 */
export async function isDetachedScript(
  sessionId: string,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  const provider = keys.find((k) => k.kind === 'provider');
  if (!provider || keys.some((k) => k.key.startsWith('harness:'))) return false;
  if (resolveSessionIdFromEnv() !== sessionId || harnessAbove() !== 'none') return false;
  if ((await boundConversations(sessionId, root)).includes(provider.key)) return true;
  const holder = firstProcess(await getDb(root), sessionId);
  if (!holder || conversationKey([{ key: holder }])) return false;
  const t = sessionTerminalBindings;
  const rows = (await getDb(root))
    .select({ key: t.bindingKey })
    .from(t)
    .where(and(eq(t.keyKind, 'harness'), eq(t.boundByProvider, true)))
    .all();
  return rows.some(
    (row) => sameProcess(row.key, holder) && conversationKey([row]) === provider.key,
  );
}

/** Provider conversations that own a binding to the session. */
async function boundConversations(sessionId: string, root: string): Promise<string[]> {
  const db = await getDb(root);
  const t = sessionTerminalBindings;
  return db
    .select({ key: t.bindingKey })
    .from(t)
    .where(and(eq(t.sessionId, sessionId), eq(t.boundByProvider, true)))
    .all()
    .flatMap((binding) => conversationKey([binding]) ?? []);
}

/**
 * Whether resuming would hand a provider conversation's session to a caller
 * that has no conversation id. `matchesCaller` cannot tell: with no id there is
 * nothing to compare. A caller the session already names (its own tab, pane or
 * worktree, or `CLEO_SESSION_ID`) takes nothing over, and a session proven gone
 * is free. Unknown liveness counts as live.
 */
async function takesOverConversation(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  const { agent, worktree, provider, pane, tab } = splitTerminalKeys(keys);
  if (provider || resolveSessionIdFromEnv() === session.id) return false;
  if ((await boundConversations(session.id, root)).length === 0) return false;
  const db = await getDb(root);
  for (const key of agent ? [agent, worktree] : [worktree, pane ?? tab]) {
    if (key && (await readBinding(db, key))?.sessionId === session.id) return false;
  }
  if (await isQuietUnrecorded(session.id, root, keys)) return false;
  return !(await isSessionProvenGone(session.id, root));
}

/**
 * Shell commands that give a caller with inherited ids its own session, runnable as printed.
 *
 * @param name - The caller's own agent name; a fresh one when it only inherited a name.
 * @returns The commands, then how a shell that forgets its environment keeps them.
 * @task T15876
 */
export async function startOwnSession(name?: string | null): Promise<string> {
  // Loaded on refusal only: every store-opening command would otherwise pay for it.
  const { shellQuote } = await import('../lib/shell-quote.js');
  return ownSessionCommands(shellQuote(name || freshAgentName()));
}

/**
 * A free agent name for the caller, the same on every print: its own `CLEO_AGENT_ID` while no
 * active session has it, else one from its full conversation id (codex ids share a prefix).
 */
function freshAgentName(): string {
  const active = getNativeTasksDb()?.prepare(
    "SELECT 1 FROM tasks_sessions WHERE status = 'active' AND lower(?) IN (lower(agent_handle), lower(agent_identifier))",
  );
  const own = process.env['CLEO_AGENT_ID']?.trim();
  // Another name would need quoting, which this text cannot nest.
  if (own && /^[\w.@-]+$/.test(own) && !active?.get(own)) return own;
  const keys = resolveTerminalKeys();
  const harness = keys.find((k) => k.key.startsWith('harness:'))?.key.split(/[#|]/)[0];
  const caller = keys.find((k) => k.kind === 'provider')?.key ?? harness ?? '';
  const base = `agent-${createHash('sha256').update(caller).digest('hex').slice(0, 6)}`;
  let name = base;
  // Several agents may share the conversation, such as subagents.
  for (let next = 2; active?.get(name); next++) name = `${base}-${next}`;
  return name;
}

/** The text of {@link startOwnSession} for a name that is already safe to paste. */
function ownSessionCommands(own: string): string {
  const set = `${forgetInheritedSession()}export CLEO_AGENT_ID=${own}`;
  return `run '${set} && cleo session start --agent ${own}'. In a harness that starts a new shell for every command, put '${set}' before every later cleo command.`;
}

/** `unset … && ` for the session variables the caller inherited, or nothing. */
function forgetInheritedSession(): string {
  const inherited = SESSION_ENV_KEY_PRECEDENCE.filter((key) => process.env[key]);
  return inherited.length > 0 ? `unset ${inherited.join(' ')} && ` : '';
}

/**
 * Which process keeps the caller out of an active session, and how to go on when that one is only
 * a copy (T15997). Empty when no recorded process runs, or it is the caller's own.
 */
async function closeCopy(sessionId: string, root: string): Promise<string> {
  const own = resolveTerminalKeys().find((k) => k.key.startsWith('harness:'))?.key;
  if ((await getSession(sessionId, root))?.status !== 'active') return '';
  const t = sessionTerminalBindings;
  const holder = (await getDb(root))
    .select({ key: t.bindingKey })
    .from(t)
    .where(and(eq(t.sessionId, sessionId), eq(t.keyKind, 'harness')))
    .orderBy(sql`rowid`)
    .all()
    .find((row) => isBindingProcessLive(row.key))?.key;
  if (!holder || (own && sameProcess(holder, own))) return '';
  return `${sessionId} runs in pid ${bindingProcess(holder)?.pid}. If that one is only a copy of this conversation, close it, then repeat this command. `;
}

/** When a quiet session without a process on record may be resumed by its agent; '' when never. */
async function quietResume(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<string> {
  const wait = await quietWaitMs(session, root, keys);
  return wait === null
    ? ''
    : `${session.id} has no process on record, so CLEO cannot prove that its program is gone. If it is, run 'cleo session resume ${session.id}'${wait > 0 ? ` in ${Math.ceil(wait / 1000)} seconds` : ''}, or reopen the same conversation, which continues at once. `;
}

/**
 * How the agent of a session that carries claims or the lead's checkpoint gets back into it: a new
 * session would leave them behind (T16259). Null when it carries nothing, or the caller gives
 * another agent's name. Where no command brings the caller back, it may be a worker that inherited
 * the id: only that one is told how to start its own.
 */
async function wayBack(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
  agentId: string | undefined,
): Promise<string | null> {
  if (session.status !== 'active' || !(await matchesAgent(session, root, keys, agentId)))
    return null;
  const unnamed = !session.agentIdentifier && !session.agentHandle;
  const agent = callerAgent(keys);
  const { leadSeatAgent, leadSeatSession } = await import('../sessions/role-guard.js');
  const lead = (await leadSeatSession(root)) === session.id;
  const leadName = await leadSeatAgent(root, session.id);
  if (unnamed && agent && leadName && !(await sameAgent(leadName, agent))) return null;
  const t = schema.tasks;
  const claim = (await getDb(root))
    .select({ id: t.id })
    .from(t)
    .where(eq(t.claimedBySession, session.id))
    .limit(1)
    .get();
  if (!lead && !claim) return null;
  const back = await quietResume(session, root, keys);
  return `${session.id} still holds ${[claim && 'task claims', lead && "the lead's checkpoint"].filter(Boolean).join(' and ')}, which a new session would leave behind. ${back}${await closeCopy(session.id, root)}${back ? 'Otherwise continue' : 'Continue'} in the conversation that ${(await hasNoProcess(session.id, root)) ? 'started' : 'runs'} it.${back ? '' : ` Only if you are another agent that inherited its id or name, ${await startOwnSession()}`}`;
}

function refuseUnbound(
  operation: string,
  reason = sessionUnboundMessage(operation),
  fix = sessionUnboundFix(),
): never {
  // @sync-invariant none:local-only the caller cannot prove ownership of the local session
  throw new CleoError(ExitCode.SESSION_UNBOUND, reason, {
    fix,
    alternatives: [...SESSION_UNBOUND_ALTERNATIVES],
  });
}

/**
 * Sessions this very process recorded for another conversation. Codex and others may run several
 * in one process, so the new id proves neither that the old one ended nor that this caller is it:
 * the session is named with a way back, never taken (T15876).
 */
async function besideInProcess(root: string, keys: readonly TerminalKey[]): Promise<Session[]> {
  const own = keys.find((k) => k.key.startsWith('harness:'))?.key.split(/[#|]/)[0];
  const provider = keys.find((k) => k.kind === 'provider');
  if (!own || !provider) return [];
  const t = sessionTerminalBindings;
  const rows = (await getDb(root)).select({ key: t.bindingKey, id: t.sessionId }).from(t).all();
  const found: Session[] = [];
  for (const id of new Set(rows.filter((r) => r.key.split(/[#|]/)[0] === own).map((r) => r.id))) {
    const session = await getSession(id, root);
    if (session?.status !== 'active' || !(await matchesAgent(session, root, keys))) continue;
    if (!(await boundConversations(id, root)).includes(provider.key)) found.push(session);
  }
  return found;
}

/** How the caller continues a session by its id alone, which needs no process on record (T15970). */
const continueById = (id: string): string =>
  `To continue as ${id}, put '${forgetInheritedSession()}export CLEO_SESSION_ID=${id}' before every later cleo command`;

/**
 * Whether a resume would not hold for the caller's next command: `ps` does not show its harness, so
 * none is recorded, and the dead process of its conversation stays the one on record (T15970).
 */
async function isResumeLost(id: string, root: string, keys: readonly TerminalKey[]) {
  const provider = keys.find((k) => k.kind === 'provider');
  if (!provider || keys.some((k) => k.kind === 'harness' || k.kind === 'agent')) return false;
  if (resolveSessionIdFromEnv() === id) return false;
  const stored = (await listSessionBindingKeys([id], root)).get(id) ?? [];
  const recorded = stored.filter(
    (k) => bindingProcess(k.key) && [undefined, provider.key].includes(conversationKey([k])),
  );
  const unread = unreadAncestor();
  if (unread !== null) return !recorded.some((k) => bindingProcess(k.key)?.pid === unread);
  return recorded.length > 0 && !recorded.some((k) => isBindingProcessLive(k.key));
}

/** The way back to {@link besideInProcess}: naming the session from its own process proves the caller. */
const wayBackInProcess = (sessions: readonly Session[]): string =>
  sessions
    .map(
      (s) =>
        `If your conversation in this program had session ${s.id}${s.agentHandle ? ` (agent '${s.agentHandle}')` : ''}, put 'export CLEO_SESSION_ID=${s.id}' before every later cleo command. `,
    )
    .join('');

/**
 * Refuse a write of a caller without a session. When the caller's agent name, seat or mailbox
 * already has a session, or one crashed in this worktree, the refusal names it, and the command
 * that continues it here when its harness is proven gone (T15876). It is never taken silently.
 */
async function refuseUnboundWrite(
  operation: string,
  root: string,
  keys: readonly TerminalKey[],
): Promise<never> {
  const db = await getDb(root);
  const { restartIdentity } = await import('../sessions/orphan-recovery.js');
  const caller = process.env['CLEO_AGENT_ID']?.trim();
  const identity = caller ? { name: caller } : await restartIdentity(root, keys);
  const worktree = keys.find((k) => k.kind === 'worktree');
  const found: Session[] = [];
  if (identity) {
    const seatId = 'seatId' in identity ? identity.seatId : undefined;
    const t = schema.sessions;
    const rows = db
      .select({ id: t.id, handle: t.agentHandle, identifier: t.agentIdentifier })
      .from(t)
      .where(eq(t.status, 'active'))
      .orderBy(t.startedAt)
      .all();
    for (const row of rows) {
      const name = row.identifier || row.handle;
      if (row.id !== seatId && !(name && (await sameAgent(name, identity.name)))) continue;
      const session = await getSession(row.id, root);
      if (session && sessionLastSeenMs(session) > Date.now() - SESSION_LIVE_TTL_MS)
        found.push(session);
    }
  } else {
    const now = { startedAt: new Date().toISOString() };
    found.push(...(await crashedSessions(db, now, root, worktree)).map((h) => h.session));
  }
  const separate = `To work separately, ${await startOwnSession()}`;
  const mine: Session[] = [];
  const live: Session[] = [];
  for (const session of found) ((await callerMayTake(session, root)) ? mine : live).push(session);
  const describe = async (session: Session) => {
    const holder = describeHolder({ session, tasks: await leasedTasks(db, session.id) });
    return `${holder}, last active ${new Date(sessionLastSeenMs(session)).toISOString()}`;
  };
  const reason = sessionUnboundMessage(operation);
  if (mine.length > 0) {
    const shown = mine.slice(-3).reverse();
    const named = (await Promise.all(shown.map(describe))).join('; ');
    const way = async ({ id }: Session) =>
      (await isResumeLost(id, root, keys))
        ? `${continueById(id)}.`
        : `To continue as ${id}, run '${forgetInheritedSession()}cleo session resume ${id}'.`;
    const ways = (await Promise.all(shown.map(way))).join(' ');
    refuseUnbound(
      operation,
      `${reason} An earlier session can be continued here: ${named}.`,
      `${ways} ${separate}`,
    );
  }
  const beside = await besideInProcess(root, keys);
  if (beside.length > 0) {
    const named = (await Promise.all(beside.slice(-3).map(describe))).join('; ');
    refuseUnbound(
      operation,
      `${reason} This program has a session of another conversation, which may still be running, so it is not taken over: ${named}.`,
      `${wayBackInProcess(beside.slice(-3))}${separate}`,
    );
  }
  if (live.length > 0) {
    const named = (await Promise.all(live.slice(-3).map(describe))).join('; ');
    const back = await Promise.all(live.slice(-3).map((s) => wayBack(s, root, keys, caller)));
    refuseUnbound(
      operation,
      `${reason} The same agent has a session in another conversation, which may still be running: ${named}.`,
      back.filter(Boolean).join(' ') ||
        `${(await Promise.all(live.slice(-3).map((s) => closeCopy(s.id, root)))).join('')}${separate}`,
    );
  }
  refuseUnbound(operation);
}

/**
 * Only corroborate a locally matched caller. A missing daemon provides no extra evidence, and
 * neither does one that names a session which has ended, belongs to another project, or shares
 * this conversation (a named worker beside its lead).
 */
async function checkSessionJoin(
  sessionId: string,
  provider: TerminalKey | undefined,
  root: string,
): Promise<void> {
  if (!provider || process.env['CLEO_AGENTMBX_DISABLE'] === '1') return;
  const cli = TERMINAL_KEY_SOURCES.find((s) => s.envVar === provider.source)?.mailboxCli;
  const conversation = process.env[provider.source];
  if (!cli || !conversation || provider.key !== `env:${provider.source}=${conversation}`) return;
  const { createMbxRpcClient, joinMbxSession } = await import('../orchestrate/agentmbx-rpc.js');
  const rpc = createMbxRpcClient();
  try {
    let reported: string | undefined;
    const joined = await joinMbxSession(rpc, cli, conversation, sessionId, (id) => {
      reported = id;
    });
    if (joined) return;
    const other = reported ? await getSession(reported, root) : null;
    if (reported && other?.status !== 'active') return;
    if (other && (await boundConversations(other.id, root)).includes(provider.key)) return;
    refuseUnbound(
      'use the session',
      `Cannot act in session ${sessionId}: AgentMBX has this conversation joined to ${other ? `session ${other.id}, which is still active` : 'another conversation'}.`,
      `${other && (await callerMayTake(other, root)) ? `To act as ${other.id}, run '${forgetInheritedSession()}cleo session resume ${other.id}'. ` : ''}To act as ${sessionId} without asking AgentMBX, put 'export CLEO_AGENTMBX_DISABLE=1' before every cleo command in this conversation.`,
    );
  } finally {
    await rpc.close?.();
  }
}

/**
 * Whether the session may move to the caller's conversation (T15876): the
 * agent name does not contradict it, and every harness process it recorded is dead. Unknown
 * liveness counts as live, so no conversation takes a session another one may still run.
 */
async function mayContinueCrashed(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  const agentId = process.env['CLEO_AGENT_ID']?.trim();
  const left = await isLeftBehind(session.id, root, keys);
  if (left && (await matchesAgent(session, root, keys, agentId))) return true;
  if (!left && !(await isFree(session.id, root, keys))) return false;
  // A crashed session with claims is resumed under its own name: the caller may be a worker that
  // inherited its lead's id, and the lead must find its session when it returns. Where no process
  // proves the crash, not even that name is enough.
  const t = schema.tasks;
  const claims = eq(t.claimedBySession, session.id);
  const held = (await getDb(root)).select({ id: t.id }).from(t).where(claims).limit(1).get();
  const own = await ownBesideNamed(session, root, keys);
  if (!own || !held) return own !== null;
  // The seat proves the lead itself, so an old claim of its second session is its own.
  const { leadSeatSession } = await import('../sessions/role-guard.js');
  return own.id === (await leadSeatSession(root));
}

/**
 * {@link mayContinueCrashed} for an explicit resume or end. Where no process proves the crash, a
 * caller without an agent name may be a worker in its lead's conversation: it does not get it.
 */
async function mayResume(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  if (!callerAgent(keys) && !(await isLeftBehind(session.id, root, keys))) return false;
  if (await isQuietUnrecorded(session.id, root, keys)) return true;
  return mayContinueCrashed(session, root, keys);
}

/**
 * How long the caller must still wait before it may resume a session that v2026.12.19 stored
 * without a process, so that nothing can prove its crash (T16097). Zero or less: now.
 *
 * @returns Milliseconds; null when the rule does not apply: a caller without a name or with
 *   another one than the session (one that v2026.12.19 stored without a name has none), a process on
 *   record, the caller's own conversation, or a caller whose own process could not be recorded.
 */
async function quietWaitMs(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<number | null> {
  const agentId = process.env['CLEO_AGENT_ID']?.trim();
  const { provider } = splitTerminalKeys(keys);
  if (session.status !== 'active' || !agentId) return null;
  if (!keys.some((k) => k.key.startsWith('harness:'))) return null;
  const stored = (await listSessionBindingKeys([session.id], root)).get(session.id) ?? [];
  if (stored.length === 0 || stored.some((k) => bindingProcess(k.key))) return null;
  const conversations = stored.flatMap((k) => conversationKey([k]) ?? []);
  // Beside another conversation nothing proves that the caller's own one is the agent's (T16259).
  if (!provider || conversations.every((key) => key === provider.key)) {
    if (stored.some((k) => keys.some((own) => own.key === k.key))) return null;
    if (provider && conversations.length > 0) return null;
  }
  if (!(await matchesAgent(session, root, keys, agentId))) return null;
  const { DEAD_PROCESS_GRACE_MS } = await import('../resources/agent-lease.js');
  return sessionLastSeenMs(session) + DEAD_PROCESS_GRACE_MS - Date.now();
}

/**
 * Whether an explicit resume by the same agent may take a session that has no process on record and
 * was quiet for 5 minutes (`DEAD_PROCESS_GRACE_MS`). The caller's process is recorded with the resume, so
 * an earlier copy that still runs is refused on its next write (T16097).
 *
 * @param sessionId - The session being resumed.
 * @param root - Project root.
 * @param keys - The caller's identity keys.
 * @returns `true` when the resume goes through without proof of a crash.
 * @task T16097
 */
export async function isQuietUnrecorded(
  sessionId: string,
  root: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
): Promise<boolean> {
  const session = await getSession(sessionId, root);
  const wait = session && (await quietWaitMs(session, root, keys));
  return typeof wait === 'number' && wait <= 0;
}

/** Whether no process is on the session's record: its conversation alone holds nothing. */
async function hasNoProcess(id: string, root: string): Promise<boolean> {
  const stored = (await listSessionBindingKeys([id], root)).get(id) ?? [];
  return stored.every((k) => bindingProcess(k.key) === null);
}

/**
 * Left behind, or the caller's second session by {@link ownBesideNamed} with no process on record.
 * Without that proof a conversation nobody can check may still run it.
 */
async function isFree(id: string, root: string, keys: readonly TerminalKey[]): Promise<boolean> {
  if (await isLeftBehind(id, root, keys)) return true;
  if (!(await hasNoProcess(id, root))) return false;
  const session = await getSession(id, root);
  if (!session?.agentIdentifier && !session?.agentHandle) return false;
  return (await ownBesideNamed(session, root, keys)) !== null;
}

/**
 * The caller's own active session, when `CLEO_SESSION_ID` names a second one, as for a lead that
 * also reviews: the one under the name it exports or, when it exports the second one's name or none,
 * one of its conversation. Null without one, and for the lead's seat: a worker which inherited the lead's
 * id must not take a crashed lead's session.
 */
async function ownBesideNamed(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<Session | null> {
  if (resolveSessionIdFromEnv() !== session.id) return null;
  const bound = await lookupTerminalBinding(root, keys, { readOnly: true, skipRestart: true });
  let own = bound && (await matchesAgent(bound.session, root, keys)) ? bound.session : null;
  const named = session.agentIdentifier || session.agentHandle;
  if (!own && named && (await matchesAgent(session, root, keys)))
    own = await otherOfConversation(session.id, root, keys);
  if (own?.status !== 'active') return null;
  const { leadSeatSession } = await import('../sessions/role-guard.js');
  return (await leadSeatSession(root)) === session.id ? null : own;
}

/** Another active session that the caller's conversation started or resumed. */
async function otherOfConversation(
  id: string,
  root: string,
  keys: readonly TerminalKey[],
): Promise<Session | null> {
  const conversation = keys.find((k) => k.kind === 'provider')?.key;
  if (!conversation) return null;
  const t = sessionTerminalBindings;
  const rows = (await getDb(root))
    .select({ key: t.bindingKey, id: t.sessionId })
    .from(t)
    .where(eq(t.boundByProvider, true))
    .all();
  for (const row of rows) {
    if (row.id === id || conversationKey([row]) !== conversation) continue;
    const other = await getSession(row.id, root);
    if (other?.status === 'active') return other;
  }
  return null;
}

/**
 * Bind the caller to the session it resumes. One that crashed in another conversation moves to
 * the caller's: its rows for the dead one go, so that conversation no longer reaches it.
 *
 * Call it in the resume's immediate transaction: of two conversations, only the first finds the
 * session without a live harness.
 *
 * @param sessionId - The session being resumed.
 * @param root - Project root.
 * @param quiet - {@link isQuietUnrecorded}, asked before the resume counted as activity.
 * @returns Bound key kinds, most specific first.
 * @throws CleoError `E_SESSION_UNBOUND` when another conversation may still run it.
 * @task T15876
 */
export async function bindResumedSession(
  sessionId: string,
  root: string,
  quiet = false,
): Promise<TerminalKeyKind[]> {
  const keys = resolveTerminalKeys();
  const { agent, provider, harnessProcess } = splitTerminalKeys(keys);
  const stored = (await listSessionBindingKeys([sessionId], root)).get(sessionId) ?? [];
  const foreign = stored.filter((k) => {
    const conversation = conversationKey([k]);
    return conversation !== undefined && conversation !== provider?.key;
  });
  if (!provider) {
    const bound = await bindCallingTerminalKinds(sessionId, root);
    if (!bound.includes('harness')) await recordActingProcess(sessionId, root, keys);
    return bound;
  }
  if (
    foreign.length > 0 &&
    !quiet &&
    !(await isFree(sessionId, root, keys)) &&
    !(await isOneOfItsConversations(sessionId, root, keys))
  )
    refuseUnbound(
      'resume',
      `Cannot resume session ${sessionId}: another conversation just resumed it.`,
      `Continue in that conversation. ${await closeCopy(sessionId, root)}To work separately, ${await startOwnSession()}`,
    );
  if (await isResumeLost(sessionId, root, keys))
    refuseUnbound(
      'resume',
      `Cannot resume session ${sessionId}: ps does not show your own process, so it cannot be recorded and the next command would not find the session. Nothing was written.`,
      `${continueById(sessionId)}, beginning with 'cleo session resume ${sessionId}'.`,
    );
  const db = await getDb(root);
  const t = sessionTerminalBindings;
  const gone = foreign.map((k) => k.key);
  if (gone.length > 0)
    db.delete(t)
      .where(and(eq(t.sessionId, sessionId), inArray(t.bindingKey, gone)))
      .run();
  // The exported name may be that of the caller's other session: its keys never move here.
  const session = await getSession(sessionId, root);
  const bound =
    session && !(await matchesAgent(session, root, keys))
      ? []
      : await bindCallingTerminalKinds(sessionId, root);
  if (bound.length === 0 || (!agent && !bound.includes('provider'))) {
    // Under CLEO_SESSION_ID or in a worktree the shared keys stay put, and may be the lead's:
    // record the conversation and its process beside them, or this session would look crashed
    // while it runs, and the next crash could not be proven.
    const process = harnessProcess && {
      ...harnessProcess,
      key: `${harnessProcess.key.split(/[#|]/)[0]}|${provider.key}`,
    };
    for (const key of [provider, process])
      if (key)
        upsertBinding(db, { ...key, key: `${key.key}|session:${sessionId}` }, sessionId, true);
  }
  return bound;
}

/**
 * How the caller may take an active session: `'end'` when it may also end it from here,
 * `'resume'` when it crashed elsewhere and must be resumed first, `null` when it is not the
 * caller's. Every printed resume or end asks here, so none is refused (T15876).
 *
 * @param session - The session a message is about to name.
 * @param root - Project root.
 * @returns What the caller may do with it.
 * @task T15876
 */
export async function callerMayTake(
  session: Session,
  root: string,
): Promise<'end' | 'resume' | null> {
  const keys = resolveTerminalKeys();
  if (await takesOverConversation(session, root, keys)) return null;
  if (await matchesCaller(session, root, keys, process.env['CLEO_AGENT_ID']?.trim())) return 'end';
  return (await mayResume(session, root, keys)) ? 'resume' : null;
}

/**
 * Why the mailboxes speak against a resume (T16276): another live conversation holds the one of the
 * session's agent, or the conversation that started the session holds any. v2026.12.19 recorded no
 * process for a named agent, so its quiet session can still be in use. An AgentMBX that is there
 * but does not answer proves nothing, so the resume waits for its answer.
 *
 * Undefined for the conversation or program on record, when the mailbox was given up or its holder's
 * process is gone, and with AgentMBX absent or switched off: then the session's own record decides.
 */
async function mailboxObjection(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<{ reason: string; fix: string } | undefined> {
  if (session.status !== 'active' || process.env['CLEO_AGENTMBX_DISABLE'] === '1') return undefined;
  const provider = keys.find((k) => k.kind === 'provider')?.key;
  const own = keys.find((k) => k.key.startsWith('harness:'))?.key;
  const stored = (await listSessionBindingKeys([session.id], root)).get(session.id) ?? [];
  const conversations = await boundConversations(session.id, root);
  if (provider && conversations.includes(provider)) return undefined;
  if (own && stored.some((k) => sameProcess(k.key, own))) return undefined;
  const { leadSeatAgent } = await import('../sessions/role-guard.js');
  const names = [
    session.agentIdentifier,
    session.agentHandle,
    await leadSeatAgent(root, session.id),
  ];
  const only = new Set(conversations).size === 1 ? conversations[0] : undefined;
  const started = (await startingConversation(session, root)) ?? only;
  const { listMailboxHolders } = await import('../orchestrate/agentmbx.js');
  const holders = await listMailboxHolders(root);
  if (!holders.ok)
    return {
      reason: `AgentMBX did not say who holds its mailbox (${holders.warning}), so its agent may still be working. Nothing was written.`,
      fix: "Repeat this command. If it keeps failing, run 'agentmbx doctor'. Reopening the conversation that ran the session needs no answer from AgentMBX.",
    };
  for (const holder of holders.value) {
    const conversation = mailboxConversation(holder);
    if (!names.includes(holder.name) && conversation !== started) continue;
    if (conversation === provider) continue;
    if (holder.pid !== undefined) {
      if (own && bindingProcess(own)?.pid === holder.pid) continue;
      if (probePidLiveness(holder.pid) === 'gone') continue;
    } else if (conversations.includes(conversation) && (await isLeftBehind(session.id, root, keys)))
      continue;
    return {
      reason: `another conversation still holds its mailbox '${holder.name}', so its agent may still be working.`,
      fix: `Continue in that conversation. To move its work here, close that program or release the mailbox there, then repeat this command. To work separately, ${await startOwnSession()}`,
    };
  }
  return undefined;
}

/**
 * Whether the caller may end, by its id, a session of its own agent name that nothing here can check:
 * recorded in another place, silent for a day and without a running lease, as
 * `cleo session gc --max-age 1` asks too (T16749).
 */
async function mayCloseElsewhere(session: Session, root: string): Promise<boolean> {
  const name = session.agentIdentifier || session.agentHandle;
  const caller = process.env['CLEO_AGENT_ID']?.trim();
  if (session.status !== 'active' || !name || !caller || !(await sameAgent(name, caller)))
    return false;
  const away = await silentElsewhere(session, root);
  return away !== null && away.closes <= Date.now();
}

/** Verify an explicitly selected session before a resume or end can change it.
 * @param closeElsewhere - Set by an end that judges the session again when it commits: also allow
 *   one recorded in another place, when {@link mayCloseElsewhere} does (T16749).
 * @returns `true` when only that rule allowed it.
 */
export async function checkSessionSelection(
  session: Session,
  root: string,
  operation: 'resume' | 'end',
  closeElsewhere = false,
): Promise<boolean> {
  const connection = getCurrentConnectionSessionId();
  if (connection) {
    if (connection !== session.id) refuseUnbound(`${operation} the session`);
    return false;
  }
  const keys = resolveTerminalKeys();
  const own =
    (await matchesCaller(session, root, keys, process.env['CLEO_AGENT_ID']?.trim())) ||
    (operation === 'resume' && (await mayResume(session, root, keys)));
  const elsewhere = !own && closeElsewhere && (await mayCloseElsewhere(session, root));
  const matches = own || elsewhere;
  if (!matches || (operation === 'resume' && (await takesOverConversation(session, root, keys)))) {
    // Its own agent would leave the claims or the checkpoint behind (T16259).
    const carries = await wayBack(session, root, keys, process.env['CLEO_AGENT_ID']?.trim());
    const separate =
      carries && (await quietResume(session, root, keys))
        ? ''
        : `${carries ? 'Only if you are another agent' : 'To work separately'}, ${await startOwnSession()}`;
    // Preserve the duplicate-holder diagnostic for an explicitly requested resume.
    if (operation === 'end')
      refuseUnbound(
        `end session ${session.id}`,
        `Cannot end session ${session.id}: it belongs to another agent or conversation.`,
        (await callerMayTake(session, root)) === 'resume'
          ? `Its conversation is gone. If it is yours, run 'cleo session resume ${session.id} && cleo session end'.`
          : `${await elsewhereAdvice(session, root)}Continue in the conversation that runs ${session.id}. ${await closeCopy(session.id, root)}${separate}`,
      );
    let reason = `Cannot resume session ${session.id}: it belongs to another agent, or to a conversation that may still be running.`;
    const { assertSessionHolder } = await import('../sessions/role-guard.js');
    try {
      await assertSessionHolder(root, session.id);
    } catch (err) {
      if (!(err instanceof CleoError) || err.code !== ExitCode.SESSION_AMBIGUOUS) throw err;
      reason = err.message;
    }
    const later =
      ((await quietWaitMs(session, root, keys)) ?? 0) > 0
        ? await quietResume(session, root, keys)
        : '';
    // Never advise the resume that was just refused.
    refuseUnbound(
      operation,
      reason,
      `${later}Continue in the conversation that runs ${session.id}${splitTerminalKeys(keys).provider ? '' : `, or set CLEO_SESSION_ID=${session.id} in a script of that session`}. ${await closeCopy(session.id, root)}${separate}`,
    );
  }
  const objection = operation === 'resume' && (await mailboxObjection(session, root, keys));
  if (objection)
    refuseUnbound(
      operation,
      `Cannot resume session ${session.id}: ${objection.reason}`,
      objection.fix,
    );
  // The caller's conversation is not the one of a session it closes for another place.
  if (!elsewhere) await checkSessionJoin(session.id, splitTerminalKeys(keys).provider, root);
  return elsewhere;
}

/** A name may outlive a provider id. Never choose among namesakes by recency. */
async function resolveRestartBinding(
  root: string,
  keys: readonly TerminalKey[],
  readOnly = false,
): Promise<TerminalBinding | null> {
  const { agent, provider, worktree, harnessProcess, pane } = splitTerminalKeys(keys);
  const key = agent ?? provider ?? (pane?.kind === 'harness' ? pane : undefined);
  if (!key || keys.some((k) => k.kind === 'ambiguous')) return null;
  if (readOnly && provider && !agent) return null;
  const db = await getDb(root);
  const t = schema.sessions;
  // Don't load the seat observer or probe AgentMBX when there is nothing to recover.
  if (!db.select({ id: t.id }).from(t).where(eq(t.status, 'active')).limit(1).get()) return null;
  const { harnessSignature, restartIdentity } = await import('../sessions/orphan-recovery.js');
  const identity = await restartIdentity(root, keys);
  if (!identity) return null;
  const matches = () =>
    db
      .select({ id: t.id })
      .from(t)
      .where(
        and(
          eq(t.status, 'active'),
          or(
            eq(t.agentHandle, identity.name),
            and(isNull(t.agentHandle), eq(t.agentIdentifier, identity.name)),
            identity.source === 'seat' && identity.seatId
              ? and(eq(t.id, identity.seatId), isNull(t.agentHandle), isNull(t.agentIdentifier))
              : undefined,
          ),
        ),
      )
      .orderBy(t.id)
      .all()
      .map((row) => row.id);
  const candidates = matches();
  const [id] = candidates;
  if (!id) return null;
  // After `/clear` the exported name, in the process the session recorded, still proves the caller:
  // a new conversation id alone would not, so without the name it is only offered (T15876).
  if (agent && candidates.length === 1) {
    const left = await getSession(id, root);
    const rows = (await listSessionBindingKeys([id], root)).get(id) ?? [];
    if (left && rows.some((k) => movedOn(k.key, keys)) && (await isLeftBehind(id, root, keys))) {
      if (!readOnly) {
        await checkSessionJoin(id, provider, root);
        await bindResumedSession(id, root);
      }
      return { session: left, adopted: false, bindingSource: 'agent' };
    }
  }
  // An unbound child in a still-owned provider is not a restarted lead.
  if (provider && (await findHarnessOwner(root, undefined, undefined, keys))) return null;
  const refuse = (
    reason: string,
    fix = `To work separately, ${ownSessionCommands(freshAgentName())}`,
  ): never => {
    // @sync-invariant none:input-shape ambiguous identity is refused before creating or retiring a session
    throw new CleoError(
      ExitCode.SESSION_AMBIGUOUS,
      `Cannot recover ${identity.source} ${identity.name}: ${reason} (${candidates.join(', ')})`,
      {
        details: { field: 'sessionId', candidates, bindingSource: identity.source },
        fix,
      },
    );
  };
  if (candidates.length !== 1) {
    const back: string[] = [];
    for (const candidate of candidates) {
      const other = await getSession(candidate, root);
      if (other && (await callerMayTake(other, root)))
        back.push(`To continue as ${candidate}, run 'cleo session resume ${candidate}'.`);
    }
    return refuse(
      'multiple active sessions match',
      `${back.map((line) => `${line} `).join('')}To work separately, ${await startOwnSession()}`,
    );
  }
  const session = await getSession(id, root);
  if (!session || session.status !== 'active') return refuse('session changed during recovery');
  if (isChildSession(session) || isImplicitSession(session)) return null;
  const bindings = (await listSessionBindingKeys([id], root)).get(id) ?? [];
  if (sessionLastSeenMs(session) <= Date.now() - unownedThresholdMs()) return null;
  const recorded = harnessSignature(bindings);
  if (recorded.worktree !== (worktree?.key ?? null)) return null;
  if (identity.source === 'agent' && recorded.harness !== identity.harness) return null;
  if (!(await isSessionProvenGone(id, root))) {
    const back = wayBackInProcess(await besideInProcess(root, keys));
    return refuse(
      'previous harness may still be live',
      `${back}${await closeCopy(id, root)}To work separately, ${await startOwnSession()}`,
    );
  }
  if (recorded.conversation && !provider) return null;
  if (!(await matchesCaller(session, root, keys))) return null;
  if (!readOnly) {
    await checkSessionJoin(session.id, provider, root);
    // Bind only the caller's own key and process. Shared provider, pane and tab keys stay put.
    const processKey = harnessProcess ?? (key.kind === 'harness' ? key : undefined);
    const previous = await readBinding(db, key);
    if (previous && (await getSession(previous.sessionId, root))?.status === 'active')
      return refuse('terminal already in use');
    const bind = () => {
      // Another profile can race us with a different key for the same session.
      const current = matches();
      const changed = db
        .select({ key: sessionTerminalBindings.bindingKey })
        .from(sessionTerminalBindings)
        .where(eq(sessionTerminalBindings.sessionId, id))
        .all()
        .some((row) => !bindings.some((binding) => binding.key === row.key));
      if (current.length !== 1 || current[0] !== id || changed)
        return refuse('session changed during recovery');
      if (!casBinding(db, key, id, previous?.sessionId ?? null, true))
        return refuse('terminal binding changed');
      if (processKey && processKey !== key && !casBinding(db, processKey, id, null, true))
        return refuse('process binding changed');
    };
    if (getNativeTasksDb(root)?.isTransaction) bind();
    else db.transaction(bind, { behavior: 'immediate' });
    const dead = bindings.filter((k) => bindingProcess(k.key)).map((k) => k.key);
    await recordCrashResume(root, id, { verdict: 'resume', dead }, processKey, identity.source);
  }
  return { session, adopted: false, bindingSource: identity.source };
}

/**
 * Resolve the session bound to the calling terminal, with ownership (T12499 · T12500).
 *
 * 0. **Agent key** (`CLEO_AGENT_ID`) → only its own binding (T14269). Else the
 *    **worktree key** (T14869), when bound to an active session → that session:
 *    the caller's linked worktree, never shared with a teammate.
 * 1. **Provider key bound** → that session (the agent's own; `adopted` when
 *    the row itself was written by an adoption, `bound_by_provider = 0`).
 * 2. Else the **pane** key, when present. A pane never falls through to its
 *    tab: a sibling pane sharing the tab id resolves nothing.
 * 3. Else the **tab** key (or the harness-ancestor fallback).
 *
 * Steps 2-3 are unconditional for a caller WITHOUT a provider key (a human
 * shell: it may end a session an agent started in its tab). For a caller WITH
 * a provider key, a coarse binding is adopted only when it was written without
 * a provider key (a human-started session, `bound_by_provider = 0`) AND no
 * other provider key owns an explicit binding to that session. On adoption the
 * provider key is bound too (`bound_by_provider = 0`: adopted, not owned) so
 * later calls resolve directly.
 *
 * Only `active` sessions are returned; a binding to an ended session is ignored.
 *
 * @param cwd - Working directory for DB resolution.
 * @param keys - Identity keys, most specific first (defaults to the live terminal's).
 * @returns The bound active session and its ownership, or `null`.
 * @task T12499
 * @task T12500
 */
export async function resolveTerminalBinding(
  cwd?: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
  options: SessionResolveOptions = {},
): Promise<TerminalBinding | null> {
  const resolve = async (): Promise<TerminalBinding | null> => {
    const current = await lookupTerminalBinding(cwd, keys, options);
    if (current || options.skipRestart) return current;
    try {
      return await resolveRestartBinding(cwd ?? getProjectRoot(), keys, options.readOnly);
    } catch (err) {
      // A read is answered without a session: only a write or a start is refused (T15876).
      if (options.writeOperation || !(err instanceof CleoError)) throw err;
      if (err.code !== ExitCode.SESSION_AMBIGUOUS) throw err;
      const { pushWarning } = await import('../output.js');
      // @sync-invariant none:local-only a read only reports that the caller has no session
      pushWarning({ code: 'W_SESSION_DISPUTED', message: `${err.message}. ${err.fix ?? ''}` });
      return null;
    }
  };
  if (options.readOnly) return resolve();
  // It may bind, and a caller that writes must not act on another's uncommitted session.
  return inSessionTurn(
    captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore()),
    resolve,
  );
}

/**
 * The session of the caller's conversation when v2026.12.19 started it without a name and its lead
 * checkpoint has the name the caller exports: it is that lead, and gets no second session (T16259).
 */
async function unnamedLeadSession(
  root: string,
  keys: readonly TerminalKey[],
): Promise<Session | null> {
  const { provider } = splitTerminalKeys(keys);
  const agent = callerAgent(keys);
  const row = provider && agent ? await readBinding(await getDb(root), provider) : null;
  const session = row?.boundByProvider ? await getSession(row.sessionId, root) : null;
  if (!agent || session?.status !== 'active') return null;
  if (session.agentIdentifier || session.agentHandle) return null;
  const { leadSeatAgent } = await import('../sessions/role-guard.js');
  const name = await leadSeatAgent(root, session.id);
  if (!name || !(await sameAgent(name, agent))) return null;
  return (await matchesCaller(session, root, keys)) ? session : null;
}

/**
 * Whether v2026.12.19 started this session, without a name, in the caller's conversation: later
 * releases mark that row. The exported id then means this session under any name (T16259).
 */
async function startedHereUnnamed(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  const { provider } = splitTerminalKeys(keys);
  if (!provider || session.agentIdentifier || session.agentHandle) return false;
  const row = await readBinding(await getDb(root), provider);
  return (
    row?.sessionId === session.id &&
    row.keySource === provider.source &&
    (await startingConversation(session, root)) === provider.key
  );
}

async function lookupTerminalBinding(
  cwd: string | undefined,
  keys: readonly TerminalKey[],
  options: SessionResolveOptions,
): Promise<TerminalBinding | null> {
  const readOnly = options.readOnly === true;
  const { agent, worktree, provider, pane, tab, harnessProcess } = splitTerminalKeys(keys);
  if (!agent && !worktree && !provider && !pane && !tab) return null;
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const activeSession = async (id: string, direct = false): Promise<Session | null> => {
      const session = await getSession(id, scope.worktreeRoot);
      if (
        !session ||
        session.status !== 'active' ||
        (!direct && sessionLastSeenMs(session) <= Date.now() - unownedThresholdMs())
      )
        return null;
      return (await matchesCaller(session, scope.worktreeRoot, keys)) ? session : null;
    };
    try {
      /**
       * T14741: a harness resumed under the same provider id (`claude
       * --resume`) runs as a new process; record it beside the old one so the
       * session stays judged live. Only on an owned binding, never an adopted one, and never
       * beside another live process: this one is a copy, about to be refused (T15997).
       */
      const recordHarness = async (sessionId: string): Promise<void> => {
        if (!harnessProcess || readOnly) return;
        try {
          const own = await readBinding(db, harnessProcess);
          const holds = () => {
            const holder = firstProcess(db, sessionId, keys);
            return holder && !sameProcess(holder, harnessProcess.key) ? holder : null;
          };
          // A row of an earlier release names no place yet (T16749).
          const placed = own?.keySource !== PROCESS_SOURCE || processPlace() === null;
          if (own?.sessionId === sessionId && placed && !holds()) return;
          const record = () => {
            const holder = holds();
            if (!holder || !isBindingProcessLive(holder))
              upsertBinding(db, harnessProcess, sessionId, true);
          };
          // Of two copies restarted at once only the first may find no live process.
          if (getNativeTasksDb(scope.worktreeRoot)?.isTransaction) record();
          else db.transaction(record, { behavior: 'immediate' });
        } catch {
          // Best-effort: resolution already succeeded.
        }
      };
      if (agent) {
        // T14269: an agent resolves only its own binding. It never falls
        // through to the shared harness session (the bug: teammates acting in,
        // and releasing claims of, one session).
        const own = await readBinding(db, agent);
        const session = own ? await activeSession(own.sessionId, true) : null;
        if (session) await recordHarness(session.id);
        if (session) return { session, adopted: false, bindingSource: 'agent' };
        if (own && (await getSession(own.sessionId, scope.worktreeRoot))?.status === 'active')
          return null;
        const lead = await unnamedLeadSession(scope.worktreeRoot, keys);
        if (!lead) return null;
        await recordHarness(lead.id);
        return { session: lead, adopted: false, bindingSource: 'conversation' };
      }
      if (worktree) {
        // T14869: the session started, resumed or spawned in this worktree.
        // Unbound or ended, resolution continues with the shared keys.
        const row = await readBinding(db, worktree);
        // A matching conversation keeps its own worktree ahead of a shared lead binding.
        const session = row
          ? await activeSession(row.sessionId, !!provider && row.boundByProvider)
          : null;
        // T14996: a session proven gone (every process it recorded is dead)
        // no longer names this worktree's caller; resolution continues, so a
        // new harness recovers the crash instead of silently acting in it.
        // The caller's own harness record short-circuits the probe.
        const recorded =
          session !== null && harnessProcess ? await readBinding(db, harnessProcess) : undefined;
        const own = session !== null && recorded?.sessionId === session.id;
        if (own && recorded?.keySource === PROCESS_SOURCE) await recordHarness(session.id);
        if (session && (own || !(await isSessionProvenGone(session.id, scope.worktreeRoot)))) {
          const shared = provider && (await readBinding(db, provider));
          if (provider && shared?.keySource === `${CONVERSATION_AFTER_CRASH}:${session.id}`)
            await checkConversation(
              db,
              provider,
              session,
              scope.worktreeRoot,
              shared.keySource,
              options,
              worktree,
            );
          return { session, adopted: false, bindingSource: 'worktree' };
        }
      }
      if (provider) {
        const own = await readBinding(db, provider);
        if (own) {
          const session = await activeSession(own.sessionId, own.boundByProvider);
          if (session && own.boundByProvider) {
            // T14996: a provider id whose recorded harness is proven dead is
            // revived only by a resume of that conversation (same harness kind,
            // same worktree), and only through recovery: a receipt and a
            // once-only notice. A reused id from anywhere else never matches.
            const resume = await crashResumeOf(
              scope.worktreeRoot,
              db,
              session.id,
              provider,
              harnessProcess,
              worktree,
            );
            if (resume.verdict === 'mismatch') return null;
            await checkConversation(
              db,
              provider,
              session,
              scope.worktreeRoot,
              own.keySource,
              options,
              worktree,
            );
            if (resume.verdict === 'resume' && !readOnly) {
              await checkSessionJoin(session.id, provider, scope.worktreeRoot);
              await recordCrashResume(scope.worktreeRoot, session.id, resume, harnessProcess);
            }
            await recordHarness(session.id);
          }
          if (session)
            return { session, adopted: !own.boundByProvider, bindingSource: 'conversation' };
        }
      }
      const coarse = pane ?? tab;
      if (!coarse) return null;
      const row = await readBinding(db, coarse);
      if (!row) return null;
      if (provider && row.boundByProvider) return null;
      // A human's own tab or pane remains usable, including by its adopters.
      const session = await activeSession(row.sessionId, !row.boundByProvider);
      if (!session) return null;
      if (provider && !readOnly) {
        try {
          upsertBinding(db, provider, session.id, false);
        } catch {
          // Adoption is an optimisation; resolution already succeeded.
        }
      }
      return {
        session,
        adopted: provider !== undefined,
        bindingSource:
          coarse.kind === 'multiplexer'
            ? 'pane'
            : coarse.kind === 'harness'
              ? 'harness'
              : 'terminal',
      };
    } catch (err) {
      if (err instanceof CleoError) throw err;
      // A store opened before the T12499/T12500 migrations lacks the table or
      // column: the binding tier is advisory, so resolution continues.
      return null;
    }
  });
}

/** Names of the agents holding live sessions under `provider`'s agent keys, sorted. */
async function liveAgentNames(
  db: Awaited<ReturnType<typeof getDb>>,
  provider: TerminalKey,
  cwd: string,
): Promise<string[]> {
  const prefix = `${provider.key}|agent:`;
  const rows = await db
    .select({
      key: sessionTerminalBindings.bindingKey,
      sessionId: sessionTerminalBindings.sessionId,
    })
    .from(sessionTerminalBindings)
    .where(eq(sessionTerminalBindings.keyKind, 'agent'))
    .all();
  const live: string[] = [];
  for (const row of rows) {
    if (!row.key.startsWith(prefix)) continue;
    if ((await getSession(row.sessionId, cwd))?.status === 'active') {
      live.push(row.key.slice(prefix.length));
    }
  }
  return live.sort();
}

/**
 * Whether a session is some other session's child: a spawn recorded it, or it names a
 * parent, as `cleo session start` records for a session inside another's harness session.
 * A session that names itself could not look up its parent, so it counts as a child too.
 *
 * @param session - The session row.
 * @returns `true` for a spawned session or one with a parent.
 * @task T15649
 */
export function isChildSession(
  session: Pick<Session, 'spawnedBySessionId' | 'parentSessionId'>,
): boolean {
  return !!(session.spawnedBySessionId || session.parentSessionId);
}

/**
 * Note that marks a session CLEO started implicitly (T14996), so an explicit
 * `cleo session start` in the same terminal supersedes it instead of being
 * refused.
 */
export const IMPLICIT_SESSION_NOTE = '[implicit-start]';

/**
 * True when CLEO started `session` implicitly for an unbound mutation. Any process in the
 * harness may have caused it, so it never takes the lead seat or starts a goal (T15649).
 *
 * @param session - The session row.
 * @returns Whether it carries {@link IMPLICIT_SESSION_NOTE}.
 * @task T14996
 */
export function isImplicitSession(session: Pick<Session, 'notes'>): boolean {
  return session.notes?.includes(IMPLICIT_SESSION_NOTE) ?? false;
}

/**
 * The exact commands that let the lead hold the seat again (T15649).
 *
 * @param options - `other`: the live session in the way; `restart`: this session cannot lead,
 *   so a new one must start under the lead's name; `lead`: that name, when known.
 * @returns The recovery, for a refusal.
 * @task T15649
 */
export function leadSessionFix(options: {
  other?: Pick<Session, 'id' | 'notes' | 'agentHandle' | 'agentIdentifier'> | null;
  restart: boolean;
  lead?: string;
}): string {
  const { other, restart, lead } = options;
  // Without the name there is no command to paste: a placeholder would become an agent's name.
  const start = `'cleo session end', then ${lead ? `'cleo session start --agent ${lead}'` : "start a session under the lead's agent name, which 'cleo session board --lead' shows"}`;
  if (!other) return `If this is the lead, run ${start}.`;
  const end = `'cleo session end --session ${other.id}'${restart ? `, then ${start}` : ''}`;
  // Another agent name of the caller's would have the resume and the end below refused.
  const caller = process.env['CLEO_AGENT_ID']?.trim();
  const name = other.agentIdentifier || other.agentHandle;
  const forget = caller && name && caller !== name ? "First run 'unset CLEO_AGENT_ID'. " : '';
  // An implicit session cannot lead either, so there is nothing to continue in.
  return isImplicitSession(other)
    ? `${forget}If this is the lead, run ${end}.`
    : `${forget}If this is the lead, run 'cleo session resume ${other.id}' to continue in that session, or lead from a new one: run ${end}.`;
}

/** Sessions that were silent when a session of the same name started, by when they were last seen. */
export type SilentHolders = ReadonlyMap<string, number>;

/** Whether a session is one of `silent` and has shown no sign of life since. */
export function isStillSilent(
  silent: SilentHolders,
  session: Pick<Session, 'id' | 'startedAt' | 'lastActivity'>,
): boolean {
  return silent.get(session.id) === sessionLastSeenMs(session);
}

/** Where the silent holders of a session stand. */
const silentHoldersKey = (sessionId: string): string => `silent_holders:${sessionId}`;

/**
 * Record, for a session that starts, the silent ones of its name (T16742). They stay as they are;
 * until one works again it holds neither the name nor the conversation against this session.
 *
 * @param sessionId - The session that starts.
 * @param silent - The silent ones.
 * @param cwd - Working directory for DB resolution.
 * @task T16742
 */
export async function recordSilentHolders(
  sessionId: string,
  silent: SilentHolders,
  cwd: string,
): Promise<void> {
  if (silent.size === 0) return;
  const { getTaskAccessor } = await import('./data-accessor.js');
  await (await getTaskAccessor(cwd)).setMetaValue(
    silentHoldersKey(sessionId),
    Object.fromEntries(silent),
  );
}

/**
 * The silent sessions a session named when it started (T16742).
 *
 * @param sessionId - The session.
 * @param cwd - Working directory for DB resolution.
 * @returns When each was last seen then, by its id. Judge one with {@link isStillSilent}.
 * @task T16742
 */
export async function readSilentHolders(sessionId: string, cwd: string): Promise<SilentHolders> {
  const { getTaskAccessor } = await import('./data-accessor.js');
  const stored = await (await getTaskAccessor(cwd)).getMetaValue<Record<string, number>>(
    silentHoldersKey(sessionId),
  );
  return new Map(Object.entries(stored ?? {}));
}

/** The name a session works under. */
const agentNameOf = (session: Pick<Session, 'agentHandle' | 'agentIdentifier'>): string | null =>
  session.agentHandle || session.agentIdentifier || null;

/**
 * When the harness program the caller runs in started, epoch ms, or `null` when unknown. A shell,
 * `sshd` or a script says nothing: it starts anew while the harness goes on.
 */
function harnessStartMs(keys: readonly TerminalKey[]): number | null {
  const own = keys.find(
    (k) => k.kind === 'harness' && KNOWN_HARNESSES.has(harnessProgram(k.key) ?? ''),
  );
  const startedAt = own && bindingProcess(own.key)?.startedAt;
  return (startedAt && Date.parse(`${startedAt} UTC`)) || null;
}

/** Whether AgentMBX proves the agent to be the project's lead, asked once at most. */
function leadProof(root: string, name: string, known?: boolean): () => Promise<boolean> {
  let answer = known === undefined ? undefined : Promise.resolve(known);
  return () => {
    answer ??= import('../sessions/resume-lead.js').then((m) => m.isVerifiedLead(root, name));
    return answer;
  };
}

/**
 * Whether a session ran in an earlier program than the caller's (T16745). A program runs one
 * conversation, so when it is opened again, what ran in it before is over. An active session must be
 * of this conversation, silent since the caller's harness program started, and without a live
 * process. An ended one must have ended before. One conversation open in two programs at once is not
 * told apart when the first recorded no process.
 */
async function ranInEarlierProgram(
  session: Session,
  root: string,
  keys: readonly TerminalKey[],
): Promise<boolean> {
  const startMs = harnessStartMs(keys);
  const provider = keys.find((k) => k.kind === 'provider')?.key;
  if (!provider || startMs === null || sessionLastSeenMs(session) >= startMs) return false;
  if (session.status !== 'active') return Date.parse(session.endedAt ?? '') < startMs;
  const stored = (await listSessionBindingKeys([session.id], root)).get(session.id) ?? [];
  if (!stored.some((k) => conversationKey([k]) === provider)) return false;
  return (await sessionsHeldByBindings([session.id], root)).get(session.id) !== 'live-harness';
}

/**
 * Whether a session of the caller's conversation is over for this caller. A lead that has not run a
 * command yet looks the same to its helper, so it counts only for its own agent: one of the same
 * name, or the one AgentMBX proves to be the lead.
 */
async function isFromEarlierProgram(
  session: Session,
  name: string | null,
  root: string,
  keys: readonly TerminalKey[],
  isLead: () => Promise<boolean>,
): Promise<boolean> {
  if (!name || !(await ranInEarlierProgram(session, root, keys))) return false;
  return agentNameOf(session) === name || isLead();
}

/** The sessions above one, nearest first. One that names itself has an unknown parent. */
async function ancestorsOf(session: Session, root: string): Promise<(Session | null)[]> {
  const above: (Session | null)[] = [];
  const seen = new Set<string>();
  for (let at: Session | null = session; at?.parentSessionId && !seen.has(at.id); ) {
    seen.add(at.id);
    at = at.parentSessionId === at.id ? null : await getSession(at.parentSessionId, root);
    above.push(at);
  }
  return above;
}

/**
 * Whether a recorded spawn stands anywhere above a session: a worker's successor stays a worker
 * (T15825).
 *
 * @param root - Project root.
 * @param session - The session.
 * @returns `true` when one of its ancestors was spawned.
 */
export async function hasSpawnedAncestor(root: string, session: Session): Promise<boolean> {
  return (await ancestorsOf(session, root)).some((one) => !!one?.spawnedBySessionId);
}

/** Whether nobody but the agent itself, under the same name, stands above a session. */
async function isRootSession(session: Session, root: string): Promise<boolean> {
  const above = await ancestorsOf(session, root);
  return [session, ...above].every(
    (one) => one !== null && !one.spawnedBySessionId && agentNameOf(one) === agentNameOf(session),
  );
}

/**
 * The sessions of the caller's conversation that an earlier program ran, see T16745.
 *
 * @param name - The name the caller starts under.
 * @param root - Project root.
 * @param keys - The caller's identity keys (defaults to the live terminal's).
 * @returns When each was last seen, by its id.
 * @task T16745
 */
export async function earlierProgramSessions(
  name: string,
  root: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  const provider = keys.find((k) => k.kind === 'provider')?.key;
  if (!provider || harnessStartMs(keys) === null) return found;
  const isLead = leadProof(root, name);
  const t = sessionTerminalBindings;
  const rows = (await getDb(root))
    .select({ id: t.sessionId })
    .from(t)
    .where(sql`instr(${t.bindingKey}, ${provider}) > 0`)
    .all();
  for (const id of new Set(rows.map((row) => row.id))) {
    const session = await getSession(id, root);
    if (
      session?.status === 'active' &&
      (await isFromEarlierProgram(session, name, root, keys, isLead))
    )
      found.set(id, sessionLastSeenMs(session));
  }
  return found;
}

/**
 * Whether a session with a parent stands on its own again (T16745). Never by time alone: its parent
 * must be an earlier session of the same agent that was a root and is over, or AgentMBX must prove
 * the agent to be the lead of the project while its parent ended or is silent.
 *
 * @param session - The caller's session.
 * @param root - Project root.
 * @param keys - The caller's identity keys (defaults to the live terminal's).
 * @param isLead - Whether the caller is known to be the verified lead; asked when absent.
 * @returns `false` without a parent or a name, and for a spawned session or a successor of one.
 * @task T16745
 */
export async function isParentOver(
  session: Session,
  root: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
  isLead?: boolean,
): Promise<boolean> {
  const name = agentNameOf(session);
  if (!name || !session.parentSessionId || session.spawnedBySessionId) return false;
  if (await hasSpawnedAncestor(root, session)) return false;
  const [parent] = await ancestorsOf(session, root);
  if (!parent) return false;
  if ((await isRootSession(session, root)) && (await ranInEarlierProgram(parent, root, keys)))
    return true;
  // The proof belongs to the conversation, so a helper that takes the lead's name has it too. It
  // counts only once the parent ended or gave no sign of life in this program.
  const startMs = harnessStartMs(keys);
  const isSilent = startMs !== null && sessionLastSeenMs(parent) < startMs;
  return (parent.status !== 'active' || isSilent) && leadProof(root, name, isLead)();
}

/** What a new session inherits from the one it follows (T16745). */
export interface SessionOrigin {
  /** The session above it, or `null` when it is on record but cannot be read. */
  readonly parentId: string | null;
  /** A recorded spawn stands above it: it stays a worker, whatever else is proven. */
  readonly spawned: boolean;
}

/**
 * The origin of a session that is about to start (T16745): that of a spawned session which owns
 * this conversation, under any name, else that of the newest session of the same name, ended or
 * not.
 *
 * A spawned origin always wins, at a new start as at a resume ({@link isParentOver}). The spawned
 * session itself becomes the parent, so no number of starts removes the mark. A mere parent is
 * inherited too, also when it has ended; only there AgentMBX's proof of the project's lead makes a
 * root. That proof asks another program, so call this before a write transaction.
 *
 * @param root - Project root.
 * @param name - The name the session starts under.
 * @param keys - The caller's identity keys (defaults to the live terminal's).
 * @returns The origin, or `null` for a root.
 * @task T16745
 */
export async function sessionOrigin(
  root: string,
  name: string | null,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
): Promise<SessionOrigin | null> {
  const db = await getDb(root);
  const t = schema.sessions;
  const isSpawned = async (one: Session): Promise<boolean> =>
    !!one.spawnedBySessionId || (await hasSpawnedAncestor(root, one));
  // A helper has a key of its own in the conversation of its lead. The bare one is the owner's.
  const provider = keys.find((k) => k.kind === 'provider');
  const bound = provider && (await readBinding(db, provider));
  const owner = bound ? await getSession(bound.sessionId, root) : null;
  if (owner && (await isSpawned(owner))) return { parentId: owner.id, spawned: true };
  if (!name) return null;
  const [same] = db
    .select({ id: t.id })
    .from(t)
    .where(or(eq(t.agentHandle, name), eq(t.agentIdentifier, name)))
    .orderBy(desc(t.startedAt), desc(t.id))
    .limit(1)
    .all();
  const old = same ? await getSession(same.id, root) : null;
  if (!old) return null;
  if (await isSpawned(old)) return { parentId: old.id, spawned: true };
  if (await isRootSession(old, root)) return null;
  // Inside a write transaction nobody is asked: in doubt it stays a helper.
  if (!getNativeTasksDb(root)?.isTransaction && (await leadProof(root, name)())) return null;
  const above = old.parentSessionId;
  const isKnown = above && above !== old.id && (await getSession(above, root));
  return { parentId: isKnown ? above : null, spawned: false };
}

/** A live session that shares the caller's harness session, from {@link findHarnessOwner}. */
export interface HarnessOwner {
  /** The other session. */
  readonly session: Session;
  /** The harness only adopted it, such as a human's: it is no parent, but it leaves doubt. */
  readonly adopted: boolean;
}

/**
 * The live session that owns the calling harness session (T15649): the oldest one bound to
 * the same provider id that is nobody's child and not proven gone. One the harness itself
 * started comes before one it only adopted. An Agent-tool worker inherits that id, so a
 * session it starts belongs under this one.
 *
 * @param cwd - Working directory for DB resolution.
 * @param own - The caller's existing session: only an older one can own its harness. A child
 *   whose parent ended yields to any session that is not a child, and to an older such child.
 * @param leadName - With `own`: an ended parent's child counts only under this name.
 * @param keys - The caller's identity keys (defaults to the live terminal's).
 * @param silent - Sessions that own nothing while they are silent. With `own`: those it recorded.
 * @returns The owner, or `null` when no other live session shares the provider id.
 * @throws When the bindings cannot be read: an unknown owner is not the same as none.
 * @task T15649
 */
export async function findHarnessOwner(
  cwd?: string,
  own?: Session,
  leadName?: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
  silent?: SilentHolders,
): Promise<HarnessOwner | null> {
  const provider = splitTerminalKeys(keys).provider?.key;
  if (!provider) return null;
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const rows = await db
      .select({
        key: sessionTerminalBindings.bindingKey,
        sessionId: sessionTerminalBindings.sessionId,
        owned: sessionTerminalBindings.boundByProvider,
      })
      .from(sessionTerminalBindings)
      .where(sql`instr(${sessionTerminalBindings.bindingKey}, ${provider}) > 0`)
      .all();
    // The id may be the whole key or one `|` part of an agent, harness or session key.
    const shared = rows.filter((r) => `|${r.key}|`.includes(`|${provider}|`));
    let owner: HarnessOwner | null = null;
    const ownName = (own && agentNameOf(own)) || '';
    const isLead = leadProof(scope.worktreeRoot, ownName, ownName === leadName || undefined);
    const others = [...new Set(shared.map((r) => r.sessionId))].filter((id) => id !== own?.id);
    const quiet =
      silent ??
      (own && others.length > 0 ? await readSilentHolders(own.id, scope.worktreeRoot) : new Map());
    for (const id of others) {
      const session = await getSession(id, scope.worktreeRoot);
      if (session?.status !== 'active' || isStillSilent(quiet, session)) continue;
      if (isChildSession(session)) {
        const name = session.agentHandle || session.agentIdentifier;
        if (!own?.parentSessionId || !name || name !== leadName) continue;
        if (session.startedAt >= own.startedAt) continue;
        if (session.spawnedBySessionId || (await hasLiveParent(session, scope.worktreeRoot)))
          continue;
      } else if (own && !own.parentSessionId && session.startedAt >= own.startedAt) continue;
      const adopted = !shared.some((r) => r.sessionId === id && r.owned);
      if (
        owner &&
        (owner.adopted === adopted ? session.startedAt >= owner.session.startedAt : adopted)
      )
        continue;
      if (await isSessionProvenGone(id, scope.worktreeRoot)) continue;
      const name = own ? agentNameOf(own) : null;
      if (await isFromEarlierProgram(session, name, scope.worktreeRoot, keys, isLead)) continue;
      owner = { session, adopted };
    }
    return owner;
  });
}

/**
 * What a session about to start records as its parent (T15649): the harness's owner, or its
 * own id when that could not be read, because an unknown owner may be the lead.
 *
 * @param sessionId - The new session.
 * @param cwd - Working directory for DB resolution.
 * @param keys - The caller's identity keys (defaults to the live terminal's).
 * @param silent - Sessions that cannot be the parent while they are silent (T16742).
 * @param origin - What the session inherits, from {@link sessionOrigin}; read here when absent.
 * @returns The parent to store, and the owner found, or `'unknown'`.
 * @task T15649
 */
export async function resolveHarnessParent(
  sessionId: string,
  cwd?: string,
  keys?: readonly TerminalKey[],
  silent?: SilentHolders,
  origin?: SessionOrigin | null,
): Promise<{ parentSessionId: string | null; owner: HarnessOwner | 'unknown' | null }> {
  const owner = await findHarnessOwner(cwd, undefined, undefined, keys, silent).catch(
    () => 'unknown' as const,
  );
  if (owner === 'unknown') return { parentSessionId: sessionId, owner };
  const from =
    origin === undefined ? await sessionOrigin(cwd ?? getProjectRoot(), null, keys) : origin;
  // A spawned origin stands before the live owner of the harness, which may be no worker.
  if (owner && !owner.adopted && !from?.spawned)
    return { parentSessionId: owner.session.id, owner };
  // A parent nobody can read is an unknown one, which the session's own id says.
  return { parentSessionId: from ? (from.parentId ?? sessionId) : null, owner };
}

/**
 * Whether the parent a session names is still live (T15649). One that names itself has an
 * unknown parent, which counts as live for as long as the session does.
 *
 * @param session - The child.
 * @param cwd - Working directory for DB resolution.
 * @returns `false` without a parent, or once it ended or is proven gone.
 * @task T15649
 */
export async function hasLiveParent(
  session: Pick<Session, 'id' | 'parentSessionId'>,
  cwd?: string,
): Promise<boolean> {
  const parent = session.parentSessionId;
  return !!parent && (parent === session.id || !(await isSessionProvenGone(parent, cwd)));
}

/**
 * The agents holding live sessions under a shared provider key (T14996): an
 * unqualified caller of that harness cannot be told apart from them, so CLEO
 * starts no session for it implicitly. Read-only; a store predating the
 * binding table has none.
 *
 * @param provider - The caller's provider key.
 * @param cwd - Working directory for DB resolution.
 * @returns The agent names, sorted.
 * @task T14996
 */
export async function listLiveAgentsUnderProvider(
  provider: TerminalKey,
  cwd?: string,
): Promise<string[]> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    try {
      return await liveAgentNames(await getDb(scope.worktreeRoot), provider, scope.worktreeRoot);
    } catch (err) {
      if (err instanceof Error && isMissingBindingSchema(err)) return [];
      throw err;
    }
  });
}

/**
 * Refuse an unqualified mutation that cannot tell which agent is calling
 * (T14269 · decision D11234): the caller carries the shared provider key with
 * no `CLEO_AGENT_ID`, that key has no live binding of its own, and two or more
 * agents of the harness hold live sessions under it. When the plain key IS
 * bound (the lead started its session there), the caller is the lead and
 * nothing is ambiguous.
 *
 * @param db - Project DB handle.
 * @param provider - The caller's provider key.
 * @param cwd - Project root.
 * @throws CleoError `SESSION_AMBIGUOUS` naming the live agents.
 */
async function assertProviderUnambiguous(
  db: Awaited<ReturnType<typeof getDb>>,
  provider: TerminalKey,
  cwd: string,
): Promise<void> {
  const own = await readBinding(db, provider);
  if (own && (await getSession(own.sessionId, cwd))?.status === 'active') return;
  const live = await liveAgentNames(db, provider, cwd);
  if (live.length < 2) return;
  // @sync-invariant none:input-shape an unqualified caller in a shared harness is refused before anything is written
  throw new CleoError(
    ExitCode.SESSION_AMBIGUOUS,
    `Several agents share this harness session (${live.join(', ')}) and this caller names none, so CLEO cannot tell which one is acting`,
    {
      fix: `Run cleo from your own linked worktree after cleo session start there (the worktree names you); else export CLEO_AGENT_ID=<your agent name> (one of ${live.join(', ')}, or a new name), then retry; or export CLEO_SESSION_ID=<your session id>.`,
      // The missing input is the caller's CLEO_AGENT_ID; `agents` names the live candidates.
      details: { field: 'CLEO_AGENT_ID', expected: 'the calling agent name', agents: live },
    },
  );
}

/**
 * Refuse a caller whose harness cannot be told apart from the ones around it
 * (T15661): provider ids of several nested harnesses are set and nothing proves
 * which one is the caller's, so acting under any of them could end or take an
 * outer agent's session. With no live session there is nothing to take.
 *
 * @param caller - The caller's `ambiguous` key.
 * @param cwd - Project root.
 * @throws CleoError `SESSION_AMBIGUOUS` naming the inherited variables.
 */
export async function refuseAmbiguousHarness(caller: TerminalKey, cwd: string): Promise<void> {
  if (!(await hasActiveSession(cwd))) return;
  // @sync-invariant none:input-shape a caller whose nested harness is unproven is refused before anything is written
  throw new CleoError(
    ExitCode.SESSION_AMBIGUOUS,
    `This caller runs below another agent's harness (it carries ${caller.source}) and CLEO cannot tell which harness is its own, so it will not act in the outer agent's session`,
    {
      fix: "Name yourself: export CLEO_AGENT_ID=<your agent name>, run 'cleo session start --agent <your agent name>', then retry; or export CLEO_SESSION_ID=<your session id>.",
      details: {
        field: 'CLEO_AGENT_ID',
        expected: 'the calling agent name',
        inherited: caller.source,
      },
    },
  );
}

/**
 * Give an agent inside a shared harness session its own CLEO session, once
 * (T14269 · decision D11234), or refuse an unqualified caller that is
 * ambiguous ({@link assertProviderUnambiguous}, {@link refuseAmbiguousHarness}).
 *
 * Mutations and SubagentStart create an agent session once. A subagent
 * inherits its parent's scope, never its claims. An explicit session remains
 * authoritative unless the hook or a shared binding identifies it as the parent.
 *
 * Two processes of the same agent racing: the binding insert keeps the
 * first row, and the loser's unused session is ended.
 *
 * @param cwd - Project root.
 * @param keys - Identity keys, most specific first (defaults to the live terminal's).
 * @param env - Environment naming the caller (defaults to `process.env`).
 * @param parentSessionId - Parent resolved by the harness's SubagentStart hook.
 * @param operation - A guarded write cannot allocate a session over a conflicting live binding.
 * @param reviewer - A named reviewer never acts as the session whose id it inherited.
 * @returns The agent's session id, or `null` when the caller has no agent key or is governed elsewhere.
 * @task T14269
 */
export async function ensureAgentSession(
  cwd?: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  parentSessionId?: string | null,
  operation?: string,
  reviewer = false,
): Promise<string | null> {
  const { worktree, provider } = splitTerminalKeys(keys);
  const agentId = env['CLEO_AGENT_ID']?.trim();
  const agent = ownAgentKey(keys);
  const ambiguous = keys.find((k) => k.kind === 'ambiguous');
  if (!provider && !agent && !ambiguous) return null;
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    if (!existsSync(getDbPath(scope.worktreeRoot))) return null;
    if (getCurrentConnectionSessionId()) return null;
    const envId = resolveSessionIdFromEnv(env);
    const explicit = envId ? await getSession(envId, scope.worktreeRoot) : null;
    const db = await getDb(scope.worktreeRoot);
    if (!agent || !agentId) {
      if (explicit?.status === 'active') return null;
      // T14869: a caller whose worktree names a live session is not ambiguous.
      if (worktree) {
        const row = await readBinding(db, worktree).catch(() => undefined);
        if (row && (await getSession(row.sessionId, scope.worktreeRoot))?.status === 'active') {
          return null;
        }
      }
      if (ambiguous) await refuseAmbiguousHarness(ambiguous, scope.worktreeRoot);
      if (!provider) return null;
      try {
        await assertProviderUnambiguous(db, provider, scope.worktreeRoot);
      } catch (err) {
        // A store predating the binding table cannot be ambiguous; only the
        // refusal itself propagates.
        if (err instanceof CleoError) throw err;
      }
      return null;
    }
    const existing = await readBinding(db, agent);
    const own = existing ? await getSession(existing.sessionId, scope.worktreeRoot) : null;
    if (own?.status === 'active') {
      if (!(await matchesCaller(own, scope.worktreeRoot, keys, agentId))) return null;
      if (explicit && own.parentSessionId !== explicit.id) return null;
      return own.id;
    }
    if (explicit && !parentSessionId && (explicit.agentIdentifier || explicit.agentHandle))
      return null;
    const lead = parentSessionId ? null : await unnamedLeadSession(scope.worktreeRoot, keys);
    if (lead && (!explicit || explicit.id === lead.id)) return lead.id;
    if (
      explicit?.status === 'active' &&
      !parentSessionId &&
      !reviewer &&
      (await startedHereUnnamed(explicit, scope.worktreeRoot, keys))
    )
      return explicit.id;
    const parent = parentSessionId
      ? await getSession(parentSessionId, scope.worktreeRoot).then((s) =>
          s?.status === 'active' ? s : null,
        )
      : ((
          await lookupTerminalBinding(scope.worktreeRoot, parentTerminalKeys(keys), {
            readOnly: true,
          })
        )?.session ?? null);
    if (
      explicit?.status === 'active' &&
      (parent?.id !== explicit.id || (explicit.agentHandle || explicit.agentIdentifier) === agentId)
    )
      return null;
    // Without a harness provider key, require a live parent session so an
    // unbound caller with CLEO_AGENT_ID never auto-mints an unparented session
    // and bypasses E_SESSION_UNBOUND (T15242).
    if (!provider && !parent) return null;
    if (!parent && !explicit) {
      const recovered = await resolveRestartBinding(scope.worktreeRoot, keys);
      if (recovered) return recovered.session.id;
    }
    if (operation) {
      const owner = parent?.agentIdentifier || parent?.agentHandle;
      if (parent && owner && (await sameAgent(owner, agentId))) {
        // The caller names this conversation's own session: it is that agent, or a copy that is
        // refused here, before it leaves a second session of the name behind (T15997).
        const { assertSessionHolder } = await import('../sessions/role-guard.js');
        await assertSessionHolder(scope.worktreeRoot, parent.id);
        if (casBinding(db, agent, parent.id, existing?.sessionId ?? null, true)) return parent.id;
      }
      if (
        (owner && owner !== agentId) ||
        (!parent && (await hasActivePeer(scope.worktreeRoot, keys)))
      )
        await refuseUnboundWrite(operation, scope.worktreeRoot, keys);
    }
    const now = new Date().toISOString();
    const id = generateSessionId();
    await createSession(
      {
        id,
        name: `agent ${agentId}`,
        status: 'active',
        scope: parent?.scope ?? { type: 'global' },
        taskWork: { taskId: null, setAt: null },
        startedAt: now,
        agent: agentId,
        agentHandle: agentId,
        agentIdentifier: agentId,
        lastActivity: now,
        // An ended session may have freed the shared key while the harness's owner lives (T15649).
        parentSessionId:
          parent?.id ??
          (
            await resolveHarnessParent(
              id,
              scope.worktreeRoot,
              keys,
              undefined,
              await sessionOrigin(scope.worktreeRoot, agentId, keys),
            )
          ).parentSessionId,
      },
      scope.worktreeRoot,
    );
    // A stale binding (to an ended session) is replaced; a live one a racing
    // process wrote first is kept.
    if (!existing || !casBinding(db, agent, id, existing.sessionId, true))
      casBinding(db, agent, id, null, true);
    const winner = await readBinding(db, agent);
    if (winner && winner.sessionId !== id) {
      await db
        .update(schema.sessions)
        .set({ status: 'ended', endedAt: now })
        .where(eq(schema.sessions.id, id))
        .run();
      return winner.sessionId;
    }
    return id;
  });
}

/**
 * Resolve the session bound to the calling terminal (T12499 · T12500).
 *
 * Session-only form of {@link resolveTerminalBinding}.
 *
 * @param cwd - Working directory for DB resolution.
 * @param keys - Identity keys, most specific first (defaults to the live terminal's).
 * @returns The bound active session, or `null`.
 * @task T12499
 * @task T12500
 */
export async function resolveTerminalBoundSession(
  cwd?: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
): Promise<Session | null> {
  return (await resolveTerminalBinding(cwd, keys))?.session ?? null;
}

/** Which active sessions block the caller from starting another one (T12530). */
export interface SessionStartConflicts {
  /**
   * The active session the caller already OWNS, or `null`: the session its
   * daemon connection or env session id names, or the one its own terminal
   * binding row names. Not held: a session an agent merely ADOPTED from a
   * human's pane/tab (the agent may start its own), and, for a caller with no
   * provider key, a coarse row an AGENT wrote (`bound_by_provider = 1`) — the
   * human's start only rewrites that coarse row, and must never be told to end
   * the agent's session (T12500). Reported regardless of the candidates' scope.
   */
  readonly held: { readonly session: Session; readonly via: SessionBindingSource } | null;
  /**
   * `true` when the caller has a STABLE identity to compare against: an active
   * connection or env session, or a provider / pane / tab key from the
   * environment or the harness-ancestor walk (T12864), and the binding table
   * was readable. A legacy `ppid` key (pre-T12864, stopped at the per-call
   * `bash -c`, so every call got a new key) does NOT count; the walk returns no
   * key at all when it finds no long-lived ancestor. When `false`, every
   * candidate blocks (the pre-T12530 single-session guard).
   */
  readonly identified: boolean;
  /**
   * Every candidate that blocks the start, the held one first: the held
   * session (when it is a candidate), plus each session that no terminal
   * binding names and that carries no `agentHandle` — nobody provably owns it,
   * so it may be the caller's own. A session bound to ANOTHER terminal, or
   * tagged with an agent handle, never blocks. When {@link identified} is
   * `false`, every candidate blocks.
   */
  readonly blocking: readonly Session[];
}

/**
 * Whether an error means the binding schema is missing (a store opened before
 * the T12499 / T12500 migrations), as opposed to a real read failure.
 *
 * @param err - The caught error (drizzle wraps the SQLite error in `cause`).
 * @returns `true` for a missing table or column.
 */
function isMissingBindingSchema(err: Error): boolean {
  const pattern = /no such (table|column)/i;
  if (pattern.test(err.message)) return true;
  return err.cause instanceof Error && pattern.test(err.cause.message);
}

/**
 * Decide which active sessions block `session start` from the calling
 * terminal (T12530 · epic T12497).
 *
 * Before T12530 the start guard refused whenever ANY session was active, so a
 * second terminal needed `--agent <handle>` even though T12499 already gave it
 * its own identity. The guard now conflicts only with a session the caller
 * already owns — the SAME terminal key (or env / connection identity) — and
 * with sessions nobody provably owns. Sessions bound to other terminals are
 * theirs, and starting here never touches them.
 *
 * Read-only: unlike {@link resolveTerminalBinding} this never writes an
 * adoption row.
 *
 * @param candidates - Active sessions to classify (the caller pre-filters by status / scope).
 * @param cwd - Working directory for DB resolution.
 * @param keys - Identity keys, most specific first (defaults to the live terminal's).
 * @returns The held session, whether the caller is identified, and the blocking set.
 * @throws The underlying error when reading bindings fails for any reason other
 *   than a missing binding table or column.
 * @task T12530
 */
export async function findSessionStartConflicts(
  candidates: readonly Session[],
  cwd?: string,
  keys: readonly TerminalKey[] = resolveTerminalKeys(),
): Promise<SessionStartConflicts> {
  const legacy: SessionStartConflicts = { held: null, identified: false, blocking: candidates };
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const activeById = async (id: string): Promise<Session | null> => {
      const session = await getSession(id, scope.worktreeRoot);
      return session && session.status === 'active' ? session : null;
    };
    try {
      let held: SessionStartConflicts['held'] = null;

      const connId = getCurrentConnectionSessionId();
      const byConn = connId ? await activeById(connId) : null;
      if (byConn) held = { session: byConn, via: 'connection' };
      const envId = held ? null : resolveSessionIdFromEnv();
      const byEnv = envId ? await activeById(envId) : null;
      if (byEnv) held = { session: byEnv, via: 'env' };

      // A legacy per-call ppid key is not a stable identity (see `identified`).
      const { worktree, provider, pane, tab } = splitTerminalKeys(
        keys.filter((k) => k.kind !== 'ppid'),
      );
      // T14869: a caller in its own worktree owns what that worktree names.
      const ownKey = worktree ?? provider ?? pane ?? tab;
      if (!held && !ownKey) return legacy;

      const db = await getDb(scope.worktreeRoot);
      if (!held && ownKey) {
        // resolveTerminalBinding's ownership rule, without adopting: a provider
        // caller owns only a provider row it wrote itself; a caller without a
        // provider key owns its pane row (or, with no pane, its tab) unless an
        // agent wrote it.
        const row = await readBinding(db, ownKey);
        const owned =
          ownKey === worktree || (provider ? row?.boundByProvider : !row?.boundByProvider);
        if (row && owned) {
          const session = await activeById(row.sessionId);
          if (session) held = { session, via: 'terminal' };
        }
      }

      const claimed = new Set<string>();
      if (candidates.length > 0) {
        const rows = await db
          .select({ sessionId: sessionTerminalBindings.sessionId })
          .from(sessionTerminalBindings)
          .where(
            inArray(
              sessionTerminalBindings.sessionId,
              candidates.map((s) => s.id),
            ),
          )
          .all();
        for (const r of rows) claimed.add(r.sessionId);
      }
      const heldId = held?.session.id;
      const heldCandidate = candidates.find((s) => s.id === heldId);
      const unclaimed = candidates.filter(
        (s) => s.id !== heldId && !claimed.has(s.id) && !s.agentHandle,
      );
      return {
        held,
        identified: true,
        blocking: heldCandidate ? [heldCandidate, ...unclaimed] : unclaimed,
      };
    } catch (err) {
      // Only a store opened before the T12499 migration (no binding table or
      // column) falls back to the single-session guard; anything else is real.
      if (err instanceof Error && isMissingBindingSchema(err)) return legacy;
      throw err;
    }
  });
}

/**
 * The sessions, among `sessionIds`, that a terminal binding may still hold
 * (T14708), and why:
 *
 * - `live-harness`: a process-anchored binding (`harness:…`, `proc:…`) whose
 *   pid is alive with its recorded start time ({@link isBindingProcessLive});
 * - `liveness-unknown`: an `env:` binding (a provider id such as
 *   `CLAUDE_CODE_SESSION_ID`, a pane or tab) with no process-anchored binding
 *   scoped to it, so nothing records a process that could prove it gone. A
 *   tab or pane key a provider bind wrote (`bound_by_provider = 1`) is judged
 *   by the harness records scoped to that session's provider key (T14741).
 *
 * A worktree binding counts as `liveness-unknown`, unless
 * `judgeWorktreeByProcess` is set (crash recovery, T14996): then it is judged
 * by the session's process records once it has any, since a worktree names a
 * checkout, not a process. `session end --stale` keeps the default. A session
 * whose every binding names a dead process, or that has none, is not returned. Never proof of death from absence.
 * A process recorded in another place cannot be checked here, so its session counts as
 * `liveness-unknown` (T16749). With `requirePlace` so does one whose record names no place. A store without the
 * binding table has no bindings. Read-only.
 *
 * @param sessionIds - Sessions to check.
 * @param cwd - Working directory for DB resolution.
 * @param isLive - Process-key liveness probe (tests). @defaultValue {@link isBindingProcessLive}
 * @param options - `judgeWorktreeByProcess`: see above (T14996). `requirePlace`: set it for
 *   whatever ends a session or frees its tasks (T16749).
 * @returns Session id to the reason a binding keeps it.
 * @task T14708
 */
export async function sessionsHeldByBindings(
  sessionIds: readonly string[],
  cwd?: string,
  isLive: (key: string) => boolean = isBindingProcessLive,
  options: { judgeWorktreeByProcess?: boolean; requirePlace?: boolean } = {},
): Promise<Map<string, 'live-harness' | 'liveness-unknown'>> {
  const held = new Map<string, 'live-harness' | 'liveness-unknown'>();
  if (sessionIds.length === 0) return held;
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    let rows: Array<{
      sessionId: string;
      bindingKey: string;
      keyKind: string;
      keySource: string;
      boundByProvider: boolean;
    }>;
    try {
      const db = await getDb(scope.worktreeRoot);
      rows = await db
        .select({
          keySource: sessionTerminalBindings.keySource,
          sessionId: sessionTerminalBindings.sessionId,
          bindingKey: sessionTerminalBindings.bindingKey,
          keyKind: sessionTerminalBindings.keyKind,
          boundByProvider: sessionTerminalBindings.boundByProvider,
        })
        .from(sessionTerminalBindings)
        .where(inArray(sessionTerminalBindings.sessionId, [...sessionIds]))
        .all();
    } catch (err) {
      if (err instanceof Error && isMissingBindingSchema(err)) return held;
      throw err;
    }
    const rowsBySession = new Map<string, typeof rows>();
    for (const r of rows) {
      rowsBySession.set(r.sessionId, [...(rowsBySession.get(r.sessionId) ?? []), r]);
    }
    for (const [sessionId, sessionRows] of rowsBySession) {
      const keys = sessionRows.map((r) => r.bindingKey);
      const procs = keys.filter((k) => bindingProcess(k) !== null);
      if (procs.some((k) => isLive(k))) {
        held.set(sessionId, 'live-harness');
        continue;
      }
      // A record without a place does not count beside one made here: the conversation was opened
      // again here since, and only the caller's own row ever gets its place added.
      const places = new Set(
        sessionRows
          .filter((r) => bindingProcess(r.bindingKey) !== null)
          .map((r) => bindingPlace(r.keySource)),
      );
      if (
        places.has('elsewhere') ||
        (options.requirePlace === true && places.has('unrecorded') && !places.has('here'))
      ) {
        held.set(sessionId, 'liveness-unknown');
        continue;
      }
      // Every process key here is dead; an env key is judged by one scoped to it.
      // A process recorded for a write by session id also judges its bare conversation (T16097).
      const judged = new Set(
        procs.flatMap((k) => {
          const under = bindingProcess(k)?.under;
          return [under, under?.replace(/\|session:[^|]*$/, '')];
        }),
      );
      // T14741: a provider bind also writes the tab / pane key it ran in
      // (`bound_by_provider = 1`). Once a harness record is scoped to a
      // provider-bound key, those rows are judged by the session's harness
      // records too; rows a human wrote stay unknown.
      const providerBound = new Set(
        sessionRows.filter((r) => r.boundByProvider).map((r) => r.bindingKey),
      );
      const harnessRecorded = [...judged].some(
        (k) => k !== undefined && k !== null && providerBound.has(k),
      );
      // T14996: for crash recovery a worktree key names a checkout, not a
      // process: once the session recorded a process, it is judged by that record.
      // So is the key of a named agent there, as a plain shell binds it (T15876).
      const worktreeJudged = options.judgeWorktreeByProcess === true && procs.length > 0;
      if (
        sessionRows.some(
          (r) =>
            bindingProcess(r.bindingKey) === null &&
            // T15649: a kept owner row is judged as the provider key it came from.
            !judged.has(r.bindingKey.replace(/\|session:[^|]*$/, '')) &&
            !(harnessRecorded && r.boundByProvider) &&
            !(worktreeJudged && r.bindingKey.startsWith('worktree:')),
        )
      ) {
        held.set(sessionId, 'liveness-unknown');
      }
    }
    return held;
  });
}

/**
 * Whether a session is PROVEN gone (T14996): it has no active row, or it
 * recorded at least one process-anchored binding and every binding it has is
 * judged dead by {@link sessionsHeldByBindings} (no live process, no binding
 * of unknown liveness). A session with no process record is never proven gone:
 * absence is not proof of death. Read-only.
 *
 * @param sessionId - Session to judge.
 * @param cwd - Working directory for DB resolution.
 * @param isLive - Process-key liveness probe (tests). @defaultValue {@link isBindingProcessLive}
 * @param options - `requirePlace`: see {@link sessionsHeldByBindings} (T16749).
 * @returns `true` only with proof that nothing runs the session.
 * @task T14996
 */
export async function isSessionProvenGone(
  sessionId: string,
  cwd?: string,
  isLive: (key: string) => boolean = isBindingProcessLive,
  options: { requirePlace?: boolean } = {},
): Promise<boolean> {
  const root = cwd ?? getProjectRoot();
  if ((await getSession(sessionId, root))?.status !== 'active') return true;
  const held = await sessionsHeldByBindings([sessionId], root, isLive, {
    ...options,
    judgeWorktreeByProcess: true,
  });
  if (held.has(sessionId)) return false;
  const keys = (await listSessionBindingKeys([sessionId], root)).get(sessionId) ?? [];
  return keys.some((k) => bindingProcess(k.key) !== null);
}

/** Every terminal key kind a binding row may record. */
const BINDING_KEY_KINDS: readonly TerminalKey['kind'][] = [
  'agent',
  'worktree',
  'provider',
  'multiplexer',
  'terminal',
  'process',
  'harness',
  'ppid',
];

/**
 * The terminal binding keys of each session (T14996): what bound it (worktree,
 * provider, harness process, tab), so a recovery can tell whether a new caller
 * runs in the same harness and worktree as a session that died. Read-only; a
 * store predating the binding table has none.
 *
 * @param sessionIds - Sessions to read.
 * @param cwd - Working directory for DB resolution.
 * @returns Session id to its binding keys; a session with none is absent.
 * @task T14996
 */
export async function listSessionBindingKeys(
  sessionIds: readonly string[],
  cwd?: string,
): Promise<Map<string, TerminalKey[]>> {
  const out = new Map<string, TerminalKey[]>();
  if (sessionIds.length === 0) return out;
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    let rows: Array<{ sessionId: string; bindingKey: string; keyKind: string; keySource: string }>;
    try {
      const db = await getDb(scope.worktreeRoot);
      rows = await db
        .select({
          sessionId: sessionTerminalBindings.sessionId,
          bindingKey: sessionTerminalBindings.bindingKey,
          keyKind: sessionTerminalBindings.keyKind,
          keySource: sessionTerminalBindings.keySource,
        })
        .from(sessionTerminalBindings)
        .where(inArray(sessionTerminalBindings.sessionId, [...sessionIds]))
        .all();
    } catch (err) {
      if (err instanceof Error && isMissingBindingSchema(err)) return out;
      throw err;
    }
    for (const row of rows) {
      const kind = BINDING_KEY_KINDS.find((k) => k === row.keyKind);
      if (!kind) continue;
      const key: TerminalKey = { key: row.bindingKey, source: row.keySource, kind };
      out.set(row.sessionId, [...(out.get(row.sessionId) ?? []), key]);
    }
    return out;
  });
}

/**
 * Remove every terminal binding that points at `sessionId` (T12499).
 *
 * Called when a session ends so a terminal stops resolving it.
 *
 * @param sessionId - The session whose bindings to drop.
 * @param cwd - Working directory for DB resolution.
 * @returns Number of bindings removed.
 * @task T12499
 */
export async function unbindSessionTerminals(sessionId: string, cwd?: string): Promise<number> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return inSessionTurn(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const result = db
      .delete(sessionTerminalBindings)
      .where(eq(sessionTerminalBindings.sessionId, sessionId))
      .run();
    return Number(result.changes);
  });
}

/**
 * Resolve the CALLER's current session (T11344/T11640 · Epics T11284, T11638).
 *
 * THE canonical identity-resolution helper. Replaces bare {@link getActiveSession}
 * for any consumer that means "the session of whoever is calling THIS request".
 * Resolution precedence (first hit wins):
 *
 * 1. **Daemon connection handle** ({@link getCurrentConnectionSessionId}) — when
 *    dispatching a request frame on a warm-daemon connection, the connection's
 *    accept-time-bound session is authoritative. A row with that id is honoured
 *    when present; when the bound id has no row yet, resolution proceeds (the
 *    connection asserted an identity that the env/terminal tiers may still
 *    satisfy). This is the seam that gives the multi-connection daemon a stable
 *    per-connection identity (T11640).
 * 2. **Env-named session** — `resolveSessionIdFromEnv()` (`CLEO_SESSION_ID`
 *    injected by spawn isolation, T11343); the spawned agent's OWN session.
 *    An env id with no row is rejected and resolution continues.
 * 3. **Terminal binding** — {@link resolveTerminalBoundSession}: the active
 *    session that this terminal / harness started (T12499).
 * The connection-handle and env-named sessions are honoured even when their
 * status is not `active` (the caller explicitly asserted that id), so callers
 * that need an active-only guarantee should check `.status` on the result.
 *
 * @param cwd - Working directory for DB resolution.
 * @returns The resolved session, or `null` when none can be resolved.
 * @task T11344
 * @task T11640
 */
export async function resolveCurrentSession(cwd?: string): Promise<Session | null> {
  return (await resolveSessionForRead(cwd)).session;
}

/**
 * Resolve the CALLER's current session id (T11344/T11640).
 *
 * Shares the connection, environment and terminal tiers of {@link resolveCurrentSession}.
 *
 * @param cwd - Working directory for DB resolution.
 * @returns The resolved session id, or `null`.
 * @task T11344
 * @task T11640
 */
export async function resolveCurrentSessionId(cwd?: string): Promise<string | null> {
  return (await resolveSessionForRead(cwd)).session?.id ?? null;
}

/** Which identity tier bound the caller to its session (T12500). */
export type SessionBindingSource = 'connection' | 'env' | 'terminal';

/** A session the caller is provably bound to (T12500). */
export interface BoundSessionResolution {
  /** Stable identity used when the caller restarted under new terminal keys. */
  readonly bindingSource?: SessionStatusResult['bindingSource'];
  /** The caller's own session row. */
  readonly session: Session;
  /** The identity tier that named it. */
  readonly via: SessionBindingSource;
  /**
   * `true` when the caller only ADOPTED a session a human started in its
   * pane/tab (see {@link TerminalBinding.adopted}). It may act in it but not
   * end it implicitly.
   */
  readonly adopted?: boolean;
}

/**
 * Resolve the session the CALLER is bound to — never a guess (T12500 · epic T12497).
 *
 * Uses the same identity tiers as {@link resolveCurrentSession}: the daemon connection
 * handle, an env-named session (`CLEO_SESSION_ID` & co.) whose row exists, and
 * the terminal binding written by `session start` / `session resume`. The
 * newest-active-row fallback is deliberately absent: from an unbound terminal
 * it names whichever agent wrote the DB last, so a mutation resolved through it
 * ends, attributes to, or suspends ANOTHER agent's session.
 *
 * Every mutation that means "the caller's session" resolves through this (or
 * {@link requireBoundSession}).
 *
 * @param cwd - Working directory for DB resolution.
 * Never creates the project store: with no `cleo.db` the caller is unbound (T12501).
 * @param env - Environment naming the caller (defaults to `process.env`); a
 *   hook passes the harness's, so `CLAUDE_CODE_SESSION_ID` binds it (T13667).
 *
 * @returns The bound session and the tier that bound it, or `null` when unbound.
 * @task T12500
 */
export async function resolveBoundSession(
  cwd?: string,
  env?: Readonly<Record<string, string | undefined>>,
  options: SessionResolveOptions = {},
): Promise<BoundSessionResolution | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    // T12501: resolution is a READ. With no project store there is no session
    // row to bind to, so the caller is unbound — and opening the store here
    // would CREATE `<root>/.cleo` (mkdir) just to find it empty, or fail with
    // EACCES / EROFS where the caller may not write. Real faults in an EXISTING
    // store still surface from the reads below.
    if (!existsSync(getDbPath(scope.worktreeRoot))) return null;
    const connId = getCurrentConnectionSessionId();
    if (connId) {
      // The connection identifies the remote caller. The daemon's environment belongs to the host.
      const byConn = await getSession(connId, scope.worktreeRoot);
      if (byConn) return { session: byConn, via: 'connection' as const };
      // connection named a session with no row yet — fall through to env.
    }
    const agentId = (env ?? process.env)['CLEO_AGENT_ID']?.trim();
    const keys = env === undefined ? resolveTerminalKeys() : resolveTerminalKeys({ env });
    const envId = resolveSessionIdFromEnv(env);
    if (envId) {
      const byEnv = await getSession(envId, scope.worktreeRoot);
      // An ended session holds nothing: the one started here since is the caller's (T15876). An
      // older one is not: the exported id says the caller was someone else (T15875).
      if (byEnv?.endedAt && byEnv.status !== 'active') {
        const here = await resolveTerminalBinding(scope.worktreeRoot, keys, { readOnly: true });
        const since =
          here && here.session.startedAt > byEnv.endedAt
            ? await resolveTerminalBinding(scope.worktreeRoot, keys, options)
            : null;
        if (since) return { ...since, via: 'terminal' as const };
      }
      if (byEnv) {
        // Only a live agent binding with a recorded parent edge can supersede the
        // inherited id. An arbitrary CLEO_AGENT_ID cannot redirect an explicit session.
        if (agentId && agentId !== (byEnv.agentHandle || byEnv.agentIdentifier)) {
          const own = await lookupTerminalBinding(scope.worktreeRoot, keys, options);
          if (own?.session.parentSessionId === envId && own.session.agentHandle === agentId)
            return { ...own, via: 'terminal' as const };
        }
        const handover = await needsHandover(byEnv, scope.worktreeRoot, keys);
        if (!handover && (await matchesCaller(byEnv, scope.worktreeRoot, keys, agentId))) {
          if (byEnv.status === 'active' && options.writeOperation && !options.readOnly)
            await recordActingProcess(envId, scope.worktreeRoot, keys);
          return { session: byEnv, via: 'env' as const };
        }
        if (
          (env ?? process.env) === process.env &&
          (await continuesAsSeatHolder(byEnv, scope.worktreeRoot, keys, options))
        )
          return { session: byEnv, via: 'env' as const };
        if (
          !handover &&
          (env ?? process.env) === process.env &&
          (await namedFromNewConversation(byEnv, scope.worktreeRoot, keys, options))
        )
          return { session: byEnv, via: 'env' as const };
        // A crossed explicit ID remains a conflict even past the live-session TTL.
        if (options.writeOperation) {
          if (handover && (await matchesAgent(byEnv, scope.worktreeRoot, keys, agentId)))
            refuseUnbound(
              `${options.writeOperation} as ${envId}`,
              `Cannot ${options.writeOperation} as ${envId}: CLEO has not seen this conversation in that session, and an inherited id does not prove who you are.`,
              `If you continue its work, take it over with 'cleo session resume ${envId}', then repeat the command. If you are another agent, ${await startOwnSession()}`,
            );
          const own = await lookupTerminalBinding(scope.worktreeRoot, keys, {
            readOnly: true,
            skipRestart: true,
          });
          // Gone, and alive without a name, were accepted above.
          const unchecked =
            byEnv.status === 'active' &&
            (await matchesAgent(byEnv, scope.worktreeRoot, keys, agentId)) &&
            (await sessionsHeldByBindings([envId], scope.worktreeRoot)).get(envId) !==
              'live-harness';
          const second =
            (await ownBesideNamed(byEnv, scope.worktreeRoot, keys)) &&
            (await isLeftBehind(envId, scope.worktreeRoot, keys))
              ? `If ${envId} is your second session, run 'env -u CLEO_AGENT_ID cleo session resume ${envId}' once, then put 'env -u CLEO_AGENT_ID' before this command. `
              : '';
          refuseUnbound(
            `${options.writeOperation} as ${envId}`,
            unchecked
              ? `Cannot ${options.writeOperation} as ${envId}: another conversation had this session, and CLEO cannot check whether it still runs.`
              : undefined,
            own?.session.status === 'active' && own.session.id !== envId
              ? `${second}${envId} is another caller's session. To act as your own session ${own.session.id}, run '${forgetInheritedSession()}cleo session status', and unset the same variables before every later cleo command.`
              : ((await wayBack(byEnv, scope.worktreeRoot, keys, agentId)) ??
                  `${envId} is another caller's session. ${await closeCopy(envId, scope.worktreeRoot)}To act as your own, ${await startOwnSession()}`),
          );
        }
        return null;
      }
      // env id named a session that does not exist — fall through to the binding.
    }
    // T12499: the session this terminal started / resumed.
    // No env given: the default keys (the live terminal) — an explicit
    // `{ env: process.env }` would bypass injected process-table readers.
    const byTerminal = await resolveTerminalBinding(scope.worktreeRoot, keys, options);
    if (byTerminal) {
      return {
        session: byTerminal.session,
        via: 'terminal' as const,
        ...(byTerminal.bindingSource && { bindingSource: byTerminal.bindingSource }),
        ...(byTerminal.adopted ? { adopted: true } : {}),
      };
    }
    return null;
  });
}

/**
 * Id-only form of {@link resolveBoundSession} (T12500).
 *
 * For attribution (audit rows, decisions, memory writes): an unbound caller is
 * attributed to NO session rather than to the newest active one.
 *
 * @param cwd - Working directory for DB resolution.
 * @param env - Environment naming the caller (defaults to `process.env`).
 * @returns The bound session id, or `null` when the caller is unbound.
 * @task T12500
 */
export async function resolveBoundSessionId(
  cwd?: string,
  env?: Readonly<Record<string, string | undefined>>,
  options: SessionResolveOptions = {},
): Promise<string | null> {
  return (await resolveBoundSession(cwd, env, options))?.session.id ?? null;
}

/**
 * The env session id a write, a renewal or an audit row may use (T15876).
 *
 * A child inherits `CLEO_SESSION_ID`, so the variable alone proves nothing: every place
 * that acts on it outside the dispatcher asks here. Never throws, so a hook stays quiet.
 *
 * @param cwd - Working directory for DB resolution.
 * @param env - Environment naming the caller (defaults to `process.env`).
 * @returns The caller's session; an id with no row as it stands (it is nobody's session);
 *   `null` when the env names none or names another caller's.
 * @task T15876
 */
export async function checkedEnvSessionId(
  cwd?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string | null> {
  const envId = resolveSessionIdFromEnv(env);
  if (envId === null) return null;
  const own = await ownEnvSessionId(envId, cwd, env === process.env ? undefined : env);
  // The envelope of a command outside the dispatcher names the same session as its write.
  if (env === process.env) noteCallerSession(own);
  return own;
}

async function ownEnvSessionId(
  envId: string,
  cwd: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<string | null> {
  try {
    const root = cwd ?? getProjectRoot();
    if (!existsSync(getDbPath(root))) return envId;
    const own = await resolveBoundSessionId(root, env, { readOnly: true, skipRestart: true });
    return own ?? ((await getSession(envId, root)) ? null : envId);
  } catch {
    return null;
  }
}

/** Options for session resolution (T14863). */
export interface SessionResolveOptions {
  /** Refuse an explicit identity conflict on a write. Reads report no binding. */
  readonly writeOperation?: string;
  /** Warn when an earlier live session disputes the caller's conversation (T15876). */
  readonly reportDispute?: boolean;
  /** Explicit inspection must not depend on resolving an ambiguous restart. */
  readonly skipRestart?: boolean;
  /**
   * Resolve without writing: skip the harness-process record (T14741) and the
   * provider adoption row. For pure reads such as tasks.claim.show.
   */
  readonly readOnly?: boolean;
}

/** Result of a read-only session resolution (T12500). */
export interface ReadSessionResolution {
  /** The key that identified this caller. */
  readonly bindingSource?: SessionStatusResult['bindingSource'];
  /** Only the caller's own session. */
  readonly session: Session | null;
  /** No binding identifies this caller. */
  readonly unbound: boolean;
}

/** Read the caller's session without substituting a peer's active row. */
export async function resolveSessionForRead(cwd?: string): Promise<ReadSessionResolution> {
  const bound = await resolveBoundSession(cwd, undefined, { reportDispute: true });
  return bound
    ? { session: bound.session, unbound: false, bindingSource: bound.bindingSource ?? bound.via }
    : { session: null, unbound: true };
}

/**
 * How recently an `active` session must have started or recorded activity to
 * make an unbound caller ambiguous (T12500). Sessions leak `active` — an agent
 * that crashes never ends its own — so an ancient row must not turn every
 * unbound call into `E_SESSION_UNBOUND` forever.
 */
export const SESSION_LIVE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Whether any LIVE session is active in this project (T12500).
 *
 * An existence scan, not an identity: it decides whether an unbound caller is
 * ambiguous (`E_SESSION_UNBOUND`) or simply has no session to act on. Only
 * sessions whose newest of `lastActivity` / `startedAt` falls within
 * {@link SESSION_LIVE_TTL_MS} count; a stale, never-ended row does not.
 *
 * @param cwd - Working directory for DB resolution.
 * @param nowMs - Clock override for tests.
 * @returns `true` when at least one live session row is `active`.
 * @task T12500
 */
export async function hasActiveSession(cwd?: string, nowMs: number = Date.now()): Promise<boolean> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const rows = await db
      .select({
        startedAt: schema.sessions.startedAt,
        lastActivity: schema.sessions.lastActivity,
      })
      .from(schema.sessions)
      .where(eq(schema.sessions.status, 'active'))
      .all();
    const cutoff = nowMs - SESSION_LIVE_TTL_MS;
    return rows.some((row) => sessionLastSeenMs(row) >= cutoff);
  });
}

/**
 * When a session was last seen alive, in epoch milliseconds (T12540): the
 * newer of its `lastActivity` heartbeat and `startedAt`. Liveness and gc
 * measure idleness from this, so a long-running session that keeps working
 * stays live however long ago it started.
 *
 * @param session - Any shape carrying the two timestamps.
 * @returns Epoch ms, or `0` when neither timestamp parses.
 * @example
 * ```ts
 * const idleMs = Date.now() - sessionLastSeenMs(session);
 * ```
 * @task T12540
 */
export function sessionLastSeenMs(session: {
  readonly startedAt?: string | null;
  readonly lastActivity?: string | null;
}): number {
  return Math.max(
    Date.parse(session.startedAt ?? '') || 0,
    Date.parse(session.lastActivity ?? '') || 0,
  );
}

/**
 * Minimum interval between two `lastActivity` writes for one session, in
 * milliseconds (T12540). Every bound mutation is activity, but the heartbeat
 * writes at most once per window so a busy agent does not add a write per
 * command.
 */
export const SESSION_ACTIVITY_THROTTLE_MS = 60 * 1000;

/**
 * Refresh an active session's `lastActivity` at most once per throttle window
 * (T12540 · epic T12497).
 *
 * @remarks
 * One primary-key read skips a throttled beat without taking a write lock.
 * The update repeats the throttle so two racing processes cannot both write.
 * Ordinary beats use `runHeartbeatWrite` to skip a contended lock or an open
 * transaction. Resume already owns the lock and renews before releasing it.
 *
 * @param sessionId - The bound session that just did work.
 * @param cwd - Working directory for DB resolution.
 * @param nowMs - Clock override for tests.
 * @param mode - Use `resume` and `progress` only inside the respective write transaction.
 * @returns `true` when `lastActivity` was written, `false` when throttled,
 *   skipped, or the session is not active.
 * @example
 * ```typescript
 * const renewed = await touchSessionActivity(sessionId, projectRoot, Date.now(), 'best-effort');
 * ```
 * @see {@link SESSION_ACTIVITY_THROTTLE_MS}
 */
export async function touchSessionActivity(
  sessionId: string,
  cwd?: string,
  nowMs: number = Date.now(),
  mode: 'best-effort' | 'resume' | 'progress' = 'best-effort',
): Promise<boolean> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const db = await getDb(scope.worktreeRoot);
    const [row] = await db
      .select({ status: schema.sessions.status, lastActivity: schema.sessions.lastActivity })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId))
      .limit(1)
      .all();
    if (mode === 'progress' && row?.status !== 'active') {
      // @sync-invariant none:local-only a closed worker cannot append progress after its claims were released
      throw new CleoError(
        ExitCode.SESSION_NOT_FOUND,
        `Session ${sessionId} is no longer active. Progress was not saved.`,
        {
          fix: 'Check cleo session board and the current task holder before retrying from an active session.',
        },
      );
    }
    if (row?.status !== 'active') return false;
    const due = nowMs - SESSION_ACTIVITY_THROTTLE_MS;
    if ((Date.parse(row.lastActivity ?? '') || 0) > due) return false;
    const write = () =>
      Number(
        db
          .update(schema.sessions)
          .set({ lastActivity: new Date(nowMs).toISOString() })
          .where(
            and(
              eq(schema.sessions.id, sessionId),
              eq(schema.sessions.status, 'active'),
              or(
                isNull(schema.sessions.lastActivity),
                lte(schema.sessions.lastActivity, new Date(due).toISOString()),
              ),
            ),
          )
          .run().changes,
      );
    const changes =
      mode !== 'best-effort'
        ? write()
        : runHeartbeatWrite(db, getNativeTasksDb(scope.worktreeRoot), write);
    return (changes ?? 0) > 0;
  });
}

/**
 * Whether `sessionId` holds a task claim lease that needs a beat (T14546): one
 * with less than half its length left, or already lapsed. One indexed read and
 * no write. It lives here, beside {@link touchSessionActivity}, because every
 * CLI call already loads this module: a bound session's read asks this first
 * and loads the claim renewal only when the answer is yes.
 *
 * @param sessionId - The session that just showed activity.
 * @param cwd - Working directory for DB resolution.
 * @param nowMs - Clock override for tests.
 * @returns `true` when at least one lease the session holds is stale.
 * @example
 * ```ts
 * if (await sessionHoldsStaleClaim(sessionId, projectRoot)) await renewStaleSessionClaims(projectRoot, sessionId);
 * ```
 * @task T14546
 */
export async function sessionHoldsStaleClaim(
  sessionId: string,
  cwd?: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const staleBefore = new Date(nowMs + taskClaimLeaseMs() / 2).toISOString();
    const db = await getDb(scope.worktreeRoot);
    const [stale] = await db
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.claimedBySession, sessionId),
          or(isNull(schema.tasks.leaseExpiresAt), lt(schema.tasks.leaseExpiresAt, staleBefore)),
        ),
      )
      .limit(1)
      .all();
    return stale !== undefined;
  });
}

/** How to bind a caller to a session — shared by every E_SESSION_UNBOUND (T12500). */
export function sessionUnboundFix(): string {
  return `To work in a session of your own, ${ownSessionCommands(freshAgentName())} A script sets CLEO_SESSION_ID to the id of its own session. To return to a session you had, find its id with 'cleo session list --status active' and resume it.`;
}

/** Copy-paste remedies attached to every E_SESSION_UNBOUND (T12500). */
export const SESSION_UNBOUND_ALTERNATIVES: ReadonlyArray<{ action: string; command: string }> = [
  {
    action: 'Start and bind a session',
    command: 'cleo session start --scope global --name "<name>"',
  },
  { action: 'Bind an existing session', command: 'cleo session resume SESSION_ID' },
  {
    action: 'Name the session where no worktree or terminal binds it',
    command: 'export CLEO_SESSION_ID=SESSION_ID',
  },
  { action: 'List active sessions', command: 'cleo session list --status active' },
];

/**
 * Message for an E_SESSION_UNBOUND refusal (T12500).
 *
 * @param operation - What the caller tried to do (e.g. `end the session`).
 * @returns Human-readable refusal naming why the newest session was not used.
 * @task T12500
 */
export function sessionUnboundMessage(operation: string): string {
  return `Cannot ${operation}: no session is bound to this caller. Refusing to guess the newest active session.`;
}

/**
 * Resolve the caller's bound session for a MUTATION, refusing to guess (T12500).
 *
 * - Bound → the caller's session.
 * - Unbound and NO session is active → `null` (nothing is ambiguous; callers
 *   keep their existing "no session" behaviour).
 * - Unbound while some session IS active → throws `E_SESSION_UNBOUND`
 *   ({@link ExitCode.SESSION_UNBOUND}) — the legacy fallback would have picked
 *   that other session.
 *
 * @param operation - What the caller is attempting, for the error message.
 * @param cwd - Working directory for DB resolution.
 * @returns The bound session, or `null` when no session is active at all.
 * @throws CleoError with `ExitCode.SESSION_UNBOUND` when unbound but sessions exist.
 * @task T12500
 */
export async function requireBoundSession(
  operation: string,
  cwd?: string,
): Promise<Session | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    // T14269: a mutation from an agent in a shared harness session acts in its own session.
    if (!existsSync(getDbPath(scope.worktreeRoot))) return null;
    const keys = resolveTerminalKeys();
    await ensureAgentSession(scope.worktreeRoot, keys, process.env, undefined, operation);
    let bound = await resolveBoundSession(scope.worktreeRoot, undefined, {
      writeOperation: operation,
    });
    const { provider, harnessProcess, pane, agent, worktree } = splitTerminalKeys(keys);
    // A nested harness has its own process and discarded an outer provider id.
    // It can start its own session, never borrow the parent's.
    if (
      !bound &&
      !agent &&
      !worktree &&
      !resolveSessionIdFromEnv() &&
      !isServingConnection() &&
      (harnessProcess || pane?.kind === 'harness') &&
      TERMINAL_KEY_SOURCES.some(
        (s) =>
          s.kind === 'provider' && s.envVar !== provider?.source && process.env[s.envVar]?.trim(),
      )
    ) {
      const { startImplicitSession } = await import('../sessions/orphan-recovery.js');
      await startImplicitSession(scope.worktreeRoot, { keys });
      bound = await resolveBoundSession(scope.worktreeRoot);
    }
    if (bound?.session.status === 'active') {
      if (bound.via !== 'connection')
        await checkSessionJoin(bound.session.id, provider, scope.worktreeRoot);
      return bound.session;
    }
    if (!bound && !(await hasActivePeer(scope.worktreeRoot, keys))) return null;
    return refuseUnboundWrite(operation, scope.worktreeRoot, keys);
  });
}

/**
 * Message for refusing to END a session the caller only adopted (T12500).
 *
 * @param sessionId - The adopted session.
 * @returns Human-readable refusal naming the explicit form.
 * @task T12500
 */
export function sessionAdoptedEndMessage(sessionId: string): string {
  return (
    `Session ${sessionId} was started in this terminal's tab/pane by someone else and only ` +
    'adopted by this agent, which may work in it but not end it implicitly. To end it anyway, ' +
    `name it: 'cleo session end --session ${sessionId}'; to work in your own session, run ` +
    "'cleo session start --agent <handle>'."
  );
}

/**
 * Resolve the caller's session for ENDING it (T12500).
 *
 * {@link requireBoundSession}, plus: a session this caller only ADOPTED (a
 * human started it in the agent's tab/pane) is refused with
 * `E_SESSION_UNBOUND`, so one of several agents working in a human's session
 * cannot end it — and strip the others' bindings — without naming it.
 *
 * @param cwd - Working directory for DB resolution.
 * @returns The caller's own session, or `null` when no session is active at all.
 * @throws CleoError with `ExitCode.SESSION_UNBOUND` when unbound or adopted.
 * @task T12500
 */
export async function requireOwnedSessionForEnd(cwd?: string): Promise<Session | null> {
  const scope = captureProjectScope(cwd ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const bound = await resolveBoundSession(scope.worktreeRoot, undefined, {
      writeOperation: 'end the session',
    });
    if (bound?.adopted) {
      throw new CleoError(ExitCode.SESSION_UNBOUND, sessionAdoptedEndMessage(bound.session.id), {
        fix: `Run 'cleo session end --session ${bound.session.id}' only if ending the shared session is intended.`,
      });
    }
    if (bound) return bound.session;
    return requireBoundSession('end the session', scope.worktreeRoot);
  });
}
