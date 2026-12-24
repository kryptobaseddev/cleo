/**
 * Machine-local lead crash checkpoints (T15649, design slice 6).
 *
 * Intent is written in the task mutation's transaction. The first ordinary lead
 * mutation seeds local facts; later refreshes preserve intent. Only the verified
 * project lead takes the seat: when it is empty, or once its holder ended or is proven dead.
 * A transfer is recorded in the checkpoint and keeps the old holder's last one.
 */

import type { DataAccessor, Session, TransactionAccessor } from '@cleocode/contracts';
import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { readDeclaredProjectIdentity } from '@cleocode/paths';
import { desc, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { CleoError } from '../errors.js';
import { pushWarning } from '../output.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import {
  getSession,
  isSessionProvenGone,
  resolveBoundSessionId,
  updateSession,
} from '../store/session-store.js';
import { getDb } from '../store/sqlite.js';
import { tryCompareAndSetMetaValue } from '../store/sqlite-data-accessor.js';
import { tasks } from '../store/tasks-schema.js';
import { isChildSession } from './retire-worker-session.js';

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
const READ_RESERVE_BYTES = 1024;

const text = z.string().min(1);
const iso = z.string().datetime();
const omitted = z.object({
  tasks: z.number().int().nonnegative(),
  prs: z.number().int().nonnegative(),
  workers: z.number().int().nonnegative(),
  jobs: z.number().int().nonnegative(),
  mail: z.number().int().nonnegative(),
  openPrHeads: z.number().int().nonnegative(),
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
  for (const key of ['mail', 'openPrHeads', 'jobs', 'workers', 'prs', 'tasks'] as const) {
    while (size(fitted) > budget && fitted[key].length > 0) {
      fitted[key].pop();
      fitted.omitted[key]++;
    }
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

async function claimedTasks(projectRoot: string): Promise<LocalFacts['tasks']> {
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
  return rows.flatMap((row) => {
    if (!row.sessionId) return [];
    const { notes, ...task } = row;
    return [{ ...task, sessionId: row.sessionId, latestNote: latestNote(notes) }];
  });
}

async function localFacts(
  projectRoot: string,
  previous: LocalFacts,
): Promise<{ facts: LocalFacts; warnings: string[] }> {
  const warnings: string[] = [];
  const fallback = async <T>(name: string, prior: T, read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch {
      warnings.push(`${name}: refresh failed; retained the previous checkpoint values`);
      return prior;
    }
  };
  const [claimed, prs, workers, jobs] = await Promise.all([
    fallback('tasks', previous.tasks, () => claimedTasks(projectRoot)),
    fallback('prs', previous.prs, async () => {
      const { latestPrLinks } = await import('../tasks/pr-link.js');
      return (await latestPrLinks(projectRoot))
        .map((link) => ({
          taskId: link.taskId,
          number: link.prNumber,
          headSha: link.headSha,
          state: link.state,
          ciState: link.ciState,
          recordedAt: link.recordedAt,
        }))
        .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
    }),
    fallback('workers', previous.workers, async () => {
      const { listWorkerRecords } = await import('../orchestrate/worker-records.js');
      return (await listWorkerRecords(projectRoot, () => undefined)).map((worker) => ({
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
    }),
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
  return { facts: { tasks: claimed, prs, workers, jobs }, warnings };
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
) {
  const accessor = await getTaskAccessor(projectRoot);
  const stored = parseCheckpoint(
    await accessor.getMetaValue<unknown>(
      previous ? LEAD_CHECKPOINT_PREVIOUS_KEY : LEAD_CHECKPOINT_KEY,
    ),
  );
  if (!stored) return null;
  const dirty = !previous && (await isDirty(accessor, stored));
  const ageMinutes = Math.max(0, Math.floor((nowMs - Date.parse(stored.at)) / 60_000));
  const externalAgeMinutes =
    stored.externalAt === null
      ? null
      : Math.max(0, Math.floor((nowMs - Date.parse(stored.externalAt)) / 60_000));
  const mailbox = process.env['CLEO_LEAD_MAILBOX'];
  return {
    ...stored,
    ...(dirty && { dirty }),
    expansion: {
      tasks: 'cleo list --field /data/tasks',
      prs: 'cleo session board --prs',
      workers: 'cleo session board --workers',
      jobs: 'cleo session job list',
      mail: mailbox ? `agentmbx inbox ${mailbox}` : 'agentmbx inbox',
      openPrHeads: 'cleo session board --lead --prs',
      ...(stored.intent?.noteOmitted && stored.taskId
        ? {
            note: `cleo show ${stored.taskId} --recent-notes 1 --field /data/task/notePage`,
          }
        : {}),
      ...(stored.transfer && !previous
        ? { previous: 'cleo session board --lead --crash-checkpoint --cursor previous' }
        : {}),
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

/** What {@link leadStanding} proved. `unverifiable`: this machine has no AgentMBX to ask. */
type LeadStanding = 'lead' | 'not-lead' | 'unverifiable';

/** How {@link isLeadSession} asks AgentMBX. */
export interface LeadProbe {
  /** Limit for the AgentMBX call. */
  readonly timeoutMs?: number;
  /** Called when the call ran out of time, so the answer proves nothing. */
  readonly onTimeout?: () => void;
}

async function leadStanding(
  projectRoot: string,
  session: Session,
  probe: LeadProbe = {},
): Promise<LeadStanding> {
  // Checked first: a child shares the lead's harness session id, and it costs no mailbox read.
  if (isChildSession(session)) return 'not-lead';
  const { observeLeadSeat } = await import('./resume-lead.js');
  const { incumbent, held } = await observeLeadSeat(
    projectRoot,
    readDeclaredProjectIdentity(projectRoot)?.projectId ?? null,
    undefined,
    probe.timeoutMs,
  );
  if (held) return 'lead';
  if ('reason' in incumbent && incumbent.reason === 'timeout') probe.onTimeout?.();
  return incumbent.state === 'unknown' && ['disabled', 'unavailable'].includes(incumbent.reason)
    ? 'unverifiable'
    : 'not-lead';
}

/**
 * Whether the calling session is the project's lead: the live incumbent that
 * `cleo session board --lead` reports, in its own session. `CLEO_AGENT_ROLE=lead` and a
 * lead record prove nothing here, because an epic lead has both. A worker, a spawned
 * session and a session with a parent are never the project lead.
 *
 * The one shared project-lead check: reuse it instead of testing the role again.
 *
 * @param projectRoot - Project whose incumbent is read from AgentMBX.
 * @param session - The caller's own session. The harness id comes from this process, so
 *   another session's record gives a wrong answer.
 * @param probe - Time limit and timeout notice for the AgentMBX call.
 * @returns `true` only when AgentMBX names this session as the live lead.
 * @task T15649
 */
export async function isLeadSession(
  projectRoot: string,
  session: Session,
  probe?: LeadProbe,
): Promise<boolean> {
  return (await leadStanding(projectRoot, session, probe)) === 'lead';
}

/** Decide whether a session may write the checkpoint, and whether that transfers the seat. */
async function resolveSeat(
  projectRoot: string,
  stored: LeadCrashCheckpoint | null,
  session: Session,
  nowMs: number,
): Promise<
  | { allowed: true; transfer?: SeatTransfer }
  | { allowed: false; reason: 'not-lead' | 'unverifiable' | 'seat-held' }
> {
  if (stored?.sessionId === session.id) return { allowed: true };
  const standing = await leadStanding(projectRoot, session);
  if (standing !== 'lead') return { allowed: false, reason: standing };
  if (!stored) return { allowed: true };
  const ended =
    stored.phase === 'ended' ||
    (await getSession(stored.sessionId, projectRoot))?.status !== 'active';
  // Unknown liveness keeps the seat: only an ended session or a proven-dead process frees it.
  if (!ended && !(await isSessionProvenGone(stored.sessionId, projectRoot)))
    return { allowed: false, reason: 'seat-held' };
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

/** Keep a refused checkpoint note on the caller's own session; `false` when it could not be saved. */
async function keepRefusedNote(
  projectRoot: string,
  session: Session,
  taskId: string,
  note: string,
): Promise<boolean> {
  try {
    const entry = `Refused lead checkpoint for ${taskId}: ${note}`;
    const notes = session.notes ?? [];
    if (notes.includes(entry)) return true;
    return (await updateSession(session.id, { notes: [...notes, entry] }, projectRoot)) !== null;
  } catch {
    return false;
  }
}

/**
 * Prepare the intent checkpoint committed by the enclosing task transaction.
 *
 * @param projectRoot - Project root.
 * @param taskId - Continuation task receiving the note.
 * @param note - Typed lead checkpoint note.
 * @param nowMs - Clock.
 * @returns The prepared checkpoint, or `null` without an active session or a typed note.
 * @throws {CleoError} When the seat or the size refuses it; the note stays on the caller's session.
 */
export async function prepareLeadCrashCheckpoint(
  projectRoot: string,
  taskId: string,
  note: string,
  nowMs = Date.now(),
): Promise<PreparedLeadCheckpoint | null> {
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
    // Without AgentMBX nobody can prove the lead. The task note still saves, as it did
    // before checkpoints, and the empty seat stays empty.
    if (!seat.allowed && seat.reason === 'unverifiable' && !stored) {
      pushWarning({
        // @sync-invariant none:local-only The typed task note is saved. Only the machine-local copy is skipped.
        code: 'W_LEAD_SEAT_UNVERIFIED',
        message:
          'No crash checkpoint was saved: AgentMBX is unavailable, so the project lead cannot be verified. Your note is saved on the task.',
      });
      return null;
    }
    if (!seat.allowed) {
      const holder = stored?.sessionId ?? null;
      // @sync-invariant none:local-only Only a lead session writes the checkpoint, and never over a live holder.
      throw new CleoError(
        ExitCode.SESSION_UNBOUND,
        seat.reason === 'seat-held'
          ? `Session ${holder} still holds the lead checkpoint seat, and nothing proves it ended.`
          : `Session ${sessionId} is not the verified project lead, so it cannot take the lead checkpoint seat.`,
        {
          codeName: 'E_LEAD_SEAT_REQUIRED',
          fix:
            seat.reason === 'seat-held'
              ? `Run cleo session board --lead to verify the incumbent. The next lead can save once session ${holder} has ended or its process is gone.`
              : 'Run cleo session board --lead to verify the incumbent, and save the checkpoint from that lead session.',
          details: {
            field: 'lead_checkpoint',
            holderSessionId: holder,
            callerSessionId: sessionId,
          },
        },
      );
    }
    const local = await localFacts(projectRoot, stored ?? NO_FACTS);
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
          blockers: parsed.leadHandoff.blockers,
        },
        ...local.facts,
        tasks: local.facts.tasks.map((task) =>
          task.id === taskId ? { ...task, latestNote: clipNote(note) } : task,
        ),
        mail: stored?.mail ?? [],
        openPrHeads: stored?.openPrHeads ?? [],
        omitted: emptyOmitted(),
        warnings: local.warnings,
        ...(transfer && { transfer }),
      }),
    };
  } catch (error) {
    if (!(error instanceof CleoError)) throw error;
    const kept = await keepRefusedNote(projectRoot, session, taskId, note);
    // @sync-invariant none:local-only The same refusal, now naming where the refused note was kept.
    throw new CleoError(error.code, error.message, {
      ...(error.codeName && { codeName: error.codeName }),
      fix: kept
        ? `${error.fix} Your note is kept: cleo session show ${sessionId} --field /data/notes`
        : `${error.fix} Your note is in this error's details.`,
      details: {
        field: 'lead_checkpoint',
        ...error.details,
        ...(kept ? { noteKeptIn: sessionId } : { note }),
      },
    });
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

/** Whether the claims, PRs, workers or jobs, and optionally the claims' notes, differ from the saved ones. */
function itemsChanged(stored: LeadCrashCheckpoint, facts: LocalFacts, notes: boolean): boolean {
  const differs = <T>(saved: T[], dropped: number, now: T[], key: (item: T) => string): boolean =>
    now.length !== saved.length + dropped ||
    saved.some((item, index) => key(item) !== key(now[index] ?? item));
  return (
    differs(stored.tasks, stored.omitted.tasks, facts.tasks, (t) =>
      [t.id, t.sessionId, notes && t.latestNote].join(' '),
    ) ||
    differs(stored.prs, stored.omitted.prs, facts.prs, (pr) =>
      [pr.taskId, pr.number, pr.headSha, pr.state, pr.ciState].join(' '),
    ) ||
    differs(
      stored.workers,
      stored.omitted.workers,
      facts.workers,
      (worker) => `${worker.recordId} ${worker.stoppedAt}`,
    ) ||
    differs(stored.jobs, stored.omitted.jobs, facts.jobs, (job) => `${job.id} ${job.state}`)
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
 * A changed claim, PR, worker or job is saved at once. Any other change inside the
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
  const local = await localFacts(projectRoot, stored ?? NO_FACTS);
  // A turn end also compares notes, so a change whose dirty mark hit a lock is still saved.
  if (!external && !localDue && stored && !itemsChanged(stored, local.facts, turnEnd)) {
    if (!turnEnd && !(await isDirty(accessor, stored))) await markDirty(projectRoot, nowMs);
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
    omitted: emptyOmitted(),
    warnings: local.warnings,
    ...(transfer && { transfer }),
  };
  if (external) {
    const reader = options.reader ?? (await defaultExternalReader());
    const [heads, mail] = await Promise.all([
      reader.readPrHeads(projectRoot).catch(() => null),
      reader.readMail(projectRoot).catch(() => null),
    ]);
    if (heads) next.openPrHeads = heads;
    else next.warnings.push('external PRs: probe failed; retained the previous checkpoint values');
    if (mail) next.mail = mail;
    else next.warnings.push('mail: probe failed; retained the previous checkpoint values');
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
