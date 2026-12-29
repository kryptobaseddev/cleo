/**
 * Orchestrate Domain Handler (Dispatch Layer)
 *
 * Handles multi-agent orchestration: dependency analysis, wave computation,
 * spawn readiness, parallel coordination, and orchestration context.
 * All operations delegate to native engine functions.
 *
 * Wave 7a additions (T379):
 * - orchestrate.classify (T408) — prompt-based team routing stub
 * - orchestrate.fanout (T409) — Promise.allSettled spawn wrapper
 * - orchestrate.fanout.status (T415) — fanout status stub
 * - orchestrate.analyze mode="parallel-safety" (T410) — dep-graph grouping
 *
 * Type-safe dispatch via OpsFromCore<typeof coreOps> per ADR-058.
 * Param extraction inferred by coreOps — zero `params?.x as Type` casts.
 *
 * @epic T4820
 * @epic T377
 * @task T1538 — OpsFromCore migration per ADR-058
 */

import type { GatewaySource } from '@cleocode/contracts/gateway';
import type { EngineResult } from '@cleocode/core';
import { CleoError } from '@cleocode/core/errors';
import { getLogger } from '@cleocode/core/logger';
import type { DispatchWorkerResult } from '@cleocode/core/orchestrate/dispatch-workers';
import { getProjectRoot } from '@cleocode/core/project-scope';
import { requireOwnerAuthority } from '@cleocode/core/security/owner-override-authority';
import { sessionContextInject } from '@cleocode/core/session/engine-ops';
import { CLEO_DIR_NAME, WORKFLOWS_SUBDIR } from '@cleocode/runtime/gateway/dispatch';
import type { OpsFromCore } from '../adapters/typed.js';
import type { DispatchResponse, DomainHandler } from '../types.js';
import { errorResult, handleErrorResult, wrapResult } from './_base.js';
import { dispatchMeta } from './_meta.js';
import { routeByParam } from './_routing.js';
import { lazyOperation } from './lazy.js';
import {
  __playbookRuntimeOverrides,
  acquirePlaybookDb,
  listPendingApprovalsForDispatch,
  lookupApprovalByTokenForDispatch,
  withApprovalTokensForDispatch,
} from './playbook.js';

// CORE operations load on first call (T13126): a command loads its own
// modules, not every operation's in this domain.

const orchestrateAnalyze = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/query-ops')).orchestrateAnalyze,
);
const orchestrateBootstrap = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/lifecycle-ops')).orchestrateBootstrap,
);
const orchestrateContext = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/query-ops')).orchestrateContext,
);
const orchestrateHandoff = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/handoff-ops')).orchestrateHandoff,
);
const orchestrateNext = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/query-ops')).orchestrateNext,
);
const orchestrateParallelEnd = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/lifecycle-ops')).orchestrateParallelEnd,
);
const orchestrateParallelStart = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/lifecycle-ops')).orchestrateParallelStart,
);
const orchestratePlan = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/plan')).orchestratePlan,
);
const orchestrateReady = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/query-ops')).orchestrateReady,
);
const orchestrateReport = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/query-ops')).orchestrateReport,
);
const orchestrateSpawn = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/spawn-ops')).orchestrateSpawn,
);
const orchestrateSpawnExecute = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/spawn-ops')).orchestrateSpawnExecute,
);
const dispatchWorkers = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/dispatch-workers')).dispatchWorkers,
);
const orchestrateStartup = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/lifecycle-ops')).orchestrateStartup,
);
const orchestrateStatus = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/query-ops')).orchestrateStatus,
);
const orchestrateUnblockOpportunities = lazyOperation(
  async () =>
    (await import('@cleocode/core/orchestrate/lifecycle-ops')).orchestrateUnblockOpportunities,
);
const orchestrateValidate = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/query-ops')).orchestrateValidate,
);
const orchestrateWaves = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/query-ops')).orchestrateWaves,
);
const pivotTask = lazyOperation(
  async () => (await import('@cleocode/core/orchestrate/pivot')).pivotTask,
);
const sessionEnd = lazyOperation(
  async () => (await import('@cleocode/core/session/engine-ops')).sessionEnd,
);
const sessionStatus = lazyOperation(
  async () => (await import('@cleocode/core/session/status-op')).sessionStatus,
);

// ---------------------------------------------------------------------------
// Local param types for OpsFromCore wrapper functions
// ---------------------------------------------------------------------------

interface OrchestrateStatusParams {
  epicId?: string;
}

interface OrchestrateNextParams {
  epicId: string;
}

interface OrchestrateReadyParams {
  epicId: string;
  /** CLI-only bypass flag. When true, skips dep-graph validation and audit-logs the bypass. */
  ignoreDepsValidate?: boolean;
  /**
   * Traversal mode (gh-390 / ADR-073). `'parent'` walks `parentId` only,
   * `'saga'` walks `task_relations.type='groups'` only, `'both'` (default)
   * auto-detects saga-labeled epics.
   */
  via?: 'parent' | 'saga' | 'both';
}

interface OrchestrateAnalyzeParams {
  epicId?: string;
  mode?: string;
  taskIds?: string[];
}

interface OrchestrateClassifyParams {
  request: string;
  context?: string;
  /**
   * Optional task ID. When provided, `classifyTask` from `@cleocode/core` is
   * used to route against the agent persona registry instead of the keyword
   * scan over `.cant` team definitions (T11499 AC2 — close the hardened path).
   */
  taskId?: string;
}

interface OrchestrateFanoutStatusParams {
  manifestEntryId: string;
}

interface OrchestrateContextParams {
  epicId?: string;
}

interface OrchestrateWavesParams {
  epicId: string;
  /**
   * Traversal mode (gh-390 / ADR-073). See {@link OrchestrateReadyParams.via}.
   */
  via?: 'parent' | 'saga' | 'both';
  /** Omit finished waves; stable numbers are kept (T12682). */
  hideCompleted?: boolean;
}

interface OrchestrateReportParams {
  epicId: string;
  page?: number;
  pageSize?: number;
}

interface OrchestratePlanParams {
  epicId: string;
  preferTier?: 0 | 1 | 2;
}

interface OrchestrateBootstrapParams {
  speed?: 'fast' | 'full' | 'complete';
}

type OrchestrateUnblockParams = Record<string, never>;

type OrchestratePendingParams = Record<string, never>;

interface OrchestrateStartParams {
  epicId: string;
}

interface OrchestrateSpawnParams {
  taskId: string;
  protocolType?: string;
  tier?: 0 | 1 | 2;
  noWorktree?: boolean;
  /** T13524 — provision without installing dependencies. */
  noInstall?: boolean;
  /** T13943 — AgentMBX mailbox of the spawning lead, named in the prompt. */
  leadMbx?: string;
  /** T14027 — ref the task branch is created from instead of HEAD. */
  baseRef?: string;
  /** T14045 — base the task branch on a merge of its dependencies' branches. */
  includeDeps?: boolean;
  /** T14805 — bypass the lane session cap and load queue; audited. */
  override?: boolean;
  overrideReason?: string;
  /** T14775 AC3 — the worker is not told to publish; needs {@link localOnlyReason}. */
  localOnly?: boolean;
  /** T14775 AC3 — why the worker stays local. */
  localOnlyReason?: string;
  /** T9807 — sparse-checkout scope prefix (e.g. `packages/cleo`). */
  spawnScope?: string;
  /**
   * T9214 / T10430 — atomicity waiver flowing into `composeSpawnPayload`'s
   * `scope` option. When `'orchestrator-defer'`, the worker file-scope gate
   * grants the spawn and records `atomicity_waiver:
   * 'orchestrator-scope-tier1-call'` instead of returning `E_ATOMICITY_NO_SCOPE`.
   * Distinct from {@link spawnScope} (sparse-checkout cone path).
   */
  atomicityScope?: 'orchestrator-defer';
  /**
   * T10078 — when true, skip worktree provisioning and attach to an existing
   * locked worktree at the canonical XDG path.
   */
  resume?: boolean;
}

interface OrchestrateHandoffParams {
  taskId: string;
  protocolType: string;
  note?: string;
  nextAction?: string;
  variant?: string;
  tier?: 0 | 1 | 2;
  idempotencyKey?: string;
}

interface OrchestrateSpawnExecuteParams {
  leadMbx?: string;
  /** T16374 — persistent role to start the agent as. */
  role?: string;
  taskId: string;
  adapterId?: string;
  protocolType?: string;
  tier?: 0 | 1 | 2;
  /** T14046 — ref the task branch is created from instead of HEAD. */
  baseRef?: string;
  /** T14805 — bypass the lane session cap and load queue; audited. */
  override?: boolean;
  overrideReason?: string;
}

interface OrchestrateValidateParams {
  taskId: string;
}

interface OrchestratePivotParams {
  fromTaskId: string;
  toTaskId: string;
  reason: string;
  blocksFrom?: boolean;
  /** T12502 — take over an expired claim on `toTaskId`. */
  takeOver?: boolean;
  /** T12502 — take over a live claim on `toTaskId`. */
  forceClaim?: boolean;
}

interface OrchestrateWorktreeCompleteParams {
  taskId: string;
  /** Conflict-recovery strategy (T9548). Defaults to `'auto'`. */
  resolve?: 'auto' | 'manual';
}

interface OrchestrateWorktreeCleanupParams {
  taskIds?: string[];
}

interface OrchestrateWorktreePruneParams {
  taskId?: string;
}

interface OrchestrateParallelParams {
  action: string;
  epicId?: string;
  wave?: number;
}

interface OrchestrateFanoutParams {
  items: Array<{ team: string; taskId: string; skill?: string }>;
}

interface OrchestrateApproveParams {
  resumeToken?: string;
  approver?: string;
  reason?: string;
}

interface OrchestrateRejectParams {
  resumeToken?: string;
  approver?: string;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Wave 7a helper types (T408, T409, T410)
// ---------------------------------------------------------------------------

/** Classify result shape returned by orchestrate.classify. */
interface ClassifyResult {
  /** Matched team name, or null if no match. */
  team: string | null;
  /** Lead agent name within the matched team, or null. */
  lead: string | null;
  /** Suggested protocol type for the spawn. */
  protocol: string | null;
  /** Stage hint from the matched team's stages list. */
  stage: string | null;
  /** Confidence score 0.0–1.0 (stub always returns 0.5). */
  confidence: number;
  /** Human-readable reasoning for the classification. */
  reasoning: string;
}

/** An AgentMBX mailbox name accepted for `orchestrate spawn --lead-mbx` (T13943). */
const MBX_NAME = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;

/** Maximum number of fanout manifest entries retained in memory. */
const FANOUT_MANIFEST_MAX_SIZE = 64;

const fanoutManifestStore = new Map<
  string,
  {
    results: DispatchWorkerResult[];
    completedAt: string;
  }
>();

/**
 * Evict oldest entries when the manifest store exceeds the size cap.
 */
function evictFanoutManifest(): void {
  while (fanoutManifestStore.size > FANOUT_MANIFEST_MAX_SIZE) {
    const oldest = fanoutManifestStore.keys().next().value;
    if (oldest !== undefined) fanoutManifestStore.delete(oldest);
  }
}

// ---------------------------------------------------------------------------
// Core op wrappers — single-param functions for OpsFromCore inference
// ---------------------------------------------------------------------------

async function orchestrateStatusOp(params: OrchestrateStatusParams) {
  return orchestrateStatus(params.epicId, getProjectRoot());
}

async function orchestrateNextOp(params: OrchestrateNextParams) {
  return orchestrateNext(params.epicId, getProjectRoot());
}

async function orchestrateReadyOp(params: OrchestrateReadyParams) {
  return orchestrateReady(params.epicId, getProjectRoot(), {
    ignoreDepsValidate: params.ignoreDepsValidate,
    via: params.via,
  });
}

async function orchestrateReportOp(params: OrchestrateReportParams) {
  return orchestrateReport(params.epicId, getProjectRoot(), params);
}

async function orchestrateAnalyzeOp(params: OrchestrateAnalyzeParams) {
  if (params.mode === 'parallel-safety') {
    return orchestrateAnalyzeParallelSafety(params.taskIds ?? [], getProjectRoot());
  }
  return orchestrateAnalyze(params.epicId, getProjectRoot(), params.mode);
}

async function orchestrateClassifyOp(params: OrchestrateClassifyParams) {
  return orchestrateClassify(params.request, params.context, getProjectRoot(), params.taskId);
}

function orchestrateFanoutStatusOp(params: OrchestrateFanoutStatusParams) {
  const entry = fanoutManifestStore.get(params.manifestEntryId);
  if (!entry) {
    return Promise.resolve({
      success: true,
      data: {
        manifestEntryId: params.manifestEntryId,
        pending: [] as string[],
        running: [] as string[],
        complete: [] as string[],
        failed: [] as string[],
        found: false,
      },
    });
  }
  const spawned = entry.results.filter((r) => r.status === 'spawned').map((r) => r.taskId);
  const failed = entry.results.filter((r) => r.status === 'failed').map((r) => r.taskId);
  return Promise.resolve({
    success: true,
    data: {
      manifestEntryId: params.manifestEntryId,
      pending: [] as string[],
      running: spawned,
      complete: [] as string[],
      failed,
      found: true,
      completedAt: entry.completedAt,
    },
  });
}

async function orchestrateContextOp(params: OrchestrateContextParams) {
  return orchestrateContext(params.epicId, getProjectRoot());
}

async function orchestrateWavesOp(params: OrchestrateWavesParams) {
  return orchestrateWaves(params.epicId, getProjectRoot(), {
    via: params.via,
    ...(params.hideCompleted === true ? { hideCompleted: true } : {}),
  });
}

async function orchestratePlanOp(params: OrchestratePlanParams) {
  return orchestratePlan({
    epicId: params.epicId,
    projectRoot: getProjectRoot(),
    preferTier: params.preferTier,
  });
}

async function orchestrateBootstrapOp(params: OrchestrateBootstrapParams) {
  return orchestrateBootstrap(getProjectRoot(), { speed: params.speed });
}

async function orchestrateUnblockOp(_params: OrchestrateUnblockParams) {
  return orchestrateUnblockOpportunities(getProjectRoot());
}

async function orchestratePendingOp(_params: OrchestratePendingParams) {
  return Promise.resolve({ success: true, data: {} }); // sentinel — handled inline
}

async function orchestrateStartOp(params: OrchestrateStartParams) {
  return orchestrateStartup(params.epicId, getProjectRoot());
}

async function orchestrateSpawnOp(params: OrchestrateSpawnParams) {
  const { OrcaExecutionBackend } = await import('@cleocode/adapters/orca-execution');
  const adapters = new OrcaExecutionBackend();
  return orchestrateSpawn(
    params.taskId,
    params.protocolType,
    getProjectRoot(),
    params.tier,
    params.noWorktree,
    params.spawnScope,
    params.atomicityScope,
    params.resume,
    params.noInstall,
    params.leadMbx,
    params.baseRef,
    params.includeDeps,
    params.override === true ? { reason: params.overrideReason ?? '' } : undefined,
    params.localOnly,
    params.localOnlyReason,
    adapters.prepareWorkerMcp.bind(adapters),
  );
}

async function orchestrateHandoffOp(params: OrchestrateHandoffParams) {
  return orchestrateHandoff(
    {
      taskId: params.taskId,
      protocolType: params.protocolType,
      note: params.note,
      nextAction: params.nextAction,
      variant: params.variant,
      tier: params.tier,
      idempotencyKey: params.idempotencyKey,
    },
    // Inject cleo session ops to avoid core→cleo import cycle (T1570 ADR-057)
    { sessionStatus, sessionEnd, sessionContextInject },
    getProjectRoot(),
  );
}

async function orchestrateSpawnExecuteOp(params: OrchestrateSpawnExecuteParams) {
  const { OrcaExecutionBackend } = await import('@cleocode/adapters/orca-execution');
  return orchestrateSpawnExecute(
    params.taskId,
    params.adapterId,
    params.protocolType,
    getProjectRoot(),
    params.tier,
    {
      ...(params.baseRef !== undefined ? { baseRef: params.baseRef } : {}),
      ...(params.leadMbx !== undefined ? { leadMailbox: params.leadMbx } : {}),
      ...(params.role !== undefined ? { role: params.role } : {}),
      ...(params.override === true
        ? { laneOverride: { reason: params.overrideReason ?? '' } }
        : {}),
      orca: new OrcaExecutionBackend(),
    },
  );
}

async function orchestrateValidateOp(params: OrchestrateValidateParams) {
  return orchestrateValidate(params.taskId, getProjectRoot());
}

async function orchestratePivotOp(params: OrchestratePivotParams) {
  try {
    const result = await pivotTask(params.fromTaskId, params.toTaskId, {
      reason: params.reason,
      blocksFrom: params.blocksFrom,
      projectRoot: getProjectRoot(),
      takeOver: params.takeOver === true,
      forceClaim: params.forceClaim === true,
    });
    return { success: true, data: result };
  } catch (err) {
    const code = (err as { code?: number })?.code;
    const message = err instanceof Error ? err.message : String(err);
    // Map ExitCode 38 (ACTIVE_TASK_REQUIRED) → spec-named E_NOT_ACTIVE
    let errorCode = 'E_GENERAL';
    if (code === 2) errorCode = 'E_INVALID_INPUT';
    else if (code === 4) errorCode = 'E_NOT_FOUND';
    else if (code === 6) errorCode = 'E_VALIDATION';
    else if (code === 38) errorCode = 'E_NOT_ACTIVE';
    else if (code === 35) errorCode = 'E_TASK_CLAIMED';
    else if (code === 24) errorCode = 'E_SESSION_UNBOUND';
    else if (code === 26) errorCode = 'E_TASK_RENAMED';
    const cleo = err instanceof CleoError ? err : undefined;
    return {
      success: false,
      error: {
        code: errorCode,
        message,
        ...(typeof code === 'number' && code !== 0 ? { exitCode: code } : {}),
        ...(cleo?.fix ? { fix: cleo.fix } : {}),
        ...(cleo?.details ? { details: cleo.details } : {}),
      },
    };
  }
}

async function orchestrateWorktreeCompleteOp(params: OrchestrateWorktreeCompleteParams) {
  return handleWorktreeComplete(params.taskId, getProjectRoot(), params.resolve);
}

async function orchestrateWorktreeCleanupOp(params: OrchestrateWorktreeCleanupParams) {
  return handleWorktreeCleanup(getProjectRoot(), params.taskIds);
}

async function orchestrateWorktreePruneOp(params: OrchestrateWorktreePruneParams) {
  return handleWorktreePrune(getProjectRoot(), params.taskId);
}

async function orchestrateParallelOp(params: OrchestrateParallelParams) {
  return Promise.resolve({ success: true, data: params }); // sentinel — handled inline via routeByParam
}

async function orchestrateFanoutOp(params: OrchestrateFanoutParams) {
  const { OrcaExecutionBackend } = await import('@cleocode/adapters/orca-execution');
  const result = await dispatchWorkers(params.items, getProjectRoot(), {
    orca: new OrcaExecutionBackend(),
  });
  if (result.success) {
    fanoutManifestStore.set(result.data.manifestEntryId, {
      results: result.data.results,
      completedAt: new Date().toISOString(),
    });
    evictFanoutManifest();
  }
  return result;
}

async function orchestrateApproveOp(params: OrchestrateApproveParams) {
  return Promise.resolve({ success: true, data: params }); // sentinel — handled inline
}

async function orchestrateRejectOp(params: OrchestrateRejectParams) {
  return Promise.resolve({ success: true, data: params }); // sentinel — handled inline
}

// ---------------------------------------------------------------------------
// Core op registry — OpsFromCore inference source
// ---------------------------------------------------------------------------

/**
 * Orchestrate operation registry for `OpsFromCore<typeof coreOps>` inference.
 *
 * @task T1538 — orchestrate dispatch OpsFromCore migration
 */
const coreOps = {
  status: orchestrateStatusOp,
  next: orchestrateNextOp,
  ready: orchestrateReadyOp,
  report: orchestrateReportOp,
  analyze: orchestrateAnalyzeOp,
  classify: orchestrateClassifyOp,
  'fanout.status': orchestrateFanoutStatusOp,
  context: orchestrateContextOp,
  waves: orchestrateWavesOp,
  plan: orchestratePlanOp,
  bootstrap: orchestrateBootstrapOp,
  'unblock.opportunities': orchestrateUnblockOp,
  pending: orchestratePendingOp,
  start: orchestrateStartOp,
  spawn: orchestrateSpawnOp,
  handoff: orchestrateHandoffOp,
  'spawn.execute': orchestrateSpawnExecuteOp,
  validate: orchestrateValidateOp,
  pivot: orchestratePivotOp,
  'worktree.complete': orchestrateWorktreeCompleteOp,
  'worktree.cleanup': orchestrateWorktreeCleanupOp,
  'worktree.prune': orchestrateWorktreePruneOp,
  parallel: orchestrateParallelOp,
  fanout: orchestrateFanoutOp,
  approve: orchestrateApproveOp,
  reject: orchestrateRejectOp,
} as const;

// ---------------------------------------------------------------------------
// Typed operation record (public — for testing and downstream inference)
// ---------------------------------------------------------------------------

/** Inferred typed operation record for the orchestrate domain (ADR-058 · T1538). */
export type OrchestrateDispatchOps = OpsFromCore<typeof coreOps>;

// ---------------------------------------------------------------------------
// OrchestrateHandler
// ---------------------------------------------------------------------------

/** Dispatch orchestration operations, enforcing owner authority for approval decisions. */
export class OrchestrateHandler implements DomainHandler {
  // -----------------------------------------------------------------------
  // DomainHandler interface
  // -----------------------------------------------------------------------

  /** @inheritdoc */
  async query(
    operation: string,
    params?: Record<string, unknown>,
    source?: GatewaySource,
  ): Promise<DispatchResponse> {
    const startTime = Date.now();

    try {
      switch (operation) {
        case 'status': {
          const p: OrchestrateStatusParams = { epicId: params?.epicId as string | undefined };
          return wrapResult(await coreOps.status(p), 'query', 'orchestrate', operation, startTime);
        }

        case 'next': {
          if (!params?.epicId)
            return errorResult(
              'query',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'epicId is required',
              startTime,
            );
          const p: OrchestrateNextParams = { epicId: params.epicId as string };
          return wrapResult(await coreOps.next(p), 'query', 'orchestrate', operation, startTime);
        }

        case 'ready': {
          if (!params?.epicId)
            return errorResult(
              'query',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'epicId is required',
              startTime,
            );
          const viaRaw = params.via;
          const via: OrchestrateReadyParams['via'] =
            viaRaw === 'parent' || viaRaw === 'saga' || viaRaw === 'both' ? viaRaw : undefined;
          const p: OrchestrateReadyParams = {
            epicId: params.epicId as string,
            ignoreDepsValidate: params.ignoreDepsValidate as boolean | undefined,
            ...(via !== undefined && { via }),
          };
          return wrapResult(await coreOps.ready(p), 'query', 'orchestrate', operation, startTime);
        }

        case 'report': {
          if (!params?.epicId)
            return errorResult(
              'query',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'epicId is required',
              startTime,
            );
          const rp: OrchestrateReportParams = {
            epicId: params.epicId as string,
            page: params.page as number | undefined,
            pageSize: params.pageSize as number | undefined,
          };
          return wrapResult(await coreOps.report(rp), 'query', 'orchestrate', operation, startTime);
        }

        case 'analyze': {
          const p: OrchestrateAnalyzeParams = {
            epicId: params?.epicId as string | undefined,
            mode: params?.mode as string | undefined,
            taskIds: params?.taskIds as string[] | undefined,
          };
          return wrapResult(
            (await coreOps.analyze(p)) as EngineResult<unknown>,
            'query',
            'orchestrate',
            'analyze',
            startTime,
          );
        }

        case 'classify': {
          if (!params?.request)
            return errorResult(
              'query',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'request is required',
              startTime,
            );
          const p: OrchestrateClassifyParams = {
            request: params.request as string,
            context: params.context as string | undefined,
          };
          return wrapResult(
            (await coreOps.classify(p)) as EngineResult<unknown>,
            'query',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'fanout.status': {
          if (!params?.manifestEntryId)
            return errorResult(
              'query',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'manifestEntryId is required',
              startTime,
            );
          const p: OrchestrateFanoutStatusParams = {
            manifestEntryId: params.manifestEntryId as string,
          };
          const result = await coreOps['fanout.status'](p);
          return {
            meta: dispatchMeta('query', 'orchestrate', operation, startTime),
            success: true,
            data: result.data,
          };
        }

        case 'context': {
          const p: OrchestrateContextParams = { epicId: params?.epicId as string | undefined };
          return wrapResult(await coreOps.context(p), 'query', 'orchestrate', operation, startTime);
        }

        case 'waves': {
          if (!params?.epicId)
            return errorResult(
              'query',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'epicId is required',
              startTime,
            );
          const wavesViaRaw = params.via;
          const wavesVia: OrchestrateWavesParams['via'] =
            wavesViaRaw === 'parent' || wavesViaRaw === 'saga' || wavesViaRaw === 'both'
              ? wavesViaRaw
              : undefined;
          const p: OrchestrateWavesParams = {
            epicId: params.epicId as string,
            ...(wavesVia !== undefined && { via: wavesVia }),
            ...(params.hideCompleted === true && { hideCompleted: true }),
          };
          return wrapResult(await coreOps.waves(p), 'query', 'orchestrate', operation, startTime);
        }

        case 'plan': {
          if (!params?.epicId)
            return errorResult(
              'query',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'epicId is required',
              startTime,
            );
          const preferTierRaw = params.preferTier;
          let preferTier: 0 | 1 | 2 | undefined;
          if (preferTierRaw === 0 || preferTierRaw === 1 || preferTierRaw === 2) {
            preferTier = preferTierRaw;
          }
          const p: OrchestratePlanParams = { epicId: params.epicId as string, preferTier };
          return wrapResult(await coreOps.plan(p), 'query', 'orchestrate', operation, startTime);
        }

        case 'bootstrap': {
          const p: OrchestrateBootstrapParams = {
            speed: params?.speed as 'fast' | 'full' | 'complete' | undefined,
          };
          return wrapResult(
            await coreOps.bootstrap(p),
            'query',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'unblock.opportunities':
          return wrapResult(
            await coreOps['unblock.opportunities']({}),
            'query',
            'orchestrate',
            operation,
            startTime,
          );

        case 'pending':
          return handlePendingApprovals(startTime, source);

        default:
          return errorResult(
            'query',
            'orchestrate',
            operation,
            'E_INVALID_OPERATION',
            `Unknown orchestrate query: ${operation}`,
            startTime,
          );
      }
    } catch (error) {
      getLogger('domain:orchestrate').error(
        { gateway: 'query', domain: 'orchestrate', operation, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return handleErrorResult('query', 'orchestrate', operation, error, startTime);
    }
  }

  /** @inheritdoc */
  async mutate(
    operation: string,
    params?: Record<string, unknown>,
    source?: GatewaySource,
  ): Promise<DispatchResponse> {
    const startTime = Date.now();

    try {
      // T13943 — the lead mailbox is printed into the prompt, so accept
      // only a plain mailbox name (no markdown or whitespace).
      const leadMbx =
        operation === 'spawn' || operation === 'spawn.execute' ? params?.leadMbx : undefined;
      if (leadMbx !== undefined && !(typeof leadMbx === 'string' && MBX_NAME.test(leadMbx)))
        return errorResult(
          'mutate',
          'orchestrate',
          operation,
          'E_INVALID_INPUT', // @sync-invariant none:input-shape a malformed lead mailbox name is refused before any write
          'leadMbx must be an AgentMBX mailbox name (letters, digits, . _ - @ :)',
          startTime,
        );
      switch (operation) {
        case 'start': {
          if (!params?.epicId)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'epicId is required',
              startTime,
            );
          const p: OrchestrateStartParams = { epicId: params.epicId as string };
          return wrapResult(await coreOps.start(p), 'mutate', 'orchestrate', operation, startTime);
        }

        case 'spawn': {
          if (!params?.taskId)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'taskId is required',
              startTime,
            );
          const tierRaw = params.tier;
          const tier =
            tierRaw === 0 || tierRaw === 1 || tierRaw === 2 ? (tierRaw as 0 | 1 | 2) : undefined;
          // T10430 — accept the atomicity-waiver flag through the gateway so
          // the CLI's `--orchestrator-defer` reaches `checkAtomicity` via
          // `composeSpawnPayload.scope`. Validate the literal value so an
          // arbitrary string cannot widen the contract.
          const atomicityScopeRaw = params.atomicityScope;
          const atomicityScope: 'orchestrator-defer' | undefined =
            atomicityScopeRaw === 'orchestrator-defer' ? 'orchestrator-defer' : undefined;
          const p: OrchestrateSpawnParams = {
            taskId: params.taskId as string,
            protocolType: params.protocolType as string | undefined,
            tier,
            noWorktree: params.noWorktree as boolean | undefined,
            spawnScope: params.spawnScope as string | undefined,
            ...(atomicityScope ? { atomicityScope } : {}),
            // T12506 — `--resume` was dropped here, so every resume ran the
            // normal provisioning path (and hit the worktree lock).
            ...(params.resume === true ? { resume: true } : {}),
            ...(params.noInstall === true ? { noInstall: true } : {}),
            ...(leadMbx ? { leadMbx } : {}),
            ...(typeof params.baseRef === 'string' ? { baseRef: params.baseRef } : {}),
            ...(params.includeDeps === true ? { includeDeps: true } : {}),
            ...(params.override === true
              ? {
                  override: true,
                  ...(typeof params.overrideReason === 'string'
                    ? { overrideReason: params.overrideReason }
                    : {}),
                }
              : {}),
            ...(params.localOnly === true ? { localOnly: true } : {}),
            ...(typeof params.localOnlyReason === 'string'
              ? { localOnlyReason: params.localOnlyReason }
              : {}),
          };
          return wrapResult(await coreOps.spawn(p), 'mutate', 'orchestrate', operation, startTime);
        }

        case 'handoff': {
          if (!params?.taskId)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'taskId is required',
              startTime,
            );
          if (!params?.protocolType)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'protocolType is required',
              startTime,
            );
          const tierRaw = params.tier;
          const tier =
            tierRaw === 0 || tierRaw === 1 || tierRaw === 2 ? (tierRaw as 0 | 1 | 2) : undefined;
          const p: OrchestrateHandoffParams = {
            taskId: params.taskId as string,
            protocolType: params.protocolType as string,
            note: params.note as string | undefined,
            nextAction: params.nextAction as string | undefined,
            variant: params.variant as string | undefined,
            tier,
            idempotencyKey: params.idempotencyKey as string | undefined,
          };
          return wrapResult(
            await coreOps.handoff(p),
            'mutate',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'spawn.execute': {
          if (!params?.taskId)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'taskId is required',
              startTime,
            );
          const tierRaw = params.tier;
          const tier =
            tierRaw === 0 || tierRaw === 1 || tierRaw === 2 ? (tierRaw as 0 | 1 | 2) : undefined;
          const p: OrchestrateSpawnExecuteParams = {
            ...(leadMbx !== undefined ? { leadMbx } : {}),
            ...(typeof params.role === 'string' ? { role: params.role } : {}),
            taskId: params.taskId as string,
            adapterId: params.adapterId as string | undefined,
            protocolType: params.protocolType as string | undefined,
            tier,
            ...(typeof params.baseRef === 'string' ? { baseRef: params.baseRef } : {}),
            ...(params.override === true
              ? {
                  override: true,
                  ...(typeof params.overrideReason === 'string'
                    ? { overrideReason: params.overrideReason }
                    : {}),
                }
              : {}),
          };
          return wrapResult(
            await coreOps['spawn.execute'](p),
            'mutate',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'validate': {
          if (!params?.taskId)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'taskId is required',
              startTime,
            );
          const p: OrchestrateValidateParams = { taskId: params.taskId as string };
          return wrapResult(
            await coreOps.validate(p),
            'mutate',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'pivot': {
          if (!params?.fromTaskId)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'fromTaskId is required',
              startTime,
            );
          if (!params?.toTaskId)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'toTaskId is required',
              startTime,
            );
          if (!params?.reason || typeof params.reason !== 'string' || !params.reason.trim())
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_VALIDATION',
              'reason is required (no silent pivots)',
              startTime,
            );
          const p: OrchestratePivotParams = {
            fromTaskId: params.fromTaskId as string,
            toTaskId: params.toTaskId as string,
            reason: params.reason as string,
            blocksFrom: params.blocksFrom as boolean | undefined,
            takeOver: params.takeOver === true,
            forceClaim: params.forceClaim === true,
          };
          return wrapResult(
            (await coreOps.pivot(p)) as EngineResult<unknown>,
            'mutate',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'worktree.complete': {
          if (!params?.taskId)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'taskId is required',
              startTime,
            );
          // T9548 — resolve flag passes through to the new SDK. Only 'auto' /
          // 'manual' are accepted; any other value falls back to 'auto'.
          const rawResolve = params.resolve as unknown;
          const resolve: 'auto' | 'manual' | undefined =
            rawResolve === 'manual' ? 'manual' : rawResolve === 'auto' ? 'auto' : undefined;
          const p: OrchestrateWorktreeCompleteParams = {
            taskId: params.taskId as string,
            ...(resolve !== undefined ? { resolve } : {}),
          };
          return wrapResult(
            (await coreOps['worktree.complete'](p)) as EngineResult<unknown>,
            'mutate',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'worktree.cleanup': {
          const p: OrchestrateWorktreeCleanupParams = {
            taskIds: params?.taskIds as string[] | undefined,
          };
          return wrapResult(
            (await coreOps['worktree.cleanup'](p)) as EngineResult<unknown>,
            'mutate',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'worktree.prune': {
          const p: OrchestrateWorktreePruneParams = {
            taskId: params?.taskId as string | undefined,
          };
          return wrapResult(
            (await coreOps['worktree.prune'](p)) as EngineResult<unknown>,
            'mutate',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'parallel': {
          return routeByParam(params, 'action', {
            start: async () => {
              const epicId = params?.epicId as string;
              const wave = params?.wave as number;
              if (!epicId)
                return errorResult(
                  'mutate',
                  'orchestrate',
                  'parallel',
                  'E_INVALID_INPUT',
                  'epicId is required',
                  startTime,
                );
              if (wave === undefined || wave === null)
                return errorResult(
                  'mutate',
                  'orchestrate',
                  'parallel',
                  'E_INVALID_INPUT',
                  'wave number is required',
                  startTime,
                );
              return wrapResult(
                await orchestrateParallelStart(epicId, wave, getProjectRoot()),
                'mutate',
                'orchestrate',
                'parallel',
                startTime,
              );
            },
            end: async () => {
              const epicId = params?.epicId as string;
              const wave = params?.wave as number;
              if (!epicId)
                return errorResult(
                  'mutate',
                  'orchestrate',
                  'parallel',
                  'E_INVALID_INPUT',
                  'epicId is required',
                  startTime,
                );
              if (wave === undefined || wave === null)
                return errorResult(
                  'mutate',
                  'orchestrate',
                  'parallel',
                  'E_INVALID_INPUT',
                  'wave number is required',
                  startTime,
                );
              return wrapResult(
                await orchestrateParallelEnd(epicId, wave, getProjectRoot()),
                'mutate',
                'orchestrate',
                'parallel',
                startTime,
              );
            },
          });
        }

        case 'fanout': {
          const items = params?.items as
            | Array<{ team: string; taskId: string; skill?: string }>
            | undefined;
          if (!items || !Array.isArray(items) || items.length === 0)
            return errorResult(
              'mutate',
              'orchestrate',
              operation,
              'E_INVALID_INPUT',
              'items array is required and must be non-empty',
              startTime,
            );
          const p: OrchestrateFanoutParams = { items };
          return wrapResult(
            (await coreOps.fanout(p)) as EngineResult<unknown>,
            'mutate',
            'orchestrate',
            operation,
            startTime,
          );
        }

        case 'approve':
          return handleApproveGate(params, startTime, source);
        case 'reject':
          return handleRejectGate(params, startTime, source);

        default:
          return errorResult(
            'mutate',
            'orchestrate',
            operation,
            'E_INVALID_OPERATION',
            `Unknown orchestrate mutation: ${operation}`,
            startTime,
          );
      }
    } catch (error) {
      getLogger('domain:orchestrate').error(
        { gateway: 'mutate', domain: 'orchestrate', operation, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return handleErrorResult('mutate', 'orchestrate', operation, error, startTime);
    }
  }

  getSupportedOperations(): { query: string[]; mutate: string[] } {
    return {
      query: [
        'status',
        'next',
        'ready',
        'analyze',
        'context',
        'waves',
        'plan',
        'bootstrap',
        'unblock.opportunities',
        'classify',
        'fanout.status',
        'pending',
      ],
      mutate: [
        'start',
        'spawn',
        'handoff',
        'spawn.execute',
        'validate',
        'pivot',
        'parallel',
        'fanout',
        'approve',
        'reject',
        'worktree.complete',
        'worktree.cleanup',
        'worktree.prune',
      ],
    };
  }
}

// ---------------------------------------------------------------------------
// Wave 7a handler functions (T408, T409, T410)
// ---------------------------------------------------------------------------

/**
 * T408 / T11499 — Classify a request against the CANT team registry.
 *
 * When `taskId` is provided the function resolves the full task record and
 * delegates to `classifyTask` (the real persona-registry classifier) so that
 * autopilot routing uses real confidence scores instead of the legacy 0.5/0.1
 * stub (T11499 AC2 — close-loops).
 *
 * When `taskId` is absent the function falls back to the keyword scan over
 * `.cant` team definitions (the original W7a behaviour).
 *
 * @param request - The request text to classify.
 * @param context - Optional additional context.
 * @param projectRoot - Project root directory.
 * @param taskId - Optional task ID for persona-registry routing (T11499 AC2).
 */
async function orchestrateClassify(
  request: string,
  context: string | undefined,
  projectRoot: string,
  taskId?: string,
): Promise<{ success: boolean; data?: ClassifyResult; error?: { code: string; message: string } }> {
  // ── Task-ID path: delegate to classifyTask (T11499 AC2) ──────────────────
  if (taskId) {
    try {
      const { getDb } = await import('@cleocode/core/store/sqlite');
      const { tasks } = await import('@cleocode/core/store/tasks-schema');
      const { eq } = await import('drizzle-orm');
      const { classifyTask } = await import('@cleocode/core');

      const db = await getDb(projectRoot);
      const row = await db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!row) {
        return {
          success: false,
          error: {
            code: 'E_NOT_FOUND',
            message: `Task ${taskId} not found`,
          },
        };
      }

      // Convert Drizzle row to Task shape (minimal — classifyTask only reads
      // title, description, labels, type, kind, size).
      const task = {
        id: row.id,
        title: row.title,
        description: row.description ?? '',
        status: row.status,
        priority: row.priority ?? 'medium',
        type: row.type ?? undefined,
        kind: row.kind ?? undefined,
        size: row.size ?? undefined,
        labels: (() => {
          try {
            const parsed: unknown = JSON.parse(row.labelsJson ?? '[]');
            return Array.isArray(parsed) ? (parsed as string[]) : [];
          } catch {
            return [];
          }
        })(),
        createdAt: row.createdAt,
      };

      const result = classifyTask(task);

      return {
        success: true,
        data: {
          team: result.agentId,
          lead: result.role === 'lead' ? result.agentId : null,
          protocol: result.role,
          stage: null,
          confidence: result.confidence,
          reasoning: result.warning
            ? `${result.reason} | warning: ${result.warning}`
            : result.reason,
        },
      };
    } catch (error) {
      getLogger('domain:orchestrate').error(
        { operation: 'classify', taskId, err: error },
        error instanceof Error ? error.message : String(error),
      );
      return {
        success: false,
        error: {
          code: 'E_CLASSIFY_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  // ── CANT team-registry path (original W7a keyword scan) ──────────────────
  try {
    const { getCleoCantWorkflowsDir } = await import('@cleocode/core/core-paths');
    const { readFileSync, readdirSync, existsSync } = await import('node:fs');
    const { join } = await import('node:path');

    const workflowsDir = getCleoCantWorkflowsDir();
    const combined = `${request} ${context ?? ''}`.toLowerCase();

    const matches: Array<{ team: string; score: number; consultWhen: string; stages: string[] }> =
      [];

    if (existsSync(workflowsDir)) {
      const files = readdirSync(workflowsDir).filter((f: string) => f.endsWith('.cant'));
      for (const file of files) {
        try {
          const src = readFileSync(join(workflowsDir, file), 'utf-8');
          const teamMatch = /^team\s+(\S+):/m.exec(src);
          if (!teamMatch) continue;
          const teamName = teamMatch[1]!;
          const cwMatch = /consult-when:\s*["']?(.+?)["']?\s*$/m.exec(src);
          const consultWhen = cwMatch ? cwMatch[1]!.trim() : '';
          const stagesMatch = /stages:\s*\[([^\]]+)\]/.exec(src);
          const stages = stagesMatch ? stagesMatch[1]!.split(',').map((s: string) => s.trim()) : [];
          const hintWords = consultWhen.toLowerCase().split(/\s+/);
          const score = hintWords.filter((w: string) => combined.includes(w)).length;
          matches.push({ team: teamName, score, consultWhen, stages });
        } catch {
          // skip unreadable files
        }
      }
    }

    const localCantDir = join(projectRoot, CLEO_DIR_NAME, WORKFLOWS_SUBDIR);
    if (existsSync(localCantDir)) {
      const files = readdirSync(localCantDir).filter((f: string) => f.endsWith('.cant'));
      for (const file of files) {
        try {
          const src = readFileSync(join(localCantDir, file), 'utf-8');
          const teamMatch = /^team\s+(\S+):/m.exec(src);
          if (!teamMatch) continue;
          const teamName = teamMatch[1]!;
          const cwMatch = /consult-when:\s*["']?(.+?)["']?\s*$/m.exec(src);
          const consultWhen = cwMatch ? cwMatch[1]!.trim() : '';
          const stagesMatch = /stages:\s*\[([^\]]+)\]/.exec(src);
          const stages = stagesMatch ? stagesMatch[1]!.split(',').map((s: string) => s.trim()) : [];
          const hintWords = consultWhen.toLowerCase().split(/\s+/);
          const score = hintWords.filter((w: string) => combined.includes(w)).length;
          matches.push({ team: teamName, score, consultWhen, stages });
        } catch {
          // skip
        }
      }
    }

    if (matches.length === 0) {
      return {
        success: true,
        data: {
          team: null,
          lead: null,
          protocol: null,
          stage: null,
          confidence: 0,
          reasoning:
            'No CANT team definitions found. Seed teams.cant in the global workflows dir (W7b runtime enforcement) to enable team routing.',
        },
      };
    }

    matches.sort((a, b) => b.score - a.score);
    const best = matches[0]!;
    // Derive real confidence from keyword match density (replaces stub 0.5/0.1).
    // Score = matched-word-count; normalise against total hint words (floor 0.1).
    const allHintWords = best.consultWhen.toLowerCase().split(/\s+/).filter(Boolean);
    const normalised =
      allHintWords.length > 0 ? Math.min(best.score / allHintWords.length, 1.0) : 0;
    const confidence = best.score > 0 ? Math.max(normalised, 0.5) : 0.1;

    return {
      success: true,
      data: {
        team: best.team,
        lead: null,
        protocol: 'base-subagent',
        stage: best.stages[0] ?? null,
        confidence,
        reasoning:
          best.score > 0
            ? `Matched team '${best.team}' via consult-when hint: "${best.consultWhen}"`
            : `No strong match found; defaulting to first registered team '${best.team}'`,
      },
    };
  } catch (error) {
    getLogger('domain:orchestrate').error(
      { operation: 'classify', err: error },
      error instanceof Error ? error.message : String(error),
    );
    return {
      success: false,
      error: {
        code: 'E_CLASSIFY_FAILED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * T410 — Analyze a list of tasks for parallel safety.
 */
async function orchestrateAnalyzeParallelSafety(
  taskIds: string[],
  projectRoot: string,
): Promise<{ success: boolean; data?: unknown; error?: { code: string; message: string } }> {
  if (taskIds.length === 0) {
    return {
      success: true,
      data: {
        parallelSafe: true,
        groups: [] as string[][],
        note: 'No tasks provided — trivially parallel-safe',
      },
    };
  }

  try {
    const { getTaskAccessor } = await import('@cleocode/core/store/data-accessor');
    const accessor = await getTaskAccessor(projectRoot);
    const result = await accessor.queryTasks({});
    const allTasks = result?.tasks ?? [];

    const depMap = new Map<string, string[]>();
    for (const t of allTasks) {
      const deps: string[] = (t as { blockers?: string[] }).blockers ?? [];
      depMap.set(t.id, deps);
    }

    function transitiveClose(id: string, visited = new Set<string>()): Set<string> {
      if (visited.has(id)) return visited;
      visited.add(id);
      const deps = depMap.get(id) ?? [];
      for (const dep of deps) {
        transitiveClose(dep, visited);
      }
      return visited;
    }

    const closures = new Map<string, Set<string>>();
    for (const id of taskIds) {
      closures.set(id, transitiveClose(id));
    }

    function parallelSafe(a: string, b: string): boolean {
      const closureA = closures.get(a) ?? new Set();
      const closureB = closures.get(b) ?? new Set();
      return !closureA.has(b) && !closureB.has(a);
    }

    const groups: string[][] = [];
    for (const id of taskIds) {
      let placed = false;
      for (const group of groups) {
        if (group.every((member) => parallelSafe(id, member))) {
          group.push(id);
          placed = true;
          break;
        }
      }
      if (!placed) {
        groups.push([id]);
      }
    }

    return {
      success: true,
      data: {
        parallelSafe: groups.length <= 1,
        groups,
        taskCount: taskIds.length,
        groupCount: groups.length,
      },
    };
  } catch (error) {
    getLogger('domain:orchestrate').error(
      { operation: 'analyze/parallel-safety', err: error },
      error instanceof Error ? error.message : String(error),
    );
    return {
      success: false,
      error: {
        code: 'E_ANALYZE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ---------------------------------------------------------------------------
// T1118 L1 — Worktree lifecycle handlers
// ---------------------------------------------------------------------------

/**
 * Dispatch handler for `cleo orchestrate worktree.complete`.
 *
 * Per ADR-062 / T1587 / T1601 — uses `git merge --no-ff` rather than
 * cherry-pick so the agent's commit SHAs are preserved in the integration
 * branch's history. Project-agnostic: delegates target-branch resolution to
 * {@link getDefaultBranch} (no hardcoded `main`).
 *
 * @task T1601
 * @adr ADR-062
 */
async function handleWorktreeComplete(
  taskId: string,
  projectRoot: string,
  resolve?: 'auto' | 'manual',
): Promise<{
  success: boolean;
  data?: unknown;
  error?: { code: string; message: string; details?: unknown };
}> {
  try {
    // T9548 — route through the new completeWorktreeForTask SDK so the dispatch
    // handler gains:
    //  - Idempotency (re-run on completed worktree = noop)
    //  - `--resolve manual` support (skip auto-merge, record audit row)
    //  - Conflict envelope with recovery instructions
    const { completeWorktreeForTask } = await import(
      '@cleocode/core/orchestrate/worktree-complete'
    );
    const result = completeWorktreeForTask(taskId, projectRoot, {
      resolve: resolve ?? 'auto',
    });

    // Conflict outcome → structured failure envelope with recovery block.
    if (result.outcome === 'conflict') {
      return {
        success: false,
        error: {
          code: 'E_WORKTREE_COMPLETE_FAILED',
          message: result.reason,
          details: {
            taskId: result.taskId,
            integration: result.integration,
            recovery: result.recovery,
          },
        },
      };
    }

    return { success: true, data: result };
  } catch (error) {
    getLogger('domain:orchestrate').error(
      { operation: 'worktree.complete', taskId, err: error },
      error instanceof Error ? error.message : String(error),
    );
    return {
      success: false,
      error: {
        code: 'E_WORKTREE_COMPLETE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function handleWorktreeCleanup(
  projectRoot: string,
  taskIds: string[] | undefined,
): Promise<{ success: boolean; data?: unknown; error?: { code: string; message: string } }> {
  try {
    const { pruneOrphanedWorktrees } = await import('@cleocode/core/spawn/branch-lock');
    const activeSet = taskIds ? new Set(taskIds) : undefined;
    const result = pruneOrphanedWorktrees(projectRoot, activeSet);
    return { success: true, data: result };
  } catch (error) {
    getLogger('domain:orchestrate').error(
      { operation: 'worktree.cleanup', err: error },
      error instanceof Error ? error.message : String(error),
    );
    return {
      success: false,
      error: {
        code: 'E_WORKTREE_CLEANUP_FAILED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function handleWorktreePrune(
  projectRoot: string,
  taskId: string | undefined,
): Promise<{ success: boolean; data?: unknown; error?: { code: string; message: string } }> {
  try {
    const { pruneWorktree, pruneOrphanedWorktrees } = await import(
      '@cleocode/core/spawn/branch-lock'
    );
    if (taskId) {
      const result = pruneWorktree(taskId, projectRoot);
      return {
        success: true,
        data: {
          ...result,
          coverage: 'Legacy single-task cleanup; no TTL, size budget or machine-wide scan.',
          reaperCommand: 'cleo hygiene census --all-projects --dry-run',
        },
      };
    }
    const result = pruneOrphanedWorktrees(projectRoot, undefined);
    return {
      success: true,
      data: {
        ...result,
        mode: 'bulk',
        coverage:
          'Legacy project cleanup does not select completed tasks or scan other projects. Use the worktree census reaper.',
        reaperCommand: 'cleo hygiene census --all-projects --dry-run',
      },
    };
  } catch (error) {
    getLogger('domain:orchestrate').error(
      { operation: 'worktree.prune', taskId, err: error },
      error instanceof Error ? error.message : String(error),
    );
    return {
      success: false,
      error: {
        code: 'E_WORKTREE_PRUNE_FAILED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

// ---------------------------------------------------------------------------
// T935 — HITL approval gate handlers
// ---------------------------------------------------------------------------

async function handlePendingApprovals(
  startTime: number,
  source?: GatewaySource,
): Promise<DispatchResponse> {
  try {
    const pending = await listPendingApprovalsForDispatch();
    let approvals: Awaited<ReturnType<typeof withApprovalTokensForDispatch>> = pending.map(
      ({ token: _token, ...approval }) => approval,
    );
    try {
      await requireOwnerAuthority(getProjectRoot(), undefined, source);
      approvals = await withApprovalTokensForDispatch(pending);
    } catch (error) {
      if (
        !(error instanceof CleoError) ||
        !['E_OVERRIDE_NOT_OWNER', 'E_OVERRIDE_FORBIDDEN_AGENT_ROLE'].includes(error.codeName ?? '')
      )
        throw error;
    }
    return {
      meta: dispatchMeta('query', 'orchestrate', 'pending', startTime),
      success: true,
      data: { approvals, count: approvals.length, total: approvals.length },
    };
  } catch (error) {
    getLogger('domain:orchestrate').error(
      { operation: 'pending', err: error },
      error instanceof Error ? error.message : String(error),
    );
    return handleErrorResult('query', 'orchestrate', 'pending', error, startTime);
  }
}

async function handleApproveGate(
  params: Record<string, unknown> | undefined,
  startTime: number,
  source?: GatewaySource,
): Promise<DispatchResponse> {
  const resumeToken = params?.resumeToken as string | undefined;
  if (!resumeToken)
    return errorResult(
      'mutate',
      'orchestrate',
      'approve',
      'E_VALIDATION',
      'resumeToken is required',
      startTime,
    );

  const approver =
    typeof params?.approver === 'string' && params.approver.length > 0
      ? params.approver
      : 'cli-user';
  const reason = typeof params?.reason === 'string' ? params.reason : undefined;

  try {
    await requireOwnerAuthority(getProjectRoot(), undefined, source);
    const existing = await lookupApprovalByTokenForDispatch(resumeToken);
    if (existing === null)
      return errorResult(
        'mutate',
        'orchestrate',
        'approve',
        'E_APPROVAL_NOT_FOUND',
        `no approval gate for token ${resumeToken}`,
        startTime,
      );

    const { approveGate, assertCurrentApprovalToken, isApprovedHere } = await import(
      '@cleocode/playbooks'
    );
    const secret = __playbookRuntimeOverrides.approvalSecret;
    assertCurrentApprovalToken(existing.token);
    if (isApprovedHere(existing, secret)) {
      return {
        meta: dispatchMeta('mutate', 'orchestrate', 'approve', startTime),
        success: true,
        data: { ...existing, idempotent: true },
      };
    }
    if (existing.status === 'rejected')
      return errorResult(
        'mutate',
        'orchestrate',
        'approve',
        'E_APPROVAL_ALREADY_DECIDED',
        `gate ${existing.approvalId} was rejected${existing.reason ? ` (${existing.reason})` : ''}`,
        startTime,
      );

    const db = await acquirePlaybookDb();
    const updated = approveGate(db, resumeToken, approver, reason, secret);
    return {
      meta: dispatchMeta('mutate', 'orchestrate', 'approve', startTime),
      success: true,
      data: updated,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('E_APPROVAL_ALREADY_DECIDED'))
      return errorResult(
        'mutate',
        'orchestrate',
        'approve',
        'E_APPROVAL_ALREADY_DECIDED',
        message,
        startTime,
      );
    if (message.includes('E_APPROVAL_NOT_FOUND'))
      return errorResult(
        'mutate',
        'orchestrate',
        'approve',
        'E_APPROVAL_NOT_FOUND',
        message,
        startTime,
      );
    getLogger('domain:orchestrate').error({ operation: 'approve', err: error }, message);
    return handleErrorResult('mutate', 'orchestrate', 'approve', error, startTime);
  }
}

async function handleRejectGate(
  params: Record<string, unknown> | undefined,
  startTime: number,
  source?: GatewaySource,
): Promise<DispatchResponse> {
  const resumeToken = params?.resumeToken as string | undefined;
  if (!resumeToken)
    return errorResult(
      'mutate',
      'orchestrate',
      'reject',
      'E_VALIDATION',
      'resumeToken is required',
      startTime,
    );

  const reason = typeof params?.reason === 'string' ? params.reason.trim() : '';
  if (reason.length === 0)
    return errorResult(
      'mutate',
      'orchestrate',
      'reject',
      'E_VALIDATION',
      'reason is required for rejection',
      startTime,
    );

  const approver =
    typeof params?.approver === 'string' && params.approver.length > 0
      ? params.approver
      : 'cli-user';

  try {
    await requireOwnerAuthority(getProjectRoot(), undefined, source);
    const existing = await lookupApprovalByTokenForDispatch(resumeToken);
    if (existing === null)
      return errorResult(
        'mutate',
        'orchestrate',
        'reject',
        'E_APPROVAL_NOT_FOUND',
        `no approval gate for token ${resumeToken}`,
        startTime,
      );

    const { rejectGate, assertCurrentApprovalToken } = await import('@cleocode/playbooks');
    assertCurrentApprovalToken(existing.token, 'rejected');
    if (existing.status === 'rejected') {
      return {
        meta: dispatchMeta('mutate', 'orchestrate', 'reject', startTime),
        success: true,
        data: { ...existing, idempotent: true },
      };
    }
    if (existing.status === 'approved')
      return errorResult(
        'mutate',
        'orchestrate',
        'reject',
        'E_APPROVAL_ALREADY_DECIDED',
        `gate ${existing.approvalId} was already approved`,
        startTime,
      );

    const db = await acquirePlaybookDb();
    const updated = rejectGate(db, resumeToken, approver, reason);
    return {
      meta: dispatchMeta('mutate', 'orchestrate', 'reject', startTime),
      success: true,
      data: updated,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('E_APPROVAL_ALREADY_DECIDED'))
      return errorResult(
        'mutate',
        'orchestrate',
        'reject',
        'E_APPROVAL_ALREADY_DECIDED',
        message,
        startTime,
      );
    if (message.includes('E_APPROVAL_NOT_FOUND'))
      return errorResult(
        'mutate',
        'orchestrate',
        'reject',
        'E_APPROVAL_NOT_FOUND',
        message,
        startTime,
      );
    getLogger('domain:orchestrate').error({ operation: 'reject', err: error }, message);
    return handleErrorResult('mutate', 'orchestrate', 'reject', error, startTime);
  }
}
