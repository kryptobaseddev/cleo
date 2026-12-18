/**
 * Shared row <-> domain conversion functions for SQLite store modules.
 *
 * Eliminates duplication across sqlite-data-accessor.ts, tasks-sqlite.ts,
 * and session-store.ts.
 */

import type {
  Session,
  SessionScope,
  SessionStats,
  Task,
  TaskKind,
  TaskPriority,
  TaskScope,
  TaskSeverity,
  TaskSize,
  TaskStatus,
  TaskType,
} from '@cleocode/contracts';
import type * as AcceptanceGateSchema from '@cleocode/contracts/acceptance-gate-schema.js';
import { lazyModule } from '../lib/load-esm-sync.js';
import { safeParseJson, safeParseJsonArray } from './parsers.js';
import type { SessionStatus } from './status-registry.js';
import { claimFromColumns, isLiveClaim } from './task-claim.js';
import type { NewTaskRow, SessionRow, TaskRow } from './tasks-schema.js';

/** The acceptance schemas, loaded (with zod) only for a structured gate item. */
const acceptanceGateSchema = lazyModule<typeof AcceptanceGateSchema>(
  '@cleocode/contracts/acceptance-gate-schema.js',
);

/**
 * Whether one stored item is valid under the canonical `acceptanceItemSchema`
 * union. A string is valid when it is non-blank after trimming (the union's
 * string branch), checked without loading zod; a gate object goes through
 * the schema.
 */
function isStoredAcceptanceItem(item: unknown): boolean {
  if (typeof item === 'string') return item.trim().length > 0;
  return acceptanceGateSchema().acceptanceItemSchema.safeParse(item).success;
}

// Validate with the canonical stored union, but retain the original values.
// Parsing acceptanceItemSchema directly trims strings and strips object keys.
function isStoredAcceptance(value: unknown): value is NonNullable<Task['acceptance']> {
  return Array.isArray(value) && value.every(isStoredAcceptanceItem);
}

/** Read stored acceptance without repairing or normalizing historical evidence. */
function readStoredAcceptance(row: TaskRow): Task['acceptance'] {
  if (row.acceptanceJson === null || row.acceptanceJson === undefined) return undefined;
  let parsed: unknown;
  let cause: unknown;
  try {
    parsed = JSON.parse(row.acceptanceJson);
  } catch (error) {
    cause = error;
  }
  if (cause === undefined && isStoredAcceptance(parsed)) return parsed;
  throw new Error(
    `Invalid stored acceptance for task ${row.id}`,
    cause === undefined ? undefined : { cause },
  );
}

/** The `claim` entry of a task record: `{ claim }` when leased, else `{}` (T12502). */
function claimEntry(row: TaskRow): Pick<Task, 'claim'> {
  const claim = claimFromColumns(row);
  return claim ? { claim } : {};
}

/**
 * The status a task reads with (T14268, owner decision D11230): a task that is
 * not settled or blocked is `active` exactly while it carries a live claim
 * lease, and `pending` otherwise, whatever the column says. Stored `active`
 * is retired: an older peer may still sync it, and it reads by the lease.
 */
function derivedStatus(row: TaskRow): TaskStatus {
  const stored = row.status as TaskStatus;
  if (stored !== 'pending' && stored !== 'active') return stored;
  return isLiveClaim(claimFromColumns(row)) ? 'active' : 'pending';
}

/** Convert a database TaskRow to a domain Task object. */
export function rowToTask(row: TaskRow): Task {
  return {
    id: row.id,
    title: row.title,
    status: derivedStatus(row),
    priority: row.priority as TaskPriority,
    type: (row.type as TaskType) ?? undefined,
    parentId: row.parentId ?? undefined,
    phase: row.phase ?? undefined,
    size: (row.size as TaskSize) ?? undefined,
    position: row.position ?? undefined,
    positionVersion: row.positionVersion ?? undefined,
    description: row.description ?? '',
    labels: safeParseJsonArray(row.labelsJson),
    notes: safeParseJsonArray(row.notesJson),
    // An explicit clear is a canonical empty array, not an omitted mutation.
    acceptance: readStoredAcceptance(row),
    files: safeParseJsonArray(row.filesJson),
    depends: undefined, // Populated separately from task_dependencies
    origin: (row.origin as Task['origin']) ?? undefined,
    blockedBy: row.blockedBy ?? undefined,
    epicLifecycle: (row.epicLifecycle as Task['epicLifecycle']) ?? undefined,
    noAutoComplete: row.noAutoComplete ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? undefined,
    completedAt: row.completedAt ?? undefined,
    cancelledAt: row.cancelledAt ?? undefined,
    cancellationReason: row.cancellationReason ?? undefined,
    cancellationKind: row.cancellationKind ?? undefined,
    replacedBy: row.replacedBy ?? undefined,
    waitingOn: row.waitingOn ?? undefined,
    waitingFor: row.waitingFor ?? undefined,
    waitingUntil: row.waitingUntil ?? undefined,
    verification: row.verificationJson ? safeParseJson(row.verificationJson) : undefined,
    provenance:
      row.createdBy || row.modifiedBy || row.sessionId
        ? {
            createdBy: row.createdBy ?? null,
            modifiedBy: row.modifiedBy ?? null,
            sessionId: row.sessionId ?? null,
          }
        : undefined,
    pipelineStage: row.pipelineStage ?? undefined,
    assignee: row.assignee ?? undefined,
    // T12502: the agent claim lease — read-only here; taskToRow never writes it.
    // Present only when claimed, so an unclaimed task record is unchanged.
    ...claimEntry(row),
    // T944/T9072: orthogonal axes — kind (intent, DB col 'role') and scope (granularity)
    kind: (row.kind as TaskKind) ?? undefined,
    scope: (row.scope as TaskScope) ?? undefined,
    severity: (row.severity as TaskSeverity) ?? undefined,
  };
}

/** Convert a domain Task to a database row for insert/upsert.
 *
 * T877 invariant: when a task has a terminal status but no explicit
 * pipelineStage, derive it so the INSERT satisfies the SQLite trigger
 * `trg_tasks_status_pipeline_insert` (status=done requires
 * pipeline_stage IN (contribution, cancelled); status=cancelled requires
 * pipeline_stage=cancelled). This mirrors the runtime behaviour in
 * complete/cancel-ops and means callers never have to think about the
 * invariant — the canonical converter enforces it.
 */
export function taskToRow(task: Partial<Task> & { id: string }): NewTaskRow {
  // T14268: `active` is derived from the lease on read and never stored.
  const status = task.status === 'active' ? 'pending' : (task.status ?? 'pending');
  let pipelineStage: string | null = task.pipelineStage ?? null;
  if (pipelineStage === null || pipelineStage === undefined) {
    if (status === 'done') pipelineStage = 'contribution';
    else if (status === 'cancelled') pipelineStage = 'cancelled';
  }

  return {
    id: task.id,
    title: task.title ?? '',
    description: task.description ?? null,
    status,
    priority: task.priority ?? 'medium',
    type: task.type ?? null,
    parentId: task.parentId ?? null,
    phase: task.phase ?? null,
    size: task.size ?? null,
    position: task.position ?? null,
    positionVersion: task.positionVersion ?? 0,
    labelsJson: task.labels ? JSON.stringify(task.labels) : '[]',
    notesJson: task.notes ? JSON.stringify(task.notes) : '[]',
    acceptanceJson: task.acceptance ? JSON.stringify(task.acceptance) : '[]',
    filesJson: task.files ? JSON.stringify(task.files) : '[]',
    origin: task.origin ?? null,
    blockedBy: task.blockedBy ?? null,
    epicLifecycle: task.epicLifecycle ?? null,
    noAutoComplete: task.noAutoComplete ?? null,
    createdAt: task.createdAt ?? new Date().toISOString(),
    updatedAt: task.updatedAt ?? null,
    completedAt: task.completedAt ?? null,
    cancelledAt: task.cancelledAt ?? null,
    cancellationReason: task.cancellationReason ?? null,
    cancellationKind: task.cancellationKind ?? null,
    replacedBy: task.replacedBy ?? null,
    waitingOn: task.waitingOn ?? null,
    waitingFor: task.waitingFor ?? null,
    waitingUntil: task.waitingUntil ?? null,
    verificationJson: task.verification ? JSON.stringify(task.verification) : null,
    createdBy: task.provenance?.createdBy ?? null,
    modifiedBy: task.provenance?.modifiedBy ?? null,
    sessionId: task.provenance?.sessionId ?? null,
    pipelineStage,
    assignee: task.assignee ?? null,
    // T944/T9072: orthogonal axes — use undefined so Drizzle applies the column default
    kind: task.kind ?? undefined,
    scope: task.scope ?? undefined,
    severity: task.severity,
  };
}

/** Convert a domain Task to a row suitable for archived tasks. */
export function archivedTaskToRow(task: Task): NewTaskRow {
  const row = taskToRow(task);
  row.status = 'archived';
  if (!(row as Record<string, unknown>)['archivedAt']) {
    (row as Record<string, unknown>)['archivedAt'] = task.completedAt ?? new Date().toISOString();
  }
  return row;
}

/** Convert a SessionRow to a domain Session. */
export function rowToSession(row: SessionRow): Session {
  const taskWork = {
    taskId: row.currentTask ?? null,
    setAt: row.taskStartedAt ?? null,
  };
  return {
    id: row.id,
    name: row.name,
    status: row.status as SessionStatus,
    scope: (safeParseJson<SessionScope>(row.scopeJson) ?? { type: 'global' }) as SessionScope,
    taskWork,
    startedAt: row.startedAt,
    endedAt: row.endedAt ?? undefined,
    agent: row.agent ?? undefined,
    notes: safeParseJsonArray(row.notesJson),
    tasksCompleted: safeParseJsonArray(row.tasksCompletedJson),
    tasksCreated: safeParseJsonArray(row.tasksCreatedJson),
    handoffJson: row.handoffJson ?? null,
    // Session chain fields (T4959)
    previousSessionId: row.previousSessionId ?? null,
    nextSessionId: row.nextSessionId ?? null,
    // Fork-tree parent edge (T11639)
    parentSessionId: row.parentSessionId ?? null,
    // Trusted spawn edge (T12502) — read-only: upsertSession never writes it.
    spawnedBySessionId: row.spawnedBySessionId ?? null,
    agentIdentifier: row.agentIdentifier ?? null,
    handoffConsumedAt: row.handoffConsumedAt ?? null,
    handoffConsumedBy: row.handoffConsumedBy ?? null,
    debriefJson: row.debriefJson ?? null,
    // Session stats fields
    stats: row.statsJson ? safeParseJson<SessionStats>(row.statsJson) : undefined,
    resumeCount: row.resumeCount ?? undefined,
    gradeMode: row.gradeMode ? Boolean(row.gradeMode) : undefined,
    // T9975 — per-agent session isolation fields
    agentHandle: row.agentHandle ?? null,
    scopeKind: row.scopeKind ?? null,
    scopeId: row.scopeId ?? null,
    lastActivity: row.lastActivity ?? null,
    // T14327 — read-only here: written only by setSessionInjectionVersion.
    injectionVersion: row.injectionVersion ?? null,
  };
}
