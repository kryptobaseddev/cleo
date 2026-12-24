/**
 * Machine-local lead crash checkpoints (T15649, design slice 6).
 *
 * Intent is written in the task mutation's transaction. The first ordinary lead
 * mutation seeds local facts; later refreshes preserve intent and never transfer the seat.
 */

import { ExitCode } from '@cleocode/contracts/exit-codes.js';
import { desc, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { CleoError } from '../errors.js';
import { getTaskAccessor } from '../store/data-accessor.js';
import { getSession, resolveBoundSessionId } from '../store/session-store.js';
import { getDb } from '../store/sqlite.js';
import { tryCompareAndSetMetaValue } from '../store/sqlite-data-accessor.js';
import { tasks } from '../store/tasks-schema.js';

/** Schema-metadata key holding the latest machine-local lead checkpoint. */
export const LEAD_CHECKPOINT_KEY = 'lead_checkpoint';
/** Minimum interval between mutation-driven local checkpoint writes. */
export const LEAD_CHECKPOINT_THROTTLE_MS = 60_000;
/** Minimum interval between detached external-fact refreshes. */
export const LEAD_EXTERNAL_CHECKPOINT_THROTTLE_MS = 5 * 60_000;
/** Maximum serialized checkpoint size, matching the lead-board budget. */
export const LEAD_CHECKPOINT_MAX_BYTES = 8192;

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

type LocalFacts = Pick<LeadCrashCheckpoint, 'tasks' | 'prs' | 'workers' | 'jobs'>;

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
  if (size(fitted) > LEAD_CHECKPOINT_MAX_BYTES && fitted.intent?.note) {
    fitted.intent = { ...fitted.intent, note: null, noteOmitted: true };
  }
  for (const key of ['mail', 'openPrHeads', 'jobs', 'workers', 'prs', 'tasks'] as const) {
    while (size(fitted) > LEAD_CHECKPOINT_MAX_BYTES && fitted[key].length > 0) {
      fitted[key].pop();
      fitted.omitted[key]++;
    }
  }
  if (size(fitted) > LEAD_CHECKPOINT_MAX_BYTES) {
    // @sync-invariant none:input-shape Refuse an oversized intent before committing its checkpoint.
    throw new CleoError(
      ExitCode.VALIDATION_ERROR,
      `Lead checkpoint exceeds ${LEAD_CHECKPOINT_MAX_BYTES} bytes after omitting recoverable lists.`,
      { fix: 'Shorten the next action or blockers, then save the checkpoint again.' },
    );
  }
  return fitted;
}

function latestNote(json: string | null): string | null {
  if (!json) return null;
  try {
    const notes = JSON.parse(json) as unknown;
    if (!Array.isArray(notes)) return null;
    const last = notes.at(-1);
    return typeof last === 'string' ? (last.length > 240 ? last.slice(0, 239) + '…' : last) : null;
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

/** Read and validate the latest durable checkpoint, including its human-readable age. */
export async function readLeadCrashCheckpoint(projectRoot: string, nowMs = Date.now()) {
  const stored = parseCheckpoint(
    await (await getTaskAccessor(projectRoot)).getMetaValue<unknown>(LEAD_CHECKPOINT_KEY),
  );
  if (!stored) return null;
  const ageMinutes = Math.max(0, Math.floor((nowMs - Date.parse(stored.at)) / 60_000));
  const externalAgeMinutes =
    stored.externalAt === null
      ? null
      : Math.max(0, Math.floor((nowMs - Date.parse(stored.externalAt)) / 60_000));
  const mailbox = process.env['CLEO_LEAD_MAILBOX'];
  return {
    ...stored,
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

function assertCheckpointSeat(
  stored: LeadCrashCheckpoint | null,
  sessionId: string,
  allowInitial = false,
): void {
  if (
    stored?.sessionId === sessionId ||
    (!stored && (allowInitial || process.env['CLEO_AGENT_ROLE'] === 'lead'))
  )
    return;
  // @sync-invariant none:local-only A different session never replaces the recorded lead checkpoint.
  throw new CleoError(
    ExitCode.SESSION_UNBOUND,
    `Session ${sessionId} does not hold the recorded lead checkpoint seat.`,
    {
      codeName: 'E_LEAD_SEAT_REQUIRED',
      fix: 'Run cleo session board --lead to verify the incumbent. Only the recorded lead session may write this checkpoint.',
      details: {
        field: 'lead_checkpoint',
        holderSessionId: stored?.sessionId ?? null,
        callerSessionId: sessionId,
      },
    },
  );
}

/** Prepare the intent checkpoint committed by the enclosing task transaction. */
export async function prepareLeadCrashCheckpoint(
  projectRoot: string,
  taskId: string,
  note: string,
  nowMs = Date.now(),
): Promise<LeadCrashCheckpoint | null> {
  const sessionId = await resolveBoundSessionId(projectRoot);
  const session = sessionId ? await getSession(sessionId, projectRoot) : null;
  if (!sessionId || session?.status !== 'active') return null;
  const { parseLeadCheckpointNote } = await import('./resume-lead.js');
  const parsed = parseLeadCheckpointNote(note);
  if (!parsed) return null;
  const previous = await readLeadCrashCheckpoint(projectRoot, nowMs);
  assertCheckpointSeat(previous, sessionId, true);
  const prior = previous?.sessionId === sessionId ? previous : null;
  const empty: LocalFacts = { tasks: [], prs: [], workers: [], jobs: [] };
  const local = await localFacts(projectRoot, prior ?? empty);
  const tasksWithIntent = local.facts.tasks.map((task) =>
    task.id === taskId ? { ...task, latestNote: note } : task,
  );
  return fit({
    version: 1,
    phase: 'active',
    at: new Date(nowMs).toISOString(),
    externalAt: prior?.externalAt ?? null,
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
    tasks: tasksWithIntent,
    mail: prior?.mail ?? [],
    openPrHeads: prior?.openPrHeads ?? [],
    omitted: emptyOmitted(),
    warnings: local.warnings,
  });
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

/** Seed or refresh a lead's checkpoint without changing its intent or waiting for a write lock. */
export async function refreshLeadCrashCheckpoint(
  projectRoot: string,
  sessionId: string,
  options: {
    external?: boolean;
    force?: boolean;
    nowMs?: number;
    reader?: LeadCheckpointExternalReader;
  } = {},
): Promise<'missing' | 'not-lead' | 'throttled' | 'refreshed' | 'superseded' | 'locked'> {
  const accessor = await getTaskAccessor(projectRoot);
  const stored = parseCheckpoint(await accessor.getMetaValue<unknown>(LEAD_CHECKPOINT_KEY));
  if (stored?.phase === 'ended') return 'not-lead';
  if ((await getSession(sessionId, projectRoot))?.status !== 'active') return 'not-lead';
  assertCheckpointSeat(stored, sessionId);
  const nowMs = options.nowMs ?? Date.now();
  const external = options.external === true;
  if (!stored) {
    const empty: LocalFacts = { tasks: [], prs: [], workers: [], jobs: [] };
    const local = await localFacts(projectRoot, empty);
    const session = await getSession(sessionId, projectRoot);
    if (!session) return 'not-lead';
    const seeded = fit({
      version: 1,
      phase: 'active',
      at: new Date(nowMs).toISOString(),
      externalAt: null,
      sessionId,
      agent: session.agentIdentifier ?? session.agentHandle ?? session.agent ?? null,
      officeEpoch: null,
      taskId: null,
      intent: null,
      ...local.facts,
      mail: [],
      openPrHeads: [],
      omitted: emptyOmitted(),
      warnings: local.warnings,
    });
    if ((await getSession(sessionId, projectRoot))?.status !== 'active') return 'not-lead';
    const outcome = await tryCompareAndSetMetaValue(projectRoot, LEAD_CHECKPOINT_KEY, null, seeded);
    return outcome === 'written' ? 'refreshed' : outcome;
  }
  const previousAt = external ? stored.externalAt : stored.at;
  const throttle = external ? LEAD_EXTERNAL_CHECKPOINT_THROTTLE_MS : LEAD_CHECKPOINT_THROTTLE_MS;
  if (!options.force && previousAt !== null && nowMs - Date.parse(previousAt) < throttle)
    return 'throttled';
  const local = await localFacts(projectRoot, stored);
  let next = {
    ...stored,
    ...local.facts,
    at: new Date(nowMs).toISOString(),
    omitted: emptyOmitted(),
    warnings: local.warnings,
  };
  if (external) {
    const reader = options.reader ?? (await defaultExternalReader());
    const [heads, mail] = await Promise.all([
      reader.readPrHeads(projectRoot).catch(() => null),
      reader.readMail(projectRoot).catch(() => null),
    ]);
    const warnings = [...local.warnings];
    if (heads) next = { ...next, openPrHeads: heads };
    else warnings.push('external PRs: probe failed; retained the previous checkpoint values');
    if (mail) next = { ...next, mail };
    else warnings.push('mail: probe failed; retained the previous checkpoint values');
    if (heads && mail) next.externalAt = new Date(nowMs).toISOString();
    next.warnings = warnings;
  }
  if ((await getSession(sessionId, projectRoot))?.status !== 'active') return 'not-lead';
  const outcome = await tryCompareAndSetMetaValue(
    projectRoot,
    LEAD_CHECKPOINT_KEY,
    stored,
    fit(next),
  );
  return outcome === 'written' ? 'refreshed' : outcome;
}
