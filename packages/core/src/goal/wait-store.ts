/**
 * Durable external-goal wait persistence (T15869).
 *
 * CLEO stores descriptors, terminal observations and the per-holder generation
 * fence. OpenGoal evaluates conditions and schedules checks. Outcome recording
 * and resume are atomic, so a process crash cannot produce a lost or duplicate
 * continuation.
 *
 * @module @cleocode/core/goal/wait-store
 * @task T15869
 */

import type {
  GoalExternalWait,
  GoalWaitDescriptor,
  GoalWaitHolder,
  GoalWaitOutcome,
  GoalWaitResumeRefusal,
  GoalWaitResumeRequest,
} from '@cleocode/contracts/goal-wait.js';
import { TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { tasksGoalWait, tasksGoalWaitOutcome } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';

/** Machine-readable failure on a durable-wait write path. */
export class GoalWaitStoreError extends Error {
  /** Stable error code for the caller. */
  readonly code: string;
  /** Exact next step shown in the CLI error envelope. */
  readonly fix: string;
  /** Lowest generation the run still accepts, when a stale one was refused. */
  readonly nextGeneration?: number;

  /** Create a durable-wait store failure. */
  constructor(
    code: string,
    message: string,
    fix = 'Run `cleo goal wait --help`, correct the input, and retry.',
    nextGeneration?: number,
  ) {
    super(message);
    this.name = 'GoalWaitStoreError';
    this.code = code;
    this.fix = fix;
    if (nextGeneration !== undefined) this.nextGeneration = nextGeneration;
  }
}

/** Successful generation-checked resume with the exact holder and outcome. */
export interface GoalWaitResumeSuccess {
  /** Discriminates a successful resume. */
  ok: true;
  /** Resumed wait identity. */
  waitId: string;
  /** Incremented generation after the winning compare-and-swap. */
  generation: number;
  /** Goal run to resume. */
  holder: GoalWaitHolder;
  /** Terminal observation being resumed. */
  outcome: GoalWaitOutcome;
}

/** Refused generation-checked resume. */
export interface GoalWaitResumeFailure {
  /** State observed on the requested row, even when the generation points to a successor. */
  status: string;
  /** Discriminates a refused resume. */
  ok: false;
  /** Machine-readable refusal and current fence. */
  refusal: GoalWaitResumeRefusal;
}

/** Successful cancellation or abandonment of a durable wait. */
export interface GoalWaitCancelRequest extends GoalWaitResumeRequest {
  /** Owner-visible reason required to abandon a terminal wait without a successor. */
  reason?: string;
}

/** Successful cancellation or abandonment of a durable wait. */
export interface GoalWaitCancelSuccess {
  /** Discriminates a successful cancellation. */
  ok: true;
  /** Cancelled wait identity. */
  waitId: string;
  /** Unchanged generation fence. */
  generation: number;
  /** Final state selected from the prior row state. */
  status: 'cancelled' | 'abandoned';
  /** New cancellation outcome or retained terminal outcome. */
  outcome: GoalWaitOutcome;
  /** Durable owner-visible reason when abandonment had no successor. */
  abandonmentReason?: string;
}

/** Result of a generation-checked cancellation attempt. */
export type GoalWaitCancelResult = GoalWaitCancelSuccess | GoalWaitResumeFailure;

/** Result of an atomic durable-wait resume attempt. */
export type GoalWaitResumeResult = GoalWaitResumeSuccess | GoalWaitResumeFailure;

/** Filter for host evaluation of due waits. */
export interface GoalWaitDueFilter {
  /** Goal slug to evaluate. */
  goalSlug: string;
  /** Optional exact run; omit to inspect every run of the goal. */
  runId?: string;
}

/** Durable descriptor and its terminal outcome when one has been recorded. */
export interface GoalWaitSnapshot {
  /** Current persisted state. Resumed and abandoned rows retain their original outcome. */
  status: string;
  /** Stored descriptor. */
  wait: GoalExternalWait;
  /** Terminal outcome, absent while the wait is unresolved. */
  outcome?: GoalWaitOutcome;
  /** Durable owner-visible reason when abandonment had no successor. */
  abandonmentReason?: string;
}

interface GoalWaitSelectRow {
  descriptor: GoalExternalWait;
  generation: number;
  status: string;
  outcome: GoalWaitOutcome | null;
  abandonmentReason: string | null;
}

const GOAL_WAIT_SELECTION = {
  descriptor: jsonbText<GoalExternalWait>(sql`${tasksGoalWait.descriptor}`),
  generation: tasksGoalWait.generation,
  status: tasksGoalWait.status,
  outcome: jsonbText<GoalWaitOutcome | null>(sql`${tasksGoalWait.outcome}`),
  abandonmentReason: tasksGoalWait.abandonmentReason,
};

function getWaitRow(db: NodeSQLiteDatabase, waitId: string): GoalWaitSelectRow | null {
  const row = db
    .select(GOAL_WAIT_SELECTION)
    .from(tasksGoalWait)
    .where(eq(tasksGoalWait.waitId, waitId))
    .get() as GoalWaitSelectRow | undefined;
  return row ?? null;
}

function getHolderWaitRows(
  db: NodeSQLiteDatabase,
  goalSlug: string,
  runId: string,
): GoalWaitSelectRow[] {
  return db
    .select(GOAL_WAIT_SELECTION)
    .from(tasksGoalWait)
    .where(and(eq(tasksGoalWait.goalSlug, goalSlug), eq(tasksGoalWait.runId, runId)))
    .all() as GoalWaitSelectRow[];
}

function getSuccessorWait(
  db: NodeSQLiteDatabase,
  current: GoalWaitSelectRow,
): GoalWaitSelectRow | undefined {
  const wait = current.descriptor;
  return getHolderWaitRows(db, wait.holder.goalSlug, wait.holder.runId).find(
    (row) => row.descriptor.supersedesWaitId === wait.waitId && row.generation > current.generation,
  );
}

/** Require a stored successor in the same holder, linked to the current wait. */
function assertSuccessorLink(
  db: NodeSQLiteDatabase,
  current: GoalWaitSelectRow | null,
  successorWaitId: string,
): GoalWaitSelectRow {
  if (!current) {
    // @sync-invariant none:input-shape a superseding wait requires a stored predecessor
    throw new GoalWaitStoreError(
      'E_WAIT_SUPERSEDES_NOT_FOUND',
      `Goal wait successor ${successorWaitId} does not exist.`,
      `Record ${successorWaitId} first with \`cleo goal wait record\`, then retry.`,
    );
  }
  const successor = getWaitRow(db, successorWaitId);
  if (!successor) {
    // @sync-invariant none:input-shape a superseding wait requires a stored successor
    throw new GoalWaitStoreError(
      'E_WAIT_SUPERSEDES_NOT_FOUND',
      `Goal wait successor ${successorWaitId} does not exist.`,
      `Record ${successorWaitId} first with \`cleo goal wait record\`, then retry.`,
    );
  }
  const before = current.descriptor.holder;
  const after = successor.descriptor.holder;
  if (before.goalSlug !== after.goalSlug || before.runId !== after.runId) {
    // @sync-invariant none:input-shape supersession cannot cross goal runs
    throw new GoalWaitStoreError(
      'E_WAIT_SUPERSEDES_HOLDER_MISMATCH',
      `Goal wait ${current.descriptor.waitId} and successor ${successorWaitId} have different holders.`,
      'Use a successor with the same goalSlug and runId as the current wait.',
    );
  }
  if (successor.descriptor.supersedesWaitId !== current.descriptor.waitId) {
    // @sync-invariant none:input-shape a direct superseding outcome requires a linked successor
    throw new GoalWaitStoreError(
      'E_WAIT_SUPERSEDES_CONFLICT',
      `Goal wait ${successorWaitId} does not name ${current.descriptor.waitId} as its predecessor.`,
      `Set supersedesWaitId to ${current.descriptor.waitId} on the successor, then retry.`,
    );
  }
  if (successor.generation <= current.generation) {
    // @sync-invariant none:input-shape a superseding successor must advance the generation fence
    throw new GoalWaitStoreError(
      'E_WAIT_STALE_GENERATION',
      `Goal wait successor ${successorWaitId} must advance generation ${current.generation}.`,
    );
  }
  return successor;
}

/** JSON with sorted object keys, so an exact retry does not depend on key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
}

/** Outcome identity excludes only the observation clock; every semantic field must match. */
function canonicalOutcome(outcome: GoalWaitOutcome): string {
  const { observedAt: _observedAt, ...payload } = outcome;
  return canonical(payload);
}

const WAIT_KINDS = new Set([
  'timer',
  'ci',
  'pr',
  'review',
  'issue',
  'mbx',
  'release',
  'decision',
  'check',
  'task',
]);
const WAIT_TARGETS: Readonly<Record<string, readonly string[]>> = {
  ci: ['success', 'completed'],
  pr: ['merged', 'closed', 'checks-green'],
  review: ['approved', 'any-verdict'],
  issue: ['closed', 'reopened'],
  mbx: ['reply', 'ack'],
  check: ['success', 'completed'],
};
const WAIT_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  ci: ['ref', 'repository', 'workflow', 'headSha'],
  pr: ['ref', 'repository'],
  review: ['ref', 'repository', 'acceptanceCriterion'],
  issue: ['ref', 'repository'],
  mbx: ['ref'],
  release: ['repository', 'tag'],
  decision: ['decisionId'],
  check: ['repository', 'checkName', 'headSha'],
  task: ['ref'],
};
const OUTCOME_KINDS = new Set([
  'resolved',
  'expired',
  'cancelled',
  'superseded',
  'failed',
  'error',
]);
const MIN_EPOCH_MS = 1_000_000_000_000;

function inputError(code: string, message: string): never {
  // @sync-invariant none:input-shape malformed goal-wait input is rejected before any store mutation
  throw new GoalWaitStoreError(code, message);
}

function objectValue(value: unknown, label: string, code = 'E_WAIT_INPUT_INVALID') {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    inputError(code, `${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function textField(
  value: Record<string, unknown>,
  field: string,
  label = 'Goal wait',
  code = 'E_WAIT_INPUT_INVALID',
): string {
  const text = value[field];
  if (typeof text !== 'string' || text.trim().length === 0) {
    inputError(code, `${label}.${field} must be a nonempty string.`);
  }
  return text;
}

function integerField(value: Record<string, unknown>, field: string, optional = false): void {
  const number = value[field];
  if (optional && number === undefined) return;
  if (!Number.isSafeInteger(number) || Number(number) < 0) {
    // @sync-invariant none:input-shape a non-integer fence or counter is invalid input
    inputError('E_WAIT_INPUT_INVALID', `Goal wait.${field} must be a non-negative integer.`);
  }
}

function timestampField(value: Record<string, unknown>, field: string, optional = false): void {
  const number = value[field];
  if (optional && number === undefined) return;
  if (typeof number !== 'number' || !Number.isFinite(number) || number < MIN_EPOCH_MS) {
    // @sync-invariant none:input-shape seconds-scale and malformed timestamps are invalid input
    inputError(
      'E_WAIT_TIMESTAMP_INVALID', // @sync-invariant none:input-shape reject non-ms timestamps
      `Goal wait.${field} must be a UTC epoch-millisecond instant (at least ${MIN_EPOCH_MS}).`,
    );
  }
}

function enumField(
  value: Record<string, unknown>,
  field: string,
  allowed: readonly string[],
): void {
  const selected = value[field];
  if (typeof selected !== 'string' || !allowed.includes(selected)) {
    // @sync-invariant none:input-shape an unsupported enum value is invalid input
    inputError('E_WAIT_INPUT_INVALID', `Goal wait.${field} must be one of: ${allowed.join(', ')}.`);
  }
}

/** Validate every persisted field against the versioned goal-wait contract. */
function assertSupportedWait(wait: GoalWaitDescriptor): void {
  const value = objectValue(wait, 'Goal wait');
  if (value.version !== 1) {
    // @sync-invariant none:input-shape only the reviewed contract version may persist
    inputError(
      'E_WAIT_VERSION_UNSUPPORTED', // @sync-invariant none:input-shape unsupported contract version
      `Goal wait contract version ${String(value.version)} is not supported.`,
    );
  }
  const kind = textField(value, 'kind');
  if (!WAIT_KINDS.has(kind)) {
    // @sync-invariant none:input-shape an unknown condition kind must remain unevaluated
    inputError('E_WAIT_KIND_UNSUPPORTED', `Goal wait kind ${kind} is not supported.`);
  }
  textField(value, 'waitId');
  textField(value, 'reason');
  integerField(value, 'generation', true);
  integerField(value, 'checks');
  integerField(value, 'maxChecks', true);
  for (const field of ['createdAt', 'nextCheckAt']) timestampField(value, field);
  for (const field of ['lastCheckedAt', 'expiresAt']) timestampField(value, field, true);
  for (const field of ['lastError', 'supersedesWaitId', 'runId', 'containsCommit', 'headSha']) {
    if (value[field] !== undefined) textField(value, field);
  }
  // @sync-invariant none:input-shape a missing holder is a typed input refusal
  const holder = objectValue(value.holder, 'Goal wait.holder', 'E_WAIT_HOLDER_INVALID');
  // @sync-invariant none:input-shape a holder requires its goal identity
  textField(holder, 'goalSlug', 'Goal wait.holder', 'E_WAIT_HOLDER_INVALID');
  // @sync-invariant none:input-shape a holder requires its exact run identity
  textField(holder, 'runId', 'Goal wait.holder', 'E_WAIT_HOLDER_INVALID');
  for (const field of ['taskId', 'sessionId']) {
    // @sync-invariant none:input-shape optional holder identities must remain nonempty
    if (holder[field] !== undefined)
      textField(holder, field, 'Goal wait.holder', 'E_WAIT_HOLDER_INVALID'); // @sync-invariant none:input-shape invalid optional holder identity
  }
  const cadence = objectValue(value.cadence, 'Goal wait.cadence');
  for (const field of ['minIntervalMs', 'maxIntervalMs', 'factor']) {
    const number = cadence[field];
    if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0) {
      // @sync-invariant none:input-shape cadence numbers must be positive
      inputError('E_WAIT_INPUT_INVALID', `Goal wait.cadence.${field} must be positive.`);
    }
  }
  if (Number(cadence.minIntervalMs) > Number(cadence.maxIntervalMs)) {
    // @sync-invariant none:input-shape reversed cadence bounds are invalid input
    inputError('E_WAIT_INPUT_INVALID', 'Goal wait cadence minimum exceeds its maximum.');
  }
  enumField(value, 'evaluation', ['host', 'model']);
  enumField(value, 'wake', ['poll', 'event']);
  enumField(value, 'onIdentityChange', ['supersede', 'fail']);
  for (const field of WAIT_TEXT_FIELDS[kind] ?? []) textField(value, field);
  if (kind === 'timer') timestampField(value, 'until');
  if (kind === 'mbx') enumField(value, 'refKind', ['thread', 'message']);
  if (kind === 'task') {
    const awaited = value.awaits;
    if (!Array.isArray(awaited) || awaited.length === 0) {
      // @sync-invariant none:input-shape an empty task target set can never resolve
      inputError('E_WAIT_EMPTY_TARGET', `Goal wait ${String(value.waitId)} needs a task status.`);
    }
    for (const status of awaited) {
      if (!TASK_STATUSES.some((candidate) => candidate === status)) {
        // @sync-invariant none:input-shape task targets come from the shared status registry
        inputError('E_WAIT_INPUT_INVALID', `Goal wait task target ${String(status)} is invalid.`);
      }
    }
  } else if (WAIT_TARGETS[kind]) {
    const awaited = value.awaits;
    if (typeof awaited === 'string' && awaited.trim().length === 0) {
      // @sync-invariant none:input-shape an empty external target can never resolve
      inputError('E_WAIT_EMPTY_TARGET', `Goal wait ${String(value.waitId)} has an empty target.`);
    }
    enumField(value, 'awaits', WAIT_TARGETS[kind]);
  }
}

/** Validate one terminal outcome before it can mutate a durable wait. */
function assertSupportedOutcome(outcome: GoalWaitOutcome): void {
  const value = objectValue(outcome, 'Goal wait outcome');
  if (value.version !== 1) {
    // @sync-invariant none:input-shape only the reviewed contract version may persist
    inputError(
      'E_WAIT_VERSION_UNSUPPORTED', // @sync-invariant none:input-shape unsupported contract version
      `Goal wait outcome version ${String(value.version)} is not supported.`,
    );
  }
  textField(value, 'waitId', 'Goal wait outcome');
  integerField(value, 'generation');
  timestampField(value, 'observedAt');
  const kind = textField(value, 'outcome', 'Goal wait outcome');
  if (!OUTCOME_KINDS.has(kind)) {
    // @sync-invariant none:input-shape an unknown outcome kind is rejected before persistence
    inputError('E_WAIT_INPUT_INVALID', `Goal wait outcome ${kind} is not supported.`);
  }
  if (kind === 'superseded') textField(value, 'successorWaitId', 'Goal wait outcome');
  if (kind === 'error') textField(value, 'error', 'Goal wait outcome');
  const evidence = value.evidence;
  if (kind === 'failed' && (!Array.isArray(evidence) || evidence.length === 0)) {
    // @sync-invariant none:input-shape a failed outcome requires its supporting evidence
    inputError('E_WAIT_EVIDENCE_REQUIRED', 'A failed goal wait outcome needs durable evidence.');
  }
  if (evidence !== undefined) {
    if (!Array.isArray(evidence) || evidence.some((item) => typeof item !== 'string' || !item)) {
      // @sync-invariant none:input-shape evidence entries must be usable durable references
      inputError('E_WAIT_INPUT_INVALID', 'Goal wait outcome evidence must be nonempty strings.');
    }
  }
}

/** The highest generation a goal run has used; `0` before its first wait. */
function highestGeneration(rows: readonly GoalWaitSelectRow[]): number {
  return rows.reduce((value, row) => Math.max(value, row.generation), 0);
}

/** Refuse a generation the run has already passed, naming the one that works. */
function staleGeneration(holder: GoalWaitHolder, highest: number): GoalWaitStoreError {
  const next = highest + 1;
  // @sync-invariant none:input-shape a new wait must advance the holder's generation fence
  return new GoalWaitStoreError(
    'E_WAIT_STALE_GENERATION',
    `Goal run ${holder.goalSlug}/${holder.runId} is at generation ${highest}.`,
    `Record it with generation ${next}, or without a generation to take the next one.`,
    next,
  );
}

/**
 * The generation the next new wait of a goal run takes.
 *
 * @param holder - Goal and run.
 * @param cwd - Project root override.
 * @returns One above every generation the run has used.
 */
export async function nextGoalWaitGeneration(
  holder: GoalWaitHolder,
  cwd?: string,
): Promise<number> {
  const db = await getDb(cwd);
  return highestGeneration(getHolderWaitRows(db, holder.goalSlug, holder.runId)) + 1;
}

/**
 * Persist a descriptor idempotently by `waitId`.
 *
 * @param input - Versioned external-wait descriptor; without a generation it takes the run's next.
 * @param cwd - Project root override.
 * @returns The stored descriptor, including one persisted by an earlier retry.
 */
export async function recordGoalWait(
  input: GoalWaitDescriptor,
  cwd?: string,
): Promise<GoalExternalWait> {
  assertSupportedWait(input);
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const existing = getWaitRow(tx, input.waitId);
      const holderRows = getHolderWaitRows(tx, input.holder.goalSlug, input.holder.runId);
      const highest = highestGeneration(holderRows);
      // A retry without a generation must match what the first call stored.
      const wait: GoalExternalWait = {
        ...input,
        generation: input.generation ?? existing?.descriptor.generation ?? highest + 1,
      };
      if (existing) {
        if (canonical(existing.descriptor) === canonical(wait)) return existing.descriptor;
        // @sync-invariant none:input-shape an idempotency key cannot be reused for a different descriptor
        throw new GoalWaitStoreError(
          'E_WAIT_CONFLICT',
          `Goal wait ${wait.waitId} already stores a different descriptor.`,
        );
      }
      if (wait.supersedesWaitId) {
        const predecessor = getWaitRow(tx, wait.supersedesWaitId);
        if (!predecessor) {
          // @sync-invariant none:input-shape a superseding wait requires a stored predecessor
          throw new GoalWaitStoreError(
            'E_WAIT_SUPERSEDES_NOT_FOUND',
            `Goal wait ${wait.waitId} supersedes missing wait ${wait.supersedesWaitId}.`,
            `Record ${wait.supersedesWaitId} first with \`cleo goal wait record\`, then retry.`,
          );
        }
        if (
          predecessor.descriptor.holder.goalSlug !== wait.holder.goalSlug ||
          predecessor.descriptor.holder.runId !== wait.holder.runId
        ) {
          // @sync-invariant none:input-shape supersession cannot cross goal runs
          throw new GoalWaitStoreError(
            'E_WAIT_SUPERSEDES_HOLDER_MISMATCH',
            `Goal wait ${wait.waitId} and predecessor ${wait.supersedesWaitId} have different holders.`,
            'Use a predecessor with the same goalSlug and runId as the new wait.',
          );
        }
      }
      const live = holderRows.filter((row) => row.status === 'waiting' || row.status === 'outcome');
      const current = live[0];
      if (current) {
        if (live.length !== 1 || wait.supersedesWaitId !== current.descriptor.waitId) {
          // @sync-invariant none:input-shape a holder has one live wait, replaced only by its named successor
          throw new GoalWaitStoreError(
            'E_WAIT_HOLDER_BUSY',
            `Goal run ${wait.holder.goalSlug}/${wait.holder.runId} already has a live wait.`,
          );
        }
        if (wait.generation <= highest) {
          // @sync-invariant none:input-shape a successor must advance the holder's generation fence
          throw staleGeneration(wait.holder, highest);
        }
        const changedAt = Date.now();
        const superseded: GoalWaitOutcome | null = current.outcome
          ? null
          : {
              version: 1,
              waitId: current.descriptor.waitId,
              generation: current.generation,
              outcome: 'superseded',
              observedAt: changedAt,
              successorWaitId: wait.waitId,
            };
        if (superseded) {
          tx.insert(tasksGoalWaitOutcome)
            .values({
              eventId: `${current.descriptor.waitId}:${current.generation}`,
              waitId: current.descriptor.waitId,
              generation: current.generation,
              outcomeKind: 'superseded',
              observedAt: superseded.observedAt,
              payload: superseded,
            })
            .run();
        }
        const supersededUpdate = tx
          .update(tasksGoalWait)
          .set({
            status: current.outcome ? 'abandoned' : 'superseded',
            ...(superseded ? { outcome: superseded } : {}),
            updatedAt: changedAt,
          })
          .where(
            and(
              eq(tasksGoalWait.waitId, current.descriptor.waitId),
              eq(tasksGoalWait.generation, current.generation),
              eq(tasksGoalWait.status, current.outcome ? 'outcome' : 'waiting'),
            ),
          )
          .run();
        if (Number(supersededUpdate.changes) !== 1) {
          // @sync-invariant none:input-shape replacement cannot overwrite a concurrently changed wait
          throw new GoalWaitStoreError(
            'E_WAIT_STALE_GENERATION',
            `Goal wait ${current.descriptor.waitId} changed during replacement.`,
          );
        }
      } else if (wait.generation <= highest) {
        // @sync-invariant none:input-shape a new wait cannot move the holder's generation fence backwards
        throw staleGeneration(wait.holder, highest);
      }
      const inserted = tx
        .insert(tasksGoalWait)
        .values({
          waitId: wait.waitId,
          goalSlug: wait.holder.goalSlug,
          runId: wait.holder.runId,
          generation: wait.generation,
          kind: wait.kind,
          descriptor: wait,
          status: 'waiting',
          nextCheckAt: wait.nextCheckAt,
          createdAt: wait.createdAt,
          updatedAt: Date.now(),
        })
        .onConflictDoNothing()
        .run();
      if (Number(inserted.changes) !== 1) {
        const stored = getWaitRow(tx, wait.waitId);
        if (stored && canonical(stored.descriptor) === canonical(wait)) return stored.descriptor;
        if (stored) {
          // @sync-invariant none:input-shape a concurrent retry reused the wait id for another descriptor
          throw new GoalWaitStoreError(
            'E_WAIT_CONFLICT',
            `Goal wait ${wait.waitId} already stores a different descriptor.`,
          );
        }
        // @sync-invariant none:input-shape a competing holder write lost the atomic insert
        throw new GoalWaitStoreError(
          'E_WAIT_HOLDER_BUSY',
          `Goal run ${wait.holder.goalSlug}/${wait.holder.runId} was claimed concurrently.`,
        );
      }
      return wait;
    },
    { behavior: 'immediate' },
  );
}

/**
 * Read a durable descriptor by stable identity.
 *
 * @param waitId - Stable wait identity.
 * @param cwd - Project root override.
 * @returns The descriptor, or `null` when absent.
 */
export async function getGoalWait(waitId: string, cwd?: string): Promise<GoalExternalWait | null> {
  const db = await getDb(cwd);
  return getWaitRow(db, waitId)?.descriptor ?? null;
}

/**
 * Read a descriptor with its terminal outcome for the CLI and host runtime.
 *
 * @param waitId - Stable wait identity.
 * @param cwd - Project root override.
 * @returns The wait snapshot, or `null` when absent.
 */
export async function getGoalWaitSnapshot(
  waitId: string,
  cwd?: string,
): Promise<GoalWaitSnapshot | null> {
  const db = await getDb(cwd);
  const row = getWaitRow(db, waitId);
  if (!row) return null;
  return {
    status: row.status,
    wait: row.descriptor,
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(row.abandonmentReason ? { abandonmentReason: row.abandonmentReason } : {}),
  };
}

/**
 * List waiting descriptors due for host evaluation in one goal or exact run.
 *
 * @param holder - Goal slug and optional run identity to evaluate.
 * @param now - Current UTC epoch milliseconds.
 * @param cwd - Project root override.
 * @returns Due descriptors in deterministic check order.
 */
export async function listDueGoalWaits(
  holder: GoalWaitDueFilter,
  now: number,
  cwd?: string,
): Promise<GoalExternalWait[]> {
  const db = await getDb(cwd);
  const runFilter = holder.runId === undefined ? [] : [eq(tasksGoalWait.runId, holder.runId)];
  const rows = db
    .select({ descriptor: GOAL_WAIT_SELECTION.descriptor })
    .from(tasksGoalWait)
    .where(
      and(
        eq(tasksGoalWait.goalSlug, holder.goalSlug),
        ...runFilter,
        eq(tasksGoalWait.status, 'waiting'),
        lte(tasksGoalWait.nextCheckAt, now),
      ),
    )
    .orderBy(asc(tasksGoalWait.nextCheckAt), asc(tasksGoalWait.waitId))
    .all() as Array<{ descriptor: GoalExternalWait }>;
  return rows.map((row) => row.descriptor);
}

/**
 * Record one terminal outcome and its append-only ledger event atomically.
 * Replaying the same outcome is a no-op; stale or contradictory writers fail.
 *
 * @param outcome - Terminal observation from the host evaluator.
 * @param cwd - Project root override.
 * @returns The stored terminal outcome.
 */
export async function recordGoalWaitOutcome(
  outcome: GoalWaitOutcome,
  cwd?: string,
): Promise<GoalWaitOutcome> {
  assertSupportedOutcome(outcome);
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const current = getWaitRow(tx, outcome.waitId);
      if (!current) {
        // @sync-invariant none:input-shape an outcome cannot mutate a wait that does not exist
        throw new GoalWaitStoreError(
          'E_WAIT_NOT_FOUND',
          `Goal wait ${outcome.waitId} does not exist.`,
        );
      }
      if (current.generation !== outcome.generation) {
        // @sync-invariant none:input-shape a stale evaluator cannot mutate the current generation
        throw new GoalWaitStoreError(
          'E_WAIT_STALE_GENERATION',
          `Goal wait ${outcome.waitId} is at generation ${current.generation}.`,
        );
      }
      if (current.outcome) {
        if (canonicalOutcome(current.outcome) === canonicalOutcome(outcome)) return current.outcome;
        // @sync-invariant none:input-shape a wait generation has exactly one terminal outcome payload
        throw new GoalWaitStoreError(
          'E_WAIT_ALREADY_RESOLVED',
          `Goal wait ${outcome.waitId} already has a different terminal outcome.`,
        );
      }
      if (outcome.outcome === 'superseded')
        assertSuccessorLink(tx, current, outcome.successorWaitId);
      tx.insert(tasksGoalWaitOutcome)
        .values({
          eventId: `${outcome.waitId}:${outcome.generation}`,
          waitId: outcome.waitId,
          generation: outcome.generation,
          outcomeKind: outcome.outcome,
          observedAt: outcome.observedAt,
          payload: outcome,
        })
        .run();
      const updated = tx
        .update(tasksGoalWait)
        .set({
          status: outcome.outcome === 'superseded' ? 'superseded' : 'outcome',
          outcome,
          updatedAt: outcome.observedAt,
        })
        .where(
          and(
            eq(tasksGoalWait.waitId, outcome.waitId),
            eq(tasksGoalWait.generation, outcome.generation),
            eq(tasksGoalWait.status, 'waiting'),
          ),
        )
        .run();
      if (Number(updated.changes) !== 1) {
        // @sync-invariant none:input-shape the terminal outcome lost its atomic wait mutation
        throw new GoalWaitStoreError(
          'E_WAIT_ALREADY_RESOLVED',
          `Goal wait ${outcome.waitId} changed while recording its outcome.`,
        );
      }
      return outcome;
    },
    { behavior: 'immediate' },
  );
}

/**
 * Cancel a waiting row or abandon a terminal row without replacing its outcome.
 *
 * @param request - Versioned wait identity and expected generation.
 * @param cwd - Project root override.
 * @returns The final state and its new or retained terminal outcome.
 */
export async function cancelGoalWait(
  request: GoalWaitCancelRequest,
  cwd?: string,
): Promise<GoalWaitCancelResult> {
  if (request.version !== 1) {
    // @sync-invariant none:input-shape only the reviewed cancellation request version is accepted
    throw new GoalWaitStoreError(
      'E_WAIT_VERSION_UNSUPPORTED',
      'Goal wait cancel version is invalid.',
    );
  }
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const current = getWaitRow(tx, request.waitId);
      if (!current) {
        // @sync-invariant none:input-shape a cancel cannot mutate a wait that does not exist
        throw new GoalWaitStoreError(
          'E_WAIT_NOT_FOUND',
          `Goal wait ${request.waitId} does not exist.`,
        );
      }
      const refuse = (code: GoalWaitResumeRefusal['code']): GoalWaitResumeFailure => ({
        ok: false,
        status: current.status,
        refusal: { code, currentGeneration: current.generation },
      });
      // @sync-invariant none:input-shape a stale generation cannot cancel the current wait
      if (current.generation !== request.generation) return refuse('E_WAIT_STALE_GENERATION');
      // @sync-invariant none:input-shape a resumed wait cannot be cancelled
      if (current.status === 'resumed') return refuse('E_WAIT_ALREADY_RESUMED');
      if ((current.status === 'cancelled' || current.status === 'abandoned') && current.outcome) {
        return {
          ok: true,
          waitId: current.descriptor.waitId,
          generation: current.generation,
          status: current.status,
          outcome: current.outcome,
          ...(current.abandonmentReason ? { abandonmentReason: current.abandonmentReason } : {}),
        };
      }
      const waiting = current.status === 'waiting' && !current.outcome;
      if (!waiting && (current.status !== 'outcome' || !current.outcome)) {
        // @sync-invariant none:input-shape only waiting or terminal rows can be cancelled
        return refuse('E_WAIT_NOT_TERMINAL');
      }
      const successor = waiting ? undefined : getSuccessorWait(tx, current);
      const abandonmentReason = !waiting && !successor ? request.reason?.trim() : undefined;
      if (!waiting && !successor && !abandonmentReason) {
        // @sync-invariant none:input-shape terminal abandonment needs a successor or an explicit durable reason
        throw new GoalWaitStoreError(
          'E_WAIT_ABANDON_REASON_REQUIRED',
          `Abandoning terminal goal wait ${request.waitId} requires a successor or --reason.`,
          `Retry \`cleo goal wait cancel --wait ${request.waitId} --generation ${request.generation} --reason <reason>\`.`,
        );
      }
      const observedAt = Date.now();
      const outcome: GoalWaitOutcome = waiting
        ? {
            version: 1,
            waitId: current.descriptor.waitId,
            generation: current.generation,
            outcome: 'cancelled',
            observedAt,
          }
        : current.outcome!;
      if (waiting) {
        tx.insert(tasksGoalWaitOutcome)
          .values({
            eventId: `${current.descriptor.waitId}:${current.generation}`,
            waitId: current.descriptor.waitId,
            generation: current.generation,
            outcomeKind: 'cancelled',
            observedAt,
            payload: outcome,
          })
          .run();
      }
      const updated = tx
        .update(tasksGoalWait)
        .set({
          status: waiting ? 'cancelled' : 'abandoned',
          ...(waiting ? { outcome } : {}),
          ...(abandonmentReason ? { abandonmentReason } : {}),
          updatedAt: observedAt,
        })
        .where(
          and(
            eq(tasksGoalWait.waitId, current.descriptor.waitId),
            eq(tasksGoalWait.generation, current.generation),
            eq(tasksGoalWait.status, waiting ? 'waiting' : 'outcome'),
          ),
        )
        .run();
      if (Number(updated.changes) !== 1) {
        // @sync-invariant none:input-shape a lost cancellation rolls back its outcome
        throw new GoalWaitStoreError(
          'E_WAIT_STALE_GENERATION',
          `Goal wait ${request.waitId} changed during cancellation.`,
        );
      }
      return {
        ok: true,
        waitId: current.descriptor.waitId,
        generation: current.generation,
        status: waiting ? 'cancelled' : 'abandoned',
        outcome,
        ...(abandonmentReason ? { abandonmentReason } : {}),
      };
    },
    { behavior: 'immediate' },
  );
}

/**
 * Resume a terminal wait through a per-holder compare-and-swap fence.
 * The winner increments generation; replayed and competing attempts are refused.
 *
 * @param request - Versioned wait identity and expected generation.
 * @param cwd - Project root override.
 * @returns The exact holder and outcome, or a typed refusal.
 */
export async function resumeGoalWait(
  request: GoalWaitResumeRequest,
  cwd?: string,
): Promise<GoalWaitResumeResult> {
  const db = await getDb(cwd);
  return db.transaction(
    (tx) => {
      const current = getWaitRow(tx, request.waitId);
      if (!current) {
        // @sync-invariant none:input-shape a resume cannot mutate a wait that does not exist
        throw new GoalWaitStoreError(
          'E_WAIT_NOT_FOUND',
          `Goal wait ${request.waitId} does not exist.`,
        );
      }
      const refuse = (code: GoalWaitResumeRefusal['code']): GoalWaitResumeFailure => ({
        ok: false,
        status: current.status,
        refusal: { code, currentGeneration: current.generation },
      });
      if (current.status === 'superseded' && current.outcome?.outcome === 'superseded') {
        // @sync-invariant none:input-shape a superseded continuation resumes only at its successor fence
        const successor = getWaitRow(tx, current.outcome.successorWaitId);
        return {
          ok: false,
          status: current.status,
          refusal: {
            code: 'E_WAIT_STALE_GENERATION', // @sync-invariant none:input-shape superseded continuation is stale
            currentGeneration: successor?.generation ?? current.generation,
          },
        };
      }
      if (current.status === 'abandoned') {
        const successor = getSuccessorWait(tx, current);
        return {
          ok: false,
          status: current.status,
          refusal: {
            code: 'E_WAIT_ABANDONED', // @sync-invariant none:input-shape abandoned continuation must use a successor or a new wait
            currentGeneration: successor?.generation ?? current.generation,
          },
        };
      }
      // @sync-invariant none:input-shape a stale continuation cannot advance the current fence
      if (current.generation !== request.generation) return refuse('E_WAIT_STALE_GENERATION');
      // @sync-invariant none:input-shape a resumed wait cannot be resumed again
      if (current.status === 'resumed') return refuse('E_WAIT_ALREADY_RESUMED');
      // @sync-invariant none:input-shape a non-terminal wait has no outcome to resume
      if (current.status !== 'outcome' || !current.outcome) return refuse('E_WAIT_NOT_TERMINAL');
      const generation = request.generation + 1;
      const updated = tx
        .update(tasksGoalWait)
        .set({
          status: 'resumed',
          generation,
          descriptor: { ...current.descriptor, generation },
          updatedAt: Date.now(),
        })
        .where(
          and(
            eq(tasksGoalWait.waitId, request.waitId),
            eq(tasksGoalWait.generation, request.generation),
            eq(tasksGoalWait.status, 'outcome'),
          ),
        )
        .run();
      // @sync-invariant none:input-shape the compare-and-swap lost to another resume attempt
      if (Number(updated.changes) !== 1) return refuse('E_WAIT_STALE_GENERATION');
      const stored = getWaitRow(tx, request.waitId);
      if (!stored?.outcome || stored.generation !== generation) {
        // @sync-invariant none:input-shape a successful resume must expose the descriptor and fence from one stored row
        throw new GoalWaitStoreError(
          'E_WAIT_STALE_GENERATION',
          `Goal wait ${request.waitId} changed while reading its resumed state.`,
        );
      }
      return {
        ok: true,
        waitId: request.waitId,
        generation: stored.generation,
        holder: stored.descriptor.holder,
        outcome: stored.outcome,
      };
    },
    { behavior: 'immediate' },
  );
}
