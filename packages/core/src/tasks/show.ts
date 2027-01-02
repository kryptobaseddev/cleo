/**
 * Show full task details by ID.
 * @task T4460
 * @epic T4454
 */

import type {
  PlanChange,
  Task,
  TaskRecord,
  TaskRecordGoalMove,
  TaskRecordRelationCounts,
  TaskRef,
  TaskRunbook,
  TaskShowAttachmentEntry,
  TaskShowRelationsEntry,
  TasksShowParams,
  TasksShowResult,
  TaskView,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { getLifecycleStatus } from '../lifecycle/status.js';
import type { NextDirectives } from '../mvi-helpers.js';
import { taskShowNext } from '../mvi-helpers.js';
import { pushWarning } from '../output.js';
import { resolveCleoDir, resolveOrCwd } from '../paths.js';
import { createAttachmentStore } from '../store/attachment-store.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  findHeldTask,
  openTaskConflicts,
  renumberedTask,
  SyncHeldError,
} from '../store/sync/held.js';
import { computeTaskView } from './compute-task-view.js';
import { type LifecycleStageEntry, taskToRecord } from './engine-converters.js';

/**
 * Hydrated acceptance criterion row surfaced by `cleo show --verbose`.
 *
 * Surfaces the stable UUID (the binding target for `satisfies:<acId>`
 * evidence atoms in T10503), the human-friendly `AC<ordinal>` alias, and
 * the canonical text. Reads from `task_acceptance_criteria` (T10502) —
 * NOT the legacy `tasks.acceptance` JSON string.
 *
 * @task T10508
 * @epic T10381
 */
export interface AcDetail {
  /** Stable UUID-shaped identifier, immutable for the AC's lifetime (legacy v4 or deterministic v5-shaped). */
  id: string;
  /** Display alias derived from ordinal — `AC1`, `AC2`, etc. */
  alias: string;
  /** 1-based ordinal — never reused per task (gaps remain on shrink). */
  ordinal: number;
  /** The AC statement text. Structured gates round-trip as JSON. */
  text: string;
}

/** Enriched task with hierarchy info. */
export interface TaskDetail extends Task {
  children?: string[];
  dependencyStatus?: TaskRef[];
  unresolvedDeps?: TaskRef[];
  dependents?: string[];
  hierarchyPath?: string[];
  isArchived?: boolean;
  /**
   * Acceptance-criterion rows hydrated from `task_acceptance_criteria`.
   * Present when the table contains AC rows for the task (post-T10508
   * dual-write or T10505 backfill). Coexists with the legacy
   * `acceptance` string field — readers should prefer `acRows` when
   * present and fall back to `acceptance` otherwise.
   * @task T10508
   */
  acRows?: AcDetail[];
  /** Compact counts for relations and docs surfaced on default MVI projection. */
  relationCounts?: TaskRecordRelationCounts;
  /** Progressive disclosure directives for follow-up operations. */
  _next?: NextDirectives;
}

/**
 * Canonical task ID format — uppercase `T` followed by one or more digits.
 *
 * Dispatch-layer sanitization (`sanitizeTaskId`) normalises loose inputs like
 * `t1234` or bare digits before they reach core, so this defensive check
 * targets direct in-process callers (tests, future SDK consumers) where
 * malformed IDs like `T932EP`, `T-foo`, or `TASKABC` would otherwise fall
 * through to a DB miss and surface as a confusing `Task not found`.
 *
 * @task T10109
 */
const CANONICAL_TASK_ID_PATTERN = /^T\d+$/;

/**
 * Get a task by ID with enriched details.
 * Checks active tasks first, then archive if not found.
 * @task T4460
 * @task T10109 — defensive format validation; rejects malformed IDs with
 *               `INVALID_INPUT` instead of silently falling through to a
 *               `NOT_FOUND` DB miss (or worse, a KeyError downstream).
 */
export async function showTask(
  taskId: string,
  cwd?: string,
  accessor?: DataAccessor,
): Promise<TaskDetail> {
  if (!taskId) {
    throw new CleoError(ExitCode.INVALID_INPUT, 'Task ID is required', {
      fix: 'cleo show T###',
      details: { field: 'taskId' },
    });
  }

  if (!CANONICAL_TASK_ID_PATTERN.test(taskId)) {
    throw new CleoError(ExitCode.INVALID_INPUT, `Invalid task ID format: ${taskId}`, {
      fix: 'Use format T followed by digits (e.g., T1234)',
      details: { field: 'taskId', value: taskId, pattern: '^T\\d+$' },
    });
  }

  const acc = accessor ?? (await getTaskAccessor(cwd));

  // First, try to find in active tasks via targeted query
  let task = await acc.loadSingleTask(taskId);
  let isArchived = false;

  // If not found in active tasks, check the archive
  if (!task) {
    const archive = await acc.loadArchive();
    if (archive) {
      task = archive.archivedTasks.find((t) => t.id === taskId) ?? null;
      if (task) {
        isArchived = true;
      }
    }
  }

  if (!task) {
    // A local insert a sync rebase holds is not missing (§3.5 Rule 5).
    const held = await findHeldTask(taskId, cwd);
    // @sync-invariant none:local-only a read of this store's own held rebase state; nothing is written
    if (held) throw new SyncHeldError(taskId, held);
    const [deleted] = await openTaskConflicts(taskId, cwd);
    if (deleted) {
      pushWarning({
        // @sync-invariant none:local-only advisory read-path warning; show writes nothing
        code: 'W_SYNC_CONFLICT',
        severity: 'warn',
        message: `${taskId} was ${deleted}`,
      });
    }
    throw new CleoError(ExitCode.NOT_FOUND, `Task not found: ${taskId}`, {
      fix: `Use 'cleo find "${taskId}"' to search for similar IDs`,
      alternatives: [
        { action: 'Search for task', command: `cleo find "${taskId}"` },
        { action: 'List all tasks', command: 'cleo list' },
      ],
    });
  }

  const renumbered = await renumberedTask(taskId, cwd);
  if (renumbered !== null) {
    pushWarning({
      // @sync-invariant none:local-only advisory read-path warning; show writes nothing
      code: 'W_TASK_RENUMBERED',
      severity: 'warn',
      message: `Two devices had both used ${taskId}: the other task is now ${renumbered}.`,
    });
  }

  // This device's own task of that number, taken out by a sync until it gets a new one.
  const held = await findHeldTask(taskId, cwd);
  if (held) {
    pushWarning({
      // @sync-invariant none:local-only advisory read-path warning; show writes nothing
      code: 'W_TASK_HELD',
      severity: 'warn',
      message: `This device also made a task ${taskId}, "${String(held.values.title ?? '')}". Sync holds it until it gets a new number; nothing is lost. Run cleo cloud sync.`,
    });
  }

  for (const conflict of await openTaskConflicts(taskId, cwd)) {
    pushWarning({
      // @sync-invariant none:local-only advisory read-path warning; show writes nothing
      code: 'W_SYNC_CONFLICT',
      severity: 'warn',
      message: `${taskId} has an open sync conflict. ${conflict}`,
    });
  }

  const detail: TaskDetail = { ...task, isArchived };

  // T10508 — hydrate AC rows from the new task_acceptance_criteria table.
  // Surfaced alongside the legacy `acceptance` string for dual-read.
  // Surface zero rows as undefined so JSON output stays clean for tasks
  // that haven't been backfilled yet.
  try {
    const acRows = await acc.getAcRows(taskId);
    if (acRows.length > 0) {
      detail.acRows = acRows.map((row) => ({
        id: row.id,
        alias: `AC${row.ordinal}`,
        ordinal: row.ordinal,
        text: row.text,
      }));
    }
  } catch {
    // AC table read is best-effort — never block `cleo show` if the
    // table is missing (e.g. legacy DB pre-T10502 migration).
  }

  // Add children (only check active tasks, archived tasks don't have active children)
  if (!isArchived) {
    const children = await acc.getChildren(taskId);
    if (children.length > 0) {
      detail.children = children.map((c) => c.id);
    }

    // Add dependency status
    if (task.depends?.length) {
      const depTasks = await acc.loadTasks(task.depends);
      const { isReadinessDependencySatisfied } = await import('./dependency-check.js');
      detail.dependencyStatus = task.depends.map((depId) => {
        const dep = depTasks.find((t) => t.id === depId);
        return {
          id: depId,
          status: dep?.status ?? 'unknown',
          title: dep?.title ?? 'Unknown task',
        };
      });

      // Execution blockers retain cancelled and missing prerequisite evidence.
      const unresolved = detail.dependencyStatus.filter(
        (dependency) => !isReadinessDependencySatisfied(dependency.status),
      );
      if (unresolved.length > 0) {
        detail.unresolvedDeps = unresolved;
      }
    }

    // Add dependents: tasks that depend on this one
    const dependentTasks = await acc.getDependents(taskId);
    if (dependentTasks.length > 0) {
      detail.dependents = dependentTasks.map((t) => t.id);
    }

    // Build hierarchy path via recursive ancestor chain (root-first, then append self)
    const ancestors = await acc.getAncestorChain(taskId);
    if (ancestors.length > 0) {
      detail.hierarchyPath = [...ancestors.map((t) => t.id), taskId];
    }
  }

  detail._next = taskShowNext(taskId);

  return detail;
}

/**
 * Fetch docs attachments linked to a task and project them into the public
 * `tasks.show` result shape.
 *
 * This lives in Core so the CLI/dispatch layer can remain a thin operation
 * wrapper with no direct store imports.
 *
 * @task T10612
 */
async function fetchTaskAttachmentsForShow(
  projectRoot: string,
  taskId: string,
): Promise<TaskShowAttachmentEntry[]> {
  try {
    const store = createAttachmentStore();
    const metas = await store.listByOwner('task', taskId, projectRoot);
    const entries: TaskShowAttachmentEntry[] = [];
    for (const meta of metas) {
      const extras = await store.getExtras(meta.id, projectRoot);
      entries.push({
        attachmentId: meta.id,
        kind: meta.attachment.kind,
        ...(extras?.slug != null ? { slug: extras.slug } : {}),
        ...(extras?.type != null ? { type: extras.type as TaskShowAttachmentEntry['type'] } : {}),
      });
    }
    return entries;
  } catch {
    // Attachment metadata is optional context. A missing docs DB must never make
    // `cleo show` fail.
    return [];
  }
}

function buildRelationCounts(
  detail: TaskDetail,
  attachments: readonly TaskShowAttachmentEntry[],
): TaskRecordRelationCounts {
  return {
    depends: detail.depends?.length ?? 0,
    blockedBy: detail.blockedBy ? 1 : 0,
    relates: detail.relates?.length ?? 0,
    children: detail.children?.length ?? 0,
    docs: attachments.length,
  };
}

function buildExpandedRelations(
  detail: TaskDetail,
  attachments: readonly TaskShowAttachmentEntry[],
): TaskShowRelationsEntry {
  return {
    depends: detail.depends ?? [],
    blockedBy: detail.blockedBy ? [detail.blockedBy] : [],
    relates:
      detail.relates?.map((relation) => ({
        taskId: relation.taskId,
        type: relation.type,
        ...(relation.reason ? { reason: relation.reason } : {}),
      })) ?? [],
    children: detail.children ?? [],
    docs: attachments.map((attachment) => ({
      attachmentId: attachment.attachmentId,
      kind: attachment.kind,
      ...(attachment.slug != null ? { slug: attachment.slug } : {}),
      ...(attachment.type != null ? { type: attachment.type } : {}),
    })),
  };
}

/**
 * Every goal for a task that a split or combine made or ended, the oldest first (T16624).
 * Ended ones are in it: they say what they became. A run has a row per folder it was in, such
 * as an archive or a second checkout; the one that went furthest speaks.
 */
async function fetchGoalMoves(projectRoot: string, taskId: string): Promise<TaskRecordGoalMove[]> {
  try {
    const { getNativeTasksDb } = await import('../store/sqlite.js');
    const rows = getNativeTasksDb(projectRoot)
      ?.prepare(
        `SELECT json_extract(goal_kind, '$.slug') AS goal, iif(json_extract(run, '$.ended') IS NULL, json_extract(run, '$.status'), 'ended') AS status,
                json_extract(run, '$.from') AS origins, json_extract(run, '$.became') AS successors,
                max(json_extract(run, '$.engineRevision') * 2 + (json_extract(run, '$.ended') IS NOT NULL))
           FROM tasks_goal
          WHERE json_extract(goal_kind, '$.kind') = 'contract'
            AND (json_extract(run, '$.from') IS NOT NULL OR json_extract(run, '$.became') IS NOT NULL)
            AND EXISTS (SELECT 1 FROM json_each(goal_kind, '$.tasks') WHERE value = ?)
          GROUP BY goal, json_extract(goal_kind, '$.runId')
          ORDER BY created_at, goal`,
      )
      .all(taskId);
    return (rows ?? []).map(({ goal, status, origins, successors }) => ({
      goal: String(goal),
      status: String(status),
      ...(origins !== null && { from: JSON.parse(String(origins)) }),
      ...(successors !== null && { became: JSON.parse(String(successors)) }),
    }));
  } catch {
    // The task is shown either way; cleo goal status names a store that cannot be read.
    return [];
  }
}

async function taskToShowRecord(
  projectRoot: string,
  detail: TaskDetail,
  attachments?: readonly TaskShowAttachmentEntry[],
): Promise<TaskRecord> {
  const attachmentList = attachments ?? (await fetchTaskAttachmentsForShow(projectRoot, detail.id));
  const record = taskToRecord(detail);
  record.relationCounts = buildRelationCounts(detail, attachmentList);
  const goalMoves = await fetchGoalMoves(projectRoot, detail.id);
  if (goalMoves.length > 0) record.goalMoves = goalMoves;
  return record;
}

// ---------------------------------------------------------------------------
// EngineResult-returning wrappers (T1568 / ADR-057 / ADR-058)
// These wrappers allow the dispatch layer to import from @cleocode/core/internal
// instead of task-engine.ts. Each function has identical semantics to its
// counterpart in task-engine.ts.
// ---------------------------------------------------------------------------

/**
 * Convert a caught error to an EngineResult failure.
 *
 * T9940: replaces the prior numeric-code heuristic (code===4 → E_NOT_FOUND,
 * code===2 → E_INVALID_INPUT) with the canonical CleoError → LAFS code path.
 * CleoError instances surface their full LAFS code via `toLAFSError()`
 * (`E_CLEO_NOT_FOUND`, `E_CLEO_VALIDATION`, etc.); non-CleoErrors fall
 * through to the supplied `fallbackCode`. This eliminates the silent
 * blanket-label of `E_NOT_INITIALIZED` for every status-transition and
 * DB-invariant violation that bubbled out of `showTask`.
 *
 * @task T9940
 * @epic T9862
 */
function caughtToEngineError<T>(
  err: unknown,
  fallbackCode: string,
  fallbackMsg: string,
): EngineResult<T> {
  return cleoErrorToEngineResult<T>(err, fallbackCode, fallbackMsg);
}

const MAX_RECENT_NOTES = 20;

/**
 * Operation-shaped `tasks.show` wrapper used by dispatch.
 *
 * Handles the query-mode switches (`history`) and enriches the
 * standard show envelope with attachments and AC rows entirely inside Core.
 * Dispatch should only call this function and wrap its EngineResult.
 *
 * @task T10612
 */
export async function taskShowOperation(
  projectRoot: string,
  params: TasksShowParams,
): Promise<EngineResult<TasksShowResult | { task: TaskRecord; history?: LifecycleStageEntry[] }>> {
  const { recentNotes, beforeNote } = params;
  if (recentNotes === undefined && beforeNote === undefined) {
    return readTaskForShow(projectRoot, params);
  }
  if (
    recentNotes === undefined ||
    !Number.isSafeInteger(recentNotes) ||
    recentNotes < 1 ||
    recentNotes > MAX_RECENT_NOTES ||
    (beforeNote !== undefined && (!Number.isSafeInteger(beforeNote) || beforeNote < 1))
  ) {
    // @sync-invariant none:input-shape page size and position are query arguments
    return engineError('E_VALIDATION', 'Invalid task note page', {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: 'Use recentNotes from 1 to 20 and optionally pass nextBeforeNote as beforeNote.',
    });
  }

  const result = await readTaskForShow(projectRoot, params);
  if (!result.success) return result;
  const { task } = result.data;
  const notes = task.notes ?? [];
  const end = beforeNote ?? notes.length;
  if (end > notes.length) {
    // @sync-invariant none:local-only read cursor beyond this snapshot, no state change
    return engineError('E_VALIDATION', 'beforeNote exceeds the current note count', {
      exitCode: ExitCode.VALIDATION_ERROR,
      fix: 'Restart with recentNotes and omit beforeNote.',
    });
  }

  // Count from the start so a concurrent append cannot shift an older page.
  // Keep task.notes intact for --full and --field, including conflicting evidence.
  const start = Math.max(0, end - recentNotes);
  const count = notes.length - end;
  // Pin the next contiguous range too. An append between reads must not move
  // its start past the first correction or cause the old page to repeat.
  const size = Math.min(count, MAX_RECENT_NOTES);
  task.notePage = {
    items: notes.slice(start, end),
    total: notes.length,
    nextBeforeNote: start || null,
    ...(count > 0 && {
      newer: { count, params: { taskId: task.id, recentNotes: size, beforeNote: end + size } },
    }),
  };
  return result;
}

async function readTaskForShow(
  projectRoot: string,
  params: TasksShowParams,
): Promise<EngineResult<TasksShowResult | { task: TaskRecord; history?: LifecycleStageEntry[] }>> {
  if (params.history) {
    return taskShowWithHistory(projectRoot, params.taskId, true);
  }

  try {
    const accessor = await getTaskAccessor(projectRoot);
    const [detail, attachments] = await Promise.all([
      showTask(params.taskId, projectRoot, accessor),
      fetchTaskAttachmentsForShow(projectRoot, params.taskId),
    ]);
    const view = await computeTaskView(params.taskId, accessor);
    const task = await taskToShowRecord(projectRoot, detail, attachments);
    await noteRecoveredLegacyTasks(projectRoot, params.taskId);
    await noteStaleGates(projectRoot, detail);
    const runbook = await readShowRunbook(projectRoot, params.taskId, attachments);
    const planChange = await readShowPlanChange(projectRoot, params.taskId, attachments);
    return engineSuccess({
      task,
      view,
      attachments,
      ...(planChange !== null ? { planChange } : {}),
      ...(runbook !== null ? { runbook } : {}),
      ...(params.relations ? { relations: buildExpandedRelations(detail, attachments) } : {}),
      ...(detail.acRows != null && detail.acRows.length > 0 ? { acRows: detail.acRows } : {}),
    });
  } catch (err: unknown) {
    return caughtToEngineError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Read the task's runbook (T15039) when one of its docs is a runbook. The
 * docs read model loads only then, so a plain show keeps its startup budget
 * (gate 39). A runbook that cannot be read is left out and recorded as a
 * `W_RUNBOOK_UNREADABLE` warning (focus records the same failure in its
 * `sourceDiagnostics.runbook`): the task is shown either way, and its
 * attachments still name the runbook doc.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId - The task being shown.
 * @param attachments - The task's attachments.
 * @returns The runbook, or `null` when the task has none or it could not be read.
 * @task T15039
 */
export async function readShowRunbook(
  projectRoot: string,
  taskId: string,
  attachments: readonly TaskShowAttachmentEntry[],
): Promise<TaskRunbook | null> {
  if (!attachments.some((a) => a.type === 'runbook')) return null;
  try {
    const { readTaskRunbook } = await import('../docs/runbook.js');
    return await readTaskRunbook(projectRoot, taskId);
  } catch (error) {
    const { pushWarning } = await import('../output.js');
    pushWarning({
      // @sync-invariant none:input-shape an advisory note on a read; it refuses nothing
      code: 'W_RUNBOOK_UNREADABLE',
      message:
        `${taskId} has a runbook doc that could not be read (${error instanceof Error ? error.message : String(error)}); ` +
        'it is left out of this show. Its attachments list names it; cleo docs fetch <slug> --content reads it.',
    });
    return null;
  }
}

/** Whether the task's plan was edited after its goal started (T16617); loads only for a task with a plan. */
async function readShowPlanChange(
  projectRoot: string,
  taskId: string,
  attachments: readonly TaskShowAttachmentEntry[],
): Promise<PlanChange | null> {
  if (!attachments.some((a) => a.type === 'plan')) return null;
  const { checkedPlanChange, taskPlanChange } = await import('../plan/change.js');
  return (await checkedPlanChange(() => taskPlanChange(projectRoot, taskId))).change;
}

/**
 * Warn about each recorded gate whose evidence no longer stands (T14037),
 * judged by the local rules `cleo complete` applies ({@link gateStaleness},
 * offline: atom re-validation and a moved tree, never a `gh` merge lookup), so
 * the read says so before complete refuses. The checks load only for a task
 * with a recorded passed gate, so a plain show keeps its startup budget
 * (gate 39). Advisory: the task is shown either way.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param task - The task being shown.
 */
async function noteStaleGates(projectRoot: string, task: TaskDetail): Promise<void> {
  if (task.isArchived || task.status === 'done' || !hasRecordedPass(task)) return;
  try {
    const { gateStaleness } = await import('./gate-staleness.js');
    const stale = await gateStaleness(task, projectRoot, undefined, { offline: true });
    if (stale.length === 0) return;
    const { pushWarning } = await import('../output.js');
    for (const s of stale) {
      pushWarning({
        // @sync-invariant none:input-shape an advisory note on a read; it refuses nothing
        code: 'W_GATE_STALE',
        message:
          `${s.gate} is recorded as passed but its evidence no longer stands: ${s.reason}. ` +
          `cleo complete would refuse it; cleo done ${task.id} --plan gives the full verdict ` +
          '(including the merge state) and names what to re-record.',
      });
    }
  } catch {
    // Advisory only: the task itself is shown either way.
  }
}

/** Whether any gate of `task` is recorded as passed with evidence behind it. */
function hasRecordedPass(task: Task): boolean {
  const { gates, evidence } = task.verification ?? {};
  if (!gates || !evidence) return false;
  const passed = new Set(
    Object.entries(gates).flatMap(([gate, ok]) => (ok === true ? [gate] : [])),
  );
  return Object.entries(evidence).some(([gate, ev]) => ev !== undefined && passed.has(gate));
}

/**
 * When `taskId` also named a legacy task that `cleo doctor superseded-store
 * --reconcile` recovered under a new id (T13183), say where it went: the id
 * shows the live task, and the legacy one carries another id now.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId - The id being shown.
 */
async function noteRecoveredLegacyTasks(projectRoot: string, taskId: string): Promise<void> {
  try {
    const { priorRecoveries, recoveryStands } = await import('../store/exodus/prior-recoveries.js');
    const recorded = priorRecoveries(resolveCleoDir(projectRoot)).filter(
      (r) => r.legacyId === taskId,
    );
    if (recorded.length === 0) return;
    // Only a record whose task still stands: never point at a deleted or
    // renamed id (review LOW-2).
    const { getNativeTasksDb } = await import('../store/sqlite.js');
    const db = getNativeTasksDb(projectRoot);
    if (!db) return;
    const recovered = recorded.filter((r) => recoveryStands(db, r));
    if (recovered.length === 0) return;
    const { pushWarning } = await import('../output.js');
    for (const newId of new Set(recovered.map((r) => r.newId))) {
      pushWarning({
        // @sync-invariant none:input-shape an advisory note on a read; it refuses nothing
        code: 'W_LEGACY_ID_RECOVERED',
        message:
          `${taskId} also named a legacy task, which \`cleo doctor superseded-store --reconcile\` ` +
          `recovered as ${newId}; \`cleo show ${newId}\` shows it.`,
      });
    }
  } catch {
    // Advisory only: the task itself is shown either way.
  }
}

/**
 * Get a single task by ID, wrapped in EngineResult.
 *
 * Fetches the full task record and computes the canonical TaskView.
 *
 * @param projectRoot - Absolute path to the project root
 * @param taskId - Task identifier (e.g. "T001")
 * @returns EngineResult containing the task record and canonical view
 *
 * @task T1568
 * @epic T1566
 */
export async function taskShow(
  projectRoot: string,
  taskId: string,
): Promise<EngineResult<{ task: TaskRecord; view: TaskView | null }>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const detail = await showTask(taskId, projectRoot, accessor);
    const view = await computeTaskView(taskId, accessor);
    return engineSuccess({ task: await taskToShowRecord(projectRoot, detail), view });
  } catch (err: unknown) {
    return caughtToEngineError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Get a single task by ID, optionally including its lifecycle stage history.
 *
 * @param projectRoot - Absolute path to the project root
 * @param taskId - Task identifier (e.g. "T042")
 * @param includeHistory - When true, append lifecycle stage array
 * @returns EngineResult containing the task record and optional history
 *
 * @task T1568
 * @epic T1566
 */
export async function taskShowWithHistory(
  projectRoot: string,
  taskId: string,
  includeHistory: boolean,
): Promise<EngineResult<{ task: TaskRecord; history?: LifecycleStageEntry[] }>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const detail = await showTask(taskId, projectRoot, accessor);
    const task = await taskToShowRecord(projectRoot, detail);

    if (!includeHistory) {
      return engineSuccess({ task });
    }

    let history: LifecycleStageEntry[] = [];
    try {
      const status = await getLifecycleStatus(resolveOrCwd(projectRoot), { taskId });
      history = status.stages.map(
        (s): LifecycleStageEntry => ({
          stage: s.stage,
          status: (s.status as LifecycleStageEntry['status']) ?? 'not_started',
          startedAt: null,
          completedAt: s.completedAt ?? null,
          outputFile: s.outputFile ?? null,
        }),
      );
    } catch {
      history = [];
    }

    return engineSuccess({ task, history });
  } catch (err: unknown) {
    return caughtToEngineError(err, 'E_NOT_INITIALIZED', 'Task database not initialized');
  }
}

/**
 * Check if a task exists.
 *
 * Returns `{ exists: true }` if the task is found, `{ exists: false }` otherwise.
 * Never fails — catches all errors and returns false.
 *
 * @param projectRoot - Absolute path to the project root
 * @param taskId - Task identifier to check
 * @returns EngineResult with exists flag and the queried taskId
 *
 * @task T1568
 * @epic T1566
 */
export async function taskExists(
  projectRoot: string,
  taskId: string,
): Promise<EngineResult<{ exists: boolean; taskId: string }>> {
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const exists = await accessor.taskExists(taskId);
    return engineSuccess({ exists, taskId });
  } catch {
    return engineSuccess({ exists: false, taskId });
  }
}
