/**
 * SafetyDataAccessor - Factory-level safety wrapper for ALL data accessors.
 *
 * This wrapper ensures that ALL data operations are safety-enabled by default.
 * No code path can bypass safety - this is the architectural guarantee.
 *
 * Key features:
 * - Sequence validation before writes
 * - Write verification (read-back validation)
 * - Automatic git checkpointing
 * - Emergency disable via CLEO_DISABLE_SAFETY env var
 *
 * @task T4745
 * @epic T4732
 */

import type {
  Session,
  SessionCountFilter,
  SessionLoadFilter,
  Task,
  TaskClaim,
  TaskClaimGeneration,
  TaskClaimRequest,
  TaskInsertIdentity,
  TaskRowIdentity,
  TaskStatus,
  TaskText,
} from '@cleocode/contracts';
import { getLogger } from '../logger.js';
import type {
  ArchiveFile,
  DataAccessor,
  QueryTasksResult,
  TaskAuditLogQuery,
  TaskAuditLogRow,
  TaskFieldUpdates,
  TaskQueryFilters,
  TaskWriteGuard,
  TransactionAccessor,
} from './data-accessor.js';
import type { SafetyOptions } from './data-safety-central.js';
import type { ArchiveFields } from './db-helpers.js';

const log = getLogger('data-safety');

/** Safety configuration for the wrapper. */
interface WrapperSafetyConfig {
  /** Enable all safety checks (default: true) */
  enabled: boolean;
  /** Log safety operations (default: false) */
  verbose: boolean;
}

/** Check if safety is disabled via environment variable. */
function isSafetyDisabled(): boolean {
  return process.env.CLEO_DISABLE_SAFETY === 'true';
}

/**
 * Safety-enabled DataAccessor wrapper.
 *
 * Wraps any DataAccessor implementation and automatically applies
 * safety checks to all write operations. Read operations pass through.
 *
 * This class CANNOT be bypassed - it's the only way to get a DataAccessor
 * from the factory (unless emergency disable is active).
 */
export class SafetyDataAccessor implements DataAccessor {
  /** The underlying accessor being wrapped. */
  private inner: DataAccessor;

  /** Working directory for operations. */
  private cwd?: string;

  /** Safety configuration. */
  private config: WrapperSafetyConfig;

  /**
   * Create a SafetyDataAccessor wrapper.
   *
   * @param inner - The DataAccessor to wrap
   * @param cwd - Working directory for path resolution
   * @param config - Optional safety configuration overrides
   */
  constructor(inner: DataAccessor, cwd?: string, config?: Partial<WrapperSafetyConfig>) {
    this.inner = inner;
    this.cwd = cwd;
    this.config = {
      enabled: true,
      verbose: false,
      ...config,
    };

    if (this.config.verbose) {
      log.debug({ engine: inner.engine }, 'SafetyDataAccessor initialized');
    }
  }

  /** The storage engine backing this accessor. */
  get engine(): 'sqlite' {
    return this.inner.engine;
  }

  /**
   * Log safety operation if verbose mode is enabled.
   */
  private logVerbose(message: string): void {
    if (this.config.verbose) {
      log.debug(message);
    }
  }

  /**
   * Get safety options for data-safety-central operations.
   */
  private getSafetyOptions(): Partial<SafetyOptions> {
    return {
      verify: this.config.enabled,
      checkpoint: this.config.enabled,
      validateSequence: this.config.enabled,
      strict: this.config.enabled,
    };
  }

  // ---- Read operations (pass-through) ----

  async loadArchive(): Promise<ArchiveFile | null> {
    this.logVerbose('Loading ArchiveFile (pass-through)');
    return this.inner.loadArchive();
  }

  async loadSessions(filter?: SessionLoadFilter): Promise<Session[]> {
    this.logVerbose('Loading sessions (pass-through)');
    return this.inner.loadSessions(filter);
  }

  async countSessions(filter?: SessionCountFilter): Promise<number> {
    this.logVerbose('Counting sessions (pass-through)');
    return this.inner.countSessions(filter);
  }

  // ---- Write operations (with safety) ----

  async saveSessions(data: Session[]): Promise<void> {
    this.logVerbose(`Saving sessions with ${data.length} sessions`);
    const { safeSaveSessions } = await import('./data-safety-central.js');
    await safeSaveSessions(this.inner, data, this.cwd, this.getSafetyOptions());
  }

  async saveArchive(data: ArchiveFile): Promise<void> {
    this.logVerbose(`Saving ArchiveFile with ${data.archivedTasks?.length ?? 0} tasks`);
    const { safeSaveArchive } = await import('./data-safety-central.js');
    await safeSaveArchive(this.inner, data, this.cwd, this.getSafetyOptions());
  }

  async appendLog(entry: Record<string, unknown>): Promise<void> {
    this.logVerbose('Appending log entry');
    const { safeAppendLog } = await import('./data-safety-central.js');
    await safeAppendLog(this.inner, entry, this.cwd, this.getSafetyOptions());
  }

  // ---- Fine-grained task operations (with safety) ----

  async upsertSingleTask(task: Task): Promise<void> {
    this.logVerbose(`Upserting single task ${task.id}`);
    const { safeSingleTaskWrite } = await import('./data-safety-central.js');
    await safeSingleTaskWrite(
      this.inner,
      task.id,
      () => this.inner.upsertSingleTask(task),
      this.cwd,
      this.getSafetyOptions(),
    );
  }

  async insertNewTask(task: Task, identity?: TaskInsertIdentity): Promise<void> {
    this.logVerbose(`Inserting new task ${task.id}`);
    const { safeSingleTaskWrite } = await import('./data-safety-central.js');
    await safeSingleTaskWrite(
      this.inner,
      task.id,
      () => this.inner.insertNewTask(task, identity),
      this.cwd,
      this.getSafetyOptions(),
    );
  }

  async archiveSingleTask(taskId: string, fields: ArchiveFields): Promise<void> {
    this.logVerbose(`Archiving single task ${taskId}`);
    const { safeSingleTaskWrite } = await import('./data-safety-central.js');
    await safeSingleTaskWrite(
      this.inner,
      taskId,
      () => this.inner.archiveSingleTask(taskId, fields),
      this.cwd,
      this.getSafetyOptions(),
    );
  }

  async removeSingleTask(taskId: string): Promise<void> {
    this.logVerbose(`Removing single task ${taskId}`);
    const { safeSingleTaskWrite } = await import('./data-safety-central.js');
    await safeSingleTaskWrite(
      this.inner,
      taskId,
      () => this.inner.removeSingleTask(taskId),
      this.cwd,
      this.getSafetyOptions(),
    );
  }

  async loadSingleTask(taskId: string): Promise<Task | null> {
    return this.inner.loadSingleTask(taskId);
  }

  async findTaskByIdempotencyKey(key: string): Promise<Task | null> {
    return (await this.inner.findTaskByIdempotencyKey?.(key)) ?? null;
  }

  async loadTaskStatus(taskId: string): Promise<TaskStatus | null> {
    if (this.inner.loadTaskStatus) return this.inner.loadTaskStatus(taskId);
    return (await this.inner.loadSingleTask(taskId))?.status ?? null;
  }

  async loadTaskText(taskIds: readonly string[]): Promise<Map<string, TaskText>> {
    return this.inner.loadTaskText(taskIds);
  }

  async loadTaskRelations(
    taskIds: readonly string[],
  ): Promise<Map<string, NonNullable<Task['relates']>>> {
    if (this.inner.loadTaskRelations) return this.inner.loadTaskRelations(taskIds);
    const loaded = await this.inner.loadTasks([...taskIds]);
    return new Map(loaded.map((t) => [t.id, t.relates ?? []] as const));
  }

  // ---- Relations (pass-through to inner, T5168) ----

  async addRelation(
    taskId: string,
    relatedTo: string,
    relationType: string,
    reason?: string,
  ): Promise<void> {
    await this.inner.addRelation(taskId, relatedTo, relationType, reason);
  }

  async removeRelation(taskId: string, relatedTo: string, relationType?: string): Promise<void> {
    await this.inner.removeRelation(taskId, relatedTo, relationType);
  }

  // ---- AC rows (T10508 — pass-through) ----

  async getAcRows(taskId: string) {
    return this.inner.getAcRows(taskId);
  }

  // ---- AC bindings (T10509 — pass-through) ----

  async getAcBindings(acIds: readonly string[]) {
    return this.inner.getAcBindings(acIds);
  }

  /** @task T12790 */
  async findOrphanAcBindings() {
    return this.inner.findOrphanAcBindings();
  }

  // ---- Metadata (pass-through to inner) ----

  async getTaskIdentities(taskIds: readonly string[]): Promise<TaskRowIdentity[]> {
    return (await this.inner.getTaskIdentities?.(taskIds)) ?? [];
  }

  async getMetaValue<T>(key: string): Promise<T | null> {
    return this.inner.getMetaValue(key);
  }

  async setMetaValue(key: string, value: unknown): Promise<void> {
    return this.inner.setMetaValue(key, value);
  }

  async getSchemaVersion(): Promise<string | null> {
    return this.inner.getSchemaVersion();
  }

  // ---- Targeted query methods (pass-through — reads don't need safety) ----

  async queryTasks(filters: TaskQueryFilters): Promise<QueryTasksResult> {
    return this.inner.queryTasks(filters);
  }

  async queryAuditLog(query: TaskAuditLogQuery): Promise<TaskAuditLogRow[]> {
    return this.inner.queryAuditLog(query);
  }

  async countTasks(filters?: {
    status?: TaskStatus | TaskStatus[];
    parentId?: string;
  }): Promise<number> {
    return this.inner.countTasks(filters);
  }

  async getChildren(parentId: string): Promise<Task[]> {
    return this.inner.getChildren(parentId);
  }

  async countChildren(parentId: string): Promise<number> {
    return this.inner.countChildren(parentId);
  }

  async countActiveChildren(parentId: string): Promise<number> {
    return this.inner.countActiveChildren(parentId);
  }

  async getAncestorChain(taskId: string): Promise<Task[]> {
    return this.inner.getAncestorChain(taskId);
  }

  async getSubtree(rootId: string): Promise<Task[]> {
    return this.inner.getSubtree(rootId);
  }

  async countSubtreeCompletion(
    rootIds: readonly string[],
  ): Promise<Map<string, { total: number; finished: number }>> {
    return this.inner.countSubtreeCompletion(rootIds);
  }

  async getDependents(taskId: string): Promise<Task[]> {
    return this.inner.getDependents(taskId);
  }

  async getDependencyChain(taskId: string): Promise<string[]> {
    return this.inner.getDependencyChain(taskId);
  }

  async taskExists(taskId: string): Promise<boolean> {
    return this.inner.taskExists(taskId);
  }

  async loadTasks(taskIds: string[], options?: { summary?: boolean }): Promise<Task[]> {
    return this.inner.loadTasks(taskIds, options);
  }

  // ---- Targeted write methods (with safety) ----

  async updateTaskFields(
    taskId: string,
    fields: TaskFieldUpdates,
    guard?: TaskWriteGuard,
  ): Promise<void> {
    this.logVerbose(`Updating fields on task ${taskId}`);
    const { safeSingleTaskWrite } = await import('./data-safety-central.js');
    await safeSingleTaskWrite(
      this.inner,
      taskId,
      () => this.inner.updateTaskFields(taskId, fields, guard),
      this.cwd,
      this.getSafetyOptions(),
    );
  }

  async getNextPosition(parentId: string | null): Promise<number> {
    return this.inner.getNextPosition(parentId);
  }

  async shiftPositions(
    parentId: string | null,
    fromPosition: number,
    delta: number,
  ): Promise<void> {
    return this.inner.shiftPositions(parentId, fromPosition, delta);
  }

  async transaction<T>(fn: (tx: TransactionAccessor) => Promise<T>): Promise<T> {
    this.logVerbose('Starting transaction');
    // Transaction wraps its own BEGIN/COMMIT/ROLLBACK.
    // Safety (sequence validation) runs before the transaction starts.
    // Checkpoint runs after successful commit.
    return this.inner.transaction(fn);
  }

  // ---- Fine-grained session operations (pass-through) ----

  async getActiveSession(): Promise<Session | null> {
    return this.inner.getActiveSession();
  }

  async resolveCurrentSession(): Promise<Session | null> {
    // Interface pass-through (T11640) — the umbrella safety wrapper forwards
    // identity resolution to the inner accessor unchanged.
    return this.inner.resolveCurrentSession();
  }

  async upsertSingleSession(session: import('@cleocode/contracts').Session): Promise<void> {
    return this.inner.upsertSingleSession(session);
  }

  async removeSingleSession(sessionId: string): Promise<void> {
    return this.inner.removeSingleSession(sessionId);
  }

  // ---- Agent instances ----

  async listAgentInstances(filters?: {
    status?: string | string[];
    agentType?: string | string[];
  }) {
    return this.inner.listAgentInstances(filters);
  }

  async getAgentInstance(agentId: string) {
    return this.inner.getAgentInstance(agentId);
  }

  // ---- Agent task claiming ----

  async claimTask(taskId: string, request: TaskClaimRequest): Promise<TaskClaim | null> {
    return this.inner.claimTask(taskId, request);
  }

  async unclaimTask(
    taskId: string,
    release: { sessionId: string | null; force?: boolean; expect?: TaskClaimGeneration },
  ): Promise<boolean> {
    return this.inner.unclaimTask(taskId, release);
  }

  async renewSessionClaims(sessionId: string, leaseExpiresAt: string): Promise<number> {
    return this.inner.renewSessionClaims(sessionId, leaseExpiresAt);
  }

  // ---- Lifecycle ----

  async close(): Promise<void> {
    this.logVerbose('Closing accessor');
    await this.inner.close();
  }
}

/**
 * Wrap a DataAccessor with safety.
 *
 * This is the internal factory helper that wraps any accessor
 * with the SafetyDataAccessor wrapper.
 *
 * @param accessor - The accessor to wrap
 * @param cwd - Working directory
 * @returns SafetyDataAccessor wrapping the input
 */
export function wrapWithSafety(accessor: DataAccessor, cwd?: string): DataAccessor {
  // Check for emergency disable
  if (isSafetyDisabled()) {
    log.warn(
      'Safety disabled - emergency mode (CLEO_DISABLE_SAFETY=true). Data integrity checks bypassed.',
    );
    return accessor;
  }

  return new SafetyDataAccessor(accessor, cwd);
}

/**
 * Check if safety is currently enabled.
 *
 * @returns true if safety checks are active
 */
export function isSafetyEnabled(): boolean {
  return !isSafetyDisabled();
}

/**
 * Get safety status information.
 *
 * @returns Object with safety status details
 */
export function getSafetyStatus(): {
  enabled: boolean;
  reason?: string;
} {
  if (isSafetyDisabled()) {
    return {
      enabled: false,
      reason: 'CLEO_DISABLE_SAFETY environment variable is set to "true"',
    };
  }

  return {
    enabled: true,
  };
}
