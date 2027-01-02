/**
 * Orchestrate Spawn Operations
 *
 * orchestrateSpawn, orchestrateSpawnExecute, orchestrateSpawnSelectProvider,
 * and private spawn helpers migrated from
 * packages/cleo/src/dispatch/engines/orchestrate-engine.ts.
 *
 * # T9545 — Spawn hang root cause + timeout supervisor + auto-cleanup
 *
 * **Root cause (file:line evidence):**
 * The spawn pipeline invokes git/`cp` subprocesses through helpers in
 * `packages/worktree/src/git.ts:23` (`gitSync`), `:40` (`gitSilent`),
 * `:57` (`gitAsync`) — none had an `execFileSync` / `execFile` `timeout`
 * option set. The same gap existed at
 * `packages/worktree/src/worktree-list.ts:110`,
 * `packages/worktree/src/compat.ts:195`, and
 * `packages/worktree/src/copy-on-write.ts:99,104`.
 *
 * When `.git/index.lock` contention persists, a wedged `git worktree add`
 * (called from `worktree-create.ts:193,209,214`) would block
 * {@link spawnWorktree} forever, silently wedging `orchestrateSpawn`. The
 * parent CLI exited without surfacing the hang.
 *
 * Additionally, the original T9545 supervisor (v2026.5.99) **preserved**
 * partially-provisioned worktrees on timeout, requiring callers to manually
 * run `cleo orchestrate worktree.prune` to recover. The Saga T10176 / D010
 * verdict reversed that decision: orphan worktrees compound across parallel
 * agent waves, so spawn timeouts now auto-cleanup.
 *
 * **Fix (T9545 — Saga T10176):**
 * 1. Every subprocess call in the spawn pipeline now has an explicit
 *    `timeout` option (`DEFAULT_GIT_TIMEOUT_MS = 60_000` in
 *    `packages/worktree/src/git.ts`).
 * 2. `orchestrateSpawn` runs under an overall {@link AbortController} budget
 *    (`SPAWN_BUDGET_MS = 60_000`). On budget exhaustion the function returns
 *    an `E_TIMEOUT` envelope rather than hanging.
 * 3. Progress logs (`engine:orchestrate`) emit at each major step:
 *    `validate-readiness`, `provision-worktree`, `compose-prompt`,
 *    `persist-state` — giving the orchestrator observability.
 * 4. **(Saga T10176 / D010 — reversed)** On timeout the supervisor removes the
 *    worktree this spawn created, under its task lock
 *    ({@link runTimeoutCleanup}), unless `worktree.holdRemoval` is on or the
 *    worktree holds unsaved work (T16591). The outcome is in
 *    `error.details.cleanup` and never overwrites the original timeout cause.
 *
 * Pattern mirrors {@link runGitWithLockRetry} from
 * `packages/core/src/release/engine-ops.ts:86-182` (T9501).
 *
 * @task T1570
 * @task T4478
 * @task T5236
 * @task T932
 * @task T1238
 * @task T1140
 * @task T1253
 * @task T9545
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentSpawnCapability,
  CLEOSpawnAdapter,
  CLEOSpawnContext,
  CreateWorktreeFailure,
  LeadDeniedTool,
  LeadMode,
  SpawnResult,
  SpawnWorkerSession,
  WorkerMcpReport,
  WorktreeHook,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import {
  DEFAULT_WORKER_MCP_SERVERS,
  WORKER_MCP_LABEL_PREFIX,
} from '@cleocode/contracts/operations/orchestrate.js';
import {
  ORCA_LEAD_LAUNCH_REFUSAL,
  type OrcaLeadTerminal,
  type OrcaLeadTerminalLauncher,
  type OrcaRoutingAdapter,
} from '@cleocode/contracts/orca-execution.js';
import {
  RESOURCE_DEFERRED_CODE,
  RESOURCE_EXTERNAL_PRESSURE_CODE,
} from '@cleocode/contracts/resource-governor.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import {
  acquireWorktreeTaskLock,
  disposeOwnedWorktree,
  isWorktreeLockedError,
  releaseWorktreeTaskLock,
  runWorktreeHooks,
} from '@cleocode/worktree';
import { findLeastLoadedAgent } from '../agents/capacity.js';
import { substituteCantAgentBody } from '../agents/variable-substitution.js';
import { type EngineErrorPayload, type EngineResult, engineError } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { selectHarnessSpawnProvider } from '../harness/spawn-provider-selection.js';
import type { HarnessSpawnCapability } from '../harness/types.js';
import { hooks } from '../hooks/registry.js';
import { getLogger } from '../logger.js';
import type { HarnessHint } from '../orchestration/harness-hint.js';
import type { SpawnPayload } from '../orchestration/spawn.js';
import { composeSpawnPayload } from '../orchestration/spawn.js';
import { resolveEffectiveTier } from '../orchestration/tier-selector.js';
import { validateSpawnReadiness } from '../orchestration/validate-spawn.js';
import { allocateScratch, getProjectRoot, releaseScratch } from '../paths.js';
import {
  type AgentSessionLease,
  releaseAgentLease,
  updateAgentLease,
  writeAgentLease,
} from '../resources/agent-lease.js';
import {
  admitFailOpen,
  agentSessionBudgetConfig,
  governor,
  takeAgentSessionLease,
} from '../resources/governor.js';
import { externalPressureFix } from '../resources/pressure-gate.js';
import { provisionIsolatedShell } from '../sdk/isolation.js';
import { spawnWorktree } from '../sentient/worktree-dispatch.js';
import {
  getSpawnAdapterFix,
  initializeDefaultAdapters,
  spawnRegistry,
} from '../spawn/adapter-registry.js';
import {
  abandonSpawnSession,
  requireSpawnSession,
  type SpawnSessionResolution,
} from '../spawn/agent-identity.js';
import type { LaneSpawnState } from './lane-admission.js';

/** A successful spawn-session resolution (session allocated, task claimed). */
type SpawnSessionClaimed = Extract<SpawnSessionResolution, { ok: true }>;

import { hostPresenceEnrolled, registerWorkerPresence } from '../cloud/nexus-host-presence.js';
import { recordLocalOnlySpawn, validateLocalOnly } from '../spawn/publish-instruction.js';
import {
  auditWorktreeLockReclaim,
  resolveLockSessionProbe,
  resolveSpawnLockHolder,
} from '../spawn/worktree-lock-holder.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { acquireLock } from '../store/lock.js';
import { bindWorktreeToSession, resolveBoundSession } from '../store/session-store.js';
import { getTaskPipelineStageSource } from '../tasks/pipeline-stage.js';
import {
  harnessOfMbxCli,
  planWorkerMailbox,
  resolveLeadMailbox,
  workerMailReport,
} from './agentmbx.js';
import { isLeadWorkerV1Enabled, resolveIsolation } from './isolation-policy.js';
import { openAgentRegistryDbForComposer } from './plan.js';
import {
  abandonWorkerRecord,
  endedWorkerMailboxes,
  findOrcaWorker,
  listWorkerRecords,
  newWorkerInstanceId,
  recordWorker,
  saveWorkerProcess,
  settleTaskWorkers,
  settleWorkerAtSpawn,
  WORKER_RESULT_LINE,
  type WorkerRecord,
  waitForTaskWorker,
} from './worker-records.js';

export type { EngineResult };

/** Refuse every spawn entry point while an external attempt retains custody. */
function orcaCustodyRefusal(record: WorkerRecord): EngineResult {
  // @sync-invariant none:local-only an external editor may still run even after its launch CLI disappeared
  return engineError(
    'E_ORCA_ATTEMPT_FENCED',
    `Task ${record.taskId} has a retained Orca execution attempt.`,
    {
      details: {
        recordId: record.recordId,
        state: record.execution?.state,
        dispatchId: record.execution?.dispatchId,
        runtimeId: record.execution?.context.runtimeId,
      },
      fix: 'Inspect the stored runtime, Dispatch and issued request; recover that exact attempt before dispatching another editor.',
    },
  );
}

// ---------------------------------------------------------------------------
// T9545 — Spawn pipeline timeout supervisor
// ---------------------------------------------------------------------------

/**
 * Overall budget for a single {@link orchestrateSpawn} invocation in
 * milliseconds. Enforced via an {@link AbortController} that races against
 * the spawn pipeline; on expiry an `E_TIMEOUT` envelope is returned.
 *
 * 180s mirrors `DEFAULT_GIT_TIMEOUT_MS` so the wrapper never fires before a
 * single bounded subprocess would have surfaced its own timeout error. The
 * prior 60s budget caused every spawn on large-repo monorepos (10k+ files)
 * to fail with `E_WORKTREE_PROVISION_FAILED` because `git worktree add`
 * routinely exceeded 60s during cold checkout (T9823).
 *
 * @task T9545
 * @task T9823
 */
export const SPAWN_BUDGET_MS = 180_000;

/**
 * Step name emitted in spawn-pipeline progress logs. Used by the integration
 * test harness to assert each major step is announced.
 *
 * @task T9545
 */
export type SpawnPipelineStep =
  | 'validate-readiness'
  | 'lint-changesets'
  | 'provision-worktree'
  | 'compose-prompt'
  | 'persist-state'
  | 'budget-exceeded';

/**
 * Result shape returned by {@link runTimeoutCleanup}. Surfaced on the
 * `E_TIMEOUT` envelope under `error.details.cleanup` so callers can verify
 * the orphan-worktree state was actually unwound.
 *
 * @task T9545
 */
export interface TimeoutCleanupResult {
  /** True when the disposal ran on the worktree this spawn owns. */
  attempted: boolean;
  /** True when the worktree was successfully removed (or already absent). */
  worktreeRemoved: boolean;
  /** True when the task branch was deleted (or already absent). */
  branchDeleted: boolean;
  /** Why the worktree was kept, with its path and branch, or why cleanup failed. */
  error?: string;
  /**
   * Set when cleanup was skipped because the worktree or its task lock is no
   * longer the one this spawn created: a newer spawn owns it (T14483).
   */
  notOwned?: boolean;
  /** Milliseconds the cleanup pass took. */
  elapsedMs: number;
}

/**
 * The worktree and per-task lock one spawn created, which
 * {@link runTimeoutCleanup} may remove (T14483).
 *
 * @task T14483
 */
export interface OwnedSpawnWorktree {
  /** Absolute path of the worktree this spawn freshly created. */
  worktreePath: string;
  /** Branch this spawn created the worktree on. */
  branch: string;
  /** Project hash scoping the per-task lock. */
  projectHash: string;
  /** Token of the per-task lock acquisition this spawn holds. */
  lockToken: string;
}

/** A worktree a spawn leaves in place, as error details name it (T16591). */
interface KeptSpawnWorktree {
  path: string;
  branch: string;
}

/** What a caller does about a worktree a failed spawn left in place (T16591). */
function keptWorktreeAdvice(taskId: string): string {
  return `A retry of the spawn re-attaches it as it is, without running its setup (hooks, install) again. To start fresh, look at it first, then run \`cleo worktree destroy ${taskId}\`.`;
}

/** Name the worktree a failed spawn leaves in place in its error (T16591 AC1). */
function nameKeptWorktree(
  result: EngineResult,
  taskId: string,
  kept: KeptSpawnWorktree | undefined,
): EngineResult {
  if (result.success || !kept) return result;
  const { details, fix } = result.error;
  const note = `Worktree kept: ${kept.path} (branch ${kept.branch}). ${keptWorktreeAdvice(taskId)}`;
  return {
    ...result,
    error: {
      ...result.error,
      details: {
        ...(typeof details === 'object' && details !== null ? details : {}),
        worktree: kept,
      },
      fix: fix ? `${fix} ${note}` : note,
    },
  };
}

/**
 * Map a {@link SpawnResult} status onto the `SubagentStop` payload vocabulary.
 *
 * The two enums were never the same set: spawn reports
 * `pending | running | completed | failed | cancelled`, while
 * `SubagentStopPayload.status` admits `complete | partial | blocked | failed`.
 * Passing the raw value therefore emitted a status outside the declared union
 * on every spawn — invisible because `HookRegistry.dispatch` did not tie an
 * event to its payload type until T12071.
 *
 * `pending`/`running` map to `partial` (the subagent was launched but has not
 * reported a terminal state) and `cancelled` to `blocked` (terminal, but not a
 * completion and not an error).
 *
 * @param status - the spawn adapter's status.
 * @returns the equivalent SubagentStop status.
 *
 * @task T12071
 */
export function toSubagentStopStatus(
  status: SpawnResult['status'] | undefined,
): 'complete' | 'partial' | 'blocked' | 'failed' {
  switch (status) {
    case 'completed':
      return 'complete';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'blocked';
    default:
      return 'partial';
  }
}

/**
 * The cleanup `createWorktree` already ran for a worktree its failed call
 * freshly created (T12506). It runs there, while the per-task lock is still
 * held: once the lock is released a concurrent re-spawn may own the path, so
 * a failed provision is never cleaned up from here (T14407). Every other
 * failure, including every lock error, carries none and left the existing
 * worktree untouched.
 *
 * @param err - The error thrown by `spawnWorktree` / `createWorktree`.
 * @returns The cleanup outcome, or `undefined` when no worktree was created.
 * @task T14407
 */
function failedProvisionCleanup(err: unknown): Omit<TimeoutCleanupResult, 'elapsedMs'> | undefined {
  const cleanup = (err as Partial<CreateWorktreeFailure> | null)?.cleanup;
  if (!cleanup) return undefined;
  return {
    attempted: true,
    worktreeRemoved: cleanup.worktreeRemoved,
    branchDeleted: cleanup.branchDeleted,
    ...(cleanup.error !== undefined ? { error: cleanup.error } : {}),
  };
}

/**
 * Remove the worktree a timed-out spawn created, through
 * `disposeOwnedWorktree`: nothing is removed unless, under the task lock's
 * mutex, the lock still carries the token this spawn acquired and the task's
 * checkout is the exact path and branch this spawn created (T14483). After a
 * supervisor timeout or a session abandonment a newer spawn of the same task
 * may own that checkout. The worktree also stays while `worktree.holdRemoval`
 * is on or it holds unsaved work (T16591). The branch is kept.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param taskId      - Task ID whose worktree is being cleaned up.
 * @param owned       - The exact worktree path and lock token this spawn created.
 * @returns Structured cleanup outcome.
 * @task T9545
 * @task T14483
 * @task T16591
 */
function runTimeoutCleanup(
  projectRoot: string,
  taskId: string,
  owned: OwnedSpawnWorktree,
): TimeoutCleanupResult {
  const startedAt = Date.now();
  const disposed = disposeOwnedWorktree({
    projectHash: owned.projectHash,
    taskId,
    worktreePath: owned.worktreePath,
    branch: owned.branch,
    lockToken: owned.lockToken,
    projectRoot,
    reason: 'spawn-timeout-cleanup',
  });
  const base = { branchDeleted: false, elapsedMs: Date.now() - startedAt };
  if (disposed.outcome === 'removed') return { ...base, attempted: true, worktreeRemoved: true };
  // The disposal only ran when lock, path and branch are this spawn's own.
  return disposed.disposal
    ? {
        ...base,
        attempted: true,
        worktreeRemoved: false,
        error: `Worktree kept: ${owned.worktreePath} (branch ${owned.branch}): ${disposed.reason}`,
      }
    : {
        ...base,
        attempted: false,
        worktreeRemoved: false,
        notOwned: true,
        error: `Cleanup skipped: ${disposed.reason}; nothing was removed`,
      };
}

/**
 * Race a promise against an `AbortSignal`. Resolves with the promise's value
 * when it settles first; rejects with a tagged "E_TIMEOUT" error when the
 * signal aborts first.
 *
 * The original promise is NOT cancelled — Node's stdlib does not propagate
 * cancellation into in-flight tasks. The supervisor wrapper relies on every
 * subprocess having its own `timeout` so the underlying child eventually
 * exits even after the parent has returned.
 *
 * @param promise   - The work to race.
 * @param signal    - Abort signal that fires on budget exhaustion.
 * @param stepName  - Step name embedded in the timeout error message.
 * @returns The work's resolved value.
 * @throws Error tagged `E_TIMEOUT` when `signal.aborted` fires first.
 * @task T9545
 */
async function raceAgainstAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  stepName: SpawnPipelineStep,
): Promise<T> {
  if (signal.aborted) {
    const err = new Error(
      `E_TIMEOUT: spawn pipeline step '${stepName}' aborted (budget ${SPAWN_BUDGET_MS}ms exceeded)`,
    );
    (err as Error & { code?: string }).code = 'E_TIMEOUT';
    throw err;
  }

  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      const err = new Error(
        `E_TIMEOUT: spawn pipeline step '${stepName}' aborted (budget ${SPAWN_BUDGET_MS}ms exceeded)`,
      );
      (err as Error & { code?: string }).code = 'E_TIMEOUT';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/**
 * Run the lint-changesets hygiene gate.
 *
 * Executes `node scripts/lint-changesets.mjs` from the project root.
 * Returns `ok: true` when the linter exits 0 (or when the script is absent,
 * so the gate is non-blocking in non-monorepo contexts).
 * Returns `ok: false` with the captured stderr when the linter exits non-zero.
 *
 * @param projectRoot - Absolute path to the project root.
 * @returns Gate result with ok flag and optional error output.
 * @task T10448
 */
export function runLintChangesets(projectRoot: string): { ok: boolean; error?: string } {
  const scriptPath = join(projectRoot, 'scripts', 'lint-changesets.mjs');

  if (!existsSync(scriptPath)) {
    // Non-monorepo context — gate is a no-op so spawn isn't blocked.
    return { ok: true };
  }

  try {
    execFileSync(process.execPath, [scriptPath], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true };
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && 'stderr' in err
        ? String((err as { stderr?: string }).stderr)
        : '';
    const stdout =
      err && typeof err === 'object' && 'stdout' in err
        ? String((err as { stdout?: string }).stdout)
        : '';
    const message = stderr || stdout || (err instanceof Error ? err.message : String(err));
    return { ok: false, error: message };
  }
}

// ---------------------------------------------------------------------------
// Worktree hooks loader — best-effort, never throws
// ---------------------------------------------------------------------------

/**
 * Load declarative worktree hooks from `.cleo/worktree-hooks.json`.
 * Returns an empty array when the file is absent or malformed.
 */
async function loadWorktreeHooks(projectRoot: string): Promise<WorktreeHook[]> {
  try {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const hooksPath = join(projectRoot, '.cleo', 'worktree-hooks.json');
    const raw = readFileSync(hooksPath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed as WorktreeHook[];
    }
  } catch {
    // Absent or malformed — graceful degradation.
  }
  return [];
}

// ---------------------------------------------------------------------------
// CANT body substitution (T1238)
// ---------------------------------------------------------------------------

/**
 * Diagnostics payload returned by {@link applyCantBodySubstitution}.
 *
 * Surfaced in `orchestrate.spawn.execute` results under
 * `data.meta.templateSubstitution` so CI and audit pipelines can detect
 * template drift (missing vars as project-context.json evolves).
 *
 * @task T1238
 */
interface CantBodySubstitutionResult {
  /** `true` when at least one variable was resolved. */
  applied: boolean;
  /** Number of variables successfully resolved. */
  resolvedCount: number;
  /** Variables referenced but unresolved (lenient mode). */
  missing: string[];
  /** `true` when `.cleo/project-context.json` was loaded and parsed. */
  projectContextLoaded: boolean;
  /** Diagnostic reason when substitution did not run (no cant path, read error). */
  reason?: string;
  /**
   * Resolved CANT agent body to embed in the spawn prompt. `null` when
   * substitution was skipped (no agent file, IO error, no template vars).
   */
  resolvedBody: string | null;
}

/**
 * Apply T1238 mustache `{{var}}` substitution to the resolved CANT agent body.
 *
 * This is the integration hook for the spawn-time substitution contract: the
 * orchestrate engine calls it AFTER `composeSpawnPayload` has resolved the
 * agent from the 4-tier registry and BEFORE the adapter receives the spawn
 * prompt. Failures degrade to a no-op so the spawn path remains resilient.
 *
 * @param payload - Spawn payload produced by `composeSpawnForTask`.
 * @param cwd - Project root for resolving `.cleo/project-context.json`.
 * @param ctx - Session-scoped context injected into the resolver.
 * @returns Diagnostic envelope with resolved body + missing-var report.
 * @task T1238
 */
async function applyCantBodySubstitution(
  payload: SpawnPayload,
  cwd: string,
  ctx: { taskId: string; sessionId: string | null; protocol: string },
): Promise<CantBodySubstitutionResult> {
  const empty: CantBodySubstitutionResult = {
    applied: false,
    resolvedCount: 0,
    missing: [],
    projectContextLoaded: false,
    resolvedBody: null,
  };

  const cantPath = payload.resolvedAgent?.cantPath;
  if (!cantPath) {
    return { ...empty, reason: 'resolved agent has no cantPath' };
  }

  const [{ existsSync, readFileSync }] = await Promise.all([import('node:fs')]);

  if (!existsSync(cantPath)) {
    return { ...empty, reason: `cant file not found at ${cantPath}` };
  }

  let body: string;
  try {
    body = readFileSync(cantPath, 'utf-8');
  } catch (err) {
    return {
      ...empty,
      reason: `Failed to read cant body: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const sessionContext: Record<string, unknown> = {
    taskId: ctx.taskId,
    sessionId: ctx.sessionId,
    protocol: ctx.protocol,
    agentId: payload.agentId,
    role: payload.role,
    tier: payload.tier,
    harnessHint: payload.harnessHint,
  };
  if (payload.taskId) sessionContext.spawnTaskId = payload.taskId;

  const result = substituteCantAgentBody(body, {
    projectRoot: cwd,
    sessionContext,
    env: process.env,
    options: { strict: false, warnMissing: false },
  });

  return {
    applied: result.resolved.length > 0,
    resolvedCount: result.resolved.length,
    missing: result.missing,
    projectContextLoaded: result.projectContextLoaded,
    resolvedBody: result.text,
  };
}

// ---------------------------------------------------------------------------
// Spawn composer helper (shared by orchestrateSpawn + orchestrateSpawnExecute)
// ---------------------------------------------------------------------------

/**
 * Bind a spawned worker's worktree to its session (T14869), so its `cleo`
 * calls from there resolve that session with no per-call env. Best-effort:
 * a failure leaves the env override the prompt documents.
 *
 * @param worktreePath - The worker's worktree.
 * @param sessionId - The worker's own session.
 * @param projectRoot - Project root.
 */
async function bindSpawnWorktree(
  worktreePath: string,
  sessionId: string,
  projectRoot: string,
): Promise<void> {
  try {
    await bindWorktreeToSession(worktreePath, sessionId, projectRoot);
  } catch (err) {
    getLogger('engine:orchestrate').warn(
      { worktreePath, sessionId, err: err instanceof Error ? err.message : String(err) },
      'worktree session binding failed; the worker needs CLEO_SESSION_ID',
    );
  }
}

/**
 * The MCP servers a task's worker loads (T15065): {@link DEFAULT_WORKER_MCP_SERVERS}
 * plus each server the task names with an `mcp:<server>` label, deduplicated.
 *
 * @param labels - The task's labels.
 * @returns Server names, the defaults first.
 * @example
 * ```ts
 * workerMcpServers(['perf', 'mcp:playwright']); // ['mbx', 'playwright']
 * ```
 * @task T15065
 */
export function workerMcpServers(labels: readonly string[] | undefined): string[] {
  const extra = (labels ?? [])
    .filter((label) => label.startsWith(WORKER_MCP_LABEL_PREFIX))
    .map((label) => label.slice(WORKER_MCP_LABEL_PREFIX.length).trim())
    .filter((name) => name.length > 0);
  return [...new Set([...DEFAULT_WORKER_MCP_SERVERS, ...extra])];
}

/** Harnesses that read a server selection from the worktree they run in (T15081). */
const WORKTREE_MCP_HARNESSES = ['claude-code', 'codex'] as const;

/**
 * Write the task's MCP profile into a worktree `cleo orchestrate spawn` made (T15081). That
 * verb starts nothing itself: Orca, a harness or a person starts the worker there, so the
 * profile is written for each harness that reads one. A failure is reported, never thrown.
 */
async function writeWorktreeMcp(
  prepare: NonNullable<OrcaRoutingAdapter['prepareWorkerMcp']>,
  worktreePath: string,
  labels: readonly string[] | undefined,
): Promise<Record<string, WorkerMcpReport>> {
  const reports: Record<string, WorkerMcpReport> = {};
  for (const harness of WORKTREE_MCP_HARNESSES) {
    try {
      reports[harness] = await prepare(harness, worktreePath, workerMcpServers(labels));
    } catch (err) {
      reports[harness] = {
        servers: [],
        missing: [],
        applied: false,
        warning: `MCP profile not written, the worker loads every configured server: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return reports;
}

/**
 * Compose a spawn payload through {@link composeSpawnPayload} with a task-id
 * lookup shortcut.
 *
 * Centralizes the composer invocation used by both {@link orchestrateSpawn}
 * and {@link orchestrateSpawnExecute} so every spawn emit path in the engine
 * routes through the same canonical composer.
 *
 * @param taskId         - Task to render the spawn for.
 * @param root           - Absolute project root.
 * @param options        - Composer overrides (tier, sessionId, role, …).
 * @returns Full {@link SpawnPayload} envelope with atomicity + meta surfaced.
 * @task T932
 */
export async function composeSpawnForTask(
  taskId: string,
  root: string,
  options: {
    tier?: 0 | 1 | 2;
    sessionId?: string | null;
    workerSession?: SpawnWorkerSession;
    coordinatorSessionId?: string | null;
    role?: AgentSpawnCapability;
    protocol?: string;
    /** Portable prompt composition when execution may rotate harnesses. */
    harnessHint?: HarnessHint;
    skipAtomicityCheck?: boolean;
    /** Compose only the atomicity verdict's inputs (T14552); the prompt is not for dispatch. */
    verdictOnly?: boolean;
    /** Pre-provisioned worktree path — emits Worktree Setup section (T1140). */
    worktreePath?: string;
    /** Branch name for the worktree (T1140). */
    worktreeBranch?: string;
    /** AgentMBX mailbox of the spawning lead, printed in the prompt (T13943). */
    leadMailbox?: string;
    /** Mailbox the worker claims, printed in the prompt (T14884). */
    workerMailbox?: string;
    /** Persistent role the agent is started as (T16374). */
    persistentRole?: string;
    /** CLEO records this worker, so its prompt asks for no report by mail (T16372). */
    workerRecorded?: boolean;
    /**
     * Glob patterns excluded from the worktree (T9226). When set, a
     * `## Worktree Scope` section is injected into the spawn prompt.
     *
     * @task T9226
     */
    spawnCloneExclude?: readonly string[];
    /** T14775 AC3 — approved `--local-only` opt-out; the prompt tells the worker not to publish. */
    localOnly?: { reason: string };
    /**
     * T9214 / T10430 atomicity waiver. When `'orchestrator-defer'`, flows
     * through to {@link composeSpawnPayload}'s `scope` option so the worker
     * file-scope gate records an auditable `atomicity_waiver` rather than
     * rejecting the spawn with `E_ATOMICITY_NO_SCOPE`. Distinct from
     * `spawnCloneExclude` (worktree-tree filter) — this governs the
     * file-scope gate only.
     *
     * @task T9214
     * @task T10430
     */
    atomicityScope?: 'orchestrator-defer';
  } = {},
): Promise<SpawnPayload> {
  return composeTaskPrompt(taskId, root, options);
}

// Only an internal caller can reuse the destination it just verified.
async function composeTaskPrompt(
  taskId: string,
  root: string,
  options: NonNullable<Parameters<typeof composeSpawnForTask>[2]>,
  verifiedLead?: string,
): Promise<SpawnPayload> {
  const accessor = await getTaskAccessor(root);
  const task = await accessor.loadSingleTask(taskId);
  if (!task) {
    throw new Error(`Task ${taskId} not found`);
  }

  // T1014: Auto-promote epics to lead role so atomicity file-scope check is
  // bypassed. Epics coordinate atomic workers — they are inherently broad in
  // scope and must not be blocked by the worker file-scope gate.
  const inferredRole: AgentSpawnCapability | undefined =
    options.role ?? (task.type === 'epic' ? 'lead' : undefined);

  // T892: When no explicit tier is supplied, apply the auto-tier heuristics
  // (role matrix + size/type/label overrides) instead of the default role-only
  // mapping. Callers that pass an explicit tier always win.
  const effectiveTier: 0 | 1 | 2 | undefined =
    options.tier !== undefined
      ? options.tier
      : resolveEffectiveTier(task, inferredRole ?? 'worker', undefined);

  // Verdict-only prechecks have no report destination and omit the explicit dispatch mailbox.
  const leadMailbox = options.verdictOnly
    ? undefined
    : (verifiedLead ?? (await resolveLeadMailbox(root, options.leadMailbox)));
  const db = await openAgentRegistryDbForComposer();
  try {
    return await composeSpawnPayload(db, task, {
      tier: effectiveTier,
      projectRoot: root,
      sessionId: options.sessionId ?? null,
      workerSession: options.workerSession,
      coordinatorSessionId: options.coordinatorSessionId,
      role: inferredRole,
      protocol: options.protocol,
      harnessHint: options.harnessHint,
      pipelineStageSource: await getTaskPipelineStageSource(task, accessor),
      skipAtomicityCheck: options.skipAtomicityCheck ?? false,
      ...(options.verdictOnly ? { verdictOnly: true } : {}),
      worktreePath: options.worktreePath,
      worktreeBranch: options.worktreeBranch,
      ...(leadMailbox
        ? { leadMailbox, explicitLeadMailbox: options.leadMailbox !== undefined }
        : {}),
      ...(options.workerMailbox && !options.verdictOnly
        ? { workerMailbox: options.workerMailbox }
        : {}),
      ...(options.persistentRole ? { persistentRole: options.persistentRole } : {}),
      ...(options.workerRecorded ? { workerRecorded: true } : {}),
      spawnCloneExclude: options.spawnCloneExclude,
      ...(options.localOnly ? { localOnly: options.localOnly } : {}),
      // T10430 — pass the atomicity waiver into the composer. When set to
      // 'orchestrator-defer', checkAtomicity grants the spawn for a worker
      // without declared files and stamps atomicity_waiver in the result.
      ...(options.atomicityScope ? { scope: options.atomicityScope } : {}),
    });
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Public orchestrate spawn operations
// ---------------------------------------------------------------------------

/**
 * The `E_ATOMICITY_*` envelope for a spawn the worker file-scope gate refused,
 * with the full verdict in `error.details.atomicity`.
 *
 * @param taskId - The refused task.
 * @param payload - The composed payload carrying the verdict.
 * @returns The error envelope.
 * @task T13510
 */
function atomicityRefusal(taskId: string, payload: SpawnPayload): EngineResult {
  return engineError(
    payload.atomicity.code ?? 'E_ATOMICITY_VIOLATION',
    payload.atomicity.message ?? 'Atomicity gate rejected spawn',
    {
      details: { taskId, atomicity: payload.atomicity, meta: payload.meta },
      fix: payload.atomicity.fixHint,
    },
  );
}

/**
 * orchestrate.spawn.select - Select best provider for spawn based on required capabilities
 *
 * @param capabilities - Required harness capabilities to filter providers.
 * @param _projectRoot - Optional project root path (unused but kept for API parity).
 * @returns Engine result with provider selection data.
 * @task T5236
 */
export async function orchestrateSpawnSelectProvider(
  capabilities: HarnessSpawnCapability[],
  _projectRoot?: string,
): Promise<EngineResult> {
  return selectHarnessSpawnProvider(capabilities);
}

/**
 * Options accepted by {@link orchestrateSpawnExecute} that go beyond the
 * primitive positional args. Currently used by T9548 to thread the auto-merge
 * toggle through without breaking the existing 5-arg signature.
 *
 * @task T9548
 */
export interface OrchestrateSpawnExecuteOpts {
  /** T14805 — bypass the per-lane session cap and the load queue; the reason is audited. */
  laneOverride?: { reason: string };
  /** Host execution port supplied by product dispatch; absence preserves native SDK behavior. */
  orca?: OrcaRoutingAdapter;
  /** Exact account constraints refuse on Orca; its public launch API cannot enforce them. */
  accountId?: string;
  /**
   * When `true` (default), auto-invoke {@link completeWorktreeForTask} after
   * a successful worker spawn returns. Idempotent — re-running on an already
   * completed worktree is a no-op. Set to `false` to skip the auto-merge step
   * (e.g. when the orchestrator wants to inspect the worktree before
   * integration, or for `--no-auto-complete` flows).
   *
   * @default true
   */
  autoComplete?: boolean;
  /**
   * T14046 — create the task branch from this ref instead of HEAD, as
   * `cleo orchestrate spawn --base` does (T14027). With it, a provisioning
   * failure refuses the spawn instead of running the agent unisolated in the
   * project root.
   */
  baseRef?: string;
  /**
   * T14359 — AgentMBX mailbox of the spawning lead: printed in the worker's
   * prompt and stored on its worker record.
   */
  leadMailbox?: string;
  /**
   * T16849 — the background runner starts this worker: it settles the end itself, and a start
   * that could not be repaired after a crash is refused. `wanted` is asked again before the record,
   * because making the worktree takes time. `admit` is asked before the gate opens; its answer is
   * called once the process is through, and until then an `off` waits. `null` starts nobody.
   */
  byRunner?: {
    switchedOnAt: string;
    /** What this worker may use at most (T16869). */
    maxUsd: number;
    maxMinutes: number;
    wanted: () => Promise<boolean>;
    admit: () => Promise<(() => Promise<void>) | null>;
  };
  /** T16853 — wait for the end of a worker that runs on this task, instead of a refusal. */
  waitForWorker?: {
    /** Called once with the worker it waits for. */
    onWait?: (worker: WorkerRecord) => void;
    /** Called when the worker still runs after the longest wait; the start then refuses. */
    onLimit?: () => void;
  };
  /**
   * T16374 — start a persistent agent under this role name. Without it a worker is ephemeral and
   * named after its task. A label only: the agent runs with a worker's rights either way.
   */
  role?: string;
  /**
   * T14363 — spawn the agent as a no-hands lead (`cleo orchestrate lead`).
   * The spawn context carries {@link LeadSpawnOptions.deniedTools}, which the
   * spawn bridge forwards only to a provider that enforces the strip (T14357).
   * A lead runs in the project root (it cannot write, so it needs no worktree),
   * gets no worker record, and is never auto-integrated.
   */
  lead?: LeadSpawnOptions;
  /**
   * T15383 — optional signing broker credentials held in memory by the
   * orchestrator/lead launcher so `orchestrateSpawnExecute` can register the
   * spawned child session and pass ONLY its own single-use bootstrap token.
   * Never forwarded into child env, JSON responses, argv, or logs.
   */
  signingBroker?: {
    readonly socketPath: string;
    readonly adminToken: string;
  };
}

/**
 * The stable code, optional repair, details and numeric exit code of a thrown coded refusal such
 * as `LeadToolsUnstrippedError`; `null` for any other throw.
 *
 * @param error - What the spawn threw.
 * @returns The code, optional exit code, repair command and details, or `null`.
 * @task T14363
 */
function codedError(
  error: unknown,
): Pick<EngineErrorPayload, 'code' | 'exitCode' | 'fix' | 'details'> | null {
  if (!(error instanceof Error) || !('code' in error)) return null;
  const { code } = error;
  if (typeof code !== 'string' || !code.startsWith('E_')) return null;
  const exitCode = 'exitCode' in error ? error.exitCode : undefined;
  const fix = 'fix' in error ? error.fix : undefined;
  const details = 'details' in error ? error.details : undefined;
  return {
    code,
    ...(typeof exitCode === 'number' ? { exitCode } : {}),
    ...(typeof fix === 'string' ? { fix } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

function spawnExecutionError(error: unknown): EngineResult {
  // T14490 — a thrown CleoError keeps its own code name, exit code and fix.
  // The custody read opens the store before adapter preflight, so a store
  // refusal (E_STORE_RESTORING, E_WORKTREE_BUILD_SCHEMA) reaches this catch:
  // it must not collapse to E_SPAWN_FAILED with its fix dropped.
  if (error instanceof CleoError) return cleoErrorToEngineResult(error);
  // T14363 — keep a coded refusal's own code (e.g. E_LEAD_TOOLS_UNSTRIPPED).
  const coded = codedError(error);
  // @sync-invariant none:local-only the spawn threw before an agent ran; the finally hands the claim back
  return {
    success: false,
    error: {
      code: coded?.code ?? 'E_SPAWN_FAILED',
      message: error instanceof Error ? error.message : 'Unknown spawn error',
      exitCode: coded?.exitCode ?? 60,
      ...(coded?.fix ? { fix: coded.fix } : {}),
      ...(coded?.details !== undefined ? { details: coded.details } : {}),
    },
  };
}

/**
 * How {@link orchestrateSpawnExecute} spawns a lead (T14363).
 *
 * @task T14363
 */
export interface LeadSpawnOptions {
  /** Tools removed from the lead; normally `LEAD_DENIED_TOOLS`. */
  readonly deniedTools: readonly LeadDeniedTool[];
  /**
   * Provider session id the lead runs under (`options.leadSessionId` on the
   * spawn context), used to verify its mailbox after the provider starts.
   */
  readonly sessionId?: string;
  /** Interactive (the caller's terminal) or detached. @defaultValue 'interactive' */
  readonly mode?: LeadMode;
  /** Mode-specific instructions appended to the lead's prompt. */
  readonly promptAppendix?: string;
  /**
   * Called once the lead is admitted, before its first model turn
   * (a native interactive lead's spawn only returns when it exits). A throw refuses
   * the spawn. `cleo orchestrate lead` records the intended mailbox here;
   * the running provider registers or claims it through its own MCP tools.
   */
  readonly onAdmitted?: (lead: {
    readonly cleoSessionId: string;
    readonly agentId: string | null;
    /** Verified Orca owner terminal, persisted before the startup gate opens. */
    readonly terminal?: OrcaLeadTerminal;
  }) => Promise<void>;
  /** Called with the lead process's pid once the provider started it. */
  readonly onStarted?: (pid: number) => void;
}

/**
 * orchestrate.spawn.execute - Execute spawn for a task using adapter registry
 *
 * T9548 — after a successful spawn returns, the function auto-invokes
 * {@link completeWorktreeForTask} so the worker's worktree is merged
 * (`git merge --no-ff` per ADR-062) back into the project default branch
 * and pruned. The behaviour is idempotent and can be disabled by passing
 * `autoComplete: false` in {@link OrchestrateSpawnExecuteOpts}.
 * A supplied Orca port selects supervised execution only after local context
 * verification; those launches retain custody and never integrate at spawn.
 *
 * @param taskId - Task to spawn.
 * @param adapterId - Optional adapter id to use. Auto-selects if not provided.
 * @param protocolType - Optional protocol type override.
 * @param projectRoot - Optional project root path.
 * @param tier - Optional spawn tier (0=worker, 1=lead, 2=orchestrator).
 * @param opts - Optional behaviour overrides (T9548 auto-complete toggle).
 * @returns Engine result with spawn execution data.
 * @task T5236
 * @task T9548
 */
export async function orchestrateSpawnExecute(
  taskId: string,
  adapterId?: string,
  protocolType?: string,
  projectRoot?: string,
  tier?: 0 | 1 | 2,
  opts: OrchestrateSpawnExecuteOpts = {},
): Promise<EngineResult> {
  const cwd = getProjectRoot(projectRoot);
  let unlock = async (): Promise<void> => undefined;
  try {
    const custodyBudget = new AbortController();
    const custodyTimer = setTimeout(() => custodyBudget.abort(), SPAWN_BUDGET_MS);
    const external = await raceAgainstAbort(
      findOrcaWorker(taskId, cwd),
      custodyBudget.signal,
      'validate-readiness',
    ).finally(() => clearTimeout(custodyTimer));
    if (external) return orcaCustodyRefusal(external);
    if (opts.waitForWorker && !(await waitForTaskWorker(taskId, cwd, opts.waitForWorker)))
      opts.waitForWorker.onLimit?.();
    // A lead holds no worker record, and runs beside the workers of its epic.
    if (opts.lead === undefined) unlock = await lockTaskStart(taskId, cwd);
  } catch (error) {
    return spawnExecutionError(error);
  }
  try {
    return await executeSpawn(taskId, adapterId, protocolType, cwd, tier, opts);
  } finally {
    await unlock().catch(() => undefined);
  }
}

/**
 * Why the background runner does not use an adapter.
 *
 * @param adapterId - The adapter.
 * @returns The sentence for the refusal.
 * @task T16849
 */
export function startGateRefusal(adapterId: string): string {
  return `The background runner does not start workers with ${adapterId}: it cannot hold a new process until it is on record, so a start that is cut off could run twice.`;
}

/** Age after which the start lock of a killed process is free again. */
const START_LOCK_STALE_MS = 60_000;

/**
 * Let one start of a task run at a time (T16853). Two starts by one lead share the worktree lock
 * and the session, so the loser would otherwise give back what the winner uses. The record in
 * the store still decides when this lock cannot be written.
 */
async function lockTaskStart(taskId: string, root: string): Promise<() => Promise<void>> {
  const file = join(root, '.cleo', `spawn-start.${taskId}`);
  try {
    return await acquireLock(file, {
      retries: 0,
      stale: START_LOCK_STALE_MS,
      onCompromised: () => undefined,
    });
  } catch (err) {
    const cause = err instanceof Error ? (err.cause as { code?: string } | undefined) : undefined;
    if (cause?.code !== 'ELOCKED') return async () => undefined;
    // @sync-invariant none:local-only another process of this device starts the task; nothing is written
    throw new CleoError(ExitCode.TASK_CLAIMED, `Another start of ${taskId} is under way.`, {
      fix: `Wait for it, then read cleo orchestrate status. If that start was killed, try again after ${START_LOCK_STALE_MS / 1000} seconds.`,
      details: { field: 'taskId', taskId },
    });
  }
}

/**
 * Why the background runner does not use an adapter that cannot limit a worker's cost.
 *
 * @param adapterId - The adapter.
 * @returns The sentence for the refusal.
 * @task T16869
 */
export function workerLimitsRefusal(adapterId: string): string {
  return `The background runner does not start workers with ${adapterId}: CLEO cannot give it a dollar limit, so nobody could say what a worker costs at most.`;
}

/** {@link orchestrateSpawnExecute} once the start of the task is its own. */
async function executeSpawn(
  taskId: string,
  adapterId: string | undefined,
  protocolType: string | undefined,
  cwd: string,
  tier: 0 | 1 | 2 | undefined,
  opts: OrchestrateSpawnExecuteOpts,
): Promise<EngineResult> {
  // T14363: a lead does no work of its own, so there is nothing to integrate.
  const autoComplete = opts.lead === undefined && (opts.autoComplete ?? true);
  let verifiedLead: string | undefined;
  try {
    if (opts.lead === undefined) await settleTaskWorkers(taskId, cwd);
    verifiedLead = opts.leadMailbox ? await resolveLeadMailbox(cwd, opts.leadMailbox) : undefined;
    if (opts.role !== undefined) {
      const { refuseNamedRole } = await import('./named-role.js');
      const refusal = await refuseNamedRole(cwd, opts.role);
      if (refusal) return refusal;
    }
  } catch (error) {
    return spawnExecutionError(error);
  }

  // T12000 (Never-OOM): acquire an `agent-session` grant BEFORE any worktree or
  // process is provisioned, so a denial under memory pressure leaves NO partial
  // artifacts behind — the orchestrator gets a structured, retryable deferral
  // (treat like a lifecycle gate: wait `retryAfterMs`, re-spawn). Pass-through
  // in `off` mode and on idle hosts, so single spawns are never spuriously
  // blocked; under pressure it serialises the provisioning bursts that drive
  // the OOM. The grant is held for the provisioning + dispatch window and
  // released in the `finally` (point-in-time admission; lifetime process-group
  // ownership is the supervisor-mode backend's job, T11998).
  // Fail open (#1777 R8-1): a governor that can't write its state (sandboxed or
  // read-only CLEO home) spawns ungated instead of deferring forever.
  // T14227, T14283: the project's resources.agentSession.maxSessions.
  const budgetConfig = await agentSessionBudgetConfig(cwd);
  const { admission: admit, ungoverned } = await admitFailOpen('agent-session', () =>
    governor.tryAcquire('agent-session', budgetConfig),
  );
  if (ungoverned !== null) {
    getLogger('engine:orchestrate').warn(
      { taskId, ...ungoverned },
      'agent-session admission skipped: governor state is not writable; spawning ungated',
    );
  }
  if (admit.deferred) {
    return engineError(RESOURCE_DEFERRED_CODE, admit.reason, {
      exitCode: 75,
      details: { class: admit.class, retryAfterMs: admit.retryAfterMs, taskId },
    });
  }

  // T12506 — the per-task worktree lock this call took. Released in `finally`
  // unless the adapter left the agent running (then the agent owns it).
  let execLock: { projectHash: string; token: string } | undefined;
  let keepExecLock = false;
  /** T16591 — the worktree this spawn provisioned, named when the spawn fails. */
  let execWorktree: KeptSpawnWorktree | undefined;
  /** T12502 — the task claim + session this spawn took; undone unless dispatched. */
  let execClaim: SpawnSessionClaimed | undefined;
  let dispatched = false;
  /** T14359 — worker record written before spawn; a lead has none. */
  let pendingWorker: WorkerRecord | null = null;
  /** T16855 — folder of this start's gate; the adapter is through with it when its spawn returns. */
  let gateDir: string | undefined;
  /** T14805 — the lane slot this spawn reserved, and whether a running worker still needs it. */
  let execReservation: string | null = null;
  let execLane: LaneSpawnState | null = null;
  let keepExecReservation = false;
  try {
    const leadInOrca = opts.lead !== undefined && opts.orca?.hasContextHints() === true;
    if (leadInOrca && (!opts.orca?.startLead || (adapterId && adapterId !== 'claude-code'))) {
      // @sync-invariant none:input-shape only the guarded Claude Code terminal route can host an Orca lead
      return engineError(ORCA_LEAD_LAUNCH_REFUSAL.code, ORCA_LEAD_LAUNCH_REFUSAL.message, {
        exitCode: 63,
        fix: 'Use --adapter claude-code for the guarded Orca terminal route; keep orchestrate.leadWorker.v1 enabled.',
      });
    }
    // Lead terminals reuse the native provider's guard builder, never worker-start or account rotation.
    const orca = opts.lead === undefined ? await opts.orca?.discover(cwd) : null;
    if ((orca || leadInOrca) && opts.accountId !== undefined) {
      // @sync-invariant none:input-shape unsupported account placement cannot silently become the host's active account
      return engineError(
        'E_ORCA_ACCOUNT_UNSUPPORTED',
        'Exact per-worker account placement is unavailable.',
        {
          exitCode: 63,
          fix: 'Omit the account constraint to use Orca’s active account for an agent in orchestrate.orca.agents.',
        },
      );
    }
    // Get spawn registry
    if (!orca) await initializeDefaultAdapters();

    // Find adapter
    let adapter: CLEOSpawnAdapter | undefined;
    if (!orca && (adapterId || leadInOrca)) {
      adapter = spawnRegistry.get(adapterId ?? 'claude-code');
    } else if (!orca) {
      // Auto-select first capable adapter
      const capable = await spawnRegistry.listSpawnCapable();
      adapter = capable[0];
    }

    if (!orca && !adapter) {
      return {
        success: false,
        error: {
          code: 'E_SPAWN_NO_ADAPTER',
          message: 'No spawn adapter available for this provider',
          fix: await getSpawnAdapterFix(),
          exitCode: 60,
        },
      };
    }

    // Verify provider supports subagents using providerSupportsById
    const { providerSupportsById } = await import('@cleocode/caamp');
    if (adapter && !providerSupportsById(adapter.providerId, 'spawn.supportsSubagents')) {
      return {
        success: false,
        error: {
          code: 'E_SPAWN_CAPABILITY_UNSUPPORTED',
          message: `Provider ${adapter.providerId} does not support spawning subagents`,
          exitCode: 60,
        },
      };
    }

    // Route the spawn through the canonical composer (T932). This activates
    // atomicity, harness dedup, resolved-agent metadata, and traceability
    // meta — all returned in a single SpawnPayload envelope.
    //
    // T11343 — allocate the spawned task's OWN per-agent session (not the
    // orchestrator's) and inject it into the isolation shell below. See
    // orchestrateSpawn for the full rationale. T12500 — no fallback: a failed
    // allocation refuses the spawn with the REAL store error instead of handing
    // over the orchestrator's (newest active) session.
    // T14805 — the lane cap and load queue, after the custody, adapter and capability
    // refusals and before the task is claimed: an admitted spawn reserves its slot.
    const lane = await laneAdmit(taskId, cwd, opts.laneOverride);
    if ('refusal' in lane) return lane.refusal;
    execReservation = lane.reservation;
    execLane = lane.lane;

    const coordinatorSessionId = (await resolveBoundSession(cwd))?.session.id ?? null;
    const spawnSession = await requireSpawnSession(cwd, taskId);
    if (!spawnSession.ok) {
      return {
        success: false,
        error: {
          code: spawnSession.code,
          message: spawnSession.message,
          exitCode: spawnSession.exitCode,
          details: {
            ...spawnSession.details,
            taskId,
            cause: spawnSession.cause,
            fix: spawnSession.fix,
          },
        },
      };
    }
    execClaim = spawnSession;
    const activeSessionId = spawnSession.identity.sessionId;
    const spawnAgentId = spawnSession.identity.agentId;
    const workerSession: SpawnWorkerSession = {
      ...spawnSession.identity,
      role: opts.lead ? 'lead' : 'worker',
    };

    // T16360 — a worker gets a mailbox name of its own: its prompt says to claim it, and
    // the lead's start message opens it once the worker runs.
    // Without the records a follow-up only gets the next number.
    const records =
      opts.lead === undefined ? await listWorkerRecords(cwd, () => undefined).catch(() => []) : [];
    const plannedMailbox =
      opts.lead === undefined
        ? await planWorkerMailbox(taskId, {
            root: cwd,
            id: readDeclaredProjectIdentity(cwd)?.projectId,
            ...(opts.role ? { role: opts.role } : {}),
            ended: endedWorkerMailboxes(records, taskId),
          })
        : null;
    if (plannedMailbox?.taken) {
      // @sync-invariant none:local-only the claim this spawn took is handed back in `finally`
      return engineError(
        'E_AGENT_ROLE_HELD',
        `The mailbox ${plannedMailbox.name} of the role ${opts.role} cannot be used: ${plannedMailbox.taken}.`,
        {
          exitCode: 6,
          details: { taskId, role: opts.role, mailbox: plannedMailbox.name },
          fix: `Send the work to ${plannedMailbox.name}, or start under another --role.`,
        },
      );
    }
    const workerMailbox = plannedMailbox?.name;
    const earlierUses = records.filter((r) => workerMailbox && r.mailbox === workerMailbox).length;
    const mailStart = {
      projectRoot: cwd,
      mailbox: plannedMailbox,
      // Name and use are part of the key: a second worker can reuse the task's session, and a
      // follow-up the name.
      key: `cleo-worker-start:${activeSessionId}:${workerMailbox}${earlierUses ? `:${earlierUses + 1}` : ''}`,
      ...(opts.role ? { role: opts.role } : {}),
    };
    let payload = await composeTaskPrompt(
      taskId,
      cwd,
      {
        tier,
        sessionId: activeSessionId,
        workerSession,
        coordinatorSessionId,
        protocol: protocolType,
        ...(orca ? { harnessHint: 'generic' as const } : {}),
        ...(opts.leadMailbox ? { leadMailbox: opts.leadMailbox } : {}),
        ...(workerMailbox ? { workerMailbox } : {}),
        ...(opts.role ? { persistentRole: opts.role } : {}),
        // T14363 — a lead is told it is one: the ct-lead excerpt and dispatch rules load.
        ...(opts.lead !== undefined ? { role: 'lead' as const } : { workerRecorded: true }),
      },
      verifiedLead,
    );

    // Atomicity violations short-circuit the spawn so the adapter never sees
    // a rejected payload. Full verdict is preserved under `error.details`.
    if (!payload.atomicity.allowed) {
      return {
        success: false,
        error: {
          code: payload.atomicity.code ?? 'E_ATOMICITY_VIOLATION',
          message: payload.atomicity.message ?? 'Atomicity gate rejected spawn',
          exitCode: 69,
          details: {
            taskId,
            atomicity: payload.atomicity,
            meta: payload.meta,
            fix: payload.atomicity.fixHint,
          },
        },
      };
    }

    // Build CLEO spawn context from core spawn payload
    const { getSpawnCapableProviders } = await import('@cleocode/caamp');
    const providers = getSpawnCapableProviders();
    const provider = adapter
      ? providers.find((p: { id: string }) => p.id === adapter.providerId)
      : undefined;

    if (adapter && !provider) {
      return {
        success: false,
        error: {
          code: 'E_SPAWN_NO_PROVIDER',
          message: `Provider ${adapter.providerId} not found`,
          fix: await getSpawnAdapterFix(),
          exitCode: 60,
        },
      };
    }

    // T1238 — Apply mustache `{{var}}` substitution to the resolved CANT
    // agent body BEFORE it becomes part of the spawn prompt. The substitution
    // engine loads `.cleo/project-context.json` (via core paths) and merges
    // it with the orchestrator's session context; bindings are left empty
    // for now (T891 will thread classifier-produced overrides here).
    //
    // Best-effort: missing agent file / unresolved variables degrade to a
    // lenient substitution — the original prompt still flows to the adapter
    // and the diagnostics are surfaced under `data.meta.templateSubstitution`.
    const templateSubstitution = await applyCantBodySubstitution(payload, cwd, {
      taskId,
      sessionId: activeSessionId,
      protocol: protocolType ?? payload.meta.protocol,
    });

    // The raw prompt from the composer is passed to the adapter unchanged.
    // CANT bundle compilation, mental model injection, and identity bootstrap
    // are all handled inside buildCantEnrichedPrompt() at the adapter layer
    // (packages/adapters/src/cant-context.ts). When a resolved CANT agent
    // body was substituted (T1238), it is prepended to the composer prompt
    // so subagents receive the fully-resolved template alongside the
    // standard spawn context.
    // T1759 — Worktree provisioning + centralized isolation.
    //
    // Provision a worktree for the task so the agent runs in its own isolated
    // branch. On success, `provisionIsolatedShell` computes the authoritative
    // cwd, env-var block, and preamble from the single source of truth.
    // T14358 — `resolveIsolation` decides what a failure means: with
    // `orchestrate.leadWorker.v1` on (or a `--base` asked for) the spawn is
    // refused; otherwise it falls back to the project root without isolation.
    let agentWorkingDirectory = cwd;
    const spawnRole = opts.lead ? 'lead' : 'worker';
    const { getInProcessSigningBroker } = await import('../identity/signing-broker.js');
    const inProcessBroker = getInProcessSigningBroker();
    const brokerSocket =
      opts.signingBroker?.socketPath ??
      process.env['CLEO_SIGNING_BROKER_SOCKET']?.trim() ??
      inProcessBroker?.socketPath;
    // T15383: admin capability comes ONLY from an explicit in-process handle
    // (lead host or warm daemon) — NEVER read from process.env! When running
    // inside a spawned lead, peer-credential ancestry authenticates the lead
    // to register child workers without any env token.
    const brokerAdminToken =
      opts.signingBroker?.adminToken ??
      (inProcessBroker && inProcessBroker.socketPath === brokerSocket
        ? inProcessBroker.adminToken
        : undefined);
    // T15383: zero bearer tokens in child env. Pass ONLY the broker socket
    // address (`CLEO_SIGNING_BROKER_SOCKET`), and scrub any stray legacy
    // bearer-token env vars defensively.
    const childSigningScrub: Record<string, string> = {};
    for (const secretKey of [
      'CLEO_SIGNING_ADMIN_TOKEN',
      'CLEO_SIGNING_TOKEN',
      'CLEO_SIGNING_BOOTSTRAP_TOKEN',
    ] as const) {
      if (process.env[secretKey] !== undefined) {
        childSigningScrub[secretKey] = '';
      }
    }
    const childSigningEnv: Record<string, string> = {
      ...childSigningScrub,
      ...(brokerSocket ? { CLEO_SIGNING_BROKER_SOCKET: brokerSocket } : {}),
    };
    const brokerRegistrationsByPid = new Map<number, Promise<void>>();
    const registerRootPidWithBroker = async (pid: number | null | undefined): Promise<void> => {
      if (!brokerSocket) return;
      if (!pid || !Number.isInteger(pid) || pid <= 0) {
        const { SigningBrokerError } = await import('../identity/signing-broker.js');
        // @sync-invariant none:local-only refuse unregistered spawn when broker is active
        throw new SigningBrokerError(
          'E_SIGNING_PEER_MISMATCH',
          `E_SIGNING_PEER_MISMATCH: spawned process for ${taskId} reported no valid root PID to register on the signing broker.`,
        );
      }
      const existing = brokerRegistrationsByPid.get(pid);
      if (existing) return existing;
      const promise = (async () => {
        const { registerSpawnSigningRoot } = await import('../identity/session-signing.js');
        // T15383: never swallow registration failures — a failed registration
        // must kill the gated child and fail the spawn.
        await registerSpawnSigningRoot({
          sessionId: activeSessionId,
          agentId: spawnAgentId,
          role: spawnRole,
          rootPid: pid,
          parentSessionId: coordinatorSessionId,
          projectRoot: cwd,
          socketPath: brokerSocket,
          adminToken: brokerAdminToken,
        });
      })();
      brokerRegistrationsByPid.set(pid, promise);
      return promise;
    };
    const extractOrcaWorkerPid = (receipt: string | null | undefined): number | null => {
      if (!receipt) return null;
      try {
        const parsed = JSON.parse(receipt) as {
          result?: {
            pid?: unknown;
            terminal?: { processId?: unknown; pid?: unknown };
            worker?: { processId?: unknown; pid?: unknown };
          };
        };
        const candidate =
          parsed.result?.terminal?.processId ??
          parsed.result?.terminal?.pid ??
          parsed.result?.worker?.processId ??
          parsed.result?.worker?.pid ??
          parsed.result?.pid;
        return typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0
          ? candidate
          : null;
      } catch {
        return null;
      }
    };
    let agentEnvOverride: Record<string, string> = {
      CLEO_SESSION_ID: activeSessionId,
      CLEO_AGENT_ID: spawnAgentId,
      CLEO_AGENT_ROLE: spawnRole,
      ...childSigningEnv,
    };
    const leadWorkerV1 = await isLeadWorkerV1Enabled(cwd);
    const provisionWorktree = async () => {
      const worktreeResult = await spawnWorktree(cwd, {
        taskId,
        holder: resolveSpawnLockHolder({ sessionId: activeSessionId, agentId: spawnAgentId }),
        // T13425 — an ended holder session releases the lock.
        sessionProbe: await resolveLockSessionProbe(cwd, taskId),
        ...(opts.baseRef !== undefined ? { baseRef: opts.baseRef } : {}),
      });
      auditWorktreeLockReclaim(cwd, taskId, worktreeResult.path, worktreeResult.lock);
      // T11343 — bind the spawned agent's OWN session + identity into the
      // isolation shell so `resolveSessionIdFromEnv()` returns the agent's
      // session, never the orchestrator's most-recent active row.
      const isolation = provisionIsolatedShell({
        worktreePath: worktreeResult.path,
        branch: worktreeResult.branch,
        role: 'worker',
        projectHash: worktreeResult.projectHash,
        ...(activeSessionId ? { sessionId: activeSessionId } : {}),
        ...(spawnAgentId ? { agentId: spawnAgentId } : {}),
      });
      return { worktreeResult, isolation };
    };
    // T14363: a lead cannot write, so it runs in the project root, unprovisioned.
    const isolationResolution =
      opts.lead !== undefined
        ? ({ kind: 'lead' } as const)
        : await resolveIsolation(provisionWorktree, {
            failClosed: Boolean(orca) || leadWorkerV1 || opts.baseRef !== undefined,
          });
    if (isolationResolution.kind === 'isolated') {
      const { worktreeResult, isolation } = isolationResolution.result;
      agentWorkingDirectory = isolation.cwd;
      execWorktree = { path: worktreeResult.path, branch: worktreeResult.branch };
      // T15383: strip any inherited signing secrets from isolation.env before
      // applying only this child's scrubbed + freshly minted signing env.
      const cleanIsolationEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(isolation.env)) {
        if (
          key === 'CLEO_SIGNING_ADMIN_TOKEN' ||
          key === 'CLEO_SIGNING_TOKEN' ||
          key === 'CLEO_SIGNING_BOOTSTRAP_TOKEN'
        ) {
          continue;
        }
        cleanIsolationEnv[key] = value;
      }
      agentEnvOverride = { ...cleanIsolationEnv, ...childSigningEnv };
      // T14869: the worker's calls from its worktree resolve its own session.
      await bindSpawnWorktree(worktreeResult.path, activeSessionId, cwd);
      if (worktreeResult.lock) {
        execLock = {
          projectHash: worktreeResult.projectHash,
          token: worktreeResult.lock.record.token,
        };
      }
      payload = await composeSpawnForTask(taskId, cwd, {
        tier,
        workerSession,
        coordinatorSessionId,
        protocol: protocolType,
        ...(orca ? { harnessHint: 'generic' as const } : {}),
        worktreePath: worktreeResult.path,
        worktreeBranch: worktreeResult.branch,
        ...(opts.leadMailbox ? { leadMailbox: opts.leadMailbox } : {}),
        ...(workerMailbox ? { workerMailbox } : {}),
        ...(opts.role ? { persistentRole: opts.role } : {}),
        workerRecorded: true,
      });
    } else if (isolationResolution.kind === 'refused') {
      const wtErr = isolationResolution.error;
      // T12506: a live holder owns this task's worktree. Degrading to the
      // project root would run a SECOND agent on the same task — refuse.
      if (isWorktreeLockedError(wtErr)) {
        return {
          success: false,
          error: {
            code: wtErr.code,
            message: wtErr.message,
            exitCode: wtErr.exitCode,
            details: { taskId, holder: wtErr.holder, lockPath: wtErr.lockPath, fix: wtErr.fix },
          },
        };
      }
      const refusalCode = (wtErr as { code?: unknown } | null)?.code;
      const code =
        typeof refusalCode === 'string' && refusalCode.startsWith('E_')
          ? refusalCode
          : 'E_WORKTREE_PROVISION_FAILED';
      const message = wtErr instanceof Error ? wtErr.message : String(wtErr);
      // T14396: like orchestrateSpawn, report the removal of a worktree THIS
      // call freshly created; any other failure left the worktree alone.
      const cleanup = failedProvisionCleanup(wtErr);
      const cleanupDetails = cleanup ? { cleanup } : {};
      // T14046: a bad --base ref or a worktree on another base. Running the
      // agent in the project root would ignore the base it was asked for.
      if (opts.baseRef !== undefined) {
        // @sync-invariant none:input-shape an unusable --base refuses; the finally hands the claim back
        return engineError(code, message, {
          details: { taskId, baseRef: opts.baseRef, ...cleanupDetails },
          fix: `Check that '${opts.baseRef}' resolves to a commit and that no worktree or branch for ${taskId} exists on another base.`,
        });
      }
      if (orca) {
        // @sync-invariant none:local-only a verified Orca context requires canonical isolation even with leadWorker.v1 off
        return engineError(code, message, {
          exitCode: 63,
          details: { taskId, isolation: 'refused', ...cleanupDetails },
          fix: `Repair canonical worktree provisioning for ${taskId}; the Orca backend requires its exact task checkout and lock.`,
        });
      }
      // T14358: orchestrate.leadWorker.v1 is on — no agent runs in the project root.
      // @sync-invariant none:local-only fail-closed isolation refuses; the finally hands the claim back
      return engineError(code, message, {
        details: {
          taskId,
          isolation: 'refused',
          flag: 'orchestrate.leadWorker.v1',
          ...cleanupDetails,
        },
        fix: `Fix worktree provisioning for ${taskId} (\`git worktree list\`, \`git branch --list task/${taskId}\`) and retry; orchestrate.leadWorker.v1 refuses to run a worker without isolation.`,
      });
    } else if (isolationResolution.kind === 'project-root') {
      // Worktree provisioning failure — spawn continues without isolation.
      getLogger('engine:orchestrate').warn(
        { taskId },
        'T1759 worktree provisioning failed in orchestrateSpawnExecute — spawning without isolation',
      );
    }

    if (!payload.atomicity.allowed)
      return nameKeptWorktree(atomicityRefusal(taskId, payload), taskId, execWorktree);
    const composedPrompt = templateSubstitution.resolvedBody
      ? `${templateSubstitution.resolvedBody}\n\n${payload.prompt}`
      : payload.prompt;
    // A lead's mode-specific instructions follow the final bound prompt.
    const rawPrompt = opts.lead?.promptAppendix
      ? `${composedPrompt}\n\n${opts.lead.promptAppendix}`
      : opts.lead === undefined
        ? `${composedPrompt}\n\n${WORKER_RESULT_LINE}`
        : composedPrompt;
    if (orca && opts.orca) {
      const identity = readDeclaredProjectIdentity(cwd);
      if (!identity || !execLock || isolationResolution.kind !== 'isolated') {
        // @sync-invariant none:local-only Orca never creates another checkout or launches without canonical custody
        return engineError(
          'E_ORCA_WORKSPACE',
          'The canonical CLEO project, worktree or lock is unproven.',
          {
            exitCode: 63,
            fix: 'Repair the declared CLEO project identity and canonical task worktree before retrying this dispatch.',
          },
        );
      }
      try {
        const { launchRoutedOrcaWorker } = await import('./orca-routing.js');
        // T15081 — an Orca worker loads only the MCP servers its task needs.
        const orcaTask = await (await getTaskAccessor(cwd)).loadSingleTask(taskId);
        const { record, workerMcp } = await launchRoutedOrcaWorker(
          {
            projectId: identity.projectId,
            projectRoot: cwd,
            taskId,
            workerSessionId: activeSessionId,
            agentId: spawnAgentId,
            role: 'worker',
            protocol: protocolType ?? payload.meta.protocol,
            worktreePath: agentWorkingDirectory,
            worktreeBranch: isolationResolution.result.worktreeResult.branch,
            projectHash: execLock.projectHash,
            lockToken: execLock.token,
            prompt: rawPrompt,
            leadMailbox: (await resolveLeadMailbox(cwd, opts.leadMailbox)) ?? null,
            ...(workerMailbox ? { mailbox: workerMailbox } : {}),
            ...(opts.role ? { persistentRole: opts.role } : {}),
            // T15383: forward the broker socket address (not a bearer token) to Orca launch.
            ...(brokerSocket ? { signingBrokerSocket: brokerSocket } : {}),
          },
          orca,
          opts.orca,
          adapterId,
          workerMcpServers(orcaTask?.labels),
        );
        if (workerMcp?.warning) {
          getLogger('engine:orchestrate').warn({ taskId, workerMcp }, workerMcp.warning);
        }
        const execution = record.execution;
        // @sync-invariant none:local-only admission requires the persisted external binding
        if (!execution) throw new Error('The Orca worker has no durable execution binding.');
        if (!['ready', 'turn_unobserved'].includes(execution.state)) {
          // @sync-invariant none:local-only uncertain launch receipts retain their exact worker record and task claim
          return engineError('E_ORCA_ATTEMPT_FENCED', `Orca launch remains ${execution.state}.`, {
            exitCode: 63,
            details: {
              recordId: record.recordId,
              state: execution.state,
              dispatchId: execution.dispatchId,
            },
            fix: `Inspect cleo orchestrate worker show ${record.recordId}; recover its original issued request before dispatching another editor.`,
          });
        }
        // T15383: Orca launches worker terminals as children of the Orca app
        // process, NOT as children of the lead process, so their OS parent
        // chain never reaches the lead root. Before registration completes,
        // any broker call from an unregistered Orca worker has zero registered
        // ancestor and is refused (`E_SIGNING_UNAUTHORIZED`) — it never falls
        // back to the lead or any sibling. Post-launch registration is
        // therefore safe, and fails closed if the broker rejects registration.
        const orcaRootPid = record.pid ?? extractOrcaWorkerPid(execution.lastReceipt);
        if (orcaRootPid !== null) {
          await registerRootPidWithBroker(orcaRootPid);
        } else if (brokerSocket) {
          await registerRootPidWithBroker(null);
        }
        return {
          success: true,
          data: {
            backend: 'orca',
            // T14805 follow-up: the lane this spawn was admitted to (holders, queue, limits).
            lane: execLane,
            instanceId: record.instanceId,
            recordId: record.recordId,
            status: execution.state === 'ready' ? 'running' : 'pending',
            providerId: record.provider,
            taskId,
            agentId: spawnAgentId,
            persona: payload.agentId,
            role: payload.role,
            tier: tier ?? null,
            atomicity: payload.atomicity,
            // T15081 — the MCP servers the Orca worker loads.
            ...(workerMcp ? { workerMcp } : {}),
            // T16360 — "ready" is Orca's word for the terminal, not for mail.
            workerMail: await workerMailReport(taskId, {
              ...mailStart,
              leadMailbox: record.leadMailbox,
            }),
            execution: {
              runtimeId: execution.context.runtimeId,
              runId: execution.runId,
              orcaTaskId: execution.orcaTaskId,
              dispatchId: execution.dispatchId,
              workspaceId: execution.workspaceId,
              state: execution.state,
            },
            meta: {
              ...payload.meta,
              autoComplete: { ran: false, reason: 'Orca launch is not worker completion' },
            },
          },
        };
      } catch (error) {
        const retained = await findOrcaWorker(taskId, cwd);
        if (retained) {
          // @sync-invariant none:local-only every post-launch refusal must retain exact recovery addressing
          return engineError(
            'E_ORCA_ATTEMPT_FENCED',
            error instanceof Error ? error.message : String(error),
            {
              exitCode: 63,
              details: {
                recordId: retained.recordId,
                state: retained.execution?.state,
                dispatchId: retained.execution?.dispatchId,
              },
              fix: `Inspect cleo orchestrate worker show ${retained.recordId}; preserve its claim and worktree while reconciling the original Run.`,
            },
          );
        }
        if (error instanceof CleoError) {
          // @sync-invariant none:local-only routing refusals preserve the repair instruction and release only proven unsent custody
          return engineError(error.toLAFSError().code, error.message, {
            exitCode: error.code,
            fix: error.fix,
            details: error.details,
          });
        }
        throw error;
      } finally {
        // A failure after persistence cannot release custody, even if receipt storage threw.
        dispatched = true;
        keepExecLock = true;
        const retained = await findOrcaWorker(taskId, cwd);
        dispatched = retained !== null;
        keepExecLock = dispatched;
      }
    }
    // @sync-invariant none:local-only native execution requires its previously selected provider and adapter
    if (!adapter || !provider) throw new Error('The native spawn adapter is unavailable.');
    const startOrcaLead = leadInOrca ? opts.orca?.startLead?.bind(opts.orca) : undefined;
    const leadTerminalLauncher: OrcaLeadTerminalLauncher | undefined = startOrcaLead
      ? (launch, onStarted) =>
          startOrcaLead(launch, async (pid, terminal) => {
            await opts.lead?.onAdmitted?.({
              cleoSessionId: activeSessionId,
              agentId: spawnAgentId ?? null,
              ...(terminal ? { terminal } : {}),
            });
            await onStarted(pid);
          })
      : undefined;
    if (opts.byRunner && !adapter.startGate) {
      // @sync-invariant none:input-shape an adapter without a start gate is refused before any process runs
      return engineError('E_START_GATE_REQUIRED', startGateRefusal(adapter.providerId), {
        fix: 'Name claude-code, on macOS or Linux.',
      });
    }
    if (opts.byRunner && !adapter.workerLimits) {
      // @sync-invariant none:input-shape a worker whose cost has no limit is refused before any process runs
      return engineError('E_WORKER_LIMITS_REQUIRED', workerLimitsRefusal(adapter.providerId), {
        fix: 'Name claude-code.',
      });
    }
    if (opts.lead === undefined && adapter.startGate) {
      try {
        gateDir = allocateScratch({ owner: 'adapters/spawn-gate', purpose: 'pre-exec-barrier' });
      } catch (err) {
        if (opts.byRunner) throw err;
        // As for an adapter without a gate: the worker starts, but a cut-off start is not repaired.
        getLogger('engine:orchestrate').warn(
          { taskId, err: err instanceof Error ? err.message : String(err) },
          'T16855 no folder for the start gate; the worker starts without one',
        );
      }
    }
    const admission: { done: (() => Promise<void>) | null } = { done: null };
    const cleoSpawnContext: CLEOSpawnContext = {
      taskId: payload.taskId,
      protocol: protocolType || payload.meta.protocol,
      protocolResolution: payload.meta.protocolResolution,
      workerSession,
      coordinatorSessionId,
      prompt: rawPrompt,
      provider: provider.id,
      options: {
        prompt: rawPrompt,
        env: agentEnvOverride,
      },
      workingDirectory: agentWorkingDirectory,
      tokenResolution: {
        resolved: [],
        unresolved: [],
        totalTokens: 0,
      },
      // T14363 — a lead spawn loses its denied tools; the bridge refuses a
      // provider that cannot strip them (T14357).
      ...(opts.lead !== undefined ? { leadDeniedTools: opts.lead.deniedTools } : {}),
      ...(opts.lead?.onStarted
        ? {
            onLeadStarted: (pid: number) => {
              opts.lead?.onStarted?.(pid);
            },
          }
        : {}),
      // T15383: pre-register before exec whenever a signing broker is active,
      // allocating pre-exec gate dirs through core's scratch API (gate 45).
      // T16855: a worker of an adapter with a start gate also waits for its own record.
      ...(brokerSocket || gateDir
        ? {
            onProcessStarted: async (pid: number) => {
              if (brokerSocket) await registerRootPidWithBroker(pid);
              // Last: the gate opens when this returns.
              if (opts.byRunner) {
                admission.done = await opts.byRunner.admit();
                // @sync-invariant none:local-only the process ends at the gate; its harness never runs
                if (!admission.done) throw new Error('The background runner was switched off.');
              }
              if (opts.byRunner) {
                const { leadsOwnGroup } = await import('./worker-limits.js');
                if (!leadsOwnGroup(pid)) {
                  // @sync-invariant none:local-only the process ends at the gate; its harness never runs
                  throw new Error(
                    'The worker leads no process group of its own, so CLEO could not promise to end it.',
                  );
                }
              }
              if (pendingWorker) await saveWorkerProcess(pendingWorker.recordId, pid, cwd);
              // A computer that slept may have lost the lock of `admit`, so an `off` may be over.
              if (opts.byRunner && !(await opts.byRunner.wanted())) {
                // @sync-invariant none:local-only the process ends at the gate; its harness never runs
                throw new Error('The background runner was switched off.');
              }
            },
            scratch: {
              allocate: (owner: string, purpose: string) =>
                gateDir ?? allocateScratch({ owner, purpose }),
              release: (dir: string) => releaseScratch(dir),
            },
          }
        : {}),
      ...(leadTerminalLauncher ? { leadTerminalLauncher } : {}),
    };
    // T15065 — a worker loads only the MCP servers its task needs.
    if (opts.lead === undefined) {
      const spawnTask = await (await getTaskAccessor(cwd)).loadSingleTask(taskId);
      cleoSpawnContext.workerMcpServers = workerMcpServers(spawnTask?.labels);
    }
    if (opts.lead?.sessionId !== undefined) {
      cleoSpawnContext.options = {
        ...cleoSpawnContext.options,
        leadSessionId: opts.lead.sessionId,
      };
    }
    if (opts.lead !== undefined) {
      cleoSpawnContext.options = {
        ...cleoSpawnContext.options,
        leadMode: opts.lead.mode ?? 'interactive',
      };
    }

    // Wave 6-C/D: Capacity-aware routing — find the least-loaded agent and
    // attach it as a preferred routing hint on the spawn options.
    // Best-effort: if no agents are registered or the check throws, fall
    // through to default spawn behavior without blocking.
    try {
      const leastLoaded = await findLeastLoadedAgent(undefined, cwd);
      if (leastLoaded) {
        cleoSpawnContext.options = {
          ...cleoSpawnContext.options,
          preferredAgent: leastLoaded.id,
        };
      }
    } catch {
      // Capacity check is best-effort — never block spawn
    }

    // Dispatch SubagentStart hook BEFORE spawning — triggers brain observation
    // recording and conduit messaging for the agent lifecycle (T555).
    try {
      await hooks
        .dispatch('SubagentStart', cwd, {
          timestamp: new Date().toISOString(),
          taskId,
          agentId: cleoSpawnContext.options?.preferredAgent ?? `worker-${taskId}`,
          role: protocolType || 'worker',
          providerId: adapter.providerId,
        })
        .catch(() => {
          /* Hooks are best-effort — never block spawn */
        });
    } catch {
      /* Hook registry unavailable — non-fatal */
    }

    // T14359, T16366 — record every worker BEFORE spawning, under a pre-assigned instance id the adapter may adopt for
    // its exit hook, so a worker that dies at once still finds its record.
    const hookAgentId = cleoSpawnContext.options?.preferredAgent ?? `worker-${taskId}`;
    if (opts.byRunner && !(await opts.byRunner.wanted())) {
      // @sync-invariant none:local-only the runner was switched off; the finally hands the claim back
      return engineError(
        'E_RUNNER_STOPPED',
        'The background runner was switched off or set anew.',
        {
          fix: 'Nothing to do: cleo sentient workers status shows its setting.',
        },
      );
    }
    if (opts.lead === undefined) {
      const workerInstanceId = newWorkerInstanceId(adapter.providerId);
      try {
        pendingWorker = await recordWorker(
          {
            taskId,
            instanceId: workerInstanceId,
            agentId: hookAgentId,
            provider: adapter.providerId,
            pid: null,
            pgid: null,
            worktree: agentWorkingDirectory,
            leadMailbox: (await resolveLeadMailbox(cwd, opts.leadMailbox)) ?? null,
            mailbox: workerMailbox,
            ...(opts.role ? { lifetime: 'persistent' as const, role: opts.role } : {}),
            sessionId: activeSessionId,
            ...(gateDir ? { gateDir } : {}),
            ...(opts.byRunner ? { byRunner: opts.byRunner.switchedOnAt } : {}),
          },
          cwd,
        );
        cleoSpawnContext.options = { ...cleoSpawnContext.options, workerInstanceId };
        if (opts.byRunner) {
          const { createWorkerOutput } = await import('./worker-limits.js');
          cleoSpawnContext.workerLimits = {
            maxUsd: opts.byRunner.maxUsd,
            maxSeconds: Math.round(opts.byRunner.maxMinutes * 60),
            outputDir: createWorkerOutput(cwd, workerInstanceId),
          };
        }
      } catch (err) {
        // T16853: another worker has the task; only a record that cannot be written is survived.
        // The background runner survives neither: without a record its worker would be uncounted.
        if (opts.byRunner || (err instanceof CleoError && err.code === ExitCode.TASK_CLAIMED))
          throw err;
        getLogger('engine:orchestrate').warn(
          { taskId, err: err instanceof Error ? err.message : String(err) },
          'T14359 worker record not stored — SubagentStop fires at spawn',
        );
      }
    }

    // T14363 — the lead is admitted (resource grant, task claim, prompt): let
    // the caller record its mailbox before it starts. Orca defers this until its gate is ready.
    if (opts.lead?.onAdmitted && !leadInOrca) {
      await opts.lead.onAdmitted({ cleoSessionId: activeSessionId, agentId: spawnAgentId ?? null });
    }

    // Execute spawn
    const result = await adapter.spawn(cleoSpawnContext).finally(() => admission.done?.());
    // T15383: idempotent post-spawn registration fallback for adapters that
    // report their root pid via `result.ownership.pid` rather than `onProcessStarted`.
    if (brokerSocket && result.status !== 'failed' && result.ownership?.pid !== undefined) {
      await registerRootPidWithBroker(result.ownership.pid);
    }
    // T15065 — a profile that could not be applied (no valid mbx) is said out loud.
    if (result.workerMcp?.warning) {
      getLogger('engine:orchestrate').warn(
        { taskId, workerMcp: result.workerMcp },
        result.workerMcp.warning,
      );
    }
    // T12502 — an adapter may REPORT a failure (status `failed`) instead of
    // throwing: the child never ran, so the claim goes back exactly as for a
    // throw (the `finally` abandons the spawn session).
    dispatched = result.status !== 'failed';
    keepExecLock = result.status === 'running' || result.status === 'pending';
    // T14805 — a running worker holds its lane slot through an agent-session lease
    // that carries its process (whether or not orchestrate.leadWorker.v1 is on), so
    // the lane counts it and its task's completion can end it. A lead is not a worker.
    if (keepExecLock && opts.lead === undefined) {
      const leased = await holdLaneLease(taskId, cwd, activeSessionId, result.ownership);
      keepExecReservation = !leased;
    }

    // T14884 AC3 — list the started worker in the Nexus hub directory with its
    // harness. Best effort and bounded: it never fails or blocks the spawn.
    if (workerMailbox && dispatched && hostPresenceEnrolled()) {
      const presence = await registerWorkerPresence({
        name: workerMailbox,
        harness: harnessOfMbxCli(adapter.providerId),
        status: 'online',
        lifetime: opts.role ? 'persistent' : 'ephemeral',
        role: opts.role ?? 'worker',
        task: taskId,
      }).catch(() => ({ posted: false as const, reason: 'error' }));
      if (!presence.posted) {
        getLogger('engine:orchestrate').warn(
          { taskId, mailbox: workerMailbox, reason: presence.reason },
          'T14884 worker not posted to the Nexus hub directory',
        );
      }
    }

    // Run declarative post-start worktree hooks after the agent is spawned.
    // Best-effort: never block the orchestration on hook failures.
    try {
      const worktreeHooks = await loadWorktreeHooks(cwd);
      if (worktreeHooks.length > 0 && agentWorkingDirectory !== cwd) {
        await runWorktreeHooks(worktreeHooks, 'post-start', agentWorkingDirectory);
      }
    } catch {
      /* Worktree hooks are best-effort — never block spawn */
    }

    // T14359 — a tracked worker (record + observable exit) gets its
    // SubagentStop when it exits. Every other spawn emits it here, as before.
    let workerTracked = false;
    if (pendingWorker) {
      const record = pendingWorker;
      pendingWorker = null;
      try {
        workerTracked = await settleWorkerAtSpawn(
          record,
          {
            instanceId: result.instanceId,
            running: keepExecLock,
            ...(result.ownership ? { ownership: result.ownership } : {}),
            stopStatus: toSubagentStopStatus(result.status),
          },
          cwd,
        );
      } catch (err) {
        getLogger('engine:orchestrate').warn(
          { taskId, err: err instanceof Error ? err.message : String(err) },
          'T14359 worker record not settled after spawn',
        );
      }
    } else {
      try {
        await hooks
          .dispatch('SubagentStop', cwd, {
            timestamp: new Date().toISOString(),
            taskId,
            agentId: hookAgentId,
            // T12071: `SpawnResult.status` and `SubagentStopPayload.status` are
            // DIFFERENT vocabularies — 'completed' vs 'complete', and spawn also
            // emits 'pending'/'running'/'cancelled', none of which the payload
            // union admits.
            status: toSubagentStopStatus(result.status),
            metadata: { instanceId: result.instanceId },
          })
          .catch(() => {
            /* Hooks are best-effort — never block spawn */
          });
      } catch {
        /* Hook registry unavailable — non-fatal */
      }
    }

    // ---- T9548 — Auto-invoke worktree-complete post-success. --------------
    //
    // After the worker has returned a clean exit, integrate its worktree back
    // to the project default branch via the canonical ADR-062 merge path.
    // The call is idempotent: re-running on an already-completed worktree
    // returns `outcome: 'noop'`. Merge conflicts preserve the worktree.
    //
    // The auto-invoke is gated by:
    //  1. `opts.autoComplete !== false`
    //  2. The worker returning a non-zero exit code is treated as failure —
    //     the worktree is preserved and the auto-complete step skipped so
    //     the operator can inspect the failed work.
    //  3. Failure to import / run the SDK is non-fatal: the spawn envelope
    //     is returned unchanged.
    let autoCompleteOutcome:
      | {
          ran: boolean;
          outcome: import('./worktree-complete.js').CompleteWorktreeForTaskResult['outcome'];
          reason: string;
        }
      | { ran: false; reason: string } = { ran: false, reason: 'autoComplete disabled' };

    // T14057 (worktree-lifecycle MUST-19): CLEO_NO_AUTO_WORKTREE_COMPLETE
    // leaves the worktree alone, and the skip is audited.
    const { integrationDisabledReason, recordAutoCompleteEnvSkip } = await import(
      './worktree-complete.js'
    );
    const envDisabled = integrationDisabledReason(false);
    if (autoComplete && workerTracked) {
      // T14359 — a tracked worker is still running (the adapter's exitCode
      // is only a placeholder), so there is nothing to integrate yet.
      autoCompleteOutcome = {
        ran: false,
        reason: 'worker still running — not integrated at spawn',
      };
    } else if (autoComplete && result.exitCode === 0 && envDisabled !== undefined) {
      recordAutoCompleteEnvSkip(taskId, cwd);
      autoCompleteOutcome = { ran: false, reason: envDisabled };
    } else if (autoComplete && result.exitCode === 0) {
      try {
        const { completeWorktreeForTask } = await import('./worktree-complete.js');
        const completion = completeWorktreeForTask(taskId, cwd);
        autoCompleteOutcome = {
          ran: true,
          outcome: completion.outcome,
          reason: completion.reason,
        };
        getLogger('engine:orchestrate').info(
          { taskId, outcome: completion.outcome, reason: completion.reason },
          'T9548 auto-complete invoked',
        );
      } catch (err) {
        // Auto-complete is best-effort. The spawn itself succeeded; surface
        // the integration error in the envelope but do not fail the spawn.
        const message = err instanceof Error ? err.message : String(err);
        autoCompleteOutcome = { ran: false, reason: `auto-complete failed: ${message}` };
        getLogger('engine:orchestrate').warn(
          { taskId, err: message },
          'T9548 auto-complete threw — spawn envelope returned unchanged',
        );
      }
    } else if (!autoComplete) {
      autoCompleteOutcome = { ran: false, reason: 'autoComplete disabled (--no-auto-complete)' };
    } else {
      // exitCode !== 0 — worker failed; preserve worktree for inspection.
      autoCompleteOutcome = {
        ran: false,
        reason: `worker exitCode=${result.exitCode} — worktree preserved for inspection`,
      };
    }

    return {
      success: true,
      data: {
        instanceId: result.instanceId,
        status: result.status,
        providerId: adapter.providerId,
        taskId,
        // T16591: the worktree an adapter-reported failure leaves in place.
        ...(result.status === 'failed' && execWorktree ? { worktree: execWorktree } : {}),
        // T14805 follow-up: the lane this spawn was admitted to (holders, queue, limits).
        lane: execLane,
        timing: result.timing,
        tier: tier ?? null,
        atomicity: payload.atomicity,
        meta: {
          ...payload.meta,
          // T1238 — variable substitution diagnostics surfaced for audit.
          templateSubstitution: {
            applied: templateSubstitution.applied,
            resolvedCount: templateSubstitution.resolvedCount,
            missing: templateSubstitution.missing,
            projectContextLoaded: templateSubstitution.projectContextLoaded,
            ...(templateSubstitution.reason !== undefined
              ? { reason: templateSubstitution.reason }
              : {}),
          },
          // T9548 — auto-complete diagnostics surfaced for orchestrator visibility.
          autoComplete: autoCompleteOutcome,
        },
        // T13494: `agentId` is the spawned agent's identity (CLEO_AGENT_ID, its
        // session's handle, the worktree lock holder); `persona` is the agent
        // profile the classifier routed to; `role` is what it runs as.
        agentId: spawnAgentId,
        persona: payload.agentId,
        role: payload.role,
        harnessHint: payload.harnessHint,
        // T14423 — the MCP servers a lead spawn loaded.
        ...(result.leadMcp ? { leadMcp: result.leadMcp } : {}),
        // T15065 — the MCP servers a worker spawn loaded.
        ...(result.workerMcp ? { workerMcp: result.workerMcp } : {}),
        // T16360 — whether the running worker can be reached by mail.
        ...(opts.lead === undefined && keepExecLock
          ? {
              workerMail: await workerMailReport(taskId, {
                ...mailStart,
                leadMailbox: plannedMailbox
                  ? (verifiedLead ?? (await resolveLeadMailbox(cwd).catch(() => undefined)))
                  : undefined,
              }),
            }
          : {}),
        // T14363 — a detached lead's temp dir, for its lead record.
        ...(result.leadTempDir ? { leadTempDir: result.leadTempDir } : {}),
        ...(result.leadTerminal ? { leadTerminal: result.leadTerminal } : {}),
      },
    };
  } catch (error) {
    // T14359 — the spawn threw, so the pre-spawn record's worker never ran.
    if (pendingWorker) await abandonWorkerRecord(pendingWorker, cwd).catch(() => undefined);
    return nameKeptWorktree(spawnExecutionError(error), taskId, execWorktree);
  } finally {
    if (gateDir) releaseScratch(gateDir);
    if (execLock && !keepExecLock) {
      releaseWorktreeTaskLock(execLock.projectHash, taskId, execLock.token);
    }
    // T12502 — a spawn that never reached the adapter, or that the adapter
    // reported as failed, hands the claim back.
    if (execClaim && !dispatched) {
      await abandonSpawnSession(cwd, taskId, execClaim);
    }
    // Release the agent-session slot once provisioning + dispatch returns.
    await admit.release().catch(() => {
      /* Idempotent release — slot already reaped (e.g. stale recovery). */
    });
    // T14805 — the lane slot: its lease holds it now, or the spawn ended; a running
    // worker whose lease could not be written keeps the reservation until it lapses.
    if (!keepExecReservation) await releaseLaneSlot(execReservation, cwd);
  }
}

/**
 * orchestrate.spawn - Generate spawn prompt for a task.
 *
 * Every spawn emit in the engine routes through
 * {@link composeSpawnPayload} (T932) so atomicity, harness-hint dedup, and
 * traceability metadata are active on every orchestrate spawn. Legacy
 * `prepareSpawn` is no longer called directly from this path.
 *
 * The response envelope surfaces:
 *
 *  - `atomicity` — the worker file-scope gate verdict
 *  - `meta.composerVersion` — pinned to `'3.0.0'` for the T932 composer path
 *  - `meta.dedupSavedChars` — characters saved via harness-hint dedup
 *  - `meta.promptChars` — total rendered prompt length
 *  - `meta.sourceTier` — registry tier the resolved agent was sourced from
 *
 * Atomicity violations return an `E_ATOMICITY_VIOLATION` error envelope with
 * the full verdict attached to `error.details.atomicity` so callers can
 * inspect the rejection reason before retrying.
 *
 * T9545 — every invocation runs under a {@link SPAWN_BUDGET_MS} overall
 * timeout enforced via an {@link AbortController}. When the budget expires
 * the function returns an `E_TIMEOUT` envelope without deleting any
 * partially-provisioned worktree (the lifecycle prune step handles orphan
 * cleanup). Progress is logged per step via the `engine:orchestrate` logger
 * so a wedged step is observable in real time.
 *
 * @param taskId - Task to generate spawn prompt for.
 * @param protocolType - Optional protocol type override.
 * @param projectRoot - Optional project root path.
 * @param tier - Optional spawn tier (0=worker, 1=lead, 2=orchestrator).
 * @param noWorktree - If true, skip worktree provisioning.
 * @param spawnScope - T9807 sparse-checkout cone path (governs the worktree's
 *   checked-out tree). Distinct from `atomicityScope`.
 * @param atomicityScope - T9214 / T10430 atomicity waiver. When
 *   `'orchestrator-defer'`, the composer routes the waiver into
 *   {@link composeSpawnPayload} so the worker file-scope gate grants the
 *   spawn and records `atomicity_waiver: 'orchestrator-scope-tier1-call'`
 *   instead of returning `E_ATOMICITY_NO_SCOPE`.
 * @returns Engine result with spawn prompt data.
 * @task T4478
 * @task T932
 * @task T9545
 * @task T9214
 * @task T10430
 */
export async function orchestrateSpawn(
  taskId: string,
  protocolType?: string,
  projectRoot?: string,
  tier?: 0 | 1 | 2,
  noWorktree?: boolean,
  spawnScope?: string,
  atomicityScope?: 'orchestrator-defer',
  /**
   * T10078 — when true, skip worktree provisioning and use an existing locked
   * worktree at the canonical XDG path. If the worktree does not exist at
   * the expected path, returns E_RESUME_WORKTREE_MISSING.
   */
  resume?: boolean,
  /**
   * T13524 — provision the worktree without installing dependencies; the
   * envelope's `install` says so and gives the worker the command to run.
   */
  noInstall?: boolean,
  /**
   * T13943 — AgentMBX mailbox name of the spawning lead; the spawn prompt's
   * Agent Coordination section names it as the address for reports.
   */
  leadMailbox?: string,
  /**
   * T14027 — create the task branch from this ref instead of HEAD. Resolved
   * to a commit before anything is created; incompatible with `--resume` and
   * `--no-worktree`.
   */
  baseRef?: string,
  /**
   * T14045 — start the task branch from a commit that merges each
   * dependency's `task/<id>` branch (`--no-ff`) onto the base
   * ({@link buildDependencyIntegration}); same restrictions as `baseRef`.
   */
  includeDeps?: boolean,
  /**
   * T14805 — bypass the per-lane session cap and the load queue, with the reason
   * written to the audit log (`cleo orchestrate spawn --override --override-reason`).
   */
  laneOverride?: { reason: string },
  /**
   * T14775 AC3 — do not tell the worker to run `cleo worktree publish`. Needs
   * {@link localOnlyReason}; the pair is audited to `.cleo/audit/spawn-local-only.jsonl`.
   */
  localOnly?: boolean,
  /** T14775 AC3 — why the worker stays local (at least 10 characters). */
  localOnlyReason?: string,
  /** T15081 — writes the task's MCP profile into the worktree; injected, as only adapters know the formats. */
  prepareWorkerMcp?: OrcaRoutingAdapter['prepareWorkerMcp'],
): Promise<EngineResult> {
  if (!taskId) {
    return engineError('E_INVALID_INPUT', 'taskId is required');
  }
  const localOnlyCheck = validateLocalOnly(localOnly, localOnlyReason);
  if (!localOnlyCheck.ok)
    // @sync-invariant none:input-shape a --local-only without its reason is refused before any write
    return engineError('E_INVALID_INPUT', localOnlyCheck.message, {
      fix:
        'cleo orchestrate spawn ' +
        taskId +
        ' --local-only --reason "<why this worker never publishes>"',
    });
  if ((baseRef !== undefined || includeDeps) && (resume || noWorktree)) {
    const flag = baseRef !== undefined ? '--base' : '--include-deps';
    // @sync-invariant none:input-shape a contradictory flag set is refused before any write
    return engineError(
      'E_INVALID_INPUT',
      `${flag} cannot be combined with ${resume ? '--resume' : '--no-worktree'}: it sets the commit a new worktree branch starts from`,
      { fix: `cleo orchestrate spawn ${taskId} ${flag}${baseRef !== undefined ? ' <ref>' : ''}` },
    );
  }

  // T9545 — overall budget supervisor. Fires once SPAWN_BUDGET_MS elapses;
  // every async step in the pipeline below is raced against the resulting
  // AbortSignal so a wedged subprocess cannot block the parent indefinitely.
  const budgetCtrl = new AbortController();
  const budgetTimer = setTimeout(() => budgetCtrl.abort(), SPAWN_BUDGET_MS);
  const spawnLogger = getLogger('engine:orchestrate');
  const spawnStartedAt = Date.now();

  /**
   * Partial-state tracker — populated as the pipeline provisions resources.
   * The timeout envelope reads from this on abort so cleanup can target the
   * exact worktree that was being built when the budget blew.
   *
   * @task T9545
   */
  const partialState: { worktreePath?: string; worktreeBranch?: string; rootResolved?: string } =
    {};
  /** T16591 — the worktree this spawn works in, re-attached ones included. */
  let attached: KeptSpawnWorktree | undefined;

  /**
   * T12506 — the per-task worktree lock this invocation holds. If the spawn
   * fails after provisioning (atomicity refusal, compose error, timeout, ...)
   * it is released in `finally`, so the orchestrator's retry is not refused
   * with E_WORKTREE_LOCKED for the whole TTL. On success the lock stays with
   * the spawned agent.
   */
  let spawnLock: { projectHash: string; token: string } | undefined;
  let spawnSucceeded = false;
  /** T12502 — the task claim + session this spawn took; undone in `finally` on failure. */
  let spawnClaim: { root: string; resolution: SpawnSessionClaimed } | undefined;
  /** T14133 — the agent-session lease this spawn holds; a new one is given back on failure. */
  let spawnLease: AgentSessionLease | null = null;
  let spawnLeaseReused = false;
  /** T14805 — the lane slot this spawn reserved; given back on failure or once leased. */
  let laneReservation: string | null = null;
  let laneState: LaneSpawnState | null = null;
  let laneLeaseHeld = false;

  /**
   * Build the E_TIMEOUT envelope AND run bounded auto-cleanup on the
   * partially-provisioned worktree (Saga T10176 / D010). The original T9545
   * supervisor preserved orphan worktrees; the saga reversed that decision
   * so spawn timeouts now self-heal.
   */
  const buildTimeoutEnvelope = async (step: SpawnPipelineStep): Promise<EngineResult> => {
    const partial = {
      ...(partialState.worktreePath ? { worktreePath: partialState.worktreePath } : {}),
      ...(partialState.worktreeBranch ? { worktreeBranch: partialState.worktreeBranch } : {}),
    };
    spawnLogger.error(
      { taskId, step, elapsedMs: Date.now() - spawnStartedAt, partial },
      `T9545 spawn budget (${SPAWN_BUDGET_MS}ms) exceeded at step '${step}' — running auto-cleanup`,
    );

    // Clean up ONLY when a worktree was actually provisioned.
    // T14483: `spawnLock` may no longer be ours. A session abandonment or a
    // lock reclaim may have handed the task to a newer spawn while this one
    // was stuck, so only the exact worktree, branch and lock token this spawn
    // created are removed, checked under the lock (disposeOwnedWorktree).
    let cleanup: TimeoutCleanupResult | undefined;
    if (partialState.worktreePath && partialState.rootResolved) {
      try {
        cleanup =
          spawnLock && partialState.worktreeBranch
            ? runTimeoutCleanup(partialState.rootResolved, taskId, {
                worktreePath: partialState.worktreePath,
                branch: partialState.worktreeBranch,
                projectHash: spawnLock.projectHash,
                lockToken: spawnLock.token,
              })
            : {
                attempted: false,
                worktreeRemoved: false,
                branchDeleted: false,
                notOwned: true,
                error:
                  'Cleanup skipped: this spawn holds no task lock token or branch; nothing was removed',
                elapsedMs: 0,
              };
        spawnLogger.info({ taskId, cleanup }, 'T9545 auto-cleanup completed after spawn timeout');
      } catch (cleanupErr) {
        // A failed cleanup must not replace the timeout envelope.
        cleanup = {
          attempted: true,
          worktreeRemoved: false,
          branchDeleted: false,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          elapsedMs: 0,
        };
      }
    }

    // Provisioning is not cancelled by the budget: it may still finish, or have
    // stopped halfway, so the caller is told where to look (T16591).
    let expected: KeptSpawnWorktree | undefined;
    if (step === 'provision-worktree' && partialState.rootResolved) {
      const { computeProjectHash, resolveTaskWorktreePath } = await import('@cleocode/paths');
      const hash = computeProjectHash(partialState.rootResolved);
      expected = { path: resolveTaskWorktreePath(hash, taskId), branch: `task/${taskId}` };
    }
    let fix: string;
    if (cleanup?.worktreeRemoved) {
      fix = 'Auto-cleanup removed the partial worktree — safe to retry the spawn directly.';
    } else if (cleanup?.notOwned) {
      fix = `Nothing was removed: the worktree for ${taskId} may belong to a newer spawn. Check \`cleo worktree list\` before retrying.`;
    } else if (cleanup) {
      fix = `${cleanup.error ?? 'The worktree was kept.'} ${keptWorktreeAdvice(taskId)}`;
    } else if (expected) {
      fix = `Provisioning may still be running or may have left a worktree at ${expected.path} (branch ${expected.branch}). Check \`cleo worktree list\` before retrying.`;
    } else if (attached) {
      fix = `Worktree kept: ${attached.path} (branch ${attached.branch}). ${keptWorktreeAdvice(taskId)}`;
    } else {
      fix = 'This spawn created no worktree — safe to retry the spawn directly.';
    }

    return engineError(
      'E_TIMEOUT',
      `Spawn pipeline exceeded ${SPAWN_BUDGET_MS}ms budget at step '${step}'`,
      {
        details: {
          taskId,
          step,
          budgetMs: SPAWN_BUDGET_MS,
          elapsedMs: Date.now() - spawnStartedAt,
          partial,
          ...(cleanup ? { cleanup } : {}),
          ...(expected ? { expectedWorktree: expected } : {}),
          ...(attached && !cleanup?.worktreeRemoved ? { worktree: attached } : {}),
        },
        fix,
      },
    );
  };

  try {
    const root = getProjectRoot(projectRoot);
    const external = await raceAgainstAbort(
      findOrcaWorker(taskId, root),
      budgetCtrl.signal,
      'validate-readiness',
    );
    if (external) return orcaCustodyRefusal(external);
    await raceAgainstAbort(
      settleTaskWorkers(taskId, root),
      budgetCtrl.signal,
      'validate-readiness',
    );
    partialState.rootResolved = root;
    spawnLogger.info(
      { taskId, tier, noWorktree, budgetMs: SPAWN_BUDGET_MS },
      'T9545 spawn pipeline started',
    );

    // Step 1: Validate readiness.
    // T929: a V_NOT_FOUND issue means the task ID doesn't exist in the DB —
    // surface E_NOT_FOUND (exit 4) so callers get a clear, actionable error
    // instead of a generic spawn-validation failure that obscures the root cause.
    spawnLogger.info({ taskId, step: 'validate-readiness' }, 'validating spawn readiness');
    const accessor = await raceAgainstAbort(
      getTaskAccessor(root),
      budgetCtrl.signal,
      'validate-readiness',
    );
    const validation = await raceAgainstAbort(
      validateSpawnReadiness(taskId, root, accessor),
      budgetCtrl.signal,
      'validate-readiness',
    );
    if (!validation.ready) {
      const notFound = validation.issues.some((i) => i.code === 'V_NOT_FOUND');
      if (notFound) {
        return engineError('E_NOT_FOUND', `Task ${taskId} not found`, {
          fix: `cleo find "${taskId}"`,
        });
      }
      return engineError('E_SPAWN_VALIDATION_FAILED', `Task ${taskId} is not ready to spawn`, {
        details: { issues: validation.issues },
      });
    }

    // T13510 — refuse a task the atomicity gate rejects BEFORE allocating a
    // session, claiming it, provisioning a worktree or running pnpm install:
    // a refused spawn leaves nothing behind. The verdict needs the composer's
    // role resolution, so this composes once without session or worktree
    // (no memory retrieval); the real prompt is composed after provisioning.
    // T14552: verdict only, so no dashboard, attention digest or attachments:
    // a spawn under --orchestrator-defer never spends its budget here.
    const precheck = await raceAgainstAbort(
      composeSpawnForTask(taskId, root, {
        tier,
        protocol: protocolType,
        verdictOnly: true,
        ...(atomicityScope ? { atomicityScope } : {}),
      }),
      budgetCtrl.signal,
      'validate-readiness',
    );
    if (!precheck.atomicity.allowed) return atomicityRefusal(taskId, precheck);

    // Refuse an explicit destination before reserving a lane, session, lease or worktree.
    const verifiedLead = leadMailbox
      ? await raceAgainstAbort(
          resolveLeadMailbox(root, leadMailbox),
          budgetCtrl.signal,
          'validate-readiness',
        )
      : undefined;

    // T10448 — Pre-spawn hygiene gate: validate changesets before composing
    // the prompt. Fail fast so malformed entries are caught before any
    // worktree is provisioned or an agent is dispatched.
    spawnLogger.info({ taskId, step: 'lint-changesets' }, 'running changeset hygiene gate');
    const lintResult = runLintChangesets(root);
    if (!lintResult.ok) {
      spawnLogger.error(
        { taskId, error: lintResult.error },
        'T10448 changeset hygiene gate failed',
      );
      return engineError(
        'E_CHANGESET_HYGIENE_FAILED',
        'Changeset hygiene gate failed — malformed .changeset/*.md entries detected',
        {
          details: {
            taskId,
            lintOutput: lintResult.error,
          },
          fix: 'Run `node scripts/lint-changesets.mjs` to see every offending entry. Canonical kinds: feat|fix|perf|refactor|docs|test|chore|breaking.',
        },
      );
    }

    // T14805 — the lane cap and load queue, after the readiness checks (a task that
    // is not ready never holds a queue place) and before anything is claimed or
    // provisioned. An admitted spawn holds a reserved slot until its lease is written.
    const lane = await laneAdmit(taskId, root, laneOverride);
    if ('refusal' in lane) return lane.refusal;
    laneReservation = lane.reservation;
    laneState = lane.lane;

    // T14045 — build the dependency integration commit before anything is
    // claimed or provisioned, so a refusal leaves nothing behind.
    let worktreeBase = baseRef;
    if (includeDeps) {
      const depends = (await accessor.loadSingleTask(taskId))?.depends ?? [];
      const { buildDependencyIntegration } = await import('./include-deps.js');
      const integration = await buildDependencyIntegration(root, taskId, depends, baseRef);
      if (!integration.ok) {
        // @sync-invariant none:input-shape a missing or diverged dependency is refused before any write
        return engineError(integration.code, integration.message, {
          details: { taskId, dependencies: depends },
          fix: integration.fix,
        });
      }
      worktreeBase = integration.sha;
    }

    // T11343 (Epic T11284) — allocate a PER-AGENT session for the spawned task
    // and thread ITS id (not the orchestrator's) into the spawn prompt + the
    // isolation shell. This is the foundation fix: before this, every spawn
    // injected the orchestrator's `getActiveSession()` id, so every short-lived
    // `cleo` call inside the worktree collapsed onto "whoever touched the DB
    // last" — the root cause of multi-agent session-bleed AND memory
    // scope-leakage. Allocation is idempotent across `--resume` (reuses the
    // same-handle active session). T12500 — failure is FATAL: degrading to
    // the orchestrator's active session id is exactly the bleed above.
    // T14133 — the spawned session holds an agent-session slot for its whole
    // life, through a lease: taken before any claim or worktree, so a full
    // budget refuses the spawn as retryable with nothing left behind.
    const { taskClaimLeaseMs } = await import('../store/task-claim.js');
    const leased = await takeAgentSessionLease(
      taskId,
      root,
      taskClaimLeaseMs(),
      await agentSessionBudgetConfig(root),
    );
    if ('deferral' in leased && leased.externalPressure !== undefined) {
      // @sync-invariant none:local-only critical memory held outside CLEO; nothing is written
      return engineError(RESOURCE_EXTERNAL_PRESSURE_CODE, leased.deferral.reason, {
        exitCode: 75,
        details: { ...leased.externalPressure, class: 'agent-session', taskId },
        fix: externalPressureFix(leased.externalPressure),
      });
    }
    if ('deferral' in leased) {
      // @sync-invariant none:local-only the machine-wide agent-session budget is full; nothing is written
      return engineError(RESOURCE_DEFERRED_CODE, leased.deferral.reason, {
        exitCode: 75,
        details: {
          class: leased.deferral.class,
          retryAfterMs: leased.deferral.retryAfterMs,
          taskId,
        },
        fix: 'Retry the spawn after retryAfterMs, once a spawned session ends or its lease lapses.',
      });
    }
    spawnLease = leased.lease;
    spawnLeaseReused = leased.reused;

    const coordinatorSessionId = (await resolveBoundSession(root))?.session.id ?? null;
    const spawnSession = await requireSpawnSession(root, taskId);
    if (!spawnSession.ok) {
      spawnLogger.error({ taskId, cause: spawnSession.cause }, 'spawn session allocation failed');
      return engineError(spawnSession.code, spawnSession.message, {
        exitCode: spawnSession.exitCode,
        fix: spawnSession.fix,
        details: { ...spawnSession.details, taskId, cause: spawnSession.cause },
      });
    }
    spawnClaim = { root, resolution: spawnSession };
    const activeSessionId = spawnSession.identity.sessionId;

    const spawnAgentId = spawnSession.identity.agentId;

    // T1140 — Worktree provisioning (SDK-first per D023 / ADR-055).
    //
    // Worktrees are created by default for every spawn. The `--no-worktree`
    // flag opts out and logs an audit entry so the choice is traceable.
    //
    // T1878 / T14358 — a failed provision refuses the spawn: this path calls
    // `resolveIsolation` fail-closed, so no agent runs in the project root.
    //
    // T10078 — `--resume` skips provisioning entirely and attaches to an
    // existing locked worktree at the canonical XDG path.
    let sdkWorktreeResult: import('@cleocode/contracts').CreateWorktreeResult | null = null;
    let worktreePath: string | undefined;
    let worktreeBranch: string | undefined;
    /** T9226 — patterns actually excluded from the worktree. */
    let appliedWorktreeExcludePatterns: readonly string[] | undefined;

    if (resume) {
      // T10078 — resume: skip provisioning, attach to the existing locked
      // worktree at the canonical XDG path. Verify the path exists and is
      // a valid git worktree before proceeding.
      const { computeProjectHash, resolveTaskWorktreePath } = await import('@cleocode/paths');
      const projectHashForResume = computeProjectHash(root);
      worktreePath = resolveTaskWorktreePath(projectHashForResume, taskId);
      worktreeBranch = `task/${taskId}`;

      if (!existsSync(worktreePath)) {
        return engineError(
          'E_RESUME_WORKTREE_MISSING',
          `Resume worktree not found at ${worktreePath} — the worktree must already exist for --resume to attach to it.`,
          {
            details: { taskId, expectedPath: worktreePath },
            fix: `Run 'cleo orchestrate spawn ${taskId}' without --resume to provision a fresh worktree, or create the worktree manually at the canonical path.`,
          },
        );
      }

      // Verify the path is a valid git worktree by checking for .git file.
      const gitFile = join(worktreePath, '.git');
      if (!existsSync(gitFile)) {
        return engineError(
          'E_RESUME_WORKTREE_INVALID',
          `Path ${worktreePath} exists but is not a valid git worktree (missing .git file).`,
          {
            details: { taskId, path: worktreePath },
            fix: `Remove the invalid directory and run 'cleo orchestrate spawn ${taskId}' without --resume.`,
          },
        );
      }

      // T12506 — resume takes the per-task lock like any spawn: a live
      // holder from another caller is refused, the same caller re-enters, a
      // dead holder's lock is reclaimed. It never runs `git worktree unlock`
      // and never registers the worktree for timeout cleanup: a resumed
      // worktree holds a previous agent's work and is never destroyed.
      try {
        // T13425 — a successor session resumes the task: an ended holder
        // session's lock is reclaimed (audited), even while the harness pid
        // recorded as its owner is alive.
        const resumeLock = acquireWorktreeTaskLock({
          projectHash: projectHashForResume,
          taskId,
          holder: resolveSpawnLockHolder({ sessionId: activeSessionId, agentId: spawnAgentId }),
          sessionProbe: await resolveLockSessionProbe(root, taskId),
        });
        auditWorktreeLockReclaim(root, taskId, worktreePath, resumeLock);
        spawnLock = { projectHash: projectHashForResume, token: resumeLock.record.token };
        attached = { path: worktreePath, branch: worktreeBranch };
      } catch (lockErr) {
        if (isWorktreeLockedError(lockErr)) {
          return engineError(lockErr.code, lockErr.message, {
            exitCode: lockErr.exitCode,
            details: { taskId, holder: lockErr.holder, lockPath: lockErr.lockPath },
            fix: lockErr.fix,
          });
        }
        throw lockErr;
      }

      // Build a minimal sdkWorktreeResult for downstream envelope consumers.
      // T14126: with the same env a fresh worktree gets (every isolation key
      // the prompt exports, and the git shim), not an empty one.
      const { buildWorktreeEnvVars } = await import('@cleocode/worktree');
      const { ensureGitShimDir } = await import('../spawn/branch-lock.js');
      const shim = ensureGitShimDir(root);
      sdkWorktreeResult = {
        path: worktreePath,
        branch: worktreeBranch,
        taskId,
        baseRef: '',
        projectHash: projectHashForResume,
        createdAt: new Date().toISOString(),
        locked: true,
        reused: true,
        envVars: buildWorktreeEnvVars(worktreePath, worktreeBranch, projectHashForResume, {
          dir: shim.dir,
          installed: shim.installed,
        }),
        preamble: '',
        hookResults: [],
        appliedPatterns: [],
      };

      spawnLogger.info(
        { taskId, worktreePath },
        'T10078 --resume: skipping worktree provisioning, attaching to existing worktree',
      );
    } else if (noWorktree) {
      // Explicit opt-out — log to audit so it's always traceable.
      getLogger('engine:orchestrate').info(
        { taskId },
        'T1140 --no-worktree: worktree provisioning skipped (audit logged)',
      );
      try {
        await accessor.appendLog({
          action: 'orchestrate.spawn.no-worktree',
          taskId,
          actor: 'orchestrate-engine',
          details: { reason: '--no-worktree flag set by caller', taskId },
        });
      } catch {
        // Audit log is best-effort — never block spawn.
      }
    } else {
      // Default: provision via the SDK dispatch layer (worktree-dispatch.ts).
      // Routes through @cleocode/worktree per D023 SDK-first contract.
      //
      // T1878: Provisioning errors are no longer swallowed. A failure here
      // means the spawn prompt's `## Worktree Setup` section would be omitted,
      // causing workers to hallucinate paths. Surface the error as a structured
      // LAFS envelope so callers can react programmatically.
      //
      // T9545: the spawnWorktree call is the historical hang site — wrap it
      // in the budget supervisor so a wedged git child cannot block forever.
      spawnLogger.info({ taskId, step: 'provision-worktree' }, 'provisioning worktree');
      // T9226 — spawn-clone-exclude: exclude heavyweight artefacts to keep
      // the worktree lean (T9337 removed per-task verifier exclusions).
      const { SPAWN_CLONE_EXCLUDE_PATTERNS } = await import('../orchestration/spawn-prompt.js');
      const isolationResolution = await resolveIsolation(
        async () => {
          const provisioned = await raceAgainstAbort(
            spawnWorktree(root, {
              taskId,
              spawnCloneExclude: SPAWN_CLONE_EXCLUDE_PATTERNS,
              ...(spawnScope ? { spawnScope } : {}),
              // T12506 — recorded in the per-task worktree lock.
              holder: resolveSpawnLockHolder({ sessionId: activeSessionId, agentId: spawnAgentId }),
              // T13425 — an ended holder session releases the lock.
              sessionProbe: await resolveLockSessionProbe(root, taskId),
              ...(noInstall ? { skipInstall: true } : {}),
              // T14027 — only the base commit differs from a normal spawn.
              ...(worktreeBase !== undefined ? { baseRef: worktreeBase } : {}),
            }),
            budgetCtrl.signal,
            'provision-worktree',
          );
          auditWorktreeLockReclaim(root, taskId, provisioned.path, provisioned.lock);
          return provisioned;
        },
        { failClosed: true },
      );
      if (isolationResolution.kind === 'isolated') {
        sdkWorktreeResult = isolationResolution.result;
        worktreePath = sdkWorktreeResult.path;
        worktreeBranch = sdkWorktreeResult.branch;
        attached = { path: worktreePath, branch: worktreeBranch };
        // T9545 — record for the timeout supervisor so auto-cleanup can target
        // this exact worktree if a later pipeline step blows the budget.
        // T12506 — only a worktree THIS spawn created is ours to clean up; a
        // re-attached one holds a previous holder's work and is never removed.
        if (!sdkWorktreeResult.reused) {
          partialState.worktreePath = worktreePath;
          partialState.worktreeBranch = worktreeBranch;
        }
        if (sdkWorktreeResult.lock) {
          spawnLock = {
            projectHash: sdkWorktreeResult.projectHash,
            token: sdkWorktreeResult.lock.record.token,
          };
        }
        const extResult =
          sdkWorktreeResult as import('@cleocode/contracts').CreateWorktreeResult & {
            appliedExcludePatterns?: string[];
          };
        appliedWorktreeExcludePatterns = extResult.appliedExcludePatterns ?? [
          ...SPAWN_CLONE_EXCLUDE_PATTERNS,
        ];
      } else {
        const wtErr = isolationResolution.error;
        const message = wtErr instanceof Error ? wtErr.message : String(wtErr);
        getLogger('engine:orchestrate').error(
          { taskId, err: wtErr },
          `T1878 worktree provisioning failed for ${taskId}: ${message}`,
        );

        // T12506 — only a worktree THIS invocation freshly created is removed,
        // by createWorktree itself under the task lock (T14407). Every other
        // failure — a lock refusal, a lock I/O error, a dirty branch, an
        // invalid path, a failure while re-attaching — left a pre-existing,
        // possibly live worktree behind that holds its holder's work.
        const cleanup = failedProvisionCleanup(wtErr);
        if (cleanup === undefined) {
          const refusalCode = (wtErr as { code?: unknown } | null)?.code;
          // T16591: the budget ran out while provisioning; what it left is unknown.
          if (refusalCode === 'E_TIMEOUT') return await buildTimeoutEnvelope('provision-worktree');
          const code =
            typeof refusalCode === 'string' && refusalCode.startsWith('E_')
              ? refusalCode
              : 'E_WORKTREE_PROVISION_FAILED';
          return engineError(code, message, {
            ...(isWorktreeLockedError(wtErr) ? { exitCode: wtErr.exitCode } : {}),
            details: {
              taskId,
              cleanup: 'skipped — no worktree was created by this spawn; nothing was removed',
              ...(isWorktreeLockedError(wtErr)
                ? { holder: wtErr.holder, lockPath: wtErr.lockPath, reason: wtErr.reason }
                : {}),
            },
            fix: isWorktreeLockedError(wtErr)
              ? wtErr.fix
              : `Inspect the existing worktree/branch for ${taskId} (\`git worktree list\`, \`git branch --list task/${taskId}\`); nothing was removed.`,
          });
        }

        // T10078 — an orphan worktree + task branch would otherwise remain.
        const cleanupNote = cleanup.worktreeRemoved
          ? 'Orphan worktree cleaned up'
          : (cleanup.error ?? 'Worktree kept');

        return engineError('E_WORKTREE_PROVISION_FAILED', message, {
          details: { taskId, cause: message, cleanup: cleanupNote },
          fix: `Check git repository state, branch availability, and disk space. Run \`git worktree list\` and \`git branch --list task/${taskId}\` to diagnose.${
            cleanup.worktreeRemoved ? '' : ` ${keptWorktreeAdvice(taskId)}`
          }`,
        });
      }
    }

    // Route every spawn through the canonical composer (T932). Atomicity,
    // harness-hint dedup, resolved-agent metadata, and traceability meta are
    // all populated here — prepareSpawn/buildSpawnPrompt are NOT called
    // directly from this path anymore.
    //
    // T1140: worktreePath and worktreeBranch are passed through so the
    // composer can emit the `## Worktree Setup (REQUIRED)` section in the
    // prompt body (replacing the old preamble prepend pattern from T1118).
    //
    // T9545: bounded by the overall spawn budget — a stalled DB or composer
    // step now surfaces as E_TIMEOUT instead of wedging the parent.
    spawnLogger.info({ taskId, step: 'compose-prompt' }, 'generating spawn prompt');
    // T14869: the worker's calls from its worktree resolve its own session.
    if (worktreePath) await bindSpawnWorktree(worktreePath, activeSessionId, root);
    const worktreeMcp =
      worktreePath && prepareWorkerMcp
        ? await writeWorktreeMcp(
            prepareWorkerMcp,
            worktreePath,
            (await accessor.loadSingleTask(taskId))?.labels,
          )
        : undefined;
    // T14775 AC3: the opt-out from publishing is audited, never silent.
    if (localOnlyCheck.localOnly)
      recordLocalOnlySpawn(root, {
        taskId,
        reason: localOnlyCheck.localOnly.reason,
        sessionId: activeSessionId,
      });
    const payload = await raceAgainstAbort(
      composeTaskPrompt(
        taskId,
        root,
        {
          tier,
          sessionId: activeSessionId,
          workerSession: spawnSession.identity,
          coordinatorSessionId,
          protocol: protocolType,
          worktreePath,
          worktreeBranch,
          ...(leadMailbox ? { leadMailbox } : {}),
          spawnCloneExclude: appliedWorktreeExcludePatterns,
          ...(localOnlyCheck.localOnly ? { localOnly: localOnlyCheck.localOnly } : {}),
          // T10430 — forward the atomicity waiver into the composer's scope
          // option so workers without explicit AC.files can be spawned when
          // an orchestrator passes `--orchestrator-defer`.
          ...(atomicityScope ? { atomicityScope } : {}),
        },
        worktreePath ? undefined : verifiedLead,
      ),
      budgetCtrl.signal,
      'compose-prompt',
    );

    // Surface atomicity violations as a first-class error envelope so callers
    // can react programmatically. The full verdict is attached to
    // `error.details.atomicity` so diagnostics are preserved. The pre-check
    // above already refused these; this guards a task edited in between.
    if (!payload.atomicity.allowed)
      return nameKeptWorktree(atomicityRefusal(taskId, payload), taskId, attached);

    // T1140: The worktree section is now emitted by buildSpawnPrompt (inside
    // composeSpawnForTask above) as `## Worktree Setup (REQUIRED)`. The prompt
    // is used as-is — no legacy preamble prepend needed for SDK results.
    const finalPrompt = payload.prompt;

    // Build a WorktreeSpawnResult-compatible envelope from the SDK result so
    // harness adapters that read worktree/worktreeEnv/worktreeCwd continue to
    // work without modification (backward-compat shim).
    //
    // T11343 — merge the per-agent identity into the worktree env so harness
    // adapters that spawn from `worktreeEnv` inject the agent's OWN
    // `CLEO_SESSION_ID` / `CLEO_AGENT_ID`, not the orchestrator's. Only set
    // when non-empty so an unallocated identity never clobbers.
    // T15383: NEVER emit signing tokens (admin, session, or bootstrap) into
    // `orchestrateSpawn`'s JSON `data.worktreeEnv` output, argv, or logs.
    // Signing tokens are provisioned strictly on direct process execution
    // (`orchestrateSpawnExecute`). Strip any signing secret from worktree env.
    const identityEnv: Record<string, string> = {};
    if (activeSessionId) identityEnv.CLEO_SESSION_ID = activeSessionId;
    if (spawnAgentId) identityEnv.CLEO_AGENT_ID = spawnAgentId;
    const sanitizeJsonWorktreeEnv = (raw: Record<string, string>): Record<string, string> => {
      const clean: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (
          key === 'CLEO_SIGNING_ADMIN_TOKEN' ||
          key === 'CLEO_SIGNING_TOKEN' ||
          key === 'CLEO_SIGNING_BOOTSTRAP_TOKEN'
        ) {
          continue;
        }
        clean[key] = value;
      }
      return clean;
    };
    const worktreeAdapterResult: import('@cleocode/contracts').WorktreeSpawnResult | null =
      sdkWorktreeResult
        ? {
            worktree: {
              path: sdkWorktreeResult.path,
              branch: sdkWorktreeResult.branch,
              taskId: sdkWorktreeResult.taskId,
              baseRef: sdkWorktreeResult.baseRef,
              projectHash: sdkWorktreeResult.projectHash,
              createdAt: sdkWorktreeResult.createdAt,
              locked: sdkWorktreeResult.locked,
            },
            envVars: sanitizeJsonWorktreeEnv({ ...sdkWorktreeResult.envVars, ...identityEnv }),
            cwd: sdkWorktreeResult.path,
            preamble: sdkWorktreeResult.preamble,
          }
        : null;

    // T9545 — last major step before return: persist-state. The envelope
    // returned here is what callers consume to dispatch the agent.
    spawnLogger.info(
      { taskId, step: 'persist-state', elapsedMs: Date.now() - spawnStartedAt },
      'persisting spawn envelope',
    );

    // Return shape: `prompt` at the top level is the primary payload every
    // caller should consume. `atomicity` + `meta` surface the T932 composer
    // guarantees. `spawnContext` mirrors the prompt for legacy readers.
    if (spawnLease !== null) {
      // T14133: on success the lease ends with this session (its end or its
      // heartbeat finds it by id). A failed spawn never re-tags a reused lease.
      const tagged = updateAgentLease(spawnLease.id, (cur) => ({
        ...cur,
        sessionId: activeSessionId,
      }));
      if (tagged === null) writeAgentLease({ ...spawnLease, sessionId: activeSessionId });
    } else {
      // T14805: no lease came from the governor (RESOURCES_MODE=off, or its state was not
      // writable), yet the lane cap counts leases: write one now, so the running session
      // holds the slot for its whole life and not only for the reservation's 5 minutes.
      laneLeaseHeld = await holdLaneLease(taskId, root, activeSessionId, undefined);
    }
    spawnSucceeded = true;
    return {
      success: true,
      data: {
        taskId,
        // T14805 follow-up: the lane this spawn was admitted to (holders, queue, limits).
        lane: laneState,
        prompt: finalPrompt,
        // T13494: identity, persona and role named separately (see OrchestrateSpawnResult).
        agentId: spawnAgentId,
        persona: payload.agentId,
        role: payload.role,
        tier: payload.tier,
        harnessHint: payload.harnessHint,
        atomicity: payload.atomicity,
        meta: payload.meta,
        workerSession: spawnSession.identity,
        coordinatorSessionId,
        // T1118 L1+L2 / T1140 — worktree binding for harness adapters.
        worktree: worktreeAdapterResult?.worktree ?? null,
        worktreeEnv: worktreeAdapterResult?.envVars ?? null,
        worktreeCwd: worktreeAdapterResult?.cwd ?? null,
        // T13524 — whether dependencies were installed, and what to run if not.
        install: sdkWorktreeResult?.install ?? null,
        ...(worktreeMcp ? { worktreeMcp } : {}),
        spawnContext: {
          taskId: payload.taskId,
          protocol: payload.meta.protocol,
          protocolType: protocolType || payload.meta.protocol,
          tier: payload.tier,
          prompt: finalPrompt,
          workerSession: spawnSession.identity,
          coordinatorSessionId,
          protocolResolution: payload.meta.protocolResolution,
        },
        protocolType: protocolType || payload.meta.protocol,
        sessionId: activeSessionId,
      },
    };
  } catch (err: unknown) {
    // T14490 — a thrown CleoError keeps its own code name, exit code and fix.
    // The custody read opens the store before any pipeline step, so a store
    // refusal (E_STORE_RESTORING, E_WORKTREE_BUILD_SCHEMA) reaches this catch:
    // it must not surface as a bare numeric code with its fix dropped.
    if (err instanceof CleoError)
      return nameKeptWorktree(cleoErrorToEngineResult(err), taskId, attached);
    const code = (err as { code?: string }).code ?? 'E_GENERAL';
    // T9545 — when our budget supervisor aborts a step, the helper throws
    // an Error with `code === 'E_TIMEOUT'`. Surface a structured envelope
    // AND run bounded auto-cleanup on the partial worktree (Saga T10176 /
    // D010 — reversed the original "preserve partial state" decision).
    if (code === 'E_TIMEOUT') {
      // Best-effort: extract the step name from the message so the envelope
      // tells the caller exactly which step blew the budget.
      const message = (err as Error).message;
      const stepMatch = /step '([^']+)'/.exec(message);
      const step = (stepMatch?.[1] ?? 'budget-exceeded') as SpawnPipelineStep;
      return await buildTimeoutEnvelope(step);
    }
    return nameKeptWorktree(
      engineError(code, (err as Error).message, { fix: codedError(err)?.fix }),
      taskId,
      attached,
    );
  } finally {
    // T9545 — always release the budget timer so the Node event loop can exit.
    clearTimeout(budgetTimer);
    // T12506 — a failed spawn must not keep the task locked for the TTL.
    if (spawnLock && !spawnSucceeded) {
      releaseWorktreeTaskLock(spawnLock.projectHash, taskId, spawnLock.token);
    }
    // T12502 — a failed spawn must not strand the task claim or the session.
    if (spawnClaim && !spawnSucceeded) {
      await abandonSpawnSession(spawnClaim.root, taskId, spawnClaim.resolution);
    }
    // T14133 — nor the agent-session slot.
    // A reused lease (a resume) still belongs to the task's working session.
    if (spawnLease !== null && !spawnLeaseReused && !spawnSucceeded) {
      releaseAgentLease(spawnLease.id);
    }
    // T14805 — the lane slot: freed on failure, handed to the lease on success (the
    // governor's, or the lane's own when the governor gave none). Only a lease that
    // could not be written keeps the reservation, until it lapses.
    if (laneReservation !== null && (!spawnSucceeded || spawnLease !== null || laneLeaseHeld)) {
      await releaseLaneSlot(
        laneReservation,
        partialState.rootResolved ?? getProjectRoot(projectRoot),
      );
    }
  }
}

/**
 * T14805: admit a spawn to its lane, or queue it when the lane already runs its cap of
 * sessions or the machine load is above the threshold. Nothing is provisioned for a
 * queued spawn; the refusal names the sessions that hold the lane and its place in
 * the queue, and tells the caller when to retry. An admitted spawn holds a reserved
 * slot (`reservation`) the caller gives back with {@link releaseLaneSlot}.
 *
 * Fails closed (T14805 follow-up): a queue that cannot be read, written or locked
 * refuses the spawn with a retryable `E_SPAWN_LANE_UNAVAILABLE` and a fix, so the cap
 * is never silently skipped; the refusal is logged and written to the lane audit log.
 *
 * @param taskId - The task to spawn.
 * @param projectRoot - The project (lane) root.
 * @param override - A reason that bypasses both limits.
 * @returns The retryable refusal, or the reservation to go on with.
 */
async function laneAdmit(
  taskId: string,
  projectRoot: string | undefined,
  override: { reason: string } | undefined,
): Promise<
  | { readonly refusal: EngineResult }
  | { readonly reservation: string | null; readonly lane: LaneSpawnState }
> {
  const {
    admitSpawnToLane,
    auditLaneEvent,
    laneQueueFile,
    laneQueuedMessage,
    LANE_LOCK_WAIT_MS,
    LANE_QUEUED_CODE,
    LANE_RETRY_AFTER_MS,
    LANE_UNAVAILABLE_CODE,
  } = await import('./lane-admission.js');
  if (override !== undefined && override.reason.trim().length < 10) {
    const message =
      '--override needs --override-reason "<why>" of at least 10 characters; it is written to .cleo/audit/spawn-override.jsonl';
    return {
      // @sync-invariant none:input-shape a bypass without a stated reason is refused before any write
      refusal: engineError('E_INVALID_INPUT', message),
    };
  }
  const root = getProjectRoot(projectRoot);
  let admission: Awaited<ReturnType<typeof admitSpawnToLane>>;
  try {
    admission = await admitSpawnToLane(taskId, root, override);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const lockFile = laneQueueFile(root) + '.lock';
    getLogger('engine:orchestrate').warn(
      { taskId, err: message },
      'lane admission failed: the spawn queue could not be read, written or locked; spawn refused (retryable)',
    );
    auditLaneEvent(root, { action: 'spawn.lane-admission-failed', taskId, error: message });
    return {
      // @sync-invariant none:local-only the lane queue is a local file; nothing was claimed or provisioned
      refusal: engineError(
        LANE_UNAVAILABLE_CODE,
        'spawn refused: the lane queue could not be locked within ' +
          Math.round(LANE_LOCK_WAIT_MS / 1000) +
          's or read/written (' +
          message +
          '). Nothing was claimed or provisioned. Retry after ' +
          Math.round(LANE_RETRY_AFTER_MS / 1000) +
          's.',
        {
          exitCode: 75,
          details: {
            retryable: true,
            retryAfterMs: LANE_RETRY_AFTER_MS,
            taskId,
            lockFile,
            error: message,
          },
          fix:
            'Retry after ' +
            Math.round(LANE_RETRY_AFTER_MS / 1000) +
            's. If it keeps failing and no cleo spawn is running, check ' +
            lockFile +
            ' (a lock older than 10s is taken over automatically). --override does not help here: it needs the same lane lock and queue file. Retry.',
        },
      ),
    };
  }
  if (admission.admitted) {
    return {
      reservation: admission.reservation,
      lane: {
        overridden: admission.overridden,
        holders: admission.holders,
        queue: admission.queue,
        load1: admission.load1,
        maxPerLane: admission.limits.maxPerLane,
        loadQueueThreshold: admission.limits.loadQueueThreshold,
      },
    };
  }
  return {
    // @sync-invariant none:local-only a queued spawn writes only its place in the local lane queue
    refusal: engineError(LANE_QUEUED_CODE, laneQueuedMessage(admission), {
      exitCode: 75,
      details: {
        queued: true,
        why: admission.why,
        taskId,
        holders: admission.holders,
        queue: admission.queue,
        position: admission.position,
        load1: admission.load1,
        maxPerLane: admission.limits.maxPerLane,
        loadQueueThreshold: admission.limits.loadQueueThreshold,
        retryAfterMs: admission.retryAfterMs,
      },
      fix: 'Retry after retryAfterMs; queued spawns start in order. To bypass: --override --override-reason "<why>".',
    }),
  };
}

/**
 * T14805: give back a lane reservation (the spawn failed, or its lease now holds the
 * slot). Best-effort: a reservation that cannot be given back lapses on its own.
 *
 * @param token - The reservation, or null when there is none.
 * @param projectRoot - The lane.
 */
async function releaseLaneSlot(token: string | null, projectRoot: string): Promise<void> {
  if (token === null) return;
  try {
    const { releaseLaneReservation } = await import('./lane-admission.js');
    releaseLaneReservation(token, projectRoot);
  } catch (err) {
    getLogger('engine:orchestrate').warn(
      { err: err instanceof Error ? err.message : String(err) },
      'lane reservation not released; it lapses on its own',
    );
  }
}

/**
 * T14805: hold a running worker's lane slot with an agent-session lease, carrying its
 * process when CLEO started it (spawn-execute), so the lane counts it while it runs and
 * its task's completion can end it. A task that already holds a lease (a resume) keeps
 * it, with the new process; the change is made under the lease's lock.
 * Fails open: a lease that cannot be written is logged and audited.
 *
 * @returns True when the lease was written.
 */
async function holdLaneLease(
  taskId: string,
  projectRoot: string,
  sessionId: string | null,
  ownership: { readonly pid?: number; readonly pgid?: number } | undefined,
): Promise<boolean> {
  try {
    const { resolve } = await import('node:path');
    const { randomUUID } = await import('node:crypto');
    const { liveAgentLeases } = await import('../resources/agent-lease.js');
    const { processHostKey } = await import('../store/writer-lease.js');
    const { taskClaimLeaseMs } = await import('../store/task-claim.js');
    const root = resolve(projectRoot);
    const now = Date.now();
    const pid = typeof ownership?.pid === 'number' ? ownership.pid : null;
    // Only a group CLEO started the worker in (it leads it) is the worker's own.
    const pgid =
      typeof ownership?.pgid === 'number' && (pid === null || ownership.pgid === pid)
        ? ownership.pgid
        : null;
    // A packet spawn has no process to record yet: its first heartbeat probes for one.
    const known = pid !== null || pgid !== null;
    const proc = known
      ? { pid, pgid, procStartedAtMs: now, procHost: processHostKey(), procProbed: true }
      : {};
    const held = liveAgentLeases().find((l) => l.taskId === taskId && l.projectRoot === root);
    const updated =
      held === undefined
        ? null
        : updateAgentLease(held.id, (cur) => ({
            ...cur,
            ...proc,
            sessionId: sessionId ?? cur.sessionId,
            expiresAtMs: Math.max(cur.expiresAtMs, now + taskClaimLeaseMs()),
          }));
    if (updated === null) {
      writeAgentLease({
        id: randomUUID(),
        taskId,
        projectRoot: root,
        sessionId,
        takenAtMs: now,
        expiresAtMs: now + taskClaimLeaseMs(),
        ...proc,
      });
    }
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getLogger('engine:orchestrate').warn(
      { taskId, err: message },
      'spawn-execute worker lease not written; the lane does not count this worker',
    );
    try {
      const { auditLaneEvent } = await import('./lane-admission.js');
      auditLaneEvent(projectRoot, { action: 'spawn.lease-write-failed', taskId, error: message });
    } catch {
      // the warning carries it
    }
    return false;
  }
}
