/**
 * Memory Quality Feedback Loop — BRAIN self-improvement system.
 *
 * Closes the retrieval→usage→outcome loop so that memory quality scores
 * reflect real-world utility, not just insert-time heuristics.
 *
 * Operations:
 *
 * 1. trackMemoryUsage — record whether a retrieved memory was actually used
 *    by an agent after task completion.
 *    reportMemoryUsage validates explicit reports and returns a committed receipt.
 *
 * 2. correlateOutcomes — scan the retrieval log, join against task outcomes,
 *    and apply quality adjustments:
 *      - Memory retrieved before a successful task completion: +0.05
 *      - Memory retrieved before a failed task: -0.05
 *      - Memory never retrieved in 30 days: flagged for pruning
 *
 * 3. getMemoryQualityReport — dashboard metrics over the entire brain.db.
 *
 * Schema addition: brain_usage_log (entry_id, task_id, used, outcome, created_at).
 * The table is self-healing — created on first access.
 *
 * @task T555
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  MemoryUsageMetrics,
  MemoryUsageReceipt,
  MemoryUsageReport,
} from '@cleocode/contracts/brain.js';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { isTaskId } from '@cleocode/contracts/task-id.js';
import { readPortableProjectId } from '@cleocode/paths';
import { CleoError } from '../errors.js';
import { swallowed } from '../logger.js';
import { captureProjectScope, resolveStoreOwnerRoot, worktreeScope } from '../project-scope.js';
import { typedAll, typedGet } from '../store/typed-query.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Outcome of a task that used a retrieved memory.
 * - `success`  — task completed successfully (boosts quality score).
 * - `failure`  — task failed (penalises quality score).
 * - `verified` — gate verification triggered (neutral; records lifecycle touch).
 * - `unknown`  — outcome not yet resolved.
 */
export type MemoryOutcome = 'success' | 'failure' | 'verified' | 'unknown';

/** A single row in brain_usage_log. */
export interface UsageLogRow {
  id: number;
  entry_id: string;
  task_id: string | null;
  used: number; // SQLite integer boolean: 1 = used, 0 = not used
  outcome: string;
  created_at: string;
}

/** Aggregate memory statistics for the quality report. */
export interface MemoryQualityReport {
  /** Total rows in brain_retrieval_log. */
  totalRetrievals: number;
  /** Count of distinct entry IDs that have ever been retrieved. */
  uniqueEntriesRetrieved: number;
  /** Ratio of usage_log rows with used=1 over total usage_log rows (0–1). */
  usageRate: number;
  /** Top 10 entries sorted by citation_count descending. */
  topRetrieved: Array<{ id: string; type: string; title: string; citationCount: number }>;
  /** Up to 10 entries with citation_count = 0, candidates for pruning. */
  neverRetrieved: Array<{ id: string; type: string; title: string; qualityScore: number }>;
  /** Distribution of quality scores bucketed into [0.0,0.3), [0.3,0.6), [0.6,1.0]. */
  qualityDistribution: {
    low: number; // < 0.3
    medium: number; // 0.3–0.6
    high: number; // > 0.6
  };
  /** Count of entries per memory tier. */
  tierDistribution: {
    short: number;
    medium: number;
    long: number;
    unknown: number;
  };
  /** Ratio of entries with quality_score < 0.3 to total entries. */
  noiseRatio: number;
}

/** Result of a correlateOutcomes run. */
export interface CorrelateOutcomesResult {
  /** Number of entries that received a quality boost (+0.05). */
  boosted: number;
  /** Number of entries that received a quality penalty (-0.05). */
  penalized: number;
  /** Number of entries flagged for pruning (prune_candidate = 1). */
  flaggedForPruning: number;
  /** Timestamp of this run (ISO string). */
  ranAt: string;
}

// ============================================================================
// Internal: schema bootstrap
// ============================================================================

/**
 * Ensure brain_usage_log exists. Safe to call multiple times — uses
 * CREATE TABLE IF NOT EXISTS. Returns silently on error (best-effort).
 */
async function ensureUsageLogTable(projectRoot: string): Promise<void> {
  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);
  if (!nativeDb) return;

  try {
    createUsageLogTable(nativeDb);
  } catch (err) {
    swallowed('quality-feedback.ensureUsageLogTable', err);
    // best-effort: DDL failures are non-fatal
  }
}

/** Shared schema bootstrap; explicit reports must observe any failure. */
function createUsageLogTable(nativeDb: DatabaseSync): void {
  nativeDb
    .prepare(
      `CREATE TABLE IF NOT EXISTS brain_usage_log (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          entry_id   TEXT    NOT NULL,
          task_id    TEXT,
          used       INTEGER NOT NULL DEFAULT 0,
          outcome    TEXT    NOT NULL DEFAULT 'unknown',
          created_at TEXT    NOT NULL DEFAULT (datetime('now'))
        )`,
    )
    .run();

  // Index to speed up correlateOutcomes JOIN on entry_id.
  nativeDb
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_brain_usage_log_entry_id
         ON brain_usage_log(entry_id)`,
    )
    .run();

  // Index to speed up pruning scan (entries never retrieved).
  nativeDb
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_brain_usage_log_task_id
         ON brain_usage_log(task_id)`,
    )
    .run();
}

// ============================================================================
// 1. trackMemoryUsage
// ============================================================================

/** Task identifiers, including historical criterion/suffix forms, are never memory IDs. */
function isTaskShapedMemoryId(entryId: string): boolean {
  return /^T[0-9]/i.test(entryId);
}

/** Keep explicit-report refusals actionable without upgrading a caller's authority. */
function invalidUsageReport(message: string): CleoError {
  // @sync-invariant none:local-only explicit reporting preconditions concern this local invocation
  return new CleoError(ExitCode.VALIDATION_ERROR, message, {
    fix: 'Use a project with a valid identity, an existing local task and a boolean used flag. Specify scope global for owner memory.',
  });
}

/**
 * Resolve the same root as the project task store. A linked checkout may
 * inherit the parent's declaration, but may never substitute a different ID.
 * @param root - Captured working directory.
 * @returns Validated store owner, or null for missing or conflicting identity.
 * @internal
 */
export function readUsageProject(root: string) {
  const projectRoot = resolveStoreOwnerRoot(root);
  const owner = readPortableProjectId(projectRoot);
  if (owner.status !== 'valid') return null;
  if (projectRoot !== root) {
    const checkout = readPortableProjectId(root);
    if (
      checkout.status === 'invalid' ||
      (checkout.status === 'valid' && checkout.projectId !== owner.projectId)
    )
      return null;
  }
  return { projectRoot, projectId: owner.projectId };
}

// Match the two owner record types exposed by fetchGlobalBrain.
function hasGlobalMemory(db: DatabaseSync, id: string): boolean {
  if (id.startsWith('O-'))
    return Boolean(db.prepare('SELECT 1 FROM main.brain_observations WHERE id=?').get(id));
  if (id.startsWith('D'))
    return Boolean(db.prepare('SELECT 1 FROM main.brain_decisions WHERE id=?').get(id));
  return false;
}

/**
 * Aggregate only observed owner-memory events originating in the named project.
 * A retrieval is one emitted result set. Usage counts the latest report per
 * memory and task, even when retrieval telemetry was missing.
 * @param projectRoot - Source project with a portable identity.
 * @returns Separate retrieval, application and known outcome counts.
 */
export async function getGlobalMemoryUsage(projectRoot: string): Promise<MemoryUsageMetrics> {
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  const { globalNativeDb } = await import('./global-brain.js');
  const db = await globalNativeDb();
  scope.execution?.assertActive();
  const identity = readUsageProject(scope.worktreeRoot);
  if (!identity) {
    // @sync-invariant none:local-only an invalid identity cannot select project metrics
    throw invalidUsageReport('Global memory metrics require a valid project identity.');
  }
  const { projectId } = identity;
  const counts = typedGet<Omit<MemoryUsageMetrics, 'scope' | 'projectId'>>(
    db.prepare(`WITH events AS (
    SELECT entry_ids FROM main.brain_retrieval_log
    WHERE query=? AND source IN ('find','fetch') AND json_valid(entry_ids)
  ), retrieved AS (
    SELECT DISTINCT value AS entry_id FROM events,json_each(events.entry_ids) WHERE type='text'
  ), latest AS (
    SELECT * FROM main.brain_usage_log WHERE id IN (
      SELECT max(id) FROM main.brain_usage_log WHERE task_id GLOB ? GROUP BY entry_id,task_id
    )
  )
  SELECT (SELECT count(*) FROM events) AS recordedRetrievals,
    (SELECT count(*) FROM retrieved) AS distinctRetrieved,
    (SELECT count(*) FROM retrieved r WHERE NOT EXISTS (
        SELECT 1 FROM latest l WHERE l.entry_id=r.entry_id
    )) AS unreportedRetrieved,
    count(*) AS reports,
    count(*) FILTER (WHERE used=1) AS used,
    count(*) FILTER (WHERE used=0) AS unused,
    count(*) FILTER (WHERE used=1 AND outcome IN ('success','failure')) AS knownOutcomes,
    count(*) FILTER (WHERE used=1 AND outcome='success') AS successful
    FROM latest`),
    'project:' + projectId,
    projectId + ':T[0-9]*',
  );
  // @sync-invariant none:local-only missing output from a read-only aggregate is not a write conflict
  if (!counts) throw new Error('Global memory metrics unavailable.');
  return { scope: 'global' as const, projectId, ...counts };
}

/**
 * Persist the first or a subsequent explicit used/unused report for a scoped memory and project task.
 *
 * No prior report or memory link is required. The API owns its transaction and
 * returns only after commit; an existing outer transaction is refused. Storage
 * failures propagate, and a report never assigns owner authority or task success.
 *
 * @param projectRoot - Project owning the task.
 * @param report - Memory ID, task ID, explicit boolean report and optional store scope.
 * @returns The usage row read back and committed in the selected store.
 * @throws {CleoError} For malformed reports, invalid project context or missing local records.
 * @throws {Error} When the write, readback or commit fails; no receipt is returned.
 * @task T15120
 */
export async function reportMemoryUsage(
  projectRoot: string,
  report: MemoryUsageReport,
): Promise<MemoryUsageReceipt> {
  const memoryId = report?.memoryId;
  const taskId = report?.taskId;
  const used = report?.used;
  const store = report?.scope;
  if (
    typeof projectRoot !== 'string' ||
    projectRoot.trim().length === 0 ||
    !report ||
    typeof report !== 'object' ||
    Array.isArray(report) ||
    Object.keys(report).some((key) => !['memoryId', 'taskId', 'used', 'scope'].includes(key)) ||
    (store !== undefined && store !== 'global' && store !== 'project') ||
    typeof memoryId !== 'string' ||
    memoryId.length === 0 ||
    memoryId !== memoryId.trim() ||
    isTaskShapedMemoryId(memoryId) ||
    !isTaskId(taskId) ||
    typeof used !== 'boolean'
  ) {
    // @sync-invariant none:input-shape malformed reports are refused before any usage write
    throw invalidUsageReport('Malformed explicit memory-use report.');
  }
  const scope = captureProjectScope(projectRoot, worktreeScope.getStore());
  const root = scope.worktreeRoot;
  const identity = readUsageProject(root);
  if (!identity) {
    // @sync-invariant none:local-only identity files bind this local report's source
    throw invalidUsageReport('Explicit memory-use reporting requires a valid project identity.');
  }
  return worktreeScope.run(scope, async () => {
    const { openProjectBrainNativeDb } = await import('../store/memory-sqlite.js');
    const nativeDb = await openProjectBrainNativeDb(root);
    if (nativeDb.isTransaction) {
      // @sync-invariant none:local-only a local receipt requires this call to own its commit
      throw invalidUsageReport('An explicit memory-use report must own its commit.');
    }
    const persist = (db: DatabaseSync): MemoryUsageReceipt => {
      scope.execution?.assertActive();
      if (db !== nativeDb && nativeDb.isTransaction) {
        // @sync-invariant none:local-only a still uncommitted project task cannot authorize a global write
        throw invalidUsageReport('An explicit memory-use report must own its commit.');
      }
      const currentIdentity = readUsageProject(root);
      if (
        currentIdentity?.projectId !== identity.projectId ||
        currentIdentity.projectRoot !== identity.projectRoot
      ) {
        // @sync-invariant none:local-only the captured report source must retain its local identity
        throw invalidUsageReport('The report project identity changed before persistence.');
      }
      if (!nativeDb.prepare('SELECT 1 FROM main.tasks_tasks WHERE id = ?').get(taskId)) {
        // @sync-invariant none:local-only eligibility is checked at report time, not a lasting task FK
        throw new CleoError(ExitCode.NOT_FOUND, 'The report task does not exist in this project.');
      }
      if (store === 'global') {
        if (!hasGlobalMemory(db, memoryId)) {
          // @sync-invariant none:local-only eligibility at report time is not a lasting FK
          throw new CleoError(
            ExitCode.NOT_FOUND,
            'The report memory does not exist in the global store.',
          );
        }
      } else if (
        !nativeDb
          .prepare(
            `SELECT 1 FROM main.brain_observations WHERE id = ?
             UNION ALL SELECT 1 FROM main.brain_decisions WHERE id = ?
             UNION ALL SELECT 1 FROM main.brain_patterns WHERE id = ?
             UNION ALL SELECT 1 FROM main.brain_learnings WHERE id = ? LIMIT 1`,
          )
          .get(memoryId, memoryId, memoryId, memoryId)
      ) {
        // @sync-invariant none:local-only eligibility is checked at report time, not a lasting memory FK
        throw new CleoError(
          ExitCode.NOT_FOUND,
          'The report memory does not exist in this project.',
        );
      }
      // The owner store has no tasks table. Only the project identity and local
      // display ID together identify the source. Keep corrections append-only.
      const taskKey = store === 'global' ? `${identity.projectId}:${taskId}` : taskId;
      if (store !== 'global') createUsageLogTable(db);
      const latest =
        store === 'global'
          ? typedGet<UsageLogRow>(
              db.prepare(
                "SELECT * FROM main.brain_usage_log WHERE entry_id=? AND task_id=? AND outcome='unknown' ORDER BY id DESC LIMIT 1",
              ),
              memoryId,
              taskKey,
            )
          : undefined;
      let row = latest;
      if (!row || row.used !== Number(used) || row.outcome !== 'unknown') {
        const instant = new Date().toISOString();
        const now = store === 'global' ? instant : instant.replace('T', ' ').slice(0, 19);
        const written = usageInsert(db).run(memoryId, taskKey, Number(used), 'unknown', now);
        row = typedGet<UsageLogRow>(
          db.prepare('SELECT * FROM main.brain_usage_log WHERE id = ?'),
          written.lastInsertRowid,
        );
        if (Number(written.changes) !== 1 || row?.created_at !== now) {
          // @sync-invariant none:local-only a failed write must never produce a receipt
          throw new Error('The explicit memory-use write did not persist its requested row.');
        }
      }
      if (
        !Number.isSafeInteger(row.id) ||
        row.id <= 0 ||
        row.entry_id !== memoryId ||
        row.task_id !== taskKey ||
        row.used !== Number(used) ||
        row.outcome !== 'unknown'
      ) {
        // @sync-invariant none:local-only failed readback rolls back instead of returning a receipt
        throw new Error('The explicit memory-use write did not persist its requested row.');
      }
      return {
        ...(store === 'global' ? { scope: store } : {}),
        usageId: row.id,
        projectId: identity.projectId,
        projectRoot: identity.projectRoot,
        memoryId: row.entry_id,
        taskId,
        used: row.used === 1,
        outcome: row.outcome,
        createdAt: row.created_at,
      };
    };
    if (store === 'global') {
      const { inGlobalCaptureFrame } = await import('../store/memory-accessor.js');
      const { resolveDualScopeDbPath } = await import('../store/dual-scope-db.js');
      const { openCleoDbSnapshot } = await import('../store/open-cleo-db.js');
      const path = resolveDualScopeDbPath('global');
      const receipt = await inGlobalCaptureFrame(persist);
      // Never close or reset the shared writer. Confirm visibility from an
      // independent reader after COMMIT, with migrations and sync disabled.
      const reader = openCleoDbSnapshot(path, { readOnly: true, applyPragmas: false });
      try {
        if (
          !reader.db
            .prepare(`SELECT 1 FROM main.brain_usage_log
          WHERE id=? AND task_id=? AND entry_id=? AND used=? AND outcome='unknown' AND created_at=?`)
            .get(
              receipt.usageId,
              identity.projectId + ':' + taskId,
              memoryId,
              Number(used),
              receipt.createdAt,
            )
        ) {
          // @sync-invariant none:local-only a committed receipt must be independently visible
          throw new Error('Could not confirm the committed global memory-use report.');
        }
        return receipt;
      } finally {
        reader.close();
      }
    }
    if (store === undefined && /^(O-|D)/.test(memoryId)) {
      const { globalNativeDb } = await import('./global-brain.js');
      if (hasGlobalMemory(await globalNativeDb(), memoryId)) {
        // @sync-invariant none:input-shape a global match makes an implicit report unsafe
        throw invalidUsageReport(
          'This ID exists in global memory. Specify scope global or project explicitly.',
        );
      }
    }
    const { withImmediateTransaction } = await import('../store/sync/clock-store.js');
    scope.execution?.assertActive();
    return withImmediateTransaction(nativeDb, () => persist(nativeDb));
  });
}

/**
 * Record whether a retrieved memory entry was actually used by an agent.
 *
 * Call this after task completion, once the agent has decided which retrieved
 * entries were referenced. Inserts a row into brain_usage_log; the
 * correlateOutcomes pass will read these rows to adjust quality scores.
 *
 * @param projectRoot - Project root directory
 * @param memoryId    - The brain entry ID (e.g. "O-...", "D-...", "P-...")
 * @param used        - Whether the agent actually used this entry
 * @param taskId      - Optional task ID for outcome correlation
 * @param outcome     - Optional task outcome; defaults to 'unknown' until correlated
 * @throws {CleoError} `E_BRAIN_STORE_MISSING` when `projectRoot` has no brain store.
 * @deprecated Explicit callers should use reportMemoryUsage for validation and a committed receipt.
 */
export async function trackMemoryUsage(
  projectRoot: string,
  memoryId: string,
  used: boolean,
  taskId?: string,
  outcome: MemoryOutcome = 'unknown',
): Promise<void> {
  const entryId = memoryId?.trim();
  if (!entryId || isTaskShapedMemoryId(entryId)) return;

  // T14748: write THIS project's store, and fail by name when it has none.
  const { openProjectBrainNativeDb } = await import('../store/memory-sqlite.js');
  const nativeDb = await openProjectBrainNativeDb(projectRoot);
  await ensureUsageLogTable(projectRoot);

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  try {
    usageInsert(nativeDb).run(entryId, taskId ?? null, used ? 1 : 0, outcome, now);
  } catch (err) {
    swallowed('quality-feedback.trackMemoryUsage', err);
    // best-effort
  }
}

/** Prepare the one existing usage writer for explicit reports and lifecycle correlation. */
function usageInsert(nativeDb: DatabaseSync) {
  return nativeDb.prepare(
    `INSERT INTO brain_usage_log (entry_id, task_id, used, outcome, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
}

/**
 * Correlate a successful lifecycle operation with already reported memory use.
 *
 * A task link or retrieval is not evidence of use. Only the latest positive
 * usage receipt for a real entry linked to this task can acquire an outcome.
 * Missing/deleted entries and task-shaped historical receipts are ignored;
 * retries do not append another receipt for the same entry/task/outcome.
 * This records an association, not proof that the memory caused task success.
 *
 * @param projectRoot - Project whose BRAIN store owns the usage and links.
 * @param taskId - Task whose lifecycle operation succeeded.
 * @param outcome - Successful completion or verification, supplied by the caller.
 * @returns Resolves after eligible outcome receipts have been written.
 * @task T14759
 */
export async function trackTaskMemoryOutcome(
  projectRoot: string,
  taskId: string,
  outcome: Extract<MemoryOutcome, 'success' | 'verified'>,
): Promise<void> {
  // @sync-invariant none:input-shape malformed task identifiers cannot select memory usage
  if (!isTaskId(taskId)) return;
  const { openProjectBrainNativeDb } = await import('../store/memory-sqlite.js');
  const nativeDb = await openProjectBrainNativeDb(projectRoot);
  await ensureUsageLogTable(projectRoot);
  const { withImmediateTransaction } = await import('../store/sync/clock-store.js');

  const correlate = (): void => {
    const entries = typedAll<Pick<UsageLogRow, 'entry_id'>>(
      nativeDb.prepare(
        `SELECT DISTINCT u.entry_id
         FROM main.brain_usage_log u
         JOIN main.brain_memory_links l ON l.memory_id = u.entry_id AND l.task_id = u.task_id
         WHERE u.task_id = ? AND u.used = 1
           AND upper(u.entry_id) NOT GLOB 'T[0-9]*'
           AND u.id = (SELECT MAX(latest.id) FROM main.brain_usage_log latest
                       WHERE latest.entry_id = u.entry_id AND latest.task_id = u.task_id)
           AND (
             (l.memory_type = 'observation' AND EXISTS
               (SELECT 1 FROM main.brain_observations m WHERE m.id = l.memory_id)) OR
             (l.memory_type = 'decision' AND EXISTS
               (SELECT 1 FROM main.brain_decisions m WHERE m.id = l.memory_id)) OR
             (l.memory_type = 'pattern' AND EXISTS
               (SELECT 1 FROM main.brain_patterns m WHERE m.id = l.memory_id)) OR
             (l.memory_type = 'learning' AND EXISTS
               (SELECT 1 FROM main.brain_learnings m WHERE m.id = l.memory_id))
           )
           AND NOT EXISTS (SELECT 1 FROM main.brain_usage_log prior
                           WHERE prior.entry_id = u.entry_id AND prior.task_id = u.task_id
                             AND prior.outcome = ?)`,
      ),
      taskId,
      outcome,
    );
    const insert = usageInsert(nativeDb);
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    for (const entry of entries) insert.run(entry.entry_id, taskId, 1, outcome, now);
  };
  if (nativeDb.isTransaction) {
    correlate();
    return; // Never publish an uncommitted project outcome across stores.
  }
  withImmediateTransaction(nativeDb, correlate);
  if (outcome !== 'success') return;
  const identity = readUsageProject(projectRoot);
  if (!identity) return;
  const { resolveDualScopeDbPath } = await import('../store/dual-scope-db.js');
  const { existsSync } = await import('node:fs');
  if (!existsSync(resolveDualScopeDbPath('global'))) return;
  const taskKey = identity.projectId + ':' + taskId;
  const { globalNativeDb } = await import('./global-brain.js');
  const owner = await globalNativeDb();
  if (!owner.prepare('SELECT 1 FROM main.brain_usage_log WHERE task_id=? LIMIT 1').get(taskKey))
    return;
  const { inGlobalCaptureFrame } = await import('../store/memory-accessor.js');
  const { RETRIEVAL_LOG_BUSY_TIMEOUT_MS } = await import('./retrieval/log-retrieval.js');
  await inGlobalCaptureFrame((db) => {
    const current = readUsageProject(projectRoot);
    if (
      !current ||
      current.projectRoot !== identity.projectRoot ||
      current.projectId !== identity.projectId ||
      nativeDb.isTransaction
    )
      return;
    const task = nativeDb
      .prepare(
        "SELECT completed_at AS completed FROM main.tasks_tasks WHERE id=? AND status='done'",
      )
      .get(taskId);
    if (typeof task?.completed !== 'string') return;
    // A positive owner receipt already binds a task. Local links with
    // matching display IDs are unrelated and cannot grant credit here.
    const entries = typedAll<Pick<UsageLogRow, 'entry_id'>>(
      db.prepare(`SELECT entry_id FROM main.brain_usage_log
      WHERE id IN (SELECT max(id) FROM main.brain_usage_log WHERE task_id=? GROUP BY entry_id)
      AND used=1 AND outcome='unknown' AND julianday(created_at)<=julianday(?)`),
      taskKey,
      task.completed,
    );
    for (const { entry_id } of entries) {
      if (hasGlobalMemory(db, entry_id))
        usageInsert(db).run(entry_id, taskKey, 1, 'success', task.completed);
    }
  }, RETRIEVAL_LOG_BUSY_TIMEOUT_MS);
}

// ============================================================================
// 2. correlateOutcomes
// ============================================================================

/**
 * Analyse the usage log against task outcomes, then bring quality scores in
 * line with real-world utility.
 *
 * Algorithm:
 *   1. Recompute the derived quality score of every live entry with used-in-task
 *      feedback or a citation (`recomputeDerivedQualities`, the same
 *      pass dream Step 2 runs): an entry used in a successful task scores
 *      +0.05, one used in a failed task -0.05, on top of its other stored
 *      inputs. The feedback is derived from `brain_usage_log`, never added to
 *      the stored score, so running this twice changes nothing the second time.
 *   2. Flag entries whose citation_count = 0 and that are older than 30 days as
 *      prune candidates; an entry already flagged is not written again.
 *
 * @param projectRoot - Project root directory
 * @returns Summary of changes made: entries whose score changed with success
 *   (boosted) or failure (penalized) feedback, and entries newly flagged
 */
export async function correlateOutcomes(projectRoot: string): Promise<CorrelateOutcomesResult> {
  await ensureUsageLogTable(projectRoot);

  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  const ranAt = new Date().toISOString();

  if (!nativeDb) {
    return { boosted: 0, penalized: 0, flaggedForPruning: 0, ranAt };
  }

  // ---- Step 1: derived quality from usage feedback (T13059) ----
  const { recomputeDerivedQualities } = await import('./quality-recompute.js');
  const derived = recomputeDerivedQualities(nativeDb, Date.parse(ranAt));
  const boosted = derived.boosted;
  const penalized = derived.penalized;

  // ---- Step 2: flag stale entries for pruning ----

  const cutoffDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19);

  let flaggedForPruning = 0;

  const pruneTargetTables = [
    { table: 'brain_decisions', dateCol: 'created_at' },
    { table: 'brain_patterns', dateCol: 'extracted_at' },
    { table: 'brain_learnings', dateCol: 'created_at' },
    { table: 'brain_observations', dateCol: 'created_at' },
  ] as const;

  for (const { table, dateCol } of pruneTargetTables) {
    try {
      // Entries with zero citation_count whose creation date is older than 30 days.
      const result = nativeDb
        .prepare(
          `UPDATE ${table}
           SET prune_candidate = 1
           WHERE COALESCE(citation_count, 0) = 0
             AND COALESCE(prune_candidate, 0) = 0
             AND ${dateCol} < ?`,
        )
        .run(cutoffDate);

      flaggedForPruning += (result as { changes: number }).changes ?? 0;
    } catch (err) {
      swallowed('quality-feedback.correlateOutcomes', err);
      // best-effort
    }
  }

  return { boosted, penalized, flaggedForPruning, ranAt };
}

// ============================================================================
// 3. getMemoryQualityReport
// ============================================================================

/**
 * Return dashboard-level quality metrics for the BRAIN memory system.
 *
 * Aggregates across all four typed tables (decisions, patterns, learnings,
 * observations) and the retrieval log to produce a single report object.
 *
 * @param projectRoot - Project root directory
 * @returns Quality metrics report
 */
export async function getMemoryQualityReport(projectRoot: string): Promise<MemoryQualityReport> {
  await ensureUsageLogTable(projectRoot);

  const { getBrainDb, getBrainNativeDb } = await import('../store/memory-sqlite.js');
  await getBrainDb(projectRoot);
  const nativeDb = getBrainNativeDb(projectRoot);

  const emptyReport: MemoryQualityReport = {
    totalRetrievals: 0,
    uniqueEntriesRetrieved: 0,
    usageRate: 0,
    topRetrieved: [],
    neverRetrieved: [],
    qualityDistribution: { low: 0, medium: 0, high: 0 },
    tierDistribution: { short: 0, medium: 0, long: 0, unknown: 0 },
    noiseRatio: 0,
  };

  if (!nativeDb) return emptyReport;

  // ---- Retrieval log totals ----

  interface CountRow {
    cnt: number;
  }

  let totalRetrievals = 0;
  let uniqueEntriesRetrieved = 0;

  try {
    const logCount = typedAll<CountRow>(
      nativeDb.prepare('SELECT COUNT(*) AS cnt FROM brain_retrieval_log'),
    );
    totalRetrievals = logCount[0]?.cnt ?? 0;

    // T11357: count distinct retrieved entries via native json_each instead of
    // the hand-rolled `replace(entry_ids, ',', '","')` string-rebuild (which
    // was correct only for legacy comma-separated rows and produced a single
    // malformed element for the canonical JSON-array form written today).
    // entry_ids is JSON.stringify(string[]) on every new write; json_each
    // iterates that array directly. The json_valid guard tolerates legacy
    // comma-separated rows by rebuilding them into a JSON array only when the
    // value is NOT already valid JSON.
    const uniqueCount = typedAll<CountRow>(
      nativeDb.prepare(
        `SELECT COUNT(DISTINCT je.value) AS cnt
         FROM brain_retrieval_log AS l,
              json_each(
                CASE
                  WHEN json_valid(l.entry_ids) THEN l.entry_ids
                  ELSE '["' || replace(l.entry_ids, ',', '","') || '"]'
                END
              ) AS je`,
      ),
    );
    uniqueEntriesRetrieved = uniqueCount[0]?.cnt ?? 0;
  } catch (err) {
    swallowed('quality-feedback.getMemoryQualityReport', err);
    // brain_retrieval_log not yet created — harmless
  }

  // ---- Usage rate ----

  let usageRate = 0;
  try {
    const totalUsage = typedAll<CountRow>(
      nativeDb.prepare('SELECT COUNT(*) AS cnt FROM brain_usage_log'),
    );
    const usedCount = typedAll<CountRow>(
      nativeDb.prepare('SELECT COUNT(*) AS cnt FROM brain_usage_log WHERE used = 1'),
    );
    const total = totalUsage[0]?.cnt ?? 0;
    const used = usedCount[0]?.cnt ?? 0;
    usageRate = total > 0 ? used / total : 0;
  } catch (err) {
    swallowed('quality-feedback.getMemoryQualityReport', err);
    // brain_usage_log not yet created
  }

  // ---- Top 10 most-retrieved entries (by citation_count) ----

  interface CitedRow {
    id: string;
    type: string;
    title: string;
    citation_count: number;
  }

  const topRetrieved: MemoryQualityReport['topRetrieved'] = [];

  try {
    const rows = typedAll<CitedRow>(
      nativeDb.prepare(
        `SELECT id,
                'decision' AS type,
                decision    AS title,
                COALESCE(citation_count, 0) AS citation_count
         FROM brain_decisions
         UNION ALL
         SELECT id,
                'pattern'  AS type,
                pattern     AS title,
                COALESCE(citation_count, 0) AS citation_count
         FROM brain_patterns
         UNION ALL
         SELECT id,
                'learning' AS type,
                insight     AS title,
                COALESCE(citation_count, 0) AS citation_count
         FROM brain_learnings
         UNION ALL
         SELECT id,
                'observation' AS type,
                title         AS title,
                COALESCE(citation_count, 0) AS citation_count
         FROM brain_observations
         ORDER BY citation_count DESC
         LIMIT 10`,
      ),
    );

    for (const r of rows) {
      topRetrieved.push({
        id: r.id,
        type: r.type,
        title: String(r.title ?? '').slice(0, 120),
        citationCount: r.citation_count,
      });
    }
  } catch (err) {
    swallowed('quality-feedback.getMemoryQualityReport', err);
    // best-effort
  }

  // ---- Top 10 never-retrieved entries (candidates for pruning) ----

  interface NeverRow {
    id: string;
    type: string;
    title: string;
    quality_score: number;
  }

  const neverRetrieved: MemoryQualityReport['neverRetrieved'] = [];

  try {
    const rows = typedAll<NeverRow>(
      nativeDb.prepare(
        `SELECT id,
                'decision' AS type,
                decision    AS title,
                COALESCE(quality_score, 0.5) AS quality_score
         FROM brain_decisions
         WHERE COALESCE(citation_count, 0) = 0
         UNION ALL
         SELECT id,
                'pattern'  AS type,
                pattern     AS title,
                COALESCE(quality_score, 0.5) AS quality_score
         FROM brain_patterns
         WHERE COALESCE(citation_count, 0) = 0
         UNION ALL
         SELECT id,
                'learning' AS type,
                insight     AS title,
                COALESCE(quality_score, 0.5) AS quality_score
         FROM brain_learnings
         WHERE COALESCE(citation_count, 0) = 0
         UNION ALL
         SELECT id,
                'observation' AS type,
                title         AS title,
                COALESCE(quality_score, 0.5) AS quality_score
         FROM brain_observations
         WHERE COALESCE(citation_count, 0) = 0
         ORDER BY quality_score ASC
         LIMIT 10`,
      ),
    );

    for (const r of rows) {
      neverRetrieved.push({
        id: r.id,
        type: r.type,
        title: String(r.title ?? '').slice(0, 120),
        qualityScore: r.quality_score,
      });
    }
  } catch (err) {
    swallowed('quality-feedback.getMemoryQualityReport', err);
    // best-effort
  }

  // ---- Quality score distribution ----

  interface DistRow {
    low: number;
    medium: number;
    high: number;
  }

  let qualityDistribution = { low: 0, medium: 0, high: 0 };

  try {
    const rows = typedAll<DistRow>(
      nativeDb.prepare(
        `SELECT
           SUM(CASE WHEN qs < 0.3 THEN 1 ELSE 0 END)               AS low,
           SUM(CASE WHEN qs >= 0.3 AND qs <= 0.6 THEN 1 ELSE 0 END) AS medium,
           SUM(CASE WHEN qs > 0.6 THEN 1 ELSE 0 END)               AS high
         FROM (
           SELECT COALESCE(quality_score, 0.5) AS qs FROM brain_decisions
           UNION ALL
           SELECT COALESCE(quality_score, 0.5) AS qs FROM brain_patterns
           UNION ALL
           SELECT COALESCE(quality_score, 0.5) AS qs FROM brain_learnings
           UNION ALL
           SELECT COALESCE(quality_score, 0.5) AS qs FROM brain_observations
         )`,
      ),
    );
    if (rows[0]) {
      qualityDistribution = {
        low: rows[0].low ?? 0,
        medium: rows[0].medium ?? 0,
        high: rows[0].high ?? 0,
      };
    }
  } catch (err) {
    swallowed('quality-feedback.getMemoryQualityReport', err);
    // best-effort
  }

  // ---- Tier distribution ----

  interface TierRow {
    tier: string | null;
    cnt: number;
  }

  const tierDistribution = { short: 0, medium: 0, long: 0, unknown: 0 };

  try {
    const rows = typedAll<TierRow>(
      nativeDb.prepare(
        `SELECT memory_tier AS tier, COUNT(*) AS cnt
         FROM (
           SELECT memory_tier FROM brain_decisions
           UNION ALL
           SELECT memory_tier FROM brain_patterns
           UNION ALL
           SELECT memory_tier FROM brain_learnings
           UNION ALL
           SELECT memory_tier FROM brain_observations
         )
         GROUP BY memory_tier`,
      ),
    );

    for (const r of rows) {
      const tier = r.tier?.toLowerCase() ?? 'unknown';
      if (tier === 'short' || tier === 'medium' || tier === 'long') {
        tierDistribution[tier] += r.cnt;
      } else {
        tierDistribution.unknown += r.cnt;
      }
    }
  } catch (err) {
    swallowed('quality-feedback.getMemoryQualityReport', err);
    // memory_tier column may not exist on older schemas
  }

  // ---- Noise ratio ----

  const totalEntries =
    qualityDistribution.low + qualityDistribution.medium + qualityDistribution.high;
  const noiseRatio = totalEntries > 0 ? qualityDistribution.low / totalEntries : 0;

  return {
    totalRetrievals,
    uniqueEntriesRetrieved,
    usageRate,
    topRetrieved,
    neverRetrieved,
    qualityDistribution,
    tierDistribution,
    noiseRatio,
  };
}
