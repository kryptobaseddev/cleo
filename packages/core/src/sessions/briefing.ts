/**
 * Session briefing computation.
 *
 * Aggregates session-start context from multiple sources for quick agent
 * orientation. This is the READ side of the handoff/briefing pair.
 *
 * Data sources:
 * - Last session handoff (session.handoff)
 * - Current focus (tasks.current)
 * - Top-N next tasks (tasks.next leverage-scored)
 * - Open bugs (tasks with origin:bug-report or label:bug)
 * - Blocked tasks (tasks.blockers)
 * - Active epics status (tasks.tree filtered)
 * - Pipeline stage data (from T4912)
 * - Docs context (task-attached references, ADR registrations, llmtxt summaries)
 *
 * @task T4916
 * @epic T4914
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AttachmentMetadata,
  BrainCompactHit,
  BriefingFieldContract,
  ContractViolation,
  GlobalInstructionRefreshReport,
  KnowledgeCoverage,
  KnowledgeHealth,
  KnowledgeHealthSummary,
  KnowledgeReplacement,
  ProjectHandoff,
  ResumeBoard,
  ResumeSavedStates,
  ResumeSummary,
  RetrievalBundle,
  SessionBriefingShowParams,
  Task,
} from '@cleocode/contracts';
import type { WorktreeRecoverySummary } from '@cleocode/contracts/doctor.js';
import { computeProjectHash, getCleoStateDir, MERGE_SWEEP_STATE_FILE } from '@cleocode/paths';
import { listKnowledgeRepairReceipts, runKnowledgeDoctor } from '../doctor/knowledge.js';
import {
  compactKnowledgeCorrections,
  compactKnowledgeCoverage,
  compactKnowledgeHealth,
} from '../doctor/knowledge-summary.js';
import type { LessonEntry } from '../memory/lessons.js';
import type { SessionMemoryContext } from '../memory/session-memory.js';
import { assessKnowledgeCoverage } from '../nexus/knowledge.js';
import type { MbxStuckAgent } from '../orchestrate/agentmbx.js';
import { pushWarning } from '../output.js';
import { resolveCleoDir } from '../paths.js';
import { truncateString } from '../render/helpers.js';
import { atomicWrite, safeReadFile } from '../store/atomic.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { failOnLeaseRefusal } from '../store/writer-lease.js';
import {
  getReadinessDependencyBlockers,
  loadReadinessDependencyLookup,
} from '../tasks/dependency-check.js';
import type { AnsweredOwnerQuestion, OpenOwnerQuestion } from '../tasks/owner-ask.js';
import {
  loadOpenScopeTasks,
  OPEN_SCOPE_TASK_CAP,
  rankReadyTasks,
  resolveRankingPhase,
} from '../tasks/task-next.js';
import type { BriefingRecoverySection } from './briefing-recovery.js';
import {
  readLiveFocus,
  resolveFocusSessionId,
  type StaleFocusPointer,
  staleFocusPointer,
  staleFocusWarning,
} from './focus-state-store.js';
import {
  getLastHandoff,
  getProjectHandoff,
  type HandoffData,
  type HandoffWindow,
  readHandoffWindow,
} from './handoff.js';
import type { TaskWorkStateExt } from './types.js';

/**
 * Task summary for briefing output.
 */
export interface BriefingTask {
  id: string;
  title: string;
  leverage: number;
  score: number;
}

/**
 * Bug summary for briefing output.
 */
export interface BriefingBug {
  id: string;
  title: string;
  priority: string;
}

/**
 * Blocked task summary for briefing output.
 */
export interface BriefingBlockedTask {
  id: string;
  title: string;
  blockedBy: string[];
}

/**
 * Active epic summary for briefing output.
 */
export interface BriefingEpic {
  id: string;
  title: string;
  completionPercent: number;
}

/**
 * Urgent task summary for briefing output (T9905).
 *
 * One entry per task that matches the unified urgency predicate:
 *
 *   `priority IN ('critical','high') OR severity IN ('P0','P1')`
 *
 * `priority` is always populated; `severity` is included only when the task
 * row sets it (null otherwise). Sorted by axis class (P0 wins over critical
 * wins over P1 wins over high) so the most-urgent row surfaces first.
 *
 * @task T9905
 */
export interface BriefingUrgentTask {
  id: string;
  title: string;
  priority: string;
  severity?: string | null;
}

/**
 * Pipeline stage data for briefing output.
 */
export interface PipelineStageInfo {
  currentStage: string;
  stageStatus: string;
}

/**
 * A single document reference entry for briefing output.
 *
 * Represents one attachment associated with a task: a file path, URL,
 * blob, or generated llms.txt summary that is surfaced in the briefing
 * so new orchestrator runs have immediate access to rationale and references.
 */
export interface BriefingDocRef {
  /** ID of the task that owns this attachment. */
  taskId: string;
  /** Attachment identifier (UUID-like string). */
  attachmentId: string;
  /** Attachment kind (local-file, url, blob, llms-txt, llmtxt-doc). */
  kind: string;
  /** Optional human-readable description of the attachment. */
  description?: string;
  /** Optional labels for categorisation (e.g. ["adr", "spec"]). */
  labels?: string[];
  /** ISO 8601 creation timestamp. */
  createdAt: string;
  /**
   * Human-readable kebab-case slug for this attachment (when set).
   * Only entries with a slug are surfaced in the default briefing diet;
   * entries without a slug are dropped as they cannot be fetched by name.
   *
   * @task T9964
   */
  slug?: string;
  /**
   * Document type classification (e.g. "adr", "spec", "handoff", "research").
   * Set when the attachment was created with an explicit type annotation.
   *
   * @task T9964
   */
  type?: string;
  /**
   * Slug of the superseded doc this entry stands in for: the task owns that
   * doc, but the briefing names the current one at the end of its
   * supersession chain instead (T14110).
   */
  replaces?: string;
  /** Slug of the removed doc that had replaced this one, so no doc is current (T16409). */
  successorRemoved?: string;
  /** True when this doc is superseded and no doc is current in its place (T16409). */
  noCurrentDoc?: true;
}

/**
 * Docs context for briefing output — the third pillar (state + rationale + references).
 *
 * Contains task-attached document references for the active task and any
 * in-scope tasks that have attachments. Surfaced so `cleo briefing` IS the
 * complete knowledge surface: a new orchestrator run gets state (tasks),
 * rationale (brain memory), and references (docs) in a single call.
 */
export interface BriefingDocsContext {
  /** Document references for the currently focused task. */
  currentTaskDocs: BriefingDocRef[];
  /** Document references for in-scope tasks with at least one attachment. */
  relatedDocs: BriefingDocRef[];
  /** Total number of document references surfaced. */
  totalDocs: number;
}

/** One row of the briefing lessons index (T13949). */
export interface BriefingLesson {
  /** Observation id. */
  id: string;
  /** The one-line rule. */
  rule: string;
  /** Store holding the lesson. */
  scope: 'project' | 'global';
  /** Creation time. */
  date: string;
  /** Progressive disclosure: fetch the why. */
  _next: { fetch: string };
}

/**
 * Last session info with handoff data.
 */
export interface LastSessionInfo {
  endedAt: string;
  duration: number;
  handoff: HandoffData;
  /** Handoff content records a previous session and is not current authority. */
  authority?: 'historical';
  /**
   * Live status of each `handoff.nextSuggested` id, read now rather than when
   * the handoff was written: a done, cancelled, archived or missing id is
   * `stale` and is not current advice (T12660).
   */
  nextSuggestedLive?: Array<{ id: string; status: string; stale: boolean }>;
}

/**
 * Currently active task info.
 */
export interface CurrentTaskInfo {
  id: string;
  title: string;
  status: string;
  blockedBy?: string[];
}

/** Notes an agent left on the caller's own open session: a record, not an instruction (T16411). */
export interface BriefingSessionNotes {
  /** Read as `lastSession` is: what was written then, not current authority. */
  authority: 'historical';
  writtenBy: 'agent';
  /** Oldest first. A shortened note ends in `…`. */
  notes: string[];
  /** The command that prints every note in full, when one is shortened or left out. */
  read?: string;
}

/**
 * Session briefing result.
 */
export interface SessionBriefing {
  /**
   * `true` when the caller is NOT bound to a session and the session context
   * shown is only the newest active row — possibly another agent's (T12500).
   * Set by `sessionBriefing`; omitted when the caller is bound.
   */
  unbound?: true;
  /**
   * Automatic refresh of the global provider instruction files (T12378):
   * stale embedded deliveries are regenerated before the agent reads them.
   * Set by `sessionBriefing` / `sessionStart`; absent from `computeBriefing`.
   */
  instructionDelivery?: GlobalInstructionRefreshReport;
  /** Graph coverage is independent of task state and memory authority. */
  knowledgeCoverage?: KnowledgeCoverage;
  /**
   * Bounded automatic maintenance and repair matrix for the calling agent.
   * Its coverage is not repeated: `coverageRef` points at `knowledgeCoverage`
   * (T12522).
   */
  knowledgeHealth?: KnowledgeHealthSummary;
  /** Accepted, currently eligible decisions, separate from historical handoffs. */
  currentGuidance?: BrainCompactHit[];
  /** The newest routine choices agents made themselves (`cleo ask --decide`, T16550), never the owner's. */
  agentDecisions?: BrainCompactHit[];
  /**
   * The curated lessons index (T13949, D11181): current one-line rules from the
   * project and main brains, newest first. The why is one `fetch` away.
   */
  lessons?: BriefingLesson[];
  /** Receipt-backed corrections presented separately from immutable historical handoffs. */
  corrections?: KnowledgeReplacement[];
  lastSession: LastSessionInfo | null;
  /** Owner questions still open, each parking its task (`cleo ask`, T14302). */
  openQuestions?: OpenOwnerQuestion[];
  /** Owner answers recorded since the last session ended (T14302). */
  answeredQuestions?: AnsweredOwnerQuestion[];
  /**
   * The whole project board in brief (T14919): every task counted per status
   * and every open task per state class, uncapped, with the work to respawn,
   * answer or start. `cleo resume` prints the board itself. Absent only when
   * the store could not be read (a warning says so).
   */
  resume?: ResumeSummary;
  /** What the caller saved last, in one line, and how many other texts there are (T16577). */
  savedStates?: ResumeSavedStates;
  /** Checkout counts on the first briefing after an interrupted session. */
  worktreeRecovery?: WorktreeRecoverySummary;
  /**
   * Project agents with unacked mail and prolonged inactivity while held,
   * or explicit untaken work after a wake, including idle holders (T14956).
   * A `W_STUCK_AGENTS` line in `warnings` names them.
   */
  stuckAgents?: MbxStuckAgent[];
  /**
   * Open tasks claimed by an agent offline past the threshold (T14926). A
   * `W_UNOWNED_CLAIMS` line in `warnings` names them and the one command
   * (`cleo unclaim --unowned`) that releases them for reassignment.
   */
  unownedClaims?: ResumeBoard['unowned'];
  /**
   * The project handoff aggregated across sessions (T14958): the newest
   * handoff of every workstream, so ending a small worker never replaces the
   * main map. `lastSession` stays the single newest handoff in scope. Absent
   * when no ended session carries a handoff or the store could not be read.
   */
  projectHandoff?: ProjectHandoff;
  currentTask: CurrentTaskInfo | null;
  /** The newest notes on the caller's own open session (T16411); absent without any. */
  sessionNotes?: BriefingSessionNotes;
  nextTasks: BriefingTask[];
  openBugs: BriefingBug[];
  blockedTasks: BriefingBlockedTask[];
  activeEpics: BriefingEpic[];
  /**
   * Tasks matching the unified urgency predicate (T9905):
   *   `priority IN ('critical','high') OR severity IN ('P0','P1')`.
   *
   * Always present (empty array when nothing is urgent). Surfaces both
   * urgency axes in one section so a fresh orchestrator session sees
   * urgent work without scanning openBugs + nextTasks separately.
   *
   * @task T9905
   */
  urgentTasks: BriefingUrgentTask[];
  pipelineStage?: PipelineStageInfo;
  warnings?: string[];
  /**
   * Present when an open-task read hit {@link OPEN_SCOPE_TASK_CAP} (T14682):
   * the cap and how many open tasks the scope (and, for a scoped briefing, the
   * store) holds. Tasks past the cap are not listed; a `W_TASKS_CAPPED` warning
   * says so in `warnings` and in the envelope.
   */
  taskCap?: { cap: number; scopeTotal: number; globalTotal?: number };
  /**
   * The focus pointer, when it names a done, cancelled, archived or missing
   * task (T12684). `currentTask` is then null; the envelope carries a
   * `W_STALE_FOCUS` warning.
   */
  staleFocus?: StaleFocusPointer;
  /** Brain memory context -- decisions/patterns/observations relevant to this scope. */
  memoryContext?: SessionMemoryContext;
  /**
   * Brief codebase map (`cleo map --brief`): exported names per folder, so
   * reuse needs no search. Present only when `lean.map` is on (T13666);
   * a one-line no-index notice when the project has no code index.
   */
  codebaseMap?: string;
  /**
   * PSYCHE Wave 4 multi-pass retrieval bundle.
   *
   * Contains cold (user profile), warm (peer memory), and hot (session state)
   * context assembled by `buildRetrievalBundle` from `brain-retrieval.ts`.
   * Present when the active session and peer ID are resolvable; omitted
   * (undefined) when retrieval fails or is disabled.
   *
   * Consumers may use `bundle` instead of — or in addition to — `memoryContext`
   * for richer structured context. The existing `memoryContext` field is preserved
   * for backward compatibility.
   *
   * @task T1091
   * @epic T1083
   */
  bundle?: RetrievalBundle;
  /**
   * Docs context — the third briefing pillar (references).
   *
   * Surfaces task-attached document references (ADR registrations, llmtxt
   * summaries, URL refs, local files) so `cleo briefing` delivers the complete
   * knowledge surface in one call: state + rationale + references.
   *
   * Present when at least one in-scope task has an attachment; omitted
   * (undefined) when the attachment store is unavailable or no attachments exist.
   *
   * @task T1616
   * @epic T1611
   */
  docsContext?: BriefingDocsContext;
  /**
   * Owner authority failure state (T15381), or `unknown` when git history could
   * not be checked within the briefing budget (T15476). `fail` is present only when the project's
   * owner key differs from tracked `.cleo/owner-settings.json` on the default
   * branch, is unconfirmed after a password-free reset, or is tampered.
   * Absent when no owner is enrolled or the enrolled key is confirmed and
   * matches the default branch.
   */
  ownerAuthority?: {
    status: 'fail' | 'unknown';
    reason: 'unconfirmed' | 'tampered' | 'history-unproven';
    message: string;
    fingerprint?: string;
    defaultBranchRef?: string;
    defaultBranchFingerprint?: string;
  };
  /**
   * Contract violations detected during briefing computation (T1905 / BBTT-W1-3).
   *
   * Present when a `BriefingFieldContract` is evaluated and at least one violation
   * is found. Consumers can inspect violations directly; `cleo briefing --strict`
   * exits non-zero when this array is non-empty.
   */
  contractViolations?: ContractViolation[];
}

/**
 * Options for computing session briefing.
 */
/** @deprecated Use SessionBriefingShowParams from @cleocode/contracts. */
export type BriefingOptions = SessionBriefingShowParams;

/** Run Git probes only for a new interruption. A normal briefing leaves no receipt. */
async function recoveryInventory(root: string, accessor: DataAccessor, window?: HandoffWindow) {
  const { hostBackgroundJobProbe } = await import('./background-jobs.js');
  const { sessionLastSeenMs, listSessionBindingKeys, sessionsHeldByBindings } = await import(
    '../store/session-store.js'
  );
  const { bindingProcess } = await import('./terminal-identity.js');
  const { probePidLiveness } = await import('../store/pid-alive.js');
  const { resolveStoreOwnerRoot } = await import('../project-scope.js');
  const owner = resolveStoreOwnerRoot(root);
  const receipt = join(getCleoStateDir(), 'worktree-recovery', computeProjectHash(owner));
  const seen = Number(await safeReadFile(receipt).catch(() => null)) || 0;
  const boot = hostBackgroundJobProbe.bootAtMs();
  const active = await accessor.loadSessions({ status: 'active', newestStarted: {}, lean: true });
  const [crash] = await accessor.queryAuditLog({ actions: ['session_crash_resumed'], limit: 1 });
  const [retired] = await accessor.loadSessions({
    status: 'orphaned',
    newestEnded: { limit: 1 },
    lean: true,
  });
  let latest = Math.max(
    Date.parse(crash?.timestamp ?? '') || 0,
    Date.parse(retired?.endedAt ?? '') || 0,
  );
  for (const { handoff, session } of window?.rows ?? []) {
    if (handoff && 'orphan' in handoff && handoff.orphan && session.endedAt) {
      // T16277: an orphan with a recovered note ends when the note was given, before it was closed.
      const { closedAt }: { closedAt?: string } = handoff.orphan;
      latest = Math.max(latest, Date.parse(session.endedAt) || 0, Date.parse(closedAt ?? '') || 0);
    }
  }
  const current = [];
  for (const session of active) {
    const at = sessionLastSeenMs(session);
    if (boot !== null && at < boot) latest = Math.max(latest, at);
    else if (at > seen) current.push(session.id);
  }
  // Before resume closes an orphan, require process evidence. Unknown or live bindings keep it.
  const keys = await listSessionBindingKeys(current, root);
  const held = await sessionsHeldByBindings(
    current,
    root,
    (key) => {
      const proc = bindingProcess(key);
      return !proc || probePidLiveness(proc.pid) !== 'gone';
    },
    { judgeWorktreeByProcess: true },
  );
  for (const session of active) {
    if (!held.has(session.id) && keys.get(session.id)?.some((k) => bindingProcess(k.key))) {
      latest = Math.max(latest, sessionLastSeenMs(session));
    }
  }
  if (latest <= seen) return;
  const { auditWorktrees } = await import('../doctor/worktrees.js');
  const { summary } = await auditWorktrees(owner);
  // A failed receipt may repeat the notice, but must never hide recovery evidence.
  await atomicWrite(receipt, String(latest)).catch(() => undefined);
  return summary;
}

/**
 * Compute the complete session briefing.
 * Normalized Core signature: (projectRoot, params) → Result.
 * Aggregates data from all 6+ sources.
 * @throws {LeaseUnavailableError} When a store lease holder kept a section from
 *   being read: a briefing without its decisions or owner questions is no briefing (T15932).
 * @task T1450
 */
export async function computeBriefing(
  projectRoot: string,
  params: SessionBriefingShowParams = {},
): Promise<SessionBriefing> {
  return failOnLeaseRefusal(() => composeBriefing(projectRoot, params));
}

/** Build every briefing section; each reports its own failure as a warning. */
async function composeBriefing(
  projectRoot: string,
  params: SessionBriefingShowParams,
): Promise<SessionBriefing> {
  // T15476: these two only wait on subprocesses, so they overlap the store reads
  // below. Each is awaited, and its failure handled, where its section is built.
  const stuckProbe = import('./resume-intent.js').then((m) => m.briefingStuckAgents(projectRoot));
  stuckProbe.catch(() => undefined);
  const ownerAnchor = hasPotentialOwnerAnchor(projectRoot);
  ownerAnchor.catch(() => undefined);

  const accessor = await getTaskAccessor(projectRoot);
  // Determine scope
  const scopeFilter = await parseScope(params.scope, accessor);
  const scopeRoot = scopeFilter?.type === 'epic' ? scopeFilter.epicId : undefined;

  // T14453 · T14682: only the open tasks, as capped summary rows (the shared
  // read the session end handoff uses). Every section below reports open work;
  // what it needs from finished tasks (dependency status, epic completion,
  // docs scope, handoff suggestions) is read by id, by subtree or as a count.
  // A scoped briefing reads its scope rooted, so the cap applies within the
  // scope; ranking leverage still counts open dependents store-wide, as the
  // session end handoff does, so the global open list joins the population.
  const scoped = await loadOpenScopeTasks(
    accessor,
    scopeRoot ? { type: 'epic', epicId: scopeRoot } : undefined,
  );
  const global = scopeRoot ? await loadOpenScopeTasks(accessor, undefined) : scoped;
  const tasks = scoped.tasks;
  const population = scopeRoot ? unionById(scoped.tasks, global.tasks) : tasks;
  // T11345 — read the PER-SESSION focus_state for the briefing's session.
  // Precedence: an explicitly named params.activeSessionId → THE focus-key
  // rule (T12501: the caller's bound session; the legacy key only when
  // unbound). This scopes the "current task" line to the CALLER's agent.
  const focusSessionId = params.activeSessionId ?? (await resolveFocusSessionId(projectRoot));
  // T12684: the one validating focus reader — a pointer to a finished task
  // (archived included, which the task listing below omits) comes back stale.
  // Build task map for quick lookups
  const taskMap = new Map(population.map((task) => [task.id, task]));
  // T12698: reuse the loaded task map — only an unlisted (archived) pointer
  // costs a lookup.
  const liveFocus = await readLiveFocus(accessor, focusSessionId, taskMap);
  const focus = (
    liveFocus.state ? { ...liveFocus.state, currentTask: liveFocus.currentTask } : undefined
  ) as TaskWorkStateExt | undefined;
  // T14682: the focused task is read by id whatever the cap, so a focus past
  // it is still the current task (and its dependencies are still assessed).
  const focusId = focus?.currentTask;
  if (focusId && !taskMap.has(focusId)) {
    for (const task of (await accessor.queryTasks({ ids: [focusId], summary: true })).tasks)
      if (task.id === focusId) taskMap.set(task.id, task);
  }
  const dependencyLookup = await loadReadinessDependencyLookup([...taskMap.values()], accessor);

  // Compute in-scope task IDs (undefined = all tasks in scope): the scope's
  // open tasks, every section below iterating open tasks.
  const scopeTaskIds = scopeRoot
    ? new Set([scopeRoot, ...scoped.tasks.map((task) => task.id)])
    : undefined;
  // T14682: a capped read is never silent.
  const taskCap = [scoped, ...(scopeRoot ? [global] : [])].some((read) => read.truncated)
    ? {
        cap: OPEN_SCOPE_TASK_CAP,
        scopeTotal: scoped.total,
        ...(scopeRoot ? { globalTotal: global.total } : {}),
      }
    : undefined;

  let knowledgeHealth: KnowledgeHealth;
  try {
    knowledgeHealth = (await runKnowledgeDoctor(projectRoot, { budgetMs: 2000 })).health;
  } catch (error) {
    const coverage = await assessKnowledgeCoverage(projectRoot);
    const reasons = [
      `Knowledge maintenance failed: ${error instanceof Error ? error.message : String(error)}`,
    ];
    knowledgeHealth = {
      coverage,
      structure: { status: 'failed', reasons, evidence: [] },
      semantics: { status: 'unavailable', reasons, evidence: [] },
      extraction: { status: 'unavailable', reasons, evidence: [] },
      findings: [],
    };
  }
  const knowledgeCoverage = knowledgeHealth.coverage;
  const knowledgeWarnings: string[] = [];
  let currentGuidance: BrainCompactHit[] = [];
  let agentDecisions: BrainCompactHit[] = [];
  const corrections: KnowledgeReplacement[] = [];
  try {
    const { getBrainAccessor } = await import('../store/memory-accessor.js');
    const brain = await getBrainAccessor(projectRoot);
    const { AGENT_DECISION_PHASE } = await import('../tasks/owner-ask.js');
    const newest = async (
      contextPhase: string | { not: string },
      limit: number,
    ): Promise<BrainCompactHit[]> =>
      (await brain.findDecisions({ confirmationState: 'accepted', contextPhase, limit })).map(
        (decision) => ({
          id: decision.id,
          type: 'decision',
          title: params.memoryDetail ? decision.decision : truncateString(decision.decision, 240),
          date: decision.createdAt,
          _next: { fetch: `cleo memory fetch ${decision.id}` },
        }),
      );
    currentGuidance = await newest({ not: AGENT_DECISION_PHASE }, 5);
    // T16550: apart, so that routine choices never push guidance out.
    agentDecisions = await newest(AGENT_DECISION_PHASE, 3);
  } catch (error) {
    knowledgeWarnings.push(
      `Current guidance unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // T13949 (D11181): the curated lessons index, project and global. T14305:
  // the lessons most relevant to this work lead it (see rankBriefingLessons).
  // T15050: this project's records lead the main brain's, and a project
  // observation from the last hour (any type) joins them, so a fresh wrap
  // note is never hidden behind older global lessons.
  let lessons: BriefingLesson[] = [];
  try {
    const { listLessons } = await import('../memory/lessons.js');
    const focusId = focus?.currentTask ?? null;
    const focusParent = focusId ? (taskMap.get(focusId)?.parentId ?? null) : null;
    let pool = await listLessons(projectRoot, {
      scope: 'all',
      limit: BRIEFING_LESSON_POOL,
      perStore: true,
      // A broken store never hides the other store's lessons.
      onStoreError: (store, error) =>
        knowledgeWarnings.push(`Lessons unavailable from the ${store} brain: ${error.message}`),
    });
    try {
      const { searchBrainCompact } = await import('../memory/brain-retrieval.js');
      const recent = await searchBrainCompact(projectRoot, {
        query: 'session',
        limit: MAX_RECENT_BRIEFING_OBSERVATIONS,
        tables: ['observations'],
        mode: 'recency',
        since: new Date(Date.now() - RECENT_PROJECT_OBSERVATION_MS).toISOString(),
      });
      // Newer than any lesson outside them, so they lead the pool (a lesson
      // among them keeps its full rule); the pool stays newest first. At most
      // half the slots, so curated lessons always keep the rest.
      const recentHits = recent.results.slice(0, MAX_RECENT_BRIEFING_OBSERVATIONS);
      const recentIds = new Set(recentHits.map((hit) => hit.id));
      pool = [
        ...recentHits.map(
          (hit): LessonEntry =>
            pool.find((lesson) => lesson.id === hit.id) ?? {
              id: hit.id,
              rule: hit.title,
              why: '',
              createdAt: hit.date,
              scope: 'project',
            },
        ),
        ...pool.filter((lesson) => !recentIds.has(lesson.id)),
      ];
    } catch (error) {
      knowledgeWarnings.push(
        `Recent project observations unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const listed = rankBriefingLessons(
      pool,
      [focusId, focusParent].filter((id): id is string => id !== null),
    ).slice(0, MAX_BRIEFING_LESSONS);
    lessons = listed.map((lesson) => ({
      id: lesson.id,
      // Imported rules can be long; the full text is one fetch away.
      rule: truncateString(lesson.rule, 240),
      scope: lesson.scope,
      date: lesson.createdAt,
      _next: { fetch: `cleo memory fetch ${lesson.id}` },
    }));
  } catch (error) {
    knowledgeWarnings.push(
      `Lessons unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // T13720: accepted main-brain (global store) decisions guide every project.
  try {
    const { listAcceptedGlobalDecisions } = await import('../memory/global-brain.js');
    currentGuidance.push(
      ...(await listAcceptedGlobalDecisions(5)).map((decision) =>
        params.memoryDetail
          ? decision
          : { ...decision, title: truncateString(decision.title, 240) },
      ),
    );
  } catch (error) {
    knowledgeWarnings.push(
      `Global guidance unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    const receipts = await listKnowledgeRepairReceipts(projectRoot);
    for (const receipt of receipts
      .filter((entry) => entry.action?.operation === 'knowledge.supersede-decision')
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
      .slice(0, 5)) {
      if (!receipt.action) continue;
      const { previousId, successorId } = receipt.action.arguments;
      const [first, ...rest] = receipt.verificationEvidence;
      if (typeof previousId !== 'string' || typeof successorId !== 'string' || !first) continue;
      corrections.push({
        previousId,
        successorId,
        reason: `Explicit sourced replacement verified by repair receipt ${receipt.id}.`,
        evidence: [first, ...rest],
      });
    }
  } catch (error) {
    knowledgeWarnings.push(
      `Sourced corrections unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // T15476: the last session and the project handoff come from one read of the
  // recent handoffs. Without it each section reads, and reports, on its own.
  let handoffWindow: HandoffWindow | undefined;
  try {
    handoffWindow = await readHandoffWindow(accessor);
  } catch {
    handoffWindow = undefined;
  }

  // 1. Last session handoff
  const lastSession = await computeLastSession(projectRoot, scopeFilter, handoffWindow);

  // T14302: open owner questions, and answers that arrived since the last session.
  let openQuestions: OpenOwnerQuestion[] = [];
  let answeredQuestions: AnsweredOwnerQuestion[] = [];
  try {
    const { listOpenOwnerQuestions, listOwnerAnswersSince } = await import('../tasks/owner-ask.js');
    openQuestions = await listOpenOwnerQuestions(projectRoot);
    answeredQuestions = await listOwnerAnswersSince(projectRoot, lastSession?.endedAt ?? null);
  } catch (error) {
    knowledgeWarnings.push(
      `Owner questions unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // T14958: every workstream's newest handoff, not only the newest session's.
  let projectHandoff: ProjectHandoff | undefined;
  try {
    const aggregated = await getProjectHandoff(projectRoot, handoffWindow);
    if (aggregated.workstreams.length > 0) projectHandoff = aggregated;
  } catch (error) {
    knowledgeWarnings.push(
      `Project handoff unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // T14919: the whole board in brief, uncapped, so an agent that only runs the
  // ordinary startup still finds every workstream; `cleo resume` prints it all.
  let resume: ResumeSummary | undefined;
  try {
    const { computeResumeSummary } = await import('./resume-board.js');
    resume = await computeResumeSummary(projectRoot, params.prs);
    if (resume.crashedSessions || resume.unknownHolders) {
      const { previewHeldWork } = await import('./orphan-recovery.js');
      Object.assign(resume, previewHeldWork(resume, 5));
    }
  } catch (error) {
    knowledgeWarnings.push(
      `Resume board unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // T16577: what the caller saved last. `cleo resume` prints it whole.
  let savedStates: ResumeSavedStates | undefined;
  try {
    // Most stores have none, and then its module stays out of the briefing (gate 39).
    const { hasSavedRecords } = await import('../store/sqlite.js');
    if (await hasSavedRecords(projectRoot)) {
      const { savedStatesForResume } = await import('./save-state.js');
      savedStates = await savedStatesForResume(projectRoot, { brief: true });
    }
  } catch (error) {
    knowledgeWarnings.push(
      `Saved states unavailable: ${error instanceof Error ? error.message : String(error)}. Run cleo save --list`,
    );
  }
  // T14926: claims whose agent went offline past the threshold strand their
  // tasks. Include checks before advising any release.
  let unownedClaims: ResumeBoard['unowned'] | undefined;
  try {
    const { listUnownedClaims } = await import('../task-work/unowned-claims.js');
    const report = await listUnownedClaims(projectRoot);
    if (report.items.length > 0) {
      const { recoveryClaims } = await import('./resume-board.js');
      unownedClaims = recoveryClaims(report);
    }
  } catch (error) {
    knowledgeWarnings.push(
      `Unowned claims unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 2. Current active task (a stale pointer is reported as a warning below)
  const { current: currentTaskInfo } = computeCurrentTask(focus, dependencyLookup);
  const staleFocus = liveFocus.staleFocus;

  // 3. Next tasks — the SAME ranking as `cleo next` (T12661), capped at 3 (T9974)
  const nextTasks = await computeNextTasks(projectRoot, accessor, population, {
    maxTasks: params.maxNextTasks ?? 3,
    scopeTaskIds,
  });

  // 4. Open bugs
  const openBugs = computeOpenBugs(tasks, taskMap, {
    maxBugs: params.maxBugs ?? 10,
    scopeTaskIds,
  });

  // 5. Blocked tasks — default diet cap of 3 (T9964)
  const blockedTasks = computeBlockedTasks(tasks, dependencyLookup, {
    maxBlocked: params.maxBlocked ?? MAX_BLOCKED_TASKS_DIET,
    scopeTaskIds,
    truncateTitles: true,
  });

  // 6. Active epics — deduped against nextTasks (T9974), diet cap of 3 (T9964)
  const nextTaskIdSet = new Set(nextTasks.map((t) => t.id));
  const rawActiveEpics = await computeActiveEpics(tasks, accessor, {
    maxEpics: params.maxEpics ?? MAX_ACTIVE_EPICS_DIET,
    scopeTaskIds,
    truncateTitles: true,
  });
  // Remove epics already surfaced in nextTasks to avoid duplicate signal
  const activeEpics = rawActiveEpics.filter((e) => !nextTaskIdSet.has(e.id));

  // 6.5. Urgent tasks — unified urgency surface (T9905).
  // Combines the two orthogonal urgency axes (priority + severity) into a
  // single section so a fresh orchestrator session sees urgent work without
  // having to scan openBugs + nextTasks separately.
  const urgentTasks = computeUrgentTasks(tasks, {
    maxUrgent: MAX_URGENT_TASKS_DIET,
    scopeTaskIds,
    truncateTitles: true,
  });

  // 7. Pipeline stage (optional - may not be available)
  const pipelineStage = await computePipelineStage(focus);

  // 8. Brain memory context (optional, best-effort)
  // T9964: truncate title fields to MAX_MEMORY_TITLE_LEN_DIET in default mode.
  let memoryContext: SessionMemoryContext | undefined;
  try {
    const { getSessionMemoryContext } = await import('../memory/session-memory.js');
    const rawMemoryContext = await getSessionMemoryContext(projectRoot, scopeFilter);
    if (!params.memoryDetail) {
      // Truncate title fields to 80 chars to reduce token count.
      // BrainCompactHit has a `title` string field — we map over arrays.
      const truncHits = <T extends { title: string }>(hits: T[]): T[] =>
        hits.map((h) => ({ ...h, title: truncateString(h.title, MAX_MEMORY_TITLE_LEN_DIET) }));
      memoryContext = {
        ...rawMemoryContext,
        recentLearnings: truncHits(rawMemoryContext.recentLearnings),
        recentObservations: truncHits(rawMemoryContext.recentObservations),
        relevantPatterns: truncHits(rawMemoryContext.relevantPatterns),
        recentDecisions: truncHits(rawMemoryContext.recentDecisions),
      };
    } else {
      memoryContext = rawMemoryContext;
    }
  } catch (error) {
    knowledgeWarnings.push(
      `Memory context unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 9. PSYCHE Wave 4 multi-pass retrieval bundle (optional, best-effort — T1091)
  // T9974: post-process bundle to suppress noise fields in default mode.
  //   - peerPatterns: only included when params.debug is true
  //   - cold.userProfile: only included when params.withProfile is true
  //   - hot.sessionNarrative: dropped when empty string (avoids `"sessionNarrative": ""` noise)
  let bundle: RetrievalBundle | undefined;
  let sessionNotes: BriefingSessionNotes | undefined;
  try {
    const { buildRetrievalBundle } = await import('../memory/brain-retrieval.js');

    const activeSessionObj = params.activeSessionId
      ? await (async () => {
          const sessions = await accessor.loadSessions({ id: params.activeSessionId });
          return sessions.find((s) => s.id === params.activeSessionId) ?? null;
        })()
      : await accessor.resolveCurrentSession();
    const activeSessionId = activeSessionObj?.status === 'active' ? activeSessionObj.id : '';
    const activePeerId =
      ((activeSessionObj as Record<string, unknown> | null)?.['activePeerId'] as
        | string
        | undefined) ?? 'global';

    if (activeSessionId) {
      sessionNotes = newestSessionNotes(activeSessionId, activeSessionObj?.notes ?? []);
      const rawBundle = await buildRetrievalBundle(
        {
          peerId: activePeerId,
          sessionId: activeSessionId,
          passMask: { cold: true, warm: true, hot: true },
        },
        projectRoot,
      );
      bundle = applyBriefingDiet(rawBundle, {
        debug: params.debug ?? false,
        withProfile: params.withProfile ?? false,
        memoryDetail: params.memoryDetail ?? false,
      });
    }
  } catch (error) {
    knowledgeWarnings.push(
      `Memory bundle unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // 10. Docs context — third pillar: task-attached references (optional, best-effort — T1616)
  // T9974: relatedDocs capped at 5 entries with 7-day recency filter
  // T9967: relatedDocs ranked so scope-relevant docs surface first before the cap.
  let docsContext: BriefingDocsContext | undefined;
  try {
    const rawDocsContext = await computeDocsContext(
      projectRoot,
      focus?.currentTask ?? undefined,
      accessor,
      scopeTaskIds,
      scopeFilter,
    );
    if (rawDocsContext) {
      docsContext = applyDocsFilter(rawDocsContext, params.scope);
    }
  } catch {
    // Docs context not available -- proceed without
  }

  // T9964: Strip empty arrays from lastSession.handoff to reduce token noise.
  // Empty `tasksCompleted`, `tasksCreated`, `nextSuggested`, `openBlockers`,
  // `openBugs` add JSON weight without actionable content.
  const cleanedLastSession: LastSessionInfo | null = lastSession
    ? {
        ...lastSession,
        handoff: cleanHandoff(lastSession.handoff),
        authority: 'historical',
        ...(await liveNextSuggested(lastSession.handoff, taskMap, accessor)),
      }
    : null;

  if (params.prs === true) {
    const { checkSavedActions } = await import('./resume-lead.js');
    await checkSavedActions(projectRoot, resume?.projectAnchors.continuation?.latestNote, [
      ...(cleanedLastSession ? [cleanedLastSession.handoff] : []),
      ...(projectHandoff?.workstreams ?? []),
    ]);
  }

  // Compute warnings
  const warnings: string[] = [...knowledgeWarnings];
  let worktreeRecovery: WorktreeRecoverySummary | undefined;
  try {
    worktreeRecovery = await recoveryInventory(projectRoot, accessor, handoffWindow);
    if (worktreeRecovery) {
      const s = worktreeRecovery;
      warnings.unshift(
        `W_WORKTREE_RECOVERY: After an interrupted session, ${s.total} worktrees checked, ${s.dirty} dirty, ${s.untracked} with untracked files, ${s.unpushed} with local commits, ${s.merging} merging, ${s.rebasing} rebasing, ${s.missingUpstream} missing upstream, ${s.incomplete} incomplete. Run ${s.command}`,
      );
    }
  } catch {
    warnings.push('Worktree recovery check unavailable. Run cleo doctor worktrees');
  }
  // T12559: a missing or conflicting tracked identity is otherwise invisible
  // until a clone mints its own id; T12716 adds the legacy-only state (migrate
  // to `.cleo/project.json`). One line, only when the state is not ok.
  try {
    const { inspectProjectIdentity } = await import('../doctor/project-identity.js');
    const identity = inspectProjectIdentity(projectRoot);
    if (identity.state !== 'ok' && identity.remedy)
      warnings.push(
        `Project identity ${identity.state}: ${identity.message} Remedy: ${identity.remedy}`,
      );
  } catch (error) {
    warnings.push(
      `Project identity unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // T13124: an agent harness in use without the heavy-command hook runs its
  // tests and builds outside the machine-wide budget. One line, only then.
  try {
    const { heavyHookBriefingWarning } = await import(
      '../resources/heavy-command-hook-delivery.js'
    );
    const heavyHook = await heavyHookBriefingWarning(projectRoot);
    if (heavyHook !== null) warnings.push(heavyHook);
  } catch {
    // Advisory only; `cleo doctor` reports a broken delivery.
  }
  // T14275: one line when the machine's last worktree census kept worktrees.
  try {
    // Nothing to say without a hold or a census. The folder name inline: the module and the five
    // it needs would load for every project (gate 39).
    const { getCleoHome, worktreeRemovalHeld } = await import('@cleocode/paths');
    if (
      existsSync(join(getCleoHome(), 'hygiene', 'census')) ||
      worktreeRemovalHeld(projectRoot) !== null
    ) {
      const { censusBriefingLine } = await import('../hygiene/census.js');
      const census = censusBriefingLine(undefined, projectRoot);
      if (census !== null) warnings.push(census);
    }
  } catch {
    // Advisory only; the census record may not exist yet.
  }
  // T14750: one line when this machine has no working steward unit.
  try {
    const { stewardUnitBriefingLine } = await import('../memory/steward-unit.js');
    const steward = stewardUnitBriefingLine();
    if (steward !== null) warnings.push(steward);
  } catch {
    // Advisory only; the unit record may not exist yet.
  }
  // T15925: what the steward self-check found and could not repair, and what it repaired.
  try {
    const { stewardCheckLines } = await import('../memory/maintain-health.js');
    // Another project's damaged store is for doctor and that project's briefing.
    const store = join(resolveCleoDir(projectRoot), 'cleo.db');
    warnings.push(...stewardCheckLines(undefined, undefined, store));
  } catch {
    // Advisory only.
  }
  // T14751: one line when this store's BRAIN maintenance is failing or
  // storeless. Overdue is doctor's to note, not every session's to run (T15928).
  // The unit itself is the T14750 line above, never repeated here.
  try {
    const { readProjectMaintainHealth, maintainHealthLine } = await import(
      '../memory/maintain-health.js'
    );
    const health = await readProjectMaintainHealth(projectRoot);
    const line = health.state === 'overdue' ? null : maintainHealthLine(health);
    if (line !== null) warnings.push(line);
  } catch (error) {
    warnings.push(
      `Maintenance health unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // T16543: merged PRs whose tasks are still open.
  try {
    const { resolveStoreCleoDir } = await import('../paths.js');
    // The module loads only where a sweep ran (gate 39).
    if (existsSync(join(resolveStoreCleoDir(projectRoot), MERGE_SWEEP_STATE_FILE))) {
      const { unclosedMerges } = await import('../tasks/unclosed-merges.js');
      const merges = await unclosedMerges(projectRoot);
      if (merges) warnings.push(merges.full);
    }
  } catch (error) {
    warnings.push(
      `Merged PR check unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // T16060: numbers two devices both gave out, and rows a sync holds.
  try {
    // The file name inline: its module would load for every project, linked or not (gate 39).
    const { resolveStoreCleoDir } = await import('../paths.js');
    if (existsSync(join(resolveStoreCleoDir(projectRoot), 'nexus-link.json'))) {
      const [{ numberReport, numberReportLines, RENUMBERED_DAYS }, store] = await Promise.all([
        import('../store/sync/number-collisions.js'),
        import('../store/dual-scope-db.js'),
      ]);
      const db = store.getDualScopeNativeDb(await store.openDualScopeDb('project', projectRoot));
      const since = new Date(Date.now() - RENUMBERED_DAYS * 86_400_000).toISOString();
      const lines = numberReportLines(numberReport(db, since));
      for (const line of lines.slice(0, 5)) warnings.push(`W_SYNC_NUMBERS: ${line}`);
      if (lines.length > 5) {
        warnings.push(`W_SYNC_NUMBERS: ${lines.length - 5} more. Run cleo cloud conflicts --all`);
      }
    }
  } catch (error) {
    warnings.push(
      `Sync number check unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // T14924: agents that show live but have stopped acting, and failed wakes.
  let stuckAgents: MbxStuckAgent[] = [];
  try {
    const { stuckAgentsLine } = await import('../orchestrate/agentmbx.js');
    const stuck = await stuckProbe;
    if (stuck.ok) {
      stuckAgents = stuck.value;
      const line = stuckAgentsLine(stuckAgents);
      if (line !== null) warnings.push(line);
    }
  } catch {
    // Advisory only; an absent or failing agentmbx reports nothing here.
  }
  if (unownedClaims) {
    const ids = unownedClaims.items.map((item) => item.taskId);
    const shown =
      ids.slice(0, 10).join(', ') + (ids.length > 10 ? ` (+${ids.length - 10} more)` : '');
    warnings.push(
      `W_UNOWNED_CLAIMS: ${ids.length} task(s) claimed by an agent offline over ${unownedClaims.thresholdMinutes} min: ${shown}. Check ownership before reassignment: ${unownedClaims.reassign}`,
    );
  }
  if (staleFocus) {
    const next = nextTasks[0] ? { id: nextTasks[0].id, title: nextTasks[0].title } : null;
    warnings.push(`W_STALE_FOCUS: ${staleFocusWarning(staleFocus, next)}`);
  }
  const staleSuggested = cleanedLastSession?.nextSuggestedLive?.filter((entry) => entry.stale);
  if (staleSuggested?.length) {
    warnings.push(
      `Last handoff suggested work that is no longer current: ${staleSuggested
        .map((entry) => `${entry.id} (${entry.status})`)
        .join(', ')}`,
    );
  }
  if (taskCap) {
    // T14682: name the totals and the cap, in the briefing and the envelope.
    const scopeLabel = scopeRoot ? `open tasks in epic:${scopeRoot}` : 'open tasks';
    const parts = [
      ...(scoped.truncated ? [`the first ${taskCap.cap} of ${scoped.total} ${scopeLabel}`] : []),
      ...(scopeRoot && global.truncated
        ? [`ranking leverage over the first ${taskCap.cap} of ${global.total} open tasks`]
        : []),
    ];
    // A focused task can lie beyond the sample. The project board pages the whole population.
    const totals = resume?.open ? ' Full project counts in resume.open.' : '';
    const message =
      `W_TASKS_CAPPED: briefing used ${parts.join(' and ')}.${totals} Page project tasks (PRs unchecked) with ` +
      'cleo session board --limit 5 --no-git-page --no-prs --field /data/tasks or ' +
      'cleo_session_board {"limit":5,"gitPage":false,"prs":false}. Pass the task page’s coverage.nextCursor as --cursor or cursor.';
    warnings.push(message);
    // @sync-invariant none:local-only advisory read-path warning; the briefing writes nothing
    pushWarning({ code: 'W_TASKS_CAPPED', severity: 'warn', message, context: taskCap });
  }
  if (currentTaskInfo?.blockedBy?.length) {
    warnings.push(
      `Focused task ${currentTaskInfo.id} is blocked by: ${currentTaskInfo.blockedBy.join(', ')}`,
    );
  }

  // T15381: report any owner key change, unconfirmed reset, or tampered owner
  // enrollment as FAIL in briefing (matching `cleo doctor`) until tracked
  // `.cleo/owner-settings.json` on the default branch matches and the owner
  // confirms it. Skip loading the security module when neither local/global
  // anchor nor any git branch ref exists (keeps cold-sandbox briefing under
  // its Gate 39 module budget).
  let ownerAuthority: SessionBriefing['ownerAuthority'];
  try {
    const anchor = await ownerAnchor;
    if (anchor === 'unknown') {
      // T15476: undetermined is reported as such, never as "no owner enrolled".
      const message =
        'W_OWNER_HISTORY_UNKNOWN: owner enrollment history was not determined within the briefing budget; run `cleo doctor` for the full check.';
      ownerAuthority = { status: 'unknown', reason: 'history-unproven', message };
      warnings.push(message);
      // @sync-invariant none:local-only advisory read-path warning; the briefing writes nothing
      pushWarning({ code: 'W_OWNER_HISTORY_UNKNOWN', severity: 'warn', message });
    } else if (anchor) {
      const { ownerEnrollmentStatus } = await import('../security/override-cap-setting.js');
      const owner = await ownerEnrollmentStatus(projectRoot);
      if (owner.status === 'tampered' || owner.status === 'unconfirmed') {
        ownerAuthority = {
          status: 'fail',
          reason: owner.status,
          message: owner.message,
          ...(owner.fingerprint ? { fingerprint: owner.fingerprint } : {}),
          ...(owner.defaultBranch
            ? {
                defaultBranchRef: owner.defaultBranch.ref,
                defaultBranchFingerprint: owner.defaultBranch.fingerprint,
              }
            : {}),
        };
        warnings.push(`FAIL [owner_enrollment]: ${owner.message}`);
      }
    }
  } catch (error) {
    // Finding 4 (T15381): never swallow owner-authority errors silently.
    warnings.push(
      `Owner authority check unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // T13666: the brief codebase map, when `lean.map` is on (opt-in: it costs
  // up to ~2,000 characters per briefing). Nexus graph only: a briefing never
  // walks the tree. Best-effort.
  let codebaseMap: string | undefined;
  try {
    const { getConfigValue } = await import('../config/registry.js');
    if ((await getConfigValue<boolean>('lean.map', { projectRoot })) === true) {
      const { buildNexusBriefMap, BRIEF_MAP_NO_INDEX } = await import('../nexus/brief-map.js');
      try {
        const report = await buildNexusBriefMap(projectRoot);
        codebaseMap = report === null ? BRIEF_MAP_NO_INDEX : report.text || undefined;
      } catch (err) {
        codebaseMap = `code index unreadable: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  } catch {
    // Advisory only; `cleo map --brief` reports the map directly.
  }

  // Build partial briefing for contract assertion
  const partialBriefing: SessionBriefing = {
    ...(resume && { resume }),
    ...(savedStates && { savedStates }),
    ...(worktreeRecovery && { worktreeRecovery }),
    ...(unownedClaims && { unownedClaims }),
    lastSession: cleanedLastSession,
    currentTask: currentTaskInfo,
    ...(sessionNotes && { sessionNotes }),
    knowledgeCoverage: compactKnowledgeCoverage(knowledgeCoverage),
    currentGuidance,
    ...(agentDecisions.length > 0 && { agentDecisions }),
    ...(lessons.length > 0 && { lessons }),
    corrections: compactKnowledgeCorrections(corrections),
    nextTasks,
    ...(openQuestions.length > 0 && { openQuestions }),
    ...(answeredQuestions.length > 0 && { answeredQuestions }),
    ...(stuckAgents.length > 0 && { stuckAgents }),
    ...(projectHandoff && { projectHandoff }),
    knowledgeHealth: compactKnowledgeHealth(knowledgeHealth, '/knowledgeCoverage'),
    openBugs,
    blockedTasks,
    activeEpics,
    urgentTasks,
    ...(pipelineStage && { pipelineStage }),
    ...(warnings.length > 0 && { warnings }),
    ...(taskCap && { taskCap }),
    ...(staleFocus && { staleFocus }),
    ...(memoryContext && { memoryContext }),
    ...(bundle && { bundle }),
    ...(docsContext && { docsContext }),
    ...(codebaseMap && { codebaseMap }),
    ...(ownerAuthority && { ownerAuthority }),
  };

  // T1905 / BBTT-W1-3: Evaluate default briefing contract.
  // Always runs; violations surface as warnings + contractViolations field.
  const defaultContract: BriefingFieldContract = getDefaultBriefingContract();
  const contractViolations = assertBriefingContract(partialBriefing, defaultContract);
  const briefing: SessionBriefing =
    contractViolations.length > 0
      ? {
          ...partialBriefing,
          warnings: [
            ...(partialBriefing.warnings ?? []),
            ...contractViolations.map((v) => `[contract:${v.kind}] ${v.message}`),
          ],
          contractViolations,
        }
      : partialBriefing;

  // Opportunistic dream trigger — T1904 W2-3
  // The existing 5-minute cooldown + dreamInFlight guard in dream-cycle.ts
  // prevent over-firing. Gated by config flag briefing.opportunisticDream
  // (defaults to true) and, inside `checkAndDream`, by brain.dream.auto
  // (defaults to false, T13058), so by default it never starts a dream.
  //
  // T9948 contention contract:
  //   - The fire-and-forget path inside `dispatchDream` uses
  //     `setImmediate(...).unref()` so this trigger MUST NOT delay process
  //     exit. The structured trace below logs the trigger to the `briefing`
  //     subsystem logger (silent by default; `LOG_LEVEL=info` opt-in) so
  //     contention investigations can correlate writer-lock holders with
  //     opportunistic dream firings.
  //
  // T11655 one-shot guard:
  //   - A one-shot read command (`cleo briefing`) must NOT spawn main-thread
  //     consolidation/embedding. In the published CLI bundle the embedding
  //     worker file is unresolvable, so `runConsolidation` falls back to inline
  //     transformers.js embeddings on the MAIN thread — pinning the CPU (state
  //     Rl) and holding the brain WAL open (the 2.1GB-bloat regression).
  //   - The dream therefore fires ONLY when (a) the caller explicitly opts in
  //     (`params.allowOpportunisticDream`), or (b) we are running inside a
  //     long-lived sentient host (CLEO_SENTIENT_DAEMON / CLEO_SENTIENT_SPAWN).
  //     The sentient daemon's tick loop owns consolidation directly via
  //     `checkAndDream`, so this gate does not affect that path.
  const dreamAllowed = params.allowOpportunisticDream === true;
  try {
    const { loadConfig } = await import('../config.js');
    const cfg = await loadConfig(projectRoot).catch(() => undefined);
    const enabled = (cfg?.briefing?.opportunisticDream ?? true) && dreamAllowed;
    if (enabled) {
      const { checkAndDream } = await import('../memory/dream-cycle.js');
      const { getLogger } = await import('../logger.js');
      const log = getLogger('briefing');
      // T9948 AC3: emit a structured trace BEFORE firing so a stuck PID
      // can be correlated to the opportunistic dream trigger via the log
      // ring buffer or pino transport.
      log.debug(
        { event: 'opportunistic-dream-trigger', projectRoot, task: 'T9948' },
        'briefing: scheduling opportunistic dream (fire-and-forget, non-keepalive)',
      );
      // Fire async (inline=false) — must never block the briefing response,
      // and per T9948 must not keep the process alive (see dispatchDream
      // `.unref()`).
      checkAndDream(projectRoot, { inline: false }).catch(() => undefined);
    }
  } catch {
    // Best-effort — briefing must never fail due to dream-cycle errors.
  }

  return briefing;
}

/**
 * True when a local/global owner enrollment anchor exists or git history on
 * any ref has ever tracked `.cleo/owner-settings.json` (T15381). Runs git with
 * `--no-replace-objects` and `GIT_NO_REPLACE_OBJECTS=1` so `git replace`
 * cannot hide history. Keeps unenrolled repos and cold `cleo init` sandboxes
 * from loading the security module (staying within the Gate 39 briefing module
 * budget) without swallowing unexpected git errors.
 */
async function hasPotentialOwnerAnchor(projectRoot: string): Promise<boolean | 'unknown'> {
  const { getCleoHome } = await import('../paths.js');
  const home = getCleoHome();
  const local = existsSync(join(projectRoot, '.cleo', 'owner-settings.json'));
  if (local) {
    const { rememberOwnerHistory } = await import('./owner-history.js');
    await rememberOwnerHistory(projectRoot, home);
    return true;
  }
  // A global enrollment may belong to another project. Never pin it to this checkout.
  if (existsSync(join(home, 'owner-enrollments.json'))) return true;
  const { boundedExecOptions } = await import('@cleocode/paths');
  const gitEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
  let insideWorkTree = false;
  try {
    insideWorkTree =
      execFileSync(
        'git',
        ['--no-replace-objects', 'rev-parse', '--is-inside-work-tree'],
        boundedExecOptions({
          cwd: projectRoot,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
          env: gitEnv,
        }),
      ).trim() === 'true';
  } catch {
    return false;
  }
  if (!insideWorkTree) return false;
  const { hasOwnerHistory } = await import('./owner-history.js');
  return hasOwnerHistory(projectRoot, home);
}

/**
 * Parse scope string into filter config.
 * Uses resolveCurrentSession() to auto-detect the CALLER's scope when no
 * explicit scope is provided (T11640 — identity, not most-recent-active).
 */
async function parseScope(
  scopeStr: string | undefined,
  accessor: DataAccessor,
): Promise<{ type: 'global' | 'epic'; epicId?: string } | undefined> {
  if (!scopeStr) {
    // Auto-detect from the caller's resolved session
    const activeSession = await accessor.resolveCurrentSession();
    if (activeSession?.scope?.type === 'epic') {
      return { type: 'epic', epicId: activeSession.scope.rootTaskId };
    }
    if (activeSession?.scope?.type === 'global') {
      return { type: 'global' };
    }
    return undefined;
  }

  if (scopeStr === 'global') {
    return { type: 'global' };
  }
  const match = scopeStr.match(/^epic:(T\d+)$/);
  if (match) {
    return { type: 'epic', epicId: match[1] };
  }
  return undefined;
}

/** The tasks of `a` then those of `b` not already in `a` (T14682). */
function unionById(a: readonly Task[], b: readonly Task[]): Task[] {
  const seen = new Set(a.map((task) => task.id));
  return [...a, ...b.filter((task) => !seen.has(task.id))];
}

/**
 * Which of `ids` lie in the epic's scope: the root itself or a non-archived
 * descendant, any status (T14682: a targeted read of just those ids).
 */
async function idsInSubtree(
  accessor: DataAccessor,
  rootId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const wanted = new Set(ids);
  const inScope = new Set<string>(wanted.has(rootId) ? [rootId] : []);
  const others = [...wanted].filter((id) => id !== rootId);
  if (others.length === 0) return inScope;
  const { tasks } = await accessor.queryTasks({ ids: others, descendantOf: rootId, summary: true });
  for (const task of tasks) if (wanted.has(task.id)) inScope.add(task.id);
  return inScope;
}

/**
 * Compute last session info with handoff data.
 *
 * Resolution order:
 * 1. `getLastHandoff` — looks for a session whose stored scope matches the
 *    requested scope (fastest path, zero extra I/O when found).
 * 2. Docs-based fallback (T9967) — when scope is set but no matching session
 *    exists, query the attachment store for the most recent doc with
 *    `type='handoff'` attached to any task in the scope. Synthesises a
 *    minimal `HandoffData` so callers never receive `lastSession = null`
 *    when scope-specific handoff docs exist.
 */
async function computeLastSession(
  projectRoot: string,
  scopeFilter: { type: 'global' | 'epic'; epicId?: string } | undefined,
  handoffWindow?: HandoffWindow,
): Promise<LastSessionInfo | null> {
  try {
    const scope = scopeFilter ? { type: scopeFilter.type, epicId: scopeFilter.epicId } : undefined;

    const handoffResult = await getLastHandoff(projectRoot, scope, handoffWindow);
    if (handoffResult) {
      const { sessionId, handoff } = handoffResult;

      // Load the one session to get endedAt (T14453: never the whole table)
      const accessor = await getTaskAccessor(projectRoot);
      const session = (await accessor.loadSessions({ id: sessionId })).find(
        (s) => s.id === sessionId,
      );
      if (!session?.endedAt) return null;

      // Calculate duration if startedAt is available
      let duration = 0;
      if (session.startedAt) {
        duration = Math.round(
          (new Date(session.endedAt).getTime() - new Date(session.startedAt).getTime()) / 60000,
        );
      }

      return {
        endedAt: session.endedAt,
        duration,
        handoff,
      };
    }

    // ── T9967: Docs-based handoff fallback ──────────────────────────────────
    // When no matching session exists for the requested scope, look for a
    // handoff-type doc attached to a task in scope. This covers the case where
    // the orchestrator wrote a handoff via `cleo docs add` but did not end a
    // session with a matching scope.
    if (scope?.type === 'epic' && scope.epicId) {
      return await resolveHandoffFromDocs(projectRoot, scope.epicId);
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Synthesise a `LastSessionInfo` from the most recent handoff-type doc
 * attached to any task that is a descendant of `epicId`.
 *
 * Returns `null` when no such doc exists or the attachment store is
 * unavailable.
 *
 * @param projectRoot - Absolute path to the project root.
 * @param epicId      - Root task ID of the scope (e.g., `"T9831"`).
 *
 * @task T9967
 */
async function resolveHandoffFromDocs(
  projectRoot: string,
  epicId: string,
): Promise<LastSessionInfo | null> {
  try {
    const { createAttachmentStore } = await import('../store/attachment-store.js');
    const store = createAttachmentStore();

    // Load all handoff-type docs in the project.
    const allHandoffDocs = await store.listAllInProject(projectRoot, { type: 'handoff' });
    if (allHandoffDocs.length === 0) return null;

    // Build the set of task IDs in scope (epic root + all descendants).
    const accessor = await getTaskAccessor(projectRoot);
    const scopeTaskIds = await idsInSubtree(
      accessor,
      epicId,
      allHandoffDocs.filter((row) => row.ownerType === 'task').map((row) => row.ownerId),
    );

    // Filter to docs owned by a task in scope.
    const scopedDocs = allHandoffDocs.filter(
      (row) => row.ownerType === 'task' && scopeTaskIds.has(row.ownerId),
    );
    if (scopedDocs.length === 0) return null;

    // Pick the most recent doc (sort by createdAt DESC).
    scopedDocs.sort(
      (a, b) => new Date(b.metadata.createdAt).getTime() - new Date(a.metadata.createdAt).getTime(),
    );
    const latest = scopedDocs[0];
    if (!latest) return null;

    const att = latest.metadata.attachment;
    const description = att.description ?? `${att.kind} handoff doc`;

    const handoff: import('./handoff.js').HandoffData = {
      lastTask: latest.ownerId,
      tasksCompleted: [],
      tasksCreated: [],
      decisionsRecorded: 0,
      nextSuggested: [],
      openBlockers: [],
      openBugs: [],
      // GH #1277 — the docs-fallback producer. A second construction site the
      // typechecker surfaced; keep both in step or the contract rule fires here
      // and not at computeHandoff, which is a confusing place to debug from.
      note: description,
      noteChars: description.length,
      nextAction: null,
      nextActionChars: 0,
    };

    return {
      endedAt: latest.metadata.createdAt,
      duration: 0,
      handoff,
    };
  } catch {
    return null;
  }
}

/**
 * Compute current active task from task file.
 */
function computeCurrentTask(
  focus: TaskWorkStateExt | undefined,
  taskMap: ReadonlyMap<string, Task>,
): { current: CurrentTaskInfo | null; stale: StaleFocusPointer | null } {
  const focusTaskId = focus?.currentTask;
  if (!focusTaskId) return { current: null, stale: null };

  const task = taskMap.get(focusTaskId);
  // T12660: a pointer to a done, cancelled, archived or missing task is stale —
  // never the current task.
  const stale = staleFocusPointer(focusTaskId, task?.status);
  if (!task || stale) return { current: null, stale };

  const info: CurrentTaskInfo = {
    id: task.id,
    title: task.title,
    status: task.status,
  };

  // Check for unresolved dependencies on the focused task
  if (task.depends?.length) {
    const unresolved = getReadinessDependencyBlockers(task.depends, taskMap);
    if (unresolved.length > 0) {
      info.blockedBy = unresolved;
    }
  }

  return { current: info, stale: null };
}

/**
 * Next tasks for the briefing, ranked by the shared scorer through
 * {@link rankReadyTasks} — the same candidates, phase, weights and tie-break as
 * `cleo next`, so both name the same tasks in the same order (T12661). Before
 * this the briefing kept its own weights: no severity axis, an unbounded
 * leverage bonus, and a deps bonus only for tasks that had dependencies.
 */
async function computeNextTasks(
  projectRoot: string,
  accessor: DataAccessor,
  tasks: Task[],
  options: { maxTasks: number; scopeTaskIds?: Set<string> },
): Promise<BriefingTask[]> {
  const { ranked, leverage } = await rankReadyTasks(accessor, tasks, {
    currentPhase: await resolveRankingPhase(accessor, projectRoot),
    scopeTaskIds: options.scopeTaskIds,
    projectRoot,
  });
  return ranked.slice(0, options.maxTasks).map(({ task, score }) => ({
    id: task.id,
    title: task.title,
    leverage: leverage.get(task.id) ?? 0,
    score,
  }));
}

/**
 * Compute the unified urgency surface (T9905).
 *
 * Filters open tasks for the disjunctive predicate
 *
 *   `priority IN ('critical','high') OR severity IN ('P0','P1')`
 *
 * and sorts by an urgency tier so the most-urgent rows surface first:
 *
 *   1. severity=P0     (tier 0)
 *   2. priority=critical (tier 1)
 *   3. severity=P1     (tier 2)
 *   4. priority=high   (tier 3)
 *
 * A task carrying BOTH a high priority AND a P0 severity inherits the
 * stronger tier (0). Completed / cancelled tasks never appear.
 *
 * @task T9905
 */
function computeUrgentTasks(
  tasks: unknown[],
  options: { maxUrgent: number; scopeTaskIds?: Set<string>; truncateTitles?: boolean },
): BriefingUrgentTask[] {
  const urgencyTier = (priority: string, severity: string | null | undefined): number | null => {
    if (severity === 'P0') return 0;
    if (priority === 'critical') return 1;
    if (severity === 'P1') return 2;
    if (priority === 'high') return 3;
    return null;
  };

  const buckets: Array<BriefingUrgentTask & { tier: number }> = [];

  for (const task of tasks) {
    const t = task as {
      id: string;
      title: string;
      status?: string;
      priority?: string;
      severity?: string | null;
    };

    if (options.scopeTaskIds && !options.scopeTaskIds.has(t.id)) continue;
    if (t.status === 'done' || t.status === 'cancelled' || t.status === 'archived') continue;

    const priority = t.priority ?? 'medium';
    const severity = t.severity ?? null;
    const tier = urgencyTier(priority, severity);
    if (tier === null) continue;

    buckets.push({
      id: t.id,
      title: options.truncateTitles ? truncateString(t.title, MAX_TITLE_LEN_DIET) : t.title,
      priority,
      ...(severity ? { severity } : {}),
      tier,
    });
  }

  buckets.sort((a, b) => a.tier - b.tier);
  return buckets.slice(0, options.maxUrgent).map(({ tier: _tier, ...rest }) => rest);
}

/**
 * Compute open bugs.
 */
function computeOpenBugs(
  tasks: unknown[],
  _taskMap: Map<string, unknown>,
  options: { maxBugs: number; scopeTaskIds?: Set<string> },
): BriefingBug[] {
  const bugs: BriefingBug[] = [];

  for (const task of tasks) {
    const t = task as {
      id: string;
      title: string;
      status?: string;
      priority?: string;
      origin?: string;
      labels?: string[];
    };

    const isBug = t.origin === 'bug-report' || t.labels?.includes('bug');
    const isOpen = t.status !== 'done' && t.status !== 'cancelled';

    if (isBug && isOpen && (!options.scopeTaskIds || options.scopeTaskIds.has(t.id))) {
      bugs.push({
        id: t.id,
        title: t.title,
        priority: t.priority || 'medium',
      });
    }
  }

  // Sort by priority
  const priorityOrder: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  bugs.sort((a, b) => (priorityOrder[a.priority] ?? 99) - (priorityOrder[b.priority] ?? 99));

  return bugs.slice(0, options.maxBugs);
}

/**
 * Compute blocked tasks.
 */
function computeBlockedTasks(
  tasks: Task[],
  taskMap: ReadonlyMap<string, Task>,
  options: { maxBlocked: number; scopeTaskIds?: Set<string>; truncateTitles?: boolean },
): BriefingBlockedTask[] {
  const blocked: BriefingBlockedTask[] = [];

  for (const t of tasks) {
    if (options.scopeTaskIds && !options.scopeTaskIds.has(t.id)) continue;

    const blockedBy: string[] = [];

    // Check blocked status
    if (t.status === 'blocked' && t.blockedBy) {
      blockedBy.push(t.blockedBy);
    }

    // Retain unresolved hard-dependency identities, including missing records.
    for (const depId of getReadinessDependencyBlockers(t.depends, taskMap)) {
      if (!blockedBy.includes(depId)) blockedBy.push(depId);
    }

    if (blockedBy.length > 0) {
      blocked.push({
        id: t.id,
        title: options.truncateTitles ? truncateString(t.title, MAX_TITLE_LEN_DIET) : t.title,
        blockedBy,
      });
    }
  }

  return blocked.slice(0, options.maxBlocked);
}

/**
 * Heuristic filter: returns true for rows that look like test-fixture epics
 * and should be excluded from the active-epics list.
 *
 * Matches:
 *   - id  matching ^E\d+$ or ^T\d+EP$  (legacy test-epic id patterns)
 *   - title containing "Test Epic", "with no files", "standalone epic", or "fixture"
 *
 * @remarks
 * This is a **temporary heuristic** pending the W3-1 origin column that will
 * allow structural identification of test fixtures. Remove this function once
 * the origin column is in production and all fixture rows carry `origin='test'`.
 *
 * @task T1894
 */
function isTestFixtureEpic(id: string, title: string): boolean {
  if (/^E\d+$/.test(id) || /^T\d+EP$/.test(id)) return true;
  const lower = title.toLowerCase();
  return (
    lower.includes('test epic') ||
    lower.includes('with no files') ||
    lower.includes('standalone epic') ||
    lower.includes('fixture')
  );
}

/**
 * Compute active epics.
 */
async function computeActiveEpics(
  tasks: Task[],
  accessor: DataAccessor,
  options: { maxEpics: number; scopeTaskIds?: Set<string>; truncateTitles?: boolean },
): Promise<BriefingEpic[]> {
  const epics: BriefingEpic[] = [];
  const candidates: { id: string; title: string }[] = [];

  for (const task of tasks) {
    const t = task as {
      id: string;
      title: string;
      type?: string;
      status?: string;
      origin?: string | null;
    };

    if (options.scopeTaskIds && !options.scopeTaskIds.has(t.id)) continue;

    if (t.type !== 'epic') continue;
    if (t.status === 'done' || t.status === 'cancelled' || t.status === 'archived') continue;

    // T1899: if origin is set, use it as authoritative filter.
    // origin='test-fixture' rows are excluded; origin='production'/'imported'/'migrated' are included.
    if (t.origin === 'test-fixture') continue;
    // If origin is explicitly set to a non-fixture value, include it (skip heuristic).
    if (t.origin != null && t.origin !== 'test-fixture') {
      // origin is set and not test-fixture — include without heuristic check
    } else {
      // T1894: fallback heuristic for rows without origin set
      if (isTestFixtureEpic(t.id, t.title)) continue;
    }

    candidates.push({ id: t.id, title: t.title });
  }

  // T14453: completion of every candidate epic in one count query, no row loads.
  const completion =
    candidates.length > 0
      ? await accessor.countSubtreeCompletion(candidates.map((epic) => epic.id))
      : new Map<string, { total: number; finished: number }>();
  for (const t of candidates) {
    const counts = completion.get(t.id);
    epics.push({
      id: t.id,
      title: options.truncateTitles ? truncateString(t.title, MAX_TITLE_LEN_DIET) : t.title,
      completionPercent:
        counts && counts.total > 0 ? Math.round((counts.finished / counts.total) * 100) : 0,
    });
  }

  // Sort by completion (ascending - less complete first)
  epics.sort((a, b) => a.completionPercent - b.completionPercent);

  return epics.slice(0, options.maxEpics);
}

/**
 * Compute pipeline stage info from task file metadata.
 */
async function computePipelineStage(
  focus: TaskWorkStateExt | undefined,
): Promise<PipelineStageInfo | undefined> {
  const taskId = focus?.currentTask;
  if (!taskId) return undefined;

  try {
    const { getPipeline } = await import('../lifecycle/pipeline.js');
    const pipeline = await getPipeline(taskId);
    if (!pipeline) return undefined;

    return {
      currentStage: pipeline.currentStage,
      stageStatus: pipeline.isActive ? 'active' : (pipeline.status ?? 'completed'),
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// T9974 / T9964: Briefing diet helpers — noise suppression for default mode
// ---------------------------------------------------------------------------

/** Maximum relatedDocs entries in the default (diet) briefing output. */
const MAX_RELATED_DOCS_DIET = 5;
/** Recency window (ms) for relatedDocs in diet mode — 7 days. */
const RELATED_DOCS_RECENCY_MS = 7 * 24 * 60 * 60 * 1000;

/** Maximum peerLearnings entries in the default (diet) briefing output. */
const MAX_PEER_LEARNINGS_DIET = 3;
/** Maximum decisions entries in the default (diet) briefing output. */
const MAX_DECISIONS_DIET = 3;
/** Maximum blockedTasks entries in the default (diet) briefing output. */
const MAX_BLOCKED_TASKS_DIET = 3;
/** Newest notes of the caller's open session shown in a briefing (T16411). */
const MAX_SESSION_NOTES = 3;
/** Most bytes one of those notes takes as JSON, so the size limit can reserve the field. */
const MAX_SESSION_NOTE_BYTES = 200;
/** What CLEO itself writes into a session's notes. The rest was written by an agent. */
const CLEO_SESSION_NOTE =
  /^(\[(grade-mode|implicit-start|orphan-adopted-by)|Resumed at \d|Closed by CLEO \(|Auto-ended: |Restored from snapshot at |Agent handoff: )/;
/** Maximum activeEpics entries in the default (diet) briefing output. */
const MAX_ACTIVE_EPICS_DIET = 3;
/**
 * Maximum urgentTasks entries in the default (diet) briefing output (T9905).
 *
 * Five matches the relatedDocs cap — enough to surface the top urgent slice
 * without exploding the briefing token budget. Operators who need the full
 * urgent backlog should run `cleo find --urgent`.
 */
const MAX_URGENT_TASKS_DIET = 5;

/** Lessons listed in a briefing (T13949); `cleo memory lessons` lists the rest. */
const MAX_BRIEFING_LESSONS = 8;
/** Newest lessons per store the briefing ranks before it keeps {@link MAX_BRIEFING_LESSONS} (T14305). */
const BRIEFING_LESSON_POOL = 50;
/** Recent project observations a briefing lists at most, so curated lessons keep the other slots (T15050). */
const MAX_RECENT_BRIEFING_OBSERVATIONS = MAX_BRIEFING_LESSONS / 2;
/** A project observation this recent joins the briefing lessons whatever its type (T15050). */
const RECENT_PROJECT_OBSERVATION_MS = 60 * 60 * 1000;

/**
 * Order lessons for the briefing: a lesson that names the focused task or
 * its parent comes first (T14305: it is about the work at hand, wherever it
 * was recorded), then this project's lessons, then the main brain's. Within
 * the focus matches, this project's come first too (T15050), so a project
 * record outranks a global one of the same relevance. Newest first within
 * each rank: the pool is already newest first and the sort is stable.
 *
 * @param pool - Current lessons, newest first.
 * @param focusIds - The focused task id and its parent id, when there are any.
 * @returns The same lessons, most relevant first.
 */
export function rankBriefingLessons(pool: LessonEntry[], focusIds: string[]): LessonEntry[] {
  const mentions = (lesson: LessonEntry) =>
    focusIds.some((id) => new RegExp(`\\b${id}\\b`).test(`${lesson.rule}\n${lesson.why}`));
  const rank = (lesson: LessonEntry) =>
    (mentions(lesson) ? 0 : 2) + (lesson.scope === 'project' ? 0 : 1);
  return [...pool].sort((a, b) => rank(a) - rank(b));
}
/** Maximum title length (chars) for blockedTasks/activeEpics entries in diet mode. */
const MAX_TITLE_LEN_DIET = 60;
/** Maximum memoryContext title length (chars) in diet mode. */
const MAX_MEMORY_TITLE_LEN_DIET = 80;

/** The newest notes agents wrote on a session, each cut to {@link MAX_SESSION_NOTE_BYTES}. */
function newestSessionNotes(
  sessionId: string,
  all: readonly string[],
): BriefingSessionNotes | undefined {
  const written = all.filter((note) => note.trim() && !CLEO_SESSION_NOTE.test(note));
  if (!written.length) return undefined;
  const fits = (text: string) => Buffer.byteLength(JSON.stringify(text)) <= MAX_SESSION_NOTE_BYTES;
  const newest = written.slice(-MAX_SESSION_NOTES);
  const notes = newest.map((note) => {
    if (fits(note)) return note;
    let text = '';
    for (const char of note) {
      if (!fits(`${text}${char}…`)) break;
      text += char;
    }
    return `${text}…`;
  });
  const whole = written.length === notes.length && notes.every((note, i) => note === newest[i]);
  return {
    authority: 'historical',
    writtenBy: 'agent',
    notes,
    ...(!whole && { read: `cleo session show ${sessionId} --full` }),
  };
}

/**
 * Strip empty arrays from a handoff data object.
 *
 * Empty `tasksCompleted`, `tasksCreated`, `nextSuggested`, `openBlockers`,
 * and `openBugs` arrays add JSON weight without actionable content for a new
 * orchestrator session. This function removes only the zero-length arrays;
 * non-empty ones are preserved as-is.
 *
 * Only zero-length ARRAYS are dropped. Scalar keys are retained deliberately —
 * `note`, `noteChars`, `nextAction` and `nextActionChars` especially: GH #1277
 * was caused by `note` (and its twin `nextAction`) being absent
 * rather than `null`, which made a note-free handoff byte-identical to a lost
 * one. **Do not add any of those four to the strip list** — a `null` note is a
 * recorded answer and must survive to the consumer. The briefing contract rule
 * `'lastSession.handoff': { requireKeys: ['note', 'nextAction'] }` fails the
 * briefing if this is ever undone.
 *
 * @param handoff - Raw handoff data from the last session.
 * @returns Handoff with empty array fields omitted; scalar keys untouched.
 *
 * @task T9964
 * @task T12159
 */
function cleanHandoff(handoff: HandoffData): HandoffData {
  // Build a mutable copy. We cast to a plain record to permit `delete` on
  // optional array fields — `HandoffData` keys are all declared non-optional
  // but the runtime intent is to drop zero-length arrays before serialisation.
  const cleaned = { ...handoff } as unknown as Record<string, unknown>;
  const arrayKeys: ReadonlyArray<keyof HandoffData> = [
    'tasksCompleted',
    'tasksCreated',
    'nextSuggested',
    'openBlockers',
    'openBugs',
  ];
  for (const key of arrayKeys) {
    const val = cleaned[key];
    if (Array.isArray(val) && val.length === 0) {
      delete cleaned[key];
    }
  }
  // Never inherit a claim of live verification from stored session text.
  delete cleaned['actionPrStatus'];
  if (handoff.nextAction || handoff.continuation?.nextActions?.length)
    cleaned['actionPrStatus'] = 'unknown';
  return cleaned as unknown as HandoffData;
}

/**
 * Read one recovery section of the briefing on its own (T15051), the same way
 * {@link computeBriefing} builds it but without computing the rest of the
 * briefing (task ranking, knowledge doctor, retrieval bundle). `memoryContext`
 * keeps its full titles; the caller bounds the whole section.
 *
 * @param projectRoot - Project root.
 * @param section - The recovery section.
 * @param scope - The briefing scope (`global` or `epic:T###`); `lastSession`
 *   and `memoryContext` are filtered by it.
 * @returns The section, or null when the briefing would omit it.
 * @task T15051
 */
export async function computeBriefingRecoverySection(
  projectRoot: string,
  section: BriefingRecoverySection,
  scope?: string,
): Promise<SessionBriefing[BriefingRecoverySection] | null> {
  if (section === 'projectHandoff') {
    const aggregated = await getProjectHandoff(projectRoot);
    return aggregated.workstreams.length > 0 ? aggregated : null;
  }
  if (section === 'resume') {
    const { computeResumeSummary } = await import('./resume-board.js');
    return computeResumeSummary(projectRoot);
  }
  const accessor = await getTaskAccessor(projectRoot);
  const scopeFilter = await parseScope(scope, accessor);
  if (section === 'memoryContext') {
    const { getSessionMemoryContext } = await import('../memory/session-memory.js');
    return getSessionMemoryContext(projectRoot, scopeFilter);
  }
  const lastSession = await computeLastSession(projectRoot, scopeFilter);
  if (!lastSession) return null;
  return {
    ...lastSession,
    handoff: cleanHandoff(lastSession.handoff),
    authority: 'historical',
    ...(await liveNextSuggested(lastSession.handoff, new Map(), accessor)),
  };
}

/**
 * Annotate a historical handoff's `nextSuggested` ids with their LIVE status
 * (T12660). The handoff is a snapshot; without this a done or cancelled id
 * read as current advice.
 *
 * @param handoff - The recorded handoff.
 * @param taskMap - Live tasks by id.
 * @returns `{ nextSuggestedLive }`, or `{}` when nothing was suggested.
 */
async function liveNextSuggested(
  handoff: HandoffData,
  taskMap: ReadonlyMap<string, Task>,
  accessor: DataAccessor,
): Promise<Pick<LastSessionInfo, 'nextSuggestedLive'>> {
  const ids = handoff.nextSuggested ?? [];
  if (ids.length === 0) return {};
  // T14453: the open-task map omits finished tasks; read those by id.
  const unlisted = ids.filter((id) => !taskMap.has(id));
  const statuses = new Map([...taskMap].map(([id, task]) => [id, task.status] as const));
  if (unlisted.length > 0) {
    const wanted = new Set(unlisted);
    for (const task of (await accessor.queryTasks({ ids: unlisted, summary: true })).tasks)
      if (wanted.has(task.id)) statuses.set(task.id, task.status);
  }
  return {
    nextSuggestedLive: ids.map((id) => {
      const status = statuses.get(id);
      return { id, status: status ?? 'missing', stale: staleFocusPointer(id, status) !== null };
    }),
  };
}

/**
 * Post-process a `RetrievalBundle` to suppress noisy fields in default mode.
 *
 * Rules applied (T9974 / T9964):
 * - `warm.peerPatterns`: stripped unless `debug` is true
 * - `cold.userProfile`: stripped unless `withProfile` is true
 * - `warm.peerLearnings`: stripped to `{id, insight_title, createdAt, _next}`
 *   unless `memoryDetail` is true. Capped at {@link MAX_PEER_LEARNINGS_DIET}.
 *   The `insight` body field is renamed to `insight_title` and is a truncated
 *   preview (first 80 chars) for orientation. Full text via `--memory-detail`.
 * - `warm.decisions`: stripped to `{id, decision_title, createdAt, _next}`
 *   unless `memoryDetail` is true. Capped at {@link MAX_DECISIONS_DIET}.
 * - `hot.sessionNarrative`: the key is retained in the type but callers
 *   building the final envelope should omit it when empty.
 * - Token counts are recomputed from the diet output so consumers see the
 *   actual post-diet token estimate.
 *
 * This keeps `buildRetrievalBundle` unchanged (backward-compat) and applies
 * the diet at the briefing layer only.
 *
 * @param bundle - Raw bundle from `buildRetrievalBundle`.
 * @param opts   - Diet options.
 * @returns A new bundle with noise fields suppressed.
 *
 * @task T9974
 * @task T9964
 */
function applyBriefingDiet(
  bundle: RetrievalBundle,
  opts: { debug: boolean; withProfile: boolean; memoryDetail: boolean },
): RetrievalBundle {
  // peerLearnings: in diet mode emit {id, insight (80-char preview), createdAt}
  // with a _next hint for fetching full text. Full insight is preserved when memoryDetail=true.
  // RetrievalLearning does not declare _next — cast to include the extension field.
  type DietLearning = import('@cleocode/contracts').RetrievalLearning & {
    _next?: Record<string, string>;
  };
  const peerLearnings: DietLearning[] = opts.memoryDetail
    ? bundle.warm.peerLearnings
    : bundle.warm.peerLearnings.slice(0, MAX_PEER_LEARNINGS_DIET).map(
        (l): DietLearning => ({
          id: l.id,
          insight: truncateString(l.insight, MAX_MEMORY_TITLE_LEN_DIET),
          createdAt: l.createdAt,
          ...(l.provenanceClass !== undefined ? { provenanceClass: l.provenanceClass } : {}),
          _next: { fetch: `cleo memory fetch ${l.id}` },
        }),
      );

  // decisions: in diet mode emit {id, decision (80-char preview), createdAt}
  // with a _next hint for fetching full text. Full body preserved when memoryDetail=true.
  // RetrievalDecision does not declare _next — cast to include the extension field.
  type DietDecision = import('@cleocode/contracts').RetrievalDecision & {
    _next?: Record<string, string>;
  };
  const decisions: DietDecision[] = opts.memoryDetail
    ? bundle.warm.decisions
    : bundle.warm.decisions.slice(0, MAX_DECISIONS_DIET).map(
        (d): DietDecision => ({
          id: d.id,
          decision: truncateString(d.decision, MAX_MEMORY_TITLE_LEN_DIET),
          createdAt: d.createdAt,
          ...(d.provenanceClass !== undefined ? { provenanceClass: d.provenanceClass } : {}),
          _next: { fetch: `cleo memory fetch ${d.id}` },
        }),
      );

  // RetrievalBundle.warm expects the base types; DietLearning/DietDecision are
  // structural supertypes so the cast is safe — the extra `_next` field is
  // present at runtime and surfaced in JSON serialisation.
  const dietBundle: RetrievalBundle = {
    cold: {
      userProfile: opts.withProfile ? bundle.cold.userProfile : [],
      peerInstructions: bundle.cold.peerInstructions,
      sigilCard: bundle.cold.sigilCard,
    },
    warm: {
      peerLearnings: peerLearnings as import('@cleocode/contracts').RetrievalLearning[],
      peerPatterns: opts.debug ? bundle.warm.peerPatterns : [],
      decisions: decisions as import('@cleocode/contracts').RetrievalDecision[],
    },
    hot: {
      // Drop sessionNarrative entirely when it is an empty string — keeps the
      // serialised envelope clean (avoids `"sessionNarrative": ""`).
      sessionNarrative: bundle.hot.sessionNarrative,
      recentObservations: bundle.hot.recentObservations,
      activeTasks: bundle.hot.activeTasks,
    },
    tokenCounts: bundle.tokenCounts,
  };

  // Recompute token estimates after diet so consumers see post-diet cost.
  // Simple heuristic: 1 token ≈ 4 chars (conservative, consistent with
  // the estimateTokens() function in brain-retrieval.ts).
  const estimate = (s: string): number => Math.ceil(s.length / 4);
  let warmTokens = 0;
  for (const l of dietBundle.warm.peerLearnings) warmTokens += estimate(l.insight);
  for (const p of dietBundle.warm.peerPatterns) warmTokens += estimate(p.pattern);
  for (const d of dietBundle.warm.decisions) warmTokens += estimate(d.decision);
  let coldTokens = 0;
  for (const t of dietBundle.cold.userProfile)
    coldTokens += estimate(`${t.traitKey}:${t.traitValue}`);
  coldTokens += estimate(dietBundle.cold.peerInstructions);
  let hotTokens = estimate(dietBundle.hot.sessionNarrative);
  for (const o of dietBundle.hot.recentObservations) hotTokens += estimate(o.narrative || o.title);
  for (const t of dietBundle.hot.activeTasks) hotTokens += estimate(`${t.id} ${t.title}`);

  dietBundle.tokenCounts = {
    cold: coldTokens,
    warm: warmTokens,
    hot: hotTokens,
    total: coldTokens + warmTokens + hotTokens,
  };

  return dietBundle;
}

/**
 * Apply the diet filter to `BriefingDocsContext`:
 * - drop `relatedDocs` entries that have no `slug` (cannot be fetched by name)
 * - cap `relatedDocs` at {@link MAX_RELATED_DOCS_DIET}
 * - filter out `relatedDocs` entries older than {@link RELATED_DOCS_RECENCY_MS}
 *   when a scope is active (no-scope = no recency filter, avoids over-trimming
 *   global breadth views)
 *
 * `currentTaskDocs` are left untouched — they are always relevant.
 *
 * @param ctx   - Raw docs context from `computeDocsContext`.
 * @param scope - Optional scope string from briefing params.
 * @returns Filtered docs context.
 *
 * @task T9974
 * @task T9964
 */
function applyDocsFilter(ctx: BriefingDocsContext, scope: string | undefined): BriefingDocsContext {
  const now = Date.now();
  const applyRecency = scope !== undefined && scope !== 'global';

  // T9964: drop entries without a slug — useless to a fresh agent that cannot
  // fetch the doc by name (only attachmentId would remain, which is opaque).
  let filtered = ctx.relatedDocs.filter((doc) => Boolean(doc.slug));

  if (applyRecency) {
    filtered = filtered.filter((doc) => {
      const ageMs = now - new Date(doc.createdAt).getTime();
      return ageMs <= RELATED_DOCS_RECENCY_MS;
    });
  }

  // Always cap to MAX_RELATED_DOCS_DIET regardless of recency filter
  filtered = filtered.slice(0, MAX_RELATED_DOCS_DIET);

  const totalDocs = ctx.currentTaskDocs.length + filtered.length;

  return {
    currentTaskDocs: ctx.currentTaskDocs,
    relatedDocs: filtered,
    totalDocs,
  };
}

// ─── Max per-task doc refs in briefing output ─────────────────────────────────
const MAX_DOCS_PER_TASK = 10;
/** Maximum number of related-task doc entries in the briefing (across all tasks). */
const MAX_RELATED_DOCS = 20;

/**
 * Compute the docs context pillar for the session briefing.
 *
 * Queries the attachment store (tasks.db) for:
 * - Attachments on the currently focused task (if any).
 * - Attachments on any in-scope task that has at least one attachment,
 *   up to {@link MAX_RELATED_DOCS} entries total.
 *
 * When a `scopeFilter` is provided, `relatedDocs` are ranked so that
 * docs owned by tasks that fall within the scope appear before unrelated
 * docs (T9967). Within each group the ordering is `createdAt DESC` so the
 * most-recent scope-relevant doc wins when the 5-entry cap is applied by
 * {@link applyDocsFilter}.
 *
 * All queries are best-effort: individual task failures are swallowed so
 * that a corrupt attachment ref never blocks the briefing.
 *
 * @param projectRoot   - Absolute path to the project root.
 * @param currentTaskId - ID of the currently focused task (may be undefined).
 * @param tasks         - All tasks loaded by computeBriefing.
 * @param scopeTaskIds  - Optional set of in-scope task IDs (undefined = all).
 * @param scopeFilter   - Optional scope filter used to rank relatedDocs (T9967).
 * @returns Docs context with current-task refs and related refs, or undefined
 *          when no attachments exist.
 *
 * @task T1616
 * @epic T1611
 */
async function computeDocsContext(
  projectRoot: string,
  currentTaskId: string | undefined,
  accessor: DataAccessor,
  scopeTaskIds: Set<string> | undefined,
  scopeFilter?: { type: 'global' | 'epic'; epicId?: string },
): Promise<BriefingDocsContext | undefined> {
  // Dynamically import the attachment store to avoid mandatory hard deps.
  const { createAttachmentStore } = await import('../store/attachment-store.js');
  const store = createAttachmentStore();

  /**
   * Convert one AttachmentMetadata record into a BriefingDocRef.
   *
   * T9964: Also fetches slug + type from the extras column so consumers can
   * identify documents by name (not just opaque attachmentId). Entries without
   * a slug are returned with slug=undefined so callers can drop them when the
   * identifier is required for a `cleo docs fetch` operation.
   */
  async function toDocRef(taskId: string, meta: AttachmentMetadata): Promise<BriefingDocRef> {
    const att = meta.attachment;
    const base: BriefingDocRef = {
      taskId,
      attachmentId: meta.id,
      kind: att.kind,
      ...(att.description ? { description: att.description } : {}),
      ...(att.labels?.length ? { labels: att.labels } : {}),
      createdAt: meta.createdAt,
    };
    // Best-effort: fetch slug + type extras; failure is non-fatal.
    try {
      const extras = await store.getExtras(meta.id, projectRoot);
      if (extras?.slug) base.slug = extras.slug;
      if (extras?.type) base.type = extras.type;
    } catch {
      // extras unavailable — proceed without slug/type
    }
    // T14110: never surface a superseded doc as current — name its replacement.
    if (base.slug) {
      try {
        const { readDocLineage } = await import('../docs/lineage.js');
        const lineage = await readDocLineage(projectRoot, base.slug);
        if (lineage && lineage.currentSlug !== base.slug) {
          base.replaces = base.slug;
          base.slug = lineage.currentSlug;
        }
        if (lineage?.successorRemoved) base.successorRemoved = lineage.successorRemoved;
        if (lineage?.noCurrentDoc) base.noCurrentDoc = true;
      } catch {
        // lineage unavailable — keep the doc as attached
      }
    }
    return base;
  }

  /**
   * Drop only a REPLACED entry whose current doc is already listed (two
   * superseded docs can share one replacement). A doc with no supersession
   * data is never dropped: it stays exactly as attached.
   */
  const dedupe = (refs: BriefingDocRef[], seen: Set<string>): BriefingDocRef[] =>
    refs.filter((r) => {
      if (!r.slug) return true;
      if (r.replaces !== undefined && seen.has(r.slug)) return false;
      seen.add(r.slug);
      return true;
    });

  // 1. Fetch attachments for the currently focused task.
  const currentTaskDocs: BriefingDocRef[] = [];
  if (currentTaskId) {
    try {
      const metas = await store.listByOwner('task', currentTaskId, projectRoot);
      for (const meta of metas.slice(0, MAX_DOCS_PER_TASK)) {
        currentTaskDocs.push(await toDocRef(currentTaskId, meta));
      }
    } catch {
      // Attachment store unavailable for this task — proceed without
    }
  }

  // 2. Fetch attachments for in-scope tasks (excluding the current task).
  // Guard: only populate relatedDocs when there is a focused task — without a
  // currentTaskId the filter `task.id !== currentTaskId` is trivially satisfied
  // for every task, causing all attachments in the project to be shipped.
  const relatedDocs: BriefingDocRef[] = [];

  const seenSlugs = new Set<string>();
  const currentDocs = dedupe(currentTaskDocs, seenSlugs);
  currentTaskDocs.length = 0;
  currentTaskDocs.push(...currentDocs);

  if (currentTaskId === undefined) {
    return currentTaskDocs.length > 0
      ? { currentTaskDocs, relatedDocs, totalDocs: currentTaskDocs.length }
      : undefined;
  }

  // T14453: only tasks that own an attachment, read by id in the task list's
  // order, instead of every task in the store.
  // T14682: scope membership of those owners, any status (the open-task scope
  // set leaves out finished owners whose docs the briefing still shows).
  const owners = new Set(await store.listOwnerIds('task', projectRoot));
  const epicId = scopeFilter?.type === 'epic' ? scopeFilter.epicId : undefined;
  const docScope =
    epicId && owners.size > 0 ? await idsInSubtree(accessor, epicId, [...owners]) : undefined;
  const candidateTasks =
    owners.size === 0
      ? []
      : (await accessor.queryTasks({ ids: [...owners], summary: true })).tasks.filter(
          (task) =>
            owners.has(task.id) &&
            task.id !== currentTaskId &&
            (!scopeTaskIds || (docScope?.has(task.id) ?? false)),
        );

  for (const t of candidateTasks) {
    if (relatedDocs.length >= MAX_RELATED_DOCS) break;

    const task = t as { id: string };
    try {
      const metas = await store.listByOwner('task', task.id, projectRoot);
      for (const meta of metas.slice(0, MAX_DOCS_PER_TASK)) {
        if (relatedDocs.length >= MAX_RELATED_DOCS) break;
        relatedDocs.push(await toDocRef(task.id, meta));
      }
    } catch {
      // Attachment store unavailable for this task — proceed without
    }
  }

  // ── T9967: Rank relatedDocs so scope-relevant docs surface first ────────────
  // When a scope is active (auto-detected or explicit), docs owned by tasks in
  // that scope are ranked above unrelated docs. Within each group, entries are
  // ordered by createdAt DESC so the most-recent doc wins when applyDocsFilter
  // applies the 5-entry cap.
  //
  // This ranking happens before the cap so that scope-relevant docs are not
  // accidentally pushed out by older unrelated docs that happen to sort earlier
  // in the task iteration order.
  if (scopeFilter?.type === 'epic' && scopeFilter.epicId) {
    // Build a ranking scope that includes the epic root and all its descendants.
    // When scopeTaskIds is already set it covers exactly this set — reuse it.
    // When scopeTaskIds is undefined (global mode but auto-detected epic scope),
    // build the ranking set on the fly without modifying the filter.
    const rankingScope: Set<string> = docScope ?? new Set<string>();

    relatedDocs.sort((a, b) => {
      const aInScope = rankingScope.has(a.taskId) ? 0 : 1;
      const bInScope = rankingScope.has(b.taskId) ? 0 : 1;
      if (aInScope !== bInScope) return aInScope - bInScope;
      // Within the same group, sort by createdAt DESC (most recent first).
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
  }

  const related = dedupe(relatedDocs, seenSlugs);
  relatedDocs.length = 0;
  relatedDocs.push(...related);

  const totalDocs = currentTaskDocs.length + relatedDocs.length;

  // Return undefined when no docs exist — avoids polluting the briefing with an
  // empty docs pillar when the attachment store is empty.
  if (totalDocs === 0) return undefined;

  return { currentTaskDocs, relatedDocs, totalDocs };
}

// ---------------------------------------------------------------------------
// BriefingFieldContract assertion (T1905 / BBTT-W1-3)
// ---------------------------------------------------------------------------

/**
 * The contract `cleo briefing` evaluates on every call.
 *
 * Exported so the rules are assertable in isolation — a rule that only exists
 * inline in the call site can be removed without a test noticing, which is how
 * the shape this contract guards regressed twice before (GH #1243, GH #1242).
 *
 * @returns The default {@link BriefingFieldContract}.
 *
 * @task T1905
 * @task T12159
 */
export function getDefaultBriefingContract(): BriefingFieldContract {
  return {
    nextTasks: { dedupBy: 'id' },
    openBugs: { dedupBy: 'id' },
    blockedTasks: { dedupBy: 'id' },
    activeEpics: { dedupBy: 'id' },
    // GH #1277 — a handoff that recorded no note (or no next action) must say
    // so with `null`, never by omitting the key. BOTH fields are named: a rule
    // that guards one field of an object while its twin carries the identical
    // defect knowingly under-covers the object it names.
    'lastSession.handoff': { requireKeys: ['note', 'nextAction'] },
  };
}

/**
 * Evaluate a {@link BriefingFieldContract} against a computed briefing and
 * return an array of {@link ContractViolation} entries.
 *
 * Each named rule in `contract` is checked against the corresponding section
 * of `briefing`. Violations are emitted for:
 * - `stale` — any item whose `capturedAt` / `createdAt` timestamp is older
 *   than `rule.maxAgeDays`.
 * - `duplicate` — two or more items share the same value for `rule.dedupBy`.
 * - `excluded-provenance` — any item whose `provenance` property matches a
 *   tag in `rule.excludeProvenance`.
 *
 * Returns an empty array when the briefing satisfies all rules.
 *
 * @param briefing  - The output of {@link computeBriefing}.
 * @param contract  - Field-level constraint rules.
 * @returns Array of violations (empty = compliant).
 *
 * @task T1905
 */
export function assertBriefingContract(
  briefing: SessionBriefing,
  contract: BriefingFieldContract,
): ContractViolation[] {
  const violations: ContractViolation[] = [];
  const nowMs = Date.now();

  for (const [field, rule] of Object.entries(contract)) {
    if (!rule) continue;

    // Resolve the field value from the briefing (supports nested paths via dot notation)
    const items = resolveBriefingField(briefing, field);

    // 0. Required-key check (GH #1277). Runs BEFORE the array guard because it
    //    is the one rule that applies to OBJECT-valued fields. A missing key is
    //    a violation; an explicit `null` is not — that is the whole distinction
    //    the rule exists to enforce. A field that is absent entirely (no last
    //    session at all) is skipped: firing there would make the rule
    //    permanently red on every fresh project, and a rule that is always red
    //    is a rule nobody reads.
    if (rule.requireKeys && rule.requireKeys.length > 0) {
      if (items !== null && items !== undefined && typeof items === 'object') {
        const obj = items as Record<string, unknown>;
        const missing = rule.requireKeys.filter((k) => !(k in obj));
        if (missing.length > 0) {
          violations.push({
            field,
            message: `${field} omits required key(s): ${missing.join(', ')} — an absent key is indistinguishable from a recorded-empty one (GH #1277); emit null instead`,
            kind: 'missing-key',
            severity: 'P1',
          });
        }
      }
    }

    if (!Array.isArray(items)) continue;

    // 1. Staleness check
    if (rule.maxAgeDays !== undefined) {
      const maxAgeMs = rule.maxAgeDays * 24 * 60 * 60 * 1000;
      for (const item of items) {
        const ts =
          (item as Record<string, unknown>)['capturedAt'] ??
          (item as Record<string, unknown>)['createdAt'];
        if (typeof ts === 'string') {
          const ageMs = nowMs - new Date(ts).getTime();
          if (ageMs > maxAgeMs) {
            violations.push({
              field,
              message: `${field} contains item older than ${rule.maxAgeDays}d (age: ${Math.round(ageMs / 86_400_000)}d)`,
              kind: 'stale',
              severity: 'P1',
            });
            break; // one violation per field
          }
        }
      }
    }

    // 2. Duplicate check
    if (rule.dedupBy) {
      const seen = new Set<unknown>();
      for (const item of items) {
        const key = (item as Record<string, unknown>)[rule.dedupBy];
        if (key !== undefined) {
          if (seen.has(key)) {
            violations.push({
              field,
              message: `${field} contains duplicate items with ${rule.dedupBy}=${String(key)}`,
              kind: 'duplicate',
              severity: 'P1',
            });
            break;
          }
          seen.add(key);
        }
      }
    }

    // 3. Excluded-provenance check
    if (rule.excludeProvenance && rule.excludeProvenance.length > 0) {
      const banned = new Set(rule.excludeProvenance);
      for (const item of items) {
        const prov = (item as Record<string, unknown>)['provenance'];
        if (typeof prov === 'string' && banned.has(prov as never)) {
          violations.push({
            field,
            message: `${field} contains item with excluded provenance "${prov}"`,
            kind: 'excluded-provenance',
            severity: 'P0',
          });
          break;
        }
      }
    }
  }

  return violations;
}

/**
 * Resolve a briefing field by name (dot-notation supported).
 * Returns the value or undefined when not found.
 */
function resolveBriefingField(briefing: SessionBriefing, field: string): unknown {
  const parts = field.split('.');
  let cur: unknown = briefing;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
