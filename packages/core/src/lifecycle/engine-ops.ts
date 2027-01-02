/**
 * Lifecycle Engine Operations — business logic layer.
 *
 * Contains all lifecycle domain logic migrated from
 * `packages/cleo/src/dispatch/engines/lifecycle-engine.ts` (ENG-MIG-9 / T1576).
 *
 * Sub-domains:
 *   lifecycle.*       - RCASD-IVTR+C pipeline stage management
 *   lifecycle.gate.*  - Stage gate pass/fail recording
 *   lifecycle.scope   - Subagent scope enforcement (T1162 / ADR-054)
 *
 * Each exported function returns `EngineResult` and is importable from
 * `@cleocode/core/internal` so the CLI dispatch layer can call them without
 * any intermediate engine file.
 *
 * @task T1576 — ENG-MIG-9
 * @epic T1566
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  LifecycleCheckParams,
  LifecycleProgressParams,
  LifecycleResetParams,
  LifecycleSkipParams,
  Session,
} from '@cleocode/contracts';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { getProjectRoot } from '../paths.js';
import { resolveBoundSession } from '../store/session-store.js';
import { getForceBypassPath } from '../tasks/gate-audit.js';
import { getPipelineStageOrder, isPipelineTransitionForward } from '../tasks/pipeline-stage.js';
import {
  checkGate,
  checkStagePrerequisites,
  failGate,
  getLifecycleGates,
  getLifecycleHistory,
  getLifecycleStatus,
  getStagePrerequisites,
  listEpicsWithLifecycle,
  passGate,
  recordStageProgress,
  resetStage,
  resolveStageAlias,
  skipStageWithReason,
} from './index.js';

// ============================================================================
// Lifecycle Scope Guard (T1162 / ADR-054)
//
// Prevents subagents from unilaterally advancing a parent epic's lifecycle
// stages to bypass gate checks. A lifecycle mutation on epic <epicId> is only
// allowed when:
//   (a) the active session is scoped to that epic itself, OR
//   (b) the active session is a global scope (owner-level access), OR
//   (c) CLEO_OWNER_OVERRIDE=1 env var is set (audited escape hatch).
//
// A subagent whose session is scoped to a child task (e.g. epic:T1150 with
// rootTaskId=T1162) is NOT authorised to advance T1150's lifecycle stages
// and will receive E_LIFECYCLE_SCOPE_DENIED.
//
// Root incident: during T1150 orchestration a subagent advanced all 9 lifecycle
// stages of T1150 within 75 seconds (17:59:17→18:00:32, 2026-04-21) to bypass
// E_LIFECYCLE_GATE_FAILED. This guard closes that vector.
//
// @adr ADR-054 (scope-guard addendum)
// @task T1162
// ============================================================================

/** Append a lifecycle-scope-bypass entry to the force-bypass audit trail. */
async function appendLifecycleScopeBypassLine(
  projectRoot: string,
  epicId: string,
  sessionScope: string,
  reason: string,
): Promise<void> {
  const path = getForceBypassPath(projectRoot);
  await mkdir(dirname(path), { recursive: true });
  const record = {
    timestamp: new Date().toISOString(),
    type: 'lifecycle_scope_bypass',
    epicId,
    sessionScope,
    overrideReason: reason,
    pid: process.pid,
    command: (process.argv.slice(1).join(' ') || 'cleo').slice(0, 512),
  };
  await appendFile(path, `${JSON.stringify(record)}\n`, { encoding: 'utf-8' });
}

/**
 * Enforce that the active session is authorised to mutate lifecycle stages for
 * the given epic.
 *
 * Returns `null` on success. Returns an `EngineResult` error when the caller
 * is denied and should immediately return that result to the caller.
 *
 * @param epicId      - The epic whose lifecycle stage is being mutated.
 * @param projectRoot - Absolute project root (used for DB + audit I/O).
 *
 * @task T1162
 */
export async function enforceScopeForLifecycleMutation(
  epicId: string,
  projectRoot?: string,
): Promise<EngineResult | null> {
  // Resolve the CALLER's session (T11640 — connection-handle → env → active),
  // NOT the most-recent active row: the scope guard must authorise the agent
  // that actually issued this lifecycle mutation, not whoever wrote the DB last.
  // If there is no resolvable session, allow the operation — session enforcement
  // is handled separately by requireActiveSession().
  // T12500: bound tiers only — another agent's newest session must neither
  // authorise nor refuse this caller's mutation.
  let session: Session | null;
  try {
    session = (await resolveBoundSession(projectRoot))?.session ?? null;
  } catch {
    // DB not available or not initialised — let the downstream operation
    // surface its own error rather than blocking here.
    return null;
  }

  if (!session) {
    // No active session — defer to session enforcement middleware.
    return null;
  }

  const scope = session.scope;

  // (b) Global scope — owner-level access, always allowed.
  if (scope.type === 'global') {
    return null;
  }

  // (a) Session is scoped directly to this epic — allowed.
  //
  // The critical check is `rootTaskId === epicId`. The `epicId` field on the
  // scope records which epic the session belongs to, but a subagent working on
  // a CHILD task has `rootTaskId = <child>` while `epicId = <parent epic>`.
  // Matching on `epicId` alone would allow any child-task session to advance
  // the parent epic's lifecycle — exactly the T1150 bypass vector we are
  // closing. We therefore require that the session is rooted at the epic
  // itself (rootTaskId = epicId), OR that the session has no rootTaskId set
  // (implicit: session was started with `--scope epic:<epicId>` directly).
  if (scope.type === 'epic') {
    const rootId = scope.rootTaskId ?? scope.epicId;
    if (rootId === epicId) {
      return null;
    }
  }

  // Any other scope (child task, different epic, custom, etc.) is denied
  // unless the owner override env var is set.
  // T13790: only the owner (owner-marked session, own terminal) may override;
  // restricted roles and unlabelled agents are refused, and audited.
  const { resolveOwnerOverride } = await import('../security/owner-override-authority.js');
  const owner = await resolveOwnerOverride(getProjectRoot(projectRoot), {
    surface: 'lifecycle scope guard',
    taskId: epicId,
    sessionId: session.id,
  });
  const overrideAllowed = owner.requested && owner.allowed;

  if (overrideAllowed) {
    // Emit audit trail entry and allow — best-effort, non-blocking.
    const reason = (process.env['CLEO_OWNER_OVERRIDE_REASON'] ?? '').trim() || 'unspecified';
    const scopeStr = scope.epicId ? `epic:${scope.epicId}` : scope.type;
    try {
      const root = getProjectRoot(projectRoot);
      await appendLifecycleScopeBypassLine(root, epicId, scopeStr, reason);
    } catch {
      // Audit write failure must not block the operation.
    }
    return null;
  }

  // Build a human-readable description of the current scope.
  const scopeDesc =
    scope.type === 'epic' && scope.epicId
      ? `epic:${scope.epicId}${scope.rootTaskId && scope.rootTaskId !== scope.epicId ? ` (rootTaskId: ${scope.rootTaskId})` : ''}`
      : scope.type;

  return engineError(
    'E_LIFECYCLE_SCOPE_DENIED',
    `Lifecycle stage advancement for epic ${epicId} requires a session scoped to that epic or an owner override. ` +
      `Current session scope: ${scopeDesc}. ` +
      `Use CLEO_OWNER_OVERRIDE=1 (with CLEO_OWNER_OVERRIDE_REASON) if this is an authorized operation.`,
    {
      fix: `Start a session scoped to the target epic: cleo session start --scope epic:${epicId}`,
      alternatives: [
        {
          action: 'Start an epic-scoped session',
          command: `cleo session start --scope epic:${epicId} --name "Lifecycle work"`,
        },
        {
          action: 'Emergency override (audited)',
          command: `CLEO_OWNER_OVERRIDE=1 CLEO_OWNER_OVERRIDE_REASON="..." cleo lifecycle complete ${epicId} <stage>`,
        },
      ],
    },
  );
}

// ============================================================================
// Exported engine functions (EngineResult wrappers)
// ============================================================================

/**
 * List all epic IDs that have RCASD pipeline data.
 *
 * @param projectRoot - Absolute project root path.
 */
export async function listRcsdEpics(projectRoot?: string): Promise<string[]> {
  return listEpicsWithLifecycle(getProjectRoot(projectRoot));
}

/**
 * lifecycle.check / lifecycle.status — Get lifecycle status for an epic.
 *
 * @param epicId      - Epic task ID to query.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 */
export async function lifecycleStatus(epicId: string, projectRoot?: string): Promise<EngineResult> {
  if (!epicId) {
    return engineError('E_INVALID_INPUT', 'epicId is required');
  }
  try {
    const data = await getLifecycleStatus(getProjectRoot(projectRoot), { epicId });
    return engineSuccess(data);
  } catch (err) {
    if (err instanceof Error) {
      return engineError('E_LIFECYCLE_STATUS', err.message);
    }
    throw err;
  }
}

/**
 * lifecycle.history — Stage transition history.
 *
 * @param taskId      - Task or epic ID to query.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 */
export async function lifecycleHistory(
  taskId: string,
  projectRoot?: string,
): Promise<EngineResult> {
  try {
    const data = await getLifecycleHistory(getProjectRoot(projectRoot), { taskId });
    return engineSuccess(data);
  } catch (err) {
    if (err instanceof Error) {
      return engineError('E_LIFECYCLE_HISTORY', err.message);
    }
    throw err;
  }
}

/**
 * lifecycle.gates — Get all gate statuses for an epic.
 *
 * @param taskId      - Task or epic ID to query.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 */
export async function lifecycleGates(taskId: string, projectRoot?: string): Promise<EngineResult> {
  try {
    const data = await getLifecycleGates(getProjectRoot(projectRoot), { taskId });
    return engineSuccess(data);
  } catch (err) {
    if (err instanceof Error) {
      return engineError('E_LIFECYCLE_GATES', err.message);
    }
    throw err;
  }
}

/**
 * lifecycle.prerequisites — Get required prior stages for a target stage.
 *
 * @param targetStage - The pipeline stage to query prerequisites for.
 * @param _projectRoot - Unused (pure data lookup, no I/O).
 *
 * @task T4785
 */
export async function lifecyclePrerequisites(
  targetStage: string,
  _projectRoot?: string,
): Promise<EngineResult> {
  if (!targetStage) {
    return engineError('E_INVALID_INPUT', 'targetStage is required');
  }
  try {
    const data = getStagePrerequisites(targetStage);
    return engineSuccess({ targetStage, ...data });
  } catch (err) {
    if (err instanceof Error) {
      return engineError('E_LIFECYCLE_PREREQUISITES', err.message);
    }
    throw err;
  }
}

/**
 * lifecycle.check — Check if a stage's prerequisites are met.
 *
 * @param epicId      - The epic to validate stage prerequisites against.
 * @param targetStage - The target stage to check prerequisites for.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 */
export async function lifecycleCheck(
  epicId: string,
  targetStage: string,
  projectRoot?: string,
): Promise<EngineResult> {
  if (!epicId || !targetStage) {
    return engineError('E_INVALID_INPUT', 'epicId and targetStage are required');
  }
  try {
    const data = await checkStagePrerequisites(getProjectRoot(projectRoot), {
      epicId,
      targetStage: targetStage as LifecycleCheckParams['targetStage'],
    });
    return engineSuccess(data);
  } catch (err) {
    if (err instanceof Error) {
      return engineError('E_LIFECYCLE_CHECK', err.message);
    }
    throw err;
  }
}

/**
 * lifecycle.progress / lifecycle.record — Record stage completion.
 *
 * Enforces forward-only stage progression and lifecycle gate checks.
 * Applies the T1162 scope guard to prevent subagents from bypassing gates.
 *
 * @param taskId      - Epic or task ID to update.
 * @param stage       - Stage name (accepts aliases resolved via resolveStageAlias).
 * @param status      - New status for the stage.
 * @param notes       - Optional notes for the stage transition.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 * @task T1162 - Scope guard: subagents may not advance a parent epic's lifecycle.
 */
export async function lifecycleProgress(
  taskId: string,
  stage: string,
  status: string,
  notes?: string,
  projectRoot?: string,
): Promise<EngineResult> {
  if (!taskId || !stage || !status) {
    return engineError('E_INVALID_INPUT', 'taskId, stage, and status are required');
  }

  // T1162: Enforce that the active session is authorised to mutate this epic's
  // lifecycle stages. Subagents scoped to a child task are rejected.
  const scopeDenied = await enforceScopeForLifecycleMutation(taskId, projectRoot);
  if (scopeDenied) return scopeDenied;

  // T929: resolve shorthand aliases (e.g. 'architecture' → 'architecture_decision')
  // before any validation or forward-only checks so the full RCASD chain can be
  // advanced in one call per stage without knowing internal canonical names.
  stage = resolveStageAlias(stage);

  try {
    // Enforce forward-only stage progression
    if (status === 'in_progress' || status === 'completed') {
      const current = await getLifecycleStatus(getProjectRoot(projectRoot), { taskId });
      if (current.currentStage) {
        if (!isPipelineTransitionForward(current.currentStage, stage)) {
          const currentOrder = getPipelineStageOrder(current.currentStage);
          const newOrder = getPipelineStageOrder(stage);
          return engineError(
            'E_LIFECYCLE_BACKWARD',
            `Cannot move backward from "${current.currentStage}" (stage ${currentOrder}) to "${stage}" (stage ${newOrder}). Pipeline stages are forward-only.`,
          );
        }
      }

      // Enforce lifecycle gates for stage transitions (T5698)
      const gateResult = await checkGate(taskId, stage, projectRoot);
      if (!gateResult.allowed) {
        // T14299: name the stage that blocks, and the verb that clears it.
        const blocking = gateResult.missingPrerequisites[0] ?? '<stage>';
        return engineError('E_LIFECYCLE_GATE_FAILED', gateResult.message, {
          fix: `cleo lifecycle complete ${taskId} ${blocking}`,
          alternatives: [
            { action: 'inspect the stages', command: `cleo lifecycle show ${taskId}` },
            {
              action: 'skip the stage',
              command: `cleo lifecycle skip ${taskId} ${blocking} --reason "<why>"`,
            },
          ],
        });
      }
    }

    const data = await recordStageProgress(getProjectRoot(projectRoot), {
      taskId,
      stage: stage as LifecycleProgressParams['stage'],
      status: status as LifecycleProgressParams['status'],
      notes,
    });
    return engineSuccess({ ...data, recorded: true });
  } catch (err) {
    if (err instanceof Error) {
      return engineError('E_LIFECYCLE_PROGRESS', err.message);
    }
    throw err;
  }
}

/**
 * lifecycle.skip — Skip a stage with reason.
 *
 * Applies the T1162 scope guard to prevent subagents from skipping a parent
 * epic's lifecycle stages.
 *
 * @param taskId      - Epic or task ID to update.
 * @param stage       - Stage name to skip.
 * @param reason      - Reason for skipping.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 * @task T1162 - Scope guard: subagents may not skip a parent epic's lifecycle stages.
 */
export async function lifecycleSkip(
  taskId: string,
  stage: string,
  reason: string,
  projectRoot?: string,
): Promise<EngineResult> {
  if (!taskId || !stage || !reason) {
    return engineError('E_INVALID_INPUT', 'taskId, stage, and reason are required');
  }

  // T1162: Enforce scope — a subagent scoped to a child task cannot skip
  // lifecycle stages on the parent epic.
  const scopeDenied = await enforceScopeForLifecycleMutation(taskId, projectRoot);
  if (scopeDenied) return scopeDenied;

  try {
    const data = await skipStageWithReason(getProjectRoot(projectRoot), {
      taskId,
      stage: stage as LifecycleSkipParams['stage'],
      reason,
    });
    return engineSuccess({ ...data, skipped: true });
  } catch (err) {
    if (err instanceof Error) {
      return engineError('E_LIFECYCLE_SKIP', err.message);
    }
    throw err;
  }
}

/**
 * lifecycle.reset — Reset a stage (emergency).
 *
 * Applies the T1162 scope guard to prevent subagents from resetting a parent
 * epic's lifecycle stages.
 *
 * @param taskId      - Epic or task ID to reset.
 * @param stage       - Stage name to reset.
 * @param reason      - Reason for the reset.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 * @task T1162 - Scope guard: subagents may not reset a parent epic's lifecycle stages.
 */
export async function lifecycleReset(
  taskId: string,
  stage: string,
  reason: string,
  projectRoot?: string,
): Promise<EngineResult> {
  if (!taskId || !stage || !reason) {
    return engineError('E_INVALID_INPUT', 'taskId, stage, and reason are required');
  }

  // T1162: Enforce scope — a subagent scoped to a child task cannot reset
  // lifecycle stages on the parent epic.
  const scopeDenied = await enforceScopeForLifecycleMutation(taskId, projectRoot);
  if (scopeDenied) return scopeDenied;

  try {
    const data = await resetStage(getProjectRoot(projectRoot), {
      taskId,
      stage: stage as LifecycleResetParams['stage'],
      reason,
    });
    return engineSuccess({ ...data, reset: 'pending' });
  } catch (err) {
    if (err instanceof Error) {
      return engineError('E_LIFECYCLE_RESET', err.message);
    }
    throw err;
  }
}

/**
 * lifecycle.gate.pass — Mark gate as passed.
 *
 * @param taskId      - Epic or task ID.
 * @param gateName    - Name of the gate to pass.
 * @param agent       - Agent that performed the gate check (defaults to 'system').
 * @param notes       - Optional notes for the gate pass.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 */
export async function lifecycleGatePass(
  taskId: string,
  gateName: string,
  agent?: string,
  notes?: string,
  projectRoot?: string,
): Promise<EngineResult> {
  if (!taskId || !gateName) {
    return engineError('E_INVALID_INPUT', 'taskId and gateName are required');
  }
  try {
    const data = await passGate(getProjectRoot(projectRoot), {
      taskId,
      gateName,
      agent: agent ?? 'system',
      notes,
    });
    return engineSuccess({ ...data, status: 'passed' });
  } catch (err) {
    if (err instanceof Error) {
      return cleoErrorToEngineResult(err, 'E_LIFECYCLE_GATE_PASS');
    }
    throw err;
  }
}

/**
 * lifecycle.gate.fail — Mark gate as failed.
 *
 * @param taskId      - Epic or task ID.
 * @param gateName    - Name of the gate to fail.
 * @param reason      - Reason the gate failed.
 * @param projectRoot - Absolute project root path.
 *
 * @task T4785
 */
export async function lifecycleGateFail(
  taskId: string,
  gateName: string,
  reason?: string,
  projectRoot?: string,
): Promise<EngineResult> {
  if (!taskId || !gateName) {
    return engineError('E_INVALID_INPUT', 'taskId and gateName are required');
  }
  try {
    const data = await failGate(getProjectRoot(projectRoot), {
      taskId,
      gateName,
      reason: reason ?? '',
    });
    return engineSuccess({ ...data, status: 'failed' });
  } catch (err) {
    if (err instanceof Error) {
      return cleoErrorToEngineResult(err, 'E_LIFECYCLE_GATE_FAIL');
    }
    throw err;
  }
}
