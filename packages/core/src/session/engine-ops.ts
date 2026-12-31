/**
 * Session Engine Operations — business logic layer.
 *
 * Contains all session domain logic migrated from
 * `packages/cleo/src/dispatch/engines/session-engine.ts` (ENG-MIG-6 / T1573).
 *
 * Each exported function returns `EngineResult` and is importable from
 * `@cleocode/core/internal` so the CLI dispatch layer can call them without
 * any intermediate engine file.
 *
 * @task T1573 — ENG-MIG-6
 * @epic T1566
 */

import { existsSync } from 'node:fs';
import type {
  DataAccessor,
  ResumeSavedStates,
  ResumeSummary,
  Session,
  SessionContinuation,
  SessionCountFilter,
  SessionEndInputs,
  SessionEndMailbox,
  SessionEndParams,
  SessionEndRearmJob,
  SessionEndResult,
  SessionEndSaved,
  SessionEndStaleResult,
  SessionEndStep,
  SessionGcParams,
  SessionGcResult,
  SessionJournalMemorySummary,
  SessionResumeResult,
  SessionStartWarnings,
  SessionSummaryInput,
  TaskWorkState,
} from '@cleocode/contracts';
import type { GlobalInstructionRefreshReport } from '@cleocode/contracts/caamp-markers';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { SESSION_JOURNAL_SCHEMA_VERSION } from '@cleocode/contracts/session-journal.js';
import type { LAFSPage } from '@cleocode/lafs';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult, exodusRefusalToEngineResult } from '../errors-to-engine.js';
import type { SessionMemoryResult } from '../memory/session-memory.js';
import { pushWarning } from '../output.js';
import { createPage } from '../pagination.js';
import { type ContextInjectionData, injectContext } from '../sessions/context-inject.js';
import {
  readFocusState,
  resolveFocusSessionId,
  staleFocusWarning,
  writeFocusState,
} from '../sessions/focus-state-store.js';
import {
  historicalAction,
  parseHistoricalDebrief,
  readSessionHandoff,
} from '../sessions/handoff.js';
import {
  archiveSessions,
  cleanupSessions,
  computeBriefing,
  computeDebrief,
  computeHandoff,
  type DebriefData,
  type DecisionRecord,
  endStaleSessions,
  type FindSessionsParams,
  findSessions,
  gcSessions,
  getContextDrift,
  getDecisionLog,
  getLastHandoff,
  getSessionHistory,
  getSessionStats,
  type HandoffData,
  type MinimalSessionRecord,
  parseScope,
  persistHandoff,
  recordAssumption,
  recordDecision,
  type SessionBriefing,
  showSession,
  suspendSession,
  switchSession,
} from '../sessions/index.js';
import type { OpenMailbox, SessionMailboxClaim } from '../sessions/session-end-release.js';
import { generateSessionId } from '../sessions/session-id.js';
import { appendSessionJournalEntry } from '../sessions/session-journal.js';
import { resolveTerminalKeys, type TerminalKeyKind } from '../sessions/terminal-identity.js';
import { trackBackgroundOp } from '../store/background-ops.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  bindCallingTerminal,
  bindStartedSession,
  callerMayTake,
  checkSessionSelection,
  commitSessionEnd,
  earlierProgramSessions,
  elsewhereAdvice,
  findNewestEndedSession,
  findSessionStartConflicts,
  getSession,
  hasActiveSession,
  hasEndInputs,
  isStillSilent,
  leadSessionFix,
  linkSessionSuccessor,
  readSessionEnd,
  recordSilentHolders,
  refuseAmbiguousHarness,
  resolveBoundSession,
  resolveHarnessParent,
  SESSION_UNBOUND_ALTERNATIVES,
  type SessionBindingSource,
  type SessionEndCommitted,
  type SessionStartConflicts,
  type SilentHolders,
  savedSessionEndKey,
  sessionAdoptedEndMessage,
  sessionOrigin,
  sessionUnboundFix,
  sessionUnboundMessage,
  startOwnSession,
  unbindSessionTerminals,
} from '../store/session-store.js';
import { getDbPath, hasSavedRecords } from '../store/sqlite.js';
import {
  getTaskHistory,
  type StartTaskOptions,
  startTask,
  stopTask,
  type TaskWorkHistoryEntry,
} from '../task-work/index.js';

/**
 * Map a caught session read/write error, keeping every typed error as it is.
 *
 * T14856: the session list/find/resume/history/cleanup catches relabelled every
 * non-migration error as E_NOT_INITIALIZED "Task database not initialized",
 * and the show/adopt/suspend catches kept the message but replaced the code.
 * A heap-pressure refusal (E_HEAP_PRESSURE) therefore never reached the agent
 * with its code or its archive fix. A CleoError now keeps its own codeName
 * (or LAFS code), message, exit code and fix.
 *
 * @internal
 * @task T14856
 */
function typedSessionError<T>(
  err: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): EngineResult<T> {
  if (err instanceof CleoError)
    return cleoErrorToEngineResult<T>(err, fallbackCode, fallbackMessage);
  const refusal = exodusRefusalToEngineResult<T>(err);
  if (refusal !== null) return refusal;
  if (fallbackCode === 'E_NOT_INITIALIZED' && fallbackMessage === 'Task database not initialized') {
    // @sync-invariant none:local-only reports a failed session read as not-initialized; no session is written
    return engineError<T>(fallbackCode, fallbackMessage);
  }
  return toEngineError<T>(err, fallbackCode, fallbackMessage);
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

/**
 * Convert any caught CleoError-like value into a failed EngineResult,
 * forwarding its rich fields (fix, details, alternatives) when available.
 *
 * @internal
 */
function toEngineError<T>(
  err: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): EngineResult<T> {
  if (typeof err === 'string') return engineError<T>(fallbackCode, err);
  if (err === null || typeof err !== 'object') return engineError<T>(fallbackCode, String(err));
  // T14856: a CleoError keeps its own codeName (E_HEAP_PRESSURE, ...) and exit code.
  if (err instanceof CleoError)
    return cleoErrorToEngineResult<T>(err, fallbackCode, fallbackMessage);

  const e = err as {
    code?: number;
    message?: string;
    fix?: string;
    details?: Record<string, unknown>;
    alternatives?: Array<{ action: string; command: string }>;
  };

  // Map numeric CleoError exit codes to string codes where straightforward.
  // For unrecognised codes fall back to the provided fallbackCode.
  // T12500: an unbound caller must see E_SESSION_UNBOUND, not the fallback.
  // T12502: a claim refusal keeps its typed code and exit code (35).
  const code =
    e.code === ExitCode.SESSION_UNBOUND
      ? 'E_SESSION_UNBOUND'
      : e.code === ExitCode.SESSION_AMBIGUOUS
        ? 'E_SESSION_AMBIGUOUS'
        : e.code === ExitCode.TASK_CLAIMED
          ? 'E_TASK_CLAIMED'
          : fallbackCode;
  const message = e.message ?? fallbackMessage;
  return engineError<T>(code, message, {
    ...(e.code === ExitCode.TASK_CLAIMED && { exitCode: ExitCode.TASK_CLAIMED }),
    ...(e.fix !== undefined && { fix: e.fix }),
    ...(e.details !== undefined && { details: e.details }),
    ...(e.alternatives !== undefined && { alternatives: e.alternatives }),
  });
}

// ---------------------------------------------------------------------------
// Query ops
// ---------------------------------------------------------------------------

/** Default limit for sessionList when none is provided. */
const SESSION_LIST_DEFAULT_LIMIT = 10;

/**
 * A page larger than this is read without each session's debrief and handoff
 * blobs (T14888). `--limit 0` used to load every blob and died building a
 * multi-gigabyte JSON string ("Invalid string length"); the blobs stay on
 * `session show`. A page this small or smaller is returned in full, as before.
 */
const SESSION_LIST_LEAN_ABOVE = 50;

// sessionStatus lives in `./status-op.js`, a leaf: this module loads the
// sessions barrel and task-work (hook registrations), which `cleo session
// status` does not need (T13126).
export { sessionStatus } from './status-op.js';

/**
 * How `session start` reached its caller (T14869): the identity keys now
 * bound to the new session, and an env export only when none is.
 */
export interface SessionStartBinding {
  /**
   * Kinds of the caller's keys bound to the session, most specific first
   * (`worktree`, `provider`, `terminal`, …). Later `cleo` calls from the same
   * worktree / harness / terminal resolve the session with no env.
   */
  boundTo: TerminalKeyKind[];
  /**
   * `export CLEO_SESSION_ID=<id>`, present only when {@link boundTo} is empty:
   * nothing identifies the caller, so its later calls must name the session.
   */
  exportCommand?: string;
}

type SessionResumeBinding = SessionStartBinding & Pick<SessionResumeResult, 'focusClaim'>;

/** Report the new binding and read the remembered task's lease without acquiring it. */
async function resumeBinding(
  projectRoot: string,
  session: Session,
  boundTo: TerminalKeyKind[],
): Promise<SessionResumeBinding> {
  const binding: SessionResumeBinding = {
    boundTo,
    ...(boundTo.length === 0 ? { exportCommand: `export CLEO_SESSION_ID=${session.id}` } : {}),
  };
  const taskId = session.taskWork?.taskId;
  if (!taskId) return binding;

  const check = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(taskId)
    ? `cleo claim show ${taskId}`
    : 'cleo claim show <taskId>';
  const observation = await import('../tasks/engine-wrap-ops.js')
    .then(({ taskClaimShow }) => taskClaimShow(projectRoot, { taskId }))
    .catch(() => null);
  const lease = observation?.success ? observation.data : null;
  // Explicit adoption can target a different session from the one bound to the caller.
  const state =
    lease?.live && lease.claim?.sessionId !== session.id
      ? 'other'
      : (lease?.callerState ?? 'unknown');
  return { ...binding, focusClaim: { taskId, state, check } };
}

/**
 * Rebind the calling shell's env to a specific session (T9975).
 *
 * Returns a shell export command that the caller should eval in its shell.
 * This is the recommended approach for multi-agent handoffs: agent B calls
 * `cleo session adopt <id>` to start working in the context of agent A's
 * session without restarting it.
 *
 * The session must exist and be active. The caller is responsible for
 * printing and evaluating the returned `exportCommand`.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Session ID to adopt
 * @returns EngineResult with exportCommand and sessionId
 *
 * @task T9975
 */
export async function sessionAdopt(
  projectRoot: string,
  sessionId: string,
): Promise<EngineResult<{ sessionId: string; exportCommand: string; envVar: 'CLEO_SESSION_ID' }>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const sessions = await accessor.loadSessions();
    const session = sessions.find((s: Session) => s.id === sessionId);

    if (!session) {
      return engineError(
        'E_NOT_FOUND',
        `Session '${sessionId}' not found. Use 'cleo session list --all' to see available sessions.`,
      );
    }

    if (session.status !== 'active') {
      return engineError(
        'E_SESSION_NOT_FOUND',
        `Session '${sessionId}' is ${session.status}, not active. Only active sessions can be adopted.`,
        { details: { sessionId, status: session.status } },
      );
    }

    const { assertSessionHolder } = await import('../sessions/role-guard.js');
    await assertSessionHolder(projectRoot, sessionId);
    const exportCommand = `export CLEO_SESSION_ID=${sessionId}`;
    return engineSuccess({ sessionId, exportCommand, envVar: 'CLEO_SESSION_ID' as const });
  } catch (err: unknown) {
    return typedSessionError(err, 'E_INTERNAL', 'Failed to adopt session');
  }
}

/**
 * List sessions with budget enforcement.
 *
 * Defaults to 10 results when no explicit limit is provided to protect
 * agent context budgets. Includes `_meta.truncated` and `_meta.total`
 * so agents know when the result set was capped.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Optional filter and pagination parameters
 * @returns EngineResult with sessions array, total, filtered count, and truncation metadata
 *
 * @task T1573
 */
export async function sessionList(
  projectRoot: string,
  params?: { active?: boolean; status?: string; limit?: number; offset?: number; all?: boolean },
): Promise<
  EngineResult<{
    sessions: Session[];
    total: number;
    filtered: number;
    _meta: { truncated: boolean; total: number; lean?: true };
  }>
> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    // T14860: the filter, the counts, the ordering and the page all run in SQL.
    // Loading every row (debrief and handoff JSON included) and slicing after
    // exhausted the heap on a 3 GB store, the same failure T14853 fixed for add.
    const rowFilter: SessionCountFilter = params?.status
      ? { status: params.status as Session['status'] }
      : params?.active === true
        ? { status: 'active' }
        : params?.active === false
          ? { excludeStatus: 'active' }
          : {};
    const total = await accessor.countSessions();
    const filtered =
      Object.keys(rowFilter).length === 0 ? total : await accessor.countSessions(rowFilter);
    // T12308: `--limit 0` means EVERY match on `list` and `find` (the CLI
    // output contract, fixed for tasks in gh#1302). This guard read `0` as
    // falsy and silently substituted the 10-row default, so the one documented
    // way to enumerate returned a page — which is how 70 leaked active
    // sessions stayed invisible while `session start` refused, one id at a
    // time, to say how many there were.
    const requested = typeof params?.limit === 'number' ? params.limit : undefined;
    const limit =
      requested === 0
        ? Math.max(filtered, 1)
        : requested !== undefined && requested > 0
          ? requested
          : SESSION_LIST_DEFAULT_LIMIT;
    const offset = typeof params?.offset === 'number' && params.offset > 0 ? params.offset : 0;
    // T14888: a big page (limit 0, or a limit past the threshold) leaves the blobs out.
    const lean = Math.min(limit, filtered) > SESSION_LIST_LEAN_ABOVE;
    const pageSessions =
      filtered === 0
        ? []
        : await accessor.loadSessions({
            ...rowFilter,
            newestStarted: { limit, offset },
            ...(lean ? { lean: true } : {}),
          });
    const page: LAFSPage =
      filtered === 0 ? { mode: 'none' } : createPage({ total: filtered, limit, offset });
    const truncated = filtered !== pageSessions.length || offset > 0;

    return {
      success: true,
      data: {
        sessions: pageSessions,
        total,
        filtered,
        _meta: { truncated, total: filtered, ...(lean ? { lean: true as const } : {}) },
      },
      page,
    };
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Lightweight session discovery — returns minimal session records.
 *
 * Optimized for low context cost. Returns only essential fields (ID, status,
 * scope, timestamps) without full session details.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Optional search parameters
 * @returns EngineResult with array of minimal session records
 *
 * @task T1573
 */
export async function sessionFind(
  projectRoot: string,
  params?: FindSessionsParams,
): Promise<EngineResult<MinimalSessionRecord[]>> {
  try {
    const result = await findSessions(projectRoot, params);
    return engineSuccess(result);
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Show a specific session by ID.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Session identifier to look up
 * @returns EngineResult with the full Session record
 *
 * @task T1573
 */
export async function sessionShow(
  projectRoot: string,
  sessionId: string,
): Promise<EngineResult<Session>> {
  try {
    const result = await showSession(projectRoot, { sessionId });
    return engineSuccess(result);
  } catch (err: unknown) {
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Session not initialized');
  }
}

// taskCurrentGet lives in `./task-current.js`, a leaf: this module imports the
// sessions barrel and task-work, which register the hook handlers at load, and
// `cleo current` needs neither (T13126).
export { taskCurrentGet } from './task-current.js';

/**
 * Start working on a specific task.
 *
 * @param projectRoot - Absolute path to the project root
 * @param taskId - Task ID to start working on
 * @param options - Claim overrides: `takeOver` (expired lease or dead holder), `forceClaim` (live lease)
 * @returns EngineResult with taskId, previousTask and the claim lease held
 *
 * @task T1573
 * @task T12502
 */
export async function taskStart(
  projectRoot: string,
  taskId: string,
  options: StartTaskOptions = {},
): Promise<
  EngineResult<
    Pick<
      import('../task-work/index.js').TaskStartResult,
      'taskId' | 'previousTask' | 'knowledgeCoverage' | 'claim'
    >
  >
> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const result = await startTask(taskId, projectRoot, accessor, options);
    return engineSuccess({
      taskId: result.taskId,
      previousTask: result.previousTask,
      knowledgeCoverage: result.knowledgeCoverage,
      claim: result.claim,
    });
  } catch (err: unknown) {
    return toEngineError(err, 'E_NOT_INITIALIZED', 'Failed to start task');
  }
}

/**
 * Stop working on the current task.
 *
 * @param projectRoot - Absolute path to the project root
 * @returns EngineResult with cleared flag and previousTask
 *
 * @task T1573
 */
export async function taskStop(
  projectRoot: string,
): Promise<EngineResult<{ cleared: boolean; previousTask: string | null }>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    // T12501: resolve the caller's session from the project root, not the
    // process cwd, and surface a refusal (E_SESSION_UNBOUND) as itself.
    const result = await stopTask(projectRoot, accessor);
    return engineSuccess({ cleared: true, previousTask: result.previousTask });
  } catch (err) {
    return toEngineError(err, 'E_NOT_INITIALIZED', 'Failed to stop task');
  }
}

/**
 * Get task work history from session notes.
 *
 * @param projectRoot - Absolute path to the project root
 * @returns EngineResult with history entries and count
 *
 * @task T1573
 */
export async function taskWorkHistory(
  projectRoot: string,
): Promise<EngineResult<{ history: TaskWorkHistoryEntry[]; count: number }>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const history = await getTaskHistory(projectRoot, accessor);
    return engineSuccess({ history, count: history.length });
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return (
      exodusRefusalToEngineResult(err) ??
      engineError('E_NOT_INITIALIZED', 'Task database not initialized')
    );
  }
}

// ---------------------------------------------------------------------------
// Session lifecycle ops
// ---------------------------------------------------------------------------

/** Wording of the identity that holds the caller's session, per binding tier (T12530). */
const HELD_VIA_LABEL: Readonly<Record<SessionBindingSource, string>> = {
  terminal: 'This terminal',
  env: 'This process (its session environment variable)',
  connection: 'This daemon connection',
};

/**
 * Build the `E_SESSION_CONFLICT` refusal for `session start` (T9975 · T12308 · T12530).
 *
 * - **held**: the caller already owns an active session (same terminal key, env
 *   or connection identity). It is the caller's own, so ending it is safe advice.
 * - **agent handle**: an active session already carries the requested handle.
 * - **unowned**: active sessions no terminal binding names. They may be the
 *   caller's own or another agent's, so the advice never says "end it"; past
 *   one it names the count and `session gc` (T12308).
 *
 * @param held - The session the caller owns, when that is what blocks.
 * @param blocking - Every blocking session, `held` first (never empty).
 * @param activeCount - Every active session in the project (reported as
 *   `activeSessionCount`; drives the `session gc` hint).
 * @param agentHandle - The `--agent` handle the start asked for, if any.
 * @returns The engine error envelope.
 * @task T12530
 */
async function sessionStartConflictError(
  held: SessionStartConflicts['held'],
  blocking: readonly Session[],
  activeCount: number,
  agentHandle: string | undefined,
  projectRoot: string,
): Promise<EngineResult<Session & SessionStartWarnings & SessionStartBinding>> {
  const counts = { activeSessionCount: activeCount, blockingSessionCount: blocking.length };
  if (held) {
    const id = held.session.id;
    return engineError(
      'E_SESSION_CONFLICT',
      `${HELD_VIA_LABEL[held.via]} already has an active session (${id}); a second ` +
        `session started here would take over its binding. Keep working in it, end it ` +
        `first with 'cleo session end', or start another alongside it with '--agent <handle>'.`,
      {
        fix: `Continue in ${id}, or run 'cleo session end' and then start a new session.`,
        details: { activeSessionId: id, ...counts, heldVia: held.via },
      },
    );
  }
  const conflictId = blocking[0]?.id ?? 'unknown';
  const mine = blocking[0] ? await callerMayTake(blocking[0], projectRoot) : null;
  // The name itself is taken, so `--agent <handle>` is what just failed: name what works.
  if (agentHandle) {
    const { shellQuote } = await import('../lib/shell-quote.js');
    const end = `cleo session end --session ${conflictId}`;
    // @sync-invariant none:local-only Sessions are machine-local; a name conflict stops a start here only.
    return engineError(
      'E_SESSION_CONFLICT',
      `Agent '${agentHandle}' already has an active session (${conflictId}).`,
      {
        fix: mine
          ? `Run 'cleo session resume ${conflictId}' to continue in it, or replace it: ` +
            `run '${mine === 'end' ? end : `cleo session resume ${conflictId} && ${end}`}', then 'cleo session start --agent ${shellQuote(agentHandle)}'. ` +
            'If another agent runs under that name, start with a different --agent name.'
          : `${(blocking[0] && (await elsewhereAdvice(blocking[0], projectRoot))) || 'It belongs to another conversation, which may still be running. '}To work separately, ${await startOwnSession()}`,
        details: { activeSessionId: conflictId, ...counts },
      },
    );
  }
  // T12500 review: never advise ending the blocker — from a second agent that
  // is a scripted way to end SOMEONE ELSE's session. Lead with starting your
  // own (`--agent`) or adopting it if it really is yours.
  const own =
    ` Start your own session alongside it with '--agent <handle>'` +
    (mine ? `, or, if it is yours, bind it here with 'cleo session resume ${conflictId}'.` : '.');
  // T12308: sessions leak active — an agent that crashes never ends its own.
  // Past one, name the count and `session gc` instead of a per-session drain.
  const bulk =
    activeCount > 1
      ? ` ${activeCount} sessions are currently active. Stale ones (older than a day) can be ` +
        `cleared with 'cleo session gc --max-age 1'; list them with ` +
        `'cleo session list --status active --limit ${activeCount}'.`
      : '';
  return engineError(
    'E_SESSION_CONFLICT',
    `An active session already exists (${conflictId}).${own}${bulk}`,
    {
      fix:
        `To work in a session of your own, ${await startOwnSession()} ` +
        (mine ? `Or run 'cleo session resume ${conflictId}' if it is yours. ` : '') +
        `Do not end another agent's session.` +
        (activeCount > 1 ? ` Stale backlog: 'cleo session gc --max-age 1'.` : ''),
      details: { activeSessionId: conflictId, ...counts },
    },
  );
}

/** Most earlier sessions a start names. The rest is a number. */
const EARLIER_SHOWN = 3;

/** The first few entries, and how many more there are. */
const firstFew = (entries: readonly string[]): string =>
  `${entries.slice(0, EARLIER_SHOWN).join(', ')}${entries.length > EARLIER_SHOWN ? ` and ${entries.length - EARLIER_SHOWN} more` : ''}`;

/**
 * Free an agent's name from its earlier sessions, and say what became of them. A failure frees
 * nothing more: the start then meets the session that is left and names it.
 *
 * @returns The sessions left as they are that do not stop the start.
 */
async function freeEarlierName(projectRoot: string, agent: string): Promise<SilentHolders> {
  try {
    const { freeAgentName } = await import('../sessions/orphan-recovery.js');
    const { closed, silent } = await freeAgentName(projectRoot, agent);
    // T16745: opened again, the conversation has nobody left from its earlier program.
    for (const [id, seenMs] of await earlierProgramSessions(agent, projectRoot))
      silent.set(id, seenMs);
    const said: string[] = [];
    if (closed.length > 0) {
      const held = closed.filter(({ claims }) => claims.length > 0);
      const back = held.map(({ claims, adopt }) => `'${adopt}' (${firstFew(claims)})`);
      said.push(
        `The program of ${firstFew(closed.map(({ sessionId }) => sessionId))} is gone, so CLEO closed ${closed.length === 1 ? 'it' : 'them'}. ` +
          (back.length > 0 ? `Take tasks back with ${firstFew(back)}.` : 'No task was held.'),
      );
    }
    if (silent.size > 0) {
      const newest = [...silent].sort(([, a], [, b]) => b - a);
      const here: string[] = [];
      const elsewhere: string[] = [];
      for (const [id] of newest) {
        const session = await getSession(id, projectRoot);
        const advice = session ? await elsewhereAdvice(session, projectRoot) : '';
        if (advice) elsewhere.push(advice.trim());
        else here.push(`'cleo session resume ${id}'`);
      }
      if (here.length > 0)
        said.push(
          `Left as they are, silent since before this computer or this program started: ${firstFew(here)}. Their tasks stay with them.`,
        );
      if (elsewhere.length > 0)
        said.push(
          `Left as they are, with their tasks: ${elsewhere.slice(0, EARLIER_SHOWN).join(' ')}${elsewhere.length > EARLIER_SHOWN ? ` And ${elsewhere.length - EARLIER_SHOWN} more.` : ''}`,
        );
    }
    if (said.length > 0)
      pushWarning({
        // @sync-invariant none:local-only what this machine knows of its processes; every record stays
        code: 'W_EARLIER_SESSIONS',
        message: `Earlier sessions of agent '${agent}'. ${said.join(' ')}`,
      });
    return silent;
  } catch (error) {
    pushWarning({
      // @sync-invariant none:local-only advisory; nothing was started by this failure
      code: 'W_EARLIER_SESSIONS_UNREAD',
      message: `Earlier sessions of agent '${agent}' could not be checked: ${error instanceof Error ? error.message : String(error)}`,
    });
    return new Map();
  }
}

/**
 * Start a new session.
 *
 * Validates scope, guards against active session conflicts, chains session
 * links, computes auto-briefing, and appends a session_start journal entry.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Session start parameters including scope, name, and options
 * @returns EngineResult with the newly created Session (enriched with briefing)
 *
 * @task T1573
 */
export async function sessionStart(
  projectRoot: string,
  params: {
    /** Session scope (`global` or `epic:T###`). Defaults to `global` (T14864). */
    scope?: string;
    /** Session name. Defaults to the agent handle, then `session-<id>` (T14864). */
    name?: string;
    autoStart?: boolean;
    startTask?: string;
    /** Enable full query+mutation audit logging for behavioral grading. */
    grade?: boolean;
    /** Free-text note recorded on the session when it starts (T14864). */
    note?: string;
    /**
     * Human-readable agent handle for multi-agent isolation (T9975).
     *
     * When provided, the conflict check is scoped to sessions sharing the same
     * agent handle: a new session is allowed if no active session with this
     * exact handle exists. This enables N concurrent agents to run in parallel
     * without briefing surface collisions.
     */
    agentHandle?: string;
    /**
     * Embed the briefing and the predecessor's debrief/handoff (T15046). Off by
     * default, so the result is the session record and stays small.
     */
    briefing?: boolean;
  },
): Promise<EngineResult<Session & SessionStartWarnings & SessionStartBinding>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);

    // Validate scope BEFORE auto-ending active session (prevents data loss on invalid input)
    const scopeInput = params.scope?.trim() ? params.scope.trim() : 'global';
    let scope: ReturnType<typeof parseScope>;
    try {
      scope = parseScope(scopeInput);
    } catch (err) {
      return toEngineError(err, 'E_INVALID_INPUT', 'Invalid scope');
    }

    // For non-global scopes, verify root task exists before auto-ending
    if (scope.type !== 'global') {
      const rootTask = await accessor.loadSingleTask(scope.rootTaskId!);
      if (!rootTask) {
        return engineError('E_NOT_FOUND', `Root task '${scope.rootTaskId}' not found`);
      }
    }

    // T16745: read first, since freeing the name drops bindings, and AgentMBX is asked outside.
    const origin = await sessionOrigin(
      projectRoot,
      params.agentHandle ?? process.env['CLEO_AGENT_ID']?.trim() ?? null,
    );
    // T16742: an earlier session of this name whose program is gone holds it no longer.
    const earlier: SilentHolders = params.agentHandle
      ? await freeEarlierName(projectRoot, params.agentHandle)
      : new Map();

    // T15876: one immediate transaction from the conflict check to the binding, so of two
    // concurrent starts one wins, and a refused start leaves nothing behind.
    const opened = await accessor.transaction(async () => {
      // Start guard (T9975 · T12530).
      // - With `--agent <handle>` the conflict is scoped per handle, so N
      //   concurrent worktree agents can each hold their own session.
      // - Without a handle it is scoped per TERMINAL (T12530): only a session the
      //   caller already owns (same terminal key, env or connection identity), or
      //   one nobody provably owns, blocks. A session another terminal started is
      //   that terminal's, so a second terminal starts its own without `--agent`.
      // T14453: every read below is narrowed in SQL — a whole-table load per
      // step exhausted a 1.5 GB heap on a store with thousands of sessions.
      const allActive = (await accessor.loadSessions({ status: 'active' })).filter(
        (s: Session) => s.status === 'active',
      );
      // Judged again here: one that worked in between is no longer silent.
      const silent: SilentHolders = new Map(
        [...earlier].filter(([id]) =>
          allActive.some((s) => s.id === id && isStillSilent(earlier, s)),
        ),
      );
      let conflict = params.agentHandle
        ? {
            held: null,
            blocking: allActive.filter(
              (s) => s.agentHandle === params.agentHandle && !silent.has(s.id),
            ),
          }
        : await findSessionStartConflicts(allActive, projectRoot);
      // T14996: a session CLEO started implicitly that this caller's terminal
      // owns, and that no other live process runs, is replaced by the explicit
      // start; the tasks it held move to the new session below, audited. A live
      // implicit session of another process (a shared handle alone) still conflicts.
      let supersededClaims: string[] = [];
      let supersededFrom: string | null = null;
      const [implicit] = conflict.blocking;
      if (implicit && conflict.blocking.length === 1 && conflict.held?.session.id === implicit.id) {
        const recovery = await import('../sessions/orphan-recovery.js');
        if (await recovery.isSupersedableImplicit(projectRoot, implicit)) {
          supersededClaims = await recovery.supersedeImplicitSession(projectRoot, implicit.id);
          supersededFrom = implicit.id;
          conflict = { held: null, blocking: [] };
        }
      }
      if (conflict.blocking.length > 0) {
        return {
          refused: await sessionStartConflictError(
            conflict.held,
            conflict.blocking,
            allActive.length,
            params.agentHandle,
            projectRoot,
          ),
        };
      }

      const now = new Date().toISOString();
      const sessionId = generateSessionId();
      // T15649: an Agent-tool worker inherits its lead's harness session id. A session that
      // already owns that harness session is this one's parent, so this one is never the lead.
      // A failed lookup records the session as its own parent: unknown, so never the lead.
      const { parentSessionId: harnessParent, owner } = await resolveHarnessParent(
        sessionId,
        projectRoot,
        undefined,
        silent,
        origin,
      );
      if (origin && harnessParent && (origin.spawned || !owner))
        pushWarning({
          // @sync-invariant none:local-only the session starts; the line says how a lead proves itself
          code: 'W_SESSION_HELPER',
          message: origin.spawned
            ? `Session ${sessionId} starts as a worker below ${harnessParent}, which was spawned or follows one that was. A spawned worker never leads: ask the lead (cleo session board --lead).`
            : `Session ${sessionId} starts as a helper${origin.parentId ? ` below ${origin.parentId}` : ''}, as the last session of this agent was one. If you lead this project, claim its lead in AgentMBX under this name (cleo session board --lead shows who holds it), then start again.`,
        });
      let seatDoubt: string | null = null;
      if (owner === 'unknown' || owner?.adopted) {
        const why =
          owner === 'unknown'
            ? 'CLEO could not read which session owns this harness'
            : `this harness also runs session ${owner.session.id}`;
        const fix = leadSessionFix({
          other: owner === 'unknown' ? null : owner.session,
          restart: true,
        });
        seatDoubt = `Session ${sessionId} started, but it cannot take the lead seat: ${why}. ${fix}`;
      }

      // T4959: Chain linking — find most recent ended session for same scope
      const predecessor = await findNewestEndedSession(
        accessor,
        { scopeType: scope.type },
        (s: Session) =>
          s.scope?.type === scope.type &&
          (scope.type === 'global' || s.scope?.rootTaskId === scope.rootTaskId)
            ? s.id
            : null,
      );

      // T14213: an explicit `--agent` names the session's agent; the
      // environment's CLEO_AGENT_ID is only the fallback.
      const agentIdentifier =
        ((params as Record<string, unknown>).agentIdentifier as string | undefined) ??
        params.agentHandle ??
        process.env['CLEO_AGENT_ID'] ??
        null;

      // T14864: an omitted --name takes the agent handle (explicit values win), then the
      // generated id.
      const sessionName = params.name?.trim() ? params.name : (agentIdentifier ?? null);
      const startNote = params.note?.trim() ? params.note.trim() : null;

      const rootTaskId = scope.type !== 'global' ? scope.rootTaskId : undefined;
      const startingTaskId =
        params.startTask ?? (params.autoStart && rootTaskId ? rootTaskId : null);

      // T9975: Derive denormalised scope columns for fast index queries.
      const scopeKind = scope.type;
      const scopeId = scope.type !== 'global' ? (scope.rootTaskId ?? null) : null;

      const newSession: Session = {
        id: sessionId,
        status: 'active',
        name: sessionName ?? `session-${sessionId}`,
        ...(startNote ? { notes: [startNote] } : {}),
        scope:
          scope.type === 'global'
            ? { type: 'global' }
            : { type: scope.type, rootTaskId: scope.rootTaskId!, includeDescendants: true },
        taskWork: {
          taskId: startingTaskId,
          setAt: now,
        },
        startedAt: now,
        lastActivity: now,
        resumeCount: 0,
        ...(params.grade ? { gradeMode: true } : {}),
        ...(params.agentHandle ? { agentHandle: params.agentHandle } : {}),
        ...(harnessParent ? { parentSessionId: harnessParent } : {}),
        scopeKind,
        scopeId,
        stats: {
          tasksCompleted: 0,
          tasksCreated: 0,
          tasksUpdated: 0,
          focusChanges: 0,
          totalActiveMinutes: 0,
          suspendCount: 0,
        },
      };

      // T11345 — initialise a FRESH per-session focus_state keyed to THIS
      // session id. We do NOT inherit the global blob: doing so would import a
      // concurrent agent's currentTask into the new session (the bleed this
      // Epic eliminates). `primarySession` records ownership for diagnostics.
      const sessionFocus: TaskWorkState = {
        currentTask: null,
        currentPhase: null,
        blockedUntil: null,
        sessionNote: startNote,
        sessionNotes: startNote ? [{ timestamp: now, note: startNote }] : [],
        nextAction: null,
        primarySession: sessionId,
      };

      if (params.startTask) {
        sessionFocus.currentTask = params.startTask;
      } else if (params.autoStart && rootTaskId) {
        sessionFocus.currentTask = rootTaskId;
      }

      await writeFocusState(accessor, sessionId, sessionFocus);

      // Update file meta
      const currentMeta = (await accessor.getMetaValue<Record<string, unknown>>('file_meta')) ?? {};
      currentMeta.lastSessionId = sessionId;
      currentMeta.generation = ((currentMeta.generation as number) || 0) + 1;
      await accessor.setMetaValue('file_meta', currentMeta);

      if (agentIdentifier) {
        newSession.agentIdentifier = agentIdentifier;
      }

      // Insert new session FIRST — FK constraints require the target row to exist
      // before predecessor.nextSessionId can reference it.
      await accessor.upsertSingleSession(newSession);
      await recordSilentHolders(sessionId, silent, projectRoot);
      const previousSessionId =
        predecessor && (await linkSessionSuccessor(predecessor, sessionId, projectRoot))
          ? predecessor
          : null;
      if (previousSessionId) newSession.previousSessionId = previousSessionId;

      // T12499: bind this terminal / harness to the new session so its later
      // short-lived `cleo` calls resolve it.
      // Runs before grade mode below exports CLEO_SESSION_ID into this process.
      // T14869: report what binds the caller; an env export is needed only
      // when nothing does.
      // T15876: refuses, rolling the start back, when the caller's agent key names another live session.
      const boundTo = await bindStartedSession(sessionId, projectRoot, agentIdentifier, silent);
      // Said only now: a refused start has not started.
      if (seatDoubt)
        pushWarning({
          // @sync-invariant none:local-only The session starts; only its claim to the machine-local seat is in doubt.
          code: 'W_LEAD_SEAT_UNVERIFIED',
          message: seatDoubt,
        });
      return {
        newSession,
        agentIdentifier,
        predecessor,
        previousSessionId,
        boundTo,
        supersededFrom,
        supersededClaims,
      };
    });
    if (opened.refused) return opened.refused;
    const {
      newSession,
      agentIdentifier,
      predecessor,
      previousSessionId,
      boundTo,
      supersededFrom,
      supersededClaims,
    } = opened;
    const sessionId = newSession.id;
    if (supersededFrom && supersededClaims.length > 0) {
      const { reclaimTasks } = await import('../sessions/orphan-recovery.js');
      await reclaimTasks(
        projectRoot,
        supersededClaims,
        { sessionId, agentId: agentIdentifier },
        supersededFrom,
      );
    }

    // Enable grade mode
    if (params.grade) {
      process.env['CLEO_SESSION_GRADE'] = 'true';
      process.env['CLEO_SESSION_ID'] = sessionId;
      process.env['CLEO_SESSION_GRADE_ID'] = sessionId;
    }

    // T4959: Auto-briefing — enrich response with briefing + predecessor debrief.
    // T15046: only with --briefing; by default the result is the session record.
    let briefing: SessionBriefing | null = null;
    let previousDebrief: DebriefData | null = null;
    // T12378: the global provider-instruction refresh runs beside the briefing
    // (bounded, non-fatal) and reports in the envelope.
    const deliveryPromise = refreshGlobalInstructionDelivery(projectRoot);
    if (params.briefing) {
      try {
        briefing = await computeBriefing(projectRoot, {
          scope: scopeInput,
          activeSessionId: sessionId,
        });
      } catch (error) {
        // The session has started, so the missing briefing is named, not thrown.
        pushWarning({
          // @sync-invariant none:local-only advisory; the session row is already written
          code: 'W_BRIEFING_UNAVAILABLE',
          severity: 'warn',
          message: `The session started without its briefing: ${error instanceof Error ? error.message : String(error)}. Run cleo briefing.`,
        });
      }
    }
    const instructionDelivery = await deliveryPromise;
    // T14549: git-tracked .cleo runtime files corrupt the store on checkout/pull.
    // T16780: neither does a store that no rule keeps out of git stay that way.
    const { coverUnprotectedStore, trackedCleoRuntimeWarning } = await import(
      '../doctor/cleo-runtime-tracking.js'
    );
    const storeSafetyWarnings = [
      trackedCleoRuntimeWarning(projectRoot),
      await coverUnprotectedStore(projectRoot).catch(
        (error) =>
          `No rule keeps the CLEO store out of git, and .cleo/.gitignore could not be written: ${error instanceof Error ? error.message : String(error)}`,
      ),
    ].filter((warning) => warning !== null);

    // The latest debrief is available on request. Only the linked successor consumes it.
    let previousHandoff: HandoffData | null = null;
    if (predecessor && params.briefing) {
      try {
        const sessions2 = await accessor.loadSessions({ id: predecessor });
        const pred = sessions2.find((s: Session) => s.id === predecessor);
        if (pred) {
          if (pred.debriefJson) {
            previousDebrief = parseHistoricalDebrief(pred.debriefJson as string);
          } else if (pred.handoffJson) {
            previousHandoff = historicalAction(JSON.parse(pred.handoffJson));
          }
          if (previousSessionId) {
            pred.handoffConsumedAt = new Date().toISOString();
            pred.handoffConsumedBy = sessionId;
            await accessor.upsertSingleSession(pred);
          }
        }
      } catch {
        // Best-effort
      }
    }

    // T16577: the briefing carries it too, so it is named once.
    let savedStates: ResumeSavedStates | undefined;
    if (!briefing) {
      try {
        if (await hasSavedRecords(projectRoot)) {
          const { savedStatesForResume } = await import('../sessions/save-state.js');
          savedStates = await savedStatesForResume(projectRoot, {
            brief: true,
            agent: agentIdentifier ?? undefined,
            sessionId,
          });
        }
      } catch (error) {
        pushWarning({
          // @sync-invariant none:local-only advisory; the session row is already written
          code: 'W_SAVED_STATE_UNREAD',
          severity: 'warn',
          message: `Saved states could not be read: ${error instanceof Error ? error.message : String(error)}. Run cleo save --list.`,
        });
      }
    }

    // T16655: an open goal stops unnoticed in a harness without its Stop hook, so that comes first.
    let goalDriver: SessionStartWarnings['goalDriver'];
    try {
      const { mayHaveGoals } = await import('../paths.js');
      if (mayHaveGoals(projectRoot)) {
        const { sessionGoalHook } = await import('../goal/current.js');
        goalDriver = await sessionGoalHook(projectRoot);
        // T16651: goals of ended sessions can be in a harness's transcript only.
        const { copyChangedGoalsInBackground } = await import('../goal/copy-stamp.js');
        await copyChangedGoalsInBackground(projectRoot);
      }
    } catch (error) {
      pushWarning({
        // @sync-invariant none:local-only advisory; the session row is already written
        code: 'W_GOAL_DRIVER_UNREAD',
        severity: 'warn',
        message: `Whether an open goal goes on in this harness could not be read: ${error instanceof Error ? error.message : String(error)}. Run cleo goal status.`,
      });
    }

    const enrichedSession = {
      ...(goalDriver && { goalDriver }),
      ...newSession,
      ...(savedStates && { savedStates }),
      ...(briefing && { briefing }),
      ...(previousDebrief && { previousDebrief }),
      ...(previousHandoff && { previousHandoff }),
      instructionDelivery,
      ...(storeSafetyWarnings.length > 0 ? { storeSafetyWarnings } : {}),
      boundTo,
      ...(boundTo.length === 0 ? { exportCommand: `export CLEO_SESSION_ID=${sessionId}` } : {}),
      // T15876: the conversation stayed with its holder; only this name reaches the new session.
      ...(boundTo.includes('agent') && agentIdentifier && !process.env['CLEO_AGENT_ID']
        ? {
            exportCommand: `export CLEO_AGENT_ID=${(await import('../lib/shell-quote.js')).shellQuote(agentIdentifier)}`,
          }
        : {}),
      ...(params.briefing ? {} : { _next: { briefing: 'cleo briefing' } }),
    };

    // T1263: Append session_start journal entry (best-effort, fire-and-forget)
    appendSessionJournalEntry(projectRoot, {
      schemaVersion: SESSION_JOURNAL_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      sessionId,
      eventType: 'session_start',
      agentIdentifier: agentIdentifier ?? undefined,
      scope: scopeInput,
    }).catch(() => {
      /* Journal write is best-effort — never block session start */
    });

    return engineSuccess(enrichedSession as Session & SessionStartWarnings & SessionStartBinding);
  } catch (err) {
    if (err instanceof CleoError && err.codeName === 'E_SESSION_CONFLICT')
      return cleoErrorToEngineResult(err);
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return (
      exodusRefusalToEngineResult(err) ??
      engineError('E_NOT_INITIALIZED', 'Task database not initialized')
    );
  }
}

/** Options of {@link sessionEnd}: `session.end` params except the note and bulk mode. */
type SessionEndOptions = Pick<
  SessionEndParams,
  'nextAction' | 'continuation' | 'sessionSummary' | 'sessionId'
>;

/**
 * End the caller's session, scoped env-first (T11346 · Epic T11284).
 *
 * Resolves the session, then saves the handoff and debrief, releases the
 * mailbox, seat and claims, and reads the result back
 * ({@link endResolvedSession}, T15648).
 *
 * T11346 — the target session is resolved env-first (the CALLER's session via
 * `resolveCurrentSession`), NOT `getActiveSession()` (most-recent active row).
 * T12500 — narrowed to the caller's BOUND session (connection handle →
 * `CLEO_SESSION_ID` → terminal binding). An unbound caller gets
 * `E_SESSION_UNBOUND` while any session is active; it never ends the newest.
 * An explicit `params.sessionId` overrides env/active resolution. This means
 * one agent calling `cleo session end` can no longer end a different
 * concurrently-active agent's session — it ends ITS own, or no-ops with
 * `E_SESSION_NOT_FOUND` for a session it does not own.
 *
 * @param projectRoot - Absolute path to the project root
 * @param notes - Optional notes to record
 * @param params - Next action, continuation, session summary and explicit target session id
 * @returns The verified end, or an error naming the failed step
 *
 * @task T1573
 * @task T11346
 */
export async function sessionEnd(
  projectRoot: string,
  notes?: string,
  params?: SessionEndOptions,
): Promise<EngineResult<SessionEndResult>> {
  let target: Session;
  let elsewhere = false;
  try {
    const accessor = await getTaskAccessor(projectRoot);

    // T11346 — resolve the caller's target session. Precedence:
    //   1. explicit params.sessionId (looked up by id)
    //   2. env-first resolved session (CLEO_SESSION_ID → … → active fallback)
    // The orchestrator's most-recent active row is NEVER the implicit target.
    let activeSession: Session | null;
    if (params?.sessionId) {
      // T14680: read the one row, never the whole table.
      const sessions = await accessor.loadSessions({ id: params.sessionId });
      activeSession = sessions.find((s: Session) => s.id === params.sessionId) ?? null;
      if (!activeSession) {
        return engineError(
          'E_SESSION_NOT_FOUND',
          `Session '${params.sessionId}' not found — cannot end a session you do not own.`,
          { fix: "Use 'cleo session list --all' to see available sessions." },
        );
      }
      elsewhere = await checkSessionSelection(activeSession, projectRoot, 'end', true);
    } else {
      // T12500 — the caller's BOUND session only. The newest active row is
      // another agent's session whenever this terminal never bound one.
      const bound = await resolveBoundSession(projectRoot, undefined, {
        writeOperation: 'end the session',
      });
      if (bound?.adopted) {
        // An agent working in a session a human started in its tab may not
        // end it (and strip every other adopter's binding) implicitly.
        return engineError('E_SESSION_UNBOUND', sessionAdoptedEndMessage(bound.session.id), {
          fix: `Run 'cleo session end --session ${bound.session.id}' only if ending the shared session is intended.`,
          details: { sessionId: bound.session.id, adopted: true },
        });
      }
      activeSession = bound?.session ?? null;
      if (!activeSession && (await hasActiveSession(projectRoot))) {
        // T15661: nested harnesses CLEO cannot tell apart get the refusal that says so.
        const ambiguous = resolveTerminalKeys().find((k) => k.kind === 'ambiguous');
        if (ambiguous) await refuseAmbiguousHarness(ambiguous, projectRoot);
        return engineError('E_SESSION_UNBOUND', sessionUnboundMessage('end the session'), {
          fix: sessionUnboundFix(),
          alternatives: [...SESSION_UNBOUND_ALTERNATIVES],
        });
      }
    }

    if (!activeSession) {
      return engineError('E_SESSION_NOT_FOUND', 'No active session to end', {
        fix: 'Start a session first with: cleo session start --scope global --name "<name>"',
      });
    }
    const sessionId = activeSession.id;

    // T11346 — refuse to end a session that is already terminal (e.g. another
    // agent ended it, or this is a stale env id). No-op rather than clobber.
    if (activeSession.status !== 'active') {
      return engineError(
        'E_SESSION_NOT_FOUND',
        `Session '${sessionId}' is ${activeSession.status}, not active — nothing to end.`,
        {
          fix: `cleo session show ${sessionId}`,
          details: { sessionId, status: activeSession.status },
        },
      );
    }
    target = activeSession;
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    // T15661: a typed refusal (E_SESSION_AMBIGUOUS) keeps its code, fix and details too.
    if (err instanceof CleoError) {
      // @sync-invariant none:local-only passes a refusal through; no session was written
      return cleoErrorToEngineResult(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
    }
    return (
      exodusRefusalToEngineResult(err) ??
      // @sync-invariant none:local-only reports a failed read; no session was written
      engineError('E_NOT_INITIALIZED', 'Task database not initialized', { fix: 'cleo doctor' })
    );
  }
  return endResolvedSession(projectRoot, target, notes, params, elsewhere);
}

/** Mailboxes ended sessions left held (T16186): `tasks_schema_meta` key of an {@link OpenMailbox} list. */
const OPEN_MAILBOXES_KEY = 'session_end_open_mailboxes';

/** What {@link endResolvedSession} saves before it releases anything. */
interface SavedSessionEnd extends SessionEndSaved {
  /** Absent when the end was interrupted before the debrief was computed. */
  debrief?: DebriefData;
  /** Mailboxes whose release was started, for a rerun to prove free. */
  mailboxes?: readonly SessionMailboxClaim[];
  /** Epoch of the project office seat when the end began; a later claim is not this session's. */
  seatEpoch?: number;
}

/** The cause of a failed step, without the statement and values a store error echoes. */
function endFailureCause(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  return (cause instanceof Error ? cause.message : String(cause)).split('\n')[0].slice(0, 300);
}

/**
 * End one resolved, active session (T15648): save the instructions, prepare
 * the debrief, save it, verify the save, release the mailbox and the seat,
 * commit everything at once, verify the commit. The instructions are committed
 * first because only the caller has them; the debrief can be computed again.
 * The releases live outside `cleo.db`, so they come before the commit, with the
 * content already saved: until the commit the session is honestly active, and
 * rerunning `cleo session end` skips what is already proven done.
 *
 * A session recorded in another place (T16749, `elsewhere`) may still work, so
 * nothing of it is touched before the commit judges it again: its mailbox and
 * the seat stay as they are, and nothing is saved that its own end would read.
 *
 * @returns `ended: true` only after the committed state was read back; any
 *   failed step is an error whose details name it.
 */
async function endResolvedSession(
  projectRoot: string,
  session: Session,
  notes: string | undefined,
  params: SessionEndOptions | undefined,
  elsewhere: boolean,
): Promise<EngineResult<SessionEndResult>> {
  const sessionId = session.id;
  const savedKey = savedSessionEndKey(sessionId);
  const warnings: string[] = [];
  const endedAt = new Date().toISOString();
  let step: SessionEndStep = 'save';
  let saved = false;
  let mailbox: SessionEndMailbox | undefined;
  let seatReleased: number | null = null;
  let debrief: DebriefData;
  let committed: SessionEndCommitted;
  let rearm: SessionEndRearmJob[] = [];
  let accessor: DataAccessor;
  try {
    accessor = await getTaskAccessor(projectRoot);
    let inputs: SessionEndInputs = {
      note: notes,
      nextAction: params?.nextAction,
      continuation: params?.continuation,
    };
    // An end given no instructions keeps the ones this session already saved:
    // in an end that was interrupted, or before it was resumed.
    let kept: HandoffData | null = null;
    let savedAt = endedAt;
    const interrupted = await accessor.getMetaValue<SavedSessionEnd>(savedKey);
    if (!hasEndInputs(inputs)) {
      kept = interrupted ? null : readSessionHandoff(session);
      savedAt = interrupted?.savedAt ?? endedAt;
      inputs = interrupted?.inputs ?? {
        note: kept?.note ?? undefined,
        nextAction: kept?.nextAction ?? undefined,
        continuation: kept?.continuation ?? undefined,
      };
      if (hasEndInputs(inputs)) {
        warnings.push('No new instructions were given; kept the ones this session saved before.');
      } else {
        // A kill before the first save leaves no trace, so say what is missing.
        warnings.push(
          `This session ended without a note. If an earlier end was killed before it saved one, that note is lost: run 'cleo session resume ${sessionId}', then end again with --note.`,
        );
      }
    }
    const save = async (next: SavedSessionEnd): Promise<void> => {
      if (elsewhere) return;
      await accessor.setMetaValue(savedKey, next);
    };
    const mailboxes = interrupted?.mailboxes;
    let seatEpoch = interrupted?.seatEpoch ?? null;
    /** What a rerun needs to prove or fence the releases. */
    const releases = () => ({
      ...(mailboxes && { mailboxes }),
      ...(seatEpoch !== null && { seatEpoch }),
    });
    await save({ inputs, savedAt, ...releases() });
    saved = !elsewhere;
    step = 'prepare';
    debrief = await computeDebrief(projectRoot, {
      sessionId,
      ...inputs,
      agentIdentifier: session.agentIdentifier ?? null,
      startedAt: session.startedAt,
      endedAt,
    });
    // Stored actions are already clipped, so the disclosure has to travel with them.
    if (kept?.nextActionTruncation) {
      debrief.handoff.nextActionTruncation = kept.nextActionTruncation;
    }
    try {
      const { listBackgroundJobs } = await import('../sessions/background-jobs.js');
      rearm = (await listBackgroundJobs(projectRoot))
        .filter((job) => job.sessionId === sessionId && job.restartHold === undefined)
        .map(({ id, purpose, command, restartHint, state }) => ({
          id,
          purpose,
          command,
          restartHint,
          state,
        }));
    } catch (err) {
      warnings.push(`Jobs to re-arm could not be listed: ${endFailureCause(err)}`);
    }

    const {
      contestedAgentName,
      leaveSessionMailbox,
      readSessionSeat,
      releaseSessionMailbox,
      releaseSessionSeat,
    } = await import('../sessions/session-end-release.js');
    // The seat goes by the agent name alone, which a helper may have inherited (T16349).
    const seatAgent =
      elsewhere || (await contestedAgentName(projectRoot, session))
        ? null
        : (session.agentHandle ?? session.agentIdentifier);
    step = 'seat.release';
    seatEpoch ??= await readSessionSeat(projectRoot, seatAgent);

    step = 'save';
    const content = { inputs, savedAt, debrief };
    const complete: SavedSessionEnd = { ...content, ...releases() };
    await save(complete);
    step = 'save.verify';
    if (
      !elsewhere &&
      readSessionEnd(sessionId, savedKey, projectRoot).savedJson !== JSON.stringify(complete)
    ) {
      // @sync-invariant none:local-only the saved copy is a machine-local meta row
      throw new CleoError(ExitCode.GENERAL_ERROR, 'the saved handoff did not read back the same', {
        fix: `cleo session end --session ${sessionId}`,
      });
    }

    step = 'mail.release';
    mailbox = elsewhere
      ? await leaveSessionMailbox(projectRoot, session, mailboxes)
      : await releaseSessionMailbox(projectRoot, session, {
          pending: mailboxes,
          save: (claims) => save({ ...content, ...releases(), mailboxes: claims }),
          saveOpen: (open) =>
            accessor.transaction(async (tx) => {
              const earlier =
                (await accessor.getMetaValue<OpenMailbox[]>(OPEN_MAILBOXES_KEY)) ?? [];
              await tx.setMetaValue(OPEN_MAILBOXES_KEY, [
                ...earlier.filter((entry) => entry.sessionId !== sessionId),
                ...open,
              ]);
            }),
        });
    if (mailbox.state === 'unresolved') {
      const lookup = mailbox.receiptId
        ? 'it looks the receipt up again by itself'
        : 'it checks again by itself, but AgentMBX looks a release up only by its receipt id and returned none, so it may stay unresolved';
      // @sync-invariant none:local-only the mailbox lives in AgentMBX; the session stays open
      throw new CleoError(
        ExitCode.GENERAL_ERROR,
        `release of ${mailbox.name} is unresolved: ${mailbox.reason}`,
        {
          fix: `Rerun 'cleo session end --session ${sessionId}' later: ${lookup}. Do not claim or release the mailbox by hand; a new holder is never touched.`,
        },
      );
    }
    step = 'seat.release';
    const seat = await releaseSessionSeat(projectRoot, seatAgent, seatEpoch);
    seatReleased = seat.released;
    if (seat.left) warnings.push(`Left untouched: ${seat.left}.`);

    step = 'commit';
    committed = await accessor.transaction(() =>
      commitSessionEnd(
        sessionId,
        {
          endedAt,
          savedKey,
          elsewhere,
          serialize: (claimedTaskIds) => {
            if (claimedTaskIds.length > 0) debrief.handoff.claimedTaskIdsAtEnd = claimedTaskIds;
            return {
              handoffJson: JSON.stringify(debrief.handoff),
              debriefJson: JSON.stringify(debrief),
            };
          },
        },
        projectRoot,
      ),
    );
    step = 'commit.verify';
    const onDisk = readSessionEnd(sessionId, savedKey, projectRoot);
    if (
      onDisk.status !== 'ended' ||
      onDisk.handoffJson !== committed.handoffJson ||
      onDisk.debriefJson !== committed.debriefJson ||
      onDisk.claims !== 0
    ) {
      // @sync-invariant none:local-only a read-back mismatch reports state and writes nothing
      throw new CleoError(ExitCode.GENERAL_ERROR, 'the committed end did not read back the same', {
        fix: `cleo session show ${sessionId} --include debrief`,
      });
    }
  } catch (err) {
    const refusal = exodusRefusalToEngineResult<SessionEndResult>(err);
    const typed = refusal && !refusal.success ? refusal.error : null;
    const fix =
      typed?.fix ??
      (err instanceof CleoError && err.fix
        ? err.fix
        : step === 'commit.verify'
          ? `cleo session show ${sessionId} --include debrief`
          : `cleo session end --session ${sessionId}`);
    // @sync-invariant none:local-only reports which step of the end failed; the commit is all or nothing
    return engineError(
      typed?.code ?? 'E_INTERNAL',
      `Session end failed at ${step}: ${typed?.message ?? endFailureCause(err)}`,
      {
        fix,
        details: {
          sessionId,
          failedStep: step,
          // A failed read after the commit proves neither outcome.
          ended: step === 'commit.verify' ? 'unknown' : false,
          // The instructions are committed, so a rerun keeps them.
          saved,
          ...(mailbox && { mailbox }),
          ...(seatReleased !== null && { seatReleased }),
        },
      },
    );
  }

  // T16738: say what this end did not touch.
  for (const what of mailbox.left ?? [])
    warnings.push(`Left untouched: ${what.replace(/\.$/, '')}.`);
  if (mailbox.state === 'open')
    warnings.push(
      `The session ended, but its conversation still holds mailbox ${mailbox.name}: ${mailbox.reason}. When the last mail is done, release it in the conversation named here with mbx_identity {"action":"release"}.`,
    );
  if (committed.captureFailure)
    warnings.push(
      `A STOP or HOLD in this note is not a standing directive yet: ${endFailureCause(new Error(committed.captureFailure))}. The handoff has it; record it with 'cleo session directive add'.`,
    );

  const { memoryPrompt, memory } = await afterSessionEnd(projectRoot, session, debrief, {
    accessor,
    notes,
    sessionSummary: params?.sessionSummary,
    warnings,
  });
  return engineSuccess({
    sessionId,
    ended: true,
    handoffVerified: true,
    claimsReleased: committed.claimedTaskIds,
    mailbox,
    ...(seatReleased !== null && { seatReleased }),
    rearm,
    ...(debrief.handoff.nextActionTruncation && {
      nextActionTruncation: debrief.handoff.nextActionTruncation,
    }),
    ...(memory && { memory }),
    ...(memoryPrompt && { memoryPrompt }),
    ...(warnings.length > 0 && { warnings }),
  });
}

/**
 * Follow-up work of a committed session end. The session is already ended and
 * verified, so nothing here can fail the command: a failure becomes a warning.
 *
 * @returns The summarization prompt, when the project asks for one, and what
 *   became of the session's memory items, when it had any.
 */
async function afterSessionEnd(
  projectRoot: string,
  session: Session,
  debrief: DebriefData,
  ctx: {
    accessor: DataAccessor;
    notes?: string;
    sessionSummary?: SessionSummaryInput;
    warnings: string[];
  },
): Promise<{ memoryPrompt?: string; memory?: SessionJournalMemorySummary }> {
  const { accessor, notes, sessionSummary, warnings } = ctx;
  const sessionId = session.id;
  const attempt = async (what: string, run: () => unknown): Promise<void> => {
    try {
      await run();
    } catch (err) {
      warnings.push(`${what}: ${endFailureCause(err)}`);
    }
  };

  // T11345 — clear the PER-SESSION focus_state key, never the global one, so
  // ending agent A's session leaves agent B's focus untouched.
  await attempt('focus not cleared', async () => {
    const focus = await readFocusState(accessor, sessionId);
    if (!focus) return;
    focus.currentTask = null;
    if (notes) {
      if (!focus.sessionNotes) focus.sessionNotes = [];
      focus.sessionNotes.push({ timestamp: new Date().toISOString(), note: notes });
    }
    await writeFocusState(accessor, sessionId, focus);
  });
  await attempt('store generation not raised', async () => {
    const fileMeta = await accessor.getMetaValue<Record<string, unknown>>('file_meta');
    if (!fileMeta) return;
    fileMeta.generation = ((fileMeta.generation as number) || 0) + 1;
    await accessor.setMetaValue('file_meta', fileMeta);
  });
  // T9505 — without this the per-session CLEO_OWNER_OVERRIDE counter grows forever.
  await attempt('override counter not reset', async () => {
    const { clearSessionOverrideCount } = await import('../security/override-cap.js');
    clearSessionOverrideCount(projectRoot, sessionId);
  });
  // T16186: forget a mailbox an earlier end left held once its holder gave it up.
  await attempt('open mailboxes not checked', async () => {
    const open = await accessor.getMetaValue<OpenMailbox[]>(OPEN_MAILBOXES_KEY);
    const earlier = open?.filter((entry) => entry.sessionId !== sessionId) ?? [];
    if (earlier.length === 0) return;
    const { stillOpenMailboxes } = await import('../sessions/session-end-release.js');
    const kept = await stillOpenMailboxes(projectRoot, earlier);
    const settled = earlier.filter((entry) => !kept.includes(entry));
    if (settled.length === 0) return;
    const gone = new Set(settled.map((entry) => `${entry.sessionId} ${entry.name}`));
    await accessor.transaction(async (tx) => {
      const now = (await accessor.getMetaValue<OpenMailbox[]>(OPEN_MAILBOXES_KEY)) ?? [];
      await tx.setMetaValue(
        OPEN_MAILBOXES_KEY,
        now.filter((entry) => !gone.has(`${entry.sessionId} ${entry.name}`)),
      );
    });
  });
  // T12499: an ended session is no terminal's identity any more.
  await attempt('terminal not unbound', () => unbindSessionTerminals(sessionId, projectRoot));
  // T13425: free the worktree locks this session holds, so a successor's
  // `--resume` is not refused while the harness pid that spawned it lives on.
  await attempt('worktree locks not released', async () => {
    const { releaseSessionWorktreeLocks } = await import('../spawn/worktree-lock-holder.js');
    releaseSessionWorktreeLocks(projectRoot, sessionId);
  });
  // T11639: refresh the global manifest mirror, tracked so teardown settles it (T13630).
  trackBackgroundOp(() =>
    import('../sessions/session-manifest-mirror.js').then(({ reconcileSessionManifestOnStart }) =>
      reconcileSessionManifestOnStart(projectRoot, sessionId),
    ),
  );

  // T15626: neither memory step throws for an item, so read what each reports.
  const counts = { created: 0, merged: 0, pending: 0, rejected: 0, linksCreated: 0, errors: 0 };
  const countMemory = (result: SessionMemoryResult): void => {
    counts.created += result.observationsCreated;
    counts.merged += result.observationsMerged;
    counts.pending += result.observationsPending;
    counts.rejected += result.observationsRejected;
    counts.linksCreated += result.linksCreated;
    counts.errors += result.errors.length;
    warnings.push(...result.errors.map((error) => `session memory incomplete: ${error}`));
  };
  // T140: build the summarization prompt and ingest a structured summary.
  let memoryPrompt: string | undefined;
  let storeOut = false;
  await attempt('session summary not recorded', async () => {
    const { loadConfig } = await import('../config.js');
    if ((await loadConfig(projectRoot)).brain?.summarization?.enabled) {
      const { buildSummarizationPrompt } = await import('../memory/session-memory.js');
      memoryPrompt = buildSummarizationPrompt(sessionId, debrief) || undefined;
    }
    if (sessionSummary) {
      const { ingestStructuredSummary } = await import('../memory/session-memory.js');
      const ingested = await ingestStructuredSummary(projectRoot, sessionId, sessionSummary);
      storeOut = ingested.storeOut === true;
      countMemory(ingested);
    }
  });
  // T13834: from its defining module — the CORE barrel cost every end ~1 s.
  await attempt('session memory not recorded', async () => {
    const { persistSessionMemory } = await import('../memory/session-memory.js');
    countMemory(await persistSessionMemory(projectRoot, sessionId, debrief, storeOut));
  });
  const memory = Object.values(counts).some((count) => count > 0) ? counts : undefined;
  // T1263. T14120: no brain noise scan here; it held the end for ~120 s on a
  // 1.4 GB store to fill a journal field nothing reads.
  await attempt('journal entry not written', () =>
    appendSessionJournalEntry(projectRoot, {
      schemaVersion: SESSION_JOURNAL_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      sessionId,
      eventType: 'session_end',
      agentIdentifier:
        process.env['CLEO_AGENT_ID'] ?? process.env['CLAUDE_CODE_AGENT_ID'] ?? undefined,
      providerId: session.providerId ?? undefined,
      duration: Math.floor((Date.now() - new Date(session.startedAt).getTime()) / 1000),
      tasksCompleted: session.tasksCompleted ?? [],
      ...(memory && { memory }),
    }),
  );
  // T16589: in the foreground and before the snapshot, so the snapshot holds the goals.
  await attempt('goals not stored in full', async () => {
    const { mayHaveGoals } = await import('../paths.js');
    if (!mayHaveGoals(projectRoot)) return;
    const { copyGoalsNow } = await import('../goal/copy-stamp.js');
    const missing = await copyGoalsNow(projectRoot);
    if (missing) warnings.push(`goals not stored in full: ${missing}`);
  });
  // T12508: request the snapshot LAST, so it holds the ended row and the
  // journal entry. A detached worker takes it; the end does not wait for it.
  await attempt('snapshot not requested', async () => {
    const { requestSessionEndSnapshot } = await import('../sessions/session-end-snapshot.js');
    await requestSessionEndSnapshot(projectRoot);
  });
  return { memoryPrompt, memory };
}

/**
 * Resume an ended or suspended session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Session ID to resume
 * @returns EngineResult with the resumed Session
 *
 * @task T1573
 */
export async function sessionResume(
  projectRoot: string,
  sessionId: string,
): Promise<EngineResult<Session & SessionResumeBinding>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    // T14853: read only the target row (whole-table reads exhausted the heap).
    const sessions = await accessor.loadSessions({ id: sessionId });
    const session = sessions.find((s: Session) => s.id === sessionId);

    if (!session) {
      return engineError('E_NOT_FOUND', `Session '${sessionId}' not found`);
    }

    await checkSessionSelection(session, projectRoot, 'resume');
    const { resumeAsHolder } = await import('../sessions/role-guard.js');
    if (session.status === 'active') {
      // T12500: resuming an already-active session is how a new terminal
      // adopts it — bind so its later mutations resolve this session instead
      // of failing with E_SESSION_UNBOUND.
      // T14869: report what bound the caller, and the env export only when
      // nothing did, so a resume that cannot reach later calls says so.
      return engineSuccess({
        ...session,
        ...(await resumeBinding(
          projectRoot,
          session,
          await resumeAsHolder(projectRoot, accessor, sessionId),
        )),
      });
    }

    if ((session.status as string) === 'archived') {
      return engineError(
        'E_INVALID_INPUT',
        `Session '${sessionId}' is archived and cannot be resumed`,
      );
    }

    const boundTo = await resumeAsHolder(projectRoot, accessor, sessionId, async () => {
      session.status = 'active';
      session.endedAt = undefined;
      session.resumeCount = (session.resumeCount || 0) + 1;

      // Bump file_meta generation
      const resumeMeta = (await accessor.getMetaValue<Record<string, unknown>>('file_meta')) ?? {};
      resumeMeta.generation = ((resumeMeta.generation as number) || 0) + 1;
      await accessor.setMetaValue('file_meta', resumeMeta);

      // T11345 — restore focus into the resumed session's PER-SESSION key. Read
      // env-aware (falls back to the legacy global key for pre-T11345 sessions);
      // initialise a fresh blob when none exists so resume always lands the
      // currentTask under the correct session key.
      if (session.taskWork?.taskId) {
        const resumeFocus = (await readFocusState(accessor, sessionId)) ?? {
          currentTask: null,
          currentPhase: null,
          blockedUntil: null,
          sessionNote: null,
          sessionNotes: [],
          nextAction: null,
          primarySession: sessionId,
        };
        resumeFocus.currentTask = session.taskWork.taskId;
        await writeFocusState(accessor, sessionId, resumeFocus);
      }

      await accessor.upsertSingleSession(session);
    });

    // Wave 3B: Enrich resumed session with brain memory context (best-effort)
    let memoryContext:
      | Awaited<ReturnType<typeof import('../memory/session-memory.js').getSessionMemoryContext>>
      | undefined;
    try {
      const { getSessionMemoryContext } = await import('../memory/session-memory.js');
      const scopeType = session.scope?.type;
      const rootTaskId = session.scope?.rootTaskId;
      memoryContext = await getSessionMemoryContext(projectRoot, {
        type: scopeType ?? 'global',
        rootTaskId,
        epicId: rootTaskId,
      });
    } catch {
      // Best-effort -- memory context failure should not fail resume
    }

    // T14919: the whole-board summary (SQL aggregates), so a resumed session finds every workstream.
    let resume: ResumeSummary | undefined;
    try {
      const { computeResumeSummary } = await import('../sessions/resume-board.js');
      resume = await computeResumeSummary(projectRoot);
    } catch {
      // Best-effort -- `cleo resume` reports the board directly
    }

    const enrichedSession = {
      ...session,
      ...(memoryContext && { memoryContext }),
      ...(await resumeBinding(projectRoot, session, boundTo)),
      ...(resume && { resume }),
    };

    return engineSuccess(enrichedSession);
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Bulk-end stale sessions: `cleo session end --stale <age>` (T14708).
 *
 * Delegates selection and the write to the core {@link endStaleSessions}: an
 * active session idle past `stale` is ended (its record kept) unless it is the
 * caller's, holds a live claim lease, or a live agent still runs it. Without
 * `apply` nothing is written; with it one backup is requested for the batch.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - The idle age (`7d`, `12h`, `30m`) and `apply`
 * @returns EngineResult with the ended (or would-end) and kept sessions
 *
 * @task T14708
 */
export async function sessionEndStale(
  projectRoot: string,
  params: { stale: string; apply?: boolean },
): Promise<EngineResult<SessionEndStaleResult>> {
  let staleAgeMs: number;
  try {
    const { parseDurationMs } = await import('../gc/transcript.js');
    staleAgeMs = parseDurationMs(params.stale);
  } catch (err) {
    // @sync-invariant none:input-shape an unparseable --stale age is refused before any session is read or written
    return engineError('E_INVALID_INPUT', (err as Error).message, {
      fix: 'cleo session end --stale 7d --dry-run',
    });
  }
  // Only a missing store is "not initialized"; any other failure keeps its own code.
  if (!existsSync(getDbPath(projectRoot))) {
    // @sync-invariant none:input-shape no task store exists, so no session was read or written
    return engineError('E_NOT_INITIALIZED', 'Task database not initialized', {
      fix: 'cleo init',
    });
  }
  let result: SessionEndStaleResult;
  try {
    result = await endStaleSessions(projectRoot, {
      stale: params.stale,
      staleAgeMs,
      apply: params.apply,
    });
  } catch (err) {
    return (
      exodusRefusalToEngineResult(err) ??
      // @sync-invariant none:input-shape selection failed before any session was written; the error keeps its own code
      cleoErrorToEngineResult(err, 'E_INTERNAL', 'Failed to end stale sessions')
    );
  }
  if (result.failed) {
    // A partial batch: name what was ended and the backup taken, not a blanket code.
    // @sync-invariant none:input-shape reports a store write that already failed; the sessions ended before it stay ended
    return engineError(
      'E_INTERNAL',
      `Ended ${result.ended.length} stale session(s), then failed on ${result.failed.sessionId}: ${result.failed.message}`,
      {
        fix: `cleo session end --stale ${params.stale} --dry-run`,
        details: { ...result },
      },
    );
  }
  return engineSuccess(result);
}

/**
 * Garbage collect old sessions.
 *
 * Delegates to the core {@link gcSessions} SSoT (T12540), so the CLI shares
 * its rules: an active session is orphaned only when idle — measured from its
 * `lastActivity` heartbeat, else `startedAt` — for longer than `maxAgeDays`,
 * and never while it holds a live claim lease (T12502), is the caller's own
 * session or was active in the last hour (T14690). Ended/orphaned sessions
 * older than 30 days are removed; journal retention runs afterwards. A dry
 * run writes nothing and skips journal retention.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Idle age in days, `dryRun`, and `workers` (spawned worker sweep)
 * @returns EngineResult with orphaned and removed session IDs and released locks
 *
 * @task T1573
 * @task T12540
 * @task T14690
 */
export async function sessionGc(
  projectRoot: string,
  params: SessionGcParams = {},
): Promise<EngineResult<SessionGcResult>> {
  try {
    const result = await gcSessions(projectRoot, params);
    if (params.dryRun) return engineSuccess(result);

    // T1263: Apply session journal retention policy (best-effort)
    try {
      const { rotateSessionJournals } = await import('../sessions/session-journal.js');
      await rotateSessionJournals(projectRoot);
    } catch {
      // Rotation is best-effort — never block session GC
    }

    return engineSuccess(result);
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Suspend an active session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Session ID to suspend
 * @param reason - Optional suspension reason
 * @returns EngineResult with the suspended Session
 *
 * @task T1573
 */
export async function sessionSuspend(
  projectRoot: string,
  sessionId: string,
  reason?: string,
): Promise<EngineResult<Session>> {
  try {
    const result = await suspendSession(projectRoot, { sessionId, reason });
    return engineSuccess(result);
  } catch (err: unknown) {
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Failed to end session');
  }
}

/**
 * List session history with focus changes and completed tasks.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Optional filter parameters
 * @returns EngineResult with session history entries
 *
 * @task T1573
 */
export async function sessionHistory(
  projectRoot: string,
  params?: { sessionId?: string; limit?: number },
): Promise<
  EngineResult<{
    sessions: Array<{
      id: string;
      name?: string;
      status: string;
      startedAt: string;
      endedAt?: string | null;
      tasksCompleted: number;
      focusChanges: number;
      focusHistory: Array<{ taskId: string; timestamp: string }>;
    }>;
  }>
> {
  try {
    const result = await getSessionHistory(projectRoot, params);
    return engineSuccess(result);
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Remove orphaned sessions and clean up stale data.
 *
 * @param projectRoot - Absolute path to the project root
 * @returns EngineResult with removed, autoEnded, and cleaned status
 *
 * @task T1573
 */
export async function sessionCleanup(
  projectRoot: string,
): Promise<EngineResult<{ removed: string[]; autoEnded: string[]; cleaned: boolean }>> {
  try {
    const result = await cleanupSessions(projectRoot);
    return engineSuccess(result);
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Record a decision to the audit trail.
 *
 * When `sessionId` is omitted, resolves to the active session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Decision recording parameters
 * @returns EngineResult with the recorded DecisionRecord
 *
 * @task T1573
 */
export async function sessionRecordDecision(
  projectRoot: string,
  params: {
    sessionId?: string;
    taskId: string;
    decision: string;
    rationale: string;
    alternatives?: string[];
  },
): Promise<EngineResult<DecisionRecord>> {
  try {
    let resolvedSessionId = params.sessionId;
    if (!resolvedSessionId) {
      // T11344 — attribute the decision to the CALLER's session (env-first),
      // not the DB's most-recent active row. T12500 — bound tiers only: an
      // unbound caller is refused while any session is active, and only
      // falls back to 'default' when no session exists at all.
      const bound = await resolveBoundSession(projectRoot);
      if (!bound && (await hasActiveSession(projectRoot))) {
        return engineError('E_SESSION_UNBOUND', sessionUnboundMessage('record the decision'), {
          fix: sessionUnboundFix(),
          alternatives: [...SESSION_UNBOUND_ALTERNATIVES],
        });
      }
      resolvedSessionId = bound?.session.id ?? 'default';
    }
    const result = await recordDecision(projectRoot, {
      ...params,
      sessionId: resolvedSessionId,
    });
    return engineSuccess(result);
  } catch (err: unknown) {
    return toEngineError(err, 'E_INVALID_INPUT', 'Failed to record decision');
  }
}

/**
 * Read the decision log, optionally filtered by sessionId and/or taskId.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Optional filter parameters
 * @returns EngineResult with array of DecisionRecord entries
 *
 * @task T1573
 */
export async function sessionDecisionLog(
  projectRoot: string,
  params?: { sessionId?: string; taskId?: string },
): Promise<EngineResult<DecisionRecord[]>> {
  try {
    const result = await getDecisionLog(projectRoot, params ?? {});
    return engineSuccess(result);
  } catch {
    return engineSuccess([]);
  }
}

/**
 * Compute context drift score for the current session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Optional session filter
 * @returns EngineResult with drift score, factors, and scope counts
 *
 * @task T1573
 */
export async function sessionContextDrift(
  projectRoot: string,
  params?: { sessionId?: string },
): Promise<
  EngineResult<{
    score: number;
    factors: string[];
    completedInScope: number;
    totalInScope: number;
    outOfScope: number;
  }>
> {
  try {
    const result = await getContextDrift(projectRoot, params ?? {});
    return engineSuccess(result);
  } catch (err: unknown) {
    return toEngineError(err, 'E_NOT_INITIALIZED', 'Failed to read decision log');
  }
}

/**
 * Record an assumption made during a session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param params - Assumption recording parameters
 * @returns EngineResult with the recorded assumption
 *
 * @task T1573
 */
export async function sessionRecordAssumption(
  projectRoot: string,
  params: {
    sessionId?: string;
    taskId?: string;
    assumption: string;
    confidence: 'high' | 'medium' | 'low';
  },
): Promise<
  EngineResult<{
    id: string;
    sessionId: string;
    taskId: string | null;
    assumption: string;
    confidence: string;
    timestamp: string;
  }>
> {
  try {
    const result = await recordAssumption(projectRoot, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    return toEngineError(err, 'E_NOT_INITIALIZED', 'Failed to record assumption');
  }
}

/**
 * Compute session statistics, optionally for a specific session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Optional session ID to filter
 * @returns EngineResult with aggregate statistics
 *
 * @task T1573
 */
export async function sessionStats(
  projectRoot: string,
  sessionId?: string,
): Promise<
  EngineResult<{
    totalSessions: number;
    activeSessions: number;
    suspendedSessions: number;
    endedSessions: number;
    archivedSessions: number;
    totalTasksCompleted: number;
    totalFocusChanges: number;
    averageResumeCount: number;
    session?: {
      id: string;
      status: string;
      tasksCompleted: number;
      focusChanges: number;
      resumeCount: number;
      durationMinutes: number;
    };
  }>
> {
  try {
    const result = await getSessionStats(projectRoot, sessionId);
    return engineSuccess(result);
  } catch (err: unknown) {
    return toEngineError(err, 'E_NOT_INITIALIZED', 'Failed to get session stats');
  }
}

/**
 * Switch to a different session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Session ID to switch to
 * @returns EngineResult with the switched Session
 *
 * @task T1573
 */
export async function sessionSwitch(
  projectRoot: string,
  sessionId: string,
): Promise<EngineResult<Session>> {
  try {
    const result = await switchSession(projectRoot, sessionId);
    // T12500: the terminal that switches now works in the target session.
    await bindCallingTerminal(sessionId, projectRoot);
    return engineSuccess(result);
  } catch (err: unknown) {
    return toEngineError(err, 'E_NOT_INITIALIZED', 'Failed to switch session');
  }
}

/**
 * Archive old/ended sessions.
 *
 * @param projectRoot - Absolute path to the project root
 * @param olderThan - Optional ISO date string; sessions older than this are archived
 * @returns EngineResult with archived session IDs and count
 *
 * @task T1573
 */
export async function sessionArchive(
  projectRoot: string,
  olderThan?: string,
): Promise<EngineResult<{ archived: string[]; count: number }>> {
  try {
    const result = await archiveSessions(projectRoot, olderThan);
    return engineSuccess(result);
  } catch (err) {
    // T13167: a write the store refused (legacy migration deferred or aborted)
    // keeps its typed code and remedy.
    return typedSessionError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Get handoff data for the most recent ended session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param scope - Optional scope filter
 * @returns EngineResult with handoff data or null
 *
 * @task T1573
 */
export async function sessionHandoff(
  projectRoot: string,
  scope?: { type: string; epicId?: string },
): Promise<EngineResult<{ sessionId: string; handoff: HandoffData } | null>> {
  try {
    const result = await getLastHandoff(projectRoot, scope);
    return engineSuccess(result);
  } catch (err: unknown) {
    return toEngineError(err, 'E_GENERAL', 'Failed to archive sessions');
  }
}

/**
 * Compute and persist handoff data for a session.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Session ID to compute handoff for
 * @param options - Optional note and nextAction
 * @returns EngineResult with computed HandoffData
 *
 * @task T1573
 */
export async function sessionComputeHandoff(
  projectRoot: string,
  sessionId: string,
  options?: { note?: string; nextAction?: string; continuation?: Partial<SessionContinuation> },
): Promise<EngineResult<HandoffData>> {
  try {
    const handoff = await computeHandoff(projectRoot, {
      sessionId,
      note: options?.note,
      nextAction: options?.nextAction,
      continuation: options?.continuation,
    });
    await persistHandoff(projectRoot, sessionId, handoff);
    return engineSuccess(handoff);
  } catch (err: unknown) {
    return toEngineError(err, 'E_INTERNAL', 'Failed to get handoff');
  }
}

/**
 * Report stale global provider instruction files (T12378) and harnesses that get no
 * instructions in this project (T16622); never writes them (T13409).
 *
 * Bounded and non-fatal: a failure — including failing to load the module —
 * becomes a `failed` report in the envelope instead of failing the command.
 *
 * @param projectRoot - Project whose instruction files count.
 * @returns The refresh report for the envelope.
 */
async function refreshGlobalInstructionDelivery(
  projectRoot: string,
): Promise<GlobalInstructionRefreshReport> {
  try {
    const { refreshStaleGlobalInstructions } = await import('../injection.js');
    return await refreshStaleGlobalInstructions({ projectRoot });
  } catch (err) {
    // Loaded lazily: this module is on the startup path of `cleo show` (gate 39).
    const { GLOBAL_INSTRUCTION_REFRESH_COMMAND } = await import(
      '@cleocode/contracts/caamp-markers.js'
    );
    return {
      status: 'failed',
      stale: [],
      duplicates: [],
      updated: [],
      reason: err instanceof Error ? err.message : String(err),
      remedy: GLOBAL_INSTRUCTION_REFRESH_COMMAND,
    };
  }
}

/**
 * Record on `sessionId` the installed CLEO-INJECTION version (T14327).
 * Best-effort: no template, or a failed write, records nothing.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The bound session that ran the briefing.
 */
async function recordInjectionVersion(projectRoot: string, sessionId: string): Promise<void> {
  try {
    // Loaded lazily: this module is on the startup path of `cleo show` (gate 39).
    const { readInstalledInjectionVersion } = await import('../templates/registry.js');
    const version = readInstalledInjectionVersion();
    if (version === null) return;
    const { setSessionInjectionVersion } = await import('../store/session-store.js');
    await setSessionInjectionVersion(sessionId, version, projectRoot);
  } catch {
    // Best-effort — the briefing never fails on this record.
  }
}

/**
 * Compute session briefing — composite view for session start.
 *
 * Aggregates data from handoff, current focus, next tasks, bugs, blockers, and epics.
 *
 * @param projectRoot - Absolute path to the project root
 * @param options - Optional briefing configuration
 * @returns EngineResult with SessionBriefing data
 *
 * @task T1573
 */
export async function sessionBriefing(
  projectRoot: string,
  options?: {
    prs?: boolean;
    maxNextTasks?: number;
    maxBugs?: number;
    maxBlocked?: number;
    maxEpics?: number;
    scope?: string;
    /**
     * Explicit session ID to scope the briefing to (T9975).
     *
     * When provided, the briefing is scoped to this specific session
     * rather than the most-recent active session. Used by agents that
     * have their own `CLEO_SESSION_ID` env var set.
     */
    sessionId?: string;
  },
): Promise<EngineResult<SessionBriefing>> {
  try {
    // T9975/T12501: the explicit `sessionId` option (internal callers only),
    // else THE focus-key rule — the caller's BOUND session (connection, env
    // with a row, terminal binding), so a terminal-bound session's briefing
    // shows its own focus. Unbound → no id (the legacy key, labelled below).
    const resolvedSessionId =
      options?.sessionId ?? (await resolveFocusSessionId(projectRoot)) ?? undefined;

    const [briefing, instructionDelivery] = await Promise.all([
      computeBriefing(projectRoot, {
        ...options,
        ...(resolvedSessionId ? { activeSessionId: resolvedSessionId } : {}),
      }),
      refreshGlobalInstructionDelivery(projectRoot),
    ]);
    // T12684: a stale focus pointer is a coded warning on the envelope too.
    if (briefing.staleFocus) {
      pushWarning({
        code: 'W_STALE_FOCUS',
        message: staleFocusWarning(
          briefing.staleFocus,
          briefing.nextTasks[0]
            ? { id: briefing.nextTasks[0].id, title: briefing.nextTasks[0].title }
            : null,
        ),
      });
    }
    // T14327: a bound session records the protocol version its briefing
    // delivered (best-effort; a failed write never fails the briefing).
    if (resolvedSessionId) await recordInjectionVersion(projectRoot, resolvedSessionId);
    return engineSuccess({
      ...briefing,
      instructionDelivery,
      ...(!resolvedSessionId ? { unbound: true as const } : {}),
    });
  } catch (err: unknown) {
    return toEngineError(err, 'E_INTERNAL', 'Failed to compute briefing');
  }
}

// ---------------------------------------------------------------------------
// Rich debrief + chain operations (T4959)
// ---------------------------------------------------------------------------

/**
 * Compute rich debrief data for a session. Writes nothing: {@link sessionEnd}
 * is the one path that stores a debrief (T15648).
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Session ID to compute debrief for
 * @param options - Optional note, nextAction and structured continuation (T14959)
 * @returns EngineResult with computed DebriefData
 *
 * @epic T4959
 * @task T1573
 */
export async function sessionComputeDebrief(
  projectRoot: string,
  sessionId: string,
  options?: { note?: string; nextAction?: string; continuation?: Partial<SessionContinuation> },
): Promise<EngineResult<DebriefData>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const sessions = await accessor.loadSessions({ id: sessionId });
    const session = sessions.find((s: Session) => s.id === sessionId);

    const debrief = await computeDebrief(projectRoot, {
      sessionId,
      note: options?.note,
      nextAction: options?.nextAction,
      continuation: options?.continuation,
      agentIdentifier: session?.agentIdentifier ?? null,
      startedAt: session?.startedAt,
      endedAt: session?.endedAt ?? new Date().toISOString(),
    });

    return engineSuccess(debrief);
  } catch (err: unknown) {
    return toEngineError(err, 'E_INTERNAL', 'Failed to compute debrief');
  }
}

/**
 * Read a session's debrief data.
 *
 * Falls back to handoff data if no debrief is available.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Session ID to retrieve debrief for
 * @returns EngineResult with DebriefData, fallback handoff, or null
 *
 * @epic T4959
 * @task T1573
 */
export async function sessionDebriefShow(
  projectRoot: string,
  sessionId: string,
): Promise<EngineResult<DebriefData | { handoff: unknown; fallback: true } | null>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    // T14681: read the one row, never the whole table.
    const sessions = await accessor.loadSessions({ id: sessionId });
    const session = sessions.find((s: Session) => s.id === sessionId);

    if (!session) {
      return engineError('E_NOT_FOUND', `Session '${sessionId}' not found`);
    }

    // Try debriefJson first
    if (session.debriefJson) {
      try {
        return engineSuccess(parseHistoricalDebrief(session.debriefJson as string));
      } catch {
        // Fall through to handoff
      }
    }

    // Fall back to handoffJson
    if (typeof session.handoffJson === 'string') {
      try {
        const handoff = historicalAction(JSON.parse(session.handoffJson));
        return engineSuccess({ handoff, fallback: true });
      } catch {
        // No data available
      }
    }

    return engineSuccess(null);
  } catch (err: unknown) {
    return toEngineError(err, 'E_INTERNAL', 'Failed to show debrief');
  }
}

/**
 * Show the session chain for a given session.
 *
 * Returns ordered list of sessions linked via previousSessionId/nextSessionId.
 *
 * @param projectRoot - Absolute path to the project root
 * @param sessionId - Anchor session ID
 * @returns EngineResult with ordered chain entries
 *
 * @epic T4959
 * @task T1573
 */
export async function sessionChainShow(
  projectRoot: string,
  sessionId: string,
): Promise<
  EngineResult<
    Array<{
      id: string;
      status: string;
      startedAt: string;
      endedAt: string | null;
      agentIdentifier: string | null;
      position: number;
    }>
  >
> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    // T14681: read each chain link by id (cached), never the whole table.
    const sessionMap = new Map<string, Session | undefined>();
    const getSession = async (id: string): Promise<Session | undefined> => {
      if (!sessionMap.has(id)) {
        const rows = await accessor.loadSessions({ id });
        sessionMap.set(
          id,
          rows.find((s: Session) => s.id === id),
        );
      }
      return sessionMap.get(id);
    };

    const target = await getSession(sessionId);
    if (!target) {
      return engineError('E_NOT_FOUND', `Session '${sessionId}' not found`);
    }

    // Walk backward to chain start
    const chain: string[] = [sessionId];
    const visited = new Set<string>([sessionId]);
    let current = target.previousSessionId;
    while (current && !visited.has(current)) {
      chain.unshift(current);
      visited.add(current);
      const s = await getSession(current);
      current = s?.previousSessionId ?? undefined;
    }

    // Walk forward from target
    current = target.nextSessionId;
    while (current && !visited.has(current)) {
      chain.push(current);
      visited.add(current);
      const s = await getSession(current);
      current = s?.nextSessionId ?? undefined;
    }

    const result = chain.map((id, idx) => {
      const s = sessionMap.get(id);
      return {
        id,
        status: s?.status ?? 'unknown',
        startedAt: s?.startedAt ?? '',
        endedAt: s?.endedAt ?? null,
        agentIdentifier: s?.agentIdentifier ?? null,
        position: idx + 1,
      };
    });

    return engineSuccess(result);
  } catch (err: unknown) {
    return toEngineError(err, 'E_INTERNAL', 'Failed to show session chain');
  }
}

/**
 * Inject context protocol content.
 *
 * @param protocolType - The protocol type to inject
 * @param params - Optional taskId and variant
 * @param projectRoot - Optional project root
 * @returns EngineResult with injected context data
 *
 * @task T1573
 */
export function sessionContextInject(
  protocolType: string,
  params?: { taskId?: string; variant?: string },
  projectRoot?: string,
): EngineResult<ContextInjectionData> {
  try {
    const result = injectContext(protocolType, params, projectRoot);
    return engineSuccess(result);
  } catch (err: unknown) {
    return toEngineError(err, 'E_INTERNAL', 'Failed to inject context');
  }
}
