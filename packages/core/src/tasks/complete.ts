/**
 * Task completion logic.
 * @task T4461
 * @epic T4454
 */

import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  AcceptanceGate,
  ClosureWaiver,
  DisposeWorktreeResult,
  KnowledgeCoverage,
  LocalAncestryMode,
  Task,
  TaskChangeSet,
  TaskRecord,
  TaskRef,
  TaskVerification,
  VerificationGate,
  WorktreeIntegrationOutcome,
} from '@cleocode/contracts';
// safeAppendLog replaced by tx.appendLog inside transaction (T023)
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { OperationExecutionContext } from '@cleocode/contracts/jobs';
import { isSettledChild, TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { loadConfig } from '../config.js';
import { compactKnowledgeCoverage } from '../doctor/knowledge-summary.js';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { requiresStagedPipeline } from '../lifecycle/kind-requirements.js';
import { getLogger } from '../logger.js';
import { assessKnowledgeCoverage } from '../nexus/knowledge.js';
import { integrationDisabledReason } from '../orchestrate/worktree-complete.js';
import { getProjectRoot, resolveOrCwd } from '../paths.js';
import {
  captureProjectScope,
  readProjectInfoAtDirectorySync,
  worktreeScope,
} from '../project-scope.js';
import { buildSagaAutoCloseEvidence, findSagasGroupingTask } from '../sagas/storage.js';
import { wrapWithAgentSession } from '../sessions/agent-session-adapter.js';
import { requireActiveSession } from '../sessions/session-enforcement.js';
import { createOperationExecutionContext, trackBackgroundOp } from '../store/background-ops.js';
import type { DataAccessor, TransactionAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { resolveBoundSessionId } from '../store/session-store.js';
import { resolveAuditActor } from '../store/sync/write-actor.js';
import { fencedClaimGuard } from '../store/task-claim.js';
import { assertTaskVersion, nextTaskVersion, taskVersion } from '../store/task-version.js';
import {
  appendAcCoverageForceBypass,
  appendAcWaiverAudit,
  applyWaivers,
  computeAcCoverage,
  readOwnerOverride,
  resolveWaivers,
  type UnsatisfiedAc,
} from './ac-coverage-gate.js';
import { type AcCoverageAccessor, completionCoverageAccessor } from './ac-table.js';
import { assertCancelledChildrenWaived } from './cancelled-child-waiver.js';
import { closureWaiversOf, waivedPrOf } from './closure-waiver.js';
import type { MergedCiOutcome } from './complete-ci.js';
import { buildRollupEvidence, isCoordinationParent } from './coordination-parent.js';
import { createAcceptanceEnforcement } from './enforcement.js';
import { epicStageBlockers, stageGateModeFrom, stageGateRemedy } from './epic-enforcement.js';
import { revalidateEvidence, taskEvidenceKindReport } from './evidence.js';
import { taskEvidenceAtoms } from './evidence-paths.js';
import { readAllowCachedGates } from './gate-result-cache.js';
import {
  TypedRevalidationError,
  typedGateAdmissionMs,
  validateTaskGateCompletion,
} from './gate-runner.js';
import { validateNexusImpactGate } from './nexus-impact-gate.js';
import { isTerminalPipelineStage, isValidPipelineStage } from './pipeline-stage.js';
import {
  missingRequiredGates as findMissingRequiredGates,
  loadVerificationGatePolicy,
  requiredGatesFor,
  type VerificationGatePolicy,
} from './verification-policy.js';

/**
 * IVTR execution stages — tasks in these stages auto-advance to 'release'
 * when marked complete (cleo complete TXXX).  T719.
 *
 * Historical note: prior to T871 this set drove the only pipeline-stage
 * side-effect of `cleo complete`. T871 adds a second (always-fires) step
 * that sets `pipelineStage='contribution'` so status and pipeline_stage
 * stay in sync — the Studio pipeline DONE column depends on this.
 */
const EXECUTION_STAGES_FOR_RELEASE = new Set(['implementation', 'validation', 'testing']);

/** Options for completing a task. */
export interface CompleteTaskOptions {
  taskId: string;
  notes?: string;
  changeset?: string;
  /** Reason for acknowledging CRITICAL impact risk (bypasses nexusImpact gate). */
  acknowledgeRisk?: string;
  /**
   * Reason for overriding the `E_EPIC_HAS_PENDING_CHILDREN` guard.
   *
   * When provided, `cleo complete <epicId>` is allowed even if the epic still
   * has pending or active children. The override is audited to
   * `.cleo/audit/premature-close.jsonl` (ADR-051 pattern).
   *
   * @task T1632
   */
  overrideReason?: string;
  /**
   * Comma-separated AC tokens (UUIDs or `AC<n>` aliases) that the caller
   * waives from the AC-coverage gate (T10509). Each token MUST resolve to
   * an AC row on the task. The {@link waiveReason} is mandatory whenever
   * this field is set; supplying `waiveAc` without `waiveReason` is rejected
   * with `E_AC_COVERAGE_INCOMPLETE`.
   *
   * Waivers are recorded to `.cleo/audit/ac-waiver.jsonl` for forensic
   * traceability per ADR-079-r4 §4.
   *
   * @task T10509
   * @saga T10377 (SG-IVTR-AC-BINDING)
   */
  waiveAc?: string;
  /**
   * Justification text for the {@link waiveAc} waiver. Mandatory whenever
   * `waiveAc` is non-empty. Captured verbatim in the audit row.
   *
   * @task T10509
   */
  waiveReason?: string;
  /** Who approved the {@link waiveAc} waiver (T14812); recorded in the audit row. */
  waiveApprovedBy?: string;
  /**
   * Reason for waiving the `E_CANCELLED_CHILD_NO_WAIVER` gate (PM-Core V2
   * design-point 4). When a parent has `cancelled` children, completion is
   * blocked unless this waiver is supplied: a cancelled child represents work
   * that was NOT done, so it must not silently satisfy parent completion.
   *
   * When set, the waiver is audited to `.cleo/audit/cancelled-child-waiver.jsonl`.
   * Cite a replacement task id in the reason when the cancelled work was
   * superseded by other done work.
   *
   * @saga T10538 (PM-Core V2 agent-trust)
   */
  cancelledChildWaiverReason?: string;
  /**
   * Reason for waiving the `E_CLEO_DEPENDENCY` gate when this task's own work
   * is done but its `depends` edges point at not-yet-terminal tasks (a stale or
   * over-specified dependency). When set, completion proceeds despite the
   * unresolved depends edges and the decision is audited to
   * `.cleo/audit/depends-waiver.jsonl`.
   *
   * @task T11954 (DHQ-071)
   */
  waiveDependsReason?: string;
  /**
   * The PR `cleo done --pr <n>` named: the merged-CI check derives the change
   * set through it, as the plan did, so both judge the same carrier (T13637).
   */
  prNumber?: number;
  /**
   * Optimistic-concurrency guard: the task version (`updatedAt`) the caller
   * read. It is compared with the stored row inside the completion's write
   * transaction; a mismatch fails with `E_CONFLICT`. When omitted, the version
   * this call read first is the expectation, so a completion never overwrites
   * an edit committed after that read.
   *
   * @task T12503
   */
  expectedUpdatedAt?: string;
  /** Reject completion when the retained claim generation differs (task/v1 fencing). */
  expectedEpoch?: number;
  /**
   * The epoch the claim fence read itself (T16850). The write refuses when somebody took the task
   * since. Unlike {@link expectedEpoch} it asks for the holder's session only while a claim is
   * live. The dispatcher drops a value a caller sends.
   */
  fencedEpoch?: number;
  /**
   * Skip worktree merging (`cleo complete --no-integrate`). Terminal-task
   * cleanup still releases locks and removes proven-safe worktrees, keeping branches.
   */
  noIntegrate?: boolean;
}

/**
 * Summary of the llmtxt ContributionReceipt emitted when wrapping
 * completion in an AgentSession (T947). The full receipt is persisted
 * to `.cleo/audit/receipts.jsonl`; here we surface only the
 * correlation fields the CLI needs for display.
 */
export interface TaskCompletionReceiptSummary {
  /** 128-bit unguessable session id from llmtxt. */
  receiptId: string;
  /** Ed25519 signature (present for RemoteBackend; stub until llmtxt T461). */
  signature?: string;
  /** Ancestry mode recorded when completed in a local-only git repository (T15353). */
  ancestryMode?: 'local-ancestry';
  /** Local default branch used for local-ancestry verification (T15353). */
  defaultBranch?: string;
  /** Local merge commit SHA when the task landed on the local default branch (T15353). */
  mergeCommitSha?: string;
}

/** Result of completing a task. */
export interface CompleteTaskResult {
  /** Coverage assessed after completion without asserting all runtime callers are known. */
  knowledgeCoverage?: KnowledgeCoverage;
  task: Task;
  autoCompleted?: string[];
  unblockedTasks?: Array<Pick<TaskRef, 'id' | 'title'>>;
  /**
   * `true` when the task was already `done` and the call was an idempotent
   * no-op (T12102 / gh#1196). No gates re-ran, no writes occurred, and the
   * caller should surface success with an `already done` note so the
   * recovery path after a timed-out complete is simply "run it again".
   *
   * @task T12102
   */
  alreadyCompleted?: boolean;
  /**
   * llmtxt ContributionReceipt correlation (T947). Absent when the
   * AgentSession adapter degraded to a no-op (peer deps missing) or
   * when running in VITEST with no audit layer.
   */
  receipt?: TaskCompletionReceiptSummary;
  /**
   * Local-ancestry completion mode recorded when a remote-less git repository
   * completed without a remote merge-status lookup (T15353).
   */
  localAncestry?: LocalAncestryMode;
  /**
   * What completion did with the task's worktree branch (T14053). Absent only
   * when the integration helper could not load.
   */
  integration?: WorktreeIntegrationOutcome;
  /** Terminal-task cleanup receipts; every branch is retained. */
  worktreeRelease?: DisposeWorktreeResult[];
}

interface CompletionEnforcement {
  acceptanceMode: 'off' | 'warn' | 'block';
  acceptanceRequiredForPriorities: string[];
  verificationEnabled: boolean;
  /** Gates per evidence kind; a task's are {@link requiredGatesFor} its kind (T14001). */
  verificationPolicy: Pick<VerificationGatePolicy, 'requiredGatesByKind'>;
  verificationMaxRounds: number;
  lifecycleMode: VerificationGatePolicy['lifecycleMode'];
}

async function loadCompletionEnforcement(cwd?: string): Promise<CompletionEnforcement> {
  // In VITEST, use permissive defaults when config keys are absent.
  // Tests that need enforcement write their own config, which overrides these defaults.
  const isTest = !!process.env.VITEST;

  const config = await loadConfig(cwd);
  const acceptance = config.enforcement?.acceptance;
  const verificationCfg = config.verification;
  const acceptanceMode = acceptance?.mode ?? (isTest ? 'off' : 'block');
  const acceptanceRequiredForPriorities =
    acceptance?.requiredForPriorities ?? (isTest ? [] : ['critical', 'high', 'medium', 'low']);
  // Shared with `cleo release plan` (T12359) so both agree on what "verified" means.
  const {
    enabled: verificationEnabled,
    requiredGatesByKind,
    lifecycleMode,
  } = await loadVerificationGatePolicy(cwd);
  const verificationMaxRounds = verificationCfg?.maxRounds ?? 5;

  return {
    acceptanceMode,
    acceptanceRequiredForPriorities,
    verificationEnabled,
    verificationPolicy: { requiredGatesByKind },
    verificationMaxRounds,
    lifecycleMode,
  };
}

/**
 * Check whether an epic has sufficient evidence to complete.
 *
 * An epic satisfies the evidence requirement if ANY of the following is true:
 * 1. It has at least one direct evidence atom on any verification gate.
 * 2. All of its children (excluding cancelled) have `status='done'` AND
 *    `verification.passed=true`.
 *
 * Returns `true` when the epic may proceed; `false` when it must be rejected.
 *
 * @param task - The epic task to check.
 * @param acc - Data accessor used to load children.
 * @returns `true` when evidence is sufficient; `false` otherwise.
 * @task T1404
 */
export async function verifyEpicHasEvidence(task: Task, acc: DataAccessor): Promise<boolean> {
  // Condition 1: direct evidence atoms on any gate
  if (task.verification?.evidence) {
    const gates = task.verification.evidence;
    const hasAtoms = Object.values(gates).some(
      (gateEvidence) => gateEvidence != null && gateEvidence.atoms.length > 0,
    );
    if (hasAtoms) return true;
  }

  // Condition 2: all non-cancelled children are done+verified
  const children = await acc.getChildren(task.id);
  const nonCancelled = children.filter((c) => c.status !== 'cancelled');
  if (
    nonCancelled.length > 0 &&
    nonCancelled.every((c) => c.status === 'done' && c.verification?.passed === true)
  ) {
    return true;
  }

  return false;
}

/**
 * Enforce the AC-coverage gate (T10509). Throws when:
 *   - Any AC has zero `evidence_ac_bindings` rows AND no override clears it.
 *   - `--waive-ac` was supplied without a non-empty `--waive-reason`.
 *
 * Override precedence (highest first):
 *   1. `CLEO_OWNER_OVERRIDE=1` + reason — full bypass; logged to
 *      `force-bypass.jsonl`; coverage check still runs so the audit row
 *      captures the offenders for post-mortem.
 *   2. `--waive-ac` + `--waive-reason` — per-AC waiver; logged to
 *      `ac-waiver.jsonl`; the residual unsatisfied set MUST be empty.
 *
 * The gate is a NO-OP for tasks with zero ACs.
 *
 * @internal
 * @task T10509
 */

/** Parent rollups must satisfy their own criteria without inheriting child waivers. */
async function canAutoCompleteParent(
  parent: Task,
  accessor: DataAccessor,
  tx: TransactionAccessor,
  validateTyped: (task: Task, tx: TransactionAccessor) => Promise<void>,
): Promise<boolean> {
  if (parent.noAutoComplete) return false;
  try {
    await validateTyped(parent, tx);
  } catch (error) {
    if (!(error instanceof CleoError) || error.code !== ExitCode.AC_COVERAGE_INCOMPLETE)
      throw error;
    getLogger('engine:complete').warn(
      { parentId: parent.id, reason: error.message },
      'Parent typed requirements remain unmet; auto-completion skipped',
    );
    return false;
  }
  return (
    await computeAcCoverage(
      parent.id,
      completionCoverageAccessor(parent, tx, (id) => accessor.loadSingleTask(id)),
    )
  ).ok;
}

async function enforceAcCoverageGate(
  options: CompleteTaskOptions,
  projectRoot: string,
  accessor: AcCoverageAccessor,
  closureWaiver?: ClosureWaiver,
): Promise<void> {
  // 1. Validate `--waive-ac` arrives with a reason. Operators that pass
  //    `--waive-ac` alone get a hard rejection — the reason is the
  //    forensic anchor that justifies skipping the gate.
  const waiveCsv = options.waiveAc?.trim();
  if (waiveCsv !== undefined && waiveCsv.length > 0) {
    const reason = options.waiveReason?.trim() ?? '';
    if (reason.length === 0) {
      throw new CleoError(
        ExitCode.AC_COVERAGE_INCOMPLETE,
        '--waive-ac requires --waive-reason "<text>" — the reason is the audit anchor.',
        {
          fix: 'Re-run with --waive-reason "<justification>" (the reason is captured in .cleo/audit/ac-waiver.jsonl).',
          details: {
            field: 'waiveReason',
            codeName: 'E_AC_COVERAGE_INCOMPLETE',
            missingFlag: 'waiveReason',
          },
        },
      );
    }
  }

  // 2. Compute base coverage. Short-circuit on zero-AC tasks.
  const coverage = await computeAcCoverage(options.taskId, accessor, {
    coverCancelledChildren: Boolean(options.cancelledChildWaiverReason?.trim()),
  });
  if (coverage.ok) return;

  // 3. Owner-override path (highest precedence) — log the bypass with
  //    the FULL unsatisfied list so the audit row captures what was
  //    skipped. The bypass is recorded BEFORE returning so a process
  //    crash between audit + completion still leaves a forensic trail.
  // T13790: the override counts only for the owner; a refusal is audited.
  const { resolveOwnerOverride } = await import('../security/owner-override-authority.js');
  const owner =
    readOwnerOverride() !== null
      ? await resolveOwnerOverride(projectRoot, {
          surface: 'cleo complete (AC coverage)',
          taskId: options.taskId,
        })
      : null;
  const ownerReason = owner?.requested && owner.allowed ? readOwnerOverride() : null;
  if (ownerReason !== null) {
    await appendAcCoverageForceBypass(
      {
        kind: 'ac-coverage',
        timestamp: new Date().toISOString(),
        taskId: options.taskId,
        reason: ownerReason,
        actor: resolveAuditActor(),
        unsatisfied: coverage.unsatisfied,
      },
      projectRoot,
    );
    return;
  }

  // 3b. T14812: an approved ac-mapping-needed closure waiver stands in for the
  //     per-criterion evidence on this task only. It is audited next to the
  //     --waive-ac rows, and the task is marked closed-by-waiver.
  if (closureWaiver) {
    await appendAcWaiverAudit(
      {
        timestamp: new Date().toISOString(),
        taskId: options.taskId,
        waivedAcs: coverage.unsatisfied.map((u) => u.acId),
        waivedAliases: coverage.unsatisfied.map((u) => u.alias),
        reason: closureWaiver.reason,
        actor: resolveAuditActor(),
        unresolvedTokens: [],
        approvedBy: closureWaiver.approvedBy,
        closureWaiverId: closureWaiver.id,
      },
      projectRoot,
    );
    return;
  }

  // 4. Waiver path — resolve the tokens against the task's AC rows,
  //    subtract the waived set from the unsatisfied list, AND require
  //    the residual to be empty. Partial waivers that leave any AC
  //    unaddressed are rejected — operators must either waive all
  //    offenders or provide programmatic evidence for the rest.
  let residual: UnsatisfiedAc[] = coverage.unsatisfied;
  let unresolvedTokens: string[] = [];
  if (waiveCsv !== undefined && waiveCsv.length > 0) {
    const acRows = await accessor.getAcRows(options.taskId);
    const resolved = resolveWaivers(waiveCsv, acRows);
    unresolvedTokens = resolved.unresolved;
    residual = applyWaivers(coverage.unsatisfied, new Set(resolved.acIds));

    // Write the audit row BEFORE deciding to fail or pass — even
    // partial waivers that get rejected MUST be recorded so a worker
    // cannot mask exploration of the gate.
    await appendAcWaiverAudit(
      {
        timestamp: new Date().toISOString(),
        taskId: options.taskId,
        waivedAcs: resolved.acIds,
        waivedAliases: resolved.aliases,
        reason: (options.waiveReason ?? '').trim(),
        actor: resolveAuditActor(),
        unresolvedTokens,
        ...(options.waiveApprovedBy?.trim() ? { approvedBy: options.waiveApprovedBy.trim() } : {}),
      },
      projectRoot,
    );

    if (residual.length === 0 && unresolvedTokens.length === 0) return;
  }

  // 5. Gate fails — surface the structured error with the residual ACs
  //    AND any unresolved waiver tokens so the operator sees both
  //    classes of problem in one shot.
  const offenderList = residual.map((u) => `${u.alias} (${u.acId})`).join(', ');
  const unresolvedHint =
    unresolvedTokens.length > 0 ? ` Unresolved waive tokens: ${unresolvedTokens.join(', ')}.` : '';
  throw new CleoError(
    ExitCode.AC_COVERAGE_INCOMPLETE,
    `Task ${options.taskId} cannot complete — ${residual.length} acceptance criterion/criteria have no evidence bindings: ${offenderList}.${unresolvedHint}`,
    {
      fix:
        'Either (1) record evidence via `cleo verify <taskId> --gate … --evidence …` so a binding row is written, ' +
        '(2) pass `--waive-ac "<csv>" --waive-reason "<text>"` to record an audited waiver, or ' +
        '(3) set CLEO_OWNER_OVERRIDE=1 + CLEO_OWNER_OVERRIDE_REASON=<text> for a full bypass.',
      details: {
        field: 'acceptance',
        codeName: 'E_AC_COVERAGE_INCOMPLETE',
        unsatisfied: residual,
        unresolvedTokens,
      },
    },
  );
}

/**
 * Execute the task-completion critical section under the tasks DB write lock.
 *
 * The concrete SQLite accessor backs `transaction()` with `BEGIN IMMEDIATE` at
 * the outermost boundary, so the AC completion gate and status/autoclose writes
 * run in one atomic write transaction instead of validating on a stale read
 * snapshot and flipping `status='done'` later.
 *
 * @task T10595
 */
export async function withTaskWriteTransaction<T>(
  accessor: DataAccessor,
  fn: (tx: TransactionAccessor) => Promise<T>,
): Promise<T> {
  return accessor.transaction(fn);
}

/**
 * Complete a task by ID.
 * Handles dependency checking and optional auto-completion of epics.
 * @param options - Explicit completion request and separately audited text-criterion waivers.
 * @param cwd - Owning project root; captured before asynchronous work.
 * @param accessor - Optional caller-owned canonical task accessor.
 * @returns Completed task and any parents whose own criteria also permit completion.
 * @remarks Required typed gates need current bound results and the matching canonical
 * receipt under the write transaction. Generic coverage and waivers cannot replace them.
 * Advisory typed gates retain their nonblocking meaning. Declared file snapshots cannot
 * make external filesystem mutations atomic with SQLite.
 * @example
 * ```ts
 * const completed = await completeTask({ taskId: 'T123' }, projectRoot);
 * ```
 * @task T4461
 * @sync-side-effect task.claim.stale-epoch an expected claim generation is checked under the completion write lock
 */
export async function completeTask(
  options: CompleteTaskOptions,
  cwd?: string,
  accessor?: DataAccessor,
): Promise<CompleteTaskResult> {
  if (options.notes) (await import('./handoff-guard.js')).refuseHandoffText(options.notes);
  const capturedExecution = worktreeScope.getStore()?.execution;
  const completionRoot = resolve(resolveOrCwd(cwd));
  const acc = accessor ?? (await getTaskAccessor(completionRoot));
  const loaded = await acc.loadSingleTask(options.taskId);
  if (!loaded) {
    throw new CleoError(ExitCode.NOT_FOUND, `Task not found: ${options.taskId}`, {
      fix: `Use 'cleo find "${options.taskId}"' to search`,
    });
  }
  // T12960: reassigned once, when merged CI is recorded for testsPassed/qaPassed
  // below, so the completion write is built from the task as it now stands.
  let task: Task = loaded;
  let initialTask = structuredClone(task);

  // ---- T12102 (gh#1196): idempotent complete ----
  // Re-running `cleo complete` on an already-done task is a no-op SUCCESS,
  // not E_CLEO_TASK_COMPLETED. The reported failure mode was a complete that
  // committed `status='done'` server-side and then kept running until the
  // agent's tool timeout killed the client — the agent saw a failure for an
  // operation that actually succeeded. Making the retry exit 0 with a clear
  // note turns the recovery path into simply "run it again".
  //
  // This check runs BEFORE requireActiveSession: the no-op mutates nothing,
  // so the mutation guard does not apply, and recovery must work even from a
  // fresh shell. The `cleo verify` E_ALREADY_DONE guard (ADR-051 §11.1
  // evidence immutability) is a different path and is NOT loosened.
  if (task.status === 'done') {
    if (options.expectedEpoch !== undefined) {
      // @sync-side-effect task.claim.stale-epoch the no-op write proves the expected generation under the write lock
      await acc.updateTaskFields(
        options.taskId,
        {},
        {
          claim: {
            sessionId: await resolveBoundSessionId(completionRoot),
            mode: 'release',
            now: new Date().toISOString(),
            expectedEpoch: options.expectedEpoch,
          },
          keepVersion: true,
        },
      );
    }
    return {
      task,
      alreadyCompleted: true,
      // T14201: a bounded summary; `cleo doctor knowledge` has the full report.
      knowledgeCoverage: compactKnowledgeCoverage(await assessKnowledgeCoverage(resolveOrCwd(cwd))),
    };
  }

  // gh#1194 / T12106 — name the exact recovery so an agent that recorded
  // gates via `cleo verify` without an active session does not misread this
  // as an evidence problem: gates are preserved; start a session, re-run
  // complete. Verify stays session-free by design (T9505) for crash recovery.
  await requireActiveSession(
    'tasks.complete',
    cwd,
    'Verification gates already recorded via cleo verify are preserved — do NOT re-verify them. Recovery: start a session, then re-run this cleo complete command.',
  );

  const enforcement = await loadCompletionEnforcement(cwd);

  // ---- Dependency gate (T11954 / DHQ-071) ----
  // A task whose OWN work is done can still be blocked here by `depends` edges
  // that point at tasks which are not yet terminal. Two refinements over the
  // legacy gate so this stops stalling autonomous agents:
  //
  //  1. Terminal-status check uses the canonical `TERMINAL_TASK_STATUSES` SSoT
  //     (done/cancelled/archived) instead of a hand-rolled inline set, so it
  //     can never drift. A dep ID that no longer exists is dropped by
  //     `loadTasks` (rows are returned only when present) — a stale reference
  //     to a deleted task therefore never blocks.
  //  2. When a genuine non-terminal dep DOES block, the error now surfaces each
  //     blocker WITH its current status and offers a one-shot, audited
  //     `--waive-depends "<reason>"` override (mirrors the cancelled-child and
  //     premature-close waivers). The waiver is recorded to
  //     `.cleo/audit/depends-waiver.jsonl`.
  if (task.depends?.length) {
    const deps = await acc.loadTasks(task.depends);
    const unresolvedDeps = deps
      .filter((d) => !TERMINAL_TASK_STATUSES.has(d.status))
      .map((d) => ({ id: d.id, status: d.status }));
    if (unresolvedDeps.length > 0) {
      const waiverReason = options.waiveDependsReason?.trim();
      if (!waiverReason) {
        const offenders = unresolvedDeps.map((d) => `${d.id} (${d.status})`).join(', ');
        throw new CleoError(
          ExitCode.DEPENDENCY_ERROR,
          `Task ${options.taskId} has unresolved dependencies: ${offenders}`,
          {
            fix:
              `Complete the dependencies first ` +
              `(${unresolvedDeps.map((d) => `cleo complete ${d.id}`).join(', ')}), ` +
              `OR — if the edge is stale/over-specified and this task's own work is done — ` +
              `drop it with 'cleo update ${options.taskId} --remove-depends <id>', ` +
              `OR record an audited one-shot override: ` +
              `'cleo complete ${options.taskId} --waive-depends "<reason>"' ` +
              `(audited to .cleo/audit/depends-waiver.jsonl).`,
            details: {
              field: 'depends',
              unresolvedDeps,
            },
          },
        );
      }

      // Override supplied — audit the decision before proceeding.
      try {
        const { appendDependsWaiverAudit } = await import('./depends-waiver-audit.js');
        await appendDependsWaiverAudit(
          {
            taskId: options.taskId,
            unresolvedDeps,
            waiverReason,
            timestamp: new Date().toISOString(),
            agent: resolveAuditActor(),
          },
          cwd,
        );
      } catch (err) {
        // Audit write failure must not block the completion — warn only.
        console.warn(
          '[complete] failed to write depends-waiver audit:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  const acceptanceEnforcement = await createAcceptanceEnforcement(cwd);
  const completionValidation = acceptanceEnforcement.validateCompletion(task);
  if (!completionValidation.valid) {
    throw new CleoError(
      completionValidation.exitCode ?? ExitCode.VALIDATION_ERROR,
      completionValidation.error!,
      { fix: completionValidation.fix },
    );
  }

  // T14163: a manifest-only change's post-merge stand-in, recorded on completion.
  let testsPassedStandIn: { mergeCommit: string; importers: string[] } | undefined;
  // T15353: local-ancestry mode when completing in a remote-less git repo.
  let localAncestry: LocalAncestryMode | undefined;
  let derived: TaskChangeSet | undefined;
  if (enforcement.verificationEnabled && task.type !== 'epic') {
    if (!task.verification) {
      throw new CleoError(
        ExitCode.VERIFICATION_INIT_FAILED,
        `Task ${options.taskId} is missing verification metadata`,
        {
          fix: `Initialize verification for ${options.taskId} before completion`,
        },
      );
    }

    if (task.verification.round > enforcement.verificationMaxRounds) {
      throw new CleoError(
        ExitCode.MAX_ROUNDS_EXCEEDED,
        `Task ${options.taskId} exceeded verification max rounds (${enforcement.verificationMaxRounds})`,
        {
          fix: `Review failure log and resolve blockers before retrying completion`,
        },
      );
    }

    // T12960: once the change has merged, its required CI proves testsPassed
    // and qaPassed. Missing gates, a scoped testsPassed after merge (T12656)
    // and a test-run whose tree moved (T12965) are satisfied from ci:<pr> here,
    // never by sending the agent to run the whole suite locally. Gates recorded
    // here persist if a later check below refuses (see complete-ci.ts).
    let verification: TaskVerification = task.verification;
    // T14001: a research task needs its doc or decision, not a test run.
    const evidenceKind = await taskEvidenceKindReport(task, completionRoot);
    const requiredGates = requiredGatesFor(enforcement.verificationPolicy, evidenceKind.kind);
    const { satisfyGatesFromMergedCi } = await import('./complete-ci.js');
    // T13637: with `cleo done --pr <n>`, derive the change set through that PR
    // as the plan did, so plan and completion judge the same carrier.
    // T14812: a pr-unverified closure waiver stands in for the PR evidence the task cannot
    // have; merged CI is still read, and red or unfinished CI still refuses below.
    const recordedPrWaiver = closureWaiversOf(task).find((w) => w.gate === 'pr-unverified');
    // T14831: a waiver recorded for one PR covers only that PR, so a waiver on
    // PR 41 cannot close the task through --pr 42.
    const prWaiver =
      recordedPrWaiver &&
      (options.prNumber === undefined ||
        recordedPrWaiver.prNumber === undefined ||
        recordedPrWaiver.prNumber === options.prNumber)
        ? recordedPrWaiver
        : undefined;
    // T14820: the waiver's PR carries the closure when none is named.
    const closingPr = options.prNumber ?? (prWaiver ? waivedPrOf(task) : undefined);
    derived =
      closingPr === undefined
        ? undefined
        : await (await import('./change-set.js')).deriveTaskChangeSet({
            task,
            storeRoot: completionRoot,
            prNumber: closingPr,
          });
    let mergedCi: MergedCiOutcome = await satisfyGatesFromMergedCi(
      task,
      completionRoot,
      requiredGates,
      derived ? { merge: { derived } } : {},
    );
    if (mergedCi.kind === 'skipped') {
      testsPassedStandIn = mergedCi.testsPassedStandIn;
      localAncestry = mergedCi.localAncestry;
    }
    // T14831: a pr-unverified waiver stands in for a PR whose required checks were never
    // found (it merged before CI existed). 'cleo done --pr' judges that PR and refused,
    // while 'cleo complete' succeeded. The decision uses the structured flag from the
    // pr/ci validators, never the reason text: every required-check evaluation behind the
    // refusal (the PR head's and the merge commit's) must be 'missing'. Checks that ran
    // and failed, and checks still pending, on either side still refuse.
    if (prWaiver && mergedCi.kind === 'ci-red' && mergedCi.requiredChecksMissing === true) {
      mergedCi = { kind: 'skipped', testsPassedReason: null, qaPassedReason: null };
    }
    if (mergedCi.kind === 'wait-for-ci' || mergedCi.kind === 'ci-red') {
      // @sync-invariant none:local-only completion-time evidence gate on the local verification record; nothing is written
      throw new CleoError(
        enforcement.lifecycleMode === 'strict'
          ? ExitCode.LIFECYCLE_GATE_FAILED
          : ExitCode.GATE_DEPENDENCY,
        // T14042: the next step leads, so a truncated refusal still says what to do.
        mergedCi.kind === 'wait-for-ci'
          ? `Task ${options.taskId} waits for merged CI: testsPassed/qaPassed come from the PR's required CI, which has not finished on the merge commit; re-run 'cleo complete ${options.taskId}' when it has (${mergedCi.reason})`
          : `Task ${options.taskId} failed verification gates: testsPassed/qaPassed (${mergedCi.reason})`,
        {
          fix:
            mergedCi.kind === 'wait-for-ci'
              ? `Wait for the PR's required CI to finish on the merge commit, then re-run 'cleo complete ${options.taskId}'. Do not run the test suite locally — merged CI is the evidence.`
              : `Merged CI concluded without proving the gates: fix CI (re-run or fix the red/skipped required check), or, on the default branch after the merge, run the change's tests and record them: cleo verify ${options.taskId} --gate testsPassed --evidence "test-run:<vitest json>" (it must cover every file of the change, T13623), plus --gate qaPassed --evidence "qa-run:<typecheck receipt>;qa-run:<lint receipt>".`,
        },
      );
    }
    if (mergedCi.kind === 'recorded') {
      const reloaded = await acc.loadSingleTask(options.taskId);
      if (!reloaded?.verification) {
        // @sync-invariant none:local-only re-read of the row this completion just verified; a vanished row is a local race
        throw new CleoError(ExitCode.NOT_FOUND, `Task not found: ${options.taskId}`, {
          fix: 'cleo find "<title words>" --include-archive',
        });
      }
      task = reloaded;
      verification = reloaded.verification;
      initialTask = structuredClone(task);
    }

    const missingRequiredGates = findMissingRequiredGates(verification.gates, requiredGates);

    // T14812: a waiver covers a gate that has no evidence (the PR cannot supply it). A gate
    // recorded as failed, or a verification that failed with every gate set (a typed gate),
    // is not missing evidence, so it still refuses.
    // A gate reads false until evidence is recorded; it is failed only when a verify set it to
    // false (the failure log says so) or a typed gate result failed.
    const failedRequiredGates = requiredGates.filter(
      (g) =>
        verification.gates?.[g] === false &&
        (verification.failureLog ?? []).some((f) =>
          f.reason.startsWith('Gate ' + g + ' set to false'),
        ),
    );
    const typedGateFailed = (verification.gateResults ?? []).some((r) => r.result === 'fail');
    const refusedByGates = prWaiver
      ? failedRequiredGates.length > 0 ||
        typedGateFailed ||
        (missingRequiredGates.length === 0 && verification.passed !== true)
      : missingRequiredGates.length > 0 || verification.passed !== true;
    if (refusedByGates) {
      const exitCode =
        enforcement.lifecycleMode === 'strict'
          ? ExitCode.LIFECYCLE_GATE_FAILED
          : ExitCode.GATE_DEPENDENCY;

      throw new CleoError(
        exitCode,
        `Task ${options.taskId} failed verification gates: ${(prWaiver ? failedRequiredGates : missingRequiredGates).join(', ') || 'verification.passed=false'}` +
          (prWaiver ? ' (a waiver covers missing evidence, not a failed gate)' : '') +
          (mergedCi.kind === 'skipped' && mergedCi.ciUnavailable
            ? ` (merged CI could not stand in: ${mergedCi.ciUnavailable})`
            : '') +
          (evidenceKind.reason ? ` (owes the code gates: ${evidenceKind.reason})` : ''),
        {
          // T14001: a task verified under an older gate policy (e.g. before
          // research tasks stopped owing tests) keeps its stored passed=false
          // until one verify recomputes it against the current policy.
          fix:
            missingRequiredGates.length === 0
              ? `Every required gate (${requiredGates.join(', ')}) is set, but passed was computed under an older policy or a typed gate has no pass: re-record one gate (cleo verify ${options.taskId} --gate implemented --evidence "<atoms>") or run cleo verify ${options.taskId} --run to recompute it.`
              : `Set required verification gates before completion: ${requiredGates.join(', ')}`,
        },
      );
    }

    // T12656 (D11150): a scoped testsPassed counts before merge only;
    // T12965: a tree-bound test-run counts only while its tree stands. Merged
    // CI already replaced either above when it could.
    if (!prWaiver && mergedCi.kind === 'skipped' && mergedCi.testsPassedReason) {
      // @sync-invariant none:local-only completion-time evidence gate on the local verification record; nothing is written
      throw new CleoError(
        enforcement.lifecycleMode === 'strict'
          ? ExitCode.LIFECYCLE_GATE_FAILED
          : ExitCode.GATE_DEPENDENCY,
        `Task ${options.taskId} failed verification gates: testsPassed (${mergedCi.testsPassedReason}${mergedCi.ciUnavailable ? ` Merged CI could not stand in: ${mergedCi.ciUnavailable}` : ''})`,
        {
          fix: `cleo done ${options.taskId} --plan  # plans ci:<pr> or tool:test for testsPassed`,
        },
      );
    }
    // T13427: a qa-run receipt counts only while its tree stands; merged CI
    // already replaced it above when it could.
    if (!prWaiver && mergedCi.kind === 'skipped' && mergedCi.qaPassedReason) {
      // @sync-invariant none:local-only completion-time evidence gate on the local verification record; nothing is written
      throw new CleoError(
        enforcement.lifecycleMode === 'strict'
          ? ExitCode.LIFECYCLE_GATE_FAILED
          : ExitCode.GATE_DEPENDENCY,
        `Task ${options.taskId} failed verification gates: qaPassed (${mergedCi.qaPassedReason}${mergedCi.ciUnavailable ? ` Merged CI could not stand in: ${mergedCi.ciUnavailable}` : ''})`,
        {
          fix: `cleo done ${options.taskId} --plan  # plans a fresh qa-run, tool:lint;tool:typecheck, or ci:<pr> for qaPassed`,
        },
      );
    }
  }

  // ---- T1404 / P1-4: Epic closure requires direct evidence or verified children ----
  // Epics with no evidence atoms and no verified children cannot silently complete.
  // This gate fires only under strict lifecycle mode with verification enabled,
  // matching the same conditions as the non-epic verification block above.
  if (
    enforcement.verificationEnabled &&
    enforcement.lifecycleMode === 'strict' &&
    task.type === 'epic'
  ) {
    const evidenceSatisfied = await verifyEpicHasEvidence(task, acc);
    if (!evidenceSatisfied) {
      throw new CleoError(
        ExitCode.LIFECYCLE_GATE_FAILED,
        `Epic ${options.taskId} cannot complete without direct evidence atoms or verified children`,
        {
          fix:
            `Either add direct evidence via 'cleo verify ${options.taskId} --gate implemented --evidence "..."' ` +
            `or ensure all children have status=done with verification.passed=true.`,
        },
      );
    }
  }

  // ---- IVTR Breaking-Change Gate (EP3-T8): Check nexusImpact risk ----
  const projectRoot = cwd ?? getProjectRoot();
  const gateResult = await validateNexusImpactGate(task, projectRoot);

  if (!gateResult.passed && !options.acknowledgeRisk) {
    // Gate failed and worker did not provide acknowledgment
    throw new CleoError(
      gateResult.exitCode ?? ExitCode.NEXUS_IMPACT_CRITICAL,
      gateResult.error ?? 'CRITICAL impact risk detected',
      {
        fix: 'Either fix the CRITICAL symbols or pass --acknowledge-risk "<reason>" to bypass the gate',
        details: {
          field: 'criticalSymbols',
          criticalSymbols: gateResult.criticalSymbols?.map((s) => ({
            symbol: s.symbolName ?? s.symbolId,
            risk: s.mergedRiskScore,
            narrative: s.narrative,
          })),
        },
      },
    );
  }

  // If gate passed or worker acknowledged risk, optionally audit the acknowledgment
  if (
    options.acknowledgeRisk &&
    gateResult.criticalSymbols &&
    gateResult.criticalSymbols.length > 0
  ) {
    // Write acknowledgment to audit file
    try {
      const { appendNexusRiskAck } = await import('./nexus-risk-audit.js');
      await appendNexusRiskAck({
        taskId: options.taskId,
        symbols: gateResult.criticalSymbols.map((s) => ({
          symbolId: s.symbolId,
          symbolName: s.symbolName ?? undefined,
          risk: s.mergedRiskScore,
        })),
        reason: options.acknowledgeRisk,
        timestamp: new Date().toISOString(),
        agent: resolveAuditActor(),
      });
    } catch (err) {
      console.warn(
        '[complete] failed to audit nexus risk acknowledgment:',
        err instanceof Error ? err.message : String(err),
      );
      // Do not fail the completion on audit write failure; just warn
    }
  }

  // ---- T1632: Premature-close guard (E_EPIC_HAS_PENDING_CHILDREN) ----
  // T12883 R1: every parent, not only epics — a task with live subtasks or a
  // saga with live members must not close over them either.
  // Prevent the T1467+T1603 bug class: reject direct `cleo complete <epicId>`
  // when any child is still pending or active.  --override-reason bypasses the
  // guard but ALWAYS appends an audit entry to .cleo/audit/premature-close.jsonl
  // so the decision is traceable.  This supersedes the legacy `noAutoComplete`
  // path which silently skipped the check — that field only suppresses
  // the *auto*-complete rollup (triggered by sibling completion), not a direct
  // `complete` call on the epic itself.
  const children = await acc.getChildren(options.taskId);
  // T14266: one settled-child predicate; an archived child is settled, never pending.
  const pendingChildren = children.filter((c) => !isSettledChild(c.status));
  if (pendingChildren.length > 0) {
    if (!options.overrideReason) {
      const kind = task.type === 'epic' ? 'Epic' : task.type === 'saga' ? 'Saga' : 'Task';
      throw new CleoError(
        ExitCode.EPIC_HAS_PENDING_CHILDREN,
        `${kind} ${options.taskId} has ${pendingChildren.length} pending/active children: ${pendingChildren.map((c) => c.id).join(', ')}`,
        {
          fix:
            `Complete all children first, or pass --override-reason "<reason>" to bypass ` +
            `(audited to .cleo/audit/premature-close.jsonl).`,
        },
      );
    }

    // Override supplied — audit the decision before proceeding.
    try {
      const { appendPrematureCloseAudit } = await import('./premature-close-audit.js');
      await appendPrematureCloseAudit(
        {
          epicId: options.taskId,
          pendingChildIds: pendingChildren.map((c) => c.id),
          overrideReason: options.overrideReason,
          timestamp: new Date().toISOString(),
          agent: resolveAuditActor(),
        },
        cwd,
      );
    } catch (err) {
      // Audit write failure must not block the completion — warn only.
      console.warn(
        '[complete] failed to write premature-close audit:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // ---- T10538 / PM-Core V2 design-point 4: cancelled children require a waiver ----
  // A cancelled child is NOT done work — it was abandoned. The legacy premature-
  // close guard above filtered `cancelled` out of `pendingChildren`, which let a
  // parent complete as if the cancelled work had shipped (the "cancelled children
  // silently auto-satisfy parent completion" defect). Per the plan's agent-trust
  // design-point 4, completing a parent that has cancelled children REQUIRES a
  // waiver or replacement evidence for those children. The waiver is an audited
  // `--waive-cancelled-children "<reason>"` bypass (mirrors `--override-reason`).
  //
  // This gate applies to any parent with children (not just epics), because the
  // child_task AC projection is written for every parent → child edge.
  // T14266: the one waiver guard `cleo done` shares (it completes through here).
  await assertCancelledChildrenWaived(
    options.taskId,
    children,
    options.cancelledChildWaiverReason,
    cwd,
    (id) => acc.loadSingleTask(id),
  );

  const now = new Date().toISOString();
  const before = { ...task };

  // ── T947 Step 2: wrap state mutation + transaction in an AgentSession ──
  //
  // Every CLEO task completion is a "contribution" in llmtxt vocabulary.
  // `wrapWithAgentSession` opens a standalone llmtxt backend, calls
  // session.contribute(fn), then closes and persists the signed
  // ContributionReceipt to `.cleo/audit/receipts.jsonl`. When the
  // llmtxt peer dependencies (`better-sqlite3`, `drizzle-orm/better-sqlite3`)
  // are absent, the wrapper degrades to invoking `fn` unwrapped and
  // returning `receipt: null` — observable behaviour is unchanged.
  //
  // The closure below holds the ORIGINAL state-write logic verbatim.
  // We only promote the `autoCompleted` / `autoCompletedTasks` arrays
  // out of the closure scope so the post-transaction return block can
  // still read them. This preserves ADR-051 evidence-gate semantics
  // and the existing transaction contract (tx.upsertSingleTask +
  // tx.appendLog).
  const autoCompleted: string[] = [];
  const autoCompletedTasks: Task[] = [];

  // T13613: each typed task's revalidation owns a budget that starts when the
  // revalidation does, sized like the verify that produced the result; one
  // revalidation per task per completion. A caller-supplied execution keeps
  // its own deadline. Cleared at the start of each transaction attempt.
  const revalidated = new Set<string>();
  const validateTypedCompletion = async (
    candidate: Task,
    tx: TransactionAccessor,
  ): Promise<void> => {
    if (revalidated.has(candidate.id)) return;
    const criteria = await tx.getAcRows(candidate.id);
    if (
      !(candidate.acceptance ?? []).some((item) => typeof item !== 'string') &&
      !criteria.some((row) => row.kind === 'evidence_bound')
    )
      return;
    let owned: OperationExecutionContext | undefined;
    let budgetMs = 0;
    try {
      let execution = capturedExecution;
      if (!execution) {
        const info = readProjectInfoAtDirectorySync(completionRoot, join(completionRoot, '.cleo'));
        if (!info.projectId) throw new Error('Typed completion requires stable project identity');
        budgetMs = typedGateAdmissionMs(
          (candidate.acceptance ?? []).filter(
            (item): item is AcceptanceGate => typeof item !== 'string',
          ),
        );
        owned = createOperationExecutionContext(
          {
            projectId: info.projectId,
            projectRoot: completionRoot,
            actor: resolveAuditActor(),
            operation: 'tasks.complete',
            idempotencyKey: `${options.taskId}:${randomUUID()}`,
          },
          { budgetMs },
        );
        execution = owned;
      }
      execution.assertActive();
      await validateTaskGateCompletion(
        candidate,
        criteria,
        { projectRoot: completionRoot, execution },
        acc,
        { allowCachedGates: readAllowCachedGates(completionRoot) },
      );
      execution.assertActive();
      revalidated.add(candidate.id);
    } catch (error) {
      // Cancellation/deadline remains an operation failure, never a parent-rollup skip.
      capturedExecution?.assertActive();
      if (owned?.signal.aborted)
        // @sync-invariant none:input-shape a typed revalidation past its own budget is refused before the completion write; nothing is written
        throw new CleoError(
          ExitCode.GENERAL_ERROR,
          `Typed requirement revalidation for ${candidate.id} did not finish within its ${budgetMs} ms budget (re-hashing the typed gates' inputs)`,
          {
            fix: `Retry \`cleo complete ${candidate.id}\`; if it times out again, the typed gates' inputs are too large to re-hash in that budget: raise the gates' timeoutMs (it sizes the budget) with \`cleo req replace\`.`,
          },
        );
      throw new CleoError(
        ExitCode.AC_COVERAGE_INCOMPLETE,
        `Typed requirements for ${candidate.id} cannot complete: ${error instanceof Error ? error.message : String(error)}`,
        {
          fix:
            error instanceof TypedRevalidationError
              ? error.fix
              : `Run explicit verification for ${candidate.id} against current requirement inputs.`,
        },
      );
    } finally {
      owned?.close();
    }
  };

  // An inherited CLEO_SESSION_ID may name another caller's session (T15876).
  const auditSession = await resolveBoundSessionId(resolveOrCwd(cwd), undefined, {
    readOnly: true,
    skipRestart: true,
  }).catch(() => null);
  const envSession = process.env.CLEO_SESSION_ID ? auditSession : null;
  const { receipt } = await wrapWithAgentSession(
    {
      sessionId: envSession ?? undefined,
      agentId: resolveAuditActor(),
      projectRoot: resolveOrCwd(cwd),
      label: `complete:${options.taskId}`,
    },
    async () =>
      // @sync-side-effect task.claim.stale-epoch the expected generation is revalidated inside this transaction
      withTaskWriteTransaction(acc, async (tx) => {
        // A SQLITE_BUSY retry re-runs this callback in a new transaction: its
        // revalidations and parent rollup must run again, never reuse a
        // rolled-back attempt's.
        revalidated.clear();
        // T13614: so is the rollup a rolled-back attempt computed, and the
        // task it mutated (status, stage, appended notes).
        autoCompleted.length = 0;
        autoCompletedTasks.length = 0;
        task = structuredClone(initialTask);
        // ---- T10509/T10595: AC-coverage gate (load-bearing IVTR closure) ----
        //
        // The coverage rows are read after BEGIN IMMEDIATE has acquired the
        // tasks DB write lock and before any status writes occur, so the gate
        // decision and status='done'/autoclose updates commit or roll back as
        // one atomic unit.
        //
        // Gate status does not establish which criteria were proved. Require
        // explicit bindings; retain historical auto-coverage rows as history.
        const current = await acc.loadSingleTask(options.taskId);
        // T12503 — optimistic concurrency. This read holds the write lock, and
        // the row written below was built from the read before it. Refuse the
        // write unless BOTH the caller's expected version (--if-match) and the
        // version of that earlier read still equal the stored one: a matching
        // --if-match alone would let a row built from an older read clobber
        // the edit the caller saw.
        if (!current) {
          throw new CleoError(ExitCode.NOT_FOUND, `Task not found: ${options.taskId}`, {
            fix: `Use 'cleo find "${options.taskId}"' to search`,
          });
        }
        assertTaskVersion(options.taskId, current, options.expectedUpdatedAt, initialTask);
        assertTaskVersion(options.taskId, current, taskVersion(initialTask), initialTask);
        if (options.expectedEpoch !== undefined) {
          // @sync-side-effect task.claim.stale-epoch the no-op write proves the expected generation under the write lock
          await tx.updateTaskFields(
            options.taskId,
            {},
            {
              claim: {
                sessionId: await resolveBoundSessionId(completionRoot),
                mode: 'release',
                now: new Date().toISOString(),
                expectedEpoch: options.expectedEpoch,
              },
              keepVersion: true,
            },
          );
        }
        if (options.fencedEpoch !== undefined) {
          const guard = await fencedClaimGuard(current, options.fencedEpoch, completionRoot);
          // @sync-side-effect task.claim.stale-epoch the no-op write proves that nobody took the task since the fence
          await tx.updateTaskFields(options.taskId, {}, guard);
        }
        const currentCriteria = await tx.getAcRows(options.taskId);
        if (
          (initialTask.acceptance ?? []).some((item) => typeof item !== 'string') ||
          (current?.acceptance ?? []).some((item) => typeof item !== 'string') ||
          currentCriteria.some((row) => row.kind === 'evidence_bound')
        ) {
          if (!current || !isDeepStrictEqual(current, initialTask))
            throw new CleoError(
              ExitCode.CONCURRENT_MODIFICATION,
              'Typed completion task changed before acquiring the write transaction',
              { fix: `cleo complete ${options.taskId}` },
            );
          await validateTypedCompletion(current, tx);
        }
        await enforceAcCoverageGate(
          options,
          completionRoot,
          completionCoverageAccessor(task, tx, (id) => acc.loadSingleTask(id), currentCriteria),
          closureWaiversOf(task).find((w) => w.gate === 'ac-mapping-needed'),
        );
        if (enforcement.lifecycleMode === 'strict' && current.type !== 'epic') {
          const { localReviewBlocker } = await import('./review-verdict.js');
          const review = await localReviewBlocker(
            completionRoot,
            acc,
            current,
            currentCriteria,
            derived,
          );
          if (review) {
            // @sync-invariant task.done.evidence independent verdicts must still cover the evidence under the write lock
            throw new CleoError(ExitCode.LIFECYCLE_GATE_FAILED, review.message, {
              fix: review.next.why,
            });
          }
        }

        // Auto-advance pipelineStage: IVTR execution stages → release (T719)
        // When a task is completed, advance from implementation/validation/testing to release.
        // This mirrors the lifecycle model: completing work exits the IVTR phase.
        const completionStage = task.pipelineStage;
        if (
          completionStage &&
          isValidPipelineStage(completionStage) &&
          EXECUTION_STAGES_FOR_RELEASE.has(completionStage)
        ) {
          task.pipelineStage = 'release';
        }

        // T871: Always sync pipelineStage to a terminal value on completion.
        // `contribution` is the natural terminal stage (RCASD-IVTR+C). This keeps
        // `status=done` and `pipelineStage=contribution` aligned so downstream
        // consumers (Studio Pipeline Kanban, dashboards) can rely on either signal
        // without drift. The write is below so it always wins over the
        // `implementation/validation/testing → release` nudge above — completed
        // tasks should never linger in a pre-terminal stage.
        if (!isTerminalPipelineStage(task.pipelineStage)) {
          task.pipelineStage = 'contribution';
        }

        // Update task
        task.status = 'done';
        task.completedAt = now;
        task.updatedAt = nextTaskVersion(current, now);
        // T14163 / T15353: record why a scoped run stood in (manifest-scoped
        // importers or local-ancestry mode in a no-remote repo), so the reason
        // outlives this command on the persisted task record.
        const testsEvidence = task.verification?.evidence?.testsPassed;
        if (testsPassedStandIn && testsEvidence) {
          testsEvidence.standIn = {
            kind: 'manifest-scoped',
            mergeCommit: testsPassedStandIn.mergeCommit,
            importers: testsPassedStandIn.importers,
            recordedAt: now,
          };
        } else if (localAncestry && testsEvidence && !testsEvidence.standIn) {
          testsEvidence.standIn = {
            kind: 'local-ancestry',
            defaultBranch: localAncestry.defaultBranch,
            reason: localAncestry.reason,
            ...(localAncestry.mergeCommitSha ? { mergeCommit: localAncestry.mergeCommitSha } : {}),
            recordedAt: now,
          };
        }

        if (options.notes) {
          const timestampedNote = `${new Date()
            .toISOString()
            .replace('T', ' ')
            .replace(/\.\d+Z$/, ' UTC')}: ${options.notes}`;
          if (!task.notes) task.notes = [];
          task.notes.push(timestampedNote);
        }

        if (options.changeset) {
          if (!task.notes) task.notes = [];
          task.notes.push(`Changeset: ${options.changeset}`);
        }

        // T14812: a task closed over a waiver says so on its record.
        const closedWaivers = closureWaiversOf(task);
        if (closedWaivers.length > 0) {
          if (!task.notes) task.notes = [];
          task.notes.push(
            `Closed by waiver (not by evidence): ${closedWaivers.map((w) => `${w.id} ${w.gate}, approved by ${w.approvedBy}`).join('; ')}`,
          );
        }

        // Check if parent epic should auto-complete
        // T1632: auto-complete fires only when ALL siblings are terminal AND
        // the epic's own verification evidence is satisfied (verifyEpicHasEvidence).
        // This closes the gap where an epic with no verification would silently
        // roll up to done just because its last child finished.
        if (task.parentId) {
          const parent = await acc.loadSingleTask(task.parentId);
          if (parent && parent.type === 'epic' && !parent.noAutoComplete) {
            const siblings = await acc.getChildren(parent.id);
            // Guard: only auto-complete if the epic has at least one registered child.
            // An empty siblings list means no children are recorded in the DB, which
            // would vacuously satisfy .every() and incorrectly auto-complete the epic.
            // The current task is not yet 'done' in DB, so match it by ID.
            const allDone =
              siblings.length > 0 &&
              siblings.every((c) => c.id === task.id || isSettledChild(c.status));
            // T10538 / design-point 4: a cancelled sibling is NOT done work, so
            // it must not silently roll the epic up to done. When un-waived
            // cancelled children exist, suppress auto-close and leave the epic
            // open — the operator must run `cleo complete <epic>
            // --waive-cancelled-children "<reason>"` to close it with an audit.
            const hasCancelledSibling = siblings.some(
              (c) => c.id !== task.id && c.status === 'cancelled',
            );
            if (allDone && hasCancelledSibling) {
              getLogger('engine:complete').info(
                { epicId: parent.id, completedChild: task.id },
                '[complete] suppressing epic auto-close: un-waived cancelled children require `cleo complete --waive-cancelled-children`',
              );
            }
            if (allDone && !hasCancelledSibling) {
              // T1632: When enforcement is strict + verification enabled, only
              // auto-close if the epic's evidence gates are satisfied.
              // `verifyEpicHasEvidence` returns true when:
              //   (a) the epic has direct evidence atoms on any gate, OR
              //   (b) all non-cancelled children will be done+verified after this write.
              // For the rollup case the current task is not yet persisted, so we
              // must check condition (b) with the updated siblings view — treat the
              // current task as done+verified for this check.
              // When enforcement is off or advisory, skip the check (preserve existing
              // behaviour where any terminal-sibling rollup closes the epic).
              const needsEvidenceCheck =
                enforcement.verificationEnabled && enforcement.lifecycleMode === 'strict';

              const epicEvidencePassed = needsEvidenceCheck
                ? await verifyEpicHasEvidence(parent, {
                    ...acc,
                    getChildren: async (parentId: string) => {
                      if (parentId !== parent.id) return acc.getChildren(parentId);
                      // Overlay the current task as done+verified so the check sees the
                      // post-write state without a DB round-trip.
                      return siblings.map((c) => {
                        if (c.id !== task.id) return c;
                        return {
                          ...c,
                          status: 'done' as const,
                          verification: c.verification ?? task.verification ?? undefined,
                        };
                      });
                    },
                  } as typeof acc)
                : true;

              if (
                epicEvidencePassed &&
                (await canAutoCompleteParent(parent, acc, tx, validateTypedCompletion))
              ) {
                parent.status = 'done';
                parent.completedAt = now;
                parent.updatedAt = now;
                // T871: Auto-completed epics must also reach a terminal pipelineStage.
                if (!isTerminalPipelineStage(parent.pipelineStage)) {
                  parent.pipelineStage = 'contribution';
                }
                autoCompleted.push(parent.id);
                autoCompletedTasks.push(parent);
              }
            }
          }
        }

        // T9040: Coordination parent auto-rollup.
        //
        // A "coordination parent" is a non-epic task (type='task'|'subtask') that
        // has NO own implementation files — its scope was fully delivered by its
        // children. When the last pending child completes, synthesize rollup
        // verification evidence from the children's gate state and auto-complete
        // the parent so it does not stay `pending` forever.
        //
        // Epics already have their own rollup path above (via verifyEpicHasEvidence).
        // This branch handles the remaining `type!='epic'` case.
        //
        // The rollup fires only when ALL siblings (excluding the current task, which
        // is not yet persisted as 'done') are terminal (done or cancelled).
        if (task.parentId) {
          const coordinationParent = await acc.loadSingleTask(task.parentId);
          if (
            coordinationParent &&
            coordinationParent.type !== 'epic' &&
            coordinationParent.type !== 'saga' &&
            !autoCompleted.includes(coordinationParent.id)
          ) {
            const cpChildren = await acc.getChildren(coordinationParent.id);
            // Guard: require at least one registered child and check isCoordinationParent
            // before examining terminal status so we don't touch tasks with own files.
            if (
              cpChildren.length > 0 &&
              isCoordinationParent(coordinationParent, cpChildren.length)
            ) {
              const allCpDone = cpChildren.every(
                (c) => c.id === task.id || isSettledChild(c.status),
              );
              // T10538 / design-point 4: un-waived cancelled children must not
              // silently roll a coordination parent up to done.
              const cpHasCancelledChild = cpChildren.some(
                (c) => c.id !== task.id && c.status === 'cancelled',
              );
              if (allCpDone && cpHasCancelledChild) {
                getLogger('engine:complete').info(
                  { parentId: coordinationParent.id, completedChild: task.id },
                  '[complete] suppressing coordination-parent auto-close: un-waived cancelled children require `cleo complete --waive-cancelled-children`',
                );
              }
              if (
                allCpDone &&
                !cpHasCancelledChild &&
                (await canAutoCompleteParent(coordinationParent, acc, tx, validateTypedCompletion))
              ) {
                // Synthesize verification evidence from children's gate state.
                // The overlay adds the current task (not yet in DB) as done so
                // buildRollupEvidence sees the post-write view.
                const childrenForRollup: Task[] = cpChildren.map((c) =>
                  c.id === task.id ? { ...c, status: 'done' as const } : c,
                );
                coordinationParent.verification = {
                  ...buildRollupEvidence(coordinationParent.id, childrenForRollup),
                  ...(coordinationParent.verification?.gateResults
                    ? { gateResults: coordinationParent.verification.gateResults }
                    : {}),
                };
                coordinationParent.status = 'done';
                coordinationParent.completedAt = now;
                coordinationParent.updatedAt = now;
                // T871: coordination parents that auto-complete must also reach a
                // terminal pipelineStage to stay in sync with Studio/dashboards.
                if (!isTerminalPipelineStage(coordinationParent.pipelineStage)) {
                  coordinationParent.pipelineStage = 'contribution';
                }
                autoCompleted.push(coordinationParent.id);
                autoCompletedTasks.push(coordinationParent);
              }
            }
          }
        }

        // T10116 + T10425: Saga auto-close (mirrors epic auto-close lines ~480-541).
        //
        // Sagas link to their member Epics via canonical `parentId` containment:
        // member Epics carry `parentId=<sagaId>`, and Sagas are `type='saga'`.
        //
        // The existing epic + coordination-parent branches above only walk the
        // `parentId` column, so a saga whose member just completed would stay
        // `pending` forever — the T10090 drift bug class (T9787, T9800,
        // T9831 all manifested this way). T10425 (Saga T10326 L1) added the
        // new-shape + Epic→Task→Subtask regression coverage that pins this
        // branch.
        //
        // This branch fires whenever the completing task is a member of one
        // or more sagas. For each saga that groups this task:
        //   1. Skip if the saga is already terminal (idempotency).
        //   2. Skip if we have already queued it on this `completeTask` call.
        //   3. Resolve member IDs via `parentId=<sagaId>`.
        //   4. Auto-close only when EVERY non-cancelled member is terminal
        //      (`done` or `cancelled`), treating the current task as `done`
        //      because its DB write happens immediately after this branch.
        //   5. Synthesize a verification envelope citing the closing event,
        //      the member rollup digest, and ADR-073 §1.2 / ADR-083 §2.6 (AC4).
        //
        // The saga loop runs after the coordination-parent branch so a task
        // that is BOTH a coordination-parent child AND a saga member rolls
        // both up in a single call. Each saga is appended to the same
        // `autoCompletedTasks` list so the transaction below upserts every
        // synthesized close in one commit.
        const sagasGroupingThisTask = await findSagasGroupingTask(acc, task.id);
        for (const saga of sagasGroupingThisTask) {
          if (saga.status === 'done' || saga.status === 'cancelled') continue;
          if (autoCompleted.includes(saga.id)) continue;

          const memberResult = await acc.queryTasks({ parentId: saga.id });
          const memberTasks = memberResult.tasks;
          const memberIds = memberTasks.map((member) => member.id);
          if (memberIds.length === 0) continue;

          // Overlay the current task as `done` so the rollup check sees the
          // post-write state without a DB round-trip — same approach used by
          // the epic auto-close branch above.
          const allMembersTerminal = memberTasks.every((m) => {
            if (m.id === task.id) return true;
            return m.status === 'done' || m.status === 'cancelled';
          });
          if (
            !allMembersTerminal ||
            !(await canAutoCompleteParent(saga, acc, tx, validateTypedCompletion))
          )
            continue;

          // Synthesize evidence + flip the saga to terminal. The saga write
          // joins `autoCompletedTasks` so the transaction below upserts it
          // alongside the current task and any epic / coordination-parent
          // that also rolled up.
          const terminalMemberIds = memberTasks
            .filter((m) => m.id === task.id || m.status === 'done' || m.status === 'cancelled')
            .map((m) => m.id);
          saga.verification = {
            ...buildSagaAutoCloseEvidence(saga.id, terminalMemberIds, now),
            ...(saga.verification?.gateResults
              ? { gateResults: saga.verification.gateResults }
              : {}),
          };
          saga.status = 'done';
          saga.completedAt = now;
          saga.updatedAt = now;
          // T871: keep `pipelineStage` aligned with `status='done'`.
          if (!isTerminalPipelineStage(saga.pipelineStage)) {
            saga.pipelineStage = 'contribution';
          }
          autoCompleted.push(saga.id);
          autoCompletedTasks.push(saga);
        }

        // Writes join the BEGIN IMMEDIATE transaction opened by
        // withTaskWriteTransaction above, keeping the gate decision and status
        // changes atomic (T10595).
        const commitTasks = async () => {
          await validateTypedCompletion(task, tx);
          for (const parentTask of autoCompletedTasks)
            await validateTypedCompletion(parentTask, tx);
          capturedExecution?.assertActive();
          await tx.upsertSingleTask(task);
          for (const parentTask of autoCompletedTasks) {
            await tx.upsertSingleTask(parentTask);
          }
          await tx.appendLog({
            id: `log-${Math.floor(Date.now() / 1000)}-${(await import('node:crypto')).randomBytes(3).toString('hex')}`,
            timestamp: new Date().toISOString(),
            action: 'task_completed',
            sessionId: auditSession,
            taskId: options.taskId,
            actor: 'system',
            details: {
              title: task.title,
              previousStatus: before.status,
              ...(localAncestry
                ? {
                    ancestryMode: localAncestry.mode,
                    defaultBranch: localAncestry.defaultBranch,
                    localAncestryReason: localAncestry.reason,
                    ...(localAncestry.mergeCommitSha
                      ? { mergeCommitSha: localAncestry.mergeCommitSha }
                      : {}),
                  }
                : {}),
            },
            before: null,
            after: { title: task.title, previousStatus: before.status },
          });

          capturedExecution?.assertActive();
        };
        if (capturedExecution)
          await worktreeScope.run(
            captureProjectScope(completionRoot, {
              ...captureProjectScope(completionRoot, worktreeScope.getStore()),
              execution: capturedExecution,
            }),
            commitTasks,
          );
        else await commitTasks();

        // llmtxt tracks `documentIds` when contribute() returns a shape
        // matching `{ documentId?: string }`. CLEO tasks are not llmtxt
        // documents, so we return an empty object here — eventCount still
        // ticks to 1 on success, which is the signal the receipt needs.
        return {};
      }),
  );

  // Compute newly unblocked tasks: dependents whose deps are now all satisfied
  // archived tasks are treated as satisfied (equivalent to done) — T1954
  const dependents = await acc.getDependents(options.taskId);
  const unblockedTasks: Array<Pick<TaskRef, 'id' | 'title'>> = [];
  for (const dep of dependents) {
    if (dep.status === 'done' || dep.status === 'cancelled' || dep.status === 'archived') continue;
    if (dep.depends?.length) {
      const depDeps = await acc.loadTasks(dep.depends);
      const stillUnresolved = depDeps.filter(
        (d) =>
          d.id !== options.taskId &&
          d.status !== 'done' &&
          d.status !== 'cancelled' &&
          d.status !== 'archived',
      );
      if (stillUnresolved.length === 0) {
        unblockedTasks.push({ id: dep.id, title: dep.title });
      }
    } else {
      unblockedTasks.push({ id: dep.id, title: dep.title });
    }
  }

  // T9175: Worktree integration MUST happen before teardown — merge first,
  // then prune (ADR-062). T14053: this is the ONLY integration call on
  // completion. It merges only a worktree CLEO provisioned, only into a main
  // checkout already on the default branch with no uncommitted tracked
  // changes, never pushes, and is switched off by `--no-integrate` or
  // CLEO_NO_AUTO_WORKTREE_COMPLETE. On failure the worktree + branch are
  // PRESERVED for `cleo orchestrate worktree-complete <id>`; completion is
  // never blocked.
  const integrationDisabled = integrationDisabledReason(options.noIntegrate);
  let integration: WorktreeIntegrationOutcome | undefined;
  try {
    const { completeAgentWorktreeIntegration, integrationOutcome, planWorktreeIntegration } =
      await import('../spawn/branch-integration.js');
    if (integrationDisabled !== undefined) {
      integration = {
        ...planWorktreeIntegration(options.taskId, projectRoot, {
          disabledReason: integrationDisabled,
        }),
        pushed: false,
      };
    } else {
      const result = completeAgentWorktreeIntegration(options.taskId, projectRoot, {
        taskTitle: task.title,
        evidence: taskEvidenceAtoms(task),
        retainWorktree: true,
      });
      integration = integrationOutcome(result);
      // T13696: a kept worktree is never silent — something still needs its files.
      if (result.worktreeKept) {
        const { warnWorktreeKept } = await import('../sentient/worktree-dispatch.js');
        await warnWorktreeKept(options.taskId, result.worktreeKept, result.error ?? result.hint);
      }
      // T12153 (GH #1223) — `nothingToIntegrate` is NOT a failure: most tasks
      // are merged by PR and never had a `task/<id>` branch. Only a real
      // failure or refusal is logged at WARN.
      const log = getLogger('tasks:complete');
      if (result.landedUpstream) {
        log.info(
          { taskId: options.taskId, hint: result.hint },
          '[T12773] task branch already landed upstream — skipped local merge',
        );
      } else if (result.notProvisioned) {
        log.info(
          { taskId: options.taskId, hint: result.hint },
          '[T14053] task branch was not provisioned by CLEO — not merged',
        );
      } else if (result.nothingToIntegrate) {
        log.debug(
          { taskId: options.taskId },
          '[T12153] no task branch or worktree for this task — nothing to integrate',
        );
      } else if (!result.merged && result.error) {
        log.warn(
          {
            taskId: options.taskId,
            mergeError: result.error,
            worktreeRemoved: result.worktreeRemoved,
          },
          '[T9175] worktree integration not merged — branch + worktree preserved for manual recovery',
        );
      }
    }
  } catch (err) {
    getLogger('tasks:complete').debug(
      { err: err instanceof Error ? err.message : String(err) },
      '[T9175] worktree integration helper unavailable — skipping',
    );
  }

  const { releaseTaskWorktrees } = await import('../worktree/prune.js');
  const worktreeRelease = await releaseTaskWorktrees(projectRoot, task);

  // NOTE: Memory bridge refresh is now handled by the onToolComplete hook
  // via memory-bridge-refresh.ts (T138). No direct call needed here.

  // Task-completion memory is intentionally NOT written here.
  // The legacy extractTaskCompletionMemory function was removed (produced
  // O(tasks x labels) noise — see T523 CA1 spec). Durable knowledge is now
  // extracted from session transcripts at session end via the LLM extraction
  // gate in memory/llm-extraction.ts.

  // Auto-populate brain graph nodes for the completed task (best-effort, T537).
  // Graph topology is still written here — only the noise-producing memory
  // row writes were removed.
  // Tracked (T10490) so the test harness can flush it before tearing down the
  // shared SQLite singleton; production still runs it fully detached.
  trackBackgroundOp(
    import('../memory/graph-auto-populate.js')
      .then(({ upsertGraphNode, addGraphEdge }) =>
        (async () => {
          const projectRoot = resolveOrCwd(cwd);
          await upsertGraphNode(
            projectRoot,
            `task:${task.id}`,
            'task',
            `${task.id}: ${task.title}`.substring(0, 200),
            1.0,
            task.title,
            { status: 'done', priority: task.priority },
          );
          if (task.parentId) {
            await upsertGraphNode(
              projectRoot,
              `epic:${task.parentId}`,
              'epic',
              task.parentId,
              1.0,
              '',
            );
            await addGraphEdge(
              projectRoot,
              `task:${task.id}`,
              `epic:${task.parentId}`,
              'part_of',
              1.0,
              'auto:task-complete',
            );
          }
        })(),
      )
      .catch(() => {
        /* Graph population is best-effort */
      }),
  );

  // Dispatch PostToolUse hook — triggers observer, quality feedback, and memory bridge refresh.
  // This is the missing link between "task completed" and "brain processes it" (T555).
  try {
    const { hooks } = await import('../hooks/registry.js');
    await hooks
      .dispatch('PostToolUse', resolveOrCwd(cwd), {
        timestamp: new Date().toISOString(),
        taskId: options.taskId,
        taskTitle: task.title,
        // T12071: the field is `status` per PostToolUsePayload. This site sent
        // `newStatus` instead, so `handleToolComplete` read `payload.status`
        // as undefined and wrote the literal string
        // "Task <id> completed with status: undefined" into BRAIN — 2012 such
        // rows, 29% of the entire observation corpus. `dispatch` is generic
        // over `T extends HookPayload`, so the wrong shape type-checked.
        status: 'done',
        metadata: { previousStatus: before.status, unblockedCount: unblockedTasks.length },
      })
      .catch(() => {
        /* Hooks are best-effort — never block task completion */
      });
  } catch {
    /* Hook registry unavailable — non-fatal */
  }

  // T947 Step 2: surface the llmtxt ContributionReceipt summary on
  // the return envelope so CLI / agents can reference `receiptId` for
  // audit queries. When the AgentSession adapter degraded to a no-op
  // (peer deps missing), `receipt` is null and we omit the field to
  // preserve backward-compatible shape.
  const receiptSummary: TaskCompletionReceiptSummary | undefined =
    receipt !== null
      ? {
          receiptId: receipt.sessionId,
          ...(receipt.signature ? { signature: receipt.signature } : {}),
          ...(localAncestry
            ? {
                ancestryMode: localAncestry.mode,
                defaultBranch: localAncestry.defaultBranch,
                ...(localAncestry.mergeCommitSha
                  ? { mergeCommitSha: localAncestry.mergeCommitSha }
                  : {}),
              }
            : {}),
        }
      : undefined;

  return {
    // T14201: a bounded summary; `cleo doctor knowledge` has the full report.
    knowledgeCoverage: compactKnowledgeCoverage(await assessKnowledgeCoverage(resolveOrCwd(cwd))),
    task,
    ...(autoCompleted.length > 0 && { autoCompleted }),
    ...(unblockedTasks.length > 0 && { unblockedTasks }),
    ...(receiptSummary ? { receipt: receiptSummary } : {}),
    ...(localAncestry ? { localAncestry } : {}),
    ...(integration ? { integration } : {}),
    ...(worktreeRelease.length > 0 ? { worktreeRelease } : {}),
  };
}

// ---------------------------------------------------------------------------
// EngineResult-returning wrappers (T1568 / ADR-057 / ADR-058)
// ---------------------------------------------------------------------------

interface CompleteEngineSuccess {
  knowledgeCoverage?: KnowledgeCoverage;
  task: TaskRecord;
  autoCompleted?: string[];
  unblockedTasks?: Array<{ id: string; title: string }>;
  /**
   * Local-ancestry completion mode recorded when a remote-less git repository
   * completed without a remote merge-status lookup (T15353).
   */
  localAncestry?: LocalAncestryMode;
  /**
   * `true` when the task was already `done` and the complete call was an
   * idempotent no-op (T12102 / gh#1196). Accompanies {@link note}; exit
   * code is 0 so a post-timeout retry is the canonical recovery path.
   *
   * @task T12102
   */
  alreadyDone?: boolean;
  /**
   * Human-readable note surfaced on the payload — currently used for the
   * idempotent `already done` case (T12102).
   *
   * @task T12102
   */
  note?: string;
  /**
   * The one worktree integration result of this completion (T14053):
   * `{branch, worktreePath, targetBranch, action, reason, mergeCommit?, pushed: false}`.
   * Absent when the task was already done (nothing ran).
   */
  integration?: WorktreeIntegrationOutcome;
  /** Automatic cleanup receipts; unproven worktrees and every branch are retained. */
  worktreeRelease?: DisposeWorktreeResult[];
  /**
   * `true` when the completed task was a focus pointer (the caller's session
   * key or the legacy global key) and that pointer was cleared (T12660).
   */
  focusCleared?: boolean;
  /** Next ready task, reported alongside a cleared focus (null when none). */
  nextSuggested?: { id: string; title: string } | null;
}

type CompleteEngineResult = EngineResult<CompleteEngineSuccess>;

/**
 * Clear every focus pointer to a task that is now done — the bound session's
 * key, the env session's key and the legacy global key — and suggest the next
 * ready task when one was cleared (T12660). Before this, only `cleo stop` and
 * session end cleared focus, so `cleo current` reported long-finished tasks.
 *
 * Best-effort: a failure here never undoes the completion.
 *
 * @param projectRoot - Project root.
 * @param taskIds - The completed task and any parents auto-completed with it.
 * @returns `focusCleared`, plus `nextSuggested` when it was.
 */
async function clearFinishedFocus(
  projectRoot: string,
  taskIds: readonly string[],
): Promise<Pick<CompleteEngineSuccess, 'focusCleared' | 'nextSuggested'>> {
  try {
    const { clearFocusForFinishedTask, resolveFocusSessionId } = await import(
      '../sessions/focus-state-store.js'
    );
    const accessor = await getTaskAccessor(projectRoot);
    // T12501: the caller's focus key under THE focus-key rule (the legacy key
    // is always swept for a stale pointer too).
    const sessions = [await resolveFocusSessionId(projectRoot)];
    let cleared = 0;
    for (const taskId of taskIds)
      cleared += (await clearFocusForFinishedTask(accessor, sessions, taskId)).length;
    if (cleared === 0) return { focusCleared: false };
    const { coreTaskNext } = await import('./task-next.js');
    const top = (await coreTaskNext(projectRoot, { count: 1, brain: false })).suggestions[0];
    return { focusCleared: true, nextSuggested: top ? { id: top.id, title: top.title } : null };
  } catch (err) {
    getLogger('tasks:complete').warn(
      { taskIds, err: err instanceof Error ? err.message : String(err) },
      '[T12660] could not clear the focus pointer to the completed task',
    );
    return {};
  }
}

/**
 * Options forwarded through the EngineResult-returning wrappers.
 *
 * These mirror the fields in {@link CompleteTaskOptions} that need to flow
 * from CLI → dispatch domain → core. Adding them here keeps the two layers
 * in sync without requiring a breaking change to the public `CompleteTaskOptions`
 * interface.
 *
 * @task T1632
 */
export interface TaskCompleteEngineOptions {
  /** Completion notes. */
  notes?: string;
  /**
   * Reason for overriding the `E_EPIC_HAS_PENDING_CHILDREN` guard.
   * @see CompleteTaskOptions.overrideReason
   */
  overrideReason?: string;
  /** Reason for acknowledging CRITICAL nexus impact risk. */
  acknowledgeRisk?: string;
  /**
   * Comma-separated AC tokens (UUIDs or `AC<n>` aliases) waived from the
   * AC-coverage gate. {@link waiveReason} is mandatory whenever this is set.
   * @see CompleteTaskOptions.waiveAc
   * @task T10509
   */
  waiveAc?: string;
  /**
   * Justification text for the {@link waiveAc} waiver.
   * @see CompleteTaskOptions.waiveReason
   * @task T10509
   */
  waiveReason?: string;
  /**
   * Who approved the {@link waiveAc} waiver (T14812); recorded in the audit row.
   * @see CompleteTaskOptions.waiveApprovedBy
   */
  waiveApprovedBy?: string;
  /**
   * Reason for waiving the `E_CANCELLED_CHILD_NO_WAIVER` gate.
   * @see CompleteTaskOptions.cancelledChildWaiverReason
   * @saga T10538 (PM-Core V2 agent-trust)
   */
  cancelledChildWaiverReason?: string;
  /**
   * Reason for waiving the `E_CLEO_DEPENDENCY` gate on stale/over-specified
   * depends edges.
   * @see CompleteTaskOptions.waiveDependsReason
   * @task T11954 (DHQ-071)
   */
  waiveDependsReason?: string;
  /**
   * The PR `cleo done --pr <n>` named.
   * @see CompleteTaskOptions.prNumber
   * @task T13637
   */
  prNumber?: number;
  /**
   * Optimistic-concurrency guard (`--if-match`).
   * @see CompleteTaskOptions.expectedUpdatedAt
   * @task T12503
   */
  expectedUpdatedAt?: string;
  /** Reject completion when the retained claim generation differs (task/v1 fencing). */
  expectedEpoch?: number;
  /**
   * The epoch the claim fence read itself (T16850). The write refuses when somebody took the task
   * since. Unlike {@link expectedEpoch} it asks for the holder's session only while a claim is
   * live. The dispatcher drops a value a caller sends.
   */
  fencedEpoch?: number;
  /**
   * Skip worktree integration (`--no-integrate`).
   * @see CompleteTaskOptions.noIntegrate
   * @task T14053
   */
  noIntegrate?: boolean;
  /** T14776: complete although the task worktree holds unsaved work (`--abandon-local`). */
  abandonLocal?: boolean;
  /** T14776: why the unsaved local work may be left behind (`--reason`). */
  abandonReason?: string;
}

/**
 * T14805: end each finished task's worker (its session leases, its lane queue place
 * and its process group). Best-effort and idempotent: a cleanup failure never undoes
 * a completion; leases lapse and records are swept. Loaded lazily so the read paths
 * stay off the worker modules.
 *
 * @param projectRoot - The project.
 * @param taskIds - The finished tasks.
 */
async function endFinishedWorkers(projectRoot: string, taskIds: readonly string[]): Promise<void> {
  try {
    const { endTaskWorker } = await import('../orchestrate/worker-finish.js');
    for (const id of taskIds) {
      await endTaskWorker(id, projectRoot);
    }
  } catch {
    // A cleanup failure never undoes a completion.
  }
}

/**
 * Complete a task (set status to done), wrapped in EngineResult.
 *
 * Stamps modified_by + session_id provenance on successful completion
 * (T1222 / CLEO-VALID-27).
 *
 * @param projectRoot - Absolute path to the project root
 * @param taskId - Task identifier to complete
 * @param notesOrOptions - Completion notes (string, legacy) OR an options object
 * @returns EngineResult with the completed task, auto-completed parents, and unblocked tasks
 *
 * @task T1568
 * @task T1632
 * @epic T1566
 */
export async function taskComplete(
  projectRoot: string,
  taskId: string,
  notesOrOptions?: string | TaskCompleteEngineOptions,
): Promise<CompleteEngineResult> {
  const opts: TaskCompleteEngineOptions =
    typeof notesOrOptions === 'string' ? { notes: notesOrOptions } : (notesOrOptions ?? {});
  try {
    const accessor = await getTaskAccessor(projectRoot);
    const result = await completeTask(
      {
        taskId,
        notes: opts.notes,
        overrideReason: opts.overrideReason,
        acknowledgeRisk: opts.acknowledgeRisk,
        waiveAc: opts.waiveAc,
        waiveReason: opts.waiveReason,
        waiveApprovedBy: opts.waiveApprovedBy,
        cancelledChildWaiverReason: opts.cancelledChildWaiverReason,
        waiveDependsReason: opts.waiveDependsReason,
        expectedUpdatedAt: opts.expectedUpdatedAt,
        expectedEpoch: opts.expectedEpoch,
        fencedEpoch: opts.fencedEpoch,
        ...(opts.prNumber !== undefined ? { prNumber: opts.prNumber } : {}),
        ...(opts.noIntegrate ? { noIntegrate: true } : {}),
      },
      projectRoot,
      accessor,
    );

    // T12102 (gh#1196): idempotent no-op — the task was already done before
    // this call. Skip every post-completion side effect (provenance stamp,
    // worktree auto-complete) and return success with a clear note so an
    // agent recovering from a timed-out complete can confirm state by
    // simply re-running the command.
    if (result.alreadyCompleted) {
      // T14805: a retry still ends the worker a timed-out run may have left running.
      await endFinishedWorkers(projectRoot, [taskId]);
      return engineSuccess({
        task: result.task as TaskRecord,
        knowledgeCoverage: result.knowledgeCoverage,
        alreadyDone: true,
        note: `Task ${taskId} is already done — complete was a no-op (idempotent).`,
        // A retry still clears a pointer the timed-out run left behind.
        ...(await clearFinishedFocus(projectRoot, [taskId])),
      });
    }

    // Both strict CLI completion and the merge sweep enter here. A retry
    // above must not give a later memory report credit for earlier work.
    void trackBackgroundOp(async () => {
      try {
        const { trackTaskMemoryOutcome } = await import('../memory/quality-feedback.js');
        await trackTaskMemoryOutcome(projectRoot, taskId, 'success');
      } catch {
        // The task already committed. Feedback is best effort.
      }
    });

    // T1222 / CLEO-VALID-27: stamp modified_by on every successful completion,
    // and session_id when the task has none yet (T14718).
    // Best-effort — failure here must not roll back the completion that already landed.
    // T12503: the stamp advances the task version, so the returned task carries
    // the post-stamp `updatedAt` — the value a follow-up `--if-match` needs.
    let completedTask = result.task as TaskRecord;
    try {
      const agentId = resolveAuditActor();
      // T11640 — stamp the CALLER's session (connection-handle → CLEO_SESSION_ID
      // → most-recent-active). This collapses the prior hand-rolled
      // "env-then-active-override" — which let the most-recent active row shadow
      // the caller's explicit CLEO_SESSION_ID — onto the canonical precedence.
      // T12500: bound tiers only — an unbound caller stamps no session rather
      // than the newest active one (another agent's).
      const sessionId = await resolveBoundSessionId(projectRoot);
      // T14718: `session_id` is the session the task was created in. A
      // completion fills it only when creation recorded none; it never
      // replaces the filer's session.
      const createdIn = result.task.provenance?.sessionId ?? null;
      await accessor.updateTaskFields(
        taskId,
        createdIn === null ? { modifiedBy: agentId, sessionId } : { modifiedBy: agentId },
      );
      const stamped = await accessor.loadSingleTask(taskId);
      if (stamped?.updatedAt) completedTask = { ...completedTask, updatedAt: stamped.updatedAt };
    } catch {
      // Provenance write failure is non-fatal.
    }

    // T14805: a finished task's worker ends with it: its session leases, its place in the
    // lane's spawn queue and its process group. Best-effort and idempotent; the completion
    // already landed. Loaded here so the read paths stay off the worker modules.
    await endFinishedWorkers(projectRoot, [taskId, ...(result.autoCompleted ?? [])]);

    return engineSuccess({
      knowledgeCoverage: result.knowledgeCoverage,
      task: completedTask,
      ...(result.autoCompleted && { autoCompleted: result.autoCompleted }),
      ...(result.unblockedTasks && { unblockedTasks: result.unblockedTasks }),
      ...(result.localAncestry && { localAncestry: result.localAncestry }),
      ...(result.integration && { integration: result.integration }),
      ...(result.worktreeRelease && { worktreeRelease: result.worktreeRelease }),
      ...(await clearFinishedFocus(projectRoot, [taskId, ...(result.autoCompleted ?? [])])),
    });
  } catch (err: unknown) {
    // T10538: preserve CleoError LAFS codes (E_EPIC_HAS_PENDING_CHILDREN,
    // E_CANCELLED_CHILD_NO_WAIVER, …) + their `fix`/`details` instead of
    // flattening every guard rejection to a contextless E_INTERNAL.
    return cleoErrorToEngineResult<CompleteEngineSuccess>(
      err,
      'E_INTERNAL',
      'Failed to complete task',
    );
  }
}

/**
 * Complete a task with strict evidence-staleness enforcement.
 *
 * Enforcement path (T832 / ADR-051 Decision 3+8):
 * 1. Evidence staleness re-check: every verification.evidence record is re-validated.
 * 2. Parent-epic stage gate (opt-in via `lifecycle.stageGate`, T13970): child task
 *    completion is blocked while the parent epic is still in a planning stage.
 * 3. Verification_json null check.
 *
 * The IVTR completion gate (`E_IVTR_INCOMPLETE`) was deleted in T14311 with the
 * retired `ivtr_state` column; exit code 83 stays reserved.
 *
 * @param projectRoot - Absolute path to the project root
 * @param taskId - Task identifier to complete
 * @param notesOrOptions - Completion notes (string, legacy) OR an options object
 * @returns EngineResult with the completed task, auto-completed parents, and unblocked tasks
 *
 * @task T1568
 * @task T1632
 * @adr ADR-051
 * @epic T1566
 */
export async function completeTaskStrict(
  projectRoot: string,
  taskId: string,
  notesOrOptions?: string | TaskCompleteEngineOptions,
): Promise<CompleteEngineResult> {
  const opts: TaskCompleteEngineOptions =
    typeof notesOrOptions === 'string' ? { notes: notesOrOptions } : (notesOrOptions ?? {});
  try {
    // T14776 + T14875: one close gate. The task worktree must hold no unsaved work (unless
    // --abandon-local --reason), and its branch must be pushed and held by an open or merged
    // PR. An already-done task skips it (idempotent retry); done --from-merge closes through
    // taskComplete and is not gated.
    {
      const current = await (await getTaskAccessor(projectRoot)).loadSingleTask(taskId);
      if (current && current.status !== 'done') {
        const { requireTaskWorkSaved } = await import('./close-gate.js');
        requireTaskWorkSaved(projectRoot, taskId, {
          ...(opts.abandonLocal === true ? { abandonLocal: true } : {}),
          ...(opts.abandonReason !== undefined ? { abandonReason: opts.abandonReason } : {}),
        });
      }
    }
    const config = await loadConfig(projectRoot);
    const lifecycleMode = config.lifecycle?.mode ?? 'strict';

    // 1. Evidence staleness re-check (T832 / ADR-051 Decision 8).
    if (lifecycleMode === 'strict') {
      const accessor = await getTaskAccessor(projectRoot);
      const task = await accessor.loadSingleTask(taskId);
      // T12102 (gh#1196): an already-done task short-circuits to the
      // idempotent success path BEFORE any strict pre-check. Without this a
      // post-timeout retry could spuriously fail on E_EVIDENCE_STALE for a
      // task that is legitimately finished.
      if (task?.status === 'done') {
        return taskComplete(projectRoot, taskId, opts);
      }
      if (task?.verification?.evidence) {
        const evidenceEntries = Object.entries(task.verification.evidence);
        const staleGates: Array<{ gate: string; failures: string[] }> = [];
        for (const [gate, ev] of evidenceEntries) {
          if (!ev) continue;
          // T9245: pass gate so revalidate can enforce the
          // critical-gate override-rejection rule.
          // T12102: progress lines go to stderr (console.warn) so a slow
          // re-validation is observable while stdout stays pure JSON.
          const gateStartedAt = Date.now();
          console.warn(
            `[complete] re-validating evidence for gate '${gate}' (${ev.atoms.length} atom(s))…`,
          );
          const check = await revalidateEvidence(
            ev,
            projectRoot,
            gate as VerificationGate,
            undefined,
            {
              onProgress: (message) => console.warn(`[complete]   ${message}`),
            },
          );
          console.warn(
            `[complete] gate '${gate}' re-validated: ${check.stillValid ? 'ok' : 'STALE'} (${Date.now() - gateStartedAt}ms)`,
          );
          if (!check.stillValid) {
            staleGates.push({
              gate,
              failures: check.failedAtoms.map((f: { reason: string }) => f.reason),
            });
          }
        }
        if (staleGates.length > 0) {
          const message =
            `Task ${taskId} evidence is stale. ` +
            staleGates.map((sg) => `Gate '${sg.gate}': ${sg.failures.join('; ')}`).join(' | ');
          return engineError<{
            task: TaskRecord;
            autoCompleted?: string[];
            unblockedTasks?: Array<{ id: string; title: string }>;
          }>('E_EVIDENCE_STALE', message, {
            details: { taskId, staleGates },
            fix:
              `Re-capture evidence for the stale gates via ` +
              `'cleo verify ${taskId} --gate <gate> --evidence <updated>' ` +
              `then retry 'cleo complete ${taskId}'. See ADR-051.`,
          });
        }
      }
    }

    // 2. Parent-epic stage gate on child complete (T788 LOOM-04). T13970: it
    // reads `lifecycle.stageGate` (default off), not `lifecycle.mode`, so the
    // strict default no longer strands an epic's children (T13969).
    const stageGate = stageGateModeFrom(config);
    if (stageGate === 'strict' || stageGate === 'advisory') {
      const accessor = await getTaskAccessor(projectRoot);
      const task = await accessor.loadSingleTask(taskId);
      if (task?.parentId) {
        const parent = await accessor.loadSingleTask(task.parentId);
        // gh#494 · T12140: the staged pipeline is calibrated for design-bearing
        // work. Whether it gates child completion is now a property of the
        // epic's KIND, declared once in KIND_LIFECYCLE_REQUIREMENTS, rather
        // than applied uniformly. Evidence gates (ADR-051) are unaffected —
        // this axis governs ceremony, not rigour. An absent kind resolves to
        // 'work', so a missing field can never be a way to opt out.
        if (parent?.type === 'epic' && requiresStagedPipeline(parent.kind)) {
          const earlyStages = new Set([
            'research',
            'consensus',
            'architecture_decision',
            'specification',
            'decomposition',
          ]);
          const epicStage = parent.pipelineStage ?? null;
          if (epicStage && earlyStages.has(epicStage)) {
            const msg =
              `Task ${taskId} cannot complete: parent epic ${task.parentId} is still in ` +
              `'${epicStage}' stage. Advance the epic past decomposition before completing children.`;
            if (stageGate === 'strict') {
              return engineError<{
                task: TaskRecord;
                autoCompleted?: string[];
                unblockedTasks?: Array<{ id: string; title: string }>;
              }>('E_LIFECYCLE_GATE_FAILED', msg, {
                exitCode: ExitCode.LIFECYCLE_GATE_FAILED,
                details: {
                  taskId,
                  parentEpicId: task.parentId,
                  epicStage,
                  requiredStages: ['implementation', 'validation', 'testing', 'release'],
                },
                // T14300: name the advance when it works; otherwise the gate and the
                // epic's own advance refuse each other, and the owner decides.
                fix: stageGateRemedy(
                  taskId,
                  task.parentId,
                  epicStage,
                  await epicStageBlockers(task.parentId, epicStage, accessor),
                ),
              });
            }
            getLogger('engine:lifecycle').warn(
              { taskId, parentEpicId: task.parentId, epicStage, mode: stageGate },
              `[ADVISORY] parent-epic lifecycle gate: ${msg}`,
            );
          }
        }
      }
    }

    // 3. T1222 / CLEO-VALID-26: verify verification_json is not NULL before delegating.
    if (lifecycleMode === 'strict') {
      const accessor = await getTaskAccessor(projectRoot);
      const task = await accessor.loadSingleTask(taskId);
      if (task && task.type !== 'epic' && !task.verification) {
        return engineError<{
          task: TaskRecord;
          autoCompleted?: string[];
          unblockedTasks?: Array<{ id: string; title: string }>;
        }>(
          'E_EVIDENCE_MISSING',
          `Task ${taskId} has no verification record (verification_json IS NULL). ` +
            `Run 'cleo verify' with programmatic evidence before completing. See ADR-051.`,
          {
            details: { taskId, verificationStatus: 'null' },
            fix:
              `Initialize and populate verification gates: ` +
              `'cleo verify ${taskId} --gate implemented --evidence "commit:<sha>;files:<list>"' ` +
              `and other required gates, then retry 'cleo complete ${taskId}'.`,
          },
        );
      }
    }

    // Every strict pre-check passed — delegate normally.
    return taskComplete(projectRoot, taskId, opts);
  } catch (err: unknown) {
    // T10538: preserve CleoError LAFS codes/details on strict-path pre-check throws.
    return cleoErrorToEngineResult<CompleteEngineSuccess>(
      err,
      'E_INTERNAL',
      'Failed to complete task (strict mode)',
    );
  }
}
