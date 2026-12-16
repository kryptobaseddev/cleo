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

import type { LinkedPr } from './review-verdict.js';
import type { TaskPriority, TaskStatus, TaskType, TaskWaitingOn } from './task.js';
import type { UnownedClaimsReport } from './unowned-claims.js';

/**
 * Where an open task stands.
 *
 * - `active`: a live agent claim holds it.
 * - `paused`: an agent claimed it and left (lease lapsed or session ended); respawn it.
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
   * Opaque keyset cursor of the next page (pass it back as `--cursor`); null on the last page,
   * and on a list that is not paged (epic rollups: `truncated` then says more exist).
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

/** An open PR as the merge train judges it (dry run). */
export interface ResumePr {
  /** PR number. */
  number: number;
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
  /** Stored (derived) status. */
  status: TaskStatus;
  /** Its state class. */
  stateClass: ResumeStateClass;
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
  /** `cleo orchestrate spawn <id>` for ready and paused work; null otherwise. */
  spawn: string | null;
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
  /** False when it was not read (`--no-prs`, briefing) or GitHub failed. */
  available: boolean;
  /** Why it is unavailable. */
  reason?: string;
  /** Main's latest completed push run. */
  main?: { state: string; sha?: string; reason?: string };
  /** Open PRs, in number order. */
  prs: ResumePr[];
}

/** A non-terminal background job no live executor holds. */
export interface ResumeBackgroundJob {
  /** Job id. */
  id: string;
  /** Operation (`doctor.knowledge`, ...). */
  operation: string;
  /** Lifecycle status. */
  status: string;
  /** Ownership at read time (`expired`, `unclaimed`, `legacy-unknown`). */
  ownership: string;
  /** Actor that last claimed it. */
  claimedBy: string | null;
  /** When it started. */
  startedAt: string;
  /** The task its proposal names, when it names one. */
  taskId: string | null;
}

/** An agent to respawn: claimed work whose agent is gone. */
export interface ResumeRespawn {
  /** The task. */
  taskId: string;
  /** The agent that held it. */
  agentId: string | null;
  /** Its session. */
  sessionId: string;
  /** Why it is not live. */
  reason: 'lease-expired' | 'session-ended';
  /** The command that respawns it. */
  spawn: string;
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

/** One recently ended session, for continuity. */
export interface ResumeSessionNote {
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
  /** Its structured continuation (T14959), when one was recorded. */
  continuation: SessionContinuation | null;
}

/**
 * One workstream's newest handoff inside the {@link ProjectHandoff} (T14958).
 *
 * A workstream is the epic a scoped session worked under, else the task its
 * handoff last focused, else the session alone. Only a newer handoff on the
 * same workstream replaces it, so ending a small worker never hides another.
 */
export interface ProjectHandoffWorkstream {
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
  /** True when older ended sessions exist past the read window. */
  truncated: boolean;
}

/**
 * The compact board summary `cleo briefing` and `cleo session start` carry by
 * default: whole-store counts and the work to pick up, no PR reads.
 */
export interface ResumeSummary {
  /** Every task in the store per stored status (archived included), uncapped. */
  totals: Partial<Record<TaskStatus, number>> & { all: number };
  /** Every open task per state class, uncapped. */
  open: ResumeStateCounts;
  /** Paused tasks whose agent is gone (respawn them), up to 20. */
  respawn: string[];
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

/** `cleo resume`: the whole project board. */
export interface ResumeBoard {
  /** When it was computed. */
  generatedAt: string;
  /** Whole-board counts. */
  summary: ResumeSummary;
  /** Open tasks, grouped by state class in this order, paged. */
  tasks: { coverage: ResumeCoverage; items: ResumeTask[] };
  /** Epic rollups, most open work first, paged. */
  epics: { coverage: ResumeCoverage; items: ResumeEpicRollup[] };
  /** Open PRs with heads, review and CI state. */
  mergeQueue: ResumeMergeQueue;
  /** Open owner questions. */
  ownerInput: ResumeOwnerItem[];
  /** Background jobs to restart. */
  backgroundJobs: ResumeBackgroundJob[];
  /** Agents to respawn. */
  respawn: ResumeRespawn[];
  /**
   * Claims whose agent has been offline past the threshold (T14926): release
   * them all with `unowned.reassign`, then spawn each task again.
   */
  unowned: UnownedClaimsReport;
  /** `cleo orchestrate spawn` commands: respawns first, then ready work. */
  spawnCommands: string[];
  /** Recently ended sessions, newest first. */
  continuity: ResumeSessionNote[];
  /** The project handoff aggregated across sessions (T14958). */
  projectHandoff: ProjectHandoff;
  /** Sources that could not be read; the rest of the board still stands. */
  warnings: string[];
}
