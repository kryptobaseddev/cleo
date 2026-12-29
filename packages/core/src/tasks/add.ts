/**
 * Task creation logic.
 * @task T4460
 * @epic T4454
 * @task T1633 — BRAIN-powered duplicate detection
 */

import { randomBytes } from 'node:crypto';
import type {
  ProjectMeta,
  Task,
  TaskAddIdempotentMatch,
  TaskAddWindowMatch,
  TaskKind,
  TaskPriority,
  TaskProvenance,
  TaskScope,
  TaskSeverity,
  TaskSize,
  TaskStatus,
  TasksAddParams,
  TaskType,
  TaskVerification,
  TaskWaitingOn,
} from '@cleocode/contracts';
// setMetaValue now called via tx.setMetaValue inside transaction (T023)
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { TASK_STATUSES, TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { isAllowedWorkGraphParentType } from '@cleocode/contracts/workgraph.js';
import { loadConfig } from '../config.js';
import { CleoError } from '../errors.js';
import { resolveOrCwd } from '../paths.js';
import type { OwnerCaller } from '../security/override-cap-setting.js';
import { allocateNextTaskId } from '../sequence/index.js';
import { requireActiveSession } from '../sessions/session-enforcement.js';
import type { DataAccessor, TransactionAccessor } from '../store/data-accessor.js';
import { runAsReopen } from '../store/sync/write-actor.js';
import {
  applyAcPlan,
  buildAcRowId,
  buildChildProjectionAcText,
  buildFreshAcRows,
  childProjectionFreshnessFingerprint,
  childProjectionSourceKey,
} from './ac-table.js';
import { normalizeAcceptance } from './acceptance-input.js';
import type { AddRetryFlags } from './add-retry-command.js';
import type { DuplicateBypassAuditEntry } from './duplicate-bypass-audit.js';
import { createAcceptanceEnforcement } from './enforcement.js';
import {
  findEpicAncestor,
  validateChildStageCeiling,
  validateEpicCreation,
} from './epic-enforcement.js';
import { childTypeForParentType } from './hierarchy.js';
import { exceedsMaxDepth, resolveHierarchyPolicy } from './hierarchy-policy.js';
import { resolveDefaultPipelineStage, validatePipelineStage } from './pipeline-stage.js';
import { prepareSignedSeverityAttestation } from './severity-attestation.js';
import { GATE_PROFILES, gateProfileLabelProblem, gateProfileOf } from './verification-policy.js';

/** T14870: loaded only on a refusal path, so the add/doctor startup graph stays within its module budget (arch gate 39). */
const loadRetryCommand = () => import('./add-retry-command.js');

/** T14921: the waitingOn and agent-name title checks, loaded inside addTask so the briefing/doctor startup graph stays within its module budget (arch gate 39). */
const loadLaneTitle = () => import('./lane-title.js');

/** What closing a new research or spike task will need, said before the work (T16529). */
async function researchClosureNote(taskId: string, projectRoot: string): Promise<string> {
  const { BUILTIN_DOC_KINDS, DocKindRegistry } = await import(
    '@cleocode/contracts/docs-taxonomy.js'
  );
  const builtin = BUILTIN_DOC_KINDS.find((meta) => meta.kind === 'research');
  let research = builtin;
  try {
    research = DocKindRegistry.load(projectRoot).get('research') ?? builtin;
  } catch {
    // An unreadable docs config is reported by `cleo check canon docs`.
  }
  const headings = (research?.requiredSections ?? []).map((name) => `## ${name}`).join(', ');
  return (
    `To close ${taskId} without code: link its decision (cleo memory decision-store --decision "<what>" ` +
    `--rationale "<why>" --linked-task ${taskId}) and attach the document (cleo docs add ${taskId} <file> ` +
    `--type research --slug <kebab>)${headings ? ` with the headings ${headings}` : ''}.`
  );
}

export { normalizeAcceptance } from './acceptance-input.js';

/**
 * Options for creating a task.
 *
 * `description` is **required** per CLEO's anti-hallucination rules —
 * every task must have both a title and a description, and they must differ.
 */
export interface AddTaskOptions {
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  type?: TaskType;
  parentId?: string | null;
  /**
   * Where {@link parentId} came from.
   *
   * @remarks
   * T12136 (GH #1232/#1238): `E_CLEO_DEPTH_EXCEEDED` named a parent the caller
   * had never mentioned — it was inherited from the session's `current`
   * pointer — and the message read as though the caller had asked to file
   * under it. The suggested remedy then pointed at the parent epic of a task
   * the caller never intended to be under at all, and that advice was the only
   * actionable-looking thing in the message.
   *
   * Knowing the provenance lets the error describe the world the caller is in
   * rather than the checker's state. Defaults to `'explicit'` so a caller that
   * genuinely passed `--parent` is never told it was inferred.
   *
   * @defaultValue 'explicit'
   */
  parentSource?: 'explicit' | 'session-inference';
  size?: TaskSize;
  phase?: string;
  labels?: string[];
  files?: string[];
  acceptance?: string[];
  depends?: string[];
  /** Critical-priority justification committed with task_created audit provenance. */
  dependsWaiver?: string;
  notes?: string;
  position?: number;
  addPhase?: boolean;
  dryRun?: boolean;
  /** RCASD-IVTR+C pipeline stage to assign. Auto-resolved if not provided. @task T060 */
  pipelineStage?: string;
  /**
   * Task kind axis — intent of work, orthogonal to {@link type}.
   * Defaults to `'work'` at the DB level. DB column named `role` (T9067 deferral).
   * @task T944
   * @task T9072
   */
  kind?: TaskKind;
  /**
   * Task scope axis — granularity of work, orthogonal to {@link type} and {@link kind}.
   * Defaults to `'feature'` at the DB level.
   * @task T944
   */
  scope?: TaskScope;
  /**
   * Severity level. Valid for any kind (widened from bug-only by T9073). OWNER-WRITE-ONLY.
   * @task T944
   * @task T9073
   */
  severity?: TaskSeverity;
  /** What the task waits on: owner, person, pr, lab or ci (T14921). */
  waitingOn?: TaskWaitingOn;
  /**
   * Bypass the E_DUPLICATE_TASK_LIKELY rejection guard.
   *
   * When true, task creation proceeds even when BRAIN similarity scoring
   * determines the incoming task is very likely a duplicate (score >= 0.92).
   * The bypass is audited to `.cleo/audit/duplicate-bypass.jsonl`.
   *
   * @task T1633
   */
  forceDuplicate?: boolean;
  /**
   * Bypass the T11811 write-time containment invariant (orphan / terminal-parent
   * / wrong-tier rejection).
   *
   * MUST be set ONLY by historical data-movement paths — exodus migration,
   * `cleo import`, restore/JSON-merge replay — which legitimately re-insert
   * rows that predate the strict-spine rule (the fleet still carries legacy
   * orphans). Agent-facing `cleo add` / `add-batch` MUST NOT set this; the
   * invariant is the whole point of the guard for net-new work.
   *
   * @task T11811
   */
  skipContainmentInvariant?: boolean;
  /**
   * Suppress ONLY the PM-Core V2 design-point 3 guard (a `task`/`subtask`
   * holding free-text ACs may not gain a child). Every other check still runs.
   *
   * MUST be set ONLY by {@link decomposeTask}, and there only on its `dryRun`
   * preflight: that preflight asks "would this child be placeable?" while the
   * parent still holds the criteria it is about to hand over, so design-point 3
   * is the one rule that is legitimately not yet satisfied. The real write that
   * follows sets nothing — by then the parent has been stripped and the guard
   * passes honestly. Agent-facing `cleo add` / `add-batch` MUST NOT set this.
   *
   * @task T12281
   */
  skipMixedAcParentGuard?: boolean;
  /**
   * Resolve PM-Core V2 design-point 3 in-line instead of refusing.
   *
   * When the parent is a `task`/`subtask` carrying free-text ACs, run
   * {@link decomposeTask} first — lifting those criteria onto a new first child
   * so the parent becomes a pure container — and then proceed with this add.
   *
   * OPT-IN by design. Without it the guard still fires unchanged, because
   * decomposing rewrites a task the caller only named as `--parent`, and doing
   * that silently would mutate a row nobody asked about. The result reports
   * what moved in {@link AddTaskResult.autoDecomposed}.
   *
   * @task T12298
   */
  autoDecompose?: boolean;
  /**
   * Retry key (T14871). Stored with the row in the insert transaction; a repeat
   * with the same key returns the existing task and creates nothing. Reusing
   * the key for a different title or parent is refused (`E_IDEMPOTENCY_KEY_REUSED`).
   */
  idempotencyKey?: string;
  /**
   * Keyless retry guard (T14871): return the task this session filed under the
   * same parent with the same title within {@link ADD_RETRY_WINDOW_SECONDS}.
   * Set only by the `tasks.add` entry point; batch and internal callers that
   * legitimately repeat a title leave it off. `forceDuplicate` overrides it.
   */
  retryWindowDedup?: boolean;
  /**
   * Optional T15381 owner caller credentials for brokerless human owner
   * severity attestation (T15383).
   */
  ownerCaller?: OwnerCaller;
}

/** Result of adding a task. */
export interface AddTaskResult {
  /**
   * Set when `autoDecompose` resolved design-point 3 before this add: the
   * parent's criteria were lifted onto this child first. Absent otherwise.
   *
   * @task T12298
   */
  autoDecomposed?: { childId: string; movedAcceptance: string[] };
  task: Task;
  duplicate?: boolean;
  dryRun?: boolean;
  /** Set when the idempotency key matched an existing task; nothing was created (T14871). */
  idempotent?: TaskAddIdempotentMatch;
  /** Set when a keyless retry matched by the retry window; nothing was created (T14871). */
  duplicateOf?: TaskAddWindowMatch;
  /** IDs created by this mutation, suitable for WorkGraph/projection consumers. */
  createdIds?: {
    tasks: string[];
    acceptanceCriteria: string[];
  };
  /** Non-blocking warnings emitted during validation. @task T089 */
  warnings?: string[];
  /**
   * IDs of done ancestors that were reopened because this child was added under
   * a `done` parent (PM-Core V2 design-point 5 — a done parent must never
   * silently hold an unsatisfied child). Empty/absent when nothing was reopened.
   *
   * @saga T10538 (PM-Core V2 agent-trust)
   */
  reopenedAncestors?: string[];
}

/**
 * Translate canonical creation input into core options without dropping fields.
 * @param params - Canonical task creation input.
 * @returns Core options with the parent alias and enum boundaries resolved.
 * @remarks Entry points share this boundary; CLI parsing does not establish authorization.
 * @example
 * ```ts
 * toTaskAddOptions({ title: 'Fix persistence', description: 'Verify durable task writes' });
 * ```
 */
export function toTaskAddOptions(params: TasksAddParams): AddTaskOptions {
  const { parent, ...fields } = params;
  return {
    ...fields,
    parentId: parent,
    priority: params.priority as TaskPriority | undefined,
    size: params.size as TaskSize | undefined,
    kind: params.kind as TaskKind | undefined,
    scope: params.scope as TaskScope | undefined,
    severity: params.severity as TaskSeverity | undefined,
    // Checked against TASK_WAITING_ON in addTask (lane-title.ts parseWaitingOn).
    waitingOn: params.waitingOn as TaskWaitingOn | undefined,
  };
}

/**
 * Enforce the established explicit-critical dependency policy before mutation.
 * @param priority - Explicit requested priority; waivers require critical.
 * @param justification - Original reason, retained verbatim in transaction audit details.
 * @param dependencies - Effective dependencies after applying the requested changes.
 * @param retry - Add path only (T14870): rebuilds the caller's `cleo add` with flags changed, so
 *   the refusal's `fix` is that command with `--depends` (or `--depends-waiver`) added.
 * @throws CleoError for invalid waivers or critical mutations without dependencies.
 * @remarks Entry points share this boundary; CLI parsing does not establish authorization.
 * @example
 * ```ts
 * validateDependencyWaiver('critical', 'Independent restoration', []);
 * ```
 */
export function validateDependencyWaiver(
  priority: string | undefined,
  justification: string | undefined,
  dependencies: readonly string[],
  retry?: (changes: AddRetryFlags) => string,
): void {
  if (
    justification !== undefined &&
    (typeof justification !== 'string' ||
      justification.trim().length === 0 ||
      priority !== 'critical')
  ) {
    // T14867: a waiver given without --priority critical retries without it
    // (it waives nothing there); an empty justification only the caller can
    // write, so its fix is null.
    const waiverIsText = typeof justification === 'string' && justification.trim().length > 0;
    const dropWaiver = waiverIsText ? retry?.({ 'depends-waiver': null }) : undefined;
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      'Dependency waiver requires a non-empty justification and an explicit critical-priority mutation: ' +
        (waiverIsText
          ? 'a waiver applies only with --priority critical; drop it, or add --priority critical.'
          : 'pass --depends-waiver with the reason this task waits on nothing.'),
      {
        details: { field: 'dependsWaiver' },
        ...(dropWaiver !== undefined ? { fix: dropWaiver } : {}),
      },
    );
  }
  if (priority === 'critical' && dependencies.length === 0 && justification === undefined) {
    const message =
      'Critical tasks must declare at least one dependency or supply a dependency waiver';
    // T14870: on the add path, name the flags with example values and hand back
    // the caller's own add with the missing flag appended.
    const withDepends = retry?.({ depends: '<T### this waits on>' });
    const withWaiver = retry?.({ 'depends-waiver': '<why it waits on nothing>' });
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      withDepends === undefined
        ? message
        : `${message}: add --depends T123 (the task this waits on) or ` +
            `--depends-waiver "<why it waits on nothing>".`,
      {
        details: { field: 'depends' },
        // T14867: only the caller knows what this waits on (or why nothing),
        // so no fix: a `<placeholder>` would run verbatim. The alternatives
        // name both commands for the caller to complete.
        ...(withDepends !== undefined &&
          withWaiver !== undefined && {
            alternatives: [
              { action: 'Name the task this waits on', command: withDepends },
              { action: 'Record why it waits on nothing', command: withWaiver },
            ],
          }),
      },
    );
  }
}

/**
 * Build the default verification metadata applied to every new task.
 * Gates are initialized to false (not yet passed). `passed` starts false
 * because no gates have been verified yet.
 * @task T061
 *
 * @example
 * ```ts
 * const ts = '2026-04-27T00:00:00.000Z';
 * const v = buildDefaultVerification(ts);
 *
 * console.assert(v.passed === false, 'starts not-passed');
 * console.assert(v.round === 1, 'starts at round 1');
 * console.assert(v.gates.implemented === false, 'implemented gate starts false');
 * console.assert(v.gates.testsPassed === false, 'testsPassed gate starts false');
 * console.assert(v.gates.qaPassed === false, 'qaPassed gate starts false');
 * console.assert(v.initializedAt === ts, 'stores initializedAt timestamp');
 * ```
 */
export function buildDefaultVerification(initializedAt: string): TaskVerification {
  return {
    passed: false,
    round: 1,
    gates: {
      implemented: false,
      testsPassed: false,
      qaPassed: false,
    },
    lastAgent: null,
    lastUpdated: null,
    failureLog: [],
    initializedAt,
  };
}

/**
 * Validate a task title.
 * @task T4460
 */
export function validateTitle(title: string): void {
  if (!title || title.trim().length === 0) {
    // T14867: no fix; a placeholder title would run verbatim and file a junk task.
    throw new CleoError(ExitCode.INVALID_INPUT, 'Task title is required: pass a non-empty title', {
      details: { field: 'title' },
    });
  }
  if (title.length > 200) {
    throw new CleoError(ExitCode.VALIDATION_ERROR, 'Task title must be 200 characters or less', {
      fix: 'Shorten title to 200 characters or fewer',
      details: { field: 'title', expected: 200, actual: title.length },
    });
  }
}

/**
 * Validate task status.
 * @task T4460
 */
export function validateStatus(status: string): asserts status is TaskStatus {
  if (!(TASK_STATUSES as readonly string[]).includes(status)) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Invalid status: ${status} (must be ${TASK_STATUSES.join('|')})`,
      {
        fix: `cleo add ... --status <${TASK_STATUSES.join('|')}>`,
        details: { field: 'status', expected: TASK_STATUSES, actual: status },
      },
    );
  }
}

/**
 * Mapping from numeric priority (1-9) to string priority names.
 * 1-2 = critical, 3-4 = high, 5-6 = medium, 7-9 = low.
 * @task T4572
 */
const NUMERIC_PRIORITY_MAP: Record<number, TaskPriority> = {
  1: 'critical',
  2: 'critical',
  3: 'high',
  4: 'high',
  5: 'medium',
  6: 'medium',
  7: 'low',
  8: 'low',
  9: 'low',
};

/** Valid string priority values. */
export const VALID_PRIORITIES: readonly TaskPriority[] = [
  'critical',
  'high',
  'medium',
  'low',
] as const;

/**
 * Normalize priority to canonical string format.
 * Accepts both string names ("critical","high","medium","low") and numeric (1-9).
 * Returns the canonical string format per todo.schema.json.
 * @task T4572
 *
 * @example
 * ```ts
 * // String form — returned as-is (lowercased)
 * const p1 = normalizePriority('high');
 * console.assert(p1 === 'high', 'string priority passthrough');
 *
 * // Numeric form — mapped to canonical string
 * const p2 = normalizePriority(1);  // 1-2 → 'critical'
 * console.assert(p2 === 'critical', 'numeric 1 → critical');
 *
 * const p3 = normalizePriority(5);  // 5-6 → 'medium'
 * console.assert(p3 === 'medium', 'numeric 5 → medium');
 *
 * const p4 = normalizePriority(9);  // 7-9 → 'low'
 * console.assert(p4 === 'low', 'numeric 9 → low');
 * ```
 */
export function normalizePriority(priority: string | number): TaskPriority {
  // Handle numeric input
  if (typeof priority === 'number') {
    const mapped = NUMERIC_PRIORITY_MAP[priority];
    if (!mapped) {
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Invalid numeric priority: ${priority} (must be 1-9)`,
        {
          fix: `Use a numeric priority 1-9 or one of: ${VALID_PRIORITIES.join('|')}`,
          details: { field: 'priority', expected: '1-9', actual: priority },
        },
      );
    }
    return mapped;
  }

  // Handle string input - check for numeric string first
  const asNumber = Number(priority);
  if (!Number.isNaN(asNumber) && Number.isInteger(asNumber) && asNumber >= 1 && asNumber <= 9) {
    return NUMERIC_PRIORITY_MAP[asNumber]!;
  }

  // Canonical string validation
  const lower = priority.toLowerCase().trim();
  if (VALID_PRIORITIES.includes(lower as TaskPriority)) {
    return lower as TaskPriority;
  }

  throw new CleoError(
    ExitCode.VALIDATION_ERROR,
    `Invalid priority: ${priority} (must be ${VALID_PRIORITIES.join('|')} or numeric 1-9)`,
    {
      fix: `cleo add ... --priority <${VALID_PRIORITIES.join('|')}>`,
      details: { field: 'priority', expected: VALID_PRIORITIES, actual: priority },
    },
  );
}

/**
 * Validate task priority.
 * @task T4460
 * @task T4572
 */
export function validatePriority(priority: string): asserts priority is TaskPriority {
  normalizePriority(priority);
}

/**
 * Validate task type.
 * @task T4460
 */
export function validateTaskType(type: string): asserts type is TaskType {
  const valid: TaskType[] = ['saga', 'epic', 'task', 'subtask'];
  if (!valid.includes(type as TaskType)) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Invalid task type: ${type} (must be ${valid.join('|')})`,
      {
        fix: `cleo add ... --type <${valid.join('|')}>`,
        details: { field: 'type', expected: valid, actual: type },
      },
    );
  }
}

/**
 * Validate task size.
 * @task T4460
 */
export function validateSize(size: string): asserts size is TaskSize {
  const valid: TaskSize[] = ['small', 'medium', 'large'];
  if (!valid.includes(size as TaskSize)) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Invalid size: ${size} (must be ${valid.join('|')})`,
      {
        fix: `cleo add ... --size <${valid.join('|')}>`,
        details: { field: 'size', expected: valid, actual: size },
      },
    );
  }
}

/**
 * Validate label format.
 *
 * Labels must be one of:
 * - Lowercase alphanumeric with hyphens/periods (`^[a-z][a-z0-9.-]*$`)
 *   — e.g. `my-label`, `v1.0`, `bug`, `security`
 * - A canonical task-ID-shaped label (`^T\d{3,}$`) — case preserved per ADR-073
 *   so agents can tag tasks with their canonical parent task ID (e.g. `T9813`).
 * - A gate profile label `profile:<name>` (T13474), from {@link GATE_PROFILES}
 *   only and at most one per set.
 *
 * @task T4460
 * @task T9824 — uppercase task-ID label acceptance
 * @task T13474
 */
export function validateLabels(labels: string[]): void {
  // T13474: a gate profile label is `profile:<name>` from a closed set, one per task.
  const profileProblem = gateProfileLabelProblem(labels);
  if (profileProblem !== null) {
    // @sync-invariant none:input-shape an unknown or second gate profile label is refused before anything is written
    throw new CleoError(ExitCode.VALIDATION_ERROR, profileProblem, {
      fix: `Use one of ${GATE_PROFILES.map((p) => `profile:${p}`).join(', ')}, once per task`,
      details: { field: 'labels', actual: labels },
    });
  }
  for (const label of labels) {
    const trimmed = label.trim();
    // Task-ID-shaped labels (e.g. T9813) are accepted as-is — ADR-073 canonical form.
    if (/^T\d{3,}$/.test(trimmed)) continue;
    if (trimmed.startsWith('profile:')) continue;
    if (!/^[a-z][a-z0-9.-]*$/.test(trimmed)) {
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Invalid label format: '${trimmed}' (must be lowercase alphanumeric with hyphens/periods, or a task ID like T9813)`,
        {
          fix: `Labels must match pattern ^[a-z][a-z0-9.-]*$ (e.g. my-label, v1.0) or ^T\\d{3,}$ (e.g. T9813)`,
          details: {
            field: 'labels',
            expected: '^[a-z][a-z0-9.-]*$ or ^T\\d{3,}$',
            actual: trimmed,
          },
        },
      );
    }
  }
}

/**
 * Validate phase slug format.
 * @task T4460
 */
export function validatePhaseFormat(phase: string): void {
  if (!/^[a-z][a-z0-9-]*$/.test(phase)) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Invalid phase format: ${phase} (must be lowercase alphanumeric with hyphens)`,
      {
        fix: `Phase slugs must match pattern ^[a-z][a-z0-9-]*$ (e.g. dev-phase-1)`,
        details: { field: 'phase', expected: '^[a-z][a-z0-9-]*$', actual: phase },
      },
    );
  }
}

/**
 * Individual validation issue for all-at-once error reporting.
 * Instead of throwing on the first validation failure, issues are collected
 * and reported together so agents can fix all problems in a single retry.
 * @task T089
 */
interface ValidationIssue {
  /** The field that failed validation. */
  field: string;
  /** Human-readable error message. */
  message: string;
  /** Suggested fix command or instruction. */
  fix?: string;
  /** Other runnable commands that also resolve the issue (T14870). */
  alternatives?: Array<{ action: string; command: string }>;
}

/** The lazily loaded retry builders (`add-retry-command.ts`, arch gate 39). */
type RetryModule = Awaited<ReturnType<typeof loadRetryCommand>>;

/**
 * How one `cleo add` validation issue is repaired (T14867 AC3):
 * - `{ changes }`: flags to correct in the caller's own command;
 * - `{ command }`: a command to run first (a lookup, or a retry an earlier
 *   refusal already built in full, T14870);
 * - `null`: only the caller can supply what is missing (a title, more
 *   acceptance criteria), so no runnable fix exists and `fix` is `null`.
 */
type AddRepair = { changes: AddRetryFlags } | { command: string } | null;

/**
 * The repair for one `cleo add` validation issue (see {@link AddRepair}).
 * Enum flags take their closest valid value; never a `<placeholder>`, which
 * would run verbatim and create a junk task.
 */
function addRepair(issue: ValidationIssue, options: AddTaskOptions, retry: RetryModule): AddRepair {
  const { closestValue } = retry;
  const fix = issue.fix;
  // A fix that is already a full command is kept; a `cleo add ... --flag <a|b>`
  // template is not runnable, so it is rebuilt below.
  const prebuilt =
    fix !== undefined && /^cleo /.test(fix) && !/^cleo \S+ \.\.\./.test(fix) ? fix : undefined;
  switch (issue.field) {
    case 'title':
      // A missing title only the caller can write; an over-long one is cut.
      return options.title.length > 200
        ? { changes: { title: options.title.slice(0, 200).trimEnd() } }
        : null;
    case 'status':
      return { changes: { status: closestValue(options.status ?? '', TASK_STATUSES) } };
    case 'priority':
      return { changes: { priority: closestValue(options.priority ?? '', VALID_PRIORITIES) } };
    case 'size':
      return { changes: { size: closestValue(options.size ?? '', ['small', 'medium', 'large']) } };
    case 'type':
      return {
        changes: { type: closestValue(options.type ?? '', ['saga', 'epic', 'task', 'subtask']) },
      };
    case 'description':
      // The description is optional: dropping the copy of the title runs as printed.
      return { changes: { description: null } };
    case 'acceptance':
    case 'epic':
      // Too few criteria (or an epic missing its description): only the
      // caller can write them.
      return prebuilt !== undefined ? { command: prebuilt } : null;
    case 'labels':
      return { changes: { labels: null } };
    case 'phase': {
      const slug = (options.phase ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^[^a-z]+/, '')
        .replace(/-+$/, '');
      return slug ? { changes: { phase: slug } } : { changes: { phase: null } };
    }
    case 'depends': {
      const repaired = retry.repairDepends(options.depends ?? []);
      return 'lookup' in repaired ? { command: repaired.lookup } : repaired;
    }
    default:
      return prebuilt !== undefined ? { command: prebuilt } : null;
  }
}

/**
 * One runnable fix for every issue of a refused `cleo add` (T14867 AC3): the
 * caller's command rebuilt with all flag corrections at once. A command that
 * must run first (a lookup) is returned on its own. `undefined` (rendered as
 * `fix: null`) when any issue needs content only the caller can supply.
 */
function runnableAddFix(
  issues: readonly ValidationIssue[],
  options: AddTaskOptions,
  retry: RetryModule,
): string | undefined {
  const changes: Record<string, string | true | null> = {};
  for (const issue of issues) {
    const repair = addRepair(issue, options, retry);
    if (repair === null) return undefined;
    if ('command' in repair) return repair.command;
    Object.assign(changes, repair.changes);
  }
  return retry.buildAddRetryCommand(options, changes);
}

/**
 * Throw a combined CleoError with all collected validation issues.
 * Includes the original submitted params in the error details so agents
 * can see which flags they provided and preserve them on retry.
 * @task T089
 */
async function throwCombinedValidationError(
  issues: ValidationIssue[],
  options: AddTaskOptions,
): Promise<never> {
  // T14867 AC3: one runnable command repairs every issue, or `fix` is null.
  const retry = await loadRetryCommand();
  const fix = runnableAddFix(issues, options, retry);
  const summary =
    issues.length === 1
      ? issues[0].message
      : `${issues.length} validation issues found:\n${issues.map((i, n) => `  ${n + 1}. ${i.message}`).join('\n')}`;

  // Include original params so agents can see what was submitted and preserve flags on retry.
  // This prevents the common failure mode where agents drop --parent when retrying after AC errors.
  const submittedParams: Record<string, unknown> = { title: options.title };
  if (options.parentId) submittedParams.parent = options.parentId;
  if (options.type) submittedParams.type = options.type;
  if (options.priority) submittedParams.priority = options.priority;
  if (options.size) submittedParams.size = options.size;
  if (options.description) submittedParams.description = '(provided)';
  if (options.acceptance?.length)
    submittedParams.acceptance = `${options.acceptance.length} criteria`;
  if (options.depends?.length) submittedParams.depends = options.depends;
  if (options.phase) submittedParams.phase = options.phase;
  if (options.labels?.length) submittedParams.labels = options.labels;

  const alternatives = issues.flatMap((i) => i.alternatives ?? []);
  throw new CleoError(ExitCode.VALIDATION_ERROR, summary, {
    ...(fix !== undefined && { fix }),
    ...(alternatives.length > 0 && { alternatives }),
    details: {
      field: issues.length === 1 ? issues[0].field : 'multiple',
      issues,
      submittedParams,
    },
  });
}

/**
 * The lookup for a malformed dependency id in the context-free validators
 * (T14867): the canonical id when the value is one written loosely, the value
 * itself when it is shell-safe, else no fix (quoting lives in the lazily loaded
 * retry module, kept out of the startup graph).
 */
function depLookupFix(value: string): { fix?: string } {
  if (/^[Tt]?\d{3,6}$/.test(value)) return { fix: `cleo find T${value.replace(/^[Tt]/, '')}` };
  if (/^[A-Za-z0-9_.:-]+$/.test(value)) return { fix: `cleo find ${value}` };
  return {};
}

/**
 * Validate dependency IDs exist.
 * @task T4460
 */
export function validateDepends(depends: string[], tasks: Task[]): void {
  const existingIds = new Set(tasks.map((t) => t.id));
  for (const depId of depends) {
    const trimmed = depId.trim();
    if (!/^T\d{3,}$/.test(trimmed)) {
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Invalid dependency ID format: '${trimmed}' (must be T### format)`,
        {
          ...depLookupFix(trimmed),
          details: { field: 'depends', expected: 'T###', actual: trimmed },
        },
      );
    }
    if (!existingIds.has(trimmed)) {
      throw new CleoError(ExitCode.NOT_FOUND, `Dependency task not found: ${trimmed}`, {
        fix: `cleo find "${trimmed}"`,
        details: { field: 'depends', actual: trimmed },
      });
    }
  }
}

/**
 * Validate parent hierarchy constraints.
 * @task T4460
 */
export function validateParent(
  parentId: string,
  tasks: Task[],
  maxDepth: number = 3,
  maxSiblings: number = 0,
): void {
  // Check parent exists
  const parent = tasks.find((t) => t.id === parentId);
  if (!parent) {
    throw new CleoError(ExitCode.PARENT_NOT_FOUND, `Parent task not found: ${parentId}`, {
      ...(/^T\d{3,}$/.test(parentId) ? { fix: `cleo find ${parentId}` } : {}),
    });
  }

  // Check parent type allows children
  if (parent.type === 'subtask') {
    throw new CleoError(
      ExitCode.INVALID_PARENT_TYPE,
      `Cannot add child to ${parentId}: subtasks cannot have children`,
      { fix: `Create as standalone task or add to parent's parent instead` },
    );
  }

  // Check depth. Behaviourally identical to the previous `depth >= maxDepth`
  // (this helper was always one of the two correct implementations); routed
  // through the shared rule so there is exactly one copy of the comparison.
  const depth = getTaskDepth(parentId, tasks);
  if (exceedsMaxDepth(depth, maxDepth)) {
    throw new CleoError(
      ExitCode.DEPTH_EXCEEDED,
      `Cannot add child to ${parentId}: max hierarchy depth (${maxDepth}) would be exceeded`,
      {
        // T14867: no context-free command re-scopes the work, so no fix.
        details: { field: 'parentId', expected: `depth <= ${maxDepth}`, actual: depth + 1 },
      },
    );
  }

  // Check sibling count
  if (maxSiblings > 0) {
    const siblingCount = tasks.filter((t) => t.parentId === parentId).length;
    if (siblingCount >= maxSiblings) {
      throw new CleoError(
        ExitCode.SIBLING_LIMIT,
        // T14867: filing elsewhere or raising the cap is the caller's choice,
        // so no fix; the message names both ways.
        `Cannot add child to ${parentId}: max siblings (${maxSiblings}) exceeded. File it under ` +
          `another parent, or raise the limit with \`cleo config set hierarchy.maxSiblings <n>\` ` +
          `(0 = unlimited).`,
      );
    }
  }
}

/**
 * Get the depth of a task in the hierarchy.
 * @task T4460
 *
 * @example
 * ```ts
 * const now = new Date().toISOString();
 * const tasks = [
 *   { id: 'T001', title: 'Epic', description: '', type: 'epic', status: 'pending',
 *     priority: 'medium', size: 'medium', parentId: null,
 *     position: 1, positionVersion: 0, createdAt: now, updatedAt: now },
 *   { id: 'T002', title: 'Task', description: '', type: 'task', status: 'pending',
 *     priority: 'medium', size: 'medium', parentId: 'T001',
 *     position: 1, positionVersion: 0, createdAt: now, updatedAt: now },
 *   { id: 'T003', title: 'Subtask', description: '', type: 'subtask', status: 'pending',
 *     priority: 'medium', size: 'medium', parentId: 'T002',
 *     position: 1, positionVersion: 0, createdAt: now, updatedAt: now },
 * ] as Task[];
 *
 * console.assert(getTaskDepth('T001', tasks) === 0, 'root epic depth = 0');
 * console.assert(getTaskDepth('T002', tasks) === 1, 'child task depth = 1');
 * console.assert(getTaskDepth('T003', tasks) === 2, 'grandchild subtask depth = 2');
 * ```
 */
export function getTaskDepth(taskId: string, tasks: Task[]): number {
  let depth = 0;
  let currentId: string | null | undefined = taskId;
  const visited = new Set<string>();

  while (currentId) {
    if (visited.has(currentId)) break; // circular reference guard
    visited.add(currentId);
    const task = tasks.find((t) => t.id === currentId);
    if (!task?.parentId) break;
    depth++;
    currentId = task.parentId;
  }
  return depth;
}

/**
 * Infer task type from parent context.
 * @task T4460
 *
 * @example
 * ```ts
 * const now = new Date().toISOString();
 * const tasks = [
 *   { id: 'T001', title: 'My Epic', description: '', type: 'epic',
 *     status: 'pending', priority: 'medium', size: 'medium', parentId: null,
 *     position: 1, positionVersion: 0, createdAt: now, updatedAt: now },
 *   { id: 'T002', title: 'Child Task', description: '', type: 'task',
 *     status: 'pending', priority: 'medium', size: 'medium', parentId: 'T001',
 *     position: 1, positionVersion: 0, createdAt: now, updatedAt: now },
 * ] as Task[];
 *
 * // No parent → standalone task
 * console.assert(inferTaskType(null, tasks) === 'task', 'no parent → task');
 *
 * // Epic parent → child is a task
 * console.assert(inferTaskType('T001', tasks) === 'task', 'epic parent → task');
 *
 * // Task parent → child is a subtask
 * console.assert(inferTaskType('T002', tasks) === 'subtask', 'task parent → subtask');
 * ```
 */
/**
 * Human-readable list of the tiers that may legally contain `childType`, per the
 * PM-Core V2 containment matrix.
 *
 * Used to explain a refusal in the caller's own vocabulary ("a subtask can only
 * be filed under a task") rather than quoting a numeric depth the caller never
 * configured.
 *
 * @param childType - The tier the caller asked to create.
 * @returns Comma-joined parent tier names, or `'nothing (it is a root tier)'`.
 */
function describeLegalParents(childType: TaskType): string {
  const allowed = (['saga', 'epic', 'task', 'subtask'] as const)
    .filter((parent) => isAllowedWorkGraphParentType(childType, parent))
    .map((parent) => `${/^[aeiou]/.test(parent) ? 'an' : 'a'} ${parent}`);
  return allowed.length === 0 ? 'nothing (it is a root tier)' : allowed.join(' or ');
}

export function inferTaskType(parentId: string | null | undefined, tasks: Task[]): TaskType {
  if (!parentId) return 'task';
  const parent = tasks.find((t) => t.id === parentId);
  if (!parent) return 'task';
  if (parent.type === 'epic') return 'task';
  return 'subtask';
}

/**
 * Get the next position for a task within a parent scope.
 * @task T4460
 *
 * @example
 * ```ts
 * const now = new Date().toISOString();
 * const tasks = [
 *   { id: 'T001', title: 'First', description: '', type: 'task', status: 'pending',
 *     priority: 'medium', size: 'medium', parentId: 'T000',
 *     position: 1, positionVersion: 0, createdAt: now, updatedAt: now },
 *   { id: 'T002', title: 'Second', description: '', type: 'task', status: 'pending',
 *     priority: 'medium', size: 'medium', parentId: 'T000',
 *     position: 3, positionVersion: 0, createdAt: now, updatedAt: now },
 * ] as Task[];
 *
 * // Next position = max existing position + 1
 * const next = getNextPosition('T000', tasks);
 * console.assert(next === 4, 'next position after max(1,3) is 4');
 *
 * // No siblings → position 1
 * const first = getNextPosition('T999', tasks);
 * console.assert(first === 1, 'first child gets position 1');
 * ```
 */
export function getNextPosition(parentId: string | null | undefined, tasks: Task[]): number {
  const siblings = tasks.filter((t) =>
    parentId ? t.parentId === parentId : !t.parentId || t.parentId === null,
  );
  let maxPos = 0;
  for (const s of siblings) {
    if (s.position !== undefined && s.position !== null && s.position > maxPos) {
      maxPos = s.position;
    }
  }
  return maxPos + 1;
}

/**
 * Log an operation to the audit log.
 * @task T4460
 */
export async function logOperation(
  operation: string,
  taskId: string,
  details: Record<string, unknown>,
  accessor?: import('../store/data-accessor.js').DataAccessor,
): Promise<void> {
  const logId = `log-${Math.floor(Date.now() / 1000)}-${randomBytes(3).toString('hex')}`;
  const entry = {
    id: logId,
    timestamp: new Date().toISOString(),
    action: operation,
    taskId,
    actor: 'system',
    details,
    before: null,
    after: details,
  };

  try {
    if (accessor) {
      await accessor.appendLog(entry);
    }
  } catch {
    // Log failure is non-fatal
  }
}

/**
 * Check for recent duplicate task.
 * @task T4460
 */
export function findRecentDuplicate(
  title: string,
  phase: string | undefined,
  tasks: Task[],
  windowSeconds: number = 60,
): Task | null {
  const now = Date.now();
  const cutoff = now - windowSeconds * 1000;

  for (const task of tasks) {
    if (task.title !== title) continue;
    if (phase) {
      if (task.phase !== phase) continue;
    } else {
      if (task.phase && task.phase !== '') continue;
    }
    const created = new Date(task.createdAt).getTime();
    if (created > cutoff) return task;
  }
  return null;
}

/**
 * How long a keyless `cleo add` counts as a retry of the same session's
 * earlier add with the same title and parent (T14871). A retry after a
 * timeout or crash comes minutes later, past the 60-second
 * {@link findRecentDuplicate} window.
 */
export const ADD_RETRY_WINDOW_SECONDS = 600;

/** Longest accepted idempotency key (T14871). */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 200;

/** Title compared for a retry: trimmed, inner whitespace collapsed, case folded. */
function retryTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The task a keyless retry of `cleo add` should return (T14871): same
 * normalized title, same parent, filed by the same session within the window.
 * The newest match wins.
 *
 * @param title - Title of the incoming add.
 * @param parentId - Parent of the incoming add (`null` for a root).
 * @param sessionId - Session running the incoming add.
 * @param tasks - Candidate tasks (any order).
 * @param windowSeconds - Retry window; defaults to {@link ADD_RETRY_WINDOW_SECONDS}.
 * @param now - Current time in ms since the epoch.
 * @returns The matching task, or null.
 * @example
 * ```ts
 * const prior = findRetriedAdd('Fix login', 'T10', 'ses_1', candidates);
 * ```
 */
export function findRetriedAdd(
  title: string,
  parentId: string | null,
  sessionId: string,
  tasks: readonly Task[],
  windowSeconds: number = ADD_RETRY_WINDOW_SECONDS,
  now: number = Date.now(),
): Task | null {
  const wanted = retryTitle(title);
  const cutoff = now - windowSeconds * 1000;
  let newest: Task | null = null;
  for (const task of tasks) {
    if (retryTitle(task.title) !== wanted) continue;
    if ((task.parentId ?? null) !== parentId) continue;
    if (task.provenance?.sessionId !== sessionId) continue;
    const created = Date.parse(task.createdAt);
    if (!(created > cutoff)) continue;
    if (newest === null || created > Date.parse(newest.createdAt)) newest = task;
  }
  return newest;
}

/** Trim and bound a caller's idempotency key; undefined when none was given. */
function normalizeIdempotencyKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const trimmed = typeof key === 'string' ? key.trim() : '';
  if (trimmed.length === 0 || trimmed.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    // @sync-invariant none:input-shape a malformed idempotency key is refused before anything is read or written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Idempotency key must be 1-${IDEMPOTENCY_KEY_MAX_LENGTH} characters after trimming`,
      {
        fix: 'Pass a stable, non-empty --idempotency-key, e.g. a hash of the request',
        details: { field: 'idempotencyKey' },
      },
    );
  }
  return trimmed;
}

/** The task stored with `key`, or null; refuses when the store cannot look keys up. */
async function findTaskByKey(accessor: DataAccessor, key: string): Promise<Task | null> {
  if (typeof accessor.findTaskByIdempotencyKey !== 'function') {
    // @sync-invariant none:input-shape a key this store cannot honour is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      'This task store cannot look up idempotency keys, so the key was NOT applied',
      {
        fix: 'Query before retrying: cleo find "<title>" or cleo show <id> --full',
        details: { field: 'idempotencyKey' },
      },
    );
  }
  return accessor.findTaskByIdempotencyKey(key);
}

/**
 * The result for a repeated idempotency key (T14871): the existing task, or a
 * refusal when the key was first used for a different title or parent.
 */
function idempotentReplay(
  existing: Task,
  key: string,
  title: string,
  parentId: string | null,
): AddTaskResult {
  const existingParent = existing.parentId ?? null;
  if (retryTitle(existing.title) !== retryTitle(title) || existingParent !== parentId) {
    // @sync-invariant none:input-shape a reused idempotency key is refused before anything is written
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Idempotency key "${key}" already created ${existing.id} ("${existing.title}"` +
        `${existingParent ? ` under ${existingParent}` : ''}); refusing to reuse it for a different ` +
        `title or parent. Nothing was created.`,
      {
        codeName: 'E_IDEMPOTENCY_KEY_REUSED',
        fix: `Inspect the existing task with cleo show ${existing.id} --full, or use a new --idempotency-key for different work`,
        details: {
          field: 'idempotencyKey',
          key,
          existingId: existing.id,
          existingTitle: existing.title,
          existingParentId: existingParent,
          requestedTitle: title,
          requestedParentId: parentId,
        },
      },
    );
  }
  const note = `Task ${existing.id} already exists for this idempotency key; nothing created`;
  return {
    task: existing,
    duplicate: true,
    idempotent: {
      matched: 'key',
      key,
      existingId: existing.id,
      createdAt: existing.createdAt,
      note,
    },
    warnings: [note],
  };
}

/**
 * The first command on a project with no tasks: only a saga may be a root
 * (strict-spine containment, T11811), so the root saga comes first. Named in
 * the first `cleo add` refusal and in `cleo init`'s next steps (T14186).
 *
 * @task T14186
 */
export const ROOT_SAGA_COMMAND =
  'cleo saga create --title "<theme>" --description "..." --acceptance "AC1|AC2|AC3|AC4|AC5"';

/**
 * Whether the project contains no tasks at all.
 *
 * Used only on the containment-violation error path, so the cost of the query
 * is paid solely when the caller has already made a mistake.
 *
 * @param cwd - project root.
 * @param accessor - optional pre-resolved accessor.
 * @returns true when the task table is empty (or unreadable — in which case the
 *          generic message is the safer default).
 *
 * @task T12077
 */
async function hasNoTasks(cwd: string | undefined, accessor?: DataAccessor): Promise<boolean> {
  try {
    const acc =
      accessor ?? (await (await import('../store/data-accessor.js')).getTaskAccessor(cwd));
    const { tasks } = await acc.queryTasks({});
    return tasks.length === 0;
  } catch {
    return false;
  }
}

/**
 * The identity filing a task (T14718): the caller's bound CLEO session and its
 * `CLEO_AGENT_ID`, or `null` when neither is known. Never the newest active
 * session: an unbound caller is attributed to nobody (T12500).
 */
async function resolveFiler(cwd?: string): Promise<TaskProvenance | null> {
  const { resolveBoundSession } = await import('../store/session-store.js');
  const bound = await resolveBoundSession(cwd);
  const sessionId = bound?.session.id ?? null;
  // T14850: CLEO_AGENT_ID first; else the handle the bound session registered under.
  const agentId =
    process.env['CLEO_AGENT_ID'] ||
    bound?.session.agentHandle ||
    bound?.session.agentIdentifier ||
    null;
  if (sessionId === null && agentId === null) return null;
  return { createdBy: agentId, modifiedBy: null, sessionId };
}

/**
 * Add a new task to the todo file.
 * @task T4460
 */
export async function addTask(
  options: AddTaskOptions,
  cwd?: string,
  accessor?: DataAccessor,
): Promise<AddTaskResult> {
  if (options.notes) (await import('./handoff-guard.js')).refuseHandoffText(options.notes);
  const normalizedAcceptance = normalizeAcceptance(options.acceptance);
  // Validate title (early-exit — can't proceed without a title)
  try {
    validateTitle(options.title);
  } catch (err) {
    // T14867 AC3: a too-long title is shortened to the 200-character limit;
    // a missing one only the caller can write, so its fix is null.
    if (!(err instanceof CleoError)) throw err;
    const retry = await loadRetryCommand();
    // @sync-invariant none:input-shape an empty or over-long title is refused before anything is written
    throw new CleoError(err.code, err.message, {
      fix: runnableAddFix([{ field: 'title', message: err.message }], options, retry),
      ...(err.details !== undefined ? { details: err.details } : {}),
      ...(err.codeName !== undefined ? { codeName: err.codeName } : {}),
      cause: err,
    });
  }
  const retryForWaiver =
    options.priority === 'critical' || options.dependsWaiver !== undefined
      ? (await loadRetryCommand()).buildAddRetryCommand
      : undefined;
  validateDependencyWaiver(options.priority, options.dependsWaiver, options.depends ?? [], (c) =>
    retryForWaiver ? retryForWaiver(options, c) : '',
  );

  /** Set when `autoDecompose` converted a text-AC leaf parent into a container. */
  let autoDecomposed: AddTaskResult['autoDecomposed'];

  // Skip session enforcement for dry-run — no data is written
  if (!options.dryRun) {
    await requireActiveSession('tasks.add', cwd);
  }

  // === Collect all validation issues before throwing (T089) ===
  // This ensures agents see ALL problems in one response and only need one retry,
  // preventing the common failure mode where agents drop flags like --parent.
  const issues: ValidationIssue[] = [];
  const warnings: string[] = [];

  // T14921: an unknown waitingOn is refused; a title that names the agent lane
  // hides the work, so it warns, never refuses.
  const laneTitle = await loadLaneTitle();
  if (options.waitingOn !== undefined) laneTitle.parseWaitingOn(options.waitingOn, false);
  const agentTitle = await laneTitle.agentTitleWarning(options.title);
  if (agentTitle) warnings.push(agentTitle);

  // Anti-hallucination: title and description must be different (T5698)
  if (
    options.description &&
    options.title.trim().toLowerCase() === options.description.trim().toLowerCase()
  ) {
    issues.push({
      field: 'description',
      message: 'Title and description must be different (anti-hallucination rule)',
      fix: 'Provide --desc with a description different from the title',
    });
  }

  // Orphan prevention (T101 → hardened by T11811 AC1).
  //
  // Write-time containment invariant — the strict-spine rule (owner decision 1):
  // EVERY net-new node must attach to a parent unless it is a `saga`. Only sagas
  // may be roots. A `task` / `subtask` / `epic` with a null/absent parent is a
  // NET-NEW ORPHAN and is HARD-REJECTED regardless of lifecycle mode — the prior
  // strict-mode-only gate let advisory-mode installs silently manufacture the
  // exact orphan the doctor/CI gate then flags.
  //
  // Escape hatch: historical data-movement paths (exodus, import, restore replay)
  // set `skipContainmentInvariant` so legacy rows that predate the rule are not
  // self-blocked. Dry-run is exempt (no data is written).
  //
  // The effective type mirrors the later inference: an unset type with no parent
  // resolves to `task`, so a bare `cleo add "X"` (no parent, no type) is rejected.
  // T14867 AC3: an explicit invalid --type is refused as a validation error
  // with a runnable fix before the parent containment checks, which index the
  // parent-type matrix by the child type and crashed with E_INTERNAL
  // ("Cannot read properties of undefined (reading 'includes')") when the
  // caller had a parent, explicit or inherited from the session.
  if (options.type) {
    try {
      validateTaskType(options.type);
    } catch (err) {
      if (!(err instanceof CleoError)) throw err;
      const retry = await loadRetryCommand();
      // @sync-invariant none:input-shape an invalid --type is refused before anything is written
      throw new CleoError(err.code, err.message, {
        fix: runnableAddFix([{ field: 'type', message: err.message }], options, retry),
        ...(err.details !== undefined ? { details: err.details } : {}),
        ...(err.codeName !== undefined ? { codeName: err.codeName } : {}),
        cause: err,
      });
    }
  }

  const parentId = options.parentId ?? null;
  const effectiveRootType: TaskType = options.type ?? 'task';
  if (
    !options.dryRun &&
    !options.skipContainmentInvariant &&
    !parentId &&
    effectiveRootType !== 'saga'
  ) {
    // T12077: on a FRESH project this rule is unsatisfiable as worded. A new
    // `.cleo/` has zero tasks, so there is no `T###` to pass to `--parent`, yet
    // the fix said `cleo add "Task title" --parent T###`. The first thing a user
    // or agent does in a new project — file a task — failed with an instruction
    // that could not be followed. Only a saga may be a root, so on an empty
    // project the honest next step is `cleo saga create`.
    const isFirstTask = await hasNoTasks(cwd, accessor);
    const { buildAddRetryCommand, findParentCandidates } = await loadRetryCommand();
    // T14870: name the flag, offer real parents when CLEO can see them, and
    // hand back the caller's own add with --parent filled in.
    const candidates = isFirstTask
      ? []
      : await findParentCandidates(
          effectiveRootType,
          accessor ?? (await (await import('../store/data-accessor.js')).getTaskAccessor(cwd)),
          cwd,
        ).catch(() => []);
    const candidateText =
      candidates.length === 0
        ? ''
        : ` Candidates: ${candidates
            .map(
              (c) =>
                `${c.id} "${c.title}" (${c.type}${c.reason === 'recent' ? '' : `, ${c.reason}`})`,
            )
            .join('; ')}.`;
    const placeholder = `<id of ${describeLegalParents(effectiveRootType)}>`;
    issues.push({
      field: 'parentId',
      message: isFirstTask
        ? `This project has no tasks yet, and only a saga may be a root ` +
          `(strict-spine containment, T11811). Create the root saga first: ` +
          `${ROOT_SAGA_COMMAND}. Then file epics under it ` +
          `(cleo add --type epic --parent <sagaId> --title "..." --acceptance "...") and tasks under those.`
        : `A ${effectiveRootType} must attach to a parent — only a saga may be a root ` +
          `(strict-spine containment, T11811). Add --parent <id> to file it under ` +
          `${describeLegalParents(effectiveRootType)} (e.g. --parent ${candidates[0]?.id ?? 'T123'}; ` +
          `saga→epic, epic→task, task→subtask).${candidateText}`,
      // T14867: on an empty project the next step is a saga only the caller
      // can name and define, so no fix (the saga command's placeholders would
      // run verbatim); the message names the command to complete.
      fix: isFirstTask
        ? undefined
        : // T12136 (GH #1232) — was `cleo add "Task title" --parent T### …`, the
          // POSITIONAL-title form, contradicting the `--title` form used
          // throughout CLEO-INJECTION.md. A fix hint that disagrees with the
          // injected protocol makes the reader doubt both.
          // T14870: the caller's own command, with --parent set to the best
          // candidate, or a placeholder only when CLEO sees none.
          // T14867: with no candidate only the caller can name the parent, so
          // no fix (a `<placeholder>` would run verbatim); the alternative
          // below names the flag.
          candidates[0] !== undefined
          ? buildAddRetryCommand(options, { parent: candidates[0].id })
          : undefined,
      ...(candidates.length === 0 &&
        !isFirstTask && {
          alternatives: [
            {
              action: `File it under ${describeLegalParents(effectiveRootType)}`,
              command: buildAddRetryCommand(options, { parent: placeholder }),
            },
          ],
        }),
      ...(candidates.length > 1 && {
        alternatives: candidates.map((c) => ({
          action: `File it under ${c.type} ${c.id} "${c.title}"`,
          command: buildAddRetryCommand(options, { parent: c.id }),
        })),
      }),
    });
  }

  // Always use accessor (SQLite canonical storage per ADR-006)
  const dataAccessor =
    accessor ?? (await (await import('../store/data-accessor.js')).getTaskAccessor(cwd));

  // T14871: a retried add returns the task the first call created. These run
  // before the remaining validation so a retry is answered from the store even
  // when the first add changed what that validation would now say.
  const idempotencyKey = normalizeIdempotencyKey(options.idempotencyKey);
  if (idempotencyKey !== undefined) {
    const existing = await findTaskByKey(dataAccessor, idempotencyKey);
    if (existing) return idempotentReplay(existing, idempotencyKey, options.title, parentId);
  }
  const filer = await resolveFiler(cwd);
  if (
    idempotencyKey === undefined &&
    options.retryWindowDedup &&
    !options.forceDuplicate &&
    !options.dryRun &&
    issues.length === 0 &&
    filer?.sessionId
  ) {
    const { tasks: sameTitle } = await dataAccessor.queryTasks({
      search: options.title,
      parentId,
      excludeStatus: ['cancelled', 'archived'],
      summary: true,
      limit: 50,
    });
    const prior = findRetriedAdd(options.title, parentId, filer.sessionId, sameTitle);
    const existing = prior ? await dataAccessor.loadSingleTask(prior.id) : null;
    if (existing) {
      const note =
        `Task ${existing.id} was filed by this session within the last ` +
        `${ADD_RETRY_WINDOW_SECONDS / 60} minutes with the same title and parent; returned it ` +
        `as a retried add and created nothing. Pass --force-duplicate to create another.`;
      return {
        task: existing,
        duplicate: true,
        duplicateOf: {
          matched: 'window',
          existingId: existing.id,
          windowSeconds: ADD_RETRY_WINDOW_SECONDS,
          note,
        },
        warnings: [...warnings, note],
      };
    }
  }

  // Resolve defaults — wrap normalizePriority to collect instead of throwing
  const status = options.status ?? 'pending';
  let priority: TaskPriority;
  try {
    priority = normalizePriority(options.priority ?? 'medium');
  } catch (err) {
    if (err instanceof CleoError) {
      issues.push({ field: 'priority', message: err.message, fix: err.fix });
    }
    priority = 'medium'; // fallback so subsequent AC checks use a valid priority
  }
  const size = options.size ?? 'medium';
  let taskType = options.type;

  // Validate inputs — collect instead of throwing (T089)
  try {
    validateStatus(status);
  } catch (err) {
    if (err instanceof CleoError) {
      issues.push({ field: 'status', message: err.message, fix: err.fix });
    }
  }
  try {
    validateSize(size);
  } catch (err) {
    if (err instanceof CleoError) {
      issues.push({ field: 'size', message: err.message, fix: err.fix });
    }
  }
  if (options.labels?.length) {
    try {
      validateLabels(options.labels);
    } catch (err) {
      if (err instanceof CleoError) {
        issues.push({ field: 'labels', message: err.message, fix: err.fix });
      }
    }
  }

  // Skip enforcement checks for dry-run — no data is written
  if (!options.dryRun) {
    // Enforce Acceptance Criteria (general rule: min 3 for all task types)
    const enforcement = await createAcceptanceEnforcement(cwd);
    const acValidation = enforcement.validateCreation({
      acceptance: normalizedAcceptance,
      priority: priority,
    });
    if (!acValidation.valid) {
      issues.push({
        field: 'acceptance',
        message: acValidation.error!,
        fix: acValidation.fix,
      });
    }

    // Epic-specific creation enforcement (T062): min 5 AC + non-empty description.
    if (options.type === 'epic') {
      try {
        await validateEpicCreation(
          { acceptance: normalizedAcceptance, description: options.description },
          cwd,
        );
      } catch (err) {
        if (err instanceof CleoError) {
          issues.push({ field: 'epic', message: err.message, fix: err.fix });
        }
      }
    }
  }

  // === Throw combined error if any pre-creation issues found (T089) ===
  if (issues.length > 0) {
    await throwCombinedValidationError(issues, options);
  }

  // Validate dependency IDs exist using targeted queries
  if (options.depends?.length) {
    for (const depId of options.depends) {
      const trimmed = depId.trim();
      if (!/^T\d{3,}$/.test(trimmed)) {
        // T14867 AC3: retry with the ids canonicalised, or look up one that is not an id.
        const retry = await loadRetryCommand();
        const repaired = retry.repairDepends(options.depends);
        // @sync-invariant none:input-shape a malformed dependency id is refused before anything is written
        throw new CleoError(
          ExitCode.VALIDATION_ERROR,
          `Invalid dependency ID format: '${trimmed}' (must be T### format)`,
          {
            fix:
              'lookup' in repaired
                ? repaired.lookup
                : retry.buildAddRetryCommand(options, repaired.changes),
            details: { field: 'depends', expected: 'T###', actual: trimmed },
          },
        );
      }
      const exists = await dataAccessor.taskExists(trimmed);
      if (!exists) {
        throw new CleoError(ExitCode.NOT_FOUND, `Dependency task not found: ${trimmed}`, {
          fix: `cleo find "${trimmed}"`,
          details: { field: 'depends', actual: trimmed },
        });
      }
    }
  }

  // Phase validation using targeted metadata queries
  let phase = options.phase;
  const projectMeta = await dataAccessor.getMetaValue<ProjectMeta>('project_meta');
  let updatedProjectMeta: ProjectMeta | null = null;

  if (phase) {
    validatePhaseFormat(phase);
    // Check if phase exists in project
    const phases = projectMeta?.phases ?? {};
    if (!phases[phase]) {
      if (!options.addPhase) {
        const validPhases = Object.keys(phases).join(', ');
        // T14867 AC3: retry under the closest existing phase; with none yet,
        // retry creating it (--add-phase), as the message says.
        const retry = await loadRetryCommand();
        const known = Object.keys(phases);
        const phaseFix = retry.buildAddRetryCommand(
          options,
          known.length > 0 ? { phase: retry.closestValue(phase, known) } : { 'add-phase': true },
        );
        throw new CleoError(
          ExitCode.NOT_FOUND,
          `Phase '${phase}' not found. Valid phases: ${validPhases || 'none'}. Use --add-phase to create new.`,
          {
            fix: phaseFix,
            details: { field: 'phase', expected: Object.keys(phases), actual: phase },
          },
        );
      }
      // Create phase
      const order = Object.keys(phases).length + 1;
      const name = phase
        .split('-')
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
      updatedProjectMeta = projectMeta ?? { name: '', phases: {} };
      if (!updatedProjectMeta.phases) updatedProjectMeta.phases = {};
      updatedProjectMeta.phases[phase] = { order, name, status: 'pending' as const };
    }
  } else {
    // Inherit from project.currentPhase
    if (projectMeta?.currentPhase) {
      phase = projectMeta.currentPhase;
    }
  }

  // Parent hierarchy validation using targeted queries
  let parentTaskForProjection: Task | null = null;
  if (parentId) {
    if (!/^T\d{3,}$/.test(parentId)) {
      // T14867 AC3: retry with the id canonicalised, or look up one that is not an id.
      const retry = await loadRetryCommand();
      const canonical = retry.canonicalTaskId(parentId);
      throw new CleoError(ExitCode.INVALID_INPUT, `Invalid parent ID format: ${parentId}`, {
        fix:
          canonical !== null
            ? retry.buildAddRetryCommand(options, { parent: canonical })
            : retry.idLookupCommand(parentId),
        details: { field: 'parentId', expected: 'T###', actual: parentId },
      });
    }
    // Validate parent exists
    const parentTask = await dataAccessor.loadSingleTask(parentId);
    if (!parentTask) {
      throw new CleoError(ExitCode.PARENT_NOT_FOUND, `Parent task ${parentId} not found`, {
        // T14867 AC3: the exact lookup; `cleo find T123` resolves an id exactly.
        fix: `cleo find ${parentId}`,
        details: { field: 'parentId', actual: parentId },
      });
    }

    // T11811 AC1 — reject filing NET-NEW work under an IRREVERSIBLY-TERMINAL
    // parent (`cancelled` / `archived`). A child added under such a parent is
    // born stranded — the parent can never be auto-reopened to satisfy it.
    //
    // `done` is deliberately EXCLUDED: PM-Core V2 design-point 5 (saga T10538)
    // reopens a `done` parent (and done ancestors) when a child is filed under
    // it, so the child is NOT stranded — see the reopen logic below. Mirrors the
    // `s !== 'done'` carve-out already in satisfies-validator.ts. Skip entirely
    // for the historical-replay escape hatch (legacy rows reference terminals).
    const parentIsIrreversiblyTerminal =
      TERMINAL_TASK_STATUSES.has(parentTask.status) && parentTask.status !== 'done';
    if (!options.skipContainmentInvariant && parentIsIrreversiblyTerminal) {
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Cannot file new work under ${parentId}: its status is '${parentTask.status}' (terminal). ` +
          `A child under a terminal parent is born stranded. Pick a non-terminal parent ` +
          `(cleo find), or reopen ${parentId} first (cleo restore task ${parentId}).`,
        {
          // T14867: choosing another parent, or reopening this one, is the
          // caller's decision, so no fix; the message names both ways.
          details: {
            field: 'parentId',
            expected: 'non-terminal parent (pending|active|blocked|done)',
            actual: parentTask.status,
          },
        },
      );
    }

    parentTaskForProjection = parentTask;

    // Read hierarchy limits from config via policy module
    const config = await loadConfig(cwd);
    const policy = resolveHierarchyPolicy(config);

    // Depth check using ancestor chain
    const ancestors = await dataAccessor.getAncestorChain(parentId);
    const parentDepth = ancestors.length;
    if (exceedsMaxDepth(parentDepth, policy.maxDepth)) {
      // T11491 — DHQ-044: produce a clear actionable message that names the
      // container the caller SHOULD target instead.
      //
      // The ancestor chain is ordered [root, …, immediateParent]:
      // `sqlite-data-accessor.ts` builds it with `ORDER BY depth DESC` and
      // re-sorts "ancestors from root down", so the LAST element is the
      // prospective parent's own parent — the grandparent of the node being
      // added. (A prior comment here claimed the reverse order and pointed at
      // ancestors[0]; the code was always right, the comment was not. Stated
      // explicitly so nobody "fixes" the index to match the prose.)
      //
      // T11293: NEVER suggest "omit --parent to create a standalone task."
      // Under strict-spine containment (T11811) only sagas may be root-level,
      // and the parent may have been auto-inferred from the session focus
      // (so the user never supplied --parent in the first place). Point to a
      // concrete higher-level container, or to --parent none to escape
      // auto-inference (the task will still need a valid parent).
      const grandparent = ancestors.length > 0 ? ancestors[ancestors.length - 1] : undefined;

      // The tier the caller actually asked for. `taskType` is still the raw
      // `--type` here (inference runs further down), so an unset type means
      // "whatever this parent implies" — the same derivation the containment
      // check below applies.
      const requestedChildType = taskType ?? childTypeForParentType(parentTask.type ?? 'task');

      // A suggestion that cannot be executed is worse than no suggestion. The
      // previous version always offered `--parent <grandparent>` on the grounds
      // that it is shallower, and said nothing about TYPE. But the caller's
      // `--type` travels with the retry, and the containment matrix only admits
      // saga→epic, epic→task, task→subtask — so `--type subtask --parent <epic>`
      // clears this depth check and is then refused by the matrix below. Two
      // field reports (GH: a user on 2026.9.5, and an agent that burned three
      // `cleo add` calls) followed that hint from exit 11 straight into exit 6.
      // Only offer the grandparent when it can legally hold what was asked for.
      const grandparentAccepts =
        grandparent !== undefined &&
        isAllowedWorkGraphParentType(requestedChildType, grandparent.type ?? 'task');

      // T12136 (GH #1232/#1238) — when the parent was INHERITED rather than
      // named, say so FIRST. Otherwise the message reads as though the caller
      // asked to file under `parentId`, and the only actionable-looking line
      // points into a hierarchy the caller never intended to touch. Naming the
      // inference converts the suggestion from misleading to optional.
      const wasInherited = options.parentSource === 'session-inference';
      const provenance = wasInherited
        ? `You did not pass --parent: ${parentId} was inherited from the active session ` +
          `pointer (cleo current). `
        : '';
      const escapeHint = wasInherited
        ? ' Or pass --parent <id> explicitly to override the session pointer, or --parent none to suppress inference.'
        : '';

      // T11293: NEVER suggest "omit --parent to create a standalone task" —
      // under strict-spine containment only a saga may be a root.
      const suggestion = grandparentAccepts
        ? ` File it under --parent ${grandparent?.id} as --type ${requestedChildType} instead.`
        : ` A ${requestedChildType} can only be filed under ${describeLegalParents(requestedChildType)}, ` +
          `and every one of those is already at or past the cap here. Re-scope the work so it ` +
          `belongs to an existing container, or raise hierarchy.maxDepth in .cleo/config.json.`;

      throw new CleoError(
        ExitCode.DEPTH_EXCEEDED,
        `${provenance}Cannot add a ${requestedChildType} under ${parentId}: it is a ` +
          `${parentTask.type ?? 'task'} at depth ${parentDepth}, and a child would sit at depth ` +
          `${parentDepth + 1}, past the hierarchy cap of ${policy.maxDepth} ` +
          `(saga 0, epic 1, task 2, subtask 3).${suggestion}${escapeHint}`,
        {
          // T14867 AC3: the caller's own command, filed under the grandparent;
          // with no legal container only the caller can re-scope, so no fix.
          ...(grandparentAccepts && grandparent !== undefined
            ? {
                fix: (await loadRetryCommand()).buildAddRetryCommand(options, {
                  type: requestedChildType,
                  parent: grandparent.id,
                }),
              }
            : {}),
          details: {
            field: 'parentId',
            expected: `depth <= ${policy.maxDepth}`,
            actual: parentDepth + 1,
            requestedChildType,
            // Only ever names a parent that can legally hold `requestedChildType`.
            suggestedParentId: grandparentAccepts ? grandparent?.id : undefined,
            suggestedParentTitle: grandparentAccepts ? grandparent?.title : undefined,
            parentSource: options.parentSource ?? 'explicit',
          },
        },
      );
    }

    // Sibling limit (0 = unlimited)
    if (policy.maxSiblings > 0) {
      const children = await dataAccessor.getChildren(parentId);
      const counted = policy.countDoneInLimit
        ? children.length
        : children.filter((t) => t.status !== 'done').length;
      if (counted >= policy.maxSiblings) {
        throw new CleoError(
          ExitCode.SIBLING_LIMIT,
          // T14867: filing elsewhere or raising the cap is the caller's choice,
          // so no fix; the message names both ways.
          `Parent ${parentId} already has ${counted} children (limit: ${policy.maxSiblings}). ` +
            `File it under another parent, or raise the limit with ` +
            `\`cleo config set hierarchy.maxSiblings <n>\` (0 = unlimited).`,
          {
            details: {
              field: 'parentId',
              expected: `<= ${policy.maxSiblings} siblings`,
              actual: counted,
            },
          },
        );
      }
    }

    // Active siblings cap
    const activeCount = await dataAccessor.countActiveChildren(parentId);
    if (policy.maxActiveSiblings > 0 && activeCount >= policy.maxActiveSiblings) {
      throw new CleoError(
        ExitCode.SIBLING_LIMIT,
        `Parent ${parentId} already has ${activeCount} active (not done or cancelled) children ` +
          `(maxActiveSiblings=${policy.maxActiveSiblings}). Complete or cancel one of them, ` +
          `then retry this add.`,
        {
          // T14867: the exact next step: list the children to pick one to close.
          fix: `cleo list --parent ${parentId} --limit 0`,
          details: {
            field: 'parentId',
            expected: `<= ${policy.maxActiveSiblings} active siblings`,
            actual: activeCount,
          },
        },
      );
    }

    const parentTypeForValidation: TaskType = parentTask.type ?? 'task';
    // An explicit `--type` is honoured verbatim so the containment check below
    // can REJECT it. Passing it as `currentType` instead would let the helper's
    // reparent fallback rewrite it (`--type subtask` under an epic would become
    // `task`) and silently create the wrong tier rather than refusing.
    const childTypeForParent = taskType ?? childTypeForParentType(parentTypeForValidation);
    if (!isAllowedWorkGraphParentType(childTypeForParent, parentTypeForValidation)) {
      // T12756: name the exact tier the parent accepts (e.g. `--type task`
      // under a task → `--type subtask`) instead of only restating the matrix.
      const acceptedChildType = childTypeForParentType(parentTypeForValidation);
      const canSuggestType =
        acceptedChildType !== childTypeForParent &&
        isAllowedWorkGraphParentType(acceptedChildType, parentTypeForValidation);
      // T14870: say which parent types this type allows, name both ways out
      // (--type or --parent), and hand back the caller's own add, changed.
      const isRootTier = !(['saga', 'epic', 'task', 'subtask'] as const).some((t) =>
        isAllowedWorkGraphParentType(childTypeForParent, t),
      );
      const keepTypeParent = isRootTier
        ? null
        : `<id of ${describeLegalParents(childTypeForParent)}>`;
      const { buildAddRetryCommand } = await loadRetryCommand();
      const asAcceptedType = buildAddRetryCommand(options, {
        type: acceptedChildType,
        parent: parentId,
      });
      const underOtherParent = buildAddRetryCommand(options, {
        type: childTypeForParent,
        parent: keepTypeParent,
      });
      const keepTypeHint = isRootTier
        ? `a ${childTypeForParent} is a root tier: drop --parent`
        : `--parent <id of ${describeLegalParents(childTypeForParent)}> to keep --type ${childTypeForParent}`;
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Invalid parent type for ${childTypeForParent}: parent ${parentId} has type ` +
          `'${parentTypeForValidation}'. A ${childTypeForParent} may only be filed under ` +
          `${describeLegalParents(childTypeForParent)}, and a ${parentTypeForValidation} holds ` +
          `${acceptedChildType}s. ` +
          (canSuggestType
            ? `Use --type ${acceptedChildType} to file it under ${parentId}, or ${keepTypeHint}.`
            : `Use ${keepTypeHint}.`),
        {
          // T14867: keeping the type needs a parent only the caller can name;
          // that command carries a placeholder, so it is never the fix.
          ...(canSuggestType || keepTypeParent === null
            ? { fix: canSuggestType ? asAcceptedType : underOtherParent }
            : {}),
          alternatives: [
            ...(canSuggestType
              ? [
                  {
                    action: `File it as a ${acceptedChildType} under ${parentId}`,
                    command: asAcceptedType,
                  },
                ]
              : []),
            {
              action: `Keep --type ${childTypeForParent} under ${describeLegalParents(childTypeForParent)}`,
              command: underOtherParent,
            },
          ],
          details: {
            field: 'parentId',
            expected: 'saga->epic | epic->task | task->subtask',
            actual: {
              parentType: parentTypeForValidation,
              childType: childTypeForParent,
              ancestorTypes: ancestors.map((a) => a.type),
            },
          },
        },
      );
    }
  }

  if (taskType === 'subtask' && !parentId) {
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      // T14867: only the caller knows which task holds it, so no fix.
      'Subtask tasks require a parent: pass --parent with the id of the task it belongs to.',
    );
  }

  if (taskType) {
    try {
      validateTaskType(taskType);
    } catch (err) {
      // T14867 AC3: retry with the closest valid type.
      if (!(err instanceof CleoError)) throw err;
      const retry = await loadRetryCommand();
      // @sync-invariant none:input-shape an invalid --type is refused before anything is written
      throw new CleoError(err.code, err.message, {
        fix: runnableAddFix([{ field: 'type', message: err.message }], options, retry),
        ...(err.details !== undefined ? { details: err.details } : {}),
        ...(err.codeName !== undefined ? { codeName: err.codeName } : {}),
        cause: err,
      });
    }
  } else {
    // Infer type from parent using targeted query
    if (!parentId) {
      taskType = 'task';
    } else {
      const parent = await dataAccessor.loadSingleTask(parentId);
      if (!parent) {
        taskType = 'task';
      } else if (parent.type === 'saga') {
        taskType = 'epic';
      } else if (parent.type === 'epic') {
        taskType = 'task';
      } else {
        taskType = 'subtask';
      }
    }
  }

  // Validate explicit pipelineStage if provided (T060)
  if (options.pipelineStage) {
    validatePipelineStage(options.pipelineStage);
  }

  // ---- T11576 / PM-Core V2 design-point 3: disallow mixed parent ACs ----
  // Adding a child under a parent injects a typed `child_task` projection AC
  // into that parent (the projection write near the end of this function). If a
  // NON-container parent (a `task` or `subtask` authored as a leaf with its own
  // free-text ACs) gains a child, its acceptance array silently mixes two
  // incompatible kinds — hand-authored text criteria and machine-managed child
  // projections — turning a leaf into a half-defined container by surprise. PM-
  // Core V2 design-point 3 — "Mixed parent text ACs plus children should be
  // disallowed for new work" — requires such a leaf to be EITHER a task defined
  // by its own text ACs OR a container defined by its children, not both.
  //
  // Scope: `epic` and `saga` are CONTAINERS by design — their text ACs describe
  // the container's own outcome and they legitimately hold child projections
  // (this is the canonical PM-Core V2 shape, e.g. saga T10538's AC1-6 text +
  // AC7-16 child rows). Strict lifecycle mode even REQUIRES epics to carry >=5
  // text ACs. So the guard fires ONLY for `task`/`subtask` parents.
  //
  // Runs during validation (before the dry-run preview return below) so both
  // `--dry-run` and real adds are rejected identically. Container parents and
  // pure single-mode leaves are unaffected — the guard fires only when a
  // text-AC-bearing non-container leaf is about to gain its first child.
  if (
    parentId &&
    !options.skipMixedAcParentGuard &&
    parentTaskForProjection &&
    parentTaskForProjection.type !== 'epic' &&
    parentTaskForProjection.type !== 'saga'
  ) {
    const parentAcRows = await dataAccessor.getAcRows(parentId);
    const parentHasTextAc = parentAcRows.some((row) => row.kind === 'text');
    if (parentHasTextAc && options.autoDecompose && !options.dryRun) {
      // Resolve the guard instead of reporting it. Dynamic import because
      // `decompose.ts` imports `addTask` from here — a static import would close
      // the cycle. The decompose runs BEFORE the projection write below, so by
      // the time this add inserts, the parent is a pure container and
      // design-point 3 holds for real rather than being waived.
      const { decomposeTask } = await import('./decompose.js');
      const moved = await decomposeTask({ taskId: parentId }, cwd, dataAccessor);
      if (moved.childId) {
        autoDecomposed = { childId: moved.childId, movedAcceptance: moved.movedAcceptance };
      }
    } else if (parentHasTextAc) {
      // T12756: the usual intent is "related follow-up work", which belongs as a
      // SIBLING under the leaf's own container (typically its epic) linked back
      // with --relates, plus a dependency edge from the leaf onto the new task.
      const siblingContainerId = parentTaskForProjection.parentId ?? null;
      // T14867: the sibling is the caller's own command, refiled beside the
      // leaf (same type, under the leaf's container, related to it), so the
      // fix runs as printed. It leaves the leaf untouched; --auto-decompose
      // would move its acceptance criteria, which is the caller's call.
      const siblingAddCommand = (await loadRetryCommand()).buildSiblingAddCommand(
        options,
        parentId,
        siblingContainerId,
      );
      const siblingDependsCommand = `cleo update ${parentId} --add-depends <new>`;
      throw new CleoError(
        ExitCode.VALIDATION_ERROR,
        `Cannot add child under ${parentId}: it is a ${parentTaskForProjection.type} with its ` +
          `own free-text acceptance criteria, and adding a child would mix hand-authored text ` +
          `ACs with machine-managed child_task projections (PM-Core V2 design-point 3). A ` +
          `${parentTaskForProjection.type} must be either a leaf defined by its own text ACs OR ` +
          `a container defined by its children, not both. (Epics and sagas are exempt — they are ` +
          `containers by design.) To keep ${parentId} a leaf, file the new work as a sibling ` +
          `(the fix), then make ${parentId} depend on it (\`${siblingDependsCommand}\`, the new ` +
          `task's id replacing <new>). Otherwise re-run this add with --auto-decompose, or run ` +
          `\`cleo decompose ${parentId}\` first — either moves ${parentId}'s text acceptance ` +
          `criteria onto a new first child, leaving ${parentId} a pure container, after which ` +
          `this add succeeds. (Or promote ${parentId} to an epic if it is meant to hold ` +
          `children.) Clearing the ACs by hand with \`cleo update ${parentId} --acceptance ""\` ` +
          `does NOT work: acceptance enforcement rejects an empty criteria list.`,
        {
          fix: siblingAddCommand,
          details: {
            field: 'parentId',
            parentId,
            parentType: parentTaskForProjection.type,
            textAcCount: parentAcRows.filter((row) => row.kind === 'text').length,
            reason: 'mixed_parent_text_ac_plus_child',
            siblingContainerId,
          },
          alternatives: [
            {
              action: siblingContainerId
                ? `File it as a sibling under ${siblingContainerId}, related to ${parentId}`
                : `File it as a root-level task related to ${parentId}`,
              command: siblingAddCommand,
            },
            {
              action: `Make ${parentId} depend on the new sibling`,
              command: siblingDependsCommand,
            },
            {
              action: `Turn ${parentId} into a container, then add the child`,
              command: `cleo decompose ${parentId}`,
            },
          ],
        },
      );
    }
  }

  // BRAIN-powered duplicate detection (T1633) — query active tasks for semantic similarity.
  // Runs before the exact-title duplicate check so warnings/rejections surface early.
  // Capture the decision now; persist committed provenance with the task.
  let duplicateBypass: DuplicateBypassAuditEntry | undefined;
  // Skip on dry-run (no data written).
  if (!options.dryRun) {
    const { checkDuplicatesBounded, buildWarnMessage, buildRejectMessage } = await import(
      './duplicate-detector.js'
    );

    // T12117 (#1244): bounded and fail-OPEN. This runs BEFORE the insert, so a
    // stall here does not slow the write down — it loses it. Reported from the
    // field: three `cleo add` attempts at 280 s each, none of which created a
    // row. The row is the product; duplicate detection is enrichment.
    const dupCheck = await checkDuplicatesBounded(
      options.title,
      options.description ?? '',
      dataAccessor,
      options.labels ?? [],
      cwd,
    );

    if (dupCheck.shouldReject && !options.forceDuplicate) {
      throw new CleoError(
        ExitCode.DUPLICATE_TASK_LIKELY,
        buildRejectMessage(dupCheck.candidates, dupCheck.tier),
        {
          // T14867: inspect the likeliest duplicate first; never hand back the
          // bypass, which an agent would run verbatim and file the duplicate.
          ...(dupCheck.candidates[0] !== undefined
            ? { fix: `cleo show ${dupCheck.candidates[0].id}` }
            : {}),
          details: {
            field: 'title',
            candidates: dupCheck.candidates,
            maxScore: dupCheck.maxScore,
            // A System One rejection is a probability >= 0.5, not a 0.92 similarity.
            threshold: dupCheck.tier === 'decision' ? 0.5 : 0.92,
            tier: dupCheck.tier,
          },
        },
      );
    }

    if (dupCheck.shouldReject && options.forceDuplicate) {
      duplicateBypass = {
        incomingTitle: options.title,
        incomingDescription: options.description ?? '',
        matchedCandidates: dupCheck.candidates,
        maxScore: dupCheck.maxScore,
        timestamp: new Date().toISOString(),
        agent: 'system',
      };
    }

    if (dupCheck.shouldWarn) {
      // Emit warning to stderr; does not block insertion.
      process.stderr.write(`${buildWarnMessage(dupCheck.candidates)}\n`);
      warnings.push(buildWarnMessage(dupCheck.candidates));
    }
  }

  // Exact-title duplicate detection using targeted query
  const { tasks: candidateDupes } = await dataAccessor.queryTasks({
    search: options.title,
    limit: 50,
  });
  // `forceDuplicate` is honoured here as well as by the semantic check above.
  // This 60-second window exists to absorb accidental double-submits, but it
  // returned the EXISTING task without inserting and without throwing, so a
  // caller that had explicitly said "yes, create it anyway" silently got back a
  // row it did not create. `cleo decompose` hits this every time it runs on a
  // task filed moments earlier — the common case — because the child it creates
  // deliberately inherits the parent's title.
  const duplicate = options.forceDuplicate
    ? null
    : findRecentDuplicate(options.title, phase, candidateDupes);
  if (duplicate) {
    return { task: duplicate, duplicate: true, ...(warnings.length > 0 && { warnings }) };
  }

  // T14920: an open task naming the same PR number, branch or ticket id is
  // very likely the same work under a different title. Warn (never block),
  // and fail open: this is a read for advice, the write is the product.
  try {
    const refs = await import('./reference-duplicates.js');
    // Bounded: at most 10 references, 50 candidate rows per search token.
    const named = refs.capReferences(
      refs.extractTaskReferences(`${options.title}\n${options.description ?? ''}`),
      10,
    );
    if (refs.hasReferences(named)) {
      const { matches } = await refs.findTasksNamingReferences(named, {
        accessor: dataAccessor,
        openOnly: true,
        limit: 50,
      });
      const warning = refs.buildReferenceWarning(matches);
      if (warning) warnings.push(warning);
    }
  } catch {
    // Advisory only: a failed read must never lose the add.
  }

  // Dry run: build a preview task without allocating a sequence ID or writing to the DB.
  // Must be checked before allocateNextTaskId to avoid advancing the counter on no-op runs.
  if (options.dryRun) {
    const previewNow = new Date().toISOString();

    // Resolve pipeline stage for the preview without any DB writes
    let previewParentForStage: import('./pipeline-stage.js').ResolvedParent | null = null;
    if (parentId) {
      const previewParentTask = await dataAccessor.loadSingleTask(parentId);
      previewParentForStage = previewParentTask
        ? { pipelineStage: previewParentTask.pipelineStage, type: previewParentTask.type }
        : null;
    }
    const previewPipelineStage = resolveDefaultPipelineStage({
      explicitStage: options.pipelineStage,
      taskType: taskType ?? null,
      parentTask: previewParentForStage,
    });
    const previewPosition =
      options.position !== undefined
        ? options.position
        : await dataAccessor.getNextPosition(parentId);

    const previewTask: Task = {
      id: 'T???',
      title: options.title,
      description: options.description ?? '',
      status,
      priority,
      type: taskType,
      parentId: parentId || null,
      position: previewPosition,
      positionVersion: 0,
      size,
      pipelineStage: previewPipelineStage,
      createdAt: previewNow,
      updatedAt: previewNow,
    };
    if (phase) previewTask.phase = phase;
    if (options.kind !== undefined) previewTask.kind = options.kind;
    if (options.scope !== undefined) previewTask.scope = options.scope;
    if (options.severity !== undefined) previewTask.severity = options.severity;
    if (options.waitingOn !== undefined) previewTask.waitingOn = options.waitingOn;
    if (options.labels?.length) previewTask.labels = options.labels.map((l) => l.trim());
    if (options.files?.length) previewTask.files = options.files.map((f) => f.trim());
    if (normalizedAcceptance?.length) previewTask.acceptance = normalizedAcceptance;
    if (options.depends?.length) previewTask.depends = options.depends.map((d) => d.trim());
    if (options.notes) {
      const previewNote = `${new Date()
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d+Z$/, ' UTC')}: ${options.notes}`;
      previewTask.notes = [previewNote];
    }
    if (status === 'blocked' && options.description) {
      previewTask.blockedBy = options.description;
    }
    if (status === 'done') {
      previewTask.completedAt = previewNow;
    }
    if (taskType !== 'epic') {
      const pCfg = await loadConfig(cwd);
      if (pCfg.verification?.enabled) {
        previewTask.verification = buildDefaultVerification(previewNow);
      }
    }
    return { task: previewTask, dryRun: true, ...(warnings.length > 0 && { warnings }) };
  }

  const taskId = await allocateNextTaskId(cwd);

  const now = new Date().toISOString();

  // Resolve pipeline stage: explicit > parent inheritance > type default (T060)
  let resolvedParentForStage: import('./pipeline-stage.js').ResolvedParent | null = null;
  if (parentId) {
    // Re-use the already-validated parent task (loaded above)
    const parentForStage = await dataAccessor.loadSingleTask(parentId);
    resolvedParentForStage = parentForStage
      ? { pipelineStage: parentForStage.pipelineStage, type: parentForStage.type }
      : null;
  }
  const resolvedPipelineStage = resolveDefaultPipelineStage({
    explicitStage: options.pipelineStage,
    taskType: taskType ?? null,
    parentTask: resolvedParentForStage,
  });

  // Child stage ceiling check (T062): child stage must not exceed parent epic's stage.
  // If the direct parent is an epic, check against it; otherwise walk ancestors.
  if (parentId && taskType !== 'epic') {
    let epicToCheck: import('@cleocode/contracts').Task | null = null;
    if (resolvedParentForStage?.type === 'epic') {
      // Direct parent is an epic — load its full record to pass to validateChildStageCeiling
      epicToCheck = await dataAccessor.loadSingleTask(parentId);
    } else {
      // Walk up from the parent to find the nearest epic ancestor
      epicToCheck = await findEpicAncestor(parentId, dataAccessor);
    }
    if (epicToCheck) {
      await validateChildStageCeiling(
        { childStage: resolvedPipelineStage, epicId: epicToCheck.id },
        dataAccessor,
        cwd,
      );
    }
  }

  // Compute next position using SQL-level allocation (race-safe, T024)
  let position: number;
  if (options.position !== undefined) {
    position = options.position;
  } else {
    position = await dataAccessor.getNextPosition(parentId);
  }

  // Build task object
  const task: Task = {
    id: taskId,
    title: options.title,
    description: options.description ?? '',
    status,
    priority,
    type: taskType,
    parentId: parentId || null,
    position,
    positionVersion: 0,
    size,
    createdAt: now,
    updatedAt: now,
  };

  // Assign pipeline stage (always set — auto-assigned if not explicit) (T060)
  task.pipelineStage = resolvedPipelineStage;

  // T944/T9072: wire orthogonal axes
  if (options.kind !== undefined) task.kind = options.kind;
  if (options.scope !== undefined) task.scope = options.scope;
  if (options.severity !== undefined) task.severity = options.severity;
  if (options.waitingOn !== undefined) task.waitingOn = options.waitingOn;

  // Add optional fields
  if (phase) task.phase = phase;
  if (options.labels?.length) task.labels = options.labels.map((l) => l.trim());
  if (options.files?.length) task.files = options.files.map((f) => f.trim());
  if (normalizedAcceptance?.length) task.acceptance = normalizedAcceptance;
  if (options.depends?.length) task.depends = options.depends.map((d) => d.trim());
  if (options.notes) {
    const timestampedNote = `${new Date()
      .toISOString()
      .replace('T', ' ')
      .replace(/\.\d+Z$/, ' UTC')}: ${options.notes}`;
    task.notes = [timestampedNote];
  }
  if (status === 'blocked' && options.description) {
    task.blockedBy = options.description;
  }
  if (status === 'done') {
    task.completedAt = now;
  }

  // T14718: record the filer. The session (and CLEO_AGENT_ID) that runs `add`
  // is the task's author for review purposes (`reviewAuthors`), so a task a
  // coordinator files and a worker delivers without claiming still has a
  // provable author, and the filer can never review it.
  if (filer !== null) task.provenance = filer;

  // Auto-initialize verification metadata on task creation (T061).
  // Only for non-epic tasks when verification is enabled in config.
  // Epics are containers and do not go through verification gates themselves.
  if (taskType !== 'epic') {
    const aCfg = await loadConfig(cwd);
    if (aCfg.verification?.enabled) {
      task.verification = buildDefaultVerification(now);
    }
  }

  // ---- T10538 / PM-Core V2 design-point 5: never silently hold a stale done parent ----
  // Adding a child under a `done` parent injects an unsatisfied `child_task` AC
  // into that parent (the projection write below). Leaving the parent `done`
  // makes it lie: it is marked complete while holding work that is not done.
  // Per the agent-trust design-point 5 — "silent stale 'done' parents destroy
  // agent trust" — reopen the done parent and any done ancestors so the
  // hierarchy honestly reflects the new unsatisfied child. This reuses the same
  // reopen semantics as `coreTaskReopen` (status→pending, clear completedAt,
  // preserve completion history in notes). The reopen is reported on the result
  // so the `add` caller sees what happened.
  // Loaded here: session end and briefing load this file, not that one (gate 39).
  const ancestorsToReopen: Task[] = parentTaskForProjection
    ? await (await import('./child-disposition.js')).doneAncestors(
        dataAccessor,
        parentTaskForProjection,
      )
    : [];

  const graph = await import('../memory/graph-auto-populate.js').catch(() => undefined);

  // Wrap all writes in a transaction for TOCTOU safety (T023)
  const createdAcceptanceCriteriaIds: string[] = [];
  const reopenedAncestorIds: string[] = [];
  const writeTask = async (tx: TransactionAccessor): Promise<void> => {
    const severityAttestation =
      options.severity === undefined
        ? undefined
        : await prepareSignedSeverityAttestation(
            {
              timestamp: now,
              title: task.title,
              severity: options.severity,
              taskId,
              ...(parentId ? { epic: parentId } : {}),
            },
            { cwd, ...(options.ownerCaller ? { ownerCaller: options.ownerCaller } : {}) },
          );

    // Position shuffling via bulk SQL update (T025)
    if (options.position !== undefined) {
      await dataAccessor.shiftPositions(parentId, options.position, 1);
    }

    // Insert the new task. Never an upsert: an id collision must fail loudly
    // with ID_COLLISION, not overwrite a different task (T12724).
    // T14871: the idempotency key commits in the same INSERT as the row.
    await tx.insertNewTask(task, idempotencyKey ? { origin: 'new', idempotencyKey } : undefined);

    // T10508 — DUAL WRITE: also persist AC rows into the new
    // task_acceptance_criteria table (T10502). The legacy
    // `tasks.acceptance` string lives on `task` and was just upserted
    // above via upsertSingleTask. We additionally hydrate the row-table
    // SSoT so future readers can resolve AC by stable UUID + ordinal.
    if (normalizedAcceptance?.length) {
      const acRows = buildFreshAcRows(taskId, normalizedAcceptance);
      // Fresh task — no history, no delete. Insert is the only mutation.
      await applyAcPlan(tx, taskId, { inserts: acRows, history: [], fullDelete: false });
      createdAcceptanceCriteriaIds.push(...acRows.map((row) => row.id));
    }

    // PM-Core V2 WorkGraph projection sync: parent_id is the containment edge,
    // and each newly-added direct child is mirrored as a parent-owned AC row so
    // completion criteria readers can resolve child work without inspecting
    // task_relations. Preserve existing gate objects in the parent JSON while
    // the row table carries child_task, source_key, and target_task_id state.
    if (parentId && parentTaskForProjection) {
      const parentAcRows = await tx.getAcRows(parentId);
      // PM-Core V2 child_task rows carry target_task_id/source_key fields.
      // The mixed JSON view retains existing typed gates and appends only the
      // new child projection as text. Text-input normalization is not a reader.
      const parentChildAcText = buildChildProjectionAcText(taskId, options.title);
      const parentChildOrdinal =
        parentAcRows.reduce((max, row) => Math.max(max, row.ordinal), 0) + 1;
      const parentChildSourceKey = childProjectionSourceKey(taskId);
      const parentChildAcRow = {
        id: buildAcRowId(parentId, parentChildSourceKey),
        taskId: parentId,
        ordinal: parentChildOrdinal,
        kind: 'child_task' as const,
        sourceKey: parentChildSourceKey,
        targetTaskId: taskId,
        projection: 'parent-child',
        text: parentChildAcText,
        contentHash: childProjectionFreshnessFingerprint(taskId, options.title),
      };
      await tx.insertAcRows([parentChildAcRow]);
      createdAcceptanceCriteriaIds.push(parentChildAcRow.id);

      // Re-read under the transaction: sibling creators may have appended
      // their parent projection after the initial validation snapshot.
      const currentParent = await dataAccessor.loadSingleTask(parentId);
      if (!currentParent)
        throw new CleoError(ExitCode.NOT_FOUND, `Parent task not found: ${parentId}`);
      const parentAcceptance = [...(currentParent.acceptance ?? []), parentChildAcText];
      await tx.updateTaskFields(parentId, {
        acceptanceJson: JSON.stringify(parentAcceptance),
        updatedAt: now,
      });
    }

    // T10538 / design-point 5: reopen any done ancestor so it never silently
    // holds the unsatisfied child injected above. Mirrors coreTaskReopen:
    // status→pending, clear completedAt, preserve completion history in notes.
    for (const ancestor of ancestorsToReopen) {
      const currentAncestor = await dataAccessor.loadSingleTask(ancestor.id);
      if (!currentAncestor)
        throw new CleoError(ExitCode.NOT_FOUND, `Ancestor task not found: ${ancestor.id}`);
      if (currentAncestor.status !== 'done') continue;
      const reopened: Task = {
        ...currentAncestor,
        status: 'pending',
        completedAt: undefined,
        updatedAt: now,
        notes: [
          ...(currentAncestor.notes ?? []),
          ...(currentAncestor.completedAt
            ? [`[${now}] completion-history: completedAt=${currentAncestor.completedAt}`]
            : []),
          `[${now}] Reopened by add of child ${taskId} (done parent gained an unsatisfied child)`,
        ],
      };
      await tx.upsertSingleTask(reopened);
      reopenedAncestorIds.push(ancestor.id);
    }

    // Update project metadata if a new phase was created
    if (options.addPhase && phase && updatedProjectMeta?.phases?.[phase]) {
      await tx.setMetaValue('project_meta', updatedProjectMeta);
    }

    // Audit log
    await tx.appendLog({
      id: `log-${Math.floor(Date.now() / 1000)}-${randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      action: 'task_created',
      taskId,
      actor: 'system',
      ...(task.provenance?.sessionId ? { sessionId: task.provenance.sessionId } : {}),
      details: {
        title: options.title,
        status,
        priority,
        pipelineStage: {
          value: resolvedPipelineStage,
          source: options.pipelineStage
            ? 'explicit'
            : resolvedParentForStage?.pipelineStage === resolvedPipelineStage
              ? 'inherited'
              : 'default',
        },
        ...(severityAttestation
          ? { severityAttestation: { ...severityAttestation, status: 'committed' } }
          : {}),
        ...(options.forceDuplicate
          ? {
              forceDuplicate: {
                ...duplicateBypass,
                requested: true,
                bypassed: duplicateBypass !== undefined,
                status: 'committed',
              },
            }
          : {}),
        ...(options.dependsWaiver !== undefined ? { dependsWaiver: options.dependsWaiver } : {}),
      },
      before: null,
      after: { title: options.title, status, priority },
    });
    // T13474: a gate profile declared at creation is audited like any change.
    const profile = gateProfileOf({ labels: options.labels });
    if (profile !== null) {
      await tx.appendLog({
        id: `log-${Math.floor(Date.now() / 1000)}-${randomBytes(3).toString('hex')}`,
        timestamp: new Date().toISOString(),
        action: 'gate_profile_changed',
        taskId,
        actor: 'system',
        details: { before: null, after: profile },
        before: { profile: null },
        after: { profile },
      });
    }
    // Commit the graph node with the task: a later writer cannot strand this
    // projection after the success envelope, and outer rollback removes both.
    await graph?.ensureTaskNode(resolveOrCwd(cwd), taskId, options.title, {
      status,
      priority,
      type: taskType,
      ...(parentId ? { parentId } : {}),
    });
  };
  // T16357: sync keeps the ancestors' reopen only under its own name.
  const racedKeyWinner = await runAsReopen(
    ancestorsToReopen.map((t) => t.status),
    () => dataAccessor.transaction(writeTask),
  ).then(
    () => null,
    // T14871: a concurrent add with the same key committed first, so the
    // UNIQUE key refused this insert; answer with the winner's task.
    async (err: Error) => {
      const winner =
        idempotencyKey === undefined ? null : await findTaskByKey(dataAccessor, idempotencyKey);
      if (winner === null || idempotencyKey === undefined) throw err;
      return idempotentReplay(winner, idempotencyKey, options.title, parentId);
    },
  );
  if (racedKeyWinner) return racedKeyWinner;

  if (duplicateBypass) {
    // Compatibility mirror only; the task transaction contains authoritative evidence.
    const { appendDuplicateBypassAudit } = await import('./duplicate-bypass-audit.js');
    const committedBypass = { ...duplicateBypass, taskId, status: 'committed' };
    await appendDuplicateBypassAudit(committedBypass, resolveOrCwd(cwd));
  }

  // T10538 / design-point 5: surface the ancestor reopen on the add result so
  // the operator is never surprised by a parent silently transitioning out of
  // `done`. The reopen itself already happened inside the transaction above.
  if (reopenedAncestorIds.length > 0) {
    warnings.push(
      `Reopened ${reopenedAncestorIds.length} done ancestor` +
        `${reopenedAncestorIds.length === 1 ? '' : 's'} (${reopenedAncestorIds.join(', ')}) ` +
        `because new child ${taskId} added unsatisfied work under a completed parent. ` +
        `Re-complete the ancestor(s) once ${taskId} is done.`,
    );
  }
  if (task.type !== 'epic' && (task.kind === 'research' || task.kind === 'spike'))
    warnings.push(await researchClosureNote(taskId, resolveOrCwd(cwd)));

  return {
    task,
    createdIds: { tasks: [taskId], acceptanceCriteria: createdAcceptanceCriteriaIds },
    ...(warnings.length > 0 && { warnings }),
    ...(reopenedAncestorIds.length > 0 && { reopenedAncestors: reopenedAncestorIds }),
    ...(autoDecomposed && { autoDecomposed }),
  };
}
