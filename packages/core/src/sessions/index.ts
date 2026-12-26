/**
 * Session management operations.
 * @task T4463
 * @epic T4454
 * @task T1450 — Contracts-driven refactor
 */

import { randomBytes } from 'node:crypto';
import type {
  Session,
  SessionEndParams,
  SessionEndStaleBackup,
  SessionEndStaleExclusion,
  SessionEndStaleResult,
  SessionGcParams,
  SessionGcResult,
  SessionListParams,
  SessionLoadFilter,
  SessionResumeParams,
  SessionScope,
  SessionStartParams,
  SessionStatusParams,
} from '@cleocode/contracts';
import { LeadBypassDetectedError } from '@cleocode/contracts/errors.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { sessionListItemNext, sessionStartNext } from '../mvi-helpers.js';
import type { WorkerRecord } from '../orchestrate/worker-records.js';
import { trackBackgroundOp } from '../store/background-ops.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  bindCallingTerminal,
  findSessionStartConflicts,
  getSession,
  requireOwnedSessionForEnd,
  resolveBoundSession,
  resolveHarnessParent,
  sessionLastSeenMs,
  sessionsHeldByBindings,
  unbindSessionTerminals,
} from '../store/session-store.js';
import { resolveAuditActor } from '../store/sync/write-actor.js';
import { sessionsHoldingLiveClaims } from '../task-work/claims.js';
import type { AgentSessionHandle } from './agent-session-adapter.js';
import { closeAgentSession, openAgentSession } from './agent-session-adapter.js';
import { writeFocusState } from './focus-state-store.js';
import { isValidSessionId, resolveParentSessionIdFromEnv } from './session-id.js';

// Auto-register hook handlers
import '../hooks/handlers/index.js';

/**
 * In-process registry of open llmtxt AgentSession handles, keyed by
 * CLEO session id. `startSession` opens a handle; `endSession` closes
 * and persists the receipt. A Map (not a single slot) is used so
 * parallel sessions — a legitimate operational mode per the Worktree
 * Protocol — do not step on each other.
 *
 * Intentionally process-local: adapter state is re-created on every
 * CLI invocation because `cleo complete` / `cleo session end` run in
 * fresh processes. The llmtxt backend is file-backed, so durability
 * survives process boundaries.
 *
 * @task T947
 */
const AGENT_SESSION_HANDLES = new Map<string, AgentSessionHandle>();

/**
 * Parse a scope string into a SessionScope.
 * @task T4463
 *
 * @example
 * ```ts
 * // Global scope
 * const global = parseScope('global');
 * console.assert(global.type === 'global', 'global scope type');
 *
 * // Epic scope with task ID
 * const epic = parseScope('epic:T123');
 * console.assert(epic.type === 'epic', 'epic scope type');
 * console.assert(epic.epicId === 'T123', 'epic scope ID');
 *
 * // Invalid scope throws
 * let threw = false;
 * try { parseScope('invalid'); } catch { threw = true; }
 * console.assert(threw, 'invalid scope throws CleoError');
 * ```
 */
export function parseScope(scopeStr: string): SessionScope {
  if (scopeStr === 'global') {
    return { type: 'global' };
  }
  const match = scopeStr.match(/^epic:(T\d+)$/);
  if (match) {
    return { type: 'epic', epicId: match[1], rootTaskId: match[1] };
  }
  throw new CleoError(
    ExitCode.SCOPE_INVALID,
    `Invalid scope format: ${scopeStr}. Use 'epic:T###' or 'global'.`,
  );
}

/**
 * Generate a session ID.
 * @task T4463
 */
function generateSessionId(): string {
  return `session-${Date.now()}-${randomBytes(3).toString('hex')}`;
}

/**
 * Read sessions from accessor or JSON file.
 * Internal helper — not exposed via dispatch contracts.
 * @task T4463
 */
export async function readSessions(cwd?: string, accessor?: DataAccessor): Promise<Session[]> {
  const acc = accessor ?? (await getTaskAccessor(cwd));
  return acc.loadSessions();
}

/**
 * Save sessions via accessor or JSON file.
 * Internal helper — not exposed via dispatch contracts.
 * @task T4463
 */
export async function saveSessions(
  sessions: Session[],
  cwd?: string,
  accessor?: DataAccessor,
): Promise<void> {
  const acc = accessor ?? (await getTaskAccessor(cwd));
  await acc.saveSessions(sessions);
}

/**
 * Start a new session.
 * Normalized Core signature: (projectRoot, params) → Result.
 * @task T1450
 */
export async function startSession(
  projectRoot: string,
  params: SessionStartParams,
): Promise<Session> {
  const accessor = await getTaskAccessor(projectRoot);
  const scope = parseScope(params.scope?.trim() ? params.scope.trim() : 'global');
  // T14453: only the active rows — the guard needs nothing else.
  const sessions = await accessor.loadSessions({ status: 'active' });

  // Start guard (T12530). A session this terminal already OWNS blocks in ANY
  // scope: starting another would move the terminal's binding and orphan it.
  // Scope narrows only which UNOWNED sessions block — a same-scope session no
  // binding names may be the caller's own. A session another terminal owns
  // never blocks.
  const active = sessions.filter((s: Session) => s.status === 'active');
  let { held, blocking } = await findSessionStartConflicts(active, projectRoot);
  // T14996: the terminal's implicit session, run by no other live process, is
  // replaced; its tasks move to the new session below, audited.
  let supersededClaims: string[] = [];
  let supersededFrom: string | null = null;
  if (held) {
    const recovery = await import('./orphan-recovery.js');
    if (await recovery.isSupersedableImplicit(projectRoot, held.session)) {
      const implicitId = held.session.id;
      supersededClaims = await recovery.supersedeImplicitSession(projectRoot, implicitId);
      supersededFrom = implicitId;
      blocking = blocking.filter((s) => s.id !== implicitId);
      held = null;
    }
  }
  const blocker =
    held?.session ??
    blocking.find((s) => s.scope.type === scope.type && s.scope.epicId === scope.epicId);
  if (blocker) {
    const message = held
      ? `This terminal already has an active session (${blocker.id}, scope ` +
        `${blocker.scope.type === 'epic' ? `epic:${blocker.scope.epicId}` : 'global'}); ` +
        `a second session started here would take over its binding`
      : `Active session already exists for scope ${params.scope}: ${blocker.id}`;
    throw new CleoError(ExitCode.SCOPE_CONFLICT, message, {
      fix: held
        ? `Continue in ${blocker.id}, or end it first with 'cleo session end'`
        : `Resume with 'cleo session resume ${blocker.id}' if it is yours`,
      alternatives: held
        ? [{ action: 'End your session', command: 'cleo session end' }]
        : [{ action: 'Resume existing', command: `cleo session resume ${blocker.id}` }],
    });
  }

  // Auto-detect runtime provider for session tracking (T5240)
  let detectedProviderId: string | null = null;
  try {
    const { detectRuntimeProviderContext } = await import('../metrics/provider-detection.js');
    const ctx = detectRuntimeProviderContext();
    detectedProviderId = ctx.runtimeProviderId ?? null;
  } catch {
    // Provider detection is best-effort
  }

  // Fork-tree PARENT session edge (T11639 · T11629): the supervisor stamps
  // CLEO_PARENT_SESSION_ID on every worker it spawns (PR #996). Capture it at
  // start so the session row records the orchestrator→worker spawn edge.
  // Without one, a session inside another's harness records that owner (T15649).
  const id = generateSessionId();
  const parentSessionId =
    resolveParentSessionIdFromEnv() ??
    (await resolveHarnessParent(id, projectRoot)).parentSessionId;

  const session: Session = {
    id,
    name: params.name ?? `session-${Date.now()}`,
    status: 'active',
    scope,
    taskWork: {
      taskId: params.startTask ?? null,
      setAt: params.startTask ? new Date().toISOString() : null,
    },
    startedAt: new Date().toISOString(),
    notes: [],
    tasksCompleted: [],
    tasksCreated: [],
    parentSessionId,
  };

  // If grade mode enabled, mark session and set env vars for audit middleware
  if (params.grade) {
    session.notes = ['[grade-mode:enabled]', ...(session.notes ?? [])];
    process.env.CLEO_SESSION_GRADE = 'true';
    process.env.CLEO_SESSION_ID = session.id;
    process.env.CLEO_SESSION_GRADE_ID = session.id;
  }

  await accessor.upsertSingleSession(session);
  // T12501: a fresh per-session focus key, so the start task is the session's
  // focus under THE focus-key rule (as `sessionStart` in engine-ops does) —
  // readers never take it from `taskWork`, and the session never adopts the
  // legacy global focus.
  await writeFocusState(accessor, session.id, {
    currentTask: params.startTask ?? null,
    currentPhase: null,
    blockedUntil: null,
    sessionNote: null,
    sessionNotes: [],
    nextAction: null,
    primarySession: session.id,
  });
  // T12500: the terminal that starts a session is bound to it, so the SDK's
  // `sessions.end()` from this terminal resolves THIS session.
  await bindCallingTerminal(session.id, projectRoot);
  if (supersededFrom && supersededClaims.length > 0) {
    const { reclaimTasks } = await import('./orphan-recovery.js');
    await reclaimTasks(
      projectRoot,
      supersededClaims,
      { sessionId: session.id, agentId: process.env['CLEO_AGENT_ID'] || null },
      supersededFrom,
    );
  }

  // T11639: best-effort mirror this session into the GLOBAL session_manifest, then
  // reconcile-on-start (re-read the authoritative project row → overwrite the
  // manifest so it can never drift into authority). Both swallow all errors — a
  // mirror failure NEVER fails session start (AC3/AC4). Fire-and-forget.
  // Tracked (T13630): teardown settles it on the open handles; a failure is
  // recorded in the background ledger instead of being swallowed.
  trackBackgroundOp(() =>
    import('./session-manifest-mirror.js').then(
      async ({ mirrorSessionToManifest, reconcileSessionManifestOnStart }) => {
        await mirrorSessionToManifest(projectRoot, session);
        await reconcileSessionManifestOnStart(projectRoot, session.id);
      },
    ),
  );

  // T947 Step 2: open a corresponding llmtxt AgentSession for audit
  // receipts. Best-effort — peer-dep absence yields `null` and leaves
  // observable behaviour unchanged. The handle is cached on an
  // in-process Map so `endSession` can release it; cross-process
  // completions (e.g. `cleo complete` in a new shell) re-open a
  // transient handle via `wrapWithAgentSession` and do not rely on
  // this registry.
  try {
    const handle = await openAgentSession({
      sessionId: session.id,
      agentId: resolveAuditActor(),
      projectRoot,
      label: `session:${session.name}`,
    });
    if (handle !== null) {
      AGENT_SESSION_HANDLES.set(session.id, handle);
    }
  } catch {
    /* AgentSession is best-effort; never block session start */
  }

  // Best-effort adapter activation based on detected provider (T5240)
  if (detectedProviderId) {
    import('../adapters/index.js')
      .then(({ AdapterManager }) => {
        const mgr = AdapterManager.getInstance(projectRoot);
        mgr.discover();
        return mgr.activate(detectedProviderId!);
      })
      .catch(() => {
        /* Adapter activation is best-effort */
      });
  }

  // Dispatch SessionStart hook (best-effort, don't await)
  const { hooks } = await import('../hooks/registry.js');
  // Tracked (T13630): teardown settles it on the open handles; a failure is
  // recorded in the background ledger instead of being swallowed.
  trackBackgroundOp(
    hooks.dispatch('SessionStart', projectRoot, {
      timestamp: new Date().toISOString(),
      sessionId: session.id,
      name: params.name ?? session.name,
      // T12071: SessionStartPayload.scope is a STRING (and the Zod schema is
      // z.string()); `scope` here is a SessionScope object. Both handlers
      // ignore the field, so the object went unnoticed — but it would have
      // failed runtime validation and stringifies to "[object Object]".
      scope: scope.type,
      providerId: detectedProviderId ?? undefined,
    }),
  );

  // T1263: Append session_start journal entry (best-effort, tracked T13630)
  trackBackgroundOp(() =>
    import('./session-journal.js').then(async ({ appendSessionJournalEntry }) => {
      const { SESSION_JOURNAL_SCHEMA_VERSION } = await import(
        '@cleocode/contracts/session-journal.js'
      );
      const agentIdentifier =
        process.env.CLEO_AGENT_ID ?? process.env.CLAUDE_CODE_AGENT_ID ?? undefined;
      await appendSessionJournalEntry(projectRoot, {
        schemaVersion: SESSION_JOURNAL_SCHEMA_VERSION,
        timestamp: new Date().toISOString(),
        sessionId: session.id,
        eventType: 'session_start',
        agentIdentifier,
        providerId: detectedProviderId ?? undefined,
        scope: params.scope,
      });
    }),
  );

  // Attach _next progressive disclosure directives
  Object.assign(session, { _next: sessionStartNext() });

  return session;
}

/**
 * End a session.
 * Normalized Core signature: (projectRoot, params) → Result.
 * @task T1450
 */
export async function endSession(projectRoot: string, params: SessionEndParams): Promise<Session> {
  const accessor = await getTaskAccessor(projectRoot);
  // T14853: read only the target row. A whole-table read materialises every
  // session's debrief and handoff blob and exhausted the heap on large stores.
  const loadById = async (id: string): Promise<Session[]> => accessor.loadSessions({ id });

  // T12500: an explicit id, else the CALLER's bound session. The newest
  // active row is never the implicit target — from an unbound terminal it is
  // another agent's session. Unbound while a live session exists throws
  // E_SESSION_UNBOUND (ExitCode.SESSION_UNBOUND).
  let session: Session | undefined;
  if (params.sessionId) {
    session = (await loadById(params.sessionId)).find((s: Session) => s.id === params.sessionId);
  } else {
    // Adopters (an agent in a human's tab session) may not end it implicitly.
    const bound = await requireOwnedSessionForEnd(projectRoot);
    session = bound
      ? (await loadById(bound.id)).find((s: Session) => s.id === bound.id)
      : undefined;
  }

  if (!session) {
    throw new CleoError(ExitCode.SESSION_NOT_FOUND, 'No active session found', {
      fix: "Use 'cleo session list' to see available sessions",
    });
  }

  if (session.status !== 'active') {
    throw new CleoError(
      ExitCode.SESSION_NOT_FOUND,
      `Session ${session.id} is already ${session.status}`,
    );
  }

  // T9230 / ADR-070: Hard gate — Lead bypass detection at session end.
  // Refuse session end if role=lead, delegate_task_count=0, tasks_completed>0.
  // Override via CLEO_OWNER_OVERRIDE=1 (recorded to force-bypass.jsonl).
  const agentRole = process.env['CLEO_AGENT_ROLE'];
  const isLeadRole = agentRole === 'lead';
  if (isLeadRole) {
    const completedCount = session.tasksCompleted?.length ?? 0;
    if (completedCount > 0) {
      // Check audit for delegate_task calls only when there are completions
      const { queryAudit } = await import('../audit.js');
      const sessionEntries = await queryAudit({ sessionId: session.id });
      const delegateCount = sessionEntries.filter(
        (e) =>
          e.operation === 'delegate_task' ||
          (e.domain === 'orchestrate' && e.operation === 'spawn' && e.result.success),
      ).length;
      if (delegateCount === 0) {
        // T13790: only the owner (owner-marked session, own terminal) may override.
        const { resolveOwnerOverride } = await import('../security/owner-override-authority.js');
        const owner = await resolveOwnerOverride(projectRoot, {
          surface: 'session end (lead bypass)',
          sessionId: session.id,
        });
        if (!(owner.requested && owner.allowed)) {
          throw new LeadBypassDetectedError(completedCount, session.id);
        }
        // Override path: record to force-bypass.jsonl (best-effort)
        const overrideReason = process.env['CLEO_OWNER_OVERRIDE_REASON'] ?? 'no reason provided';
        try {
          const { appendFileSync, mkdirSync } = await import('node:fs');
          const { join, dirname } = await import('node:path');
          const bypassFile = join(projectRoot, '.cleo/audit/force-bypass.jsonl');
          mkdirSync(dirname(bypassFile), { recursive: true });
          appendFileSync(
            bypassFile,
            `${JSON.stringify({ timestamp: new Date().toISOString(), rule: 'T9230-lead-bypass', sessionId: session.id, reason: overrideReason, pid: process.pid })}\n`,
            { encoding: 'utf-8' },
          );
        } catch {
          /* audit write is best-effort */
        }
      }
    }
  }

  session.status = 'ended';
  session.endedAt = new Date().toISOString();

  const duration = Math.floor((Date.now() - new Date(session.startedAt).getTime()) / 1000);

  // Dispatch SessionEnd hook — await to ensure memory bridge refreshes before CLI exits
  const { hooks } = await import('../hooks/registry.js');
  await hooks
    .dispatch('SessionEnd', projectRoot, {
      timestamp: new Date().toISOString(),
      sessionId: session.id,
      duration,
      tasksCompleted: session.tasksCompleted || [],
    })
    .catch(() => {
      /* Hooks are best-effort */
    });

  // Bridge session data to brain.db as a 'session-summary' observation — await for CLI mode.
  // Also links the observation to all tasks completed/created via brain_task_observations.
  // T1615: enables cleo memory find queries to surface session context by task ID.
  const { bridgeSessionToMemory } = await import('./session-memory-bridge.js');
  await bridgeSessionToMemory(projectRoot, {
    sessionId: session.id,
    scope: session.scope.epicId ? `epic:${session.scope.epicId}` : session.scope.type,
    tasksCompleted: session.tasksCompleted || [],
    tasksCreated: session.tasksCreated || [],
    duration,
    note: params.note,
  }).catch(() => {
    /* Memory bridge is best-effort */
  });

  // NOTE: Do NOT clear grade mode env vars here — gradeSession() needs them
  // to query audit entries after the session ends. The caller (admin.grade handler
  // or sessionEnd engine) is responsible for cleanup after evaluation completes.

  if (params.note) {
    if (!session.notes) session.notes = [];
    session.notes.push(params.note);
  }

  // T14805: an explicit end stops the session's own worker process group, by the same
  // checks as a finished task's, before the write below gives its lease back (the lease
  // is what records the process). Never the caller's own group or ancestors. The raw
  // status writes (orphan/abandon sweeps, bulk saves in db-helpers) deliberately do not
  // signal: a session can be marked orphaned while its worker still works.
  try {
    const { endSessionWorker } = await import('../orchestrate/worker-finish.js');
    await endSessionWorker(session.id, projectRoot);
  } catch {
    // Best-effort: the lease is given back by the write below either way.
  }

  await accessor.upsertSingleSession(session);

  // T13425: free the worktree locks this session holds (never throws).
  const { releaseSessionWorktreeLocks } = await import('../spawn/worktree-lock-holder.js');
  releaseSessionWorktreeLocks(projectRoot, session.id);

  // T11639: best-effort mirror the ENDED session into the GLOBAL session_manifest
  // (status/endedAt now reflect the close). Swallows all errors — NEVER fails
  // session end (AC3). Fire-and-forget.
  // Tracked (T13630): teardown settles it on the open handles; a failure is
  // recorded in the background ledger instead of being swallowed.
  trackBackgroundOp(() =>
    import('./session-manifest-mirror.js').then(({ mirrorSessionToManifest }) =>
      mirrorSessionToManifest(projectRoot, session),
    ),
  );

  // T947 Step 2: close the matching llmtxt AgentSession (if any) and
  // persist the ContributionReceipt to `.cleo/audit/receipts.jsonl`.
  // Best-effort — failures NEVER block CLEO session teardown.
  const agentHandle = AGENT_SESSION_HANDLES.get(session.id);
  if (agentHandle) {
    AGENT_SESSION_HANDLES.delete(session.id);
    try {
      await closeAgentSession(agentHandle);
    } catch {
      /* AgentSession teardown is best-effort */
    }
  }

  // Direct memory bridge refresh AFTER session is saved to DB
  try {
    const { refreshMemoryBridge } = await import('../memory/memory-bridge.js');
    await refreshMemoryBridge(projectRoot);
  } catch {
    // best-effort
  }

  // T12508: request the snapshot LAST — after the session row is persisted as
  // ended and the memory bridge has written — so it holds the session's final
  // state. Same path as the CLI (`session/engine-ops.ts` sessionEnd): a
  // detached worker takes it, so this call does not wait. Never throws.
  const { requestSessionEndSnapshot } = await import('./session-end-snapshot.js');
  await requestSessionEndSnapshot(projectRoot);

  return session;
}

/**
 * Get current session status.
 * Normalized Core signature: (projectRoot, params) → Result.
 * @task T1450
 */
export async function sessionStatus(
  projectRoot: string,
  params: SessionStatusParams = {},
): Promise<Session | null> {
  if (params.sessionId !== undefined) {
    return typeof params.sessionId === 'string' && isValidSessionId(params.sessionId)
      ? getSession(params.sessionId, projectRoot)
      : null;
  }
  // T12500: the caller's BOUND session first. Only when unbound does this fall
  // back to the newest active row — acceptable here because every caller is
  // read-only (SDK `sessions.status()`, `status`) or an existence check
  // (session enforcement: "is ANY session active?"). Mutations never use it.
  const bound = (await resolveBoundSession(projectRoot))?.session;
  if (bound?.status === 'active') return bound;
  // T14853: only the active rows. This runs on EVERY mutation through session
  // enforcement; the old whole-table read pulled every ended session's
  // debrief/handoff JSON (780 MB on one store) and aborted `cleo add` with a
  // V8 OOM (exit 134) before it could report its validation error.
  const accessor = await getTaskAccessor(projectRoot);
  const sessions = await accessor.loadSessions({ status: 'active' });
  const active = sessions
    .filter((s: Session) => s.status === 'active')
    // get-active-session-allowed: read-only / existence fallback for an UNBOUND caller (see above)
    .sort(
      (a: Session, b: Session) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
    )[0];

  return active ?? null;
}

/**
 * Resume an existing session.
 * Normalized Core signature: (projectRoot, params) → Result.
 * @task T1450
 */
export async function resumeSession(
  projectRoot: string,
  params: SessionResumeParams,
): Promise<Session> {
  const accessor = await getTaskAccessor(projectRoot);
  // T14853: read only the target row (whole-table reads exhausted the heap).
  const sessions = await accessor.loadSessions({ id: params.sessionId });

  const session = sessions.find((s: Session) => s.id === params.sessionId);
  if (!session) {
    throw new CleoError(ExitCode.SESSION_NOT_FOUND, `Session not found: ${params.sessionId}`, {
      fix: "Use 'cleo session list' to see available sessions",
    });
  }

  if (session.status === 'active' || session.status === 'orphaned' || session.status === 'ended') {
    const { resumeAsHolder } = await import('./role-guard.js');
    await resumeAsHolder(projectRoot, accessor, session.id, async () => {
      if (session.status === 'active') return;
      session.status = 'active';
      session.endedAt = undefined;
      if (!session.notes) session.notes = [];
      session.notes.push(`Resumed at ${new Date().toISOString()}`);

      await accessor.upsertSingleSession(session);
    });
  }

  return session;
}

/**
 * The row limit a session list applies (T14888): undefined (no limit) for an
 * absent, 0 or non-numeric limit, and at least 1 otherwise. SQLite reads a
 * negative LIMIT as "no limit", so ?limit=-1 from an HTTP caller used to list
 * the whole table.
 *
 * @param limit - The limit a caller passed.
 * @returns A whole number of at least 1, or undefined for no limit.
 * @task T14888
 */
export function normalizeSessionListLimit(limit: number | null | undefined): number | undefined {
  if (typeof limit !== 'number' || Number.isNaN(limit) || limit === 0) return undefined;
  if (limit === Number.POSITIVE_INFINITY) return undefined;
  return Math.max(1, Math.floor(limit));
}

/**
 * List sessions with optional filtering.
 * Normalized Core signature: (projectRoot, params) → Result.
 * @task T1450
 */
export async function listSessions(
  projectRoot: string,
  params: SessionListParams,
): Promise<Session[]> {
  const accessor = await getTaskAccessor(projectRoot);
  // T14853/T14860/T14888: narrow, order and limit in SQL. A whole-table read
  // materialises every session's debrief and handoff JSON and exhausted the
  // heap on large stores; with a limit only the newest rows are ever read, and
  // an unlimited read is still ordered by the store (newest first, ties by id
  // descending), never sorted here.
  const limit = normalizeSessionListLimit(params.limit);
  const filter: SessionLoadFilter = {
    ...(params.status ? { status: params.status as Session['status'] } : {}),
    newestStarted: limit === undefined ? {} : { limit },
  };
  const sessions = (await accessor.loadSessions(filter)).filter(
    (s: Session) => !params.status || s.status === params.status,
  );

  // Attach _next progressive disclosure directives to each session
  for (const s of sessions) {
    Object.assign(s, { _next: sessionListItemNext(s.id) });
  }

  return sessions;
}

/**
 * Activity this recent always keeps a session, whatever `maxAgeDays` says
 * (T14690): `--max-age 0` must not orphan a session that is working now.
 */
export const GC_RECENT_ACTIVITY_MS = 60 * 60 * 1000;

/** Test seams and caller identity for {@link gcSessions}. */
export interface GcSessionsOptions {
  /** The calling session, never orphaned; resolved from the caller when omitted. */
  callerSessionId?: string | null;
  /** Clock override (tests). */
  now?: number;
  /** Process probe for worker records (tests). */
  isAlive?: (pid: number) => boolean;
}

/**
 * Sessions a live agent still runs (T14690): an open worker record naming the
 * session with a live pid, or an unexpired agent-session lease. Read-only.
 */
async function sessionsWithLiveAgent(
  records: readonly WorkerRecord[],
  now: number,
  isAlive: (pid: number) => boolean,
): Promise<Set<string>> {
  const live = new Set<string>();
  for (const worker of records) {
    if (
      worker.sessionId &&
      worker.stoppedAt === null &&
      worker.pid !== null &&
      isAlive(worker.pid)
    ) {
      live.add(worker.sessionId);
    }
  }
  const { AGENT_LEASE_MAX_LIFETIME_MS, readAgentLeasesForCleanup } = await import(
    '../resources/agent-lease.js'
  );
  for (const lease of readAgentLeasesForCleanup()) {
    const expires = Math.min(lease.expiresAtMs, lease.takenAtMs + AGENT_LEASE_MAX_LIFETIME_MS);
    if (lease.sessionId && expires > now) live.add(lease.sessionId);
  }
  return live;
}

/**
 * Sessions an agent still holds (T14690 · T14708), shared by `session gc
 * --workers` and `session end --stale`: `live-agent` for a live worker pid or
 * an unexpired agent lease ({@link sessionsWithLiveAgent}), `orca-custody` for
 * a session with an unreleased Orca dispatch (`orcaCustodySettled`). Read-only.
 *
 * @param projectRoot - Project root.
 * @param now - Clock, ms.
 * @param isAlive - Worker pid probe; defaults to `isPidAlive`.
 * @returns Session id to the reason an agent holds it.
 * @task T14996
 */
export async function sessionsHeldByAgents(
  projectRoot: string,
  now: number,
  isAlive?: (pid: number) => boolean,
): Promise<Map<string, 'live-agent' | 'orca-custody'>> {
  const { listWorkerRecords } = await import('../orchestrate/worker-records.js');
  const { orcaCustodySettled } = await import('./retire-worker-session.js');
  const records = await listWorkerRecords(projectRoot);
  const probe = isAlive ?? (await import('../store/pid-alive.js')).isPidAlive;
  const held = new Map<string, 'live-agent' | 'orca-custody'>();
  for (const id of await sessionsWithLiveAgent(records, now, probe)) held.set(id, 'live-agent');
  for (const r of records) {
    if (r.sessionId && !held.has(r.sessionId) && !orcaCustodySettled(r.sessionId, records)) {
      held.set(r.sessionId, 'orca-custody');
    }
  }
  return held;
}

/**
 * Garbage collect old sessions.
 * Marks orphaned the active sessions idle for longer than `maxAgeDays` —
 * measured from `lastActivity`, else `startedAt` (T12540) — unless they hold
 * a live claim lease (T12502), are the caller's own session, or were active
 * within {@link GC_RECENT_ACTIVITY_MS} (T14690). Orphaning releases the
 * session's worktree task locks and takes no backup snapshot. Removes
 * ended/orphaned sessions older than 30 days.
 *
 * `workers` narrows the sweep to spawned worker sessions (never a lead:
 * see {@link excludeLeadSessions}) whose worker pid and agent lease are gone
 * and whose Orca dispatches, if any, are released ({@link orcaCustodySettled}),
 * and removes nothing; `dryRun` writes nothing. A session launched outside
 * CLEO's worker records (a raw Orca worker-start) has no record to settle:
 * the idle bound and its expired claim lease are the evidence that its
 * terminal is gone.
 * Normalized Core signature: (projectRoot, params) → Result.
 * @task T1450
 * @task T14690
 */
export async function gcSessions(
  projectRoot: string,
  params: SessionGcParams,
  opts: GcSessionsOptions = {},
): Promise<SessionGcResult> {
  const accessor = await getTaskAccessor(projectRoot);
  const sessions = await readSessions(projectRoot, accessor);
  // Loaded on demand: keeps the gc path off every command's startup graph (gate 39).
  const { excludeLeadSessions, isSpawnedWorkerSession, orphanSessionsAndReleaseLocks } =
    await import('./retire-worker-session.js');
  const now = opts.now ?? Date.now();
  const maxAgeMs = Math.max((params.maxAgeDays ?? 1) * 24 * 60 * 60 * 1000, GC_RECENT_ACTIVITY_MS);
  let callerSessionId = opts.callerSessionId;
  if (callerSessionId === undefined) {
    try {
      callerSessionId = (await resolveBoundSession(projectRoot))?.session.id ?? null;
    } catch {
      callerSessionId = null;
    }
  }

  // T12502 — orphaning a session drops its task claims (release trigger). A
  // session whose claim lease is still live renewed it within one lease
  // length (every mutation it makes is a heartbeat), so it is working, not
  // abandoned, however long ago it started.
  // T12540 — idleness is measured from the session's last heartbeat
  // (`lastActivity`, refreshed by every bound mutation), falling back to
  // `startedAt` for a session that never beat.
  let stale = sessions.filter(
    (s: Session) =>
      s.status === 'active' &&
      s.id !== callerSessionId &&
      now - sessionLastSeenMs(s) > maxAgeMs &&
      (!params.workers || isSpawnedWorkerSession(s)),
  );
  const working = await sessionsHoldingLiveClaims(
    projectRoot,
    stale.map((s) => s.id),
    new Date(now).toISOString(),
  );
  stale = stale.filter((s) => !working.has(s.id));
  if (params.workers && stale.length > 0) {
    // A lead (spawned or not) is never a worker candidate.
    stale = await excludeLeadSessions(projectRoot, stale, sessions);
    // A live agent, or an Orca dispatch whose resources are not yet released,
    // keeps its session; only a settled session is swept.
    const held = await sessionsHeldByAgents(projectRoot, now, opts.isAlive);
    stale = stale.filter((s) => !held.has(s.id));
  }
  const orphaned = stale.map((s) => s.id);

  // Remove very old ended/orphaned sessions (> 30 days); never in a worker sweep.
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  const removed = params.workers
    ? []
    : sessions
        .filter((s: Session) => {
          if (s.status === 'active') return false;
          const endedAt = s.endedAt
            ? new Date(s.endedAt).getTime()
            : new Date(s.startedAt).getTime();
          return now - endedAt > thirtyDaysMs;
        })
        .map((s) => s.id);

  if (params.dryRun) return { orphaned, removed, locksReleased: [], dryRun: true };

  const locksReleased = await orphanSessionsAndReleaseLocks(projectRoot, stale);
  for (const id of removed) {
    await accessor.removeSingleSession(id);
  }

  return { orphaned, removed, locksReleased };
}

/** Test seams and caller identity for {@link endStaleSessions}. */
export interface EndStaleSessionsOptions extends GcSessionsOptions {
  /** Backup request for the batch (tests); defaults to the session-end snapshot. */
  requestBackup?: (projectRoot: string) => Promise<unknown>;
  /** Process-key liveness probe (tests); defaults to `isBindingProcessLive`. */
  isHarnessLive?: (bindingKey: string) => boolean;
  /** Single-session writer (tests); defaults to the task accessor's upsert. */
  writeSession?: (session: Session) => Promise<void>;
}

/**
 * Bulk-end stale sessions (T14708): `cleo session end --stale <age>`.
 *
 * Selects every active session idle — from `lastActivity`, else `startedAt` —
 * for longer than `staleAgeMs` (never under {@link GC_RECENT_ACTIVITY_MS}),
 * and keeps the caller's own session, a session holding a live claim lease,
 * one a live agent still runs (a live worker pid or an unexpired agent lease),
 * one with an unreleased Orca dispatch (the filter `session gc --workers`
 * uses), one bound to a harness or shell process still running with its
 * recorded start time, and one whose terminal binding records no process (a
 * provider session id such as `CLAUDE_CODE_SESSION_ID`, a pane or tab key):
 * a session is ended only when every binding is proven dead or it has none.
 * Unlike `session gc` it marks the
 * sessions `ended` and deletes nothing. With `apply` it ends each one (terminal
 * bindings dropped, worktree locks released) and requests ONE backup snapshot
 * for the whole batch, not one per session; without `apply` it writes nothing.
 * A write that fails stops the batch: `failed` names that session, `ended`
 * lists the ones ended before it, and the backup is still requested.
 *
 * @param projectRoot - Project root.
 * @param params - The age as given (`stale`), its length in ms, and `apply`.
 * @param opts - Caller identity and test seams.
 * @returns The ended (or would-end) sessions, the kept ones and why.
 * @task T14708
 */
export async function endStaleSessions(
  projectRoot: string,
  params: { stale: string; staleAgeMs: number; apply?: boolean },
  opts: EndStaleSessionsOptions = {},
): Promise<SessionEndStaleResult> {
  const accessor = await getTaskAccessor(projectRoot);
  // T14853: only active rows can go stale; never read the whole table.
  const sessions = await accessor.loadSessions({ status: 'active' });
  const now = opts.now ?? Date.now();
  const maxAgeMs = Math.max(params.staleAgeMs, GC_RECENT_ACTIVITY_MS);
  let callerSessionId = opts.callerSessionId;
  if (callerSessionId === undefined) {
    try {
      callerSessionId = (await resolveBoundSession(projectRoot))?.session.id ?? null;
    } catch {
      callerSessionId = null;
    }
  }

  const active = sessions.filter((s: Session) => s.status === 'active');
  const idle = active.filter((s) => now - sessionLastSeenMs(s) > maxAgeMs);
  const working = await sessionsHoldingLiveClaims(
    projectRoot,
    idle.map((s) => s.id),
    new Date(now).toISOString(),
  );
  const byAgent = await sessionsHeldByAgents(projectRoot, now, opts.isAlive);
  const byBinding = await sessionsHeldByBindings(
    idle.map((s) => s.id),
    projectRoot,
    opts.isHarnessLive,
  );

  const excluded: Array<{ sessionId: string; reason: SessionEndStaleExclusion }> = [];
  const stale: Session[] = [];
  for (const s of idle) {
    const reason: SessionEndStaleExclusion | null =
      s.id === callerSessionId
        ? 'caller'
        : working.has(s.id)
          ? 'live-claim'
          : (byAgent.get(s.id) ?? byBinding.get(s.id) ?? null);
    if (reason) excluded.push({ sessionId: s.id, reason });
    else stale.push(s);
  }
  const result: SessionEndStaleResult = {
    stale: params.stale,
    ended: stale.map((s) => s.id),
    excluded,
    recent: active.length - idle.length,
    locksReleased: [],
    backupRequested: false,
    dryRun: !params.apply,
  };
  if (!params.apply || stale.length === 0) return result;

  const { releaseSessionWorktreeLocks } = await import('../spawn/worktree-lock-holder.js');
  // T14776 AC3: stale (lease-expired) sessions keep the locks of worktrees with unsaved work.
  const { findUnsavedTaskWork } = await import('../worktree/unsaved-gate.js');
  const keepUnsaved = (taskId: string) => findUnsavedTaskWork(projectRoot, taskId);
  const endedAt = new Date(now).toISOString();
  const writeSession = opts.writeSession ?? ((row: Session) => accessor.upsertSingleSession(row));
  result.ended = [];
  for (const s of stale) {
    try {
      await writeSession({ ...s, status: 'ended', endedAt });
    } catch (err) {
      result.failed = { sessionId: s.id, message: (err as Error).message ?? String(err) };
      break;
    }
    result.ended.push(s.id);
    try {
      await unbindSessionTerminals(s.id, projectRoot);
    } catch {
      // Best-effort: resolution ignores bindings to non-active sessions anyway.
    }
    result.locksReleased.push(...releaseSessionWorktreeLocks(projectRoot, s.id, { keepUnsaved }));
  }
  if (opts.requestBackup) {
    const raw = await opts.requestBackup(projectRoot);
    result.backupRequested = true;
    result.backup = normalizeStaleBackupOutcome(raw);
    return result;
  }
  const [{ snapshotAfterSessionEnd }, { describeSnapshotMiss }] = await Promise.all([
    import('./session-end-snapshot.js'),
    import('../store/snapshot-gate.js'),
  ]);
  const gate = await snapshotAfterSessionEnd(projectRoot, { alwaysSnapshot: true });
  result.backupRequested = true;
  result.backup = gateResultToStaleBackup(gate, describeSnapshotMiss);
  return result;
}

/** Translate a {@link SnapshotGateResult} into a {@link SessionEndStaleBackup} (T15879). */
function gateResultToStaleBackup(
  gate: import('../store/snapshot-gate.js').SnapshotGateResult | null,
  describeMiss: (r: import('../store/snapshot-gate.js').SnapshotGateResult | null) => string | null,
): SessionEndStaleBackup {
  const primary = gate?.files?.[0];
  if (primary) {
    return { status: 'written', path: primary.path, bytes: primary.bytes };
  }
  const miss = describeMiss(gate);
  if (gate === null || gate.failed.length > 0 || gate.skipped === 'lock-timeout') {
    return { status: 'failed', reason: miss ?? 'batch backup failed before writing a snapshot' };
  }
  return {
    status: 'skipped',
    reason:
      miss ??
      (gate.skipped
        ? `batch backup skipped (${gate.skipped})`
        : 'no project database snapshot was written'),
  };
}

/** Coerce an injected `requestBackup` return value into a {@link SessionEndStaleBackup} (T15879). */
function normalizeStaleBackupOutcome(raw: unknown): SessionEndStaleBackup {
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (obj.status === 'written' || obj.status === 'skipped' || obj.status === 'failed') {
      return {
        status: obj.status,
        ...(typeof obj.path === 'string' ? { path: obj.path } : {}),
        ...(typeof obj.bytes === 'number' ? { bytes: obj.bytes } : {}),
        ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
      };
    }
    if (Array.isArray(obj.files) && obj.files.length > 0) {
      const first = obj.files[0] as Record<string, unknown> | undefined;
      if (first && typeof first.path === 'string' && typeof first.bytes === 'number') {
        return { status: 'written', path: first.path, bytes: first.bytes };
      }
    }
    if (typeof obj.skipped === 'string') {
      return { status: 'skipped', reason: `batch backup skipped (${obj.skipped})` };
    }
  }
  return { status: 'skipped', reason: 'backup handler returned no snapshot path' };
}

export type {
  AgentSessionAdapterOptions,
  AgentSessionHandle,
  WrappedResult,
} from './agent-session-adapter.js';
export {
  closeAgentSession,
  getReceiptsAuditPath,
  openAgentSession,
  wrapWithAgentSession,
} from './agent-session-adapter.js';
export { recordAssumption } from './assumptions.js';
export type {
  BriefingBlockedTask,
  BriefingBug,
  BriefingEpic,
  BriefingOptions,
  BriefingTask,
  CurrentTaskInfo,
  LastSessionInfo,
  PipelineStageInfo,
  SessionBriefing,
} from './briefing.js';
export { computeBriefing } from './briefing.js';
// T11640 — daemon connection-scoped session handle (EP-SESSION-MANIFEST · epic T11638)
export type { ConnectionHandleContext } from './connection-session-handle.js';
export {
  bindConnectionSession,
  connectionRegistrySize,
  getConnectionSessionId,
  getCurrentConnectionSessionId,
  resetConnectionSessionRegistry,
  runWithConnectionHandle,
  unbindConnectionSession,
} from './connection-session-handle.js';
export { getDecisionLog, recordDecision } from './decisions.js';
export type {
  DetectSessionDriftOptions,
  DriftAuditEntry,
  DriftReport,
} from './drift-watchdog.js';
export {
  DEFAULT_PIVOT_THRESHOLD,
  DRIFT_WATCHDOG_INTERVAL_DEFAULT_SEC,
  DRIFT_WATCHDOG_INTERVAL_ENV,
  detectSessionDrift,
  GLOBAL_AUDIT_RELPATH,
  getDriftWatchdogIntervalSec,
  LOCAL_AUDIT_RELPATH,
  resolveDriftAuditPath,
} from './drift-watchdog.js';
export type { FindSessionsParams, MinimalSessionRecord } from './find.js';
export { findSessions } from './find.js';
// T11345 — per-session focus_state keying (single SSoT helper)
export type {
  FocusStateMetaAccessor,
  LiveFocus,
  LiveFocusAccessor,
} from './focus-state-store.js';
export {
  focusSessionIdFromRead,
  focusStateKey,
  LEGACY_FOCUS_STATE_KEY,
  readFocusState,
  readLiveFocus,
  releaseLegacyPointer,
  resolveFocusSessionId,
  writeFocusState,
} from './focus-state-store.js';
export type {
  ComputeDebriefOptions,
  ComputeHandoffOptions,
  DebriefData,
  DebriefDecision,
  GitState,
  HandoffData,
} from './handoff.js';
export {
  computeDebrief,
  computeHandoff,
  getHandoff,
  getLastHandoff,
  persistHandoff,
  sessionHandoffShow,
} from './handoff.js';
export type { HandoffMarkdownContext } from './handoff-markdown.js';
export { emitHandoffMarkdown, renderHandoffMarkdown } from './handoff-markdown.js';
export { archiveSessions } from './session-archive.js';
export { cleanupSessions } from './session-cleanup.js';
export type { ContextDriftResult } from './session-drift.js';
export { getContextDrift } from './session-drift.js';
export type { SessionHistoryEntry, SessionHistoryParams } from './session-history.js';
export { getSessionHistory } from './session-history.js';
// T9975 / T11344 — env-precedence session + agent resolution
// T11629 — fork-tree PARENT session resolution (supervisor-stamped)
export {
  CANONICAL_SESSION_ENV_KEY,
  PARENT_SESSION_ENV_KEY,
  resolveAgentIdFromEnv,
  resolveParentSessionIdFromEnv,
  resolveSessionIdFromEnv,
  SESSION_ENV_KEY_PRECEDENCE,
} from './session-id.js';
// T11639 — GLOBAL session_manifest mirror (EP-SESSION-MANIFEST · epic T11638)
export {
  ensureGlobalSignaldockDb,
  mirrorSessionToManifest,
  readSessionManifestRow,
  reconcileSessionManifestOnStart,
  resolveGlobalManifestDbPath,
} from './session-manifest-mirror.js';
export type { SessionBridgeData, SessionBridgeResult } from './session-memory-bridge.js';
export { bridgeSessionToMemory } from './session-memory-bridge.js';
// T14856: session-payload-archive is reached through the '@cleocode/core/sessions/*'
// subpath, not re-exported here, so CLI startup does not load it (gate 39).
// Re-export extended session modules (engine-compatible)
export { showSession } from './session-show.js';
export type { SessionStatsResult } from './session-stats.js';
export { getSessionStats } from './session-stats.js';
export { suspendSession } from './session-suspend.js';
export { switchSession } from './session-switch.js';
export { SessionView } from './session-view.js';
export type {
  AssumptionRecord,
  DecisionRecord,
  TaskWorkStateExt,
} from './types.js';
