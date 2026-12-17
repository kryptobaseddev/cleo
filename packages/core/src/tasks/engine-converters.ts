/**
 * Task Engine Converters — Core Task Record Conversion Utilities
 *
 * Provides converter functions that map between the core Task domain type
 * and the backward-compatible TaskRecord format used by the dispatch layer,
 * as well as interface types for lifecycle history entries.
 *
 * Moved from packages/cleo/src/dispatch/engines/task-engine.ts as part of
 * the T1566 engine-migration epic (ADR-057, ADR-058).
 *
 * @task T1568
 * @epic T1566
 * @adr ADR-057
 * @adr ADR-058
 */

import type {
  Task,
  TaskRecord,
  TaskRecordRelation,
  TaskRecordRelationCounts,
} from '@cleocode/contracts';

/**
 * A single lifecycle stage transition entry returned by taskShowWithHistory.
 * Maps the `getLifecycleStatus` stage shape into a stable, typed record.
 *
 * @task T1568
 * @epic T1566
 */
export interface LifecycleStageEntry {
  /** Canonical stage name (e.g. "research", "implementation"). */
  stage: string;
  /** Current status of this stage. */
  status: 'not_started' | 'in_progress' | 'completed' | 'skipped' | 'failed';
  /** ISO timestamp when the stage was started, or null. */
  startedAt: string | null;
  /** ISO timestamp when the stage was completed, or null. */
  completedAt: string | null;
  /** Output file path recorded for this stage, or null. */
  outputFile: string | null;
}

/**
 * Convert a core Task to a TaskRecord for backward compatibility.
 * TaskRecord has string-typed status/priority; Task has union types.
 *
 * @param task - The core Task domain object to convert
 * @returns TaskRecord compatible with the dispatch layer's response format
 * @remarks Acceptance preserves the shared text/gate union. Nested gate payloads are
 * copied so rendering or response consumers cannot mutate the source task.
 * @example
 * ```typescript
 * const record = taskToRecord(task);
 * // record.acceptance retains typed requirement gates alongside literal text.
 * ```
 *
 * @task T1568
 * @epic T1566
 */
export function taskToRecord(task: Task): TaskRecord {
  // Task union-typed fields (status, priority, origin, etc.) widen to string in TaskRecord.
  // Some fields have structural mismatches (blockedBy: string vs string[], etc.)
  // so we explicitly map each field rather than relying on spread.
  const relates: TaskRecordRelation[] | undefined = task.relates?.map((r) => ({
    taskId: r.taskId,
    type: r.type,
    ...(r.reason && { reason: r.reason }),
  }));
  const relationCounts = (task as Task & { relationCounts?: TaskRecordRelationCounts })
    .relationCounts;
  return {
    id: task.id,
    title: task.title,
    description: task.description ?? '',
    status: task.status,
    priority: task.priority,
    type: task.type,
    phase: task.phase,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt ?? null,
    completedAt: task.completedAt ?? null,
    cancelledAt: task.cancelledAt ?? null,
    parentId: task.parentId,
    position: task.position,
    positionVersion: task.positionVersion,
    depends: task.depends,
    relates,
    files: task.files,
    acceptance: task.acceptance ? structuredClone(task.acceptance) : undefined,
    notes: task.notes,
    labels: task.labels,
    size: task.size ?? null,
    epicLifecycle: task.epicLifecycle ?? null,
    noAutoComplete: task.noAutoComplete ?? null,
    verification: task.verification ? { ...task.verification } : null,
    origin: task.origin ?? null,
    cancellationReason: task.cancellationReason,
    ...(task.cancellationKind ? { cancellationKind: task.cancellationKind } : {}),
    ...(task.replacedBy ? { replacedBy: task.replacedBy } : {}),
    ...(task.waitingOn ? { waitingOn: task.waitingOn } : {}),
    ...(task.waitingFor ? { waitingFor: task.waitingFor } : {}),
    ...(task.waitingUntil ? { waitingUntil: task.waitingUntil } : {}),
    blockedBy: task.blockedBy ? [task.blockedBy] : undefined,
    ...(relationCounts ? { relationCounts } : {}),
    pipelineStage: task.pipelineStage ?? null,
    // T944/T9072: orthogonal axes (kind → DB col 'role')
    kind: task.kind ?? null,
    scope: task.scope ?? null,
    severity: task.severity ?? null,
    // T14165: the lease `cleo claim` wrote, so `cleo show` reads it back.
    ...(task.claim ? { claim: { ...task.claim } } : {}),
  };
}

/**
 * Convert an array of core Tasks to TaskRecords.
 *
 * @param tasks - Array of core Task domain objects to convert
 * @returns Array of TaskRecords compatible with the dispatch layer
 *
 * @task T1568
 * @epic T1566
 */
export function tasksToRecords(tasks: Task[]): TaskRecord[] {
  return tasks.map(taskToRecord);
}
