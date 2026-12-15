/**
 * `cleo resume`: the whole project board in one call (T14919).
 *
 * A fresh agent that knows only the project path (no task id, session id, doc
 * slug or persona) reads every open task grouped by state class, whole-store
 * counts, per-epic rollups, the merge queue, the owner's open questions,
 * stalled background jobs and the agents to respawn, each with the command
 * that continues it. The board is read from the store, never from the last
 * session's handoff, so ending a small worker never replaces the map.
 *
 * Every open-task read is uncapped summary rows (the briefing's 2,000-row cap
 * does not apply); only the returned page loads full rows. No embeddings.
 *
 * @task T14919
 */

import type {
  EvidenceAtom,
  LinkedPr,
  ResumeBackgroundJob,
  ResumeBoard,
  ResumeBranch,
  ResumeCoverage,
  ResumeEpicRollup,
  ResumeEvidence,
  ResumeMergeQueue,
  ResumeOwnerItem,
  ResumeRespawn,
  ResumeSessionNote,
  ResumeStateClass,
  ResumeStateCounts,
  ResumeSummary,
  ResumeTask,
  ResumeWaitingOnGroups,
  Task,
  TaskStatus,
} from '@cleocode/contracts';
import { TASK_STATUSES, TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import type { DataAccessor } from '../store/data-accessor.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { claimClockNow, isLiveClaim } from '../store/task-claim.js';
import {
  getReadinessDependencyBlockers,
  loadReadinessDependencyLookup,
} from '../tasks/dependency-check.js';
import { OWNER_DECISION_LABEL } from '../tasks/owner-ask.js';

/** State classes in board order: work in hand first, then what waits, then what can start. */
export const RESUME_STATE_ORDER: readonly ResumeStateClass[] = [
  'active',
  'paused',
  'waiting-on-owner',
  'blocked',
  'ready',
  'proposed',
];

/** Default page size for tasks and epics. */
export const RESUME_DEFAULT_LIMIT = 50;

/** The command that prints the whole board. */
const RESUME_COMMAND = 'cleo resume';

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** Options for {@link computeResumeBoard}. */
export interface ResumeBoardOptions {
  /** Only this state class. */
  state?: ResumeStateClass;
  /** Task page size; 0 lists every match. Default {@link RESUME_DEFAULT_LIMIT}. */
  limit?: number;
  /** Tasks skipped before the page. */
  offset?: number;
  /** Read the merge queue from GitHub (default true). */
  prs?: boolean;
  /** Replaces the GitHub merge-queue read (tests). */
  readMergeQueue?: (projectRoot: string) => Promise<ResumeMergeQueue>;
}

/** Every open task classified, read uncapped. */
interface OpenBoard {
  /** Open tasks in board order (state class, priority, store order). */
  tasks: Task[];
  /** State class per task id. */
  classes: Map<string, ResumeStateClass>;
  /** Unfinished dependencies per task id. */
  blockers: Map<string, string[]>;
  /** Sessions still active. */
  activeSessions: Set<string>;
  /** The read instant. */
  now: string;
}

/** A zeroed count per state class. */
function zeroCounts(): ResumeStateCounts {
  return { active: 0, paused: 0, 'waiting-on-owner': 0, blocked: 0, ready: 0, proposed: 0 };
}

/** The state class of one open task. */
function classify(
  task: Task,
  blockers: readonly string[],
  activeSessions: ReadonlySet<string>,
  now: string,
): ResumeStateClass {
  if (task.status === 'proposed') return 'proposed';
  // T14921: a task that records it waits on the owner is parked on the owner.
  if (task.waitingOn === 'owner') return 'waiting-on-owner';
  if (task.status === 'blocked')
    return task.labels?.includes(OWNER_DECISION_LABEL) ? 'waiting-on-owner' : 'blocked';
  if (task.claim) {
    if (!isLiveClaim(task.claim, now) || !activeSessions.has(task.claim.sessionId)) return 'paused';
    return 'active';
  }
  return blockers.length > 0 ? 'blocked' : 'ready';
}

/**
 * Read and classify every open task, uncapped.
 *
 * @param accessor - Task store.
 * @returns The classified open board.
 */
async function readOpenBoard(accessor: DataAccessor): Promise<OpenBoard> {
  const now = claimClockNow();
  const { tasks } = await accessor.queryTasks({
    excludeStatus: [...TERMINAL_TASK_STATUSES],
    summary: true,
  });
  const lookup = await loadReadinessDependencyLookup(tasks, accessor);
  const activeSessions = new Set(
    (await accessor.loadSessions({ status: 'active' })).map((session) => session.id),
  );
  const classes = new Map<string, ResumeStateClass>();
  const blockers = new Map<string, string[]>();
  for (const task of tasks) {
    const blocking = getReadinessDependencyBlockers(task.depends, lookup);
    blockers.set(task.id, blocking);
    classes.set(task.id, classify(task, blocking, activeSessions, now));
  }
  const order = new Map(tasks.map((task, index) => [task.id, index]));
  const rank = (task: Task): number[] => [
    RESUME_STATE_ORDER.indexOf(classes.get(task.id) ?? 'ready'),
    PRIORITY_RANK[task.priority] ?? 4,
    order.get(task.id) ?? 0,
  ];
  const sorted = [...tasks].sort((a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return (ra[i] ?? 0) - (rb[i] ?? 0);
    return 0;
  });
  return { tasks: sorted, classes, blockers, activeSessions, now };
}

/** Ids of one class, in board order, up to `max`. */
function idsOf(board: OpenBoard, state: ResumeStateClass, max: number): string[] {
  return board.tasks
    .filter((task) => board.classes.get(task.id) === state)
    .slice(0, max)
    .map((task) => task.id);
}

/**
 * Open tasks grouped by their stored `waitingOn` value (T14921), in board
 * order: every value with its count and up to `max` ids.
 */
function groupByWaitingOn(board: OpenBoard, max: number): ResumeWaitingOnGroups {
  const empty = (): { count: number; ids: string[] } => ({ count: 0, ids: [] });
  const groups: ResumeWaitingOnGroups = {
    owner: empty(),
    person: empty(),
    pr: empty(),
    lab: empty(),
    ci: empty(),
  };
  for (const task of board.tasks) {
    if (!task.waitingOn) continue;
    const group = groups[task.waitingOn];
    group.count++;
    if (group.ids.length < max) group.ids.push(task.id);
  }
  return groups;
}

/** Whole-store counts and the classified open counts. */
async function summarize(accessor: DataAccessor, board: OpenBoard): Promise<ResumeSummary> {
  const totals: ResumeSummary['totals'] = { all: 0 };
  for (const status of TASK_STATUSES) {
    const count = await accessor.countTasks({ status });
    totals[status as TaskStatus] = count;
    totals.all += count;
  }
  const open = zeroCounts();
  for (const state of board.classes.values()) open[state]++;
  return {
    totals,
    open,
    respawn: idsOf(board, 'paused', 20),
    waitingOn: groupByWaitingOn(board, 20),
    waitingOnOwner: idsOf(board, 'waiting-on-owner', 20),
    ready: idsOf(board, 'ready', 10),
    next: RESUME_COMMAND,
  };
}

/**
 * The compact board summary `cleo briefing` and `cleo session start` carry by
 * default (T14919): whole-store counts, open counts per state class, and the
 * work to respawn, answer or start. Reads only the task store.
 *
 * @param projectRoot - Project root.
 * @returns The summary; `next` names the command that prints the whole board.
 * @example
 * ```ts
 * const { open, respawn } = await computeResumeSummary(root);
 * ```
 */
export async function computeResumeSummary(projectRoot: string): Promise<ResumeSummary> {
  const accessor = await getTaskAccessor(projectRoot);
  return summarize(accessor, await readOpenBoard(accessor));
}

/** One short label per evidence atom. */
function atomLabel(atom: EvidenceAtom): string {
  switch (atom.kind) {
    case 'commit':
      return `commit:${atom.shortSha}`;
    case 'files':
      return `files:${atom.files.length}`;
    case 'tool':
      return `tool:${atom.tool}`;
    default:
      return atom.kind;
  }
}

/**
 * The newest gate evidence on a task.
 *
 * @param task - A full task row (summary rows carry no verification).
 * @returns The newest evidence, or null when none was recorded.
 */
export function lastEvidenceOf(task: Task): ResumeEvidence | null {
  let newest: ResumeEvidence | null = null;
  for (const [gate, evidence] of Object.entries(task.verification?.evidence ?? {})) {
    if (!evidence || (newest && evidence.capturedAt <= newest.capturedAt)) continue;
    newest = {
      gate,
      capturedAt: evidence.capturedAt,
      capturedBy: evidence.capturedBy,
      atoms: evidence.atoms.map(atomLabel),
    };
  }
  return newest;
}

/** The nearest epic ancestor of each open task, loading finished ancestors by id. */
async function nearestEpics(
  accessor: DataAccessor,
  open: readonly Task[],
): Promise<{ epicOf: Map<string, string | null>; byId: Map<string, Task> }> {
  const byId = new Map(open.map((task) => [task.id, task]));
  for (let depth = 0; depth < 32; depth++) {
    const missing = [
      ...new Set(
        [...byId.values()]
          .map((task) => task.parentId)
          .filter((id): id is string => !!id && !byId.has(id)),
      ),
    ];
    if (missing.length === 0) break;
    const { tasks } = await accessor.queryTasks({ ids: missing, summary: true });
    if (tasks.length === 0) break;
    for (const task of tasks) byId.set(task.id, task);
  }
  const epicOf = new Map<string, string | null>();
  for (const task of open) {
    let parentId = task.parentId ?? null;
    let epic: string | null = null;
    for (let hop = 0; parentId && hop < 32; hop++) {
      const parent = byId.get(parentId);
      if (!parent) break;
      if (parent.type === 'epic') {
        epic = parent.id;
        break;
      }
      parentId = parent.parentId ?? null;
    }
    epicOf.set(task.id, epic);
  }
  return { epicOf, byId };
}

/** Coverage of a page. */
function coverage(
  matched: number,
  returned: number,
  offset: number,
  limit: number,
): ResumeCoverage {
  return { matched, returned, offset, limit, truncated: offset + returned < matched };
}

/** Epic rollups: open work per state class, completion over every descendant. */
async function rollupEpics(
  accessor: DataAccessor,
  board: OpenBoard,
  epicOf: ReadonlyMap<string, string | null>,
  byId: ReadonlyMap<string, Task>,
  limit: number,
): Promise<ResumeBoard['epics']> {
  const open = new Map<string, ResumeStateCounts>();
  for (const task of board.tasks) {
    if (task.type === 'epic' && !open.has(task.id)) open.set(task.id, zeroCounts());
    const epic = epicOf.get(task.id);
    if (!epic) continue;
    const counts = open.get(epic) ?? zeroCounts();
    counts[board.classes.get(task.id) ?? 'ready']++;
    open.set(epic, counts);
  }
  const openTotal = (counts: ResumeStateCounts): number =>
    Object.values(counts).reduce((sum, n) => sum + n, 0);
  const ranked = [...open.entries()].sort((a, b) => openTotal(b[1]) - openTotal(a[1]));
  const page = limit === 0 ? ranked : ranked.slice(0, limit);
  const completion = await accessor.countSubtreeCompletion(page.map(([id]) => id));
  const items: ResumeEpicRollup[] = page.map(([epicId, counts]) => ({
    epicId,
    title: byId.get(epicId)?.title ?? '',
    total: completion.get(epicId)?.total ?? null,
    finished: completion.get(epicId)?.finished ?? null,
    open: counts,
  }));
  return { coverage: coverage(ranked.length, items.length, 0, limit), items };
}

/** Run a source; a failure becomes a warning and the fallback. */
async function guarded<T>(
  warnings: string[],
  source: string,
  read: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    warnings.push(`${source}: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

/** Local worktree branches by the task they name. */
async function readBranches(projectRoot: string): Promise<Map<string, ResumeBranch>> {
  const { enumerateWorktrees, taskIdFromBranch } = await import('../worktree/list.js');
  const branches = new Map<string, ResumeBranch>();
  for (const entry of enumerateWorktrees(projectRoot)) {
    const taskId = taskIdFromBranch(entry.branch);
    if (taskId)
      branches.set(taskId, { branch: entry.branch, head: entry.head, worktreePath: entry.path });
  }
  return branches;
}

/**
 * The merge queue as a dry-run merge train judges it: each open PR's head,
 * review state and CI state, and the tasks its body names. Writes nothing.
 *
 * @param projectRoot - Project root.
 * @returns The queue.
 */
export async function readMergeQueue(projectRoot: string): Promise<ResumeMergeQueue> {
  const { defaultMergeTrainDeps, runMergeTrain } = await import('../tasks/merge-train.js');
  const { parseMergeDirectives } = await import('../tasks/merge-close.js');
  const deps = await defaultMergeTrainDeps(projectRoot);
  const bodies = new Map<number, string>();
  const github = {
    ...deps.github,
    async openPrs() {
      const prs = await deps.github.openPrs();
      for (const pr of prs) bodies.set(pr.number, pr.body);
      return prs;
    },
  };
  const result = await runMergeTrain(projectRoot, {}, { ...deps, github });
  if (!result.ran)
    return { available: false, reason: result.skippedReason ?? result.stopped, prs: [] };
  return {
    available: true,
    ...(result.main ? { main: result.main } : {}),
    prs: result.decisions.map((decision) => ({
      number: decision.prNumber,
      headSha: decision.headSha,
      review: decision.review ?? null,
      action: decision.action,
      reason: decision.reason,
      tasks: parseMergeDirectives(bodies.get(decision.prNumber) ?? '').directives.map(
        (d) => d.taskId,
      ),
    })),
  };
}

/** Non-terminal background jobs no live executor holds. */
async function readStalledJobs(projectRoot: string): Promise<ResumeBackgroundJob[]> {
  const { getDb } = await import('../store/sqlite.js');
  const { DurableJobStore } = await import('../store/background-jobs.js');
  const store = new DurableJobStore(await getDb(projectRoot));
  const taskIdOf = (proposal: string | null): string | null => {
    const match = proposal ? /"taskId"\s*:\s*"(T\d+)"/.exec(proposal) : null;
    return match?.[1] ?? null;
  };
  return (['pending', 'running', 'orphaned'] as const)
    .flatMap((status) => store.list(status))
    .filter((job) => job.ownership !== 'current')
    .map((job) => ({
      id: job.id,
      operation: job.operation,
      status: job.status,
      ownership: job.ownership,
      claimedBy: job.claimedBy ?? null,
      startedAt: job.startedAt,
      taskId: taskIdOf(job.proposalJson),
    }));
}

/** The newest ended sessions with their handoff notes. */
async function readContinuity(accessor: DataAccessor): Promise<ResumeSessionNote[]> {
  const noteOf = (json: string | null | undefined, path: 'note' | 'handoff'): string | null => {
    if (!json) return null;
    try {
      const parsed = JSON.parse(json) as { note?: unknown; handoff?: { note?: unknown } };
      const note = path === 'note' ? parsed.note : parsed.handoff?.note;
      return typeof note === 'string' ? note : null;
    } catch {
      return null;
    }
  };
  return (await accessor.loadSessions({ newestEnded: { limit: 5 } })).map((session) => ({
    id: session.id,
    name: session.name,
    agent: session.agentIdentifier ?? null,
    endedAt: session.endedAt ?? null,
    note: noteOf(session.handoffJson, 'note') ?? noteOf(session.debriefJson, 'handoff'),
  }));
}

/** The spawn command for a task. */
function spawnCommand(taskId: string): string {
  return `cleo orchestrate spawn ${taskId}`;
}

/**
 * Compute the whole project board (`cleo resume`, T14919).
 *
 * Every open task is read uncapped and classified; the task page carries full
 * rows (last evidence), local branch heads, PR heads and spawn commands. Each
 * outside source (GitHub, git worktrees, background jobs, owner questions) is
 * read independently: one that fails is named in `warnings` and the rest of
 * the board still stands.
 *
 * @param projectRoot - Project root.
 * @param options - State filter, paging, and whether to read the merge queue.
 * @returns The board.
 * @example
 * ```ts
 * const board = await computeResumeBoard(root, { state: 'ready', limit: 20 });
 * for (const command of board.spawnCommands) console.log(command);
 * ```
 */
export async function computeResumeBoard(
  projectRoot: string,
  options: ResumeBoardOptions = {},
): Promise<ResumeBoard> {
  const warnings: string[] = [];
  const accessor = await getTaskAccessor(projectRoot);
  const board = await readOpenBoard(accessor);
  const summary = await summarize(accessor, board);

  const owner = await guarded<ResumeOwnerItem[]>(
    warnings,
    'owner questions',
    async () => {
      const { listOpenOwnerQuestions } = await import('../tasks/owner-ask.js');
      return listOpenOwnerQuestions(projectRoot);
    },
    [],
  );
  const decisionOf = new Map(
    owner.flatMap((q): Array<[string, string]> => (q.taskId ? [[q.taskId, q.decisionId]] : [])),
  );
  const prsWanted = options.prs !== false;
  const [branches, mergeQueue, backgroundJobs, continuity] = await Promise.all([
    guarded(
      warnings,
      'worktrees',
      () => readBranches(projectRoot),
      new Map<string, ResumeBranch>(),
    ),
    prsWanted
      ? guarded<ResumeMergeQueue>(
          warnings,
          'merge queue',
          () => (options.readMergeQueue ?? readMergeQueue)(projectRoot),
          { available: false, reason: 'GitHub could not be read', prs: [] },
        )
      : Promise.resolve<ResumeMergeQueue>({
          available: false,
          reason: 'not read (--no-prs)',
          prs: [],
        }),
    guarded(warnings, 'background jobs', () => readStalledJobs(projectRoot), []),
    guarded(warnings, 'sessions', () => readContinuity(accessor), []),
  ]);
  const matching = options.state
    ? board.tasks.filter((task) => board.classes.get(task.id) === options.state)
    : board.tasks;
  const limit = options.limit ?? RESUME_DEFAULT_LIMIT;
  const offset = options.offset ?? 0;
  const page = matching.slice(offset, limit === 0 ? undefined : offset + limit);
  const full = new Map(
    (await accessor.loadTasks(page.map((task) => task.id))).map((task) => [task.id, task]),
  );
  const { epicOf, byId } = await nearestEpics(accessor, board.tasks);
  // T14922: each task's linked PRs (head, CI, verdicts with stale flags) as `cleo review` stores them.
  const linked = await guarded<LinkedPr[]>(
    warnings,
    'linked PRs',
    async () => {
      if (page.length === 0) return [];
      const { linkedPrsFor } = await import('../tasks/pr-link.js');
      return linkedPrsFor(
        projectRoot,
        page.map((task) => task.id),
      );
    },
    [],
  );

  const items: ResumeTask[] = page.map((task) => {
    const stateClass = board.classes.get(task.id) ?? 'ready';
    const claim = task.claim;
    return {
      id: task.id,
      title: task.title,
      type: task.type ?? null,
      priority: task.priority,
      status: task.status,
      stateClass,
      parentId: task.parentId ?? null,
      epicId: epicOf.get(task.id) ?? null,
      blockingDependencies: board.blockers.get(task.id) ?? [],
      blockedReason: task.blockedBy ?? null,
      waitingOnOwner: stateClass === 'waiting-on-owner' || decisionOf.has(task.id),
      ownerDecisionId: decisionOf.get(task.id) ?? null,
      waitingOn: task.waitingOn ?? null,
      claim: claim
        ? {
            agentId: claim.agentId,
            sessionId: claim.sessionId,
            leaseExpiresAt: claim.leaseExpiresAt,
            live: stateClass === 'active',
          }
        : null,
      lastEvidence: lastEvidenceOf(full.get(task.id) ?? task),
      branch: branches.get(task.id) ?? null,
      linkedPrs: linked.filter((pr) => pr.taskId === task.id),
      spawn: stateClass === 'ready' || stateClass === 'paused' ? spawnCommand(task.id) : null,
    };
  });

  const respawn: ResumeRespawn[] = board.tasks
    .filter((task) => board.classes.get(task.id) === 'paused' && task.claim)
    .map((task) => {
      const claim = task.claim as NonNullable<Task['claim']>;
      return {
        taskId: task.id,
        agentId: claim.agentId,
        sessionId: claim.sessionId,
        reason: isLiveClaim(claim, board.now) ? 'session-ended' : 'lease-expired',
        spawn: spawnCommand(task.id),
      };
    });

  return {
    generatedAt: new Date().toISOString(),
    summary,
    tasks: { coverage: coverage(matching.length, items.length, offset, limit), items },
    epics: await rollupEpics(accessor, board, epicOf, byId, RESUME_DEFAULT_LIMIT),
    mergeQueue,
    ownerInput: owner,
    backgroundJobs,
    respawn,
    spawnCommands: [
      ...respawn.map((r) => r.spawn),
      ...idsOf(board, 'ready', 20).map(spawnCommand),
    ].slice(0, 20),
    continuity,
    warnings,
  };
}
