/**
 * Task work management operations (start/stop/current).
 * @task T4462
 * @task T4750
 * @epic T4454
 */

// Auto-register hook handlers
import '../hooks/handlers/index.js';

import type { KnowledgeCoverage, Task, TaskClaim, TaskWorkState } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { compactKnowledgeCoverage } from '../doctor/knowledge-summary.js';
import { CleoError } from '../errors.js';
import { assessKnowledgeCoverage } from '../nexus/knowledge.js';
import { resolveOrCwd } from '../paths.js';
import {
  readFocusState,
  releaseLegacyPointer,
  requireFocusSessionId,
  resolveFocusSessionId,
  writeFocusState,
} from '../sessions/focus-state-store.js';
import { trackBackgroundOp } from '../store/background-ops.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { logOperation } from '../tasks/add.js';
import {
  getReadinessDependencyBlockers,
  loadReadinessDependencyLookup,
} from '../tasks/dependency-check.js';
import { isValidPipelineStage } from '../tasks/pipeline-stage.js';
import {
  type ClaimOverrideFlags,
  claimModeFor,
  releaseOwnClaim,
  resolveClaimant,
} from './claims.js';
import { currentTask, type TaskCurrentResult } from './current.js';

export type {
  Claimant,
  ClaimOverrideFlags,
  SessionHeartbeatResult,
  SpawnClaimReceipt,
} from './claims.js';
export {
  claimModeFor,
  claimSpawnedTask,
  heartbeatProjectSession,
  releaseOwnClaim,
  releaseSpawnClaim,
  renewClaimsForSession,
  renewProjectSessionClaims,
  renewStaleSessionClaims,
  renewTaskClaim,
  resolveClaimant,
} from './claims.js';

// currentTask lives in `./current.js`, a leaf without this module's hook
// registrations: `cleo current` reads focus and nothing else (T13126).
export { currentTask, type TaskCurrentResult };

/**
 * RCASD planning stages — tasks in these stages auto-advance to 'implementation'
 * when work begins (cleo start TXXX).
 */
const PLANNING_STAGES = new Set([
  'research',
  'consensus',
  'architecture_decision',
  'specification',
  'decomposition',
]);

/** Result of starting work on a task. */
export interface TaskStartResult {
  /** Coverage at task start; unavailable evidence never implies no impact. */
  knowledgeCoverage?: KnowledgeCoverage;
  taskId: string;
  taskTitle: string;
  previousTask: string | null;
  /**
   * The claim lease this start holds on the task, or `null` when the caller
   * is not bound to a session (no lease is taken). @task T12502
   */
  claim: TaskClaim | null;
}

/**
 * Options for {@link startTask}: explicit, audited overrides of another
 * session's claim (T12502).
 */
export type StartTaskOptions = ClaimOverrideFlags;

/** Task work history entry. */
export interface TaskWorkHistoryEntry {
  taskId: string;
  timestamp: string;
}

/**
 * Refuse to start `taskId` while it has unresolved dependencies or its stored
 * status is `blocked` (T16852) — the
 * readiness check {@link startTask} runs before it takes any claim or writes
 * focus. Exported so a composite verb (`pivot`) can run it BEFORE its own
 * side effects instead of discovering the refusal half-way (T12502).
 *
 * @param acc - Task accessor.
 * @param taskId - The task about to be started.
 * @returns The validated task, with done/archived prerequisite evidence resolved canonically.
 * @throws CleoError for a missing task or unresolved blockers; required reads propagate.
 * @example
 * ```ts
 * await assertTaskStartable(acc, 'T2');
 * ```
 * @task T12502
 */
export async function assertTaskStartable(acc: DataAccessor, taskId: string): Promise<Task> {
  const task = await acc.loadSingleTask(taskId);
  if (!task) {
    throw new CleoError(ExitCode.NOT_FOUND, `Task not found: ${taskId}`, {
      fix: `Use 'cleo find "${taskId}"' to search`,
    });
  }
  const dependencyLookup = await loadReadinessDependencyLookup([task], acc);
  const unresolvedDeps = getReadinessDependencyBlockers(task.depends, dependencyLookup);
  if (unresolvedDeps.length > 0) {
    throw new CleoError(
      ExitCode.DEPENDENCY_ERROR,
      `Task ${taskId} is blocked by unresolved dependencies: ${unresolvedDeps.join(', ')}`,
      {
        fix: unresolvedDeps
          .map((id) => {
            const dependency = dependencyLookup.get(id);
            if (!dependency) {
              return `Missing dependency ${id}: locate it with cleo find "${id}" --include-archive; restore the record or correct the dependency after verifying its identity`;
            }
            if (dependency.status === 'cancelled') {
              return `Restore cancelled dependency ${id} with cleo restore task ${id} and finish its work, or review the dependency if cancellation is intentional`;
            }
            if (dependency.status === 'proposed') {
              return `Review proposed dependency ${id} before accepting and finishing its work`;
            }
            return `Finish dependency ${id} (${dependency.status}), then run cleo complete ${id}`;
          })
          .join('; '),
      },
    );
  }
  if (task.status === 'blocked') {
    const { ownerDecisionBlock } = await import('../tasks/owner-ask.js');
    const question = task.blockedBy?.startsWith(ownerDecisionBlock(''))
      ? task.blockedBy.slice(ownerDecisionBlock('').length)
      : null;
    // @sync-invariant none:input-shape a task that waits is refused before any claim or focus write
    throw new CleoError(
      ExitCode.DEPENDENCY_ERROR,
      `Task ${taskId} is blocked: ${task.blockedBy ?? 'no reason is recorded'}`,
      {
        fix: question
          ? `Wait for the owner: the answer frees the task. Read the question with cleo ask show ${question}`
          : `Once the reason no longer holds, run cleo update ${taskId} --status pending --clear-blocked-by`,
      },
    );
  }
  return task;
}

/**
 * Start working on a specific task.
 *
 * T12502: the start takes the caller session's claim lease on the task with a
 * compare-and-set inside the same write transaction as the focus write. When
 * another session holds the task the start is refused with `E_TASK_CLAIMED`
 * naming the holder and lease expiry; `takeOver` takes an expired lease or
 * one whose holder is proven gone, `forceClaim` a live one (both audited). The human `assignee` is not touched.
 * Starting a new task releases the lease this session held on its previous one.
 *
 * @param taskId - Task to start.
 * @param cwd - Project root.
 * @param accessor - Task accessor (tests inject one).
 * @param options - Claim overrides (`--take-over`, `--force-claim`).
 * @task T4462
 * @task T4750
 * @task T12502
 */
export async function startTask(
  taskId: string,
  cwd?: string,
  accessor?: DataAccessor,
  options: StartTaskOptions = {},
): Promise<TaskStartResult> {
  if (!taskId) {
    throw new CleoError(ExitCode.INVALID_INPUT, 'Task ID is required');
  }

  const acc = accessor ?? (await getTaskAccessor(cwd));

  // Validate canonical prerequisite evidence before claims, pipeline or focus writes.
  const task = await assertTaskStartable(acc, taskId);

  // Auto-advance pipelineStage: RCASD planning stages → implementation (T719)
  // Best-effort: if pipelineStage is in planning stages, advance to implementation.
  // This mirrors the lifecycle model: starting work means entering the IVTR phase.
  const currentStage = task.pipelineStage;
  const advanceStage =
    !!currentStage && isValidPipelineStage(currentStage) && PLANNING_STAGES.has(currentStage);

  // T12502 — the caller's claim identity: its BOUND session, never a guess.
  const claimant = await resolveClaimant(cwd);

  // T11345/T12501 — read/write the CALLER's focus key: its bound session's,
  // the same one `cleo current`, briefing and inject read. An unbound caller
  // is refused (E_SESSION_UNBOUND): the only key it could write is the legacy
  // global one, which every unbound terminal shares (T12501 AC2).
  const focusSessionId = await requireFocusSessionId(`start work on ${taskId}`, cwd);
  const focus = (await readFocusState(acc, focusSessionId)) ?? ({} as TaskWorkState);
  const previousTask = focus.currentTask ?? null;

  // Update focus
  focus.currentTask = taskId;
  focus.currentPhase = task.phase ?? null;

  // Add to session notes for work history tracking
  const noteEntry = {
    note: `Started work on ${taskId}: ${task.title}`,
    timestamp: new Date().toISOString(),
  };
  if (!focus.sessionNotes) {
    focus.sessionNotes = [];
  }
  focus.sessionNotes.push(noteEntry);

  const projectRoot = resolveOrCwd(cwd);
  const claim = await acc.transaction(async () => {
    // T12502: claim first — a refusal rolls back before anything is written.
    const held = await acc.claimTask(taskId, { ...claimant, mode: claimModeFor(options) });
    if (advanceStage) {
      await acc.updateTaskFields(taskId, { pipelineStage: 'implementation' });
    }
    if (previousTask && previousTask !== taskId) {
      await releaseOwnClaim(acc, previousTask, claimant.sessionId, claimant.agentId);
    }
    await writeFocusState(acc, focusSessionId, focus);
    await mirrorSessionTaskWork(focusSessionId, taskId, cwd);
    await logOperation(
      'task_start',
      taskId,
      { previousTask, title: task.title, claimedBy: held?.sessionId ?? null },
      acc,
    );
    trackBackgroundOp(async () => {
      const { hooks } = await import('../hooks/registry.js');
      await hooks.dispatch('PreToolUse', projectRoot, {
        timestamp: noteEntry.timestamp,
        taskId,
        taskTitle: task.title,
      });
    });
    return held;
  });

  return {
    // T14201: a bounded summary; `cleo doctor knowledge` has the full report.
    knowledgeCoverage: compactKnowledgeCoverage(await assessKnowledgeCoverage(resolveOrCwd(cwd))),
    taskId,
    taskTitle: task.title,
    previousTask,
    claim,
  };
}

/**
 * Record the focus change on the session row too (T14165), so `session show`,
 * `session status`, `memory observe` and handoffs read the task `cleo current`
 * reports. Runs inside the caller's transaction (same connection), through the
 * session store's task-work writers. A session that lives in another store has
 * no row here to update.
 *
 * @param sessionId - The bound session whose focus changed.
 * @param taskId - The task now in focus, or null when work stopped.
 * @param cwd - Project root.
 */
async function mirrorSessionTaskWork(
  sessionId: string,
  taskId: string | null,
  cwd?: string,
): Promise<void> {
  const sessions = await import('../store/session-store.js');
  if (!(await sessions.getSession(sessionId, cwd))) return;
  if (taskId) await sessions.startTask(sessionId, taskId, cwd);
  else await sessions.stopTask(sessionId, cwd);
}

/**
 * Stop working on the current task. T12502: releases the claim lease the
 * caller's session holds on it (a lease held by another session is left).
 * @task T4462
 * @task T4750
 * @task T12502
 */
export async function stopTask(
  cwd?: string,
  accessor?: DataAccessor,
): Promise<{ previousTask: string | null }> {
  const acc = accessor ?? (await getTaskAccessor(cwd));
  // T11345/T12501 — read/write the CALLER's focus key (THE focus-key rule);
  // an unbound caller is refused rather than writing the shared legacy key.
  const focusSessionId = await requireFocusSessionId('stop work', cwd);
  const focus = await readFocusState(acc, focusSessionId);

  const previousTask = focus?.currentTask ?? null;

  if (!focus) {
    return { previousTask: null };
  }

  // Get task info before clearing focus for hook dispatch
  const taskId = focus.currentTask;
  const task = taskId ? await acc.loadSingleTask(taskId) : undefined;

  focus.currentTask = null;
  focus.nextAction = null;

  const now = new Date().toISOString();
  const claimant = taskId ? await resolveClaimant(cwd) : null;

  const projectRoot = resolveOrCwd(cwd);
  await acc.transaction(async () => {
    if (taskId && claimant) await releaseOwnClaim(acc, taskId, claimant.sessionId);
    await writeFocusState(acc, focusSessionId, focus);
    await mirrorSessionTaskWork(focusSessionId, null, cwd);
    await logOperation('task_stop', previousTask ?? 'none', { previousTask }, acc);
    if (taskId && task) {
      trackBackgroundOp(async () => {
        const { hooks } = await import('../hooks/registry.js');
        await hooks.dispatch('PostToolUse', projectRoot, {
          timestamp: now,
          taskId,
          taskTitle: task.title,
          status: 'done',
        });
      });
    }
  });
  // T12501: a bound caller's stop also releases a pre-upgrade legacy pointer
  // to the same task, so unbound callers do not inherit a stopped focus.
  if (taskId) await releaseLegacyPointer(acc, taskId);

  return { previousTask };
}

/**
 * Get task work history from session notes.
 * @task T4462
 * @task T4750
 */
export async function getWorkHistory(
  cwd?: string,
  accessor?: DataAccessor,
): Promise<TaskWorkHistoryEntry[]> {
  const acc = accessor ?? (await getTaskAccessor(cwd));
  const focus = await readFocusState(acc, await resolveFocusSessionId(cwd));

  const notes = focus?.sessionNotes ?? [];
  const history: TaskWorkHistoryEntry[] = [];

  for (const note of notes) {
    // Match both old "Focus set to" and new "Started work on" patterns
    const match = note.note.match(/^(?:Focus set to|Started work on) (T\d+)/);
    if (match) {
      history.push({
        taskId: match[1]!,
        timestamp: note.timestamp,
      });
    }
  }

  return history.reverse(); // Most recent first
}

/**
 * Get task work history (canonical verb alias for dispatch layer).
 * @task T5323
 */
export const getTaskHistory = getWorkHistory;
