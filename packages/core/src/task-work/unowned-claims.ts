/**
 * Unowned-lane signal (T14926 · epic T14918).
 *
 * A claim names a session, not a living agent. When the agent behind that
 * session goes offline its claims strand their tasks: mail to it only queues,
 * and a new spawn is refused with `E_TASK_CLAIMED`. A claim is UNOWNED once
 * its holder has shown no sign of life (session activity, lease renewal, or
 * the session's end) for {@link unownedThresholdMs}. `cleo briefing` and
 * `cleo resume` list unowned claims; `cleo unclaim --unowned` releases them
 * all, audited, so `cleo orchestrate spawn` can hand each to a new agent.
 *
 * @task T14926
 * @epic T14918
 */

import type { SQLOutputValue } from 'node:sqlite';
import type {
  Session,
  Task,
  UnownedClaim,
  UnownedClaimRelease,
  UnownedClaimSkip,
  UnownedClaimsReport,
} from '@cleocode/contracts';
import {
  SESSION_STATUSES,
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
} from '@cleocode/contracts/status-registry.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { getNativeTasksDb } from '../store/sqlite.js';
import { claimClockNow, claimFromColumns, taskClaimLeaseMs } from '../store/task-claim.js';
import { resolveClaimant } from './claims.js';

/** Default silence, in minutes, after which a claim holder counts as offline. */
export const DEFAULT_UNOWNED_AFTER_MINUTES = 60;

/** Environment variable overriding {@link DEFAULT_UNOWNED_AFTER_MINUTES}. */
export const UNOWNED_AFTER_ENV = 'CLEO_UNOWNED_AFTER_MINUTES';

/** The one command that releases every unowned claim. */
export const REASSIGN_UNOWNED_COMMAND = 'cleo unclaim --unowned';

const MINUTE_MS = 60_000;

/**
 * The offline threshold in milliseconds: `minutes` when given, else
 * `CLEO_UNOWNED_AFTER_MINUTES`, else {@link DEFAULT_UNOWNED_AFTER_MINUTES}.
 * A value that is not a positive number falls back to the default.
 *
 * @param minutes - Explicit threshold in minutes (`--offline-minutes`).
 * @returns The threshold in milliseconds.
 * @example
 * ```ts
 * unownedThresholdMs(90); // 5_400_000
 * ```
 */
export function unownedThresholdMs(minutes?: number): number {
  const env = Number(process.env[UNOWNED_AFTER_ENV]);
  const chosen = minutes ?? (Number.isFinite(env) && env > 0 ? env : undefined);
  const valid = chosen !== undefined && Number.isFinite(chosen) && chosen > 0;
  return (valid ? chosen : DEFAULT_UNOWNED_AFTER_MINUTES) * MINUTE_MS;
}

/**
 * The holder's last sign of life: the latest of its session's activity, start
 * and end, and the instant its lease was last renewed (a renewal sets the
 * expiry one lease length ahead). A missing session falls back to the claim.
 *
 * @param claim - The task's claim.
 * @param session - The holder session, when its row exists.
 * @returns ISO-8601 UTC instant.
 */
function lastSeenOf(claim: NonNullable<Task['claim']>, session: Holder | undefined): string {
  const renewedMs = Date.parse(claim.leaseExpiresAt) - taskClaimLeaseMs();
  const candidates = [
    claim.claimedAt,
    Number.isFinite(renewedMs) ? new Date(renewedMs).toISOString() : '',
    session?.startedAt ?? '',
    session?.lastActivity ?? '',
    session?.endedAt ?? '',
  ];
  return candidates.reduce((latest, at) => (at > latest ? at : latest), '');
}

/** Options shared by {@link listUnownedClaims} and {@link releaseUnownedClaims}. */
export interface UnownedClaimOptions {
  /** Offline threshold in minutes (default {@link unownedThresholdMs}). */
  offlineMinutes?: number;
  /** Clock override (ISO-8601 UTC) for tests. */
  now?: string;
}

/** Only the activity and status fields used by the offline check. */
type Holder = Pick<Session, 'status' | 'startedAt' | 'endedAt' | 'lastActivity'>;
type ClaimedTask = Pick<Task, 'id' | 'title' | 'status' | 'claim'> & { holder?: Holder };

/**
 * The claimed open tasks, read with SQL on the claim columns so a board that
 * calls this never lists the task table (T14919 cold start); the accessor
 * query is the fallback when the native handle is not open.
 */
async function readClaimed(projectRoot: string, accessor: DataAccessor): Promise<ClaimedTask[]> {
  const terminal = [...TERMINAL_TASK_STATUSES];
  const db = getNativeTasksDb(projectRoot);
  if (!db) {
    const { tasks } = await accessor.queryTasks({ excludeStatus: terminal, summary: true });
    const claimed = tasks.filter((task) => task.claim);
    const sessions = new Map<string, Session | undefined>();
    for (const task of claimed) {
      const id = task.claim?.sessionId;
      if (id && !sessions.has(id)) sessions.set(id, (await accessor.loadSessions({ id }))[0]);
    }
    return claimed.map((task) => ({ ...task, holder: sessions.get(task.claim?.sessionId ?? '') }));
  }
  const text = (value: SQLOutputValue | undefined): string | null =>
    typeof value === 'string' ? value : null;
  return db
    .prepare(
      `SELECT t.id, t.title, t.status, t.claimed_by_session, t.claimed_by_agent, t.claimed_at, t.lease_expires_at, t.claim_epoch,
              s.status AS holder_status,s.started_at,s.ended_at,s.last_activity
       FROM tasks_tasks t LEFT JOIN tasks_sessions s ON s.id=t.claimed_by_session
       WHERE t.claimed_by_session IS NOT NULL AND t.status NOT IN (${terminal.map(() => '?').join(', ')})
       ORDER BY t.id`,
    )
    .all(...terminal)
    .map((row) => {
      const status = SESSION_STATUSES.find((candidate) => candidate === row.holder_status);
      return {
        holder: status
          ? {
              status,
              startedAt: text(row.started_at) ?? '',
              lastActivity: text(row.last_activity) ?? undefined,
              endedAt: text(row.ended_at) ?? undefined,
            }
          : undefined,
        id: text(row.id) ?? '',
        title: text(row.title) ?? '',
        status: TASK_STATUSES.find((status) => status === row.status) ?? 'pending',
        claim: claimFromColumns({
          claimedBySession: text(row.claimed_by_session),
          claimedByAgent: text(row.claimed_by_agent),
          claimedAt: text(row.claimed_at),
          leaseExpiresAt: text(row.lease_expires_at),
          claimEpoch: typeof row.claim_epoch === 'number' ? row.claim_epoch : 0,
        }),
      };
    });
}

/** Unowned claims among open tasks, longest offline first. */
async function readUnowned(
  projectRoot: string,
  accessor: DataAccessor,
  thresholdMs: number,
  now: string,
): Promise<UnownedClaim[]> {
  const claimed = await readClaimed(projectRoot, accessor);
  const nowMs = Date.parse(now);
  const items: UnownedClaim[] = [];
  for (const task of claimed) {
    const claim = task.claim as NonNullable<Task['claim']>;
    const session = task.holder;
    const lastSeenAt = lastSeenOf(claim, session);
    const silentMs = nowMs - Date.parse(lastSeenAt);
    if (!(silentMs >= thresholdMs)) continue;
    items.push({
      taskId: task.id,
      title: task.title,
      status: task.status,
      agentId: claim.agentId,
      sessionId: claim.sessionId,
      sessionStatus: session?.status ?? 'missing',
      lastSeenAt,
      offlineMinutes: Math.floor(silentMs / MINUTE_MS),
      leaseExpiresAt: claim.leaseExpiresAt,
      spawn: `cleo orchestrate spawn ${task.id}`,
    });
  }
  return items.sort((a, b) => b.offlineMinutes - a.offlineMinutes);
}

/**
 * List open tasks whose claim holder has been offline past the threshold
 * (T14926). Read-only.
 *
 * @param projectRoot - Project root.
 * @param options - Threshold and clock.
 * @returns The unowned claims and the command that releases them.
 * @example
 * ```ts
 * const { items, reassign } = await listUnownedClaims(root);
 * ```
 */
export async function listUnownedClaims(
  projectRoot: string,
  options: UnownedClaimOptions = {},
): Promise<UnownedClaimsReport> {
  const thresholdMs = unownedThresholdMs(options.offlineMinutes);
  const accessor = await getTaskAccessor(projectRoot);
  const items = await readUnowned(
    projectRoot,
    accessor,
    thresholdMs,
    options.now ?? claimClockNow(),
  );
  const minutes = thresholdMs / MINUTE_MS;
  const reassign =
    options.offlineMinutes === undefined
      ? REASSIGN_UNOWNED_COMMAND
      : `${REASSIGN_UNOWNED_COMMAND} --offline-minutes ${minutes}`;
  return { thresholdMinutes: minutes, items, reassign };
}

/**
 * Release unowned claims so each task can be spawned to a new agent (T14926):
 * every unowned claim, or only those of `taskIds`. Each release is audited as
 * `task_claim_force_release` under the caller's session. A named task that is
 * not unowned is skipped with the reason; a claim that changed hands between
 * the read and the release is left alone.
 *
 * @param projectRoot - Project root.
 * @param options - Threshold, clock, and optional task ids.
 * @returns What was released and skipped, with spawn commands.
 * @example
 * ```ts
 * const { released, spawnCommands } = await releaseUnownedClaims(root);
 * ```
 */
export async function releaseUnownedClaims(
  projectRoot: string,
  options: UnownedClaimOptions & {
    taskIds?: readonly string[];
    /** Reconciliation may only release the exact leases whose holders it checked. */
    confirmed?: ReadonlyMap<string, Pick<UnownedClaim, 'sessionId' | 'leaseExpiresAt'>>;
    deadline?: number;
  } = {},
): Promise<UnownedClaimRelease> {
  const thresholdMs = unownedThresholdMs(options.offlineMinutes);
  const accessor = await getTaskAccessor(projectRoot);
  const unowned = await readUnowned(
    projectRoot,
    accessor,
    thresholdMs,
    options.now ?? claimClockNow(),
  );
  const byId = new Map(unowned.map((item) => [item.taskId, item]));
  const skipped: UnownedClaimSkip[] = [];
  const wanted = options.taskIds?.length ? [...new Set(options.taskIds)] : [...byId.keys()];
  const claimant = await resolveClaimant(projectRoot);
  const released: UnownedClaim[] = [];
  for (const taskId of wanted) {
    const item = byId.get(taskId);
    if (!item) {
      const task = await accessor.loadSingleTask(taskId);
      const reason = !task
        ? 'task not found'
        : !task.claim
          ? 'task is not claimed'
          : 'claim holder is still online, or the task is finished';
      skipped.push({ taskId, reason });
      continue;
    }
    // The holder may have come back since the read (T14996): release only the
    // lease that was read; one renewed or replaced since stays, atomically.
    const confirmed = options.confirmed?.get(taskId);
    if (
      options.confirmed &&
      (confirmed?.sessionId !== item.sessionId || confirmed.leaseExpiresAt !== item.leaseExpiresAt)
    ) {
      skipped.push({ taskId, reason: 'claim changed since liveness was checked' });
      continue;
    }
    if (options.deadline !== undefined && Date.now() >= options.deadline) {
      skipped.push({ taskId, reason: 'recovery deadline exceeded' });
      continue;
    }
    const expect = { sessionId: item.sessionId, leaseExpiresAt: item.leaseExpiresAt };
    if (
      await accessor.unclaimTask(taskId, { sessionId: claimant.sessionId, force: true, expect })
    ) {
      released.push(item);
    } else {
      skipped.push({ taskId, reason: 'claim changed hands or was renewed since it was read' });
    }
  }
  return {
    thresholdMinutes: thresholdMs / MINUTE_MS,
    released,
    skipped,
    spawnCommands: released.map((item) => item.spawn),
  };
}
