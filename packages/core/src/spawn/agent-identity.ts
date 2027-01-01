/**
 * Per-agent spawn identity allocation (T11343 · Epic T11284 · SG-COGNITIVE-SUBSTRATE).
 *
 * FOUNDATION primitive that dissolves BOTH multi-agent session-bleed AND
 * memory scope-leakage. Before this module, every spawn threaded the
 * orchestrator's `getActiveSession()` id into the subagent prompt + isolation
 * shell, so every short-lived `cleo` call inside a worktree collapsed onto
 * "whoever touched the DB last". This module gives each spawned agent its OWN
 * session bound to a deterministic `agentHandle`, so `resolveSessionIdFromEnv()`
 * (the env-first resolver) returns the agent's own identity.
 *
 * The handle is derived deterministically from the task id so re-spawning the
 * same task (e.g. `--resume`) reuses the existing per-agent session rather than
 * leaking a fresh session row on every spawn.
 *
 * @task T11343
 * @epic T11284
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Session, TaskClaim } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { getErrorDefinition } from '../error-catalog.js';
import { CleoError } from '../errors.js';
import { generateSessionId } from '../sessions/session-id.js';
import { type DataAccessor, getTaskAccessor } from '../store/data-accessor.js';
import { withLock } from '../store/lock.js';
import { endSession } from '../store/session-store.js';
import { isClaimExpired, taskClaimedError, taskClaimLeaseMs } from '../store/task-claim.js';
import {
  claimSpawnedTask,
  releaseOwnClaim,
  releaseSpawnClaim,
  type SpawnClaimReceipt,
} from '../task-work/claims.js';

/**
 * Resolved per-agent spawn identity returned by {@link allocateSpawnSession}.
 *
 * @task T11343
 */
export interface SpawnAgentIdentity {
  /** The per-agent CLEO session id to inject as `CLEO_SESSION_ID`. */
  sessionId: string;
  /** The per-agent identity handle to inject as `CLEO_AGENT_ID`. */
  agentId: string;
  /** The deterministic agent handle bound to the session row. */
  agentHandle: string;
  /**
   * `true` when an existing same-handle active session was reused, `false`
   * when a fresh per-agent session row was created.
   */
  reused: boolean;
}

/**
 * Derive a deterministic agent handle for a spawned task.
 *
 * The handle is stable across re-spawns of the same task so the per-agent
 * session is reused rather than re-created. Lower-cased to match the
 * `cleo-agent-<task>` peer-id convention used elsewhere in the spawn pipeline.
 *
 * @param taskId - The task being spawned (e.g. `"T1234"`).
 * @returns Deterministic handle (e.g. `"agent-t1234"`).
 * @task T11343
 */
export function deriveAgentHandle(taskId: string): string {
  return `agent-${taskId.toLowerCase()}`;
}

/**
 * Allocate (or reuse) a per-agent session for a spawned task.
 *
 * Resolution order:
 * 1. If an active session already carries the derived `agentHandle`, reuse it
 *    (idempotent across `--resume` / re-spawn). `reused: true`.
 * 2. Otherwise create a fresh `active` session row bound to the handle and
 *    return its id. `reused: false`.
 *
 * The orchestrator's own session is NEVER returned — that is the bleed the
 * Epic exists to eliminate. The returned `sessionId` is what the spawn pipeline
 * injects as `CLEO_SESSION_ID` into the isolation shell.
 *
 * Throws when the session row cannot be read or written. Spawn callers go
 * through {@link requireSpawnSession}, which turns that into a refusal: a
 * spawned agent never inherits the orchestrator's session (T12500).
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId      - The task being spawned.
 * @param opts.scope  - Session scope string (defaults to `"global"`).
 * @returns The allocated/reused per-agent identity.
 * @task T11343
 */
export async function allocateSpawnSession(
  projectRoot: string,
  taskId: string,
  opts: { scope?: string } = {},
): Promise<SpawnAgentIdentity> {
  const agentHandle = deriveAgentHandle(taskId);
  const accessor = await getTaskAccessor(projectRoot);

  // T12506 — steps (1)+(2) are check-then-insert. Two concurrent spawns of one
  // task both missed in (1) and both inserted, yielding two "own" sessions for
  // one agent handle. Serialise them with a cross-process file lock keyed by
  // the handle so exactly one inserts and every other allocator reuses it.
  const cleoDir = join(projectRoot, '.cleo');
  mkdirSync(cleoDir, { recursive: true });
  return withLock(
    join(cleoDir, `spawn-session.${agentHandle}`),
    async () => {
      // (1) Reuse an existing active session for this exact handle.
      const sessions = await accessor.loadSessions();
      const existing = electSpawnSession(
        sessions.filter((s: Session) => s.status === 'active' && s.agentHandle === agentHandle),
      );
      if (existing) {
        return { sessionId: existing.id, agentId: agentHandle, agentHandle, reused: true };
      }

      // (2) Create a fresh per-agent session row bound to the handle.
      const now = new Date().toISOString();
      const sessionId = generateSessionId();
      const session: Session = {
        id: sessionId,
        name: `spawn-${agentHandle}`,
        status: 'active',
        scope: { type: opts.scope === 'global' || !opts.scope ? 'global' : opts.scope },
        taskWork: { taskId, setAt: now },
        startedAt: now,
        lastActivity: now,
        agentHandle,
        agentIdentifier: agentHandle,
        scopeKind: 'global',
        scopeId: null,
        resumeCount: 0,
      };
      await accessor.upsertSingleSession(session);
      return { sessionId, agentId: agentHandle, agentHandle, reused: false };
    },
    { retries: 30 },
  );
}

/**
 * Deterministically pick the canonical per-agent session among concurrent
 * candidates: earliest `startedAt`, ties broken by the smallest id, so
 * duplicate rows left by allocations made before T12506 resolve to one
 * session deterministically.
 *
 * @param candidates - Active sessions bound to one agent handle.
 * @returns The elected session, or `undefined` when there are none.
 * @task T12506
 */
export function electSpawnSession(candidates: readonly Session[]): Session | undefined {
  return [...candidates].sort((a, b) =>
    a.startedAt === b.startedAt ? a.id.localeCompare(b.id) : a.startedAt.localeCompare(b.startedAt),
  )[0];
}

/** Outcome of {@link requireSpawnSession}: an explicit per-agent session, or a refusal. */
export type SpawnSessionResolution =
  | {
      readonly ok: true;
      readonly identity: SpawnAgentIdentity;
      /**
       * The task claim this spawn took (T12502). Pass the resolution to
       * {@link abandonSpawnSession} when the spawn fails after this point.
       */
      readonly claim: SpawnClaimReceipt;
    }
  | {
      readonly ok: false;
      /**
       * The REAL failure's LAFS code (T12500 review): a `CleoError` keeps its
       * catalog code (e.g. `E_CLEO_LOCK_TIMEOUT`); anything else — a SQLite or
       * I/O failure — is `E_INTERNAL`. Never relabelled `E_SESSION_UNBOUND`.
       */
      readonly code: string;
      /** Numeric exit code matching {@link code}. */
      readonly exitCode: number;
      readonly message: string;
      readonly fix: string;
      /** Why allocation (or the task claim) failed. */
      readonly cause: string;
      /**
       * Structured refusal details — for `E_TASK_CLAIMED`, the
       * `TaskClaimedDetails` naming the holder and lease expiry (T12502).
       */
      readonly details?: Record<string, unknown>;
    };

/**
 * Allocate the spawned agent's OWN session, or refuse the spawn (T12500 · epic T12497).
 *
 * Before T12500 both spawn paths caught an allocation failure and fell back to
 * `getActiveSession()` — the newest active row, i.e. usually the ORCHESTRATOR's
 * session — and injected it as the child's `CLEO_SESSION_ID`. The child then
 * ended, attributed to and focused the orchestrator's session. There is no
 * safe session to guess, so a failed allocation now fails the spawn, carrying
 * the underlying store error rather than falling back.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId - The task being spawned.
 * T12502: the spawned session then takes the task's claim lease
 * ({@link claimSpawnedTask}). Another session's claim refuses the spawn with
 * `E_TASK_CLAIMED` naming the holder, and a session created for this refused
 * spawn is ended again so it does not leak.
 *
 * @param allocate - Allocation strategy (defaults to {@link allocateSpawnSession}; tests inject failures).
 * @returns The explicit per-agent identity, or a typed refusal.
 * @task T12500
 * @task T12502
 */
export async function requireSpawnSession(
  projectRoot: string,
  taskId: string,
  allocate: (root: string, id: string) => Promise<SpawnAgentIdentity> = allocateSpawnSession,
): Promise<SpawnSessionResolution> {
  let identity: SpawnAgentIdentity;
  try {
    identity = await allocate(projectRoot, taskId);
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    const cleoDef = err instanceof CleoError ? getErrorDefinition(err.code) : undefined;
    return {
      ok: false,
      code: cleoDef?.lafsCode ?? 'E_INTERNAL',
      exitCode: err instanceof CleoError ? err.code : ExitCode.GENERAL_ERROR,
      message:
        `Could not allocate a session for spawned task ${taskId}: ${cause}. ` +
        "Refusing to hand it the orchestrator's session.",
      fix:
        "Check the task store with 'cleo doctor', then retry the spawn. A spawned agent " +
        "always runs under its own session (CLEO_SESSION_ID), never the orchestrator's.",
      cause,
    };
  }
  if (identity.reused) {
    const verdict = await assessReusedSession(projectRoot, taskId, identity);
    if (verdict.kind === 'refuse') return verdict.refusal;
    // An unused session keeps its spawn lease untouched: renewing it here would
    // read as worker activity to the next re-spawn.
    if (verdict.kind === 'unused') {
      return { ok: true, identity, claim: { claim: verdict.lease, previous: verdict.lease } };
    }
  }
  let claim: SpawnClaimReceipt;
  try {
    claim = await claimSpawnedTask(projectRoot, taskId, {
      sessionId: identity.sessionId,
      agentId: identity.agentId,
    });
  } catch (err) {
    if (!identity.reused) {
      await endSession(identity.sessionId, 'spawn refused: task claimed', projectRoot).catch(
        () => undefined,
      );
    }
    const cause = err instanceof Error ? err.message : String(err);
    const cleo = err instanceof CleoError ? err : undefined;
    return {
      ok: false,
      code: (cleo && getErrorDefinition(cleo.code)?.lafsCode) ?? 'E_INTERNAL',
      exitCode: cleo?.code ?? ExitCode.GENERAL_ERROR,
      message: `Refusing to spawn ${taskId}: ${cause}`,
      fix: cleo?.fix ?? "Check the task store with 'cleo doctor', then retry the spawn.",
      cause,
      ...(cleo?.details ? { details: cleo.details } : {}),
    };
  }
  await recordSpawnGrant(projectRoot, taskId, identity, claim);
  return { ok: true, identity, claim };
}

/** Audit action recording the lease a spawn granted (T13514). */
export const SPAWN_CLAIM_GRANT_ACTION = 'spawn_claim_grant';

/**
 * Record the lease this spawn granted, so a later re-spawn compares the
 * current lease against what was actually granted rather than against the
 * lease length configured now (T13514). Only a fresh grant is recorded (a
 * renewal keeps its `claimedAt`). Best-effort: a failed audit write leaves the
 * re-spawn check on its fallback.
 */
async function recordSpawnGrant(
  projectRoot: string,
  taskId: string,
  identity: SpawnAgentIdentity,
  receipt: SpawnClaimReceipt,
): Promise<void> {
  const lease = receipt.claim;
  if (!lease || lease.sessionId !== identity.sessionId) return;
  if (
    receipt.previous?.sessionId === lease.sessionId &&
    receipt.previous.claimedAt === lease.claimedAt
  )
    return;
  try {
    const acc = await getTaskAccessor(projectRoot);
    await acc.appendLog({
      action: SPAWN_CLAIM_GRANT_ACTION,
      domain: 'session',
      taskId,
      actor: identity.agentId,
      sessionId: identity.sessionId,
      details: { claimedAt: lease.claimedAt, leaseExpiresAt: lease.leaseExpiresAt },
    });
  } catch {
    // the re-spawn check falls back to the configured lease length
  }
}

/**
 * The expiry the spawn that took `held` granted: the recorded
 * {@link SPAWN_CLAIM_GRANT_ACTION} for this session and `claimedAt`, or, for a
 * lease granted before grants were recorded, `claimedAt` plus the configured
 * lease length.
 *
 * @task T13514
 */
async function grantedExpiryMs(
  acc: DataAccessor,
  taskId: string,
  held: TaskClaim,
): Promise<number> {
  // Newest first (queryAuditLog orders by timestamp DESC), so the current grant is in the page.
  const rows = await acc.queryAuditLog({
    taskIds: [taskId],
    actions: [SPAWN_CLAIM_GRANT_ACTION],
    limit: 20,
  });
  for (const row of rows) {
    if (row.sessionId !== held.sessionId || !row.detailsJson) continue;
    let details: unknown;
    try {
      details = JSON.parse(row.detailsJson);
    } catch {
      continue; // a malformed audit row never fails the spawn
    }
    if (
      typeof details === 'object' &&
      details !== null &&
      'claimedAt' in details &&
      'leaseExpiresAt' in details &&
      details.claimedAt === held.claimedAt &&
      typeof details.leaseExpiresAt === 'string'
    ) {
      return Date.parse(details.leaseExpiresAt);
    }
  }
  return Date.parse(held.claimedAt) + taskClaimLeaseMs();
}

/** What {@link assessReusedSession} found about a reused per-agent session. */
type ReusedSessionVerdict =
  | { readonly kind: 'claim' }
  | { readonly kind: 'unused'; readonly lease: TaskClaim }
  | { readonly kind: 'refuse'; readonly refusal: Extract<SpawnSessionResolution, { ok: false }> };

/**
 * Decide what a re-spawn may do with the task's per-agent session (T13491,
 * axiom T1544). A re-spawn reuses that session; a second agent bound to a
 * session a live worker is using would bleed into it.
 *
 * The worker signal is the lease itself: spawn grants `claimedAt + lease`,
 * and every mutation the holder makes renews it at once (no throttle, unlike
 * `lastActivity`). A live lease that runs past what its spawn granted means a
 * worker has done work under the session: refuse with `E_TASK_CLAIMED` naming
 * the holder and a hand-off. A live lease still at its spawn value means no
 * worker has used the session yet (the orchestrator asks for the prompt
 * again): reuse it without renewing, so the next re-spawn still reads it as
 * unused.
 *
 * The holder stops counting as live through the existing rules only: ending
 * its session releases the lease and worktree lock (T13425, SQL trigger), and
 * a lease its worker stopped renewing expires. An expired lease is released
 * (audited as `spawn_session_reclaim`) so the re-claim starts a fresh lease
 * with a new `claimedAt`.
 *
 * The grant is read from the audit row the spawn wrote (T13514); a lease
 * granted before grants were recorded falls back to the configured length.
 *
 * @param projectRoot - Project root.
 * @param taskId - The task being spawned.
 * @param identity - The reused per-agent session.
 * @returns Claim as usual, reuse the unused lease, or refuse.
 * @task T13491
 * @task T13498
 */
async function assessReusedSession(
  projectRoot: string,
  taskId: string,
  identity: SpawnAgentIdentity,
): Promise<ReusedSessionVerdict> {
  const acc = await getTaskAccessor(projectRoot);
  const held = (await acc.loadSingleTask(taskId))?.claim;
  if (!held || held.sessionId !== identity.sessionId) return { kind: 'claim' };
  const now = new Date().toISOString();
  if (isClaimExpired(held, now)) {
    await releaseOwnClaim(acc, taskId, identity.sessionId);
    await acc.appendLog({
      action: 'spawn_session_reclaim',
      domain: 'session',
      taskId,
      actor: identity.agentId,
      sessionId: identity.sessionId,
      timestamp: now,
      details: { reason: 'lease-expired', leaseExpiresAt: held.leaseExpiresAt },
      before: held,
    });
    return { kind: 'claim' };
  }
  // The grant is recorded at spawn (T13514), so changing the lease length later cannot
  // make a renewed lease look untouched; an untouched lease equals its grant exactly.
  const granted = await grantedExpiryMs(acc, taskId, held);
  if (Date.parse(held.leaseExpiresAt) <= granted) {
    return { kind: 'unused', lease: held };
  }
  const err = taskClaimedError(
    taskId,
    held,
    { sessionId: null, agentId: null },
    now,
    'orchestrate spawn',
  );
  const who = held.agentId
    ? `session ${held.sessionId} (agent ${held.agentId})`
    : `session ${held.sessionId}`;
  const message =
    `Refusing to spawn ${taskId}: a live worker is using ${who}, the session this spawn would hand the child; ` +
    `it renewed its lease after the spawn (lease now expires ${held.leaseExpiresAt}).`;
  return {
    kind: 'refuse',
    refusal: {
      ok: false,
      // @sync-invariant none:local-only refuses before any write; lease liveness is this device's spawn coordination
      code: 'E_TASK_CLAIMED',
      exitCode: ExitCode.TASK_CLAIMED,
      message,
      fix:
        `Hand off instead of spawning over it: coordinate with that worker, or once it has stopped end its session ` +
        `(cleo session end --session ${held.sessionId}), which releases its claim and worktree lock, then spawn again. ` +
        `A worker that stops renewing loses the lease at ${held.leaseExpiresAt}; the next spawn then reclaims the session (audited).`,
      cause: message,
      details: {
        ...(err.details ?? {}),
        handoff: {
          holderSessionId: held.sessionId,
          holderAgentId: held.agentId,
          claimedAt: held.claimedAt,
          leaseExpiresAt: held.leaseExpiresAt,
        },
      },
    },
  };
}

/**
 * Undo a {@link requireSpawnSession} whose spawn then failed (T12502): give
 * the task claim back to its previous holder (the orchestrator on a
 * hand-off) and end the per-agent session if this spawn created it, so a
 * failed spawn strands neither a lease nor an active session. A re-spawn's
 * reused session and its own earlier lease are kept. Best-effort.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId - The task whose spawn failed.
 * @param resolution - The successful resolution returned for this spawn.
 * @task T12502
 */
export async function abandonSpawnSession(
  projectRoot: string,
  taskId: string,
  resolution: Extract<SpawnSessionResolution, { ok: true }>,
): Promise<void> {
  const { identity, claim } = resolution;
  await releaseSpawnClaim(projectRoot, taskId, identity.sessionId, claim);
  if (!identity.reused) {
    await endSession(identity.sessionId, 'spawn failed before dispatch', projectRoot).catch(
      () => undefined,
    );
  }
}
