/**
 * Orchestrate Query Operations
 *
 * Status, analyze, ready, next, waves, context, and validate wrappers
 * migrated from packages/cleo/src/dispatch/engines/orchestrate-engine.ts.
 *
 * @task T1570
 * @task T4478
 * @task T1858
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  OrchestrateReportEntry,
  OrchestrateReportGroup,
  OrchestrateReportParams,
  OrchestrateSessionWorker,
  Task,
  TaskStatus,
} from '@cleocode/contracts';
import { TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { loadConfig } from '../config.js';
import { type EngineResult, engineError } from '../engine-result.js';
import { getLogger } from '../logger.js';
import { analyzeDependencies } from '../orchestration/analyze.js';
import { estimateContext } from '../orchestration/context.js';
import { analyzeEpic, getRankedReadyTasks, getReadyTasks } from '../orchestration/index.js';
import { computeEpicStatus, computeOverallStatus } from '../orchestration/status.js';
import { validateSpawnReadiness } from '../orchestration/validate-spawn.js';
import type { EnrichedWave } from '../orchestration/waves.js';
import { getEnrichedWaves, planEpicWaves } from '../orchestration/waves.js';
import { resolveStoreCleoDir } from '../paths.js';
import { captureProjectScope, getProjectRoot, worktreeScope } from '../project-scope.js';
import { isSagaShape } from '../sagas/enforcement.js';
import { resolveSagaMemberIds } from '../sagas/storage.js';
import { type DataAccessor, getTaskAccessor } from '../store/data-accessor.js';
import { orderByRanking } from '../task-tools/score-task-priority.js';
import type { DepGraphIssue } from '../tasks/dep-graph-validator.js';
import { runValidation } from '../tasks/dep-graph-validator.js';
import {
  getReadinessDependencyBlockers,
  loadReadinessDependencyLookup,
} from '../tasks/dependency-check.js';
import { loadRankingContext } from '../tasks/task-next.js';
import type { ReapedLead } from './lead-records.js';
import { hasLeadRecords } from './lead-records-dir.js';
import {
  isListedWorker,
  listWorkerRecords,
  reconcileWorkerExits,
  type WorkerRecord,
} from './worker-records.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Project-relative path for the orchestrate deps-validate bypass audit log.
 *
 * @task T1858
 */
export const ORCHESTRATE_DEPS_BYPASS_AUDIT_FILE = '.cleo/audit/orchestrate-deps-bypass.jsonl';

/** Loaded only by the verbs that size a fan-out, so status stays inside its gate-39 budget. */
const computeAgentAdmission: typeof import('./admission.js').computeAgentAdmission = async (
  ...args
) => (await import('./admission.js')).computeAgentAdmission(...args);

// ---------------------------------------------------------------------------
// Audit entry type
// ---------------------------------------------------------------------------

/**
 * A single audit entry written to {@link ORCHESTRATE_DEPS_BYPASS_AUDIT_FILE}
 * when `--ignore-deps-validate` is used on `cleo orchestrate ready`.
 *
 * @task T1858
 */
export interface OrchestrateDepsAuditEntry {
  /** ISO-8601 timestamp of the bypass. */
  ts: string;
  /** The epic ID passed to `cleo orchestrate ready`. */
  epicId: string;
  /** Where the bypass originated: 'cli' (flag) or 'sentient' (programmatic). */
  source: 'cli' | 'sentient';
  /** Number of dep-graph issues that were bypassed. */
  issueCount: number;
  /** The actual issues that were bypassed (may be empty when valid). */
  issues: Pick<DepGraphIssue, 'code' | 'taskId' | 'epicA' | 'epicB'>[];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Append one {@link OrchestrateDepsAuditEntry} to
 * `.cleo/audit/orchestrate-deps-bypass.jsonl`.
 *
 * Errors are swallowed: an audit-write failure MUST NOT change the ready-set
 * response (follows the same pattern as `appendContractViolation` /
 * `appendWorkerMismatchAudit`).
 *
 * @param projectRoot - Absolute project root path.
 * @param entry - Audit entry to append.
 *
 * @internal
 * @task T1858
 */
export function appendDepsValidateBypassAudit(
  projectRoot: string,
  entry: OrchestrateDepsAuditEntry,
): void {
  try {
    const filePath = join(projectRoot, ORCHESTRATE_DEPS_BYPASS_AUDIT_FILE);
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf-8' });
  } catch {
    // non-fatal — audit must not block the ready-set response
  }
}

export type { EngineResult };

// ---------------------------------------------------------------------------
// Saga traversal (gh-390 / ADR-073 / T10966)
// ---------------------------------------------------------------------------

/**
 * Traversal mode for {@link orchestrateReady} and {@link orchestrateWaves}.
 *
 * @deprecated Since T10966 — after T10638, sagas use `type='saga'` with
 * `parent_id` containment. The saga walk is equivalent to the parent walk
 * (both use `parentId` filtering). All three values now resolve to the
 * same auto-detect behavior. The `via` option is retained for backward
 * compatibility but no longer changes behavior. Use the default (omit
 * `via`) to always get the correct saga-aware walk.
 *
 * @task T10638 — E10.W5 merge saga/parent walk paths
 * @task T10966 — Unify saga traversal and deep rollup Core semantics
 * @task T10968 — Deprecate dual via semantics
 */
export type OrchestrateTraversal = 'parent' | 'saga' | 'both';

/**
 * Extract member-Epic IDs from a saga via `parent_id` containment.
 *
 * @deprecated Since T10966 — use {@link resolveSagaMemberIds} from
 * `../sagas/storage.js` instead. That version includes `isSagaShape`
 * type-checking and returns `null` for non-saga tasks. This function
 * is retained for backward compatibility only.
 *
 * @param accessor - Data accessor for task lookups.
 * @param sagaId - The saga task ID.
 * @returns List of member Epic IDs.
 *
 * @task T10638 — E10.W5 switch to parent_id containment
 * @task T10968 — Deprecate dual via semantics
 */
export async function resolveSagaMembers(
  accessor: DataAccessor,
  sagaId: string,
): Promise<string[]> {
  const result = await accessor.queryTasks({ parentId: sagaId });
  return result?.tasks?.map((t) => t.id) ?? [];
}

/**
 * Load all tasks from task data.
 *
 * @param projectRoot - Optional project root path. Defaults to resolved root.
 * @returns All matched tasks, including an empty array for an empty project.
 * @throws Error when project identity or task storage cannot be read.
 */
export async function loadTasks(projectRoot?: string): Promise<Task[]> {
  const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
  return worktreeScope.run(scope, async () => {
    const accessor = await getTaskAccessor(scope.worktreeRoot);
    const result = await accessor.queryTasks({
      status: [...TASK_STATUSES] as TaskStatus[],
    });
    return result.tasks;
  });
}

/**
 * Close the records of exited workers (emitting their SubagentStop) and reap
 * dead leads (T14363), then list every worker record. Best-effort: a store
 * failure yields an empty list rather than failing the status read.
 *
 * @returns The worker records, and every dead lead record the reap found,
 *   removed or kept (T14513), so a cleanup is never silent.
 */
async function loadWorkerRecords(root: string): Promise<{
  workers: Array<WorkerRecord | OrchestrateSessionWorker>;
  reapedLeads: ReapedLead[];
}> {
  let reapedLeads: ReapedLead[] = [];
  try {
    await reconcileWorkerExits(root);
    // T14363 — a lead killed before its hooks ran gives back its mailbox,
    // epic claim and temp dir here.
    // Loaded only when a record exists, so status stays inside its gate-39 budget.
    if (hasLeadRecords(root)) {
      const { reapDeadLeads } = await import('./lead-records.js');
      reapedLeads = await reapDeadLeads(root).catch((err) => {
        getLogger('engine:orchestrate').warn({ err: String(err) }, 'lead reap failed');
        return [];
      });
    }
    const records = await listWorkerRecords(root);
    return { workers: [...records, ...(await loadSessionWorkers(root, records))], reapedLeads };
  } catch (err) {
    getLogger('engine:orchestrate').warn({ err: String(err) }, 'worker records unavailable');
    return { workers: [], reapedLeads };
  }
}

/** Live workers without a record (T15823); none, with a warning, when they cannot be read. */
async function loadSessionWorkers(
  root: string,
  records: readonly WorkerRecord[],
): Promise<OrchestrateSessionWorker[]> {
  try {
    const { listSessionWorkers } = await import('./session-workers.js');
    const recorded = records.flatMap((r) => (r.sessionId ? [r.sessionId] : []));
    return await listSessionWorkers(root, new Set(recorded));
  } catch (err) {
    getLogger('engine:orchestrate').warn({ err: String(err) }, 'session workers unavailable');
    return [];
  }
}

/**
 * The current workers for a status payload, and how many finished ones it leaves out (T16374).
 *
 * @param all - Every worker of the project.
 * @param own - Task whose workers are all listed, finished ones included.
 * @param inScope - Which other tasks count. Default: every task.
 */
function listedWorkers(
  all: readonly (WorkerRecord | OrchestrateSessionWorker)[],
  own?: string,
  inScope: (taskId: string) => boolean = () => true,
): { workers: typeof all; finishedWorkers?: { count: number; read: string } } {
  const scoped = all.filter((w) => w.taskId === own || inScope(w.taskId));
  const records = all.filter((w) => 'recordId' in w);
  // A worker known only by its session is live.
  const workers = scoped.filter(
    (w) => w.taskId === own || !('recordId' in w) || isListedWorker(w, records),
  );
  const count = scoped.length - workers.length;
  return {
    workers,
    ...(count > 0 ? { finishedWorkers: { count, read: 'cleo orchestrate status <taskId>' } } : {}),
  };
}

/** One line while workers start by themselves (T16849); nothing while that is off. */
async function runnerReport(root: string): Promise<{ workerRunner?: string }> {
  // A linked worktree has none of its own: the switch belongs to the project.
  const statePath = join(resolveStoreCleoDir(root), 'sentient-state.json');
  if (!existsSync(statePath)) return {};
  const { readSentientState } = await import('../sentient/state.js');
  const { workerRunner } = await readSentientState(statePath);
  if (!workerRunner) return {};
  const { workerRunnerStatus } = await import('../sentient/worker-runner.js');
  return { workerRunner: (await workerRunnerStatus(root, statePath)).line };
}

/** `reapedLeads` for a status payload, only when the reap found a dead lead. */
function reapReport(reapedLeads: ReapedLead[]): { reapedLeads?: ReapedLead[] } {
  return reapedLeads.length > 0 ? { reapedLeads } : {};
}

/**
 * orchestrate.status - Get orchestrator status
 *
 * @param epicId - Optional epic id to scope status to a single epic. Any task id also lists every
 *   worker of that task, finished ones with their result (T16374).
 * @param projectRoot - Optional project root path.
 * @returns Engine result with status data, plus `workers`: the current durable worker
 *   records (T14359, T16374), after emitting SubagentStop for any that have exited, then the live
 *   workers known only by their session (T15823), and
 *   `reapedLeads` when a dead lead record was found, removed or kept (T14513).
 * @task T4478
 */
export async function orchestrateStatus(
  epicId?: string,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
    return await worktreeScope.run(scope, async () => {
      const root = scope.worktreeRoot;
      const tasks = await loadTasks(root);

      if (epicId) {
        const epic = tasks.find((t) => t.id === epicId);
        if (!epic) {
          // An archived task keeps its workers findable.
          const own = (await loadWorkerRecords(root)).workers.filter((w) => w.taskId === epicId);
          if (own.length > 0) return { success: true, data: { taskId: epicId, workers: own } };
          return engineError('E_NOT_FOUND', `Epic ${epicId} not found`);
        }

        const children = tasks.filter((t) => t.parentId === epicId);
        // T12683: the same plan `orchestrate waves` prints.
        const { waves } = await planEpicWaves(
          epicId,
          await getTaskAccessor(root),
          [epicId],
          undefined,
          root,
        );
        const status = computeEpicStatus(epicId, epic.title, children, waves);
        const childIds = new Set(children.map((t) => t.id));
        const loaded = await loadWorkerRecords(root);
        const listed = listedWorkers(loaded.workers, epicId, (id) => childIds.has(id));

        return { success: true, data: { ...status, ...listed, ...reapReport(loaded.reapedLeads) } };
      }

      // No epicId - return overall status
      const status = computeOverallStatus(tasks);
      const loaded = await loadWorkerRecords(root);
      return {
        success: true,
        data: {
          ...status,
          ...(await runnerReport(root)),
          ...listedWorkers(loaded.workers),
          ...reapReport(loaded.reapedLeads),
        },
      };
    });
  } catch (err: unknown) {
    return engineError('E_GENERAL', (err as Error).message);
  }
}

/**
 * orchestrate.analyze - Dependency analysis
 *
 * @remarks
 * Loads canonical prerequisite evidence separately from selected children and their counts.
 *
 * @param epicId - Epic to analyze (required unless mode is 'critical-path').
 * @param projectRoot - Optional project root path.
 * @param mode - Analysis mode. Use 'critical-path' to delegate to orchestrateCriticalPath.
 * @returns Engine result with analysis data.
 * @example
 * ```ts
 * const analysis = await orchestrateAnalyze('T100', projectRoot);
 * ```
 * @task T4478
 */
export async function orchestrateAnalyze(
  epicId?: string,
  projectRoot?: string,
  mode?: string,
): Promise<EngineResult> {
  try {
    const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
    return await worktreeScope.run(scope, async () => {
      // Mode: critical-path (delegates to critical path engine)
      if (mode === 'critical-path') {
        const { orchestrateCriticalPath } = await import('./lifecycle-ops.js');
        return orchestrateCriticalPath(scope.worktreeRoot);
      }

      // Default mode: analysis (requires epicId)
      if (!epicId) {
        return engineError('E_INVALID_INPUT', 'epicId is required for standard analysis');
      }

      const root = scope.worktreeRoot;
      const accessor = await getTaskAccessor(root);
      const result = await analyzeEpic(epicId, root, accessor);

      // Add dependency graph and circular dep detection via core analyze module
      const tasks = await loadTasks(root);
      const children = tasks.filter((t) => t.parentId === epicId);
      const dependencyLookup = await loadReadinessDependencyLookup(tasks, accessor);
      const depAnalysis = analyzeDependencies(children, [...dependencyLookup.values()]);

      return {
        success: true,
        data: {
          epicId: result.epicId,
          epicTitle: tasks.find((t) => t.id === epicId)?.title || epicId,
          totalTasks: result.totalTasks,
          waves: result.waves,
          circularDependencies: depAnalysis.circularDependencies,
          missingDependencies: depAnalysis.missingDependencies,
          dependencyGraph: depAnalysis.dependencyGraph,
        },
      };
    });
  } catch (err: unknown) {
    const code = (err as { code?: string }).code ?? 'E_GENERAL';
    return engineError(code, (err as Error).message);
  }
}

/**
 * Options for {@link orchestrateReady}.
 *
 * @task T1858
 */
export interface OrchestrateReadyOptions {
  /**
   * When true, skip the dep-graph validation pre-check and proceed with
   * advertising the ready set regardless of graph health. The bypass is
   * audit-logged to `.cleo/audit/orchestrate-deps-bypass.jsonl`.
   *
   * CLI-only: programmatic callers (sentient tick, worktree-dispatch) MUST
   * NOT pass this flag. Bypass logic lives here so the sentinel is enforced
   * at the call-site closest to the source of truth.
   */
  ignoreDepsValidate?: boolean;

  /**
   * Traversal mode for resolving the epic's children (ADR-073 / gh-390).
   *
   * @deprecated Since T10966 — sagas are auto-detected via `isSagaShape`.
   * All three values now produce the same behavior (auto-detect + saga walk
   * when applicable). Omit this field to get the default correct behavior.
   *
   * @bug gh-390
   * @adr ADR-073
   * @task T9839
   * @task T10968 — Deprecate dual via semantics
   */
  via?: OrchestrateTraversal;
}

/**
 * orchestrate.ready - Get parallel-safe tasks (ready to execute)
 *
 * Before advertising the ready set, runs dep-graph validation over the epic's
 * children and respects `LifecycleConfig.mode`:
 *
 * - `strict`   — if `!valid`, refuse with `E_DEP_GRAPH_INVALID` + issues
 * - `advisory` — if `!valid`, warn in the response but proceed
 * - `off`      — skip validation entirely
 *
 * The `opts.ignoreDepsValidate` flag (CLI-only, audit-logged) bypasses the
 * check regardless of mode.
 *
 * @param epicId - Epic to find ready tasks for.
 * @param projectRoot - Optional project root path.
 * @param opts - Optional behaviour flags (see {@link OrchestrateReadyOptions}).
 * @returns Engine result with ready tasks data.
 * @task T4478
 * @task T1858
 */
export async function orchestrateReady(
  epicId: string,
  projectRoot?: string,
  opts?: OrchestrateReadyOptions,
): Promise<EngineResult> {
  try {
    const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
    return await worktreeScope.run(scope, async () => {
      if (!epicId) {
        return engineError('E_INVALID_INPUT', 'epicId is required');
      }

      const root = scope.worktreeRoot;
      // T929: verify the epic exists before computing the ready-set so that a
      // nonexistent epicId returns E_NOT_FOUND (exit 4) instead of success:{total:0}.
      const tasks = await loadTasks(root);
      const epic = tasks.find((t) => t.id === epicId);
      if (!epic) {
        return engineError('E_NOT_FOUND', `Epic ${epicId} not found`);
      }

      // ---------------------------------------------------------------------------
      // T1858: dep-graph validation pre-step (shared between parent + saga modes)
      // ---------------------------------------------------------------------------
      const config = await loadConfig(root);
      const lifecycleMode = config.lifecycle?.mode ?? 'strict';

      let depsWarning: string | undefined;

      // Helper: filter issues to only those that are actionable blockers for
      // the epic ready-set check. Excludes:
      //   - E_ORPHAN: project-level concern, not specific to the epic ready-check.
      //   - E_MISSING_REF where the referenced task EXISTS project-wide (cross-epic
      //     deps that are outside the scoped set are not truly missing).
      const projectTaskIds = new Set(tasks.map((t) => t.id));
      const toBlockerIssues = (issues: ReturnType<typeof runValidation>['issues']) =>
        issues.filter((i) => {
          if (i.code === 'E_ORPHAN') return false;
          if (i.code === 'E_MISSING_REF') {
            // relatedIds contains the dep ID that was reported missing in the scope.
            // If it actually exists project-wide, it's just a cross-epic dep — not a
            // true missing reference.
            return (i.relatedIds ?? []).some((depId) => !projectTaskIds.has(depId));
          }
          return true;
        });

      if (opts?.ignoreDepsValidate) {
        // Bypass requested — audit-log it regardless of mode, then skip check.
        const validation = runValidation(tasks, { epicId });
        const blockerIssues = toBlockerIssues(validation.issues);
        appendDepsValidateBypassAudit(root, {
          ts: new Date().toISOString(),
          epicId,
          source: 'cli',
          issueCount: blockerIssues.length,
          issues: blockerIssues.map(({ code, taskId, epicA, epicB }) => ({
            code,
            taskId,
            epicA,
            epicB,
          })),
        });
      } else if (lifecycleMode !== 'off') {
        const validation = runValidation(tasks, { epicId });
        const blockerIssues = toBlockerIssues(validation.issues);
        const isValid = blockerIssues.length === 0;

        if (!isValid) {
          const summary = `Dep graph has ${blockerIssues.length} issue(s): ${[...new Set(blockerIssues.map((i) => i.code))].join(', ')}`;

          if (lifecycleMode === 'strict') {
            return engineError('E_DEP_GRAPH_INVALID', summary, {
              details: { issueCount: blockerIssues.length, issues: blockerIssues },
            });
          }
          // advisory: warn + proceed
          depsWarning = summary;
        }
      }
      // mode === 'off': skip validation entirely
      // ---------------------------------------------------------------------------

      // -------------------------------------------------------------------------
      // T10966: Saga-aware traversal — always auto-detect saga shape.
      //
      // After T10638, sagas use `type='saga'` with `parent_id` containment.
      // The `via` parameter is deprecated (T10968); all callers get the same
      // auto-detect behavior. Saga members are recursed into per-member; the
      // result is the deduplicated union of ready tasks across all members.
      // -------------------------------------------------------------------------
      // T10331 (Saga T10326 W2.B): dual-shape saga detection via isSagaShape.
      const sagaShaped = isSagaShape(epic);

      const accessor = await getTaskAccessor(root);

      type ReadyTaskOut = {
        id: string;
        title: string;
        priority: string;
        depends: string[];
      };

      // One ranking context for the whole call — the project context `cleo next`
      // ranks with (T12692), so the ready set and the focus ready wave match it.
      const rankReadyOut = async (items: ReadyTaskOut[]): Promise<ReadyTaskOut[]> => {
        if (items.length < 2) return items;
        const { ctx } = await loadRankingContext(accessor, tasks, { cwd: root });
        const byId = new Map(tasks.map((task) => [task.id, task] as const));
        return orderByRanking(items, (t) => t.id, byId, ctx);
      };

      if (sagaShaped) {
        // T10966: use canonical resolveSagaMemberIds (with type-checking).
        const memberIds = await resolveSagaMemberIds(accessor, epicId);
        const members = memberIds ?? [];

        const seenIds = new Set<string>();
        const aggregated: ReadyTaskOut[] = [];
        let aggregatedAllCount = 0;
        let aggregatedBlockedCount = 0;
        const skippedNested: string[] = [];
        const sagaInFlight: string[] = [];

        for (const memberId of members) {
          // Recursion safety: sagas SHOULD NOT nest (ADR-073). If a member is
          // itself saga-shaped, skip it and surface the anomaly in meta rather
          // than recursing — preserves O(N) aggregation.
          const memberTask = tasks.find((t) => t.id === memberId);
          if (memberTask && isSagaShape(memberTask)) {
            skippedNested.push(memberId);
            continue;
          }

          const memberReady = await getReadyTasks(memberId, root, accessor);
          aggregatedAllCount += memberReady.length;
          aggregatedBlockedCount += memberReady.filter(
            (t) => !t.ready && t.blockers.length > 0,
          ).length;

          for (const t of memberReady) {
            // T14133: a claimed task is being worked; never a fresh candidate.
            if (t.inFlight && !sagaInFlight.includes(t.taskId)) sagaInFlight.push(t.taskId);
            if (!t.ready || t.inFlight) continue;
            if (seenIds.has(t.taskId)) continue;
            seenIds.add(t.taskId);
            aggregated.push({
              id: t.taskId,
              title: t.title,
              priority: t.priority,
              depends: t.depends,
            });
          }
        }

        // T12692: THE comparator (D11161), the same ranking as `cleo next`.
        const sagaReady = await rankReadyOut(aggregated);

        let reason: string | undefined;
        if (sagaReady.length === 0) {
          if (members.length === 0) {
            reason = 'saga has no member epics';
          } else if (aggregatedAllCount === 0) {
            reason = 'saga members have no children';
          } else if (aggregatedBlockedCount === aggregatedAllCount) {
            reason = 'all saga-member tasks have unmet dependencies';
          } else {
            reason = 'no saga-member tasks with unmet dependencies found';
          }
        }

        // T12000: annotate which ready tasks are admittable now vs deferred so
        // orchestrators size their fan-out to host capacity (Never-OOM).
        const admission = await computeAgentAdmission(
          sagaReady.map((t) => t.id),
          {
            inFlight: sagaInFlight,
          },
        );

        return {
          success: true,
          data: {
            epicId,
            readyTasks: sagaReady,
            total: sagaReady.length,
            via: 'saga' as const,
            sagaMembers: members,
            admission,
            ...(skippedNested.length > 0 && { sagaNestedSkipped: skippedNested }),
            ...(reason !== undefined && { reason }),
            ...(depsWarning !== undefined && { depsWarning }),
          },
        };
      }

      // Regular epic: walk parentId.
      const readyTasks = await getReadyTasks(epicId, root, accessor);
      // T14133: a claimed task is in flight, reported apart from the candidates.
      const ready = readyTasks.filter((t) => t.ready && !t.inFlight);
      const inFlight = readyTasks.filter((t) => t.inFlight).map((t) => t.taskId);

      // T929: when no tasks are ready, include a diagnostic reason so callers
      // can distinguish "all done" from "all blocked" without a second query.
      let reason: string | undefined;
      if (ready.length === 0) {
        const all = readyTasks;
        const blockedCount = all.filter((t) => !t.ready && t.blockers.length > 0).length;
        if (all.length === 0) {
          reason = 'epic has no children';
        } else if (blockedCount === all.length) {
          reason = 'all children have unmet dependencies';
        } else if (inFlight.length > 0) {
          reason = 'every ready task is in flight (claimed by a working session)';
        } else {
          reason = 'no tasks with unmet dependencies found; check child task statuses';
        }
      }

      // T12692: THE comparator (D11161), the same ranking as `cleo next`.
      const readyOut = await rankReadyOut(
        ready.map((t) => ({
          id: t.taskId,
          title: t.title,
          priority: t.priority,
          depends: t.depends,
        })),
      );
      // T12000: annotate which ready tasks are admittable now vs deferred so
      // orchestrators size their fan-out to host capacity (Never-OOM).
      const admission = await computeAgentAdmission(
        readyOut.map((t) => t.id),
        { inFlight },
      );

      return {
        success: true,
        data: {
          epicId,
          readyTasks: readyOut,
          total: readyOut.length,
          via: 'parent' as const,
          admission,
          ...(reason !== undefined && { reason }),
          ...(depsWarning !== undefined && { depsWarning }),
        },
      };
    });
  } catch (err: unknown) {
    const code = (err as { code?: string }).code ?? 'E_GENERAL';
    return engineError(code, (err as Error).message);
  }
}

/**
 * orchestrate.next - Next task to spawn
 *
 * @param epicId - Epic to find the next task in.
 * @param projectRoot - Optional project root path.
 * @returns Engine result with next task data.
 * @task T4478
 */
export async function orchestrateNext(epicId: string, projectRoot?: string): Promise<EngineResult> {
  try {
    const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
    return await worktreeScope.run(scope, async () => {
      if (!epicId) {
        return engineError('E_INVALID_INPUT', 'epicId is required');
      }

      const root = scope.worktreeRoot;
      const accessor = await getTaskAccessor(root);
      // T12692: THE comparator (D11161) — the same order as `cleo next`.
      const ready = await getRankedReadyTasks(epicId, root, accessor);
      const nextTask = ready[0];

      if (!nextTask) {
        return {
          success: true,
          data: {
            epicId,
            nextTask: null,
            message: 'No tasks ready to spawn. All pending tasks may have unmet dependencies.',
          },
        };
      }

      return {
        success: true,
        data: {
          epicId,
          nextTask: { id: nextTask.taskId, title: nextTask.title, priority: nextTask.priority },
          alternatives: ready
            .slice(1, 4)
            .map((t) => ({ id: t.taskId, title: t.title, priority: t.priority })),
          totalReady: ready.length,
        },
      };
    });
  } catch (err: unknown) {
    const code = (err as { code?: string }).code ?? 'E_GENERAL';
    return engineError(code, (err as Error).message);
  }
}

/**
 * Options for {@link orchestrateWaves}.
 *
 * @deprecated Since T10966 — the `via` field is retained for backward
 * compatibility only. Sagas are auto-detected via `isSagaShape`; all
 * callers get the correct saga-aware walk regardless of `via` value.
 *
 * @bug gh-390
 * @adr ADR-073
 * @task T9839
 * @task T10968 — Deprecate dual via semantics
 */
export interface OrchestrateWavesOptions {
  /**
   * Omit finished (`completed`) waves from the listing. Wave numbers are
   * stable, so the remaining waves keep theirs (T12682).
   */
  hideCompleted?: boolean;
  /**
   * Traversal mode for resolving the epic's children — see
   * {@link OrchestrateTraversal}. Default is auto-detect.
   *
   * @deprecated Since T10966 — no longer changes behavior.
   * Sagas are auto-detected via `isSagaShape`.
   *
   * @bug gh-390
   * @adr ADR-073
   * @task T9839
   * @task T10968 — Deprecate dual via semantics
   */
  via?: OrchestrateTraversal;
}

/**
 * orchestrate.waves - Compute dependency waves
 *
 * For regular epics the wave plan is `getEnrichedWaves(epicId)`. Sagas select
 * their member epics' children and compute one dependency graph across them.
 * Containment controls selection; explicit hard dependencies control ordering
 * and current readiness, including dependencies outside the selected population.
 *
 * @param epicId - Epic to compute waves for.
 * @param projectRoot - Optional project root path.
 * @param opts - `hideCompleted` omits finished waves; `via` is deprecated (ignored since T10966).
 * @returns Engine result with wave data.
 * @task T4478
 * @bug gh-390
 * @adr ADR-073
 */
export async function orchestrateWaves(
  epicId: string,
  projectRoot?: string,
  opts?: OrchestrateWavesOptions,
): Promise<EngineResult> {
  try {
    const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
    return await worktreeScope.run(scope, async () => {
      if (!epicId) {
        return engineError('E_INVALID_INPUT', 'epicId is required');
      }

      const root = scope.worktreeRoot;
      const accessor = await getTaskAccessor(root);

      // gh-390 / ADR-073: detect saga shape so we walk the groups relation.
      const epic = await accessor.loadSingleTask(epicId);
      if (!epic) {
        return engineError('E_NOT_FOUND', `Epic ${epicId} not found`);
      }

      // T10966: Saga-aware traversal — always auto-detect saga shape.
      // After T10638, sagas use `type='saga'` with `parent_id` containment.
      // T10331 (Saga T10326 W2.B): dual-shape saga detection via isSagaShape.
      const sagaShaped = isSagaShape(epic);
      // T12692: members of each wave in THE comparator's order, ranked with the
      // same project context as `cleo next`. Wave numbers stay structural.
      const { ctx: ranking } = await loadRankingContext(accessor, undefined, { cwd: root });

      if (!sagaShaped) {
        const result = await getEnrichedWaves(epicId, root, accessor, [epicId], ranking);
        // T12000: admission over the first actionable (non-completed) wave —
        // the tasks an orchestrator would spawn next — so the fan-out is sized
        // to host capacity (Never-OOM).
        const admission = await computeAgentAdmission(firstActionableWaveTaskIds(result.waves));
        return {
          success: true,
          data: {
            ...result,
            waves: visibleWaves(result.waves, opts),
            via: 'parent' as const,
            admission,
          },
        };
      }

      // Saga containment selects tasks; one graph preserves cross-member dependencies.
      const memberIds = await resolveSagaMemberIds(accessor, epicId);
      const members = memberIds ?? [];
      const skippedNested: string[] = [];
      const selectedMembers: string[] = [];

      for (const memberId of members) {
        const memberTask = await accessor.loadSingleTask(memberId);
        // T10331 (Saga T10326 W2.B): dual-shape saga detection via isSagaShape.
        if (memberTask && isSagaShape(memberTask)) {
          skippedNested.push(memberId);
          continue;
        }
        selectedMembers.push(memberId);
      }

      const result = await getEnrichedWaves(epicId, root, accessor, selectedMembers, ranking);
      const admission = await computeAgentAdmission(firstActionableWaveTaskIds(result.waves));

      return {
        success: true,
        data: {
          epicId,
          waves: visibleWaves(result.waves, opts),
          totalWaves: result.totalWaves,
          totalTasks: result.totalTasks,
          via: 'saga' as const,
          sagaMembers: members,
          admission,
          ...(skippedNested.length > 0 && { sagaNestedSkipped: skippedNested }),
        },
      };
    });
  } catch (err: unknown) {
    const code = (err as { code?: string }).code ?? 'E_GENERAL';
    return engineError(code, (err as Error).message);
  }
}

/**
 * Task IDs of the first actionable (non-completed) wave — the set an
 * orchestrator would spawn next. Empty when every wave is complete. Used to
 * scope the {@link AgentAdmission} annotation to the immediately-relevant fan-out
 * rather than the entire (largely future) wave plan.
 *
 * @task T12000
 */
/** The listed waves: all, or without finished ones under `hideCompleted` (numbers unchanged). */
function visibleWaves(
  waves: EnrichedWave[],
  opts: OrchestrateWavesOptions | undefined,
): EnrichedWave[] {
  return opts?.hideCompleted ? waves.filter((w) => w.status !== 'completed') : waves;
}

function firstActionableWaveTaskIds(waves: readonly EnrichedWave[]): string[] {
  const actionable = waves.find((w) => w.status !== 'completed');
  return actionable ? actionable.tasks.filter((task) => task.ready).map((task) => task.id) : [];
}

/**
 * orchestrate.context - Context usage check
 *
 * @param epicId - Optional epic to scope context estimate to.
 * @param projectRoot - Optional project root path.
 * @returns Engine result with context estimate data.
 * @task T4478
 */
export async function orchestrateContext(
  epicId?: string,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
    return await worktreeScope.run(scope, async () => {
      const root = scope.worktreeRoot;
      const tasks = await loadTasks(root);

      let taskCount = tasks.length;
      if (epicId) {
        taskCount = tasks.filter((t) => t.parentId === epicId).length;
      }

      const contextData = estimateContext(taskCount, root, epicId);
      return { success: true, data: contextData };
    });
  } catch (err: unknown) {
    return engineError('E_GENERAL', (err as Error).message);
  }
}

/**
 * orchestrate.validate - Validate spawn readiness for a task
 *
 * @param taskId - Task to validate.
 * @param projectRoot - Optional project root path.
 * @returns Engine result with validation data.
 * @task T4478
 */
export async function orchestrateValidate(
  taskId: string,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
    return await worktreeScope.run(scope, async () => {
      if (!taskId) {
        return engineError('E_INVALID_INPUT', 'taskId is required');
      }

      const root = scope.worktreeRoot;
      const accessor = await getTaskAccessor(root);
      const result = await validateSpawnReadiness(taskId, root, accessor);
      return { success: true, data: result };
    });
  } catch (err: unknown) {
    return engineError('E_VALIDATION', (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// orchestrate.report — grouped readiness report
// ---------------------------------------------------------------------------

/** @task T10631 */
const DEFAULT_REPORT_PAGE_SIZE = 50;
/** @task T10631 */
const MAX_REPORT_PAGE_SIZE = 200;

/**
 * orchestrate.report — Grouped readiness report
 *
 * @remarks
 * Classifies pending, active and manually blocked children of an epic into one of
 * five readiness groups: ready, blocked (has unmet deps), blockedBy (lists
 * specific blocker IDs), gateBlocked (gates like implemented/testsPassed/
 * qaPassed not satisfied), or invalid (structural issues like missing
 * dependencies or circular chains).
 *
 * Supports pagination via `page` and `pageSize`. Aligns its ready-group
 * frontier with `orchestrate.ready` / `orchestrate.next`.
 *
 * @param epicId - Epic to compute the report for.
 * @param projectRoot - Optional project root path.
 * @param params - Pagination options.
 * @returns Engine result with grouped readiness report.
 * @example
 * ```ts
 * const report = await orchestrateReport('T100', projectRoot);
 * ```
 * @task T10631
 */
export async function orchestrateReport(
  epicId: string,
  projectRoot?: string,
  params?: OrchestrateReportParams,
): Promise<EngineResult> {
  try {
    const scope = captureProjectScope(projectRoot ?? getProjectRoot(), worktreeScope.getStore());
    return await worktreeScope.run(scope, async () => {
      if (!epicId) {
        return engineError('E_INVALID_INPUT', 'epicId is required');
      }

      const root = scope.worktreeRoot;
      const tasks = await loadTasks(root);

      const epic = tasks.find((t) => t.id === epicId);
      if (!epic) {
        return engineError('E_NOT_FOUND', `Epic ${epicId} not found`);
      }

      const children = tasks.filter((t) => t.parentId === epicId);
      const accessor = await getTaskAccessor(root);
      const dependencyLookup = await loadReadinessDependencyLookup(tasks, accessor);

      // Classification buckets
      const ready: OrchestrateReportEntry[] = [];
      const blocked: OrchestrateReportEntry[] = [];
      const blockedBy: OrchestrateReportEntry[] = [];
      const gateBlocked: OrchestrateReportEntry[] = [];
      const invalid: OrchestrateReportEntry[] = [];

      const depAnalysis = analyzeDependencies(children, [...dependencyLookup.values()]);
      const missingDepIds = new Set(depAnalysis.missingDependencies.map((m) => m.missingDep));
      const circularInvolved = new Set<string>();
      for (const chain of depAnalysis.circularDependencies) {
        for (const id of chain) circularInvolved.add(id);
      }

      for (const task of children) {
        // Skip terminal states
        if (
          task.status === 'done' ||
          task.status === 'cancelled' ||
          task.status === 'archived' ||
          task.status === 'proposed'
        )
          continue;

        const deps: string[] = task.depends ?? [];
        const unmetDeps = getReadinessDependencyBlockers(deps, dependencyLookup);
        const gates = task.gates ?? {};

        // --- Invalid classification ---
        const hasMissingDeps = deps.some((d: string) => missingDepIds.has(d));
        const isCircular = circularInvolved.has(task.id);

        if (hasMissingDeps || isCircular) {
          const reasons: string[] = [];
          if (hasMissingDeps) reasons.push('missing-dep');
          if (isCircular) reasons.push('circular-dep');
          invalid.push({
            id: task.id,
            title: task.title,
            priority: task.priority ?? 'medium',
            status: task.status,
            reason: reasons.join(', '),
          });
          continue;
        }

        // --- Gate-blocked classification ---
        const requiredGates = ['implemented', 'testsPassed', 'qaPassed'];
        const failedGates = requiredGates.filter((g) => gates[g] === false);
        // A task is gate-blocked only if at least one required gate is explicitly false.
        // Missing/undefined gates (common for pending tasks) do NOT classify as gate-blocked.
        if (failedGates.length > 0) {
          const gateSummary: Record<string, boolean> = {};
          for (const g of requiredGates) {
            gateSummary[g] = gates[g] === true;
          }
          gateBlocked.push({
            id: task.id,
            title: task.title,
            priority: task.priority ?? 'medium',
            status: task.status,
            reason:
              failedGates.length > 0
                ? `gates-failed: ${failedGates.join(',')}`
                : 'gates-incomplete',
            gates: gateSummary,
          });
          continue;
        }

        // --- Blocked-by classification ---
        if (unmetDeps.length > 0) {
          blockedBy.push({
            id: task.id,
            title: task.title,
            priority: task.priority ?? 'medium',
            status: task.status,
            reason: unmetDeps.join(', '),
          });
          // Also add to plain "blocked" for the broader blocked group
          blocked.push({
            id: task.id,
            title: task.title,
            priority: task.priority ?? 'medium',
            status: task.status,
            reason: `${unmetDeps.length} unmet dep(s)`,
          });
          continue;
        }

        if (task.status === 'blocked') {
          blocked.push({
            id: task.id,
            title: task.title,
            priority: task.priority,
            status: task.status,
            reason: task.blockedBy ?? 'status: blocked',
          });
          continue;
        }

        // --- Ready classification ---
        ready.push({
          id: task.id,
          title: task.title,
          priority: task.priority ?? 'medium',
          status: task.status,
          reason: 'ready',
        });
      }

      // Build groups
      const groups: OrchestrateReportGroup[] = [
        {
          group: 'ready',
          label: 'Ready — parallel-safe, actionable now',
          count: ready.length,
          tasks: ready,
        },
        {
          group: 'blocked',
          label: 'Blocked — has unmet dependency counts',
          count: blocked.length,
          tasks: blocked,
        },
        {
          group: 'blockedBy',
          label: 'Blocked-by — lists specific blocker task IDs',
          count: blockedBy.length,
          tasks: blockedBy,
        },
        {
          group: 'gateBlocked',
          label: 'Gate-blocked — gates (implemented/testsPassed/qaPassed) not satisfied',
          count: gateBlocked.length,
          tasks: gateBlocked,
        },
        {
          group: 'invalid',
          label: 'Invalid — missing or circular dependencies',
          count: invalid.length,
          tasks: invalid,
        },
      ];

      // Pagination
      const pageSize = Math.min(params?.pageSize ?? DEFAULT_REPORT_PAGE_SIZE, MAX_REPORT_PAGE_SIZE);
      const page = Math.max(params?.page ?? 1, 1);
      const totalEntries = groups.reduce((sum, g) => sum + g.count, 0);
      const totalPages = Math.max(1, Math.ceil(totalEntries / pageSize));

      // Apply pagination — slice tasks across all groups
      if (totalEntries > pageSize) {
        const startIdx = (page - 1) * pageSize;
        const endIdx = startIdx + pageSize;
        let globalIdx = 0;

        for (const group of groups) {
          const groupStart = globalIdx;
          const groupEnd = globalIdx + group.tasks.length;

          if (groupEnd <= startIdx || groupStart >= endIdx) {
            // Group entirely outside the current page
            group.tasks = [];
          } else {
            const sliceStart = Math.max(0, startIdx - groupStart);
            const sliceEnd = Math.min(group.tasks.length, endIdx - groupStart);
            group.tasks = group.tasks.slice(sliceStart, sliceEnd);
          }

          globalIdx = groupEnd;
        }
      }

      return {
        success: true,
        data: {
          epicId,
          epicTitle: epic.title,
          totalTasks: children.length,
          groups,
          pagination: {
            page,
            pageSize,
            totalPages,
            totalEntries,
          },
        },
      };
    });
  } catch (err: unknown) {
    const code = (err as { code?: string }).code ?? 'E_GENERAL';
    return engineError(code, (err as Error).message);
  }
}
