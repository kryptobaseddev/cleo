/**
 * Machine-local lead crash checkpoints (T15649, design slice 6).
 *
 * Intent is written in the task mutation's transaction. The first ordinary lead
 * mutation seeds local facts; later refreshes preserve intent. Only the verified
 * project lead takes the seat: when it is empty, or once its holder ended or is proven dead.
 * Anyone else's checkpoint note is still saved on the task, marked unverified.
 * A transfer is recorded in the checkpoint and keeps the old holder's last one.
 */

import { hash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DataAccessor,
  Session,
  SessionFindResult,
  TransactionAccessor,
} from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { SessionJobInspection } from '@cleocode/contracts/operations/session.js';
import type { LeadQueueItem, ResumeLeadView } from '@cleocode/contracts/resume.js';
import { TERMINAL_TASK_STATUSES } from '@cleocode/contracts/status-registry.js';
import type { Warning } from '@cleocode/lafs';
import { getCleoHome, readDeclaredProjectIdentity } from '@cleocode/paths';
import { and, desc, inArray, isNotNull, ne, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CleoError } from '../errors.js';
import { pushWarning } from '../output.js';
import { atomicWriteJson } from '../store/atomic.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  findHarnessOwner,
  getSession,
  hasLiveParent,
  isChildSession,
  isImplicitSession,
  isParentOver,
  isSessionProvenGone,
  leadSessionFix,
  resolveBoundSessionId,
  sessionsHeldByBindings,
} from '../store/session-store.js';
import { getDb } from '../store/sqlite.js';
import { tryCompareAndSetMetaValue } from '../store/sqlite-data-accessor.js';
import { tasks } from '../store/tasks-schema.js';
import {
  type HandoffSeat,
  isLeadQueue,
  newestLeadHandoff,
  parseLeadCheckpointNote,
} from './handoff-note.js';
import {
  NO_CONVERSATION,
  type Notice,
  noticeKnown,
  notSavedNotice,
  showNotice,
} from './lead-notice.js';
import type { observeLeadSeat, WaitSeat } from './resume-lead.js';
import { isValidSessionId } from './session-id.js';
import { TERMINAL_KEY_SOURCES } from './terminal-identity.js';

/** Schema-metadata key holding the latest machine-local lead checkpoint. */
export const LEAD_CHECKPOINT_KEY = 'lead_checkpoint';
/** Schema-metadata key holding the previous seat holder's last checkpoint. */
export const LEAD_CHECKPOINT_PREVIOUS_KEY = 'lead_checkpoint_previous';
/** Schema-metadata key naming the last lead change the checkpoint did not save. */
export const LEAD_CHECKPOINT_DIRTY_KEY = 'lead_checkpoint_dirty';
/** Longest wait to record a skipped save; the save itself never waits. */
const DIRTY_MARK_WAIT_MS = 250;
/** Minimum interval between mutation-driven writes that change no recorded item. */
export const LEAD_CHECKPOINT_THROTTLE_MS = 60_000;
/** Minimum interval between detached external-fact refreshes. */
export const LEAD_EXTERNAL_CHECKPOINT_THROTTLE_MS = 5 * 60_000;
/** Whole minutes before the board or a saved action is stale. */
const CHECKPOINT_AGING_MINUTES = 30;
/** Maximum serialized checkpoint size, matching the lead-board budget. */
export const LEAD_CHECKPOINT_MAX_BYTES = 8192;
/** Shortest action a full checkpoint keeps, in characters. The whole action stays on the task. */
const MIN_ACTION_CHARS = 500;
/** Room a stored checkpoint leaves for the ages and expansion commands a read adds. */
const READ_RESERVE_BYTES = 1536;
/** Reads the checkpoint; with `--cursor`, a whole section or the previous holder's copy. */
const CHECKPOINT_READ = 'cleo session board --lead --crash-checkpoint';
/** How `tasks.update` stamps a note before it stores it. */
const NOTE_STAMP = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /;
/**
 * The part of the room for board state each section is sure of before any takes more. The
 * lead's own claims come first in `tasks`; other sessions' claims only use what is left.
 */
const SECTION_SHARE = { tasks: 3, prs: 3, workers: 3, jobs: 1, openPrHeads: 1, mail: 1 } as const;
type Section = keyof typeof SECTION_SHARE;
const SECTIONS = ['tasks', 'prs', 'workers', 'jobs', 'openPrHeads', 'mail'] as const;

const text = z.string().min(1);
const iso = z.string().datetime();
const omitted = z.object({
  tasks: z.number().int().nonnegative(),
  prs: z.number().int().nonnegative(),
  workers: z.number().int().nonnegative(),
  jobs: z.number().int().nonnegative(),
  mail: z.number().int().nonnegative(),
  openPrHeads: z.number().int().nonnegative(),
  /** How many of the omitted `tasks` the seat holder itself claimed. */
  ownTasks: z.number().int().positive().optional(),
});

const checkpointSchema = z.object({
  version: z.literal(1),
  phase: z.enum(['active', 'ending', 'ended']),
  /** Hashed conversation that AgentMBX last named as this session's live lead seat. */
  seat: text.optional(),
  /** When AgentMBX last got the full wait to confirm or deny the seat. */
  seatCheckedAt: text.optional(),
  at: iso,
  externalAt: iso.nullable(),
  sessionId: text,
  agent: text.nullable(),
  officeEpoch: z.number().int().nonnegative().nullable(),
  taskId: text.nullable(),
  intent: z
    .object({
      /** First saves predate this field. A refresh must never reset the action's clock. */
      savedAt: iso.optional(),
      /** The task writer stamps this note after preparation, possibly in a later second. */
      noteNumber: z.number().int().positive().optional(),
      note: text.nullable(),
      noteOmitted: z.literal(true).optional(),
      savedNextAction: text,
      nextQueue: z.custom<LeadQueueItem[]>(isLeadQueue).optional(),
      blockers: z.array(text),
    })
    .nullable(),
  tasks: z.array(
    z.object({
      id: text,
      agentId: text.nullable(),
      sessionId: text,
      claimedAt: iso.nullable(),
      leaseExpiresAt: iso.nullable(),
      latestNote: z.string().nullable(),
    }),
  ),
  prs: z.array(
    z.object({
      taskId: text,
      number: z.number().int().positive(),
      headSha: text.nullable(),
      state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
      ciState: text,
      recordedAt: iso,
    }),
  ),
  workers: z.array(
    z.object({
      recordId: text,
      taskId: z.string(),
      agentId: z.string(),
      provider: z.string(),
      sessionId: text.nullable(),
      pid: z.number().int().positive().nullable(),
      worktree: z.string(),
      startedAt: iso,
      stoppedAt: iso.nullable(),
    }),
  ),
  jobs: z.array(
    z.object({
      id: text,
      sessionId: text,
      purpose: z.string(),
      command: z.string(),
      restartHint: z.string(),
      pid: z.number().int().positive().nullable(),
      registeredAt: iso,
      state: z.enum(['running', 'gone', 'unknown']),
    }),
  ),
  mail: z.array(z.object({ id: text, from: z.string(), subject: z.string() })),
  openPrHeads: z.array(z.object({ number: z.number().int().positive(), headRefOid: z.string() })),
  omitted,
  warnings: z.array(z.string()),
  transfer: z
    .object({
      from: text,
      to: text,
      reason: z.enum(['session-ended', 'process-dead']),
      at: iso,
    })
    .optional(),
});

/** Durable lead state recoverable after a process, terminal, or machine crash. */
export type LeadCrashCheckpoint = z.infer<typeof checkpointSchema>;
/** A bounded external-fact reader, injectable for failure and recovery tests. */
export interface LeadCheckpointExternalReader {
  /** Current open PR heads, or null when the repository could not be read. */
  readPrHeads(projectRoot: string): Promise<LeadCrashCheckpoint['openPrHeads'] | null>;
  /** Current unacked mail summaries, or null when the mailbox could not be read. */
  readMail(projectRoot: string): Promise<LeadCrashCheckpoint['mail'] | null>;
}

/** A checkpoint ready to commit, bound to the seat holder it was prepared against. */
export interface PreparedLeadCheckpoint {
  /** The checkpoint to store. */
  readonly checkpoint: LeadCrashCheckpoint;
  /** Session that held the seat when the save was allowed; `null` for an empty seat. */
  readonly holder: string | null;
}

type LeadJob = LeadCrashCheckpoint['jobs'][number];
/** A saved job as a read shows it: its command only while the registry has it without a hold (T16039). */
type LeadJobRead = Omit<LeadJob, 'command' | 'restartHint'> &
  Partial<Pick<LeadJob, 'command' | 'restartHint'>> &
  Pick<SessionJobInspection, 'restartHold' | 'releaseCommand'> & {
    /** Set when the registry no longer has the job or cannot be read. */
    hold?: typeof HOLD_UNKNOWN;
  };
/** A checkpoint as its readers get it. The stored one keeps every job's command. */
type LeadCheckpointRead = Omit<LeadCrashCheckpoint, 'jobs'> & {
  jobs: LeadJobRead[];
  workNoteCheck?: ResumeLeadView['workNoteCheck'];
};
const HOLD_UNKNOWN = 'hold unknown, check the job';

type LocalFacts = Pick<LeadCrashCheckpoint, 'tasks' | 'prs' | 'workers' | 'jobs'>;
type SeatTransfer = NonNullable<LeadCrashCheckpoint['transfer']>;
const NO_FACTS: LocalFacts = { tasks: [], prs: [], workers: [], jobs: [] };

function emptyOmitted(): LeadCrashCheckpoint['omitted'] {
  return { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
}

/**
 * Validate a stored lead checkpoint without probing remote services.
 * @remarks Check the phase and session liveness separately before giving this seat priority.
 * @param value - The project metadata entry.
 * @returns The parsed checkpoint, or null for an absent or invalid entry.
 * @example
 * ```typescript
 * const checkpoint = parseCheckpoint(await accessor.getMetaValue(LEAD_CHECKPOINT_KEY));
 * ```
 */
export function parseCheckpoint(value: unknown): LeadCrashCheckpoint | null {
  const parsed = checkpointSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function size(checkpoint: object): number {
  return Buffer.byteLength(JSON.stringify(checkpoint));
}

function fit<
  T extends Pick<LeadCheckpointRead, Section | 'omitted' | 'intent'> & {
    sessionId: string | null;
  },
>(checkpoint: T): T {
  const budget = LEAD_CHECKPOINT_MAX_BYTES - READ_RESERVE_BYTES;
  const fitted = {
    ...checkpoint,
    tasks: [...checkpoint.tasks],
    prs: [...checkpoint.prs],
    workers: [...checkpoint.workers],
    jobs: [...checkpoint.jobs],
    mail: [...checkpoint.mail],
    openPrHeads: [...checkpoint.openPrHeads],
    omitted: { ...emptyOmitted(), ...checkpoint.omitted },
  };
  if (size(fitted) > budget && fitted.intent?.note) {
    fitted.intent = { ...fitted.intent, note: null, noteOmitted: true };
  }
  // The task keeps the whole action, but nothing else keeps the board state: trim the action first.
  const excess = size(fitted) - budget;
  if (excess > 0 && fitted.intent?.noteOmitted) {
    const action = Array.from(fitted.intent.savedNextAction);
    // Every character is at least one byte, and the ellipsis takes three.
    const kept = Math.max(MIN_ACTION_CHARS, action.length - excess - 3);
    if (kept < action.length) fitted.intent.savedNextAction = action.slice(0, kept).join('') + '…';
  }
  const own = checkpoint.tasks.filter((task) => task.sessionId === checkpoint.sessionId).length;
  const kept = { tasks: 0, prs: 0, workers: 0, jobs: 0, openPrHeads: 0, mail: 0 };
  /** Keep the first `n` entries of a section, and count the rest as omitted. */
  const keep = (key: Section, n: number): boolean => {
    const place = (count: number) => {
      const part = { [key]: checkpoint[key].slice(0, count) };
      Object.assign(fitted, part);
      fitted.omitted[key] = checkpoint.omitted[key] + checkpoint[key].length - count;
      if (key === 'tasks') {
        const ownTasks = Math.max(0, own - count) + (checkpoint.omitted.ownTasks ?? 0);
        fitted.omitted.ownTasks = ownTasks || undefined;
      }
    };
    place(n);
    if (size(fitted) <= budget) {
      kept[key] = n;
      return true;
    }
    place(kept[key]);
    return false;
  };
  if (size(fitted) > budget) {
    for (const key of SECTIONS) keep(key, 0);
    const room = Math.max(0, budget - size(fitted));
    const parts = Object.values(SECTION_SHARE).reduce((sum, part) => sum + part, 0);
    // First every section's own share, at least one entry each.
    for (const key of SECTIONS) {
      const limit = key === 'tasks' ? own : checkpoint[key].length;
      const share = Math.floor((room * SECTION_SHARE[key]) / parts);
      const before = size(fitted);
      while (kept[key] < limit) {
        const n = kept[key] + 1;
        if (!keep(key, n)) break;
        if (n > 1 && size(fitted) - before > share) {
          keep(key, n - 1);
          break;
        }
      }
    }
    // Then what is left, one entry per section in turn, so no section can take it all.
    let open: Section[] = [...SECTIONS];
    while (open.length > 0)
      open = open.filter((key) => kept[key] < checkpoint[key].length && keep(key, kept[key] + 1));
  }
  if (size(fitted) > budget) {
    // @sync-invariant none:input-shape Refuse an oversized intent before committing its checkpoint.
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Lead checkpoint exceeds ${budget} bytes after omitting recoverable lists.`,
      { fix: 'Shorten the next action or blockers, then save the checkpoint again.' },
    );
  }
  return fitted;
}

function clipNote(note: string): string {
  return note.length > 240 ? note.slice(0, 239) + '…' : note;
}

function latestNote(taskId: string, json: string | null): string | null {
  if (!json) return null;
  try {
    const notes = JSON.parse(json) as unknown;
    if (!Array.isArray(notes)) return null;
    // A save beside the lead's handoff is no progress note of the task (T16164).
    const besides = json.includes('leadHandoff') && newestLeadHandoff(taskId, notes)?.besides;
    const last = notes.findLast((_, i) => !(besides || []).includes(i + 1));
    return typeof last === 'string' ? clipNote(last) : null;
  } catch {
    return null;
  }
}

/** Every claimed task, newest claim first, with the seat holder's own before all others. */
async function claimedTasks(projectRoot: string, holder: string): Promise<LocalFacts['tasks']> {
  const db = await getDb(projectRoot);
  const rows = await db
    .select({
      id: tasks.id,
      agentId: tasks.claimedByAgent,
      sessionId: tasks.claimedBySession,
      claimedAt: tasks.claimedAt,
      leaseExpiresAt: tasks.leaseExpiresAt,
      notes: tasks.notesJson,
    })
    .from(tasks)
    .where(isNotNull(tasks.claimedBySession))
    .orderBy(desc(tasks.claimedAt))
    .all();
  return rows
    .flatMap((row) => {
      if (!row.sessionId) return [];
      const { notes, ...task } = row;
      return [{ ...task, sessionId: row.sessionId, latestNote: latestNote(row.id, notes) }];
    })
    .sort((a, b) => Number(b.sessionId === holder) - Number(a.sessionId === holder));
}

/** A claim, and who held it at the last save when that is no longer its holder. */
type RecoveredTask = LocalFacts['tasks'][number] & { heldBy?: string };

/**
 * Current claims beside the ones the checkpoint saved (T15942). Closing a dead lead's session
 * frees its claims, so the current list alone would lose its unfinished work.
 */
async function savedAndCurrent(
  projectRoot: string,
  stored: LeadCheckpointRead | null,
  current: LocalFacts['tasks'],
): Promise<RecoveredTask[]> {
  if (!stored?.tasks.length) return current;
  const dead = (await getSession(stored.sessionId, projectRoot))?.status !== 'active';
  const heldBy = ({ sessionId }: RecoveredTask) =>
    `held by ${sessionId === stored.sessionId ? `the ${dead ? 'dead ' : ''}lead` : `session ${sessionId}`} at ${stored.at}`;
  const saved = new Map(stored.tasks.map((task) => [task.id, task]));
  const held = current.map((task) => {
    const before = saved.get(task.id);
    saved.delete(task.id);
    return before && before.sessionId !== task.sessionId
      ? { ...task, heldBy: heldBy(before) }
      : task;
  });
  const db = await getDb(projectRoot);
  const open = await db
    .select({ id: tasks.id, notes: tasks.notesJson })
    .from(tasks)
    .where(
      and(
        inArray(tasks.id, [...saved.keys()]),
        notInArray(tasks.status, [...TERMINAL_TASK_STATUSES]),
      ),
    )
    .all();
  const freed = open.flatMap(({ id, notes }) => {
    const task = saved.get(id);
    return task ? [{ ...task, latestNote: latestNote(id, notes), heldBy: heldBy(task) }] : [];
  });
  const own = (task: RecoveredTask) => Number(task.sessionId === stored.sessionId);
  return [...held, ...freed].sort((a, b) => own(b) - own(a));
}

/** Every worker record, running first and each part newest first, without writing anything. */
async function workerItems(
  projectRoot: string,
  unreadable: (recordId: string) => void,
): Promise<LocalFacts['workers']> {
  const { listWorkerRecords } = await import('../orchestrate/worker-records.js');
  const records = await listWorkerRecords(projectRoot, unreadable);
  const running = records.filter((worker) => !worker.stoppedAt);
  const stopped = records.filter((worker) => worker.stoppedAt);
  return [...running, ...stopped].map((worker) => ({
    recordId: worker.recordId,
    taskId: worker.taskId,
    agentId: worker.agentId,
    provider: worker.provider,
    sessionId: worker.sessionId,
    pid: worker.pid,
    worktree: worker.worktree,
    startedAt: worker.startedAt,
    stoppedAt: worker.stoppedAt,
  }));
}

/**
 * Every claimed or last saved task, or every worker record, unbounded, in the order the checkpoint keeps them
 * (T15649). A pure read: unlike `cleo orchestrate status` it settles no exited worker and
 * reaps no dead lead.
 *
 * @param projectRoot - Project root.
 * @param section - Which items to list.
 * @returns The items with their count, and worker records that could not be read.
 * @task T15649
 */
export async function readLeadCheckpointItems(projectRoot: string, section: 'tasks' | 'workers') {
  if (section === 'workers') {
    const unreadable: string[] = [];
    const items = await workerItems(projectRoot, (id) => unreadable.push(id));
    return { section, total: items.length, items, unreadable };
  }
  const accessor = await getTaskAccessor(projectRoot);
  const stored = parseCheckpoint(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY));
  const items = await savedAndCurrent(
    projectRoot,
    stored,
    await claimedTasks(projectRoot, stored?.sessionId ?? ''),
  );
  return { section, total: items.length, items };
}

/** Most checkouts one lead read inspects, and the longest it waits for them. */
const UNSAVED_CHECKOUTS = 8;
const UNSAVED_WAIT_MS = 3000;
const MCP_UNSAVED_WAIT_MS = 1000;
/** Checkouts the warning names. The command in it lists every one. */
const UNSAVED_NAMED = 5;

/**
 * Warn about changes, untracked files and commits that exist only on this machine (T15942 AC6).
 * A crash leaves them behind, and no checkpoint holds them. Never fails the read it serves.
 *
 * @remarks
 * Inspects the main checkout first, then those of saved and claimed tasks and workers, within
 * a fixed count and wait, and says how many it left unchecked.
 *
 * @param projectRoot - Project root.
 * @param reply - Deliver a path-free notice to this request. Only the local CLI queues paths.
 */
export async function warnUnsavedWork(
  projectRoot: string,
  reply?: (warning: Warning) => void,
): Promise<void> {
  const command = 'Run cleo doctor worktrees.';
  const warn = (message: string) =>
    // @sync-invariant none:local-only This read-only notice changes no task, claim or file.
    (reply ?? pushWarning)({ code: 'W_UNSAVED_WORK', message: `${message} ${command}` });
  let root = projectRoot;
  try {
    const { isGitLinkedCheckout, resolveStoreOwnerRoot } = await import('../project-scope.js');
    const { auditWorktrees } = await import('../doctor/worktrees.js');
    root = resolveStoreOwnerRoot(projectRoot);
    const accessor = await getTaskAccessor(projectRoot);
    // Checkout priority needs only IDs. Leave note histories to the recovery read.
    const db = await getDb(projectRoot);
    const claims = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(ne(tasks.claimedBySession, ''))
      .all();
    const known = new Set(claims.map((task) => task.id));
    for (const key of [LEAD_CHECKPOINT_KEY, LEAD_CHECKPOINT_PREVIOUS_KEY]) {
      const saved = parseCheckpoint(await accessor.getMetaValue<unknown>(key));
      for (const task of saved?.tasks ?? []) known.add(task.id);
      for (const worker of saved?.workers ?? []) known.add(worker.taskId).add(worker.worktree);
    }
    const main = new Set<string>();
    const { worktrees, registered, hasRemote } = await auditWorktrees(root, {
      waitMs: reply ? MCP_UNSAVED_WAIT_MS : UNSAVED_WAIT_MS,
      select: (checkouts) => {
        const primary: typeof checkouts = [];
        const related: typeof checkouts = [];
        const other: typeof checkouts = [];
        for (const tree of checkouts) {
          if (!isGitLinkedCheckout(tree.path)) {
            main.add(tree.path);
            primary.push(tree);
          } else if (known.has(tree.path) || (tree.taskId && known.has(tree.taskId))) {
            related.push(tree);
          } else {
            other.push(tree);
          }
        }
        return [...primary, ...related, ...other].slice(0, UNSAVED_CHECKOUTS);
      },
    });
    const rows = worktrees.flatMap((tree) => {
      const counts = [
        [tree.dirtyTracked?.length, 'changed'],
        [tree.untracked?.length, 'untracked'],
        // Without any remote every commit is local, which is no sign of a crash.
        [hasRemote ? tree.localOnlyCommits?.length : 0, 'unpushed commits'],
      ].flatMap(([count, label]) => (count ? [`${count} ${label}`] : []));
      if (!counts.length) return [];
      if (main.has(tree.path)) counts.push('author unknown');
      return [`${tree.path}${tree.taskId ? ` (${tree.taskId})` : ''}: ${counts.join(', ')}`];
    });
    const unchecked = registered - worktrees.filter((tree) => !tree.unassessed.length).length;
    // An unreadable checkout of known work matters more than one nobody claimed.
    const unread = worktrees.filter(
      (tree) =>
        tree.unassessed.length > 0 &&
        (main.has(tree.path) || known.has(tree.path) || (tree.taskId && known.has(tree.taskId))),
    );
    const named = reply
      ? ''
      : unread
          .slice(0, UNSAVED_NAMED)
          .map((tree) => `${tree.path}${tree.taskId ? ` (${tree.taskId})` : ''}`)
          .join(', ');
    const gap = unchecked
      ? ` ${unchecked} of ${registered} checkouts were not fully checked${named && `, among them ${named}`}.`
      : '';
    if (rows.length) {
      const details = reply
        ? ''
        : ` ${rows.slice(0, UNSAVED_NAMED).join('; ')}${rows.length > UNSAVED_NAMED ? `; and ${rows.length - UNSAVED_NAMED} more` : ''}.`;
      warn(
        `Work in ${rows.length} of ${registered} checkouts exists only on this machine.${details}${gap}`,
      );
    } else if (gap) warn(`No unsaved work found so far.${gap}`);
  } catch {
    if (existsSync(join(root, '.git'))) warn('Unsaved work could not be checked.');
  }
}

interface LocalRead<J = LeadJob> {
  facts: Omit<LocalFacts, 'jobs'> & { jobs: J[] };
  /** Counts of items the last checkpoint left out and this read did not list again. */
  omitted: LeadCrashCheckpoint['omitted'];
  warnings: string[];
}

/** Read the board state; a failed section keeps the stored items and their omitted count. */
async function localFacts<J extends LeadJobRead>(
  projectRoot: string,
  stored: (Omit<LeadCrashCheckpoint, 'jobs'> & { jobs: J[] }) | null,
  holder: string,
): Promise<LocalRead<J | LeadJob>> {
  const previous = stored ?? NO_FACTS;
  const warnings: string[] = [];
  // Only an external probe lists mail and PR heads again.
  const omitted = {
    ...emptyOmitted(),
    mail: stored?.omitted.mail ?? 0,
    openPrHeads: stored?.omitted.openPrHeads ?? 0,
  };
  const fallback = async <T>(
    name: keyof LocalFacts,
    prior: T,
    read: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await read();
    } catch {
      warnings.push(`${name}: refresh failed; retained the previous checkpoint values`);
      omitted[name] = stored?.omitted[name] ?? 0;
      if (name === 'tasks' && stored?.sessionId === holder)
        omitted.ownTasks = stored.omitted.ownTasks;
      return prior;
    }
  };
  const [claimed, prs, workers, jobs] = await Promise.all([
    fallback('tasks', previous.tasks, () => claimedTasks(projectRoot, holder)),
    fallback('prs', previous.prs, async () => {
      const { latestPrLinks } = await import('../tasks/pr-link.js');
      return (
        (await latestPrLinks(projectRoot))
          .map((link) => ({
            taskId: link.taskId,
            number: link.prNumber,
            headSha: link.headSha,
            state: link.state,
            ciState: link.ciState,
            recordedAt: link.recordedAt,
          }))
          // Open PRs first: a merged one rarely needs work after a crash.
          .sort(
            (a, b) =>
              Number(b.state === 'OPEN') - Number(a.state === 'OPEN') ||
              b.recordedAt.localeCompare(a.recordedAt),
          )
      );
    }),
    fallback('workers', previous.workers, () => workerItems(projectRoot, () => undefined)),
    fallback<(J | LeadJob)[]>('jobs', previous.jobs, async () => {
      const [{ listBackgroundJobs }, { redactCommandLine }] = await Promise.all([
        import('./background-jobs.js'),
        import('../resources/run-admission.js'),
      ]);
      return (await listBackgroundJobs(projectRoot))
        .map((job) => ({
          id: job.id,
          sessionId: job.sessionId,
          purpose: job.purpose,
          command: redactCommandLine(job.command),
          restartHint: redactCommandLine(job.restartHint),
          pid: job.pid,
          registeredAt: job.registeredAt,
          state: job.state,
        }))
        .sort((a, b) => b.registeredAt.localeCompare(a.registeredAt));
    }),
  ]);
  return { facts: { tasks: claimed, prs, workers, jobs }, omitted, warnings };
}

/**
 * Saved jobs as they may be shown now (T16039). The checkpoint stores no hold, so each job is
 * matched with the registry when it is read: a held job shows its hold and how to lift it, and
 * one the registry no longer has shows no command either.
 */
async function jobsUnderPresentHolds(
  projectRoot: string,
  jobs: readonly LeadJobRead[],
): Promise<LeadJobRead[]> {
  if (!jobs.length) return [];
  const { inspectBackgroundJob, listBackgroundJobs } = await import('./background-jobs.js');
  // Only the holds are needed, so no process is probed.
  const present = await listBackgroundJobs(projectRoot, {
    isAlive: () => null,
    bootAtMs: () => 0,
  }).catch(() => []);
  const registered = new Map(present.map((job) => [job.id, inspectBackgroundJob(job)]));
  return jobs.map((job) => {
    const { command: _command, restartHint: _hint, ...shown } = job;
    const now = registered.get(job.id);
    if (!now) return { ...shown, hold: HOLD_UNKNOWN };
    if (!now.restartHold) return job;
    return { ...shown, restartHold: now.restartHold, releaseCommand: now.releaseCommand };
  });
}

/**
 * Reconstruct attributable evidence on demand, even for a project without a verified writer.
 * No synthetic holder, action, timestamp, or seat is persisted. The expansion reads are passive.
 *
 * @param projectRoot - Project root.
 * @param stored - Last checkpoint, if one exists. Retain intent, external facts and failed sections.
 * @returns Bounded work with each row's original ownership and the normal recovery links.
 */
export async function readDerivedLeadWork(projectRoot: string, stored: LeadCheckpointRead | null) {
  const { facts, warnings, omitted } = await localFacts(
    projectRoot,
    stored,
    stored?.sessionId ?? '',
  );
  const work = fit({
    sessionId: stored?.sessionId ?? null,
    intent: stored?.intent ?? null,
    ...(stored?.workNoteCheck && { workNoteCheck: stored.workNoteCheck }),
    ...facts,
    tasks: await savedAndCurrent(projectRoot, stored, facts.tasks),
    jobs: await jobsUnderPresentHolds(projectRoot, facts.jobs),
    warnings: [...new Set([...(stored?.warnings ?? []), ...warnings])],
    omitted,
    mail: stored?.mail ?? [],
    openPrHeads: stored?.openPrHeads ?? [],
    expansion: {
      ...workReads,
      holds: 'cleo session board --lead',
    },
  });
  if (work.omitted.tasks)
    work.warnings.push(`${work.omitted.tasks} more tasks not listed. Run ${workReads.tasks}.`);
  return work;
}

/** Only a note number and stamp leave the query. A refresh cannot make old intent current. */
async function checkWorkNotes(
  root: string,
  { intent, sessionId, taskId }: Pick<LeadCrashCheckpoint, 'intent' | 'sessionId' | 'taskId'>,
  focus?: string | null,
): Promise<ResumeLeadView['workNoteCheck']> {
  if (!intent?.savedAt) return;
  try {
    const task =
      focus === undefined ? (await getSession(sessionId, root))?.taskWork?.taskId : focus;
    const direction = [
      intent.savedNextAction,
      ...(intent.nextQueue?.map((row) => row.text) ?? []),
      ...intent.blockers,
    ].join(' ');
    const ids = [...new Set([...(task ? [task] : []), ...(direction.match(/\bT\d+\b/g) ?? [])])];
    const clipped = intent.noteOmitted && intent.savedNextAction.endsWith('…');
    if (!ids.length && !clipped) return;
    // Keep the heartbeat bounded even on a pasted task list.
    const selected = ids.filter((id) => /^T\d{1,16}$/.test(id)).slice(0, 16);
    const notes = tasks.notesJson;
    // Older checkpoints kept the note without its UTC stamp, but no ordinal.
    const legacy =
      !intent.noteNumber && intent.note && taskId
        ? sql`when ${tasks.id} = ${taskId} and substr(json_extract(${notes}, '$[#-1]'), 26) = ${intent.note} then 0`
        : sql``;
    const rows = await (await getDb(root))
      .select({
        id: tasks.id,
        updated: tasks.updatedAt,
        number: sql<number | null>`case when ${notes} is null then 0 when json_valid(${notes}) then
        case ${legacy} when json_type(${notes}) = 'array' then json_array_length(${notes}) end end`,
        stamp: sql<
          string | null
        >`case when json_valid(${notes}) then substr(json_extract(${notes}, '$[#-1]'), 1, 25) end`,
      })
      .from(tasks)
      .where(inArray(tasks.id, selected))
      .all();
    let unchecked = ids.length - rows.length;
    let newer = 0;
    let first: (typeof rows)[number] | undefined;
    const saved = intent.savedAt.slice(0, 19).replace('T', ' ');
    for (const row of rows) {
      if (row.number === 0 || (row.id === taskId && row.number === intent.noteNumber)) continue;
      if (!row.number || !row.stamp || !NOTE_STAMP.test(row.stamp)) {
        unchecked++;
        continue;
      }
      const second = row.stamp.slice(0, 19);
      if (second < saved) continue;
      if (second === saved) {
        // Notes have second precision. A later row edit cannot prove the note came later.
        if (row.updated && row.updated <= intent.savedAt) continue;
        unchecked++;
      } else newer++;
      if (!first || row.stamp > (first.stamp ?? '')) first = row;
    }
    if (!newer && !unchecked && !clipped) return;
    return {
      newer,
      ...(first && {
        readFirst: `cleo show ${first.id} --recent-notes 1 --before-note ${first.number}`,
      }),
      ...(clipped ? { unchecked: null } : unchecked && { unchecked }),
    };
  } catch {
    return { newer: 0, unchecked: null };
  }
}

const workReads = {
  tasks: `${CHECKPOINT_READ} --cursor tasks`,
  prs: 'cleo review links',
  workers: `${CHECKPOINT_READ} --cursor workers`,
  jobs: 'cleo session job list',
};

/** Whether a skipped or throttled save left a change the checkpoint does not hold. */
async function isDirty(accessor: DataAccessor, stored: LeadCrashCheckpoint): Promise<boolean> {
  const marked = iso.safeParse(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_DIRTY_KEY));
  return marked.success && Date.parse(marked.data) >= Date.parse(stored.at);
}

/** Resolve a named search against the local checkpoint without reading jobs, mail or session history. */
export async function matchLeadCheckpoint(
  projectRoot: string,
  accessor: DataAccessor,
  parents: ReadonlySet<string>,
): Promise<NonNullable<SessionFindResult['sessions'][number]['leadCheckpoint']>> {
  const stored = parseCheckpoint(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY));
  if (!stored || !parents.has(stored.sessionId)) {
    return { state: 'unconfirmed', transferAuthorized: false };
  }
  const { sessionId } = stored;
  const ageMinutes = Math.floor((Date.now() - Date.parse(stored.at)) / 60_000);
  if (
    stored.phase === 'active' &&
    ageMinutes >= 0 &&
    ageMinutes <= CHECKPOINT_AGING_MINUTES &&
    !(await isDirty(accessor, stored))
  ) {
    const held = await sessionsHeldByBindings([sessionId], projectRoot);
    if (held.get(sessionId) === 'live-harness')
      return { sessionId, state: 'recorded', transferAuthorized: false };
  }
  return { sessionId, state: 'unconfirmed', transferAuthorized: false };
}

/** Record that the checkpoint is behind, so the next turn end saves it despite the throttle. */
async function markDirty(projectRoot: string, nowMs: number): Promise<void> {
  const accessor = await getTaskAccessor(projectRoot);
  await tryCompareAndSetMetaValue(
    projectRoot,
    LEAD_CHECKPOINT_DIRTY_KEY,
    await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_DIRTY_KEY),
    new Date(nowMs).toISOString(),
    { busyTimeoutMs: DIRTY_MARK_WAIT_MS },
  );
}

/**
 * Read and validate a durable checkpoint, including its human-readable age.
 *
 * @param projectRoot - Project root.
 * @param nowMs - Clock for the ages.
 * @param previous - Read the previous seat holder's last checkpoint instead.
 * @returns The checkpoint with ages and expansion commands, or `null` when none is stored.
 */
export async function readLeadCrashCheckpoint(
  projectRoot: string,
  nowMs = Date.now(),
  previous = false,
  waitSeat?: WaitSeat | null,
) {
  const accessor = await getTaskAccessor(projectRoot);
  const stored = parseCheckpoint(
    await accessor.getMetaValue<unknown>(
      previous ? LEAD_CHECKPOINT_PREVIOUS_KEY : LEAD_CHECKPOINT_KEY,
    ),
  );
  if (!stored) return null;
  const dirty = !previous && (await isDirty(accessor, stored));
  const workNoteCheck = !previous && (await checkWorkNotes(projectRoot, stored));
  // The same read backs the compact projection and its explicit expansion.
  const { readCurrentOwnerWait } = await import('./owner-wait.js');
  const ownerWait = await readCurrentOwnerWait(projectRoot, previous ? null : waitSeat);
  const ageMinutes = Math.max(0, Math.floor((nowMs - Date.parse(stored.at)) / 60_000));
  const externalAgeMinutes =
    stored.externalAt === null
      ? null
      : Math.max(0, Math.floor((nowMs - Date.parse(stored.externalAt)) / 60_000));
  const mailbox = process.env['CLEO_LEAD_MAILBOX'];
  const read = {
    ...stored,
    ...(workNoteCheck && { workNoteCheck }),
    jobs: await jobsUnderPresentHolds(projectRoot, stored.jobs),
    omitted: { ...stored.omitted },
    ownerWait,
    ...(dirty && { dirty }),
    expansion: {
      ...workReads,
      mail: mailbox ? `agentmbx inbox ${mailbox}` : 'agentmbx inbox',
      openPrHeads: 'cleo session board --lead --prs',
      ...(stored.intent?.noteOmitted && stored.taskId
        ? {
            note: `cleo show ${stored.taskId} --recent-notes 1 --field /data/task/notePage`,
          }
        : {}),
      ...(stored.transfer && !previous ? { previous: `${CHECKPOINT_READ} --cursor previous` } : {}),
    },
    ageMinutes,
    // Say here what size left out: these claims may be freed before anyone reads the count.
    ageText: `the last checkpoint was ${ageMinutes} minutes old${stored.omitted.tasks ? `, ${stored.omitted.tasks} more tasks not listed` : ''}`,
    freshness:
      ageMinutes <= 5
        ? ('fresh' as const)
        : ageMinutes <= CHECKPOINT_AGING_MINUTES
          ? ('aging' as const)
          : ('stale' as const),
    externalAgeMinutes,
    externalAgeText:
      externalAgeMinutes === null
        ? null
        : `the external facts were ${externalAgeMinutes} minutes old`,
  };
  // A hold's reason can outgrow the command it replaces. The jobs read lists what is left out.
  while (read.jobs.length > 0 && size(read) > LEAD_CHECKPOINT_MAX_BYTES) {
    read.jobs.pop();
    read.omitted.jobs++;
  }
  return read;
}

/** Why a session may not hold the lead seat, and the command that changes it. */
export interface LeadRefusal {
  readonly why: string;
  readonly fix: string;
}

/**
 * Whether the session may be a child inside another session's harness (T15649): it was
 * spawned, CLEO started it implicitly, its parent is live or unknown, or another live
 * session shares its harness. A lookup that fails refuses too, because an unknown owner may
 * be the lead.
 *
 * @param projectRoot - Project root.
 * @param session - The caller's own session.
 * @param leadName - The live lead's agent name, when known.
 * @returns The reason with its recovery, or `null` when nothing speaks against the session.
 * @task T15649
 */
export async function harnessDoubt(
  projectRoot: string,
  session: Session,
  leadName?: string,
): Promise<LeadRefusal | null> {
  return checkHarness(projectRoot, session, leadName, false);
}

async function checkHarness(
  projectRoot: string,
  session: Session,
  leadName: string | undefined,
  observingWait: boolean,
): Promise<LeadRefusal | null> {
  if (session.spawnedBySessionId)
    return {
      why: `it is a child of session ${session.spawnedBySessionId}`,
      fix: "A spawned session never leads. 'cleo session board --lead' shows who does.",
    };
  // Only under the lead's name can this session lead once the other one is out of the way.
  const restart = leadName === undefined;
  if (session.parentSessionId === session.id && !isImplicitSession(session))
    return {
      why: 'CLEO could not read which session owns its harness when it started',
      fix: leadSessionFix({ restart: true, lead: leadName }),
    };
  try {
    const parent =
      session.parentSessionId &&
      session.parentSessionId !== session.id &&
      (await hasLiveParent(session, projectRoot)) &&
      !(await isParentOver(
        session,
        projectRoot,
        undefined,
        leadName && leadName === (session.agentHandle || session.agentIdentifier)
          ? true
          : undefined,
      ))
        ? await getSession(session.parentSessionId, projectRoot)
        : null;
    if (isImplicitSession(session) && !observingWait)
      return {
        why: 'CLEO started it by itself for a command run outside any session',
        fix: leadSessionFix({ other: parent, restart: true, lead: leadName }),
      };
    // Once the parent ended, the lead's second session may take the empty seat.
    if (parent)
      return {
        why: `it is a child of session ${parent.id}`,
        fix: leadSessionFix({ other: parent, restart, lead: leadName }),
      };
    const owner = await findHarnessOwner(projectRoot, session, leadName);
    return (
      owner && {
        why: `it shares the harness session of session ${owner.session.id}`,
        fix: leadSessionFix({ other: owner.session, restart, lead: leadName }),
      }
    );
  } catch (error) {
    return {
      why: `CLEO could not read which session owns its harness (${error instanceof Error ? error.message : String(error)})`,
      fix: 'Save the checkpoint again; if it repeats, run cleo doctor.',
    };
  }
}

/** A refusal, with what the check proved about the seat. */
interface SeatRefusal extends LeadRefusal {
  unavailable?: true;
  unrelated?: boolean;
  verifiedLead?: string;
  /** The command that makes this conversation the lead once the live one has left. */
  claim?: string;
  /** The live lead's agent name. */
  live?: string;
  /** AgentMBX did not answer in time. Nothing speaks for or against the session. */
  timedOut?: true;
  /** AgentMBX names another live lead than the one the checkpoint recorded. */
  replaced?: boolean;
  /** What AgentMBX answered. Absent when it was not asked. */
  observed?: Awaited<ReturnType<typeof observeLeadSeat>>;
}

/** The conversation hash a checkpoint keeps, short because every byte counts against its budget. */
async function conversationSeat(projectRoot: string): Promise<string | undefined> {
  const { callerWaitIdentity } = await import('./resume-lead.js');
  const projectId = readDeclaredProjectIdentity(projectRoot)?.projectId ?? null;
  return (await callerWaitIdentity(projectId))?.slice(0, 16);
}

/**
 * Whether the checkpoint's own session may refresh it although this call cannot prove the
 * seat: AgentMBX timed out, or the shell carries no provider id. Only a seat AgentMBX once
 * verified counts, so a worker that wrongly owns an old checkpoint never advances it.
 */
async function keepsSeat(
  projectRoot: string,
  stored: LeadCrashCheckpoint,
  session: Session,
  { incumbent, waitSeat }: Awaited<ReturnType<typeof observeLeadSeat>>,
): Promise<boolean> {
  const { CLEO_AGENT_ROLE: role, CLEO_AGENT_ID: agent } = process.env;
  const name = session.agentHandle || session.agentIdentifier;
  if (role === 'worker' || role === 'subagent' || (agent && agent !== name)) return false;
  const provider = TERMINAL_KEY_SOURCES.some(
    ({ kind, envVar }) => kind === 'provider' && process.env[envVar],
  );
  if (provider && (!stored.seat || (await conversationSeat(projectRoot)) !== stored.seat))
    return false;
  if (incumbent.state === 'unknown') return !!stored.seat && incumbent.reason === 'timeout';
  if (!waitSeat || (name && name !== incumbent.head?.agent)) return false;
  // A checkpoint from before this field existed has only the lead's own name to go by.
  return stored.seat ? waitSeat.native.startsWith(stored.seat) : !!name;
}

/** How long a command waits for AgentMBX before it asks for the longer wait. */
const GUEST_WAIT_MS = 200;

/**
 * Take the project's one longer AgentMBX wait of this minute (T15942). The compare-and-set
 * lets one of several simultaneous commands win. A shorter wait never uses up a longer one.
 */
async function takeLongWait(projectRoot: string, waitMs: number, nowMs: number): Promise<boolean> {
  const key = 'lead_seat_wait';
  const previous = await (await getTaskAccessor(projectRoot)).getMetaValue<unknown>(key);
  const last = z.object({ at: z.number(), waitMs: z.number() }).safeParse(previous);
  if (
    last.success &&
    last.data.waitMs >= waitMs &&
    nowMs >= last.data.at &&
    nowMs - last.data.at < LEAD_CHECKPOINT_THROTTLE_MS
  )
    return false;
  const outcome = await tryCompareAndSetMetaValue(projectRoot, key, previous, {
    at: nowMs,
    waitMs,
  });
  return outcome === 'written';
}

/** Whether a child session works under its own name, not under that of the session above it. */
async function isNamedHelper(projectRoot: string, session: Session): Promise<boolean> {
  const { CLEO_AGENT_ROLE: role, CLEO_AGENT_ID: agent } = process.env;
  const parentId = session.spawnedBySessionId ?? session.parentSessionId;
  if (role === 'lead' || !agent || !parentId || parentId === session.id) return false;
  const parent = await getSession(parentId, projectRoot);
  const above = parent?.agentHandle || parent?.agentIdentifier;
  return agent === (session.agentHandle || session.agentIdentifier) && !!above && above !== agent;
}

/**
 * Why the calling session is not the verified project lead, or `null` when it is.
 * `refresh` holds the checkpoint an existing owner may keep current, see {@link keepsSeat}.
 */
async function whyNotLead(
  projectRoot: string,
  session: Session,
  capture?: (seat: WaitSeat) => void,
  refresh?: {
    stored: LeadCrashCheckpoint | null;
    command?: boolean;
    waitMs?: number;
    nowMs: number;
  },
): Promise<SeatRefusal | null> {
  // Checked first: a child shares the lead's harness session id, and it costs no mailbox read.
  if (isChildSession(session) || (!capture && isImplicitSession(session))) {
    const doubt = await harnessDoubt(projectRoot, session);
    if (doubt) return { ...doubt, unrelated: await isNamedHelper(projectRoot, session) };
  }
  const { observeLeadSeat } = await import('./resume-lead.js');
  const { runnerOf } = await import('../orchestrate/agentmbx.js');
  const own = refresh?.stored?.sessionId === session.id ? refresh.stored : null;
  const observe = (timeoutMs?: number) => {
    const probe = timeoutMs ? runnerOf() : undefined;
    return observeLeadSeat(
      projectRoot,
      readDeclaredProjectIdentity(projectRoot)?.projectId ?? null,
      probe && ((args, options) => probe(args, { ...options, timeoutMs })),
    );
  };
  // A stuck AgentMBX must not hold every command: only one a minute waits longer.
  const shared = refresh?.command && !refresh.waitMs;
  let seat = await observe(shared ? GUEST_WAIT_MS : refresh?.waitMs);
  if (shared && seat.incumbent.state === 'unknown' && seat.incumbent.reason === 'timeout') {
    const waitMs = own || process.env.CLEO_AGENT_ROLE === 'lead' ? 1500 : 500;
    if (await takeLongWait(projectRoot, waitMs, refresh.nowMs)) seat = await observe(waitMs);
  }
  const { incumbent, held, waitSeat } = seat;
  if (!held) {
    if (own && (await keepsSeat(projectRoot, own, session, seat))) return null;
    const unavailable =
      !!capture &&
      !waitSeat &&
      process.env.CLEO_AGENT_ROLE !== 'worker' &&
      process.env.CLEO_AGENT_ROLE !== 'subagent';
    // A missing lease permits only an unverified wait, keyed by the caller's
    // native session. Still reject a child or a conflicting harness owner.
    if (unavailable && isImplicitSession(session)) {
      const doubt = await checkHarness(projectRoot, session, undefined, true);
      if (doubt) return doubt;
    }
    const { CLEO_AGENT_ROLE: role, CLEO_AGENT_ID: agent } = process.env;
    const name = agent || session.agentHandle || session.agentIdentifier;
    const live = incumbent.state === 'live' ? incumbent.head?.agent : undefined;
    const here = await conversationSeat(projectRoot);
    const elsewhere = !!live && !!here && !!waitSeat && !waitSeat.native.startsWith(here);
    const provider = TERMINAL_KEY_SOURCES.find(
      ({ mailboxCli, envVar }) => mailboxCli && process.env[envVar],
    );
    return {
      observed: seat,
      ...(unavailable && { unavailable: true as const }),
      // Another agent working under its own name never claimed the seat. Everyone else is told.
      unrelated: !!live && !!name && name !== live && role !== 'lead' && !own,
      ...(incumbent.state === 'unknown' && incumbent.reason === 'timeout' && { timedOut: true }),
      ...(live && { live }),
      replaced: !!(own?.seat && waitSeat && !waitSeat.native.startsWith(own.seat)),
      // The variable, never its value: a stored notice must not hold a provider session id.
      ...(elsewhere &&
        provider && {
          claim: `agentmbx identity claim ${live} --cli ${provider.mailboxCli} --session "$${provider.envVar}"`,
        }),
      why:
        incumbent.state === 'unknown'
          ? `AgentMBX verified no lead (${incumbent.reason})`
          : `AgentMBX does not name it as the live lead${live ? `. The live lead is ${live}${elsewhere ? ' in another conversation' : ''}` : ''}`,
      fix: "The seat follows AgentMBX's live lead. Run 'cleo session board --lead' to see who that is, then save again from that lead's own session.",
    };
  }
  // The harness id is proven, but every Agent-tool worker inherits it.
  const name = session.agentHandle || session.agentIdentifier;
  const lead = 'head' in incumbent ? incumbent.head?.agent : undefined;
  if (name && name !== lead)
    return {
      observed: seat,
      why: `it runs as ${name}, and the live lead is ${lead}`,
      verifiedLead: lead,
      replaced: true,
      fix: leadSessionFix({ restart: true, lead }),
    };
  // Its parent ended. Only the lead's name tells the lead's second session from a worker.
  if (session.parentSessionId && !name)
    return {
      observed: seat,
      why: `it was started inside the harness of session ${session.parentSessionId} without the lead's name`,
      fix: leadSessionFix({ restart: true, lead }),
    };
  // An implicit session can report another question from the same verified
  // native lead. It still cannot write a checkpoint or start a goal.
  const doubt = await checkHarness(projectRoot, session, lead, !!capture && !!waitSeat);
  if (doubt) return { ...doubt, observed: seat };
  if (waitSeat) capture?.(waitSeat);
  return null;
}

/**
 * Whether the calling session is the project's lead: the live incumbent that
 * `cleo session board --lead` reports, in its own session. `CLEO_AGENT_ROLE=lead` and a
 * lead record prove nothing here, because an epic lead has both. A child of a live session, a session
 * started under another agent's name and one that shares an older live session's harness
 * are never the project lead, although each carries the lead's harness session id.
 *
 * The one shared project-lead check: reuse it instead of testing the role again.
 *
 * @param projectRoot - Project whose incumbent is read from AgentMBX.
 * @param session - The caller's own session. The harness id comes from this process, so
 *   another session's record gives a wrong answer.
 * @returns `true` only when AgentMBX names this session as the live lead.
 * @task T15649
 */
export async function isLeadSession(projectRoot: string, session: Session): Promise<boolean> {
  return (await whyNotLead(projectRoot, session)) === null;
}

/** Distinguish missing evidence from a rejected actor for passive wait records only. */
export async function classifyLeadSession(projectRoot: string, session: Session) {
  let waitSeat: WaitSeat | undefined;
  const reason = await whyNotLead(projectRoot, session, (seat) => {
    waitSeat = seat;
  });
  if (reason && !reason.unavailable) return 'rejected';
  return waitSeat ? { waitSeat } : 'unverified';
}

/** Decide whether a session may write the checkpoint, and whether that transfers the seat. */
async function resolveSeat(
  projectRoot: string,
  stored: LeadCrashCheckpoint | null,
  session: Session,
  nowMs: number,
  refresh?: { command?: boolean; waitMs?: number },
): Promise<
  | { allowed: true; transfer?: SeatTransfer }
  | ({ allowed: false; reason: 'not-lead' | 'seat-held' } & SeatRefusal)
> {
  // A prior checkpoint identifies its writer. It cannot prove who leads this conversation now.
  const refusal = await whyNotLead(
    projectRoot,
    session,
    undefined,
    refresh && { ...refresh, stored, nowMs },
  );
  if (refusal) return { allowed: false, reason: 'not-lead', ...refusal };
  if (!stored || stored.sessionId === session.id) return { allowed: true };
  const holder = await getSession(stored.sessionId, projectRoot);
  const ended = stored.phase === 'ended' || holder?.status !== 'active';
  // Unknown liveness keeps the seat: only an ended session or a proven-dead process frees it.
  if (!ended && !(await isSessionProvenGone(stored.sessionId, projectRoot)))
    return {
      allowed: false,
      reason: 'seat-held',
      why: `session ${stored.sessionId} still holds the seat, and nothing proves it ended`,
      fix: leadSessionFix({ other: holder, restart: false }),
    };
  return {
    allowed: true,
    transfer: {
      from: stored.sessionId,
      to: session.id,
      reason: ended ? 'session-ended' : 'process-dead',
      at: new Date(nowMs).toISOString(),
    },
  };
}

/** Why a session's save is unverified, and its class. */
interface UnprovenWriter extends LeadRefusal {
  seat: HandoffSeat;
  /** The caller's session, when it has one. */
  sessionId?: string;
}

/**
 * Class an unproven author, in this order (T16164). Doubt about the caller is no proof that
 * somebody else leads, and nothing here takes a holder for alive because nobody proved it dead.
 */
async function classifyUnproven(
  projectRoot: string,
  stored: LeadCrashCheckpoint | null,
  session: Session | null,
  refusal?: SeatRefusal & { reason: 'not-lead' | 'seat-held' },
): Promise<HandoffSeat> {
  // With `seat-held`, AgentMBX itself named the caller. Only an older holder is in the way.
  if (refusal?.reason !== 'seat-held') {
    const { observeLeadSeat } = await import('./resume-lead.js');
    const projectId = readDeclaredProjectIdentity(projectRoot)?.projectId ?? null;
    const observed = refusal?.observed ?? (await observeLeadSeat(projectRoot, projectId));
    const { incumbent } = observed;
    if (incumbent.state === 'live') return 'beside';
    // A stored checkpoint proves that this project once had a verified lead.
    if (!stored && !isHelper(session))
      if (
        ('missing' in observed && observed.missing) ||
        (incumbent.state === 'unknown' && incumbent.reason === 'no-local-record')
      )
        return 'none';
  }
  const holder = stored && stored.phase !== 'ended' ? stored.sessionId : null;
  if (holder && holder !== session?.id) {
    const active = (await getSession(holder, projectRoot))?.status === 'active';
    const held = active && (await sessionsHeldByBindings([holder], projectRoot)).get(holder);
    if (held === 'live-harness') return 'beside';
  }
  return isHelper(session) ? 'beside' : 'provisional';
}

/** Whether the caller was spawned, or runs in the role of a worker or subagent. */
function isHelper(session: Session | null): boolean {
  const { CLEO_AGENT_ROLE: role } = process.env;
  return !!session?.spawnedBySessionId || role === 'worker' || role === 'subagent';
}

/** Judge once whether this call's session may save or withdraw a handoff as the verified lead. */
async function judgeWriter(
  projectRoot: string,
  nowMs: number,
): Promise<
  | {
      lead: true;
      session: Session;
      stored: LeadCrashCheckpoint | null;
      transfer?: SeatTransfer;
    }
  | ({ lead: false } & UnprovenWriter)
> {
  let session: Session | null = null;
  let stored: LeadCrashCheckpoint | null = null;
  let refusal: (SeatRefusal & { reason: 'not-lead' | 'seat-held' }) | undefined;
  let { why, fix }: LeadRefusal = {
    why: 'no active session is bound to this call',
    fix: "Run 'cleo session start', then save again.",
  };
  try {
    const accessor = await getTaskAccessor(projectRoot);
    stored = parseCheckpoint(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY));
    const sessionId = await resolveBoundSessionId(projectRoot);
    const bound = sessionId ? await getSession(sessionId, projectRoot) : null;
    if (bound?.status === 'active') {
      session = bound;
      const seat = await resolveSeat(projectRoot, stored, session, nowMs);
      if (seat.allowed) return { lead: true, session, stored, transfer: seat.transfer };
      refusal = seat;
      ({ why, fix } = seat);
    }
  } catch (error) {
    why = `its seat could not be checked (${error instanceof Error ? error.message : String(error)})`;
    fix = 'Save it again; if it repeats, run cleo doctor.';
  }
  let seat: HandoffSeat;
  try {
    seat = await classifyUnproven(projectRoot, stored, session, refusal);
  } catch {
    // What failed proves nobody's life.
    seat = isHelper(session) ? 'beside' : 'provisional';
  }
  return { lead: false, seat, why, fix, ...(session && { sessionId: session.id }) };
}

/**
 * Whether the caller may withdraw a saved handoff: as its verified lead, or in a project that
 * never had an AgentMBX lead. The same decision classes a save (T16164).
 *
 * @param projectRoot - Project whose lead is checked.
 * @returns `null` for the verified lead, else the class of the caller with its reason and fix.
 * @task T16164
 */
export async function unprovenWriter(projectRoot: string): Promise<UnprovenWriter | null> {
  const writer = await judgeWriter(projectRoot, Date.now());
  return writer.lead ? null : writer;
}

/** What an unverified save does, by its class. */
const UNVERIFIED_SAVE: Record<HandoffSeat, string> = {
  beside: "marked unverified. It never replaces the lead's handoff and shows beside it",
  provisional:
    'marked unverified. Nobody could confirm who leads, so it is in force, unconfirmed, until a verified lead saves',
  none: 'marked unverified. It is in force: this project has no AgentMBX lead to check it against',
};

/**
 * Prepare the intent checkpoint committed by the enclosing task transaction. It never
 * refuses the task note: only the seat needs a verified lead.
 *
 * @param projectRoot - Project root.
 * @param taskId - Continuation task receiving the note.
 * @param note - Typed lead checkpoint note.
 * @param noteNumber - Position of the checkpoint in the guarded task update.
 * @param nowMs - Clock.
 * @returns The prepared checkpoint; the class of the save when the caller may not hold the seat,
 *   so the note is saved with that mark and the seat stays as it is; `null` when there is no
 *   typed note, or the checkpoint of a verified lead could not be built. Only a verified
 *   lead's save retires a hold (T15717), so an unproven one is never `null`.
 */
export async function prepareLeadCrashCheckpoint(
  projectRoot: string,
  taskId: string,
  note: string,
  noteNumber: number,
  nowMs = Date.now(),
): Promise<PreparedLeadCheckpoint | HandoffSeat | null> {
  const parsed = parseLeadCheckpointNote(note);
  if (!parsed) return null;
  const writer = await judgeWriter(projectRoot, nowMs);
  if (!writer.lead) {
    const who = writer.sessionId ? `Session ${writer.sessionId}` : 'This call';
    pushWarning({
      // @sync-invariant none:local-only The typed task note is saved. Only the machine-local copy is skipped.
      code: 'W_LEAD_SEAT_UNVERIFIED',
      message: `Your note is saved on ${taskId}, ${UNVERIFIED_SAVE[writer.seat]}. ${who} did not take the lead checkpoint seat: ${writer.why}. ${writer.fix}`,
    });
    return writer.seat;
  }
  const { session, stored } = writer;
  const sessionId = session.id;
  try {
    const local = await localFacts(projectRoot, stored, sessionId);
    const transfer = writer.transfer ?? stored?.transfer;
    return {
      holder: stored?.sessionId ?? null,
      checkpoint: fit({
        version: 1,
        phase: 'active',
        seat: await conversationSeat(projectRoot),
        seatCheckedAt: new Date(nowMs).toISOString(),
        at: new Date(nowMs).toISOString(),
        externalAt: stored?.externalAt ?? null,
        sessionId,
        agent: session.agentIdentifier ?? session.agentHandle ?? session.agent ?? null,
        officeEpoch: null,
        taskId,
        intent: {
          savedAt: new Date(nowMs).toISOString(),
          noteNumber,
          note,
          savedNextAction: parsed.leadHandoff.savedNextAction,
          ...('nextQueue' in parsed.leadHandoff && { nextQueue: parsed.leadHandoff.nextQueue }),
          blockers: parsed.leadHandoff.blockers,
        },
        ...local.facts,
        tasks: local.facts.tasks.map((task) =>
          task.id === taskId ? { ...task, latestNote: clipNote(note) } : task,
        ),
        mail: stored?.mail ?? [],
        openPrHeads: stored?.openPrHeads ?? [],
        omitted: local.omitted,
        warnings: local.warnings,
        ...(transfer && { transfer }),
      }),
    };
  } catch (error) {
    // The crash copy is an extra: whatever stops it must not cost the task note.
    pushWarning({
      // @sync-invariant none:local-only The typed task note is saved. Only the machine-local copy is skipped.
      code: 'W_LEAD_CHECKPOINT_SKIPPED',
      message: `Your note is saved on ${taskId}, but no crash checkpoint: ${error instanceof Error ? error.message : String(error)}`,
    });
    return null;
  }
}

/**
 * Write a prepared checkpoint inside the caller's task transaction, archiving a
 * replaced holder's last checkpoint. When another session took the seat since the
 * save was prepared, only the task note is saved, marked, and a warning says so.
 *
 * @param accessor - Accessor whose connection owns the transaction.
 * @param tx - The task transaction.
 * @param prepared - From {@link prepareLeadCrashCheckpoint}.
 * @returns `false` when the seat was lost, so the note must be stored as an unverified save.
 */
export async function commitLeadCrashCheckpoint(
  accessor: DataAccessor,
  tx: TransactionAccessor,
  prepared: PreparedLeadCheckpoint,
): Promise<boolean> {
  const { checkpoint, holder } = prepared;
  const current = parseCheckpoint(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY));
  const currentHolder = current?.sessionId ?? null;
  if (currentHolder !== holder && currentHolder !== checkpoint.sessionId) {
    pushWarning({
      // @sync-invariant none:local-only A lost seat race keeps the task note and reports the skipped checkpoint.
      code: 'W_LEAD_SEAT_TAKEN',
      message: `Session ${currentHolder} took the lead checkpoint seat first. Your note is saved on ${checkpoint.taskId}, ${UNVERIFIED_SAVE.beside}. The crash checkpoint is unchanged.`,
    });
    return false;
  }
  if (current && currentHolder !== checkpoint.sessionId)
    await tx.setMetaValue(LEAD_CHECKPOINT_PREVIOUS_KEY, current);
  await tx.setMetaValue(LEAD_CHECKPOINT_KEY, checkpoint);
  return true;
}

/** Whether two saved notes are one note: a save holds its own note without the task's stamp. */
function sameNote(a: string | null, b: string | null): boolean {
  if (a === b) return true;
  if (!a || !b || NOTE_STAMP.test(a) === NOTE_STAMP.test(b)) return false;
  // Clipping happens after the stamp, so clipped texts are compared as far as both go.
  const shown = [a, b]
    .filter((note) => note.length === 240 && note.endsWith('…'))
    .map((note) => note.replace(NOTE_STAMP, '').length - 1);
  const [x, y] = [a, b].map((note) => note.replace(NOTE_STAMP, '').slice(0, Math.min(...shown)));
  return x === y;
}

/** Whether the claims, PRs, workers or jobs, and optionally the claims' notes, differ from the saved ones. */
function itemsChanged(
  stored: LeadCrashCheckpoint,
  { facts, omitted }: LocalRead,
  notes: boolean,
): boolean {
  const differs = <T>(
    key: keyof LocalFacts,
    saved: T[],
    now: T[],
    id: (item: T) => string,
  ): boolean =>
    now.length + omitted[key] !== saved.length + stored.omitted[key] ||
    saved.some((item, index) => id(item) !== id(now[index] ?? item));
  return (
    differs('tasks', stored.tasks, facts.tasks, (task) => `${task.id} ${task.sessionId}`) ||
    (notes &&
      stored.tasks.some(
        (task, i) => !sameNote(task.latestNote, facts.tasks[i]?.latestNote ?? null),
      )) ||
    differs('prs', stored.prs, facts.prs, (pr) =>
      [pr.taskId, pr.number, pr.headSha, pr.state, pr.ciState].join(' '),
    ) ||
    differs(
      'workers',
      stored.workers,
      facts.workers,
      (worker) => `${worker.recordId} ${worker.stoppedAt}`,
    ) ||
    differs('jobs', stored.jobs, facts.jobs, (job) => `${job.id} ${job.state}`)
  );
}

async function defaultExternalReader(): Promise<LeadCheckpointExternalReader> {
  return {
    async readPrHeads(projectRoot) {
      const { readLeadPrHeads } = await import('./resume-lead.js');
      return (await readLeadPrHeads(projectRoot))?.nodes ?? null;
    },
    async readMail(projectRoot) {
      const [{ loadConfig }, { createAgentMbxClient }] = await Promise.all([
        import('../config.js'),
        import('../orchestrate/agentmbx.js'),
      ]);
      const configured = (await loadConfig(projectRoot)).orchestrate?.leadMailbox?.name;
      const mailbox = process.env['CLEO_LEAD_MAILBOX'] ?? configured;
      if (!mailbox) return [];
      const client = createAgentMbxClient();
      try {
        const result = await client.inbox(mailbox);
        return result.ok ? result.value.slice().reverse() : null;
      } finally {
        await client.close?.();
      }
    },
  };
}

// A Stop can run natively without Node or a store. Keep only validated selectors, never
// note text or an executable instruction. The native reader mirrors this shape (T15942).
const reminder = z
  .object({
    binding: z.string().length(64),
    sessionId: text,
    issuedAt: z.number().int().nonnegative(),
    savedAt: z.number().int().nonnegative().nullable(),
    taskId: z
      .string()
      .regex(/^T[0-9]{1,16}$/)
      .nullable(),
    pr: z.union([z.number().int().positive(), z.literal('select')]).nullable(),
  })
  .strict();

function reminderAddress(projectRoot: string, env: NodeJS.ProcessEnv) {
  const providers = TERMINAL_KEY_SOURCES.filter(
    ({ kind, envVar }) => kind === 'provider' && env[envVar],
  );
  if (providers.length !== 1 || !providers[0]) return;
  const { origin, envVar } = providers[0];
  const native = env[envVar];
  const binding = hash(
    'sha256',
    [realpathSync.native(projectRoot), origin, native, env.CLEO_AGENT_ID].join('\0'),
  );
  return { binding, native, path: join(getCleoHome(), 'run', 'lead-reminders', binding) };
}

function reminderMessage({ taskId, pr, savedAt }: z.infer<typeof reminder>): string {
  const state = savedAt === null ? 'No saved lead action.' : 'The saved lead action is stale.';
  const target = pr
    ? `--checkpoint-pr ${pr === 'select' ? '<linked-number>' : pr}`
    : '--checkpoint-task <open-unclaimed-id>';
  const setup = taskId ? '' : ' Declare a continuation task in project.resumeAnchors first.';
  return `${state}${setup} Keep all holds with --blocker. Save with cleo update ${taskId ?? '<continuation-id>'} ${target} --note "<next action>".`;
}

/** Consume a bounded notice for this one project and conversation, without opening a store. */
export function takeLeadActionReminder(
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  native?: string,
): string | undefined {
  try {
    const address = reminderAddress(projectRoot, env);
    if (!address || (native && native !== address.native)) return;
    const stat = lstatSync(address.path);
    if (!stat.isFile() || stat.size > 1024) return;
    const item = reminder.parse(JSON.parse(readFileSync(address.path, 'utf8')));
    const age = Date.now() - item.issuedAt;
    if (
      item.binding !== address.binding ||
      (env.CLEO_SESSION_ID && item.sessionId !== env.CLEO_SESSION_ID) ||
      age < 0 ||
      age >= LEAD_EXTERNAL_CHECKPOINT_THROTTLE_MS
    )
      return;
    unlinkSync(address.path);
    return reminderMessage(item);
  } catch {
    // A malformed, absent, or concurrently consumed notice must never hold a turn open.
    return;
  }
}

/** The `<session>:<conversation>` whose notices {@link showNotice} remembers. */
function noticeCaller(root: string, session: Session): string {
  return `${session.id}:${reminderAddress(root, process.env)?.binding.slice(0, 16) ?? ''}`;
}

/** Only name an earlier owner in this conversation if it is also the live verified lead. */
async function bindingNotice(
  root: string,
  session: Session,
  refusal: SeatRefusal,
): Promise<Notice> {
  const { why, claim } = refusal;
  const free = !process.env.CLEO_AGENT_ID && !process.env.CLEO_SESSION_ID;
  // A child is refused before AgentMBX is asked who leads this conversation.
  let { verifiedLead } = refusal;
  if (free && isChildSession(session)) {
    const { observeLeadSeat } = await import('./resume-lead.js');
    const project = readDeclaredProjectIdentity(root)?.projectId ?? null;
    const { held, incumbent } = await observeLeadSeat(root, project);
    if (held && 'head' in incumbent) verifiedLead = incumbent.head?.agent;
  }
  const prior = verifiedLead && free ? await findHarnessOwner(root, session, verifiedLead) : null;
  const owner = prior && !prior.adopted ? prior.session : null;
  const repair =
    owner &&
    isValidSessionId(owner.id) &&
    // As in the check itself, a session without a name leads its own conversation.
    [undefined, null, '', verifiedLead].includes(owner.agentHandle || owner.agentIdentifier) &&
    !isChildSession(owner) &&
    !isImplicitSession(owner)
      ? `If you are the incumbent, run cleo session resume ${owner.id} then cleo session status.`
      : claim
        ? `That conversation is live. Work under your own name here: run cleo session end, then cleo session start --agent <your-name>. Only once that conversation has ended or released the name, this one can lead: ${claim}. See who leads with cleo session board --lead.`
        : 'Check cleo session board --lead. This is a read-only check. No earlier lead session was verified here. Coordinate with the session owner before writing.';
  return {
    // @sync-invariant none:local-only This advisory never changes a binding or transfers authority.
    code: 'W_LEAD_NOT_RECORDED',
    state: why,
    text: `Session ${session.id} is not recorded as the lead. ${why}. ${repair}`,
  };
}

/** A receipt limits repeated warnings across short-lived CLI processes. It owns no seat. */
async function remindLead(
  root: string,
  checkpoint: Pick<LeadCrashCheckpoint, 'sessionId' | 'taskId' | 'intent' | 'prs'>,
  now: number,
  command: boolean,
  output?: AbortSignal,
  focus?: string | null,
) {
  const { sessionId, intent } = checkpoint;
  const address = reminderAddress(root, process.env);
  if (!address && !command) return;
  // An existing verified seat also receives CLI warnings outside a provider harness.
  const binding = address?.binding ?? hash('sha256', sessionId);
  const accessor = await getTaskAccessor(root);
  const project = readDeclaredProjectIdentity(root);
  const { readProjectResumeAnchors } = await import('../project-info.js');
  const declaration = project && readProjectResumeAnchors(root, project.projectId).declaration;
  const anchors = declaration?.status === 'valid' ? declaration.anchors : undefined;
  const taskId = anchors?.continuation?.kind === 'task' ? anchors.continuation.id : null;
  // Read legacy intent for advice only. Automatic writes must never claim its authorship.
  const legacy =
    !intent && taskId
      ? newestLeadHandoff(taskId, (await accessor.loadSingleTask(taskId))?.notes ?? [])
      : null;
  const stamp =
    legacy && NOTE_STAMP.test(legacy.note)
      ? (await import('./resume-intent.js')).isoOf(legacy.note.slice(0, 19))
      : null;
  if (legacy && !stamp) return;
  const saved = intent?.savedAt ?? stamp;
  const savedAt = saved ? Date.parse(saved) : null;
  const work = await checkWorkNotes(root, checkpoint, focus);
  const action =
    legacy?.saved ?? (intent?.note && parseLeadCheckpointNote(intent.note)?.leadHandoff);
  const moved =
    action &&
    'prNumber' in action &&
    checkpoint.prs.some(
      (pr) =>
        pr.number === action.prNumber &&
        (pr.state !== 'OPEN' || (pr.headSha && pr.headSha !== action.revisionSha)),
    );
  if (
    savedAt !== null &&
    !moved &&
    !work?.readFirst &&
    (Math.floor((now - savedAt) / 60_000) <= CHECKPOINT_AGING_MINUTES ||
      (action &&
        'prNumber' in action &&
        checkpoint.prs.some(
          (pr) =>
            pr.number === action.prNumber &&
            pr.state === 'OPEN' &&
            pr.headSha === action.revisionSha,
        ) &&
        (await import('./resume-lead.js')).isLeadWait(action.savedNextAction)))
  ) {
    if (command && address) {
      try {
        unlinkSync(address.path);
      } catch {
        // Usually there is no pending notice.
      }
    }
    return;
  }
  const key = 'lead_action_reminder';
  const previous = await accessor.getMetaValue<unknown>(key);
  const prior = reminder.extend({ command: z.boolean() }).safeParse(previous);
  const recent =
    prior.success &&
    prior.data.sessionId === sessionId &&
    prior.data.binding === binding &&
    prior.data.savedAt === savedAt &&
    now >= prior.data.issuedAt &&
    now - prior.data.issuedAt < LEAD_EXTERNAL_CHECKPOINT_THROTTLE_MS;
  if (recent && (!command || prior.data.command)) return;
  const links = checkpoint.prs.filter(
    (pr) => pr.state === 'OPEN' && pr.taskId !== taskId && anchors?.rootTaskIds.includes(pr.taskId),
  );
  const item = reminder.parse({
    binding,
    sessionId,
    savedAt,
    issuedAt: now,
    taskId,
    pr:
      links.length === 1
        ? links[0]?.number
        : checkpoint.prs.some((pr) => pr.state === 'OPEN')
          ? 'select'
          : null,
  });
  if (output?.aborted) return;
  if (command)
    pushWarning({
      // @sync-invariant none:local-only This is a local reminder, never a change in authority.
      code: 'W_LEAD_ACTION',
      message: work?.readFirst
        ? `Check the work note first with ${work.readFirst}. ${reminderMessage(item)}`
        : reminderMessage(item),
    });
  if ((await tryCompareAndSetMetaValue(root, key, previous, { ...item, command })) !== 'written')
    return;
  if (!recent && address) await atomicWriteJson(address.path, item, { mode: 0o600 });
}

/**
 * Seed or refresh a lead's checkpoint without changing its intent or waiting for a write lock.
 *
 * A changed claim, PR, worker or job is saved at once. A changed note inside the
 * throttle marks the checkpoint dirty, and the next turn end (`external`) saves it.
 * External facts keep their own five-minute throttle.
 *
 * @param projectRoot - Project root.
 * @param sessionId - Session doing the work.
 * @param options - `external`: a turn end, which also probes PRs and mail; `force`: ignore throttles.
 * @returns What happened. `not-lead` and `seat-held` leave the checkpoint untouched, as does
 *   `unanswered`: a `command` whose AgentMBX check timed out.
 */
export async function refreshLeadCrashCheckpoint(
  projectRoot: string,
  sessionId: string,
  options: {
    /** An ordinary CLI heartbeat, which can return a warning in the response. */
    command?: boolean;
    /** Closed after the command heartbeat budget. Detached Stop has no response here. */
    output?: AbortSignal;
    external?: boolean;
    force?: boolean;
    nowMs?: number;
    reader?: LeadCheckpointExternalReader;
  } = {},
): Promise<
  'not-lead' | 'seat-held' | 'unanswered' | 'throttled' | 'refreshed' | 'superseded' | 'locked'
> {
  const nowMs = options.nowMs ?? Date.now();
  const accessor = await getTaskAccessor(projectRoot);
  // The compare-and-set needs the raw value: parsing may reorder its keys.
  const raw = await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY);
  const stored = parseCheckpoint(raw);
  const session = await getSession(sessionId, projectRoot);
  if (session?.status !== 'active') return 'not-lead';
  if (stored?.phase === 'ended' && stored.sessionId === sessionId) return 'not-lead';
  // Before the check, which may again be slower than the response. A verified owner has none.
  if (options.command && !(stored?.sessionId === sessionId && stored.seat))
    await showNotice(projectRoot, noticeCaller(projectRoot, session), nowMs, options.output);
  const checkedAt = stored?.sessionId === sessionId && stored.seat && stored.seatCheckedAt;
  // One full wait a minute is enough: a timeout in between keeps the seat as it was.
  const quick =
    !!options.command && !!checkedAt && nowMs - Date.parse(checkedAt) < LEAD_CHECKPOINT_THROTTLE_MS;
  const seat = await resolveSeat(projectRoot, stored, session, nowMs, {
    command: options.command,
    ...(quick && { waitMs: 150 }),
  });
  if (!seat.allowed) {
    // A later timeout must not count as the old seat.
    if (stored?.seat && stored.sessionId === sessionId && seat.replaced)
      await tryCompareAndSetMetaValue(projectRoot, LEAD_CHECKPOINT_KEY, raw, {
        ...stored,
        seat: undefined,
      });
    const { CLEO_AGENT_ROLE: role, CLEO_AGENT_ID: agent } = process.env;
    const output = options.command ? options.output : 'closed';
    const address = reminderAddress(projectRoot, process.env);
    const name = agent || session.agentHandle || session.agentIdentifier;
    const known = seat.live ?? stored?.agent;
    if (
      options.command &&
      stored?.sessionId === sessionId &&
      process.env.CLEO_SESSION_ID === sessionId &&
      !address
    ) {
      // A shell without a provider that lost the seat may still read its previous reminder.
      if (!options.output?.aborted)
        await remindLead(projectRoot, stored, nowMs, true, options.output);
    } else if (seat.unrelated || role === 'worker' || role === 'subagent') {
      // It never claimed to lead.
    } else if (seat.timedOut || !address) {
      // Nothing speaks against the session, but silence would hide that nothing is saved.
      const maybeLead = known ? name === known || (!name && !!address) : !!address;
      if (role === 'lead' || maybeLead)
        await showNotice(
          projectRoot,
          noticeCaller(projectRoot, session),
          nowMs,
          output,
          seat.timedOut
            ? notSavedNotice(
                'AgentMBX did not answer in time',
                `If you lead this project, test it with agentmbx lead state --project ${projectRoot}. Each command checks again and saves once it answers.`,
              )
            : NO_CONVERSATION,
        );
    } else {
      const caller = noticeCaller(projectRoot, session);
      if (!(await noticeKnown(projectRoot, caller, seat.why, nowMs)))
        await showNotice(
          projectRoot,
          caller,
          nowMs,
          output,
          await bindingNotice(projectRoot, session, seat),
        );
    }
    return options.command && seat.timedOut ? 'unanswered' : seat.reason;
  }

  if (options.command)
    await showNotice(projectRoot, noticeCaller(projectRoot, session), nowMs, options.output, null);
  const due = (at: string | null | undefined, throttle: number): boolean =>
    options.force === true || !at || nowMs - Date.parse(at) >= throttle;
  const turnEnd = options.external === true;
  const external = turnEnd && due(stored?.externalAt, LEAD_EXTERNAL_CHECKPOINT_THROTTLE_MS);
  const localDue =
    seat.transfer !== undefined ||
    due(stored?.at, LEAD_CHECKPOINT_THROTTLE_MS) ||
    due(stored?.seatCheckedAt, LEAD_CHECKPOINT_THROTTLE_MS) ||
    (turnEnd && stored !== null && (await isDirty(accessor, stored)));
  const local = await localFacts(projectRoot, stored, sessionId);
  const intent = stored?.intent
    ? { ...stored.intent, savedAt: stored.intent.savedAt ?? stored.at }
    : null;
  if (options.command || turnEnd)
    await remindLead(
      projectRoot,
      { intent, sessionId, taskId: stored?.taskId ?? null, prs: local.facts.prs },
      nowMs,
      !!options.command,
      options.output,
      session.taskWork?.taskId ?? null,
    ).catch(() => undefined);
  // A turn end also compares notes, so a change whose dirty mark hit a lock is still saved.
  if (!external && !localDue && stored && !itemsChanged(stored, local, turnEnd)) {
    if (!turnEnd && itemsChanged(stored, local, true) && !(await isDirty(accessor, stored)))
      await markDirty(projectRoot, nowMs);
    return 'throttled';
  }

  const transfer = seat.transfer ?? stored?.transfer;
  const next: LeadCrashCheckpoint = {
    version: 1,
    phase: 'active',
    seat: (await conversationSeat(projectRoot)) ?? stored?.seat,
    seatCheckedAt: quick ? stored?.seatCheckedAt : new Date(nowMs).toISOString(),
    at: new Date(nowMs).toISOString(),
    externalAt: stored?.externalAt ?? null,
    sessionId,
    agent: session.agentIdentifier ?? session.agentHandle ?? session.agent ?? null,
    officeEpoch: stored?.officeEpoch ?? null,
    taskId: stored?.taskId ?? null,
    intent,
    ...local.facts,
    mail: stored?.mail ?? [],
    openPrHeads: stored?.openPrHeads ?? [],
    omitted: { ...local.omitted },
    warnings: local.warnings,
    ...(transfer && { transfer }),
  };
  if (external) {
    const reader = options.reader ?? (await defaultExternalReader());
    const [heads, mail] = await Promise.all([
      reader.readPrHeads(projectRoot).catch(() => null),
      reader.readMail(projectRoot).catch(() => null),
    ]);
    if (heads) {
      next.openPrHeads = heads;
      next.omitted.openPrHeads = 0;
    } else
      next.warnings.push('external PRs: probe failed; retained the previous checkpoint values');
    if (mail) {
      next.mail = mail;
      next.omitted.mail = 0;
    } else next.warnings.push('mail: probe failed; retained the previous checkpoint values');
    if (heads && mail) next.externalAt = next.at;
  }
  if ((await getSession(sessionId, projectRoot))?.status !== 'active') return 'not-lead';
  const outcome = await tryCompareAndSetMetaValue(
    projectRoot,
    LEAD_CHECKPOINT_KEY,
    raw,
    fit(next),
    seat.transfer ? { also: { [LEAD_CHECKPOINT_PREVIOUS_KEY]: stored } } : {},
  );
  if (outcome === 'written') return 'refreshed';
  await markDirty(projectRoot, nowMs);
  return outcome;
}
