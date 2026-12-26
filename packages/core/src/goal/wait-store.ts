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
  GoalWaitHolder,
  GoalWaitOutcome,
  GoalWaitResumeRefusal,
  GoalWaitResumeRequest,
} from '@cleocode/contracts/goal-wait.js';
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { tasksGoalWait, tasksGoalWaitOutcome } from '../store/schema/goal.js';
import { jsonbText } from '../store/schema/jsonb.js';
import { getDb } from '../store/sqlite.js';

/** Machine-readable failure on a durable-wait write path. */
export class GoalWaitStoreError extends Error {
  /** Stable error code for the caller. */
  readonly code: string;

  /** Create a durable-wait store failure. */
  constructor(code: string, message: string) {
    super(message);
    this.name = 'GoalWaitStoreError';
    this.code = code;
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
  /** Discriminates a refused resume. */
  ok: false;
  /** Machine-readable refusal and current fence. */
  refusal: GoalWaitResumeRefusal;
}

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
  /** Stored descriptor. */
  wait: GoalExternalWait;
  /** Terminal outcome, absent while the wait is unresolved. */
  outcome?: GoalWaitOutcome;
}

interface GoalWaitSelectRow {
  descriptor: GoalExternalWait;
  generation: number;
  status: string;
  outcome: GoalWaitOutcome | null;
}

const GOAL_WAIT_SELECTION = {
  descriptor: jsonbText<GoalExternalWait>(sql`${tasksGoalWait.descriptor}`),
  generation: tasksGoalWait.generation,
  status: tasksGoalWait.status,
  outcome: jsonbText<GoalWaitOutcome | null>(sql`${tasksGoalWait.outcome}`),
};

function getWaitRow(db: NodeSQLiteDatabase, waitId: string): GoalWaitSelectRow | null {
  const row = db
    .select(GOAL_WAIT_SELECTION)
    .from(tasksGoalWait)
    .where(eq(tasksGoalWait.waitId, waitId))
    .get() as GoalWaitSelectRow | undefined;
  return row ?? null;
}

function assertSupportedWait(wait: GoalExternalWait): void {
  if (wait.version !== 1) {
    // @sync-invariant none:input-shape only the reviewed contract version may persist a wait
    throw new GoalWaitStoreError(
      'E_WAIT_VERSION_UNSUPPORTED',
      `Goal wait contract version ${String(wait.version)} is not supported.`,
    );
  }
  if (wait.kind === 'task' && wait.awaits.length === 0) {
    // @sync-invariant none:input-shape an empty target set would create a wait that never resolves
    throw new GoalWaitStoreError(
      'E_WAIT_EMPTY_TARGET',
      `Goal wait ${wait.waitId} needs at least one task status.`,
    );
  }
}

/**
 * Persist a descriptor idempotently by `waitId`.
 *
 * @param wait - Versioned external-wait descriptor.
 * @param cwd - Project root override.
 * @returns The stored descriptor, including one persisted by an earlier retry.
 */
export async function recordGoalWait(
  wait: GoalExternalWait,
  cwd?: string,
): Promise<GoalExternalWait> {
  assertSupportedWait(wait);
  const db = await getDb(cwd);
  db.insert(tasksGoalWait)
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
  const stored = getWaitRow(db, wait.waitId);
  if (!stored) {
    // @sync-invariant none:input-shape the descriptor insert returned no durable row to resume
    throw new GoalWaitStoreError('E_WAIT_NOT_FOUND', `Goal wait ${wait.waitId} was not stored.`);
  }
  return stored.descriptor;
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
  return { wait: row.descriptor, ...(row.outcome ? { outcome: row.outcome } : {}) };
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
  if (outcome.version !== 1) {
    // @sync-invariant none:input-shape only the reviewed outcome version may resolve a wait
    throw new GoalWaitStoreError(
      'E_WAIT_VERSION_UNSUPPORTED',
      `Goal wait outcome version ${String(outcome.version)} is not supported.`,
    );
  }
  const db = await getDb(cwd);
  return db.transaction((tx) => {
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
      if (current.outcome.outcome === outcome.outcome) return current.outcome;
      // @sync-invariant none:input-shape a wait generation has exactly one terminal outcome
      throw new GoalWaitStoreError(
        'E_WAIT_ALREADY_RESOLVED',
        `Goal wait ${outcome.waitId} already has a terminal outcome.`,
      );
    }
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
      .set({ status: 'outcome', outcome, updatedAt: outcome.observedAt })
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
  });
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
  return db.transaction((tx) => {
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
      refusal: { code, currentGeneration: current.generation },
    });
    // @sync-invariant none:input-shape a resumed wait cannot be resumed again
    if (current.status === 'resumed') return refuse('E_WAIT_ALREADY_RESUMED');
    // @sync-invariant none:input-shape a stale continuation cannot advance the current fence
    if (current.generation !== request.generation) return refuse('E_WAIT_STALE_GENERATION');
    // @sync-invariant none:input-shape a non-terminal wait has no outcome to resume
    if (current.status !== 'outcome' || !current.outcome) return refuse('E_WAIT_NOT_TERMINAL');
    const generation = request.generation + 1;
    const updated = tx
      .update(tasksGoalWait)
      .set({ status: 'resumed', generation, updatedAt: Date.now() })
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
    return {
      ok: true,
      waitId: request.waitId,
      generation,
      holder: current.descriptor.holder,
      outcome: current.outcome,
    };
  });
}
