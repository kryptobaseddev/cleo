/**
 * Acceptance-criteria immutability guard.
 *
 * Locks `task.acceptance` once a task enters the implementation pipeline
 * stage (or any later stage). Prevents the "T-THIN-WRAPPER feature-complete"
 * anti-pattern where acceptance criteria are silently reframed after work
 * has shipped to match what was actually built.
 *
 * The lock can be overridden by supplying an explicit operator `reason`,
 * which is appended to an append-only audit log at
 * `.cleo/audit/ac-changes.jsonl` together with the before/after AC, the
 * stage at which the override occurred, the timestamp and the agent
 * identifier.
 *
 * Locked stages: implementation, validation, testing, release, contribution.
 *
 * @epic T1586 Foundation Lockdown (Wave A)
 * @task T1590
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AcceptanceItem, Task } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { CleoError } from '../errors.js';
import { resolveOrCwd } from '../paths.js';
import { resolveAuditActor } from '../store/sync/write-actor.js';

/**
 * Pipeline stages at which acceptance criteria are considered locked.
 *
 * Once a task crosses into `implementation`, AC are treated as a binding
 * contract — any subsequent change must be operator-approved with a
 * written reason that is captured in the audit log.
 *
 * @task T1590
 */
export const AC_LOCKED_STAGES: ReadonlySet<string> = new Set([
  'implementation',
  'validation',
  'testing',
  'release',
  'contribution',
]);

/** Relative path within project root for the AC-changes audit log. */
export const AC_CHANGES_AUDIT_FILE = '.cleo/audit/ac-changes.jsonl';

/**
 * One line of the AC-changes audit log.
 *
 * New records describe authorization attempts, not committed mutations.
 * Committed overrides live in the transactional task_updated audit details.
 * Historical records without status remain preserved and have unverified commit status.
 *
 * @task T1590
 */
export interface AcceptanceChangeAuditEntry {
  /** Lifecycle meaning; absent on legacy records whose commit status is unverified. */
  status?: 'authorization-attempt' | 'committed';
  /** ISO-8601 timestamp at which the override was recorded. */
  timestamp: string;
  /** Task whose acceptance criteria were modified. */
  taskId: string;
  /** Pipeline stage of the task at the moment of override. */
  stage: string;
  /** Operator-supplied free-text justification (required, non-empty). */
  reason: string;
  /** Acceptance criteria before the update (deep-copied snapshot). */
  oldAcceptance: AcceptanceItem[];
  /** Acceptance criteria after the update (deep-copied snapshot). */
  newAcceptance: AcceptanceItem[];
  /**
   * Identity of the agent performing the override, sourced from
   * `CLEO_AGENT_ID` and falling back to `"cleo"` when unset.
   */
  agent: string;
  /**
   * `append` when every existing criterion was kept byte-for-byte and new ones
   * were added after them (T12237, no reason needed); `override` when an
   * existing criterion was removed or altered under `--reason`. Absent on
   * records written before T12237 (all overrides). `move` when a criterion
   * left the task for another task with `cleo req move` (T14200): moved, not
   * weakened, so no reason is needed.
   */
  change?: 'append' | 'override' | 'move';
}

/**
 * Whether an acceptance update only appends: every existing criterion kept,
 * byte-for-byte and in place, and one or more added after them (T12237). It
 * makes closure strictly harder, the opposite of the reframing the lock stops.
 *
 * @param before - The criteria before the update.
 * @param after - The criteria the update writes.
 * @returns `true` for a pure append.
 *
 * @example
 * ```ts
 * isAcceptanceAppend(['A', 'B'], ['A', 'B', 'C']); // true
 * isAcceptanceAppend(['A', 'B'], ['A', 'C']);      // false: B was removed
 * ```
 *
 * @task T12237
 */
export function isAcceptanceAppend(
  before: readonly AcceptanceItem[],
  after: readonly AcceptanceItem[],
): boolean {
  return (
    after.length > before.length && acceptanceEquals([...before], after.slice(0, before.length))
  );
}

/**
 * The existing criteria an update removes or alters, by their `AC<n>` alias
 * (T12237): those not kept in place. Empty for a pure append.
 */
function changedCriteria(
  before: readonly AcceptanceItem[],
  after: readonly AcceptanceItem[],
): string[] {
  return before
    .map((item, i) => (acceptanceEquals([item], after.slice(i, i + 1)) ? null : `AC${i + 1}`))
    .filter((alias): alias is string => alias !== null);
}

/**
 * Check whether a task's pipeline stage locks acceptance-criteria changes.
 *
 * @param stage - Current pipeline stage of the task (may be null/undefined).
 * @returns True if the stage is in {@link AC_LOCKED_STAGES}.
 *
 * @example
 * ```ts
 * isAcceptanceLocked('research');       // => false
 * isAcceptanceLocked('implementation'); // => true
 * ```
 *
 * @task T1590
 */
export function isAcceptanceLocked(stage: string | null | undefined): boolean {
  return !!stage && AC_LOCKED_STAGES.has(stage);
}

/**
 * Determine whether two acceptance-criteria arrays are structurally equal.
 *
 * Used to suppress the lock when the caller passes an unchanged AC payload
 * (a no-op should never trip the immutability guard).
 *
 * @param a - First criteria array (or null/undefined).
 * @param b - Second criteria array (or null/undefined).
 * @returns True if both arrays have identical length and elements.
 *
 * @task T1590
 */
export function acceptanceEquals(
  a: AcceptanceItem[] | null | undefined,
  b: AcceptanceItem[] | null | undefined,
): boolean {
  const aArr = a ?? [];
  const bArr = b ?? [];
  if (aArr.length !== bArr.length) return false;
  for (let i = 0; i < aArr.length; i++) {
    const left = aArr[i];
    const right = bArr[i];
    if (typeof left === 'string' && typeof right === 'string') {
      if (left !== right) return false;
      continue;
    }
    if (JSON.stringify(left) !== JSON.stringify(right)) return false;
  }
  return true;
}

/**
 * Inputs to {@link enforceAcceptanceImmutability}.
 *
 * @task T1590
 */
export interface EnforceAcceptanceImmutabilityOptions {
  /** Task being mutated; only `id`, `pipelineStage` and `acceptance` are read. */
  task: Pick<Task, 'id' | 'pipelineStage' | 'acceptance'>;
  /** New acceptance payload supplied by the caller (undefined → no AC change). */
  newAcceptance: AcceptanceItem[] | undefined;
  /** Operator-supplied override reason (undefined → no override requested). */
  reason: string | undefined;
  /** Project root used to locate the audit log directory. */
  projectRoot?: string | undefined;
}

/**
 * Does this task have no acceptance criteria at all?
 *
 * Treats `undefined`, `null`, an empty list, and a list whose entries are all
 * blank as equally empty — to an operator, a task whose AC column holds `[]`
 * and one holding `['']` both have no criteria, and the guard must not
 * distinguish them.
 *
 * @param acceptance - The task's current acceptance criteria.
 * @returns `true` when there is nothing for the immutability guard to protect.
 *
 * @task T12153 (gh#1235)
 */
function isAcceptanceEmpty(acceptance: AcceptanceItem[] | undefined | null): boolean {
  if (!acceptance || acceptance.length === 0) return true;
  // A structured AcceptanceGate is never blank — it carries kind and payload.
  // Only a whitespace-only STRING counts as an absent criterion.
  return acceptance.every((item) => typeof item === 'string' && item.trim().length === 0);
}

/**
 * Enforce the AC-immutability guard for a task update.
 *
 * Behaviour:
 *  - When `newAcceptance` is `undefined`, the call is a no-op.
 *  - When the task is not in a locked stage, the call is a no-op.
 *  - When the new AC is structurally identical to the existing AC, the call
 *    is a no-op (idempotent updates are always allowed).
 *  - When the update only appends criteria ({@link isAcceptanceAppend}), it is
 *    allowed without a reason and audited as `change: 'append'` (T12237).
 *  - When it removes or alters an existing criterion and `reason` is missing
 *    or empty, a {@link CleoError} with {@link ExitCode.AC_LOCKED} is thrown,
 *    naming the criteria it would change.
 *  - When it removes or alters one and `reason` is provided, an audit entry
 *    (`change: 'override'`) is appended to `.cleo/audit/ac-changes.jsonl`.
 *
 * @param options - {@link EnforceAcceptanceImmutabilityOptions}.
 * @returns Authorization snapshot for the transaction audit, or undefined when no override applies.
 * @throws CleoError(AC_LOCKED) when the AC are locked and no reason is given.
 *
 * @example
 * ```ts
 * enforceAcceptanceImmutability({
 *   task,
 *   newAcceptance: ['AC1', 'AC2', 'AC3'],
 *   reason: 'operator approved scope expansion',
 *   projectRoot: '/project',
 * });
 * ```
 *
 * @task T1590
 */
export function enforceAcceptanceImmutability(
  options: EnforceAcceptanceImmutabilityOptions,
): AcceptanceChangeAuditEntry | undefined {
  const { task, newAcceptance, reason, projectRoot } = options;

  // No AC change → guard does not apply.
  if (newAcceptance === undefined) return;

  // Task is not in a locked stage → guard does not apply.
  if (!isAcceptanceLocked(task.pipelineStage)) return;

  // Idempotent payload → no-op even when locked.
  if (acceptanceEquals(task.acceptance, newAcceptance)) return;

  // The task has NO acceptance criteria yet → guard does not apply (gh#1235).
  //
  // This guard exists to stop criteria being REFRAMED after implementation —
  // moving the goalposts once you know what you built. A task with no criteria
  // has no goalposts to move: supplying them for the first time is what the
  // acceptance model wants, not what it protects against.
  //
  // Without this case the guard inverted its own purpose. A task reaching a
  // locked stage with an empty AC list could never gain any, and the error told
  // the operator that "reframing AC after implementation is anti-pattern" about
  // criteria that did not exist. The only escape was `--reason`, which writes an
  // audit record asserting a deliberate override of a protection that was never
  // protecting anything — so the audit trail accrues entries that mean nothing,
  // which is how an audit trail stops being read.
  if (isAcceptanceEmpty(task.acceptance)) return;

  const before = task.acceptance ?? [];
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  // T12237: appending criteria tightens closure; only removing or altering an
  // existing criterion is the reframing this lock stops. An append is audited
  // without a reason (one given is kept).
  if (isAcceptanceAppend(before, newAcceptance)) {
    return appendAcceptanceChangeAudit({
      projectRoot: resolveOrCwd(projectRoot),
      taskId: task.id,
      stage: task.pipelineStage ?? '',
      reason:
        trimmedReason ||
        `append-only: ${newAcceptance.length - before.length} criterion(s) added, every existing criterion kept`,
      oldAcceptance: before,
      newAcceptance,
      change: 'append',
    });
  }
  if (!trimmedReason) {
    const changed = changedCriteria(before, newAcceptance);
    throw new CleoError(
      ExitCode.AC_LOCKED,
      `Acceptance criteria locked at stage ${task.pipelineStage}. This update removes or alters ` +
        `existing criteria (${changed.join(', ') || 'their order'}); reframing AC after implementation ` +
        `is anti-pattern. Appending new criteria after the existing ones needs no reason. To remove ` +
        `or alter, use --reason '<X>' to override with an audit log entry.`,
      {
        fix: `cleo update ${task.id} --acceptance "..." --reason "<why this change is acceptable>"`,
        details: {
          field: 'acceptance',
          stage: task.pipelineStage ?? null,
          taskId: task.id,
          attempted: 'remove-or-alter',
          changedCriteria: changed,
        },
      },
    );
  }

  // Record authorization separately from the eventual transaction outcome.
  return appendAcceptanceChangeAudit({
    projectRoot: resolveOrCwd(projectRoot),
    taskId: task.id,
    stage: task.pipelineStage ?? '',
    reason: trimmedReason,
    oldAcceptance: before,
    newAcceptance,
    change: 'override',
  });
}

/**
 * Record a criterion leaving a task for another task (`cleo req move`,
 * T14200). The lock treats it as moved, not weakened: the criterion still
 * binds, on its new task, so no reason is required. In a locked stage the move
 * is audited as `change: 'move'`; elsewhere the lock does not apply.
 *
 * @param options - The source task, its acceptance after the move, the move's
 *   description and the project root.
 * @returns The audit entry, or undefined when the stage is not locked.
 * @task T14200
 */
export function recordAcceptanceMove(options: {
  task: Pick<Task, 'id' | 'pipelineStage' | 'acceptance'>;
  newAcceptance: AcceptanceItem[];
  reason: string;
  projectRoot?: string | undefined;
}): AcceptanceChangeAuditEntry | undefined {
  const { task } = options;
  if (!isAcceptanceLocked(task.pipelineStage)) return;
  return appendAcceptanceChangeAudit({
    projectRoot: resolveOrCwd(options.projectRoot),
    taskId: task.id,
    stage: task.pipelineStage ?? '',
    reason: options.reason,
    oldAcceptance: task.acceptance ?? [],
    newAcceptance: options.newAcceptance,
    change: 'move',
  });
}

/**
 * Append a single {@link AcceptanceChangeAuditEntry} to
 * `.cleo/audit/ac-changes.jsonl`.
 *
 * This legacy stream records authorization attempts only. Its best-effort
 * write cannot replace the required transactional task_updated receipt.
 *
 * @task T1590
 */
function appendAcceptanceChangeAudit(input: {
  projectRoot: string;
  taskId: string;
  stage: string;
  reason: string;
  oldAcceptance: AcceptanceItem[];
  newAcceptance: AcceptanceItem[];
  change: 'append' | 'override' | 'move';
}): AcceptanceChangeAuditEntry {
  const entry: AcceptanceChangeAuditEntry = {
    status: 'authorization-attempt',
    timestamp: new Date().toISOString(),
    taskId: input.taskId,
    stage: input.stage,
    reason: input.reason,
    // Deep-copy AC arrays so later mutation of the source object cannot
    // retroactively rewrite the audit record.
    oldAcceptance: JSON.parse(JSON.stringify(input.oldAcceptance)) as AcceptanceItem[],
    newAcceptance: JSON.parse(JSON.stringify(input.newAcceptance)) as AcceptanceItem[],
    agent: resolveAuditActor(),
    change: input.change,
  };
  try {
    const filePath = join(input.projectRoot, AC_CHANGES_AUDIT_FILE);
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf-8' });
  } catch {
    // Advisory attempt only; commit provenance is written inside the task transaction.
  }
  return entry;
}
