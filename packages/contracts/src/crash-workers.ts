/**
 * Contracts for read-only crash-worker inventory (`cleo doctor workers`, T15780).
 *
 * Every dispatched worker gets one row carrying its task, last reported commit
 * SHA, last heartbeat, git remote/worktree state, provider failure kind, and
 * canonical outcome (`done`, `failed`, `lost`, `unknown`) so a resuming lead
 * learns every in-flight worker's state in one read-only call.
 *
 * @packageDocumentation
 * @task T15780
 */

/** Canonical outcome of a dispatched worker at recovery time. */
export type WorkerFlightOutcome = 'done' | 'failed' | 'lost' | 'unknown';

/**
 * Structured provider/runtime failure classification surfaced alongside a
 * `failed` worker outcome (T15780 AC2).
 */
export type ProviderFailureKind =
  | 'usage_limit'
  | 'rate_limit'
  | 'auth_error'
  | 'context_limit'
  | 'overloaded'
  | 'timeout'
  | 'agent_unconfigured'
  | 'runtime_error'
  | 'unknown';

/** How the last unclean stop timestamp was identified. */
export type UncleanStopSource =
  | 'lead-checkpoint'
  | 'orphaned-session'
  | 'crash-resume'
  | 'host-reboot'
  | 'orca-runtime-restart'
  | 'unclosed-worker'
  | 'none';

/** Metadata describing the most recent unclean stop detected in the project. */
export interface CrashWorkersUncleanStop {
  /** Whether an unclean stop was detected. */
  detected: boolean;
  /** ISO-8601 timestamp of the detected unclean stop, or `null` when none was found. */
  at: string | null;
  /** Evidence source that established the unclean stop. */
  source: UncleanStopSource;
  /** Session ID associated with the unclean stop, when known. */
  sessionId: string | null;
  /** Human-readable explanation of how the stop was detected. */
  detail: string | null;
}

/** Git worktree and remote branch evidence observed for one worker. */
export interface CrashWorkerGitState {
  /** Branch associated with the worker or its task, or `null` when none was found. */
  branch: string | null;
  /** Whether the assigned worktree is still checked out, or unknown if unassessed. */
  worktreeState: 'present' | 'gone' | 'unknown';
  /** HEAD of that checkout only, or `null` when unavailable. */
  worktreeHeadSha: string | null;
  /** Full remote ref name (e.g. `refs/remotes/origin/task/T123`), or `null` when unpushed. */
  remoteRef: string | null;
  /** Commit SHA on the remote ref, or `null` when unpushed. */
  remoteSha: string | null;
  /** Number of commits on `remoteRef` ahead of the repository base ref, or `null` when unassessed. */
  commitsAheadOfBase: number | null;
  /**
   * True when the remote branch carries commits ahead of base that were never
   * reported by the worker (no report, or remote SHA differs from `lastReportedSha`).
   */
  pushedWithoutReport: boolean;
}

/** One dispatched worker row returned by `cleo doctor workers`. */
export interface CrashWorkerRow {
  /** Local `tasks_agent_instances.id` of the worker, or `null` for an unbound Orca row. */
  recordId: string | null;
  /** CLEO task ID assigned to the worker, or `null` when unbound. */
  taskId: string | null;
  /** Worker's CLEO session ID, when recorded. */
  sessionId: string | null;
  /** Adapter instance ID, when recorded. */
  instanceId: string | null;
  /** Agent identifier, when recorded. */
  agentId: string | null;
  /** Execution provider/harness (e.g. `claude-code`, `codex`, `opencode`). */
  provider: string;
  /** Orca dispatch ID for external Orca workers, or `null` for native PID workers. */
  dispatchId: string | null;
  /** Worktree path assigned to the worker, or `null` when unknown. */
  worktree: string | null;
  /** ISO-8601 timestamp when the worker was dispatched, or `null` when unknown. */
  startedAt: string | null;
  /** ISO-8601 timestamp when the worker record was closed, or `null` when still open. */
  stoppedAt: string | null;
  /** Last commit SHA explicitly reported by the worker (or its linked PR), or `null`. */
  lastReportedSha: string | null;
  /** Most recent heartbeat ISO-8601 timestamp across worker record, session, and Orca observation. */
  lastHeartbeat: string | null;
  /** Canonical outcome of this worker. */
  outcome: WorkerFlightOutcome;
  /** Human-readable reason explaining `outcome` (always populated for `failed` and `lost`). */
  outcomeReason: string | null;
  /** Structured provider failure kind when `outcome === 'failed'`, else `null`. */
  failureKind: ProviderFailureKind | null;
  /** Concise sanitized provider/runtime error message when `outcome === 'failed'`, else `null`. */
  failureMessage: string | null;
  /** Whether a live terminal or process was verified (`false` when proven gone, `null` when unverifiable). */
  liveTerminal: boolean | null;
  /** Whether this worker was in flight at the detected last unclean stop. */
  inFlightAtStop: boolean;
  /** Observed local worktree and remote git state for this worker's branch. */
  git: CrashWorkerGitState;
}

/** Aggregate counts across the returned worker rows. */
export interface CrashWorkersSummary {
  /** Total worker rows returned in this report. */
  total: number;
  /** Workers with `outcome === 'done'`. */
  done: number;
  /** Workers with `outcome === 'failed'`. */
  failed: number;
  /** Workers with `outcome === 'lost'`. */
  lost: number;
  /** Workers with `outcome === 'unknown'`. */
  unknown: number;
  /** Workers that pushed commits to a remote branch without reporting. */
  pushedWithoutReport: number;
  /** Breakdown of failed workers by {@link ProviderFailureKind}. */
  failureKinds: Partial<Record<ProviderFailureKind, number>>;
}

/** Complete read-only report emitted by `inspectCrashWorkers` and `cleo doctor workers`. */
export interface CrashWorkersReport {
  /** Read-only authority marker (this report mutates no store, session, claim, or runtime). */
  authority: 'read-only';
  /** Whether the report lists only workers in flight at the last unclean stop or all records. */
  scope: 'in-flight-at-unclean-stop' | 'all';
  /** Coverage of evidence sources (`complete` when every probed source responded, else `partial`). */
  coverage: 'complete' | 'partial';
  /** Evidence gaps encountered while probing Orca, git, or worker records. */
  gaps: string[];
  /** Detected last unclean stop in this project. */
  lastUncleanStop: CrashWorkersUncleanStop;
  /** Aggregate counts for {@link workers}. */
  summary: CrashWorkersSummary;
  /** One row per matching dispatched worker. */
  workers: CrashWorkerRow[];
}
