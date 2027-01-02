/**
 * goal/v1 — the contract a goal runtime executes against, and what CLEO reads
 * back from a run.
 *
 * CLEO owns the goal protocol; CLEO Goal (`@cleocode/goal`, bin `cleo-goal`, alias `ocg`) is the goal runtime (owner
 * decision 2026-10-16, epic T13791). The two stay separate packages and talk
 * only through the `cleo` CLI and LAFS envelopes:
 *
 * 1. `cleo goal draft` writes a {@link GoalContract} (`goal.yaml`) from a
 *    task's acceptance criteria.
 * 2. The runtime locks the contract by the sha256 of its bytes, runs it, and
 *    writes a {@link GoalOutcome}.
 * 3. `cleo goal close` reads the outcome and records evidence for each passing
 *    criterion on the gate it demonstrates, via {@link GoalCriterion.proves}.
 *
 * The shapes mirror CLEO Goal's `src/contract/types.ts` field for field, in CLEO Goal's
 * snake_case YAML spelling, so one file means the same thing on both sides,
 * including `workstreams` (T169) and `autonomy.level` (T170), ported under
 * ADR-097 A1 §3 (T15397). The zod schema and published JSON Schema live in
 * `goal-contract-schema.ts`; parse, render, lock and the ADR guard live in
 * `@cleocode/core/goal` (`core/goal/contract`).
 *
 * Relation to `GoalRecord` (`goal.ts`): a GoalRecord is CLEO's own
 * per-agent, turn-budgeted loop state, whose criteria are free text. A goal/v1
 * contract is the portable, hash-locked agreement a runtime executes; its
 * criteria carry checks. They share no fields.
 *
 * Types and const data only (gate 10): parsing and validation live in core.
 *
 * @packageDocumentation
 * @module @cleocode/contracts/goal-contract
 *
 * @epic T13791
 * @task T13792
 * @task T15397
 */

import type { GoalRuntimeStatus } from './goal-runtime.js';
import type { PlanChange } from './plan.js';

/** The schema tag every goal/v1 contract carries. */
export const GOAL_CONTRACT_SCHEMA = 'goal/v1' as const;

/** Expected result of a {@link GoalCommandCheck}. Absent fields are not checked; no field at all means `exit: 0`. */
export interface GoalCheckExpect {
  /** Required exit code. */
  exit?: number;
  /** Text stdout must contain. */
  stdout_contains?: string;
  /** Regular expression stdout must match. */
  stdout_regex?: string;
}

/** The host runs a shell command and checks its result. */
export interface GoalCommandCheck {
  /** Discriminant. */
  kind: 'command';
  /** Shell command, run from the goal workspace. */
  run: string;
  /** Expected result. */
  expect?: GoalCheckExpect;
  /** Timeout in seconds (runtime default 300). */
  timeout?: number;
  /** Repeat count, 1 to 10; every run must pass. */
  runs?: number;
  /** The command reaches a live service. */
  live?: boolean;
}

/** The host checks that a path exists (or, with `exists: false`, that it does not). */
export interface GoalFileCheck {
  /** Discriminant. */
  kind: 'file';
  /** Workspace-relative path. */
  path: string;
  /** Expected existence (default true). */
  exists?: boolean;
}

/** The host checks that a file contains text or matches a regex. */
export interface GoalContainsCheck {
  /** Discriminant. */
  kind: 'contains';
  /** Workspace-relative path. */
  path: string;
  /** Literal text to find. */
  text?: string;
  /** Regular expression to match. */
  regex?: string;
}

/** The host checks that a pattern occurs nowhere (optionally within `paths`). */
export interface GoalAbsentCheck {
  /** Discriminant. */
  kind: 'absent';
  /** Pattern that must not occur. */
  pattern: string;
  /** Paths to search; absent means the workspace. */
  paths?: string[];
}

/** The host checks that the given paths are unchanged since the run's base commit (a protected oracle). */
export interface GoalDiffCheck {
  /** Discriminant. */
  kind: 'diff';
  /** Paths (or globs) that must not change. */
  paths: string[];
}

/** An independent verifier agent answers the question, citing quotes the host re-reads. */
export interface GoalVerifierCheck {
  /** Discriminant. */
  kind: 'verifier';
  /** Question the verifier must answer. */
  ask: string;
}

/** The owner signs the criterion off. */
export interface GoalHumanCheck {
  /** Discriminant. */
  kind: 'human';
  /** Question the owner answers. */
  ask: string;
  /** Only the owner may answer. Absent: a decider CLEO accepted may answer too. */
  owner?: true;
}

/** How a criterion is proven. */
export type GoalCheck =
  | GoalCommandCheck
  | GoalFileCheck
  | GoalContainsCheck
  | GoalAbsentCheck
  | GoalDiffCheck
  | GoalVerifierCheck
  | GoalHumanCheck;

/** Discriminant of {@link GoalCheck}. */
export type GoalCheckKind = GoalCheck['kind'];

/** Check kinds the host itself runs; invariants may use only these. */
export const GOAL_HOST_CHECK_KINDS = ['command', 'file', 'contains', 'absent', 'diff'] as const;

/** Every check kind, host kinds first (CLEO Goal `CHECK_KINDS`). */
export const GOAL_CHECK_KINDS = [...GOAL_HOST_CHECK_KINDS, 'verifier', 'human'] as const;

/**
 * A CLEO acceptance-criterion reference: exactly the three target forms of a
 * `satisfies:` evidence atom (`evidence-atom-schema.ts`, ADR-079-r2 §2.1).
 *
 * - positional `T1234#AC2` — drifts when the task's ACs are renumbered;
 * - canonical `T1234#<lowercase uuid>` — the criterion's stable id, preferred
 *   in a hash-locked contract;
 * - pinned `T1234#AC2@20260524223045` — an alias pinned to a 14-digit
 *   `YYYYMMDDhhmmss` version.
 *
 * The template types only shape the value (`${bigint}` still admits `-2`, and
 * the uuid part is any dashed string). Core validates every reference with the
 * real regexes: `SATISFIES_TASK_ID_REGEX` (`^T[0-9]{1,7}$`), `AC_ALIAS_REGEX`
 * (`^AC[0-9]{1,4}$`), `AC_UUID_REGEX` and `SATISFIES_VERSION_PIN_REGEX`
 * (`^[0-9]{14}$`).
 */
export type GoalAcRef =
  | `T${bigint}#AC${bigint}`
  | `T${bigint}#${string}-${string}-${string}-${string}-${string}`
  | `T${bigint}#AC${bigint}@${bigint}`;

/**
 * One criterion (`C<n>`) or invariant (`I<n>`) of a goal.
 *
 * Invariants are always essential and always host-checked.
 */
export interface GoalCriterion {
  /** `C1`, `C2`, … for criteria; `I1`, `I2`, … for invariants. */
  id: string;
  /** End state that is true when the criterion holds. */
  statement: string;
  /** The goal is not done until every essential criterion passes. */
  essential: boolean;
  /** How the criterion is proven. */
  check: GoalCheck;
  /**
   * CLEO acceptance criteria this criterion's evidence demonstrates. When the
   * criterion passes, `cleo goal close` links its evidence to each one with
   * `satisfies:`. Absent means the criterion proves no CLEO AC.
   */
  proves?: GoalAcRef[];
}

/** A decision the agent made without the owner, open to veto. */
export interface GoalAssumption {
  /** `A1`, `A2`, … */
  id: string;
  /** What was assumed. */
  text: string;
  /** Why. */
  rationale?: string;
  /** Whether it can be undone cheaply. */
  reversible?: boolean;
  /** Owner disposition. */
  status: 'assumed' | 'confirmed' | 'vetoed';
}

/** One plan step. */
export interface GoalStep {
  /** `S1`, `S2`, … */
  id: string;
  /** What the step does. */
  title: string;
  /** Criterion ids the step proves. */
  proves: string[];
  /** Step ids that must finish first. */
  depends_on: string[];
}

/** Optional goal priority; absent sorts last. */
export type GoalPriority = 'low' | 'medium' | 'high';

/** The priorities a contract may declare (T061). */
export const GOAL_PRIORITIES = ['low', 'medium', 'high'] as const satisfies readonly GoalPriority[];

/**
 * Run budget. In YAML, `wall` is a duration (`"90m"`) and `tokens` a count
 * (`400k`); the parsed form holds milliseconds and integers.
 */
export interface GoalBudget {
  /** Agent turns. */
  turns?: number;
  /** Active wall-clock time, milliseconds (YAML `wall`). */
  wallMs?: number;
  /** Input + output + reasoning tokens. */
  tokens?: number;
  /** Spend ceiling in US dollars. */
  cost_usd?: number;
}

/** Contract changes the owner lets the agent apply to its own contract. */
export type GoalAmendClass = 'timeout' | 'budget' | 'plan' | 'recover';

/** Every amendment class, in policy order. */
export const GOAL_AMEND_CLASSES = [
  'timeout',
  'budget',
  'plan',
  'recover',
] as const satisfies readonly GoalAmendClass[];

/**
 * The owner-set autonomy ceiling (T170). A level is a CEILING, never a grant:
 * an explicit flag in the same block may narrow it, never widen it. Absent
 * means the legacy per-flag behaviour exactly. No level touches the safety
 * stops (a human criterion, an outward or destructive act, a real blocker, a
 * contract or oracle change).
 */
export type GoalAutonomyLevel = 'conservative' | 'standard' | 'full';

/** Every autonomy level, least autonomous first. */
export const GOAL_AUTONOMY_LEVELS = [
  'conservative',
  'standard',
  'full',
] as const satisfies readonly GoalAutonomyLevel[];

/** What one autonomy level chooses by default; explicit flags may only narrow it. */
export interface GoalAutonomyLevelPolicy {
  /** What the stall detector does under this level. */
  on_stall: 'pause' | 'continue';
  /** Amendment classes this level lets the agent apply. */
  amend: readonly GoalAmendClass[];
}

/**
 * The policy of each autonomy level (CLEO Goal `AUTONOMY_LEVEL_POLICY`):
 * `conservative` is today's defaults, `standard` drops the routine stall pause
 * and allows the reversible routine changes, `full` adds budget and plan
 * additions inside the contract's own bounds.
 */
export const GOAL_AUTONOMY_LEVEL_POLICY: Readonly<
  Record<GoalAutonomyLevel, GoalAutonomyLevelPolicy>
> = {
  conservative: { on_stall: 'pause', amend: [] },
  standard: { on_stall: 'continue', amend: ['timeout', 'recover'] },
  full: { on_stall: 'continue', amend: ['timeout', 'budget', 'plan', 'recover'] },
};

/** Owner acts a lead may perform through `goal_manage`, in diagnostic order. */
export const GOAL_DELEGABLE_ACTS = ['rebase', 'bless'] as const;

/**
 * An owner act delegable to a lead outside the worker's subtree. The worker
 * and its descendants can never act as delegates. Protected changes still
 * require a merged PR with review from outside the goal's lineage.
 */
export type GoalDelegableAct = (typeof GOAL_DELEGABLE_ACTS)[number];

/** Decision classes a run may decide itself instead of stopping for the owner (`autonomy.decide`). */
export const GOAL_ROUTINE_DECISIONS = [
  'flag',
  'block',
  'dispute',
  'stuck',
  'amend',
  'supersede',
  'resume',
  'complete',
  'retire',
] as const;

/** One of {@link GOAL_ROUTINE_DECISIONS}. */
export type GoalDecisionClass = (typeof GOAL_ROUTINE_DECISIONS)[number];

/** Classes only the owner decides, with what each changes. Naming one in `autonomy.decide` is an error. */
export const GOAL_CORE_DIRECTION: Readonly<Record<string, string>> = {
  outcome: 'the outcome',
  scope: 'the scope',
  'non-goals': 'the non-goals',
  protect: 'the protected paths',
  invariants: 'the invariants',
  'budget-ceiling': 'the budget ceiling',
  'autonomy-level': 'the autonomy level',
  outward: 'an outward or destructive act',
  'supply-block': 'a supply blocker (a credential, access or an external decision)',
  'human-criterion': 'a kind:human criterion the owner wrote into the contract',
};

/** Owner-set autonomy policy. */
export interface GoalAutonomy {
  /** Whether the agent may ask the owner questions mid-run (`defer` queues them). */
  questions: 'defer' | 'allow';
  /** What an owner message does to a running goal. */
  on_user_message: 'steer' | 'pause';
  /** What an interrupt does. */
  on_interrupt: 'pause' | 'resume-on-message';
  /** The owner-set autonomy ceiling (T170). Absent means legacy flag behaviour. */
  level?: GoalAutonomyLevel;
  /** Amendment classes the agent may apply itself (default none). */
  amend: GoalAmendClass[];
  /** What the stall detector does. */
  on_stall: 'pause' | 'continue';
  /** A first visit to a project this loop never worked in does not stop it (default false). */
  visit_new_projects?: boolean;
  /** An exhausted budget does not stop the loop (default false). */
  continue_past_budget?: boolean;
  /** Owner act classes a non-worker lead may run (default none). */
  delegate?: GoalDelegableAct[];
  /** Routine decision classes the run may decide itself (default none). */
  decide?: GoalDecisionClass[];
  /** Least confidence such a decision needs, from 0.5 to below 1. Absent: the runtime's default. */
  decide_threshold?: number;
}

/** How completion is decided. */
export type GoalVerificationMode = 'host' | 'host+verifier' | 'strict';

/** The CLEO evidence gates a goal can declare evidence for. */
export type GoalCleoGate = 'implemented' | 'testsPassed' | 'qaPassed';

/** Every CLEO gate a goal can declare evidence for (CLEO Goal `CLEO_GATES`). */
export const GOAL_CLEO_GATES = [
  'implemented',
  'testsPassed',
  'qaPassed',
] as const satisfies readonly GoalCleoGate[];

/**
 * A CLEO task the goal serves (CLEO Goal `CleoTaskLink`).
 *
 * The bare id links the task for reporting. `acs` is CLEO Goal's older per-gate
 * claim of which AC aliases a gate's evidence proves; per-criterion
 * {@link GoalCriterion.proves} is the precise form and what `cleo goal draft`
 * writes. An AC neither form claims stays open.
 */
export interface GoalTaskLink {
  /** Task id (`T123`). */
  id: string;
  /** Per-gate AC aliases (`AC1`, …) the gate's evidence proves. */
  acs?: Partial<Record<GoalCleoGate, string[]>>;
}

/**
 * The optional CLEO block (CLEO Goal `CleoLinks`). `saga` and `epics` name
 * the read-only rollup scope (T171); evidence still goes through `cleo verify`.
 */
export interface GoalCleoLinks {
  /** Saga the goal's work lands in (`T123`). */
  saga?: string;
  /** Epics the goal's work lands in. */
  epics?: string[];
  /** Tasks the goal serves. */
  tasks: GoalTaskLink[];
}

/**
 * One declared workstream (T169): a CLEO task under this goal, a named worker
 * to do it, and what that worker must return to be believed.
 */
export interface GoalWorkstream {
  /** Stable lowercase kebab-case handle, unique inside the goal. */
  id: string;
  /** What the workstream does. */
  title: string;
  /** The CLEO task it drives; also declared in `cleo.tasks`. */
  task: string;
  /** Explicit worker address (`agent@host`); wildcards are rejected. */
  worker: string;
  /** What the worker must return, in words the owner can check. */
  done_when: string;
  /** Gates this workstream owns; defaults to the task link's declared gates. */
  gates?: GoalCleoGate[];
}

/** One validation finding from parsing a goal/v1 contract. */
export interface GoalContractIssue {
  /** An error refuses the contract; a warning is advisory. */
  level: 'error' | 'warning';
  /** Dotted path of the field (`criteria[0].check.kind`); empty for the whole file. */
  path: string;
  /** What is wrong, in words the author can act on. */
  message: string;
}

/** A goal/v1 contract: written by the owner (or `cleo goal draft`), locked by hash when a run starts. */
export interface GoalContract {
  /** Always {@link GOAL_CONTRACT_SCHEMA}. */
  schema: typeof GOAL_CONTRACT_SCHEMA;
  /** Kebab-case slug; equals the goal's directory name. */
  id: string;
  /** Short title (under 80 characters). */
  title: string;
  /** Optional priority. */
  priority?: GoalPriority;
  /** `"<slug>@<lock-prefix>"` of the goal this one replaces. */
  supersedes?: string;
  /** The owner's own words, kept verbatim as the authoritative source. */
  intent: { verbatim: string };
  /** The one end state that is true when the goal is done. */
  outcome: string;
  /** Why the goal matters. */
  why?: string;
  /** What is in and out of scope. */
  scope: { in: string[]; out: string[] };
  /** At least one non-goal. */
  non_goals: string[];
  /** Constraints the run must respect. */
  constraints: string[];
  /** At least one criterion, at least one essential. */
  criteria: GoalCriterion[];
  /** Host-checked conditions that must hold throughout. */
  invariants: GoalCriterion[];
  /** Root-relative execution workspace (default: project root). */
  workspace?: string;
  /** The CLEO tasks this goal serves and its rollup scope. Absent means no CLEO behaviour. */
  cleo?: GoalCleoLinks;
  /** Declared workstreams (T169). Absent means a single-threaded goal. */
  workstreams?: GoalWorkstream[];
  /** Paths the agent must not modify. */
  protect: string[];
  /** Decisions made without the owner. */
  assumptions: GoalAssumption[];
  /** Ordered plan. */
  plan: GoalStep[];
  /** Run budget. */
  budget: GoalBudget;
  /** Stop conditions. */
  stop: { when?: string; escalate_when: string[] };
  /** Autonomy policy. */
  autonomy: GoalAutonomy;
  /** Verification policy. */
  verification: {
    /** How completion is decided (default `host+verifier`). */
    mode: GoalVerificationMode;
    /** Verifier rejections before the run escalates, 1 to 10 (default 3). */
    max_rejections: number;
    /** Folders the verifier may read. */
    read: string[];
    /** Verifier model, `providerID/modelID[#variant]`. */
    model?: string;
    /** Verifier effort. */
    effort?: string;
  };
  /** Execution settings. */
  execution: { agent?: string };
  /** Free-form metadata: any YAML value, opaque to CLEO. */
  meta: Record<string, unknown>;
}

/** Who produced a criterion's verdict. */
export type GoalVerdictSource = 'host' | 'verifier' | 'verifier-fallback' | 'human';

/** A quote the verifier cited, which the host re-read from the file. */
export interface GoalVerifierQuote {
  /** Workspace-relative path. */
  path: string;
  /** Exact text quoted. */
  quote: string;
}

/** Evidence of a passing or failing `command` check. */
export interface GoalCommandEvidence {
  /** Discriminant. */
  kind: 'command';
  /** The command as run. */
  command: string;
  /** Exit code of the last run. */
  exitCode: number;
  /**
   * Path of a vitest-shaped JSON report the command wrote, when it ran tests.
   * `cleo goal close` records it as a `test-run:` atom.
   */
  reportPath?: string;
  /**
   * sha256 (hex) of the report bytes the run produced. `cleo goal close`
   * refuses a `test-run:` whose file does not hash to it, or that has none.
   */
  reportSha256?: string;
  /** Test files the report covers. */
  testFiles?: string[];
}

/**
 * Evidence of a `file`, `contains`, `absent` or `diff` check.
 *
 * A passing `diff` proves the paths did NOT change (a protected oracle held),
 * so it must never become `implemented` / `files:` evidence.
 */
export interface GoalPathEvidence {
  /** Discriminant: the check kind that ran. */
  kind: 'file' | 'contains' | 'absent' | 'diff';
  /** Repo-relative paths the check examined. */
  paths: string[];
}

/** Evidence of a verifier check. */
export interface GoalVerifierEvidence {
  /** Discriminant. */
  kind: 'verifier';
  /** The verifier's verdict. */
  verdict: 'proven' | 'not_proven' | 'contradicted';
  /** Quotes the verifier cited. */
  quotes: GoalVerifierQuote[];
  /** The verifier's reason. */
  reason?: string;
}

/**
 * Evidence of a human sign-off, as the runtime reports it. It is not CLEO
 * evidence on its own: it counts only when CLEO's own owner or HITL record
 * backs it.
 */
export interface GoalHumanEvidence {
  /** Discriminant. */
  kind: 'human';
  /** Who signed off. */
  by?: string;
  /** The owner's note. */
  note?: string;
}

/** What a criterion's check produced. */
export type GoalCheckEvidence =
  | GoalCommandEvidence
  | GoalPathEvidence
  | GoalVerifierEvidence
  | GoalHumanEvidence;

/** The verdict on one criterion or invariant. */
export interface GoalCriterionOutcome {
  /** Criterion or invariant id (`C1`, `I1`). */
  id: string;
  /** Whether it passed. */
  pass: boolean;
  /** Who decided. */
  by: GoalVerdictSource;
  /** Human-readable detail. */
  detail?: string;
  /** What the check produced. */
  evidence: GoalCheckEvidence;
}

/**
 * What a goal run produced, written by the runtime and read by
 * `cleo goal close`.
 *
 * `lock` ties the outcome to the exact contract bytes; `headCommit` is the
 * tree the checks ran on.
 */
export interface GoalOutcome {
  /** Always `goal-outcome/v1`. */
  schema: 'goal-outcome/v1';
  /** Goal slug ({@link GoalContract.id}). */
  goal: string;
  /** Runtime run id. */
  runId?: string;
  /** sha256 (hex) of the `goal.yaml` bytes the run locked. */
  lock: string;
  /** Commit the run started from (the diff base), or null when none. */
  baseCommit: string | null;
  /** Commit the checks ran on. */
  headCommit: string;
  /** Per-criterion and per-invariant verdicts. */
  results: GoalCriterionOutcome[];
}

/**
 * The plan document a goal was made from: `meta.plan` of its contract, one or a list (T16618).
 * The only stored link between the two; from the plan it is read the other way round.
 */
export interface GoalPlanLink {
  /** Slug of the plan, or its document id when it has none. */
  ref: string;
  /** SHA-256 of the plan text the goal was made from. */
  version: string;
  /** Task that owns the plan. */
  task: string;
  /** Title at that time. */
  title: string;
}

/** A plan as a goal or a task names it (T16618). */
export interface GoalPlanView {
  /** Slug of the plan, or its document id when it has none. */
  ref: string;
  /** Its title. */
  title: string;
  /** Tasks that own it. A task its text only mentions is not one of them. */
  tasks: string[];
  /** Its state (`draft`, `proposed`, `accepted`, …); `null` when the document is gone. */
  state: string | null;
  /** Prints it. */
  read: string;
  /** Makes a goal from it; set when it has none. */
  start?: string;
}

/** What `cleo plan start` did (T16618). */
export interface PlanStartResult {
  /** The goal's slug. */
  goal: string;
  /** `false` when the plan already had this goal; then nothing was written. */
  created: boolean;
  /** The goal's state; `draft` until somebody starts it. */
  status: string;
  /** The plan. */
  plan: GoalPlanView;
  /** Set when the plan was edited since the goal was made from it. */
  planChange?: PlanChange;
  /** Task whose criteria the goal proves. */
  task: string;
  /** Number of criteria. */
  criteria: number;
  /** The command that goes on. */
  next: string;
  /** What the CLEO store does not hold of the goal, when anything. */
  gap?: string;
}

/** One criterion of a goal in a trace, without its text. */
export interface TracedGoalCriterion {
  /** `C1`, `I1`, … */
  id: string;
  /** The runtime's state for it. */
  status: string;
  /** Task criteria it proves (`T12#AC1`). One that no longer exists keeps its stored id. */
  proves: string[];
  /** Where it stood before a split or combine, the first place first (`goal#C2`). */
  cameFrom?: string[];
}

/** One goal in a trace. */
export interface TracedGoal {
  /** Its slug. */
  goal: string;
  /** Its run; `null` for a draft. */
  runId: string | null;
  /** Its title. */
  title: string;
  /** Its state. */
  status: string;
  /** Tasks it serves. */
  tasks: string[];
  /** Plans it belongs to. */
  plans: string[];
  /** Goals its criteria came from. */
  from: string[];
  /** Goals its criteria went to. */
  became: string[];
  /** The criteria that stand in it now. */
  criteria: TracedGoalCriterion[];
  /** Criteria left out of `criteria`; ask for one as `<goal>#C<n>`. */
  more?: number;
  /** Set when only the copy in the CLEO store is left. */
  stored?: true;
}

/** One task in a trace. */
export interface TracedTask {
  /** Its id in this project. */
  id: string;
  /** Its title; `null` when this project has no such task. */
  title: string | null;
  /** Its status. */
  status: string | null;
  /** Its parent. */
  parent: string | null;
  /** Its criteria, each with the goal criteria that prove it. */
  criteria: { id: string; text: string; provedBy: { at: string; status: string }[] }[];
  /** Criteria left out of `criteria`; ask for one as `<task>#AC<n>`. */
  more?: number;
}

/** What belongs to one task, criterion, goal or plan of a project, both ways (T16618). */
export interface TraceResult {
  /** The project all ids below belong to. */
  project: string;
  /** What was asked for. */
  asked: { kind: 'task' | 'criterion' | 'goal' | 'goal-criterion' | 'plan'; id: string };
  /** The tasks. */
  tasks: TracedTask[];
  /** The goals, with the ones before and after a split or combine. */
  goals: TracedGoal[];
  /** The plans, each with its goals. */
  plans: (GoalPlanView & { goals: string[] })[];
  /** Goals of the project that could not be read, so a link of theirs may be missing. */
  unread?: string[];
}

/** A drafted goal and the CLEO tasks it serves, from its `goal.yaml` (T13821). */
export interface GoalDraftEntry {
  /** Goal slug, the directory name in the resolved goal store. */
  slug: string;
  /** Contract title, when the contract parses. */
  title: string | null;
  /** CLEO tasks the goal serves: `cleo.tasks` plus every task a criterion proves. */
  tasks: string[];
  /** Plans it was made from. */
  plans?: GoalPlanLink[];
  /** Why the contract could not be read, when it could not. */
  problem?: string;
}

/**
 * CLEO's Stop hook in the harness a goal runs in (T16503).
 *
 * - `not-configured`: the hook file holds no CLEO Stop hook.
 * - `untrusted`: it does, but Codex has no trust record for it and skips it.
 * - `installed`: it is there; no Stop of this goal has arrived yet.
 * - `delivered`: a Stop of this goal has arrived.
 * - `unknown`: CLEO does not know the file, or cannot read it.
 */
export type GoalHookState = 'not-configured' | 'untrusted' | 'installed' | 'delivered' | 'unknown';

/**
 * Whether the program that continues a goal is in place in one harness (T16655): CLEO's Stop
 * hook, which runs at the end of each turn. Read from its hook file; no Stop proves it yet.
 */
export interface GoalHarnessHook {
  /** `no`: without the hook a goal stops at the end of the turn. `unknown`: only a Stop proves more. */
  driven: 'no' | 'unknown';
  /** The harness, as `cleo goal install --harness` names it; `null` when CLEO cannot tell. */
  harness: string | null;
  /** What its hook file says. */
  hook: Exclude<GoalHookState, 'delivered'>;
  /** What that means for a goal, in plain words. */
  line: string;
  /** What a person has to do. Absent when nothing is missing. */
  fix?: string;
  /** The hook file; `null` for a harness whose file CLEO does not know. */
  file: string | null;
}

/** Whether a harness is driving an unfinished goal now (T16503). */
export interface GoalDriver {
  /**
   * `yes`: a turn ended in the last 30 minutes. `held`: the run waits, is paused,
   * blocked, in review or at a limit. `no`: its Stop hook is missing or not trusted.
   */
  driven: 'yes' | 'held' | 'no' | 'unknown';
  /** End of the last recorded turn, epoch milliseconds; `null` when none is recorded. */
  lastTurnAt: number | null;
  /** Since when no turn has ended: the last turn or a later binding; `null` when neither is known. */
  quietSince: number | null;
  /** The Stop hook that continues the goal. */
  hook: GoalHookState;
  /** The answer in plain words. Can name a local file: not for a remote reader. */
  line: string;
  /** The next step. Can name a harness session: not for a remote reader. */
  fix?: string;
}

/**
 * `cleo goal status` (T13821): the drafted goals and the live run, which CLEO
 * reads only through `cleo-goal status --json`, never the runtime's files.
 */
export interface GoalStatusReport {
  /** Whether the CLEO Goal bin (`cleo-goal`, alias `ocg`) is installed. */
  runtime: 'installed' | 'not-installed';
  /** The commands that install it, when it is not installed. */
  install?: string[];
  /** The live run, from `cleo-goal status --json`; null when not installed. */
  live: GoalRuntimeStatus | null;
  /** A bounded comparison with the live board. No proof is changed. */
  criterionChanges?: string;
  /** Why the harness cannot continue this goal, or why that is unproven, and how to proceed. */
  continuationWarning?: string;
  /** Whether a host drives the run now; absent when no unfinished run is reported. */
  driver?: GoalDriver;
  /**
   * Set when the plan of the live goal was edited after the run started (T16617), or that of a
   * draft of the task since it was made (T16618).
   */
  planChange?: PlanChange;
  /** The drafted goals (filtered to one task with `--task`). */
  goals: GoalDraftEntry[];
  /** With `--task`: the plans of the task, and how to make a goal from one that has none. */
  plans?: GoalPlanView[];
  /** Why the plans could not be read, when they could not. */
  plansUnread?: string;
  /**
   * Other checkouts of the project that keep goals. This report is about one checkout, so an
   * empty one with this field is not "no goal" (T16656).
   */
  elsewhere?: { folders: string[]; read: string };
  /** Set when the task asked for is unknown here: the id can belong to another project (T16683). */
  unknownTask?: {
    note: string;
    /** Projects of this computer with a goal for that id. */
    projects: { project: string; goals: string[]; read: string }[];
  };
  /** Open goals whose folder is gone: the stored copy has them (T16651). */
  filesMissing?: { goal: string; folder: string; continue?: string }[];
}

/**
 * The goal runtime (CLEO Goal) as `cleo go` finds it, and the exact next step
 * in the current harness (T13821).
 */
export interface GoalRuntimeHandoff {
  /** Whether the CLEO Goal bin (`cleo-goal`, then `ocg`) resolves. */
  installed: boolean;
  /** The resolved bin, when installed. */
  bin?: string;
  /** The commands that install it, when it is not installed. */
  install?: string[];
  /** The one next step, in plain words. */
  next: string;
}
