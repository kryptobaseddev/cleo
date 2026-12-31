/**
 * Session type definitions for CLEO V2.
 *
 * Plain TypeScript interfaces derived from the Drizzle/Zod schemas
 * in src/store/validation-schemas.ts. Contracts must not depend on Zod/Drizzle.
 *
 * @epic T4454
 */

import type { GoalHarnessHook } from './goal-contract.js';
import type { ResumeSavedStates } from './saved-state.js';
import type { SessionStatus } from './status-registry.js';

export type { SessionStatus };

/** Session scope JSON blob shape. */
export interface SessionScope {
  /** Scope type (e.g. `"global"`, `"epic"`, `"task"`, `"custom"`). */
  type: string;
  /**
   * Epic ID when scope type is `"epic"`.
   * @defaultValue undefined
   */
  epicId?: string;
  /**
   * Root task ID when scope is narrowed to a subtree.
   * @defaultValue undefined
   */
  rootTaskId?: string;
  /**
   * Whether to include descendant tasks of the root task.
   * @defaultValue undefined
   */
  includeDescendants?: boolean;
  /**
   * Phase slug to filter tasks by.
   * @defaultValue undefined
   */
  phaseFilter?: string | null;
  /**
   * Label filter to narrow the scope to specific labels.
   * @defaultValue undefined
   */
  labelFilter?: string[] | null;
  /**
   * Maximum hierarchy depth to include.
   * @defaultValue undefined
   */
  maxDepth?: number | null;
  /**
   * Explicit task IDs to include regardless of other filters.
   * @defaultValue undefined
   */
  explicitTaskIds?: string[] | null;
  /**
   * Task IDs to exclude from the scope.
   * @defaultValue undefined
   */
  excludeTaskIds?: string[] | null;
  /**
   * Task IDs computed from the scope definition at resolution time.
   * @defaultValue undefined
   */
  computedTaskIds?: string[];
  /**
   * ISO 8601 timestamp of when computed task IDs were last resolved.
   * @defaultValue undefined
   */
  computedAt?: string;
}

/** Session statistics. */
export interface SessionStats {
  /** Status/show only. Older or pruned task events may be missing. Zero does not prove inactivity. */
  taskCountCoverage?: 'lower-bound' | 'unavailable';
  /** Assignments (including lapsed leases) observed in the transaction that ended this session. Historical only. */
  claimsAtEnd?: { endedAt: string; taskIds: string[] };
  /** Number of tasks completed during this session. */
  tasksCompleted: number;
  /** Number of new tasks created during this session. */
  tasksCreated: number;
  /** Number of task updates performed during this session. */
  tasksUpdated: number;
  /** Number of times the focus task was changed. */
  focusChanges: number;
  /** Total minutes the session was in active status. */
  totalActiveMinutes: number;
  /** Number of times the session was suspended and resumed. */
  suspendCount: number;
}

/** Active task work state within a session. */
export interface SessionTaskWork {
  /** ID of the task currently being worked on, or `null` if none. */
  taskId: string | null;
  /** ISO 8601 timestamp of when the current task was set, or `null`. */
  setAt: string | null;
}

/** Session domain type — plain interface aligned with Drizzle sessions table. */
export interface Session {
  /** Unique session identifier (e.g. `"ses_20260401..."`) . */
  id: string;
  /** Human-readable session name. */
  name: string;
  /** Current session lifecycle status. */
  status: SessionStatus;
  /** Scope definition controlling which tasks are visible. */
  scope: SessionScope;
  /** Active task work state within the session. */
  taskWork: SessionTaskWork;
  /** ISO 8601 timestamp of when the session started. */
  startedAt: string;
  /** ISO 8601 timestamp of when the session ended. @defaultValue undefined */
  endedAt?: string;
  /** Agent identifier that owns this session. @defaultValue undefined */
  agent?: string;
  /** Timestamped notes appended during the session. @defaultValue undefined */
  notes?: string[];
  /** IDs of tasks completed during this session. @defaultValue undefined */
  tasksCompleted?: string[];
  /** IDs of tasks created during this session. @defaultValue undefined */
  tasksCreated?: string[];
  /** Serialized handoff JSON for session continuity. @defaultValue undefined */
  handoffJson?: string | null;
  /** ID of the session that preceded this one. @defaultValue undefined */
  previousSessionId?: string | null;
  /** ID of the session that follows this one. @defaultValue undefined */
  nextSessionId?: string | null;
  /**
   * ID of the fork-tree PARENT session that spawned this one (T11639).
   *
   * Sourced from `CLEO_PARENT_SESSION_ID` (stamped by the supervisor — T11629).
   * Distinct from {@link Session.previousSessionId} (the linear resume chain):
   * `parentSessionId` is the orchestrator→worker spawn edge. NULL/undefined for a
   * root session with no spawning parent. `cleo session start` also records the live
   * session that owns the caller's harness here, or the session's OWN id when that
   * lookup failed: its parent is unknown, so it is never treated as a root (T15649).
   *
   * @defaultValue undefined
   */
  parentSessionId?: string | null;
  /**
   * ID of the orchestrator session that SPAWNED this one, recorded by the
   * spawn itself (T12502). Unlike {@link Session.parentSessionId}, which a
   * process declares for itself at `session start`, only the spawn writes
   * this edge, so the task-claim chokepoint trusts it to let a spawn family
   * pass a live lease between its members. Read-only on the session record:
   * the whole-row session upsert never writes it.
   *
   * @defaultValue undefined
   */
  spawnedBySessionId?: string | null;
  /** Provider-specific agent identifier string. @defaultValue undefined */
  agentIdentifier?: string | null;
  /** ISO 8601 timestamp of when the handoff was consumed. @defaultValue undefined */
  handoffConsumedAt?: string | null;
  /** Agent that consumed the handoff. @defaultValue undefined */
  handoffConsumedBy?: string | null;
  /** Serialized debrief JSON from session end. @defaultValue undefined */
  debriefJson?: string | null;
  /** Aggregate session statistics. @defaultValue undefined */
  stats?: SessionStats;
  /** Number of times this session has been resumed. @defaultValue undefined */
  resumeCount?: number;
  /** Whether this session is in grade/evaluation mode. @defaultValue undefined */
  gradeMode?: boolean;
  /** ID of the provider adapter used for this session. @defaultValue undefined */
  providerId?: string | null;
  /**
   * Human-readable agent handle for multi-agent isolation (T9975).
   *
   * Set via `cleo session start --agent <handle>`. Allows concurrent agent
   * sessions to be distinguished in `cleo session list --all` and enables
   * `cleo briefing` env-precedence detection when `CLEO_SESSION_ID` is set.
   *
   * @defaultValue undefined
   */
  agentHandle?: string | null;
  /**
   * Denormalised scope type ("global" | "epic") for fast index queries (T9975).
   *
   * Derived from `scope.type` at session creation; cached in the DB column
   * `scope_kind` to avoid JSON parsing in hot paths.
   *
   * @defaultValue undefined
   */
  scopeKind?: string | null;
  /**
   * Denormalised scope target ID (e.g. "T9964") for epic sessions (T9975).
   *
   * Derived from `scope.epicId` / `scope.rootTaskId` at session creation.
   * NULL for global sessions.
   *
   * @defaultValue undefined
   */
  scopeId?: string | null;
  /**
   * ISO 8601 timestamp of the last mutation on this session (T9975).
   *
   * Updated on session start, task focus change, and task completion.
   * Used by the idle auto-end lifecycle hook and `cleo session list --all`.
   *
   * @defaultValue undefined
   */
  lastActivity?: string | null;
  /**
   * CLEO-INJECTION protocol version this session acknowledged (T14327).
   *
   * Recorded when the session runs `cleo briefing`: the `Version:` of the
   * installed global `CLEO-INJECTION.md` template. NULL until then, so a
   * session that never read the briefing shows none. Written only by
   * `setSessionInjectionVersion`; a whole-session upsert never touches it.
   *
   * @defaultValue undefined
   */
  injectionVersion?: string | null;
}

/**
 * Result of a session start operation.
 *
 * The `sessionId` field is a convenience alias for `session.id`,
 * provided for consumers that expect it at the top level of the result.
 */
export interface SessionStartResult {
  /** The newly created or resumed session. */
  session: Session;
  /** Convenience alias for `session.id`. */
  sessionId: string;
}

/**
 * Store-safety warnings `session start` returns beside the new session
 * (T14549): for example, git tracks `.cleo` runtime files, with the fix.
 * Absent when there is nothing to warn about.
 */
export interface SessionStartWarnings {
  /** One line per finding, each naming the files and the fix. */
  storeSafetyWarnings?: string[];
  /** What the starting agent saved last, in one line (T16577). `cleo resume` prints it whole. */
  savedStates?: ResumeSavedStates;
  /** With an open goal: whether the program that continues it is in place in this harness (T16655). */
  goalDriver?: GoalHarnessHook;
}

/**
 * SessionView — typed wrapper over Session[] with collection helpers.
 *
 * Provides discoverable query methods for common session lookups.
 * Does NOT change the DataAccessor interface — consumers create views from Session[].
 *
 * @remarks
 * SessionView is a read-only collection wrapper that provides convenience
 * methods for filtering, searching, and sorting sessions. It does not own
 * the data and performs no mutations on the underlying array.
 */
export class SessionView {
  private readonly _sessions: Session[];

  constructor(sessions: Session[]) {
    this._sessions = sessions;
  }

  /** Create a SessionView from a Session array. */
  static from(sessions: Session[]): SessionView {
    return new SessionView(sessions);
  }

  /** All sessions in the view (readonly). */
  get all(): readonly Session[] {
    return this._sessions;
  }

  /** Number of sessions. */
  get length(): number {
    return this._sessions.length;
  }

  /**
   * First `active` session in THIS collection — a scan over the rows the
   * caller loaded, NOT the caller's own session (T12500). With several agents
   * active it names an arbitrary one of them.
   *
   * @deprecated For "my session" use `resolveBoundSession` (mutations) or
   *   `resolveSessionForRead` (reads, labels an unbound guess).
   */
  findActive(): Session | undefined {
    return this._sessions.find((s) => s.status === 'active'); // get-active-session-allowed: collection scan over caller-supplied rows, not identity (T12500)
  }

  /** Find a session by ID. */
  findById(id: string): Session | undefined {
    return this._sessions.find((s) => s.id === id);
  }

  /** Filter sessions by one or more statuses. */
  filterByStatus(...statuses: SessionStatus[]): Session[] {
    return this._sessions.filter((s) => (statuses as string[]).includes(s.status));
  }

  /** Find sessions matching a scope type and optional rootTaskId. */
  findByScope(type: string, rootTaskId?: string): Session[] {
    return this._sessions.filter((s) => {
      if (s.scope?.type !== type) return false;
      if (rootTaskId && s.scope?.rootTaskId !== rootTaskId) return false;
      return true;
    });
  }

  /** Sort sessions by a date field. Returns a new array (does not mutate). */
  sortByDate(field: 'startedAt' | 'endedAt', descending = true): Session[] {
    return [...this._sessions].sort((a, b) => {
      const aDate = new Date(a[field] || '').getTime();
      const bDate = new Date(b[field] || '').getTime();
      return descending ? bDate - aDate : aDate - bDate;
    });
  }

  /** Get the most recently started session. */
  mostRecent(): Session | undefined {
    if (this._sessions.length === 0) return undefined;
    return this.sortByDate('startedAt', true)[0];
  }

  /** Convert back to a plain Session array (shallow copy). */
  toArray(): Session[] {
    return [...this._sessions];
  }

  /** Support for-of iteration. */
  [Symbol.iterator](): Iterator<Session> {
    return this._sessions[Symbol.iterator]();
  }
}
