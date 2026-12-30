/**
 * Zod schema for a parsed goal/v1 {@link GoalContract} (ADR-097 A1 §3, T15397).
 *
 * The schema describes the NORMALISED contract that `core/goal/contract`'s
 * `parseContract` returns (durations as `wallMs`, counts as integers, every
 * default filled), field for field with CLEO Goal's `src/contract/types.ts`,
 * including `workstreams` (T169) and `autonomy.level` (T170). Every object is
 * strict, so a field the parser emits and this schema lacks fails validation.
 * The raw goal.yaml is laxer (`wall: 90m`, `tokens: 3M`, bare task ids); only
 * the parser reads it. `scripts/emit-schemas.mjs` publishes this schema as
 * `schemas/goal-contract.schema.json`.
 *
 * Kept apart from `goal-contract.ts` so type-only consumers pay no zod cost,
 * and out of the contracts barrel so barrel loaders gain no module (gate 39):
 * import it from `@cleocode/contracts/goal-contract-schema.js`.
 *
 * @module @cleocode/contracts/goal-contract-schema
 * @epic T15359
 * @task T15397
 */

import { z } from 'zod';
import {
  GOAL_AMEND_CLASSES,
  GOAL_AUTONOMY_LEVELS,
  GOAL_CLEO_GATES,
  GOAL_CONTRACT_SCHEMA,
  GOAL_DELEGABLE_ACTS,
  GOAL_PRIORITIES,
  GOAL_ROUTINE_DECISIONS,
} from './goal-contract.js';

/**
 * The three CLEO `satisfies:` AC-reference forms a criterion's `proves` entry
 * may take: `T123#AC2`, `T123#<uuid>` and `T123#AC2@<14-digit pin>`
 * (CLEO Goal `AC_REF`).
 */
export const GOAL_AC_REF_REGEX =
  /^T\d+#(?:AC\d{1,4}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:@\d{14})?$/;

/** A goal slug: kebab-case, at most 64 characters. */
export const GOAL_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A CLEO task, saga or epic id as a goal contract names it (`T123`). */
export const GOAL_TASK_ID_REGEX = /^[A-Z]{1,4}\d+$/;

/** A `supersedes` pointer: `<slug>@<lock-prefix>`. */
export const GOAL_SUPERSEDES_REGEX = /^[a-z0-9][a-z0-9-]{0,63}@[0-9a-f]{8,64}$/;

/** A workstream handle: lowercase kebab-case, at most 40 characters. */
export const GOAL_WORKSTREAM_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** An explicit workstream worker address (`agent@host`); no wildcards. */
export const GOAL_WORKER_ADDRESS_REGEX = /^[a-z0-9][a-z0-9-]{1,39}@[a-z0-9][a-z0-9.-]{1,63}$/;

const cleoGateSchema = z.enum(GOAL_CLEO_GATES);

/** Zod schema for a `command` check. */
export const goalCommandCheckSchema = z.strictObject({
  kind: z.literal('command'),
  run: z.string().min(1),
  expect: z
    .strictObject({
      exit: z.number().optional(),
      stdout_contains: z.string().optional(),
      stdout_regex: z.string().optional(),
    })
    .optional(),
  timeout: z.number().positive().optional(),
  runs: z.number().int().min(1).max(10).optional(),
  live: z.literal(true).optional(),
});

/** Zod schema for a `file` check. */
export const goalFileCheckSchema = z.strictObject({
  kind: z.literal('file'),
  path: z.string().min(1),
  exists: z.boolean().optional(),
});

/** Zod schema for a `contains` check. */
export const goalContainsCheckSchema = z.strictObject({
  kind: z.literal('contains'),
  path: z.string().min(1),
  text: z.string().optional(),
  regex: z.string().optional(),
});

/** Zod schema for an `absent` check. */
export const goalAbsentCheckSchema = z.strictObject({
  kind: z.literal('absent'),
  pattern: z.string().min(1),
  paths: z.array(z.string()).optional(),
});

/** Zod schema for a `diff` check. */
export const goalDiffCheckSchema = z.strictObject({
  kind: z.literal('diff'),
  paths: z.array(z.string()).min(1),
});

/** Zod schema for a `verifier` check. */
export const goalVerifierCheckSchema = z.strictObject({
  kind: z.literal('verifier'),
  ask: z.string().min(1),
});

/** Zod schema for a `human` check. */
export const goalHumanCheckSchema = z.strictObject({
  kind: z.literal('human'),
  ask: z.string().min(1),
  owner: z.literal(true).optional(),
});

/** Zod schema for any check, discriminated by `kind`. */
export const goalCheckSchema = z.discriminatedUnion('kind', [
  goalCommandCheckSchema,
  goalFileCheckSchema,
  goalContainsCheckSchema,
  goalAbsentCheckSchema,
  goalDiffCheckSchema,
  goalVerifierCheckSchema,
  goalHumanCheckSchema,
]);

/** Zod schema for a host-checkable check (the only kinds an invariant may use). */
export const goalHostCheckSchema = z.discriminatedUnion('kind', [
  goalCommandCheckSchema,
  goalFileCheckSchema,
  goalContainsCheckSchema,
  goalAbsentCheckSchema,
  goalDiffCheckSchema,
]);

const provesSchema = z.array(z.string().regex(GOAL_AC_REF_REGEX)).min(1).optional();

/** Zod schema for a criterion (`C<n>`). */
export const goalCriterionSchema = z.strictObject({
  id: z.string().regex(/^C\d+$/),
  statement: z.string().min(1),
  essential: z.boolean(),
  check: goalCheckSchema,
  proves: provesSchema,
});

/** Zod schema for an invariant (`I<n>`): always essential, always host-checked. */
export const goalInvariantSchema = z.strictObject({
  id: z.string().regex(/^I\d+$/),
  statement: z.string().min(1),
  essential: z.literal(true),
  check: goalHostCheckSchema,
  proves: provesSchema,
});

/** Zod schema for an assumption (`A<n>`). */
export const goalAssumptionSchema = z.strictObject({
  id: z.string().regex(/^A\d+$/),
  text: z.string(),
  rationale: z.string().optional(),
  reversible: z.boolean().optional(),
  status: z.enum(['assumed', 'confirmed', 'vetoed']),
});

/** Zod schema for a plan step (`S<n>`). */
export const goalStepSchema = z.strictObject({
  id: z.string().regex(/^S\d+$/),
  title: z.string().min(1),
  proves: z.array(z.string()),
  depends_on: z.array(z.string()),
});

/** Zod schema for the run budget (parsed form: `wallMs` and integer `tokens`). */
export const goalBudgetSchema = z.strictObject({
  turns: z.number().int().positive().optional(),
  wallMs: z.number().int().positive().optional(),
  tokens: z.number().int().positive().optional(),
  cost_usd: z.number().positive().optional(),
});

/** Zod schema for the autonomy policy, including the T170 `level` ceiling. */
export const goalAutonomySchema = z.strictObject({
  questions: z.enum(['defer', 'allow']),
  on_user_message: z.enum(['steer', 'pause']),
  on_interrupt: z.enum(['pause', 'resume-on-message']),
  level: z.enum(GOAL_AUTONOMY_LEVELS).optional(),
  amend: z.array(z.enum(GOAL_AMEND_CLASSES)),
  on_stall: z.enum(['pause', 'continue']),
  visit_new_projects: z.literal(true).optional(),
  continue_past_budget: z.literal(true).optional(),
  delegate: z.array(z.enum(GOAL_DELEGABLE_ACTS)).min(1).optional(),
  decide: z.array(z.enum(GOAL_ROUTINE_DECISIONS)).min(1).optional(),
  decide_threshold: z.number().min(0.5).lt(1).optional(),
});

/** Zod schema for a CLEO task link. */
export const goalTaskLinkSchema = z.strictObject({
  id: z.string().regex(GOAL_TASK_ID_REGEX),
  acs: z.partialRecord(cleoGateSchema, z.array(z.string().regex(/^AC\d+$/)).min(1)).optional(),
});

/** Zod schema for the optional CLEO block (tasks plus the T171 rollup scope). */
export const goalCleoLinksSchema = z.strictObject({
  saga: z.string().regex(GOAL_TASK_ID_REGEX).optional(),
  epics: z.array(z.string().regex(GOAL_TASK_ID_REGEX)).optional(),
  tasks: z.array(goalTaskLinkSchema),
});

/** Zod schema for one declared workstream (T169). */
export const goalWorkstreamSchema = z.strictObject({
  id: z.string().regex(GOAL_WORKSTREAM_ID_REGEX),
  title: z.string().min(1),
  task: z.string().regex(GOAL_TASK_ID_REGEX),
  worker: z.string().regex(GOAL_WORKER_ADDRESS_REGEX),
  done_when: z.string().min(1),
  gates: z.array(cleoGateSchema).min(1).optional(),
});

/** Zod schema for a parsed goal/v1 contract, every field of CLEO Goal's `Contract`. */
export const goalContractSchema = z.strictObject({
  schema: z.literal(GOAL_CONTRACT_SCHEMA),
  id: z.string().regex(GOAL_SLUG_REGEX),
  title: z.string().min(1),
  priority: z.enum(GOAL_PRIORITIES).optional(),
  supersedes: z.string().regex(GOAL_SUPERSEDES_REGEX).optional(),
  intent: z.strictObject({ verbatim: z.string().min(1) }),
  outcome: z.string().min(1),
  why: z.string().optional(),
  scope: z.strictObject({ in: z.array(z.string()), out: z.array(z.string()) }),
  non_goals: z.array(z.string()).min(1),
  constraints: z.array(z.string()),
  criteria: z.array(goalCriterionSchema).min(1),
  invariants: z.array(goalInvariantSchema),
  workspace: z.string().optional(),
  cleo: goalCleoLinksSchema.optional(),
  workstreams: z.array(goalWorkstreamSchema).min(1).optional(),
  protect: z.array(z.string()),
  assumptions: z.array(goalAssumptionSchema),
  plan: z.array(goalStepSchema),
  budget: goalBudgetSchema,
  stop: z.strictObject({ when: z.string().optional(), escalate_when: z.array(z.string()) }),
  autonomy: goalAutonomySchema,
  verification: z.strictObject({
    mode: z.enum(['host', 'host+verifier', 'strict']),
    max_rejections: z.number().int().min(1).max(10),
    read: z.array(z.string()),
    model: z.string().optional(),
    effort: z.string().optional(),
  }),
  execution: z.strictObject({ agent: z.string().optional() }),
  meta: z.record(z.string(), z.unknown()),
});
