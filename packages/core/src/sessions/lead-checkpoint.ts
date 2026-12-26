/**
 * Machine-local lead crash checkpoints (T15649, design slice 6).
 *
 * Intent is written in the task mutation's transaction. The first ordinary lead
 * mutation seeds local facts; later refreshes preserve intent. Only the verified
 * project lead takes the seat: when it is empty, or once its holder ended or is proven dead.
 * Anyone else's checkpoint note is still saved on the task, marked unverified.
 * A transfer is recorded in the checkpoint and keeps the old holder's last one.
 */

import type { DataAccessor, Session, TransactionAccessor } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import type { LeadQueueItem } from '@cleocode/contracts/resume.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { desc, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { CleoError } from '../errors.js';
import { pushWarning } from '../output.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  findHarnessOwner,
  getSession,
  hasLiveParent,
  isChildSession,
  isImplicitSession,
  isSessionProvenGone,
  leadSessionFix,
  resolveBoundSessionId,
} from '../store/session-store.js';
import { getDb } from '../store/sqlite.js';
import { tryCompareAndSetMetaValue } from '../store/sqlite-data-accessor.js';
import { tasks } from '../store/tasks-schema.js';
import { isLeadQueue } from './handoff-note.js';
import type { WaitSeat } from './resume-lead.js';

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
  at: iso,
  externalAt: iso.nullable(),
  sessionId: text,
  agent: text.nullable(),
  officeEpoch: z.number().int().nonnegative().nullable(),
  taskId: text.nullable(),
  intent: z
    .object({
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

type LocalFacts = Pick<LeadCrashCheckpoint, 'tasks' | 'prs' | 'workers' | 'jobs'>;
type SeatTransfer = NonNullable<LeadCrashCheckpoint['transfer']>;
const NO_FACTS: LocalFacts = { tasks: [], prs: [], workers: [], jobs: [] };

function emptyOmitted(): LeadCrashCheckpoint['omitted'] {
  return { tasks: 0, prs: 0, workers: 0, jobs: 0, mail: 0, openPrHeads: 0 };
}

function parseCheckpoint(value: unknown): LeadCrashCheckpoint | null {
  const parsed = checkpointSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Read the recorded incumbent without probing remote services or transferring authority.
 * @remarks Check session liveness separately before giving this seat priority.
 * @param projectRoot - Project directory.
 * @returns The validated active checkpoint, or null when there is none.
 * @example
 * ```typescript
 * const incumbent = (await readActiveLeadSeat(root))?.sessionId;
 * ```
 */
export async function readActiveLeadSeat(projectRoot: string) {
  const accessor = await getTaskAccessor(projectRoot);
  const seat = parseCheckpoint(await accessor.getMetaValue(LEAD_CHECKPOINT_KEY));
  return seat?.phase === 'active' ? seat : null;
}

function size(checkpoint: LeadCrashCheckpoint): number {
  return Buffer.byteLength(JSON.stringify(checkpoint));
}

function fit(checkpoint: LeadCrashCheckpoint): LeadCrashCheckpoint {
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

function latestNote(json: string | null): string | null {
  if (!json) return null;
  try {
    const notes = JSON.parse(json) as unknown;
    if (!Array.isArray(notes)) return null;
    const last = notes.at(-1);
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
      return [{ ...task, sessionId: row.sessionId, latestNote: latestNote(notes) }];
    })
    .sort((a, b) => Number(b.sessionId === holder) - Number(a.sessionId === holder));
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
 * Every claimed task or worker record, unbounded, in the order the checkpoint keeps them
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
  const items = await claimedTasks(projectRoot, stored?.sessionId ?? '');
  return { section, total: items.length, items };
}

interface LocalRead {
  facts: LocalFacts;
  /** Counts of items the last checkpoint left out and this read did not list again. */
  omitted: LeadCrashCheckpoint['omitted'];
  warnings: string[];
}

/** Read the board state; a failed section keeps the stored items and their omitted count. */
async function localFacts(
  projectRoot: string,
  stored: LeadCrashCheckpoint | null,
  holder: string,
): Promise<LocalRead> {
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
    fallback('jobs', previous.jobs, async () => {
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

/** Whether a skipped or throttled save left a change the checkpoint does not hold. */
async function isDirty(accessor: DataAccessor, stored: LeadCrashCheckpoint): Promise<boolean> {
  const marked = iso.safeParse(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_DIRTY_KEY));
  return marked.success && Date.parse(marked.data) >= Date.parse(stored.at);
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
  // The same read backs the compact projection and its explicit expansion.
  const { readCurrentOwnerWait } = await import('./owner-wait.js');
  const ownerWait = await readCurrentOwnerWait(projectRoot, previous ? null : waitSeat);
  const ageMinutes = Math.max(0, Math.floor((nowMs - Date.parse(stored.at)) / 60_000));
  const externalAgeMinutes =
    stored.externalAt === null
      ? null
      : Math.max(0, Math.floor((nowMs - Date.parse(stored.externalAt)) / 60_000));
  const mailbox = process.env['CLEO_LEAD_MAILBOX'];
  return {
    ...stored,
    ownerWait,
    ...(dirty && { dirty }),
    expansion: {
      tasks: `${CHECKPOINT_READ} --cursor tasks`,
      prs: 'cleo review links',
      workers: `${CHECKPOINT_READ} --cursor workers`,
      jobs: 'cleo session job list',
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
    ageText: `the last checkpoint was ${ageMinutes} minutes old`,
    freshness:
      ageMinutes <= 5
        ? ('fresh' as const)
        : ageMinutes <= 30
          ? ('aging' as const)
          : ('stale' as const),
    externalAgeMinutes,
    externalAgeText:
      externalAgeMinutes === null
        ? null
        : `the external facts were ${externalAgeMinutes} minutes old`,
  };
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
      (await hasLiveParent(session, projectRoot))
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

/** Why the calling session is not the verified project lead, or `null` when it is. */
async function whyNotLead(
  projectRoot: string,
  session: Session,
  capture?: (seat: WaitSeat) => void,
): Promise<(LeadRefusal & { unavailable?: true }) | null> {
  // Checked first: a child shares the lead's harness session id, and it costs no mailbox read.
  if (isChildSession(session) || (!capture && isImplicitSession(session))) {
    const doubt = await harnessDoubt(projectRoot, session);
    if (doubt) return doubt;
  }
  const { observeLeadSeat } = await import('./resume-lead.js');
  const { incumbent, held, waitSeat } = await observeLeadSeat(
    projectRoot,
    readDeclaredProjectIdentity(projectRoot)?.projectId ?? null,
  );
  if (!held) {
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
    return {
      ...(unavailable && { unavailable: true as const }),
      why:
        incumbent.state === 'unknown'
          ? `AgentMBX verified no lead (${incumbent.reason})`
          : 'AgentMBX does not name it as the live lead',
      fix: "The seat follows AgentMBX's live lead. Run 'cleo session board --lead' to see who that is, then save again from that lead's own session.",
    };
  }
  // The harness id is proven, but every Agent-tool worker inherits it.
  const name = session.agentHandle || session.agentIdentifier;
  const lead = 'head' in incumbent ? incumbent.head?.agent : undefined;
  if (name && name !== lead)
    return {
      why: `it runs as ${name}, and the live lead is ${lead}`,
      fix: leadSessionFix({ restart: true, lead }),
    };
  // Its parent ended. Only the lead's name tells the lead's second session from a worker.
  if (session.parentSessionId && !name)
    return {
      why: `it was started inside the harness of session ${session.parentSessionId} without the lead's name`,
      fix: leadSessionFix({ restart: true, lead }),
    };
  // An implicit session can report another question from the same verified
  // native lead. It still cannot write a checkpoint or start a goal.
  const doubt = await checkHarness(projectRoot, session, lead, !!capture && !!waitSeat);
  if (doubt) return doubt;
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
): Promise<
  | { allowed: true; transfer?: SeatTransfer }
  | ({ allowed: false; reason: 'not-lead' | 'seat-held' } & LeadRefusal)
> {
  if (stored?.sessionId === session.id) return { allowed: true };
  const refusal = await whyNotLead(projectRoot, session);
  if (refusal) return { allowed: false, reason: 'not-lead', why: refusal.why, fix: refusal.fix };
  if (!stored) return { allowed: true };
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

/**
 * Prepare the intent checkpoint committed by the enclosing task transaction. It never
 * refuses the task note: only the seat needs a verified lead.
 *
 * @param projectRoot - Project root.
 * @param taskId - Continuation task receiving the note.
 * @param note - Typed lead checkpoint note.
 * @param nowMs - Clock.
 * @returns The prepared checkpoint; `'unverified'` when the caller may not hold the seat, so
 *   the note is saved with that mark and the seat stays as it is; `null` when there is no
 *   active session or typed note, or the checkpoint could not be built.
 */
export async function prepareLeadCrashCheckpoint(
  projectRoot: string,
  taskId: string,
  note: string,
  nowMs = Date.now(),
): Promise<PreparedLeadCheckpoint | 'unverified' | null> {
  const sessionId = await resolveBoundSessionId(projectRoot);
  const session = sessionId ? await getSession(sessionId, projectRoot) : null;
  if (!sessionId || session?.status !== 'active') return null;
  const { parseLeadCheckpointNote } = await import('./resume-lead.js');
  const parsed = parseLeadCheckpointNote(note);
  if (!parsed) return null;
  const accessor = await getTaskAccessor(projectRoot);
  const stored = parseCheckpoint(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY));
  try {
    const seat = await resolveSeat(projectRoot, stored, session, nowMs);
    if (!seat.allowed) {
      pushWarning({
        // @sync-invariant none:local-only The typed task note is saved. Only the machine-local copy is skipped.
        code: 'W_LEAD_SEAT_UNVERIFIED',
        message: `Your note is saved on ${taskId}, marked unverified. Session ${sessionId} did not take the lead checkpoint seat: ${seat.why}. ${seat.fix}`,
      });
      return 'unverified';
    }
    const local = await localFacts(projectRoot, stored, sessionId);
    const transfer = seat.transfer ?? stored?.transfer;
    return {
      holder: stored?.sessionId ?? null,
      checkpoint: fit({
        version: 1,
        phase: 'active',
        at: new Date(nowMs).toISOString(),
        externalAt: stored?.externalAt ?? null,
        sessionId,
        agent: session.agentIdentifier ?? session.agentHandle ?? session.agent ?? null,
        officeEpoch: null,
        taskId,
        intent: {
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
 * save was prepared, only the task note is saved and a warning says so.
 *
 * @param accessor - Accessor whose connection owns the transaction.
 * @param tx - The task transaction.
 * @param prepared - From {@link prepareLeadCrashCheckpoint}.
 */
export async function commitLeadCrashCheckpoint(
  accessor: DataAccessor,
  tx: TransactionAccessor,
  prepared: PreparedLeadCheckpoint,
): Promise<void> {
  const { checkpoint, holder } = prepared;
  const current = parseCheckpoint(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY));
  const currentHolder = current?.sessionId ?? null;
  if (currentHolder !== holder && currentHolder !== checkpoint.sessionId) {
    pushWarning({
      // @sync-invariant none:local-only A lost seat race keeps the task note and reports the skipped checkpoint.
      code: 'W_LEAD_SEAT_TAKEN',
      message: `Session ${currentHolder} took the lead checkpoint seat first. Your note is saved on ${checkpoint.taskId}, but the crash checkpoint is unchanged.`,
    });
    return;
  }
  if (current && currentHolder !== checkpoint.sessionId)
    await tx.setMetaValue(LEAD_CHECKPOINT_PREVIOUS_KEY, current);
  await tx.setMetaValue(LEAD_CHECKPOINT_KEY, checkpoint);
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
 * @returns What happened. `not-lead` and `seat-held` wrote nothing.
 */
export async function refreshLeadCrashCheckpoint(
  projectRoot: string,
  sessionId: string,
  options: {
    external?: boolean;
    force?: boolean;
    nowMs?: number;
    reader?: LeadCheckpointExternalReader;
  } = {},
): Promise<'not-lead' | 'seat-held' | 'throttled' | 'refreshed' | 'superseded' | 'locked'> {
  const nowMs = options.nowMs ?? Date.now();
  const accessor = await getTaskAccessor(projectRoot);
  // The compare-and-set needs the raw value: parsing may reorder its keys.
  const raw = await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY);
  const stored = parseCheckpoint(raw);
  const session = await getSession(sessionId, projectRoot);
  if (session?.status !== 'active') return 'not-lead';
  if (stored?.phase === 'ended' && stored.sessionId === sessionId) return 'not-lead';
  const seat = await resolveSeat(projectRoot, stored, session, nowMs);
  if (!seat.allowed) return seat.reason === 'seat-held' ? 'seat-held' : 'not-lead';

  const due = (at: string | null | undefined, throttle: number): boolean =>
    options.force === true || !at || nowMs - Date.parse(at) >= throttle;
  const turnEnd = options.external === true;
  const external = turnEnd && due(stored?.externalAt, LEAD_EXTERNAL_CHECKPOINT_THROTTLE_MS);
  const localDue =
    seat.transfer !== undefined ||
    due(stored?.at, LEAD_CHECKPOINT_THROTTLE_MS) ||
    (turnEnd && stored !== null && (await isDirty(accessor, stored)));
  const local = await localFacts(projectRoot, stored, sessionId);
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
    at: new Date(nowMs).toISOString(),
    externalAt: stored?.externalAt ?? null,
    sessionId,
    agent: session.agentIdentifier ?? session.agentHandle ?? session.agent ?? null,
    officeEpoch: stored?.officeEpoch ?? null,
    taskId: stored?.taskId ?? null,
    intent: stored?.intent ?? null,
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
