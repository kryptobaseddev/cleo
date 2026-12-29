/**
 * Caller-side claim operations: who is claiming, and the lease lifecycle
 * verbs built on the accessor's claim chokepoint (T12502 · epic T12497).
 *
 * The compare-and-set itself lives in the store (`updateTaskFields` with a
 * `TaskClaimGuard`, reached through `DataAccessor.claimTask` /
 * `unclaimTask`). This module resolves the CALLER's identity — its bound
 * session (never the newest-active guess, T12500) and agent id — and maps the
 * CLI flags to a claim mode.
 *
 * @task T12502
 * @epic T12497
 */

import { execFileSync } from 'node:child_process';
import type { Session, TaskAuditLogRow, TaskClaim, TaskClaimMode } from '@cleocode/contracts';
import { boundedExecOptions, readPortableProjectId } from '@cleocode/paths';
import { and, eq, gt, inArray, isNull, lte, or } from 'drizzle-orm';
import type { LeadCrashCheckpoint } from '../sessions/lead-checkpoint.js';
import { TERMINAL_KEY_SOURCES } from '../sessions/terminal-identity.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { tasksAgentInstances } from '../store/schema/cleo-project/runtime.js';
import {
  bindCallerWorktreeIfFree,
  ensureAgentSession,
  getSession,
  resolveBoundSession,
  SESSION_ACTIVITY_THROTTLE_MS,
  sessionHoldsStaleClaim,
  setSessionSpawnedBy,
  touchSessionActivity,
  updateSession,
} from '../store/session-store.js';
import { getDb, getNativeTasksDb } from '../store/sqlite.js';
import {
  claimClockNow,
  DISPATCH_TAKEOVER_WINDOW_MS,
  leaseExpiresAtFrom,
  resolveClaimMode,
  sameClaimAgent,
  TASK_CLAIM_DISPATCH_ACTION,
  taskClaimLeaseMs,
} from '../store/task-claim.js';
import * as schema from '../store/tasks-schema.js';
import { runHeartbeatWrite } from '../store/with-retry.js';

/** The identity a claim is recorded under. */
export interface Claimant {
  /** The caller's bound session, or `null` when unbound (no lease is taken). */
  sessionId: string | null;
  /** The caller's agent identity, or `null`. */
  agentId: string | null;
}

/** Explicit overrides for a claim that another session holds. */
export interface ClaimOverrideFlags {
  /** Take over a lease that has EXPIRED (`--take-over`). Audited. */
  takeOver?: boolean;
  /** Take over even a LIVE lease (`--force-claim`). Audited. */
  forceClaim?: boolean;
}

/**
 * Resolve the same worker identity for read-only inspection and claim writes.
 *
 * @param session - Caller's bound session, if any.
 * @param agentId - Explicit agent override.
 * @returns The worker identity or null for an unnamed caller.
 */
export function resolveClaimAgent(
  session: Session | undefined,
  agentId?: string | null,
): string | null {
  return (
    agentId ||
    session?.agentIdentifier ||
    session?.agentHandle ||
    process.env['CLEO_AGENT_ID'] ||
    null
  );
}

/**
 * Resolve the claimant for the calling process.
 *
 * The session is the caller's BOUND session (connection, `CLEO_SESSION_ID`
 * naming a real row, or the terminal binding) — an unbound caller claims as
 * `null` and holds no lease. The agent id is the explicit one, else the bound
 * session's agent identity, else `CLEO_AGENT_ID`.
 *
 * @param cwd - Project root for session resolution.
 * @param agentId - Explicit agent id (`cleo claim --agent`), when given.
 * @returns The claimant.
 * @example
 * ```ts
 * const claimant = await resolveClaimant(projectRoot);
 * ```
 */
export async function resolveClaimant(cwd?: string, agentId?: string | null): Promise<Claimant> {
  // T14269: an agent in a shared harness session claims as its own session.
  await ensureAgentSession(cwd);
  const bound = await resolveBoundSession(cwd, undefined, { writeOperation: 'claim work' });
  const session = bound?.session;
  if (session) {
    const { assertSessionHolder } = await import('../sessions/role-guard.js');
    await assertSessionHolder(cwd, session.id);
  }
  // T14869: a claim from a linked worktree binds it to the claimant's session.
  if (session && !bound?.adopted) await bindCallerWorktreeIfFree(session.id, cwd);
  return {
    sessionId: session?.id ?? null,
    agentId: resolveClaimAgent(session, agentId),
  };
}

/**
 * Map override flags to a claim mode.
 *
 * @param flags - `--take-over` / `--force-claim`.
 * @returns `force`, `take-over` or `acquire`.
 * @example
 * ```ts
 * claimModeFor({ takeOver: true }); // 'take-over'
 * ```
 */
export function claimModeFor(flags: ClaimOverrideFlags): Exclude<TaskClaimMode, 'release'> {
  return resolveClaimMode(flags);
}

/**
 * Release `taskId`'s lease when `sessionId` holds it; a no-op otherwise
 * (unclaimed, or held by another session — never an error). With `agentId`,
 * a lease recorded for a DIFFERENT agent of the same session is not the
 * caller's either (T14269): identity is (session, agent).
 *
 * @param acc - Task accessor (may be inside a transaction).
 * @param taskId - The task.
 * @param sessionId - The caller's session.
 * @param agentId - The caller's agent, when known.
 * @returns `true` when a lease was released.
 * @example
 * ```ts
 * await releaseOwnClaim(acc, 'T1', claimant.sessionId);
 * ```
 */
export async function releaseOwnClaim(
  acc: DataAccessor,
  taskId: string,
  sessionId: string | null,
  agentId: string | null = null,
): Promise<boolean> {
  if (!sessionId) return false;
  const task = await acc.loadSingleTask(taskId);
  if (task?.claim?.sessionId !== sessionId) return false;
  if (!sameClaimAgent(task.claim.agentId, agentId)) return false;
  return acc.unclaimTask(taskId, { sessionId });
}

/**
 * Heartbeat: extend every lease the session holds by one lease length.
 *
 * @param acc - Task accessor.
 * @param sessionId - The holder session.
 * @param now - Clock override (ISO-8601 UTC) for tests.
 * @returns Number of leases renewed.
 * @example
 * ```ts
 * await renewClaimsForSession(acc, req.sessionId);
 * ```
 */
export async function renewClaimsForSession(
  acc: DataAccessor,
  sessionId: string,
  now: string = new Date().toISOString(),
): Promise<number> {
  return acc.renewSessionClaims(sessionId, leaseExpiresAtFrom(now, taskClaimLeaseMs()));
}

/**
 * Activity heartbeat for a project (T12502): extend every lease `sessionId`
 * holds there. The CLI dispatcher calls it after each successful mutation by
 * a bound session, so an agent that keeps working keeps its claims.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The session that just did work.
 * @returns Number of leases renewed.
 * @example
 * ```ts
 * await renewProjectSessionClaims(projectRoot, req.sessionId);
 * ```
 */
export async function renewProjectSessionClaims(
  projectRoot: string,
  sessionId: string,
): Promise<number> {
  return renewClaimsForSession(await getTaskAccessor(projectRoot), sessionId);
}

/** What one session heartbeat did (T12540). */
export interface SessionHeartbeatResult {
  /** `true` when the session's `lastActivity` was written (not throttled or skipped). */
  readonly activityTouched: boolean;
  /** Claim leases extended. */
  readonly leasesRenewed: number;
}

/**
 * Record the session and executor beat together. Progress already holds the task
 * write lock, so it can reject a closed session before saving its note.
 * @internal
 */
export async function recordSessionActivity(
  projectRoot: string,
  sessionId: string,
  nowMs: number,
  source: 'read' | 'mutation' | 'progress',
): Promise<boolean> {
  const touched = await touchSessionActivity(
    sessionId,
    projectRoot,
    nowMs,
    source === 'progress' ? 'progress' : 'best-effort',
  );
  if (touched && source !== 'read') {
    try {
      const db = await getDb(projectRoot);
      const due = and(
        eq(tasksAgentInstances.sessionId, sessionId),
        eq(tasksAgentInstances.agentType, 'executor'),
        isNull(tasksAgentInstances.stoppedAt),
        lte(
          tasksAgentInstances.lastHeartbeat,
          new Date(nowMs - SESSION_ACTIVITY_THROTTLE_MS).toISOString(),
        ),
      );
      // Probe the session index first. Even a zero-row UPDATE takes the writer lock.
      if (
        db
          .select({ id: tasksAgentInstances.id })
          .from(tasksAgentInstances)
          .where(due)
          .limit(1)
          .get()
      ) {
        const write = () =>
          db
            .update(tasksAgentInstances)
            .set({ lastHeartbeat: new Date(nowMs).toISOString() })
            .where(due)
            .run();
        if (source === 'progress') write();
        else runHeartbeatWrite(db, getNativeTasksDb(projectRoot), write);
      }
    } catch {
      // An unavailable worker registry must not prevent claim renewal.
    }
  }
  return touched;
}

/**
 * The ONE activity heartbeat a bound session's successful mutation triggers
 * (T12540 · T12502): refresh the session's `lastActivity` (throttled to once
 * per `SESSION_ACTIVITY_THROTTLE_MS`), extend its claim leases, and refresh a
 * lead's crash checkpoint: at once when a claim, PR, worker or job changed, else
 * when its own minute throttle expires. An active lead's first mutation seeds an
 * empty-intent checkpoint, or takes the seat of a holder that ended or died.
 * Activity and claims are best-effort, cheap in the common case (an indexed
 * read, no write lock), and skip rather than wait on a contended lock; a failure
 * of one never stops the other. A provider or existing checkpoint triggers the lead check.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The session that just did work.
 * @param nowMs - Clock override for tests.
 * @param source - Only a mutation that landed an activity beat may update worker rows.
 * @param output - Closed when the caller stops collecting warnings.
 * @returns What the beat did.
 * @example
 * ```ts
 * await heartbeatProjectSession(projectRoot, req.sessionId);
 * ```
 * @task T12540
 */
export async function heartbeatProjectSession(
  projectRoot: string,
  sessionId: string,
  nowMs: number = Date.now(),
  source: 'mutation' | 'read' = 'mutation',
  output?: AbortSignal,
): Promise<SessionHeartbeatResult> {
  const activityTouched = await recordSessionActivity(projectRoot, sessionId, nowMs, source).catch(
    () => false,
  );
  const accessor = await getTaskAccessor(projectRoot);
  const leasesRenewed = await renewClaimsForSession(
    accessor,
    sessionId,
    new Date(nowMs).toISOString(),
  );
  // T14133: a working spawned session keeps its agent-session lease with its
  // claims, only while it is active: an ended session's lease stays released.
  try {
    const { unexpiredAgentLeases, renewAgentLeasesForSession } = await import(
      '../resources/agent-lease.js'
    );
    if (unexpiredAgentLeases(nowMs).some((l) => l.sessionId === sessionId)) {
      const { getSession } = await import('../store/session-store.js');
      if ((await getSession(sessionId, projectRoot))?.status === 'active') {
        renewAgentLeasesForSession(sessionId, nowMs + taskClaimLeaseMs());
      }
    }
  } catch {
    // Best-effort: the lease lapses with its TTL, as an idle claim does.
  }
  // T14805: the worker's own first heartbeat records its harness process on its lease
  // (once), so the task's completion can end a packet-spawned worker too. A session that
  // beats although its recorded process is dead was resumed: its new process replaces the
  // old one, or the live session would lose its slot (T15947).
  try {
    const own = process.env['CLEO_SESSION_ID'] === sessionId;
    const { isAgentLeaseProcessGone, setAgentLeaseProcess, unexpiredAgentLeases } = await import(
      '../resources/agent-lease.js'
    );
    const due = unexpiredAgentLeases(nowMs).filter(
      (l) =>
        l.sessionId === sessionId &&
        ((own && l.procProbed !== true && (l.pid ?? null) === null) || isAgentLeaseProcessGone(l)),
    );
    if (due.length > 0) {
      const { findSessionHarnessRoot } = await import('../orchestrate/worker-process.js');
      const proc = own ? findSessionHarnessRoot(sessionId) : null;
      for (const l of due) setAgentLeaseProcess(l.id, proc);
    }
  } catch {
    // Best-effort: without a recorded process the worker ends with its session.
  }
  await heartbeatLeadCheckpoint(projectRoot, sessionId, nowMs, output);
  return { activityTouched, leasesRenewed };
}

/** How often a named session in a shell without a provider id asks who leads. */
const SHELL_CHECK_MS = 10 * 60_000;
const SHELL_CHECK_KEY = 'lead_shell_check';

/** The answered shell checks, and those of them that are still recent. */
async function shellChecks(projectRoot: string, nowMs: number) {
  const accessor = await getTaskAccessor(projectRoot);
  const previous = await accessor.getMetaValue<Record<string, number>>(SHELL_CHECK_KEY);
  const recent = Object.entries(previous ?? {}).filter(([, at]) => nowMs - at < SHELL_CHECK_MS);
  return { previous, recent };
}

/** Remember an answered check. An unanswered one must not silence the next commands (T16398). */
async function recordShellCheck(
  projectRoot: string,
  sessionId: string,
  nowMs: number,
): Promise<void> {
  const { tryCompareAndSetMetaValue } = await import('../store/sqlite-data-accessor.js');
  const { previous, recent } = await shellChecks(projectRoot, nowMs);
  const next = { ...Object.fromEntries(recent), [sessionId]: nowMs };
  await tryCompareAndSetMetaValue(projectRoot, SHELL_CHECK_KEY, previous, next);
}

/**
 * Whether to ask AgentMBX about a shell without a provider id (T15942). A declared lead is told
 * without a check that its state is not saved. An unnamed shell never leads, and a named one
 * asks rarely, so plain updates stay light (T15739).
 */
async function checksShell(
  projectRoot: string,
  sessionId: string,
  nowMs: number,
  output?: AbortSignal,
): Promise<boolean> {
  const { NO_CONVERSATION, showNotice } = await import('../sessions/lead-notice.js');
  const caller = `${sessionId}:`;
  if (process.env.CLEO_AGENT_ROLE === 'lead') {
    await showNotice(projectRoot, caller, nowMs, output);
    await showNotice(projectRoot, caller, nowMs, output, NO_CONVERSATION);
    return false;
  }
  const session = await getSession(sessionId, projectRoot);
  if (!session?.agentHandle && !session?.agentIdentifier) return false;
  const { recent } = await shellChecks(projectRoot, nowMs);
  if (!recent.some(([id]) => id === sessionId)) return true;
  // The answer may have come after the last response.
  await showNotice(projectRoot, caller, nowMs, output);
  return false;
}

/**
 * Let an ordinary command refresh the verified lead's local facts without renewing claims.
 * Unflagged provider sessions can lead. A role flag only asks for the check.
 */
export async function heartbeatLeadCheckpoint(
  projectRoot: string,
  sessionId: string,
  nowMs = Date.now(),
  output?: AbortSignal,
) {
  const role = process.env.CLEO_AGENT_ROLE;
  if ((role && role !== 'lead') || output?.aborted) return;
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const checkpoint = await accessor.getMetaValue<LeadCrashCheckpoint>('lead_checkpoint');
    const active = checkpoint?.sessionId === sessionId && checkpoint.phase !== 'ended';
    // No external lookup or heavy checkpoint imports on plain shell updates (T15739).
    const provider = TERMINAL_KEY_SOURCES.some(
      ({ kind, envVar }) => kind === 'provider' && process.env[envVar],
    );
    if (!active && readPortableProjectId(projectRoot).status !== 'valid') return;
    const shell = !active && !provider;
    if (shell && !(await checksShell(projectRoot, sessionId, nowMs, output))) return;
    const { refreshLeadCrashCheckpoint } = await import('../sessions/lead-checkpoint.js');
    const { trackBackgroundOp } = await import('../store/background-ops.js');
    // AgentMBX can answer after the response. Teardown then waits for the save (T15942).
    if (!output?.aborted)
      await trackBackgroundOp(
        refreshLeadCrashCheckpoint(projectRoot, sessionId, {
          nowMs,
          command: true,
          output,
        })
          .then(async (outcome) => {
            if (shell && outcome !== 'unanswered')
              await recordShellCheck(projectRoot, sessionId, nowMs);
          })
          .catch(() => undefined),
      );
  } catch {
    // The next command retries. Transactional intent remains durable.
  }
}

/**
 * Activity heartbeat for a session that is alive but not writing (T14546): a
 * read by the holder, or a shell command its harness hook saw. A worker
 * waiting on CI or a review round makes no mutation for longer than a lease,
 * so its claim lapsed while its dispatch was live.
 *
 * Runs {@link heartbeatProjectSession} without updating workers only when a lease the session
 * holds has less than half its length left (or has already lapsed; the probe
 * is `sessionHoldsStaleClaim`), so an
 * agent whose mutations keep its leases fresh pays one indexed read and no
 * write. Only leases the session STILL holds are extended: a task another
 * session took over in the meantime is never touched. A store whose twin
 * collapse blocks task writes is left alone.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The session that just showed activity.
 * @param nowMs - Clock override for tests.
 * @param output - Closed when the caller stops collecting warnings.
 * @returns Number of leases renewed.
 * @example
 * ```ts
 * await renewStaleSessionClaims(projectRoot, req.sessionId);
 * ```
 * @task T14546
 */
export async function renewStaleSessionClaims(
  projectRoot: string,
  sessionId: string,
  nowMs: number = Date.now(),
  output?: AbortSignal,
): Promise<number> {
  if (!(await sessionHoldsStaleClaim(sessionId, projectRoot, nowMs))) return 0;
  const { storeWriteBlock } = await import('../store/store-write-guard.js');
  if (await storeWriteBlock(projectRoot, { domain: 'tasks', operation: 'claim' })) return 0;
  return (await heartbeatProjectSession(projectRoot, sessionId, nowMs, 'read', output))
    .leasesRenewed;
}

/**
 * The sessions among `sessionIds` that hold a LIVE claim lease (T12502). A
 * lease is renewed by its holder's activity (the dispatch heartbeat after a
 * mutation, a read or hook beat once it is half gone, T14546), so a live lease
 * proves the session was active within one lease length — `session gc` uses this to keep a long-running session that is
 * still working from being orphaned (which would drop its leases).
 *
 * @param projectRoot - Project root.
 * @param sessionIds - Candidate sessions.
 * @param now - ISO-8601 UTC instant for the expiry comparison.
 * @returns The subset holding at least one unexpired lease.
 * @example
 * ```ts
 * const alive = await sessionsHoldingLiveClaims(root, ['ses_a', 'ses_b']);
 * ```
 */
export async function sessionsHoldingLiveClaims(
  projectRoot: string,
  sessionIds: readonly string[],
  now: string = new Date().toISOString(),
): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const db = await getDb(projectRoot);
  const rows = await db
    .selectDistinct({ sessionId: schema.tasks.claimedBySession })
    .from(schema.tasks)
    .where(
      and(
        inArray(schema.tasks.claimedBySession, [...sessionIds]),
        gt(schema.tasks.leaseExpiresAt, now),
      ),
    )
    .all();
  return new Set(rows.flatMap((r) => (r.sessionId ? [r.sessionId] : [])));
}

/**
 * The tasks whose working state must be kept (T14268): every task with a live
 * claim lease, every task an active session has in focus (a lease that lapses
 * mid-run never exposes a worker's worktree), and, until stored `active` is
 * retired, every task still stored as `active`.
 *
 * @param projectRoot - Project root.
 * @param now - ISO-8601 UTC instant (defaults to the claim clock).
 * @returns The task ids.
 * @example
 * ```ts
 * pruneWorktreesForProject(root, await inProgressTaskIds(root));
 * ```
 */
export async function inProgressTaskIds(
  projectRoot: string,
  now: string = claimClockNow(),
): Promise<Set<string>> {
  const db = await getDb(projectRoot);
  const leased = await db
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(or(gt(schema.tasks.leaseExpiresAt, now), eq(schema.tasks.status, 'active')))
    .all();
  const focused = await db
    .select({ id: schema.sessions.currentTask })
    .from(schema.sessions)
    .where(eq(schema.sessions.status, 'active'))
    .all();
  return new Set([...leased, ...focused].flatMap((r) => (r.id ? [r.id] : [])));
}

/**
 * Renew one task's lease for its holder (`cleo claim <id> --renew`).
 *
 * @param acc - Task accessor.
 * @param taskId - The task.
 * @param claimant - The caller; must be the holder.
 * @returns The renewed lease.
 * @throws CleoError `E_TASK_CLAIMED` when another session holds it, or
 *   `E_NOT_FOUND` when the caller holds no lease on it.
 * @example
 * ```ts
 * await renewTaskClaim(acc, 'T1', claimant);
 * ```
 */
export async function renewTaskClaim(
  acc: DataAccessor,
  taskId: string,
  claimant: Claimant,
): Promise<TaskClaim | null> {
  return acc.claimTask(taskId, { ...claimant, mode: 'renew' });
}

/** Audit actions a dispatcher may write between its take-over and the hand-off (T15055). */
const DISPATCH_STEP_ACTIONS = new Set([
  'task_claim_takeover',
  'task_claim_renew',
  'task_claim_released',
  'task_claim_handoff',
  'start',
  'task_start',
  'task_stop',
  'spawn',
  'spawn_claim_grant',
]);

/**
 * Record that `dispatcher` handed `taskId` to a spawned worker right after taking
 * over an expired claim (T15055). The marker is written only when the dispatcher's
 * first take-over of the task (of an expired lease) is at most
 * {@link DISPATCH_TAKEOVER_WINDOW_MS} old and nothing but claim and spawn steps was
 * recorded on the task in its session since. The window runs from the durable
 * take-over row, so lease-renewal receipts cannot stretch it, and a lead
 * that holds the task to work on it and spawns later stays an author. The marker records
 * the commit the worker starts from ({@link SpawnHead}); with no answer from git, no marker
 * is written. Best-effort: a failed write leaves the dispatcher an author, as before.
 */
async function recordDispatchTakeover(
  acc: DataAccessor,
  taskId: string,
  dispatcher: { id: string; agentHandle?: string | null },
  worker: { sessionId: string; agentId: string | null },
  spawnHead: () => SpawnHead | null,
): Promise<void> {
  try {
    const rows = await acc.queryAuditLog({ taskIds: [taskId] });
    const now = new Date().toISOString();
    const mine = (row: TaskAuditLogRow): boolean => {
      try {
        return (
          (JSON.parse(row.afterJson ?? 'null') as { sessionId?: unknown } | null)?.sessionId ===
          dispatcher.id
        );
      } catch {
        return false;
      }
    };
    const takeovers = rows.filter((r) => r.action === 'task_claim_takeover' && mine(r));
    const first = takeovers.map((r) => r.timestamp).sort()[0];
    if (first === undefined) return;
    if (Date.parse(now) - Date.parse(first) > DISPATCH_TAKEOVER_WINDOW_MS) return;
    const expired = takeovers.every((r) => {
      try {
        return (
          (JSON.parse(r.detailsJson ?? 'null') as { leaseExpired?: unknown } | null)
            ?.leaseExpired === true
        );
      } catch {
        return false;
      }
    });
    if (!expired) return;
    // A new claim keeps the dispatcher an author; lease renewal alone does not.
    if (
      rows.some(
        (r) =>
          r.action !== 'task_claim_takeover' &&
          r.action !== 'task_claim_renew' &&
          r.action !== 'task_claim_released' &&
          mine(r),
      )
    )
      return;
    const worked = rows.some(
      (r) =>
        r.sessionId === dispatcher.id &&
        r.timestamp >= first &&
        !DISPATCH_STEP_ACTIONS.has(r.action),
    );
    if (worked) return;
    // T15055: a git commit writes no audit row, so the marker records the commit the worker
    // starts from; the review check clears the dispatcher only from a clean head.
    const head = spawnHead();
    if (head === null) return;
    await acc.appendLog({
      action: TASK_CLAIM_DISPATCH_ACTION,
      taskId,
      actor: dispatcher.agentHandle || dispatcher.id,
      sessionId: dispatcher.id,
      timestamp: now,
      details: {
        dispatcherSessionId: dispatcher.id,
        takeoverAt: first,
        headSha: head.headSha,
        baseSha: head.baseSha,
        clean: head.clean,
        workerSessionId: worker.sessionId,
        workerAgentId: worker.agentId,
      },
    });
  } catch {
    // the dispatcher stays an author of the task
  }
}

/** The commit a spawned worker starts from (T15055). */
export interface SpawnHead {
  /** The task branch head (local, else remote), or the base when the branch does not exist yet. */
  headSha: string;
  /** The base the branch is judged against (`origin/HEAD`, else `origin/main`). */
  baseSha: string;
  /** Whether every existing task branch head is an ancestor of the base: no commits of its own. */
  clean: boolean;
}

/** Reads the {@link SpawnHead} of a task, or null when git cannot answer. Injected by tests. */
export type SpawnHeadProbe = (projectRoot: string, taskId: string) => SpawnHead | null;

/**
 * The default {@link SpawnHeadProbe}: `task/<taskId>` (local and `origin/`) against
 * `origin/HEAD`, else `origin/main`, in the project's git clone (T15055).
 */
export const probeSpawnHead: SpawnHeadProbe = (projectRoot, taskId) => {
  const git = (args: string[]): string =>
    execFileSync(
      'git',
      args,
      boundedExecOptions({
        cwd: projectRoot,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      }),
    ).trim();
  const sha = (ref: string): string | null => {
    try {
      const s = git(['rev-parse', '--verify', '-q', ref + '^{commit}']);
      return /^[0-9a-f]{40}$/.test(s) ? s : null;
    } catch {
      return null;
    }
  };
  const baseSha = sha('refs/remotes/origin/HEAD') ?? sha('refs/remotes/origin/main');
  if (baseSha === null) return null;
  const branches = [sha(`refs/heads/task/${taskId}`), sha(`refs/remotes/origin/task/${taskId}`)];
  const heads = branches.filter((b): b is string => b !== null);
  const clean = heads.every((b) => {
    try {
      git(['merge-base', '--is-ancestor', b, baseSha]);
      return true;
    } catch {
      return false;
    }
  });
  return { headSha: heads[0] ?? baseSha, baseSha, clean };
};

/**
 * What {@link claimSpawnedTask} changed, so a failed spawn can undo it with
 * {@link releaseSpawnClaim} (T12502).
 */
export interface SpawnClaimReceipt {
  /** The lease the spawned session now holds, or `null` when the task does not exist. */
  readonly claim: TaskClaim | null;
  /** The lease on the task before the spawn (e.g. the orchestrator's), if any. */
  readonly previous: TaskClaim | null;
}

/**
 * Claim a task for the agent a spawn is about to start (T12502).
 *
 * The spawned agent's own session takes the lease and records the calling
 * orchestrator session as its spawn-edge parent (`parentSessionId`) and as
 * the trusted spawner (`spawnedBySessionId`, via `setSessionSpawnedBy` —
 * the only edge the claim chokepoint honours). When the
 * orchestrator's session held the lease (it ran `cleo start` or `cleo claim`
 * first), the lease is handed to the spawned session (audited as a
 * hand-off). Parent and child are one claim family: either may take the lease
 * back without an override, so a worker whose calls resolve to the
 * orchestrator's session is not refused by its own spawn. Any other live or
 * expired holder refuses the spawn with `E_TASK_CLAIMED`. A re-spawn reuses
 * the same per-agent session, so it renews its own lease. A task that does
 * not exist is left to the spawn's own validation.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task being spawned.
 * @param identity - The spawned agent's session and agent id.
 * @param probe - Reads the commit the worker starts from, for the dispatch marker (T15055).
 * @returns The lease taken and the lease it replaced (for rollback).
 * @throws CleoError `E_TASK_CLAIMED` when another session holds the task.
 * @example
 * ```ts
 * const receipt = await claimSpawnedTask(root, 'T1', { sessionId: s.sessionId, agentId: s.agentId });
 * ```
 */
export async function claimSpawnedTask(
  projectRoot: string,
  taskId: string,
  identity: { sessionId: string; agentId: string | null },
  probe: SpawnHeadProbe = probeSpawnHead,
): Promise<SpawnClaimReceipt> {
  const acc = await getTaskAccessor(projectRoot);
  const task = await acc.loadSingleTask(taskId);
  if (!task) return { claim: null, previous: null };
  const orchestrator = (await resolveBoundSession(projectRoot))?.session;
  if (orchestrator && orchestrator.id !== identity.sessionId) {
    const child = await getSession(identity.sessionId, projectRoot);
    if (child && !child.parentSessionId) {
      await updateSession(identity.sessionId, { parentSessionId: orchestrator.id }, projectRoot);
    }
    // The TRUSTED spawn edge: the claim chokepoint reads this, never the
    // self-declared `parentSessionId`, to let the family share the lease.
    if (child) await setSessionSpawnedBy(identity.sessionId, orchestrator.id, projectRoot);
  }
  const claim = await acc.claimTask(taskId, {
    sessionId: identity.sessionId,
    agentId: identity.agentId,
    mode: 'acquire',
    handoffFrom: orchestrator?.id ?? null,
  });
  if (claim && orchestrator && orchestrator.id !== identity.sessionId) {
    await recordDispatchTakeover(acc, taskId, orchestrator, identity, () =>
      probe(projectRoot, taskId),
    );
  }
  return { claim, previous: task.claim ?? null };
}

/**
 * Undo {@link claimSpawnedTask} for a spawn that failed after claiming
 * (T12502): release the spawned session's lease and give the task back to
 * the session that held it before (the orchestrator on a hand-off). A lease
 * the spawned session already held before this spawn (a re-spawn) is kept.
 * Best-effort: a failure here never masks the spawn's own error.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task whose spawn failed.
 * @param sessionId - The spawned session.
 * @param receipt - What the claim changed.
 * @returns `true` when the spawn's lease was undone.
 * @example
 * ```ts
 * if (!spawnSucceeded) await releaseSpawnClaim(root, taskId, child.sessionId, receipt);
 * ```
 */
export async function releaseSpawnClaim(
  projectRoot: string,
  taskId: string,
  sessionId: string,
  receipt: SpawnClaimReceipt,
): Promise<boolean> {
  if (!receipt.claim || receipt.previous?.sessionId === sessionId) return false;
  try {
    const acc = await getTaskAccessor(projectRoot);
    if (!(await releaseOwnClaim(acc, taskId, sessionId))) return false;
    const previous = receipt.previous;
    if (previous) {
      await acc.claimTask(taskId, {
        sessionId: previous.sessionId,
        agentId: previous.agentId,
        mode: 'acquire',
      });
    }
    return true;
  } catch {
    return false;
  }
}
