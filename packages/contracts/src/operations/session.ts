/**
 * Session Domain Operations (15 operations)
 *
 * Query operations: 8 (status, list, show, find, decision.log, context.drift, handoff.show, briefing.show)
 * Mutate operations: 7 (start, end, resume, suspend, gc, record.decision, record.assumption)
 *
 * SYNC: Canonical domain types live in packages/contracts/src/session.ts.
 * These operation types are the API contract (wire format) for the dispatch layer.
 *
 * @task T975 — typed-dispatch migration (Wave D · T962)
 */

import type { WorktreeRecoverySummary } from '../doctor.js';
import type { MeaningSearchStatus } from '../memory/search.js';
import type { LeadDirective, LeadOutsideHolds } from '../resume.js';
import type { Session, SessionStartResult } from '../session.js';
import type { SessionJournalMemorySummary } from '../session-journal.js';
import type { MemoryCompactHit, RetrievalBundle } from './memory.js';

// ---------------------------------------------------------------------------
// Common session types (simplified wire-format representation)
// ---------------------------------------------------------------------------

/**
 * Minimal session representation for wire-format responses.
 * Used in results that return simplified session data.
 */
export interface SessionOp {
  id: string;
  name: string;
  scope: string;
  started: string;
  ended?: string;
  startedTask?: string;
  status: 'active' | 'suspended' | 'ended';
  notes?: string[];
}

// ---------------------------------------------------------------------------
// Query Operations
// ---------------------------------------------------------------------------

// session.status
/** Parameters for `session.status`. */
export interface SessionStatusParams {
  /** Inspect exactly this session without changing the caller's binding. */
  sessionId?: string;
}

/**
 * Result of `session.status`.
 *
 * @remarks
 * Returned by `sessionStatus` in `packages/core/src/session/status-op.ts`.
 *
 * @task T963 — contract↔impl drift reconciliation (T910 audit)
 */
export interface SessionStatusResult {
  /** Evidence identifying the caller, omitted for an explicit selection or an unbound read. */
  bindingSource?:
    | 'connection'
    | 'env'
    | 'terminal'
    | 'agent'
    | 'seat'
    | 'mailbox'
    | 'worktree'
    | 'conversation'
    | 'pane'
    | 'harness';
  /** No session belongs to this caller. */
  unbound?: true;
  /** Unbound, while another caller's session is active in the project. */
  otherSessionActive?: true;
  /** How to establish a binding before attempting a write. */
  fix?: string;
  /** True when the selected session is active. */
  hasActiveSession: boolean;
  /** On explicit reads, the caller's own session ID, or null when unbound. */
  callerSessionId?: string | null;
  /** Selected session record or null when there is no current session. */
  session?: Session | null;
  /** Current task work state from `meta.focus_state`. */
  taskWork?: import('../task.js').TaskWorkState | null;
  /** What the end of the selected session did with its memory items, when known (T16269). */
  memory?: SessionJournalMemorySummary;
}

// session.list
/** Parameters for `session.list`. */
export interface SessionListParams {
  active?: boolean;
  status?: string;
  limit?: number;
  offset?: number;
  /**
   * When true, surface all columns including per-agent fields added in T9975
   * (agentHandle, scopeKind, scopeId, lastActivity).
   */
  all?: boolean;
}
/** Result of `session.list`. */
export interface SessionListResult {
  sessions: Session[];
  total: number;
  filtered: number;
}

// session.show
/** Parameters for `session.show`. */
export interface SessionShowParams {
  sessionId: string;
  /** When set to 'debrief', returns debrief data instead of the raw session. */
  include?: string;
}
/**
 * Wire-format debrief payload returned by `session.show` when
 * `include='debrief'` is specified (T5615 — debrief.show absorption).
 *
 * Mirrors the fields of `DebriefData` from
 * `packages/core/src/sessions/handoff.ts` that are exposed over the wire.
 * The nested `handoff` field is kept opaque (`Record<string, unknown>`) to
 * avoid pulling `HandoffData` internals into the contracts package.
 */
export interface SessionDebriefData {
  /** The session that produced this debrief. */
  sessionId: string;
  /** Agent / conversation identifier (if known). */
  agentIdentifier: string | null;
  /** Session start time (ISO 8601). */
  startedAt: string;
  /** Session end time (ISO 8601). */
  endedAt: string;
  /** Duration in minutes. */
  durationMinutes: number;
  /** Decisions captured during the session. */
  decisions: Array<{
    /** Decision statement. */
    decision: string;
    /** Rationale for the decision. */
    rationale: string;
    /** Alternatives considered. */
    alternatives?: string[];
    /** ISO 8601 timestamp. */
    timestamp: string;
  }>;
  /** Standard handoff payload (backward-compat opaque shape). */
  handoff: Record<string, unknown>;
  /** Git state at session end (best-effort; null when git unavailable). */
  gitState: Record<string, unknown> | null;
  /** Position of this session in the session chain (1-based). */
  chainPosition: number;
  /** Total length of the session chain. */
  chainLength: number;
}

/**
 * Result of `session.show`.
 *
 * @remarks
 * Returns the raw `Session` record for standard queries. When
 * `include='debrief'` is specified, returns a `SessionDebriefData` envelope
 * instead (T5615 — `debrief.show` was absorbed into `session.show`).
 *
 * @see SessionDebriefData
 */
export type SessionShowResult = Session | SessionDebriefData;

// session.find
/** Parameters for `session.find` — lightweight session discovery. */
export interface SessionFindParams {
  status?: string;
  scope?: string;
  /** Substring of name or session ID, or exact agent handle or identifier. */
  query?: string;
  limit?: number;
}
/** Result of `session.find` — minimal session records. */
export interface SessionFindResult {
  sessions: Array<{
    id: string;
    name: string;
    /** First match only, when an active parent and child both match. Check live authority separately. */
    leadCheckpoint?: {
      /** Present only when a matching parent wrote the saved checkpoint. */
      sessionId?: string;
      state: 'recorded' | 'unconfirmed';
      transferAuthorized: false;
    };
    parentSessionId?: string;
    agentHandle?: string;
    /** Omitted when identical to agentHandle. */
    agentIdentifier?: string;
    status: string;
    startedAt: string;
    /** When the session ended; present once it has (T15479). */
    endedAt?: string;
    scope: unknown;
  }>;
}

// session.decision.log
/** Parameters for `session.decision.log`. */
export interface SessionDecisionLogParams {
  sessionId?: string;
  taskId?: string;
}
/** A single decision record in the audit trail. */
export interface DecisionRecord {
  id: string;
  sessionId: string;
  taskId: string;
  decision: string;
  rationale: string;
  alternatives?: string[];
  timestamp: string;
}
/** Result of `session.decision.log`. */
export type SessionDecisionLogResult = DecisionRecord[];

// session.context.drift
/** Parameters for `session.context.drift`. */
export interface SessionContextDriftParams {
  sessionId?: string;
}
/** Result of `session.context.drift`. */
export interface SessionContextDriftResult {
  score: number;
  factors: string[];
  completedInScope: number;
  totalInScope: number;
  outOfScope: number;
}

// session.handoff.show
/** Parameters for `session.handoff.show`. */
export interface SessionHandoffShowParams {
  /**
   * Scope filter string. Use 'global' for global scope or 'epic:<id>' for
   * epic-scoped handoff data.
   */
  scope?: string;
}
/** Result of `session.handoff.show`. */
export interface SessionHandoffShowResult {
  sessionId: string;
  handoff: unknown;
}

// ---------------------------------------------------------------------------
// BriefingFieldContract — per-field staleness + dedup rules (T1905 / BBTT-W1-3)
// ---------------------------------------------------------------------------

/**
 * Provenance category for briefing observation exclusion.
 *
 * @task T1905
 */
export type BriefingExcludeProvenance = 'test-fixture' | 'synthetic' | 'imported';

/**
 * Per-field contract rule for a single briefing field.
 *
 * Defines staleness and deduplication constraints for one named section
 * of the `SessionBriefingShowResult`. `assertBriefingContract` evaluates
 * these rules and emits a `ContractViolation` for each breach.
 *
 * @task T1905
 */
export interface BriefingFieldRule {
  /**
   * Maximum acceptable age (in days) for any observation surfaced in this field.
   * A violation is emitted when `now - capturedAt > maxAgeDays * 86_400_000`.
   */
  maxAgeDays?: number;
  /**
   * Deduplication key — field path within each list item used to detect
   * duplicate entries (e.g. `'id'` deduplicates by task ID).
   * When set, the contract checker warns if two items share the same key value.
   */
  dedupBy?: string;
  /**
   * Provenance tags whose observations must be excluded from this field.
   * Violations are emitted when an item carries one of these provenance values.
   */
  excludeProvenance?: BriefingExcludeProvenance[];
  /**
   * Keys that MUST be present on this field's object, even when the value is
   * `null`. Applies to object-valued fields (not lists) and exists to stop an
   * absent key from being indistinguishable from a recorded-empty one.
   *
   * The motivating case (GH #1277) is `lastSession.handoff.note`: a handoff
   * that recorded no note omitted the key entirely, so a lost handoff and a
   * note-free handoff were byte-identical to a consumer. `null` satisfies the
   * rule; a missing key does not.
   */
  requireKeys?: readonly string[];
}

/**
 * Full briefing field contract — maps each named briefing section to its rule.
 *
 * Pass to `assertBriefingContract` together with the computed briefing to
 * obtain `ContractViolation[]`.
 *
 * @example
 * ```ts
 * const contract: BriefingFieldContract = {
 *   recentObservations: { maxAgeDays: 7, excludeProvenance: ['test-fixture'] },
 *   nextTasks:           { dedupBy: 'id' },
 * };
 * ```
 *
 * @task T1905
 */
export interface BriefingFieldContract {
  recentObservations?: BriefingFieldRule;
  nextTasks?: BriefingFieldRule;
  openBugs?: BriefingFieldRule;
  blockedTasks?: BriefingFieldRule;
  activeEpics?: BriefingFieldRule;
  [field: string]: BriefingFieldRule | undefined;
}

/**
 * A single contract violation emitted by `assertBriefingContract`.
 *
 * @task T1905
 */
export interface ContractViolation {
  /** Name of the briefing field that violated its rule. */
  field: string;
  /** Human-readable description of the violation. */
  message: string;
  /**
   * Violation kind for programmatic handling.
   * - `stale` — field data exceeds `maxAgeDays`.
   * - `duplicate` — two items share the same `dedupBy` key value.
   * - `excluded-provenance` — item carries a banned provenance tag.
   * - `missing-key` — an object field omits a key named in `requireKeys`.
   */
  kind: 'stale' | 'duplicate' | 'excluded-provenance' | 'missing-key';
  /** Severity — P0 violations block `cleo briefing --strict`. */
  severity: 'P0' | 'P1';
}

// session.briefing.show
/** Parameters for `session.briefing.show`. */
export interface SessionBriefingShowParams {
  /** Check saved actions against current repository PR states. */
  prs?: boolean;
  maxNextTasks?: number;
  maxBugs?: number;
  maxBlocked?: number;
  maxEpics?: number;
  scope?: string;
  /** When true, exit non-zero if any contract violation is detected (T1905). */
  strict?: boolean;
  /**
   * Explicit session ID to scope the briefing to (T9975).
   *
   * When provided, the briefing resolution uses this session ID instead of
   * inferring from env vars or most-recent active session. Internal use only.
   */
  activeSessionId?: string;
  /**
   * When true, include `peerPatterns` in the warm bundle and other verbose
   * debug fields that are suppressed by default to reduce token count.
   *
   * @task T9974
   */
  debug?: boolean;
  /**
   * When true, include `cold.userProfile` traits in the bundle.
   * Suppressed by default (large trait dump rarely needed at session start).
   *
   * @task T9974
   */
  withProfile?: boolean;
  /**
   * When true, restore full text fields on peerLearnings and decisions
   * (the `insight` and `decision` body fields respectively). By default
   * these are stripped and only `{id, title, createdAt, _next}` is emitted
   * to reduce token consumption (T9964 Part 1 follow-up).
   *
   * Alias: `--memory-detail` on the CLI.
   *
   * @task T9964
   */
  memoryDetail?: boolean;
  /**
   * Opt-in to firing the opportunistic memory-consolidation dream while
   * computing this briefing.
   *
   * **Default: `false`** — a one-shot read command (`cleo briefing`) must NOT
   * spawn main-thread consolidation/embedding. Running transformers.js
   * embeddings inline (the worker-unavailable fallback in the published bundle)
   * pins the CPU and holds the brain WAL open, the spin/hang regression tracked
   * in T11655. Long-lived hosts (the sentient daemon / tick loop) own
   * consolidation directly via `checkAndDream`; they do not rely on this flag.
   *
   * Set to `true` only from a long-lived host that intends the briefing call to
   * also drive consolidation.
   *
   * @task T11655
   */
  allowOpportunisticDream?: boolean;
}

/** Compact task entry in a session briefing's next-tasks list. */
export interface SessionBriefingTask {
  /** Task identifier. */
  id: string;
  /** Task title. */
  title: string;
  /** Leverage-derived priority score (higher = higher priority). */
  leverage: number;
  /** Composite relevance score used for ordering. */
  score: number;
}

/** Compact bug entry in a session briefing. */
export interface SessionBriefingBug {
  /** Task identifier. */
  id: string;
  /** Bug title. */
  title: string;
  /** Priority level. */
  priority: string;
}

/** Compact blocked-task entry in a session briefing. */
export interface SessionBriefingBlockedTask {
  /** Task identifier. */
  id: string;
  /** Task title. */
  title: string;
  /** IDs of tasks blocking this one. */
  blockedBy: string[];
}

/** Compact active-epic entry in a session briefing. */
export interface SessionBriefingEpic {
  /** Epic task identifier. */
  id: string;
  /** Epic title. */
  title: string;
  /** Completion percentage [0–100]. */
  completionPercent: number;
}

/** Pipeline stage snapshot surfaced in a session briefing. */
export interface SessionBriefingPipelineStage {
  /** Current pipeline stage name (e.g. `'implementation'`). */
  currentStage: string;
  /** Stage lifecycle status. */
  stageStatus: string;
}

/** A single document reference included in the briefing docs-context pillar. */
export interface SessionBriefingDocRef {
  /** Task that owns this attachment. */
  taskId: string;
  /** Attachment identifier. */
  attachmentId: string;
  /** Attachment kind (local-file, url, blob, llms-txt, llmtxt-doc). */
  kind: string;
  /** Optional human-readable description. */
  description?: string;
  /** Optional categorisation labels. */
  labels?: string[];
  /** ISO 8601 creation timestamp. */
  createdAt: string;
}

/** Docs-context pillar of the session briefing (T1616). */
export interface SessionBriefingDocsContext {
  /** Document references for the currently focused task. */
  currentTaskDocs: SessionBriefingDocRef[];
  /** Document references for other in-scope tasks. */
  relatedDocs: SessionBriefingDocRef[];
  /** Total document references surfaced. */
  totalDocs: number;
}

/** Brain memory context included in the session briefing when available. */
export interface SessionBriefingMemoryContext {
  /** Recent decisions relevant to the current scope. */
  recentDecisions: MemoryCompactHit[];
  /** Patterns relevant to the current scope. */
  relevantPatterns: MemoryCompactHit[];
  /** Recent observations from prior sessions. */
  recentObservations: MemoryCompactHit[];
  /** Recent learnings relevant to the current scope. */
  recentLearnings: MemoryCompactHit[];
  /** Estimated token weight of this context block. */
  tokensEstimated: number;
  /** What became of the stored vectors; absent when the context could not be read (T16150). */
  meaningSearch?: MeaningSearchStatus;
}

/** Info about the last ended session, for session-start continuity. */
export interface SessionBriefingLastSession {
  /** ISO 8601 end timestamp. */
  endedAt: string;
  /** Duration in minutes. */
  duration: number;
  /** Handoff data (opaque shape from `HandoffData`). */
  handoff: Record<string, unknown>;
}

/** Info about the currently active task in the briefing. */
export interface SessionBriefingCurrentTask {
  /** Task identifier. */
  id: string;
  /** Task title. */
  title: string;
  /** Current lifecycle status. */
  status: string;
  /** IDs of tasks blocking this one, if any. */
  blockedBy?: string[];
}

/**
 * Result of `session.briefing.show`.
 *
 * @remarks
 * Mirrors `SessionBriefing` from
 * `packages/core/src/sessions/briefing.ts`. Three pillars:
 * - state: `currentTask` + `nextTasks` + `blockedTasks` + `activeEpics` + `openBugs`
 * - rationale: `memoryContext` + `bundle` (PSYCHE Wave 4 retrieval)
 * - references: `docsContext` (T1616)
 *
 * All optional fields (`pipelineStage`, `warnings`, `memoryContext`, `bundle`,
 * `docsContext`) are omitted when the data source is unavailable or empty.
 *
 * @task T1091 — PSYCHE Wave 4 `bundle`
 * @task T1616 — docs context pillar
 */
export interface SessionBriefingShowResult {
  /** Checkout counts on the first briefing after an interrupted session. */
  worktreeRecovery?: WorktreeRecoverySummary;
  /** Last ended session info, or null when no previous session exists. */
  lastSession: SessionBriefingLastSession | null;
  /** Currently active task, or null when no task is focused. */
  currentTask: SessionBriefingCurrentTask | null;
  /** Ordered list of next tasks to work on (leverage-sorted). */
  nextTasks: SessionBriefingTask[];
  /** Open bugs relevant to the current scope. */
  openBugs: SessionBriefingBug[];
  /** Tasks currently blocked (up to `maxBlocked`). */
  blockedTasks: SessionBriefingBlockedTask[];
  /** Active epics with completion rollup. */
  activeEpics: SessionBriefingEpic[];
  /** Current pipeline stage snapshot (omitted when no lifecycle active). */
  pipelineStage?: SessionBriefingPipelineStage;
  /** Non-fatal warnings emitted during briefing computation. */
  warnings?: string[];
  /** Brain memory context (omitted when memory store unavailable). */
  memoryContext?: SessionBriefingMemoryContext;
  /**
   * PSYCHE Wave 4 multi-pass retrieval bundle.
   *
   * Contains cold (user-profile + peer instructions), warm (peer-scoped
   * memory), and hot (live session state) passes. Present when the active
   * session and peer ID are resolvable; omitted otherwise.
   *
   * @task T1091
   */
  bundle?: RetrievalBundle;
  /**
   * Docs-context pillar — task-attached document references (T1616).
   *
   * Present when at least one in-scope task has attachments; omitted
   * when the attachment store is unavailable or no attachments exist.
   */
  docsContext?: SessionBriefingDocsContext;
  /**
   * Brief codebase map (`cleo map --brief`): exported names per folder.
   * Present only when the `lean.map` config key is on (T13666). Read from the
   * nexus graph only; an unindexed project gets `no code index; run \`cleo nexus analyze\``.
   */
  codebaseMap?: string;
}

// session.history (query — not in primary handler but exported for completeness)
/** Parameters for `session.history`. */
export interface SessionHistoryParams {
  /** Specific session id to filter to. */
  sessionId?: string;
  /** Maximum number of sessions to return. */
  limit?: number;
}
/** A single session history entry. */
export interface SessionHistoryEntry {
  sessionId: string;
  name: string;
  started: string;
  ended: string;
  tasksCompleted: number;
  duration: string;
}
/** Result of `session.history`. */
export type SessionHistoryResult = SessionHistoryEntry[];

// ---------------------------------------------------------------------------
// Mutate Operations
// ---------------------------------------------------------------------------

// session.start
/** Parameters for `session.start`. */
export interface SessionStartParams {
  /** Session scope (`global` or `epic:T###`). Defaults to `global` (T14864). */
  scope?: string;
  /** Session name. Defaults to the agent handle, then a generated id (T14864). */
  name?: string;
  /** Free-text note recorded on the session when it starts (T14864). */
  note?: string;
  autoStart?: boolean;
  startTask?: string;
  /** Enable full query+mutation audit logging for behavioral grading. */
  grade?: boolean;
  /**
   * HMAC-SHA256 owner-auth token for L4a override authentication (T1118).
   *
   * Derived from HMAC-SHA256(key=password, data=sessionId) during
   * `cleo session start --owner-auth`. Stored in sessions.owner_auth_token
   * and validated on every `CLEO_OWNER_OVERRIDE` call.
   */
  ownerAuthToken?: string;
  /**
   * Human-readable agent handle for multi-agent isolation (T9975).
   *
   * When provided, the conflict check is scoped per-agent-handle: multiple
   * sessions with different handles may be active simultaneously, enabling
   * N-agent parallel execution without briefing surface collisions.
   *
   * Stored in `sessions.agent_handle`. Surfaced in `cleo session list --all`.
   *
   * @example "agent-A", "worker-T9975", "ct-task-executor"
   */
  agentHandle?: string;
  /**
   * Embed the briefing and the predecessor's debrief/handoff in the result
   * (T15046). Off by default: the result is the session record, and
   * `cleo briefing` prints the briefing.
   */
  briefing?: boolean;
}

// session.adopt
/** Parameters for `session.adopt`. */
export interface SessionAdoptParams {
  /** Session ID to rebind the current env to. */
  sessionId: string;
}
/** Result of `session.adopt`. */
export interface SessionAdoptResult {
  /** The session being adopted. */
  sessionId: string;
  /** Shell export command to rebind env — print and eval in the calling shell. */
  exportCommand: string;
  /** Name of the env variable set. */
  envVar: 'CLEO_SESSION_ID';
}
// session.end
/** Parameters for `session.end`. */
export interface SessionEndParams {
  note?: string;
  nextAction?: string;
  /**
   * Structured continuation for the next agent (T14959): changed work, next
   * actions, blockers, branches, worktrees, PR heads and decision/doc refs.
   * Optional, like `note`; stored in the handoff and shown by `cleo resume`
   * and `cleo briefing`.
   */
  continuation?: Partial<import('../resume.js').SessionContinuation>;
  /**
   * Structured session summary for direct ingestion into brain.db.
   * When provided, CLEO persists key learnings, decisions, patterns, and next actions.
   * @task T140 @epic T134
   */
  sessionSummary?: import('../config/types.js').SessionSummaryInput;
  /**
   * Explicit session id to end (T11346 · Epic T11284).
   *
   * When omitted, session-end targets the CALLER's bound session (connection
   * handle → `CLEO_SESSION_ID` → terminal binding). An unbound caller gets
   * `E_SESSION_UNBOUND` while any session is active — the newest active row is
   * never the implicit target (T12500). When provided, this id overrides
   * resolution (CLI: `cleo session end --session <id>`).
   *
   * @task T11346
   * @task T12500
   */
  sessionId?: string;
  /**
   * Bulk-end mode (T14708): an idle age such as `7d` or `12h`. Every active
   * session idle longer than this is selected instead of the caller's own
   * session; `note`, `nextAction`, `sessionSummary` and `sessionId` are
   * ignored. Nothing is written unless `apply` is true.
   */
  stale?: string;
  /** With `stale`: end the selected sessions. Without it the call is a dry run. */
  apply?: boolean;
}
/** The instructions one end carries to the next session. */
export type SessionEndInputs = Pick<SessionEndParams, 'note' | 'nextAction' | 'continuation'>;
/** What `session.end` saves before it commits, so an end killed in between keeps its note. */
export interface SessionEndSaved {
  /** The instructions as given. */
  inputs: SessionEndInputs;
  /** When they were given, ISO-8601. Absent on an end saved before T16277. */
  savedAt?: string;
}
/**
 * Why a session idle past the `stale` age was still kept (T14708): the
 * caller's own; a live claim lease; a live worker pid or agent lease; an
 * unreleased Orca dispatch; a bound harness or shell process still running;
 * or a terminal binding (such as a provider session id) that records no
 * process, so nothing proves it gone.
 */
export type SessionEndStaleExclusion =
  | 'caller'
  | 'live-claim'
  | 'live-agent'
  | 'orca-custody'
  | 'live-harness'
  | 'liveness-unknown';
/** Result of `session.end` in bulk-end mode (`stale`, T14708). */
export interface SessionEndStaleResult {
  /** The idle age the sessions were selected by. */
  stale: string;
  /** Sessions ended (in a dry run, that would be). Their records are kept. */
  ended: string[];
  /** Sessions idle past the age that were kept, with the reason. */
  excluded: Array<{ sessionId: string; reason: SessionEndStaleExclusion }>;
  /** Active sessions inside the age, never selected. */
  recent: number;
  /** Tasks whose worktree locks the ended sessions released. */
  locksReleased: string[];
  /** True when one backup snapshot was requested for the whole batch. */
  backupRequested: boolean;
  /** True when nothing was written. */
  dryRun: boolean;
  /**
   * The session whose end failed, stopping the batch; `ended` lists the ones
   * ended before it, and the backup is still requested.
   */
  failed?: { sessionId: string; message: string };
  /**
   * Sessions with the note of a killed end that could not be read or stored, with why
   * (T16281). Each stays open with its note; the sweep went on to the next session.
   */
  unrecovered?: Array<{ sessionId: string; message: string }>;
}
/**
 * What a session end did with the harness's AgentMBX mailbox (T15648).
 * `unchecked` means nothing was released; `reason` says why. `unresolved` fails
 * the end: a release was sent, the mailbox is still held under the same claim and
 * no receipt proves the outcome, so each later end looks the receipt up again.
 * `open` ends the session but leaves its own mailbox held: AgentMBX cannot verify
 * the calling conversation (T16186), has no proof of the claim, or refuses the
 * release (T16738). `reason` names the conversation, and only that one can give it up.
 */
export interface SessionEndMailbox {
  state: 'released' | 'not-held' | 'unchecked' | 'unresolved' | 'open';
  /** The mailbox released (several are comma-separated), or left held or unproven. */
  name?: string;
  reason?: string;
  /** AgentMBX's id for the release still to be proven, when it returned one. */
  receiptId?: string;
  /** What this end did not touch because it is not provably this session's, and why (T16738). */
  left?: string[];
}

/** A job the ended session registered, for its successor to re-arm (T15648). */
export interface SessionEndRearmJob {
  id: string;
  purpose: string;
  command: string;
  /** How to restart it. */
  restartHint: string;
  /** State when the session ended; one running inside the harness stops with it. */
  state: SessionBackgroundJobStatus['state'];
}

/**
 * The step of `session.end` that failed (T15648), as `error.details.failedStep`.
 * The session is not reported ended after any of them.
 */
export type SessionEndStep =
  | 'prepare'
  | 'save'
  | 'save.verify'
  | 'mail.release'
  | 'seat.release'
  | 'commit'
  | 'commit.verify';

/** Result of `session.end`. */
export interface SessionEndResult {
  /** First action clipped in the ordered list, with its one-based position. */
  nextActionTruncation?: {
    truncated: true;
    /** One-based positions in the stored, normalized list. Older writers recorded just the first. */
    steps?: { step: number; originalChars: number }[];
    /** Total clipped steps. Absent from older receipts. */
    count?: number;
    step: number;
    originalChars: number;
    limit: number;
    warning: string;
  };
  sessionId: string;
  /** Always `true`: a failed step returns an error instead. */
  ended: boolean;
  /** The committed handoff and debrief were read back in a fresh process and match (T15648). */
  handoffVerified?: true;
  /** Tasks whose claims this end released (T15648). */
  claimsReleased?: string[];
  /** The harness's mailbox (T15648). */
  mailbox?: SessionEndMailbox;
  /** Epoch of the project office seat released, when this session's agent held it (T15648). */
  seatReleased?: number;
  /** Registered jobs to re-arm in the next session, except those on hold (T15648). */
  rearm?: SessionEndRearmJob[];
  /** Follow-up work that failed after the end committed (T15648). */
  warnings?: string[];
  /**
   * What became of the session's memory items (T15626); the session journal keeps
   * the same counts. Absent when there was nothing to store.
   */
  memory?: SessionJournalMemorySummary;
  /**
   * A summarization prompt built from this session's debrief data.
   * Populated when `brain.summarization.enabled` is true.
   * @task T140 @epic T134
   */
  memoryPrompt?: string;
}

// session.resume
/** Parameters for `session.resume`. */
export interface SessionResumeParams {
  sessionId: string;
}
/**
 * A background job (loop, watcher, worker) a session registered so it can be
 * restarted after a reboot (T14923). Stored machine-locally in
 * `.cleo/background-jobs.json`.
 */
export interface SessionBackgroundJob {
  /** Registry id (`job_<8 hex>`). */
  id: string;
  /** Kind of work, absent on legacy records. */
  kind?: 'background' | 'watcher' | 'worker' | 'remote';
  /** Responsible agent or session. */
  owner?: string;
  /** Task or PR the lead wants to track on resume. */
  target?: string;
  /** External identifier, such as an Orca dispatch or remote run id. */
  remoteId?: string;
  /** Display label for the execution host. */
  host?: string;
  /** Hashed local machine identity. Null marks external work, absent on legacy registrations. */
  machineId?: string | null;
  /** The command that runs the job. */
  command: string;
  /** Why the job runs. */
  purpose: string;
  /** How to restart it after it died (a command or an instruction). */
  restartHint: string;
  /** Explicit decision to withhold restart guidance independently of PID liveness. */
  restartHold?: {
    /** Changes on every hold so a delayed release cannot clear a later decision. */
    id: string;
    /** Condition the next operator needs to check before releasing the hold. */
    reason: string;
    /** ISO time the hold was placed. */
    heldAt: string;
  };
  /** Process id of the running job, when the registering agent knew it. */
  pid: number | null;
  /** Stable process start identity, if observable when the PID was recorded. */
  pidStart?: string | null;
  /** Session that registered the job. */
  sessionId: string;
  /** ISO time of registration. */
  registeredAt: string;
  /** ISO boot time of the machine at registration, or null when the host did not say. */
  bootAt: string | null;
  /** Set for a server started under supervision by `cleo run --class server` (T15059). */
  server?: SessionSupervisedServer;
}

/**
 * Why a supervised server stopped (T15059): `ceiling` its process tree went over
 * its memory ceiling, `ttl` it reached its maximum lifetime, `idle` it wrote no
 * output for its idle window, `owner-exited` the agent process that started it
 * is gone, `dispatch-ended` its supervisor was told to stop it (task completed,
 * worker_done, session end, or a signal), `session-ended`, `task-closed` and
 * `task-taken-over` its supervisor found the session over, the task done or
 * cancelled, or the task claimed by another session (T16320), `unmeasured` its
 * footprint could not be read for several samples in a row, `supervisor-lost`
 * its supervisor died and the janitor stopped it, `exited` it exited by itself.
 */
export type SupervisedServerStopReason =
  | 'ceiling'
  | 'ttl'
  | 'idle'
  | 'owner-exited'
  | 'dispatch-ended'
  | 'session-ended'
  | 'task-closed'
  | 'task-taken-over'
  | 'unmeasured'
  | 'supervisor-lost'
  | 'exited';

/** The supervision of a long-lived server a worker started through CLEO (T15059). */
export interface SessionSupervisedServer {
  /** The server command, as argv. */
  argv: string[];
  /** Working directory it runs in. */
  cwd: string;
  /** File its stdout and stderr go to. */
  logPath: string;
  /** `--max-old-space-size` applied through NODE_OPTIONS, MiB. */
  heapMb: number;
  /** Physical footprint of its whole process tree above which it is stopped, bytes. */
  ceilingBytes: number;
  /** Stopped after this long without output, ms. */
  idleMs: number;
  /** Stopped after this long in total, ms. */
  ttlMs: number;
  /** Wait between SIGTERM and SIGKILL, ms. */
  graceMs: number;
  /** Task of the worker that started it; its end stops the server. */
  taskId: string | null;
  /** The agent process that started it; its exit stops the server. */
  ownerPid: number | null;
  /** Process id (and group) of the server's guard, once started; the server runs under it. */
  serverPid: number | null;
  /** When the server's guard started, epoch ms: a reused pid is never signalled. */
  serverStartedAtMs: number | null;
  /** When the supervisor (the job's `pid`) started, epoch ms. */
  supervisorStartedAtMs: number | null;
  /** ISO time it was stopped, or null while it runs. */
  stoppedAt: string | null;
  /** Why it stopped, or null while it runs. */
  stopReason: SupervisedServerStopReason | null;
  /** Largest physical footprint of its tree seen, bytes. */
  peakFootprintBytes: number;
}

/** A registered background job with its probed state (T14923). */
export interface SessionBackgroundJobStatus extends SessionBackgroundJob {
  /** Only a matching local process identity establishes `running`. */
  state: 'running' | 'gone' | 'unknown';
  /** Evidence that the original process is gone. */
  goneReason: 'reboot' | 'exited' | 'pid-reused' | null;
  /** Why an `unknown` state is not settled, when the pid itself is alive (T16097). */
  unknownReason?: string;
  /**
   * `true` when the job's command or restart hint names a session scratchpad
   * or temp directory, which a reboot or temp cleanup deletes: move the script
   * into the project before relying on the restart (T14996).
   */
  nonDurable: boolean;
}

/**
 * What a job read may show without its launch arguments, restart hint or log paths.
 * The optional fields are set for a job on hold only (T16039).
 */
export interface SessionJobInspection
  extends Pick<
      SessionBackgroundJobStatus,
      'id' | 'purpose' | 'pid' | 'sessionId' | 'state' | 'goneReason' | 'nonDurable' | 'restartHold'
    >,
    Partial<
      Pick<
        SessionBackgroundJobStatus,
        'unknownReason' | 'kind' | 'owner' | 'target' | 'host' | 'remoteId' | 'registeredAt'
      >
    > {
  /** Lifts the hold once its reason no longer applies. Never starts the job. */
  releaseCommand?: string;
}

/** Local job recovery status from a single registry snapshot. */
export interface SessionRegisteredJobs {
  /** A failed registry read cannot establish that there are no holds. */
  available: boolean;
  /** The number held or in each unheld process state. */
  counts?: Record<SessionBackgroundJobStatus['state'] | 'held', number>;
  /** Bounded, held-first preview. Never includes commands, arguments or restart hints. */
  preview: Array<
    Pick<SessionBackgroundJobStatus, 'id' | 'purpose' | 'state'> & {
      /** A held process may still be running. */
      holdReason?: string;
    }
  >;
  /** Whether further job rows are available. */
  truncated: boolean;
  /** Fetch full job details before acting. */
  cli: string;
  /** Local agent equivalent of the CLI lookup. */
  mcp: string;
}

/**
 * Result of `session.resume` — the resumed session, plus the registered
 * background jobs whose process is gone (T14923).
 */
export type SessionResumeResult = Session & {
  /** Last focused task and an independent lease observation. An unavailable read is unknown. */
  focusClaim?: {
    taskId: string;
    state: import('./tasks.js').TasksClaimShowResult['callerState'];
    check: string;
  };
  /** Job counts and explicit restart holds from this project. */
  registeredJobs?: SessionRegisteredJobs;
  /**
   * Gone jobs across this project eligible for review. Excludes explicit restart holds.
   */
  goneBackgroundJobs?: SessionBackgroundJobStatus[];
  /** Set when the job registry could not be read; `goneBackgroundJobs` is then empty. */
  backgroundJobsWarning?: string;
};

// session.suspend
/** Parameters for `session.suspend`. */
export interface SessionSuspendParams {
  sessionId: string;
  reason?: string;
}
/** Result of `session.suspend` — the suspended session. */
export type SessionSuspendResult = Session;

// session.gc
/** Parameters for `session.gc`. */
export interface SessionGcParams {
  /** Idle age, in days, past which an active session is orphaned. */
  maxAgeDays?: number;
  /** Report what would be orphaned and removed without writing anything (T14690). */
  dryRun?: boolean;
  /**
   * Sweep only spawned worker sessions whose worker process and agent lease
   * are gone (T14690). Never selects a lead or human session, and removes
   * no ended session.
   */
  workers?: boolean;
}
/** Result of `session.gc`. */
export interface SessionGcResult {
  /** Sessions orphaned (or, in a dry run, that would be). */
  orphaned: string[];
  /** Old ended sessions removed (or, in a dry run, that would be). */
  removed: string[];
  /** Tasks whose worktree locks the orphaned sessions released (T14690). */
  locksReleased?: string[];
  /**
   * Sessions with the note of a killed end that could not be read or stored, with why
   * (T16281). Each stays open with its note; the sweep went on to the next session.
   */
  unrecovered?: Array<{ sessionId: string; message: string }>;
  /** True when nothing was written. */
  dryRun?: boolean;
}

// session.record.decision
/** Parameters for `session.record.decision`. */
export interface SessionRecordDecisionParams {
  sessionId?: string;
  taskId: string;
  decision: string;
  rationale: string;
  alternatives?: string[];
}
/** Result of `session.record.decision`. */
export type SessionRecordDecisionResult = DecisionRecord;

// session.record.assumption
/** Parameters for `session.record.assumption`. */
export interface SessionRecordAssumptionParams {
  sessionId?: string;
  taskId?: string;
  assumption: string;
  confidence: 'high' | 'medium' | 'low';
}
/** Result of `session.record.assumption`. */
export interface SessionRecordAssumptionResult {
  id: string;
  sessionId: string;
  taskId: string | null;
  assumption: string;
  confidence: string;
  timestamp: string;
}

// session.lint — agent-accountability harness (T9797)

/**
 * Parameters for `session.lint`.
 *
 * Scans a Claude Code-style session transcript (`*.jsonl`) for raw
 * markdown writes that bypass the docs SSoT. Flags any tool call whose
 * `file_path` lands under a `rawMdPaths` entry whose owning DocKind has
 * `rawMdAllowed: false` in `.cleo/canon.yml`.
 *
 * @task T9797
 */
export interface SessionLintParams {
  /**
   * Absolute path to the `.jsonl` transcript to scan. Required.
   */
  transcript: string;
}

/**
 * One violation surfaced by `session.lint`.
 *
 * Mirrors `CanonLintViolation` from
 * `packages/core/src/session/canon-lint.ts` (the SDK-level engine).
 *
 * @task T9797
 */
export interface SessionLintViolation {
  /** Session id derived from the transcript filename. */
  sessionId: string;
  /** Anthropic `tool_use.id` (e.g. `toolu_01ABC...`). May be empty. */
  toolUseId: string;
  /** Tool name — `Write`, `Edit`, or `MultiEdit`. */
  tool: string;
  /** Repo-relative path the agent attempted to write. */
  path: string;
  /** Owning DocKind id (e.g. `adr`, `note`). */
  docKind: string;
  /** Matching `rawMdPaths` entry (e.g. `.cleo/adrs/`). */
  matchedPath: string;
  /** Categorical reason — always `'raw-md-canonical'` today. */
  kind: 'raw-md-canonical';
  /** First 200 chars of the violating content. */
  evidence: string;
  /** Suggested fix command. */
  fix: string;
}

/**
 * Result of `session.lint`.
 *
 * @task T9797
 */
export interface SessionLintResult {
  /** Absolute transcript path that was scanned. */
  transcriptPath: string;
  /** Session id derived from the transcript filename. */
  sessionId: string;
  /** True when no violations were flagged. */
  passed: boolean;
  /** Number of `Write`/`Edit`/`MultiEdit` tool calls inspected. */
  scanned: number;
  /** Violations in transcript order. Empty when `passed === true`. */
  violations: SessionLintViolation[];
  /** Non-fatal warnings (e.g. JSON parse failures on isolated lines). */
  warnings: string[];
  /** `'enforced'` when canon.yml present, `'no-canon'` when missing. */
  mode: 'enforced' | 'no-canon';
}

// ---------------------------------------------------------------------------
// Typed operation record (Wave D adapter — T975)
// ---------------------------------------------------------------------------

/**
 * Typed operation record for the session domain.
 *
 * Maps each operation name (as dispatched by the registry — no domain prefix)
 * to its `[Params, Result]` tuple. Used by `TypedDomainHandler<SessionOps>`
 * in the dispatch layer to provide compile-time narrowing of params.
 *
 * @task T975 — Wave D typed-dispatch migration
 */
export type SessionOps = {
  /** Local inspection excludes command lines, server arguments and restart hints. */
  readonly 'job.list': readonly [{ id?: string; gone?: boolean }, { jobs: SessionJobInspection[] }];
  /** Withhold recovery suggestions until the condition has been checked. */
  readonly 'job.hold': readonly [
    { id: string; reason: string },
    { id: string; restartHold: NonNullable<SessionBackgroundJob['restartHold']> },
  ];
  /** Reject a delayed release of an older hold. */
  readonly 'job.release': readonly [
    { id: string; holdId: string },
    { id: string; released: string },
  ];
  /**
   * Every standing directive with its state, superseded and retired ones included (T15642),
   * then every STOP and HOLD in the notes of that task, or of the lead's roots (T15688).
   */
  readonly 'directive.list': readonly [
    { taskId?: string },
    {
      directives: LeadDirective[];
      /** Unretired holds outside the lead's roots. `directives` has none of them. */
      outside?: LeadOutsideHolds;
      /** Tasks whose notes could not all be read, so their holds are unknown. */
      unreadableTasks?: string[];
    },
  ];
  /** Record a standing directive on a root task. */
  readonly 'directive.add': readonly [
    { text: string; taskId?: string },
    { directive: LeadDirective },
  ];
  /** Replace a current directive; the old one stays recorded as superseded. */
  readonly 'directive.replace': readonly [
    { id: string; text: string; reason: string },
    { directive: LeadDirective; superseded: LeadDirective },
  ];
  /** Withdraw a current directive or one task note's hold (`<taskId>#<note>`); it stays recorded as retired. */
  readonly 'directive.retire': readonly [
    { id: string; reason: string },
    { directive: LeadDirective },
  ];
  readonly status: readonly [SessionStatusParams, SessionStatusResult];
  readonly list: readonly [SessionListParams, SessionListResult];
  readonly show: readonly [SessionShowParams, SessionShowResult];
  readonly find: readonly [SessionFindParams, SessionFindResult];
  readonly 'decision.log': readonly [SessionDecisionLogParams, SessionDecisionLogResult];
  readonly 'context.drift': readonly [SessionContextDriftParams, SessionContextDriftResult];
  readonly 'handoff.show': readonly [SessionHandoffShowParams, SessionHandoffShowResult | null];
  readonly 'briefing.show': readonly [SessionBriefingShowParams, SessionBriefingShowResult];
  readonly start: readonly [SessionStartParams, SessionStartResult];
  readonly end: readonly [SessionEndParams, SessionEndResult | SessionEndStaleResult];
  readonly resume: readonly [SessionResumeParams, SessionResumeResult];
  readonly suspend: readonly [SessionSuspendParams, SessionSuspendResult];
  readonly gc: readonly [SessionGcParams, SessionGcResult];
  readonly 'record.decision': readonly [SessionRecordDecisionParams, SessionRecordDecisionResult];
  readonly 'record.assumption': readonly [
    SessionRecordAssumptionParams,
    SessionRecordAssumptionResult,
  ];
  readonly lint: readonly [SessionLintParams, SessionLintResult];
  /** Rebind env to a specific session (T9975). */
  readonly adopt: readonly [SessionAdoptParams, SessionAdoptResult];
};
