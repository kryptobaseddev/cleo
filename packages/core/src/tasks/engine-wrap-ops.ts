/**
 * EngineResult wrappers for data/query task ops — deps, stats, export, lint, import.
 * Split from engine-wrap.ts to keep individual file sizes ≤780 LOC.
 * @task T10064
 * @epic T9834
 */

import type {
  TaskStatus,
  TasksClaimParams,
  TasksClaimResult,
  TasksClaimShowParams,
  TasksClaimShowResult,
  TasksContextParams,
  TasksContextResult,
  TasksUnclaimParams,
  TasksUnclaimResult,
} from '@cleocode/contracts';
import { TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { resolveBoundSession } from '../store/session-store.js';
import {
  claimAllows,
  claimClockNow,
  isLiveClaim,
  resolveClaimMode,
  sameClaimAgent,
} from '../store/task-claim.js';
import { resolveClaimAgent, resolveClaimant } from '../task-work/claims.js';
import type { DepGraphValidateResult, DepValidateScope } from './dep-graph-validator.js';
import { runValidation } from './dep-graph-validator.js';
import type { RankingChange } from './ranking-audit.js';
import type { ComplexityFactor } from './task-analyze.js';
import { coreTaskComplexityEstimate } from './task-analyze.js';
import { coreTaskContext } from './task-context.js';
import {
  coreTaskDepends,
  coreTaskDepsCycles,
  coreTaskDepsOverview,
  coreTaskSlice,
  coreTaskStats,
} from './task-data.js';
import {
  coreTaskBatchValidate,
  coreTaskExport,
  coreTaskHistory,
  coreTaskImport,
  coreTaskLint,
} from './task-import.js';
import { computeCriticalPath, renderMermaidTree, renderTextTree } from './tree-render.js';

/**
 * Convert a caught error to an EngineResult failure.
 *
 * T9940: extracts the real LAFS code from any thrown `CleoError`. Non-CleoError
 * exceptions fall through to `E_INTERNAL`, never the misleading
 * `E_NOT_INITIALIZED` blanket label that the pre-T9940 wrapper used.
 *
 * @task T9940
 * @epic T9862
 */
function nonCrudEngineError<T>(err: unknown, fallbackMsg: string): EngineResult<T> {
  return cleoErrorToEngineResult<T>(err, 'E_INTERNAL', fallbackMsg);
}

/**
 * Deterministic complexity scoring.
 * @task T1568
 * @epic T1566
 */
export async function taskComplexityEstimate(
  projectRoot: string,
  params: { taskId: string },
): Promise<
  EngineResult<{
    size: 'small' | 'medium' | 'large';
    score: number;
    factors: ComplexityFactor[];
    dependencyDepth: number;
    subtaskCount: number;
    fileCount: number;
  }>
> {
  try {
    const result = await coreTaskComplexityEstimate(projectRoot, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * List dependencies for a task in a given direction.
 * @task T1568
 * @epic T1566
 */
export async function taskDepends(
  projectRoot: string,
  taskId: string,
  direction: 'upstream' | 'downstream' | 'both' = 'both',
  tree?: boolean,
): Promise<EngineResult> {
  try {
    const result = await coreTaskDepends(
      projectRoot,
      taskId,
      direction,
      tree ? { tree } : undefined,
    );
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Return a localized WorkGraph slice around one task.
 * @task T10628
 */
export async function taskSlice(
  projectRoot: string,
  taskId: string,
  options: {
    radius?: number;
    depth?: number;
    budget?: number;
    direction?: 'upstream' | 'downstream' | 'around';
    includeRelates?: boolean;
  } = {},
): Promise<EngineResult> {
  try {
    const result = await coreTaskSlice(projectRoot, taskId, options);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Overview of all dependencies across the project.
 * @task T1568
 * @epic T1566
 */
export async function taskDepsOverview(projectRoot: string): Promise<
  EngineResult<{
    totalTasks: number;
    tasksWithDeps: number;
    blockedTasks: Array<{ id: string; title: string; status: string; unblockedBy: string[] }>;
    readyTasks: Array<{ id: string; title: string; status: string }>;
    validation: { valid: boolean; errorCount: number; warningCount: number };
  }>
> {
  try {
    const result = await coreTaskDepsOverview(projectRoot);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to load deps overview');
  }
}

/**
 * Detect circular dependencies across the project.
 * @task T1568
 * @epic T1566
 */
export async function taskDepsCycles(projectRoot: string): Promise<
  EngineResult<{
    hasCycles: boolean;
    cycles: Array<{ path: string[]; tasks: Array<{ id: string; title: string }> }>;
  }>
> {
  try {
    const result = await coreTaskDepsCycles(projectRoot);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to detect cycles');
  }
}

/**
 * Run dep-graph validation — orphan, circular, cross-epic gap, stale-dep detection.
 *
 * Fetches ALL tasks including archived so that deps pointing to archived tasks
 * are correctly treated as satisfied rather than missing (T9158 / T1954).
 * Without archived tasks in the pool, `validateDependencyRefs` incorrectly
 * flags them as E_MISSING_REF because `queryTasks({})` excludes archived by
 * default.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param epicId - Optional epic ID to scope validation to direct children only.
 * @param scope - Which tasks to include: all, open, or critical-priority only.
 * @returns EngineResult with validation issues and summary.
 * @task T1857
 * @epic T1855
 */
export async function taskDepsValidate(
  projectRoot: string,
  epicId?: string,
  scope: DepValidateScope = 'all',
): Promise<EngineResult<DepGraphValidateResult>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    // Fetch ALL tasks including archived — archived deps must resolve as satisfied,
    // not as missing refs (T9158). queryTasks({}) excludes archived by default, so
    // we explicitly request all known statuses.
    const { tasks: allTasks } = await accessor.queryTasks({
      status: [...TASK_STATUSES] as TaskStatus[],
    });
    const result = runValidation(allTasks, { epicId, scope });
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to run dep-graph validation');
  }
}

/**
 * Render a dep-graph tree for a given epic in text, Mermaid, or JSON format.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param epicId - Epic ID to visualise.
 * @param format - Output format: 'text' | 'mermaid' | 'json'.
 * @returns EngineResult with rendered output and structured node/edge data.
 * @task T1857
 * @epic T1855
 */
export async function taskDepsTree(
  projectRoot: string,
  epicId: string,
  format: 'text' | 'mermaid' | 'json' = 'text',
): Promise<EngineResult<import('@cleocode/contracts').TasksDepsTreeResult>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const { tasks } = await accessor.queryTasks({});

    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    const epic = taskMap.get(epicId);
    if (!epic) {
      return engineError('E_NOT_FOUND', `Epic not found: ${epicId}`);
    }

    // Gather direct children (non-recursive — epic's immediate children only)
    const children = tasks.filter((t) => t.parentId === epicId);
    const scopedIds = new Set([epicId, ...children.map((t) => t.id)]);
    const scopedTasks = tasks.filter((t) => scopedIds.has(t.id));

    // Build nodes
    const nodes = scopedTasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      depends: (t.depends ?? []).filter((d) => scopedIds.has(d)),
    }));

    // Build edges (dep → dependent, scoped to epic children)
    const edges: Array<{ from: string; to: string }> = [];
    for (const node of nodes) {
      for (const depId of node.depends) {
        if (scopedIds.has(depId)) {
          edges.push({ from: depId, to: node.id });
        }
      }
    }

    // Compute critical path (longest chain) via longest-path in DAG
    const criticalPath = computeCriticalPath(nodes, edges, epicId);

    let rendered: string | null = null;
    if (format === 'text') {
      rendered = renderTextTree(nodes, edges, criticalPath);
    } else if (format === 'mermaid') {
      rendered = renderMermaidTree(nodes, edges, criticalPath);
    }

    return engineSuccess({
      epicId,
      format,
      rendered,
      nodes,
      edges,
      criticalPath,
    });
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to render dep tree');
  }
}

/**
 * Compute task statistics, optionally scoped to an epic.
 * @task T1568
 * @epic T1566
 */
export async function taskStats(
  projectRoot: string,
  epicId?: string,
): Promise<
  EngineResult<{
    total: number;
    pending: number;
    active: number;
    blocked: number;
    done: number;
    cancelled: number;
    byPriority: Record<string, number>;
    byType: Record<string, number>;
  }>
> {
  try {
    const result = await coreTaskStats(projectRoot, epicId);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Export tasks as JSON or CSV.
 * @task T1568
 * @epic T1566
 */
export async function taskExport(
  projectRoot: string,
  params?: { format?: 'json' | 'csv'; status?: string; parent?: string },
): Promise<EngineResult<unknown>> {
  try {
    const result = await coreTaskExport(projectRoot, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Get task history from the log file.
 * @task T1568
 * @epic T1566
 */
export async function taskHistory(
  projectRoot: string,
  taskId: string,
  limit?: number,
): Promise<EngineResult<Array<Record<string, unknown>>>> {
  try {
    const result = await coreTaskHistory(projectRoot, taskId, limit);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to read task history');
  }
}

/**
 * Who changed a task's ranking inputs, which session, why, before/after
 * (T12693, D11161) — newest first.
 *
 * @param projectRoot - Project root.
 * @param taskId - Task.
 * @param limit - Maximum entries.
 * @returns The recorded ranking changes.
 * @task T12693
 */
export async function taskRankingHistory(
  projectRoot: string,
  taskId: string,
  limit?: number,
): Promise<EngineResult<RankingChange[]>> {
  try {
    const { listRankingHistory } = await import('./ranking-audit.js');
    return engineSuccess(await listRankingHistory(taskId, projectRoot, limit));
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to read ranking history');
  }
}

/**
 * Undo one recorded ranking change as a new audited change (T12693).
 *
 * @param projectRoot - Project root.
 * @param params - Audit entry id, reason, force.
 * @returns The task, fields and restored values.
 * @task T12693
 */
export async function taskRankingRevert(
  projectRoot: string,
  params: { entryId: string; reason?: string; force?: boolean },
): Promise<
  EngineResult<{ taskId: string; fields: string[]; revertedTo: Record<string, unknown> }>
> {
  try {
    const { revertRankingChange } = await import('./ranking-audit.js');
    const result = await revertRankingChange(
      params.entryId,
      {
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
        ...(params.force ? { force: true } : {}),
      },
      projectRoot,
    );
    return engineSuccess({ ...result, revertedTo: { ...result.revertedTo } });
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to revert ranking change');
  }
}

/**
 * Lint tasks for common issues.
 * @task T1568
 * @epic T1566
 */
export async function taskLint(
  projectRoot: string,
  taskId?: string,
): Promise<
  EngineResult<
    Array<{ taskId: string; severity: 'error' | 'warning'; rule: string; message: string }>
  >
> {
  try {
    const result = await coreTaskLint(projectRoot, taskId);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Validate multiple tasks at once.
 * @task T1568
 * @epic T1566
 */
export async function taskBatchValidate(
  projectRoot: string,
  taskIds: string[],
  checkMode: 'full' | 'quick' = 'full',
): Promise<
  EngineResult<{
    results: Record<
      string,
      Array<{ severity: 'error' | 'warning'; rule: string; message: string }>
    >;
    summary: {
      totalTasks: number;
      validTasks: number;
      invalidTasks: number;
      totalIssues: number;
      errors: number;
      warnings: number;
    };
  }>
> {
  try {
    const result = await coreTaskBatchValidate(projectRoot, taskIds, checkMode);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Import tasks from a JSON source string or export package.
 * @task T1568
 * @epic T1566
 */
export async function taskImport(
  projectRoot: string,
  source: string,
  overwrite?: boolean,
): Promise<
  EngineResult<{
    imported: number;
    skipped: number;
    errors: string[];
    remapTable?: Record<string, string>;
  }>
> {
  try {
    const result = await coreTaskImport(projectRoot, source, overwrite);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to import tasks');
  }
}

/**
 * Take, renew or override the caller session's leased claim on a task
 * (T12502). The claim is recorded under the caller's BOUND session; an
 * unbound caller is refused (a lease needs a holder). The human `assignee`
 * is never written.
 *
 * @param projectRoot - Project root.
 * @param params - Task, optional agent id, and `renew` / `takeOver` / `forceClaim`.
 * @returns The lease held, `E_TASK_CLAIMED` naming the holder, or what an unready task waits for.
 * @task T1568
 * @task T12502
 * @epic T1566
 */
export async function taskClaim(
  projectRoot: string,
  params: TasksClaimParams,
): Promise<EngineResult<TasksClaimResult>> {
  const { taskId } = params;
  if (!taskId) return engineError('E_INVALID_INPUT', 'taskId is required');
  try {
    const claimant = await resolveClaimant(projectRoot, params.agentId);
    if (!claimant.sessionId) {
      return engineError(
        'E_SESSION_UNBOUND',
        `Cannot claim ${taskId}: no session is bound to this caller, so there is no holder for the lease.`,
        {
          fix: "Start or resume a session first: cleo session start --scope global --name '<what you are doing>'",
        },
      );
    }
    const acc = await getTaskAccessor(projectRoot);
    const mode = resolveClaimMode(params);
    if (mode !== 'renew') {
      // T16852: as for a start. A live holder keeps its own claim while its task waits, and a claim
      // can leave a holder that is gone; the work itself still cannot start.
      const held = (await acc.loadSingleTask(taskId))?.claim;
      const own =
        held &&
        isLiveClaim(held, claimClockNow()) &&
        claimAllows(held, 'renew', claimant.sessionId, claimClockNow(), [], claimant.agentId);
      if (!own && (!held || mode === 'acquire'))
        await (await import('../task-work/index.js')).assertTaskStartable(acc, taskId);
    }
    const claim = await acc.claimTask(taskId, {
      ...claimant,
      mode,
      ...(params.expectedEpoch !== undefined ? { expectedEpoch: params.expectedEpoch } : {}),
      ...(params.note !== undefined ? { note: params.note } : {}),
    });
    if (!claim) return engineError('E_INTERNAL', `Claim on ${taskId} returned no lease`);
    return engineSuccess({ taskId, agentId: claim.agentId, claim });
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_INTERNAL', 'Failed to claim task');
  }
}

/**
 * Read the lease on a task without changing anything (T14863).
 *
 * Agents had no read-only way to ask who holds a task or when the lease lapses;
 * cleo claim status T parsed "status" as a task id. Never writes, never needs a
 * bound session (heldByCaller is null without one, or on an unclaimed task).
 *
 * @param projectRoot - Project root.
 * @param params - The task whose lease to read.
 * @returns The lease state, or E_NOT_FOUND for an unknown task.
 * @task T14863
 */
export async function taskClaimShow(
  projectRoot: string,
  params: TasksClaimShowParams,
): Promise<EngineResult<TasksClaimShowResult>> {
  const { taskId } = params;
  if (!taskId) {
    // @sync-invariant none:local-only a read-only lease view; it writes no synced row
    return engineError('E_INVALID_INPUT', 'taskId is required');
  }
  try {
    const acc = await getTaskAccessor(projectRoot);
    const task = await acc.loadSingleTask(taskId);
    if (!task) {
      // @sync-invariant none:local-only a read-only lease view; it writes no synced row
      return engineError('E_NOT_FOUND', 'Task ' + taskId + ' not found');
    }
    const claim = task.claim;
    const now = claimClockNow();
    const live = claim !== undefined && isLiveClaim(claim, now);
    // Read-only: resolveClaimant would ensure (create) an agent session.
    // T14863: readOnly, so resolution writes no harness or adoption binding row.
    const bound = await resolveBoundSession(projectRoot, undefined, { readOnly: true }).catch(
      () => null,
    );
    const caller = bound?.session.id ?? null;
    const agent = resolveClaimAgent(bound?.session);
    let callerState: TasksClaimShowResult['callerState'] = 'unknown';
    if (!claim) callerState = 'unclaimed';
    else if (!live) callerState = 'expired';
    else if (caller && (claim.sessionId !== caller || !sameClaimAgent(claim.agentId, agent)))
      callerState = 'other';
    // An unnamed side is compatible for legacy writes but does not identify a worker.
    else if (caller && claim.agentId && agent) callerState = 'held';
    return engineSuccess({
      taskId,
      callerState,
      claimed: claim !== undefined,
      live,
      expired: claim !== undefined && !live,
      secondsRemaining:
        claim && live
          ? Math.max(0, Math.round((Date.parse(claim.leaseExpiresAt) - Date.parse(now)) / 1000))
          : 0,
      // null when unbound or unclaimed: there is no holder to compare against.
      heldByCaller: caller === null || claim === undefined ? null : claim.sessionId === caller,
      ...(claim ? { claim } : {}),
    });
  } catch (err: unknown) {
    // @sync-invariant none:local-only a read-only lease view; it writes no synced row
    return cleoErrorToEngineResult(err, 'E_INTERNAL', 'Failed to read task claim');
  }
}

/**
 * Release the caller session's claim lease on a task (T12502). Releasing
 * another session's lease needs `forceClaim` and is audited.
 *
 * @param projectRoot - Project root.
 * @param params - Task and optional `forceClaim`.
 * @returns Whether a lease was released.
 * @task T1568
 * @task T12502
 * @epic T1566
 */
export async function taskUnclaim(
  projectRoot: string,
  params: TasksUnclaimParams,
): Promise<EngineResult<TasksUnclaimResult>> {
  const { taskId } = params;
  if (!taskId) return engineError('E_INVALID_INPUT', 'taskId is required');
  try {
    const claimant = await resolveClaimant(projectRoot);
    // T14776 AC2: never release a task whose worktree holds unsaved work, unless told to.
    const { requireSavedTaskWork } = await import('../worktree/unsaved-gate.js');
    requireSavedTaskWork(projectRoot, taskId, 'unclaim', {
      abandon: params.abandonLocal === true,
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    });
    const acc = await getTaskAccessor(projectRoot);
    const current = params.expectedEpoch === undefined ? null : await acc.loadSingleTask(taskId);
    const currentClaim = current?.claim;
    const released = await acc.unclaimTask(taskId, {
      sessionId: claimant.sessionId,
      force: params.forceClaim === true,
      ...(params.reserveFor !== undefined ? { reserveFor: params.reserveFor } : {}),
      ...(params.reserveUntil !== undefined ? { reserveUntil: params.reserveUntil } : {}),
      ...(params.note !== undefined ? { note: params.note } : {}),
      ...(params.expectedEpoch !== undefined
        ? {
            expect: {
              sessionId: currentClaim?.sessionId ?? '',
              leaseExpiresAt: currentClaim?.leaseExpiresAt ?? '',
              epoch: params.expectedEpoch,
            },
          }
        : {}),
    });
    return engineSuccess({ taskId, released });
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_INTERNAL', 'Failed to unclaim task');
  }
}

/**
 * Build a bounded task-scoped context pack.
 * @task T10629
 * @task T10630
 */
export async function taskContext(
  projectRoot: string,
  params: TasksContextParams,
): Promise<EngineResult<TasksContextResult>> {
  try {
    const result = await coreTaskContext(projectRoot, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}
