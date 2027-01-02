/**
 * Tasks Domain Handler (Dispatch Layer)
 *
 * Handles all task CRUD and non-CRUD operations: show, list, find, exists,
 * tree, blockers, depends, analyze, next, relates, complexity.estimate,
 * current, add, update, complete, delete, archive, restore, reparent,
 * promote, reorder, relates.add, relates.remove, start, stop,
 * sync.reconcile, sync.links, sync.links.remove,
 * saga.create, saga.add, saga.detach, saga.list, saga.members, saga.rollup,
 * saga.repair, saga.reconcile.
 *
 * Query operations delegate to task-engine; start/stop/current delegate
 * to session-engine (which hosts task-work functions).
 *
 * Param extraction is type-safe via OpsFromCore<typeof coreTasks.tasksCoreOps>
 * (T1445 — OpsFromCore inference migration). Zero per-op Params/Result
 * imports from contracts. Zero `as X` param casts at call sites.
 *
 * @epic T4820
 * @task T4818
 * @task T1425 — typed-dispatch migration
 * @task T1445 — OpsFromCore inference migration
 */

import type { tasks as coreTasks } from '@cleocode/core';
import { TASKS_SUGGESTED_NEXT_BUILDERS } from '@cleocode/core/dispatch/suggested-next';
import { getLogger } from '@cleocode/core/logger';
import { getProjectRoot } from '@cleocode/core/project-scope';
import {
  defineTypedHandler,
  lafsError,
  lafsSuccess,
  type OpsFromCore,
  typedDispatch,
  wrapCoreResult,
} from '../adapters/typed.js';
import type { DispatchResponse, DomainHandler, GatewaySource } from '../types.js';
import {
  envelopeToEngineResult,
  errorResult,
  handleErrorResult,
  unsupportedOp,
  wrapResult,
} from './_base.js';
import { lazyOperation } from './lazy.js';

// CORE operations load on first call, so a command loads only the modules its
// own operation uses: `cleo show` never loads sagas, sync or archive (T13126).
// Saga core ops — pure business logic moved out of dispatch in T10124.
// T10117 adds `sagaRepair` (`saga.repair`) for I5 violation cleanup.
// T10118 adds the `detach` op for repair of nested-saga relations.
// T10121 adds the `reconcile` op for idempotent cron-safe auto-close repair.
const coreSagaAdd = lazyOperation(async () => (await import('@cleocode/core/sagas')).sagaAdd);
const coreSagaCreate = lazyOperation(async () => (await import('@cleocode/core/sagas')).sagaCreate);
const coreSagaDetach = lazyOperation(
  async () => (await import('@cleocode/core/sagas')).detachSagaMember,
);
const coreSagaList = lazyOperation(async () => (await import('@cleocode/core/sagas')).sagaList);
const coreSagaMembers = lazyOperation(
  async () => (await import('@cleocode/core/sagas')).sagaMembers,
);
const coreSagaReconcile = lazyOperation(
  async () => (await import('@cleocode/core/sagas')).reconcileSaga,
);
const coreSagaRepair = lazyOperation(async () => (await import('@cleocode/core/sagas')).repairSaga);
const coreSagaRollup = lazyOperation(async () => (await import('@cleocode/core/sagas')).sagaRollup);
const taskCurrentGet = lazyOperation(
  async () => (await import('@cleocode/core/session/task-current')).taskCurrentGet,
);
const checkClaimFence = lazyOperation(
  async () => (await import('@cleocode/core/tasks/claim-fence')).checkClaimFence,
);
const taskStart = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).taskStart,
);
const taskStop = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).taskStop,
);
const taskWorkHistory = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).taskWorkHistory,
);
const reqAdd = lazyOperation(async () => (await import('@cleocode/core/tasks/req')).reqAdd);
const reqReplace = lazyOperation(async () => (await import('@cleocode/core/tasks/req')).reqReplace);
const reqMove = lazyOperation(async () => (await import('@cleocode/core/tasks/req')).reqMove);
const reqList = lazyOperation(async () => (await import('@cleocode/core/tasks/req')).reqList);
const reqMigrate = lazyOperation(async () => (await import('@cleocode/core/tasks/req')).reqMigrate);
const tasksAddBatchOp = lazyOperation(
  async () => (await import('@cleocode/core/tasks/add-batch')).tasksAddBatchOp,
);
const taskArchive = lazyOperation(
  async () => (await import('@cleocode/core/tasks/archive')).taskArchive,
);
const completeTaskStrict = lazyOperation(
  async () => (await import('@cleocode/core/tasks/complete')).completeTaskStrict,
);
const taskDecompose = lazyOperation(
  async () => (await import('@cleocode/core/tasks/decompose')).taskDecompose,
);
const taskDelete = lazyOperation(
  async () => (await import('@cleocode/core/tasks/delete')).taskDelete,
);
const taskAnalyze = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskAnalyze,
);
const taskAssignee = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskAssignee,
);
const taskBlockers = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskBlockers,
);
const taskBulkMove = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskBulkMove,
);
const taskCancel = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskCancel,
);
const taskImpact = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskImpact,
);
const taskNext = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskNext,
);
const taskRelates = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskRelates,
);
const taskRelatesAdd = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskRelatesAdd,
);
const taskRelatesAddBatch = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskRelatesAddBatch,
);
const taskRelatesFind = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskRelatesFind,
);
const taskRelatesRemove = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskRelatesRemove,
);
const taskReopen = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskReopen,
);
const taskReorder = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskReorder,
);
const taskReorderRank = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskReorderRank,
);
const taskReparent = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskReparent,
);
const taskRestore = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskRestore,
);
const taskContainmentTree = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskContainmentTree,
);
const taskGraphRollup = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskGraphRollup,
);
const taskGraphFrontier = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskGraphFrontier,
);
const taskGraphTraverse = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskGraphTraverse,
);
const taskGraphAudit = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskGraphAudit,
);
const taskCompletionList = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskCompletionList,
);
const taskCompletionExplain = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskCompletionExplain,
);
const taskCompletionEvaluate = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskCompletionEvaluate,
);
const taskUnarchive = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap')).taskUnarchive,
);
const taskClaim = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskClaim,
);
const taskComplexityEstimate = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskComplexityEstimate,
);
const taskContext = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskContext,
);
const taskDepends = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskDepends,
);
const taskDepsCycles = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskDepsCycles,
);
const taskDepsOverview = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskDepsOverview,
);
const taskDepsTree = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskDepsTree,
);
const taskDepsValidate = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskDepsValidate,
);
const taskHistory = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskHistory,
);
const taskRankingHistory = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskRankingHistory,
);
const taskRankingRevert = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskRankingRevert,
);
const taskSlice = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskSlice,
);
const taskUnclaim = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskUnclaim,
);
const taskClaimShow = lazyOperation(
  async () => (await import('@cleocode/core/tasks/engine-wrap-ops')).taskClaimShow,
);
const taskFind = lazyOperation(async () => (await import('@cleocode/core/tasks/find')).taskFind);
const taskLabelList = lazyOperation(
  async () => (await import('@cleocode/core/tasks/labels')).taskLabelList,
);
const taskList = lazyOperation(async () => (await import('@cleocode/core/tasks/list')).taskList);
const taskPlan = lazyOperation(async () => (await import('@cleocode/core/tasks/plan')).taskPlan);
const readPlans = lazyOperation(async () => (await import('@cleocode/core/plan/view')).readPlans);
const taskReconcileScope = lazyOperation(
  async () => (await import('@cleocode/core/tasks/reconcile-scope')).taskReconcileScope,
);
const addTaskWithSessionScope = lazyOperation(
  async () => (await import('@cleocode/core/tasks/session-scope')).addTaskWithSessionScope,
);
const taskShowOperation = lazyOperation(
  async () => (await import('@cleocode/core/tasks/show')).taskShowOperation,
);
const taskSyncLinks = lazyOperation(
  async () => (await import('@cleocode/core/tasks/sync-ops')).taskSyncLinks,
);
const taskSyncLinksRemove = lazyOperation(
  async () => (await import('@cleocode/core/tasks/sync-ops')).taskSyncLinksRemove,
);
const taskSyncReconcile = lazyOperation(
  async () => (await import('@cleocode/core/tasks/sync-ops')).taskSyncReconcile,
);
const taskUpdate = lazyOperation(
  async () => (await import('@cleocode/core/tasks/update')).taskUpdate,
);

// ---------------------------------------------------------------------------
// OpsFromCore inference (T1445 — Core as type SSoT)
//
// TasksOps is derived from the Core operation signature registry so that
// params/results are always in sync with Core's declared contracts, not
// manually duplicated in the dispatch layer.
// ---------------------------------------------------------------------------

type TasksOps = OpsFromCore<typeof coreTasks.tasksCoreOps>;
type LafsEnvelope<T = unknown> = ReturnType<typeof wrapCoreResult<T>>;

// ---------------------------------------------------------------------------
// Typed inner handler (T1425 / T1445 — typed-dispatch + OpsFromCore migration)
//
// The typed handler holds all per-op logic with fully-narrowed params.
// The outer DomainHandler class delegates to it so the registry sees the
// expected query/mutate interface while every param access is type-safe.
// ---------------------------------------------------------------------------

const _tasksTypedHandler = defineTypedHandler<TasksOps>('tasks', {
  // -------------------------------------------------------------------------
  // Query ops
  // -------------------------------------------------------------------------

  show: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskShowOperation(projectRoot, params), 'show');
  },

  list: async (params) => {
    const projectRoot = getProjectRoot();
    const result = await taskList(projectRoot, {
      parent: params.parent,
      status: params.status,
      priority: params.priority,
      type: params.type,
      // T12120 (GH #1245/#1246) — these two axes were missing here as well as
      // at every other layer of the relay; omitting them here silently drops
      // the filter after the CLI has already accepted it.
      severity: params.severity,
      kind: params.kind,
      phase: params.phase,
      label: params.label,
      children: params.children,
      limit: params.limit,
      offset: params.offset,
      compact: params.compact,
      includeArchive: params.includeArchive,
    });
    if (!result.success) {
      return lafsError(
        String(result.error?.code ?? 'E_INTERNAL'),
        result.error?.message ?? 'Unknown error',
        'list',
      );
    }
    // Attach page metadata if present in engine result
    if (result.page) {
      return { success: true as const, data: result.data, page: result.page };
    }
    return lafsSuccess(result.data, 'list');
  },

  find: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskFind(projectRoot, params.query, params.limit, {
        id: params.id,
        exact: params.exact,
        fuzzy: params.fuzzy,
        field: params.field,
        status: params.status,
        includeArchive: params.includeArchive,
        offset: params.offset,
        fields: params.fields,
        verbose: params.verbose,
        // T944/T9072: kind filter
        kind: params.kind,
        // T9905: unified urgency surface
        urgent: params.urgent,
        // T9904: label filter — `cleo find --label <name>` (closes GH#393).
        label: params.label,
        // T10108: parent filter — `cleo find --parent <id>`. Saga-aware via
        // resolveSagaMemberIds (ADR-073 §1) so saga members surface through
        // the same routing as `cleo list --parent`.
        parent: params.parent,
        // T14929: `cleo find` leaves out terminal tasks unless --all.
        openOnly: params.openOnly,
      }),
      'find',
    );
  },

  tree: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskContainmentTree(projectRoot, params), 'tree');
  },

  rollup: async (params) =>
    wrapCoreResult(await taskGraphRollup(getProjectRoot(), params), 'rollup'),
  frontier: async (params) =>
    wrapCoreResult(await taskGraphFrontier(getProjectRoot(), params), 'frontier'),
  traverse: async (params) =>
    wrapCoreResult(await taskGraphTraverse(getProjectRoot(), params), 'traverse'),
  'workgraph.audit': async (params) =>
    wrapCoreResult(await taskGraphAudit(getProjectRoot(), params), 'workgraph.audit'),
  'completion.list': async (params) =>
    wrapCoreResult(await taskCompletionList(getProjectRoot(), params), 'completion.list'),
  'completion.explain': async (params) =>
    wrapCoreResult(await taskCompletionExplain(getProjectRoot(), params), 'completion.explain'),
  'completion.evaluate': async (params) =>
    wrapCoreResult(await taskCompletionEvaluate(getProjectRoot(), params), 'completion.evaluate'),

  blockers: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskBlockers(projectRoot, params), 'blockers');
  },

  depends: async (params) => {
    const projectRoot = getProjectRoot();
    if (params.action === 'overview') {
      return wrapCoreResult(await taskDepsOverview(projectRoot), 'depends');
    }
    if (params.action === 'cycles') {
      return wrapCoreResult(await taskDepsCycles(projectRoot), 'depends');
    }
    if (!params.taskId) {
      return lafsError(
        'E_INVALID_INPUT',
        'taskId is required (or use action: overview|cycles)',
        'depends',
      );
    }
    return wrapCoreResult(
      await taskDepends(projectRoot, params.taskId, params.direction, params.tree),
      'depends',
    );
  },

  slice: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskSlice(projectRoot, params.taskId, {
        radius: params.radius,
        depth: params.depth,
        budget: params.budget,
        direction: params.direction,
        includeRelates: params.includeRelates,
      }),
      'slice',
    );
  },

  context: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskContext(projectRoot, params), 'context');
  },

  'deps.validate': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskDepsValidate(projectRoot, params.epicId, params.scope),
      'deps.validate',
    );
  },

  'deps.tree': async (params) => {
    const projectRoot = getProjectRoot();
    if (!params.epicId) {
      return lafsError('E_INVALID_INPUT', 'epicId is required for deps.tree', 'deps.tree');
    }
    return wrapCoreResult(
      await taskDepsTree(projectRoot, params.epicId, params.format),
      'deps.tree',
    );
  },

  analyze: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskAnalyze(projectRoot, params.taskId, { tierLimit: params.tierLimit }),
      'analyze',
    );
  },

  impact: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskImpact(projectRoot, params.change, params.matchLimit),
      'impact',
    );
  },

  next: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskNext(projectRoot, params), 'next');
  },

  plan: async (_params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskPlan(projectRoot), 'plan');
  },

  plans: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await readPlans(projectRoot, params), 'plans');
  },

  relates: async (params) => {
    const projectRoot = getProjectRoot();
    if (params.mode) {
      return wrapCoreResult(
        await taskRelatesFind(projectRoot, params.taskId, {
          mode: params.mode,
          threshold: params.threshold,
        }),
        'relates',
      );
    }
    return wrapCoreResult(
      await taskRelates(projectRoot, params.taskId, {
        direction: params.direction,
        type: params.type,
        includeDependencies: params.includeDependencies,
      }),
      'relates',
    );
  },

  'complexity.estimate': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskComplexityEstimate(projectRoot, { taskId: params.taskId }),
      'complexity.estimate',
    );
  },

  history: async (params) => {
    const projectRoot = getProjectRoot();
    if (params.taskId && params.ranking) {
      // T12693 (D11161): who changed the ranking inputs, and why.
      return wrapCoreResult(
        await taskRankingHistory(projectRoot, params.taskId, params.limit),
        'history',
      );
    }
    if (params.taskId) {
      return wrapCoreResult(await taskHistory(projectRoot, params.taskId, params.limit), 'history');
    }
    return wrapCoreResult(await taskWorkHistory(projectRoot), 'history');
  },

  current: async (_params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskCurrentGet(projectRoot), 'current');
  },

  'label.list': async (_params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskLabelList(projectRoot), 'label.list');
  },

  'sync.links': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskSyncLinks(projectRoot, params), 'sync.links');
  },

  // -------------------------------------------------------------------------
  // Mutate ops
  // -------------------------------------------------------------------------

  'add-batch': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await tasksAddBatchOp(projectRoot, {
        tasks: (params.tasks ?? []) as Parameters<typeof tasksAddBatchOp>[1]['tasks'],
        defaultParent: typeof params.defaultParent === 'string' ? params.defaultParent : undefined,
        expectedEpoch: typeof params.expectedEpoch === 'number' ? params.expectedEpoch : undefined,
        dryRun: typeof params.dryRun === 'boolean' ? params.dryRun : undefined,
      }),
      'add-batch',
    );
  },

  add: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await addTaskWithSessionScope(projectRoot, {
        ...params,
        description: typeof params.description === 'string' ? params.description : undefined,
      }),
      'add',
    );
  },

  update: async (params) => {
    const projectRoot = getProjectRoot();
    const { taskId, ...updates } = params;
    return wrapCoreResult(await taskUpdate(projectRoot, taskId, updates), 'update');
  },

  complete: async (params) => {
    const projectRoot = getProjectRoot();
    // T833 / ADR-051 Decision 3: --force has been removed. Any caller
    // passing `force` gets a structured rejection pointing to the ADR.
    if (params.force !== undefined) {
      return lafsError(
        'E_FLAG_REMOVED',
        '--force has been removed. Use evidence-based `cleo verify --gate … --evidence …` or set CLEO_OWNER_OVERRIDE=1 on verify for emergency bypass (audited). See ADR-051.',
        'complete',
      );
    }
    const result = await completeTaskStrict(projectRoot, params.taskId, {
      notes: params.notes,
      overrideReason: params.overrideReason,
      acknowledgeRisk: params.acknowledgeRisk,
      // T10509 — AC-coverage gate waiver path
      waiveAc: params.waiveAc,
      waiveReason: params.waiveReason,
      // T14812 — who approved the AC waiver
      waiveApprovedBy: params.waiveApprovedBy,
      // T10538 — cancelled-child waiver (PM-Core V2 agent-trust)
      cancelledChildWaiverReason: params.cancelledChildWaiverReason,
      // T11954 (DHQ-071) — depends-edge waiver for stale/over-specified deps
      waiveDependsReason: params.waiveDependsReason,
      // T14776 — saved gate override
      ...(params.abandonLocal === true ? { abandonLocal: true } : {}),
      ...(params.abandonReason !== undefined ? { abandonReason: params.abandonReason } : {}),
      // T12503 — optimistic concurrency (--if-match)
      expectedUpdatedAt: params.expectedUpdatedAt,
      expectedEpoch: params.expectedEpoch,
      fencedEpoch: params.fencedEpoch,
      // T13637 — the PR `cleo done --pr` named
      prNumber: params.prNumber,
      // T14053 — `--no-integrate`
      noIntegrate: params.noIntegrate,
    });
    return wrapCoreResult(result, 'complete');
  },

  cancel: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskCancel(projectRoot, params.taskId, {
        reason: params.reason,
        children: params.children,
        reparentTo: params.reparentTo,
        force: params.force,
        cascadeThreshold: params.cascadeThreshold,
        allowCascade: params.allowCascade,
        kind: params.kind,
        replacedBy: params.replacedBy,
      }),
      'cancel',
    );
  },

  'reconcile-scope': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskReconcileScope(projectRoot, {
        rootId: params.rootId,
        apply: params.apply,
        threshold: params.threshold,
      }),
      'reconcile-scope',
    );
  },

  decompose: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskDecompose(projectRoot, {
        taskId: params.taskId,
        childTitle: params.childTitle,
        childDescription: params.childDescription,
        dryRun: params.dryRun,
      }),
      'decompose',
    );
  },

  delete: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskDelete(projectRoot, params.taskId, params.force, params.cascade),
      'delete',
    );
  },

  archive: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskArchive(projectRoot, params.taskId, params.before, {
        taskIds: params.taskIds,
        includeCancelled: params.includeCancelled,
        dryRun: params.dryRun,
      }),
      'archive',
    );
  },

  restore: async (params) => {
    const projectRoot = getProjectRoot();
    // SSoT-EXEMPT: from param routes to different engine fns (T5615/T5671 consolidation)
    if (params.from === 'done') {
      return wrapCoreResult(
        await taskReopen(projectRoot, params.taskId, {
          status: params.status,
          reason: params.reason,
        }),
        'restore',
      );
    }
    if (params.from === 'archived') {
      return wrapCoreResult(
        await taskUnarchive(projectRoot, params.taskId, {
          status: params.status,
          preserveStatus: params.preserveStatus,
        }),
        'restore',
      );
    }
    return wrapCoreResult(
      await taskRestore(projectRoot, params.taskId, {
        cascade: params.cascade,
        notes: params.notes,
      }),
      'restore',
    );
  },

  reparent: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskReparent(projectRoot, params.taskId, params.newParentId ?? null),
      'reparent',
    );
  },

  reorder: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskReorder(projectRoot, params.taskId, params.position),
      'reorder',
    );
  },

  // T11786 (epic T11556) — within-column re-rank from an explicit ID order.
  'reorder-rank': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskReorderRank(projectRoot, params.orderedIds ?? []),
      'reorder-rank',
    );
  },

  // T11786 (epic T11556) — atomic multi-task status/stage move.
  'bulk-move': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskBulkMove(projectRoot, params.taskIds ?? [], {
        status: params.status,
        pipelineStage: params.pipelineStage,
      }),
      'bulk-move',
    );
  },

  // T11786 (epic T11556) — first-class assignee set/clear (distinct from claim).
  assignee: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskAssignee(projectRoot, params.taskId, params.assignee),
      'assignee',
    );
  },

  'relates.add': async (params) => {
    const projectRoot = getProjectRoot();
    // SSoT-EXEMPT: targetId is a backward-compat alias for relatedId (T5149); both fields exist in the relates.add params type by design
    const relatedId = params.relatedId ?? params.targetId;
    if (!relatedId) {
      return lafsError('E_INVALID_INPUT', 'relatedId (or targetId) is required', 'relates.add');
    }
    return wrapCoreResult(
      await taskRelatesAdd(projectRoot, params.taskId, relatedId, params.type, params.reason),
      'relates.add',
    );
  },

  'ranking.revert': async (params) => {
    if (!params.entryId) {
      return lafsError('E_INVALID_INPUT', 'entryId is required', 'ranking.revert');
    }
    return wrapCoreResult(
      await taskRankingRevert(getProjectRoot(), {
        entryId: params.entryId,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
        ...(params.force ? { force: true } : {}),
      }),
      'ranking.revert',
    );
  },

  'relates.add-batch': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskRelatesAddBatch(projectRoot, params), 'relates.add-batch');
  },

  'relates.remove': async (params) => {
    const projectRoot = getProjectRoot();
    if (!params.relatedId) {
      return lafsError('E_INVALID_INPUT', 'relatedId is required', 'relates.remove');
    }
    return wrapCoreResult(
      await taskRelatesRemove(projectRoot, params.taskId, params.relatedId, params.type),
      'relates.remove',
    );
  },

  start: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskStart(projectRoot, params.taskId, {
        takeOver: params.takeOver === true,
        forceClaim: params.forceClaim === true,
      }),
      'start',
    );
  },

  stop: async (_params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskStop(projectRoot), 'stop');
  },

  'sync.reconcile': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskSyncReconcile(projectRoot, {
        providerId: params.providerId,
        externalTasks: params.externalTasks,
        dryRun: params.dryRun,
        conflictPolicy: params.conflictPolicy,
        defaultPhase: params.defaultPhase,
        defaultLabels: params.defaultLabels,
      }),
      'sync.reconcile',
    );
  },

  'sync.links.remove': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(
      await taskSyncLinksRemove(projectRoot, params.providerId),
      'sync.links.remove',
    );
  },

  claim: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskClaim(projectRoot, params), 'claim');
  },

  'claim.show': async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskClaimShow(projectRoot, params), 'claim.show');
  },

  unclaim: async (params) => {
    const projectRoot = getProjectRoot();
    return wrapCoreResult(await taskUnclaim(projectRoot, params), 'unclaim');
  },
});

// ---------------------------------------------------------------------------
// Op sets — validated before dispatch to prevent unsupported-op errors
// ---------------------------------------------------------------------------

const QUERY_OPS = new Set<string>([
  'show',
  'list',
  'find',
  'traverse',
  'tree',
  'rollup',
  'frontier',
  'workgraph.audit',
  'completion.list',
  'completion.evaluate',
  'completion.explain',
  'blockers',
  'claim.show',
  'depends',
  // T11787 (epic T11556 · CRUD-parity audit) — `slice` and `context` had
  // typed handlers but were ABSENT from this gate, so dispatch rejected them
  // with E_UNSUPPORTED_OPERATION before reaching the handler (registered +
  // implemented but not reachable). Adding them closes the parity gap.
  'slice',
  'context',
  'deps.validate',
  'deps.tree',
  'analyze',
  'impact',
  'next',
  'plan',
  'plans',
  'relates',
  'complexity.estimate',
  'history',
  'current',
  'label.list',
  'sync.links',
  // Saga sub-domain (ADR-073)
  'saga.list',
  'saga.members',
  'saga.rollup',
  'req.list',
  'req.migrate.preview',
]);

const MUTATE_OPS = new Set<string>([
  'add',
  'add-batch',
  'update',
  'complete',
  'cancel',
  'decompose',
  'reconcile-scope',
  'delete',
  'archive',
  'restore',
  'reparent',
  'reorder',
  // T11786 (epic T11556) — bulk task mutate ops Studio's interactive Kanban binds to.
  'reorder-rank',
  'bulk-move',
  'assignee',
  'relates.add',
  // T11575 — without this entry the domain mutate() gate rejects the op with
  // E_INVALID_OPERATION even though the handler exists below. Mirrors the
  // OperationDef registered in @cleocode/contracts operations-registry.
  'relates.add-batch',
  'relates.remove',
  // T12693 (D11161) — undo one audited ranking change.
  'ranking.revert',
  'start',
  'stop',
  'sync.reconcile',
  'sync.links.remove',
  'claim',
  'unclaim',
  // Saga sub-domain (ADR-073)
  'saga.create',
  'saga.add',
  // T10117 — repair an I5-violating saga (detach parentId, write groups edge).
  'saga.repair',
  // T10118 — repair verb for ADR-073 §1.2 I7 violations (detach saga member).
  'saga.detach',
  // T10121 — idempotent cron-safe auto-close repair (supersedes T10098 scope).
  'saga.reconcile',
  'req.add',
  'req.replace',
  'req.move',
  'req.migrate',
]);

// ---------------------------------------------------------------------------
// Saga sub-domain handlers (ADR-073 — T9521; T10125 dispatch shrink)
//
// THIN PASS-THROUGHS: every op delegates to the corresponding pure-business
// function in `packages/core/src/sagas/` and wraps the EngineResult in a
// LAFS envelope. NO business logic in this file.
//
// Saga T10113 (SG-SAGA-FIRST-CLASS) / Epic T10208 (E-SAGAS-CORE-MODULE).
// ---------------------------------------------------------------------------

/** saga.create — create a labeled top-level Epic. See `core/sagas/create.ts`. */
async function sagaCreate(params: Record<string, unknown>): Promise<LafsEnvelope<unknown>> {
  const title = typeof params.title === 'string' ? params.title : '';
  const description = typeof params.description === 'string' ? params.description : undefined;
  const acceptance = Array.isArray(params.acceptance) ? (params.acceptance as string[]) : undefined;
  const dryRun = params.dryRun === true;
  return wrapCoreResult(
    await coreSagaCreate(getProjectRoot(), { title, description, acceptance, dryRun }),
    'saga.create',
  );
}

/** saga.add — link an Epic to a Saga. See `core/sagas/add.ts`. */
async function sagaAdd(params: Record<string, unknown>): Promise<LafsEnvelope<unknown>> {
  const sagaId = typeof params.sagaId === 'string' ? params.sagaId : '';
  const epicId = typeof params.epicId === 'string' ? params.epicId : '';
  return wrapCoreResult(await coreSagaAdd(getProjectRoot(), { sagaId, epicId }), 'saga.add');
}

/**
 * saga.detach — remove a `task_relations.type='groups'` row between a saga
 * and a member. Idempotent + audit-logged. See `core/sagas/detach.ts`.
 *
 * @task T10118
 */
async function sagaDetach(params: Record<string, unknown>): Promise<LafsEnvelope<unknown>> {
  const sagaId = typeof params.sagaId === 'string' ? params.sagaId : '';
  const memberId = typeof params.memberId === 'string' ? params.memberId : '';
  const reason = typeof params.reason === 'string' ? params.reason : undefined;
  return wrapCoreResult(
    await coreSagaDetach(getProjectRoot(), { sagaId, memberId, reason }),
    'saga.detach',
  );
}

/** saga.list — list all top-level Sagas. See `core/sagas/list.ts`. */
async function sagaList(): Promise<LafsEnvelope<unknown>> {
  return wrapCoreResult(await coreSagaList(getProjectRoot()), 'saga.list');
}

/** saga.members — list member Epics for a Saga. See `core/sagas/members.ts`. */
async function sagaMembers(params: Record<string, unknown>): Promise<LafsEnvelope<unknown>> {
  const sagaId = typeof params.sagaId === 'string' ? params.sagaId : '';
  return wrapCoreResult(await coreSagaMembers(getProjectRoot(), { sagaId }), 'saga.members');
}

/** saga.rollup — aggregate member Epic statuses. See `core/sagas/rollup.ts`. */
async function sagaRollup(params: Record<string, unknown>): Promise<LafsEnvelope<unknown>> {
  const sagaId = typeof params.sagaId === 'string' ? params.sagaId : '';
  return wrapCoreResult(await coreSagaRollup(getProjectRoot(), { sagaId }), 'saga.rollup');
}

/**
 * saga.repair — detach an I5-violating `parentId` from a saga and re-attach
 * the former parent via `task_relations.type='groups'`. Idempotent.
 *
 * See `core/sagas/repair.ts`.
 *
 * @task T10117
 */
async function sagaRepair(params: Record<string, unknown>): Promise<LafsEnvelope<unknown>> {
  const sagaId = typeof params.sagaId === 'string' ? params.sagaId : '';
  return wrapCoreResult(await coreSagaRepair(getProjectRoot(), { sagaId }), 'saga.repair');
}

/**
 * saga.reconcile — idempotent cron-safe re-application of the T10116 saga
 * auto-close logic for any saga whose members reached 100% terminal status
 * via mutation paths OTHER than `completeTask` (bulk SQL repair, crash
 * recovery, manual state edits).
 *
 * Per-saga advisory lock + audit log at `.cleo/audit/saga-reconcile.jsonl`.
 *
 * Supersedes T10098 standalone scope. See `core/sagas/reconcile.ts`.
 *
 * @task T10121
 */
async function sagaReconcile(params: Record<string, unknown>): Promise<LafsEnvelope<unknown>> {
  const sagaId =
    typeof params.sagaId === 'string' && params.sagaId.length > 0 ? params.sagaId : undefined;
  const dryRun = params.dryRun === true;
  return wrapCoreResult(
    await coreSagaReconcile(getProjectRoot(), { sagaId, dryRun }),
    'saga.reconcile',
  );
}

/**
 * `task_relations.type='groups'` for Epics. Non-Epic children are
 * documented as conflicts.
 *
 *
 *
 * @task T10637
 */

// ---------------------------------------------------------------------------
// suggestedNext auto-population (T9921 — Saga T9855 / E8.2)
//
// After a successful dispatch, look up the per-op suggestion builder in
// `TASKS_SUGGESTED_NEXT_BUILDERS` and stamp the result onto
// `response.meta.suggestedNext`. Failures (no builder, builder throws,
// empty result) leave the response untouched — `suggestedNext` is purely
// additive metadata and must never destabilise the dispatch path.
//
// The local `pickDecoratorMetaExtensionsLocal` in renderers/index.ts
// forwards `suggestedNext` from `response.meta` onto the emitted
// `CliEnvelope.meta` so agents see the hints in the JSON envelope.
// ---------------------------------------------------------------------------

/**
 * Stamp `meta.suggestedNext` onto a successful tasks-domain dispatch response.
 *
 * Pure transformer — returns a new response object with `suggestedNext`
 * merged into `meta`. The original response is never mutated. Errors,
 * unsupported ops, and ops with no registered builder pass through
 * unchanged.
 *
 * @param response  - The original dispatch response (may be success or error).
 * @param operation - The tasks operation key (e.g. `'add'`, `'add-batch'`).
 * @param params    - Raw params passed to the handler.
 * @returns A new `DispatchResponse` with `meta.suggestedNext` populated
 *   when a builder is registered and produces a non-empty array; otherwise
 *   returns the input unchanged.
 *
 * @task T9921
 */
function stampSuggestedNext(
  response: DispatchResponse,
  operation: string,
  params: Record<string, unknown>,
): DispatchResponse {
  if (!response.success) return response;
  const builder = TASKS_SUGGESTED_NEXT_BUILDERS[operation];
  if (!builder) return response;
  let suggestions: string[];
  try {
    suggestions = builder(params, response.data);
  } catch {
    return response;
  }
  if (suggestions.length === 0) return response;
  return {
    ...response,
    meta: {
      ...response.meta,
      suggestedNext: suggestions,
    },
  };
}

// ---------------------------------------------------------------------------
// TasksHandler — DomainHandler-compatible wrapper for the registry
// ---------------------------------------------------------------------------

/**
 * Domain handler for the `tasks` domain.
 *
 * Delegates all per-op logic to the typed inner handler
 * `_tasksTypedHandler` (a `TypedDomainHandler<TasksOps>`). This satisfies
 * the registry's `DomainHandler` interface while keeping every param access
 * fully type-safe via the T1445 OpsFromCore inference adapter.
 *
 * Special cases handled at op level (no raw-params casts needed):
 * - `impact` and `depends` validate required fields and return structured errors
 * - `complete` guards against the removed `--force` flag (ADR-051)
 * - `relates.add` accepts both `relatedId` and `targetId` aliases
 * - `claim`/`unclaim` validate required fields before delegating
 */
export class TasksHandler implements DomainHandler {
  // -----------------------------------------------------------------------
  // Query
  // -----------------------------------------------------------------------

  /**
   * Execute a read-only tasks query operation.
   *
   * @param operation - The tasks query op name (e.g. 'show', 'list').
   * @param params - Raw params from the dispatcher (narrowed internally).
   * @param source - Gateway transport requesting the record.
   */
  async query(
    operation: string,
    params?: Record<string, unknown>,
    source?: GatewaySource,
  ): Promise<DispatchResponse> {
    const startTime = Date.now();

    if (!QUERY_OPS.has(operation)) {
      return unsupportedOp('query', 'tasks', operation, startTime);
    }

    // Special validation: impact requires `change` param
    if (operation === 'impact' && !params?.change) {
      return errorResult(
        'query',
        'tasks',
        operation,
        'E_INVALID_INPUT',
        'change is required (free-text description of the proposed change)',
        startTime,
      );
    }

    // Saga sub-domain query ops (ADR-073) — handled outside typed handler
    // because they call existing functions and don't need OpsFromCore inference.
    try {
      if (operation === 'req.list' || operation === 'req.migrate.preview') {
        if (typeof params?.taskId !== 'string' || !params.taskId.trim()) {
          return errorResult(
            'query',
            'tasks',
            operation,
            'E_INVALID_INPUT',
            'taskId is required',
            startTime,
          );
        }
        if (
          operation === 'req.migrate.preview' &&
          params.apply !== undefined &&
          params.apply !== false
        ) {
          return errorResult(
            'query',
            'tasks',
            operation,
            'E_INVALID_INPUT',
            'Migration query requires apply=false; use the mutate gateway with apply=true to write',
            startTime,
          );
        }
        const root = getProjectRoot();
        const data =
          operation === 'req.list'
            ? await reqList(root, params.taskId)
            : await reqMigrate(root, params.taskId, false);
        return wrapResult({ success: true, data }, 'query', 'tasks', operation, startTime);
      }
      if (operation === 'saga.list') {
        const envelope = await sagaList();
        return wrapResult(envelopeToEngineResult(envelope), 'query', 'tasks', operation, startTime);
      }
      if (operation === 'saga.members') {
        const envelope = await sagaMembers(params ?? {});
        return wrapResult(envelopeToEngineResult(envelope), 'query', 'tasks', operation, startTime);
      }
      if (operation === 'saga.rollup') {
        const envelope = await sagaRollup(params ?? {});
        return wrapResult(envelopeToEngineResult(envelope), 'query', 'tasks', operation, startTime);
      }
    } catch (error) {
      getLogger('domain:tasks').error(
        { gateway: 'query', domain: 'tasks', operation, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return handleErrorResult('query', 'tasks', operation, error, startTime);
    }

    try {
      // operation is validated above — cast to the typed key is safe.
      // This is the single documented trust boundary: the registry guarantees
      // `operation` is a valid tasks query op name at this point.
      const envelope = await typedDispatch(
        _tasksTypedHandler,
        operation as keyof TasksOps & string,
        params ?? {},
      );
      const response = wrapResult(
        envelopeToEngineResult(envelope),
        'query',
        'tasks',
        operation,
        startTime,
      );
      // Bare MCP gateways do not install CLI projection middleware. The SDK
      // keeps all notes for --full and --field, even when a page was requested.
      if (
        response.success &&
        source === 'mcp' &&
        operation === 'show' &&
        params?.recentNotes !== undefined
      ) {
        const { applyProjectionPlan } = await import('@cleocode/core/dispatch/mvi-projection');
        response.data = applyProjectionPlan(response.data, 'tasks.show', 'mvi');
        response.meta.projection = 'mvi';
      }
      return stampSuggestedNext(response, operation, params ?? {});
    } catch (error) {
      getLogger('domain:tasks').error(
        { gateway: 'query', domain: 'tasks', operation, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return handleErrorResult('query', 'tasks', operation, error, startTime);
    }
  }

  // -----------------------------------------------------------------------
  // Mutate
  // -----------------------------------------------------------------------

  /**
   * Execute a state-modifying tasks mutation operation.
   *
   * @param operation - The tasks mutate op name (e.g. 'add', 'update').
   * @param params - Raw params from the dispatcher (narrowed internally).
   */
  async mutate(operation: string, params?: Record<string, unknown>): Promise<DispatchResponse> {
    const startTime = Date.now();

    if (!MUTATE_OPS.has(operation)) {
      return unsupportedOp('mutate', 'tasks', operation, startTime);
    }

    // Saga sub-domain mutate ops (ADR-073) — handled outside typed handler.
    try {
      if (
        operation === 'req.add' ||
        operation === 'req.replace' ||
        operation === 'req.move' ||
        operation === 'req.migrate'
      ) {
        if (typeof params?.taskId !== 'string' || !params.taskId.trim()) {
          return errorResult(
            'mutate',
            'tasks',
            operation,
            'E_INVALID_INPUT',
            'taskId is required',
            startTime,
          );
        }
        if (operation === 'req.add') {
          if (typeof params.gate !== 'string') {
            return errorResult(
              'mutate',
              'tasks',
              operation,
              'E_INVALID_INPUT',
              'gate must be AcceptanceGate JSON text; use req add --gate',
              startTime,
            );
          }
          const { parseGateJson } = await import('@cleocode/core/tasks/req');
          const gate = parseGateJson(params.gate);
          const data = await reqAdd(getProjectRoot(), params.taskId, gate);
          return wrapResult({ success: true, data }, 'mutate', 'tasks', operation, startTime);
        }
        if (operation === 'req.replace') {
          if (
            typeof params.req !== 'string' ||
            !params.req.trim() ||
            typeof params.gate !== 'string'
          ) {
            return errorResult(
              'mutate',
              'tasks',
              operation,
              // @sync-invariant none:input-shape a missing selector or gate is refused before any read; nothing is written
              'E_INVALID_INPUT',
              'Use req replace <task> <REQ-ID|ACn> --gate with gate JSON. For an unnamed gate, supply a unique "req" such as "HOOK-01".',
              startTime,
            );
          }
          const { parseGateJson } = await import('@cleocode/core/tasks/req');
          const gate = parseGateJson(params.gate);
          const data = await reqReplace(getProjectRoot(), params.taskId, params.req, gate, {
            ...(typeof params.reason === 'string' ? { reason: params.reason } : {}),
          });
          return wrapResult({ success: true, data }, 'mutate', 'tasks', operation, startTime);
        }
        if (operation === 'req.move') {
          if (
            typeof params.criterion !== 'string' ||
            !params.criterion.trim() ||
            typeof params.to !== 'string' ||
            !params.to.trim()
          ) {
            return errorResult(
              'mutate',
              'tasks',
              operation,
              // @sync-invariant none:input-shape a missing criterion or target is refused before any read; nothing is written
              'E_INVALID_INPUT',
              'criterion (AC<n>) and to (target task) are required; use req move <task> <ACn> --to <task>',
              startTime,
            );
          }
          const data = await reqMove(
            getProjectRoot(),
            params.taskId,
            params.criterion,
            params.to.trim(),
          );
          return wrapResult({ success: true, data }, 'mutate', 'tasks', operation, startTime);
        }
        if (params.apply !== true) {
          return errorResult(
            'mutate',
            'tasks',
            operation,
            'E_INVALID_INPUT',
            'Migration writes require apply=true; use the query gateway for preview',
            startTime,
          );
        }
        const data = await reqMigrate(getProjectRoot(), params.taskId, true);
        return wrapResult({ success: true, data }, 'mutate', 'tasks', operation, startTime);
      }
      if (operation === 'saga.create') {
        const envelope = await sagaCreate(params ?? {});
        return wrapResult(
          envelopeToEngineResult(envelope),
          'mutate',
          'tasks',
          operation,
          startTime,
        );
      }
      if (operation === 'saga.add') {
        const envelope = await sagaAdd(params ?? {});
        return wrapResult(
          envelopeToEngineResult(envelope),
          'mutate',
          'tasks',
          operation,
          startTime,
        );
      }
      if (operation === 'saga.repair') {
        const envelope = await sagaRepair(params ?? {});
        return wrapResult(
          envelopeToEngineResult(envelope),
          'mutate',
          'tasks',
          operation,
          startTime,
        );
      }
      if (operation === 'saga.detach') {
        const envelope = await sagaDetach(params ?? {});
        return wrapResult(
          envelopeToEngineResult(envelope),
          'mutate',
          'tasks',
          operation,
          startTime,
        );
      }
      if (operation === 'saga.reconcile') {
        const envelope = await sagaReconcile(params ?? {});
        return wrapResult(
          envelopeToEngineResult(envelope),
          'mutate',
          'tasks',
          operation,
          startTime,
        );
      }
    } catch (error) {
      getLogger('domain:tasks').error(
        { gateway: 'mutate', domain: 'tasks', operation, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return handleErrorResult('mutate', 'tasks', operation, error, startTime);
    }

    try {
      // T16850: a session that lost its claim cannot finish the task or change its status.
      const fence = await checkClaimFence(getProjectRoot(), operation, params ?? {});
      if (!fence.success) return wrapResult(fence, 'mutate', 'tasks', operation, startTime);
      // operation is validated above — cast to the typed key is safe.
      // This is the single documented trust boundary: the registry guarantees
      // `operation` is a valid tasks mutate op name at this point.
      const envelope = await typedDispatch(
        _tasksTypedHandler,
        operation as keyof TasksOps & string,
        { ...params, ...fence.data },
      );
      const response = wrapResult(
        envelopeToEngineResult(envelope),
        'mutate',
        'tasks',
        operation,
        startTime,
      );
      return stampSuggestedNext(response, operation, params ?? {});
    } catch (error) {
      getLogger('domain:tasks').error(
        { gateway: 'mutate', domain: 'tasks', operation, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return handleErrorResult('mutate', 'tasks', operation, error, startTime);
    }
  }

  // -----------------------------------------------------------------------
  // Supported operations
  // -----------------------------------------------------------------------

  /** Declared operations for introspection and validation. */
  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return { query: [...QUERY_OPS], mutate: [...MUTATE_OPS] };
  }
}
