/**
 * `cleo done` / `cleo verify --auto` — record every required gate in one write.
 *
 * {@link recordTaskDone} turns the read-only plan from
 * {@link deriveTaskEvidence} into recorded gates, in a fixed order that keeps
 * every slow step OUTSIDE the task write transaction:
 *
 *  1. plan — change set, gate evidence, AC links, blockers (git and gh only);
 *  2. tools — `lint` and `typecheck` in parallel, then `test`, each through the
 *     ADR-061 resolver and cache (`runToolCached`, under its global semaphore
 *     and memory caps); a cached result is reused, a failure stops here;
 *  3. typed gates — executed once by `previewTaskGates` (which caches each
 *     pass, T12621) ONLY with `--run-typed`; since T13521 (owner decision)
 *     `cleo done` otherwise executes no typed gate command; a failure stops here;
 *  4. write — ONE `validateGateVerify` call with per-gate evidence
 *     (`gateEvidence`), which parses and validates every atom through the
 *     existing `parseEvidence` → `validateAtom` → gate minimum →
 *     `checkTaskEvidenceContext` path, serves the typed gates from the cache
 *     (cache-only by default; a linked gate with no cached pass refuses with
 *     `E_GATE_NOT_CACHED`), and persists all gates in a single transaction.
 *
 * Tool atoms re-enter `validateAtom` at step 4, where they hit the cache entry
 * step 2 wrote — the same key, because the tools ran in the same execution
 * root the validator resolves. That is why a plan whose change set lives in the
 * task's worktree refuses to run from the main checkout: the validator would
 * measure the wrong tree.
 *
 * There is no override: `CLEO_OWNER_OVERRIDE` is refused by the multi-gate
 * write and stays a single-gate `cleo verify` path. Completion is the caller's
 * next step (`cleo done` dispatches `tasks.complete`, unchanged).
 *
 * Spec: `verify-streamlined-design` §3.2 steps 3-7 and §4.
 *
 * @task T12625
 */

import type {
  DoneBlockedDetails,
  DonePlan,
  DonePlanBlocker,
  DoneRecordResult,
  DoneToolResult,
  VerificationGate,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { type EngineResult, engineError, engineSuccess } from '../engine-result.js';
import { CleoError } from '../errors.js';
import { cleoErrorToEngineResult } from '../errors-to-engine.js';
import { getProjectRoot } from '../paths.js';
import { createTaskCommandContext } from './command-context.js';
import { type DeriveTaskEvidenceOptions, deriveTaskEvidence } from './done-plan.js';
import type { ToolRunResult } from './tool-cache.js';
import { type CanonicalTool, resolveToolCommand } from './tool-resolver.js';

/** A tool run as `recordTaskDone` needs it; injectable for tests. */
export type DoneToolRunner = (
  tool: string,
  storeRoot: string,
  executionRoot: string,
) => Promise<{
  exitCode: number | null;
  cacheHit: boolean;
  durationMs: number;
  timedOut: boolean;
  tail: string;
  /**
   * Why the run is a kill, not a result (T13013): the `E_EVIDENCE_TOOL_KILLED`
   * message, set when it was killed by a signal or for resources.
   */
  killed?: string;
}>;

/** One typed gate whose `previewTaskGates` result could not be cached (T15860). */
export interface DoneTypedGateUncached {
  /** Criterion index in `task.acceptance`. */
  index: number;
  /** Requirement id, when declared. */
  req?: string;
  /** Why `previewTaskGates` did not cache the result. */
  reason: string;
  /** Actionable remediation when the refusal names a fixable input path. */
  fix?: string;
}

/** Typed-gate execution before the write; injectable for tests. */
export type DoneTypedGateRunner = (
  storeRoot: string,
  taskId: string,
) => Promise<{
  gateCount: number;
  passed: boolean;
  failing: string[];
  /** Uncached entries from `previewTaskGates` (`preview.cache.entries`, T15860). */
  uncached?: DoneTypedGateUncached[];
}>;

/** The single multi-gate write; injectable for tests. */
export type DoneGateWriter = (
  storeRoot: string,
  params: {
    taskId: string;
    gateEvidence: Partial<Record<VerificationGate, string | readonly string[]>>;
    /** Execute uncached typed gates in the write (`--run-typed` with the cache off). */
    runTyped?: boolean;
    /** `--shared-evidence`: acknowledge an atom reused across >3 tasks (T14072). */
    sharedEvidence?: boolean;
    sessionId?: string;
    agent?: string;
  },
) => Promise<EngineResult<{ passed: boolean }>>;

/** Options for {@link recordTaskDone}. */
export interface RecordTaskDoneOptions extends DeriveTaskEvidenceOptions {
  /** Agent recorded as the gate author. */
  agent?: string;
  /** Session for the audit trail; defaults to the caller's bound session. */
  sessionId?: string;
  /** Injectable slow steps (tests assert their order). */
  steps?: { runTool?: DoneToolRunner; runTypedGates?: DoneTypedGateRunner; write?: DoneGateWriter };
  /**
   * `cleo done --if-match`: the task version (`updatedAt`) the caller read.
   * Checked before anything is recorded — once on entry and again right
   * before the gate write — and a mismatch returns `E_CONFLICT` with nothing
   * written. Recording the gates advances the version, so the completion that
   * follows uses its own post-record read, never this value. A single-task
   * guard: {@link recordTasksDone} refuses it.
   *
   * @task T12503
   */
  expectedUpdatedAt?: string;
  /**
   * `cleo done --run-typed` (T13521): execute the task's typed gates (via
   * `previewTaskGates`, which caches each pass) before the write. Without it
   * `cleo done` executes no typed gate command: the write reads passes cached
   * by `cleo verify --run` and refuses a linked gate that has none.
   */
  runTyped?: boolean;
  /**
   * `cleo done --shared-evidence` (T14072): acknowledge that an evidence atom
   * (`ci:<pr>`, `pr:<n>`) is applied to more than three tasks in the session,
   * exactly as `cleo verify --shared-evidence` does. Without it the write warns
   * `W_EVIDENCE_AUDIT_MISS`, or refuses under `CLEO_STRICT_EVIDENCE=1`.
   */
  sharedEvidence?: boolean;
}

/**
 * Return `E_CONFLICT` when the task no longer has the caller's expected
 * version (`cleo done --if-match`), or null when it matches or no version was
 * given.
 */
async function versionConflict(
  storeRoot: string,
  taskId: string,
  expectedUpdatedAt: string | undefined,
): Promise<EngineResult<DoneRecordResult> | null> {
  if (expectedUpdatedAt === undefined) return null;
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const { assertTaskVersion } = await import('../store/task-version.js');
  const task = await (await getTaskAccessor(storeRoot)).loadSingleTask(taskId);
  if (!task) return null; // deriveTaskEvidence reports the missing task.
  try {
    assertTaskVersion(taskId, task, expectedUpdatedAt);
    return null;
  } catch (err) {
    // @sync-invariant none:input-shape a stale --if-match version is refused before any gate is recorded
    return cleoErrorToEngineResult<DoneRecordResult>(err, 'E_CONFLICT', 'Task version conflict');
  }
}

/**
 * Default tool runner: resolve through ADR-061 and run through its cache.
 *
 * @internal Exported for tests only.
 */
export const defaultRunTool: DoneToolRunner = async (tool, storeRoot, executionRoot) => {
  if (tool === 'test-affected') {
    const { planAffectedTestRun } = await import('./affected-packages.js');
    const affected = await planAffectedTestRun(storeRoot, executionRoot, { wait: true });
    if (!affected.ok) {
      return {
        exitCode: null,
        cacheHit: false,
        durationMs: 0,
        timedOut: false,
        tail: affected.reason,
      };
    }
    const { runToolCached } = await import('./tool-cache.js');
    const r = await runToolCached(affected.command, storeRoot, { executionRoot });
    return toolOutcome(
      r,
      `tool:test-affected (affected: ${affected.command.cmd})`,
      affected.command.canonical,
    );
  }
  // T12964: package.json scripts and tsconfig describe the code under test,
  // so they are read in the execution root, exactly as `validateTool` does.
  const { evidenceProjectContext } = await import('./affected-packages.js');
  const resolved = resolveToolCommand(tool, storeRoot, {
    executionRoot,
    projectContext: evidenceProjectContext(storeRoot, executionRoot),
  });
  if (!resolved.ok) {
    return {
      exitCode: null,
      cacheHit: false,
      durationMs: 0,
      timedOut: false,
      tail: resolved.reason,
    };
  }
  const { runToolCached } = await import('./tool-cache.js');
  const r = await runToolCached(resolved.command, storeRoot, { executionRoot });
  return toolOutcome(r, `tool:${tool} (${resolved.command.cmd})`, resolved.command.canonical);
};

/** A cached tool run as {@link DoneToolRunner} returns it, with its kill (T13013). */
async function toolOutcome(
  r: ToolRunResult,
  label: string,
  canonical: CanonicalTool,
): Promise<Awaited<ReturnType<DoneToolRunner>>> {
  const { killedValidation } = await import('./evidence.js');
  const killed = r.timedOut ? null : killedValidation(label, canonical, r);
  return {
    exitCode: r.exitCode,
    cacheHit: r.cacheHit,
    durationMs: r.cacheHit ? 0 : r.durationMs,
    timedOut: r.timedOut,
    tail: (r.stderrTail || r.stdoutTail).trim().slice(-400),
    ...(killed !== null ? { killed: killed.reason } : {}),
  };
}

/** Default typed-gate runner: `previewTaskGates`, which caches each pass (T12621). */
const defaultRunTypedGates: DoneTypedGateRunner = async (storeRoot, taskId) => {
  const { previewTaskGates } = await import('./gate-preview.js');
  const preview = await previewTaskGates(storeRoot, { taskId });
  const uncached: DoneTypedGateUncached[] = (preview.cache?.entries ?? [])
    .filter((e): e is typeof e & { reason: string } => !e.cached && typeof e.reason === 'string')
    .map((e) => ({
      index: e.index,
      ...(e.req ? { req: e.req } : {}),
      reason: e.reason,
      ...(e.fix ? { fix: e.fix } : {}),
    }));
  return {
    gateCount: preview.gateCount,
    passed: preview.passed,
    failing: preview.results
      .filter((r) => r.result === 'fail' || r.result === 'error')
      .map((r) => `${r.req ?? `#${r.index}`} (${r.kind}): ${r.errorMessage ?? r.result}`),
    ...(uncached.length > 0 ? { uncached } : {}),
  };
};

/** Format uncached `preview.cache.entries` items with their reason and fix (T15860). */
function formatUncachedCacheEntries(entries: readonly DoneTypedGateUncached[]): {
  details: string[];
  fixes: string[];
} {
  const details = entries.map(
    (e) => `${e.req ?? `#${e.index}`}: ${e.reason}${e.fix ? `. ${e.fix}` : ''}`,
  );
  const fixes = [...new Set(entries.flatMap((e) => (e.fix ? [e.fix] : [])))];
  return { details, fixes };
}

/** Default writer: the existing gate write, with per-gate evidence. */
const defaultWrite: DoneGateWriter = async (storeRoot, params) => {
  const { validateGateVerify } = await import('../validation/engine-ops.js');
  const result = await validateGateVerify(storeRoot, params);
  return result.success ? engineSuccess({ passed: result.data.passed }) : result;
};

function blocked(
  plan: DonePlan,
  blocker: DonePlanBlocker,
  recordedGates: VerificationGate[] = [],
): EngineResult<DoneRecordResult> {
  const details: DoneBlockedDetails = {
    blocker: blocker.code,
    ...(blocker.cause ? { cause: blocker.cause } : {}),
    next: blocker.next,
    recordedGates,
    plan,
  };
  // @sync-invariant task.done.evidence a gate whose evidence the plan cannot prove stops cleo done before the verification write and the completion
  return engineError('E_DONE_BLOCKED', blocker.message, { details, fix: blocker.next.command });
}

/** Step 2: lint + typecheck in parallel, then test; stop at the first failure. */
async function runPlannedTools(
  plan: DonePlan,
  storeRoot: string,
  runTool: DoneToolRunner,
): Promise<{ results: DoneToolResult[]; blocker?: DonePlanBlocker }> {
  const root = plan.changeSet.executionRoot;
  const context = createTaskCommandContext(storeRoot, root);
  const runnable = plan.toolRuns.filter((r) => r.cache !== 'not-applicable');
  const results: DoneToolResult[] = [];
  const waves = [
    runnable.filter((r) => r.tool !== 'test'),
    runnable.filter((r) => r.tool === 'test'),
  ];
  for (const wave of waves) {
    const outcomes = await Promise.all(
      wave.map(async (r) => ({ run: r, out: await runTool(r.tool, storeRoot, root) })),
    );
    for (const { run, out } of outcomes) {
      results.push({
        tool: run.tool,
        gate: run.gate,
        exitCode: out.exitCode,
        cacheHit: out.cacheHit,
        durationMs: out.durationMs,
      });
    }
    const failed = outcomes.find(({ out }) => out.exitCode !== 0);
    if (failed) {
      const { run, out } = failed;
      return {
        results,
        blocker: {
          code: 'tool-failed',
          message: out.timedOut
            ? `tool:${run.tool} exceeded its deadline in ${root}.`
            : (out.killed ??
              `tool:${run.tool} failed (exit ${out.exitCode}) in ${root}: ${out.tail}`),
          next: {
            command:
              run.command === null
                ? context.cleo(`cleo done ${plan.taskId}`)
                : context.tool(run.command),
            why: `${run.gate} needs a passing ${run.tool} run on the recorded tree.`,
          },
          cause: out.timedOut
            ? 'E_EVIDENCE_TOOL_TIMEOUT'
            : out.killed !== undefined
              ? 'E_EVIDENCE_TOOL_KILLED'
              : 'E_EVIDENCE_TOOL_FAILED',
        },
      };
    }
  }
  return { results };
}

/**
 * Give a legacy task that holds acceptance but no criterion rows at all (OCG
 * T091: a REQ-only acceptance, no rows) its rows, built exactly as `cleo add`
 * builds them, so its typed gates can run and their results link to a
 * criterion (T13799). A task with any row is left alone: a mismatch stays a
 * refusal, never a silent repair. The zero-row check and the insert share one
 * transaction, so a concurrent acceptance edit (which writes its own rows)
 * wins. The rows are kept even if the done that follows is refused: they are
 * the normalized form of acceptance the task already has, which every other
 * writer maintains.
 */
async function backfillMissingAcRows(storeRoot: string, taskId: string): Promise<void> {
  const { getTaskAccessor } = await import('../store/data-accessor.js');
  const { buildFreshAcRows } = await import('./ac-table.js');
  const accessor = await getTaskAccessor(storeRoot);
  const task = await accessor.loadSingleTask(taskId);
  if (!task?.acceptance?.length) return;
  const rows = buildFreshAcRows(taskId, task.acceptance);
  await accessor.transaction(async (tx) => {
    if ((await tx.getAcRows(taskId)).length === 0) await tx.insertAcRows(rows);
  });
}

/**
 * Record every required gate a task lacks, in one write, from derived
 * evidence. Does not complete the task.
 *
 * @param taskId - Task to record.
 * @param opts - Planner options (`satisfies`, `prNumber`, roots) plus author,
 *   session and injectable steps.
 * @returns The recorded gates, or `E_DONE_BLOCKED` with one next step and
 *   the original cause in `details.cause`.
 * @example
 * ```ts
 * const r = await recordTaskDone('T123', { satisfies: 'all' });
 * if (!r.success) console.error(r.error.fix);
 * ```
 * @task T12625
 */
export async function recordTaskDone(
  taskId: string,
  opts: RecordTaskDoneOptions = {},
): Promise<EngineResult<DoneRecordResult>> {
  const storeRoot = opts.projectRoot ?? getProjectRoot();
  const staleOnEntry = await versionConflict(storeRoot, taskId, opts.expectedUpdatedAt);
  if (staleOnEntry) return staleOnEntry;
  await backfillMissingAcRows(storeRoot, taskId);
  let plan: DonePlan;
  try {
    // It will run the tests anyway, so it may queue for the test slot.
    plan = await deriveTaskEvidence(taskId, {
      ...opts,
      projectRoot: storeRoot,
      waitForTestSlot: true,
    });
  } catch (err) {
    // @sync-invariant task.done.evidence without a derived plan there is no proven evidence, so nothing is recorded or completed
    return cleoErrorToEngineResult<DoneRecordResult>(err, 'E_DONE_FAILED', 'cleo done failed');
  }
  // T12672: every plan-visible refusal (worktree, checkout, evidence the
  // validators would refuse) is already a plan blocker — one readiness check.
  // The reviewer needs recorded evidence. Only completion waits for the verdict.
  const first = plan.blockers.find((b) => b.code !== 'review-required');
  if (first) return blocked(plan, first);

  const steps = opts.steps ?? {};
  const context = createTaskCommandContext(storeRoot, plan.changeSet.executionRoot);
  const tools = await runPlannedTools(plan, storeRoot, steps.runTool ?? defaultRunTool);
  if (tools.blocker) return blocked(plan, tools.blocker);

  // T13521 (owner decision): typed gates execute only on request.
  const typed =
    plan.typedGates.length && opts.runTyped === true
      ? await (steps.runTypedGates ?? defaultRunTypedGates)(storeRoot, taskId)
      : { gateCount: 0, passed: true, failing: [] };
  if (!typed.passed) {
    const uncached = formatUncachedCacheEntries(typed.uncached ?? []);
    const failingText = typed.failing.join('; ');
    const extraUncached = (typed.uncached ?? [])
      .filter((e) => !failingText.includes(e.reason))
      .map((e) => `${e.req ?? `#${e.index}`}: ${e.reason}${e.fix ? `. ${e.fix}` : ''}`);
    const message =
      extraUncached.length > 0
        ? `Typed gate(s) failed: ${failingText} (not cached: ${extraUncached.join('; ')})`
        : `Typed gate(s) failed: ${failingText}`;
    return blocked(plan, {
      code: 'typed-gate-failed',
      message,
      next: {
        command: context.cleo(`cleo verify ${taskId} --run`),
        why:
          uncached.fixes.length > 0
            ? `${uncached.fixes.join('; ')}.`
            : 'Fix the failing typed gate and re-run.',
      },
    });
  }

  const pending = plan.gates.filter((g) => !g.passed && g.evidence !== null);
  const gateEvidence: Partial<Record<VerificationGate, string | string[]>> = Object.fromEntries(
    pending.map((g) => [g.gate, g.evidence as string]),
  );
  let verificationPassed = plan.gates.every((g) => g.passed);
  if (pending.length > 0) {
    let sessionId = opts.sessionId;
    if (sessionId === undefined) {
      const { resolveBoundSessionId } = await import('../store/session-store.js');
      sessionId = (await resolveBoundSessionId(storeRoot).catch(() => null)) ?? undefined;
    }
    const { readAllowCachedGates } = await import('./gate-result-cache.js');
    // D11151: every earlier own-branch PR is an ordered implemented attempt in
    // the SAME write as the primary, so all are recorded or none (review HIGH).
    if (plan.additionalImplemented?.length && gateEvidence.implemented) {
      gateEvidence.implemented = [
        ...plan.additionalImplemented,
        gateEvidence.implemented as string,
      ];
    }
    // T12503: the tools may have run for minutes — re-check the caller's
    // version immediately before the first write.
    const staleBeforeWrite = await versionConflict(storeRoot, taskId, opts.expectedUpdatedAt);
    if (staleBeforeWrite) return staleBeforeWrite;
    const written = await (steps.write ?? defaultWrite)(storeRoot, {
      taskId,
      gateEvidence,
      // The write itself is cache-only; with --run-typed and the cache turned
      // off, the gates must execute in the write (nothing was cached above).
      ...(opts.runTyped === true && !readAllowCachedGates(storeRoot) ? { runTyped: true } : {}),
      ...(opts.sharedEvidence === true ? { sharedEvidence: true } : {}),
      ...(opts.reviewedLinkage === true ? { reviewedLinkage: true } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
    });
    if (!written.success) {
      // T13521: a typed gate with no cached pass names the command that runs it.
      // T15860: when preview.cache already explained why a pass was not cached,
      // surface its reason (path) and fix instead of a bare cache-miss hint.
      const notCached = written.error.code === 'E_GATE_NOT_CACHED';
      const uncached =
        notCached && typed.uncached?.length
          ? formatUncachedCacheEntries(typed.uncached)
          : undefined;
      return blocked(plan, {
        code: 'evidence-refused',
        message: uncached
          ? `${written.error.message} (preview cache: ${uncached.details.join('; ')})`
          : written.error.message,
        next: notCached
          ? {
              command: context.cleo(`cleo verify ${taskId} --run`, `cleo done ${taskId}`),
              why: uncached
                ? uncached.fixes.length > 0
                  ? `${uncached.fixes.join('; ')}.`
                  : `Typed gate pass was not cached: ${uncached.details.join('; ')}.`
                : 'cleo done executes no typed gate: run them with cleo verify --run (it caches each pass), or pass --run-typed.',
            }
          : {
              command: context.cleo(`cleo done ${taskId} --plan`),
              why: 'The validators refused the derived evidence; the plan shows what changed.',
            },
        cause: written.error.code,
      });
    }
    verificationPassed = written.data.passed;
  }

  return engineSuccess({
    taskId,
    recordedGates: pending.map((g) => g.gate),
    alreadyPassed: plan.gates.filter((g) => g.passed).map((g) => g.gate),
    toolResults: tools.results,
    typedGateCount: typed.gateCount,
    verificationPassed,
    plan,
  });
}

/**
 * A tool runner shared by a batch: each (tool, execution root) pair runs once
 * and every later caller gets the same outcome. Keyed on the root as well as
 * the tool — two tasks whose work lives in different trees must each be
 * measured in their own tree.
 *
 * @param base - The runner that actually executes.
 * @returns A memoising runner.
 * @task T12628
 */
export function sharedToolRunner(base: DoneToolRunner): DoneToolRunner {
  const runs = new Map<string, ReturnType<DoneToolRunner>>();
  return (tool, storeRoot, executionRoot) => {
    const key = `${tool}\u0000${executionRoot}`;
    let run = runs.get(key);
    if (!run) {
      run = base(tool, storeRoot, executionRoot);
      runs.set(key, run);
    }
    return run;
  };
}

/** One task's outcome in a batch close. */
export interface BatchDoneEntry {
  /** Task the entry is for. */
  taskId: string;
  /** Its record result, or its `E_DONE_BLOCKED`. */
  result: EngineResult<DoneRecordResult>;
}

/**
 * Close several tasks shipped by one PR (T12628): each task is planned and
 * recorded on its own, and one task's blocker never stops the others. The
 * tools run once per execution root for the whole batch — every task shares
 * one memoised runner — and each task still gets its own validated write.
 * Shared evidence is NOT pre-acknowledged: the ADR-059 warning fires as for
 * any other reuse.
 *
 * @param taskIds - Tasks to record, in order.
 * @param opts - Shared options (`prNumber`, `satisfies`, roots, author, steps).
 * @returns One entry per task, in the given order.
 * @throws {CleoError} `ExitCode.INVALID_INPUT` when `expectedUpdatedAt` is set
 *   for more than one task (T12503).
 * @example
 * ```ts
 * const entries = await recordTasksDone(['T1', 'T2', 'T3'], { prNumber: 42 });
 * ```
 * @task T12628
 */
export async function recordTasksDone(
  taskIds: readonly string[],
  opts: RecordTaskDoneOptions = {},
): Promise<BatchDoneEntry[]> {
  // T12503: one version cannot describe several tasks.
  if (opts.expectedUpdatedAt !== undefined && taskIds.length > 1) {
    // @sync-invariant none:input-shape one --if-match version for several tasks is refused before anything is written
    throw new CleoError(
      ExitCode.INVALID_INPUT,
      '--if-match applies to one task; it cannot be used with several task ids',
      { fix: 'Pass one task id per call: cleo done <id> --if-match <updatedAt>' },
    );
  }
  const runTool = sharedToolRunner(opts.steps?.runTool ?? defaultRunTool);
  const entries: BatchDoneEntry[] = [];
  for (const taskId of taskIds) {
    entries.push({
      taskId,
      result: await recordTaskDone(taskId, { ...opts, steps: { ...opts.steps, runTool } }),
    });
  }
  return entries;
}
