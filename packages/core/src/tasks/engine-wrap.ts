/**
 * EngineResult-returning wrappers for non-CRUD task ops (T1568 / ADR-057 / ADR-058).
 * Consolidates all task* wrapper functions that wrap coreTask* in try/catch → EngineResult.
 * Also includes coreTaskCancel and claim/unclaim wrappers.
 * @task T10064
 * @epic T9834
 */

import type {
  CancellationKind,
  ChildStrategy,
  DisposeWorktreeResult,
  Task,
  TaskStatus,
  WorkGraphAuditResult,
  WorkGraphReadyFrontierResult,
  WorkGraphSubtreeSummaryResult,
  WorkGraphTraversalResult,
  WorkGraphTreeResult,
  WorktreeDisposalBlockers,
} from '@cleocode/contracts';
import {
  CANCELLATION_KINDS,
  isSettledChild,
  REPLACED_CANCELLATION_KINDS,
} from '@cleocode/contracts/status-registry.js';
import type {
  CompletionEvaluateResult,
  CompletionExplainResult,
  CompletionListResult,
} from '@cleocode/contracts/tasks';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { predictImpact } from '../intelligence/impact.js';
import type { ImpactReport } from '../intelligence/types.js';
import type { TransactionAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { boundedStoreWriteFailure } from '../store/db-helpers.js';
import { runAsReopen, runWithWriteActorOp } from '../store/sync/write-actor.js';
import type { SqliteWorkGraphContainmentQueryService } from '../workgraph/containment.js';
import { canCancel } from './cancel-ops.js';
import { doneAncestors } from './child-disposition.js';
import { discoverRelated, suggestRelated } from './relates.js';
import { coreTaskAnalyze } from './task-analyze.js';
import { coreTaskBlockers } from './task-blockers.js';
import {
  coreTaskDeps,
  coreTaskRelates,
  coreTaskRelatesAdd,
  coreTaskRelatesAddBatch,
  coreTaskRelatesRemove,
} from './task-import.js';
import { coreTaskNext } from './task-next.js';
import {
  coreTaskAssignee,
  coreTaskBulkMove,
  coreTaskPromote,
  coreTaskReopen,
  coreTaskReorder,
  coreTaskReorderRank,
  coreTaskReparent,
  coreTaskRestore,
  coreTaskUnarchive,
} from './task-reparent.js';
import { coreTaskTree } from './task-tree.js';

// Data/query wrappers in companion file (LOC split)
export {
  taskBatchValidate,
  taskClaim,
  taskClaimShow,
  taskComplexityEstimate,
  taskDepends,
  taskDepsCycles,
  taskDepsOverview,
  taskDepsTree,
  taskDepsValidate,
  taskExport,
  taskHistory,
  taskImport,
  taskLint,
  taskRankingHistory,
  taskRankingRevert,
  taskStats,
  taskUnclaim,
} from './engine-wrap-ops.js';
// Re-export core functions so consumers can import directly
export {
  coreTaskAnalyze,
  coreTaskAssignee,
  coreTaskBlockers,
  coreTaskBulkMove,
  coreTaskDeps,
  coreTaskNext,
  coreTaskPromote,
  coreTaskRelates,
  coreTaskRelatesAdd,
  coreTaskRelatesRemove,
  coreTaskReopen,
  coreTaskReorder,
  coreTaskReorderRank,
  coreTaskReparent,
  coreTaskRestore,
  coreTaskTree,
  coreTaskUnarchive,
};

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
 * Cancel a task (sets status to 'cancelled', a soft terminal state).
 * Use restore to reverse. Use delete for permanent removal.
 *
 * @param projectRoot - Absolute path to the CLEO project root directory
 * @param taskId - The task ID to cancel
 * @param params - Optional cancel options
 * @param params.reason - Human-readable cancellation reason stored on the task
 * @returns Confirmation with cancelled flag and timestamp. When the task is
 *          already cancelled, the response includes `alreadyCancelled: true`
 *          and echoes the existing `cancelledAt` (idempotent — T9838).
 *
 * @remarks
 * Cancellation is a soft terminal state -- the task remains in the database and
 * can be restored via {@link coreTaskRestore}. Not all statuses are cancellable;
 * the `canCancel` guard determines eligibility.
 *
 * The T877 DB trigger enforces an invariant: when `status='cancelled'`, the
 * `pipeline_stage` MUST equal `'cancelled'`. This function therefore always
 * forces `pipelineStage='cancelled'` on a successful cancel, overriding any
 * prior terminal value such as `'contribution'`. The previous T871 carve-out
 * (skip overwrite when stage was already terminal) caused
 * `T877_INVARIANT_VIOLATION` for tasks that had reached the `'contribution'`
 * terminal stage before cancellation — see T9838 repro.
 *
 * @example
 * ```typescript
 * const result = await coreTaskCancel('/project', 'T077', { reason: 'Superseded by T080' });
 * console.log(result.cancelledAt);
 * ```
 *
 * @task T4529
 * @task T9838 (T877 invariant fix + idempotent re-cancel)
 */
export async function coreTaskCancel(
  projectRoot: string,
  taskId: string,
  params?: {
    reason?: string;
    /** Explicit child handling mode. Defaults to 'block' so propagation is never implicit. */
    children?: ChildStrategy;
    /**
     * Target parent ID for the `reparent` strategy (T11811). REQUIRED when
     * `children='reparent'` — the direct children move under this parent via
     * {@link coreTaskReparent} so the type-matrix / depth / sibling checks run.
     */
    reparentTo?: string;
    /** Required when cascade affects more than cascadeThreshold descendants. */
    force?: boolean;
    /** Large-subtree guard threshold. Defaults to 10 descendants. */
    cascadeThreshold?: number;
    /** Config-level escape hatch for installations that forbid cascade cancellation. */
    allowCascade?: boolean;
    /** Why the task is cancelled (T14267): abandoned, superseded, duplicate or obsolete. */
    kind?: string;
    /** The task that replaced this one; only with kind `superseded` or `duplicate` (T14267). */
    replacedBy?: string;
  },
): Promise<{
  task: string;
  cancelled: boolean;
  reason?: string;
  cancelledAt: string;
  alreadyCancelled?: boolean;
  /** The recorded cancel kind (T14267). */
  kind?: CancellationKind;
  /** The recorded replacement (T14267). */
  replacedBy?: string;
  childStrategy?: ChildStrategy;
  affectedTasks?: string[];
  affectedCount?: number;
  /** Set when the task worktree was kept because something still needs its files (T13701). */
  worktreeKept?: WorktreeDisposalBlockers;
  /** Automatic terminal-task disposal receipts, including cascaded children; branches retained. */
  worktreeRelease?: DisposeWorktreeResult[];
}> {
  const accessor = await getTaskAccessor(projectRoot);
  const task = await accessor.loadSingleTask(taskId);
  if (!task) {
    throw new Error(`Task ${taskId} not found`);
  }

  // T14267 (D11229): the kind, and the replacement a superseded or duplicate
  // cancel names, are checked before anything is written.
  const kind = params?.kind;
  if (kind !== undefined && !(CANCELLATION_KINDS as readonly string[]).includes(kind)) {
    // @sync-invariant none:input-shape an unknown cancel kind is refused before any write
    throw new Error(
      `E_INVALID_INPUT: Unknown cancel kind '${kind}'; use one of ${CANCELLATION_KINDS.join(', ')}`,
    );
  }
  const replacedBy = params?.replacedBy;
  if (replacedBy !== undefined) {
    if (kind === undefined || !REPLACED_CANCELLATION_KINDS.has(kind as CancellationKind)) {
      // @sync-invariant none:input-shape a replacement without a superseded or duplicate kind is refused before any write
      throw new Error(
        `E_INVALID_INPUT: --replaced-by needs --kind superseded or --kind duplicate (got ${kind ?? 'no kind'})`,
      );
    }
    if (replacedBy === taskId || !(await accessor.loadSingleTask(replacedBy))) {
      // @sync-invariant none:input-shape a replacement that is the task itself or does not exist is refused before any write
      throw new Error(
        `E_INVALID_INPUT: Replacement ${replacedBy} must be another existing task (cleo find "${replacedBy}")`,
      );
    }
  }

  // Idempotent: re-cancelling an already-cancelled task returns success with
  // `alreadyCancelled: true` and echoes the existing cancelledAt. T9838.
  // T14267: a re-cancel that names a kind records it (and its replacement) on
  // the cancelled task, so work cancelled before kinds existed can be marked
  // superseded or duplicate without a restore.
  if (task.status === 'cancelled') {
    if (kind !== undefined) {
      await accessor.transaction((tx) =>
        tx.updateTaskFields(taskId, {
          cancellationKind: kind as CancellationKind,
          replacedBy: replacedBy ?? null,
          updatedAt: new Date().toISOString(),
        }),
      );
    }
    return {
      task: taskId,
      cancelled: true,
      reason: task.cancellationReason ?? undefined,
      cancelledAt: task.cancelledAt ?? task.updatedAt ?? new Date().toISOString(),
      alreadyCancelled: true,
      ...(kind !== undefined ? { kind: kind as CancellationKind } : {}),
      ...(replacedBy !== undefined ? { replacedBy } : {}),
    };
  }

  const check = canCancel(task);
  if (!check.allowed) {
    // Reject with a sentinel that the dispatch layer maps to E_INVALID_STATE
    // rather than the catch-all E_NOT_FOUND.
    throw new Error(`E_INVALID_STATE: ${check.reason!}`);
  }

  const childStrategy = params?.children ?? 'block';
  // T14266: only unsettled children (not done, cancelled or archived) need a
  // disposition; a parent whose children are all settled cancels in block mode.
  const children = (await accessor.getChildren(taskId)).filter(
    (child: { status: TaskStatus }) => !isSettledChild(child.status),
  );
  const affectedTasks: string[] = [];
  let largeSubtreeWaiver: Record<string, unknown> | null = null;

  if (children.length > 0) {
    if (childStrategy === 'block') {
      throw new Error(
        `E_HAS_CHILDREN: Task ${taskId} has ${children.length} unsettled child task(s) (${children.map((c: { id: string }) => c.id).join(', ')}); choose explicitly: --children cascade (cancel them) or --children reparent --to <epicId> (move them)`,
      );
    }

    if (childStrategy === 'cascade') {
      if (params?.allowCascade === false) {
        throw new Error('E_CASCADE_DISABLED: Cascade cancellation is disabled');
      }

      // T14266: a cascade touches, and its threshold counts, only unsettled
      // descendants; a done, cancelled or archived descendant is left as is.
      const descendants = (await accessor.getSubtree(taskId)).filter(
        (candidate: { id: string; status: TaskStatus }) =>
          candidate.id !== taskId && !isSettledChild(candidate.status),
      );
      const cascadeThreshold = params?.cascadeThreshold ?? 10;
      if (descendants.length > cascadeThreshold && !params?.force) {
        throw new Error(
          `E_CASCADE_THRESHOLD_EXCEEDED: Cascade would cancel ${descendants.length} unsettled tasks, exceeding threshold ${cascadeThreshold}; --force waives it (audited)`,
        );
      }
      affectedTasks.push(...descendants.map((descendant: { id: string }) => descendant.id));

      if (descendants.length > cascadeThreshold && params?.force) {
        largeSubtreeWaiver = {
          action: 'task_cancel_large_subtree_waiver',
          taskId,
          details: {
            affectedCount: descendants.length,
            affectedTasks: [...affectedTasks],
            reason: params.reason ?? null,
          },
          timestamp: new Date().toISOString(),
        };
      }
    } else if (childStrategy === 'reparent') {
      // T11811: the direct children move under an existing parent so they stay
      // attached to the containment tree (replaces the deleted `orphan`/detach
      // strategy that produced exactly the orphan this guard rejects). A target
      // parent is mandatory.
      if (!params?.reparentTo) {
        throw new Error(
          `E_REPARENT_TARGET_REQUIRED: --children reparent needs --to <epicId> to name the new parent for ${taskId}'s ${children.length} child task(s)`,
        );
      }
      affectedTasks.push(...children.map((child: { id: string }) => child.id));
    } else {
      throw new Error(`E_INVALID_STRATEGY: Unknown child handling strategy: ${childStrategy}`);
    }
  }

  const cancelledAt = new Date().toISOString();
  const descendantsToCancel: Task[] = [];
  if (childStrategy === 'cascade') {
    for (const descendantId of affectedTasks) {
      const descendant = await accessor.loadSingleTask(descendantId);
      if (!descendant) continue;
      descendant.status = 'cancelled';
      descendant.cancelledAt = cancelledAt;
      descendant.cancellationReason = `Parent task ${taskId} cancelled (cascade)${params?.reason ? `: ${params.reason}` : ''}`;
      descendant.updatedAt = cancelledAt;
      descendant.pipelineStage = 'cancelled';
      descendantsToCancel.push(descendant);
    }
  }

  task.status = 'cancelled';
  task.cancelledAt = cancelledAt;
  task.cancellationReason = params?.reason ?? undefined;
  task.cancellationKind = kind as CancellationKind | undefined;
  task.replacedBy = replacedBy;
  task.updatedAt = cancelledAt;
  // T877: DB invariant requires status='cancelled' ↔ pipeline_stage='cancelled'.
  // ALWAYS force the stage to 'cancelled' on a successful cancel — the prior
  // T871 carve-out (skip when already terminal) would leave 'contribution'
  // in place and trip the BEFORE-UPDATE trigger. T9838 repro.
  task.pipelineStage = 'cancelled';

  // T14217: the children and the parent commit together or not at all, so a
  // failed parent write can never leave cancelled or moved children under a
  // live parent.
  const persist = async (tx: TransactionAccessor): Promise<void> => {
    for (const descendant of descendantsToCancel) await tx.upsertSingleTask(descendant);
    if (childStrategy === 'reparent' && params?.reparentTo) {
      // T11811: move each direct child under the target parent via
      // coreTaskReparent so the PM-Core V2 type-matrix / depth / sibling
      // invariants are enforced on the move. This keeps the children attached
      // (no orphan) — the safe replacement for the deleted detach strategy.
      for (const childId of affectedTasks) {
        await coreTaskReparent(projectRoot, childId, params.reparentTo, { tx });
      }
    }
    if (largeSubtreeWaiver) await tx.appendLog(largeSubtreeWaiver);
    await tx.upsertSingleTask(task);
  };
  // T16357: a move reopens the done ancestors on both sides, which sync keeps
  // only under a reopen's name.
  const target =
    childStrategy === 'reparent' && affectedTasks.length > 0 && params?.reparentTo
      ? await accessor.loadSingleTask(params.reparentTo)
      : null;
  const reopened = target
    ? [...(await doneAncestors(accessor, target)), ...(await accessor.getAncestorChain(taskId))]
    : [];
  await runAsReopen(reopened.some((t) => t.status === 'done') ? ['done'] : [], () =>
    accessor.transaction(persist),
  );

  const { releaseTaskWorktrees } = await import('../worktree/prune.js');
  const worktreeRelease: DisposeWorktreeResult[] = [];
  for (const cancelled of [task, ...descendantsToCancel]) {
    worktreeRelease.push(...(await releaseTaskWorktrees(projectRoot, cancelled)));
  }
  const worktreeKept = worktreeRelease.find((outcome) => outcome.kept !== undefined)?.kept;

  return {
    task: taskId,
    cancelled: true,
    reason: params?.reason,
    cancelledAt,
    ...(kind !== undefined ? { kind: kind as CancellationKind } : {}),
    ...(replacedBy !== undefined ? { replacedBy } : {}),
    childStrategy,
    affectedTasks,
    affectedCount: affectedTasks.length,
    ...(worktreeKept ? { worktreeKept } : {}),
    ...(worktreeRelease.length > 0 ? { worktreeRelease } : {}),
  };
}

// ---------------------------------------------------------------------------
// EngineResult wrappers
// ---------------------------------------------------------------------------

/**
 * Suggest next task to work on.
 * @task T1568
 * @epic T1566
 */
export async function taskNext(
  projectRoot: string,
  params?: { count?: number; explain?: boolean },
): Promise<
  EngineResult<{
    suggestions: Array<{
      id: string;
      title: string;
      priority: string;
      phase: string | null;
      score: number;
      reasons?: string[];
    }>;
    totalCandidates: number;
  }>
> {
  try {
    const result = await coreTaskNext(projectRoot, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Show blocked tasks and analyze blocking chains.
 * @task T1568
 * @epic T1566
 */
export async function taskBlockers(
  projectRoot: string,
  params?: { analyze?: boolean; limit?: number },
): Promise<
  EngineResult<{
    blockedTasks: Array<{
      id: string;
      title: string;
      status: string;
      depends?: string[];
      blockingChain: string[];
    }>;
    criticalBlockers: Array<{ id: string; title: string; blocksCount: number }>;
    summary: string;
    total: number;
    limit: number;
  }>
> {
  try {
    const result = await coreTaskBlockers(projectRoot, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Read one page of a project's containment tree for tasks.tree.
 * @param projectRoot - Owning project directory.
 * @param input - Untrusted gateway parameters with required rootId.
 * @returns Descendants only, or an explicit failure for a missing root.
 * @task T15134
 */
export async function taskContainmentTree(
  projectRoot: string,
  input: unknown,
): Promise<EngineResult<WorkGraphTreeResult>> {
  const { tasksTreeParamsSchema } = await import('@cleocode/contracts/workgraph.js');
  const params = tasksTreeParamsSchema.strict().safeParse(input);
  if (!params.success || !params.data.rootId.trim() || params.data.cursor?.trim() === '') {
    // @sync-invariant none:input-shape reject invalid containment read arguments before accessing the store
    return engineError(
      'E_INVALID_INPUT',
      'tasks.tree requires rootId, optional nonnegative maxDepth, nonempty cursor and limit from 1 to 500',
    );
  }
  return readContainment(projectRoot, params.data.rootId, (reader) => reader.tree(params.data));
}

/** Compare direct and descendant task counts with an optional serialized projection. */
export async function taskGraphRollup(
  projectRoot: string,
  input: unknown,
): Promise<EngineResult<WorkGraphSubtreeSummaryResult>> {
  const { tasksRollupParamsSchema } = await import('@cleocode/contracts/workgraph.js');
  let decoded = input;
  if (
    input &&
    typeof input === 'object' &&
    'expectedDirectRollup' in input &&
    typeof input.expectedDirectRollup === 'string'
  ) {
    try {
      decoded = { ...input, expectedDirectRollup: JSON.parse(input.expectedDirectRollup) };
    } catch {
      // @sync-invariant none:input-shape invalid wire JSON
      return engineError('E_INVALID_INPUT', 'expectedDirectRollup must be valid JSON');
    }
  }
  const params = tasksRollupParamsSchema.strict().safeParse(decoded);
  if (!params.success || !params.data.rootId.trim()) {
    // @sync-invariant none:input-shape reject malformed counts before reading
    return engineError(
      'E_INVALID_INPUT',
      'tasks.rollup requires rootId and optional expectedDirectRollup counts',
    );
  }
  return readContainment(projectRoot, params.data.rootId, (reader) =>
    reader.summarizeSubtree(params.data),
  );
}

/** Read ready and blocked descendants, optionally limited to one task kind. */
export async function taskGraphFrontier(
  projectRoot: string,
  input: unknown,
): Promise<EngineResult<WorkGraphReadyFrontierResult>> {
  const { tasksFrontierParamsSchema } = await import('@cleocode/contracts/workgraph.js');
  const params = tasksFrontierParamsSchema.strict().safeParse(input);
  if (!params.success || !params.data.rootId.trim() || params.data.role?.trim() === '') {
    // @sync-invariant none:input-shape reject ambiguous scope before reading
    return engineError(
      'E_INVALID_INPUT',
      'tasks.frontier requires rootId, optional nonempty role and cursor, and limit from 1 to 500',
    );
  }
  try {
    return await readContainment(projectRoot, params.data.rootId, (reader) =>
      reader.readyFrontier(params.data),
    );
  } catch (error) {
    const { FrontierCursorStaleError } = await import('../workgraph/containment.js');
    if (!(error instanceof FrontierCursorStaleError)) throw error;
    // @sync-invariant none:local-only reject a mixed-snapshot read
    return engineError('E_CURSOR_STALE', error.message, {
      exitCode: 6,
      fix: 'Discard previous pages and restart workgraph frontier without a cursor.',
    });
  }
}

// Both graph pages use tree's depth-prefixed task key.
function validTraversalPage({ rootId, cursor }: { rootId: string; cursor?: string }) {
  return !!rootId.trim() && (cursor === undefined || /^\d{8}:[^\s]+$/.test(cursor));
}

/** Traverse from the requested task only, with the registry's depth and page limits. */
export async function taskGraphTraverse(
  projectRoot: string,
  input: unknown,
): Promise<EngineResult<WorkGraphTraversalResult>> {
  const { tasksTraverseParamsSchema } = await import('@cleocode/contracts/workgraph.js');
  const params = tasksTraverseParamsSchema.strict().safeParse(input);
  if (!params.success || !validTraversalPage(params.data)) {
    // @sync-invariant none:input-shape reject invalid scope before opening the store
    return engineError(
      'E_INVALID_INPUT',
      'tasks.traverse requires a rootId, direction and valid page options',
    );
  }
  return readContainment(projectRoot, params.data.rootId, (reader) => reader.traverse(params.data));
}

/** Read hierarchy, progress and readiness together without changing the task graph. */
export async function taskGraphAudit(
  projectRoot: string,
  input: unknown,
): Promise<EngineResult<WorkGraphAuditResult>> {
  const { tasksWorkGraphAuditParamsSchema } = await import('@cleocode/contracts/workgraph.js');
  const params = tasksWorkGraphAuditParamsSchema.strict().safeParse(input);
  if (!params.success || !validTraversalPage(params.data)) {
    // @sync-invariant none:input-shape reject invalid scope before opening the store
    return engineError(
      'E_INVALID_INPUT',
      'tasks.workgraph.audit requires a rootId and valid page options',
    );
  }
  return readContainment(projectRoot, params.data.rootId, (reader) => reader.audit(params.data));
}

async function readContainment<T>(
  projectRoot: string,
  rootId: string,
  read: (reader: SqliteWorkGraphContainmentQueryService) => T,
): Promise<EngineResult<T>> {
  const accessor = await getTaskAccessor(projectRoot);
  if (!(await accessor.loadSingleTask(rootId))) {
    // @sync-invariant none:local-only a missing read root never mutates or broadens the query
    return engineError('E_NOT_FOUND', `Task ${rootId} not found`);
  }
  const { getNativeTasksDb } = await import('../store/sqlite.js');
  const db = getNativeTasksDb(projectRoot);
  // @sync-invariant none:local-only the local containment reader requires an open task store
  if (!db) return engineError('E_DB_ERROR', 'Cannot read the project task store');
  const { SqliteWorkGraphContainmentQueryService } = await import('../workgraph/containment.js');
  return engineSuccess(read(new SqliteWorkGraphContainmentQueryService(db)));
}

/** Filter criteria without changing the task-wide readiness totals. */
export async function taskCompletionList(
  projectRoot: string,
  input: unknown,
): Promise<EngineResult<CompletionListResult>> {
  const { completionListParamsSchema } = await import('@cleocode/contracts/tasks');
  const params = completionListParamsSchema.strict().safeParse(input);
  if (!params.success || !params.data.taskId.trim()) {
    // @sync-invariant none:input-shape reject unknown criterion filters
    return engineError(
      'E_INVALID_INPUT',
      'tasks.completion.list requires taskId and valid status and kind filters',
    );
  }
  const { taskId, status, kind } = params.data;
  const result = await taskCompletionEvaluate(projectRoot, { taskId });
  if (!result.success) return result;
  const { satisfied, unsatisfied, waived, replaced, totals } = result.data;
  const rows = status
    ? result.data[status]
    : [...satisfied, ...unsatisfied, ...waived, ...replaced];
  return engineSuccess({
    taskId,
    totals,
    criteria: rows.filter((row) => !kind || row.kind === kind),
  });
}

/** Explain the same completion decision and optional bounded context as evaluate. */
export async function taskCompletionExplain(
  projectRoot: string,
  input: unknown,
): Promise<EngineResult<CompletionExplainResult>> {
  const result = await taskCompletionEvaluate(projectRoot, input);
  if (!result.success) return result;
  const { explainCompletion } = await import('./completion-evaluation.js');
  return engineSuccess(explainCompletion(result.data));
}

/** Evaluate acceptance criteria without changing task state or fetching audit context by default. */
export async function taskCompletionEvaluate(
  projectRoot: string,
  input: unknown,
): Promise<EngineResult<CompletionEvaluateResult>> {
  const { completionEvaluateParamsSchema } = await import('@cleocode/contracts/tasks');
  const params = completionEvaluateParamsSchema.strict().safeParse(input);
  if (
    !params.success ||
    !params.data.taskId.trim() ||
    (params.data.since !== undefined && !Number.isFinite(Date.parse(params.data.since)))
  ) {
    // @sync-invariant none:input-shape reject malformed context bounds before reading
    return engineError(
      'E_INVALID_INPUT',
      'tasks.completion.evaluate requires taskId and valid context options',
    );
  }
  const { taskId, includeContext, ...contextPackOptions } = params.data;
  const accessor = await getTaskAccessor(projectRoot);
  if (!(await accessor.loadSingleTask(taskId))) {
    // @sync-invariant none:local-only missing task is distinct from a task with no criteria
    return engineError('E_NOT_FOUND', `Task ${taskId} not found`);
  }
  const { evaluateCompletion } = await import('./completion-evaluation.js');
  return engineSuccess(
    await evaluateCompletion(taskId, accessor, {
      includeContextPack: includeContext ?? false,
      contextPackOptions,
    }),
  );
}

/**
 * Build hierarchy tree.
 * @task T1568
 * @epic T1566
 */
export async function taskTree(
  projectRoot: string,
  taskId?: string,
  withBlockers?: boolean,
): Promise<EngineResult> {
  try {
    const result = await coreTaskTree(projectRoot, taskId, withBlockers);
    return engineSuccess(result);
  } catch (err: unknown) {
    // T9940: preserve CleoError LAFS codes; fall through to E_NOT_FOUND
    // (the canonical tree-wrapper fallback) only when no CleoError shape.
    return cleoErrorToEngineResult(err, 'E_NOT_FOUND', 'Task not found');
  }
}

/**
 * Show dependencies for a task.
 * @task T1568
 * @epic T1566
 */
export async function taskDeps(
  projectRoot: string,
  taskId: string,
): Promise<
  EngineResult<{
    taskId: string;
    dependsOn: Array<{ id: string; title: string; status: string }>;
    dependedOnBy: Array<{ id: string; title: string; status: string }>;
    unresolvedDeps: string[];
    allDepsReady: boolean;
  }>
> {
  try {
    const result = await coreTaskDeps(projectRoot, taskId);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Task database not initialized');
  }
}

/**
 * Show task relations.
 * @task T1568
 * @epic T1566
 */
export async function taskRelates(
  projectRoot: string,
  taskId: string,
  options?: { direction?: 'out' | 'in' | 'both'; type?: string; includeDependencies?: boolean },
): Promise<
  EngineResult<{
    taskId: string;
    direction: 'out' | 'in' | 'both';
    relations: Array<{
      taskId: string;
      type: string;
      reason?: string;
      direction?: 'out' | 'in';
      source?: 'relation' | 'dependency';
      ready?: boolean;
      status?: string;
    }>;
    count: number;
  }>
> {
  try {
    const result = await coreTaskRelates(projectRoot, taskId, options);
    return engineSuccess(result);
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_GENERAL', 'Failed to read task relations');
  }
}

/**
 * Add a relation between two tasks.
 * @task T1568
 * @epic T1566
 */
export async function taskRelatesAdd(
  projectRoot: string,
  taskId: string,
  relatedId: string,
  type: string,
  reason?: string,
): Promise<EngineResult<{ from: string; to: string; type: string; added: boolean }>> {
  try {
    const result = await coreTaskRelatesAdd(projectRoot, taskId, relatedId, type, reason);
    return engineSuccess(result);
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_GENERAL', 'Failed to update task relations');
  }
}

/**
 * Remove a relation between two tasks.
 * @task T9240
 */
export async function taskRelatesAddBatch(
  projectRoot: string,
  params: Parameters<typeof coreTaskRelatesAddBatch>[1],
): Promise<EngineResult<Awaited<ReturnType<typeof coreTaskRelatesAddBatch>>>> {
  try {
    const result = await coreTaskRelatesAddBatch(projectRoot, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_GENERAL', 'Failed to add task relation batch');
  }
}

export async function taskRelatesRemove(
  projectRoot: string,
  taskId: string,
  relatedId: string,
  type?: string,
): Promise<EngineResult<{ from: string; to: string; type?: string; removed: boolean }>> {
  try {
    const result = await coreTaskRelatesRemove(projectRoot, taskId, relatedId, type);
    return engineSuccess(result);
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_GENERAL', 'Failed to remove task relation');
  }
}

/**
 * Find related tasks using semantic search or keyword matching.
 * @task T1568
 * @epic T1566
 */
export async function taskRelatesFind(
  projectRoot: string,
  taskId: string,
  params?: { mode?: 'suggest' | 'discover'; threshold?: number },
): Promise<EngineResult<Record<string, unknown>>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const mode = params?.mode ?? 'suggest';
    let result: Record<string, unknown>;
    if (mode === 'discover') {
      result = await discoverRelated(taskId, undefined, accessor);
    } else {
      const threshold = params?.threshold ?? 50;
      result = await suggestRelated(taskId, { threshold }, accessor);
    }
    return engineSuccess(result);
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_INTERNAL', 'Task relates find failed');
  }
}

/**
 * Analyze task quality and project health.
 * @task T1568
 * @epic T1566
 */
export async function taskAnalyze(
  projectRoot: string,
  taskId?: string,
  params?: { tierLimit?: number },
): Promise<
  EngineResult<{
    recommended: { id: string; title: string; leverage: number; reason: string } | null;
    bottlenecks: Array<{ id: string; title: string; blocksCount: number }>;
    tiers: {
      critical: Array<{ id: string; title: string; leverage: number }>;
      high: Array<{ id: string; title: string; leverage: number }>;
      normal: Array<{ id: string; title: string; leverage: number }>;
    };
    metrics: { totalTasks: number; actionable: number; blocked: number; avgLeverage: number };
    tierLimit: number;
  }>
> {
  try {
    const result = await coreTaskAnalyze(projectRoot, taskId, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_GENERAL', 'Task analysis failed');
  }
}

/**
 * Predict downstream impact of a change.
 * @task T1568
 * @epic T1566
 */
export async function taskImpact(
  projectRoot: string,
  change: string,
  matchLimit?: number,
): Promise<EngineResult<ImpactReport>> {
  try {
    const result = await predictImpact(change, projectRoot, undefined, matchLimit);
    return engineSuccess(result);
  } catch (err: unknown) {
    return cleoErrorToEngineResult(err, 'E_GENERAL', 'Impact prediction failed');
  }
}

/**
 * Restore a cancelled task back to pending.
 * @task T1568
 * @epic T1566
 */
export async function taskRestore(
  projectRoot: string,
  taskId: string,
  params?: { cascade?: boolean; notes?: string },
): Promise<EngineResult<{ task: string; restored: string[]; count: number }>> {
  try {
    // T13229: the leave's command travels with the write on every transport.
    const result = await runWithWriteActorOp('tasks.restore', () =>
      coreTaskRestore(projectRoot, taskId, params),
    );
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to restore task');
  }
}

/**
 * Move an archived task back to active.
 * @task T1568
 * @epic T1566
 */
export async function taskUnarchive(
  projectRoot: string,
  taskId: string,
  params?: { status?: string; preserveStatus?: boolean },
): Promise<EngineResult<{ task: string; unarchived: boolean; title: string; status: string }>> {
  try {
    // T13229: the leave's command travels with the write on every transport.
    const result = await runWithWriteActorOp('tasks.unarchive', () =>
      coreTaskUnarchive(projectRoot, taskId, params),
    );
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to unarchive task');
  }
}

/**
 * Change task position within its sibling group.
 * @task T1568
 * @epic T1566
 */
export async function taskReorder(
  projectRoot: string,
  taskId: string,
  position: number,
): Promise<
  EngineResult<{ task: string; reordered: boolean; newPosition: number; totalSiblings: number }>
> {
  try {
    const result = await coreTaskReorder(projectRoot, taskId, position);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to reorder task');
  }
}

/**
 * Re-rank a column/sibling scope from an explicit top-to-bottom ID order.
 * @task T11786
 * @epic T11556
 */
export async function taskReorderRank(
  projectRoot: string,
  orderedIds: string[],
): Promise<EngineResult<{ ranked: string[]; skipped: string[]; count: number }>> {
  try {
    const result = await coreTaskReorderRank(projectRoot, orderedIds);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to re-rank tasks');
  }
}

/**
 * Atomically move N tasks to a new status and/or pipeline stage.
 * @task T11786
 * @epic T11556
 */
export async function taskBulkMove(
  projectRoot: string,
  taskIds: string[],
  target: { status?: string; pipelineStage?: string },
): Promise<
  EngineResult<{ moved: string[]; status?: string; pipelineStage?: string; count: number }>
> {
  try {
    const result = await coreTaskBulkMove(projectRoot, taskIds, target);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to bulk-move tasks');
  }
}

/**
 * Set or clear a task's first-class assignee (distinct from agent claim).
 * @task T11786
 * @epic T11556
 */
export async function taskAssignee(
  projectRoot: string,
  taskId: string,
  assignee: string | null | undefined,
): Promise<EngineResult<{ taskId: string; assignee: string | null; assigned: boolean }>> {
  try {
    const result = await coreTaskAssignee(projectRoot, taskId, assignee);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to set task assignee');
  }
}

/**
 * Move task under a different parent.
 * @task T1568
 * @epic T1566
 */
export async function taskReparent(
  projectRoot: string,
  taskId: string,
  newParentId: string | null,
): Promise<
  EngineResult<{
    task: string;
    reparented: boolean;
    oldParent: string | null;
    newParent: string | null;
    newType?: string;
  }>
> {
  try {
    const result = await coreTaskReparent(projectRoot, taskId, newParentId);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to reparent task');
  }
}

/**
 * Promote a subtask to task or task to root.
 * @task T1568
 * @epic T1566
 */
export async function taskPromote(
  projectRoot: string,
  taskId: string,
): Promise<
  EngineResult<{
    task: string;
    promoted: boolean;
    previousParent: string | null;
    typeChanged: boolean;
  }>
> {
  try {
    const result = await coreTaskPromote(projectRoot, taskId);
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to promote task');
  }
}

/**
 * Reopen a completed task.
 * @task T1568
 * @epic T1566
 * @task T10605
 */
export async function taskReopen(
  projectRoot: string,
  taskId: string,
  params?: {
    status?: string;
    reason?: string;
    regressionOf?: string;
    reopenAncestors?: boolean;
  },
): Promise<
  EngineResult<{
    task: string;
    reopened: boolean;
    previousStatus: string;
    newStatus: string;
    ancestorsReopened: string[];
  }>
> {
  try {
    // T13229: the leave's command travels with the write on every transport.
    const result = await runWithWriteActorOp('tasks.reopen', () =>
      coreTaskReopen(projectRoot, taskId, params),
    );
    return engineSuccess(result);
  } catch (err: unknown) {
    return nonCrudEngineError(err, 'Failed to reopen task');
  }
}

/**
 * Cancel a task (soft terminal state).
 * @task T1568
 * @epic T1566
 */
export async function taskCancel(
  projectRoot: string,
  taskId: string,
  reasonOrParams?:
    | string
    | {
        reason?: string;
        children?: ChildStrategy;
        /** Target parent for the `reparent` strategy (T11811). */
        reparentTo?: string;
        force?: boolean;
        cascadeThreshold?: number;
        allowCascade?: boolean;
        kind?: string;
        replacedBy?: string;
      },
): Promise<
  EngineResult<{
    task: string;
    cancelled: boolean;
    reason?: string;
    cancelledAt: string;
    alreadyCancelled?: boolean;
    kind?: CancellationKind;
    replacedBy?: string;
    childStrategy?: ChildStrategy;
    affectedTasks?: string[];
    affectedCount?: number;
    worktreeKept?: WorktreeDisposalBlockers;
  }>
> {
  try {
    const params = typeof reasonOrParams === 'string' ? { reason: reasonOrParams } : reasonOrParams;
    const result = await coreTaskCancel(projectRoot, taskId, params);
    return engineSuccess(result);
  } catch (err: unknown) {
    // T9838: distinguish "task missing" from "task exists but cannot be
    // cancelled" from underlying engine/DB failures. Prior to this fix
    // every error mapped to E_NOT_FOUND, including T877_INVARIANT_VIOLATION
    // and E_CANNOT_CANCEL — masking real bugs as missing tasks.
    // T9940: prefer the real LAFS code when a CleoError bubbles up before
    // applying the legacy string-prefix heuristics for plain Errors.
    const e = err as { message?: string };
    const message = e?.message ?? 'Failed to cancel task';
    if (message.startsWith('E_INVALID_STATE:')) {
      return engineError('E_INVALID_STATE', message.replace(/^E_INVALID_STATE:\s*/, ''), {
        fix: `cleo show ${taskId} --full`,
      });
    }
    if (message.startsWith('E_INVALID_INPUT:')) {
      // @sync-invariant none:input-shape a bad cancel kind or replacement was refused before any write
      return engineError('E_INVALID_INPUT', message.replace(/^E_INVALID_INPUT:\s*/, ''), {
        fix: `cleo cancel ${taskId} --kind <kind>`,
      });
    }
    // T14300: the re-wrap carries a runnable CLI fix and the alternatives.
    if (message.startsWith('E_HAS_CHILDREN:')) {
      return engineError('E_HAS_CHILDREN', message.replace(/^E_HAS_CHILDREN:\s*/, ''), {
        fix: `cleo cancel ${taskId} --children cascade`,
        alternatives: [
          { action: 'cancel the subtree', command: `cleo cancel ${taskId} --children cascade` },
          {
            action: 'move the children under another epic first',
            command: `cleo cancel ${taskId} --children reparent --to <epicId>`,
          },
        ],
      });
    }
    if (message.startsWith('E_CASCADE_THRESHOLD_EXCEEDED:')) {
      return engineError(
        'E_CASCADE_THRESHOLD_EXCEEDED',
        message.replace(/^E_CASCADE_THRESHOLD_EXCEEDED:\s*/, ''),
        {
          fix: `cleo cancel ${taskId} --children cascade --force`,
          alternatives: [
            {
              action: 'waive the threshold (audited)',
              command: `cleo cancel ${taskId} --children cascade --force`,
            },
            {
              action: 'move the children under another epic instead',
              command: `cleo cancel ${taskId} --children reparent --to <epicId>`,
            },
          ],
        },
      );
    }
    if (message.startsWith('E_CASCADE_DISABLED:')) {
      return engineError('E_CASCADE_DISABLED', message.replace(/^E_CASCADE_DISABLED:\s*/, ''), {
        fix: `cleo cancel ${taskId} --children reparent --to <epicId>`,
      });
    }
    if (message.startsWith('E_INVALID_STRATEGY:')) {
      return engineError('E_INVALID_STRATEGY', message.replace(/^E_INVALID_STRATEGY:\s*/, ''), {
        fix: `cleo cancel ${taskId} --children cascade`,
      });
    }
    if (message.startsWith('E_REPARENT_TARGET_REQUIRED:')) {
      return engineError(
        'E_REPARENT_TARGET_REQUIRED',
        message.replace(/^E_REPARENT_TARGET_REQUIRED:\s*/, ''),
        { fix: `cleo cancel ${taskId} --children reparent --to <epicId>` },
      );
    }
    if (message.includes(' not found')) {
      return engineError('E_NOT_FOUND', message, {
        fix: 'cleo find "<title words>" --include-archive',
      });
    }
    // T14217: a failed store write surfaces its SQLite cause, not a ~15 KB SQL echo.
    const storeFailure = boundedStoreWriteFailure(err);
    if (storeFailure) {
      // @sync-invariant none:input-shape the cancel transaction already rolled back; this only re-words the failure
      return engineError('E_INTERNAL', storeFailure.message, {
        fix: 'cleo doctor type-matrix',
        details: storeFailure.details,
      });
    }
    return cleoErrorToEngineResult(err, 'E_INTERNAL', message);
  }
}
