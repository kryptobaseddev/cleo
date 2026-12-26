/**
 * Context-switch (pivot) primitive for the orchestrate domain.
 *
 * A `pivot` is a first-class, audited verb for switching the active task in a
 * session away from one task (the `from` task) to another (the `to` task).
 * It exists to replace silent reframes — situations where an agent quietly
 * abandons one line of work and starts another without recording why. Pivots
 * leave a forensic trail consisting of:
 *
 * 1. an audit JSONL line in `.cleo/audit/pivots.jsonl`
 * 2. a memory observation persisted via {@link memoryObserve}
 * 3. an optional dependency edge (`addDepends: [toTaskId]` on the from task)
 *    so the from task cannot complete until the to task resolves.
 *
 * Project-agnostic — pivots are a CLEO-level concept and do not depend on any
 * particular language, build system, or testing framework.
 *
 * @task T1596
 * @epic T-FOUNDATION-LOCKDOWN
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Session, TaskClaim, TaskWorkState } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { CleoError } from '../errors.js';
import { memoryObserve } from '../memory/engine-compat.js';
import { getProjectRoot } from '../paths.js';
import {
  readFocusState,
  readLiveFocus,
  requireFocusSessionId,
  resolveFocusSessionId,
  writeFocusState,
} from '../sessions/focus-state-store.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { resolveBoundSession } from '../store/session-store.js';
import {
  assertTaskStartable,
  type Claimant,
  claimModeFor,
  releaseOwnClaim,
  resolveClaimant,
  startTask,
  stopTask,
} from '../task-work/index.js';
import { logOperation } from '../tasks/add.js';
import { updateTask } from '../tasks/update.js';

/** Relative path to the pivot audit log inside a project root. */
export const PIVOT_AUDIT_FILE = '.cleo/audit/pivots.jsonl';

/**
 * Options accepted by {@link pivotTask}.
 */
export interface PivotOptions {
  /** Free-form, human-readable explanation of why the pivot is happening. REQUIRED. */
  reason: string;
  /**
   * When `true` (the default), `addDepends: [toTaskId]` is recorded on the
   * `from` task so it cannot be marked complete until the `to` task resolves.
   * Set to `false` for "advisory" pivots that leave the from task free to
   * complete independently.
   */
  blocksFrom?: boolean;
  /** Optional override for project root — defaults to {@link getProjectRoot}. */
  projectRoot?: string;
  /** Optional override for the data accessor (used by tests). */
  accessor?: DataAccessor;
  /** Take over another session's EXPIRED claim on the `to` task (audited). @task T12502 */
  takeOver?: boolean;
  /** Take over another session's LIVE claim on the `to` task (audited). @task T12502 */
  forceClaim?: boolean;
}

/**
 * Result returned by {@link pivotTask}.
 */
export interface PivotResult {
  /** Stable, opaque id for this pivot — used to correlate audit + memory entries. */
  pivotId: string;
  /** Serialized JSON line written to {@link PIVOT_AUDIT_FILE}. */
  auditEntry: string;
  /** ID of the task that was paused. */
  fromTaskId: string;
  /** ID of the task that became active. */
  toTaskId: string;
  /** Free-form pivot rationale (echoed back for caller convenience). */
  reason: string;
  /** ISO 8601 timestamp of the pivot. */
  timestamp: string;
  /** Active session id at the time of pivot, or null when no session was active. */
  sessionId: string | null;
  /** Agent identifier resolved from `CLEO_AGENT_ID` (or `'local'`). */
  agentId: string;
  /** Whether `addDepends: [toTaskId]` was applied to the from task. */
  blockedFrom: boolean;
  /** Memory observation entry id (if a memory write succeeded). */
  memoryObservationId: string | null;
}

/** Shape of a single line written to {@link PIVOT_AUDIT_FILE}. */
interface PivotAuditRow {
  pivotId: string;
  from: string;
  to: string;
  reason: string;
  timestamp: string;
  sessionId: string | null;
  agentId: string;
  blockedFrom: boolean;
}

/**
 * Generate a stable, sortable pivot id.
 * Format: `PIV-<unix-ms>-<6-char-random>`.
 */
function generatePivotId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `PIV-${ts}-${rand}`;
}

/**
 * Append a pivot audit row to `.cleo/audit/pivots.jsonl`.
 *
 * Failures are intentionally non-fatal — pivots must succeed even when the
 * audit log cannot be written (matches the convention in
 * `archive-reason-invariant.ts`). The serialized line is returned so the
 * caller can surface it through {@link PivotResult.auditEntry}.
 */
function appendPivotAudit(repoRoot: string, row: PivotAuditRow): string {
  const line = `${JSON.stringify(row)}\n`;
  try {
    const filePath = join(repoRoot, PIVOT_AUDIT_FILE);
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, line, { encoding: 'utf-8' });
  } catch {
    // best-effort — never block the pivot on audit write failure
  }
  return line.trimEnd();
}

/**
 * Heuristic: determine whether a task is currently "active" enough to pivot
 * away from.
 *
 * A task is considered active iff EITHER of the following holds:
 *
 * - it is the current focus (`focus_state.currentTask === fromTaskId`), OR
 * - its `pipelineStage` is `implementation`, `verification`, or `test` (i.e.
 *   inside the IVTR loop).
 *
 * This keeps the rule project-agnostic — no harness-specific signal is
 * required.
 */
async function isTaskActive(
  acc: DataAccessor,
  fromTaskId: string,
  root: string,
): Promise<{ active: boolean; reason: string }> {
  // T11345/T12501 — the CALLER's focus key (THE focus-key rule). T12698: the
  // LIVE focus — a stale pointer at a finished task is never "active".
  const focus = await readLiveFocus(acc, await resolveFocusSessionId(root));
  if (focus.currentTask === fromTaskId) {
    return { active: true, reason: 'currentFocus' };
  }
  const task = await acc.loadSingleTask(fromTaskId);
  const stage = task?.pipelineStage ?? null;
  if (stage === 'implementation' || stage === 'verification' || stage === 'test') {
    return { active: true, reason: `pipelineStage:${stage}` };
  }
  return {
    active: false,
    reason: `from task '${fromTaskId}' is not the current focus and its pipelineStage is '${stage ?? 'null'}' (must be implementation|verification|test, or be the focus task)`,
  };
}

/** The state {@link rollbackPivot} restores when a pivot fails after claiming `to`. */
interface PivotSnapshot {
  /** The caller's focus state before the pivot. */
  focus: TaskWorkState | null;
  /** The lease on `from` before the pivot. */
  fromClaim: TaskClaim | null;
  /** The lease on `to` before the pivot (e.g. a holder a force-claim evicted). */
  toClaim: TaskClaim | null;
}

/**
 * Undo a pivot that failed after it claimed `to` (T12502): hand `to` back to
 * the holder it had (a force-claim evicts one) or release it, and restore the
 * caller's focus and its lease on `from`. Best-effort — the pivot's own error
 * is what the caller sees.
 */
async function rollbackPivot(
  acc: DataAccessor,
  fromTaskId: string,
  toTaskId: string,
  claimant: Claimant,
  focusSessionId: string,
  snapshot: PivotSnapshot,
): Promise<void> {
  const own = claimant.sessionId;
  try {
    if (own && snapshot.toClaim?.sessionId !== own) {
      await releaseOwnClaim(acc, toTaskId, own);
      const evicted = snapshot.toClaim;
      if (evicted) {
        await acc.claimTask(toTaskId, {
          sessionId: evicted.sessionId,
          agentId: evicted.agentId,
          mode: 'acquire',
        });
      }
    }
  } catch {
    // best-effort — never mask the pivot's own error
  }
  try {
    if (snapshot.focus) await writeFocusState(acc, focusSessionId, snapshot.focus);
    const fromClaim = snapshot.fromClaim;
    if (own && fromClaim?.sessionId === own) {
      const current = await acc.loadSingleTask(fromTaskId);
      if (!current?.claim) {
        await acc.claimTask(fromTaskId, { ...claimant, mode: 'acquire' });
      }
    }
  } catch {
    // best-effort — never mask the pivot's own error
  }
}

/**
 * Pivot from one task to another, recording a forensic trail.
 *
 * @param fromTaskId - The currently-active task ID being paused.
 * @param toTaskId   - The task ID becoming active in the current session.
 * @param opts       - Options bag (see {@link PivotOptions}).
 * @returns A {@link PivotResult} with the pivot id, audit line, and metadata.
 *
 * @throws {@link CleoError} when validation fails. Mapping:
 *  - missing/empty `reason` → `ExitCode.VALIDATION_ERROR` (E_VALIDATION)
 *  - missing/empty task ids → `ExitCode.INVALID_INPUT` (E_INVALID_INPUT)
 *  - either task does not exist → `ExitCode.NOT_FOUND` (E_NOT_FOUND)
 *  - from task is not active   → `ExitCode.ACTIVE_TASK_REQUIRED` (E_NOT_ACTIVE)
 *
 * @example
 * ```ts
 * await pivotTask('T1596', 'T1597', {
 *   reason: 'audit -> layering -> engine sidetrack discovered',
 * });
 * ```
 */
export async function pivotTask(
  fromTaskId: string,
  toTaskId: string,
  opts: PivotOptions,
): Promise<PivotResult> {
  // ---------------------------------------------------------------------------
  // Validate inputs (cheap checks first)
  // ---------------------------------------------------------------------------
  if (!fromTaskId || typeof fromTaskId !== 'string') {
    throw new CleoError(ExitCode.INVALID_INPUT, 'fromTaskId is required');
  }
  if (!toTaskId || typeof toTaskId !== 'string') {
    throw new CleoError(ExitCode.INVALID_INPUT, 'toTaskId is required');
  }
  if (fromTaskId === toTaskId) {
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      `fromTaskId and toTaskId must differ (both are '${fromTaskId}')`,
    );
  }
  const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
  if (reason.length === 0) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      'pivot requires a non-empty --reason; silent context switches are not allowed',
      {
        fix: 'Re-run with --reason "<why are you pivoting>"',
      },
    );
  }

  const root = getProjectRoot(opts.projectRoot);
  const acc = opts.accessor ?? (await getTaskAccessor(root));

  // ---------------------------------------------------------------------------
  // Validate both tasks exist (cleo exists semantics)
  // ---------------------------------------------------------------------------
  const fromTask = await acc.loadSingleTask(fromTaskId);
  if (!fromTask) {
    throw new CleoError(ExitCode.NOT_FOUND, `from task not found: ${fromTaskId}`, {
      fix: `Use 'cleo find "${fromTaskId}"' to verify the ID`,
    });
  }
  const toTask = await acc.loadSingleTask(toTaskId);
  if (!toTask) {
    throw new CleoError(ExitCode.NOT_FOUND, `to task not found: ${toTaskId}`, {
      fix: `Use 'cleo find "${toTaskId}"' to verify the ID`,
    });
  }
  // T12698: a finished task cannot be paused, and a pivot from it would add a
  // dependency on work that is already over.
  if ((TERMINAL_TASK_STATUSES as ReadonlySet<string>).has(fromTask.status)) {
    throw new CleoError(
      ExitCode.ACTIVE_TASK_REQUIRED,
      `pivot rejected: from task '${fromTaskId}' is ${fromTask.status}; a finished task cannot be pivoted away from`,
      { fix: `cleo start ${toTaskId}  # start the new task directly` },
    );
  }

  // ---------------------------------------------------------------------------
  // Validate from task is active
  // ---------------------------------------------------------------------------
  const activeCheck = await isTaskActive(acc, fromTaskId, root);
  if (!activeCheck.active) {
    throw new CleoError(ExitCode.ACTIVE_TASK_REQUIRED, `pivot rejected: ${activeCheck.reason}`, {
      fix: `Run 'cleo start ${fromTaskId}' before pivoting away from it, or pick a different fromTaskId`,
    });
  }

  // ---------------------------------------------------------------------------
  // Pause from + activate to (focus_state mutation)
  // ---------------------------------------------------------------------------
  // Stop only if from is the current focus. If from is "active by stage"
  // we leave focus_state alone (there is no focus to clear) before starting to.
  // T12502 — run `to`'s readiness check BEFORE any side effect, then claim
  // `to` BEFORE touching `from`: the claim (E_TASK_CLAIMED) and the
  // dependency check (DEPENDENCY_ERROR) are the refusable steps of the start,
  // so a refusal leaves the caller's focus and its lease on `from` exactly
  // as they were instead of half-applying the pivot.
  await assertTaskStartable(acc, toTaskId);
  const claimFlags = { takeOver: opts.takeOver, forceClaim: opts.forceClaim };
  const claimant = await resolveClaimant(root);
  // T12501 AC2: refuse an unbound pivot BEFORE the claim — its stop/start
  // would otherwise write the shared legacy focus key.
  const focusSessionId = await requireFocusSessionId(`pivot to ${toTaskId}`, root);
  const snapshot: PivotSnapshot = {
    focus: await readFocusState(acc, focusSessionId),
    fromClaim: fromTask.claim ?? null,
    toClaim: toTask.claim ?? null,
  };
  // A refused claim changed nothing. Rolling it back would renew the other holder's lease.
  await acc.claimTask(toTaskId, { ...claimant, mode: claimModeFor(claimFlags) });
  try {
    // T11345 — the CALLER's per-session focus (env-first), live (T12698).
    if ((await readLiveFocus(acc, focusSessionId)).currentTask === fromTaskId) {
      await stopTask(root, acc);
    }
    // The caller now holds `to`, so this start renews its own lease.
    await startTask(toTaskId, root, acc);
  } catch (err) {
    // Anything that still fails after the claim (a race, a write error) must
    // not strand `to` leased with no focus — the heartbeat would keep that
    // lease alive — or leave `from` stopped.
    await rollbackPivot(acc, fromTaskId, toTaskId, claimant, focusSessionId, snapshot);
    throw err;
  }

  // ---------------------------------------------------------------------------
  // Optionally add the dependency edge so from cannot complete before to
  // ---------------------------------------------------------------------------
  const blockedFrom = opts.blocksFrom !== false; // default: true
  if (blockedFrom) {
    try {
      await updateTask({ taskId: fromTaskId, addDepends: [toTaskId] }, root, acc);
    } catch (err) {
      // If updateTask rejects (e.g. session enforcement), the pivot still
      // succeeds — the dependency is best-effort. Log a structured note via
      // the operations log so the omission is recoverable.
      await logOperation(
        'pivot_dep_skipped',
        fromTaskId,
        {
          toTaskId,
          reason: err instanceof Error ? err.message : String(err),
        },
        acc,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Resolve session + agent identity for the audit row. T11640 — identity
  // resolution (connection-handle → CLEO_SESSION_ID → most-recent-active) so the
  // pivot is attributed to the agent that issued it, not the last DB writer.
  //
  // The session id is a purely INFORMATIONAL audit field (it only annotates the
  // forensic trail). resolveCurrentSession() does extra DB round-trips (getDb +
  // getSession(connId) + getSession(envId) + getActiveSession) that, under the
  // shared DB-singleton / background-ops contamination this codebase fights
  // (T10490), can intermittently surface a WriterLeaseRequiredError via the
  // brain hooks path. That MUST NOT abort an otherwise-successful pivot, so —
  // exactly like the memory-observation lookup below — this best-effort identity
  // resolution degrades to `null` on failure rather than propagating.
  // ---------------------------------------------------------------------------
  // T12500: attribution uses the caller's BOUND session only — an unbound
  // caller's pivot is recorded without a session rather than under another
  // agent's newest one.
  let session: Session | null = null;
  try {
    session = (await resolveBoundSession(root))?.session ?? null;
  } catch {
    // best-effort identity lookup — never block the pivot on a session-resolve
    // failure; the audit row's sessionId is informational only.
  }
  const sessionId = session?.id ?? null;
  const agentId = process.env['CLEO_AGENT_ID'] ?? 'local';
  const timestamp = new Date().toISOString();
  const pivotId = generatePivotId();

  // ---------------------------------------------------------------------------
  // Append audit log line
  // ---------------------------------------------------------------------------
  const row: PivotAuditRow = {
    pivotId,
    from: fromTaskId,
    to: toTaskId,
    reason,
    timestamp,
    sessionId,
    agentId,
    blockedFrom,
  };
  const auditEntry = appendPivotAudit(root, row);

  // ---------------------------------------------------------------------------
  // Record memory observation (best-effort; never blocks the pivot result)
  // ---------------------------------------------------------------------------
  let memoryObservationId: string | null = null;
  try {
    const memResult = await memoryObserve(
      {
        // BRAIN_OBSERVATION_TYPES does not include 'pivot'; use 'decision'
        // and lead the title with [PIVOT] so retrieval still surfaces it.
        type: 'decision',
        title: `[PIVOT] ${fromTaskId} → ${toTaskId}`,
        text: `Pivoted from ${fromTaskId} to ${toTaskId}: ${reason}`,
        sourceSessionId: sessionId ?? undefined,
        agent: agentId,
      },
      root,
    );
    if (memResult.success) {
      const data = memResult.data as { id?: string; entryId?: string } | undefined;
      memoryObservationId = data?.id ?? data?.entryId ?? null;
    }
  } catch {
    // best-effort; memory failures must not surface to the pivot caller
  }

  // ---------------------------------------------------------------------------
  // Operation log (mirrors task_start / task_stop conventions)
  // ---------------------------------------------------------------------------
  await logOperation(
    'task_pivot',
    fromTaskId,
    {
      pivotId,
      toTaskId,
      reason,
      sessionId,
      agentId,
      blockedFrom,
      memoryObservationId,
    },
    acc,
  );

  return {
    pivotId,
    auditEntry,
    fromTaskId,
    toTaskId,
    reason,
    timestamp,
    sessionId,
    agentId,
    blockedFrom,
    memoryObservationId,
  };
}
