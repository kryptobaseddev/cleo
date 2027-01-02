/**
 * A plan as `cleo plan` shows it (T16617): a view over the plan document, its task, the claims on
 * its steps, its goal run and its log. Nothing here is stored twice.
 *
 * @task T16617
 */

/** Where a plan stands, derived at every read. */
export type PlanState =
  | 'draft'
  | 'waiting-for-owner'
  | 'approved'
  | 'active'
  | 'paused'
  | 'blocked'
  | 'done';

/** The one next step of a plan, with where it comes from. */
export interface PlanNext {
  /** The step, one line. */
  text: string;
  /** `plan-change`: the plan was edited during the run, so the newer text wins. */
  source: 'plan-change' | 'save' | 'criterion' | 'step';
  /** Criterion alias or task id, when the step has one. */
  ref?: string;
  /** For a step of a save: how old the save is, and to check first when that is over a day. */
  age?: string;
}

/** The goal of a plan, always one of its own project. */
export interface PlanGoal {
  slug: string;
  /** Run state as the goal runtime reports it, or `draft`. */
  status: string;
  /** The command that goes on with it. */
  continue: string;
}

/** The plan document changed after its goal started (proof table row R4). */
export interface PlanChange {
  /** Slug of the plan. */
  plan: string;
  /** Version the run started with. */
  from: string;
  /** Version now. */
  to: string;
  /** When the current version was saved, ISO-8601. */
  at: string;
  /** The step to go on with in the current version; null when only other text changed. */
  next: string | null;
  /** The command that opens the current version. */
  read: string;
}

/** Who holds a step. */
export interface PlanHolder {
  /** Agent name, else the session id. */
  agent: string;
  /** Harness of the session, null when no record names one. */
  harness: string | null;
  leaseExpiresAt: string;
  /** False once the lease has lapsed: anyone may take the step. */
  live: boolean;
  /** Last activity of the session, ISO-8601. */
  lastSeen: string | null;
}

/** One step: a criterion or a child task of the plan's task. */
export interface PlanStep {
  /** `AC2` or a task id. */
  ref: string;
  text: string;
  done: boolean;
  holder: PlanHolder | null;
  /** Somebody reported it done and nothing proves it yet. It is never handed out by itself. */
  reported?: { agent: string; at: string };
  /** The command that takes a free step. */
  take?: string;
}

/** What somebody did on a plan. */
export type PlanEvent = 'joined' | 'left' | 'handed over' | 'done' | 'saved';

/** One entry of the plan's log, kept as a note on its task. */
export interface PlanLogEntry {
  at: string;
  agent: string;
  harness: string | null;
  event: PlanEvent;
  step?: string;
  text?: string;
}

/** One plan in a list. */
export interface PlanLine {
  /** What opens it: the slug, else the document id. */
  ref: string;
  title: string;
  /** Task that owns it, null when no task does. */
  taskId: string | null;
  state: PlanState;
  progress: { proven: number; total: number };
  /** People on it now, as `agent (harness)`. */
  people: string[];
  next: PlanNext | null;
  /** What it waits for, and the command that shows it. */
  waitsFor: { what: string; read?: string } | null;
  goal: PlanGoal | null;
  /** Says which goal of another project the plan names. No work of this one, so without a command. */
  goalElsewhere?: string;
  change: PlanChange | null;
  /** The command that opens it. */
  open: string;
}

/** One plan in full. */
export interface PlanView extends PlanLine {
  /** Version uid of the document; pass it to `cleo plan save --base`. */
  version: string | null;
  updatedAt: string;
  steps: PlanStep[];
  /** Newest last. */
  log: PlanLogEntry[];
  /** The command that prints the document. */
  read: string;
}

/** Answer of `tasks.plans`: every open plan, or those a query names. */
export interface PlansResult {
  /** Plans that match, before the limit. */
  total: number;
  plans: PlanLine[];
  /** Set when the query names exactly one plan. */
  plan?: PlanView;
}

/** Parameters of `tasks.plans`. */
export interface PlansParams {
  /** Task id, slug or plain words; every open plan without it. */
  query?: string;
}
