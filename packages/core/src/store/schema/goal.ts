/**
 * Drizzle schema for the `tasks_goal` table and its durable external-wait
 * descriptor/outcome tables — CLEO's DB-persisted goal state.
 *
 * Pattern A (ADR-068 / the SQLite-consolidation decision): one file per scope
 * (this table lives INSIDE the project `cleo.db`, opened via
 * `openCleoDb('project', cwd)` / `getTasksDb`), domain-prefixed table name
 * (`tasks_goal`), and an idempotency
 * key as the natural primary key so a re-issued `create` coalesces via
 * `onConflictDoNothing` rather than duplicating a row.
 *
 * Per-agent isolation: every row carries `session_id` + `agent_id` resolved
 * from E0 (`resolveSessionIdFromEnv` / `resolveAgentIdFromEnv`). The
 * `idx_tasks_goal_owner_active` index serves the dominant lookup —
 * "the active goal for THIS agent" — so two concurrent agents never collide on
 * one global row (the session-bleed class this saga exists to kill).
 *
 * `criteria` is a JSONB column (binary, queryable in-SQL) via the reusable
 * {@link jsonb} customType. The load-bearing read rule applies: whole-value
 * reads MUST project `json(col)` (see {@link jsonbText}) — never `JSON.parse`
 * the raw BLOB bytes. `last_verdict` is whole-value-read-only structured state,
 * so it uses JSONB too and is always read back through `json(col)`.
 *
 * @epic T11290 EP-CLEO-GOAL-SYSTEM
 * @task T11377
 * @saga T11283 SG-COGNITIVE-SUBSTRATE
 * @adr ADR-068
 */

import type {
  GoalExternalWait,
  GoalFileCopy,
  GoalJudgeVerdict,
  GoalKind,
  GoalRunCopy,
  GoalWaitOutcome,
} from '@cleocode/contracts';
import { sql } from 'drizzle-orm';
import { blob, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { jsonb } from './jsonb.js';

/**
 * Per-agent goal record, persisted in `tasks.db`.
 *
 * Survives process restart (the whole point — Claude-Code forgets the goal on a
 * fresh process; CLEO does not). Keyed by `idempotency_key` so the create path
 * is safe to retry. `goal_kind` is the serialized {@link GoalKind} discriminated
 * union (whole-value JSONB read) that routes the judge: evidence path for
 * `task-completion`, LLM fallback for `fuzzy`.
 *
 * @task T11377
 */
export const tasksGoal = sqliteTable(
  'tasks_goal',
  {
    /**
     * Idempotency key + primary identity. A re-issued create with the same key
     * coalesces via `onConflictDoNothing` instead of inserting a duplicate.
     */
    idempotencyKey: text('idempotency_key').primaryKey(),
    /**
     * Resolved owning session id (`resolveSessionIdFromEnv`). `null` for the
     * global-scope / no-session case. Half of the per-agent ownership key.
     */
    sessionId: text('session_id'),
    /**
     * Resolved owning agent handle (`resolveAgentIdFromEnv`). `null` when spawn
     * injected no agent identity. The other half of the per-agent ownership key.
     */
    agentId: text('agent_id'),
    /** Parent goal id when this is a sub-goal, else `null`. */
    parentGoalId: text('parent_goal_id'),
    /**
     * Serialized {@link GoalKind} discriminated union (JSONB). Drives the judge
     * route. Read whole via `json(col)` — never parse the raw BLOB.
     */
    goalKind: jsonb<GoalKind>('goal_kind').notNull(),
    /** Human-readable statement of the agent's intent. */
    intent: text('intent').notNull(),
    /**
     * Append-only acceptance criteria (JSONB array of strings). Appended via
     * the store's `appendCriteria`; read whole via `json(col)`.
     */
    criteria: jsonb<string[]>('criteria').notNull().default(sql`jsonb('[]')`),
    /** Current lifecycle status (GoalStatus). */
    status: text('status').notNull().default('active'),
    /** Hard turn cap before the loop abandons the goal. */
    turnBudget: integer('turn_budget').notNull(),
    /** Turns consumed so far (never exceeds `turn_budget`). */
    turnsUsed: integer('turns_used').notNull().default(0),
    /** Auto-pause reason when `status = 'paused'`, else `null`. */
    pausedReason: text('paused_reason'),
    /**
     * Most recent {@link GoalJudgeVerdict} (JSONB), persisted so `cleo goal
     * status` shows the last reason without re-judging. `null` before the first
     * judge. Read whole via `json(col)`.
     */
    lastVerdict: jsonb<GoalJudgeVerdict>('last_verdict'),
    /** ISO-8601 creation timestamp. */
    createdAt: text('created_at').notNull(),
    /** ISO-8601 last-update timestamp. */
    updatedAt: text('updated_at').notNull(),
    /** Short name for people (T16589). */
    title: text('title'),
    /** The run as its engine last recorded it (T16589), read through `json(run)`. */
    run: jsonb<GoalRunCopy>('run'),
    /** The files the copy holds, whose bytes are in `tasks_goal_file`; read through `json(files)`. */
    files: jsonb<GoalFileCopy[]>('files'),
    /** Raised by one with every change of the copy. */
    revision: integer('revision').notNull().default(0),
    /** Portable natural row identity. */
    uid: text('uid'),
  },
  (table) => [
    uniqueIndex('uq_tasks_goal_uid').on(table.uid),
    // Dominant lookup: "the active goal for THIS (session, agent)". Keying the
    // index on (session_id, agent_id, status) lets getActiveGoal hit an index
    // instead of scanning, and structurally scopes the read per agent.
    index('idx_tasks_goal_owner_active').on(table.sessionId, table.agentId, table.status),
    // Sub-goal traversal: find children of a parent goal.
    index('idx_tasks_goal_parent').on(table.parentGoalId),
  ],
);

/** Row type for `tasks_goal` SELECT queries (T11377). */
export type TasksGoalRow = typeof tasksGoal.$inferSelect;
/** Row type for `tasks_goal` INSERT operations (T11377). */
export type NewTasksGoalRow = typeof tasksGoal.$inferInsert;

/**
 * The bytes of a goal's files, in parts (T16589). A file that only grows, such as
 * the ledger, rewrites its last part. `tasks_goal.files` says which rows make up a
 * file and what the whole must hash to; both change in one transaction.
 */
export const tasksGoalFile = sqliteTable(
  'tasks_goal_file',
  {
    /** `<goal id>/<path>#<part>`: the same on every device. */
    id: text('id').primaryKey(),
    /** The `tasks_goal` row the file belongs to. */
    goalId: text('goal_id').notNull(),
    /** Path inside the goal folder, with forward slashes. */
    path: text('path').notNull(),
    /** Position of this part, from 0. */
    part: integer('part').notNull(),
    /** The part's bytes, unchanged. */
    body: blob('body', { mode: 'buffer' }).notNull(),
    /** SHA-256 of this part. */
    sha256: text('sha256').notNull(),
    /** Portable natural row identity. */
    uid: text('uid'),
  },
  (table) => [
    index('idx_tasks_goal_file_goal').on(table.goalId, table.path, table.part),
    uniqueIndex('uq_tasks_goal_file_uid').on(table.uid),
  ],
);

/** Durable external-wait descriptor and its current terminal/resume state. */
export const tasksGoalWait = sqliteTable(
  'tasks_goal_wait',
  {
    /** Stable wait identity and local primary key. */
    waitId: text('wait_id').primaryKey(),
    /** Goal slug that owns the wait. */
    goalSlug: text('goal_slug').notNull(),
    /** Exact goal run that owns the wait. */
    runId: text('run_id').notNull(),
    /** Per-holder compare-and-swap generation. */
    generation: integer('generation').notNull(),
    /** External condition discriminant retained for indexed inspection. */
    kind: text('kind').notNull(),
    /** Full versioned descriptor, read through `json(descriptor)`. */
    descriptor: jsonb<GoalExternalWait>('descriptor').notNull(),
    /** Lifecycle state: `waiting`, `outcome`, `superseded`, `cancelled`, `abandoned`, or `resumed`. */
    status: text('status').notNull().default('waiting'),
    /** Current terminal outcome once observed, read through `json(outcome)`. */
    outcome: jsonb<GoalWaitOutcome>('outcome'),
    /** Owner-visible reason required when a terminal wait is abandoned without a successor. */
    abandonmentReason: text('abandonment_reason'),
    /** Next UTC epoch-millisecond evaluation instant. */
    nextCheckAt: integer('next_check_at').notNull(),
    /** UTC epoch-millisecond creation instant. */
    createdAt: integer('created_at').notNull(),
    /** UTC epoch-millisecond last mutation instant. */
    updatedAt: integer('updated_at').notNull(),
    /** Portable natural row identity. */
    uid: text('uid'),
    /** Portable row birth fingerprint. */
    birthFp: text('birth_fp'),
  },
  (table) => [
    index('idx_tasks_goal_wait_due').on(
      table.goalSlug,
      table.runId,
      table.status,
      table.nextCheckAt,
    ),
    uniqueIndex('uq_tasks_goal_wait_uid').on(table.uid),
    uniqueIndex('idx_tasks_goal_wait_holder_live')
      .on(table.goalSlug, table.runId)
      .where(sql`status IN ('waiting', 'outcome')`),
  ],
);

/** Append-only terminal observation recorded for a durable external wait. */
export const tasksGoalWaitOutcome = sqliteTable(
  'tasks_goal_wait_outcome',
  {
    /** Stable event identity and local primary key. */
    eventId: text('event_id').primaryKey(),
    /** Wait this terminal observation belongs to. */
    waitId: text('wait_id').notNull(),
    /** Per-holder generation observed by the evaluator. */
    generation: integer('generation').notNull(),
    /** Terminal outcome discriminant retained for indexed inspection. */
    outcomeKind: text('outcome_kind').notNull(),
    /** UTC epoch-millisecond observation instant. */
    observedAt: integer('observed_at').notNull(),
    /** Full outcome payload, read through `json(payload)`. */
    payload: jsonb<GoalWaitOutcome>('payload').notNull(),
    /** Portable natural row identity. */
    uid: text('uid'),
    /** Portable row birth fingerprint. */
    birthFp: text('birth_fp'),
  },
  (table) => [
    uniqueIndex('idx_tasks_goal_wait_outcome_once').on(table.waitId, table.generation),
    uniqueIndex('uq_tasks_goal_wait_outcome_uid').on(table.uid),
  ],
);

/** Row type for `tasks_goal_wait` SELECT queries (T15869). */
export type TasksGoalWaitRow = typeof tasksGoalWait.$inferSelect;
/** Row type for `tasks_goal_wait_outcome` SELECT queries (T15869). */
export type TasksGoalWaitOutcomeRow = typeof tasksGoalWaitOutcome.$inferSelect;
