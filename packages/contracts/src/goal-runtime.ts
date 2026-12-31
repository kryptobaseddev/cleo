/**
 * Wire shapes of the CLEO Goal runtime bin (`@cleocode/goal`, bin `cleo-goal`,
 * alias `ocg`) that CLEO parses. CLEO talks to the runtime only through these
 * JSON outputs (T13791); an unknown `schemaVersion` is refused, never guessed.
 *
 * @task T13819
 * @task T13820
 * @task T13821
 * @epic T13791
 */

/**
 * Environment variable naming the target harness on start and the dispatching
 * harness on Stop. The runtime decides which capabilities it provides.
 */
export const GOAL_TICK_PROVIDER_ENV = 'CLEO_HOOK_PROVIDER';

/** The only `schemaVersion` this CLEO understands for every shape below. */
export const GOAL_RUNTIME_SCHEMA_VERSION = 1;

/** Receipt from `cleo-goal start <slug> --session <id> --json` (unversioned). */
export interface GoalRuntimeStart {
  readonly ok: true;
  readonly runId: string;
  readonly slug: string;
  readonly harness: string;
  readonly lock: string;
  /** The provenance flags as the runtime recorded them; absent when it does not know them. */
  readonly provenance?: {
    readonly actor?: string;
    readonly onBehalfOf?: string;
    readonly delegation?: string;
    readonly source?: string;
  };
}

/** Who may start a goal (global decision D001): the owner, an orchestrator or a lead. */
export type GoalStartRole = 'owner' | 'orchestrator' | 'lead';

/**
 * The CLEO record that lets a session start a goal.
 *
 * - `owner-session`: the owner marked the session (`cleo session start --owner`)
 * - `lead-record`: `cleo orchestrate lead` recorded the session for an epic
 * - `epic-spawn`: an orchestrator or lead spawned the session for an epic or saga
 * - `spawned-sessions`: a root session that spawned other sessions
 * - `agent-role`: a root session that declares its role in `CLEO_AGENT_ROLE`
 * - `project-lead`: the session is AgentMBX's live project lead, or holds the project office
 */
export type GoalStartDelegationKind =
  | 'owner-session'
  | 'lead-record'
  | 'epic-spawn'
  | 'spawned-sessions'
  | 'agent-role'
  | 'project-lead';

/** Who started a goal, for whom, and under which delegation. */
export interface GoalStartProvenance {
  /** Calling harness when the actor delegates the run to a different session. */
  readonly originHarness?: string;
  readonly actor: { readonly sessionId: string; readonly role: GoalStartRole };
  /** The owner, or the session that delegated to the actor. */
  readonly onBehalfOf: { readonly sessionId: string | null; readonly role: GoalStartRole };
  /** `epicId` names the epic or saga a lead was given; `null` for the other kinds. */
  readonly delegation: { readonly kind: GoalStartDelegationKind; readonly epicId: string | null };
  readonly source: 'command';
  readonly command: string;
  readonly authority: 'guardrail';
}

/** How `cleo goal start` connected the harness's end-of-turn (Stop) hook to the goal (T15908). */
export interface GoalStartWiring {
  /** The harness as `cleo goal install --harness` names it; `null` when CLEO has no Stop hook for it. */
  readonly harness: string | null;
  /** What the start changed; `not-wired` when CLEO could not connect a hook. */
  readonly status: 'installed' | 'updated' | 'unchanged' | 'not-wired';
  /** The hook config file; `null` when not wired. */
  readonly target: string | null;
  /** What a person must still do, or check, for the goal to continue. */
  readonly nextStep?: string;
}

/** A start in `.cleo/audit/goal-start.jsonl`. */
export interface GoalStartRecord extends GoalStartProvenance {
  readonly timestamp: string;
  /** `unconfirmed` when the runtime gave no matching receipt, so the goal may have started. */
  readonly type: 'started' | 'unconfirmed';
  readonly slug: string;
  readonly lock: string;
  readonly runId: string | null;
  readonly harness: string | null;
  /** The harness session the goal is bound to (`--session`), not the CLEO session. */
  readonly harnessSessionId: string;
  /** Hook file wired for that session; absent when CLEO cannot tell which file it reads. */
  readonly hookFile?: string;
  /** Set when the installed runtime did not record who started the goal. */
  readonly note?: 'provenance not forwarded';
}

/** A goal another session took over, in `.cleo/audit/goal-start.jsonl` (T16655). */
export type GoalTakeoverRecord = Pick<
  GoalStartRecord,
  'timestamp' | 'slug' | 'runId' | 'harness' | 'harnessSessionId' | 'hookFile'
> & { readonly type: 'taken-over' };

/** A refused start in `.cleo/audit/goal-start.jsonl`. */
export interface GoalStartRefusalRecord {
  readonly timestamp: string;
  readonly type: 'refused';
  readonly slug: string;
  /** `role` is `null` when nothing recorded gives the session one. */
  readonly actor: {
    readonly sessionId: string | null;
    readonly role: GoalStartRole | 'worker' | null;
  };
  /** The harness session the goal would have been bound to; `null` when none is known. */
  readonly harnessSessionId: string | null;
  /** Refusal code: CLEO's own (`E_GOAL_NOT_DELEGATED`, `E_GOAL_SESSION_REQUIRED`, `E_LOCK`) or the runtime's. */
  readonly code: string;
  readonly reason: string;
}

/** Recorded run states from the project goal runtime, including its budget holds. */
export const GOAL_RUN_STATES = [
  'running',
  'waiting',
  'verifying',
  'paused',
  'blocked',
  'needs_review',
  'budget_limited',
  'backstop_limited',
  'complete',
  'failed',
  'aborted',
  'superseded',
] as const;

/** Run state reported by `cleo-goal status --json`; `none` when there is no run. */
export type GoalRuntimeRunStatus = (typeof GOAL_RUN_STATES)[number] | 'none';

/** Maximum UTF-8 JSON size of the project goal in a startup read, its line apart. */
export const RESUME_GOAL_BYTES = 384;

/** Maximum UTF-8 size of that line. Ids and commands in it are never cut. */
export const RESUME_GOAL_LINE_BYTES = 768;

/** One criterion of the live goal. */
export interface GoalRuntimeCriterion {
  readonly id: string;
  readonly statement: string;
  readonly status: string;
  readonly essential: boolean;
  readonly invariant: boolean;
  /** Who judged it (`host`, `verifier`, …); `null` while unjudged (T13870). */
  readonly by: string | null;
  /** The judge's note; `null` when there is none (T13870). */
  readonly detail: string | null;
}

/** One budget dimension (turns, tokens, time, …). */
export interface GoalRuntimeBudgetPart {
  readonly name: string;
  readonly used: number;
  readonly limit: number;
}

/**
 * `cleo-goal status --json` stdout. The bin exits 0 whenever the project was
 * readable, including with no goal (`goal: null`, `status: 'none'`).
 */
export interface GoalRuntimeStatus {
  readonly schemaVersion: typeof GOAL_RUNTIME_SCHEMA_VERSION;
  readonly goal: string | null;
  readonly runId: string | null;
  readonly title: string;
  readonly status: GoalRuntimeRunStatus;
  /** Older runs omit the producer. Null capabilities mean the runtime does not know them. */
  readonly harness?: {
    readonly name: string;
    readonly version: string | null;
    readonly capabilities: readonly string[] | null;
    readonly continuationLimit?: number;
  };
  /** The harness session the run is bound to; omitted by runtimes that do not report Stops (T16352). */
  readonly bound?: {
    readonly harness: string;
    /** That session. Only for a local answer: never send it over a host. */
    readonly sessionID?: string;
    /** When it was bound, epoch milliseconds. */
    readonly at?: number;
    /** Stop events that have arrived from that session. */
    readonly stops?: number;
    /** Whether any Stop has arrived. */
    readonly seen?: boolean;
  } | null;
  /**
   * What the runtime finds in the hook file of the reader's own environment. Names a file: not
   * for a remote reader. Omitted by runtimes before 0.15.3.
   */
  readonly stopHook?: {
    readonly state: string;
    /** Codex only. A record is no proof: whether it still matches the entry is not checked. */
    readonly trust?: 'recorded' | 'awaiting';
    readonly file?: string;
  };
  /** Set when an old runtime left the run verifying, so that no tick recovers it. */
  readonly recovery?: {
    readonly reason: string;
    /** Epoch milliseconds; `null` when unknown. */
    readonly since: number | null;
    readonly note: string;
    /** The command that returns the run to running. */
    readonly resume: string;
    /** The command that stops the run. */
    readonly abort: string;
  };
  /** The tick's continuation refusal, when the runtime includes it in status. */
  readonly refusal?: {
    readonly harness: string;
    readonly goal: string;
    readonly limit: number | null;
    readonly remedy: string;
  };
  readonly priority?: string;
  readonly turn: number;
  readonly reason: string | null;
  readonly criteria: readonly GoalRuntimeCriterion[];
  /** Task links of the running contract, when the runtime returned its CLEO rollup. */
  readonly cleo?: {
    readonly goal?: readonly { readonly statement: string; readonly proves: readonly string[] }[];
  };
  readonly proven: number;
  readonly total: number;
  readonly budget: { readonly ratio: number; readonly parts: readonly GoalRuntimeBudgetPart[] };
  readonly verdict: {
    readonly passed: boolean;
    readonly lines: readonly string[];
    readonly turn: number;
  } | null;
  readonly blocker: {
    readonly key: string;
    readonly count: number;
    readonly reason: string;
  } | null;
  /** Epoch milliseconds. */
  readonly updatedAt: number;
}

/**
 * One OpenCode v2 `plugins` entry: a spec, a `[spec, options]` tuple, or a
 * `{ package, options }` object.
 */
export type GoalRuntimePluginEntry =
  | string
  | readonly [string, Readonly<Record<string, unknown>>]
  | { readonly package: string; readonly options?: Readonly<Record<string, unknown>> };

/**
 * `cleo-goal install --project --json` stdout on exit 0. Writes only the
 * project's `.opencode/opencode.json` (OpenCode v2 `plugins` key).
 */
export interface GoalRuntimeInstall {
  readonly schemaVersion: typeof GOAL_RUNTIME_SCHEMA_VERSION;
  readonly action: 'installed' | 'already-present' | 'updated' | 'dry-run';
  readonly file: string;
  /** The npm or git spec registered (`github:…#vX.Y.Z` until npm publish). */
  readonly spec: string;
  readonly plugins: readonly GoalRuntimePluginEntry[];
}

/** `cleo-goal` stdout on exit 1 (exit 2 is a usage error on stderr only). */
export interface GoalRuntimeError {
  readonly schemaVersion: typeof GOAL_RUNTIME_SCHEMA_VERSION;
  readonly error: string;
}
