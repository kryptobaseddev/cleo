/**
 * Typed-gate PREVIEW — run a task's `AcceptanceGate[]` and report the results
 * without recording anything.
 *
 * ## Why this exists (T12308)
 *
 * Typed gates had exactly one way to execute: as a side effect of
 * `cleo verify <id> --gate <g> --evidence <atoms>`. Every typed gate on the
 * task ran, implicitly, during a call whose stated purpose was to ATTEST a
 * different gate — and the only way to discover whether they would pass was to
 * make that attestation.
 *
 * The explicit driver had been documented since T768 and is still emitted into
 * every validation-stage spawn prompt ("Run `cleo verify <id> --run` and
 * capture output"), but the flag was dropped from the command, so an agent
 * following CLEO's own instruction got `Unknown flag` and had no supported way
 * to ask the question. Restoring it as a read-only operation is what makes the
 * two surfaces agree: `--run` observes, `--evidence` attests.
 *
 * Nothing here persists. No verification record, no receipt, no gate state —
 * which is also why it does not need the criterion bindings `runTaskGates`
 * builds: a result that is never stored cannot be mistaken for evidence later.
 * The one write is the ADR-061 result cache (T12621): a PASS is cached by gate
 * hash + HEAD + dirty-tree fingerprint, so the attesting write that follows
 * reuses it instead of executing the gate a second time. The cached observation
 * is re-bound to the task by that write; it is never itself a record.
 *
 * @task T12308
 * @task T12621
 */

import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import type {
  AcceptanceGateResult,
  Task,
  ValidateGateParams,
  ValidateGateRunResult,
} from '@cleocode/contracts';
import { readProjectInfoAtDirectorySync } from '../project-scope.js';
import { createOperationExecutionContext } from '../store/background-ops.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  captureGateCacheState,
  type GateCacheState,
  isCacheableGate,
  readAllowCachedGates,
} from './gate-result-cache.js';
import {
  captureGateInputs,
  extractTypedGates,
  gateTreeFor,
  resolveTypedGateRoot,
  runGates,
  typedGateAdmissionMs,
} from './gate-runner.js';

function gateInputFix(reason: string | undefined): string | undefined {
  if (reason?.startsWith('Typed input escapes the captured project:'))
    return 'Move the input inside the gate tree and use cleo req replace with a repo-relative path';
  if (reason?.startsWith('Typed input is not an unambiguous regular file:'))
    return 'For a task directory, use cleo update --files to list individual files. For a script, use cleo req replace with a repo-relative regular file';
  return undefined;
}

/** Outcome of a typed-gate preview run. */
export interface TaskGatePreview extends ValidateGateRunResult {
  /** One result per typed gate, in acceptance-array order. */
  results: AcceptanceGateResult[];
}

/**
 * Run every typed gate on a task and return the results, persisting nothing.
 *
 * Signature follows ADR-057: `(projectRoot, params)`, uniform with every other
 * core function behind a dispatch operation.
 *
 * @param projectRoot - Absolute CLEO store root.
 * @param params - Dispatch params; `taskId` selects the task, `agent` attributes the results.
 * @returns Per-gate results plus an aggregate verdict.
 * @throws When the task does not exist, or the project has no stable identity.
 *
 * @example
 * ```ts
 * const preview = await previewTaskGates(projectRoot, { taskId: 'T489' });
 * if (!preview.passed) console.error(preview.results);
 * ```
 *
 * @task T12308
 */
export async function previewTaskGates(
  projectRoot: string,
  params: ValidateGateParams,
): Promise<TaskGatePreview> {
  const { taskId } = params;
  const root = resolve(projectRoot);
  const accessor = await getTaskAccessor(root);
  const task: Task | null = await accessor.loadSingleTask(taskId);
  // @sync-invariant none:input-shape previewing an unknown task is refused before anything is written
  if (!task) throw new Error(`Task not found: ${taskId}`);

  const allTyped = extractTypedGates(task.acceptance ?? []);
  // T13486: `--req A,B` runs and caches only those gates. Each cache entry is
  // keyed on its own gate's definition (gate-result-cache.ts), so the gates
  // left out keep whatever cached passes they have.
  const wanted = (params.req ?? '')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);
  if (wanted.length > 0) {
    const known = allTyped.flatMap(({ gate }) => (gate.req ? [gate.req] : []));
    const unknown = wanted.filter((r) => !known.includes(r));
    if (unknown.length > 0)
      // @sync-invariant task.ac.integrity --req must name a typed gate of the task's criteria; an unknown id is refused before any gate result is cached
      throw new Error(
        `REQ-ID(s) ${unknown.join(', ')} not found on ${taskId}; its typed gates are ${known.join(', ') || 'unnamed (no REQ-IDs)'}`,
      );
  }
  const typed =
    wanted.length > 0
      ? allTyped.filter(({ gate }) => gate.req !== undefined && wanted.includes(gate.req))
      : allTyped;
  if (typed.length === 0) {
    return {
      taskId,
      gateCount: 0,
      results: [],
      passed: true,
      persisted: false,
      note:
        `${taskId} has no typed acceptance gates — its criteria are free text, which ` +
        `cannot be executed. Add one with \`cleo req add ${taskId} --gate '<json>'\`.`,
    };
  }

  const gates = typed.map((entry) => entry.gate);
  const identity = readProjectInfoAtDirectorySync(root, join(root, '.cleo'));
  if (!identity.projectId)
    // @sync-invariant none:local-only typed gates need this checkout's project identity; nothing is written without it
    throw new Error('Typed gate execution requires a stable project identity');

  const execution = createOperationExecutionContext(
    {
      projectId: identity.projectId,
      projectRoot: root,
      actor: params.agent ?? process.env['CLEO_AGENT_ID'] ?? 'cleo-verify',
      operation: 'check.gate.verify',
      idempotencyKey: `${taskId}:preview:${randomUUID()}`,
    },
    // T12516: the same admission as the attesting path — every gate's ADR-061
    // tool deadline plus the shared bookkeeping budget, never the bare 2 s.
    { budgetMs: typedGateAdmissionMs(gates) },
  );
  try {
    // T12621: refresh reusable passes for the attesting write.
    const allowCachedGates = readAllowCachedGates(root);
    // T13649: report the tree the runner keys its cache to, not the store root.
    const typedRoot = resolveTypedGateRoot(root, undefined, undefined, taskId);
    let cacheState: GateCacheState | null | undefined;
    const observed: AcceptanceGateResult[] = [];
    const notCachedWhy: Array<string | undefined> = [];
    // T14078: a repo-scoped gate's pass is keyed to its declared repository's HEAD.
    const repoHeads: Array<string | null | undefined> = [];
    for (const { gate, originalIndex } of typed) {
      // T15858: refuse just this gate before fingerprinting the checkout or queuing a process.
      let captured: Awaited<ReturnType<typeof captureGateInputs>> | undefined;
      if (isCacheableGate(gate)) {
        try {
          captured = await captureGateInputs(task, gate, execution);
        } catch (error) {
          execution.assertActive();
          const reason = error instanceof Error ? error.message : String(error);
          const fix = gateInputFix(reason);
          notCachedWhy.push(reason);
          repoHeads.push(undefined);
          observed.push({
            index: originalIndex,
            req: gate.req,
            kind: gate.kind,
            result: 'error',
            durationMs: 0,
            errorMessage: fix ? `${reason}. ${fix}` : reason,
            checkedAt: new Date().toISOString(),
            checkedBy: execution.identity.actor,
          });
          continue;
        }
      }
      if (cacheState === undefined) cacheState = await captureGateCacheState(typedRoot);
      let gateState = cacheState;
      if (gate.repo !== undefined) {
        let repoTree: string | null = null;
        try {
          repoTree = gateTreeFor(gate, typedRoot, root);
        } catch {
          repoTree = null;
        }
        gateState = repoTree === null ? null : await captureGateCacheState(repoTree);
        repoHeads.push(gateState?.head ?? null);
      } else {
        repoHeads.push(undefined);
      }
      const cacheInputsHash = allowCachedGates ? captured?.hash : undefined;
      notCachedWhy.push(
        !allowCachedGates
          ? 'evidence.allowCachedGates is false'
          : gateState === null
            ? gate.repo !== undefined
              ? `evidence repository "${gate.repo}" is not a declared git checkout`
              : 'the project root is not a git checkout (passes are keyed by HEAD)'
            : !isCacheableGate(gate)
              ? `a ${gate.kind} gate is never cached`
              : undefined,
      );
      observed.push(
        ...(await runGates(
          [gate],
          cacheInputsHash
            ? {
                projectRoot: root,
                execution,
                cache: 'refresh',
                cacheInputsHash,
                cacheInputs: captured?.inputs,
                taskId,
              }
            : { projectRoot: root, execution, taskId },
        )),
      );
    }
    // Restore the acceptance-array index the runner reports positionally, so a
    // result lines up with the criterion the reader sees in `cleo show`.
    const results = observed.map((result, i) => ({
      ...result,
      index: typed[i]?.originalIndex ?? result.index,
    }));
    return {
      taskId,
      gateCount: results.length,
      results,
      passed: !results.some((r) => r.result === 'fail' || r.result === 'error'),
      persisted: false,
      cache: {
        head: cacheState?.head ?? null,
        entries: results.map((result, i) => {
          const why =
            notCachedWhy[i] ??
            (result.result === 'pass'
              ? undefined
              : `the gate's result is ${result.result}; only a pass is cached`);
          const fix = gateInputFix(why);
          return {
            index: result.index,
            ...(result.req ? { req: result.req } : {}),
            cached: why === undefined,
            ...(why !== undefined ? { reason: why } : {}),
            ...(fix && { fix }),
            ...(gates[i]?.repo !== undefined
              ? { repo: gates[i]?.repo, head: repoHeads[i] ?? null }
              : {}),
          };
        }),
      },
    };
  } finally {
    execution.close();
  }
}
