/**
 * `cleo resume` project board contracts (T14919).
 *
 * One call gives a fresh agent, knowing only the project path, every open
 * task grouped by state class, the merge queue, the owner's open questions,
 * stalled background jobs and the agents to respawn, each with the command
 * that continues it.
 *
 * @task T14919
 */

import type { BrainSourceConfidence } from './brain.js';
import type { GoalRunCopy } from './goal.js';
import type { GoalRuntimeCriterion, GoalRuntimeRunStatus } from './goal-runtime.js';
import type {
  SessionBackgroundJobStatus,
  SessionEndResult,
  SessionRegisteredJobs,
} from './operations/session.js';
import type { PlanChange } from './plan.js';
import type { LinkedPr } from './review-verdict.js';
import type { TaskPriority, TaskStatus, TaskType, TaskWaitingOn } from './task.js';
import type { UnownedClaim, UnownedClaimsReport } from './unowned-claims.js';

/**
 * Where an open task stands.
 *
 * - `active`: a live agent claim holds it.
 * - `paused`: a lease lapsed or its session ended. Check ownership before restarting.
 * - `waiting-on-owner`: parked on an open owner question (`cleo ask`).
 * - `blocked`: blocked, or waiting on an unfinished dependency.
 * - `ready`: pending with every dependency done; spawn it.
 * - `proposed`: proposed, not yet accepted as work.
 */
export type ResumeStateClass =
  | 'active'
  | 'paused'
  | 'waiting-on-owner'
  | 'blocked'
  | 'ready'
  | 'proposed';

/** Open tasks per stored waiting-on value (T14921): the count and up to 20 ids each. */
export type ResumeWaitingOnGroups = Record<TaskWaitingOn, { count: number; ids: string[] }>;

/** Count per state class. */
export type ResumeStateCounts = Record<ResumeStateClass, number>;

/** What a page covers of what matched (truthful coverage, keyset paging). */
export interface ResumeCoverage {
  /** Rows that matched in all, before paging. */
  total: number;
  /** Rows in this page. */
  returned: number;
  /** Page size. */
  limit: number;
  /** Whether rows matched past this page. */
  truncated: boolean;
  /**
   * Opaque keyset cursor for the next page, null on the last page.
   * An epic cursor requests only the next epic rollups via `--cursor`.
   */
  nextCursor: string | null;
}

/** The newest gate evidence recorded on a task. */
export interface ResumeEvidence {
  /** The gate it was recorded for (`implemented`, `testsPassed`, ...). */
  gate: string;
  /** When it was captured. */
  capturedAt: string;
  /** Who captured it. */
  capturedBy: string;
  /** Its atoms, one short label each (`commit:abc1234`, `files:3`, `tool:test`). */
  atoms: string[];
}

/** The local worktree checked out for a task. */
export interface ResumeBranch {
  /** Branch name (`task/T123`). */
  branch: string;
  /** The worktree's HEAD commit, when git reported one. */
  head: string | null;
  /** The worktree directory. */
  worktreePath: string;
}

/** One local or remote-tracking ref, repeated for each checkout, or a detached worktree. */
export interface ResumeGitBranch {
  /** Full Git ref, null for detached HEAD. */
  ref: string | null;
  /** Branch without remote prefix, null for detached HEAD. */
  branch: string | null;
  /** Commit at this ref or checkout. */
  head: string | null;
  /** Checkout path, null for a branch without a checkout. */
  worktreePath: string | null;
  /** Changed and untracked files, null without a readable checkout. */
  dirtyFiles: number | null;
  /** Task identified by the registry, branch or checkout directory. */
  taskId: string | null;
  /** Active session with a live claim on the bound task. */
  ownerLive: boolean;
  /** Upstream represented by this local row, when present. */
  upstream: string | null;
  /** Missing Git assessments on this row. Empty when all applicable probes succeeded. */
  unassessed: string[];
  /** Origin tracking ref used for comparison, falling back to origin's default branch. */
  comparisonRef: string | null;
  /** Commits unique to this local head. */
  ahead: number | null;
  /** Commits unique to the comparison ref. */
  behind: number | null;
  /** Open PRs sourced from this branch, with verdicts on the GitHub head. */
  prs: Pick<ResumePr, 'number' | 'headSha' | 'review'>[];
}

/** Git state independent of the task page and session history. */
export interface ResumeGitState {
  /** Page counts and probe completeness. Pass nextCursor as --git-cursor. */
  coverage: ResumeCoverage & {
    /** Page rows with all applicable Git probes complete. */
    assessed: number;
    /** Page rows with missing Git data, plus one when the ref inventory itself could not be read. */
    unassessed: number;
    /** Distinct causes for missing assessments. */
    reasons: string[];
  };
  /** Branches and checkouts on this page, including remote-only refs. */
  branches: ResumeGitBranch[];
  /** Anomalies for this page. Multi-branch tasks appear with their first branch. */
  anomalies: (
    | { kind: 'unbound-branch' | 'merged-undeleted'; ref: string }
    | { kind: 'multi-branch-task'; taskId: string; branches: string[] }
    | { kind: 'ownerless-dirty-worktree'; path: string }
    | { kind: 'closes-mismatch'; pr: number; taskId: string; closes: string[] }
  )[];
}

/** An open PR as the merge train judges it (dry run). */
export interface ResumePr {
  /** PR number. */
  number: number;
  /** Same-repository source branch, when reported by GitHub. */
  headRef?: string;
  /** Tasks named by Closes alone, excluding Refs. */
  closes?: string[];
  /** Head commit judged. */
  headSha: string;
  /** Review state on that head (`ready` or `gaps: ...`); null when not judged. */
  review: string | null;
  /** Merge-train action: `merge` (green and reviewed), `rerun`, `retry` or `skip`. */
  action: string;
  /** Why (CI state, review gaps, holds). */
  reason: string;
  /** Tasks the PR body names on `Closes:`/`Refs:` lines. */
  tasks: string[];
  /** Migrations the PR adds (T14998). */
  migrations?: ResumePrMigration[];
  /** Released migrations the PR edits or deletes; never counted as slots (gate 36 forbids them). */
  migrationEdits?: ResumeMigrationEdit[];
  /** Why this PR's migrations could not be read; the other PRs are still read (T14998). */
  migrationsUnread?: string;
}

/** One migration an open PR adds, read from its diff (T14998). */
export interface ResumePrMigration {
  /** The migrations folder (`drizzle`, `packages/core/migrations/drizzle-tasks`). */
  directory: string;
  /** Journal tag (`0710_add_x`) or migration folder name (`20261215090000_t14921-x`). */
  tag: string;
  /** Journal timestamp (ISO): the journal entry's `when`, or the folder name's timestamp. */
  when: string;
  /** Snapshot id, when the PR carries a snapshot. */
  id: string | null;
  /** Snapshot `prevId`: the migration it chains onto. */
  prevId: string | null;
}

/** A released migration an open PR edits or deletes (T14998). */
export interface ResumeMigrationEdit {
  /** The migrations folder. */
  directory: string;
  /** The migration's tag or folder name. */
  tag: string;
  /** The changed path. */
  path: string;
  /** GitHub change type, lower case (`modified`, `deleted`, `renamed`, ...). */
  change: string;
}

/** The newest migration on the default branch in one migrations folder (T14998). */
export interface ResumeMigrationTip {
  /** The migrations folder. */
  directory: string;
  /** Its newest tag. */
  tag: string;
  /** Its journal timestamp (ISO). */
  when: string;
  /** Its snapshot id, when it has one. */
  id: string | null;
}

/** An open PR's place in a migration chain (T14998). */
export interface ResumeMigrationSlot {
  /** PR number. */
  pr: number;
  /** The migrations folder. */
  directory: string;
  /** The tags the PR adds there, in journal order. */
  tags: string[];
  /** Journal timestamp of its first migration (ISO). */
  when: string;
  /** `prevId` of its first migration. */
  prevId: string | null;
  /** The open PR that must merge first in this folder; null when it goes straight onto the default branch. */
  waitsOn: number | null;
  /** True when its first migration must be re-chained (prevId, slot or timestamp) before it merges. */
  rechain: boolean;
  /** Why: what it chains onto, or what the re-chain must fix. */
  reason: string;
}

/** An open PR without migrations, placed by task depends edges (T14998). */
export interface ResumeMergeStep {
  /** PR number. */
  pr: number;
  /** Open PRs delivering a task one of its tasks depends on. */
  after: number[];
}

/** A depends edge the open PRs cannot order (T14998). */
export interface ResumeMergeGap {
  /** PR number. */
  pr: number;
  /** The PR's task, null when the PR names none. */
  taskId: string | null;
  /** The unfinished dependency no open PR delivers; null when the PR names no task. */
  dependsOn: string | null;
  /** What is missing. */
  reason: string;
}

/** Merge order derived from PR diffs and task depends edges, never written by anyone (T14998). */
export interface ResumeMergeOrder {
  /** PRs that add migrations, in journal timestamp order. */
  migrations: ResumeMigrationSlot[];
  /** PRs without migrations, in task depends order (ties by PR number). */
  others: ResumeMergeStep[];
  /** PRs on or behind a depends cycle, left out of `others`. */
  cycle: number[];
  /** Depends edges no open PR covers, and PRs that name no task. */
  missing: ResumeMergeGap[];
}

/** An open owner question parking a task. */
export interface ResumeOwnerItem {
  /** The question's decision id (answer with `cleo ask answer`). */
  decisionId: string;
  /** The parked task. */
  taskId: string | null;
  /** The question. */
  question: string;
  /** Option labels, as asked. */
  options: string[];
  /** When it was asked. */
  askedAt: string;
}

/** The agent claim on a task. */
export interface ResumeClaim {
  /** Agent id of the holder, when recorded. */
  agentId: string | null;
  /** Session holding the claim. */
  sessionId: string;
  /** When the lease lapses (or lapsed). */
  leaseExpiresAt: string;
  /** Whether the lease is live and its session still active. */
  live: boolean;
}

/**
 * Where an intent line came from (T14997): what agents already write in their
 * normal work, never a handoff written for its own sake.
 *
 * - `note`: the newest task note (`cleo update --note`).
 * - `commit`: the subject of the task branch's head commit.
 * - `pr`: the summary line of a linked PR's body.
 * - `verdict`: the newest review verdict on a linked PR.
 * - `ask`: the open owner question the task is parked on (`cleo ask`).
 * - `decision`: the newest decision linked to the task (`cleo ask answer`, `cleo memory decision-store --linked-task`).
 * - `mbx`: the newest AgentMBX message citing the task, when the caller holds a mailbox.
 */
export type ResumeIntentSource = 'note' | 'commit' | 'pr' | 'verdict' | 'ask' | 'decision' | 'mbx';

/** One intent line: what the task's workers last said, and where (T14997). */
export interface ResumeIntentEntry {
  /** Where it was written. */
  source: ResumeIntentSource;
  /** When it was written (ISO-8601); null when the source records no time. */
  at: string | null;
  /** The line itself, at most 240 characters. */
  text: string;
  /** What to open for the rest: a commit sha, `#<pr>`, a decision, verdict or mbx message id. */
  ref: string | null;
}

/** The latest intent of an in-flight task, drawn from normal work (T14997). */
export interface ResumeIntent {
  /** The newest entry over every source; null when no source said anything. */
  latest: ResumeIntentEntry | null;
  /** The newest entry of each source that said something, newest first. */
  sources: ResumeIntentEntry[];
}

/**
 * What an external wait ends on (T14997): its party and the trigger that ends
 * it, stored on the task (`cleo update --waiting-on --waiting-for --waiting-until`).
 */
export interface ResumeWait {
  /** Who or what the task waits on. */
  on: TaskWaitingOn;
  /** The party or condition that ends the wait (`kimi-dev replies`, `#3199 merged`); null when unset. */
  for: string | null;
  /** When to look again (ISO-8601); null when unset. */
  until: string | null;
  /** True when `until` has passed: the wait is due for a check. */
  due: boolean;
}

/**
 * A decision recorded against a task (T14997): an owner answer (`cleo ask answer`)
 * or a decision stored with `cleo memory decision-store --linked-task`, including
 * owner fences ("do not merge X until Y").
 */
export interface ResumeTaskDecision {
  /** Decision id. */
  id: string;
  /** The decision. */
  decision: string;
  /** Why; null when none was recorded. */
  rationale: string | null;
  /** Who decided (`owner`, `agent`, ...); null when unrecorded. */
  decidedBy: string | null;
  /** Confirmation state (`proposed`, `accepted`, ...); null when unrecorded. */
  state: string | null;
  /** When it was recorded (ISO-8601). */
  at: string;
}

/** One open task on the board. */
export interface ResumeTask {
  /** Task id. */
  id: string;
  /** Title. */
  title: string;
  /** Task type. */
  type: TaskType | null;
  /** Priority. */
  priority: TaskPriority;
  /** Lease-derived task status. Can remain active after its session ends. */
  status: TaskStatus;
  /** Board column, including holder state. Use this when reconciling summary.open. */
  stateClass: ResumeStateClass;
  /** Same reason as the restart preview, including paused rows beyond its limit. */
  pauseReason?: ResumeRespawn['reason'];
  /** Parent task. */
  parentId: string | null;
  /** Nearest epic ancestor. */
  epicId: string | null;
  /** Dependencies not yet done. */
  blockingDependencies: string[];
  /** The stored blocked reason, when blocked. */
  blockedReason: string | null;
  /** True when it waits on an owner answer. */
  waitingOnOwner: boolean;
  /** The owner question it waits on, when known. */
  ownerDecisionId: string | null;
  /** Its stored waiting-on value (owner, person, pr, lab, ci), when set (T14921). */
  waitingOn: TaskWaitingOn | null;
  /** The structured wait with its trigger (T14997); null when the task waits on nothing. */
  wait: ResumeWait | null;
  /**
   * The latest intent drawn from notes, commits, PR bodies, verdicts, asks,
   * decisions and mbx threads (T14997); null for a task not in flight
   * (ready or proposed with no branch, PR or wait).
   */
  intent: ResumeIntent | null;
  /** Decisions linked to the task, newest first, at most 5 (T14997). */
  decisions: ResumeTaskDecision[];
  /** The agent claim, when any. */
  claim: ResumeClaim | null;
  /** Newest gate evidence; null when none was recorded. */
  lastEvidence: ResumeEvidence | null;
  /** Local worktree branch and head, when one exists. */
  branch: ResumeBranch | null;
  /**
   * PRs linked to it (`cleo review link`, T14922), as last read from gh: head, state, CI state
   * and verdicts, each flagged stale when recorded on another head (`staleVerdictCount`).
   */
  linkedPrs: LinkedPr[];
  /** Spawn only for ready work or confirmed ended holders with expired leases. */
  spawn: string | null;
  /** Read the current lease before taking any action on this paused task. */
  checkClaim?: string;
  /** Renew the original holder's lapsed lease without changing authorship. */
  renewClaim?: string;
}

/** Open-work rollup for one epic, with completion over ALL its descendants. */
export interface ResumeEpicRollup {
  /** Epic id. */
  epicId: string;
  /** Epic title. */
  title: string;
  /** Descendants in any status (archived excluded, as the store counts); null when not read. */
  total: number | null;
  /** Finished descendants; null when not read. */
  finished: number | null;
  /** Open tasks under it (nearest epic) per state class. */
  open: ResumeStateCounts;
}

/** The merge queue: open PRs with heads, review and CI state. */
export interface ResumeMergeQueue {
  /** True when merge evaluation ran. A live list can still supply navigation when false. */
  available: boolean;
  /** Whether open heads were read independently of the merge decision. */
  listing?: 'live' | 'cached' | 'unavailable' | 'disabled';
  /** The open PR listing reached its limit and may omit more heads. */
  possiblyTruncated?: boolean;
  /** Why it is unavailable. */
  reason?: string;
  /** Main's latest completed push run. */
  main?: { state: string; sha?: string; reason?: string };
  /** Open PRs, in number order. */
  prs: ResumePr[];
  /** The default branch's newest migration in each folder an open PR adds to (T14998). */
  migrationTips?: ResumeMigrationTip[];
  /** Why no PR's migrations could be read (the PR list or default branch failed); per-PR failures are on each PR (T14998). */
  migrationsUnread?: string;
  /** The derived merge order (T14998). */
  order?: ResumeMergeOrder;
  /** Last complete listing up to seven days old, only on a GitHub outage. Never merge evidence. */
  lastSeen?: {
    /** Always historical, including a previously empty queue. */
    historical: true;
    /** Where the heads came from. */
    source: 'github';
    /** UTC start of the listing read, never renewed by cache hits. */
    observedAt: string;
    /** Previously observed heads without reviews, actions or PR bodies. */
    prs: Array<{
      number: number;
      headSha: string;
      /** Previously observed PR dependencies. Null means incomplete or unknown. */
      waitsOn: number[] | null;
      /** A hold was observed. Absence grants no permission to proceed. */
      held?: true;
    }>;
    /** Previous migration slots and dependency order, or null for incomplete ordering evidence. */
    order: { migrations: number[]; others: number[] } | null;
  };
}

/** A non-terminal background job no live executor holds. */
export interface ResumeBackgroundJob {
  /** Job id. */
  id: string;
  /** Operation (`doctor.knowledge`, ...). */
  operation: string;
  /** Effective status. An expired lease displays as stale. */
  status: string;
  /** Original lifecycle status when different from the effective status. */
  storedStatus?: string;
  /** Ownership at read time (`expired`, `unclaimed`, `legacy-unknown`). */
  ownership: string;
  /** Actor that last claimed it. */
  claimedBy: string | null;
  /** When it started. */
  startedAt: string;
  /** The task its proposal names, when it names one. */
  taskId: string | null;
}

/** A paused claim. An expired lease alone says nothing about process liveness. */
export interface ResumeRespawn {
  /** The task. */
  taskId: string;
  /** The agent that held it. */
  agentId: string | null;
  /** Its session. */
  sessionId: string;
  /** Why the claim is paused. Expiry alone does not prove that the worker stopped. */
  reason: 'lease-expired' | 'session-ended' | 'holder-unverified';
  /** A restart command only when the previous holder is known to have ended. */
  spawn: string | null;
  /** Read-only retry if ownership needs confirmation. */
  checkClaim?: string;
  /** Renew the original holder's lapsed lease without changing authorship. */
  renewClaim?: string;
}

/**
 * The structured continuation a session records when it ends (T14959): what
 * the next agent needs to pick the work up, as lists instead of one free-text
 * note. Every list is trimmed, de-duplicated and bounded when stored; a
 * session that gave none stores `null`.
 */
export interface SessionContinuation {
  /** Work changed in the session (tasks, files, PRs, in plain words). */
  changedWork: string[];
  /** The next concrete actions, in order. */
  nextActions: string[];
  /** What stops progress, and on whom. */
  blockers: string[];
  /** Branches holding the work (`task/T123`). */
  branches: string[];
  /** Worktree paths holding the work. */
  worktrees: string[];
  /** PR heads (`#123@abc1234`). */
  prHeads: string[];
  /** Decision, evidence and doc references (`D123`, `commit:abc1234`, `doc:<slug>`). */
  refs: string[];
}

/** Only a fresh repository read can establish PR state. This never grants authority. */
export type ActionPrStatus = 'unknown' | 'verified-open' | 'merged' | 'closed';

/** One recently ended session, for continuity. */
export interface ResumeSessionNote {
  /** CLEO derived the steps and task status from an automatic closure. */
  generatedContinuation?: true;
  /** Source scope, independent of the session's display key. */
  epicId?: string;
  /** Last focused task, if known. */
  lastTask?: string;
  /** Session id. */
  id: string;
  /** Session name. */
  name: string;
  /** Agent, when recorded. */
  agent: string | null;
  /** When it ended. */
  endedAt: string | null;
  /** Its handoff note, when one was written. */
  note: string | null;
  /** Legacy next action, only when there is no ordered list. */
  nextAction?: string;
  /** Number of matching activity rows represented in this preview. */
  copies?: number;
  /** Anonymous, claim-free activity recovered from the audit log. */
  recoveredActivity?: true;
  /** State of the PR named by the saved continuation, if checked. */
  actionPrStatus?: ActionPrStatus;
  /** Its structured continuation (T14959), when one was recorded. */
  continuation: SessionContinuation | null;
}

/**
 * Why CLEO closed a session nobody ended (T14996): every harness process it
 * recorded is proven gone. Silence alone never closes a session.
 */
export type OrphanCloseReason = 'harness-gone';

/**
 * A session CLEO closed itself because it was orphaned (T14996): a crash or a
 * forgotten `session end` loses nothing. Its continuation is derived from the
 * audit log, its claims, branch commits and linked PRs, never from a note.
 */
export interface ResumeOrphanSession {
  /** The closed session. */
  sessionId: string;
  /** Its name. */
  name: string;
  /** Its agent, when recorded. */
  agent: string | null;
  /** Why it was closed. */
  reason: OrphanCloseReason;
  /** When it started. */
  startedAt: string;
  /** When CLEO closed it. */
  closedAt: string;
  /** Open tasks it held that no session has claimed since: adopt them with {@link adopt}. */
  claims: string[];
  /** What it was doing, derived from audit, claims, commits and PRs, or the steps its own end gave. */
  continuation: SessionContinuation | null;
  /** The one command that claims every task in {@link claims} for the caller. */
  adopt: string;
}

/**
 * Sessions proven gone that still have unfinished tasks to adopt (T15912),
 * whether or not CLEO closed them yet, or whose interrupted end left a note no
 * handoff carries yet (T16480). A live session, or one nothing proves
 * gone, is never listed. Reading this adopts, ends and claims nothing.
 */
export interface ResumeCrashedSessions {
  /** All of them, however many `sessions` shows. Null when the check failed. */
  count: number | null;
  /** Those with a note first, then newest first, cut to what the surface has room for. */
  sessions: {
    sessionId: string;
    /**
     * What its interrupted end was told, marked as recovered with the session and time (T16480).
     * A cut one ends in `…`; `read` prints it whole. `adopt` moves it into a handoff.
     */
    note?: string;
    /** How many STOP or HOLD that note gives, shown or cut. */
    noteHolds?: number;
    /** Unfinished tasks it left. Empty when it left only a note. */
    tasks: string[];
    /** Tasks beyond the ones shown. */
    moreTasks?: number;
    /** The command that claims them for the caller. It checks the session is gone first. */
    adopt?: string;
    /** Instead of `adopt` inside the grace window: how recently it was active, and until when to wait. */
    wait?: string;
    /** Instead of `adopt` when the caller already resolves to this session: continues it. */
    resume?: string;
  }[];
  /** Set while another live session leads: that lead decides who runs these commands. */
  leadDecides?: string;
  /** The read-only command that prints every session and task. */
  read: string;
}

/**
 * Sessions holding unfinished tasks that nothing proves live or gone (T15912),
 * such as a spawned worker that recorded no process. Not a claim that they crashed.
 * One whose process runs although its lease lapsed is here too, as `running` (T16207).
 */
export interface ResumeUnknownHolders {
  /** All of them, however many `holders` shows. */
  count: number;
  /** Tasks with a lapsed lease over all holders, shown below or not (T16207). */
  lapsedTasks?: number;
  /** Lapsed ones first, and of those the ones no other part of the view names. Cut to the room there is. */
  holders: {
    sessionId: string;
    /** When the session was last active (ISO-8601), null when its row is missing. */
    lastActivity: string | null;
    /** Its recorded process still runs. Only its lapsed claims are listed, without a take-over. */
    running?: true;
    tasks: {
      id: string;
      /** When the lease lapsed (ISO-8601), and the read that shows the claim. */
      leaseExpired?: string;
      check?: string;
      /** The audited take-over, present only once the store would allow it. */
      takeOver?: string;
      /** Otherwise when the lease lapses (ISO-8601). */
      leaseUntil?: string;
    }[];
    /** Tasks beyond the ones shown. */
    moreTasks?: number;
  }[];
  /** Set while another live session leads: that lead decides who runs these commands. */
  leadDecides?: string;
  /** The read-only command that prints every holder and task. */
  read: string;
}

/**
 * A session CLEO left open although it looks orphaned (T14996): nothing
 * proves it gone (a binding such as a Claude Code or Codex session id records
 * no process), so it is never closed automatically, as `session end --stale`
 * keeps it. End it with `cleo session end`, or adopt explicitly once it is.
 */
export interface ResumeKeptSession {
  /** The session. */
  sessionId: string;
  /** Why it was kept. */
  reason: 'liveness-unknown';
  /** Open tasks it still holds. */
  claims: string[];
}

/**
 * An orphan close that failed (T14996): its handoff (the derived
 * continuation) or its end could not be written, so the session stays active
 * and keeps its claims; the next reconcile retries.
 */
export interface ResumeFailedClose {
  /** The session. */
  sessionId: string;
  /** Open tasks it still holds. */
  claims: string[];
  /** What failed. */
  message: string;
}

/**
 * What `cleo resume` reconciled before it read the board (T14996): orphaned
 * sessions it closed (and those it kept or failed to close), claims it adopted
 * for the caller (a crashed session of the same harness and worktree), and
 * claims of provably gone agents it released.
 */
export interface ResumeRecovery {
  /** Sessions closed in this call. */
  closed: ResumeOrphanSession[];
  /** Sessions and claim holders left alone: nothing proves them gone. */
  kept: ResumeKeptSession[];
  /** Closes that failed; those sessions keep their claims. */
  failed: ResumeFailedClose[];
  /** The orphan the caller continued and the tasks adopted from it, if any. */
  continued: { sessionId: string; adopted: string[] } | null;
  /** Claims of provably gone agents offline past the threshold, released so the tasks can be spawned again. */
  released: UnownedClaim[];
}

/**
 * What a mutation from an unbound caller did when it started a session
 * implicitly (T14996): the new session, the orphan it continued (same harness
 * and worktree) with the tasks adopted from it, and the orphans it closed.
 */
export interface ImplicitSessionStart {
  /** The session started for the caller. */
  sessionId: string;
  /** The crashed session it continued, or `null`. */
  continuedFrom: string | null;
  /** Tasks adopted from {@link continuedFrom}. */
  adopted: string[];
  /** Orphaned sessions closed on the way. */
  closed: string[];
  /** One line to show once: `resumed orphan X, adopted claims A, B`, else empty. */
  notice: string;
}

/**
 * One workstream's newest handoff inside the {@link ProjectHandoff} (T14958).
 *
 * A scoped session groups by epic. Otherwise the newest handoff for each
 * task keeps its task key. Other attributed sessions on that task and explicit
 * instructions of uncertain authorship can appear under session keys with the
 * same lastTask. Matching agent names do not establish supersession.
 * Sessions without a task also use their own session keys.
 */
export interface ProjectHandoffWorkstream {
  /** CLEO derived the steps and task status from an automatic closure. */
  generatedContinuation?: true;
  /** Historical assignments. Check each task's current status before taking work. */
  claimedTaskIdsAtEnd?: string[];
  /** Retained even when another session holds the epic display key. */
  epicId?: string;
  /** Workstream key: `epic:<id>`, `task:<id>` or `session:<id>`. */
  key: string;
  /** Session that wrote this handoff. */
  sessionId: string;
  /**
   * Agent that wrote it, provenance only: recovery never needs this name, and
   * no workstream belongs to it.
   */
  agent: string | null;
  /** When that session ended. */
  endedAt: string;
  /** Task last focused, when recorded. */
  lastTask: string | null;
  /** Handoff note, when written. */
  note: string | null;
  /** Next action, when written. */
  nextAction: string | null;
  /** Clipping disclosure from the original writer. */
  nextActionTruncation?: SessionEndResult['nextActionTruncation'];
  /** A historical action or continuation never establishes current PR state. */
  actionPrStatus?: ActionPrStatus;
  /** Structured handoff including written blockers, separate from blocked task IDs. */
  continuation?: SessionContinuation;
  /** Number of matching activity rows represented in the compact preview. */
  copies?: number;
  /** Anonymous, claim-free orphan activity inferred from the audit log. Repeated copies may share a preview. */
  recoveredActivity?: true;
  /** Suggested next tasks at the time. */
  nextSuggested: string[];
  /** Tasks with blockers at the time. */
  openBlockers: string[];
  /** Tasks completed in that session. */
  tasksCompleted: string[];
}

/**
 * The project handoff aggregated across sessions (T14958): the newest handoff
 * of every workstream among the recently ended sessions, newest first.
 */
export interface ProjectHandoff {
  /** Workstreams, newest handoff first. */
  workstreams: ProjectHandoffWorkstream[];
  /** Every suggested next task across workstreams, deduplicated, newest first. */
  nextSuggested: string[];
  /** Every open blocker across workstreams, deduplicated. */
  openBlockers: string[];
  /** Ended sessions with a handoff that were read. */
  sessionsRead: number;
  /** Every original row in the inspected window, on explicit full reads only. */
  history?: ProjectHandoffWorkstream[];
  /** Omitted rows by evidence type within the inspected window. */
  cut?: { holds: number; instructions: number; activity: number };
  /** Fetch the unranked history of this window. */
  full?: string;
  /** Sessions replaced within their workstream before applying the return limit. Absent when zero. */
  superseded?: number;
  /** True if older sessions exceed the read window or workstreams exceed the return limit. */
  truncated: boolean;
}

/**
 * Exact evidence for a host to retain with the lead board and its recheck cursor.
 * The continuation stores `{leadHandoff: <this value>}` in a note. Later plain
 * notes never displace it. Only a new checkpoint or `--retire-handoff` does. The other
 * declared root stores `{openPRs: [{number, head, receiptId}, ...]}` with one
 * matching PR. With checkpointPr, the other root instead supplies its current
 * pr.link audit receipt. A later receipt or a changed queue invalidates the
 * checkpoint. These are local observations only. Recheck before use and
 * verify live authority, holds and PR status separately. On a compact read
 * or when a linked checkpoint exceeds the budget, the continuation root
 * can carry noteParts instead of a duplicate note. Its jsonPointer is
 * /handoff/data within the board. The exact note is the prefix followed
 * by JSON.stringify(board.handoff.data) and the suffix.
 * @task T15464
 */
export interface ResumeLeadHandoff {
  /** Declared continuation task, then the distinct queue root. */
  readonly sourceTaskIds: readonly [string, string];
  readonly prNumber: number;
  readonly receiptId: string;
  /** Full Git object ID recorded by both sources. */
  readonly revisionSha: string;
  /**
   * Ordered PR evidence at save time, never approval to act. Declared rows
   * retain the author's order. A live listing is sorted by number and supplies
   * no dispositions. One linked head alone already has its own fields above.
   */
  readonly savedPrQueue?: {
    readonly source: 'declared' | 'listing';
    readonly entries: readonly (readonly [
      number: number,
      head: string,
      disposition: string | null,
    ])[];
  };
  readonly blockers: readonly string[];
  /** Project instruction verbatim, separate from the board navigation command. */
  readonly savedNextAction: string;
  /** Read-only prose separated from a legacy PR instruction after checking the original note. */
  readonly historicalContext?: string;
  /** Subsequent directions, separate from both the action and verified PR evidence. */
  readonly nextQueue?: LeadQueueItem[];
}

/** One subsequent PR mentioned in prose. A reported short head is never a verified revision. */
export interface LeadQueueItem {
  prNumber: number;
  head?: string;
  /** Original entry, including punctuation and conditions. */
  text: string;
}

/** Original direction for inspection only. No inferred PR is authorized by this record. */
export interface AmbiguousDirection {
  /** Verbatim unless clipped, in which case read returns the complete original note. */
  text: string;
  /** The direction exceeded the response budget and only a preview is shown. */
  clipped?: true;
  boundPr: number;
  /** Revision recorded on the checkpoint, even if the live head has moved. */
  boundHead: string;
  namedPrs: number[];
  /** Candidate instruction, never an executable action. */
  actionText?: string;
  queue?: Pick<LeadQueueItem, 'prNumber' | 'head'>[];
  constraints?: string[];
  /** Original note selector when the direction or its derived details did not fit. */
  read?: string;
  /** Omitted while another lead holds the seat. */
  confirmCommand?: string;
  /** Set instead while another lead holds the seat: who can settle this, and how (T15916). */
  settledBy?: string;
}

/**
 * Exact pinned source for a verified checkpoint when repeating its saved queue
 * would displace a root or session hold. In a successful handoff the rest of the
 * note is in handoff.data. A withheld source permits historical evidence only.
 */
export interface ResumeLeadQueueRead {
  /** Number of entries in the pinned queue, including the checkpoint target. */
  count: number;
  /** One-note page of the continuation root at its observed beforeNote. */
  cli: string;
  /** Complete listing in ascending PR number order, with no dispositions. */
  listing?: Record<number, string>;
  /** Unconfirmed text retained for review when another source was withheld. */
  historical?: Pick<ResumeLeadHandoff, 'savedNextAction' | 'blockers'>;
}

/** Evidence for an open project task. No PR, lease or transfer is implied. */
export interface ResumeTaskHandoff extends Pick<ResumeLeadHandoff, 'blockers' | 'savedNextAction'> {
  readonly kind: 'task';
  /** The second source is the target, which need not be a project root. */
  readonly sourceTaskIds: readonly [string, string];
  readonly taskStatus: TaskStatus;
  readonly taskUpdatedAt: string;
}

/** A checked local observation, with the original PR encoding preserved. */
export type ResumeLeadCheckpoint = ResumeLeadHandoff | ResumeTaskHandoff;

/** A saved PR against GitHub now (T15916). Open and still at the saved head are separate facts. */
export interface ResumeSavedPr {
  number: number;
  /** Its state on GitHub now. Says nothing about its revision. */
  onGitHub: 'open' | 'merged' | 'closed' | 'not-open' | 'unknown';
  revision: 'saved-head' | 'moved since the checkpoint' | 'unknown';
  /** The head when the checkpoint was saved. Never evidence of the current one. */
  oldSha: string;
  /** The head now, when it differs. */
  newSha?: string;
  /** The saved action names this PR: recheck it before acting. */
  actionDependsOnIt?: boolean;
}

/** A saved handoff whose evidence no longer matches (T15916). Shown and marked, never verified. */
export interface ResumeSavedHandoff {
  warning: 'Not verified. Recheck before acting.';
  recheck: 'cleo session board --lead --prs';
  savedNextAction?: string;
  blockers?: readonly string[];
  /** Set instead of the action and blockers when the visible saved note already carries them. */
  shownAt?:
    | '/roots/0/note'
    | '/roots/0/history/historicalCheckpoint'
    | '/roots/0/queueRead/historical';
  /** The action's PR, then each other saved PR not at its saved head. */
  prs?: ResumeSavedPr[];
}

/** One task note as the lead resume shows it (T15646). A cut note names the read that returns it whole. */
export interface ResumeLeadNote {
  /** When it was written (ISO-8601); null when the note has no valid stamp. */
  at: string | null;
  /** The note, cut to fit the budget. */
  text: string;
  /** Present when `text` was cut: the command that prints the whole note. */
  read?: string;
}

/** One standing directive (T15642), STOP or HOLD, verbatim (T15646). */
export interface ResumeLeadHold {
  /**
   * Set for a standing directive: the id `cleo session directive retire` takes. When many
   * directives need the room, the other fields and then this one are left out;
   * `cleo session directive list` has them.
   */
  directiveId?: string;
  /** The root task carrying the note, or the one the directive stands on. */
  taskId?: string;
  /** The session that recorded the directive, or the ended session that left a hold no task carries. */
  sessionId?: string;
  /** When it was written (ISO-8601); null when the note has no valid stamp. */
  at?: string | null;
  text: string;
  /** Who saved it, only when that was not the verified lead (T16164). */
  author?: string;
}

/** One registered job in the lead resume (T15643). Every text is one bounded line; a cut one ends in `…`. */
export interface ResumeLeadJob {
  kind?: string;
  owner?: string;
  target?: string;
  status: 'live' | 'gone' | 'unknown';
  /** A live job stops at `status`. */
  id?: string;
  host?: string;
  remoteId?: string;
  needsRearm?: boolean;
  /** Redacted. Never run it when `rearmBytes` is set. */
  rearmCommand?: string;
  /** UTF-8 bytes of the whole command, set when `rearmCommand` shows only its start. */
  rearmBytes?: number;
  holdReason?: string;
}

/** Something the lead resume left out, with the command that lists it (T15646). */
export interface ResumeLeadOmission {
  section:
    | 'holds'
    | 'blockers'
    | 'directives'
    /** Root notes that are neither shown nor a STOP or HOLD. See `warning`. */
    | 'earlierNotes'
    /** STOP and HOLD notes a later valid checkpoint on their own root replaced. */
    | 'retiredHolds'
    | 'tasks'
    | 'prHeads'
    | 'savedPrQueue'
    | 'adoptedClaims'
    | 'releasedClaims'
    /** Blockers ended sessions recorded, which are not STOP or HOLD notes. */
    | 'sessionBlockers'
    /** Ended sessions not checked for a STOP or HOLD. */
    | 'sessions'
    /** Registered jobs. */
    | 'jobs'
    /** Accepted decisions of the roots (T16207). */
    | 'decisions'
    /** Declared roots that supplied no note. */
    | 'rootsWithoutNote';
  /** How many; null when the source could not be read. */
  count: number | null;
  read: string;
  /** What the unread part may contain, when that is unknown. */
  warning?: string;
}

/** Live GitHub rollups for the exact open PR heads. Evidence only, never merge authority. */
export interface ResumeLeadChecks {
  /** Separate project merge policy statuses keyed by PR number. */
  mergeClose?: Record<number, string>;
  /** Merge policy details were withheld to fit the context budget. */
  mergeCloseOmitted?: boolean;
  /** Count of successful current checks. */
  passed: number;
  /** PR numbers with a failure or error. */
  failed: number[];
  /** PR numbers with pending or expected checks. */
  pending: number[];
  /** PR numbers without reliable head-matched evidence. */
  unknown: number[];
}

/** A competing local conversation. Bindings distinguish copies of one session without revealing provider tokens. */
export interface DuplicateSession {
  role: string;
  holder: string;
  duplicate: string;
  holderBinding?: string;
  duplicateBinding?: string;
}

/** Bounded diagnostics for competing role or goal bindings. Only the holder can act. */
export interface DuplicateSessionReport {
  duplicateSessions?: DuplicateSession[];
  moreDuplicates?: { count: number; read: string };
}

/** A saved handoff named beside the one in force (T16164). */
export interface ResumeNamedSave {
  /** Agent and session that saved it, or that none was recorded. */
  author: string;
  at: string | null;
  /** Its action, cut to one line. */
  text: string;
  /** Prints the whole note. */
  read: string;
}

/** Who stands behind the saved handoff in force, and the saves beside it (T16164). */
export interface ResumeHandoffLabels {
  /** The session that saved the handoff in force was not verified as the lead. */
  unverified?: true;
  /**
   * The verified lead's last handoff, which unverified saves replaced. Its `blockers` are
   * unresolved until a verified lead saves. `firstBlockers` quotes the first of them.
   */
  lastVerified?: ResumeNamedSave & { blockers: number; firstBlockers?: string[] };
  /**
   * Newest later save by a session known not to be the lead. It never replaces the handoff.
   * Never follow it unchecked.
   */
  unverifiedSave?: ResumeNamedSave;
}

/**
 * What `cleo resume` leads with when the project's continuation root holds a
 * typed handoff (T15646), from any session, bound or not: the saved action,
 * every STOP and HOLD, the blockers, the checkpoint, the other roots' directives
 * and the open tasks they name, in that order and under `budget.limitBytes`.
 * Nothing is left out without an `omitted` entry. Evidence only: it never grants
 * the lead role.
 */
export interface ResumeLeadView extends DuplicateSessionReport, ResumeHandoffLabels {
  /** Newer notes on the lead focus or tasks cited by the action. Null means coverage is unknown. */
  workNoteCheck?: { newer: number; readFirst?: string; unchecked?: number | null };
  /** Descendants updated since the checkpoint second, newest first. Read the named tasks for evidence only. */
  reviewChildTasks?: { ids: string[]; more?: true } | 'incomplete';
  /** Last local project transfer when space permits. A restore is always unverified here. */
  cloud?: string;
  /** Project evidence only. A running goal does not authorize action. */
  goal?: ResumeGoal;
  /** The project's open plans in spare bytes, when it has any (T16615). */
  plans?: OpenPlans;
  /**
   * First when another session holds the seat or the lead mailbox is unbound.
   * The view is read-only: every command in it is a read, except those under
   * `crashedSessions` and `unknownHolders`, and `newCheckpoint`, which is the lead's. Reclaim guidance does not authorize transfer.
   */
  notice?: string;
  /** Crashed sessions whose unfinished tasks wait to be adopted, whoever leads (T15912). */
  crashedSessions?: ResumeCrashedSessions;
  /** Holders of unfinished tasks whose liveness is unknown (T15912). */
  unknownHolders?: ResumeUnknownHolders;
  /** Unretired holds in `holds` that the saved action does not name: check them first (T15717). */
  holdsCheck?: string;
  /** Every unretired hold in the notes of the lead's tasks: the board's number (T15688). */
  holdsTotal?: number;
  /** Counts the holds on all other tasks. They never change `status` (T15688). */
  outsideHolds?: string;
  /** Holds the saved handoff or a later command retired (T15717). */
  retiredHolds?: ResumeRetiredHolds;
  /** The saved instruction, absent when the text conflicts with the checkpoint target. */
  savedNextAction?: string;
  /** The saved PR merged or closed: which, and the command its lead saves a new checkpoint with. */
  newCheckpoint?: string;
  /** Open decisions across sessions. A failed read has a null count. */
  pendingQuestions?: { count: number | null; read: string };
  /**
   * Up to three current accepted decisions, checkpoint citations and replacements before roots.
   * They use spare bytes only. A failed read has a null count.
   */
  decisions?: {
    count: number | null;
    /** `read` prints a shortened text whole. */
    items: { id: string; text: string; read?: string }[];
    /** Pages all sources, including cited pending, withdrawn and replaced decisions. */
    read?: string;
  };
  /**
   * Owner questions answered and decisions replaced since the save, and any replaced one the
   * saved text cites. At most three rows. A failed read has a null count. A cited row or an
   * owner answer the action does not name leaves the action unconfirmed.
   */
  changedSinceSave?: {
    count: number | null;
    /** Lists the newest decisions with the ones they replaced, when rows are left out. */
    more?: string;
    items: {
      id: string;
      /** The saved action or a blocker names it without its successor, so the action is unconfirmed. */
      cited?: true;
      answer?: string;
      supersededBy?: string;
      /** Text of the successor in force. */
      decision?: string;
      read: string;
    }[];
  };
  /** Context only. The pinned read returns the original, unsplit checkpoint. */
  historicalContext?: { text: string; read: string };
  /** Latest project rule. A null rule needs a fetch. A null preview means the read failed. */
  projectLesson?: ResumeBoard['projectLesson'] | null;
  /**
   * Unanswered unmet verdicts on the live heads of open PRs, one row per PR and task (T16207).
   * Verdicts on an older head do not count. A failed read has a null count.
   */
  unmetVerdicts?: {
    count: number | null;
    items: { pr: number; task: string; acs: string[]; read: string }[];
    /** When some are not in `items`: judges one PR of `rest` on its live head. */
    read?: string;
    /** The PRs without a row, by task and criteria, as in `T5002 AC1,AC2`. */
    rest?: Record<string, number[]>;
  };
  /** PRs of the checkpoint whose live head differs from the recorded one, with both (T16207). */
  movedHeads?: {
    count: number;
    items: { number: number; recorded: string; live: string }[];
    /** When some are not in `items`: prints every live head. */
    read?: string;
    /** What `read` prints, and where the recorded heads are. */
    shows?: string;
    /** The PRs without a row, each with the first 7 digits of its recorded head. */
    rest?: Record<string, string>;
  };
  /** Unverified legacy text, preserved without shortening or executing it. */
  ambiguousDirection?: AmbiguousDirection;
  /** Later PRs in the order the lead named them. */
  nextQueue?: LeadQueueItem[];
  /**
   * `checked`: the saved evidence still matches. `partial`: read the omitted
   * holds or blockers before acting. `superseded`: it is held or
   * could not be matched, and newer notes follow the handoff on its own root. `unconfirmed`: it could not be matched. See `statusReason`.
   */
  status: 'checked' | 'partial' | 'superseded' | 'unconfirmed';
  /** An unconfirmed or superseded action also has omitted holds or blockers. See `omitted`. */
  partial?: true;
  /** Why the action is not `checked`, and how to check it. */
  statusReason?: string;
  /**
   * Every standing directive that is a STOP or HOLD, every such note no later valid typed
   * checkpoint on its own root replaced, those recent ended sessions left, and then the
   * other standing directives. Verbatim, newest first in each group.
   */
  holds: ResumeLeadHold[];
  /** Every saved blocker, verbatim. */
  blockers: readonly string[];
  /** Set only when the action alone exceeds the budget: the command that prints it whole. */
  clipped?: string;
  /** Where the handoff is stored and what it points at. */
  checkpoint: Partial<ResumeCheckpointFreshness> & {
    /** The continuation root holding the handoff. */
    taskId: string;
    /** When it was saved (ISO-8601). */
    savedAt: string | null;
    /** Native tool lifecycle for the last recorded lead. Never approval. */
    ownerWait?: ResumeLeadCheckpointAge['ownerWait'];
    /** The checkpoint PR with its saved head and live state, for a PR handoff. */
    pr?: {
      number: number;
      /** The head when the checkpoint was saved, not necessarily the current one. */
      head: string;
      /** `moved`: open, but no longer at `head`. */
      state: ActionPrStatus | 'moved';
      /** Whether it is still at the saved head. Absent when PRs were not read. */
      revision?: ResumeSavedPr['revision'];
      /** The head now, when it moved. */
      currentHead?: string;
    };
    /** The checkpoint task and its saved status, for a task handoff. */
    task?: { id: string; status: TaskStatus };
  };
  /**
   * Latest note of each other declared root, and of the handoff's own root when it
   * is newer. A note already in `holds` is not repeated. Each root's other notes are
   * counted in `omitted` as `earlierNotes`: any of them may be a standing rule.
   */
  directives: (ResumeLeadNote & { taskId: string })[];
  /** Open tasks named by the action, blockers and directives, in the order named. */
  inFlight: {
    id: string;
    title?: string;
    state: ResumeStateClass;
    /** Agent holding the claim, when recorded. */
    agent?: string;
    note?: ResumeLeadNote;
  }[];
  /** Declared roots that supplied no note, and why. */
  rootsWithoutNote?: {
    taskId: string;
    reason: 'no-notes' | 'unreadable' | 'missing' | 'mismatched' | 'unavailable';
  }[];
  /** Open PRs on GitHub. `heads` holds those that fit; `omitted` counts the rest. */
  prs: {
    state: 'live' | 'unavailable' | 'unchecked';
    open?: number;
    /** A saved CI blocker and fresh evidence for that exact PR revision. Never merge authority. */
    targetCi?: {
      number: number;
      saved: 'pending' | 'failure' | 'none';
      live: 'success' | 'pending' | 'failure' | 'unknown';
      /** GitHub's separate cleo/merge-close status, when observed. */
      mergeClose?: string;
      /** Bounded independent check when evidence for the saved revision is missing. */
      read?: string;
    };
    /** Optional live check results, reduced to counts on a crowded page. Absence is not success. */
    ci?:
      | ResumeLeadChecks
      | {
          passed: number;
          failedCount: number;
          pendingCount: number;
          unknownCount: number;
          mergeCloseOmitted?: boolean;
        }
      | { omitted: true };
    /** Saved dispositions and reviews apply to oldSha alone. No permission to act on newSha. */
    headChanges?: {
      state: 'head-moved';
      scope: 'queue' | 'primary-only';
      fix: string;
      rows: {
        number: number;
        oldSha: string;
        newSha: string;
        historical: {
          disposition?: string;
          verdicts: Pick<LinkedPr['verdicts'][number], 'ac' | 'verdict'>[];
        };
      }[];
    };
    /** The live queue against the saved one. */
    savedQueue?: 'unknown' | 'differs' | 'matches';
    /** Ordered historical evidence from the saved action, never permission to act. */
    savedPrQueue?: ResumeLeadHandoff['savedPrQueue'];
    heads?: { number: number; headRefOid: string }[];
  };
  /** The recorded lead. An observation, never the reader's authority. */
  incumbent: {
    state: string;
    agent?: string;
    host?: string;
    /** Only when `unverified`: AgentMBX lost sight of the holder, who may still run (T16196). */
    reason?: string;
    lastConfirmed?: string | null;
  };
  /** This read never transfers the role. */
  transferAuthorized: false;
  /** Session recovery this call performed, when it changed, kept or failed anything (CLI `cleo resume` only). */
  recovery?: {
    continued?: string;
    adopted: string[];
    closed: number;
    /** Sessions left alone because nothing proves them gone. The full board names them. */
    kept: number;
    released: string[];
    failed: number;
  };
  /**
   * Jobs registered against a task or PR (T15643): gone, then unknown, then live. Rows go
   * after holds, blockers, directives, tasks and a PR head list that fits whole. When that
   * list does not fit, jobs go first and the heads they displace are counted in `omitted`,
   * as are jobs without room.
   * A `notice` withholds every re-arm command. Nothing here runs a command.
   */
  harnessJobs?: { items: ResumeLeadJob[]; cli: string };
  /** Every registered job by state, when some have no row in `harnessJobs` (T16207). Spare bytes only. */
  registeredJobs?: Pick<SessionRegisteredJobs, 'counts' | 'cli'>;
  /**
   * Worker dispatches this project recorded as current; null when unreadable. `read` checks them live.
   * Absent only when none are recorded and a full view needs the room.
   */
  workers?: {
    recorded: number | null;
    read: string;
    /** Local runners may also be registered jobs. Do not add the two counts. */
    governed?: {
      active: number;
      waiting: number;
      historical: number;
      unknown: number;
      unregistered: number;
      gaps?: string[];
    };
  };
  /** Everything that did not fit or was not checked. Absent when the view is whole. */
  omitted?: ResumeLeadOmission[];
  /** Cursor for `more.lead`: that read answers `unchanged` while this evidence stands. Null when it cannot be bound. */
  cursor: string | null;
  /** The full board and the recheck read. A child report gap may replace the latter when cursor is null. */
  more: { lead?: string; board: string };
  /**
   * Measured UTF-8 bytes of this object without `budget`, and the ceiling it was fitted to:
   * 4096, 8192, or 8288 when only the count of jobs left out passes 8192.
   */
  budget: { bytes: number; limitBytes: number };
}

/** A portable project-local reference, without a dependency on the paths package. */
export type ResumeProjectAnchorReference =
  | { readonly kind: 'task' | 'decision'; readonly id: string }
  | { readonly kind: 'document'; readonly slug: string; readonly sha256: string };

/** Current task evidence for a declared anchor, independent of the board's selected page. */
export interface ResumeProjectAnchorTask
  extends Pick<ResumeTask, 'id' | 'title' | 'status' | 'claim' | 'lastEvidence' | 'linkedPrs'> {
  /** The current board classification; null for a terminal task. */
  stateClass: ResumeStateClass | null;
  /** A lease and recorded session state do not prove an actor's process is alive. */
  liveness: 'unknown';
}

/** Current document identity/head metadata; this projection does not read its content. */
export interface ResumeProjectAnchorDocument {
  /** Current slug after resolving any explicit alias. */
  slug: string;
  /** Native identity and current head, null when only legacy metadata exists. */
  docUid: string | null;
  headVersionUid: string | null;
  /** Current metadata hash, compared to the declared pin. */
  sha256: string;
  /** Recorded lifecycle status, without an inferred current operating rule. */
  lifecycleStatus: string | null;
  /** Blob content/integrity is outside this metadata-only projection. */
  contentVerified: false;
}

/** Stored decision provenance only; decision/rationale text is never current operating context here. */
export interface ResumeProjectAnchorDecision {
  /** Project-local decision identifier. */
  id: string;
  /** Stored confidence and outcome, not a new assessment. */
  confidence: 'low' | 'medium' | 'high';
  outcome: 'success' | 'failure' | 'mixed' | 'pending' | null;
  /** Original authority and verification metadata, preserved without promotion. */
  sourceConfidence: BrainSourceConfidence | null;
  verified: boolean;
  decidedBy: 'owner' | 'council' | 'agent';
  confirmationState: 'proposed' | 'accepted' | 'superseded';
  /** Retirement pointers remain visible even when the referenced row exists. */
  invalidAt: string | null;
  supersededBy: string | null;
}

/** One independently resolved reference; existence alone grants no owner authority. */
export interface ResumeProjectAnchorResolution {
  /** The exact reference declared in the manifest. */
  reference: ResumeProjectAnchorReference;
  /** A hash mismatch is distinct from a missing or unreadable reference. */
  status: 'resolved' | 'missing' | 'mismatched' | 'unavailable';
  /** Why this reference could not be resolved as declared. */
  reason?: string;
  /** Bounded metadata for the corresponding reference kind. */
  task?: ResumeProjectAnchorTask;
  document?: ResumeProjectAnchorDocument;
  decision?: ResumeProjectAnchorDecision;
}

/** A HOLD or STOP saved in the lead handoff or written after it. It outranks the saved action. */
export interface ResumeHandoffHold extends ResumeLeadHold {
  /** The open anchor root that carries the note, or the task the saved action is about. */
  taskId: string;
  /** Reads the full note: `cleo show <taskId> --recent-notes 1 --before-note <beforeNote>`. */
  beforeNote: number;
  /** The hold itself, cut like task intent. */
  text: string;
}

/** Holds in or after the saved handoff. `total` also counts those not quoted. */
export interface ResumeLeadHolds {
  total: number;
  /** Newest first. */
  notes: ResumeHandoffHold[];
}

/** Unretired holds the saved action does not name. They may still cover it (T15717). */
export interface ResumeStandingHolds extends ResumeLeadHolds {
  /** What to do before acting, and how to retire one. */
  check: string;
}

/** A STOP or HOLD in a task note that no longer stands, with who wrote and who retired it (T15717). */
export interface ResumeRetiredHold {
  taskId: string;
  /** Reads the full note: `cleo show <taskId> --recent-notes 1 --before-note <beforeNote>`. */
  beforeNote: number;
  /** The hold itself, cut like task intent. */
  text: string;
  /** Who wrote it, or that the store has no author for the note. */
  author: string;
  /** What retired it: a checkpoint note or the retire command, with its author, time and reason. */
  retiredBy: string;
}

/** Holds retired since the saved handoff, or by it. `total` also counts those not quoted (T15717). */
export interface ResumeRetiredHolds {
  total: number;
  /** Newest retirement first. */
  notes: ResumeRetiredHold[];
  /** Lists every one in full. */
  read: string;
}

/** Read declared roots and the possibly unconfirmed incumbent observation without changing sessions or claims. */
export interface ResumeLeadRead {
  /** With `--prs` when the saved handoff never had its PR heads checked. */
  cli: 'cleo session board --lead' | 'cleo session board --lead --prs';
  mcp: 'cleo_session_board';
  params: { lead: true; prs?: true };
}

/** A standing directive of a root task, with what became of it (T15642). */
export interface LeadDirective {
  /** Record id, the handle to replace or retire it. A task note's is `<taskId>#<note number>`. */
  id: string;
  /** The root task it stands on; null for a project-wide directive. */
  taskId: string | null;
  /** The whole instruction, never clipped. */
  text: string;
  /** `superseded` once another directive replaced it, `retired` once it was withdrawn. */
  state: 'current' | 'superseded' | 'retired';
  /** The directive this one replaced. */
  supersedes?: string;
  /** The directives that replaced it. Two devices can each have replaced the same one. */
  supersededBy?: string[];
  /** When it was replaced or retired (ISO-8601). */
  closedAt?: string;
  /** Why it was replaced or retired, when recorded. */
  reason?: string;
  /** Who retired a task note's hold, when recorded (T15688). */
  closedBy?: string;
  /**
   * `session-end` when CLEO captured it from a STOP or HOLD written only at session end.
   * `task-note` when it is read from a STOP or HOLD in a task note and has no row of its own.
   */
  source?: 'session-end' | 'task-note';
  /** Session that wrote it; null when not recorded. */
  sessionId: string | null;
  /** Agent that wrote it; null when not recorded. */
  agent: string | null;
  /** When it was written (ISO-8601). */
  createdAt: string;
}

/** Unretired STOP and HOLD notes on tasks that are not the lead's: closed, moved out of the roots, or below the source only (T15688). */
export interface LeadOutsideHolds {
  /** All of them, the number the lead views give. */
  total: number;
  /** The newest, each whole. */
  holds: (Pick<LeadDirective, 'id' | 'text' | 'sessionId' | 'agent' | 'createdAt'> & {
    /** The task the note is on. */
    taskId: string;
    /** That task's status. */
    taskStatus: string;
    /** The command that retires this hold. */
    retire: string;
  })[];
  /** The ids of all others. `cleo session directive list --task <taskId>` shows their text. */
  more?: string[];
}

/** The standing directives a lead reads first, each whole; what did not fit is counted (T15642). */
export interface ResumeDirectives {
  /**
   * Current directives, each whole: those recorded with the directive command, then STOPs the
   * lead's own sessions left at their end, then those of other sessions (T16129). Oldest first
   * within each; among those of one author group STOPs and HOLDs are kept before the others.
   * When room is short every row loses its source, then its id, before any text is left out.
   */
  current: (Pick<LeadDirective, 'text'> &
    Partial<Pick<LeadDirective, 'id' | 'taskId' | 'supersedes' | 'source' | 'sessionId'>> & {
      /** The lead's own session left it at its end, so it is never cut like those of others. */
      byLead?: true;
    })[];
  /** Present when some current directives did not fit this read: how many, and what lists them. */
  omitted?: {
    holds: number;
    others: number;
    /** How many of `holds` other sessions left at their end. Absent when none. */
    foreign?: number;
    read: 'cleo session board --cursor rules' | 'cleo session directive list';
    /** With holds left out: how many, how many of them other sessions left, and the command. */
    warning?: string;
  };
  /** Directives another one replaced. */
  superseded: number;
  /** Directives withdrawn. */
  retired: number;
  /** Lists every directive with its state, including superseded and retired ones. */
  cli: 'cleo session directive list';
}

/** Project-owned declarations and their sourced current metadata before output budgeting. */
export interface ResumeProjectAnchors {
  /** Every unretired hold in the notes of the lead's tasks, those in `standingHolds` included (T15688). */
  holdsTotal?: number;
  /** Counts the holds on all other tasks. They never change the state of the action (T15688). */
  outsideHolds?: string;
  /** Unretired holds on the lead's tasks that nothing below quotes. Read them before any action (T15717). */
  standingHolds?: ResumeStandingHolds;
  /** Holds the saved handoff or a later command retired (T15717). */
  retiredHolds?: ResumeRetiredHolds;
  /**
   * Tasks whose notes could not all be read, so their holds are unknown (T15688). Of more than
   * four, the first three and how many more: `cleo session directive list` names them all.
   */
  unreadableNotes?: string[];
  /** How many STOPs and HOLDs this read does not show in full, and the read that does (T15916). */
  holdsWarning?: string;
  /** Standing directives, independent of the declaration and of any task note (T15642). */
  directives?: ResumeDirectives;
  /** Optional declaration diagnostics, separate from reference diagnostics. */
  status: 'valid' | 'absent' | 'malformed' | 'unsupported' | 'foreign' | 'unavailable';
  /** Explicit owning root and expected portable identity, never selected from sessions. */
  projectRoot: string;
  expectedProjectId: string | null;
  /** Identity actually read from the manifest, null when it could not be read. */
  projectId: string | null;
  /** Exact manifest source and byte hash; null hash means no readable source. */
  file: string;
  sha256: string | null;
  /** Missing coverage and invalid/unavailable sources remain explicit. */
  reason?: string;
  /** Syntax, existence and stored verification do not assess current owner authority or conflicts. */
  authority: 'unassessed';
  conflicts: 'unassessed';
  /** At most eight roots, read independently of the selected task page. */
  roots: ResumeProjectAnchorResolution[];
  /** Passive project read, including when the continuation contains only historical prose. */
  leadRead?: ResumeLeadRead & {
    /** Discovery alone never delegates the role or verifies a proposed action. */
    transferAuthorized: false;
    actionVerified: false;
  };
  /** Pinned latest nonblank notes on other task roots, in declaration order. No note bodies. */
  rootNotes?: {
    /** Pass each params object directly to this tool. The continuation has its own fetch. */
    mcp: 'cleo_tasks_show';
    /** Older or undated reads left out of a capped briefing. The full view lists them all. */
    omitted?: number;
    items: {
      /** Compare to notePage.total and refresh the board after a concurrent append. */
      total: number;
      /** One-note page ending at the selected position, counting blank entries. */
      params: { taskId: string; recentNotes: 1; beforeNote: number };
      /** Equivalent CLI read, constructed solely from the validated ID and numeric boundary. */
      cli: string;
    }[];
  };
  /** Explicit index, continuation and source; absent declarations invent none. */
  index?: ResumeProjectAnchorResolution;
  continuation?: ResumeProjectAnchorResolution & {
    /** Latest nonblank task note, bounded like task intent. A lead for recovery, not verified evidence. */
    latestNote?: ResumeIntentEntry &
      ResumeHandoffLabels & {
        /** Declared roots with strictly later stamped notes, in declaration order.
         * Review them before acting. This is not a supersession or authority decision.
         * For an unstructured continuation, text then points to the passive read. */
        newerRootTaskIds?: readonly string[];
        /** A truncated or ambiguous action stays unknown. */
        actionPrStatus?: ActionPrStatus;
        /** Live comparison of the typed handoff when the action is PR-bound. */
        checkpoint?: ResumeCheckpointFreshness;
        /** Unverified, never clipped. Use the lead read for holds that exceed the preview budget. */
        reportedBlockers?: readonly string[];
        /** `drifted` means the evidence behind the saved handoff in text changed. Verify before acting.
         * `held` means a HOLD or STOP outranks it. Never follow the saved action.
         * `partial` means a hold stands that it does not name: read `standingHolds` first. */
        handoffState?: 'current' | 'drifted' | 'held' | 'partial';
        /** Which saved source changed, when that is known (T15916). */
        driftCause?: string;
        /** The saved PR merged or closed: which, and the command its lead saves a new checkpoint with. */
        newCheckpoint?: string;
        /** Later holds, newest first. Only a new handoff or an explicit retirement clears them. */
        holds?: ResumeLeadHolds;
        /** Newest of the notes after the saved handoff in text, without saves beside it. They can add holds. */
        laterNote?: { count: number; at: string | null; text: string };
        /** Passive verification of a structured checkpoint. A preview never grants authority. */
        lead?: ResumeLeadRead;
        /** Read the same note after an append. Refresh the board if notePage.total has changed. */
        fetch: {
          /** History length when the preview was read, including blank entries. */
          total: number;
          /** One-note task page with the full text and history cursor. */
          cli: string;
          /** Equivalent local MCP tool and arguments. */
          mcp: string;
        };
      };
  };
  source?: ResumeProjectAnchorResolution;
}

/** Compact durable recovery facts shown without expanding the normal board to its full checkpoint. */
export interface ResumeLeadCheckpointRecovery {
  /** Exact read for every saved field and per-section expansion commands. */
  read: 'cleo session board --lead --crash-checkpoint';
  /**
   * Current saved intent, absent when only the automatic seed has run. When the
   * lead board already shows it, `shownAt` points there instead of repeating it.
   */
  intent:
    | { savedNextAction: string; blockers: string[] }
    | { shownAt: '/handoff/data' | '/roots' }
    | null;
  /** First three saved entries in each section. */
  tasks: string[];
  prs: number[];
  workers: string[];
  jobs: string[];
  mail: { id: string; from: string; subject: string }[];
  openPrHeads: { number: number; headRefOid: string }[];
  /** Number of saved entries before this preview's three-item cap. */
  available: {
    tasks: number;
    prs: number;
    workers: number;
    jobs: number;
    mail: number;
    openPrHeads: number;
  };
  /** Entries omitted when the durable snapshot was fitted to its byte budget. */
  omitted: {
    tasks: number;
    /** How many of the omitted `tasks` the lead itself claimed. */
    ownTasks?: number;
    prs: number;
    workers: number;
    jobs: number;
    mail: number;
    openPrHeads: number;
  };
}

/** Live drift from the saved PR revisions. A skipped or incomplete check cannot prove freshness. */
export interface ResumeCheckpointFreshness {
  /** A waiting instruction or changes confined to incidental listing rows. Never transfer authority. */
  actionState?: 'waiting' | 'unrelated-head-moved';
  /** Confirmed changes take precedence over gaps in the remaining evidence. */
  freshness: 'fresh' | 'aging' | 'stale' | 'unknown';
  /** PR numbers grouped by the change since the checkpoint, without the recovery preview cap. */
  prChanges?: { merged?: number[]; closed?: number[]; headMoved?: number[]; unknown?: number[] };
  /** Merged PRs targeting the default branch strictly after the checkpoint. Null when unavailable. */
  mergesToMainSince?: number | null;
}

/** Last-checkpoint timing shown on resume surfaces; it never grants lead authority. */
export interface ResumeLeadCheckpointAge extends ResumeCheckpointFreshness {
  /** ISO time of the last local checkpoint. Null for derived work with no save. */
  at: string | null;
  /** Whole minutes since the local checkpoint. Null when none was saved. */
  minutes: number | null;
  /** Human-readable checkpoint age. */
  text: string;
  /** ISO time of the last successful external-fact refresh. */
  externalAt: string | null;
  /** Whole minutes since the external-fact refresh. */
  externalMinutes: number | null;
  /** Human-readable external-fact age. */
  externalText: string | null;
  /** A tool returning says nothing about approval. No observer means unknown. */
  ownerWait?:
    | { state: 'unknown'; read?: 'cleo session board --lead --crash-checkpoint' }
    | {
        state: 'unknown';
        reason: 'unverified-start';
        provider: string;
        sessionId: string;
        since: string;
        read?: 'cleo session board --lead --crash-checkpoint';
      }
    | { state: 'pending'; provider: string; sessionId: string; since: string; count: number }
    | { state: 'interrupted'; provider: string; sessionId: string; since: string }
    | {
        state: 'returned' | 'interrupted' | 'failed';
        provider: string;
        sessionId: string;
        at: string;
      };
  /** Seat transfer that made the current holder, when one happened. */
  transfer?: { from: string; to: string; reason: 'session-ended' | 'process-dead'; at: string };
  /** Bounded saved intent and recovery-item preview; only its read when the board has no room. */
  recovery: ResumeLeadCheckpointRecovery | Pick<ResumeLeadCheckpointRecovery, 'read'>;
}

/** The command that shows a goal in full. The list also has the goals set in a harness itself. */
export type ResumeGoalRead = 'cleo goal status' | 'cleo goal status --open';

/**
 * State of the current goal. `files-missing`: only the stored copy is left, so no state of
 * the run is live. `not-driven`: the run is open, but its harness has no Stop hook that
 * continues it (T16655). `unrecognized`: this CLEO does not know the state; the line names it.
 */
export type ResumeGoalState =
  | Exclude<GoalRuntimeRunStatus, 'none'>
  | 'files-missing'
  | 'not-driven'
  | 'unrecognized';

/**
 * The project's current goal, whichever harness set it: the open one this session holds, else
 * the open one the owner set last, else the last finished run. A goal stays current until it is met, ended or replaced, also when
 * its run is used up. Proof counts cover goal criteria, not linked tasks.
 */
export type ResumeGoal =
  | { status: 'none' }
  | {
      status: 'unknown';
      state?: string;
      read: ResumeGoalRead;
    }
  | {
      /** The goal where its facts found no room: its real state, and `line` names it. */
      status: ResumeGoalState;
      /** The open goal in one line. It is never left out, however crowded the view is. */
      line?: string;
      read: ResumeGoalRead;
    }
  | {
      status: ResumeGoalState;
      /** `latest-open`: the goal is open and nobody drives it. */
      selection?: 'latest-live' | 'latest-open' | 'latest-finished';
      /** The goal's id. */
      goal: string;
      /**
       * Title, id, counts, holder or why nobody drives it, the command that goes on, and
       * the other open goals by id as far as they fit, with their number and the command that
       * lists them. Absent for a goal that is over.
       */
      line?: string;
      /** Next action the holder recorded. Left out when a later edit of the plan replaced it. */
      step?: string;
      /**
       * The plan was edited after the run started: go on with its `next` (T16617). Where it, `from`
       * or `became` finds no room here, `line` says it.
       */
      planChange?: Pick<PlanChange, 'plan' | 'to' | 'next'>;
      /** The owner's whole text of a goal set in a harness itself, or nothing (T16652). */
      text?: string;
      /** What a goal set in Codex may use and has used (T16652). */
      usage?: GoalRunCopy['usage'];
      /** Goals its criteria came from by a split or combine (T16624). */
      from?: readonly string[];
      /** Goals its criteria moved to. */
      became?: readonly string[];
      runId: string;
      proven: number;
      total: number;
      counts: Record<string, number>;
      /** All criterion IDs and their states, or omitted as a unit. Match runId on the full read. */
      byCriterion?: Record<string, string>;
      updatedAt: number;
      /** Set when a running goal had no finished turn for 30 minutes: since when (epoch ms). */
      stalledSince?: number;
      /** First unproven criterion to inspect. Read the full status for long statements and holds. */
      next?: Pick<GoalRuntimeCriterion, 'id' | 'status'> & { statement?: string };
      read: ResumeGoalRead;
    };

/**
 * The open plans of a project or of one task, one line each (T16615). They use
 * room no goal, hold or action needs, so `lines` can be shorter than `count`.
 */
export interface OpenPlans {
  /** Open plans in all. Null when they could not be read. */
  count: number | null;
  /** How many of them wait for the owner. Null when that could not be read. */
  waitingOnOwner: number | null;
  /** What goes on with the plan of the first line. Without it no goal or step is known. */
  current?: CurrentPlanWork;
  /**
   * Title, owner task, state and the command that opens it. Those whose task has an open goal
   * first, then those waiting for the owner.
   */
  lines: string[];
  /** The command that lists every plan. */
  read: string;
}

/** The goal that carries a plan and the one next step, one line each (T16683). */
export interface CurrentPlanWork {
  /**
   * The goal, its state, its project when it is another one, and the command to continue. Only an
   * answer that stays on this computer names a goal of another project.
   */
  goal?: string;
  /** The step, then where it comes from: the last save, or the first open criterion. */
  next?: string;
}

/**
 * The compact board summary `cleo briefing` and `cleo session start` carry by
 * default: whole-store counts, the work to pick up and checkpoint drift when available.
 */
export interface ResumeSummary {
  /** Project evidence only, even when another harness started the run. */
  goal?: ResumeGoal;
  /** The project's open plans, when it has any (T16615). */
  plans?: OpenPlans;
  /** Last durable lead checkpoint age and bounded recovery preview, when one exists. */
  leadCheckpoint?: ResumeLeadCheckpointAge;
  /** Registered process state and intentional restart holds, when present. */
  registeredJobs?: SessionRegisteredJobs;
  /** Crashed sessions whose unfinished tasks wait to be adopted, when any (T15912). */
  crashedSessions?: ResumeCrashedSessions;
  /** Holders of unfinished tasks whose liveness is unknown (T15912). */
  unknownHolders?: ResumeUnknownHolders;
  /** Portable roots/index/continuation and source diagnostics, independent of recent sessions. */
  projectAnchors: ResumeProjectAnchors;
  /** Every task by lease-derived status (archived included), uncapped. */
  totals: Partial<Record<TaskStatus, number>> & { all: number };
  /** Every open task per state class, uncapped. */
  open: ResumeStateCounts;
  /** Restartable tasks among the first 20 paused claims. */
  respawn: string[];
  /** Partial or uncertain ownership. Check current leases before taking over. */
  claimChecks?: {
    reason: 'deadline' | 'failed' | 'unverified';
    commands: string[];
  };
  /**
   * Open tasks grouped by their stored waiting-on value (T14921): every value
   * with its count and up to 20 ids in board order.
   */
  waitingOn: ResumeWaitingOnGroups;
  /** Tasks waiting on an owner answer, up to 20. */
  waitingOnOwner: string[];
  /** Ready tasks, highest priority first, up to 10. */
  ready: string[];
  /** The command that prints the whole board. */
  next: string;
}

/** A board section cut to a few rows so a default page fits its token ceiling (T14994). */
export interface ResumeSectionCap {
  /** Rows the section holds in all. */
  total: number;
  /** Rows on this board. */
  returned: number;
  /** True when rows were left out. */
  truncated: boolean;
  /** How to fetch the full section or continue a paged section. */
  full: string;
}

/**
 * How a board fit the `cleo resume` token ceiling (T14994). Over the ceiling,
 * trailing sections are withheld (never `tasks` or `warnings`) and named.
 */
export interface ResumeBudgetFit {
  /** The board; when truncated, `_truncatedFields` names the withheld sections and `_withheld` their sizes. */
  board: Partial<ResumeBoard> & {
    _truncated?: true;
    _truncatedFields?: string[];
    _withheld?: Record<string, number>;
  };
  /** The ceiling, in tokens. */
  budget: number;
  /** Estimated tokens of `board` as returned. */
  estimatedTokens: number;
  /** False only when even withholding every optional section could not fit. */
  withinBudget: boolean;
  /** True when sections were withheld. */
  truncated: boolean;
}

/** A reference within the same returned board. The fragment starts at the board, inside data. */
export interface ResumeBoardReference {
  /** RFC 6901 fragment. Every target remains inline on this fitted page. */
  readonly $ref:
    | '#/projectHandoff/openBlockers'
    | `#/continuity/${number}/note`
    | `#/tasks/items/${number}/intent/sources/0`;
}

/** Opt-in wire projection of a fitted page. The default board remains fully inline. */
export interface CompactResumeBudgetFit extends Omit<ResumeBudgetFit, 'board'> {
  /** Resolve references only at workstream.note, workstream.openBlockers and task.intent.latest. */
  board: Omit<ResumeBudgetFit['board'], 'projectHandoff' | 'tasks'> & {
    projectHandoff?: Omit<ProjectHandoff, 'workstreams'> & {
      workstreams: Array<
        Omit<ProjectHandoffWorkstream, 'openBlockers' | 'note'> & {
          note: ProjectHandoffWorkstream['note'] | ResumeBoardReference;
          openBlockers: string[] | ResumeBoardReference;
        }
      >;
    };
    tasks?: Omit<ResumeBoard['tasks'], 'items'> & {
      items: Array<
        Omit<ResumeTask, 'intent'> & {
          intent:
            | (Omit<ResumeIntent, 'latest'> & {
                latest: ResumeIntent['latest'] | ResumeBoardReference;
              })
            | null;
        }
      >;
    };
  };
}

/** Targeted registrations, gone first then newest first within each group. Commands are inert operator guidance. */
export interface ResumeHarnessJobs {
  /** An unreadable registry cannot establish that there is no work to recover. */
  available: boolean;
  /** Complete rows only. A held job never includes a re-arm command. */
  items: Array<
    Pick<SessionBackgroundJobStatus, 'id' | 'kind' | 'owner' | 'target' | 'remoteId' | 'host'> & {
      status: 'live' | 'gone' | 'unknown';
      needsRearm: boolean;
      rearmCommand?: string;
      holdReason?: string;
    }
  >;
  /** Number of rows outside the view's byte budget. */
  omitted: number;
  /** Fetch all registrations, including omitted rows. */
  cli: string;
}

/** `cleo resume`: the whole project board. */
export interface ResumeBoard extends DuplicateSessionReport {
  /** When it was computed. */
  generatedAt: string;
  /** First page only. Latest current project lesson, for review alongside the cited evidence. */
  projectLesson?: {
    id: string;
    /** A legacy title that cannot be shown intact requires a fetch. */
    rule: string | null;
    _next: { fetch: string };
  };
  /** First page only. Up to two project decisions and two lessons linked to the task or its epic. */
  taskMemory?: {
    taskId: string;
    matches: Array<{
      id: string;
      type: 'decision' | 'lesson';
      /** Long or multiline text requires a fetch to avoid clipping a condition. */
      title: string | null;
      proposed: boolean;
      superseded: boolean;
      _next: { fetch: string };
    }>;
  };
  /** Whole-board counts. */
  summary: ResumeSummary;
  /** Jobs explicitly registered against a PR or task. */
  harnessJobs?: ResumeHarnessJobs;
  /** First page only. A missing probe never implies an empty inbox or a vacant lead seat. */
  mail?: {
    /** Project member work, with separate private counts when available. */
    backlog:
      | {
          state: 'unknown';
          reason: 'unbound' | 'unavailable' | 'timeout' | 'invalid' | 'project-mismatch';
        }
      | {
          state: 'available';
          deliveries: number;
          messages: number;
          urgent: number;
          unknownScope: number;
          /** Pending digest watermark coverage, visible only to a held lead. */
          digestCovered: number | null;
          /** Null for an older AgentMBX or a caller outside the held lead scope. */
          lead: {
            /** Unopened original office mail. */
            officeUnread: number;
            /** Unopened forwarded or transferred office copies. */
            forwardedUnread: number;
            /** Unresolved member deliveries to confirmed offline recipients, including opened mail. */
            stranded: number;
            /** Urgent subset of stranded deliveries. */
            strandedUrgent: number;
            /** Deliveries with uncertain or unchecked holders. Stranded counts are lower bounds. */
            unknownHolder: number;
          } | null;
        };
    /** Read-only next steps for the current identity. */
    cli: string;
    mcp: string;
    order: readonly string[];
  };
  /** Open tasks, grouped by state class in this order, paged. */
  tasks: { coverage: ResumeCoverage; items: ResumeTask[] };
  /** Epic rollups, most open work first. Follow coverage.nextCursor independently of tasks. */
  epics: { coverage: ResumeCoverage; items: ResumeEpicRollup[] };
  /** Project-wide Git inventory; an unreadable inventory shows as unassessed with its reason. */
  git: ResumeGitState;
  /** Open PRs with heads, review and CI state. */
  mergeQueue: ResumeMergeQueue;
  /** Open owner questions. */
  ownerInput: ResumeOwnerItem[];
  /** Preserve the recovery command if the budget cuts ownerInput. */
  pendingQuestions?: ResumeLeadView['pendingQuestions'];
  /** Preview of jobs needing inspection. Expired leases are counted in sections.backgroundJobs. */
  backgroundJobs: ResumeBackgroundJob[];
  /**
   * Registered session jobs whose process is gone and restart is not on hold,
   * each with its restart hint; `nonDurable` flags a job whose script lives in
   * a session scratchpad or temp directory (T14996).
   */
  stoppedJobs: SessionBackgroundJobStatus[];
  /**
   * Sessions CLEO closed as orphaned whose claimed tasks nobody took since,
   * each with its derived continuation and one adopt command (T14996).
   */
  orphans: ResumeOrphanSession[];
  /** What this call reconciled before reading, when asked to (`cleo resume`, T14996). */
  recovery?: ResumeRecovery;
  /** Paused claims to inspect, capped (see `sections.respawn`). */
  respawn: ResumeRespawn[];
  /** Offline claims. Reassignment is preview-only if any holder is unverified. */
  unowned: Omit<UnownedClaimsReport, 'items'> & {
    items: Array<Omit<UnownedClaim, 'spawn'> & Pick<ResumeTask, 'spawn' | 'checkClaim'>>;
  };
  /** `cleo orchestrate spawn` commands: respawns first, then ready work. */
  spawnCommands: string[];
  /** Recently ended sessions, newest first. */
  continuity: ResumeSessionNote[];
  /** The project handoff aggregated across sessions (T14958); workstreams capped. */
  projectHandoff: ProjectHandoff;
  /** Sections cut to a few rows: each one's total and the command that lists it all (T14994). */
  sections: Record<'epics' | 'respawn' | 'unowned' | 'projectHandoff', ResumeSectionCap> & {
    /** Present for nonempty reads. The detail page also includes all expired jobs. */
    backgroundJobs?: ResumeSectionCap & {
      /** Jobs with expired ownership, excluded from the preview. */
      stale: number;
      /** Shared operation when every expired job has the same operation. */
      staleOperation?: string;
      /** Local read-only MCP equivalent of the full CLI view. */
      mcp: string;
    };
  };
  /** Sources that could not be read; the rest of the board still stands. */
  warnings: string[];
}
