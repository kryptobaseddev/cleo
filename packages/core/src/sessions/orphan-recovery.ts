/**
 * Crash-safe sessions (T14996 · owner decision D11268).
 *
 * A session is a lease. When its harness process is proven gone, or it has
 * shown no sign of life past the offline threshold, the next CLEO call that
 * reconciles (an unbound mutation, `cleo resume`) closes it and records a
 * continuation derived from the audit log, its claims, its task branches'
 * commits and their linked PRs: a crash or a forgotten `session end` loses
 * nothing, and no note is required.
 *
 * Closing a session releases its claims (the store's end trigger, exactly as a
 * clean `session end`), so the board reads the same either way. The released
 * task ids are kept in the closed session's handoff:
 *
 * - the next session started in the SAME harness and worktree continues the
 *   orphan silently: it adopts those claims and says so once;
 * - any other session sees the orphan in `cleo resume` and adopts its claims
 *   explicitly with one call (`cleo claim adopt <sessionId>`).
 *
 * A mutation from an unbound caller whose terminal identity is unambiguous
 * starts a session implicitly ({@link startImplicitSession}) instead of being
 * refused.
 *
 * @task T14996
 * @epic T14918
 */

import type {
  ImplicitSessionStart,
  OrphanCloseReason,
  ResumeOrphanSession,
  ResumeRecovery,
  Session,
  SessionContinuation,
} from '@cleocode/contracts';
import {
  bindTerminalToSession,
  createSession,
  insertHandoffEntry,
  listSessionBindingKeys,
  resolveBoundSession,
  sessionLastSeenMs,
  sessionsHeldByBindings,
  unbindSessionTerminals,
  updateSession,
} from '../store/session-store.js';
import { generateSessionId } from './session-id.js';
import { bindingProcess, resolveTerminalKeys, type TerminalKey } from './terminal-identity.js';

/**
 * Note that marks a session CLEO started implicitly (T14996), so an explicit
 * `cleo session start` in the same terminal supersedes it instead of being
 * refused.
 */
export const IMPLICIT_SESSION_NOTE = '[implicit-start]';

/**
 * True when CLEO started `session` implicitly for an unbound mutation.
 *
 * @param session - The session row.
 * @returns Whether it carries {@link IMPLICIT_SESSION_NOTE}.
 * @task T14996
 */
export function isImplicitSession(session: Pick<Session, 'notes'>): boolean {
  return session.notes?.includes(IMPLICIT_SESSION_NOTE) ?? false;
}

/** Environment variable that turns implicit session start off when set to `0`. */
export const IMPLICIT_SESSION_ENV = 'CLEO_IMPLICIT_SESSION';

/**
 * How long a session whose harness is proven gone stays untouched before
 * ANOTHER harness closes it. A script that names the session through
 * `CLEO_SESSION_ID` may outlive the shell that started it; its mutations beat
 * the session within this window. The same harness and worktree coming back
 * needs no wait: its presence is the restart.
 */
export const ORPHAN_HARNESS_GRACE_MS = 5 * 60 * 1000;

/** Most orphaned sessions {@link listOrphanSessions} returns. */
const ORPHAN_LIST_LIMIT = 20;

/** Most audit rows read to derive one continuation. */
const AUDIT_ROWS_READ = 500;

/**
 * The one command that adopts an orphaned session's claims.
 *
 * @param sessionId - The closed orphan.
 * @returns `cleo claim adopt <sessionId>`.
 */
export function adoptCommand(sessionId: string): string {
  return `cleo claim adopt ${sessionId}`;
}

/**
 * Where a session ran, as far as recovery needs to tell two sessions apart:
 * its linked worktree, its harness (program, provider variable, or terminal
 * tab) and its `CLEO_AGENT_ID` agent.
 */
export interface HarnessSignature {
  /** The `worktree:<root>` key, or `null` outside a linked worktree. */
  worktree: string | null;
  /** Harness program (`claude`), provider variable, or tab/pane key; `null` when nothing names one. */
  harness: string | null;
  /** The `CLEO_AGENT_ID` agent, when one was named. */
  agent: string | null;
}

/**
 * The harness signature of a set of identity keys (a caller's
 * {@link resolveTerminalKeys}, or a session's stored binding keys).
 *
 * @param keys - Identity keys.
 * @returns The signature.
 * @example
 * ```ts
 * harnessSignature(resolveTerminalKeys()); // { worktree: 'worktree:/w/T1', harness: 'claude', agent: null }
 * ```
 */
export function harnessSignature(
  keys: readonly Pick<TerminalKey, 'key' | 'kind'>[],
): HarnessSignature {
  const find = (kind: TerminalKey['kind']): string | null =>
    keys.find((k) => k.kind === kind)?.key ?? null;
  const agentKey = find('agent');
  const harnessKey = find('harness');
  const providerKey = find('provider');
  const agent =
    (agentKey ? /\|agent:([^|]+)$/.exec(agentKey)?.[1] : undefined) ??
    (harnessKey ? /#agent=([^|]+)/.exec(harnessKey)?.[1] : undefined) ??
    null;
  const program = harnessKey ? (/^harness:([^:]+):/.exec(harnessKey)?.[1] ?? null) : null;
  const providerVar = providerKey ? (/^env:([^=]+)=/.exec(providerKey)?.[1] ?? null) : null;
  return {
    worktree: find('worktree'),
    harness: program ?? providerVar ?? find('multiplexer') ?? find('terminal'),
    agent,
  };
}

/**
 * Whether two signatures name the same harness in the same worktree (and the
 * same agent, when one is named). An unnamed harness never matches.
 *
 * @param a - One signature.
 * @param b - The other.
 * @returns `true` when a session of `b` may silently continue one of `a`.
 */
export function sameHarness(a: HarnessSignature, b: HarnessSignature): boolean {
  return (
    a.harness !== null &&
    a.harness === b.harness &&
    a.worktree === b.worktree &&
    a.agent === b.agent
  );
}

/** What a closed orphan's handoff records beside its continuation. */
interface OrphanMarker {
  reason: OrphanCloseReason;
  closedAt: string;
  /** Open tasks it held when it was closed. */
  claims: string[];
  signature: HarnessSignature;
}

/** An orphan as stored: the board view plus its signature. */
interface OrphanRecord {
  view: ResumeOrphanSession;
  signature: HarnessSignature;
}

/** Probes and clock, injectable for tests. */
export interface OrphanProbeOptions {
  /** The caller's own session, never closed. */
  callerSessionId?: string | null;
  /** Clock, epoch ms. */
  now?: number;
  /** Binding-process liveness probe (defaults to the real process table). */
  isHarnessLive?: (bindingKey: string) => boolean;
  /** Worker pid probe (defaults to the real process table). */
  isAlive?: (pid: number) => boolean;
  /** Offline threshold in minutes (default `CLEO_UNOWNED_AFTER_MINUTES` or 60). */
  offlineMinutes?: number;
  /** The caller's identity keys (defaults to the live terminal's). */
  keys?: readonly TerminalKey[];
}

/** An active session found orphaned. */
interface OrphanCandidate {
  session: Session;
  reason: OrphanCloseReason;
  keys: TerminalKey[];
}

/**
 * Active sessions that are orphaned (read-only): not the caller's, not run by
 * a live agent (worker pid, agent lease, unreleased Orca dispatch), not bound
 * to a live harness process; and either every process they were bound to is
 * gone (`harness-gone`, after {@link ORPHAN_HARNESS_GRACE_MS} unless the caller
 * runs in the same harness and worktree), or they showed no sign of life past
 * the offline threshold and hold no live claim lease (`idle-past-lease`).
 */
async function findOrphanedSessions(
  projectRoot: string,
  opts: OrphanProbeOptions,
  caller: HarnessSignature | null,
): Promise<OrphanCandidate[]> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const active = (await accessor.loadSessions({ status: 'active' })).filter(
    (s) => s.status === 'active' && s.id !== opts.callerSessionId,
  );
  if (active.length === 0) return [];
  const now = opts.now ?? Date.now();
  const ids = active.map((s) => s.id);
  const { sessionsHeldByAgents } = await import('./index.js');
  const { sessionsHoldingLiveClaims } = await import('../task-work/claims.js');
  const { unownedThresholdMs } = await import('../task-work/unowned-claims.js');
  const [keysBySession, byBinding, liveClaims, byAgent] = await Promise.all([
    listSessionBindingKeys(ids, projectRoot),
    sessionsHeldByBindings(ids, projectRoot, opts.isHarnessLive),
    sessionsHoldingLiveClaims(projectRoot, ids, new Date(now).toISOString()),
    sessionsHeldByAgents(projectRoot, now, opts.isAlive),
  ]);
  const offlineMs = unownedThresholdMs(opts.offlineMinutes);
  const out: OrphanCandidate[] = [];
  for (const session of active) {
    if (byAgent.has(session.id) || byBinding.get(session.id) === 'live-harness') continue;
    const keys = keysBySession.get(session.id) ?? [];
    const idleMs = now - sessionLastSeenMs(session);
    const harnessGone =
      byBinding.get(session.id) === undefined && keys.some((k) => bindingProcess(k.key) !== null);
    const restarted = caller !== null && sameHarness(harnessSignature(keys), caller);
    if (harnessGone && (restarted || idleMs >= ORPHAN_HARNESS_GRACE_MS)) {
      out.push({ session, reason: 'harness-gone', keys });
    } else if (idleMs >= offlineMs && !liveClaims.has(session.id)) {
      out.push({ session, reason: 'idle-past-lease', keys });
    }
  }
  return out;
}

/** An open task a session held, as {@link deriveSessionContinuation} reads it. */
export interface HeldTask {
  /** Task id. */
  id: string;
  /** Task title. */
  title: string;
  /** Task status. */
  status: string;
}

/** Open tasks claimed by `sessionId`, in id order. */
async function heldTasks(projectRoot: string, sessionId: string): Promise<HeldTask[]> {
  const { and, eq, notInArray } = await import('drizzle-orm');
  const { TERMINAL_TASK_STATUSES } = await import('@cleocode/contracts/status-registry.js');
  const { getDb } = await import('../store/sqlite.js');
  const schema = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  return db
    .select({ id: schema.tasks.id, title: schema.tasks.title, status: schema.tasks.status })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.claimedBySession, sessionId),
        notInArray(schema.tasks.status, [...TERMINAL_TASK_STATUSES]),
      ),
    )
    .orderBy(schema.tasks.id)
    .all();
}

/** Run a best-effort read; a failure yields `fallback`. */
async function soft<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch {
    return fallback;
  }
}

/**
 * Derive a session's continuation from what it left behind (T14996): the
 * tasks it touched and how (audit log), the tasks it held (claims), their
 * branches, worktrees and the commits on them since it started, and their
 * linked PR heads. No note is read or required.
 *
 * @param projectRoot - Project root.
 * @param session - The session.
 * @param held - Open tasks it held.
 * @returns The continuation, or `null` when it left nothing behind.
 * @task T14996
 */
export async function deriveSessionContinuation(
  projectRoot: string,
  session: Pick<Session, 'id' | 'startedAt'>,
  held: readonly HeldTask[],
): Promise<SessionContinuation | null> {
  const { desc, eq } = await import('drizzle-orm');
  const { getDb } = await import('../store/sqlite.js');
  const schema = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  const audit = await soft(
    async () =>
      db
        .select({
          taskId: schema.auditLog.taskId,
          operation: schema.auditLog.operation,
          action: schema.auditLog.action,
        })
        .from(schema.auditLog)
        .where(eq(schema.auditLog.sessionId, session.id))
        .orderBy(desc(schema.auditLog.timestamp))
        .limit(AUDIT_ROWS_READ)
        .all(),
    [],
  );
  const opsByTask = new Map<string, Set<string>>();
  for (const row of audit) {
    if (!/^T\d+$/.test(row.taskId)) continue;
    const ops = opsByTask.get(row.taskId) ?? new Set<string>();
    ops.add(row.operation ?? row.action);
    opsByTask.set(row.taskId, ops);
  }
  const taskIds = [...new Set([...held.map((t) => t.id), ...opsByTask.keys()])];

  const branches: string[] = [];
  const worktrees: string[] = [];
  const refs: string[] = [];
  await soft(async () => {
    const { enumerateWorktrees, taskIdFromBranch } = await import('../worktree/list.js');
    const { runGit } = await import('../tools/shell.js');
    for (const entry of enumerateWorktrees(projectRoot)) {
      const taskId = taskIdFromBranch(entry.branch);
      if (!taskId || !taskIds.includes(taskId)) continue;
      branches.push(entry.branch);
      worktrees.push(entry.path);
      const log = await runGit({
        args: ['log', '--format=%h', `--since=${session.startedAt}`, '-n', '5', entry.branch],
        cwd: projectRoot,
        timeoutMs: 5000,
      });
      if (log.code === 0) {
        for (const sha of log.stdout.split('\n').filter(Boolean)) refs.push(`commit:${sha}`);
      }
    }
  }, undefined);
  const prHeads = await soft(async () => {
    if (taskIds.length === 0) return [];
    const { linkedPrsFor } = await import('../tasks/pr-link.js');
    return (await linkedPrsFor(projectRoot, taskIds)).map(
      (pr) => `#${pr.prNumber}@${(pr.headSha ?? '').slice(0, 7)} (${pr.taskId})`,
    );
  }, []);

  const { normalizeContinuation } = await import('./handoff.js');
  return normalizeContinuation({
    changedWork: [...opsByTask].map(([taskId, ops]) => `${taskId}: ${[...ops].join(', ')}`),
    nextActions: held.map((t) => `continue ${t.id} (${t.title}): ${adoptCommand(session.id)}`),
    blockers: held.filter((t) => t.status === 'blocked').map((t) => `${t.id} is blocked`),
    branches,
    worktrees,
    prHeads,
    refs,
  });
}

/** Read a closed orphan's marker and continuation from its handoff JSON. */
function parseOrphanHandoff(
  json: string | null | undefined,
): { marker: OrphanMarker; continuation: SessionContinuation | null } | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as {
      orphan?: OrphanMarker;
      continuation?: SessionContinuation | null;
    };
    if (!parsed.orphan || !Array.isArray(parsed.orphan.claims)) return null;
    return { marker: parsed.orphan, continuation: parsed.continuation ?? null };
  } catch {
    return null;
  }
}

/**
 * Close every orphaned session (T14996): mark it ended (its claims are
 * released by the store's end trigger, exactly as a clean end), record a
 * handoff with the derived continuation and the released task ids, drop its
 * terminal bindings and give back its worktree locks (keeping those with
 * unsaved work). One backup snapshot is requested for the batch.
 *
 * @param projectRoot - Project root.
 * @param opts - Caller session, probes and clock.
 * @returns The sessions closed, as the board shows them.
 * @task T14996
 */
export async function closeOrphanedSessions(
  projectRoot: string,
  opts: OrphanProbeOptions = {},
): Promise<ResumeOrphanSession[]> {
  const caller = harnessSignature(opts.keys ?? resolveTerminalKeys());
  return (await closeOrphans(projectRoot, opts, caller)).map((r) => r.view);
}

async function closeOrphans(
  projectRoot: string,
  opts: OrphanProbeOptions,
  caller: HarnessSignature | null,
): Promise<OrphanRecord[]> {
  const candidates = await findOrphanedSessions(projectRoot, opts, caller);
  if (candidates.length === 0) return [];
  const { releaseSessionWorktreeLocks } = await import('../spawn/worktree-lock-holder.js');
  const { findUnsavedTaskWork } = await import('../worktree/unsaved-gate.js');
  const closedAt = new Date(opts.now ?? Date.now()).toISOString();
  const closed: OrphanRecord[] = [];
  for (const { session, reason, keys } of candidates) {
    const held = await heldTasks(projectRoot, session.id);
    const continuation = await deriveSessionContinuation(projectRoot, session, held);
    const marker: OrphanMarker = {
      reason,
      closedAt,
      claims: held.map((t) => t.id),
      signature: harnessSignature(keys),
    };
    try {
      await updateSession(
        session.id,
        {
          status: 'ended',
          endedAt: closedAt,
          notes: [
            ...(session.notes ?? []),
            `Closed by CLEO (${reason}); continuation derived from audit, claims, commits and PRs.`,
          ],
        },
        projectRoot,
      );
    } catch {
      continue; // Another call may be closing it; the next reconcile retries.
    }
    const handoff = {
      lastTask: session.taskWork?.taskId ?? null,
      tasksCompleted: session.tasksCompleted ?? [],
      tasksCreated: session.tasksCreated ?? [],
      note: null,
      noteChars: 0,
      nextAction: continuation?.nextActions[0] ?? null,
      nextActionChars: continuation?.nextActions[0]?.length ?? 0,
      continuation,
      orphan: marker,
    };
    await soft(
      () => insertHandoffEntry(session.id, JSON.stringify(handoff), projectRoot),
      undefined,
    );
    await soft(() => unbindSessionTerminals(session.id, projectRoot), 0);
    releaseSessionWorktreeLocks(projectRoot, session.id, {
      keepUnsaved: (taskId) => findUnsavedTaskWork(projectRoot, taskId),
    });
    closed.push({
      signature: marker.signature,
      view: {
        sessionId: session.id,
        name: session.name,
        agent: session.agentIdentifier ?? session.agent ?? null,
        reason,
        startedAt: session.startedAt,
        closedAt,
        claims: marker.claims,
        continuation,
        adopt: adoptCommand(session.id),
      },
    });
  }
  if (closed.length > 0) {
    await soft(async () => {
      const { requestSessionEndSnapshot } = await import('./session-end-snapshot.js');
      await requestSessionEndSnapshot(projectRoot);
    }, undefined);
  }
  return closed;
}

/** Of `taskIds`, the open ones no session holds: what can still be adopted. */
async function adoptableTasks(projectRoot: string, taskIds: readonly string[]): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const { and, inArray, isNull, notInArray } = await import('drizzle-orm');
  const { TERMINAL_TASK_STATUSES } = await import('@cleocode/contracts/status-registry.js');
  const { getDb } = await import('../store/sqlite.js');
  const schema = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  const rows = await db
    .select({ id: schema.tasks.id })
    .from(schema.tasks)
    .where(
      and(
        inArray(schema.tasks.id, [...taskIds]),
        isNull(schema.tasks.claimedBySession),
        notInArray(schema.tasks.status, [...TERMINAL_TASK_STATUSES]),
      ),
    )
    .all();
  const open = new Set(rows.map((r) => r.id));
  return taskIds.filter((id) => open.has(id));
}

/** Recently closed orphans whose claimed tasks are still adoptable, newest first. */
async function orphanRecords(projectRoot: string): Promise<OrphanRecord[]> {
  const { and, desc, eq, like } = await import('drizzle-orm');
  const { getDb } = await import('../store/sqlite.js');
  const schema = await import('../store/tasks-schema.js');
  const db = await getDb(projectRoot);
  const rows = await db
    .select({
      id: schema.sessions.id,
      name: schema.sessions.name,
      agent: schema.sessions.agentIdentifier,
      startedAt: schema.sessions.startedAt,
      handoffJson: schema.sessions.handoffJson,
    })
    .from(schema.sessions)
    .where(
      and(eq(schema.sessions.status, 'ended'), like(schema.sessions.handoffJson, '%"orphan":{%')),
    )
    .orderBy(desc(schema.sessions.endedAt))
    .limit(ORPHAN_LIST_LIMIT * 5)
    .all();
  const out: OrphanRecord[] = [];
  for (const row of rows) {
    const parsed = parseOrphanHandoff(row.handoffJson);
    if (!parsed) continue;
    const claims = await adoptableTasks(projectRoot, parsed.marker.claims);
    if (claims.length === 0) continue;
    out.push({
      signature: parsed.marker.signature,
      view: {
        sessionId: row.id,
        name: row.name,
        agent: row.agent ?? null,
        reason: parsed.marker.reason,
        startedAt: row.startedAt,
        closedAt: parsed.marker.closedAt,
        claims,
        continuation: parsed.continuation,
        adopt: adoptCommand(row.id),
      },
    });
    if (out.length >= ORPHAN_LIST_LIMIT) break;
  }
  return out;
}

/**
 * Sessions CLEO closed as orphaned whose claimed tasks no session has taken
 * since (T14996), newest first, each with its derived continuation and the one
 * command that adopts its claims. Read-only.
 *
 * @param projectRoot - Project root.
 * @returns The adoptable orphans.
 * @task T14996
 */
export async function listOrphanSessions(projectRoot: string): Promise<ResumeOrphanSession[]> {
  return (await orphanRecords(projectRoot)).map((r) => r.view);
}

/** Result of {@link adoptOrphanClaims}. */
export interface AdoptOrphanClaimsResult {
  /** The orphan adopted from. */
  sessionId: string;
  /** Tasks now claimed by the adopting session. */
  adopted: string[];
  /** Tasks left alone, with why. */
  skipped: Array<{ taskId: string; reason: string }>;
}

/**
 * Claim, for `claimant`, every open task an orphaned session held when CLEO
 * closed it (T14996). A task finished or claimed by another session since is
 * skipped with the reason; one the claimant already holds counts as adopted.
 *
 * @param projectRoot - Project root.
 * @param orphanSessionId - The closed orphan.
 * @param claimant - The adopting session and agent.
 * @returns What was adopted and skipped.
 * @task T14996
 */
export async function adoptOrphanClaims(
  projectRoot: string,
  orphanSessionId: string,
  claimant: { sessionId: string; agentId: string | null },
): Promise<AdoptOrphanClaimsResult> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const [orphan] = await accessor.loadSessions({ id: orphanSessionId });
  const parsed = parseOrphanHandoff(orphan?.handoffJson);
  const result: AdoptOrphanClaimsResult = { sessionId: orphanSessionId, adopted: [], skipped: [] };
  if (!parsed) {
    result.skipped.push({
      taskId: orphanSessionId,
      reason: 'not a session CLEO closed as orphaned (see cleo resume: orphans)',
    });
    return result;
  }
  const open = new Set(await adoptableTasks(projectRoot, parsed.marker.claims));
  for (const taskId of parsed.marker.claims) {
    const task = await accessor.loadSingleTask(taskId);
    if (task?.claim?.sessionId === claimant.sessionId) {
      result.adopted.push(taskId);
      continue;
    }
    if (!open.has(taskId)) {
      result.skipped.push({
        taskId,
        reason: task?.claim ? `claimed by ${task.claim.sessionId}` : 'finished or missing',
      });
      continue;
    }
    try {
      await accessor.claimTask(taskId, { ...claimant, mode: 'acquire' });
      result.adopted.push(taskId);
    } catch (err) {
      result.skipped.push({ taskId, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

/**
 * `cleo claim adopt <sessionId>` (T14996): adopt every claim an orphaned
 * session held for the CALLER's session, starting one implicitly when the
 * caller is unbound.
 *
 * @param projectRoot - Project root.
 * @param orphanSessionId - The closed orphan.
 * @returns What was adopted and skipped.
 * @throws CleoError `SESSION_UNBOUND` when the caller has no session and none can be started.
 * @task T14996
 */
export async function adoptSessionClaims(
  projectRoot: string,
  orphanSessionId: string,
): Promise<AdoptOrphanClaimsResult> {
  const { resolveClaimant } = await import('../task-work/claims.js');
  let claimant = await resolveClaimant(projectRoot);
  if (!claimant.sessionId) {
    const started = await startImplicitSession(projectRoot);
    if (started) claimant = { sessionId: started.sessionId, agentId: claimant.agentId };
  }
  const sessionId = claimant.sessionId;
  if (!sessionId) {
    const { CleoError } = await import('../errors.js');
    const { ExitCode } = await import('@cleocode/contracts/exit-codes.js');
    const { SESSION_UNBOUND_FIX } = await import('../store/session-store.js');
    // @sync-invariant none:input-shape an unbound adopt is refused before any claim is written
    throw new CleoError(
      ExitCode.SESSION_UNBOUND,
      'Cannot adopt claims: no session is bound to this caller',
      {
        fix: SESSION_UNBOUND_FIX,
      },
    );
  }
  return adoptOrphanClaims(projectRoot, orphanSessionId, { sessionId, agentId: claimant.agentId });
}

/** The newest orphan the caller continues: same harness and worktree. */
async function continuableOrphan(
  projectRoot: string,
  caller: HarnessSignature,
  closedNow: readonly OrphanRecord[],
): Promise<OrphanRecord | null> {
  const recent = await orphanRecords(projectRoot);
  return [...closedNow, ...recent].find((record) => sameHarness(record.signature, caller)) ?? null;
}

/**
 * Start a session implicitly for an unbound caller (T14996): the first
 * mutation needs no `cleo session start`.
 *
 * Nothing happens (`null`) when `CLEO_IMPLICIT_SESSION=0`, when nothing but
 * a legacy ppid identifies the caller, or when the new session's terminal
 * binding cannot be written. Orphaned sessions are closed first. When one ran
 * in the same harness and worktree, the new session continues it: it records
 * it as its previous session, adopts its claims, and the returned `notice`
 * says so once (`resumed orphan X, adopted claims A, B`). Otherwise the
 * session starts fresh and orphans stay adoptable through `cleo resume`.
 *
 * @param projectRoot - Project root.
 * @param opts - Caller keys, probes and clock.
 * @returns The start, or `null` when no session was started.
 * @task T14996
 */
export async function startImplicitSession(
  projectRoot: string,
  opts: OrphanProbeOptions = {},
): Promise<ImplicitSessionStart | null> {
  if (process.env[IMPLICIT_SESSION_ENV] === '0') return null;
  const keys = opts.keys ?? resolveTerminalKeys();
  if (!keys.some((k) => k.kind !== 'ppid')) return null;
  const caller = harnessSignature(keys);
  const closed = await closeOrphans(projectRoot, { ...opts, callerSessionId: null }, caller);
  const match =
    caller.harness === null ? null : await continuableOrphan(projectRoot, caller, closed);
  const agentId = process.env['CLEO_AGENT_ID'] || null;
  const id = generateSessionId();
  const startedAt = new Date(opts.now ?? Date.now()).toISOString();
  await createSession(
    {
      id,
      name: agentId ? `implicit ${agentId}` : `implicit ${caller.harness ?? 'session'}`,
      status: 'active',
      scope: { type: 'global' },
      taskWork: { taskId: null, setAt: null },
      startedAt,
      notes: [IMPLICIT_SESSION_NOTE],
      ...(agentId ? { agent: agentId } : {}),
    },
    projectRoot,
  );
  await updateSession(
    id,
    {
      previousSessionId: match?.view.sessionId ?? null,
      ...(agentId ? { agentIdentifier: agentId, agentHandle: agentId } : {}),
    },
    projectRoot,
  );
  const bound = await soft(() => bindTerminalToSession(id, projectRoot, keys), []);
  if (bound.length === 0) {
    await updateSession(id, { status: 'ended', endedAt: startedAt }, projectRoot);
    return null;
  }
  const adopted = match
    ? (await adoptOrphanClaims(projectRoot, match.view.sessionId, { sessionId: id, agentId }))
        .adopted
    : [];
  const notice = match
    ? `resumed orphan ${match.view.sessionId}${adopted.length > 0 ? `, adopted claims ${adopted.join(', ')}` : ''}`
    : '';
  return {
    sessionId: id,
    continuedFrom: match?.view.sessionId ?? null,
    adopted,
    closed: closed.map((r) => r.view.sessionId),
    notice,
  };
}

/**
 * End the terminal's implicit session so an explicit `session start` can
 * replace it (T14996). Returns the tasks it held: ending releases them (the
 * claim-release trigger), and the caller hands them to the new session with
 * {@link reclaimTasks}.
 *
 * @param projectRoot - Project root.
 * @param sessionId - The implicit session to end.
 * @returns The ids of the tasks it held.
 * @task T14996
 */
export async function supersedeImplicitSession(
  projectRoot: string,
  sessionId: string,
): Promise<string[]> {
  const held = (await heldTasks(projectRoot, sessionId)).map((t) => t.id);
  await updateSession(
    sessionId,
    { status: 'ended', endedAt: new Date().toISOString() },
    projectRoot,
  );
  await unbindSessionTerminals(sessionId, projectRoot);
  return held;
}

/**
 * Claim `taskIds` for `claimant` (T14996); a task another session claimed or
 * finished in the meantime is skipped.
 *
 * @param projectRoot - Project root.
 * @param taskIds - Tasks to claim.
 * @param claimant - The claiming session and agent.
 * @returns The ids claimed.
 * @task T14996
 */
export async function reclaimTasks(
  projectRoot: string,
  taskIds: readonly string[],
  claimant: { sessionId: string; agentId: string | null },
): Promise<string[]> {
  if (taskIds.length === 0) return [];
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const accessor = await getTaskAccessor(projectRoot);
  const open = new Set(await adoptableTasks(projectRoot, taskIds));
  const claimed: string[] = [];
  for (const taskId of taskIds) {
    if (!open.has(taskId)) continue;
    const ok = await soft(async () => {
      await accessor.claimTask(taskId, { ...claimant, mode: 'acquire' });
      return true;
    }, false);
    if (ok) claimed.push(taskId);
  }
  return claimed;
}

/**
 * Reconcile before `cleo resume` reads the board (T14996): close orphaned
 * sessions; when the caller is bound and an orphan ran in its harness and
 * worktree, adopt that orphan's claims; and release claims of agents offline
 * past the threshold whose harness and agent are not alive, so no claim is
 * left dangling.
 *
 * @param projectRoot - Project root.
 * @param opts - Caller keys, probes and clock.
 * @returns What was closed, continued and released.
 * @task T14996
 */
export async function reconcileOnResume(
  projectRoot: string,
  opts: OrphanProbeOptions = {},
): Promise<ResumeRecovery> {
  const bound = opts.callerSessionId
    ? null
    : await soft(() => resolveBoundSession(projectRoot), null);
  const callerSessionId = opts.callerSessionId ?? bound?.session.id ?? null;
  const caller = harnessSignature(opts.keys ?? resolveTerminalKeys());
  const closed = await closeOrphans(projectRoot, { ...opts, callerSessionId }, caller);
  let continued: ResumeRecovery['continued'] = null;
  if (callerSessionId && caller.harness !== null) {
    const match = await continuableOrphan(projectRoot, caller, closed);
    if (match) {
      const agentId = bound?.session.agentIdentifier ?? process.env['CLEO_AGENT_ID'] ?? null;
      const { adopted } = await adoptOrphanClaims(projectRoot, match.view.sessionId, {
        sessionId: callerSessionId,
        agentId,
      });
      continued = { sessionId: match.view.sessionId, adopted };
    }
  }
  const { listUnownedClaims, releaseUnownedClaims } = await import(
    '../task-work/unowned-claims.js'
  );
  const nowIso = opts.now === undefined ? undefined : new Date(opts.now).toISOString();
  const window = {
    ...(opts.offlineMinutes !== undefined ? { offlineMinutes: opts.offlineMinutes } : {}),
    ...(nowIso ? { now: nowIso } : {}),
  };
  const unowned = (await listUnownedClaims(projectRoot, window)).items;
  const holders = [...new Set(unowned.map((c) => c.sessionId))];
  const { sessionsHeldByAgents } = await import('./index.js');
  const [byBinding, byAgent] = await Promise.all([
    sessionsHeldByBindings(holders, projectRoot, opts.isHarnessLive),
    sessionsHeldByAgents(projectRoot, opts.now ?? Date.now(), opts.isAlive),
  ]);
  const taskIds = unowned
    .filter((c) => byBinding.get(c.sessionId) !== 'live-harness' && !byAgent.has(c.sessionId))
    .map((c) => c.taskId);
  const released =
    taskIds.length > 0
      ? (await releaseUnownedClaims(projectRoot, { ...window, taskIds })).released
      : [];
  return { closed: closed.map((r) => r.view), continued, released };
}
