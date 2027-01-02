/**
 * Closure waivers (T14812): an approved, audited way to settle the two blockers
 * that no evidence can clear, without relaxing any gate.
 *
 * - `pr-unverified`: the task's PR cannot serve as evidence (it merged before CI
 *   existed, or the check run is gone).
 * - `ac-mapping-needed`: criteria have no evidence link and none can be written
 *   (a cancelled task, a merged head with no recordable review verdict).
 *
 * `cleo verify <id> --waive <gate> --approved-by <name> --reason "<text>"`
 * records WHO approved it, WHY and WHEN in four places: the task's
 * `verification.closedByWaiver`, `.cleo/audit/closure-waiver.jsonl`, the task
 * audit log (`verify.waiver`) and a task note. The waiver is scoped to one task and
 * one gate; there is no project-wide switch and `project-context.json` is never
 * touched. It is never evidence: no gate counts a `waiver:<id>` atom, so it cannot
 * stand in for `implemented`.
 *
 * @task T14812
 */

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClosureWaiver, ClosureWaiverGate, Task, TaskVerification } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CLOSURE_WAIVER_GATES, CLOSURE_WAIVER_MIN_REASON } from '@cleocode/contracts/task.js';
import { CleoError } from '../errors.js';
import { assertLiveProjectRoot, getProjectRoot } from '../paths.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { resolveAuditActor } from '../store/sync/write-actor.js';
import { taskVersion } from '../store/task-version.js';

/** Task audit-log action for a recorded waiver. */
export const CLOSURE_WAIVER_ACTION = 'verify.waiver';

/** What `recordClosureWaiver` takes. */
export interface RecordClosureWaiverInput {
  /** The task the waiver is for. */
  taskId: string;
  /** The blocker to waive; only `pr-unverified` and `ac-mapping-needed`. */
  gate: string;
  /** Who approved it (required). */
  approvedBy: string;
  /** Why (required, at least {@link CLOSURE_WAIVER_MIN_REASON} characters). */
  reason: string;
  /** Who records it; defaults to `CLEO_AGENT_ID` or `cleo`. */
  recordedBy?: string;
  /**
   * The PR the task is being closed with (`cleo verify --waive --pr`, T14820): the done plan the
   * waiver checks its blocker against is derived for that PR, so a task whose plan is
   * `pr-ambiguous` without it (two merged PRs cite it) and `pr-unverified` with it can be waived.
   */
  prNumber?: number;
  /** Clock, for tests. */
  now?: () => Date;
  /**
   * The blocker codes the task has; the waived gate must be one of them. Defaults to the
   * blockers of the task's done plan. Tests inject it.
   */
  blockerCodes?: (prNumber?: number) => Promise<readonly string[]>;
}

/** The waivers on a task, oldest first. */
export function closureWaiversOf(task: Pick<Task, 'verification'>): ClosureWaiver[] {
  return [...(task.verification?.closedByWaiver ?? [])];
}

/**
 * The PR a task's `pr-unverified` waiver was judged against, if it names one (T14820).
 * `cleo done` and `cleo complete` judge the task through that PR, so a task that
 * two merged PRs cite closes with the PR the approver picked.
 */
export function waivedPrOf(task: Pick<Task, 'verification'>): number | undefined {
  return closureWaiversOf(task).find((w) => w.gate === 'pr-unverified')?.prNumber;
}

/** The gates a task holds a waiver for. */
export function waivedGatesOf(task: Pick<Task, 'verification'>): Set<ClosureWaiverGate> {
  return new Set(closureWaiversOf(task).map((w) => w.gate));
}

/**
 * The plan blocker codes a set of waivers clears. `pr-unverified` also clears
 * `gate-not-derivable`, which is only the same missing PR seen from each gate;
 * every other blocker (dirty tree, red CI, failed typed gate, …) still stands.
 */
export function blockerCodesClearedBy(gates: ReadonlySet<ClosureWaiverGate>): Set<string> {
  const codes = new Set<string>();
  if (gates.has('pr-unverified')) {
    codes.add('pr-unverified');
    codes.add('gate-not-derivable');
  }
  if (gates.has('ac-mapping-needed')) codes.add('ac-mapping-needed');
  return codes;
}

/** The text on a task's note and the line `cleo done` prints for a waiver. */
export function describeClosureWaiver(w: ClosureWaiver): string {
  return `Closed by waiver ${w.id}: ${w.gate} waived; approved by ${w.approvedBy}; recorded by ${w.recordedBy} at ${w.recordedAt}; reason: ${w.reason}`;
}

function refuse(message: string, fix: string, field: string): CleoError {
  // @sync-invariant none:input-shape a waiver is refused before anything is written
  return new CleoError(ExitCode.VALIDATION_ERROR, message, { fix, details: { field } });
}

/**
 * Record a closure waiver. Refuses an unknown gate, a missing approver, an approver who
 * is the recording agent, a short reason, a task that is already done, a task that is
 * missing, and a task without the blocker being waived.
 * Recording the same gate twice returns the first waiver and writes nothing.
 *
 * @param input - The task, gate, approver and reason.
 * @param projectRoot - Project root (defaults to the current one).
 * @param accessor - Optional caller-owned accessor.
 * @returns The waiver and whether it was already on the task.
 */
export async function recordClosureWaiver(
  input: RecordClosureWaiverInput,
  projectRoot?: string,
  accessor?: DataAccessor,
): Promise<{ waiver: ClosureWaiver; alreadyRecorded: boolean }> {
  const root = projectRoot ?? getProjectRoot();
  const gate = input.gate.trim();
  if (!(CLOSURE_WAIVER_GATES as readonly string[]).includes(gate)) {
    // @sync-invariant none:input-shape a waiver is refused before anything is written
    throw refuse(
      `--waive takes ${CLOSURE_WAIVER_GATES.join(' or ')}, not "${gate}". Only those two blockers can be waived.`,
      `cleo verify ${input.taskId} --waive pr-unverified --approved-by <name> --reason "<why>"`,
      'waive',
    );
  }
  const approvedBy = input.approvedBy.trim();
  if (approvedBy.length === 0) {
    // @sync-invariant none:input-shape a waiver is refused before anything is written
    throw refuse(
      '--waive requires --approved-by <name>: the waiver records who approved it.',
      'Ask the owner or reviewer who approved it and pass their name.',
      'approvedBy',
    );
  }
  const reason = input.reason.trim();
  if (reason.length < CLOSURE_WAIVER_MIN_REASON) {
    // @sync-invariant none:input-shape a waiver is refused before anything is written
    throw refuse(
      `--waive requires --reason "<text>" of at least ${CLOSURE_WAIVER_MIN_REASON} characters (got ${reason.length}).`,
      'Say why the blocker cannot be cleared by evidence and who decided that.',
      'reason',
    );
  }

  const recordedBy = input.recordedBy ?? resolveAuditActor();
  if (approvedBy.toLowerCase() === recordedBy.trim().toLowerCase()) {
    // @sync-invariant none:input-shape a waiver is refused before anything is written
    throw refuse(
      '--approved-by must name someone other than the agent recording the waiver (' +
        recordedBy +
        '): an agent cannot approve its own waiver.',
      'Ask the owner or the reviewing lead to approve it and pass their name.',
      'approvedBy',
    );
  }

  const acc = accessor ?? (await (await import('../store/data-accessor.js')).getTaskAccessor(root));
  let checkedBlocker = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const task = await acc.loadSingleTask(input.taskId);
    if (!task) {
      // @sync-invariant none:input-shape a waiver is refused before anything is written
      throw new CleoError(ExitCode.NOT_FOUND, 'Task not found: ' + input.taskId, {
        fix: 'cleo find "' + input.taskId + '"',
      });
    }
    if (task.status === 'done') {
      // @sync-invariant none:input-shape a waiver is refused before anything is written
      throw refuse(
        'Task ' + input.taskId + ' is already done; there is nothing left to waive.',
        'A waiver is recorded before the task closes.',
        'taskId',
      );
    }
    const existing = closureWaiversOf(task).find((w) => w.gate === gate);
    if (existing) return { waiver: existing, alreadyRecorded: true };

    // A waiver settles a blocker the task has; it is not a way to skip the gates of a task
    // that has none. The plan names the blockers; the one being waived must be among them.
    if (!checkedBlocker) {
      const codes = await (input.blockerCodes ?? defaultBlockerCodes(input.taskId, root))(
        input.prNumber,
      );
      if (!codes.includes(gate)) {
        // @sync-invariant none:input-shape a waiver is refused before anything is written
        throw refuse(
          'Task ' +
            input.taskId +
            ' has no ' +
            gate +
            ' blocker (its blockers: ' +
            (codes.length > 0 ? codes.join(', ') : 'none') +
            '); a waiver settles a blocker, it does not skip a gate.',
          'cleo done ' +
            input.taskId +
            ' --plan  # lists the blockers; waive only ' +
            CLOSURE_WAIVER_GATES.join(' or '),
          'waive',
        );
      }
      checkedBlocker = true;
    }

    const recordedAt = (input.now ? input.now() : new Date()).toISOString();
    const waiver: ClosureWaiver = {
      id: 'W-' + randomUUID().replace(/-/g, '').slice(0, 12),
      gate: gate as ClosureWaiverGate,
      approvedBy,
      reason,
      recordedBy,
      recordedAt,
      ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
    };
    const base: TaskVerification = task.verification ?? {
      passed: false,
      round: 0,
      gates: {},
      evidence: {},
      lastAgent: null,
      lastUpdated: null,
      failureLog: [],
    };
    const verification: TaskVerification = {
      ...base,
      closedByWaiver: [...(base.closedByWaiver ?? []), waiver],
    };
    try {
      // The write only lands when the task is still at the version this check read, so two
      // callers cannot both pass the duplicate check; the loser re-reads and returns the first.
      await acc.updateTaskFields(
        input.taskId,
        {
          verificationJson: JSON.stringify(verification),
          notesJson: JSON.stringify([...(task.notes ?? []), describeClosureWaiver(waiver)]),
          updatedAt: recordedAt,
        },
        { expectedUpdatedAt: taskVersion(task) },
      );
    } catch (err) {
      const details = (err as { details?: { field?: string; expected?: unknown } }).details;
      if (details?.field === 'updatedAt' && details.expected !== undefined) continue;
      throw err;
    }

    // The audit rows follow the write that succeeded, so a failed update leaves none behind.
    const auditDir = join(assertLiveProjectRoot(root), '.cleo', 'audit');
    await mkdir(auditDir, { recursive: true });
    await appendFile(
      join(auditDir, 'closure-waiver.jsonl'),
      JSON.stringify({ ...waiver, taskId: input.taskId, status: task.status }) + '\n',
      'utf8',
    );
    const { checkedEnvSessionId } = await import('../store/session-store.js');
    await acc.appendLog({
      action: CLOSURE_WAIVER_ACTION,
      taskId: input.taskId,
      actor: recordedBy,
      sessionId: await checkedEnvSessionId(root),
      timestamp: recordedAt,
      details: { ...waiver, status: task.status },
    });
    return { waiver, alreadyRecorded: false };
  }
  // @sync-invariant none:input-shape the task kept changing under the caller; nothing was recorded
  throw new CleoError(
    ExitCode.GENERAL_ERROR,
    'Task ' + input.taskId + ' kept changing while the waiver was recorded; nothing was written.',
    {
      fix: 'Re-run the same command.',
    },
  );
}

/** The blocker codes the plan finds on a task, read before any waiver is on it. */
function defaultBlockerCodes(
  taskId: string,
  root: string,
): (prNumber?: number) => Promise<string[]> {
  return async (prNumber) => {
    const { planTaskDone } = await import('./done-plan.js');
    const plan = await planTaskDone(taskId, {
      projectRoot: root,
      ...(prNumber !== undefined ? { prNumber } : {}),
    });
    if (!plan.success) return [];
    return plan.data.blockers.map((b) => b.code);
  };
}
